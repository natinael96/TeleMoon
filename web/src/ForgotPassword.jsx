import { useState } from "react";
import { api } from "./api.js";
import { Crescent } from "./icons.jsx";

/** Handle → the bot sends a code to the right Telegram account → new password. */
export default function ForgotPassword({ handle: initial, onDone, onBack }) {
  const [handle, setHandle] = useState(initial || "");
  const [ask, setAsk] = useState(null); // { secret, url, botUsername }
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function start(e) {
    e.preventDefault();
    setErr(""); setBusy(true);
    const tab = window.open("", "_blank"); // during the click, or the browser blocks it
    if (tab) tab.opener = null;
    try {
      const a = await api.forgot(handle.trim());
      setAsk(a);
      if (tab) tab.location = a.url;
    } catch (ex) { tab?.close(); setErr(ex.message); }
    finally { setBusy(false); }
  }
  async function finish(e) {
    e.preventDefault();
    setErr(""); setBusy(true);
    try { onDone(await api.resetPassword({ secret: ask.secret, code, password })); }
    catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  }

  return (
    <form className="auth-card" onSubmit={ask ? finish : start}>
      <div className="auth-logo"><Crescent /><h1>New password</h1></div>
      <p className="auth-sub">
        {ask ? <>Press Start in Telegram. The bot sends you a code. Nothing opened? <a href={ask.url} target="_blank" rel="noreferrer">Open @{ask.botUsername}</a></>
          : "Your Telegram account can set a new one."}
      </p>
      {!ask ? (
        <label>
          Handle
          <div className="at-field">
            <span aria-hidden="true">@</span>
            <input value={handle} onChange={(e) => setHandle(e.target.value.replace(/^@/, ""))} required autoFocus autoComplete="username" spellCheck={false} autoCapitalize="none" />
          </div>
        </label>
      ) : (
        <>
          <label>
            Code from Telegram
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" placeholder="8 digits" required autoFocus />
          </label>
          <label>
            New password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={6} required autoComplete="new-password" />
          </label>
        </>
      )}
      {err && <p className="auth-err" role="alert">{err}</p>}
      <button className="btn btn-moon" disabled={busy}>{busy ? "One moment…" : ask ? "Save and sign in" : "Continue in Telegram"}</button>
      <div className="auth-switch-prompt">
        <p>
          {ask && <><button type="button" className="auth-link-btn" onClick={() => { setAsk(null); setCode(""); setErr(""); }}>Start over</button> · </>}
          <button type="button" className="auth-link-btn" onClick={onBack}>Back to log in</button>
        </p>
      </div>
    </form>
  );
}
