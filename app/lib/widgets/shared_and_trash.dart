import 'dart:io';
import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import '../api_service.dart';
import '../upload_queue.dart';
import 'drive_actions.dart';

typedef _Row = Map<String, dynamic>;
List<_Row> _rows(Object? list) => (list as List? ?? const []).cast<_Row>();

/// What other people shared with this account. Folders open here; editors can add files and folders.
class SharedScreen extends StatefulWidget {
  const SharedScreen({super.key});

  @override
  State<SharedScreen> createState() => _SharedScreenState();
}

class _SharedScreenState extends State<SharedScreen> {
  final List<({String id, String name})> _stack = [];
  List<_Row>? _items;
  bool _canEdit = false;
  String? _error;
  late final void Function(String)? _previous = UploadQueue.instance.onStored;

  @override
  void initState() {
    super.initState();
    _previous; // read before it is replaced
    UploadQueue.instance.onStored = _onStored;
    _load();
  }

  @override
  void dispose() {
    if (UploadQueue.instance.onStored == _onStored) UploadQueue.instance.onStored = _previous;
    super.dispose();
  }

  void _onStored(String folderId) {
    _previous?.call(folderId);
    if (mounted && _stack.isNotEmpty && _stack.last.id == folderId) _load();
  }

  Future<void> _load() async {
    final at = _stack.lastOrNull;
    try {
      final reply = at == null ? await ApiService().getShared() : await ApiService().getChildren(at.id);
      if (!mounted || at != _stack.lastOrNull) return;
      setState(() {
        _items = _rows(at == null ? reply['shared'] : reply['children']);
        _canEdit = at != null && reply['role'] == 'editor';
        _error = null;
      });
    } catch (e) {
      if (mounted && at == _stack.lastOrNull) setState(() => _error = '$e');
    }
  }

  void _go(void Function() change) {
    setState(() {
      change();
      _items = null;
      _canEdit = false;
      _error = null;
    });
    _load();
  }

  Future<void> _upload() async {
    final folder = _stack.last.id; // another folder may be open once files are chosen
    final picked = await openFiles();
    if (picked.isNotEmpty) UploadQueue.instance.add(picked.map((x) => (file: File(x.path), name: x.name)), folder);
  }

  @override
  Widget build(BuildContext context) => PopScope(
        canPop: _stack.isEmpty,
        onPopInvokedWithResult: (didPop, _) {
          if (!didPop) _go(_stack.removeLast);
        },
        child: Scaffold(
          appBar: AppBar(
            title: Text(_stack.lastOrNull?.name ?? 'Shared with me'),
            actions: [
              if (_canEdit) ...[
                IconButton(
                  tooltip: 'New folder',
                  icon: const Icon(Icons.create_new_folder_outlined),
                  onPressed: () async {
                    if (await showNewFolderDialog(context, _stack.last.id)) _load();
                  },
                ),
                IconButton(tooltip: 'Upload files', icon: const Icon(Icons.upload_file), onPressed: _upload),
              ],
            ],
          ),
          body: _ListBody(
            items: _items,
            error: _error,
            empty: _stack.isEmpty ? 'Nobody has shared anything with you yet.' : 'This folder is empty.',
            onRefresh: _load,
            subtitle: (n) => [
              if (n['type'] == 'file') formatSize((n['size'] as num?) ?? 0),
              if (n['owner'] != null) '@${n['owner']} · ${n['role'] == 'editor' ? 'can edit' : 'view only'}',
            ].join(' · '),
            onTap: (n) => n['type'] == 'folder'
                ? _go(() => _stack.add((id: n['id'] as String, name: '${n['name']}')))
                : showFileSheet(context, n),
          ),
          bottomNavigationBar: const SafeArea(child: UploadsPanel()),
        ),
      );
}

/// Deleted things, kept for 30 days.
class TrashScreen extends StatefulWidget {
  const TrashScreen({super.key});

  @override
  State<TrashScreen> createState() => _TrashScreenState();
}

class _TrashScreenState extends State<TrashScreen> {
  List<_Row>? _items;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final rows = _rows((await ApiService().getTrash())['trash']).where((n) => n['inside'] != true).toList();
      if (mounted) {
        setState(() {
          _items = rows;
          _error = null;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    }
  }

  Future<void> _restore(_Row n) async {
    try {
      await ApiService().restore(n['id'] as String);
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('Restored "${n['name']}"')));
      await _load();
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Trash')),
        body: _ListBody(
          items: _items,
          error: _error,
          empty: 'The trash is empty.',
          onRefresh: _load,
          subtitle: (_) => 'Kept for 30 days after deleting',
          trailing: (n) => TextButton(onPressed: () => _restore(n), child: const Text('Restore')),
        ),
      );
}

