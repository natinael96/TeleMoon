import { useCallback, useEffect, useState } from "react";
import { api, savedUser, token, refreshMediaToken } from "./api.js";
import { XIcon } from "./icons.jsx";

const SAYS = {
  sign_in: "signed in", sign_in_failed: "tried a wrong password", password_changed: "changed the password", password_reset: "reset the password through Telegram",
  upload: "added", new_version: "added a new version of", create_folder: "made the folder", rename: "renamed", move: "moved",
  trash: "moved to the trash", restore: "restored", delete_forever: "deleted for good", open: "opened", download: "downloaded",
  share_person: "gave access to", unshare_person: "took away access to", link_created: "made a link to", link_removed: "turned off a link to", link_opened: "opened",
  import: "looked for older files in the channel",
};

/** Everything about the account itself: password, who did what, and files from before TeleMoon. */
export default function AccountModal({ user, start = "security", onLogout, onClose }) {
  const [tab, setTab] = useState(start);
  const tabs = [["security", "Security"], ["activity", "Activity"], ["import", "Old files"]];
  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card narrow" role="dialog" aria-label="Your account" onClick={(e) => e.stopPropagation()}>
        <header>
          <span className="upname mono">@{user.handle}</span>
          <div>
            <button type="button" className="ghost" onClick={onLogout}>Sign out</button>
            <button type="button" className="ghost" onClick={onClose} aria-label="Close"><XIcon /></button>
          </div>
        </header>
        <div className="tabs" role="tablist">
          {tabs.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
        <div className="sheet">
          {tab === "security" ? <Security user={user} /> : tab === "activity" ? <Activity /> : <OldFiles />}
        </div>
      </div>
    </div>
  );
}

function Security({ user }) {
  const [ready, setReady] = useState(null); // whether Telegram may reset the password
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [forTelegram, setForTelegram] = useState("");
  const [link, setLink] = useState(null);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const check = useCallback(() => api.me().then(({ user: me }) => { setReady(me.can_reset); return me.can_reset; }).catch((e) => setErr(e.message)), []);
  useEffect(() => { check(); }, [check]);
  useEffect(() => {
    if (!link) return;
    const t = setInterval(async () => {
      const s = await api.telegramLink().catch(() => null);
      if (s?.state === "done") { setLink(null); setMsg("Done. This Telegram account can now reset your password."); check(); }
      else if (s?.state === "none") { setLink(null); setErr("That took a while, so the link has expired. Try again."); }
    }, 2000);
    return () => clearInterval(t);
  }, [link, check]);

  const change = async (e) => {
    e.preventDefault(); setErr(""); setMsg("");
    try {
      const { token: fresh } = await api.changePassword({ currentPassword: current, newPassword: next });
      token.set(fresh);
      refreshMediaToken().catch(() => {});
      setCurrent(""); setNext("");
      setMsg("Password changed. Other devices are signed out.");
    } catch (ex) { setErr(ex.message); }
  };
  const linkTelegram = async (e) => {
    e.preventDefault(); setErr(""); setMsg("");
    const tab = window.open("", "_blank"); // during the click, or the browser blocks it
    if (tab) tab.opener = null;
    try {
      const l = await api.startResetLink(forTelegram);
      setLink(l); setForTelegram("");
      if (tab) tab.location = l.url;
    } catch (ex) { tab?.close(); setErr(ex.message); }
  };

  return (
    <>
      <section>
        <h3>If you forget your password</h3>
        {ready === null ? <p className="dim">One moment…</p> : (
          <p className="dim">{ready
            ? "Your Telegram account can reset it: press “Forgot password?” when you sign in."
            : "Nobody can reset it for you yet. Confirm your Telegram account once, and it can."}</p>
        )}
        {ready !== null && (link ? (
          <p role="status">Press Start in Telegram, then come back. Nothing opened? <a href={link.url} target="_blank" rel="noreferrer">Open @{link.botUsername}</a></p>
        ) : (
          <form className="field-row" onSubmit={linkTelegram}>
            <input type="hidden" autoComplete="username" value={user.handle} readOnly />
            <input type="password" value={forTelegram} onChange={(e) => setForTelegram(e.target.value)} placeholder="Your password" aria-label="Your password" autoComplete="current-password" />
            <button className={`btn ${ready ? "" : "btn-moon"}`} disabled={!forTelegram}>{ready ? "Use another Telegram account" : "Confirm my Telegram"}</button>
          </form>
        ))}
      </section>
      <section>
        <h3>Change password</h3>
        <form className="field-row" onSubmit={change}>
          <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} placeholder="Current password" aria-label="Current password" autoComplete="current-password" />
          <input type="password" value={next} onChange={(e) => setNext(e.target.value)} placeholder="New password" aria-label="New password" minLength={6} autoComplete="new-password" />
          <button className="btn" disabled={!current || next.length < 8}>Change</button>
        </form>
      </section>
      {msg && <p role="status">{msg}</p>}
      {err && <p className="err" role="alert">{err}</p>}
    </>
  );
}

