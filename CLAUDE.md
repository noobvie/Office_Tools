# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

**Backend (port 3001):**
```bash
cd backend && npm install
npm start          # production
npm run dev        # nodemon watch mode
node --check office-tools-server.js  # syntax check only
npm test           # node:test suite (backend/test/), zero dependencies
HOST=127.0.0.1 PORT=3999 npm start   # local smoke test: bind loopback only (HOST unset = all interfaces in the code; `deploy.sh` writes `HOST=127.0.0.1` into both services' `.env`)
```

**YT server (127.0.0.1:9000, internal "vps" engine) and home worker:**
```bash
cd yt-server && npm install && npm test
cd home-worker && npm test     # no dependencies; includes an end-to-end test against the real backend
```

**Frontend:** No build step. Open `index.html` or any `tools/<name>/index.html` directly in a browser, or serve statically. Point `js/config.js` → `localhost:3001` for backend features.

**Mechanical sweep — run before committing anything under `tools/`, `js/`, `index.html`, `sitemap.xml`:**
```bash
node scripts/check-tools.js            # the gate: exit 1 on any finding not in the baseline (~1 s)
node scripts/check-tools.js --strict   # baseline ignored; passes today (baseline is empty, only ACCEPTED rows are skipped)
node scripts/check-tools.js --verbose  # also list the baselined findings
node scripts/check-tools.js --update-baseline   # accept the current findings; commit the JSON and say why
```
It checks cross-tool invariants nobody checks by reading one page: tool dir ↔ hub card ↔ `OT_TOOLS`
↔ sitemap ↔ category all agree; required `<head>`; every CDN script pinned to x.y.z with SRI;
`innerHTML` fed data goes through an escape helper (heuristic); no `console.log`; no `#hex` or
undefined `var(--x)` in a page's CSS; resources load only from operator/CDN/allow-listed hosts;
`node --check` + every inline `<script>` compiled + every ld+json parsed. Pre-existing findings
live in `scripts/check-tools.baseline.json` (a ratchet: new ones fail, fixed ones are reported as
stale so the debt only shrinks). Policy tables (`HUB_CAT_MAP`, `FILE_HOST_ALLOW`) are at the top of
the script — adding a third-party host or a hub category is an edit there, not a baseline entry.
`scripts/check-html.js` is the theme-init subset and still runs alone.

**Rules the sweep enforces (keep them true):**
- **SRI:** every CDN `<script>`/`<link>` is pinned to an exact version with `integrity` + `crossorigin="anonymous"`; injected loaders set `integrity`/`crossOrigin` too (speech-voice fetches with `integrity` and imports a blob: URL). Hash: `curl -s URL | openssl dgst -sha384 -binary | openssl base64 -A` → `sha384-…`. jsDelivr *generates* some `.min.js` (docx, jsqr) with unstable bytes — confirm the file exists in `data.jsdelivr.com/v1/packages/npm/<pkg>@<ver>?structure=flat` before hashing.
- **escHtml:** every interpolation of non-literal data into `innerHTML` goes through `escHtml` (common.js; it does NOT escape `'`). In an `onclick` JS string use `data-*` + `this.dataset`. Rendering HTML you did not write (marked output, pasted HTML) goes through `otSetSafeHtml`. A page-local `escHtml` without `"` shadows common.js — never put it in an attribute. Peer/network ids are validated at the source (file-drop `FD_FID_RE`).
- **Colours:** no `#hex` in a tool's CSS — use theme tokens; ink on a solid accent fill is `var(--on-primary)`, badges are `--X-dim` background + `--X` text. Every `var(--x)` must be defined in all four theme blocks of `css/style.css`.
- **Accepted residuals** (the `ACCEPTED` table in check-tools.js — file-level, so review those files by eye): intrinsic colours (game boards, syntax/category scales, white paper/QR/iframe surfaces, transparency checkerboards, donate.html brand palette) and server/sample `console.log`. SRI cannot cover tesseract.js's worker/core/wasm and `tessdata` language files, transformers.js's onnx wasm + HuggingFace weights, or the pdf.js worker (pinned only). image-upscale uses Upscaler's default model only.
- **Analytics:** GA4 (`OT_GA_ID` in common.js) is kept site-wide, disclosed in `pages/privacy.html`; skipped on localhost/file:. No other tracker — the `hosts` rule fails any other.

**Deploy to server:**
```bash
sudo bash deploy.sh          # install/update/add domain
```

---

## Architecture

### Frontend — no framework, no build

