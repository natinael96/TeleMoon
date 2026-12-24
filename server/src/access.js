/**
 * Who may do what. The owner can do everything; other people only what a grant on the item itself or on a
 * folder above it allows. Items made by a guest belong to the folder's owner, so the owner's id is what the
 * file functions in db.js work with: check here first, then pass them `ownerId`.
 */
import { Grant, Node, User, children, createFolderNode, getNode, now, subtreeIds, uid } from "./db.js";

const RANK = { viewer: 1, editor: 2, owner: 3 };
const fail = (status, message) => Object.assign(new Error(message), { status });

/** The item and the folders above it, nearest first. A video's playable parts count as the video itself. */
async function lineage(node) {
  const chain = [];
  const seen = new Set();
  let cur = node.hidden && node.source_file_id ? await getNode(node.source_file_id) : node;
  while (cur && !seen.has(cur.id)) {
    if (cur.id === "root" || cur.owner_id !== node.owner_id || cur.deleted_at) break;
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parent_id ? await getNode(cur.parent_id) : null;
  }
  return chain;
}

/** → { node, role, ownerId, trail }. `trail` starts at the topmost shared item: names above it stay private. */
export async function requireAccess(id, userId, need = "viewer", { type = null, allowRoot = false } = {}) {
  const node = await getNode(id);
  if (!node || node.deleted_at) throw fail(404, type === "folder" ? "Folder not found" : "Node not found");
  if (node.id === "root") {
    if (!allowRoot) throw fail(403, "Cannot modify root folder");
    return { node, role: "owner", ownerId: userId, trail: null };
  }
  let role = null;
  let trail = null;
  if (userId && node.owner_id === userId) {
    role = "owner";
  } else if (userId && node.owner_id) {
    const chain = await lineage(node);
    const grants = await Grant.find({ user_id: userId, owner_id: node.owner_id, node_id: { $in: chain.map((n) => n.id) } }).lean();
    if (grants.length > 0) {
      role = grants.some((g) => g.role === "editor") ? "editor" : "viewer";
      const top = Math.max(...grants.map((g) => chain.findIndex((n) => n.id === g.node_id)));
      trail = chain.slice(0, top + 1).reverse().map((n) => ({ id: n.id, name: n.name }));
      if (role === "editor") {
        // Edit rights begin at the folder they were given for, not at a view-only folder above it.
        const editTop = Math.max(...grants.filter((g) => g.role === "editor").map((g) => chain.findIndex((n) => n.id === g.node_id)));
        return finish(node, role, trail, need, type, chain[editTop].id);
      }
    }
  }
  return finish(node, role, trail, need, type, null);
}

function finish(node, role, trail, need, type, editRoot) {
  if (!role) throw fail(403, "Forbidden");
  if (RANK[role] < RANK[need]) throw fail(403, need === "owner" ? "Only the owner can do this" : "You can view this, but not change it");
  if (type && node.type !== type) throw fail(404, `${type === "folder" ? "Folder" : "File"} not found`);
  return { node, role, ownerId: node.owner_id, trail, editRoot };
}

/** To rename, move or delete something: guests may only touch what is inside the shared folder, not the folder itself. */
export async function requireChange(id, userId) {
  const access = await requireAccess(id, userId, "editor");
  if (access.role !== "owner" && access.editRoot === access.node.id) {
    throw fail(403, "Only the owner can rename, move or delete the shared folder itself");
  }
  return access;
}

/** The folder something moves into. It has to be in the same person's drive. */
export async function requireMoveTarget(id, userId, ownerId) {
  const target = await requireAccess(id, userId, "editor", { type: "folder", allowRoot: true });
  if (target.ownerId !== ownerId) throw fail(400, "Items cannot be moved between two people's drives. Download it and upload it there.");
  return target;
}

/* ------------------------------------------------------------- people */

export async function setGrant(node, ownerId, rawHandle, role) {
  if (!["viewer", "editor"].includes(role)) throw fail(400, "role must be viewer or editor");
  if (node.type === "file" && role === "editor") throw fail(400, "A single file can only be shared for viewing. Share its folder to let people edit.");
  const handle = String(rawHandle || "").trim().replace(/^@/, "").toLowerCase();
  const person = handle ? await User.findOne({ handle }, { id: 1, handle: 1 }).lean() : null;
  if (!person) throw fail(404, handle ? `There is no TeleMoon account called @${handle}` : "Enter the person's @handle");
  if (person.id === ownerId) throw fail(400, "This is already yours");
  await Grant.updateOne(
    { node_id: node.id, user_id: person.id },
    { $set: { role, owner_id: ownerId }, $setOnInsert: { id: uid(), created_at: now() } },
    { upsert: true }
  );
  return person;
}

export async function removeGrant(nodeId, handle) {
  const person = await User.findOne({ handle: String(handle).replace(/^@/, "").toLowerCase() }, { id: 1, handle: 1 }).lean();
  if (!person || (await Grant.deleteOne({ node_id: nodeId, user_id: person.id })).deletedCount === 0) throw fail(404, "This person has no access");
  return person;
}

export async function listPeople(nodeId) {
  const grants = await Grant.find({ node_id: nodeId }).sort({ created_at: 1 }).lean();
  const names = await handlesOf(grants.map((g) => g.user_id));
  return grants.filter((g) => names.has(g.user_id)).map((g) => ({ handle: names.get(g.user_id), role: g.role, since: g.created_at }));
}

/** Everything other people shared with this person. */
export async function sharedWith(userId) {
  const grants = await Grant.find({ user_id: userId }).sort({ created_at: -1 }).lean();
  const nodes = await Node.find({ id: { $in: grants.map((g) => g.node_id) }, deleted_at: null })
    .select("id name type size mime owner_id created_at updated_at version").lean();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const names = await handlesOf(grants.map((g) => g.owner_id));
  return grants.flatMap((g) => {
    const node = byId.get(g.node_id);
    if (!node || node.owner_id !== g.owner_id) return [];
    const { owner_id: _hidden, ...shown } = node;
    return [{ ...shown, role: g.role, owner: names.get(g.owner_id) || "user" }];
  });
}

async function handlesOf(ids) {
  const users = await User.find({ id: { $in: ids } }, { id: 1, handle: 1 }).lean();
  return new Map(users.map((u) => [u.id, u.handle]));
}

/** Folders a guest may move things to: the shared folder and everything under it. */
export async function foldersWithin(id, userId) {
  const access = await requireAccess(id, userId, "editor", { type: "folder" });
  const top = access.role === "owner" ? access.node.id : access.editRoot;
  const ids = await subtreeIds(top, access.ownerId);
  const rows = await Node.find({ id: { $in: ids }, type: "folder", deleted_at: null }).select("id parent_id name").sort({ name: 1 }).lean();
  return { root: top, folders: rows.map((f) => (f.id === top ? { ...f, parent_id: null } : f)) };
}

/** The folder in this person's own drive with that name, made when it is not there yet. */
export async function ensureOwnFolder(ownerId, name) {
  const found = (await children("root", ownerId)).find((n) => n.type === "folder" && n.name === name);
  return found || (await createFolderNode({ parentId: "root", name, ownerId })).node;
}
