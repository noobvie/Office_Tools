'use strict';

// How one visitor's submissions behave against the review tables (lib/review-store.js,
// reached through the real routes): replace by address or by browser token, the two keys
// matching DIFFERENT rows, moderation surviving an edit, the 3-an-hour and 10-a-day limits,
// the same text from anyone inside 24 h, and the report threshold with its edge cases.

const { test, describe, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { makeHarness, toolId, MIN, HOUR, DAY } = require('./helpers/reviews-harness');

const X = toolId(1);
const ip = n => `198.51.${100 + n}.1`;       // one visitor per /24: the per-network caps never mix them up
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hits = (h, table, where = '1=1') => h.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;

describe('one visitor, one review per tool', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  test('the same browser token edits its review: created, keys and place in the list stay', async () => {
    const first = await h.submit(X, { ip: ip(1), stars: 5, comment: 'First version of my review text' });
    assert.deepEqual([first.status, first.json.replaced], [200, false]);
    const before = h.rows(X)[0];
    h.clock.t += 10 * MIN;
    const second = await h.submit(X, { ip: ip(1), stars: 2, comment: 'Second version, I changed my mind', nickname: 'Dan' });
    assert.deepEqual([second.status, second.json.replaced, second.json.review.id], [200, true, before.id]);
    const rows = h.rows(X);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].id, rows[0].stars, rows[0].comment, rows[0].nickname], [before.id, 2, 'Second version, I changed my mind', 'Dan']);
    assert.equal(rows[0].created, before.created, 'it keeps its place in the list');
    assert.ok(rows[0].updated > before.updated);
  });

  test('the same address with a DIFFERENT token is somebody else on a shared address: 409, nothing is overwritten', async () => {
    const t = toolId(7);
    await h.submit(t, { ip: ip(40), token: h.tokenFor('alice'), stars: 5, comment: 'Alice really likes this converter', nickname: 'Alice' });
    const before = h.rows(t);
    const bob = await h.submit(t, { ip: ip(40), token: h.tokenFor('bob'), stars: 1, comment: 'Bob thinks it is awful', nickname: 'Bob' });
    assert.deepEqual([bob.status, bob.json.error], [409, 'network_has_review']);
    assert.deepEqual(h.rows(t), before, "Alice's row is byte for byte what it was");
    const alice = await h.submit(t, { ip: ip(40), token: h.tokenFor('alice'), stars: 4, comment: 'Alice updated her opinion a little' });
    assert.deepEqual([alice.status, alice.json.replaced], [200, true]);
  });

  test('the same browser token from another address edits the same row, whose keys stay those of its creation', async () => {
    await h.submit(X, { ip: ip(2), stars: 4 });
    const old = h.rows(X).find(r => r.voter_key === h.keyed.voterKey(X, ip(2)));
    const r = await h.submit(X, { ip: ip(3), token: h.tokenFor(ip(2)), stars: 1 });
    assert.deepEqual([r.status, r.json.replaced], [200, true]);
    const row = h.rows(X).find(x => x.id === old.id);
    assert.equal(row.stars, 1);
    assert.deepEqual([row.voter_key, row.ban_key, row.net_key], [old.voter_key, old.ban_key, old.net_key], 'an edit re-keys nothing');
    assert.equal(row.net_key, h.keyed.netKey(ip(2)));
    assert.equal(hits(h, 'reviews', `tool_id = '${X}' AND voter_key = '${h.keyed.voterKey(X, ip(3))}'`), 0);
  });

  test('the same address and token on another tool is a separate review', async () => {
    await h.submit(toolId(2), { ip: ip(4), stars: 3 });
    await h.submit(toolId(3), { ip: ip(4), stars: 4 });
    assert.equal(h.rows(toolId(2)).length, 1);
    assert.equal(h.rows(toolId(3)).length, 1);
    assert.notEqual(h.rows(toolId(2))[0].voter_key, h.rows(toolId(3))[0].voter_key, 'the voter key is per tool');
  });

  test('the browser token is matched as a hash and only inside its own tool', async () => {
    const tok = h.tokenFor('shared-token');
    await h.submit(toolId(4), { ip: ip(5), token: tok });
    const r = await h.submit(toolId(5), { ip: ip(6), token: tok });
    assert.equal(r.json.replaced, false);
    assert.equal(h.rows(toolId(4)).length, 1);
  });

  test('an edit leaves the owner reply alone', async () => {
    const t = toolId(6);
    await h.submit(t, { ip: ip(7) });
    h.db.prepare("UPDATE reviews SET owner_reply = 'Thank you!' WHERE tool_id = ?").run(t);
    await h.submit(t, { ip: ip(7), stars: 1 });
    assert.equal(h.rows(t)[0].owner_reply, 'Thank you!');
  });
});

