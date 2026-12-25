import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { nanoid } from "nanoid";
import mongoose from "mongoose";
import { cfg } from "./config.js";

fs.mkdirSync(cfg.dataDir, { recursive: true });
fs.mkdirSync(cfg.tmpDir, { recursive: true });
fs.mkdirSync(path.join(cfg.tmpDir, "sessions"), { recursive: true });
fs.mkdirSync(path.join(cfg.tmpDir, "direct"), { recursive: true });
fs.mkdirSync(path.join(cfg.tmpDir, "jobs"), { recursive: true });

export const now = () => Date.now();
export const uid = () => nanoid(12);

/** A name for a file or folder: no path in it, and nothing invisible. */
export const cleanName = (raw) => {
  const name = String(raw ?? "").replace(/[\x00-\x1f\x7f]/g, "").replace(/[/\\]/g, "-").trim().slice(0, 255).trim();
  return /^\.{1,2}$/.test(name) ? name.replace(/\./g, "_") : name;
};
export const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/* ==========================================================================
   MONGOOSE SCHEMAS & MODELS
   ========================================================================== */

const userSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  handle: { type: String, required: true, unique: true },
  pass_hash: { type: String, required: true },
  channel_id: { type: String, default: null },
  telegram_id: { type: String, default: null }, // typed in by the person, so proves nothing
  tg_uid: { type: String, default: null }, // confirmed by Telegram itself; may reset the password
  is_admin: { type: Boolean, default: false },
  token_version: { type: Number, default: 1 },
  created_at: { type: Number, required: true },
});

const settingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: String, required: true },
});

const nodeSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  parent_id: { type: String, default: null },
  name: { type: String, required: true },
  type: { type: String, enum: ["folder", "file"], required: true },
  size: { type: Number, default: 0 },
  mime: { type: String, default: null },
  owner_id: { type: String, default: null },
  created_at: { type: Number, required: true },
  updated_at: { type: Number, required: true },
  hash: { type: String, default: null },
  version: { type: Number, default: 1 },
  client_modified_at: { type: Number, default: null },
  deleted_at: { type: Number, default: null },
  blob_id: { type: String, default: null },
  hidden: { type: Boolean, default: false },
  source_file_id: { type: String, default: null },
  telegram_post_key: { type: String },
});
nodeSchema.index({ parent_id: 1 });
nodeSchema.index({ owner_id: 1, id: 1 }); // snapshot pages
nodeSchema.index({ blob_id: 1 }); // "does anything still use this content?"
nodeSchema.index({ deleted_at: 1 }, { partialFilterExpression: { deleted_at: { $type: "number" } } });
nodeSchema.index({ owner_id: 1, parent_id: 1, deleted_at: 1 });
nodeSchema.index({ source_file_id: 1 });
nodeSchema.index(
  { telegram_post_key: 1 },
  { unique: true, partialFilterExpression: { telegram_post_key: { $type: "string" } } }
);

const chunkSchema = new mongoose.Schema({
  file_id: { type: String, required: true },
  idx: { type: Number, required: true },
  msg_id: { type: Number, required: true },
  size: { type: Number, required: true },
  blob_id: { type: String, default: null },
  channel_id: { type: String, default: null },
});
chunkSchema.index({ file_id: 1, idx: 1 }, { unique: true });
chunkSchema.index({ blob_id: 1 });
chunkSchema.index({ msg_id: 1 });

const uploadSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  parent_id: { type: String, required: true },
  size: { type: Number, required: true },
  mime: { type: String, default: null },
  part_size: { type: Number, default: null }, // what clients send; null on rows from older versions
  chunk_size: { type: Number, required: true }, // what one Telegram message holds; a multiple of part_size
  status: { type: String, enum: ["active", "finalizing", "completed", "failed"], default: "active" },
  error: { type: String, default: null },
  error_code: { type: String, default: null },
  error_current: { type: mongoose.Schema.Types.Mixed, default: null },
  sent_chunks: { type: [mongoose.Schema.Types.Mixed], default: [] },
  server_hash: { type: String, default: null },
  node_id: { type: String, default: null },
  drop_link_id: { type: String, default: null },
  drop_code: { type: String, default: null },
  updated_at: { type: Number, default: null },
  user_id: { type: String, default: null }, // whose drive it goes into
  actor_id: { type: String, default: null }, // who is uploading, when that is a guest in a shared folder
  hash: { type: String, default: null },
  base_version: { type: Number, default: null },
  replace_node_id: { type: String, default: null },
  on_name_conflict: { type: String, default: "rename" },
  client_modified_at: { type: Number, default: null },
  device_id: { type: String, default: null },
  created_at: { type: Number, required: true },
});

uploadSchema.index({ user_id: 1 });
uploadSchema.index({ drop_link_id: 1, status: 1 });
uploadSchema.index({ updated_at: 1 });

const uploadPartSchema = new mongoose.Schema({
  upload_id: { type: String, required: true },
  idx: { type: Number, required: true },
  msg_id: { type: Number, default: null },
  size: { type: Number, required: true },
  part_hash: { type: String, default: null },
  channel_id: { type: String, default: null },
});
uploadPartSchema.index({ upload_id: 1, idx: 1 }, { unique: true });

const blobSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  user_id: { type: String, required: true },
  sha256: { type: String, default: null },
  size: { type: Number, required: true },
  verified: { type: Boolean, default: false },
  created_at: { type: Number, required: true },
  unreferenced_at: { type: Number, default: null },
});
blobSchema.index(
  { user_id: 1, sha256: 1, size: 1 },
  { unique: true, partialFilterExpression: { sha256: { $type: "string" }, verified: true } }
);

const fileVersionSchema = new mongoose.Schema({
  node_id: { type: String, required: true },
  version: { type: Number, required: true },
  blob_id: { type: String, required: true },
  size: { type: Number, required: true },
  hash: { type: String, default: null },
  client_modified_at: { type: Number, default: null },
  device_id: { type: String, default: null },
  created_at: { type: Number, required: true },
});
fileVersionSchema.index({ node_id: 1, version: 1 }, { unique: true });
fileVersionSchema.index({ blob_id: 1 });

const syncJournalSchema = new mongoose.Schema({
  cursor: { type: Number, unique: true },
  user_id: { type: String, required: true },
  node_id: { type: String, required: true },
  action: { type: String, enum: ["CREATE", "UPDATE", "MOVE", "DELETE", "RESTORE"], required: true },
  parent_id: { type: String, default: null },
  name: { type: String, required: true },
  type: { type: String, enum: ["file", "folder"], required: true },
  size: { type: Number, default: 0 },
  hash: { type: String, default: null },
  version: { type: Number, required: true },
  client_modified_at: { type: Number, default: null },
  device_id: { type: String, default: null },
  created_at: { type: Number, required: true },
});
syncJournalSchema.index({ user_id: 1, cursor: 1 });
syncJournalSchema.index({ user_id: 1, node_id: 1, cursor: 1 });

const deviceSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  user_id: { type: String, required: true },
  name: { type: String, required: true },
  platform: { type: String, enum: ["windows", "android", "ios", "web", "other"], required: true },
  app_version: { type: String, default: null },
  last_cursor: { type: Number, default: 0 },
  last_seen_at: { type: Number, required: true },
  created_at: { type: Number, required: true },
  revoked_at: { type: Number, default: null },
});
deviceSchema.index({ user_id: 1 });

