/* SafeTransit anonymous Nearby Alerts feed server (no dependencies, stdlib only).
 *
 * Privacy design: NO IP / user-agent / device logging by design — the handler
 * never reads req.socket.remoteAddress, X-Forwarded-For, or any request headers
 * for identity. Incoming coordinates are rounded to 2 decimals (~0.7 mi) before
 * storage. In-memory only, 24h TTL.
 *
 * Anti-abuse design (privacy-preserving, no identity needed):
 * - Corroboration: reports sit in a pending bucket keyed by
 *   (2-decimal fuzzed cell + category). An incident surfaces on
 *   GET /api/alerts only after >= 2 reports match within 60 minutes.
 *   The 1st report returns { status: "pending_corroboration" };
 *   once corroborated, matching reports return { status: "confirmed" }.
 * - Rate shaping: max 5 submissions per (cell + category + hour bucket);
 *   excess is dropped with HTTP 429. Identical payloads in the same
 *   cell + category within 60 seconds are suppressed as duplicates.
 * - Counter-signal: POST /api/alerts/clear { id } records a community
 *   clear signal; at >= 2 signals the incident is removed from the feed.
 * - Scene description: POST /api/describe { image: "data:image/...;base64,..." }
 *   forwards the EXIF-stripped photo (max 2 MB) to a loopback-only CPU
 *   vision worker (127.0.0.1:3033) in memory only and returns
 *   { caption: "<one short sentence>" }. Global max 5 per hour (HTTP 429),
 *   one at a time (HTTP 503 if busy), 15s worker timeout. Image bytes,
 *   captions, and IP addresses are NEVER written to disk or logs.
 *
 * OWNER START COMMANDS (worker must be up before /api/describe works):
 *   llama-server --model ~/models/moondream2/moondream2-q4_k.gguf \
 *     --mmproj ~/models/moondream2/moondream2-mmproj-f16.gguf \
 *     --chat-template-file ~/models/moondream2/chat-template.jinja \
 *     --host 127.0.0.1 --port 3033 --parallel 1 --ctx-size 4096 --threads 4
 *   PORT=3032 node services/safetransit/feed.cjs
 * Apache proxy (requires sudo to install):
 *   ProxyPass /apps/safetransit/api/ http://127.0.0.1:3032/api/
 *   ProxyPassReverse /apps/safetransit/api/ http://127.0.0.1:3032/api/
 */
"use strict";
const http = require("http");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 3031);
const TTL_MS = 24 * 3600 * 1000;
const CORROBORATE_WINDOW_MS = 60 * 60 * 1000;
const CORROBORATE_MIN = 2;
const RATE_MAX_PER_HOUR = 5;
const DUP_WINDOW_MS = 60 * 1000;
const CLEAR_MIN = 2;
const FEED_RADIUS_MI = 2;
const DESCRIBE_MAX_BYTES = 2 * 1024 * 1024;
const DESCRIBE_MAX_PER_HOUR = 5;
const DESCRIBE_TIMEOUT_MS = 15000;
const VLM_HOST = "127.0.0.1";
const VLM_PORT = 3033;
let describeBusy = false;
let describeHour = { bucket: -1, count: 0 };

// intake: every accepted submission {cell, cat, atMs, dupKey} — 24h TTL.
// incidents: key -> {id, cell, cat, lat, lon, reports:[atMs...], firstAt,
//                    confirmed, clears, hidden, lastAt}
let incidents = new Map();
let intake = [];
let rateBuckets = new Map(); // cell|cat|hourBucket -> count
let dupSeen = new Map(); // dupKey -> atMs
let seq = 0;

