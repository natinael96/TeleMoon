import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';
import 'package:app/api_service.dart';
import 'package:app/main.dart';

http.Response _json(Object body, [int code = 200]) => http.Response(jsonEncode(body), code);

void main() {
  final api = ApiService();
  final seen = <http.Request>[];

  setUpAll(() {
    sqfliteFfiInit();
    databaseFactory = databaseFactoryFfi;
    GoogleFonts.config.allowRuntimeFetching = false;
  });

  const vault = FlutterSecureStorage();
  Future<String?> plain() async => (await SharedPreferences.getInstance()).getString('auth_token');

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    FlutterSecureStorage.setMockInitialValues({});
    seen.clear();
    api.onSessionExpired = null;
    await api.clearToken();
    await api.setBaseUrl('https://moon.test');
  });

  Future<T> serve<T>(http.Response Function(http.Request) answer, Future<T> Function() body) => http.runWithClient(
      body,
      () => MockClient((r) async {
            seen.add(r);
            return answer(r);
          }));

  Future<void> enter(WidgetTester tester, http.Response Function(http.Request) answer,
      {String handle = ' @Luna ', String password = 'secret1'}) async {
    await serve(answer, () async {
      await tester.pumpWidget(const TeleMoonApp());
      await tester.enterText(find.byType(TextField).first, handle);
      await tester.enterText(find.byType(TextField).last, password);
      await tester.tap(find.text('Log in'));
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
    });
  }

  http.Response server(http.Request r, {String? channel = '-1001', bool created = false}) {
    if (r.url.path.endsWith('/auth/login') || r.url.path.endsWith('/auth/signup')) {
      return _json({
        'token': 'tok',
        'user': {'id': 'u1', 'handle': 'luna', 'channel_id': channel},
        if (created) 'created': true,
      }, created ? 201 : 200);
    }
    if (r.url.path.endsWith('/children')) return _json({'children': []});
    if (r.url.path.endsWith('/status')) return _json({'mode': 'bot'});
    return _json({'error': 'not found'}, 404);
  }

  testWidgets('signing in cleans the handle, keeps the session and opens the drive', (tester) async {
    await enter(tester, server);
    expect(jsonDecode(seen.first.body), {'handle': 'luna', 'password': 'secret1'});
    expect(find.byType(DriveScreen), findsOneWidget);
    expect(find.text('Upload'), findsOneWidget);
    expect(await vault.read(key: 'auth_token'), 'tok');
    expect(await plain(), isNull, reason: 'never readable in the settings');
    expect(api.handle, 'luna');
  });

  testWidgets('an account without storage goes to Link Storage', (tester) async {
    await enter(tester, (r) => server(r, channel: null));
    expect(find.byType(LinkStorageScreen), findsOneWidget);
  });

  testWidgets('sign up: its own button, the password twice, then Link Storage', (tester) async {
    tester.view.physicalSize = const Size(800, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    http.Response answer(http.Request r) => r.url.path.endsWith('/public-status')
        ? _json({'signup': 'invite'})
        : server(r, channel: null, created: true);
    await serve(answer, () async {
      Future<void> settle() async {
        for (var i = 0; i < 10; i++) {
          await tester.pump(const Duration(milliseconds: 100));
        }
      }

      await tester.pumpWidget(const TeleMoonApp());
      await tester.tap(find.text('Sign up'));
      await settle();
      await tester.enterText(find.byType(TextField).at(0), 'Luna');
      await tester.enterText(find.byType(TextField).at(1), 'secret1');
      await tester.enterText(find.byType(TextField).at(2), 'secret2');
      await tester.enterText(find.byType(TextField).at(3), ' moon ');
      await tester.tap(find.text('Create account'));
      await settle();
      expect(find.text('The two passwords are not the same.'), findsOneWidget);
      await tester.enterText(find.byType(TextField).at(2), 'secret1');
      await tester.tap(find.text('Create account'));
      await settle();
    });
    final sent = seen.firstWhere((r) => r.url.path.endsWith('/auth/signup'));
    expect(jsonDecode(sent.body), {'handle': 'luna', 'password': 'secret1', 'inviteCode': 'moon'});
    expect(find.byType(LinkStorageScreen), findsOneWidget);
    expect(find.text('Connect Telegram'), findsOneWidget);
  });

  testWidgets('a server that takes nobody new says so', (tester) async {
    await serve((_) => _json({'signup': 'closed'}), () async {
      await tester.pumpWidget(const TeleMoonApp());
      await tester.tap(find.text('Sign up'));
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump(const Duration(milliseconds: 100));
    });
    expect(find.textContaining('not taking new accounts'), findsOneWidget);
    expect(tester.widget<ElevatedButton>(find.byType(ElevatedButton)).onPressed, isNull);
  });

  testWidgets('a wrong password stays on the login screen and says why', (tester) async {
    await enter(tester, (_) => _json({'error': 'Invalid handle or password'}, 401));
    expect(find.text('Invalid handle or password'), findsOneWidget);
    expect(find.byType(AuthScreen), findsOneWidget);
    expect(api.isAuthenticated, isFalse);
  });

  testWidgets('a web page instead of a server is not a login', (tester) async {
    await enter(tester, (_) => http.Response('<html>welcome</html>', 200));
    expect(find.textContaining('did not answer like a TeleMoon server'), findsOneWidget);
    expect(api.isAuthenticated, isFalse);
  });

  testWidgets('an ended session leads back to login with a reason', (tester) async {
    await enter(tester, server);
    await serve((_) => _json({'error': 'unauthorized'}, 401), () async {
      await tester.tap(find.byTooltip('Refresh files'));
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
    });
    expect(find.byType(AuthScreen), findsOneWidget);
    expect(find.textContaining('Your session has ended'), findsOneWidget);
    expect(await vault.read(key: 'auth_token'), isNull);
  });

  test('the saved session survives a restart, also without internet', () async {
    FlutterSecureStorage.setMockInitialValues({'auth_token': 'tok'});
    SharedPreferences.setMockInitialValues({
      'auth_user': jsonEncode({'handle': 'luna', 'channel_id': '-1001'}),
    });
    await serve((_) => throw http.ClientException('offline'), () async {
      await api.init();
      await api.fetchMe();
    });
    expect(api.isAuthenticated, isTrue);
    expect(api.hasChannel, isTrue);
  });

  test('a session saved in plain text by an older version is moved, once', () async {
    SharedPreferences.setMockInitialValues({'auth_token': 'old-tok'});
    await serve((_) => throw http.ClientException('offline'), api.init);
    expect(api.token, 'old-tok');
    expect(await plain(), isNull);
    expect(await vault.read(key: 'auth_token'), 'old-tok');
    await serve((_) => throw http.ClientException('offline'), api.init);
    expect(api.token, 'old-tok');
  });

  test('an expired saved session is dropped at start', () async {
    var told = 0;
    await api.setToken('old');
    api.onSessionExpired = () => told++;
    await serve((_) => _json({'error': 'unauthorized'}, 401), api.fetchMe);
    expect(api.isAuthenticated, isFalse);
    expect(told, 1);
  });

  test('server addresses are completed, and a session never goes to another server', () async {
    await api.setToken('tok');
    await api.setBaseUrl('https://moon.test/');
    expect(api.isAuthenticated, isTrue);
    await api.setBaseUrl('other.example.com');
    expect(api.baseUrl, 'https://other.example.com/api');
    expect(api.isAuthenticated, isFalse);
    await api.setBaseUrl('192.168.1.5:8080');
    expect(api.baseUrl, 'http://192.168.1.5:8080/api');
  });
}
