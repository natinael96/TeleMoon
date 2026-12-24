import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';
import 'chunked_upload.dart';
import 'sync/sync_api.dart' show hashFile;

class ApiException implements Exception {
  final String message;
  ApiException(this.message);

  @override
  String toString() => message;
}

class ApiService {
  static final ApiService _instance = ApiService._internal();
  factory ApiService() => _instance;
  ApiService._internal();

  String? _customBaseUrl;
  String? _token;
  Map<String, dynamic>? _user;

  /// Called after a session ended because the server no longer accepts it.
  VoidCallback? onSessionExpired;

  static const String productionBaseUrl = 'https://telemoon.ethiodeploy.com/api';

  String get defaultBaseUrl => productionBaseUrl;

  String get baseUrl {
    if (_customBaseUrl != null && _customBaseUrl!.isNotEmpty) {
      return _customBaseUrl!;
    }
    return defaultBaseUrl;
  }

  Future<void> init() async {
    final prefs = await SharedPreferences.getInstance();
    _token = prefs.getString('auth_token');
    
    final savedUserStr = prefs.getString('auth_user');
    if (savedUserStr != null) {
      try {
        _user = jsonDecode(savedUserStr);
      } catch (_) {}
    }

    final savedUrl = prefs.getString('server_base_url');
    if (savedUrl != null &&
        (savedUrl.contains('localhost:8080') || savedUrl.contains('10.0.2.2:8080'))) {
      await prefs.remove('server_base_url');
      _customBaseUrl = null;
    } else {
      _customBaseUrl = savedUrl;
    }

    // Try refreshing user in background if authenticated
    if (isAuthenticated) {
      unawaited(fetchMe().catchError((_) => null));
    }
  }

  Future<void> setBaseUrl(String url) async {
    var formatted = url.trim().replaceFirst(RegExp(r'/+$'), '');
    if (!formatted.contains('://')) {
      final local = RegExp(r'^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)').hasMatch(formatted);
      formatted = '${local ? 'http' : 'https'}://$formatted';
    }
    if (!formatted.endsWith('/api') && !formatted.contains('/api/')) {
      formatted = '$formatted/api';
    }
    await _forgetSessionUnless(formatted);
    _customBaseUrl = formatted;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('server_base_url', formatted);
  }

  /// A session belongs to one server and must not be sent to another.
  Future<void> _forgetSessionUnless(String nextBaseUrl) async {
    if (isAuthenticated && Uri.parse(nextBaseUrl).authority != Uri.parse(baseUrl).authority) await clearToken();
  }

  Future<void> resetBaseUrl() async {
    await _forgetSessionUnless(defaultBaseUrl);
    _customBaseUrl = null;
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove('server_base_url');
  }

  Future<void> setToken(String token) async {
    _token = token;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('auth_token', token);
  }

  Future<void> setUser(Map<String, dynamic>? user) async {
    _user = user;
    final prefs = await SharedPreferences.getInstance();
    if (user != null) {
      await prefs.setString('auth_user', jsonEncode(user));
    } else {
      await prefs.remove('auth_user');
    }
  }

  Future<void> clearToken() async {
    _token = null;
    _user = null;
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove('auth_token');
    await prefs.remove('auth_user');
  }

  /// Ends the session when [res] says the server refuses it (expired, or signed out everywhere).
  Future<void> _checkSession(http.Response res, String? sentToken) async {
    if (res.statusCode == 401 && sentToken != null && sentToken == _token) await sessionExpired();
  }

  Future<void> sessionExpired() async {
    if (_token == null) return;
    await clearToken();
    onSessionExpired?.call();
  }

  bool get isAuthenticated => _token != null;
  String? get token => _token;
  Map<String, dynamic>? get currentUser => _user;
  String? get channelId => _user?['channel_id']?.toString();
  String? get handle => _user?['handle']?.toString();
  bool get hasChannel => channelId != null && channelId!.trim().isNotEmpty;

  Map<String, String> get _headers => {
        'Content-Type': 'application/json',
        if (_token != null) 'Authorization': 'Bearer $_token',
      };

  Future<Map<String, dynamic>> login(String rawHandle, String password) => _enter('/auth/login', rawHandle, password);

