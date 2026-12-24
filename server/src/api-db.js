import crypto from "node:crypto";
import path from "node:path";
import {
  now, uid, getNode, isAncestor, createFolderNode, Node,
  ApiKey, ApiKeyDailyUsage, ApiKeyBlob, UploadSession, UploadSessionPart, VideoJob,
} from "./db.js";

const EXT_MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".json": "application/json",
  ".zip": "application/zip",
};

const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|avi|ts|mts|m2ts|3gp|flv|wmv)$/i;

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Infer a concrete MIME type from filename when missing or generic. */
export function inferMime(filename, declaredMime) {
  const cleanDeclared = String(declaredMime || "").split(";")[0].trim().toLowerCase();
  if (cleanDeclared && cleanDeclared !== "application/octet-stream") {
    return cleanDeclared;
  }
  const ext = path.extname(String(filename || "")).toLowerCase();
  return EXT_MIME[ext] || cleanDeclared || "application/octet-stream";
}

export function isVideoFile(filename, mime) {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("video/")) return true;
  return VIDEO_EXT_RE.test(String(filename || ""));
}

/** Strip directory separators and control characters from a user-provided filename. */
export function sanitizeFileName(rawName) {
  const base = String(rawName || "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[/\\]/g, "_")
    .trim();
  if (!base || base === "." || base === "..") return null;
  return base.slice(0, 240);
}

/** Validate a relative folderPath under a key's root folder. */
export function validateSafeFolderPath(folderPath) {
  if (folderPath === undefined || folderPath === null || folderPath === "") {
    return [];
  }
  if (typeof folderPath !== "string") {
    throw Object.assign(new Error("folderPath must be a string"), { status: 400 });
  }
  if (/[\x00-\x1f\x7f]/.test(folderPath)) {
    throw Object.assign(new Error("folderPath contains invalid control characters"), { status: 400 });
  }
  if (folderPath.includes("\\") || folderPath.startsWith("/") || folderPath.includes("..")) {
    throw Object.assign(new Error("folderPath cannot escape root folder"), { status: 400 });
  }
  const trimmed = folderPath.replace(/\/+$/, "");
  if (!trimmed) return [];
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.length > 120) {
      throw Object.assign(new Error("folderPath contains an invalid segment"), { status: 400 });
    }
  }
  return segments;
}

const folderResolveLocks = new Map();

async function withFolderLock(lockKey, fn) {
  const prev = folderResolveLocks.get(lockKey) || Promise.resolve();
  let release;
  const next = new Promise((r) => (release = r));
  const tail = prev.then(() => next).catch(() => next);
  folderResolveLocks.set(lockKey, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (folderResolveLocks.get(lockKey) === tail) {
      folderResolveLocks.delete(lockKey);
    }
  }
}

/** Find folderPath under rootFolderId, making missing folders. With create: false, null when one is missing. */
export async function resolveFolderPathUnderRoot({ rootFolderId, folderPath, ownerId, create = true }) {
  const rootFolder = await getNode(rootFolderId);
  if (!rootFolder || rootFolder.type !== "folder" || rootFolder.deleted_at) {
    throw Object.assign(new Error("API key root folder no longer exists"), { status: 400 });
  }
  if (rootFolder.id !== "root" && rootFolder.owner_id && rootFolder.owner_id !== ownerId) {
    throw Object.assign(new Error("API key root folder access denied"), { status: 403 });
  }

  const segments = validateSafeFolderPath(folderPath);
  let currentId = rootFolder.id;

  for (const seg of segments) {
    currentId = await withFolderLock(`${ownerId || "sys"}:${currentId}:${seg}`, async () => {
      const existing = await Node.findOne({
        parent_id: currentId,
        type: "folder",
        name: seg,
        deleted_at: null,
        $or: [{ owner_id: ownerId }, { owner_id: null }],
      }).lean();
      if (existing) {
        return existing.id;
      }
      if (!create) return null;
      try {
        const created = await createFolderNode({
          parentId: currentId,
          name: seg,
          ownerId,
        });
        return created.node.id;
      } catch (err) {
        if (err?.code === 11000) {
          const raced = await Node.findOne({
            parent_id: currentId,
            type: "folder",
            name: seg,
            deleted_at: null,
            owner_id: ownerId,
          }).lean();
          if (raced) return raced.id;
        }
        throw err;
      }
    });
    if (!currentId) return null;
  }

  return currentId;
}

export async function isNodeInsideRoot(nodeId, rootFolderId) {
  if (!rootFolderId || rootFolderId === "root") return true;
  return isAncestor(rootFolderId, nodeId);
}

/* ==========================================================================
   API KEYS
   ========================================================================== */

