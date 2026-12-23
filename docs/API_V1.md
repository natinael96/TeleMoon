# TeleMoon Media & File API v1

Programmatic API designed for server-to-server and browser upload integrations (such as Senay SMM). All v1 endpoints are prefixed with `/api/v1` and strictly scoped to the API key's configured `rootFolderId`.

New here? Start with [How uploads work](UPLOADS.md), which has a complete example.

## Authentication

Send an API key in headers (never in query strings):

- `Authorization: Bearer tm_live_...`
- or `X-API-Key: tm_live_...`

Scopes:
- `upload` — create upload sessions, upload direct files, list files/folders, inspect status, retry failed video jobs, permanently delete files.
- `create_share` — automatically attach public share links on upload, create/replace expiring share links, and cancel/revoke share links.

## Endpoints

### 1. List Folders & Files
`GET /api/v1/files` (alias `GET /api/v1/folders`)
- Query: `folderPath` (optional relative path under key's root folder).
- Returns `{ folderId, folderPath, folders, files }` with active share info per file.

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

### 4. File Status, Share Management & Deletion
- `GET /api/v1/files/:id` — returns `{ file, share, processing }` including:
  - `processing.poster` (`shareId`, `url`, `size`)
  - `processing.postingCopy` (`shareId`, `url`, `filename`, `size`, `width`, `height`) — automatically generated when source > 300 MB, > 1080p, or non-H.264/AAC (or forced via `generatePostingCopy: true`), producing a `<= 300 MB` 1080p H.264/AAC MP4 ready for social platform posting.
  - `processing.parts` — faststart MP4 segments under `PART_MAX_BYTES`.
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
When `callbackUrl` is configured on an upload session or direct upload, TeleMoon sends `POST <callbackUrl>` upon terminal `done` or `failed` video processing status with header `X-TeleMoon-Event: video.processed` (and `X-TeleMoon-Signature: sha256=...` when `WEBHOOK_SECRET` is configured).
