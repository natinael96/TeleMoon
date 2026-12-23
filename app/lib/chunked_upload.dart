import 'dart:convert';
import 'dart:io';
import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

class ChunkedUploadException implements Exception {
  final int statusCode;
  final String message;
  final String? code;
  final List<int> missing;
  ChunkedUploadException(this.statusCode, this.message, {this.code, this.missing = const []});

  @override
  String toString() => message;
}

class UploadCancelled implements Exception {
  const UploadCancelled();
  @override
  String toString() => 'Cancelled';
}

/// Creates an upload for [file] and sends it. If an earlier attempt with the same [resumeKey] was
/// interrupted, even by closing the app, only the parts the server does not have are sent.
Future<Map<String, dynamic>> resumableUpload({
  required String collectionUrl,
  required Map<String, String> Function() headers,
  required File file,
  required String resumeKey,
  required Map<String, dynamic> body,
  void Function(Map<String, dynamic> reply)? onReply,
  void Function(int sent, int total)? onProgress,
  bool Function()? isCancelled,
  http.Client? client,
}) async {
  final storeKey = 'upload:${sha256.convert(utf8.encode(resumeKey))}';
  Future<void> remember(String? id) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      id == null ? await prefs.remove(storeKey) : await prefs.setString(storeKey, id);
    } catch (_) {} // resuming is a bonus, never a reason to fail
  }

  final ownClient = client == null;
  final c = client ?? http.Client();
  final raf = await file.open();
  try {
    final length = await raf.length();
    ChunkedUploader uploader(String id, int partSize, [List<int>? missing]) => ChunkedUploader(
          uploadUrl: '$collectionUrl/${Uri.encodeComponent(id)}',
          headers: headers,
          length: length,
          partSize: partSize,
          read: ChunkedUploader.fileReader(raf),
          client: c,
          missing: missing,
          onReply: onReply,
          onProgress: onProgress,
          isCancelled: isCancelled,
        );

    ChunkedUploader? job;
    String? id;
    try {
      id = (await SharedPreferences.getInstance()).getString(storeKey);
    } catch (_) {}
    if (id != null) {
      try {
        final s = await uploader(id, 1)._request('GET', '$collectionUrl/${Uri.encodeComponent(id)}');
        final stored = s['node'];
        // Finished, but the app closed before it heard: this is the answer, not a reason to send it again.
        if (s['status'] == 'completed' && stored is Map && stored['deleted_at'] == null) {
          await remember(null);
          return Map<String, dynamic>.from(stored);
        }
        if (s['size'] == length && s['status'] != 'completed' && s['errorCode'] != 'UPLOAD_OUTDATED') {
          job = uploader(id, s['chunkSize'] as int, (s['missing'] as List?)?.cast<int>() ?? const [])
            ..alreadyFinalizing = s['status'] == 'finalizing';
        }
      } on ChunkedUploadException {
        // Expired or gone: start over.
      }
    }
    if (job == null) {
      final starter = uploader('new', 1);
      final created = await starter._request('POST', collectionUrl,
          body: utf8.encode(jsonEncode({...body, 'size': length})), extra: {'Content-Type': 'application/json'});
      if (created['dedup'] == true) {
        onProgress?.call(length, length);
        return Map<String, dynamic>.from(created['node'] as Map);
      }
      id = created['id'] as String;
      await remember(id);
      job = uploader(id, created['chunkSize'] as int);
    }

    try {
      final node = await job.run();
      await remember(null);
      return node;
    } on UploadCancelled {
      await remember(null);
      try {
        await c.delete(Uri.parse(job.uploadUrl), headers: headers()).timeout(const Duration(seconds: 15));
      } catch (_) {} // the server clears idle uploads by itself
      rethrow;
    } on ChunkedUploadException catch (e) {
      // These cannot succeed by continuing; the next attempt must start fresh.
      if (const {404, 409, 422}.contains(e.statusCode)) await remember(null);
      rethrow;
    }
  } finally {
    await raf.close();
    if (ownClient) c.close();
  }
}

/// Sends an upload's parts one at a time and waits until the server has stored the file.
///
/// Only one part is in memory at once. Parts are retried on their own, and the client pauses when
/// the server says Telegram is still catching up.
class ChunkedUploader {
  /// The created upload, e.g. `https://host/api/uploads/<id>`.
  final String uploadUrl;
  final Map<String, String> Function() headers;
  final int length;
  final int partSize;
  final Future<List<int>> Function(int start, int end) read;

  /// Sees every reply, so drop links can pick up renewed tickets.
  final void Function(Map<String, dynamic> reply)? onReply;
  final void Function(int sent, int total)? onProgress;
  final http.Client client;
  final Duration pollInterval;

  /// Parts still to send; null means all of them.
  final List<int>? missing;
  final bool Function()? isCancelled;
  bool alreadyFinalizing = false;

