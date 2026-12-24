import bigInt from "big-integer";
import {
  now, ApiKeyBlob, Blob, Chunk, Node, FileVersion, Share, VideoJob,
  getDerivedFileIds, getSetting, getUserChannelId, Grant, setSetting,
} from "./db.js";
import { deleteMessages, normalizeChannelRef, resolvePeer, tg } from "./telegram.js";
import { startKeepAlive } from "./keepalive.js";
import { cleanupAbandonedUploadSessions } from "./v1.js";

async function resolvePeerForChannelId(channelId) {
  if (!channelId) return null;
  const parsed = normalizeChannelRef(channelId);
  const cid = parsed.type === "id" || parsed.type === "username" ? parsed.ref : String(channelId).trim();
  const ref = /^-?\d+$/.test(cid) ? bigInt(cid) : cid;
  return resolvePeer(ref);
}

async function deleteBlobAndTelegramChunks(blob, { dryRun = false, requireTgWhenMessagesExist = false } = {}) {
  const chunkRows = await Chunk.find({ blob_id: blob.id }, { msg_id: 1, channel_id: 1 }).lean();
  const fallbackChannelId = await getUserChannelId(blob.user_id);

  // Group unique msg_ids per channel_id so we delete from the exact channel each chunk lives in (H2).
  const byChannel = new Map();
  const uniqueMsgKeys = new Set();
  for (const r of chunkRows) {
    if (!r.msg_id) continue;
    const cid = r.channel_id || fallbackChannelId || "__default__";
    const key = `${cid}:${r.msg_id}`;
    if (uniqueMsgKeys.has(key)) continue;
    uniqueMsgKeys.add(key);
    // Another blob pointing at the same message (a channel post that was once indexed twice) still needs it.
    if (await Chunk.exists({ msg_id: r.msg_id, channel_id: r.channel_id, blob_id: { $nin: [blob.id, null] } })) {
      uniqueMsgKeys.delete(key);
      continue;
    }
    if (!byChannel.has(cid)) byChannel.set(cid, []);
    byChannel.get(cid).push(r.msg_id);
  }

  const msgCount = uniqueMsgKeys.size;
  if (dryRun) {
    return { deletedBlob: 1, deletedMsgs: msgCount };
  }

  if (msgCount > 0 && requireTgWhenMessagesExist && !tg.client) {
    return { deletedBlob: 0, deletedMsgs: 0 };
  }

  if (msgCount > 0 && tg.client) {
    for (const [cid, msgIds] of byChannel.entries()) {
      try {
        let peer = null;
        if (cid === "__default__") {
          peer = tg.channel || null;
        } else {
          peer = await resolvePeerForChannelId(cid);
        }
        if (peer) {
          await deleteMessages(msgIds, peer);
        }
      } catch (err) {
        console.warn(`[gc] deleteMessages failed for blob ${blob.id} channel ${cid}:`, err.message);
      }
    }
  }

  await Chunk.deleteMany({ blob_id: blob.id });
  await ApiKeyBlob.deleteMany({ blob_id: blob.id });
  await Blob.deleteOne({ id: blob.id });
  return { deletedBlob: 1, deletedMsgs: msgCount };
}

/**
 * Permanently purge file nodes, their derived processed nodes (H3), shares,
 * version history, and any now-unreferenced blobs + Telegram messages (H2).
 */
export async function purgeFileNodesPermanent(nodeIds) {
  if (!nodeIds || nodeIds.length === 0) return { purgedNodes: 0, deletedBlobs: 0, deletedMessages: 0 };
  const derivedIds = await getDerivedFileIds(nodeIds);
  const allNodeIds = [...new Set([...nodeIds, ...derivedIds])];

  const [nodesToPurge, versionsToPurge] = await Promise.all([
    Node.find({ id: { $in: allNodeIds } }, { blob_id: 1 }).lean(),
    FileVersion.find({ node_id: { $in: allNodeIds } }, { blob_id: 1 }).lean(),
  ]);
  const candidateBlobIds = [
    ...new Set([
      ...nodesToPurge.map((n) => n.blob_id).filter(Boolean),
      ...versionsToPurge.map((v) => v.blob_id).filter(Boolean),
    ]),
  ];

  await Share.deleteMany({ file_id: { $in: allNodeIds } });
  await Grant.deleteMany({ node_id: { $in: allNodeIds } });
  await VideoJob.deleteMany({ file_id: { $in: allNodeIds } });
  await FileVersion.deleteMany({ node_id: { $in: allNodeIds } });
  await Node.deleteMany({ id: { $in: allNodeIds } });

  let deletedBlobs = 0;
  let deletedMessages = 0;
  for (const blobId of candidateBlobIds) {
    const [stillInNode, stillInVersion] = await Promise.all([
      Node.findOne({ blob_id: blobId }, { _id: 1 }).lean(),
      FileVersion.findOne({ blob_id: blobId }, { _id: 1 }).lean(),
    ]);
    if (stillInNode || stillInVersion) {
      // Preserve chunk mappings under file_id = blobId before dropping dead node file_id rows
      const orphaned = await Chunk.find({ file_id: { $in: allNodeIds }, blob_id: blobId }).lean();
      for (const c of orphaned) {
        await Chunk.findOneAndUpdate(
          { file_id: blobId, idx: c.idx },
          {
            $setOnInsert: {
              file_id: blobId,
              idx: c.idx,
              msg_id: c.msg_id,
              size: c.size,
              blob_id: blobId,
              channel_id: c.channel_id || null,
            },
          },
          { upsert: true }
        );
      }
      await Chunk.deleteMany({ file_id: { $in: allNodeIds }, blob_id: blobId });
      continue;
    }
    const b = await Blob.findOne({ id: blobId }).lean();
    if (!b) {
      await Chunk.deleteMany({ file_id: { $in: allNodeIds }, blob_id: blobId });
      continue;
    }
    const res = await deleteBlobAndTelegramChunks(b, {
      dryRun: false,
      requireTgWhenMessagesExist: false,
    });
    await Chunk.deleteMany({ file_id: { $in: allNodeIds }, blob_id: blobId });
    deletedBlobs += res.deletedBlob;
    deletedMessages += res.deletedMsgs;
  }
  await Chunk.deleteMany({ file_id: { $in: allNodeIds } });

  return { purgedNodes: allNodeIds.length, deletedBlobs, deletedMessages };
}

