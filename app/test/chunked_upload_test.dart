import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'package:app/chunked_upload.dart';
import 'package:app/widgets/drive_actions.dart' show progressLine;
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
    var active = 0;
    var most = 0;

    http.Response json(Object body, [int code = 200]) => http.Response(jsonEncode(body), code);
    final client = MockClient((req) async {
      expect(req.headers['X-Drop-Ticket'], startsWith('t'));
      most = math.max(most, ++active);
      await Future<void>.delayed(const Duration(milliseconds: 5));
      active--;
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
    expect(progress.first, 0);
    expect(progress.last, 25);
    expect(most, 2, reason: 'parts go out together');
  });

  test('parts read from one open file at the same time are not mixed up', () async {
    final dir = await Directory.systemTemp.createTemp('parts');
    final file = await File('${dir.path}/f').writeAsBytes(List.generate(1000, (i) => i ~/ 100));
    final raf = await file.open();
    final read = ChunkedUploader.fileReader(raf);
    final parts = await Future.wait([for (var i = 0; i < 10; i++) read(i * 100, i * 100 + 100)]);
    for (var i = 0; i < 10; i++) {
      expect(parts[i], List.filled(100, i));
    }
    await raf.close();
    await dir.delete(recursive: true);
  });

  test('cancelling stops in the middle of a part', () async {
    var cancelled = false;
    final up = ChunkedUploader(
      uploadUrl: 'http://x/u',
      headers: () => {},
      length: 4 << 20,
      partSize: 4 << 20,
      read: (a, b) async => List.filled(b - a, 0),
      client: MockClient((_) async => http.Response('{}', 200)),
      onProgress: (sent, _) => cancelled = sent > 1 << 20,
      isCancelled: () => cancelled,
      pollInterval: Duration.zero,
    );
    await expectLater(up.run(), throwsA(isA<UploadCancelled>()));
  });

  test('the progress line shows small steps of a long video', () {
    expect(progressLine(1288490189, 10737418240, 5 * 1024 * 1024), '12.0% · 1.20 GB of 10.00 GB · 5.0 MB/s · 30 min left');
    expect(progressLine(50, 100, 0), '50% · 50 B of 100 B');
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
