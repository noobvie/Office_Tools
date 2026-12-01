'use strict';

// Admin routes for the bot-check, network-gate, donate-wallet and YouTube-download settings
// (behind the session).
//
//   GET /settings        → { bot, gate, donate, ytDownload, you }
//          bot  = { surfaces: [{name, label, provider, providers, fixed?, note?}],
//                   powBits: {value, min, max, default}, turnstile: {configured} }
//          gate = { allowCidrs, allowCountries, minPrefix: {ipv4, ipv6} }
//          donate = { wallets: [{label, address}], active, maxWallets }   the wallet list of pages/donate.html
//          ytDownload = { enabled, markerOk }   the YouTube Downloader's server-download switch;
//                 markerOk = the nginx marker file agrees with the stored value
//          you  ={ ip, country, via }   how THIS request was admitted
//   PUT /settings/bot    {providers: {login?, reviews?, feedback?}, powBits?}
//          → { ok, bot, warnings }. A provider must be one this surface really runs (`providers`
//          below), Turnstile only while its keys are set, powBits a whole number inside min..max.
//   PUT /settings/gate   {allowCidrs, allowCountries} → { ok, gate, you, warnings }
//          Refused when the new lists would not admit this very request ('would_lock_out'), and
//          never accepts a prefix wider than gate.MIN_PREFIX: those go in through the
//          break-glass CLI's --force only. Applies to the next request.
//   PUT /settings/donate {wallets, active} → { ok, donate }. Every address must be a mainnet
//          grin1… address; `active` picks the one the page shows (public GET /api/donate).
//   PUT /settings/yt-download {enabled} → { ok, ytDownload, warnings }. Stored, then the marker
//          file in the tool-state directory is written (off) or removed (on), see
//          lib/yt-download-switch.js. A marker I/O failure still answers 200: the value is stored
//          and a warning says it is not applied yet (Option 6 → n or the next deploy applies it).
//
// The Turnstile keys live in the backend .env and are never shown: the page learns only whether
// they are set. The public API process reads the provider and difficulty rows on every request
// (lib/bot-guard/settings-read.js), so a saved change reaches the public forms at once.
// Each save is one transaction with its audit row ('settings.bot', 'settings.gate', 'settings.donate',
// 'settings.yt_download').

const express = require('express');
const audit = require('../lib/audit');
const gate = require('../lib/gate');
const { requireSession, withTx } = require('../lib/middleware');
const { POW_BITS_MAX } = require('../../lib/bot-guard/settings-read');
const { MIN_BITS, DEFAULT_BITS } = require('../../lib/bot-guard/pow');
const donate = require('../../lib/donate-settings');
const ytSwitch = require('../../lib/yt-download-switch');

// What each surface really runs. Neither guard has a captcha provider (the a+b challenge carries
// its own answer, so offering it would remove the only per-post cost): every surface offers pow
// and turnstile. A surface whose entry carries `fixed` is shown but cannot be changed.
const SURFACES = [
  { name: 'login', label: 'Admin sign-in', providers: ['pow', 'turnstile'] },
  { name: 'reviews', label: 'Public reviews', providers: ['pow', 'turnstile'] },
  { name: 'feedback', label: 'Feedback form and abuse reports', providers: ['pow', 'turnstile'] },
];

const bad = (res, error, detail, extra) => res.status(400).json({ error, detail, ...extra });
const plain = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

