import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, "../.env") });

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

const partMaxBytes = Math.max(
  10 * MB,
  Math.min(num(process.env.PART_MAX_BYTES, 1900 * MB), 3900 * MB)
);

const rawStorageChunkBytes = Math.min(num(process.env.CHUNK_MB, 1536), 1900) * MB;

export const cfg = {
  port: num(process.env.PORT, 8080),
  dataDir,
  tmpDir,
  jwtSecret: process.env.JWT_SECRET || "dev-secret-change-me",
  mongoUri: process.env.MONGODB_URI || "",
  publicUrl: (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, ""),

  // Telegram
  apiId: num(process.env.TG_API_ID, 0),
  apiHash: process.env.TG_API_HASH || "",
  botToken: process.env.TG_BOT_TOKEN || "",
  session: process.env.TG_SESSION || "", // optional: reuse a saved session (or a premium user session)
  channel: process.env.TG_CHANNEL_ID || "", // "-100xxxxxxxxxx" or "@username"

  // Storage chunking. Telegram hard cap: 2 GB/message via bot MTProto, 4 GB via premium user session.
  chunkBytes: Math.min(rawStorageChunkBytes, partMaxBytes),

  // API upload limits & parts
  maxUploadBytes: Math.max(MB, num(process.env.MAX_UPLOAD_BYTES, 20 * GB)),
  uploadPartBytes: Math.max(
    MB,
    Math.min(num(process.env.UPLOAD_PART_BYTES, 16 * MB), 64 * MB)
  ),
  partMaxBytes,
  directUploadMaxBytes: Math.max(
    MB,
    Math.min(num(process.env.DIRECT_UPLOAD_MAX_BYTES, 90 * MB), 100 * MB)
  ),
  videoProcessMaxBytes: Math.max(
    MB,
    num(process.env.VIDEO_PROCESS_MAX_BYTES, 20 * GB)
  ),

  // API keys & rate limits
  corsAllowedOrigins,
  apiKeyRateLimitRpm: Math.max(1, num(process.env.API_KEY_RATE_LIMIT_RPM, 120)),
  apiKeyMaxConcurrentSessions: Math.max(
    1,
    num(process.env.API_KEY_MAX_CONCURRENT_SESSIONS, 10)
  ),
  apiKeyMaxBytesPerDay: Math.max(
    MB,
    num(process.env.API_KEY_MAX_BYTES_PER_DAY, 50 * GB)
  ),
  adminHandles,

  // Video processing worker
  ffmpegPath: (process.env.FFMPEG_PATH || "ffmpeg").trim(),
  ffprobePath: (process.env.FFPROBE_PATH || "ffprobe").trim(),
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
