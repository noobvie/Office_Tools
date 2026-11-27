'use strict';

// The browser code that ships with the admin and the public tool-state feature, tested
// without a browser: the proof-of-work worker against node's crypto, the DOM helper's
// refusals, the login-asset list against the files the login page really loads,
// check-tools' admin rules on a fixture, and js/tool-state.js against a small fake DOM.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const ADMIN = path.join(ROOT, 'admin');
const { LOGIN_ASSETS } = require('../admin/routes/gate');
const { hashSolution, leadingZeroBits, solve: refSolve } = require('../lib/bot-guard/pow');

const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const { otApiBaseSource } = require('./helpers/api-base');

describe('admin/js/pow-worker.js', () => {
  function load() {
    const posted = [];
    const ctx = { self: { postMessage: m => posted.push(m) }, TextEncoder, Uint8Array, Uint32Array, Int32Array, Math, String, Number };
    vm.createContext(ctx);
    vm.runInContext(read('admin', 'js', 'pow-worker.js'), ctx);
    return { ctx, posted, solve: vm.runInContext('solve', ctx) };
  }
  const TOKEN = '1800000300000.12.AbCdEfGhIjKlMnOp.' + 'q'.repeat(43);

  test('finds the same smallest counter as the server-side solver, and the hash meets the target', () => {
    const { solve } = load();
    for (const bits of [8, 12, 16]) {
      const sol = solve(TOKEN, bits);
      assert.equal(sol, refSolve(TOKEN, bits), `bits ${bits}`);
      assert.ok(leadingZeroBits(hashSolution(TOKEN, sol)) >= bits);
    }
  });

  test('its SHA-256 agrees with node on messages that cross block boundaries', () => {
    const { ctx } = load();
    const firstWord = vm.runInContext('(function (s) { const b = new Uint8Array(256); const e = new TextEncoder().encode(s); b.set(e); return firstWord(b, e.length); })', ctx);
    const crypto = require('crypto');
    for (const n of [0, 1, 54, 55, 56, 63, 64, 65, 119, 120, 127]) {
      const msg = 'x'.repeat(n);
      assert.equal(firstWord(msg), crypto.createHash('sha256').update(msg).digest().readUInt32BE(0), `length ${n}`);
    }
  });

  test('answers a message with the solution, and refuses a bad challenge', () => {
    const { ctx, posted } = load();
    ctx.self.onmessage({ data: { token: TOKEN, bits: 9 } });
    assert.equal(posted.at(-1).solution, refSolve(TOKEN, 9));
    for (const data of [null, {}, { token: '', bits: 9 }, { token: TOKEN, bits: 0 }, { token: TOKEN, bits: 33 }, { token: TOKEN, bits: 1.5 }, { token: 5, bits: 9 }]) {
      posted.length = 0;
      ctx.self.onmessage({ data });
      assert.equal(JSON.stringify(posted), '[{"error":"bad challenge"}]');
    }
  });
});

describe('admin/js/ui.js', () => {
  let ui;
  test('h() builds text nodes and refuses style, innerHTML, script URLs and non-function handlers', async () => {
    class FakeNode {}
    const mk = tag => Object.assign(new FakeNode(), {
      tag, attrs: {}, kids: [], handlers: {}, className: '',
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(ev, fn) { this.handlers[ev] = fn; },
      append(...c) { this.kids.push(...c); },
      replaceChildren() { this.kids = []; },
    });
    globalThis.Node = FakeNode;
    globalThis.document = { createElement: mk, createTextNode: text => Object.assign(new FakeNode(), { text: String(text) }) };
    ui = await import(pathToFileURL(path.join(ADMIN, 'js', 'ui.js')).href);
    const { h } = ui;

    const el = h('div', { class: 'a b', 'data-x': 'y', hidden: true, off: false, onclick: () => 1 }, '<img src=x onerror=alert(1)>', 7, null, ['n', ['m']]);
    assert.equal(el.className, 'a b');
    assert.deepEqual([el.attrs['data-x'], el.attrs.hidden, 'off' in el.attrs, typeof el.handlers.click], ['y', '', false, 'function']);
    assert.deepEqual(el.kids.map(k => k.text), ['<img src=x onerror=alert(1)>', '7', 'n', 'm']);   // text, never markup

    for (const bad of [{ style: 'x' }, { innerHTML: '<b>' }, { OUTERHTML: 'x' }, { srcdoc: 'x' }, { onclick: 'alert(1)' },
      { href: 'javascript:alert(1)' }, { href: ' \tJavaScript:alert(1)' }, { src: 'data:text/html,x' }]) {
      assert.throws(() => h('a', bad), /h\(\)/, JSON.stringify(bad));
    }
    assert.doesNotThrow(() => h('a', { href: '#/tools' }));
    assert.doesNotThrow(() => h('a', { href: '/tools/x/' }));
  });

  test('time helpers round-trip and read well', () => {
    const t = Date.UTC(2026, 10, 21, 14, 5, 30);
    assert.equal(ui.fromLocalInput(ui.toLocalInput(t)), Math.floor(t / 60_000) * 60_000);
    assert.ok(Number.isNaN(ui.fromLocalInput('')));
    assert.deepEqual([ui.fmtSpan(20_000), ui.fmtSpan(45 * 60_000), ui.fmtSpan(3 * 3_600_000 + 12 * 60_000), ui.fmtSpan(-5)], ['20s', '45m', '3h 12m', '0s']);
    assert.equal(ui.fmtUtc(t), '2026-11-21 14:05:30 UTC');
  });
});

