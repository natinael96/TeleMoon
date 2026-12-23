# TeleMoon code review: what can be improved

Reviewed 2026-12-20 at commit `9139a83`. Faults are in [REVIEW-FIXES.md](REVIEW-FIXES.md), and its critical items come before anything here. These points come from reading the code, not from load tests.

Effort is relative: **S** is one small change, **M** is several files, **L** is a project of its own.

## What Senay SMM needs from TeleMoon

An API key can upload files, create links and check one file's status. These are the gaps for running 200+ clients on it.

| Missing                                       | Why Senay SMM needs it                                                                       | Effort |
| --------------------------------------------- | -------------------------------------------------------------------------------------------- | ------ |
| Delete a file with an API key                 | Removing a post's file, or erasing a client's data on request                                | M      |
| Cancel a link with an API key                 | Only a signed-in person can do it today                                                      | S      |
| Create or replace a link for an existing file | Links are only made during upload, and one lost link can't be replaced                       | S      |
| Retry a failed video                          | Today a failed video can't be processed again (M11)                                          | S      |
| Links that expire                             | Draft work shouldn't stay public forever. Posting only needs a link for a short time         | S      |
| List files in a folder                        | Finding files that no post uses, and checking both sides match                               | M      |
| A separate, test-only server and key          | So development never touches real client files                                               | S      |
| A signal when a video is ready                | Saves asking again and again. The key is limited to 120 requests a minute across all clients | M      |
| Written API documentation with examples       | There's none for the v1 routes                                                               | S      |

### Splitting isn't what posting needs

Splitting exists because Telegram limits the size of one message. A 5 GB video becomes parts of about 1.5 GB, and those are still far too big to post:

| Platform                  | Largest video | Where this number comes from            |
| ------------------------- | ------------- | --------------------------------------- |
| Telegram bot, from a link | 20 MB         | Senay SMM's code                        |
| Instagram Reels           | 300 MB        | Senay SMM's code and Instagram's limits |
| TikTok                    | 1 GB          | Senay SMM's own limit                   |

**Add a "posting copy" (M).** After an upload, also make one H.264 MP4 with AAC sound at 1080p, kept under 300 MB, and give Senay SMM that link. This would:

- turn huge camera files into something Instagram and TikTok take
- cover ProRes and other formats that fail today (M10 in the fixes report)
- play on any phone for review and client approval

Converting uses much more processing power than splitting, so measure it on the real server first. Posting videos over 20 MB to Telegram also needs a change in Senay SMM, which must send the file instead of a link.

If you need shorter clips, for example 60-second pieces, that's a different feature: splitting by time. Today it splits only by size.

### How to connect them

1. **Keep the API key on the Senay SMM server.** The browser should only get an upload ticket, which works for one file.
2. **Check access first.** Senay SMM confirms the person can see the client, then asks TeleMoon for an upload session in a folder named by client id, not client name.
3. **Upload from the browser** in 16 MB parts, with a SHA-256 for each. Parts can be resent, so a dropped mobile connection continues where it stopped.
4. **Finish with `Prefer: respond-async`** once H5 is fixed. Check the status with the upload ticket, which doesn't use up the key's limit. If the ticket expires, one status check from the server with the API key renews it.
5. **Save the TeleMoon file id, not just the link,** so links can be replaced later.
6. **Create a link only when it's needed,** for review or posting, and let it expire.

### What to check with the platforms

- **Use the original file for posting.** Splitting only matters for files over Telegram's size limit. A split video isn't one video any more, so it can't be posted as one.
- **Telegram fetches links only up to 20 MB** (5 MB for photos). Larger videos need to be sent as files from the server.
- **Try one real post to each platform.** Instagram and TikTok have their own rules on format, length and size, and neither was tested here.

### What has to change in Senay SMM

- **The asset rule.** It says "Assets are links plus metadata, never uploaded files", and direct uploads are planned for Phase 8. Update the decisions log first.
- **The data rule.** It says personal data stays in Ethiopia. Storing the UAE client's files abroad is fine, so write that exception down.
- **Settings for development.** Add Senay SMM's address to `CORS_ALLOWED_ORIGINS`, including the `http://<LAN IP>:5173` address used for phones, which is refused today. Browsers also turn off their built-in SHA-256 on plain `http` LAN addresses, so phone testing needs `https` or a small hashing library.

