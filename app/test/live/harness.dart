// Runs the app's real login, upload and sync code against the real API with an in-memory Telegram.
// Start it with `npm run test:app` from the repo root; plain `flutter test` skips these tests.
// The scenarios are split over files because files run side by side.
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:path/path.dart' as p;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';
import 'package:app/api_service.dart';
import 'package:app/sync/sync_db.dart';
import 'package:app/sync/sync_engine.dart';

final base = Platform.environment['TELEMOON_TEST_API'];
var _n = DateTime.now().millisecondsSinceEpoch % 100000000;

/// Another device (say, the website) signed in to the same account.
class Web {
  final String token;
  Web(this.token);
  Map<String, String> get h => {'Authorization': 'Bearer $token', 'Content-Type': 'application/json'};

  Future<dynamic> call(String method, String path, [Object? body]) async {
    final req = http.Request(method, Uri.parse('$base$path'))..headers.addAll(h);
    if (body is List<int>) {
      req.headers['Content-Type'] = 'application/octet-stream';
      req.bodyBytes = body;
    } else if (body != null) {
      req.body = jsonEncode(body);
    }
    final res = await http.Response.fromStream(await req.send());
    if (res.statusCode >= 300) throw Exception('$method $path -> ${res.statusCode} ${res.body}');
    return jsonDecode(res.body);
  }

  Future<String> folder(String name, [String parent = 'root']) async =>
      (await call('POST', '/folders', {'parentId': parent, 'name': name}))['id'] as String;

  /// Like the website: no whole-file hash is declared.
  Future<Map<String, dynamic>> put(String name, List<int> data, {String parent = 'root', String? replace}) async {
    final up = await call('POST', '/uploads', {'name': name, 'size': data.length, 'parentId': parent, 'replaceNodeId': replace});
    final ps = up['chunkSize'] as int;
    for (var i = 0; i * ps < data.length; i++) {
      await call('PUT', '/uploads/${up['id']}/parts/$i', data.sublist(i * ps, min(data.length, (i + 1) * ps)));
    }
    return Map<String, dynamic>.from(await call('POST', '/uploads/${up['id']}/complete', {}) as Map);
  }

  Future<Map<String, dynamic>> find(String name, [String parent = 'root']) async =>
      (await list(parent)).firstWhere((c) => c['name'] == name, orElse: () => throw 'no $name in $parent');
  Future<List<Map<String, dynamic>>> list([String parent = 'root']) async =>
      List<Map<String, dynamic>>.from((await call('GET', '/nodes/$parent/children'))['children'] as List);
  Future<List<String>> names([String parent = 'root']) async =>
      (await list(parent)).map((c) => c['name'] as String).toList()..sort();
  Future<List<int>> content(String id) async => (await http.get(Uri.parse('$base/files/$id/content'), headers: h)).bodyBytes;
}

List<int> randomBytes(int n) {
  final r = Random();
  return List<int>.generate(n, (_) => r.nextInt(256));
}

final skip = base == null ? 'run with `npm run test:app`' : null;
final engine = SyncEngine.instance;
late Directory tmp;
late Directory root;
late Web web;

File f(String rel) => File(p.join(root.path, rel));
Future<void> write(String rel, String text) async {
  await f(rel).parent.create(recursive: true);
  await f(rel).writeAsString(text);
}

Future<String> newAccount() async {
  final handle = 'app_${_n++}';
  await http.post(Uri.parse('$base/auth/signup'),
      headers: {'Content-Type': 'application/json'}, body: jsonEncode({'handle': handle, 'password': 'password1'}));
  await http.post(Uri.parse('$base/test/link'),
      headers: {'Content-Type': 'application/json'}, body: jsonEncode({'handle': handle}));
  await ApiService().login(handle, 'password1');
  web = Web(ApiService().token!);
  return handle;
}

void point(Directory dir) => engine.configure(
      baseUrl: base!, token: ApiService().token!, deviceId: 'test-device', syncRoot: dir);

Future<void> sync({bool ok = true}) async {
  await engine.sync();
  if (ok) expect(engine.state.value.status, SyncStatus.idle, reason: '${engine.state.value.message} ${engine.state.value.problems}');
}

Future<List<String>> localTree() async {
  final out = <String>[];
  if (!await root.exists()) return out;
  await for (final e in root.list(recursive: true)) {
    final rel = p.relative(e.path, from: root.path).replaceAll('\\', '/');
    if (!rel.contains('.telemoon-tmp')) out.add(rel);
  }
  return out..sort();
}


void setUpLive() {
  setUpAll(() {
    sqfliteFfiInit();
    databaseFactory = databaseFactoryFfi;
  });

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    FlutterSecureStorage.setMockInitialValues({});
    tmp = await Directory.systemTemp.createTemp('telemoon_live_');
    root = Directory(p.join(tmp.path, 'TeleMoon'));
    await root.create();
    SyncDB.instance.setCustomDbPath(p.join(tmp.path, 'sync.db'));
    await engine.loadTrackingRules();
    if (base == null) return;
    await ApiService().setBaseUrl(base!);
    await newAccount();
    point(root);
    await engine.loadTrackingRules();
  });

  tearDown(() async {
    await SyncDB.instance.close();
    SyncDB.instance.setCustomDbPath(null);
    try {
      await tmp.delete(recursive: true);
    } catch (_) {}
  });
}
