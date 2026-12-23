import 'dart:io';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../api_service.dart';
import 'sync_engine.dart';

const _folderKey = 'sync_folder';

/// Whether the user can pick any folder. Phones only let an app write to its own.
bool get canChooseSyncFolder => Platform.isWindows || Platform.isLinux;

/// The local folder that mirrors the drive: the one the user chose, or a sensible default.
Future<String> syncFolderPath() async {
  if (canChooseSyncFolder) {
    final chosen = (await SharedPreferences.getInstance()).getString(_folderKey);
    if (chosen != null && chosen.isNotEmpty) return chosen;
  }
  final profile = Platform.environment['USERPROFILE'];
  if (Platform.isWindows && profile != null) return p.join(profile, 'TeleMoon');
  // On Android this is the app's folder on shared storage, which a computer or file manager can open.
  final dir = (Platform.isAndroid ? await getExternalStorageDirectory() : null) ?? await getApplicationDocumentsDirectory();
  return p.join(dir.path, 'TeleMoon');
}

Future<void> chooseSyncFolder(String path) async {
  await (await SharedPreferences.getInstance()).setString(_folderKey, path);
  await setUpSync();
}

/// Points the engine at the signed-in account. Safe to call often.
Future<void> setUpSync() async {
  final token = ApiService().token;
  if (token == null) return;
  SyncEngine.instance.configure(
    baseUrl: ApiService().baseUrl,
    token: token,
    deviceId: 'telemoon_${Platform.operatingSystem}',
    syncRoot: Directory(await syncFolderPath()),
  );
}
