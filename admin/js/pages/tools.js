// Tools page: every registry tool with its public state, a search and two filters, and the
// change dialog (pages/tool-dialog.js). Names, ids, categories and operator messages are
// all inserted as text (ui.js h()), never parsed as HTML.

import { api, errorText, BASE } from '../api.js';
import { h, fill, fmtTime, fmtSpan, fmtNum, debounce } from '../ui.js';
import { openStateDialog, purgeAgain } from './tool-dialog.js';

const STATES = ['live', 'maintenance', 'paused', 'hidden', 'retired'];
const MSG_PREVIEW = 70;

function pill(state) { return h('span', { class: `pill pill-${state}` }, state); }

// Sortable columns. `first` is the direction of the first click: names read A→Z, while
// views and recency are most useful biggest/newest first. A tool never updated sorts last
// in either direction.
const byName = (a, b) => a.name.localeCompare(b.name);
const SORTS = {
  Tool:     { first: 'asc',  cmp: byName },
  Category: { first: 'asc',  cmp: (a, b) => (a.cat || '').localeCompare(b.cat || '') },
  State:    { first: 'asc',  cmp: (a, b) => rank(a.state) - rank(b.state) || (a.expired ? 1 : 0) - (b.expired ? 1 : 0) },
  Views:    { first: 'desc', cmp: (a, b) => (a.views || 0) - (b.views || 0) },
  Updated:  { first: 'desc', cmp: (a, b) => (a.updated || 0) - (b.updated || 0), blankLast: t => !t.updated },
};
function rank(s) { const i = STATES.indexOf(s); return i < 0 ? STATES.length : i; }

// The order with no column chosen: tools that are not live first, then by name.
const defaultOrder = (a, b) => (a.state === 'live') - (b.state === 'live') || byName(a, b);

function sorter(sort) {
  const col = sort.key && SORTS[sort.key];
  if (!col) return defaultOrder;
  const sign = sort.dir === 'desc' ? -1 : 1;
  return (a, b) => {
    if (col.blankLast) {
      const ba = col.blankLast(a), bb = col.blankLast(b);
      if (ba !== bb) return ba ? 1 : -1;
    }
    return sign * col.cmp(a, b) || byName(a, b);
  };
}

function matches(t, f) {
  if (f.state === 'overran' ? !t.expired : f.state && t.state !== f.state) return false;
  if (f.cat && t.cat !== f.cat) return false;
  if (!f.q) return true;
  return `${t.id} ${t.name} ${t.cat}`.toLowerCase().includes(f.q);
}

