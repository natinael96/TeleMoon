import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Keeps the session encrypted with a key that the system guards (Windows: the user's account, Android: Keystore).
///
/// When the system cannot do that, the session lives only until the app closes. It is never written in plain text.
class SecretStore {
  static const _storage = FlutterSecureStorage();
  static const _session = 'auth_token';

  static Future<String?> readSession() async {
    // Versions before this one kept it readable in the settings. Move it, so that nobody has to sign in again.
    final prefs = await SharedPreferences.getInstance();
    final old = prefs.getString(_session);
    if (old != null) {
      await saveSession(old);
      return old;
    }
    try {
      return await _storage.read(key: _session);
    } catch (e) {
      debugPrint('The saved session cannot be opened: $e');
      return null;
    }
  }

  static Future<void> saveSession(String token) async {
    try {
      await _storage.write(key: _session, value: token);
    } catch (e) {
      debugPrint('The session cannot be saved: $e');
    }
    await _forgetPlain();
  }

  static Future<void> deleteSession() async {
    try {
      await _storage.delete(key: _session);
    } catch (e) {
      debugPrint('The saved session cannot be removed: $e');
    }
    await _forgetPlain();
  }

  static Future<void> _forgetPlain() async => (await SharedPreferences.getInstance()).remove(_session);
}
