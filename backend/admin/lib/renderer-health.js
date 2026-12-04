'use strict';

// Is the public API's tool-state renderer reachable with the secret nginx uses?
//
// nginx hands every request for a non-live tool to GET /internal/tool-page/<id> on the
// public API with X-OT-Internal. When the API does not accept that secret (started before it
// was generated, or an .env that differs) or is down, nginx turns each such request into a
// 503: paused and hidden tools, which should answer 200, stay 503 and drop out of the index.
// Nothing else shows it, so the admin asks the renderer the same question itself, with the
// secret from its own environment (the two services share one .env), and the Tools page
// shows a banner when the answer is not "yes".
//
// The probe uses an id no tool has: a renderer that accepts the secret answers 404
// {error:'no_page'}, one that rejects it answers 404 {error:'not_found'}. This checks the
// API side; the secret nginx itself holds is checked by the deploy (lib/nginx_toolstate.sh).

const http = require('http');

const PROBE_ID = 'ot-health-probe';
const CACHE_MS = 30_000;
const TIMEOUT_MS = 2000;
const MIN_SECRET_BYTES = 32;

const REJECTED = 'The public API does not accept the tool-state secret, so every paused, hidden or retired tool answers 503 instead of its page. Run deploy Option 5, or restart office-tools-api after checking OT_INTERNAL_SECRET in its .env.';

function probe({ port, secret, timeoutMs }) {
  return new Promise(resolve => {
    const down = why => resolve({ ok: false, code: 'unreachable', message: `The public API on 127.0.0.1:${port} did not answer (${why}): paused, hidden and retired tools answer 503 until it is back.` });
    const req = http.request({
      host: '127.0.0.1', port, path: `/internal/tool-page/${PROBE_ID}`, method: 'GET',
      headers: { 'X-OT-Internal': secret }, timeout: timeoutMs,
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { if (body.length < 512) body += c; });
      res.on('end', () => {
        let err = null;
        try { err = JSON.parse(body).error; } catch { /* not JSON */ }
        if (res.statusCode === 404 && err !== 'no_page') resolve({ ok: false, code: 'rejected', message: REJECTED });
        else resolve({ ok: true, code: 'ok', message: '' });
      });
    });
    req.on('timeout', () => { req.destroy(); down('timeout'); });
    req.on('error', e => down(e.code || 'error'));
    req.end();
  });
}

/** → { check({fresh}) → Promise<{ok, code, message, checkedAt}> }, cached for 30 s. */
function makeRendererHealth({ port = 3001, secret = '', now = Date.now, ttlMs = CACHE_MS, timeoutMs = TIMEOUT_MS } = {}) {
  let cached = null;
  let at = -Infinity;
  async function check({ fresh = false } = {}) {
    const t = now();
    if (!fresh && cached && t - at < ttlMs && t >= at) return cached;
    let r;
    if (Buffer.byteLength(String(secret || ''), 'utf8') < MIN_SECRET_BYTES) {
      r = { ok: false, code: 'no_secret', message: 'OT_INTERNAL_SECRET is missing for the admin server, so the tool-state renderer cannot be checked. Run deploy Option 5.' };
    } else {
      r = await probe({ port, secret, timeoutMs });
    }
    cached = { ...r, checkedAt: t };
    at = t;
    return cached;
  }
  return { check };
}

module.exports = { makeRendererHealth, PROBE_ID };
