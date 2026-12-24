import 'dart:convert';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:app/api_service.dart';
import 'package:app/widgets/forgot_password.dart';
import 'package:app/widgets/shared_and_trash.dart';
import 'harness.dart';

/// Sharing, trash and password reset against the server's real code and a pretend Telegram.
void main() {
  LiveTestWidgetsFlutterBinding();
  setUp(() => HttpOverrides.global = null);
  setUpLive();

  Future<List> opened(String start) async {
    final res = await http.post(Uri.parse('$base/test/telegram-start'),
        headers: {'Content-Type': 'application/json'}, body: jsonEncode({'start': start, 'uid': 99}));
    return (jsonDecode(res.body) as Map)['said'] as List;
  }

  Future<void> waitFor(WidgetTester tester, Finder finder) async {
    for (var i = 0; i < 100 && finder.evaluate().isEmpty; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(finder, findsWidgets);
  }

  testWidgets('share a folder, open it as the other person, trash and restore', skip: base == null, (tester) async {
    final api = ApiService();
    final owner = api.handle!;
    final guest = 'g_$owner';
    await api.signUp(guest, 'password1');
    await api.signUp('o_$owner', 'password1');
    final folder = await api.createFolder('root', 'Together');
    await api.createFolder(folder['id'] as String, 'Inside');

    await tester.pumpWidget(MaterialApp(home: Scaffold(body: PeopleDialog(node: folder))));
    await waitFor(tester, find.text('Only you, so far.'));
    await tester.enterText(find.byType(TextField), 'nobody_at_all');
    await tester.tap(find.text('Add'));
    await waitFor(tester, find.textContaining('no TeleMoon account'));
    await tester.enterText(find.byType(TextField), guest);
    await tester.tap(find.text('Add'));
    await waitFor(tester, find.byTooltip('Remove @$guest'));

    await api.login(guest, 'password1');
    await tester.pumpWidget(const MaterialApp(home: SharedScreen()));
    await waitFor(tester, find.text('Together'));
    await tester.tap(find.text('Together'));
    await waitFor(tester, find.text('Inside'));
    expect(find.byTooltip('Upload files'), findsNothing, reason: 'viewers cannot add');

    await api.login('o_$owner', 'password1');
    await api.setPerson(folder['id'] as String, guest, 'editor');
    await api.login(guest, 'password1');
    await tester.pumpWidget(const MaterialApp(key: ValueKey(2), home: SharedScreen()));
    await waitFor(tester, find.text('Together'));
    await tester.tap(find.text('Together'));
    await waitFor(tester, find.byTooltip('Upload files'));

    await api.login('o_$owner', 'password1');
    await http.delete(Uri.parse('$base/nodes/${folder['id']}'), headers: {'Authorization': 'Bearer ${api.token}'});
    await tester.pumpWidget(const MaterialApp(home: TrashScreen()));
    await waitFor(tester, find.text('Together'));
    expect(find.text('Inside'), findsNothing);
    await tester.tap(find.text('Restore'));
    await waitFor(tester, find.text('The trash is empty.'));
  });

  testWidgets('a forgotten password is set again through Telegram', skip: base == null, (tester) async {
    final api = ApiService();
    final handle = 'f_${api.handle}';
    await api.signUp(handle, 'password1');
    final link = await http.post(Uri.parse('$base/tg/link'),
        headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ${api.token}'}, body: '{"purpose":"reset","password":"password1"}');
    await opened((jsonDecode(link.body) as Map)['url'].toString().split('start=').last);
    await api.clearToken();

    String? code;
    Object? result;
    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (context) => TextButton(
          onPressed: () async => result = await showDialog<Map<String, dynamic>>(
            context: context,
            builder: (_) => ForgotPasswordDialog(
              handle: handle,
              open: (url) async {
                code = RegExp(r'\n(\d{8})\n').firstMatch('${(await opened(url.queryParameters['start']!)).last}')?.group(1);
                return true;
              },
            ),
          ),
          child: const Text('go'),
        ),
      ),
    ));
    await tester.tap(find.text('go'));
    await tester.pump(const Duration(milliseconds: 400));
    await tester.tap(find.text('Continue in Telegram'));
    await waitFor(tester, find.text('Save and sign in'));
    for (var i = 0; i < 50 && code == null; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    await tester.pump(const Duration(milliseconds: 300));
    await tester.enterText(find.byType(TextField).first, code!);
    await tester.enterText(find.byType(TextField).last, 'password2');
    await tester.tap(find.text('Save and sign in'));
    for (var i = 0; i < 100 && result == null; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(result, isNotNull);
    expect(api.isAuthenticated, isTrue);
    await expectLater(api.login(handle, 'password1'), throwsA(anything));
    await api.login(handle, 'password2');
  });
}
