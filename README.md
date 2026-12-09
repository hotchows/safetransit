# SafeTransit

Anonymous, offline-first crime-reporting PWA with nearby-incident alerts.

Live demo: https://hotchows.com/apps/safetransit/

Extracted from [hotchows-com](https://github.com/hotchows/hotchows-com). The live site at https://hotchows.com/apps/safetransit/ stays the production deployment.

## Features

- **Quick Hide** — one-tap weather-decoy screen for unsafe moments.
- **Return control** — clear "Return to SafeTransit" button plus 3-tap badge shortcut to exit decoy mode.
- **Submit Report CTA** — high-contrast hero button bound to the selected report type; one-tap buttons sync the selector.
- **Victim Help (988/RAINN)** — directory with 988 Suicide & Crisis Lifeline, RAINN sexual-assault hotline, VictimConnect, and related resources.
- **Privacy-guarded sharing** — guarded social share flow; media stripped of EXIF before it leaves the device; coordinates fuzzed to ~2 decimals.
- **Offline-first PWA (manifest + service worker)** — `public/manifest.json` + `public/sw.js` (cache-first, subway dead-zone queue in `localStorage` with auto-sync).
- **`feed.cjs` backend** — anonymous Nearby Alerts feed server (`services/safetransit/feed.cjs`): stdlib only, no IP logging, 2-decimal fuzz, 24h TTL, 2-mile radius.

## Repository layout

```text
public/
  index.html      # PWA front-end (CSS + JS inline; single-file build)
  manifest.json   # PWA manifest
  sw.js           # service worker (offline cache)
  icon.svg        # app icon (referenced by manifest + service worker)
services/
  safetransit/
    feed.cjs      # anonymous alerts feed backend (Node stdlib only)
```

> Note: upstream `hotchows-com` ships SafeTransit as a single-file PWA — there are no separate `app.js` / `app.css` files. All front-end CSS and JS live inline in `public/index.html`.

## Setup / run

### PWA front-end

Serve the `public/` directory with any static server:

```bash
cd public
npx serve . 
# or: python3 -m http.server 8080
```

Then open http://localhost:8080/ (or the port your server reports).

### `feed.cjs` backend

Requires Node.js. No dependencies (stdlib only).

```bash
PORT=3032 node services/safetransit/feed.cjs
```

Endpoints:

- `POST /api/report` — submit `{category, lat, lng, at}` or batch `{reports:[...]}`
- `GET /api/alerts?lat=..&lng=..` — nearby alerts (2-mile radius), `{"alerts":[...]}`
- `GET /api/health` — `{ok:true, count}`

Production proxy (hotchows.com):

```text
ProxyPass /apps/safetransit/api/ http://127.0.0.1:3032/api/
ProxyPassReverse /apps/safetransit/api/ http://127.0.0.1:3032/api/
```

## Privacy and safety notes

- Anonymous reporting: no account, no login, no personal data required.
- No IP logging by design — the feed handler never reads `remoteAddress` / `X-Forwarded-For`.
- Coordinates are rounded to 2 decimals (~0.7 mi) before storage; alerts use a 2-mile radius.
- Feed is in-memory only with a 24-hour TTL.
- Photos are stripped of EXIF on-device before upload.
- If you are in immediate danger, call 911 (US) or your local emergency number. For crisis support in the US, call or text 988.

## License

MIT — see [LICENSE](./LICENSE).

Live site: https://hotchows.com/apps/safetransit/
