# Office Tools

100+ free, browser-based utilities for everyday office, productivity, and AI development work.
No build step, no framework — everything runs locally in your browser.

**Live site:** [https://tools.grin.money/](https://tools.grin.money/) — browse and try every tool there.

```bash
git clone https://github.com/noobvie/Office_Tools.git
sudo bash Office_Tools/deploy.sh
```

---

## Tools

**⏱️ Productivity & Time** — Pomodoro Timer · Date & Time Calculator · World Calendar · Stopwatch & Timer · Time Zone Converter

**✨ Generators** — Password Generator · QR Code Generator · UUID Generator · Random Number Generator · Lorem Ipsum Generator · Fake Data Generator · Wheel of Names · Barcode Generator

**📝 PDF & Text** — PDF Toolkit · PDF to Text · Image to PDF · PDF Enhance & Clean · PDF to Images · Sign PDF · PDF Watermark & Page Numbers · Word Counter · Markdown Editor · Text Diff · Typing Speed Test · Text Case Converter · Notepad · Remove Duplicate Lines & Sort · Markdown ↔ HTML Converter

**🔒 Encoding & Crypto** — Base64 Converter · URL Encoder / Decoder · Unix Timestamp · Hash Generator · HTML Entity Encoder · JWT Decoder · Number Base Converter · Binary ↔ Text Converter · Morse Code Translator · ROT13 & Caesar Cipher

**🧮 Calculators** — Percentage Calculator · Aspect Ratio Calculator · Unit Converter · Loan Calculator · Tip Calculator · Number to Words · BMI Calculator · Age Calculator · Sales Tax & VAT Calculator · Discount Calculator · Compound Interest Calculator · Scientific Calculator · Roman Numeral Converter

**💻 Development** — JSON Editor · CSV ↔ JSON · Crontab Explainer · Regex Tester · SQL Formatter · File Compressor · AI Token Counter · AI Prompt Template Builder · AI JSON Schema Builder · Code Beautifier & Minifier · JSON ↔ YAML Converter · XML Formatter · CSS Gradient Generator · Meta Tag Generator · Open Graph & Twitter Card · Robots.txt Generator · Schema.org JSON-LD Generator · URL Slug Generator · Favicon Generator

**🌐 Network & Security** — Currency & Crypto · What Is My IP? · VPN / IP Leak Test · IP Location Lookup · Campaign URL Builder · CSR Decoder · Port Checker · Domain Checker · Online Ping Test · Online Traceroute · DNS Lookup · Reverse DNS Lookup · IPv6 Analyzer · Subnet Calculator

**🖼️ Media** — Image Converter · Image to Text (OCR) · Image Cropper · Image Upscaler · Image Redaction · Collage & Grid Maker · SVG to PNG · Color Converter · Contrast Checker · Palette Extractor · Color Picker / Eyedropper · EXIF Viewer & Remover · Screenshot Beautifier · Character Map · YouTube Downloader · Speech & Voice · Photo Editor

**📤 Share** — URL Shortener · Pastebin · File Share

**🎮 Relax** — 2048 · Sudoku · Gomoku · Memory Match · Chess · Simon Says · Number Memory · Visual Memory · Word Memory

---

## Architecture

```
Office_Tools/
├── index.html                  ← Hub page — tool grid, search, category filter
├── sitemap.xml                 ← Auto-patched with real domain on deploy
├── css/style.css               ← Shared styles, dark/light/matrix themes
├── js/
│   ├── config.js               ← API server URL, Grin wallet address (for donate page)
│   ├── common.js               ← Shared nav, theme toggle, copy utilities, tool registry (OT_TOOLS)
│   └── reviews*.js             ← Ratings and comments widget (loaded by common.js on tool pages)
├── admin/                      ← Web admin UI (served at /admin/, gated; no build)
├── pages/
│   └── donate.html             ← Grin showcase page — what Grin is, send address, drop.grin.money link
├── backend/
│   ├── office-tools-server.js  ← Node.js/Express — SQLite tools API + network tools (port 3001)
│   ├── admin/                  ← Admin server (127.0.0.1:3002) and break-glass CLI
│   ├── package.json
│   └── .env.example
├── yt-server/                  ← Node.js yt-dlp proxy (YouTube download backend)
└── tools/<tool-name>/index.html
```

---

## Tech Stack

- **Frontend:** HTML / CSS / Vanilla JS — no framework, no build step
- **Backend (optional):** Node.js + Express — URL shortener, Pastebin, File Share (SQLite), network tools
- **YouTube backend:** Node.js + yt-dlp + ffmpeg (systemd service, port 9000)
- **AI (browser-only):** `@xenova/transformers` Whisper-tiny (Speech→Text) · `@imgly/background-removal` (Photo Editor)

The frontend works fully without the backend. The backend is only needed for URL Shortener, Pastebin, File Share, Port Checker, Domain Checker, and Network Toolkit.

---

## Production Deployment

Supports **Debian · Ubuntu · AlmaLinux · Rocky Linux · CentOS Stream**.

| Option | What it does |
|--------|-------------|
| 1) Install / Update | UTC timezone · OS packages · nginx · certbot · Node.js 20 · ffmpeg · cobalt · pull latest code |
| 2) Add Domain | Domain + Let's Encrypt SSL · nginx HTTPS config · sitemap.xml patching · optional Node.js backend + web admin (asks "Turn on the web admin? [Y/n]", on by default) |
| 3) Remove / Switch | Remove nginx vhost + SSL cert, or switch to a new domain |
| 5) Update from Repo | Pull any branch, sync frontend + backend, refresh nginx config, provision the admin service, restart services. **Run it twice when `deploy.sh` or `lib/` changed** (the first run pulls the new deploy code and stops; the second applies it) |
| 6) Admin Tasks | Service status, backups, logs, the web-admin break-glass menu and the Cloudflare origin lock (below) |
| DEL) Delete | Permanently remove all Office Tools services, configs, and files from the server |

