import 'dart:async';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:app/sync/sync_engine.dart';
import 'harness.dart';

/// Long uploads: they take turns with other files, and never start over because something else changed.
void main() {
  setUpLive();

  Future<List<int>> writeBig(String name, int mb) async {
    final data = randomBytes(mb << 20);
    await f(name).writeAsBytes(data);
    return data;
  }

  Future<void> until(bool Function() ok) async {
    for (var i = 0; i < 1500 && !ok(); i++) {
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
    expect(ok(), isTrue, reason: engine.state.value.message);
  }

  group('long uploads', skip: skip, () {
    tearDown(() => engine.uploadTurn = const Duration(minutes: 2));

    test('small files go first, also ones added on the way, and progress is shown', () async {
      engine.uploadTurn = Duration.zero; // steps aside after every part
      final big = await writeBig('a-long.bin', 6);
      await write('z-small.txt', 'z');
      final order = <String>[];
      var seen = 0;
      var added = false;
      void watch() {
        final s = engine.state.value;
        if (s.recent.isNotEmpty && (order.isEmpty || order.last != s.recent.first)) order.add(s.recent.first);
        if (s.transfer != null && s.message.contains('a-long.bin')) {
          seen++;
          if (!added) {
            added = true;
            f('late.txt').writeAsStringSync('late');
          }
        }
      }

      engine.state.addListener(watch);
      await sync();
      engine.state.removeListener(watch);
      expect(order, ['Uploaded z-small.txt', 'Uploaded late.txt', 'Uploaded a-long.bin']);
      expect(seen, greaterThan(1));
      expect(engine.state.value.transfer, isNull);
      expect(await web.content((await web.find('a-long.bin'))['id'] as String), big);
    });

    test('pausing or tracking another folder keeps what was sent', () async {
      final big = await writeBig('long.bin', 8);
      unawaited(engine.sync());
      await until(() => (engine.state.value.transfer?.done ?? 0) > 2 << 20);
      engine.pause();
      expect(engine.state.value.status, SyncStatus.paused);
      await Future<void>.delayed(const Duration(milliseconds: 500));
      expect(engine.state.value.status, SyncStatus.paused, reason: 'the stopped sync must not say anything');

      int? first;
      void watch() => first ??= engine.state.value.transfer?.done;
      engine.state.addListener(watch);
      final other = await Directory(p.join(tmp.path, 'Other')).create();
      await engine.linkFolder(other.path, 'Other');
      expect(engine.state.value.status, SyncStatus.paused);
      await sync();
      engine.state.removeListener(watch);
      expect(engine.isPaused, isFalse, reason: '"Sync now" ends the pause');
      expect(first, greaterThan(0), reason: 'the earlier parts are still there');
      expect(await web.content((await web.find('long.bin'))['id'] as String), big);
      expect(await web.names(), ['Other', 'long.bin']);
    });
  });
}
