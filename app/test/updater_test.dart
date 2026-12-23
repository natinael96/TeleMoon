import 'dart:convert';
import 'dart:io';
import 'package:crypto/crypto.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:path/path.dart' as p;
import 'package:app/updater.dart';
import 'package:app/widgets/update_banner.dart';

Map<String, dynamic> release(String version, {String? digest, String host = 'github.com'}) => {
      'tag_name': 'app-v$version',
      'body': 'notes',
      'assets': [
        for (final end in ['-android.apk', '-windows-x64.zip'])
          {
            'name': 'TeleMoon-$version$end',
            'digest': digest ?? 'sha256:${'a' * 64}',
            'browser_download_url': 'https://$host/x/releases/download/app-v$version/TeleMoon-$version$end',
          },
      ],
    };

void main() {
  late Directory tmp;
  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('telemoon update ü ');
    PackageInfo.setMockInitialValues(appName: 'TeleMoon', packageName: 'x', version: '1.1.9', buildNumber: '1', buildSignature: '');
    Updater.instance.available.value = null;
  });
  tearDown(() => tmp.delete(recursive: true));

  test('versions are compared as numbers', () {
    expect(isNewer('1.1.10', '1.1.9'), isTrue);
    expect(isNewer('1.1.9', '1.1.9+4'), isFalse);
    expect(isNewer('1.0.99', '1.1.0'), isFalse);
    expect(isNewer('2.0.0', '1.9.9'), isTrue);
  });

  test('a release offers the file for this device, only with a checksum and only from GitHub', () {
    AppUpdate? read(Map<String, dynamic> r) => AppUpdate.fromRelease(r, fileEnding: '-android.apk');
    final ok = read(release('1.2.0'))!;
    expect(ok.version, '1.2.0');
    expect(ok.file!.path, endsWith('-android.apk'));
    expect(ok.page.toString(), '$releasesPage/tag/app-v1.2.0');
    expect(read(release('1.2.0', digest: ''))!.file, isNull);
    expect(read(release('1.2.0', host: 'evil.test'))!.file, isNull);
    expect(AppUpdate.fromRelease(release('1.2.0'), fileEnding: null)!.file, isNull);
    expect(read({'tag_name': 'server-v3'}), isNull);
  });

  test('checking: newer, same, nothing published', () async {
    Future<AppUpdate?> check(http.Response answer) => http.runWithClient(Updater.instance.check, () => MockClient((_) async => answer));
    expect((await check(http.Response(jsonEncode(release('1.1.10')), 200)))!.version, '1.1.10');
    expect(Updater.instance.available.value, isNotNull);
    expect(await check(http.Response(jsonEncode(release('1.1.9')), 200)), isNull);
    expect(Updater.instance.available.value, isNull);
    expect(await check(http.Response('{}', 404)), isNull);
    await expectLater(check(http.Response('{}', 403)), throwsException);
  });

  test('a damaged download is refused', () async {
    final bytes = utf8.encode('new version');
    Future<File> get(String sha) => http.runWithClient(
        () => Updater.download(
            AppUpdate(version: '2.0.0', notes: '', page: Uri(), file: Uri.parse('https://github.com/x/a.zip'), sha256: sha), tmp, (_) {}),
        () => MockClient((_) async => http.Response.bytes(bytes, 200)));
    expect(await (await get(sha256.convert(bytes).toString())).readAsBytes(), bytes);
    await expectLater(get('b' * 64), throwsException);
    expect(await File(p.join(tmp.path, 'a.zip')).exists(), isFalse);
  });

  testWidgets('the notice names the version, links to GitHub and can wait', (tester) async {
    await tester.pumpWidget(const MaterialApp(home: Scaffold(body: UpdateBanner())));
    expect(find.text('Later'), findsNothing);
    Updater.instance.available.value = AppUpdate.fromRelease(release('1.2.0'), fileEnding: '-windows-x64.zip');
    await tester.pump();
    expect(find.text('TeleMoon 1.2.0 is out'), findsOneWidget);
    expect(find.text('Update now'), findsOneWidget);
    expect(find.text('See it on GitHub'), findsOneWidget);
    await tester.tap(find.text('Later'));
    await tester.pump();
    expect(find.text('Update now'), findsNothing);
    Updater.instance.available.value = AppUpdate.fromRelease(release('1.3.0'), fileEnding: null);
    await tester.pump();
    expect(find.text('TeleMoon 1.3.0 is out'), findsOneWidget);
    expect(find.text('Update now'), findsNothing, reason: 'no file for this device');
  });

  test('on Windows the files are swapped after the app has closed, and it opens again', () async {
    final app = await Directory(p.join(tmp.path, 'My App')).create();
    final build = await Directory(p.join(tmp.path, 'build', 'data')).create(recursive: true);
    // The "app" is a script that notes that it was started.
    final exe = File(p.join(app.path, 'TeleMoon.cmd'));
    await exe.writeAsString('@echo old>"%~dp0started.txt"\r\n');
    await File(p.join(app.path, 'mine.txt')).writeAsString('keep');
    await File(p.join(build.parent.path, 'TeleMoon.cmd')).writeAsString('@echo new>"%~dp0started.txt"\r\n');
    await File(p.join(build.path, 'lib.dll')).writeAsString('v2');
    final zip = File(p.join(tmp.path, 'u.zip'));
    final tar = p.join(Platform.environment['SystemRoot']!, 'System32', 'tar.exe');
    expect((await Process.run(tar, ['-a', '-cf', zip.path, '-C', build.parent.path, '.'])).exitCode, 0);

    final running = await Process.start('ping', ['-n', '30', '127.0.0.1']);
    final work = await Directory(p.join(tmp.path, 'work')).create();
    await Updater.startWindowsUpdate(zip, work, exe, waitFor: running.pid);
    await Future<void>.delayed(const Duration(seconds: 3));
    expect(await exe.readAsString(), contains('old'), reason: 'nothing changes while the app is open');
    running.kill();
    final started = File(p.join(app.path, 'started.txt'));
    for (var i = 0; i < 100 && !await started.exists(); i++) {
      await Future<void>.delayed(const Duration(milliseconds: 200));
    }
    await Future<void>.delayed(const Duration(seconds: 1));
    expect((await started.readAsString()).trim(), 'new');
    expect(await File(p.join(app.path, 'data', 'lib.dll')).readAsString(), 'v2');
    expect(await File(p.join(app.path, 'mine.txt')).readAsString(), 'keep');
  }, skip: !Platform.isWindows, timeout: const Timeout(Duration(seconds: 60)));
}
