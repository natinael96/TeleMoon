import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:path/path.dart' as p;
import '../chunked_upload.dart' show ChunkedUploadException, SpeedMeter, UploadCancelled, UploadPaused;
import 'models.dart';
import 'planner.dart';
import 'scanner.dart';
import 'sync_api.dart';
import 'sync_db.dart';

enum SyncStatus {
  idle,
  syncing,
  paused,
  error,
}

/// The file on its way right now.
class SyncTransfer {
  final int done;
  final int total;
  final double speed;

  /// All bytes left this device; the server is still handing them to Telegram.
  final bool saving;
  const SyncTransfer(this.done, this.total, this.speed, {this.saving = false});
}

class SyncEngineState {
  final SyncStatus status;
  final String message;
  final int completedOps;
  final int totalOps;
  final DateTime? lastSyncTime;
  final List<String> conflicts;
  final String? syncRoot;
  final Set<String> trackedPaths;
  final Set<String> excludedPaths;
  final bool selectiveSyncMode;

  /// Drive folder path -> folder on this device, for tracked folders outside the sync folder.
  final Map<String, String> linkedFolders;

  /// Whether the app syncs by itself while it is open.
  final bool autoSync;

  /// What could not be synced last time, one line per item.
  final List<String> problems;

  final SyncTransfer? transfer;

  /// The last few things that were synced, newest first, like "Uploaded a.mp4".
  final List<String> recent;

  SyncEngineState({
    this.status = SyncStatus.idle,
    this.message = 'Idle',
    this.completedOps = 0,
    this.totalOps = 0,
    this.lastSyncTime,
    this.conflicts = const [],
    this.syncRoot,
    this.trackedPaths = const {},
    this.excludedPaths = const {},
    this.selectiveSyncMode = false,
    this.linkedFolders = const {},
    this.autoSync = false,
    this.problems = const [],
    this.transfer,
    this.recent = const [],
  });

  SyncEngineState copyWith({
    SyncStatus? status,
    String? message,
    int? completedOps,
    int? totalOps,
    DateTime? lastSyncTime,
    List<String>? conflicts,
    String? syncRoot,
    Set<String>? trackedPaths,
    Set<String>? excludedPaths,
    bool? selectiveSyncMode,
    Map<String, String>? linkedFolders,
    bool? autoSync,
    List<String>? problems,
    SyncTransfer? Function()? transfer,
    List<String>? recent,
  }) {
    return SyncEngineState(
      status: status ?? this.status,
      message: message ?? this.message,
      completedOps: completedOps ?? this.completedOps,
      totalOps: totalOps ?? this.totalOps,
      lastSyncTime: lastSyncTime ?? this.lastSyncTime,
      conflicts: conflicts ?? this.conflicts,
      syncRoot: syncRoot ?? this.syncRoot,
      trackedPaths: trackedPaths ?? this.trackedPaths,
      excludedPaths: excludedPaths ?? this.excludedPaths,
      selectiveSyncMode: selectiveSyncMode ?? this.selectiveSyncMode,
      linkedFolders: linkedFolders ?? this.linkedFolders,
      autoSync: autoSync ?? this.autoSync,
      problems: problems ?? this.problems,
      transfer: transfer == null ? this.transfer : transfer(),
      recent: recent ?? this.recent,
    );
  }
}

/// The account, folder or server changed while a sync was running.
class _Stopped implements Exception {
  const _Stopped();
}

class SyncEngine {
  static final SyncEngine instance = SyncEngine._internal();
  SyncEngine._internal();

  final ValueNotifier<SyncEngineState> state = ValueNotifier(SyncEngineState());
  final SyncDB _db = SyncDB.instance;

  SyncApiClient? _api;
  Directory? _syncRoot;
  Timer? _periodicTimer;

  /// Called when the server no longer accepts the session.
  VoidCallback? onUnauthorized;

  /// Goes up whenever the engine is pointed somewhere else; a running sync then stops.
  int _generation = 0;
  Future<void>? _running;
  bool _runningLinkedOnly = false;
  bool _yieldNow = false;

  /// Uploads that stepped aside. The server may finish storing one before the next look, which then only finds it.
  final _steppedAside = <String>{};
  bool _paused = false;
  bool get isPaused => _paused;

  /// How long one upload may keep the others waiting. Then new files get a look first, and it goes on.
  Duration uploadTurn = const Duration(minutes: 2);
  Future<void> _ready = Future.value();

  Set<String> _trackedPaths = {};
  Set<String> _excludedPaths = {};
  bool _selectiveSyncMode = false;
  Map<String, String> _links = {};

  /// Whether folders outside the app's own can be read right now. Android answers "empty" instead of
  /// failing when the permission is gone, and that must not look like deleted files.
  Future<bool> Function() canReadLinkedFolders = () async => true;

  Set<String> get trackedPaths => Set.unmodifiable(_trackedPaths);
  Set<String> get excludedPaths => Set.unmodifiable(_excludedPaths);
  bool get selectiveSyncMode => _selectiveSyncMode;
  Map<String, String> get linkedFolders => Map.unmodifiable(_links);
  bool get isConfigured => _api != null && _syncRoot != null;

  // ------------------------------------------------------------ tracking rules

  Future<void> loadTrackingRules() async {
    await _ready;
    await _readRules();
  }

  Future<void> _readRules() async {
    _trackedPaths = (await _db.getTrackedPaths()).toSet();
    _excludedPaths = (await _db.getExcludedPaths()).toSet();
    _selectiveSyncMode = (await _db.getKv('selective_sync_mode')) == '1';
    _links = await _db.getLinkedFolders();
    state.value = state.value.copyWith(autoSync: (await _db.getKv('auto_sync')) == '1');
    _updateTrackingState();
  }

  Future<void> _saveRules() async {
    await _db.saveTrackedPaths(_trackedPaths.toList());
    await _db.saveExcludedPaths(_excludedPaths.toList());
    await _db.saveLinkedFolders(_links);
    _updateTrackingState();
  }

  void _updateTrackingState() {
    state.value = state.value.copyWith(
      trackedPaths: Set.from(_trackedPaths),
      excludedPaths: Set.from(_excludedPaths),
      selectiveSyncMode: _selectiveSyncMode,
      linkedFolders: Map.of(_links),
    );
  }

  static String _norm(String path) =>
      path.replaceAll('\\', '/').trim().replaceAll(RegExp(r'^/+|/+$'), '').toLowerCase();

