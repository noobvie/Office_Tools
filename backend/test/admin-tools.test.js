'use strict';

// The admin tool-state and audit routes against a real listener on an ephemeral 127.0.0.1
// port, driven with http.request. The test client plays nginx (X-Real-IP), so the gate
// admits it through the CIDR list; the __Host- cookie is read from Set-Cookie, never from
// a browser jar. The site root is a scratch directory with a three-tool registry.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const auth = require('../admin/lib/auth');
const auditLib = require('../admin/lib/audit');
const { createAdminApp } = require('../admin/server');
const { makeRegistrySource } = require('../admin/lib/registry-source');
const { absolutizeLinks } = require('../admin/routes/tools');
const { solve } = require('../lib/bot-guard/pow');

const H = 3_600_000;
const T0 = 1_800_000_000_000;
const PW = 'correct horse battery staple';
const SECRET = 'x'.repeat(48);
const OK_IP = '203.0.113.7';

const COMMON_JS = `const OT_TOOLS = [
  { name: 'Alpha', path: 'alpha', cat: '🌐 Net', icon: 'A', desc: 'first' },
  { name: 'Beta', path: 'beta', cat: '🌐 Net', icon: 'B', desc: 'second', isNew: true },
  { name: 'Draft Tool', path: 'drafty', cat: '🎮 Fun', icon: 'D', desc: 'unreleased', release: 'draft' },
];
`;
const HUB = '<section class="category-section" data-category="Network &amp; Security" id="network-security"></section>'
  + '<section class="category-section" data-category="Relax" id="relax"></section>';
const SITEMAP = `<?xml version="1.0"?><urlset>
  <url><loc>https://tools.example/</loc></url>
  <url><loc>https://tools.example/tools/alpha/</loc></url>
  <url><loc>https://tools.example/tools/beta/</loc></url>
</urlset>
`;
const PAGE = '<!DOCTYPE html><html><head><link rel="stylesheet" href="../../css/style.css"><script src="../../js/common.js"></script>'
  + '<script>window.stolen = 1</script></head><body><a href="../../index.html">home</a><a href="https://x.example/">ext</a></body></html>';

