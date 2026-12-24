import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:app/api_service.dart';
import 'package:app/widgets/connect_telegram.dart';
import 'harness.dart';

/// Signing up and connecting Telegram, with the server's real code and a pretend Telegram.
void main() {
  LiveTestWidgetsFlutterBinding();
  setUp(() => HttpOverrides.global = null);
  setUpLive();

  testWidgets('sign up, open the bot, pick a channel', skip: base == null, (tester) async {
    final api = ApiService();
    await api.signUp('fresh_${api.handle}', 'password1');
    expect(api.hasChannel, isFalse);
    expect(await api.signupMode(), 'open');
    await expectLater(api.signUp(api.handle!, 'password1'), throwsA(predicate((e) => '$e'.contains('already taken'))));

    String? channel;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          child: ConnectTelegram(
            pollEvery: const Duration(milliseconds: 300),
            onConnected: (id, title) => channel = '$id $title',
            open: (url) async {
              expect(url.toString(), startsWith('https://t.me/moon_test_bot?start='));
              await http.post(Uri.parse('$base/test/telegram-pick'),
                  headers: {'Content-Type': 'application/json'}, body: '{"code":"${url.queryParameters['start']}"}');
              return true;
            },
          ),
        ),
      ),
    ));
    await tester.tap(find.text('Connect Telegram'));
    for (var i = 0; i < 100 && channel == null; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(channel, '-100777111222 App test');
    expect((await api.fetchMe())!['channel_id'], '-100777111222');
  });
}
