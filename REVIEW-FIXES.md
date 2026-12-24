# TeleMoon code review: what should be fixed

Reviewed 2026-12-20 at commit `9139a83`, as the planned file storage for Senay SMM. Ideas that aren't faults, and what Senay SMM needs, are in [REVIEW-IMPROVEMENTS.md](REVIEW-IMPROVEMENTS.md).

> **Don't commit or push this file yet.** This GitHub repo is public and `CLOUDFLARE.md` names the live address. This report describes holes that are still open. Publish it only after C1 to C6 are fixed and deployed.

## Summary

**TeleMoon isn't ready to hold client files.** Uploading in parts, resuming, range downloads and video splitting are well built, and the API key routes check access properly. But the older routes on the same server don't check who owns a file, so the API keys protect nothing.

Do these first:

1. **If the live server runs this code, take it offline or restrict who can reach it.** Anyone can currently read, change and delete files (C1, C2).
2. **Replace the Telegram session**, because the server prints it to its logs (C4).
3. Fix C1 to C6, then the storage and upload problems (H1 to H7), before connecting Senay SMM.
4. Then fix the API and video problems found in the second round of tests (H9, M10 to M14).

### Checks

| Check                                              | Result                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------- |
| Server tests (5 files)                             | Pass                                                                        |
| Web build                                          | Pass, 226 kB (69 kB compressed)                                             |
| Flutter analyze and tests                          | Pass, no issues, 21 tests                                                   |
| `npm audit` (production)                           | High: `body-parser`, `brace-expansion`, `ip-address`. Moderate: `minimatch` |
| CI                                                 | None                                                                        |
| Live server, real Telegram, web and mobile screens | **Not checked**                                                             |

The tests ran on a copy of the code with a temporary local database and a fake Telegram. Nothing touched the live server, your Telegram account or the hosted database. The Flutter checks include your uncommitted changes to `main.dart`.

### API and video splitting

Tested again on the same day with real video files, a temporary database and a fake Telegram. Sending to the real Telegram was **not** tested.

**Splitting works, with two exceptions.**

| Test                                                                                             | Result                                                                                              |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 5 GB video: upload, drop the connection, resume, finish, split                                   | Works. The stored file matched the original, and it became 4 MP4 parts, each under the 1.9 GB limit |
| 15 kinds of video, split into parts                                                              | 13 work: no frame or sound lost, and every part starts and plays on its own                         |
| iPhone-style MOV (HEVC), MKV, WebM, AVI, camera MTS, two sound tracks, cover art, uneven quality | Work                                                                                                |
| ProRes MOV, as exported by editing apps                                                          | **Fails** (M10)                                                                                     |
| Video with almost no keyframes, as some screen recorders make                                    | **Fails** when it needs splitting (M10)                                                             |

**The API's normal path works:** browser uploads from an allowed site, Arabic and Amharic file names, resuming, renewing an expired ticket from the server, downloads across chunks, server-to-server uploads, and finishing the same file three times at once. A wrong whole-file fingerprint is refused and reported. The problems are in what happens when something goes wrong: H4, H5, H9, M11 and M14.

**Reproduced** means a temporary test showed the problem. **By reading** means it was found in the code only.

## Critical

### C1. Any signed-in user can read, change and delete anyone's files

**Reproduced.** `server/src/routes.js:411-495`, `:1019-1151`, `:1254-1256`

- **What happens:** a new account with no files of its own read another user's private file, renamed it, made a public link to it and deleted it. The owner then got a 404.
- **Needs:** the file's id. Ids are random, so they're hard to guess, but they appear in URLs, logs and API replies.
- **Who can do it:** anyone, since sign-up is open. `server/.env` sets an `INVITE_CODE`, but no code reads it.
- **Cause:** these routes look files up by id and never compare the owner. The same gap covers restore, versions, folder downloads, unfinished uploads, and uploading into or replacing someone else's file.
- **Fix:** use one helper that loads a file or folder only if the user owns it, in every route. Bring back the invite code or turn sign-up off.

### C2. Upload links work as a full login

