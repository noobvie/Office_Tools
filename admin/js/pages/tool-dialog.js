// The "change state" dialog of the Tools page: the fields that apply to the chosen state,
// the client-side checks the server repeats, and the result (marker files + Cloudflare
// purge) the operator needs to read before trusting that the change is live everywhere.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, toLocalInput, fromLocalInput } from '../ui.js';

const HOUR = 3_600_000;
const STATES = [
  ['live', 'Live'], ['maintenance', 'Maintenance'], ['paused', 'Paused'], ['hidden', 'Hidden'], ['retired', 'Retired'],
];
const HELP = {
  live: 'Served normally.',
  maintenance: 'A short planned outage: the page answers 503 with a Retry-After, and the tool API is off. After the end time plus 1 h it is served as paused.',
  paused: 'The page stays up (200) with a notice instead of the tool; its API is off. Still listed in the sitemap.',
  hidden: 'Reachable by link but marked noindex; removed from the sitemap, the hub, the sidebar and search. Its API is off.',
  retired: 'Permanent 301 redirect to another tool or a hub category; removed from the sitemap, the hub, the sidebar and search. Browsers that saw the redirect may keep it for up to an hour after you undo it.',
};
const WITH_MESSAGE = new Set(['maintenance', 'paused', 'hidden']);
const CHIP_HOURS = [1, 2, 4, 12, 24, 48];

/** The Cloudflare outcome as a message block, with a "Purge again" button after a failure. */
function purgeBlock(p, toolId) {
  const urls = Array.isArray(p.files) && p.files.length ? h('ul', null, p.files.map(u => h('li', null, u))) : null;
  const box = h('div', { class: p.ok ? 'ota-msg ok' : p.skipped ? 'ota-msg warn' : 'ota-msg err' },
    h('div', null, p.message || (p.ok ? 'Cloudflare cache purged.' : 'Cloudflare was not purged.')), urls);
  if (p.ok || p.skipped) return box;
  const again = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: async () => {
    again.disabled = true;
    const r = await purgeAgain(toolId);
    box.replaceWith(r.ok ? purgeBlock(r.data.purge || {}, toolId) : h('div', { class: 'ota-msg err' }, errorText(r)));
  } }, 'Purge again');
  box.append(again);
  return box;
}

/** POST a repeat purge for one tool (audited by the server). → the api() result */
export function purgeAgain(toolId) {
  return api(`/tools/${encodeURIComponent(toolId)}/purge`, { method: 'POST', body: {} });
}

function resultView(r, toolId) {
  const out = [];
  const was = r.before ? r.before.state : 'live';
  const now = r.after ? r.after.state : 'live';
  out.push(h('div', { class: 'ota-msg ok' }, `Saved: ${was} → ${now}.`));
  if (r.warnings && r.warnings.length) out.push(h('div', { class: 'ota-msg warn' }, r.warnings.map(w => h('div', null, w))));
  out.push(r.files && r.files.ok
    ? h('div', { class: 'ota-msg ok' }, 'nginx markers and the sitemap are updated.')
    : h('div', { class: 'ota-msg err' }, `nginx may still serve the previous state: ${(r.files && (r.files.detail || r.files.error)) || 'the files could not be written'}.`));
  out.push(purgeBlock(r.purge || {}, toolId));
  if (r.renderer && r.renderer.ok === false && now !== 'live') out.push(h('div', { class: 'ota-msg err' }, r.renderer.message));
  return out;
}

/**
 * @param {object} o
 * @param {object} o.tool        a row of GET /tools
 * @param {object} o.data        the whole GET /tools answer (limits, anchors, every tool)
 * @param {() => number} o.serverNow
 * @param {(changed:boolean) => void} o.onClose
 */
