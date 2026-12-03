'use strict';

// Break-glass admin commands, run as the service user by deploy.sh option 6 over SSH:
//
//   node admin/cli.js set-password     new password twice on stdin; ends every session
//   node admin/cli.js has-password     exit 0 when a password is set, 1 when not
//   node admin/cli.js has-gate         exit 0 when the allow lists name at least one network or
//                                      country, 1 when both are empty (nobody can reach the admin)
//   node admin/cli.js unlock           clear every login lock (per-address and global); the failed
//                                      attempts stay in the table as the security log
//   node admin/cli.js allow-ip <cidr> [--force]
//                                      add an address or CIDR to the gate's allow list; a
//                                      prefix wider than IPv4 /16 or IPv6 /32 needs --force
//   node admin/cli.js show-gate        allow lists, lock state, sessions
//   node admin/cli.js reset-bot        login bot check back to pow at the default difficulty
//                                      (a Turnstile outage or a difficulty nobody can solve)
//   node admin/cli.js sync-tool-state  rebuild the tool-state markers and sitemap from the
//                                      database and the deployed registry (every deploy runs
//                                      it, so a draft tool is hidden before anyone sees it);
//                                      it also writes or removes the yt-download.off marker
//                                      to match its row, before the tool states and even when
//                                      no registry is found, so a wiped tool-state directory
//                                      heals on deploy; exit 1 if either part failed
//   node admin/cli.js yt-download <on|off|status>
//                                      the YouTube Downloader's server-download switch (the
//                                      same row as the admin Settings page, audited as the
//                                      CLI), then the marker nginx tests on /yt-api/
//   node admin/cli.js yt-engine <home|vps|status>
//                                      the YouTube download engine (the same row as the admin
//                                      YouTube page, audited as the CLI): home = the home download
//                                      computer pulls jobs, vps = yt-server on this box. status
//                                      also prints the worker's last call-in and the queue
//   node admin/cli.js set-state <tool id> live
//                                      put one tool back to live (audited as the CLI), rebuild the
//                                      markers and sitemap; the way out when the admin is down.
//                                      Other states are set in the admin. The deploy menu runs
//                                      this, then asks you to purge Cloudflare for the tool URL,
//                                      / and /sitemap.xml by hand.
//   node admin/cli.js mark-drafts <common.js>
//                                      write the hidden marker of every draft tool in that
//                                      registry file; needs no database and never removes a
//                                      marker (the deploy runs it on the pulled repo BEFORE the
//                                      site is copied, so a new draft is never served live)
//
// Passwords are read from stdin only, never from argv (argv is visible in `ps` and in
// shell history). On a terminal the input is not echoed; from a pipe the first two lines
// are taken. Exit codes: 0 done, 1 refused or failed, 2 usage.
//
// The database is TOOLS_DB (default /opt/office-tools/data/tools.db). Run it as the user
// that owns the database: a root-created -wal/-shm file would lock the services out.
// The tool-state files go to OT_TOOLSTATE_DIR (default /var/lib/office-tools/toolstate); the
// deployed site is found as the API server finds it (TOOLS_DIR, then /var/www/office-tools).

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const schema = require('../db/schema');
const auth = require('./lib/auth');
const gate = require('./lib/gate');
const audit = require('./lib/audit');
const { makeSettings } = require('./lib/settings');
const { makeSessionStore } = require('./lib/session');
const { withTx } = require('./lib/middleware');
const toolRegistry = require('../lib/tool-registry');
const { makeToolState, DEFAULT_STATE_DIR } = require('../lib/tool-state');
const toolFiles = require('../lib/tool-state-files');
const ytSwitch = require('../lib/yt-download-switch');
const ytSettings = require('../lib/yt-settings');
const ytAdmin = require('./lib/yt-admin');

const AUDIT_IP = 'cli';
const out = s => process.stdout.write(`${s}\n`);
const err = s => process.stderr.write(`${s}\n`);
// A reader that closes early (`show-gate | head`) is not a failure: stop writing, keep the exit code.
for (const s of [process.stdout, process.stderr]) s.on('error', e => { if (e.code !== 'EPIPE') throw e; });

function openDb() {
  const db = new DatabaseSync(process.env.TOOLS_DB || '/opt/office-tools/data/tools.db');
  schema.init(db);
  return db;
}

/** Read one line from a TTY without echo. Ctrl-C or Ctrl-D aborts. */
function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let buf = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (fn, v) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      fn(v);
    };
    function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(resolve, buf);
        if (ch === '\u0003' || ch === '\u0004') return done(reject, new Error('aborted'));
        if (ch === '\u007f' || ch === '\b') { buf = [...buf].slice(0, -1).join(''); continue; }
        buf += ch;
      }
    }
    stdin.on('data', onData);
  });
}

