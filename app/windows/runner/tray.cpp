#include "tray.h"

#include <dwmapi.h>
#include <flutter/dart_project.h>
#include <flutter/standard_method_codec.h>
#include <flutter_windows.h>

#include "resource.h"

namespace {

constexpr UINT kTrayMessage = WM_APP + 1;
constexpr wchar_t kPopupClass[] = L"TELEMOON_TRAY_POPUP";
constexpr wchar_t kRunKey[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
constexpr wchar_t kRunName[] = L"TeleMoon";
constexpr int kPopupWidth = 360;
constexpr int kPopupHeight = 400;

enum MenuId : UINT_PTR { kOpen = 1, kFolder, kSync, kPause, kSettings, kStartup, kQuit };

std::wstring Wide(const std::string& text) {
  const int size = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0);
  std::wstring out(size, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), size);
  return out;
}

template <typename T>
T Get(const flutter::EncodableValue* args, const char* key, T fallback) {
  const auto* map = args ? std::get_if<flutter::EncodableMap>(args) : nullptr;
  if (!map) return fallback;
  const auto it = map->find(flutter::EncodableValue(key));
  if (it == map->end()) return fallback;
  const T* value = std::get_if<T>(&it->second);
  return value ? *value : fallback;
}

bool StartsWithWindows() {
  return RegGetValueW(HKEY_CURRENT_USER, kRunKey, kRunName, RRF_RT_REG_SZ, nullptr, nullptr, nullptr) == ERROR_SUCCESS;
}

void SetStartsWithWindows(bool on) {
  if (!on) {
    RegDeleteKeyValueW(HKEY_CURRENT_USER, kRunKey, kRunName);
    return;
  }
  wchar_t path[MAX_PATH];
  const DWORD length = GetModuleFileNameW(nullptr, path, MAX_PATH);
  if (length == 0 || length == MAX_PATH) return;
  const std::wstring command = L"\"" + std::wstring(path) + L"\" --tray";
  RegSetKeyValueW(HKEY_CURRENT_USER, kRunKey, kRunName, REG_SZ, command.c_str(),
                  static_cast<DWORD>((command.size() + 1) * sizeof(wchar_t)));
}

UINT TaskbarCreatedMessage() {
  static const UINT message = RegisterWindowMessageW(L"TaskbarCreated");
  return message;
}

}  // namespace

UINT Tray::OpenMessage() {
  static const UINT message = RegisterWindowMessageW(L"TeleMoonOpenWindow");
  return message;
}

Tray::Tray(HWND owner, flutter::BinaryMessenger* messenger) : owner_(owner) {
  channel_ = std::make_unique<Channel>(messenger, "telemoon/tray", &flutter::StandardMethodCodec::GetInstance());
  channel_->SetMethodCallHandler([this](const auto& call, auto result) {
    if (call.method_name() == "state") {
      state_ = Get<std::string>(call.arguments(), "json", "");
      signed_in_ = Get<bool>(call.arguments(), "signedIn", false);
      paused_ = Get<bool>(call.arguments(), "paused", false);
      wcsncpy_s(icon_.szTip, Wide(Get<std::string>(call.arguments(), "tooltip", "TeleMoon")).c_str(), _TRUNCATE);
      if (icon_added_) Shell_NotifyIconW(NIM_MODIFY, &icon_);
      if (popup_channel_) popup_channel_->InvokeMethod("state", std::make_unique<flutter::EncodableValue>(state_));
    } else if (call.method_name() == "notify") {
      NOTIFYICONDATAW note = icon_;
      note.uFlags = NIF_INFO;
      note.dwInfoFlags = NIIF_USER;
      wcsncpy_s(note.szInfoTitle, Wide(Get<std::string>(call.arguments(), "title", "")).c_str(), _TRUNCATE);
      wcsncpy_s(note.szInfo, Wide(Get<std::string>(call.arguments(), "text", "")).c_str(), _TRUNCATE);
      Shell_NotifyIconW(NIM_MODIFY, &note);
    } else if (call.method_name() == "remove") {
      RemoveIcon();
    } else {
      result->NotImplemented();
      return;
    }
    result->Success();
  });

  icon_.cbSize = sizeof(icon_);
  icon_.hWnd = owner_;
  icon_.uID = 1;
  icon_.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  icon_.uCallbackMessage = kTrayMessage;
  icon_.hIcon = static_cast<HICON>(LoadImageW(GetModuleHandle(nullptr), MAKEINTRESOURCEW(IDI_APP_ICON), IMAGE_ICON,
                                              GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_SHARED));
  wcscpy_s(icon_.szTip, L"TeleMoon");
  AddIcon();
}

