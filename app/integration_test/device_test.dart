// Runs the real app on a device or emulator, with its real plugins, against the test server.
// See "On a phone or emulator" in app/README.md.
import 'dart:convert';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:integration_test/integration_test.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:app/api_service.dart';
import 'package:app/main.dart' as app;
import 'package:app/sync/sync_engine.dart';
import 'package:app/sync/sync_setup.dart';
import 'package:app/upload_queue.dart';

const base = String.fromEnvironment('TELEMOON_TEST_API');

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('sign in, upload, sync both ways, sign out', (tester) async {
    expect(base, isNotEmpty, reason: 'pass --dart-define=TELEMOON_TEST_API=...');
    final handle = 'dev_${DateTime.now().millisecondsSinceEpoch % 1000000000}';
    Future<http.Response> post(String path, Object body) => http.post(Uri.parse('$base$path'),
        headers: {'Content-Type': 'application/json'}, body: jsonEncode(body));
    expect((await post('/auth/signup', {'handle': handle, 'password': 'password1'})).statusCode, 201);
    await post('/test/link', {'handle': handle});

    Future<void> until(bool Function() done, String what) async {
      for (var i = 0; i < 300 && !done(); i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(done(), isTrue, reason: what);
    }

    bool shows(Finder f) => f.evaluate().isNotEmpty;

    // Start signed out, whatever an earlier run left behind.
    await ApiService().init();
    await ApiService().clearToken();
    await ApiService().setBaseUrl(base);
    app.main();
    await until(() => shows(find.text('Log in')), 'login screen');

    // A wrong password first, then the right one, through the real screen.
    await tester.enterText(find.byType(TextField).first, '@$handle');
    await tester.enterText(find.byType(TextField).last, 'wrong-password');
    await tester.tap(find.text('Log in'));
    await until(() => shows(find.text('Invalid handle or password')), 'wrong password is explained');
    await tester.enterText(find.byType(TextField).last, 'password1');
    await tester.tap(find.text('Log in'));
    await until(() => shows(find.text('Upload')), 'drive screen');

    // Upload a file of several parts and see it appear.
    final big = List<int>.generate(500 * 1024, (i) => (i * 7) % 256);
    final picked = File(p.join((await getTemporaryDirectory()).path, 'from phone.bin'));
    await picked.writeAsBytes(big);
    UploadQueue.instance.add([(file: picked, name: 'from phone.bin')], 'root');
    await until(() => UploadQueue.instance.items.single.state == UploadState.done, 'upload finishes');
    await until(() => shows(find.text('stored ✓')), 'upload is shown as stored');
    UploadQueue.instance.clear();
    await until(() => !shows(find.text('stored ✓')), 'upload row goes away');
    await until(() => shows(find.text('from phone.bin')), 'uploaded file is listed');

    // Its details open.
    await tester.tap(find.text('from phone.bin'));
    await until(() => shows(find.text('Download')), 'file sheet');
    await tester.tapAt(const Offset(20, 60));
    await until(() => !shows(find.text('Download')), 'file sheet closes');

    // Sync, with the platform's own SQLite and folders.
    final engine = SyncEngine.instance;
    final root = Directory(await syncFolderPath());
    await until(() => engine.state.value.syncRoot != null, 'sync is set up');
    await tester.runAsync(() async {
      if (await root.exists()) await root.delete(recursive: true);
      await engine.sync();
      expect(engine.state.value.status, SyncStatus.idle,
          reason: '${engine.state.value.message} ${engine.state.value.problems}');
      expect(await File(p.join(root.path, 'from phone.bin')).readAsBytes(), big);

      await Directory(p.join(root.path, 'Notes')).create();
      await File(p.join(root.path, 'Notes', 'a.txt')).writeAsString('written on the device');
      await engine.sync();
      expect(engine.state.value.status, SyncStatus.idle, reason: '${engine.state.value.problems}');

      // Losing the folder must bring files back, not remove them from the drive.
      await root.delete(recursive: true);
      await engine.sync();
      expect(await File(p.join(root.path, 'Notes', 'a.txt')).readAsString(), 'written on the device');
    });
    await tester.tap(find.byTooltip('Refresh files'));
    await until(() => shows(find.text('Notes')), 'folder made on the device is on the drive');

    // The real button, permission screen and folder picker. Someone (or a script) picks the folder.
    if (const bool.fromEnvironment('PICK_FOLDER')) {
      await tester.tap(find.byTooltip('Track a folder'));
      if (!await canReadDeviceFolders()) {
        await until(() => shows(find.text('Open settings')), 'permission is explained');
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(find.text('Open settings'));
      }
      debugPrint('PICK A FOLDER NOW');
      for (var i = 0; i < 5 && !shows(find.text('Track')); i++) {
        try {
          await until(() => shows(find.text('Track')), 'folder is offered');
        } on TestFailure {
          if (i == 4) rethrow;
        }
      }
      await tester.pump(const Duration(milliseconds: 500));
      await tester.tap(find.text('Track'));
      await until(() => engine.linkedFolders.isNotEmpty, 'folder is tracked');
      await tester.runAsync(() => engine.sync(linkedOnly: true));
      expect(engine.state.value.problems, isEmpty);
      final name = engine.linkedFolders.keys.single;
      final drive = (await ApiService().getChildren('root'))['children'] as List;
      final id = drive.firstWhere((c) => c['name'] == name)['id'] as String;
      final inside = ((await ApiService().getChildren(id))['children'] as List).map((c) => c['name']).toList();
      debugPrint('PICKED ${engine.linkedFolders} ON DRIVE: $inside');
      expect(inside, isNotEmpty);
      await until(() => shows(find.text(name)), 'picked folder is listed');
      await engine.untrackPath(name);
    }

    // A folder the user picked in shared storage, with the platform's own permission check.
    if (Platform.isAndroid && await canReadDeviceFolders()) {
      final shared = Directory('/storage/emulated/0/Documents/$handle');
      await tester.runAsync(() async {
        await shared.create(recursive: true);
        await File(p.join(shared.path, 'mine.txt')).writeAsString('from shared storage');
        await engine.linkFolder(shared.path, handle);
        await engine.sync();
        expect(engine.state.value.status, SyncStatus.idle, reason: '${engine.state.value.problems}');
        final drive = await ApiService().getChildren('root');
        final id = (drive['children'] as List).firstWhere((c) => c['name'] == handle)['id'] as String;
        expect(((await ApiService().getChildren(id))['children'] as List).map((c) => c['name']), ['mine.txt']);
        // Download into it: this crosses from the app's folder to shared storage.
        await ApiService().uploadFile(file: picked, name: 'web.bin', folderId: id);
        await engine.sync();
        expect(await File(p.join(shared.path, 'web.bin')).readAsBytes(), big);
        await engine.untrackPath(handle);
        await shared.delete(recursive: true);
      });
      debugPrint('LINKED FOLDER CHECKED');
    }

    // The sync window fits the screen.
    await tester.tap(find.byIcon(Icons.sync).first);
    await until(() => shows(find.text('Keep in sync')), 'sync window');
    await tester.tap(find.byIcon(Icons.close).first);
    await until(() => !shows(find.text('Keep in sync')), 'sync window closes');

    // The session is saved on the device, and signing out removes it.
    await ApiService().init();
    expect(ApiService().handle, handle);
    await tester.tap(find.byTooltip('@$handle account menu'));
    await until(() => shows(find.text('Sign Out')), 'account menu');
    await tester.pump(const Duration(milliseconds: 500));
    await tester.tap(find.text('Sign Out'));
    await until(() => shows(find.text('Log in')), 'back at login');
    await ApiService().init();
    expect(ApiService().isAuthenticated, isFalse);

    // Hand a newer APK to Android's installer, the way "Update now" does. Someone (or a script) confirms it.
    if (const String.fromEnvironment('UPDATE_APK') case final apk when apk.isNotEmpty) {
      final dir = await Directory(p.join((await getTemporaryDirectory()).path, 'telemoon-update')).create();
      final file = await File(apk).copy(p.join(dir.path, 'update.apk'));
      debugPrint('CONFIRM THE UPDATE NOW');
      expect(await const MethodChannel('telemoon/storage').invokeMethod<bool>('installApk', file.path), isTrue);
      debugPrint('INSTALLER OPENED');
      await tester.pump(const Duration(seconds: 1));
    }
  });
}
