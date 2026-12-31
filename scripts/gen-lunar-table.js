#!/usr/bin/env node
/* Regenerates the month table inside tools/calendar/cal-lunar.js.
 *
 *   node scripts/gen-lunar-table.js                 # check only: every day against the source
 *   node scripts/gen-lunar-table.js --write         # rewrite the TABLE block, then check
 *   node scripts/gen-lunar-table.js --from <dir>    # use downloaded T<year>e.txt files
 *
 * Dev-only, nothing in the site runs this. Source: the Gregorian-Lunar conversion tables of the
 * Hong Kong Observatory, one text file per year, 1901 to 2100. The table is generated because a
 * single wrong month length shifts every later date by a day and still looks plausible.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FROM = 1901, TO = 2100, DAY = 86400000;
const URL_OF = y => `https://www.hko.gov.hk/en/gts/time/calendar/text/files/T${y}e.txt`;
const TARGET = path.join(__dirname, '..', 'tools', 'calendar', 'cal-lunar.js');
const BLOCK = /(\/\* BEGIN TABLE[^\n]*\*\/\n)[\s\S]*?( *\/\* END TABLE \*\/)/;

const args = process.argv.slice(2);
const dir = args.includes('--from') ? args[args.indexOf('--from') + 1] : null;

async function load(y) {
  if (dir) return fs.readFileSync(path.join(dir, `T${y}e.txt`), 'latin1');
  const res = await fetch(URL_OF(y), { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${URL_OF(y)}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer()).toString('latin1');
}

async function loadAll() {
  const years = Array.from({ length: TO - FROM + 1 }, (_, i) => FROM + i), texts = {};
  const queue = years.slice();
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let y; (y = queue.shift());) texts[y] = await load(y);
  }));
  return years.map(y => texts[y]);
}

/** Every day of the source: { serial, day, month, qingming } where month is set on the first day of a month. */
function parse(texts) {
  const days = [];
  for (const line of texts.join('\n').split(/\r?\n/)) {
    const date = line.match(/^\s*(\d{4})\/(\d+)\/(\d+)\s+(.*)$/);
    if (!date) continue;
    const m = date[4].match(/^(\d+)(?:(?:st|nd|rd|th) Lunar month)?\s/i);
    if (!m) throw new Error('cannot read: ' + line);
    const first = /Lunar month/i.test(m[0]);
    days.push({ serial: Date.UTC(+date[1], date[2] - 1, +date[3]) / DAY, day: first ? 1 : +m[1], month: first ? +m[1] : null,
      qingming: /Bright & Clear/.test(line) });
  }
  for (let i = 1; i < days.length; i++) {
    if (days[i].serial !== days[i - 1].serial + 1) throw new Error('a day is missing after row ' + i);
    if (days[i].day !== 1 && days[i].day !== days[i - 1].day + 1) throw new Error('lunar days jump at row ' + i);
  }
  const want = (Date.UTC(TO, 11, 31) - Date.UTC(FROM, 0, 1)) / DAY + 1;
  if (days.length !== want) throw new Error(`${days.length} days, expected ${want}`);
  return days;
}

/** The day in April on which the solar term Qingming ("Bright & Clear") falls, one digit per year. */
function qingmingDigits(days) {
  const found = days.filter(d => d.qingming).map(d => new Date(d.serial * DAY));
  found.forEach((d, i) => {
    if (d.getUTCFullYear() !== FROM + i || d.getUTCMonth() !== 3 || d.getUTCDate() > 9) throw new Error('unexpected Qingming ' + d.toISOString());
  });
  if (found.length !== TO - FROM + 1) throw new Error(`Qingming found in ${found.length} years`);
  return found.map(d => d.getUTCDate()).join('');
}

function build(days) {
  const starts = days.filter(d => d.month);
  // the source begins inside a month: that month started before 1 January and is one before the next
  const head = { serial: days[0].serial - days[0].day + 1, month: starts[0].month - 1 };
  if (head.month < 1) throw new Error('unexpected first month');
  const all = [head, ...starts], leaps = [];
  let year = FROM - 1, bits = '';
  all.forEach((m, i) => {
    const prev = all[i - 1], next = all[i + 1];
    if (prev) {
      if (m.month === prev.month) leaps.push(year + '-' + m.month);
      else if (m.month === 1 && prev.month === 12) year++;
      else if (m.month !== prev.month + 1) throw new Error(`month ${m.month} follows ${prev.month}`);
    }
    const len = next ? next.serial - m.serial : 29;
    if (len !== 29 && len !== 30) throw new Error(`a month of ${len} days`);
    bits += len - 29;
  });
  bits = bits.padEnd(Math.ceil(bits.length / 4) * 4, '0');
  const hex = bits.match(/.{4}/g).map(b => parseInt(b, 2).toString(16)).join('');
  const lines = parts => parts.map(c => `      '${c}'`).join(' +\n');
  return [
    `  const TABLE = {`,
    `    first: { serial: ${head.serial}, year: ${FROM - 1}, month: ${head.month} },   // days since 1970-01-01`,
    `    count: ${all.length},`,
    `    // one bit per month: 1 = 30 days, 0 = 29 days`,
    `    lengths:\n${lines(hex.match(/.{1,96}/g))},`,
    `    // months that are followed by an extra month with the same number`,
    `    leaps:\n${lines(leaps.join(' ').match(/.{1,90}(?: |$)/g))},`,
    `    // Qingming, a solar date: the day in April, one digit per year from ${FROM}`,
    `    qingming:\n${lines(qingmingDigits(days).match(/.{1,100}/g))},`,
    `  };\n`,
  ].join('\n');
}

function check(days) {
  delete require.cache[TARGET];
  const { fromDate, qingming } = require(TARGET);
  let month = null, leap = false, bad = 0;
  for (const d of days) {
    if (d.month) { leap = d.month === month; month = d.month; }
    const u = new Date(d.serial * DAY), l = fromDate(new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate()));
    const isQingming = u.getUTCMonth() === 3 && u.getUTCDate() === qingming(u.getUTCFullYear());
    if (isQingming !== d.qingming || l.day !== d.day || (month && (l.month !== month || l.leap !== leap)) || !l.official) {
      if (bad++ < 10) console.error(u.toISOString().slice(0, 10), 'source', month, d.day, 'ours', JSON.stringify(l));
    }
  }
  console.log(`${days.length} days checked, ${bad} wrong`);
  return bad === 0;
}

(async () => {
  const days = parse(await loadAll()), table = build(days);
  const src = fs.readFileSync(TARGET, 'utf8');
  if (!BLOCK.test(src)) throw new Error('TABLE markers not found in ' + TARGET);
  const next = src.replace(BLOCK, (_, a, b) => a + table + b);
  if (args.includes('--write')) fs.writeFileSync(TARGET, next);
  else if (next !== src) { console.error('the TABLE block differs from the source: run with --write'); process.exitCode = 1; return; }
  if (!check(days)) process.exitCode = 1;
})().catch(e => { console.error(e.message); process.exitCode = 1; });
