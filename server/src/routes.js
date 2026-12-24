import express, { Router } from "express";
import crypto from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const archiver = require("archiver");
import bcrypt from "bcryptjs";
import bigInt from "big-integer";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { cfg } from "./config.js";
import {
  db, now, uid, escapeRegex, getNode, requireOwnedNode, breadcrumb, children, subtreeIds,
  isAncestor, uniqueName, createFileNode, createFolderNode,
  trashNode, restoreNode, updateNode, getDelta, getSnapshot,
  getFileVersions, getTrash, findVerifiedBlob, registerDevice,
  updateDeviceCursor, getDevices, revokeDevice, createSSETicket,
  verifyAndConsumeSSETicket, createShare, getShare, claimShareCode, getShareByCode, randomShareCode,
  getUserChannelId, setUserChannelAndBackfill, getChunksForNodeOrBlob,
  createDropLink, getDropLinkById, getDropLinkByCode, getDropLinksByFolder, getDropLinksByOwner,
  updateDropLink, deleteDropLink, incrementDropLinkUploadCount,
  User, Node, Chunk, Upload, Blob, FileVersion, Grant,
  SyncJournal, Device, SseTicket, Share, DropLink, TgEntity, Setting, VideoJob,
} from "./db.js";
import {
  sign, signMediaToken, auth, authMedia, isAdminUser, requireAdmin, sessionFrom, rateLimitByIp, authApiKey,
} from "./auth.js";
import { countKeyUse, getVideoJobByFileId, inferMime, isVideoFile } from "./api-db.js";
import { completeUpload, createUpload, discardUpload, receivePart, uploadStatus } from "./uploads.js";
import { maybeCreateVideoJob, resetVideoJob, sanitizeVideoError } from "./video-jobs.js";
import { loadScopedV1File, v1 } from "./v1.js";
import { addSSEClient, emitSyncChange } from "./sync.js";
import {
  tg, streamRange, connectByLink, listDialogs, resolvePeer, normalizeChannelRef,
} from "./telegram.js";
import { linkStatus, startLink } from "./telegram-link.js";
import {
  foldersWithin, listPeople, removeGrant, requireAccess, requireChange, requireMoveTarget, setGrant, sharedWith,
} from "./access.js";
import { listActivity, record } from "./activity.js";
import { importStatus, startImport, stopImport } from "./channel-import.js";
import { finishReset, startReset } from "./password-reset.js";
import { purgeFileNodesPermanent } from "./jobs.js";
import {
  getKeepAliveStatus, triggerPing, updateKeepAliveConfig,
} from "./keepalive.js";

const rawApi = Router();

/** MongoDB reads keys that start with $ as commands. No client of ours sends any, so such a request goes no further. */
function hasOperator(value, depth = 0) {
  if (!value || typeof value !== "object") return false;
  if (depth > 8) return true;
  return Object.entries(value).some(([k, v]) => k.startsWith("$") || hasOperator(v, depth + 1));
}
rawApi.use((req, _res, next) => { req.body ??= {}; next(); }); // Express 5 leaves it out when nothing was sent
rawApi.use((req, res, next) =>
  hasOperator(req.body) || hasOperator(req.query) ? res.status(400).json({ error: "Invalid request" }) : next()
);
rawApi.use(v1);
const wrapAsync = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
export const api = new Proxy(rawApi, {
  get(target, prop) {
    if (["get", "post", "put", "patch", "delete"].includes(String(prop))) {
      return (routePath, ...handlers) =>
        target[prop](
          routePath,
          ...handlers.map((h) => (typeof h === "function" && h.length < 4 ? wrapAsync(h) : h))
        );
    }
    return Reflect.get(target, prop);
  },
});
const bad = (res, code, error) => res.status(code).json({ error });

/** Whether new people can join: "open", "invite" (a code is needed) or "closed". */
function signupMode() {
  if (cfg.inviteCode) return "invite";
  return process.env.NODE_ENV === "production" && !cfg.allowSignup ? "closed" : "open";
}

function checkInviteAccess(req, res) {
  if (cfg.inviteCode) {
    const given = typeof req.body?.inviteCode === "string" ? req.body.inviteCode.trim() : "";
    const a = Buffer.from(given);
    const b = Buffer.from(cfg.inviteCode);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      bad(res, 403, "Invalid or missing invite code");
      return false;
    }
    return true;
  }
  if (signupMode() === "closed") {
    bad(res, 403, "Sign-up is disabled");
    return false;
  }
  return true;
}

/** ADMIN_HANDLES makes whoever has that name an administrator, so only the very first account may take one. */
async function isReservedHandle(handle) {
  return cfg.adminHandles.includes(handle) && (await User.countDocuments()) > 0;
}

function peerRefFromChannelId(channelId) {
  const parsed = normalizeChannelRef(channelId);
  const cid =
    parsed.type === "id" || parsed.type === "username"
      ? parsed.ref
      : String(channelId).trim();
  return /^-?\d+$/.test(cid) ? bigInt(cid) : cid;
}

async function resolvePeerForChannelId(channelId) {
  return resolvePeer(peerRefFromChannelId(channelId));
}

async function getUserPeer(userId) {
  if (!userId) {
    throw Object.assign(new Error("No Telegram channel connected"), { status: 503 });
  }
  const channelId = await getUserChannelId(userId);
  if (!channelId) {
    throw Object.assign(new Error("No Telegram channel linked for this user"), { status: 409 });
  }
  return peerRefFromChannelId(channelId);
}

/* ---------------------------------------------------------------- status */

api.get("/ping", (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "TeleMoon",
    time: Date.now(),
    uptime: Math.floor(process.uptime()),
  });
});

api.get("/keep-alive", requireAdmin, (_req, res) => {
  res.json({ keepAlive: getKeepAliveStatus() });
});

api.post("/keep-alive", requireAdmin, async (req, res) => {
  const { action, url, enabled, intervalMin } = req.body || {};
  if (action === "ping") {
    const result = await triggerPing();
    return res.json({ result, keepAlive: getKeepAliveStatus() });
  }
  const updated = updateKeepAliveConfig({ url, enabled, intervalMin });
  res.json({ keepAlive: updated });
});

api.get("/status", async (req, res) => {
  if (!(await sessionFrom(req.headers.authorization?.replace(/^Bearer\s+/i, "")))) {
    return res.json({
      telegram: tg.ready ? "connected" : "offline",
      clientConnected: Boolean(tg.client),
      mode: tg.mode,
      chunkBytes: cfg.chunkBytes,
    });
  }
  const userCount = await User.countDocuments();
  res.json({
    telegram: tg.ready ? "connected" : "offline",
    clientConnected: Boolean(tg.client),
    mode: tg.mode,
    channel: tg.channel?.title || null,
    error: tg.error,
    chunkBytes: cfg.chunkBytes,
    premium: cfg.premium,
    users: userCount,
    keepAlive: getKeepAliveStatus(),
  });
});

api.get("/public-status", async (_req, res) => {
  const userCount = await User.countDocuments();
  res.json({
    users: userCount,
    botUsername: tg.botUsername || cfg.botUsername || null,
    signup: signupMode(),
    telegram: tg.ready ? "connected" : "offline",
    clientConnected: Boolean(tg.client),
    mode: tg.mode,
  });
});

/* ------------------------------------------------------------------ auth */

const authLoginLimiter = rateLimitByIp({ name: "auth-login", max: 20, windowMs: 60_000 });
// Per account as well, for guesses that come from many addresses.
const authAccountLimiter = rateLimitByIp({
  name: "auth-account", max: 30, windowMs: 15 * 60_000,
  by: (req) => String(req.body?.handle || "").trim().replace(/^@/, "").toLowerCase().slice(0, 64),
});
const authSignupLimiter = rateLimitByIp({ name: "auth-signup", max: 25, windowMs: 60_000 });

const DUMMY_PASS_HASH = "$2a$10$7EqJtq98hPqEX7fNZaFWoOHiH4M2xG7e1wH1pS7yX4rI1N9jY1v1W";

