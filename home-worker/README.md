# YouTube home download computer

A small Node.js worker for a Windows PC at the site owner's home. It pulls YouTube download
jobs from the Office Tools server, runs yt-dlp and ffmpeg on this PC (a residential IP, which
YouTube blocks far less than a datacenter) and uploads the finished file in chunks. It never
listens on a port: every call is outbound HTTPS with the worker key.

**Install, update, status, uninstall and troubleshooting:** the repository README, section
"YouTube downloads: queue, codes and the home download computer". In short, from an elevated
PowerShell in a copy of this repository:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File home-worker\install.ps1     # install or update
powershell -NoProfile -ExecutionPolicy Bypass -File home-worker\uninstall.ps1   # remove (-RemoveConfig: also config + logs)
```

## Files

| File | Role |
|---|---|
| `worker.js` | Entry: `--config <worker.json>`, `--self-test [--report <file>]` |
| `lib/config.js` | Reads and checks `worker.json` (https only, key format, tool paths, local ceilings on the VPS limits) |
| `lib/loop.js` | Claim → run → upload, one job at a time; heartbeats; resumes an unfinished upload after a restart; back-off |
| `lib/runner.js` | yt-dlp `-j` then the download, argv from `../yt-server/ytdlp-core.js`; re-checks the URL with `../yt-server/url-guard.js`; clamps the VPS limits to the local ceilings |
| `lib/uploader.js` | `upload/init` → chunks with sha256 and retries (time limit grows with the chunk) → `complete` (asked again while it answers 202 pending); starts over on 409 `restart_upload` |
| `lib/vps-client.js` | HTTP client: key in the header only, no redirects followed, answers capped at 1 MiB |
| `lib/log.js` | Daily log file, 14 days kept, key redacted |
| `install.ps1`, `uninstall.ps1` | Windows PowerShell 5.1+ installer (winget tools copied to an admin-only `bin`, folders taken over and ACL'd, scheduled tasks) |
| `fixtures/` | Test helpers (fake VPS, fake yt-dlp, test media); kept outside `test/` so a bare `node --test` does not run them as tests |

`install.ps1` copies this folder and `yt-server/ytdlp-core.js` + `url-guard.js` into
`C:\Program Files\OfficeToolsWorker\app\` in the same relative layout, so the requires work both
there and in the repository. The tools go to `C:\Program Files\OfficeToolsWorker\bin\`; the
config and the work and log folders stay in `C:\ProgramData\OfficeToolsWorker\`.

## Tests

`npm test` or a bare `node --test` (no dependencies; both run the same files). `test/e2e.test.js` starts the real API server and this worker on
127.0.0.1 with a fake yt-dlp; the PowerShell scripts are only parsed, never run.
