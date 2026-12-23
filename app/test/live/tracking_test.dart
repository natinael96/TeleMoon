import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'harness.dart';

void main() {
  setUpLive();

  group('tracking', skip: skip, () {
    test('untracked folders stay off this device and are left alone', () async {
      final d = await web.folder('Big');
      await web.put('movie.bin', utf8.encode('m'), parent: d);
      await web.put('a.txt', utf8.encode('a'));
      await engine.untrackPath('Big');
      await sync();
      expect(await localTree(), ['a.txt']);
      await engine.trackPath('Big');
      await sync();
      expect(await localTree(), ['Big', 'Big/movie.bin', 'a.txt']);
    });

    test('freeing space by untracking, then tracking again, downloads instead of deleting', () async {
      final d = await web.folder('Big');
      await web.put('movie.bin', utf8.encode('m'), parent: d);
      await sync();
      await engine.untrackPath('Big');
      await Directory(p.join(root.path, 'Big')).delete(recursive: true);
      await sync();
      await engine.trackPath('Big');
      await sync();
      expect(await web.names(d), ['movie.bin']);
      expect(await f('Big/movie.bin').exists(), isTrue);
    });

    test('one file can be tracked inside an untracked folder', () async {
      final d = await web.folder('Big');
      await web.put('one.txt', utf8.encode('1'), parent: d);
      await web.put('two.txt', utf8.encode('2'), parent: d);
      await engine.untrackPath('Big');
      await engine.trackPath('Big/one.txt');
      expect(engine.isTracked('Big/one.txt'), isTrue);
      await sync();
      expect(await localTree(), ['Big', 'Big/one.txt']);
    });
  });
}
