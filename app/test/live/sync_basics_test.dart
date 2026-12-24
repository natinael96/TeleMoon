import 'dart:convert';
import 'dart:io';
import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'harness.dart';

void main() {
  setUpLive();

  group('sync', skip: skip, () {
    test('new local files and folders reach the drive byte for byte', () async {
      final big = randomBytes(500 * 1024); // several parts, several Telegram messages
      await write('notes.txt', 'hello');
      await f('Work/2026/big.bin').parent.create(recursive: true);
      await f('Work/2026/big.bin').writeAsBytes(big);
      await f('empty.txt').writeAsString('');
      await sync();
      expect(await web.names(), ['Work', 'empty.txt', 'notes.txt']);
      final y = await web.find('2026', (await web.find('Work'))['id'] as String);
      final node = await web.find('big.bin', y['id'] as String);
      expect(sha256.convert(await web.content(node['id'] as String)), sha256.convert(big));
    });

    test('drive files arrive locally, and nothing is re-sent afterwards', () async {
      final big = randomBytes(500 * 1024);
      final d = await web.folder('Docs');
      await web.put('a.txt', utf8.encode('one'), parent: d);
      final node = await web.put('big.bin', big);
      await sync();
      expect(await localTree(), ['Docs', 'Docs/a.txt', 'big.bin']);
      expect(await f('big.bin').readAsBytes(), big);
      await sync();
      await sync();
      expect((await web.find('big.bin'))['version'], node['version'], reason: 'file was uploaded again');
    });

    test('same file name in two folders', () async {
      final a = await web.folder('A');
      final b = await web.folder('B');
      await web.put('readme.txt', utf8.encode('from a'), parent: a);
      await web.put('readme.txt', utf8.encode('from b'), parent: b);
      await sync();
      expect(await localTree(), ['A', 'A/readme.txt', 'B', 'B/readme.txt']);
      expect(await f('B/readme.txt').readAsString(), 'from b');
    });

    test('edits travel both ways, and a double edit keeps both copies', () async {
      await write('n.txt', 'v1');
      await sync();
      await write('n.txt', 'v2 local');
      await sync();
      final id = (await web.find('n.txt'))['id'] as String;
      expect(utf8.decode(await web.content(id)), 'v2 local');
      await web.put('n.txt', utf8.encode('v3 web'), replace: id);
      await sync();
      expect(await f('n.txt').readAsString(), 'v3 web');
      await write('n.txt', 'v4 local');
      await web.put('n.txt', utf8.encode('v4 web!'), replace: id);
      await sync();
      expect(await f('n.txt').readAsString(), 'v4 web!');
      final copies = (await localTree()).where((n) => n.contains('conflicted copy')).toList();
      expect(copies, hasLength(1));
      expect(await f(copies.single).readAsString(), 'v4 local');
      await sync();
      await sync();
      expect((await web.names()).length, 2);
      expect((await localTree()).length, 2);
    });

    test('renames and moves on the drive are followed', () async {
      final d = await web.folder('Old');
      final t = await web.folder('Target');
      final a = await web.put('a.txt', utf8.encode('aaa'), parent: d);
      final b = await web.put('b.txt', utf8.encode('bbb'), parent: d);
      await sync();
      await web.call('PATCH', '/nodes/${a['id']}', {'name': 'renamed.txt'});
      await web.call('PATCH', '/nodes/${b['id']}', {'parentId': t});
      await web.call('PATCH', '/nodes/$d', {'name': 'New'});
      await sync();
      await sync();
      expect(await localTree(), ['New', 'New/renamed.txt', 'Target', 'Target/b.txt']);
      expect(await web.names(), ['New', 'Target']);
      expect(await web.names(d), ['renamed.txt']);
    });

    test('local rename and move reach the drive', () async {
      await write('Dir/a.txt', 'aaa');
      await sync();
      final id = (await web.find('a.txt', (await web.find('Dir'))['id'] as String))['id'];
      await Directory(p.join(root.path, 'Dir')).rename(p.join(root.path, 'Dir2'));
      await f('Dir2/a.txt').rename(p.join(root.path, 'b.txt'));
      await sync();
      expect(await web.names(), ['Dir2', 'b.txt']);
      expect((await web.find('b.txt'))['id'], id, reason: 'moved, so its links and history stay');
      await sync();
      expect(await localTree(), ['Dir2', 'b.txt']);
    });
  });
}
