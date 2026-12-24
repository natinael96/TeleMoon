/**
 * Bringing in files that were in the channel before TeleMoon was.
 *
 * Bots may not read a channel's history, but they may fetch messages by number. So: post one small message to
 * learn the newest number, remove it, and walk down from there, 100 numbers at a time and unhurried. Nothing is
 * downloaded or copied; the drive just learns where the files are. Progress is saved, so a restart carries on.
 */
import bigInt from "big-integer";
import { ensureOwnFolder } from "./access.js";
import { record } from "./activity.js";
import { ImportJob, getUserChannelId, now } from "./db.js";
import { emitSyncChange } from "./sync.js";
import { deleteMessages, indexPost, normalizeChannelRef, resolvePeer, tg } from "./telegram.js";

const BATCH = 100;
export const importTiming = { pauseMs: 1500 }; // tests shorten this
const FOLDER = "Telegram Inbox";
const fail = (status, message) => Object.assign(new Error(message), { status });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const running = new Map(); // user id -> promise

function peerOf(channelId) {
  const parsed = normalizeChannelRef(channelId);
  const ref = ["id", "username"].includes(parsed.type) ? parsed.ref : String(channelId).trim();
  return resolvePeer(/^-?\d+$/.test(ref) ? bigInt(ref) : ref, { requireFullEntity: true });
}

export async function startImport(userId) {
  if (!tg.client) throw fail(503, tg.error || "Telegram offline");
  const channelId = await getUserChannelId(userId);
  if (!channelId) throw fail(400, "Connect a Telegram channel first");
  const busy = await ImportJob.findOne({ user_id: userId, state: "running" }).lean();
  if (!busy) {
    const channel = await peerOf(channelId);
    if (channel.className !== "Channel") throw fail(400, "Old files can only be brought in from a channel");
    const probe = await tg.client.sendMessage(channel, { message: "TeleMoon is looking for older files in this channel.", silent: true });
    if (!probe?.id) throw fail(502, "Telegram did not answer as expected. Try again in a moment.");
    await deleteMessages([probe.id], channel);
    await ImportJob.updateOne(
      { user_id: userId },
      { $set: { channel_id: channelId, last_id: probe.id, next_id: probe.id - 1, found: 0, state: "running", error: null, started_at: now(), updated_at: now() } },
      { upsert: true }
    );
  }
  carryOn(userId);
  return importStatus(userId);
}

export async function stopImport(userId) {
  await ImportJob.updateOne({ user_id: userId, state: "running" }, { $set: { state: "stopped", updated_at: now() } });
  return importStatus(userId);
}

export async function importStatus(userId) {
  const job = await ImportJob.findOne({ user_id: userId }).lean();
  if (!job) return { state: "none" };
  const total = Math.max(job.last_id - 1, 0);
  return { state: job.state, error: job.error, found: job.found, checked: total - Math.max(job.next_id, 0), total, folder: FOLDER };
}

/** After a server restart: pick up what was still going. */
export async function resumeImports() {
  for (const job of await ImportJob.find({ state: "running" }).lean()) carryOn(job.user_id);
}

function carryOn(userId) {
  if (running.has(userId)) return;
  running.set(userId, walk(userId)
    .catch(async (e) => {
      console.error("[import]", e.errorMessage || e.message);
      await ImportJob.updateOne({ user_id: userId, state: "running" }, {
        $set: { state: "failed", error: e.status ? e.message : "Telegram stopped answering. Press the button to try again.", updated_at: now() },
      }).catch(() => {});
    })
    .then(async () => {
      running.delete(userId);
      // Someone may have pressed start while this one was finishing.
      if (await ImportJob.exists({ user_id: userId, state: "running" })) carryOn(userId);
    })
    .catch((e) => console.error("[import]", e.message)));
}

async function fetchBatch(channel, ids) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await tg.client.getMessages(channel, { ids });
    } catch (e) {
      // Telegram says how long to stay away. Do exactly that.
      if (attempt >= 4) throw e;
      await wait(e.seconds ? (e.seconds + 1) * 1000 : 2000 * attempt);
    }
  }
}

async function walk(userId) {
  let folder = null;
  for (;;) {
    const job = await ImportJob.findOne({ user_id: userId }).lean();
    if (!job || job.state !== "running") return;
    if (job.next_id < 1) {
      await ImportJob.updateOne({ user_id: userId, state: "running" }, { $set: { state: "done", updated_at: now() } });
      await record(userId, userId, "import", { detail: `${job.found} files` });
      return;
    }
    const channel = await peerOf(job.channel_id);
    const from = Math.max(job.next_id - BATCH + 1, 1);
    const ids = Array.from({ length: job.next_id - from + 1 }, (_, i) => job.next_id - i);
    let found = 0;
    for (const m of await fetchBatch(channel, ids)) {
      if (!m?.media) continue;
      folder ||= await ensureOwnFolder(userId, FOLDER);
      if (await indexPost(m, { cleanCid: String(channel.id), channelId: job.channel_id, ownerId: userId, parentId: folder.id })) found++;
    }
    await ImportJob.updateOne({ user_id: userId }, { $set: { next_id: from - 1, updated_at: now() }, $inc: { found } });
    if (found > 0) emitSyncChange(userId, 0);
    if (from > 1) await wait(importTiming.pauseMs);
  }
}
