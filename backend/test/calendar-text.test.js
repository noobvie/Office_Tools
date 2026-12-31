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

test('pronunciation of every month name and of the days that differ in form', () => {
  const at = (month, day, leap = false) => L.pinyin({ month, day, leap });
  assert.deepEqual(Array.from({ length: 12 }, (_, i) => at(i + 1, 1).split(' ')[0]),
    ['Zhēngyuè', 'Èryuè', 'Sānyuè', 'Sìyuè', 'Wǔyuè', 'Liùyuè', 'Qīyuè', 'Bāyuè', 'Jiǔyuè', 'Shíyuè', 'Dōngyuè', 'Làyuè']);
  const days = { 1: 'chūyī', 2: "chū'èr", 10: 'chūshí', 11: 'shíyī', 12: "shí'èr", 20: 'èrshí', 21: 'niànyī', 22: "niàn'èr", 29: 'niànjiǔ', 30: 'sānshí' };
  for (const d in days) assert.equal(at(1, +d), 'Zhēngyuè ' + days[d]);
  assert.equal(at(6, 1, true), 'Rùn liùyuè chūyī');
});

test('before New Year the old animal year still runs, and the note says until when', () => {
  assert.equal(T.chineseLong(T.chinese(day(2027, 2, 6))), 'Day 1 of Month 1, Year of the Goat');
  assert.equal(T.chineseLong(T.chinese(day(2025, 7, 25))), 'Day 1 of extra month 6, Year of the Snake');
  assert.equal(T.chinese(day(2027, 1, 15)).year, 'Year of the Horse');
  assert.equal(T.nextYearNote(day(2027, 1, 15)), 'The Year of the Goat starts on February 6.');
  assert.equal(T.nextYearNote(day(2027, 2, 6)), '');
  assert.equal(T.nextYearNote(day(2026, 12, 30)), '');
});

test('the facts in the guide hold for every year of the table', () => {
  let extra = 0;
  for (let y = 1901; y <= 2100; y++) {
    const d = L.newYearDay(y), k = (d.getMonth() + 1) * 100 + d.getDate();
    assert.ok(k >= 121 && k <= 220, d.toDateString());
    if (y < 2100 && (L.newYearDay(y + 1) - d) / 864e5 > 370) extra++;
  }
  assert.ok(extra > 200 / 3 && extra < 200 / 2.5, String(extra));
});

test('the copied text', () => {
  assert.match(T.copyText(day(2027, 2, 6)),
    /^Saturday, February 6, 2027\nChinese: Day 1 of Month 1, Year of the Goat \(丁未年正月初一\)\nIslamic: 29 Sha.ban 1448 AH$/);
  assert.match(T.copyText(day(2150, 6, 1)), /, estimated\n/);
});

test('the date is written out for screen readers', () => {
  assert.equal(T.western(day(2027, 2, 6)), 'Saturday, February 6, 2027');
});

test('the Western period of a lunar year', () => {
  assert.equal(T.yearPeriod(2027), 'Year of the Goat: February 6, 2027 to January 25, 2028');
  assert.equal(T.yearPeriod(1901), 'Year of the Ox: February 19, 1901 to February 7, 1902');
  assert.match(T.yearPeriod(2100), /^Year of the Monkey: February 9, 2100 to January 28, 2101 \(estimated\)$/);
  assert.match(T.yearPeriod(1900), /\(estimated\)$/);
});

test('a January birthday is said to belong to the lunar year before', () => {
  assert.equal(T.oldYearNote(day(2027, 1, 15)), 'January 15, 2027 is before Chinese New Year (February 6, 2027), so it still belongs to lunar year 2026. Someone born that day has the animal Horse, not Goat.');
  assert.match(T.oldYearNote(day(2027, 2, 5)), /lunar year 2026/);
  assert.equal(T.oldYearNote(day(2027, 2, 6)), '');
  assert.equal(T.oldYearNote(day(2027, 12, 31)), '');
});

test('a lunar date that had to be changed is explained', () => {
  const note = wanted => T.closestNote(wanted, L.closest(wanted));
  assert.equal(note({ year: 2025, month: 6, leap: true, day: 1 }), '');
  assert.equal(note({ year: 2026, month: 6, leap: true, day: 1 }), 'Lunar year 2026 has no extra month 6, so the normal month 6 is used.');
  assert.equal(note({ year: 2026, month: 12, leap: false, day: 30 }), 'Month 12 has only 29 days in lunar year 2026, so day 29 is used.');
});

test('the two Islamic calendars differ, and Umm al-Qura says where it is an estimate', () => {
  assert.deepEqual([T.islamic(day(2027, 3, 9)).date, T.islamic(day(2027, 3, 9)).name], ['1', 'Shawwal']);
  assert.deepEqual([T.islamic(day(2027, 3, 9), 'civil').date, T.islamic(day(2027, 3, 9), 'civil').name], ['30', 'Ramadan']);
  assert.equal(T.islamic(day(2027, 3, 9)).official, true);
  assert.equal(T.islamic(day(1937, 3, 13)).official, false);
  assert.equal(T.islamic(day(1937, 3, 14)).official, true);
  assert.equal(T.islamic(day(2077, 11, 17)).official, false);
  assert.equal(T.islamic(day(2077, 11, 17), 'civil').official, true);
});

test('the copied text names a festival', () => {
  assert.match(T.copyText(day(2026, 9, 25), 'umalqura', [{ name: 'Mid-Autumn Festival' }]), /\nFestival: Mid-Autumn Festival$/);
  assert.doesNotMatch(T.copyText(day(2026, 9, 26), 'umalqura', []), /Festival/);
});

test('days left', () => {
  assert.deepEqual([0, 1, 2, 36].map(T.daysLeft), ['today', 'tomorrow', 'in 2 days', 'in 36 days']);
});

test('the moon follows the lunar day', () => {
  assert.deepEqual([1, 2, 8, 14, 15, 16, 17, 23, 30].map(d => T.moon(d).icon), ['🌑', '🌒', '🌓', '🌔', '🌕', '🌕', '🌖', '🌗', '🌘']);
});

test('share links: what is written is read back, and nothing else is accepted', () => {
  const back = (...a) => { const r = T.readHash(T.linkHash(...a)); return [r.date.toLocaleDateString('en-CA'), r.with, r.islam]; };
  assert.equal(T.linkHash(day(2027, 2, 6), 'chinese', 'civil'), '#2027-02-06&with=chinese');
  assert.deepEqual(back(day(2027, 2, 6), 'both', 'civil'), ['2027-02-06', 'both', 'civil']);
  assert.deepEqual(back(day(1583, 1, 1), 'islamic', 'umalqura'), ['1583-01-01', 'islamic', 'umalqura']);
  assert.equal(T.readHash('#2028-02-29').with, null);
  for (const bad of ['', '#', '#convertCard', '#2027-02-30', '#2027-02-29', '#2027-13-01', '#2027-00-10', '#0000-01-01', '#2027-2-6', '#2027-02-06&with=evil',
    '#2027-02-06&with=both&x=1', '#2027-02-06<img>', '#2027-02-06&islam=civil&with=both', '#2027-02-06\n']) assert.equal(T.readHash(bad), null, JSON.stringify(bad));
});
