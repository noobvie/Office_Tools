// Bans page: banned review authors. A ban is a keyed hash of the author's address (never the
// address), added from the Reviews page and removed here. Same table pattern as pages/tools.js.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, fmtSpan, fmtNum, debounce } from '../ui.js';
import { confirmDialog } from './review-dialogs.js';

export async function render(root) {
  let data = null;
  let loadedAt = 0;
  let flash = null;
  let query = '';
  const serverNow = () => data.now + (Date.now() - loadedAt);

  const q = h('input', { type: 'text', placeholder: 'Filter by author id or reason…', 'aria-label': 'Filter bans', autocomplete: 'off' });
  const refresh = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => load() }, 'Refresh');
  const count = h('span', { class: 'ota-count' });
  const alerts = h('div');
  const tbody = h('tbody');
  const empty = h('div', { class: 'ota-empty', hidden: true }, 'No bans.');
  const table = h('table', { class: 'ota-table' },
    h('thead', null, h('tr', null, ['Author', 'Reason', 'Until', 'Reviews', 'Banned', ''].map(c => h('th', null, c)))), tbody);

  root.append(h('h1', null, 'Bans'),
    h('p', { class: 'ota-count ota-pad' }, 'A ban stops an address from posting reviews and reports on every tool. Add one from the Reviews page (Ban author). An expired ban stays listed until you remove it.'),
    alerts, h('div', { class: 'ota-toolbar' }, q, refresh, count), h('div', { class: 'ota-table-wrap' }, table, empty));
  q.addEventListener('input', debounce(() => { query = q.value.trim().toLowerCase(); paint(); }, 120));

  const cell = (label, ...kids) => h('td', { 'data-label': label }, h('div', null, ...kids));

  function untilCell(b) {
    if (b.until === null) return cell('Until', h('span', { class: 'pill pill-retired' }, 'no expiry'));
    return cell('Until', fmtTime(b.until),
      h('span', { class: 'ota-sub' }, b.active ? `${fmtSpan(b.until - serverNow())} left` : 'expired'));
  }

  function row(b) {
    return h('tr', null,
      cell('Author', h('code', null, b.author), b.active ? null : h('span', { class: 'tag' }, 'expired')),
      cell('Reason', b.reason || h('span', { class: 'ota-sub' }, '—')),
      untilCell(b),
      cell('Reviews', `${fmtNum(b.reviews)}`, h('span', { class: 'ota-sub' }, `${fmtNum(b.visible)} visible`)),
      cell('Banned', fmtTime(b.created)),
      h('td', { class: 'actions', 'data-label': '' }, h('div', { class: 'ota-acts' },
        h('a', { class: 'btn btn-ghost btn-sm', href: `#/reviews?author=${b.author}` }, 'Their reviews'),
        h('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => confirmDialog({
          title: 'Remove this ban',
          lines: ['The author can post reviews and reports again straight away.'],
          confirmLabel: 'Unban',
          onYes: async () => {
            const r = await api(`/bans/${b.key}`, { method: 'DELETE' });
            flash = r.ok ? { ok: true, text: `Author ${b.author} unbanned.` } : { ok: false, text: errorText(r) };
            load();
          },
        }) }, 'Unban'))));
  }

  function paint() {
    if (!data) return;
    fill(alerts, flash ? h('div', { class: flash.ok ? 'ota-msg ok' : 'ota-msg err' }, flash.text) : null);
    const shown = data.bans.filter(b => !query || `${b.author} ${b.reason}`.toLowerCase().includes(query));
    fill(tbody, shown.map(row));
    empty.hidden = shown.length > 0;
    count.textContent = `${shown.length} of ${data.bans.length}`;
  }

  async function load() {
    refresh.disabled = true;
    const r = await api('/bans');
    refresh.disabled = false;
    if (!r.ok) { flash = { ok: false, text: errorText(r) }; fill(alerts, h('div', { class: 'ota-msg err' }, flash.text)); return; }
    data = r.data;
    loadedAt = Date.now();
    paint();
    flash = null;
  }

  await load();
  const tick = setInterval(paint, 60_000);        // the "left" countdowns
  return () => clearInterval(tick);
}