function makeSettingsRoutes({ db, settings, turnstileConfigured = false, stateDir = null, now = Date.now }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const donateReader = donate.makeDonateReader(db);
  const donateView = () => ({ ...donateReader.get(), maxWallets: donate.MAX_WALLETS });
  const ytReader = ytSwitch.makeYtDownloadReader(db);
  // markerOk is false whenever the marker cannot be checked (no directory, unreadable): the page
  // then says the value is stored but maybe not in force.
  const ytView = () => {
    const { enabled } = ytReader.get();
    let markerOk = false;
    if (stateDir) {
      try { markerOk = ytSwitch.markerPresent(stateDir) === !enabled; } catch { /* unreadable: stays false */ }
    }
    return { enabled, markerOk };
  };

  // A stored value the surface cannot run (a 'captcha' saved before it was withdrawn) is what the guard runs: pow.
  const providerOf = s => { const p = settings.botProvider(s.name); return s.providers.includes(p) ? p : 'pow'; };
  const botView = () => ({
    surfaces: SURFACES.map(s => ({
      name: s.name, label: s.label, providers: s.providers, fixed: Boolean(s.fixed), note: s.note || '',
      provider: s.fixed ? s.providers[0] : providerOf(s),
    })),
    powBits: { value: settings.powBits(), min: MIN_BITS, max: POW_BITS_MAX, default: DEFAULT_BITS },
    turnstile: { configured: Boolean(turnstileConfigured) },
  });
  const gateView = () => ({ ...settings.gateLists(), minPrefix: { ipv4: gate.MIN_PREFIX.ipv4, ipv6: gate.MIN_PREFIX.ipv6 } });
  const you = req => ({ ip: req.ot.ip, country: req.ot.country, via: req.ot.via });
  const botState = () => ({ providers: Object.fromEntries(SURFACES.filter(s => !s.fixed).map(s => [s.name, providerOf(s)])), powBits: settings.powBits() });

  router.get('/settings', requireSession, (req, res) => {
    res.json({ bot: botView(), gate: gateView(), donate: donateView(), ytDownload: ytView(), you: you(req) });
  });

  router.put('/settings/bot', requireSession, (req, res) => {
    const body = plain(req.body) || {};
    const wanted = body.providers === undefined ? {} : plain(body.providers);
    if (!wanted) return bad(res, 'bad_request', 'providers must be an object of surface → provider.');
    for (const [name, provider] of Object.entries(wanted)) {
      const s = SURFACES.find(x => x.name === name);
      if (!s) return bad(res, 'unknown_surface', `Unknown surface "${String(name).slice(0, 40)}".`);
      if (s.fixed) return bad(res, 'surface_fixed', `${s.label}: ${s.note}`);
      if (!s.providers.includes(provider)) return bad(res, 'bad_provider', `${s.label} cannot use "${String(provider).slice(0, 20)}"; choose ${s.providers.join(', ')}.`);
      if (provider === 'turnstile' && !turnstileConfigured) {
        return bad(res, 'turnstile_unconfigured', 'Turnstile needs TURNSTILE_SITE_KEY and TURNSTILE_SECRET in the backend .env (then restart the services).');
      }
    }
    let bits = null;
    if (body.powBits !== undefined) {
      bits = body.powBits;
      if (!Number.isInteger(bits) || bits < MIN_BITS || bits > POW_BITS_MAX) {
        return bad(res, 'bad_pow_bits', `Difficulty is a whole number from ${MIN_BITS} to ${POW_BITS_MAX} bits.`);
      }
    }
    if (!Object.keys(wanted).length && bits === null) return bad(res, 'bad_request', 'Nothing to change.');

    const before = botState();
    const r = withTx(db, () => {
      for (const [name, provider] of Object.entries(wanted)) {
        const out = settings.setBotProvider(name, provider);
        if (!out.ok) throw Object.assign(new Error(out.error), { badRequest: out.error });
      }
      if (bits !== null) settings.setPowBits(bits);
      const after = botState();
      audit.record(db, { action: 'settings.bot', target: 'bot-guard', before, after, ip: req.ot.ip }, now());
      return after;
    });
    const warnings = [];
    if (r.providers.login === 'turnstile' && before.providers.login !== 'turnstile') {
      warnings.push('Sign-in now needs Cloudflare Turnstile. If it is unreachable nobody can sign in; the deploy menu (Option 6 → k) can switch it back to proof of work.');
    }
    if (r.powBits > 20 && r.powBits !== before.powBits) warnings.push(`At ${r.powBits} bits a phone may need several minutes for each security check.`);
    res.json({ ok: true, bot: botView(), warnings });
  });

  router.put('/settings/gate', requireSession, (req, res) => {
    const body = plain(req.body);
    if (!body || !Array.isArray(body.allowCidrs) || !Array.isArray(body.allowCountries)) {
      return bad(res, 'bad_request', 'allowCidrs and allowCountries must both be lists.');
    }
    // allowWide is never passed here: a prefix wider than gate.MIN_PREFIX comes in through the
    // break-glass CLI's --force only (a typo here must not open the network gate to a country-sized range).
    const v = gate.validateGateSettings({ allowCidrs: body.allowCidrs, allowCountries: body.allowCountries });
    if (!v.ok) return bad(res, 'invalid', v.errors.join(' '), { errors: v.errors });

    const e = gate.explain(req.ot.ip, req.ot.country, v.value);
    if (!e.allow) {
      return bad(res, 'would_lock_out',
        `These lists would lock you out: ${req.ot.ip}${req.ot.country ? ` (${req.ot.country})` : ''} is in none of them. Add your address or country first.`);
    }
    const before = settings.gateLists();
    withTx(db, () => {
      const out = settings.setGateLists(v.value);
      if (!out.ok) throw new Error(`gate settings refused after validation: ${out.errors.join(' ')}`);
      audit.record(db, { action: 'settings.gate', target: 'gate', before, after: out.value, ip: req.ot.ip }, now());
    });
    const warnings = [];
    if (req.ot.via === 'cidr' && e.via !== 'cidr') {
      warnings.push('You are now admitted by country only: the sign-in lockout exemption for trusted networks no longer covers this address.');
    }
    if (!v.value.allowCidrs.length) warnings.push('No trusted network is listed; only the country list can admit visitors.');
    res.json({ ok: true, gate: gateView(), you: { ...you(req), via: e.via }, warnings });
  });

  router.put('/settings/donate', requireSession, (req, res) => {
    const v = donate.validateDonate(plain(req.body));
    if (!v.ok) return bad(res, 'invalid', v.errors.join(' '), { errors: v.errors });
    const before = donateReader.get();
    withTx(db, () => {
      settings.write(donate.KEY, v.value);
      audit.record(db, { action: 'settings.donate', target: 'donate', before, after: v.value, ip: req.ot.ip }, now());
    });
    res.json({ ok: true, donate: donateView() });
  });

  router.put('/settings/yt-download', requireSession, (req, res) => {
    const v = ytSwitch.validateYtDownload(plain(req.body));
    if (!v.ok) return bad(res, 'invalid', v.errors.join(' '), { errors: v.errors });
    const before = ytReader.get();
    withTx(db, () => {
      settings.write(ytSwitch.KEY, v.value);
      audit.record(db, { action: 'settings.yt_download', target: 'yt-download', before, after: v.value, ip: req.ot.ip }, now());
    });
    // After the commit, so the marker always follows a stored row and never runs ahead of one.
    const warnings = [];
    try {
      ytSwitch.syncMarker(stateDir, v.value.enabled);
    } catch (e) {
      warnings.push(`Stored but not applied: the marker file could not be ${v.value.enabled ? 'removed' : 'written'} (${e.code || e.message}). Run deploy.sh → Option 6 → n, or the next deploy applies it.`);
    }
    res.json({ ok: true, ytDownload: ytView(), warnings });
  });

  return router;
}

module.exports = { makeSettingsRoutes, SURFACES };
