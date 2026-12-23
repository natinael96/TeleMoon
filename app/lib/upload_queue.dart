import 'dart:io';
import 'package:flutter/foundation.dart';
import 'api_service.dart';
import 'chunked_upload.dart';

enum UploadState { waiting, sending, saving, done, failed }

class UploadItem {
  final File file;
  final String name;
  final String folderId;
  UploadState state = UploadState.waiting;
  double progress = 0;
  int? sent; // null until the first byte is about to go out
  int total = 0;
  double speed = 0; // bytes per second

  /// Bytes in Telegram, while the server is catching up; null while we are sending.
  int? saved;
  final _samples = <(DateTime, int)>[];

  void _measure(int bytes) {
    final t = DateTime.now();
    _samples.add((t, bytes));
    while (_samples.length > 2 && t.difference(_samples.first.$1) > const Duration(seconds: 20)) {
      _samples.removeAt(0);
    }
    final (since, before) = _samples.first;
    final ms = t.difference(since).inMilliseconds;
    speed = ms < 1000 || bytes < before ? 0 : (bytes - before) * 1000 / ms;
  }

  String? error;
  bool cancelled = false;
  UploadItem(this.file, this.name, this.folderId);

  bool get isActive => state == UploadState.sending || state == UploadState.saving;
}

/// Files being uploaded to the drive, one at a time so Telegram does not slow the account down.
/// Lives outside the screens, so opening another folder does not interrupt anything.
class UploadQueue extends ChangeNotifier {
  static final UploadQueue instance = UploadQueue();

  final List<UploadItem> items = [];
  bool _running = false;

  /// Called with the folder id after a file was stored in it.
  void Function(String folderId)? onStored;

  void add(Iterable<({File file, String name})> files, String folderId) {
    items.addAll(files.map((f) => UploadItem(f.file, f.name, folderId)));
    notifyListeners();
    _run();
  }

  /// Tries again. Parts the server already has are not sent twice.
  void retry(UploadItem item) {
    item
      ..state = UploadState.waiting
      ..error = null;
    notifyListeners();
    _run();
  }

  void remove(UploadItem item) {
    item.cancelled = true;
    items.remove(item);
    notifyListeners();
  }

  void clear() {
    for (final item in [...items]) {
      remove(item);
    }
  }

  Future<void> _run() async {
    if (_running) return;
    _running = true;
    try {
      while (true) {
        final item = items.where((i) => i.state == UploadState.waiting).firstOrNull;
        if (item == null) return;
        await _send(item);
      }
    } finally {
      _running = false;
    }
  }

  Future<void> _send(UploadItem item) async {
    item
      ..state = UploadState.sending
      ..sent = null
      ..saved = null
      .._samples.clear();
    notifyListeners();
    var told = DateTime(0);
    try {
      await ApiService().uploadFile(
        file: item.file,
        name: item.name,
        folderId: item.folderId,
        isCancelled: () => item.cancelled,
        onProgress: (sent, total) {
          final now = DateTime.now();
          if (sent < total && now.difference(told) < const Duration(milliseconds: 250)) return;
          told = now;
          if (item.saved != null) item._samples.clear(); // do not count the pause as slowness
          item
            ..progress = total == 0 ? 1 : sent / total
            ..sent = sent
            ..total = total
            ..saved = null
            .._measure(sent);
          // Everything is sent; the server is still handing it to Telegram.
          if (sent >= total) item.state = UploadState.saving;
          notifyListeners();
        },
        onSaved: (saved) {
          if (item.saved == null) item._samples.clear();
          item
            ..saved = saved
            .._measure(saved);
          notifyListeners();
        },
      );
      item
        ..progress = 1
        ..state = UploadState.done;
      onStored?.call(item.folderId);
    } on UploadCancelled {
      return;
    } catch (e) {
      item
        ..state = UploadState.failed
        ..error = e.toString();
    }
    notifyListeners();
  }
}