  /// The closest rule wins, so one file can be tracked inside an untracked folder and the other way round.
  bool isTracked(String pathOrName) {
    final norm = _norm(pathOrName);
    if (norm.isEmpty) return true;

    int closest(Set<String> rules) {
      var best = -1;
      for (final rule in rules) {
        final r = _norm(rule);
        if ((norm == r || norm.startsWith('$r/')) && r.length > best) best = r.length;
      }
      return best;
    }

    final tracked = closest(_trackedPaths);
    final excluded = closest(_excludedPaths);
    if (tracked >= 0 || excluded >= 0) return tracked > excluded;
    if (!_selectiveSyncMode) return true;
    // Folders on the way to a tracked item are needed to hold it.
    return _trackedPaths.any((t) => _norm(t).startsWith('$norm/'));
  }

  Future<void> trackPath(String pathOrName) => _setRule(pathOrName, tracked: true);
  Future<void> untrackPath(String pathOrName) => _setRule(pathOrName, tracked: false);

  Future<void> _setRule(String pathOrName, {required bool tracked}) async {
    await _ready;
    final norm = _norm(pathOrName);
    if (norm.isEmpty) return;
    if (!tracked && _links.keys.any((k) => _norm(k) == norm)) {
      await _pauseAnd(() async {
        await _forgetUnder(norm);
        _links.removeWhere((k, _) => _norm(k) == norm);
        await _writeRule(pathOrName, tracked: false);
      });
      _updateTimer();
      return;
    }
    await _writeRule(pathOrName, tracked: tracked);
  }

  Future<void> _writeRule(String pathOrName, {required bool tracked}) async {
    final norm = _norm(pathOrName);
    _trackedPaths.removeWhere((e) => _norm(e) == norm);
    _excludedPaths.removeWhere((e) => _norm(e) == norm);
    (tracked ? _trackedPaths : _excludedPaths)
        .add(pathOrName.replaceAll('\\', '/').trim().replaceAll(RegExp(r'^/+|/+$'), ''));
    await _saveRules();
  }

  /// Why [path] cannot be tracked, or null if it can.
  String? whyNotLink(String path) {
    final root = _syncRoot?.path;
    if (root == null) return 'Sign in first.';
    final full = _pathKey(path);
    final name = p.basename(path);
    if (name.isEmpty || p.rootPrefix(path) == path) return 'Choose a folder, not a whole drive.';
    if (LocalScanner.isIgnored(name, isDir: true)) return 'Folders named "$name" are not synced.';
    for (final other in [root, ..._links.values]) {
      final o = _pathKey(other);
      if (full == o) return 'This folder is already tracked.';
      if (p.isWithin(o, full)) return 'This folder is inside "$other", which is already tracked.';
      if (p.isWithin(full, o)) return 'This folder contains "$other", which is already tracked.';
    }
    return null;
  }

  static String _pathKey(String path) {
    final full = p.normalize(p.absolute(path));
    return Platform.isWindows ? full.toLowerCase() : full;
  }

  /// Tracks the folder at [path] where it is, as the folder [name] at the top of the drive. If the drive
  /// already has that folder the two are combined; nothing is deleted on either side.
  Future<void> linkFolder(String path, String name) async {
    await _ready;
    final no = whyNotLink(path);
    if (no != null) throw FileSystemException(no);
    if (_links.keys.any((k) => _norm(k) == _norm(name))) {
      throw FileSystemException('"$name" on the drive already belongs to another folder.');
    }
    await _pauseAnd(() async {
      await _forgetUnder(_norm(name));
      _links[name] = p.normalize(p.absolute(path));
      await _writeRule(name, tracked: true);
    });
    _updateTimer();
  }

  /// Runs [change] while no sync is running, so that no sync works with two answers to "where is this?".
  Future<void> _pauseAnd(Future<void> Function() change) async {
    _generation++;
    await _running;
    await change();
    _showRest();
  }

  void _showRest() => state.value = state.value.copyWith(
      status: _paused ? SyncStatus.paused : SyncStatus.idle,
      message: _paused ? 'Syncing is paused' : 'Ready',
      transfer: () => null,
      problems: const []);

  /// Stops syncing until [resume] or "Sync now". A file on its way continues later where it stopped.
  void pause() {
    _paused = true;
    _generation++;
    _updateTimer();
    _showRest();
  }

  Future<void> resume() async {
    if (!_paused) return;
    _paused = false;
    _showRest();
    await _running;
    _updateTimer();
  }

  /// Another folder on this device now stands for [norm]. Without forgetting what was here, everything
  /// missing from the new place would look deleted by the user.
  Future<void> _forgetUnder(String norm) async {
    final drop = <int>[];
    final keep = <SyncEntry>[];
    for (final e in await _db.getAllEntries()) {
      final rel = _norm(e.localRelPath ?? '');
      if (rel != norm && !rel.startsWith('$norm/')) continue;
      if (e.nodeId == null) {
        drop.add(e.entryId!);
      } else {
        _forgetLocal(e);
        keep.add(e);
      }
    }
    await _db.deleteEntries(drop);
    await _db.saveAll(keep);
  }

  static void _forgetLocal(SyncEntry e) {
    e
      ..localPresent = false
      ..localHash = null
      ..localSize = null
      ..localMtimeNs = null
      ..baseVersion = null
      ..baseName = null
      ..baseParentId = null
      ..baseHash = null
      ..baseSize = null;
  }

  Future<void> toggleTracking(String pathOrName) =>
      isTracked(pathOrName) ? untrackPath(pathOrName) : trackPath(pathOrName);

  Future<void> setSelectiveSyncMode(bool enabled) async {
    await _ready;
    _selectiveSyncMode = enabled;
    await _db.setKv('selective_sync_mode', enabled ? '1' : '0');
    _updateTrackingState();
  }

  /// Rules are paths, so they follow when the item is renamed or moved on the drive.
  bool _renameRules(String from, String to) {
    final old = from.toLowerCase();
    var changed = false;
    Set<String> apply(Set<String> rules) => rules.map((r) {
          final n = _norm(r);
          if (n != old && !n.startsWith('$old/')) return r;
          changed = true;
          return to + r.substring(old.length);
        }).toSet();
    _trackedPaths = apply(_trackedPaths);
    _excludedPaths = apply(_excludedPaths);
    _links = {for (final l in _links.entries) apply({l.key}).single: l.value};
    return changed;
  }

