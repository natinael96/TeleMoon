# Use TeleMoon as the file storage of your app

For apps that collect files from people and use them later, such as a social media planner that posts to Instagram and TikTok. The browser sends files straight to TeleMoon, and your server keeps the API key.

```
browser ──1. "I want to upload"──► your server ──2. start upload (API key)──► TeleMoon
browser ──3. the file, in parts (ticket)────────────────────────────────────► TeleMoon
browser ──4. "done"──────────────► your server ──5. what was stored?────────► TeleMoon
                                   your server saves the file id and the link
```

Copy the file that fits your app. None of them needs anything installed, and TeleMoon's own tests run them.

| Your app | Copy | Read |
|---|---|---|
| Website with a Node server (Hono, Express, Next.js) | [`telemoon-server.ts`](examples/telemoon-server.ts) and [`telemoon-browser.ts`](examples/telemoon-browser.ts) | All of this page |
| Python server, script or AI job | [`telemoon.py`](examples/telemoon.py) | Steps 1, 4 and 7, and [Python](#python) |
| Flutter, Android, iOS or desktop | Port the browser file: the same five requests | [How uploads work](UPLOADS.md#larger-files-an-upload-session) |
| Anything else | Plain HTTP requests | [API reference](API_V1.md) |

**Never put the API key in a website, a phone app or a public repo.** Whoever has it can delete everything in its folder. Let your server start the upload and hand out the ticket.

## 1. Set up

1. In TeleMoon, open **API Keys**, make a key and copy it. It is shown once. Everything the app stores goes into the key's folder, and the key cannot see anything else.
2. Put it in your server's settings: `TELEMOON_URL=https://your-telemoon` and `TELEMOON_KEY=tm_live_...`.
3. On the TeleMoon server, add your web app's address to `CORS_ALLOWED_ORIGINS` (comma separated, no `/` at the end) and restart it. Without this browsers cannot upload.

Make **one key per app**, and another for development. Then each app has its own folder and its own usage, and you can turn one off without breaking the others.

## 2. On your server

Two routes, here with Hono. Check your own permissions in both.

```ts
import { teleMoon } from './telemoon-server';

const files = teleMoon({ url: env.TELEMOON_URL, key: env.TELEMOON_KEY });

app.post('/uploads', async (c) => {
  const { clientId, name, size, mime } = await c.req.json(); // validate this
  await requireClientAccess(c, clientId);
  const upload = await files.startUpload({ name, size, mime, folderPath: `clients/${clientId}` });
  await db.saveUpload({ sessionId: upload.sessionId, clientId }); // so that step 4 can be checked
  return c.json(upload);
});

app.post('/uploads/:sessionId/done', async (c) => {
  const { sessionId } = c.req.param();
  const { clientId } = await db.findUpload(sessionId);
  await requireClientAccess(c, clientId);
  const { status, file, share } = await files.upload(sessionId);
  if (status !== 'completed' || !file || !share) return c.json({ error: 'The upload is not finished' }, 409);
  await db.saveAsset({ clientId, fileId: file.id, link: share.postingUrl });
  return c.json({ link: share.postingUrl });
});
```

- **Name folders after ids, not people.** Names change, and ids say nothing to whoever sees the folder.
- **Save the file id as well as the link.** You need it to delete the file or make a new link.

## 3. In the browser

```ts
import { uploadToTeleMoon } from './telemoon-browser';

const upload = await post('/uploads', { clientId, name: file.name, size: file.size, mime: file.type });
await uploadToTeleMoon(TELEMOON_URL, file, upload, { onProgress: (p) => setProgress(p) });
const { link } = await post(`/uploads/${upload.sessionId}/done`);
```

Dropped connections are retried. To continue after a page reload, keep `upload` and call `uploadToTeleMoon` again with the same file. The ticket lasts 30 minutes after its last use. After that, one `files.upload(sessionId)` on your server makes it valid again, for up to 24 hours after the start.

Browsers only allow this on `https` or `localhost`, so testing on a phone over your local network needs a tunnel.

## 4. Posting to social platforms

Give the platform **`share.postingUrl`**. It is known as soon as the upload is done and never changes:

| File | What it gives |
|---|---|
| Image, or any other file | The file itself |
| MP4 or MOV with H.264 video, up to 1080p and 300 MB | The file itself |
| Any other video (iPhone HEVC, 4K, MKV, over 300 MB) | A copy as H.264 MP4, up to 1080p (vertical stays 1080×1920) and 300 MB |

While a new video is being checked and copied, the link answers `503` with `Retry-After`. **Before you schedule or post, wait until `(await files.file(id)).processing.status` is not `queued`, `probing`, `splitting` or `uploading`.** If it ends as `failed`, `unavailable` or `too_large`, the link gives the original, which the platform may refuse.

What TeleMoon does not change for you:

- Instagram only takes **JPEG** images. Convert PNG and WebP before uploading.
- Telegram's bots only fetch links up to **5 MB** for photos and **20 MB** for videos. For bigger ones, `files.download(id)` on your server and send the file itself.
- Links are public: whoever has one can open the file. They do not expire unless you ask (`shareExpiresInSec`, or `files.share(id, { expiresInSec })`). A link must still work when the platform fetches it.

## 5. Knowing when a video is ready

Ask with `files.file(id)`, or pass `callbackUrl` to `startUpload` and TeleMoon will call it once. It is not repeated if your server is down, so still ask before posting.

```ts
app.post('/hooks/telemoon', async (c) => {
  const body = await c.req.text(); // the raw text, before parsing
  if (!files.isFromTeleMoon(body, c.req.header('X-TeleMoon-Key-Signature'))) return c.body(null, 401);
  const { fileId, status } = JSON.parse(body); // status: "done" or "failed"
  await db.markVideoReady(fileId, status);
  return c.body(null, 204);
});
```

## 6. Deleting

`files.remove(fileId)` deletes the file, its copies and links for good, also from Telegram. Call it when a post or client is deleted. If someone moves a file to the trash in TeleMoon, its links stop working too.

## 7. Usage and what happened to each upload

In TeleMoon, open **API Keys** and press **Usage** next to a key: requests, files, downloads and links opened, today and over 30 days, how much it stores, and every upload with its state. Your app can ask for the same:

```ts
const { today, limits, uploads } = await files.usage();
if (limits.bytesLeftToday < 5e9) warnTheAdmin();
const problems = uploads.filter((u) => u.status === 'failed' || u.processing === 'failed');
```

| `status` | Meaning |
|---|---|
| `active` | Parts are still coming in |
| `finalizing` | All parts are here; TeleMoon is storing the file |
| `completed` | Stored |
| `failed` | Storing failed, see `error`. The same upload can be finished again for 24 hours |
| `aborted`, `expired` | Cancelled, or not finished in time |
| `deleted` | It was stored and has been deleted since |

| `processing` (videos) | Meaning |
|---|---|
| `none` | Not a video |
| `queued`, `probing`, `splitting`, `uploading` | Being prepared |
| `done` | Ready to post |
| `failed`, `unavailable`, `too_large` | The original is safe, but there is no posting copy |

A failed video can be tried again with `POST /api/v1/files/:id/retry-processing`.

## Python

```python
from telemoon import TeleMoon

moon = TeleMoon("https://your-telemoon", os.environ["TELEMOON_KEY"])
stored = moon.upload("video.mp4", folder="cameras/7")    # any size, in parts, with retries
moon.download(stored["file"]["id"], "copy.mp4")
print(moon.usage()["today"])
```

It also works from the command line: `python telemoon.py upload video.mp4 cameras/7`.

## Before real clients

- [ ] Upload one image and one phone video from the real web app, and post both.
- [ ] Know where files live: on Telegram's servers, abroad. Check that this fits your clients' contracts and local law. `ENCRYPTION_KEY` encrypts what is stored there, but files behind a public link can be opened by anyone with the link.
- [ ] Telegram does not promise storage. Keep a second copy of anything you cannot lose, and back up TeleMoon's database: without it the files cannot be put back together.
- [ ] Check the limits with `files.check()`: by default 50 GB a day, 20 open uploads and 120 requests a minute per key.
