'use strict';

// The bot guard of the PUBLIC API process (the admin server builds its own for the login).
//
//   const guard = makePublicBotGuard({ db, env });
//   guard.issue('reviews') / await guard.verify('reviews', body, req)    (lib/bot-guard/index.js)
//
// Providers: pow (difficulty from the admin's pow_bits setting) and turnstile when
// TURNSTILE_SITE_KEY + TURNSTILE_SECRET are in the environment. The a+b captcha is NOT offered
// here: its challenge carries its own answer (a + b in the JSON), so it costs a bot nothing and
// would remove the only per-post cost; a stored 'captcha' setting reads as pow.
// The provider of each surface is the admin's choice, read from admin_settings on every
// request through lib/bot-guard/settings-read.js (never admin code); an unset or unknown one
// is pow. Secrets are per process, so a restart voids the challenges on screen.

const { makeBotGuard } = require('./bot-guard');
const { makePow } = require('./bot-guard/pow');
const { makeTurnstile, isConfigured, hostnamesFromEnv } = require('./bot-guard/turnstile');
const { makeBotSettingsReader } = require('./bot-guard/settings-read');

const PUBLIC_SURFACES = ['reviews', 'feedback'];
const STAMP_TTL_MS = 5 * 60_000;     // as long as a proof-of-work token: a spent stamp is remembered no longer than that

function makePublicBotGuard({ db, env = {}, now = Date.now, turnstile } = {}) {
  const settings = makeBotSettingsReader(db);
  const ts = { siteKey: env.TURNSTILE_SITE_KEY, secret: env.TURNSTILE_SECRET };
  return makeBotGuard({
    providers: {
      pow: makePow({ bits: () => settings.powBits(), now }),
      turnstile: turnstile !== undefined ? turnstile : (isConfigured(ts) ? makeTurnstile({ ...ts, hostnames: hostnamesFromEnv(env) }) : null),
    },
    surfaces: surface => settings.botProvider(surface),
    surfaceNames: PUBLIC_SURFACES,
    stampTtlMs: STAMP_TTL_MS,
    now,
  });
}

module.exports = { makePublicBotGuard, PUBLIC_SURFACES };
