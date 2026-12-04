'use strict';

// Spam rules for public reviews, as pure functions (no DB, no clock, no request).
//
//   validateReview({ stars, comment, nickname })
//     → { ok: true,  value: { stars, comment, nickname } }       (cleaned, ready to store)
//     → { ok: false, error: '<field>_<reason>', field }          (HTTP 400 in routes/reviews-public.js)
//   textHash(comment)  → hex sha256 of the comment folded to letters and digits ('' if none):
//                         the key of the "same text from anyone in 24 h" rule, which needs the
//                         database and so lives in lib/review-store.js.
//
// Rules (a review is a 1-5 star rating, an optional comment and an optional nickname):
//   stars     an integer 1..5
//   comment   absent or empty is fine; otherwise 10..500 characters (code points) after
//             cleaning, no URL or domain, no e-mail address, no character repeated 5 times
//             or more in a row, at least 40 % letters of any script
//   nickname  at most 30 characters, empty = "Anonymous"; no URL, domain, e-mail, 5-fold
//             repeat, and not a name that passes for the site's staff
//
// Cleaning (what is stored): NFC, line breaks unified, control characters and invisible
// characters used to hide text (zero-width space, word joiner, BOM, soft hyphen, bidi
// overrides) removed, runs of spaces collapsed, at most one blank line, trimmed.
//
// Detection runs on a second copy folded harder: NFKC (full-width letters become ASCII),
// lower case, joiners and direction marks dropped, and the usual ways of spelling a dot or
// an at-sign out ("example dot com", "name [at] mail (dot) com") turned back into '.' and '@'.
//
// Heuristics, so they err on the side of refusing a spam shape over admitting it: a domain is
// a label plus one of the TLDS below, so "Great.Net result" typed without a space is
// refused and "tool.it" is not. Letters are \p{L} plus combining marks (a decomposed
// Vietnamese vowel is still a letter); emoji, digits and punctuation are not. The repeat rule
// is literal: "100000" holds five zeros in a row.

const crypto = require('crypto');

const COMMENT_MIN = 10;
const COMMENT_MAX = 500;
const NICKNAME_MAX = 30;
const DEFAULT_NICKNAME = 'Anonymous';
const REPEAT_RUN = 5;             // this many identical characters in a row is refused
const MIN_LETTER_RATIO = 0.4;
const RAW_LIMIT = 4000;           // anything longer is refused before a regex touches it

// Top-level domains seen in link spam. Deliberately without short words that are also
// everyday English or country codes people type after a full stop (it, in, to, me, us, at).
const TLDS = [
  'com', 'net', 'org', 'info', 'biz', 'xyz', 'top', 'site', 'online', 'shop', 'store', 'app', 'dev',
  'io', 'co', 'tv', 'cc', 'ly', 'gl', 'gd', 'uk', 'de', 'fr', 'ru', 'cn', 'vn', 'br', 'au', 'ca', 'nl',
  'eu', 'tk', 'ml', 'ga', 'cf', 'gq', 'pw', 'ws', 'link', 'click', 'live', 'club', 'vip', 'work',
  'tech', 'cloud', 'page', 'blog', 'ai', 'xxx', 'porn', 'sex', 'bet', 'win', 'loan', 'icu', 'buzz',
  'fun', 'pro', 'mobi', 'asia', 'jp', 'kr',
].join('|');
// Short suffixes that are only a link when a path follows: "t.me/x", "tool.it/x".
const SHORT_TLDS = 'me|to|in|it|us|at|ch|sh|es|pl|se|is|im';

const RE = {
  // eslint-disable-next-line no-control-regex
  controls: /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g,
  hiddenStored: /[\u200b\u2060\ufeff\u00ad\u202a-\u202e\u2066-\u2069]/g,
  hiddenDetect: /[\u200b-\u200f\u2060\ufeff\u00ad\u202a-\u202e\u2066-\u2069]/g,
  dotWord: /\s*[(\[{<]\s*(?:dot|d0t|\.)\s*[)\]}>]\s*|\s+(?:dot|d0t)\s+(?=[\p{L}\p{N}])/gu,
  atWord: /\s*[(\[{<]\s*at\s*[)\]}>]\s*/gu,
  scheme: /\b(?:https?|ftp|wss?)\s*:\s*\/\//u,
  www: /\bwww\d?\s*\./u,
  domain: new RegExp(`[\\p{L}\\p{N}-]{2,}\\.(?:${TLDS})(?![\\p{L}\\p{N}])`, 'u'),
  shortLink: new RegExp(`[\\p{L}\\p{N}-]+\\.(?:${SHORT_TLDS})\\/`, 'u'),
  email: /[\p{L}\p{N}._%+-]@[\p{L}\p{N}-]/u,
  repeat: new RegExp(`(.)\\1{${REPEAT_RUN - 1},}`, 'su'),
};

