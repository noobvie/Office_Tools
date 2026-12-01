/* YouTube Downloader — tab controller and the "Get the app" tab (window.YtTabs).

   Needs yt-command.js (window.YtCommand) and js/common.js (copyText) loaded first.
   - Tabs follow the ARIA tabs pattern: only the active tab is in the Tab order; ArrowLeft/Right,
     Home and End move between tabs. Deep links: #download (also no hash), #app, #library, and
     #app-advanced (the app tab with the command builder open). Element ids are tab-* / pane-*,
     never a bare tab name, so a hash never makes the browser jump-scroll to an element.
   - A tab click replaces the history entry (no back-button spam); a hash link (the Download
     fallback card) is an ordinary navigation and is followed through hashchange.
   - Every app card is in the DOM from the start; without JS a <noscript> style in index.html
     shows every pane one after another and hides the tab bar. Detection only moves the
     matching group first and adds a "Recommended" badge.
   - Everything this file renders is built with createElement/textContent: no innerHTML.
   Other scripts react to tab changes through the 'yt-tab-change' event on document
   (detail.tab) or read YtTabs.current(). */
(function () {
  'use strict';

  const YC = window.YtCommand;
  const TABS = ['download', 'app', 'library'];
  const $ = id => document.getElementById(id);
  const tablist = $('ytTabs');
  if (!YC || !tablist) return;

  let curTab = 'download';

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  /* ── Tabs ── */
  function tabFromHash(hash) {
    const h = String(hash || '').replace(/^#/, '');
    if (h === 'app-advanced') return 'app';
    return TABS.includes(h) ? h : 'download';
  }

  function showTab(id, opts) {
    const o = opts || {};
    if (!TABS.includes(id)) id = 'download';
    const changed = id !== curTab;
    curTab = id;
    tablist.querySelectorAll('[role="tab"]').forEach(b => {
      const on = b.dataset.tab === id;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    document.querySelectorAll('.yt-pane').forEach(p => p.classList.toggle('active', p.id === 'pane-' + id));
    if (o.updateHash) {
      try { history.replaceState(null, '', id === 'download' ? location.pathname + location.search : '#' + id); } catch (e) { /* file: pages */ }
    }
    if (o.focusTab) { const b = $('tab-' + id); if (b) b.focus(); }
    if (changed || o.initial) document.dispatchEvent(new CustomEvent('yt-tab-change', { detail: { tab: id } }));
  }

  function followHash(initial) {
    const h = location.hash.replace(/^#/, '');
    showTab(tabFromHash(h), { initial });
    if (h === 'app-advanced') {
      const adv = $('app-advanced');
      if (adv) { adv.open = true; adv.scrollIntoView({ block: 'start' }); }
    } else if (!initial && TABS.includes(h)) {
      // Arrived from an in-page link (the fallback card): put focus and view on the tab itself.
      const b = $('tab-' + h);
      if (b) { b.focus({ preventScroll: true }); tablist.scrollIntoView({ block: 'start' }); }
    }
  }

  // The tab bar uses the shared .tabs/.tab-btn styling, so common.js initTabs() also binds a
  // click handler to these buttons (at DOMContentLoaded, after this one). That handler looks
  // for a pane whose id equals data-tab ("app"), finds none (ours are "pane-app") and hides
  // every pane, leaving a blank tab. This handler is registered first, so it stops the rest.
  tablist.querySelectorAll('[role="tab"]').forEach(b =>
    b.addEventListener('click', e => {
      e.stopImmediatePropagation();
      showTab(b.dataset.tab, { updateHash: true });
    }));
  tablist.addEventListener('keydown', e => {
    const list = Array.from(tablist.querySelectorAll('[role="tab"]'));
    const i = list.indexOf(document.activeElement);
    if (i < 0) return;
    const n = e.key === 'ArrowRight' ? (i + 1) % list.length
      : e.key === 'ArrowLeft' ? (i - 1 + list.length) % list.length
      : e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : -1;
    if (n < 0) return;
    e.preventDefault();
    showTab(list[n].dataset.tab, { updateHash: true, focusTab: true });
  });
  window.addEventListener('hashchange', () => followHash(false));

  /* ── Get the app: device recommendation ── */
  const platform = YC.detectPlatform({
    ua: navigator.userAgent,
    uaDataPlatform: navigator.userAgentData && navigator.userAgentData.platform,
    maxTouchPoints: navigator.maxTouchPoints,
  });
  const PLATFORM_LABEL = { windows: 'Windows', mac: 'macOS', linux: 'Linux', android: 'Android', ios: 'iPhone / iPad', chromeos: 'Chromebook' };
  // Which group comes first, and which cards get the badge, per detected platform.
  const PICKS = {
    windows:  { groups: ['desktop'], cards: ['parabolic'] },
    mac:      { groups: ['desktop'], cards: ['parabolic'] },
    linux:    { groups: ['desktop'], cards: ['parabolic'] },
    android:  { groups: ['android'], cards: ['ytdlnis'] },
    ios:      { groups: ['ios'],     cards: [] },
    chromeos: { groups: ['android', 'desktop'], cards: ['ytdlnis'] },
  };
  const REC_TEXT = {
    windows:  'Parabolic is free and open source. Stacher is a free Windows alternative.',
    mac:      'Parabolic is free and open source and runs on Apple silicon and Intel Macs.',
    linux:    'Parabolic is free and open source; Flathub installs it on most distributions.',
    android:  'YTDLnis is free and open source. Follow the install steps under the Android apps.',
    ios:      'There is no good downloader app for iPhone or iPad. The Download tab works in Safari while our server is up; otherwise use the Offline library.',
    chromeos: 'Android apps from F-Droid work on most Chromebooks. With Linux turned on, Parabolic from Flathub works too.',
  };

  const groupsBox = $('appGroups');
  const stableOrder = groupsBox ? Array.from(groupsBox.children) : [];
  const pick = PICKS[platform];
  const showAllBtn = $('appShowAll');

  function arrange(recommendedFirst) {
    if (!groupsBox) return;
    let order = stableOrder.slice();
    if (recommendedFirst && pick) {
      const first = pick.groups.map(g => stableOrder.find(n => n.dataset.group === g)).filter(Boolean);
      order = first.concat(order.filter(n => !first.includes(n)));
    }
    order.forEach(n => groupsBox.appendChild(n));
  }

  if (pick) {
    const rec = $('appRec');
    if (rec) {
      rec.textContent = '';
      rec.appendChild(el('strong', null, 'Recommended for your device (' + PLATFORM_LABEL[platform] + '): '));
      rec.appendChild(document.createTextNode(REC_TEXT[platform]));
      rec.hidden = false;
    }
    pick.cards.forEach(c => {
      const card = document.querySelector('.yt-app[data-app="' + c + '"] .yt-app-head');
      if (card) card.appendChild(el('span', 'badge badge-success yt-rec-badge', 'Recommended for your device'));
    });
    arrange(true);
    if (showAllBtn) {
      showAllBtn.hidden = false;
      // A toggle button: the label stays the same and aria-pressed carries the state.
      showAllBtn.addEventListener('click', () => {
        const all = showAllBtn.getAttribute('aria-pressed') !== 'true';
        showAllBtn.setAttribute('aria-pressed', all ? 'true' : 'false');
        arrange(!all);
      });
    }
  }

  /* ── Advanced: yt-dlp command builder ── */
  const ERR = {
    invalid_url:      'That is not a valid YouTube link. Copy it again from the address bar or the Share button.',
    unsupported_host: 'Only youtube.com and youtu.be links work here.',
    unsupported_url:  'Paste a link to one video or a playlist — channel, search and other pages are not supported.',
    no_playlist:      'This link has no playlist.',
  };
  const form = $('cmdForm');
  const urlIn = $('cmdUrl');
  const fmtBox = $('cmdFormats');
  const plIn = $('cmdPlaylist');
  const subsIn = $('cmdSubs');
  const langIn = $('cmdSubLang');
  const errEl = $('cmdError');
  const outEl = $('cmdOut');
  const textEl = $('cmdText');
  const notesEl = $('cmdNotes');
  const copyBtn = $('cmdCopy');
  const shellHint = $('cmdShellHint');

  if (form && fmtBox) {
    YC.FORMATS.forEach(f => {
      const lab = el('label', 'yt-radio');
      const r = document.createElement('input');
      r.type = 'radio'; r.name = 'cmdFormat'; r.value = f.id;
      if (f.id === 'mp4-1080') r.checked = true;
      lab.appendChild(r);
      lab.appendChild(document.createTextNode(' ' + f.label));
      fmtBox.appendChild(lab);
    });
    const nav = (navigator.language || 'en').split('-')[0].toLowerCase();
    langIn.value = /^[a-z]{2,3}$/.test(nav) ? nav : 'en';
    const shellIn = form.querySelector('input[name="cmdShell"][value="' + (platform === 'windows' ? 'pwsh' : 'bash') + '"]');
    if (shellIn) shellIn.checked = true;

    let lastErr = '';
    const setError = msg => {
      if (msg === lastErr) return;   // role=alert re-announces on every change, so only real changes
      lastErr = msg;
      errEl.textContent = msg;
      errEl.hidden = !msg;
    };

    const render = () => {
      const raw = urlIn.value;
      const fmtId = (form.querySelector('input[name="cmdFormat"]:checked') || {}).value;
      const fmt = YC.FORMATS.find(f => f.id === fmtId);
      const isVideo = !!fmt && fmt.kind === 'video';
      subsIn.disabled = !isVideo;
      langIn.disabled = !isVideo || !subsIn.checked;

      if (!raw.trim()) { setError(''); outEl.hidden = true; plIn.disabled = true; plIn.checked = false; return; }
      const p = YC.parseYouTubeUrl(raw);
      if (!p.ok) { setError(ERR[p.error] || ERR.invalid_url); outEl.hidden = true; plIn.disabled = true; return; }
      // A bare playlist link always builds the whole-playlist command; a plain video has no list.
      if (p.kind === 'playlist') { plIn.checked = true; plIn.disabled = true; }
      else if (p.kind === 'video') { plIn.checked = false; plIn.disabled = true; }
      else plIn.disabled = false;

      const res = YC.buildCommand({
        url: raw,
        format: fmtId,
        playlist: plIn.checked,
        subs: isVideo && subsIn.checked,
        subLang: langIn.value,
        shell: (form.querySelector('input[name="cmdShell"]:checked') || {}).value,
      });
      if (!res.ok) { setError(ERR[res.error] || 'This combination cannot be built.'); outEl.hidden = true; return; }
      setError('');
      textEl.textContent = res.text;
      if (shellHint) shellHint.hidden = (form.querySelector('input[name="cmdShell"]:checked') || {}).value !== 'pwsh';
      notesEl.textContent = '';
      res.notes.forEach(n => notesEl.appendChild(el('li', null, n)));
      outEl.hidden = false;
    };
    form.addEventListener('input', render);
    form.addEventListener('change', render);
    form.addEventListener('submit', e => { e.preventDefault(); render(); });
    copyBtn.addEventListener('click', () => { if (textEl.textContent) copyText(textEl.textContent, copyBtn); });
    render();
  }

  /* ── Advanced: package-manager install commands ── */
  const installBox = $('installBlocks');
  if (installBox) {
    const order = ['windows', 'mac', 'linux'];
    const mine = platform === 'chromeos' ? 'linux' : platform;
    if (order.includes(mine)) order.sort((a, b) => (a === mine ? -1 : b === mine ? 1 : 0));
    const SHELL_LABEL = { pwsh: 'PowerShell', bash: 'Terminal' };
    const cmdRow = cmd => {
      const row = el('div', 'yt-cmd-row');
      const pre = el('pre', 'yt-pre');
      pre.appendChild(el('code', null, cmd));
      const b = el('button', 'btn btn-secondary yt-copy', 'Copy');
      b.type = 'button';
      b.setAttribute('aria-label', 'Copy: ' + cmd);
      b.addEventListener('click', () => copyText(cmd, b));
      row.appendChild(pre);
      row.appendChild(b);
      return row;
    };
    order.forEach(p => {
      const set = YC.installCommands(p);
      if (!set) return;
      const sec = el('section', 'yt-install');
      sec.appendChild(el('h4', null, PLATFORM_LABEL[p] + ' — ' + SHELL_LABEL[set.shell]));
      set.install.forEach(c => sec.appendChild(cmdRow(c)));
      if (set.upgrade.length) {
        sec.appendChild(el('p', 'yt-muted', 'Update later:'));
        set.upgrade.forEach(c => sec.appendChild(cmdRow(c)));
      }
      if (set.gui.length) {
        sec.appendChild(el('p', 'yt-muted', 'The desktop apps, installed the same way:'));
        set.gui.forEach(c => sec.appendChild(cmdRow(c)));
      }
      if (set.notes.length) {
        const ul = el('ul', 'yt-notes');
        set.notes.forEach(n => ul.appendChild(el('li', null, n)));
        sec.appendChild(ul);
      }
      installBox.appendChild(sec);
    });
  }

  followHash(true);

  window.YtTabs = Object.freeze({ show: id => showTab(id, { updateHash: true }), current: () => curTab, platform });
})();