class _ListBody extends StatelessWidget {
  final List<_Row>? items;
  final String? error;
  final String empty;
  final Future<void> Function() onRefresh;
  final String Function(_Row) subtitle;
  final void Function(_Row)? onTap;
  final Widget Function(_Row)? trailing;
  const _ListBody({required this.items, required this.error, required this.empty, required this.onRefresh, required this.subtitle, this.onTap, this.trailing});

  @override
  Widget build(BuildContext context) {
    final rows = items;
    if (error != null || rows == null || rows.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text(error ?? (rows == null ? 'Reading the sky…' : empty), textAlign: TextAlign.center),
            if (error != null) TextButton(onPressed: onRefresh, child: const Text('Try again')),
          ]),
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: onRefresh,
      child: ListView.builder(
        padding: const EdgeInsets.all(12),
        itemCount: rows.length,
        itemBuilder: (context, i) {
          final n = rows[i];
          final folder = n['type'] == 'folder';
          return Card(
            child: ListTile(
              leading: Icon(folder ? Icons.folder : Icons.insert_drive_file, color: folder ? Theme.of(context).colorScheme.primary : null),
              title: Text('${n['name']}', maxLines: 1, overflow: TextOverflow.ellipsis),
              subtitle: Text(subtitle(n)),
              trailing: trailing?.call(n),
              onTap: onTap == null ? null : () => onTap!(n),
            ),
          );
        },
      ),
    );
  }
}

/// Who may see (or change) a file or folder of this account.
class PeopleDialog extends StatefulWidget {
  final Map<String, dynamic> node;
  const PeopleDialog({super.key, required this.node});

  @override
  State<PeopleDialog> createState() => _PeopleDialogState();
}

class _PeopleDialogState extends State<PeopleDialog> {
  final _handle = TextEditingController();
  List<_Row>? _people;
  String _role = 'viewer';
  String? _error;

  String get _id => widget.node['id'] as String;
  bool get _folder => widget.node['type'] == 'folder';

  @override
  void initState() {
    super.initState();
    _act(() => ApiService().getPeople(_id));
  }

  @override
  void dispose() {
    _handle.dispose();
    super.dispose();
  }

  Future<bool> _act(Future<Map<String, dynamic>> Function() step) async {
    try {
      final people = _rows((await step())['people']);
      if (mounted) {
        setState(() {
          _people = people;
          _error = null;
        });
      }
      return true;
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
      return false;
    }
  }

  Future<void> _add() async {
    if (_handle.text.trim().isEmpty) return;
    if (await _act(() => ApiService().setPerson(_id, _handle.text.trim(), _role)) && mounted) _handle.clear();
  }

  Widget _roles(String value, void Function(String) onChanged) => DropdownButton<String>(
        value: value,
        underline: const SizedBox.shrink(),
        items: const [
          DropdownMenuItem(value: 'viewer', child: Text('Can view')),
          DropdownMenuItem(value: 'editor', child: Text('Can edit')),
        ],
        onChanged: (v) => onChanged(v!),
      );

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: Text('Share "${widget.node['name']}"', maxLines: 2, overflow: TextOverflow.ellipsis),
        content: SizedBox(
          width: 420,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                TextField(controller: _handle, autocorrect: false, decoration: const InputDecoration(hintText: '@handle'), onSubmitted: (_) => _add()),
                Row(children: [
                  if (_folder) _roles(_role, (v) => setState(() => _role = v)) else const Text('Can view'),
                  const Spacer(),
                  ElevatedButton(onPressed: _add, child: const Text('Add')),
                ]),
                const SizedBox(height: 8),
                if (_people?.isEmpty ?? false) const Text('Only you, so far.'),
                for (final p in _people ?? const <_Row>[])
                  Row(children: [
                    Expanded(child: Text('@${p['handle']}', overflow: TextOverflow.ellipsis)),
                    if (_folder) _roles('${p['role']}', (v) => _act(() => ApiService().setPerson(_id, '${p['handle']}', v))),
                    IconButton(
                      tooltip: 'Remove @${p['handle']}',
                      icon: const Icon(Icons.close, size: 18),
                      onPressed: () => _act(() => ApiService().removePerson(_id, '${p['handle']}')),
                    ),
                  ]),
                if (_error != null) Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
              ],
            ),
          ),
        ),
        actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Done'))],
      );
}
