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
    item.state = UploadState.sending;
    notifyListeners();
    try {
      await ApiService().uploadFile(
        file: item.file,
        name: item.name,
        folderId: item.folderId,
        isCancelled: () => item.cancelled,
        onProgress: (sent, total) {
          item.progress = total == 0 ? 1 : sent / total;
          // Everything is sent; the server is still handing it to Telegram.
          if (sent >= total) item.state = UploadState.saving;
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
