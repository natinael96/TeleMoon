import { cfg } from "./config.js";
import { VideoJob, getDerivedFileIds } from "./db.js";
import { enqueueVideoJob, isVideoFile } from "./api-db.js";
import { checkBinaries } from "./ffmpeg.js";
import { purgeFileNodesPermanent } from "./jobs.js";

export function sanitizeVideoError(errMsg) {
  if (!errMsg) return null;
  return String(errMsg)
    .replace(/[A-Za-z]:\\[^\s"']+|\/(?:tmp|var|app|home|usr|root|opt)\/[^\s"']+/g, "[path]")
    .replace(/\r?\n[\s\S]*/g, "")
    .slice(0, 280);
}

/** Queue playable-MP4 processing for a stored video. Returns the job, or null for non-videos. */
export async function maybeCreateVideoJob(node, apiKeyId, options = {}) {
  if (!isVideoFile(node.name, node.mime)) return null;
  const common = {
    fileId: node.id,
    userId: node.owner_id,
    apiKeyId,
    sourceSize: node.size,
    sourceSha256: options.sourceSha256 || node.hash || null,
    callbackUrl: options.callbackUrl || null,
    generatePostingCopy:
      typeof options.generatePostingCopy === "boolean" ? options.generatePostingCopy : null,
  };
  if (node.size > cfg.videoProcessMaxBytes) {
    return enqueueVideoJob({
      ...common,
      status: "too_large",
      error: "Too large to process on this host",
    });
  }
  const bins = await checkBinaries();
  if (!bins.ffmpeg.available || !bins.ffprobe.available) {
    return enqueueVideoJob({
      ...common,
      status: "unavailable",
      error: "Video processing unavailable (ffmpeg/ffprobe missing)",
    });
  }
  return enqueueVideoJob({ ...common, status: "queued" });
}

/** Drop a file's job and its segments/poster, e.g. because its content was replaced or is being re-split. */
export async function resetVideoJob(fileId) {
  const derived = await getDerivedFileIds([fileId]);
  await VideoJob.deleteOne({ file_id: fileId });
  if (derived.length > 0) await purgeFileNodesPermanent(derived);
}