Every tool is a `tools/<name>/index.html`; larger ones keep their script in files next to it. There is no bundler, no transpilation. Each page includes:
- an **inline** theme-init `<script>` in `<head>` before the stylesheet — sets `data-theme` (default `matrix`) with zero fetch delay so there is no flash of the wrong theme on first paint. The static `<html data-theme="matrix">` attribute must match this default. (Inlined rather than an external file precisely to avoid the fetch round-trip that caused the flash.)
- `../../css/style.css` — all shared styles and CSS variables
- `../../js/config.js` — exposes `window.OT_CONFIG.API_SERVER_URL`
- `../../js/common.js` — theme toggle (`initThemeToggle`), `copyText(text, btn)`
- `../../js/vietnamese.js` — **opt-in, include only where needed** (currently `pdf-to-text`).
  `window.OTVietnamese`: legacy Vietnamese font encodings (TCVN3/ABC, VNI-Windows, VISCII)
  → Unicode, plus NFC composition, VIQR/Telex, and `detect()`. Its tables are **generated,
  not hand-edited** — run `node scripts/gen-vietnamese-tables.js [--write]`, which re-derives
  them from iconv-lite plus a pinned upstream and aborts if the two sources disagree.
  `detect()` ranks candidates by whether the RESULT is valid Vietnamese, not by how much junk
  a conversion cleared: German `größer/Prüfung/Grüße` clears more "junk" under TCVN3 than real
  VNI text does under VNI, so a junk-count heuristic picks the wrong answer on both.
  `proofread(corpus, target)` is a separate layer for **OCR output only**: Vietnamese OCR
  errors are REAL WORDS (`cái`→`cói`, `đã`→`đỡ` — tone kept, vowel changed), so `isSyllable`
  passes them and no spell check can help. It scores against **the document's own word
  frequencies**, not a bundled corpus — no data file, and a document really about `đỡ` is left
  alone. Never run it on pdf-extracted text: that text is exact, so a rare word in it is a
  real word. `PROOF_KEEP` stops grammar particles being rewritten.

  **Three provenance rules the repair layer must keep straight**, each of which silently
  corrupts text if broken: (1) a *font* encoding must never touch an OCR page (tesseract emits
  Unicode; TCVN3 over correct Vietnamese gives `và`→`vỔ`) — a *typing* convention still may;
  (2) `detect()` must ignore OCR pages, or correct Unicode raises the baseline and talks it out
  of a right answer (measured: survives 3 OCR pages against one garbled page, dies at 6);
  (3) a document may mix two legacy fonts, so encoding is chosen **per `item.fontName`**
  (`pageSpans`), not per document — one global encoding repairs most of such a file and
  quietly damages the rest, which is exactly what "a few words are still wrong" looks like.

