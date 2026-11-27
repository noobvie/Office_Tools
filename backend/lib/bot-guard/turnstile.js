'use strict';

// Cloudflare Turnstile, verified server-side.
//
//   const ts = makeTurnstile({ siteKey, secret });       // null-safe: see isConfigured()
//   ts.issue()                → { siteKey }               (the page renders the widget)
//   await ts.verify(body, req) → 'ok' | reason            (body['cf-turnstile-response'])
//
// The siteverify host is a constant, never configurable: this is a fixed-host call, so it
// stays on plain fetch rather than lib/safe-fetch.js (nothing user-supplied picks the URL).
//
// FAIL CLOSED: a timeout (5 s), a network error, a non-200, a body that is not JSON or a
// `success` that is not exactly true all refuse the form. A Turnstile outage therefore
// blocks the surfaces that use it; the operator can switch a surface back to `pow`
// (the admin login also has a break-glass over SSH: deploy.sh Option 6 → k → 7, which
// runs `admin/cli.js reset-bot`).
//
// Reasons: missing | bad (Cloudflare said no) | unavailable (could not ask) | hostname.

const { clientIp } = require('../client-ip');

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5000;
const MAX_RESPONSE_LEN = 2048;   // Cloudflare documents a 2048-character maximum
const FIELD = 'cf-turnstile-response';

function isConfigured({ siteKey, secret } = {}) {
  return typeof siteKey === 'string' && siteKey.trim() !== ''
      && typeof secret === 'string' && secret.trim() !== '';
}

/** The site's own host names, from the https origins in CORS_ORIGINS (deploy writes
 *  https://<domain> there): a token minted for the same site key on another host name is then
 *  refused. [] (no restriction) when none is set, e.g. on a developer machine. */
function hostnamesFromEnv(env = process.env) {
  const out = [];
  for (const o of String(env.CORS_ORIGINS || '').split(',').map(s => s.trim())) {
    try { const u = new URL(o); if (u.protocol === 'https:') out.push(u.hostname); } catch { /* not a URL */ }
  }
  return out;
}

function makeTurnstile({
  siteKey,
  secret,
  hostnames = [],              // optional: accept only these `hostname` values from siteverify
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  if (!isConfigured({ siteKey, secret })) throw new Error('turnstile: siteKey and secret are required');
  if (typeof fetchImpl !== 'function') throw new Error('turnstile: no fetch available');
  const allowedHosts = new Set(hostnames.map(h => String(h).toLowerCase()));

  function issue() {
    return { siteKey };
  }

  async function verify(body, req) {
    const response = body?.[FIELD];
    if (typeof response !== 'string' || response === '') return 'missing';
    if (response.length > MAX_RESPONSE_LEN) return 'bad';

    const form = new URLSearchParams({ secret, response });
    const ip = req ? clientIp(req) : '';
    if (ip) form.set('remoteip', ip);

    let data;
    try {
      const res = await fetchImpl(SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res || res.status !== 200) return 'unavailable';
      data = await res.json();
    } catch {
      return 'unavailable';
    }
    if (!data || typeof data !== 'object' || data.success !== true) return 'bad';
    if (allowedHosts.size && !allowedHosts.has(String(data.hostname || '').toLowerCase())) return 'hostname';
    return 'ok';
  }

  // Turnstile tokens are valid for 300 s at Cloudflare; that, not us, bounds their life.
  return { name: 'turnstile', ttlMs: 300_000, issue, verify };
}

module.exports = { makeTurnstile, isConfigured, hostnamesFromEnv, SITEVERIFY_URL, TURNSTILE_FIELD: FIELD, TURNSTILE_TIMEOUT_MS: TIMEOUT_MS };
