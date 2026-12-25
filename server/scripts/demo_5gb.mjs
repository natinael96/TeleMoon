import assert from "node:assert";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import express from "express";
import telegram from "teleproto";
import bigInt from "big-integer";

const execFileAsync = promisify(execFile);
const { Api } = telegram;

const demoRoot = path.join(
  process.env.TEMP || process.env.TMPDIR || "C:/Temp",
  `telemoon_5gb_demo_${Date.now()}`
);
const tgStoreDir = path.join(demoRoot, "tg_channel_blobs");
fs.mkdirSync(demoRoot, { recursive: true });
fs.mkdirSync(tgStoreDir, { recursive: true });

process.env.TMP_DIR = path.join(demoRoot, "tmp");
process.env.DATA_DIR = path.join(demoRoot, "data");
process.env.UPLOAD_PART_BYTES = String(16 * 1024 * 1024); // 16 MB
process.env.CHUNK_MB = "1536"; // 1.5 GiB storage chunks
process.env.PART_MAX_BYTES = String(1900 * 1024 * 1024); // ~1.9 GB
process.env.MAX_UPLOAD_BYTES = String(20 * 1024 * 1024 * 1024); // 20 GB
process.env.VIDEO_PROCESS_MAX_BYTES = String(20 * 1024 * 1024 * 1024);
process.env.CORS_ALLOWED_ORIGINS = "http://localhost:5173";

const { cfg } = await import("../src/config.js");
const { connectDB, User, VideoJob } = await import("../src/db.js");
const { sha256Hex } = await import("../src/api-db.js");
const { api } = await import("../src/routes.js");
const { processSingleVideoJob } = await import("../src/worker.js");
const { tg } = await import("../src/telegram.js");

await connectDB();

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use("/api", api);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const baseUrl = `http://localhost:${server.address().port}/api`;

// Disk-backed mock Telegram channel (so 5 GB+ chunks never sit in RAM)
let nextMsgId = 70000;
const msgFiles = new Map(); // msgId -> { filePath, size }

const fakeEntity = new Api.Channel({
  id: bigInt("9911223344"),
  title: "5GB Demo Channel",
  accessHash: bigInt("7788990011"),
  date: 1700000000,
  megagroup: false,
  photo: new Api.ChatPhotoEmpty(),
});

tg.mode = "bot";
tg.ready = true;
tg.channel = fakeEntity;
tg.error = null;
tg.client = {
  getEntity: async () => fakeEntity,
  getInputEntity: async () =>
    new Api.InputPeerChannel({ channelId: fakeEntity.id, accessHash: fakeEntity.accessHash }),
  invoke: async () => ({}),
  sendFile: async (_target, opts) => {
    const id = nextMsgId++;
    const dest = path.join(tgStoreDir, `msg_${id}.bin`);
    await fsp.copyFile(opts.file, dest);
    const st = await fsp.stat(dest);
    msgFiles.set(id, { filePath: dest, size: st.size });
    return { id };
  },
  getMessages: async (_target, { ids }) =>
    ids.map((id) => {
      const m = msgFiles.get(id);
      return m ? { id, media: { mockId: id, size: m.size } } : null;
    }),
  deleteMessages: async (_target, ids) => {
    for (const id of ids) {
      const m = msgFiles.get(id);
      if (m) await fsp.rm(m.filePath, { force: true }).catch(() => {});
      msgFiles.delete(id);
    }
  },
  iterDownload: async function* (file, { offset, requestSize }) {
    const m = msgFiles.get(file.mockId);
    if (!m) return;
    const start = Number(offset.toString());
    const step = requestSize || 512 * 1024;
    const fh = await fsp.open(m.filePath, "r");
    let exitCode = 0;
try {
      const buf = Buffer.allocUnsafe(step);
      let pos = start;
      while (pos < m.size) {
        const toRead = Math.min(step, m.size - pos);
        const { bytesRead } = await fh.read(buf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        yield buf.subarray(0, bytesRead);
      }
    } finally {
      await fh.close();
    }
  },
};

async function hashFileStream(filePath) {
  const hasher = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    rs.on("data", (d) => hasher.update(d));
    rs.on("error", reject);
    rs.on("end", resolve);
  });
  return hasher.digest("hex");
}

