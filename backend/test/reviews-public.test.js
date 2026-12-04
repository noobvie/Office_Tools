'use strict';

// routes/reviews-public.js and routes/bot-guard-public.js on a real Express app: the
// read side (summary threshold, paging, what a review row exposes), the order of the write
// checks (tool, body, ban, rules, store refusals, bot guard), unknown and unavailable tools, bot-guard
// failures, bans, the missing-secret mode and privacy of the stored rows.
// Visitor-to-visitor behaviour (replace, limits, same text, reports) is in
// reviews-visitors.test.js.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { makeHarness, toolId, MIN, DAY } = require('./helpers/reviews-harness');
const { hashSolution, leadingZeroBits } = require('../lib/bot-guard/pow');

const TOOL = toolId(1);
const ip = n => `198.51.${100 + n}.1`;       // one visitor per /24: the per-network caps never mix them up

describe('reading', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  test('an empty tool: no summary, no items, cacheable for 60 s', async () => {
    const r = await h.get(TOOL);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { summary: null, items: [], page: 1, pages: 1, total: 0 });
    assert.equal(r.headers['cache-control'], 'public, max-age=60');
  });

  test('the summary appears at 5 visible ratings, not at 4; hidden stars are left out', async () => {
    const tool = toolId(2);
    const stars = [5, 5, 4, 4, 3];
    for (let i = 0; i < 4; i++) assert.equal((await h.submit(tool, { ip: ip(10 + i), stars: stars[i] })).status, 200);
    assert.equal((await h.get(tool)).json.summary, null, 'four ratings: no average yet');
    assert.equal((await h.submit(tool, { ip: ip(14), stars: stars[4] })).status, 200);
    assert.deepEqual((await h.get(tool)).json.summary, { avg: 4.2, count: 5, dist: { 1: 0, 2: 0, 3: 1, 4: 2, 5: 2 } });

    assert.equal((await h.submit(tool, { ip: ip(15), stars: 1 })).status, 200);
    assert.deepEqual((await h.get(tool)).json.summary, { avg: 3.7, count: 6, dist: { 1: 1, 2: 0, 3: 1, 4: 2, 5: 2 } });

    h.db.prepare("UPDATE reviews SET status = 'hidden' WHERE tool_id = ? AND stars = 1").run(tool);
    assert.deepEqual((await h.get(tool)).json.summary, { avg: 4.2, count: 5, dist: { 1: 0, 2: 0, 3: 1, 4: 2, 5: 2 } }, 'the hidden 1-star is not counted');
    h.db.prepare("UPDATE reviews SET status = 'hidden' WHERE tool_id = ? AND stars = 5 AND id = (SELECT MIN(id) FROM reviews WHERE tool_id = ?)").run(tool, tool);
    assert.equal((await h.get(tool)).json.summary, null, 'four visible ratings left: the numbers go away again');
    h.db.prepare("UPDATE reviews SET status = 'deleted' WHERE tool_id = ? AND stars = 3").run(tool);
    assert.equal((await h.get(tool)).json.items.length, 3, 'deleted rows are never listed either');
  });

  test('items: newest first, 10 a page, only the public fields', async () => {
    const tool = toolId(3);
    for (let i = 0; i < 12; i++) {
      h.clock.t += 1000;
      assert.equal((await h.submit(tool, { ip: ip(30 + i), nickname: `N${i}`, comment: `Review number ${String.fromCharCode(97 + i)}x for paging` })).status, 200);
    }
    h.db.prepare("UPDATE reviews SET owner_reply = 'Thanks for the note' WHERE tool_id = ? AND nickname = 'N11'").run(tool);
    const p1 = (await h.get(tool)).json;
    assert.equal(p1.items.length, 10);
    assert.equal(p1.total, 12);
    assert.equal(p1.pages, 2);
    assert.deepEqual(p1.items.map(i => i.nickname), ['N11', 'N10', 'N9', 'N8', 'N7', 'N6', 'N5', 'N4', 'N3', 'N2']);
    assert.deepEqual(Object.keys(p1.items[0]).sort(), ['comment', 'created', 'id', 'nickname', 'owner_reply', 'stars']);
    assert.equal(p1.items[0].owner_reply, 'Thanks for the note');
    const p2 = (await h.get(tool, '?page=2')).json;
    assert.deepEqual(p2.items.map(i => i.nickname), ['N1', 'N0']);
    assert.equal(p2.page, 2);
    assert.deepEqual((await h.get(tool, '?page=3')).json.items, []);
    for (const q of ['?page=0', '?page=-4', '?page=abc', '?page=1.5', '?page[]=2']) assert.equal((await h.get(tool, q)).json.page, 1, q);
  });
});

