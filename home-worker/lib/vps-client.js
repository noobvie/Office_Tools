'use strict';

// HTTP client for the worker API on the VPS (backend routes/yt-worker.js). The worker only
// ever calls out; nothing listens on the home PC.
//
//   makeClient({ baseUrl, key, fetchImpl, timeoutMs })   baseUrl = the API base ("…/yt-api/");
//                                     routes are relative to <baseUrl>worker/
//     .post(route, body, opts)          JSON POST; `protocol: 1` is added to every body
//     .put(route, query, buf, headers)  raw body (upload chunks)
//     .get(route)
//   Each resolves { status, body } (body = parsed JSON or null) for any HTTP answer, and throws
//   an Error with .network = true when the VPS could not be reached or timed out. Two answers
//   throw instead of resolving, because no caller can do anything useful with them:
//     401 → .code 'bad_key'          (the key was rotated or mistyped)
//     426 → .code 'upgrade_required' (the VPS speaks a newer protocol)
//
// The key travels only in the Authorization header. `redirect: 'manual'` keeps it from
// following a redirect to another host; a 3xx answer is returned like any other status and
// callers treat it as an error. Error messages are built here from the route and status only,
// never from headers.

const PROTOCOL = 1;
// Every real answer is a small JSON object. A larger body (a compromised or broken VPS) is
// cut off here instead of being read into memory whole.
const MAX_ANSWER_BYTES = 1024 * 1024;

/** The body as text, or throws (.tooLarge) once it passes `max` bytes. */
async function readCapped(res, max) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      try { await reader.cancel(); } catch { /* already closed */ }
      const e = new Error('answer too large');
      e.tooLarge = true;
      throw e;
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts).toString('utf8');
}

function makeClient({ baseUrl, key, fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

  async function request(method, route, { json, raw, query, headers = {}, timeout = timeoutMs, signal } = {}) {
    const u = new URL(`worker/${route}`, base);
    if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
    const h = { Authorization: `Bearer ${key}`, Accept: 'application/json', ...headers };
    let body;
    if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify({ protocol: PROTOCOL, ...json }); }
    if (raw !== undefined) { h['Content-Type'] = 'application/octet-stream'; body = raw; }
    const signals = [AbortSignal.timeout(timeout)];
    if (signal) signals.push(signal);
    let res;
    try {
      res = await fetchImpl(u.href, { method, headers: h, body, redirect: 'manual', signal: AbortSignal.any(signals) });
    } catch (e) {
      const err = new Error(`${method} ${route}: ${e?.name === 'TimeoutError' ? 'timed out' : 'VPS unreachable'}${e?.cause?.code ? ` (${e.cause.code})` : ''}`);
      err.network = true;
      err.aborted = Boolean(signal?.aborted);
      throw err;
    }
    let text = '';
    try { text = await readCapped(res, MAX_ANSWER_BYTES); } catch (e) {
      const err = new Error(`${method} ${route}: ${e.tooLarge ? 'the answer was larger than any real one' : 'the answer was cut off'}`);
      err.network = true;
      throw err;
    }
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (res.status === 401) {
      const err = new Error('the VPS refused the worker key (401) - rotate the key in the web admin and run install.ps1 -Reconfigure');
      err.code = 'bad_key';
      throw err;
    }
    if (res.status === 426) {
      const err = new Error('the VPS needs a newer worker (426) - run the latest install.ps1');
      err.code = 'upgrade_required';
      throw err;
    }
    return { status: res.status, body: parsed };
  }

  return {
    post: (route, json, opts = {}) => request('POST', route, { ...opts, json }),
    put: (route, query, raw, headers = {}, opts = {}) => request('PUT', route, { ...opts, query, raw, headers }),
    get: (route, opts = {}) => request('GET', route, opts),
  };
}

/** The error code in a backend error body, or ''. */
function errorCode(body) {
  return typeof body?.error?.code === 'string' ? body.error.code : '';
}

module.exports = { makeClient, errorCode, PROTOCOL, MAX_ANSWER_BYTES };