const sseTicketSchema = new mongoose.Schema({
  ticket: { type: String, required: true, unique: true },
  user_id: { type: String, required: true },
  created_at: { type: Number, required: true },
  expire_at: { type: Date, default: () => new Date(Date.now() + 120_000), index: { expires: 0 } },
});

const idempotencyKeySchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  user_id: { type: String, required: true },
  response: { type: String, required: true },
  status: { type: Number, required: true },
  created_at: { type: Number, required: true },
  expire_at: { type: Date, default: () => new Date(Date.now() + 24 * 3600_000), index: { expires: 0 } },
});

const shareSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  file_id: { type: String, required: true },
  created_at: { type: Number, required: true },
  expires_at: { type: Number, default: null },
  revoked_at: { type: Number, default: null },
  created_by_key_id: { type: String, default: null },
  pass_hash: { type: String, default: null },
  code: { type: String }, // the short address, /s/<code>
});
shareSchema.index({ code: 1 }, { unique: true, partialFilterExpression: { code: { $type: "string" } } });
shareSchema.index({ file_id: 1, revoked_at: 1 });

const apiKeySchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  user_id: { type: String, required: true, index: true },
  name: { type: String, required: true },
  key_prefix: { type: String, required: true },
  key_last4: { type: String, required: true },
  key_hash: { type: String, required: true, unique: true },
  scopes: { type: [String], default: ["upload", "create_share"] },
  root_folder_id: { type: String, required: true },
  root_folder_path: { type: String, default: "/" },
  created_at: { type: Number, required: true },
  last_used_at: { type: Number, default: null },
  revoked_at: { type: Number, default: null },
});

const apiKeyDailyUsageSchema = new mongoose.Schema({
  key_id: { type: String, required: true },
  day_utc: { type: String, required: true },
  bytes_uploaded: { type: Number, default: 0 },
  files: { type: Number, default: 0 },
  requests: { type: Number, default: 0 },
  errors_count: { type: Number, default: 0 }, // requests answered with 4xx or 5xx
  downloads: { type: Number, default: 0 }, // with the key
  link_opens: { type: Number, default: 0 }, // through links the key made
  updated_at: { type: Number, required: true },
});
apiKeyDailyUsageSchema.index({ key_id: 1, day_utc: 1 }, { unique: true });

const apiKeyBlobSchema = new mongoose.Schema({
  api_key_id: { type: String, required: true },
  user_id: { type: String, required: true },
  sha256: { type: String, required: true },
  size: { type: Number, required: true },
  blob_id: { type: String, required: true },
  created_at: { type: Number, required: true },
});
apiKeyBlobSchema.index({ user_id: 1, api_key_id: 1, sha256: 1, size: 1 }, { unique: true });

const uploadSessionSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  api_key_id: { type: String, required: true, index: true },
  user_id: { type: String, required: true, index: true },
  folder_id: { type: String, required: true },
  name: { type: String, required: true },
  size: { type: Number, required: true },
  mime: { type: String, default: null },
  part_size: { type: Number, required: true },
  total_parts: { type: Number, required: true },
  client_hash: { type: String, default: null },
  server_sha256: { type: String, default: null },
  ticket_hash: { type: String, required: true, unique: true },
  ticket_expires_at: { type: Number, required: true },
  expires_at: { type: Number, required: true, index: true },
  status: {
    type: String,
    enum: ["active", "finalizing", "completed", "aborted", "expired", "failed"],
    default: "active",
    index: true,
  },
  sent_chunks: {
    type: [{ idx: Number, msg_id: Number, size: Number, channel_id: String }],
    default: [],
  },
  callback_url: { type: String, default: null },
  share_expires_in_sec: { type: Number, default: null },
  generate_posting_copy: { type: Boolean, default: null },
  file_id: { type: String, default: null },
  share_id: { type: String, default: null },
  video_job_id: { type: String, default: null },
  error: { type: String, default: null },
  created_at: { type: Number, required: true },
  updated_at: { type: Number, required: true },
});

const uploadSessionPartSchema = new mongoose.Schema({
  session_id: { type: String, required: true },
  idx: { type: Number, required: true },
  size: { type: Number, required: true },
  part_hash: { type: String, required: true },
  uploaded_at: { type: Number, required: true },
});
uploadSessionPartSchema.index({ session_id: 1, idx: 1 }, { unique: true });

const videoJobSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  file_id: { type: String, required: true, unique: true },
  user_id: { type: String, required: true },
  api_key_id: { type: String, default: null },
  source_size: { type: Number, required: true },
  source_sha256: { type: String, default: null },
  callback_url: { type: String, default: null },
  generate_posting_copy: { type: Boolean, default: null },
  status: {
    type: String,
    enum: ["queued", "probing", "splitting", "uploading", "done", "failed", "unavailable", "too_large"],
    default: "queued",
    index: true,
  },
  attempts: { type: Number, default: 0 },
  max_retries: { type: Number, default: 2 },
  locked_by: { type: String, default: null },
  locked_at: { type: Number, default: null },
  lease_expires_at: { type: Number, default: null },
  error: { type: String, default: null },
  probe: { type: mongoose.Schema.Types.Mixed, default: null },
  poster: { type: mongoose.Schema.Types.Mixed, default: null },
  parts: { type: [mongoose.Schema.Types.Mixed], default: [] },
  posting_copy: { type: mongoose.Schema.Types.Mixed, default: null },
  created_at: { type: Number, required: true },
  updated_at: { type: Number, required: true },
  started_at: { type: Number, default: null },
  completed_at: { type: Number, default: null },
});

videoJobSchema.index({ user_id: 1, source_sha256: 1, status: 1 });

const dropLinkSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  code: { type: String, required: true, unique: true },
  folder_id: { type: String, required: true },
  owner_id: { type: String, required: true },
  title: { type: String, default: null },
  password_hash: { type: String, default: null },
  is_active: { type: Boolean, default: true },
  upload_count: { type: Number, default: 0 },
  created_at: { type: Number, required: true },
  updated_at: { type: Number, required: true },
});

// Codes are typed in by hand, so capitals do not matter.
const ANY_CASE = { locale: "en", strength: 2 };
dropLinkSchema.index({ code: 1 }, { name: "code_any_case", collation: ANY_CASE });
dropLinkSchema.index({ owner_id: 1, folder_id: 1 });

const tgEntitySchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  access_hash: { type: String, default: null },
  title: { type: String, default: null },
  username: { type: String, default: null },
  class_name: { type: String, default: null },
  updated_at: { type: Number, required: true },
});

// One "Connect Telegram" attempt: a one-time code, who used it, and which channel they picked.
const tgLinkSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  code_hash: { type: String, required: true, unique: true },
  user_id: { type: String, required: true, index: true },
  tg_uid: { type: String, default: null, index: true },
  purpose: { type: String, enum: ["channel", "reset"], default: "channel" }, // "reset": only learn whose Telegram this is
  state: { type: String, enum: ["waiting", "started", "linking", "done"], default: "waiting" },
  error: { type: String, default: null },
  channel_id: { type: String, default: null },
  channel_title: { type: String, default: null },
  created_at: { type: Number, required: true },
  expires_at: { type: Date, required: true, expires: 0 },
});

// Someone else's access to a file or folder (and everything in it).
const grantSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  node_id: { type: String, required: true },
  owner_id: { type: String, required: true },
  user_id: { type: String, required: true, index: true },
  role: { type: String, enum: ["viewer", "editor"], required: true },
  created_at: { type: Number, required: true },
});
grantSchema.index({ node_id: 1, user_id: 1 }, { unique: true });

const activitySchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  owner_id: { type: String, required: true },
  actor_id: { type: String, default: null },
  actor: { type: String, required: true },
  action: { type: String, required: true },
  node_id: { type: String, default: null },
  name: { type: String, default: null },
  detail: { type: String, default: null },
  created_at: { type: Number, required: true },
  expires_at: { type: Date, default: () => new Date(Date.now() + 180 * 24 * 3600_000), expires: 0 },
});
activitySchema.index({ owner_id: 1, _id: -1 });

// Which Telegram messages are encrypted, and the salt their key is made from (see crypt.js).
const messageKeySchema = new mongoose.Schema({
  channel: { type: String, required: true },
  msg_id: { type: Number, required: true },
  salt: { type: String, required: true },
  key_id: { type: String, required: true },
  created_at: { type: Number, required: true },
});
messageKeySchema.index({ channel: 1, msg_id: 1 }, { unique: true });

const passwordResetSchema = new mongoose.Schema({
  secret_hash: { type: String, required: true, unique: true },
  start_hash: { type: String, required: true, unique: true },
  code_hash: { type: String, default: null },
  user_id: { type: String, default: null }, // null: nobody has that handle; the page is not told
  tries: { type: Number, default: 0 },
  created_at: { type: Number, required: true },
  expires_at: { type: Date, required: true, expires: 0 },
});

const importJobSchema = new mongoose.Schema({
  user_id: { type: String, required: true, unique: true },
  channel_id: { type: String, required: true },
  last_id: { type: Number, required: true },
  next_id: { type: Number, required: true }, // counts down to 0
  found: { type: Number, default: 0 },
  state: { type: String, enum: ["running", "done", "stopped", "failed"], required: true },
  error: { type: String, default: null },
  started_at: { type: Number, required: true },
  updated_at: { type: Number, required: true },
});

const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

export const User = mongoose.model("User", userSchema);
export const Setting = mongoose.model("Setting", settingSchema);
export const Node = mongoose.model("Node", nodeSchema);
export const Chunk = mongoose.model("Chunk", chunkSchema);
export const Upload = mongoose.model("Upload", uploadSchema);
export const UploadPart = mongoose.model("UploadPart", uploadPartSchema);
export const Blob = mongoose.model("Blob", blobSchema);
export const FileVersion = mongoose.model("FileVersion", fileVersionSchema);
export const SyncJournal = mongoose.model("SyncJournal", syncJournalSchema);
export const Device = mongoose.model("Device", deviceSchema);
export const SseTicket = mongoose.model("SseTicket", sseTicketSchema);
export const IdempotencyKey = mongoose.model("IdempotencyKey", idempotencyKeySchema);
export const Share = mongoose.model("Share", shareSchema);
export const ApiKey = mongoose.model("ApiKey", apiKeySchema);
export const ApiKeyDailyUsage = mongoose.model("ApiKeyDailyUsage", apiKeyDailyUsageSchema);
export const ApiKeyBlob = mongoose.model("ApiKeyBlob", apiKeyBlobSchema);
export const UploadSession = mongoose.model("UploadSession", uploadSessionSchema);
export const UploadSessionPart = mongoose.model("UploadSessionPart", uploadSessionPartSchema);
export const VideoJob = mongoose.model("VideoJob", videoJobSchema);
export const DropLink = mongoose.model("DropLink", dropLinkSchema);
export const TgEntity = mongoose.model("TgEntity", tgEntitySchema);
export const TgLink = mongoose.model("TgLink", tgLinkSchema);
export const Grant = mongoose.model("Grant", grantSchema);
export const Activity = mongoose.model("Activity", activitySchema);
export const MessageKey = mongoose.model("MessageKey", messageKeySchema);
export const PasswordReset = mongoose.model("PasswordReset", passwordResetSchema);
export const ImportJob = mongoose.model("ImportJob", importJobSchema);
export const Counter = mongoose.model("Counter", counterSchema);

// Mongoose builds indexes in the background and keeps quiet when MongoDB refuses one.
for (const model of Object.values(mongoose.models)) {
  model.on("index", (e) => {
    if (e) console.error(`[db] index on ${model.collection.name} could not be built:`, e.message);
  });
}

/* ==========================================================================
   CONNECTION
   ========================================================================== */

export let db = null;

export async function connectDB() {
  if (!cfg.mongoUri) {
    throw new Error("MONGODB_URI is not set in environment");
  }
  if (process.env.NODE_ENV === "test") {
    const dbName = new URL(cfg.mongoUri).pathname.replace(/^\/+/, "").split("?")[0];
    if (!dbName || !dbName.endsWith("_test")) {
      throw new Error(`Refusing to run tests against non-_test database "${dbName}"`);
    }
  }
  await mongoose.connect(cfg.mongoUri, {
    serverSelectionTimeoutMS: 15000,
  });
  db = mongoose.connection;
  console.log("[db] MongoDB connected:", mongoose.connection.host);

  // Seed root node
  await Node.findOneAndUpdate(
    { id: "root" },
    {
      $setOnInsert: {
        id: "root",
        parent_id: null,
        name: "Home",
        type: "folder",
        size: 0,
        version: 1,
        created_at: now(),
        updated_at: now(),
      },
    },
    { upsert: true, returnDocument: "after" }
  );
}

/* ==========================================================================
   AUTO-INCREMENT COUNTER FOR sync_journal.cursor
   ========================================================================== */

async function nextJournalCursor() {
  const doc = await Counter.findOneAndUpdate(
    { _id: "journal_cursor" },
    { $inc: { seq: 1 } },
    { returnDocument: "after", upsert: true }
  );
  return doc.seq;
}

/* ==========================================================================
   SETTINGS
   ========================================================================== */

export async function getSetting(k) {
  const doc = await Setting.findOne({ key: k });
  return doc ? doc.value : undefined;
}

export async function setSetting(k, v) {
  await Setting.findOneAndUpdate(
    { key: k },
    { $set: { value: String(v) } },
    { upsert: true }
  );
}

/* ==========================================================================
   TG ENTITIES
   ========================================================================== */

export async function saveTgEntity({ id, accessHash, title, username, className }) {
  if (!id) return;
  const cleanId = String(id).replace(/^-100/, "").replace(/^-/, "");
  await TgEntity.findOneAndUpdate(
    { id: cleanId },
    {
      $set: {
        ...(accessHash != null ? { access_hash: String(accessHash) } : {}),
        ...(title != null ? { title } : {}),
        ...(username != null ? { username } : {}),
        ...(className != null ? { class_name: className } : {}),
        updated_at: now(),
      },
      $setOnInsert: { id: cleanId },
    },
    { upsert: true }
  );
}

export async function getTgEntity(idOrUsername) {
  if (!idOrUsername) return null;
  const s = String(idOrUsername).trim().replace(/^@/, "");
  const cleanId = s.replace(/^-100/, "").replace(/^-/, "");
  const doc = await TgEntity.findOne({
    $or: [{ id: cleanId }, { username: { $regex: new RegExp(`^${escapeRegex(s)}$`, "i") } }],
  }).lean();
  return doc;
}

/* ==========================================================================
   VIRTUAL FILESYSTEM & HIERARCHY HELPERS
   ========================================================================== */

