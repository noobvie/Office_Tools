'use strict';

// lib/tool-state.js + lib/tool-state-files.js: validation, maintenance expiry, the draft
// rule, the cache, the marker/sitemap files and the redirect fallback.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const schema = require('../db/schema');
const ts = require('../lib/tool-state');
const files = require('../lib/tool-state-files');

const H = 3_600_000;
const T0 = 1_800_000_000_000;
const REG = [
  { path: 'alpha', cat: '🌐 Net', name: 'Alpha', icon: 'A', desc: 'first' },
  { path: 'beta', cat: '🌐 Net', name: 'Beta', icon: 'B', desc: 'second' },
  { path: 'gamma', cat: '🎮 Fun', name: 'Gamma', icon: 'G', desc: 'third' },
  { path: 'delta', cat: '🌐 Net', name: 'Delta', icon: 'D', desc: 'fourth' },
  { path: 'drafty', cat: '🌐 Net', name: 'Drafty', icon: 'X', desc: 'unreleased', release: 'draft' },
];
const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://tools.example/</loc>
  </url>
  <url><loc>https://tools.example/tools/alpha/</loc><lastmod>2026-01-01</lastmod></url>
  <url><loc>https://tools.example/tools/beta/</loc><lastmod>2026-01-01</lastmod></url>
  <url><loc>https://tools.example/tools/gamma/</loc><lastmod>2026-01-01</lastmod></url>
  <url><loc>https://tools.example/tools/alpha-two/</loc></url>