describe('the tool must be live, public and in the registry', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  const UNKNOWN = ['nope', 'draft-tool', 'paused-tool', 'Bad_ID', 'a'.repeat(70), '..', '%2e%2e'];
  for (const id of UNKNOWN) {
    test(`${id.slice(0, 12)}: 404 unknown_tool on every route`, async () => {
      for (const r of [await h.get(id), await h.submit(id, { bot: false }), await h.report(id, 1)]) {
        assert.equal(r.status, 404);
        assert.equal(r.json?.error, 'unknown_tool');
        assert.equal(r.headers['cache-control'], 'no-store');
      }
    });
  }

  test('a tool that stops being live stops taking reviews and showing them', async () => {
    assert.equal((await h.submit(toolId(4), { ip: ip(1) })).status, 200);
    h.db.prepare("INSERT INTO tool_state (tool_id, state, updated) VALUES (?, 'hidden', 1)").run(toolId(4));
    assert.equal((await h.get(toolId(4))).status, 404);
    h.db.prepare("UPDATE tool_state SET state = 'maintenance', until = ? WHERE tool_id = ?").run(h.clock.t + 3_600_000, toolId(4));
    assert.equal((await h.submit(toolId(4), { ip: ip(2), bot: false })).status, 404);
    h.db.prepare('DELETE FROM tool_state WHERE tool_id = ?').run(toolId(4));
    assert.equal((await h.get(toolId(4))).json.items.length, 1, 'live again: the review is still there');
  });

  test('an unknown tool is answered before the bot check, so the solved challenge is not spent', async () => {
    const bot = await h.botFields(ip(5));
    const body = { stars: 5, comment: h.uniqueComment(), browserToken: h.tokenFor('x'), ...bot };
    assert.equal((await h.call('POST', '/api/reviews/nope', { ip: ip(5), body })).status, 404);
    assert.equal((await h.call('POST', `/api/reviews/${TOOL}`, { ip: ip(5), body })).status, 200, 'same challenge, a real tool');
  });
});

