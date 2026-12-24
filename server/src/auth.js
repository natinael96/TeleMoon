import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { cfg } from "./config.js";
import { User, UploadSession } from "./db.js";
import { countKeyUse, findApiKeyByRawKey, sha256Hex, touchApiKeyLastUsed } from "./api-db.js";

export function sign(user) {
  return jwt.sign(
    { type: "session", id: user.id, handle: user.handle, tv: user.token_version ?? 1 },
    cfg.jwtSecret,
    {
      audience: "telemoon:session",
      issuer: "telemoon",
      expiresIn: "7d",
    }
  );
}

export function signMediaToken(user) {
  return jwt.sign(
    { type: "media", id: user.id, handle: user.handle, tv: user.token_version ?? 1 },
    cfg.jwtSecret,
    {
      audience: "telemoon:media",
      issuer: "telemoon",
      expiresIn: "15m",
    }
  );
}

export function verifySessionToken(raw) {
  if (!raw || typeof raw !== "string") return null;
  const decoded = jwt.verify(raw, cfg.jwtSecret, {
    audience: "telemoon:session",
    issuer: "telemoon",
  });
  if (!decoded || decoded.type !== "session" || typeof decoded.id !== "string") {
    throw new Error("Invalid session token");
  }
  return decoded;
}

export function verifyMediaOrSessionToken(raw) {
  if (!raw || typeof raw !== "string") return null;
  const decoded = jwt.verify(raw, cfg.jwtSecret, {
    audience: ["telemoon:media", "telemoon:session"],
    issuer: "telemoon",
  });
  if (
    !decoded ||
    (decoded.type !== "media" && decoded.type !== "session") ||
    typeof decoded.id !== "string"
  ) {
    throw new Error("Invalid token");
  }
  return decoded;
}

async function validateTokenVersion(decoded) {
  const userDoc = await User.findOne(
    { id: decoded.id },
    { id: 1, token_version: 1 }
  ).lean();
  if (!userDoc) return false;
  if ((userDoc.token_version ?? 1) !== (decoded.tv ?? 1)) return false;
  return true;
}

const bearerOf = (req) => req.headers.authorization?.replace(/^Bearer\s+/i, "").trim() || "";

/** The signed-in person behind a session token, or null. Also null once they signed out everywhere. */
export async function sessionFrom(raw) {
  try {
    const decoded = verifySessionToken(raw);
    return decoded && (await validateTokenVersion(decoded)) ? decoded : null;
  } catch {
    return null;
  }
}

/** Header only: an address ends up in logs and browser history, so it never carries a session. */
export async function auth(req, res, next) {
  const raw = bearerOf(req);
  try {
    const decoded = verifySessionToken(raw);
    if (!decoded || !(await validateTokenVersion(decoded))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: "unauthorized" });
  }
}

/** For file streaming: a session in the header, or a short-lived media token there or in ?t=. */
export async function authMedia(req, res, next) {
  const inHeader = bearerOf(req);
  try {
    const decoded = verifyMediaOrSessionToken(inHeader || req.query.t);
    if (!decoded || (!inHeader && decoded.type !== "media") || !(await validateTokenVersion(decoded))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: "unauthorized" });
  }
}

export function extractBearerOrApiKeyHeader(req) {
  const authHdr = req.headers.authorization;
  if (typeof authHdr === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authHdr.trim());
    if (match) return match[1].trim();
  }
  const xKey = req.headers["x-api-key"];
  if (typeof xKey === "string" && xKey.trim()) {
    return xKey.trim();
  }
  return "";
}

export function isAdminUser(userDoc) {
  if (!userDoc) return false;
  if (userDoc.is_admin === true) return true;
  const handle = String(userDoc.handle || "").replace(/^@/, "").toLowerCase();
  return Boolean(handle && cfg.adminHandles.includes(handle));
}

/**
 * Signed-in TeleMoon session only. Explicitly forbids API keys (403) and tickets.
 */
