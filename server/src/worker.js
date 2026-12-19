import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import bigInt from "big-integer";
import { cfg } from "./config.js";
import {
  connectDB, now, uid, Chunk, Node, User, VideoJob, createFileNode, createShare,
} from "./db.js";
import { claimNextVideoJob, renewVideoJobLease } from "./api-db.js";
import {
  checkBinaries, extractPoster, getDiskStats, probeVideo, splitMp4Parts,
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
  const ref = /^-?\d+$/.test(cid) ? bigInt(cid) : cid;
  return resolvePeer(ref);
}

async function downloadNodeToFile(node, outPath, peer) {
  let chunks = await Chunk.find({ file_id: node.id }).sort({ idx: 1 }).lean();
  if (chunks.length === 0 && node.blob_id) {
    chunks = await Chunk.find({ blob_id: node.blob_id }).sort({ idx: 1 }).lean();
  }
  if (node.size > 0 && chunks.length === 0) {
    throw Object.assign(new Error("Source file chunks not found"), { nonRetryable: true });
  }

  const ws = fs.createWriteStream(outPath);
  try {
    for (const c of chunks) {
      if (c.size <= 0) continue;
      await streamRange(
        c.msg_id,
        0,
        c.size - 1,
        async (buf) => {
          if (!ws.write(buf)) await once(ws, "drain");
          return true;
        },
        peer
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

/**
 * Process one claimed VideoJob. Dependency-injectable for tests.
 */
export async function processSingleVideoJob(job, deps = {}) {
  const tmpDir = deps.tmpDir || cfg.tmpDir;
  const ffmpegPath = deps.ffmpegPath || cfg.ffmpegPath;
  const ffprobePath = deps.ffprobePath || cfg.ffprobePath;
  const partMaxBytes = deps.partMaxBytes || cfg.partMaxBytes;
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
    const freeBytes = await getFreeDiskBytes(tmpDir);
    const requiredBytes = Math.ceil(job.source_size * 2.5);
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
      return { status: "failed", error: errMsg };
    }

    const node = await Node.findOne({ id: job.file_id }).lean();
    if (!node || node.deleted_at) {
      throw Object.assign(new Error("Source file node missing or deleted"), { nonRetryable: true });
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

    // 2. Poster frame
    const posterPath = path.join(jobDir, "poster.jpg");
    const posterInfo = await extractPoster(sourcePath, posterPath, probe.durationSec, {
      ffmpegPath,
    });

    // 3. Split into playable faststart MP4 parts under PART_MAX_BYTES
    const partsDir = path.join(jobDir, "parts");
    const splitParts = await splitMp4Parts({
      sourcePath,
      outDir: partsDir,
      durationSec: probe.durationSec,
      sourceSize: job.source_size,
      bitrate: probe.bitrate,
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

    // 4. Upload poster to Telegram
    const posterName = `${path.basename(node.name, path.extname(node.name)) || "video"}_poster.jpg`;
    const posterCaption = `tm1;f=${posterName.slice(0, 180)};p=1/1;poster=1`;
    const posterMsgId = await uploadDoc(posterPath, posterName, posterCaption, peer);
    const posterNodeRes = await createFileNode({
      parentId: "__processed__",
      name: `${uid()}_${posterName}`,
      size: posterInfo.size,
      mime: "image/jpeg",
      ownerId: job.user_id,
      parts: [{ msg_id: posterMsgId, size: posterInfo.size }],
      skipBlobHashIndex: true,
      hidden: true,
    });
    const posterShareId = await createShare(posterNodeRes.node.id, {
      createdByKeyId: job.api_key_id || null,
    });
    const posterMeta = {
      file_id: posterNodeRes.node.id,
      share_id: posterShareId,
      filename: "poster.jpg",
      size: posterInfo.size,
    };

    // 5. Upload each MP4 part as a streamable video
    const uploadedParts = [];
    for (let i = 0; i < splitParts.length; i++) {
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
        parts: [{ msg_id: msgId, size: part.size }],
        skipBlobHashIndex: true,
        hidden: true,
      });
      const shareId = await createShare(partNodeRes.node.id, {
        createdByKeyId: job.api_key_id || null,
      });
      uploadedParts.push({
        idx: i,
        file_id: partNodeRes.node.id,
        share_id: shareId,
        filename: partFilename,
        size: part.size,
        durationSec: part.durationSec,
      });
      await fsp.rm(part.path, { force: true }).catch(() => {});
    }

    await VideoJob.updateOne(
      { id: job.id },
      {
        $set: {
          status: "done",
          probe,
          poster: posterMeta,
          parts: uploadedParts,
          error: null,
          locked_by: null,
          lease_expires_at: null,
          updated_at: now(),
          completed_at: now(),
        },
      }
    );

    return { status: "done", probe, poster: posterMeta, parts: uploadedParts };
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
    return { status: nextStatus, error: err.message };
  } finally {
    clearInterval(leaseTimer);
    await fsp.rm(jobDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runWorkerLoop() {
  setSelfLowPriority();
  await connectDB();
  await initTelegram().catch((e) => {
    console.warn("[worker] Telegram init warning:", e.message);
  });

  const workerId = `worker-${os.hostname()}-${process.pid}`;
  let stopping = false;
  process.on("SIGINT", () => { stopping = true; });
  process.on("SIGTERM", () => { stopping = true; });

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
  runWorkerLoop().catch((e) => {
    console.error("[worker fatal]", e);
    process.exit(1);
  });
}
