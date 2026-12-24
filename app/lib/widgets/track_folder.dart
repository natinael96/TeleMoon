import 'dart:io';
import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:path/path.dart' as p;
import '../api_service.dart';
import '../sync/sync_engine.dart';
import '../sync/sync_setup.dart';

/// The "Track a folder" button: opens the device's folder picker, then keeps the chosen folder in sync
/// with a folder of the same name on the drive. Returns true if a folder is now tracked.
Future<bool> trackDeviceFolder(BuildContext context, {
  Future<String?> Function()? pick,
  Future<void> Function() prepare = setUpSync,
}) async {
  void say(String text) {
    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  try {
    if (!await canReadDeviceFolders()) {
      if (!context.mounted) return false;
      final go = await _ask(context, 'Allow access to your folders',
          'To track a folder, Android asks you to turn on "Allow access to manage all files" for TeleMoon. '
              'TeleMoon only opens the folders you choose.',
          {'Open settings': true});
      if (go != true) return false;
      if (!await askToReadDeviceFolders()) {
        say('TeleMoon needs that permission to track a folder.');
        return false;
      }
    }

    final path = await (pick ?? () => getDirectoryPath(confirmButtonText: 'Track this folder'))();
    if (path == null) return false;
    await prepare();
    final engine = SyncEngine.instance;
    await engine.loadTrackingRules();
    final no = engine.whyNotLink(path);
    if (no != null) {
      say(no);
      return false;
    }

    final children = (await ApiService().getChildren('root'))['children'] as List<dynamic>? ?? [];
    final folders = {for (final c in children) if (c['type'] == 'folder') '${c['name']}'.toLowerCase(): '${c['name']}'};
    final taken = {
      for (final c in children) '${c['name']}'.toLowerCase(),
      for (final l in engine.linkedFolders.keys) l.toLowerCase(),
    };
    final name = p.basename(path);
    var free = name;
    for (var i = 2; taken.contains(free.toLowerCase()); i++) {
      free = '$name $i';
    }
    final linked = engine.linkedFolders.keys.any((l) => l.toLowerCase() == name.toLowerCase());
    final existing = linked ? null : folders[name.toLowerCase()];
    if (!context.mounted) return false;
    final both = 'It stays where it is and is kept the same in both places while TeleMoon is ${Platform.isWindows ? 'running' : 'open'}: '
        'files you add, change or delete in one place change in the other too.';
    final choice = await _ask(
      context,
      'Track "$name"?',
      existing == null
          ? '$path\n\nThis folder will be on your drive as "$free". $both'
          : '$path\n\nYour drive already has a folder "$existing". Combine them, or use a new folder "$free"? $both',
      existing == null ? {'Track': free} : {'New folder': free, 'Combine': existing},
    );
    if (choice == null) return false;
    await engine.linkFolder(path, choice);
    say('Now tracking "$choice"');
    return true;
  } on FileSystemException catch (e) {
    say(e.message);
  } on PlatformException {
    say('This folder cannot be tracked. Choose one in the phone\'s own storage.');
  } catch (e) {
    say('Could not track the folder: ${'$e'.replaceFirst('Exception: ', '')}');
  }
  return false;
}

Future<T?> _ask<T>(BuildContext context, String title, String text, Map<String, T> choices) => showDialog<T>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(title),
        content: SingleChildScrollView(child: Text(text)),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
          for (final c in choices.entries) TextButton(onPressed: () => Navigator.pop(context, c.value), child: Text(c.key)),
        ],
      ),
    );
