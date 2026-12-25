import "./_setup.js";
import assert from "node:assert";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import express from "express";
import telegram from "teleproto";
import bigInt from "big-integer";
import { api } from "../src/routes.js";
import { applyAccountTier, cfg } from "../src/config.js";
import { Blob as StoredBlob, connectDB, createFileNode, getChunksForNodeOrBlob, now, Node, Share, Upload, UploadPart, User, VideoJob } from "../src/db.js";
import { tg } from "../src/telegram.js";
import { completeUpload } from "../src/uploads.js";
import { processSingleVideoJob } from "../src/worker.js";

const { Api } = telegram;
const MB = 1024 * 1024;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("Running TeleMoon small-part upload pipeline tests...");

// Message size follows the Telegram account, whatever the env asks for.
{
  const saved = { chunk: process.env.CHUNK_MB, part: process.env.PART_MAX_BYTES };
  const limits = (premium, chunk, part) => {
    if (chunk) process.env.CHUNK_MB = chunk; else delete process.env.CHUNK_MB;
    if (part) process.env.PART_MAX_BYTES = part; else delete process.env.PART_MAX_BYTES;
    const l = applyAccountTier({ premium });
    return [l.chunkBytes / MB, l.partMaxBytes / MB];
  };
  assert.deepEqual(limits(false), [1536, 1536]);
  assert.deepEqual(limits(true), [1536, 1536]);
  assert.deepEqual(limits(false, "3900", String(3900 * MB)), [2000, 2000], "a normal account never exceeds 2 GB");
  assert.deepEqual(limits(true, "3900"), [3900, 3900]);
  assert.deepEqual(limits(true, "1000"), [1000, 1536], "an explicit CHUNK_MB is kept");
  assert.deepEqual(limits(false, "2000"), [2000, 2000], "CHUNK_MB alone is enough to use all of 2 GB");
  for (const [k, v] of [["CHUNK_MB", saved.chunk], ["PART_MAX_BYTES", saved.part]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  applyAccountTier({ premium: false });
}

await connectDB();
const app = express();
app.use(express.json());
app.use("/api", api);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}/api`;

async function req(method, url, body = null, headers = {}) {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(base + url, {
    method,
    headers: { ...(body && !raw ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? (raw ? body : JSON.stringify(body)) : undefined,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString()); } catch {}
  return { status: res.status, data, buf };
}

let code = 0;
try {
  const suf = Date.now();
  const ent = new Api.Channel({
    id: bigInt("777111222"), title: "Uploads", accessHash: bigInt("1"), date: 1700000000,
    megagroup: false, photo: new Api.ChatPhotoEmpty(),
  });
  const messages = new Map();
  const captions = [];
  const deleted = [];
  let nextId = 100;
  let gate = null; // when set, sends wait on it
  let failSends = 0;
  tg.ready = true;
  tg.channel = ent;
  tg.client = {
    getEntity: async () => ent,
    getInputEntity: async () => new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash }),
    sendFile: async (_t, o) => {
      assert.ok(o.workers > 1, "pieces go to Telegram in parallel");
      o.progressCallback?.(0.5);
      if (gate) await gate;
      if (failSends > 0) { failSends--; throw new Error("TELEGRAM_DOWN"); }
      const id = nextId++;
      messages.set(id, await fsp.readFile(o.file));
      captions.push(o.caption);
      return { id };
    },
    getMessages: async (_p, { ids }) => ids.map((id) => (messages.has(id) ? { id, media: { id } } : null)),
    iterDownload: async function* (file, { offset }) { yield messages.get(file.id).subarray(Number(offset)); },
    deleteMessages: async (_p, ids) => { deleted.push(...ids); },
  };

  const signup = await req("POST", "/auth/signup", { handle: `upl_${suf}`, password: "password123!" });
  assert.equal(signup.status, 201);
  const userId = signup.data.user.id;
  await User.updateOne({ id: userId }, { $set: { channel_id: "-100777111222" } });
  const H = { Authorization: `Bearer ${signup.data.token}` };
  const start = async (name, data, extra = {}) => {
    const r = await req("POST", "/uploads", { name, size: data.length, parentId: "root", ...extra }, H);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  const put = (id, i, data, ps, h = {}) =>
    req("PUT", `/uploads/${id}/parts/${i}`, data.subarray(i * ps, (i + 1) * ps), { ...H, ...h });
  const until = async (id, want) => {
    for (let i = 0; i < 200; i++) {
      const s = (await req("GET", `/uploads/${id}`, null, H)).data;
      if (want(s)) return s;
      await sleep(25);
    }
    throw new Error("timed out waiting for upload state");
  };

  cfg.uploadPartBytes = 1000;
  cfg.chunkBytes = 3500; // rounds down to three parts

  // 1. Parts out of order -> correctly assembled messages, and the file reads back byte for byte
  const big = crypto.randomBytes(7300);
  const up = await start("big.bin", big);
  assert.equal(up.chunkSize, 1000);
  assert.equal(up.totalParts, 8);
  for (const i of [2, 0, 7, 1, 4, 3, 6]) assert.equal((await put(up.id, i, big, 1000)).status, 200);
  const early = await req("POST", `/uploads/${up.id}/complete`, {}, H);
  assert.equal(early.status, 400);
  assert.deepEqual(early.data.missing, [5]);
  assert.equal((await put(up.id, 0, big, 1000)).status, 200, "re-sending a stored part is harmless");
  assert.equal((await put(up.id, 5, big, 1000)).status, 200);
  const done = await req("POST", `/uploads/${up.id}/complete`, {}, H);
  assert.equal(done.status, 200);
  assert.equal(done.data.size, 7300);
  assert.deepEqual([...messages.values()].map((m) => m.length).sort(), [1300, 3000, 3000]);
  assert.ok(captions.every((c) => c.startsWith("tm1;f=big.bin;p=")));
  assert.ok((await req("GET", `/files/${done.data.id}/content`, null, H)).buf.equals(big));
  assert.equal((await req("POST", `/uploads/${up.id}/complete`, {}, H)).data.id, done.data.id, "complete is repeatable");
  await assert.rejects(fsp.access(path.join(cfg.tmpDir, "uploads", up.id)));

  // 2. Bad parts are refused and can be sent again
  const small = crypto.randomBytes(1500);
  const u2 = await start("small.bin", small);
  assert.equal((await put(u2.id, 0, small, 1000, { "X-Part-SHA256": "0".repeat(64) })).status, 422);
  assert.equal((await put(u2.id, 1, small, 1500)).status, 400, "wrong length");
  assert.equal((await req("PUT", `/uploads/${u2.id}/parts/1`, Buffer.alloc(900), H)).status, 413);
  assert.equal((await put(u2.id, 9, small, 100)).status, 400);
  await put(u2.id, 0, small, 1000, { "X-Part-SHA256": sha(small.subarray(0, 1000)) });
  await put(u2.id, 1, small, 1000);
  const n2 = await req("POST", `/uploads/${u2.id}/complete`, {}, H);
  assert.equal(n2.data.hash, sha(small));

  // 3. Same content again reuses the stored message; a wrong declared hash is refused
  const sentBefore = messages.size;
  const u3 = await start("again.bin", small);
  await put(u3.id, 0, small, 1000);
  await put(u3.id, 1, small, 1000);
  const n3 = await req("POST", `/uploads/${u3.id}/complete`, {}, H);
  assert.equal(n3.status, 200, JSON.stringify(n3.data));
  assert.equal(messages.size, sentBefore);
  assert.ok((await req("GET", `/files/${n3.data.id}/content`, null, H)).buf.equals(small));
  const u3b = await start("lie.bin", small, { hash: "e".repeat(64) });
  await put(u3b.id, 0, small, 1000);
  await put(u3b.id, 1, small, 1000);
  assert.equal((await req("POST", `/uploads/${u3b.id}/complete`, {}, H)).status, 422);

  // 3b. Identical content stored at the same moment: every file works, one record serves dedup
  await StoredBlob.init();
  const twin = { parentId: "root", size: 4, ownerId: userId, hash: sha(crypto.randomBytes(8)) };
  const twins = await Promise.all(
    [1, 2, 3].map((i) => createFileNode({ ...twin, name: `twin${i}.bin`, parts: [{ msg_id: 9000 + i, size: 4 }] }))
  );
  for (const { node } of twins) assert.equal((await getChunksForNodeOrBlob(node)).length, 1);
  assert.equal(await StoredBlob.countDocuments({ user_id: userId, sha256: twin.hash, verified: true }), 1);

  // 4. Slow Telegram: the client is told to pause, async complete returns at once, status reports the end
  let open;
  gate = new Promise((r) => { open = r; });
  const slow = crypto.randomBytes(9000);
  const u4 = await start("slow.bin", slow);
  let throttled = false;
  for (let i = 0; i < 9; i++) throttled = (await put(u4.id, i, slow, 1000)).data.throttle;
  assert.equal(throttled, true);
  const s4a = (await req("GET", `/uploads/${u4.id}`, null, H)).data;
  assert.equal(s4a.throttle, true);
  assert.deepEqual([s4a.storedBytes, s4a.savedBytes], [0, 1500], "half of the first message is on its way");
  const async4 = await req("POST", `/uploads/${u4.id}/complete`, {}, { ...H, Prefer: "respond-async" });
  assert.equal(async4.status, 202);
  open();
  gate = null;
  const s4 = await until(u4.id, (s) => s.status === "completed");
  assert.equal(s4.node.name, "slow.bin");
  assert.ok((await req("GET", `/files/${s4.node.id}/content`, null, H)).buf.equals(slow));

  // 5. Server restarted mid-finalize: asking for the status finishes the job
  const u5 = await start("restart.bin", big);
  gate = new Promise((r) => { open = r; });
  for (let i = 0; i < 8; i++) await put(u5.id, i, big, 1000);
  await Upload.updateOne({ id: u5.id }, { $set: { status: "finalizing" } });
  open();
  gate = null;
  await until(u5.id, (s) => s.status === "completed");

  // 6. Temp disk wiped: only the lost parts are asked for again
  const u6 = await start("wiped.bin", big);
  for (const i of [0, 1, 2]) await put(u6.id, i, big, 1000);
  await until(u6.id, (s) => s.storedBytes === 3000);
  await put(u6.id, 3, big, 1000);
  await fsp.rm(path.join(cfg.tmpDir, "uploads", u6.id), { recursive: true, force: true });
  const s6 = (await req("GET", `/uploads/${u6.id}`, null, H)).data;
  assert.deepEqual(s6.missing, [3, 4, 5, 6, 7]);
  for (const i of s6.missing) await put(u6.id, i, big, 1000);
  assert.equal((await req("POST", `/uploads/${u6.id}/complete`, {}, H)).status, 200);

  // 6b. A chunk that was sent just after the upload record was read is not reported as missing
  const race = crypto.randomBytes(3500);
  const u6b = await start("race.bin", race);
  const before = await Upload.findOne({ id: u6b.id }).lean();
  for (const i of [0, 1, 2, 3]) await put(u6b.id, i, race, 1000);
  await until(u6b.id, (s) => s.storedBytes === 3500);
  assert.equal((await completeUpload(before)).size, 3500);

  // 7. Cancelling removes what was already sent, and other users cannot touch an upload
  const other = await req("POST", "/auth/signup", { handle: `upl2_${suf}`, password: "password123!" });
  const u7 = await start("cancel.bin", big);
  assert.equal((await req("GET", `/uploads/${u7.id}`, null, { Authorization: `Bearer ${other.data.token}` })).status, 403);
  for (const i of [0, 1, 2]) await put(u7.id, i, big, 1000);
  await until(u7.id, (s) => s.storedBytes === 3000);
  const sentId = (await Upload.findOne({ id: u7.id }).lean()).sent_chunks[0].msg_id;
  assert.equal((await req("DELETE", `/uploads/${u7.id}`, null, H)).status, 200);
  assert.ok(deleted.includes(sentId));
  assert.equal(await UploadPart.countDocuments({ upload_id: u7.id }), 0);

  // 8. Telegram keeps failing -> "failed", then resumable without sending parts again
  failSends = 3;
  const u8 = await start("flaky.bin", crypto.randomBytes(1));
  const one = crypto.randomBytes(1);
  await put(u8.id, 0, one, 1000);
  const failed = await req("POST", `/uploads/${u8.id}/complete`, {}, H);
  assert.equal(failed.status, 500);
  assert.equal((await req("GET", `/uploads/${u8.id}`, null, H)).data.status, "failed");
  assert.equal((await req("POST", `/uploads/${u8.id}/complete`, {}, H)).status, 200);

  // 9. Empty files work, including clients that send one empty part
  const u9 = await start("empty.txt", Buffer.alloc(0));
  assert.equal((await req("PUT", `/uploads/${u9.id}/parts/0`, null, H)).status, 200);
  assert.equal((await req("POST", `/uploads/${u9.id}/complete`, {}, H)).data.size, 0);

  // 10. A video over one message gets private playable segments; one that fits does not
  const src = path.join(cfg.tmpDir, `src_${suf}.mp4`);
  await promisify(execFile)(cfg.ffmpegPath, [
    "-y", "-f", "lavfi", "-i", "testsrc=duration=24:size=320x240:rate=10",
    "-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p", src,
  ]);
  const video = await fsp.readFile(src);
  await fsp.rm(src, { force: true });
  cfg.uploadPartBytes = 16 * 1024;
  cfg.chunkBytes = Math.ceil(video.length / 2);
  const sendAll = async (name, data) => {
    const u = await start(name, data, { mime: "video/mp4" });
    for (let i = 0; i < u.totalParts; i++) assert.equal((await put(u.id, i, data, u.chunkSize)).status, 200);
    return (await req("POST", `/uploads/${u.id}/complete`, {}, H)).data;
  };
  const movie = await sendAll("movie.mp4", video);
  const queued = (await req("GET", `/files/${movie.id}/segments`, null, H)).data;
  assert.deepEqual([queued.eligible, queued.status], [true, "queued"]);
  const job = await VideoJob.findOne({ file_id: movie.id }).lean();
  assert.equal(job.generate_posting_copy, false);
  const result = await processSingleVideoJob({ ...job, attempts: 1 }, {
    partMaxBytes: Math.floor(video.length * 0.7), getFreeDiskBytes: async () => 1e12,
  });
  assert.equal(result.status, "done", result.error);
  const seg = (await req("GET", `/files/${movie.id}/segments`, null, H)).data;
  assert.equal(seg.status, "done");
  assert.ok(seg.segments.length >= 2, `expected 2+ segments, got ${seg.segments.length}`);
  const play = await req("GET", `/files/${seg.segments[1].fileId}/content`, null, H);
  assert.equal(play.status, 200);
  assert.equal(play.buf.subarray(4, 8).toString(), "ftyp", "segment is a real MP4");
  const derived = (await Node.find({ source_file_id: movie.id }).lean()).map((n) => n.id);
  assert.equal(await Share.countDocuments({ file_id: { $in: derived } }), 0, "web segments get no public links");
  assert.ok((await req("GET", `/files/${movie.id}/content`, null, H)).buf.equals(video), "the original is kept intact");
  const listed = (await req("GET", "/nodes/root/children", null, H)).data.children;
  assert.ok(!listed.some((n) => derived.includes(n.id)));

  cfg.chunkBytes = video.length * 2;
  const clip = await sendAll("clip.mp4", Buffer.concat([video, Buffer.alloc(8)]));
  assert.equal((await req("GET", `/files/${clip.id}/segments`, null, H)).data.eligible, false);
  assert.equal((await req("POST", `/files/${clip.id}/segments`, {}, H)).status, 400);

  // 11. A failed split can be retried from the app
  await VideoJob.updateOne({ file_id: movie.id }, { $set: { status: "failed", error: "x" } });
  assert.equal((await req("POST", `/files/${movie.id}/segments`, {}, H)).data.status, "queued");

  // 12. Drop links use the same pipeline and hand out fresh tickets
  cfg.uploadPartBytes = 1000;
  cfg.chunkBytes = 3000;
  const folder = (await req("POST", "/folders", { parentId: "root", name: `Drop ${suf}` }, H)).data;
  const link = await req("POST", `/folders/${folder.id}/drop-links`, {}, H);
  const dropCode = link.data.code || link.data.dropLink?.code || link.data.link?.code;
  assert.ok(dropCode, JSON.stringify(link.data));
  const T = { "X-Drop-Ticket": (await req("GET", `/drop/${dropCode}`)).data.ticket };
  const d = (await req("POST", `/drop/${dropCode}/uploads`, { name: "gift.bin", size: big.length }, T)).data;
  for (let i = 0; i < d.totalParts; i++) {
    const r = await req("PUT", `/drop/${dropCode}/uploads/${d.id}/parts/${i}`, big.subarray(i * 1000, (i + 1) * 1000), T);
    assert.equal(r.status, 200);
    T["X-Drop-Ticket"] = r.data.ticket;
  }
  const dd = await req("POST", `/drop/${dropCode}/uploads/${d.id}/complete`, {}, T);
  assert.deepEqual(Object.keys(dd.data.node).sort(), ["id", "name", "size"], "strangers learn nothing else");
  assert.equal((await Node.findOne({ id: dd.data.node.id }).lean()).parent_id, folder.id);
  assert.equal((await req("GET", `/drop/${dropCode}/uploads/${d.id}`, null, T)).data.status, "completed");
  assert.equal((await req("GET", `/drop/${dropCode}/uploads/${u8.id}`, null, T)).status, 404);

  console.log("All TeleMoon small-part upload pipeline tests PASSED!");
} catch (e) {
  console.error(e);
  code = 1;
}
process.exit(code);
