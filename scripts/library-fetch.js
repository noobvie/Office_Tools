#!/usr/bin/env node
/**
 * scripts/library-fetch.js — fill the Offline library from the operator's HOME PC.
 *
 *   node scripts/library-fetch.js <list.txt> --out <dir> [--audio] [--dry-run]
 *
 * It runs on a home connection (Windows, macOS or Linux) because YouTube blocks datacenter
 * IPs; the VPS never downloads library items itself. For every line of the list it runs the
 * local yt-dlp, turns the info JSON into the `<file>.meta.json` sidecar, validates that with
 * the server's own validateSidecar (backend/lib/library-manifest.js — one validator for both
 * ends), and leaves <out>/<topic>/<name>.<ext> + sidecar ready for upload. It prints the scp
 * command and never uploads by itself, so it stores no host, user or key.
 *
 * List file, one item per line, '#' starts a comment line:
 *   topic | url | licence [| title] [| licence_note]
 *
 * yt-dlp is spawned with an argument array and no shell: nothing from the list file or the
 * info JSON is ever parsed by a shell. The URL handed to yt-dlp is rebuilt from the checked
 * video id, never the raw text of the line.
 *
 * Exit: 0 every item ready, 1 some item failed (the others are still written), 2 usage, an
 * unreadable list, or a list with bad lines (nothing is downloaded then).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { isValidName, isValidTopic, validateSidecar, LICENCES } = require('../backend/lib/library-manifest');

const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
// A YouTube-side licence is only ever "YouTube standard" or Creative Commons; YouTube's one CC
// option is CC BY 3.0, so a CC video maps to CC-BY-3.0.
const YOUTUBE_CC_LICENCE = 'CC-BY-3.0';
// Licences the operator can claim without YouTube's CC flag: the rights come from elsewhere.
const OWN_RIGHTS = new Set(['permission', 'own-work']);
const MAX_INFO_JSON = 64 * 1024 * 1024;

/**
 * One YouTube single-video URL → { ok: true, videoId, href } | { ok: false, error }.
 * Same rules as the page's command builder: exact host match (no endsWith), no userinfo or
 * port, no backslash or control characters, id re-validated, URL rebuilt from the id.
 * A playlist-only link is refused: the library holds single files.
 */
function parseVideoUrl(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'invalid_url' };
  const s = raw.trim();
  if (!s || s.length > 2048 || CONTROL_RE.test(s) || s.includes('\\')) return { ok: false, error: 'invalid_url' };
  let u;
  try { u = new URL(s); } catch { return { ok: false, error: 'invalid_url' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, error: 'invalid_url' };
  if (u.username || u.password || u.port) return { ok: false, error: 'unsupported_host' };
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!YT_HOSTS.has(host)) return { ok: false, error: 'unsupported_host' };
  let id = null;
  const seg = u.pathname.split('/').filter(Boolean);
  if (host === 'youtu.be') id = seg.length === 1 ? seg[0] : null;
  else if (u.pathname === '/watch') id = u.searchParams.get('v');
  else if (seg.length === 2 && ['shorts', 'live', 'embed', 'v'].includes(seg[0])) id = seg[1];
  if (id === null) return { ok: false, error: 'unsupported_url' };
  if (!VIDEO_ID_RE.test(id)) return { ok: false, error: 'invalid_url' };
  return { ok: true, videoId: id, href: `https://www.youtube.com/watch?v=${id}` };
}

/** One list line → null (blank/comment) | { ok: true, entry } | { ok: false, error }. */
function parseListLine(line) {
  const s = String(line).replace(/^\uFEFF/, '').trim();
  if (!s || s.startsWith('#')) return null;
  const f = s.split('|').map(x => x.trim());
  if (f.length < 3 || f.length > 5) return { ok: false, error: 'expected "topic | url | licence [| title] [| licence_note]"' };
  const [topic, url, licence, title = '', licence_note = ''] = f;
  if (!isValidTopic(topic)) return { ok: false, error: `bad topic "${topic}" (a-z 0-9 -, starts with a letter or digit, max 40)` };
  if (!Object.hasOwn(LICENCES, licence)) return { ok: false, error: `unknown licence "${licence}" (one of ${Object.keys(LICENCES).join(', ')})` };
  if (licence === 'permission' && !licence_note) return { ok: false, error: 'licence "permission" needs a licence_note (who granted it) as the 5th field' };
  const u = parseVideoUrl(url);
  if (!u.ok) return { ok: false, error: `${u.error}: ${url.slice(0, 120)}` };
  return { ok: true, entry: { topic, videoId: u.videoId, href: u.href, licence, title, licence_note } };
}

