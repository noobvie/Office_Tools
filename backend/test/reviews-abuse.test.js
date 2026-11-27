'use strict';

// Abuse controls on the public review routes (lib/review-store.js through routes/reviews-public.js):
// the network caps, reports that count distinct networks and need a bot-guard solution, a restored
// review that reports can no longer hide, the daily allowances on reports and on automatic hides,
// bans that follow the browser token, and refusals that spend no challenge.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { makeHarness, toolId, MIN, HOUR, DAY } = require('./helpers/reviews-harness');
const { makeModeration } = require('../admin/lib/review-moderation');
const { NET_PER_TOOL, NET_PER_DAY, REPORTER_COUNTED_PER_DAY, AUTO_HIDES_PER_DAY } = require('../lib/review-store');

const addr = (net, host = 1) => `198.51.${100 + net}.${host}`;      // network number → an address in its /24
const hits = (h, table, where = '1=1') => h.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;

describe('one network cannot stuff a tool or the site', () => {
  let h;
  before(async () => { h = await makeHarness({ tools: 20 }); });
  after(() => h.close());

  test(`${NET_PER_TOOL} reviews of one tool per /24, then 429 network_tool; another network, and edits, are unaffected`, async () => {
    const t = toolId(1);
    for (let host = 1; host <= NET_PER_TOOL; host++) assert.equal((await h.submit(t, { ip: addr(1, host) })).status, 200);
    const fourth = await h.submit(t, { ip: addr(1, 9) });
    assert.deepEqual([fourth.status, fourth.json.error], [429, 'network_tool']);
    assert.equal(h.rows(t).length, NET_PER_TOOL);
    assert.equal((await h.submit(t, { ip: addr(2) })).status, 200, 'another network');
    assert.equal((await h.submit(t, { ip: addr(1, 1), stars: 1 })).json.replaced, true, 'an edit adds no row');
    assert.equal(h.rows(t).every(r => r.net_key === h.keyed.netKey(addr(1)) || r.net_key === h.keyed.netKey(addr(2))), true);
  });

  test('one IPv6 /48 (65,536 /64s) gets the same three, not forty', async () => {
    const t = toolId(2);
    const statuses = [];
    for (let i = 1; i <= 40; i++) statuses.push((await h.submit(t, { ip: `2001:db8:abcd:${i.toString(16)}::1`, stars: 1, comment: '' })).status);
    assert.equal(statuses.filter(s => s === 200).length, NET_PER_TOOL);
    assert.equal(statuses.filter(s => s === 429).length, 40 - NET_PER_TOOL);
    assert.equal((await h.get(t)).json.summary, null, 'one network can never switch the average on by itself');
  });

  test('hidden and deleted rows still count, so moderating spam does not refill the network; erasing does', async () => {
    const t = toolId(3);
    for (let host = 1; host <= NET_PER_TOOL; host++) await h.submit(t, { ip: addr(3, host) });
    h.db.prepare("UPDATE reviews SET status = 'hidden' WHERE tool_id = ?").run(t);
    assert.equal((await h.submit(t, { ip: addr(3, 9) })).status, 429);
    h.db.prepare('DELETE FROM reviews WHERE tool_id = ?').run(t);
    assert.equal((await h.submit(t, { ip: addr(3, 9) })).status, 200);
  });

  test(`${NET_PER_DAY} new reviews a day per /24 across tools, then 429 network_day with the exact Retry-After`, async () => {
    h.clock.t += 2 * DAY;
    const first = h.clock.t;
    for (let i = 0; i < NET_PER_DAY; i++) {
      h.clock.t += 20 * MIN;
      assert.equal((await h.submit(toolId(1 + (i % 20)), { ip: addr(4, 10 + i) })).status, 200, `review ${i + 1}`);
    }
    h.clock.t += 20 * MIN;
    const over = await h.submit(toolId(20), { ip: addr(4, 99) });
    assert.deepEqual([over.status, over.json.error], [429, 'network_day']);
    const oldest = h.db.prepare('SELECT MIN(created) AS c FROM reviews WHERE net_key = ? AND created > ?').get(h.keyed.netKey(addr(4)), first).c;
    assert.equal(over.headers['retry-after'], String(Math.ceil((oldest + DAY - h.clock.t) / 1000)));
    h.clock.t = oldest + DAY + 1000;
    assert.equal((await h.submit(toolId(20), { ip: addr(4, 99) })).status, 200, 'the oldest left the window');
  });
});

describe('a refusal the store can foresee spends no challenge', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  test('network_has_review, a limit and a duplicate text leave the solved challenge usable by anybody', async () => {
    const t = toolId(1);
    await h.submit(t, { ip: addr(1), comment: 'My first honest text about this tool' });
    const fields = await h.botFields(addr(2));
    const post = (ip, over) => h.call('POST', `/api/reviews/${t}`, { ip, body: { stars: 4, browserToken: h.tokenFor(`${ip}-${JSON.stringify(over)}`), ...over, ...fields } });
    const shared = await post(addr(1), { comment: h.uniqueComment() });
    assert.deepEqual([shared.status, shared.json.error], [409, 'network_has_review']);
    const dup = await post(addr(2), { comment: 'My first honest text about this tool' });
    assert.deepEqual([dup.status, dup.json.error], [409, 'duplicate_text']);
    const ok = await post(addr(2), { comment: h.uniqueComment() });
    assert.equal(ok.status, 200, 'the same stamp and proof were never spent');
  });
});

