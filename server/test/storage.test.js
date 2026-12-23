import "./_setup.js";
import assert from "node:assert";
import http from "node:http";
import express from "express";
import telegram from "telegram";
import bigInt from "big-integer";
import { api } from "../src/routes.js";
import {
  connectDB, now, uid, User, Node, Chunk, Blob, FileVersion, Share, ApiKeyBlob, VideoJob,
  createFileNode, createShare, revokeShare,
} from "../src/db.js";
import { runBlobGC } from "../src/jobs.js";
import { tg } from "../src/telegram.js";

const { Api } = telegram;

console.log("Running TeleMoon storage regression tests (H1, H2, H3, M3)...");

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
  const chanAId = "-100111222333";
  const chanBId = "-100999888777";
  const entA = new Api.Channel({
    id: bigInt("111222333"),
    title: "Channel A",
    accessHash: bigInt("1"),
    date: 1700000000,
    megagroup: false,
    photo: new Api.ChatPhotoEmpty(),
  });
  const entB = new Api.Channel({
    id: bigInt("999888777"),
    title: "Channel B",
    accessHash: bigInt("2"),
    date: 1700000000,
    megagroup: false,
    photo: new Api.ChatPhotoEmpty(),
  });

  const msgStore = new Map(); // `${channelId}:${msgId}` -> Buffer
  const deletedCalls = []; // [{ channelId, ids }]

  const resolvePeerChanId = (peer) => {
    const raw = peer?.channelId?.toString?.() || peer?.id?.toString?.() || String(peer);
    return raw.startsWith("-100") ? raw : `-100${raw}`;
  };

  tg.ready = true;
  tg.channel = entB;
  tg.client = {
    getEntity: async (ref) => {
      const s = String(ref?.channelId || ref?.id || ref);
      if (s.includes("111222333")) return entA;
      if (s.includes("999888777")) return entB;
      throw new Error(`Unknown channel ${s}`);
    },
    getInputEntity: async (ref) => {
      const s = String(ref);
      if (s.includes("111222333")) {
        return new Api.InputPeerChannel({ channelId: entA.id, accessHash: entA.accessHash });
      }
      if (s.includes("999888777")) {
        return new Api.InputPeerChannel({ channelId: entB.id, accessHash: entB.accessHash });
      }
      throw new Error(`Unknown entity ${s}`);
    },
    getMessages: async (peer, { ids }) => {
      const cid = resolvePeerChanId(peer);
      return ids.map((id) => {
        const buf = msgStore.get(`${cid}:${id}`);
        return buf ? { id, media: { size: buf.length, cid, id } } : null;
      });
    },
    iterDownload: async function* ({ file }) {
      yield msgStore.get(`${file.cid}:${file.id}`);
    },
    deleteMessages: async (peer, ids) => {
      deletedCalls.push({ channelId: resolvePeerChanId(peer), ids: [...ids] });
    },
  };

  const sRes = await req("POST", "/auth/signup", { handle: `store_${suf}`, password: "password123!" });
  assert.equal(sRes.status, 201);
  const ownerId = sRes.data.user.id;
  await User.updateOne({ id: ownerId }, { $set: { is_admin: true } });
  const ownerToken = (
    await req("POST", "/auth/login", { handle: `store_${suf}`, password: "password123!" })
  ).data.token;
  const authHdr = { Authorization: `Bearer ${ownerToken}` };

  // Link channel A first
  assert.equal((await req("POST", "/user/channel", { channel_id: chanAId }, authHdr)).status, 200);

  // H1: Upload v1 on Channel A
  const v1Bytes = Buffer.from("version-one-on-channel-A");
  msgStore.set(`${chanAId}:101`, v1Bytes);
  const { node: f1 } = await createFileNode({
    parentId: "root",
    name: "doc.txt",
    size: v1Bytes.length,
    mime: "text/plain",
    ownerId,
    parts: [{ msg_id: 101, size: v1Bytes.length, channel_id: chanAId }],
  });
  const chunkV1 = await Chunk.findOne({ file_id: f1.id, idx: 0 }).lean();
  assert.equal(chunkV1.channel_id, chanAId);

  // Switch user to Channel B
  assert.equal((await req("POST", "/user/channel", { channel_id: chanBId }, authHdr)).status, 200);

  // File uploaded on Channel A MUST still stream from Channel A
  const dlA = await req("GET", `/files/${f1.id}/content`, null, authHdr);
  assert.equal(dlA.status, 200);
  assert.equal(dlA.text, v1Bytes.toString());

  // M3: Overwrite f1 with v2 on Channel B, and verify v1 version still reads from Channel A!
  const v2Bytes = Buffer.from("version-two-on-channel-B-updated");
  msgStore.set(`${chanBId}:202`, v2Bytes);
  await createFileNode({
    parentId: "root",
    name: "doc.txt",
    size: v2Bytes.length,
    mime: "text/plain",
    ownerId,
    parts: [{ msg_id: 202, size: v2Bytes.length, channel_id: chanBId }],
    replaceNodeId: f1.id,
  });

  const dlV2 = await req("GET", `/files/${f1.id}/content`, null, authHdr);
  assert.equal(dlV2.status, 200);
  assert.equal(dlV2.text, v2Bytes.toString());

  const dlV1 = await req("GET", `/nodes/${f1.id}/versions/1/content`, null, authHdr);
  assert.equal(dlV1.status, 200);
  assert.equal(dlV1.text, v1Bytes.toString(), "M3: Old FileVersion chunks must remain readable");

  // H1 size corruption guard
  await Chunk.updateOne({ file_id: f1.id, idx: 0 }, { $set: { size: v2Bytes.length - 5 } });
  const badSizeRes = await req("GET", `/files/${f1.id}/content`, null, authHdr);
  assert.equal(badSizeRes.status, 502, "H1: Mismatched chunk sum fails with 502");
  await Chunk.updateOne({ file_id: f1.id, idx: 0 }, { $set: { size: v2Bytes.length } });

  // H2: Deleting file & aging 31 days purges FileVersion, ApiKeyBlob, Share, Chunk, Blob, and calls deleteMessages per channel!
  const f1ShareId = await createShare(f1.id);
  const f1Fresh = await Node.findOne({ id: f1.id }).lean();
  await new ApiKeyBlob({
    api_key_id: `k_${suf}`,
    user_id: ownerId,
    sha256: "a".repeat(64),
    size: v2Bytes.length,
    blob_id: f1Fresh.blob_id,
    created_at: now(),
  }).save();

  assert.equal((await req("DELETE", `/nodes/${f1.id}`, null, authHdr)).status, 200);
  assert.equal((await Share.findOne({ id: f1ShareId }).lean()).revoked_at > 0, true);

  const oldTs = now() - 31 * 24 * 60 * 60 * 1000;
  await Node.updateOne({ id: f1.id }, { $set: { deleted_at: oldTs } });
  // Also age v1 blob so both v1 and v2 blobs get collected cleanly
  const vers = await FileVersion.find({ node_id: f1.id }).lean();
  await Blob.updateMany(
    { id: { $in: vers.map((v) => v.blob_id) } },
    { $set: { unreferenced_at: oldTs } }
  );

  const gcRes = await runBlobGC({ graceDays: 30 });
  assert.ok(gcRes.deletedBlobs >= 2, `Expected >=2 blobs collected, got ${gcRes.deletedBlobs}`);
  assert.equal(await Node.findOne({ id: f1.id }).lean(), null);
  assert.equal(await FileVersion.countDocuments({ node_id: f1.id }), 0);
  assert.equal(await ApiKeyBlob.countDocuments({ blob_id: f1Fresh.blob_id }), 0);
  assert.equal(await Share.countDocuments({ file_id: f1.id }), 0);

  const delA = deletedCalls.filter((c) => c.channelId === chanAId).flatMap((c) => c.ids);
  const delB = deletedCalls.filter((c) => c.channelId === chanBId).flatMap((c) => c.ids);
  assert.ok(delA.includes(101), "H2: msg 101 deleted from Channel A");
  assert.ok(delB.includes(202), "H2: msg 202 deleted from Channel B");

  // H3: Derived video poster & parts cascade revokeShare & trashNode
  msgStore.set(`${chanBId}:301`, Buffer.from("src-video"));
  msgStore.set(`${chanBId}:302`, Buffer.from("poster"));
  msgStore.set(`${chanBId}:303`, Buffer.from("mp4-part"));

  const { node: srcVid } = await createFileNode({
    parentId: "root",
    name: "clip.mp4",
    size: 9,
    mime: "video/mp4",
    ownerId,
    parts: [{ msg_id: 301, size: 9, channel_id: chanBId }],
  });
  const { node: posterNode } = await createFileNode({
    parentId: "__processed__",
    name: `${uid()}_poster.jpg`,
    size: 6,
    mime: "image/jpeg",
    ownerId,
    parts: [{ msg_id: 302, size: 6, channel_id: chanBId }],
    hidden: true,
    sourceFileId: srcVid.id,
  });
  const { node: partNode } = await createFileNode({
    parentId: "__processed__",
    name: `${uid()}_clip.mp4`,
    size: 8,
    mime: "video/mp4",
    ownerId,
    parts: [{ msg_id: 303, size: 8, channel_id: chanBId }],
    hidden: true,
    sourceFileId: srcVid.id,
  });
  await new VideoJob({
    id: `vj_${suf}`,
    file_id: srcVid.id,
    user_id: ownerId,
    source_size: 9,
    status: "done",
    poster: { file_id: posterNode.id, share_id: null, filename: "poster.jpg", size: 6 },
    parts: [{ idx: 0, file_id: partNode.id, share_id: null, filename: "clip.mp4", size: 8 }],
    created_at: now(),
    updated_at: now(),
  }).save();

  const srcShare = await createShare(srcVid.id);
  const posterShare = await createShare(posterNode.id);
  const partShare = await createShare(partNode.id);

  const rev = await revokeShare(srcShare, ownerId);
  assert.equal(rev.ok, true);
  assert.equal((await req("GET", `/share/${posterShare}/content`)).status, 404, "H3: poster share revoked");
  assert.equal((await req("GET", `/share/${partShare}/content`)).status, 404, "H3: part share revoked");

  // Fresh shares + DELETE source node must also trash derived nodes and revoke their shares
  const pShare2 = await createShare(partNode.id);
  assert.equal((await req("DELETE", `/nodes/${srcVid.id}`, null, authHdr)).status, 200);
  assert.equal((await req("GET", `/share/${pShare2}/content`)).status, 404, "H3: deleting source revokes part share");
  assert.ok((await Node.findOne({ id: partNode.id }).lean()).deleted_at, "H3: deleting source trashes part node");

  console.log("All TeleMoon storage regression tests PASSED!");
} catch (err) {
  console.error("Storage test failed:", err);
  process.exitCode = 1;
} finally {
  server.close();
  process.exit();
}
