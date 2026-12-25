// Connecting storage from inside Telegram: the user opens the bot with a one-time code, presses one button
// and picks a channel; Telegram itself makes the bot an administrator there. Nothing to copy or paste, and
// Telegram tells us who picked it, so (unlike pasting an id) it is safe for people who are not admins here.
import crypto from "node:crypto";
import telegram from "teleproto";
import bigInt from "big-integer";
import { cfg } from "./config.js";
import { TgLink, User, getUserChannelId, setUserChannelAndBackfill, uid } from "./db.js";
import { RESET_PREFIX, resetMessage } from "./password-reset.js";
import { resolvePeer, setChannel, tg } from "./telegram.js";

const { Api } = telegram;
const TTL_MS = 30 * 60_000;
const BUTTON_ID = 1;
const hash = (code) => crypto.createHash("sha256").update(code).digest("hex");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const linkTiming = { retries: 8, retryMs: 1000 }; // tests shorten this

const botRights = () => new Api.ChatAdminRights({ postMessages: true, editMessages: true, deleteMessages: true });
const userRights = () =>
  new Api.ChatAdminRights({ postMessages: true, editMessages: true, deleteMessages: true, addAdmins: true });

/**
 * Starts connecting for a signed-in user. Returns the links that open the bot.
 * purpose "reset" only confirms whose Telegram this is, for people who connected before that was kept.
 */
export async function startLink(userId, purpose = "channel") {
  if (!tg.client) throw Object.assign(new Error(tg.error || "Telegram offline"), { status: 503 });
  if (tg.mode !== "bot" || !tg.botUsername) {
    throw Object.assign(new Error("This server has no Telegram bot to connect with"), { status: 409 });
  }
  const code = crypto.randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + TTL_MS);
  await TgLink.deleteMany({ user_id: userId });
  await TgLink.create({ id: uid(), code_hash: hash(code), user_id: userId, purpose, expires_at: expiresAt, created_at: Date.now() });
  return {
    url: `https://t.me/${tg.botUsername}?start=${code}`,
    appUrl: `tg://resolve?domain=${tg.botUsername}&start=${code}`,
    botUsername: tg.botUsername,
    expiresAt: expiresAt.getTime(),
  };
}

/** Where the user's connecting stands: none, waiting, started, linking or done. */
export async function linkStatus(userId) {
  const link = await TgLink.findOne({ user_id: userId, expires_at: { $gt: new Date() } }).sort({ created_at: -1 }).lean();
  if (!link) return { state: "none" };
  return {
    state: link.state,
    error: link.error || null,
    ...(link.state === "done" ? { channel: { id: link.channel_id, title: link.channel_title } } : {}),
  };
}

/** Looks at every raw update and acts on the few that belong to connecting. Never throws. */
export async function onLinkUpdate(update) {
  try {
    if (update.className === "UpdateShortMessage" && !update.out) {
      await onText(update.userId, update.message);
    } else if (update.className === "UpdateNewMessage") {
      const m = update.message;
      if (m?.out || m?.peerId?.className !== "PeerUser") return;
      if (m.className === "Message") {
        await onText(m.peerId.userId, m.message);
      } else if (m.className === "MessageService" && m.action?.className === "MessageActionRequestedPeer") {
        const peer = m.action.peers?.[0];
        if (m.action.buttonId === BUTTON_ID && peer?.className === "PeerChannel") {
          await onChannel(m.peerId.userId, peer.channelId, { asked: true });
        }
      }
    } else if (update.className === "UpdateChannelParticipant") {
      // The bot was made an administrator by hand, or through the t.me/…?startchannel link.
      const isMe = tg.botId && String(update.userId) === tg.botId;
      if (isMe && update.newParticipant?.className === "ChannelParticipantAdmin") {
        await onChannel(update.actorId, update.channelId, { asked: false });
      }
    }
  } catch (e) {
    console.error("[link]", e.errorMessage || e.message);
  }
}