export async function requireSessionAuth(req, res, next) {
  if (req.headers["x-api-key"]) {
    return res.status(403).json({ error: "API keys cannot access session-only endpoints" });
  }
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "").trim() || "";
  if (bearer.startsWith("tm_") || bearer.startsWith("tkt_")) {
    return res.status(403).json({ error: "API keys and upload tickets cannot access this endpoint" });
  }
  const raw = bearer;
  if (!raw) {
    return res.status(401).json({ error: "unauthorized" });
  }
  try {
    const decoded = verifySessionToken(raw);
    if (!decoded || !(await validateTokenVersion(decoded))) {
      return res.status(401).json({ error: "unauthorized" });
    }
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: "unauthorized" });
  }
}

/** Signed-in TeleMoon admin session only (never an API key or public). */
export function requireAdmin(req, res, next) {
  requireSessionAuth(req, res, async () => {
    try {
      const userDoc = await User.findOne(
        { id: req.user.id },
        { id: 1, handle: 1, is_admin: 1, channel_id: 1 }
      ).lean();
      if (!userDoc) {
        return res.status(401).json({ error: "unauthorized" });
      }
      if (!isAdminUser(userDoc)) {
        return res.status(403).json({ error: "Admin session required" });
      }
      req.adminUser = userDoc;
      next();
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
}

// Per-key and per-IP sliding window rate limiters (timestamps in ms)
const keyRateBuckets = new Map();
const ipRateBuckets = new Map();

function checkKeyRateLimit(keyId, bucket = "upload") {
  const nowMs = Date.now();
  const windowStart = nowMs - 60_000;
  const mapKey = `${bucket}:${keyId}`;
  const maxRpm = bucket === "read" ? cfg.apiKeyRateLimitRpm * 5 : cfg.apiKeyRateLimitRpm;
  let hits = keyRateBuckets.get(mapKey);
  if (!hits) {
    hits = [];
    keyRateBuckets.set(mapKey, hits);
  }
  while (hits.length > 0 && hits[0] <= windowStart) {
    hits.shift();
  }
  if (hits.length >= maxRpm) {
    const retryAfterSec = Math.max(1, Math.ceil((hits[0] + 60_000 - nowMs) / 1000));
    return { allowed: false, retryAfterSec };
  }
  hits.push(nowMs);
  return { allowed: true };
}

/** The caller's address. Only what our own proxy wrote counts; the rest of X-Forwarded-For anyone can make up. */
export function clientIp(req) {
  const real = req.headers["x-real-ip"];
  if (cfg.trustRealIp && typeof real === "string" && real.trim()) return real.trim();
  const chain = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  const hop = cfg.trustProxyHops > 0 && chain[chain.length - Math.min(cfg.trustProxyHops, chain.length)];
  return hop || req.socket?.remoteAddress || "unknown";
}

// Forget callers that went quiet, or the maps would grow for as long as the server runs.
setInterval(() => {
  const t = Date.now();
  for (const [k, hits] of keyRateBuckets) if (!hits.length || hits.at(-1) < t - 60_000) keyRateBuckets.delete(k);
  for (const [k, hits] of ipRateBuckets) if (!hits.length || hits.at(-1) < t - 60 * 60_000) ipRateBuckets.delete(k);
}, 5 * 60_000).unref();

/** `by` counts per something other than the address. */
export function rateLimitByIp({ name = "global", max = 60, windowMs = 60_000, by = null } = {}) {
  return (req, res, next) => {
    const bucketKey = `${name}:${by ? by(req) : clientIp(req)}`;
    const nowMs = Date.now();
    const cutoff = nowMs - windowMs;
    let hits = ipRateBuckets.get(bucketKey);
    if (!hits) {
      hits = [];
      ipRateBuckets.set(bucketKey, hits);
    }
    while (hits.length > 0 && hits[0] <= cutoff) {
      hits.shift();
    }
    if (hits.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((hits[0] + windowMs - nowMs) / 1000));
      res.set("Retry-After", String(retryAfterSec));
      return res.status(429).json({ error: "Too many requests, please try again later" });
    }
    hits.push(nowMs);
    next();
  };
}

export function resetRateLimitsForTests() {
  keyRateBuckets.clear();
  ipRateBuckets.clear();
}

/**
 * Header-only API key auth (`Authorization: Bearer tm_...` or `X-API-Key: tm_...`).
 * Never reads from query strings. Never logs the full key.
 */
export function authApiKey(requiredScope = null, { rateLimitBucket = "upload", skipRateLimit = false } = {}) {
  return async (req, res, next) => {
    if (
      req.query?.api_key ||
      req.query?.apiKey ||
      req.query?.key ||
      (typeof req.query?.t === "string" && req.query.t.startsWith("tm_"))
    ) {
      return res.status(401).json({ error: "API keys must be sent in headers, not query strings" });
    }

    const rawKey = extractBearerOrApiKeyHeader(req);
    if (!rawKey) {
      return res.status(401).json({ error: "Missing API key" });
    }

    try {
      const apiKey = await findApiKeyByRawKey(rawKey);
      if (!apiKey || apiKey.revoked_at) {
        return res.status(401).json({ error: "Invalid or revoked API key" });
      }

      countKeyUse(apiKey.id, "requests");
      res.on("finish", () => { if (res.statusCode >= 400) countKeyUse(apiKey.id, "errors_count"); });

      const scopes = apiKey.scopes || [];
      // A key that can make public links can already get at the content, so it may read too.
      const allowed = !requiredScope || scopes.includes(requiredScope) ||
        (requiredScope === "read" && scopes.includes("create_share"));
      if (!allowed) {
        return res.status(403).json({ error: `API key missing required scope: ${requiredScope}` });
      }

      if (!skipRateLimit) {
        const rl = checkKeyRateLimit(apiKey.id, rateLimitBucket);
        if (!rl.allowed) {
          res.set("Retry-After", String(rl.retryAfterSec));
          return res.status(429).json({ error: "API key rate limit exceeded" });
        }
      }

      const owner = await User.findOne(
        { id: apiKey.user_id },
        { id: 1, handle: 1, channel_id: 1 }
      ).lean();
      if (!owner) {
        return res.status(401).json({ error: "API key owner no longer exists" });
      }

      if (!apiKey.last_used_at || Date.now() - apiKey.last_used_at > 15_000) {
        touchApiKeyLastUsed(apiKey.id);
      }

      req.apiKey = apiKey;
      req.apiUser = owner;
      next();
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  };
}

export function extractUploadTicketHeader(req) {
  const xTicket = req.headers["x-upload-ticket"];
  if (typeof xTicket === "string" && xTicket.trim()) {
    return xTicket.trim();
  }
  const authHdr = req.headers.authorization;
  if (typeof authHdr === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authHdr.trim());
    if (match && !match[1].trim().startsWith("tm_")) {
      return match[1].trim();
    }
  }
  return "";
}

/**
 * Header-only upload ticket auth for /api/v1/upload-sessions/:id/*.
 * - Missing ticket -> 401
 * - Ticket bound to a different session -> 403
 * - Expired ticket or expired session -> 401
 */
export async function authUploadTicket(req, res, next) {
  const rawTicket = extractUploadTicketHeader(req);
  if (!rawTicket) {
    return res.status(401).json({ error: "Missing upload ticket" });
  }

  try {
    const session = await UploadSession.findOne({ id: req.params.id }).lean();
    if (!session) {
      return res.status(404).json({ error: "Upload session not found" });
    }

    const presentedHash = sha256Hex(rawTicket);
    const a = Buffer.from(presentedHash, "hex");
    const b = Buffer.from(session.ticket_hash, "hex");
    const matchesThisSession = a.length === b.length && crypto.timingSafeEqual(a, b);

    if (!matchesThisSession) {
      const otherSession = await UploadSession.findOne(
        { ticket_hash: presentedHash },
        { id: 1 }
      ).lean();
      if (otherSession) {
        return res.status(403).json({ error: "Upload ticket does not belong to this session" });
      }
      return res.status(401).json({ error: "Invalid upload ticket" });
    }

    const nowMs = Date.now();
    if (session.ticket_expires_at <= nowMs || session.expires_at <= nowMs || session.status === "expired") {
      return res.status(401).json({ error: "Upload ticket expired" });
    }

    req.uploadSession = session;
    next();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
