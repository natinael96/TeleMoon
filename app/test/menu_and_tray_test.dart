import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:app/sync/sync_engine.dart';
import 'package:app/tray.dart';
import 'package:app/widgets/node_menu.dart';
import 'package:app/widgets/tray_popup.dart';

void main() {
  testWidgets('right click offers what you can do with a folder', (tester) async {
    var opened = 0, toggled = 0;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => InkWell(
            onSecondaryTapUp: (d) => showNodeMenu(context, d.globalPosition, {'id': 'x', 'type': 'folder', 'name': 'Trips'},
                tracked: false, localPath: null, onOpen: () => opened++, onToggleTracking: () => toggled++, onChanged: () {}),
            child: const Text('Trips'),
          ),
        ),
      ),
    ));
    Future<void> pick(String label) async {
      await tester.tap(find.text('Trips'), buttons: kSecondaryButton);
      await tester.pumpAndSettle();
      expect(find.text('Rename'), findsOneWidget);
      expect(find.text('Download'), findsNothing);
      await tester.tap(find.text(label));
      await tester.pumpAndSettle();
    }

    await pick('Open');
    await pick('Sync to this device');
    expect((opened, toggled), (1, 1));
    await pick('Move to trash');
    expect(find.text('Move "Trips" to the trash?'), findsOneWidget);
  });

  testWidgets('the window at the clock shows progress and passes on what is pressed', (tester) async {
    tester.view
      ..physicalSize = const Size(360, 400)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final status = trayStatus(
      SyncEngineState(
        status: SyncStatus.syncing,
        message: 'Uploading a-very-long-name-of-a-wedding-video-from-last-summer.mp4',
        completedOps: 0,
        totalOps: 3,
        syncRoot: r'C:\x',
        transfer: const SyncTransfer(1 << 30, 3 << 30, 2.7e6),
        recent: const ['Uploaded a.txt'],
      ),
      const [],
      handle: 'moon',
      dark: true,
    );
    final pressed = <String>[];
    await tester.pumpWidget(MaterialApp(theme: trayTheme(dark: true), home: TrayPopup(status: status, onAction: pressed.add)));
    expect(find.textContaining('33.3% · 1.00 GB of 3.00 GB'), findsOneWidget);
    expect(find.textContaining('2 more after this'), findsOneWidget);
    expect(find.text('Uploaded a.txt'), findsOneWidget);
    for (final label in ['Open folder', 'Open TeleMoon', 'Sync now', 'Pause']) {
      await tester.tap(find.text(label));
    }
    expect(pressed, ['folder', 'open', 'sync', 'pause']);

    final out = trayStatus(SyncEngineState(), const [], handle: null, dark: false);
    await tester.pumpWidget(MaterialApp(theme: trayTheme(dark: false), home: TrayPopup(status: out, onAction: pressed.add)));
    expect(find.text('Sign in'), findsOneWidget);
    expect(find.text('Sync now'), findsNothing);
  });
}
