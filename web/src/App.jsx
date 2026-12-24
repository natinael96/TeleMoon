import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { api, token, savedUser, refreshMediaToken, clearMediaToken } from "./api.js";
import { Crescent } from "./icons.jsx";

// Each visitor needs one of these, not all four.
const Auth = lazy(() => import("./Auth.jsx"));
const Connect = lazy(() => import("./Connect.jsx"));
const Drive = lazy(() => import("./Drive.jsx"));
const DropUpload = lazy(() => import("./DropUpload.jsx"));

function getDropCodeFromUrl() {
  const path = window.location.pathname || "";
  const match = path.match(/^\/(?:d|drop|u)\/([^/?#]+)/i);
  if (match) return decodeURIComponent(match[1]);

  const searchParams = new URLSearchParams(window.location.search || "");
  const queryCode = searchParams.get("d") || searchParams.get("drop") || searchParams.get("code");
  if (queryCode) return queryCode;

  const hash = window.location.hash || "";
  const hashMatch = hash.match(/^#\/?(?:d|drop|u)?\/?([^/?#]+)/i);
  if (hashMatch && hashMatch[1] && !hashMatch[1].startsWith("access_token")) {
    return decodeURIComponent(hashMatch[1]);
  }
  return null;
}

export default function App() {
  return <Suspense fallback={<div className="boot"><Crescent /></div>}><Screens /></Suspense>;
}

function Screens() {
  const [dropCode, setDropCode] = useState(() => getDropCodeFromUrl());
  const [user, setUser] = useState(() => {
    const u = token.get() ? savedUser.get() : null;
    return u?.handle ? u : null;
  });
  const [status, setStatus] = useState(null);
  const [managing, setManaging] = useState(false);
  const [checkingSession, setCheckingSession] = useState(() => Boolean(token.get()));

  useEffect(() => {
    const onPop = () => setDropCode(getDropCodeFromUrl());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const openDrop = (code) => {
    if (!code) return;
    let clean = String(code).trim();
    clean = clean.replace(/^https?:\/\/[^/]+/i, "");
    clean = clean.replace(/^\/?#+\/?/, "");
    clean = clean.replace(/^\/?(?:d|drop|u)\//i, "");
    clean = clean.split(/[?#]/)[0].replace(/\/+$/, "").replace(/^#+/, "").trim();
    if (!clean) return;
    window.history.pushState(null, "", `/d/${encodeURIComponent(clean)}`);
    setDropCode(clean);
  };

  const exitDrop = () => {
    window.history.pushState(null, "", "/");
    setDropCode(null);
  };

  const refreshStatus = useCallback(
    () => api.status().then(setStatus).catch(() => setStatus({ telegram: "offline", error: "server unreachable" })),
    []
  );

  const logout = useCallback(() => {
    api.logout().catch(() => {});
    clearMediaToken();
    token.clear();
    savedUser.clear();
    setUser(null);
    setStatus(null);
    setManaging(false);
  }, []);

  // Validate and refresh existing session with server on initial boot
  useEffect(() => {
    const t = token.get();
    if (!t) {
      setCheckingSession(false);
      return;
    }
    api.me()
      .then((res) => {
        if (res?.user) {
          savedUser.set(res.user);
          setUser(res.user);
        }
      })
      .catch((err) => {
        console.warn("[session] stored token invalid or expired:", err.message);
        logout();
      })
      .finally(() => {
        setCheckingSession(false);
      });
  }, [logout]);

  useEffect(() => {
    if (!user) return;
    // The media token first: pictures and previews need it as soon as the drive shows.
    refreshMediaToken().catch(() => {}).then(refreshStatus);
    const timer = setInterval(() => {
      refreshMediaToken().catch(() => {});
    }, 10 * 60 * 1000);
    return () => clearInterval(timer);
  }, [user, refreshStatus]);

  if (dropCode) {
    return <DropUpload code={dropCode} onExit={exitDrop} />;
  }

  if (checkingSession) {
    return <div className="boot"><Crescent /></div>;
  }

  if (!user) return <Auth onAuth={setUser} onOpenDrop={openDrop} />;
  if (!status) return <div className="boot"><Crescent /></div>;

  const serverClientDown = !status.mode && !status.clientConnected && status.telegram !== "connected";
  if (serverClientDown || !user.channel_id || managing)
    return (
      <Connect
        status={status}
        user={user}
        canSkip={!!user.channel_id && (status.telegram === "connected" || !!status.mode || !!status.clientConnected)}
        onDone={() => {
          setManaging(false);
          const u = savedUser.get();
          if (u) setUser(u);
          refreshStatus();
        }}
        onUserUpdate={(updated) => {
          savedUser.set(updated);
          setUser(updated);
        }}
        onLogout={logout}
      />
    );

  return (
    <Drive
      user={user}
      onLogout={logout}
      onStorage={() => setManaging(true)}
      onOpenDrop={openDrop}
    />
  );
}
