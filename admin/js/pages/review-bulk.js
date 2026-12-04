// Mass removal on the Reviews page: act on EVERY review the current filter matches, not on the rows
// shown or ticked. Built to clean up a wave of spam or fake reviews:
//   - a panel under the filters that says how many reviews match and offers the actions;
//   - every action opens a dialog that first asks the server for a PREVIEW (what would change, how
//     many authors and networks, which tools), and above 20 rows makes the operator type a phrase
//     such as "ERASE 137". The server checks the count again and refuses when it has changed;
//   - "Reset all ratings for this tool" when the tool filter is set, with the tool id typed.
// The whole thing is one request and one audit row per action (routes/reviews-bulk.js).

import { api, errorText } from '../api.js';
import { h, fill, fmtNum } from '../ui.js';
import { modal } from './review-dialogs.js';

const BAN_PRESETS = [['1', '1 day'], ['7', '7 days'], ['30', '30 days'], ['365', '1 year'], ['', 'No expiry']];

const ACTIONS = {
  hide: { label: 'Hide all', verb: 'hide', danger: false, lines: n => `Hidden reviews leave the public list and the average. ${n} will be hidden.` },
  unhide: { label: 'Restore all', verb: 'restore', danger: false, lines: n => `${n} hidden or deleted (or reported) reviews will be shown again and approved: their reports are cleared and later reports can only flag them.` },
  delete: { label: 'Delete all', verb: 'delete', danger: true, lines: n => `${n} reviews are removed from the site but stay as tombstones: their authors still cannot post a new review of that tool.` },
  erase: { label: 'Erase all', verb: 'erase', danger: true, lines: n => `${n} reviews and their reports are removed for good; their authors may post again. Each text stays only in the audit log, as a short excerpt.` },
  ban: { label: 'Ban authors', verb: 'ban', danger: true, lines: n => `${n} authors will be banned: they can no longer post reviews or reports on any tool. The ban follows their network address, which is never stored.` },
};

/** The filter as the server wants it: only the conditions that are set. */
export function hasFilter(f) { return Object.keys(f).length > 0; }

const toolsLine = list => (list.length ? `Tools: ${list.map(t => `${t.tool} (${fmtNum(t.n)})`).join(', ')}.` : '');
const statusLine = s => `Of the matches: ${['visible', 'hidden', 'deleted'].filter(k => s[k]).map(k => `${fmtNum(s[k])} ${k}`).join(', ') || 'none'}.`;

/** The dialog of one bulk action. onDone(text) after the server did it. */
function bulkDialog({ action, filter, onDone }) {
  const a = ACTIONS[action];
  const info = h('div', { class: 'ota-pad' }, h('span', { class: 'hint' }, 'Counting…'));
  const typed = h('input', { type: 'text', autocomplete: 'off', 'aria-label': 'Typed confirmation' });
  const typedRow = h('div', { class: 'row', hidden: true }, h('label', null, 'Type the phrase to confirm'), typed);
  const days = h('select', { 'aria-label': 'Ban length' }, BAN_PRESETS.map(([v, l]) => h('option', { value: v }, l)));
  days.value = '30';
  const reason = h('input', { type: 'text', maxlength: 200, placeholder: 'Reason (kept for you only)', autocomplete: 'off' });
  const hideAll = h('input', { type: 'checkbox', checked: true });
  const banRows = h('div', { hidden: action !== 'ban' },
    h('div', { class: 'row' }, h('label', null, 'For how long'), days), h('div', { class: 'row' }, h('label', null, 'Reason'), reason),
    h('div', { class: 'row' }, h('label', { class: 'ota-check' }, hideAll, 'Also hide every review these authors have posted')));
  const status = h('div', { class: 'ota-msg err', role: 'alert', hidden: true });
  const go = h('button', { type: 'button', class: a.danger ? 'btn btn-danger' : 'btn btn-primary', disabled: true }, a.label);
  let pv = null;
  let doneText = null;
  const dlg = modal(a.label, [
    h('h2', null, `${a.label} matching the filter`),
    info, banRows, typedRow, status,
    h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel'), go),
  ], () => { if (doneText) onDone(doneText); });

  const ready = () => { go.disabled = !pv || pv.affected === 0 || pv.tooMany || (pv.needsConfirm && typed.value !== pv.phrase); };
  typed.addEventListener('input', ready);

  function paintPreview(p) {
    pv = p;
    typedRow.hidden = !p.needsConfirm;
    typedRow.querySelector('label').textContent = `Type ${p.phrase} to confirm`;
    fill(info,
      h('p', null, p.affected === 0 ? 'Nothing matches this action: no review would change.' : a.lines(fmtNum(p.affected))),
      h('p', { class: 'hint' }, `${fmtNum(p.matched)} reviews match the filter, from ${fmtNum(p.authors)} authors on ${fmtNum(p.networks)} networks. ${statusLine(p.byStatus)}`),
      h('p', { class: 'hint' }, toolsLine(p.byTool)),
      p.tooMany ? h('p', { class: 'ota-msg err' }, 'That is more than 10,000 reviews in one go. Narrow the filter first.') : null);
    ready();
  }

  api('/reviews/bulk/preview', { method: 'POST', body: { filter, action } }).then(r => {
    if (!r.ok) { fill(info, h('p', { class: 'ota-msg err' }, errorText(r))); return; }
    paintPreview(r.data);
  });

  go.addEventListener('click', async () => {
    go.disabled = true;
    const body = { filter, action, expected: pv.affected, confirm: pv.needsConfirm ? typed.value : undefined };
    if (action === 'ban') Object.assign(body, { days: days.value === '' ? null : Number(days.value), reason: reason.value, hideAll: hideAll.checked });
    const r = await api('/reviews/bulk', { method: 'POST', body });
    if (r.status === 409 && r.data.preview) { paintPreview(r.data.preview); status.textContent = r.data.detail; status.hidden = false; return; }
    if (!r.ok) { status.textContent = errorText(r); status.hidden = false; go.disabled = false; return; }
    doneText = `${fmtNum(r.data.affected)} ${action === 'ban' ? 'authors banned' : `reviews ${{ hide: 'hidden', unhide: 'restored', delete: 'deleted', erase: 'erased' }[action]}`}${r.data.hidden ? `, ${fmtNum(r.data.hidden)} more hidden` : ''}.`;
    dlg.close();
  });
}