/** All of stdin (a pipe), as lines without their line endings. */
function readPipedLines() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { data += c; if (data.length > 64 * 1024) reject(new Error('input too long')); });
    process.stdin.on('end', () => resolve(data.split('\n').map(l => l.replace(/\r$/, ''))));
    process.stdin.on('error', reject);
  });
}

async function readNewPassword() {
  if (process.stdin.isTTY) {
    const a = await readHidden(`New admin password (at least ${auth.MIN_LEN} characters): `);
    const b = await readHidden('Repeat it: ');
    return [a, b];
  }
  const lines = await readPipedLines();
  return [lines[0] ?? '', lines[1] ?? ''];
}

async function setPassword(db) {
  const [a, b] = await readNewPassword();
  if (a !== b) { err('The two entries differ; nothing was changed.'); return 1; }
  const weak = auth.validateNewPassword(a);
  if (weak) { err(`${weak} Nothing was changed.`); return 1; }
  await auth.setPassword(db, a);
  // A new password must also end whatever session a lost device or an attacker holds.
  const ended = makeSessionStore(db).endAll();
  audit.record(db, { action: 'cli.set_password', target: 'admin', after: { endedSessions: ended }, ip: AUDIT_IP });
  out(`Admin password set. ${ended} session(s) ended.`);
  return 0;
}

function unlock(db) {
  const n = auth.clearFailures(db);
  audit.record(db, { action: 'cli.unlock', target: 'login_failures', after: { cleared: n }, ip: AUDIT_IP });
  out(`Marked ${n} login failure record(s) cleared (kept in the log); the login is unlocked.`);
  return 0;
}

function allowIp(db, cidr, allowWide) {
  if (typeof cidr !== 'string' || cidr.trim() === '') { err('usage: cli.js allow-ip <address or CIDR> [--force]'); return 2; }
  const settings = makeSettings(db);
  const r = settings.addCidr(cidr.trim(), { allowWide });
  if (!r.ok) {
    err(r.errors.join('\n'));
    if (r.errors.some(e => e.includes('is wider than'))) err('Nothing was changed. Repeat the command with --force only if you mean it.');
    return 1;
  }
  audit.record(db, { action: 'gate.allow_ip', target: cidr.trim().slice(0, 64), before: r.before, after: r.value, ip: AUDIT_IP });
  const wide = r.value.allowCidrs.map(gate.parseCidr).filter(Boolean).filter(gate.widePrefixProblem);
  if (wide.length) err(`Warning: wide entry kept because of --force: ${wide.map(w => `${w.address}/${w.prefix}`).join(', ')}`);
  out(`Allowed. The CIDR list is now: ${r.value.allowCidrs.join(', ')}`);
  return 0;
}

function resetBot(db) {
  const r = makeSettings(db).resetLoginBotCheck();
  audit.record(db, { action: 'cli.reset_bot', target: 'login', before: r.before, after: r.after, ip: AUDIT_IP });
  out(`Login bot check: ${r.before.provider} (${r.before.powBits} bits) -> pow (${r.after.powBits} bits).`);
  return 0;
}

