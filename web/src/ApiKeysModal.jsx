import { useEffect, useState } from "react";
import { api } from "./api.js";
import ApiUsage from "./ApiUsage.jsx";
import { XIcon, KeyIcon, TrashIcon } from "./icons.jsx";

export default function ApiKeysModal({ onClose }) {
  const [keys, setKeys] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [rootFolderPath, setRootFolderPath] = useState("");
  const [canRead, setCanRead] = useState(true);
  const [canShare, setCanShare] = useState(true);
  const [creating, setCreating] = useState(false);
  const [newRawKey, setNewRawKey] = useState("");
  const [openKey, setOpenKey] = useState(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const data = await api.getApiKeys();
      setKeys(data.apiKeys || []);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const create = async (e) => {
    e.preventDefault();
    if (!name.trim() || creating) return;
    setCreating(true);
    setError("");
    setNewRawKey("");
    try {
      const scopes = ["upload", ...(canRead || canShare ? ["read"] : []), ...(canShare ? ["create_share"] : [])];
      const res = await api.createApiKey({
        name: name.trim(),
        rootFolderPath: rootFolderPath.trim() || name.trim().replace(/[/\\]|\.\.+/g, " ").trim(),
        scopes,
      });
      setNewRawKey(res.rawKey);
      setName("");
      await load();
    } catch (e2) {
      setError(e2.message);
    } finally {
      setCreating(false);
    }
  };

  const revoke = async (id) => {
    setError("");
    try {
      await api.revokeApiKey(id);
      await load();
    } catch (e) {
      setError(e.message);
    }
  };

  const copyKey = () => {
    navigator.clipboard.writeText(newRawKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const fmtDate = (ts) => (ts ? new Date(ts).toLocaleDateString() : "never");

  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 580, minHeight: "auto" }} onClick={(e) => e.stopPropagation()}>
        <header>
          <span className="upname" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <KeyIcon /> API Keys
          </span>
          <button type="button" className="ghost" onClick={onClose} aria-label="Close"><XIcon /></button>
        </header>
        <div className="modal-body" style={{ minHeight: "auto", padding: "20px", display: "block" }}>
          <p className="dim" style={{ margin: "0 0 14px", fontSize: "0.88rem" }}>
            A key lets another app keep its files here. It only sees its own folder.{" "}
            <a href="https://github.com/eyuelkebede20/TeleMoon/blob/main/docs/UPLOADS.md#uploading-with-the-api" target="_blank" rel="noreferrer">How to use it</a>
          </p>
          <form onSubmit={create} style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12, width: "100%", maxWidth: "none", minWidth: 0, boxSizing: "border-box", marginBottom: 20, padding: 14, border: "1px solid var(--line)", borderRadius: 12, background: "var(--panel-2)" }}>
            <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 170px), 1fr))" }}>
              <label style={{ display: "grid", gap: 4, fontSize: "0.84rem" }}>
                <span className="dim">Key name</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. My website"
                  style={{ width: "100%", minWidth: 0, padding: "8px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--ink-2)" }}
                />
              </label>
              <label style={{ display: "grid", gap: 4, fontSize: "0.84rem" }}>
                <span className="dim">Folder it may use</span>
                <input
                  value={rootFolderPath}
                  onChange={(e) => setRootFolderPath(e.target.value)}
                  placeholder={name.trim() || "Same as the name"}
                  style={{ width: "100%", minWidth: 0, padding: "8px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--ink-2)" }}
                />
              </label>
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
              <div style={{ display: "grid", gap: 6, fontSize: "0.85rem" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                  <input type="checkbox" checked={canRead || canShare} disabled={canShare} onChange={(e) => setCanRead(e.target.checked)} />
                  It may download files
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                  <input type="checkbox" checked={canShare} onChange={(e) => setCanShare(e.target.checked)} />
                  Every upload gets a public link
                </label>
              </div>
              <button type="submit" className="btn btn-moon" disabled={!name.trim() || creating}>
                {creating ? "Creating…" : "Create API key"}
              </button>
            </div>
          </form>

          {newRawKey && (
            <div style={{ width: "100%", boxSizing: "border-box", marginBottom: 18, padding: 14, border: "1px solid var(--moon-deep)", borderRadius: 12, background: "var(--ink-2)" }}>
              <div style={{ fontSize: "0.85rem", marginBottom: 8, color: "var(--moon)" }}>
                Copy this API key now — it will never be shown again.
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  readOnly
                  value={newRawKey}
                  onClick={(e) => e.target.select()}
                  className="mono"
                  style={{ flex: 1, padding: "8px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--panel)" }}
                />
                <button type="button" className="btn" onClick={copyKey}>{copied ? "Copied" : "Copy"}</button>
              </div>
            </div>
          )}

          {error && <div style={{ color: "var(--danger)", fontSize: "0.85rem", marginBottom: 12 }}>{error}</div>}

          {loading ? (
            <p className="dim">Loading keys…</p>
          ) : keys.length === 0 ? (
            <p className="dim">No API keys created yet.</p>
          ) : (
            <div style={{ display: "grid", gap: 8 }}>
              {keys.map((k) => (
                <div
                  key={k.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 12,
                    padding: "10px 12px",
                    border: "1px solid var(--line)",
                    borderRadius: 10,
                    background: "var(--panel-2)",
                    opacity: k.revokedAt && openKey !== k.id ? 0.55 : 1,
                  }}
                >
                  <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                    <div style={{ fontWeight: 600, fontSize: "0.92rem" }}>
                      {k.name}{" "}
                      {k.revokedAt && <span className="mono" style={{ color: "var(--danger)" }}>· revoked</span>}
                    </div>
                    <div className="mono dim" style={{ fontSize: "0.78rem", marginTop: 2 }}>
                      {k.prefix}…{k.last4} · folder: {k.rootFolderPath} · {(k.scopes || []).join(", ")}
                    </div>
                    <div className="mono dim" style={{ fontSize: "0.75rem", marginTop: 2 }}>
                      created {fmtDate(k.createdAt)} · last used {fmtDate(k.lastUsedAt)}
                    </div>
                  </div>
                  <button type="button" className="btn" aria-expanded={openKey === k.id} onClick={() => setOpenKey(openKey === k.id ? null : k.id)}>
                    {openKey === k.id ? "Hide usage" : "Usage"}
                  </button>
                  {!k.revokedAt && (
                    <button type="button" className="ghost danger" onClick={() => revoke(k.id)} title="Revoke API key">
                      <TrashIcon />
                    </button>
                  )}
                  {openKey === k.id && <ApiUsage keyId={k.id} />}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
