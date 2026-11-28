'use strict';

// admin/server.js against a real listener on an ephemeral 127.0.0.1 port, driven with
// http.request (no supertest). The test client is a loopback peer, so it plays nginx:
// X-Real-IP and X-OT-Country are the visitor's address and Cloudflare country.
// The __Host- cookie needs HTTPS in a browser; here the Set-Cookie header is read directly.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const auth = require('../admin/lib/auth');
const { createAdminApp, prune } = require('../admin/server');
const { solve, makePow } = require('../lib/bot-guard/pow');
const { makeBotGuard } = require('../lib/bot-guard');
const { requestContext } = require('../admin/lib/middleware');

const MIN = 60_000;
const PW = 'correct horse battery staple';
const SECRET = 'x'.repeat(48);
const OK_IP = '203.0.113.7';         // inside the allow-listed CIDR
const OTHER_IP = '198.51.100.9';     // outside it
const ADMIN_GET = { 'x-ot-admin': '1' };   // what the admin UI adds to its own GETs

async function setup({ staticDir = null, botGuard } = {}) {
  const db = new DatabaseSync(':memory:');
  schema.init(db);
  const clock = { t: 1_800_000_000_000 };
  const now = () => clock.t;
  const built = createAdminApp({ db, sessionSecret: SECRET, now, staticDir, botGuard: botGuard?.(now) });
  built.settings.setGateLists({ allowCidrs: ['203.0.113.0/24'], allowCountries: ['VN'] });
  built.settings.setPowBits(8);
  await auth.setPassword(db, PW, { params: { N: 1024 } });
  const server = await new Promise(r => { const s = built.app.listen(0, '127.0.0.1', () => r(s)); });
  return { db, clock, server, port: server.address().port, ...built };
}

function req(ctx, method, urlPath, { body, headers = {}, ip = OK_IP, cookie, raw } = {}) {
  return new Promise((resolve, reject) => {
    const data = raw !== undefined ? raw : body === undefined ? null : JSON.stringify(body);
    const h = { 'x-real-ip': ip, ...headers };
    if (data !== null && !('content-type' in h)) h['content-type'] = 'application/json';
    if (data !== null) h['content-length'] = Buffer.byteLength(data);
    if (method !== 'GET' && method !== 'HEAD' && !('x-ot-admin' in h)) h['x-ot-admin'] = '1';
    if (cookie) h.cookie = `__Host-ot_admin=${cookie}`;
    for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
    const r = http.request({ host: '127.0.0.1', port: ctx.port, path: urlPath, method, headers: h }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(out); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text: out, json });
      });
    });
    r.on('error', reject);
    r.end(data === null ? undefined : data);
  });
}

const cookieOf = r => {
  const sc = [].concat(r.headers['set-cookie'] || []).find(c => c.startsWith('__Host-ot_admin='));
  return sc ? sc.split(';')[0].split('=')[1] : null;
};

/** A solved login challenge (clock moved past the 3 s minimum fill time). */
async function botFields(ctx, ip = OK_IP, headers = {}) {
  const ch = (await req(ctx, 'GET', '/auth/challenge', { ip, headers })).json;
  ctx.clock.t += 4000;
  return { bg_stamp: ch.stamp, pow_token: ch.challenge.token, pow_solution: solve(ch.challenge.token, ch.challenge.bits) };
}

async function login(ctx, password = PW, ip = OK_IP, extra = {}) {
  return req(ctx, 'POST', '/auth/login', { ip, body: { password, ...(await botFields(ctx, ip)), ...extra } });
}

