'use strict';

// The bot check in front of POST /api/feedback (the feedback modal, which is also how a visitor
// reports a share link).
//
//   router.post('/api/feedback', makeFeedbackGuard({ botGuard }))      → next() when the check passes
//
// It uses the public bot guard's `feedback` surface, so the provider (PoW by default, or
// Turnstile) is the operator's choice in the admin Settings, and the honeypot and the minimum
// fill time ride on the signed stamp like every other surface. The route itself
// (office-tools-server.js) is unchanged and runs only after this passes: the full address, the
// 3 messages per 24 hours per address, the duplicate check and the notification e-mail.
//
//   400 { error: 'bot_check', reason }            the check failed (reason: missing, stale, weak, …)
//   503 { error: 'bot_check_unavailable', reason } the provider is down or its memory is full
//   429 { error: 'rate_limited' }                  too many checks from one address in a minute
//
// The per-address window bounds how often one address can spend challenges, so a flood of
// solved ones cannot fill the single-use memories for everybody.

const { makeRateLimiter } = require('../lib/rate-limit');
const { asyncRoute } = require('../lib/http-guards');

function makeFeedbackGuard({ botGuard, perMinute = 10 }) {
  const limiter = makeRateLimiter({ windowMs: 60_000, max: perMinute, message: 'rate_limited' });
  const guard = asyncRoute(async (req, res, next) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const bot = await botGuard.verify('feedback', body, req);
    if (bot === 'ok') return next();
    res.set('Cache-Control', 'no-store');
    if (bot === 'busy' || bot === 'unavailable') return res.status(503).json({ error: 'bot_check_unavailable', reason: bot });
    return res.status(400).json({ error: 'bot_check', reason: bot });
  });
  return [limiter.middleware, guard];
}

module.exports = { makeFeedbackGuard };
