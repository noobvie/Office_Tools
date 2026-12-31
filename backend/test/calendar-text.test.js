'use strict';

// tools/calendar/cal-text.js: the words the calendar page uses for a date.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const L = require('../../tools/calendar/cal-lunar.js');
const T = require('../../tools/calendar/cal-text.js');
const day = (y, m, d) => new Date(y, m - 1, d);

test('a cell shows month/day and marks an extra month', () => {
  assert.equal(T.chinese(day(2027, 2, 5)).date, '12/29');
  assert.equal(T.chinese(day(2027, 2, 6)).date, '1/1');
  const extra = T.chinese(day(2025, 8, 3));
  assert.deepEqual([extra.date, extra.name, extra.short, extra.spoken], ['6+/10', 'Extra month 6', 'Extra 6', 'Chinese extra month 6 day 10']);
  assert.notEqual(extra.key, T.chinese(day(2025, 7, 3)).key, 'month 6 and extra month 6 are two months');
});

test('the title names every lunar month inside the Western month', () => {
  const title = (y, m) => T.spanText(y, m - 1, T.chinese);
  assert.equal(title(2027, 2), 'Month 12, Year of the Horse → Month 1, Year of the Goat (from Feb 6)');
  assert.equal(title(2026, 12), 'Month 10 → Month 11 (from Dec 9), Year of the Horse');
  assert.equal(title(2025, 7), 'Month 6 → Extra month 6 (from Jul 25), Year of the Snake');
  assert.equal(title(2033, 12), 'Month 11 → Extra month 11 (from Dec 22), Year of the Ox');
  assert.match(title(2101, 3), / \(estimated\)$/);
  assert.equal(T.spanZh(2027, 1), '丙午年臘月 → 丁未年正月');
});

test('three lunar months in one Western month are all named, from 1901 to 2100', () => {
  let three = 0;
  for (let y = 1901; y <= 2100; y++) for (let m = 0; m < 12; m++) {
    const list = T.spans(y, m, T.chinese);
    assert.ok(list.length >= 1 && list.length <= 3);
    assert.equal(list[0].from, 1);
    for (const s of list.slice(1)) assert.equal(s.info.first, true);
    if (list.length === 3) { three++; assert.equal(T.spanText(y, m, T.chinese).split(' → ').length, 3); }
  }
  assert.ok(three > 0);
});

test('Islamic dates use the same shape', () => {
  const i = T.islamic(day(2027, 2, 8));
  assert.deepEqual([i.date, i.first, i.name, i.short, i.year, i.ramadan], ['1', true, 'Ramadan', 'Ram', '1448 AH', true]);
  assert.match(T.spanText(2027, 1, T.islamic), /^Sha.ban → Ramadan \(from Feb 8\), 1448 AH$/);
});

test('Chinese day names', () => {
  const names = { 1: '初一', 9: '初九', 10: '初十', 11: '十一', 19: '十九', 20: '二十', 21: '廿一', 29: '廿九', 30: '三十' };
  for (const d in names) assert.equal(L.dayZh({ day: +d }), names[d]);
});

test('the date is written out for screen readers', () => {
  assert.equal(T.western(day(2027, 2, 6)), 'Saturday 6 February 2027');
});
