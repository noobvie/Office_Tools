'use strict';

// lib/review-rules.js: the spam rules as a table of inputs and the error each one earns.
// Invisible characters are built with String.fromCodePoint so the cases stay readable.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const rules = require('../lib/review-rules');

const ZWSP = String.fromCodePoint(0x200b);
const RLO = String.fromCodePoint(0x202e);
const BEL = String.fromCodePoint(7);
const fullwidth = s => [...s].map(c => (c === '.' ? String.fromCodePoint(0xff0e) : String.fromCodePoint(c.charCodeAt(0) + 0xfee0))).join('');

const review = (comment, extra = {}) => rules.validateReview({ stars: 5, comment, ...extra });
const err = (comment, extra) => { const r = review(comment, extra); return r.ok ? 'ok' : r.error; };

describe('comments that must pass', () => {
  const GOOD = [
    ['English', 'Works great, the results are clear and fast.'],
    ['Vietnamese, precomposed', 'Công cụ rất hữu ích, dùng dễ và nhanh. Cảm ơn bạn!'],
    ['Vietnamese, decomposed (NFD)', 'Công cụ rất hữu ích, dùng dễ và nhanh. Cảm ơn bạn!'.normalize('NFD')],
    ['Chinese', '这个工具非常好用，推荐给大家！'],
    ['Russian', 'Очень удобный и быстрый инструмент.'],
    ['text with emoji', 'Great tool 😀👍 saved me hours of work'],
    ['an IP address in the text', 'It showed 1.1.1.1 as my address, correct'],
    ['numbers and a version', 'Version 2.0 is fast, I rate it 4.5 out of 5'],
    ['a sentence typed with the usual full stop', 'Great tool. Thanks for building it!'],
    ['"dot" as a plain word', 'I like the polka dot dress filter here'],
    ['four repeated letters', 'Gooood tool and really fast to use'],
    ['exactly 40 % letters', 'abcdefgh 12 1313 34 56 78'],
    ['two paragraphs', 'First paragraph is good.\n\nSecond one too, thanks.'],
  ];
  for (const [name, text] of GOOD) test(name, () => assert.equal(err(text), 'ok'));

  test('no comment at all is fine, and stored as an empty string', () => {
    for (const c of [undefined, null, '', '   ', '\n\t ']) assert.deepEqual(review(c).value, { stars: 5, comment: '', nickname: 'Anonymous' });
  });

  test('a decomposed comment is stored in NFC', () => {
    const nfc = 'Công cụ rất hữu ích, dùng dễ và nhanh.';
    assert.equal(review(nfc.normalize('NFD')).value.comment, nfc);
  });
});

describe('comments that must be refused', () => {
  const BAD = [
    ['https URL', 'Visit https://spam.example/x now please', 'comment_link'],
    ['URL with spaces around the scheme', 'go to HTTP :// foo bar baz please', 'comment_link'],
    ['www', 'check www.spam-site.biz for deals', 'comment_link'],
    ['bare domain', 'go to example.com for more info', 'comment_link'],
    ['IDN-ish domain', 'tin tức tại bao-moi.vn nhé các bạn', 'comment_link'],
    ['"example dot com"', 'example dot com is great, try it out', 'comment_link'],
    ['"example [dot] com"', 'try example [dot] com today, friends', 'comment_link'],
    ['"example (dot) com"', 'try example (dot) com maybe, friends', 'comment_link'],
    ['"(.)" for the dot', 'try example(.)com maybe, friends ok', 'comment_link'],
    ['full-width letters', `${fullwidth('example.com')} is a cool site`, 'comment_link'],
    ['zero-width space inside the domain', `try exa${ZWSP}mple.com now please`, 'comment_link'],
    ['messenger short link', 'join t.me/spamgroup now please friend', 'comment_link'],
    ['e-mail address', 'mail me at john@example.org please', 'comment_email'],
    ['obfuscated e-mail', 'mail john (at) example (dot) org please', 'comment_email'],
    ['obfuscated e-mail, no domain after', 'write to john [at] gmail and say hi', 'comment_email'],
    ['five repeated letters', 'Goooood tool really, very nice', 'comment_repeat'],
    ['five repeated marks', '!!!!! great tool here, thanks', 'comment_repeat'],
    ['five repeated emoji', '😀😀😀😀😀 great tool, thanks!', 'comment_repeat'],
    ['repeat hidden by zero-width spaces', `Greaaa${ZWSP}a${ZWSP}a tool, thanks a lot`, 'comment_repeat'],
    ['repeat across case', 'OoOoO what a tool, thanks', 'comment_repeat'],
    ['digits only', '12345 67890 123 456 789', 'comment_letters'],
    ['emoji only', '😀😀👍👍❤❤ 👍😀👍😀 👍😀', 'comment_letters'],
    ['under 40 % letters', 'abcdefg 12 1313 34 56 78', 'comment_letters'],
    ['nine characters', 'Good tool', 'comment_too_short'],
    ['not text', 12345678901234, 'comment_type'],
    ['an object', { a: 1 }, 'comment_type'],
    ['501 characters', `${'abcd '.repeat(99)}abcdef`, 'comment_too_long'],
    ['a huge body, refused before any pattern runs', 'a '.repeat(3000), 'comment_too_long'],
  ];
  for (const [name, text, code] of BAD) test(name, () => assert.equal(err(text), code));

  test('the length limits are inclusive: 10 and 500 characters pass', () => {
    assert.equal(err('Good tools'), 'ok');
    assert.equal(err(`${'abcd '.repeat(99)}abcde`), 'ok');
  });

  test('length counts characters, not UTF-16 units', () => {
    assert.equal(err('Tốt lắm 👍👍👍👍'), 'ok');                       // 12 characters
    assert.equal(err('😀😀 ok'), 'comment_too_short');
  });
});