function Activity() {
  const [rows, setRows] = useState(null);
  const [next, setNext] = useState(null);
  const [err, setErr] = useState("");
  const load = (before) => api.activity(before)
    .then((d) => { setRows((r) => (before ? [...r, ...d.activity] : d.activity)); setNext(d.next); })
    .catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  return (
    <section>
      <p className="dim">What happened in your drive, by you and by people you shared with. Kept for 180 days.</p>
      {rows?.map((r) => (
        <div className="line" key={r.id}>
          <div className="grow">
            <div className="act"><b>{r.you ? "You" : r.actor}</b> {SAYS[r.action] || r.action}{r.name ? <> <span className="act-name">{r.name}</span></> : null}</div>
            <span className="dim mono">{new Date(r.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}{r.detail ? ` · ${r.detail}` : ""}</span>
          </div>
        </div>
      ))}
      {rows?.length === 0 && <p className="dim">Nothing yet.</p>}
      {!rows && !err && <p className="dim">One moment…</p>}
      {next && <button className="btn" onClick={() => load(next)}>Show older</button>}
      {err && <p className="err" role="alert">{err}</p>}
    </section>
  );
}

function OldFiles() {
  const [job, setJob] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let timer;
    let alive = true;
    const look = async () => {
      try { const s = await api.importStatus(); if (alive) setJob(s); } catch { /* next time */ }
      if (alive) timer = setTimeout(look, 2500);
    };
    look();
    return () => { alive = false; clearTimeout(timer); };
  }, []);
  const act = (step) => { setErr(""); step().then(setJob).catch((e) => setErr(e.message)); };
  const busy = job?.state === "running";
  const pct = job?.total ? Math.floor((100 * job.checked) / job.total) : 0;
  return (
    <section>
      <h3>Files from before TeleMoon</h3>
      <p className="dim">
        Looks through your connected channel and adds the files it finds to the folder “Telegram Inbox”. Nothing is copied or sent again,
        and no Telegram export is needed. For files in another chat, forward them to your channel; new posts are added by themselves.
      </p>
      {job && job.state !== "none" && (
        <p role="status">
          {busy ? `Looking… ${pct}% · ` : job.state === "done" ? "Finished · " : job.state === "stopped" ? "Stopped · " : ""}
          {job.found} {job.found === 1 ? "file" : "files"} added
          {busy && <span className="dim"> · you can close this window</span>}
        </p>
      )}
      {job?.error && <p className="err" role="alert">{job.error}</p>}
      {job && (busy
        ? <button className="btn" onClick={() => act(api.stopImport)}>Stop</button>
        : <button className="btn btn-moon" onClick={() => act(api.startImport)}>{job.state === "none" ? "Look for old files" : "Look again"}</button>)}
      {err && <p className="err" role="alert">{err}</p>}
    </section>
  );
}