describe('admin server', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(() => new Promise(r => ctx.server.close(r)));

  test('a visitor the gate denies gets the same plain 404 on every route', async () => {
    const unknown = await req(ctx, 'GET', '/no-such-route');
    assert.equal(unknown.status, 404);
    for (const [m, p] of [['GET', '/auth/challenge'], ['GET', '/auth/me'], ['POST', '/auth/login'],
      ['POST', '/auth/logout'], ['POST', '/auth/password'], ['GET', '/no-such-route']]) {
      const r = await req(ctx, m, p, { ip: OTHER_IP, body: m === 'POST' ? { password: PW } : undefined });
      assert.equal(r.status, 404, `${m} ${p}`);
      assert.equal(r.text, unknown.text, `${m} ${p} looks like an unknown path`);
      assert.equal(r.headers['cache-control'], 'no-store');
    }
    // A forged country does not help without the header nginx sets; the right one does.
    assert.equal((await req(ctx, 'GET', '/auth/challenge', { ip: OTHER_IP, headers: { 'x-ot-country': 'US' } })).status, 404);
    assert.equal((await req(ctx, 'GET', '/auth/challenge', { ip: OTHER_IP, headers: { 'x-ot-country': 'vn' } })).status, 200);
    assert.equal((await req(ctx, 'GET', '/auth/challenge', { ip: OTHER_IP, headers: { 'x-ot-country': 'XX' } })).status, 404);
  });

  test('X-OT-Country and X-Real-IP are believed only from a loopback peer', () => {
    const fake = (peer) => ({ socket: { remoteAddress: peer }, headers: { 'x-real-ip': OK_IP, 'x-ot-country': 'VN' } });
    const run = r => { requestContext(r, { setHeader() {} }, () => {}); return r.ot; };
    assert.deepEqual([run(fake('127.0.0.1')).ip, run(fake('127.0.0.1')).country], [OK_IP, 'VN']);
    assert.deepEqual([run(fake('192.0.2.1')).ip, run(fake('192.0.2.1')).country], ['192.0.2.1', '']);
  });

  test('routing is case- and slash-strict (no second spelling of a route)', async () => {
    assert.equal((await req(ctx, 'GET', '/AUTH/challenge')).status, 404);
    assert.equal((await req(ctx, 'GET', '/auth/challenge/')).status, 404);
  });

  test('state-changing requests need X-OT-Admin, a same-origin source and a JSON body', async () => {
    const body = { password: PW };
    assert.equal((await req(ctx, 'POST', '/auth/login', { body, headers: { 'x-ot-admin': null } })).json.error, 'csrf');
    assert.equal((await req(ctx, 'POST', '/auth/login', { body, headers: { 'x-ot-admin': '0' } })).status, 403);
    assert.equal((await req(ctx, 'POST', '/auth/login', { body, headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await req(ctx, 'POST', '/auth/login', { body, headers: { origin: 'null' } })).status, 403);
    assert.equal((await req(ctx, 'POST', '/auth/login', { body, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await req(ctx, 'POST', '/auth/logout', { headers: { 'x-ot-admin': null } })).status, 403);
    const form = await req(ctx, 'POST', '/auth/login', { raw: 'password=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(form.status, 415);
    assert.equal((await req(ctx, 'POST', '/auth/login', { raw: '{bad json' })).status, 400);
    assert.equal((await req(ctx, 'POST', '/auth/login', { raw: JSON.stringify({ password: 'a'.repeat(20000) }) })).status, 413);
    // Same-origin with a matching Host passes the CSRF layer (and fails later, at the bot check).
    const same = await req(ctx, 'POST', '/auth/login', { body, headers: { origin: `http://127.0.0.1:${ctx.port}`, 'sec-fetch-site': 'same-origin' } });
    assert.equal(same.json.error, 'bot_check');
  });

  test('login needs a solved, slow-enough challenge before the password is looked at', async () => {
    assert.equal((await req(ctx, 'POST', '/auth/login', { body: { password: PW } })).json.reason, 'stamp_missing');
    const ch = (await req(ctx, 'GET', '/auth/challenge')).json;
    assert.equal(ch.provider, 'pow');
    const fast = await req(ctx, 'POST', '/auth/login', {
      body: { password: PW, bg_stamp: ch.stamp, pow_token: ch.challenge.token, pow_solution: solve(ch.challenge.token, 8) },
    });
    assert.deepEqual([fast.status, fast.json.reason], [400, 'too_fast']);
    const honey = await login(ctx, PW, OK_IP, { website: 'http://spam' });
    assert.deepEqual([honey.status, honey.json.reason], [400, 'honeypot']);
    assert.equal(Number(ctx.db.prepare('SELECT COUNT(*) n FROM login_failures').get().n), 0, 'no lockout slot spent');
  });

  test('login sets a hardened cookie, audits, and /auth/me works with it', async () => {
    const r = await login(ctx);
    assert.equal(r.status, 200);
    const sc = [].concat(r.headers['set-cookie'])[0];
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) assert.ok(sc.includes(flag), flag);
    assert.ok(!/Domain=/i.test(sc));
    const id = cookieOf(r);
    const me = await req(ctx, 'GET', '/auth/me', { cookie: id });
    assert.equal(me.status, 200);
    assert.equal(me.json.via, 'cidr');
    const row = ctx.db.prepare("SELECT * FROM admin_audit WHERE action = 'auth.login' ORDER BY id DESC").get();
    assert.equal(row.ip, OK_IP);
    // Only a keyed hash of the id is stored.
    assert.ok(!JSON.stringify(ctx.db.prepare('SELECT * FROM admin_session').all()).includes(id));
    assert.equal((await req(ctx, 'GET', '/auth/me')).status, 401);
  });

  test('logout deletes the session row and clears the cookie', async () => {
    const id = cookieOf(await login(ctx));
    const n0 = Number(ctx.db.prepare('SELECT COUNT(*) n FROM admin_session').get().n);
    const out = await req(ctx, 'POST', '/auth/logout', { cookie: id });
    assert.equal(out.status, 204);
    assert.match([].concat(out.headers['set-cookie'])[0], /^__Host-ot_admin=; Max-Age=0/);
    assert.equal(Number(ctx.db.prepare('SELECT COUNT(*) n FROM admin_session').get().n), n0 - 1);
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id })).status, 401);
    assert.ok(ctx.db.prepare("SELECT 1 FROM admin_audit WHERE action = 'auth.logout'").get());
  });
});