describe('cleaning', () => {
  test('control, bidi and zero-width characters go; spaces collapse; blank lines are limited', () => {
    const r = review(`  Great${ZWSP}   tool ${RLO}really\u0007 good\r\n\r\n\r\n\r\nthanks  `);
    assert.equal(r.value.comment, 'Great tool really good\n\nthanks');
  });

  test('the folded form catches a link the stored text still shows as typed', () => {
    const r = review('Visit EXAMPLE.COM today please');
    assert.equal(r.error, 'comment_link');
  });
});

describe('stars', () => {
  for (const v of [1, 2, 3, 4, 5, '4']) test(`${JSON.stringify(v)} is accepted`, () => assert.equal(rules.validateReview({ stars: v }).value.stars, Number(v)));
  for (const v of [0, 6, 3.5, -1, '0', '4.5', 'x', '', null, undefined, true, [5], {}, NaN]) {
    test(`${JSON.stringify(v)} is refused`, () => assert.equal(rules.validateReview({ stars: v }).error, 'stars_invalid'));
  }
  test('stars are checked before the comment', () => assert.equal(rules.validateReview({ stars: 9, comment: 'x' }).error, 'stars_invalid'));
  test('not an object', () => { for (const v of [null, undefined, 'x', 5]) assert.equal(rules.validateReview(v).error, 'stars_invalid'); });
});

describe('nickname', () => {
  const nick = n => rules.validateReview({ stars: 3, nickname: n });
  test('default and trimming', () => {
    for (const v of [undefined, null, '', '   ']) assert.equal(nick(v).value.nickname, 'Anonymous');
    assert.equal(nick('  Nguyễn  Văn A ').value.nickname, 'Nguyễn Văn A');
    assert.equal(nick('Line\nbreak').value.nickname, 'Line break');
  });
  test('30 characters pass, 31 do not', () => {
    assert.equal(nick('abcdefghij'.repeat(3)).ok, true);
    assert.equal(nick(`${'abcdefghij'.repeat(3)}k`).error, 'nickname_too_long');
  });
  test('links, e-mail and repeats are refused like in a comment', () => {
    assert.equal(nick('visit spam.com').error, 'nickname_link');
    assert.equal(nick('example dot com').error, 'nickname_link');
    assert.equal(nick('me@mail.org').error, 'nickname_email');
    assert.equal(nick('a@bcd').error, 'nickname_email');
    assert.equal(nick('Coooool').error, 'nickname_repeat');
  });
  test('names that pass for the site staff are refused', () => {
    for (const n of ['Admin', 'ADMINISTRATOR', 'Owner', 'Office Tools', 'office  tools', 'Moderator', 'Staff!']) {
      assert.equal(nick(n).error, 'nickname_reserved', n);
    }
    assert.equal(nick('Administrative Dan').ok, true);
  });
  test('not text', () => assert.equal(nick(42).error, 'nickname_type'));
});

describe('textHash', () => {
  test('the same words fold to one hash whatever the case, spacing or punctuation', () => {
    const a = rules.textHash('Really helpful tool, thanks!');
    assert.equal(a, rules.textHash('  REALLY   helpful tool -- thanks '));
    assert.equal(a, rules.textHash(fullwidth('Really') + ' helpful tool thanks'));
    assert.notEqual(a, rules.textHash('Really helpful tool, thanks a lot'));
  });
  test('empty or symbol-only text has no hash', () => {
    for (const v of ['', '   ', '!!!', undefined, null, '😀😀']) assert.equal(rules.textHash(v), '');
  });
});

describe('letterRatio', () => {
  test('letters of any script count, digits and emoji do not, spacing and emoji glue are ignored', () => {
    assert.equal(rules.letterRatio('abcd'), 1);
    assert.equal(rules.letterRatio('ab 12'), 0.5);
    assert.equal(rules.letterRatio('Công cụ'.normalize('NFD')), 1);
    assert.equal(rules.letterRatio('👍🏽👍'), 0);
    assert.equal(rules.letterRatio('   '), 0);
  });
});