describe("two people, one shared address: nobody's review is overwritten or merged away", () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  beforeEach(() => { h.clock.t += 2 * HOUR; });       // a fresh hour: the two keep their posting quota
  const ALICE = { ip: ip(10), token: 'tok-alice-browser'.padEnd(24, 'x') };       // on the shared address
  const BOB_HOME = { ip: ip(11), token: 'tok-bob-browser'.padEnd(24, 'x') };
  const BOB_AT_SHARED = { ip: ALICE.ip, token: BOB_HOME.token };

  test("Bob has a review from home, then posts from the address Alice used: his own row is edited, Alice's stays", async () => {
    const t = toolId(1);
    assert.equal((await h.submit(t, { ...ALICE, stars: 5, comment: "Alice's own text about the tool" })).status, 200);
    assert.equal((await h.submit(t, { ...BOB_HOME, stars: 3, comment: "Bob's own text about the tool" })).status, 200);
    const [a, b] = h.rows(t);
    const r = await h.submit(t, { ...BOB_AT_SHARED, stars: 1, comment: 'Bob changed his text at the shared address' });
    assert.deepEqual([r.status, r.json.replaced, r.json.review.id], [200, true, b.id]);
    const rows = h.rows(t);
    assert.equal(rows.length, 2, 'both reviews exist');
    assert.deepEqual([rows[0].id, rows[0].comment, rows[0].stars, rows[0].browser_token_hash], [a.id, a.comment, 5, a.browser_token_hash]);
    assert.deepEqual([rows[1].id, rows[1].stars], [b.id, 1]);
    assert.equal(rows[1].voter_key, b.voter_key, "Bob's row still carries the address it was written from");
  });

  test("Alice's token from Bob's address edits Alice's row only", async () => {
    const t = toolId(2);
    await h.submit(t, { ...ALICE });
    await h.submit(t, { ...BOB_HOME });
    const [a, b] = h.rows(t);
    const r = await h.submit(t, { ip: BOB_HOME.ip, token: ALICE.token, stars: 2 });
    assert.deepEqual([r.status, r.json.replaced, r.json.review.id], [200, true, a.id]);
    assert.deepEqual(h.rows(t).map(x => [x.id, x.stars]), [[a.id, 2], [b.id, b.stars]]);
  });

  test('a stranger on either address with a fresh token is refused, never merged into either row', async () => {
    const t = toolId(3);
    await h.submit(t, { ...ALICE });
    await h.submit(t, { ...BOB_HOME });
    const before = JSON.stringify(h.rows(t));
    for (const who of [ALICE, BOB_HOME]) {
      const r = await h.submit(t, { ip: who.ip, token: h.tokenFor(`stranger-${who.ip}`) });
      assert.deepEqual([r.status, r.json.error], [409, 'network_has_review']);
    }
    assert.equal(JSON.stringify(h.rows(t)), before);
  });

  test('a deleted review blocks its author by token or by address, and changes nothing', async () => {
    const t = toolId(4);
    await h.submit(t, { ...ALICE });
    h.db.prepare("UPDATE reviews SET status = 'deleted'").run();
    const before = JSON.stringify(h.rows(t));
    for (const who of [ALICE, { ip: ALICE.ip, token: h.tokenFor('new') }, { ip: ip(12), token: ALICE.token }]) {
      const r = await h.submit(t, who);
      assert.deepEqual([r.status, r.json.error], [403, 'review_removed']);
    }
    assert.equal(JSON.stringify(h.rows(t)), before);
  });

  test('a hidden review stays hidden and counts as taken for the address', async () => {
    const t = toolId(5);
    await h.submit(t, { ...ALICE });
    h.db.prepare("UPDATE reviews SET status = 'hidden'").run();
    assert.equal((await h.submit(t, { ...ALICE, stars: 1 })).status, 200);
    assert.deepEqual(h.rows(t).map(x => x.status), ['hidden']);
    assert.equal((await h.submit(t, { ip: ALICE.ip, token: h.tokenFor('other') })).status, 409);
  });
});