Tray::~Tray() {
  RemoveIcon();
  popup_channel_ = nullptr;
  popup_view_ = nullptr;
  if (popup_) {
    SetWindowLongPtr(popup_, GWLP_USERDATA, 0);
    DestroyWindow(popup_);
  }
}

void Tray::AddIcon() { icon_added_ = Shell_NotifyIconW(NIM_ADD, &icon_) != FALSE; }

void Tray::RemoveIcon() {
  if (icon_added_) Shell_NotifyIconW(NIM_DELETE, &icon_);
  icon_added_ = false;
}

std::optional<LRESULT> Tray::HandleMessage(UINT message, WPARAM wparam, LPARAM lparam) {
  if (message == kTrayMessage) {
    if (LOWORD(lparam) == WM_LBUTTONUP) TogglePopup();
    if (LOWORD(lparam) == WM_RBUTTONUP) ShowMenu();
    return 0;
  }
  if (message == TaskbarCreatedMessage()) {  // Explorer restarted and forgot all icons
    AddIcon();
    return std::nullopt;
  }
  if (message == OpenMessage()) {
    OpenMain();
    return 0;
  }
  // Closing the window leaves TeleMoon running, unless there is nothing to keep going or no icon to get back.
  if (message == WM_CLOSE && signed_in_ && icon_added_) {
    ShowWindow(owner_, SW_HIDE);
    channel_->InvokeMethod("hidden", nullptr);
    return 0;
  }
  return std::nullopt;
}

void Tray::ShowMenu() {
  HidePopup();
  HMENU menu = CreatePopupMenu();
  AppendMenuW(menu, MF_STRING, kOpen, L"Open TeleMoon");
  if (signed_in_) {
    AppendMenuW(menu, MF_STRING, kFolder, L"Open sync folder");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, kSync, L"Sync now");
    AppendMenuW(menu, MF_STRING, kPause, paused_ ? L"Resume syncing" : L"Pause syncing");
    AppendMenuW(menu, MF_STRING, kSettings, L"Sync settings");
  }
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING | (StartsWithWindows() ? MF_CHECKED : 0), kStartup, L"Start with Windows");
  AppendMenuW(menu, MF_STRING, kQuit, L"Quit TeleMoon");
  SetMenuDefaultItem(menu, kOpen, FALSE);

  POINT at;
  GetCursorPos(&at);
  SetForegroundWindow(owner_);  // or the menu stays open when something else is clicked
  const UINT_PTR choice = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON, at.x, at.y, 0, owner_, nullptr);
  PostMessage(owner_, WM_NULL, 0, 0);
  DestroyMenu(menu);
  switch (choice) {
    case kOpen: Act("open"); break;
    case kFolder: Act("folder"); break;
    case kSync: Act("sync"); break;
    case kPause: Act("pause"); break;
    case kSettings: Act("settings"); break;
    case kStartup: SetStartsWithWindows(!StartsWithWindows()); break;
    case kQuit: Quit(); break;
  }
}

void Tray::Act(const std::string& action) {
  if (action == "open" || action == "settings") OpenMain();
  if (action == "folder") HidePopup();
  if (action != "open") channel_->InvokeMethod(action, nullptr);
}

void Tray::OpenMain() {
  HidePopup();
  ShowWindow(owner_, IsIconic(owner_) ? SW_RESTORE : SW_SHOW);
  SetForegroundWindow(owner_);
}

void Tray::Quit() { DestroyWindow(owner_); }

