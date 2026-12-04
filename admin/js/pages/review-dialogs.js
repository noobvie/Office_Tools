// The small modal dialogs of the Reviews and Bans pages: a confirmation, the owner reply, the
// ban form and the list of a review's reporters. Same pattern as tool-dialog.js: a native <dialog>, built with h() only, removed when
// closed. Each opener returns nothing; the outcome comes back through its callback.

import { api, errorText } from '../api.js';
import { h, fmtTime } from '../ui.js';

const BAN_PRESETS = [['1', '1 day'], ['7', '7 days'], ['30', '30 days'], ['365', '1 year'], ['', 'No expiry']];
const REPLY_MAX = 500;
const REASON_MAX = 200;

/** Show `kids` in a modal; `run(dlg)` receives the dialog so a button can close it. */
export function modal(label, kids, onClose) {
  const dlg = h('dialog', { class: 'ota-dialog', 'aria-label': label }, kids);
  dlg.addEventListener('close', () => { dlg.remove(); if (onClose) onClose(); });
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}

/** Yes/no. `danger` colours the confirm button. onYes runs after the dialog has closed. */
export function confirmDialog({ title, lines, confirmLabel, danger = false, onYes }) {
  let yes = false;
  const dlg = modal(title, [
    h('h2', null, title),
    lines.map(l => h('p', { class: 'hint ota-pad' }, l)),
    h('div', { class: 'foot' },
      h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel'),
      h('button', { type: 'button', class: danger ? 'btn btn-danger' : 'btn btn-primary', onclick: () => { yes = true; dlg.close(); } }, confirmLabel)),
  ], () => { if (yes) onYes(); });
}

/** Edit the owner reply of one review. onSaved(reply) after a successful save. */
export function replyDialog({ review, onSaved }) {
  const text = h('textarea', { rows: 4, maxlength: REPLY_MAX, placeholder: 'Shown under the comment as "Reply from the site owner". Empty removes it.' });
  text.value = review.reply || '';
  const counter = h('div', { class: 'hint' });
  const paint = () => { counter.textContent = `${[...text.value].length}/${REPLY_MAX}`; };
  text.addEventListener('input', paint);
  paint();
  const status = h('div', { class: 'ota-msg err', role: 'alert', hidden: true });
  const save = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Save reply');
  let saved = null;
  const dlg = modal('Owner reply', [
    h('h2', null, 'Owner reply'),
    h('div', { class: 'hint' }, `${review.toolName} · ${review.nickname} · ${review.stars} stars`),
    h('p', { class: 'ota-comment' }, review.comment || '(no comment)'),
    h('form', { method: 'dialog', onsubmit: async ev => {
      ev.preventDefault();
      save.disabled = true;
      const r = await api(`/reviews/${review.id}/reply`, { method: 'PUT', body: { reply: text.value } });
      save.disabled = false;
      if (!r.ok) { status.textContent = errorText(r); status.hidden = false; return; }
      saved = r.data.reply;
      dlg.close();
    } },
    h('div', { class: 'row' }, text, counter), status,
    h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel'), save)),
  ], () => { if (saved !== null) onSaved(saved); });
  text.focus();
}

/** Ban the authors of `reviews` (rows of GET /reviews). onDone(result) after a successful ban. */
export function banDialog({ reviews, onDone }) {
  const days = h('select', { 'aria-label': 'Ban length' }, BAN_PRESETS.map(([v, l]) => h('option', { value: v }, l)));
  days.value = '30';
  const reason = h('input', { type: 'text', maxlength: REASON_MAX, placeholder: 'Reason (kept for you only)', autocomplete: 'off' });
  const hideAll = h('input', { type: 'checkbox', checked: true });
  const status = h('div', { class: 'ota-msg err', role: 'alert', hidden: true });
  const go = h('button', { type: 'submit', class: 'btn btn-danger' }, 'Ban');
  let result = null;
  const dlg = modal('Ban author', [
    h('h2', null, reviews.length === 1 ? 'Ban this author' : `Ban the authors of ${reviews.length} reviews`),
    h('p', { class: 'hint ota-pad' }, 'The ban follows the author\'s network address on every tool: they can no longer post reviews or reports. The address itself is never stored, so the ban cannot show who it is.'),
    h('form', { method: 'dialog', onsubmit: async ev => {
      ev.preventDefault();
      go.disabled = true;
      const body = { reviewIds: reviews.map(r => r.id), days: days.value === '' ? null : Number(days.value), reason: reason.value, hideAll: hideAll.checked };
      const r = await api('/bans', { method: 'POST', body });
      go.disabled = false;
      if (!r.ok) { status.textContent = errorText(r); status.hidden = false; return; }
      result = r.data;
      dlg.close();
    } },
    h('div', { class: 'row' }, h('label', null, 'For how long'), days),
    h('div', { class: 'row' }, h('label', null, 'Reason'), reason),
    h('div', { class: 'row' }, h('label', { class: 'ota-check' }, hideAll, 'Also hide every review they have posted')),
    status,
    h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel'), go)),
  ], () => { if (result) onDone(result); });
}


/** Who reported `review`, as keyed prefixes (never an address), with a way to ban them all. onDone(result) after a ban. */
export function reportersDialog({ review, onDone }) {
  const body = h('div', { class: 'ota-pad' }, h('span', { class: 'hint' }, 'Loading…'));
  const days = h('select', { 'aria-label': 'Ban length' }, BAN_PRESETS.map(([v, l]) => h('option', { value: v }, l)));
  days.value = '30';
  const reason = h('input', { type: 'text', maxlength: REASON_MAX, placeholder: 'Reason (kept for you only)', autocomplete: 'off' });
  const status = h('div', { class: 'ota-msg err', role: 'alert', hidden: true });
  const go = h('button', { type: 'button', class: 'btn btn-danger', hidden: true }, 'Ban these reporters');
  let result = null;
  const dlg = modal('Reporters', [
    h('h2', null, `Reports of this review (${review.reports})`),
    h('p', { class: 'hint ota-pad' }, 'A review is hidden automatically once three different networks have reported it. Reporters are shown as the first characters of a keyed hash, so you can tell them apart without an address. A ban follows the reporting network address on every tool.'),
    body, status,
    h('div', { class: 'row' }, h('label', null, 'Ban length'), days), h('div', { class: 'row' }, h('label', null, 'Reason'), reason),
    h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Close'), go),
  ], () => { if (result) onDone(result); });
  go.addEventListener('click', async () => {
    go.disabled = true;
    const r = await api('/bans', { method: 'POST', body: { reportersOf: [review.id], days: days.value === '' ? null : Number(days.value), reason: reason.value } });
    go.disabled = false;
    if (!r.ok) { status.textContent = errorText(r); status.hidden = false; return; }
    result = r.data;
    dlg.close();
  });
  api(`/reviews/${review.id}/reports`).then(r => {
    const list = r.ok ? r.data.reports : [];
    body.replaceChildren(...(list.length
      ? list.map(x => h('div', { class: 'hint' }, `${x.author || 'no key'} · network ${x.net || '-'} · ${fmtTime(x.ts)}`, x.counts ? '' : ' · over the daily allowance, not counted', x.banned ? ' · banned' : ''))
      : [h('span', { class: 'hint' }, r.ok ? 'No reports are stored for this review.' : errorText(r))]));
    go.hidden = !list.some(x => x.author && !x.banned);
  });
}