api.post("/auth/login", authLoginLimiter, authAccountLimiter, async (req, res) => {
  const { password } = req.body || {};
  const handle =
    typeof req.body?.handle === "string"
      ? req.body.handle.trim().replace(/^@/, "").toLowerCase()
      : "";
  if (!handle) return bad(res, 400, "Handle is required");
  if (typeof password !== "string" || !password) return bad(res, 400, "Password is required");

  const user = await User.findOne({ handle }).lean();
  const valid = user
    ? await bcrypt.compare(password, user.pass_hash)
    : await bcrypt.compare(password, DUMMY_PASS_HASH).then(() => false);
  if (!user || !valid) {
    if (user) await record(user.id, { label: "someone" }, "sign_in_failed", { once: true });
    return bad(res, 401, "Invalid handle or password");
  }
  await record(user.id, user.id, "sign_in");

  return res.json({
    token: sign(user),
    user: {
      id: user.id,
      handle: user.handle,
      channel_id: user.channel_id || null,
      telegram_id: user.telegram_id || null,
      is_admin: isAdminUser(user),
      created_at: user.created_at,
    },
  });
});

api.post("/auth/signup", authSignupLimiter, async (req, res) => {
  const { password, telegramId } = req.body || {};
  const handle =
    typeof req.body?.handle === "string"
      ? req.body.handle.trim().replace(/^@/, "").toLowerCase()
      : "";
  if (!/^[a-z0-9_]{3,32}$/.test(handle)) {
    return bad(res, 400, "Handle must be 3–32 letters, numbers, or underscores");
  }
  if (typeof password !== "string" || password.length < 8) {
    return bad(res, 400, "Password must be at least 8 characters");
  }
  if (!checkInviteAccess(req, res)) return;
  if (await isReservedHandle(handle)) return bad(res, 403, "This handle is reserved");

  const existing = await User.findOne({ handle }, { id: 1 }).lean();
  if (existing) {
    return bad(res, 409, `Handle @${handle} is already taken. Please choose another or log in.`);
  }

  const tgId = typeof telegramId === "string" && telegramId.trim() ? telegramId.trim().replace(/^@/, "") : null;
  const isFirstUser = (await User.countDocuments()) === 0;
  const u = {
    id: uid(),
    handle,
    pass_hash: await bcrypt.hash(password, 10),
    is_admin: isFirstUser,
    created_at: now(),
    telegram_id: tgId || null,
  };
  await new User(u).save();

  return res.status(201).json({
    token: sign(u),
    user: {
      id: u.id,
      handle: u.handle,
      channel_id: null,
      telegram_id: u.telegram_id,
      is_admin: isAdminUser(u),
      created_at: u.created_at,
    },
    created: true,
  });
});

api.post("/auth/enter", authLoginLimiter, authAccountLimiter, authSignupLimiter, async (req, res) => {
  const { password } = req.body || {};
  const handle =
    typeof req.body?.handle === "string"
      ? req.body.handle.trim().replace(/^@/, "").toLowerCase()
      : "";
  if (!/^[a-z0-9_]{3,32}$/.test(handle))
    return bad(res, 400, "handle: 3–32 letters, digits or _");
  if (typeof password !== "string" || !password)
    return bad(res, 400, "Password is required");

  const user = await User.findOne({ handle }).lean();
  if (user) {
    if (!(await bcrypt.compare(password, user.pass_hash)))
      return bad(res, 401, `wrong password for @${handle}`);
    await record(user.id, user.id, "sign_in");
    return res.json({
      token: sign(user),
      user: {
        id: user.id,
        handle,
        channel_id: user.channel_id || null,
        telegram_id: user.telegram_id || null,
        is_admin: isAdminUser(user),
        created_at: user.created_at,
      },
    });
  }

  if (password.length < 8) return bad(res, 400, "Password must be at least 8 characters");
  if (!checkInviteAccess(req, res)) return;
  if (await isReservedHandle(handle)) return bad(res, 403, "This handle is reserved");
  const isFirstUser = (await User.countDocuments()) === 0;
  const u = {
    id: uid(),
    handle,
    pass_hash: await bcrypt.hash(password, 10),
    is_admin: isFirstUser,
    created_at: now(),
    telegram_id: typeof req.body?.telegramId === "string" ? req.body.telegramId : null,
  };
  await new User(u).save();
  res.status(201).json({
    token: sign(u),
    user: {
      id: u.id,
      handle,
      channel_id: null,
      telegram_id: u.telegram_id,
      is_admin: isAdminUser(u),
      created_at: u.created_at,
    },
    created: true,
  });
});

api.get("/auth/me", auth, async (req, res) => {
  const user = await User.findOne({ id: req.user.id }, { id: 1, handle: 1, channel_id: 1, telegram_id: 1, tg_uid: 1, is_admin: 1, created_at: 1 }).lean();
  if (!user) return bad(res, 404, "User not found");
  const { tg_uid, ...shown } = user;
  res.json({ user: { ...shown, can_reset: Boolean(tg_uid), is_admin: isAdminUser(user) } });
});

api.post("/auth/logout", (_req, res) => {
  res.json({ ok: true, message: "Logged out successfully" });
});

api.post("/auth/logout-all", auth, async (req, res) => {
  await User.updateOne({ id: req.user.id }, { $inc: { token_version: 1 } });
  res.json({ ok: true, message: "All sessions revoked" });
});

api.post("/auth/change-password", auth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== "string" || typeof newPassword !== "string" || newPassword.length < 8) {
    return bad(res, 400, "currentPassword and newPassword (at least 8 characters) are required");
  }
  const user = await User.findOne({ id: req.user.id }).lean();
  if (!user || !(await bcrypt.compare(currentPassword, user.pass_hash))) {
    return bad(res, 401, "Current password is incorrect");
  }
  const passHash = await bcrypt.hash(newPassword, 10);
  const updated = await User.findOneAndUpdate(
    { id: req.user.id },
    { $set: { pass_hash: passHash }, $inc: { token_version: 1 } },
    { returnDocument: "after" }
  ).lean();
  await record(updated.id, updated.id, "password_changed");
  res.json({ ok: true, token: sign(updated) });
});

// Forgotten password: the bot sends a code to the Telegram account that belongs to this TeleMoon account.
const forgotLimiter = rateLimitByIp({ name: "auth-forgot", max: 10, windowMs: 10 * 60_000 });
const resetLimiter = rateLimitByIp({ name: "auth-reset", max: 30, windowMs: 10 * 60_000 });
api.post("/auth/forgot", forgotLimiter, async (req, res) => {
  const handle = String(req.body?.handle || "").trim().replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9_]{3,32}$/.test(handle)) return bad(res, 400, "Enter your @handle first");
  res.status(201).json(await startReset(handle));
});
api.post("/auth/reset", resetLimiter, async (req, res) => {
  const user = await finishReset(req.body || {});
  await record(user.id, user.id, "password_reset");
  res.json({
    token: sign(user),
    user: {
      id: user.id, handle: user.handle, channel_id: user.channel_id || null, telegram_id: user.telegram_id || null,
      is_admin: isAdminUser(user), created_at: user.created_at,
    },
  });
});

api.get("/auth/media-token", auth, async (req, res) => {
  const user = await User.findOne(
    { id: req.user.id },
    { id: 1, handle: 1, token_version: 1 }
  ).lean();
  if (!user) return bad(res, 401, "unauthorized");
  res.json({ mediaToken: signMediaToken(user), expiresInSec: 900 });
});

async function writeWithDrainOrClose(stream, buf, isClosed) {
  if (isClosed() || stream.destroyed || stream.writableEnded) return false;
  if (stream.write(buf)) return !isClosed();
  const ac = new AbortController();
  try {
    await Promise.race([
      once(stream, "drain", { signal: ac.signal }),
      once(stream, "close", { signal: ac.signal }),
    ]);
  } catch (_) {
    // Ignore abort/close rejections when checking stream closure below
  } finally {
    ac.abort();
  }
  return !isClosed() && !stream.destroyed && !stream.writableEnded;
}

api.get("/tg/dialogs", requireAdmin, async (_req, res) => {
  try {
    res.json({ dialogs: await listDialogs(), mode: tg.mode });
  } catch (e) {
    const code = e.status || (/offline/i.test(e.message) ? 503 : 400);
    bad(res, code, e.errorMessage || e.message);
  }
});

