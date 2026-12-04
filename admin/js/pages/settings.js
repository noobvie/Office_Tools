// Settings page: the bot check of each form, the network gate of this admin, and the donate wallet.
//   Bot check   one provider per surface, one proof-of-work difficulty. The Turnstile keys stay in
//               the backend .env: this page only learns whether they are set.
//   Network     the trusted subnets and the allowed countries. The server refuses a list that would
//               not admit THIS request, so the page cannot lock you out; ranges wider than /16 (IPv4)
//               or /32 (IPv6) can only be added from the server (deploy menu or the CLI's --force).
//   Donate      a list of saved Grin wallets; the one marked "show" is what pages/donate.html
//               displays under "Send Grin" (public GET /api/donate, cached 60 s).
//   YouTube     the YouTube Downloader's server downloads on or off. Off = nginx answers /yt-api/
//               with 503 server_off and the page points visitors to its app and library tabs;
//               the tool itself stays live (pausing it would take those tabs down too).

import { api, errorText } from '../api.js';
import { h, fill } from '../ui.js';

const PROVIDER_LABEL = {
  pow: 'Proof of work (default): the visitor\'s browser solves a puzzle, no third party involved',
  captcha: 'A simple sum (a + b)',
  turnstile: 'Cloudflare Turnstile',
};

/** About how long 2^bits hashes take: 18 bits is calibrated at about a second on a mid phone. */
function estimate(bits) {
  const s = Math.pow(2, bits - 18);
  return s < 1 ? 'under a second' : s < 90 ? `about ${Math.round(s)} s` : `about ${Math.round(s / 60)} min`;
}

const lines = text => text.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);

function messages(kind, items) {
  return (items || []).length ? h('div', { class: `ota-msg ${kind}` }, items.map(t => h('div', null, t))) : null;
}

