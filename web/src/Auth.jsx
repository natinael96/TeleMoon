import { useEffect, useState } from "react";
import { api, token, savedUser } from "./api.js";
import { useTheme } from "./theme.js";
import ForgotPassword from "./ForgotPassword.jsx";
import AuthCanvas from "./AuthCanvas.jsx";
import { Crescent, SunIcon, MoonIcon } from "./icons.jsx";

export default function Auth({ onAuth, onOpenDrop }) {
  const { theme, toggleTheme } = useTheme();
  const [mode, setMode] = useState("login"); // "login" | "signup" | "forgot"
  const [pubStatus, setPubStatus] = useState(null);

  // Form states
  const [handle, setHandle] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [dropInput, setDropInput] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.publicStatus()
      .then(setPubStatus)
      .catch(() => {
        // Fallback to /status if /public-status isn't reachable
        api.status().then(setPubStatus).catch(() => {});
      });
  }, []);

  function switchMode(newMode) {
    setMode(newMode);
    setErr("");
  }

  async function submit(e) {
    e.preventDefault();
    setErr("");

    const cleanHandle = handle.trim().replace(/^@/, "").toLowerCase();
    if (!cleanHandle) {
      setErr("Handle is required");
      return;
    }
    if (cleanHandle.length < 3 || cleanHandle.length > 32) {
      setErr("Handle must be 3–32 letters, numbers, or underscores");
      return;
    }
    if (!password) {
      setErr("Password is required");
      return;
    }
    if (mode === "signup" && password.length < 8) {
      setErr("Password must be at least 8 characters");
      return;
    }

    if (mode === "signup") {
      if (password !== confirmPassword) {
        setErr("Passwords do not match");
        return;
      }
    }

    setBusy(true);
    try {
      let res;
      if (mode === "signup") {
        res = await api.signup({
          handle: cleanHandle,
          password,
          inviteCode: inviteCode.trim() || undefined,
        });
      } else {
        res = await api.login({
          handle: cleanHandle,
          password,
        });
      }

      if (res.token && res.user) {
        enter(res);
      } else {
        throw new Error("Invalid response received from server");
      }
    } catch (ex) {
      setErr(ex.message || "Authentication failed");
    } finally {
      setBusy(false);
    }
  }

  const enter = (res) => {
    token.set(res.token);
    savedUser.set(res.user);
    onAuth(res.user);
  };

  return (
    <div className="auth-wrap">
      <AuthCanvas />

      <div className="auth-top">
        {pubStatus?.botUsername && (
          <div className="pub-status-badge" title={`Telegram bot @${pubStatus.botUsername}`}>
            <span className={`dot ${pubStatus.telegram === "connected" || pubStatus.clientConnected ? "ok" : "off"}`} />
            <span>@{pubStatus.botUsername}</span>
          </div>
        )}
        <button
          type="button"
          className="theme-toggle"
          onClick={toggleTheme}
          title={theme === "light" ? "Switch to Blue-Black Dark Mode" : "Switch to Creamy Light Mode"}
          aria-label="Toggle theme"
        >
          {theme === "light" ? <MoonIcon /> : <SunIcon />}
          <span>{theme === "light" ? "Dark" : "Light"}</span>
        </button>
      </div>

      <div className="auth-card-container">
        {/* Navigation Tabs */}
        <div className="auth-tabs" role="tablist" aria-label="Account authorization">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "login"}
            className={`auth-tab ${mode === "login" ? "active" : ""}`}
            onClick={() => switchMode("login")}
          >
            Log In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "signup"}
            className={`auth-tab ${mode === "signup" ? "active" : ""}`}
            onClick={() => switchMode("signup")}
          >
            Sign Up
          </button>
        </div>

        {mode === "forgot" ? <ForgotPassword handle={handle} onDone={enter} onBack={() => switchMode("login")} /> : <form className="auth-card" onSubmit={submit}>
          <div className="auth-logo">
            <Crescent />
            <h1>TeleMoon</h1>
          </div>
          <p className="auth-sub">
            {mode === "login"
              ? "Sign in to access your Telegram-backed drive."
              : "Step 1 of 2: pick a name and password. Next you connect Telegram."}
          </p>

          <label>
            Handle
            <div className="at-field">
              <span aria-hidden="true">@</span>
              <input
                value={handle}
                placeholder="moonfriend"
                onChange={(e) => setHandle(e.target.value.replace(/^@/, ""))}
                required
                autoFocus
                autoComplete="username"
                spellCheck={false}
                autoCapitalize="none"
              />
            </div>
          </label>

          <label>
            Password
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              required
              minLength={6}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
            />
          </label>

          {mode === "signup" && (
            <label>
              Confirm Password
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="••••••••"
                required
                minLength={6}
                autoComplete="new-password"
              />
            </label>
          )}

          {mode === "signup" && pubStatus?.signup === "invite" && (
            <label>
              Invite code
              <input value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} required autoComplete="off" spellCheck={false} />
            </label>
          )}

          {mode === "signup" && pubStatus?.signup === "closed" && (
            <p className="auth-err" role="status">This server is not taking new accounts right now.</p>
          )}
          {err && <p className="auth-err" role="alert">{err}</p>}

          <button className="btn btn-moon" disabled={busy || (mode === "signup" && pubStatus?.signup === "closed")}>
            {busy ? "One moment…" : mode === "login" ? "Log In" : "Create Account"}
          </button>

          <div className="auth-switch-prompt">
            {mode === "login" && (
              <p><button type="button" className="auth-link-btn" onClick={() => switchMode("forgot")}>Forgot password?</button></p>
            )}
            {mode === "login" ? (
              <p>
                Don't have an account?{" "}
                <button type="button" className="auth-link-btn" onClick={() => switchMode("signup")}>
                  Sign up
                </button>
              </p>
            ) : (
              <p>
                Already have an account?{" "}
                <button type="button" className="auth-link-btn" onClick={() => switchMode("login")}>
                  Log in
                </button>
              </p>
            )}
          </div>

          <p className="dim" style={{ textAlign: "center", margin: "10px 0 0", fontSize: "0.85rem" }}>
            <a href="https://github.com/natinael96/TeleMoon/releases" target="_blank" rel="noreferrer">Get the app for Windows and Android</a>
          </p>

          {onOpenDrop && (
            <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid var(--line)", textAlign: "center" }}>
              <p style={{ margin: "0 0 10px", fontSize: "0.85rem", color: "var(--muted)" }}>
                Have an upload code or link to send files?
              </p>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  type="text"
                  value={dropInput}
                  onChange={(e) => setDropInput(e.target.value)}
                  placeholder="Small key (e.g. 4829, #qq) or link"
                  style={{
                    flex: 1,
                    padding: "8px 12px",
                    borderRadius: "10px",
                    border: "1px solid var(--line)",
                    background: "var(--ink-2)",
                    color: "var(--text)",
                    fontFamily: "var(--mono)",
                    fontSize: "0.85rem",
                    textAlign: "center",
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (dropInput.trim()) onOpenDrop(dropInput.trim());
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={!dropInput.trim()}
                  onClick={() => onOpenDrop(dropInput.trim())}
                  style={{ padding: "8px 14px", fontSize: "0.85rem" }}
                >
                  Open
                </button>
              </div>
            </div>
          )}
        </form>}
      </div>
    </div>
  );
}