api.post("/user/channel", requireAdmin, async (req, res) => {
  try {
    let { channel_id } = req.body || {};
    if (!channel_id) return bad(res, 400, "channel_id required");
    channel_id = String(channel_id).trim();

    // Validate & resolve without overwriting the server-wide default channel.
    if (tg.client) {
      const channel = await connectByLink(channel_id, { updateDefault: false });
      if (channel?.id) {
        await setUserChannelAndBackfill(req.user.id, channel.id);
        return res.json({ ok: true, channel_id: channel.id, title: channel.title });
      }
    }

    // Offline/test persistence fallback for direct IDs or usernames
    const parsed = normalizeChannelRef(channel_id);
    if (parsed.type === "id" || parsed.type === "username") {
      channel_id = parsed.ref;
    } else if (parsed.type === "invite" || /t\.me|telegram\.me|telegram\.dog/i.test(channel_id)) {
      return bad(res, 503, tg.error || "Telegram offline");
    }

    await setUserChannelAndBackfill(req.user.id, channel_id);
    res.json({ ok: true, channel_id });
  } catch (e) {
    const code = e.status || (/offline/i.test(e.message) ? 503 : 400);
    bad(res, code, e.errorMessage || e.message);
  }
});

// Connecting through the bot is open to everyone: Telegram proves the channel is theirs.
const tgLinkLimiter = rateLimitByIp({ name: "tg-link", max: 20, windowMs: 60_000 });
api.post("/tg/link", tgLinkLimiter, auth, async (req, res) => {
  try {
    const purpose = req.body?.purpose === "reset" ? "reset" : "channel";
    if (purpose === "reset") {
      // Whoever holds this Telegram account can take over the TeleMoon account, so an open session is not enough.
      const me = await User.findOne({ id: req.user.id }, { pass_hash: 1 }).lean();
      if (!(await bcrypt.compare(String(req.body?.password || ""), me.pass_hash))) return bad(res, 403, "That password is not right");
    }
    res.status(201).json(await startLink(req.user.id, purpose));
  } catch (e) {
    bad(res, e.status || 500, e.status ? e.message : "Could not start connecting");
  }
});
api.get("/tg/link", auth, async (req, res) => {
  res.set("Cache-Control", "no-store").json(await linkStatus(req.user.id));
});

api.post("/tg/connect", requireAdmin, async (req, res) => {
  try {
    const rawLink = String(req.body?.link || "").trim();
    if (!rawLink) return bad(res, 400, "link required");
    const channel = await connectByLink(rawLink, { updateDefault: true });
    if (channel?.id) {
      await setUserChannelAndBackfill(req.user.id, channel.id);
    }
    res.json(channel);
  } catch (e) {
    const code = e.status || (/offline/i.test(e.message) ? 503 : 400);
    bad(res, code, e.errorMessage || e.message);
  }
});

/* ----------------------------------------------------- sync & delta feed */

api.get("/sync/delta", auth, async (req, res) => {
  const cursor = Number(req.query.cursor) || 0;
  const limit = Number(req.query.limit) || 500;
  const result = await getDelta({ userId: req.user.id, cursor, limit });

  // Update device tracking if header is present
  const deviceId = req.headers["x-device-id"];
  if (deviceId && result.cursor) {
    await updateDeviceCursor(deviceId, req.user.id, result.cursor);
  }

  res.json(result);
});

api.get("/sync/snapshot", auth, async (req, res) => {
  const afterNodeId = req.query.after || null;
  const limit = Number(req.query.limit) || 500;
  const result = await getSnapshot({ userId: req.user.id, afterNodeId, limit });
  res.json(result);
});

api.post("/sync/events/ticket", auth, async (req, res) => {
  const ticket = await createSSETicket(req.user.id);
  res.json({ ticket });
});

