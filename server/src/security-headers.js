import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Headers for every answer. Routes that send files or their own pages replace the policy with a stricter one. */
export function securityHeaders(dist) {
  let inline = [];
  try {
    const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
    inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`);
  } catch (_) {} // the web app is not built: nothing to allow
  const policy = [
    "default-src 'self'",
    `script-src 'self' ${inline.join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
  return (req, res, next) => {
    res.set({
      "Content-Security-Policy": policy,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "no-referrer", // addresses can hold share links and download tokens
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    });
    if (req.headers["x-forwarded-proto"] === "https") res.set("Strict-Transport-Security", "max-age=31536000");
    next();
  };
}
