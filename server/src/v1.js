import { Router } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import bigInt from "big-integer";
import { cfg } from "./config.js";
import {
  now, uid, getNode, createFileNode, createShare, revokeShare, getUserChannelId, syncDerivedShares,
  ApiKey, Chunk, Node, Share, UploadSession, UploadSessionPart, User, VideoJob,
} from "./db.js";
import {
  addDailyBytesUsed, countActiveSessionsForKey, createApiKey,
  createUploadSessionRecord, findApiKeyBlob, getDailyBytesUsed,
  getKeyUsage, getReservedSessionBytesForKey, getUploadSession, getVideoJobByFileId, inferMime,
  isNodeInsideRoot, isVideoFile, listApiKeys, listUploadSessionParts,
  resolveFolderPathUnderRoot, revokeApiKey, sanitizeFileName, saveApiKeyBlob, sha256Hex,
  upsertUploadSessionPart,
} from "./api-db.js";
import { authApiKey, authUploadTicket, requireAdmin, requireSessionAuth } from "./auth.js";
import { checkBinaries, getDiskStats } from "./ffmpeg.js";
import { purgeFileNodesPermanent } from "./jobs.js";
import { validatePublicHttpUrl } from "./keepalive.js";
import { record } from "./activity.js";
import { deleteMessages, normalizeChannelRef, sendDocument, tg } from "./telegram.js";
import { cleanupIdleUploads } from "./uploads.js";
import { maybeCreateVideoJob, sanitizeVideoError } from "./video-jobs.js";

const bad = (res, code, error, extra = {}) => res.status(code).json({ error, ...extra });

function getPublicBaseUrl(req) {
  if (cfg.publicUrl) return cfg.publicUrl;
  const host = req.headers.host;
  if (!host) return "";
  const proto = String(req.headers["x-forwarded-proto"] || (req.secure ? "https" : "http"))
    .split(",")[0]
    .trim();
  return `${proto}://${host}`;
}

export function buildShareUrl(req, shareId, filename) {
  if (!shareId) return null;
  const base = getPublicBaseUrl(req);
  const tail = filename ? `/${encodeURIComponent(filename)}` : "";
  return `${base}/api/share/${encodeURIComponent(shareId)}/content${tail}`;
}

/**
 * A link as the API shows it. `postingUrl` never changes and always gives the file to post: for a video, the
 * smaller copy made for social platforms once it is ready, otherwise the file itself.
 */
function formatShare(req, share, name, mime) {
  if (!share) return null;
  const url = buildShareUrl(req, share.id, name);
  return {
    id: share.id,
    url,
    postingUrl: isVideoFile(name, mime)
      ? `${getPublicBaseUrl(req)}/api/share/${encodeURIComponent(share.id)}/posting/${encodeURIComponent(`${path.parse(name).name}.mp4`)}`
      : url,
    expiresAt: share.expires_at ?? null,
  };
}

const shareById = async (id) => (id ? Share.findOne({ id, revoked_at: null }).lean() : null);

/** Headers only carry plain text, so clients send names percent-encoded. */
function decodeHeader(value) {
  try {
    return decodeURIComponent(String(value || ""));
  } catch (_) {
    return String(value || "");
  }
}

function peerRefFromCid(channelId) {
  const parsed = normalizeChannelRef(channelId);
  const cid =
    parsed.type === "id" || parsed.type === "username"
      ? parsed.ref
      : String(channelId).trim();
  return /^-?\d+$/.test(cid) ? bigInt(cid) : cid;
}

async function getUserPeer(userId) {
  if (!userId) {
    throw Object.assign(new Error("No Telegram channel connected"), { status: 503 });
  }
  const channelId = await getUserChannelId(userId);
  if (!channelId) {
    throw Object.assign(new Error("No Telegram channel linked for this user"), { status: 409 });
  }
  return peerRefFromCid(channelId);
}

async function sendDocumentWithRetry(filePath, fileName, caption, peer, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await sendDocument(filePath, fileName, caption, peer);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.errorMessage || err?.message || "");
      const floodMatch = /FLOOD_WAIT_(\d+)/i.exec(msg) || /wait of (\d+) seconds/i.exec(msg);
      const isTransient =
        Boolean(floodMatch) ||
        /TIMEOUT|TIMED OUT|ECONNRESET|EPIPE|NETWORK|502|503|CONNECTION|FILE_REFERENCE/i.test(msg);
      if (!isTransient || attempt >= maxAttempts) throw err;
      const waitMs = floodMatch
        ? Math.min(Number(floodMatch[1]) * 1000 + 500, 30_000)
        : Math.min(1000 * attempt, 5000);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

function isAllowedOrigin(req, origin) {
  if (!origin) return true;
  const clean = origin.replace(/\/+$/, "");
  if (cfg.corsAllowedOrigins.includes(clean)) return true;
  // Allow TeleMoon's own web UI on the same host
  const host = req.headers.host;
  if (host) {
    const proto = String(req.headers["x-forwarded-proto"] || (req.secure ? "https" : "http"))
      .split(",")[0]
      .trim();
    if (clean === `${proto}://${host}` || clean === `https://${host}` || clean === `http://${host}`) {
      return true;
    }
  }
  return false;
}

export function strictCorsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  if (origin) {
    if (!isAllowedOrigin(req, origin)) {
      if (req.method === "OPTIONS") return res.status(403).end();
      return bad(res, 403, "Origin not allowed by CORS policy");
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-API-Key, X-Upload-Ticket, X-Part-SHA256, X-Part-Hash, Prefer"
    );
    res.setHeader("Access-Control-Expose-Headers", "Retry-After");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
}

function rejectBrowserCors(req, res, next) {
  if (req.headers.origin) {
    return bad(res, 403, "Direct upload endpoint is server-to-server only");
  }
  next();
}

async function detectPersistentVolume(dirPath) {
  const resolved = path.resolve(dirPath);
  const railwayMount = process.env.RAILWAY_VOLUME_MOUNT_PATH
    ? path.resolve(process.env.RAILWAY_VOLUME_MOUNT_PATH)
    : null;
  if (railwayMount && (resolved === railwayMount || resolved.startsWith(railwayMount + path.sep))) {
    return { persistentVolume: true, railwayVolumeMount: railwayMount, mountPoint: railwayMount };
  }
  if (process.platform === "linux") {
    try {
      const mounts = await fsp.readFile("/proc/mounts", "utf8");
      let best = { mountPoint: "/", fsType: "unknown", len: 0 };
      for (const line of mounts.split("\n")) {
        const parts = line.split(" ");
        if (parts.length < 3) continue;
        const mp = parts[1];
        const fsType = parts[2];
        if ((resolved === mp || resolved.startsWith(mp === "/" ? "/" : mp + "/")) && mp.length >= best.len) {
          best = { mountPoint: mp, fsType, len: mp.length };
        }
      }
      const isVol = best.mountPoint !== "/" && !["tmpfs", "overlay", "proc", "sysfs"].includes(best.fsType);
      return { persistentVolume: isVol, railwayVolumeMount: railwayMount, mountPoint: best.mountPoint, fsType: best.fsType };
    } catch (_) {}
  }
  return { persistentVolume: false, railwayVolumeMount: railwayMount, mountPoint: null };
}

