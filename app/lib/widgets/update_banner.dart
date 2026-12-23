import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';
import '../sync/sync_engine.dart';
import '../updater.dart';
import '../upload_queue.dart';

/// Says that a new version is out, with "Update now" and a link to it on GitHub.
class UpdateBanner extends StatefulWidget {
  const UpdateBanner({super.key});

  @override
  State<UpdateBanner> createState() => _UpdateBannerState();
}

class _UpdateBannerState extends State<UpdateBanner> {
  double? _progress;
  String? _error;
  String? _hidden; // the version the user said "Later" to

  Future<void> _install(AppUpdate update) async {
    if (UploadQueue.instance.items.any((i) => i.isActive || i.state == UploadState.waiting) ||
        SyncEngine.instance.state.value.status == SyncStatus.syncing) {
      setState(() => _error = 'Files are still being sent. Update when they are done.');
      return;
    }
    setState(() {
      _progress = 0;
      _error = null;
    });
    try {
      await Updater.instance.install(update, (v) {
        if (mounted && (v == 1 || v - (_progress ?? 0) > 0.01)) setState(() => _progress = v);
      });
    } catch (e) {
      _error = '$e'.replaceFirst('Exception: ', '');
    }
    if (mounted) setState(() => _progress = null);
  }

  @override
  Widget build(BuildContext context) => ValueListenableBuilder<AppUpdate?>(
        valueListenable: Updater.instance.available,
        builder: (context, update, _) {
          if (update == null || update.version == _hidden) return const SizedBox.shrink();
          final colors = Theme.of(context).colorScheme;
          final busy = _progress != null;
          return Container(
            width: double.infinity,
            margin: const EdgeInsets.all(12),
            padding: const EdgeInsets.fromLTRB(16, 12, 12, 8),
            decoration: BoxDecoration(
              color: colors.surface,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: colors.secondary),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('TeleMoon ${update.version} is out', style: const TextStyle(fontWeight: FontWeight.w600)),
                if (_error != null) Text(_error!, style: TextStyle(fontSize: 12, color: colors.error)),
                if (busy) ...[
                  const SizedBox(height: 10),
                  LinearProgressIndicator(value: _progress == 0 ? null : _progress),
                ],
                Wrap(
                  spacing: 4,
                  children: [
                    if (update.file != null)
                      TextButton(
                        onPressed: busy ? null : () => _install(update),
                        child: Text(busy ? 'Updating…' : 'Update now'),
                      ),
                    TextButton(
                      onPressed: () => launchUrl(update.page, mode: LaunchMode.externalApplication),
                      child: const Text('See it on GitHub'),
                    ),
                    if (!busy) TextButton(onPressed: () => setState(() => _hidden = update.version), child: const Text('Later')),
                  ],
                ),
              ],
            ),
          );
        },
      );
}

/// "Check for updates" in the account menu.
Future<void> showUpdateCheck(BuildContext context) async {
  final messenger = ScaffoldMessenger.of(context);
  void say(String text) => messenger.showSnackBar(SnackBar(
        content: Text(text),
        action: SnackBarAction(
          label: 'GitHub',
          onPressed: () => launchUrl(Uri.parse(releasesPage), mode: LaunchMode.externalApplication),
        ),
      ));
  try {
    final version = await Updater.currentVersion();
    final update = await Updater.instance.check();
    say(update == null ? 'TeleMoon $version is the newest version.' : 'TeleMoon ${update.version} is out. You have $version.');
  } catch (_) {
    say('Could not look for updates. Are you online?');
  }
}
