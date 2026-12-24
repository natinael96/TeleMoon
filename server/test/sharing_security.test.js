import "./_setup.js";
import assert from "node:assert";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import express from "express";
import mongoose from "mongoose";
import telegram from "teleproto";
import bigInt from "big-integer";
import { api, shortLinks } from "../src/routes.js";
import { cfg } from "../src/config.js";
import { resetRateLimitsForTests } from "../src/auth.js";
import { importTiming, resumeImports } from "../src/channel-import.js";
import {
  Activity, Blob as StoredBlob, Chunk, FileVersion, Grant, ImportJob, MessageKey, Node, PasswordReset, TgLink, User, VideoJob,
  connectDB, createFileNode, now,
} from "../src/db.js";
import { runBlobGC } from "../src/jobs.js";
import { indexPost, tg } from "../src/telegram.js";
import { onLinkUpdate } from "../src/telegram-link.js";

const { Api } = telegram;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn) {
  for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await sleep(25); }
  throw new Error(`timed out: ${what}`);
}

console.log("Running TeleMoon sharing, reset, encryption, activity and import tests...");
await connectDB();
await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
const app = express();
app.use(express.json());
app.use("/api", api);
app.use("/s", shortLinks);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, r));
const origin = `http://localhost:${server.address().port}`;

