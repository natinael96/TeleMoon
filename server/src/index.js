import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { cfg } from "./config.js";
import { connectDB, pinLegacyChunks } from "./db.js";
import { getDiskStats } from "./ffmpeg.js";
import { api, shortLinks } from "./routes.js";
import { initTelegram, tg } from "./telegram.js";
import { startBackgroundJobs } from "./jobs.js";
import { resumeImports } from "./channel-import.js";
import { learnPublicUrl } from "./keepalive.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

  const stop = () => {
    shuttingDown = true;
    if (child && !child.killed) {
      child.kill("SIGTERM");
    }
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return stop;
}

(async () => {
  await connectDB();
  await pinLegacyChunks();

  if (process.env.NODE_ENV === "production" && !cfg.publicUrl) {
    console.warn("[config] PUBLIC_URL is unset in production; shared links will rely on request Host headers.");
  }

  const app = express();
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
  const dist = path.resolve(__dirname, "../../web/dist");
  if (fs.existsSync(dist)) {
    app.use(express.static(dist));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api")) return next();
      res.sendFile(path.join(dist, "index.html"));
    });
  }

  app.use((err, _req, res, _next) => {
    console.error("[server error]", err);
    if (res.headersSent) return;
    res.status(err?.status || 500).json({ error: err?.message || "Internal server error" });
  });

  const server = app.listen(cfg.port, () =>
    console.log(`TeleMoon server → http://localhost:${cfg.port}`)
  );
  // Node gives a request 5 minutes by default, which cuts off upload parts on slow connections.
  server.requestTimeout = 30 * 60 * 1000;

  startBackgroundJobs();
  spawnWorkerProcess();

  initTelegram().then(resumeImports).catch((e) => {
    tg.error = e.message;
    console.error("[tg] init failed:", e.message);
  });
})();
