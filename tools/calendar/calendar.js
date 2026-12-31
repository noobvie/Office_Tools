/* World Calendar page: draws the month grid, the legend and the selected day.
   What a date is called comes from cal-text.js. */
(function () {
  'use strict';

  const T = OTCalText, STORE = 'ot-calendar', $ = id => document.getElementById(id);

  /* ---- settings ---- */

  const CHOICES = { with: ['chinese', 'islamic', 'both'], week: ['0', '1'], zh: [false, true] };
  const settings = { with: 'chinese', week: '0', zh: false };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE)) || {};
    for (const k in CHOICES) if (CHOICES[k].includes(saved[k])) settings[k] = saved[k];
  } catch (e) { /* storage blocked or damaged: defaults */ }
  function set(key, value) {
    settings[key] = value;
    try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch (e) { /* not remembered */ }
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

  function dayContent(date) {
    const out = [h('span', { class: 'cal-west' }, String(date.getDate()))];
    const names = [];
    if (showsChinese()) {
      const c = T.chinese(date);
      out.push(h('span', { class: 'cal-line cal-zh' }, c.date + (settings.zh ? ' ' + c.dayZh : '')));
      if (c.newYear) names.push(h('span', { class: 'cal-name cal-event cal-zh' }, ...fit('Chinese New Year', 'New Year')));
      else if (c.first) names.push(h('span', { class: 'cal-name cal-zh' }, ...fit(c.name, c.short), settings.zh ? ' ' + c.monthZh : ''));
    }
    if (showsIslamic()) {
      const i = T.islamic(date);
      out.push(h('span', { class: 'cal-line cal-is' }, '☾' + i.date));
      if (i.newYear) names.push(h('span', { class: 'cal-name cal-event cal-is' }, ...fit('Islamic New Year', 'New Year')));
      else if (i.first) names.push(h('span', { class: 'cal-name cal-is' }, ...fit(i.name, i.short)));
    }
    return [...out, ...names];
  }

  function spokenLabel(date) {
    const parts = [T.western(date)];
    if (showsChinese()) { const c = T.chinese(date); parts.push(c.spoken); if (c.newYear) parts.push('Chinese New Year'); }
    if (showsIslamic()) { const i = T.islamic(date); parts.push(i.spoken); if (i.newYear) parts.push('Islamic New Year'); }
    return parts.join(', ');
  }

  /** The calendar whose months are tinted. */
  const bandOf = date => (showsChinese() ? T.chinese : T.islamic)(date);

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
          $('dateInfoCard').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
        });
        row.append(h('div', { role: 'gridcell', 'aria-selected': String(same(date, selected)) }, button));
      }
      rows.push(row);
    }
    grid.replaceChildren(...rows);
    if (hadFocus) focusDay({ preventScroll: true });
  }

  function focusDay(options) { $('calGrid').querySelector('.cal-day[tabindex="0"]').focus(options); }

  /* ---- title, legend, selected day ---- */

  function drawTitle() {
    const y = nav.getFullYear(), m = nav.getMonth();
    $('monthLabel').textContent = T.MONTHS[m] + ' ' + y;
    $('monthSelect').value = String(m);
    if (+$('yearInput').value !== y) $('yearInput').value = y;
    $('prevBtn').disabled = y === MIN_YEAR && m === 0;
    $('nextBtn').disabled = y === MAX_YEAR && m === 11;
    const lines = [];
    if (showsChinese()) lines.push(h('div', { class: 'cal-span cal-zh' }, h('strong', {}, 'Chinese: '), T.spanText(y, m, T.chinese),
      settings.zh ? h('div', { lang: 'zh-Hant' }, T.spanZh(y, m)) : null));
    if (showsIslamic()) lines.push(h('div', { class: 'cal-span cal-is' }, h('strong', {}, 'Islamic: '), T.spanText(y, m, T.islamic)));
    $('spanLabels').replaceChildren(...lines);
  }

  function drawLegend() {
    const c = T.chinese(selected), i = T.islamic(selected);
    const line = (cls, mark, text) => h('li', {}, h('b', { class: cls }, mark), ' ' + text);
    const list = [line('cal-key-west', String(selected.getDate()), 'Western day')];
    if (showsChinese()) {
      list.push(line('cal-zh', c.date, `Chinese ${c.name.toLowerCase()}, day ${c.day}`));
      if (c.leap) list.push(line('cal-zh', '+', 'extra month, added in some years'));
    }
    if (showsIslamic()) list.push(line('cal-is', '☾' + i.date, `Islamic ${i.date} ${i.name}`));
    list.push(h('li', {}, h('span', { class: 'cal-swatch' }), ` a new ${showsChinese() ? 'Chinese' : 'Islamic'} month starts`));
    $('calLegend').replaceChildren(
      h('div', { class: 'cal-legend-day', 'aria-hidden': 'true' }, h('div', { class: 'cal-day' }, ...dayContent(selected))),
      h('ul', { 'aria-label': 'How to read a day' }, ...list));
  }

  function drawDay() {
    const c = T.chinese(selected), i = T.islamic(selected);
    const sub = (text, attrs) => text ? h('p', { class: 'cal-detail-sub', ...attrs }, text) : null;
    const box = (cls, label, main, ...subs) => h('section', { class: 'cal-detail ' + cls },
      h('h3', {}, label), h('p', { class: 'cal-detail-main' }, main), ...subs);
    $('dateInfoTitle').textContent = T.western(selected) + (same(selected, today) ? ' (today)' : '');
    $('dateInfoGrid').replaceChildren(
      box('cal-detail-zh', '🐉 Chinese', T.chineseLong(c),
        h('p', { class: 'cal-detail-sub' }, h('span', { lang: 'zh-Hant' }, `${c.yearZh} ${c.monthZh}${c.dayZh}`), ' · ', h('span', { lang: 'zh-Latn-pinyin' }, c.pinyin)),
        sub(c.newYear && '🎊 Chinese New Year'),
        sub(c.leap && `This is an extra month. It repeats the number of month ${c.month}. Without it the calendar would drift away from the seasons.`),
        sub(T.nextYearNote(selected)),
        sub(!c.official && `Estimated. Official dates cover ${OTLunar.FROM_YEAR} to ${OTLunar.TO_YEAR}.`)),
      box('cal-detail-is', '☪️ Islamic', `${i.date} ${i.name} ${i.year}`,
        sub(i.newYear && 'Islamic New Year'), sub(i.ramadan && '🌙 Ramadan')));
  }

  function render() {
    $('calApp').dataset.with = settings.with;
    $('zhOption').hidden = !showsChinese();
    drawTitle(); drawGrid(); drawLegend(); drawDay();
  }

  /* ---- actions ---- */

  function select(date, focus) {
    if (!inRange(date.getFullYear())) return;
    selected = date;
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

  $('copyBtn').addEventListener('click', e => {
    if (!e.target.classList.contains('copied')) copyText(T.copyText(selected), e.target);
  });

  for (const input of document.querySelectorAll('.cal-options input[type="radio"]')) {
    input.checked = settings[input.name] === input.value;
    input.addEventListener('change', () => set(input.name, input.value));
  }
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

  render();
})();
