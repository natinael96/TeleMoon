import 'dart:convert';
import 'dart:io';
import 'package:http/http.dart' as http;
import 'package:app/chunked_upload.dart';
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
      final api = ApiService();
      final line = _Line();
      Future<Map<String, dynamic>> go() => resumableUpload(
            collectionUrl: '$base/uploads',
            headers: () => {'Authorization': 'Bearer ${api.token}'},
            file: f('big.bin'),
            resumeKey: 'big',
            body: {'name': 'big.bin', 'parentId': 'root'},
            client: line,
          );
      line.dropAfter = 3;
      await expectLater(go(), throwsA(isA<ChunkedUploadException>()));
      expect(line.parts, 3);
      line.dropAfter = null;
      final node = await go();
      expect(line.parts, 8, reason: 'only the 5 parts that were missing are sent');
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

/// A connection that breaks for good after a number of upload parts.
class _Line extends http.BaseClient {
  final _real = http.Client();
  int parts = 0;
  int? dropAfter;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.method == 'PUT') {
      if (dropAfter != null && parts >= dropAfter!) return http.StreamedResponse(const Stream.empty(), 403);
      parts++;
    }
    return _real.send(request);
  }
}
