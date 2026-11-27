/* ============================================================
   Office Tools — the bot check of the review widget (loaded by js/reviews.js)

   window.OTReviewsGuard.create(ctx) → { prepare, take }       ctx = { call, self, box, surface? }
     call     the widget's request helper → { ok, status, data }
     self     a URL ending in js/reviews.js (the Web Worker sits next to it)
     box      an element a Turnstile widget may be drawn into
     surface  which bot-check surface to ask for: 'reviews' (default) or 'feedback'
              (the feedback form in js/common.js uses this same code)

   One check per write, for posting a review and for reporting one (backend/lib/bot-guard):
     1. GET /api/bot/challenge?surface=<surface>  → a signed stamp and a provider challenge;
     2. it is solved in the background: proof of work in js/pow-worker.js (a Web Worker) or the
        Turnstile widget, as the operator chose;
     3. take() waits for the server's minimum fill time and hands back the fields to post.
   Every answer spends the challenge, refusals included, so take() forgets it and the next
   prepare() (or take()) fetches a new one. prepare() is called on the first touch of the form, so
   the work is done by the time the visitor is; a plain page view never fetches or solves anything.

   take(status) → Promise<{ fields, honeypot }>   fields = bg_stamp plus the solution
     rejects with Error('expired') when the stamp went stale before it could be used, and with
     Error('challenge' | 'solve' | 'unsupported') when no check could be completed.
   ============================================================ */
(function () {
  'use strict';

  const REFRESH_MS = 4 * 60 * 1000;    // a proof-of-work token lives 5 min; renew before it dies
  const FILL_MARGIN_MS = 150;
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  function create(ctx) {
    let ch = null, solved = null, worker = null, seq = 0, started = false, refreshTimer = null, status = null, queue = Promise.resolve();

    const stopWorker = function () { if (worker) { worker.terminate(); worker = null; } };
    const say = function (t) { if (status) status(t); };

    function solvePow(c, mine) {
      return new Promise(function (resolve, reject) {
        try { worker = new Worker(ctx.self.replace(/reviews\.js(?=[?#]|$)/, 'pow-worker.js')); } catch (e) { reject(e); return; }
        worker.onmessage = function (e) {
          if (e.data.solution) resolve({ pow_token: c.challenge.token, pow_solution: e.data.solution });
          else if (e.data.error) reject(new Error(e.data.error));
          else if (e.data.progress && mine === seq) say('Security check running…');
        };
        worker.onerror = function () { reject(new Error('worker')); };
        worker.postMessage({ token: c.challenge.token, bits: c.challenge.bits });
      });
    }

    function solveTurnstile(c) {
      return new Promise(function (resolve, reject) {
        const mount = function () {
          window.turnstile.render(ctx.box, { sitekey: c.challenge.siteKey, callback: function (t) { resolve({ 'cf-turnstile-response': t }); }, 'error-callback': function () { reject(new Error('turnstile')); } });
        };
        if (window.turnstile) { mount(); return; }
        const s = document.createElement('script');
        s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        s.async = true;
        s.onload = mount;
        s.onerror = function () { reject(new Error('turnstile load')); };
        document.head.appendChild(s);
      });
    }

    /** Fetch a fresh challenge and start solving it. Safe to call again at any time. */
    async function start() {
      const mine = ++seq;
      started = true;
      clearTimeout(refreshTimer);
      stopWorker();
      ctx.box.replaceChildren();
      ch = null;
      solved = null;
      const r = await ctx.call('GET', '/api/bot/challenge?surface=' + (ctx.surface || 'reviews'));
      if (mine !== seq) return;
      if (!r.ok || !r.data.provider) {
        started = false;                 // the next touch tries again
        solved = Promise.reject(new Error('challenge'));
        solved.catch(function () { /* reported to whoever calls take() */ });
        return;
      }
      ch = r.data;
      ch.at = performance.now();
      let p;
      if (ch.provider === 'pow') p = solvePow(ch, mine);
      else if (ch.provider === 'turnstile') p = solveTurnstile(ch);
      else p = Promise.reject(new Error('unsupported'));
      solved = p;
      p.then(function () { if (mine === seq) stopWorker(); }, function () { /* reported to whoever calls take() */ });
      refreshTimer = setTimeout(function () { if (mine === seq && !queueBusy) start(); }, REFRESH_MS);
    }

    let queueBusy = false;
    function prepare() { if (!started && !queueBusy) start(); }

    async function takeNow() {
      if (!started) start();
      let fields;
      try {
        while (!solved) await sleep(100);
        fields = await solved;
      } catch (e) {
        started = false;
        throw new Error(e && /^(challenge|unsupported)$/.test(e.message) ? e.message : 'solve');
      }
      const c = ch;
      if (!c) { started = false; throw new Error('expired'); }
      const wait = c.minFillMs + FILL_MARGIN_MS - (performance.now() - c.at);
      if (wait > 0) await sleep(wait);
      started = false; ch = null; solved = null;      // spent, whatever the server answers
      clearTimeout(refreshTimer);
      return { fields: Object.assign({ bg_stamp: c.stamp }, fields), honeypot: c.honeypot || 'website' };
    }

    /** One caller at a time: a report and a review never share a challenge. */
    function take(onStatus) {
      const run = queue.then(function () { queueBusy = true; status = onStatus || null; return takeNow(); })
        .finally(function () { queueBusy = false; status = null; });
      queue = run.catch(function () { /* the next caller starts clean */ });
      return run;
    }

    return { prepare: prepare, take: take };
  }

  window.OTReviewsGuard = { create: create };
})();
