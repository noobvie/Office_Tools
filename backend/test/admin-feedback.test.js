'use strict';

// The admin feedback inbox: list / filter / page, mark read and unread, delete, audited, and the
// full address shown (the operator's decision). Real admin app (test/helpers/admin-harness.js).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { setupAdmin } = require('./helpers/admin-harness');

const audits = (ctx, action) => ctx.db.prepare('SELECT * FROM admin_audit WHERE action = ? ORDER BY id').all(action);
const post = (ctx, ids, action, o = {}) => ctx.req('POST', '/feedback/action', { body: { ids, action }, ...o });

describe('admin feedback inbox', () => {
  let ctx;
  const ids = [];
  before(async () => {
    ctx = await setupAdmin();
    const ins = ctx.db.prepare("INSERT INTO feedback (id, page, message, ip, created) VALUES (?, ?, ?, ?, ?)");
    const msgs = [
      ['/tools/ping/', 'The ping tool shows no result for IPv6 hosts', '203.0.113.5', '2026-11-20 08:00:00'],
      ['/tools/pastebin/', 'Report abuse: paste AbCd1234 - what is wrong with it: phishing page', '198.51.100.7', '2026-11-21 09:30:00'],
      ['/', '<img src=x onerror=alert(1)> please add a dark mode', '2001:db8::1', '2026-11-22 10:00:00'],
      ['/tools/file-share/', 'Report abuse: file zz99-zz99 - what is wrong with it: malware', '198.51.100.8', '2026-11-22 11:00:00'],
    ];
    msgs.forEach((m, i) => { ids.push(`fb${i}`); ins.run(`fb${i}`, ...m); });
  });
  after(async () => { await ctx.close(); });

  test('every route needs a session and the CSRF header', async () => {
    for (const [m, p, body] of [['GET', '/feedback'], ['POST', '/feedback/action', { ids: ['fb0'], action: 'read' }]]) {
      const r = await ctx.req(m, p, { body, cookie: null });
      assert.deepEqual([r.status, r.json && r.json.error], [401, 'session'], `${m} ${p}`);
    }
    const r = await post(ctx, ['fb0'], 'delete', { headers: { 'x-ot-admin': null } });
    assert.equal(r.status, 403);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM feedback').get().n, 4);
  });

  test('lists newest first with the full address, ms times, counts and the report link data', async () => {
    const r = await ctx.req('GET', '/feedback');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.rows.map(x => x.id), ['fb3', 'fb2', 'fb1', 'fb0']);
    assert.deepEqual(r.json.counts, { total: 4, unread: 4 });
    assert.equal(r.json.next, null);
    const m = Object.fromEntries(r.json.rows.map(x => [x.id, x]));
    assert.equal(m.fb0.ip, '203.0.113.5');
    assert.equal(m.fb2.ip, '2001:db8::1', 'an IPv6 address is not truncated');
    assert.equal(m.fb0.created, Date.UTC(2026, 10, 20, 8, 0, 0));
    assert.equal(m.fb0.readAt, null);
    assert.deepEqual(m.fb1.report, { kind: 'paste', code: 'AbCd1234' });
    assert.deepEqual(m.fb3.report, { kind: 'file', code: 'zz99-zz99' });
    assert.equal(m.fb0.report, null);
    assert.equal(m.fb2.message, '<img src=x onerror=alert(1)> please add a dark mode', 'returned verbatim as data; the UI renders text nodes only');
  });

  test('search, unread filter and paging by cursor', async () => {
    assert.deepEqual((await ctx.req('GET', '/feedback?q=198.51.100')).json.rows.map(x => x.id), ['fb3', 'fb1']);
    assert.deepEqual((await ctx.req('GET', '/feedback?q=ping')).json.rows.map(x => x.id), ['fb0']);
    assert.deepEqual((await ctx.req('GET', '/feedback?q=' + encodeURIComponent('100%'))).json.rows, [], 'LIKE wildcards are literal');
    const p1 = (await ctx.req('GET', '/feedback?limit=3')).json;
    assert.equal(p1.rows.length, 3);
    assert.ok(p1.next);
    const p2 = (await ctx.req('GET', `/feedback?limit=3&before=${p1.next}`)).json;
    assert.deepEqual([...p1.rows, ...p2.rows].map(x => x.id), ['fb3', 'fb2', 'fb1', 'fb0']);
    assert.equal(p2.next, null);
    for (const q of ['limit=0', 'limit=abc', 'before=-1', 'before=x', 'status=nope']) {
      assert.equal((await ctx.req('GET', `/feedback?${q}`)).status, 400, q);
    }
  });

  test('mark read / unread: one audit row per request, counts follow, repeats change nothing', async () => {
    ctx.clock.t += 1000;
    const r = await post(ctx, ['fb0', 'fb1', 'nope'], 'read');
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.changed, r.json.missing], [2, 1]);
    const list = (await ctx.req('GET', '/feedback')).json;
    assert.deepEqual(list.counts, { total: 4, unread: 2 });
    assert.equal(list.rows.find(x => x.id === 'fb0').readAt, ctx.clock.t);
    assert.deepEqual((await ctx.req('GET', '/feedback?status=unread')).json.rows.map(x => x.id), ['fb3', 'fb2']);
    assert.equal((await post(ctx, ['fb0'], 'read')).json.changed, 0);
    assert.equal(audits(ctx, 'feedback.read').length, 2);
    assert.equal((await post(ctx, ['fb0', 'fb1'], 'unread')).json.changed, 2);
    assert.equal((await ctx.req('GET', '/feedback')).json.counts.unread, 4);
    assert.equal(audits(ctx, 'feedback.unread').length, 1);
  });

  test('delete removes the rows and keeps a trimmed copy in the audit row', async () => {
    const r = await post(ctx, ['fb2'], 'delete');
    assert.deepEqual([r.status, r.json.changed], [200, 1]);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE id = 'fb2'").get().n, 0);
    const a = audits(ctx, 'feedback.delete');
    assert.equal(a.length, 1);
    const before = JSON.parse(a[0].before_json);
    assert.deepEqual([before[0].id, before[0].ip, before[0].page], ['fb2', '2001:db8::1', '/']);
    assert.ok(before[0].message.length <= 200);
    assert.equal((await post(ctx, ['fb2'], 'delete')).json.changed, 0, 'a second delete finds nothing');
  });

  test('bad requests are 400 and change nothing', async () => {
    for (const body of [
      { ids: [], action: 'read' }, { ids: 'fb0', action: 'read' }, { ids: ['fb0'], action: 'purge' }, { ids: [1], action: 'read' },
      { ids: ["a'; DROP TABLE feedback; --"], action: 'delete' }, { ids: Array.from({ length: 101 }, (_, i) => `x${i}`), action: 'read' }, {},
    ]) {
      const r = await ctx.req('POST', '/feedback/action', { body });
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
    }
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM feedback').get().n, 3);
  });
});