api.get("/sync/events", async (req, res) => {
  let userId = null;

  // Ticket auth for browsers
  if (req.query.ticket) {
    userId = await verifyAndConsumeSSETicket(req.query.ticket);
  }

  // Native clients can send a header. Browsers cannot here, and use a ticket.
  if (!userId) userId = (await sessionFrom(req.headers.authorization?.replace(/^Bearer\s+/i, "")))?.id;

  if (!userId) {
    return res.status(401).send("Unauthorized");
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  addSSEClient(userId, res);

  // Send initial connected hint
  res.write(`: connected\n\n`);
});

/* --------------------------------------------------------------- devices */

api.post("/devices", auth, async (req, res) => {
  const { id, name, platform, appVersion } = req.body || {};
  const dev = await registerDevice({
    id,
    userId: req.user.id,
    name,
    platform,
    appVersion,
  });
  res.json({ device: dev });
});

api.get("/devices", auth, async (req, res) => {
  res.json({ devices: await getDevices(req.user.id) });
});

api.delete("/devices/:id", auth, async (req, res) => {
  res.json(await revokeDevice(req.params.id, req.user.id));
});

/* ---------------------------------------------------- virtual filesystem */

api.get("/nodes/:id/children", auth, async (req, res) => {
  const { node: folder, role, ownerId, trail, editRoot } = await requireAccess(req.params.id, req.user.id, "viewer", {
    type: "folder",
    allowRoot: true,
  });
  res.json({
    folder,
    role,
    sharedRoot: editRoot === folder.id, // a guest may work in this folder, but not rename or delete it
    breadcrumb: trail || (await breadcrumb(folder.id)),
    children: await children(folder.id, ownerId),
  });
});

/* ------------------------------------------------- sharing with people */

api.get("/shared", auth, async (req, res) => {
  res.json({ shared: await sharedWith(req.user.id) });
});

api.delete("/shared/:id", auth, async (req, res) => {
  const { deletedCount } = await Grant.deleteOne({ node_id: req.params.id, user_id: req.user.id });
  if (!deletedCount) return bad(res, 404, "This is not shared with you");
  res.json({ ok: true });
});

const linkOf = (s) => ({
  id: s.id, code: s.code || null, createdAt: s.created_at, expiresAt: s.expires_at, hasPassword: Boolean(s.pass_hash), viaApi: Boolean(s.created_by_key_id),
});

api.get("/nodes/:id/sharing", auth, async (req, res) => {
  const node = await requireOwnedNode(req.params.id, req.user.id);
  const links = await Share.find({
    file_id: node.id, revoked_at: null, $or: [{ expires_at: null }, { expires_at: { $gt: now() } }],
  }).sort({ created_at: -1 }).lean();
  res.json({ people: await listPeople(node.id), links: links.map(linkOf) });
});

const peopleLimiter = rateLimitByIp({ name: "share-people", max: 30, windowMs: 60_000 });
api.put("/nodes/:id/people", peopleLimiter, auth, async (req, res) => {
  const node = await requireOwnedNode(req.params.id, req.user.id);
  const role = req.body?.role || "viewer";
  const person = await setGrant(node, req.user.id, req.body?.handle, role);
  await record(req.user.id, req.user.id, "share_person", { node, detail: `@${person.handle} · ${role}` });
  emitSyncChange(person.id, 0);
  res.json({ people: await listPeople(node.id) });
});

api.delete("/nodes/:id/people/:handle", auth, async (req, res) => {
  const node = await requireOwnedNode(req.params.id, req.user.id);
  const person = await removeGrant(node.id, req.params.handle);
  await record(req.user.id, req.user.id, "unshare_person", { node, detail: `@${person.handle}` });
  emitSyncChange(person.id, 0);
  res.json({ people: await listPeople(node.id) });
});

/* ------------------------------------------ activity and channel import */

api.get("/activity", auth, async (req, res) => {
  const before = req.query.before ? String(req.query.before) : null;
  if (before && !mongoose.isValidObjectId(before)) return bad(res, 400, "invalid page");
  res.json(await listActivity(req.user.id, { before, limit: req.query.limit }));
});

api.get("/tg/import", auth, async (req, res) => {
  res.set("Cache-Control", "no-store").json(await importStatus(req.user.id));
});
api.post("/tg/import", tgLinkLimiter, auth, async (req, res) => {
  res.status(202).json(await startImport(req.user.id));
});
api.delete("/tg/import", auth, async (req, res) => {
  res.json(await stopImport(req.user.id));
});

api.post("/folders", auth, async (req, res) => {
  const { parentId, name } = req.body || {};
  const { ownerId } = await requireAccess(parentId, req.user.id, "editor", { type: "folder", allowRoot: true });
  const clean = String(name || "").trim().replace(/[/\\]/g, "-");
  if (!clean) return bad(res, 400, "name required");

  const deviceId = req.headers["x-device-id"] || req.body?.deviceId || null;
  const { node, cursor } = await createFolderNode({
    parentId,
    name: clean,
    ownerId,
    deviceId,
  });

  emitSyncChange(ownerId, cursor);
  await record(ownerId, req.user.id, "create_folder", { node });
  res.json(node);
});

api.patch("/nodes/:id", auth, async (req, res) => {
  const { name, parentId } = req.body || {};
  const ifMatch = req.headers["if-match"] ? Number(req.headers["if-match"]) : null;
  const deviceId = req.headers["x-device-id"] || req.body?.deviceId || null;

  try {
    const { node: old, ownerId } = await requireChange(req.params.id, req.user.id);
    if (parentId !== undefined && parentId !== old.parent_id) await requireMoveTarget(parentId, req.user.id, ownerId);
    const { node, cursor } = await updateNode({
      id: req.params.id,
      name,
      parentId,
      ownerId,
      deviceId,
      ifMatchVersion: ifMatch,
    });
    emitSyncChange(ownerId, cursor);
    if (node.parent_id !== old.parent_id) await record(ownerId, req.user.id, "move", { node });
    else if (node.name !== old.name) await record(ownerId, req.user.id, "rename", { node, detail: `was ${old.name}` });
    res.json(node);
  } catch (e) {
    if (e.code === "VERSION_CONFLICT") {
      return res.status(409).json({ error: { code: e.code, message: e.message, current: e.current } });
    }
    bad(res, e.status || 500, e.message);
  }
});

// Soft delete to Trash
api.delete("/nodes/:id", auth, async (req, res) => {
  const ifMatch = req.headers["if-match"] ? Number(req.headers["if-match"]) : null;
  const deviceId = req.headers["x-device-id"] || null;

  try {
    // The owner may repeat a delete (the apps do); guests only reach what is still there.
    const own = await Node.findOne({ id: req.params.id, owner_id: req.user.id }).lean();
    const { node, ownerId } = own ? { node: own, ownerId: req.user.id } : await requireChange(req.params.id, req.user.id);
    const { trashed, cursor } = await trashNode(node.id, ownerId, deviceId, ifMatch);
    emitSyncChange(ownerId, cursor);
    if (!node.deleted_at) await record(ownerId, req.user.id, "trash", { node });
    res.json({ ok: true, trashed, cursor });
  } catch (e) {
    if (e.code === "VERSION_CONFLICT") {
      return res.status(409).json({ error: { code: e.code, message: e.message, current: e.current } });
    }
    bad(res, e.status || 500, e.message);
  }
});

// Restore from Trash
api.post("/nodes/:id/restore", auth, async (req, res) => {
  const deviceId = req.headers["x-device-id"] || req.body?.deviceId || null;
  try {
    const { node, cursor } = await restoreNode(req.params.id, req.user.id, deviceId);
    emitSyncChange(req.user.id, cursor);
    await record(req.user.id, req.user.id, "restore", { node });
    res.json(node);
  } catch (e) {
    bad(res, e.status || 500, e.message);
  }
});

// Trash view
api.get("/trash", auth, async (req, res) => {
  res.json({ trash: await getTrash(req.user.id) });
});

// Delete for good, with the messages in Telegram. Only from the trash.
api.delete("/trash/:id", auth, async (req, res) => {
  const node = await requireOwnedNode(req.params.id, req.user.id, { includeDeleted: true });
  if (!node.deleted_at) return bad(res, 409, "Move it to the trash first");
  if (!tg.client) return bad(res, 503, tg.error || "Telegram storage offline");
  await purgeFileNodesPermanent(await subtreeIds(node.id, req.user.id));
  await record(req.user.id, req.user.id, "delete_forever", { node });
  res.json({ ok: true });
});

// Version history
api.get("/nodes/:id/versions", auth, async (req, res) => {
  res.json({ versions: await getFileVersions(req.params.id, req.user.id) });
});

api.get("/search", auth, async (req, res) => {
  const term = String(req.query.q || "").trim();
  if (!term) return res.json({ results: [] });
  const results = await Node.find({
    name: { $regex: escapeRegex(term), $options: "i" },
    id: { $ne: "root" },
    deleted_at: null,
    owner_id: req.user.id,
  })
    .select("id parent_id name type size mime hash version updated_at")
    .sort({ type: -1, name: 1 })
    .limit(100)
    .lean();
  res.json({ results });
});

api.post("/nodes/:id/share", auth, async (req, res) => {
  const node = await requireOwnedNode(req.params.id, req.user.id); // a folder is downloaded as a zip
  const expiresInSec = req.body?.expiresInSec ?? null;
  const password = req.body?.password ? String(req.body.password) : null;
  if (password && password.length < 4) return bad(res, 400, "Use at least 4 characters for the link's password");
  const code = req.body?.code ? await claimShareCode(req.body.code, req.user.id, Boolean(password)) : randomShareCode();
  const shareId = await createShare(node.id, { expiresInSec, password, code }).catch((e) => {
    throw e.code === 11000 ? Object.assign(new Error("That short name was just taken. Try again."), { status: 409 }) : e;
  });
  await record(req.user.id, req.user.id, "link_created", { node });
  res.json({ shareId, link: linkOf(await getShare(shareId)) });
});

/* ---------------------------------------------------- drop / upload links */

function signDropTicket(dropLink) {
  return jwt.sign(
    {
      type: "drop",
      dropLinkId: dropLink.id,
      code: dropLink.code,
      ownerId: dropLink.owner_id,
      folderId: dropLink.folder_id,
    },
    cfg.jwtSecret,
    { audience: "telemoon:drop", issuer: "telemoon", expiresIn: "4h" }
  );
}

async function verifyDropTicket(req, res, next) {
  const raw =
    req.headers["x-drop-ticket"] ||
    req.headers.authorization?.replace(/^Bearer\s+/i, "") ||
    req.body?.ticket ||
    req.query.ticket;

  if (!raw) return res.status(401).json({ error: "Missing upload ticket" });

  try {
    const decoded = jwt.verify(raw, cfg.jwtSecret, {
      audience: "telemoon:drop",
      issuer: "telemoon",
    });
    if (decoded.type !== "drop") {
      return res.status(401).json({ error: "Invalid ticket type" });
    }
    const dropLink = await getDropLinkById(decoded.dropLinkId);
    if (!dropLink || !dropLink.is_active) {
      return res.status(403).json({ error: "This upload link is inactive or has been revoked" });
    }
    const targetFolder = await getNode(dropLink.folder_id);
    if (!targetFolder || targetFolder.deleted_at) {
      return res.status(404).json({ error: "Destination folder no longer exists" });
    }

    req.dropLink = dropLink;
    req.dropTargetFolder = targetFolder;
    next();
  } catch (_) {
    return res.status(401).json({ error: "Upload session expired. Please re-enter the code or password." });
  }
}

// List all drop links owned by the signed-in user (across all folders)
api.get("/drop-links", auth, async (req, res) => {
  try {
    const links = await getDropLinksByOwner(req.user.id);
    res.json({ dropLinks: links });
  } catch (e) {
    bad(res, 500, e.message);
  }
});

// List drop links for a folder
api.get("/folders/:id/drop-links", auth, async (req, res) => {
  const folder = await requireOwnedNode(req.params.id, req.user.id, {
    type: "folder",
    allowRoot: true,
  });
  const links = await getDropLinksByFolder(folder.id, req.user.id);
  res.json({ dropLinks: links });
});

// Create a drop link for a folder
api.post("/folders/:id/drop-links", auth, async (req, res) => {
  const { code, password, title } = req.body || {};
  try {
    const link = await createDropLink({
      folderId: req.params.id,
      ownerId: req.user.id,
      code,
      password,
      title,
    });
    res.json({ dropLink: link });
  } catch (e) {
    bad(res, 400, e.message);
  }
});

// Update a drop link
api.patch("/drop-links/:id", auth, async (req, res) => {
  const { code, password, is_active, title } = req.body || {};
  try {
    const updated = await updateDropLink(req.params.id, req.user.id, {
      code,
      password,
      is_active,
      title,
    });
    res.json({ dropLink: updated });
  } catch (e) {
    bad(res, 400, e.message);
  }
});

// Delete a drop link
api.delete("/drop-links/:id", auth, async (req, res) => {
  try {
    const result = await deleteDropLink(req.params.id, req.user.id);
    res.json(result);
  } catch (e) {
    bad(res, 400, e.message);
  }
});

const dropInfoLimiter = rateLimitByIp({ name: "drop-info", max: 60, windowMs: 60_000 });
const dropVerifyLimiter = rateLimitByIp({ name: "drop-verify", max: 15, windowMs: 60_000 });

// Public info for a drop link / 4-digit code
api.get("/drop/:code", dropInfoLimiter, async (req, res) => {
  const link = await getDropLinkByCode(req.params.code);
  if (!link || !link.is_active) {
    return bad(res, 404, "Upload link not found or inactive");
  }
  const folder = await getNode(link.folder_id);
  if (!folder || folder.deleted_at) {
    return bad(res, 404, "Destination folder no longer exists");
  }

  let ownerHasChannel = false;
  try {
    await getUserPeer(link.owner_id);
    ownerHasChannel = true;
  } catch (_) {}

  const hasPassword = Boolean(link.password_hash);
  res.json({
    valid: true,
    id: link.id,
    code: link.code,
    title: link.title || null,
    ownerHandle: link.owner_handle || "user",
    folderName: folder.id === "root" ? "Home (Drive Root)" : folder.name,
    hasPassword,
    uploadCount: link.upload_count,
    storageReady: Boolean(tg.client && ownerHasChannel),
    ticket: hasPassword ? null : signDropTicket(link),
  });
});

// Verify password/PIN for a drop link
const dropVerifyLinkLimiter = rateLimitByIp({ name: "drop-verify-link", max: 60, windowMs: 60_000, by: (req) => String(req.params.code).toLowerCase() });
const dropCreateLimiter = rateLimitByIp({ name: "drop-create", max: 120, windowMs: 60_000 });
api.post("/drop/:code/verify", dropVerifyLimiter, dropVerifyLinkLimiter, async (req, res) => {
  const link = await getDropLinkByCode(req.params.code);
  if (!link || !link.is_active) {
    return bad(res, 404, "Upload link not found or inactive");
  }

  const { password } = req.body || {};
  if (!link.password_hash) {
    return res.json({ ok: true, ticket: signDropTicket(link) });
  }

  const pwd = password === undefined || password === null ? "" : String(password);
  const ok =
    Boolean(pwd) &&
    ((await bcrypt.compare(pwd, link.password_hash)) ||
      (pwd.trim() !== pwd && (await bcrypt.compare(pwd.trim(), link.password_hash))));
  if (!ok) {
    return bad(res, 401, "Incorrect password or PIN");
  }

  res.json({ ok: true, ticket: signDropTicket(link) });
});

// Public drop chunked upload initialization
api.post("/drop/:code/uploads", dropCreateLimiter, verifyDropTicket, async (req, res) => {
  const { name, size, mime, hash, clientModifiedAt } = req.body || {};
  if (!name || !(Number.isSafeInteger(size) && size >= 0)) {
    return bad(res, 400, "name and size required");
  }
  if (size > cfg.dropMaxBytes) {
    return bad(res, 413, `File exceeds maximum allowed drop upload size (${cfg.dropMaxBytes} bytes)`);
  }

  const dropLink = req.dropLink;
  // Unfinished ones count too: each takes disk space here.
  const open = await Upload.countDocuments({ drop_link_id: dropLink.id, status: { $ne: "completed" } });
  if ((dropLink.upload_count || 0) + open >= cfg.dropMaxFilesPerLink) {
    return bad(res, 429, "This upload link has reached its maximum file upload limit");
  }

  // No shortcut for content that is already here: it would tell strangers which files the owner has.
  res.json(
    await createUpload({
      name: String(name),
      parent_id: dropLink.folder_id,
      size,
      mime: mime || null,
      user_id: dropLink.owner_id,
      hash: hash || null,
      client_modified_at: clientModifiedAt ? Number(clientModifiedAt) : null,
      drop_link_id: dropLink.id,
      drop_code: dropLink.code,
    })
  );
});

async function loadDropUpload(req, res) {
  const up = await Upload.findOne({ id: req.params.id }).lean();
  if (!up || up.drop_link_id !== req.dropLink.id) { // the owner has uploads of their own
    bad(res, 404, "upload not found");
    return null;
  }
  return up;
}

// Long uploads outlive the 4-hour ticket, so each part and status reply carries a fresh one.
api.put("/drop/:code/uploads/:id/parts/:idx", verifyDropTicket, async (req, res) => {
  const up = await loadDropUpload(req, res);
  if (!up) return;
  if (!tg.client) return bad(res, 503, tg.error || "Telegram storage offline");
  if (!(await getUserChannelId(up.user_id))) {
    return bad(res, 400, "Upload link owner has not linked a Telegram storage channel yet");
  }
  await uploadReply(res, async () => ({
    ...(await receivePart(req, up)),
    ticket: signDropTicket(req.dropLink),
  }));
});

api.get("/drop/:code/uploads/:id", verifyDropTicket, async (req, res) => {
  const up = await loadDropUpload(req, res);
  if (!up) return;
  res.json({ ...(await uploadStatus(up)), ticket: signDropTicket(req.dropLink) });
});

api.post("/drop/:code/uploads/:id/complete", verifyDropTicket, async (req, res) => {
  const up = await loadDropUpload(req, res);
  if (!up) return;
  await uploadReply(res, async () => {
    const node = await completeUpload(up, { wait: !prefersAsync(req) });
    if (node) return { ok: true, node: { id: node.id, name: node.name, size: node.size } }; // the rest is the owner's business
    res.status(202);
    return { status: "finalizing", uploadId: up.id };
  });
});

api.delete("/drop/:code/uploads/:id", verifyDropTicket, async (req, res) => {
  const up = await loadDropUpload(req, res);
  if (!up) return;
  await discardUpload(up);
  res.json({ ok: true });
});

api.get("/folders/tree", auth, async (req, res) => {
  if (req.query.within) return res.json(await foldersWithin(String(req.query.within), req.user.id));
  const folders = await Node.find({
    type: "folder",
    deleted_at: null,
    owner_id: req.user.id,
  })
    .select("id parent_id name")
    .sort({ name: 1 })
    .lean();
  res.json({ folders });
});

api.post("/folders/:id/auto-organize", auth, async (req, res) => {
  try {
    const folder = await requireOwnedNode(req.params.id, req.user.id, {
      type: "folder",
      allowRoot: true,
    });
    const items = await children(folder.id, req.user.id);
    const files = items.filter((n) => n.type === "file");
    if (files.length === 0) {
      return res.json({ ok: true, organized: 0, categories: [] });
    }

    const categoryFor = (file) => {
      const m = String(file.mime || "").toLowerCase();
      const n = String(file.name || "").toLowerCase();
      if (m.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/.test(n)) return "Images";
      if (m.startsWith("video/") || /\.(mp4|mkv|mov|avi|webm|m4v)$/.test(n)) return "Videos";
      if (m.startsWith("audio/") || /\.(mp3|wav|ogg|flac|m4a|aac)$/.test(n)) return "Audio";
      if (/\.(zip|rar|7z|tar|gz|xz|bz2)$/.test(n) || m.includes("zip") || m.includes("archive")) return "Archives";
      if (/\.(js|jsx|ts|tsx|py|c|cpp|h|rs|go|java|sh|json|yml|yaml|html|css|sql|dart|md)$/.test(n)) return "Code";
      if (m === "application/pdf" || /\.(pdf|docx?|xlsx?|pptx?|txt|csv|rtf)$/.test(n)) return "Documents";
      return "Other";
    };

    const existingFolders = new Map(
      items.filter((n) => n.type === "folder").map((n) => [n.name.toLowerCase(), n])
    );

    const usedCategories = new Set();
    let organized = 0;
    let lastCursor = 0;

    for (const file of files) {
      const cat = categoryFor(file);
      let targetFolder = existingFolders.get(cat.toLowerCase());
      if (!targetFolder) {
        const created = await createFolderNode({
          parentId: folder.id,
          name: cat,
          ownerId: req.user.id,
        });
        targetFolder = created.node;
        existingFolders.set(cat.toLowerCase(), targetFolder);
        lastCursor = created.cursor;
      }
      const moved = await updateNode({
        id: file.id,
        parentId: targetFolder.id,
        ownerId: req.user.id,
      });
      lastCursor = moved.cursor;
      usedCategories.add(cat);
      organized++;
    }

    if (lastCursor) emitSyncChange(req.user.id, lastCursor);
    res.json({ ok: true, organized, categories: Array.from(usedCategories) });
  } catch (e) {
    bad(res, e.status || 500, e.message);
  }
});

api.post("/nodes/move", auth, async (req, res) => {
  const { ids, targetParentId } = req.body || {};
  if (!Array.isArray(ids) || !ids.length) return bad(res, 400, "ids array required");
  const target = await getNode(targetParentId);
  if (!target || target.type !== "folder" || target.deleted_at)
    return bad(res, 404, "target folder not found");

  let moved = 0;
  let lastCursor = 0;
  const deviceId = req.headers["x-device-id"] || null;

  const { ownerId } = await requireAccess(target.id, req.user.id, "editor", { type: "folder", allowRoot: true });
  for (const id of ids) {
    try {
      const change = await requireChange(id, req.user.id);
      if (change.ownerId !== ownerId) continue;
      const { node, cursor } = await updateNode({
        id,
        parentId: target.id,
        ownerId,
        deviceId,
      });
      moved++;
      lastCursor = cursor;
      await record(ownerId, req.user.id, "move", { node });
    } catch (_) {}
  }

  if (moved > 0 && lastCursor) {
    emitSyncChange(ownerId, lastCursor);
  }
  res.json({ ok: true, moved });
});

/* -------------------------------------------------------- chunked uploads */

api.post("/uploads", auth, async (req, res) => {
  const {
    name, size, mime, parentId, hash, clientModifiedAt,
    deviceId, replaceNodeId, baseVersion, onNameConflict,
  } = req.body || {};

  const { ownerId } = await requireAccess(parentId, req.user.id, "editor", { type: "folder", allowRoot: true });
  const guest = ownerId !== req.user.id;
  if (!name || !(Number.isSafeInteger(size) && size >= 0))
    return bad(res, 400, "name and size required");
  if ([hash, replaceNodeId, onNameConflict].some((v) => v != null && typeof v !== "string")) return bad(res, 400, "Invalid request");

  // Check ownership and version conflict early if replacing a node
  if (replaceNodeId) {
    if (guest) await requireAccess(replaceNodeId, req.user.id, "editor", { type: "file" });
    const existing = await requireOwnedNode(replaceNodeId, ownerId, {
      type: "file",
      includeDeleted: true,
    });
    if (baseVersion !== undefined && baseVersion !== null && existing.version !== Number(baseVersion)) {
      return res.status(409).json({
        error: {
          code: "VERSION_CONFLICT",
          message: "Node changed since baseVersion",
          current: { version: existing.version, hash: existing.hash },
        },
      });
    }
  }

  // Instant Deduplication check (per-user, verified blob match). Not for guests: knowing a hash must not
  // be enough to get at a file the owner did not share.
  if (hash && size > 0 && !guest) {
    const verifiedBlob = await findVerifiedBlob(req.user.id, hash, size);
    if (verifiedBlob) {
      try {
        const { node, cursor } = await createFileNode({
          parentId,
          name,
          size,
          mime,
          ownerId: req.user.id,
          hash,
          clientModifiedAt,
          deviceId: deviceId || req.headers["x-device-id"] || null,
          replaceNodeId,
          baseVersion,
          blobId: verifiedBlob.id,
        });

        emitSyncChange(req.user.id, cursor);
        await record(req.user.id, req.user.id, replaceNodeId ? "new_version" : "upload", { node });
        return res.json({ dedup: true, node, cursor });
      } catch (e) {
        if (e.code === "VERSION_CONFLICT") {
          return res.status(409).json({ error: { code: e.code, message: e.message, current: e.current } });
        }
        return bad(res, 500, e.message);
      }
    }
  }

  res.json(
    await createUpload({
      name: String(name),
      parent_id: parentId,
      size,
      mime: mime || null,
      user_id: ownerId,
      actor_id: guest ? req.user.id : null,
      hash: hash || null,
      base_version: baseVersion !== undefined ? Number(baseVersion) : null,
      replace_node_id: replaceNodeId || null,
      on_name_conflict: onNameConflict || "rename",
      client_modified_at: clientModifiedAt ? Number(clientModifiedAt) : null,
      device_id: deviceId || req.headers["x-device-id"] || null,
    })
  );
});

const prefersAsync = (req) => String(req.headers.prefer || "").toLowerCase().includes("respond-async");

/** Send the result of an upload step, keeping the error shapes existing clients rely on. */
async function uploadReply(res, step) {
  try {
    const body = await step();
    res.json(body);
  } catch (e) {
    if (res.headersSent || res.destroyed) return;
    if (e.code === "VERSION_CONFLICT") {
      return res.status(409).json({ error: { code: e.code, message: e.message, current: e.current } });
    }
    if (e.code === "HASH_MISMATCH") {
      return res.status(422).json({ error: { code: e.code, message: e.message, computed: e.computed } });
    }
    if (!e.status || e.status >= 500) console.error("[upload]", e.message);
    res.status(e.status || 500).json({
      error: e.message,
      ...(typeof e.code === "string" ? { code: e.code } : {}),
      ...(e.missing ? { missing: e.missing } : {}),
    });
  }
}

async function loadUpload(req, res) {
  const up = await Upload.findOne({ id: req.params.id }).lean();
  if (!up) {
    bad(res, 404, "upload not found");
    return null;
  }
  if ((up.actor_id || up.user_id) !== req.user.id) {
    bad(res, 403, "Forbidden");
    return null;
  }
  // Access may have been taken away since the upload began. Cancelling stays possible.
  if (up.actor_id && up.status !== "completed" && req.method !== "DELETE") {
    await requireAccess(up.parent_id, req.user.id, "editor", { type: "folder" });
  }
  return up;
}

api.put("/uploads/:id/parts/:idx", auth, async (req, res) => {
  const up = await loadUpload(req, res);
  if (!up) return;
  if (!tg.client) return bad(res, 503, tg.error || "Telegram storage offline");
  if (!(await getUserChannelId(up.user_id))) {
    return bad(res, 400, "No Telegram channel linked for this user");
  }
  await uploadReply(res, () => receivePart(req, up));
});

api.get("/uploads/:id", auth, async (req, res) => {
  const up = await loadUpload(req, res);
  if (up) res.json(await uploadStatus(up));
});

api.post("/uploads/:id/complete", auth, async (req, res) => {
  const up = await loadUpload(req, res);
  if (!up) return;
  await uploadReply(res, async () => {
    const node = await completeUpload(up, { wait: !prefersAsync(req) });
    if (node) return node;
    res.status(202);
    return { status: "finalizing", uploadId: up.id };
  });
});

api.delete("/uploads/:id", auth, async (req, res) => {
  const up = await loadUpload(req, res);
  if (!up) return;
  await discardUpload(up);
  res.json({ ok: true });
});

/* ----------------------------------------------- playable video segments */

async function describeSegments(node) {
  const job = await VideoJob.findOne({ file_id: node.id }).lean();
  const eligible =
    isVideoFile(node.name, node.mime) && (Boolean(job) || (await getChunksForNodeOrBlob(node)).length > 1);
  return {
    eligible,
    status: job?.status || "none",
    error: sanitizeVideoError(job?.error),
    segments: (job?.parts || []).map((p) => ({
      idx: p.idx,
      fileId: p.file_id,
      filename: p.filename,
      size: p.size,
      durationSec: p.durationSec ?? null,
    })),
  };
}

api.get("/files/:id/segments", auth, async (req, res) => {
  const { node } = await requireAccess(req.params.id, req.user.id, "viewer", { type: "file" });
  res.json(await describeSegments(node));
});

// Start (or retry) splitting, including for big videos uploaded before this existed.
api.post("/files/:id/segments", auth, async (req, res) => {
  const { node } = await requireAccess(req.params.id, req.user.id, "editor", { type: "file" });
  const { eligible, status } = await describeSegments(node);
  if (!eligible) return bad(res, 400, "This file does not need splitting");
  if (["none", "failed", "unavailable", "too_large"].includes(status)) {
    const old = await VideoJob.findOne({ file_id: node.id }).lean();
    await resetVideoJob(node.id);
    await maybeCreateVideoJob(node, old?.api_key_id || null, {
      callbackUrl: old?.callback_url,
      generatePostingCopy: old ? old.generate_posting_copy : false,
    });
  }
  res.status(202).json(await describeSegments(node));
});

/* ------------------------------------------------------- ranged downloads */

async function serveNodeContent(req, res, node, { blobIdOverride = null, sizeOverride = null } = {}) {
  if (!node || node.type !== "file" || node.deleted_at) return bad(res, 404, "file not found");
  if (!tg.client) return bad(res, 503, tg.error || "Telegram storage not connected");

  const chunks = await getChunksForNodeOrBlob(node, blobIdOverride);
  const total = sizeOverride !== null && sizeOverride !== undefined ? sizeOverride : node.size;
  const totalChunkBytes = chunks.reduce((s, c) => s + (c.size || 0), 0);
  if (total > 0 && (chunks.length === 0 || totalChunkBytes !== total)) {
    return bad(res, 502, "File chunks missing or corrupted");
  }

  const ownerChannelId = node.owner_id ? await getUserChannelId(node.owner_id) : null;
  const peerCache = new Map();
  const resolveChunkPeer = async (c) => {
    const cid = c.channel_id || ownerChannelId;
    if (!cid) {
      if (!node.owner_id && tg.channel) return tg.channel;
      throw Object.assign(new Error("No Telegram channel connected for this file"), { status: 503 });
    }
    if (peerCache.has(cid)) return peerCache.get(cid);
    const resolved = await resolvePeerForChannelId(cid);
    peerCache.set(cid, resolved);
    return resolved;
  };

  // Content only changes together with its blob, so a browser that has it need not have it sent again.
  const etag = `"${blobIdOverride || node.blob_id || `${node.id}-${node.updated_at}`}-${total}"`;
  const caching = { ETag: etag, "Cache-Control": req.user ? "private, max-age=300" : "no-cache" };
  if (String(req.headers["if-none-match"] || "").split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
    return res.status(304).set(caching).end();
  }

  let start = 0, end = Math.max(total - 1, 0), status = 200;
  // A half-finished download of an older version must start over, not continue with the new one.
  const range = !req.headers["if-range"] || req.headers["if-range"] === etag ? req.headers.range : undefined;
  if (range && total > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Number(m[2]) : total - 1;
      } else {
        start = Math.max(total - Number(m[2]), 0);
        end = total - 1;
      }
      end = Math.min(end, total - 1);
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start > end ||
        start >= total
      ) {
        return res.status(416).set("Content-Range", `bytes */${total}`).end();
      }
      status = 206;
    }
  }

  // Pre-resolve required chunk peers before sending headers (H1)
  if (req.method !== "HEAD" && total > 0) {
    try {
      let posPre = 0;
      for (const c of chunks) {
        const cStart = posPre, cEnd = posPre + c.size - 1;
        posPre += c.size;
        if (cEnd < start) continue;
        if (cStart > end) break;
        await resolveChunkPeer(c);
      }
    } catch (e) {
      return bad(res, e.status || 503, e.message || "No Telegram channel connected for this file");
    }
  } else if (chunks.length === 0 && !ownerChannelId && !(!node.owner_id && tg.channel)) {
    return bad(res, 503, "No Telegram channel connected for this file");
  }

  const safeAscii = (node.name || "download").replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encodedName = encodeURIComponent(node.name || "download");
  const contentType = inferMime(node.name, node.mime);
  const SAFE_INLINE_MIMES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/avif",
    "video/mp4",
    "video/quicktime",
    "video/webm",
    "video/x-matroska",
    "video/x-msvideo",
    "audio/mpeg",
    "audio/mp4",
    "audio/wav",
    "audio/ogg",
    "audio/flac",
    "application/pdf",
  ]);
  const disposition =
    req.query.dl === "1" || !SAFE_INLINE_MIMES.has(contentType) ? "attachment" : "inline";

  const responseHeaders = {
    ...caching,
    "Accept-Ranges": "bytes",
    "Content-Type": contentType,
    "Content-Length": String(total === 0 ? 0 : end - start + 1),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox; media-src 'self'; img-src 'self'",
    "Content-Disposition":
      `${disposition}; ` +
      `filename="${safeAscii}"; filename*=UTF-8''${encodedName}`,
  };
  if (status === 206) {
    responseHeaders["Content-Range"] = `bytes ${start}-${end}/${total}`;
  }

  let headersSent = false;
  const sendHeadersOnce = () => {
    if (headersSent) return;
    headersSent = true;
    res.status(status).set(responseHeaders);
  };

  if (req.method === "HEAD" || total === 0) {
    sendHeadersOnce();
    return res.end();
  }

  let closed = false;
  res.on("close", () => {
    if (!res.writableEnded) closed = true;
  });
  try {
    let pos = 0;
    for (const c of chunks) {
      const cStart = pos, cEnd = pos + c.size - 1;
      pos += c.size;
      if (cEnd < start) continue;
      if (cStart > end) break;
      const chunkPeer = await resolveChunkPeer(c);
      await streamRange(
        c.msg_id,
        Math.max(start - cStart, 0),
        Math.min(end - cStart, c.size - 1),
        async (buf) => {
          if (closed) return false;
          sendHeadersOnce();
          return await writeWithDrainOrClose(res, buf, () => closed);
        },
        chunkPeer
      );
      if (closed) break;
    }
    if (!closed) {
      sendHeadersOnce();
      res.end();
    }
  } catch (e) {
    console.error("[download]", e.message);
    if (!headersSent && !res.headersSent) {
      return bad(res, e.status || 502, e.message || "Failed to stream file from Telegram");
    }
    if (!res.writableEnded) {
      res.destroy(e);
    }
  }
}

