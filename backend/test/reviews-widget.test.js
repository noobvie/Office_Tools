'use strict';

// js/reviews.js (the public widget) with its helper scripts (reviews-ld.js, reviews-guard.js,
// reviews-form.js), run in a vm against the small fake DOM of test/helpers/fake-dom.js. The real
// network path, the Web Worker and the layout are exercised in a real browser instead (see the Status
// entry); what is pinned here is what must never regress: nothing is drawn when the backend cannot serve
// reviews or the page is not a tool of its own, visitor text is only ever text, the visitor's own review
// is matched by id (and forgotten once the server no longer lists it), a report carries a bot-check
// solution, and the structured data follows the rules (>= 5 ratings, the numbers on the page, "<" escaped).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makePage, tick, APP_BLOCK } = require('./helpers/fake-dom');

const ROOT = path.join(__dirname, '..', '..');
const SRC = fs.readFileSync(path.join(ROOT, 'js', 'reviews.js'), 'utf8');

const item = (id, over = {}) => ({ id, nickname: `Visitor ${id}`, stars: 4, comment: `A comment that is long enough, number ${id}.`, owner_reply: '', created: 1_800_000_000_000, ...over });
const payload = ({ count = 3, avg = 4.2, items = [item(1), item(2), item(3)], pages = 1, page = 1 } = {}) => ({
  summary: count >= 5 ? { avg, count, dist: { 1: 0, 2: 1, 3: 1, 4: 2, 5: count - 4 } } : null,
  items, page, pages, total: count,
});
const ok = body => ({ status: 200, body });
const CHALLENGE = { provider: 'pow', stamp: 'stamp-1', honeypot: 'website', minFillMs: 0, challenge: { token: 'tok-1', bits: 8 } };

/** The default backend: the review list, and a pow challenge for the bot check. */
const backend = (list = payload()) => async url => (/\/api\/bot\/challenge/.test(url) ? ok(CHALLENGE) : ok(typeof list === 'function' ? list(url) : list));

/** Run the widget on a page; resolves once its first load has settled. */
async function boot(opts = {}) {
  const page = makePage({ fetchImpl: backend(), ...opts });
  page.run(SRC);
  await tick(60);
  return { ...page, section: page.body.querySelector('section.otr') };
}
const ldOf = page => page.head.querySelectorAll('script[type="application/ld+json"]');

describe('js/reviews.js: when nothing is drawn', () => {
  test('not on a tool page, and not for a tool missing from OT_TOOLS (a draft)', async () => {
    for (const o of [{ pathname: '/' }, { pathname: '/pages/privacy.html' }, { pathname: '/tools/secret-draft/', tools: [{ path: 'alpha', name: 'A' }] }]) {
      const p = await boot(o);
      assert.equal(p.fetchLog.length, 0, JSON.stringify(o));
      assert.equal(p.section, null);
    }
  });

  test('backend down, 404 (paused, hidden or unknown tool) or garbage: no section, no ld+json change, no error', async () => {
    for (const fetchImpl of [async () => { throw new Error('offline'); }, async () => ({ status: 404, body: { error: 'unknown_tool' } }),
      async () => ({ status: 503, body: {} }), async () => ok('not an object'), async () => ok({ items: 'x' })]) {
      const p = await boot({ fetchImpl, ld: [{ '@type': 'SoftwareApplication', name: 'Alpha' }] });
      assert.equal(p.section, null);
      assert.equal(ldOf(p).length, 1);
      assert.equal(JSON.parse(ldOf(p)[0].textContent).aggregateRating, undefined);
    }
  });

  test('a page that declares no application of its own (a list of other tools) gets no widget and no markup', async () => {
    for (const ld of [[], [{ '@type': 'BreadcrumbList', itemListElement: [] }], ['not json at all {']]) {
      const p = await boot({ ld, fetchImpl: backend(payload({ count: 12 })) });
      assert.equal(p.section, null);
      assert.equal(ldOf(p).length, ld.length, 'no block was added');
      assert.ok(ldOf(p).every(s => !s.textContent.includes('aggregateRating')));
    }
  });
});

