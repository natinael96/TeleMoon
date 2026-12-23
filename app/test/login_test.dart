import 'dart:convert';
import 'package:flutter/material.dart';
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

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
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
      await tester.tap(find.text('Enter'));
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
    });
  }

  http.Response server(http.Request r, {String? channel = '-1001', bool created = false}) {
    if (r.url.path.endsWith('/auth/enter')) {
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
    expect((await SharedPreferences.getInstance()).getString('auth_token'), 'tok');
    expect(api.handle, 'luna');
  });

  testWidgets('an account without storage goes to Link Storage', (tester) async {
    await enter(tester, (r) => server(r, channel: null));
    expect(find.byType(LinkStorageScreen), findsOneWidget);
  });

  testWidgets('a newly claimed handle is announced, since it may be a typo', (tester) async {
    await enter(tester, (r) => server(r, created: true));
    expect(find.text('New account @luna created.'), findsOneWidget);
  });

  testWidgets('a wrong password stays on the login screen and says why', (tester) async {
    await enter(tester, (_) => _json({'error': 'wrong password for @luna'}, 401));
    expect(find.text('wrong password for @luna'), findsOneWidget);
    expect(find.byType(AuthScreen), findsOneWidget);
    expect(api.isAuthenticated, isFalse);
  });

  testWidgets('an unknown handle on a closed server is explained', (tester) async {
    await enter(tester, (_) => _json({'error': 'Sign-up is disabled'}, 403));
    expect(find.textContaining('There is no account @luna'), findsOneWidget);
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
    expect((await SharedPreferences.getInstance()).getString('auth_token'), isNull);
  });

  test('the saved session survives a restart, also without internet', () async {
    SharedPreferences.setMockInitialValues({
      'auth_token': 'tok',
      'auth_user': jsonEncode({'handle': 'luna', 'channel_id': '-1001'}),
    });
    await serve((_) => throw http.ClientException('offline'), () async {
      await api.init();
      await api.fetchMe();
    });
    expect(api.isAuthenticated, isTrue);
    expect(api.hasChannel, isTrue);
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