api.get("/files/:id/content", authMedia, async (req, res) => {
  const { node, role, ownerId } = await requireAccess(req.params.id, req.user.id, "viewer", { type: "file" });
  // The owner looking at their own files is not worth a line; someone else seeing them always is.
  if (req.query.dl === "1" || role !== "owner") {
    const shown = node.hidden ? (await getNode(node.source_file_id)) || node : node;
    await record(ownerId, req.user.id, req.query.dl === "1" ? "download" : "open", { node: shown, once: true });
  }
  if (req.query.version !== undefined) {
    if (role !== "owner") return bad(res, 403, "Only the owner can open older versions");
    const ver = await FileVersion.findOne({
      node_id: node.id,
      version: Number(req.query.version),
    }).lean();
    if (!ver) return bad(res, 404, "File version not found");
    return serveNodeContent(req, res, node, {
      blobIdOverride: ver.blob_id,
      sizeOverride: ver.size,
    });
  }
  return serveNodeContent(req, res, node);
});

api.get("/nodes/:id/versions/:version/content", authMedia, async (req, res) => {
  const node = await requireOwnedNode(req.params.id, req.user.id, { type: "file", includeDeleted: true });
  const ver = await FileVersion.findOne({
    node_id: node.id,
    version: Number(req.params.version),
  }).lean();
  if (!ver) return bad(res, 404, "File version not found");
  return serveNodeContent(req, res, node, {
    blobIdOverride: ver.blob_id,
    sizeOverride: ver.size,
  });
});

