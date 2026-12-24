// "Connect Telegram": the bot link, the channel button, and who may connect what.
import "./_setup.js";
import assert from "node:assert";
import http from "node:http";
import express from "express";
import telegram from "teleproto";
import bigInt from "big-integer";
import { api } from "../src/routes.js";
import { cfg } from "../src/config.js";
import { Chunk, connectDB, createFileNode, pinLegacyChunks, setUserChannelAndBackfill, TgEntity, TgLink, User, getSetting, setSetting, Setting } from "../src/db.js";
import { tg } from "../src/telegram.js";
import { linkTiming, onLinkUpdate } from "../src/telegram-link.js";

const { Api } = telegram;
console.log("Running Connect Telegram tests...");
await connectDB();
await Promise.all([TgLink.init(), User.init()]);
const savedChannel = await getSetting("channel");
Object.assign(linkTiming, { retries: 3, retryMs: 20 });

const CH = "8880001112";
const channel = new Api.Channel({ id: bigInt(CH), title: "My files", accessHash: bigInt(5), date: 1, photo: new Api.ChatPhotoEmpty() });
const full = new Api.ChatAdminRights({ postMessages: true, deleteMessages: true });
const admin = (rights) => new Api.ChannelParticipantAdmin({ userId: bigInt(1), promotedBy: bigInt(1), date: 1, adminRights: rights });
const owner = new Api.ChannelParticipantCreator({ userId: bigInt(1), adminRights: full });
let bot; let people; let sent;
const reset = () => { bot = admin(full); people = { 100: owner }; sent = []; };
reset();
Object.assign(tg, {
  mode: "bot", botUsername: "moon_test_bot", botId: "42", channel: null, ready: false, error: null,
  client: {
    getEntity: async () => channel,
    getInputEntity: async (id) => new Api.InputPeerUser({ userId: bigInt(String(id)), accessHash: bigInt(9) }),
    sendMessage: async (to, m) => { sent.push({ to: String(to.userId), ...m }); },
    invoke: async (r) => {
      if (r.className !== "channels.GetParticipant") throw new Error(`unexpected ${r.className}`);
      const p = r.participant.className === "InputPeerSelf" ? bot : people[String(r.participant.userId)];
      if (!p) throw Object.assign(new Error("USER_NOT_PARTICIPANT"), { errorMessage: "USER_NOT_PARTICIPANT" });
      return { participant: p };
    },
  },
});

const app = express().use(express.json()).use("/api", api);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const call = async (method, path, token, body) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const peer = (id) => new Api.PeerUser({ userId: bigInt(id) });
const write = (id, message) => onLinkUpdate({ className: "UpdateNewMessage", message: { className: "Message", peerId: peer(id), message } });
const pick = (id) => onLinkUpdate({
  className: "UpdateNewMessage",
  message: { className: "MessageService", peerId: peer(id), action: new Api.MessageActionRequestedPeer({ buttonId: 1, peers: [new Api.PeerChannel({ channelId: bigInt(CH) })] }) },
});
const stamp = Date.now().toString(36);
const handles = [`tc_a_${stamp}`, `tc_b_${stamp}`, `tc_c_${stamp}`];

