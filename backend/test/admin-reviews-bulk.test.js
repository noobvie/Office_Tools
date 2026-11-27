'use strict';

// The moderator's mass-removal tool (admin/routes/reviews-bulk.js, admin/lib/review-bulk.js): a filter
// that selects EVERY match (not one page), a preview before acting, a count the confirmation is tied
// to, a typed phrase above 20 rows, one transaction and one audit row, and the same X-OT-Admin and
// session rules as every other write. Plus what a moderator sees of a review's reporters.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { setupAdmin } = require('./helpers/admin-harness');
const { MAX_AFFECTED, CONFIRM_ABOVE } = require('../admin/lib/review-bulk');

const DAY = 86_400_000;
const audits = (ctx, action) => ctx.db.prepare('SELECT * FROM admin_audit WHERE action = ? ORDER BY id').all(action);
const ip = n => `198.51.${100 + n}.1`;

describe('mass removal by filter', () => {
  let ctx, seq = 0;
  before(async () => { ctx = await setupAdmin(); });
  after(async () => { await ctx.close(); });

  const ins = ctx => ctx.db.prepare(`INSERT INTO reviews (tool_id, voter_key, browser_token_hash, ban_key, net_key, stars, comment, nickname, status, report_count, created, updated)
                                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  /** `n` rows. over: { tool, stars, status, comment, author, net, created, reports } */
  function seed(n, over = {}) {
    const q = ins(ctx);
    ctx.db.exec('BEGIN');
    for (let i = 0; i < n; i++) {
      const k = ++seq;
      q.run(over.tool || 'alpha', `v${k}`, `t${k}`, over.author || `a${k}`.padEnd(64, '0'), over.net || `n${k}`.padEnd(64, '0'), over.stars || 4,
        over.comment || `bulk test row ${k}`, over.nickname || 'Bulk', over.status || 'visible', over.reports || 0, over.created || ctx.now(), ctx.now());
    }
    ctx.db.exec('COMMIT');
  }
  const wipe = () => { ctx.db.exec('DELETE FROM review_reports; DELETE FROM reviews; DELETE FROM bans'); };
  const preview = (filter, action = 'hide') => ctx.req('POST', '/reviews/bulk/preview', { body: { filter, action } });
  const bulk = (body, o = {}) => ctx.req('POST', '/reviews/bulk', { body, ...o });
  const count = (where = '1=1') => ctx.db.prepare(`SELECT COUNT(*) AS n FROM reviews WHERE ${where}`).get().n;

  test('every route needs a session and the CSRF header', async () => {
    for (const [p, body] of [['/reviews/bulk/preview', { filter: { tool: 'alpha' }, action: 'hide' }], ['/reviews/bulk', { filter: { tool: 'alpha' }, action: 'hide', expected: 0 }], ['/reviews/reset-tool', { tool: 'alpha', expected: 0, confirm: 'alpha' }]]) {
      const noSession = await ctx.req('POST', p, { body, cookie: null });
      assert.deepEqual([noSession.status, noSession.json.error], [401, 'session'], p);
      assert.equal((await ctx.req('POST', p, { body, headers: { 'x-ot-admin': null } })).status, 403, `${p} without the header`);
    }
  });

  test('a filter must name a condition and be well formed; bad actions are refused', async () => {
    wipe(); seed(3);
    for (const [filter, why] of [[{}, 'empty'], [{ tool: '' }, 'blank values are no condition'], [null, 'null'], [[], 'array'], [{ stars: 9 }, 'stars'], [{ tool: 'Bad_Id' }, 'tool'],
      [{ from: 'x' }, 'from'], [{ author: 'zz' }, 'author'], [{ status: 'gone' }, 'status'], [{ q: { a: 1 } }, 'object value'], [{ unknown: 1 }, 'unknown key only'],
      [{ reported: 'no' }, 'a value the list ignores'], [{ q: '   ' }, 'blank text'], [{ from: 0 }, 'from the epoch is everything'], [{ reported: 0, tool: '' }, 'falsy values']]) {
      const r = await preview(filter);
      assert.deepEqual([r.status, r.json.error], [400, 'bad_request'], why);
    }
    assert.equal((await preview({ tool: 'alpha' }, 'nuke')).status, 400);
    assert.equal((await bulk({ filter: { tool: 'alpha' }, action: 'hide' })).status, 400, 'expected is required');
    assert.equal(count("status = 'visible'"), 3, 'nothing changed');
  });

  test('every filter selects what it says, and the preview counts what each action would change', async () => {
    wipe();
    seed(4, { tool: 'alpha', stars: 5 }); seed(3, { tool: 'beta', stars: 1, comment: 'this is a SPAM wave row' });
    seed(2, { tool: 'beta', status: 'hidden', stars: 1 }); seed(1, { tool: 'beta', status: 'deleted' });
    seed(2, { tool: 'alpha', reports: 2 }); seed(2, { tool: 'alpha', created: ctx.now() - 10 * DAY });
    seed(2, { tool: 'alpha', author: 'abcdef012345'.padEnd(64, '1'), net: 'fedcba543210'.padEnd(64, '2') });
    const m = async (f, a = 'hide') => (await preview(f, a)).json;
    assert.equal((await m({ tool: 'beta' })).matched, 6);
    assert.deepEqual([(await m({ tool: 'beta' })).byStatus, (await m({ tool: 'beta' })).byTool], [{ visible: 3, hidden: 2, deleted: 1 }, [{ tool: 'beta', n: 6 }]]);
    assert.equal((await m({ stars: 1 })).matched, 5);
    assert.equal((await m({ status: 'hidden' })).matched, 2);
    assert.equal((await m({ reported: true })).matched, 2);
    assert.equal((await m({ q: 'spam wave' })).matched, 3, 'text, case-insensitive');
    assert.equal((await m({ q: '%' })).matched, 0, 'a literal percent sign, not a wildcard');
    assert.equal((await m({ from: ctx.now() - DAY })).matched, count() - 2);
    assert.equal((await m({ to: ctx.now() - DAY })).matched, 2);
    assert.equal((await m({ from: ctx.now() - 11 * DAY, to: ctx.now() - 9 * DAY })).matched, 2);
    assert.equal((await m({ author: 'abcdef012345' })).matched, 2);
    assert.equal((await m({ net: 'fedcba543210' })).matched, 2);
    assert.equal((await m({ tool: 'beta', stars: 1, status: 'visible' })).matched, 3, 'conditions combine');

    const beta = (a) => m({ tool: 'beta' }, a);
    assert.deepEqual([(await beta('hide')).affected, (await beta('unhide')).affected, (await beta('delete')).affected, (await beta('erase')).affected, (await beta('ban')).affected],
      [3, 3, 5, 6, 6], 'only visible hide; hidden+deleted restore; not-yet-deleted delete; every row erase; one ban per distinct author');
  });

  test('it acts on EVERY match, not on one page of 50 or a selection of 100, in one transaction with ONE audit row', async () => {
    wipe(); seed(130, { tool: 'beta', comment: 'fake review wave' }); seed(5, { tool: 'alpha' });
    const p = (await preview({ tool: 'beta' }, 'hide')).json;
    assert.deepEqual([p.matched, p.affected, p.needsConfirm, p.phrase], [130, 130, true, 'HIDE 130']);
    const before = audits(ctx, 'review.bulk').length;
    const r = await bulk({ filter: { tool: 'beta', q: 'fake review' }, action: 'hide', expected: 130, confirm: 'HIDE 130' });
    assert.deepEqual([r.status, r.json.affected], [200, 130], r.text);
    assert.deepEqual([count("tool_id = 'beta' AND status = 'hidden'"), count("tool_id = 'alpha' AND status = 'visible'")], [130, 5]);
    const rows = audits(ctx, 'review.bulk');
    assert.equal(rows.length, before + 1, 'one audit row for 130 reviews');
    assert.equal(audits(ctx, 'review.hide').length, 0, 'not one row per review');
    const a = rows.at(-1), after = JSON.parse(a.after_json);
    assert.deepEqual([a.target, JSON.parse(a.before_json).filter, JSON.parse(a.before_json).matched], ['bulk:hide', { tool: 'beta', q: 'fake review' }, 130]);
    assert.deepEqual([after.action, after.affected, after.byTool, after.ids.length, after.sample.length], ['hide', 130, [{ tool: 'beta', n: 130 }], 130, 25]);
    assert.deepEqual(Object.keys(after.sample[0]).sort(), ['author', 'comment', 'id', 'nickname', 'stars', 'status', 'tool']);
    assert.equal(a.ip, '203.0.113.7');
    assert.equal(a.before_json.includes('"truncated"') || a.after_json.includes('"truncated"'), false, 'the row fits the audit size cap');
  });

  test('the confirmation is tied to the count and, above 20 rows, to the typed phrase', async () => {
    wipe(); seed(CONFIRM_ABOVE + 1, { tool: 'beta' });
    const f = { tool: 'beta' };
    const stale = await bulk({ filter: f, action: 'erase', expected: 5, confirm: 'ERASE 5' });
    assert.deepEqual([stale.status, stale.json.error, stale.json.preview.affected], [409, 'count_changed', CONFIRM_ABOVE + 1]);
    const noPhrase = await bulk({ filter: f, action: 'erase', expected: CONFIRM_ABOVE + 1 });
    assert.deepEqual([noPhrase.status, noPhrase.json.error, noPhrase.json.phrase], [400, 'confirm_required', `ERASE ${CONFIRM_ABOVE + 1}`]);
    for (const wrong of ['erase 21', 'ERASE 20', 'HIDE 21', ' ERASE 21']) assert.equal((await bulk({ filter: f, action: 'erase', expected: 21, confirm: wrong })).status, 400, wrong);
    assert.equal(count(), CONFIRM_ABOVE + 1, 'nothing was erased');
    assert.equal((await bulk({ filter: f, action: 'erase', expected: 21, confirm: 'ERASE 21' })).status, 200);
    assert.equal(count(), 0);

    seed(CONFIRM_ABOVE, { tool: 'beta' });
    assert.equal((await bulk({ filter: f, action: 'hide', expected: CONFIRM_ABOVE })).status, 200, 'up to 20 rows need no typing');
  });

  test('delete leaves tombstones that keep blocking the author; erase frees them; both through the real public route', async () => {
    wipe();
    for (const n of [1, 2]) assert.equal((await ctx.postReview('alpha', ip(n), { comment: `Real review number ${n} from a visitor` })).status, 200);
    const del = await bulk({ filter: { tool: 'alpha' }, action: 'delete', expected: 2 });
    assert.equal(del.json.affected, 2);
    assert.equal(count("status = 'deleted'"), 2);
    assert.deepEqual([(await ctx.postReview('alpha', ip(1), { comment: 'Let me post that again, please' })).status], [403]);
    assert.equal((await bulk({ filter: { tool: 'alpha' }, action: 'erase', expected: 2 })).json.affected, 2);
    assert.equal(count(), 0);
    assert.equal((await ctx.postReview('alpha', ip(1), { comment: 'Back again after the erase, hello' })).status, 200);
  });

  test('ban authors: one ban per distinct author, hideAll hides what else they wrote, the public route refuses them', async () => {
    wipe();
    for (const n of [1, 2, 3]) await ctx.postReview('alpha', ip(n), { stars: 1, comment: `Fake one-star number ${n} really` });
    await ctx.postReview('beta', ip(1), { stars: 1, comment: 'And the same author on another tool' });
    assert.equal((await ctx.postReview('alpha', ip(9), { stars: 5, comment: 'A genuine five star review here' })).status, 200);
    const p = (await preview({ tool: 'alpha', stars: 1 }, 'ban')).json;
    assert.deepEqual([p.matched, p.affected, p.authors], [3, 3, 3]);
    const r = await bulk({ filter: { tool: 'alpha', stars: 1 }, action: 'ban', expected: 3, days: 7, reason: 'fake wave', hideAll: true });
    assert.deepEqual([r.status, r.json.affected, r.json.hidden], [200, 3, 4], r.text);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM bans').get().n, 3);
    const ban = ctx.db.prepare('SELECT * FROM bans LIMIT 1').get();
    assert.deepEqual([ban.reason, ban.until > ctx.now()], ['fake wave', true]);
    assert.deepEqual([count("status = 'hidden'"), count("status = 'visible'")], [4, 1], 'the genuine review stays');
    const refused = await ctx.postReview('beta', ip(2), { comment: 'Trying again from a banned address' });
    assert.deepEqual([refused.status, refused.json.error], [403, 'banned']);
    const a = JSON.parse(audits(ctx, 'review.bulk').at(-1).after_json);
    assert.deepEqual([a.action, a.affected, a.hidden, a.days, a.reason], ['ban', 3, 4, 7, 'fake wave']);
    assert.equal((await bulk({ filter: { tool: 'alpha', stars: 1 }, action: 'ban', expected: 3, days: 0 })).json.error, 'bad_days');
    assert.equal((await bulk({ filter: { tool: 'alpha', stars: 1 }, action: 'ban', expected: 3, reason: 'x'.repeat(201) })).json.error, 'reason_too_long');
  });

  test('restore in bulk approves the reviews and clears their reports', async () => {
    wipe(); seed(3, { tool: 'beta', status: 'hidden', reports: 3 });
    ctx.db.exec("INSERT INTO review_reports (review_id, reporter_key, ts) SELECT id, 'r', 1 FROM reviews");
    const r = await bulk({ filter: { tool: 'beta', status: 'hidden' }, action: 'unhide', expected: 3 });
    assert.equal(r.json.affected, 3);
    assert.deepEqual([count("status = 'visible' AND approved = 1 AND report_count = 0"), ctx.db.prepare('SELECT COUNT(*) AS n FROM review_reports').get().n], [3, 0]);
  });

  test('an empty match changes nothing and writes a zero-row audit; too many rows are refused', async () => {
    wipe();
    const none = await bulk({ filter: { tool: 'beta' }, action: 'erase', expected: 0 });
    assert.deepEqual([none.status, none.json.affected], [200, 0]);
    assert.equal(JSON.parse(audits(ctx, 'review.bulk').at(-1).after_json).affected, 0, 'it is still on the record');
    seed(MAX_AFFECTED + 1, { tool: 'beta' });
    const p = (await preview({ tool: 'beta' }, 'hide')).json;
    assert.equal(p.tooMany, true);
    const many = await bulk({ filter: { tool: 'beta' }, action: 'hide', expected: MAX_AFFECTED + 1, confirm: `HIDE ${MAX_AFFECTED + 1}` });
    assert.deepEqual([many.status, many.json.error], [400, 'too_many']);
    assert.equal(count("status = 'visible'"), MAX_AFFECTED + 1);
  });

  test('reset-tool erases every review of that tool, whatever its status, after the tool id is typed', async () => {
    wipe(); seed(4, { tool: 'beta' }); seed(2, { tool: 'beta', status: 'hidden' }); seed(1, { tool: 'beta', status: 'deleted' }); seed(3, { tool: 'alpha' });
    ctx.db.exec("INSERT INTO review_reports (review_id, reporter_key, ts) SELECT id, 'r', 1 FROM reviews WHERE tool_id = 'beta' LIMIT 2");
    const reset = (body, o) => ctx.req('POST', '/reviews/reset-tool', { body, ...o });
    for (const [body, error] of [[{ tool: 'beta', expected: 7, confirm: 'Beta' }, 'confirm_required'], [{ tool: 'beta', expected: 7 }, 'confirm_required'], [{ tool: 'Bad_Id', expected: 7, confirm: 'Bad_Id' }, 'bad_request'], [{ tool: 'beta', confirm: 'beta' }, 'bad_request']]) {
      const r = await reset(body);
      assert.deepEqual([r.status, r.json.error], [400, error], JSON.stringify(body));
    }
    const stale = await reset({ tool: 'beta', expected: 3, confirm: 'beta' });
    assert.deepEqual([stale.status, stale.json.error, stale.json.preview.affected], [409, 'count_changed', 7]);
    assert.equal(count(), 10);
    const ok = await reset({ tool: 'beta', expected: 7, confirm: 'beta' });
    assert.deepEqual([ok.status, ok.json.affected], [200, 7]);
    assert.deepEqual([count("tool_id = 'beta'"), count("tool_id = 'alpha'"), ctx.db.prepare('SELECT COUNT(*) AS n FROM review_reports').get().n], [0, 3, 0]);
    const a = audits(ctx, 'review.reset_tool').at(-1);
    assert.deepEqual([a.target, JSON.parse(a.before_json).byStatus, JSON.parse(a.after_json).affected], ['beta', { visible: 4, hidden: 2, deleted: 1 }, 7]);
    assert.equal(audits(ctx, 'review.bulk').length > 0, true);
  });
});

describe('who reported a review', () => {
  let ctx;
  before(async () => { ctx = await setupAdmin(); });
  after(async () => { await ctx.close(); });

  const report = async (id, n) => ctx.pub('POST', `/api/reviews/alpha/${id}/report`, { ip: ip(n), body: await ctx.botFields(ip(n)) });

  test('the moderator sees the reporters as keyed prefixes, can ban them, and a restore marks the review approved', async () => {
    assert.equal((await ctx.postReview('alpha', ip(1), { comment: 'A review that three accounts dislike' })).status, 200);
    const id = ctx.db.prepare('SELECT id FROM reviews').get().id;
    for (const n of [41, 42, 43]) assert.equal((await report(id, n)).status, 200);
    assert.equal(ctx.db.prepare('SELECT status FROM reviews WHERE id = ?').get(id).status, 'hidden');

    const list = (await ctx.req('GET', `/reviews/${id}/reports`)).json.reports;
    assert.equal(list.length, 3);
    assert.deepEqual(Object.keys(list[0]).sort(), ['author', 'banned', 'counts', 'net', 'ts']);
    assert.match(list[0].author, /^[0-9a-f]{12}$/);
    assert.ok(!JSON.stringify(list).includes('198.51.'), 'no address');
    assert.equal(list.every(r => r.counts && !r.banned), true);
    assert.equal((await ctx.req('GET', '/reviews/abc/reports')).status, 400);
    assert.equal((await ctx.req('GET', `/reviews/${id}/reports`, { cookie: null })).status, 401);

    const row = (await ctx.req('GET', `/reviews?q=dislike`)).json.rows[0];
    assert.deepEqual([row.status, row.reports, row.approved], ['hidden', 3, false]);

    const ban = await ctx.req('POST', '/bans', { body: { reportersOf: [id], days: 30, reason: 'brigading' } });
    assert.deepEqual([ban.status, ban.json.banned.length], [200, 3], ban.text);
    assert.equal((await ctx.req('GET', `/reviews/${id}/reports`)).json.reports.every(r => r.banned), true);
    assert.equal(audits(ctx, 'ban.add').length, 3);
    assert.equal(JSON.parse(audits(ctx, 'ban.add')[0].after_json).reporterOf, id);
    const refused = await report(id, 41);
    assert.equal(refused.json.error, 'banned', 'a banned reporter cannot report');

    assert.equal((await ctx.req('POST', '/reviews/action', { body: { ids: [id], action: 'unhide' } })).json.done, 1);
    const after = (await ctx.req('GET', `/reviews?q=dislike`)).json.rows[0];
    assert.deepEqual([after.status, after.reports, after.approved], ['visible', 0, true]);
    for (const n of [51, 52, 53, 54]) await report(id, n);
    assert.equal(ctx.db.prepare('SELECT status FROM reviews WHERE id = ?').get(id).status, 'visible', 'approved: reports flag it, never hide it again');
    assert.equal((await ctx.req('GET', `/reviews?reported=1`)).json.rows.length, 1);

    for (const body of [{}, { reportersOf: [] }, { reportersOf: [id], days: 0 }]) assert.equal((await ctx.req('POST', '/bans', { body })).status, 400, JSON.stringify(body));
    const none = await ctx.req('POST', '/bans', { body: { reportersOf: [999999] } });
    assert.deepEqual([none.status, none.json.skipped], [200, [{ id: 999999, error: 'not_found' }]]);
  });

  test('the list filters by network and by time range', async () => {
    const mine = (await ctx.req('GET', '/reviews')).json.rows[0];
    const q = async s => (await ctx.req('GET', `/reviews?${s}`)).json;
    assert.equal((await q(`net=${mine.net}`)).rows.length, 1);
    assert.equal((await q(`from=${mine.created + 1}`)).rows.length, 0);
    assert.equal((await q(`to=${mine.created}`)).rows.length, 1);
    for (const bad of ['net=zz', 'from=abc', 'to=-1']) assert.equal((await q(bad)).error, 'bad_request', bad);
  });
});
