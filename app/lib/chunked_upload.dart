import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:math' as math;
import 'dart:typed_data';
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

/// Stopped for now. What the server has stays there, and the next attempt continues from it.
class UploadPaused implements Exception {
  const UploadPaused();
  @override
  String toString() => 'Paused';
}

/// Bytes per second over the last 20 seconds.
class SpeedMeter {
  final _samples = <(DateTime, int)>[];
  void reset() => _samples.clear();

  double add(int bytes) {
    final t = DateTime.now();
    _samples.add((t, bytes));
    while (_samples.length > 2 && t.difference(_samples.first.$1) > const Duration(seconds: 20)) {
      _samples.removeAt(0);
    }
    final (since, before) = _samples.first;
    final ms = t.difference(since).inMilliseconds;
    return ms < 1000 || bytes < before ? 0 : (bytes - before) * 1000 / ms;
  }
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
  void Function(int saved)? onSaved,
  bool Function()? isCancelled,
  bool Function()? shouldPause,
  bool keepWhenCancelled = false,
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
          onSaved: onSaved,
          isCancelled: isCancelled,
          shouldPause: shouldPause,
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
      if (keepWhenCancelled) rethrow;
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

/// Sends an upload's parts, a few at a time, and waits until the server has stored the file.
///
/// Only [maxParallel] parts are in memory at once. Parts are retried on their own, and the client pauses when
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

  /// Bytes already in Telegram, told while this side has to wait for it.
  final void Function(int saved)? onSaved;
  final http.Client client;
  final Duration pollInterval;

  /// Parts still to send; null means all of them.
  final List<int>? missing;
  final bool Function()? isCancelled;

  /// Asked between parts. True ends this attempt with [UploadPaused] once the parts on their way have arrived.
  final bool Function()? shouldPause;
  bool alreadyFinalizing = false;

  static const _maxTries = 5;
  static const maxParallel = 3;

  /// A part this quick leaves room for one more at the same time; a slow one means they only
  /// take bandwidth from each other.
  static const _fast = Duration(seconds: 20);
  static const _slow = Duration(seconds: 60);

