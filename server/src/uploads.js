/**
 * Upload pipeline for the web app, drop links and the Flutter app.
 *
 * Clients send small parts (cfg.uploadPartBytes). Each part is written straight to its offset
 * inside a larger "chunk" file on disk. When every part of a chunk has arrived the chunk goes to
 * Telegram in the background as one message and its file is deleted, so the disk only ever holds
 * the chunks in flight, not the whole upload.
 *
 * Part rows (UploadPart) say what has arrived; Upload.sent_chunks says what is in Telegram.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import bigInt from "big-integer";
import { cfg } from "./config.js";
import {
  now, uid, cleanName, createFileNode, findVerifiedBlob, getNode, getUserChannelId,
  incrementDropLinkUploadCount, Upload, UploadPart,
} from "./db.js";
import { isVideoFile } from "./api-db.js";
import { getDiskStats } from "./ffmpeg.js";
import { record } from "./activity.js";
import { encryptionOn } from "./crypt.js";
import { emitSyncChange } from "./sync.js";
import { deleteMessages, normalizeChannelRef, sendDocument, tg } from "./telegram.js";
import { maybeCreateVideoJob, resetVideoJob } from "./video-jobs.js";

const DISK_MARGIN = 64 * 1024 * 1024;
const MIN_CHUNK = 64 * 1024 * 1024;
const OPEN_STATES = ["active", "failed"];
/** Pause the client once this many finished chunks are waiting on Telegram. */
const MAX_WAITING_CHUNKS = 2;

const httpError = (status, message, code, extra) =>
  Object.assign(new Error(message), { status, code, ...extra });

const uploadDir = (id) =>
  path.join(cfg.tmpDir, "uploads", String(id).replace(/[^a-zA-Z0-9_-]/g, "_"));
const chunkPath = (id, c) => path.join(uploadDir(id), `chunk_${c}.bin`);
const exists = (p) => fsp.access(p).then(() => true, () => false);

function peerRef(channelId) {
  const parsed = normalizeChannelRef(channelId);
  const cid =
    parsed.type === "id" || parsed.type === "username" ? parsed.ref : String(channelId).trim();
  return /^-?\d+$/.test(cid) ? bigInt(cid) : cid;
}

/* ------------------------------------------------------------ geometry */

const partCount = (up) => Math.ceil(up.size / up.part_size);
const chunkCount = (up) => Math.ceil(up.size / up.chunk_size);
const partsPerChunk = (up) => up.chunk_size / up.part_size;
const partSizeAt = (up, idx) => Math.min(up.part_size, up.size - idx * up.part_size);
const chunkSizeAt = (up, c) => Math.min(up.chunk_size, up.size - c * up.chunk_size);
const isSent = (up, c) => (up.sent_chunks || []).some((s) => s.idx === c);

function chunkParts(up, c) {
  const first = c * partsPerChunk(up);
  const last = Math.min(first + partsPerChunk(up), partCount(up));
  return Array.from({ length: last - first }, (_, i) => first + i);
}

/** Chunks whose parts have all arrived but which are not in Telegram yet. */
function readyChunks(up, received) {
  const out = [];
  for (let c = 0; c < chunkCount(up); c++) {
    if (!isSent(up, c) && chunkParts(up, c).every((i) => received.has(i))) out.push(c);
  }
  return out;
}

async function receivedSet(id) {
  const rows = await UploadPart.find({ upload_id: id }, { idx: 1 }).lean();
  return new Set(rows.map((r) => r.idx));
}

/* ------------------------------------------------------------- creation */

export async function createUpload(fields) {
  if (!Number.isSafeInteger(fields.size) || fields.size < 0) throw httpError(400, "size must be a whole number of bytes");
  if (fields.size > cfg.maxUploadBytes) throw httpError(413, `File exceeds the maximum upload size (${cfg.maxUploadBytes} bytes)`, "TOO_LARGE");
  fields = { ...fields, name: cleanName(fields.name) || "file" };
  const partSize = Math.min(cfg.uploadPartBytes, cfg.chunkBytes);
  let chunkSize = Math.floor(cfg.chunkBytes / partSize) * partSize;

  const disk = await getDiskStats(cfg.tmpDir).catch(() => null);
  const copies = encryptionOn() ? 2 : 1; // plus the encrypted copy being sent
  const lacksRoom = () => disk?.totalBytes > 0 && fields.size > 0 && disk.freeBytes < Math.min(fields.size, chunkSize) * copies + DISK_MARGIN;
  if (lacksRoom()) {
    // A small disk gets smaller messages instead of a refusal. While one is being sent, the next ones arrive.
    const room = (disk.freeBytes - DISK_MARGIN) / (copies + MAX_WAITING_CHUNKS);
    if (room >= MIN_CHUNK) chunkSize = Math.min(chunkSize, Math.floor(room / partSize) * partSize);
  }
  if (lacksRoom()) {
    throw httpError(507, "The server is low on temporary disk space for this upload", "DISK_FULL");
  }

  const t = now();
  const doc = await new Upload({
    ...fields,
    id: uid(),
    part_size: partSize,
    chunk_size: chunkSize,
    status: "active",
    created_at: t,
    updated_at: t,
  }).save();
  // `chunkSize` is what clients slice by. It is the small part size, not the Telegram message size.
  return { id: doc.id, chunkSize: partSize, totalParts: Math.ceil(fields.size / partSize), dedup: false };
}

