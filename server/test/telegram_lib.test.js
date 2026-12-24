// The Telegram library's own code against a pretend Telegram: full 2 GB messages, downloads, and the bot's buttons.
import "./_setup.js";
import assert from "node:assert";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import bigInt from "big-integer";
import telegram from "teleproto";
import { StringSession } from "teleproto/sessions";
import { cfg, applyAccountTier } from "../src/config.js";
import { connectDB, User, TgLink } from "../src/db.js";
import { sendDocument, streamRange, tg } from "../src/telegram.js";
import { onLinkUpdate, startLink } from "../src/telegram-link.js";

const { TelegramClient, Api } = telegram;
await connectDB();
const client = new TelegramClient(new StringSession(""), 1, "x", {});
client.setLogLevel?.("none");
const channel = new Api.Channel({ id: bigInt(5), title: "x", accessHash: bigInt(1), date: 0, photo: new Api.ChatPhotoEmpty() });
Object.assign(tg, { client, channel, ready: true, mode: "bot", botUsername: "my_bot" });

process.env.CHUNK_MB = "2000"; // the most a normal account may send
delete process.env.PART_MAX_BYTES;
applyAccountTier({ premium: false });
const MB = 1024 * 1024;
const SIZE = cfg.chunkBytes;
assert.equal(SIZE, 2000 * MB);

// Sparse: it takes no room on disk. Marks show that the right bytes travel.
const file = path.join(cfg.tmpDir, "two-gb.bin");
await fsp.mkdir(cfg.tmpDir, { recursive: true });
const marks = [0, 700 * MB + 13, SIZE - 32].map((at) => ({ at, bytes: crypto.randomBytes(32) }));
const fh = await fsp.open(file, "w");
await fh.truncate(SIZE);
for (const m of marks) await fh.write(m.bytes, 0, 32, m.at);
await fh.close();

try {
  // Upload
  const parts = new Map();
  let sentMedia = null;
  const seen = [];
  client._files.maxUploadParts = async () => 4000; // what Telegram allows bots and normal accounts
  client._files.run = async (kind, _dc, build) => {
    const r = build();
    if (kind === "upload") {
      assert.equal(r.className, "upload.SaveBigFilePart");
      assert.ok(r.filePart < 4000 && r.fileTotalParts === 4000 && r.bytes.length === 512 * 1024);
      assert.ok(!parts.has(r.filePart), "sent once");
      parts.set(r.filePart, true);
      for (const m of marks) {
        const from = m.at - r.filePart * 524288;
        if (from >= 0 && from < 524288) seen.push(Buffer.from(r.bytes.subarray(from, from + 32)).equals(m.bytes));
      }
      return true;
    }
    const at = Number(r.offset);
    const h = await fsp.open(file, "r");
    const { buffer, bytesRead } = await h.read(Buffer.alloc(r.limit), 0, r.limit, at);
    await h.close();
    return new Api.upload.File({ type: new Api.storage.FileUnknown(), mtime: 0, bytes: buffer.subarray(0, bytesRead) });
  };
  client.getInputEntity = async () => new Api.InputPeerChannel({ channelId: bigInt(5), accessHash: bigInt(1) });
  client.invoke = async (r) => { r.getBytes(); sentMedia = r; return new Api.Updates({ updates: [], users: [], chats: [], date: 0, seq: 0 }); };
  client._getResponseMessage = () => ({ id: 77 });
  const id = await sendDocument(file, "two-gb.bin", "tm1").catch((e) => (sentMedia ? null : Promise.reject(e)));
  assert.ok(id === 77 || id === null);
  assert.equal(parts.size, 4000);
  assert.deepEqual(seen, [true, true, true]);
  assert.equal(sentMedia.className, "messages.SendMedia");
  assert.equal(sentMedia.media.file.parts, 4000);
  console.log("  ok    a full 2 GB message goes up in exactly 4000 pieces");

  // Download
  const doc = new Api.Document({
    id: bigInt(1), accessHash: bigInt(1), fileReference: Buffer.alloc(1), date: 0, mimeType: "x/y",
    size: bigInt(SIZE), dcId: 2, attributes: [],
  });
  client.getMessages = async () => [{ id: 77, media: new Api.MessageMediaDocument({ document: doc }) }];
  for (const m of marks) {
    const got = [];
    await streamRange(77, m.at, m.at + 31, async (b) => { got.push(b); return true; }, channel);
    assert.ok(Buffer.concat(got).equals(m.bytes), `bytes at ${m.at}`);
  }
  let n = 0;
  await streamRange(77, SIZE - 3 * MB - 7, SIZE - 1, async (b) => { n += b.length; return true; }, channel);
  assert.equal(n, 3 * MB + 7);
  console.log("  ok    any part of it can be read back, to the last byte");

  // Buttons: everything the bot says must be something Telegram's format can hold.
  const uidOf = `lib_${Date.now()}`;
  await User.create({ id: uidOf, handle: uidOf, pass_hash: "x", created_at: Date.now() });
  const link = await startLink(uidOf);
  const said = [];
  client.sendMessage = async (_to, o) => {
    said.push(o);
    if (o.buttons) assert.ok(o.buttons.getBytes().length > 0);
    return { id: 1 };
  };
  await onLinkUpdate(new Api.UpdateShortMessage({
    id: 1, userId: bigInt(42), message: `/start ${new URL(link.url).searchParams.get("start")}`, pts: 1, ptsCount: 1, date: 0,
  }));
  assert.equal(said.length, 2);
  assert.equal(said[0].buttons.rows[0].buttons[0].type.className, "ButtonTypeRequestPeer");
  assert.match(said[1].buttons.rows[0].buttons[0].type.url, /my_bot\?startchannel/);
  await TgLink.deleteMany({ user_id: uidOf });
  console.log("  ok    the bot's buttons are valid");
  console.log("\nTelegram library tests PASSED!");
  process.exit(0);
} catch (e) {
  console.error("FAILED", e);
  process.exit(1);
} finally {
  await fsp.rm(file, { force: true });
}
