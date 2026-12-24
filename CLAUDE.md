# TeleMoon — living doc

Drive-style web app over a private Telegram channel. Source of truth for architecture and decisions; update on every meaningful change.

## System map

```
Browser (React/Vite, web/) ── JSON /api ──► Express (server/src)
                                              ├─ Mongoose / MongoDB  MONGODB_URI        (virtual FS + chunk map)
                                              └─ GramJS MTProto ─► private channel  (blob store, 1 part = 1 message)
```

- `server/src/config.js` env → cfg. `db.js` schema + FS helpers + settings KV. `telegram.js` MTProto connect, channel linking (setChannel/connectByLink/listDialogs), sendDocument, streamRange, deleteMessages, channel indexer. `routes.js` all endpoints. `index.js` wiring + serves `web/dist` when built.
- `server/src/uploads.js` web/drop/Flutter upload pipeline (small parts → chunk files → Telegram in the background). `v1.js` API-key uploads. `video-jobs.js` queues playable-segment jobs, `worker.js` (own process) runs them with `ffmpeg.js`.
- `web/src/api.js` fetch wrapper. `upload.js` resumable uploader (part retry, pause, resume, cancel). `VideoSegments.jsx` playable parts in the preview. `Drive.jsx` browser UI (card grid). `Connect.jsx` storage linking (paste link / pick dialog). `Auth.jsx` @handle entry. `icons.jsx` incl. MoonProgress (signature: uploads render as a waxing moon).
- `app/lib/` Flutter app (desktop + mobile). `api_service.dart` session + API. `chunked_upload.dart` resumable part uploader, used by all three upload paths. `upload_queue.dart` drive uploads. `sync/`: `sync_engine.dart` (one `_SyncRun` per sync), `planner.dart` (pure decisions), `scanner.dart`, `sync_db.dart`, `sync_setup.dart` (folder choice, Android storage permission). `widgets/drive_actions.dart` uploads box, file sheet, playable parts. `updater.dart` + `widgets/update_banner.dart` updates from GitHub releases. `widgets/connect_telegram.dart` bot linking. `widgets/track_folder.dart` the "Track a folder" button (device folder picker).
- `app/lib/tray.dart` + `app/windows/runner/tray.cpp` the icon at the Windows clock, its menu and small window (`widgets/tray_popup.dart`, own engine, entry `trayPopupMain`, no plugins). `widgets/node_menu.dart` right-click menu; web: `ContextMenu.jsx` + `actionsFor` in `Drive.jsx`.
- `server/src/access.js` who may do what (owner / editor / viewer), people and "Shared with me". `crypt.js` encryption of Telegram messages. `password-reset.js` reset through the bot. `channel-import.js` finds files that were in the channel before TeleMoon. `activity.js` who did what.
- `web/src/ShareModal.jsx` people + links. `AccountModal.jsx` security, activity, old files. `ForgotPassword.jsx`. App: `widgets/shared_and_trash.dart`, `widgets/forgot_password.dart`.
- `server/test/app-server.js` the real API with an in-memory Telegram; `npm run test:app` runs all app tests against it.
- `docs/CONNECT_AN_APP.md` for apps that store their files here (Senay SMM), with `docs/examples/telemoon-server.ts` and `telemoon-browser.ts` and `telemoon.py` to copy. The API tests run all three, so keep them free of dependencies and of TypeScript that Node cannot strip.
- `CHANGELOG.md` what each release brings, for people.
- `docs/UPLOADS.md` how uploads work, web and API, with a runnable example. `docs/API_V1.md` API reference.
- `design-principle.md` (repo root) is the design source of truth — check every UI change against it.

## Invariants — do not break

1. **Chunks are immutable.** A file = ordered `chunks(file_id, idx, msg_id, size)`. Edits = new upload. Never rewrite a Telegram message.
2. **Caption protocol**: every TeleMoon-authored part message starts `tm1;f=<name>;p=<i>/<n>`. The indexer skips `tm1;`-prefixed posts; foreign document posts get indexed into `/Telegram Inbox` as single-chunk files. Changing the prefix breaks self/foreign discrimination.
3. **MTProto alignment**: `iterDownload` offset must be 4096-aligned, `requestSize` 4096-multiple ≤1 MB. `streamRange` over-fetches to the boundary and trims — keep that logic if touching downloads.
4. **`node.size` = Σ chunk sizes.** `complete` endpoint enforces; Range math depends on it.
5. **One message ≤ 2 GB (bot/normal account) / 4 GB (Premium).** `applyAccountTier()` sets `cfg.chunkBytes` and `cfg.partMaxBytes` (1900/3900 MB ceilings) from the signed-in account; env values can only lower them. Read them from `cfg` at call time, never copy them at import.
6. **DB is the only map** from names to message ids. Back up MongoDB (`MONGODB_URI` / Atlas snapshots or `mongodump`).
7. **Chunks store their own `channel_id`.** Switching channels updates `User.channel_id` while older chunks still stream from the channel ID recorded on each `Chunk`.
8. **Part ≠ chunk.** Clients slice by the `chunkSize` in the upload response, which is the small part size (`UPLOAD_PART_BYTES`). `Upload.chunk_size` is the Telegram message size and must stay a multiple of `Upload.part_size`.
9. **Web and drop videos get no public links.** The worker only creates shares for jobs with an `api_key_id`.
10. **App sync notes belong to one account and one folder** (`scope_account`, `scope_root` in the sync DB). When either changes, or the folder is missing, forget the notes; never read absent files as deletes. The same goes for each linked folder (tracked in place, outside the sync folder): missing, unreadable or without Android's permission means "skip it", and deleting its drive folder only ends the tracking. Names the scanner ignores must not be mirrored, for the same reason.

