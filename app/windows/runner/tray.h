#ifndef RUNNER_TRAY_H_
#define RUNNER_TRAY_H_

#include <flutter/binary_messenger.h>
#include <flutter/encodable_value.h>
#include <flutter/flutter_view_controller.h>
#include <flutter/method_channel.h>
#include <windows.h>
#include <shellapi.h>

#include <memory>
#include <optional>
#include <string>

// The icon next to the clock, its menu, and the small window that opens from it. The small window is a
// Flutter view with its own engine, started at `trayPopupMain` the first time it is needed.
class Tray {
 public:
  Tray(HWND owner, flutter::BinaryMessenger* messenger);
  ~Tray();

  // Handles tray messages of the main window. Must see them before Flutter does.
  std::optional<LRESULT> HandleMessage(UINT message, WPARAM wparam, LPARAM lparam);

  // Sent to all windows when TeleMoon is started a second time.
  static UINT OpenMessage();

 private:
  using Channel = flutter::MethodChannel<flutter::EncodableValue>;

  void AddIcon();
  void RemoveIcon();
  void ShowMenu();
  void OpenMain();
  void Quit();
  void TogglePopup();
  void HidePopup();
  void Act(const std::string& action);
  static LRESULT CALLBACK PopupProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam);

  HWND owner_;
  NOTIFYICONDATAW icon_{};
  bool icon_added_ = false;
  bool signed_in_ = false;
  bool paused_ = false;
  std::string state_;
  std::unique_ptr<Channel> channel_;

  HWND popup_ = nullptr;
  ULONGLONG popup_hidden_at_ = 0;
  std::unique_ptr<flutter::FlutterViewController> popup_view_;
  std::unique_ptr<Channel> popup_channel_;
};

#endif  // RUNNER_TRAY_H_
