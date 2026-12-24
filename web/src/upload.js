/**
 * Resumable uploader shared by the drive and drop links.
 *
 * The file goes up in small parts (the server picks the size), a few at a time. The server joins them
 * into Telegram-sized pieces in the background. If something breaks, adding the same file again
 * continues from the parts the server already has.
 */
const MAX_TRIES = 5;
const MAX_PARALLEL = 4;
const FAST_MS = 20_000; // a part this quick leaves room for one more at the same time
const SLOW_MS = 60_000; // this slow, and parts are only taking bandwidth from each other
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

function putPart(url, headers, blob, hash, onBytes, open) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    open.add(x);
    x.onloadend = () => open.delete(x);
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
 * @param onProgress  ({ loaded, stored, total, speed, phase: "up" | "waiting" | "saving" })
 *                    "waiting" = paused until Telegram has caught up; speed is bytes per second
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

  const speed = speedometer();
  const open = new Set(); // requests in flight
  handle.xhr = { abort: () => open.forEach((x) => x.abort()) };
  let parallel = 2;

  /** Paused: the server holds enough unsent data, so let Telegram catch up. */
  const catchUp = async (loaded) => {
    for (;;) {
      const s = await retry(() => call("GET", url));
      if (s.status === "failed") throw new Error(s.error || "Telegram did not accept the file");
      if (!s.throttle) return speed.reset();
      onProgress({ loaded: loaded(), stored: s.savedBytes ?? s.storedBytes ?? 0, total: file.size, speed: 0, phase: "waiting" });
      await sleep(3000);
    }
  };

  const sendParts = (missing) => new Promise((resolve, reject) => {
    let done = file.size - missing.reduce((s, i) => s + sizeOf(i), 0);
    const partial = new Map(); // part -> bytes sent so far
    const loaded = () => Math.min(file.size, [...partial.values()].reduce((s, n) => s + n, done));
    let next = 0, running = 0, paused = false, stopped = false, reported = 0;

    const report = (force) => {
      if (paused || stopped || (!force && Date.now() - reported < 250)) return;
      reported = Date.now();
      onProgress({ loaded: loaded(), stored: 0, total: file.size, speed: speed(loaded()), phase: "up" });
    };
    const send = async (i) => {
      const blob = file.slice(i * partSize, i * partSize + sizeOf(i));
      const hash = await sha256Hex(blob);
      let began;
      const reply = await retry(() => {
        began = Date.now();
        return putPart(`${url}/parts/${i}`, headers(), blob, hash, (n) => { partial.set(i, n); report(); }, open);
      });
      onReply(reply);
      partial.delete(i);
      done += blob.size;
      const took = Date.now() - began;
      if (took < FAST_MS) parallel = Math.min(parallel + 1, MAX_PARALLEL);
      else if (took > SLOW_MS) parallel = Math.max(parallel - 1, 1);
      report(true);
      if (reply.throttle && !paused) {
        paused = true;
        await catchUp(loaded);
        paused = false;
      }
    };
    const pump = () => {
      if (stopped) return;
      while (!paused && running < parallel && next < missing.length) {
        running++;
        send(missing[next++]).then(
          () => { running--; pump(); },
          (e) => {
            if (stopped) return;
            stopped = true;
            handle.xhr.abort();
            reject(e);
          }
        );
      }
      if (running === 0 && next >= missing.length) resolve();
    };
    report(true);
    pump();
  });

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
    speed.reset();
    for (let pause = 250; ; pause = Math.min(pause * 1.6, 1500)) { // small files are stored almost at once
      check();
      const s = await retry(() => call("GET", url));
      if (s.status === "completed") {
        remember(null);
        return s.node;
      }
      if (s.status === "failed") throw toError(0, { error: s.error, code: s.errorCode }, "Upload failed");
      onProgress({ loaded: file.size, stored: s.savedBytes ?? s.storedBytes ?? 0, total: file.size, speed: speed(s.savedBytes ?? 0), phase: "saving" });
      await sleep(pause);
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

/** Bytes per second over the last 20 seconds. */
function speedometer() {
  let samples = [];
  const read = (bytes) => {
    const t = Date.now();
    samples.push([t, bytes]);
    while (samples.length > 2 && t - samples[0][0] > 20_000) samples.shift();
    const [t0, b0] = samples[0];
    return t - t0 < 1000 ? 0 : Math.max(0, ((bytes - b0) * 1000) / (t - t0));
  };
  read.reset = () => { samples = []; };
  return read;
}

const size = (n) =>
  n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(2)} GB` : n >= 2 ** 20 ? `${(n / 2 ** 20).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;

function timeLeft(seconds) {
  if (seconds < 60) return "under a minute left";
  const min = Math.round(seconds / 60);
  return min < 60 ? `${min} min left` : `${Math.floor(min / 60)} h ${min % 60} min left`;
}

/** "12.4% · 1.20 GB of 9.80 GB · 5.1 MB/s · 28 min left". Long files get a decimal, or the number seems stuck. */
function progressLine(done, total, speed) {
  if (!total) return "0%";
  const pct = Math.min(100, (100 * done) / total);
  const parts = [`${total >= 2 ** 30 ? (Math.floor(pct * 10) / 10).toFixed(1) : Math.floor(pct)}%`, `${size(done)} of ${size(total)}`];
  if (speed > 0 && done < total) parts.push(`${size(speed)}/s`, timeLeft((total - done) / speed));
  return parts.join(" · ");
}

/** One line for an upload row. */
export function uploadLabel(u) {
  if (u.status === "error") return `failed — ${u.err}`;
  if (u.status === "done") return "stored ✓";
  if (u.status === "queued") return "waiting";
  if (u.phase === "saving") return `saving to Telegram · ${progressLine(u.stored, u.total, u.speed)}`;
  if (u.phase === "waiting") return `${Math.floor(u.pct)}% · waiting for Telegram, ${size(u.stored)} saved`;
  return progressLine(u.loaded || 0, u.total, u.speed);
}