### A simpler option to consider

If a later client's files must stay in Ethiopia, storage on the TeleCloud server with an S3-style service would do the same job. It gives expiring links, deletion and resumable uploads ready-made, without depending on a Telegram account. TeleMoon could still hold extra copies. The trade-off is paying for disk space, so estimate how much video each client produces before deciding.

## Reliability

- **Keep a second copy of the originals (L).** One Telegram account is a single point of failure.
- **Build the check-and-repair tool (M).** It's already on the roadmap. It should confirm every stored message still exists and report missing ones before a client notices.
- **Back up the database yourself (S).** Without it, files in Telegram can't be put back together. The code assumes Atlas does this (`server/src/jobs.js:86-92`), so confirm your plan includes backups and practise a restore.
- **Send faster (S).** Files go to Telegram one 512 KB piece at a time. The Telegram library can send several at once (`workers`), so try 4 to 8 and measure.
- **Share one send queue (M).** Telegram limits how fast an account may send. One queue with waiting and retries would replace the separate sending in three files.
- **Save related records together (M).** Creating a file writes to several collections one by one, so a crash midway leaves half a file. Use MongoDB transactions.
- **Stop cleanly (S).** On a deploy, finish or hand over running uploads before exiting.
- **Say when the server isn't healthy (S).** `/health` always answers "ok". Have it check the database, Telegram and free disk space.

## Speed

- **Cache popular files (M).** Every view downloads from Telegram again, even small images. A small disk cache and proper cache headers would help most.
- **Make thumbnails (M).** The grid loads full images of up to 5 MB each (`web/src/Drive.jsx:597`), which is slow and costly on mobile data.
- **Add indexes (S).** `Node` is indexed only by id and parent. Add owner with deleted date, and `file_id` on `Share`.
- **Avoid copying large files on disk (M).** Finishing an upload writes a second copy of each chunk, so a file briefly needs up to 1.5 GB more space.
- **Load folders in pages (S).** A folder with thousands of files is sent in one reply.

## Code quality

- **Add CI (S).** Run the server tests, web build, `npm audit` and Flutter checks on every push. There's none now.
- **Use a test runner (M).** Tests are long scripts that stop at the first failure. `node --test` is built in.
- **Test access between two users (S).** All five test files pass while C1 and C2 are open, because none of them tries this on the older routes.
- **Check inputs with schemas (M).** zod, as in Senay SMM, would have prevented C5.
- **Add TypeScript, or type-checked JSDoc (L).** Start with the v1 API that Senay SMM would use.
- **Remove repeated code (S).** `getUserPeer` exists three times (`routes.js:42`, `v1.js:45`, `worker.js:28`), and part uploading twice in `routes.js`.
- **Split `routes.js` (M).** It has 1,368 lines covering login, files, sync, upload links and downloads.
- **Use one upload system (M).** Move the web and mobile apps to the v1 sessions and delete the older one, including its faults.
- **Tidy the docs (S).** `app.md`, `app2.md`, `agent.md` and `broken.md` overlap and are partly out of date.

## Security, after the critical fixes

- **Encrypt files before they go to Telegram (L).** Use a key for each client, kept outside the database. Links would then be decrypted by the server.
- **Allow API keys to expire and be limited by address (S).** A key currently works until someone revokes it.
- **Keep a record of access (M).** Log who uploaded, shared and deleted each file. Keep keys and file names out of it.
- **Make the repo private (S)**, or keep it public only once the critical items are fixed.

## What already works well

- **API keys:** stored only as hashes, sent only in headers, limited to one folder, and they can be revoked.
- **Upload tickets:** tied to one upload and short-lived. Every part is checked with SHA-256.
- **Duplicate files** are detected per key and owner in the v1 API, using a fingerprint worked out on the server.
- **Downloads** support ranges across chunks, so video seeking works.
- **Splitting** kept every frame and sound packet in 13 of 15 kinds of video, and a 5 GB upload resumed and split correctly.
- **Video processing** runs in its own low-priority process with leases, retries and a disk space check, and never builds shell commands.
- **`LEARNINGS.md`** records real problems and why each decision was made.