**Reproduced.** `server/src/auth.js:14-23`, `:48-66`, `server/src/routes.js:499-511`, `:608-637`

- **What happens:** opening an upload link with no password returns a ticket, with no account needed. That ticket is accepted as a login. An anonymous visitor used one to read a private file and list the Telegram account's chats.
- **Made worse by:** automatic link codes have 4 digits and guessing isn't limited.
- **Cause:** tickets and logins are signed with the same secret, and `auth` never checks which kind it received.
- **Fix:** give each token a type and audience and check it in `auth` and `requireSessionAuth`. Change `JWT_SECRET` when you deploy this.

### C3. Any user can see the operator's Telegram chats and redirect storage

**Reproduced.** `server/src/routes.js:242-295`, `server/src/telegram.js:229-255`, `:313-341`

- **What happens:** in user-session mode, which `server/.env` is set up for, any account can list the names of the operator's channels and groups. It can then link any of them, including another user's channel. Doing so also changes the server-wide default channel that other users fall back to.
- **Fix:** make listing and linking admin only. Stop `setChannel` changing the server default when a user links their own channel, and remove the fallback to a shared channel.

### C4. The Telegram session is printed to the logs

**By reading.** `server/src/telegram.js:170-173`

- **What happens:** every start prints the full `TG_SESSION`, and the video worker prints it again. Anyone who can read the hosting logs can use that Telegram account, including its private chats.
- **Fix:** delete that line. In Telegram, open Settings → Devices and end the session, then create a new one. Use a separate Telegram account for storage, not a personal one.

### C5. One bad request stops the server

**Reproduced.** `server/src/routes.js:111-228`, `server/src/index.js`

- **What happens:** a sign-up request whose password isn't text crashed the whole process, with no account needed. Railway restarts it at most 3 times (`railway.json`), so a few requests take it down.
- **Cause:** Express 4 doesn't catch errors in async routes, so they end the process. Many other routes have the same gap, so a short database outage could also stop the server.
- **Fix:** check input types, wrap async routes or move to Express 5, and add an error handler.

### C6. Uploaded web pages run as the TeleMoon site

**Headers reproduced, the attack by reading.** `server/src/routes.js:1206-1217`, `server/src/api-db.js:40-47`

- **What happens:** an uploaded HTML file is shown as a page on TeleMoon's own address, with no protective headers. Its script could read the login token from `localStorage` (`web/src/api.js:1-5`), and that token lasts 30 days. Someone only has to open a share link.
- **Fix:** show only known image, video, audio and PDF types inline and force a download for the rest, including SVG. Add `X-Content-Type-Options: nosniff` and a content security policy. Better still, serve files from a separate domain.

## High

### H1. Changing channel can return the wrong client's file

**Reproduced.** `server/src/db.js:57-63`, `server/src/routes.js:1168-1175`

- **What happens:** after an owner linked a different channel, opening an old file returned another client's file with a success status.
- **Cause:** each stored piece keeps its message number but not its channel. Numbers repeat in every channel. `CLAUDE.md` says this gives a 502, which is only true when the number isn't used.
- **Fix:** save the channel with every piece and always read from it. Fill it in for existing files before anyone changes channel. Check the size matches when reading.

### H2. Deleted files are never removed from Telegram

**Reproduced.** `server/src/jobs.js:10-84`

- **What happens:** a file deleted 90 days earlier was still stored after cleanup ran. The app tells people it's permanently deleted and removed from the channel (`web/src/Drive.jsx:53-54`). You couldn't honour a client's request to erase their files.
- **Cause:** every upload writes a version record, versions are never deleted, and cleanup keeps anything a version points to.
- **Don't fix this alone.** Line 75 deletes messages without naming a channel, so it uses the default one. When cleanup was made to run, it deleted message 4 from owner A's channel instead of owner B's. Today's bug hides that one. Fix H1 first, then pass the right channel, then purge versions.
- **Also:** clear matching `ApiKeyBlob` rows, or re-uploading a purged file would produce an empty one.

### H3. Video parts stay public after the video is deleted