function sessionDir(sessionId) {
  const clean = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(cfg.tmpDir, "sessions", clean);
}

async function computePartsSha256(dir, totalParts) {
  const hasher = crypto.createHash("sha256");
  for (let i = 0; i < totalParts; i++) {
    const partPath = path.join(dir, `${i}.part`);
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(partPath, { highWaterMark: 1024 * 1024 });
      rs.on("data", (chunk) => hasher.update(chunk));
      rs.on("error", reject);
      rs.on("end", resolve);
    });
  }
  return hasher.digest("hex");
}

async function writeChunkSlice(dir, partSizes, offset, length, outPath) {
  const ws = fs.createWriteStream(outPath);
  let remaining = length;
  let pos = 0;
  try {
    for (let i = 0; i < partSizes.length && remaining > 0; i++) {
      const pSize = partSizes[i];
      const pStart = pos;
      const pEnd = pos + pSize - 1;
      pos += pSize;
      if (pEnd < offset) continue;
      if (pStart >= offset + length) break;

      const readStart = Math.max(0, offset - pStart);
      const canRead = Math.min(pSize - readStart, remaining);
      const readEnd = readStart + canRead - 1;
      const partPath = path.join(dir, `${i}.part`);

      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(partPath, {
          start: readStart,
          end: readEnd,
          highWaterMark: 1024 * 1024,
        });
        rs.on("error", reject);
        rs.on("data", (buf) => {
          if (!ws.write(buf)) {
            rs.pause();
            ws.once("drain", () => rs.resume());
          }
        });
        rs.on("end", resolve);
      });
      remaining -= canRead;
    }
    ws.end();
    await once(ws, "finish");
  } catch (err) {
    ws.destroy();
    throw err;
  }
}

function formatProcessingStatus(req, job) {
  if (!job) {
    return { status: "none", error: null, probe: null, poster: null, postingCopy: null, parts: [] };
  }
  const mayLink = !req.apiKey || req.apiKey.scopes.includes("create_share"); // others do not get to see links
  return {
    status: job.status,
    error: sanitizeVideoError(job.error),
    probe: job.probe || null,
    poster: mayLink && job.poster?.share_id
      ? {
          shareId: job.poster.share_id,
          url: buildShareUrl(req, job.poster.share_id, job.poster.filename || "poster.jpg"),
          size: job.poster.size,
        }
      : null,
    postingCopy: mayLink && job.posting_copy?.share_id
      ? {
          shareId: job.posting_copy.share_id,
          url: buildShareUrl(
            req,
            job.posting_copy.share_id,
            job.posting_copy.filename || "posting_copy.mp4"
          ),
          filename: job.posting_copy.filename || "posting_copy.mp4",
          size: job.posting_copy.size,
          width: job.posting_copy.width ?? null,
          height: job.posting_copy.height ?? null,
        }
      : null,
    parts: (job.parts || []).map((p) => ({
      idx: p.idx,
      filename: p.filename,
      size: p.size,
      durationSec: p.durationSec ?? null,
      shareId: mayLink ? p.share_id : null,
      url: mayLink && p.share_id ? buildShareUrl(req, p.share_id, p.filename) : null,
    })),
  };
}

const HEARTBEAT_MS = 30 * 1000;
/** A finalizing session without a heartbeat for this long was interrupted (crash, redeploy). */
const FINALIZE_STALE_MS = 5 * 60 * 1000;
const INTERRUPTED = "Finalization interrupted; retry /complete";
const finalizers = new Map(); // session id -> promise

/** Finish a claimed session. One run per session; any failure ends as a retryable "failed". */
function finalizeUploadSession(sessionId) {
  const running = finalizers.get(sessionId);
  if (running) return running;
  const mine = { id: sessionId, status: "finalizing" };
  const heartbeat = setInterval(() => {
    UploadSession.updateOne(mine, { $set: { updated_at: now() } }).catch(() => {});
  }, HEARTBEAT_MS);
  const run = doFinalizeUploadSession(sessionId)
    .catch(async (e) => {
      await UploadSession.updateOne(mine, {
        $set: { status: "failed", error: e.message || "Finalization failed", updated_at: now() },
      }).catch(() => {});
      throw e;
    })
    .finally(() => {
      clearInterval(heartbeat);
      finalizers.delete(sessionId);
    });
  finalizers.set(sessionId, run);
  return run;
}

/** Turn an interrupted finalizing session into "failed" so the client can retry it right away. */
async function recoverInterrupted(session) {
  const staleBefore = now() - FINALIZE_STALE_MS;
  if (session.status !== "finalizing" || finalizers.has(session.id) || session.updated_at >= staleBefore) {
    return session;
  }
  await UploadSession.updateOne(
    { id: session.id, status: "finalizing", updated_at: { $lt: staleBefore } },
    { $set: { status: "failed", error: INTERRUPTED, updated_at: now() } }
  );
  return getUploadSession(session.id);
}

/** Part numbers that were never received, or whose bytes are no longer on disk. */
async function missingSessionParts(session) {
  if (session.file_id) return []; // already stored; only the last bookkeeping is left
  const sizes = new Map((await listUploadSessionParts(session.id)).map((p) => [p.idx, p.size]));
  const dir = sessionDir(session.id);
  const missing = [];
  for (let i = 0; i < session.total_parts; i++) {
    const st = sizes.has(i) ? await fsp.stat(path.join(dir, `${i}.part`)).catch(() => null) : null;
    if (!st || st.size !== sizes.get(i)) missing.push(i);
  }
  return missing;
}

