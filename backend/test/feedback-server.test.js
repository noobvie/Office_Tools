'use strict';

// Against a real server process (loopback only, scratch DB, killed in `finally`):
//   - POST /api/feedback is behind the public bot guard's `feedback` surface (proof of work,
//     honeypot, the signed stamp's minimum fill time, one use) and is otherwise unchanged: the
//     full address is stored, 3 messages per 24 hours per address, duplicates refused;
//   - a share code the operator took down cannot be registered again (short URL, paste, file).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const { solve } = require('../lib/bot-guard/pow');

const SERVER = path.join(__dirname, '..', 'office-tools-server.js');
const TOOLS_DIR = path.join(__dirname, '..', '..', 'tools');

let dir, dbFile, port, child, exited, db;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
  });
}

function send(method, p, { ip = '203.0.113.9', body, raw, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = raw !== undefined ? raw : body === undefined ? null : JSON.stringify(body);
    const h = { 'x-real-ip': ip, ...headers };
    if (data !== null) { h['content-type'] = h['content-type'] || 'application/json'; h['content-length'] = Buffer.byteLength(data); }
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h, agent: false }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(out); } catch { /* not JSON */ } resolve({ status: res.statusCode, json, text: out }); });
    });
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

async function waitListening() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode})`);
    const ok = await new Promise(r => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
    if (ok) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start listening');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** A solved public challenge for `surface` (the minimum fill time is waited out by the caller). */
async function challenge(surface, ip) {
  const ch = (await send('GET', `/api/bot/challenge?surface=${surface}`, { ip })).json;
  return { fields: { bg_stamp: ch.stamp, pow_token: ch.challenge.token, pow_solution: solve(ch.challenge.token, ch.challenge.bits) }, hp: ch.honeypot };
}

/** The a + b question the share routes still use. */
async function captcha() {
  const c = (await send('GET', '/api/captcha')).json;
  return { ans: c.a + c.b, ctoken: c.token };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-feedback-'));
  dbFile = path.join(dir, 'tools.db');
  port = await freePort();
  child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), TOOLS_DB: dbFile, UPLOADS_DIR: path.join(dir, 'uploads'), TOOLS_DIR, REVIEW_SECRET: 'r'.repeat(48), NOTIFY_EMAIL: '', NOTIFY_EMAIL_2: '' },
    stdio: 'ignore',
  });
  exited = new Promise(r => child.once('exit', r));
  await waitListening();
  db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout = 5000');
  db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('pow_bits', '8')").run();   // quick to solve
});

after(async () => {
  try { db?.close(); } catch { /* already closed */ }
  child?.kill();
  await exited;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('feedback needs a solved bot check; the honeypot, a missing check and a replay are refused', async () => {
  const MSG = 'The unit converter rounds 0.1 + 0.2 wrongly on my phone.';
  const count = () => Number(db.prepare('SELECT COUNT(*) n FROM feedback').get().n);

  const none = await send('POST', '/api/feedback', { body: { message: MSG, page: '/tools/x/' } });
  assert.deepEqual([none.status, none.json.error], [400, 'bot_check']);
  assert.equal(count(), 0, 'nothing stored without the check');

  const a = await challenge('feedback', '203.0.113.11');
  const b = await challenge('feedback', '203.0.113.11');
  const c = await challenge('feedback', '203.0.113.11');
  const early = await send('POST', '/api/feedback', { ip: '203.0.113.11', body: { message: MSG, page: '/p', ...a.fields } });
  assert.deepEqual([early.status, early.json.reason], [400, 'too_fast'], 'the minimum fill time comes from the signed stamp');

  await sleep(3200);
  const trap = await send('POST', '/api/feedback', { ip: '203.0.113.11', body: { message: MSG, page: '/p', ...b.fields, [b.hp]: 'http://spam.example' } });
  assert.deepEqual([trap.status, trap.json.error], [400, 'bot_check'], 'a filled honeypot');
  assert.equal(count(), 0);

  const ok = await send('POST', '/api/feedback', { ip: '203.0.113.11', body: { message: MSG, page: '/tools/unit-converter/', ...c.fields, [c.hp]: '' } });
  assert.deepEqual([ok.status, ok.json], [200, { ok: true }]);
  const row = db.prepare('SELECT * FROM feedback').get();
  assert.equal(row.ip, '203.0.113.11', 'the full address is stored');
  assert.equal(row.page, '/tools/unit-converter/');

  const replay = await send('POST', '/api/feedback', { ip: '203.0.113.11', body: { message: `${MSG} again`, page: '/p', ...c.fields } });
  assert.deepEqual([replay.status, replay.json.error], [400, 'bot_check'], 'a spent stamp and solution are never accepted twice');
  assert.equal(count(), 1);
});

test('the rest of the feedback route is unchanged: the 24 h duplicate check, then 3 attempts per address (a duplicate uses one)', async () => {
  const ip = '203.0.113.12';
  const fields = await Promise.all([1, 2, 3, 4].map(() => challenge('feedback', ip)));
  await sleep(3200);
  const post = (message, f) => send('POST', '/api/feedback', { ip, body: { message, page: '/p', ...f.fields, [f.hp]: '' } });

  assert.equal((await post('First message from the abuse reporter.', fields[0])).status, 200);
  const dup = await post('First message from the abuse reporter.', fields[1]);
  assert.deepEqual([dup.status, dup.json.error], [400, 'This message was already submitted recently.']);
  assert.equal((await post('Second message, with different words.', fields[2])).status, 200);
  const limit = await post('Third message goes over the limit.', fields[3]);
  assert.equal(limit.status, 429);
});

test('feedback is a public surface: pow by default, a stored turnstile choice without keys still runs pow, unknown surfaces refused', async () => {
  const before = (await send('GET', '/api/bot/challenge?surface=feedback')).json;
  assert.equal(before.provider, 'pow');
  db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('bot_providers', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
    .run(JSON.stringify({ feedback: 'turnstile' }));
  const after = (await send('GET', '/api/bot/challenge?surface=feedback')).json;
  assert.equal(after.provider, 'pow', 'Turnstile without keys in the environment runs as pow, never as no check');
  assert.equal((await send('GET', '/api/bot/challenge?surface=nope')).status, 400);
});

test('a taken-down code cannot be registered again: short URL, paste and file all answer "Code already taken"', async () => {
  const ins = db.prepare('INSERT INTO share_takedowns (kind, code, ts) VALUES (?, ?, ?)');
  ins.run('short', 'promo2026', Date.now());
  ins.run('paste', 'pastebad1', Date.now());
  ins.run('file', 'filebad01', Date.now());

  const short = await send('POST', '/api/tools/s', { body: { code: 'promo2026', long_url: 'https://example.com/x', ...(await captcha()) } });
  assert.deepEqual([short.status, short.json.error], [409, 'Code already taken']);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM short_urls WHERE code = 'promo2026'").get().n, 0);
  const other = await send('POST', '/api/tools/s', { body: { code: 'promo2027', long_url: 'https://example.com/x', ...(await captcha()) } });
  assert.equal(other.status, 200, 'another code is unaffected');

  const paste = await send('POST', '/api/tools/p', { body: { code: 'pastebad1', content: 'hello world', ...(await captcha()) } });
  assert.deepEqual([paste.status, paste.json.error], [409, 'Code already taken']);
  const pasteOk = await send('POST', '/api/tools/p', { body: { code: 'pastegood', content: 'hello world', ...(await captcha()) } });
  assert.equal(pasteOk.status, 200);
  // a code is taken down per kind: the paste code is still free as a short URL
  const cross = await send('POST', '/api/tools/s', { body: { code: 'pastebad1', long_url: 'https://example.com/y', ...(await captcha()) } });
  assert.equal(cross.status, 200);

  const upload = async code => {
    const c = await captcha();
    const bnd = '----otfeedbacktest';
    const part = (name, value) => `--${bnd}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const raw = part('code', code) + part('ans', c.ans) + part('ctoken', c.ctoken) + part('expires', '')
      + `--${bnd}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--${bnd}--\r\n`;
    return send('POST', '/api/tools/f', { raw, headers: { 'content-type': `multipart/form-data; boundary=${bnd}` } });
  };
  const file = await upload('filebad01');
  assert.deepEqual([file.status, file.json.error], [409, 'Code already taken']);
  const uploads = path.join(dir, 'uploads');
  const left = (fs.existsSync(uploads) ? fs.readdirSync(uploads) : []).filter(n => n !== 'chat');
  assert.deepEqual(left, [], 'the refused upload is not left on disk');
  assert.equal((await upload('filegood1')).status, 200);
});