  /// The linked folder that holds [rel], if any: its drive path and its place on this device.
  MapEntry<String, String>? _linkOf(String rel) {
    MapEntry<String, String>? best;
    final key = rel.toLowerCase();
    for (final l in _links.entries) {
      final k = l.key.toLowerCase();
      if ((key == k || key.startsWith('$k/')) && k.length > (best?.key.length ?? -1)) best = l;
    }
    return best;
  }

  String? _placeOf(String rel, String root) {
    final clean = rel.replaceAll('\\', '/').trim();
    if (clean.isEmpty) return null;
    final link = _linkOf(clean);
    if (link != null) {
      if (clean.length == link.key.length) return link.value;
      final inside = p.normalize(p.join(link.value, clean.substring(link.key.length + 1)));
      return p.isWithin(link.value, inside) ? inside : null;
    }
    final candidate = p.normalize(p.join(root, clean));
    return p.isWithin(root, candidate) ? candidate : null;
  }

  /// Where the drive item [rel] is on this device, whether or not it is there yet.
  String? localPathOf(String rel) => _syncRoot == null ? null : _placeOf(rel, _syncRoot!.path);

  // ------------------------------------------------------------ setup

  /// Points the engine at a server, account and folder. Calling it again with the same values is free.
  void configure({
    required String baseUrl,
    required String token,
    required String deviceId,
    required Directory syncRoot,
  }) {
    final root = p.normalize(p.absolute(syncRoot.path));
    if (_api?.baseUrl == baseUrl && _api?.token == token && _syncRoot?.path == root) return;
    _generation++;
    _paused = false;
    _api = SyncApiClient(baseUrl: baseUrl, token: token, deviceId: deviceId);
    _syncRoot = Directory(root);
    state.value = state.value.copyWith(
      syncRoot: root, status: SyncStatus.idle, message: 'Ready', transfer: () => null, recent: const [], conflicts: const [], problems: const []);
    _ready = _openScope(_ready, _running, '$baseUrl|${_accountId(token)}', root);
    unawaited(_ready.then((_) => _updateTimer(), onError: (_) {}));
  }

  /// Signing out: stop, and stop using the old session.
  void stop() {
    _generation++;
    _api = null;
    _periodicTimer?.cancel();
    _periodicTimer = null;
    _paused = false;
    state.value = state.value.copyWith(status: SyncStatus.idle, message: 'Idle', transfer: () => null, recent: const [], problems: const []);
  }

  /// What is on this device only means something for one account and one folder. When either changes, the
  /// old notes must go first: otherwise every file missing from the new folder looks deleted by the user.
  Future<void> _openScope(Future<void> previous, Future<void>? running, String account, String root) async {
    try {
      await previous;
    } catch (_) {}
    await running;
    final oldAccount = await _db.getKv('scope_account');
    final oldRoot = await _db.getKv('scope_root');
    if (oldAccount != account || oldRoot != root) {
      await _db.forgetSyncState(trackingRules: oldAccount != null && oldAccount != account);
      await _db.setKv('scope_account', account);
      await _db.setKv('scope_root', root);
    }
    await _readRules();
  }

  static String _accountId(String token) {
    try {
      final payload = utf8.decode(base64Url.decode(base64Url.normalize(token.split('.')[1])));
      return (jsonDecode(payload) as Map)['id'].toString();
    } catch (_) {
      return token;
    }
  }

  /// Turns syncing by itself on or off. Off by default: it may bring a whole drive onto this device.
  Future<void> setAutoSync(bool on) async {
    await _ready;
    await _db.setKv('auto_sync', on ? '1' : '0');
    state.value = state.value.copyWith(autoSync: on);
    _updateTimer();
  }

  void _updateTimer() {
    _periodicTimer?.cancel();
    _periodicTimer = null;
    if (_paused || !isConfigured || (!state.value.autoSync && _links.isEmpty)) return;
    _periodicTimer = Timer.periodic(const Duration(seconds: 30), (_) => _syncByItself());
    unawaited(_syncByItself());
  }

  /// Picking a folder to track is asking for that folder to be kept up to date. It is not asking for the
  /// rest of the drive to be copied here; "Keep in sync" is.
  Future<void> _syncByItself() => _start(!state.value.autoSync);

  /// Phones pause timers in the background, so catch up when the app is opened again.
  void onAppResumed() {
    if (!_paused && isConfigured && (state.value.autoSync || _links.isNotEmpty)) unawaited(_syncByItself());
  }

  // ------------------------------------------------------------ one sync

  /// Runs one sync, of everything or only of the folders linked from elsewhere on this device. A call
  /// during a running sync makes that one look for new files before it goes on with a long upload.
  Future<void> sync({bool linkedOnly = false}) async {
    final paused = _paused;
    if (paused) await resume();
    _yieldNow = true;
    await _start(linkedOnly);
  }

  Future<void> _start(bool linkedOnly) {
    final running = _running;
    if (running != null) {
      if (!linkedOnly && _runningLinkedOnly) {
        _runningLinkedOnly = false;
        _yieldNow = true;
      }
      return running;
    }
    _runningLinkedOnly = linkedOnly;
    return _running = _sync().whenComplete(() => _running = null);
  }

  Future<void> _sync() async {
    final api = _api;
    final root = _syncRoot;
    final generation = _generation;
    if (api == null || root == null) return;
    void show(SyncEngineState s) {
      if (generation == _generation) state.value = s;
    }

    show(state.value.copyWith(
        status: SyncStatus.syncing, message: 'Checking for changes...', completedOps: 0, totalOps: 0));
    try {
      await _ready;
      late _SyncRun run;
      do {
        _yieldNow = false;
        run = _SyncRun(this, api, root, generation, _runningLinkedOnly);
        await run.execute(show);
      } while (run.more || _yieldNow);
      final n = run.problems.length;
      show(state.value.copyWith(
        status: n == 0 ? SyncStatus.idle : SyncStatus.error,
        message: n == 0
            ? (_runningLinkedOnly ? 'Tracked folders are up to date' : 'All files up to date')
            : '$n ${n == 1 ? 'item' : 'items'} could not sync. The rest is up to date.',
        problems: run.problems,
        transfer: () => null,
        lastSyncTime: DateTime.now(),
      ));
    } on _Stopped {
      return;
    } on UploadCancelled {
      return;
    } on SyncApiException catch (e) {
      if (e.status == 401) {
        show(state.value.copyWith(status: SyncStatus.error, message: 'Please sign in again', transfer: () => null));
        if (generation == _generation) onUnauthorized?.call();
      } else {
        show(state.value.copyWith(status: SyncStatus.error, message: 'Sync stopped: ${e.message}', transfer: () => null));
      }
    } catch (e) {
      show(state.value.copyWith(
          status: SyncStatus.error,
          transfer: () => null,
          message: _isOffline(e) ? 'Cannot reach the server. Will try again.' : 'Sync stopped: $e'));
    }
  }
}

