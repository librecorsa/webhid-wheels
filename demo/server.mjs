// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** `npm run demo`: serves the demo page and the built package on 127.0.0.1 only. WebHID works on localhost */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const demo = resolve(root, "demo");
const dist = resolve(root, "dist");
const port = Number(process.env.PORT) || 4173;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

createServer(async (req, res) => {
  let file = null;
  try {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    const base = path.startsWith("/dist/") ? dist : demo;
    const rest = path.startsWith("/dist/") ? path.slice(6) : path.slice(1) || "index.html";
    const full = resolve(base, rest);
    if (full.startsWith(base + sep) && TYPES[extname(full)]) file = full;
    if (!file) throw new Error("not served");
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)], "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(body);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`Demo: http://127.0.0.1:${port}/  (no wheel: http://127.0.0.1:${port}/?fake=1)`));
