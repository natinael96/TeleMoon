import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:package_info_plus/package_info_plus.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'sync/sync_api.dart' show hashFile;
import 'tray.dart';

/// Where new versions are published (see .github/workflows/release-app.yml).
const releasesPage = 'https://github.com/eyuelkebede20/TeleMoon/releases';
const _latest = 'https://api.github.com/repos/eyuelkebede20/TeleMoon/releases/latest';

class AppUpdate {
  final String version;
  final String notes;
  final Uri page;

  /// The file for this device, or null if this kind of device has to download by hand.
  final Uri? file;
  final String? sha256;
  AppUpdate({required this.version, required this.notes, required this.page, this.file, this.sha256});

  /// Reads GitHub's answer. Null if it is not an app release.
  static AppUpdate? fromRelease(Map<String, dynamic> release, {required String? fileEnding}) {
    final tag = RegExp(r'^app-v(\d+\.\d+\.\d+)$').firstMatch('${release['tag_name']}');
    if (tag == null) return null;
    Uri? file;
    String? sha;
    for (final a in (release['assets'] as List? ?? const []).cast<Map<String, dynamic>>()) {
      if (fileEnding == null || !'${a['name']}'.endsWith(fileEnding)) continue;
      final digest = RegExp(r'^sha256:([0-9a-f]{64})$').firstMatch('${a['digest']}');
      final url = Uri.tryParse('${a['browser_download_url']}');
      // Without a checksum the file is not installed by the app; the page is still offered.
      if (digest == null || url == null || url.scheme != 'https' || url.host != 'github.com') continue;
      file = url;
      sha = digest.group(1);
    }
    return AppUpdate(
      version: tag.group(1)!,
      notes: '${release['body'] ?? ''}'.trim(),
      page: Uri.parse('$releasesPage/tag/${release['tag_name']}'),
      file: file,
      sha256: sha,
    );
  }
}

bool isNewer(String candidate, String current) {
  List<int> parts(String v) => v.split(RegExp(r'[+-]')).first.split('.').map((x) => int.tryParse(x) ?? 0).toList();
  final a = parts(candidate), b = parts(current);
  for (var i = 0; i < 3; i++) {
    final x = i < a.length ? a[i] : 0, y = i < b.length ? b[i] : 0;
    if (x != y) return x > y;
  }
  return false;
}

/// Looks for new versions on GitHub and installs them when the user says so.
class Updater {
  static final Updater instance = Updater._();
  Updater._();

  final ValueNotifier<AppUpdate?> available = ValueNotifier(null);
  Timer? _timer;
  DateTime? _checkedAt;

  static String? get _fileEnding => Platform.isAndroid
      ? '-android.apk'
      : Platform.isWindows
          ? '-windows-x64.zip'
          : null;

  /// Checks now and every few hours while the app is open.
  void start() {
    if (!kReleaseMode) return;
    unawaited(_quietly());
    _timer ??= Timer.periodic(const Duration(hours: 3), (_) => _quietly());
  }

  /// Phones pause timers in the background, so look again when the app is opened.
  void onAppResumed() {
    final last = _checkedAt;
    if (kReleaseMode && (last == null || DateTime.now().difference(last) > const Duration(hours: 1))) unawaited(_quietly());
  }

  Future<void> _quietly() async {
    try {
      await check();
    } catch (_) {} // offline, or GitHub is busy: next time
  }

  static Future<String> currentVersion() async => (await PackageInfo.fromPlatform()).version;

  /// Returns the update, or null if this is the newest version.
  Future<AppUpdate?> check() async {
    _checkedAt = DateTime.now();
    final res = await http
        .get(Uri.parse(_latest), headers: const {'Accept': 'application/vnd.github+json'})
        .timeout(const Duration(seconds: 15));
    if (res.statusCode == 404) return available.value = null; // nothing published yet
    if (res.statusCode != 200) throw Exception('GitHub did not answer (${res.statusCode}). Please try again later.');
    final update = AppUpdate.fromRelease(jsonDecode(res.body) as Map<String, dynamic>, fileEnding: _fileEnding);
    return available.value = update != null && isNewer(update.version, await currentVersion()) ? update : null;
  }