/** The whole list → { entries, errors: [{ line, error }] }. A video listed twice is an error. */
function parseList(text) {
  const entries = [];
  const errors = [];
  const seen = new Map();
  String(text).split(/\r?\n/).forEach((line, i) => {
    const r = parseListLine(line);
    if (r === null) return;
    if (!r.ok) { errors.push({ line: i + 1, error: r.error }); return; }
    if (seen.has(r.entry.videoId)) { errors.push({ line: i + 1, error: `video ${r.entry.videoId} already listed on line ${seen.get(r.entry.videoId)}` }); return; }
    seen.set(r.entry.videoId, i + 1);
    entries.push({ ...r.entry, line: i + 1 });
  });
  return { entries, errors };
}

/**
 * File name for the library: <ascii-title-slug ≤80>-<id>.<ext>. Library names are lower-case
 * only (NAME_RE), so the id is lower-cased; the id still keeps names unique in practice and
 * publish refuses to overwrite an existing file anyway.
 */
function slugName(title, videoId, ext) {
  const slug = String(title || '')
    .normalize('NFKD').replace(/\p{M}+/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 80).replace(/-+$/, '');
  const id = String(videoId).toLowerCase();
  const name = `${slug || 'video'}-${id}.${ext}`;
  if (!isValidName(name)) throw new Error(`cannot build a valid file name from id ${videoId}`);
  return name;
}

/** YouTube's `license` field → the library licence id it proves, or null (standard licence). */
function youtubeLicence(info) {
  const l = info && typeof info.license === 'string' ? info.license : '';
  return /creative\s*commons/i.test(l) ? YOUTUBE_CC_LICENCE : null;
}

/**
 * May this item go into the library? { ok, error?, warning? }. YouTube's own CC flag, or the
 * operator's claim that the rights come from elsewhere (permission / own-work), is required.
 */
function checkLicence(info, licence) {
  const yt = youtubeLicence(info);
  if (!yt && !OWN_RIGHTS.has(licence)) {
    const shown = info && typeof info.license === 'string' && info.license ? info.license : 'Standard YouTube License';
    return { ok: false, error: `YouTube lists this video as "${shown.slice(0, 80)}", not Creative Commons; use licence permission (with a note) or own-work only if that is true` };
  }
  if (yt && licence !== yt && !OWN_RIGHTS.has(licence)) {
    return { ok: true, warning: `YouTube's Creative Commons option is ${yt}, but the list says ${licence}; make sure the source really grants ${licence}` };
  }
  return { ok: true };
}

const cut = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * info JSON + list entry → { ok: true, value } | { ok: false, errors }, validated by the
 * server's validateSidecar. source_url is rebuilt from the checked id rather than copied
 * from the info JSON's webpage_url, so the sidecar never carries a link yt-dlp reported.
 */
function buildSidecar(info, entry, today) {
  if (!info || typeof info !== 'object') return { ok: false, errors: ['info JSON is not an object'] };
  if (info.id !== entry.videoId) return { ok: false, errors: [`info JSON is for "${String(info.id).slice(0, 20)}", expected ${entry.videoId}`] };
  const sidecar = {
    title: entry.title || cut(info.title, 200),
    source_url: entry.href,
    source_name: 'YouTube',
    author: cut(info.uploader, 200) || cut(info.channel, 200),
    licence: entry.licence,
    licence_note: entry.licence_note,
    added: today,
  };
  const d = typeof info.duration === 'number' ? Math.round(info.duration) : NaN;
  if (Number.isInteger(d) && d >= 0 && d <= 86400) sidecar.duration_s = d;
  const lang = typeof info.language === 'string' ? info.language.split(/[-_]/)[0].toLowerCase() : '';
  if (/^[a-z]{2,3}$/.test(lang)) sidecar.lang = lang;
  return validateSidecar(sidecar);
}

/** yt-dlp arguments (after the program name) for one item downloaded into tmpDir. */
function ytDlpArgs(href, tmpDir, audio) {
  return ['--no-playlist', '-t', audio ? 'mp3' : 'mp4', '--write-info-json', '--no-write-playlist-metafiles',
    '-o', path.join(tmpDir, '%(id)s.%(ext)s'), href];
}

