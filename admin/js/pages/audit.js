// Audit page: the admin audit log, newest first, 50 rows at a time. The before/after
// values of a row are shown as JSON TEXT inside <pre>; nothing in a row is parsed as HTML.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, fmtUtc, debounce } from '../ui.js';

const PAGE = 50;

function stateWord(v) { return v && typeof v === 'object' && v.state ? v.state : 'live'; }

/** One line that says what the row did, from its action and values. */
function summary(r) {
  if (r.action === 'tool.state') return `${stateWord(r.before)} → ${stateWord(r.after)}`;
  if (r.action === 'tool.purge' && r.after && typeof r.after === 'object') {
    return `Cloudflare purge ${r.after.ok ? 'done' : r.after.skipped ? 'skipped' : 'FAILED'}${r.after.via === 'retry' ? ' (retry)' : ''}`;
  }
  return '';
}

function json(v) { return JSON.stringify(v, null, 2); }

function detail(r) {
  if (r.before === null && r.after === null) return '';
  return h('details', { class: 'ota-detail' }, h('summary', null, 'before / after'),
    r.before !== null ? [h('div', { class: 'ota-sub' }, 'before'), h('pre', { class: 'ota-pre' }, json(r.before))] : null,
    r.after !== null ? [h('div', { class: 'ota-sub' }, 'after'), h('pre', { class: 'ota-pre' }, json(r.after))] : null);
}

export async function render(root) {
  let rows = [];
  let next = null;
  const f = { q: '', action: '' };

  const q = h('input', { type: 'text', placeholder: 'Filter by target or IP…', 'aria-label': 'Filter', autocomplete: 'off' });
  const action = h('select', { 'aria-label': 'Action' }, h('option', { value: '' }, 'All actions'));
  const count = h('span', { class: 'ota-count' });
  const refresh = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => load(true) }, 'Refresh');
  const alerts = h('div');
  const tbody = h('tbody');
  const more = h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => load(false) }, 'Load older');
  const moreWrap = h('div', { class: 'ota-more', hidden: true }, more);
  const empty = h('div', { class: 'ota-empty', hidden: true }, 'Nothing logged yet.');
  const table = h('table', { class: 'ota-table' },
    h('thead', null, h('tr', null, ['Time', 'Action', 'Target', 'IP', 'Change'].map(c => h('th', null, c)))), tbody);

  root.append(h('h1', null, 'Audit log'), alerts,
    h('div', { class: 'ota-toolbar' }, q, action, refresh, count),
    h('div', { class: 'ota-table-wrap' }, table, empty), moreWrap);

  q.addEventListener('input', debounce(() => { f.q = q.value.trim().toLowerCase(); paint(); }, 120));
  action.addEventListener('change', () => { f.action = action.value; paint(); });

  const cell = (label, ...kids) => h('td', { 'data-label': label }, h('div', null, ...kids));

  function paint() {
    const kinds = [...new Set(rows.map(r => r.action))].sort();
    fill(action, h('option', { value: '' }, 'All actions'), kinds.map(k => h('option', { value: k }, k)));
    action.value = kinds.includes(f.action) ? f.action : '';
    f.action = action.value;
    const shown = rows.filter(r => (!f.action || r.action === f.action) && (!f.q || `${r.target} ${r.ip}`.toLowerCase().includes(f.q)));
    fill(tbody, shown.map(r => h('tr', null,
      h('td', { 'data-label': 'Time', title: fmtUtc(r.ts) }, h('div', null, fmtTime(r.ts))),
      cell('Action', r.action),
      cell('Target', r.target),
      cell('IP', r.ip),
      cell('Change', summary(r), detail(r)))));
    empty.hidden = shown.length > 0;
    empty.textContent = rows.length ? 'No rows match the filter.' : 'Nothing logged yet.';
    moreWrap.hidden = next === null;
    count.textContent = `${shown.length} of ${rows.length} loaded`;
  }

  async function load(fromStart) {
    more.disabled = true;
    refresh.disabled = true;
    const r = await api(`/audit?limit=${PAGE}${!fromStart && next !== null ? `&before=${next}` : ''}`);
    more.disabled = false;
    refresh.disabled = false;
    if (!r.ok) { fill(alerts, h('div', { class: 'ota-msg err' }, errorText(r))); return; }
    fill(alerts);
    rows = fromStart ? r.data.rows : rows.concat(r.data.rows);
    next = r.data.next;
    paint();
  }

  await load(true);
}
