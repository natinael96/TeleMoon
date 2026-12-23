import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:app/api_service.dart';
import 'harness.dart';

void main() {
  setUpLive();

  test('login against the real server', skip: base == null ? 'run with `npm run test:app`' : null, () async {
    final api = ApiService();
    final handle = api.handle!;
    expect(api.hasChannel, isTrue);
    expect((await api.fetchMe())!['handle'], handle);

    await expectLater(
        api.login(handle, 'wrong-password'), throwsA(predicate((e) => '$e' == 'Invalid handle or password')));
    expect(api.isAuthenticated, isTrue, reason: 'a failed attempt does not end the current session');
    await expectLater(api.signUp('a', 'password1'), throwsA(isA<ApiException>()));
    await expectLater(api.login(handle, '123'), throwsA(isA<ApiException>()));

    final fresh = await api.signUp('new_$handle', 'password1');
    expect(fresh['created'], isTrue);
    await expectLater(api.login('nobody_$handle', 'password1'), throwsA(isA<ApiException>()));
    expect(api.hasChannel, isFalse);
    expect((await api.login(' @${handle.toUpperCase()} ', 'password1'))['created'], isNull);

    // Signed out everywhere: this device notices on its next request.
    var expired = 0;
    api.onSessionExpired = () => expired++;
    await web.call('POST', '/auth/logout-all', {});
    await expectLater(api.getChildren('root'), throwsA(isA<ApiException>()));
    expect(expired, 1);
    expect(api.isAuthenticated, isFalse);
    api.onSessionExpired = null;
  });

  test('files, folders and links on the drive screen', skip: base == null ? 'run with `npm run test:app`' : null, () async {
    final api = ApiService();
    final folder = await api.createFolder('root', 'Photos');
    await write('p.bin', 'picture');
    final node = await api.uploadFile(file: f('p.bin'), folderId: folder['id'] as String);
    expect(((await api.getChildren(folder['id'] as String))['children'] as List).single['name'], 'p.bin');
    final link = await api.contentLink(node['id'] as String, download: true);
    final res = await (await HttpClient().getUrl(link)).close();
    expect(res.statusCode, 200);
    expect(res.headers.value('content-disposition'), contains('attachment'));
    expect((await api.getSegments(node['id'] as String))['eligible'], isFalse);
  });
}