describe('a ban follows the browser token', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  test('the banned author keeps getting 403 with the same token from a new address, on any tool, and the row keeps its key', async () => {
    const eve = { ip: addr(5), token: h.tokenFor('eve') };
    assert.equal((await h.submit(toolId(1), { ...eve, comment: 'Eve writes something here' })).status, 200);
    const row = h.rows(toolId(1))[0];
    const mod = makeModeration(h.db, { now: () => h.clock.t });
    h.db.exec('BEGIN'); mod.ban(row.id, { days: null, reason: 'rude', hideAll: true }); h.db.exec('COMMIT');

    for (const [tool, ip] of [[toolId(1), eve.ip], [toolId(1), addr(6)], [toolId(2), addr(7)]]) {
      const r = await h.submit(tool, { ip, token: eve.token, comment: h.uniqueComment() });
      assert.deepEqual([r.status, r.json.error], [403, 'banned'], `${tool} from ${ip}`);
    }
    assert.equal(h.rows(toolId(1))[0].ban_key, row.ban_key, 'an attempted edit never re-keys the row');
    assert.equal(mod.bans()[0].reviews, 1, 'the ban list still finds the author\'s review');
    const rep = await h.report(toolId(1), row.id, { ip: addr(6), body: { browserToken: eve.token } });
    assert.deepEqual([rep.status, rep.json.error], [403, 'banned'], 'reports too');
    assert.equal((await h.submit(toolId(2), { ip: addr(8), token: h.tokenFor('someone-else') })).status, 200, 'an unrelated visitor');
  });
});

describe('reports: distinct networks, a bot check, and approval', () => {
  let h, mod;
  before(async () => { h = await makeHarness({ tools: 14 }); mod = makeModeration(h.db, { now: () => h.clock.t }); });
  after(() => h.close());

  let author = 60;
  async function review(tool) {
    const ip = addr(author++);
    assert.equal((await h.submit(tool, { ip })).status, 200);
    return h.rows(tool).find(r => r.voter_key === h.keyed.voterKey(tool, ip)).id;
  }
  const row = id => h.db.prepare('SELECT * FROM reviews WHERE id = ?').get(id);
  const reportFrom = (tool, id, net, host = 1) => h.report(tool, id, { ip: addr(net, host) });

  test('a report row keeps the reporter\'s address key and network key', async () => {
    const t = toolId(1), id = await review(t);
    assert.equal((await reportFrom(t, id, 101)).status, 200);
    const r = h.db.prepare('SELECT * FROM review_reports').get();
    assert.deepEqual([r.ban_key, r.net_key, r.counts], [h.keyed.banKey(addr(101)), h.keyed.netKey(addr(101)), 1]);
  });

  test('three reporters in ONE network are one reporter; three networks hide the review', async () => {
    const t = toolId(2), id = await review(t);
    for (const host of [1, 2, 3, 4]) assert.equal((await reportFrom(t, id, 102, host)).status, 200);
    assert.deepEqual([row(id).status, row(id).report_count], ['visible', 4], 'four addresses, one network: flagged, not hidden');
    await reportFrom(t, id, 103);
    assert.equal(row(id).status, 'visible');
    await reportFrom(t, id, 104);
    assert.deepEqual([row(id).status, row(id).report_count], ['hidden', 6]);
    assert.ok(row(id).auto_hidden_at > 0);
  });

  test('a report needs a solved challenge; a refused one (own review, unknown id, ban) spends none', async () => {
    const t = toolId(3), id = await review(t);
    const noBot = await h.report(t, id, { ip: addr(110), bot: false });
    assert.deepEqual([noBot.status, noBot.json.error, noBot.json.reason], [400, 'bot_check', 'stamp_missing']);
    assert.equal(hits(h, 'review_reports', `review_id = ${id}`), 0);

    const fields = await h.botFields(addr(111));
    const post = (tool, rid, ip, extra = {}) => h.call('POST', `/api/reviews/${tool}/${rid}/report`, { ip, body: { ...extra, ...fields } });
    assert.equal((await post(t, 999999, addr(111))).status, 404);
    assert.equal((await post(t, id, addr(111), { browserToken: h.tokenFor(addr(60 + 2)) })).status, 403, 'own review by token');
    assert.equal((await post(t, id, addr(111))).status, 200, 'the same solved challenge still works');
  });

  test('a review the moderator restored is approved: later reports flag it, never hide it again', async () => {
    const t = toolId(4), id = await review(t);
    for (const net of [112, 113, 114]) await reportFrom(t, id, net);
    assert.equal(row(id).status, 'hidden');
    h.db.exec('BEGIN'); assert.equal(mod.apply(id, 'unhide').ok, true); h.db.exec('COMMIT');
    assert.deepEqual([row(id).status, row(id).approved, row(id).report_count, row(id).auto_hidden_at], ['visible', 1, 0, null]);
    for (const net of [112, 113, 114, 115, 116]) await reportFrom(t, id, net);
    assert.deepEqual([row(id).status, row(id).report_count], ['visible', 5], 'flagged for the operator, still shown');
    assert.equal((await h.get(t)).json.items.length, 1);
  });

  test('an edit that changes the comment withdraws the approval', async () => {
    const t = toolId(5), ip = addr(author++);
    await h.submit(t, { ip, comment: 'Original honest comment here' });
    const id = h.rows(t)[0].id;
    h.db.prepare('UPDATE reviews SET approved = 1 WHERE id = ?').run(id);
    await h.submit(t, { ip, stars: 2, comment: 'Original honest comment here' });
    assert.equal(row(id).approved, 1, 'the same text keeps it');
    await h.submit(t, { ip, comment: 'Now something else entirely' });
    assert.equal(row(id).approved, 0);
  });

  test(`a reporter's reports count on at most ${REPORTER_COUNTED_PER_DAY} reviews a day; the rest are stored and shown, not counted`, async () => {
    h.clock.t += 2 * DAY;
    const ids = [];
    for (let i = 0; i < REPORTER_COUNTED_PER_DAY + 1; i++) ids.push([toolId(6 + i), await review(toolId(6 + i))]);
    for (const [t, id] of ids) await reportFrom(t, id, 120);
    const counts = ids.map(([, id]) => h.db.prepare('SELECT counts FROM review_reports WHERE review_id = ?').get(id).counts);
    assert.deepEqual(counts, [1, 1, 1, 0]);
    for (const [t, id] of ids) { await reportFrom(t, id, 121); await reportFrom(t, id, 122); }
    assert.deepEqual(ids.map(([, id]) => row(id).status), ['hidden', 'hidden', 'hidden', 'visible'], 'the fourth had only two counted networks');
    assert.equal(row(ids[3][1]).report_count, 3);
    h.clock.t += DAY + 1000;
    for (const net of [123, 124, 125]) await reportFrom(ids[3][0], ids[3][1], net);
    assert.equal(row(ids[3][1]).status, 'hidden', 'reports that did not count stay uncounted; three new networks do');
  });
});

