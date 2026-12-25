/**
 * Password reset through Telegram.
 *
 * The page asks for a reset and gets a bot link plus a secret it keeps. Only when the Telegram account that
 * belongs to the TeleMoon account opens that link does the bot send a code, in that private chat. The new
 * password needs both the page's secret and the code. Nothing tells the page whether an account exists.
 */
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { PasswordReset, User, now } from "./db.js";
import { tg } from "./telegram.js";

const TTL_MS = 15 * 60_000;
const MAX_TRIES = 5;
export const RESET_PREFIX = "reset-";
const hash = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const fail = (status, message) => Object.assign(new Error(message), { status });

export async function startReset(handle) {
  if (!tg.client || tg.mode !== "bot" || !tg.botUsername) throw fail(503, "Resetting through Telegram is not available on this server right now");
  const user = await User.findOne({ handle }, { id: 1 }).lean();
  const secret = crypto.randomBytes(24).toString("base64url"); // stays on the page
  const start = crypto.randomBytes(24).toString("base64url"); // goes through Telegram
  await PasswordReset.create({
    secret_hash: hash(secret),
    start_hash: hash(start),
    user_id: user?.id || null,
    created_at: now(),
    expires_at: new Date(now() + TTL_MS),
  });
  const payload = `${RESET_PREFIX}${start}`;
  return {
    secret,
    url: `https://t.me/${tg.botUsername}?start=${payload}`,
    appUrl: `tg://resolve?domain=${tg.botUsername}&start=${payload}`,
    botUsername: tg.botUsername,
    expiresAt: now() + TTL_MS,
  };
}

/** The bot was opened with a reset link. Returns what to answer there. */
export async function resetMessage(payload, tgUid) {
  const row = await PasswordReset.findOne({ start_hash: hash(payload.slice(RESET_PREFIX.length)), expires_at: { $gt: new Date() } }).lean();
  if (!row) return "This link has expired or was already used. Open TeleMoon and press \"Forgot password?\" again.";
  const user = row.user_id ? await User.findOne({ id: row.user_id }, { handle: 1, tg_uid: 1 }).lean() : null;
  if (!user?.tg_uid || user.tg_uid !== String(tgUid)) {
    return "This Telegram account is not set up to reset the password of that TeleMoon account. Try the Telegram account you connected it with, or ask whoever runs your TeleMoon.";
  }
  const code = String(crypto.randomInt(0, 1e8)).padStart(8, "0");
  // Opening the link twice must not give a second set of guesses, so `tries` is left alone.
  await PasswordReset.updateOne({ _id: row._id }, { $set: { code_hash: hash(code) } });
  return `Your code to set a new password for @${user.handle}:\n\n${code}\n\n` +
    "Type it only on the TeleMoon page where you pressed \"Forgot password?\". It works for 15 minutes.\n\n" +
    "Never send this code to anyone. If you did not ask for it, ignore this message; your password stays the same.";
}

/** Returns the updated user. */
export async function finishReset({ secret, code, password }) {
  if (typeof password !== "string" || password.length < 8) throw fail(400, "Password must be at least 8 characters");
  const wrong = () => fail(400, "That code is wrong or has expired");
  if (typeof secret !== "string" || !secret) throw wrong();
  // Counted before looking at the code, so many guesses at once cannot slip past the limit.
  const row = await PasswordReset.findOneAndUpdate(
    { secret_hash: hash(secret), expires_at: { $gt: new Date() }, tries: { $lt: MAX_TRIES } },
    { $inc: { tries: 1 } },
    { returnDocument: "after" }
  ).lean();
  if (!row) throw wrong();
  const given = Buffer.from(hash(String(code || "").replace(/\D/g, "")));
  if (!row.code_hash || !crypto.timingSafeEqual(given, Buffer.from(row.code_hash))) throw wrong();
  const used = await PasswordReset.deleteOne({ _id: row._id }); // one use, also when sent twice at once
  if (used.deletedCount === 0) throw wrong();

  const user = await User.findOneAndUpdate(
    { id: row.user_id },
    { $set: { pass_hash: await bcrypt.hash(password, 10) }, $inc: { token_version: 1 } }, // signs out everywhere
    { returnDocument: "after" }
  ).lean();
  if (!user) throw wrong();
  await PasswordReset.deleteMany({ user_id: user.id });
  return user;
}
