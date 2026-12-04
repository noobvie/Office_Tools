'use strict';

// GET /api/bot/challenge?surface=reviews
//   → the bot-guard challenge for a public form (lib/bot-guard/index.js `issue`):
//     { surface, provider, stamp, honeypot, minFillMs, challenge }. The page solves
//     `challenge` (pow: a Web Worker; captcha: shows a + b; turnstile: the widget), keeps
//     `stamp`, and posts both back with the form. Never cached: every answer is single use.
//   400 { error: 'unknown_surface' } for anything but the public surfaces (the admin login
//   has its own endpoint on the admin server).
//
// Issuing is stateless and cheap (an HMAC), so the limit is a plain per-address window; the
// nginx zones in front are the coarse one.

const express = require('express');
const { makeRateLimiter } = require('../lib/rate-limit');
const { PUBLIC_SURFACES } = require('../lib/public-bot-guard');

function makeBotGuardPublicRoutes({ botGuard }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const limiter = makeRateLimiter({ windowMs: 60_000, max: 60, message: 'Too many requests. Please wait a minute.' });

  router.get('/api/bot/challenge', limiter.middleware, (req, res) => {
    const surface = req.query.surface;
    res.set('Cache-Control', 'no-store');
    if (typeof surface !== 'string' || !PUBLIC_SURFACES.includes(surface)) return res.status(400).json({ error: 'unknown_surface' });
    return res.json(botGuard.issue(surface));
  });

  return router;
}

module.exports = { makeBotGuardPublicRoutes };
