import "./_setup.js";
import assert from "node:assert";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import express from "express";
import telegram from "teleproto";
import bigInt from "big-integer";
import { api } from "../src/routes.js";
import { cfg } from "../src/config.js";
import {
  connectDB, now, User, Node, Chunk, Share, VideoJob, ApiKeyBlob, Blob, createFileNode,
} from "../src/db.js";
import { claimNextVideoJob } from "../src/api-db.js";
import { resetRateLimitsForTests } from "../src/auth.js";
import { tg } from "../src/telegram.js";
import { createPostingCopy, probeVideo } from "../src/ffmpeg.js";
import { deliverVideoWebhook, needsPostingCopy, processSingleVideoJob } from "../src/worker.js";
import { teleMoon } from "../../docs/examples/telemoon-server.ts";

const execFileAsync = promisify(execFile);
const { Api } = telegram;

console.log("Running TeleMoon SMM API & Worker improvement tests (M8, M10-M13, L2, L11, L14, L15, Posting Copy)...");

await connectDB();
await Node.init(); // the unique indexes below must exist first, also in a brand-new database

const app = express();
app.use(express.json());
app.use("/api", api);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const baseUrl = `http://localhost:${server.address().port}/api`;

const testTmpDir = path.join(cfg.tmpDir, `smm_test_${Date.now()}`);
await fsp.mkdir(testTmpDir, { recursive: true });

async function req(method, urlPath, body = null, headers = {}) {
  const h = { ...headers };
  let payload;
  if (body !== null && !Buffer.isBuffer(body)) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  } else {
    payload = body ?? undefined;
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: h, body: payload });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, headers: res.headers, data, text };
}

