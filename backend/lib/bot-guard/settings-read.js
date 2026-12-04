'use strict';

// Read side of the bot-guard settings (table admin_settings, written by the admin server).
// The public API reads them through this file so that it never loads admin code; the admin
// settings module (admin/lib/settings.js) uses the same reader, so both processes agree on
// what a stored value means.
//
//   const r = makeBotSettingsReader(db);
//   r.botProvider('reviews')   → 'pow' | 'turnstile' | 'captcha'   (anything else reads as pow)
//   r.powBits()                → difficulty, clamped to MIN_BITS..POW_BITS_MAX
//   r.read(key, fallback)      → the JSON value stored under `key`, or `fallback`
//
// Read per call (a prepared point query) so a change made in the admin applies to the next
// request. A missing or unparsable row reads as the fallback: a bad provider row is the
// default provider, never "no bot check".

const { DEFAULT_PROVIDER } = require('./index');
const { clampBits, DEFAULT_BITS } = require('./pow');

const KEYS = Object.freeze({ gate: 'gate', botProviders: 'bot_providers', powBits: 'pow_bits' });
// Highest difficulty the settings accept or return. Each bit doubles the work: 24 bits is
// ~16 M hashes, tens of seconds in a phone's Web Worker; 32 (pow.js's own ceiling) would be
// tens of minutes, a form nobody can complete. A stored value above it reads as this.
const POW_BITS_MAX = 24;
const PROVIDERS = Object.freeze(['pow', 'turnstile', 'captcha']);

const capBits = n => Math.min(POW_BITS_MAX, clampBits(n));

function makeBotSettingsReader(db) {
  const getQ = db.prepare('SELECT value_json FROM admin_settings WHERE key = ?');

  function read(key, fallback) {
    const row = getQ.get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value_json); } catch { return fallback; }
  }

  function botProvider(surface) {
    const map = read(KEYS.botProviders, {});
    const want = map && typeof map === 'object' ? map[surface] : undefined;
    return PROVIDERS.includes(want) ? want : DEFAULT_PROVIDER;
  }

  function powBits() { return capBits(read(KEYS.powBits, DEFAULT_BITS)); }

  return { read, botProvider, powBits };
}

module.exports = { makeBotSettingsReader, KEYS, PROVIDERS, POW_BITS_MAX, capBits };
