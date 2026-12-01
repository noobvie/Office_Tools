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
          ▼                           ▼               (answered by nginx; yt-server not asked)
   Node.js :3001              yt-server :9000
   office-tools-server.js     yt-dlp proxy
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
          └── POST /api/domain/ai-suggest  → Gemini API
```

---

## nginx URL routing

| Path | Destination |
|------|-------------|
| `/` | Static files `/var/www/office-tools/` |
| `/tools-api/*` | Node.js :3001 |
| `/yt-api/*` | yt-server :9000, or 503 `server_off` while `/var/lib/office-tools/toolstate/yt-download.off` exists |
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
                              │ tested by nginx on every /yt-api/ request
                              ▼
              503 server_off → the Download tab shows its fallback card → Get the app / Offline library
```

Every deploy re-syncs the marker from the row (`cli.js sync-tool-state`). It is a separate
switch from the tool state, which would take the whole page down.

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