11. **Only Telegram decides whose channel it is.** `/tg/connect` (paste any id) stays admin-only. Everyone else connects through the bot (`telegram-link.js`): one-time code, then the server checks with Telegram that both the person and the bot may post and delete there.
12. **App updates come only from `app-v*` releases of this repo**, checked against GitHub's sha256, and every Android version must be signed with the same key.

13. **Every route on a node checks access first**: `requireAccess` / `requireChange` / `requireMoveTarget` (`access.js`), or `requireOwnedNode` for owner-only things. Then pass the returned `ownerId` to the db functions, never `req.user.id`. What guests add belongs to the folder's owner. Guests never see names above the shared folder and never get dedup by a declared hash.
14. **Only `sendDocument` / `sendStreamableVideo` write files to Telegram and only `streamRange` reads them.** Encryption lives there. Which message is encrypted comes from `message_keys`, never from the message itself, or anyone who can post in a channel could have files decrypted.
15. **Password reset trusts `User.tg_uid` only** (confirmed by Telegram), never `telegram_id` (typed in). `/auth/forgot` answers the same for unknown handles.
16. **One Telegram message, one blob.** Index channel posts through `indexPost`; a second blob for the same message would make the cleanup job delete it.

## API surface (all under /api, Bearer JWT; `?t=` accepted for content URLs)

```
GET  /status                                   public health + channel + mode + chunkBytes
POST /auth/enter {handle,password}             one door: known @handle signs in, new one is claimed
POST /tg/link → {url,appUrl}                   start "Connect Telegram"; GET /tg/link = {state,error,channel}
GET  /public-status                            bot name, `signup`: open | invite | closed
GET  /tg/dialogs                               channels/supergroups of the account (user session only)
POST /tg/connect {link}                        t.me/+HASH | @name | -100… → join/resolve, persist in settings
GET  /nodes/:id/children                       {folder,breadcrumb,children}; id 'root'
POST /folders {parentId,name}
PATCH /nodes/:id {name?|parentId?}             rename/move; cycle-checked
DELETE /nodes/:id                              to the trash for 30 days
GET  /search?q=                                own drive only
GET  /shared · DELETE /shared/:id              shared with me; leave
GET  /nodes/:id/sharing                        {people,links}; PUT /nodes/:id/people {handle,role} · DELETE …/people/:handle
POST /nodes/:id/share {password?,expiresInSec?,code?} (short address /s/<code>; guessable codes need a password)   link to a file, or a folder as zip · DELETE /shares/:id
GET  /trash · POST /nodes/:id/restore · DELETE /trash/:id (for good, also in Telegram)
GET  /api-keys/:id/usage                      what a key did (`getKeyUsage`); with the key itself: /v1/usage
GET  /activity?before=                         log of the own drive, 180 days
GET|POST|DELETE /tg/import                     state / start / stop looking for old files in the channel
POST /auth/forgot {handle} → {url,secret} · POST /auth/reset {secret,code,password}
POST /tg/link {purpose:"reset",password}       confirm the Telegram account that may reset the password
POST /uploads {name,size,mime,parentId} → {id,chunkSize,totalParts}   (chunkSize = part size)
PUT  /uploads/:id/parts/:idx   raw body → chunk file on disk; full chunks go to Telegram in the background
GET  /uploads/:id              status, missing parts, throttle; restarts unfinished work after a server restart
POST /uploads/:id/complete → file node (or 202 with Prefer: respond-async)
DELETE /uploads/:id                            abort, purge sent parts
GET  /files/:id/content[?dl=1]                 streams; full Range support across chunk boundaries; HEAD ok
GET|POST /files/:id/segments                   playable MP4 parts of a large video; POST starts or retries splitting
```