describe('admin login lockout', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(() => new Promise(r => ctx.server.close(r)));

  test('5 wrong passwords lock the address for 15 min, even against the right one', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await login(ctx, 'wrong password number ' + i);
      assert.deepEqual([r.status, r.json.error], [401, 'invalid']);
    }
    const locked = await login(ctx, PW);
    assert.deepEqual([locked.status, locked.json.error, locked.json.scope], [429, 'locked', 'ip']);
    assert.ok(Number(locked.headers['retry-after']) > 0);
    ctx.clock.t += 15 * MIN;
    assert.equal((await login(ctx, PW)).status, 200);
  });

  test('a wrong password and "no password set" answer the same', async () => {
    ctx.db.prepare('DELETE FROM admin_user').run();
    ctx.db.prepare('DELETE FROM login_failures').run();
    const r = await login(ctx, PW);
    assert.deepEqual([r.status, r.json], [401, { error: 'invalid' }]);
    await auth.setPassword(ctx.db, PW, { params: { N: 1024 } });
  });
});

describe('login flood from a locked source', () => {
  // A guard whose replay memories hold 100 nonces, so a flood that spent nonces would fill them.
  const smallGuard = now => makeBotGuard({
    providers: { pow: makePow({ bits: 8, now, maxUsed: 100 }) }, surfaceNames: ['login'], maxUsed: 100, now,
  });
  let ctx;
  before(async () => { ctx = await setup({ botGuard: smallGuard }); });
  after(() => new Promise(r => ctx.server.close(r)));

  test('a locked-out source spends no bot-check nonce, so the allow-listed operator still logs in', async () => {
    const T = ctx.clock.t;
    const ins = ctx.db.prepare('INSERT INTO login_failures (ip, rate_key, ts) VALUES (?, ?, ?)');
    for (let i = 0; i < 50; i++) ins.run(`192.0.2.${i + 1}`, `192.0.2.${i + 1}`, T);   // the global soft lock is on

    // An attacker in an allowed country keeps posting solved challenges.
    for (let i = 0; i < 150; i++) {
      const r = await req(ctx, 'POST', '/auth/login', {
        ip: OTHER_IP, headers: { 'x-ot-country': 'VN' },
        body: { password: 'guess number ' + i, ...(await botFields(ctx, OTHER_IP, { 'x-ot-country': 'VN' })) },
      });
      assert.deepEqual([r.status, r.json.error, r.json.scope], [429, 'locked', 'global']);
    }
    assert.equal(ctx.botGuard.replay.size, 0, 'stamp nonces untouched');
    assert.equal(ctx.botGuard.providers.pow.replay.size, 0, 'pow nonces untouched');

    const r = await login(ctx, PW, OK_IP);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  });
});