describe('the files the login page loads are all public login assets', () => {
  const importsOf = file => [...fs.readFileSync(file, 'utf8').matchAll(/(?:from\s+|import\s*\(\s*|new URL\()\s*['"](\.[^'"]+)['"]/g)].map(m => m[1]);
  const asset = rel => `/admin/${rel.replace(/^\.\//, '')}`;

  test('every LOGIN_ASSETS entry exists in admin/', () => {
    for (const a of LOGIN_ASSETS) assert.ok(fs.existsSync(path.join(ROOT, a.slice(1))), a);
  });

  test('login.html and the login modules reference only login assets or the public stylesheet', () => {
    const html = read('admin', 'login.html');
    const refs = [...html.matchAll(/\b(?:src|href)="([^"#]+)"/g)].map(m => m[1]).filter(u => !u.startsWith('#') && u !== '/');
    assert.ok(refs.length >= 5);
    for (const r of refs) {
      if (r === 'login.html') continue;   // the no-script form fallback posts to itself
      if (r.startsWith('/css/')) continue;
      assert.ok(LOGIN_ASSETS.has(asset(r)), `login.html loads ${r}, which a visitor without a session cannot fetch`);
    }
    const seen = new Set();
    const walk = rel => {
      if (seen.has(rel)) return;
      seen.add(rel);
      assert.ok(LOGIN_ASSETS.has(`/admin/${rel}`), `${rel} is imported on the login path but is not in LOGIN_ASSETS`);
      const file = path.join(ADMIN, rel);
      for (const imp of importsOf(file)) walk(path.posix.normalize(path.posix.join(path.posix.dirname(rel), imp)));
    };
    walk('js/login.js');
    assert.ok(seen.has('js/api.js') && seen.has('js/pow-worker.js'));
  });

  test('index.html and every import resolve to a real file, and the shell loads no inline code', () => {
    const html = read('admin', 'index.html');
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html) && !/\sstyle=|\son[a-z]+=/.test(html));
    const walk = (rel, seen = new Set()) => {
      if (seen.has(rel)) return seen;
      seen.add(rel);
      const file = path.join(ADMIN, rel);
      assert.ok(fs.existsSync(file), `${rel} is imported but missing`);
      for (const imp of importsOf(file)) walk(path.posix.normalize(path.posix.join(path.posix.dirname(rel), imp)), seen);
      return seen;
    };
    const all = walk('js/app.js');
    for (const p of ['js/pages/tools.js', 'js/pages/audit.js', 'js/pages/tool-dialog.js', 'js/ui.js']) assert.ok(all.has(p), p);
  });

  test('no admin script builds HTML from a string', () => {
    for (const dir of ['js', 'js/pages']) {
      for (const f of fs.readdirSync(path.join(ADMIN, dir)).filter(n => n.endsWith('.js'))) {
        const src = fs.readFileSync(path.join(ADMIN, dir, f), 'utf8');
        assert.ok(!/\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(src), `${dir}/${f}`);
        assert.ok(!/console\.log\(/.test(src), `${dir}/${f} console.log`);
      }
    }
  });
});

describe('check-tools: the admin UI gets the site rules', () => {
  function site(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-adminchk-'));
    for (const sub of ['tools', 'js', 'css', 'admin/js/pages']) fs.mkdirSync(path.join(root, sub), { recursive: true });
    fs.writeFileSync(path.join(root, 'js', 'common.js'), 'const OT_TOOLS = [\n];\n');
    fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(root, 'sitemap.xml'), '<urlset></urlset>');
    fs.writeFileSync(path.join(root, 'css', 'style.css'), ':root{ --text: black; }');
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'admin', name), text);
    return root;
  }
  function findings(files, only = 'adminui,innerhtml,hosts,console,colours,syntax,cdn') {
    const root = site(files);
    try {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-tools.js'), `--root=${root}`, `--only=${only}`, '--strict', '--json'], { encoding: 'utf8' });
      assert.ok(r.status === 0 || r.status === 1, r.stderr);
      return JSON.parse(r.stdout).new.map(f => `${f.rule} ${f.file}`);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }

  test('a clean admin tree has no findings', () => {
    assert.deepEqual(findings({
      'index.html': '<html><head><link rel="stylesheet" href="/css/style.css"></head><body><script type="module" src="js/app.js"></script></body></html>',
      'admin.css': 'a { color: var(--text); }',
      'js/app.js': 'export const x = 1;\n',
    }), []);
  });

  test('an inline script, style, handler, hex colour, console.log, innerHTML and a foreign host are each a finding', () => {
    const got = findings({
      'index.html': '<html><body onload="x()"><style>a{}</style><script>alert(1)</script><p style="color:red"></p></body></html>',
      'admin.css': 'a { color: #ff0000; }',
      'js/app.js': 'console.log(1);\nel.innerHTML = `<b>${name}</b>`;\nfetch("https://evil.example/x");\n',
      'js/pages/p.js': 'export const y = (\n',
    });
    for (const want of ['adminui admin/index.html', 'colours admin/admin.css', 'console admin/js/app.js', 'innerhtml admin/js/app.js',
      'hosts admin/js/app.js', 'syntax admin/js/pages/p.js', 'adminui admin/js/app.js']) {
      assert.ok(got.includes(want), `${want} in ${JSON.stringify(got)}`);
    }
  });

  test('the repo\'s own admin UI passes every rule that covers it', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-tools.js'), '--only=adminui,innerhtml,hosts,console,colours,syntax,cdn', '--strict', '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout.slice(0, 600));
  });
});

