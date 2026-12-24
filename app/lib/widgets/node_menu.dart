import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';
import '../api_service.dart';
import 'drive_actions.dart';
import 'shared_and_trash.dart';

typedef MenuLine = ({String id, IconData icon, String label});

PopupMenuItem<String> _item(BuildContext context, MenuLine line) {
  final color = line.id == 'trash' ? Theme.of(context).colorScheme.error : null;
  return PopupMenuItem(
    value: line.id,
    height: 40,
    child: Row(children: [
      Icon(line.icon, size: 18, color: color),
      const SizedBox(width: 12),
      Flexible(child: Text(line.label, style: TextStyle(fontSize: 13, color: color))),
    ]),
  );
}

Future<String?> showLines(BuildContext context, Offset at, List<MenuLine> lines) {
  final screen = Overlay.of(context).context.findRenderObject() as RenderBox;
  return showMenu<String>(
    context: context,
    position: RelativeRect.fromRect(at & Size.zero, Offset.zero & screen.size),
    items: [for (final l in lines) _item(context, l)],
  );
}

/// What you can do with one of your own files or folders: right click, long press, or the ⋮ button.
/// [localPath] is where it is on this device, if sync put it there.
Future<void> showNodeMenu(
  BuildContext context,
  Offset at,
  Map<String, dynamic> node, {
  required bool tracked,
  required String? localPath,
  required VoidCallback onOpen,
  required VoidCallback onToggleTracking,
  required VoidCallback onChanged,
}) async {
  final folder = node['type'] == 'folder';
  final id = node['id'] as String;
  final name = '${node['name']}';
  final canShow = Platform.isWindows && localPath != null && FileSystemEntity.typeSync(localPath) != FileSystemEntityType.notFound;
  final choice = await showLines(context, at, [
    (id: 'open', icon: folder ? Icons.folder_open : Icons.open_in_new, label: 'Open'),
    if (canShow) (id: 'show', icon: Icons.computer, label: 'Show on this PC'),
    if (!folder) (id: 'download', icon: Icons.download, label: 'Download'),
    (id: 'track', icon: tracked ? Icons.bookmark_remove_outlined : Icons.bookmark_add_outlined, label: tracked ? 'Stop syncing here' : 'Sync to this device'),
    (id: 'people', icon: Icons.person_add_alt, label: 'Share with people'),
    (id: 'link', icon: Icons.link, label: 'Copy a link anyone can open'),
    (id: 'rename', icon: Icons.edit_outlined, label: 'Rename'),
    (id: 'trash', icon: Icons.delete_outline, label: 'Move to trash'),
  ]);
  if (choice == null || !context.mounted) return;
  void say(String text) {
    if (context.mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  try {
    switch (choice) {
      case 'open':
        onOpen();
      case 'show':
        await Process.start('explorer.exe', folder ? [localPath!] : ['/select,', localPath!]);
      case 'download':
        await launchUrl(await ApiService().contentLink(id, download: true), mode: LaunchMode.externalApplication);
      case 'track':
        onToggleTracking();
      case 'people':
        await showDialog<void>(context: context, builder: (_) => PeopleDialog(node: node));
      case 'link':
        await Clipboard.setData(ClipboardData(text: await ApiService().createLink(id)));
        say('Link copied. Turn it off on the website, under Share.');
      case 'rename':
        final to = await askForName(context, title: 'Rename', action: 'Rename', initial: name, save: (v) => ApiService().renameNode(id, v));
        if (to) onChanged();
      case 'trash':
        final sure = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: Text('Move "$name" to the trash?'),
            content: Text('You can restore it for 30 days.${tracked && localPath != null ? ' Synced copies on your devices go too.' : ''}'),
            actions: [
              TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
              ElevatedButton(onPressed: () => Navigator.pop(context, true), child: const Text('Move to trash')),
            ],
          ),
        );
        if (sure != true) return;
        await ApiService().trashNode(id);
        say('"$name" is in the trash');
        onChanged();
    }
  } catch (e) {
    say('$e');
  }
}