describe('write checks, in order', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  const post = (body, who = ip(1)) => h.call('POST', `/api/reviews/${TOOL}`, { ip: who, body });

  test('body and token come before the bot check and spend no challenge', async () => {
    const bot = await h.botFields(ip(1));
    for (const [body, error] of [
      [[1, 2], 'bad_request'],
      [{ stars: 5, ...bot }, 'bad_token'],
      [{ stars: 5, browserToken: 'short', ...bot }, 'bad_token'],
      [{ stars: 5, browserToken: 'has spaces and symbols!!!!', ...bot }, 'bad_token'],
      [{ stars: 5, browserToken: 12345678901234567890123456, ...bot }, 'bad_token'],
    ]) {
      const r = await post(body);
      assert.equal(r.status, 400);
      assert.equal(r.json.error, error);
    }
    const ok = await post({ stars: 5, browserToken: h.tokenFor('a'), comment: h.uniqueComment(), ...bot });
    assert.equal(ok.status, 200, 'the challenge was still unspent');
  });

  test('every bot-guard failure is a 400 bot_check with its reason', async () => {
    const base = () => ({ stars: 5, browserToken: h.tokenFor('b'), comment: h.uniqueComment() });
    const reason = async body => { const r = await post(body, ip(2)); assert.equal(r.status, 400); assert.equal(r.json.error, 'bot_check'); return r.json.reason; };

    assert.equal(await reason(base()), 'stamp_missing');

    let bot = await h.botFields(ip(2));
    assert.equal(await reason({ ...base(), ...bot, website: 'http://spam' }), 'honeypot');

    bot = await h.botFields(ip(2));
    assert.equal(await reason({ ...base(), ...bot, bg_stamp: `${bot.bg_stamp}x` }), 'stamp_bad');

    const fresh = (await h.call('GET', '/api/bot/challenge?surface=reviews', { ip: ip(2) })).json;
    const tooFast = { ...base(), bg_stamp: fresh.stamp, pow_token: fresh.challenge.token, pow_solution: '0' };
    assert.equal(await reason(tooFast), 'too_fast', 'posted at once: before the minimum fill time');

    h.clock.t += 3100;
    assert.equal(await reason({ ...base(), bg_stamp: fresh.stamp, pow_token: fresh.challenge.token }), 'missing', 'no solution');
    assert.equal(await reason({ ...base(), bg_stamp: fresh.stamp, pow_token: fresh.challenge.token, pow_solution: 'abc' }), 'bad', 'not a counter');
    let miss = 0;
    while (leadingZeroBits(hashSolution(fresh.challenge.token, miss)) >= fresh.challenge.bits) miss++;
    assert.equal(await reason({ ...base(), bg_stamp: fresh.stamp, pow_token: fresh.challenge.token, pow_solution: String(miss) }), 'wrong');

    bot = await h.botFields(ip(2));
    h.clock.t += 6 * MIN;
    assert.equal(await reason({ ...base(), ...bot }), 'expired', 'the proof of work is good for 5 minutes');

    const feedbackStamp = await h.botFields(ip(2), 'feedback');
    assert.equal(await reason({ ...base(), ...feedbackStamp }), 'stamp_bad', 'a stamp made for another surface');
  });

  test('a solved challenge works once; a replay is refused', async () => {
    const bot = await h.botFields(ip(3));
    const body = { stars: 4, browserToken: h.tokenFor('c'), comment: h.uniqueComment(), ...bot };
    assert.equal((await post(body, ip(3))).status, 200);
    const again = await post({ ...body, comment: h.uniqueComment() }, ip(3));
    assert.equal(again.status, 400);
    assert.equal(again.json.reason, 'replay');
  });

  test('ban and rules answer BEFORE the bot check, and a refusal spends no challenge', async () => {
    const rowsBefore = h.rows(TOOL).length;
    h.db.prepare("INSERT INTO bans (ban_key, reason, until, created) VALUES (?, 'x', NULL, 1)").run(h.keyed.banKey(ip(4)));
    const banned = await h.submit(TOOL, { ip: ip(4), bot: false, comment: 'visit example.com now please' });
    assert.deepEqual([banned.status, banned.json.error], [403, 'banned'], 'the ban answers first, with no challenge solved');
    const noBot = await h.submit(TOOL, { ip: ip(6), bot: false });
    assert.deepEqual([noBot.status, noBot.json.error], [400, 'bot_check'], 'a clean post without a solution is a bot_check');
    const bot = await h.botFields(ip(6));
    const linky = await h.call('POST', `/api/reviews/${TOOL}`, { ip: ip(6), body: { stars: 5, browserToken: h.tokenFor('six'), comment: 'visit example.com now please', ...bot } });
    assert.deepEqual([linky.status, linky.json.error, linky.json.field], [400, 'comment_link', 'comment']);
    const again = await h.call('POST', `/api/reviews/${TOOL}`, { ip: ip(6), body: { stars: 5, browserToken: h.tokenFor('six'), comment: h.uniqueComment(), ...bot } });
    assert.equal(again.status, 200, 'the rules refused it first, so the solved challenge was never spent');
    assert.equal(h.rows(TOOL).length, rowsBefore + 1);
  });

  test('every rule error carries its field; a refused submission writes nothing', async () => {
    const rowsBefore = h.rows(TOOL).length;
    for (const [over, error, field] of [
      [{ stars: 0 }, 'stars_invalid', 'stars'],
      [{ stars: 'five' }, 'stars_invalid', 'stars'],
      [{ comment: 'short' }, 'comment_too_short', 'comment'],
      [{ comment: 'Gooooood tool, really fast' }, 'comment_repeat', 'comment'],
      [{ comment: '12345 67890 123 456 789' }, 'comment_letters', 'comment'],
      [{ comment: 'john@example.org says hi' }, 'comment_email', 'comment'],
      [{ nickname: 'x'.repeat(31).replace(/x/g, (_, i) => 'ab'[i % 2]) }, 'nickname_too_long', 'nickname'],
      [{ nickname: 'Admin' }, 'nickname_reserved', 'nickname'],
    ]) {
      const r = await h.submit(TOOL, { ip: ip(7), ...over });
      assert.deepEqual([r.status, r.json.error, r.json.field], [400, error, field], JSON.stringify(over));
    }
    assert.equal(h.rows(TOOL).length, rowsBefore);
  });

  test('a review with stars only is stored with no comment and the default nickname', async () => {
    const r = await h.submit(TOOL, { ip: ip(8), comment: undefined, nickname: undefined, stars: 2 });
    assert.deepEqual(r.json, { ok: true, replaced: false, review: { id: h.rows(TOOL).find(x => x.stars === 2).id, created: h.clock.t, stars: 2, comment: '', nickname: 'Anonymous' } });
    assert.equal(r.headers['cache-control'], 'no-store');
  });
});

