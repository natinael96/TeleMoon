# 🌙 TeleMoon

**Get the app:** [latest release](https://github.com/natinael96/TeleMoon/releases/latest) (Windows; Android from the first signed release).

A Google-Drive-style web app whose storage backend is a **private Telegram channel**. Files of any size are split into pieces that fit Telegram (1.5 GB by default), each stored as one channel message; large videos also get playable parts; TeleMoon keeps the folder tree, reassembles parts on download (with HTTP Range support, so video seeking works), and auto-indexes files your friends drop directly into the channel.

Talks **MTProto** (GramJS) — not the Bot HTTP API, which caps transfers at 20/50 MB.

## Setup (10 minutes)

1. **API keys** — sign in at [my.telegram.org](https://my.telegram.org) → *API development tools* → copy `api_id` and `api_hash` into `server/.env` (`cp server/.env.example server/.env`).
2. **Identity** — either run `npm run login` for a **user session** (recommended: lets the app join `t.me/+…` invite links and list your existing channels; premium → up to 4 GB parts), or create a **bot** via [@BotFather](https://t.me/BotFather) and add it as channel admin.
3. **Install & run**
   ```bash
   npm install
   npm run dev:server        # terminal 1
   npm run dev:web           # terminal 2 → http://localhost:5173
   ```
4. **Sign up** — new accounts need `ALLOW_SIGNUP=true` or an `INVITE_CODE` in `server/.env`; otherwise sign-up is closed.
5. **Connect Telegram in the app** — the button opens the bot, which asks you to pick your private channel. No restart needed.

## Production

```bash
npm run build     # builds web/dist — the server serves it itself
npm start         # single service on :8080
```

Deploy on any always-on Node host (VPS, Railway, Fly, a Pi at home). Needs: a **MongoDB** database (`MONGODB_URI` — **back it up**), and free disk of about 3 × `CHUNK_MB` in `TMP_DIR` for each running upload (splitting a large video needs 2.5 × its size). Put a reverse proxy (Caddy/nginx) in front for TLS; allow request bodies of at least 16 MB (`client_max_body_size 20m;`; the API's one-request upload needs 90 MB).

## Bigger parts (4 GB)

Telegram Premium accounts can send 4 GB per message. Run `npm run login`, paste the printed `TG_SESSION` into `.env`, and clear `TG_BOT_TOKEN`. TeleMoon detects Premium at startup. To use it, set `CHUNK_MB=4000` and leave `PART_MAX_BYTES` unset; the default is 1.5 GB for every account. The session must be an admin of the channel.

## Honest limitations

- "Unlimited" is Telegram's current policy, not a contract. Personal-scale use has been fine for years; industrial abuse gets accounts flagged. **Keep a second copy of anything you can't lose** — and losing your MongoDB database loses the map of which messages form which files (the bytes stay in Telegram, but reassembly becomes manual).
- Throughput is Telegram-DC bound: typically 5–20 MB/s per transfer.
- Set `ENCRYPTION_KEY` to encrypt new files before they reach Telegram, and **keep a copy of the key**: without it those files are lost.
- Deleting files moves them to Trash and soft-deletes them; permanent purging via Blob GC or `/api/v1/files/:id` removes Telegram channel messages too.

Architecture, API surface, invariants, and roadmap: see [CLAUDE.md](CLAUDE.md). What changed: [CHANGELOG.md](CHANGELOG.md). Using TeleMoon as the storage of your own app: [docs/CONNECT_AN_APP.md](docs/CONNECT_AN_APP.md). How uploads work: [docs/UPLOADS.md](docs/UPLOADS.md), with the full reference in [docs/API_V1.md](docs/API_V1.md).
