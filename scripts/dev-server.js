// Local development server: serves public/ and sends /api/* to the same handler Vercel runs.
// Run: npm run dev   (then open http://localhost:3000)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import handler from "../api/router.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".jpg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json" };
const PAGES = { "/": "/index.html", "/reviewer": "/reviewer.html", "/admin": "/admin.html" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/api/")) return handler(req, res);
  const rel = PAGES[url.pathname] || url.pathname;
  const file = path.join(ROOT, "public", path.normalize(rel).replace(/^(\.\.[\/\\])+/, ""));
  if (!file.startsWith(path.join(ROOT, "public")) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.statusCode = 404;
    return res.end("Not found");
  }
  res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
}).listen(process.env.PORT || 3000, () => console.log(`Review Companion on http://localhost:${process.env.PORT || 3000}`));
