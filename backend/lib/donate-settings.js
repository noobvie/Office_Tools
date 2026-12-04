'use strict';

// The wallet shown under "Send Grin" on pages/donate.html (table admin_settings, key 'donate').
// Written by the admin Settings page, read by the public API (routes/donate-public.js), so this
// file loads no admin code.
//
//   value = { wallets: [{ label, address }], active: <index into wallets> }
//
//   validateDonate(input) → { ok: true, value } | { ok: false, errors: [..] }
//   makeDonateReader(db)  → { get() → value (never null), active() → { label, address } | null }
//
// A missing or broken row reads as no wallet: the page then falls back to the static
// GRIN_ADDRESS in js/config.js. Every stored address is re-checked on read, so a hand-edited
// row can never put a malformed string on the page.

const KEY = 'donate';
const MAX_WALLETS = 10;
const MAX_LABEL = 40;
// A mainnet slatepack address: 'grin1' + 58 bech32 characters (63 in all).
const ADDRESS_RE = /^grin1[02-9ac-hj-np-z]{58}$/;

const EMPTY = Object.freeze({ wallets: [], active: 0 });

function validateDonate(input) {
  const errors = [];
  const v = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  if (!v || !Array.isArray(v.wallets)) return { ok: false, errors: ['wallets must be a list.'] };
  if (v.wallets.length > MAX_WALLETS) return { ok: false, errors: [`At most ${MAX_WALLETS} wallets.`] };

  const wallets = [];
  const seen = new Set();
  v.wallets.forEach((w, i) => {
    const n = i + 1;
    const label = typeof w?.label === 'string' ? w.label.trim() : '';
    const address = typeof w?.address === 'string' ? w.address.trim().toLowerCase() : '';
    if (!label) errors.push(`Wallet ${n}: a label is required.`);
    else if (label.length > MAX_LABEL) errors.push(`Wallet ${n}: the label is longer than ${MAX_LABEL} characters.`);
    if (!ADDRESS_RE.test(address)) errors.push(`Wallet ${n}: not a mainnet Grin address (grin1… , 63 characters).`);
    else if (seen.has(address)) errors.push(`Wallet ${n}: the same address is listed twice.`);
    seen.add(address);
    wallets.push({ label, address });
  });

  const active = v.active;
  if (wallets.length && (!Number.isInteger(active) || active < 0 || active >= wallets.length)) {
    errors.push('Choose which wallet the donate page shows.');
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { wallets, active: wallets.length ? active : 0 } };
}

function makeDonateReader(db) {
  const getQ = db.prepare('SELECT value_json FROM admin_settings WHERE key = ?');

  function get() {
    const row = getQ.get(KEY);
    if (!row) return { ...EMPTY, wallets: [] };
    let parsed;
    try { parsed = JSON.parse(row.value_json); } catch { return { ...EMPTY, wallets: [] }; }
    const r = validateDonate(parsed);
    return r.ok ? r.value : { ...EMPTY, wallets: [] };
  }

  function active() {
    const v = get();
    return v.wallets[v.active] || null;
  }

  return { get, active };
}

module.exports = { KEY, MAX_WALLETS, MAX_LABEL, ADDRESS_RE, validateDonate, makeDonateReader };
