import { useEffect, useState } from "react";
import { api } from "./api.js";
import { XIcon, KeyIcon, TrashIcon } from "./icons.jsx";

export default function ApiKeysModal({ onClose }) {
  const [keys, setKeys] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [rootFolderPath, setRootFolderPath] = useState("Senay SMM");
  const [canShare, setCanShare] = useState(true);
  const [creating, setCreating] = useState(false);
  const [newRawKey, setNewRawKey] = useState("");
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
      const scopes = canShare ? ["upload", "create_share"] : ["upload"];
      const res = await api.createApiKey({
        name: name.trim(),
        rootFolderPath: rootFolderPath.trim() || "/",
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
          <form onSubmit={create} style={{ display: "grid", gap: 12, marginBottom: 20, padding: 14, border: "1px solid var(--line)", borderRadius: 12, background: "var(--panel-2)" }}>
            <div style={{ display: "grid", gap: 8, gridTemplateColumns: "1fr 1fr" }}>
              <label style={{ display: "grid", gap: 4, fontSize: "0.84rem" }}>
                <span className="dim">Key name</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Senay SMM Prod"
                  style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--ink-2)" }}
                />
              </label>
              <label style={{ display: "grid", gap: 4, fontSize: "0.84rem" }}>
                <span className="dim">Root folder scope</span>
                <input
                  value={rootFolderPath}
                  onChange={(e) => setRootFolderPath(e.target.value)}
                  placeholder="Senay SMM"
                  style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--ink-2)" }}
                />
              </label>
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "0.85rem", cursor: "pointer" }}>
                <input type="checkbox" checked={canShare} onChange={(e) => setCanShare(e.target.checked)} />
                Allow creating public share URLs
              </label>
              <button type="submit" className="btn btn-moon" disabled={!name.trim() || creating}>
                {creating ? "Creating…" : "Create API key"}
              </button>
            </div>
          </form>

          {newRawKey && (
            <div style={{ marginBottom: 18, padding: 14, border: "1px solid var(--moon-deep)", borderRadius: 12, background: "var(--ink-2)" }}>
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
                    gap: 12,
                    padding: "10px 12px",
                    border: "1px solid var(--line)",
                    borderRadius: 10,
                    background: "var(--panel-2)",
                    opacity: k.revokedAt ? 0.55 : 1,
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: "0.92rem" }}>
                      {k.name}{" "}
                      {k.revokedAt && <span className="mono" style={{ color: "var(--danger)" }}>· revoked</span>}
                    </div>
                    <div className="mono dim" style={{ fontSize: "0.78rem", marginTop: 2 }}>
                      {k.prefix}…{k.last4} · root: {k.rootFolderPath} · scopes: {(k.scopes || []).join(", ")}
                    </div>
                    <div className="mono dim" style={{ fontSize: "0.75rem", marginTop: 2 }}>
                      created {fmtDate(k.createdAt)} · last used {fmtDate(k.lastUsedAt)}
                    </div>
                  </div>
                  {!k.revokedAt && (
                    <button type="button" className="ghost danger" onClick={() => revoke(k.id)} title="Revoke API key">
                      <TrashIcon />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
