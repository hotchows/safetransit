/* SafeTransit anonymous Nearby Alerts feed server (no dependencies, stdlib only).
 *
 * Privacy design: NO IP logging by design — the handler never reads
 * req.socket.remoteAddress / X-Forwarded-For. Incoming coordinates are
 * rounded to 2 decimals (~0.7 mi) before storage. In-memory only, 24h TTL.
 *
 * OWNER START COMMAND:  PORT=3032 node services/safetransit/feed.cjs
 * Apache proxy (requires sudo to install):
 *   ProxyPass /apps/safetransit/api/ http://127.0.0.1:3032/api/
 *   ProxyPassReverse /apps/safetransit/api/ http://127.0.0.1:3032/api/
 */
"use strict";
const http = require("http");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 3031);
const TTL_MS = 24 * 3600 * 1000;
const FEED_RADIUS_MI = 2;

let items = []; // {id,category,area,lat,lon,at}
let seq = 0;

function fuzz(n) {
  const v = Number(n);
  if (!isFinite(v)) return null;
  return Math.round(v * 100) / 100;
}
function prune() {
  const cutoff = Date.now() - TTL_MS;
  items = items.filter((i) => new Date(i.at).getTime() > cutoff);
}
function havMi(a, b, c, d) {
  const R = 3958.8, r = Math.PI / 180;
  const h = Math.sin((c - a) * r / 2) ** 2 +
    Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    req.on("data", (c) => { chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  // NOTE: intentionally no access log, no IP capture.
  const u = new URL(req.url, "http://localhost");
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.writeHead(204); res.end(); return;
  }
  try {
    if (u.pathname === "/api/report" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      // Accept single shape {category,lat,lng,at} or batch {reports:[...]}.
      const list = Array.isArray(body.reports) ? body.reports : [body];
      prune();
      const stored = [];
      for (const r of list) {
        const cat = String(r.category || r.type || "Other").slice(0, 32);
        const lat = fuzz(r.lat), lon = fuzz(r.lng != null ? r.lng : r.lon);
        if (lat == null || lon == null) continue;
        const rec = {
          id: "SRV-" + Date.now().toString(36).toUpperCase() + "-" + (seq++),
          category: cat,
          area: "Approximate area",
          lat, lon,
          at: r.at || new Date().toISOString(),
        };
        items.push(rec); stored.push(rec.id);
      }
      res.writeHead(200); res.end(JSON.stringify({ ok: true, stored })); return;
    }
    if (u.pathname === "/api/alerts" && req.method === "GET") {
      prune();
      const lat = Number(u.searchParams.get("lat")), lng = Number(u.searchParams.get("lng"));
      const out = items.filter((i) => {
        if (!isFinite(lat) || !isFinite(lng)) return true;
        return havMi(lat, lng, i.lat, i.lon) <= FEED_RADIUS_MI;
      }).sort((a, b) => new Date(b.at) - new Date(a.at));
      res.writeHead(200);
      res.end(JSON.stringify({ alerts: out }));
      return;
    }
    if (u.pathname === "/api/health") {
      prune();
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, count: items.length }));
      return;
    }
    res.writeHead(404); res.end(JSON.stringify({ ok: false, error: "not found" }));
  } catch (e) {
    res.writeHead(400); res.end(JSON.stringify({ ok: false, error: "bad request" }));
  }
});

server.listen(PORT, () => {
  console.log("SafeTransit anonymous feed listening on PORT=" + PORT + " (no IP logging, 24h TTL)");
});