function makeSite() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-admin-tools-'));
  const web = path.join(root, 'www');
  const state = path.join(root, 'toolstate');
  fs.mkdirSync(path.join(web, 'js'), { recursive: true });
  fs.mkdirSync(path.join(web, 'tools', 'alpha'), { recursive: true });
  fs.mkdirSync(path.join(web, 'tools', 'drafty'), { recursive: true });
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(web, 'js', 'common.js'), COMMON_JS);
  fs.writeFileSync(path.join(web, 'index.html'), HUB);
  fs.writeFileSync(path.join(web, 'sitemap.xml'), SITEMAP);
  fs.writeFileSync(path.join(web, 'tools', 'alpha', 'index.html'), PAGE);
  fs.writeFileSync(path.join(web, 'tools', 'drafty', 'index.html'), PAGE);
  return { root, web, state, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function setup() {
  const site = makeSite();
  const db = new DatabaseSync(':memory:');
  schema.init(db);
  db.exec("CREATE TABLE tool_views (tool_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, updated TEXT)");
  db.prepare('INSERT INTO tool_views (tool_id, count) VALUES (?, ?)').run('alpha', 42);
  const clock = { t: T0 };
  const now = () => clock.t;
  const purged = [];
  const behavior = {
    purge: async toolId => ({ ok: true, skipped: false, files: [`https://tools.example/tools/${toolId}/`], status: 200, message: 'Cloudflare cache purged.' }),
    health: { ok: true, code: 'ok', message: '', checkedAt: T0 },
  };
  const purge = async toolId => { purged.push(toolId); return behavior.purge(toolId); };
  const health = { check: async () => behavior.health };
  const tools = { webRoot: site.web, stateDir: site.state, getRegistry: makeRegistrySource({ webRoot: site.web, now }).getRegistry, purge, purgeConfigured: true, health };
  const built = createAdminApp({ db, sessionSecret: SECRET, now, tools });
  built.settings.setGateLists({ allowCidrs: ['203.0.113.0/24'], allowCountries: [] });
  built.settings.setPowBits(8);
  await auth.setPassword(db, PW, { params: { N: 1024 } });
  const server = await new Promise(r => { const s = built.app.listen(0, '127.0.0.1', () => r(s)); });
  const ctx = { db, clock, server, port: server.address().port, site, purged, behavior, ...built };
  ctx.cookie = await login(ctx);
  return ctx;
}

function req(ctx, method, urlPath, { body, headers = {}, cookie = ctx.cookie } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = { 'x-real-ip': OK_IP, ...headers };
    if (data !== null) { h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(data); }
    if (!('x-ot-admin' in h)) h['x-ot-admin'] = '1';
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

async function login(ctx) {
  const ch = (await req(ctx, 'GET', '/auth/challenge', { cookie: null })).json;
  ctx.clock.t += 4000;
  const r = await req(ctx, 'POST', '/auth/login', {
    cookie: null,
    body: { password: PW, bg_stamp: ch.stamp, pow_token: ch.challenge.token, pow_solution: solve(ch.challenge.token, ch.challenge.bits) },
  });
  assert.equal(r.status, 200);
  return [].concat(r.headers['set-cookie']).find(c => c.startsWith('__Host-ot_admin=')).split(';')[0].split('=')[1];
}

const put = (ctx, id, body, o = {}) => req(ctx, 'PUT', `/tools/${id}/state`, { body, ...o });
const listTools = async ctx => Object.fromEntries((await req(ctx, 'GET', '/tools')).json.tools.map(t => [t.id, t]));
const auditRows = (ctx, action) => ctx.db.prepare('SELECT * FROM admin_audit WHERE action = ? ORDER BY id').all(action);

describe('admin tool-state routes', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(async () => { await new Promise(r => ctx.server.close(r)); ctx.site.done(); });

  test('every route needs a session', async () => {
    for (const [m, p, body] of [['GET', '/tools'], ['PUT', '/tools/alpha/state', { state: 'paused' }], ['POST', '/tools/alpha/purge', {}], ['GET', '/tools/alpha/preview'], ['GET', '/audit']]) {
      const r = await req(ctx, m, p, { body, cookie: null });
      assert.deepEqual([r.status, r.json && r.json.error], [401, 'session'], `${m} ${p}`);
    }
  });

  test('the list holds the registry with state, views, hub anchors and the limits', async () => {
    const r = await req(ctx, 'GET', '/tools');
    assert.equal(r.status, 200);
    const t = Object.fromEntries(r.json.tools.map(x => [x.id, x]));
    assert.deepEqual(Object.keys(t).sort(), ['alpha', 'beta', 'drafty']);
    assert.deepEqual([t.alpha.name, t.alpha.views, t.alpha.state, t.alpha.draft], ['Alpha', 42, 'live', false]);
    assert.equal(t.beta.isNew, true);
    assert.deepEqual([t.drafty.draft, t.drafty.state], [true, 'hidden']);   // a draft is served as hidden
    assert.deepEqual(r.json.anchors, ['#network-security', '#relax']);
    assert.deepEqual([r.json.limits.maintenanceMaxMs, r.json.limits.messageMax, r.json.purgeConfigured], [48 * H, 500, true]);
    assert.equal(r.json.now, ctx.clock.t);
    assert.equal(r.headers['cache-control'], 'no-store');
  });

  test('a change is stored, audited in the same transaction, synced to files and purged', async () => {
    const r = await put(ctx, 'alpha', { state: 'paused', message: 'Back <b>soon</b>' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.deepEqual([r.json.before, r.json.after.state, r.json.after.message], [null, 'paused', 'Back <b>soon</b>']);
    assert.equal(r.json.files.ok, true);
    assert.deepEqual(r.json.purge, { ok: true, skipped: false, files: ['https://tools.example/tools/alpha/'], status: 200, message: 'Cloudflare cache purged.' });
    assert.deepEqual(ctx.purged, ['alpha']);
    assert.equal(fs.readFileSync(path.join(ctx.site.state, 'alpha'), 'utf8').trim(), 'paused');
    const a = auditRows(ctx, 'tool.state').at(-1);
    assert.deepEqual([a.target, a.ip, JSON.parse(a.after_json).state, a.before_json], ['alpha', OK_IP, 'paused', null]);
    assert.equal((await listTools(ctx)).alpha.state, 'paused');

    const back = await put(ctx, 'alpha', { state: 'live' });
    assert.equal(back.json.after, null);
    assert.equal(back.json.before.state, 'paused');
    assert.equal(fs.existsSync(path.join(ctx.site.state, 'alpha')), false);
  });

  test('hidden and retired tools leave the sitemap the nginx hook serves', async () => {
    assert.equal((await put(ctx, 'beta', { state: 'hidden' })).status, 200);
    const sm = fs.readFileSync(path.join(ctx.site.state, 'sitemap.xml'), 'utf8');
    assert.ok(!sm.includes('/tools/beta/') && sm.includes('/tools/alpha/'));
    assert.equal((await put(ctx, 'beta', { state: 'live' })).status, 200);
    assert.ok(fs.readFileSync(path.join(ctx.site.state, 'sitemap.xml'), 'utf8').includes('/tools/beta/'));
  });

  test('maintenance needs an end within 48 h; an overrun shows as expired', async () => {
    const bad = await put(ctx, 'alpha', { state: 'maintenance' });
    assert.deepEqual([bad.status, bad.json.error], [400, 'bad_until']);
    assert.match(bad.json.detail, /end time/);
    const far = await put(ctx, 'alpha', { state: 'maintenance', until: ctx.clock.t + 49 * H });
    assert.deepEqual([far.status, far.json.error], [400, 'until_too_far']);
    const str = await put(ctx, 'alpha', { state: 'maintenance', until: String(ctx.clock.t + H) });
    assert.equal(str.json.error, 'bad_until');

    const until = ctx.clock.t + 2 * H;
    assert.equal((await put(ctx, 'alpha', { state: 'maintenance', until, message: 'DB upgrade' })).status, 200);
    let a = (await listTools(ctx)).alpha;
    assert.deepEqual([a.state, a.until, a.expired], ['maintenance', until, false]);
    ctx.clock.t = until + H + 1000;
    ctx.toolState.invalidate();
    ctx.cookie = await login(ctx);           // the jump also idled the session out
    a = (await listTools(ctx)).alpha;
    assert.deepEqual([a.state, a.expired], ['paused', true]);
    assert.equal((await put(ctx, 'alpha', { state: 'live' })).status, 200);
  });

  test('retired needs a live tool or a hub anchor, and never forms a chain', async () => {
    const none = await put(ctx, 'alpha', { state: 'retired' });
    assert.deepEqual([none.status, none.json.error], [400, 'bad_redirect']);
    assert.equal((await put(ctx, 'alpha', { state: 'retired', redirect_to: 'alpha' })).json.error, 'bad_redirect');
    assert.equal((await put(ctx, 'alpha', { state: 'retired', redirect_to: '#nowhere' })).json.error, 'bad_redirect');
    assert.equal((await put(ctx, 'alpha', { state: 'retired', redirect_to: 'drafty' })).json.error, 'bad_redirect');   // not live
    assert.equal((await put(ctx, 'alpha', { state: 'retired', redirect_to: 'beta' })).status, 200);
    const chain = await put(ctx, 'beta', { state: 'retired', redirect_to: '#relax' });
    assert.deepEqual([chain.status, chain.json.error], [400, 'redirect_chain']);
    const a = (await listTools(ctx)).alpha;
    assert.deepEqual([a.state, a.redirect_to], ['retired', 'beta']);
    assert.equal((await put(ctx, 'alpha', { state: 'retired', redirect_to: '#network-security' })).status, 200);
    assert.equal((await put(ctx, 'alpha', { state: 'live' })).status, 200);
  });

  test('bad input is a 400/404 with {error, detail} and writes neither a row nor an audit entry', async () => {
    const n0 = auditRows(ctx, 'tool.state').length;
    const rows0 = Number(ctx.db.prepare('SELECT COUNT(*) n FROM tool_state').get().n);
    for (const [id, body, status, error] of [
      ['alpha', { state: 'gone' }, 400, 'bad_state'],
      ['alpha', {}, 400, 'bad_state'],
      ['alpha', { state: 'paused', message: 7 }, 400, 'bad_message'],
      ['alpha', { state: 'paused', message: 'x'.repeat(501) }, 400, 'message_too_long'],
      ['nope', { state: 'paused' }, 404, 'unknown_tool'],
      ['%2e%2e', { state: 'paused' }, 400, 'bad_id'],
      ['ALPHA', { state: 'paused' }, 400, 'bad_id'],
    ]) {
      const r = await put(ctx, id, body);
      assert.deepEqual([r.status, r.json.error], [status, error], `${id} ${JSON.stringify(body)}`);
      assert.equal(typeof r.json.detail, 'string');
    }
    assert.equal((await put(ctx, 'alpha', [1, 2])).json.error, 'bad_state');
    assert.equal(auditRows(ctx, 'tool.state').length, n0);
    assert.equal(Number(ctx.db.prepare('SELECT COUNT(*) n FROM tool_state').get().n), rows0);
  });

  test('a state change needs X-OT-Admin like every write', async () => {
    assert.equal((await put(ctx, 'alpha', { state: 'paused' }, { headers: { 'x-ot-admin': null } })).status, 403);
    assert.equal((await listTools(ctx)).alpha.state, 'live');
  });

  test('a failed purge or file sync is reported and the change stays', async () => {
    const was = ctx.purged.length;
    // Without the marker directory the file sync fails; the purge still runs.
    fs.rmSync(ctx.site.state, { recursive: true });
    const r = await put(ctx, 'beta', { state: 'paused' });
    assert.equal(r.status, 200);
    assert.equal(r.json.files.ok, false);
    assert.equal(typeof r.json.files.detail, 'string');
    assert.equal(r.json.purge.ok, true);
    assert.equal(ctx.purged.length, was + 1);
    assert.equal(ctx.toolState.stateOf('beta', { fresh: true }).state, 'paused');
    fs.mkdirSync(ctx.site.state);
    assert.equal((await put(ctx, 'beta', { state: 'live' })).status, 200);
  });

  test('a throwing purge never fails the request', async () => {
    const site = makeSite();
    const db = new DatabaseSync(':memory:');
    schema.init(db);
    const clock = { t: T0 };
    const built = createAdminApp({ db, sessionSecret: SECRET, now: () => clock.t, tools: {
      webRoot: site.web, stateDir: site.state, getRegistry: makeRegistrySource({ webRoot: site.web }).getRegistry,
      purge: async () => { throw new Error('boom'); },
    } });
    built.settings.setGateLists({ allowCidrs: ['203.0.113.0/24'], allowCountries: [] });
    await auth.setPassword(db, PW, { params: { N: 1024 } });
    const server = await new Promise(r => { const s = built.app.listen(0, '127.0.0.1', () => r(s)); });
    const c = { db, server, port: server.address().port, clock, ...built };
    try {
      built.settings.setPowBits(8);
      c.cookie = await login(c);
      const r = await put(c, 'alpha', { state: 'paused' });
      assert.equal(r.status, 200);
      assert.deepEqual([r.json.purge.ok, /boom/.test(r.json.purge.message)], [false, true]);
    } finally { await new Promise(r => server.close(r)); site.done(); }
  });

  test('if the audit row cannot be written the change is rolled back', async () => {
    ctx.db.exec('ALTER TABLE admin_audit RENAME TO admin_audit_off');
    try {
      const r = await put(ctx, 'alpha', { state: 'paused' });
      assert.equal(r.status, 500);
      assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM tool_state WHERE tool_id = 'alpha'").get().n, 0);
    } finally { ctx.db.exec('ALTER TABLE admin_audit_off RENAME TO admin_audit'); }
    assert.equal((await listTools(ctx)).alpha.state, 'live');
  });
});

describe('admin purge audit, retry and renderer health', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(async () => { await new Promise(r => ctx.server.close(r)); ctx.site.done(); });
  const refused = { ok: false, skipped: false, files: ['https://tools.example/tools/alpha/'], status: 403, message: 'Cloudflare refused the purge: 9109 Invalid token' };

  test('every purge outcome is its own audit row; a failure marks the tool for a retry', async () => {
    let r = await put(ctx, 'alpha', { state: 'paused' });
    assert.equal(r.status, 200);
    let rows = auditRows(ctx, 'tool.purge');
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].target, JSON.parse(rows[0].after_json)], ['alpha', { via: 'state', ok: true, skipped: false, status: 200, message: 'Cloudflare cache purged.' }]);
    assert.equal((await listTools(ctx)).alpha.purgeFailed, false);

    ctx.behavior.purge = async () => refused;
    r = await put(ctx, 'alpha', { state: 'live' });
    assert.equal(r.json.purge.ok, false);
    rows = auditRows(ctx, 'tool.purge');
    assert.equal(rows.length, 2);
    assert.deepEqual([JSON.parse(rows[1].after_json).ok, JSON.parse(rows[1].after_json).status], [false, 403]);
    const list = await listTools(ctx);
    assert.deepEqual([list.alpha.purgeFailed, list.beta.purgeFailed], [true, false]);

    ctx.behavior.purge = async () => ({ ok: false, skipped: true, files: [], status: null, message: 'not configured' });
    await put(ctx, 'beta', { state: 'paused' });
    assert.equal((await listTools(ctx)).beta.purgeFailed, false, 'a skipped purge is the banner is told elsewhere, not a retry');
    await put(ctx, 'beta', { state: 'live' });
  });

  test('POST /tools/:id/purge retries, audits and clears the mark; same rules as other writes', async () => {
    ctx.behavior.purge = async () => ({ ok: true, skipped: false, files: ['https://tools.example/tools/alpha/'], status: 200, message: 'Cloudflare cache purged.' });
    const before = auditRows(ctx, 'tool.purge').length;
    const r = await req(ctx, 'POST', '/tools/alpha/purge', { body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.json.purge.ok, true);
    const rows = auditRows(ctx, 'tool.purge');
    assert.equal(rows.length, before + 1);
    assert.equal(JSON.parse(rows.at(-1).after_json).via, 'retry');
    assert.equal((await listTools(ctx)).alpha.purgeFailed, false);

    assert.equal((await req(ctx, 'POST', '/tools/alpha/purge', { body: {}, headers: { 'x-ot-admin': null } })).status, 403, 'X-OT-Admin');
    assert.equal((await req(ctx, 'POST', '/tools/alpha/purge', { body: {}, cookie: null })).status, 401);
    assert.equal((await req(ctx, 'POST', '/tools/nope/purge', { body: {} })).status, 404);
    assert.equal((await req(ctx, 'POST', '/tools/ALPHA/purge', { body: {} })).status, 400);
    assert.equal(auditRows(ctx, 'tool.purge').length, before + 1, 'refused requests audit nothing');

    ctx.behavior.purge = async () => { throw new Error('boom'); };
    const t = await req(ctx, 'POST', '/tools/alpha/purge', { body: {} });
    assert.deepEqual([t.status, t.json.purge.ok, /boom/.test(t.json.purge.message)], [200, false, true]);
    assert.equal((await listTools(ctx)).alpha.purgeFailed, true);
  });

  test('the list and a state change carry the renderer health for the banner', async () => {
    assert.deepEqual((await req(ctx, 'GET', '/tools')).json.renderer.ok, true);
    ctx.behavior.health = { ok: false, code: 'rejected', message: 'The public API does not accept the tool-state secret', checkedAt: T0 };
    const list = (await req(ctx, 'GET', '/tools')).json;
    assert.deepEqual([list.renderer.ok, list.renderer.code], [false, 'rejected']);
    const r = await put(ctx, 'beta', { state: 'paused' });
    assert.equal(r.status, 200);
    assert.equal(r.json.renderer.ok, false, 'the change dialog can say the page will answer 503');
    await put(ctx, 'beta', { state: 'live' });
    ctx.behavior.health = { ok: true, code: 'ok', message: '', checkedAt: T0 };
  });
});