describe('bans', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  test('a ban blocks the address on every tool; an expired one does not; a /64 shares its ban', async () => {
    const v6a = '2001:db8:1:2:aaaa:bbbb:cccc:1', v6b = '2001:db8:1:2:1111:2222:3333:4444';
    h.db.prepare('INSERT INTO bans (ban_key, reason, until, created) VALUES (?, ?, ?, 1)').run(h.keyed.banKey(ip(1)), 'spam', h.clock.t + DAY);
    h.db.prepare('INSERT INTO bans (ban_key, reason, until, created) VALUES (?, ?, ?, 1)').run(h.keyed.banKey(v6a), 'spam', null);
    h.db.prepare('INSERT INTO bans (ban_key, reason, until, created) VALUES (?, ?, ?, 1)').run(h.keyed.banKey(ip(2)), 'old', h.clock.t - 1);

    for (const tool of [toolId(1), toolId(2)]) {
      const r = await h.submit(tool, { ip: ip(1) });
      assert.deepEqual([r.status, r.json.error], [403, 'banned']);
    }
    assert.equal((await h.submit(TOOL, { ip: v6b })).status, 403, 'another address in the same /64');
    assert.equal((await h.submit(TOOL, { ip: ip(2) })).status, 200, 'the ban has expired');
    assert.equal((await h.submit(TOOL, { ip: ip(3) })).status, 200, 'an unrelated visitor');

    h.clock.t += DAY + 1;
    assert.equal((await h.submit(TOOL, { ip: ip(1) })).status, 200, 'a timed ban lifts by itself');
    assert.equal((await h.submit(toolId(2), { ip: v6a })).status, 403, 'a ban with no end stays');
  });
});

describe('the bot challenge route', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  test('issues a challenge for the public surfaces and nothing else', async () => {
    for (const surface of ['reviews', 'feedback']) {
      const r = await h.call('GET', `/api/bot/challenge?surface=${surface}`);
      assert.equal(r.status, 200);
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.json.surface, surface);
      assert.equal(r.json.provider, 'pow');
      assert.equal(r.json.honeypot, 'website');
      assert.equal(r.json.minFillMs, 3000);
      assert.equal(r.json.challenge.bits, 8, 'the difficulty is the admin setting');
      assert.match(r.json.stamp, /^[A-Za-z0-9_-]+$/);
    }
    for (const q of ['', '?surface=login', '?surface=nope', '?surface[]=reviews', '?surface=constructor']) {
      const r = await h.call('GET', `/api/bot/challenge${q}`);
      assert.deepEqual([r.status, r.json.error], [400, 'unknown_surface'], q);
    }
  });

  test('a bad setting, an unconfigured turnstile and a stored captcha all run pow', async () => {
    h.db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('bot_providers', ?)").run(JSON.stringify({ reviews: 'captcha', feedback: 'turnstile' }));
    for (const surface of ['reviews', 'feedback']) {
      const c = (await h.call('GET', `/api/bot/challenge?surface=${surface}`)).json;
      assert.equal(c.provider, 'pow', surface);
      assert.equal(c.challenge.a, undefined, 'no challenge ever carries its own answer');
    }
    assert.equal((await h.submit(TOOL, { ip: ip(1) })).status, 200, 'posting works through pow');
    const bot = await h.botFields(ip(2));
    const sum = await h.call('POST', `/api/reviews/${TOOL}`, { ip: ip(2), body: { stars: 5, browserToken: h.tokenFor('z'), comment: h.uniqueComment(), bg_stamp: bot.bg_stamp, ans: 7, ctoken: 'x' } });
    assert.deepEqual([sum.status, sum.json.error, sum.json.reason], [400, 'bot_check', 'missing'], 'an a+b answer is not a solution');
    h.db.prepare("UPDATE admin_settings SET value_json = 'not json' WHERE key = 'bot_providers'").run();
    assert.equal((await h.call('GET', '/api/bot/challenge?surface=reviews')).json.provider, 'pow');
  });
});