bool _isOffline(Object e) => e is SocketException || e is http.ClientException || e is TimeoutException;

/// The state of a single sync: all entries are held in memory and written back as they change.
class _SyncRun {
  final SyncEngine engine;
  final SyncApiClient api;
  final Directory root;
  final int generation;
  final bool linkedOnly;
  final List<String> problems = [];

  /// A long upload stepped aside; run again to go on with it.
  bool more = false;
  _SyncRun(this.engine, this.api, this.root, this.generation, this.linkedOnly);

  SyncDB get _db => engine._db;
  late List<SyncEntry> entries;

  /// Downloads land next to where they belong: a rename cannot cross to another disk.
  Directory _tempIn(String folder) => Directory(p.join(folder, '.telemoon-tmp'));

  MapEntry<String, String>? _linkOf(String rel) => engine._linkOf(rel);

  bool get _stopped => generation != engine._generation;
  void _check() {
    if (_stopped) throw const _Stopped();
  }

  Future<void> execute(void Function(SyncEngineState) show) async {
    entries = await _db.getAllEntries();
    if (!await root.exists()) {
      // The whole folder is gone. That is a lost folder, not a wish to empty the drive.
      if (entries.isNotEmpty) await _db.forgetSyncState();
      entries = [];
      await root.create(recursive: true);
    }

    show(engine.state.value.copyWith(message: 'Reading the drive...'));
    final cursor = await _pull();
    _spreadDeletes();
    await _dropDeletedLinks();
    await _followRemotePaths();
    await _db.saveAll(entries, kv: {'last_cursor': '$cursor'});
    _check();

    show(engine.state.value.copyWith(message: 'Looking at local files...'));
    await _mergeLocal();
    _check();

    final ops = Planner.plan(entries, deviceName: Platform.localHostname);
    if (linkedOnly) {
      final linked = {for (final e in entries) if (_linkOf(e.localRelPath ?? '') != null) e.entryId};
      ops.removeWhere((o) => !linked.contains(o.entryId));
    }
    ops.insertAll(ops.takeWhile((o) => o.kind == SyncOpKind.mkdirRemote || o.kind == SyncOpKind.mkdirLocal || o.kind == SyncOpKind.adopt).length, _localMoves(ops));
    final byId = {for (final e in entries) e.entryId: e};
    _smallFirst(ops, byId);
    for (var i = 0; i < ops.length; i++) {
      _check();
      final entry = byId[ops[i].entryId];
      if (entry == null || (more && ops[i].kind == SyncOpKind.upload)) continue;
      show(engine.state.value.copyWith(
          message: '${_verb(ops[i].kind)} ${p.basename(entry.localRelPath ?? entry.remoteName ?? '')}',
          transfer: () => null,
          completedOps: i,
          totalOps: ops.length));
      try {
        final name = p.basename(entry.localRelPath ?? entry.remoteName ?? '');
        await _apply(ops[i], entry);
        final was = engine._steppedAside.remove(name);
        final did = _done(was && ops[i].kind == SyncOpKind.adopt ? SyncOpKind.upload : ops[i].kind);
        if (did != null) show(engine.state.value.copyWith(recent: ['$did $name', ...engine.state.value.recent].take(5).toList()));
      } on UploadPaused {
        more = true;
        engine._steppedAside.add(p.basename(entry.localRelPath ?? ''));
      } on SyncApiException catch (e) {
        if (e.status == 401) rethrow;
        // Someone changed it a moment ago: the next sync sees the new version and decides again.
        if (e.code != 'VERSION_CONFLICT') _problem(entry, e.message);
      } on ChunkedUploadException catch (e) {
        if (e.statusCode == 401) throw SyncApiException(401, e.message);
        if (e.code != 'VERSION_CONFLICT') _problem(entry, e.message);
      } on FileSystemException catch (e) {
        _problem(entry, e.osError?.message ?? e.message);
      }
    }
    show(engine.state.value.copyWith(completedOps: ops.length, totalOps: ops.length, transfer: () => null));
    for (final folder in [root.path, ...engine._links.values]) {
      final temp = _tempIn(folder);
      if (await temp.exists()) await temp.delete(recursive: true).catchError((_) => temp);
    }
  }

  /// One long video must not hold up a hundred small files.
  static void _smallFirst(List<SyncOp> ops, Map<int?, SyncEntry> byId) {
    int size(SyncOp o) {
      final e = byId[o.entryId];
      return (o.kind == SyncOpKind.upload ? e?.localSize : e?.remoteSize) ?? 0;
    }

    final at = [for (var i = 0; i < ops.length; i++) if (ops[i].kind == SyncOpKind.upload || ops[i].kind == SyncOpKind.download) i];
    final sorted = [for (final i in at) ops[i]]..sort((a, b) => size(a).compareTo(size(b)));
    for (var n = 0; n < at.length; n++) {
      ops[at[n]] = sorted[n];
    }
  }

  static String? _done(SyncOpKind k) => switch (k) {
        SyncOpKind.upload => 'Uploaded',
        SyncOpKind.download => 'Downloaded',
        SyncOpKind.deleteLocal || SyncOpKind.deleteRemote => 'Removed',
        SyncOpKind.moveRemote => 'Moved',
        _ => null,
      };

  /// Shows how far a file is, a few times a second at most.
  void Function(int done, int total, {bool saving}) _progress() {
    final meter = SpeedMeter();
    var told = DateTime(0);
    var wasSaving = false;
    return (done, total, {saving = false}) {
      final now = DateTime.now();
      if (_stopped || (saving == wasSaving && now.difference(told) < const Duration(milliseconds: 400))) return;
      told = now;
      if (saving != wasSaving) meter.reset();
      wasSaving = saving;
      final speed = meter.add(done);
      engine.state.value = engine.state.value.copyWith(transfer: () => SyncTransfer(done, total, speed, saving: saving));
    };
  }

  static String _verb(SyncOpKind k) => switch (k) {
        SyncOpKind.upload => 'Uploading',
        SyncOpKind.download => 'Downloading',
        SyncOpKind.deleteLocal || SyncOpKind.deleteRemote => 'Removing',
        SyncOpKind.moveRemote || SyncOpKind.moveLocal => 'Moving',
        _ => 'Syncing',
      };

