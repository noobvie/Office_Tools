/* ---------- Chinese and Islamic festivals -------------------------------------------------------
   Global OTCalEvents, module.exports in node. No DOM. Needs cal-lunar.js and cal-text.js.

     OTCalEvents.on(new Date(2026, 8, 25), 'umalqura')         // [{ id: 'mid-autumn', name: … }]
     OTCalEvents.upcoming(new Date(), 'chinese', 'umalqura')   // [{ event, date, days }], soonest first

   Chinese festivals never fall in an extra month: in 2028, which has a month 5 and an extra month 5,
   the Dragon Boat Festival is on May 28 only. */
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const Lunar = root.OTLunar || require('./cal-lunar.js');
  const Text = root.OTCalText || require('./cal-text.js');

  /* `on`      [month, day] of the event's own calendar. The two without it are worked out in chineseOn.
     `short`   for a cell, where the long name does not fit
     `month`   true when the short name says enough about the month that starts on that day */
  const EVENTS = [
    { id: 'new-year-eve', calendar: 'chinese', name: "Chinese New Year's Eve", short: "New Year's Eve", zh: '除夕',
      text: 'The last day of the lunar year. Families come together for a big dinner.' },
    { id: 'new-year', calendar: 'chinese', on: [1, 1], name: 'Chinese New Year', short: 'Chinese New Year', zh: '春節', month: true,
      text: 'The first day of the lunar year, also called the Spring Festival.' },
    { id: 'lantern', calendar: 'chinese', on: [1, 15], name: 'Lantern Festival', short: 'Lantern Festival', zh: '元宵節',
      text: 'Lanterns are lit at the first full moon of the lunar year. It ends the New Year celebrations.' },
    { id: 'qingming', calendar: 'chinese', name: 'Qingming (Tomb-Sweeping Day)', short: 'Qingming', zh: '清明節',
      text: 'Families clean the graves of their ancestors. It follows the sun, so it is always between April 4 and 6.' },
    { id: 'dragon-boat', calendar: 'chinese', on: [5, 5], name: 'Dragon Boat Festival', short: 'Dragon Boat', zh: '端午節',
      text: 'Boat races and sticky rice dumplings, in memory of the statesman Qu Yuan.' },
    { id: 'qixi', calendar: 'chinese', on: [7, 7], name: 'Qixi Festival', short: 'Qixi', zh: '七夕',
      text: "Often called the Chinese Valentine's Day. In the legend a weaver girl and a cowherd may meet once a year, on this day." },
    { id: 'ghost', calendar: 'chinese', on: [7, 15], name: 'Ghost Festival', short: 'Ghost Festival', zh: '中元節',
      text: 'The dead are said to visit the living. Families make offerings to them.' },
    { id: 'mid-autumn', calendar: 'chinese', on: [8, 15], name: 'Mid-Autumn Festival', short: 'Mid-Autumn', zh: '中秋節',
      text: 'Also called the Moon Festival. Families admire the full moon and eat mooncakes.' },
    { id: 'double-ninth', calendar: 'chinese', on: [9, 9], name: 'Double Ninth Festival', short: 'Double Ninth', zh: '重陽節',
      text: 'A day to climb a hill or mountain. Some families also visit the graves of their ancestors.' },
    { id: 'islamic-new-year', calendar: 'islamic', on: [1, 1], name: 'Islamic New Year', short: 'Islamic New Year', month: true,
      text: 'The first day of Muharram, the first month of the Islamic year.' },
    { id: 'ashura', calendar: 'islamic', on: [1, 10], name: 'Ashura', short: 'Ashura',
      text: 'Day 10 of Muharram. Shia Muslims mourn Husayn, a grandson of the Prophet Muhammad. Many Sunni Muslims fast.' },
    { id: 'ramadan', calendar: 'islamic', on: [9, 1], name: 'Ramadan starts', short: 'Ramadan starts', month: true,
      text: 'The first day of the month of fasting from dawn to sunset.' },
    { id: 'eid-al-fitr', calendar: 'islamic', on: [10, 1], name: 'Eid al-Fitr', short: 'Eid al-Fitr',
      text: 'The feast that marks the end of Ramadan.' },
    { id: 'eid-al-adha', calendar: 'islamic', on: [12, 10], name: 'Eid al-Adha', short: 'Eid al-Adha',
      text: 'The Feast of Sacrifice, held during the Hajj, the yearly pilgrimage to Mecca.' },
  ];
  const LONGEST_WAIT = 400;      // days; a lunar year has at most 385

  const nextDay = (date, n) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
  const isOn = (event, month, day) => event.on && event.on[0] === month && event.on[1] === day;

  function chineseOn(date) {
    const c = Lunar.fromDate(date), found = [];
    for (const event of EVENTS) {
      if (event.calendar !== 'chinese') continue;
      const hit = event.id === 'qingming' ? date.getMonth() === 3 && date.getDate() === Lunar.qingming(date.getFullYear())
        // not "month 12, day 30": in many years the last day is day 29
        : event.id === 'new-year-eve' ? c.month === 12 && c.day >= 29 && Lunar.isNewYear(Lunar.fromDate(nextDay(date, 1)))
          : !c.leap && isOn(event, c.month, c.day);
      if (hit) found.push(event);
    }
    return found;
  }

  function islamicOn(date, rule) {
    const i = Text.islamic(date, rule);
    return EVENTS.filter(event => event.calendar === 'islamic' && isOn(event, i.month, i.day));
  }

  /** The festivals of both calendars on a day. */
  const on = (date, rule) => [...chineseOn(date), ...islamicOn(date, rule)];

  /** The next date of every festival, from `today` on. `which` is 'chinese', 'islamic' or 'both'. */
  function upcoming(today, which, rule) {
    const list = [], seen = new Set();
    for (let days = 0; days <= LONGEST_WAIT; days++) {
      const date = nextDay(today, days);
      for (const event of [...which === 'islamic' ? [] : chineseOn(date), ...which === 'chinese' ? [] : islamicOn(date, rule)]) {
        if (!seen.has(event.id)) { seen.add(event.id); list.push({ event, date, days }); }
      }
    }
    return list;
  }

  const api = { EVENTS, on, upcoming };
  root.OTCalEvents = api;
  if (node) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