async function generateFiveGbVideo(outPath) {
  // Create a high-bitrate 4-second seed (~25-40 MB) using random noise + ultrafast lossless x264,
  // then stream-copy loop it into a >5.0 GiB valid playable MP4 in seconds.
  const seedPath = path.join(demoRoot, "seed.mp4");
  console.log("1. Generating high-bitrate 720p seed clip with ffmpeg...");
  await execFileAsync(
    cfg.ffmpegPath,
    [
      "-nostdin", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=4,noise=alls=60:allf=t",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-g", "30",
      "-c:a", "aac", "-b:a", "192k",
      seedPath,
    ],
    { timeout: 120_000 }
  );
  const seedStat = await fsp.stat(seedPath);
  const targetMinBytes = 5_400_000_000; // > 5.0 GiB (5,368,709,120 bytes)
  const loops = Math.ceil(targetMinBytes / seedStat.size);
  console.log(`   Seed size: ${(seedStat.size / (1024 * 1024)).toFixed(2)} MB -> concatenating ${loops}x via -c copy...`);

  const listPath = path.join(demoRoot, "concat.txt");
  const escapedSeed = seedPath.replace(/\\/g, "/").replace(/'/g, "'\\''");
  const listContent = Array.from({ length: loops }, () => `file '${escapedSeed}'`).join("\n");
  await fsp.writeFile(listPath, listContent, "utf8");

  await execFileAsync(
    cfg.ffmpegPath,
    [
      "-nostdin", "-y",
      "-f", "concat", "-safe", "0", "-i", listPath,
      "-c", "copy",
      outPath,
    ],
    { timeout: 300_000 }
  );
  await fsp.rm(seedPath, { force: true });
  await fsp.rm(listPath, { force: true });
  const finalStat = await fsp.stat(outPath);
  assert.ok(finalStat.size > 5 * 1024 * 1024 * 1024, `Expected >5 GiB, got ${finalStat.size}`);
  return finalStat.size;
}

let exitCode = 0;
try {
  const videoPath = path.join(demoRoot, "demo_5gb.mp4");
  const videoSize = await generateFiveGbVideo(videoPath);
  console.log(`2. Generated playable 5GB+ video: ${(videoSize / (1024 ** 3)).toFixed(3)} GiB (${videoSize} bytes)`);

  const expectedSha256 = await hashFileStream(videoPath);
  console.log(`   Source SHA-256: ${expectedSha256}`);

  const handle = `demo5g_${Date.now()}`;
  const signupRes = await fetch(`${baseUrl}/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handle, password: "password123!" }),
  }).then((r) => r.json());
  await User.updateOne({ id: signupRes.user.id }, { $set: { channel_id: "-10099112344", is_admin: true } });

  const keyRes = await fetch(`${baseUrl}/api-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${signupRes.token}` },
    body: JSON.stringify({ name: "5GB Demo Key", rootFolderPath: "Demo5GB" }),
  }).then((r) => r.json());
  const apiKey = keyRes.rawKey;

  // Start upload session
  const sessRes = await fetch(`${baseUrl}/v1/upload-sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      name: "demo_5gb.mp4",
      size: videoSize,
      mime: "video/mp4",
      folderPath: "BigVideos",
    }),
  }).then((r) => r.json());
  const { sessionId, ticket, partSize, totalParts } = sessRes;
  console.log(`3. Upload session ${sessionId}: ${totalParts} parts of ${(partSize / (1024 * 1024))} MB`);

  const fh = await fsp.open(videoPath, "r");
  const uploadPart = async (idx) => {
    const start = idx * partSize;
    const len = Math.min(partSize, videoSize - start);
    const buf = Buffer.allocUnsafe(len);
    let readTotal = 0;
    while (readTotal < len) {
      const { bytesRead } = await fh.read(buf, readTotal, len - readTotal, start + readTotal);
      if (bytesRead <= 0) break;
      readTotal += bytesRead;
    }
    const partHash = sha256Hex(buf);
    const res = await fetch(`${baseUrl}/v1/upload-sessions/${sessionId}/parts/${idx}`, {
      method: "PUT",
      headers: { "X-Upload-Ticket": ticket, "X-Part-SHA256": partHash },
      body: buf,
    });
    assert.equal(res.status, 200, `Part ${idx} failed: ${res.status}`);
  };

  // Phase A: upload first 60 parts, then simulate interrupt/reload
  const interruptAfter = Math.min(60, Math.floor(totalParts / 2));
  for (let i = 0; i < interruptAfter; i++) {
    await uploadPart(i);
  }
  console.log(`   Simulated connection drop after ${interruptAfter} parts.`);

  // Query GET /api/v1/upload-sessions/:id to resume
  const resumeState = await fetch(`${baseUrl}/v1/upload-sessions/${sessionId}`, {
    headers: { "X-Upload-Ticket": ticket },
  }).then((r) => r.json());
  const doneSet = new Set(resumeState.receivedParts.map((p) => p.idx));
  assert.equal(doneSet.size, interruptAfter);
  console.log(`   Resumed session: server confirmed ${doneSet.size}/${totalParts} parts already stored.`);

  // Phase B: upload remaining parts with concurrency = 4
  const remainingIndices = [];
  for (let i = 0; i < totalParts; i++) {
    if (!doneSet.has(i)) remainingIndices.push(i);
  }
  let cursor = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (cursor < remainingIndices.length) {
        const idx = remainingIndices[cursor++];
        await uploadPart(idx);
      }
    })
  );
  await fh.close();
  console.log(`   All ${totalParts} parts uploaded.`);

  // Complete asynchronously and poll
  const compRes = await fetch(`${baseUrl}/v1/upload-sessions/${sessionId}/complete`, {
    method: "POST",
    headers: { "X-Upload-Ticket": ticket, Prefer: "respond-async" },
  });
  assert.equal(compRes.status, 202);

  let completedData = null;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    const st = await fetch(`${baseUrl}/v1/upload-sessions/${sessionId}`, {
      headers: { "X-Upload-Ticket": ticket },
    }).then((r) => r.json());
    if (st.status === "completed") {
      completedData = st;
      break;
    }
    if (st.status === "failed") {
      throw new Error(`Session finalize failed: ${st.error}`);
    }
  }

  assert.equal(completedData.file.sha256, expectedSha256, "Server SHA-256 matches 5GB source!");
  console.log(`4. Upload finalized! Server SHA-256 verified match. Share URL: ${completedData.share.url}`);

  // Range request near the end of the 5 GB+ original
  const rangeStart = videoSize - 8192;
  const rangeEnd = videoSize - 1;
  const rangeHttp = await fetch(completedData.share.url, {
    headers: { Range: `bytes=${rangeStart}-${rangeEnd}` },
  });
  assert.equal(rangeHttp.status, 206);
  const rangeBytes = Buffer.from(await rangeHttp.arrayBuffer());
  const origFh = await fsp.open(videoPath, "r");
  const expectedTail = Buffer.alloc(8192);
  await origFh.read(expectedTail, 0, 8192, rangeStart);
  await origFh.close();
  assert.deepEqual(rangeBytes, expectedTail, "5GB tail Range bytes match original!");
  console.log(`5. 5GB tail Range request (bytes=${rangeStart}-${rangeEnd}) verified exact match!`);

  // Remove original demo_5gb.mp4 before running worker so 2.5x free disk check reflects clean workspace
  await fsp.rm(videoPath, { force: true });

  // Run ffmpeg worker on the queued VideoJob
  const job = await VideoJob.findOne({ file_id: completedData.file.id }).lean();
  assert.equal(job.status, "queued");
  console.log(`6. Running ffmpeg worker on job ${job.id} (PART_MAX_BYTES=${cfg.partMaxBytes})...`);
  const jobRes = await processSingleVideoJob({ ...job, attempts: 1 });
  assert.equal(jobRes.status, "done", `Video job failed: ${jobRes.error}`);
  console.log(`   Worker finished: ${jobRes.parts.length} playable MP4 parts + poster.`);

  for (const p of jobRes.parts) {
    assert.ok(p.size <= cfg.partMaxBytes, `Part ${p.filename} (${p.size}) exceeded PART_MAX_BYTES`);
    const url = `${baseUrl}/share/${p.share_id}/content/${p.filename}`;
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), "video/mp4");
    console.log(`   - ${p.filename}: ${(p.size / (1024 ** 3)).toFixed(3)} GiB, ${p.durationSec}s, HEAD 200 OK`);
  }

  console.log("\n=== 5 GB END-TO-END DEMO PASSED ===");
} catch (err) {
  console.error("5 GB Demo failed:", err);
  exitCode = 1;
} finally {
  await fsp.rm(demoRoot, { recursive: true, force: true }).catch(() => {});
  server.close();
  process.exit(exitCode);
}