async function doFinalizeUploadSession(sessionId) {
  const session = await getUploadSession(sessionId);
  if (!session) throw Object.assign(new Error("Upload session not found"), { status: 404 });

  const dir = sessionDir(session.id);
  if (session.file_id) {
    // An earlier run stored the file and failed afterwards: finish that one, never store it twice.
    const stored = await getNode(session.file_id);
    if (stored && !stored.deleted_at) return finishSession(session, stored, stored.hash, false);
  }
  const parts = await listUploadSessionParts(session.id);
  const expectedParts = session.total_parts;
  if (parts.length !== expectedParts) {
    throw Object.assign(new Error(`Incomplete upload: ${parts.length}/${expectedParts} parts`), { status: 400 });
  }
  const partSizes = parts.map((p) => p.size);
  const totalBytes = partSizes.reduce((a, b) => a + b, 0);
  if (totalBytes !== session.size) {
    throw Object.assign(new Error(`Byte count mismatch: ${totalBytes}/${session.size}`), { status: 400 });
  }

  for (let i = 0; i < expectedParts; i++) {
    if (parts[i].idx !== i) {
      throw Object.assign(new Error(`Missing part ${i}`), { status: 400 });
    }
    const st = await fsp.stat(path.join(dir, `${i}.part`)).catch(() => null);
    if (!st || st.size !== parts[i].size) {
      throw Object.assign(new Error(`Part ${i} missing on disk`), { status: 400 });
    }
  }

  const serverHash = await computePartsSha256(dir, expectedParts);
  if (session.client_hash && session.client_hash.toLowerCase() !== serverHash.toLowerCase()) {
    await cleanupSingleSession(session, "failed", "Whole-file SHA-256 mismatch");
    throw Object.assign(new Error("Whole-file SHA-256 mismatch"), { status: 422 });
  }

  const existingKeyBlob =
    session.size > 0
      ? await findApiKeyBlob(session.user_id, session.api_key_id, serverHash, session.size)
      : null;

  let node;
  if (existingKeyBlob) {
    const res = await createFileNode({
      parentId: session.folder_id,
      name: session.name,
      size: session.size,
      mime: session.mime,
      ownerId: session.user_id,
      hash: serverHash,
      blobId: existingKeyBlob.blob_id,
      skipBlobHashIndex: true,
    });
    node = res.node;
  } else {
    const userChannelId = await getUserChannelId(session.user_id);
    const peer = await getUserPeer(session.user_id);
    const storageChunkSize = Math.min(cfg.chunkBytes, cfg.partMaxBytes);
    const chunkCount = session.size === 0 ? 0 : Math.ceil(session.size / storageChunkSize);
    const sentByIdx = new Map((session.sent_chunks || []).map((c) => [c.idx, c]));
    const uploadedChunks = [];

    try {
      for (let c = 0; c < chunkCount; c++) {
        const offset = c * storageChunkSize;
        const len = Math.min(storageChunkSize, session.size - offset);
        const existingChunk = sentByIdx.get(c);
        if (existingChunk && existingChunk.msg_id && existingChunk.size === len) {
          uploadedChunks.push({
            idx: c,
            msg_id: existingChunk.msg_id,
            size: existingChunk.size,
            channel_id: existingChunk.channel_id || userChannelId,
          });
          continue;
        }

        const chunkPath = path.join(dir, `chunk_${c}.bin`);
        await writeChunkSlice(dir, partSizes, offset, len, chunkPath);

        const chunkName =
          chunkCount > 1
            ? `${session.name}.part${String(c + 1).padStart(3, "0")}`
            : session.name;
        const caption =
          chunkCount > 1
            ? `tm1;f=${session.name.slice(0, 200)};p=${c + 1}/${chunkCount}\n📁 ${session.name} (Part ${c + 1}/${chunkCount})`
            : `tm1;f=${session.name.slice(0, 200)};p=1/1\n📁 ${session.name}`;

        const msgId = await sendDocumentWithRetry(chunkPath, chunkName, caption, peer);
        await fsp.rm(chunkPath, { force: true }).catch(() => {});

        const chunkMeta = { idx: c, msg_id: msgId, size: len, channel_id: userChannelId };
        uploadedChunks.push(chunkMeta);
        await UploadSession.updateOne(
          { id: session.id },
          { $push: { sent_chunks: chunkMeta }, $set: { updated_at: now() } }
        );
      }

      const res = await createFileNode({
        parentId: session.folder_id,
        name: session.name,
        size: session.size,
        mime: session.mime,
        ownerId: session.user_id,
        parts: uploadedChunks,
        hash: serverHash,
        skipBlobHashIndex: true,
      });
      node = res.node;
      await record(session.user_id, { label: "API upload" }, "upload", { node });
      if (node.blob_id && session.size > 0) {
        await saveApiKeyBlob({
          userId: session.user_id,
          apiKeyId: session.api_key_id,
          sha256: serverHash,
          size: session.size,
          blobId: node.blob_id,
        });
      }
    } catch (err) {
      // Preserve sent_chunks so client can retry /complete from "failed" without re-uploading chunks (H4/H5)
      await UploadSession.updateOne(
        { id: session.id },
        { $set: { status: "failed", error: err.message, updated_at: now() } }
      );
      throw err;
    }
  }

  // From here on the messages belong to the file, so an abort or cleanup must not delete them.
  await UploadSession.updateOne(
    { id: session.id },
    { $set: { file_id: node.id, sent_chunks: [], updated_at: now() } }
  );
  return finishSession(session, node, serverHash, Boolean(existingKeyBlob));
}

/** Link, video job and quota for a stored file, then close the session. */
async function finishSession(session, node, serverHash, dedup) {
  const dir = sessionDir(session.id);
  const apiKeyDoc = await ApiKey.findOne({ id: session.api_key_id }).lean();
  let shareId = session.share_id || null;
  if (!shareId && apiKeyDoc?.scopes?.includes("create_share")) {
    shareId = await createShare(node.id, {
      createdByKeyId: session.api_key_id,
      expiresInSec: session.share_expires_in_sec ?? null,
    });
    await UploadSession.updateOne({ id: session.id }, { $set: { share_id: shareId } });
  }

  const videoJob = await maybeCreateVideoJob(node, session.api_key_id, {
    sourceSha256: serverHash,
    callbackUrl: session.callback_url || null,
    generatePostingCopy: session.generate_posting_copy ?? null,
  });
  await addDailyBytesUsed(session.api_key_id, session.size);

  await UploadSession.updateOne(
    { id: session.id },
    {
      $set: {
        status: "completed",
        server_sha256: serverHash,
        file_id: node.id,
        share_id: shareId,
        video_job_id: videoJob?.id || null,
        sent_chunks: [],
        updated_at: now(),
      },
    }
  );
  await UploadSessionPart.deleteMany({ session_id: session.id }).catch(() => {});
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});

  return { node, shareId, videoJob, serverHash, dedup };
}

async function cleanupSingleSession(session, newStatus = "aborted", errorMsg = null) {
  const dir = sessionDir(session.id);
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  const chunks = (session.sent_chunks || []).filter((c) => c.msg_id);
  if (chunks.length > 0 && tg.client) {
    try {
      const fallbackCid = await getUserChannelId(session.user_id);
      const byCid = new Map();
      for (const c of chunks) {
        const cid = c.channel_id || fallbackCid || "__user__";
        if (!byCid.has(cid)) byCid.set(cid, []);
        byCid.get(cid).push(c.msg_id);
      }
      for (const [cid, ids] of byCid.entries()) {
        const peer = cid === "__user__" ? await getUserPeer(session.user_id) : peerRefFromCid(cid);
        await deleteMessages([...new Set(ids)], peer);
      }
    } catch (e) {
      console.warn("[session cleanup] deleteMessages:", e.message);
    }
  }
  await UploadSessionPart.deleteMany({ session_id: session.id }).catch(() => {});
  await UploadSession.updateOne(
    { id: session.id },
    {
      $set: {
        status: newStatus,
        ...(errorMsg ? { error: errorMsg } : {}),
        sent_chunks: [],
        updated_at: now(),
      },
    }
  );
}

/**
 * Recover stuck finalizing sessions, clean up expired/failed v1 sessions,
 * and remove abandoned legacy Upload / UploadPart rows older than 24h (H5, L1).
 */
