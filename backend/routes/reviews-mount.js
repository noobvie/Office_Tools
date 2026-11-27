'use strict';

// Builds everything the public reviews need and returns ONE router for office-tools-server.js
// to mount: the review routes, the bot challenge route, and the bot check that runs in front
// of POST /api/feedback (routes/feedback-guard.js; the feedback route itself stays in the server).
//
//   app.use(mountReviews({ db, toolState, env: process.env }));
//
// REVIEW_SECRET keys the review and ban tables (lib/keyed-hash.js). Missing or shorter than
// 32 bytes, the write routes answer 503 and reading still works; deploy.sh generates it.

const express = require('express');
const { makeKeyedHash, MIN_SECRET_BYTES } = require('../lib/keyed-hash');
const { makeReviewStore } = require('../lib/review-store');
const { makePublicBotGuard } = require('../lib/public-bot-guard');
const { makeReviewsPublicRoutes } = require('./reviews-public');
const { makeBotGuardPublicRoutes } = require('./bot-guard-public');
const { makeFeedbackGuard } = require('./feedback-guard');

function mountReviews({ db, toolState, env = process.env, now = Date.now, limits = {} }) {
  const secret = String(env.REVIEW_SECRET || '');
  let keyed = null;
  if (Buffer.byteLength(secret, 'utf8') >= MIN_SECRET_BYTES) keyed = makeKeyedHash(secret);
  else console.warn('[reviews] REVIEW_SECRET is missing or short: posting reviews answers 503');

  const botGuard = makePublicBotGuard({ db, env, now });
  const store = makeReviewStore({ db, now });
  const router = express.Router();
  router.use(makeReviewsPublicRoutes({ toolState, store, keyed, botGuard, ...limits }));
  router.use(makeBotGuardPublicRoutes({ botGuard }));
  router.post('/api/feedback', makeFeedbackGuard({ botGuard }));
  return router;
}

module.exports = { mountReviews };
