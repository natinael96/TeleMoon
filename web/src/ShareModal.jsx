import { useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import { XIcon } from "./icons.jsx";

const DAY = 86400;
const EXPIRY = [["", "Never expires"], [String(DAY), "1 day"], [String(7 * DAY), "7 days"], [String(30 * DAY), "30 days"]];
const linkUrl = (l) => window.location.origin + (l.code ? `/s/${l.code}` : `/api/share/${l.id}/content`);
const date = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** People with access, and links for everyone else. For files and folders; owners only. */
export default function ShareModal({ node, onUploadLink, onClose }) {
  const folder = node.type === "folder";
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [handle, setHandle] = useState("");
  const [role, setRole] = useState("viewer");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [expiry, setExpiry] = useState("");
  const [copied, setCopied] = useState("");
  const first = useRef(null);

  const load = () => api.sharing(node.id).then(setInfo).catch((e) => setErr(e.message));
  useEffect(() => { load(); first.current?.focus(); }, [node.id]);

  const act = async (step) => {
    setBusy(true); setErr("");
    try { await step(); await load(); return true; }
    catch (e) { setErr(e.message); return false; }
    finally { setBusy(false); }
  };
  const copy = async (l) => {
    try {
      await navigator.clipboard.writeText(linkUrl(l));
      setCopied(l.id);
      setTimeout(() => setCopied(""), 2000);
    } catch { setErr("Could not copy. Select the link and copy it by hand."); }
  };

  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card narrow" role="dialog" aria-label={`Share ${node.name}`} onClick={(e) => e.stopPropagation()}>
        <header>
          <span className="upname">Share “{node.name}”</span>
          <button type="button" className="ghost" onClick={onClose} aria-label="Close"><XIcon /></button>
        </header>
        <div className="sheet">
          <section>
            <h3>People</h3>
            <form className="field-row" onSubmit={async (e) => {
              e.preventDefault();
              if (await act(() => api.setPerson(node.id, handle, role))) setHandle("");
            }}>
              <input ref={first} value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="@handle" aria-label="Their TeleMoon handle"
                autoCapitalize="none" spellCheck={false} />
              {folder && (
                <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="What they may do">
                  <option value="viewer">Can view</option>
                  <option value="editor">Can edit</option>
                </select>
              )}
              <button className="btn btn-moon" disabled={busy || !handle.trim()}>Add</button>
            </form>
            <p className="dim">
              {folder
                ? "Viewers can open and download. Editors can also upload, rename, move and delete what is inside. What they add belongs to you."
                : "They can open and download this file. To let someone edit, share its folder."}
            </p>
            {info?.people.map((p) => (
              <div className="line" key={p.handle}>
                <span className="mono grow">@{p.handle}</span>
                {folder ? (
                  <select value={p.role} disabled={busy} aria-label={`What @${p.handle} may do`}
                    onChange={(e) => act(() => api.setPerson(node.id, p.handle, e.target.value))}>
                    <option value="viewer">Can view</option>
                    <option value="editor">Can edit</option>
                  </select>
                ) : <span className="dim">Can view</span>}
                <button className="ghost danger" disabled={busy} onClick={() => act(() => api.removePerson(node.id, p.handle))}>Remove</button>
              </div>
            ))}
            {info && info.people.length === 0 && <p className="dim">Only you, so far.</p>}
          </section>

          <section>
            <h3>Links</h3>
            <form className="field-row" onSubmit={(e) => {
              e.preventDefault();
              act(async () => {
                const { link } = await api.share(node.id, { code: code.trim() || undefined, password: password || undefined, expiresInSec: expiry ? Number(expiry) : undefined });
                setPassword(""); setCode("");
                await copy(link);
              });
            }}>
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Short name, e.g. 4829 (optional)" aria-label="Short name for the link"
                maxLength={40} autoComplete="off" autoCapitalize="none" spellCheck={false} />
              <input type="text" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password (optional)" aria-label="Password for the link"
                minLength={4} autoComplete="off" />
              <select value={expiry} onChange={(e) => setExpiry(e.target.value)} aria-label="When the link stops working">
                {EXPIRY.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              </select>
              <button className="btn" disabled={busy}>Make link</button>
            </form>
            <p className="dim">Anyone who has a link can download {folder ? "this folder as a zip" : "this file"}, no account needed. Short names and numbers need a password.</p>
            {info?.links.map((l) => (
              <div className="line" key={l.id}>
                <div className="grow">
                  <input className="mono link-text" readOnly value={linkUrl(l)} aria-label="Link" onClick={(e) => e.target.select()} />
                  <span className="dim mono">
                    {[date(l.createdAt), l.hasPassword && "password", l.expiresAt ? `until ${date(l.expiresAt)}` : "no end date", l.viaApi && "made by the API"].filter(Boolean).join(" · ")}
                  </span>
                </div>
                <button className="btn" onClick={() => copy(l)}>{copied === l.id ? "Copied" : "Copy"}</button>
                <button className="ghost danger" disabled={busy} onClick={() => act(() => api.removeLink(l.id))}>Turn off</button>
              </div>
            ))}
          </section>

          {folder && onUploadLink && (
            <section>
              <h3>Receive files</h3>
              <button className="btn" onClick={onUploadLink}>Upload link for this folder…</button>
            </section>
          )}
          {!info && !err && <p className="dim">One moment…</p>}
          {err && <p className="err" role="alert">{err}</p>}
        </div>
      </div>
    </div>
  );
}
