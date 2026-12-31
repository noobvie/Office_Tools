/* World Calendar page: draws the month grid, the legend, the selected day, the upcoming
   festivals and the converter. What a date is called comes from cal-text.js, festivals from cal-events.js,
   calendar files from cal-ics.js. */
(function () {
  'use strict';

  const T = OTCalText, STORE = 'ot-calendar', $ = id => document.getElementById(id);

  /* ---- settings ---- */

  const CHOICES = { with: ['chinese', 'islamic', 'both'], week: ['0', '1'], zh: [false, true], islam: ['umalqura', 'civil'] };
  const settings = { with: 'chinese', week: '0', zh: false, islam: 'umalqura' };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE)) || {};
    for (const k in CHOICES) if (CHOICES[k].includes(saved[k])) settings[k] = saved[k];
  } catch (e) { /* storage blocked or damaged: defaults */ }
  const remembered = { ...settings };      // a share link changes the settings for this visit only
  function set(key, value) {
    settings[key] = remembered[key] = value;
    try { localStorage.setItem(STORE, JSON.stringify(remembered)); } catch (e) { /* not remembered */ }
    render();
  }

  /* ---- state ---- */

  const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  const same = (a, b) => a.getTime() === b.getTime();
  const inMonth = d => d.getFullYear() === nav.getFullYear() && d.getMonth() === nav.getMonth();

  let today = startOfDay(new Date());
  let selected = today;
  let nav = new Date(today.getFullYear(), today.getMonth(), 1);

  // The Western calendar in its present form starts in 1582; far in the future estimates mean little.
  const MIN_YEAR = 1583, MAX_YEAR = 2999;
  const inRange = year => year >= MIN_YEAR && year <= MAX_YEAR;

  /* ---- small DOM helper: text is always set as text ---- */

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const k in attrs) if (attrs[k] !== null) el.setAttribute(k, attrs[k]);
    el.append(...children.filter(c => c !== null && c !== ''));
    return el;
  }
  /** A name with a second, shorter form for phones. */
  const fit = (long, short) => long === short ? [long]
    : [h('span', { class: 'cal-wide' }, long), h('span', { class: 'cal-narrow' }, short)];

  /* ---- grid ---- */

  const showsChinese = () => settings.with !== 'islamic';
  const showsIslamic = () => settings.with !== 'chinese';
  const islamic = date => T.islamic(date, settings.islam);
  const colourOf = event => event.calendar === 'chinese' ? 'cal-zh' : 'cal-is';
  const festivals = (date, calendar) => OTCalEvents.on(date, settings.islam)
    .filter(e => calendar ? e.calendar === calendar : e.calendar === 'chinese' ? showsChinese() : showsIslamic());

  /** The names below the numbers of a day: the month that starts and the festivals. On phones a festival is a mark. */
  function dayNames(date, info, calendar, monthZh) {
    const events = festivals(date, calendar), names = [];
    if (info.first && !events.some(e => e.month)) names.push(h('span', { class: 'cal-name ' + colourOf({ calendar }) }, ...fit(info.name, info.short), monthZh));
    for (const e of events) names.push(h('span', { class: 'cal-name cal-event ' + colourOf(e) + (e.month ? '' : ' cal-wide') },
      ...(e.month ? fit(e.short, e.short.replace(/^(Chinese|Islamic) | starts$/, '')) : [e.short])));
    return names;
  }

  function dayContent(date) {
    const out = [h('span', { class: 'cal-west' }, String(date.getDate()))];
    const names = [], marks = festivals(date).filter(e => !e.month);
    if (marks.length) out.push(h('span', { class: 'cal-marks' }, ...marks.map(e => h('span', { class: colourOf(e) }))));
    if (showsChinese()) {
      const c = T.chinese(date);
      if (c.day === 1 || c.day === 15) out.push(h('span', { class: 'cal-moon' }, T.moon(c.day).icon));
      out.push(h('span', { class: 'cal-line cal-zh' }, c.date + (settings.zh ? ' ' + c.dayZh : '')));
      names.push(...dayNames(date, c, 'chinese', settings.zh ? ' ' + c.monthZh : ''));
    }
    if (showsIslamic()) {
      const i = islamic(date);
      out.push(h('span', { class: 'cal-line cal-is' }, '☾' + i.date));
      names.push(...dayNames(date, i, 'islamic', ''));
    }
    return [...out, ...names];
  }

  function spokenLabel(date) {
    const parts = [T.western(date)];
    if (showsChinese()) parts.push(T.chinese(date).spoken);
    if (showsIslamic()) parts.push(islamic(date).spoken);
    return [...parts, ...festivals(date).map(e => e.name)].join(', ');
  }

  /** The calendar whose months are tinted. */
  const bandOf = date => (showsChinese() ? T.chinese : islamic)(date);

  function drawGrid() {
    const grid = $('calGrid'), week = +settings.week, hadFocus = grid.contains(document.activeElement);
    const start = addDays(nav, -((nav.getDay() - week + 7) % 7));
    const lastDay = new Date(nav.getFullYear(), nav.getMonth() + 1, 0);
    const tabStop = inMonth(selected) ? selected : inMonth(today) ? today : nav;

    const head = h('div', { class: 'cal-row', role: 'row' });
    for (let i = 0; i < 7; i++) {
      const name = T.WEEKDAYS[(week + i) % 7];
      head.append(h('div', { class: 'cal-wd' + (/^S/.test(name) ? ' weekend' : ''), role: 'columnheader', 'aria-label': name }, name.slice(0, 3)));
    }
    const rows = [head];

    let band = false, key = bandOf(start).key;
    for (let first = start; first <= lastDay; first = addDays(first, 7)) {
      const row = h('div', { class: 'cal-row', role: 'row' });
      for (let i = 0; i < 7; i++) {
        const date = addDays(first, i), info = bandOf(date);
        if (info.key !== key) { band = !band; key = info.key; }
        const cls = ['cal-day', band && 'band', info.first && 'starts', !inMonth(date) && 'outside',
          date.getDay() % 6 === 0 && 'weekend', same(date, today) && 'today', same(date, selected) && 'selected'];
        const button = h('button', {
          type: 'button', class: cls.filter(Boolean).join(' '), tabindex: same(date, tabStop) ? '0' : '-1',
          'aria-label': spokenLabel(date), 'aria-current': same(date, today) ? 'date' : null,
        }, ...dayContent(date));
        button.addEventListener('click', () => {
          select(date, { preventScroll: true });
          scrollToView($('dateInfoCard'), 'nearest');
        });
        row.append(h('div', { role: 'gridcell', 'aria-selected': String(same(date, selected)) }, button));
      }
      rows.push(row);
    }
    grid.replaceChildren(...rows);
    if (hadFocus) focusDay({ preventScroll: true });
  }

  const scrollToView = (el, block) => el.scrollIntoView({
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block });
  function focusDay(options) { $('calGrid').querySelector('.cal-day[tabindex="0"]').focus(options); }

  /* ---- title, legend, selected day ---- */

  let titleShown = '';
  function drawTitle() {
    const y = nav.getFullYear(), m = nav.getMonth(), key = [y, m, settings.with, settings.zh, settings.islam].join();
    // screen readers announce the title whenever it is written, so not again for each day of the same month
    if (key === titleShown) return;
    titleShown = key;
    $('monthLabel').textContent = T.MONTHS[m] + ' ' + y;
    $('monthSelect').value = String(m);
    if (+$('yearInput').value !== y) $('yearInput').value = y;
    $('prevBtn').disabled = y === MIN_YEAR && m === 0;
    $('nextBtn').disabled = y === MAX_YEAR && m === 11;
    const lines = [];
    if (showsChinese()) lines.push(h('div', { class: 'cal-span cal-zh' }, h('strong', {}, 'Chinese: '), T.spanText(y, m, T.chinese),
      settings.zh ? h('div', { lang: 'zh-Hant' }, T.spanZh(y, m)) : null));
    if (showsIslamic()) lines.push(h('div', { class: 'cal-span cal-is' }, h('strong', {}, 'Islamic: '), T.spanText(y, m, islamic)));
    $('spanLabels').replaceChildren(...lines);
  }

  function drawLegend() {
    const c = T.chinese(selected), i = islamic(selected);
    const line = (cls, mark, text) => h('li', {}, h('b', { class: cls }, mark), ' ' + text);
    const list = [line('cal-key-west', String(selected.getDate()), 'Western day')];
    if (showsChinese()) {
      list.push(line('cal-zh', c.date, `Chinese ${c.name.toLowerCase()}, day ${c.day}`));
      if (c.leap) list.push(line('cal-zh', '+', 'extra month, added in some years'));
    }
    if (showsIslamic()) list.push(line('cal-is', '☾' + i.date, `Islamic ${i.date} ${i.name}`));
    list.push(h('li', {}, h('span', { class: 'cal-swatch' }), ` a new ${showsChinese() ? 'Chinese' : 'Islamic'} month starts`));
    list.push(h('li', { class: 'cal-legend-mark' }, h('span', { class: 'cal-diamond' }), ' a festival'));
    if (showsChinese()) list.push(h('li', { class: 'cal-legend-moon' }, '🌑 🌕 new and full moon, approximate'));
    $('calLegend').replaceChildren(
      h('div', { class: 'cal-legend-day', 'aria-hidden': 'true' }, h('div', { class: 'cal-day' }, ...dayContent(selected))),
      h('ul', { 'aria-label': 'How to read a day' }, ...list));
  }

  const SIGHTING = 'Calculated. Local moon sighting can differ by a day or two.';
  function drawDay() {
    const c = T.chinese(selected), i = islamic(selected);
    const sub = (text, attrs) => text ? h('p', { class: 'cal-detail-sub', ...attrs }, text) : null;
    const box = (cls, label, main, ...subs) => h('section', { class: 'cal-detail ' + cls },
      h('h3', {}, label), h('p', { class: 'cal-detail-main' }, main), ...subs);
    const events = calendar => festivals(selected, calendar).map(e => h('p', { class: 'cal-detail-sub cal-detail-event' },
      h('strong', {}, e.name), e.zh ? h('span', { lang: 'zh-Hant' }, ' ' + e.zh) : '', '. ' + e.text));
    $('dateInfoTitle').textContent = T.western(selected) + (same(selected, today) ? ' (today)' : '');
    $('dateInfoGrid').replaceChildren(
      box('cal-detail-zh', '🐉 Chinese', T.chineseLong(c),
        h('p', { class: 'cal-detail-sub' }, h('span', { lang: 'zh-Hant' }, `${c.yearZh} ${c.monthZh}${c.dayZh}`), ' · ', h('span', { lang: 'zh-Latn-pinyin' }, c.pinyin)),
        ...events('chinese'),
        sub(c.leap && `This is an extra month. It repeats the number of month ${c.month}. Without it the calendar would drift away from the seasons.`),
        sub(T.nextYearNote(selected)),
        sub(`${T.moon(c.day).icon} Moon: ${T.moon(c.day).name} (approximate)`),
        sub(!c.official && `Estimated by your browser: it can be a day off, in some years a whole month. Official dates cover ${OTLunar.FROM_YEAR} to ${OTLunar.TO_YEAR}.`)),
      box('cal-detail-is', settings.islam === 'civil' ? '☪️ Islamic (civil rule)' : '☪️ Islamic (Umm al-Qura)', `${i.date} ${i.name} ${i.year}`,
        ...events('islamic'), sub(i.ramadan && i.day > 1 && 'Ramadan is the month of fasting from dawn to sunset.'),
        sub(SIGHTING),
        sub(!i.official && 'Estimated. The Umm al-Qura calendar is published for 1937 to 2077.')));
    $('icsBtn').hidden = !OTCalEvents.on(selected, settings.islam).length;
  }

  /* ---- calendar files ---- */

  function saveIcs(name, events) {
    const url = URL.createObjectURL(new Blob([OTCalIcs.build(events)], { type: 'text/calendar;charset=utf-8' }));
    h('a', { href: url, download: name + '.ics' }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  const festivalFile = (event, date) => event.calendar === 'chinese'
    ? { uid: `${event.id}-${date.getFullYear()}`, date, title: event.name, text: event.text }
    // by Islamic year, so that a file made with the other Islamic calendar moves the event
    : { uid: `${event.id}-${parseInt(islamic(date).year, 10)}ah`, date, title: event.name, text: event.text + ' ' + SIGHTING };

  /* ---- upcoming festivals ---- */

  const FIRST_FEW = 6;
  let allUpcoming = false, upcoming = { key: '' };
  function drawUpcoming() {
    const key = [today.getTime(), settings.with, settings.islam].join();
    if (upcoming.key !== key) upcoming = { key, list: OTCalEvents.upcoming(today, settings.with, settings.islam) };
    const list = allUpcoming ? upcoming.list : upcoming.list.slice(0, FIRST_FEW);
    $('upcomingList').replaceChildren(...list.map(({ event, date, days }) => {
      const button = h('button', { type: 'button', class: 'cal-coming ' + event.calendar },
        h('span', { class: 'cal-coming-name' }, event.name, settings.zh && event.zh ? h('span', { lang: 'zh-Hant' }, ' ' + event.zh) : ''),
        h('span', { class: 'cal-coming-days' }, T.daysLeft(days)),
        h('span', { class: 'cal-coming-date' }, T.western(date)));
      button.addEventListener('click', () => {
        select(date, { preventScroll: true });
        scrollToView(document.querySelector('.cal-nav'), 'start');
      });
      return h('li', {}, button);
    }));
    $('upcomingMore').hidden = upcoming.list.length <= FIRST_FEW;
    $('upcomingMore').textContent = allUpcoming ? 'Show fewer' : `Show all ${upcoming.list.length}`;
    $('upcomingMore').setAttribute('aria-expanded', String(allUpcoming));
    $('upcomingSave').textContent = `Save all ${upcoming.list.length} as a calendar file`;
    $('upcomingNote').hidden = !showsIslamic();
  }

  /* ---- converter: a second view of the selected day, with fields that can be changed ---- */

  const RANGE_NOTE = `This calendar covers January 1, ${MIN_YEAR} to December 31, ${MAX_YEAR}.`;
  const monthValue = m => m.month + (m.leap ? '+' : '');
  const isoDate = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  function setField(el, value) { if (el.value !== value) el.value = value; }   // leaves a field being typed in alone

  function drawConverter(note = '') {
    const c = T.chinese(selected), months = OTLunar.monthsOf(c.lunarYear);
    const month = months.find(m => m.month === c.month && m.leap === c.leap);
    setField($('westInput'), isoDate(selected));
    setField($('lunarYear'), String(c.lunarYear));
    $('lunarPeriod').textContent = T.yearPeriod(c.lunarYear);
    $('lunarMonth').replaceChildren(...months.map(m => h('option', { value: monthValue(m) },
      OTLunar.monthEn(m) + (settings.zh ? ' ' + OTLunar.monthZh(m) : ''))));
    $('lunarMonth').value = monthValue(month);
    $('lunarDay').replaceChildren(...Array.from({ length: month.days }, (_, i) => h('option', { value: String(i + 1) }, String(i + 1))));
    $('lunarDay').value = String(c.day);
    $('convertResult').textContent = T.western(selected) + ' = ' + T.chineseLong(c) + (c.official ? '' : ' (estimated)');
    $('convertNotes').replaceChildren(...[note, T.oldYearNote(selected)].filter(Boolean).map(text => h('p', { class: 'cal-convert-note' }, text)));
    drawBirthday();
  }

  /** The lunar date in the converter: the one asked for, also when this year has a different day for it. */
  function lunarDate() {
    const c = T.chinese(selected);
    return asked || { month: c.month, leap: c.leap, day: c.day };
  }
  const birthdays = () => OTLunar.nextDates(lunarDate(), today, 10);
  function drawBirthday() {
    if (!$('birthday').open) return;
    const l = lunarDate();
    $('birthdayIntro').textContent = `Day ${l.day} of ${OTLunar.monthEn(l).replace('Extra', 'extra')} in the coming years. For a birthday, enter the date of birth above.`;
    $('birthdayList').replaceChildren(...birthdays().map(({ date, used }) => h('li', {}, h('b', {}, T.western(date)),
      h('span', {}, OTLunar.yearEn(used) + (used.leap !== l.leap ? `, normal month ${used.month}` : '') + (used.day !== l.day ? `, day ${used.day}` : '')))));
    const rules = [l.day === 30 && 'This month does not have a day 30 every year. Where it is missing, day 29 is used, the last day of the month.',
      l.leap && 'The extra month exists only in some years. In the others, the normal month with the same number is used.'].filter(Boolean);
    $('birthdayRule').textContent = rules.length ? rules.join(' ') + ' Families differ in this, so ask yours.' : '';
    $('birthdayRule').hidden = !rules.length;
  }

  /** Goes to a date from the converter. The card stays where it is on the screen while the calendar above changes height. */
  function convertTo(date, note) {
    if (!inRange(date.getFullYear())) { drawConverter(RANGE_NOTE); return false; }
    const top = $('convertCard').getBoundingClientRect().top;
    select(date);
    if (note) drawConverter(note);
    scrollBy({ top: $('convertCard').getBoundingClientRect().top - top, behavior: 'instant' });
    return true;
  }

  // The lunar date asked for, kept while only the year changes. Someone born on day 30 who steps through
  // the years gets day 30 back after a year in which that month has 29 days.
  let asked = null;
  function fromLunarFields(e) {
    const [month, extra] = $('lunarMonth').value.split('+');
    const fields = { month: +month, leap: extra !== undefined, day: +$('lunarDay').value };
    const keep = e.target === $('lunarYear') && asked || fields;
    const wanted = { ...keep, year: +$('lunarYear').value }, used = OTLunar.closest(wanted);
    if (!convertTo(OTLunar.toDate(used), T.closestNote(wanted, used))) return;
    asked = keep;       // after convertTo, because selecting any other day forgets it
    drawBirthday();
  }

  function render() {
    $('calApp').dataset.with = settings.with;
    $('zhOption').hidden = !showsChinese();
    $('islamOption').hidden = !showsIslamic();
    drawTitle(); drawGrid(); drawLegend(); drawDay(); drawUpcoming(); drawConverter();
  }

  /* ---- actions ---- */

  function select(date, focus) {
    if (!inRange(date.getFullYear())) return;
    selected = date;
    asked = null;
    nav = new Date(date.getFullYear(), date.getMonth(), 1);
    render();
    if (focus) focusDay(focus);
  }
  function moveMonth(n) { showMonth(nav.getFullYear(), nav.getMonth() + n); }
  function showMonth(year, month) {
    const first = new Date(year, month, 1);
    if (inRange(first.getFullYear())) { nav = first; render(); }
  }
  /** The same day n months on, or the last day of a shorter month. */
  function sameDayInMonth(date, n) {
    const last = new Date(date.getFullYear(), date.getMonth() + n + 1, 0);
    return new Date(last.getFullYear(), last.getMonth(), Math.min(date.getDate(), last.getDate()));
  }

  $('prevBtn').addEventListener('click', () => moveMonth(-1));
  $('nextBtn').addEventListener('click', () => moveMonth(1));
  $('todayBtn').addEventListener('click', () => select(today));

  $('monthSelect').append(...T.MONTHS.map((name, m) => h('option', { value: String(m) }, name)));
  $('monthSelect').addEventListener('change', e => showMonth(nav.getFullYear(), +e.target.value));
  $('yearInput').min = MIN_YEAR;
  $('yearInput').max = MAX_YEAR;
  // "202" on the way to "2027" is out of range and simply waits for the next digit
  $('yearInput').addEventListener('input', e => { if (/^\d{4}$/.test(e.target.value)) showMonth(+e.target.value, nav.getMonth()); });
  $('yearInput').addEventListener('change', e => { e.target.value = nav.getFullYear(); });

  $('upcomingMore').addEventListener('click', () => { allUpcoming = !allUpcoming; drawUpcoming(); });

  $('copyBtn').addEventListener('click', e => {
    if (!e.target.classList.contains('copied')) copyText(T.copyText(selected, settings.islam, festivals(selected)), e.target);
  });

  $('linkBtn').addEventListener('click', e => {
    if (!e.target.classList.contains('copied')) copyText(location.href.split(/[?#]/)[0] + T.linkHash(selected, settings.with, settings.islam), e.target);
  });
  $('printBtn').addEventListener('click', () => print());
  $('icsBtn').addEventListener('click', () => {
    const events = OTCalEvents.on(selected, settings.islam);
    saveIcs(events[0].id + '-' + selected.getFullYear(), events.map(e => festivalFile(e, selected)));
  });
  $('upcomingSave').addEventListener('click', () => saveIcs('festivals', upcoming.list.map(x => festivalFile(x.event, x.date))));

  $('birthday').addEventListener('toggle', drawBirthday);
  const openBirthday = () => { $('birthday').open = true; };
  $('birthdayLink').addEventListener('click', openBirthday);
  if (location.hash === '#birthday') openBirthday();
  $('birthdaySave').addEventListener('click', () => {
    const l = lunarDate(), title = $('birthdayTitle').value.trim() || 'Lunar birthday';
    saveIcs('lunar-birthday', birthdays().map(({ date, used }) => ({
      uid: ['lunar', l.month + (l.leap ? 'x' : ''), l.day, OTCalIcs.code(title), used.year].join('-'), date, title,
      text: [`Day ${l.day} of ${OTLunar.monthEn(l).replace('Extra', 'extra')} in the Chinese lunar calendar.`, T.closestNote({ ...l, year: used.year }, used)].join(' ').trim(),
    })));
  });

  // The first and last lunar year each lie partly inside the range: 1582 ends in January 1583.
  const lunarYearOk = year => year >= MIN_YEAR - 1 && year <= MAX_YEAR;
  $('westInput').min = MIN_YEAR + '-01-01';
  $('westInput').max = MAX_YEAR + '-12-31';
  $('lunarYear').min = MIN_YEAR - 1;
  $('lunarYear').max = MAX_YEAR;
  // Half-typed years ("0198" on the way to 1985) are out of range and wait for the next digit.
  // On leaving a field it shows the selected day again, with the reason if the year was out of range.
  $('westInput').addEventListener('input', e => {
    const [y, m, d] = e.target.value.split('-').map(Number);
    if (inRange(y)) convertTo(new Date(y, m - 1, d));
  });
  $('westInput').addEventListener('blur', e => {
    if (e.target.value !== isoDate(selected)) drawConverter(e.target.value ? RANGE_NOTE : '');
  });
  $('lunarYear').addEventListener('input', e => { if (/^\d{4}$/.test(e.target.value) && lunarYearOk(+e.target.value)) fromLunarFields(e); });
  $('lunarYear').addEventListener('blur', e => {
    if (+e.target.value !== T.chinese(selected).lunarYear) drawConverter(e.target.value ? RANGE_NOTE : '');
  });
  $('lunarMonth').addEventListener('change', fromLunarFields);
  $('lunarDay').addEventListener('change', fromLunarFields);
  // Read results aloud only while the converter is in use; the grid speaks for itself.
  $('convertCard').addEventListener('focusin', () => $('convertStatus').setAttribute('aria-live', 'polite'));
  $('convertCard').addEventListener('focusout', () => $('convertStatus').removeAttribute('aria-live'));

  const radios = document.querySelectorAll('.cal-options input[type="radio"]');
  const checkRadios = () => radios.forEach(input => { input.checked = settings[input.name] === input.value; });
  radios.forEach(input => input.addEventListener('change', () => set(input.name, input.value)));
  checkRadios();
  $('zhCheck').checked = settings.zh;
  $('zhCheck').addEventListener('change', e => set('zh', e.target.checked));

  // Inside the grid all keys below move the day. With nothing focused only Left and Right do, so
  // that Up and Down still scroll the page. Alt+Left (Back) and other shortcuts are left alone.
  document.addEventListener('keydown', e => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const inGrid = $('calGrid').contains(e.target);
    if (!inGrid && !(e.target === document.body && /^Arrow(Left|Right)$/.test(e.key))) return;
    const from = inMonth(selected) ? selected : inMonth(today) ? today : nav;
    const weekday = (from.getDay() - settings.week + 7) % 7;
    const to = {
      ArrowLeft: () => addDays(from, -1), ArrowRight: () => addDays(from, 1),
      ArrowUp: () => addDays(from, -7), ArrowDown: () => addDays(from, 7),
      Home: () => addDays(from, -weekday), End: () => addDays(from, 6 - weekday),
      PageUp: () => sameDayInMonth(from, -1), PageDown: () => sameDayInMonth(from, 1),
    }[e.key];
    if (!to) return;
    e.preventDefault();
    select(to(), {});
  });

  // "Today" moves on when the page stays open past midnight; a sleeping computer can miss the timer.
  function checkToday() {
    const now = startOfDay(new Date());
    if (!same(now, today)) { today = now; render(); }
  }
  (function waitForMidnight() {
    setTimeout(() => { checkToday(); waitForMidnight(); }, addDays(new Date(), 1) - Date.now() + 500);
  })();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkToday(); });

  /** Opens the day of a share link. Other fragments, such as #convertCard, are left to the browser. */
  function openLink() {
    const link = T.readHash(location.hash);
    if (!link || !inRange(link.date.getFullYear())) return;
    if (link.with) settings.with = link.with;
    if (showsIslamic() && link.with) settings.islam = link.islam;
    checkRadios();
    select(link.date);
  }
  window.addEventListener('hashchange', openLink);

  render();
  openLink();
})();