describe('admin tool preview', () => {
  let ctx;
  before(async () => { ctx = await setup(); });
  after(async () => { await new Promise(r => ctx.server.close(r)); ctx.site.done(); });

  test('serves a draft tool page as a sandboxed, script-free document with site-root links', async () => {
    const r = await req(ctx, 'GET', '/tools/drafty/preview');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /^text\/html/);
    const csp = r.headers['content-security-policy'];
    assert.ok(csp.startsWith('sandbox;') && !/allow-scripts|script-src|unsafe-inline/.test(csp), csp);
    assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.ok(r.text.includes('href="/css/style.css"') && r.text.includes('src="/js/common.js"') && r.text.includes('href="/index.html"'));
    assert.ok(r.text.includes('https://x.example/'));
  });

  test('absolutizeLinks only touches parent-relative href and src', () => {
    assert.equal(absolutizeLinks('<a href="../../a.html"><img src="../x.png"><a href="b.html"><a href="/c">'),
      '<a href="/a.html"><img src="/x.png"><a href="b.html"><a href="/c">');
  });

  test('an unknown tool, a missing page or a hostile id is a 404', async () => {
    for (const id of ['nope', '%2e%2e', 'ALPHA', 'a%2fb', 'beta']) {   // beta is in the registry but has no folder
      assert.equal((await req(ctx, 'GET', `/tools/${id}/preview`)).status, 404, id);
    }
  });
});