  void _problem(SyncEntry e, String why) => problems.add('${e.localRelPath ?? e.remoteName ?? 'item'}: $why');

  // ---------------------------------------------------------- remote side

  static bool _live(SyncEntry e) => e.nodeId != null && !e.remoteDeleted;
  static String _key(String rel) => rel.toLowerCase();

  void _setRemote(SyncEntry e, Map<String, dynamic> m) {
    e.remoteParentId = (m['parentId'] ?? m['parent_id']) as String?;
    e.remoteName = m['name'] as String?;
    e.remoteVersion = (m['version'] as num?)?.toInt() ?? 1;
    e.remoteHash = (m['hash'] as String?)?.toLowerCase();
    e.remoteSize = (m['size'] as num?)?.toInt() ?? 0;
    e.remoteDeleted = false;
  }

  /// Applies everything that changed on the drive to [entries]. Returns the new cursor.
  Future<int> _pull() async {
    var cursor = int.tryParse(await _db.getKv('last_cursor') ?? '') ?? 0;
    if (cursor == 0) return _pullSnapshot();
    final byNode = {for (final e in entries) if (e.nodeId != null) e.nodeId!: e};
    try {
      while (true) {
        _check();
        final delta = await api.fetchDelta(cursor: cursor, limit: 500);
        for (final m in (delta['changes'] as List? ?? const []).cast<Map<String, dynamic>>()) {
          final id = m['nodeId'] as String;
          var e = byNode[id];
          if (m['deleted'] == true || m['action'] == 'DELETE') {
            e?.remoteDeleted = true;
            continue;
          }
          // The journal has one line for a restored folder and none for what is inside it.
          if (m['type'] == 'folder' && m['action'] != 'CREATE' && (e == null || e.remoteDeleted)) {
            return _pullSnapshot();
          }
          if (e == null) {
            e = SyncEntry(nodeId: id, type: m['type'] as String? ?? 'file');
            byNode[id] = e;
            entries.add(e);
          }
          _setRemote(e, m);
        }
        cursor = (delta['cursor'] as num?)?.toInt() ?? cursor;
        if (delta['hasMore'] != true) return cursor;
      }
    } on ResyncRequiredException {
      return _pullSnapshot();
    }
  }

  Future<int> _pullSnapshot() async {
    final byNode = {for (final e in entries) if (e.nodeId != null) e.nodeId!: e};
    final seen = <String>{};
    int? cursor;
    String? after;
    while (true) {
      _check();
      final snap = await api.fetchSnapshot(after: after, limit: 500);
      // The first page's cursor: changes made while reading further pages are then read again.
      cursor ??= (snap['snapshotCursor'] as num?)?.toInt() ?? 0;
      final nodes = (snap['nodes'] as List? ?? const []).cast<Map<String, dynamic>>();
      for (final m in nodes) {
        final id = (m['nodeId'] ?? m['id']) as String;
        seen.add(id);
        final e = byNode.putIfAbsent(id, () {
          final added = SyncEntry(nodeId: id, type: m['type'] as String? ?? 'file');
          entries.add(added);
          return added;
        });
        _setRemote(e, m);
      }
      if (snap['hasMore'] != true || nodes.isEmpty) break;
      after = (nodes.last['nodeId'] ?? nodes.last['id']) as String;
    }
    for (final e in entries) {
      if (e.nodeId != null && !seen.contains(e.nodeId)) e.remoteDeleted = true;
    }
    return cursor;
  }

  /// Deleting a folder on the drive is one journal line; everything inside went with it.
  void _spreadDeletes() {
    final byNode = {for (final e in entries) if (e.nodeId != null) e.nodeId!: e};
    for (final e in entries.where(_live)) {
      final visited = <String>{};
      for (var up = byNode[e.remoteParentId]; up != null && visited.add(up.nodeId!); up = byNode[up.remoteParentId]) {
        if (up.remoteDeleted) {
          e.remoteDeleted = true;
          break;
        }
      }
    }
  }

  /// A linked folder is the user's own, often holding their only copy. Deleting its drive folder ends the
  /// tracking and leaves the files on this device alone.
  Future<void> _dropDeletedLinks() async {
    var changed = false;
    for (final link in engine._links.keys.toList()) {
      final k = _key(link);
      final e = entries.where((x) => x.isFolder && x.nodeId != null && _key(x.localRelPath ?? '') == k).firstOrNull;
      if (e == null || !e.remoteDeleted) continue;
      changed = true;
      final under = entries.where((x) => _key(x.localRelPath ?? '') == k || _key(x.localRelPath ?? '').startsWith('$k/')).toSet();
      for (final x in under) {
        SyncEngine._forgetLocal(x);
      }
      final gone = under.where((x) => !_live(x)).toSet();
      entries.removeWhere(gone.contains);
      await _db.saveAll(under.difference(gone));
      await _db.deleteEntries(gone.map((x) => x.entryId).whereType<int>());
      engine._links.remove(link);
      engine._trackedPaths.removeWhere((r) => _key(r) == k);
      problems.add('$link: deleted from the drive, so it is no longer tracked. Your files on this device were kept.');
    }
    if (changed) await engine._saveRules();
  }

  /// Where each drive item belongs locally, or null if its folder is unknown.
  Map<SyncEntry, String?> _wantedPaths() {
    final byNode = {for (final e in entries) if (_live(e)) e.nodeId!: e};
    final done = <SyncEntry, String?>{};
    String? pathOf(SyncEntry e, int depth) {
      if (done.containsKey(e)) return done[e];
      if (depth > 200 || (e.remoteName ?? '').isEmpty) return done[e] = null;
      final parent = e.remoteParentId;
      if (parent == null || parent == 'root') return done[e] = e.remoteName;
      final up = byNode[parent];
      final base = up == null ? null : pathOf(up, depth + 1);
      return done[e] = base == null ? null : '$base/${e.remoteName}';
    }

    for (final e in entries.where(_live)) {
      pathOf(e, 0);
    }
    return done;
  }