export async function render(root) {
  let data = null;
  const botOut = h('div');
  const gateOut = h('div');

  // ---- bot check ----
  const selects = new Map();
  const bits = h('input', { type: 'range', step: 1, 'aria-label': 'Proof of work difficulty' });
  const bitsText = h('div', { class: 'hint' });
  const botSave = h('button', { type: 'button', class: 'btn btn-primary', onclick: saveBot }, 'Save bot check');
  const botRows = h('div');
  bits.addEventListener('input', () => { bitsText.textContent = `${bits.value} bits: ${estimate(Number(bits.value))} on a mid-range phone, each extra bit doubles it.`; });

  function paintBot() {
    const b = data.bot;
    selects.clear();
    fill(botRows, b.surfaces.map(s => {
      if (s.fixed) return h('div', { class: 'row' }, h('label', null, s.label), h('div', { class: 'hint' }, s.note));
      const sel = h('select', { 'aria-label': `${s.label} bot check` }, s.providers.map(p => h('option', { value: p, disabled: p === 'turnstile' && !b.turnstile.configured }, `${p}${p === 'turnstile' && !b.turnstile.configured ? ' (keys not set)' : ''}`)));
      sel.value = s.provider;
      selects.set(s.name, sel);
      const hint = () => { help.textContent = PROVIDER_LABEL[sel.value] || ''; };
      const help = h('div', { class: 'hint' });
      sel.addEventListener('change', hint);
      hint();
      return h('div', { class: 'row' }, h('label', null, s.label), sel, help);
    }));
    bits.min = b.powBits.min;
    bits.max = b.powBits.max;
    bits.value = b.powBits.value;
    bits.dispatchEvent(new Event('input'));
  }

  async function saveBot() {
    botSave.disabled = true;
    const providers = {};
    for (const [name, sel] of selects) providers[name] = sel.value;
    const r = await api('/settings/bot', { method: 'PUT', body: { providers, powBits: Number(bits.value) } });
    botSave.disabled = false;
    if (!r.ok) { fill(botOut, h('div', { class: 'ota-msg err', role: 'alert' }, errorText(r))); return; }
    data.bot = r.data.bot;
    paintBot();
    fill(botOut, h('div', { class: 'ota-msg ok' }, 'Saved. The public forms use it from their next challenge.'), messages('warn', r.data.warnings));
  }

  // ---- network gate ----
  const cidrs = h('textarea', { rows: 6, 'aria-label': 'Trusted subnets', placeholder: '203.0.113.0/24\n2001:db8::/48', spellcheck: 'false' });
  const countries = h('textarea', { rows: 3, 'aria-label': 'Allowed countries', placeholder: 'VN US DE', spellcheck: 'false' });
  const you = h('div', { class: 'ota-msg' });
  const gateSave = h('button', { type: 'button', class: 'btn btn-primary', onclick: saveGate }, 'Save network gate');

  const append = (area, value) => {
    const cur = lines(area.value);
    if (value && !cur.includes(value)) area.value = [...cur, value].join('\n');
  };

  function paintGate() {
    const g = data.gate;
    cidrs.value = g.allowCidrs.join('\n');
    countries.value = g.allowCountries.join(' ');
    const y = data.you;
    fill(you, 'You are connected from ', h('b', null, y.ip), y.country ? [' (country ', h('b', null, y.country), ')'] : ' (country unknown)',
      y.via === 'cidr' ? ', admitted by a trusted subnet.' : ', admitted by country.');
  }

  async function saveGate() {
    gateSave.disabled = true;
    const r = await api('/settings/gate', { method: 'PUT', body: { allowCidrs: lines(cidrs.value), allowCountries: lines(countries.value).map(c => c.toUpperCase()) } });
    gateSave.disabled = false;
    if (!r.ok) {
      const errs = Array.isArray(r.data.errors) && r.data.errors.length ? r.data.errors : [errorText(r)];
      fill(gateOut, messages('err', errs));
      return;
    }
    data.gate = r.data.gate;
    data.you = r.data.you;
    paintGate();
    fill(gateOut, h('div', { class: 'ota-msg ok' }, 'Saved. It applies to the next request.'), messages('warn', r.data.warnings));
  }

  // ---- donate wallet ----
  const donateOut = h('div');
  const walletRows = h('div');
  const donateSave = h('button', { type: 'button', class: 'btn btn-primary', onclick: saveDonate }, 'Save donate wallet');
  const addWallet = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => { wallets.push({ label: '', address: '' }); if (wallets.length === 1) active = 0; paintDonate(); } }, 'Add wallet');
  let wallets = [];
  let active = 0;

  function paintDonate() {
    addWallet.disabled = wallets.length >= (data.donate.maxWallets || 10);
    if (!wallets.length) {
      fill(walletRows, h('div', { class: 'hint' }, 'No wallet saved: the donate page shows the address from js/config.js. Add one to switch it from here.'));
      return;
    }
    fill(walletRows, wallets.map((w, i) => {
      const radio = h('input', { type: 'radio', name: 'donate-active', 'aria-label': `Show wallet ${i + 1} on the donate page`, checked: i === active, onchange: () => { active = i; } });
      const label = h('input', { type: 'text', value: w.label, maxlength: 40, placeholder: 'Label (e.g. Main wallet)', 'aria-label': `Wallet ${i + 1} label`, oninput: e => { w.label = e.target.value; } });
      const addr = h('input', { type: 'text', class: 'ota-addr', value: w.address, placeholder: 'grin1…', spellcheck: 'false', autocomplete: 'off', 'aria-label': `Wallet ${i + 1} address`, oninput: e => { w.address = e.target.value; } });
      const del = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', 'aria-label': `Remove wallet ${i + 1}`, onclick: () => {
        wallets.splice(i, 1);
        if (active === i) active = 0; else if (active > i) active -= 1;
        paintDonate();
      } }, 'Remove');
      return h('div', { class: 'ota-wallet' }, radio, label, addr, del);
    }));
  }

  async function saveDonate() {
    donateSave.disabled = true;
    const r = await api('/settings/donate', { method: 'PUT', body: { wallets: wallets.map(w => ({ label: w.label.trim(), address: w.address.trim() })), active } });
    donateSave.disabled = false;
    if (!r.ok) {
      const errs = Array.isArray(r.data.errors) && r.data.errors.length ? r.data.errors : [errorText(r)];
      fill(donateOut, messages('err', errs));
      return;
    }
    loadDonate(r.data.donate);
    const shown = wallets[active];
    fill(donateOut, h('div', { class: 'ota-msg ok' }, shown
      ? ['Saved. The donate page shows ', h('b', null, shown.label), ' within a minute.']
      : 'Saved. No wallet left: the donate page falls back to the address in js/config.js.'));
  }

  function loadDonate(d) {
    data.donate = d;
    wallets = d.wallets.map(w => ({ ...w }));
    active = d.active;
    paintDonate();
  }

  // ---- YouTube Downloader: server downloads ----
  const ytOut = h('div');
  const ytState = h('div', { class: 'ota-msg' });
  const ytBox = h('input', { type: 'checkbox' });
  const ytSave = h('button', { type: 'button', class: 'btn btn-primary', onclick: saveYt }, 'Save YouTube downloads');

  function paintYt() {
    const y = data.ytDownload || { enabled: true, markerOk: false };
    ytBox.checked = y.enabled;
    fill(ytState, 'Server downloads are ', h('b', null, y.enabled ? 'on' : 'off'), '.',
      y.markerOk ? '' : ' The nginx marker file does not match yet, so this may not be in force: run deploy.sh → Option 6 → n, or save again.');
  }

  async function saveYt() {
    ytSave.disabled = true;
    const r = await api('/settings/yt-download', { method: 'PUT', body: { enabled: ytBox.checked } });
    ytSave.disabled = false;
    if (!r.ok) {
      const errs = Array.isArray(r.data.errors) && r.data.errors.length ? r.data.errors : [errorText(r)];
      fill(ytOut, messages('err', errs));
      return;
    }
    data.ytDownload = r.data.ytDownload;
    paintYt();
    const warned = (r.data.warnings || []).length > 0;
    fill(ytOut, warned ? null : h('div', { class: 'ota-msg ok' }, r.data.ytDownload.enabled
      ? 'Saved. The YouTube Downloader page downloads from the server again.'
      : 'Saved. The YouTube Downloader page now offers its app and offline-library tabs instead.'),
    messages('warn', r.data.warnings));
  }

  root.append(h('h1', null, 'Settings'),
    h('section', { class: 'ota-card' },
      h('h2', null, 'Bot check'),
      h('p', { class: 'hint ota-pad' }, 'Every public form and the sign-in also has a hidden trap field and a 3 second minimum fill time; this chooses the visible check.'),
      botRows,
      h('div', { class: 'row' }, h('label', null, 'Proof of work difficulty (all forms that use it)'), bits, bitsText),
      h('div', { class: 'row', id: 'turnstile-state' }),
      botOut, h('div', { class: 'foot' }, botSave)),
    h('section', { class: 'ota-card' },
      h('h2', null, 'Network gate'),
      h('p', { class: 'hint ota-pad' }, 'Anything not on these lists gets a plain 404 from the admin, page and API. A trusted subnet is always admitted; otherwise the visitor\'s country must be listed.'),
      you,
      h('div', { class: 'row' }, h('label', null, 'Trusted subnets (one per line, IPv4 or IPv6)'), cidrs,
        h('div', { class: 'ota-chips' },
          h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => append(cidrs, data.you.ip) }, 'Add my address'))),
      h('div', { class: 'row' }, h('label', null, 'Allowed countries (two-letter codes)'), countries,
        h('div', { class: 'ota-chips' },
          h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => append(countries, data.you.country) }, 'Add my country'))),
      h('p', { class: 'hint ota-pad' }, 'Ranges wider than a /16 (IPv4) or /32 (IPv6) are refused here; add one from the server with the CLI\'s --force if you really mean it. A list that would not admit you is refused.'),
      gateOut, h('div', { class: 'foot' }, gateSave)),
    h('section', { class: 'ota-card' },
      h('h2', null, 'Donate wallet'),
      h('p', { class: 'hint ota-pad' }, 'The Grin address shown under "Send Grin" on the donate page. Keep several here and pick the one to show; mainnet addresses only (grin1…, 63 characters).'),
      walletRows,
      h('div', { class: 'ota-chips' }, addWallet),
      donateOut, h('div', { class: 'foot' }, donateSave)),
    h('section', { class: 'ota-card' },
      h('h2', null, 'YouTube Downloader — server downloads'),
      h('p', { class: 'hint ota-pad' }, 'Off: the Download tab tells visitors the server is switched off and points them to Get the app / Offline library. yt-server keeps running; stop it from Option 6 if you want the memory back. Use this, not Pause: pausing the tool would also take the app and library tabs down.'),
      h('p', { class: 'hint ota-pad' }, 'Engine, home worker, download codes, limits, proxy and cache: ', h('a', { href: '#/youtube' }, 'YouTube page'), '.'),
      ytState,
      h('div', { class: 'row' }, h('label', { class: 'ota-check' }, ytBox, 'Allow downloads from this server')),
      ytOut, h('div', { class: 'foot' }, ytSave)));

  const r = await api('/settings');
  if (!r.ok) { fill(root, h('h1', null, 'Settings'), h('div', { class: 'ota-msg err' }, errorText(r))); return; }
  data = r.data;
  paintBot();
  paintGate();
  loadDonate(data.donate || { wallets: [], active: 0, maxWallets: 10 });
  paintYt();
  fill(root.querySelector('#turnstile-state'), h('label', null, 'Cloudflare Turnstile keys'),
    h('div', { class: 'hint' }, data.bot.turnstile.configured
      ? 'Set (TURNSTILE_SITE_KEY and TURNSTILE_SECRET in the backend .env). The keys are never shown here.'
      : 'Not set. Add TURNSTILE_SITE_KEY and TURNSTILE_SECRET to the backend .env and restart the services to offer Turnstile.'));
}
