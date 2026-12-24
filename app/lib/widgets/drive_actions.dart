import 'dart:async';
import 'package:flutter/material.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:url_launcher/url_launcher.dart';
import '../api_service.dart';
import '../upload_queue.dart';

Color _muted(BuildContext c) =>
    Theme.of(c).brightness == Brightness.dark ? const Color(0xFF9099BE) : const Color(0xFF736B5E);
Color _line(BuildContext c) =>
    Theme.of(c).brightness == Brightness.dark ? const Color(0xFF262D4A) : const Color(0xFFE5DFD3);
TextStyle _mono(BuildContext c) => GoogleFonts.jetBrainsMono(fontSize: 12, color: _muted(c));

String formatSize(num bytes) {
  if (bytes >= 1 << 30) return '${(bytes / (1 << 30)).toStringAsFixed(2)} GB';
  if (bytes >= 1 << 20) return '${(bytes / (1 << 20)).toStringAsFixed(1)} MB';
  if (bytes >= 1 << 10) return '${(bytes / (1 << 10)).toStringAsFixed(0)} KB';
  return '$bytes B';
}

/// "12.4% · 1.20 GB of 9.80 GB · 5.1 MB/s · 28 min left". Long files get a decimal, or the number seems stuck.
String progressLine(int done, int total, double speed) {
  if (total == 0) return '0%';
  final pct = (100 * done / total).clamp(0, 100);
  return [
    total >= 1 << 30 ? '${((pct * 10).floor() / 10).toStringAsFixed(1)}%' : '${pct.floor()}%',
    '${formatSize(done)} of ${formatSize(total)}',
    if (speed > 0 && done < total) ...['${formatSize(speed.round())}/s', _timeLeft((total - done) / speed)],
  ].join(' · ');
}

String _timeLeft(double seconds) {
  if (seconds < 60) return 'under a minute left';
  final min = (seconds / 60).round();
  return min < 60 ? '$min min left' : '${min ~/ 60} h ${min % 60} min left';
}

/// The uploads box above the status bar. Takes no space when there is nothing to show.
class UploadsPanel extends StatelessWidget {
  const UploadsPanel({super.key});

  static String label(UploadItem i) => switch (i.state) {
        UploadState.waiting => 'waiting',
        UploadState.sending when i.sent == null => 'checking the file…',
        UploadState.sending when i.saved != null =>
          '${(i.progress * 100).floor()}% · waiting for Telegram, ${formatSize(i.saved!)} saved',
        UploadState.sending => progressLine(i.sent!, i.total, i.speed),
        UploadState.saving when i.saved != null => 'saving to Telegram · ${progressLine(i.saved!, i.total, i.speed)}',
        UploadState.saving => 'saving to Telegram…',
        UploadState.done => 'stored ✓',
        UploadState.failed => i.error ?? 'did not finish',
      };

  @override
  Widget build(BuildContext context) {
    final queue = UploadQueue.instance;
    final scheme = Theme.of(context).colorScheme;
    return ListenableBuilder(
      listenable: queue,
      builder: (context, _) {
        if (queue.items.isEmpty) return const SizedBox.shrink();
        return Container(
          margin: const EdgeInsets.fromLTRB(16, 0, 16, 12),
          padding: const EdgeInsets.fromLTRB(16, 8, 8, 8),
          constraints: const BoxConstraints(maxHeight: 200),
          decoration: BoxDecoration(
            color: scheme.surface,
            border: Border.all(color: _line(context)),
            borderRadius: BorderRadius.circular(14),
          ),
          child: ListView.builder(
            shrinkWrap: true,
            itemCount: queue.items.length,
            itemBuilder: (context, index) {
              final item = queue.items[index];
              final failed = item.state == UploadState.failed;
              return Row(
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(item.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 13)),
                        Text(
                          label(item),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: _mono(context).copyWith(color: failed ? scheme.error : null),
                        ),
                        if (item.isActive)
                          Padding(
                            padding: const EdgeInsets.only(top: 4),
                            child: LinearProgressIndicator(
                              value: item.state == UploadState.saving || item.sent == null ? null : item.progress,
                              minHeight: 2,
                              color: scheme.primary,
                              backgroundColor: _line(context),
                            ),
                          ),
                      ],
                    ),
                  ),
                  if (failed) TextButton(onPressed: () => queue.retry(item), child: const Text('Try again')),
                  IconButton(
                    tooltip: item.state == UploadState.done || failed ? 'Dismiss' : 'Cancel upload',
                    icon: Icon(Icons.close, size: 16, color: _muted(context)),
                    onPressed: () => queue.remove(item),
                  ),
                ],
              );
            },
          ),
        );
      },
    );
  }
}

/// Asks for a name and creates a folder. Returns true if one was created.
Future<bool> showNewFolderDialog(BuildContext context, String parentId) =>
    askForName(context, title: 'New folder', action: 'Create', save: (name) => ApiService().createFolder(parentId, name));

/// Asks for a name and does [save] with it; errors stay in the box. Returns true if it was saved.
Future<bool> askForName(BuildContext context,
        {required String title, required String action, String initial = '', required Future<void> Function(String) save}) async =>
    await showDialog<bool>(context: context, builder: (_) => _NameDialog(title, action, initial, save)) ?? false;

class _NameDialog extends StatefulWidget {
  final String title, action, initial;
  final Future<void> Function(String) save;
  const _NameDialog(this.title, this.action, this.initial, this.save);