void Tray::HidePopup() {
  if (popup_ && IsWindowVisible(popup_)) {
    ShowWindow(popup_, SW_HIDE);
    popup_hidden_at_ = GetTickCount64();
  }
}

void Tray::TogglePopup() {
  // The click that lands here has just closed the window by taking the focus away.
  if (GetTickCount64() - popup_hidden_at_ < 300) return;

  POINT cursor;
  GetCursorPos(&cursor);
  HMONITOR monitor = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
  MONITORINFO info{sizeof(info)};
  GetMonitorInfo(monitor, &info);
  const double scale = FlutterDesktopGetDpiForMonitor(monitor) / 96.0;
  const int width = static_cast<int>(kPopupWidth * scale);
  const int height = static_cast<int>(kPopupHeight * scale);
  const int gap = static_cast<int>(12 * scale);
  // Next to the taskbar, wherever it is: the corner of the free area that is closest to the icon.
  const RECT& area = info.rcWork;
  const int x = cursor.x < (area.left + area.right) / 2 ? area.left + gap : area.right - width - gap;
  const int y = cursor.y < (area.top + area.bottom) / 2 ? area.top + gap : area.bottom - height - gap;

  if (!popup_) {
    WNDCLASSW cls{};
    cls.lpfnWndProc = Tray::PopupProc;
    cls.hInstance = GetModuleHandle(nullptr);
    cls.hCursor = LoadCursor(nullptr, IDC_ARROW);
    cls.lpszClassName = kPopupClass;
    RegisterClassW(&cls);
    popup_ = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST, kPopupClass, L"TeleMoon status", WS_POPUP, x, y, width,
                             height, nullptr, nullptr, cls.hInstance, nullptr);
    if (!popup_) return;
    SetWindowLongPtr(popup_, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
    const DWORD round = 2;  // DWMWCP_ROUND; older Windows ignores it
    DwmSetWindowAttribute(popup_, 33, &round, sizeof(round));

    flutter::DartProject project(L"data");
    project.set_dart_entrypoint("trayPopupMain");
    popup_view_ = std::make_unique<flutter::FlutterViewController>(width, height, project);
    if (!popup_view_->engine() || !popup_view_->view()) {
      popup_view_ = nullptr;
      DestroyWindow(popup_);
      popup_ = nullptr;
      OpenMain();
      return;
    }
    popup_channel_ = std::make_unique<Channel>(popup_view_->engine()->messenger(), "telemoon/popup",
                                               &flutter::StandardMethodCodec::GetInstance());
    popup_channel_->SetMethodCallHandler([this](const auto& call, auto result) {
      if (call.method_name() == "ready") {
        result->Success(flutter::EncodableValue(state_));
        return;
      }
      const auto* action = call.arguments() ? std::get_if<std::string>(call.arguments()) : nullptr;
      const std::string name = action ? *action : "";
      result->Success();
      if (!name.empty()) Act(name);
    });
    HWND view = popup_view_->view()->GetNativeWindow();
    SetParent(view, popup_);
    ShowWindow(view, SW_SHOW);
  }

  SetWindowPos(popup_, HWND_TOPMOST, x, y, width, height, SWP_SHOWWINDOW);
  MoveWindow(popup_view_->view()->GetNativeWindow(), 0, 0, width, height, TRUE);
  SetForegroundWindow(popup_);
  SetFocus(popup_view_->view()->GetNativeWindow());
  popup_view_->ForceRedraw();
}

LRESULT CALLBACK Tray::PopupProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  auto* tray = reinterpret_cast<Tray*>(GetWindowLongPtr(window, GWLP_USERDATA));
  if (tray) {
    if (message == WM_CLOSE) {  // Alt+F4
      tray->HidePopup();
      return 0;
    }
    if (message == WM_ACTIVATE && LOWORD(wparam) == WA_INACTIVE) tray->HidePopup();
    if (tray->popup_view_) {
      const auto handled = tray->popup_view_->HandleTopLevelWindowProc(window, message, wparam, lparam);
      if (handled) return *handled;
    }
  }
  return DefWindowProcW(window, message, wparam, lparam);
}
