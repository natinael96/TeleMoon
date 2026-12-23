import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:app/api_service.dart';
import 'harness.dart';

void main() {
  setUpLive();

  group('sync', skip: skip, () {
    test('signing in as someone else does not mix the two drives', () async {
      await write('a.txt', 'aaa');
      await sync();
      final first = web;
      final other = Directory(p.join(tmp.path, 'Second'));
      await other.create();
      await newAccount();
      await web.put('theirs.txt', utf8.encode('t'));
      point(other);
      await sync();
      expect(await first.names(), ['a.txt']);
      expect(await web.names(), ['theirs.txt']);
      expect(await File(p.join(other.path, 'theirs.txt')).exists(), isTrue);
    });

    test('drive files the scanner skips are never deleted', () async {
      final d = await web.folder('node_modules');
      await web.put('.env', utf8.encode('x'));
      await web.put('draft.tmp', utf8.encode('x'));
      await web.put('index.js', utf8.encode('x'), parent: d);
      await sync();
      await sync();
      expect(await web.names(), ['.env', 'draft.tmp', 'node_modules']);
      expect(await web.names(d), ['index.js']);
    });

    test('a file replaced on the website under the same name is updated, not duplicated', () async {
      await write('r.txt', 'old');
      await sync();
      await web.call('DELETE', '/nodes/${(await web.find('r.txt'))['id']}');
      await web.put('r.txt', utf8.encode('new'));
      await sync();
      await sync();
      expect(await localTree(), ['r.txt']);
      expect(await f('r.txt').readAsString(), 'new');
    });

    test('an interrupted upload continues instead of starting over', () async {
      final big = randomBytes(500 * 1024);
      await f('big.bin').writeAsBytes(big);
      var parts = 0;
      final api = ApiService();
      Future<Map<String, dynamic>> go({bool stop = false}) => api.uploadFile(
            file: f('big.bin'),
            folderId: 'root',
            onProgress: (sent, total) {
              parts++;
              if (stop && parts == 3) throw const SocketException('gone');
            },
          );
      await expectLater(go(stop: true), throwsA(anything));
      parts = 0;
      final node = await go();
      expect(parts, lessThan(8), reason: 'all 8 parts were sent again');
      expect(await web.content(node['id'] as String), big);
      expect((await web.names()).length, 1);
    });

    test('one bad file does not stop the others', () async {
      final d = await web.folder('Docs');
      await sync();
      await web.put('bad<name>?.txt', utf8.encode('x'), parent: d);
      await web.put('good.txt', utf8.encode('x'), parent: d);
      await write('up.txt', 'u');
      await sync(ok: false);
      expect(await f('Docs/good.txt').exists(), isTrue, reason: '${engine.state.value.problems}');
      expect(await web.names(), contains('up.txt'));
    });
  });
}