`sudo bash deploy.sh --aop-off` skips the menu and stops enforcing the Cloudflare origin lock (see below).

### Option 6 — Admin Tasks

| Key | Entry |
|---|---|
| a | Service status |
| b | Restart all services (nginx, api, admin, pot-provider, yt-server) |
| c | URLs and ports |
| d | Back up the SQLite DB to `/opt/office-tools/backups/` |
| e | Restore the DB from a backup. Stops **both** the API and the admin service, replaces the file, starts them again |
| f | Clean old deploy logs (older than 30 days) |
| g | Purge temp files (file-share uploads) |
| h | Update yt-server |
| i | Feedback notification e-mail addresses |
| j | YouTube cookies |
| k | Web admin break-glass (below) |
| l | Cloudflare origin lock (below) |

**k — Web admin** (the admin itself is at `/admin/`; backend detail in `backend/README.md`):

| Key | Entry |
|---|---|
| 1 | Set admin password (typed twice, ends every session) |
| 2 | Unlock the login |
| 3 | Allow my addresses: IPv4 and IPv6, each asked for (the SSH address is pre-filled; read the other at `https://ip4.<apex>` / `https://ip6.<apex>`); an IPv6 address is allowed as its /64 |
| 4 | Allow an address or CIDR |
| 5 | Show gate and status |
| 6 | Restart the admin server |
| 7 | Reset the login bot check (PoW at the default difficulty) |
| 8 | Set a tool live (admin down; purge Cloudflare afterwards) |
| 9 | Rebuild tool markers and sitemap |

Options 1, 2 and 5 end with a web-admin setup step whenever the admin is running but has no password or no allowed network: set the password, allow your IPv4 and IPv6 address (the SSH one pre-filled, the other read at `https://ip4.<apex>` / `https://ip6.<apex>`). The end-of-option summary shows the admin URL, whether the service is on, whether a password is set and how many IPv4 and IPv6 networks are allowed.

**l — Cloudflare origin lock (Authenticated Origin Pulls).** Makes nginx accept only requests that carry this server's own client certificate, so nobody can reach the origin through another Cloudflare account with a forged address. Cloudflare needs the certificate before you enforce; enforcing early takes the whole site offline. Steps:

1. **Generate:** Option 5 (or 2) creates the CA and client certificate once under `/etc/office-tools/origin-pull/` (root only, never replaced).
2. **Upload:** l → 1 uploads it to your Cloudflare zone and turns the setting on (API token with Zone → SSL and Certificates → Edit, typed in and not stored), or l → 7 shows the dashboard steps and the certificate.
3. **Log:** l → 2 requests the certificate and logs the result to `/var/log/nginx/office-tools.origin-pull.log` without requiring it.
4. **Verify:** l → 3 probes through Cloudflare and checks recent requests; it changes nothing.
5. **Enforce:** l → 4 verifies again, asks you to type `ENFORCE`, switches on, re-checks and falls back to log by itself if the check fails.
6. **Break-glass:** l → 5, or `sudo bash deploy.sh --aop-off` over SSH (back to log mode). l → 6 turns the request off entirely.

The client certificate is valid for 10 years; renewal is manual. Requests that bypass Cloudflare (monitors, grey-cloud DNS) are refused once enforced.

**Security:** HSTS · TLS 1.2/1.3 · security headers · `microphone=(self)` for Speech & Voice · gzip · `client_max_body_size 1100M`

**Server layout:**
```
/var/www/office-tools/        ← frontend (sitemap.xml patched with real domain)
/opt/office-tools/repo/       ← git repo
/opt/office-tools/backend/    ← Node.js server + .env
/opt/office-tools/data/       ← SQLite DB (tools.db) + file uploads
/opt/office-tools/admin-ui/   ← admin UI (copy of repo admin/, root-owned)
/var/lib/office-tools/toolstate/ ← tool-state markers + sitemap override (read by nginx)
/etc/office-tools/origin-pull/ ← origin-lock CA + client certificate (root only)
/opt/office-tools/yt-server/  ← yt-dlp Node.js server
/var/log/office-tools/        ← deploy logs
```

---

## Donate

**`pages/donate.html`** is a Grin showcase page — explains what Grin is, displays the TOR send address for direct donations, and links to [drop.grin.money](https://drop.grin.money) for free coins. It is a static page and requires no backend.

---

## Contributing

1. Each tool must work **fully offline** (no required network calls, except Network & Web tools)
2. No frameworks — vanilla HTML/CSS/JS only
3. Each tool page must include the shared nav header and link back to the hub
4. All tools must be **mobile-responsive**
5. Tools must not add their own third-party trackers or cookies; no localStorage abuse (site-wide analytics is centralized in `js/common.js`)

---

## License

MIT — free to use, fork, and modify.
