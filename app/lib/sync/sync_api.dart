import 'dart:convert';
import 'dart:io';
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:path/path.dart' as p;
import '../chunked_upload.dart';

class SyncApiException implements Exception {
  final int status;
  final String message;
  final String? code;
  SyncApiException(this.status, this.message, [this.code]);

  factory SyncApiException.from(http.Response res, String what) {
    try {
      final err = (jsonDecode(res.body) as Map)['error'];
      if (err is Map) return SyncApiException(res.statusCode, '${err['message'] ?? what}', err['code']?.toString());
      if (err != null) return SyncApiException(res.statusCode, '$err');
    } catch (_) {}
    return SyncApiException(res.statusCode, '$what failed (${res.statusCode})');
  }

  @override
  String toString() => message;
}

Future<String> _hashFile(String path) async => (await sha256.bind(File(path).openRead()).first).toString();

/// SHA-256 of a file. Larger files are read off the UI thread; for small ones starting that would cost more
/// than the work itself.
Future<String> hashFile(String path) async =>
    await File(path).length() < 2 * 1024 * 1024 ? _hashFile(path) : compute(_hashFile, path);

class SyncApiClient {
  final String baseUrl;
  final String token;
  final String deviceId;

  SyncApiClient({
    required this.baseUrl,
    required this.token,
    required this.deviceId,
  });

  static const _timeout = Duration(seconds: 30);

  Map<String, String> get _headers => {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer $token',
      };

  Future<Map<String, dynamic>> fetchDelta({required int cursor, int limit = 100}) async {
    final uri = Uri.parse('$baseUrl/sync/delta?cursor=$cursor&limit=$limit');
    final res = await http.get(uri, headers: _headers).timeout(_timeout);
    if (res.statusCode == 410) {
      throw const ResyncRequiredException();
    }
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return jsonDecode(res.body) as Map<String, dynamic>;
    }
    throw SyncApiException.from(res, 'Reading changes');
  }

  Future<Map<String, dynamic>> fetchSnapshot({String? after, int limit = 200}) async {
    final query = after != null ? '?after=$after&limit=$limit' : '?limit=$limit';
    final uri = Uri.parse('$baseUrl/sync/snapshot$query');
    final res = await http.get(uri, headers: _headers).timeout(_timeout);
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return jsonDecode(res.body) as Map<String, dynamic>;
    }
    throw SyncApiException.from(res, 'Reading the drive');
  }

  Future<Map<String, dynamic>> createFolder({
    required String parentId,
    required String name,
  }) async {
    final uri = Uri.parse('$baseUrl/folders');
    final res = await http.post(
      uri,
      headers: _headers,
      body: jsonEncode({'parentId': parentId, 'name': name}),
    ).timeout(_timeout);
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return jsonDecode(res.body) as Map<String, dynamic>;
    }
    throw SyncApiException.from(res, 'Creating the folder');
  }

  Future<void> deleteNode({
    required String nodeId,
    int? version,
  }) async {
    final uri = Uri.parse('$baseUrl/nodes/$nodeId');
    final headers = {
      ..._headers,
      if (version != null) 'If-Match': version.toString(),
    };
    final res = await http.delete(uri, headers: headers).timeout(_timeout);
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return;
    }
    if (res.statusCode == 404) return; // Already gone
    throw SyncApiException.from(res, 'Deleting');
  }

  Future<Map<String, dynamic>> moveOrRenameNode({
    required String nodeId,
    String? name,
    String? parentId,
    int? version,
  }) async {
    final uri = Uri.parse('$baseUrl/nodes/$nodeId');
    final headers = {
      ..._headers,
      if (version != null) 'If-Match': version.toString(),
    };
    final body = <String, dynamic>{};
    if (name != null) body['name'] = name;
    if (parentId != null) body['parentId'] = parentId;

    final res = await http.patch(uri, headers: headers, body: jsonEncode(body)).timeout(_timeout);
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return jsonDecode(res.body) as Map<String, dynamic>;
    }
    throw SyncApiException.from(res, 'Moving');
  }

  /// Uploads [file], continuing an earlier attempt at the same content if there was one.
  Future<Map<String, dynamic>> uploadFile({
    required File file,
    required String name,
    required String parentId,
    String? hash,
    int? baseVersion,
    String? replaceNodeId,
    void Function(int bytesSent, int totalBytes)? onProgress,
    void Function(int saved)? onSaved,
    bool Function()? isCancelled,
    bool Function()? shouldPause,
  }) async {
    final declared = hash ?? await hashFile(file.path);
    return resumableUpload(
      collectionUrl: '$baseUrl/uploads',
      headers: () => {'Authorization': 'Bearer $token'},
      file: file,
      resumeKey: '$baseUrl|$parentId|$name|$replaceNodeId|$baseVersion|$declared',
      body: {
        'name': name,
        'parentId': parentId,
        'hash': declared,
        'clientModifiedAt': (await file.lastModified()).millisecondsSinceEpoch,
        'deviceId': deviceId,
        'replaceNodeId': replaceNodeId,
        'baseVersion': baseVersion,
      },
      onProgress: onProgress,
      onSaved: onSaved,
      isCancelled: isCancelled,
      shouldPause: shouldPause,
      // Another folder was tracked, or the user paused: a long video must not start over for that.
      keepWhenCancelled: true,
    );
  }

  /// Downloads into [tempDir] and checks the content. Returns the finished temporary file and its hash;
  /// the caller moves it into place.
  Future<({File file, String hash})> downloadToTemp({
    required String nodeId,
    required Directory tempDir,
    String? expectedHash,
    int? expectedSize,
    void Function(int got)? onProgress,
    bool Function()? isCancelled,
  }) async {
    await tempDir.create(recursive: true);
    final temp = File(p.join(tempDir.path, '${nodeId}_${DateTime.now().microsecondsSinceEpoch}.tmp'));
    final client = http.Client();
    try {
      final request = http.Request('GET', Uri.parse('$baseUrl/files/$nodeId/content'))..headers.addAll(_headers);
      final response = await client.send(request).timeout(_timeout);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw SyncApiException.from(await http.Response.fromStream(response), 'Download');
      }
      final sink = temp.openWrite();
      var got = 0;
      try {
        // addStream waits for the disk, so a fast network cannot fill the memory.
        await sink.addStream(response.stream.timeout(const Duration(minutes: 2)).map((c) {
          if (isCancelled?.call() ?? false) throw const UploadCancelled();
          onProgress?.call(got += c.length);
          return c;
        }));
      } finally {
        await sink.close();
      }
      final size = await temp.length();
      if (expectedSize != null && size != expectedSize) {
        throw SyncApiException(0, 'The download stopped early ($size of $expectedSize bytes)');
      }
      final hash = await hashFile(temp.path);
      if (expectedHash != null && hash != expectedHash.toLowerCase()) {
        throw SyncApiException(0, 'The downloaded file does not match the stored one');
      }
      return (file: temp, hash: hash);
    } catch (_) {
      if (await temp.exists()) await temp.delete();
      rethrow;
    } finally {
      client.close();
    }
  }
}

class ResyncRequiredException implements Exception {
  const ResyncRequiredException();
  @override
  String toString() => 'ResyncRequiredException: Server journal retention expired, full snapshot required.';
}
