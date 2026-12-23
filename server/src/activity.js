/** Who did what in whose drive. Kept for 180 days, shown to the owner of the drive. */
import { Activity, User, now, uid } from "./db.js";

const REPEAT_MS = 10 * 60_000;
const recent = new Map(); // a video is fetched in many small requests; one line is enough

/**
 * `actor` is a user id, or { label } for someone without an account ("link", "API key …").
 * Never throws: a missing line in the log must not stop the thing itself.
 */
export async function record(ownerId, actor, action, { node = null, detail = null, once = false } = {}) {
  try {
    if (!ownerId) return;
    const actorId = typeof actor === "string" ? actor : null;
    if (once) {
      const key = [ownerId, actorId || actor?.label, action, node?.id].join("|");
      const t = now();
      if (t - (recent.get(key) || 0) < REPEAT_MS) return;
      if (recent.size > 5000) for (const [k, at] of recent) if (t - at >= REPEAT_MS) recent.delete(k);
      recent.set(key, t);
    }
    const who = actorId ? (await User.findOne({ id: actorId }, { handle: 1 }).lean())?.handle : null;
    await new Activity({
      id: uid(),
      owner_id: ownerId,
      actor_id: actorId,
      actor: who ? `@${who}` : actor?.label || "someone",
      action,
      node_id: node?.id || null,
      name: node?.name || null,
      detail,
      created_at: now(),
    }).save();
  } catch (e) {
    console.error("[activity]", e.message);
  }
}

export async function listActivity(ownerId, { before = null, limit = 50 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  // Lines can share a millisecond, so the page boundary is the row itself, not its time.
  const rows = await Activity.find({ owner_id: ownerId, ...(before ? { _id: { $lt: before } } : {}) })
    .sort({ _id: -1 }).limit(lim + 1).lean();
  const page = rows.slice(0, lim);
  return {
    activity: page.map((r) => ({
      id: r.id, actor: r.actor, you: r.actor_id === ownerId, action: r.action,
      nodeId: r.node_id, name: r.name, detail: r.detail, at: r.created_at,
    })),
    next: rows.length > lim ? String(page[page.length - 1]._id) : null,
  };
}