function fuzz(n) {
  const v = Number(n);
  if (!isFinite(v)) return null;
  return Math.round(v * 100) / 100;
}
function cellOf(lat, lon) {
  return lat.toFixed(2) + "," + lon.toFixed(2);
}
function prune() {
  const cutoff = Date.now() - TTL_MS;
  intake = intake.filter((r) => r.atMs > cutoff);
  for (const [k, inc] of incidents) {
    if (inc.firstAt <= cutoff) incidents.delete(k);
  }
  const hourCut = Date.now() - 3600 * 1000;
  for (const [k, v] of rateBuckets) {
    if (v.resetAt <= hourCut) rateBuckets.delete(k);
  }
  const dupCut = Date.now() - DUP_WINDOW_MS;
  for (const [k, t] of dupSeen) {
    if (t <= dupCut) dupSeen.delete(k);
  }
}
function havMi(a, b, c, d) {
  const R = 3958.8, r = Math.PI / 180;
  const h = Math.sin((c - a) * r / 2) ** 2 +
    Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function readBody(req, maxBytes) {
  const cap = maxBytes || Infinity;
  return new Promise((resolve, reject) => {
    let chunks = [], size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > cap) { reject(new Error("too_large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function firstSentence(s) {
  const one = String(s).replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/)[0] || "";
  return one.slice(0, 300);
}
function vlmCaption(dataUrl) {
  // In-memory forward to the loopback vision worker. Never logs or stores.
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      messages: [{ role: "user", content: [
        { type: "text", text: "Describe this photo in one short sentence." },
        { type: "image_url", image_url: { url: dataUrl } },
      ] }],
      max_tokens: 60,
      temperature: 0,
    });
    const out = http.request({
      host: VLM_HOST, port: VLM_PORT, path: "/v1/chat/completions",
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    }, (r) => {
      let chunks = [];
      r.on("data", (c) => { chunks.push(c); });
      r.on("end", () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const t = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          if (typeof t === "string" && t.trim()) resolve(t.trim());
          else reject(new Error("no_caption"));
        } catch (e) { reject(new Error("bad_vlm_response")); }
      });
    });
    out.on("error", () => reject(new Error("vlm_unavailable")));
    out.setTimeout(DESCRIBE_TIMEOUT_MS, () => { out.destroy(new Error("vlm_timeout")); });
    out.end(payload);
  });
}