function setPublicShareHeaders(res) {
  res.set({
    "X-Robots-Tag": "noindex",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
  });
}

api.options(["/share/:id/content", "/share/:id/content/:filename"], (_req, res) => {
  setPublicShareHeaders(res);
  res.status(204).end();
});

api.get(["/share/:id/content", "/share/:id/content/:filename"], async (req, res) => {
  setPublicShareHeaders(res);
  const share = await getShare(req.params.id);
  if (!share) return bad(res, 404, "share link not found");
  if (share.pass_hash && !openedWithPassword(share, req.query.k)) return askSharePassword(req, res, share);
  const node = await getNode(share.file_id);
  if (node && !node.deleted_at) countLinkOpen(req, share);
  if (node && !node.deleted_at && !share.created_by_key_id) {
    await record(node.owner_id, { label: "someone with the link" }, "link_opened", { node, once: true });
  }
  if (node?.type === "folder" && !node.deleted_at) return sendFolderZip(req, res, node, node.owner_id);
  await serveNodeContent(req, res, node);
});

/**
 * The same link, for posting: a video's smaller H.264 copy when there is one, otherwise the file itself. The
 * address is known right after the upload, so apps can save it before the copy exists.
 */
api.get(["/share/:id/posting", "/share/:id/posting/:filename"], async (req, res) => {
  setPublicShareHeaders(res);
  const share = await getShare(req.params.id);
  if (!share) return bad(res, 404, "share link not found");
  if (share.pass_hash && !openedWithPassword(share, req.query.k)) return askSharePassword(req, res, share);
  const node = await getNode(share.file_id);
  if (node?.type !== "file" || node.deleted_at) return bad(res, 404, "file not found");
  const job = await getVideoJobByFileId(node.id);
  if (!job?.posting_copy?.file_id && ["queued", "probing", "splitting", "uploading"].includes(job?.status)) {
    res.set({ "Retry-After": "60", "Cache-Control": "no-store" });
    return bad(res, 503, "This video is still being prepared. Try again in a minute.", { code: "NOT_READY" });
  }
  countLinkOpen(req, share);
  const copy = job?.posting_copy?.file_id ? await getNode(job.posting_copy.file_id) : null;
  await serveNodeContent(req, res, copy && !copy.deleted_at ? copy : node);
});

