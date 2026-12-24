import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { cfg } from "./config.js";

const execFileAsync = promisify(execFile);

function setLowPriority(pid) {
  if (!pid) return;
  try {
    const low = os.constants?.priority?.PRIORITY_BELOW_NORMAL ?? 10;
    os.setPriority(pid, low);
  } catch (_) {}
}

/** Run a binary with an explicit argument array (never a shell string) and low CPU priority. */
export function runChild(bin, args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    setLowPriority(child.pid);

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            child.kill("SIGKILL");
          } catch (_) {}
        }, timeoutMs)
      : null;

    child.stdout.on("data", (d) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 2 * 1024 * 1024) stderr += d.toString("utf8");
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        return reject(new Error(`${path.basename(bin)} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
      if (code !== 0) {
        const msg = stderr.trim().split(/\r?\n/).slice(-5).join(" ") || `exit code ${code ?? signal}`;
        return reject(Object.assign(new Error(`${path.basename(bin)} failed: ${msg}`), { code, stderr }));
      }
      resolve({ stdout, stderr });
    });
  });
}

async function probeBinaryVersion(binPath) {
  try {
    const { stdout } = await execFileAsync(binPath, ["-version"], {
      timeout: 5000,
      windowsHide: true,
    });
    const firstLine = (stdout || "").split(/\r?\n/)[0]?.trim() || "available";
    return { available: true, version: firstLine };
  } catch (_) {
    return { available: false, version: "missing" };
  }
}

export async function checkBinaries({
  ffmpegPath = cfg.ffmpegPath,
  ffprobePath = cfg.ffprobePath,
} = {}) {
  const [ffmpeg, ffprobe] = await Promise.all([
    probeBinaryVersion(ffmpegPath),
    probeBinaryVersion(ffprobePath),
  ]);
  return { ffmpeg, ffprobe };
}

export async function getDiskStats(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true });
  const s = await fsp.statfs(dirPath);
  const bsize = Number(s.bsize || 4096);
  const freeBytes = Number(s.bavail) * bsize;
  const totalBytes = Number(s.blocks) * bsize;
  return { freeBytes, totalBytes };
}

function parseFps(rateStr) {
  if (!rateStr || typeof rateStr !== "string") return null;
  const [numStr, denStr] = rateStr.split("/");
  const n = Number(numStr);
  const d = Number(denStr || 1);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return null;
  return Math.round((n / d) * 100) / 100;
}

const NON_VIDEO_FORMATS = /^(image2|image2pipe|png_pipe|jpeg_pipe|mjpeg|webp_pipe|svg_pipe|tty)$/i;

export async function probeVideo(sourcePath, { ffprobePath = cfg.ffprobePath } = {}) {
  let stdout;
  try {
    ({ stdout } = await runChild(
      ffprobePath,
      [
        "-protocol_whitelist",
        "file,pipe",
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        sourcePath,
      ],
      { timeoutMs: 60_000 }
    ));
  } catch (err) {
    throw Object.assign(new Error(`Unable to read video file: ${err.message}`), {
      nonRetryable: true,
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw Object.assign(new Error("ffprobe returned invalid JSON"), { nonRetryable: true });
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const format = parsed.format || {};
  const formatName = String(format.format_name || "");
  const videoStream = streams.find((s) => s.codec_type === "video");
  const audioStream = streams.find((s) => s.codec_type === "audio");

  if (!videoStream || NON_VIDEO_FORMATS.test(formatName.split(",")[0])) {
    throw Object.assign(new Error("File is not a valid video stream"), { nonRetryable: true });
  }

  const durationSec = Number(format.duration || videoStream.duration || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    const nbFrames = Number(videoStream.nb_frames || 0);
    if (!Number.isFinite(nbFrames) || nbFrames <= 1) {
      throw Object.assign(new Error("Video has no playable duration"), { nonRetryable: true });
    }
  }

  let width = Number(videoStream.width || 0);
  let height = Number(videoStream.height || 0);
  if (width <= 0 || height <= 0) {
    throw Object.assign(new Error("Video stream has invalid dimensions"), { nonRetryable: true });
  }

  // L11: Account for container rotation metadata (Display Matrix / tags.rotate)
  let rotation = Number(videoStream.tags?.rotate || 0);
  if (!rotation && Array.isArray(videoStream.side_data_list)) {
    const dm = videoStream.side_data_list.find((d) => Number.isFinite(Number(d?.rotation)));
    if (dm) rotation = Number(dm.rotation);
  }
  const absRot = Math.abs(Math.round(rotation)) % 360;
  if (absRot === 90 || absRot === 270) {
    [width, height] = [height, width];
  }

  const bitrate = Number(format.bit_rate || videoStream.bit_rate || 0);
  const fps = parseFps(videoStream.avg_frame_rate) || parseFps(videoStream.r_frame_rate);

  return {
    durationSec: Math.round(durationSec * 100) / 100,
    width,
    height,
    rotation: absRot,
    bitrate: Number.isFinite(bitrate) ? bitrate : 0,
    fps,
    videoCodec: videoStream.codec_name || null,
    audioCodec: audioStream?.codec_name || null,
    formatName: formatName || null,
  };
}

export async function extractPoster(
  sourcePath,
  posterPath,
  durationSec,
  { ffmpegPath = cfg.ffmpegPath } = {}
) {
  const seekSec = durationSec > 2 ? Math.min(1, durationSec * 0.1).toFixed(2) : "0";
  await runChild(
    ffmpegPath,
    [
      "-nostdin",
      "-protocol_whitelist",
      "file,pipe",
      "-y",
      "-ss",
      String(seekSec),
      "-i",
      sourcePath,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      posterPath,
    ],
    { timeoutMs: 60_000 }
  );
  const stat = await fsp.stat(posterPath);
  return { path: posterPath, size: stat.size };
}

async function runSegment(inputPath, outPattern, segmentTime, timeoutMs, ffmpegPath, { videoCodec = null } = {}) {
  const codecTag =
    videoCodec === "hevc" || videoCodec === "h265" ? ["-tag:v", "hvc1"] : [];
  const baseArgs = [
    "-nostdin",
    "-protocol_whitelist",
    "file,pipe",
    "-y",
    "-i",
    inputPath,
    "-c",
    "copy",
    ...codecTag,
  ];
  const tailArgs = [
    "-f",
    "segment",
    "-segment_time",
    String(segmentTime),
    "-reset_timestamps",
    "1",
    "-segment_format",
    "mp4",
    "-segment_format_options",
    "movflags=+faststart",
    outPattern,
  ];

  try {
    await runChild(ffmpegPath, [...baseArgs, "-map", "0", ...tailArgs], { timeoutMs });
  } catch (firstErr) {
    // Some containers (e.g., MOV timecode tracks or MKV PGS subtitles) cannot be muxed into MP4 with -map 0.
    await runChild(ffmpegPath, [...baseArgs, "-map", "0:v", "-map", "0:a?", ...tailArgs], {
      timeoutMs,
    }).catch(() => {
      throw firstErr;
    });
  }
}

async function runTranscodeSegment(inputPath, outPattern, segmentTime, timeoutMs, ffmpegPath) {
  const args = [
    "-nostdin",
    "-protocol_whitelist",
    "file,pipe",
    "-y",
    "-i",
    inputPath,
    "-map",
    "0:v:0",
    "-map",
    "0:a?",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "48",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-f",
    "segment",
    "-segment_time",
    String(segmentTime),
    "-reset_timestamps",
    "1",
    "-segment_format",
    "mp4",
    "-segment_format_options",
    "movflags=+faststart",
    outPattern,
  ];
  await runChild(ffmpegPath, args, { timeoutMs });
}

async function remuxSingleFaststart(inputPath, outPath, timeoutMs, ffmpegPath, { videoCodec = null } = {}) {
  const codecTag =
    videoCodec === "hevc" || videoCodec === "h265" ? ["-tag:v", "hvc1"] : [];
  await runChild(
    ffmpegPath,
    [
      "-nostdin",
      "-protocol_whitelist",
      "file,pipe",
      "-y",
      "-i",
      inputPath,
      "-map",
      "0:v:0",
      "-map",
      "0:a?",
      "-c",
      "copy",
      ...codecTag,
      "-movflags",
      "+faststart",
      outPath,
    ],
    { timeoutMs }
  );
}

async function ensureUnderPartMax(
  partPath,
  segTime,
  workDir,
  partMaxBytes,
  timeoutMs,
  ffmpegPath,
  depth = 0
) {
  const st = await fsp.stat(partPath);
  if (st.size <= partMaxBytes) {
    return [{ path: partPath, size: st.size }];
  }
  if (segTime <= 2 || depth >= 5) {
    throw Object.assign(
      new Error(
        `Video segment exceeds PART_MAX_BYTES (${st.size} > ${partMaxBytes}) even at ${segTime}s keyframe split`
      ),
      { nonRetryable: true }
    );
  }

  const nextSegTime = Math.max(2, Math.floor(segTime / 2));
  const subDir = path.join(workDir, `resplit_${depth}_${path.basename(partPath, ".mp4")}`);
  await fsp.mkdir(subDir, { recursive: true });
  await runSegment(
    partPath,
    path.join(subDir, "sub_%03d.mp4"),
    nextSegTime,
    timeoutMs,
    ffmpegPath
  );
  await fsp.rm(partPath, { force: true });

  const entries = (await fsp.readdir(subDir))
    .filter((f) => f.endsWith(".mp4"))
    .sort();
  if (entries.length <= 1 && entries[0]) {
    const singleStat = await fsp.stat(path.join(subDir, entries[0]));
    if (singleStat.size >= st.size && nextSegTime <= 2) {
      throw Object.assign(
        new Error(
          `Video segment exceeds PART_MAX_BYTES (${singleStat.size} > ${partMaxBytes}) due to keyframe spacing`
        ),
        { nonRetryable: true }
      );
    }
  }

  const results = [];
  for (const name of entries) {
    const childParts = await ensureUnderPartMax(
      path.join(subDir, name),
      nextSegTime,
      subDir,
      partMaxBytes,
      timeoutMs,
      ffmpegPath,
      depth + 1
    );
    results.push(...childParts);
  }
  return results;
}

export async function splitMp4Parts({
  sourcePath,
  outDir,
  durationSec,
  sourceSize,
  bitrate,
  videoCodec = null,
  audioCodec = null,
  formatName = null,
  partMaxBytes = cfg.partMaxBytes,
  ffmpegPath = cfg.ffmpegPath,
  ffprobePath = cfg.ffprobePath,
}) {
  await fsp.mkdir(outDir, { recursive: true });

  const timeoutMs = Math.max(10 * 60_000, Math.ceil(Math.max(durationSec, 60) * 3) * 1000);

  // M12: Skip splitting small already-compatible MP4/MOV files via fast remux
  if (
    sourceSize <= Math.floor(partMaxBytes * 0.9) &&
    /mp4|mov/i.test(formatName || "") &&
    ["h264", "hevc", "h265"].includes(videoCodec) &&
    (!audioCodec || audioCodec === "aac")
  ) {
    const fastOut = path.join(outDir, "segment_001.mp4");
    try {
      await remuxSingleFaststart(sourcePath, fastOut, timeoutMs, ffmpegPath, { videoCodec });
      const st = await fsp.stat(fastOut);
      if (st.size > 0 && st.size <= partMaxBytes) {
        const partProbe = await probeVideo(fastOut, { ffprobePath }).catch(() => null);
        return [
          {
            idx: 0,
            path: fastOut,
            filename: "segment_001.mp4",
            size: st.size,
            durationSec: partProbe?.durationSec ?? durationSec ?? null,
          },
        ];
      }
      await fsp.rm(fastOut, { force: true }).catch(() => {});
    } catch (_) {
      await fsp.rm(fastOut, { force: true }).catch(() => {});
    }
  }

  const targetBytes = Math.floor(partMaxBytes * 0.8);
  const bytesPerSec = Math.max(
    bitrate > 0 ? bitrate / 8 : 0,
    sourceSize / Math.max(durationSec, 1)
  );
  let segmentTime;
  if (sourceSize <= targetBytes) {
    segmentTime = Math.max(10, Math.ceil(durationSec) + 5);
  } else {
    segmentTime = Math.max(10, Math.floor(targetBytes / Math.max(bytesPerSec, 1)));
  }

  const collectAndVerifyParts = async (segPattern) => {
    const files = (await fsp.readdir(outDir))
      .filter((f) => f.endsWith(".mp4") && f.startsWith(segPattern))
      .sort()
      .map((f) => path.join(outDir, f));
    if (files.length === 0) throw new Error("ffmpeg produced zero MP4 parts");
    const checked = [];
    for (const p of files) {
      const expanded = await ensureUnderPartMax(p, segmentTime, outDir, partMaxBytes, timeoutMs, ffmpegPath);
      checked.push(...expanded);
    }
    return checked;
  };

  let checkedParts;
  try {
    await runSegment(sourcePath, path.join(outDir, "part_%03d.mp4"), segmentTime, timeoutMs, ffmpegPath, {
      videoCodec,
    });
    checkedParts = await collectAndVerifyParts("part_");
  } catch (copyErr) {
    // M10: Fallback to H.264/AAC transcode if stream copy or keyframe-only split fails
    const leftover = await fsp.readdir(outDir).catch(() => []);
    await Promise.all(leftover.map((f) => fsp.rm(path.join(outDir, f), { recursive: true, force: true }).catch(() => {})));
    await runTranscodeSegment(
      sourcePath,
      path.join(outDir, "xc_%03d.mp4"),
      segmentTime,
      Math.max(timeoutMs, 20 * 60_000),
      ffmpegPath
    );
    checkedParts = await collectAndVerifyParts("xc_");
  }

  const finalParts = [];
  for (let i = 0; i < checkedParts.length; i++) {
    const part = checkedParts[i];
    // Use "segment_" prefix (never "part_" or "sub_") so renaming never overwrites another segment
    const finalName = `segment_${String(i + 1).padStart(3, "0")}.mp4`;
    const finalPath = path.join(outDir, finalName);
    if (part.path !== finalPath) {
      await fsp.rename(part.path, finalPath);
    }
    const partProbe = await probeVideo(finalPath, { ffprobePath }).catch(() => null);
    finalParts.push({
      idx: i,
      path: finalPath,
      filename: finalName,
      size: part.size,
      durationSec: partProbe?.durationSec ?? null,
    });
  }

  return finalParts;
}

/** Generate a <=300MB (1080p max) H.264/AAC MP4 posting copy for SMM platforms. */
export async function createPostingCopy(
  sourcePath,
  outPath,
  probe,
  {
    targetMaxBytes = cfg.postingCopyMaxBytes,
    ffmpegPath = cfg.ffmpegPath,
    ffprobePath = cfg.ffprobePath,
  } = {}
) {
  const dur = Math.max(1, Number(probe?.durationSec) || 1);
  const audioKbps = 128;
  const totalBudgetKbps = Math.floor((targetMaxBytes * 8 * 0.88) / dur / 1000);
  const videoKbps = Math.max(250, Math.min(totalBudgetKbps - audioKbps, 6000));
  const timeoutMs = Math.max(10 * 60_000, Math.ceil(dur * 4) * 1000);

  await runChild(
    ffmpegPath,
    [
      "-nostdin",
      "-protocol_whitelist",
      "file,pipe",
      "-y",
      "-i",
      sourcePath,
      "-map",
      "0:v:0",
      "-map",
      "0:a?",
      "-vf",
      // 1920x1080 at most, or 1080x1920 for vertical videos
      "scale='if(gt(iw,ih),min(1920,iw),min(1080,iw))':'if(gt(iw,ih),min(1080,ih),min(1920,ih))'" +
        ":force_original_aspect_ratio=decrease:force_divisible_by=2",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-b:v",
      `${videoKbps}k`,
      "-maxrate",
      `${Math.round(videoKbps * 1.25)}k`,
      "-bufsize",
      `${videoKbps * 2}k`,
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      `${audioKbps}k`,
      "-movflags",
      "+faststart",
      outPath,
    ],
    { timeoutMs }
  );

  const st = await fsp.stat(outPath);
  const outProbe = await probeVideo(outPath, { ffprobePath }).catch(() => null);
  return {
    path: outPath,
    size: st.size,
    durationSec: outProbe?.durationSec ?? probe?.durationSec ?? null,
    width: outProbe?.width ?? probe?.width ?? null,
    height: outProbe?.height ?? probe?.height ?? null,
  };
}
