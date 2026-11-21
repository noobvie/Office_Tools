'use strict';

// Bot guard: one interface over the bot-check providers, chosen per form ("surface").
//
//   const guard = makeBotGuard({
//     providers: { pow: makePow(), captcha: makeCaptchaProvider({ captcha }), turnstile },
//     surfaces:  surface => settings.botProvider[surface],   // or a plain { login: 'pow', … }
//   });
//   guard.issue('reviews')                  → { surface, provider, stamp, honeypot, minFillMs, challenge }
//   await guard.verify('reviews', body, req) → 'ok' | reason
//
// Every surface gets, on top of its provider:
//   - a honeypot field (FIELDS.honeypot) that must arrive absent or empty;
//   - a minimum fill time measured from a SIGNED issue time. The stamp is
//     base64url("<surface>.<provider>.<iat>.<nonce>.<mac>"), so a bot cannot backdate
//     iat to skip the wait, nor reuse a stamp minted for another surface. It is single
//     use, like the provider tokens, and is burned only after the provider said ok.
//
// Checks run cheapest first — honeypot, stamp (one HMAC), then the provider — so a
// naive bot is refused before a Turnstile surface spends a network call on it.
//
// An unknown or unregistered provider name for a surface falls back to the default
// provider (pow), never to "no check": a misconfigured setting must not open a form,
// and on the login surface it must not lock the operator out either.
//
// Reasons added here: unknown_surface | honeypot | stamp_missing | stamp_bad | too_fast |
// expired | stale (the surface's provider changed since issue) | replay | busy.
// Provider reasons pass through unchanged (see pow.js, turnstile.js, captcha-adapter.js).

const crypto = require('crypto');
const { makeSigner, makeReplayMemory, msField } = require('./token');

const SURFACES = ['login', 'reviews', 'feedback'];
const DEFAULT_PROVIDER = 'pow';
const MIN_FILL_MS = 3000;
const STAMP_TTL_MS = 15 * 60_000;   // longer than any provider's own TTL; the provider expires first

const FIELDS = Object.freeze({
  stamp: 'bg_stamp',
  honeypot: 'website',   // a name autofill-happy bots like to fill; the page hides the input
});

function makeBotGuard({
  providers,
  surfaces = {},
  surfaceNames = SURFACES,
  defaultProvider = DEFAULT_PROVIDER,
  minFillMs = MIN_FILL_MS,
  stampTtlMs = STAMP_TTL_MS,
  maxUsed = 100_000,
  secret = crypto.randomBytes(32),
  now = Date.now,
} = {}) {
  if (!providers || typeof providers !== 'object') throw new Error('bot-guard: providers are required');
  const registry = {};
  for (const [name, p] of Object.entries(providers)) {
    if (!p) continue;   // an optional provider that is not configured (turnstile without keys)
    if (typeof p.issue !== 'function' || typeof p.verify !== 'function') {
      throw new Error(`bot-guard: provider "${name}" must have issue() and verify()`);
    }
    registry[name] = p;
  }
  if (!registry[defaultProvider]) throw new Error(`bot-guard: default provider "${defaultProvider}" is not registered`);

  const known = new Set(surfaceNames);
  const signer = makeSigner(secret, 'stamp');
  const replay = makeReplayMemory({ maxUsed, now });

  /** The provider NAME that serves `surface` now (after the fallback). */
  function providerName(surface) {
    const want = typeof surfaces === 'function' ? surfaces(surface) : surfaces[surface];
    return typeof want === 'string' && Object.hasOwn(registry, want) ? want : defaultProvider;
  }

  function issue(surface) {
    if (!known.has(surface)) throw new Error(`bot-guard: unknown surface "${surface}"`);
    const name = providerName(surface);
    const iat = now();
    const nonce = crypto.randomBytes(12).toString('base64url');
    return {
      surface,
      provider: name,
      stamp: signer.sign([surface, name, iat, nonce]),
      honeypot: FIELDS.honeypot,
      minFillMs,
      challenge: registry[name].issue(),
    };
  }

  async function verify(surface, body, req) {
    if (!known.has(surface)) return 'unknown_surface';
    const b = body && typeof body === 'object' ? body : {};

    const hp = b[FIELDS.honeypot];
    if (hp !== undefined && hp !== null && hp !== '') return 'honeypot';

    const rawStamp = b[FIELDS.stamp];
    if (rawStamp === undefined || rawStamp === null || rawStamp === '') return 'stamp_missing';
    const fields = signer.open(rawStamp, 4);
    if (!fields) return 'stamp_bad';
    const [sSurface, sProvider, iatStr, nonce] = fields;
    const iat = msField(iatStr);
    if (iat === null || sSurface !== surface) return 'stamp_bad';
    const t = now();
    if (iat > t) return 'stamp_bad';                 // cannot be issued in the future
    if (t - iat < minFillMs) return 'too_fast';
    if (t - iat > stampTtlMs) return 'expired';

    const name = providerName(surface);
    if (sProvider !== name) return 'stale';
    if (replay.has(nonce)) return 'replay';

    const r = await registry[name].verify(b, req);
    if (r !== 'ok') return r;
    return replay.add(nonce, iat + stampTtlMs) ? 'ok' : (replay.has(nonce) ? 'replay' : 'busy');
  }

  return { issue, verify, providerName, providers: registry, replay };
}

module.exports = { makeBotGuard, FIELDS, SURFACES, DEFAULT_PROVIDER, MIN_FILL_MS, STAMP_TTL_MS };