/** Package-manager install lines (no piped scripts), the same set the page's Get the app tab shows. */
function installHelp(platform) {
  if (platform === 'win32') {
    return ['winget install --id yt-dlp.yt-dlp -e', 'winget install --id Gyan.FFmpeg -e', 'winget install --id DenoLand.Deno -e',
      '(open a new terminal afterwards so PATH picks them up)'];
  }
  if (platform === 'darwin') return ['brew install yt-dlp ffmpeg'];
  return ['sudo apt install pipx ffmpeg   (or your distro\'s equivalent)', 'pipx install "yt-dlp[default,deno]"',
    '(apt install yt-dlp is often too old to work with YouTube)'];
}

/** The upload command for the folders written in this run. */
function scpHelp(outDir, topics) {
  const dirs = [...topics].sort().map(t => {
    const p = path.join(outDir, t);
    return /[\s"'$`]/.test(p) ? `"${p}"` : p;
  });
  return [
    `scp -r ${dirs.join(' ')} root@<your-vps>:/opt/office-tools/library/incoming/`,
    'A non-root SSH user uploads to ~/library-incoming/ instead and gives that folder to the menu.',
    'Then on the VPS: sudo bash deploy.sh → 6 → m) Offline library → 1) Publish uploads + rebuild.',
  ];
}

/** Default runner: spawn without a shell, yt-dlp's own progress on this terminal. */
function spawnRun(cmd, args) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(cmd, args, { shell: false, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }); }
    catch (e) { resolve({ code: null, error: e }); return; }
    child.on('error', e => resolve({ code: null, error: e }));
    child.on('close', code => resolve({ code }));
  });
}

/** Quiet runner for the presence checks (`yt-dlp --version`, `ffmpeg -version`). */
function spawnProbe(cmd, args) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(cmd, args, { shell: false, stdio: 'ignore', windowsHide: true }); }
    catch (e) { resolve({ code: null, error: e }); return; }
    child.on('error', e => resolve({ code: null, error: e }));
    child.on('close', code => resolve({ code }));
  });
}

/** rename, or copy + unlink across filesystems (the temp dir is often on another drive). */
function moveFile(src, dst) {
  try { fs.renameSync(src, dst); return; } catch (e) { if (e.code !== 'EXDEV') throw e; }
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  fs.unlinkSync(src);
}