function showGate(db) {
  const settings = makeSettings(db);
  const g = settings.gateLists();
  const now = Date.now();
  const count = since => Number(db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE cleared = 0 AND ts > ?').get(since).n);
  const global = auth.lockoutState(db, '0.0.0.0', { now });
  out(`Admin password     : ${auth.hasPassword(db) ? 'set' : 'NOT SET (use "set password")'}`);
  out(`Allowed CIDRs      : ${g.allowCidrs.length ? g.allowCidrs.join(', ') : '(none)'}`);
  const wide = g.allowCidrs.map(gate.parseCidr).filter(Boolean).filter(gate.widePrefixProblem);
  if (wide.length) out(`                     Wider than /${gate.MIN_PREFIX.ipv4} (IPv4) or /${gate.MIN_PREFIX.ipv6} (IPv6): ${wide.map(w => `${w.address}/${w.prefix}`).join(', ')}`);
  out(`Allowed countries  : ${g.allowCountries.length ? g.allowCountries.join(', ') : '(none)'}`);
  if (!g.allowCidrs.length && !g.allowCountries.length) out('                     Both lists are empty: nobody can reach the admin.');
  out(`Login bot check    : ${settings.botProvider('login')} (PoW difficulty ${settings.powBits()} bits)`);
  out(`Failed logins      : ${count(now - auth.LOCKOUT.ipWindowMs)} in 15 min, ${count(now - auth.LOCKOUT.globalWindowMs)} in 1 h`);
  out(`Global soft lock   : ${global.locked && global.scope === 'global'
    ? `ON for ${Math.ceil(global.retryAfterMs / 60_000)} more min (allow-listed CIDRs have a higher cap; "unlock" clears it)`
    : 'off'}`);
  out(`Active sessions    : ${makeSessionStore(db).count(now)}`);
  return 0;
}

/** The tool-state engine on the deployed site; null (and a message) without a registry. */
function openToolState(db) {
  const toolsDir = toolRegistry.findToolsDir(toolRegistry.defaultToolsDirs());
  const list = toolsDir && toolRegistry.loadFromToolsDirs([toolsDir]);
  if (!list) { err('No deployed js/common.js found (TOOLS_DIR, /var/www/office-tools); nothing was changed.'); return null; }
  const stateDir = (process.env.OT_TOOLSTATE_DIR || '').trim() || DEFAULT_STATE_DIR;
  return { list, stateDir, ts: makeToolState({ db, getRegistry: () => list, webRoot: path.dirname(toolsDir), stateDir }) };
}

function setStateLive(db, id, state) {
  if (!id || state !== 'live') { err('usage: cli.js set-state <tool id> live   (only "live" can be set here; use the admin for the other states)'); return 2; }
  const t = openToolState(db);
  if (!t) return 1;
  const r = withTx(db, () => {
    const out = t.ts.set(id, { state: 'live' }, { by: 'cli', syncFiles: false });
    if (out.ok && out.before) audit.record(db, { action: 'tool.state', target: id, before: out.before, after: out.after, ip: AUDIT_IP });
    return out;
  });
  if (!r.ok) { err(`${r.error}: ${r.detail}`); return 1; }
  const files = t.ts.syncFiles();
  if (!files.ok) { err(`The state was stored but the files were not rebuilt (${files.detail}); run sync-tool-state.`); return 1; }
  const draft = t.list.some(x => x.path === id && x.release === 'draft');
  out(r.before ? `${id}: ${r.before.state} -> live.` : `${id} was already live.`);
  if (draft) out('Note: this tool is a draft in the registry, so it stays hidden until it is released.');
  out(`Purge Cloudflare by hand for /tools/${id}/, / and /sitemap.xml (the CLI cannot).`);
  return 0;
}

const toolStateDir = () => (process.env.OT_TOOLSTATE_DIR || '').trim() || DEFAULT_STATE_DIR;

/** Make the yt-download.off marker match the stored switch; false (and a message) on an I/O error. */
function syncYtMarker(db) {
  const { enabled } = ytSwitch.makeYtDownloadReader(db).get();
  const dir = toolStateDir();
  try {
    const action = ytSwitch.syncMarker(dir, enabled);
    out(`YouTube server downloads: ${enabled ? 'on' : 'off'} (marker ${action}).`);
    return true;
  } catch (e) {
    err(`YouTube server downloads: ${enabled ? 'on' : 'off'} is stored, but the marker in ${dir} could not be ${enabled ? 'removed' : 'written'}: ${e.code || e.message}`);
    return false;
  }
}

function ytDownload(db, arg) {
  const settings = makeSettings(db);
  const reader = ytSwitch.makeYtDownloadReader(db);
  if (arg === 'status') {
    const { enabled } = reader.get();
    let marker;
    try { marker = ytSwitch.markerPresent(toolStateDir()) ? 'present' : 'absent'; } catch (e) { marker = `unreadable (${e.code || e.message})`; }
    const agrees = marker === (enabled ? 'absent' : 'present');
    out(`YouTube server downloads: ${enabled ? 'on' : 'off'}; marker ${marker}${agrees ? '' : ' — does not match, run "yt-download ' + (enabled ? 'on' : 'off') + '" to apply it'}.`);
    return 0;
  }
  if (arg !== 'on' && arg !== 'off') { err('usage: cli.js yt-download <on|off|status>'); return 2; }
  const before = reader.get();
  const after = { enabled: arg === 'on' };
  withTx(db, () => {
    settings.write(ytSwitch.KEY, after);
    audit.record(db, { action: 'settings.yt_download', target: 'yt-download', before, after, ip: AUDIT_IP });
  });
  return syncYtMarker(db) ? 0 : 1;
}

const agoText = ms => (ms < 120_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

function ytEngine(db, arg) {
  if (arg === 'status') {
    const s = ytSettings.readEngineSettings(db);
    const w = ytAdmin.workerView(db, Date.now());
    const q = ytAdmin.queueCounts(db);
    const seen = w.lastSeen ? `last seen ${agoText(Date.now() - w.lastSeen)} ago` : 'never seen';
    const versions = [w.version && `worker ${w.version}`, w.ytdlp && `yt-dlp ${w.ytdlp}`].filter(Boolean).join(', ');
    out(`Download engine          : ${s.engine === 'home' ? 'home (the home download computer)' : 'vps (yt-server on this box)'}`);
    out(`Download codes           : ${s.codesRequired ? 'required' : 'not required'}`);
    out(`Home worker              : ${!w.keySet ? 'no key yet (web admin → YouTube → Rotate worker key)' : `${w.online ? 'online' : 'OFFLINE'}, ${seen}${versions ? ` (${versions})` : ''}`}`);
    out(`Queue                    : ${q.queued} queued, ${q.running + q.uploading} running`);
    return 0;
  }
  if (arg !== 'home' && arg !== 'vps') { err('usage: cli.js yt-engine <home|vps|status>'); return 2; }
  const before = ytSettings.readEngineSettings(db);
  const v = ytSettings.validateEngineSettings({ engine: arg }, before);
  if (!v.ok) { err(v.errors.join(' ')); return 1; }
  withTx(db, () => {
    const after = ytSettings.writeEngineSettings(db, v.value);
    audit.record(db, { action: 'youtube.settings', target: 'yt-engine', before, after, ip: AUDIT_IP });
  });
  out(before.engine === arg ? `Download engine: ${arg} (unchanged).` : `Download engine: ${before.engine} -> ${arg}. Queued jobs go to the new engine.`);
  if (arg === 'home') {
    const w = ytAdmin.workerView(db, Date.now());
    if (!w.keySet) out('Note: no worker key exists yet. Create one in the web admin (YouTube → Rotate worker key) and put it in the worker.');
    else if (!w.online) out('Note: the home worker is offline right now; visitors are told the downloader is offline until it calls in.');
  }
  return 0;
}

function syncToolState(db) {
  // The yt marker needs no registry, so it is synced even when the tool states cannot be.
  const ytOk = syncYtMarker(db);
  const t = openToolState(db);
  if (!t) return 1;
  const { list, stateDir } = t;
  const r = t.ts.syncFiles();
  if (!r.ok) { err(`Tool-state files not written to ${stateDir}: ${r.detail}`); return 1; }
  const drafts = list.filter(t => t.release === 'draft').length;
  out(`Tool states: ${r.markers.count} tool(s) not live (${drafts} draft); markers written ${r.markers.written.length}, removed ${r.markers.removed.length}; sitemap ${r.sitemap.action}.`);
  return ytOk ? 0 : 1;
}

function markDrafts(file) {
  if (!file) { err('usage: cli.js mark-drafts <path to js/common.js>'); return 2; }
  let list;
  try { list = toolRegistry.loadFromFile(file); } catch (e) { err(`Cannot read the registry ${file}: ${e.message}`); return 1; }
  if (!list.length) { err(`${file} lists no tools; no marker written.`); return 1; }
  const stateDir = (process.env.OT_TOOLSTATE_DIR || '').trim() || DEFAULT_STATE_DIR;
  const drafts = list.filter(t => t.release === 'draft' && toolRegistry.ID_RE.test(t.path || ''));
  let written = 0;
  try {
    for (const t of drafts) {
      if (fs.existsSync(path.join(stateDir, t.path))) continue;
      toolFiles.writeAtomic(stateDir, t.path, 'hidden\n');
      written++;
    }
  } catch (e) { err(`Draft markers not written to ${stateDir}: ${e.message}`); return 1; }
  out(`Draft tools: ${drafts.length}; markers written ${written}.`);
  return 0;
}

async function main(argv) {
  const force = argv.includes('--force');
  const [cmd, arg, arg2] = argv.filter(a => a !== '--force');
  const commands = ['set-password', 'has-password', 'has-gate', 'unlock', 'allow-ip', 'show-gate', 'reset-bot', 'sync-tool-state', 'set-state', 'mark-drafts', 'yt-download', 'yt-engine'];
  if (!commands.includes(cmd)) { err(`usage: cli.js <${commands.join('|')}> [arg]`); return 2; }
  if (cmd === 'mark-drafts') return markDrafts(arg);
  const db = openDb();
  try {
    if (cmd === 'set-password') return await setPassword(db);
    if (cmd === 'has-password') return auth.hasPassword(db) ? 0 : 1;
    if (cmd === 'has-gate') { const g = makeSettings(db).gateLists(); return g.allowCidrs.length || g.allowCountries.length ? 0 : 1; }
    if (cmd === 'unlock') return unlock(db);
    if (cmd === 'allow-ip') return allowIp(db, arg, force);
    if (cmd === 'reset-bot') return resetBot(db);
    if (cmd === 'sync-tool-state') return syncToolState(db);
    if (cmd === 'set-state') return setStateLive(db, arg, arg2);
    if (cmd === 'yt-download') return ytDownload(db, arg);
    if (cmd === 'yt-engine') return ytEngine(db, arg);
    return showGate(db);
  } finally {
    db.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    code => { process.exitCode = code; },
    e => { err(`error: ${e?.message || e}`); process.exitCode = 1; },
  );
}

module.exports = { main };