export async function render(root) {
  const filters = { q: '', cat: '', state: '' };
  let data = null;
  let flash = null;                 // the outcome of the last "Retry purge", shown after the reload
  let loadedAt = 0;
  const serverNow = () => data.now + (Date.now() - loadedAt);

  const q = h('input', { type: 'text', placeholder: 'Search name, id or category…', 'aria-label': 'Search tools', autocomplete: 'off' });
  const cat = h('select', { 'aria-label': 'Category' }, h('option', { value: '' }, 'All categories'));
  const state = h('select', { 'aria-label': 'State' },
    h('option', { value: '' }, 'Any state'),
    STATES.map(s => h('option', { value: s }, s)),
    h('option', { value: 'overran' }, 'maintenance overran'));
  const count = h('span', { class: 'ota-count' });
  const reload = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => load() }, 'Refresh');
  const stats = h('div', { class: 'ota-stats' });
  const alerts = h('div');
  const tbody = h('tbody');
  const empty = h('div', { class: 'ota-empty', hidden: true }, 'No tools match.');
  // Clicking a header cycles: first direction → the other → back to the default order.
  const sort = { key: null, dir: 'asc' };
  const heads = ['Tool', 'Category', 'State', 'Views', 'Updated', ''].map(c => {
    if (!SORTS[c]) return { c, th: h('th', null, c) };
    const mark = h('span', { class: 'ota-sort-mark', 'aria-hidden': 'true' });
    const btn = h('button', { type: 'button', class: 'ota-sort', onclick: () => {
      const first = SORTS[c].first, other = first === 'asc' ? 'desc' : 'asc';
      if (sort.key !== c) { sort.key = c; sort.dir = first; }
      else if (sort.dir === first) sort.dir = other;
      else sort.key = null;
      paint();
    } }, c, mark);
    return { c, th: h('th', { class: c === 'Views' ? 'num' : null }, btn), btn, mark };
  });
  function paintHeads() {
    for (const { c, th, btn, mark } of heads) {
      if (!btn) continue;
      const on = sort.key === c;
      if (on) th.setAttribute('aria-sort', sort.dir === 'asc' ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
      mark.textContent = on ? (sort.dir === 'asc' ? '▲' : '▼') : '↕';
      btn.title = on ? `Sorted ${sort.dir === 'asc' ? 'ascending' : 'descending'}; click to change` : `Sort by ${c.toLowerCase()}`;
    }
  }
  const table = h('table', { class: 'ota-table' },
    h('thead', null, h('tr', null, heads.map(x => x.th))), tbody);

  root.append(h('h1', null, 'Tools'), alerts, stats,
    h('div', { class: 'ota-toolbar' }, q, cat, state, reload, count),
    h('div', { class: 'ota-table-wrap' }, table, empty));

  const refilter = debounce(() => { filters.q = q.value.trim().toLowerCase(); paint(); }, 120);
  q.addEventListener('input', refilter);
  cat.addEventListener('change', () => { filters.cat = cat.value; paint(); });
  state.addEventListener('change', () => { filters.state = state.value; paint(); });

  function cell(label, ...kids) { return h('td', { 'data-label': label }, h('div', null, ...kids)); }

  function stateCell(t) {
    const bits = [pill(t.state)];
    if (t.expired) bits.push(h('span', { class: 'tag tag-warn' }, 'overran'));
    const sub = [];
    if (t.state === 'maintenance' && t.until) sub.push(`until ${fmtTime(t.until)} (${fmtSpan(t.until - serverNow())} left)`);
    if (t.expired) sub.push('maintenance ended; served as paused');
    if (t.state === 'retired') sub.push(`→ ${t.redirect_to || '?'}`);
    const msg = t.message ? (t.message.length > MSG_PREVIEW ? `${t.message.slice(0, MSG_PREVIEW)}…` : t.message) : '';
    return cell('State', h('div', null, bits), sub.map(s => h('span', { class: 'ota-sub' }, s)),
      msg ? h('span', { class: 'ota-sub', title: t.message }, `“${msg}”`) : null);
  }

  function row(t) {
    const tags = [
      t.draft ? h('span', { class: 'tag' }, 'draft') : null,
      t.isNew ? h('span', { class: 'tag' }, 'new') : null,
      !t.inRegistry ? h('span', { class: 'tag tag-warn' }, 'not in registry') : null,
    ];
    const id = encodeURIComponent(t.id);
    const retry = t.purgeFailed ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', title: 'The last Cloudflare purge for this tool failed', onclick: async ev => {
      ev.currentTarget.disabled = true;
      const r = await purgeAgain(t.id);
      flash = r.ok ? { ok: r.data.purge && r.data.purge.ok, text: `${t.name}: ${(r.data.purge && r.data.purge.message) || 'purged'}` } : { ok: false, text: errorText(r) };
      load();
    } }, 'Retry purge') : null;
    return h('tr', null,
      cell('Tool', h('span', { class: 'ota-tool-name' }, `${t.icon} ${t.name}`), tags, h('span', { class: 'ota-sub' }, t.id)),
      cell('Category', t.cat),
      stateCell(t),
      h('td', { class: 'num', 'data-label': 'Views' }, h('div', null, fmtNum(t.views))),
      cell('Updated', t.updated ? [fmtTime(t.updated), h('span', { class: 'ota-sub' }, t.updated_by)] : '—'),
      h('td', { class: 'actions', 'data-label': '' }, h('div', null,
        h('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => openStateDialog({ tool: t, data, serverNow, onClose: ch => { if (ch) load(); } }) }, 'Change'),
        ' ', retry, retry ? ' ' : null,
        h('a', { class: 'btn btn-ghost btn-sm', href: `${BASE}/tools/${id}/preview`, target: '_blank', rel: 'noopener noreferrer' }, 'Preview'),
        ' ',
        h('a', { class: 'btn btn-ghost btn-sm', href: `/tools/${id}/`, target: '_blank', rel: 'noopener noreferrer' }, 'Open'))));
  }

  function paint() {
    if (!data) return;
    const counts = Object.fromEntries(STATES.map(s => [s, 0]));
    for (const t of data.tools) counts[t.state] = (counts[t.state] || 0) + 1;
    fill(stats,
      h('div', { class: 'ota-stat' }, h('b', null, fmtNum(data.tools.length)), h('span', null, 'tools')),
      STATES.map(s => h('div', { class: 'ota-stat' }, h('b', null, fmtNum(counts[s])), h('span', null, s))));

    const over = data.tools.filter(t => t.expired);
    fill(alerts, data.renderer && data.renderer.ok === false
      ? h('div', { class: 'ota-msg err', role: 'alert' }, h('b', null, 'Tool pages cannot be rendered: '), data.renderer.message)
      : null,
    flash ? h('div', { class: flash.ok ? 'ota-msg ok' : 'ota-msg err' }, flash.text) : null,
    over.length
      ? h('div', { class: 'ota-msg warn' }, `Maintenance ran past its end on ${over.map(t => t.name).join(', ')}: served as paused until you change it.`)
      : null,
    data.purgeConfigured ? null
      : h('div', { class: 'ota-msg warn' }, 'Cloudflare purge is not configured (CF_API_TOKEN + CF_ZONE_ID): after a change Cloudflare may serve the previous state until its cache expires.'));

    const shown = data.tools
      .filter(t => matches(t, filters))
      .sort(sorter(sort));
    paintHeads();
    fill(tbody, shown.map(row));
    empty.hidden = shown.length > 0;
    count.textContent = `${shown.length} of ${data.tools.length}`;
  }

  async function load() {
    reload.disabled = true;
    const r = await api('/tools');
    reload.disabled = false;
    if (!r.ok) { fill(alerts, h('div', { class: 'ota-msg err' }, errorText(r))); return; }
    data = r.data;
    loadedAt = Date.now();
    const cats = [...new Set(data.tools.map(t => t.cat).filter(Boolean))].sort();
    const keep = cat.value;
    fill(cat, h('option', { value: '' }, 'All categories'), cats.map(c => h('option', { value: c }, c)));
    cat.value = cats.includes(keep) ? keep : '';
    filters.cat = cat.value;
    paint();
    flash = null;                   // shown once; the next repaint clears it
  }

  await load();
  const tick = setInterval(paint, 60_000);      // the "left" countdowns
  return () => clearInterval(tick);
}
