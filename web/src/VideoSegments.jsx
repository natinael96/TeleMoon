import { useEffect, useState } from "react";
import { api } from "./api.js";

const fmtBytes = (n) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(2)} GB` : `${Math.max(1, Math.round(n / 2 ** 20))} MB`);
const fmtTime = (s) => {
  if (!s) return "";
  const t = Math.round(s);
  const mm = String(Math.floor(t / 60) % 60).padStart(2, "0");
  const ss = String(t % 60).padStart(2, "0");
  return t >= 3600 ? `${Math.floor(t / 3600)}:${mm}:${ss}` : `${mm}:${ss}`;
};

const RUNNING = {
  queued: "waiting to be split into playable parts…",
  probing: "reading the video…",
  splitting: "splitting into playable parts…",
  uploading: "storing the playable parts…",
};
const STOPPED = {
  none: "This video is stored in pieces that only play here. Split it to get parts that play in Telegram too.",
  failed: "Splitting did not finish. The original is safe.",
  unavailable: "Splitting needs ffmpeg on the server. The original is safe.",
  too_large: "This video is larger than the server is set to split. The original is safe.",
};

/** Playable parts of a video too big for one Telegram message. Renders nothing for other files. */
export default function VideoSegments({ fileId, playing, onPlay }) {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState("");
  const [round, setRound] = useState(0);

  useEffect(() => {
    let timer;
    let alive = true;
    const load = async () => {
      let next = true;
      try {
        const d = await api.segments(fileId);
        if (!alive) return;
        setInfo(d);
        setError("");
        next = Boolean(RUNNING[d.status]);
      } catch (e) {
        if (alive) setError(e.message);
      }
      if (alive && next) timer = setTimeout(load, 4000);
    };
    load();
    return () => { alive = false; clearTimeout(timer); };
  }, [fileId, round]);

  if (!info) return error ? <div className="segments err">{error}</div> : null;
  if (!info.eligible) return null;

  const split = async () => {
    try {
      setInfo(await api.splitVideo(fileId));
      setRound((r) => r + 1);
    } catch (e) { setError(e.message); }
  };

  return (
    <section className="segments" aria-label="Playable parts">
      <div className="segments-head">
        <button type="button" className={`seg ${playing ? "" : "on"}`} onClick={() => onPlay(null)}>Whole video</button>
        {RUNNING[info.status] && <span className="mono dim">{RUNNING[info.status]}</span>}
        {STOPPED[info.status] && (
          <>
            <span className="dim">{STOPPED[info.status]}</span>
            <button type="button" className="btn" onClick={split}>{info.status === "none" ? "Split video" : "Try again"}</button>
          </>
        )}
      </div>
      {info.status === "failed" && info.error && <div className="mono dim">{info.error}</div>}
      {error && <div className="err">{error}</div>}
      {info.segments.map((s) => (
        <div className="segments-row" key={s.fileId}>
          <button type="button" className={`seg ${playing === s.fileId ? "on" : ""}`} onClick={() => onPlay(s.fileId)}>
            Part {s.idx + 1}
          </button>
          <span className="mono dim">{[fmtTime(s.durationSec), fmtBytes(s.size)].filter(Boolean).join(" · ")}</span>
          <a href={api.fileUrl(s.fileId, true)} download={s.filename}>Download</a>
        </div>
      ))}
    </section>
  );
}
