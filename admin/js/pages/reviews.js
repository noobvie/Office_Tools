// Reviews page: every public review with filters, paging, single and bulk moderation.
// Comments, nicknames and replies come from visitors: they are inserted as text only (ui.js h()).
// The author and network columns are 12-character prefixes of keyed hashes, never an address; clicking
// one shows everything that author or network wrote. Ticking rows acts on those rows; the mass-removal
// panel (review-bulk.js) acts on EVERY review the filters match. Same table pattern as pages/tools.js.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, fmtNum, debounce } from '../ui.js';
import { confirmDialog, replyDialog, banDialog, reportersDialog } from './review-dialogs.js';
import { bulkPanel } from './review-bulk.js';

const PAGE = 50;
const PAST = { hide: 'hidden', unhide: 'restored', delete: 'deleted', erase: 'erased' };
const STAR = n => '★'.repeat(n) + '☆'.repeat(5 - n);

const COPY = {
  hide: { title: 'Hide', lines: ['Hidden reviews leave the public list and the average. Their reports stay.'], label: 'Hide', danger: false },
  unhide: { title: 'Restore', lines: ['Restored reviews are shown again and marked approved: their reports are cleared, and later reports only flag them for you, they never hide them again.'], label: 'Restore', danger: false },
  delete: { title: 'Delete', lines: ['The review is removed from the site but stays here as a tombstone: its author still cannot post a new review of that tool.', 'Use Erase to remove the row for good and let them post again.'], label: 'Delete', danger: true },
  erase: { title: 'Erase', lines: ['This removes the row and its reports for good. The author may post a new review of that tool. The text stays in the audit log.'], label: 'Erase', danger: true },
};

function readHashFilters() {
  const q = new URLSearchParams((location.hash.split('?')[1]) || '');
  const author = q.get('author') || '';
  return /^[0-9a-f]{8,64}$/.test(author) ? author : '';
}