**Reproduced.** `server/src/worker.js:211-268`, `server/src/db.js:896-929`, `:1132-1141`

- **What happens:** after revoking a video's link and deleting the video, its link returned 404 but the link to its split copy still worked. Those links also never expire, and are created even when the API key may not create links.
- **Fix:** tie posters and parts to their source file, and delete and revoke them with it.

### H4. One Telegram hiccup throws away the whole upload

**Reproduced.** `server/src/v1.js:357-370`, `:429-442`

- **What happens:** one failed send, such as Telegram's "slow down" reply, marks the upload failed for good. Trying again is refused (409), so a 5 GB video has to be sent from the start. The received parts also stay on the server's disk forever, because cleanup skips failed uploads.
- **Fix:** wait and retry when Telegram asks, keep the chunks already sent, and let a failed upload be finished again. Include `failed` in the cleanup.

### H5. Uploads can get stuck on "finalizing"

**Reproduced** (missing part), **by reading** (restart). `server/src/v1.js:838-843`

- **What happens:** with `Prefer: respond-async`, which `CLOUDFLARE.md` recommends for large files, finishing with a part missing left the upload on "finalizing" with no error. The missing part was then refused. A server restart at this stage does the same. It clears only after 24 hours.
- **Fix:** return the upload to `active` on a 400, as the normal path does. Run finishing as a job with a lease, like video processing, so it resumes after a restart.

### H6. Interrupted downloads are never released

**Reproduced.** `server/src/routes.js:1236-1240`, `:1347-1350`

- **What happens:** five downloads stopped partway, and none of the five Telegram downloads were closed. Seeking in a video does this all the time, so memory and connections build up until the server slows or stops.
- **Cause:** the code waits for `drain`, which never comes once the visitor has gone.
- **Fix:** wait for `drain` or `close`, whichever is first.

### H7. Strangers can fill the disk and the owner's storage

**Limits by reading, guessing reproduced.** `server/src/routes.js:664-782`, `:1019-1085`, `server/src/v1.js:552-635`

- Upload links have no limit on file size, number of files or how much data a part may hold.
- 300 link codes and 30 wrong passwords in a row were all answered with no slowdown.
- API upload sessions don't check free disk space. The daily limit counts only finished uploads, so 10 sessions of 20 GB can start together.
- **Fix:** limit part size, upload size and totals per link. Use longer codes, limit attempts by IP, and reserve quota and disk space when an upload starts.

### H8. Files are stored outside Ethiopia, unencrypted, in one Telegram account

**By reading.**

- **Where files may be stored:** decided on 2026-12-20. The current client is in the UAE, and storing their files abroad is fine. Senay SMM's own rule still says personal data stays in Ethiopia, so decide again before using TeleMoon for a client there.
- **Files aren't encrypted**, so anyone in the Telegram channel can open them. `CLAUDE.md` says to add encryption "before storing anything sensitive".
- **Risk of losing everything:** all files depend on one Telegram account and on Telegram allowing this use. The README itself warns that heavy use gets accounts flagged and says to keep a second copy.
- **Fix:** keep a second copy of the originals, and use a separate channel for each client.

### H9. Ten abandoned uploads block everyone for a day

**Reproduced.** `server/src/api-db.js:273-279`, `server/src/v1.js:575-578`

- **What happens:** after 10 uploads were started and not finished, the next one was refused (429). One API key serves the whole agency, so ten closed tabs or lost connections stop all uploads until they expire after 24 hours.
- **Fix:** count only uploads that received a part in the last 30 minutes, and raise the limit. Senay SMM should also cancel an upload when the person does.

## Medium

### M1. Running the tests writes to the hosted database

**By reading.** `server/test/*.test.js`, `server/src/config.js:6-7`

The tests use whatever database is in `server/.env`, which is a MongoDB Atlas address. They create and delete users, files and settings there. Make them refuse to run unless the database name ends in `_test`, and start a temporary one automatically.

### M2. The server starts with a known secret if none is set

**By reading.** `server/src/config.js:45`