  /// Give up on a request after this long without any movement.
  static const _stall = Duration(minutes: 5);
  int _parallel = 2;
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
    this.onSaved,
    this.pollInterval = const Duration(seconds: 2),
    this.missing,
    this.isCancelled,
    this.shouldPause,
  });

  void _checkCancelled() {
    if (isCancelled?.call() ?? false) throw const UploadCancelled();
  }

  /// Reads a slice of [file] from an open handle.
  static Future<List<int>> Function(int, int) fileReader(RandomAccessFile file) {
    Future<void> last = Future.value(); // the handle has one position, so reads take turns
    return (start, end) {
      final read = last.then((_) async {
        await file.setPosition(start);
        return file.read(end - start);
      });
      last = read.then((_) {}, onError: (_) {});
      return read;
    };
  }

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
      _tellSaved(s);
      if (shouldPause?.call() ?? false) throw const UploadPaused(); // the server goes on without us
      await Future<void>.delayed(wait);
    }
  }

  Map<String, dynamic> _node(Map<String, dynamic> reply) =>
      reply['node'] is Map ? Map<String, dynamic>.from(reply['node'] as Map) : reply;

  Future<void> _sendParts(List<int> parts) async {
    int sizeOf(int i) => (i + 1) * partSize > length ? length - i * partSize : partSize;
    var sent = length - parts.fold<int>(0, (s, i) => s + sizeOf(i));
    final partial = <int, int>{}; // part -> bytes sent so far
    final running = <Future<void>>{};
    var next = 0;
    var throttled = false;
    var arrived = 0;
    // At least one part per attempt, or taking turns would never get anywhere.
    bool pausing() => arrived > 0 && next < parts.length && (shouldPause?.call() ?? false);
    Object? error;
    StackTrace? trace;
    void report() {
      if (error == null) onProgress?.call(math.min(length, partial.values.fold(sent, (s, n) => s + n)), length);
    }

    Future<void> send(int i) async {
      final start = i * partSize;
      final bytes = await read(start, start + sizeOf(i));
      if (bytes.length != sizeOf(i)) {
        throw ChunkedUploadException(0, 'The file changed while it was being uploaded');
      }
      final hash = await _hash(bytes);
      final clock = Stopwatch();
      final reply = await _request('PUT', '$uploadUrl/parts/$i', body: bytes, extra: {
        'Content-Type': 'application/octet-stream',
        'X-Part-SHA256': hash,
      }, onBytes: (n) {
        if (n == 0) clock..reset()..start(); // a new attempt
        partial[i] = n;
        report();
      });
      partial.remove(i);
      sent += bytes.length;
      arrived++;
      if (clock.elapsed < _fast) {
        _parallel = math.min(_parallel + 1, maxParallel);
      } else if (clock.elapsed > _slow) {
        _parallel = math.max(_parallel - 1, 1);
      }
      if (reply['throttle'] == true) throttled = true;
      report();
    }

    report();
    while (error == null && (next < parts.length || running.isNotEmpty)) {
      while (next < parts.length && running.length < _parallel && !throttled && !pausing()) {
        late final Future<void> job;
        job = send(parts[next++]).then<void>((_) {}, onError: (Object e, StackTrace t) {
          error ??= e;
          trace ??= t;
        }).whenComplete(() => running.remove(job));
        running.add(job);
      }
      if (running.isNotEmpty) await Future.any(running.toList());
      if (running.isEmpty && error == null && pausing()) throw const UploadPaused();
      if (throttled && running.isEmpty && error == null) {
        for (var wait = true; wait;) {
          _checkCancelled();
          final s = await _status();
          wait = s['throttle'] == true;
          if (wait) {
            _tellSaved(s);
            if (pausing()) throw const UploadPaused();
            await Future<void>.delayed(pollInterval);
          }
        }
        throttled = false;
      }
    }
    if (error != null) {
      await Future.wait(running.toList()); // the file handle stays open until nobody reads from it
      Error.throwWithStackTrace(error!, trace!);
    }
  }

  void _tellSaved(Map<String, dynamic> status) {
    final saved = status['savedBytes'] ?? status['storedBytes'];
    if (saved is num) onSaved?.call(saved.toInt());
  }

  static Future<String> _hash(List<int> bytes) =>
      bytes.length < 1 << 20 ? Future.value('${sha256.convert(bytes)}') : Isolate.run(() => '${sha256.convert(bytes)}');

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
    void Function(int sent)? onBytes,
  }) async {
    for (var attempt = 1;; attempt++) {
      _checkCancelled();
      try {
        final moved = Stopwatch()..start();
        final req = _Request(method, Uri.parse(url), body ?? const [], (n) {
          _checkCancelled();
          moved.reset();
          onBytes?.call(n);
        })
          ..headers.addAll({...headers(), ...extra});
        final res = await _unlessStalled(client.send(req).then(http.Response.fromStream), moved);
        final data = _decode(res.body);
        if (res.statusCode < 200 || res.statusCode >= 300) throw _error(res.statusCode, data);
        onReply?.call(data);
        return data;
      } catch (e) {
        final isFinal = e is ChunkedUploadException && _finalStatuses.contains(e.statusCode);
        _checkCancelled();
        if (isFinal || attempt >= _maxTries) rethrow;
        await Future<void>.delayed(pollInterval * attempt);
      }
    }
  }

  static Future<T> _unlessStalled<T>(Future<T> work, Stopwatch moved) {
    final result = Completer<T>();
    final watch = Timer.periodic(const Duration(seconds: 10), (_) {
      if (moved.elapsed > _stall && !result.isCompleted) {
        result.completeError(TimeoutException('The connection stopped responding', _stall));
      }
    });
    work.then((v) {
      if (!result.isCompleted) result.complete(v);
    }, onError: (Object e, StackTrace t) {
      if (!result.isCompleted) result.completeError(e, t);
    });
    return result.future.whenComplete(watch.cancel);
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

/// A request that tells how much of its body has gone out.
class _Request extends http.BaseRequest {
  final List<int> body;
  final void Function(int sent) onBytes;
  _Request(super.method, super.url, this.body, this.onBytes) {
    contentLength = body.length;
  }

  @override
  http.ByteStream finalize() {
    super.finalize();
    return http.ByteStream(_pieces());
  }

  Stream<List<int>> _pieces() async* {
    if (body.isEmpty) return;
    onBytes(0);
    const piece = 256 * 1024;
    final bytes = body is Uint8List ? body as Uint8List : Uint8List.fromList(body);
    for (var at = 0; at < bytes.length; at += piece) {
      final end = math.min(at + piece, bytes.length);
      yield Uint8List.sublistView(bytes, at, end);
      onBytes(end);
    }
  }
}
