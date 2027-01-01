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

**📝 PDF & Text** — PDF Toolkit · PDF to Text · Image to PDF · PDF Enhance & Clean · PDF to Images · Sign PDF · PDF Watermark & Page Numbers · PDF Compare · Word Counter · Markdown Editor · Text Diff · Typing Speed Test · Text Case Converter · Notepad · Remove Duplicate Lines & Sort · Find & Replace + Extract · Text Redactor · Markdown ↔ HTML Converter

**🔒 Encoding & Crypto** — Base64 Converter · URL Encoder / Decoder · Unix Timestamp · Hash Generator · TOTP / 2FA Code Generator · Encrypt / Decrypt Text & Files · HTML Entity Encoder · JWT Decoder · Number Base Converter · Binary ↔ Text Converter · Morse Code Translator · ROT13 & Caesar Cipher

**🧮 Calculators** — Percentage Calculator · Aspect Ratio Calculator · Unit Converter · Loan Calculator · Tip Calculator · Number to Words · BMI Calculator · Age Calculator · Sales Tax & VAT Calculator · Discount Calculator · Compound Interest Calculator · Scientific Calculator · Roman Numeral Converter

**💻 Development** — JSON Editor · CSV ↔ JSON · CSV Cleaner & Viewer · Crontab Explainer · Chmod Calculator · Hex Viewer & File Inspector · cURL Converter · Regex Tester · SQL Formatter · File Compressor · AI Token Counter · AI Prompt Template Builder · AI JSON Schema Builder · Code Beautifier & Minifier · JSON ↔ YAML Converter · XML Formatter · CSS Gradient Generator · Meta Tag Generator · Open Graph & Twitter Card · Robots.txt Generator · Schema.org JSON-LD Generator · URL Slug Generator · Favicon Generator

**🌐 Network & Security** — Currency & Crypto · What Is My IP? · VPN / IP Leak Test · IP Location Lookup · Campaign URL Builder · CSR Decoder · Port Checker · Domain Checker · Online Ping Test · Online Traceroute · DNS Lookup · Reverse DNS Lookup · IPv6 Analyzer · Subnet Calculator

