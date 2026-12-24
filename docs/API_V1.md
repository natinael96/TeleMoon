# TeleMoon Media & File API v1

Programmatic API designed for server-to-server and browser upload integrations. All v1 endpoints are prefixed with `/api/v1` and only see the folder chosen for the API key.

New here? Start with [Use TeleMoon as the file storage of your app](CONNECT_AN_APP.md), which has client code to copy, or [How uploads work](UPLOADS.md).

## Authentication

Send an API key in headers (never in query strings):

- `Authorization: Bearer tm_live_...`
- or `X-API-Key: tm_live_...`

Scopes:
- `upload` — create upload sessions, upload direct files, list files/folders, inspect status, retry failed video jobs, permanently delete files.
- `read` — download files with the key. Included in `create_share`.
- `create_share` — automatically attach public share links on upload, create/replace expiring share links, and cancel/revoke share links.

A key without `create_share` keeps every upload private: no links are made.

## The `share` object

`{ id, url, postingUrl, expiresAt }`

- `url` — the original file.
- `postingUrl` — the file to hand to social platforms. For a video, the posting copy (H.264 MP4) once there is one, otherwise the original. It never changes. While the video is being processed it answers `503` with `code: "NOT_READY"` and `Retry-After`. For other files it is the same as `url`.

## Endpoints

### 0. Check a key
`GET /api/v1/me` (any scope)
- Returns `{ key: { name, scopes, rootFolderPath }, storage: { online, channelConnected }, limits: { maxUploadBytes, directUploadMaxBytes, partSize, requestsPerMinute, openSessions, bytesPerDay, bytesLeftToday } }`.

### 0b. Usage
`GET /api/v1/usage` (any scope)
- Query: `days` (1–90, default 30), `limit` (uploads per page, 1–100, default 20), `before` (from `nextBefore`, for older uploads).
- Returns `{ days, today, total, byDay, storedBytes, limits: { bytesPerDay, bytesLeftToday }, uploads, nextBefore }`.
- `today`, `total` and each `byDay` entry have `requests`, `errors` (requests answered with 4xx or 5xx), `files`, `uploadedBytes`, `downloads` (with the key) and `linkOpens` (links this key made). Days are in UTC.
- `uploads`: `{ sessionId, fileId, name, size, status, processing, error, createdAt, updatedAt }`, newest first. The states are explained in [CONNECT_AN_APP.md](CONNECT_AN_APP.md#7-usage-and-what-happened-to-each-upload).
- Counted from 24 December 2026. Requests made with an upload ticket (parts, progress) are not counted, and up to 10 seconds of counts can be lost when the server restarts.

### 1. List Folders & Files
`GET /api/v1/files` (alias `GET /api/v1/folders`)
- Query: `folderPath` (optional relative path under key's root folder).
- Returns `{ folderId, folderPath, folders, files }` with active share info per file. A folder that does not exist gives empty lists and `folderId: null`.

### 2. Resumable Upload Session (up to `MAX_UPLOAD_BYTES`)
1. `POST /api/v1/upload-sessions`
   - Body: `{ name, size, mime?, folderPath?, hash?, callbackUrl?, shareExpiresInSec?, generatePostingCopy? }`
   - Returns `201 { sessionId, ticket, partSize, totalParts, expiresAt, ticketExpiresAt }`.
   - `callbackUrl` must be a public HTTP(S) URL (private/localhost addresses rejected with `400`).
2. `PUT /api/v1/upload-sessions/:id/parts/:idx`
   - Headers: `X-Upload-Ticket: tkt_...`, `X-Part-SHA256: <hex>`
   - Body: raw binary slice.
3. `GET /api/v1/upload-sessions/:id`
   - Inspect received parts, upload state, share URL, and video processing progress (exempt from upload write rate limit).
4. `POST /api/v1/upload-sessions/:id/complete`
   - Headers: `X-Upload-Ticket: tkt_...`, optional `Prefer: respond-async`.
   - Returns `400` with `code: "MISSING_PARTS"` and `missing: [idx]` when parts still need sending, also with `respond-async`.
   - Resumable from `active` or `failed` without re-uploading already sent Telegram chunks.
5. `DELETE /api/v1/upload-sessions/:id`
   - Aborts session and deletes any uploaded temporary parts and Telegram chunks.

### 3. Direct Upload (≤ 90 MB)
`POST /api/v1/upload`
- Server-to-server only (requests carrying an `Origin` header are rejected with `403`).
- Headers: `X-File-Name`, optional `X-Folder-Path`, `X-File-SHA256`, `X-Share-Expires-In`, `X-Callback-Url`, `X-Generate-Posting-Copy` (`1`/`0`).
- Percent-encode `X-File-Name` and `X-Folder-Path` (`encodeURIComponent`): headers cannot carry other alphabets.
- Every option is checked first. A `400` means nothing was stored.

### 4. File Status, Share Management & Deletion
- `GET /api/v1/files/:id` — returns `{ file, share, processing }` including:
  - `processing.poster` (`shareId`, `url`, `size`)
  - `processing.postingCopy` (`shareId`, `url`, `filename`, `size`, `width`, `height`) — automatically generated when source > 300 MB, > 1080p, non-H.264/AAC or not MP4/MOV (or forced via `generatePostingCopy: true`), producing a `<= 300 MB` 1080p H.264/AAC MP4 (vertical videos up to 1080×1920) ready for social platform posting.
  - `processing.parts` — faststart MP4 segments under `PART_MAX_BYTES`.
- `GET /api/v1/files/:id/content` (requires `read`) — the file itself, with `Range` support. Needs no public link.
- `POST /api/v1/files/:id/share` (requires `create_share`)
  - Body: `{ replaceExisting?: boolean, expiresInSec?: number | null }`
  - Creates a new share link (optionally expiring after `expiresInSec`, revoking prior links if `replaceExisting: true`). Links to derived poster/parts/postingCopy take over the new expiry.
- `DELETE /api/v1/shares/:id` (requires `create_share`)
  - Revokes the share link (and cascades to derived processed poster/part/postingCopy shares when revoking the source share).
- `POST /api/v1/files/:id/retry-processing`
  - Resets a `failed` or `unavailable` video job back to `queued` with `attempts: 0`.
- `DELETE /api/v1/files/:id`
  - Permanently deletes the file, derived processed assets, active shares, version history, blobs, and Telegram messages.

## Webhooks
When `callbackUrl` is configured on an upload session or direct upload, TeleMoon sends `POST <callbackUrl>` upon terminal `done` or `failed` video processing status with header `X-TeleMoon-Event: video.processed`. The body has `event`, `fileId` and `status`; ask `GET /api/v1/files/:id` for the links. It is sent once and not repeated.

Check the sender with `X-TeleMoon-Key-Signature: sha256=<hex>`: the HMAC-SHA256 of the raw body, where the secret is the SHA-256 of your API key in hex. (`X-TeleMoon-Signature` is the same with the server's `WEBHOOK_SECRET`, if one is set.)

## Good to know

- Uploading a name that already exists in the folder keeps both; the new one gets a number. Use the `id` in the answer, not the name.
- Repeating a one-request upload after a lost answer can store the file twice in the list (its content is stored once). Sessions do not have this problem.
- A file moved to the trash in TeleMoon answers `404`, and so do its links.