const userPeer = (tgUid) => new Api.InputPeerUser({ userId: bigInt(String(tgUid)), accessHash: bigInt.zero }); // bots need no hash

async function say(tgUid, message, buttons) {
  // The client knows this person from the update; a bare peer is the fallback.
  const to = await tg.client.getInputEntity(bigInt(String(tgUid))).catch(() => userPeer(tgUid));
  await tg.client.sendMessage(to, { message, buttons, parseMode: false, linkPreview: false });
}

async function onText(tgUid, text) {
  const start = /^\/start(?:@\w+)?(?:\s+([\w-]+))?\s*$/.exec(String(text || ""));
  if (!start) return;
  if (start[1]?.startsWith(RESET_PREFIX)) return say(tgUid, await resetMessage(start[1], tgUid));
  const link = start[1] ? await TgLink.findOne({ code_hash: hash(start[1]), expires_at: { $gt: new Date() } }).lean() : null;
  if (!link || (link.tg_uid && link.tg_uid !== String(tgUid))) {
    const home = cfg.publicUrl ? ` at ${cfg.publicUrl}` : "";
    return say(tgUid, start[1]
      ? `This link has expired or was already used. Open TeleMoon${home} and press "Connect Telegram" again.`
      : `Hi! I keep your TeleMoon files in your own Telegram channel. Sign in to TeleMoon${home} and press "Connect Telegram" to begin.`);
  }
  if (link.state === "done") return say(tgUid, "That is already done. You can go back to TeleMoon.");
  if (link.purpose === "reset") {
    const { handle } = await User.findOneAndUpdate({ id: link.user_id }, { $set: { tg_uid: String(tgUid) } }).lean();
    await TgLink.updateOne({ id: link.id }, { $set: { tg_uid: String(tgUid), state: "done", error: null } });
    return say(tgUid, `Done! If you ever forget the password of @${handle}, this Telegram account can reset it. You can go back to TeleMoon.`);
  }

  await TgLink.updateOne({ id: link.id }, { $set: { tg_uid: String(tgUid), state: "started", error: null } });
  const user = await User.findOne({ id: link.user_id }, { handle: 1 }).lean();
  await say(
    tgUid,
    `Connecting to the TeleMoon account @${user?.handle}. If that is not your account, stop here.\n\n` +
      `Press "Choose a channel" below and pick the channel that should hold your files. Telegram adds me to it.\n\n` +
      `No channel yet? In Telegram, make a New Channel, give it any name, keep it Private, then come back here.`,
    new Api.ReplyKeyboardMarkup({
      resize: true,
      persistent: true,
      rows: [new Api.KeyboardButtonRow({
        buttons: [new Api.KeyboardButton({
          text: "Choose a channel",
          type: new Api.ButtonTypeRequestPeer({
            buttonId: BUTTON_ID,
            maxQuantity: 1,
            peerType: new Api.RequestPeerTypeBroadcast({ userAdminRights: userRights(), botAdminRights: botRights() }),
          }),
        })],
      })],
    })
  );
  // Some Telegram versions (mostly on the web) do not show that button.
  await say(
    tgUid,
    "No button? Use this one instead:",
    new Api.ReplyInlineMarkup({
      rows: [new Api.KeyboardInlineButtonRow({
        buttons: [new Api.KeyboardInlineButton({
          text: "Add me to a channel",
          type: new Api.InlineButtonTypeUrl({
            url: `https://t.me/${tg.botUsername}?startchannel&admin=post_messages+edit_messages+delete_messages`,
          }),
        })],
      })],
    })
  );
}

const mayPostAndDelete = (p) =>
  p?.className === "ChannelParticipantCreator" ||
  (["ChannelParticipantAdmin", "ChannelParticipantSelf"].includes(p?.className) &&
    Boolean(p.adminRights?.postMessages && p.adminRights?.deleteMessages));

