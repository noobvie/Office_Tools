'use strict';

// tools/calendar/cal-events.js: festival dates against published lists.
//   Chinese: timeanddate.com for 2025 to 2030 and, where they are public holidays, the Hong Kong
//            Government (gov.hk) for 2025 to 2027. Qingming: Hong Kong Observatory (timeanddate.com
//            has April 5 for 2029, the Observatory April 4)
//   Islamic: "Principal Islamic Days of Observance according to the Umm al-Qura Calendar",
//            R.H. van Gent, Utrecht University

const { test } = require('node:test');
const assert = require('node:assert/strict');

const E = require('../../tools/calendar/cal-events.js');

/** { id: ['2027-02-06', …] } for every day of the years. */
function all(from, to, rule = 'umalqura') {
  const found = {};
  for (let n = 1, d; (d = new Date(from, 0, n)).getFullYear() <= to; n++) {
    for (const e of E.on(d, rule)) (found[e.id] = found[e.id] || []).push(d.toLocaleDateString('en-CA'));
  }
  return found;
}

test('Chinese festivals from 2025 to 2030', () => {
  const f = all(2025, 2030), days = (id, list) => assert.deepEqual(f[id], list.split(' ').map((d, i) => 2025 + i + '-' + d), id);
  days('new-year-eve', '01-28 02-16 02-05 01-25 02-12 02-02');
  days('new-year', '01-29 02-17 02-06 01-26 02-13 02-03');
  days('lantern', '02-12 03-03 02-20 02-09 02-27 02-17');
  days('qingming', '04-04 04-05 04-05 04-04 04-04 04-05');
  days('dragon-boat', '05-31 06-19 06-09 05-28 06-16 06-05');
  days('qixi', '08-29 08-19 08-08 08-26 08-16 08-05');
  days('ghost', '09-06 08-27 08-16 09-03 08-24 08-13');
  days('mid-autumn', '10-06 09-25 09-15 10-03 09-22 09-12');
  days('double-ninth', '10-29 10-18 10-08 10-26 10-16 10-05');
});

test('Islamic festivals by Umm al-Qura, 1446 to 1450 AH', () => {
  const f = all(2025, 2029);
  assert.deepEqual(f['islamic-new-year'].slice(0, 4), ['2025-06-26', '2026-06-16', '2027-06-06', '2028-05-25']);
  assert.deepEqual(f.ashura.slice(0, 2), ['2025-07-05', '2026-06-25']);
  assert.deepEqual(f.ramadan.slice(0, 5), ['2025-03-01', '2026-02-18', '2027-02-08', '2028-01-28', '2029-01-16']);
  assert.deepEqual(f['eid-al-fitr'].slice(0, 5), ['2025-03-30', '2026-03-20', '2027-03-09', '2028-02-26', '2029-02-14']);
  assert.deepEqual(f['eid-al-adha'].slice(0, 5), ['2025-06-06', '2026-05-27', '2027-05-16', '2028-05-05', '2029-04-24']);
});

test('the civil rule can give another day', () => {
  assert.deepEqual(all(2027, 2027, 'civil')['eid-al-fitr'], ['2027-03-10']);
});

test('every Chinese festival comes once per lunar year, also in years with an extra month', () => {
  const f = all(1901, 2100);
  for (const e of E.EVENTS.filter(x => x.calendar === 'chinese')) {
    assert.equal(f[e.id].length, 200, e.id);
    assert.equal(new Set(f[e.id].map(d => d.slice(0, 4))).size, 200, e.id);
  }
});

test('the upcoming list has each festival once, soonest first', () => {
  const today = new Date(2026, 11, 31), ids = (which, from = today) => E.upcoming(from, which, 'umalqura').map(x => x.event.id);
  assert.deepEqual(ids('chinese'), ['new-year-eve', 'new-year', 'lantern', 'qingming', 'dragon-boat', 'qixi', 'ghost', 'mid-autumn', 'double-ninth']);
  assert.deepEqual(ids('islamic'), ['ramadan', 'eid-al-fitr', 'eid-al-adha', 'islamic-new-year', 'ashura']);
  assert.equal(ids('both').length, 14);
  assert.equal(E.upcoming(today, 'chinese', 'umalqura')[1].days, 37);
  assert.deepEqual([E.upcoming(new Date(2027, 1, 6), 'chinese')[0].event.id, E.upcoming(new Date(2027, 1, 6), 'chinese')[0].days], ['new-year', 0]);
});
