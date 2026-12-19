import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { cfg } from "./config.js";
import { User, UploadSession } from "./db.js";
import { findApiKeyByRawKey, sha256Hex, touchApiKeyLastUsed } from "./api-db.js";

export function sign(user) {
  return jwt.sign({ id: user.id, handle: user.handle }, cfg.jwtSecret, {
    expiresIn: "30d",
  });
}

/** Bearer header, or ?t= query for <a>/<video>/<img> download URLs. */
export function auth(req, res, next) {
  const raw =
    req.headers.authorization?.replace(/^Bearer\s+/i, "") || req.query.t;
  try {
    req.user = jwt.verify(raw, cfg.jwtSecret);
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
export function requireSessionAuth(req, res, next) {
  if (req.headers["x-api-key"]) {
    return res.status(403).json({ error: "API keys cannot access session-only endpoints" });
  }
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, "").trim() || "";
  if (bearer.startsWith("tm_") || bearer.startsWith("tkt_")) {
    return res.status(403).json({ error: "API keys and upload tickets cannot access this endpoint" });
  }
  const raw = bearer || req.query.t;
  if (!raw) {
    return res.status(401).json({ error: "unauthorized" });
  }
  try {
    req.user = jwt.verify(raw, cfg.jwtSecret);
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

// Per-key sliding window rate limiter (timestamps in ms)
const keyRateBuckets = new Map();

function checkKeyRateLimit(keyId) {
  const nowMs = Date.now();
  const windowStart = nowMs - 60_000;
  let hits = keyRateBuckets.get(keyId);
  if (!hits) {
    hits = [];
    keyRateBuckets.set(keyId, hits);
  }
  while (hits.length > 0 && hits[0] <= windowStart) {
    hits.shift();
  }
  if (hits.length >= cfg.apiKeyRateLimitRpm) {
    const retryAfterSec = Math.max(1, Math.ceil((hits[0] + 60_000 - nowMs) / 1000));
    return { allowed: false, retryAfterSec };
  }
  hits.push(nowMs);
  return { allowed: true };
}

export function resetRateLimitsForTests() {
  keyRateBuckets.clear();
}

/**
 * Header-only API key auth (`Authorization: Bearer tm_...` or `X-API-Key: tm_...`).
 * Never reads from query strings. Never logs the full key.
 */
export function authApiKey(requiredScope = null) {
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

      if (requiredScope && !(apiKey.scopes || []).includes(requiredScope)) {
        return res.status(403).json({ error: `API key missing required scope: ${requiredScope}` });
      }

      const rl = checkKeyRateLimit(apiKey.id);
      if (!rl.allowed) {
        res.set("Retry-After", String(rl.retryAfterSec));
        return res.status(429).json({ error: "API key rate limit exceeded" });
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
