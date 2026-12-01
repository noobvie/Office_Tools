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
├── scripts/                    ← check-tools.js gate, generators, library-fetch.js (run on the operator's PC)
├── lib/                        ← deploy.sh modules (library.sh = offline library + download host)
└── tools/<tool-name>/index.html  (a few tools add local scripts, e.g. yt-downloader/yt-*.js)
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
| 5) Update from Repo | Pull any branch, sync frontend + backend, refresh nginx config, provision the admin service, rebuild the offline-library list (`manifest.json`) and its download-host vhost, restart services. **Run it twice when `deploy.sh` or `lib/` changed** (the first run pulls the new deploy code and stops; the second applies it) |
| 6) Admin Tasks | Service status, backups, logs, the web-admin break-glass menu, the Cloudflare origin lock, the offline library (m) and the YouTube server-downloads switch (n) (below) |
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
| m | Offline library: publish uploads, list, remove, download host (below) |
| n | YouTube server downloads on/off (below) |

**h — yt-server.** The YouTube Downloader's Download tab talks to yt-server (systemd `office-tools-cobalt`, 127.0.0.1:9000), which nginx proxies at `/yt-api/`; the PO-token provider runs as `office-tools-pot`. Option 1 installs both, h updates them. The page tells visitors only that the server is having trouble; the cause (PO-token provider down, cookies missing or expired) is in `curl -s http://127.0.0.1:9000/health` on the server. Playlist downloads need each visitor's own free YouTube Data API v3 key, kept in their browser only; the page's playlist card says how to get one.

**j — YouTube cookies.** YouTube blocks downloads from datacenter IPs with a "Sign in to confirm you're not a bot" check. The PO-token provider (`office-tools-pot`) is not enough on a flagged server IP: yt-server then needs authenticated cookies from a Google account. The first Google login cannot be done on the server (Google answers datacenter logins with CAPTCHA/2FA), and the cookies last weeks, not forever.

| Key | Entry |
|---|---|
| 1 | Set up cookies: a guided walkthrough of the export steps below, ending at the paste prompt |
| 2 | Paste a `cookies.txt` you already exported |
| 3 | Import from a path on this server |
| 4 | Test now (runs the probe and shows the result) |
| 5 | Remove cookies (back to PO-token only) |
| 6 | Quick reference (renewing and troubleshooting) |

1. **Use a burner Google account**, created for this job only: no recovery phone or address you care about, nothing else signed in to it. YouTube flags, and sometimes bans, accounts whose session is used for server-side downloading, and the exported `cookies.txt` *is* a working login for that account: anyone who can read the file is signed in as it.
2. **Export the cookies on your own PC.** Either:
   - **Private window + extension (recommended):** install "Get cookies.txt LOCALLY" and allow it in private windows, open a private window, log into `youtube.com` with the burner, open any normal video, then the extension → Export → `cookies.txt` (Netscape format). Nothing touches that session afterwards; a session you keep browsing with rotates its cookies and the exported copy goes stale within hours.
   - **yt-dlp, no extension:** `yt-dlp --cookies-from-browser firefox --cookies cookies.txt --skip-download "https://www.youtube.com/watch?v=J6VMJLSNAHk"`. It reads the profile's on-disk cookie store, so it cannot see a private window: use a normal window in a Firefox profile kept for the burner, and close Firefox first. Firefox, not Chrome: Chrome's app-bound cookie encryption commonly breaks `--cookies-from-browser chrome`.
3. **Close the window without logging out.** Logging out ends the session on Google's side, the usual reason server cookies "work for an hour, then die".
4. **Install:** j → 1 (or 2 to paste directly; finish with a line containing only `EOF`). It validates the file, installs it as `www-data` mode 600, adds `YTDLP_COOKIES` to `yt-server/.env`, installs the keep-alive cron, restarts yt-server and prints the probe result. By hand instead:
   ```bash
   install -o www-data -g www-data -m 600 cookies.txt /opt/office-tools/yt-server/cookies.txt
   grep -q '^YTDLP_COOKIES=' /opt/office-tools/yt-server/.env \
     || echo 'YTDLP_COOKIES=/opt/office-tools/yt-server/cookies.txt' >> /opt/office-tools/yt-server/.env
   systemctl restart office-tools-cobalt
   curl -s http://127.0.0.1:9000/health   # "cookies" changes from "none" to "file:ok" / "file:unchecked"
   ```
5. **Renew** when the bot check returns: `ytcookie-keepalive.sh` (cron, every 6 hours) keeps the session rotating and reports `file:expired` once Google rejects it; the page's server line then says the server is having trouble and the Download tab points visitors to its app and library tabs. Export again (steps 2–3) and repeat step 4.

yt-dlp writes rotated cookies back into the file on each use, so it must stay writable by `www-data`; every path above installs it as `www-data`, never root.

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