export function openStateDialog({ tool, data, serverNow, onClose }) {
  const maxMs = data.limits.maintenanceMaxMs;
  const messageMax = data.limits.messageMax;
  let changed = false;
  let sending = false;

  const start = tool.expired ? 'paused' : tool.state;
  const radios = STATES.map(([value, label]) => h('label', null,
    h('input', { type: 'radio', name: 'state', value, checked: value === start, onchange: sync }), label));
  const help = h('div', { class: 'hint' });

  const until = h('input', { type: 'datetime-local', step: 60 });
  const chips = CHIP_HOURS.map(hrs => h('button', {
    type: 'button', class: 'btn btn-secondary btn-sm',
    onclick: () => { until.value = toLocalInput(Math.floor((serverNow() + hrs * HOUR) / 60_000) * 60_000); },
  }, `+${hrs} h`));
  if (tool.state === 'maintenance' && !tool.expired && tool.until) until.value = toLocalInput(tool.until);

  const message = h('textarea', { maxlength: messageMax, rows: 3, placeholder: 'Shown to visitors on the page (optional)' });
  message.value = tool.message || '';
  const counter = h('div', { class: 'hint' });
  message.addEventListener('input', () => { counter.textContent = `${[...message.value].length}/${messageMax}`; });
  counter.textContent = `${[...message.value].length}/${messageMax}`;

  const live = data.tools.filter(t => t.id !== tool.id && t.inRegistry && !t.draft && t.state === 'live')
    .sort((a, b) => a.name.localeCompare(b.name));
  const redirect = h('select', null,
    h('option', { value: '' }, 'Choose where visitors go…'),
    h('optgroup', { label: 'Live tools' }, live.map(t => h('option', { value: t.id }, `${t.icon} ${t.name} (${t.id})`))),
    h('optgroup', { label: 'Hub categories' }, (data.anchors || []).map(a => h('option', { value: a }, `Hub ${a}`))));
  if (tool.redirect_to) redirect.value = tool.redirect_to;

  const rowUntil = h('div', { class: 'row' },
    h('label', null, 'Maintenance ends (your local time, at most 48 h from now)'), until,
    h('div', { class: 'ota-chips' }, chips),
    h('div', { class: 'hint' }, 'The page tells search engines to come back at this time.'),
    tool.maintenance_since && !tool.expired
      ? h('div', { class: 'hint' }, `This maintenance began ${fmtTime(tool.maintenance_since)}; one stretch is capped at 48 hours in total, however often it is saved. Set paused or live to start a new one.`)
      : null);
  const rowMessage = h('div', { class: 'row' }, h('label', null, 'Message'), message, counter);
  const rowRedirect = h('div', { class: 'row' }, h('label', null, 'Redirect visitors to'), redirect);
  const note = h('div', { class: 'ota-msg warn' });
  const status = h('div', { class: 'ota-msg err', role: 'alert', hidden: true });
  const apply = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Apply');
  const cancel = h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => dlg.close() }, 'Cancel');
  const form = h('form', { method: 'dialog', onsubmit: submit },
    h('div', { class: 'row' }, h('div', { class: 'ota-radios' }, radios), help),
    rowUntil, rowMessage, rowRedirect, note, status,
    h('div', { class: 'foot' }, cancel, apply));

  const dlg = h('dialog', { class: 'ota-dialog', 'aria-label': `Change state of ${tool.name}` },
    h('h2', null, `${tool.icon} ${tool.name}`),
    h('div', { class: 'hint' }, `${tool.id} · now ${tool.expired ? 'maintenance overran → paused' : tool.state}${tool.draft ? ' · draft' : ''}`),
    form);

  function chosen() { return form.elements.state.value; }

  function sync() {
    const s = chosen();
    help.textContent = HELP[s];
    rowUntil.hidden = s !== 'maintenance';
    rowMessage.hidden = !WITH_MESSAGE.has(s);
    rowRedirect.hidden = s !== 'retired';
    note.hidden = !(s === 'hidden' || s === 'retired' || (s === 'live' && tool.draft));
    note.textContent = s === 'live' ? 'This is a draft in the registry: it stays hidden to visitors until it is released in js/common.js.'
      : 'This removes the tool from the sitemap, the hub, the sidebar and search once Cloudflare and browsers refresh.';
  }

  function fail(text) { status.textContent = text; status.hidden = false; }

  async function submit(ev) {
    ev.preventDefault();
    if (sending) return;
    status.hidden = true;
    const state = chosen();
    const payload = { state };
    if (WITH_MESSAGE.has(state)) payload.message = message.value;
    if (state === 'maintenance') {
      const t = fromLocalInput(until.value);
      if (!Number.isFinite(t)) return fail('Pick when maintenance ends.');
      if (t <= serverNow()) return fail('The end time must be in the future.');
      if (t > serverNow() + maxMs) return fail('Maintenance can last at most 48 hours; use Paused for longer.');
      payload.until = t;
    }
    if (state === 'retired') {
      if (!redirect.value) return fail('Choose where visitors should go.');
      payload.redirect_to = redirect.value;
    }
    sending = true;
    apply.disabled = true;
    apply.textContent = 'Applying…';
    const r = await api(`/tools/${encodeURIComponent(tool.id)}/state`, { method: 'PUT', body: payload });
    sending = false;
    if (!r.ok) {
      apply.disabled = false;
      apply.textContent = 'Apply';
      return fail(errorText(r));
    }
    changed = true;
    fill(dlg,
      h('h2', null, `${tool.icon} ${tool.name}`),
      h('div', { class: 'ota-result' }, resultView(r.data, tool.id)),
      h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn btn-primary', onclick: () => dlg.close() }, 'Done')));
  }

  dlg.addEventListener('close', () => { dlg.remove(); onClose(changed); });
  document.body.append(dlg);
  sync();
  dlg.showModal();
  return dlg;
}
