import 'dart:convert';
import 'package:app/chunked_upload.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  test('sends parts, retries, pauses, re-sends missing parts and waits for the file', () async {
    final data = List<int>.generate(25, (i) => i);
    final stored = <int, List<int>>{};
    var ticket = 't0';
    var failedOnce = false;
    var lostOnce = false;
    var statusCalls = 0;
    final progress = <int>[];

    http.Response json(Object body, [int code = 200]) => http.Response(jsonEncode(body), code);
    final client = MockClient((req) async {
      expect(req.headers['X-Drop-Ticket'], ticket);
      if (req.method == 'PUT') {
        final idx = int.parse(req.url.pathSegments.last);
        if (idx == 1 && !failedOnce) {
          failedOnce = true;
          return json({'error': 'try later'}, 503);
        }
        stored[idx] = req.bodyBytes;
        return json({'throttle': idx == 0, 'ticket': 't${stored.length}'});
      }
      if (req.method == 'POST') {
        if (!lostOnce) {
          lostOnce = true;
          stored.remove(2);
          return json({'error': 'incomplete', 'code': 'MISSING_PARTS', 'missing': [2]}, 400);
        }
        return json({'status': 'finalizing'}, 202);
      }
      statusCalls++;
      return json(statusCalls < 3
          ? {'status': 'finalizing', 'throttle': false}
          : {'status': 'completed', 'node': {'id': 'n1'}});
    });

    final node = await ChunkedUploader(
      uploadUrl: 'http://x/api/uploads/u1',
      headers: () => {'X-Drop-Ticket': ticket},
      length: data.length,
      partSize: 10,
      read: (a, b) async => data.sublist(a, b),
      client: client,
      onReply: (r) => ticket = (r['ticket'] as String?) ?? ticket,
      onProgress: (s, _) => progress.add(s),
      pollInterval: Duration.zero,
    ).run();

    expect(node['id'], 'n1');
    expect([...stored[0]!, ...stored[1]!, ...stored[2]!], data);
    expect(progress, [10, 20, 25, 25]);
  });

  test('a rejected part is not retried', () async {
    var calls = 0;
    final up = ChunkedUploader(
      uploadUrl: 'http://x/u',
      headers: () => {},
      length: 5,
      partSize: 10,
      read: (a, b) async => List.filled(b - a, 0),
      client: MockClient((_) async {
        calls++;
        return http.Response('{"error":"no"}', 403);
      }),
      pollInterval: Duration.zero,
    );
    await expectLater(up.run(), throwsA(isA<ChunkedUploadException>()));
    expect(calls, 1);
  });
}
