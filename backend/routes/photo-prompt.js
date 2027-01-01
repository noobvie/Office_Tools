'use strict';

// POST /api/photo/prompt { text } → { commands } for the photo editor's prompt box.
//
// Every call spends the operator's Gemini quota: 10 a minute per visitor, and a budget for the whole server
// (PHOTO_PROMPT_DAILY_MAX, default 500 calls per UTC day). Without a key it answers 503 with configured:false,
// and the page goes on with what it understands by itself. What was typed is not logged.

const express = require('express');
const { makeRateLimiter } = require('../lib/rate-limit');
const { makeDailyBudget } = require('../lib/outbound-guards');
const { makePhotoPrompt, LONGEST } = require('../lib/photo-prompt');

function makePhotoPromptRoutes({ key, model, env = process.env, fetch, log }) {
  const router = express.Router({ caseSensitive: true, strict: true });
  const rl = makeRateLimiter({ windowMs: 60_000, max: 10, message: 'That was a lot at once. Please wait a minute.' });
  const budget = makeDailyBudget(Math.max(1, parseInt(env.PHOTO_PROMPT_DAILY_MAX, 10) || 500));
  const commandsFor = key ? makePhotoPrompt({ key, model, fetch, log }) : null;

  router.post('/api/photo/prompt', rl.middleware, async (req, res) => {
    if (!commandsFor) return res.status(503).json({ error: 'No AI model is set up here.', configured: false });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > LONGEST) return res.status(400).json({ error: `Write up to ${LONGEST} characters.` });
    if (!budget.take()) return res.status(429).json({ error: 'The AI model has reached its limit for today. Simple words still work.' });
    try {
      res.json({ commands: await commandsFor(text) });
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : 'The AI model is unavailable right now. Please try again later.' });
    }
  });

  return router;
}

module.exports = { makePhotoPromptRoutes };