/** Download, check and place one entry. Returns { ok, file?, error?, warning? }. */
async function fetchOne(entry, ctx) {
  const ext = ctx.audio ? 'mp3' : 'mp4';
  const tmp = fs.mkdtempSync(path.join(ctx.tmpdir, 'ot-library-fetch-'));
  try {
    const r = await ctx.run('yt-dlp', ytDlpArgs(entry.href, tmp, ctx.audio));
    if (r.error) return { ok: false, error: `yt-dlp did not start (${r.error.code || r.error.message})` };
    if (r.code !== 0) return { ok: false, error: `yt-dlp exited with code ${r.code}` };
    const infoPath = path.join(tmp, `${entry.videoId}.info.json`);
    const media = path.join(tmp, `${entry.videoId}.${ext}`);
    let info;
    try {
      const st = fs.lstatSync(infoPath);
      if (!st.isFile() || st.size > MAX_INFO_JSON) throw new Error('not a regular file of sane size');
      info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    } catch (e) { return { ok: false, error: `no usable info JSON (${e.message})` }; }
    const lic = checkLicence(info, entry.licence);
    if (!lic.ok) return { ok: false, error: lic.error };
    const side = buildSidecar(info, entry, ctx.today);
    if (!side.ok) return { ok: false, error: `sidecar refused: ${side.errors.join('; ')}` };
    let st;
    try { st = fs.lstatSync(media); } catch { return { ok: false, error: `yt-dlp left no ${entry.videoId}.${ext} (is ffmpeg installed?)` }; }
    if (!st.isFile()) return { ok: false, error: `${entry.videoId}.${ext} is not a regular file` };
    const name = slugName(side.value.title, entry.videoId, ext);
    const dir = path.join(ctx.outDir, entry.topic);
    const dst = path.join(dir, name);
    if (fs.existsSync(dst)) return { ok: false, error: `${entry.topic}/${name} already exists in the output folder` };
    fs.mkdirSync(dir, { recursive: true });
    moveFile(media, dst);
    fs.writeFileSync(`${dst}.meta.json`, `${JSON.stringify(side.value, null, 2)}\n`);
    return { ok: true, file: `${entry.topic}/${name}`, warning: lic.warning };
  } finally {
    // The info JSON (and any partial download) goes with the temp folder.
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const USAGE = 'usage: node scripts/library-fetch.js <list.txt> --out <dir> [--audio] [--dry-run]';

function parseArgs(argv) {
  const opt = { audio: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--audio') opt.audio = true;
    else if (a === '--dry-run') opt.dryRun = true;
    else if (a === '--out') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error('--out needs a folder');
      opt.out = argv[++i];
    } else if (a.startsWith('--')) throw new Error(`unknown option "${a}"`);
    else if (opt.list) throw new Error(`unexpected argument "${a}"`);
    else opt.list = a;
  }
  if (!opt.list) throw new Error('no list file given');
  if (!opt.out) throw new Error('--out is required');
  return opt;
}

/**
 * CLI body. `deps` replaces the outside world in tests: run/probe (spawners), tmpdir,
 * platform, now. Resolves to the exit code.
 */
async function main(argv, out, err, deps = {}) {
  const run = deps.run || spawnRun;
  const probe = deps.probe || spawnProbe;
  const platform = deps.platform || process.platform;
  let opt;
  try { opt = parseArgs(argv); } catch (e) { err(`error: ${e.message}\n${USAGE}`); return 2; }

  let text;
  try { text = fs.readFileSync(opt.list, 'utf8'); } catch (e) { err(`error: cannot read ${opt.list}: ${e.message}`); return 2; }
  const { entries, errors } = parseList(text);
  for (const e of errors) err(`${opt.list}:${e.line}: ${e.error}`);
  if (errors.length) { err('Fix the lines above; nothing was downloaded.'); return 2; }
  if (!entries.length) { err('The list has no items.'); return 2; }

  const outDir = path.resolve(opt.out);
  if (opt.dryRun) {
    for (const e of entries) out(`${e.topic} | ${e.licence} | yt-dlp ${ytDlpArgs(e.href, '<tmp>', opt.audio).join(' ')}`);
    out(`${entries.length} item(s) would be written under ${outDir}`);
    return 0;
  }

  const missing = [];
  for (const [cmd, args] of [['yt-dlp', ['--version']], ['ffmpeg', ['-version']]]) {
    const r = await probe(cmd, args);
    if (r.error || r.code !== 0) missing.push(cmd);
  }
  if (missing.length) {
    err(`missing: ${missing.join(', ')}. Install with:`);
    for (const l of installHelp(platform)) err(`  ${l}`);
    return 2;
  }

  const ctx = { run, outDir, audio: opt.audio, tmpdir: deps.tmpdir || os.tmpdir(),
    today: (deps.now || new Date()).toISOString().slice(0, 10) };
  const topics = new Set();
  let failed = 0;
  for (const e of entries) {
    out(`── ${e.topic} | ${e.href}`);
    let r;
    try { r = await fetchOne(e, ctx); } catch (x) { r = { ok: false, error: x.message }; }
    if (r.ok) {
      topics.add(e.topic);
      if (r.warning) err(`warning (line ${e.line}): ${r.warning}`);
      out(`ready ${r.file}`);
    } else {
      failed++;
      err(`failed (line ${e.line}): ${r.error}`);
    }
  }
  out(`ready ${entries.length - failed}, failed ${failed}`);
  if (topics.size) {
    out('Upload:');
    for (const l of scpHelp(outDir, topics)) out(`  ${l}`);
  }
  return failed ? 1 : 0;
}

if (require.main === module) {
  for (const s of [process.stdout, process.stderr]) s.on('error', e => { if (e.code !== 'EPIPE') throw e; });
  main(process.argv.slice(2), s => process.stdout.write(`${s}\n`), s => process.stderr.write(`${s}\n`))
    .then(code => { process.exitCode = code; });
}

module.exports = {
  parseVideoUrl, parseListLine, parseList, slugName, youtubeLicence, checkLicence, buildSidecar,
  ytDlpArgs, installHelp, scpHelp, fetchOne, main,
};
