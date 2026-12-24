# How uploads work

There are two ways in. Both end with the same thing: one file in TeleMoon, stored as one or more Telegram messages.

| | Web app, drop links, Flutter app | API (`/api/v1`) |
|---|---|---|
| Sign-in | Session token or drop ticket | API key (`tm_live_...`) |
| Sent as | Small parts, 16 MB by default | Small parts, or one request up to 90 MB |
| Sent to Telegram | While the upload is still running | After `/complete` |
| Playable MP4 segments | Videos larger than one Telegram message | Every video |
| Links to segments | Private to the owner | Public share links, if the key has `create_share` |

## Three sizes to keep apart

| Name | Default | Setting | Meaning |
|---|---|---|---|
| **Part** | 16 MB | `UPLOAD_PART_BYTES` (max 64 MB) | What a client sends in one request |
| **Chunk** | 1536 MB (3900 MB on Premium) | `CHUNK_MB` | How much of the original one Telegram message holds |
| **Segment** | up to 1900 MB (3900 MB on Premium) | `PART_MAX_BYTES` | One playable MP4 cut from a large video |

Telegram allows 2 GB per message for bots and normal accounts, and 4 GB for Premium. TeleMoon checks the account **the server** is signed in with at startup and never goes above its limit, whatever the settings say. The accounts of your users do not matter. A bot is never Premium.

If `CHUNK_MB` or `PART_MAX_BYTES` is set, that value is used up to the limit. To get the full 4 GB on Premium, remove both or set `CHUNK_MB=3900` and `PART_MAX_BYTES=4089446400`.

## Large videos

A chunk is a raw slice of the file. TeleMoon joins the chunks when you stream or download, but a single chunk does not play in Telegram. (With `ENCRYPTION_KEY` set nothing plays inside Telegram, segments included; they play in TeleMoon and through links.) So a large video is also cut into segments:

1. The original is stored in chunks, unchanged.
2. A background worker downloads it, cuts it with ffmpeg at keyframes, and stores each piece as a normal Telegram video. It only re-encodes when the video cannot be copied into MP4.
3. In the web app, open the video to see its parts. Older large videos have a **Split video** button.

This stores large videos about twice. The worker needs ffmpeg and free disk of 2.5 times the video's size.

---

## Uploading with the API

Connecting a whole app? [Use TeleMoon as the file storage of your app](CONNECT_AN_APP.md) has client code to copy.

Create a key in the web app under **API Keys**, and send it as `Authorization: Bearer tm_live_...`. Keep it on your server. A browser only needs the `ticket` from step 1.

### Small files (up to 90 MB): one request

Server to server only. Requests with an `Origin` header are refused.

```bash
curl -X POST https://your-host/api/v1/upload \
  -H "Authorization: Bearer $TELEMOON_KEY" \
  -H "X-File-Name: photo.jpg" \
  -H "X-Folder-Path: Clients/Acme" \
  -H "Content-Type: image/jpeg" \
  --data-binary @photo.jpg
```

### Getting a file back

```bash
curl -H "Authorization: Bearer $TELEMOON_KEY" -o photo.jpg https://your-host/api/v1/files/FILE_ID/content
```

The key needs `read`. To let others open the file, use `share.url`; to post it, use `share.postingUrl`.

### Larger files: an upload session

```
POST   /api/v1/upload-sessions                  create       -> sessionId, ticket, partSize, totalParts
PUT    /api/v1/upload-sessions/:id/parts/:idx   send a part  (any order, repeatable)
POST   /api/v1/upload-sessions/:id/complete     finish
GET    /api/v1/upload-sessions/:id              progress and result
DELETE /api/v1/upload-sessions/:id              cancel
```

**1. Create.** Only `name` and `size` are required.

```json
{
  "name": "launch.mp4",
  "size": 5368709120,
  "mime": "video/mp4",
  "folderPath": "Clients/Acme",
  "hash": "<sha256 of the whole file>",
  "callbackUrl": "https://example.com/hooks/telemoon",
  "shareExpiresInSec": 86400,
  "generatePostingCopy": true
}
```

**2. Send the parts.** Part `idx` is the bytes from `idx * partSize`, and every part except the last is exactly `partSize` long. Two headers are required:

- `X-Upload-Ticket`: the ticket from step 1. It lasts 30 minutes and is extended by every part and status request.
- `X-Part-SHA256`: the part's SHA-256 in hex.

If a part fails, send that part again. To resume after a crash, `GET` the session and skip everything in `receivedParts`. A session lasts 24 hours.

**3. Finish.** For anything large, send `Prefer: respond-async`. You get `202` straight away and TeleMoon stores the file in the background. Without that header the request stays open until Telegram has everything, and a proxy may cut it off. If parts are missing you get `400` with a `missing` list instead; send those and finish again.

**4. Wait for the result.** `GET` the session until `status` is `completed` or `failed`. A `failed` session can be finished again with another `/complete`; chunks already in Telegram are not sent twice. If the server restarts while finishing, the session turns `failed` within about 5 minutes.