describe('moderation survives an edit', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  test('a hidden review stays hidden and the author gets the same answer as for a visible one', async () => {
    const t = toolId(1);
    const visible = await h.submit(t, { ip: ip(1), stars: 5 });
    h.db.prepare("UPDATE reviews SET status = 'hidden'").run();
    const edited = await h.submit(t, { ip: ip(1), stars: 1, comment: 'A completely different text this time' });
    assert.deepEqual([edited.status, edited.json.ok, edited.json.replaced], [200, true, true]);
    assert.deepEqual(Object.keys(edited.json).sort(), Object.keys(visible.json).sort());
    assert.deepEqual([h.rows(t)[0].status, h.rows(t)[0].stars], ['hidden', 1]);
    assert.equal((await h.get(t)).json.items.length, 0);
  });

  test('a deleted review blocks its author from posting a fresh one to that tool', async () => {
    const t = toolId(2);
    await h.submit(t, { ip: ip(2) });
    h.db.prepare("UPDATE reviews SET status = 'deleted'").run();
    for (const who of [{ ip: ip(2) }, { ip: ip(3), token: h.tokenFor(ip(2)) }]) {
      const r = await h.submit(t, who);
      assert.deepEqual([r.status, r.json.error], [403, 'review_removed']);
    }
    assert.equal(h.rows(t).length, 1);
    assert.equal((await h.submit(toolId(3), { ip: ip(2) })).status, 200, 'other tools are not affected');
  });

  test('changing the comment clears its reports; changing only the stars keeps them', async () => {
    const t = toolId(4), text = 'Text that some visitors reported';
    await h.submit(t, { ip: ip(4), comment: text });
    const id = h.rows(t)[0].id;
    for (const n of [60, 61]) assert.equal((await h.report(t, id, { ip: ip(n) })).status, 200);
    assert.equal(h.rows(t)[0].report_count, 2);
    await h.submit(t, { ip: ip(4), comment: text, stars: 2 });
    assert.equal(h.rows(t)[0].report_count, 2, 'same text, same reports');
    await h.submit(t, { ip: ip(4), comment: 'Now a different text for the review' });
    assert.deepEqual([h.rows(t)[0].report_count, hits(h, 'review_reports', `review_id = ${id}`)], [0, 0]);
  });
});

describe('posting limits', () => {
  let h;
  before(async () => { h = await makeHarness({ tools: 14 }); });
  after(() => h.close());

  test('3 an hour per visitor: the fourth is 429 with a Retry-After; edits and other visitors are not counted', async () => {
    const me = { ip: ip(1), token: h.tokenFor('limit-me') };
    for (let i = 1; i <= 3; i++) assert.equal((await h.submit(toolId(i), me)).status, 200);
    const refused = await h.submit(toolId(4), me);
    assert.deepEqual([refused.status, refused.json.error], [429, 'rate_hour']);
    const oldest = Math.min(...[1, 2, 3].map(i => h.rows(toolId(i)).find(r => r.ban_key === h.keyed.banKey(me.ip)).updated));
    assert.equal(refused.headers['retry-after'], String(Math.ceil((oldest + HOUR - h.clock.t) / 1000)));
    assert.equal(h.rows(toolId(4)).length, 0);

    assert.equal((await h.submit(toolId(2), { ...me, stars: 1 })).json.replaced, true, 'an edit is not a fourth review');
    assert.equal((await h.submit(toolId(4), { ip: ip(1), token: h.tokenFor('new-browser') })).status, 429, 'a new token does not reset the address');
    assert.equal((await h.submit(toolId(4), { ip: ip(2), token: me.token })).status, 429, 'a new address does not reset the token');
    assert.equal((await h.submit(toolId(4), { ip: ip(3), token: h.tokenFor('someone-else') })).status, 200, 'another visitor');

    h.clock.t = oldest + HOUR + 1000;
    assert.equal((await h.submit(toolId(4), me)).status, 200, 'an hour later');
  });

  test('10 a day per visitor, spread so that the hourly limit never bites', async () => {
    const me = { ip: ip(20), token: h.tokenFor('day-limit') };
    const t = tool => toolId(tool);
    const sharedHour = [];
    for (let i = 1; i <= 10; i++) {
      h.clock.t += 25 * MIN;
      const r = await h.submit(t(i), me);
      sharedHour.push(r.status);
    }
    assert.deepEqual(sharedHour, Array(10).fill(200));
    h.clock.t += 25 * MIN;
    const refused = await h.submit(t(11), me);
    assert.deepEqual([refused.status, refused.json.error], [429, 'rate_day']);
    const first = h.rows(t(1)).find(r => r.ban_key === h.keyed.banKey(me.ip)).updated;
    assert.equal(refused.headers['retry-after'], String(Math.ceil((first + DAY - h.clock.t) / 1000)));
    assert.equal((await h.submit(t(5), { ...me, stars: 2 })).json.replaced, true, 'editing is still fine');

    h.clock.t = first + DAY + 10_000;
    assert.equal((await h.submit(t(11), me)).status, 200, 'the oldest has left the 24 h window');
  });
});

