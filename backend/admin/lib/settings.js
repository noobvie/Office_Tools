'use strict';

// Admin settings (table admin_settings: key → JSON value), read on every use so a change
// made by the break-glass CLI or another process applies to the next request.
//
//   const settings = makeSettings(db, { turnstileConfigured });
//   settings.gateLists()                 → { allowCidrs, allowCountries }   (ADMIN_ALLOW_CIDRS / _COUNTRIES)
//   settings.setGateLists(value[, { allowWide }])        → { ok, errors, value, before }
//   settings.addCidr('203.0.113.0/24'[, { allowWide }])  → same shape
//   A prefix wider than gate.MIN_PREFIX is refused unless allowWide (only the CLI's --force).
//   settings.botProvider('login')        → 'pow' | 'turnstile' | 'captcha'
//   settings.setBotProvider(surface, n)  → { ok, error? }
//   settings.powBits() / setPowBits(n)  → bits, clamped to MIN_BITS..POW_BITS_MAX
//   settings.resetLoginBotCheck()        → the login back on pow at the default difficulty
//
// Fail closed: a missing or unreadable gate row reads as two empty lists, which deny
// everyone (the deploy-menu break-glass then adds the operator's address). A bad
// provider row reads as the default provider, never as "no bot check".

const gate = require('./gate');
const { SURFACES } = require('../../lib/bot-guard');
const { DEFAULT_BITS } = require('../../lib/bot-guard/pow');
const { makeBotSettingsReader, KEYS, PROVIDERS, POW_BITS_MAX, capBits } = require('../../lib/bot-guard/settings-read');

function makeSettings(db, { turnstileConfigured = false } = {}) {
  // The reads live in lib/bot-guard/settings-read.js: the public API reads the same rows
  // and must not load admin code.
  const { read, botProvider, powBits } = makeBotSettingsReader(db);
  const setQ = db.prepare(`INSERT INTO admin_settings (key, value_json) VALUES (?, ?)
                           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`);

  function write(key, value) { setQ.run(key, JSON.stringify(value)); }

  function gateLists() {
    const v = read(KEYS.gate, null);
    return {
      allowCidrs: Array.isArray(v?.allowCidrs) ? v.allowCidrs.filter(s => typeof s === 'string') : [],
      allowCountries: Array.isArray(v?.allowCountries) ? v.allowCountries.filter(s => typeof s === 'string') : [],
    };
  }

  /** Validate, normalise and store both lists. Nothing is written when any entry is bad. */
  function setGateLists(value, opts) {
    const before = gateLists();
    const r = gate.validateGateSettings(value, opts);
    if (r.ok) write(KEYS.gate, r.value);
    return { ...r, before };
  }

  function addCidr(cidr, opts) {
    const cur = gateLists();
    return setGateLists({ allowCidrs: [...cur.allowCidrs, cidr], allowCountries: cur.allowCountries }, opts);
  }

  /** Turnstile is refused while its keys are unset: the guard would silently fall back
   *  to pow, and the admin would show a provider that is not the one running. */
  function setBotProvider(surface, name) {
    if (!SURFACES.includes(surface)) return { ok: false, error: 'unknown surface' };
    if (!PROVIDERS.includes(name)) return { ok: false, error: 'unknown provider' };
    if (name === 'turnstile' && !turnstileConfigured) {
      return { ok: false, error: 'Turnstile needs TURNSTILE_SITE_KEY and TURNSTILE_SECRET in the backend .env' };
    }
    const map = read(KEYS.botProviders, {});
    const next = { ...(map && typeof map === 'object' ? map : {}), [surface]: name };
    write(KEYS.botProviders, next);
    return { ok: true };
  }

  function setPowBits(n) { const b = capBits(n); write(KEYS.powBits, b); return b; }

  /** Break-glass for a login nobody can pass (a Turnstile outage, a difficulty set too
   *  high): the login goes back to pow at the default difficulty. Other surfaces keep their
   *  provider; the difficulty is one setting shared by every pow surface. → before/after. */
  function resetLoginBotCheck() {
    const before = { provider: botProvider('login'), powBits: powBits() };
    const map = read(KEYS.botProviders, {});
    write(KEYS.botProviders, { ...(map && typeof map === 'object' ? map : {}), login: 'pow' });
    write(KEYS.powBits, DEFAULT_BITS);
    return { before, after: { provider: 'pow', powBits: DEFAULT_BITS } };
  }

  return { gateLists, setGateLists, addCidr, botProvider, setBotProvider, powBits, setPowBits, resetLoginBotCheck, read, write };
}

module.exports = { makeSettings, KEYS, PROVIDERS, POW_BITS_MAX };