const ALLOWED_SCOPES = new Set(["upload", "read", "create_share"]);

export async function createApiKey({ userId, name, scopes, rootFolderId, rootFolderPath }) {
  const cleanName = String(name || "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80);
  if (!cleanName) {
    throw Object.assign(new Error("API key name is required"), { status: 400 });
  }

  const requestedScopes = Array.isArray(scopes) && scopes.length ? scopes : ["upload", "read", "create_share"];
  const validScopes = [...new Set(requestedScopes.filter((s) => ALLOWED_SCOPES.has(s)))];
  if (validScopes.length === 0) {
    throw Object.assign(new Error("At least one valid scope (upload, read, create_share) is required"), { status: 400 });
  }

  let resolvedRootId = "root";
  let displayRootPath = "/";
  if (rootFolderId && rootFolderId !== "root") {
    const folder = await getNode(rootFolderId);
    if (!folder || folder.type !== "folder" || folder.deleted_at) {
      throw Object.assign(new Error("Selected root folder not found"), { status: 404 });
    }
    if (folder.owner_id && folder.owner_id !== userId) {
      throw Object.assign(new Error("Root folder does not belong to you"), { status: 403 });
    }
    resolvedRootId = folder.id;
    displayRootPath = folder.name;
  } else if (rootFolderPath && String(rootFolderPath).trim()) {
    const segments = validateSafeFolderPath(String(rootFolderPath).trim().replace(/^\/+/, ""));
    resolvedRootId = await resolveFolderPathUnderRoot({
      rootFolderId: "root",
      folderPath: segments.join("/"),
      ownerId: userId,
    });
    displayRootPath = segments.length ? `/${segments.join("/")}` : "/";
  }

  // Generate 32+ random bytes
  const rawKey = `tm_live_${crypto.randomBytes(32).toString("base64url")}`;
  const doc = await new ApiKey({
    id: uid(),
    user_id: userId,
    name: cleanName,
    key_prefix: rawKey.slice(0, 12),
    key_last4: rawKey.slice(-4),
    key_hash: sha256Hex(rawKey),
    scopes: validScopes,
    root_folder_id: resolvedRootId,
    root_folder_path: displayRootPath,
    created_at: now(),
    last_used_at: null,
    revoked_at: null,
  }).save();

  return {
    rawKey,
    apiKey: formatApiKey(doc),
  };
}

export function formatApiKey(doc) {
  return {
    id: doc.id,
    name: doc.name,
    prefix: doc.key_prefix,
    last4: doc.key_last4,
    scopes: doc.scopes,
    rootFolderId: doc.root_folder_id,
    rootFolderPath: doc.root_folder_path,
    createdAt: doc.created_at,
    lastUsedAt: doc.last_used_at,
    revokedAt: doc.revoked_at,
  };
}

export async function listApiKeys(userId) {
  const rows = await ApiKey.find({ user_id: userId }).sort({ created_at: -1 }).lean();
  return rows.map(formatApiKey);
}

export async function revokeApiKey(id, userId) {
  const existing = await ApiKey.findOne({ id, user_id: userId }).lean();
  if (!existing) return null;
  if (!existing.revoked_at) {
    await ApiKey.updateOne({ id, user_id: userId }, { $set: { revoked_at: now() } });
  }
  return formatApiKey(await ApiKey.findOne({ id }).lean());
}

export async function findApiKeyByRawKey(rawKey) {
  if (!rawKey || !rawKey.startsWith("tm_")) return null;
  return ApiKey.findOne({ key_hash: sha256Hex(rawKey) }).lean();
}

export async function touchApiKeyLastUsed(keyId) {
  await ApiKey.updateOne({ id: keyId }, { $set: { last_used_at: now() } }).catch(() => {});
}

export function utcDayString(ts = now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

export async function getDailyBytesUsed(keyId) {
  const row = await ApiKeyDailyUsage.findOne({ key_id: keyId, day_utc: utcDayString() }).lean();
  return row?.bytes_uploaded || 0;
}

export async function addDailyBytesUsed(keyId, bytes) {
  if (!bytes || bytes <= 0) return;
  const t = now();
  await ApiKeyDailyUsage.findOneAndUpdate(
    { key_id: keyId, day_utc: utcDayString(t) },
    { $inc: { bytes_uploaded: bytes }, $set: { updated_at: t } },
    { upsert: true }
  );
}

/* ==========================================================================
   SCOPED DEDUP BLOBS
   ========================================================================== */

export async function findApiKeyBlob(userId, apiKeyId, sha256, size) {
  if (!sha256 || !size) return null;
  return ApiKeyBlob.findOne({ user_id: userId, api_key_id: apiKeyId, sha256, size }).lean();
}

export async function saveApiKeyBlob({ userId, apiKeyId, sha256, size, blobId }) {
  if (!sha256 || !size || !blobId) return;
  await ApiKeyBlob.findOneAndUpdate(
    { user_id: userId, api_key_id: apiKeyId, sha256, size },
    { $setOnInsert: { user_id: userId, api_key_id: apiKeyId, sha256, size, blob_id: blobId, created_at: now() } },
    { upsert: true }
  ).catch(() => {});
}

/* ==========================================================================
   UPLOAD SESSIONS & VIDEO JOBS
   ========================================================================== */

export async function countActiveSessionsForKey(apiKeyId) {
  const t = now();
  const activeWindowCutoff = t - 30 * 60 * 1000;
  return UploadSession.countDocuments({
    api_key_id: apiKeyId,
    status: { $in: ["active", "finalizing"] },
    expires_at: { $gt: t },
    updated_at: { $gt: activeWindowCutoff },
  });
}

export async function getReservedSessionBytesForKey(apiKeyId) {
  const rows = await UploadSession.find(
    {
      api_key_id: apiKeyId,
      status: { $in: ["active", "finalizing"] },
      expires_at: { $gt: now() },
    },
    { size: 1 }
  ).lean();
  return rows.reduce((sum, r) => sum + (Number(r.size) || 0), 0);
}

export async function createUploadSessionRecord(data) {
  const doc = await new UploadSession(data).save();
  return doc.toObject();
}

export async function getUploadSession(sessionId) {
  return UploadSession.findOne({ id: sessionId }).lean();
}

export async function upsertUploadSessionPart({ sessionId, idx, size, partHash }) {
  await UploadSessionPart.findOneAndUpdate(
    { session_id: sessionId, idx },
    { $set: { session_id: sessionId, idx, size, part_hash: partHash, uploaded_at: now() } },
    { upsert: true }
  );
}

export async function listUploadSessionParts(sessionId) {
  return UploadSessionPart.find({ session_id: sessionId })
    .select("idx size part_hash uploaded_at")
    .sort({ idx: 1 })
    .lean();
}

export async function enqueueVideoJob({
  fileId,
  userId,
  apiKeyId = null,
  sourceSize,
  sourceSha256 = null,
  callbackUrl = null,
  generatePostingCopy = null,
  status = "queued",
  error = null,
}) {
  const t = now();
  const doc = await VideoJob.findOneAndUpdate(
    { file_id: fileId },
    {
      $setOnInsert: {
        id: uid(),
        file_id: fileId,
        user_id: userId,
        api_key_id: apiKeyId,
        source_size: sourceSize,
        source_sha256: sourceSha256,
        callback_url: callbackUrl,
        generate_posting_copy: generatePostingCopy,
        status,
        error,
        created_at: t,
        updated_at: t,
      },
    },
    { upsert: true, new: true }
  ).lean();
  return doc;
}

export async function getVideoJobByFileId(fileId) {
  return VideoJob.findOne({ file_id: fileId }).lean();
}

export async function claimNextVideoJob(workerId, leaseMs = 10 * 60 * 1000) {
  const t = now();
  // M13: Fail jobs whose active lease expired after exceeding max retries
  await VideoJob.updateMany(
    {
      status: { $in: ["probing", "splitting", "uploading"] },
      lease_expires_at: { $lt: t },
      $expr: { $gt: ["$attempts", "$max_retries"] },
    },
    {
      $set: {
        status: "failed",
        error: "Video processing failed after maximum retries (worker lease expired)",
        locked_by: null,
        lease_expires_at: null,
        updated_at: t,
      },
    }
  ).catch(() => {});

  return VideoJob.findOneAndUpdate(
    {
      $expr: { $lte: ["$attempts", "$max_retries"] },
      $or: [
        { status: "queued" },
        {
          status: { $in: ["probing", "splitting", "uploading"] },
          lease_expires_at: { $lt: t },
        },
      ],
    },
    {
      $set: {
        status: "probing",
        locked_by: workerId,
        locked_at: t,
        lease_expires_at: t + leaseMs,
        updated_at: t,
        started_at: t,
      },
      $inc: { attempts: 1 },
    },
    { sort: { created_at: 1 }, new: true }
  ).lean();
}

export async function renewVideoJobLease(jobId, workerId, leaseMs = 10 * 60 * 1000) {
  const t = now();
  await VideoJob.updateOne(
    { id: jobId, locked_by: workerId },
    { $set: { lease_expires_at: t + leaseMs, updated_at: t } }
  );
}