## Env

`TG_API_ID` `TG_API_HASH` `TG_BOT_TOKEN` (bot mode) | `TG_SESSION` (user mode via `npm run login`, premium → 4 GB; required for invite-link joins + dialog list) · `TG_CHANNEL_ID` (optional seed; the UI-linked channel in `settings` wins) · `PORT` `DATA_DIR` `JWT_SECRET` `CHUNK_MB` (default 1536, or 3900 on Premium) `PART_MAX_BYTES` `UPLOAD_PART_BYTES` (16 MB) · `ENCRYPTION_KEY` (optional; `new,old` to change it; losing it loses the files).

## Ops runbook

- **Boot without TG env** → API runs, storage endpoints 503, `/status.error` says why. UI lands on the Connect screen with an explainer.
- **No channel linked** → Connect screen: paste invite link/@name/-100 id, or pick a dialog (user mode). Bot-mode fallback: post in channel, copy `[setup] channel id` from logs, paste it into the box.
- **Session churn**: bot re-auths each boot; to pin, copy the logged `TG_SESSION=` into env.
- **FLOOD_WAIT**: GramJS auto-sleeps on short waits. Symptom of hammering: transfers stall. Files go one at a time; lower `TG_UPLOAD_WORKERS` (8 pieces of a file in parallel) if it keeps happening.
- **Message deleted in Telegram by hand** → download 502 for that chunk. No repair tool yet (roadmap).
- Chunk files land in `TMP_DIR/uploads/<id>`, removed after send; idle uploads are purged after 24 h. Expect 2–3 × `CHUNK_MB` per running upload (one more with encryption, for the copy being sent), plus 2.5 × the source while a video is split.

## Design tokens (web)

Ink `#0E1220` / panel `#171C30` / line `#262D4A` / text `#E9ECFA` / muted `#9099BE` / **moon `#F0D9A8`** / sky `#8FB4FF`. Type: Space Grotesk (UI), JetBrains Mono (data). Signature: MoonProgress waxing-moon upload indicator; keep everything else quiet.

## Decisions log