  @override
  State<_NameDialog> createState() => _NameDialogState();
}

class _NameDialogState extends State<_NameDialog> {
  late final _name = TextEditingController(text: widget.initial)
    // Like Explorer: typing replaces the name, not the ending.
    ..selection = TextSelection(
        baseOffset: 0, extentOffset: widget.initial.lastIndexOf('.') > 0 ? widget.initial.lastIndexOf('.') : widget.initial.length);
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_busy || _name.text.trim().isEmpty) return;
    setState(() => _busy = true);
    try {
      await widget.save(_name.text.trim());
      if (mounted) Navigator.pop(context, true);
    } catch (e) {
      if (mounted) {
        setState(() {
          _busy = false;
          _error = e.toString();
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: Text(widget.title),
        content: TextField(
          controller: _name,
          autofocus: true,
          decoration: InputDecoration(hintText: 'Name', errorText: _error),
          onSubmitted: (_) => _save(),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
          ElevatedButton(onPressed: _busy ? null : _save, child: Text(widget.action)),
        ],
      );
}

/// Details of one file: open, download, and the playable parts of large videos.
Future<void> showFileSheet(BuildContext context, Map<String, dynamic> node) => showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Theme.of(context).colorScheme.surface,
      shape: RoundedRectangleBorder(
        side: BorderSide(color: _line(context)),
        borderRadius: const BorderRadius.vertical(top: Radius.circular(18)),
      ),
      builder: (_) => FileSheet(node: node),
    );

class FileSheet extends StatefulWidget {
  final Map<String, dynamic> node;
  const FileSheet({super.key, required this.node});

  @override
  State<FileSheet> createState() => _FileSheetState();
}

class _FileSheetState extends State<FileSheet> {
  static const _running = {
    'queued': 'waiting to be split into playable parts…',
    'probing': 'reading the video…',
    'splitting': 'splitting into playable parts…',
    'uploading': 'storing the playable parts…',
  };
  static const _stopped = {
    'none': 'This video is stored in pieces. Split it to get parts that also play elsewhere.',
    'failed': 'Splitting did not finish. The original is safe.',
    'unavailable': 'Splitting is not available on the server. The original is safe.',
    'too_large': 'This video is larger than the server is set to split. The original is safe.',
  };

  Map<String, dynamic>? _info;
  String? _error;
  Timer? _timer;

  String get _id => widget.node['id'] as String;

  @override
  void initState() {
    super.initState();
    final name = widget.node['name']?.toString().toLowerCase() ?? '';
    final mime = widget.node['mime']?.toString() ?? '';
    if (mime.startsWith('video/') || RegExp(r'\.(mp4|mkv|mov|avi|webm|m4v)$').hasMatch(name)) _load();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final info = await ApiService().getSegments(_id);
      if (mounted) _show(info);
    } catch (_) {} // the file itself still opens
  }

  void _show(Map<String, dynamic> info) {
    setState(() => _info = info);
    _timer?.cancel();
    if (_running.containsKey(info['status'])) _timer = Timer(const Duration(seconds: 4), _load);
  }

  Future<void> _do(Future<void> Function() action) async {
    setState(() => _error = null);
    try {
      await action();
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    }
  }

  Future<void> _open(String id, {bool download = false}) => _do(() async {
        final link = await ApiService().contentLink(id, download: download);
        if (!await launchUrl(link, mode: LaunchMode.externalApplication)) {
          throw ApiException('No app on this device can open the link.');
        }
      });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final info = _info?['eligible'] == true ? _info : null;
    final status = info?['status']?.toString();
    final parts = (info?['segments'] as List? ?? const []).cast<Map<String, dynamic>>();
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(widget.node['name']?.toString() ?? 'File', style: theme.textTheme.titleLarge?.copyWith(fontSize: 18)),
            const SizedBox(height: 4),
            Text(formatSize((widget.node['size'] as num?) ?? 0), style: _mono(context)),
            const SizedBox(height: 16),
            Wrap(
              spacing: 12,
              runSpacing: 8,
              children: [
                ElevatedButton(onPressed: () => _open(_id), child: const Text('Open')),
                OutlinedButton(onPressed: () => _open(_id, download: true), child: const Text('Download')),
              ],
            ),
            if (info != null) ...[
              const SizedBox(height: 16),
              if (_running.containsKey(status)) Text(_running[status]!, style: _mono(context)),
              if (_stopped.containsKey(status)) ...[
                Text(_stopped[status]!, style: TextStyle(fontSize: 13, color: _muted(context))),
                TextButton(
                  onPressed: () => _do(() async => _show(await ApiService().splitVideo(_id))),
                  child: Text(status == 'none' ? 'Split video' : 'Try again'),
                ),
              ],
              for (final part in parts)
                ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  title: Text('Part ${(part['idx'] as int) + 1}'),
                  subtitle: Text(formatSize((part['size'] as num?) ?? 0), style: _mono(context)),
                  onTap: () => _open(part['fileId'] as String),
                  trailing: IconButton(
                    tooltip: 'Download part',
                    icon: Icon(Icons.download, size: 18, color: _muted(context)),
                    onPressed: () => _open(part['fileId'] as String, download: true),
                  ),
                ),
            ],
            if (_error != null) ...[
              const SizedBox(height: 12),
              Text(_error!, style: TextStyle(fontSize: 13, color: theme.colorScheme.error)),
            ],
          ],
        ),
      ),
    );
  }
}