  /// Downloads the update and checks it against GitHub's checksum.
  static Future<File> download(AppUpdate update, Directory dir, void Function(double) onProgress) async {
    await dir.create(recursive: true);
    final file = File(p.join(dir.path, p.basename(update.file!.path)));
    final client = http.Client();
    try {
      final res = await client.send(http.Request('GET', update.file!)).timeout(const Duration(seconds: 30));
      if (res.statusCode != 200) throw Exception('The download failed (${res.statusCode}).');
      final total = res.contentLength ?? 0;
      var got = 0;
      final out = file.openWrite();
      try {
        await for (final chunk in res.stream.timeout(const Duration(seconds: 60))) {
          out.add(chunk);
          got += chunk.length;
          if (total > 0) onProgress(got / total);
        }
      } finally {
        await out.close();
      }
    } finally {
      client.close();
    }
    if (await hashFile(file.path) != update.sha256) {
      await file.delete();
      throw Exception('The downloaded update is damaged. Please try again.');
    }
    return file;
  }

  /// Installs [update]. On Windows the app closes and opens again; on Android the system asks to confirm.
  Future<void> install(AppUpdate update, void Function(double) onProgress) async {
    final work = Directory(p.join((await getTemporaryDirectory()).path, 'telemoon-update'));
    if (await work.exists()) await work.delete(recursive: true);
    final file = await download(update, work, onProgress);
    if (Platform.isAndroid) {
      final ok = await const MethodChannel('telemoon/storage').invokeMethod<bool>('installApk', file.path);
      if (ok != true) throw Exception('Android needs your permission to install updates from TeleMoon.');
      return;
    }
    await startWindowsUpdate(file, work, File(Platform.resolvedExecutable));
    await Tray.instance.remove();
    exit(0);
  }

  /// Unpacks the update, then leaves a small script behind that swaps the files once this app has closed.
  static Future<Process> startWindowsUpdate(File zip, Directory work, File exe, {int? waitFor}) async {
    final staging = Directory(p.join(work.path, 'new'));
    await staging.create();
    final tar = p.join(Platform.environment['SystemRoot'] ?? r'C:\Windows', 'System32', 'tar.exe');
    final unpacked = await Process.run(tar, ['-xf', zip.path, '-C', staging.path]);
    if (unpacked.exitCode != 0 || !await File(p.join(staging.path, p.basename(exe.path))).exists()) {
      throw Exception('The update could not be unpacked.');
    }
    final probe = File(p.join(exe.parent.path, '.telemoon-update-test'));
    try {
      await probe.writeAsString('');
      await probe.delete();
    } on FileSystemException {
      throw Exception('TeleMoon may not change its own folder (${exe.parent.path}). Please download the update by hand.');
    }
    final script = File(p.join(work.path, 'update.ps1'));
    await script.writeAsString('\uFEFF$_swapScript'); // the mark makes PowerShell read it as UTF-8
    // Through "start": PowerShell does nothing at all when it is started detached, without a console.
    return Process.start(
      'cmd.exe',
      ['/c', 'start', '', '/min', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script.path,
        '-WaitFor', '${waitFor ?? pid}', '-New', staging.path, '-App', exe.parent.path, '-Exe', exe.path,
        '-Old', p.join(work.path, 'old')],
      mode: ProcessStartMode.detached,
    );
  }
}

/// Copies the new files over the old ones; if anything fails, puts the old ones back. Opens the app either way.
const _swapScript = r'''
param([int]$WaitFor, [string]$New, [string]$App, [string]$Exe, [string]$Old)
$ErrorActionPreference = 'Stop'
try { Wait-Process -Id $WaitFor -Timeout 60 -ErrorAction Stop } catch {}
$files = Get-ChildItem -LiteralPath $New -Recurse -File | ForEach-Object { $_.FullName.Substring($New.Length).TrimStart('\') }
function Copy-All([string]$From, [string]$To) {
  foreach ($f in $files) {
    $source = Join-Path $From $f
    if (-not (Test-Path -LiteralPath $source)) { continue }
    $target = Join-Path $To $f
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
    for ($try = 1; ; $try++) {
      try { [IO.File]::Copy($source, $target, $true); break }
      catch { if ($try -ge 20) { throw }; Start-Sleep -Milliseconds 500 }
    }
  }
}
try {
  Copy-All $App $Old
  try { Copy-All $New $App } catch { Copy-All $Old $App }
} finally {
  Start-Process -FilePath $Exe -WorkingDirectory $App
}
''';
