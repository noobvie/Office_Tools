// YouTube page → Download codes card, and the "shown once" dialog it shares with the worker key.
//
// A code is shown in full exactly once, in the dialog that follows "Create code"; after that the
// server keeps only a keyed hash and the list shows its last four characters (…WXYZ). Each code
// carries a number of downloads; a failed or cancelled download is given back automatically.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, fmtNum, toLocalInput, fromLocalInput } from '../ui.js';
import { modal, confirmDialog } from './review-dialogs.js';

const STATE_PILL = { active: 'pill pill-live', disabled: 'pill pill-hidden', expired: 'pill pill-retired', exhausted: 'pill pill-maintenance' };
const STATE_WORD = { active: 'Active', disabled: 'Disabled', expired: 'Expired', exhausted: 'Used up' };
const MAX_DOWNLOADS = 10000;
const LABEL_MAX = 60;

const cell = (label, ...kids) => h('td', { 'data-label': label }, h('div', null, ...kids));
const errBox = () => h('div', { class: 'ota-msg err', role: 'alert', hidden: true });
const showErr = (box, r) => { box.textContent = errorText(r); box.hidden = false; };

/** A secret the server returns once (a download code, the worker key): a read-only field, a
 *  copy button and a warning. Closing the dialog is the last chance to see it. */
export function onceDialog({ title, secret, lines = [] }) {
  const field = h('input', { type: 'text', class: 'ota-secret', readonly: true, value: secret, spellcheck: 'false', autocomplete: 'off', 'aria-label': title });
  const note = h('div', { class: 'hint', role: 'status' });
  const copy = h('button', { type: 'button', class: 'btn btn-primary', onclick: async () => {
    try {
      await navigator.clipboard.writeText(secret);
      note.textContent = 'Copied to the clipboard.';
    } catch {
      field.select();
      note.textContent = 'Copying is blocked here: the text is selected, press Ctrl+C (or ⌘C).';
    }
  } }, 'Copy');
  const dlg = modal(title, [
    h('h2', null, title),
    h('div', { class: 'ota-msg warn' }, 'Shown only this once. The server keeps no readable copy: once this window is closed it cannot be shown again (make a new one instead).'),
    lines.map(l => h('p', { class: 'hint ota-pad' }, l)),
    h('div', { class: 'row' }, field, note),
    h('div', { class: 'foot' }, copy, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'I have saved it')),
  ]);
  field.addEventListener('focus', () => field.select());
  field.focus();
}

function expiryText(c) {
  if (c.expiresAt === null) return 'never';
  return fmtTime(c.expiresAt);
}

