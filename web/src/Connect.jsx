import { useEffect, useState } from "react";
import { api, savedUser } from "./api.js";
import { useTheme } from "./theme.js";
import ConnectTelegram from "./ConnectTelegram.jsx";
import { Crescent, LinkIcon, MegaphoneIcon, UsersIcon, SunIcon, MoonIcon } from "./icons.jsx";

// Link a storage channel: paste a private t.me/+… link (user session joins it),
// an @name, or a -100… id — or pick from channels this account already has.
export default function Connect({ status, user, canSkip, onDone, onLogout, onUserUpdate }) {
  const { theme, toggleTheme } = useTheme();
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [dialogs, setDialogs] = useState(null);
  const [dlgErr, setDlgErr] = useState("");
  const offline = !status.mode; // no Telegram client at all
  const isAdmin = !!user?.is_admin; // pasting any channel is for the server's admins only

  function connected(channelId) {
    const updatedUser = { ...(savedUser.get() || user), channel_id: channelId };
    savedUser.set(updatedUser);
    onUserUpdate?.(updatedUser);
    onDone?.();
  }

  useEffect(() => {
    if (offline || !isAdmin || status.mode === "bot") return;
    api.dialogs()
      .then((d) => setDialogs(d.dialogs))
      .catch((e) => setDlgErr(e.message));
  }, [offline, isAdmin, status.mode]);

  async function connect(ref, titleHint) {
    setBusy(true); setErr("");
    try {
      const res = await api.connect(ref);
      connected(res?.id || ref);
    }
    catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  }

  return (
    <div className="connect-wrap">
      <div className="connect-head">
        <div className="brand"><Crescent /><span>TeleMoon</span></div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <button
            type="button"
            className="theme-toggle"
            onClick={toggleTheme}
            title={theme === "light" ? "Switch to Blue-Black Dark Mode" : "Switch to Creamy Light Mode"}
            aria-label="Toggle theme"
          >
            {theme === "light" ? <MoonIcon /> : <SunIcon />}
          </button>
          {canSkip && <button className="ghost" onClick={onDone}>Back to drive</button>}
          <button className="ghost" onClick={onLogout}>Sign out</button>
        </div>
      </div>

      <div className="connect-hero">
        <h1>Link your storage</h1>
        <p className="dim">
          {canSkip
            ? <>Currently linked to <b>{status.channel}</b>. Switching doesn’t move files already stored there.</>
            : "Your files live in a private Telegram channel that belongs to you."}
        </p>

        {offline ? (
          <div className="notice-box">
            <p><b>Telegram is offline on the server.</b></p>
            <p className="dim">{status.error}</p>
            <p className="dim">
              Fill <span className="mono">server/.env</span> (TG_API_ID, TG_API_HASH, and a bot token
              or user session) and restart, then come back here.
            </p>
          </div>
        ) : status.mode === "bot" ? (
          <ConnectTelegram onConnected={(c) => connected(c.id)} />
        ) : !isAdmin ? (
          <div className="notice-box"><p className="dim">Ask the person who runs this server to link your storage.</p></div>
        ) : null}
        {!offline && isAdmin && status.mode === "bot" && <p className="dim">Admin: or paste a channel the bot is already in.</p>}
        {!offline && isAdmin && (
          <form className="linkbox" onSubmit={(e) => { e.preventDefault(); connect(link); }}>
            <LinkIcon />
            <input
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="https://t.me/+…  ·  https://t.me/c/…  ·  @channel  ·  -100…"
              spellCheck={false}
            />
            <button className={`btn ${status.mode === "bot" ? "" : "btn-moon"}`} disabled={busy || !link.trim()}>
              {busy ? "Linking…" : "Connect"}
            </button>
          </form>
        )}
        {err && <p className="auth-err" role="alert">{err}</p>}
      </div>

      {!offline && isAdmin && status.mode !== "bot" && (
        <section className="dialogs">
          <h2>Your channels &amp; groups</h2>
          {dialogs === null && !dlgErr && <p className="dim">Looking through your sky…</p>}
          {dlgErr && (
            <div className="notice-box">
              <p className="dim">{dlgErr}</p>
            </div>
          )}
          {dialogs && dialogs.length === 0 && <p className="dim">No channels or groups on this account yet.</p>}
          {dialogs && dialogs.length > 0 && (
            <div className="cards">
              {dialogs.map((d) => (
                <button key={d.id} disabled={busy}
                  className={`card pick ${d.current ? "current" : ""}`}
                  onClick={() => connect(d.id, d.title)} title={d.title}>
                  <div className="card-ico">{d.group ? <UsersIcon /> : <MegaphoneIcon />}</div>
                  <div className="card-name">{d.title}</div>
                  <div className="card-meta mono dim">
                    {d.username ? `@${d.username}` : "private"} · {d.group ? "group" : "channel"}
                    {d.current ? " · linked" : ""}
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
