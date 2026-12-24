import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'api_service.dart';
import 'sync/sync_engine.dart';
import 'upload_queue.dart';
import 'widgets/drive_actions.dart';

/// The moon next to the Windows clock. The icon, its menu and the small window live in windows/runner/tray.cpp;
/// this side tells them what is going on and does what is pressed there.
class Tray {
  static final instance = Tray._();
  Tray._();

  static const _channel = MethodChannel('telemoon/tray');
  Timer? _soon;
  String? _sent;
  late bool Function() _isDark;

  static bool get supported => Platform.isWindows;

  void start({required Listenable theme, required bool Function() isDark, required VoidCallback openSettings}) {
    if (!supported) return;
    _isDark = isDark;
    _channel.setMethodCallHandler((call) async {
      switch (call.method) {
        case 'hidden':
          await _firstHint();
        case 'sync':
          final engine = SyncEngine.instance;
          // Someone who only tracks a folder of this device did not ask for the whole drive.
          unawaited(engine.sync(linkedOnly: !engine.state.value.autoSync && engine.linkedFolders.isNotEmpty));
        case 'pause':
          SyncEngine.instance.isPaused ? await SyncEngine.instance.resume() : SyncEngine.instance.pause();
        case 'folder':
          final root = SyncEngine.instance.state.value.syncRoot;
          if (root != null) {
            await Directory(root).create(recursive: true);
            await Process.start('explorer.exe', [root]);
          }
        case 'settings':
          openSettings();
      }
    });
    for (final source in [SyncEngine.instance.state, UploadQueue.instance, theme]) {
      source.addListener(_changed);
    }
    _tell();
  }

  /// The icon would stay behind when the process ends without closing its window.
  Future<void> remove() async {
    if (supported) await _channel.invokeMethod<void>('remove');
  }

  void _changed() => _soon ??= Timer(const Duration(milliseconds: 250), () {
        _soon = null;
        _tell();
      });

  void _tell() {
    final status = trayStatus(
      SyncEngine.instance.state.value,
      UploadQueue.instance.items,
      handle: ApiService().isAuthenticated ? ApiService().handle ?? '' : null,
      dark: _isDark(),
    );
    final json = jsonEncode(status);
    if (json == _sent) return;
    _sent = json;
    unawaited(_channel.invokeMethod<void>('state', {
      'json': json,
      'tooltip': 'TeleMoon: ${status['title']}',
      'signedIn': status['handle'] != null,
      'paused': status['paused'],
    }).catchError((_) {}));
  }

  /// Closing the window used to end the app, so say once that it goes on.
  Future<void> _firstHint() async {
    final prefs = await SharedPreferences.getInstance();
    if (prefs.getBool('tray_hint') ?? false) return;
    await prefs.setBool('tray_hint', true);
    await _channel.invokeMethod<void>('notify', {
      'title': 'TeleMoon keeps syncing',
      'text': 'It is now next to the clock. Right-click the moon there to quit.',
    });
  }
}

/// What the small window shows, as plain values: it runs in its own engine and cannot see this one's objects.
Map<String, Object?> trayStatus(SyncEngineState sync, List<UploadItem> uploads, {required String? handle, required bool dark}) {
  final upload = uploads.where((i) => i.isActive).firstOrNull;
  final t = sync.transfer;
  final syncing = sync.status == SyncStatus.syncing;
  final waiting = sync.totalOps - sync.completedOps - 1;
  final String title;
  if (handle == null) {
    title = 'Not signed in';
  } else if (syncing) {
    title = sync.message;
  } else if (upload != null) {
    title = 'Uploading ${upload.name}';
  } else {
    title = sync.status == SyncStatus.idle && sync.lastSyncTime == null ? 'Nothing to do right now' : sync.message;
  }
  return {
    'handle': handle,
    'dark': dark,
    'title': title,
    'busy': syncing || upload != null,
    'paused': sync.status == SyncStatus.paused,
    'failed': sync.status == SyncStatus.error,
    'detail': [
      if (syncing && t != null)
        '${t.saving ? 'saving to Telegram · ' : ''}${progressLine(t.done, t.total, t.speed)}'
      else if (!syncing && upload != null)
        UploadsPanel.label(upload),
      if (syncing && waiting > 0) '$waiting more after this',
    ].join('\n'),
    'progress': syncing
        ? (t == null || t.total == 0 ? null : (t.done / t.total).clamp(0.0, 1.0))
        : (upload == null || upload.sent == null ? null : upload.progress),
    'folder': sync.syncRoot != null,
    'recent': [
      ...sync.recent,
      for (final i in uploads.reversed.where((i) => i.state == UploadState.done)) 'Uploaded ${i.name}',
    ].take(5).toList(),
    'problems': sync.problems.take(3).toList(),
  };
}