/** Builds the card; returns { el, load }. */
export function codesCard() {
  let codes = [];
  let flash = null;
  const alerts = h('div');
  const tbody = h('tbody');
  const empty = h('div', { class: 'ota-empty', hidden: true }, 'No codes yet.');
  const count = h('span', { class: 'ota-count' });
  const table = h('table', { class: 'ota-table' },
    h('thead', null, h('tr', null, ['Code', 'Downloads', 'State', 'Expires', 'Last used', ''].map(c => h('th', null, c)))), tbody);

  // ---- create form ----
  const downloads = h('input', { type: 'number', min: 1, max: MAX_DOWNLOADS, step: 1, value: 10, 'aria-label': 'Downloads' });
  const label = h('input', { type: 'text', maxlength: LABEL_MAX, placeholder: 'Who it is for (only you see this)', autocomplete: 'off', 'aria-label': 'Label' });
  const expiry = h('input', { type: 'datetime-local', 'aria-label': 'Expires (optional)' });
  const createErr = errBox();
  const create = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Create code');

  async function onCreate(ev) {
    ev.preventDefault();
    createErr.hidden = true;
    const exp = fromLocalInput(expiry.value);
    create.disabled = true;
    const r = await api('/youtube/codes', { method: 'POST', body: { downloads: Number(downloads.value), label: label.value, expiresAt: Number.isFinite(exp) ? exp : null } });
    create.disabled = false;
    if (!r.ok) { showErr(createErr, r); return; }
    label.value = '';
    expiry.value = '';
    onceDialog({
      title: 'New download code',
      secret: r.data.code,
      lines: [`${fmtNum(r.data.row.total)} download${r.data.row.total === 1 ? '' : 's'}${r.data.row.label ? ` · ${r.data.row.label}` : ''}${r.data.row.expiresAt ? ` · expires ${fmtTime(r.data.row.expiresAt)}` : ''}. Give it to the person who may download; they type it on the YouTube Downloader page. Dashes and upper/lower case do not matter.`],
    });
    flash = { ok: true, text: `Code …${r.data.row.hint} created.` };
    load();
  }

  // ---- row actions ----
  async function patch(c, body, okText) {
    const r = await api(`/youtube/codes/${c.id}`, { method: 'PATCH', body });
    flash = r.ok ? { ok: true, text: okText } : { ok: false, text: errorText(r) };
    load();
    return r;
  }

  function addDialog(c) {
    const n = h('input', { type: 'number', min: 1, max: MAX_DOWNLOADS, step: 1, value: 10, 'aria-label': 'Downloads to add' });
    const status = errBox();
    const go = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Add');
    const dlg = modal('Add downloads', [
      h('h2', null, `Add downloads to …${c.hint}`),
      h('p', { class: 'hint ota-pad' }, `Now ${fmtNum(c.used)} used of ${fmtNum(c.total)}. The total may not exceed ${fmtNum(MAX_DOWNLOADS)}.`),
      h('form', { method: 'dialog', onsubmit: async ev => {
        ev.preventDefault();
        go.disabled = true;
        const r = await api(`/youtube/codes/${c.id}`, { method: 'PATCH', body: { addDownloads: Number(n.value) } });
        go.disabled = false;
        if (!r.ok) { showErr(status, r); return; }
        flash = { ok: true, text: `…${c.hint}: now ${fmtNum(r.data.row.remaining)} left of ${fmtNum(r.data.row.total)}.` };
        dlg.close();
      } },
      h('div', { class: 'row' }, h('label', null, 'Downloads to add'), n), status,
      h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel'), go)),
    ], () => load());
    n.focus();
  }

  function editDialog(c) {
    const lab = h('input', { type: 'text', maxlength: LABEL_MAX, value: c.label, autocomplete: 'off', 'aria-label': 'Label' });
    const exp = h('input', { type: 'datetime-local', 'aria-label': 'Expires', value: c.expiresAt === null ? '' : toLocalInput(c.expiresAt) });
    const status = errBox();
    const go = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Save');
    const dlg = modal('Edit code', [
      h('h2', null, `Edit …${c.hint}`),
      h('form', { method: 'dialog', onsubmit: async ev => {
        ev.preventDefault();
        const body = {};
        if (lab.value !== c.label) body.label = lab.value;
        // Only a changed expiry is sent: an unchanged past expiry would be refused as "not in the future".
        const was = c.expiresAt === null ? '' : toLocalInput(c.expiresAt);
        if (exp.value !== was) { const t = fromLocalInput(exp.value); body.expiresAt = Number.isFinite(t) ? t : null; }
        if (!Object.keys(body).length) { dlg.close(); return; }
        go.disabled = true;
        const r = await api(`/youtube/codes/${c.id}`, { method: 'PATCH', body });
        go.disabled = false;
        if (!r.ok) { showErr(status, r); return; }
        flash = { ok: true, text: `…${c.hint} saved.` };
        dlg.close();
      } },
      h('div', { class: 'row' }, h('label', null, 'Label'), lab),
      h('div', { class: 'row' }, h('label', null, 'Expires'), exp, h('div', { class: 'hint' }, 'Empty = never. Your browser\'s time zone.')),
      status,
      h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel'), go)),
    ], () => load());
    lab.focus();
  }

  function row(c) {
    return h('tr', null,
      cell('Code', h('code', null, `…${c.hint}`), c.label ? h('span', { class: 'ota-sub' }, c.label) : null),
      cell('Downloads', `${fmtNum(c.used)} / ${fmtNum(c.total)}`, h('span', { class: 'ota-sub' }, `${fmtNum(c.remaining)} left`)),
      cell('State', h('span', { class: STATE_PILL[c.state] || 'pill' }, STATE_WORD[c.state] || c.state)),
      cell('Expires', expiryText(c)),
      cell('Last used', c.lastUsed ? fmtTime(c.lastUsed) : h('span', { class: 'ota-sub' }, 'never')),
      h('td', { class: 'actions', 'data-label': '' }, h('div', { class: 'ota-acts' },
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => patch(c, { enabled: !c.enabled }, `…${c.hint} ${c.enabled ? 'disabled' : 'enabled'}.`) }, c.enabled ? 'Disable' : 'Enable'),
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => addDialog(c) }, 'Add downloads'),
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => editDialog(c) }, 'Edit'),
        h('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => confirmDialog({
          title: `Delete code …${c.hint}`,
          lines: ['The code stops working at once and cannot be brought back. Downloads already running finish; nothing is refunded to a deleted code.'],
          confirmLabel: 'Delete', danger: true,
          onYes: async () => {
            const r = await api(`/youtube/codes/${c.id}`, { method: 'DELETE' });
            flash = r.ok ? { ok: true, text: `Code …${c.hint} deleted.` } : { ok: false, text: errorText(r) };
            load();
          },
        }) }, 'Delete'))));
  }

  function paint() {
    fill(alerts, flash ? h('div', { class: flash.ok ? 'ota-msg ok' : 'ota-msg err' }, flash.text) : null);
    flash = null;
    fill(tbody, codes.map(row));
    empty.hidden = codes.length > 0;
    const active = codes.filter(c => c.state === 'active');
    count.textContent = `${codes.length} code${codes.length === 1 ? '' : 's'}, ${active.length} active, ${fmtNum(active.reduce((a, c) => a + c.remaining, 0))} downloads left on active codes`;
  }

  async function load() {
    const r = await api('/youtube/codes');
    if (!r.ok) { flash = { ok: false, text: errorText(r) }; codes = []; paint(); return; }
    codes = r.data.codes;
    paint();
  }

  const el = h('section', { class: 'ota-card ota-wide', id: 'yt-codes' },
    h('h2', null, 'Download codes'),
    h('p', { class: 'hint ota-pad' }, 'While "Require a download code" is on, every download from this server costs one download from a code. Failed or cancelled downloads are given back. A code is shown only when it is created.'),
    h('form', { class: 'ota-fields', onsubmit: onCreate },
      h('div', { class: 'row' }, h('label', null, 'Downloads'), downloads),
      h('div', { class: 'row' }, h('label', null, 'Label'), label),
      h('div', { class: 'row' }, h('label', null, 'Expires (optional)'), expiry),
      h('div', { class: 'row ota-fields-end' }, create)),
    createErr, alerts,
    h('div', { class: 'ota-toolbar' }, count),
    h('div', { class: 'ota-table-wrap' }, table, empty));

  return { el, load };
}