  /// Creates an account and signs in to it.
  Future<Map<String, dynamic>> signUp(String rawHandle, String password, {String? inviteCode}) =>
      _enter('/auth/signup', rawHandle, password, inviteCode: inviteCode);

  /// Whether this server takes new people: "open", "invite" or "closed". Older servers do not say.
  Future<String> signupMode() async {
    try {
      final res = await http.get(Uri.parse('$baseUrl/public-status')).timeout(const Duration(seconds: 10));
      return (jsonDecode(res.body) as Map)['signup'] as String? ?? 'open';
    } catch (_) {
      return 'open'; // the server still decides
    }
  }

  Future<Map<String, dynamic>> startTelegramLink() => _call('POST', '/tg/link', {});
  Future<Map<String, dynamic>> telegramLink() => _call('GET', '/tg/link');

  /// Asks for a password reset. The reply has the bot link and the secret that goes with the code.
  Future<Map<String, dynamic>> forgotPassword(String rawHandle) => _call('POST', '/auth/forgot', {'handle': rawHandle.trim()});

  Future<Map<String, dynamic>> resetPassword(String secret, String code, String password) =>
      _signIn('/auth/reset', {'secret': secret, 'code': code, 'password': password});

  Future<Map<String, dynamic>> _enter(String path, String rawHandle, String password, {String? inviteCode}) => _signIn(path, {
        'handle': rawHandle.trim().replaceFirst(RegExp(r'^@'), '').toLowerCase(),
        'password': password,
        if (inviteCode != null && inviteCode.trim().isNotEmpty) 'inviteCode': inviteCode.trim(),
      });