const server = http.createServer(async (req, res) => {
  // NOTE: intentionally no access log, no IP/UA/device capture of any kind.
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
      // Accept single shape {id?,category,lat,lng|lon,at} or batch {reports:[...]}.
      const list = Array.isArray(body.reports) ? body.reports : [body];
      prune();
      const now = Date.now();
      const hourBucket = Math.floor(now / 3600000);
      const results = [];
      let dropped = 0;
      for (const r of list) {
        const cat = String(r.category || r.type || "Other").slice(0, 32);
        const lat = fuzz(r.lat), lon = fuzz(r.lng != null ? r.lng : r.lon);
        if (lat == null || lon == null) {
          results.push({ id: r.id || null, status: "invalid" });
          continue;
        }
        const cell = cellOf(lat, lon);
        const key = cell + "|" + cat;
        const atMs = (r.at && isFinite(new Date(r.at).getTime()))
          ? new Date(r.at).getTime() : now;
        // Duplicate suppression: identical payload in same cell+cat within 60s.
        const dupKey = key + "|" + String(r.at || "");
        const lastDup = dupSeen.get(dupKey);
        if (lastDup != null && now - lastDup < DUP_WINDOW_MS) {
          results.push({ id: r.id || null, status: "duplicate" });
          continue;
        }
        // Rate shaping: max 5 per (cell + category + hour bucket).
        const rateKey = key + "|" + hourBucket;
        const bucket = rateBuckets.get(rateKey) || { count: 0, resetAt: now };
        if (bucket.count >= RATE_MAX_PER_HOUR) {
          dropped++;
          continue;
        }
        bucket.count++;
        bucket.resetAt = now;
        rateBuckets.set(rateKey, bucket);
        dupSeen.set(dupKey, now);
        intake.push({ cell, cat, atMs });
        let inc = incidents.get(key);
        if (!inc) {
          inc = {
            id: "INC-" + now.toString(36).toUpperCase() + "-" + (seq++),
            cell, cat, lat, lon,
            reports: [], firstAt: now,
            confirmed: false, clears: 0, hidden: false, lastAt: now,
          };
          incidents.set(key, inc);
        }
        inc.reports.push(atMs);
        inc.lastAt = Math.max(inc.lastAt, atMs);
        // Corroboration: >= 2 reports within a 60-minute window.
        const recent = inc.reports.filter((t) => now - t < CORROBORATE_WINDOW_MS);
        if (!inc.hidden && recent.length >= CORROBORATE_MIN) inc.confirmed = true;
        results.push({
          id: r.id || null,
          status: inc.confirmed ? "confirmed" : "pending_corroboration",
          incidentId: inc.id,
        });
      }
      if (dropped > 0) {
        res.writeHead(429);
        res.end(JSON.stringify({ ok: false, error: "rate_limited", results, dropped }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, results }));
      return;
    }
    if (u.pathname === "/api/alerts" && req.method === "GET") {
      prune();
      const lat = Number(u.searchParams.get("lat")), lng = Number(u.searchParams.get("lng"));
      const out = [];
      for (const inc of incidents.values()) {
        if (!inc.confirmed || inc.hidden) continue;
        if (isFinite(lat) && isFinite(lng) && havMi(lat, lng, inc.lat, inc.lon) > FEED_RADIUS_MI) continue;
        out.push({
          id: inc.id,
          category: inc.cat,
          area: "Approximate area",
          lat: inc.lat,
          lon: inc.lon,
          at: new Date(inc.lastAt).toISOString(),
          confirmed: true,
          reports: inc.reports.length,
        });
      }
      out.sort((a, b) => new Date(b.at) - new Date(a.at));
      res.writeHead(200);
      res.end(JSON.stringify({ alerts: out }));
      return;
    }
    if (u.pathname === "/api/alerts/clear" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const id = String(body.id || "");
      prune();
      let found = null;
      for (const inc of incidents.values()) {
        if (inc.id === id) { found = inc; break; }
      }
      if (!found) {
        res.writeHead(404);
        res.end(JSON.stringify({ ok: false, error: "unknown_incident" }));
        return;
      }
      found.clears++;
      if (found.clears >= CLEAR_MIN) found.hidden = true;
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, clears: found.clears, hidden: found.hidden }));
      return;
    }
    if (u.pathname === "/api/describe" && req.method === "POST") {
      // Opt-in server scene description. Identity-free: global hourly cap,
      // single-flight (503 if busy), 15s worker timeout. Image bytes and
      // captions are never written to disk or logs.
      let dataUrl = "";
      try {
        const body = JSON.parse((await readBody(req, 8 * 1024 * 1024)) || "{}");
        dataUrl = String(body.image || "");
      } catch (e) {
        res.writeHead(413);
        res.end(JSON.stringify({ ok: false, error: "payload_too_large" }));
        return;
      }
      const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
      if (!m) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: "bad_image" }));
        return;
      }
      let buf;
      try { buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64"); }
      catch (e) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: "bad_image" }));
        return;
      }
      if (buf.length === 0 || buf.length > DESCRIBE_MAX_BYTES) {
        res.writeHead(413);
        res.end(JSON.stringify({ ok: false, error: "image_too_large" }));
        return;
      }
      prune();
      const hourBucket = Math.floor(Date.now() / 3600000);
      if (describeHour.bucket !== hourBucket) describeHour = { bucket: hourBucket, count: 0 };
      if (describeHour.count >= DESCRIBE_MAX_PER_HOUR) {
        res.writeHead(429);
        res.end(JSON.stringify({ ok: false, error: "rate_limited" }));
        return;
      }
      if (describeBusy) {
        res.writeHead(503);
        res.end(JSON.stringify({ ok: false, error: "busy" }));
        return;
      }
      describeBusy = true;
      describeHour.count++;
      try {
        const caption = firstSentence(await vlmCaption(dataUrl));
        if (!caption) throw new Error("no_caption");
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, caption }));
      } catch (e) {
        res.writeHead(503);
        res.end(JSON.stringify({ ok: false, error: "describe_unavailable" }));
      } finally {
        describeBusy = false;
      }
      return;
    }
    if (u.pathname === "/api/health") {
      prune();
      let visible = 0;
      for (const inc of incidents.values()) {
        if (inc.confirmed && !inc.hidden) visible++;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, count: visible }));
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
