import { useEffect, useRef, useState } from "react";
import { api } from "./api.js";

/** The easy way to link storage: open the bot, pick a channel there, done. */
export default function ConnectTelegram({ onConnected }) {
  const [link, setLink] = useState(null);
  const [state, setState] = useState("idle"); // idle | opening | waiting | started | linking | done
  const [err, setErr] = useState("");
  const finished = useRef(onConnected);
  finished.current = onConnected;

  async function open() {
    setErr("");
    setState("opening");
    // The tab has to open during the click itself, or the browser blocks it.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    try {
      const l = await api.startTelegramLink();
      setLink(l);
      setState("waiting");
      if (tab) tab.location = l.url;
    } catch (e) {
      tab?.close();
      setErr(e.message);
      setState("idle");
    }
  }

  useEffect(() => {
    if (!link) return;
    let stop = false;
    let timer;
    const look = async () => {
      try {
        const s = await api.telegramLink();
        if (stop) return;
        if (s.state === "done") {
          setState("done");
          finished.current(s.channel);
          return;
        }
        if (s.state === "none") {
          setLink(null);
          setState("idle");
          setErr("That took a while, so the link has expired. Press the button again.");
          return;
        }
        setState(s.state);
        setErr(s.error || "");
      } catch { /* try again below */ }
      if (!stop) timer = setTimeout(look, 2000);
    };
    timer = setTimeout(look, 2000);
    return () => { stop = true; clearTimeout(timer); };
  }, [link]);

  const at = state === "linking" || state === "done" ? 3 : state === "started" ? 2 : link ? 1 : 0;
  const steps = [
    "Telegram opens. Press Start.",
    "Press “Choose a channel” and pick one. TeleMoon’s bot is added to it for you.",
    "Come back here. Your drive opens by itself.",
  ];
  return (
    <div className="tg-connect">
      <ol className="tg-steps">
        {steps.map((s, i) => (
          <li key={s} className={i + 1 < at ? "past" : i + 1 === at ? "now" : ""}>{s}</li>
        ))}
      </ol>
      <button type="button" className="btn btn-moon" onClick={open} disabled={state === "opening" || state === "linking"}>
        {state === "opening" ? "One moment…" : state === "linking" ? "Connecting…" : link ? "Open Telegram again" : "Connect Telegram"}
      </button>
      {link && (
        <p className="dim" role="status">
          Waiting for you in Telegram… Nothing opened? <a href={link.url} target="_blank" rel="noreferrer">Open @{link.botUsername}</a>
        </p>
      )}
      {err && <p className="auth-err" role="alert">{err}</p>}
      <p className="dim">No channel yet? In Telegram, choose New Channel, give it any name and keep it Private.</p>
    </div>
  );
}