/** Sibling-unique name: "report.pdf" -> "report (2).pdf" on collision. */
export async function uniqueName(parentId, name, ownerId) {
  const exists = async (n) =>
    Node.findOne({
      parent_id: parentId,
      name: n,
      $or: [{ owner_id: ownerId }, { owner_id: null }],
      deleted_at: null,
    });
  if (!(await exists(name))) return name;
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let i = 2;
  while (await exists(`${base} (${i})${ext}`)) i++;
  return `${base} (${i})${ext}`;
}

export async function getNode(id) {
  // Ids come straight from requests. Anything but text would be read by MongoDB as a query.
  return typeof id === "string" ? Node.findOne({ id }).lean() : null;
}

/**
 * Load a node only if the caller owns it (or it's `"root"` when `allowRoot` is set).
 * Throws 404 when missing/deleted and 403 when owned by another user.
 */
export async function requireOwnedNode(
  id,
  ownerId,
  { type = null, includeDeleted = false, allowRoot = false } = {}
) {
  const node = await getNode(id);
  if (!node || (!includeDeleted && node.deleted_at)) {
    throw Object.assign(new Error(type === "folder" ? "Folder not found" : "Node not found"), {
      status: 404,
    });
  }
  if (node.id === "root") {
    if (!allowRoot) {
      throw Object.assign(new Error("Cannot modify root folder"), { status: 403 });
    }
    return node;
  }
  if (!ownerId || node.owner_id !== ownerId) {
    throw Object.assign(new Error("Forbidden"), { status: 403 });
  }
  if (type && node.type !== type) {
    throw Object.assign(new Error(`${type === "folder" ? "Folder" : "File"} not found`), {
      status: 404,
    });
  }
  return node;
}

/** An item and every folder above it, nearest first, in one query however deep it is. */
export async function withAncestors(id) {
  if (typeof id !== "string") return [];
  const [row] = await Node.aggregate([
    { $match: { id } },
    { $graphLookup: { from: Node.collection.name, startWith: "$parent_id", connectFromField: "parent_id", connectToField: "id", as: "above" } },
  ]);
  if (!row) return [];
  const byId = new Map(row.above.map((n) => [n.id, n]));
  const { above: _above, ...node } = row;
  const chain = [];
  const seen = new Set();
  for (let cur = node; cur && !seen.has(cur.id); cur = byId.get(cur.parent_id)) {
    seen.add(cur.id);
    chain.push(cur);
  }
  return chain;
}

export async function breadcrumb(id) {
  return (await withAncestors(id)).reverse().map((n) => ({ id: n.id, name: n.name }));
}

export async function children(parentId, ownerId) {
  return Node.find({
    parent_id: parentId,
    owner_id: ownerId,
    deleted_at: null,
    hidden: { $ne: true },
  })
    .select("id parent_id name type size mime created_at updated_at hash version deleted_at blob_id")
    .sort({ type: -1, name: 1 })
    .lean();
}

/** All node ids in a subtree (inclusive), scoped to ownerId when given. */
export async function subtreeIds(id, ownerId = null) {
  const all = new Set([id]);
  let level = [id];
  while (level.length) { // one query per level, not per folder
    const kids = await Node.find({ parent_id: { $in: level }, ...(ownerId ? { owner_id: ownerId } : {}) }, { id: 1, type: 1 }).lean();
    level = [];
    for (const k of kids) {
      if (all.has(k.id)) continue;
      all.add(k.id);
      if (k.type === "folder") level.push(k.id);
    }
  }
  return [...all];
}

/** True if `maybeAncestorId` is an ancestor of (or equal to) `nodeId`. */
export async function isAncestor(maybeAncestorId, nodeId) {
  return (await withAncestors(nodeId)).some((n) => n.id === maybeAncestorId);
}

/** Folder used by the indexer for files posted directly in the channel. */
export async function ensureInboxFolder(ownerId) {
  let found = null;
  if (ownerId) {
    found = await Node.findOne({
      parent_id: "root",
      type: "folder",
      name: "Telegram Inbox",
      owner_id: ownerId,
      deleted_at: null,
    }).lean();
  }
  if (!found) {
    found = await Node.findOne({
      parent_id: "root",
      type: "folder",
      name: "Telegram Inbox",
      $or: [{ owner_id: ownerId || null }, { owner_id: null }],
      deleted_at: null,
    }).lean();
  }
  if (found) return found;

  const id = uid();
  const t = now();
  await new Node({
    id,
    parent_id: "root",
    name: "Telegram Inbox",
    type: "folder",
    size: 0,
    version: 1,
    owner_id: ownerId || null,
    created_at: t,
    updated_at: t,
  }).save();

  await appendJournal({
    userId: ownerId || "system",
    nodeId: id,
    action: "CREATE",
    parentId: "root",
    name: "Telegram Inbox",
    type: "folder",
    size: 0,
    version: 1,
    createdAt: t,
  });

  return getNode(id);
}

export async function getIndexedMessageIds(ownerId) {
  // Get all non-deleted file node ids for this owner
  const nodes = await Node.find({
    type: "file",
    deleted_at: null,
    $or: ownerId
      ? [{ owner_id: ownerId }, { owner_id: null }]
      : [{ owner_id: null }, { owner_id: { $exists: true } }],
  }, { id: 1 }).lean();

  const nodeIds = nodes.map((n) => n.id);
  const chunks = await Chunk.find({ file_id: { $in: nodeIds } }, { msg_id: 1 }).lean();
  return new Set(chunks.map((r) => r.msg_id));
}

/* ==========================================================================
   JOURNAL & SYNC HELPERS
   ========================================================================== */

export async function appendJournal({
  userId,
  nodeId,
  action,
  parentId,
  name,
  type,
  size = 0,
  hash = null,
  version = 1,
  clientModifiedAt = null,
  deviceId = null,
  createdAt = now(),
}) {
  const cursor = await nextJournalCursor();
  await new SyncJournal({
    cursor,
    user_id: userId,
    node_id: nodeId,
    action,
    parent_id: parentId,
    name,
    type,
    size,
    hash,
    version,
    client_modified_at: clientModifiedAt,
    device_id: deviceId,
    created_at: createdAt,
  }).save();
  return cursor;
}

export async function getJournalHead(userId) {
  const row = await SyncJournal.findOne({
    $or: [{ user_id: userId }, { user_id: "system" }],
  })
    .sort({ cursor: -1 })
    .select("cursor")
    .lean();
  return row ? row.cursor : 0;
}

/** Coalesced delta feed: returns latest state per node with cursor > afterCursor. */
export async function getDelta({ userId, cursor = 0, limit = 500 }) {
  const lim = Math.min(Math.max(Number(limit) || 500, 1), 1000);
  const rows = await SyncJournal.find({
    $or: [{ user_id: userId }, { user_id: "system" }],
    cursor: { $gt: Number(cursor) },
  })
    .sort({ cursor: 1 })
    .limit(lim + 1)
    .lean();

  const hasMore = rows.length > lim;
  const page = hasMore ? rows.slice(0, lim) : rows;

  const nodeMap = new Map();
  let maxCursor = Number(cursor);
  for (const r of page) {
    if (r.cursor > maxCursor) maxCursor = r.cursor;
    nodeMap.set(r.node_id, r);
  }

  if (page.length === 0) {
    maxCursor = await getJournalHead(userId);
  }

  const changes = Array.from(nodeMap.values()).map((r) => ({
    cursor: r.cursor,
    nodeId: r.node_id,
    action: r.action,
    parentId: r.parent_id,
    name: r.name,
    type: r.type,
    size: r.size,
    hash: r.hash,
    version: r.version,
    deleted: r.action === "DELETE",
    clientModifiedAt: r.client_modified_at,
    deviceId: r.device_id,
  }));

  return { cursor: maxCursor, hasMore, changes };
}

