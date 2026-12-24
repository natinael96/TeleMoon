// Regression tests for the December 2026 security audit. Each case is an attack that used to work.
import "./_setup.js";
import assert from "node:assert";
import http from "node:http";
import express from "express";
import { api } from "../src/routes.js";
import { resetRateLimitsForTests } from "../src/auth.js";
import { cfg } from "../src/config.js";
import {
  connectDB, createDropLink, createFileNode, createFolderNode, Chunk, Device, SseTicket, UploadSession, User, createSSETicket, Blob, createShare, setSetting, Upload, VideoJob,
} from "../src/db.js";
import { createApiKey, revokeApiKey, sha256Hex } from "../src/api-db.js";
import { getDiskStats } from "../src/ffmpeg.js";
import { runDailyGC } from "../src/jobs.js";
import * as keepalive from "../src/keepalive.js";

await connectDB();
const app = express();
app.use(express.json());
app.use("/api", api);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/api`;

async function req(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method, signal: AbortSignal.timeout(5000),
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const isStream = (res.headers.get("content-type") || "").includes("event-stream");
  if (isStream) { await res.body.cancel(); return { status: res.status, data: {} }; }
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const suf = Math.random().toString(36).slice(2, 8);
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`  ok    ${name}`); }
  catch (e) { failures.push(name); console.log(`  FAIL  ${name}: ${String(e.message).split("\n")[0]}`); }
}
async function person(name) {
  const r = await req("POST", "/auth/signup", { handle: `${name}_${suf}`, password: "password123!" });
  assert.equal(r.status, 201);
  return { id: r.data.user.id, handle: r.data.user.handle, auth: { Authorization: `Bearer ${r.data.token}` } };
}
const alice = await person("alice");
const mallory = await person("mallory");
const HASH = "a".repeat(64);
const fileOf = (who, name, msg, extra = {}) => createFileNode({
  parentId: "root", name, size: 10, ownerId: who.id, parts: [{ msg_id: msg, size: 10, channel_id: "-1001" }], ...extra,
}).then((r) => r.node);

await check("a query operator as replaceNodeId cannot wipe other people's files", async () => {
  const mine = await fileOf(mallory, "mine", 1, { hash: HASH });
  const victims = [];
  for (let i = 0; i < 12; i++) victims.push(await fileOf(alice, `v${i}`, 100 + i));
  const ids = victims.map((v) => v.id);
  await req("POST", "/uploads",
    { name: "x", size: 10, parentId: "root", hash: HASH, replaceNodeId: { $in: [mine.id], $exists: true } }, mallory.auth);
  await req("POST", "/uploads",
    { name: "x", size: 10, parentId: "root", hash: HASH, replaceNodeId: { $gte: mine.id } }, mallory.auth);
  assert.equal(await Chunk.countDocuments({ file_id: { $in: ids } }), 12, "victim chunk maps were deleted");
});

await check("a query operator as live-update ticket is refused", async () => {
  await createSSETicket(alice.id);
  const r = await req("GET", "/sync/events?ticket[$ne]=x");
  assert.notEqual(r.status, 200);
  assert.ok(await SseTicket.exists({ user_id: alice.id }), "someone else's ticket was used up");
});

await check("live updates stop working for a signed-out session", async () => {
  const p = await person("gone");
  await req("POST", "/auth/logout-all", {}, p.auth);
  assert.equal((await req("GET", "/sync/events", null, p.auth)).status, 401);
});

await check("password guessing cannot dodge the limit with made-up addresses", async () => {
  resetRateLimitsForTests();
  let limited = false;
  for (let i = 0; i < 60 && !limited; i++) {
    limited = (await req("POST", "/auth/login", { handle: `nobody_${suf}`, password: "wrong-pass" }, { "X-Forwarded-For": `10.9.8.${i}` })).status === 429;
  }
  resetRateLimitsForTests();
  assert.ok(limited, "60 guesses in a row were all accepted");
});

await check("an absurd upload size is refused", async () => {
  for (const size of [1e300, cfg.maxUploadBytes + 1, 10.5]) {
    const r = await req("POST", "/uploads", { name: "big", size, parentId: "root" }, mallory.auth);
    assert.ok([400, 413, 507].includes(r.status) && r.status !== 507, `size ${size} answered ${r.status}`);
  }
});

await check("file names cannot carry a path", async () => {
  const folder = (await createFolderNode({ parentId: "root", name: "in", ownerId: alice.id })).node;
  const drop = await createDropLink({ folderId: folder.id, ownerId: alice.id });
  const { ticket } = (await req("GET", `/drop/${drop.code}`)).data;
  const up = await req("POST", `/drop/${drop.code}/uploads`, { name: "../../../evil.sh", size: 0 }, { "X-Drop-Ticket": ticket });
  assert.equal(up.status, 200);
  const done = await req("POST", `/drop/${drop.code}/uploads/${up.data.id}/complete`, {}, { "X-Drop-Ticket": ticket });
  assert.ok(!/[/\\]/.test(done.data.node.name), `stored as ${done.data.node.name}`);
});

await check("one upload link cannot open endless uploads", async () => {
  const drop = await createDropLink({ folderId: "root", ownerId: alice.id });
  const { ticket } = (await req("GET", `/drop/${drop.code}`)).data;
  const old = cfg.dropMaxFilesPerLink;
  cfg.dropMaxFilesPerLink = 3;
  try {
    const got = [];
    for (let i = 0; i < 5; i++) got.push((await req("POST", `/drop/${drop.code}/uploads`, { name: `f${i}`, size: 5 }, { "X-Drop-Ticket": ticket })).status);
    assert.deepEqual(got, [200, 200, 200, 429, 429]);
  } finally { cfg.dropMaxFilesPerLink = old; }
});

await check("a device belongs to one person", async () => {
  const id = `dev_${suf}`;
  await req("POST", "/devices", { id, name: "Alice laptop", platform: "windows" }, alice.auth);
  const r = await req("POST", "/devices", { id, name: "hacked", platform: "other" }, mallory.auth);
  assert.notEqual(r.data.device?.user_id, alice.id, "got someone else's device record back");
  await req("GET", "/sync/delta?cursor=0", null, { ...mallory.auth, "X-Device-Id": id });
  const d = await Device.findOne({ id }).lean();
  assert.equal(d.name, "Alice laptop");
  assert.equal(d.last_cursor, 0);
});

await check("revoking an API key also ends the uploads it opened", async () => {
  const { apiKey } = await createApiKey({ userId: alice.id, name: "k" });
  const ticket = `tkt_${suf}`, t = Date.now();
  await UploadSession.create({
    id: `s_${suf}`, api_key_id: apiKey.id, user_id: alice.id, folder_id: "root", name: "f", size: 5, part_size: 5, total_parts: 1,
    ticket_hash: sha256Hex(ticket), ticket_expires_at: t + 1e6, expires_at: t + 1e6, created_at: t, updated_at: t,
  });
  assert.equal((await req("GET", `/v1/upload-sessions/s_${suf}`, null, { "X-Upload-Ticket": ticket })).status, 200);
  await revokeApiKey(apiKey.id, alice.id);
  assert.equal((await req("GET", `/v1/upload-sessions/s_${suf}`, null, { "X-Upload-Ticket": ticket })).status, 401);
});

await check("nobody can sign up under a name that is an administrator", async () => {
  cfg.adminHandles.push(`boss_${suf}`);
  const r = await req("POST", "/auth/signup", { handle: `boss_${suf}`, password: "password123!" });
  cfg.adminHandles.pop();
  assert.equal(r.status, 403, `signed up, is_admin=${r.data.user?.is_admin}`);
});

await check("the session token is not accepted in an address", async () => {
  const raw = alice.auth.Authorization.slice(7);
  assert.equal((await req("GET", `/auth/me?t=${raw}`)).status, 401);
});

await check("the public status says nothing about the inside", async () => {
  const { data } = await req("GET", "/status");
  assert.equal(data.keepAlive, undefined);
  assert.equal(data.users, undefined);
});

await check("the server does not learn a private address from a Host header", async () => {
  keepalive.learnPublicUrl("http://169.254.169.254");
  assert.ok(!String(keepalive.getKeepAliveStatus().targetUrl).includes("169.254"));
});

await check("webhooks do not reach private addresses behind a public name", async () => {
  assert.equal(typeof keepalive.publicRequest, "function");
  let hits = 0;
  const inside = http.createServer((_q, s) => { hits++; s.end(); });
  await new Promise((r) => inside.listen(0, "127.0.0.1", r));
  const { port } = inside.address();
  for (const host of ["localhost", "127.0.0.1", "public.example"]) {
    await assert.rejects(keepalive.publicRequest(`http://${host}:${port}/`, {
      lookup: (_h, o, cb) => (o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4)),
    }));
  }
  inside.close();
  assert.equal(hits, 0);
});