/** A <input type=date> value as the start (or the end) of that local day in ms, or null. */
const dayMs = (v, end) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T${end ? '23:59:59.999' : '00:00:00'}`).getTime() : null);

export async function render(root) {
  const f = { q: '', tool: '', status: '', stars: '', reported: false, author: readHashFilters(), net: '', from: '', to: '' };
  let rows = [];
  let next = null;
  let counts = null;
  let flash = null;
  let toolNames = {};
  const selected = new Set();

  const q = h('input', { type: 'text', placeholder: 'Search comment, nickname or reply…', 'aria-label': 'Search reviews', autocomplete: 'off' });
  const tool = h('select', { 'aria-label': 'Tool' }, h('option', { value: '' }, 'All tools'));
  const status = h('select', { 'aria-label': 'Status' }, h('option', { value: '' }, 'Any status'), ['visible', 'hidden', 'deleted'].map(s => h('option', { value: s }, s)));
  const stars = h('select', { 'aria-label': 'Stars' }, h('option', { value: '' }, 'Any stars'), [5, 4, 3, 2, 1].map(n => h('option', { value: String(n) }, `${n} ★`)));
  const reported = h('input', { type: 'checkbox', 'aria-label': 'Reported only' });
  const from = h('input', { type: 'date', 'aria-label': 'Posted from' });
  const to = h('input', { type: 'date', 'aria-label': 'Posted until' });
  const refresh = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => load(true) }, 'Refresh');
  const count = h('span', { class: 'ota-count' });
  const alerts = h('div');
  const stats = h('div', { class: 'ota-stats' });
  const chips = h('div', { class: 'ota-chiprow' });
  const bulk = h('div', { class: 'ota-bulk', hidden: true });
  const mass = bulkPanel({
    getFilter: filterBody, toolName: id => toolNames[id] || id,
    onDone: text => { flash = { ok: true, text }; reload(); },
  });
  const tbody = h('tbody');
  const empty = h('div', { class: 'ota-empty', hidden: true }, 'No reviews match.');
  const all = h('input', { type: 'checkbox', 'aria-label': 'Select all shown', onchange: () => { for (const r of rows) all.checked ? selected.add(r.id) : selected.delete(r.id); paint(); } });
  const table = h('table', { class: 'ota-table' },
    h('thead', null, h('tr', null, h('th', { class: 'ota-check-col' }, all), ['Review', 'Tool', 'Posted', ''].map(c => h('th', null, c)))), tbody);
  const more = h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => load(false) }, 'Load older');
  const moreWrap = h('div', { class: 'ota-more', hidden: true }, more);

  root.append(h('h1', null, 'Reviews'), alerts, stats,
    h('div', { class: 'ota-toolbar' }, q, tool, status, stars, h('label', { class: 'ota-check' }, 'From', from), h('label', { class: 'ota-check' }, 'To', to), h('label', { class: 'ota-check' }, reported, 'Reported only'), refresh, count),
    chips, mass.el, bulk, h('div', { class: 'ota-table-wrap' }, table, empty), moreWrap);

  /** The conditions that are set, as the server's filter object (list query and mass removal share it). */
  function filterBody() {
    const out = {};
    for (const k of ['q', 'tool', 'status', 'author', 'net']) if (f[k]) out[k] = f[k];
    if (f.stars) out.stars = Number(f.stars);
    if (f.reported) out.reported = true;
    const a = dayMs(f.from, false), b = dayMs(f.to, true);
    if (a !== null) out.from = a;
    if (b !== null) out.to = b;
    return out;
  }
  const reload = () => load(true);
  q.addEventListener('input', debounce(() => { f.q = q.value.trim(); reload(); }, 250));
  tool.addEventListener('change', () => { f.tool = tool.value; reload(); });
  status.addEventListener('change', () => { f.status = status.value; reload(); });
  stars.addEventListener('change', () => { f.stars = stars.value; reload(); });
  reported.addEventListener('change', () => { f.reported = reported.checked; reload(); });
  from.addEventListener('change', () => { f.from = from.value; reload(); });
  to.addEventListener('change', () => { f.to = to.value; reload(); });

  const qs = before => {
    const p = new URLSearchParams({ limit: String(PAGE) });
    for (const [k, v] of Object.entries(filterBody())) p.set(k, v === true ? '1' : String(v));
    if (before) p.set('before', String(before));
    return p.toString();
  };

  /** Run a moderation action on `ids`, then reload and say what happened. */
  async function act(ids, action) {
    const r = await api('/reviews/action', { method: 'POST', body: { ids, action } });
    flash = r.ok ? { ok: true, text: `${r.data.done} ${PAST[action]}${r.data.skipped ? `, ${r.data.skipped} skipped (gone or already so)` : ''}.` } : { ok: false, text: errorText(r) };
    for (const id of ids) selected.delete(id);
    reload();
  }
  const ask = (ids, action) => {
    const c = COPY[action];
    confirmDialog({ title: ids.length > 1 ? `${c.title} ${ids.length} reviews` : `${c.title} this review`, lines: c.lines, confirmLabel: c.label, danger: c.danger, onYes: () => act(ids, action) });
  };
  const ban = list => banDialog({
    reviews: list,
    onDone: res => {
      flash = { ok: true, text: `${res.banned.length} author${res.banned.length === 1 ? '' : 's'} banned${res.banned.some(b => b.hidden) ? `, ${res.banned.reduce((n, b) => n + b.hidden, 0)} reviews hidden` : ''}.` };
      reload();
    },
  });

  const cell = (label, ...kids) => h('td', { 'data-label': label }, h('div', null, ...kids));
  const btn = (text, fn, cls = 'btn btn-secondary btn-sm') => h('button', { type: 'button', class: cls, onclick: fn }, text);

  function row(r) {
    const tick = h('input', { type: 'checkbox', 'aria-label': `Select review ${r.id}`, checked: selected.has(r.id), onchange: ev => { ev.currentTarget.checked ? selected.add(r.id) : selected.delete(r.id); paintBulk(); } });
    const meta = [
      h('span', { class: `pill pill-${r.status}` }, r.status),
      r.reports ? h('span', { class: 'tag tag-warn' }, `${r.reports} report${r.reports === 1 ? '' : 's'}`) : null,
      r.banned ? h('span', { class: 'tag tag-warn' }, 'author banned') : null,
      r.approved ? h('span', { class: 'tag' }, 'approved') : null,
    ];
    return h('tr', null,
      h('td', { class: 'ota-check-col', 'data-label': '' }, tick),
      cell('Review',
        h('div', { class: 'ota-rev-top' }, h('span', { class: 'ota-stars', title: `${r.stars} stars` }, STAR(r.stars)), h('strong', null, r.nickname), meta),
        r.comment ? h('p', { class: 'ota-comment' }, r.comment) : h('span', { class: 'ota-sub' }, '(no comment)'),
        r.reply ? h('div', { class: 'ota-reply' }, h('b', null, 'Your reply: '), r.reply) : null,
        h('button', { type: 'button', class: 'ota-linkbtn', title: 'Show everything this author wrote', onclick: () => { f.author = r.author; reload(); } }, `author ${r.author}`), ' · ',
        h('button', { type: 'button', class: 'ota-linkbtn', title: 'Show everything written from this network (an IPv4 /24 or an IPv6 /48)', onclick: () => { f.net = r.net; reload(); } }, `network ${r.net || '-'}`)),
      cell('Tool', r.toolName, h('span', { class: 'ota-sub' }, r.tool)),
      cell('Posted', fmtTime(r.created)),
      h('td', { class: 'actions', 'data-label': '' }, h('div', { class: 'ota-acts' },
        r.status === 'visible' ? btn('Hide', () => ask([r.id], 'hide')) : btn('Restore', () => ask([r.id], 'unhide'), 'btn btn-primary btn-sm'),
        btn(r.reply ? 'Edit reply' : 'Reply', () => replyDialog({ review: r, onSaved: () => { flash = { ok: true, text: 'Reply saved.' }; reload(); } })),
        r.reports ? btn(`Reporters (${r.reports})`, () => reportersDialog({ review: r, onDone: res => { flash = { ok: true, text: `${res.banned.length} reporter${res.banned.length === 1 ? '' : 's'} banned.` }; reload(); } })) : null,
        r.banned ? null : btn('Ban author', () => ban([r])),
        r.status === 'deleted' ? null : btn('Delete', () => ask([r.id], 'delete'), 'btn btn-danger btn-sm'),
        btn('Erase', () => ask([r.id], 'erase'), 'btn btn-danger btn-sm'))));
  }

  function paintBulk() {
    const ids = [...selected];
    bulk.hidden = ids.length === 0;
    const picked = rows.filter(r => selected.has(r.id));
    fill(bulk, h('b', null, `${ids.length} selected`),
      btn('Hide', () => ask(ids, 'hide')), btn('Restore', () => ask(ids, 'unhide')),
      btn('Ban authors', () => ban(picked)),
      btn('Delete', () => ask(ids, 'delete'), 'btn btn-danger btn-sm'), btn('Erase', () => ask(ids, 'erase'), 'btn btn-danger btn-sm'),
      btn('Clear', () => { selected.clear(); paint(); }, 'btn btn-ghost btn-sm'));
  }

  function paint() {
    if (counts) {
      fill(stats, [['visible', counts.visible], ['hidden', counts.hidden], ['deleted', counts.deleted], ['reported', counts.reported]]
        .map(([k, n]) => h('div', { class: 'ota-stat' }, h('b', null, fmtNum(n)), h('span', null, k))));
    }
    fill(alerts, flash ? h('div', { class: flash.ok ? 'ota-msg ok' : 'ota-msg err' }, flash.text) : null);
    const chip = (key, label) => (f[key] ? h('span', { class: 'tag' }, `${label} ${f[key]}`, ' ',
      h('button', { type: 'button', class: 'ota-linkbtn', 'aria-label': `Remove the ${label} filter`, onclick: () => { f[key] = ''; reload(); } }, '✕')) : null);
    fill(chips, chip('author', 'author'), chip('net', 'network'));
    fill(tbody, rows.map(row));
    all.checked = rows.length > 0 && rows.every(r => selected.has(r.id));
    empty.hidden = rows.length > 0;
    moreWrap.hidden = next === null;
    count.textContent = `${rows.length} shown`;
    paintBulk();
  }

  async function load(fromStart) {
    refresh.disabled = more.disabled = true;
    const r = await api(`/reviews?${qs(fromStart ? 0 : next)}`);
    refresh.disabled = more.disabled = false;
    if (!r.ok) { flash = { ok: false, text: errorText(r) }; paint(); return; }
    if (fromStart) selected.clear();            // a selection belongs to the filter it was made under
    rows = fromStart ? r.data.rows : rows.concat(r.data.rows);
    next = r.data.next;
    counts = r.data.counts;
    toolNames = Object.fromEntries(r.data.tools.map(t => [t.id, t.name]));
    const keep = tool.value;
    fill(tool, h('option', { value: '' }, 'All tools'), r.data.tools.map(t => h('option', { value: t.id }, t.name)));
    tool.value = r.data.tools.some(t => t.id === keep) ? keep : '';
    paint();
    flash = null;                 // shown once
    if (fromStart) mass.update();
  }

  await load(true);
}
