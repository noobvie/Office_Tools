// Feedback inbox: the messages visitors send from the Support button, with the address they came
// from (stored in full, see the plan's privacy note), mark read / unread and delete.
// Every message is visitor text: it goes in as a text node only (ui.js h()).
// A "Report abuse" message from a public share page carries the share code: its row links to the
// Shares page to look the code up and take it down.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, fmtNum, debounce } from '../ui.js';
import { confirmDialog } from './review-dialogs.js';

const PAGE = 30;
const PAST = { read: 'marked read', unread: 'marked unread', delete: 'deleted' };

export async function render(root) {
  const f = { q: '', unreadOnly: false };
  let rows = [];
  let next = null;
  let counts = null;
  let flash = null;
  const selected = new Set();

  const q = h('input', { type: 'text', placeholder: 'Search message, page or address…', 'aria-label': 'Search feedback', autocomplete: 'off' });
  const unreadBox = h('input', { type: 'checkbox' });
  const refresh = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => load(false) }, 'Refresh');
  const count = h('span', { class: 'ota-count' });
  const stats = h('div', { class: 'ota-stats' });
  const alerts = h('div');
  const bulk = h('div', { class: 'ota-bulk', hidden: true });
  const tbody = h('tbody');
  const empty = h('div', { class: 'ota-empty', hidden: true }, 'No messages.');
  const more = h('div', { class: 'ota-more', hidden: true }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => load(true) }, 'Load older'));
  const all = h('input', { type: 'checkbox', 'aria-label': 'Select all shown' });
  const table = h('table', { class: 'ota-table' },
    h('thead', null, h('tr', null, h('th', { class: 'ota-check-col' }, all), ['Message', 'From', 'Received', 'Status', ''].map(c => h('th', null, c)))), tbody);

  root.append(h('h1', null, 'Feedback'),
    h('p', { class: 'ota-count ota-pad' }, 'Messages from the Support button. The address is shown in full: it is also in the notification e-mail. Messages are text only.'),
    stats, alerts,
    h('div', { class: 'ota-toolbar' }, q, h('label', { class: 'ota-check' }, unreadBox, 'Unread only'), refresh, count),
    bulk, h('div', { class: 'ota-table-wrap' }, table, empty), more);

  q.addEventListener('input', debounce(() => { f.q = q.value.trim(); load(false); }, 250));
  unreadBox.addEventListener('change', () => { f.unreadOnly = unreadBox.checked; load(false); });
  all.addEventListener('change', () => { for (const r of rows) (all.checked ? selected.add(r.id) : selected.delete(r.id)); paint(); });

  async function act(ids, action) {
    const r = await api('/feedback/action', { method: 'POST', body: { ids, action } });
    flash = r.ok ? { ok: true, text: `${r.data.changed} message${r.data.changed === 1 ? '' : 's'} ${PAST[action]}${r.data.missing ? ` (${r.data.missing} already gone)` : ''}.` } : { ok: false, text: errorText(r) };
    ids.forEach(i => selected.delete(i));
    load(false);
  }

  function ask(ids, action) {
    if (action !== 'delete') { act(ids, action); return; }
    confirmDialog({
      title: 'Delete', danger: true, confirmLabel: 'Delete',
      lines: [`${ids.length === 1 ? 'This message is' : `These ${ids.length} messages are`} removed for good (the audit log keeps the first 200 characters, the page, the address and the time).`],
      onYes: () => act(ids, 'delete'),
    });
  }

  function row(m) {
    const unread = m.readAt === null;
    return h('tr', null,
      h('td', { class: 'ota-check-col', 'data-label': '' }, h('input', { type: 'checkbox', checked: selected.has(m.id), 'aria-label': 'Select message', onchange: ev => { if (ev.target.checked) selected.add(m.id); else selected.delete(m.id); paintBulk(); } })),
      h('td', { 'data-label': 'Message' }, h('div', null,
        h('div', { class: 'ota-rev-top' }, h('code', null, m.page || '(no page)'), m.report ? h('span', { class: 'tag tag-warn' }, `abuse report: ${m.report.kind}`) : null),
        h('p', { class: 'ota-comment' }, m.message),
        m.report ? h('a', { class: 'btn btn-secondary btn-sm', href: `#/shares?q=${encodeURIComponent(m.report.code)}` }, `Look up ${m.report.code}`) : null)),
      h('td', { 'data-label': 'From' }, h('div', null, h('code', null, m.ip || '—'))),
      h('td', { 'data-label': 'Received' }, h('div', null, m.created === null ? '—' : fmtTime(m.created))),
      h('td', { 'data-label': 'Status' }, h('div', null, h('span', { class: unread ? 'pill pill-paused' : 'pill' }, unread ? 'unread' : 'read'),
        unread ? null : h('span', { class: 'ota-sub' }, fmtTime(m.readAt)))),
      h('td', { class: 'actions', 'data-label': '' }, h('div', { class: 'ota-acts' },
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ask([m.id], unread ? 'read' : 'unread') }, unread ? 'Mark read' : 'Mark unread'),
        h('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => ask([m.id], 'delete') }, 'Delete'))));
  }

  function paintBulk() {
    const ids = [...selected];
    bulk.hidden = ids.length === 0;
    if (!ids.length) return;
    fill(bulk, h('strong', null, `${ids.length} selected`),
      h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ask(ids, 'read') }, 'Mark read'),
      h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ask(ids, 'unread') }, 'Mark unread'),
      h('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => ask(ids, 'delete') }, 'Delete'),
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => { selected.clear(); paint(); } }, 'Clear'));
  }

  function paint() {
    fill(alerts, flash ? h('div', { class: flash.ok ? 'ota-msg ok' : 'ota-msg err' }, flash.text) : null);
    if (counts) fill(stats, [['Unread', counts.unread], ['Total', counts.total]].map(([l, n]) => h('div', { class: 'ota-stat' }, h('b', null, fmtNum(n)), h('span', null, l))));
    fill(tbody, rows.map(row));
    empty.hidden = rows.length > 0;
    more.hidden = next === null;
    all.checked = rows.length > 0 && rows.every(r => selected.has(r.id));
    count.textContent = `${rows.length} shown`;
    paintBulk();
  }

  async function load(older) {
    refresh.disabled = true;
    const p = new URLSearchParams({ limit: String(PAGE) });
    if (f.q) p.set('q', f.q);
    if (f.unreadOnly) p.set('status', 'unread');
    if (older && next !== null) p.set('before', String(next));
    const r = await api(`/feedback?${p}`);
    refresh.disabled = false;
    if (!r.ok) { flash = { ok: false, text: errorText(r) }; paint(); return; }
    rows = older ? rows.concat(r.data.rows) : r.data.rows;
    next = r.data.next;
    counts = r.data.counts;
    paint();
    flash = null;
  }

  await load(false);
}
