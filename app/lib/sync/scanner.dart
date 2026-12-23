import 'dart:io';
import 'package:path/path.dart' as p;
import 'sync_api.dart' show hashFile;

class ScannedItem {
  final String relPath;
  final bool isDirectory;
  final int size;
  final int mtimeMs;

  /// Null when the file could not be read, for example because another program has it locked.
  final String? hash;

  ScannedItem({
    required this.relPath,
    required this.isDirectory,
    required this.size,
    required this.mtimeMs,
    this.hash,
  });
}

class LocalScanner {
  static const Set<String> ignoredDirNames = {
    '.git',
    '.telemoon-tmp',
    '.dart_tool',
    'node_modules',
    '\$RECYCLE.BIN',
    'System Volume Information',
  };

  static bool isIgnored(String name, {bool isDir = false}) {
    if (name.startsWith('~\$')) return true; // Office temp locks
    if (name.endsWith('.tmp') || name.endsWith('.swp')) return true;
    if (name == 'desktop.ini' || name == 'Thumbs.db') return true;
    if (isDir && ignoredDirNames.contains(name)) return true;
    if (name.startsWith('.') && name != '.telemoonignore') return true;
    return false;
  }

  /// Whether the scanner skips [relPath]. Drive items with such names must not be mirrored: the scan
  /// would not see them, which looks exactly like the user deleting them.
  static bool isIgnoredPath(String relPath, {required bool isDir}) {
    final parts = relPath.split('/');
    for (var i = 0; i < parts.length; i++) {
      if (isIgnored(parts[i], isDir: isDir || i < parts.length - 1)) return true;
    }
    return false;
  }

  /// Lists everything under [rootDir]. Files whose size and time match [previousScan] keep their known
  /// hash, so an unchanged folder is cheap to check. Fails if any folder cannot be read, because a
  /// partial list would look like deleted files.
  static Future<Map<String, ScannedItem>> scan(
    Directory rootDir, {
    Map<String, ScannedItem>? previousScan,
    void Function()? check,
  }) async {
    final result = <String, ScannedItem>{};
    if (!await rootDir.exists()) return result;

    Future<void> visit(Directory dir) async {
      await for (final entity in dir.list(followLinks: false)) {
        check?.call(); // may throw to stop a long scan
        if (entity is Link) continue; // Never follow symlinks/junctions
        final isDir = entity is Directory;
        if (isIgnored(p.basename(entity.path), isDir: isDir)) continue;
        final stat = await entity.stat();
        if (stat.type == FileSystemEntityType.notFound) continue; // removed meanwhile
        final rel = p.relative(entity.path, from: rootDir.path).replaceAll('\\', '/');
        final mtimeMs = stat.modified.millisecondsSinceEpoch;

        if (isDir) {
          result[rel] = ScannedItem(relPath: rel, isDirectory: true, size: 0, mtimeMs: mtimeMs);
          await visit(entity);
        } else if (entity is File) {
          final prev = previousScan?[rel];
          String? hash;
          if (prev != null && prev.size == stat.size && prev.mtimeMs == mtimeMs && prev.hash != null) {
            hash = prev.hash;
          } else {
            try {
              hash = await hashFile(entity.path);
            } catch (_) {
              hash = null;
            }
          }
          result[rel] = ScannedItem(relPath: rel, isDirectory: false, size: stat.size, mtimeMs: mtimeMs, hash: hash);
        }
      }
    }

    await visit(rootDir);
    return result;
  }
}