try {
  const signup = (i) => call("POST", "/auth/signup", null, { handle: handles[i], password: "password1" });
  const a = (await signup(0)).body.token;
  await User.updateOne({ handle: handles[0] }, { $set: { is_admin: false } });
  const channelOf = async (i) => (await User.findOne({ handle: handles[i] }).lean()).channel_id;

  assert.equal((await call("POST", "/tg/link")).status, 401);
  assert.equal((await call("POST", "/tg/connect", a, { link: `-100${CH}` })).status, 403, "pasting an id stays admin-only");
  assert.deepEqual((await call("GET", "/tg/link", a)).body, { state: "none" });

  // The whole way, for someone who is not an admin of this server.
  const start = await call("POST", "/tg/link", a);
  assert.equal(start.status, 201);
  const code = new URL(start.body.url).searchParams.get("start");
  assert.match(code, /^[\w-]{20,64}$/, "Telegram allows at most 64 of these characters");
  assert.equal(await TgLink.countDocuments({ code_hash: code }), 0, "the code itself is not stored");
  assert.equal((await call("GET", "/tg/link", a)).body.state, "waiting");
  await pick(100);
  assert.equal(await channelOf(0), null, "a pick without the code does nothing");
  sent = [];
  await write(100, `/start ${code}`);
  assert.equal((await call("GET", "/tg/link", a)).body.state, "started");
  assert.ok(sent[0].message.includes(`@${handles[0]}`), "says which account is being connected");
  const button = sent[0].buttons.rows[0].buttons[0];
  assert.equal(button.type.className, "ButtonTypeRequestPeer");
  assert.ok(button.type.peerType.botAdminRights.postMessages);
  assert.ok(button.getBytes().length > 0, "Telegram can encode the button");
  assert.ok(sent[1].buttons.rows[0].buttons[0].type.url.includes("startchannel"));

  // Someone else with the same link gets nowhere.
  await write(666, `/start ${code}`);
  assert.ok(sent.at(-1).message.includes("already used"));
  await pick(666);
  assert.equal(await channelOf(0), null);

  // The bot is in the channel a moment later than the pick.
  bot = null;
  setTimeout(() => { bot = admin(full); }, 25);
  await pick(100);
  const done = (await call("GET", "/tg/link", a)).body;
  assert.deepEqual(done, { state: "done", error: null, channel: { id: `-100${CH}`, title: "My files" } });
  assert.equal(await channelOf(0), `-100${CH}`);
  assert.equal(tg.ready, true, "a server without any channel becomes ready");
  assert.equal(sent.at(-1).buttons.className, "ReplyKeyboardHide");
  const count = sent.length;
  await onLinkUpdate({ className: "UpdateChannelParticipant", actorId: bigInt(100), userId: bigInt(42), channelId: bigInt(CH), newParticipant: bot });
  assert.equal(sent.length, count, "the second event for the same pick is ignored");

  // A channel that is not theirs, then a bot without rights, then success by adding the bot by hand.
  reset();
  const b = (await signup(1)).body.token;
  const code2 = new URL((await call("POST", "/tg/link", b)).body.url).searchParams.get("start");
  await write(200, `/start ${code2}`);
  await pick(200);
  assert.match((await call("GET", "/tg/link", b)).body.error, /need to be an administrator/);
  people[200] = admin(new Api.ChatAdminRights({ postMessages: true }));
  await pick(200);
  assert.match((await call("GET", "/tg/link", b)).body.error, /need to be an administrator/, "a limited admin cannot give it away");
  people[200] = admin(full);
  bot = admin(new Api.ChatAdminRights({ postMessages: true }));
  await pick(200);
  assert.match((await call("GET", "/tg/link", b)).body.error, /not an administrator of that channel yet/);
  assert.equal(await channelOf(1), null);
  bot = admin(full);
  const byHand = (userId) => onLinkUpdate({ className: "UpdateChannelParticipant", actorId: bigInt(200), userId: bigInt(userId), channelId: bigInt(CH), newParticipant: bot });
  await byHand(43);
  assert.equal(await channelOf(1), null, "another bot being added means nothing");
  await byHand(42);
  assert.equal(await channelOf(1), `-100${CH}`);

  // Expired codes, no code, other chat.
  const c = (await signup(2)).body.token;
  const code3 = new URL((await call("POST", "/tg/link", c)).body.url).searchParams.get("start");
  await TgLink.updateOne({ user_id: (await User.findOne({ handle: handles[2] }).lean()).id }, { $set: { expires_at: new Date(Date.now() - 1000) } });
  sent = [];
  await write(300, `/start ${code3}`);
  await write(300, "/start");
  await write(300, "hello");
  assert.equal(sent.length, 2);
  assert.match(sent[0].message, /expired/);

  tg.mode = "user";
  assert.equal((await call("POST", "/tg/link", c)).status, 409);
  tg.mode = "bot";

  // Files from before chunks knew their channel stay where they are when their owner connects one.
  const legacy = await User.findOne({ handle: handles[2] }).lean();
  const { node } = await createFileNode({ parentId: "root", name: "old.txt", size: 4, ownerId: legacy.id, parts: [{ msg_id: 5, size: 4 }] });
  await Chunk.updateMany({ msg_id: 5, size: 4 }, { $set: { channel_id: null } });
  await setSetting("channel", "-100999");
  await pinLegacyChunks();
  await setUserChannelAndBackfill(legacy.id, "-100555");
  const chunk = await Chunk.findOne({ $or: [{ file_id: node.id }, { blob_id: node.blob_id }] }).lean();
  assert.equal(chunk.channel_id, "-100999");

  // What the sign-up form needs to know.
  const old = [cfg.inviteCode, cfg.allowSignup, process.env.NODE_ENV];
  const mode = async () => (await call("GET", "/public-status")).body.signup;
  assert.equal(await mode(), "open");
  process.env.NODE_ENV = "production"; cfg.allowSignup = false;
  assert.equal(await mode(), "closed");
  cfg.allowSignup = true;
  assert.equal(await mode(), "open");
  cfg.inviteCode = "moon";
  assert.equal(await mode(), "invite");
  [cfg.inviteCode, cfg.allowSignup, process.env.NODE_ENV] = old;

  console.log("All Connect Telegram tests PASSED successfully!");
} finally {
  const ids = (await User.find({ handle: { $in: handles } }).lean()).map((u) => u.id);
  await TgLink.deleteMany({ user_id: { $in: ids } });
  await User.deleteMany({ handle: { $in: handles } });
  await TgEntity.deleteMany({ id: CH });
  if (savedChannel) await setSetting("channel", savedChannel); else await Setting.deleteOne({ key: "channel" });
  server.close();
}
process.exit(0);