- `../../js/photo-*.js` — **shared by image-converter (`ic-*.js`) and photo-editor (`pe-*.js`)**. One way only:
  page → `photo-ui` (controls), `photo-batch` (queue, names, ZIP) → `photo-formats` (the table of input formats: a new
  format is a new row) → `photo-cr3` and `photo-tasks` (one line for all pixel work, worker or page) → `photo-worker` (the
  pixel work) → `photo-enhance` (Auto Enhance math), `photo-lut` (color tables, `.cube` files), `photo-raw` (RAW decoding with
  `js/vendor/flashraw-*`). `photo-looks` (the looks as formulas, editor only) makes tables for `photo-lut`.
  - All of them and the `ic-`/`pe-` files carry **one `?v=`** in both pages: change any, bump all (the worker takes it over).
  - CR3 gives the JPEG the camera stored. It has no EXIF orientation and no color space of its own, so `photo-cr3` adds
    EXIF and ICC blocks from the CR3; without them photos lie on their side and Adobe RGB looks dull.
  - "Develop from RAW" is optional, and automatic for a CR3 without a JPEG (HDR mode). The decoder is young: before an
    update, compare all sample cameras by eye, also at -2 EV, where wrong sensor limits show as pink highlights.
  - AI: `photo-cutout` (subject), `photo-tap` (the thing at a place) and `photo-erase` (fills a hole), each with a worker, on
    `photo-ai` (one network in memory, two on a large computer) and `photo-ai-worker` (models, licences, SHA-256). Try another form
    of a model on real photos first: the 8-bit and 16-bit ones of EdgeTAM load and run, but are wrong. Only MIT, Apache or BSD
    **weights**, not just code: no `@imgly/background-removal` (AGPL), no MI-GAN (non-commercial).
  - Magic eraser: `pe-marks` (strokes and tapped things, no edit yet) ← `pe-eraser` (panel). Then `peRender.mend()` changes the pixels
    below the adjustments, which stay, or the marks become `photo.cut`.
  - Only one photo is worked on at a time (the editor also holds the one on screen); the rest are Blobs and data.
  - Undo in the editor: changes of settings, texts and shapes become steps by themselves, if `auto`, `look`, `adj` and each overlay
    are replaced, never changed in place. Whatever changes pixels goes through `peUndo.around()` or `startStroke()`/`endStroke()`;
    otherwise the photo's history starts anew.
  - Texts and shapes: `pe-geometry` (numbers only) → `pe-overlays` (draw, frames) → `pe-select` (handles, keys) → `pe-objects`
    (panels). Each has an `id` that stays; change the list with `peRender.setOverlays()`, and show a movement with `showDraft()`.
  - Whole photo: `pe-reframe` (crop, turn, mirror, resize; texts and shapes go along through `peOverlays.mapped`) ← `pe-crop`
    (panel; an open crop is applied by `peCrop.finish()` before anything else happens). `pe-handles` draws both frames.
  - Background: `photo.cut` = `{ mask, back, shadow }` is data like the texts; the pixels stay whole. `pe-backdrop` draws it (on screen and
    for files), `pe-background` is the panel, `pe-brush` the gestures of all brushes. Everything that draws a photo has to know `cut`.
  - Commands: `pe-commands` (list and check; **the same file as `backend/lib/photo-commands.js`**, change both) ← `pe-phrases` (typed
    words, only when every word is understood) and `POST /api/photo/prompt` (the rest: words only) → `pe-actions` (does them, one undo
    step each; the goal buttons use it too) ← `pe-prompt` (box). A new command also goes into the instructions in `lib/photo-prompt.js`.
  - Quick edits: `pe-goals` (panel) and `pe-actions` decide by `pe-measure` (numbers only: subject, head, frame, tilt, border; rules of thumb, so check
    changes on real photos too). `pe-subject` runs the AI for every panel that needs a subject.
  - On screen: `pe-view` (zoom, pan, fingers; the stage really gets larger, so measure `#peStage`) and `pe-compare` (before/after line).
    "Before" is the opened file laid by `photo.frame`, so whatever moves pixels has to go through `peRender.reframe()` with a matrix.
  - Autosave: `pe-store` (IndexedDB; one session per open page, held by a Web Lock) ← `pe-autosave` (`pack()`/`unpack()` of a photo; the
    offer to go on; 7 days). A new field of a photo, or a new kind of background, has to go through both, or it is lost after a reload.
  - Tests: `backend/test/photo-*.test.js` (no pixels: check drawing and encoding in a real browser).

- `../../js/signature-ink.js` — shared by signature-extractor and pdf-sign (Upload tab); the file is also its own worker.
  Plain pixel math, no AI model: a cut-out network keeps the paper or loses thin strokes. One `?v=` in both pages. Tests:
  `backend/test/signature-ink.test.js` (drawn photos; judge changes on real ones too).

The hub (`index.html`) renders a tool grid with search and category filters. Adding a tool = creating the `tools/<name>/` directory and inserting a card into the correct `<section class="category-section">` in `index.html`.

### Backend — Express server + `backend/lib/`

