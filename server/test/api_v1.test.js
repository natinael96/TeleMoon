import "./_setup.js";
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

// Configure isolated temp dirs and small test limits BEFORE importing server modules
const testTmpRoot = path.join(
  process.env.TEMP || process.env.TMPDIR || "./data",
  `telemoon_test_${Date.now()}`
);
fs.mkdirSync(testTmpRoot, { recursive: true });
process.env.TMP_DIR = path.join(testTmpRoot, "tmp");
process.env.DATA_DIR = path.join(testTmpRoot, "data");
process.env.CORS_ALLOWED_ORIGINS = "https://smm.allowed.test";
process.env.UPLOAD_PART_BYTES = String(1024 * 1024); // 1 MB
process.env.DIRECT_UPLOAD_MAX_BYTES = String(2 * 1024 * 1024); // 2 MB for fast tests
process.env.MAX_UPLOAD_BYTES = String(10 * 1024 * 1024 * 1024); // 10 GB
process.env.PART_MAX_BYTES = String(512 * 1024); // 512 KB for split test
process.env.API_KEY_MAX_CONCURRENT_SESSIONS = "3";
process.env.API_KEY_MAX_BYTES_PER_DAY = String(50 * 1024 * 1024);
process.env.API_KEY_RATE_LIMIT_RPM = "200";
process.env.ADMIN_HANDLES = "";

const { cfg } = await import("../src/config.js");
const {
  connectDB, User, Node, Chunk, Share, ApiKey, ApiKeyDailyUsage,
  ApiKeyBlob, UploadSession, UploadSessionPart, VideoJob, createFileNode,
} = await import("../src/db.js");
const { sha256Hex } = await import("../src/api-db.js");
const { resetRateLimitsForTests } = await import("../src/auth.js");
const { api } = await import("../src/routes.js");
const { cleanupAbandonedUploadSessions } = await import("../src/v1.js");
const { processSingleVideoJob } = await import("../src/worker.js");
const { checkBinaries } = await import("../src/ffmpeg.js");
const { tg } = await import("../src/telegram.js");
const { teleMoon } = await import("../../docs/examples/telemoon-server.ts");
const { uploadToTeleMoon, cancelTeleMoonUpload } = await import("../../docs/examples/telemoon-browser.ts");

console.log("Running TeleMoon API v1, Upload Sessions, Share, Host-Check & Video Worker tests...");

await connectDB();

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use("/api", api);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const baseUrl = `http://localhost:${server.address().port}/api`;

// Mock Telegram storage in memory
let nextMsgId = 50000;
const storedTgMessages = new Map(); // msgId -> Buffer
const deletedTgMsgIds = [];

function setupMockTelegram(chanId = "9988776655") {
  const fakeEntity = new Api.Channel({
    id: bigInt(chanId),
    title: "API v1 Test Channel",
    accessHash: bigInt("112233445566"),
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
      const buf = await fsp.readFile(opts.file);
      storedTgMessages.set(id, { buf, opts });
      return { id };
    },
    getMessages: async (_target, { ids }) =>
      ids.map((id) => {
        const entry = storedTgMessages.get(id);
        return entry ? { id, media: { mockId: id, size: entry.buf.length } } : null;
      }),
    deleteMessages: async (_target, ids) => {
      for (const id of ids) {
        deletedTgMsgIds.push(id);
        storedTgMessages.delete(id);
      }
    },
    iterDownload: async function* (file, { offset, requestSize }) {
      const entry = storedTgMessages.get(file.mockId);
      if (!entry) return;
      const start = Number(offset.toString());
      const step = requestSize || 512 * 1024;
      for (let pos = start; pos < entry.buf.length; pos += step) {
        yield entry.buf.subarray(pos, Math.min(pos + step, entry.buf.length));
      }
    },
  };
}