/** Snapshot for initial sync and 410 resync. */
export async function getSnapshot({ userId, afterNodeId = null, limit = 500 }) {
  const headCursor = await getJournalHead(userId);
  const lim = Math.min(Math.max(Number(limit) || 500, 1), 1000);

  const filter = {
    owner_id: userId,
    deleted_at: null,
    hidden: { $ne: true },
    id: { $ne: "root" },
  };

  if (afterNodeId) {
    filter.id = { ...filter.id, $gt: afterNodeId };
  }

  const rows = await Node.find(filter)
    .select("id parent_id name type size mime hash version client_modified_at created_at updated_at")
    .sort({ id: 1 })
    .limit(lim + 1)
    .lean();

  const hasMore = rows.length > lim;
  const nodes = hasMore ? rows.slice(0, lim) : rows;

  return {
    snapshotCursor: headCursor,
    hasMore,
    nodes: nodes.map((n) => ({
      nodeId: n.id,
      parentId: n.parent_id,
      name: n.name,
      type: n.type,
      size: n.size,
      mime: n.mime,
      hash: n.hash,
      version: n.version,
      clientModifiedAt: n.client_modified_at,
      updatedAt: n.updated_at,
    })),
  };
}

/* ==========================================================================
   BLOB & DEDUPLICATION HELPERS
   ========================================================================== */

export async function findVerifiedBlob(userId, sha256, size) {
  if (!sha256 || !size) return null;
  return Blob.findOne({ user_id: userId, sha256, size, verified: true }).lean();
}

export async function getBlob(blobId) {
  return Blob.findOne({ id: blobId }).lean();
}

export async function getUserChannelId(userId) {
  if (!userId) return null;
  const u = await User.findOne({ id: userId }, { channel_id: 1 }).lean();
  return u?.channel_id ? String(u.channel_id).trim() : null;
}

export async function backfillUserChunksChannel(userId, channelId) {
  if (!userId || !channelId) return;
  const cid = String(channelId).trim();
  if (!cid) return;
  const [nodes, blobs, uploads] = await Promise.all([
    Node.find({ owner_id: userId }, { id: 1 }).lean(),
    Blob.find({ user_id: userId }, { id: 1 }).lean(),
    Upload.find({ user_id: userId }, { id: 1 }).lean(),
  ]);
  const nodeIds = nodes.map((n) => n.id);
  const blobIds = blobs.map((b) => b.id);
  const fileOrBlobIds = [...new Set([...nodeIds, ...blobIds])];
  if (fileOrBlobIds.length > 0) {
    await Chunk.updateMany(
      {
        $or: [{ file_id: { $in: fileOrBlobIds } }, { blob_id: { $in: blobIds } }],
        channel_id: null,
      },
      { $set: { channel_id: cid } }
    );
  }
  const uploadIds = uploads.map((u) => u.id);
  if (uploadIds.length > 0) {
    await UploadPart.updateMany(
      { upload_id: { $in: uploadIds }, channel_id: null },
      { $set: { channel_id: cid } }
    );
  }
}

/**
 * Before chunks stored their own channel, people without a channel of their own used the server's default one.
 * Write that down while it is still known: once they connect a channel, these files would be looked for there.
 */
export async function pinLegacyChunks() {
  const channel = (await getSetting("channel")) || cfg.channel;
  if (!channel) return;
  for (const { id } of await User.find({ channel_id: null }, { id: 1 }).lean()) {
    await backfillUserChunksChannel(id, channel);
  }
}

export async function setUserChannelAndBackfill(userId, newChannelId) {
  if (!userId || !newChannelId) return;
  const cleanNew = String(newChannelId).trim();
  const prevChannelId = await getUserChannelId(userId);
  await backfillUserChunksChannel(userId, prevChannelId || cleanNew);
  await User.updateOne({ id: userId }, { $set: { channel_id: cleanNew } });
}

export async function getChunksForNodeOrBlob(node, blobIdOverride = null) {
  if (blobIdOverride) {
    let chunks = await Chunk.find({ file_id: blobIdOverride }).sort({ idx: 1 }).lean();
    if (chunks.length === 0) {
      const byBlob = await Chunk.find({ blob_id: blobIdOverride }).sort({ idx: 1 }).lean();
      const seen = new Set();
      chunks = [];
      for (const c of byBlob) {
        if (!seen.has(c.idx)) {
          seen.add(c.idx);
          chunks.push(c);
        }
      }
    }
    return chunks;
  }

  let chunks = await Chunk.find({ file_id: node.id }).sort({ idx: 1 }).lean();
  if (chunks.length === 0 && node.blob_id) {
    const byBlob = await Chunk.find({ blob_id: node.blob_id }).sort({ idx: 1 }).lean();
    const seen = new Set();
    chunks = [];
    for (const c of byBlob) {
      if (!seen.has(c.idx)) {
        seen.add(c.idx);
        chunks.push(c);
      }
    }
  }
  return chunks;
}

export async function getDerivedFileIds(sourceFileIds) {
  if (!sourceFileIds || sourceFileIds.length === 0) return [];
  const srcSet = new Set(sourceFileIds);
  const [linkedNodes, jobs] = await Promise.all([
    Node.find({ source_file_id: { $in: sourceFileIds } }, { id: 1 }).lean(),
    VideoJob.find({ file_id: { $in: sourceFileIds } }, { poster: 1, parts: 1 }).lean(),
  ]);
  const derived = new Set();
  for (const n of linkedNodes) {
    if (n.id && !srcSet.has(n.id)) derived.add(n.id);
  }
  for (const j of jobs) {
    if (j.poster?.file_id && !srcSet.has(j.poster.file_id)) derived.add(j.poster.file_id);
    for (const p of j.parts || []) {
      if (p.file_id && !srcSet.has(p.file_id)) derived.add(p.file_id);
    }
  }
  return [...derived];
}

/* ==========================================================================
   NODE MUTATIONS (JOURNALED)
   ========================================================================== */

export async function createFolderNode({ parentId, name, ownerId, deviceId }) {
  if (parentId !== "root") {
    await requireOwnedNode(parentId, ownerId, { type: "folder", allowRoot: true });
  }
  const id = uid();
  const t = now();

  const safeName = await uniqueName(parentId, cleanName(name) || "folder", ownerId);
  await new Node({
    id,
    parent_id: parentId,
    name: safeName,
    type: "folder",
    size: 0,
    version: 1,
    owner_id: ownerId || null,
    created_at: t,
    updated_at: t,
  }).save();

  const cursor = await appendJournal({
    userId: ownerId || "system",
    nodeId: id,
    action: "CREATE",
    parentId,
    name: safeName,
    type: "folder",
    size: 0,
    version: 1,
    deviceId,
    createdAt: t,
  });

  return { node: await getNode(id), cursor };
}