**m — Offline library.** The YouTube Downloader page's "Offline library" tab lists curated files (MP4/MP3 and other audio, Kiwix `.zim`, PDF/EPUB) with their source and licence. They live in `/opt/office-tools/library/`, outside the web root, and the page reads `/offline-library/manifest.json`.

| Key | Entry |
|---|---|
| 1 | Publish uploads + rebuild: moves every valid file + `.meta.json` pair from `incoming/` (or a folder you name) into `files/`, then rebuilds the list. Invalid pairs stay where they are, with the reasons printed |
| 2 | Rebuild the list only (after a hand edit of a `.meta.json`) |
| 3 | List items (topic, file, size, licence) and free disk space |
| 4 | Remove an item: moves the file and its sidecar to `removed/` and rebuilds |
| 5 | Upload instructions with this server's paths |
| 6 | Download host: show, set or clear the DNS-only hostname |

Adding items:

1. **On your own PC** (a home connection, where yt-dlp works; needs `yt-dlp` and `ffmpeg`), in a clone of the repo:
   ```bash
   node scripts/library-fetch.js list.txt --out library-out [--audio] [--dry-run]
   ```
   `list.txt` holds one item per line, `#` starts a comment: `topic | url | licence [| title] [| licence_note]`, for example `first-aid | https://www.youtube.com/watch?v=… | CC-BY-3.0`. For each line it downloads the single video (MP4, or MP3 with `--audio`), writes `library-out/<topic>/<slug>-<id>.<ext>` and its `.meta.json`, and validates the pair with the server's own validator. A video whose YouTube licence is not Creative Commons is refused unless the line says `permission` (then `licence_note` must say who granted it) or `own-work`. It prints the `scp` lines and never uploads anything itself. Exit 0 all ready, 1 some failed, 2 usage or a bad list.
2. **Upload** to the server's address (not a Cloudflare-proxied name): `scp -r library-out/<topic> root@<server>:/opt/office-tools/library/incoming/`. A non-root SSH user uploads to `~/library-incoming/` instead.
3. **Publish:** m → 1 (Enter for `incoming/`, or `/home/<user>/library-incoming`). The page shows the new items on its next load.

Sidecar rules: `title`, `source_url` (https) and `licence` are required. Licences: `CC0-1.0`, `CC-BY-3.0`, `CC-BY-4.0`, `CC-BY-SA-3.0`, `CC-BY-SA-4.0`, `CC-BY-NC-4.0`, `CC-BY-NC-SA-4.0`, `CC-BY-ND-4.0`, `CC-BY-NC-ND-4.0`, `public-domain`, `permission` (with `licence_note`), `own-work`. Names: topic `a-z 0-9 -`; file `a-z 0-9 . _ -` ending `.mp4 .webm .m4a .mp3 .opus .ogg .zim .pdf .epub`. An optional `topic.meta.json` per topic sets `title`, `description` and `order`. Symlinks and files with more than one hard link are refused; the list is capped at 5,000 items.

**Download host.** Cloudflare's terms reserve serving video and other large files through its CDN for paid services, so the files are meant for a separate **DNS-only** hostname that bypasses Cloudflare:

1. In Cloudflare DNS, add `A dl.<apex>` → the server's IPv4 (and `AAAA` → its IPv6, if it has one), proxy status **DNS only** (grey cloud). This shows the server's address, which the `ip4.`/`ip6.` hosts already do.
2. m → 6 → `s`, enter the hostname. It warns when the name does not resolve to this server (a proxied record would still send the files through Cloudflare), gets a certificate (`certbot certonly`, using the e-mail from Option 2), writes the isolated vhost `office-tools-library` (only `/files/`; `/` redirects to the page's library tab) and rebuilds the list so downloads point at `https://<host>/files/`.
3. Once the host is serving, the main site answers `/offline-library/files/…` with a 302 to it. Until then (no DNS yet, no certificate) files are served by the main domain, and every Option 1/5 run retries. `c` clears the host.

Files are download-only: `GET`/`HEAD`, `Content-Disposition: attachment`, Range (resume) on, no directory listing, `.meta.json` and dotfiles never served, at most 4 parallel connections per visitor. Bandwidth is the server's own; watch it, and the disk with m → 3.

**n — YouTube server downloads on/off.** The same switch as the web admin's Settings page and `cli.js yt-download` (see `backend/README.md`). Off: nginx answers every `/yt-api/` request with 503 `server_off`, and the page's Download tab tells visitors so and points them to its "Get the app" and "Offline library" tabs. yt-server keeps running; stop it separately if you want the memory back. **Use this, not a tool state, to stop server downloads**: pausing or hiding the tool takes the app and library tabs down too.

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
/opt/office-tools/library/    ← offline library (Option 6 → m), root-owned, outside the web root
    incoming/                 ←   uploads (scp), never served
    files/<topic>/            ←   published files + .meta.json sidecars (sidecars never served)
    removed/                  ←   taken-down items, not served
    library.conf              ←   LIBRARY_HOST, the DNS-only download hostname
    manifest.json             ←   the list the page reads at /offline-library/manifest.json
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