describe('js/reviews.js: the list', () => {
  test('goes before the keyword footer (after the tool), with the summary note below 5 ratings', async () => {
    const p = await boot();
    assert.ok(p.section);
    assert.equal(p.section.id, 'ot-reviews');
    const kids = p.main.children;
    assert.equal(kids[kids.indexOf(p.section) + 1], p.tags);
    assert.ok(kids.indexOf(p.section) > kids.indexOf(p.about));
    assert.match(p.section.querySelector('.otr-note').textContent, /3 ratings so far.*shown once a tool has 5 ratings/);
    assert.equal(p.section.querySelectorAll('li').length, 3);
  });

  test('with "Related tools" on the page the reviews sit right before it, next to their tool', async () => {
    const p = await boot({ related: true });
    const kids = p.main.children;
    const rel = kids.find(k => k.id === 'related-tools');
    assert.equal(kids[kids.indexOf(p.section) + 1], rel);
    assert.ok(kids.indexOf(rel) < kids.indexOf(p.tags));
  });

  test('everything a visitor wrote is text: markup in a nickname, comment or reply stays literal', async () => {
    const evil = '</script><script>alert(1)</script><img src=x onerror=alert(1)>';
    const p = await boot({ fetchImpl: backend(payload({ items: [item(7, { nickname: evil, comment: evil, owner_reply: evil })] })) });
    const li = p.section.querySelector('li');
    assert.ok(li.textContent.includes(evil));
    assert.equal(li.querySelectorAll('img').length + li.querySelectorAll('script').length, 0);
    assert.equal(li.querySelectorAll('.otr-reply').length, 1);
    assert.match(li.querySelector('.otr-reply').textContent, /Reply from the site owner/);
  });

  test('with 5 or more ratings the average, the count and five bars are drawn', async () => {
    const p = await boot({ fetchImpl: backend(payload({ count: 12, avg: 4.3 })) });
    assert.equal(p.section.querySelector('.otr-avg').textContent, '4.3');
    assert.match(p.section.querySelector('.otr-count').textContent, /^12 ratings$/);
    assert.equal(p.section.querySelectorAll('.otr-bar').length, 5);
    assert.equal(p.section.querySelectorAll('.otr-bar-n').map(e => e.textContent).join(','), '8,2,1,1,0');
    assert.equal(p.section.querySelector('.otr-stars-static').attrs['aria-label'], '4.3 out of 5 stars');
  });

  test('paging asks the server for the next page', async () => {
    const p = await boot({ fetchImpl: backend(payload({ count: 25, pages: 3 })) });
    const next = p.section.querySelectorAll('button').find(b => b.textContent === 'Next');
    assert.ok(next && !next.disabled);
    await next.listeners.click[0]();
    await tick();
    assert.match(p.fetchLog.at(-1).url, /\/api\/reviews\/alpha\?page=2$/);
  });

  test('a page without config.js (46 client-only tools) asks the same-origin /tools-api, never localhost', async () => {
    const p = await boot({ config: false });
    assert.ok(p.section, 'drawn');
    assert.match(p.fetchLog[0].url, /^https:\/\/tools\.example\/tools-api\/api\/reviews\/alpha\?page=1$/);
    assert.ok(p.fetchLog.every(c => !c.url.includes('localhost')));
    assert.ok(p.head.querySelectorAll('script').every(s => !/config\.js/.test(s.src || '')), 'it no longer loads config.js itself');
  });
});

