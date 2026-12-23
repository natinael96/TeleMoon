import 'dart:async';
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';
import '../api_service.dart';

/// The easy way to link storage: open the bot, pick a channel there, done.
class ConnectTelegram extends StatefulWidget {
  final void Function(String id, String title) onConnected;

  /// Opens a link outside the app; tests replace it.
  final Future<bool> Function(Uri) open;
  final Duration pollEvery;
  const ConnectTelegram({super.key, required this.onConnected, this.open = _openOutside, this.pollEvery = const Duration(seconds: 2)});

  @override
  State<ConnectTelegram> createState() => _ConnectTelegramState();
}

Future<bool> _openOutside(Uri uri) => launchUrl(uri, mode: LaunchMode.externalApplication);

class _ConnectTelegramState extends State<ConnectTelegram> with WidgetsBindingObserver {
  Uri? _url;
  String _state = 'idle';
  String? _error;
  Timer? _timer;
  bool _asking = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    super.dispose();
  }

  // Coming back from Telegram: look right away.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && _url != null) _look();
  }

  Future<void> _start() async {
    setState(() {
      _state = 'opening';
      _error = null;
    });
    try {
      final link = await ApiService().startTelegramLink();
      if (!mounted) return;
      final url = Uri.parse(link['url'] as String);
      setState(() {
        _url = url;
        _state = 'waiting';
      });
      _timer?.cancel();
      _timer = Timer.periodic(widget.pollEvery, (_) => _look());
      if (!await widget.open(url) && mounted) setState(() => _error = 'Telegram could not be opened.');
    } catch (e) {
      if (mounted) {
        setState(() {
          _state = _url == null ? 'idle' : 'waiting';
          _error = '$e'.replaceFirst('Exception: ', '');
        });
      }
    }
  }

  Future<void> _look() async {
    if (_asking) return;
    _asking = true;
    try {
      final s = await ApiService().telegramLink();
      if (!mounted) return;
      if (s['state'] == 'done') {
        _timer?.cancel();
        final channel = s['channel'] as Map;
        widget.onConnected('${channel['id']}', '${channel['title']}');
        return;
      }
      setState(() {
        if (s['state'] == 'none') {
          _timer?.cancel();
          _url = null;
          _state = 'idle';
          _error = 'That took a while, so the link has expired. Press the button again.';
        } else {
          _state = '${s['state']}';
          _error = s['error'] as String?;
        }
      });
    } catch (_) {
      // no connection for a moment: the next look tries again
    } finally {
      _asking = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final at = switch (_state) { 'waiting' => 1, 'started' => 2, 'linking' => 3, _ => 0 };
    const steps = [
      'Telegram opens. Press Start.',
      'Press "Choose a channel" and pick one. TeleMoon\'s bot is added to it for you.',
      'Come back here. Your drive opens by itself.',
    ];
    final busy = _state == 'opening' || _state == 'linking';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final (i, text) in steps.indexed)
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                CircleAvatar(
                  radius: 12,
                  backgroundColor: colors.primary.withValues(alpha: i + 1 == at ? 0.35 : 0.12),
                  child: Text(i + 1 < at ? '✓' : '${i + 1}', style: TextStyle(fontSize: 12, color: colors.onSurface)),
                ),
                const SizedBox(width: 10),
                Expanded(child: Text(text, style: TextStyle(fontWeight: i + 1 == at ? FontWeight.w600 : FontWeight.w400))),
              ],
            ),
          ),
        const SizedBox(height: 8),
        ElevatedButton.icon(
          onPressed: busy ? null : _start,
          icon: const Icon(Icons.telegram, size: 20),
          label: Text(_state == 'linking' ? 'Connecting…' : _url != null ? 'Open Telegram again' : 'Connect Telegram'),
        ),
        if (_url != null) ...[
          const SizedBox(height: 10),
          const Text('Waiting for you in Telegram…', textAlign: TextAlign.center),
          SelectableText('$_url', textAlign: TextAlign.center, style: const TextStyle(fontSize: 11)),
        ],
        if (_error != null) ...[
          const SizedBox(height: 10),
          Text(_error!, textAlign: TextAlign.center, style: TextStyle(color: colors.error)),
        ],
        const SizedBox(height: 12),
        Text(
          'No channel yet? In Telegram, choose New Channel, give it any name and keep it Private.',
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 12, color: colors.onSurface.withValues(alpha: 0.65)),
        ),
      ],
    );
  }
}
