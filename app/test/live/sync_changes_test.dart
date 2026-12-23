import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'harness.dart';

void main() {
  setUpLive();

  group('sync', skip: skip, () {
    test('deletes travel both ways', () async {
      await write('x/one.txt', '1');
      await write('x/two.txt', '2');
      await write('keep.txt', 'k');
      await sync();
      await f('x/one.txt').delete();
      await sync();
      final x = (await web.find('x'))['id'] as String;
      expect(await web.names(x), ['two.txt']);
      await web.call('DELETE', '/nodes/$x');
      await sync();
      await sync();
      expect(await localTree(), ['keep.txt']);
      expect(await web.names(), ['keep.txt']);
    });

    test('a folder deleted on the drive does not take unsynced local work with it', () async {
      await write('x/one.txt', '1');
      await write('x/two.txt', '2');
      await sync();
      await web.call('DELETE', '/nodes/${(await web.find('x'))['id']}');
      await write('x/two.txt', 'edited offline');
      await write('x/new.txt', 'brand new');
      await sync(ok: false);
      await sync();
      expect(await localTree(), ['x', 'x/new.txt', 'x/two.txt']);
      expect(await web.names((await web.find('x'))['id'] as String), ['new.txt', 'two.txt']);
    });

    test('a file deleted everywhere can be created again', () async {
      await write('a.txt', 'same');
      await sync();
      await web.call('DELETE', '/nodes/${(await web.find('a.txt'))['id']}');
      await f('a.txt').delete();
      await sync();
      await write('a.txt', 'same');
      await sync();
      await sync();
      expect(await localTree(), ['a.txt']);
      expect(await web.names(), ['a.txt']);
    });

    test('restoring a folder brings its files back', () async {
      await write('x/one.txt', '1');
      await sync();
      final x = (await web.find('x'))['id'];
      await web.call('DELETE', '/nodes/$x');
      await sync();
      expect(await localTree(), isEmpty);
      await web.call('POST', '/nodes/$x/restore', {});
      await sync();
      expect(await localTree(), ['x', 'x/one.txt']);
    });

    test('changing the sync folder never deletes from the drive', () async {
      await write('a.txt', 'aaa');
      await sync();
      final other = Directory(p.join(tmp.path, 'Other'));
      await other.create();
      point(other);
      await sync();
      expect(await web.names(), ['a.txt']);
      expect(await File(p.join(other.path, 'a.txt')).readAsString(), 'aaa');
      expect(await f('a.txt').exists(), isTrue);
    });

    test('a missing sync folder never empties the drive', () async {
      await write('a.txt', 'aaa');
      await sync();
      await root.delete(recursive: true);
      await sync();
      expect(await web.names(), ['a.txt']);
    });
  });
}