try {
  const suf = Date.now();
  const chanId = "-100666777888";
  const ent = new Api.Channel({
    id: bigInt("666777888"),
    title: "SMM Chan",
    accessHash: bigInt("1"),
    date: 1700000000,
    megagroup: false,
    photo: new Api.ChatPhotoEmpty(),
  });

  let nextMsg = 2000;
  const msgFiles = new Map();
  const deletedIds = [];

  tg.ready = true;
  tg.channel = ent;
  tg.client = {
    getEntity: async () => ent,
    getInputEntity: async () =>
      new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash }),
    sendFile: async (_target, opts) => {
      const id = nextMsg++;
      const buf = await fsp.readFile(opts.file);
      msgFiles.set(id, buf);
      return { id };
    },
    getMessages: async (_peer, { ids }) =>
      ids.map((id) => {
        const b = msgFiles.get(id);
        return b ? { id, media: { size: b.length, id } } : null;
      }),
    iterDownload: async function* (file) {
      yield msgFiles.get(file.id);
    },
    deleteMessages: async (_peer, ids) => {
      deletedIds.push(...ids);
    },
  };

  // Setup admin user & API key scoped to /SMM
  const sRes = await req("POST", "/auth/signup", { handle: `smm_${suf}`, password: "password123!" });
  assert.equal(sRes.status, 201);
  const userId = sRes.data.user.id;
  await User.updateOne({ id: userId }, { $set: { is_admin: true, channel_id: chanId } });
  const tok = (await req("POST", "/auth/login", { handle: `smm_${suf}`, password: "password123!" })).data.token;
  const authHdr = { Authorization: `Bearer ${tok}` };

  const keyRes = await req(
    "POST",
    "/api-keys",
    { name: "SenaySMM", rootFolderPath: `SMM_${suf}` },
    authHdr
  );
  assert.equal(keyRes.status, 201);
  const rawKey = keyRes.data.rawKey;
  const apiHdr = { Authorization: `Bearer ${rawKey}` };

  // M8: telegram_post_key prevents duplicate indexed posts
  const postKey = `666777888:${suf}`;
  await createFileNode({
    parentId: "root",
    name: "post1.txt",
    size: 4,
    mime: "text/plain",
    ownerId: userId,
    parts: [{ msg_id: 901, size: 4, channel_id: chanId }],
    telegramPostKey: postKey,
  });
  await assert.rejects(
    async () => {
      await createFileNode({
        parentId: "root",
        name: "post1.txt",
        size: 4,
        mime: "text/plain",
        ownerId: userId,
        parts: [{ msg_id: 901, size: 4, channel_id: chanId }],
        telegramPostKey: postKey,
      });
    },
    (err) => err?.code === 11000,
    "M8: duplicate telegram_post_key rejected by unique index"
  );

  // SSRF check on callbackUrl
  const badCb = await req(
    "POST",
    "/v1/upload-sessions",
    { name: "clip.mp4", size: 100, callbackUrl: "http://127.0.0.1:9999/hook" },
    apiHdr
  );
  assert.equal(badCb.status, 400, "Private callbackUrl rejected");

  // Create rotated portrait sample MP4 (Display Matrix side_data rotation=90 on 320x180 frames)
  const rawHorizMp4 = path.join(testTmpDir, "horiz.mp4");
  const rotatedMp4 = path.join(testTmpDir, "portrait_rot.mp4");
  await execFileAsync(
    cfg.ffmpegPath,
    [
      "-nostdin", "-y",
      "-f", "lavfi", "-i", "testsrc2=duration=3:size=320x180:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
      "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac",
      rawHorizMp4,
    ],
    { timeout: 60_000 }
  );
  await execFileAsync(
    cfg.ffmpegPath,
    [
      "-nostdin", "-y",
      "-noautorotate", "-display_rotation:v:0", "90",
      "-i", rawHorizMp4,
      "-c", "copy",
      rotatedMp4,
    ],
    { timeout: 60_000 }
  );
  const rotatedBuf = await fsp.readFile(rotatedMp4);

  // Posting copies keep the full 1080 px of width of a vertical video (Reels, TikTok).
  for (const [from, to] of [["1080x1920", "1080x1920"], ["2160x3840", "1080x1920"], ["3840x2160", "1920x1080"], ["720x1280", "720x1280"]]) {
    const src = path.join(testTmpDir, `src_${from}.mp4`);
    const out = path.join(testTmpDir, `out_${from}.mp4`);
    await execFileAsync(cfg.ffmpegPath, ["-nostdin", "-y", "-f", "lavfi", "-i", `testsrc2=duration=1:size=${from}:rate=3`, "-c:v", "libx264", "-preset", "ultrafast", src], { timeout: 60_000 });
    const made = await createPostingCopy(src, out, await probeVideo(src));
    assert.equal(`${made.width}x${made.height}`, to, `posting copy of ${from}`);
  }
  const h264 = { width: 1080, height: 1920, videoCodec: "h264", audioCodec: "aac" };
  assert.equal(needsPostingCopy("a.MP4", 1000, h264), false);
  assert.equal(needsPostingCopy("a.mov", 1000, h264), false);
  assert.equal(needsPostingCopy("a.mkv", 1000, h264), true, "platforms do not take MKV");
  assert.equal(needsPostingCopy("a.mov", 1000, { ...h264, videoCodec: "hevc" }), true);
  assert.equal(needsPostingCopy("a.mp4", cfg.postingCopyMaxBytes + 1, h264), true);

  // Upload via /v1/upload requesting posting copy + 1 hour share expiry
  const up1 = await req("POST", "/v1/upload", rotatedBuf, {
    ...apiHdr,
    "X-File-Name": "reel.mp4",
    "X-Folder-Path": "Campaigns/May",
    "X-Share-Expires-In": "3600",
    "X-Generate-Posting-Copy": "1",
  });
  assert.equal(up1.status, 201);
  const file1Id = up1.data.file.id;
  const origShare1Id = up1.data.share.id;
  assert.ok(origShare1Id);

  // List folders & files via GET /v1/files
  const listRoot = await req("GET", "/v1/files", null, apiHdr);
  assert.equal(listRoot.status, 200);
  assert.ok(listRoot.data.folders.some((f) => f.name === "Campaigns"));

  const listSub = await req("GET", "/v1/files?folderPath=Campaigns/May", null, apiHdr);
  assert.equal(listSub.status, 200);
  assert.equal(listSub.data.files.length, 1);
  assert.equal(listSub.data.files[0].id, file1Id);

  // The posting link is known at once, says "not yet" while the copy is made, then gives the copy.
  const posting = up1.data.share.postingUrl;
  assert.match(posting, /\/api\/share\/[^/]+\/posting\/reel\.mp4$/);
  const early = await fetch(posting);
  assert.equal(early.status, 503);
  assert.ok(Number(early.headers.get("retry-after")) > 0);
  assert.equal((await fetch(up1.data.share.url)).status, 200, "the original opens straight away");

  // Process video job -> checks L11 rotation swap + Posting Copy generation + L2 poster/part saving
  const job1 = await claimNextVideoJob("test-worker");
  assert.equal(job1.file_id, file1Id);
  assert.equal(job1.attempts, 1);
  const res1 = await processSingleVideoJob(job1);
  assert.equal(res1.status, "done");
  assert.ok(res1.probe.height > res1.probe.width, `L11: Rotated 90deg swapped width/height (${res1.probe.width}x${res1.probe.height})`);
  assert.ok(res1.postingCopy?.share_id, "Posting Copy generated and shared");
  const ready = await fetch(posting);
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("content-type"), "video/mp4");
  assert.equal(Number(ready.headers.get("content-length")), res1.postingCopy.size);
  assert.equal((await ready.arrayBuffer()).byteLength, res1.postingCopy.size);
  assert.notEqual(res1.postingCopy.size, rotatedBuf.length, "it is the copy, not the original");

  // Webhooks are signed so that only the holder of the key can check them.
  let hook;
  const receiver = http.createServer(async (r, s) => {
    let body = "";
    for await (const c of r) body += c;
    hook = { body, signature: r.headers["x-telemoon-key-signature"] };
    s.end();
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  await deliverVideoWebhook(
    { ...job1, callback_url: `http://127.0.0.1:${receiver.address().port}/` },
    { event: "video.processed", fileId: file1Id },
    { request: fetch } // the real one refuses private addresses, such as this receiver's
  );
  receiver.close();
  const sdk = teleMoon({ url: baseUrl.replace("/api", ""), key: rawKey });
  const made = (await sdk.usage()).uploads.find((u) => u.fileId === file1Id);
  assert.deepEqual([made.status, made.processing], ["completed", "done"], "usage shows the video's state");
  assert.equal(sdk.isFromTeleMoon(hook.body, hook.signature), true);
  assert.equal(sdk.isFromTeleMoon(`${hook.body} `, hook.signature), false);
  assert.equal(sdk.isFromTeleMoon(hook.body, undefined), false);
  assert.ok(res1.parts.length >= 1);
  const orig1 = await Share.findOne({ id: origShare1Id }).lean();
  assert.ok(orig1.expires_at > now());
  for (const id of [res1.poster.share_id, res1.postingCopy.share_id, ...res1.parts.map((p) => p.share_id)]) {
    assert.equal((await Share.findOne({ id }).lean()).expires_at, orig1.expires_at, "derived link expires with the original");
  }

  const st1 = await req("GET", `/v1/files/${file1Id}`, null, apiHdr);
  assert.equal(st1.status, 200);
  assert.ok(st1.data.processing.postingCopy.url.includes("/api/share/"));
  assert.ok(st1.data.processing.poster.url.includes("/api/share/"));

  // M12: Second identical upload with API key reuse (or another video job on same file hash) reuses processed artifacts cleanly
  const up2 = await req("POST", "/v1/upload", rotatedBuf, {
    ...apiHdr,
    "X-File-Name": "reel_dup.mp4",
    "X-Generate-Posting-Copy": "1",
  });
  assert.equal(up2.status, 201);
  const job2 = await claimNextVideoJob("test-worker");
  assert.equal(job2.file_id, up2.data.file.id);
  const res2 = await processSingleVideoJob(job2);
  assert.equal(res2.status, "done");
  assert.equal(res2.dedup, true, "M12: Identical source reused processed video artifacts");

  // Senay SMM: POST /v1/files/:id/share (replace existing + expiring link)
  const replShare = await req(
    "POST",
    `/v1/files/${file1Id}/share`,
    { replaceExisting: true, expiresInSec: 120 },
    apiHdr
  );
  assert.equal(replShare.status, 201);
  assert.notEqual(replShare.data.share.id, origShare1Id);
  const derivedShares1 = [res1.poster.share_id, res1.postingCopy.share_id, ...res1.parts.map((p) => p.share_id)];
  const expiries = async () =>
    [...new Set((await Share.find({ id: { $in: derivedShares1 } }).lean()).map((s) => s.expires_at))];
  assert.deepEqual(await expiries(), [replShare.data.share.expiresAt], "derived links follow the new link's expiry");
  assert.ok(replShare.data.share.expiresAt > now());
  assert.equal((await req("GET", `/share/${origShare1Id}/content`)).status, 404, "Replaced share revoked");
  assert.equal((await req("HEAD", `/share/${replShare.data.share.id}/content`)).status, 200);

  // Force expiry on share and verify it rejects cleanly
  await Share.updateOne({ id: replShare.data.share.id }, { $set: { expires_at: now() - 1000 } });
  assert.equal((await req("GET", `/share/${replShare.data.share.id}/content`)).status, 404, "Expired share returns 404");

  // Senay SMM: Re-create share then cancel via DELETE /v1/shares/:id (API key) & check H3 cascade
  const newSh = await req("POST", `/v1/files/${file1Id}/share`, {}, apiHdr);
  assert.equal(newSh.status, 201);
  assert.deepEqual(await expiries(), [null], "a permanent link to the original makes derived links permanent");
  const delSh = await req("DELETE", `/v1/shares/${newSh.data.share.id}`, null, apiHdr);
  assert.equal(delSh.status, 200);
  assert.equal(
    (await req("GET", `/share/${res1.poster.share_id}/content`)).status,
    404,
    "H3: DELETE /v1/shares/:id cascaded to poster share"
  );
  assert.equal(
    (await req("GET", `/share/${res1.postingCopy.share_id}/content`)).status,
    404,
    "H3: DELETE /v1/shares/:id cascaded to posting copy share"
  );

  // L14 + Retry failed video job: mark job1 failed with a local path error, inspect sanitization, then retry via API
  await VideoJob.updateOne(
    { id: job1.id },
    { $set: { status: "failed", attempts: 3, error: "ffmpeg failed reading /tmp/secret/path/source.bin" } }
  );
  const errCheck = await req("GET", `/v1/files/${file1Id}`, null, apiHdr);
  assert.ok(!errCheck.data.processing.error.includes("/tmp/secret"), "L14: local path redacted in error");
  assert.ok(errCheck.data.processing.error.includes("[path]"));

  const retryRes = await req("POST", `/v1/files/${file1Id}/retry-processing`, {}, apiHdr);
  assert.equal(retryRes.status, 202);
  assert.equal(retryRes.data.processing.status, "queued");
  assert.equal((await VideoJob.findOne({ id: job1.id }).lean()).attempts, 0);

  // M13: Exhausted active lease (> max_retries) fails instead of reclaiming in claimNextVideoJob
  await VideoJob.updateOne(
    { id: job1.id },
    { $set: { status: "probing", attempts: 3, max_retries: 2, lease_expires_at: now() - 1000 } }
  );
  const claimedAfterMax = await claimNextVideoJob("test-worker");
  assert.equal(claimedAfterMax, null, "M13: Exhausted job not reclaimed");
  assert.equal((await VideoJob.findOne({ id: job1.id }).lean()).status, "failed");

  // Senay SMM: DELETE /v1/files/:id permanently purges file1 while copy file2 stays readable!
  const file2Before = await req("HEAD", `/share/${res2.parts[0].share_id}/content`);
  assert.equal(file2Before.status, 200);

  const delFile1 = await req("DELETE", `/v1/files/${file1Id}`, null, apiHdr);
  assert.equal(delFile1.status, 200);
  assert.equal(delFile1.data.ok, true);
  assert.equal((await Node.findOne({ id: file1Id }).lean()), null);
  assert.equal((await req("GET", `/v1/files/${file1Id}`, null, apiHdr)).status, 404);

  // Verify copy file2 shares & chunks still work after file1 permanent delete!
  const file2After = await req("HEAD", `/share/${res2.parts[0].share_id}/content`);
  assert.equal(file2After.status, 200, "M12/H2: Shared dedup blob on copy2 intact after deleting file1");

  // M10: Test H.264/AAC transcode fallback using MPEG-2 in .mkv (incompatible with MP4 stream-copy!)
  const mpeg2Mkv = path.join(testTmpDir, "legacy.mkv");
  await execFileAsync(
    cfg.ffmpegPath,
    [
      "-nostdin", "-y",
      "-f", "lavfi", "-i", "testsrc2=duration=2:size=320x240:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "mpeg2video", "-c:a", "mp2",
      mpeg2Mkv,
    ],
    { timeout: 60_000 }
  );
  const mkvBuf = await fsp.readFile(mpeg2Mkv);
  const upMkv = await req("POST", "/v1/upload", mkvBuf, {
    ...apiHdr,
    "X-File-Name": "legacy.mkv",
    "X-Generate-Posting-Copy": "0",
  });
  assert.equal(upMkv.status, 201);
  const mkvJob = await claimNextVideoJob("test-worker");
  const mkvRes = await processSingleVideoJob(mkvJob, { skipDedup: true });
  assert.equal(mkvRes.status, "done", "M10: Incompatible codec transcoded via H.264/AAC fallback");
  assert.ok(mkvRes.parts.length >= 1);

  resetRateLimitsForTests();
  console.log("All TeleMoon SMM API & Worker improvement tests PASSED!");
} catch (err) {
  console.error("SMM/Worker test failed:", err);
  process.exitCode = 1;
} finally {
  await fsp.rm(testTmpDir, { recursive: true, force: true }).catch(() => {});
  server.close();
  process.exit();
}