await check("an upload link gives no access to the owner's own uploads", async () => {
  const drop = await createDropLink({ folderId: "root", ownerId: alice.id });
  const { ticket } = (await req("GET", `/drop/${drop.code}`)).data;
  const own = await req("POST", "/uploads", { name: "private", size: 50, parentId: "root" }, alice.auth);
  assert.equal(own.status, 200);
  const at = `/drop/${drop.code}/uploads/${own.data.id}`;
  assert.equal((await req("GET", at, null, { "X-Drop-Ticket": ticket })).status, 404);
  assert.equal((await req("DELETE", at, null, { "X-Drop-Ticket": ticket })).status, 404);
});

await check("an upload link does not tell which files the owner has", async () => {
  const hash = "b".repeat(64);
  await fileOf(alice, "known", 900, { hash });
  await Blob.updateMany({ user_id: alice.id }, { $set: { verified: true } });
  const drop = await createDropLink({ folderId: "root", ownerId: alice.id });
  const { ticket } = (await req("GET", `/drop/${drop.code}`)).data;
  const r = await req("POST", `/drop/${drop.code}/uploads`, { name: "guess", size: 10, hash }, { "X-Drop-Ticket": ticket });
  assert.equal(r.data.dedup, false);
  assert.equal(r.data.node, undefined);
});