/* ---------------------------------------------------------------- parts */

const inflight = new Map(); // "<upload>:<idx>" -> { req, done }
const dirLocks = new Map(); // upload id -> promise chain

async function withDirLock(id, fn) {
  const prev = dirLocks.get(id) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  dirLocks.set(id, tail);
  try {
    return await run;
  } finally {
    if (dirLocks.get(id) === tail) dirLocks.delete(id);
  }
}

/** Make sure the chunk file exists. If it vanished (e.g. redeploy wiped the disk), forget its parts. */
function ensureChunkFile(up, c) {
  return withDirLock(up.id, async () => {
    const file = chunkPath(up.id, c);
    if (await exists(file)) return file;
    await UploadPart.deleteMany({ upload_id: up.id, idx: { $in: chunkParts(up, c) } });
    await fsp.mkdir(uploadDir(up.id), { recursive: true });
    await fsp.writeFile(file, "");
    return file;
  });
}

/** Store one part from the request body. Safe to retry: a newer attempt replaces a stalled one. */
export async function receivePart(req, up) {
  if (!up.part_size) throw httpError(409, "This upload started on an older version; please start it again", "UPLOAD_OUTDATED");
  if (!OPEN_STATES.includes(up.status)) throw httpError(409, `Upload is ${up.status}, cannot accept parts`, "UPLOAD_CLOSED");
  if (up.size === 0) return { size: 0, throttle: false }; // some clients send one empty part

  if (!/^\d+$/.test(req.params.idx)) throw httpError(400, "part index out of range");
  const idx = Number(req.params.idx);
  if (idx >= partCount(up)) throw httpError(400, "part index out of range");

  const expected = partSizeAt(up, idx);
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared !== expected) {
    throw httpError(declared > expected ? 413 : 400, `Part ${idx} must be ${expected} bytes, got ${declared}`, "PART_SIZE");
  }
  const claimed = String(req.headers["x-part-sha256"] || req.headers["x-part-hash"] || "").trim().toLowerCase();

  const key = `${up.id}:${idx}`;
  for (let prior; (prior = inflight.get(key)); ) {
    prior.req.destroy();
    await prior.done;
  }
  let release;
  inflight.set(key, { req, done: new Promise((r) => { release = r; }) });

  try {
    const c = Math.floor(idx / partsPerChunk(up));
    const fresh = await Upload.findOne({ id: up.id }).lean();
    if (!fresh) throw httpError(404, "upload not found");
    let row = null;
    if (isSent(fresh, c)) {
      row = { size: expected, part_hash: claimed || null };
    } else {
      const file = await ensureChunkFile(fresh, c);
      row = await UploadPart.findOne({ upload_id: up.id, idx }).lean();
      if (row && claimed && row.part_hash !== claimed) {
        throw httpError(409, `Part ${idx} was already stored with different content`, "PART_CONFLICT");
      }
      if (!row) row = await writePart(req, fresh, idx, c, file, expected, claimed);
    }

    // A failed upload becomes active again as soon as the client resumes it.
    const updated = await Upload.findOneAndUpdate(
      { id: up.id, status: { $in: OPEN_STATES } },
      { $set: { status: "active", error: null, error_code: null, updated_at: now() } },
      { returnDocument: "after" }
    ).lean();
    if (!updated) throw httpError(409, "Upload was cancelled or is already closed", "UPLOAD_CLOSED");

    const waiting = readyChunks(updated, await receivedSet(up.id)).length;
    if (waiting > 0) startFlush(up.id);
    return { size: row.size, partHash: row.part_hash, throttle: waiting >= MAX_WAITING_CHUNKS };
  } finally {
    inflight.delete(key);
    release();
  }
}