export async function cleanupAbandonedUploadSessions() {
  const cutoff = now();

  const staleBefore = cutoff - FINALIZE_STALE_MS;
  const notRunning = { $nin: [...finalizers.keys()] };
  // Interrupted finalizing sessions (no heartbeat) -> failed (resumable)
  await UploadSession.updateMany(
    {
      id: notRunning,
      status: "finalizing",
      expires_at: { $gte: cutoff },
      updated_at: { $lt: staleBefore },
    },
    { $set: { status: "failed", error: INTERRUPTED, updated_at: cutoff } }
  );

  const expired = await UploadSession.find({
    $or: [
      { status: { $in: ["active", "failed"] }, expires_at: { $lt: cutoff } },
      { id: notRunning, status: "finalizing", expires_at: { $lt: cutoff }, updated_at: { $lt: staleBefore } },
      { status: "failed", updated_at: { $lt: cutoff - 24 * 60 * 60 * 1000 } },
    ],
  }).lean();

  let cleaned = 0;
  for (const session of expired) {
    await cleanupSingleSession(
      session,
      session.status === "failed" ? "expired" : "expired",
      "Session expired after 24 hours"
    );
    cleaned++;
  }

  // L1: Clean up Drive / drop uploads untouched for 24 hours
  cleaned += await cleanupIdleUploads();

  return { cleaned };
}

const rawV1 = Router();
const wrapV1 = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
export const v1 = new Proxy(rawV1, {
  get(target, prop) {
    if (["get", "post", "put", "patch", "delete"].includes(String(prop))) {
      return (routePath, ...handlers) =>
        target[prop](
          routePath,
          ...handlers.map((h) => (typeof h === "function" && h.length < 4 ? wrapV1(h) : h))
        );
    }
    return Reflect.get(target, prop);
  },
});

/* ==========================================================================
   SESSION-ONLY API KEY MANAGEMENT & SHARE REVOCATION
   ========================================================================== */

v1.use("/api-keys", strictCorsMiddleware);
v1.use("/shares", strictCorsMiddleware);
v1.use("/admin", strictCorsMiddleware);
v1.use("/v1/upload-sessions", strictCorsMiddleware);
v1.use("/v1/files", strictCorsMiddleware);
v1.use("/v1/shares", strictCorsMiddleware);
v1.use("/v1/folders", strictCorsMiddleware);

