/* ============================================================
   Office Tools — the review form (loaded by js/reviews.js once the review list has loaded)

   window.OTReviewsForm.build(ctx) → { el, fill, focus }
     ctx = { tool, el, call, token, guard, own, saved }   (all supplied by js/reviews.js)

   Posting, in order (backend/routes/reviews-public.js):
     1. the first touch of the form asks the bot check (js/reviews-guard.js) to start, so it is
        solved while the visitor types;
     2. Send waits for the check and the server's minimum fill time, then posts the review with the
        check's fields, the honeypot (named by the challenge, left empty by a person) and the
        browser token of 128 random bits;
     3. every answer spends the check, refusals included: a new one is started after each.
   The error codes the server answers with are mapped to plain sentences below.
   ============================================================ */
(function () {
  'use strict';

  const MIN_COMMENT = 10;

  // <field>_<reason> codes carry the form field they are about.
  const MSG = {
    stars_invalid: 'Choose 1 to 5 stars.',
    comment_too_short: 'Write at least 10 characters, or leave the comment empty.',
    comment_too_long: 'A comment is limited to 500 characters.',
    comment_email: 'Please leave e-mail addresses out of the comment.',
    comment_link: 'Links and web addresses are not allowed in a comment.',
    comment_repeat: 'Please do not repeat one character many times.',
    comment_letters: 'A comment needs to be mostly written words.',
    nickname_too_long: 'A nickname is limited to 30 characters.',
    nickname_email: 'A nickname cannot contain an e-mail address.',
    nickname_link: 'A nickname cannot contain a web address.',
    nickname_repeat: 'Please do not repeat one character many times in the nickname.',
    nickname_reserved: 'Please choose another nickname.',
    banned: 'Reviews from this connection are not accepted.',
    review_removed: 'Your review of this tool was removed, so a new one cannot be posted.',
    network_has_review: 'Someone on your network already reviewed this tool. Only one review per network address is accepted.',
    network_tool: 'Several reviews of this tool have already come from your network. Please try again later.',
    duplicate_text: 'That exact comment was already posted. Please write your own.',
    rate_limited: 'Too many requests. Please wait a minute.',
    bad_token: 'Your browser could not create a reviewer id. Reload the page and try again.',
    reviews_unavailable: 'Reviews are temporarily unavailable.',
    bot_check_unavailable: 'The security check is unavailable right now. Please try again later.',
    unknown_tool: 'Reviews are not open for this tool.',
    bot_check: 'The security check expired. Please press Send again.',
  };

  function errorFor(r) {
    const d = r.data;
    if (r.status === 0) return 'Cannot reach the server. Please try again.';
    if (d.error === 'rate_hour' || d.error === 'rate_day' || d.error === 'network_day') {
      const mins = Math.max(1, Math.ceil((r.retry || 60) / 60));
      return 'You have posted a lot of reviews. Please try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.';
    }
    return MSG[d.error] || 'The review could not be saved (' + r.status + ').';
  }

  function build(ctx) {
    const el = ctx.el;
    let busy = false;

    // ---- markup ----
    const form = el('form', 'otr-form');
    form.noValidate = true;
    const title = el('h3', 'otr-form-title', 'Rate this tool');
    const rate = el('fieldset', 'otr-rate');
    rate.append(el('legend', null, 'Your rating'));
    const group = el('div', 'otr-stars');
    for (let n = 1; n <= 5; n++) {         // DOM order = arrow-key order: the right arrow is the next star up
      const inp = el('input');
      inp.type = 'radio'; inp.name = 'otr-stars'; inp.value = String(n); inp.id = 'otr-star-' + n;
      const lab = el('label');
      lab.htmlFor = inp.id;
      const glyph = el('span', 'otr-glyph', '★');
      glyph.setAttribute('aria-hidden', 'true');
      lab.append(el('span', 'otr-sr', n + (n === 1 ? ' star' : ' stars')), glyph);
      group.append(inp, lab);
    }
    rate.append(group);

    const ta = el('textarea');
    ta.id = 'otr-comment'; ta.rows = 3; ta.maxLength = 500;
    ta.placeholder = 'What worked, what did not? (optional, 10 to 500 characters)';
    const nick = el('input');
    nick.type = 'text'; nick.id = 'otr-nick'; nick.maxLength = 30; nick.autocomplete = 'off'; nick.placeholder = 'Anonymous';
    const l1 = el('label', null, 'Comment (optional)'); l1.htmlFor = ta.id;
    const l2 = el('label', null, 'Nickname (optional)'); l2.htmlFor = nick.id;

    // Honeypot: a person never sees or fills it; the server refuses a filled one. Moved off screen, never display:none.
    const trap = el('div', 'otr-hp');
    trap.setAttribute('aria-hidden', 'true');
    const hp = el('input');
    hp.type = 'text'; hp.tabIndex = -1; hp.autocomplete = 'off'; hp.name = 'website';
    trap.append(el('span', null, 'Leave this field empty'), hp);

    const sendBtn = el('button', 'btn btn-primary', 'Send');
    sendBtn.type = 'submit';
    const statusEl = el('span', 'otr-status');
    statusEl.setAttribute('role', 'status');
    const errorEl = el('p', 'otr-error');
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;
    const row = el('div', 'otr-send');
    row.append(sendBtn, statusEl);
    form.append(title, rate, l1, ta, l2, nick, trap, errorEl, row,
      el('p', 'otr-fine', 'No account needed. Reviews appear straight away and may be removed later. Links and e-mail addresses are not allowed.'));

    const setStatus = function (t) { statusEl.textContent = t; };
    const showError = function (t) { errorEl.textContent = t; errorEl.hidden = !t; };
    const idle = function () { busy = false; sendBtn.disabled = false; setStatus(''); };

    /** Put the visitor's own review back into the fields (or clear them). */
    function fill() {
      const own = ctx.own();
      title.textContent = own ? 'Edit your review' : 'Rate this tool';
      ta.value = own ? own.comment || '' : '';
      nick.value = own && own.nickname !== 'Anonymous' ? own.nickname : '';
      form.querySelectorAll('input[name="otr-stars"]').forEach(function (r) { r.checked = own ? Number(r.value) === own.stars : false; });
    }

    /** The first touch of the form starts the check, so it is done by the time the visitor is. */
    function prepare() { if (!busy) ctx.guard.prepare(); }

    // ---- sending ----
    async function submit(ev) {
      ev.preventDefault();
      if (busy) return;
      const checked = form.querySelector('input[name="otr-stars"]:checked');
      const comment = ta.value.trim();
      const token = ctx.token();
      if (!checked) { showError('Choose a star rating first.'); form.querySelector('input[name="otr-stars"]').focus(); return; }
      if (comment && Array.from(comment).length < MIN_COMMENT) { showError(MSG.comment_too_short); ta.focus(); return; }
      if (!token) { showError(MSG.bad_token); return; }
      showError('');
      busy = true;
      sendBtn.disabled = true;
      setStatus('Checking…');
      let g;
      try {
        g = await ctx.guard.take(setStatus);
      } catch (e) {
        idle();
        showError(e.message === 'expired' ? MSG.bot_check : 'Your browser could not complete the security check. Reload the page and try again.');
        ctx.guard.prepare();
        return;
      }

      const body = { stars: Number(checked.value), comment: comment, nickname: nick.value.trim(), browserToken: token };
      body[g.honeypot] = hp.value;
      Object.assign(body, g.fields);
      const r = await ctx.call('POST', '/api/reviews/' + ctx.tool, body);
      idle();
      if (r.ok && r.data.review) {
        ctx.saved({ id: r.data.review.id, created: r.data.review.created, stars: r.data.review.stars, comment: r.data.review.comment, nickname: r.data.review.nickname });
        fill();
        setStatus(r.data.replaced ? 'Your review was updated. Thank you!' : 'Thank you! Your review is saved.');
      } else {
        showError(errorFor(r));
      }
      ctx.guard.prepare();     // whatever the answer, the check is spent
    }

    form.addEventListener('submit', submit);
    form.addEventListener('focusin', prepare);
    form.addEventListener('pointerdown', prepare);
    fill();
    return { el: form, fill: fill, focus: function () { ta.focus(); } };
  }

  window.OTReviewsForm = { build: build };
})();