describe('a wide allow-listed range does not give unlimited guesses', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(() => new Promise(r => ctx.server.close(r)));

  test('guesses from many /64s inside a trusted /32 stop at the trusted cap; a legitimate login before it works', async () => {
    // A range saved before the minimum prefix existed (or forced from the CLI).
    ctx.settings.write('gate', { allowCidrs: ['2001:db8::/32'], allowCountries: [] });
    const guess = async i => login(ctx, 'wrong guess ' + i, `2001:db8:${(i % 40).toString(16)}::1`);
    const results = [];
    for (let i = 0; i < 120; i++) results.push(await guess(i));
    const wrong = results.filter(r => r.status === 401).length;
    const locked = results.filter(r => r.status === 429);
    assert.equal(wrong, 100, 'exactly the trusted cap of wrong guesses is answered');
    assert.equal(locked.length, 20);
    assert.ok(locked.every(r => r.json.scope === 'global'));
    // Locked for everybody trusted, correct password included, until the hour passes.
    assert.equal((await login(ctx, PW, '2001:db8:ffff::1')).status, 429);
    ctx.clock.t += 61 * MIN;
    assert.equal((await login(ctx, PW, '2001:db8:ffff::1')).status, 200);
  });
});

describe('admin session idle and absolute expiry (injected clock)', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(() => new Promise(r => ctx.server.close(r)));

  test('polling does not keep a session alive; user actions do', async () => {
    const id = cookieOf(await login(ctx));
    ctx.clock.t += 29 * MIN;
    const poll = await req(ctx, 'GET', '/auth/me', { cookie: id, headers: { 'x-ot-poll': '1' } });
    assert.equal(poll.status, 200);
    ctx.clock.t += 2 * MIN;     // 31 min after the last user action
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id, headers: { 'x-ot-poll': '1' } })).status, 401);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM admin_session').get().n, 0, 'expired row deleted');

    const id2 = cookieOf(await login(ctx));
    for (let i = 0; i < 3; i++) {
      ctx.clock.t += 29 * MIN;
      assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id2, headers: ADMIN_GET })).status, 200,
        'a GET from the admin UI (X-OT-Admin: 1) is a user action');
    }
  });

  test('a plain GET (an <img> or link on a same-site page) never extends the idle window', async () => {
    const id = cookieOf(await login(ctx));
    ctx.clock.t += 20 * MIN;
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id })).status, 200);
    ctx.clock.t += 11 * MIN;     // 31 min after the login, the plain GET in between did not count
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id })).status, 401);

    const id2 = cookieOf(await login(ctx));
    ctx.clock.t += 20 * MIN;
    const both = { 'x-ot-admin': '1', 'x-ot-poll': '1' };
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id2, headers: both })).status, 200);
    ctx.clock.t += 11 * MIN;     // a poll from the UI does not count either
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id2 })).status, 401);

    const id3 = cookieOf(await login(ctx));
    ctx.clock.t += 20 * MIN;
    assert.equal((await req(ctx, 'POST', '/auth/logout-nope', { cookie: id3, body: {} })).status, 404);
    ctx.clock.t += 11 * MIN;     // a state-changing request (X-OT-Admin: 1) does
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id3 })).status, 200);
  });

  test('the absolute 12 h cap ends a session whatever the activity', async () => {
    const id = cookieOf(await login(ctx));
    for (let i = 0; i < 24; i++) {     // 11 h 36 min of steady activity
      ctx.clock.t += 29 * MIN;
      assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id, headers: ADMIN_GET })).status, 200);
    }
    ctx.clock.t += 29 * MIN;
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: id, headers: ADMIN_GET })).status, 401);
  });

  test('the gate check never counts as activity', async () => {
    const id = cookieOf(await login(ctx));
    const gateReq = () => req(ctx, 'GET', '/gate', { cookie: id, headers: { 'x-ot-original-uri': '/admin/' } });
    ctx.clock.t += 20 * MIN;
    assert.equal((await gateReq()).status, 204);
    ctx.clock.t += 11 * MIN;
    assert.equal((await gateReq()).status, 401);
  });

  test('prune() removes expired sessions', async () => {
    cookieOf(await login(ctx));
    ctx.clock.t += 31 * MIN;
    assert.ok(prune(ctx.db, ctx.sessions, ctx.clock.t).sessions >= 1);
  });
});