describe('js/reviews.js: the visitor\'s own review', () => {
  const NOW = Date.now();
  const own = (over = {}) => ({ id: 2, created: 1_800_000_000_000, savedAt: NOW, stars: 4, comment: 'A comment that is long enough, number 2.', nickname: 'Visitor 2', ...over });
  const stored = o => ({ storage: { 'ot-review:alpha': JSON.stringify(o) } });

  test('it is drawn from memory and left out of the list by its id', async () => {
    const p = await boot(stored(own()));
    assert.match(p.section.querySelector('.otr-mine').textContent, /Your review/);
    assert.equal(p.section.querySelectorAll('li').length, 2);
    assert.ok(!p.section.querySelector('.otr-list').textContent.includes('number 2.'));
  });

  test('another visitor\'s review that looks just like it (same stars, nickname, text) is still listed', async () => {
    const twin = { stars: 5, nickname: 'Anonymous', comment: '' };
    const items = [item(1, twin), item(2, twin), item(3, twin)];
    const p = await boot({ ...stored(own({ id: 2, ...twin })), fetchImpl: backend(payload({ items })) });
    assert.equal(p.section.querySelectorAll('li').length, 2, 'only id 2 is hidden');
  });

  test('a review the server no longer lists is forgotten once the list could have shown it', async () => {
    const old = own({ id: 99, savedAt: NOW - 5 * 60_000 });
    const p = await boot(stored(old));                          // page 1 is the whole list and has no id 99
    assert.equal(p.section.querySelector('.otr-mine'), null);
    assert.equal(p.store.get('ot-review:alpha'), '');
    assert.equal(p.section.querySelectorAll('li').length, 3);
  });

  test('a fresh save, or a review that belongs on a later page, is kept', async () => {
    const fresh = await boot(stored(own({ id: 99 })));
    assert.ok(fresh.section.querySelector('.otr-mine'), 'saved a moment ago: the 60 s list may predate it');
    const oldest = payload({ count: 25, pages: 3, items: Array.from({ length: 10 }, (_, i) => item(100 - i, { created: 1_800_000_000_000 + (10 - i) * 1000 })) });
    const later = await boot({ ...stored(own({ id: 5, created: 1_700_000_000_000, savedAt: NOW - 5 * 60_000 })), fetchImpl: backend(oldest) });
    assert.ok(later.section.querySelector('.otr-mine'), 'older than everything on page 1: it is on another page');
    const above = await boot({ ...stored(own({ id: 5, created: 1_800_000_099_000, savedAt: NOW - 5 * 60_000 })), fetchImpl: backend(oldest) });
    assert.equal(above.section.querySelector('.otr-mine'), null, 'newer than page 1\'s last row yet not listed: gone');
  });
});

describe('js/reviews.js: reports', () => {
  test('a report solves the bot check first, then goes out with it and the browser token; the button remembers', async () => {
    const p = await boot();
    const btn = p.section.querySelector('li').querySelector('button');
    assert.equal(btn.textContent, 'Report');
    await btn.listeners.click[0]();
    assert.equal(btn.textContent, 'Reported. Thank you.');
    const urls = p.fetchLog.map(c => c.url);
    assert.ok(urls.some(u => /\/api\/bot\/challenge\?surface=reviews$/.test(u)), 'a challenge was fetched');
    const call = p.fetchLog.at(-1);
    assert.match(call.url, /\/api\/reviews\/alpha\/1\/report$/);
    const body = JSON.parse(call.init.body);
    assert.deepEqual([body.bg_stamp, body.pow_token, body.pow_solution, body.website], ['stamp-1', 'tok-1', '12345', '']);
    assert.match(body.browserToken, /^[A-Za-z0-9_-]{22,64}$/);
    assert.equal(p.store.get('ot-review-token'), body.browserToken);
    assert.equal(p.store.get('ot-review-reported:alpha'), '[1]');
  });

  test('a page view alone fetches no challenge: the check starts on the click', async () => {
    const p = await boot();
    assert.ok(p.fetchLog.every(c => !/bot\/challenge/.test(c.url)));
  });

  test('a report the server refuses says why, and an unreachable check can be retried', async () => {
    const refuse = (status, error) => async url => (/bot\/challenge/.test(url) ? ok(CHALLENGE) : /\/report$/.test(url) ? { status, body: { error } } : ok(payload()));
    const own = await boot({ fetchImpl: refuse(403, 'own_review') });
    const b1 = own.section.querySelector('li').querySelector('button');
    await b1.listeners.click[0]();
    assert.deepEqual([b1.textContent, b1.disabled], ['This is your own review.', true]);
    const limited = await boot({ fetchImpl: refuse(429, 'rate_limited') });
    const b2 = limited.section.querySelector('li').querySelector('button');
    await b2.listeners.click[0]();
    assert.deepEqual([b2.textContent, b2.disabled], ['Too many reports. Please try again later.', false]);
    const noCheck = await boot({ fetchImpl: async url => (/bot\/challenge/.test(url) ? { status: 503, body: {} } : ok(payload())) });
    const b3 = noCheck.section.querySelector('li').querySelector('button');
    await b3.listeners.click[0]();
    assert.deepEqual([b3.textContent, b3.disabled], ['The security check could not run. Please try again.', false]);
    assert.ok(noCheck.fetchLog.every(c => !/\/report$/.test(c.url)), 'nothing was sent without a check');
  });
});

