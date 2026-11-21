'use strict';

// Break-glass admin commands, run as the service user by deploy.sh option 6 over SSH:
//
//   node admin/cli.js set-password     new password twice on stdin; ends every session
//   node admin/cli.js has-password     exit 0 when a password is set, 1 when not
//   node admin/cli.js unlock           clear every login failure (per-address and global locks)
//   node admin/cli.js allow-ip <cidr> [--force]
//                                      add an address or CIDR to the gate's allow list; a
//                                      prefix wider than IPv4 /16 or IPv6 /32 needs --force
//   node admin/cli.js show-gate        allow lists, lock state, sessions
//
// Passwords are read from stdin only, never from argv (argv is visible in `ps` and in
// shell history). On a terminal the input is not echoed; from a pipe the first two lines
// are taken. Exit codes: 0 done, 1 refused or failed, 2 usage.
//
// The database is TOOLS_DB (default /opt/office-tools/data/tools.db). Run it as the user
// that owns the database: a root-created -wal/-shm file would lock the services out.

const { DatabaseSync } = require('node:sqlite');
const schema = require('../db/schema');
const auth = require('./lib/auth');
const gate = require('./lib/gate');
const audit = require('./lib/audit');
const { makeSettings } = require('./lib/settings');
const { makeSessionStore } = require('./lib/session');

const AUDIT_IP = 'cli';
const out = s => process.stdout.write(`${s}\n`);
const err = s => process.stderr.write(`${s}\n`);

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
  out(`Cleared ${n} login failure record(s); the login is unlocked.`);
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

function showGate(db) {
  const settings = makeSettings(db);
  const g = settings.gateLists();
  const now = Date.now();
  const count = since => Number(db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ts > ?').get(since).n);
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

async function main(argv) {
  const force = argv.includes('--force');
  const [cmd, arg] = argv.filter(a => a !== '--force');
  const commands = ['set-password', 'has-password', 'unlock', 'allow-ip', 'show-gate'];
  if (!commands.includes(cmd)) { err(`usage: cli.js <${commands.join('|')}> [arg]`); return 2; }
  const db = openDb();
  try {
    if (cmd === 'set-password') return await setPassword(db);
    if (cmd === 'has-password') return auth.hasPassword(db) ? 0 : 1;
    if (cmd === 'unlock') return unlock(db);
    if (cmd === 'allow-ip') return allowIp(db, arg, force);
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
