/* ---------- What the calendar page says about a date ---------------------------------------------
   Global OTCalText, module.exports in node. No DOM. Needs cal-lunar.js.

   chinese(date) and islamic(date, rule) answer in the same shape, so the page draws both the same way:

     { key, first, name, short, year, date, spoken, newYear, official }

   key      changes when the month changes
   first    true on the first day of the month
   name     'Month 1', 'Extra month 6', 'Ramadan'; `short` is the form for narrow cells
   year     'Year of the Goat', '1448 AH'
   date     what a cell shows: '12/28' (month/day), '6+/10' in an extra month 6, '28'
   spoken   for screen readers */
(function (root) {
  'use strict';

  const Lunar = root.OTLunar || require('./cal-lunar.js');

  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const ISLAMIC_SHORT = ['Muh', 'Saf', 'Rab I', 'Rab II', 'Jum I', 'Jum II', 'Raj', 'Sha', 'Ram', 'Shaw', 'Dhu Q', 'Dhu H'];

  function chinese(date) {
    const l = Lunar.fromDate(date);
    return {
      key: [l.year, l.month, l.leap].join(), first: l.day === 1,
      name: Lunar.monthEn(l), short: (l.leap ? 'Extra ' : 'Month ') + l.month, year: Lunar.yearEn(l),
      date: l.month + (l.leap ? '+' : '') + '/' + l.day,
      spoken: `Chinese ${Lunar.monthEn(l).toLowerCase()} day ${l.day}`,
      newYear: Lunar.isNewYear(l), official: l.official, leap: l.leap, day: l.day,
      yearZh: Lunar.yearName(l.year).zh + '年', monthZh: Lunar.monthZh(l), dayZh: Lunar.dayZh(l), pinyin: Lunar.pinyin(l),
      month: l.month, lunarYear: l.year,
    };
  }

  /* 'umalqura' is the official calendar of Saudi Arabia, 'civil' a fixed arithmetic rule. Umm al-Qura
     tables are published for 1356 to 1500 AH. Browsers go on to 1300 and 1600 with calculated months
     and use the civil rule beyond that. */
  const UMALQURA_FROM = 1356, UMALQURA_TO = 1500;
  const islamicFormats = {};
  function islamicFormat(rule) {
    const format = month => new Intl.DateTimeFormat('en-u-ca-islamic-' + rule, { year: 'numeric', month, day: 'numeric' });
    return islamicFormats[rule] = islamicFormats[rule] || { long: format('long'), numeric: format('numeric') };
  }
  const partsOf = (format, date) => Object.fromEntries(format.formatToParts(date).map(p => [p.type, p.value]));

  function islamic(date, rule = 'umalqura') {
    const format = islamicFormat(rule), p = partsOf(format.long, date), month = parseInt(partsOf(format.numeric, date).month, 10);
    const year = parseInt(p.year, 10);
    return {
      key: p.year + ',' + month, first: p.day === '1',
      name: p.month, short: ISLAMIC_SHORT[month - 1], year: p.year + ' AH',
      date: p.day, spoken: `Islamic ${p.day} ${p.month}`,
      newYear: month === 1 && p.day === '1', ramadan: month === 9, month, day: +p.day,
      official: rule === 'civil' || (year >= UMALQURA_FROM && year <= UMALQURA_TO),
    };
  }

  /** The months of another calendar inside one Western month: [{ info, from }], from = its first day here. */
  function spans(year, month, read) {
    const list = [];
    for (let d = new Date(year, month, 1); d.getMonth() === month; d.setDate(d.getDate() + 1)) {
      const info = read(d);
      if (!list.length || list[list.length - 1].info.key !== info.key) list.push({ info, from: d.getDate() });
    }
    return list;
  }

  /** 'Month 12, Year of the Horse → Month 1, Year of the Goat (from Feb 6)' */
  function spanText(year, month, read) {
    const list = spans(year, month, read), oneYear = list.every(s => s.info.year === list[0].info.year);
    const text = list.map((s, i) => s.info.name + (oneYear ? '' : ', ' + s.info.year)
      + (i ? ` (from ${MONTHS[month].slice(0, 3)} ${s.from})` : '')).join(' → ');
    return text + (oneYear ? ', ' + list[0].info.year : '') + (list.every(s => s.info.official) ? '' : ' (estimated)');
  }

  /** '丙午年臘月 → 丁未年正月' */
  function spanZh(year, month) {
    return spans(year, month, chinese).map(s => s.info.yearZh + s.info.monthZh).join(' → ');
  }

  /** 'Saturday, February 6, 2027' */
  function western(date) {
    return `${WEEKDAYS[date.getDay()]}, ${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
  }

  /** The Chinese date in full: 'Day 1 of Month 1, Year of the Goat' */
  function chineseLong(c) { return `Day ${c.day} of ${c.leap ? c.name.toLowerCase() : c.name}, ${c.year}`; }

  /** Before New Year's Day the old lunar year still runs. Says when the next one starts, else ''. */
  function nextYearNote(date) {
    const year = date.getFullYear(), c = chinese(date);
    if (c.lunarYear >= year) return '';
    const start = Lunar.newYearDay(year);
    return `${Lunar.yearEn({ year })} starts on ${MONTHS[start.getMonth()]} ${start.getDate()}`.replace('Year', 'The Year');
  }

  /** The moon on a day of the lunar month. Approximate: the real full moon falls on day 14 to 17. */
  function moon(day) {
    const [, icon, name] = [[1, '🌑', 'new'], [6, '🌒', 'growing crescent'], [9, '🌓', 'about half, growing'], [14, '🌔', 'almost full'],
      [16, '🌕', 'full'], [21, '🌖', 'just past full'], [24, '🌗', 'about half, shrinking'], [30, '🌘', 'shrinking crescent']].find(p => day <= p[0]);
    return { icon, name };
  }

  /** The part of a share link after the page address: '#2027-02-06&with=chinese' */
  function linkHash(date, view, rule) {
    const iso = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
    return `#${iso}&with=${view}` + (view !== 'chinese' && rule === 'civil' ? '&islam=civil' : '');
  }

  /** Reads such a link: { date, with, islam }, or null for anything that is not exactly one. */
  function readHash(hash) {
    const m = /^#(\d{4})-(\d\d)-(\d\d)(?:&with=(chinese|islamic|both))?(?:&islam=(civil|umalqura))?$/.exec(hash);
    if (!m) return null;
    const date = new Date(+m[1], m[2] - 1, +m[3]);
    if (date.getFullYear() !== +m[1] || date.getMonth() !== m[2] - 1 || date.getDate() !== +m[3]) return null;    // February 30
    return { date, with: m[4] || null, islam: m[5] || 'umalqura' };
  }

  /** 'today', 'tomorrow', 'in 36 days' */
  const daysLeft = n => n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`;

  /** 'February 6, 2027' */
  const shortDate = date => `${MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;

  /** The Western period of a lunar year: 'Year of the Goat: February 6, 2027 to January 25, 2028' */
  function yearPeriod(year) {
    const end = Lunar.newYearDay(year + 1);
    end.setDate(end.getDate() - 1);
    const official = year >= Lunar.FROM_YEAR && end.getFullYear() <= Lunar.TO_YEAR;
    return `${Lunar.yearEn({ year })}: ${shortDate(Lunar.newYearDay(year))} to ${shortDate(end)}` + (official ? '' : ' (estimated)');
  }

  /** For the days between January 1 and Chinese New Year, which belong to the lunar year before; else ''. */
  function oldYearNote(date) {
    const year = date.getFullYear(), c = chinese(date);
    if (c.lunarYear >= year) return '';
    return `${shortDate(date)} is before Chinese New Year (${shortDate(Lunar.newYearDay(year))}), so it still belongs to lunar year ${c.lunarYear}. `
      + `Someone born that day has the animal ${Lunar.yearName(c.lunarYear).animal}, not ${Lunar.yearName(year).animal}.`;
  }

  /** Says what was changed when a lunar date does not exist in the chosen year; else ''. */
  function closestNote(wanted, used) {
    const notes = [];
    if (wanted.leap !== used.leap) notes.push(`Lunar year ${used.year} has no extra month ${used.month}, so the normal month ${used.month} is used.`);
    if (wanted.day !== used.day) notes.push(`${Lunar.monthEn(used)} has only ${used.day} days in lunar year ${used.year}, so day ${used.day} is used.`);
    return notes.join(' ');
  }

  /** The lines behind the Copy button. */
  function copyText(date, rule, festivals = []) {
    const c = chinese(date), i = islamic(date, rule);
    return [western(date), `Chinese: ${chineseLong(c)} (${c.yearZh}${c.monthZh}${c.dayZh})` + (c.official ? '' : ', estimated'),
      `Islamic: ${i.date} ${i.name} ${i.year}` + (i.official ? '' : ', estimated'),
      ...festivals.length ? ['Festival: ' + festivals.map(f => f.name).join(', ')] : []].join('\n');
  }

  const api = { chineseLong, nextYearNote, yearPeriod, oldYearNote, closestNote, moon, linkHash, readHash, daysLeft, copyText, chinese, islamic, spans, spanText, spanZh, western, MONTHS, WEEKDAYS };
  root.OTCalText = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