describe('admin password change', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(() => new Promise(r => ctx.server.close(r)));

  test('rotates this session, ends every other one, and only the new password works', async () => {
    const a = cookieOf(await login(ctx));
    const b = cookieOf(await login(ctx));
    const NEXT = 'an entirely different passphrase';

    assert.equal((await req(ctx, 'POST', '/auth/password', { cookie: a, body: { current: PW, next: 'short' } })).json.error, 'weak');
    assert.equal((await req(ctx, 'POST', '/auth/password', { cookie: a, body: { current: PW, next: PW } })).json.error, 'same');
    const wrong = await req(ctx, 'POST', '/auth/password', { cookie: a, body: { current: 'not the current one', next: NEXT } });
    assert.deepEqual([wrong.status, wrong.json.error], [403, 'invalid_current']);
    assert.equal(Number(ctx.db.prepare('SELECT COUNT(*) n FROM login_failures WHERE cleared = 0').get().n), 1, 'a wrong current password costs a lockout slot');
    assert.equal((await req(ctx, 'POST', '/auth/password', { body: { current: PW, next: NEXT } })).status, 401);

    const r = await req(ctx, 'POST', '/auth/password', { cookie: a, body: { current: PW, next: NEXT } });
    assert.equal(r.status, 200);
    assert.equal(r.json.endedSessions, 1);
    const a2 = cookieOf(r);
    assert.ok(a2 && a2 !== a);
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: a })).status, 401, 'old id of this session');
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: b })).status, 401, 'the other session');
    assert.equal((await req(ctx, 'GET', '/auth/me', { cookie: a2 })).status, 200);
    assert.equal((await login(ctx, PW)).status, 401);
    assert.equal((await login(ctx, NEXT)).status, 200);
    const row = ctx.db.prepare("SELECT * FROM admin_audit WHERE action = 'auth.password'").get();
    assert.ok(row && !String(row.after_json).includes(NEXT));
  });
});

