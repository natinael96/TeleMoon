import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { cfg } from "./config.js";
import { getSetting, setSetting } from "./db.js";

const state = {
  enabled: cfg.pingEnabled,
  intervalMin: cfg.pingIntervalMin,
  targetUrl: cfg.pingUrl || "",
  isCustomUrl: Boolean(cfg.pingUrl),
  lastPingAt: null,
  lastStatus: null,
  lastDurationMs: null,
  pingCount: 0,
  failCount: 0,
  timer: null,
};

function normalizePingUrl(base) {
  if (!base) return "";
  let clean = base.trim().replace(/\/+$/, "");
  if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
    clean = `https://${clean}`;
  }
  if (!clean.endsWith("/api/ping") && !clean.endsWith("/ping")) {
    clean = `${clean}/api/ping`;
  }
  return clean;
}

/**
 * Automatically learns the public URL from inbound HTTP requests
 * (e.g. from x-forwarded-proto + host).
 */
export function learnPublicUrl(rawUrl) {
  if (!rawUrl || state.isCustomUrl) return;
  const normalized = normalizePingUrl(rawUrl);
  if (!normalized) return;

  try {
    validatePublicHttpUrl(normalized); // whoever sends a request picks its Host header
  } catch (_) {
    return;
  }

  if (state.targetUrl !== normalized) {
    state.targetUrl = normalized;
    try {
      setSetting("public_url", normalized).catch(() => {});
      console.log(`[keep-alive] learned public URL from request: ${normalized}`);
    } catch (_) {}
  }
}

/**
 * Execute an immediate ping to the keep-alive URL.
 */
export async function triggerPing() {
  if (!state.enabled) {
    return { ok: false, error: "keep-alive is currently disabled" };
  }

  // Determine target URL
  let target = state.targetUrl;
  if (!target) {
    try {
      const saved = await getSetting("public_url");
      if (saved) {
        target = normalizePingUrl(saved);
        state.targetUrl = target;
      }
    } catch (_) {}
  }

  // Fallback to local server if no external URL is known yet
  const urlToPing = target || `http://localhost:${cfg.port}/api/ping`;
  const startTime = Date.now();

  try {
    const headers = { Accept: "application/json", "X-Keep-Alive": "1" };
    const res = target
      ? await publicRequest(target, { headers, timeoutMs: 15000 })
      : await fetch(urlToPing, { headers, signal: AbortSignal.timeout(15000) }); // ourselves

    const duration = Date.now() - startTime;
    state.lastPingAt = Date.now();
    state.lastStatus = res.status;
    state.lastDurationMs = duration;
    state.pingCount++;

    if (res.ok) {
      console.log(`[keep-alive] pinged ${urlToPing} -> ${res.status} OK (${duration}ms)`);
      return { ok: true, status: res.status, durationMs: duration, url: urlToPing };
    } else {
      console.warn(`[keep-alive] pinged ${urlToPing} -> HTTP ${res.status}`);
      return { ok: false, status: res.status, durationMs: duration, url: urlToPing };
    }
  } catch (err) {
    const duration = Date.now() - startTime;
    state.lastPingAt = Date.now();
    state.lastStatus = err.name === "TimeoutError" ? "TIMEOUT" : (err.code || err.message);
    state.lastDurationMs = duration;
    state.failCount++;
    console.warn(`[keep-alive] ping to ${urlToPing} failed (${duration}ms): ${err.message}`);
    return { ok: false, error: err.message, durationMs: duration, url: urlToPing };
  }
}

/**
 * Returns current keep-alive statistics and settings.
 */
export function getKeepAliveStatus() {
  return {
    enabled: state.enabled,
    targetUrl: state.targetUrl || null,
    intervalMin: state.intervalMin,
    lastPingAt: state.lastPingAt,
    lastStatus: state.lastStatus,
    lastDurationMs: state.lastDurationMs,
    pingCount: state.pingCount,
    failCount: state.failCount,
    uptimeSec: Math.floor(process.uptime()),
  };
}

const privateNets = new net.BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) privateNets.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of [["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) {
  privateNets.addSubnet(ip, bits, "ipv6");
}
const isPrivateIp = (ip) => privateNets.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");

export function validatePublicHttpUrl(rawUrl, label = "URL") {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw Object.assign(new Error(`Invalid ${label}`), { status: 400 });
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    /(^|\.)(localhost|local|internal)$/.test(host) ||
    (net.isIP(host) && isPrivateIp(host))
  ) {
    throw Object.assign(new Error(`${label} must be a public web address`), { status: 400 });
  }
  return parsed.toString();
}

/**
 * A request to an address somebody else chose. The name is looked up once and the connection goes to exactly the
 * address that was checked, so a public name cannot lead inside. Redirects are not followed. Resolves to { status }.
 */
export async function publicRequest(url, { method = "GET", headers = {}, body = null, timeoutMs = 10_000, lookup = dns.lookup } = {}) {
  const target = new URL(validatePublicHttpUrl(url));
  const checked = (host, options, cb) =>
    lookup(host, { ...options, all: true }, (err, found) => {
      if (err) return cb(err);
      if (!found.length || found.some((a) => isPrivateIp(a.address))) return cb(new Error(`${host} is not a public address`));
      options.all ? cb(null, found) : cb(null, found[0].address, found[0].family);
    });
  return new Promise((resolve, reject) => {
    const r = (target.protocol === "https:" ? https : http).request(
      target,
      { method, lookup: checked, signal: AbortSignal.timeout(timeoutMs), headers: { ...headers, ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}) } },
      (res) => {
        resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300 });
        res.destroy(); // nobody reads the answer
      }
    );
    r.on("error", reject);
    r.end(body);
  });
}

/**
 * Update keep-alive configuration at runtime.
 */
export function updateKeepAliveConfig({ url, enabled, intervalMin }) {
  if (typeof enabled === "boolean") {
    state.enabled = enabled;
  }
  if (typeof intervalMin === "number" && intervalMin >= 1) {
    state.intervalMin = intervalMin;
    restartTimer();
  }
  if (typeof url === "string") {
    if (url.trim()) {
      const normalized = normalizePingUrl(url);
      validatePublicHttpUrl(normalized, "Keep-alive URL");
      state.targetUrl = normalized;
      state.isCustomUrl = true;
      setSetting("public_url", normalized).catch(() => {});
    } else {
      state.targetUrl = "";
      state.isCustomUrl = false;
      setSetting("public_url", "").catch(() => {});
    }
  }
  return getKeepAliveStatus();
}

function restartTimer() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  if (state.enabled && state.intervalMin > 0) {
    const ms = state.intervalMin * 60 * 1000;
    state.timer = setInterval(() => {
      triggerPing().catch((e) => console.error("[keep-alive scheduled error]", e.message));
    }, ms);
    state.timer.unref?.();
  }
}

export function stopKeepAlive() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

/**
 * Initialize the keep-alive background worker.
 */
export async function startKeepAlive() {
  // Load saved setting if no env override
  if (!state.targetUrl) {
    try {
      const saved = await getSetting("public_url");
      if (saved) {
        state.targetUrl = normalizePingUrl(saved);
      }
    } catch (_) {}
  }

  restartTimer();

  const targetDesc = state.targetUrl || "(will auto-learn from first inbound request)";
  console.log(`[keep-alive] active: pinging ${targetDesc} every ${state.intervalMin}m`);

  // Run initial test ping 15 seconds after server boots up
  const initTimer = setTimeout(() => {
    if (state.enabled) {
      triggerPing().catch(() => {});
    }
  }, 15000);
  initTimer.unref?.();
}
