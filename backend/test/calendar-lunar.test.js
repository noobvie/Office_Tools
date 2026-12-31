'use strict';

// tools/calendar/cal-lunar.js: Gregorian date -> Chinese lunar date from the official table.
// `node scripts/gen-lunar-table.js` compares every single day with the source; here are the days that
// matter most, written down by hand from it, so a damaged table fails without the network.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const L = require('../../tools/calendar/cal-lunar.js');
const at = (y, m, d) => L.fromDate(new Date(y, m - 1, d));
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
  let prev = null, newYears = 0;
  for (let d = new Date(1901, 0, 1, 12); d.getFullYear() <= 2100; d.setDate(d.getDate() + 1)) {
    const l = L.fromDate(d);
    assert.equal(l.official, true);
    if (prev) {
      if (l.day !== 1) assert.equal(short(l), short({ ...prev, day: prev.day + 1 }));
      else assert.equal(prev.day, prev.monthDays, d.toDateString());
    }
    if (L.isNewYear(l)) { newYears++; assert.equal(l.year, d.getFullYear()); }
    prev = l;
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
