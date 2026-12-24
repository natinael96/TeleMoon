import { useEffect, useState } from "react";
import { api } from "./api.js";
import { fmtBytes as fmtSize } from "./HostCheckModal.jsx";

const STATUS = {
  active: "uploading", finalizing: "storing", completed: "stored", deleted: "deleted",
  aborted: "cancelled", expired: "not finished", failed: "failed",
};
const PROCESSING = {
  queued: "video waiting", probing: "checking video", splitting: "preparing video", uploading: "saving video",
  done: "video ready", failed: "video failed", unavailable: "video not processed", too_large: "video too large to process",
};
const n = (v) => Number(v).toLocaleString();

/** What one API key did: numbers for today and the last 30 days, and every upload with its state. */
export default function ApiUsage({ keyId }) {
  const [usage, setUsage] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const load = async (before) => {
    setLoading(true);
    setError("");
    try {
      const next = await api.getApiKeyUsage(keyId, before);
      setUsage((old) => (before && old ? { ...next, uploads: [...old.uploads, ...next.uploads] } : next));
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, [keyId]);

  if (!usage) {
    return error
      ? <p role="alert" style={{ color: "var(--danger)", fontSize: "0.85rem" }}>{error}</p>
      : <p className="dim" role="status" style={{ fontSize: "0.85rem" }}>Loading usage…</p>;
  }
  const { today, total } = usage;
  const rows = [
    ["Requests", n(today.requests), n(total.requests)],
    ["Refused or failed", n(today.errors), n(total.errors)],
    ["Files uploaded", n(today.files), n(total.files)],
    ["Uploaded", fmtSize(today.uploadedBytes), fmtSize(total.uploadedBytes)],
    ["Downloads", n(today.downloads), n(total.downloads)],
    ["Links opened", n(today.linkOpens), n(total.linkOpens)],
  ];
  const num = { textAlign: "right", padding: "3px 0 3px 12px", whiteSpace: "nowrap" };
  return (
    <div style={{ width: "100%", marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--line)", fontSize: "0.84rem" }}>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr className="dim"><th style={{ textAlign: "left", fontWeight: 400 }}>Usage</th><th style={{ ...num, fontWeight: 400 }}>Today</th><th style={{ ...num, fontWeight: 400 }}>30 days</th></tr>
        </thead>
        <tbody>
          {rows.map(([label, a, b]) => (
            <tr key={label}><td style={{ padding: "3px 0" }}>{label}</td><td className="mono" style={num}>{a}</td><td className="mono" style={num}>{b}</td></tr>
          ))}
        </tbody>
      </table>
      <p className="dim" style={{ margin: "8px 0 14px" }}>
        Stores {fmtSize(usage.storedBytes)} now. {fmtSize(usage.limits.bytesLeftToday)} of {fmtSize(usage.limits.bytesPerDay)} left to upload today.
      </p>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <strong>Uploads</strong>
        <button type="button" className="btn" disabled={loading} onClick={() => load()}>{loading ? "Loading…" : "Refresh"}</button>
      </div>
      {usage.uploads.length === 0 && <p className="dim">Nothing uploaded with this key yet.</p>}
      <ul style={{ listStyle: "none", margin: "8px 0 0", padding: 0, display: "grid", gap: 8 }}>
        {usage.uploads.map((u) => {
          const bad = u.status === "failed" || (u.status === "completed" && ["failed", "unavailable", "too_large"].includes(u.processing));
          return (
            <li key={u.sessionId} style={{ minWidth: 0 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                <span title={u.name} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{u.name}</span>
                <span className="mono dim" style={{ whiteSpace: "nowrap" }}>{fmtSize(u.size)}</span>
              </div>
              <div className={bad ? undefined : "dim"} style={{ fontSize: "0.78rem", overflowWrap: "anywhere", ...(bad && { color: "var(--danger)" }) }}>
                {new Date(u.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} · {STATUS[u.status] || u.status}
                {u.status === "completed" && PROCESSING[u.processing] ? ` · ${PROCESSING[u.processing]}` : ""}
                {u.error ? ` · ${u.error}` : ""}
              </div>
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
      {usage.nextBefore && <button type="button" className="btn" style={{ marginTop: 10 }} disabled={loading} onClick={() => load(usage.nextBefore)}>Show older</button>}
    </div>
  );
}