const RESERVED_NICKNAME = /^(?:admin(?:istrator)?|owner|moderator|mod|staff|support|operator|official|office\s*tools|tools\.grin\.money)$/;

/** Stored form: see the header. `multiline` keeps one blank line between paragraphs. */
function clean(raw, { multiline }) {
  let s = String(raw).normalize('NFC').replace(/\r\n?|\u2028|\u2029/g, '\n');
  s = s.replace(RE.hiddenStored, '').replace(RE.controls, c => (c === '\n' ? c : ''));
  s = s.replace(/[ \t\u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, ' ');
  s = multiline ? s.replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n') : s.replace(/\s*\n\s*/g, ' ');
  return s.trim();
}

/** Detection copy: spelled-out dots and at-signs restored (see the header). */
function foldForDetection(s) {
  return s.normalize('NFKC').toLowerCase()
    .replace(RE.hiddenDetect, '')
    .replace(/[\u3002\uff61]/g, '.')
    .replace(RE.dotWord, '.')
    .replace(RE.atWord, '@');
}

const hasLink = t => RE.scheme.test(t) || RE.www.test(t) || RE.domain.test(t) || RE.shortLink.test(t);
const hasEmail = t => RE.email.test(t);
const hasRepeat = t => RE.repeat.test(t);

function letterRatio(s) {
  let letters = 0, total = 0;
  for (const ch of s) {
    if (/[\s\ufe00-\ufe0f\u200c\u200d]/u.test(ch)) continue;   // spacing and emoji glue carry no weight
    total++;
    if (/\p{L}/u.test(ch) || (/\p{M}/u.test(ch) && !/[\u20d0-\u20ff]/u.test(ch))) letters++;
  }
  return total === 0 ? 0 : letters / total;
}

const len = s => [...s].length;
const fail = (field, reason) => ({ ok: false, error: `${field}_${reason}`, field });

function checkStars(v) {
  const n = typeof v === 'string' && /^[1-5]$/.test(v) ? Number(v) : v;
  return Number.isInteger(n) && n >= 1 && n <= 5 ? { ok: true, value: n } : fail('stars', 'invalid');
}

function checkComment(v) {
  if (v === undefined || v === null) return { ok: true, value: '' };
  if (typeof v !== 'string') return fail('comment', 'type');
  if (v.length > RAW_LIMIT) return fail('comment', 'too_long');
  const s = clean(v, { multiline: true });
  if (s === '') return { ok: true, value: '' };
  if (len(s) < COMMENT_MIN) return fail('comment', 'too_short');
  if (len(s) > COMMENT_MAX) return fail('comment', 'too_long');
  const t = foldForDetection(s);
  if (hasEmail(t)) return fail('comment', 'email');
  if (hasLink(t)) return fail('comment', 'link');
  if (hasRepeat(t)) return fail('comment', 'repeat');
  if (letterRatio(s) < MIN_LETTER_RATIO) return fail('comment', 'letters');
  return { ok: true, value: s };
}

function checkNickname(v) {
  if (v === undefined || v === null) return { ok: true, value: DEFAULT_NICKNAME };
  if (typeof v !== 'string') return fail('nickname', 'type');
  if (v.length > RAW_LIMIT) return fail('nickname', 'too_long');
  const s = clean(v, { multiline: false });
  if (s === '') return { ok: true, value: DEFAULT_NICKNAME };
  if (len(s) > NICKNAME_MAX) return fail('nickname', 'too_long');
  const t = foldForDetection(s);
  if (hasEmail(t)) return fail('nickname', 'email');
  if (hasLink(t)) return fail('nickname', 'link');
  if (hasRepeat(t)) return fail('nickname', 'repeat');
  if (RESERVED_NICKNAME.test(t.replace(/[^\p{L}\p{N}. ]/gu, '').trim())) return fail('nickname', 'reserved');
  return { ok: true, value: s };
}

/** Validate and clean one submission. The first failing field wins (stars, comment, nickname). */
function validateReview(input) {
  const b = input && typeof input === 'object' ? input : {};
  const stars = checkStars(b.stars);
  if (!stars.ok) return stars;
  const comment = checkComment(b.comment);
  if (!comment.ok) return comment;
  const nickname = checkNickname(b.nickname);
  if (!nickname.ok) return nickname;
  return { ok: true, value: { stars: stars.value, comment: comment.value, nickname: nickname.value } };
}

/** Key of the "same text" rule: the comment folded to letters and digits. */
function textHash(comment) {
  const folded = String(comment || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return folded === '' ? '' : crypto.createHash('sha256').update(folded).digest('hex');
}

module.exports = {
  validateReview, textHash, clean, foldForDetection, letterRatio,
  COMMENT_MIN, COMMENT_MAX, NICKNAME_MAX, DEFAULT_NICKNAME, REPEAT_RUN, MIN_LETTER_RATIO,
};
