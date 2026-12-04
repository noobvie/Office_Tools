// DOM helpers for the admin pages.
//
// Nothing here (or anywhere in admin/js) builds HTML from a string: every value, whether
// it came from the registry, an operator message or an audit row, goes in as a text node
// or a property, so there is no markup to escape and nothing for a stored value to break
// out of. h() refuses `style`, `innerHTML` and the on* attribute forms; handlers are
// passed as `on<event>: fn` and attached with addEventListener.

const BAD_ATTRS = new Set(['style', 'innerhtml', 'outerhtml', 'srcdoc']);

function append(el, child) {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) { for (const c of child) append(el, c); return; }
  el.append(child instanceof Node ? child : document.createTextNode(String(child)));
}

/** h('a', {class: 'x', href: '#/y', onclick: fn}, 'text', [child, child]) → Element */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    const key = k.toLowerCase();
    if (BAD_ATTRS.has(key)) throw new Error(`h(): attribute "${k}" is not allowed`);
    if ((key === 'href' || key === 'src' || key === 'action') && /^[\s\u0000-\u001f]*(?:javascript|data|vbscript):/i.test(String(v))) {
      throw new Error(`h(): ${k} must not be a script URL`);
    }
    if (key.startsWith('on')) {
      if (typeof v !== 'function') throw new Error(`h(): ${k} must be a function`);
      el.addEventListener(key.slice(2), v);
    } else if (key === 'class') el.className = String(v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

/** Replace everything inside `el` with `children`. */
export function fill(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

const pad = n => String(n).padStart(2, '0');

/** Local date and time, e.g. 2026-11-21 14:05. */
export function fmtTime(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtUtc(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '';
}

/** 3h 12m / 45m / 20s. */
export function fmtSpan(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const hh = Math.floor(m / 60);
  return `${hh}h ${pad(m % 60)}m`;
}

export const fmtNum = n => Number(n || 0).toLocaleString();

/** 1.4 MB, 312 KB, 87 B (decimal units, as a disk reports them). */
export function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1000) return `${v} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  let x = v;
  do { x /= 1000; i++; } while (x >= 1000 && i < u.length - 1);
  return `${x >= 100 ? x.toFixed(0) : x.toFixed(1)} ${u[i]}`;
}

/** Value for <input type="datetime-local"> in the browser's own timezone. */
export function toLocalInput(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** unix ms from a datetime-local value (the browser's timezone); NaN when empty. */
export function fromLocalInput(v) {
  return v ? new Date(v).getTime() : NaN;
}

/** Run fn at most once per `ms` after the last call. */
export function debounce(fn, ms = 150) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
