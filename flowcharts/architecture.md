# Office Tools — System Architecture

## How everything connects

```
Browser
  │
  ├── index.html / tools/*   → 100% local, no backend
  │
  ├── pages/donate.html      → static page (Grin address from config.js)
  │
  └── yt-downloader          → Download tab: fetch /yt-api/...
          │                      Get the app tab: links + command builder, all in the browser
          │                      Offline library tab: fetch /offline-library/manifest.json
          │                           │
          ▼                           ▼
       NGINX :443 / :80
          │                           │
          │ /tools-api/*              │ /yt-api/*  ── yt-download.off marker present?
          │                           │               yes → 503 {"error":{"code":"server_off"}}
          │                           │               (/yt-api/worker/* is not gated)
          ▼                           ▼
   Node.js :3001  ◀──────────── /api/yt/*   (queue, codes, cache — see "YouTube downloads" below)
   office-tools-server.js
          │
          ├── POST /api/tools/s        → SQLite tools.db
          ├── GET  /api/tools/s/:code  → SQLite tools.db
          ├── POST /api/tools/p        → SQLite tools.db
          ├── GET  /api/tools/p/:code  → SQLite tools.db
          ├── POST /api/tools/f        → SQLite tools.db + disk
          ├── GET  /api/tools/f/:code  → SQLite tools.db + disk
          ├── GET  /api/resolve        → dns.resolve4/resolve6
          ├── GET  /api/portcheck      → TCP probe
          ├── GET  /api/net/ping       → SSE stream (spawn ping)
          ├── GET  /api/net/traceroute → SSE stream (spawn traceroute)
          ├── GET  /api/net/ptr        → dns.reverse()
          ├── GET  /api/domain/whois   → whois npm package
          ├── GET  /api/domain/rdap    → rdap.org
          ├── GET  /api/domain/dns     → Cloudflare DoH
          ├── GET  /api/domain/availability → rdap.org / DoH
          ├── POST /api/domain/ai-suggest  → Gemini API
          └── POST /api/photo/prompt       → Gemini API (typed words only)
```

---

## nginx URL routing

| Path | Destination |
|------|-------------|
| `/` | Static files `/var/www/office-tools/` |
| `/tools-api/*` | Node.js :3001 |
| `/yt-api/*` | Node.js :3001 `/api/yt/*`, or 503 `server_off` while `/var/lib/office-tools/toolstate/yt-download.off` exists (snippet `/etc/nginx/office-tools/yt-api.conf`) |
| `/yt-api/worker/*` | Node.js :3001 `/api/yt/worker/*`, never gated by the marker; `chunk` takes bodies up to 72 MB |
| `/_ot_yt_files/*` | internal only: `/opt/office-tools/data/yt-cache/files/` (the API answers `X-Accel-Redirect`) |
| `/offline-library/manifest.json` | `/opt/office-tools/library/manifest.json` (`no-cache`) |
| `/offline-library/files/*` | `/opt/office-tools/library/files/` (download-only), or a 302 to the download host once it serves |
| `/backend/` | 403 DENIED |
| `*.env` `*.sh` `*.md` | 403 DENIED |

---

## YouTube server downloads switch

```
Admin Settings card ─┐
cli.js yt-download ──┼─→ admin_settings.yt_download {enabled} + audit row settings.yt_download
Option 6 → n ────────┘        │ after the commit
                              ▼
              marker /var/lib/office-tools/toolstate/yt-download.off   (present = off)
                              │ tested by nginx on every /yt-api/ request (not /yt-api/worker/)
                              ▼
              503 server_off → the Download tab shows its fallback card → Get the app / Offline library
```

Every deploy re-syncs the marker from the row (`cli.js sync-tool-state`). It is a separate
switch from the tool state, which would take the whole page down.

## YouTube downloads

```
Download tab (yt-download.js)
  POST /yt-api/jobs {url, code, options} ─→ nginx ─→ API /api/yt/jobs
                                                   rate limit → url-guard → options → engine available?
                                                   → code → caps → BEGIN IMMEDIATE: charge + insert job
                                                   cache hit? → job ready at once (still 1 download)
  GET /yt-api/job?id=…   (poll: queued → running → uploading → ready | failed + refunded)
  GET /yt-api/file?id=…  ─→ API ─→ X-Accel-Redirect /_ot_yt_files/<key>.<ext> ─→ nginx sends the file

engine = home (default)                           engine = vps
  Home download computer (Windows, home-worker/)    API lib/yt-engine-vps.js
    POST /yt-api/worker/claim  (long-poll 25 s)       POST 127.0.0.1:9000/internal/jobs
    runs yt-dlp/ffmpeg locally (residential IP)         header X-OT-Engine: YT_ENGINE_SECRET
    POST heartbeat every 20 s  (cancel → kill)        yt-server runs yt-dlp (PO token, proxy)
    POST upload/init → PUT chunk?i= ×N → complete     GET /internal/jobs/:id/file → stream
                 │                                                │
                 └──────────────► yt-files: verify size + sha256 + magic bytes
                                  staging/<id>.part → atomic rename → files/<key>.<ext>
                                  (yt_cache row; LRU + age eviction)
```

The worker never listens on a port; every call is outbound HTTPS with
`Authorization: Bearer otw_…`. Every answer stays under Cloudflare's 100 s.

## Offline library

```
[operator's PC]  node scripts/library-fetch.js list.txt --out library-out
                   (local yt-dlp, sidecar validated by backend/lib/library-manifest.js)
       │ scp
       ▼
/opt/office-tools/library/incoming/<topic>/
       │ Option 6 → m → 1 (publish: move valid pairs, rebuild manifest.json)
       ▼
/opt/office-tools/library/files/<topic>/  ──→ manifest.json (base = download host or /offline-library/files/)

Browser ─ GET /offline-library/manifest.json ──→ main site (via Cloudflare)
        ─ GET <base><topic>/<file>  ──→ https://<LIBRARY_HOST>/files/…   DNS-only, bypasses Cloudflare
                                       (or the main domain's /offline-library/files/ until the host serves)
```

The download host exists because Cloudflare's terms reserve serving video and other large
files through its CDN for paid services. It has its own isolated vhost and certificate
(`lib/library.sh`); its address is the server's own, which the ip4./ip6. hosts already publish.
