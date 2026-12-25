import { chunkedUpload } from "./upload.js";

export const token = {
  get: () => localStorage.getItem("tm_token") || "",
  set: (t) => localStorage.setItem("tm_token", t),
  clear: () => localStorage.removeItem("tm_token"),
};
let _mediaToken = "";
export function clearMediaToken() {
  _mediaToken = "";
}
export async function refreshMediaToken() {
  if (!token.get()) {
    _mediaToken = "";
    return "";
  }
  const data = await j("GET", "/api/auth/media-token");
  _mediaToken = data?.mediaToken || "";
  return _mediaToken;
}
export const savedUser = {
  get: () => { try { return JSON.parse(localStorage.getItem("tm_user")); } catch { return null; } },
  set: (u) => localStorage.setItem("tm_user", JSON.stringify(u)),
  clear: () => localStorage.removeItem("tm_user"),
};

async function j(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      Authorization: "Bearer " + token.get(),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

export const api = {
  status: () => j("GET", "/api/status"),
  publicStatus: () => j("GET", "/api/public-status"),
  forgot: (handle) => j("POST", "/api/auth/forgot", { handle }),
  resetPassword: (b) => j("POST", "/api/auth/reset", b),
  changePassword: (b) => j("POST", "/api/auth/change-password", b),
  login: (b) => j("POST", "/api/auth/login", b),
  signup: (b) => j("POST", "/api/auth/signup", b),
  enter: (b) => j("POST", "/api/auth/enter", b),
  me: () => j("GET", "/api/auth/me"),
  logout: () => j("POST", "/api/auth/logout").catch(() => ({})),
  mediaToken: () => j("GET", "/api/auth/media-token"),
  startTelegramLink: () => j("POST", "/api/tg/link", {}),
  startResetLink: (password) => j("POST", "/api/tg/link", { purpose: "reset", password }),
  telegramLink: () => j("GET", "/api/tg/link"),
  dialogs: () => j("GET", "/api/tg/dialogs"),
  connect: (link) => j("POST", "/api/tg/connect", { link }),
  saveChannel: (channel_id) => j("POST", "/api/user/channel", { channel_id }),
  children: (id) => j("GET", `/api/nodes/${id}/children`),
  mkdir: (parentId, name) => j("POST", "/api/folders", { parentId, name }),
  rename: (id, name) => j("PATCH", `/api/nodes/${id}`, { name }),
  move: (id, parentId) => j("PATCH", `/api/nodes/${id}`, { parentId }),
  del: (id) => j("DELETE", `/api/nodes/${id}`),
  search: (q) => j("GET", `/api/search?q=${encodeURIComponent(q)}`),
  segments: (id) => j("GET", `/api/files/${id}/segments`),
  splitVideo: (id) => j("POST", `/api/files/${id}/segments`),
  share: (id, b) => j("POST", `/api/nodes/${id}/share`, b || {}),
  sharing: (id) => j("GET", `/api/nodes/${id}/sharing`),
  removeLink: (id) => j("DELETE", `/api/shares/${id}`),
  setPerson: (id, handle, role) => j("PUT", `/api/nodes/${id}/people`, { handle, role }),
  removePerson: (id, handle) => j("DELETE", `/api/nodes/${id}/people/${encodeURIComponent(handle)}`),
  shared: () => j("GET", "/api/shared"),
  leaveShared: (id) => j("DELETE", `/api/shared/${id}`),
  trash: () => j("GET", "/api/trash"),
  restore: (id) => j("POST", `/api/nodes/${id}/restore`, {}),
  deleteForever: (id) => j("DELETE", `/api/trash/${id}`),
  activity: (before) => j("GET", `/api/activity${before ? `?before=${before}` : ""}`),
  importStatus: () => j("GET", "/api/tg/import"),
  startImport: () => j("POST", "/api/tg/import", {}),
  stopImport: () => j("DELETE", "/api/tg/import"),
  autoOrganize: (folderId) => j("POST", `/api/folders/${folderId}/auto-organize`),
  folderTree: (within) => j("GET", `/api/folders/tree${within ? `?within=${within}` : ""}`),
  batchMove: (ids, targetParentId) => j("POST", "/api/nodes/move", { ids, targetParentId }),
  getDropLinks: (folderId) => j("GET", `/api/folders/${folderId}/drop-links`),
  getAllDropLinks: () => j("GET", "/api/drop-links"),
  createDropLink: (folderId, b) => j("POST", `/api/folders/${folderId}/drop-links`, b),
  updateDropLink: (id, b) => j("PATCH", `/api/drop-links/${id}`, b),
  deleteDropLink: (id) => j("DELETE", `/api/drop-links/${id}`),
  getApiKeys: () => j("GET", "/api/api-keys"),
  createApiKey: (b) => j("POST", "/api/api-keys", b),
  getApiKeyUsage: (id, before) => j("GET", `/api/api-keys/${id}/usage${before ? `?before=${before}` : ""}`),
  revokeApiKey: (id) => j("DELETE", `/api/api-keys/${id}`),
  hostCheck: () => j("GET", "/api/admin/host-check"),
  ping: () => j("GET", "/api/ping"),
  keepAlive: () => j("GET", "/api/keep-alive"),
  triggerPing: () => j("POST", "/api/keep-alive", { action: "ping" }),
  updateKeepAlive: (b) => j("POST", "/api/keep-alive", b),
  getDropInfo: async (code) => {
    const res = await fetch(`/api/drop/${encodeURIComponent(code)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Drop link not found or inactive");
    return data;
  },
  verifyDropPassword: async (code, password) => {
    const res = await fetch(`/api/drop/${encodeURIComponent(code)}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Incorrect password or PIN");
    return data;
  },
  // Addresses carry the 15-minute media token only, never the session: they end up in logs and history.
  fileUrl: (id, dl = false) => `/api/files/${id}/content?t=${encodeURIComponent(_mediaToken)}${dl ? "&dl=1" : ""}`,
  folderZipUrl: (id) => `/api/folders/${id}/download?t=${encodeURIComponent(_mediaToken)}`,
  /** Hands the download to the browser, which writes it to disk as it arrives. Any size works. */
  download: async (urlOf) => {
    await refreshMediaToken();
    const url = urlOf();
    const res = await fetch(url, { method: "HEAD" }); // so that a refusal shows here, not as a broken file
    if (!res.ok) throw new Error(res.status === 503 ? "Telegram storage is offline" : `${res.status} ${res.statusText}`);
    const link = Object.assign(document.createElement("a"), { href: url, download: "" });
    document.body.appendChild(link);
    link.click();
    link.remove();
  },
  eventTicket: () => j("POST", "/api/sync/events/ticket"),
};

/** Upload into a folder. handle.cancelled + handle.xhr.abort() cancels and cleans up. */
export function uploadFile(file, parentId, onProgress, handle = {}) {
  return chunkedUpload({
    base: "/api/uploads",
    headers: () => ({ Authorization: "Bearer " + token.get() }),
    body: { name: file.name, size: file.size, mime: file.type || null, parentId },
    resumeKey: `${savedUser.get()?.id || ""}:${parentId}`,
    file, onProgress, handle,
  });
}

export function uploadFileToDrop(code, ticket, file, onProgress, handle = {}) {
  let current = ticket;
  return chunkedUpload({
    base: `/api/drop/${encodeURIComponent(code)}/uploads`,
    headers: () => ({ "X-Drop-Ticket": current }),
    onReply: (r) => { if (r.ticket) current = r.ticket; },
    body: { name: file.name, size: file.size, mime: file.type || null },
    resumeKey: `drop:${code}`,
    file, onProgress, handle,
  });
}
