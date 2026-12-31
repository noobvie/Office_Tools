'use strict';

// tools/calendar/cal-lunar.js: Gregorian date -> Chinese lunar date from the official table.
// `node scripts/gen-lunar-table.js` compares every single day with the source; here are the days that
// matter most, written down by hand from it, so a damaged table fails without the network.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const L = require('../../tools/calendar/cal-lunar.js');
const at = (y, m, d) => L.fromDate(new Date(y, m - 1, d));
// a day number without a time zone: some places skipped a calendar day, Kiritimati for one 31 Dec 1994
const serial = d => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
const short = l => `${l.year}-${l.leap ? 'L' : ''}${l.month}-${l.day}`;

test('Chinese New Year falls on the official day', () => {
  const days = ['1901-2-19', '1950-2-17', '1985-2-20', '2000-2-5', '2018-2-16', '2020-1-25', '2024-2-10', '2025-1-29',
    '2026-2-17', '2027-2-6', '2028-1-26', '2029-2-13', '2030-2-3', '2033-1-31', '2034-2-19'];
  for (const day of days) {
    const [y, m, d] = day.split('-').map(Number);
    assert.equal(short(at(y, m, d)), `${y}-1-1`, day);
    assert.equal(L.isNewYear(at(y, m, d)), true, day);
    assert.equal(at(y, m, d - 1).month, 12, 'the day before ' + day);
  }
});

test('the months that browsers place one day off are right', () => {
  assert.equal(short(at(2018, 11, 7)), '2018-9-30');
  assert.equal(short(at(2018, 11, 8)), '2018-10-1');
  assert.equal(short(at(2027, 2, 5)), '2026-12-29');
  assert.equal(short(at(2027, 3, 7)), '2027-1-30');
  assert.equal(short(at(2027, 3, 8)), '2027-2-1');
  assert.equal(short(at(2030, 2, 2)), '2029-12-30');
});

test('extra months are marked and are never a new year', () => {
  assert.equal(short(at(2025, 7, 24)), '2025-6-30');
  assert.equal(short(at(2025, 7, 25)), '2025-L6-1');
  assert.equal(short(at(2025, 8, 23)), '2025-7-1');
  assert.equal(short(at(2033, 12, 22)), '2033-L11-1');
  assert.equal(L.monthZh(at(2025, 7, 25)), '閏六月');
  assert.equal(L.monthZh(at(2025, 6, 25)), '六月');
  assert.equal(L.isNewYear({ month: 1, day: 1, leap: true }), false);
});

test('days run without a gap from 1901 to 2100 and the time of day does not matter', () => {
  let prev = null, before = 0, newYears = 0;
  for (let d = new Date(1901, 0, 1, 12); d.getFullYear() <= 2100; d.setDate(d.getDate() + 1)) {
    const l = L.fromDate(d);
    assert.equal(l.official, true);
    if (prev && serial(d) === before + 1) {
      if (l.day !== 1) assert.equal(short(l), short({ ...prev, day: prev.day + 1 }));
      else assert.equal(prev.day, prev.monthDays, d.toDateString());
    }
    if (L.isNewYear(l)) { newYears++; assert.equal(l.year, d.getFullYear()); }
    prev = l; before = serial(d);
  }
  assert.equal(newYears, 200);
  assert.deepEqual(L.fromDate(new Date(2027, 1, 6, 0, 0)), L.fromDate(new Date(2027, 1, 6, 23, 59)));
});

test('year names follow the lunar year', () => {
  assert.deepEqual(L.yearName(at(2027, 2, 5).year), { zh: '丙午', animalZh: '馬', animal: 'Horse' });
  assert.deepEqual(L.yearName(at(2027, 2, 6).year), { zh: '丁未', animalZh: '羊', animal: 'Goat' });
  assert.equal(L.yearName(1984).zh, '甲子');
});

test('outside the table the answer is still given and marked as not official', () => {
  for (const y of [1900, 2101]) {
    const l = at(y, 7, 1);
    assert.equal(l.official, false);
    assert.equal(l.year, y);
    assert.ok(l.month >= 5 && l.month <= 6 && l.day >= 1 && l.day <= 30, JSON.stringify(l));
  }
});

test('every day from 1901 to 2100 converts to a lunar date and back to itself', () => {
  // a new Date for each day: setDate would leave midnight for good where a clock change skipped it
  for (let n = 1, d; (d = new Date(1901, 0, n)).getFullYear() <= 2100; n++) {
    const back = L.toDate(L.fromDate(d));
    if (!back || back.getTime() !== d.getTime()) assert.fail(d.toDateString() + ' came back as ' + back);
  }
});

