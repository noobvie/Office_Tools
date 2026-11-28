// Shares page: look up a short URL, paste or shared file by its code and take it down.
//
// METADATA ONLY. The page never fetches, renders or links what a stranger shared: a paste is
// described by its title, size and dates, a file by name, size and date, and a short URL's target
// is printed as text (not a link, so a click cannot take the operator there). The server does not
// send the content at all. The public routes keep no author address, so there is none to show.
// A report from a public "Report abuse" link arrives in Feedback; its row links here with ?q=<code>.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, fmtNum, fmtBytes } from '../ui.js';
import { modal } from './review-dialogs.js';

const KIND = { short: 'Short URL', paste: 'Paste', file: 'Shared file' };
const REASON_MAX = 200;

function queryFromHash() {
  const q = new URLSearchParams(location.hash.split('?')[1] || '').get('q');
  return q ? q.slice(0, 600) : '';
}

function facts(m) {
  const rows = [['Code', h('code', null, m.code)], ['Created', m.created === null ? '—' : fmtTime(m.created)],
    ['Expires', m.expires === null ? 'never' : `${fmtTime(m.expires)}${m.expired ? ' (expired, waiting for the sweeper)' : ''}`]];
  if (m.kind === 'short') rows.push(['Points to', h('code', null, m.target)], ['Shown as', 'text only: it is not a link here']);
  if (m.kind === 'paste') rows.push(['Title', m.title || '(none)'], ['Syntax', m.syntax], ['Size', `${fmtNum(m.chars)} characters`], ['Burn after read', m.burnAfterRead ? 'yes' : 'no'], ['Content', 'never shown in the admin']);
  if (m.kind === 'file') {
    rows.push(['File name', m.name || '(none)'], ['Size', `${fmtBytes(m.bytes)} recorded`],
      ['On disk', m.outside ? 'path is outside the uploads directory: it will NOT be deleted' : m.onDisk ? `yes, ${fmtBytes(m.diskBytes)}` : 'not found (already removed)'],
      ['Content', 'never shown in the admin']);
  }
  return h('dl', { class: 'ota-dl' }, rows.map(([k, v]) => [h('dt', null, k), h('dd', null, v)]));
}

export async function render(root) {
  let flash = null;
  const input = h('input', { type: 'text', placeholder: 'Code, share link or report text…', 'aria-label': 'Share code or link', autocomplete: 'off', maxlength: 600 });
  const go = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Look up');
  const alerts = h('div');
  const out = h('div');

  root.append(h('h1', null, 'Shares'),
    h('p', { class: 'ota-count ota-pad' }, 'Find a short URL, paste or shared file by its code (or paste the whole link) and take it down. Only details are shown: the content of a paste or file is never loaded here.'),
    h('form', { class: 'ota-toolbar', onsubmit: ev => { ev.preventDefault(); lookup(input.value); } }, input, go),
    alerts, out);

  function takedownDialog(m) {
    const reason = h('input', { type: 'text', maxlength: REASON_MAX, placeholder: 'Reason (kept in the audit log)', autocomplete: 'off' });
    const status = h('div', { class: 'ota-msg err', role: 'alert', hidden: true });
    const yes = h('button', { type: 'submit', class: 'btn btn-danger' }, 'Take down');
    let done = false;
    const dlg = modal('Take down', [
      h('h2', null, `Take down ${KIND[m.kind].toLowerCase()} ${m.code}`),
      h('p', { class: 'hint ota-pad' }, m.kind === 'file'
        ? 'The link stops working at once and the uploaded file is deleted from the server. This cannot be undone.'
        : 'The link stops working at once. This cannot be undone. The audit log keeps the details but not the content.'),
      h('form', { method: 'dialog', onsubmit: async ev => {
        ev.preventDefault();
        yes.disabled = true;
        const r = await api('/shares/takedown', { method: 'POST', body: { kind: m.kind, code: m.code, reason: reason.value } });
        yes.disabled = false;
        if (!r.ok) { status.textContent = errorText(r); status.hidden = false; return; }
        flash = { ok: true, text: `${KIND[m.kind]} ${m.code} taken down${r.data.fileRemoved === true ? ' and its file deleted' : r.data.leftover ? ' (its file could not be deleted: it is still in the uploads directory with a .takedown ending)' : r.data.fileRemoved === false && m.kind === 'file' ? ' (no file was deleted: see "On disk" above)' : ''}.` };
        done = true;
        dlg.close();
      } },
      h('div', { class: 'row' }, h('label', null, 'Reason'), reason), status,
      h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel'), yes)),
    ], () => { if (done) lookup(m.code); });
    reason.focus();
  }

  function paint(data) {
    fill(alerts, flash ? h('div', { class: flash.ok ? 'ota-msg ok' : 'ota-msg err' }, flash.text) : null);
    if (!data) { fill(out); return; }
    fill(out,
      data.matches.length ? data.matches.map(m => h('div', { class: 'ota-card' },
        h('h2', null, KIND[m.kind]), facts(m),
        h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-danger', onclick: () => takedownDialog(m) }, 'Take down')))) : h('div', { class: 'ota-empty' }, `Nothing is stored under the code ${data.code} (it may have expired or already been removed).`),
      data.reports.length ? h('div', { class: 'ota-card' }, h('h2', null, `Messages that mention ${data.code}`),
        data.reports.map(r => h('div', { class: 'ota-pad' }, h('div', { class: 'hint' }, `${r.created === null ? '' : fmtTime(r.created)} · ${r.read ? 'read' : 'unread'}`), h('p', { class: 'ota-comment' }, r.sample))),
        h('a', { class: 'btn btn-secondary btn-sm', href: '#/feedback' }, 'Open Feedback')) : null);
  }

  async function lookup(text) {
    const t = text.trim();
    if (!t) return;
    go.disabled = true;
    const r = await api(`/shares?q=${encodeURIComponent(t)}`);
    go.disabled = false;
    if (!r.ok) { flash = { ok: false, text: errorText(r) }; paint(null); flash = null; return; }
    input.value = r.data.code;
    paint(r.data);
    flash = null;
  }

  const first = queryFromHash();
  if (first) { input.value = first; await lookup(first); }
}
