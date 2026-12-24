# What's new

App versions count up by themselves, so a release is named after its first two numbers.

## 1.2 — first official release

**For everyone**

- Share a folder with people as viewer or editor, or any file with a short link, a password and an end date.
- Reset a forgotten password through Telegram. Confirm your Telegram once under your avatar → Security.
- Trash that keeps deleted files for 30 days, and a log of who did what.
- Bring in files that were in your channel before TeleMoon.
- Upload very long videos in small parts that continue after a lost connection or a restart.
- Windows: TeleMoon keeps syncing at the clock, with a small window that shows progress. Right-click works on files and folders.
- The app tells you about new versions and installs them.

**For your own apps**

- API keys can download files, and `GET /api/v1/me` checks a key.
- See what each key did: requests, files, downloads, storage, and the state of every upload.
- One link for posting: `share.postingUrl` gives the version of a video that Instagram and TikTok accept.
- Ready-made client code for TypeScript and Python, and a guide: [Use TeleMoon as the file storage of your app](docs/CONNECT_AN_APP.md).
- Fixed: vertical videos lost quality in the copy made for posting.
- Fixed: a one-request upload with a wrong option was refused but stored anyway, and looking at a missing folder created it.

**For whoever runs the server**

- Files can be encrypted before they reach Telegram (`ENCRYPTION_KEY`). Keep a copy of the key: without it those files are lost.
