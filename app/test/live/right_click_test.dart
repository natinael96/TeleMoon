import 'dart:io';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:app/main.dart';
import 'harness.dart';

/// Right click on the real drive screen.
void main() {
  LiveTestWidgetsFlutterBinding();
  setUp(() => HttpOverrides.global = null);
  // The fonts of the drive screen are kept in the app's folder.
  setUp(() => TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('plugins.flutter.io/path_provider'), (_) async => Directory.systemTemp.path));
  setUpLive();

  testWidgets('rename, trash and new folder by right click', skip: base == null, (tester) async {
    await (await SharedPreferences.getInstance()).setString('sync_folder', root.path); // never the real one
    await web.folder('Wedding');
    await tester.pumpWidget(const MaterialApp(home: DriveScreen(channelName: 'Moon')));

    Future<void> until(Finder f, [Matcher m = findsOneWidget]) async {
      for (var i = 0; i < 100 && !m.matches(f, {}); i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(f, m);
    }

    Future<void> settle() => tester.pump(const Duration(milliseconds: 400));

    await until(find.text('Wedding'));
    await tester.tap(find.text('Wedding'), buttons: kSecondaryButton);
    await until(find.text('Rename'));
    expect(find.text('Refresh'), findsNothing, reason: 'the folder menu, not the one of the empty space');
    await settle();
    await tester.tap(find.text('Rename'));
    await until(find.byType(TextField));
    await tester.enterText(find.byType(TextField), 'Party');
    await settle();
    await tester.tap(find.widgetWithText(ElevatedButton, 'Rename'));
    await until(find.byType(TextField), findsNothing);
    await until(find.text('Party'));
    expect(await web.names(), ['Party']);
    await settle();

    await tester.tapAt(const Offset(600, 450), buttons: kSecondaryButton);
    await until(find.text('Refresh'));
    await settle();
    await tester.tap(find.text('New folder'));
    await until(find.byType(TextField));
    await tester.enterText(find.byType(TextField), 'Songs');
    await settle();
    await tester.tap(find.widgetWithText(ElevatedButton, 'Create'));
    await until(find.byType(TextField), findsNothing);
    await until(find.text('Songs'));
    await settle();

    await tester.longPress(find.text('Party'));
    await until(find.text('Move to trash'));
    await settle();
    await tester.tap(find.text('Move to trash'));
    await until(find.text('Move "Party" to the trash?'));
    await settle();
    await tester.tap(find.widgetWithText(ElevatedButton, 'Move to trash'));
    await until(find.byType(AlertDialog), findsNothing);
    await until(find.text('Party'), findsNothing);
    expect(await web.names(), ['Songs']);
  });
}