describe('admin static files and the nginx gate', () => {
  let ctx, dir;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-admin-ui-'));
    fs.writeFileSync(path.join(dir, 'login.html'), 'LOGIN');
    fs.writeFileSync(path.join(dir, 'index.html'), 'INDEX');
    fs.writeFileSync(path.join(dir, '.hidden'), 'SECRET');
    ctx = await setup({ staticDir: dir });
  });
  after(async () => {
    await new Promise(r => ctx.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('GET /gate: 403 denied, 401 needs login, 204 allowed; 404 without the nginx header', async () => {
    const g = (uri, o = {}) => req(ctx, 'GET', '/gate', { ...o, headers: { 'x-ot-original-uri': uri } });
    assert.equal((await req(ctx, 'GET', '/gate')).status, 404);
    assert.equal((await g('/admin/login.html', { ip: OTHER_IP })).status, 403);
    assert.equal((await g('/admin/login.html')).status, 204);
    assert.equal((await g('/admin/login.html?x=1')).status, 204);
    for (const u of ['/admin/', '/admin/index.html', '/admin//login.html', '/admin/login%2ehtml', '/admin/x/../login.html']) {
      assert.equal((await g(u)).status, 401, u);
    }
    const id = cookieOf(await login(ctx));
    assert.equal((await g('/admin/', { cookie: id })).status, 204);
    assert.equal((await g('/admin/', { cookie: id, ip: OTHER_IP })).status, 403, 'a session does not bypass the network gate');
  });

  test('fallback static serving applies the same rules', async () => {
    assert.equal((await req(ctx, 'GET', '/admin/login.html', { ip: OTHER_IP })).status, 404);
    const lp = await req(ctx, 'GET', '/admin/login.html');
    assert.deepEqual([lp.status, lp.text], [200, 'LOGIN']);
    const idx = await req(ctx, 'GET', '/admin/index.html');
    assert.deepEqual([idx.status, idx.headers.location], [302, '/admin/login.html']);
    const id = cookieOf(await login(ctx));
    const ok = await req(ctx, 'GET', '/admin/', { cookie: id });
    assert.deepEqual([ok.status, ok.text, ok.headers['cache-control']], [200, 'INDEX', 'no-store']);
    // /admin without the slash: 404 when denied, the login when allowed, /admin/ with a session
    assert.equal((await req(ctx, 'GET', '/admin', { ip: OTHER_IP })).status, 404);
    const bare = await req(ctx, 'GET', '/admin');
    assert.deepEqual([bare.status, bare.headers.location], [302, '/admin/login.html']);
    const slash = await req(ctx, 'GET', '/admin', { cookie: id });
    assert.deepEqual([slash.status, slash.headers.location], [301, '/admin/']);
    assert.equal((await req(ctx, 'GET', '/admin/.hidden', { cookie: id })).status, 404);
    assert.equal((await req(ctx, 'GET', '/admin/%2e%2e/server.js', { cookie: id })).status, 404);
    assert.equal((await req(ctx, 'GET', '/admin/nope.html', { cookie: id })).status, 404);
    assert.equal((await req(ctx, 'POST', '/admin/login.html', { body: {} })).status, 404);
  });
});

describe('admin server process', () => {
  const { spawn } = require('child_process');
  const net = require('net');
  const SERVER = path.join(__dirname, '..', 'admin', 'server.js');
  const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });

  test('refuses to start without a 32-byte ADMIN_SESSION_SECRET', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-admin-proc-'));
    try {
      const child = spawn(process.execPath, [SERVER], {
        env: { ...process.env, ADMIN_SESSION_SECRET: 'too-short', TOOLS_DB: path.join(dir, 't.db'), ADMIN_PORT: String(await freePort()) },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let errText = '';
      child.stderr.on('data', c => { errText += c; });
      const code = await new Promise(r => child.once('exit', r));
      assert.equal(code, 1);
      assert.match(errText, /ADMIN_SESSION_SECRET/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('starts on 127.0.0.1:ADMIN_PORT and denies everyone while the lists are empty', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-admin-proc-'));
    const port = await freePort();
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, ADMIN_SESSION_SECRET: SECRET, TOOLS_DB: path.join(dir, 't.db'), ADMIN_PORT: String(port) },
      stdio: 'ignore',
    });
    const exited = new Promise(r => child.once('exit', r));
    try {
      const deadline = Date.now() + 15000;
      let r = null;
      while (Date.now() < deadline && !r) {
        try { r = await req({ port }, 'GET', '/auth/challenge', { ip: '127.0.0.1' }); } catch { await new Promise(x => setTimeout(x, 100)); }
      }
      assert.ok(r, 'server answered');
      assert.equal(r.status, 404);
    } finally {
      child.kill();
      await exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
