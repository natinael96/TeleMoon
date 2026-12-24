import { useEffect, useState } from "react";
import { api } from "./api.js";
import { XIcon, ServerIcon } from "./icons.jsx";

export const fmtBytes = (n) => {
  if (!n && n !== 0) return "—";
  if (n === 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log2(n) / 10), u.length - 1);
  return `${(n / 2 ** (10 * i)).toFixed(i ? 2 : 0)} ${u[i]}`;
};

export default function HostCheckModal({ onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api.hostCheck()
      .then(setData)
      .catch((e) => setError(e.message));
  }, []);

  const copyJson = () => {
    if (!data) return;
    navigator.clipboard.writeText(JSON.stringify(data, null, 2));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 560, minHeight: "auto" }} onClick={(e) => e.stopPropagation()}>
        <header>
          <span className="upname" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <ServerIcon /> Host Check
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            {data && (
              <button type="button" className="btn" onClick={copyJson}>
                {copied ? "Copied JSON" : "Copy JSON"}
              </button>
            )}
            <button type="button" className="ghost" onClick={onClose} aria-label="Close"><XIcon /></button>
          </div>
        </header>
        <div className="modal-body" style={{ minHeight: "auto", padding: "20px", display: "block" }}>
          {error ? (
            <div style={{ color: "var(--danger)", fontSize: "0.9rem" }}>{error}</div>
          ) : !data ? (
            <p className="dim">Checking host…</p>
          ) : (
            <div className="mono" style={{ display: "grid", gap: 10, fontSize: "0.82rem" }}>
              <Row label="Node" value={`${data.nodeVersion} (${data.platform}/${data.arch})`} />
              <Row label="CPU" value={`${data.cpuCount} cores`} />
              <Row label="RAM" value={`${fmtBytes(data.ram?.freeBytes)} free / ${fmtBytes(data.ram?.totalBytes)} total`} />
              <Row label="ffmpeg" value={data.ffmpeg} warn={data.ffmpeg === "missing"} />
              <Row label="ffprobe" value={data.ffprobe} warn={data.ffprobe === "missing"} />
              <Row
                label="TMP_DIR"
                value={`${data.storage?.tmpDir?.path} — ${fmtBytes(data.storage?.tmpDir?.freeBytes)} free / ${fmtBytes(data.storage?.tmpDir?.totalBytes)} total (volume: ${data.storage?.tmpDir?.persistentVolume ? "yes" : "no"})`}
                warn={!data.storage?.tmpDir?.persistentVolume}
              />
              <Row
                label="DATA_DIR"
                value={`${data.storage?.dataDir?.path} — ${fmtBytes(data.storage?.dataDir?.freeBytes)} free / ${fmtBytes(data.storage?.dataDir?.totalBytes)} total`}
              />
              <Row
                label="Limits"
                value={`maxUpload=${fmtBytes(data.limits?.maxUploadBytes)}, part=${fmtBytes(data.limits?.uploadPartBytes)}, partMax=${fmtBytes(data.limits?.partMaxBytes)}, direct=${fmtBytes(data.limits?.directUploadMaxBytes)}, concurrency=${data.limits?.workerConcurrency}`}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ label, value, warn = false }) {
  return (
    <div style={{ padding: "8px 10px", border: "1px solid var(--line)", borderRadius: 8, background: "var(--panel-2)" }}>
      <div className="dim" style={{ fontSize: "0.74rem", marginBottom: 2 }}>{label}</div>
      <div style={{ color: warn ? "var(--danger)" : "var(--text)", wordBreak: "break-word" }}>{value}</div>
    </div>
  );
}
