import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
if (process.env.NODE_ENV !== "test") {
  dotenv.config({ quiet: true });
  dotenv.config({ quiet: true, path: path.resolve(__dirname, "../.env") });
}

const WEAK_SECRETS = new Set([
  "dev-secret-change-me",
  "change-me",
  "changeme",
  "secret",
  "your-secret",
]);

function readJwtSecret() {
  const s = String(process.env.JWT_SECRET || "").trim();
  if (!s || s.length < 32 || WEAK_SECRETS.has(s.toLowerCase())) {
    throw new Error(
      "JWT_SECRET must be set to a random string of at least 32 characters (not the example placeholder)"
    );
  }
  return s;
}

/** One or more keys, comma separated: the first encrypts, the others only open what they once encrypted. */
function readEncryptionKeys() {
  const keys = String(process.env.ENCRYPTION_KEY || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (keys.some((k) => k.length < 32 || new Set(k).size < 10)) {
    throw new Error("ENCRYPTION_KEY must be a long random string (at least 32 characters). Make one with: openssl rand -hex 32");
  }
  return keys;
}

const num = (v, d) => {
  if (v === undefined || v === "") return d;
  const parsed = Number(v);
  return Number.isFinite(parsed) ? parsed : d;
};

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

const dataDir = process.env.DATA_DIR || "./data";
const tmpDir = process.env.TMP_DIR || path.join(dataDir, "tmp");

const corsAllowedOrigins = String(
  process.env.CORS_ALLOWED_ORIGINS || process.env.SMM_WEB_ORIGINS || ""
)
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter((s) => s && s !== "*");

const adminHandles = String(process.env.ADMIN_HANDLES || "")
  .split(",")
  .map((s) => s.trim().replace(/^@/, "").toLowerCase())
  .filter(Boolean);

/**
 * Telegram's per-message ceiling depends on the account the server is signed in with:
 * 4000 pieces of 512 KB for bots and normal accounts (2 GB), 8000 for Premium (4 GB). Encryption adds nothing.
 * See upload_max_fileparts_* in https://core.telegram.org/api/config
 */
export const NORMAL_MESSAGE_BYTES = 4000 * 512 * KB;
export const PREMIUM_MESSAGE_BYTES = 8000 * 512 * KB;
/** What we put in one message unless CHUNK_MB says otherwise, whatever the account allows. */
export const DEFAULT_MESSAGE_BYTES = 1536 * MB;

function messageLimits(premium) {
  const ceiling = premium ? PREMIUM_MESSAGE_BYTES : NORMAL_MESSAGE_BYTES;
  const wanted = num(process.env.CHUNK_MB, DEFAULT_MESSAGE_BYTES / MB) * MB;
  const partMax = num(process.env.PART_MAX_BYTES, Math.max(wanted, DEFAULT_MESSAGE_BYTES));
  const partMaxBytes = Math.max(10 * MB, Math.min(partMax, ceiling));
  return { chunkBytes: Math.max(MB, Math.min(wanted, partMaxBytes)), partMaxBytes };
}

const initialLimits = messageLimits(false); // until Telegram tells us what the account is

export const cfg = {
  port: num(process.env.PORT, 8080),
  dataDir,
  tmpDir,
  jwtSecret: readJwtSecret(),
  encryptionKeys: readEncryptionKeys(), // empty = files are stored in Telegram as they are
  mongoUri: process.env.MONGODB_URI || "",
  publicUrl: (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, ""),

  // Telegram
  apiId: num(process.env.TG_API_ID, 0),
  apiHash: process.env.TG_API_HASH || "",
  botToken: process.env.TG_BOT_TOKEN || "",
  session: process.env.TG_SESSION || "", // optional: reuse a saved session (or a premium user session)
  channel: process.env.TG_CHANNEL_ID || "", // "-100xxxxxxxxxx" or "@username"

  // Pieces of one file sent to Telegram at the same time. One at a time waits a full round trip per 512 KB.
  tgUploadWorkers: Math.max(1, Math.min(num(process.env.TG_UPLOAD_WORKERS, 8), 16)),

  // Most pieces of one download asked for side by side (512 KB each).
  tgDownloadWorkers: Math.max(1, Math.min(num(process.env.TG_DOWNLOAD_WORKERS, 4), 8)),

  // Storage chunking. Both limits are recalculated by applyAccountTier() after sign-in.
  premium: false,
  chunkBytes: initialLimits.chunkBytes,

  // API upload limits & parts
  maxUploadBytes: Math.max(MB, num(process.env.MAX_UPLOAD_BYTES, 20 * GB)),
  uploadPartBytes: Math.max(
    MB,
    Math.min(num(process.env.UPLOAD_PART_BYTES, 16 * MB), 64 * MB)
  ),
  partMaxBytes: initialLimits.partMaxBytes,
  directUploadMaxBytes: Math.max(
    MB,
    Math.min(num(process.env.DIRECT_UPLOAD_MAX_BYTES, 90 * MB), 100 * MB)
  ),
  videoProcessMaxBytes: Math.max(
    MB,
    num(process.env.VIDEO_PROCESS_MAX_BYTES, 20 * GB)
  ),

  // Auth & signup gating
  inviteCode: String(process.env.INVITE_CODE || "").trim(),
  allowSignup: process.env.ALLOW_SIGNUP === "true",

  // API keys & rate limits
  corsAllowedOrigins,
  apiKeyRateLimitRpm: Math.max(1, num(process.env.API_KEY_RATE_LIMIT_RPM, 120)),
  apiKeyMaxConcurrentSessions: Math.max(
    1,
    num(process.env.API_KEY_MAX_CONCURRENT_SESSIONS, 20)
  ),
  apiKeyMaxBytesPerDay: Math.max(
    MB,
    num(process.env.API_KEY_MAX_BYTES_PER_DAY, 50 * GB)
  ),
  dropMaxFilesPerLink: Math.max(1, num(process.env.DROP_MAX_FILES_PER_LINK, 100)),
  dropMaxBytes: Math.max(MB, num(process.env.DROP_MAX_BYTES, 20 * GB)),
  adminHandles,

  // Whose address a request counts for. Railway writes X-Real-IP itself; elsewhere, how many proxies stand in front.
  trustRealIp: Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID),
  trustProxyHops: Math.max(0, Math.floor(num(process.env.TRUST_PROXY_HOPS, process.env.NODE_ENV === "production" ? 1 : 0))),

  // Video processing worker
  ffmpegPath: (process.env.FFMPEG_PATH || "ffmpeg").trim(),
  ffprobePath: (process.env.FFPROBE_PATH || "ffprobe").trim(),
  postingCopyMaxBytes: Math.max(10 * MB, num(process.env.POSTING_COPY_MAX_BYTES, 300 * MB)),
  webhookSecret: String(process.env.WEBHOOK_SECRET || "").trim(),
  workerConcurrency: Math.max(1, Math.min(num(process.env.WORKER_CONCURRENCY, 1), 4)),
  disableWorkerSpawn: process.env.DISABLE_WORKER_SPAWN === "1" || process.env.DISABLE_WORKER_SPAWN === "true",

  // Keep-alive / Auto-ping (prevents cloud container idle sleep on Railway/Render)
  pingUrl:
    process.env.PING_URL ||
    process.env.APP_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    (process.env.RAILWAY_STATIC_URL ? `https://${process.env.RAILWAY_STATIC_URL}` : "") ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "") ||
    "",
  pingIntervalMin: num(process.env.PING_INTERVAL_MIN, 10),
  pingEnabled: process.env.PING_ENABLED !== "false",
};

/** Set message-size limits from the signed-in Telegram account. Bots are never Premium. */
export function applyAccountTier({ premium = false } = {}) {
  const limits = messageLimits(premium);
  Object.assign(cfg, limits, { premium });
  if (num(process.env.CHUNK_MB, 0) * MB > limits.chunkBytes) {
    console.warn(`[config] CHUNK_MB is above what this Telegram account allows; using ${limits.chunkBytes / MB} MB`);
  }
  if (num(process.env.PART_MAX_BYTES, 0) > limits.partMaxBytes) {
    console.warn(`[config] PART_MAX_BYTES is above what this Telegram account allows; using ${limits.partMaxBytes / MB} MB`);
  }
  return limits;
}