async function req(method, urlPath, body = null, headers = {}) {
  const h = { ...headers };
  let payload;
  if (body !== null && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    h["Content-Type"] = h["Content-Type"] || "application/json";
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
  return { status: res.status, ok: res.ok, headers: res.headers, data, text };
}

const createdUserIds = [];
let exitCode = 0;

try {
  setupMockTelegram();

  // Create admin user (or force is_admin=true) and a regular non-admin user
  const suffix = Math.random().toString(36).slice(2, 8);
  const adminSignup = await req("POST", "/auth/signup", {
    handle: `adm_${suffix}`,
    password: "password123!",
  });
  assert.equal(adminSignup.status, 201);
  const adminUserId = adminSignup.data.user.id;
  createdUserIds.push(adminUserId);
  await User.updateOne({ id: adminUserId }, { $set: { is_admin: true, channel_id: "-1009988776655" } });
  const adminToken = adminSignup.data.token;

  const user2Signup = await req("POST", "/auth/signup", {
    handle: `usr_${suffix}`,
    password: "password123!",
  });
  assert.equal(user2Signup.status, 201);
  const user2Id = user2Signup.data.user.id;
  createdUserIds.push(user2Id);
  await User.updateOne({ id: user2Id }, { $set: { is_admin: false, channel_id: "-1009988776655" } });
  const user2Token = user2Signup.data.token;

  // 1. Host check security & output
  assert.equal((await req("GET", "/admin/host-check")).status, 401, "Unauthenticated host-check -> 401");
  assert.equal(
    (await req("GET", "/admin/host-check", null, { Authorization: `Bearer ${user2Token}` })).status,
    403,
    "Non-admin session host-check -> 403"
  );
  const hostOk = await req("GET", "/admin/host-check", null, {
    Authorization: `Bearer ${adminToken}`,
  });
  assert.equal(hostOk.status, 200, "Admin host-check -> 200");
  assert.ok(hostOk.data.cpuCount >= 1);
  assert.ok(hostOk.data.ram.totalBytes > 0);
  assert.ok(hostOk.data.storage.tmpDir.freeBytes > 0);
  assert.ok(!JSON.stringify(hostOk.data).includes(cfg.jwtSecret), "No secrets leaked in host-check");

  // 2. API Key creation, scoping, and rejection rules
  const keyRes = await req(
    "POST",
    "/api-keys",
    { name: "Senay SMM Dev", rootFolderPath: "Senay SMM" },
    { Authorization: `Bearer ${adminToken}` }
  );
  assert.equal(keyRes.status, 201);
  const rawKey1 = keyRes.data.rawKey;
  const key1Id = keyRes.data.apiKey.id;
  assert.ok(rawKey1.startsWith("tm_live_"));
  assert.equal(keyRes.data.apiKey.last4, rawKey1.slice(-4));

  // DB stores only hash
  const keyDoc = await ApiKey.findOne({ id: key1Id }).lean();
  assert.equal(keyDoc.key_hash, sha256Hex(rawKey1));

  // API key trying to manage keys -> 403
  assert.equal(
    (await req("GET", "/api-keys", null, { Authorization: `Bearer ${rawKey1}` })).status,
    403,
    "API key trying to list keys returns 403"
  );
  assert.equal(
    (await req("POST", "/api-keys", { name: "Sneaky" }, { "X-API-Key": rawKey1 })).status,
    403,
    "API key trying to create keys returns 403"
  );
  assert.equal(
    (await req("GET", "/admin/host-check", null, { Authorization: `Bearer ${rawKey1}` })).status,
    403,
    "API key trying host-check returns 403"
  );

  // API key trying to list/download private Drive files -> 401
  assert.equal(
    (await req("GET", "/nodes/root/children", null, { Authorization: `Bearer ${rawKey1}` })).status,
    401,
    "API key cannot list private Drive folders"
  );

  // API key in query string -> 401
  assert.equal(
    (
      await req("POST", `/v1/upload-sessions?apiKey=${encodeURIComponent(rawKey1)}`, {
        name: "a.txt",
        size: 5,
      })
    ).status,
    401,
    "API key in query string rejected"
  );

  // 3. CORS on /api/v1/upload-sessions
  const goodCors = await req(
    "OPTIONS",
    "/v1/upload-sessions",
    null,
    { Origin: "https://smm.allowed.test" }
  );
  assert.equal(goodCors.status, 204);
  assert.equal(goodCors.headers.get("access-control-allow-origin"), "https://smm.allowed.test");

  const badCors = await req(
    "OPTIONS",
    "/v1/upload-sessions",
    null,
    { Origin: "https://evil.example.com" }
  );
  assert.equal(badCors.status, 403);
  assert.equal(badCors.headers.get("access-control-allow-origin"), null);

  // 4. Folder escape rejected
  for (const badPath of ["../escape", "/abs/path", "ok/../../escape", "bad\x00path", "a/./b"]) {
    const escRes = await req(
      "POST",
      "/v1/upload-sessions",
      { name: "test.txt", size: 5, folderPath: badPath },
      { Authorization: `Bearer ${rawKey1}` }
    );
    assert.equal(escRes.status, 400, `Folder escape "${badPath}" rejected with 400`);
  }

  // 5. Upload sessions: ticket binding, bad part hash, part re-send, out-of-range, resume & dedup
  const part0 = Buffer.alloc(1024 * 1024, 0x41); // 1 MB 'A'
  const part1 = Buffer.from("hello-telemoon-tail-bytes");
  const fullPayload = Buffer.concat([part0, part1]);
  const fullSha = sha256Hex(fullPayload);
  const part0Sha = sha256Hex(part0);
  const part1Sha = sha256Hex(part1);

  const sess1Res = await req(
    "POST",
    "/v1/upload-sessions",
    { name: "bundle.bin", size: fullPayload.length, folderPath: "Clients/Acme" },
    { Authorization: `Bearer ${rawKey1}` }
  );
  assert.equal(sess1Res.status, 201);
  const { sessionId: s1, ticket: t1, totalParts } = sess1Res.data;
  assert.equal(totalParts, 2);

  // Second session for cross-session ticket test
  const sess2Res = await req(
    "POST",
    "/v1/upload-sessions",
    { name: "other.bin", size: 10 },
    { Authorization: `Bearer ${rawKey1}` }
  );
  assert.equal(sess2Res.status, 201);
  const { sessionId: s2, ticket: t2 } = sess2Res.data;

  // Ticket used on another session -> 403
  const wrongSessRes = await req(
    "PUT",
    `/v1/upload-sessions/${s2}/parts/0`,
    Buffer.from("1234567890"),
    { "X-Upload-Ticket": t1, "X-Part-SHA256": sha256Hex(Buffer.from("1234567890")) }
  );
  assert.equal(wrongSessRes.status, 403, "Ticket used on another session returns 403");

  // Out-of-range part index -> 400
  const oorRes = await req(
    "PUT",
    `/v1/upload-sessions/${s1}/parts/2`,
    part0,
    { "X-Upload-Ticket": t1, "X-Part-SHA256": part0Sha }
  );
  assert.equal(oorRes.status, 400, "Out-of-range part index rejected");

  // Part with bad SHA-256 -> 422
  const badHashRes = await req(
    "PUT",
    `/v1/upload-sessions/${s1}/parts/0`,
    part0,
    { "X-Upload-Ticket": t1, "X-Part-SHA256": "0".repeat(64) }
  );
  assert.equal(badHashRes.status, 422, "Bad part SHA-256 rejected with 422");

  // Upload part 1 first, then part 0, then re-send part 0 safely
  const put1 = await req("PUT", `/v1/upload-sessions/${s1}/parts/1`, part1, {
    "X-Upload-Ticket": t1,
    "X-Part-SHA256": part1Sha,
  });
  assert.equal(put1.status, 200);

  // Resume check before part 0
  const resumeCheck = await req("GET", `/v1/upload-sessions/${s1}`, null, {
    "X-Upload-Ticket": t1,
  });
  assert.equal(resumeCheck.status, 200);
  assert.deepEqual(
    resumeCheck.data.receivedParts.map((p) => p.idx),
    [1]
  );

  const put0a = await req("PUT", `/v1/upload-sessions/${s1}/parts/0`, part0, {
    "X-Upload-Ticket": t1,
    "X-Part-SHA256": part0Sha,
  });
  assert.equal(put0a.status, 200);

  // Re-send part 0 (safe idempotency)
  const put0b = await req("PUT", `/v1/upload-sessions/${s1}/parts/0`, part0, {
    "X-Upload-Ticket": t1,
    "X-Part-SHA256": part0Sha,
  });
  assert.equal(put0b.status, 200);

  // Complete s1
  const comp1 = await req("POST", `/v1/upload-sessions/${s1}/complete`, {}, { "X-Upload-Ticket": t1 });
  assert.equal(comp1.status, 200);
  assert.equal(comp1.data.ok, true);
  assert.equal(comp1.data.file.sha256, fullSha);
  assert.ok(comp1.data.share?.id.length >= 22, "Share ID carries >=128 random bits");

  // Expired ticket -> 401
  await UploadSession.updateOne({ id: s2 }, { $set: { ticket_expires_at: Date.now() - 1000 } });
  const expRes = await req(
    "PUT",
    `/v1/upload-sessions/${s2}/parts/0`,
    Buffer.from("1234567890"),
    { "X-Upload-Ticket": t2, "X-Part-SHA256": sha256Hex(Buffer.from("1234567890")) }
  );
  assert.equal(expRes.status, 401, "Expired ticket returns 401");

  // 24h cleanup removes expired session
  await UploadSession.updateOne({ id: s2 }, { $set: { expires_at: Date.now() - 1000 } });
  const cleanedRes = await cleanupAbandonedUploadSessions();
  assert.ok(cleanedRes.cleaned >= 1);

  // 6. Dedup isolation: same key dedups, different key / different user does NOT dedup
  const sDedupRes = await req(
    "POST",
    "/v1/upload-sessions",
    { name: "bundle_copy.bin", size: fullPayload.length },
    { Authorization: `Bearer ${rawKey1}` }
  );
  assert.equal(sDedupRes.status, 201);
  await req("PUT", `/v1/upload-sessions/${sDedupRes.data.sessionId}/parts/0`, part0, {
    "X-Upload-Ticket": sDedupRes.data.ticket,
    "X-Part-SHA256": part0Sha,
  });
  await req("PUT", `/v1/upload-sessions/${sDedupRes.data.sessionId}/parts/1`, part1, {
    "X-Upload-Ticket": sDedupRes.data.ticket,
    "X-Part-SHA256": part1Sha,
  });
  const compDedup = await req(
    "POST",
    `/v1/upload-sessions/${sDedupRes.data.sessionId}/complete`,
    {},
    { "X-Upload-Ticket": sDedupRes.data.ticket }
  );
  assert.equal(compDedup.status, 200);
  assert.equal(compDedup.data.dedup, true, "Same key + owner deduplicates");

  // Second key for user2 uploading identical bytes -> dedup MUST be false
  const key2Res = await req(
    "POST",
    "/api-keys",
    { name: "User2 Key", rootFolderPath: "User2Root" },
    { Authorization: `Bearer ${user2Token}` }
  );
  const rawKey2 = key2Res.data.rawKey;
  const sUser2Res = await req(
    "POST",
    "/v1/upload-sessions",
    { name: "bundle_u2.bin", size: fullPayload.length },
    { Authorization: `Bearer ${rawKey2}` }
  );
  await req("PUT", `/v1/upload-sessions/${sUser2Res.data.sessionId}/parts/0`, part0, {
    "X-Upload-Ticket": sUser2Res.data.ticket,
    "X-Part-SHA256": part0Sha,
  });
  await req("PUT", `/v1/upload-sessions/${sUser2Res.data.sessionId}/parts/1`, part1, {
    "X-Upload-Ticket": sUser2Res.data.ticket,
    "X-Part-SHA256": part1Sha,
  });
  const compUser2 = await req(
    "POST",
    `/v1/upload-sessions/${sUser2Res.data.sessionId}/complete`,
    {},
    { "X-Upload-Ticket": sUser2Res.data.ticket }
  );
  assert.equal(compUser2.status, 200);
  assert.equal(compUser2.data.dedup, false, "Different owner never deduplicates");

  // Key1 trying to query user2's file status -> 403
  const crossFile = await req("GET", `/v1/files/${compUser2.data.file.id}`, null, {
    Authorization: `Bearer ${rawKey1}`,
  });
  assert.equal(crossFile.status, 403, "GET /v1/files/:id scoped to key owner/folder");

  // 7. Public Share HEAD, Range, headers, and revocation
  const sharePath = `/share/${comp1.data.share.id}/content/bundle.bin`;
  const headRes = await fetch(`${baseUrl}${sharePath}`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("x-robots-tag"), "noindex");
  assert.equal(headRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(headRes.headers.get("accept-ranges"), "bytes");
  assert.equal(headRes.headers.get("content-length"), String(fullPayload.length));

  const rangeStart = fullPayload.length - 10;
  const rangeRes = await fetch(`${baseUrl}${sharePath}`, {
    headers: { Range: `bytes=${rangeStart}-${fullPayload.length - 1}` },
  });
  assert.equal(rangeRes.status, 206);
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.deepEqual(rangeBuf, fullPayload.subarray(rangeStart));

  // Revoke share -> 404
  const revShare = await req("DELETE", `/shares/${comp1.data.share.id}`, null, {
    Authorization: `Bearer ${adminToken}`,
  });
  assert.equal(revShare.status, 200);
  const afterRevShare = await fetch(`${baseUrl}${sharePath}`);
  assert.equal(afterRevShare.status, 404);

  // 8. POST /api/v1/upload (direct server-to-server, NO CORS, 90MB/test 2MB limit)
  const directOriginRes = await req(
    "POST",
    "/v1/upload",
    Buffer.from("abc"),
    { Authorization: `Bearer ${rawKey1}`, "X-File-Name": "s2s.txt", Origin: "https://smm.allowed.test" }
  );
  assert.equal(directOriginRes.status, 403, "POST /v1/upload rejects browser CORS Origin");

  const oversizeDirect = await req(
    "POST",
    "/v1/upload",
    Buffer.alloc(cfg.directUploadMaxBytes + 100, 0x42),
    { Authorization: `Bearer ${rawKey1}`, "X-File-Name": "huge.bin" }
  );
  assert.equal(oversizeDirect.status, 413, "Oversize direct upload returns 413");

  const imgBuf = Buffer.from("fake-jpeg-bytes");
  const directOk = await req("POST", "/v1/upload", imgBuf, {
    Authorization: `Bearer ${rawKey1}`,
    "X-File-Name": "post.jpg",
    "X-Folder-Path": "Direct",
  });
  assert.equal(directOk.status, 201);
  assert.equal(directOk.data.file.mime, "image/jpeg");

  // 9. Revoked API key returns 401
  await req("DELETE", `/api-keys/${key1Id}`, null, { Authorization: `Bearer ${adminToken}` });
  const revokedUse = await req(
    "POST",
    "/v1/upload-sessions",
    { name: "x.txt", size: 5 },
    { Authorization: `Bearer ${rawKey1}` }
  );
  assert.equal(revokedUse.status, 401, "Revoked API key returns 401");

  // 10. Video worker: non-video fails probing cleanly; insufficient disk fails cleanly; valid video splits cleanly
  const bins = await checkBinaries();
  assert.equal(bins.ffmpeg.available, true, "Local ffmpeg must be available for worker tests");

  // 10a. Non-video file fails probing cleanly
  const fakeVidRes = await req("POST", "/v1/upload", Buffer.from("not a real video file"), {
    Authorization: `Bearer ${rawKey2}`,
    "X-File-Name": "broken.mp4",
  });
  assert.equal(fakeVidRes.status, 201);
  const fakeJob = await VideoJob.findOne({ file_id: fakeVidRes.data.file.id }).lean();
  assert.equal(fakeJob.status, "queued");
  const fakeResult = await processSingleVideoJob({ ...fakeJob, attempts: 1 });
  assert.equal(fakeResult.status, "failed");
  const fakeJobAfter = await VideoJob.findOne({ id: fakeJob.id }).lean();
  assert.equal(fakeJobAfter.status, "failed");
  assert.ok(fakeJobAfter.error);

  // 10b. Job with too little disk space fails cleanly
  const lowDiskResult = await processSingleVideoJob(
    { ...fakeJob, attempts: 1, source_size: 1000 },
    { getFreeDiskBytes: async () => 500 } // < 2.5 * 1000
  );
  assert.equal(lowDiskResult.status, "failed");
  assert.match(lowDiskResult.error, /Insufficient free disk space/i);

  // 10c. Real sample video generated with ffmpeg -> probed, poster extracted, split into >=2 playable MP4 parts
  const sampleMp4 = path.join(testTmpRoot, "sample.mp4");
  await execFileAsync(
    cfg.ffmpegPath,
    [
      "-nostdin", "-y",
      "-f", "lavfi", "-i", "testsrc2=duration=6:size=320x240:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "22", "-g", "24", "-c:a", "aac",
      sampleMp4,
    ],
    { timeout: 60_000 }
  );
  const sampleBuf = await fsp.readFile(sampleMp4);
  const vidUpload = await req("POST", "/v1/upload", sampleBuf, {
    Authorization: `Bearer ${rawKey2}`,
    "X-File-Name": "promo.mp4",
  });
  assert.equal(vidUpload.status, 201);
  const vidJob = await VideoJob.findOne({ file_id: vidUpload.data.file.id }).lean();
  assert.equal(vidJob.status, "queued");
  const vidResult = await processSingleVideoJob(
    { ...vidJob, attempts: 1 },
    { partMaxBytes: Math.max(50 * 1024, Math.floor(sampleBuf.length / 2)) }
  );
  assert.equal(vidResult.status, "done");
  assert.ok(vidResult.parts.length >= 2, `Expected >=2 split parts, got ${vidResult.parts.length}`);
  assert.ok(vidResult.poster.share_id);

  const fileStatus = await req("GET", `/v1/files/${vidUpload.data.file.id}`, null, {
    Authorization: `Bearer ${rawKey2}`,
  });
  assert.equal(fileStatus.status, 200);
  assert.equal(fileStatus.data.processing.status, "done");
  assert.ok(fileStatus.data.processing.parts[0].url.endsWith(".mp4"));
  assert.ok(fileStatus.data.processing.poster.url.includes("/api/share/"));

  // Check split part is streamable via its public share URL
  const partUrl = fileStatus.data.processing.parts[0].url;
  const partHead = await fetch(partUrl, { method: "HEAD" });
  assert.equal(partHead.status, 200);
  assert.equal(partHead.headers.get("content-type"), "video/mp4");

  // 11. Cancel session midway leaves no orphan Telegram messages
  const sCancelRes = await req(
    "POST",
    "/v1/upload-sessions",
    { name: "cancel.bin", size: 10 },
    { Authorization: `Bearer ${rawKey2}` }
  );
  const cancelSid = sCancelRes.data.sessionId;
  const orphanMsgId = nextMsgId++;
  storedTgMessages.set(orphanMsgId, { buf: Buffer.from("orphan"), opts: {} });
  await UploadSession.updateOne(
    { id: cancelSid },
    { $set: { sent_chunks: [{ idx: 0, msg_id: orphanMsgId, size: 6 }] } }
  );
  const delRes = await req("DELETE", `/v1/upload-sessions/${cancelSid}`, null, {
    "X-Upload-Ticket": sCancelRes.data.ticket,
  });
  assert.equal(delRes.status, 200);
  assert.ok(deletedTgMsgIds.includes(orphanMsgId), "Cancelled session deletes posted Telegram messages");
  assert.equal(storedTgMessages.has(orphanMsgId), false);

  // 12. What apps such as Senay SMM do, with the client code from docs/examples
  resetRateLimitsForTests();
  const origin = baseUrl.replace("/api", "");
  const smmKey = (await req("POST", "/api-keys", { name: "SMM app", rootFolderPath: "SMM app" }, { Authorization: `Bearer ${adminToken}` })).data;
  assert.deepEqual(smmKey.apiKey.scopes, ["upload", "read", "create_share"]);
  const sdk = teleMoon({ url: `${origin}/`, key: smmKey.rawKey });
  const me = await sdk.check();
  assert.deepEqual(me.storage, { online: true, channelConnected: true });
  assert.equal(me.limits.bytesLeftToday, cfg.apiKeyMaxBytesPerDay);
  assert.ok(!JSON.stringify(me).includes(smmKey.rawKey));
  await assert.rejects(teleMoon({ url: origin, key: "tm_live_wrong" }).check(), (e) => e.status === 401);

  // Upload from a browser on an allowed site. The connection drops once and the server hiccups once.
  const photo = crypto.randomBytes(2 * 1024 * 1024 + 321);
  const ticket = await sdk.startUpload({ name: "ኬክ 1.jpg", size: photo.length, folderPath: "client-42/ታህሳስ" });
  const realFetch = globalThis.fetch;
  const seen = [];
  let puts = 0;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === "PUT") {
      puts++;
      if (puts === 1) throw new TypeError("network down");
      if (puts === 3) return Response.json({ error: "busy" }, { status: 503 });
    }
    return realFetch(url, { ...init, headers: { ...init.headers, Origin: "https://smm.allowed.test" } });
  };
  try {
    await uploadToTeleMoon(origin, new globalThis.Blob([photo]), ticket, { onProgress: (p) => seen.push(p) });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(ticket.totalParts, 3);
  assert.equal(puts, 5, "only the two failed parts were sent again");
  assert.equal(seen.at(-1), 1);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b));
  const stored = await sdk.upload(ticket.sessionId);
  assert.equal(stored.status, "completed");
  assert.equal(stored.file.sha256, sha256Hex(photo));
  assert.equal(stored.share.postingUrl, stored.share.url, "only videos get a separate copy");
  assert.equal(stored.share.expiresAt, null);
  const opened = await fetch(stored.share.postingUrl);
  assert.equal(opened.headers.get("content-type"), "image/jpeg");
  assert.ok(Buffer.from(await opened.arrayBuffer()).equals(photo));

  // Reading with the key, without a link
  const smmFile = stored.file.id;
  assert.ok(Buffer.from(await (await sdk.download(smmFile)).arrayBuffer()).equals(photo));
  const piece = await sdk.download(smmFile, "bytes=5-14");
  assert.equal(piece.status, 206);
  assert.ok(Buffer.from(await piece.arrayBuffer()).equals(photo.subarray(5, 15)));
  assert.equal((await req("GET", `/v1/files/${smmFile}/content`)).status, 401);
  const keyWith = async (scopes, rootFolderPath = "SMM app") =>
    ({ "X-API-Key": (await req("POST", "/api-keys", { name: scopes.join(), scopes, rootFolderPath }, { Authorization: `Bearer ${adminToken}` })).data.rawKey });
  assert.equal((await req("GET", `/v1/files/${smmFile}/content`, null, await keyWith(["read"], "Other app"))).status, 403, "another key's folder");
  assert.equal((await req("GET", `/v1/files/${smmFile}/content`, null, await keyWith(["upload"]))).status, 403);
  assert.equal((await req("GET", `/v1/files/${smmFile}/content`, null, await keyWith(["read"]))).status, 200);
  assert.equal((await req("DELETE", `/v1/files/${smmFile}`, null, await keyWith(["read"]))).status, 403);
  assert.equal((await req("GET", `/v1/files/${smmFile}/content`, null, await keyWith(["create_share"]))).status, 200);

  // Looking at a folder that does not exist does not make it
  const smmHdr = { Authorization: `Bearer ${smmKey.rawKey}` };
  const nowhere = await req("GET", "/v1/files?folderPath=client-99/2027", null, smmHdr);
  assert.equal(nowhere.status, 200);
  assert.deepEqual([nowhere.data.folderId, nowhere.data.files], [null, []]);
  assert.equal(await Node.countDocuments({ owner_id: adminUserId, name: "client-99" }), 0);

  // A refused one-request upload stores nothing, and folder names may be in any language
  for (const wrong of [{ "X-Share-Expires-In": "soon" }, { "X-Callback-Url": "http://127.0.0.1/x" }]) {
    const before = nextMsgId;
    const refused = await req("POST", "/v1/upload", Buffer.from("abc"), { ...smmHdr, "X-File-Name": "refused.txt", ...wrong });
    assert.equal(refused.status, 400);
    assert.equal(nextMsgId, before, "nothing was sent to Telegram");
  }
  assert.equal(await Node.countDocuments({ owner_id: adminUserId, name: "refused.txt" }), 0);
  const amharic = await req("POST", "/v1/upload", Buffer.from("abc"), {
    ...smmHdr, "X-File-Name": encodeURIComponent("ማስታወሻ.txt"), "X-Folder-Path": encodeURIComponent("client-42/ታህሳስ"),
  });
  assert.equal(amharic.status, 201);
  const listed = await req("GET", `/v1/files?folderPath=${encodeURIComponent("client-42/ታህሳስ")}`, null, smmHdr);
  assert.deepEqual(listed.data.files.map((f) => f.name).sort(), ["ኬክ 1.jpg", "ማስታወሻ.txt"].sort());

  // Cancel, replace a link, delete twice
  const dropped = await sdk.startUpload({ name: "never.jpg", size: 10 });
  await cancelTeleMoonUpload(origin, dropped);
  assert.equal((await sdk.upload(dropped.sessionId)).status, "aborted");
  const { share: fresh } = await sdk.share(smmFile, { replaceExisting: true, expiresInSec: 3600 });
  assert.ok(fresh.expiresAt > Date.now());
  assert.equal((await fetch(stored.share.postingUrl)).status, 404);
  assert.equal((await fetch(fresh.postingUrl)).status, 200);
  // Usage: what the key did, and every upload with its state
  const use = await sdk.usage();
  assert.equal(use.today.files, 2);
  assert.equal(use.today.uploadedBytes, photo.length + 3);
  assert.equal(use.storedBytes, photo.length + 3);
  assert.equal(use.today.downloads, 2);
  assert.equal(use.today.linkOpens, 2, "opened twice; the replaced link does not count");
  assert.equal(use.today.errors, 2, "the two refused uploads");
  assert.ok(use.today.requests >= 8);
  assert.deepEqual(use.total, use.today);
  assert.equal(use.limits.bytesLeftToday, cfg.apiKeyMaxBytesPerDay - photo.length - 3);
  assert.deepEqual(use.uploads.map((u) => [u.name, u.status]), [["never.jpg", "aborted"], ["ማስታወሻ.txt", "completed"], ["ኬክ 1.jpg", "completed"]]);
  const firstPage = await sdk.usage({ limit: 1, days: 7 });
  const nextPage = await sdk.usage({ limit: 1, before: firstPage.nextBefore });
  assert.deepEqual([firstPage.uploads[0].name, nextPage.uploads[0].name], ["never.jpg", "ማስታወሻ.txt"]);
  const usageUrl = `/api-keys/${smmKey.apiKey.id}/usage`;
  assert.equal((await req("GET", usageUrl, null, { Authorization: `Bearer ${adminToken}` })).data.today.files, 2);
  assert.equal((await req("GET", usageUrl, null, { Authorization: `Bearer ${user2Token}` })).status, 404, "someone else's key");
  assert.equal((await req("GET", usageUrl, null, smmHdr)).status, 403);

  // The Python client
  const python = process.platform === "win32" ? "python" : "python3";
  const pyDir = path.join(testTmpRoot, "py");
  await fsp.mkdir(pyDir, { recursive: true });
  const clip = crypto.randomBytes(1024 * 1024 + 77);
  await fsp.writeFile(path.join(pyDir, "in.bin"), clip);
  const py = async (...args) => JSON.parse((await execFileAsync(python, [path.resolve("docs/examples/telemoon.py"), ...args], {
    cwd: pyDir, timeout: 60_000, env: { ...process.env, TELEMOON_URL: origin, TELEMOON_KEY: smmKey.rawKey, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" },
  })).stdout);
  const pyUp = await py("upload", "in.bin", "client-7");
  assert.equal(pyUp.file.sha256, sha256Hex(clip));
  await py("download", pyUp.file.id, "out.bin");
  assert.ok((await fsp.readFile(path.join(pyDir, "out.bin"))).equals(clip));
  assert.equal((await py("files", "client-7")).files.length, 1);
  assert.equal((await py("usage")).today.files, 3);
  assert.equal((await py("remove", pyUp.file.id)).ok, true);

  await sdk.remove(smmFile);
  await sdk.remove(smmFile);
  const after = await sdk.usage();
  assert.equal(after.uploads.at(-1).status, "deleted");
  assert.equal(after.uploads.at(-1).fileId, null);
  assert.equal(after.storedBytes, 3, "deleted files no longer count as stored");
  assert.equal((await fetch(fresh.postingUrl)).status, 404);

  resetRateLimitsForTests();
  console.log("All TeleMoon API v1, Upload Sessions, Share, Host-Check & Video Worker tests PASSED!");
} catch (err) {
  console.error("Test failed:", err);
  exitCode = 1;
} finally {
  for (const uidVal of createdUserIds) {
    const nodes = await Node.find({ owner_id: uidVal }, { id: 1 }).lean().catch(() => []);
    const nids = nodes.map((n) => n.id);
    await Chunk.deleteMany({ file_id: { $in: nids } }).catch(() => {});
    await Share.deleteMany({ file_id: { $in: nids } }).catch(() => {});
    await VideoJob.deleteMany({ user_id: uidVal }).catch(() => {});
    const sess = await UploadSession.find({ user_id: uidVal }, { id: 1 }).lean().catch(() => []);
    await UploadSessionPart.deleteMany({ session_id: { $in: sess.map((s) => s.id) } }).catch(() => {});
    await UploadSession.deleteMany({ user_id: uidVal }).catch(() => {});
    const keys = await ApiKey.find({ user_id: uidVal }, { id: 1 }).lean().catch(() => []);
    await ApiKeyDailyUsage.deleteMany({ key_id: { $in: keys.map((k) => k.id) } }).catch(() => {});
    await ApiKeyBlob.deleteMany({ user_id: uidVal }).catch(() => {});
    await ApiKey.deleteMany({ user_id: uidVal }).catch(() => {});
    await Node.deleteMany({ owner_id: uidVal }).catch(() => {});
    await User.deleteOne({ id: uidVal }).catch(() => {});
  }
  await fsp.rm(testTmpRoot, { recursive: true, force: true }).catch(() => {});
  tg.client = null;
  tg.channel = null;
  tg.ready = false;
  server.close();
  process.exit(exitCode);
}