  /// Gives new drive items a local path, and moves local files whose drive item was renamed or moved.
  Future<void> _followRemotePaths() async {
    final wanted = _wantedPaths();
    final order = wanted.keys.toList()
      ..sort((a, b) => (wanted[a] ?? '').split('/').length.compareTo((wanted[b] ?? '').split('/').length));
    final byPath = {for (final e in entries) if (e.localRelPath != null) _key(e.localRelPath!): e};
    final gone = <SyncEntry>{};
    var rulesChanged = false;

    for (final e in order) {
      final to = wanted[e];
      final from = e.localRelPath;
      if (to == null || to == from) {
        if (from != null && e.localPresent && e.hasBase) {
          e.baseName = e.remoteName;
          e.baseParentId = e.remoteParentId;
        }
        continue;
      }

      final holder = byPath[_key(to)];
      if (holder != null && holder != e) {
        if (!_live(holder) && holder.type == e.type && !e.localPresent) {
          // A local item nobody uploaded yet, or one whose old drive item was deleted and replaced by
          // this one. The file on disk now belongs to this entry.
          e
            ..localPresent = holder.localPresent
            ..localHash = holder.localHash
            ..localSize = holder.localSize
            ..localMtimeNs = holder.localMtimeNs;
          if (holder.hasBase) {
            e
              ..baseVersion = 0
              ..baseHash = holder.baseHash
              ..baseSize = holder.baseSize
              ..baseName = e.remoteName
              ..baseParentId = e.remoteParentId;
          }
          holder.localRelPath = null;
          gone.add(holder);
        } else if (!_live(holder) && !holder.localPresent) {
          holder.localRelPath = null;
          gone.add(holder);
        } else {
          _problem(e, 'another item here already uses the name "$to"');
          continue;
        }
      }

      if (from != null) {
        final rules = engine._renameRules(from, to);
        if (e.localPresent && engine.isTracked(to)) {
          if (!await _moveOnDisk(e, from, to)) {
            if (rules) engine._renameRules(to, from);
            continue;
          }
          rulesChanged |= rules;
          _movedKeepsContent(e);
        } else if (e.localPresent) {
          rulesChanged |= rules;
          continue; // untracked: leave the copy on this device alone
        }
        rulesChanged |= rules;
        byPath.remove(_key(from));
        if (e.isFolder) {
          for (final child in entries) {
            final c = child.localRelPath;
            if (child == e || c == null || !_key(c).startsWith('${_key(from)}/')) continue;
            byPath.remove(_key(c));
            child.localRelPath = to + c.substring(from.length);
            byPath[_key(child.localRelPath!)] = child;
          }
        }
      }
      e.localRelPath = to;
      byPath[_key(to)] = e;
    }

    entries.removeWhere(gone.contains);
    await _db.deleteEntries(gone.map((e) => e.entryId).whereType<int>());
    if (rulesChanged) await engine._saveRules();
  }

  Future<bool> _moveOnDisk(SyncEntry e, String from, String to) async {
    // A linked folder keeps its own name and place on this device; only its drive path changed.
    if (engine._links.keys.any((k) => _key(k) == _key(to))) return true;
    final src = _local(from);
    final dst = _local(to);
    if (src == null || dst == null) return false;
    final FileSystemEntity item = e.isFolder ? Directory(src) : File(src);
    if (!await item.exists()) return true; // the scan will notice
    final sameItem = p.equals(src.toLowerCase(), dst.toLowerCase());
    if (!sameItem && await FileSystemEntity.type(dst) != FileSystemEntityType.notFound) {
      _problem(e, 'cannot be renamed to "$to": that name is taken on this device');
      return false;
    }
    try {
      await Directory(p.dirname(dst)).create(recursive: true);
      try {
        await item.rename(dst);
      } on FileSystemException {
        if (_linkOf(from)?.key == _linkOf(to)?.key) rethrow;
        await _copy(item, dst); // to another disk
        await item.delete(recursive: true);
      }
      return true;
    } on FileSystemException catch (err) {
      _problem(e, 'cannot be renamed to "$to": ${err.osError?.message ?? err.message}');
      return false;
    }
  }

  Future<void> _copy(FileSystemEntity from, String to) async {
    if (from is File) {
      await from.copy(to);
    } else if (from is Directory) {
      await Directory(to).create(recursive: true);
      await for (final x in from.list(followLinks: false)) {
        await _copy(x, p.join(to, p.basename(x.path)));
      }
    } else {
      throw FileSystemException('contains a link, which cannot be moved', from.path);
    }
  }

  /// A rename raises the version but not the content, so the file must not be downloaded again.
  void _movedKeepsContent(SyncEntry e) {
    if (!e.hasBase) return;
    final renamed = e.baseName != e.remoteName || e.baseParentId != e.remoteParentId;
    e.baseName = e.remoteName;
    e.baseParentId = e.remoteParentId;
    if (!renamed) return;
    final sameContent = e.remoteHash == null ? e.remoteSize == e.baseSize : e.remoteHash == e.baseHash;
    if (e.isFolder || sameContent) e.baseVersion = e.remoteVersion;
  }

  // ---------------------------------------------------------- local side

  Future<void> _mergeLocal() async {
    final previous = {
      for (final e in entries)
        if (e.localRelPath != null && e.localPresent && e.isFile)
          e.localRelPath!: ScannedItem(
            relPath: e.localRelPath!,
            isDirectory: false,
            size: e.localSize ?? -1,
            mtimeMs: (e.localMtimeNs ?? 0) ~/ 1000000,
            hash: e.localHash,
          ),
    };
    final scanned = await LocalScanner.scan(root, previousScan: previous, check: _check);
    final missing = await _scanLinks(scanned, previous);
    final onDisk = {for (final s in scanned.values) _key(s.relPath): s};
    final byPath = {for (final e in entries) if (e.localRelPath != null) _key(e.localRelPath!): e};

    for (final e in byPath.values) {
      final s = onDisk[_key(e.localRelPath!)];
      e.localPresent = s != null && s.isDirectory == e.isFolder;
    }
    for (final s in scanned.values) {
      var e = byPath[_key(s.relPath)];
      if (e == null) {
        e = SyncEntry(type: s.isDirectory ? 'folder' : 'file', localPresent: true);
        entries.add(e);
      } else if (e.isFolder != s.isDirectory) {
        continue; // a file took a folder's name: sort out the old item first, this one next time
      }
      // On systems that ignore case, keep the drive's spelling for its own items.
      if (!_live(e) || File(_local(e.localRelPath ?? '') ?? '').existsSync() == false) e.localRelPath = s.relPath;
      e.localSize = s.size;
      e.localMtimeNs = s.mtimeMs * 1000000;
      e.localHash = s.isDirectory ? null : s.hash;
      if (!s.isDirectory && s.hash == null && engine.isTracked(s.relPath)) {
        _problem(e, 'cannot be read right now (is it open in another program?)');
      }
    }

    final gone = <SyncEntry>{};
    for (final e in entries) {
      final rel = e.localRelPath;
      e.excluded = rel == null || !engine.isTracked(rel) || LocalScanner.isIgnoredPath(rel, isDir: e.isFolder) || missing.contains(_linkOf(rel)?.key);
      if (e.localPresent) continue;
      if (!_live(e)) {
        gone.add(e); // gone on both sides
      } else if (e.excluded) {
        // Removed here while untracked: tracking it again must download it, not delete it from the drive.
        _forgetBase(e);
      }
    }
    entries.removeWhere(gone.contains);
    await _db.deleteEntries(gone.map((e) => e.entryId).whereType<int>());
    await _db.saveAll(entries);
  }