describe('js/tool-state.js', () => {
  const HUB_LINKS = ['tools/alpha/index.html', 'tools/beta/index.html', 'tools/gamma/index.html'];

  function makeEl(href, nameClass) {
    const el = {
      href, removed: false, hidden: false, badges: [],
      getAttribute: k => (k === 'href' ? href : null),
      remove() { this.removed = true; },
      querySelector(sel) {
        if (sel === '.ot-state-badge') return this.badges[0] || null;
        return { appendChild: b => this.badges.push(b), querySelector: s => (s === '.ot-state-badge' ? this.badges[0] || null : null) };
      },
    };
    el.nameClass = nameClass;
    return el;
  }

  function run({ tools, cached = null, ok = true }) {
    const cards = HUB_LINKS.map(h => makeEl(h));
    const side = [makeEl('../alpha/index.html'), makeEl('../beta/index.html')];
    const related = [makeEl('../beta/')];
    const fetches = [];
    const obs = {};
    const store = new Map(cached ? [['ot-tool-state', JSON.stringify(cached)]] : []);
    const section = { hidden: false, querySelector: () => (cards.some(c => !c.removed) ? {} : null) };
    const sandbox = {
      OT_TOOLS: [{ path: 'alpha' }, { path: 'beta' }, { path: 'gamma' }],
      window: { OT_CONFIG: { API_SERVER_URL: 'https://api.example' } },
      document: {
        readyState: 'complete',
        addEventListener() {},
        body: {},
        createElement: () => ({ className: '', textContent: '', title: '' }),
        querySelectorAll: sel => (sel === '.category-section' ? [section] : [...cards, ...side, ...related]),
      },
      sessionStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
      fetch: url => { fetches.push(url); return Promise.resolve({ ok, json: () => Promise.resolve({ tools }) }); },
      MutationObserver: class { constructor(cb) { obs.cb = cb; } observe() {} },
      requestAnimationFrame: fn => fn(),
      Date, JSON, Object, Number, String, Promise, console,
    };
    vm.createContext(sandbox);
    vm.runInContext(otApiBaseSource(), sandbox);      // the shared helper tool-state.js calls
    vm.runInContext(read('js', 'tool-state.js'), sandbox);
    return { sandbox, cards, side, related, fetches, store, section, obs };
  }
  const settle = () => new Promise(r => setImmediate(r));

  test('hidden and retired tools leave OT_TOOLS and every link; maintenance and paused get a badge', async () => {
    const t = run({ tools: { alpha: { state: 'hidden', until: null }, beta: { state: 'maintenance', until: 1_900_000_000_000 }, gamma: { state: 'retired', until: null } } });
    await settle();
    assert.deepEqual(t.fetches, ['https://api.example/api/tools/state']);
    assert.deepEqual([...t.sandbox.OT_TOOLS.map(x => x.path)], ['beta']);
    assert.deepEqual(t.cards.map(c => c.removed), [true, false, true]);
    assert.deepEqual(t.side.map(c => c.removed), [true, false]);
    assert.equal(t.related[0].removed, false);
    assert.equal(t.cards[1].badges.length, 1);
    assert.deepEqual([t.cards[1].badges[0].className, t.cards[1].badges[0].textContent], ['ot-state-badge ot-state-maintenance', 'Maintenance']);
    assert.equal(t.related[0].badges[0].textContent, 'Maintenance');
    assert.ok(JSON.parse(t.store.get('ot-tool-state')).tools.alpha);
  });

  test('a second pass changes nothing (no duplicate badge)', async () => {
    const t = run({ tools: { beta: { state: 'paused', until: null } } });
    await settle();
    t.obs.cb([{ addedNodes: [{}] }]);          // the sidebar redrew: apply runs again
    t.obs.cb([{ addedNodes: [] }]);            // attribute-only noise does nothing
    assert.equal(t.cards[1].badges.length, 1);
    assert.equal(t.side[1].badges.length, 1);
  });

  test('a fresh cache is used without a request; a stale one is not', async () => {
    const fresh = run({ tools: {}, cached: { t: Date.now(), tools: { gamma: { state: 'retired' } } } });
    await settle();
    assert.equal(fresh.fetches.length, 0);
    assert.equal(fresh.cards[2].removed, true);
    const stale = run({ tools: { gamma: { state: 'hidden' } }, cached: { t: Date.now() - 120_000, tools: {} } });
    await settle();
    assert.equal(stale.fetches.length, 1);
    assert.equal(stale.cards[2].removed, true);
  });

  test('a failing or odd answer leaves the page alone', async () => {
    const bad = run({ tools: {}, ok: false });
    await settle();
    assert.deepEqual([...bad.sandbox.OT_TOOLS.map(x => x.path)], ['alpha', 'beta', 'gamma']);
    assert.ok(bad.cards.every(c => !c.removed));
    const junk = run({ tools: null });
    await settle();
    assert.ok(junk.cards.every(c => !c.removed));
    const proto = run({ tools: { constructor: { state: 'hidden' }, __proto__x: { state: 'hidden' } } });
    await settle();
    assert.ok(proto.cards.every(c => !c.removed));
  });

  test('a hub section left without cards is hidden', async () => {
    const t = run({ tools: { alpha: { state: 'hidden' }, beta: { state: 'hidden' }, gamma: { state: 'retired' } } });
    await settle();
    assert.equal(t.section.hidden, true);
  });
});

test('js/common.js loads tool-state.js lazily and the change stays small', () => {
  const src = read('js', 'common.js');
  assert.match(src, /_OT_SCRIPT_SRC\.replace\(\/common\\\.js\(\?=\[\?#\]\|\$\)\/, name\)/);   // one loader for the side scripts
  assert.match(src, /_otSideScript\('tool-state\.js'\)/);
  assert.ok(fs.existsSync(path.join(ROOT, 'js', 'tool-state.js')));
});
