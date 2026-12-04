'use strict';

// Cloudflare cache purge after a tool-state change: the tool URL, the hub (its cards) and
// /sitemap.xml. Cloudflare caches 301s by default, so un-retiring a tool depends on this.
//
// Needs CF_API_TOKEN (a zone-scoped token with Zone → Cache Purge → Purge) and CF_ZONE_ID.
// Without them it does nothing and says so: the admin shows that Cloudflare may serve the
// previous state until its cache expires. Fixed API host, plain fetch (not safe-fetch: the
// address is not user-influenced). Never throws; the result is for the admin to show and
// never contains the token.

const API = 'https://api.cloudflare.com/client/v4';
const ZONE_RE = /^[a-f0-9]{32}$/;
const ID_RE = /^[a-z0-9-]{1,60}$/;
const TIMEOUT_MS = 10_000;
const NOT_CONFIGURED = 'Cloudflare purge is not set up (CF_API_TOKEN + CF_ZONE_ID): Cloudflare may serve the previous state until its cache expires.';

/** The URLs one tool-state change makes stale. `origin` is the public site origin. */
function purgeFiles(origin, toolId) {
  const base = new URL(origin);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new Error('origin must be an http(s) URL');
  if (!ID_RE.test(toolId)) throw new Error('bad tool id');
  return [new URL(`/tools/${toolId}/`, base).href, new URL('/', base).href, new URL('/sitemap.xml', base).href];
}

/** The public origin from CORS_ORIGINS (deploy.sh writes https://<domain> there first). */
function originFromEnv(env = process.env) {
  for (const o of String(env.CORS_ORIGINS || '').split(',').map(s => s.trim())) {
    try { const u = new URL(o); if (u.protocol === 'https:') return u.origin; } catch { /* not a URL */ }
  }
  return null;
}

function clean(s, max = 200) {
  // eslint-disable-next-line no-control-regex
  return String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}

/**
 * → {ok, skipped, files, status, message}. ok: Cloudflare accepted the purge. skipped: not
 * configured (or no origin), nothing was sent.
 */
async function purgeToolUrls({ token, zoneId, origin, toolId, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS }) {
  let files = [];
  try {
    if (!origin) return { ok: false, skipped: true, files, status: null, message: 'The site address is unknown, so nothing was purged.' };
    files = purgeFiles(origin, toolId);
    const tok = String(token || '').trim();
    const zone = String(zoneId || '').trim();
    if (!tok || !zone) return { ok: false, skipped: true, files, status: null, message: NOT_CONFIGURED };
    if (!ZONE_RE.test(zone)) return { ok: false, skipped: true, files, status: null, message: 'CF_ZONE_ID is not a Cloudflare zone id (32 hex characters); nothing was purged.' };
    const res = await fetchImpl(`${API}/zones/${zone}/purge_cache`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    if (res.ok && body && body.success === true) return { ok: true, skipped: false, files, status: res.status, message: 'Cloudflare cache purged.' };
    const why = Array.isArray(body?.errors) && body.errors.length
      ? body.errors.map(e => `${clean(e?.code, 12)} ${clean(e?.message)}`.trim()).join('; ')
      : `HTTP ${res.status}`;
    return { ok: false, skipped: false, files, status: res.status, message: `Cloudflare refused the purge: ${clean(why, 300)}` };
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return { ok: false, skipped: false, files, status: null, message: timeout ? 'Cloudflare did not answer in time; the purge may not have happened.' : `Purge failed: ${clean(e?.message)}` };
  }
}

module.exports = { purgeToolUrls, purgeFiles, originFromEnv, NOT_CONFIGURED };