describe('the same text from anyone inside 24 hours', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  const TEXT = 'Really clear results and a very fast page';

  test('another visitor, even with different case, spacing and punctuation, is refused', async () => {
    assert.equal((await h.submit(toolId(1), { ip: ip(1), comment: TEXT })).status, 200);
    for (const [tool, comment] of [
      [toolId(1), 'REALLY clear results, and a very fast page!!'],
      [toolId(2), '  really   clear results and a very fast page  '],
    ]) {
      const r = await h.submit(tool, { ip: ip(2), comment });
      assert.deepEqual([r.status, r.json.error], [409, 'duplicate_text'], comment);
    }
    assert.equal(h.rows(toolId(2)).length, 0);
  });

  test('the visitor who wrote it may edit that review without changing the text, but not reuse it elsewhere', async () => {
    const edit = await h.submit(toolId(1), { ip: ip(1), comment: TEXT, stars: 2 });
    assert.deepEqual([edit.status, edit.json.replaced], [200, true]);
    const elsewhere = await h.submit(toolId(3), { ip: ip(1), comment: TEXT });
    assert.deepEqual([elsewhere.status, elsewhere.json.error], [409, 'duplicate_text']);
  });

  test('a hidden or deleted review still blocks its text', async () => {
    for (const status of ['hidden', 'deleted']) {
      h.db.prepare('UPDATE reviews SET status = ? WHERE tool_id = ?').run(status, toolId(1));
      assert.equal((await h.submit(toolId(4), { ip: ip(3), comment: TEXT })).status, 409, status);
    }
  });

  test('after 24 hours the text is free again; reviews without a comment never collide', async () => {
    h.clock.t += DAY + 1000;
    assert.equal((await h.submit(toolId(5), { ip: ip(4), comment: TEXT })).status, 200);
    for (const n of [5, 6, 7]) assert.equal((await h.submit(toolId(n), { ip: ip(n * 10), comment: undefined })).status, 200);
  });

  test('an edit that changes the text is held to the same rule', async () => {
    await h.submit(toolId(8), { ip: ip(8), comment: 'My own first text about this tool' });
    await h.submit(toolId(9), { ip: ip(9), comment: 'Somebody else wrote this other text' });
    const r = await h.submit(toolId(8), { ip: ip(8), comment: 'Somebody else wrote this other text' });
    assert.deepEqual([r.status, r.json.error], [409, 'duplicate_text']);
    assert.equal(h.rows(toolId(8))[0].comment, 'My own first text about this tool');
  });
});

