/**
 * Resumable uploader shared by the drive and drop links.
 *
 * The file goes up in small parts (the server picks the size), one at a time. The server joins them
 * into Telegram-sized pieces in the background. If something breaks, adding the same file again
 * continues from the parts the server already has.
 */
const MAX_TRIES = 5;
const FINAL_STATUSES = new Set([400, 401, 403, 404, 413]); // trying again will not help

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cancelled = () => Object.assign(new Error("cancelled"), { cancelled: true });

const toError = (status, data, fallback) =>
  Object.assign(new Error(data?.error?.message || data?.error || fallback), {
    status,
    code: data?.error?.code || data?.code,
    missing: data?.missing,
  });

async function sha256Hex(blob) {
  try {
    if (!globalThis.crypto?.subtle) return null; // plain http: the server still checks the length
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

function putPart(url, headers, blob, hash, onBytes, handle) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    handle.xhr = x;
    x.open("PUT", url);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    if (hash) x.setRequestHeader("X-Part-SHA256", hash);
    x.upload.onprogress = (e) => onBytes(e.loaded);
    x.onload = () => {
      let data = {};
      try { data = JSON.parse(x.responseText); } catch {}
      if (x.status < 300) resolve(data);
      else reject(toError(x.status, data, "part upload failed"));
    };
    x.onerror = () => reject(new Error("network error"));
    x.onabort = () => reject(cancelled());
    x.send(blob);
  });
}

/**
 * @param base        upload collection URL, e.g. "/api/uploads"
 * @param headers     () => auth headers, read fresh for every request
 * @param onReply     sees every part/status reply (drop links renew their ticket from it)
 * @param body        JSON for creating the upload
 * @param resumeKey   identifies this destination in localStorage
 * @param onProgress  ({ loaded, stored, total, phase: "up" | "saving" })
 */
export async function chunkedUpload({ base, headers, onReply = () => {}, body, file, resumeKey, onProgress, handle = {} }) {
  const storeKey = `tm_up:${resumeKey}:${file.name}:${file.size}:${file.lastModified}`;
  const remember = (id) => {
    try { id ? localStorage.setItem(storeKey, id) : localStorage.removeItem(storeKey); } catch {}
  };
  const check = () => { if (handle.cancelled) throw cancelled(); };

  const call = async (method, url, json, extra = {}) => {
    const res = await fetch(url, {
      method,
      headers: { ...headers(), ...(json ? { "Content-Type": "application/json" } : {}), ...extra },
      body: json ? JSON.stringify(json) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw toError(res.status, data, `${res.status} ${res.statusText}`);
    onReply(data);
    return data;
  };
  const retry = async (fn) => {
    for (let attempt = 1; ; attempt++) {
      check();
      try {
        return await fn();
      } catch (e) {
        if (e.cancelled || FINAL_STATUSES.has(e.status) || attempt >= MAX_TRIES) throw e;
        await sleep(Math.min(1500 * 2 ** (attempt - 1), 15000));
      }
    }
  };

  let id = null;
  let state = null;
  try {
    id = localStorage.getItem(storeKey);
  } catch {}
  if (id) {
    state = await call("GET", `${base}/${id}`).catch(() => null);
    if (state?.status === "completed" && state.node) {
      // Finished earlier. Adding the file again now means a new copy.
      state = null;
    }
    if (state?.errorCode === "UPLOAD_OUTDATED" || state?.size !== file.size) state = null;
    if (!state) id = null;
  }
  if (!id) {
    const created = await retry(() => call("POST", base, body));
    if (created.dedup) return created.node;
    id = created.id;
    remember(id);
    state = { chunkSize: created.chunkSize, status: "active" };
  }
  const url = `${base}/${id}`;
  const partSize = state.chunkSize;
  const total = file.size ? Math.ceil(file.size / partSize) : 0;
  const sizeOf = (i) => Math.min(partSize, file.size - i * partSize);

  const sendParts = async (missing) => {
    let loaded = file.size - missing.reduce((s, i) => s + sizeOf(i), 0);
    const report = (extra = 0) =>
      onProgress({ loaded: Math.min(loaded + extra, file.size), stored: 0, total: file.size, phase: "up" });
    report();
    for (const i of missing) {
      const blob = file.slice(i * partSize, i * partSize + sizeOf(i));
      const hash = await sha256Hex(blob);
      const reply = await retry(() => putPart(`${url}/parts/${i}`, headers(), blob, hash, report, handle));
      onReply(reply);
      loaded += blob.size;
      report();
      // The server holds enough unsent data; let Telegram catch up before sending more.
      for (let wait = reply.throttle; wait; ) {
        await sleep(3000);
        const s = await retry(() => call("GET", url));
        if (s.status === "failed") throw new Error(s.error || "Telegram did not accept the file");
        wait = s.throttle;
      }
    }
  };

  try {
    if (state.status !== "finalizing") {
      let missing = state.missing || Array.from({ length: total }, (_, i) => i);
      for (let round = 0; ; round++) {
        await sendParts(missing);
        check();
        try {
          await retry(() => call("POST", `${url}/complete`, null, { Prefer: "respond-async" }));
          break;
        } catch (e) {
          if (e.code !== "MISSING_PARTS" || !e.missing?.length || round >= 2) throw e;
          missing = e.missing;
        }
      }
    }
    for (;;) {
      check();
      const s = await retry(() => call("GET", url));
      if (s.status === "completed") {
        remember(null);
        return s.node;
      }
      if (s.status === "failed") throw toError(0, { error: s.error, code: s.errorCode }, "Upload failed");
      onProgress({ loaded: file.size, stored: s.storedBytes || 0, total: file.size, phase: "saving" });
      await sleep(1500);
    }
  } catch (e) {
    if (e.cancelled) {
      remember(null);
      fetch(url, { method: "DELETE", headers: headers() }).catch(() => {});
      throw e;
    }
    if (e.status === 404 || e.code === "FILE_HASH_MISMATCH" || e.code === "PART_CONFLICT") remember(null);
    else e.message += " — add the file again to continue where it stopped";
    throw e;
  }
}

/** One line for an upload row. */
export function uploadLabel(u) {
  if (u.status === "error") return `failed — ${u.err}`;
  if (u.status === "done") return "stored ✓";
  if (u.status === "queued") return "waiting";
  if (u.phase === "saving") return `saving to Telegram · ${Math.round(u.total ? (100 * u.stored) / u.total : 100)}%`;
  return `${Math.round(u.pct)}%`;
}