test('lunar dates convert to the official Western day', () => {
  const west = (year, month, day, leap) => L.toDate({ year, month, day, leap }).toLocaleDateString('en-CA');
  assert.equal(west(2027, 1, 1), '2027-02-06');
  assert.equal(west(2026, 12, 29), '2027-02-05');
  assert.equal(west(2025, 6, 1, true), '2025-07-25');
  assert.equal(west(2025, 6, 1, false), '2025-06-25');
  assert.equal(west(2033, 11, 1, true), '2033-12-22');
  assert.equal(west(2026, 8, 15), '2026-09-25');
});

test('a lunar date that does not exist gives null', () => {
  const none = [{ year: 2026, month: 12, day: 30 }, { year: 2026, month: 6, leap: true, day: 1 }, { year: 2025, month: 5, leap: true, day: 1 },
    { year: 2027, month: 1, day: 31 }, { year: 2027, month: 1, day: 0 }, { year: 2027, month: 1, day: 1.5 }, { year: 2027, month: 13, day: 1 },
    { year: 2027, month: 0, day: 1 }, { year: NaN, month: 1, day: 1 }, { year: 1899, month: 12, day: 1 }, { year: 2101, month: 1, day: 1 }, {}];
  for (const l of none) assert.equal(L.toDate(l), null, JSON.stringify(l));
});

test('the months of a year: 12 or 13, each 29 or 30 days, the extra one after its number', () => {
  for (let y = 1900; y <= 2101; y++) {
    const list = L.monthsOf(y), extra = list.filter(m => m.leap);
    assert.deepEqual(list.filter(m => !m.leap).map(m => m.month), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], String(y));
    assert.ok(extra.length <= 1 && list.every(m => m.days === 29 || m.days === 30), String(y));
    if (extra.length) assert.equal(list[list.indexOf(extra[0]) - 1].month, extra[0].month);
    const days = list.reduce((n, m) => n + m.days, 0);
    assert.equal(days, serial(L.newYearDay(y + 1)) - serial(L.newYearDay(y)), 'no day missing in ' + y);
  }
});

test('the month that starts on the last day of the table converts, its later days as estimates', () => {
  assert.deepEqual([2100, 11, 31], (d => [d.getFullYear(), d.getMonth(), d.getDate()])(L.toDate({ year: 2100, month: 12, day: 1 })));
  const second = L.toDate({ year: 2100, month: 12, day: 2 });
  assert.equal(second.toDateString(), new Date(2101, 0, 1).toDateString());
  assert.equal(L.fromDate(second).official, false);
});

test('closest keeps a date that exists and repairs one that does not', () => {
  const near = (year, month, leap, day) => { const l = L.closest({ year, month, leap, day }); assert.ok(L.toDate(l)); return short(l); };
  assert.equal(near(2025, 6, true, 5), '2025-L6-5');
  assert.equal(near(2026, 6, true, 5), '2026-6-5');
  assert.equal(near(2026, 12, false, 30), '2026-12-29');
  assert.equal(near(2027, 1, false, 30), '2027-1-30');
});

test('Qingming is a day in April taken from the table', () => {
  assert.deepEqual([2025, 2026, 2027, 2028, 2029, 2030, 1902].map(L.qingming), [4, 5, 5, 4, 4, 5, 6]);
  assert.equal(L.qingming(1900), null);
  assert.equal(L.qingming(2101), null);
});

test('the next dates of a lunar birthday', () => {
  const next = (month, leap, day, from, count) => L.nextDates({ month, leap, day }, from, count).map(x => x.date.toLocaleDateString('en-CA') + ' ' + short(x.used));
  assert.deepEqual(next(8, false, 15, new Date(2026, 11, 31), 3), ['2027-09-15 2027-8-15', '2028-10-03 2028-8-15', '2029-09-22 2029-8-15']);
  // month 12 of the running lunar year is still to come on New Year's Eve, and today itself counts
  assert.deepEqual(next(12, false, 29, new Date(2027, 1, 5), 2), ['2027-02-05 2026-12-29', '2028-01-25 2027-12-29']);
  assert.deepEqual(next(12, false, 28, new Date(2027, 1, 5), 1), ['2028-01-24 2027-12-28']);
  // no day 30 in month 12 from 2025 to 2028: the last day of the month; day 30 again in lunar year 2029
  assert.deepEqual(next(12, false, 30, new Date(2028, 11, 1), 2), ['2029-02-12 2028-12-29', '2030-02-02 2029-12-30']);
  assert.deepEqual(next(6, true, 1, new Date(2025, 6, 25), 2), ['2025-07-25 2025-L6-1', '2026-07-14 2026-6-1']);
  assert.equal(next(1, false, 1, new Date(2027, 0, 1), 10).length, 10);
  assert.equal(next(1, false, 1, new Date(2099, 0, 1), 10).length, 2);
});