**5. Videos.** `processing.status` goes `queued` → `probing` → `splitting` → `uploading` → `done`. The playable files are in `processing.parts`, in order. It can also end as `failed`, `unavailable` (no ffmpeg) or `too_large`; the original is stored either way. Use `callbackUrl` to be told instead of asking.

### Complete example (Node 20+)

Run it as `TELEMOON_URL=https://your-host TELEMOON_KEY=tm_live_... node upload.mjs video.mp4`.

```js
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const base = `${process.env.TELEMOON_URL}/api/v1/upload-sessions`;
const path = process.argv[2];

async function call(method, url, headers, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { method, headers, body }).catch((e) => ({ ok: false, status: 0, error: e }));
    if (res.ok) return res.json();
    const message = res.error?.message ?? (await res.text());
    const worthRetrying = res.status === 0 || res.status === 429 || res.status >= 500;
    if (!worthRetrying || attempt >= 5) throw new Error(`${method} ${url}: ${res.status} ${message}`);
    await sleep(1000 * 2 ** attempt);
  }
}

const file = await open(path);
const { size } = await file.stat();

const session = await call(
  "POST",
  base,
  { Authorization: `Bearer ${process.env.TELEMOON_KEY}`, "Content-Type": "application/json" },
  JSON.stringify({ name: basename(path), size })
);
const url = `${base}/${session.sessionId}`;
const ticket = { "X-Upload-Ticket": session.ticket };

for (let idx = 0; idx < session.totalParts; idx++) {
  const start = idx * session.partSize;
  const part = Buffer.alloc(Math.min(session.partSize, size - start));
  await file.read(part, 0, part.length, start);
  await call("PUT", `${url}/parts/${idx}`, {
    ...ticket,
    "Content-Type": "application/octet-stream",
    "X-Part-SHA256": createHash("sha256").update(part).digest("hex"),
  }, part);
  console.log(`part ${idx + 1}/${session.totalParts}`);
}
await file.close();

await call("POST", `${url}/complete`, { ...ticket, Prefer: "respond-async" });

const waiting = new Set(["queued", "probing", "splitting", "uploading"]);
for (;;) {
  const s = await call("GET", url, ticket);
  if (s.status === "failed") throw new Error(s.error);
  if (s.status === "completed" && !waiting.has(s.processing?.status)) {
    console.log("file:", s.file.id, s.share?.url ?? "(no share link)");
    for (const p of s.processing?.parts ?? []) console.log(`segment ${p.idx + 1}:`, p.url);
    break;
  }
  await sleep(3000);
}
```

### Errors

| Status | Meaning | What to do |
|---|---|---|
| 400 | Bad input, missing parts, or no Telegram channel linked | Fix the request |
| 401 / 403 | Key or ticket is wrong, expired, or lacks the scope | Check the key |
| 409 | The session no longer accepts this step, or a part was already stored with different content | `GET` the session to see its status |
| 413 | File or part is over the limit | Use a session, or slice by `partSize` |
| 422 | SHA-256 does not match | Send that part again |
| 429 | Rate limit, daily quota, or too many open sessions | Wait, then retry |
| 503 / 507 | Telegram is offline / the server is low on disk | Retry later |

### Known limits

- The API keeps the whole file on the server's disk until it is stored, so it needs free space for the file plus one chunk.
- Links to segments, the poster and the posting copy expire together with the original's link. If the original has several API links, the longest-lasting one counts. Creating a new link updates them. Revoking a link to the original revokes them for good.

---

## The web upload endpoints

For anyone working on the web or Flutter app. Drop links use the same steps under `/api/drop/:code/uploads` with `X-Drop-Ticket`; each part and status reply contains a renewed `ticket`.

```
POST   /api/uploads {name,size,mime,parentId}  -> { id, chunkSize, totalParts } or { dedup: true, node }
PUT    /api/uploads/:id/parts/:idx             -> { size, partHash, throttle }
GET    /api/uploads/:id                        -> { status, missing, storedBytes, savedBytes, throttle, error, node }
POST   /api/uploads/:id/complete               -> the file, or 202 with Prefer: respond-async
DELETE /api/uploads/:id                        cancel, and delete what was sent
GET    /api/files/:id/segments                 -> { eligible, status, segments }
POST   /api/files/:id/segments                 start or retry splitting
```

- `chunkSize` here is the **part** size clients slice by. The name is kept so installed apps keep working.
- Each part is written to its place in a chunk file on disk. When a chunk is full it goes to Telegram in the background and the file is deleted.
- `throttle: true` means two full chunks are waiting for Telegram. Pause and poll until it is `false`. This keeps disk use to about two or three chunks per upload.
- `/complete` answers `400` with `code: "MISSING_PARTS"` and a `missing` list if anything needs sending again.
- Uploads survive a page reload: adding the same file to the same folder continues it. Unfinished uploads are removed after 24 idle hours.