Without `JWT_SECRET`, logins are signed with `dev-secret-change-me`, which is in this public repo, so anyone could sign in as anyone. Stop the server at startup if it's missing, short or still the example value.

### M3. Replacing a file destroys the old version

**Reproduced.** `server/src/db.js:794-797`

Version history lists the old version, but its pieces are gone, so it can't be opened. The messages stay in Telegram with nothing pointing to them. Keep pieces by `blob_id` and stop deleting them on replace.

### M4. The file fingerprint sent by the uploader is trusted

**Reproduced.** `server/src/routes.js:969-996`, `:1103-1126`, `server/src/db.js:784-792`

A file uploaded with a false SHA-256 was marked as verified. Uploading the real file later returned the false one. Upload links accept fingerprints too, so a stranger could plant a file in the owner's storage. Work out the fingerprint on the server, as the v1 API does.

### M5. Uploads at the same time create duplicate folders

**Reproduced.** `server/src/api-db.js:91-124`

Five uploads to a new client folder created five folders with the same name. Senay SMM would do this whenever someone adds several files at once. Add a unique index on parent, owner and name, and retry when it clashes.

### M6. The web app can't upload files over 100 MB through Cloudflare

**By reading.** `web/src/api.js:127-157`, `server/src/config.js:39`

The web app sends pieces of up to 1.5 GB, and `CLOUDFLARE.md` says Cloudflare refuses anything over 100 MB. Move the web and mobile apps to the v1 upload sessions, which use 16 MB parts.

### M7. The mobile and desktop sync can duplicate, flatten or delete files

**By reading.** `app/lib/sync/planner.dart`, `app/lib/sync/sync_engine.dart`

- **Edits become new files:** the planner sends `replaceNodeId` but the engine reads `nodeId` (`sync_engine.dart:449`).
- **Downloads aren't checked:** the planner sends `expectedHash` but the engine reads `hash` or `remoteHash` (`:473`, `:554`).
- **Folders are lost:** paths are just the file name, and everything uploads to the top folder (`:314`, `:347`, `:427`, `:446`). Files with the same name in different folders clash.
- **Local files can be lost:** deleting a folder on the server deletes the whole local folder, including files not yet uploaded (`:490-492`).

Turn sync off until these are fixed. Use typed operations instead of text keys so mismatches don't compile.

### M8. Files posted straight to the channel may be added twice

**By reading.** `server/src/worker.js:310-315`, `server/src/telegram.js:175-189`

The server and the video worker both connect to Telegram and both listen for new posts. Nothing checks whether a message was already added. Let only the server listen, and make channel plus message number unique.

### M9. Any user can make the server request other addresses

**By reading.** `server/src/routes.js:73-81`, `server/src/keepalive.js`

Any account can set the keep-alive address, trigger it, and see the status and timing, which can be used to probe internal services. Make it admin only.

### M10. ProRes videos and videos with few keyframes can't be processed

**Reproduced.** `server/src/ffmpeg.js:198-311`, `server/src/worker.js:288-303`

- **ProRes fails at any size**, even when no split is needed. The worker downloads the whole file three times before giving up.
- **Videos with few keyframes fail** when they're over the limit, because a video can only be cut at a keyframe without converting it.
- In both cases the original is still stored and can be downloaded, but there are no parts and no poster.
- **Cause:** the video is copied, never converted.
- **Fix:** when copying fails, convert to H.264 with AAC sound. Save the poster before splitting, and don't retry errors that will always happen.

### M11. A full disk fails a video for good

**Reproduced.** `server/src/worker.js:146-164`

The worker needs free space of 2.5 times the video: 12.5 GB for 5 GB, and 50 GB for the 20 GB maximum. If it's short for a moment, the job is marked failed, never tried again, and there's no API route to retry it. Put it back in the queue with a delay, and add a retry route. Check the real server's space at `/api/admin/host-check`.

### M12. Every video is stored twice, and repeats are split again

**Reproduced.** `server/src/v1.js:198-228`, `server/src/worker.js:190-268`

A 16 MB MP4 that needed no splitting was uploaded to Telegram a second time. Uploading the same video again was recognised as a duplicate, but it was still split and sent again. Skip videos that are already small, playable MP4s, and reuse the parts of a duplicate.

