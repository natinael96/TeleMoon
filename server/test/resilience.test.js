import "./_setup.js";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import express from "express";
import telegram from "teleproto";
import bigInt from "big-integer";
import { api } from "../src/routes.js";
import { cfg } from "../src/config.js";
import {
  connectDB, now, User, Node, Blob, Upload, UploadPart, UploadSession,
  DropLink, createFolderNode, createDropLink, createFileNode, generateDropCode,
} from "../src/db.js";
import { resolveFolderPathUnderRoot, countActiveSessionsForKey } from "../src/api-db.js";
import { resetRateLimitsForTests } from "../src/auth.js";
import { cleanupAbandonedUploadSessions } from "../src/v1.js";
import { tg } from "../src/telegram.js";

const { Api } = telegram;
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

console.log("Running TeleMoon resilience, rate-limit, and streaming tests (H4-H7, H9, M4, M5, M14, L1, L12, L13)...");

await connectDB();

const app = express();
app.use(express.json());
app.use("/api", api);
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const baseUrl = `http://localhost:${server.address().port}/api`;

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
  const chanId = "-100444555666";
  const ent = new Api.Channel({
    id: bigInt("444555666"),
    title: "Resilience Chan",
    accessHash: bigInt("1"),
    date: 1700000000,
    megagroup: false,
    photo: new Api.ChatPhotoEmpty(),
  });

  let sendCount = 0;
  let failOnSendAttempt = -1;
  let nextMsg = 5000;
  const deletedIds = [];

  tg.ready = true;
  tg.channel = ent;
  tg.client = {
    getEntity: async () => ent,
    getInputEntity: async () =>
      new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash }),
    sendFile: async () => {
      sendCount++;
      if (sendCount === failOnSendAttempt) {
        throw new Error("FLOOD_WAIT_1");
      }
      return { id: nextMsg++ };
    },
    getMessages: async (_peer, { ids }) => {
      if (ids.includes(999999)) return [null];
      return ids.map((id) => ({ id, media: { size: 5 } }));
    },
    iterDownload: async function* () {
      yield Buffer.from("hello");
    },
    deleteMessages: async (_peer, ids) => {
      deletedIds.push(...ids);
    },
  };

  // Setup owner + admin + API key
  const sRes = await req("POST", "/auth/signup", { handle: `resil_${suf}`, password: "password123!" });
  assert.equal(sRes.status, 201);
  const userId = sRes.data.user.id;
  await User.updateOne({ id: userId }, { $set: { is_admin: true, channel_id: chanId } });
  const tok = (await req("POST", "/auth/login", { handle: `resil_${suf}`, password: "password123!" })).data.token;
  const authHdr = { Authorization: `Bearer ${tok}` };

  const keyRes = await req("POST", "/api-keys", { name: "ResilKey" }, authHdr);
  assert.equal(keyRes.status, 201);
  const rawKey = keyRes.data.rawKey;
  const keyId = keyRes.data.apiKey.id;

  // H7: Generated drop code is >= 8 chars
  const autoCode = await generateDropCode();
  assert.ok(autoCode.length >= 8, `Expected >=8 char drop code, got ${autoCode}`);

  // M5: Concurrent resolveFolderPathUnderRoot creates exactly one folder per path segment
  const { node: rootSub } = await createFolderNode({ parentId: "root", name: `Root_${suf}`, ownerId: userId });
  const concurrentIds = await Promise.all(
    Array.from({ length: 6 }, () =>
      resolveFolderPathUnderRoot({ rootFolderId: rootSub.id, folderPath: "Clients/Acme/2026", ownerId: userId })
    )
  );
  assert.equal(new Set(concurrentIds).size, 1, "M5: All concurrent calls resolve the same folder ID");

  // H4/H5: Upload session with 2 storage chunks (temporarily lower cfg.chunkBytes = 1024 to test multi-chunk resume)
  const origChunkBytes = cfg.chunkBytes;
  const origUploadPartBytes = cfg.uploadPartBytes;
  const origDirectMax = cfg.directUploadMaxBytes;
  const origRpm = cfg.apiKeyRateLimitRpm;
  cfg.chunkBytes = 1024;
  cfg.uploadPartBytes = 1024;
  try {
    const partA = Buffer.alloc(1024, 0x41);
    const partB = Buffer.alloc(512, 0x42);
    const sessInit = await req(
      "POST",
      "/v1/upload-sessions",
      { name: "two_chunks.bin", size: partA.length + partB.length },
      { Authorization: `Bearer ${rawKey}` }
    );
    assert.equal(sessInit.status, 201);
    const { sessionId, ticket } = sessInit.data;

    assert.equal(
      (await req("PUT", `/v1/upload-sessions/${sessionId}/parts/0`, partA, { "X-Upload-Ticket": ticket, "X-Part-SHA256": sha256(partA) })).status,
      200
    );
    assert.equal(
      (await req("PUT", `/v1/upload-sessions/${sessionId}/parts/1`, partB, { "X-Upload-Ticket": ticket, "X-Part-SHA256": sha256(partB) })).status,
      200
    );

    // Force failure on 4th Telegram attempt (after 3 retries on chunk 1; chunk 0 succeeded on sendCount 1)
    sendCount = 0;
    failOnSendAttempt = 999; // first test chunk 0 succeeds, fail chunk 1 explicitly across all retries
    tg.client.sendFile = async () => {
      sendCount++;
      if (sendCount >= 2) throw new Error("PERMANENT_TEMP_NET_ERR");
      return { id: nextMsg++ };
    };
    const compFail = await req("POST", `/v1/upload-sessions/${sessionId}/complete`, {}, { "X-Upload-Ticket": ticket });
    assert.equal(compFail.status, 500);
    const failedSess = await UploadSession.findOne({ id: sessionId }).lean();
    assert.equal(failedSess.status, "failed");
    assert.equal(failedSess.sent_chunks.length, 1, "H5: chunk 0 msg_id preserved across failure");
    const preservedMsgId = failedSess.sent_chunks[0].msg_id;

    // Now restore Telegram sendFile and retry /complete -> must succeed with only 1 new sendFile call (for chunk 1)!
    sendCount = 0;
    tg.client.sendFile = async () => {
      sendCount++;
      return { id: nextMsg++ };
    };
    const compOk = await req("POST", `/v1/upload-sessions/${sessionId}/complete`, {}, { "X-Upload-Ticket": ticket });
    assert.equal(compOk.status, 200);
    assert.equal(sendCount, 1, "H5: Retry /complete skipped already-sent chunk 0 and only uploaded chunk 1");
    assert.ok(!deletedIds.includes(preservedMsgId), "H5: Preserved chunk 0 was NOT deleted");

    // Finalizing: missing parts are reported before 202, polling cannot hide a crash, one run at a time
    {
      const mk = async (name) => {
        const r = await req("POST", "/v1/upload-sessions", { name, size: 1536 }, { Authorization: `Bearer ${rawKey}` });
        assert.equal(r.status, 201);
        return { url: `/v1/upload-sessions/${r.data.sessionId}`, id: r.data.sessionId, t: { "X-Upload-Ticket": r.data.ticket } };
      };
      const putPart = (x, i, buf) => req("PUT", `${x.url}/parts/${i}`, buf, { ...x.t, "X-Part-SHA256": sha256(buf) });
      const waitFor = async (x, status) => {
        for (let i = 0; i < 200; i++) {
          const g = (await req("GET", x.url, null, x.t)).data;
          if (g.status === status) return g;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`session never became ${status}`);
      };
      const A = Buffer.alloc(1024, 0x51);
      const B = Buffer.alloc(512, 0x52);
      const async = { Prefer: "respond-async" };

      const f1 = await mk("fin1.bin");
      await putPart(f1, 0, A);
      const early = await req("POST", `${f1.url}/complete`, {}, { ...f1.t, ...async });
      assert.equal(early.status, 400);
      assert.deepEqual(early.data.missing, [1]);
      await putPart(f1, 1, B);

      let open;
      const gate = new Promise((r) => { open = r; });
      let sends = 0;
      tg.client.sendFile = async () => { sends++; await gate; return { id: nextMsg++ }; };
      assert.equal((await req("POST", `${f1.url}/complete`, {}, { ...f1.t, ...async })).status, 202);
      // Looks stale (slow Telegram), yet it is running here: cleanup, polling and /complete leave it alone
      while (sends === 0) await new Promise((r) => setTimeout(r, 10));
      await UploadSession.updateOne({ id: f1.id }, { $set: { updated_at: now() - 60 * 60_000 } });
      await cleanupAbandonedUploadSessions();
      assert.equal((await req("POST", `${f1.url}/complete`, {}, f1.t)).status, 202);
      assert.equal((await req("GET", f1.url, null, f1.t)).data.status, "finalizing");
      open();
      const ok1 = await waitFor(f1, "completed");
      assert.equal(sends, 2, "each chunk sent once");
      assert.equal(await Node.countDocuments({ name: "fin1.bin", owner_id: userId }), 1);
      assert.ok(ok1.file.id);

      // Crash: no runner, old heartbeat. Fresh heartbeat = someone is working; polling does not refresh it.
      const f2 = await mk("fin2.bin");
      await putPart(f2, 0, Buffer.alloc(1024, 0x61));
      await putPart(f2, 1, Buffer.alloc(512, 0x62));
      const beat = now() - 60_000;
      await UploadSession.updateOne({ id: f2.id }, { $set: { status: "finalizing", updated_at: beat } });
      assert.equal((await req("GET", f2.url, null, f2.t)).data.status, "finalizing");
      assert.equal((await UploadSession.findOne({ id: f2.id }).lean()).updated_at, beat);
      await UploadSession.updateOne({ id: f2.id }, { $set: { updated_at: now() - 6 * 60_000 } });
      assert.equal((await req("GET", f2.url, null, f2.t)).data.status, "failed");

      // Failure after the file was stored: the retry finishes that file instead of storing a second one
      const { VideoJob } = await import("../src/db.js");
      const f3 = await mk("fin3.mp4");
      await putPart(f3, 0, Buffer.alloc(1024, 0x71));
      await putPart(f3, 1, Buffer.alloc(512, 0x72));
      const realFind = VideoJob.findOneAndUpdate;
      VideoJob.findOneAndUpdate = () => { throw new Error("DB_BLIP"); };
      await req("POST", `${f3.url}/complete`, {}, { ...f3.t, ...async });
      const bad3 = await waitFor(f3, "failed");
      assert.match(bad3.error, /DB_BLIP/);
      VideoJob.findOneAndUpdate = realFind;
      assert.equal((await req("POST", `${f3.url}/complete`, {}, f3.t)).status, 200);
      assert.equal(await Node.countDocuments({ name: /^fin3/, owner_id: userId }), 1);
      await VideoJob.deleteMany({ user_id: userId });
    }

    // H9: Stale session (>30m inactive) does not count toward active concurrent sessions
    const staleSid = `sess_stale_${suf}`;
    await new UploadSession({
      id: staleSid,
      api_key_id: keyId,
      user_id: userId,
      folder_id: "root",
      name: "stale.bin",
      size: 100,
      part_size: 1024,
      total_parts: 1,
      ticket_hash: sha256(Buffer.from(`t_${suf}`)),
      ticket_expires_at: now() + 3600_000,
      expires_at: now() + 3600_000,
      status: "active",
      created_at: now() - 40 * 60_000,
      updated_at: now() - 40 * 60_000,
    }).save();
    assert.equal(await countActiveSessionsForKey(keyId), 0, "H9: >30m idle session not counted active");

    // L1: Old normal Upload (>24h) is cleaned up by cleanupAbandonedUploadSessions
    const oldUpId = `up_old_${suf}`;
    await new Upload({
      id: oldUpId,
      name: "abandoned.bin",
      parent_id: "root",
      size: 10,
      chunk_size: 1024,
      user_id: userId,
      created_at: now() - 25 * 3600_000,
    }).save();
    await new UploadPart({ upload_id: oldUpId, idx: 0, msg_id: 8881, size: 10, channel_id: chanId }).save();
    await cleanupAbandonedUploadSessions();
    assert.equal(await Upload.findOne({ id: oldUpId }).lean(), null, "L1: Old Upload purged");
    assert.ok(deletedIds.includes(8881), "L1: Old UploadPart Telegram msg deleted");

    // M4: Multi-part normal upload never creates verified: true blob from unverified client hash
    const mpInit = await req(
      "POST",
      "/uploads",
      { name: "multi.bin", size: 1500, mime: "application/octet-stream", parentId: "root", hash: "f".repeat(64) },
      authHdr
    );
    assert.equal(mpInit.status, 200);
    await req("PUT", `/uploads/${mpInit.data.id}/parts/0`, Buffer.alloc(1024, 1), authHdr);
    await req("PUT", `/uploads/${mpInit.data.id}/parts/1`, Buffer.alloc(476, 2), authHdr);
    const mpComp = await req("POST", `/uploads/${mpInit.data.id}/complete`, {}, authHdr);
    assert.equal(mpComp.status, 200);
    const mpBlob = await Blob.findOne({ id: mpComp.data.blob_id }).lean();
    assert.equal(mpBlob.verified, false, "M4: Unverified multi-part client hash not trusted for dedup");

    // L12: Missing TG msg at byte 0 returns 502 JSON cleanly
    const { node: badNode } = await createFileNode({
      parentId: "root",
      name: "missing.bin",
      size: 5,
      mime: "application/octet-stream",
      ownerId: userId,
      parts: [{ msg_id: 999999, size: 5, channel_id: chanId }],
    });
    const badDl = await req("GET", `/files/${badNode.id}/content`, null, authHdr);
    assert.equal(badDl.status, 502, "L12: Byte-0 error returns 502 JSON instead of 200");

    // L13: Oversize direct upload returns 413 cleanly
    cfg.directUploadMaxBytes = 32;
    const oversizeRes = await req("POST", "/v1/upload", Buffer.alloc(64, 0x78), {
      Authorization: `Bearer ${rawKey}`,
      "X-File-Name": "too_big.bin",
    });
    assert.equal(oversizeRes.status, 413, "L13: Oversize direct upload cleanly returns 413");

    // M14: Status polling GET /v1/files/:id does not hit upload RPM limit
    cfg.apiKeyRateLimitRpm = 2;
    resetRateLimitsForTests();
    for (let i = 0; i < 4; i++) {
      const poll = await req("GET", `/v1/files/${compOk.data.file.id}`, null, {
        Authorization: `Bearer ${rawKey}`,
      });
      assert.equal(poll.status, 200, `M14: Poll ${i + 1} allowed despite RPM=2`);
    }

    // H7: Brute-force /drop/:code/verify hits 429 rate limit
    resetRateLimitsForTests();
    const dlLink = await createDropLink({ folderId: rootSub.id, ownerId: userId, password: "correct-pin" });
    let got429 = false;
    for (let i = 0; i < 20; i++) {
      const r = await req("POST", `/drop/${dlLink.code}/verify`, { password: `guess-${i}` });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, "H7: /drop/:code/verify enforces IP rate limit (429)");
  } finally {
    cfg.chunkBytes = origChunkBytes;
    cfg.uploadPartBytes = origUploadPartBytes;
    cfg.directUploadMaxBytes = origDirectMax;
    cfg.apiKeyRateLimitRpm = origRpm;
    resetRateLimitsForTests();
  }

  console.log("All TeleMoon resilience, rate-limit, and streaming tests PASSED!");
} catch (err) {
  console.error("Resilience test failed:", err);
  process.exitCode = 1;
} finally {
  server.close();
  process.exit();
}