describe('automatic hides are capped site-wide', () => {
  let h;
  before(async () => { h = await makeHarness({ tools: 14 }); });
  after(() => h.close());

  test(`${AUTO_HIDES_PER_DAY} a day; past that reports only flag, and the cap lifts after 24 h`, async () => {
    const tools = Array.from({ length: AUTO_HIDES_PER_DAY + 2 }, (_, i) => toolId(1 + i));
    const ids = [];
    for (const [i, t] of tools.entries()) { assert.equal((await h.submit(t, { ip: addr(i + 1) })).status, 200); ids.push(h.rows(t)[0].id); }
    let reporter = 100;
    for (const [i, t] of tools.entries()) for (let k = 0; k < 3; k++) await h.report(t, ids[i], { ip: addr(reporter++) });
    const status = ids.map(id => h.db.prepare('SELECT status FROM reviews WHERE id = ?').get(id).status);
    assert.equal(status.filter(s => s === 'hidden').length, AUTO_HIDES_PER_DAY);
    assert.deepEqual(status.slice(AUTO_HIDES_PER_DAY), ['visible', 'visible']);
    assert.equal(h.db.prepare('SELECT report_count AS n FROM reviews WHERE id = ?').get(ids[AUTO_HIDES_PER_DAY]).n, 3, 'flagged');

    h.clock.t += DAY + HOUR;
    await h.report(tools[AUTO_HIDES_PER_DAY], ids[AUTO_HIDES_PER_DAY], { ip: addr(200) });
    assert.equal(h.db.prepare('SELECT status FROM reviews WHERE id = ?').get(ids[AUTO_HIDES_PER_DAY]).status, 'hidden');
  });
});

describe('the per-address and per-network windows', () => {
  let h;
  before(async () => { h = await makeHarness({ limits: { writePerMin: 10_000, reportsPerHour: 2, reportsPerDay: 3, netPerWindow: 4 } }); });
  after(() => h.close());

  test('reports: 2 an hour and 3 a day per address; guard calls: 4 per network per 10 minutes, counted before the guard runs', async () => {
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await h.report(toolId(1), 1, { ip: addr(1) })).status);
    assert.deepEqual(results, [404, 404, 429, 429], 'an hour window of 2');
    const posts = [];
    for (let host = 1; host <= 6; host++) posts.push((await h.submit(toolId(2), { ip: addr(3, host), comment: h.uniqueComment() })).status);
    assert.deepEqual(posts, [200, 200, 200, 429, 429, 429], 'the first three fill the tool cap; the 4th is the network cap; later ones the window');
  });
});