async function req(method, url, { as, body, headers = {}, redirect = "follow" } = {}) {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(`${origin}/api${url}`, {
    method, redirect,
    headers: { ...(body && !raw && typeof body !== "string" ? { "Content-Type": "application/json" } : {}), ...(as ? { Authorization: `Bearer ${as.token}` } : {}), ...headers },
    body: body ? (raw || typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString()); } catch {}
  return { status: res.status, data, buf, headers: res.headers };
}

/* ---- an in-memory Telegram ---- */
const channel = new Api.Channel({ id: bigInt("888222111"), title: "Share", accessHash: bigInt("1"), date: 1700000000, megagroup: false, photo: new Api.ChatPhotoEmpty() });
const messages = new Map(); // id -> { bytes, caption, name, post }
const said = [];
let nextId = 1000;
let floods = 0;
const asked = [];
Object.assign(tg, {
  ready: true, mode: "bot", botUsername: "moon_test_bot", botId: "42", channel,
  client: {
    getEntity: async () => channel,
    getInputEntity: async (x) => x,
    sendFile: async (_t, o) => {
      const id = nextId++;
      messages.set(id, { bytes: await fsp.readFile(o.file), caption: o.caption, name: o.attributes.find((a) => a.fileName)?.fileName });
      return { id };
    },
    getMessages: async (_p, { ids }) => {
      if (ids.length > 1) {
        asked.push(ids.length);
        if (floods-- > 0) throw Object.assign(new Error("FLOOD"), { seconds: 0.01 - 1 + 1 });
      }
      return ids.map((id) => {
        const m = messages.get(id);
        return m ? { id, message: m.caption, media: m.media || { id } } : undefined;
      });
    },
    iterDownload: async function* (file, { offset }) {
      const all = messages.get(file.id).bytes.subarray(Number(offset));
      for (let i = 0; i < all.length; i += 5000) yield all.subarray(i, i + 5000); // pieces that are not whole cipher blocks
    },
    sendMessage: async (to, o) => { said.push({ to: String(to?.userId ?? to), text: o.message }); return { id: nextId++ }; },
    invoke: async () => ({ participant: new Api.ChannelParticipantCreator({ userId: bigInt(1), adminRights: new Api.ChatAdminRights({}) }) }),
    deleteMessages: async (_p, ids) => { ids.forEach((id) => messages.delete(id)); },
  },
});
cfg.uploadPartBytes = 8 * 1024;
cfg.chunkBytes = 24 * 1024;
importTiming.pauseMs = 1;

const suf = String(now()).slice(-8);
async function person(name) {
  const handle = `${name}_${suf}`;
  const { data, status } = await req("POST", "/auth/signup", { body: { handle, password: "secret123" } });
  assert.equal(status, 201);
  await User.updateOne({ id: data.user.id }, { $set: { channel_id: "-100888222111" } });
  resetRateLimitsForTests();
  return { ...data.user, handle, token: data.token };
}
async function put(as, parentId, name, bytes, extra = {}) {
  const up = await req("POST", "/uploads", { as, body: { name, size: bytes.length, parentId, mime: "application/pdf", ...extra } });
  if (up.status !== 200 || up.data.dedup) return up;
  for (let i = 0; i * up.data.chunkSize < bytes.length; i++) {
    const p = await req("PUT", `/uploads/${up.data.id}/parts/${i}`, { as, body: bytes.subarray(i * up.data.chunkSize, (i + 1) * up.data.chunkSize) });
    if (p.status !== 200) return p;
  }
  return req("POST", `/uploads/${up.data.id}/complete`, { as, body: {} });
}
const folder = async (as, parentId, name) => (await req("POST", "/folders", { as, body: { parentId, name } })).data;
const get = (as, id, headers) => req("GET", `/files/${id}/content`, { as, headers });
const fromTelegram = (uid, text) =>
  onLinkUpdate({ className: "UpdateNewMessage", message: { className: "Message", peerId: new Api.PeerUser({ userId: bigInt(uid) }), message: text } });

let code = 0;
try {
  const [ann, bob, eve] = [await person("ann"), await person("bob"), await person("eve")];

  /* ------------------------------------------------ sharing with people */
  const secret = await folder(ann, "root", "Secret client");
  const work = await folder(ann, secret.id, "Work");
  const inner = await folder(ann, work.id, "Inner");
  const bytes = crypto.randomBytes(60 * 1024 + 7);
  const file = (await put(ann, inner.id, "plan.pdf", bytes)).data;
  const priv = crypto.randomBytes(9000);
  const privFile = (await put(ann, secret.id, "private.pdf", priv)).data;

  for (const url of [`/nodes/${work.id}/children`, `/files/${file.id}/content`, `/files/${file.id}/segments`, `/folders/${work.id}/download`]) {
    assert.equal((await req("GET", url, { as: bob })).status, 403, `no access before sharing: ${url}`);
  }
  assert.equal((await req("PUT", `/nodes/${work.id}/people`, { as: bob, body: { handle: bob.handle, role: "editor" } })).status, 403, "nobody shares with themselves");
  assert.equal((await req("PUT", `/nodes/${work.id}/people`, { as: ann, body: { handle: "nobody_here_x", role: "viewer" } })).status, 404);
  assert.equal((await req("PUT", `/nodes/${work.id}/people`, { as: ann, body: { handle: ann.handle, role: "viewer" } })).status, 400);
  assert.equal((await req("PUT", `/nodes/${work.id}/people`, { as: ann, body: { handle: bob.handle, role: "owner" } })).status, 400);
  assert.equal((await req("PUT", `/nodes/${file.id}/people`, { as: ann, body: { handle: bob.handle, role: "editor" } })).status, 400);
  assert.equal((await req("PUT", `/nodes/root/people`, { as: ann, body: { handle: bob.handle, role: "viewer" } })).status, 403);
  let r = await req("PUT", `/nodes/${work.id}/people`, { as: ann, body: { handle: `@${bob.handle.toUpperCase()}`, role: "viewer" } });
  assert.deepEqual(r.data.people.map((p) => [p.handle, p.role]), [[bob.handle, "viewer"]]);

  // Viewer: sees the shared folder and what is in it, nothing above or beside it.
  r = await req("GET", "/shared", { as: bob });
  assert.deepEqual(r.data.shared.map((s) => [s.id, s.role, s.owner]), [[work.id, "viewer", ann.handle]]);
  r = await req("GET", `/nodes/${inner.id}/children`, { as: bob });
  assert.equal(r.data.role, "viewer");
  assert.deepEqual(r.data.breadcrumb.map((b) => b.name), ["Work", "Inner"]);
  assert.ok(!r.buf.toString().includes("Secret client"), "names above the shared folder stay private");
  assert.equal(r.data.children[0].id, file.id);
  assert.equal(sha((await get(bob, file.id)).buf), sha(bytes));
  assert.equal((await req("GET", `/folders/${work.id}/download`, { as: bob })).status, 200);
  assert.equal((await get(bob, privFile.id)).status, 403);
  assert.equal((await req("GET", `/nodes/${secret.id}/children`, { as: bob })).status, 403);
  assert.equal((await get(eve, file.id)).status, 403);
  const viewerMayNot = [
    ["POST", "/folders", { parentId: work.id, name: "x" }], ["PATCH", `/nodes/${file.id}`, { name: "x.pdf" }], ["DELETE", `/nodes/${file.id}`],
    ["POST", "/uploads", { name: "a", size: 5, parentId: work.id }], ["POST", `/nodes/${file.id}/share`, {}], ["GET", `/nodes/${work.id}/sharing`],
    ["POST", `/files/${file.id}/segments`, {}], ["GET", `/nodes/${file.id}/versions`], ["GET", `/files/${file.id}/content?version=1`],
    ["POST", `/folders/${work.id}/drop-links`, {}], ["GET", `/folders/tree?within=${work.id}`], ["POST", `/nodes/${file.id}/restore`, {}], ["DELETE", `/trash/${file.id}`],
    ["POST", `/folders/${work.id}/auto-organize`, {}],
  ];
  for (const [m, url, body] of viewerMayNot) {
    r = await req(m, url, { as: bob, body });
    assert.ok([400, 403].includes(r.status), `viewer: ${m} ${url} gave ${r.status}`);
  }
  assert.equal((await req("POST", "/nodes/move", { as: bob, body: { ids: [file.id], targetParentId: work.id } })).status, 403);
  assert.equal((await Node.findOne({ id: file.id }).lean()).parent_id, inner.id);

  // Editor: works inside the folder, for the owner's drive.
  await req("PUT", `/nodes/${work.id}/people`, { as: ann, body: { handle: bob.handle, role: "editor" } });
  assert.equal(await Grant.countDocuments({ node_id: work.id }), 1, "changing the role does not add a second row");
  const made = await req("POST", "/folders", { as: bob, body: { parentId: work.id, name: "From Bob" } });
  assert.equal(made.status, 200);
  assert.equal(made.data.owner_id, ann.id);
  const bobBytes = crypto.randomBytes(30 * 1024);
  const bobFile = await put(bob, made.data.id, "bob.pdf", bobBytes);
  assert.equal(bobFile.status, 200);
  assert.equal(bobFile.data.owner_id, ann.id);
  assert.equal(sha((await get(ann, bobFile.data.id)).buf), sha(bobBytes));
  assert.equal((await req("PATCH", `/nodes/${bobFile.data.id}`, { as: bob, body: { name: "bob2.pdf" } })).data.name, "bob2.pdf");
  assert.equal((await req("PATCH", `/nodes/${bobFile.data.id}`, { as: bob, body: { parentId: inner.id } })).data.parent_id, inner.id);
  r = await req("GET", `/folders/tree?within=${inner.id}`, { as: bob });
  assert.deepEqual(r.data.folders.map((f) => f.name).sort(), ["From Bob", "Inner", "Work"]);
  assert.ok(!r.buf.toString().includes(secret.id), "the tree does not name the parent of the shared folder");
  const v2 = crypto.randomBytes(1000);
  r = await put(bob, inner.id, "ignored", v2, { replaceNodeId: bobFile.data.id });
  assert.equal(r.data.version, bobFile.data.version + 3, "rename, move, new version");

  // …but not beyond it.
  for (const [m, url, body, want] of [
    ["PATCH", `/nodes/${work.id}`, { name: "Mine" }, 403], ["DELETE", `/nodes/${work.id}`, undefined, 403], ["PATCH", `/nodes/${work.id}`, { parentId: inner.id }, 403],
    ["PATCH", `/nodes/${file.id}`, { parentId: "root" }, 400], ["PATCH", `/nodes/${file.id}`, { parentId: secret.id }, 403],
    ["PATCH", `/nodes/${privFile.id}`, { parentId: work.id }, 403], ["POST", "/uploads", { name: "x", size: 5, parentId: work.id, replaceNodeId: privFile.id }, 403],
    ["POST", `/nodes/${file.id}/share`, {}, 403], ["PUT", `/nodes/${work.id}/people`, { handle: eve.handle }, 403],
  ]) {
    r = await req(m, url, { as: bob, body });
    assert.equal(r.status, want, `editor: ${m} ${url} ${JSON.stringify(body)}`);
  }
  await req("POST", "/nodes/move", { as: bob, body: { ids: [work.id, privFile.id], targetParentId: inner.id } });
  assert.equal((await Node.findOne({ id: privFile.id }).lean()).parent_id, secret.id);
  assert.equal((await Node.findOne({ id: work.id }).lean()).parent_id, secret.id);

  // Knowing the hash of a private file is not a way to get it.
  r = await req("POST", "/uploads", { as: bob, body: { name: "stolen.pdf", size: priv.length, hash: sha(priv), parentId: work.id } });
  assert.equal(r.status, 200);
  assert.ok(!r.data.dedup);
  r = await req("POST", "/uploads", { as: ann, body: { name: "again.pdf", size: priv.length, hash: sha(priv), parentId: secret.id } });
  assert.equal(r.data.dedup, true, "the owner still gets the shortcut");

  // A view-only folder above an editable one: rights begin at the editable one.
  await req("PUT", `/nodes/${work.id}/people`, { as: ann, body: { handle: eve.handle, role: "viewer" } });
  await req("PUT", `/nodes/${inner.id}/people`, { as: ann, body: { handle: eve.handle, role: "editor" } });
  assert.equal((await req("PATCH", `/nodes/${inner.id}`, { as: eve, body: { name: "x" } })).status, 403);
  assert.equal((await req("POST", "/folders", { as: eve, body: { parentId: work.id, name: "x" } })).status, 403);
  assert.equal((await req("POST", "/folders", { as: eve, body: { parentId: inner.id, name: "ok" } })).status, 200);
  assert.deepEqual((await req("GET", `/nodes/${inner.id}/children`, { as: eve })).data.breadcrumb.map((b) => b.name), ["Work", "Inner"]);

  // Playable parts follow the video they were made from.
  const vid = (await put(ann, work.id, "film.pdf", crypto.randomBytes(500))).data;
  const seg = (await createFileNode({ parentId: "__processed__", name: "seg", size: 500, ownerId: ann.id, blobId: vid.blob_id, hidden: true, sourceFileId: vid.id })).node;
  assert.equal((await get(bob, seg.id)).status, 200);
  await new VideoJob({ id: `j${suf}`, file_id: vid.id, user_id: ann.id, source_size: 500, status: "done", parts: [{ idx: 0, file_id: seg.id }], created_at: 1, updated_at: 1 }).save();

  // Access ends at once, also for an upload that is under way.
  const open = await req("POST", "/uploads", { as: bob, body: { name: "late", size: 10, parentId: work.id } });
  await req("DELETE", `/nodes/${work.id}/people/${bob.handle}`, { as: ann });
  assert.equal((await req("PUT", `/uploads/${open.data.id}/parts/0`, { as: bob, body: Buffer.alloc(10) })).status, 403);
  assert.equal((await get(bob, file.id)).status, 403);
  assert.equal((await get(bob, seg.id)).status, 403);
  assert.deepEqual((await req("GET", "/shared", { as: bob })).data.shared, []);
  assert.equal((await req("DELETE", `/shared/${work.id}`, { as: eve })).status, 200, "a guest can leave");

  /* ------------------------------------------------------------- trash */
  await req("DELETE", `/nodes/${work.id}`, { as: ann });
  assert.equal((await req("GET", `/nodes/${inner.id}/children`, { as: eve })).status, 404);
  let trash = (await req("GET", "/trash", { as: ann })).data.trash;
  assert.equal(trash.find((t) => t.id === work.id).inside, false);
  assert.equal(trash.find((t) => t.id === inner.id).inside, true);
  assert.equal((await req("POST", `/nodes/${work.id}/restore`, { as: ann, body: {} })).status, 200);
  assert.equal((await Node.findOne({ id: seg.id }).lean()).deleted_at, null, "playable parts come back with their video");
  assert.equal(sha((await get(ann, file.id)).buf), sha(bytes));
  assert.equal((await req("DELETE", `/trash/${file.id}`, { as: ann })).status, 409, "only from the trash");
  const chunkIds = (await Chunk.find({ file_id: file.id }).lean()).map((c) => c.msg_id);
  await req("DELETE", `/nodes/${file.id}`, { as: ann });
  assert.equal((await req("DELETE", `/trash/${file.id}`, { as: bob })).status, 403);
  assert.equal((await req("DELETE", `/trash/${file.id}`, { as: ann })).status, 200);
  assert.ok(chunkIds.length === 3 && chunkIds.every((id) => !messages.has(id)), "messages are gone from Telegram");

  /* ------------------------------------------------------------- links */
  r = await req("POST", `/nodes/${privFile.id}/share`, { as: ann, body: { password: "moonlight", expiresInSec: 3600 } });
  const link = r.data.shareId;
  assert.equal(r.data.link.hasPassword, true);
  assert.equal((await req("GET", `/share/${link}/content`)).status, 401);
  r = await req("GET", `/share/${link}/content`, { headers: { Accept: "text/html" } });
  assert.ok(r.status === 401 && r.buf.toString().includes("<form"));
  const form = { "Content-Type": "application/x-www-form-urlencoded" };
  r = await req("POST", `/share/${link}/unlock`, { body: "password=wrong", headers: { ...form, Accept: "text/html" }, redirect: "manual" });
  assert.equal(r.status, 401);
  r = await req("POST", `/share/${link}/unlock`, { body: "password=moonlight", headers: form, redirect: "manual" });
  assert.equal(r.status, 303);
  const pass = r.headers.get("location").split("k=")[1];
  assert.equal(sha((await req("GET", `/share/${link}/content?k=${pass}`)).buf), sha(priv));
  const other = (await req("POST", `/nodes/${privFile.id}/share`, { as: ann, body: { password: "different" } })).data.shareId;
  assert.equal((await req("GET", `/share/${other}/content?k=${pass}`)).status, 401, "a pass opens one link only");
  assert.equal((await req("GET", `/share/${other}/content?k=${ann.token}`)).status, 401);
  assert.equal((await req("DELETE", `/shares/${link}`, { as: bob })).status, 403);
  assert.equal((await req("GET", `/nodes/${privFile.id}/sharing`, { as: ann })).data.links.length, 2);
  assert.equal((await req("DELETE", `/shares/${link}`, { as: ann })).status, 200);
  assert.equal((await req("GET", `/share/${link}/content?k=${pass}`)).status, 404);

  // Short addresses.
  const share = (as, body, id = privFile.id) => req("POST", `/nodes/${id}/share`, { as, body });
  const short = (c) => fetch(`${origin}/s/${c}`);
  const plain = (await share(ann, {})).data.link;
  assert.match(plain.code, /^[a-z2-9]{7}$/);
  r = await short(plain.code.toUpperCase());
  assert.equal(sha(Buffer.from(await r.arrayBuffer())), sha(priv));
  const num = String(suf).slice(-4);
  assert.equal((await share(ann, { code: num })).status, 400, "a guessable address needs a password");
  assert.equal((await share(ann, { code: "2026-12-24" })).status, 400);
  assert.equal((await share(ann, { code: "../x", password: "moonlight" })).status, 400);
  const nice = await share(ann, { code: num, password: "moonlight" });
  assert.equal(nice.data.link.code, num);
  assert.equal((await short(num)).status, 401, "the short address asks for the password too");
  const bobOwn = (await put(bob, "root", "bobs.pdf", crypto.randomBytes(50))).data;
  assert.equal((await share(bob, { code: num, password: "moonlight" }, bobOwn.id)).status, 409);
  await req("DELETE", `/shares/${nice.data.shareId}`, { as: ann });
  assert.equal((await short(num)).status, 404);
  assert.equal((await share(bob, { code: num, password: "moonlight" }, bobOwn.id)).status, 409, "old addresses never lead to someone else's file");
  assert.equal((await share(ann, { code: num, password: "moonlight" })).status, 200, "the owner may use it again");
  assert.equal((await short("nothing-here")).status, 404);

  // A folder link gives that folder as a zip, and nothing about the account behind it.
  const zipLink = (await req("POST", `/nodes/${inner.id}/share`, { as: ann, body: {} })).data.shareId;
  r = await req("GET", `/share/${zipLink}/content`);
  assert.equal(r.status, 200);
  assert.equal(r.buf.subarray(0, 2).toString(), "PK");
  assert.ok(r.buf.includes("bob2.pdf") && !r.buf.includes("private.pdf"));
  assert.equal((await req("POST", "/nodes/root/share", { as: ann, body: {} })).status, 403);

  /* ---------------------------------------------------- password reset */
  resetRateLimitsForTests();
  const forgot = async (handle) => (await req("POST", "/auth/forgot", { body: { handle } })).data;
  const startOf = (f) => new URL(f.url).searchParams.get("start");
  const codeIn = (text) => /\n(\d{8})\n/.exec(text)?.[1];
  const unknown = await forgot("no_such_person");
  const early = await forgot(ann.handle);
  assert.deepEqual(Object.keys(unknown), Object.keys(early), "the page cannot tell whether an account exists");
  said.length = 0;
  await fromTelegram(501, `/start ${startOf(early)}`);
  await fromTelegram(501, `/start ${startOf(unknown)}`);
  assert.equal(said[0].text, said[1].text, "nor can the bot chat");
  assert.ok(!codeIn(said[0].text), "no code before Telegram is confirmed");
  await User.updateOne({ id: ann.id }, { $set: { telegram_id: "666" } });
  await fromTelegram(666, `/start ${startOf(early)}`);
  assert.ok(!codeIn(said.at(-1).text), "an id someone typed in proves nothing");

  // People who connected earlier confirm their Telegram once, with their password.
  assert.equal((await req("POST", "/tg/link", { as: ann, body: { purpose: "reset", password: "nope" } })).status, 403);
  const confirm = await req("POST", "/tg/link", { as: ann, body: { purpose: "reset", password: "secret123" } });
  await fromTelegram(501, `/start ${startOf(confirm.data)}`);
  assert.equal((await req("GET", "/tg/link", { as: ann })).data.state, "done");
  r = await req("GET", "/auth/me", { as: ann });
  assert.equal(r.data.user.can_reset, true);
  assert.ok(!("tg_uid" in r.data.user));
  assert.equal((await User.findOne({ id: ann.id }).lean()).channel_id, "-100888222111", "the channel stays as it was");

  const f = await forgot(ann.handle);
  await fromTelegram(502, `/start ${startOf(f)}`);
  assert.ok(!codeIn(said.at(-1).text), "someone else's Telegram gets no code");
  assert.equal((await req("POST", "/auth/reset", { body: { secret: f.secret, code: "", password: "newpass1" } })).status, 400);
  await fromTelegram(501, `/start ${startOf(f)}`);
  const c = codeIn(said.at(-1).text);
  assert.ok(c);
  assert.equal((await req("POST", "/auth/reset", { body: { secret: unknown.secret, code: c, password: "newpass1" } })).status, 400, "the code needs the page that asked");
  assert.equal((await req("POST", "/auth/reset", { body: { secret: f.secret, code: c, password: "short" } })).status, 400);
  const twice = await Promise.all([1, 2].map(() => req("POST", "/auth/reset", { body: { secret: f.secret, code: c, password: "newpass1" } })));
  assert.deepEqual(twice.map((x) => x.status).sort(), [200, 400], "a code works once");
  assert.equal((await req("GET", "/auth/me", { as: ann })).status, 401, "old sessions end");
  ann.token = twice.find((x) => x.status === 200).data.token;
  assert.equal((await req("GET", "/auth/me", { as: ann })).status, 200);
  assert.equal((await req("POST", "/auth/login", { body: { handle: ann.handle, password: "secret123" } })).status, 401);
  assert.equal((await req("POST", "/auth/login", { body: { handle: ann.handle, password: "newpass1" } })).status, 200);

  const g = await forgot(ann.handle);
  await fromTelegram(501, `/start ${startOf(g)}`);
  for (let i = 0; i < 5; i++) assert.equal((await req("POST", "/auth/reset", { body: { secret: g.secret, code: "00000000x", password: "newpass2" } })).status, 400);
  await fromTelegram(501, `/start ${startOf(g)}`); // a fresh code gives no fresh guesses
  assert.equal((await req("POST", "/auth/reset", { body: { secret: g.secret, code: codeIn(said.at(-1).text), password: "newpass2" } })).status, 400);
  const h = await forgot(ann.handle);
  await fromTelegram(501, `/start ${startOf(h)}`);
  await PasswordReset.updateMany({}, { $set: { expires_at: new Date(Date.now() - 1000) } });
  assert.equal((await req("POST", "/auth/reset", { body: { secret: h.secret, code: codeIn(said.at(-1).text), password: "newpass2" } })).status, 400, "expired");

  /* -------------------------------------------------------- encryption */
  const before = (await Chunk.findOne({ file_id: privFile.id }).lean()).msg_id;
  assert.equal(sha(messages.get(before).bytes), sha(priv), "without a key files are stored as they are");
  cfg.encryptionKeys = ["first-key-0123456789-abcdefghijklmn"];
  const big = crypto.randomBytes(24 * 1024 * 2 + 4321);
  const enc = (await put(ann, "root", "salaries.pdf", big)).data;
  const rows = await Chunk.find({ file_id: enc.id }).sort({ idx: 1 }).lean();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const m = messages.get(row.msg_id);
    assert.equal(m.bytes.length, row.size);
    assert.ok(!big.includes(m.bytes.subarray(0, 32)), "Telegram never sees the content");
    assert.ok(!`${m.caption}${m.name}`.includes("salaries"), "nor the name");
    assert.ok(m.caption.startsWith("tm1;"), "still recognised as our own");
  }
  assert.equal(sha((await get(ann, enc.id)).buf), sha(big));
  for (const [a, b] of [[0, 0], [1, 15], [15, 16], [4095, 4097], [5000, 5001], [24575, 24576], [24000, 50000], [big.length - 1, big.length - 1]]) {
    r = await get(ann, enc.id, { Range: `bytes=${a}-${b}` });
    assert.equal(r.status, 206);
    assert.ok(r.buf.equals(big.subarray(a, b + 1)), `range ${a}-${b}`);
  }
  assert.equal(sha((await get(ann, privFile.id)).buf), sha(priv), "older files still open");
  // Someone who can read the channel posts a copy under their own name: it must not be decrypted for them.
  const copied = nextId++;
  messages.set(copied, { bytes: messages.get(rows[0].msg_id).bytes, caption: "tm1;f=encrypted;p=1/3" });
  const stolen = (await createFileNode({ parentId: "root", name: "copy", size: rows[0].size, ownerId: eve.id, parts: [{ msg_id: copied, size: rows[0].size }] })).node;
  assert.ok(!(await get(eve, stolen.id)).buf.equals(big.subarray(0, rows[0].size)));
  cfg.encryptionKeys = ["second-key-0123456789-abcdefghijklm", cfg.encryptionKeys[0]];
  const v3 = crypto.randomBytes(1000);
  const later = (await put(ann, "root", "later.pdf", v3)).data;
  assert.equal(sha((await get(ann, enc.id)).buf), sha(big), "after changing the key old files still open");
  assert.equal(sha((await get(ann, later.id)).buf), sha(v3));
  const same = (await put(ann, "root", "same.pdf", v2)).data; // already in the channel from before there was a key
  assert.equal(sha((await get(ann, same.id)).buf), sha(v2));
  cfg.encryptionKeys = [cfg.encryptionKeys[0]];
  assert.equal((await get(ann, enc.id)).status, 503, "a missing key is an error, never garbage");
  cfg.encryptionKeys = [];
  assert.equal((await get(ann, later.id)).status, 503);

  /* --------------------------------------------------- old channel files */
  const doc = (name, size) => ({ document: { size: bigInt(size), mimeType: "application/pdf", attributes: [{ className: "DocumentAttributeFilename", fileName: name }] } });
  const top = nextId;
  messages.set(3, { caption: "", media: doc("oldest.pdf", 10) });
  messages.set(120, { caption: "holiday", media: { photo: { sizes: [{ className: "PhotoSize", size: 50 }, { className: "PhotoSizeProgressive", w: 9, h: 9, sizes: [10, 777] }] } } });
  messages.set(121, { caption: "just text" });
  messages.set(500, { caption: "", media: doc("middle.pdf", 20) });
  messages.set(501, { caption: "tm1;f=x;p=1/1", media: doc("ours.pdf", 20) });
  assert.equal(await indexPost({ id: 500, message: "", media: messages.get(500).media }, { cleanCid: "888222111", channelId: "-100888222111", ownerId: ann.id }), true);
  floods = 2;
  asked.length = 0;
  assert.equal((await req("GET", "/tg/import", { as: ann })).data.state, "none");
  assert.equal((await req("POST", "/tg/import", { as: ann, body: {} })).status, 202);
  r = await until("import", async () => { const s = (await req("GET", "/tg/import", { as: ann })).data; assert.notEqual(s.state, "failed", s.error); return s.state === "done" && s; });
  assert.equal(r.found, 2);
  assert.equal(r.checked, r.total);
  assert.ok(Math.max(...asked) <= 100);
  assert.ok(!messages.has(top), "the message used for counting is removed");
  const inbox = await Node.findOne({ owner_id: ann.id, name: "Telegram Inbox", type: "folder" }).lean();
  const got = await Node.find({ parent_id: inbox.id }).lean();
  assert.deepEqual(got.map((n) => [n.name, n.size]).sort(), [["holiday_120.jpg", 777], ["oldest.pdf", 10]]);
  await req("POST", "/tg/import", { as: ann, body: {} });
  r = await until("second import", async () => { const s = (await req("GET", "/tg/import", { as: ann })).data; return s.state === "done" && s; });
  assert.equal(r.found, 0, "running it again adds nothing");
  // Continues after a restart, and can be stopped.
  messages.set(50, { caption: "", media: doc("fifty.pdf", 5) });
  await ImportJob.updateOne({ user_id: ann.id }, { $set: { state: "running", next_id: 60, found: 0 } });
  await resumeImports();
  r = await until("resumed import", async () => { const s = (await req("GET", "/tg/import", { as: ann })).data; return s.state === "done" && s; });
  assert.equal(r.found, 1);
  // Starting again at the very moment it finishes is not forgotten.
  for (let i = 0; i < 10; i++) {
    await ImportJob.updateOne({ user_id: ann.id }, { $set: { state: "running", next_id: 5 } });
    await resumeImports();
    await until(`restart ${i}`, async () => {
      for (let n = 0; n < 50; n++) if ((await ImportJob.findOne({ user_id: ann.id }).lean()).state === "done") return true;
    });
  }

  // The same post twice at once: one file, and the cleanup job does not delete the message behind it.
  messages.set(60, { caption: "", media: doc("sixty.pdf", 5) });
  const post = { id: 60, message: "", media: messages.get(60).media };
  const where = { cleanCid: "888222111", channelId: "-100888222111", ownerId: ann.id };
  const results = await Promise.all([1, 2, 3].map(() => indexPost(post, where)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(await Chunk.countDocuments({ msg_id: 60 }), 1);
  // Leftovers from before this was fixed.
  await new StoredBlob({ id: `ghost${suf}`, user_id: ann.id, size: 5, created_at: 1, unreferenced_at: 1 }).save();
  await new Chunk({ file_id: `ghost${suf}`, idx: 0, msg_id: 60, size: 5, blob_id: `ghost${suf}`, channel_id: "-100888222111" }).save();
  await runBlobGC();
  assert.ok(messages.has(60), "a message a file still needs is kept");
  assert.equal(await StoredBlob.countDocuments({ id: `ghost${suf}` }), 0);

  /* ---------------------------------------------------------- activity */
  const log = [];
  for (let next = null, n = 0; n === 0 || next; n++) {
    r = (await req("GET", `/activity?limit=7${next ? `&before=${next}` : ""}`, { as: ann })).data;
    log.push(...r.activity);
    next = r.next;
  }
  assert.equal(new Set(log.map((l) => l.id)).size, log.length, "paging repeats nothing");
  assert.equal(log.length, await Activity.countDocuments({ owner_id: ann.id }));
  const has = (actor, action, name) => assert.ok(log.some((l) => l.actor === actor && l.action === action && (!name || l.name === name)), `${actor} ${action} ${name || ""}`);
  has(`@${bob.handle}`, "upload", "bob.pdf");
  has(`@${bob.handle}`, "rename", "bob2.pdf");
  has(`@${bob.handle}`, "open", "plan.pdf");
  has(`@${ann.handle}`, "share_person", "Work");
  has(`@${ann.handle}`, "password_reset");
  has("someone with the link", "link_opened", "private.pdf");
  has("someone", "sign_in_failed");
  assert.ok(!(await req("GET", "/activity", { as: eve })).buf.toString().includes("private.pdf"), "everyone sees only their own drive's log");
  assert.equal((await req("GET", "/activity?before=zzz", { as: ann })).status, 400);

  console.log("✓ sharing, trash, links, password reset, encryption, import and activity");
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  await Promise.all(Object.values(mongoose.models).filter((m) => m !== Node).map((m) => m.deleteMany({}))).catch(() => {});
  await Node.deleteMany({ id: { $ne: "root" } }).catch(() => {});
  process.exit(code);
}