/**
 * Blob Garbage Collection job.
 * Purges expired trashed nodes and removes unreferenced blobs + Telegram messages
 * after a grace period.
 */
export async function runBlobGC({ dryRun = false, graceDays = 30 } = {}) {
  const graceMs = graceDays * 24 * 60 * 60 * 1000;
  const t = now();
  const cutoff = t - graceMs;

  // Step 1: Purge soft-deleted nodes whose trash grace period has expired (H2/H3)
  const expiredNodes = await Node.find(
    { deleted_at: { $ne: null, $lte: cutoff } },
    { id: 1, blob_id: 1, deleted_at: 1 }
  ).lean();
  const expiredNodeIds = expiredNodes.map((n) => n.id);
  const derivedExpiredIds = await getDerivedFileIds(expiredNodeIds);
  const allExpiredNodeIds = [...new Set([...expiredNodeIds, ...derivedExpiredIds])];

  const expiredVersionBlobs = allExpiredNodeIds.length
    ? await FileVersion.find({ node_id: { $in: allExpiredNodeIds } }, { blob_id: 1 }).lean()
    : [];
  const expiredFreedBlobTimestamps = new Map();
  for (const n of expiredNodes) {
    if (n.blob_id) {
      const prev = expiredFreedBlobTimestamps.get(n.blob_id);
      if (prev === undefined || n.deleted_at < prev) expiredFreedBlobTimestamps.set(n.blob_id, n.deleted_at);
    }
  }
  for (const v of expiredVersionBlobs) {
    if (v.blob_id && !expiredFreedBlobTimestamps.has(v.blob_id)) {
      expiredFreedBlobTimestamps.set(v.blob_id, cutoff);
    }
  }

  if (!dryRun && allExpiredNodeIds.length > 0) {
    await Share.deleteMany({ file_id: { $in: allExpiredNodeIds } });
    await Grant.deleteMany({ node_id: { $in: allExpiredNodeIds } });
    await VideoJob.deleteMany({ file_id: { $in: allExpiredNodeIds } });
    await FileVersion.deleteMany({ node_id: { $in: allExpiredNodeIds } });
    await Node.deleteMany({ id: { $in: allExpiredNodeIds } });
  }

  // Step 2: Find blob ids still referenced by non-expired nodes or file_versions
  const nodeQuery =
    dryRun && allExpiredNodeIds.length > 0
      ? { id: { $nin: allExpiredNodeIds }, blob_id: { $ne: null } }
      : { blob_id: { $ne: null } };
  const versionQuery =
    dryRun && allExpiredNodeIds.length > 0
      ? { node_id: { $nin: allExpiredNodeIds }, blob_id: { $ne: null } }
      : { blob_id: { $ne: null } };

  const [referencedByNodes, referencedByVersions, allBlobs] = await Promise.all([
    Node.distinct("blob_id", nodeQuery),
    FileVersion.distinct("blob_id", versionQuery),
    Blob.find({}).lean(),
  ]);
  const referencedSet = new Set([...referencedByNodes, ...referencedByVersions]);

  let newlyMarked = 0;
  const reRefIds = [];
  const unrefBlobs = [];
  const eligibleBlobs = [];

  for (const b of allBlobs) {
    const isReferenced = referencedSet.has(b.id);
    if (!isReferenced) {
      unrefBlobs.push(b);
      let unrefAt = b.unreferenced_at;
      if (unrefAt == null) {
        unrefAt = expiredFreedBlobTimestamps.has(b.id) ? expiredFreedBlobTimestamps.get(b.id) : t;
        if (!dryRun) {
          await Blob.updateOne({ id: b.id }, { $set: { unreferenced_at: unrefAt } });
        }
        newlyMarked++;
      }
      if (unrefAt <= cutoff) {
        eligibleBlobs.push(b);
      }
    } else if (b.unreferenced_at != null) {
      reRefIds.push(b.id);
    }
  }

  if (!dryRun && reRefIds.length > 0) {
    await Blob.updateMany({ id: { $in: reRefIds } }, { $set: { unreferenced_at: null } });
  }

  // Archive & clean up chunk rows on expired nodes whose blobs are STILL referenced elsewhere
  if (!dryRun && allExpiredNodeIds.length > 0 && expiredFreedBlobTimestamps.size > 0) {
    for (const blobId of expiredFreedBlobTimestamps.keys()) {
      if (!referencedSet.has(blobId)) continue;
      const orphaned = await Chunk.find({ file_id: { $in: allExpiredNodeIds }, blob_id: blobId }).lean();
      for (const c of orphaned) {
        await Chunk.findOneAndUpdate(
          { file_id: blobId, idx: c.idx },
          {
            $setOnInsert: {
              file_id: blobId,
              idx: c.idx,
              msg_id: c.msg_id,
              size: c.size,
              blob_id: blobId,
              channel_id: c.channel_id || null,
            },
          },
          { upsert: true }
        );
      }
      await Chunk.deleteMany({ file_id: { $in: allExpiredNodeIds }, blob_id: blobId });
    }
    await Chunk.deleteMany({ file_id: { $in: allExpiredNodeIds }, blob_id: null });
  }

  if (dryRun) {
    let plannedMsgs = 0;
    for (const b of eligibleBlobs) {
      const r = await deleteBlobAndTelegramChunks(b, { dryRun: true });
      plannedMsgs += r.deletedMsgs;
    }
    console.log(
      `[gc:dryRun] unreferenced: ${unrefBlobs.length}, newlyMarked: ${newlyMarked}, eligibleToDelete: ${eligibleBlobs.length}, plannedMsgs: ${plannedMsgs}`
    );
    return {
      dryRun: true,
      unreferenced: unrefBlobs.length,
      newlyMarked,
      eligible: eligibleBlobs.length,
      deletedBlobs: eligibleBlobs.length,
      deletedMessages: plannedMsgs,
    };
  }

  let deletedBlobsCount = 0;
  let deletedMsgsCount = 0;

  for (const b of eligibleBlobs) {
    const stillReferencedByNode = await Node.findOne({ blob_id: b.id }, { _id: 1 }).lean();
    const stillReferencedByVersion = stillReferencedByNode
      ? null
      : await FileVersion.findOne({ blob_id: b.id }, { _id: 1 }).lean();

    if (stillReferencedByNode || stillReferencedByVersion) continue;

    const r = await deleteBlobAndTelegramChunks(b, {
      dryRun: false,
      requireTgWhenMessagesExist: true,
    });
    deletedBlobsCount += r.deletedBlob;
    deletedMsgsCount += r.deletedMsgs;
  }

  console.log(`[gc] deleted ${deletedBlobsCount} blobs and ${deletedMsgsCount} Telegram messages.`);
  return { deletedBlobs: deletedBlobsCount, deletedMessages: deletedMsgsCount };
}