  /// Adds what is in the linked folders to [scanned]. Returns the links that cannot be read right now.
  Future<Set<String>> _scanLinks(Map<String, ScannedItem> scanned, Map<String, ScannedItem> previous) async {
    final missing = <String>{};
    if (engine._links.isEmpty) return missing;
    final allowed = await engine.canReadLinkedFolders();
    for (final link in engine._links.entries) {
      final k = _key(link.key);
      bool inside(String rel) => _key(rel) == k || _key(rel).startsWith('$k/');
      // A folder of the same name in the sync folder is not the tracked one.
      scanned.removeWhere((rel, _) => inside(rel));
      final dir = Directory(link.value);
      Map<String, ScannedItem>? found;
      if (allowed && await dir.exists()) {
        try {
          found = await LocalScanner.scan(dir, check: _check, previousScan: {
            for (final x in previous.entries)
              if (inside(x.key) && x.key.length > link.key.length) x.key.substring(link.key.length + 1): x.value,
          });
          if (!await dir.exists()) found = null; // unplugged meanwhile
        } on FileSystemException {
          found = null;
        }
      }
      if (found == null) {
        missing.add(link.key);
        problems.add(allowed
            ? '${link.key}: the folder ${link.value} cannot be read. Nothing on the drive was changed.'
            : '${link.key}: TeleMoon is not allowed to read this folder. Press "Track a folder" to allow it.');
        continue;
      }
      scanned[link.key] = ScannedItem(relPath: link.key, isDirectory: true, size: 0, mtimeMs: 0);
      for (final s in found.values) {
        final rel = '${link.key}/${s.relPath}';
        scanned[rel] = ScannedItem(relPath: rel, isDirectory: s.isDirectory, size: s.size, mtimeMs: s.mtimeMs, hash: s.hash);
      }
    }
    return missing;
  }

  void _forgetBase(SyncEntry e) {
    e
      ..baseVersion = null
      ..baseName = null
      ..baseParentId = null
      ..baseHash = null
      ..baseSize = null;
  }

  /// A file that vanished in one place and turned up with the same content in another was moved. Moving
  /// the drive item keeps its links and history, and nothing has to be sent.
  List<SyncOp> _localMoves(List<SyncOp> ops) {
    final byId = {for (final e in entries) e.entryId: e};
    final removed = <String, List<SyncOp>>{};
    final added = <String, List<SyncOp>>{};
    for (final op in ops) {
      final e = byId[op.entryId];
      if (e == null || !e.isFile) continue;
      if (op.kind == SyncOpKind.deleteRemote && e.baseHash != null && (e.baseSize ?? 0) > 0) {
        removed.putIfAbsent('${e.baseHash}', () => []).add(op);
      } else if (op.kind == SyncOpKind.upload && e.nodeId == null && e.localHash != null) {
        added.putIfAbsent('${e.localHash}', () => []).add(op);
      }
    }
    final moves = <SyncOp>[];
    for (final hash in removed.keys) {
      if (removed[hash]!.length != 1 || added[hash]?.length != 1) continue; // ambiguous
      final from = removed[hash]!.single;
      final to = added[hash]!.single;
      ops
        ..remove(from)
        ..remove(to);
      moves.add(SyncOp(
        entryId: from.entryId,
        kind: SyncOpKind.moveRemote,
        payload: {'toEntryId': to.entryId},
        idempotencyKey: 'mov_rem_${from.payload['nodeId']}_$hash',
      ));
    }
    return moves;
  }

  // ---------------------------------------------------------- doing it

  String? _local(String rel) => engine._placeOf(rel, root.path);

  String _localOf(SyncEntry e) =>
      _local(e.localRelPath ?? '') ?? (throw FileSystemException('This name cannot be used on this device'));

  /// Guards files the user is working on: false if [e]'s file changed after it was scanned.
  Future<bool> _asScanned(SyncEntry e, String path) async {
    final stat = await FileStat.stat(path);
    if (stat.type == FileSystemEntityType.notFound) return !e.localPresent;
    return e.localPresent &&
        stat.size == e.localSize &&
        stat.modified.millisecondsSinceEpoch == (e.localMtimeNs ?? 0) ~/ 1000000;
  }

  Future<void> _requireAsScanned(SyncEntry e, String path) async {
    if (!await _asScanned(e, path)) throw FileSystemException('changed while syncing; will look again next time');
  }

  Future<void> _apply(SyncOp op, SyncEntry e) async {
    switch (op.kind) {
      case SyncOpKind.adopt:
        _agree(e);
        if (e.isFile) e.baseHash = e.localHash;
        await _db.saveEntry(e);

      case SyncOpKind.mkdirLocal:
        await Directory(_localOf(e)).create(recursive: true);
        e.localPresent = true;
        _agree(e);
        await _db.saveEntry(e);

      case SyncOpKind.mkdirRemote:
        await _remoteFolder(e.localRelPath!);

      case SyncOpKind.moveRemote:
        final target = entries.firstWhere((x) => x.entryId == op.payload['toEntryId']);
        final rel = target.localRelPath!;
        final node = await api.moveOrRenameNode(
          nodeId: e.nodeId!,
          name: p.posix.basename(rel),
          parentId: await _remoteParent(rel),
          version: e.baseVersion,
        );
        entries.remove(target);
        await _db.deleteEntry(target.entryId!);
        _setRemote(e, node);
        e
          ..localRelPath = rel
          ..localPresent = true
          ..localHash = target.localHash
          ..localSize = target.localSize
          ..localMtimeNs = target.localMtimeNs;
        _agree(e);
        e.baseHash = e.localHash;
        await _db.saveEntry(e);

      case SyncOpKind.upload:
        await _upload(e, replace: op.payload['replaceNodeId'] as String?);

      case SyncOpKind.download:
        final path = _localOf(e);
        await _requireAsScanned(e, path);
        final got = await _download(e);
        await _requireAsScanned(e, path); // it may have been edited during a long download
        await _place(got.file, path);
        await _downloaded(e, path, got.hash);

      case SyncOpKind.deleteLocal:
        final path = _localOf(e);
        if (e.isFolder) {
          if (!e.remoteDeleted) return; // something inside was newer and brought it back
          if (!await _removeEmptyFolder(Directory(path))) {
            // Still holds things the drive does not have. Keep it as a local folder.
            e.nodeId = null;
            _forgetBase(e);
            await _db.saveEntry(e);
            return;
          }
        } else {
          await _requireAsScanned(e, path);
          await File(path).delete();
        }
        entries.remove(e);
        await _db.deleteEntry(e.entryId!);

      case SyncOpKind.deleteRemote:
        if (e.isFolder && _keepsSomething(e)) {
          // Untracked or newer items live inside it on the drive, so the folder stays there.
          _forgetBase(e);
          await _db.saveEntry(e);
          return;
        }
        await api.deleteNode(nodeId: e.nodeId!, version: e.baseVersion);
        entries.remove(e);
        await _db.deleteEntry(e.entryId!);

      case SyncOpKind.conflict:
        await _conflict(op, e);

      case SyncOpKind.moveLocal:
        break; // done before planning
    }
  }