describe('admin audit route', () => {
  let ctx;
  before(async () => {
    ctx = await setup();
    for (let i = 1; i <= 5; i++) auditLib.record(ctx.db, { action: 'test.row', target: `t${i}`, before: { password: 'hunter2hunter2', n: i }, after: { n: i + 1 }, ip: '198.51.100.1' }, ctx.clock.t + i);
  });
  after(async () => { await new Promise(r => ctx.server.close(r)); ctx.site.done(); });

  test('pages newest first with a cursor, and ends with next = null', async () => {
    const first = (await req(ctx, 'GET', '/audit?limit=3')).json;
    assert.equal(first.rows.length, 3);
    assert.ok(first.rows[0].id > first.rows[1].id);
    assert.equal(first.next, first.rows[2].id);
    const all = [];
    let next = null;
    do {
      const r = (await req(ctx, 'GET', `/audit?limit=4${next ? `&before=${next}` : ''}`)).json;
      all.push(...r.rows);
      next = r.next;
    } while (next);
    const total = Number(ctx.db.prepare('SELECT COUNT(*) n FROM admin_audit').get().n);
    assert.equal(all.length, total);
    assert.deepEqual(all.map(r => r.id), [...all.map(r => r.id)].sort((a, b) => b - a));
  });

  test('before/after come back as parsed JSON with credentials already redacted', async () => {
    const row = (await req(ctx, 'GET', '/audit?limit=200')).json.rows.find(r => r.target === 't3');
    assert.deepEqual(row.before, { password: '[redacted]', n: 3 });
    assert.deepEqual([row.after, row.ip, row.action], [{ n: 4 }, '198.51.100.1', 'test.row']);
  });

  test('limit is clamped and bad parameters are a 400', async () => {
    assert.equal((await req(ctx, 'GET', '/audit?limit=100000')).json.rows.length <= 200, true);
    for (const q of ['limit=abc', 'before=-1', 'limit=1&limit=2', 'before=1e3']) {
      assert.equal((await req(ctx, 'GET', `/audit?${q}`)).status, 400, q);
    }
  });

});