await check("guessing one account's password from many addresses is limited", async () => {
  resetRateLimitsForTests();
  cfg.trustRealIp = true;
  let limited = false;
  for (let i = 0; i < 40 && !limited; i++) {
    limited = (await req("POST", "/auth/login", { handle: alice.handle, password: "wrong-pass" }, { "X-Real-IP": `203.0.113.${i}` })).status === 429;
  }
  cfg.trustRealIp = false;
  resetRateLimitsForTests();
  assert.ok(limited);
});

await check("new passwords have at least 8 characters", async () => {
  assert.equal((await req("POST", "/auth/signup", { handle: `short_${suf}`, password: "1234567" })).status, 400);
  assert.equal((await req("POST", "/auth/enter", { handle: `short_${suf}`, password: "1234567" })).status, 400);
});

await check("a request without a body gets an answer, not a crash", async () => {
  for (const path of ["/auth/login", "/auth/signup", "/uploads", "/folders", "/devices", "/drop-links"]) {
    const { status } = await req("POST", path, null, alice.auth);
    assert.ok(status < 500, `${path} answered ${status}`);
  }
});

await check("the trash is emptied daily even when the server restarts often", async () => {
  let runs = 0;
  const run = async () => { runs++; };
  await setSetting("gc_last_run", "");
  assert.equal(await runDailyGC(run), false, "never right after the first start");
  assert.equal(await runDailyGC(run), false);
  await setSetting("gc_last_run", String(Date.now() - 25 * 3600_000));
  assert.equal(await runDailyGC(run), true);
  assert.equal(await runDailyGC(run), false);
  assert.equal(runs, 1);
});

await check("a small disk gets smaller messages instead of a refusal", async () => {
  const { freeBytes } = await getDiskStats(cfg.tmpDir);
  const old = [cfg.chunkBytes, cfg.maxUploadBytes];
  [cfg.chunkBytes, cfg.maxUploadBytes] = [freeBytes * 2, freeBytes * 8];
  try {
    const r = await req("POST", "/uploads", { name: "big", size: Math.floor(freeBytes * 3), parentId: "root" }, alice.auth);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const up = await Upload.findOne({ id: r.data.id }).lean();
    assert.ok(up.chunk_size < freeBytes / 2 && up.chunk_size % up.part_size === 0);
  } finally { [cfg.chunkBytes, cfg.maxUploadBytes] = old; }
});

await check("a key that may not make links does not see links", async () => {
  const f = await fileOf(alice, "linked", 950);
  await createShare(f.id, {});
  await VideoJob.create({
    id: `job_${suf}`, file_id: f.id, user_id: alice.id, source_size: 10, status: "done", created_at: Date.now(), updated_at: Date.now(),
    poster: { share_id: "secret-poster" }, parts: [{ idx: 0, filename: "p.mp4", size: 1, share_id: "secret-part" }],
  });
  const seen = async (scopes) => {
    const { rawKey } = await createApiKey({ userId: alice.id, name: "s", scopes, rootFolderId: "root" });
    const H = { Authorization: `Bearer ${rawKey}` };
    const list = await req("GET", "/v1/files", null, H);
    const one = await req("GET", `/v1/files/${f.id}`, null, H);
    assert.deepEqual([list.status, one.status], [200, 200]);
    assert.equal(JSON.stringify(one.data).includes("secret-p"), scopes.includes("create_share"), "links to video parts");
    return [list.data.files.find((x) => x.id === f.id).share, one.data.share].map(Boolean);
  };
  assert.deepEqual(await seen(["upload", "create_share"]), [true, true]);
  assert.deepEqual(await seen(["upload"]), [false, false]);
});

server.close();
console.log(failures.length ? `\n${failures.length} audit checks FAILED` : "\nAll audit checks PASSED!");
process.exit(failures.length ? 1 : 0);
