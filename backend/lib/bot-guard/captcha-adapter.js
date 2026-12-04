'use strict';

// The existing a+b captcha (lib/captcha.js) behind the bot-guard provider interface.
//
//   const cap = makeCaptchaProvider({ captcha: existingInstance });
//   cap.issue()        → { a, b, token }
//   await cap.verify(body) → 'ok' | 'bad' | 'missing'   (body.ans, body.ctoken)
//
// Pass the server's existing makeCaptcha() instance so a challenge fetched from
// GET /api/captcha and one issued through the guard share one single-use memory.

const { makeCaptcha, CAPTCHA_TTL_MS } = require('../captcha');

function makeCaptchaProvider({ captcha = makeCaptcha() } = {}) {
  if (!captcha || typeof captcha.issue !== 'function' || typeof captcha.verify !== 'function') {
    throw new Error('captcha-adapter: a makeCaptcha() instance is required');
  }
  return {
    name: 'captcha',
    ttlMs: CAPTCHA_TTL_MS,
    issue: () => captcha.issue(),
    verify: async body => captcha.verify(body?.ans, body?.ctoken),
  };
}

module.exports = { makeCaptchaProvider };
