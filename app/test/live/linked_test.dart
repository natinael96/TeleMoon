import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:app/sync/sync_engine.dart';
import 'harness.dart';

/// Folders tracked where they are, outside the sync folder.
void main() {
  setUpLive();

  late Directory cam;
  File c(String rel) => File(p.join(cam.path, rel));
  Future<void> linkCam([String name = 'Camera']) async {
    cam = Directory(p.join(tmp.path, 'elsewhere', 'Camera'));
    await cam.create(recursive: true);
    await c('a.txt').writeAsString('a');
    await Directory(p.join(cam.path, 'Trip')).create();
    await c('Trip/b.txt').writeAsString('b');
    await engine.linkFolder(cam.path, name);
    await sync();
  }

  Future<String> id(String name) async => (await web.find(name))['id'] as String;

  group('linked folders', skip: skip, () {
    tearDown(() => engine.canReadLinkedFolders = () async => true);

    test('a picked folder is uploaded, stays in place, and follows both ways', () async {
      await linkCam();
      final d = await id('Camera');
      expect(await web.names(d), ['Trip', 'a.txt']);
      expect(await localTree(), isEmpty);

      await web.put('web.txt', utf8.encode('w'), parent: d);
      await c('new.txt').writeAsString('n');
      await c('a.txt').delete();
      await sync();
      expect(await c('web.txt').readAsString(), 'w');
      expect(await web.names(d), ['Trip', 'new.txt', 'web.txt']);
      expect(await Directory(p.join(cam.path, '.telemoon-tmp')).exists(), isFalse);
    });

    test('syncing only linked folders does not copy the drive here', () async {
      await web.put('movie.bin', utf8.encode('m'));
      cam = await Directory(p.join(tmp.path, 'Camera')).create();
      await c('a.txt').writeAsString('a');
      await engine.linkFolder(cam.path, 'Camera');
      await engine.sync(linkedOnly: true);
      expect(engine.state.value.status, SyncStatus.idle, reason: '${engine.state.value.problems}');
      expect(await web.names(await id('Camera')), ['a.txt']);
      expect(await localTree(), isEmpty);
      await sync();
      expect(await localTree(), ['movie.bin']);
    });

    test('a missing folder or permission never deletes from the drive', () async {
      await linkCam();
      final d = await id('Camera');
      final away = await cam.rename('${cam.path}-away');
      await sync(ok: false);
      expect(engine.state.value.problems, hasLength(1));
      expect(await web.names(d), ['Trip', 'a.txt']);
      await web.call('PATCH', '/nodes/${(await web.find('a.txt', d))['id']}', {'name': 'renamed.txt'});
      await sync(ok: false);
      await away.rename(cam.path);
      await sync();
      expect(await web.names(d), containsAll(['Trip', 'renamed.txt']));

      // Without permission Android shows an empty folder instead of an error.
      final before = await web.names(d);
      engine.canReadLinkedFolders = () async => false;
      await c('Trip/b.txt').delete();
      await sync(ok: false);
      expect(await web.names(d), before);
      expect(await web.names((await web.find('Trip', d))['id'] as String), ['b.txt']);
    });

    test('untracking keeps both copies', () async {
      await linkCam();
      final d = await id('Camera');
      await engine.untrackPath('Camera');
      expect(engine.linkedFolders, isEmpty);
      await sync();
      expect(await web.names(d), ['Trip', 'a.txt']);
      expect(await c('Trip/b.txt').exists(), isTrue);
      expect(await localTree(), isEmpty);
    });

    test('deleting the drive folder keeps the files on this device', () async {
      await linkCam();
      await web.call('DELETE', '/nodes/${await id('Camera')}');
      await sync(ok: false);
      expect(engine.linkedFolders, isEmpty);
      expect(await c('a.txt').readAsString(), 'a');
      expect(await c('Trip/b.txt').readAsString(), 'b');
      await sync();
      expect(await web.names(), isEmpty);
    });

    test('renaming or moving the drive folder keeps it linked', () async {
      await linkCam();
      final d = await id('Camera');
      await web.call('PATCH', '/nodes/$d', {'name': 'Photos'});
      await sync();
      expect(engine.linkedFolders.keys, ['Photos']);
      final s = await web.folder('Stuff');
      await web.call('PATCH', '/nodes/$d', {'parentId': s});
      await c('c.txt').writeAsString('c');
      await sync();
      expect(engine.linkedFolders.keys, ['Stuff/Photos']);
      expect(await web.names(d), ['Trip', 'a.txt', 'c.txt']);
      expect(await c('a.txt').exists(), isTrue);
    });

    test('combining with a folder that was synced before deletes nothing', () async {
      final d = await web.folder('Camera');
      await web.put('old.txt', utf8.encode('o'), parent: d);
      await sync();
      expect(await localTree(), ['Camera', 'Camera/old.txt']);
      await linkCam();
      expect(await web.names(d), ['Trip', 'a.txt', 'old.txt']);
      expect(await c('old.txt').readAsString(), 'o');
    });

    test('folders that overlap tracked ones are refused', () async {
      await linkCam();
      expect(engine.whyNotLink(root.path), isNotNull);
      expect(engine.whyNotLink(p.join(root.path, 'x')), isNotNull);
      expect(engine.whyNotLink(tmp.path), isNotNull);
      expect(engine.whyNotLink(cam.path), isNotNull);
      expect(engine.whyNotLink(p.rootPrefix(root.path)), isNotNull);
      expect(engine.whyNotLink(p.join(tmp.path, 'other')), isNull);
    });
  });
}