</urlset>
`;

function setup({ stateDir = null, webRoot = null, registry = REG } = {}) {
  const db = new DatabaseSync(':memory:');
  schema.init(db);
  const clock = { t: T0 };
  const state = ts.makeToolState({ db, getRegistry: () => registry, stateDir, webRoot, anchors: ['network-security', 'relax'], now: () => clock.t });
  return { db, clock, state };
}

function tmpSite() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-ts-'));
  const web = path.join(root, 'www');
  const dir = path.join(root, 'toolstate');
  fs.mkdirSync(web); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(web, 'sitemap.xml'), SITEMAP);
  return { root, web, dir, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a tool without a row is live; every state but live keeps a row', () => {
  const { state, db } = setup();
  assert.equal(state.stateOf('alpha').state, 'live');
  assert.equal(state.set('alpha', { state: 'paused', message: 'back soon' }, { by: 'op' }).ok, true);
  assert.equal(state.stateOf('alpha', { fresh: true }).state, 'paused');
  assert.equal(state.set('alpha', { state: 'live' }).ok, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_state').get().n, 0);
});

test('validation: ids, states, message', () => {
  const { state } = setup();
  assert.equal(state.validate('../x', { state: 'paused' }).error, 'bad_id');
  assert.equal(state.validate('nope', { state: 'paused' }).error, 'unknown_tool');
  assert.equal(state.validate('alpha', { state: 'gone' }).error, 'bad_state');
  assert.equal(state.validate('alpha', { state: 'paused', message: 42 }).error, 'bad_message');
  assert.equal(state.validate('alpha', { state: 'paused', message: 'x'.repeat(501) }).error, 'message_too_long');
  const v = state.validate('alpha', { state: 'paused', message: '  <b>hi</b>\u0000\r\nline 2  ' });
  assert.equal(v.ok, true);
  assert.equal(v.value.message, '<b>hi</b>\nline 2', 'control characters dropped, text kept as text');
  assert.equal(v.value.until, null);
  assert.equal(v.value.redirect_to, null);
});

test('maintenance needs an until in the future and at most 48 h ahead', () => {
  const { state, clock } = setup();
  assert.equal(state.validate('alpha', { state: 'maintenance' }).error, 'bad_until');
  assert.equal(state.validate('alpha', { state: 'maintenance', until: clock.t }).error, 'bad_until');
  assert.equal(state.validate('alpha', { state: 'maintenance', until: String(clock.t + H) }).error, 'bad_until');
  assert.equal(state.validate('alpha', { state: 'maintenance', until: clock.t + 48 * H + 1 }).error, 'until_too_far');
  assert.equal(state.validate('alpha', { state: 'maintenance', until: clock.t + 48 * H }).ok, true);
  assert.equal(state.validate('alpha', { state: 'paused', until: clock.t + H }).value.until, null, 'until only for maintenance');
});

test('the 48 h maintenance cap counts the whole stretch, not each save', () => {
  const { state, clock, db } = setup();
  assert.equal(state.set('alpha', { state: 'maintenance', until: T0 + 40 * H }).after.maintenance_since, T0);
  clock.t = T0 + 30 * H;
  let r = state.set('alpha', { state: 'maintenance', until: T0 + 70 * H });
  assert.equal(r.error, 'maintenance_cap', 'a fresh 40 h from now would be 70 h in a row');
  assert.match(r.detail, /began 2027-01-15T08:00 UTC; it can run until 2027-01-17T08:00 UTC/);
  assert.equal(state.stateOf('alpha', { fresh: true }).until, T0 + 40 * H, 'the refused save changed nothing');
  r = state.set('alpha', { state: 'maintenance', until: T0 + 48 * H, message: 'still working' });
  assert.equal(r.ok, true, 'up to start + 48 h is fine');
  assert.equal(r.after.maintenance_since, T0, 'a re-save keeps the stretch start');

  clock.t = T0 + 47 * H;
  assert.equal(state.set('alpha', { state: 'maintenance', until: T0 + 49 * H }).error, 'maintenance_cap');
  clock.t = T0 + 50 * H;                                             // overran, still stored as maintenance
  r = state.set('alpha', { state: 'maintenance', until: clock.t + H });
  assert.equal(r.error, 'maintenance_cap');
  assert.match(r.detail, /used its 48 hours/);

  assert.equal(state.set('alpha', { state: 'paused' }).after.maintenance_since, null, 'another state ends the stretch');
  r = state.set('alpha', { state: 'maintenance', until: clock.t + 10 * H });
  assert.equal(r.ok, true, 'a new stretch after paused');
  assert.equal(r.after.maintenance_since, T0 + 50 * H);

  // a row saved before the column existed: its last update stands in for the start
  db.prepare("INSERT INTO tool_state (tool_id, state, until, updated) VALUES ('beta', 'maintenance', ?, ?)").run(T0 + 60 * H, T0 + 50 * H - 47 * H);
  assert.equal(state.set('beta', { state: 'maintenance', until: T0 + 53 * H }).error, 'maintenance_cap');
  assert.equal(state.set('beta', { state: 'maintenance', until: T0 + 51 * H }).ok, true);
  state.set('beta', { state: 'live' });
  assert.equal(state.set('beta', { state: 'maintenance', until: clock.t + 48 * H }).ok, true, 'live → maintenance starts again');
});

test('maintenance turns into paused one hour after until', () => {
  const { state, clock } = setup();
  assert.equal(state.set('alpha', { state: 'maintenance', until: clock.t + 2 * H }).ok, true);
  assert.deepEqual(
    (({ state: s, until, expired }) => ({ s, until, expired }))(state.stateOf('alpha', { fresh: true })),
    { s: 'maintenance', until: T0 + 2 * H, expired: false },
  );
  clock.t = T0 + 3 * H;                       // until + 1 h: still maintenance
  assert.equal(state.stateOf('alpha', { fresh: true }).state, 'maintenance');
  clock.t = T0 + 3 * H + 1;                   // past it: paused, no until
  const s = state.stateOf('alpha', { fresh: true });
  assert.equal(s.state, 'paused');
  assert.equal(s.until, null);
  assert.equal(s.expired, true);
  assert.equal(ts.effectiveState({ state: 'maintenance', until: null }, T0).state, 'paused', 'a row without until never serves a 503');
});

test('retired: redirect validation, no chain, no loop', () => {
  const { state } = setup();
  assert.equal(state.validate('alpha', { state: 'retired' }).error, 'bad_redirect');
  assert.equal(state.validate('alpha', { state: 'retired', redirect_to: 'alpha' }).error, 'bad_redirect');
  assert.equal(state.validate('alpha', { state: 'retired', redirect_to: 'nope' }).error, 'bad_redirect');
  assert.equal(state.validate('alpha', { state: 'retired', redirect_to: 'drafty' }).error, 'bad_redirect', 'a draft is not live');
  assert.equal(state.validate('alpha', { state: 'retired', redirect_to: '#nope' }).error, 'bad_redirect');
  assert.equal(state.validate('alpha', { state: 'retired', redirect_to: 'https://evil.example/' }).error, 'bad_redirect');
  assert.equal(state.validate('alpha', { state: 'retired', redirect_to: '#relax' }).ok, true);
  assert.equal(state.set('beta', { state: 'paused' }).ok, true);
  assert.equal(state.validate('alpha', { state: 'retired', redirect_to: 'beta' }).error, 'bad_redirect', 'a paused tool is not a target');
  assert.equal(state.set('beta', { state: 'live' }).ok, true);

  assert.equal(state.set('alpha', { state: 'retired', redirect_to: 'beta' }).ok, true);
  // beta cannot now retire: alpha → beta → … would be a chain.
  const chain = state.validate('beta', { state: 'retired', redirect_to: 'gamma' });
  assert.equal(chain.error, 'redirect_chain');
  assert.match(chain.detail, /alpha/);
  // beta → alpha is refused anyway: alpha is not live (no loop).
  assert.equal(state.validate('beta', { state: 'retired', redirect_to: 'alpha' }).error, 'bad_redirect');
  // Other states on a redirect target are allowed, with a warning.
  const w = state.validate('beta', { state: 'hidden' });
  assert.equal(w.ok, true);
  assert.match(w.warnings[0], /alpha/);
});

test('a tool gone from the registry can only stay retired', () => {
  const { state: s2, db } = setup();
  db.prepare("INSERT INTO tool_state (tool_id, state, redirect_to, updated) VALUES ('gone', 'retired', 'alpha', 1)").run();
  assert.equal(s2.validate('gone', { state: 'live' }).error, 'not_in_registry');
  assert.equal(s2.validate('gone', { state: 'retired', redirect_to: 'beta' }).ok, true);
  assert.equal(s2.stateOf('gone', { fresh: true }).state, 'retired', 'a retired tool keeps redirecting after removal');
});

test('draft tools are hidden whatever their row says, unless retired', () => {
  const { state } = setup();
  assert.equal(state.stateOf('drafty').state, 'hidden');
  assert.equal(state.stateOf('drafty').draft, true);
  assert.equal(state.set('drafty', { state: 'paused' }).ok, true);
  assert.equal(state.stateOf('drafty', { fresh: true }).state, 'hidden');
  assert.equal(state.set('drafty', { state: 'retired', redirect_to: 'alpha' }).ok, true);
  assert.equal(state.stateOf('drafty', { fresh: true }).state, 'retired');
  assert.deepEqual([...state.nonLive({ fresh: true }).keys()], ['drafty']);
});

test('reads are cached for 5 s; set() clears the cache', () => {
  const { state, db, clock } = setup();
  assert.equal(state.isLive('alpha'), true);
  db.prepare("INSERT INTO tool_state (tool_id, state, updated) VALUES ('alpha', 'paused', 1)").run();  // the admin process
  assert.equal(state.isLive('alpha'), true, 'cached');
  clock.t += 4999;
  assert.equal(state.isLive('alpha'), true);
  clock.t += 1;
  assert.equal(state.isLive('alpha'), false, 'reloaded after 5 s');
  assert.equal(state.stateOf('beta', { fresh: true }).state, 'live');
  state.set('beta', { state: 'hidden' });
  assert.equal(state.isLive('beta'), false, 'own write is visible at once');
});

test('related: live tools of the same category, registry order, no drafts', () => {
  const { state } = setup();
  assert.deepEqual(state.related('alpha').map(t => t.path), ['beta', 'delta']);
  state.set('beta', { state: 'paused' });
  assert.deepEqual(state.related('alpha').map(t => t.path), ['delta']);
  assert.deepEqual(state.related('gamma'), []);
  assert.deepEqual(state.related('nope'), []);
});

test('redirectLocation: target live → it; target hidden/retired/gone → hub; anchors → hub anchor', () => {
  const { state } = setup();
  assert.equal(state.redirectLocation({ redirectTo: '#relax' }), '/#relax');
  assert.equal(state.redirectLocation({ redirectTo: 'beta' }), '/tools/beta/');
  state.set('beta', { state: 'paused' });
  assert.equal(state.redirectLocation({ redirectTo: 'beta' }), '/tools/beta/', 'paused is temporary: keep the redirect');
  state.set('beta', { state: 'hidden' });
  assert.equal(state.redirectLocation({ redirectTo: 'beta' }), '/');
  assert.equal(state.redirectLocation({ redirectTo: 'drafty' }), '/');
  assert.equal(state.redirectLocation({ redirectTo: 'gone' }), '/');
  assert.equal(state.redirectLocation({ redirectTo: null }), '/');
});

test('syncFiles: one marker per non-live tool, stale ones removed, sitemap without hidden/retired', () => {
  const site = tmpSite();
  try {
    const { state } = setup({ stateDir: site.dir, webRoot: site.web });
    fs.writeFileSync(path.join(site.dir, 'orphan'), 'paused\n');
    let r = state.syncFiles();
    assert.equal(r.ok, true);
    assert.deepEqual(files.listMarkers(site.dir).sort(), ['drafty'], 'draft hidden, orphan removed');
    assert.deepEqual(r.markers.removed, ['orphan']);
    assert.equal(r.sitemap.action, 'written', 'the draft is "removed" (it is not in the static sitemap anyway)');

    r = state.set('alpha', { state: 'retired', redirect_to: 'gamma' });
    assert.equal(r.files.ok, true);
    state.set('beta', { state: 'maintenance', until: T0 + H });
    const xml = fs.readFileSync(path.join(site.dir, 'sitemap.xml'), 'utf8');
    assert.ok(!xml.includes('/tools/alpha/</loc>'), 'retired tool out of the sitemap');
    assert.ok(xml.includes('/tools/beta/</loc>'), 'maintenance stays listed');
    assert.ok(xml.includes('/tools/alpha-two/</loc>'), 'a longer id with the same prefix is kept');
    assert.ok(xml.includes('<loc>https://tools.example/</loc>'), 'hub entry kept');
    assert.equal(fs.readFileSync(path.join(site.dir, 'beta'), 'utf8'), 'maintenance\n');
    assert.deepEqual(files.listMarkers(site.dir).sort(), ['alpha', 'beta', 'drafty']);
    assert.ok(!fs.readdirSync(site.dir).some(n => n.endsWith('.tmp')), 'no temporary file left');

    state.set('alpha', { state: 'live' });
    state.set('beta', { state: 'live' });
    assert.deepEqual(files.listMarkers(site.dir), ['drafty']);
  } finally { site.done(); }
});

test('syncFiles without a registry refuses and leaves every marker and the sitemap alone', () => {
  const site = tmpSite();
  try {
    const { db, state } = setup({ stateDir: site.dir, webRoot: site.web });
    assert.equal(state.syncFiles().ok, true);                    // drafty gets its marker
    fs.writeFileSync(path.join(site.dir, 'sitemap.xml'), 'KEEP');
    for (const registry of [null, []]) {
      const { state: blind } = setup({ stateDir: site.dir, webRoot: site.web, registry });
      const r = blind.syncFiles();
      assert.equal(r.ok, false);
      assert.equal(r.error, 'no_registry');
      assert.deepEqual(files.listMarkers(site.dir), ['drafty'], 'the draft marker survives');
      assert.equal(fs.readFileSync(path.join(site.dir, 'sitemap.xml'), 'utf8'), 'KEEP');
    }
    db.close();
  } finally { site.done(); }
});

test('syncFiles: the sitemap copy is removed when nothing is taken out; errors are reported, not thrown', () => {
  const site = tmpSite();
  try {
    const reg = REG.filter(t => t.release !== 'draft');
    const { state } = setup({ stateDir: site.dir, webRoot: site.web, registry: reg });
    state.set('gamma', { state: 'hidden' });
    assert.ok(fs.existsSync(path.join(site.dir, 'sitemap.xml')));
    state.set('gamma', { state: 'paused' });
    assert.ok(!fs.existsSync(path.join(site.dir, 'sitemap.xml')), 'nginx falls back to the static sitemap');
    assert.deepEqual(files.listMarkers(site.dir), ['gamma']);

    const { state: noDir } = setup();
    assert.equal(noDir.syncFiles().error, 'no_state_dir');
    const { state: bad } = setup({ stateDir: path.join(site.root, 'missing'), webRoot: site.web });
    const r = bad.set('gamma', { state: 'paused' });
    assert.equal(r.ok, true, 'the database write stands');
    assert.equal(r.files.ok, false);
    assert.equal(r.files.error, 'ENOENT');
  } finally { site.done(); }
});

test('filterSitemap keeps everything that is not a removed tool, byte for byte', () => {
  assert.equal(files.filterSitemap(SITEMAP, new Set()), SITEMAP);
  const out = files.filterSitemap(SITEMAP, new Set(['beta']));
  assert.equal(out, SITEMAP.replace('  <url><loc>https://tools.example/tools/beta/</loc><lastmod>2026-01-01</lastmod></url>\n', ''));
});

test('hub anchors: every category section of the real hub has the id the redirects use', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  const anchors = ts.hubAnchors(html);
  assert.ok(anchors.size >= 10);
  for (const slug of anchors) assert.ok(html.includes(`id="${slug}"`), `index.html has id="${slug}"`);
  assert.equal(ts.categorySlug('Network &amp; Security'), 'network-security');
});