  static const _maxTries = 5;
  static const _finalStatuses = {400, 401, 403, 404, 409, 413};

  ChunkedUploader({
    required this.uploadUrl,
    required this.headers,
    required this.length,
    required this.partSize,
    required this.read,
    required this.client,
    this.onReply,
    this.onProgress,
    this.pollInterval = const Duration(seconds: 2),
    this.missing,
    this.isCancelled,
  });

  void _checkCancelled() {
    if (isCancelled?.call() ?? false) throw const UploadCancelled();
  }

  /// Reads a slice of [file] from an open handle.
  static Future<List<int>> Function(int, int) fileReader(RandomAccessFile file) => (start, end) async {
        await file.setPosition(start);
        return file.read(end - start);
      };

  Future<Map<String, dynamic>> run() async {
    final total = length == 0 ? 0 : (length + partSize - 1) ~/ partSize;
    var missing = this.missing ?? List<int>.generate(total, (i) => i);
    for (var round = 0; !alreadyFinalizing; round++) {
      await _sendParts(missing);
      try {
        final done = await _request('POST', '$uploadUrl/complete', extra: {'Prefer': 'respond-async'});
        // Servers without async support answer with the stored file directly.
        if (done['status'] != 'finalizing') return _node(done);
        break;
      } on ChunkedUploadException catch (e) {
        if (e.code != 'MISSING_PARTS' || e.missing.isEmpty || round >= 2) rethrow;
        missing = e.missing;
      }
    }
    // Small files are stored almost at once, so look early and then slow down.
    for (var wait = pollInterval ~/ 16;; wait = wait * 2 < pollInterval ? wait * 2 : pollInterval) {
      _checkCancelled();
      final s = await _status();
      if (s['status'] == 'completed') return _node(s);
      await Future<void>.delayed(wait);
    }
  }

  Map<String, dynamic> _node(Map<String, dynamic> reply) =>
      reply['node'] is Map ? Map<String, dynamic>.from(reply['node'] as Map) : reply;

  Future<void> _sendParts(List<int> parts) async {
    int sizeOf(int i) => (i + 1) * partSize > length ? length - i * partSize : partSize;
    var sent = length - parts.fold<int>(0, (s, i) => s + sizeOf(i));
    for (final i in parts) {
      _checkCancelled();
      final start = i * partSize;
      final bytes = await read(start, start + sizeOf(i));
      if (bytes.length != sizeOf(i)) {
        throw ChunkedUploadException(0, 'The file changed while it was being uploaded');
      }
      final reply = await _request('PUT', '$uploadUrl/parts/$i', body: bytes, extra: {
        'Content-Type': 'application/octet-stream',
        'X-Part-SHA256': sha256.convert(bytes).toString(),
      });
      sent += bytes.length;
      onProgress?.call(sent, length);
      var wait = reply['throttle'] == true;
      while (wait) {
        _checkCancelled();
        await Future<void>.delayed(pollInterval);
        wait = (await _status())['throttle'] == true;
      }
    }
  }

  Future<Map<String, dynamic>> _status() async {
    final s = await _request('GET', uploadUrl);
    if (s['status'] == 'failed') {
      throw ChunkedUploadException(
        s['errorCode'] == 'VERSION_CONFLICT' ? 409 : 500,
        (s['error'] as String?) ?? 'Upload failed',
        code: s['errorCode'] as String?,
      );
    }
    return s;
  }

  Future<Map<String, dynamic>> _request(
    String method,
    String url, {
    List<int>? body,
    Map<String, String> extra = const {},
  }) async {
    for (var attempt = 1;; attempt++) {
      _checkCancelled();
      try {
        final req = http.Request(method, Uri.parse(url))..headers.addAll({...headers(), ...extra});
        if (body != null) req.bodyBytes = body;
        final res = await client
            .send(req)
            .then(http.Response.fromStream)
            .timeout(const Duration(minutes: 5));
        final data = _decode(res.body);
        if (res.statusCode < 200 || res.statusCode >= 300) throw _error(res.statusCode, data);
        onReply?.call(data);
        return data;
      } catch (e) {
        final isFinal = e is ChunkedUploadException && _finalStatuses.contains(e.statusCode);
        if (isFinal || attempt >= _maxTries) rethrow;
        await Future<void>.delayed(pollInterval * attempt);
      }
    }
  }

  static Map<String, dynamic> _decode(String body) {
    try {
      final d = jsonDecode(body);
      return d is Map ? Map<String, dynamic>.from(d) : {};
    } catch (_) {
      return {};
    }
  }

  static ChunkedUploadException _error(int status, Map<String, dynamic> data) {
    final err = data['error'];
    return ChunkedUploadException(
      status,
      (err is Map ? err['message'] : err)?.toString() ?? 'Server error ($status)',
      code: (err is Map ? err['code'] : data['code'])?.toString(),
      missing: (data['missing'] as List?)?.cast<int>() ?? const [],
    );
  }
}
