import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';
import '../api_service.dart';

/// Handle → the bot sends a code to the right Telegram account → new password. Pops with the sign-in reply.
class ForgotPasswordDialog extends StatefulWidget {
  final String handle;

  /// Opens a link outside the app; tests replace it.
  final Future<bool> Function(Uri) open;
  const ForgotPasswordDialog({super.key, this.handle = '', this.open = _openOutside});

  @override
  State<ForgotPasswordDialog> createState() => _ForgotPasswordDialogState();
}

Future<bool> _openOutside(Uri uri) => launchUrl(uri, mode: LaunchMode.externalApplication);

class _ForgotPasswordDialogState extends State<ForgotPasswordDialog> {
  late final _handle = TextEditingController(text: widget.handle);
  final _code = TextEditingController();
  final _password = TextEditingController();
  Map<String, dynamic>? _asked;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _handle.dispose();
    _code.dispose();
    _password.dispose();
    super.dispose();
  }

  Future<void> _next() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final asked = _asked;
      if (asked == null) {
        final reply = await ApiService().forgotPassword(_handle.text);
        if (!mounted) return;
        setState(() => _asked = reply);
        if (!await widget.open(Uri.parse(reply['url'] as String)) && mounted) {
          setState(() => _error = 'Telegram could not be opened. Open the link below by hand.');
        }
      } else {
        final reply = await ApiService().resetPassword('${asked['secret']}', _code.text, _password.text);
        if (mounted) Navigator.pop(context, reply);
        return;
      }
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text('New password'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (_asked == null) ...[
                const Text('Your Telegram account can set a new one.'),
                const SizedBox(height: 12),
                TextField(controller: _handle, autocorrect: false, decoration: const InputDecoration(hintText: '@handle'), onSubmitted: (_) => _next()),
              ] else ...[
                const Text('Press Start in Telegram. The bot sends you a code.'),
                SelectableText('${_asked!['url']}', style: const TextStyle(fontSize: 11)),
                const SizedBox(height: 12),
                TextField(controller: _code, keyboardType: TextInputType.number, decoration: const InputDecoration(hintText: 'Code from Telegram')),
                const SizedBox(height: 12),
                TextField(controller: _password, obscureText: true, decoration: const InputDecoration(hintText: 'New password'), onSubmitted: (_) => _next()),
              ],
              if (_error != null) ...[
                const SizedBox(height: 12),
                Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
              ],
            ],
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
          ElevatedButton(onPressed: _busy ? null : _next, child: Text(_asked == null ? 'Continue in Telegram' : 'Save and sign in')),
        ],
      );
}
