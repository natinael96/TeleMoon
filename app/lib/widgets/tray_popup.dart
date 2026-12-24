import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

const _channel = MethodChannel('telemoon/popup');

/// The small window at the clock. Windows starts it in an engine of its own (see tray.cpp), without plugins.
void runTrayPopup() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const _PopupApp());
}

class _PopupApp extends StatefulWidget {
  const _PopupApp();

  @override
  State<_PopupApp> createState() => _PopupAppState();
}

class _PopupAppState extends State<_PopupApp> {
  Map<String, dynamic>? _status;

  @override
  void initState() {
    super.initState();
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'state') _show(call.arguments);
    });
    _channel.invokeMethod<Object?>('ready').then(_show, onError: (_) {});
  }

  void _show(Object? json) {
    if (json is String && json.isNotEmpty && mounted) setState(() => _status = jsonDecode(json) as Map<String, dynamic>);
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: trayTheme(dark: _status?['dark'] != false),
        home: _status == null
            ? const Scaffold()
            : TrayPopup(status: _status!, onAction: (a) => _channel.invokeMethod<void>('action', a)),
      );
}

ThemeData trayTheme({required bool dark}) => ThemeData(
      fontFamily: 'Segoe UI',
      brightness: dark ? Brightness.dark : Brightness.light,
      scaffoldBackgroundColor: dark ? const Color(0xFF171C30) : Colors.white,
      dividerColor: dark ? const Color(0xFF262D4A) : const Color(0xFFE5DFD3),
      colorScheme: (dark ? const ColorScheme.dark() : const ColorScheme.light()).copyWith(
        primary: dark ? const Color(0xFFF0D9A8) : const Color(0xFFC48722),
        onSurface: dark ? const Color(0xFFE9ECFA) : const Color(0xFF1C1917),
        onSurfaceVariant: dark ? const Color(0xFF9099BE) : const Color(0xFF736B5E),
        outlineVariant: dark ? const Color(0xFF262D4A) : const Color(0xFFE5DFD3),
        error: dark ? const Color(0xFFEE8F8F) : const Color(0xFFDC2626),
      ),
    );

/// What is syncing, what just did, and the few things worth pressing.
class TrayPopup extends StatelessWidget {
  final Map<String, dynamic> status;
  final void Function(String action) onAction;
  const TrayPopup({super.key, required this.status, required this.onAction});

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final muted = TextStyle(fontSize: 12, color: scheme.onSurfaceVariant);
    final signedIn = status['handle'] != null;
    final busy = status['busy'] == true, paused = status['paused'] == true, failed = status['failed'] == true;
    final detail = '${status['detail'] ?? ''}';
    final recent = (status['recent'] as List? ?? const []).cast<String>();
    final problems = (status['problems'] as List? ?? const []).cast<String>();

    Widget button(String action, IconData icon, String label) => Expanded(
          child: TextButton(
            style: TextButton.styleFrom(foregroundColor: scheme.onSurface, padding: const EdgeInsets.symmetric(vertical: 10)),
            onPressed: () => onAction(action),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              Icon(icon, size: 20, color: scheme.primary),
              const SizedBox(height: 4),
              Text(label, style: const TextStyle(fontSize: 11), maxLines: 1, overflow: TextOverflow.ellipsis),
            ]),
          ),
        );

    return Scaffold(
      body: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 8, 8),
          child: Row(children: [
            Icon(Icons.nightlight_round, size: 20, color: scheme.primary),
            const SizedBox(width: 8),
            const Text('TeleMoon', style: TextStyle(fontWeight: FontWeight.w600)),
            const SizedBox(width: 8),
            Expanded(child: Text(signedIn ? '@${status['handle']}' : '', style: muted, overflow: TextOverflow.ellipsis)),
            if (signedIn)
              IconButton(tooltip: 'Sync settings', icon: Icon(Icons.settings_outlined, size: 18, color: scheme.onSurfaceVariant), onPressed: () => onAction('settings')),
          ]),
        ),
        const Divider(height: 1),
        Expanded(
          child: ListView(padding: const EdgeInsets.all(16), children: [
            Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Icon(
                failed ? Icons.error_outline : paused ? Icons.pause_circle_outline : busy ? Icons.sync : Icons.check_circle_outline,
                size: 20,
                color: failed ? scheme.error : scheme.primary,
              ),
              const SizedBox(width: 10),
              Expanded(child: Text('${status['title']}', maxLines: 2, overflow: TextOverflow.ellipsis, style: const TextStyle(fontWeight: FontWeight.w600))),
            ]),
            if (busy) ...[
              const SizedBox(height: 10),
              LinearProgressIndicator(value: (status['progress'] as num?)?.toDouble(), minHeight: 3, backgroundColor: Theme.of(context).dividerColor),
            ],
            if (detail.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 8), child: Text(detail, style: muted)),
            for (final p in problems) Padding(padding: const EdgeInsets.only(top: 8), child: Text(p, style: muted.copyWith(color: scheme.error))),
            if (recent.isNotEmpty) ...[
              const SizedBox(height: 20),
              Text('Just now', style: muted),
              for (final r in recent)
                Padding(padding: const EdgeInsets.only(top: 6), child: Text(r, style: const TextStyle(fontSize: 13), maxLines: 1, overflow: TextOverflow.ellipsis)),
            ],
          ]),
        ),
        const Divider(height: 1),
        Padding(
          padding: const EdgeInsets.all(6),
          child: Row(children: [
            if (signedIn && status['folder'] == true) button('folder', Icons.folder_open, 'Open folder'),
            button('open', Icons.nightlight_outlined, signedIn ? 'Open TeleMoon' : 'Sign in'),
            if (signedIn) ...[
              button('sync', Icons.sync, 'Sync now'),
              button('pause', paused ? Icons.play_arrow : Icons.pause, paused ? 'Resume' : 'Pause'),
            ],
          ]),
        ),
      ]),
    );
  }
}