describe('reports', () => {
  let h;
  before(async () => { h = await makeHarness(); });
  after(() => h.close());

  let nextAuthor = 60;   // a new author per review keeps every one under the posting limits
  async function review(tool, who = nextAuthor++, over = {}) {
    assert.equal((await h.submit(tool, { ip: ip(who), ...over })).status, 200);
    return { ...h.rows(tool).find(r => r.voter_key === h.keyed.voterKey(tool, ip(who))), ip: ip(who) };
  }

  test('three distinct reporters hide a review; nothing in the answers says so', async () => {
    const t = toolId(1);
    const r = await review(t);
    const answers = [];
    for (const n of [101, 102, 103]) answers.push(await h.report(t, r.id, { ip: ip(n) }));
    assert.deepEqual(answers.map(a => [a.status, a.json]), [[200, { ok: true }], [200, { ok: true }], [200, { ok: true }]]);
    assert.deepEqual([h.rows(t)[0].status, h.rows(t)[0].report_count], ['hidden', 3]);
    assert.equal((await h.get(t)).json.items.length, 0);
    assert.equal(h.rows(t)[0].updated, r.updated, 'a report is not a write by the author');
  });

  test('two reports leave it visible; a repeat from one reporter does not count', async () => {
    const t = toolId(2);
    const r = await review(t);
    assert.deepEqual((await h.report(t, r.id, { ip: ip(101) })).json, { ok: true });
    assert.deepEqual((await h.report(t, r.id, { ip: ip(101), body: { browserToken: h.tokenFor('another') } })).json, { ok: true, duplicate: true });
    for (let i = 0; i < 3; i++) await h.report(t, r.id, { ip: ip(101) });
    assert.deepEqual((await h.report(t, r.id, { ip: ip(102) })).json, { ok: true });
    assert.deepEqual([h.rows(t)[0].status, h.rows(t)[0].report_count], ['visible', 2]);
    assert.equal(hits(h, 'review_reports', `review_id = ${r.id}`), 2);
    assert.equal((await h.get(t)).json.items.length, 1);
  });

  test('reporting your own review is refused, by address or by browser token', async () => {
    const t = toolId(3);
    const r = await review(t, 1, { token: h.tokenFor('author-browser') });
    const byIp = await h.report(t, r.id, { ip: r.ip });
    assert.deepEqual([byIp.status, byIp.json.error], [403, 'own_review']);
    const byToken = await h.report(t, r.id, { ip: ip(150), body: { browserToken: h.tokenFor('author-browser') } });
    assert.deepEqual([byToken.status, byToken.json.error], [403, 'own_review']);
    assert.equal(hits(h, 'review_reports', `review_id = ${r.id}`), 0);
    assert.equal(h.rows(t)[0].report_count, 0);
  });

  test('a review that is already hidden, or deleted, cannot be reported: 404 and no new row', async () => {
    const t = toolId(4);
    const r = await review(t);
    for (const n of [101, 102, 103]) await h.report(t, r.id, { ip: ip(n) });
    const fourth = await h.report(t, r.id, { ip: ip(104) });
    assert.deepEqual([fourth.status, fourth.json.error], [404, 'not_found']);
    assert.deepEqual([hits(h, 'review_reports', `review_id = ${r.id}`), h.rows(t)[0].report_count], [3, 3]);

    for (const status of ['hidden', 'deleted']) {
      h.db.prepare('UPDATE reviews SET status = ?, report_count = 0').run(status);
      h.db.prepare('DELETE FROM review_reports').run();
      const x = await h.report(t, r.id, { ip: ip(105) });
      assert.deepEqual([x.status, x.json.error], [404, 'not_found'], status);
      assert.equal(hits(h, 'review_reports'), 0, status);
    }
  });

  test('the id must belong to the tool in the path, and be a plain number', async () => {
    const r = await review(toolId(5));
    await review(toolId(6));
    for (const [tool, id] of [[toolId(6), r.id], [toolId(5), 999999], [toolId(5), 'abc'], [toolId(5), `${r.id}.5`], [toolId(5), `-${r.id}`], [toolId(5), `${r.id}e0`], [toolId(5), '9'.repeat(30)]]) {
      const x = await h.report(tool, id, { ip: ip(110) });
      assert.deepEqual([x.status, x.json.error], [404, 'not_found'], `${tool}/${id}`);
    }
    assert.equal(hits(h, 'review_reports', `review_id = ${r.id}`), 0);
  });

  test('a banned address cannot report; a bad token is a 400; nothing is written', async () => {
    const t = toolId(7);
    const r = await review(t);
    h.db.prepare("INSERT INTO bans (ban_key, reason, until, created) VALUES (?, 'x', NULL, 1)").run(h.keyed.banKey(ip(120)));
    const banned = await h.report(t, r.id, { ip: ip(120) });
    assert.deepEqual([banned.status, banned.json.error], [403, 'banned']);
    for (const token of ['short', 12345, null, 'bad token with spaces and more']) {
      const x = await h.report(t, r.id, { ip: ip(121), body: { browserToken: token } });
      assert.deepEqual([x.status, x.json.error], [400, 'bad_token'], String(token));
    }
    assert.equal(hits(h, 'review_reports', `review_id = ${r.id}`), 0);
  });

  test('a hidden review stays hidden when its author edits it, until a moderator acts', async () => {
    const t = toolId(8);
    const r = await review(t);
    for (const n of [101, 102, 103]) await h.report(t, r.id, { ip: ip(n) });
    await h.submit(t, { ip: r.ip, comment: 'Edited text after the reports came in' });
    assert.deepEqual([h.rows(t)[0].status, h.rows(t)[0].report_count], ['hidden', 0]);
    assert.equal((await h.get(t)).json.items.length, 0);
  });

  test('reports on different tools by one reporter are independent', async () => {
    const a = await review(toolId(9)), b = await review(toolId(10));
    assert.equal((await h.report(toolId(9), a.id, { ip: ip(130) })).status, 200);
    assert.equal((await h.report(toolId(10), b.id, { ip: ip(130) })).status, 200);
    assert.equal(hits(h, 'review_reports', `review_id IN (${a.id}, ${b.id})`), 2);
  });
});
