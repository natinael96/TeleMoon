import "./_setup.js";
import assert from "node:assert";
import http from "node:http";
import express from "express";
import telegram from "teleproto";
import bigInt from "big-integer";
import { api } from "../src/routes.js";
import { cfg } from "../src/config.js";
import { connectDB, User, createFileNode, createFolderNode, createDropLink, createShare } from "../src/db.js";
import { tg } from "../src/telegram.js";

const { Api } = telegram;

console.log("Running TeleMoon two-user security regression tests (C1-C3, C5, C6, M9)...");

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
  const suf = Math.random().toString(36).slice(2, 8);
  const u1 = await req("POST", "/auth/signup", { handle: `alice_${suf}`, password: "password123!" });
  const u2 = await req("POST", "/auth/signup", { handle: `bob_${suf}`, password: "password123!" });
  assert.equal(u1.status, 201);
  assert.equal(u2.status, 201);
  const aliceId = u1.data.user.id;
  const aliceTok = u1.data.token;
  const bobId = u2.data.user.id;
  const bobTok = u2.data.token;
  await User.updateOne({ id: aliceId }, { $set: { is_admin: true, channel_id: "-100555111222" } });
  await User.updateOne({ id: bobId }, { $set: { is_admin: false } });

  // C1: Bob cannot read, rename, share, restore, delete, or download Alice's files or folders
  const { node: aliceFolder } = await createFolderNode({
    parentId: "root",
    name: `Secret_${suf}`,
    ownerId: aliceId,
  });
  const htmlBuf = Buffer.from("<script>alert(1)</script>");
  const { node: aliceFile } = await createFileNode({
    parentId: aliceFolder.id,
    name: "evil.html",
    size: htmlBuf.length,
    mime: "text/html",
    ownerId: aliceId,
    parts: [{ msg_id: 7771, size: htmlBuf.length }],
  });

  const bobAuth = { Authorization: `Bearer ${bobTok}` };
  assert.equal((await req("GET", `/nodes/${aliceFolder.id}/children`, null, bobAuth)).status, 403);
  assert.equal((await req("PATCH", `/nodes/${aliceFile.id}`, { name: "pwned.txt" }, bobAuth)).status, 403);
  assert.equal((await req("POST", `/nodes/${aliceFile.id}/share`, {}, bobAuth)).status, 403);
  assert.equal((await req("DELETE", `/nodes/${aliceFile.id}`, null, bobAuth)).status, 403);
  assert.equal((await req("POST", `/nodes/${aliceFile.id}/restore`, {}, bobAuth)).status, 403);
  assert.equal((await req("GET", `/nodes/${aliceFile.id}/versions`, null, bobAuth)).status, 403);
  assert.equal((await req("GET", `/files/${aliceFile.id}/content`, null, bobAuth)).status, 403);
  assert.equal((await req("GET", `/folders/${aliceFolder.id}/download`, null, bobAuth)).status, 403);

  // C1: Invite code gate
  cfg.inviteCode = "secret-invite-42";
  try {
    const blocked = await req("POST", "/auth/signup", { handle: `eve_${suf}`, password: "password123!" });
    assert.equal(blocked.status, 403);
    const allowed = await req("POST", "/auth/signup", {
      handle: `eve_${suf}`,
      password: "password123!",
      inviteCode: "secret-invite-42",
    });
    assert.equal(allowed.status, 201);
  } finally {
    cfg.inviteCode = "";
  }

  // C2: Drop ticket cannot be used as a login session
  const drop = await createDropLink({ folderId: aliceFolder.id, ownerId: aliceId });
  const dropInfo = await req("GET", `/drop/${drop.code}`);
  assert.ok(dropInfo.data.ticket);
  assert.equal(
    (await req("GET", "/auth/me", null, { Authorization: `Bearer ${dropInfo.data.ticket}` })).status,
    401
  );
  assert.equal(
    (await req("GET", "/nodes/root/children", null, { Authorization: `Bearer ${dropInfo.data.ticket}` })).status,
    401
  );

  // C3 & M9: Non-admin Bob cannot list dialogs, connect channels, or configure keep-alive
  assert.equal((await req("GET", "/tg/dialogs", null, bobAuth)).status, 403);
  assert.equal((await req("POST", "/tg/connect", { link: "-100123456" }, bobAuth)).status, 403);
  assert.equal((await req("POST", "/user/channel", { channel_id: "-100123456" }, bobAuth)).status, 403);
  assert.equal((await req("GET", "/keep-alive", null, bobAuth)).status, 403);
  assert.equal(
    (await req("POST", "/keep-alive", { url: "http://127.0.0.1:8080/internal" }, bobAuth)).status,
    403
  );
  assert.equal(
    (
      await req(
        "POST",
        "/keep-alive",
        { url: "http://127.0.0.1:8080/internal" },
        { Authorization: `Bearer ${aliceTok}` }
      )
    ).status,
    400
  );

  // C5: Non-string password does not crash server
  const badType = await req("POST", "/auth/signup", { handle: `bad_${suf}`, password: { $ne: "" } });
  assert.equal(badType.status, 400);

  // C6: HTML upload is served with attachment disposition + nosniff + sandbox CSP
  const shareId = await createShare(aliceFile.id);
  const chanEnt = new Api.Channel({
    id: bigInt("555111222"),
    title: "Sec",
    accessHash: bigInt("1"),
    date: 1700000000,
    megagroup: false,
    photo: new Api.ChatPhotoEmpty(),
  });
  tg.ready = true;
  tg.channel = chanEnt;
  tg.client = {
    getEntity: async () => chanEnt,
    getInputEntity: async () =>
      new Api.InputPeerChannel({ channelId: chanEnt.id, accessHash: chanEnt.accessHash }),
    getMessages: async () => [{ id: 7771, media: { size: htmlBuf.length } }],
    iterDownload: async function* () {
      yield htmlBuf;
    },
  };
  const dl = await req("GET", `/share/${shareId}/content`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get("x-content-type-options"), "nosniff");
  assert.match(dl.headers.get("content-security-policy") || "", /sandbox/);
  assert.match(dl.headers.get("content-disposition") || "", /^attachment;/);

  // L5: Short-lived media token works on file content download, rejected on Drive API routes
  const mediaTokRes = await req("GET", "/auth/media-token", null, { Authorization: `Bearer ${aliceTok}` });
  assert.equal(mediaTokRes.status, 200);
  const mediaTok = mediaTokRes.data.mediaToken;
  assert.ok(mediaTok);
  assert.equal(
    (await req("GET", `/nodes/root/children`, null, { Authorization: `Bearer ${mediaTok}` })).status,
    401,
    "L5: Media token rejected on metadata/drive routes"
  );
  assert.equal(
    (await req("HEAD", `/files/${aliceFile.id}/content?t=${encodeURIComponent(mediaTok)}`)).status,
    200,
    "L5: Media token allowed on /files/:id/content"
  );

  // L3: /auth/logout-all increments token_version and invalidates prior session tokens
  assert.equal(
    (await req("POST", "/auth/logout-all", {}, { Authorization: `Bearer ${aliceTok}` })).status,
    200
  );
  assert.equal(
    (await req("GET", "/auth/me", null, { Authorization: `Bearer ${aliceTok}` })).status,
    401,
    "L3: Prior session token invalidated after logout-all"
  );

  console.log("All TeleMoon two-user security regression tests PASSED!");
} catch (err) {
  console.error("Security test failed:", err);
  process.exitCode = 1;
} finally {
  server.close();
  process.exit();
}