v1.get("/api-keys", requireSessionAuth, async (req, res) => {
  try {
    res.json({ apiKeys: await listApiKeys(req.user.id) });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

v1.post("/api-keys", requireSessionAuth, async (req, res) => {
  try {
    const { name, scopes, rootFolderId, rootFolderPath } = req.body || {};
    const created = await createApiKey({
      userId: req.user.id,
      name,
      scopes,
      rootFolderId,
      rootFolderPath,
    });
    res.status(201).json(created);
  } catch (e) {
    bad(res, e.status || 400, e.message);
  }
});

v1.delete("/api-keys/:id", requireSessionAuth, async (req, res) => {
  try {
    const updated = await revokeApiKey(req.params.id, req.user.id);
    if (!updated) return bad(res, 404, "API key not found");
    res.json({ ok: true, apiKey: updated });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

v1.get("/api-keys/:id/usage", requireSessionAuth, async (req, res) => {
  try {
    if (!(await ApiKey.exists({ id: req.params.id, user_id: req.user.id }))) return bad(res, 404, "API key not found");
    res.json(await getKeyUsage(req.params.id, req.query));
  } catch (e) {
    bad(res, 500, e.message);
  }
});

v1.delete("/shares/:id", requireSessionAuth, async (req, res) => {
  const share = await Share.findOne({ id: req.params.id }).lean();
  const result = await revokeShare(req.params.id, req.user.id);
  if (!result.ok) {
    return bad(res, result.status, result.status === 403 ? "Forbidden" : "Share link not found");
  }
  await record(req.user.id, req.user.id, "link_removed", { node: await getNode(share.file_id) });
  res.json({ ok: true });
});

/* ==========================================================================
   ADMIN HOST CHECK
   ========================================================================== */

v1.get("/admin/host-check", requireAdmin, async (_req, res) => {
  try {
    const [bins, tmpDisk, dataDisk, volInfo] = await Promise.all([
      checkBinaries(),
      getDiskStats(cfg.tmpDir),
      getDiskStats(cfg.dataDir),
      detectPersistentVolume(cfg.tmpDir),
    ]);
    res.json({
      premium: cfg.premium,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
      ram: {
        totalBytes: os.totalmem(),
        freeBytes: os.freemem(),
      },
      ffmpeg: bins.ffmpeg.available ? bins.ffmpeg.version : "missing",
      ffprobe: bins.ffprobe.available ? bins.ffprobe.version : "missing",
      storage: {
        tmpDir: {
          path: cfg.tmpDir,
          freeBytes: tmpDisk.freeBytes,
          totalBytes: tmpDisk.totalBytes,
          ...volInfo,
        },
        dataDir: {
          path: cfg.dataDir,
          freeBytes: dataDisk.freeBytes,
          totalBytes: dataDisk.totalBytes,
        },
      },
      limits: {
        maxUploadBytes: cfg.maxUploadBytes,
        uploadPartBytes: cfg.uploadPartBytes,
        partMaxBytes: cfg.partMaxBytes,
        directUploadMaxBytes: cfg.directUploadMaxBytes,
        videoProcessMaxBytes: cfg.videoProcessMaxBytes,
        workerConcurrency: cfg.workerConcurrency,
      },
    });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

/** What this key may do and how much is left today. Also the way to check that a key works. */
v1.get("/v1/me", authApiKey(null, { rateLimitBucket: "read" }), async (req, res) => {
  try {
    const [used, reserved, channelId] = await Promise.all([
      getDailyBytesUsed(req.apiKey.id),
      getReservedSessionBytesForKey(req.apiKey.id),
      getUserChannelId(req.apiUser.id),
    ]);
    res.json({
      key: { name: req.apiKey.name, scopes: req.apiKey.scopes, rootFolderPath: req.apiKey.root_folder_path },
      storage: { online: Boolean(tg.client), channelConnected: Boolean(channelId) },
      limits: {
        maxUploadBytes: cfg.maxUploadBytes,
        directUploadMaxBytes: cfg.directUploadMaxBytes,
        partSize: cfg.uploadPartBytes,
        requestsPerMinute: cfg.apiKeyRateLimitRpm,
        openSessions: cfg.apiKeyMaxConcurrentSessions,
        bytesPerDay: cfg.apiKeyMaxBytesPerDay,
        bytesLeftToday: Math.max(0, cfg.apiKeyMaxBytesPerDay - used - reserved),
      },
    });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

v1.get("/v1/usage", authApiKey(null, { rateLimitBucket: "read" }), async (req, res) => {
  try {
    res.json(await getKeyUsage(req.apiKey.id, req.query));
  } catch (e) {
    bad(res, 500, e.message);
  }
});

/* ==========================================================================
   V1 RESUMABLE UPLOAD SESSIONS (CORS-SCOPED + TICKET-BOUND)
   ========================================================================== */

v1.post("/v1/upload-sessions", authApiKey("upload"), async (req, res) => {
  try {
    const {
      name,
      size,
      mime,
      folderPath,
      hash,
      callbackUrl,
      shareExpiresInSec,
      generatePostingCopy,
    } = req.body || {};
    const cleanName = sanitizeFileName(name);
    if (!cleanName) return bad(res, 400, "Valid filename is required");

    let validCallbackUrl = null;
    if (callbackUrl !== undefined && callbackUrl !== null && String(callbackUrl).trim() !== "") {
      validCallbackUrl = validatePublicHttpUrl(callbackUrl, "callbackUrl");
    }

    let validShareExpiresInSec = null;
    if (shareExpiresInSec !== undefined && shareExpiresInSec !== null && shareExpiresInSec !== "") {
      const sec = Number(shareExpiresInSec);
      if (!Number.isFinite(sec) || sec <= 0) {
        return bad(res, 400, "shareExpiresInSec must be a positive number");
      }
      validShareExpiresInSec = Math.round(sec);
    }

    const fileSize = Number(size);
    if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
      return bad(res, 400, "size must be a non-negative integer");
    }
    if (fileSize > cfg.maxUploadBytes) {
      return bad(res, 413, `File exceeds MAX_UPLOAD_BYTES (${cfg.maxUploadBytes})`);
    }

    if (!tg.client) {
      return bad(res, 503, tg.error || "Telegram storage offline");
    }
    try {
      await getUserPeer(req.apiUser.id);
    } catch (e) {
      return bad(res, 400, e.message || "Owner has no Telegram storage channel linked");
    }

    const activeCount = await countActiveSessionsForKey(req.apiKey.id);
    if (activeCount >= cfg.apiKeyMaxConcurrentSessions) {
      return bad(res, 429, "Too many concurrent upload sessions for this API key");
    }

    const [dailyUsed, reservedBytes, tmpDisk] = await Promise.all([
      getDailyBytesUsed(req.apiKey.id),
      getReservedSessionBytesForKey(req.apiKey.id),
      getDiskStats(cfg.tmpDir),
    ]);
    if (dailyUsed + reservedBytes + fileSize > cfg.apiKeyMaxBytesPerDay) {
      return bad(res, 429, "Daily upload byte quota reached for this API key");
    }
    const neededDisk = fileSize + Math.min(fileSize, cfg.chunkBytes, cfg.partMaxBytes);
    if (tmpDisk.totalBytes > 0 && fileSize > 0 && tmpDisk.freeBytes < neededDisk) {
      return bad(res, 507, "Insufficient temporary disk space on server for this upload");
    }

    const folderId = await resolveFolderPathUnderRoot({
      rootFolderId: req.apiKey.root_folder_id,
      folderPath,
      ownerId: req.apiUser.id,
    });

    const cleanHintHash =
      typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash.trim())
        ? hash.trim().toLowerCase()
        : null;

    const sessionId = uid();
    const ticket = `tkt_${crypto.randomBytes(32).toString("base64url")}`;
    const partSize = cfg.uploadPartBytes;
    const totalParts = fileSize === 0 ? 0 : Math.ceil(fileSize / partSize);
    const t = now();
    const ticketExpiresAt = t + 30 * 60 * 1000;
    const expiresAt = t + 24 * 60 * 60 * 1000;

    await fsp.mkdir(sessionDir(sessionId), { recursive: true });
    await createUploadSessionRecord({
      id: sessionId,
      api_key_id: req.apiKey.id,
      user_id: req.apiUser.id,
      folder_id: folderId,
      name: cleanName,
      size: fileSize,
      mime: inferMime(cleanName, mime),
      part_size: partSize,
      total_parts: totalParts,
      client_hash: cleanHintHash,
      ticket_hash: sha256Hex(ticket),
      ticket_expires_at: ticketExpiresAt,
      expires_at: expiresAt,
      callback_url: validCallbackUrl,
      share_expires_in_sec: validShareExpiresInSec,
      generate_posting_copy:
        typeof generatePostingCopy === "boolean" ? generatePostingCopy : null,
      status: "active",
      created_at: t,
      updated_at: t,
    });

    res.status(201).json({
      sessionId,
      ticket,
      partSize,
      totalParts,
      expiresAt,
      ticketExpiresAt,
    });
  } catch (e) {
    bad(res, e.status || 400, e.message);
  }
});

async function authSessionStatusOrTicket(req, res, next) {
  if (req.headers["x-upload-ticket"] || (req.headers.authorization && !req.headers.authorization.includes("tm_"))) {
    return authUploadTicket(req, res, next);
  }
  return authApiKey("upload", { rateLimitBucket: "read" })(req, res, async () => {
    const session = await getUploadSession(req.params.id);
    if (!session) return bad(res, 404, "Upload session not found");
    if (session.api_key_id !== req.apiKey.id) {
      return bad(res, 403, "Session does not belong to this API key");
    }
    req.uploadSession = session;
    next();
  });
}

v1.get("/v1/upload-sessions/:id", authSessionStatusOrTicket, async (req, res) => {
  try {
    const s = await recoverInterrupted(req.uploadSession);
    const parts = await listUploadSessionParts(s.id);
    let ticketExpiresAt = s.ticket_expires_at;
    if (["active", "finalizing", "failed"].includes(s.status)) {
      ticketExpiresAt = now() + 30 * 60 * 1000;
      await UploadSession.updateOne(
        { id: s.id },
        // While finalizing, updated_at is the heartbeat; polling must not fake it.
        { $set: { ticket_expires_at: ticketExpiresAt, ...(s.status === "active" ? { updated_at: now() } : {}) } }
      );
    }

    let file = null;
    let share = null;
    let processing = null;
    if (s.status === "completed" && s.file_id) {
      const node = await getNode(s.file_id);
      if (node) {
        file = {
          id: node.id,
          name: node.name,
          size: node.size,
          mime: node.mime,
          sha256: node.hash || s.server_sha256,
        };
      }
      if (s.share_id) {
        share = formatShare(req, await shareById(s.share_id), node?.name || s.name, s.mime);
      }
      const job = await getVideoJobByFileId(s.file_id);
      processing = formatProcessingStatus(req, job);
    }

    res.json({
      sessionId: s.id,
      status: s.status,
      name: s.name,
      size: s.size,
      mime: s.mime,
      partSize: s.part_size,
      totalParts: s.total_parts,
      receivedParts: parts.map((p) => ({ idx: p.idx, size: p.size, partHash: p.part_hash })),
      file,
      share,
      processing,
      error: s.error || null,
      ticketExpiresAt,
      expiresAt: s.expires_at,
    });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

v1.put("/v1/upload-sessions/:id/parts/:idx", authUploadTicket, async (req, res) => {
  const s = req.uploadSession;
  if (s.status !== "active" && s.status !== "failed") {
    return bad(res, 409, `Session is ${s.status}, cannot accept parts`);
  }

  const idxRaw = req.params.idx;
  if (!/^\d+$/.test(idxRaw)) {
    return bad(res, 400, "Part index out of range");
  }
  const idx = Number(idxRaw);
  if (!Number.isSafeInteger(idx) || idx < 0 || idx >= s.total_parts) {
    return bad(res, 400, "Part index out of range");
  }

  const expectedHash = String(req.headers["x-part-sha256"] || req.headers["x-part-hash"] || "")
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
    return bad(res, 400, "Valid X-Part-SHA256 header is required");
  }

  if ((s.sent_chunks || []).length > 0) {
    // Some of the file is already in Telegram, so its content can no longer change.
    const stored = (await listUploadSessionParts(s.id)).find((p) => p.idx === idx);
    if (stored && stored.part_hash !== expectedHash) {
      return bad(res, 409, "Part was already stored with different content", { code: "PART_CONFLICT" });
    }
  }

  const expectedSize =
    idx === s.total_parts - 1 ? s.size - idx * s.part_size : s.part_size;

  const dir = sessionDir(s.id);
  await fsp.mkdir(dir, { recursive: true });
  const tmpFile = path.join(dir, `${idx}.part.tmp.${uid()}`);
  const finalFile = path.join(dir, `${idx}.part`);

  let received = 0;
  let abortedOversize = false;
  const hasher = crypto.createHash("sha256");
  const ws = fs.createWriteStream(tmpFile);

  try {
    await new Promise((resolve, reject) => {
      req.on("data", (chunk) => {
        if (abortedOversize) return;
        received += chunk.length;
        if (received > expectedSize || received > cfg.uploadPartBytes) {
          abortedOversize = true;
          ws.destroy();
          if (!res.headersSent) {
            res.status(413).json({ error: "Part exceeds declared part size" });
          }
          req.destroy();
          return reject(Object.assign(new Error("Part exceeds declared part size"), { status: 413 }));
        }
        hasher.update(chunk);
        if (!ws.write(chunk)) {
          req.pause();
          ws.once("drain", () => req.resume());
        }
      });
      req.on("error", reject);
      req.on("aborted", () => reject(Object.assign(new Error("Request aborted"), { status: 400 })));
      req.on("end", () => {
        ws.end();
      });
      ws.on("error", reject);
      ws.on("finish", resolve);
    });

    if (received !== expectedSize) {
      await fsp.rm(tmpFile, { force: true });
      return bad(res, 400, `Part byte length mismatch: expected ${expectedSize}, got ${received}`);
    }

    const computedHash = hasher.digest("hex");
    if (computedHash !== expectedHash) {
      await fsp.rm(tmpFile, { force: true });
      return bad(res, 422, "Part SHA-256 mismatch", { code: "HASH_MISMATCH", computed: computedHash });
    }

    await fsp.rename(tmpFile, finalFile);
    await upsertUploadSessionPart({
      sessionId: s.id,
      idx,
      size: received,
      partHash: computedHash,
    });

    const ticketExpiresAt = now() + 30 * 60 * 1000;
    await UploadSession.updateOne(
      { id: s.id, status: { $in: ["active", "failed"] } },
      { $set: { status: "active", error: null, ticket_expires_at: ticketExpiresAt, updated_at: now() } }
    );

    res.json({ idx, size: received, partHash: computedHash, ticketExpiresAt });
  } catch (e) {
    await fsp.rm(tmpFile, { force: true }).catch(() => {});
    if (res.headersSent) return;
    if (abortedOversize) return bad(res, 413, e.message);
    bad(res, e.status || 500, e.message);
  }
});

v1.post("/v1/upload-sessions/:id/complete", authUploadTicket, async (req, res) => {
  const s = await recoverInterrupted(req.uploadSession);
  if (s.status === "completed") {
    const node = await getNode(s.file_id);
    const job = s.file_id ? await getVideoJobByFileId(s.file_id) : null;
    const shareObj = formatShare(req, await shareById(s.share_id), node?.name || s.name, s.mime);
    return res.json({
      ok: true,
      file: node ? { id: node.id, name: node.name, size: node.size, mime: node.mime, sha256: node.hash } : null,
      share: shareObj,
      processing: formatProcessingStatus(req, job),
    });
  }
  if (s.status === "finalizing") {
    return res.status(202).json({ status: "finalizing", sessionId: s.id });
  }
  if (s.status !== "active" && s.status !== "failed") {
    return bad(res, 409, `Session is ${s.status}`);
  }

  const missing = await missingSessionParts(s);
  if (missing.length > 0) {
    return bad(res, 400, `Incomplete upload: ${s.total_parts - missing.length}/${s.total_parts} parts`, {
      code: "MISSING_PARTS",
      missing,
    });
  }

  const preferAsync =
    String(req.headers.prefer || "").toLowerCase().includes("respond-async") ||
    req.query.async === "1";

  const claimed = await UploadSession.findOneAndUpdate(
    { id: s.id, status: { $in: ["active", "failed"] } },
    { $set: { status: "finalizing", error: null, updated_at: now() } },
    { returnDocument: "after" }
  ).lean();
  if (!claimed) {
    return res.status(202).json({ status: "finalizing", sessionId: s.id });
  }

  if (preferAsync) {
    finalizeUploadSession(s.id).catch((e) => {
      console.error("[async finalize]", e.message);
    });
    return res.status(202).json({ status: "finalizing", sessionId: s.id });
  }

  try {
    const result = await finalizeUploadSession(s.id);
    res.json({
      ok: true,
      dedup: result.dedup,
      file: {
        id: result.node.id,
        name: result.node.name,
        size: result.node.size,
        mime: result.node.mime,
        sha256: result.serverHash,
      },
      share: formatShare(req, await shareById(result.shareId), result.node.name, result.node.mime),
      processing: formatProcessingStatus(req, result.videoJob),
    });
  } catch (e) {
    bad(res, e.status || 500, e.message);
  }
});

v1.delete("/v1/upload-sessions/:id", authSessionStatusOrTicket, async (req, res) => {
  try {
    await cleanupSingleSession(req.uploadSession, "aborted", "Cancelled by client");
    res.json({ ok: true });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

/* ==========================================================================
   V1 DIRECT SERVER-TO-SERVER UPLOAD (RAW STREAM, NO CORS, ≤ 90 MB)
   ========================================================================== */

v1.post("/v1/upload", rejectBrowserCors, authApiKey("upload"), async (req, res) => {
  const cleanName = sanitizeFileName(decodeHeader(req.headers["x-file-name"] || req.headers["x-filename"]));
  if (!cleanName) {
    return bad(res, 400, "X-File-Name header is required");
  }

  // Check every option before anything is stored: a refused request must not leave a file behind.
  let shareExpiresInSec = null;
  if (req.headers["x-share-expires-in"] !== undefined) {
    const sec = Number(req.headers["x-share-expires-in"]);
    if (!Number.isFinite(sec) || sec <= 0) {
      return bad(res, 400, "X-Share-Expires-In must be a positive number of seconds");
    }
    shareExpiresInSec = Math.round(sec);
  }
  let callbackUrl = null;
  try {
    const rawCb = req.headers["x-callback-url"];
    callbackUrl = rawCb ? validatePublicHttpUrl(String(rawCb), "X-Callback-Url") : null;
  } catch (e) {
    return bad(res, e.status || 400, e.message);
  }
  const rawPostingCopy = String(req.headers["x-generate-posting-copy"] ?? "");
  const generatePostingCopy = ["1", "true"].includes(rawPostingCopy) ? true
    : ["0", "false"].includes(rawPostingCopy) ? false : null;

  const declaredLen = req.headers["content-length"] ? Number(req.headers["content-length"]) : null;
  if (declaredLen !== null && Number.isFinite(declaredLen) && declaredLen > cfg.directUploadMaxBytes) {
    return bad(
      res,
      413,
      `Direct upload limit is ${cfg.directUploadMaxBytes} bytes. Use /api/v1/upload-sessions for larger files.`
    );
  }

  if (!tg.client) {
    return bad(res, 503, tg.error || "Telegram storage offline");
  }

  let peer;
  try {
    peer = await getUserPeer(req.apiUser.id);
  } catch (e) {
    return bad(res, 400, e.message || "Owner has no Telegram storage channel linked");
  }

  const rawFolderPath = decodeHeader(req.headers["x-folder-path"]);
  let folderId;
  try {
    folderId = await resolveFolderPathUnderRoot({
      rootFolderId: req.apiKey.root_folder_id,
      folderPath: rawFolderPath,
      ownerId: req.apiUser.id,
    });
  } catch (e) {
    return bad(res, e.status || 400, e.message);
  }

  const tmpPath = path.join(cfg.tmpDir, "direct", `${uid()}.tmp`);
  await fsp.mkdir(path.dirname(tmpPath), { recursive: true });

  let received = 0;
  let exceeded = false;
  const hasher = crypto.createHash("sha256");
  const ws = fs.createWriteStream(tmpPath);

  try {
    await new Promise((resolve, reject) => {
      req.on("data", (chunk) => {
        if (exceeded) return;
        received += chunk.length;
        if (received > cfg.directUploadMaxBytes) {
          exceeded = true;
          ws.destroy();
          const msg = `Direct upload limit is ${cfg.directUploadMaxBytes} bytes. Use /api/v1/upload-sessions for larger files.`;
          if (!res.headersSent) {
            res.status(413).json({ error: msg });
          }
          req.destroy();
          return reject(Object.assign(new Error(msg), { status: 413 }));
        }
        hasher.update(chunk);
        if (!ws.write(chunk)) {
          req.pause();
          ws.once("drain", () => req.resume());
        }
      });
      req.on("error", reject);
      req.on("aborted", () => reject(Object.assign(new Error("Upload aborted"), { status: 400 })));
      req.on("end", () => ws.end());
      ws.on("error", reject);
      ws.on("finish", resolve);
    });

    const dailyUsed = await getDailyBytesUsed(req.apiKey.id);
    if (dailyUsed + received > cfg.apiKeyMaxBytesPerDay) {
      return bad(res, 429, "Daily upload byte quota reached for this API key");
    }

    const serverHash = hasher.digest("hex");
    const expectedHash = String(req.headers["x-file-sha256"] || "").trim().toLowerCase();
    if (expectedHash && expectedHash !== serverHash) {
      return bad(res, 422, "File SHA-256 mismatch");
    }

    const mime = inferMime(cleanName, req.headers["content-type"]);
    const existingKeyBlob =
      received > 0
        ? await findApiKeyBlob(req.apiUser.id, req.apiKey.id, serverHash, received)
        : null;

    let node;
    if (existingKeyBlob) {
      const resNode = await createFileNode({
        parentId: folderId,
        name: cleanName,
        size: received,
        mime,
        ownerId: req.apiUser.id,
        hash: serverHash,
        blobId: existingKeyBlob.blob_id,
        skipBlobHashIndex: true,
      });
      node = resNode.node;
    } else {
      const userChannelId = await getUserChannelId(req.apiUser.id);
      const parts = [];
      if (received > 0) {
        const caption = `tm1;f=${cleanName.slice(0, 200)};p=1/1\n📁 ${cleanName}`;
        const msgId = await sendDocument(tmpPath, cleanName, caption, peer);
        parts.push({ msg_id: msgId, size: received, channel_id: userChannelId });
      }
      const resNode = await createFileNode({
        parentId: folderId,
        name: cleanName,
        size: received,
        mime,
        ownerId: req.apiUser.id,
        parts,
        hash: serverHash,
        skipBlobHashIndex: true,
      });
      node = resNode.node;
      await record(req.apiUser.id, { label: "API upload" }, "upload", { node });
      if (node.blob_id && received > 0) {
        await saveApiKeyBlob({
          userId: req.apiUser.id,
          apiKeyId: req.apiKey.id,
          sha256: serverHash,
          size: received,
          blobId: node.blob_id,
        });
      }
    }

    let shareId = null;
    if ((req.apiKey.scopes || []).includes("create_share")) {
      shareId = await createShare(node.id, {
        createdByKeyId: req.apiKey.id,
        expiresInSec: shareExpiresInSec,
      });
    }
    const videoJob = await maybeCreateVideoJob(node, req.apiKey.id, {
      sourceSha256: serverHash,
      callbackUrl,
      generatePostingCopy,
    });
    await addDailyBytesUsed(req.apiKey.id, received);
    // Kept like a finished session, so that usage lists every upload of a key.
    const t = now();
    await createUploadSessionRecord({
      id: uid(), api_key_id: req.apiKey.id, user_id: req.apiUser.id, folder_id: folderId,
      name: node.name, size: received, mime, part_size: Math.max(received, 1), total_parts: 1, server_sha256: serverHash,
      ticket_hash: sha256Hex(crypto.randomBytes(32)), ticket_expires_at: t, expires_at: t,
      status: "completed", file_id: node.id, share_id: shareId, created_at: t, updated_at: t,
    });

    res.status(201).json({
      ok: true,
      dedup: Boolean(existingKeyBlob),
      file: {
        id: node.id,
        name: node.name,
        size: node.size,
        mime: node.mime,
        sha256: serverHash,
      },
      share: formatShare(req, await shareById(shareId), node.name, node.mime),
      processing: formatProcessingStatus(req, videoJob),
    });
  } catch (e) {
    if (res.headersSent) return;
    if (exceeded) return bad(res, 413, e.message);
    bad(res, e.status || 500, e.message);
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
});

/* ==========================================================================
   V1 FILE & VIDEO PROCESSING MANAGEMENT (SCOPED TO KEY ROOT FOLDER)
   ========================================================================== */

export async function loadScopedV1File(req, res) {
  const node = await getNode(req.params.id);
  if (!node || node.type !== "file" || node.deleted_at) {
    bad(res, 404, "File not found");
    return null;
  }
  if (node.owner_id && node.owner_id !== req.apiUser.id) {
    bad(res, 403, "Forbidden");
    return null;
  }
  const insideRoot = await isNodeInsideRoot(node.id, req.apiKey.root_folder_id);
  if (!insideRoot) {
    bad(res, 403, "File is outside API key root folder");
    return null;
  }
  return node;
}

v1.get(["/v1/files", "/v1/folders"], authApiKey("upload", { rateLimitBucket: "read" }), async (req, res) => {
  try {
    const rawFolderPath = typeof req.query.folderPath === "string" ? req.query.folderPath : "";
    const folderId = await resolveFolderPathUnderRoot({
      rootFolderId: req.apiKey.root_folder_id,
      folderPath: rawFolderPath,
      ownerId: req.apiUser.id,
      create: false,
    });
    // Looking must not make folders. One that nothing was uploaded to yet is simply empty.
    if (!folderId) return res.json({ folderId: null, folderPath: rawFolderPath, folders: [], files: [] });
    const items = await Node.find({
      parent_id: folderId,
      owner_id: req.apiUser.id,
      deleted_at: null,
      hidden: { $ne: true },
    })
      .select("id parent_id name type size mime hash created_at updated_at")
      .sort({ type: -1, name: 1 })
      .lean();

    const folders = items
      .filter((i) => i.type === "folder")
      .map((f) => ({ id: f.id, name: f.name, createdAt: f.created_at, updatedAt: f.updated_at }));
    const fileNodes = items.filter((i) => i.type === "file");
    const fileIds = fileNodes.map((f) => f.id);
    // A link opens the file for anyone, so only keys that may make links get to see them.
    const activeShares = fileIds.length && req.apiKey.scopes.includes("create_share")
      ? await Share.find({
          file_id: { $in: fileIds },
          revoked_at: null,
          $or: [{ expires_at: null }, { expires_at: { $gt: now() } }],
        })
          .sort({ created_at: -1 })
          .lean()
      : [];
    const shareByFile = new Map();
    for (const sh of activeShares) {
      if (!shareByFile.has(sh.file_id)) shareByFile.set(sh.file_id, sh);
    }

    res.json({
      folderId,
      folderPath: rawFolderPath || "/",
      folders,
      files: fileNodes.map((f) => {
        const sh = shareByFile.get(f.id);
        return {
          id: f.id,
          name: f.name,
          size: f.size,
          mime: f.mime,
          sha256: f.hash || null,
          share: formatShare(req, sh, f.name, f.mime),
          createdAt: f.created_at,
          updatedAt: f.updated_at,
        };
      }),
    });
  } catch (e) {
    bad(res, e.status || 500, e.message);
  }
});

v1.get("/v1/files/:id", authApiKey("upload", { rateLimitBucket: "read" }), async (req, res) => {
  try {
    const node = await loadScopedV1File(req, res);
    if (!node) return;

    const [job, share] = await Promise.all([
      getVideoJobByFileId(node.id),
      req.apiKey.scopes.includes("create_share") ? Share.findOne({
        file_id: node.id,
        revoked_at: null,
        $or: [{ expires_at: null }, { expires_at: { $gt: now() } }],
      })
        .sort({ created_at: -1 })
        .lean() : null,
    ]);

    res.json({
      file: {
        id: node.id,
        name: node.name,
        size: node.size,
        mime: node.mime,
        sha256: node.hash || null,
        createdAt: node.created_at,
        updatedAt: node.updated_at,
      },
      share: formatShare(req, share, node.name, node.mime),
      processing: formatProcessingStatus(req, job),
    });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

v1.delete("/v1/files/:id", authApiKey("upload"), async (req, res) => {
  try {
    const node = await loadScopedV1File(req, res);
    if (!node) return;

    const purgeRes = await purgeFileNodesPermanent([node.id]);
    res.json({
      ok: true,
      fileId: node.id,
      deletedNodes: purgeRes.purgedNodes,
      deletedBlobs: purgeRes.deletedBlobs,
      deletedMessages: purgeRes.deletedMessages,
    });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

v1.post("/v1/files/:id/share", authApiKey("create_share"), async (req, res) => {
  try {
    const node = await loadScopedV1File(req, res);
    if (!node) return;

    const { replaceExisting = false, expiresInSec = null } = req.body || {};
    if (replaceExisting) {
      await Share.updateMany(
        { file_id: node.id, revoked_at: null },
        { $set: { revoked_at: now() } }
      );
    }

    const shareId = await createShare(node.id, {
      createdByKeyId: req.apiKey.id,
      expiresInSec,
    });
    await syncDerivedShares(node.id);
    const shareDoc = await Share.findOne({ id: shareId }).lean();
    res.status(201).json({
      ok: true,
      share: formatShare(req, shareDoc, node.name, node.mime),
    });
  } catch (e) {
    bad(res, e.status || 500, e.message);
  }
});

v1.delete("/v1/shares/:id", authApiKey("create_share"), async (req, res) => {
  try {
    const share = await Share.findOne({ id: req.params.id, revoked_at: null }).lean();
    if (!share) return bad(res, 404, "Share link not found");

    const fileNode = await getNode(share.file_id);
    if (fileNode?.owner_id && fileNode.owner_id !== req.apiUser.id) {
      return bad(res, 403, "Forbidden");
    }
    if (fileNode) {
      const checkRootId = fileNode.source_file_id || fileNode.id;
      const insideRoot = await isNodeInsideRoot(checkRootId, req.apiKey.root_folder_id);
      if (!insideRoot) {
        return bad(res, 403, "Share link is outside API key root folder");
      }
    }

    const result = await revokeShare(req.params.id, req.apiUser.id);
    if (!result.ok) {
      return bad(res, result.status, result.status === 403 ? "Forbidden" : "Share link not found");
    }
    res.json({ ok: true, shareId: req.params.id });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

v1.post("/v1/files/:id/retry-processing", authApiKey("upload"), async (req, res) => {
  try {
    const node = await loadScopedV1File(req, res);
    if (!node) return;
    if (!isVideoFile(node.name, node.mime)) {
      return bad(res, 400, "File is not a supported video type");
    }

    const existing = await getVideoJobByFileId(node.id);
    if (existing && ["queued", "probing", "splitting", "uploading"].includes(existing.status)) {
      return res.json({ ok: true, processing: formatProcessingStatus(req, existing) });
    }

    const generatePostingCopy =
      typeof req.body?.generatePostingCopy === "boolean"
        ? req.body.generatePostingCopy
        : existing?.generate_posting_copy ?? null;

    let callbackUrl = existing?.callback_url || null;
    if (req.body?.callbackUrl !== undefined) {
      callbackUrl = req.body.callbackUrl
        ? validatePublicHttpUrl(req.body.callbackUrl, "callbackUrl")
        : null;
    }

    let updatedJob;
    if (existing) {
      updatedJob = await VideoJob.findOneAndUpdate(
        { id: existing.id },
        {
          $set: {
            status: "queued",
            attempts: 0,
            error: null,
            locked_by: null,
            locked_at: null,
            lease_expires_at: null,
            callback_url: callbackUrl,
            generate_posting_copy: generatePostingCopy,
            updated_at: now(),
          },
        },
        { returnDocument: "after" }
      ).lean();
    } else {
      updatedJob = await maybeCreateVideoJob(node, req.apiKey.id, {
        sourceSha256: node.hash || null,
        callbackUrl,
        generatePostingCopy,
      });
    }

    res.status(202).json({
      ok: true,
      processing: formatProcessingStatus(req, updatedJob),
    });
  } catch (e) {
    bad(res, e.status || 500, e.message);
  }
});
