/**
 * Encryption of what is stored in Telegram (on when ENCRYPTION_KEY is set).
 *
 * Every message gets its own key, derived from the server's key and a random salt. AES-256-CTR keeps the
 * size and lets a download start anywhere, so previews, seeking and segments keep working. Which messages
 * are encrypted is written in our own database, never read from the message: whoever can post in a channel
 * must not be able to make the server decrypt something for them.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { cfg } from "./config.js";
import { MessageKey, now } from "./db.js";

const BLOCK = 16n;
const keyId = (master) =>
  Buffer.from(crypto.hkdfSync("sha256", master, "", "telemoon:key-id", 6)).toString("hex");

function cipherFor(master, salt, offset = 0n) {
  const material = Buffer.from(crypto.hkdfSync("sha256", master, salt, "telemoon:file", 48));
  const counter = (BigInt(`0x${material.subarray(32).toString("hex")}`) + offset / BLOCK) % (1n << 128n);
  const iv = Buffer.from(counter.toString(16).padStart(32, "0"), "hex");
  return crypto.createCipheriv("aes-256-ctr", material.subarray(0, 32), iv); // CTR: the same both ways
}

/** "123" for a channel in any of the shapes Telegram and our own code use. */
export function bareChannelId(peer) {
  return String(peer?.channelId ?? peer?.chatId ?? peer?.id ?? peer).replace(/^-100/, "").replace(/^-/, "");
}

export const encryptionOn = () => cfg.encryptionKeys.length > 0;

/** Writes an encrypted copy next to the file. The original stays as it is, so a retry starts clean. */
export async function sealFile(file) {
  const master = cfg.encryptionKeys[0];
  const salt = crypto.randomBytes(16);
  const sealed = `${file}.sealed`;
  try {
    await pipeline(fs.createReadStream(file, { highWaterMark: 1024 * 1024 }), cipherFor(master, salt), fs.createWriteStream(sealed));
  } catch (e) {
    await fsp.rm(sealed, { force: true }).catch(() => {});
    throw e;
  }
  return { file: sealed, salt: salt.toString("hex"), key_id: keyId(master) };
}

export async function rememberKey(peer, msgId, { salt, key_id }) {
  await MessageKey.updateOne(
    { channel: bareChannelId(peer), msg_id: msgId },
    { $set: { salt, key_id, created_at: now() } },
    { upsert: true }
  );
}

export async function forgetKeys(peer, msgIds) {
  await MessageKey.deleteMany({ channel: bareChannelId(peer), msg_id: { $in: msgIds } });
}

/** A decryptor starting at `offset` (a multiple of 16), or null when the message is not encrypted. */
export async function openerFor(peer, msgId, offset) {
  const row = await MessageKey.findOne({ channel: bareChannelId(peer), msg_id: msgId }).lean();
  if (!row) return null;
  const master = cfg.encryptionKeys.find((k) => keyId(k) === row.key_id);
  if (!master) {
    throw Object.assign(new Error("This file is encrypted with a key the server does not have (ENCRYPTION_KEY)"), { status: 503 });
  }
  return cipherFor(master, Buffer.from(row.salt, "hex"), BigInt(offset));
}