async function participant(channel, who) {
  try {
    return (await tg.client.invoke(new Api.channels.GetParticipant({ channel, participant: who }))).participant;
  } catch (e) {
    if (/USER_NOT_PARTICIPANT|CHANNEL_PRIVATE|CHAT_ADMIN_REQUIRED|PARTICIPANT_ID_INVALID/.test(e.errorMessage || e.message)) return null;
    throw e;
  }
}

async function findChannel(channelId) {
  try {
    return await resolvePeer(`-100${channelId}`, { requireFullEntity: true });
  } catch (_) {
    const bare = new Api.InputChannel({ channelId: bigInt(String(channelId)), accessHash: bigInt.zero });
    const found = (await tg.client.invoke(new Api.channels.GetChannels({ id: [bare] }))).chats?.[0];
    if (found?.className === "Channel") return found;
    throw new Error("channel not visible yet");
  }
}

class NotAllowed extends Error {}

async function onChannel(tgUid, channelId, { asked }) {
  // Both Telegram events can arrive for one pick; only the first one gets to work on it.
  const link = await TgLink.findOneAndUpdate(
    { tg_uid: String(tgUid), state: "started", expires_at: { $gt: new Date() } },
    { $set: { state: "linking", error: null } },
    { sort: { created_at: -1 }, returnDocument: "after" }
  ).lean();
  if (!link) {
    const busy = await TgLink.exists({ tg_uid: String(tgUid), state: { $in: ["linking", "done"] }, expires_at: { $gt: new Date() } });
    if (asked && !busy) await say(tgUid, 'This took too long. Open TeleMoon and press "Connect Telegram" again.', new Api.ReplyKeyboardHide({}));
    return;
  }

  try {
    let channel = null;
    for (let i = 0; ; i++) {
      // Telegram may report the pick a moment before the bot is really in the channel.
      try {
        channel = await findChannel(channelId);
        if (mayPostAndDelete(await participant(channel, new Api.InputPeerSelf()))) break;
      } catch (e) {
        if (i + 1 >= linkTiming.retries) console.warn("[link] channel lookup:", e.errorMessage || e.message);
      }
      if (i + 1 >= linkTiming.retries) {
        throw new NotAllowed("I am not an administrator of that channel yet, or I may not post and delete messages there.");
      }
      await wait(linkTiming.retryMs);
    }
    // The picker only runs on the user's phone, so check for ourselves that this channel is theirs to give.
    if (!mayPostAndDelete(await participant(channel, await tg.client.getInputEntity(bigInt(String(tgUid))).catch(() => userPeer(tgUid))))) {
      throw new NotAllowed("You need to be an administrator of that channel.");
    }
    const { id, title } = await setChannel(channel, { updateDefault: !tg.channel });
    // The first connection also decides which Telegram account may reset the password. Later ones do not: that
    // takes the password (purpose "reset"), or a borrowed session would be enough to take over the account.
    const isFirst = !(await getUserChannelId(link.user_id));
    await setUserChannelAndBackfill(link.user_id, id);
    if (isFirst) await User.updateOne({ id: link.user_id, tg_uid: null }, { $set: { tg_uid: String(tgUid) } });
    await TgLink.updateOne({ id: link.id }, { $set: { state: "done", channel_id: id, channel_title: title } });
    await say(tgUid, `Done! Your files will be kept in "${title}". You can go back to TeleMoon now.`, new Api.ReplyKeyboardHide({}))
      .catch((e) => console.warn("[link] reply:", e.message)); // it is connected either way
  } catch (e) {
    const why = e instanceof NotAllowed ? e.message : "Something went wrong while connecting.";
    if (!(e instanceof NotAllowed)) console.error("[link]", e.errorMessage || e.message);
    await TgLink.updateOne({ id: link.id }, { $set: { state: "started", error: why } });
    await say(tgUid, `${why} Please choose a channel again.`);
  }
}
