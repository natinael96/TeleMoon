# Cloudflare Dashboard Settings for TeleMoon (`telemoon.ethiodeploy.com`)

TeleMoon is proxied behind Cloudflare. Instagram, TikTok, Telegram Bot API, and browser chunked uploads talk directly to TeleMoon endpoints, so configure the following rules in the **Cloudflare Dashboard** for `ethiodeploy.com`:

---

## 1. Disable Bot Challenges on Public Share Content (`/api/share/*/content*`)

Instagram's Graph API crawler, TikTok's fetchers, and Telegram Bot API cannot solve Turnstile, Managed Challenges, JS Challenges, or Bot Fight Mode. If Cloudflare intercepts `/api/share/.../content`, media publishing will fail.

- **Security → Bots**:
  - Turn **Bot Fight Mode** OFF, or add a **WAF Skip Rule** for the share routes below.
  - Note: on Cloudflare Free plans, Super Bot Fight Mode / Bot Fight Mode may not be skippable per path with WAF rules — if enabled globally and it challenges server fetchers (`facebookexternalhit`, `ByteSpider`, `TelegramBot`), turn **Bot Fight Mode** OFF.
- **Security → WAF → Custom Rules** (create a Skip rule at the top):
  - **Rule name:** `Allow TeleMoon public media share downloads`
  - **Expression:**
    `(http.host eq "telemoon.ethiodeploy.com" and starts_with(http.request.uri.path, "/api/share/"))`
  - **Action:** `Skip` → check **All remaining custom rules**, **Rate limiting rules**, **Managed rules**, and **Security Level / Browser Integrity Check**.
- **Security → Settings → Browser Integrity Check**:
  - Disable for `/api/share/*` (via Configuration Rules / Page Rules) so headless API fetchers without browser headers are never blocked.

---

## 2. Disable Caching on Upload, API, and Admin Routes

Cloudflare must not cache dynamic API responses, upload session state, or `PUT` part uploads.

- **Caching → Cache Rules** (add a Bypass rule):
  - **Rule name:** `Bypass cache for TeleMoon API`
  - **Expression:**
    `(http.host eq "telemoon.ethiodeploy.com" and starts_with(http.request.uri.path, "/api/"))`
  - **Cache eligibility:** `Bypass cache`
- (Note: `/api/share/*/content*` can optionally be `Bypass cache` too so Range requests (`206 Partial Content`) and revoked shares (`404`) always take effect immediately without stale edge cache.)

---

## 3. Request Body Limit & Timeouts

- **Cloudflare Proxy Limit:** Cloudflare Free/Pro plans enforce a **100 MB** maximum HTTP request body size.
  - TeleMoon's `UPLOAD_PART_BYTES` defaults to **16 MB** (capped at 64 MB) and `DIRECT_UPLOAD_MAX_BYTES` defaults to **90 MB** so every upload request stays below Cloudflare's 100 MB ceiling.
- **Proxy Read Timeout (Error 524):** Cloudflare closes connections that go 100 seconds without a response byte.
  - Browser upload clients should pass `Prefer: respond-async` on `POST /api/v1/upload-sessions/:id/complete` for large files and poll `GET /api/v1/upload-sessions/:id` so final chunk transfer to Telegram never triggers a 524 timeout.

---

## 4. SSL / TLS & Headers

- **SSL/TLS → Overview:** `Full (strict)` (or `Full`) so Railway/origin TLS works cleanly and share URLs are always `https://`.
- **Network → HTTP/2 & HTTP/3:** Enabled (default).
- **Network → Maximum Upload Size:** Leave at 100 MB (or higher if on Enterprise); do not lower it below 64 MB.