/** Reset every rating of one tool: the typed tool id is the confirmation. */
function resetDialog({ tool, toolName, onDone }) {
  const info = h('div', { class: 'ota-pad' }, h('span', { class: 'hint' }, 'Counting…'));
  const typed = h('input', { type: 'text', autocomplete: 'off', 'aria-label': 'Tool id' });
  const status = h('div', { class: 'ota-msg err', role: 'alert', hidden: true });
  const go = h('button', { type: 'button', class: 'btn btn-danger', disabled: true }, 'Reset ratings');
  let pv = null;
  let doneText = null;
  const dlg = modal('Reset ratings', [
    h('h2', null, `Reset all ratings of ${toolName}`),
    info, h('div', { class: 'row' }, h('label', null, `Type ${tool} to confirm`), typed), status,
    h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel'), go),
  ], () => { if (doneText) onDone(doneText); });
  const ready = () => { go.disabled = !pv || pv.affected === 0 || typed.value !== tool; };
  typed.addEventListener('input', ready);
  const paintPreview = p => {
    pv = p;
    fill(info, h('p', null, p.affected === 0 ? 'This tool has no reviews.' : `All ${fmtNum(p.affected)} reviews of this tool are erased for good, whatever their status, with their reports. The average starts again from zero and every author may post again.`),
      h('p', { class: 'hint' }, statusLine(p.byStatus)));
    ready();
  };
  api('/reviews/bulk/preview', { method: 'POST', body: { filter: { tool }, action: 'erase' } }).then(r => (r.ok ? paintPreview(r.data) : fill(info, h('p', { class: 'ota-msg err' }, errorText(r)))));
  go.addEventListener('click', async () => {
    go.disabled = true;
    const r = await api('/reviews/reset-tool', { method: 'POST', body: { tool, expected: pv.affected, confirm: typed.value } });
    if (r.status === 409 && r.data.preview) { paintPreview(r.data.preview); status.textContent = r.data.detail; status.hidden = false; return; }
    if (!r.ok) { status.textContent = errorText(r); status.hidden = false; go.disabled = false; return; }
    doneText = `All ${fmtNum(r.data.affected)} ratings of ${toolName} were reset.`;
    dlg.close();
  });
}

/**
 * The panel under the filters. getFilter() → the filter body; toolName(id) → a display name; onDone(text) → reload.
 * update() re-reads the filter and the count of matches (call it after every filter change).
 */
export function bulkPanel({ getFilter, toolName, onDone }) {
  const el = h('div', { class: 'ota-bulk', hidden: true });
  let seq = 0;

  async function update() {
    const filter = getFilter();
    const mine = ++seq;
    if (!hasFilter(filter)) { el.hidden = true; return; }
    el.hidden = false;
    fill(el, h('b', null, 'Mass removal'), h('span', { class: 'ota-count' }, 'Counting the matches…'));
    const r = await api('/reviews/bulk/preview', { method: 'POST', body: { filter, action: 'hide' } });
    if (mine !== seq) return;
    const n = r.ok ? r.data.matched : null;
    const act = key => h('button', { type: 'button', class: `btn btn-sm ${ACTIONS[key].danger ? 'btn-danger' : 'btn-secondary'}`, disabled: !n, onclick: () => bulkDialog({ action: key, filter, onDone }) }, ACTIONS[key].label);
    fill(el,
      h('b', null, 'Mass removal'),
      h('span', { class: 'ota-count' }, n === null ? errorText(r) : `${fmtNum(n)} ${n === 1 ? 'review matches' : 'reviews match'} the filters above, on every page. These buttons act on all of them.`),
      ...['hide', 'unhide', 'delete', 'erase', 'ban'].map(act),
      filter.tool ? h('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => resetDialog({ tool: filter.tool, toolName: toolName(filter.tool), onDone }) }, 'Reset all ratings for this tool') : null);
  }

  return { el, update };
}
