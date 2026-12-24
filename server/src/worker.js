import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import bigInt from "big-integer";
import { cfg } from "./config.js";
import {
  connectDB, now, uid, ApiKey, Chunk, Node, User, VideoJob, createFileNode, createShare,
  derivedShareExpiry, getChunksForNodeOrBlob, getUserChannelId, syncDerivedShares,
} from "./db.js";
import { publicRequest } from "./keepalive.js";
import { claimNextVideoJob, renewVideoJobLease } from "./api-db.js";
import {
  checkBinaries, createPostingCopy, extractPoster, getDiskStats, probeVideo, splitMp4Parts,
} from "./ffmpeg.js";
import {
  initTelegram, tg, normalizeChannelRef, resolvePeer, sendDocument,
  sendStreamableVideo, streamRange,
} from "./telegram.js";

function setSelfLowPriority() {
  try {
    const low = os.constants?.priority?.PRIORITY_BELOW_NORMAL ?? 10;
    os.setPriority(process.pid, low);
  } catch (_) {}
}

async function getPeerForUser(userId) {
  if (!userId) {
    throw new Error("No Telegram channel connected");
  }
  const u = await User.findOne({ id: userId }, { channel_id: 1 }).lean();
  if (!u || !u.channel_id) {
    throw new Error("No Telegram channel linked for this user");
  }
  const parsed = normalizeChannelRef(u.channel_id);
  const cid =
    parsed.type === "id" || parsed.type === "username"
      ? parsed.ref
      : String(u.channel_id).trim();
  const ref = /^-?\d+$/.test(cid) ? bigInt(cid) : cid;
  return resolvePeer(ref);
}

async function resolvePeerForChannelId(channelId) {
  const parsed = normalizeChannelRef(channelId);
  const cid =
    parsed.type === "id" || parsed.type === "username"
      ? parsed.ref
      : String(channelId).trim();
  const ref = /^-?\d+$/.test(cid) ? bigInt(cid) : cid;
  return resolvePeer(ref);
}

async function downloadNodeToFile(node, outPath, fallbackPeer) {
  const chunks = await getChunksForNodeOrBlob(node);
  const totalChunkBytes = chunks.reduce((s, c) => s + (c.size || 0), 0);
  if (node.size > 0 && (chunks.length === 0 || totalChunkBytes !== node.size)) {
    throw Object.assign(new Error("Source file chunks missing or corrupted"), { nonRetryable: true });
  }

  const ownerChannelId = node.owner_id ? await getUserChannelId(node.owner_id) : null;
  const peerCache = new Map();

  const ws = fs.createWriteStream(outPath);
  try {
    for (const c of chunks) {
      if (c.size <= 0) continue;
      let chunkPeer = fallbackPeer;
      const cid = c.channel_id || ownerChannelId;
      if (cid) {
        if (peerCache.has(cid)) {
          chunkPeer = peerCache.get(cid);
        } else {
          chunkPeer = await resolvePeerForChannelId(cid);
          peerCache.set(cid, chunkPeer);
        }
      }
      await streamRange(
        c.msg_id,
        0,
        c.size - 1,
        async (buf) => {
          if (!ws.write(buf)) await once(ws, "drain");
          return true;
        },
        chunkPeer
      );
    }
    ws.end();
    await once(ws, "finish");
  } catch (err) {
    ws.destroy();
    throw err;
  }
}

function buildPartFilename(originalName, partIdx, totalParts) {
  const safeBase = path
    .basename(String(originalName || "video"), path.extname(String(originalName || "")))
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "video";
  if (totalParts <= 1) return `${safeBase}.mp4`;
  return `${safeBase}_part_${String(partIdx + 1).padStart(3, "0")}.mp4`;
}

function buildPostingCopyFilename(originalName) {
  const safeBase = path
    .basename(String(originalName || "video"), path.extname(String(originalName || "")))
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 70) || "video";
  return `${safeBase}_posting_1080p.mp4`;
}