async function writePart(req, up, idx, c, file, expected, claimed) {
  const disk = await getDiskStats(cfg.tmpDir).catch(() => null);
  if (disk?.totalBytes > 0 && disk.freeBytes < expected + DISK_MARGIN) {
    throw httpError(507, "The server is low on temporary disk space; try again shortly", "DISK_FULL");
  }

  let received = 0;
  const hasher = crypto.createHash("sha256");
  const meter = new Transform({
    transform(buf, _enc, cb) {
      received += buf.length;
      if (received > expected) return cb(httpError(413, "Part is larger than expected", "PART_SIZE"));
      hasher.update(buf);
      cb(null, buf);
    },
  });
  const start = idx * up.part_size - c * up.chunk_size;
  await pipeline(req, meter, fs.createWriteStream(file, { flags: "r+", start }));
  if (received !== expected) {
    throw httpError(400, `Part ${idx} must be ${expected} bytes, got ${received}`, "PART_SIZE");
  }
  const partHash = hasher.digest("hex");
  if (claimed && claimed !== partHash) {
    throw httpError(422, "Part SHA-256 mismatch", "HASH_MISMATCH", { computed: partHash });
  }
  const row = { upload_id: up.id, idx, size: received, part_hash: partHash };
  await UploadPart.updateOne({ upload_id: up.id, idx }, { $set: row }, { upsert: true });
  return row;
}

/* ------------------------------------------------------ flush to Telegram */

const flushers = new Map(); // upload id -> { promise, again }
const sending = new Map(); // upload id -> { idx, bytes } of the chunk on its way to Telegram

/** Send every ready chunk. One flusher per upload; callers share it. Rejects if Telegram refuses. */
function flush(id) {
  const running = flushers.get(id);
  if (running) {
    running.again = true;
    return running.promise;
  }
  const state = { again: false, promise: null };
  state.promise = (async () => {
    try {
      for (;;) {
        state.again = false;
        const up = await Upload.findOne({ id }).lean();
        if (!up) return;
        const [next] = readyChunks(up, await receivedSet(id));
        if (next !== undefined) await sendChunk(up, next);
        else if (!state.again) return;
      }
    } finally {
      flushers.delete(id);
      sending.delete(id);
    }
  })();
  flushers.set(id, state);
  return state.promise;
}

function startFlush(id) {
  flush(id).catch((e) => markFailed(id, e));
}

async function markFailed(id, e) {
  console.error(`[upload ${id}]`, e.message);
  await Upload.updateOne(
    { id, status: { $ne: "completed" } },
    {
      $set: {
        status: "failed",
        error: e.message || "Upload failed",
        error_code: typeof e.code === "string" ? e.code : null,
        error_current: e.current || null,
        updated_at: now(),
      },
    }
  ).catch(() => {});
}

async function hashFile(file) {
  const hasher = crypto.createHash("sha256");
  for await (const buf of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) hasher.update(buf);
  return hasher.digest("hex");
}

async function sendChunk(up, c) {
  const file = chunkPath(up.id, c);
  const size = chunkSizeAt(up, c);
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat || stat.size !== size) {
    await UploadPart.deleteMany({ upload_id: up.id, idx: { $in: chunkParts(up, c) } });
    throw httpError(409, "Part of this upload was lost on the server; send it again", "MISSING_PARTS");
  }

  const total = chunkCount(up);
  const patch = {};
  if (total === 1) {
    // The whole file is one chunk, so its real hash is cheap to know: verify it and reuse identical content.
    const hash = await hashFile(file);
    if (up.hash && up.hash.toLowerCase() !== hash) {
      throw httpError(422, "File SHA-256 mismatch", "FILE_HASH_MISMATCH");
    }
    patch.server_hash = hash;
  }

  sending.set(up.id, { idx: c, bytes: 0 });
  let sent = { idx: c, size, msg_id: null, channel_id: null };
  const known = patch.server_hash && (await findVerifiedBlob(up.user_id, patch.server_hash, up.size));
  if (!known) {
    const channelId = await getUserChannelId(up.user_id);
    if (!channelId) throw httpError(400, "No Telegram channel linked for this user", "NO_CHANNEL");
    const name = total > 1 ? `${up.name}.part${String(c + 1).padStart(3, "0")}` : up.name;
    const drop = up.drop_code ? `;drop=${up.drop_code}` : "";
    const label = total > 1 ? ` (Part ${c + 1}/${total})` : "";
    const caption = `tm1;f=${up.name.slice(0, 200)};p=${c + 1}/${total}${drop}\n📁 ${up.name}${label}`;
    sent = { ...sent, channel_id: channelId, msg_id: await sendWithRetry(up.id, file, name, caption, peerRef(channelId), (done) => {
      sending.set(up.id, { idx: c, bytes: Math.min(size, Math.round(done * size)) });
    }) };
  }

  const saved = await Upload.updateOne(
    { id: up.id },
    { $push: { sent_chunks: sent }, $set: { ...patch, updated_at: now() } }
  );
  if (saved.matchedCount === 0 && sent.msg_id) {
    await deleteMessages([sent.msg_id], peerRef(sent.channel_id)); // cancelled while sending
  }
  await fsp.rm(file, { force: true }).catch(() => {});
}

