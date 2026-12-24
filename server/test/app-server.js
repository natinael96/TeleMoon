// The real API with an in-memory Telegram, for testing the Flutter app end to end.
// `npm run test:app` starts it, runs all app tests against it, and stops it. Uses its own *_test database.
process.env.TEST_MONGODB_URI ||= "mongodb://127.0.0.1:27017/telemoon_app_test";
await import("./_setup.js");
const fsp = await import("node:fs/promises");
const http = await import("node:http");
const os = await import("node:os");
const path = await import("node:path");
const { spawn } = await import("node:child_process");
const { fileURLToPath } = await import("node:url");
process.env.TMP_DIR ||= await fsp.mkdtemp(path.join(os.tmpdir(), "telemoon-app-test-"));

const { default: express } = await import("express");
const { default: mongoose } = await import("mongoose");
const { default: telegram } = await import("teleproto");
const { default: bigInt } = await import("big-integer");
const { cfg } = await import("../src/config.js");
const { connectDB, User } = await import("../src/db.js");
const { resetRateLimitsForTests } = await import("../src/auth.js");
const { api, shortLinks } = await import("../src/routes.js");
const { tg } = await import("../src/telegram.js");
const { onLinkUpdate } = await import("../src/telegram-link.js");
const { Api } = telegram;

// Emptied rather than dropped: rebuilding every index is the slowest part of starting up.
const empty = async (connection) => {
  for (const c of await connection.db.listCollections({}, { nameOnly: true }).toArray()) {
    if (!c.name.startsWith("system.")) await connection.db.collection(c.name).deleteMany({});
  }
};
const before = await mongoose.createConnection(process.env.MONGODB_URI).asPromise();
await empty(before);
await before.close();
await connectDB(); // seeds the root folder
await Promise.all(Object.values(mongoose.models).map((m) => m.init()));

const channel = new Api.Channel({
  id: bigInt("777111222"), title: "App test", accessHash: bigInt("1"), date: 1700000000,
  megagroup: false, photo: new Api.ChatPhotoEmpty(),
});
const messages = new Map();
const said = []; // what the bot wrote to people
let nextId = 1;
Object.assign(tg, {
  ready: true, mode: "bot", botUsername: "moon_test_bot", botId: "42", channel,
  client: {
    getEntity: async () => channel,
    getInputEntity: async () => new Api.InputPeerChannel({ channelId: channel.id, accessHash: channel.accessHash }),
    sendFile: async (_t, o) => {
      const id = nextId++; // before the await: uploads arrive side by side
      messages.set(id, await fsp.readFile(o.file));
      return { id };
    },
    getMessages: async (_p, { ids }) => ids.map((id) => (messages.has(id) ? { id, media: { id } } : null)),
    iterDownload: async function* (file, { offset }) { yield messages.get(file.id).subarray(Number(offset)); },
    sendMessage: async (_t, o) => { said.push(o.message); return { id: nextId++ }; },
    invoke: async () => ({ participant: new Api.ChannelParticipantCreator({ userId: bigInt(1), adminRights: new Api.ChatAdminRights({}) }) }),
    deleteMessages: async (_p, ids) => { ids.forEach((id) => messages.delete(id)); },
  },
});
cfg.uploadPartBytes = 64 * 1024;
cfg.chunkBytes = 192 * 1024; // files above this are stored in several messages

const app = express();
app.use(express.json());
// Test-only: link a channel to an account without a real Telegram.
app.post("/api/test/link", async (req, res) => {
  await User.updateOne({ handle: req.body.handle }, { $set: { channel_id: "-100777111222", is_admin: true } });
  resetRateLimitsForTests();
  res.json({ ok: true });
});
// Test-only: what Telegram sends when the person opens the bot link and picks a channel.
app.post("/api/test/telegram-pick", async (req, res) => {
  const from = new Api.PeerUser({ userId: bigInt(1000 + Math.floor(Math.random() * 1e9)) });
  await onLinkUpdate({ className: "UpdateNewMessage", message: { className: "Message", peerId: from, message: `/start ${req.body.code}` } });
  await onLinkUpdate({
    className: "UpdateNewMessage",
    message: { className: "MessageService", peerId: from, action: new Api.MessageActionRequestedPeer({ buttonId: 1, peers: [new Api.PeerChannel({ channelId: channel.id })] }) },
  });
  res.json({ ok: true });
});
// Test-only: someone opens a bot link (`start` is what comes after ?start=). Returns what the bot answered.
app.post("/api/test/telegram-start", async (req, res) => {
  said.length = 0;
  const peerId = new Api.PeerUser({ userId: bigInt(req.body.uid || 4242) });
  await onLinkUpdate({ className: "UpdateNewMessage", message: { className: "Message", peerId, message: `/start ${req.body.start}` } });
  res.json({ said });
});
app.use("/api", api);
app.use("/s", shortLinks);
const server = http.createServer(app);
await new Promise((r) => server.listen(Number(process.env.PORT) || 0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/api`;
console.log(`TeleMoon API with a fake Telegram: ${url}`);

const stop = async (code) => {
  await empty(mongoose.connection).catch(() => {});
  await fsp.rm(process.env.TMP_DIR, { recursive: true, force: true }).catch(() => {});
  process.exit(code);
};
if (process.argv[2] === "--run-app-tests") {
  const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../app");
  const args = ["test", "--no-pub", "-j", "2", "--timeout", "90s", ...(process.argv.length > 3 ? process.argv.slice(3) : ["test"])];
  spawn("flutter", args, {
    cwd: appDir, stdio: "inherit", shell: process.platform === "win32",
    env: { ...process.env, TELEMOON_TEST_API: url },
  }).on("exit", (code) => stop(code ?? 1));
}