export async function createFileNode({
  parentId,
  name,
  size,
  mime,
  ownerId,
  parts = [],
  hash = null,
  clientModifiedAt = null,
  deviceId = null,
  replaceNodeId = null,
  baseVersion = null,
  blobId = null,
  skipBlobHashIndex = false,
  hidden = false,
  sourceFileId = null,
  telegramPostKey = null,
}) {
  name = cleanName(name) || "file";
  if (replaceNodeId !== null && typeof replaceNodeId !== "string") throw Object.assign(new Error("Invalid file id"), { status: 400 });
  const t = now();
  let nodeId = replaceNodeId || uid();
  let targetBlobId = blobId;
  let version = 1;
  let action = "CREATE";
  const defaultChannelId = await getUserChannelId(ownerId);

  if (replaceNodeId) {
    const existing = await requireOwnedNode(replaceNodeId, ownerId, {
      type: "file",
      includeDeleted: true,
    });
    if (baseVersion !== null && baseVersion !== undefined && existing.version !== Number(baseVersion)) {
      throw Object.assign(new Error("Node changed since baseVersion"), {
        status: 409,
        code: "VERSION_CONFLICT",
        current: { version: existing.version, hash: existing.hash },
      });
    }
    version = (existing.version || 1) + 1;
    action = "UPDATE";
    parentId = parentId || existing.parent_id;
    name = name || existing.name;

    // Preserve previous version chunks keyed by old blob_id before replacing node chunks (M3)
    const oldNodeChunks = await Chunk.find({ file_id: nodeId }).lean();
    for (const oldC of oldNodeChunks) {
      if (oldC.blob_id && oldC.blob_id !== targetBlobId) {
        await Chunk.findOneAndUpdate(
          { file_id: oldC.blob_id, idx: oldC.idx },
          {
            $setOnInsert: {
              file_id: oldC.blob_id,
              idx: oldC.idx,
              msg_id: oldC.msg_id,
              size: oldC.size,
              blob_id: oldC.blob_id,
              channel_id: oldC.channel_id || defaultChannelId || null,
            },
          },
          { upsert: true }
        );
      }
    }
    await Chunk.deleteMany({ file_id: nodeId });
  }

  // Dedup or new blob
  if (!targetBlobId) {
    targetBlobId = uid();
    const blob = {
      id: targetBlobId,
      user_id: ownerId || "system",
      sha256: skipBlobHashIndex ? null : hash,
      size,
      verified: skipBlobHashIndex ? false : Boolean(hash),
      created_at: t,
    };
    try {
      await new Blob(blob).save();
    } catch (e) {
      if (e.code !== 11000 || !blob.verified) throw e;
      // Identical content was stored at the same moment. Both copies are good; only one is used for dedup.
      await new Blob({ ...blob, sha256: null, verified: false }).save();
    }

    await Chunk.insertMany(parts.map((part, idx) => ({
      file_id: nodeId,
      idx,
      msg_id: part.msg_id,
      size: part.size,
      blob_id: targetBlobId,
      channel_id: part.channel_id || defaultChannelId || null,
    })));
  } else {
    // Reusing existing blob — copy deduplicated chunk mappings
    const existingChunks = await getChunksForNodeOrBlob({ id: nodeId, blob_id: targetBlobId }, targetBlobId);
    for (const c of existingChunks) {
      await Chunk.findOneAndUpdate(
        { file_id: nodeId, idx: c.idx },
        {
          $set: {
            file_id: nodeId,
            idx: c.idx,
            msg_id: c.msg_id,
            size: c.size,
            blob_id: targetBlobId,
            channel_id: c.channel_id || defaultChannelId || null,
          },
        },
        { upsert: true }
      );
    }
  }

  // Save version history
  await FileVersion.findOneAndUpdate(
    { node_id: nodeId, version },
    {
      $set: {
        node_id: nodeId,
        version,
        blob_id: targetBlobId,
        size,
        hash,
        client_modified_at: clientModifiedAt,
        device_id: deviceId,
        created_at: t,
      },
    },
    { upsert: true }
  );

  // Upsert node
  if (replaceNodeId) {
    await Node.updateOne(
      { id: nodeId },
      {
        $set: {
          size,
          mime: mime || null,
          hash,
          version,
          client_modified_at: clientModifiedAt,
          blob_id: targetBlobId,
          updated_at: t,
          deleted_at: null,
        },
      }
    );
  } else {
    const safeName = await uniqueName(parentId, name, ownerId);
    const doc = new Node({
      id: nodeId,
      parent_id: parentId,
      name: safeName,
      type: "file",
      size,
      mime: mime || null,
      owner_id: ownerId || null,
      hash,
      version,
      client_modified_at: clientModifiedAt,
      blob_id: targetBlobId,
      hidden: Boolean(hidden),
      source_file_id: sourceFileId || null,
      ...(telegramPostKey ? { telegram_post_key: telegramPostKey } : {}),
      created_at: t,
      updated_at: t,
    });
    try {
      await doc.save();
    } catch (e) {
      // The post is already in the drive. A leftover blob would make the cleanup job delete its message later.
      if (e.code === 11000 && telegramPostKey && !blobId) {
        await Promise.all([
          Chunk.deleteMany({ file_id: nodeId }), FileVersion.deleteMany({ node_id: nodeId }), Blob.deleteOne({ id: targetBlobId }),
        ]);
      }
      throw e;
    }
  }

  const finalNode = await getNode(nodeId);

  const cursor = hidden
    ? 0
    : await appendJournal({
        userId: ownerId || "system",
        nodeId,
        action,
        parentId: finalNode.parent_id,
        name: finalNode.name,
        type: "file",
        size: finalNode.size,
        hash: finalNode.hash,
        version: finalNode.version,
        clientModifiedAt: finalNode.client_modified_at,
        deviceId,
        createdAt: t,
      });

  return { node: finalNode, cursor };
}

export async function trashNode(id, ownerId, deviceId, ifMatchVersion = null) {
  const node = await requireOwnedNode(id, ownerId, { includeDeleted: true });
  if (ifMatchVersion !== null && ifMatchVersion !== undefined && node.version !== Number(ifMatchVersion)) {
    throw Object.assign(new Error("Version conflict on delete"), {
      status: 409,
      code: "VERSION_CONFLICT",
      current: { version: node.version },
    });
  }

  const t = now();
  const ids = await subtreeIds(node.id, ownerId);
  const derivedIds = await getDerivedFileIds(ids);
  const allTrashedIds = [...new Set([...ids, ...derivedIds])];

  // Soft delete subtree + derived processed nodes (poster/video parts) and revoke their shares (H3)
  await Node.updateMany({ id: { $in: allTrashedIds } }, { $set: { deleted_at: t, updated_at: t } });
  await Share.updateMany(
    { file_id: { $in: allTrashedIds }, revoked_at: null },
    { $set: { revoked_at: t } }
  );

  const fresh = await getNode(node.id);
  const cursor = await appendJournal({
    userId: ownerId || "system",
    nodeId: node.id,
    action: "DELETE",
    parentId: fresh.parent_id,
    name: fresh.name,
    type: fresh.type,
    size: fresh.size,
    hash: fresh.hash,
    version: fresh.version,
    deviceId,
    createdAt: t,
  });

  return { ok: true, trashed: ids.length, cursor };
}