/**
 * MongoDB backup is managed by Atlas — no manual snapshot needed.
 */
export async function createDBSnapshot() {
  console.log("[snapshot] MongoDB backup is managed by Atlas. No manual snapshot required.");
  return null;
}

/** Runs the cleanup when the last one was a day ago. The very first call only starts the clock. */
export async function runDailyGC(run = runBlobGC) {
  const last = Number(await getSetting("gc_last_run")) || 0;
  if (last && now() - last < 24 * 60 * 60 * 1000) return false;
  await setSetting("gc_last_run", String(now()));
  if (!last) return false;
  await run();
  return true;
}

/**
 * Start background maintenance schedules.
 */
export function startBackgroundJobs() {
  // Auto-ping keep-alive (prevents cloud container idle sleep)
  startKeepAlive();

  // Empty the trash daily. When it last ran is kept in the database: servers that restart often never reach 24 hours.
  setInterval(() => {
    runDailyGC().catch((e) => console.error("[gc scheduled error]", e.message));
  }, 60 * 60 * 1000);

  // Run DB snapshot daily (no-op for MongoDB Atlas)
  setInterval(() => {
    createDBSnapshot().catch((e) => console.error("[snapshot scheduled error]", e.message));
  }, 24 * 60 * 60 * 1000);

  // Run abandoned upload-session cleanup every 30 minutes
  setInterval(() => {
    cleanupAbandonedUploadSessions().catch((e) => console.error("[session cleanup error]", e.message));
  }, 30 * 60 * 1000);

  // Session cleanup 10 seconds after boot
  setTimeout(() => {
    cleanupAbandonedUploadSessions().catch(() => {});
  }, 10000);
}
