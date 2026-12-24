import 'dart:convert';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:app/widgets/track_folder.dart';
import 'harness.dart';

/// What the "Track a folder" button does once the folder picker answers.
void main() {
  LiveTestWidgetsFlutterBinding(); // real clock: this talks to a real server
  setUp(() => HttpOverrides.global = null); // widget tests block the network otherwise
  setUpLive();

  testWidgets('picking a folder asks first, then tracks it', skip: base == null, (tester) async {
    late BuildContext context;
    late Directory cam;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: Builder(builder: (c) {
        context = c;
        return const SizedBox();
      })),
    ));

    Future<void> until(Finder f) async {
      for (var i = 0; i < 200 && f.evaluate().isEmpty; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await tester.pump(const Duration(milliseconds: 50));
      }
      expect(f, findsOneWidget);
    }

    await tester.runAsync(() async {
      // The harness tracks its own sync folder; give this one the place the app would use.
      cam = await Directory(p.join(tmp.path, 'elsewhere', 'Camera')).create(recursive: true);
      await File(p.join(cam.path, 'a.txt')).writeAsString('a');
      final d = await web.folder('Camera');
      await web.put('old.txt', utf8.encode('o'), parent: d);
    });

    trackDeviceFolder(context, pick: () async => null, prepare: () async {});
    await tester.pump();
    expect(find.byType(AlertDialog), findsNothing);

    trackDeviceFolder(context, pick: () async => root.path, prepare: () async {});
    await until(find.text('This folder is already tracked.'));

    final done = trackDeviceFolder(context, pick: () async => cam.path, prepare: () async {});
    await until(find.text('Combine'));
    expect(find.text('New folder'), findsOneWidget);
    await tester.pump(const Duration(milliseconds: 400));
    await tester.tap(find.text('New folder'));
    await tester.pump();
    expect(await tester.runAsync(() => done), isTrue);
    expect(engine.linkedFolders, {'Camera 2': cam.path});
    await tester.runAsync(() async {
      await sync();
      expect(await web.names((await web.find('Camera 2'))['id'] as String), ['a.txt']);
      await engine.untrackPath('Camera 2'); // stops the timer
    });
  });
}