async function sendWithRetry(id, file, name, caption, peer, onProgress) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sendDocument(file, name, caption, peer, { onProgress });
    } catch (e) {
      if (attempt >= 3 || !(await Upload.exists({ id }))) throw e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

/* -------------------------------------------------------------- finalize */

const finalizers = new Map(); // upload id -> promise

function finalize(id) {
  let p = finalizers.get(id);
  if (!p) {
    p = doFinalize(id)
      .catch(async (e) => {
        await markFailed(id, e);
        throw e;
      })
      .finally(() => finalizers.delete(id));
    finalizers.set(id, p);
  }
  return p;
}

async function doFinalize(id) {
  await flush(id);
  const up = await Upload.findOne({ id }).lean();
  if (!up) throw httpError(404, "upload not found");
  if (up.status === "completed") return getNode(up.node_id);

  const chunks = [...(up.sent_chunks || [])].sort((a, b) => a.idx - b.idx);
  const bytes = chunks.reduce((s, c) => s + c.size, 0);
  if (chunks.length !== chunkCount(up) || bytes !== up.size) {
    throw httpError(400, `incomplete upload: ${bytes}/${up.size} bytes`, "MISSING_PARTS");
  }

  const known = up.server_hash ? await findVerifiedBlob(up.user_id, up.server_hash, up.size) : null;
  if (!known && chunks.some((c) => !c.msg_id)) {
    // The identical file we meant to reuse was deleted meanwhile, so the bytes are needed after all.
    await UploadPart.deleteMany({ upload_id: id });
    await Upload.updateOne({ id }, { $set: { sent_chunks: [] } });
    throw httpError(409, "Please send this file again", "MISSING_PARTS");
  }

  const { node, cursor } = await createFileNode({
    parentId: up.parent_id,
    name: up.name,
    size: up.size,
    mime: up.mime,
    ownerId: up.user_id,
    parts: chunks,
    blobId: known?.id || null,
    hash: up.server_hash || up.hash,
    skipBlobHashIndex: !up.server_hash, // never trust a client-declared hash for dedup
    clientModifiedAt: up.client_modified_at,
    deviceId: up.device_id,
    replaceNodeId: up.replace_node_id,
    baseVersion: up.base_version,
  });
  await Upload.updateOne(
    { id },
    { $set: { status: "completed", node_id: node.id, sent_chunks: [], error: null, error_code: null, updated_at: now() } }
  );
  await UploadPart.deleteMany({ upload_id: id });
  await fsp.rm(uploadDir(id), { recursive: true, force: true }).catch(() => {});
  if (known) await deleteChunkMessages(chunks);

  if (up.drop_link_id) await incrementDropLinkUploadCount(up.drop_link_id);
  emitSyncChange(up.user_id, cursor);
  await record(up.user_id, up.drop_link_id ? { label: "upload link" } : up.actor_id || up.user_id, up.replace_node_id ? "new_version" : "upload", { node });
  await queueSegments(up, node).catch((e) => console.error("[video job]", e.message));
  return node;
}

/** A video too big for one Telegram message also gets playable MP4 segments, next to the original. */
async function queueSegments(up, node) {
  if (up.replace_node_id) await resetVideoJob(node.id);
  if (chunkCount(up) > 1 && isVideoFile(node.name, node.mime)) {
    await maybeCreateVideoJob(node, null, { generatePostingCopy: false });
  }
}

/** Close the upload. Resolves to the node, or null when `wait` is false and work continues. */
export async function completeUpload(up, { wait = true } = {}) {
  if (!up.part_size) throw httpError(409, "This upload started on an older version; please start it again", "UPLOAD_OUTDATED");
  if (up.status === "completed") return getNode(up.node_id);

  if (up.status !== "finalizing") {
    const missing = await missingParts(up);
    if (missing.length > 0) {
      const total = partCount(up);
      throw httpError(400, `incomplete upload: ${total - missing.length}/${total} parts`, "MISSING_PARTS", { missing });
    }
    await Upload.updateOne(
      { id: up.id, status: { $in: OPEN_STATES } },
      { $set: { status: "finalizing", error: null, error_code: null, updated_at: now() } }
    );
  }
  const done = finalize(up.id);
  if (wait) return done;
  done.catch(() => {}); // recorded on the upload; the client reads it from the status route
  return null;
}

async function missingParts(up) {
  const received = await receivedSet(up.id);
  const missing = [];
  for (let c = 0; c < chunkCount(up); c++) {
    if (isSent(up, c)) continue;
    const onDisk = await exists(chunkPath(up.id, c));
    for (const i of chunkParts(up, c)) if (!onDisk || !received.has(i)) missing.push(i);
  }
  if (missing.length === 0) return missing;
  // A chunk may have reached Telegram (and left the disk) since `up` was read; look again before saying so.
  const latest = await Upload.findOne({ id: up.id }, { sent_chunks: 1 }).lean();
  return missing.filter((i) => !isSent(latest || up, Math.floor(i / partsPerChunk(up))));
}

/* ---------------------------------------------------------- status, abort */

export async function uploadStatus(up) {
  const base = {
    uploadId: up.id,
    name: up.name,
    size: up.size,
    status: up.status || "active",
    error: up.error || null,
    errorCode: up.error_code || null,
    current: up.error_current || null,
  };
  if (up.status === "completed") {
    return { ...base, storedBytes: up.size, missing: [], throttle: false, node: await getNode(up.node_id) };
  }
  if (!up.part_size) return { ...base, status: "failed", errorCode: "UPLOAD_OUTDATED", missing: [], throttle: false };

  const waiting = readyChunks(up, await receivedSet(up.id)).length;
  // After a server restart nothing is running any more, so asking for the status picks the work up again.
  if (up.status === "finalizing") finalize(up.id).catch(() => {});
  else if (up.status === "active" && waiting > 0) startFlush(up.id);

  const storedBytes = (up.sent_chunks || []).reduce((s, c) => s + c.size, 0);
  const current = sending.get(up.id);
  return {
    ...base,
    chunkSize: up.part_size,
    expectedParts: partCount(up),
    missing: up.status === "finalizing" ? [] : await missingParts(up),
    storedBytes,
    savedBytes: storedBytes + (current && !isSent(up, current.idx) ? current.bytes : 0), // includes the message being sent
    throttle: up.status === "active" && waiting >= MAX_WAITING_CHUNKS,
  };
}

async function deleteChunkMessages(rows) {
  const byChannel = new Map();
  for (const r of rows) {
    if (!r.msg_id || !r.channel_id) continue;
    byChannel.set(r.channel_id, [...(byChannel.get(r.channel_id) || []), r.msg_id]);
  }
  for (const [cid, ids] of byChannel) {
    await deleteMessages(ids, peerRef(cid)).catch((e) => console.warn("[upload cleanup]", e.message));
  }
}

/** Forget an upload. Messages already sent are removed unless a finished file uses them. */
export async function discardUpload(up) {
  await Upload.deleteOne({ id: up.id }); // first, so a running flush notices and cleans up after itself
  const latest = await UploadPart.find({ upload_id: up.id }).lean();
  await UploadPart.deleteMany({ upload_id: up.id });
  await fsp.rm(uploadDir(up.id), { recursive: true, force: true }).catch(() => {});
  if (up.status === "completed" || !tg.client) return;
  const fallback = await getUserChannelId(up.user_id);
  await deleteChunkMessages(
    [...latest, ...(up.sent_chunks || [])].map((r) => ({ ...r, channel_id: r.channel_id || fallback }))
  );
}

/** Remove uploads untouched for 24 hours. */
export async function cleanupIdleUploads() {
  const cutoff = now() - 24 * 60 * 60 * 1000;
  const idle = await Upload.find({
    $or: [{ updated_at: { $lt: cutoff } }, { updated_at: null, created_at: { $lt: cutoff } }],
  }).lean();
  let cleaned = 0;
  for (const up of idle) {
    if (flushers.has(up.id) || finalizers.has(up.id)) continue;
    await discardUpload(up);
    cleaned++;
  }
  return cleaned;
}