export async function restoreNode(id, ownerId, deviceId) {
  const node = await requireOwnedNode(id, ownerId, { includeDeleted: true });
  if (!node.deleted_at) return { node, cursor: await getJournalHead(ownerId) };

  const t = now();

  // If parent is trashed, missing, or belongs to someone else, restore to root
  let parentId = node.parent_id;
  const parent = parentId ? await getNode(parentId) : null;
  if (!parent || parent.deleted_at || (parent.id !== "root" && parent.owner_id !== ownerId)) {
    parentId = "root";
  }

  const safeName = await uniqueName(parentId, node.name, ownerId);
  const newVersion = (node.version || 1) + 1;

  await Node.updateOne(
    { id: node.id, owner_id: ownerId },
    { $set: { parent_id: parentId, name: safeName, deleted_at: null, version: newVersion, updated_at: t } }
  );

  // Everything that went with it comes back too: what is inside a folder, and the playable parts of videos
  const ids = await subtreeIds(node.id, ownerId);
  ids.push(...(await getDerivedFileIds(ids)));
  await Node.updateMany({ id: { $in: ids }, owner_id: ownerId }, { $set: { deleted_at: null, updated_at: t } });

  const freshNode = await getNode(node.id);

  const cursor = await appendJournal({
    userId: ownerId || "system",
    nodeId: node.id,
    action: "RESTORE",
    parentId: freshNode.parent_id,
    name: freshNode.name,
    type: freshNode.type,
    size: freshNode.size,
    hash: freshNode.hash,
    version: freshNode.version,
    deviceId,
    createdAt: t,
  });

  return { node: freshNode, cursor };
}

export async function updateNode({ id, name, parentId, ownerId, deviceId, ifMatchVersion = null }) {
  const node = await requireOwnedNode(id, ownerId);
  if (ifMatchVersion !== null && ifMatchVersion !== undefined && node.version !== Number(ifMatchVersion)) {
    throw Object.assign(new Error("Version conflict on update"), {
      status: 409,
      code: "VERSION_CONFLICT",
      current: { version: node.version },
    });
  }

  const t = now();
  let action = "UPDATE";
  let targetParentId = node.parent_id;
  let targetName = node.name;

  if (parentId !== undefined && parentId !== node.parent_id) {
    const target = await requireOwnedNode(parentId, ownerId, { type: "folder", allowRoot: true });
    if (node.type === "folder" && (await isAncestor(node.id, target.id))) {
      throw Object.assign(new Error("Cannot move a folder into itself"), { status: 400 });
    }
    targetParentId = target.id;
    action = "MOVE";
  }

  if (name !== undefined) {
    const clean = cleanName(name);
    if (!clean) throw Object.assign(new Error("Name required"), { status: 400 });
    targetName = clean;
  }

  const safeName = await uniqueName(targetParentId, targetName, ownerId);
  const newVersion = (node.version || 1) + 1;

  await Node.updateOne(
    { id: node.id },
    { $set: { parent_id: targetParentId, name: safeName, version: newVersion, updated_at: t } }
  );

  const freshNode = await getNode(node.id);

  const cursor = await appendJournal({
    userId: ownerId || "system",
    nodeId: node.id,
    action,
    parentId: freshNode.parent_id,
    name: freshNode.name,
    type: freshNode.type,
    size: freshNode.size,
    hash: freshNode.hash,
    version: freshNode.version,
    deviceId,
    createdAt: t,
  });

  return { node: freshNode, cursor };
}

export async function getFileVersions(nodeId, ownerId) {
  await requireOwnedNode(nodeId, ownerId, { includeDeleted: true });
  return FileVersion.find({ node_id: nodeId })
    .select("version blob_id size hash client_modified_at device_id created_at")
    .sort({ version: -1 })
    .lean();
}

export async function getTrash(ownerId) {
  const rows = await Node.find({
    owner_id: ownerId,
    deleted_at: { $ne: null },
    hidden: { $ne: true },
  })
    .select("id parent_id name type size mime hash version deleted_at updated_at")
    .sort({ deleted_at: -1 })
    .lean();
  // `inside`: went to the trash together with a folder that is listed as well
  const ids = new Set(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, inside: ids.has(r.parent_id) }));
}

/* ==========================================================================
   DEVICE REGISTRATION & SSE TICKETS
   ========================================================================== */

export async function registerDevice({ id, userId, name, platform, appVersion }) {
  const t = now();
  let devId = id ? String(id).slice(0, 100) : uid();
  // An id that is someone else's gets a new one, so that nobody can read or rename another person's device.
  if (await Device.exists({ id: devId, user_id: { $ne: userId } })) devId = uid();
  await Device.findOneAndUpdate(
    { id: devId, user_id: userId },
    {
      $set: {
        name: name || "Unnamed Device",
        platform: platform || "other",
        app_version: appVersion || null,
        last_seen_at: t,
      },
      $setOnInsert: {
        id: devId,
        user_id: userId,
        last_cursor: 0,
        created_at: t,
      },
    },
    { upsert: true, returnDocument: "after" }
  );
  return Device.findOne({ id: devId }).lean();
}

export async function updateDeviceCursor(deviceId, userId, cursor) {
  await Device.updateOne({ id: String(deviceId), user_id: userId }, { $set: { last_cursor: Number(cursor), last_seen_at: now() } });
}

export async function getDevices(userId) {
  return Device.find({ user_id: userId, revoked_at: null }).sort({ last_seen_at: -1 }).lean();
}

export async function revokeDevice(deviceId, userId) {
  await Device.updateOne({ id: deviceId, user_id: userId }, { $set: { revoked_at: now() } });
  return { ok: true };
}

export async function createSSETicket(userId) {
  const ticket = crypto.randomBytes(24).toString("hex");
  await new SseTicket({ ticket, user_id: userId, created_at: now() }).save();
  return ticket;
}

export async function verifyAndConsumeSSETicket(ticket) {
  const t = now();
  const row = await SseTicket.findOneAndDelete({ ticket: String(ticket), created_at: { $gt: t - 60000 } }).lean();
  return row?.user_id || null;
}

/* ==========================================================================
   SHARE LINKS
   ========================================================================== */

const CODE_LETTERS = "23456789abcdefghjkmnpqrstuvwxyz"; // nothing that looks like something else
export const randomShareCode = () => Array.from({ length: 7 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join("");

/** A short address someone picked. Easy to type is easy to guess, so the short ones need a password. */
export async function claimShareCode(wanted, ownerId, hasPassword) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const code = String(wanted).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(code)) throw fail(400, "Use 3 to 40 letters, numbers or dashes for the short name");
  if (!hasPassword && (code.length < 8 || /^[\d-]+$/.test(code))) {
    throw fail(400, "Short names and numbers are easy to guess. Add a password, or use 8 or more characters with letters.");
  }
  const old = await Share.findOne({ code }).lean();
  if (old) {
    // Only your own finished link gives its name back: people may still have the old address of someone else's.
    const over = old.revoked_at || (old.expires_at && old.expires_at <= now());
    if (!over || (await getNode(old.file_id))?.owner_id !== ownerId) throw fail(409, `“${code}” is already taken`);
    await Share.updateOne({ id: old.id }, { $unset: { code: 1 } });
  }
  return code;
}

export const getShareByCode = async (code) => {
  const share = await Share.findOne({ code: String(code).toLowerCase() }, { id: 1 }).lean();
  return share && getShare(share.id);
};

export async function createShare(fileId, { createdByKeyId = null, expiresInSec = null, expiresAt: fixedExpiry = null, password = null, code = null } = {}) {
  const id = crypto.randomBytes(16).toString("base64url");
  const t = now();
  let expiresAt = fixedExpiry;
  if (expiresInSec !== null && expiresInSec !== undefined) {
    const sec = Number(expiresInSec);
    if (!Number.isFinite(sec) || sec <= 0) {
      throw Object.assign(new Error("expiresInSec must be a positive number"), { status: 400 });
    }
    expiresAt = t + Math.round(sec * 1000);
  }
  await new Share({
    id,
    file_id: fileId,
    created_at: t,
    expires_at: expiresAt,
    revoked_at: null,
    created_by_key_id: createdByKeyId,
    ...(code ? { code } : {}),
    pass_hash: password ? await bcrypt.hash(String(password), 10) : null,
  }).save();
  return id;
}

