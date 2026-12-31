'use strict';

// tools/calendar/cal-ics.js: calendar files that Google Calendar, Outlook and others can import (RFC 5545).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const Ics = require('../../tools/calendar/cal-ics.js');
const now = new Date(Date.UTC(2026, 11, 31, 8, 5, 9));
const one = (title, text = 'x', date = new Date(2027, 1, 6)) => Ics.build([{ uid: 'a-1', date, title, text }], now);

test('an all-day event ends on the day after', () => {
  assert.equal(one('Chinese New Year'), ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Office Tools//World Calendar//EN', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', 'UID:a-1@tools.grin.money', 'DTSTAMP:20261231T080509Z', 'DTSTART;VALUE=DATE:20270206', 'DTEND;VALUE=DATE:20270207',
    'SUMMARY:Chinese New Year', 'DESCRIPTION:x', 'TRANSP:TRANSPARENT', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'));
  assert.match(one('x', 'x', new Date(2028, 1, 29)), /DTEND;VALUE=DATE:20280301/);
  assert.match(one('x', 'x', new Date(2027, 11, 31)), /DTEND;VALUE=DATE:20280101/);
});

test('a title cannot break out of its line', () => {
  const file = one('Mum; Dad, 1\\2\r\nEND:VEVENT\nX:\u0007y');
  assert.ok(file.includes('SUMMARY:Mum\\; Dad\\, 1\\\\2\\nEND:VEVENT\\nX: y\r\n'), file);
  assert.equal(file.split('\r\n').filter(l => l === 'END:VEVENT').length, 1);
});

test('long lines are folded at 75 octets without cutting a character', () => {
  const title = '農曆生日🎂'.repeat(30), file = one(title);
  for (const line of file.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line);
  assert.ok(!/[^\r]\n|\r[^\n]/.test(file) && !file.includes('\ufffd'));
  assert.ok(file.replace(/\r\n /g, '').includes('SUMMARY:' + title + '\r\n'));
});

test('the code for a title is stable and differs between titles', () => {
  assert.equal(Ics.code('Lunar birthday'), Ics.code('Lunar birthday'));
  assert.notEqual(Ics.code('Mum'), Ics.code('Dad'));
  assert.match(Ics.code('媽媽'), /^[0-9a-z]+$/);
});
