'use strict';

// A very small DOM, just enough to run js/reviews.js in a vm context without a browser:
// elements with children and attributes, class/tag/#id/[attr="v"] selectors, head/body, a clock-free
// "load" for appended <link>/<script> files (the widget's own helper scripts really run, in the same
// context, as the browser would run them), a Worker that "solves" at once, and an innerHTML that
// THROWS, so any code that tries to build markup from a string fails the test.
// Not a test file: `npm test` only runs *.test.js.

const vm = require('vm');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { otApiBaseSource } = require('./api-base');

const JS_DIR = path.join(__dirname, '..', '..', '..', 'js');
const APP_BLOCK = { '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'Alpha Tool', url: 'https://tools.example/tools/alpha/' };

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this.parentNode = null;
    this.className = '';
    this.hidden = false;
    this.style = {};
    this._text = '';
  }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this.children = []; this._text = String(v); }
  set innerHTML(v) { throw new Error(`innerHTML is not allowed (${String(v).slice(0, 40)})`); }
  set outerHTML(v) { throw new Error('outerHTML is not allowed'); }
  insertAdjacentHTML() { throw new Error('insertAdjacentHTML is not allowed'); }
  append(...kids) {
    for (let c of kids) {
      if (typeof c === 'string') { const t = new El('#text'); t._text = c; c = t; }
      c.parentNode = this;
      this.children.push(c);
    }
  }
  appendChild(c) { this.append(c); return c; }
  replaceChildren(...kids) { this.children = []; this._text = ''; this.append(...kids); }
  insertBefore(n, ref) {
    n.parentNode = this;
    const i = this.children.indexOf(ref);
    this.children.splice(i < 0 ? this.children.length : i, 0, n);
    return n;
  }
  get nextSibling() { const s = this.parentNode && this.parentNode.children; return s ? s[s.indexOf(this) + 1] || null : null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  scrollIntoView() {}
  focus() {}
  get classList() { const el = this; return { has: c => el.className.split(' ').includes(c) }; }

  matches(sel) {
    const m = /^([a-z0-9]*)(?:\.([\w-]+))?(?:#([\w-]+))?(?:\[([\w-]+)="([^"]*)"\])?$/i.exec(sel);
    if (!m) throw new Error(`fake-dom: unsupported selector ${sel}`);
    const [, tag, cls, id, attr, val] = m;
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    if (cls && !this.className.split(' ').includes(cls)) return false;
    if (id && this.id !== id) return false;
    if (attr && String(this[attr] !== undefined ? this[attr] : this.attrs[attr]) !== val) return false;
    return true;
  }
  all(sel, out = []) {
    for (const c of this.children) { if (c.tagName !== '#TEXT' && c.matches(sel)) out.push(c); c.all(sel, out); }
    return out;
  }
  querySelectorAll(sel) { return this.all(sel); }
  querySelector(sel) { return this.all(sel)[0] || null; }
}

/** A page with the usual tool-page skeleton; returns { ctx, document, head, body, fetchLog, run }. */
function makePage({ pathname = '/tools/alpha/', tools = [{ path: 'alpha', name: 'Alpha Tool' }], ld = [APP_BLOCK], config = true, related = false, fetchImpl, storage = {}, h1 = 'Alpha Tool', canonical = 'https://tools.example/tools/alpha/' } = {}) {
  const head = new El('head');
  const body = new El('body');
  const main = new El('main');
  body.append(main);
  const about = new El('section'); about.className = 'tool-about';
  const ui = new El('div'); ui.className = 'card';
  const tags = new El('div'); tags.className = 'page-tags';
  const title = new El('h1'); title.textContent = h1;
  main.append(title, about, ui);
  if (related) { const r = new El('section'); r.id = 'related-tools'; main.append(r); }
  main.append(tags);
  for (const j of ld) { const s = new El('script'); s.type = 'application/ld+json'; s.textContent = typeof j === 'string' ? j : JSON.stringify(j); head.append(s); }
  if (canonical) { const l = new El('link'); l.rel = 'canonical'; l.href = canonical; head.append(l); }

  const fetchLog = [];
  const store = new Map(Object.entries(storage));
  const ctx = {
    console, setTimeout, clearTimeout, Promise, JSON, Array, Number, Object, String, Math, Set, Date, Uint8Array, Error, URLSearchParams,
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    performance: { now: () => Date.now() },
    Worker: class { constructor() { this.terminated = false; } postMessage(m) { setImmediate(() => this.onmessage && !this.terminated && this.onmessage({ data: { solution: '12345', token: m.token } })); } terminate() { this.terminated = true; } },
    crypto: { getRandomValues: a => crypto.webcrypto.getRandomValues(a) },
    location: { pathname, hostname: 'tools.example', origin: 'https://tools.example', href: `https://tools.example${pathname}` },
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, _store: store },
    OT_TOOLS: tools,
    fetch: async (url, init = {}) => {
      fetchLog.push({ url, init });
      const r = await fetchImpl(url, init);
      return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: { get: k => (r.headers || {})[k] || null }, json: async () => r.body };
    },
  };
  ctx.window = ctx;
  if (config) ctx.OT_CONFIG = { API_SERVER_URL: 'https://api.example/tools-api' };
  const document = {
    readyState: 'complete',
    currentScript: { src: 'https://tools.example/js/reviews.js' },
    head, body,
    createElement: t => new El(t),
    getElementById: id => body.all(`#${id}`)[0] || null,
    querySelector: sel => body.querySelector(sel) || head.querySelector(sel),
    querySelectorAll: sel => [...head.querySelectorAll(sel), ...body.querySelectorAll(sel)],
    addEventListener() {},
  };
  // An appended <link>/<script> "loads" at once; a script of the widget (js/reviews-*.js) runs for real.
  head.appendChild = function (e) {
    El.prototype.appendChild.call(this, e);
    const own = e.tagName === 'SCRIPT' && /\/js\/(reviews-[a-z]+)\.js$/.exec(e.src || '');
    if (own) vm.runInContext(fs.readFileSync(path.join(JS_DIR, `${own[1]}.js`), 'utf8'), ctx);
    if (e.tagName === 'LINK' || (e.tagName === 'SCRIPT' && e.src)) setImmediate(() => e.onload && e.onload());
    return e;
  };
  ctx.document = document;
  vm.createContext(ctx);
  vm.runInContext(otApiBaseSource(), ctx);      // js/common.js defines it on every page
  return { ctx, document, head, body, main, tags, about, fetchLog, store, run: src => vm.runInContext(src, ctx) };
}

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

module.exports = { El, makePage, tick, APP_BLOCK };