### M13. A video that crashes the worker is retried forever

**Reproduced** (job claiming only). `server/src/api-db.js:327-352`

The limit of 3 attempts applies only when the worker reports an error. If the worker itself is killed, by running out of memory or by a deploy, the job is claimed again with no limit: 5 times in the test, and it still said "probing" with no error. Check the number of attempts when claiming.

### M14. Status checks use up the upload limit

**Reproduced.** `server/src/config.js:77`

The key allows 120 requests a minute, shared by the whole agency. After 120 status checks, starting an upload was refused. Checks made with the upload ticket don't count, but the ticket ends 30 minutes after it's last used. Give status checks their own limit, and send a signal when a video is ready.

## Low

By reading unless marked.

| #   | Problem                                                                                                                                       | Where                            | Fix                                             |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------- |
| L1  | Abandoned uploads from the web app and upload links are never cleaned up, in the database or in Telegram                                      | `jobs.js`                        | Include `Upload` in the cleanup                 |
| L2  | **Reproduced:** a video job that stops after sending a poster and 2 parts leaves all 3 behind in Telegram, and a retry sends new copies       | `worker.js:211-303`              | Save progress for each part                     |
| L3  | Logins last 30 days, can't be cancelled, and there's no password change                                                                       | `auth.js:7-11`                   | Shorter logins that can be revoked              |
| L4  | Login says whether a handle exists                                                                                                            | `routes.js:117-125`              | One message for both cases                      |
| L5  | Login tokens are put in file addresses, so they end up in logs and history                                                                    | `web/src/api.js:79-81`           | Short-lived links for each file                 |
| L6  | Without `PUBLIC_URL`, share links use whatever host the request claims                                                                        | `v1.js:28-36`                    | Require it in production                        |
| L7  | Used-up event tickets are never deleted                                                                                                       | `db.js:150-154`                  | Add an expiry index                             |
| L8  | README and `CLAUDE.md` still describe SQLite, shared storage and backing up `data/`                                                           | docs                             | Update for MongoDB                              |
| L9  | The Android app uses the id `com.example.app` and signs releases with the debug key                                                           | `android/app/build.gradle.kts`   | Set both before any release                     |
| L10 | High-severity advisories in `body-parser`, `brace-expansion` and `ip-address`                                                                 | `package-lock.json`              | Run `npm audit fix`, then the tests             |
| L11 | **Reproduced:** portrait phone videos are described to Telegram as landscape, so they may look stretched there. The files and poster are fine | `ffmpeg.js`, `worker.js:241-245` | Swap width and height when the video is rotated |
| L12 | **Reproduced:** if a file is missing in Telegram, its link drops the connection instead of showing an error                                   | `routes.js:1245-1250`            | Reply 502 when nothing has been sent yet        |
| L13 | **Reproduced:** a part that's too big also drops the connection, so the browser can't show why                                                | `v1.js:749-753`                  | Reply 413 before closing                        |
| L14 | **Reproduced:** video errors sent through the API contain raw ffmpeg text and server folder names                                             | `worker.js:296`                  | Send a short message and log the details        |
| L15 | **Reproduced:** HEVC video from MKV files gets a label (`hev1`) that Apple players usually refuse                                             | `ffmpeg.js:198`                  | Add `-tag:v hvc1` for HEVC                      |

## Suggested order

1. **Now:** restrict the live server, replace the Telegram session, change `JWT_SECRET`.
2. **Access:** C1, C2, C3, C5, C6, M2. Add a test for each with two users. Do M1 first, so the tests are safe to run.
3. **Storage:** H1, then H2, H3 and M3. The order matters, because of the hidden deletion bug in H2.
4. **Uploads:** H4, H5, H6, H7, H9, M4, M5, M14.
5. **Video:** M10, M11, M12, M13, L2, L11, and the posting copy described in the improvements report.
6. **Then connect Senay SMM**, starting with one real upload and one real post to each platform.
7. **The apps:** M6 and M7.