describe('js/reviews.js: aggregateRating in the ld+json', () => {
  const app = APP_BLOCK;
  const many = { fetchImpl: backend(payload({ count: 12, avg: 4.3 })) };

  test('below 5 ratings nothing is marked up', async () => {
    const p = await boot({ ld: [app] });
    assert.equal(JSON.parse(ldOf(p)[0].textContent).aggregateRating, undefined);
    assert.equal(ldOf(p).length, 1);
  });

  test('at 5 or more it is merged into the page\'s own SoftwareApplication, with the numbers the page shows', async () => {
    const p = await boot({ ...many, ld: [app] });
    assert.equal(ldOf(p).length, 1, 'merged, not added');
    const j = JSON.parse(ldOf(p)[0].textContent);
    assert.deepEqual(j.aggregateRating, { '@type': 'AggregateRating', ratingValue: 4.3, ratingCount: 12, bestRating: 5, worstRating: 1 });
    assert.equal(j.name, 'Alpha Tool');
    assert.equal(j.url, app.url);
    assert.equal(p.section.querySelector('.otr-avg').textContent, '4.3');
  });

  test('it finds the application inside an array and in an @graph, and leaves the other entries alone', async () => {
    const crumbs = { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [] };
    const p = await boot({ ...many, ld: [[crumbs, app]] });
    const arr = JSON.parse(ldOf(p)[0].textContent);
    assert.equal(arr[0].aggregateRating, undefined);
    assert.equal(arr[1].aggregateRating.ratingCount, 12);
    const g = await boot({ ...many, ld: [{ '@context': 'https://schema.org', '@graph': [crumbs, { ...app, '@type': ['WebApplication', 'Thing'] }] }] });
    assert.equal(JSON.parse(ldOf(g)[0].textContent)['@graph'][1].aggregateRating.ratingValue, 4.3);
  });

  test('"<" never survives in the rewritten block, and the page\'s other scripts are not touched', async () => {
    const p = await boot({ ...many, ld: [{ '@type': 'FAQPage', mainEntity: [] }, { ...app, name: 'A</script><script>alert(1)</script>' }] });
    assert.ok(!ldOf(p)[1].textContent.includes('<'), 'no raw < inside the script text');
    assert.equal(JSON.parse(ldOf(p)[1].textContent).name, 'A</script><script>alert(1)</script>');
    assert.equal(ldOf(p)[0].textContent, '{"@type":"FAQPage","mainEntity":[]}');
    assert.equal(ldOf(p).length, 2);
  });

  test('the markup goes away again when moderation takes the tool under 5 ratings during the visit', async () => {
    let list = payload({ count: 25, avg: 4.3, pages: 3 });
    const p = await boot({ fetchImpl: backend(() => list), ld: [app] });
    assert.equal(JSON.parse(ldOf(p)[0].textContent).aggregateRating.ratingCount, 25);
    list = payload({ count: 3, pages: 1 });
    const next = p.section.querySelectorAll('button').find(b => b.textContent === 'Next');
    await next.listeners.click[0]();
    await tick();
    assert.equal(JSON.parse(ldOf(p)[0].textContent).aggregateRating, undefined);
    assert.equal(JSON.parse(ldOf(p)[0].textContent).name, 'Alpha Tool', 'the rest of the block is untouched');
    assert.match(p.section.querySelector('.otr-note').textContent, /3 ratings so far/);
  });

  test('running the widget again updates the number instead of adding another block', async () => {
    const p = await boot({ ...many, ld: [app] });
    p.run(SRC);
    await tick(60);
    assert.equal(ldOf(p).length, 1);
    assert.equal(JSON.parse(ldOf(p)[0].textContent).aggregateRating.ratingCount, 12);
  });
});

describe('js/reviews*.js: source rules', () => {
  const files = ['reviews.js', 'reviews-form.js', 'reviews-guard.js', 'reviews-ld.js'];

  test('no string-built markup anywhere in the widget or its helpers', () => {
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, 'js', f), 'utf8');
      assert.doesNotMatch(src, /\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, f);
    }
  });

  test('every file stays under the size aim', () => {
    for (const f of files) assert.ok(fs.readFileSync(path.join(ROOT, 'js', f), 'utf8').split('\n').length <= 300, f);
  });

  test('the public and the admin proof-of-work workers are the same file', () => {
    assert.equal(fs.readFileSync(path.join(ROOT, 'js', 'pow-worker.js'), 'utf8'), fs.readFileSync(path.join(ROOT, 'admin', 'js', 'pow-worker.js'), 'utf8'));
  });
});