- 2026-07-19 MTProto over Bot HTTP API (20/50 MB caps kill the concept). GramJS chosen (Node stack consistency).
- 2026-07-19 Chunk default 1536 MB (user's 1.5 GB instinct; hard cap 2 GB bot). Client slices via Blob.slice; server buffers one part on disk, never in RAM.
- 2026-07-19 One shared workspace for all accounts (friends-circle model). Per-user drives = roadmap.
- 2026-07-19 Hard delete incl. Telegram messages; no trash. Judged acceptable for v0 with confirm dialog.
- 2026-07-19 Indexer ingests only `document` media (photos sent as photos lack filenames; "send as File" to index).
- 2026-07-19 No-signup auth: single `/auth/enter` with Telegram-style `@handle` + password; unknown handle = claimed on the spot. Email/name dropped; old DBs migrate handle = email local part.
- 2026-07-19 Channel linking moved into the app (paste t.me/+ link or pick from dialogs), persisted in `settings` table. Requires user session for joins/dialogs; bot mode connects by @name/-100 id only. Channels/supergroups only (`className === "Channel"`).
- 2026-07-19 Drive UI switched from table rows to card grid ("simple boxes"); `design-principle.md` added as the design contract for all pages.
- 2026-12-23 Web, drop and Flutter uploads send 16 MB parts instead of whole 1.5 GB chunks (Node cuts requests off at 5 minutes). Chunks are sent while the upload runs, so disk use stays bounded.
- 2026-12-23 Message size follows the Telegram account (Premium detected at sign-in).
- 2026-12-23 Web videos over one message keep the original and also get playable segments; no posting copy, no public links.
- 2026-12-23 API sessions: `updated_at` is a heartbeat while `finalizing` (stale after 5 min → `failed`, retryable); one finalize run per session; segment/poster links expire with the original's API link (`syncDerivedShares`).
- 2026-12-23 Unique blob index `(user_id, sha256, size)` for verified blobs now actually builds (it mixed `sparse` with a partial filter). Refused indexes are logged as `[db] index on …`; check duplicates with `node server/scripts/check-duplicate-blobs.js` (read-only).
- 2026-12-23 App sync rewritten after live tests showed it could empty the drive (changed or missing sync folder, untrack + free space, ignored names). It now follows renames and moves both ways, keeps going past a bad file, and never deletes a local folder that still holds unsynced work. Syncing by itself is opt-in ("Keep in sync"), because it copies everything tracked to the device.
- 2026-12-23 "Track a folder" opens the device's folder picker and links that folder in place to a top-level drive folder (`linked_folders` in the sync DB). Linked folders sync by themselves while the app is open, without pulling in the rest of the drive. Android needs "All files access" (`MANAGE_EXTERNAL_STORAGE`) for this, which Google Play only allows after review. Not on iOS/macOS: the sandbox forgets picked folders.
- 2026-12-23 A refused session leads back to login, and changing server drops the session.
- 2026-12-23 Sign-up is its own labelled button on web and app (`/auth/signup`, `/auth/login`); people did not understand the single door. `/auth/enter` stays for older apps.
- 2026-12-23 "Connect Telegram": the bot shows a channel button (`KeyboardButtonRequestPeer`) and Telegram makes the bot admin of the picked channel. `t.me/<bot>?startchannel` is the fallback for clients without that button.
- 2026-12-23 `release-app.yml` publishes version 1.2.<run> (1.1 until 2026-12-24) for every push to main that touches `app/`. The app looks at the newest release at start, every 3 h and on resume. Windows swaps its own files and restarts; Android opens the system installer. Android needs the signing secrets (see app/README.md).
- 2026-12-23 Faster uploads: 8 pieces in parallel to Telegram (GramJS sends one per round trip by default), 1–4 parts in parallel from clients depending on how quick parts are, request timeout 30 min. The app skips the whole-file hash above 1 GB. Status has `savedBytes` (includes the message being sent).
- 2026-12-24 At start, `pinLegacyChunks` writes the default channel onto old chunks of people without their own channel, so connecting one later cannot orphan them. Items with `owner_id: null` (very old, shared by everyone) are no longer listed; `check-duplicate-blobs.js` counts them.
- 2026-12-24 Sharing with people: viewer or editor on a folder, viewer on a file (`grants`). The old "zip link" carried the owner's own token; folder links are now real share links.
- 2026-12-24 Encryption happens on the server (AES-256-CTR, a key per message from `ENCRYPTION_KEY`), so previews, seeking, segments, sharing and password reset keep working. It protects against whoever can see the channel, not against whoever runs the server. File names are hidden in Telegram too. Files stored before the key was set stay as they are, also when the same content is uploaded again (dedup).
- 2026-12-24 Password reset through the bot, no email, no two-step login (owner's choice). People who connected before this confirm their Telegram once under their avatar → Security.
- 2026-12-24 Old channel files are found by asking for messages by number, 100 at a time with a pause, because bots may not read history. No Telegram export needed.
- 2026-12-24 No switching to another bot when one is blocked: Telegram's bot terms (5.2) forbid cloud-storage bots and getting around limits or bans. Clients should know this risk; another storage backend is the real answer.
- 2026-12-24 Sync: small files go first, and a long upload steps aside every 2 minutes (`uploadTurn`) so new files are not stuck behind it. Pausing, tracking another folder or closing the app keeps the parts already sent (`UploadPaused`, `keepWhenCancelled`); only pressing X on an upload throws them away.
- 2026-12-24 On Windows, closing the window leaves TeleMoon running at the clock when signed in; Quit is in that icon's menu. A second start brings the first window back (mutex), because two would sync the same folder. "Start with Windows" is off by default.
- 2026-12-24 Removed "Track for sync" from the website: it only saved a note in the browser. A website cannot sync folders; the app does.

- 2026-12-24 API keys: new scope `read` (included in `create_share`, which could already get at the content through a link). `share.postingUrl` (`/api/share/:id/posting/…`) is one fixed address that turns into the posting copy once it exists, because apps save a single link right after the upload. Webhooks are also signed with the hash of the API key, since only the operator knows `WEBHOOK_SECRET`.
- 2026-12-24 API usage is counted in memory and written every 10 s (`countKeyUse`); a restart may lose the last few. One-request uploads also leave a finished `UploadSession`, so usage lists every upload.
- 2026-12-24 Posting copies keep vertical videos at 1080×1920; they used to be shrunk to 608×1080.
- 2026-12-24 Android application id is `com.ethiodeploy.telemoon` (was `com.example.app`, never released). It can never change after the first Android release.
- 2026-12-24 Staying on Mongoose 8 for now. The open alerts for its MongoDB driver need control of our DNS, or features we do not use (`timeoutMS`, OIDC). A `mongodb://` address avoids the first one; Mongoose 9 fixes all.

## Roadmap

1. A second storage backend (S3/R2) and nightly database backups.
2. App: links, activity and rename/move/delete (web only today); search in shared folders.
3. Thumbnails (Telegram already stores doc thumbs — fetch small size).
4. Repair/scan tool: verify all chunk msgs exist; re-index full channel history (`client.iterMessages`).
5. Per-user root folders + quotas; trash with delayed purge.
6. ~~Resumable uploads across page reloads~~ done 2026-12-23 (`web/src/upload.js`).
7. PWA + background upload via service worker.