  Future<Map<String, dynamic>> _signIn(String path, Map<String, dynamic> body) async {
    final endpoint = '$baseUrl$path';
    try {
      final res = await http
          .post(
            Uri.parse(endpoint),
            headers: const {'Content-Type': 'application/json'},
            body: jsonEncode(body),
          )
          .timeout(const Duration(seconds: 15));

      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = _decodeMap(res);
        if (data['token'] is! String || data['user'] is! Map) {
          throw ApiException('That address did not answer like a TeleMoon server.');
        }
        await setToken(data['token'] as String);
        await setUser(Map<String, dynamic>.from(data['user'] as Map));
        return data;
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>?> fetchMe() async {
    if (!isAuthenticated) return null;
    final sentToken = _token;
    final endpoint = '$baseUrl/auth/me';
    try {
      final res = await http
          .get(Uri.parse(endpoint), headers: _headers)
          .timeout(const Duration(seconds: 10));

      if (sentToken != _token) return _user; // someone else signed in meanwhile
      await _checkSession(res, sentToken);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = jsonDecode(res.body);
        if (data['user'] != null && data['user'] is Map) {
          final u = Map<String, dynamic>.from(data['user']);
          await setUser(u);
          return u;
        }
      }
    } catch (_) {}
    return _user;
  }

  Future<Map<String, dynamic>> getStatus() async {
    final endpoint = '$baseUrl/status';
    try {
      final res = await http.get(Uri.parse(endpoint), headers: _headers).timeout(const Duration(seconds: 10));
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return jsonDecode(res.body);
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<List<Map<String, dynamic>>> getDialogs() async {
    final endpoint = '$baseUrl/tg/dialogs';
    try {
      final res = await http
          .get(Uri.parse(endpoint), headers: _headers)
          .timeout(const Duration(seconds: 15));

      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = jsonDecode(res.body);
        if (data['dialogs'] is List) {
          return List<Map<String, dynamic>>.from(
            (data['dialogs'] as List).map((x) => Map<String, dynamic>.from(x)),
          );
        }
        return [];
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>> connectLink(String link) async {
    final endpoint = '$baseUrl/tg/connect';
    try {
      final res = await http
          .post(
            Uri.parse(endpoint),
            headers: _headers,
            body: jsonEncode({'link': link}),
          )
          .timeout(const Duration(seconds: 25));

      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = jsonDecode(res.body);
        final cid = data['id']?.toString() ?? link;
        if (_user != null) {
          final updated = Map<String, dynamic>.from(_user!);
          updated['channel_id'] = cid;
          await setUser(updated);
        }
        return data;
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>> setChannel(String channelId) async {
    final endpoint = '$baseUrl/user/channel';
    try {
      final res = await http
          .post(
            Uri.parse(endpoint),
            headers: _headers,
            body: jsonEncode({'channel_id': channelId}),
          )
          .timeout(const Duration(seconds: 15));

      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = jsonDecode(res.body);
        final resolvedId = data['channel_id']?.toString() ?? channelId;
        if (_user != null) {
          final updated = Map<String, dynamic>.from(_user!);
          updated['channel_id'] = resolvedId;
          await setUser(updated);
        }
        return data;
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>> connectOrSetChannel(String input) async {
    final trimmed = input.trim();
    if (trimmed.startsWith('@') ||
        trimmed.startsWith('tg://') ||
        trimmed.contains('t.me') ||
        trimmed.contains('telegram.me') ||
        trimmed.contains('telegram.dog')) {
      return await connectLink(trimmed);
    } else {
      return await setChannel(trimmed);
    }
  }

  /// Origin URL without trailing `/api` for building shareable Drop / Upload links.
  String get originUrl {
    final u = baseUrl;
    if (u.endsWith('/api')) {
      return u.substring(0, u.length - 4);
    }
    return u;
  }

  /// Normalizes a user-pasted small upload key (`4829`, `#qq`, or full `#/d/...` URL).
  static String cleanDropCode(String raw) {
    var clean = raw.trim();
    if (clean.isEmpty) return '';
    clean = clean
        .replaceFirst(RegExp(r'^https?://[^/]+', caseSensitive: false), '')
        .replaceFirst(RegExp(r'^/?#+\/?'), '')
        .replaceFirst(RegExp(r'^/?(d|drop|u)/', caseSensitive: false), '')
        .split('?')[0]
        .split('#')[0]
        .replaceAll(RegExp(r'/+$'), '')
        .replaceFirst(RegExp(r'^#+'), '')
        .trim();
    return clean;
  }

  Future<List<Map<String, dynamic>>> getAllDropLinks() async {
    final endpoint = '$baseUrl/drop-links';
    try {
      final res = await http
          .get(Uri.parse(endpoint), headers: _headers)
          .timeout(const Duration(seconds: 15));
      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = jsonDecode(res.body);
        final list = data['dropLinks'] as List<dynamic>? ?? const [];
        return list.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<List<Map<String, dynamic>>> getDropLinks(String folderId) async {
    final endpoint = '$baseUrl/folders/${Uri.encodeComponent(folderId)}/drop-links';
    try {
      final res = await http
          .get(Uri.parse(endpoint), headers: _headers)
          .timeout(const Duration(seconds: 15));
      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = jsonDecode(res.body);
        final list = data['dropLinks'] as List<dynamic>? ?? const [];
        return list.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>> createDropLink(
    String folderId, {
    String? code,
    String? password,
    String? title,
  }) async {
    final endpoint = '$baseUrl/folders/${Uri.encodeComponent(folderId)}/drop-links';
    final body = <String, dynamic>{};
    final cleaned = code != null ? cleanDropCode(code) : '';
    if (cleaned.isNotEmpty) body['code'] = cleaned;
    if (password != null && password.isNotEmpty) body['password'] = password;
    if (title != null && title.trim().isNotEmpty) body['title'] = title.trim();

    try {
      final res = await http
          .post(Uri.parse(endpoint), headers: _headers, body: jsonEncode(body))
          .timeout(const Duration(seconds: 15));
      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = jsonDecode(res.body);
        return Map<String, dynamic>.from(data['dropLink'] as Map);
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>> updateDropLink(
    String id, {
    String? code,
    String? password,
    bool? isActive,
    String? title,
  }) async {
    final endpoint = '$baseUrl/drop-links/${Uri.encodeComponent(id)}';
    final body = <String, dynamic>{};
    if (code != null) {
      final cleaned = cleanDropCode(code);
      if (cleaned.isNotEmpty) body['code'] = cleaned;
    }
    if (password != null) body['password'] = password;
    if (isActive != null) body['is_active'] = isActive;
    if (title != null) body['title'] = title;

    try {
      final res = await http
          .patch(Uri.parse(endpoint), headers: _headers, body: jsonEncode(body))
          .timeout(const Duration(seconds: 15));
      if (res.statusCode >= 200 && res.statusCode < 300) {
        final data = jsonDecode(res.body);
        return Map<String, dynamic>.from(data['dropLink'] as Map);
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<void> deleteDropLink(String id) async {
    final endpoint = '$baseUrl/drop-links/${Uri.encodeComponent(id)}';
    try {
      final res = await http
          .delete(Uri.parse(endpoint), headers: _headers)
          .timeout(const Duration(seconds: 15));
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return;
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>> getDropInfo(String rawCode) async {
    final clean = cleanDropCode(rawCode);
    if (clean.isEmpty) {
      throw ApiException('Please enter an upload key');
    }
    final endpoint = '$baseUrl/drop/${Uri.encodeComponent(clean)}';
    try {
      final res = await http
          .get(Uri.parse(endpoint), headers: const {'Accept': 'application/json'})
          .timeout(const Duration(seconds: 15));
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return Map<String, dynamic>.from(jsonDecode(res.body) as Map);
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>> verifyDropPassword(String rawCode, String password) async {
    final clean = cleanDropCode(rawCode);
    final endpoint = '$baseUrl/drop/${Uri.encodeComponent(clean)}/verify';
    try {
      final res = await http
          .post(
            Uri.parse(endpoint),
            headers: const {'Content-Type': 'application/json', 'Accept': 'application/json'},
            body: jsonEncode({'password': password}),
          )
          .timeout(const Duration(seconds: 15));
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return Map<String, dynamic>.from(jsonDecode(res.body) as Map);
      }
      throw ApiException(_extractError(res, endpoint));
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  /// Uploads a local [File] to an active Upload Key destination in streamed chunks.
  Future<Map<String, dynamic>> uploadFileToDrop({
    required String code,
    required String ticket,
    required File file,
    String? name,
    void Function(int sent, int total)? onProgress,
  }) async {
    final fullHash = await hashFile(file.path);
    final raf = await file.open(mode: FileMode.read);
    try {
      return await _uploadToDrop(
        code: code,
        ticket: ticket,
        name: name ?? file.path.split(Platform.pathSeparator).last,
        totalSize: await raf.length(),
        fullHash: fullHash,
        read: ChunkedUploader.fileReader(raf),
        clientModifiedAt: file.lastModifiedSync().millisecondsSinceEpoch,
        onProgress: onProgress,
      );
    } finally {
      await raf.close();
    }
  }

  /// Uploads in-memory bytes to an active Upload Key destination.
  Future<Map<String, dynamic>> uploadBytesToDrop({
    required String code,
    required String ticket,
    required String name,
    required List<int> bytes,
    String? mime,
    int? clientModifiedAt,
    void Function(int sent, int total)? onProgress,
  }) async {
    return _uploadToDrop(
      code: code,
      ticket: ticket,
      name: name,
      totalSize: bytes.length,
      fullHash: sha256.convert(bytes).toString(),
      read: (start, end) async => bytes.sublist(start, end),
      mime: mime,
      clientModifiedAt: clientModifiedAt,
      onProgress: onProgress,
    );
  }

  Future<Map<String, dynamic>> _uploadToDrop({
    required String code,
    required String ticket,
    required String name,
    required int totalSize,
    required String fullHash,
    required Future<List<int>> Function(int start, int end) read,
    String? mime,
    int? clientModifiedAt,
    void Function(int sent, int total)? onProgress,
  }) async {
    final encodedCode = Uri.encodeComponent(cleanDropCode(code));

    final initEndpoint = '$baseUrl/drop/$encodedCode/uploads';
    final dropHeaders = {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'X-Drop-Ticket': ticket,
    };

    try {
      final initRes = await http
          .post(
            Uri.parse(initEndpoint),
            headers: dropHeaders,
            body: jsonEncode({
              'name': name,
              'size': totalSize,
              'mime': ?mime,
              'hash': fullHash,
              'clientModifiedAt': ?clientModifiedAt,
            }),
          )
          .timeout(const Duration(seconds: 30));

      if (initRes.statusCode < 200 || initRes.statusCode >= 300) {
        throw ApiException(_extractError(initRes, initEndpoint));
      }

      final initData = Map<String, dynamic>.from(jsonDecode(initRes.body) as Map);
      if (initData['dedup'] == true) {
        onProgress?.call(totalSize, totalSize);
        return Map<String, dynamic>.from(initData['node'] as Map);
      }

      final uploadId = initData['id'] as String;
      final chunkSize = (initData['chunkSize'] as int?) ?? (1024 * 1024 * 1024);
      var currentTicket = ticket;
      final client = http.Client();
      try {
        return await ChunkedUploader(
          uploadUrl: '$baseUrl/drop/$encodedCode/uploads/${Uri.encodeComponent(uploadId)}',
          headers: () => {'X-Drop-Ticket': currentTicket},
          length: totalSize,
          partSize: chunkSize,
          read: read,
          client: client,
          onReply: (r) => currentTicket = (r['ticket'] as String?) ?? currentTicket,
          onProgress: onProgress,
        ).run();
      } on ChunkedUploadException catch (e) {
        throw ApiException(e.message);
      } finally {
        client.close();
      }
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, initEndpoint));
    }
  }

  /// One JSON request with the session. Ends the session if the server refuses it.
  Future<Map<String, dynamic>> _call(String method, String path, [Map<String, dynamic>? body]) async {
    final endpoint = '$baseUrl$path';
    final sentToken = _token;
    try {
      final req = http.Request(method, Uri.parse(endpoint))..headers.addAll(_headers);
      if (body != null) req.body = jsonEncode(body);
      final client = http.Client();
      try {
        final res = await client.send(req).then(http.Response.fromStream).timeout(const Duration(seconds: 15));
        if (res.statusCode >= 200 && res.statusCode < 300) return _decodeMap(res);
        await _checkSession(res, sentToken);
        throw ApiException(res.statusCode == 401 ? 'Please sign in again.' : _extractError(res, endpoint));
      } finally {
        client.close();
      }
    } on ApiException {
      rethrow;
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  Future<Map<String, dynamic>> getChildren(String folderId) =>
      _call('GET', '/nodes/${Uri.encodeComponent(folderId)}/children');

  Future<Map<String, dynamic>> createFolder(String parentId, String name) =>
      _call('POST', '/folders', {'parentId': parentId, 'name': name});

  Future<void> renameNode(String id, String name) => _call('PATCH', '/nodes/${Uri.encodeComponent(id)}', {'name': name});
  Future<void> trashNode(String id) => _call('DELETE', '/nodes/${Uri.encodeComponent(id)}');

  /// A new address anyone can open without an account.
  Future<String> createLink(String id) async {
    final link = (await _call('POST', '/nodes/${Uri.encodeComponent(id)}/share', {}))['link'] as Map;
    return Uri.parse(baseUrl).resolve('/s/${link['code']}').toString();
  }

  Future<Map<String, dynamic>> getShared() => _call('GET', '/shared');
  Future<Map<String, dynamic>> getTrash() => _call('GET', '/trash');
  Future<Map<String, dynamic>> restore(String id) => _call('POST', '/nodes/${Uri.encodeComponent(id)}/restore', {});
  Future<Map<String, dynamic>> getPeople(String id) => _call('GET', '/nodes/${Uri.encodeComponent(id)}/sharing');
  Future<Map<String, dynamic>> setPerson(String id, String handle, String role) =>
      _call('PUT', '/nodes/${Uri.encodeComponent(id)}/people', {'handle': handle, 'role': role});
  Future<Map<String, dynamic>> removePerson(String id, String handle) =>
      _call('DELETE', '/nodes/${Uri.encodeComponent(id)}/people/${Uri.encodeComponent(handle)}');

  /// Playable parts of a video too large for one Telegram message.
  Future<Map<String, dynamic>> getSegments(String fileId) =>
      _call('GET', '/files/${Uri.encodeComponent(fileId)}/segments');

  Future<Map<String, dynamic>> splitVideo(String fileId) =>
      _call('POST', '/files/${Uri.encodeComponent(fileId)}/segments', {});

  /// A link that opens or downloads a file outside the app. It carries a token that works for 15 minutes.
  Future<Uri> contentLink(String fileId, {bool download = false}) async {
    final media = (await _call('GET', '/auth/media-token'))['mediaToken'] as String;
    return Uri.parse('$baseUrl/files/${Uri.encodeComponent(fileId)}/content')
        .replace(queryParameters: {if (download) 'dl': '1', 't': media});
  }

  /// Uploads [file] into a drive folder. An interrupted upload of the same file continues where it stopped.
  Future<Map<String, dynamic>> uploadFile({
    required File file,
    required String folderId,
    String? name,
    void Function(int sent, int total)? onProgress,
    void Function(int saved)? onSaved,
    bool Function()? isCancelled,
  }) async {
    final endpoint = '$baseUrl/uploads';
    final fileName = name ?? file.path.split(Platform.pathSeparator).last;
    try {
      // The hash lets the server skip a file it already has. It only knows that for files that fit in one
      // Telegram message, and reading a long video twice delays its start by minutes.
      final stat = await file.stat();
      final hash = stat.size > 1 << 30 ? null : await hashFile(file.path);
      if (isCancelled?.call() ?? false) throw const UploadCancelled();
      return await resumableUpload(
        collectionUrl: endpoint,
        headers: () => {'Authorization': 'Bearer $_token'},
        file: file,
        resumeKey: '$endpoint|$handle|$folderId|$fileName|${hash ?? '${stat.size}|${stat.modified.millisecondsSinceEpoch}'}',
        body: {
          'name': fileName,
          'parentId': folderId,
          'hash': hash,
          'clientModifiedAt': stat.modified.millisecondsSinceEpoch,
        },
        onProgress: onProgress,
        onSaved: onSaved,
        isCancelled: isCancelled,
      );
    } on UploadCancelled {
      rethrow;
    } on ChunkedUploadException catch (e) {
      if (e.statusCode == 401) await sessionExpired();
      throw ApiException(e.message);
    } catch (e) {
      throw ApiException(_formatNetworkError(e, endpoint));
    }
  }

  static Map<String, dynamic> _decodeMap(http.Response res) {
    try {
      return Map<String, dynamic>.from(jsonDecode(res.body) as Map);
    } catch (_) {
      throw ApiException('That address did not answer like a TeleMoon server.');
    }
  }

  String _extractError(http.Response res, String endpoint) {
    debugPrint('[ApiService] HTTP ${res.statusCode} at $endpoint: ${res.body}');
    try {
      final decoded = jsonDecode(res.body);
      if (decoded is Map) {
        final err = decoded['error'];
        if (err is Map) {
          final msg = err['message'] ?? err['code'] ?? err.toString();
          return msg.toString();
        } else if (err is String && err.isNotEmpty) {
          return err;
        }
        final msg = decoded['message'];
        if (msg is String && msg.isNotEmpty) {
          return msg;
        }
      }
    } catch (_) {}

    final cleanBody = res.body.replaceAll(RegExp(r'<[^>]*>'), ' ').replaceAll(RegExp(r'\s+'), ' ').trim();
    if (cleanBody.isNotEmpty && cleanBody.length <= 140) {
      return cleanBody;
    }
    return res.reasonPhrase ?? 'Request failed (${res.statusCode})';
  }

  String _formatNetworkError(Object error, String endpoint) {
    final errStr = error.toString().replaceFirst('Exception: ', '');
    debugPrint('[ApiService] Network error at $endpoint: $errStr');
    if (errStr.contains('Failed host lookup') || errStr.contains('No address associated with hostname')) {
      return 'Cannot find that server. Please check your internet connection and the server address.';
    }
    if (errStr.contains('Connection refused') || errStr.contains('SocketException')) {
      return 'Cannot reach TeleMoon backend. Is the server running?';
    }
    if (errStr.contains('TimeoutException') || errStr.contains('timed out')) {
      return 'The server took too long to answer. Please try again.';
    }
    return errStr;
  }
}