/**
 * When links to a file's segments/poster should expire: together with the last live API link to the
 * original. null = never. If every API link was revoked or has run out, the answer is in the past.
 */
export async function derivedShareExpiry(sourceFileId) {
  const shares = await Share.find({ file_id: sourceFileId, created_by_key_id: { $ne: null } }).lean();
  if (shares.length === 0) return null;
  const live = shares.filter((s) => !s.revoked_at);
  if (live.length === 0) return now();
  if (live.some((s) => !s.expires_at)) return null;
  return Math.max(...live.map((s) => s.expires_at));
}

/** Re-apply the original's expiry to its existing segment/poster links. */
export async function syncDerivedShares(sourceFileId) {
  const derivedIds = await getDerivedFileIds([sourceFileId]);
  if (derivedIds.length === 0) return;
  await Share.updateMany(
    { file_id: { $in: derivedIds }, revoked_at: null, created_by_key_id: { $ne: null } },
    { $set: { expires_at: await derivedShareExpiry(sourceFileId) } }
  );
}

export async function getShare(shareId) {
  return Share.findOne({
    id: shareId,
    revoked_at: null,
    $or: [{ expires_at: null }, { expires_at: { $gt: now() } }],
  }).lean();
}

export async function revokeShare(shareId, ownerId) {
  const share = await Share.findOne({ id: shareId, revoked_at: null }).lean();
  if (!share) return { ok: false, status: 404 };
  const node = await getNode(share.file_id);
  if (node?.owner_id && node.owner_id !== ownerId) {
    return { ok: false, status: 403 };
  }
  const derivedIds = await getDerivedFileIds([share.file_id]);
  const revokedAt = now();
  await Share.updateMany(
    derivedIds.length > 0
      ? { $or: [{ id: shareId }, { file_id: { $in: derivedIds }, revoked_at: null }] }
      : { id: shareId },
    { $set: { revoked_at: revokedAt } }
  );
  return { ok: true };
}

/* ==========================================================================
   DROP / UPLOAD LINKS (Send a link)
   ========================================================================== */

export async function generateDropCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = crypto.randomBytes(6).toString("base64url").replace(/[-_]/g, "").slice(0, 8);
    if (code.length < 8) continue;
    const exists = await DropLink.exists({ code }).collation(ANY_CASE);
    if (!exists) return code;
  }
  return crypto.randomBytes(8).toString("hex").slice(0, 10);
}

async function populateDropLink(link) {
  if (!link) return null;
  const obj = link.toObject ? link.toObject() : { ...link };
  const [user, node] = await Promise.all([
    User.findOne({ id: obj.owner_id }, { handle: 1 }).lean(),
    Node.findOne({ id: obj.folder_id }, { name: 1 }).lean(),
  ]);
  obj.owner_handle = user?.handle || null;
  obj.folder_name = node?.name || null;
  return obj;
}

export async function createDropLink({ folderId, ownerId, code, password, title }) {
  const folder = await getNode(folderId);
  if (!folder || folder.type !== "folder" || folder.deleted_at) {
    throw Object.assign(new Error("Target folder not found"), { status: 404 });
  }
  if (folder.owner_id && folder.owner_id !== ownerId) {
    throw Object.assign(new Error("Folder does not belong to you"), { status: 403 });
  }

  let finalCode = String(code || "").trim().replace(/^#+/, "");
  if (finalCode) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(finalCode)) {
      throw Object.assign(new Error("Key must be 1–32 letters, numbers, hyphens, or underscores"), { status: 400 });
    }
    const existing = await DropLink.exists({ code: finalCode }).collation(ANY_CASE);
    if (existing) {
      throw Object.assign(new Error(`The code or link "${finalCode}" is already in use. Please choose another.`), { status: 409 });
    }
  } else {
    finalCode = await generateDropCode();
  }

  const id = uid();
  const passwordHash = password && String(password).trim() ? await bcrypt.hash(String(password).trim(), 10) : null;
  const t = now();

  const link = await new DropLink({
    id,
    code: finalCode,
    folder_id: folderId,
    owner_id: ownerId,
    title: title ? String(title).trim() : null,
    password_hash: passwordHash,
    is_active: true,
    upload_count: 0,
    created_at: t,
    updated_at: t,
  }).save();

  return populateDropLink(link);
}

export async function getDropLinkById(id) {
  const link = await DropLink.findOne({ id }).lean();
  if (!link) return null;
  return populateDropLink(link);
}

export async function getDropLinkByCode(code) {
  const clean = String(code || "").trim().replace(/^#+/, "");
  if (!clean) return null;
  const link = await DropLink.findOne({ code: clean }).collation(ANY_CASE).lean();
  if (!link) return null;
  return populateDropLink(link);
}

export async function getDropLinksByFolder(folderId, ownerId) {
  const links = await DropLink.find({ folder_id: folderId, owner_id: ownerId }).sort({ created_at: -1 }).lean();
  return Promise.all(links.map(populateDropLink));
}

export async function getDropLinksByOwner(ownerId) {
  const links = await DropLink.find({ owner_id: ownerId }).sort({ updated_at: -1, created_at: -1 }).lean();
  return Promise.all(links.map(populateDropLink));
}

export async function updateDropLink(id, ownerId, { code, password, is_active, title }) {
  const existing = await DropLink.findOne({ id, owner_id: ownerId }).lean();
  if (!existing) throw Object.assign(new Error("Drop link not found"), { status: 404 });

  let newCode = existing.code;
  const cleanNewCode = code !== undefined ? String(code).trim().replace(/^#+/, "") : "";
  if (cleanNewCode && cleanNewCode !== existing.code) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(cleanNewCode)) {
      throw Object.assign(new Error("Key must be 1–32 letters, numbers, hyphens, or underscores"), { status: 400 });
    }
    const conflict = await DropLink.exists({ code: cleanNewCode, id: { $ne: id } }).collation(ANY_CASE);
    if (conflict) {
      throw Object.assign(new Error(`The code or link "${cleanNewCode}" is already in use.`), { status: 409 });
    }
    newCode = cleanNewCode;
  }

  let newPasswordHash = existing.password_hash;
  if (password !== undefined) {
    newPasswordHash = password && String(password).trim() ? await bcrypt.hash(String(password).trim(), 10) : null;
  }

  const newActive = is_active !== undefined ? Boolean(is_active) : existing.is_active;
  const newTitle = title !== undefined ? (title ? String(title).trim() : null) : existing.title;

  await DropLink.updateOne(
    { id, owner_id: ownerId },
    {
      $set: {
        code: newCode,
        password_hash: newPasswordHash,
        is_active: newActive,
        title: newTitle,
        updated_at: now(),
      },
    }
  );

  return getDropLinkById(id);
}

export async function deleteDropLink(id, ownerId) {
  const res = await DropLink.deleteOne({ id, owner_id: ownerId });
  return { ok: res.deletedCount > 0 };
}

export async function incrementDropLinkUploadCount(id) {
  await DropLink.updateOne({ id }, { $inc: { upload_count: 1 }, $set: { updated_at: now() } });
}


