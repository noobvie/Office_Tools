'use strict';

// The admin review moderation and ban routes, against the real admin app and the REAL public
// reviews router on one database (test/helpers/admin-harness.js): what a moderator does must
// show in what visitors get.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { setupAdmin } = require('./helpers/admin-harness');

const DAY = 86_400_000;
const audits = (ctx, action) => ctx.db.prepare('SELECT * FROM admin_audit WHERE action = ? ORDER BY id').all(action);
const ip = n => `198.51.${100 + n}.1`;       // one visitor per /24: the per-network caps never mix them up

describe('admin review moderation', () => {
  let ctx;
  const ids = {};                       // 'a1' → review id of the visitor at ip(1) on alpha
  before(async () => {
    ctx = await setupAdmin();
    for (let n = 1; n <= 6; n++) {
      const r = await ctx.postReview('alpha', ip(n), { stars: n <= 5 ? n : 5, nickname: `Visitor ${n}` });
      assert.equal(r.status, 200, r.text);
    }
    assert.equal((await ctx.postReview('beta', ip(1), { stars: 2, comment: 'Needs work, the buttons are tiny.' })).status, 200);
    for (const r of ctx.db.prepare('SELECT id, tool_id, nickname FROM reviews').all()) ids[`${r.tool_id[0]}${r.nickname.replace(/\D/g, '') || 1}`] = r.id;
  });
  after(async () => { await ctx.close(); });

  const pubList = async (tool, q = '') => (await ctx.pub('GET', `/api/reviews/${tool}${q}`)).json;
  const act = (idList, action, o = {}) => ctx.req('POST', '/reviews/action', { body: { ids: idList, action }, ...o });
  const review = id => ctx.db.prepare('SELECT * FROM reviews WHERE id = ?').get(id);
  const report = async (tool, id, n) => ctx.pub('POST', `/api/reviews/${tool}/${id}/report`, { ip: ip(n), body: await ctx.botFields(ip(n)) });

  test('every route needs a session and the CSRF header', async () => {
    for (const [m, p, body] of [['GET', '/reviews'], ['POST', '/reviews/action', { ids: [1], action: 'hide' }], ['PUT', '/reviews/1/reply', { reply: 'x' }],
      ['GET', '/bans'], ['POST', '/bans', { reviewIds: [1] }], ['DELETE', `/bans/${'a'.repeat(64)}`], ['GET', '/settings'], ['PUT', '/settings/bot', {}], ['PUT', '/settings/gate', {}]]) {
      const r = await ctx.req(m, p, { body, cookie: null });
      assert.deepEqual([r.status, r.json && r.json.error], [401, 'session'], `${m} ${p}`);
    }
    const noHeader = await ctx.req('POST', '/reviews/action', { body: { ids: [ids.a1], action: 'hide' }, headers: { 'x-ot-admin': null } });
    assert.equal(noHeader.status, 403);
    assert.equal(review(ids.a1).status, 'visible');
  });

  test('the list shows the author as a key prefix, never an address, and filters work', async () => {
    const res = await ctx.req('GET', '/reviews');
    const all = res.json;
    assert.equal(all.rows.length, 7);
    assert.deepEqual(all.counts, { visible: 7, hidden: 0, deleted: 0, reported: 0 });
    assert.deepEqual(all.tools, [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }]);
    const row = all.rows[0];
    assert.deepEqual(Object.keys(row).sort(), ['approved', 'author', 'banned', 'comment', 'created', 'id', 'net', 'nickname', 'reply', 'reports', 'stars', 'status', 'tool', 'toolName', 'updated']);
    assert.match(row.author, /^[0-9a-f]{12}$/);
    assert.match(row.net, /^[0-9a-f]{12}$/);
    assert.ok(!res.text.includes('198.51.'), 'no address in the answer');
    assert.ok(!/voter|browser_token|ban_key/.test(res.text));
    assert.deepEqual(all.rows.map(r => r.id), [...all.rows.map(r => r.id)].sort((a, b) => b - a));

    const q = async s => (await ctx.req('GET', `/reviews?${s}`)).json.rows;
    assert.equal((await q('tool=beta')).length, 1);
    assert.equal((await q('stars=2')).length, 2);                       // alpha's 2-star and beta's
    assert.equal((await q('tool=alpha&stars=2')).length, 1);
    assert.equal((await q('q=buttons')).length, 1);
    assert.equal((await q('q=visitor%203')).length, 1);                  // nickname, case-insensitive
    assert.equal((await q('q=%25')).length, 0, 'a literal percent sign, not a wildcard');
    assert.equal((await q(`author=${row.author}`)).length, all.rows.filter(r => r.author === row.author).length);
    assert.equal((await q('status=hidden')).length, 0);
    const page1 = (await ctx.req('GET', '/reviews?limit=3')).json;
    assert.equal(page1.rows.length, 3);
    const page2 = (await ctx.req('GET', `/reviews?limit=3&before=${page1.next}`)).json;
    assert.ok(page2.rows[0].id < page1.rows[2].id);
    for (const bad of ['tool=Bad_Id', 'status=gone', 'stars=9', 'author=zz', 'limit=-1', 'before=x']) {
      const r = await ctx.req('GET', `/reviews?${bad}`);
      assert.deepEqual([r.status, r.json.error], [400, 'bad_request'], bad);
    }
  });

  test('hide removes the review from the public list and the average; unhide restores it', async () => {
    assert.equal((await pubList('alpha')).summary.count, 6);
    const r = await act([ids.a5], 'hide');
    assert.deepEqual([r.status, r.json.done, r.json.skipped], [200, 1, 0]);
    const pub = await pubList('alpha');
    assert.equal(pub.summary.count, 5);
    assert.ok(!pub.items.some(i => i.id === ids.a5));
    const a = audits(ctx, 'review.hide').at(-1);
    assert.equal(a.target, `alpha#${ids.a5}`);
    assert.equal(JSON.parse(a.before_json).status, 'visible');
    assert.equal(JSON.parse(a.after_json).status, 'hidden');
    assert.equal(JSON.parse(a.before_json).comment, review(ids.a5).comment);

    assert.equal((await act([ids.a5], 'hide')).json.results[0].error, 'no_change');
    assert.equal((await act([ids.a5], 'unhide')).json.done, 1);
    assert.equal((await pubList('alpha')).summary.count, 6);
  });

  test('unhide clears the reports, so the next single report does not hide the review again', async () => {
    const id = ids.a4;
    for (const n of [41, 42, 43]) assert.equal((await report('alpha', id, n)).status, 200);
    assert.deepEqual([review(id).status, review(id).report_count], ['hidden', 3]);
    const reported = (await ctx.req('GET', '/reviews?reported=1')).json;
    assert.deepEqual(reported.rows.map(r => [r.id, r.status, r.reports]), [[id, 'hidden', 3]]);
    assert.equal(reported.counts.reported, 1);

    assert.equal((await act([id], 'unhide')).json.done, 1);
    assert.deepEqual([review(id).status, review(id).report_count], ['visible', 0]);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM review_reports WHERE review_id = ?').get(id).n, 0);
    assert.equal((await report('alpha', id, 44)).status, 200);
    assert.deepEqual([review(id).status, review(id).report_count], ['visible', 1], 'one report on a fresh slate');
    assert.equal((await act([id], 'unhide')).json.done, 1, 'a visible review with reports can be cleared too');
    assert.equal(review(id).report_count, 0);
  });

  test('delete is a tombstone that keeps blocking the author; erase frees them', async () => {
    const r = await act([ids.a6], 'delete');
    assert.equal(r.json.done, 1);
    assert.equal(review(ids.a6).status, 'deleted');
    assert.ok(!(await pubList('alpha')).items.some(i => i.id === ids.a6));
    const again = await ctx.postReview('alpha', ip(6), { comment: 'Trying to post this one again, please.' });
    assert.deepEqual([again.status, again.json.error], [403, 'review_removed']);
    assert.equal((await ctx.req('GET', '/reviews?status=deleted')).json.rows.length, 1);
    assert.equal((await act([ids.a6], 'delete')).json.results[0].error, 'no_change');

    const e = await act([ids.a6], 'erase');
    assert.equal(e.json.done, 1);
    assert.equal(review(ids.a6), undefined);
    const a = audits(ctx, 'review.erase').at(-1);
    assert.equal(JSON.parse(a.before_json).comment.startsWith('A fine and useful'), true, 'the erased text stays in the log');
    assert.equal(a.after_json, null);
    const back = await ctx.postReview('alpha', ip(6), { comment: 'Back again after the erase, hello.' });
    assert.equal(back.status, 200, back.text);
    ids.a6 = ctx.db.prepare("SELECT id FROM reviews WHERE tool_id = 'alpha' AND nickname = 'Tester' AND comment LIKE 'Back again%'").get().id;
  });

  test('a batch applies what it can: missing ids are skipped, duplicates collapse, bad bodies are refused', async () => {
    const r = await act([ids.a1, ids.a1, 99999, ids.a2], 'hide');
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.done, r.json.skipped], [2, 1]);
    assert.deepEqual(r.json.results.map(x => [x.ok, x.error]), [[true, undefined], [false, 'not_found'], [true, undefined]]);
    assert.equal(review(ids.a1).status, 'hidden');
    assert.equal(review(ids.a2).status, 'hidden');
    const before = audits(ctx, 'review.hide').length;
    await act([ids.a1, ids.a2], 'unhide');
    assert.equal(audits(ctx, 'review.unhide').length >= 2, true);
    assert.equal(audits(ctx, 'review.hide').length, before);

    for (const body of [{ ids: [], action: 'hide' }, { ids: 'x', action: 'hide' }, { ids: [1.5], action: 'hide' }, { ids: [0], action: 'hide' },
      { ids: Array.from({ length: 101 }, (_, i) => i + 1), action: 'hide' }, { ids: [ids.a1], action: 'ban' }, { ids: [ids.a1] }]) {
      const x = await ctx.req('POST', '/reviews/action', { body });
      assert.deepEqual([x.status, x.json.error], [400, 'bad_request'], JSON.stringify(body).slice(0, 40));
    }
  });

  test('an owner reply reaches the public list; empty removes it; control characters and length are handled', async () => {
    const id = ids.a3;
    const r = await ctx.req('PUT', `/reviews/${id}/reply`, { body: { reply: '  Thanks <b>for</b>​ the note!\u0007  ' } });
    assert.deepEqual([r.status, r.json.reply], [200, 'Thanks <b>for</b> the note!']);
    assert.equal((await pubList('alpha')).items.find(i => i.id === id).owner_reply, 'Thanks <b>for</b> the note!');
    const a = audits(ctx, 'review.reply').at(-1);
    assert.equal(a.target, `alpha#${id}`);
    assert.equal(JSON.parse(a.after_json).reply, 'Thanks <b>for</b> the note!');

    assert.equal((await ctx.req('PUT', `/reviews/${id}/reply`, { body: { reply: 'x'.repeat(501) } })).json.error, 'reply_too_long');
    assert.equal((await ctx.req('PUT', `/reviews/${id}/reply`, { body: { reply: 5 } })).status, 400);
    assert.equal((await ctx.req('PUT', '/reviews/99999/reply', { body: { reply: 'x' } })).status, 404);
    assert.equal((await ctx.req('PUT', '/reviews/abc/reply', { body: { reply: 'x' } })).status, 404);
    const cleared = await ctx.req('PUT', `/reviews/${id}/reply`, { body: { reply: '   ' } });
    assert.equal(cleared.json.reply, '');
    assert.equal(review(id).owner_reply, '');
    assert.equal((await pubList('alpha')).items.find(i => i.id === id).owner_reply, '');
  });

  test('banning the author stops their posts and reports on every tool; unban lets them back', async () => {
    const victim = ids.a2;
    const r = await ctx.req('POST', '/bans', { body: { reviewIds: [victim], days: 7, reason: 'spam  run', hideAll: false } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.banned.length, 1);
    assert.equal(r.json.banned[0].until, ctx.clock.t + 7 * DAY);
    const list = (await ctx.req('GET', '/bans')).json;
    assert.equal(list.bans.length, 1);
    const b = list.bans[0];
    assert.deepEqual([b.reason, b.active, b.reviews, b.visible, b.key.length], ['spam run', true, 1, 1, 64]);
    assert.ok(b.key.startsWith(r.json.banned[0].author));

    const post = await ctx.postReview('beta', ip(2), { comment: 'I would like to post here too, please.' });
    assert.deepEqual([post.status, post.json.error], [403, 'banned']);
    assert.equal((await report('alpha', ids.a3, 2)).json.error, 'banned');
    assert.equal((await ctx.req('GET', '/reviews?tool=alpha')).json.rows.find(x => x.id === victim).banned, true);
    assert.equal(audits(ctx, 'ban.add').at(-1).target, `author:${b.key.slice(0, 12)}`);

    await ctx.jump(8 * DAY);                                // the ban ran out
    assert.equal((await ctx.req('GET', '/bans')).json.bans[0].active, false);
    assert.equal((await ctx.postReview('beta', ip(2), { comment: 'Now the ban has expired, hello again.' })).status, 200);

    assert.equal((await ctx.req('POST', '/bans', { body: { reviewIds: [victim], days: null, reason: 'again' } })).status, 200);
    assert.equal((await ctx.req('GET', '/bans')).json.bans[0].until, null, 're-banning replaces the end: no expiry');
    await ctx.jump(400 * DAY);
    assert.equal((await ctx.req('GET', '/bans')).json.bans[0].active, true);
    const down = await ctx.req('DELETE', `/bans/${b.key}`);
    assert.equal(down.status, 200);
    assert.equal((await ctx.req('GET', '/bans')).json.bans.length, 0);
    assert.equal(audits(ctx, 'ban.remove').length, 1);
    assert.equal((await ctx.req('DELETE', `/bans/${b.key}`)).status, 404);
    assert.equal((await ctx.req('DELETE', '/bans/nothex')).status, 400);
  });

  test('banning with hideAll hides everything the author wrote; several reviews of one author are one ban', async () => {
    const both = [ids.a1, ids.b1];                          // the same visitor on two tools
    const r = await ctx.req('POST', '/bans', { body: { reviewIds: both, days: 30, reason: '', hideAll: true } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.banned.length, 1, 'one author');
    assert.equal(r.json.banned[0].hidden, 2);
    assert.equal(audits(ctx, 'ban.add').filter(a => JSON.parse(a.after_json).review === ids.a1).length, 1);
    assert.deepEqual([review(ids.a1).status, review(ids.b1).status], ['hidden', 'hidden']);
    assert.equal((await ctx.req('GET', '/bans')).json.bans[0].visible, 0);
    await ctx.req('DELETE', `/bans/${(await ctx.req('GET', '/bans')).json.bans[0].key}`);
    await act(both, 'unhide');
  });

  test('a malformed ban request changes nothing; unknown reviews are skipped', async () => {
    const before = ctx.db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get().n;
    for (const body of [{ reviewIds: [ids.a1], days: 0 }, { reviewIds: [ids.a1], days: 2.5 }, { reviewIds: [ids.a1], days: 99999 }, { reviewIds: [ids.a1], days: 'x' },
      { reviewIds: [ids.a1, ids.a3], days: 5, reason: 'r'.repeat(201) }]) {
      const r = await ctx.req('POST', '/bans', { body });
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 50));
    }
    assert.equal((await ctx.req('POST', '/bans', { body: { days: 5 } })).status, 400);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM bans').get().n, 0);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM admin_audit').get().n, before);
    const r = await ctx.req('POST', '/bans', { body: { reviewIds: [99999], days: 5 } });
    assert.deepEqual([r.status, r.json.banned.length, r.json.skipped.length], [200, 0, 1]);
  });

  test('moderator actions leave `updated` alone, so the public posting windows do not move', async () => {
    const before = review(ids.a1).updated;
    ctx.clock.t += 5000;
    await act([ids.a1], 'hide');
    await act([ids.a1], 'unhide');
    await ctx.req('PUT', `/reviews/${ids.a1}/reply`, { body: { reply: 'hello' } });
    assert.equal(review(ids.a1).updated, before);
  });
});