export function sanitizeJobError(errMsg) {
  if (!errMsg) return null;
  return String(errMsg)
    .replace(/[A-Za-z]:\\[^\s"']+|\/(?:tmp|var|app|home|usr|root|opt)\/[^\s"']+/g, "[path]")
    .replace(/\r?\n[\s\S]*/g, "")
    .slice(0, 280);
}

/** Would Instagram or TikTok refuse this video as it is? */
export function needsPostingCopy(name, size, probe, maxBytes = cfg.postingCopyMaxBytes) {
  return (
    size > maxBytes ||
    probe.width > 1920 ||
    probe.height > 1920 ||
    probe.videoCodec !== "h264" ||
    Boolean(probe.audioCodec && probe.audioCodec !== "aac") ||
    !/\.(mp4|m4v|mov)$/i.test(name)
  );
}

export async function deliverVideoWebhook(job, payload, { request = publicRequest } = {}) {
  if (!job?.callback_url) return;
  try {
    const body = JSON.stringify(payload);
    const headers = { "Content-Type": "application/json", "X-TeleMoon-Event": "video.processed" };
    // Signed with the SHA-256 of the API key, which only the key's holder and this server know.
    const key = job.api_key_id ? await ApiKey.findOne({ id: job.api_key_id }, { key_hash: 1 }).lean() : null;
    if (key) {
      headers["X-TeleMoon-Key-Signature"] =
        "sha256=" + crypto.createHmac("sha256", key.key_hash).update(body).digest("hex");
    }
    if (cfg.webhookSecret) {
      headers["X-TeleMoon-Signature"] =
        "sha256=" + crypto.createHmac("sha256", cfg.webhookSecret).update(body).digest("hex");
    }
    await request(job.callback_url, { method: "POST", headers, body });
  } catch (err) {
    console.warn(`[worker webhook] failed for job=${job.id}:`, err.message);
  }
}

async function tryReuseProcessedVideo(job, node, canCreateShare) {
  const sha = job.source_sha256 || node.hash;
  if (!sha || !job.user_id || job.source_size <= 0) return null;
  const match = await VideoJob.findOne({
    user_id: job.user_id,
    source_sha256: sha,
    source_size: job.source_size,
    status: "done",
    file_id: { $ne: node.id },
  })
    .sort({ completed_at: -1 })
    .lean();
  if (!match || !match.parts?.length) return null;
  if (job.generate_posting_copy === true && !match.posting_copy?.file_id) return null;

  const cloneHiddenAsset = async (srcFileId, defaultName, mime) => {
    const srcNode = await Node.findOne({ id: srcFileId, deleted_at: null }).lean();
    if (!srcNode || !srcNode.blob_id) return null;
    const chunks = await getChunksForNodeOrBlob(srcNode, srcNode.blob_id);
    if (srcNode.size > 0 && chunks.length === 0) return null;
    const res = await createFileNode({
      parentId: "__processed__",
      name: `${uid()}_${defaultName}`,
      size: srcNode.size,
      mime: srcNode.mime || mime,
      ownerId: job.user_id,
      blobId: srcNode.blob_id,
      skipBlobHashIndex: true,
      hidden: true,
      sourceFileId: node.id,
    });
    const shareId = canCreateShare
      ? await createShare(res.node.id, {
          createdByKeyId: job.api_key_id || null,
          expiresAt: await derivedShareExpiry(node.id),
        })
      : null;
    return { node: res.node, shareId };
  };

  let posterMeta = null;
  if (match.poster?.file_id) {
    const clonedPoster = await cloneHiddenAsset(match.poster.file_id, "poster.jpg", "image/jpeg");
    if (!clonedPoster) return null;
    posterMeta = {
      file_id: clonedPoster.node.id,
      share_id: clonedPoster.shareId,
      filename: "poster.jpg",
      size: clonedPoster.node.size,
    };
  }

  let postingCopyMeta = null;
  if (match.posting_copy?.file_id) {
    const clonedCopy = await cloneHiddenAsset(
      match.posting_copy.file_id,
      match.posting_copy.filename || buildPostingCopyFilename(node.name),
      "video/mp4"
    );
    if (!clonedCopy) return null;
    postingCopyMeta = {
      file_id: clonedCopy.node.id,
      share_id: clonedCopy.shareId,
      filename: match.posting_copy.filename || buildPostingCopyFilename(node.name),
      size: clonedCopy.node.size,
      width: match.posting_copy.width ?? match.probe?.width ?? null,
      height: match.posting_copy.height ?? match.probe?.height ?? null,
    };
  }

  const clonedParts = [];
  for (let i = 0; i < match.parts.length; i++) {
    const mp = match.parts[i];
    const partFilename = buildPartFilename(node.name, i, match.parts.length);
    const cloned = await cloneHiddenAsset(mp.file_id, partFilename, "video/mp4");
    if (!cloned) return null;
    clonedParts.push({
      idx: i,
      file_id: cloned.node.id,
      share_id: cloned.shareId,
      filename: partFilename,
      size: cloned.node.size,
      durationSec: mp.durationSec ?? null,
    });
  }

  return {
    probe: match.probe,
    poster: posterMeta,
    parts: clonedParts,
    posting_copy: postingCopyMeta,
  };
}

/**
 * Process one claimed VideoJob. Dependency-injectable for tests.
 */
export async function processSingleVideoJob(job, deps = {}) {
  const tmpDir = deps.tmpDir || cfg.tmpDir;
  const ffmpegPath = deps.ffmpegPath || cfg.ffmpegPath;
  const ffprobePath = deps.ffprobePath || cfg.ffprobePath;
  const partMaxBytes = deps.partMaxBytes || cfg.partMaxBytes;
  const postingCopyMaxBytes = deps.postingCopyMaxBytes || cfg.postingCopyMaxBytes;
  const videoProcessMaxBytes = deps.videoProcessMaxBytes || cfg.videoProcessMaxBytes;
  const workerId = deps.workerId || job.locked_by || `worker-${process.pid}`;
  const getFreeDiskBytes =
    deps.getFreeDiskBytes || (async (dir) => (await getDiskStats(dir)).freeBytes);
  const checkBins = deps.checkBinaries || (() => checkBinaries({ ffmpegPath, ffprobePath }));
  const downloadSource = deps.downloadSource || downloadNodeToFile;
  const getPeer = deps.getPeer || getPeerForUser;
  const uploadDoc = deps.sendDocument || sendDocument;
  const uploadVideo = deps.sendStreamableVideo || sendStreamableVideo;

  const jobDir = path.join(tmpDir, "jobs", String(job.id).replace(/[^a-zA-Z0-9_-]/g, "_"));
  const leaseTimer = setInterval(() => {
    renewVideoJobLease(job.id, workerId).catch(() => {});
  }, 30_000);

  try {
    const bins = await checkBins();
    if (!bins.ffmpeg.available || !bins.ffprobe.available) {
      await VideoJob.updateOne(
        { id: job.id },
        {
          $set: {
            status: "unavailable",
            error: "Video processing unavailable (ffmpeg/ffprobe missing on host)",
            locked_by: null,
            lease_expires_at: null,
            updated_at: now(),
          },
        }
      );
      return { status: "unavailable" };
    }

    if (job.source_size > videoProcessMaxBytes) {
      await VideoJob.updateOne(
        { id: job.id },
        {
          $set: {
            status: "too_large",
            error: "Too large to process on this host",
            locked_by: null,
            lease_expires_at: null,
            updated_at: now(),
          },
        }
      );
      return { status: "too_large" };
    }

    await fsp.mkdir(tmpDir, { recursive: true });
    let freeBytes = await getFreeDiskBytes(tmpDir);
    const requiredBytes = Math.ceil(job.source_size * 2.5);
    // M11: In live worker (unmocked disk check), wait/retry twice before failing on transient low disk
    if (freeBytes < requiredBytes && !deps.getFreeDiskBytes) {
      for (let w = 0; w < 2 && freeBytes < requiredBytes; w++) {
        await new Promise((r) => setTimeout(r, deps.diskRetryDelayMs ?? 5000));
        freeBytes = await getFreeDiskBytes(tmpDir);
      }
    }
    if (freeBytes < requiredBytes) {
      const errMsg = `Insufficient free disk space in TMP_DIR: need ${requiredBytes} bytes (2.5x source), have ${freeBytes} bytes`;
      await VideoJob.updateOne(
        { id: job.id },
        {
          $set: {
            status: "failed",
            error: errMsg,
            locked_by: null,
            lease_expires_at: null,
            updated_at: now(),
          },
        }
      );
      await deliverVideoWebhook(job, {
        event: "video.processed",
        jobId: job.id,
        fileId: job.file_id,
        status: "failed",
        error: sanitizeJobError(errMsg),
      });
      return { status: "failed", error: errMsg };
    }

    const node = await Node.findOne({ id: job.file_id }).lean();
    if (!node || node.deleted_at) {
      throw Object.assign(new Error("Source file node missing or deleted"), { nonRetryable: true });
    }

    const ownerChannelId = await getUserChannelId(job.user_id);
    // Only API uploads get public links. Web and drop-link videos stay private to their owner.
    let canCreateShare = false;
    if (job.api_key_id) {
      const apiKeyDoc = await ApiKey.findOne({ id: job.api_key_id }, { scopes: 1 }).lean();
      canCreateShare = Boolean(apiKeyDoc?.scopes?.includes("create_share"));
    }

    // M12: Reuse previously processed video artifacts when identical source SHA-256 already processed
    if (!deps.skipDedup) {
      const reused = await tryReuseProcessedVideo(job, node, canCreateShare).catch(() => null);
      if (reused) {
        await syncDerivedShares(node.id);
        await VideoJob.updateOne(
          { id: job.id },
          {
            $set: {
              status: "done",
              probe: reused.probe,
              poster: reused.poster,
              parts: reused.parts,
              posting_copy: reused.posting_copy,
              error: null,
              locked_by: null,
              lease_expires_at: null,
              updated_at: now(),
              completed_at: now(),
            },
          }
        );
        await deliverVideoWebhook(job, {
          event: "video.processed",
          jobId: job.id,
          fileId: job.file_id,
          status: "done",
          dedup: true,
        });
        return {
          status: "done",
          dedup: true,
          probe: reused.probe,
          poster: reused.poster,
          parts: reused.parts,
          postingCopy: reused.posting_copy,
        };
      }
    }

    await fsp.mkdir(jobDir, { recursive: true });
    const sourcePath = path.join(jobDir, "source.bin");
    const peer = await getPeer(job.user_id);

    await downloadSource(node, sourcePath, peer);

    // 1. Probe video
    const probe = await probeVideo(sourcePath, { ffprobePath });
    await VideoJob.updateOne(
      { id: job.id },
      { $set: { probe, status: "splitting", updated_at: now() } }
    );

    // 2. L2: Extract & upload poster IMMEDIATELY before splitting/parts upload
    let posterMeta = job.poster?.file_id ? job.poster : null;
    if (!posterMeta) {
      const posterPath = path.join(jobDir, "poster.jpg");
      const posterInfo = await extractPoster(sourcePath, posterPath, probe.durationSec, {
        ffmpegPath,
      });
      const posterName = `${path.basename(node.name, path.extname(node.name)) || "video"}_poster.jpg`;
      const posterCaption = `tm1;f=${posterName.slice(0, 180)};p=1/1;poster=1`;
      const posterMsgId = await uploadDoc(posterPath, posterName, posterCaption, peer);
      const posterNodeRes = await createFileNode({
        parentId: "__processed__",
        name: `${uid()}_${posterName}`,
        size: posterInfo.size,
        mime: "image/jpeg",
        ownerId: job.user_id,
        parts: [{ msg_id: posterMsgId, size: posterInfo.size, channel_id: ownerChannelId }],
        skipBlobHashIndex: true,
        hidden: true,
        sourceFileId: node.id,
      });
      const posterShareId = canCreateShare
        ? await createShare(posterNodeRes.node.id, {
            createdByKeyId: job.api_key_id || null,
            expiresAt: await derivedShareExpiry(node.id),
          })
        : null;
      posterMeta = {
        file_id: posterNodeRes.node.id,
        share_id: posterShareId,
        filename: "poster.jpg",
        size: posterInfo.size,
      };
      await VideoJob.updateOne(
        { id: job.id },
        { $set: { poster: posterMeta, updated_at: now() } }
      );
    }

    // 3. Optional SMM Posting Copy (<=300MB 1080p H.264/AAC MP4)
    let postingCopyMeta = job.posting_copy?.file_id ? job.posting_copy : null;
    const needsAutoPostingCopy = needsPostingCopy(node.name, job.source_size, probe, postingCopyMaxBytes);
    const shouldBuildPostingCopy =
      !postingCopyMeta &&
      !deps.skipAutoPostingCopy &&
      (job.generate_posting_copy === true ||
        (job.generate_posting_copy !== false && needsAutoPostingCopy));

    if (shouldBuildPostingCopy) {
      const postingOutPath = path.join(jobDir, "posting_copy.mp4");
      const postingInfo = await createPostingCopy(sourcePath, postingOutPath, probe, {
        targetMaxBytes: postingCopyMaxBytes,
        ffmpegPath,
        ffprobePath,
      });
      const postingFilename = buildPostingCopyFilename(node.name);
      const postingCaption = `tm1;f=${postingFilename.slice(0, 180)};p=1/1;posting=1`;
      const postingMsgId = await uploadVideo(postingOutPath, postingFilename, postingCaption, peer, {
        duration: postingInfo.durationSec ?? probe.durationSec,
        width: postingInfo.width ?? probe.width,
        height: postingInfo.height ?? probe.height,
      });
      const postingNodeRes = await createFileNode({
        parentId: "__processed__",
        name: `${uid()}_${postingFilename}`,
        size: postingInfo.size,
        mime: "video/mp4",
        ownerId: job.user_id,
        parts: [{ msg_id: postingMsgId, size: postingInfo.size, channel_id: ownerChannelId }],
        skipBlobHashIndex: true,
        hidden: true,
        sourceFileId: node.id,
      });
      const postingShareId = canCreateShare
        ? await createShare(postingNodeRes.node.id, {
            createdByKeyId: job.api_key_id || null,
            expiresAt: await derivedShareExpiry(node.id),
          })
        : null;
      postingCopyMeta = {
        file_id: postingNodeRes.node.id,
        share_id: postingShareId,
        filename: postingFilename,
        size: postingInfo.size,
        width: postingInfo.width,
        height: postingInfo.height,
      };
      await VideoJob.updateOne(
        { id: job.id },
        { $set: { posting_copy: postingCopyMeta, updated_at: now() } }
      );
      await fsp.rm(postingOutPath, { force: true }).catch(() => {});
    }

    // 4. Split into playable faststart MP4 parts under PART_MAX_BYTES (with M10 transcode fallback & M12 fast path)
    const partsDir = path.join(jobDir, "parts");
    const splitParts = await splitMp4Parts({
      sourcePath,
      outDir: partsDir,
      durationSec: probe.durationSec,
      sourceSize: job.source_size,
      bitrate: probe.bitrate,
      videoCodec: probe.videoCodec,
      audioCodec: probe.audioCodec,
      formatName: probe.formatName,
      partMaxBytes,
      ffmpegPath,
      ffprobePath,
    });

    // Free source file disk space before uploading parts if needed
    await fsp.rm(sourcePath, { force: true }).catch(() => {});

    await VideoJob.updateOne(
      { id: job.id },
      { $set: { status: "uploading", updated_at: now() } }
    );

    // 5. Upload each MP4 part incrementally (L2 checkpointing per part)
    const existingPartsMap = new Map((job.parts || []).map((p) => [p.idx, p]));
    const uploadedParts = [];
    for (let i = 0; i < splitParts.length; i++) {
      const prevUploaded = existingPartsMap.get(i);
      if (prevUploaded?.file_id) {
        uploadedParts.push(prevUploaded);
        await fsp.rm(splitParts[i].path, { force: true }).catch(() => {});
        continue;
      }

      const part = splitParts[i];
      const partFilename = buildPartFilename(node.name, i, splitParts.length);
      const caption = `tm1;f=${partFilename.slice(0, 180)};p=1/1;vpart=${i + 1}/${splitParts.length}`;
      const msgId = await uploadVideo(part.path, partFilename, caption, peer, {
        duration: part.durationSec ?? probe.durationSec,
        width: probe.width,
        height: probe.height,
      });
      const partNodeRes = await createFileNode({
        parentId: "__processed__",
        name: `${uid()}_${partFilename}`,
        size: part.size,
        mime: "video/mp4",
        ownerId: job.user_id,
        parts: [{ msg_id: msgId, size: part.size, channel_id: ownerChannelId }],
        skipBlobHashIndex: true,
        hidden: true,
        sourceFileId: node.id,
      });
      const shareId = canCreateShare
        ? await createShare(partNodeRes.node.id, {
            createdByKeyId: job.api_key_id || null,
            expiresAt: await derivedShareExpiry(node.id),
          })
        : null;
      uploadedParts.push({
        idx: i,
        file_id: partNodeRes.node.id,
        share_id: shareId,
        filename: partFilename,
        size: part.size,
        durationSec: part.durationSec,
      });
      await VideoJob.updateOne(
        { id: job.id },
        { $set: { parts: uploadedParts, updated_at: now() } }
      );
      await fsp.rm(part.path, { force: true }).catch(() => {});
    }
    await syncDerivedShares(node.id); // the original's link may have changed while we worked

    await VideoJob.updateOne(
      { id: job.id },
      {
        $set: {
          status: "done",
          probe,
          poster: posterMeta,
          parts: uploadedParts,
          posting_copy: postingCopyMeta,
          error: null,
          locked_by: null,
          lease_expires_at: null,
          updated_at: now(),
          completed_at: now(),
        },
      }
    );

    await deliverVideoWebhook(job, {
      event: "video.processed",
      jobId: job.id,
      fileId: job.file_id,
      status: "done",
      probe,
      poster: posterMeta,
      parts: uploadedParts,
      postingCopy: postingCopyMeta,
    });

    return {
      status: "done",
      probe,
      poster: posterMeta,
      parts: uploadedParts,
      postingCopy: postingCopyMeta,
    };
  } catch (err) {
    const canRetry = !err.nonRetryable && job.attempts <= (job.max_retries ?? 2);
    const nextStatus = canRetry ? "queued" : "failed";
    await VideoJob.updateOne(
      { id: job.id },
      {
        $set: {
          status: nextStatus,
          error: err.message || "Video processing failed",
          locked_by: null,
          lease_expires_at: null,
          updated_at: now(),
        },
      }
    ).catch(() => {});
    if (nextStatus === "failed") {
      await deliverVideoWebhook(job, {
        event: "video.processed",
        jobId: job.id,
        fileId: job.file_id,
        status: "failed",
        error: sanitizeJobError(err.message || "Video processing failed"),
      });
    }
    return { status: nextStatus, error: err.message };
  } finally {
    clearInterval(leaseTimer);
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runWorkerLoop() {
  setSelfLowPriority();
  await connectDB();
  await initTelegram({ enableIndexer: false }).catch((e) => {
    console.warn("[worker] Telegram init warning:", e.message);
  });

  const workerId = `worker-${os.hostname()}-${process.pid}`;
  let stopping = false;
  // Also when the server is gone, or a crash would leave a worker behind. A video that is not done by then is
  // taken up again by the next worker.
  const stop = () => {
    stopping = true;
    setTimeout(() => process.exit(0), 8000).unref();
  };
  for (const event of ["SIGINT", "SIGTERM", "disconnect"]) process.on(event, stop);

  console.log(`[worker] started ${workerId} (concurrency=${cfg.workerConcurrency})`);

  const runSlot = async (slotIdx) => {
    const slotId = `${workerId}-${slotIdx}`;
    while (!stopping) {
      try {
        if (!tg.client) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        const job = await claimNextVideoJob(slotId);
        if (!job) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        console.log(`[worker] processing job=${job.id} file=${job.file_id} attempt=${job.attempts}`);
        const res = await processSingleVideoJob(job, { workerId: slotId });
        console.log(`[worker] finished job=${job.id} -> ${res.status}${res.error ? ` (${res.error})` : ""}`);
      } catch (e) {
        console.error("[worker loop error]", e.message);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  };

  await Promise.all(
    Array.from({ length: cfg.workerConcurrency }, (_, i) => runSlot(i))
  );
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runWorkerLoop().then(() => process.exit(0), (e) => {
    console.error("[worker fatal]", e);
    process.exit(1);
  });
}
