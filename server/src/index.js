import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import compression from "compression";
import mongoose from "mongoose";
import { cfg } from "./config.js";
import { connectDB, pinLegacyChunks } from "./db.js";
import { getDiskStats } from "./ffmpeg.js";
import { api, shortLinks } from "./routes.js";
import { initTelegram, tg } from "./telegram.js";
import { startBackgroundJobs } from "./jobs.js";
import { resumeImports } from "./channel-import.js";
import { learnPublicUrl } from "./keepalive.js";
import { securityHeaders } from "./security-headers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "../../web/dist");

function spawnWorkerProcess() {
  if (cfg.disableWorkerSpawn) return null;
  const workerScript = path.join(__dirname, "worker.js");
  let child = null;
  let shuttingDown = false;

  const start = () => {
    if (shuttingDown) return;
    child = fork(workerScript, [], { stdio: "inherit" });
    child.on("exit", (code, signal) => {
      if (!shuttingDown && code !== 0) {
        console.warn(`[worker] exited (code=${code}, signal=${signal}); restarting in 5s`);
        setTimeout(start, 5000);
      }
    });
  };

  start();

  return () => {
    shuttingDown = true;
    child?.kill("SIGTERM");
  };
}

(async () => {
  await connectDB();
  await pinLegacyChunks();

  if (process.env.NODE_ENV === "production" && !cfg.publicUrl) {
    console.warn("[config] PUBLIC_URL is unset in production; shared links will rely on request Host headers.");
  }

  const app = express();
  app.disable("x-powered-by");
  app.set("query parser", "simple"); // ?a[$ne]=1 stays text
  app.use(securityHeaders(dist));
  // Text only. Files are streamed as they are, and live updates must not wait in a buffer.
  app.use(compression({
    filter: (_req, res) =>
      !res.getHeader("Content-Disposition") && !/event-stream/.test(String(res.getHeader("Content-Type"))) &&
      compression.filter(_req, res),
  }));
  app.use(express.json({ limit: "2mb" })); // metadata only; parts are raw streams

  // Auto-learn public URL for self-ping keep-alive (only when PUBLIC_URL not explicitly pinned)
  app.use((req, _res, next) => {
    if (!cfg.publicUrl) {
      const host = req.headers.host;
      if (host && !host.includes("localhost") && !host.includes("127.0.0.1") && !host.includes("0.0.0.0")) {
        const proto = req.headers["x-forwarded-proto"] || (req.secure ? "https" : "http");
        learnPublicUrl(`${proto}://${host}`);
      }
    }
    next();
  });

  // Lightweight ping for keep-alive + full dependency healthcheck
  app.get("/ping", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "TeleMoon",
      time: Date.now(),
      uptime: Math.floor(process.uptime()),
    });
  });

  app.get("/health", async (_req, res) => {
    const dbConnected = mongoose.connection.readyState === 1;
    const disk = await getDiskStats(cfg.tmpDir).catch(() => ({ freeBytes: 0, totalBytes: 0 }));
    const ok = dbConnected;
    res.status(ok ? 200 : 503).json({
      status: ok ? "ok" : "degraded",
      service: "TeleMoon",
      db: dbConnected ? "connected" : "disconnected",
      telegram: tg.ready ? "connected" : tg.client ? "client_only" : "offline",
      tmpDiskFreeBytes: disk.freeBytes,
      time: Date.now(),
      uptime: Math.floor(process.uptime()),
    });
  });

  app.use("/api", api);
  app.use("/s", shortLinks);

  // Serve the built web app when web/dist exists (single-service deploy).
  if (fs.existsSync(dist)) {
    app.use("/assets", express.static(path.join(dist, "assets"), { immutable: true, maxAge: "1y", fallthrough: false })); // names change with content
    app.use(express.static(dist, { setHeaders: (res) => res.set("Cache-Control", "no-cache") }));
    app.get("/{*path}", (req, res, next) => {
      if (req.path.startsWith("/api")) return next();
      res.set("Cache-Control", "no-cache").sendFile(path.join(dist, "index.html"));
    });
  }

  app.use((err, _req, res, _next) => {
    if (!(err?.status < 500)) console.error("[server error]", err);
    if (res.headersSent) return;
    res.status(err?.status || 500).json({ error: err?.status ? err.message : "Internal server error" });
  });

  const server = app.listen(cfg.port, () =>
    console.log(`TeleMoon server → http://localhost:${cfg.port}`)
  );
  // Node gives a request 5 minutes by default, which cuts off upload parts on slow connections.
  server.requestTimeout = 30 * 60 * 1000;

  startBackgroundJobs();
  const stopWorker = spawnWorkerProcess();

  // Finish what is being answered, then leave. Live updates never finish by themselves, hence the limit.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    stopWorker?.();
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  initTelegram().then(resumeImports).catch((e) => {
    tg.error = e.message;
    console.error("[tg] init failed:", e.message);
  });
})();