  void _agree(SyncEntry e) {
    e
      ..baseVersion = e.remoteVersion
      ..baseName = e.remoteName
      ..baseParentId = e.remoteParentId
      ..baseHash = e.remoteHash
      ..baseSize = e.isFile ? (e.localSize ?? e.remoteSize) : e.remoteSize;
  }

  Future<({File file, String hash})> _download(SyncEntry e) {
    final tell = _progress();
    return api.downloadToTemp(
        onProgress: (got) => tell(got, e.remoteSize ?? 0),
        nodeId: e.nodeId!,
        tempDir: _tempIn(_linkOf(e.localRelPath ?? '')?.value ?? root.path),
        expectedHash: e.remoteHash,
        expectedSize: e.remoteSize,
        isCancelled: () => _stopped,
      );
  }

  Future<void> _place(File temp, String path) async {
    await Directory(p.dirname(path)).create(recursive: true);
    await temp.rename(path); // replaces an existing file in one step
  }

  Future<void> _downloaded(SyncEntry e, String path, String hash) async {
    final stat = await FileStat.stat(path);
    e
      ..localPresent = true
      ..localHash = hash
      ..localSize = stat.size
      ..localMtimeNs = stat.modified.millisecondsSinceEpoch * 1000000;
    _agree(e);
    e.baseHash = hash; // the drive does not always know the hash of large files
    await _db.saveEntry(e);
  }

  Future<void> _upload(SyncEntry e, {String? replace}) async {
    final path = _localOf(e);
    await _requireAsScanned(e, path);
    final tell = _progress();
    final clock = Stopwatch()..start();
    final node = await api.uploadFile(
      onProgress: tell,
      onSaved: (saved) => tell(saved, e.localSize ?? 0, saving: true),
      shouldPause: () => engine._yieldNow || clock.elapsed > engine.uploadTurn,
      file: File(path),
      name: p.posix.basename(e.localRelPath!),
      parentId: await _remoteParent(e.localRelPath!),
      hash: e.localHash,
      baseVersion: replace == null ? null : e.baseVersion,
      replaceNodeId: replace,
      isCancelled: () => _stopped,
    );
    e.nodeId = node['id'] as String;
    _setRemote(e, node); // if the drive had to pick another name, the next sync renames the local file
    _agree(e);
    e.baseHash = e.localHash;
    await _db.saveEntry(e);
  }

  Future<String> _remoteParent(String rel) async {
    final dir = p.posix.dirname(rel);
    return dir == '.' ? 'root' : _remoteFolder(dir);
  }

  /// The drive folder for a local folder, created if the drive does not have it (any more).
  Future<String> _remoteFolder(String rel) async {
    var e = entries.where((x) => x.isFolder && x.localRelPath != null && _key(x.localRelPath!) == _key(rel)).firstOrNull;
    if (e != null && _live(e)) return e.nodeId!;
    final parentId = await _remoteParent(rel);
    final node = await api.createFolder(parentId: parentId, name: p.posix.basename(rel));
    if (e == null) {
      e = SyncEntry(type: 'folder', localRelPath: rel);
      entries.add(e);
    }
    e
      ..nodeId = node['id'] as String
      ..localPresent = true;
    _setRemote(e, node);
    _agree(e);
    await _db.saveEntry(e);
    return e.nodeId!;
  }

  bool _keepsSomething(SyncEntry folder) {
    final prefix = '${_key(folder.localRelPath ?? '')}/';
    return entries.any((x) => x != folder && _live(x) && x.localRelPath != null && _key(x.localRelPath!).startsWith(prefix));
  }

  static const _litter = {'desktop.ini', 'thumbs.db', '.ds_store'};

  Future<bool> _removeEmptyFolder(Directory dir) async {
    if (!await dir.exists()) return true;
    final left = await dir.list(followLinks: false).toList();
    if (left.any((x) => x is! File || !_litter.contains(p.basename(x.path).toLowerCase()))) return false;
    await dir.delete(recursive: true);
    return true;
  }

  Future<void> _conflict(SyncOp op, SyncEntry e) async {
    final path = _localOf(e);
    final got = await _download(e);
    await _requireAsScanned(e, path);
    if (got.hash == e.localHash) {
      // Same content after all; the drive just did not know its hash.
      await got.file.delete();
      await _downloaded(e, path, got.hash);
      return;
    }

    final wanted = op.payload['conflictRelPath'] as String;
    final ext = p.posix.extension(wanted);
    var rel = wanted;
    for (var i = 2; await FileSystemEntity.type(_local(rel)!) != FileSystemEntityType.notFound; i++) {
      rel = '${wanted.substring(0, wanted.length - ext.length)} $i$ext';
    }
    await File(path).rename(_local(rel)!);
    final copy = SyncEntry(
      type: 'file',
      localRelPath: rel,
      localPresent: true,
      localHash: e.localHash,
      localSize: e.localSize,
      localMtimeNs: e.localMtimeNs,
    );
    await _place(got.file, path);
    await _downloaded(e, path, got.hash);
    entries.add(copy);
    await _db.saveEntry(copy);
    engine.state.value = engine.state.value.copyWith(conflicts: [...engine.state.value.conflicts, p.basename(rel)]);
    await _upload(copy);
  }
}