describe('without REVIEW_SECRET', () => {
  let h;
  before(async () => { h = await makeHarness({ secret: '' }); });
  after(() => h.close());

  test('reading works, writing answers 503', async () => {
    assert.equal((await h.get(TOOL)).status, 200);
    for (const r of [await h.submit(TOOL, { bot: false }), await h.report(TOOL, 1)]) {
      assert.deepEqual([r.status, r.json.error], [503, 'reviews_unavailable']);
    }
  });
});

describe('the per-address window', () => {
  let h;
  before(async () => { h = await makeHarness({ limits: { writePerMin: 3, reportsPerHour: 2 } }); });
  after(() => h.close());

  test('posts and reports over the window answer 429 rate_limited; another address is unaffected', async () => {
    const results = [];
    for (let i = 0; i < 5; i++) results.push((await h.call('POST', `/api/reviews/${TOOL}`, { ip: ip(1), body: {} })).status);
    assert.deepEqual(results, [400, 400, 400, 429, 429]);
    assert.equal((await h.call('POST', `/api/reviews/${TOOL}`, { ip: ip(1), body: {} })).json.error, 'rate_limited');
    assert.equal((await h.call('POST', `/api/reviews/${TOOL}`, { ip: ip(2), body: {} })).status, 400);
    const rep = [];
    for (let i = 0; i < 3; i++) rep.push((await h.report(TOOL, 1, { ip: ip(3) })).status);
    assert.deepEqual(rep, [404, 404, 429]);
  });
});

describe('what is stored', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  test('no address and no raw token is in any review, report or ban row; keys are hex hashes', async () => {
    const who = '203.0.113.77', v6 = '2001:db8:aa:bb:1:2:3:4', token = h.tokenFor('privacy-check');
    assert.equal((await h.submit(TOOL, { ip: who, token })).status, 200);
    assert.equal((await h.submit(TOOL, { ip: v6, token: h.tokenFor('other') })).status, 200);
    const id = h.rows(TOOL)[0].id;
    assert.equal((await h.report(TOOL, id, { ip: '192.0.2.9', body: { browserToken: h.tokenFor('reporter') } })).status, 200);
    h.db.prepare("INSERT INTO bans (ban_key, reason, created) VALUES (?, 'x', 1)").run(h.keyed.banKey(who));

    const dump = JSON.stringify([
      h.db.prepare('SELECT * FROM reviews').all(), h.db.prepare('SELECT * FROM review_reports').all(), h.db.prepare('SELECT * FROM bans').all(),
    ]);
    for (const secret of [who, v6, '192.0.2.9', '2001:db8', token, h.tokenFor('other'), h.tokenFor('reporter'), 'privacy-check']) {
      assert.ok(!dump.includes(secret), `${secret} must not be stored`);
    }
    const row = h.rows(TOOL)[0];
    for (const k of ['voter_key', 'browser_token_hash', 'ban_key', 'net_key']) assert.match(row[k], /^[0-9a-f]{64}$/, k);
    assert.equal(row.net_key, h.keyed.netKey(who));
    const rep = h.db.prepare('SELECT * FROM review_reports').get();
    assert.deepEqual([rep.ban_key, rep.net_key, rep.reporter_key], [h.keyed.banKey('192.0.2.9'), h.keyed.netKey('192.0.2.9'), h.keyed.voterKey(TOOL, '192.0.2.9')], 'the reporter is stored as keyed hashes too');
    assert.equal(row.voter_key, h.keyed.voterKey(TOOL, who));
    assert.equal(row.ban_key, h.keyed.banKey(who));
    const body = JSON.stringify((await h.get(TOOL)).json);
    for (const k of Object.values({ a: row.voter_key, b: row.ban_key, c: row.browser_token_hash })) assert.ok(!body.includes(k));
  });
});