`backend/office-tools-server.js` holds all API routes, grouped by feature with inline
comments (`// ── Section ──`). Add new endpoints before the `// ── Start ──` block at the
bottom. Shared, self-contained primitives are being peeled into `backend/lib/` (the whole
`backend/` tree is rsync'd on deploy, so new subfiles ship automatically). Prefer a small
`lib/` module over a fourth copy of a helper.

**Rate limiting** — use the shared factory in `backend/lib/rate-limit.js` (it replaced ~9
copy-pasted `_xxxRateMap`/`_xxxAllow`/`xxxRLMiddleware` triples). Never hand-roll a new map:
```js
const { makeRateLimiter } = require('./lib/rate-limit');
const myRL = makeRateLimiter({ windowMs: 60_000, max: 15, message: '…' });
app.get('/x', myRL.middleware, handler);   // 429 { error: message } when over
if (!myRL.allow(ip)) …                       // inline form with a caller-chosen key
```
**Client IP** — never read `X-Forwarded-For` or `CF-Connecting-IP`. Use `clientIp(req)` from `backend/lib/client-ip.js` (trusts nginx's `X-Real-IP` only from a loopback peer; nginx maps Cloudflare's header to `$remote_addr` via `/etc/nginx/office-tools/realip.conf`) and `rateKey(ip)` for any limiter or per-IP cap key (IPv6 → /64). `makeRateLimiter().middleware` already does both. Async routes are wrapped by `guardAsyncRoutes` (`lib/http-guards.js`); coerce request values with `str()` from `lib/sanitize.js`, never `.trim()` a raw `req.query.x`. The create/feedback routes use the server-issued CAPTCHA in `lib/captcha.js` (`GET /api/captcha` → `ans` + `ctoken`).

One ordering gotcha: `myRL.middleware` is a `const`, so a route registered **above** the
`makeRateLimiter` line can't reference it (temporal dead zone at startup). `netRLMiddleware`
is the live example — it's used by `/api/resolve` earlier in the file, so it's kept as a
hoisted `function` wrapper around its limiter. Define shared middlewares before their first use.

**SSE streaming pattern** (ping, traceroute):
```js
res.setHeader('Content-Type', 'text/event-stream');
res.flushHeaders();
proc.stdout.on('data', chunk => res.write(`data: ${JSON.stringify(line)}\n\n`));
proc.on('close', () => { res.write('data: "[DONE]"\n\n'); res.end(); });
req.on('close', () => proc.kill());
```

**DNS queries** go through Cloudflare DoH (`https://cloudflare-dns.com/dns-query?name=&type=`, `Accept: application/dns-json`). Allowed types are whitelisted in `_DNS_ALLOWED_TYPES`.

**SQLite** uses Node's built-in `node:sqlite` (synchronous, no npm package). Tables: `short_urls`, `pastes`, `file_shares` (created inline in `office-tools-server.js`); everything added since (tool states, reviews, admin) is a versioned migration in `backend/db/schema.js`. DB path defaults to `/opt/office-tools/data/tools.db`; both processes open it in WAL mode.

**child_process / host input** — always sanitize host strings with a strict character whitelist before passing to `spawn()`: `/^[a-zA-Z0-9.\-:\[\]_]+$/`, then resolve with `resolvePublicTarget` and hand the child the pinned IP, never the name (ping/traceroute do this).

**Outbound fetches — SSRF rule.** Every server-side request to a user-influenced address (uptime, proxy,
redirects, portcheck, ping, traceroute, any cert probe) goes through `backend/lib/safe-fetch.js`. Never call
`fetch()`, `http(s).request`, `tls.connect` or `net.connect` on one directly. Why: the lib validates the address
at CONNECT time on the exact DNS answer the socket uses (no rebinding window, and no `redirect:'follow'` that
skips the check after hop 1); it classifies IP literals itself, because Node never calls `lookup` for those;
its `lookup` honours the `{all:true}` shape that `autoSelectFamily` uses; and its byte cap counts DECODED bytes
(a gzip bomb). `isPublicIp` is the ONE classifier — never add a second list. Fixed-host calls (DoH, rdap,
hackertarget, ip-api, Gemini) stay on `fetch`. Any new regex over fetched HTML must be linear — see the
header of `lib/proxy-rewrite.js`. The backend never logs URLs, and the deployed vhost logs to `/var/log/nginx/office-tools.access.log` with the query string and the referer query removed (`office_tools_noquery` in `lib/nginx.sh`). ⚠ Codes that are part of the PATH (temp-inbox address, paste/file codes) are still logged.

### Theme system

Four themes: `light` → `dark` → `matrix` → `anime`. Set via `data-theme` on `<html>`. CSS variables used everywhere:

| Variable | Purpose |
|---|---|
| `--bg-card`, `--bg-secondary` | Surface backgrounds |
| `--border` | Borders |
| `--primary`, `--primary-dim` | Accent color + transparent tint |
| `--text`, `--text-muted` | Body and muted text |
| `--danger`, `--danger-dim` | Error states |
| `--radius`, `--transition` | Shape and animation |

### Network tools — backend endpoints

| Endpoint | Feature | Response |
|---|---|---|
| `GET /api/resolve?host=` | DNS A+AAAA resolve (IPv4+IPv6) | `{host, addresses:[{ip,family}]}` |
| `GET /api/portcheck?host=&port=` | Single TCP probe | `{host, port, open}` |
| `GET /api/portcheckbatch?host=&ports=` | Batch TCP probe (ports CSV, max 60) | `{host, results:[{port,open}]}` |
| `GET /api/net/ping` | SSE-streamed ping (Windows/Linux) | SSE |
| `GET /api/net/traceroute` | SSE-streamed traceroute | SSE |
| `GET /api/net/ptr?ip=` | Reverse DNS via `dns.reverse()` | JSON |
| `GET /api/net/redirects?url=` | URL Expander: every hop of a redirect chain (3xx, `Refresh:`, meta refresh; JS detected, never followed), each hop SSRF-guarded via `lib/safe-fetch.js`. Handler in `lib/redirects-route.js`. Own limiter `redirectRL` 12/min + a global in-flight cap of 16 (→ 503 `{error:'busy'}`); aborts the trace on client disconnect; `CORS_ORIGINS`, not `publicCors`; URLs never logged | `{input, start, hops:[{n,url,host,ip,status,kind,next,ms,server}], final:{url,status,contentType,title,ip,server}\|null, stop, stopDetail, jsRedirectHint, totalMs}` — `stop` ∈ final/max-hops/loop/blocked/non-web-scheme/timeout/error. 400 `{error}` bad/over-2048-char input, 403 `{error,url}` private input |
| `GET /ip` (alias `/api/ip`) | Public IP echo (ipify-style, **open CORS** `publicCors`, 60/min) — the caller's source IP only. Short public URL `…/tools-api/ip` (nginx strips `/tools-api/`). Echoes whichever family the connection used; `curl -4`/`-6` to pin one | `text/plain` default; `?format=json` → `{ip,family,ipv4,ipv6}` (only the connected family filled, other `null`); `?format=jsonp&callback=` (same object) |
| `GET /api/speed/ping`, `GET /api/speed/down?bytes=`, `POST /api/speed/up` | Internet Speed Test. Handlers in `lib/speed-test.js`: random bytes from one pool (64 KiB–32 MiB, default 4 MiB; HEAD not charged), upload counted and discarded (≤ 32 MiB, 413 over it). Every answer `Cache-Control: no-store, no-transform`, never a `Content-Encoding`. Caps: 8 open streams per visitor (429), 32 box-wide (503 `busy`), hourly MiB budgets per visitor and box-wide charged up front (`SPEED_*` env, clamped), 30 s per request. Own nginx location (40m body, gzip and access log off). Nothing logged or stored | ping 204; down `application/octet-stream`; up `{bytes, ms}` |
| `GET /api/domain/dns?domain=&type=` | DoH proxy — A/AAAA/MX/NS/TXT/CNAME/SOA/CAA | JSON |
| `GET /api/domain/whois`, `rdap`, `availability` | Domain info | JSON |
| `GET /api/email/validate?email=` | Syntax + MX + disposable + role-based check | JSON |
| `GET /api/email/disposable?email=\|domain=` | Disposable-domain check only | JSON |
| `GET /api/email/deliverability?domain=&selector=` | MX/SPF/DKIM/DMARC/MTA-STS/BIMI + 0–100 score | JSON |
| `GET /api/email/dnsbl?ip=\|host=` | IP vs ~12 DNSBL zones (OS resolver, not DoH) | JSON |
| `POST /api/email/inbox/new`, `GET …/inbox/:address/messages`, `DELETE …/inbox/:address`, `POST …/inbox/ingest` | Temp inbox (throwaway email) | JSON |

**Email tools (5, all in `🌐 Network & Web`):** Email Validator, Email Deliverability (the SPF/DKIM/DMARC config tester), DNSBL Blacklist Checker, Disposable Email Detector, Temp Inbox. Notes:
- DNS reads go through the `dohJson(name,type)` helper (Cloudflare DoH) **except DNSBL** — public DoH resolvers refuse Spamhaus-style queries, so `/api/email/dnsbl` uses a `dns.promises.Resolver({timeout,tries:1})` (the server's OS resolver). Results from a public resolver aren't authoritative; the tool says so.
- Disposable detection is a curated server-side `_DISPOSABLE_DOMAINS` set (extend it, or swap for a maintained list file later). The disposable-email tool also ships a small client-side fallback set so it works if the backend is down.
- DKIM has no canonical selector, so `/api/email/deliverability` probes `_DKIM_SELECTORS` (google/selector1/k1/proton/zoho/fastmail/…) plus any user-supplied `selector`.
- **Temp Inbox needs mail routing to actually receive** (the tool degrades gracefully — it still mints addresses but warns). Set `TEMP_INBOX_DOMAIN` in `.env`, add an MX record for it pointing at this box, and pipe inbound mail from the MTA (postfix/exim) to `POST /api/email/inbox/ingest` with the `X-Ingest-Secret` header (`INBOX_INGEST_SECRET`). Inboxes + mail auto-prune after `TEMP_INBOX_TTL_MIN` (default 60 min) via a 5-min interval. The address itself is the bearer secret for reading messages; HTML bodies render in a `sandbox=""` iframe. Tables `temp_inbox` + `temp_mail` are created in the main `db.exec` block.

IPv6 addresses are accepted with or without brackets (`[::1]` and `::1`); strip brackets with `.replace(/^\[|\]$/g, '')` before use.

**File Drop (`tools/file-drop/`) — WebSocket signaling at `/drop-ws`** (public URL
`wss://<domain>/tools-api/drop-ws`; dedicated `location = /tools-api/drop-ws` in deploy.sh adds
the Upgrade headers the generic `/tools-api/` block lacks). Uses the `ws` package attached to the
`app.listen` server handle (`attachDropSignaling`). Pure handshake relay: SDP/ICE JSON only — file
bytes go browser↔browser over WebRTC DataChannels and never touch the server. Peers are grouped by
public IP (`clientIp(req)` — see **Client IP** above; nginx resolves the Cloudflare visitor address) plus optional
6-digit room codes for cross-network pairing. Server pings every 30 s (Cloudflare idles silent
WebSockets out at ~100 s). Large incoming files stream to disk via the page-scoped service worker
`tools/file-drop/sw.js` (virtual `dl/<id>` URLs, ack-based backpressure); no-SW/iOS falls back to
an in-memory Blob (warn >1 GB).

**WebRTC tools (File Drop, Screen Share `/share-ws`, shared `js/rtc-peer.js`) → read `flowcharts/webrtc-tools.md` first.**

**IP-echo family-pinned subdomains (`ip4.<apex>` / `ip6.<apex>`) — the "both v4+v6" feature.**
A single hostname can only ever report the address family the connection physically arrived on
(one TCP connection = one family). To let a browser learn BOTH its IPv4 and IPv6, `deploy.sh`
optionally provisions two extra hostnames whose DNS is family-restricted: `ip4.<apex>` (**A-only**)
forces IPv4, `ip6.<apex>` (**AAAA-only**) forces IPv6. Each is an isolated nginx vhost
(`/etc/nginx/sites-available/office-tools-ipecho`, separate from the main site) that proxies all
paths to the backend `/ip`. The my-ip tool fetches both and merges them into one `{ipv4, ipv6}`
object (the "Both at once" card), where a family with no connectivity reads `null`.
- **Apex** = last two labels of the site domain (`tools.grin.money` → `grin.money` → `ip4.grin.money`);
  `_ipecho_apex` in deploy.sh. Wrong for multi-label TLDs (`.co.uk`) — set the hosts by hand there.
- **Setup is best-effort:** `setup_ip_echo` writes the conf, `nginx -t`, then certbot for both names;
  any failure warns and returns 0 so it can NEVER break the main site or fail the deploy. Re-run
  Option 2 once DNS has propagated. **`ip6.` needs a working public IPv6 (AAAA) on the server** or its
  cert won't validate. Frontend gates on `OT_CONFIG.IP_ECHO_V4/V6` (patched by `_patch_domain`); the
  card stays hidden until both are set.

**`portcheck` / `portcheckbatch` are a PUBLIC service** (open CORS `*`, not the `CORS_ORIGINS` allowlist that guards every other route) so any external page — e.g. a Grin solo-pool setup page on any domain — can verify its own stratum port. Two safeguards make this safe and must stay in place:
- **SSRF guard** (`resolvePublicTarget` in `backend/lib/safe-fetch.js`, classifying with `isPublicIp`, the one classifier every outbound route shares; `/api/net/ping` and `/api/net/traceroute` use the same function and hand the child process the resolved IP, never the name): rejects loopback/private/link-local/CGNAT/reserved/IPv4-mapped targets and resolves hostnames to a validated **public** IP *before* connecting, so the endpoint can't be used to probe the server's own internal network or cloud metadata (`169.254.169.254`). DNS-rebinding is defeated by connecting to the resolved IP, not the raw hostname.
- **Rate limit** `probeRLMiddleware`: `PROBE_RATE_PER_MIN` per visitor (code default 600, clamped 10–2000; `deploy.sh` writes 600), separate from `netRLMiddleware`'s 10/min on ping/resolve/ptr. On top of it: a per-DESTINATION cap (`PROBE_TARGET_PER_10MIN`, default 1200 port-probes) and a global socket cap (`PROBE_MAX_SOCKETS`). Raising any of these is only safe while the SSRF guard is intact.
- **Own address:** every outbound tool refuses the server's own public IPs (`makeSelfAddresses` in `safe-fetch.js`, plus `SELF_IPS` behind 1:1 NAT). The port checker alone can be allowed named ports against it with `PROBE_SELF_PORTS` (e.g. a pool's stratum ports on this same box); empty = refused.

Consumed by the Grin Node Toolkit solo-mining setup page (`web/07_mining_pool_solo/setup-solo-mining.html`, configured via its `data/config.json` → `portcheck_api`) to render live "🟢 reachable / 🔴 unreachable" pills.

### Servers

| Server | Port | Managed by |
|---|---|---|
| `backend/office-tools-server.js` | 3001 | systemd `office-tools-api.service` |
| `backend/admin/server.js` | 127.0.0.1:3002 | systemd `office-tools-admin.service` |
| `yt-server/server.js` | 127.0.0.1:9000 | systemd `office-tools-cobalt.service` |

nginx proxies `/tools-api/*` → 3001 and `/yt-api/*` → 3001 `/api/yt/*` (snippet
`/etc/nginx/office-tools/yt-api.conf`); nothing proxies to yt-server. The `backend/` and
`home-worker/` directories are excluded from the public web root.

**YouTube downloads** — the backend owns the queue, download codes, worker key, cache and
settings (`backend/lib/yt-*.js`, `routes/yt-*.js`, schema v8). Two engines behind one job state
machine: `home` = `home-worker/` on the operator's Windows PC pulls jobs over HTTPS (long-poll
claim, chunked upload; it never listens) from a residential IP; `vps` = the backend pushes jobs
to yt-server over loopback with `X-OT-Engine: $YT_ENGINE_SECRET`. Every answer stays under
Cloudflare's 100 s (long-poll 25 s, chunks ≤ 64 MiB, `complete` answers 202 pending after
~20 s). The backend's `maxHeight` is the only height cap (it is part of the cache key; yt-server
caps only if `MAX_QUALITY` is set). Worker test helpers live in `home-worker/fixtures/`, not
`test/` (a bare `node --test` must pass). No YouTube cookies anywhere — deploy's
`yt_cookie_cleanup` deletes old leftovers. yt-dlp argv is built only by `yt-server/ytdlp-core.js`
(the worker loads the same file; the URL is re-checked with `url-guard.js` in backend, yt-server
and worker). `yt-server/.env` holds operator settings: use `env_ensure`/`env_set_key`, never
`cat > .env`. Operator steps (install, codes, troubleshooting): README "YouTube downloads";
API and env: `backend/README.md`.