**🖼️ Media** — Image Converter · Image to Text (OCR) · Image Cropper · Image Upscaler · Signature Extractor · Image Redaction · Image Compare · Collage & Grid Maker · GIF Maker · Social Media Image Resizer · SVG to PNG · Color Converter · Contrast Checker · Palette Extractor · Color Picker / Eyedropper · EXIF Viewer & Remover · Screenshot Beautifier · Character Map · YouTube Downloader · Speech & Voice · Photo Editor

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
├── yt-server/                  ← yt-dlp engine on the VPS (internal, 127.0.0.1:9000; "vps" engine)
├── home-worker/                ← YouTube home download computer (Windows; never published on the site)
├── scripts/                    ← check-tools.js gate, generators, library-fetch.js (run on the operator's PC)
├── lib/                        ← deploy.sh modules (library.sh = offline library + download host)
└── tools/<tool-name>/index.html  (a few tools add local scripts, e.g. yt-downloader/yt-*.js)
```

---

## Tech Stack

- **Frontend:** HTML / CSS / Vanilla JS — no framework, no build step
- **Backend (optional):** Node.js + Express — URL shortener, Pastebin, File Share (SQLite), network tools
- **YouTube downloads:** the API server queues jobs; yt-dlp + ffmpeg run on the operator's home download computer (`home-worker/`) or on the VPS (yt-server, systemd, 127.0.0.1:9000)
- **AI (browser-only):** `@xenova/transformers` Whisper-tiny (Speech→Text) · IS-Net, LaMa and EdgeTAM on `onnxruntime-web` (Photo Editor: Remove Background, Magic eraser)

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
| h | Update yt-server: yt-dlp, the PO-token provider and yt-server, plus the page, backend (secrets, env) and nginx config it depends on, from the repo copy on the box (no git pull) |
| i | Feedback notification e-mail addresses |
| k | Web admin break-glass (below) |
| l | Cloudflare origin lock (below) |
| m | Offline library: publish uploads, list, remove, download host (below) |
| n | YouTube downloads: on / off, engine home / vps (below) |

**h — yt-server.** yt-server (systemd `office-tools-cobalt`, 127.0.0.1:9000) is the **vps** download engine: the API server hands it jobs over loopback with the `YT_ENGINE_SECRET` header; nginx never proxies to it. The PO-token provider runs as `office-tools-pot`. Option 1 installs both, h updates them. `curl -s http://127.0.0.1:9000/health` on the server shows `{ok, ytdlp, ffmpeg, pot}`. How the Download tab reaches either engine: [YouTube downloads](#youtube-downloads-queue-codes-and-the-home-download-computer) below.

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

**n — YouTube downloads: on / off, engine.** Shows the switch, the engine and the home worker's state, then takes `on`, `off`, `home` or `vps`. The same switches as the web admin (Settings → YouTube Downloader, and the **YouTube** page) and `cli.js yt-download` / `cli.js yt-engine status|home|vps` (see `backend/README.md`).
- **off:** nginx answers the page's `/yt-api/` requests with 503 `server_off`, and the Download tab tells visitors so and points them to its "Get the app" and "Offline library" tabs. The worker routes stay open so an upload in flight can finish; the worker is simply handed no new jobs. **Use this, not a tool state, to stop server downloads**: pausing or hiding the tool takes the app and library tabs down too.
- **home / vps:** which engine downloads (below). Switching moves the waiting queue to the new engine.

Download codes, the worker key, limits, the proxy and the cache are managed in the web admin only.

### YouTube downloads: queue, codes and the home download computer

**How a download runs.** The page posts the request to `/yt-api/jobs`; nginx passes `/yt-api/*` to the API server (`/api/yt/*`), which checks the download code, charges one download and queues a job. The page then polls the job and, once it is ready, downloads the finished file from `/yt-api/file?id=…`. No request is held open while yt-dlp works, so a slow video never runs into Cloudflare's 100-second limit. One of two engines does the work:

| Engine | Where yt-dlp runs | Notes |
|---|---|---|
| **home** (default) | The operator's own Windows PC ("home download computer", `home-worker/`) | A residential IP, which YouTube blocks far less than a datacenter. The PC pulls jobs over HTTPS (it never accepts connections) and uploads the file in chunks. |
| **vps** | yt-server on this server (Option 6 → h) | Uses the PO-token provider and, if set, the proxy. Fallback when the home PC is off for a while. |

The engine is chosen in the web admin (**YouTube → Engine & worker**, "Home download computer" or "yt-server on this box (vps)", **Save engine**) or with Option 6 → n.

**Download codes.** With "Require a download code" on (default), visitors need a code from you. **YouTube → Download codes → Create code** (number of downloads, optional label and expiry) shows the new code **once** in the **New download code** dialog; copy it then — only a hint (`…WXYZ`) is kept. Row actions: Disable/Enable, Add downloads, Edit, Delete. Charging: one download per accepted request, a cache hit included; it is refunded when the job fails (any cause) or is cancelled while still queued, never once the file is ready. Re-downloading a ready file within its link time is free. After ten wrong codes an hour from one visitor (50 from one network), further wrong guesses are refused for the rest of the hour; a real code always works, and retrying a used-up, disabled or expired code never counts as a wrong guess. The counters are in memory, so an API restart clears them. A visitor with a valid code is not held to the 20-requests-in-10-minutes limit, so a long playlist runs through (the code's own count and "jobs per code" still apply).

**Limits & cache.** **YouTube → Limits & cache** holds the highest quality, longest video, largest file, queue timeout, longest job, link validity, cache size and age, upload chunk size, yt-server jobs at once, queue length and jobs per code / per visitor (**Save limits**). The queue timeout counts only while no engine is working: a job waiting behind others, while the home worker is online or any job is running, never times out; it fails (refunded) once that many minutes pass with no worker calling in and nothing running. The highest quality is the only height cap: yt-server has none of its own unless `MAX_QUALITY` is set in its `.env`. Finished files are cached by video and format in `/opt/office-tools/data/yt-cache/files/`, so a second request for the same video is ready at once; **Purge cache** deletes every file whose download link has expired.

**Proxy (yt-server only).** **Set proxy** / **Clear proxy** store an `http`, `https`, `socks5` or `socks5h` proxy, encrypted, for the vps engine. It is write-only: the page shows only whether one is set. It is never sent to the home download computer — its home IP is the point.

**Cloudflare note.** Finished files reach visitors through the main domain, so the video bytes pass Cloudflare's CDN. Cloudflare's terms reserve serving video and other large files for paid plans (the offline library uses a DNS-only download host for this reason, see m above); keep the cache small and the link time short, or plan the same split for these files.

#### Installing the home download computer

Needs: Windows 10/11 with `winget` ("App Installer" from the Microsoft Store), administrator rights, and a copy of this repository on that PC.

1. In the web admin open **YouTube → Engine & worker**, press **Rotate worker key** and copy the key from the **Worker key** dialog. It is shown once; rotating again makes the old key useless at once.
2. On the PC, open **PowerShell as administrator** in the repository folder and run:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File home-worker\install.ps1
   ```
3. It installs Node.js LTS, yt-dlp, FFmpeg and Deno with winget (machine-wide where the package allows) and copies every tool into `C:\Program Files\OfficeToolsWorker\bin\`. The worker and the daily update run only those copies, never a tool found in a user profile or another folder ordinary users can write. It also takes both install folders over (owner Administrators, permissions reset), so a folder someone created there before the install cannot be used to plant code.
4. It asks for the **VPS URL** — `https://<your-domain>/yt-api/` — and the **worker key** (typing is hidden; `-KeyFile <file>` reads it from a file, delete that file afterwards). The key is stored in `C:\ProgramData\OfficeToolsWorker\worker.json`, readable only by SYSTEM, Administrators and the worker account.
5. It runs a **self-test as the worker account** (config, write access, every tool, the key against the VPS) and lists each check. Fix any failed check and run the installer again.
6. It registers two scheduled tasks and starts the worker: **OfficeToolsWorker** (runs as LOCAL SERVICE at startup and is re-checked every 5 minutes, so it needs nobody logged on and comes back after a crash) and **OfficeToolsWorker-Update** (daily 04:30 as SYSTEM: `yt-dlp -U` and `deno upgrade` on the copies in `bin\`; it refuses any other path).
7. It offers to stop the PC from sleeping on AC power. Say yes: a sleeping PC takes no jobs. Also check that Windows Update's active hours or a power plan do not put it to sleep.
8. In the web admin, **YouTube → Engine & worker** should now show the home worker online with its yt-dlp/ffmpeg/Deno versions, and the dashboard's **Home downloader** item turns green.

Installer options: `-VpsUrl <url>`, `-KeyFile <file>`, `-Reconfigure` (ask for URL and key again), `-AtLogon` (see below), `-SkipWinget` (use tools already installed).

**Files on the PC:** `C:\Program Files\OfficeToolsWorker\` (written only by administrators): `app\` the worker, `bin\` the tools, `logs\update-YYYYMMDD.log`. `C:\ProgramData\OfficeToolsWorker\`: `worker.json` the config, `data\jobs\` work folder (emptied as jobs finish), `data\logs\worker-YYYYMMDD.log` (14 days kept). An install made before this layout had `app\` and `bin\` under ProgramData; re-running `install.ps1` removes them.

**Local ceilings.** `worker.json` may hold `maxFileGB` (1–50), `maxRuntimeMin` (1–240) and `maxDurationMin` (1–1440). The worker uses the smaller of the server's limit and its own, and a server limit of 0 counts as the ceiling, so a compromised server cannot make the PC download without bound. The defaults are the largest values the admin allows.

**Status and logs:**
```powershell
Get-ScheduledTask OfficeToolsWorker | Get-ScheduledTaskInfo
Get-Content (Get-ChildItem 'C:\ProgramData\OfficeToolsWorker\data\logs\worker-*.log' | Sort-Object Name | Select-Object -Last 1).FullName -Tail 50
Start-ScheduledTask OfficeToolsWorker      # or Stop-ScheduledTask
```
The log names jobs by the first 8 characters of their id and never holds the key or video URLs.

**Update:** run `install.ps1` again from an updated copy of the repository. It replaces the worker files and re-registers the tasks; the VPS URL and key are kept (`-Reconfigure` to change them). yt-dlp and Deno update themselves daily.

**Uninstall:** `powershell -NoProfile -ExecutionPolicy Bypass -File home-worker\uninstall.ps1` removes the tasks, `C:\Program Files\OfficeToolsWorker\` and the work files and keeps `worker.json` and the worker logs; `-RemoveConfig` deletes the ProgramData folder too. Node.js, yt-dlp, FFmpeg and Deno stay installed (`winget uninstall --id <id>`). Rotate the worker key afterwards if the PC will not be used again.

**Troubleshooting:**
- **Page says the downloader is offline / admin shows the worker offline.** The worker has not called in for 90 s. Check the PC is on and awake, then the task (`Get-ScheduledTaskInfo` above; `LastTaskResult` 0 or 267009 = running) and the newest log. "the VPS refused the worker key (401)" means the key was rotated: run `install.ps1 -Reconfigure`. "needs a newer worker (426)": run the latest `install.ps1`. Network errors back off up to 60 s and recover on their own. Requests are still accepted for up to 90 s after the PC goes away; those jobs wait in the queue and fail (refunded) after the queue timeout. To keep serving while the PC is off for long, switch the engine to vps.
- **Self-test fails for a tool, or a tool works when you run it but not in the task.** The worker runs as LOCAL SERVICE, which cannot read other users' profiles. Re-run `install.ps1` (it copies profile-installed tools to `bin\`); if a tool still fails, `install.ps1 -AtLogon` runs the worker as your own account at logon instead — it then works only while you are logged on.
- **Jobs fail with "YouTube refused the download computer".** YouTube's bot check reached the home IP too; wait, or switch to vps for a while. yt-dlp updates daily; `update-*.log` shows the last update.
- **A job dies when the PC restarts.** An upload in progress resumes after the restart (only the missing chunks are sent) if the PC is back within about 90 s; otherwise the job is queued once more, then fails and is refunded.
- **"the server lost the partial upload (it restarted)" in the log.** The API was restarted (Option 5, Option 6 → h) during an upload and emptied its staging folder; the worker starts that upload over by itself (up to three times).
- **Uploads time out on a slow line.** Each chunk may take as long as it needs at about 0.5 Mbit/s (at least 2 minutes). On a slower line lower **Upload chunk size** in **Limits & cache**.
- **The admin shows a "Last address" that is not your home connection.** Someone else holds the worker key. Rotate it (**Rotate worker key**), put the new key into the PC (`install.ps1 -Reconfigure`) and **Purge cache**: a key holder can take queued jobs and upload any file that passes the type check as the cached copy of a video.

**Security notes for the PC.** The worker runs as LOCAL SERVICE, an account Windows gives the impersonation privilege; a bug in yt-dlp, ffmpeg or the JavaScript runtime that YouTube's data could exploit would run there, and from that account escalation to SYSTEM is a known path. Keep the tools current (the daily task does) and keep the PC for this job and ordinary use, not for secrets. Deno is the runtime yt-dlp uses for YouTube's challenge scripts, and it runs them without file or network permissions; without Deno, yt-dlp falls back to Node, which may not sandbox them, so make sure the self-test lists Deno.

**Security:** HSTS · TLS 1.2/1.3 · security headers · `microphone=(self)` for Speech & Voice · gzip · `client_max_body_size 1100M`

**Server layout:**
```
/var/www/office-tools/        ← frontend (sitemap.xml patched with real domain)
/opt/office-tools/repo/       ← git repo
/opt/office-tools/backend/    ← Node.js server + .env
/opt/office-tools/data/       ← SQLite DB (tools.db) + file uploads
    yt-cache/files/           ←   finished YouTube downloads (cache), served by nginx via X-Accel
    yt-cache/staging/         ←   uploads in progress (emptied at API start)
/opt/office-tools/admin-ui/   ← admin UI (copy of repo admin/, root-owned)
/var/lib/office-tools/toolstate/ ← tool-state markers + sitemap override (read by nginx)
/etc/office-tools/origin-pull/ ← origin-lock CA + client certificate (root only)
/opt/office-tools/yt-server/  ← yt-dlp engine "vps" (127.0.0.1:9000, internal only)
/etc/nginx/office-tools/yt-api.conf ← /yt-api/ → API server /api/yt/ (+ the internal file location)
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
