'use strict';

// GET /api/donate → { address, label } of the wallet the admin marked active for
// pages/donate.html, or { address: null, label: null } when none is set (the page then
// shows the static GRIN_ADDRESS from js/config.js). Read per request so a switch in the
// admin reaches the page within the 60 s cache.

const express = require('express');
const { makeDonateReader } = require('../lib/donate-settings');
const { makeRateLimiter } = require('../lib/rate-limit');

function makeDonatePublicRoutes({ db }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const reader = makeDonateReader(db);
  const rl = makeRateLimiter({ windowMs: 60_000, max: 60, message: 'Too many requests. Please wait a minute.' });

  router.get('/api/donate', rl.middleware, (_req, res) => {
    const w = reader.active();
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ address: w ? w.address : null, label: w ? w.label : null });
  });

  return router;
}

module.exports = { makeDonatePublicRoutes };