**YouTube Downloader page** (tabs Download / Get the app / Offline library; detail in README
Option 6 → h, m, n and `backend/README.md`):
- Stop server downloads with the switch (Settings, `cli.js yt-download`, Option 6 → n), never
  Pause/Hidden; off = nginx answers the page's `/yt-api/` paths with 503 `{"status":"error","error":{"code":"server_off"}}` (the worker routes stay open).
- `check-tools` scans every `tools/<id>/*.js`; the four `yt-*.js` share one `?v=YYYYMMDD`, bumped together.

**yt-dlp stack** — the pip commands live in ONE generated script, `/opt/office-tools/yt-update.sh`
(written by `install_ytdlp` in `lib/youtube.sh`); deploy runs it and so does
`/etc/cron.daily/yt-dlp-update`. It installs **nightly** `yt-dlp[default,deno]` — `[default]` brings
`yt-dlp-ejs` (the scripts that solve YouTube's JS challenges), `[deno]` the runtime they run in —
then the PO-token plugin, then `pot-update.sh`, which rebuilds the provider only when the plugin
version differs from `pot-server/.ot-built-version`. Never go back to a bare `pip install yt-dlp`:
it still runs, with formats missing, and `--no-warnings` hides the only message that says so.
`jsRuntimeArgs()` in `ytdlp-core.js` adds `--js-runtimes node:<its own binary>` to every call as the
fallback for a host without Deno (`YTDLP_JS_RUNTIMES` overrides it, `none` drops it). git inside
`pot-server/` runs as `www-data` (`_pot_git`), the tree's owner.

### Admin & tool states

Operator and security detail (env vars, CLI, gate, bot guard, rollback) is in `backend/README.md`.

- **Code:** `backend/admin/` (own process: `server.js`, `cli.js`, `lib/`, `routes/`); static UI in `admin/` (no build, ES modules, DOM only through `h()`, no inline script/style); state engine in `backend/lib/tool-state*.js`; reviews in `backend/lib/review-*.js` + `backend/routes/reviews-*.js`; widget in `js/reviews*.js`; schema in `backend/db/schema.js`. The public process never loads `backend/admin/`. New admin module = one `admin/routes/<x>.js`, one `admin/js/pages/<x>.js`, a nav entry, a migration.
- **Tool states** (set in the admin; nginx tests a marker file per non-live tool and asks the backend renderer, so an indexed tool URL is never a 404):

  | State | `/tools/<id>/` | Sitemap, hub, search | Tool API |
  |---|---|---|---|
  | `live` | static page | listed | open |
  | `maintenance` | 503 + `Retry-After` + shell page; needs `until` (max 48 h per stretch; paused after `until` + 1 h) | listed, badge | 503 `tool_maintenance` |
  | `paused` | 200 shell page | listed, badge | 503 `tool_paused` |
  | `hidden` | 200 shell + `noindex` | removed | 503 `tool_unavailable` |
  | `retired` | 301 to another live tool or a hub `#anchor` | removed | 410 `tool_retired` |

  The shell page keeps the tool's own title, description, ld+json and `.tool-about`.
- **A new tool API needs a row in `backend/lib/tool-state-routes.js`** (route to tool ids; shared-infra routes are listed there too). `npm test` (`router-coverage`) fails until it is added.
- **Reviews are automatic:** `js/common.js` loads `js/reviews.js` on every `/tools/<id>/` page that has a SoftwareApplication/WebApplication ld+json block. A tool page needs no review markup.
- Never name `localhost:3001` in a page or script: use `otApiBase()` (`js/common.js`); `check-tools` refuses a literal.
- Admin JS is ES modules: `node --check` skips them, so check with `node --input-type=module --check < file.js`.
- Admin CSS classes use the `ota-` prefix. **Never a class, id or file name starting with `ad-`/`ads`/`banner`**: ad blockers' generic rules hide such elements, and `body.ad-body` once blanked the whole admin for an operator running AdBlocker Ultimate.

### What needs the backend vs. what doesn't

Most tools are 100% browser-local. Backend is only required for: URL Shortener, Pastebin, File Share, Port Checker, Domain Checker, Network Toolkit, URL Expander, Internet Speed Test, and the five email tools (Email Validator, Email Deliverability, DNSBL Checker, Disposable Email Detector, Temp Inbox). The site works without a running backend — those tools just show an error (the Disposable Email Detector degrades to a small client-side blocklist).

### Adding a new tool checklist

1. Create `tools/<name>/index.html` — copy the header/footer pattern from any existing tool
2. Add a card to the correct `<section class="category-section">` in `index.html` with `data-keywords` and `data-name` for search
3. **Register the tool in the `OT_TOOLS` array in `js/common.js`** (`{ name, path, cat, icon, desc }`, plus `isNew: true` for the New-Tools panel; `release: 'draft'` while it is unfinished: a draft has no hub card and no sitemap URL, is hidden from sidebar/search/related tools, and deploy marks it `hidden` so the public never sees it. Release it by removing the field, then doing steps 2 and 4). This single registration is what powers the **left sidebar, header search, breadcrumb name, and the auto-injected "Related Tools" section** (`autoRelatedTools()`) — a tool missing from `OT_TOOLS` silently gets none of these. Related tools need no per-page markup: `autoRelatedTools()` injects them at runtime for any registered tool that has a `.page-tags` anchor (only ~8 of 115 tools override with an explicit `id="related-tools"`; the rest rely on auto). The `cat` string (emoji + label) must **exactly match** an existing category's string, or the tool lands in a category of one.
4. Add a `<url>` entry to `sitemap.xml` (`https://tools.grin.money/tools/<name>/`, today's date as `lastmod`)
5. If it needs backend APIs, add routes to `office-tools-server.js` before `// ── Start ──` **and a row in `backend/lib/tool-state-routes.js`** (see "Admin & tool states"); the page calls them through `otApiBase()`
6. Tools must be mobile-responsive, use CSS variables (not hardcoded colors), and add no analytics or cookies of their own (the only analytics is the site-wide GA4 loader in `js/common.js`, disclosed in `pages/privacy.html` — change one, change the other)
7. Run `node scripts/gen-hub-jsonld.js --write` (rebuilds the hub's `ItemList` from `OT_TOOLS`; `check-tools` and `npm test` fail when it is stale)
8. `node scripts/check-tools.js` passes with **no new findings** — steps 2–4 and rule 6 are what it
   enforces, and a new tool must not add to the baseline (a favicon `<link>`, SRI on every CDN
   script, and `escHtml` on every interpolation are cheaper on day one than ever again)

> **If Related Tools / sidebar / search are missing on a deployed tool page**, the usual cause is a **stale `js/common.js`** (cached or not redeployed) whose `OT_TOOLS` predates the tool — `autoRelatedTools()` can't find the current path and bails. Hard-refresh / redeploy `common.js`, don't add manual markup.

**Standard page structure every tool follows:**
```html
<header class="site-header">…back link, tool name, theme toggle…</header>
<main class="tool-main">
  <div class="tool-header"><h1>…</h1><p>…</p></div>
  <section class="tool-about"><h2>About …</h2><p>…</p></section>
  <!-- tool UI cards -->
  <div class="page-tags">…SEO keyword spans…</div>
</main>
<script src="../../js/config.js"></script>
<script src="../../js/common.js"></script>
<script>…tool logic…</script>
```

**Always escape user-visible output** with a local `escHtml` helper — every tool that renders dynamic content defines one:
```js
function escHtml(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
```

**`const API`** — tools that call the backend start their script block with:
```js
const API = otApiBase();   // js/common.js: config value, localhost:3001 only on localhost, else origin + /tools-api
```