/** Download with an API key, without making a public link. */
api.get("/v1/files/:id/content", authApiKey("read", { rateLimitBucket: "read" }), async (req, res) => {
  const node = await loadScopedV1File(req, res);
  if (!node) return;
  if (req.method === "GET") countKeyUse(req.apiKey.id, "downloads");
  await record(node.owner_id, { label: `API key ${req.apiKey.name}` }, "download", { node, once: true });
  await serveNodeContent(req, res, node);
});

/* A link with a password first shows a small page asking for it, then goes on with a pass that lasts 6 hours. */

function openedWithPassword(share, pass) {
  try {
    return jwt.verify(String(pass || ""), cfg.jwtSecret, { audience: "telemoon:share", issuer: "telemoon" }).sid === share.id;
  } catch (_) {
    return false;
  }
}

/** Players ask for a file in many pieces; only the first one counts. */
function countLinkOpen(req, share) {
  if (req.method === "GET" && /^(bytes=0-.*)?$/.test(req.headers.range || "")) countKeyUse(share.created_by_key_id, "link_opens");
}

function askSharePassword(req, res, share, wrong = false) {
  res.status(401).set("Cache-Control", "no-store");
  if (!req.accepts(["json", "html"]) || req.accepts(["json", "html"]) === "json") {
    return res.json({ error: "This link needs a password", code: "PASSWORD_NEEDED" });
  }
  res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TeleMoon</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0E1220;color:#E9ECFA;font:16px/1.5 system-ui,sans-serif}
form{box-sizing:border-box;width:min(360px,calc(100vw - 32px));padding:24px;background:#171C30;border:1px solid #262D4A;border-radius:16px;display:grid;gap:12px}
h1{margin:0;font-size:1.3rem}input,button{font:inherit;padding:10px 12px;border-radius:10px;border:1px solid #262D4A;background:#0E1220;color:inherit}
button{background:#F0D9A8;color:#0E1220;font-weight:600;border:0;cursor:pointer}:focus-visible{outline:2px solid #F0D9A8;outline-offset:2px}p{margin:0;color:#FF9A9A}
</style><form method="post" action="/api/share/${share.id}/unlock"><h1>This file has a password</h1>
<label for="p">Ask the person who sent you the link.</label><input id="p" name="password" type="password" required autofocus autocomplete="off">
${wrong ? '<p role="alert">That password is not right.</p>' : ""}<button>Open</button></form></html>`);
}

/** /s/<code>: the address people see. Mounted outside /api. */
const shortLimiter = rateLimitByIp({ name: "share-short", max: 60, windowMs: 60_000 });
export const shortLinks = Router();
shortLinks.get("/:code", shortLimiter, wrapAsync(async (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  const share = await getShareByCode(req.params.code);
  if (!share) return res.status(404).type("text").send("This link does not exist or was turned off.");
  res.redirect(302, `/api/share/${share.id}/content${req.query.dl === "1" ? "?dl=1" : ""}`);
}));

const unlockLimiter = rateLimitByIp({ name: "share-unlock", max: 15, windowMs: 60_000 });
const unlockLinkLimiter = rateLimitByIp({ name: "share-unlock-link", max: 60, windowMs: 60_000, by: (req) => req.params.id });
api.post("/share/:id/unlock", unlockLimiter, unlockLinkLimiter, express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
  const share = await getShare(req.params.id);
  if (!share?.pass_hash) return bad(res, 404, "share link not found");
  if (!(await bcrypt.compare(String(req.body?.password || ""), share.pass_hash))) return askSharePassword(req, res, share, true);
  const pass = jwt.sign({ sid: share.id }, cfg.jwtSecret, { audience: "telemoon:share", issuer: "telemoon", expiresIn: "6h" });
  res.redirect(303, `/api/share/${share.id}/content?k=${pass}`);
});

api.get("/folders/:id/download", authMedia, async (req, res) => {
  const { node: rootFolder, ownerId } = await requireAccess(req.params.id, req.user.id, "viewer", {
    type: "folder",
    allowRoot: true,
  });
  if (tg.client) await record(ownerId, req.user.id, "download", { node: rootFolder });
  await sendFolderZip(req, res, rootFolder, ownerId);
});

async function sendFolderZip(req, res, rootFolder, ownerId) {
  if (!tg.client) return bad(res, 503, tg.error || "Telegram storage not connected");

  let peer = tg.channel;
  if (rootFolder.owner_id) {
    try {
      peer = await resolvePeer(await getUserPeer(rootFolder.owner_id));
    } catch (_) {
      peer = tg.channel;
    }
  }
  if (!peer) {
    return bad(res, 503, "No Telegram channel connected for this folder");
  }

  const safeAscii = (rootFolder.name || "folder").replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encodedName = encodeURIComponent(rootFolder.name || "folder");

  res.status(200).set({
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${safeAscii}.zip"; filename*=UTF-8''${encodedName}.zip`,
  });

  if (req.method === "HEAD") return res.end();

  const archive = new archiver.ZipArchive({ zlib: { level: 1 } });
  archive.on("error", (err) => console.error("[zip error]", err));
  archive.pipe(res);

  let closed = false;
  res.on("close", () => (closed = true));

  async function addFolder(folderId, basePath) {
    if (closed) return;
    const folderChildren = await children(folderId, ownerId);
    for (const child of folderChildren) {
      if (closed) return;
      const childPath = basePath ? `${basePath}/${child.name}` : child.name;

      if (child.type === "folder") {
        archive.append("", { name: childPath + "/" });
        await addFolder(child.id, childPath);
      } else {
        const fileChunks = await getChunksForNodeOrBlob(child);
        const sumBytes = fileChunks.reduce((s, c) => s + (c.size || 0), 0);
        if (child.size > 0 && (fileChunks.length === 0 || sumBytes !== child.size)) {
          continue;
        }
        const { PassThrough } = await import("node:stream");
        const pt = new PassThrough();

        archive.append(pt, { name: childPath });

        const childOwnerCid = child.owner_id ? await getUserChannelId(child.owner_id) : null;

        try {
          for (const c of fileChunks) {
            if (closed) break;
            if (c.size > 0) {
              const cid = c.channel_id || childOwnerCid;
              const chunkPeer = cid ? await resolvePeerForChannelId(cid) : peer;
              await streamRange(
                c.msg_id,
                0,
                c.size - 1,
                async (buf) => {
                  return await writeWithDrainOrClose(pt, buf, () => closed);
                },
                chunkPeer
              );
            }
          }
        } catch (e) {
          console.error("[zip stream]", e.message);
        }
        pt.end();
      }
    }
  }

  try {
    await addFolder(rootFolder.id, "");
  } finally {
    archive.finalize();
  }
}

rawApi.use((err, _req, res, _next) => {
  if (res.headersSent) return;
  const status = err?.status || 500;
  if (status >= 500) console.error("[api error]", err);
  // Messages we wrote ourselves carry a status. Others can name hosts, paths or queries.
  res.status(status).json({ error: err?.status ? err.message : "Internal server error" });
});
