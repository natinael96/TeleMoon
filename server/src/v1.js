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
  now, uid, getNode, createFileNode, createShare, revokeShare,
  ApiKey, Chunk, Node, Share, UploadSession, UploadSessionPart, User, VideoJob,
} from "./db.js";
import {
  addDailyBytesUsed, countActiveSessionsForKey, createApiKey,
  createUploadSessionRecord, enqueueVideoJob, findApiKeyBlob, getDailyBytesUsed,
  getUploadSession, getVideoJobByFileId, inferMime, isNodeInsideRoot,
  isVideoFile, listApiKeys, listUploadSessionParts, resolveFolderPathUnderRoot,
  revokeApiKey, sanitizeFileName, saveApiKeyBlob, sha256Hex,
  upsertUploadSessionPart,
} from "./api-db.js";
import { authApiKey, authUploadTicket, requireAdmin, requireSessionAuth } from "./auth.js";
import { checkBinaries, getDiskStats } from "./ffmpeg.js";
import { deleteMessages, normalizeChannelRef, sendDocument, tg } from "./telegram.js";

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

async function getUserPeer(userId) {
  if (!userId) {
    if (tg.channel) return tg.channel;
    throw new Error("No Telegram channel connected");
  }
  const u = await User.findOne({ id: userId }, { channel_id: 1 }).lean();
  if (!u || !u.channel_id) {
    if (tg.channel) return tg.channel;
    throw new Error("No Telegram channel connected");
  }
  const parsed = normalizeChannelRef(u.channel_id);
  const cid =
    parsed.type === "id" || parsed.type === "username"
      ? parsed.ref
      : String(u.channel_id).trim();
  if (/^-?\d+$/.test(cid)) return bigInt(cid);
  return cid;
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

async function maybeCreateVideoJob(node, apiKeyId) {
  if (!isVideoFile(node.name, node.mime)) return null;
  if (node.size > cfg.videoProcessMaxBytes) {
    return enqueueVideoJob({
      fileId: node.id,
      userId: node.owner_id,
      apiKeyId,
      sourceSize: node.size,
      status: "too_large",
      error: "Too large to process on this host",
    });
  }
  const bins = await checkBinaries();
  if (!bins.ffmpeg.available || !bins.ffprobe.available) {
    return enqueueVideoJob({
      fileId: node.id,
      userId: node.owner_id,
      apiKeyId,
      sourceSize: node.size,
      status: "unavailable",
      error: "Video processing unavailable (ffmpeg/ffprobe missing)",
    });
  }
  return enqueueVideoJob({
    fileId: node.id,
    userId: node.owner_id,
    apiKeyId,
    sourceSize: node.size,
    status: "queued",
  });
}

function formatProcessingStatus(req, job) {
  if (!job) return { status: "none", error: null, probe: null, poster: null, parts: [] };
  return {
    status: job.status,
    error: job.error || null,
    probe: job.probe || null,
    poster: job.poster?.share_id
      ? {
          shareId: job.poster.share_id,
          url: buildShareUrl(req, job.poster.share_id, job.poster.filename || "poster.jpg"),
          size: job.poster.size,
        }
      : null,
    parts: (job.parts || []).map((p) => ({
      idx: p.idx,
      filename: p.filename,
      size: p.size,
      durationSec: p.durationSec ?? null,
      shareId: p.share_id,
      url: buildShareUrl(req, p.share_id, p.filename),
    })),
  };
}

async function finalizeUploadSession(sessionId) {
  const session = await getUploadSession(sessionId);
  if (!session) throw Object.assign(new Error("Upload session not found"), { status: 404 });

  const dir = sessionDir(session.id);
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
    const peer = await getUserPeer(session.user_id);
    const storageChunkSize = Math.min(cfg.chunkBytes, cfg.partMaxBytes);
    const chunkCount = session.size === 0 ? 0 : Math.ceil(session.size / storageChunkSize);
    const uploadedChunks = [];

    try {
      for (let c = 0; c < chunkCount; c++) {
        const offset = c * storageChunkSize;
        const len = Math.min(storageChunkSize, session.size - offset);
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

        const msgId = await sendDocument(chunkPath, chunkName, caption, peer);
        await fsp.rm(chunkPath, { force: true }).catch(() => {});

        const chunkMeta = { idx: c, msg_id: msgId, size: len };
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
      const fresh = await getUploadSession(session.id);
      const sentIds = (fresh?.sent_chunks || []).map((c) => c.msg_id).filter(Boolean);
      if (sentIds.length) {
        try {
          await deleteMessages(sentIds, peer);
        } catch (_) {}
      }
      await UploadSession.updateOne(
        { id: session.id },
        { $set: { status: "failed", error: err.message, sent_chunks: [], updated_at: now() } }
      );
      throw err;
    }
  }

  const apiKeyDoc = await ApiKey.findOne({ id: session.api_key_id }).lean();
  let shareId = null;
  if (apiKeyDoc?.scopes?.includes("create_share")) {
    shareId = await createShare(node.id, { createdByKeyId: session.api_key_id });
  }

  const videoJob = await maybeCreateVideoJob(node, session.api_key_id);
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

  return { node, shareId, videoJob, serverHash, dedup: Boolean(existingKeyBlob) };
}

async function cleanupSingleSession(session, newStatus = "aborted", errorMsg = null) {
  const dir = sessionDir(session.id);
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  const msgIds = (session.sent_chunks || []).map((c) => c.msg_id).filter(Boolean);
  if (msgIds.length > 0 && tg.client) {
    try {
      const peer = await getUserPeer(session.user_id);
      await deleteMessages(msgIds, peer);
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

/** Cleanup abandoned sessions (>24h expired) and any leftover parts or Telegram chunks. */
export async function cleanupAbandonedUploadSessions() {
  const cutoff = now();
  const expired = await UploadSession.find({
    status: { $in: ["active", "finalizing"] },
    expires_at: { $lt: cutoff },
  }).lean();

  let cleaned = 0;
  for (const session of expired) {
    await cleanupSingleSession(session, "expired", "Session expired after 24 hours");
    cleaned++;
  }
  return { cleaned };
}

export const v1 = Router();

/* ==========================================================================
   SESSION-ONLY API KEY MANAGEMENT & SHARE REVOCATION
   ========================================================================== */

v1.use("/api-keys", strictCorsMiddleware);
v1.use("/shares", strictCorsMiddleware);
v1.use("/admin", strictCorsMiddleware);
v1.use("/v1/upload-sessions", strictCorsMiddleware);
v1.use("/v1/files", strictCorsMiddleware);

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

v1.delete("/shares/:id", requireSessionAuth, async (req, res) => {
  const result = await revokeShare(req.params.id, req.user.id);
  if (!result.ok) {
    return bad(res, result.status, result.status === 403 ? "Forbidden" : "Share link not found");
  }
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

/* ==========================================================================
   V1 RESUMABLE UPLOAD SESSIONS (CORS-SCOPED + TICKET-BOUND)
   ========================================================================== */

v1.post("/v1/upload-sessions", authApiKey("upload"), async (req, res) => {
  try {
    const { name, size, mime, folderPath, hash } = req.body || {};
    const cleanName = sanitizeFileName(name);
    if (!cleanName) return bad(res, 400, "Valid filename is required");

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

    const dailyUsed = await getDailyBytesUsed(req.apiKey.id);
    if (dailyUsed + fileSize > cfg.apiKeyMaxBytesPerDay) {
      return bad(res, 429, "Daily upload byte quota reached for this API key");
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
  return authApiKey("upload")(req, res, async () => {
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
    const s = req.uploadSession;
    const parts = await listUploadSessionParts(s.id);
    let ticketExpiresAt = s.ticket_expires_at;
    if (s.status === "active" || s.status === "finalizing") {
      ticketExpiresAt = now() + 30 * 60 * 1000;
      await UploadSession.updateOne(
        { id: s.id },
        { $set: { ticket_expires_at: ticketExpiresAt, updated_at: now() } }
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
        const sh = await Share.findOne({ id: s.share_id, revoked_at: null }).lean();
        if (sh) {
          share = { id: sh.id, url: buildShareUrl(req, sh.id, node?.name || s.name) };
        }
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
  if (s.status !== "active") {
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
        received += chunk.length;
        if (received > expectedSize || received > cfg.uploadPartBytes) {
          abortedOversize = true;
          req.destroy();
          ws.destroy();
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
      { id: s.id },
      { $set: { ticket_expires_at: ticketExpiresAt, updated_at: now() } }
    );

    res.json({ idx, size: received, partHash: computedHash, ticketExpiresAt });
  } catch (e) {
    await fsp.rm(tmpFile, { force: true }).catch(() => {});
    if (abortedOversize) return bad(res, 413, e.message);
    bad(res, e.status || 500, e.message);
  }
});

v1.post("/v1/upload-sessions/:id/complete", authUploadTicket, async (req, res) => {
  const s = req.uploadSession;
  if (s.status === "completed") {
    const node = await getNode(s.file_id);
    const job = s.file_id ? await getVideoJobByFileId(s.file_id) : null;
    const shareObj = s.share_id
      ? { id: s.share_id, url: buildShareUrl(req, s.share_id, node?.name || s.name) }
      : null;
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
  if (s.status !== "active") {
    return bad(res, 409, `Session is ${s.status}`);
  }

  const preferAsync =
    String(req.headers.prefer || "").toLowerCase().includes("respond-async") ||
    req.query.async === "1";

  const claimed = await UploadSession.findOneAndUpdate(
    { id: s.id, status: "active" },
    { $set: { status: "finalizing", updated_at: now() } },
    { new: true }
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
      share: result.shareId
        ? { id: result.shareId, url: buildShareUrl(req, result.shareId, result.node.name) }
        : null,
      processing: formatProcessingStatus(req, result.videoJob),
    });
  } catch (e) {
    if (e.status === 400) {
      await UploadSession.updateOne(
        { id: s.id, status: "finalizing" },
        { $set: { status: "active", updated_at: now() } }
      ).catch(() => {});
    }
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
  const rawNameHeader = req.headers["x-file-name"] || req.headers["x-filename"] || "";
  let decodedName = String(rawNameHeader);
  try {
    decodedName = decodeURIComponent(decodedName);
  } catch (_) {}
  const cleanName = sanitizeFileName(decodedName);
  if (!cleanName) {
    return bad(res, 400, "X-File-Name header is required");
  }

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

  const rawFolderPath = req.headers["x-folder-path"] ? String(req.headers["x-folder-path"]) : "";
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
        received += chunk.length;
        if (received > cfg.directUploadMaxBytes) {
          exceeded = true;
          req.destroy();
          ws.destroy();
          return reject(
            Object.assign(
              new Error(
                `Direct upload limit is ${cfg.directUploadMaxBytes} bytes. Use /api/v1/upload-sessions for larger files.`
              ),
              { status: 413 }
            )
          );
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
      const parts = [];
      if (received > 0) {
        const caption = `tm1;f=${cleanName.slice(0, 200)};p=1/1\n📁 ${cleanName}`;
        const msgId = await sendDocument(tmpPath, cleanName, caption, peer);
        parts.push({ msg_id: msgId, size: received });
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
      shareId = await createShare(node.id, { createdByKeyId: req.apiKey.id });
    }
    const videoJob = await maybeCreateVideoJob(node, req.apiKey.id);
    await addDailyBytesUsed(req.apiKey.id, received);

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
      share: shareId ? { id: shareId, url: buildShareUrl(req, shareId, node.name) } : null,
      processing: formatProcessingStatus(req, videoJob),
    });
  } catch (e) {
    if (exceeded) return bad(res, 413, e.message);
    bad(res, e.status || 500, e.message);
  } finally {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
});

/* ==========================================================================
   V1 FILE & VIDEO PROCESSING STATUS (SCOPED TO KEY ROOT FOLDER)
   ========================================================================== */

v1.get("/v1/files/:id", authApiKey("upload"), async (req, res) => {
  try {
    const node = await getNode(req.params.id);
    if (!node || node.type !== "file" || node.deleted_at) {
      return bad(res, 404, "File not found");
    }
    if (node.owner_id && node.owner_id !== req.apiUser.id) {
      return bad(res, 403, "Forbidden");
    }
    const insideRoot = await isNodeInsideRoot(node.id, req.apiKey.root_folder_id);
    if (!insideRoot) {
      return bad(res, 403, "File is outside API key root folder");
    }

    const [job, share] = await Promise.all([
      getVideoJobByFileId(node.id),
      Share.findOne({ file_id: node.id, revoked_at: null }).sort({ created_at: -1 }).lean(),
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
      share: share ? { id: share.id, url: buildShareUrl(req, share.id, node.name) } : null,
      processing: formatProcessingStatus(req, job),
    });
  } catch (e) {
    bad(res, 500, e.message);
  }
});
