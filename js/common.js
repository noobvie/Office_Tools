/* ============================================================
   Office Tools — Shared JS
   ============================================================ */

/* Capture script URL before any async code (document.currentScript is only live here) */
const _OT_SCRIPT_SRC = document.currentScript?.src || '';

/* ---------- Google Analytics 4 (centralised — loads on every page) ----------
   The authoritative ID lives HERE, not in config.js, because common.js is the
   only script loaded on EVERY page — many client-only tools (password generator,
   games, etc.) don't load config.js at all. config.js may optionally override or
   disable it (set GA_MEASUREMENT_ID to '' there). Skipped on localhost so dev
   traffic never pollutes the report. */
const OT_GA_ID = 'G-4YG2V55YEY';
(function loadGA() {
  var id = OT_GA_ID;
  if (window.OT_CONFIG && typeof window.OT_CONFIG.GA_MEASUREMENT_ID === 'string') {
    id = window.OT_CONFIG.GA_MEASUREMENT_ID;   // optional override / disable
  }
  var host = location.hostname;
  if (!id) return;
  if (host === 'localhost' || host === '127.0.0.1' || host === '' || location.protocol === 'file:') return;

  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { window.dataLayer.push(arguments); };
  window.gtag('js', new Date());
  window.gtag('config', id);

  var s = document.createElement('script');
  s.async = true;
  s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
  document.head.appendChild(s);
})();

/* ---------- Theme ---------- */
const OT_THEMES  = ['light', 'dark', 'matrix', 'anime'];
const OT_LABELS  = { light: '🌙 Dark', dark: '💻 Matrix', matrix: '🌸 Anime', anime: '☀️ Light' };

(function () {
  const saved = localStorage.getItem('ot-theme') || 'matrix';
  const valid = OT_THEMES.includes(saved) ? saved : 'matrix';
  document.documentElement.setAttribute('data-theme', valid);
})();

function initThemeToggle(btnId = 'themeToggle') {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  function update() {
    const current = document.documentElement.getAttribute('data-theme');
    const label = OT_LABELS[current] || '🌙 Dark';
    const sp  = label.indexOf(' ');
    const ico = sp >= 0 ? label.slice(0, sp) : label;
    const txt = sp >= 0 ? label.slice(sp + 1) : '';
    // Emoji + label as separate spans so the label can be hidden on mobile (icon-only circle)
    btn.innerHTML = `<span class="btn-ico">${ico}</span><span class="btn-label">${escHtml(txt)}</span>`;
  }
  update();
  btn.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme');
    const idx  = OT_THEMES.indexOf(current);
    const next = OT_THEMES[(idx + 1) % OT_THEMES.length];
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('ot-theme', next); } catch(e) {}
    update();
  });
}

/* ---------- Copy to clipboard (with iOS execCommand fallback) ---------- */
function copyText(text, btn) {
  function flash() {
    if (!btn) return;
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = orig; btn.classList.remove('copied'); }, 1800);
  }
  function fallback() {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.focus(); ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      flash();
    } catch(e) {}
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(flash).catch(fallback);
  } else {
    fallback();
  }
}

function makeCopyBtn(containerSelector) {
  document.querySelectorAll(containerSelector + ' .copy-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.closest('.result-box') || document.getElementById(btn.dataset.target);
      const text = target ? (target.value || target.textContent) : '';
      copyText(text.trim(), btn);
    });
  });
}

/* ---------- Tabs ---------- */
function initTabs(containerSelector = '.tabs') {
  document.querySelectorAll(containerSelector).forEach(tabs => {
    tabs.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const group = btn.closest('[data-tabs]') || btn.closest('.card') || document;
        // Only this group's own buttons/panes: a nested tab group keeps its own active pane.
        const own = el => (el.closest('[data-tabs]') || el.closest('.card') || document) === group;
        group.querySelectorAll('.tab-btn').forEach(b => { if (own(b)) b.classList.remove('active'); });
        group.querySelectorAll('.tab-pane').forEach(p => { if (own(p)) p.classList.remove('active'); });
        btn.classList.add('active');
        const pane = document.getElementById(btn.dataset.tab);
        if (pane) pane.classList.add('active');
      });
    });
  });
}

/* ---------- Format numbers ---------- */
function fmt(n) { return Number(n).toLocaleString(); }

/* ---------- Escape HTML ---------- */
function escHtml(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

/* Render user-supplied HTML (a markdown/HTML preview) into `el` without running it.
   DOMParser documents are inert (no script, no resource loads), so the scrub happens before anything is live;
   the nodes are then MOVED into the page, never serialised and re-parsed (that round trip is how mutation-XSS works).
   Dropped: active/embedding elements, every on* attribute, id and name (they would shadow the host page's globals and elements), and href/src/action values that are javascript:, vbscript:
   or data: (data:image/png|jpeg|gif|webp on <img src> stays). Links keep working; scripts, handlers and forms do not. */
function otSetSafeHtml(el, html) {
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
  doc.querySelectorAll('script,style,iframe,frame,frameset,object,embed,applet,link,meta,base,form,svg,math,noscript,template')
    .forEach(n => n.remove());
  const URL_ATTRS = ['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'background', 'ping'];
  doc.body.querySelectorAll('*').forEach(n => {
    for (const a of [...n.attributes]) {
      const name = a.name.toLowerCase();
      const val = a.value.replace(/[\u0000- ]+/g, '').toLowerCase();   // browsers ignore control chars/whitespace inside a scheme
      const badUrl = URL_ATTRS.includes(name) && /^(?:javascript|vbscript|data):/.test(val)
        && !(n.localName === 'img' && name === 'src' && /^data:image\/(?:png|jpe?g|gif|webp);/.test(val));
      if (name.startsWith('on') || name === 'srcdoc' || name === 'id' || name === 'name' || badUrl) n.removeAttribute(a.name);
    }
  });
  el.replaceChildren(...doc.body.childNodes);
}

/* ---------- Header Search (tool pages) ---------- */
function initHeaderSearch() {
  const header = document.querySelector('.site-header');
  if (!header) return;

  const root = _otRootPath();
  const currentPath = window.location.pathname.match(/\/tools\/([^\/]+)/)?.[1] || null;

  // Two cases:
  //  • A search box is already in the markup (e.g. the homepage) — just bolt the
  //    quick-pick dropdown onto it so mobile users can tap a tool directly.
  //  • No search box (tool pages) — build the whole thing, but only on tool pages.
  let wrap = header.querySelector('.header-search-wrap');
  if (wrap) {
    if (wrap.querySelector('.header-search-drop')) return; // already wired
  } else {
    if (!currentPath) return;
    const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
    wrap = document.createElement('div');
    wrap.className = 'header-search-wrap';
    wrap.innerHTML = `<input type="text" id="headerSearch" placeholder="Search tools…" autocomplete="off" aria-label="Search tools"><span class="hs-kbd" id="hsKbd"><kbd>Ctrl</kbd><kbd>K</kbd></span><span class="header-search-icon">${SVG}</span>`;
    // Replace .header-tool-name if it exists, otherwise insert before .header-actions
    const toolNameEl = header.querySelector('.header-tool-name');
    if (toolNameEl) {
      toolNameEl.replaceWith(wrap);
    } else {
      const actions = header.querySelector('.header-actions');
      header.insertBefore(wrap, actions || null);
    }
  }

  const input = wrap.querySelector('input');
  if (!input) return;

  // Ensure a dropdown container exists (built-in wrap doesn't ship one)
  let drop = wrap.querySelector('.header-search-drop');
  if (!drop) {
    drop = document.createElement('div');
    drop.className = 'header-search-drop';
    drop.id = 'headerSearchDrop';
    drop.hidden = true;
    wrap.appendChild(drop);
  }

  const kbd  = wrap.querySelector('.hs-kbd');   // null on the homepage wrap
  const icon = wrap.querySelector('.header-search-icon');
  let activeIdx = -1;

  function showKbd() {
    if (!kbd) return;
    kbd.style.display  = 'flex';
    if (icon) icon.style.display = 'none';
    input.style.paddingRight = '5rem';
  }
  function hideKbd() {
    if (!kbd) return;
    kbd.style.display  = 'none';
    if (icon) icon.style.display = 'flex';
    input.style.paddingRight = '';
  }
  showKbd();

  function dropItems() { return [...drop.querySelectorAll('.hsd-item')]; }

  function highlight(idx) {
    dropItems().forEach((el, i) => el.classList.toggle('hsd-active', i === idx));
    activeIdx = idx;
  }

  function openDrop(q) {
    const query = (q || '').toLowerCase().trim();
    const pool = query
      ? OT_TOOLS.filter(t => t.name.toLowerCase().includes(query) || t.desc.toLowerCase().includes(query) || t.cat.toLowerCase().includes(query))
      : OT_TOOLS.filter(t => t.path !== currentPath).slice(0, 8);

    if (!pool.length) {
      drop.innerHTML = '<div class="hsd-empty">No tools found</div>';
    } else {
      drop.innerHTML = pool.slice(0, 8).map(t =>
        `<a class="hsd-item${t.path === currentPath ? ' hsd-current' : ''}" href="${escHtml(root)}tools/${escHtml(t.path)}/">` +
        `<span class="hsd-icon">${escHtml(t.icon)}</span>` +
        `<span class="hsd-name">${escHtml(t.name)}</span>` +
        `<span class="hsd-cat">${escHtml(t.cat.replace(/^\S+\s/, ''))}</span></a>`
      ).join('');
    }
    drop.hidden = false;
    activeIdx = -1;
  }

  function closeDrop() { drop.hidden = true; activeIdx = -1; }

  input.addEventListener('focus', () => { hideKbd(); openDrop(input.value); });
  input.addEventListener('blur',  () => { if (!input.value) showKbd(); });
  input.addEventListener('input', () => { openDrop(input.value); highlight(-1); });
  input.addEventListener('keydown', e => {
    const els = dropItems();
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = Math.min(activeIdx + 1, els.length - 1);
      highlight(next);
      els[next]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = Math.max(activeIdx - 1, 0);
      highlight(prev);
      els[prev]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && activeIdx >= 0) {
      els[activeIdx]?.click();
    } else if (e.key === 'Escape') {
      closeDrop();
      input.blur();
    }
  });
  document.addEventListener('click', e => { if (!wrap.contains(e.target)) closeDrop(); });
}

/* ---------- Tool Sidebar ---------- */
const OT_TOOLS = [
  // ⏱️ Productivity & Time
  { name: 'Pomodoro Timer',          path: 'pomodoro',              cat: '⏱️ Productivity & Time', icon: '🍅', desc: '25-min focus timer with short and long break intervals' },
  { name: 'Date & Time Calculator',  path: 'date-calculator',       cat: '⏱️ Productivity & Time', icon: '📅', desc: 'Date difference, age, countdown and time unit converter' },
  { name: 'World Calendar',          path: 'calendar',              cat: '⏱️ Productivity & Time', icon: '🗓️', desc: 'Chinese lunar and Islamic dates on a Western calendar, festivals, date converter' },
  { name: 'Stopwatch & Timer',       path: 'timer',                 cat: '⏱️ Productivity & Time', icon: '⏱️', desc: 'Precise stopwatch with lap times and countdown timer' },
  { name: 'Time Zone Converter',     path: 'timezone',              cat: '⏱️ Productivity & Time', icon: '🌐', desc: 'Convert times between any two time zones' },
  { name: 'Work Hours & Timesheet',  path: 'timesheet-calculator',  cat: '⏱️ Productivity & Time', icon: '⏲️', desc: 'Weekly hours from clock in/out and breaks, with overtime and pay',    isNew: true },
  // ✨ Generators
  { name: 'Password Generator',      path: 'password-generator',    cat: '✨ Generators',           icon: '🔑', desc: 'Generate secure random passwords with custom options' },
  { name: 'QR & Barcode Generator',  path: 'qr-generator',          cat: '✨ Generators',           icon: '📱', desc: 'Generate QR codes with logo or barcodes — URL, WiFi, vCard' },
  { name: 'UUID Generator',          path: 'uuid-generator',        cat: '✨ Generators',           icon: '🆔', desc: 'Generate UUID v4 and v7 identifiers, single or bulk' },
  { name: 'Random Number Generator', path: 'random-number',         cat: '✨ Generators',           icon: '🎲', desc: 'Generate random integers or decimals in any range' },
  { name: 'Lorem Ipsum Generator',   path: 'lorem-ipsum',           cat: '✨ Generators',           icon: '📄', desc: 'Generate placeholder text by paragraphs, sentences or words' },
  { name: 'Fake Data Generator',     path: 'fake-data',             cat: '✨ Generators',           icon: '🃏', desc: 'Generate realistic test data — names, emails, addresses' },
  { name: 'Wheel of Names',          path: 'wheel-of-names',        cat: '✨ Generators',           icon: '🎡', desc: 'Spin a wheel to randomly pick a winner from your list' },
  { name: 'Barcode Generator',       path: 'barcode-generator',     cat: '✨ Generators',           icon: '📊', desc: 'Code 128, EAN-13, UPC-A, Code 39 and ITF — download PNG or SVG',       isNew: true },
  { name: 'Invoice Generator',       path: 'invoice-generator',     cat: '✨ Generators',           icon: '🧾', desc: 'Invoices, quotes, estimates and receipts — live preview, tax, PDF/print, no sign-up', isNew: true },
  // 📝 Text & Content
  { name: 'Word Counter',            path: 'word-counter',          cat: '📝 Text & Content',       icon: '📊', desc: 'Count words, characters, sentences and reading time live' },
  { name: 'Markdown Editor',         path: 'markdown-editor',       cat: '📝 Text & Content',       icon: '✍️', desc: 'Live split-pane Markdown editor with HTML preview' },
  { name: 'Text Diff',               path: 'text-diff',             cat: '📝 Text & Content',       icon: '🔀', desc: 'Side-by-side diff with color-highlighted additions and deletions' },
  { name: 'Typing Speed Test',       path: 'typing-speed',          cat: '📝 Text & Content',       icon: '⌨️', desc: 'Measure WPM and accuracy with real-time error tracking' },
  { name: 'Text Case Converter',     path: 'text-case',             cat: '📝 Text & Content',       icon: '🔡', desc: 'Convert to UPPERCASE, camelCase, snake_case, kebab-case and more' },
  { name: 'Notepad',                 path: 'notepad',               cat: '📝 Text & Content',       icon: '📝', desc: 'Auto-saving scratch pad with up to 5 named notes' },
  { name: 'Remove Duplicate Lines & Sort', path: 'dedupe-sort',     cat: '📝 Text & Content',       icon: '🧹', desc: 'Dedupe, sort, trim, change case, reverse and shuffle text lines',     isNew: true },
  { name: 'Find & Replace + Extract', path: 'find-replace', cat: '📝 Text & Content', icon: '🔎', desc: 'Find & replace (plain or regex, many rules) and extract emails, URLs, phones, IPs', isNew: true },
  { name: 'Text Redactor', path: 'text-redactor', cat: '📝 Text & Content', icon: '⬛', desc: 'Redact emails, phones, cards, IBANs, IPs, keys and custom words from text before sharing', isNew: true },
  { name: 'Markdown ↔ HTML Converter', path: 'markdown-html',       cat: '📝 Text & Content',       icon: '📝', desc: 'Two-way Markdown and HTML conversion with a live preview',             isNew: true },
  // 🔒 Encoding & Crypto
  { name: 'Base64 Converter',        path: 'base64-converter',      cat: '🔒 Encoding & Crypto',    icon: '🔄', desc: 'Encode and decode text or files to/from Base64' },
  { name: 'URL Encoder / Decoder',   path: 'url-encoder',           cat: '🔒 Encoding & Crypto',    icon: '🔗', desc: 'Percent-encode and decode URLs with before/after diff' },
  { name: 'Unix Timestamp',          path: 'unix-timestamp',        cat: '🔒 Encoding & Crypto',    icon: '🕐', desc: 'Convert Unix timestamps to dates and vice versa' },
  { name: 'Hash Generator',          path: 'hash-generator',        cat: '🔒 Encoding & Crypto',    icon: '🔑', desc: 'Generate SHA-256, SHA-512 and HMAC hashes from text or files' },
  { name: 'TOTP / 2FA Code Generator', path: 'totp-generator', cat: '🔒 Encoding & Crypto', icon: '🔢', desc: 'Live 2FA codes from a Base32 secret or otpauth:// link — verify codes, create secrets', isNew: true },
  { name: 'Encrypt / Decrypt Text & Files', path: 'text-encrypt', cat: '🔒 Encoding & Crypto', icon: '🔐', desc: 'Password-encrypt a message or file with AES-256-GCM and decrypt it again', isNew: true },
  { name: 'HTML Entity Encoder',     path: 'html-entities',         cat: '🔒 Encoding & Crypto',    icon: '🏷️', desc: 'Encode and decode HTML entities for safe HTML output' },
  { name: 'JWT Decoder',             path: 'jwt-decoder',           cat: '🔒 Encoding & Crypto',    icon: '🔐', desc: 'Decode JSON Web Tokens — header, payload, expiry and claims' },
  { name: 'Number Base Converter',   path: 'base-converter',        cat: '🔒 Encoding & Crypto',    icon: '🔢', desc: 'Convert between binary, octal, decimal and hexadecimal' },
  { name: 'Binary ↔ Text Converter', path: 'binary-text',           cat: '🔒 Encoding & Crypto',    icon: '0️⃣', desc: 'Text to binary and back, with hex and decimal views (UTF-8)',          isNew: true },
  { name: 'Morse Code Translator',   path: 'morse-code',            cat: '🔒 Encoding & Crypto',    icon: '📡', desc: 'Text ↔ Morse with audio beeps, visual flash and adjustable WPM',       isNew: true },
  { name: 'ROT13 & Caesar Cipher',   path: 'caesar-cipher',         cat: '🔒 Encoding & Crypto',    icon: '🔐', desc: 'Encode/decode ROT13 and Caesar shifts, with brute-force cracking',     isNew: true },
  // 🧮 Calculators
  { name: 'Percentage Calculator',   path: 'percentage-calculator', cat: '🧮 Calculators',          icon: '💯', desc: 'Calculate percentages, percent of, and percentage change' },
  { name: 'Aspect Ratio Calculator', path: 'aspect-ratio',          cat: '🧮 Calculators',          icon: '📐', desc: 'Find missing width or height for any aspect ratio' },
  { name: 'Unit Converter',          path: 'unit-converter',        cat: '🧮 Calculators',          icon: '📐', desc: 'Convert length, weight, temperature, volume and more' },
  { name: 'Loan Calculator',         path: 'loan-calculator',       cat: '🧮 Calculators',          icon: '🏦', desc: 'Monthly payment and amortization schedule for any loan' },
  { name: 'Tip Calculator',          path: 'tip-calculator',        cat: '🧮 Calculators',          icon: '🧾', desc: 'Calculate tip and split the bill among friends' },
  { name: 'Number to Words',         path: 'number-words',          cat: '🧮 Calculators',          icon: '🔤', desc: 'Convert numbers to English words for checks and invoices' },
  { name: 'BMI Calculator',          path: 'bmi-calculator',        cat: '🧮 Calculators',          icon: '⚖️', desc: 'Body Mass Index in metric or imperial with healthy weight range' },
  { name: 'Age Calculator',          path: 'age-calculator',        cat: '🧮 Calculators',          icon: '🎂', desc: 'Exact age in years, months and days, plus next-birthday countdown' },
  { name: 'Sales Tax & VAT Calculator', path: 'tax-calculator',     cat: '🧮 Calculators',          icon: '🧾', desc: 'Add tax to a net price or remove VAT from a gross total',            isNew: true },
  { name: 'Discount Calculator',     path: 'discount-calculator',   cat: '🧮 Calculators',          icon: '🏷️', desc: 'Sale price, savings and stacked percent-off discounts',               isNew: true },
  { name: 'Compound Interest Calculator', path: 'compound-interest', cat: '🧮 Calculators',         icon: '📈', desc: 'Project savings growth with contributions and a yearly chart',         isNew: true },
  { name: 'Scientific Calculator',   path: 'scientific-calculator', cat: '🧮 Calculators',          icon: '🔬', desc: 'Trig, logs, powers, roots, factorial and memory — deg or rad',         isNew: true },
  { name: 'Roman Numeral Converter', path: 'roman-numerals',        cat: '🧮 Calculators',          icon: '🏛️', desc: 'Convert numbers to Roman numerals and back, both directions',          isNew: true },
  { name: 'Watts / Volts / Amps Calculator', path: 'electrical-calculator', cat: '🧮 Calculators',   icon: '⚡', desc: "Ohm's Law — enter any two of watts, volts, amps, ohms; get the rest",     isNew: true },
  { name: 'Clothing & Shoe Size Converter', path: 'clothing-size',     cat: '🧮 Calculators',          icon: '👕', desc: 'Convert clothing and shoe sizes between US, UK and EU',                isNew: true },
  { name: 'Resistor Color Code Calculator', path: 'resistor-calculator', cat: '🧮 Calculators',        icon: '🎨', desc: '4/5/6-band resistor colors to resistance and back',                    isNew: true },
  { name: 'Recipe & Cooking Converter', path: 'recipe-converter',      cat: '🧮 Calculators',          icon: '🍳', desc: 'Cups, grams, ounces, tbsp and ml per ingredient, plus a recipe scaler', isNew: true },
  { name: 'Wire Gauge Calculator',   path: 'wire-gauge',            cat: '🧮 Calculators',          icon: '🔌', desc: 'AWG to mm, mm² and ampacity, or find the gauge for a given current',  isNew: true },
  { name: 'Fuel & Trip Cost Calculator', path: 'fuel-cost',         cat: '🧮 Calculators',          icon: '⛽', desc: 'Trip fuel cost from distance, economy and price — mpg or L/100km',     isNew: true },
  { name: 'TDEE & Calorie Calculator', path: 'tdee-calculator',     cat: '🧮 Calculators',          icon: '🔥', desc: 'BMR and daily maintenance calories with weight-goal targets',          isNew: true },
  // 💻 Development
  { name: 'JSON Editor',             path: 'json-editor',           cat: '💻 Development',          icon: '📋', desc: 'Validate, format and minify JSON with interactive tree view' },
  { name: 'CSV ↔ JSON ↔ Excel',      path: 'csv-json',              cat: '💻 Development',          icon: '⇄',  desc: 'Convert CSV, JSON and Excel (xlsx/xls/ods) with sheet picker and table preview' },
  { name: 'CSV Cleaner & Viewer', path: 'csv-cleaner', cat: '💻 Development', icon: '🧽', desc: 'View and clean CSV — trim, dedupe by column, drop empties, filter, sort, pick columns', isNew: true },
  { name: 'Crontab Explainer',       path: 'crontab',               cat: '💻 Development',          icon: '⏰', desc: 'Parse cron expressions into plain English with next run times' },
  { name: 'Chmod Calculator', path: 'chmod-calculator', cat: '💻 Development', icon: '🔏', desc: 'Linux file permissions — octal ↔ rwx ↔ chmod command, with setuid/setgid/sticky', isNew: true },
  { name: 'Hex Viewer & File Inspector', path: 'hex-viewer', cat: '💻 Development', icon: '🧬', desc: 'Hex dump any file, search bytes/text, and detect its real type from the magic number', isNew: true },
  { name: 'cURL Converter', path: 'curl-converter', cat: '💻 Development', icon: '🌀', desc: 'Turn a curl command into fetch, Axios, Python requests, PowerShell or raw HTTP', isNew: true },
  { name: 'Regex Tester',            path: 'regex-tester',          cat: '💻 Development',          icon: '🔍', desc: 'Test regular expressions with live match highlighting' },
  { name: 'SQL Formatter',           path: 'sql-formatter',         cat: '💻 Development',          icon: '🗄️', desc: 'Beautify and minify SQL queries with configurable indent' },
  { name: 'File Compressor',         path: 'file-compressor',       cat: '💻 Development',          icon: '🗜️', desc: 'Create or extract ZIP archives entirely in your browser' },
  { name: 'AI Token Counter',        path: 'ai-token-counter',      cat: '💻 Development',          icon: '🔢', desc: 'Estimate token count and API cost for GPT-4, Claude and more' },
  { name: 'Prompt Template Builder', path: 'ai-prompt-template',    cat: '💻 Development',          icon: '📝', desc: 'Write reusable AI prompts with {{variable}} placeholders' },
  { name: 'JSON Schema Builder',     path: 'ai-json-schema',        cat: '💻 Development',          icon: '🏗️', desc: 'Auto-generate JSON Schema from any JSON or build visually' },
  { name: 'Code Beautifier & Minifier', path: 'code-beautifier',    cat: '💻 Development',          icon: '💅', desc: 'Beautify or minify HTML, CSS and JavaScript with byte comparison',    isNew: true },
  { name: 'JSON ↔ YAML Converter',   path: 'json-yaml',             cat: '💻 Development',          icon: '🔁', desc: 'Two-way JSON and YAML conversion with live validation',               isNew: true },
  { name: 'XML Formatter',           path: 'xml-formatter',         cat: '💻 Development',          icon: '📐', desc: 'Pretty-print, minify and validate XML with configurable indent',      isNew: true },
  { name: 'CSS Gradient Generator',  path: 'gradient-generator',    cat: '💻 Development',          icon: '🌈', desc: 'Build linear and radial CSS gradients visually and copy the CSS',     isNew: true },
  { name: 'Meta Tag Generator',      path: 'meta-tag-generator',    cat: '💻 Development',          icon: '🏷️', desc: 'SEO meta tags with a live Google preview and copy-ready HTML',         isNew: true },
  { name: 'Open Graph & Twitter Card', path: 'og-generator',        cat: '💻 Development',          icon: '🔗', desc: 'OG + Twitter Card tags with a live social share preview',              isNew: true },
  { name: 'Robots.txt Generator',    path: 'robots-generator',      cat: '💻 Development',          icon: '🤖', desc: 'Allow/disallow rules per user-agent, crawl-delay and sitemap line',   isNew: true },
  { name: 'Schema.org JSON-LD Generator', path: 'schema-generator', cat: '💻 Development',          icon: '🏗️', desc: 'Structured data for rich results — Article, Product, FAQ and more',    isNew: true },
  { name: 'URL Slug Generator',      path: 'slug-generator',        cat: '💻 Development',          icon: '🔗', desc: 'Turn titles into clean SEO-friendly URL slugs, single or bulk',       isNew: true },
  { name: 'Favicon Generator',       path: 'favicon-generator',     cat: '💻 Development',          icon: '⭐', desc: 'Favicons from image, emoji or initials — multi-size PNG + HTML',       isNew: true },
  // 🎬 Media
  { name: 'YouTube Downloader',      path: 'yt-downloader',         cat: '🎬 Media',                icon: '📥', desc: 'Download YouTube as MP4/MP3, get a downloader app, or browse the offline library' },
  { name: 'Video Converter',         path: 'video-converter',       cat: '🎬 Media',                icon: '🎬', desc: 'Convert MKV, MOV, AVI, WebM and more to MP4, WebM, GIF — remux or re-encode',  isNew: true },
  { name: 'Audio Converter',         path: 'audio-converter',       cat: '🎬 Media',                icon: '🎵', desc: 'MP4 to MP3, extract audio from video, convert MP3/M4A/OGG/WAV/FLAC',         isNew: true },
  { name: 'Speech & Voice',          path: 'speech-voice',          cat: '🎬 Media',                icon: '🎙️', desc: 'Transcribe mic or audio to text, or convert text to speech' },
  { name: 'Webcam & Mic Test + Screen Recorder', path: 'webcam-mic-test', cat: '🎬 Media', icon: '📹', desc: 'Test your camera and microphone, record your screen or voice — nothing uploaded', isNew: true },
  { name: 'Photo Editor',            path: 'photo-editor',          cat: '🎬 Media',                icon: '🖼️', desc: 'Auto Enhance, adjust colors, add text and remove backgrounds — one photo or many at once' },
  { name: 'Image Converter',         path: 'image-converter',       cat: '🎬 Media',                icon: '🖼️', desc: 'Convert Canon CR3, HEIC and TIFF to JPG, PNG or WebP, many at once, with Auto Enhance' },
  { name: 'Image to Text (OCR)',     path: 'ocr',                   cat: '🎬 Media',                icon: '🔎', desc: 'Extract text from photos, screenshots and scans — 17 languages incl. Vietnamese, Thai, Chinese' },
  { name: 'Image Cropper',           path: 'image-cropper',         cat: '🎬 Media',                icon: '✂️', desc: 'Crop photos with aspect presets, rotate, flip and zoom' },
  { name: 'Image Upscaler',          path: 'image-upscale',         cat: '🎬 Media',                icon: '🔬', desc: 'Enlarge images 2×/3×/4× with high-quality resampling, sharpen and denoise',  isNew: true },
  { name: 'Signature Extractor',     path: 'signature-extractor',   cat: '🎬 Media',                icon: '🖋️', desc: 'Photo of a signature to a clean, cropped PNG, WebP or SVG with a transparent background', isNew: true },
  { name: 'Image Redaction',         path: 'image-redact',          cat: '🎬 Media',                icon: '🚫', desc: 'Blur, pixelate or black-box sensitive areas; flattened and EXIF stripped',  isNew: true },
  { name: 'Image Compare', path: 'image-compare', cat: '🎬 Media', icon: '🔍', desc: 'Before/after slider, blink, overlay and a pixel-difference map for two images', isNew: true },
  { name: 'Collage & Grid Maker',    path: 'image-collage',         cat: '🎬 Media',                icon: '🧩', desc: 'Combine photos into one grid collage — columns, spacing, background, corners',  isNew: true },
  { name: 'GIF Maker', path: 'gif-maker', cat: '🎬 Media', icon: '🎞️', desc: 'Turn images into an animated GIF — frame order, speed, size, loop, colours, dithering', isNew: true },
  { name: 'Social Media Image Resizer', path: 'social-image-resizer', cat: '🎬 Media', icon: '📐', desc: 'One image → every social size (Instagram, X, LinkedIn, YouTube, OG…) with crop point, ZIP', isNew: true },
  { name: 'SVG to PNG',              path: 'svg-to-png',            cat: '🎬 Media',                icon: '🖌️', desc: 'Rasterize SVG to PNG/JPG/WebP at any scale, with background options',  isNew: true },
  { name: 'Screenshot Beautifier',   path: 'screenshot-beautifier', cat: '🎬 Media',                icon: '🖼️', desc: 'Add gradient backgrounds and shadows to screenshots' },
  { name: 'Color Picker / Eyedropper', path: 'color-picker',        cat: '🎬 Media',                icon: '🎨', desc: 'Pick HEX/RGB/HSL colors from any image with a magnified loupe',       isNew: true },
  { name: 'EXIF Viewer & Remover',   path: 'exif-viewer',           cat: '🎬 Media',                icon: '📷', desc: 'View photo metadata and GPS, then download a stripped clean copy',     isNew: true },
  // 🎨 Design
  { name: 'Color Converter',         path: 'color-converter',       cat: '🎨 Design',               icon: '🎨', desc: 'Convert HEX, RGB, HSL, HSV and CMYK with live preview' },
  { name: 'Contrast Checker',        path: 'contrast-checker',      cat: '🎨 Design',               icon: '♿', desc: 'Check WCAG AA/AAA contrast ratios for color pairs' },
  { name: 'Palette Extractor',       path: 'palette-extractor',     cat: '🎨 Design',               icon: '🎨', desc: 'Extract dominant color palette from any image' },
  { name: 'Character Map',           path: 'char-map',              cat: '🎨 Design',               icon: '🔣', desc: 'Browse and copy special characters, symbols and emoji' },
  // 🌐 Network & Web
  { name: 'Currency Converter',      path: 'currency',              cat: '🌐 Network & Web',        icon: '💱', desc: 'Convert 40+ fiat currencies and crypto with live rates' },
  { name: 'What Is My IP?',          path: 'my-ip',                 cat: '🌐 Network & Web',        icon: '🌐', desc: 'Show your public IP, ISP, country and IPv6 status' },
  { name: 'Internet Speed Test',     path: 'speed-test',            cat: '🌐 Network & Web',        icon: '🚀', desc: 'Measure download and upload speed, ping and jitter in your browser', isNew: true },
  { name: 'VPN / IP Leak Test',      path: 'vpn-leak-test',         cat: '🌐 Network & Web',        icon: '🛡️', desc: 'WebRTC + IPv6 leak check — is your VPN hiding your real IP?',  isNew: true },
  { name: 'IP Location Lookup',      path: 'ip-location',           cat: '🌐 Network & Web',        icon: '📍', desc: 'Country, city, ISP, ASN and map for any IP or domain' },
  { name: 'Campaign URL Builder',    path: 'utm-builder',           cat: '🌐 Network & Web',        icon: '📎', desc: 'Build UTM-tagged URLs for Google Analytics tracking' },
  { name: 'CSR Decoder',             path: 'csr-decoder',           cat: '🌐 Network & Web',        icon: '🔐', desc: 'Decode a CSR — subject, key size, SANs, fingerprints' },
  { name: 'Port Checker',            path: 'port-checker',          cat: '🌐 Network & Web',        icon: '🔌', desc: 'Check if TCP ports are open on any host — IPv4 and IPv6' },
  { name: 'Domain Checker',          path: 'domain-checker',        cat: '🌐 Network & Web',        icon: '🌐', desc: 'WHOIS, RDAP, DNS records and availability across TLDs' },
  { name: 'Online Ping Test',        path: 'ping',                  cat: '🌐 Network & Web',        icon: '📡', desc: 'Ping any host with live output — IPv4 and IPv6 supported' },
  { name: 'Online Traceroute',       path: 'traceroute',            cat: '🌐 Network & Web',        icon: '🔍', desc: 'Trace the network path hop by hop with live streaming output' },
  { name: 'DNS Lookup',              path: 'dns-lookup',            cat: '🌐 Network & Web',        icon: '📋', desc: 'Query A, AAAA, MX, NS, TXT, CNAME, SOA and CAA records' },
  { name: 'Reverse DNS Lookup',      path: 'reverse-dns',           cat: '🌐 Network & Web',        icon: '🔄', desc: 'Resolve any IPv4 or IPv6 address to its hostname via PTR' },
  { name: 'Network Tools',           path: 'network-toolkit',       cat: '🌐 Network & Web',        icon: '🌐', desc: 'Ping, traceroute, DNS, reverse DNS, IPv6 and subnet tools in one hub' },
  { name: 'Email Validator',         path: 'email-validator',       cat: '🌐 Network & Web',        icon: '📧', desc: 'Check email syntax, MX records and disposable/role-based flags',       isNew: true },
  { name: 'Email Deliverability',    path: 'email-deliverability',  cat: '🌐 Network & Web',        icon: '✉️', desc: 'SPF, DKIM, DMARC, MX, MTA-STS and BIMI with a config score',           isNew: true },
  { name: 'DNSBL Blacklist Checker', path: 'dnsbl-checker',         cat: '🌐 Network & Web',        icon: '🚫', desc: 'Is an IP on Spamhaus, SpamCop, Barracuda or other blocklists?',        isNew: true },
  { name: 'Disposable Email Detector', path: 'disposable-email',    cat: '🌐 Network & Web',        icon: '🗑️', desc: 'Flag throwaway/burner email domains — single or bulk list',            isNew: true },
  { name: 'Temp Inbox',              path: 'temp-inbox',            cat: '🌐 Network & Web',        icon: '📨', desc: 'Generate a disposable email address and read incoming mail',           isNew: true },
  { name: 'IPv6 Analyzer',           path: 'ipv6-analyzer',         cat: '🌐 Network & Web',        icon: '🔬', desc: 'Expand, compress and identify IPv6 address type' },
  { name: 'Subnet Calculator',       path: 'subnet-calculator',     cat: '🌐 Network & Web',        icon: '🧮', desc: 'CIDR subnet — network address, mask, host range and total' },
  { name: 'Website Up or Down',      path: 'website-status',        cat: '🌐 Network & Web',        icon: '🔌', desc: 'Check if a website is up or down — HTTP status, response time, SSL' },
  { name: 'URL Expander & Redirect Checker', path: 'url-expander', cat: '🌐 Network & Web',      icon: '🧭', desc: 'Unshorten a link without opening it — every redirect hop and the final URL', isNew: true },
  { name: 'Web Proxy',               path: 'web-proxy',             cat: '🌐 Network & Web',        icon: '🛡️', desc: 'View blocked or geo-restricted pages through an online proxy' },
  { name: 'File Drop',               path: 'file-drop',             cat: '🌐 Network & Web',        icon: '📡', desc: 'AirDrop for any OS — send files device-to-device, peer-to-peer, no upload', isNew: true },
  { name: 'Trickle ICE Test',        path: 'webrtc-ice-test',       cat: '🌐 Network & Web',        icon: '🧊', desc: 'Test a STUN or TURN server — gather WebRTC ICE candidates live in the browser', isNew: true },
  { name: 'Chat Room',               path: 'chat-room',             cat: '🌐 Network & Web',        icon: '💬', desc: 'Temporary group chat — share a code, chat + send files, auto-deleted when everyone leaves', isNew: true },
  { name: 'Screen Share',            path: 'screen-share',          cat: '🌐 Network & Web',        icon: '🖥️', desc: 'Show your screen to one person in the browser — voice, chat, laser pointer, view-only', isNew: true, release: 'draft' },
  // 📤 Share
  { name: 'URL Shortener',           path: 'url-shortener',         cat: '📤 Share',                icon: '🔗', desc: 'Create short links with optional custom alias and expiry' },
  { name: 'Pastebin',                path: 'pastebin',              cat: '📤 Share',                icon: '📋', desc: 'Share code and text via private link with burn-after-read' },
  { name: 'File Share',              path: 'file-share',            cat: '📤 Share',                icon: '📦', desc: 'Upload archives and share a download link, auto-deleted after 7 days' },
  // 📁 PDF
  { name: 'PDF Toolkit',             path: 'pdf-toolkit',           cat: '📁 PDF',                  icon: '📑', desc: 'Merge, split, reorder, rotate and delete pages, compress, password-protect or unlock PDFs' },
  { name: 'PDF to Text',             path: 'pdf-to-text',           cat: '📁 PDF',                  icon: '📄', desc: 'Extract text from any PDF, with OCR for scanned pages — copy or download as .txt or .docx' },
  { name: 'Image to PDF',            path: 'image-to-pdf',          cat: '📁 PDF',                  icon: '🖼️', desc: 'Combine JPG/PNG/WebP images into one PDF — reorder, A4/Letter' },
  { name: 'PDF Enhance & Clean',     path: 'pdf-enhance',           cat: '📁 PDF',                  icon: '🧼', desc: 'Deskew, sharpen and clean scanned PDFs, add a searchable OCR text layer',  isNew: true },
  { name: 'PDF to Images',           path: 'pdf-to-images',         cat: '📁 PDF',                  icon: '🖼️', desc: 'Convert PDF pages to PNG/JPG — pick resolution and range, download or ZIP',  isNew: true },
  { name: 'Sign PDF',                path: 'pdf-sign',              cat: '📁 PDF',                  icon: '✍️', desc: 'Draw, type or upload a signature, place it on a page and download the signed PDF',  isNew: true },
  { name: 'PDF Watermark & Page Numbers', path: 'pdf-watermark',    cat: '📁 PDF',                  icon: '💧', desc: 'Stamp a text watermark and add page numbers with a live preview',  isNew: true },
  { name: 'PDF Compare', path: 'pdf-compare', cat: '📁 PDF', icon: '📑', desc: 'Compare two PDF versions — per-page summary, word-level text diff, visual difference map', isNew: true },
  // 🎮 Relax
  { name: '2048',                    path: '2048',                  cat: '🎮 Relax',                icon: '🔢', desc: 'Slide and merge tiles to reach 2048' },
  { name: 'Sudoku',                  path: 'sudoku',                cat: '🎮 Relax',                icon: '🧩', desc: 'Classic 9×9 Sudoku — Easy, Medium, Hard with pencil mode' },
  { name: 'Gomoku',                  path: 'gomoku',                cat: '🎮 Relax',                icon: '⭕', desc: 'Get 5 stones in a row on a 15×15 board — vs AI or friend' },
  { name: 'Memory Match',            path: 'memory',                cat: '🎮 Relax',                icon: '🎴', desc: 'Flip emoji cards to find matching pairs' },
  { name: 'Chess',                   path: 'chess',                 cat: '🎮 Relax',                icon: '♟️', desc: 'Full-rules chess vs AI or two players' },
  { name: 'Simon Says',              path: 'simon-says',            cat: '🎮 Relax',                icon: '🔴', desc: 'Watch and repeat the color and sound sequence' },
  { name: 'Number Memory',           path: 'number-memory',         cat: '🎮 Relax',                icon: '🔢', desc: 'Memorize and recall growing number sequences' },
  { name: 'Visual Memory',           path: 'visual-memory',         cat: '🎮 Relax',                icon: '🧠', desc: 'Remember which squares light up, then reproduce the pattern' },
  { name: 'Word Memory',             path: 'word-memory',           cat: '🎮 Relax',                icon: '🔤', desc: 'Study a word list and identify which words you actually saw' },
];
// release:'draft' entries stay in the array text (the backend and check-tools read them) but are not public: drop them before the sidebar, search, related tools and New panel see the list.
for (let i = OT_TOOLS.length - 1; i >= 0; i--) if (OT_TOOLS[i].release === 'draft') OT_TOOLS.splice(i, 1);

// The API address for every caller on a page: the configured one (js/config.js, which 46 client-only pages never load), else localhost:3001 only when the page itself is served from localhost, else the same-origin /tools-api that deploy writes into config.js. A public host never falls back to the visitor's own machine.
function otApiBase() {
  const cfg = window.OT_CONFIG && window.OT_CONFIG.API_SERVER_URL;
  if (cfg) return String(cfg).replace(/\/+$/, '');
  return /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? 'http://localhost:3001' : location.origin + '/tools-api';
}

// Scripts loaded on the side, so a failure never blocks a page: tool states the operator set in the admin (badges, hidden/retired tools dropped from the lists) on every page, and the ratings widget on tool pages only.
function _otSideScript(name) {
  if (!_OT_SCRIPT_SRC) return;
  const s = document.createElement('script');
  s.async = true;
  s.src = _OT_SCRIPT_SRC.replace(/common\.js(?=[?#]|$)/, name);
  document.head.appendChild(s);
}
_otSideScript('tool-state.js');
if (/\/tools\/[a-z0-9-]+\/?(?:index\.html)?$/.test(location.pathname)) _otSideScript('reviews.js');

// Expose new-tool paths for the main index Stats panel
window._OT_NEW_TOOLS = OT_TOOLS.filter(t => t.isNew).map(t => t.path);

/* ---------- Related Tools ---------- */
function renderRelatedTools(containerId, tools) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const cards = tools.map(({ path, desc }) => {
    const tool = OT_TOOLS.find(t => t.path === path) || {};
    const d = desc || tool.desc || '';
    return `<a href="../${path}/" class="related-card">
      <span class="related-icon">${tool.icon || '🔧'}</span>
      <div><div class="related-name">${tool.name || path}</div>${d ? `<div class="related-desc">${d}</div>` : ''}</div>
    </a>`;
  }).join('');
  el.innerHTML = `<h2>Related Tools</h2><div class="related-grid">${cards}</div>`;
}

function autoRelatedTools() {
  if (document.getElementById('related-tools')) return; // already manually set
  const m = window.location.pathname.match(/\/tools\/([^\/]+)/);
  if (!m) return;
  const currentPath = m[1];
  const current = OT_TOOLS.find(t => t.path === currentPath);
  if (!current) return;
  const pool = OT_TOOLS.filter(t => t.path !== currentPath && t.cat === current.cat);
  if (!pool.length) return;
  // Shuffle for variety on each visit
  const shuffled = pool.slice().sort(() => Math.random() - 0.5);
  const related = shuffled.slice(0, 4);
  const section = document.createElement('section');
  section.className = 'tool-related';
  section.id = 'related-tools';
  const cards = related.map(t => `<a href="../${t.path}/" class="related-card">
    <span class="related-icon">${t.icon}</span>
    <div><div class="related-name">${t.name}</div>${t.desc ? `<div class="related-desc">${t.desc}</div>` : ''}</div>
  </a>`).join('');
  section.innerHTML = `<h2>Related Tools</h2><div class="related-grid">${cards}</div>`;
  const anchor = document.querySelector('.page-tags') || document.querySelector('.tool-main');
  if (!anchor) return;
  if (anchor.classList.contains('page-tags')) {
    anchor.parentNode.insertBefore(section, anchor);
  } else {
    anchor.appendChild(section);
  }
}

/* ---------- Breadcrumbs (visible nav + BreadcrumbList schema) ---------- */
function renderBreadcrumbs() {
  const main = document.querySelector('.tool-main');
  if (!main || main.querySelector('.tool-breadcrumb')) return;
  const m = window.location.pathname.match(/\/tools\/([^\/]+)/);
  if (!m) return;
  const currentPath = m[1];
  const tool = OT_TOOLS.find(t => t.path === currentPath);
  // Fall back to the page title (minus the " — Office Tools" suffix) for any
  // tool page not listed in OT_TOOLS.
  const name = tool ? tool.name : document.title.replace(/\s*[—|].*$/, '').trim();

  // root resolves to the absolute site root (e.g. https://host/) — links there
  // directly to avoid the /index.html → / 301 the nginx SEO rule performs.
  const root = _otRootPath();

  // Absolute URLs for schema — prefer the canonical link, fall back to location.
  const canonical = document.querySelector('link[rel="canonical"]')?.href || window.location.href;
  const homeUrl = new URL('/', canonical).href;

  // Visible breadcrumb
  const nav = document.createElement('nav');
  nav.className = 'tool-breadcrumb';
  nav.setAttribute('aria-label', 'Breadcrumb');
  nav.innerHTML =
    `<a href="${escHtml(root)}">🛠️ Office Tools</a>` +
    `<span class="bc-sep" aria-hidden="true">›</span>` +
    `<span class="bc-current" aria-current="page">${escHtml(name)}</span>`;
  main.insertBefore(nav, main.firstChild);

  // BreadcrumbList structured data (Google renders JS, then reads injected JSON-LD)
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Office Tools', item: homeUrl },
      { '@type': 'ListItem', position: 2, name, item: canonical },
    ],
  };
  const s = document.createElement('script');
  s.type = 'application/ld+json';
  s.textContent = JSON.stringify(ld);
  document.head.appendChild(s);
}

function initToolSidebar() {
  const m = window.location.pathname.match(/\/tools\/([^\/]+)/);
  if (!m) return;
  const currentPath = m[1];

  // Build permanent left sidebar
  const sidebar = document.createElement('div');
  sidebar.className = 'ot-sidebar';
  sidebar.innerHTML = `
    <div class="ot-sidebar-search">
      <input type="text" id="otSidebarSearch" placeholder="All tools…" autocomplete="off">
    </div>
    <div class="ot-sidebar-list" id="otSidebarList"></div>
  `;

  document.body.appendChild(sidebar);
  document.body.classList.add('has-sidebar');

  // Align sidebar below the sticky header
  function positionSidebar() {
    const h = document.querySelector('.site-header')?.offsetHeight || 53;
    sidebar.style.top = h + 'px';
    sidebar.style.height = `calc(100vh - ${h}px)`;
  }
  positionSidebar();
  window.addEventListener('resize', positionSidebar);

  const searchInput = sidebar.querySelector('#otSidebarSearch');
  const listEl      = sidebar.querySelector('#otSidebarList');

  function renderList(q) {
    const query    = (q || '').toLowerCase().trim();
    const filtered = query
      ? OT_TOOLS.filter(t => t.name.toLowerCase().includes(query) || t.cat.toLowerCase().includes(query))
      : OT_TOOLS;

    const cats = [], map = {};
    for (const t of filtered) {
      if (!map[t.cat]) { map[t.cat] = []; cats.push(t.cat); }
      map[t.cat].push(t);
    }

    let html = '';
    for (const cat of cats) {
      if (!query) html += `<div class="ot-sidebar-cat">${cat}</div>`;
      for (const t of map[cat]) {
        html += `<a class="ot-sidebar-item${t.path === currentPath ? ' current' : ''}" href="../${t.path}/index.html">
          <span class="si-icon">${t.icon}</span><span class="si-name">${t.name}</span>
        </a>`;
      }
    }
    if (!html) html = '<div style="padding:1rem;color:var(--text-muted);font-size:.84rem">No tools found.</div>';
    listEl.innerHTML = html;
  }

  renderList();
  searchInput.addEventListener('input', () => renderList(searchInput.value));

  // Arrow-key + Enter navigation
  searchInput.addEventListener('keydown', e => {
    const items   = [...listEl.querySelectorAll('.ot-sidebar-item')];
    const focused = listEl.querySelector('.ot-sidebar-item.focused');
    let idx = items.indexOf(focused);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (focused) focused.classList.remove('focused');
      idx = (idx + 1) % items.length;
      items[idx]?.classList.add('focused');
      items[idx]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (focused) focused.classList.remove('focused');
      idx = (idx - 1 + items.length) % items.length;
      items[idx]?.classList.add('focused');
      items[idx]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && focused) {
      focused.click();
    }
  });

}

/* ---------- Root path helper (works at any directory depth) ---------- */
function _otRootPath() {
  if (_OT_SCRIPT_SRC) {
    // Derive from the known common.js URL — strip "/js/common.js" → root
    const m = _OT_SCRIPT_SRC.match(/^(.*?)\/js\/common\.js/);
    if (m) return m[1] + '/';
  }
  // Fallback: count non-html path segments
  const segs = window.location.pathname.split('/').filter(s => s && !s.endsWith('.html'));
  return segs.length === 0 ? './' : '../'.repeat(segs.length);
}

/* ---------- Site Footer (every page) ---------- */
// One footer for the hub, every tool page and pages/*. Injected here rather than
// pasted into 130+ files so the wording and links have a single source.
// The flag is the same inline SVG the hub footer always carried (yellow field, three red
// stripes) — an SVG, not an emoji, so it renders identically on every OS.
const OT_GRIN_PATH = 'M135.7,63.5c-2-4.6-3.9-13.6-9.1-15.6c-6.7-2.6-10.9,14.3-11.9,18.6h-1c-1.7-7.3-4-17.7-12-20c-3.7,15.6,3.9,32.5,11,46c7.6-3.6,11.3-15,12-23h1l8,24c6.4-1.8,8.7-8.2,11-14c5-12.4,9.2-27.7,6-41C141.1,41.2,138.2,55,135.7,63.5 M39.7,95.5c8.6-4.1,12.7-17.1,14-26h1c1,4.3,3.7,15.4,9.1,16.1c6.8,0.9,10.4-14.3,10.9-19.1h1c2.2,7.5,4.5,17.3,12,21c2.8-11.7-0.5-24.1-4.8-35c-1.1-2.8-3.3-10.4-7.2-10.4c-6.3,0-9.9,16.7-11,21.4h-1l-8-24C41.6,46.2,34,82,39.7,95.5 M24.7,107.5c10.4,45.6,58.6,71.4,102,52.1c15.8-7,28.3-19.5,35.5-35.1c1.9-4,5.5-11.4,3.4-16.7c-2.1-5.3-22.8,3.4-27.9,5.6c-0.7,0.3-1.2,1-1.4,1.8c-0.3,2.2,1.2,4.3,3.4,4.6c0.1,0,0.2,0,0.3,0l8.7,0.7c-15.7,30.4-58.1,43.8-88,19.5C54,134.6,48,128.2,44,120.5c-1.9-3.7-3.7-8.4-7-11C33.8,107.1,29,106.3,24.7,107.5L24.7,107.5z';
function renderSiteFooter() {
  if (document.querySelector('.site-footer')) return; // page brought its own
  const root = _otRootPath();
  const path = window.location.pathname;
  const onHub    = !/\/(tools|pages)\//.test(path);
  const onDonate = path.endsWith('/donate.html');
  const flagSvg = `<svg class="site-footer-flag" viewBox="0 0 27 18" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Yellow flag with three red stripes"><rect width="27" height="18" fill="#FFCD00"/><rect y="4" width="27" height="2" fill="#DA251D"/><rect y="8" width="27" height="2" fill="#DA251D"/><rect y="12" width="27" height="2" fill="#DA251D"/></svg>`;
  const grin = `<svg class="site-footer-grin" viewBox="0 0 191 191" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="95.5" cy="95.5" r="95.5"/><circle fill="#FEF102" cx="95.3" cy="95.5" r="85.3"/><path d="${OT_GRIN_PATH}"/></svg>`;
  const links = [];
  if (!onHub)    links.push(`<a href="${escHtml(root)}">🛠️ All tools</a>`);
  if (!onDonate) links.push(`<a href="${root}pages/donate.html" class="site-footer-donate">Donate me 1 ツ ${grin}</a>`);
  links.push(`<a href="${root}pages/privacy.html">Privacy &amp; Cookie Notice</a>`);
  const footer = document.createElement('footer');
  footer.className = 'site-footer';
  footer.innerHTML =
    `<div class="site-footer-inner">` +
      `<p>From Saigon with ❤️ ${flagSvg}</p>` +
      `<p class="site-footer-links">${links.join('')}</p>` +
    `</div>`;
  document.body.appendChild(footer);
}

/* ---------- Tool View Tracking ---------- */
function trackToolView() {
  const toolPath = window.location.pathname.match(/\/tools\/([^/]+)/)?.[1];
  if (!toolPath) return;
  const API  = otApiBase();
  const body = JSON.stringify({ tool: toolPath });
  try {
    navigator.sendBeacon(API + '/api/tools/view', new Blob([body], { type: 'application/json' }));
  } catch {
    fetch(API + '/api/tools/view', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  }
}

/* ---------- Support Pill + Feedback Modal ---------- */
function initSupportPill() {
  const actions = document.querySelector('.header-actions');
  if (!actions) return;

  const pill = document.createElement('button');
  pill.className = 'support-pill';
  // Emoji + label as separate spans so the label can be hidden on mobile (icon-only circle)
  pill.innerHTML = '<span class="btn-ico">&#128172;</span><span class="btn-label">Support</span>';
  pill.title = 'Send feedback or report a broken tool';

  // Insert before the theme toggle
  const toggle = actions.querySelector('.theme-toggle');
  actions.insertBefore(pill, toggle || null);

  pill.addEventListener('click', () => openFeedbackModal());
}

/* ---------- Math CAPTCHA (server-issued challenge) ----------
   The server issues { a, b, token } at GET /api/captcha; the token is single use and valid 10 minutes, so
   a form sends its answer as `ans` and the token as `ctoken`, then asks for a fresh challenge after every
   submit attempt. One instance per question label, so a page form and the feedback modal never share a token.
   Nothing is fetched until refresh() is called, which each form does when it is shown. */
const OT_CAPTCHA_MAX_AGE_MS = 9 * 60 * 1000;   // refresh before the server's 10-minute expiry can bite
function otCaptchaCreate(labelEl, inputEl) {
  const base = otApiBase();
  let token = '', issuedAt = 0, seq = 0;
  const cap = {
    get token() { return token; },
    async refresh() {
      const mine = ++seq;
      token = '';
      labelEl.textContent = 'Loading question…';
      if (inputEl) inputEl.value = '';
      try {
        const r = await fetch(base + '/api/captcha', { cache: 'no-store' });
        const d = await r.json();
        const a = Number(d.a), b = Number(d.b);
        if (!r.ok || !Number.isInteger(a) || !Number.isInteger(b) || !d.token) throw new Error('bad challenge');
        if (mine !== seq) return false;          // a newer refresh owns the label now
        token = String(d.token); issuedAt = Date.now();
        labelEl.textContent = 'What is ' + a + ' + ' + b + '?';
        return true;
      } catch {
        if (mine === seq) labelEl.textContent = 'Question unavailable — backend not reachable.';
        return false;
      }
    },
    stale() { return !token || Date.now() - issuedAt > OT_CAPTCHA_MAX_AGE_MS; },
    /* 'ok' = token usable; 'renewed' = it had expired, a new question is shown and the old answer was cleared;
       'unavailable' = no challenge could be fetched. */
    async ensureFresh() {
      if (!cap.stale()) return 'ok';
      await cap.refresh();
      return token ? 'renewed' : 'unavailable';
    },
  };
  return cap;
}
const OT_CAPTCHA_EXPIRED_MSG = 'The security question expired — please answer the new one.';
const OT_CAPTCHA_DOWN_MSG = 'Could not load the security question — the backend may be unavailable.';

/* A public share/paste/short-link page opens the feedback form with the report text prefilled. */
function otReportAbuse(kind, code) {
  openFeedbackModal('Report abuse: ' + kind + ' ' + code + ' - what is wrong with it: ');
}

/* The feedback form's bot check is the reviews' own (js/reviews-guard.js, surface 'feedback': proof of work
   or Turnstile as the operator chose). Loaded when the form opens and solved in the background; resolves
   to the guard, rejects when its script cannot load. */
function otFeedbackGuard(box) {
  const sib = name => _OT_SCRIPT_SRC.replace(/common\.js(?=[?#]|$)/, name);
  const load = window.OTReviewsGuard ? Promise.resolve() : new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = sib('reviews-guard.js'); s.onload = ok; s.onerror = no;
    document.head.appendChild(s);
  });
  const call = (method, path) => fetch(otApiBase() + path, { method, cache: 'no-store' })
    .then(async r => ({ ok: r.ok, status: r.status, data: (await r.json().catch(() => null)) || {} }), () => ({ ok: false, status: 0, data: {} }));
  return load.then(() => {
    const g = window.OTReviewsGuard.create({ surface: 'feedback', self: sib('reviews.js'), box, call });
    g.prepare();
    return g;
  });
}

function openFeedbackModal(prefill) {
  if (document.getElementById('ot-feedback-modal')) return;

  const backdrop = document.createElement('div');
  backdrop.className = 'ot-modal-backdrop';
  backdrop.id = 'ot-feedback-modal';
  backdrop.innerHTML = `
    <div class="ot-modal" role="dialog" aria-modal="true" aria-labelledby="ot-fb-title">
      <h3 id="ot-fb-title">&#128172; Send Feedback</h3>
      <p>Report a broken tool, suggest a feature, or leave any comment. No login needed &mdash; or reach me directly on the <a href="https://forum.grin.mw/u/hellogrin" target="_blank" rel="noopener" style="color:var(--primary)">Grin forum @hellogrin</a>.</p>
      <textarea id="ot-fb-msg" placeholder="Describe the issue or suggestion… (min 10 characters)" maxlength="2000"></textarea>
      <input id="ot-fb-hp" name="website" type="text" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px">
      <div id="ot-fb-box"></div>
      <div class="ot-modal-status" id="ot-fb-status"></div>
      <div class="ot-modal-actions">
        <button class="btn btn-secondary" id="ot-fb-cancel">Cancel</button>
        <button class="btn btn-primary" id="ot-fb-send">Send</button>
      </div>
    </div>`;

  document.body.appendChild(backdrop);

  const msg      = backdrop.querySelector('#ot-fb-msg');
  const hp       = backdrop.querySelector('#ot-fb-hp');
  const status   = backdrop.querySelector('#ot-fb-status');
  const sendBtn  = backdrop.querySelector('#ot-fb-send');

  const guardP = otFeedbackGuard(backdrop.querySelector('#ot-fb-box'));
  guardP.catch(() => {});

  if (typeof prefill === 'string') msg.value = prefill.slice(0, 200);
  msg.focus();

  function close() { backdrop.remove(); }

  backdrop.querySelector('#ot-fb-cancel').addEventListener('click', close);
  backdrop.addEventListener('click', e => { if (e.target === backdrop) close(); });
  document.addEventListener('keydown', function esc(e) {
    if (e.key === 'Escape') { close(); document.removeEventListener('keydown', esc); }
  });

  const FB_ERR = { bot_check: 'The security check failed — press Send again.', bot_check_unavailable: 'The security check is unavailable right now. Try again later.', rate_limited: 'Too many attempts — wait a minute and try again.' };
  sendBtn.addEventListener('click', async () => {
    const text = msg.value.trim();

    if (text.length < 10) {
      status.textContent = 'Message too short — please write at least 10 characters.';
      status.className = 'ot-modal-status fail'; return;
    }

    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending…';
    status.textContent = '';
    status.className = 'ot-modal-status';
    // Every answer spends the check, so a failed send asks for a fresh one.
    const retry = t => {
      status.textContent = t; status.className = 'ot-modal-status fail';
      sendBtn.disabled = false; sendBtn.textContent = 'Send';
      guardP.then(g => g.prepare(), () => {});
    };

    let g;
    try { g = await (await guardP).take(t => { status.textContent = t; }); }
    catch (e) { return retry(e && e.message === 'expired' ? 'The security check expired — press Send again.' : 'The security check could not run. Reload the page and try again.'); }

    const API = otApiBase();
    try {
      const r = await fetch(`${API}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, page: window.location.pathname, ...g.fields, [g.honeypot]: hp.value }),
      });
      if (r.ok) {
        status.textContent = '✓ Sent! Thank you for the feedback.';
        status.className = 'ot-modal-status ok';
        msg.value = '';
        setTimeout(close, 2000);
      } else {
        const err = await r.json().catch(() => ({}));
        retry(FB_ERR[err.error] || err.error || 'Failed to send. Try again.');
      }
    } catch {
      retry('Network error. Check your connection.');
    }
  });
}

/* ---------- Drop-zone upload feedback (global, all tools) ----------
   Every upload tool renders a `.drop-zone` containing a file <input>. Rather than
   duplicate confirmation UX in each tool, we bind once here: when a file is picked
   or dropped, tag the zone `.has-files` and inject a clear "✓ … loaded" hint so users
   never wonder whether the upload registered. Purely additive — the tool's own file
   handler still runs untouched. Opt out on a zone with `data-ot-noauto`. */
function otFmtSize(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1073741824) return (b / 1048576).toFixed(2) + ' MB';
  return (b / 1073741824).toFixed(2) + ' GB';     // the converters take files up to 1 GB
}
function otMarkZoneLoaded(zone, files) {
  if (!files || !files.length) return;
  zone.classList.add('has-files');
  let hint = zone.querySelector('.dz-hint');
  if (!hint) { hint = document.createElement('div'); hint.className = 'dz-hint'; zone.appendChild(hint); }
  // textContent (never innerHTML) — filenames are untrusted input.
  hint.textContent = files.length === 1
    ? '✓ ' + files[0].name + ' — ' + otFmtSize(files[0].size)
    : '✓ ' + files.length + ' files loaded';
}
function initDropZoneFeedback() {
  document.querySelectorAll('.drop-zone').forEach(zone => {
    if (zone.dataset.otFeedback || zone.hasAttribute('data-ot-noauto')) return;
    zone.dataset.otFeedback = '1';
    const input = zone.querySelector('input[type=file]');
    if (input) input.addEventListener('change', () => otMarkZoneLoaded(zone, input.files));
    zone.addEventListener('drop', e => {
      if (e.dataTransfer) otMarkZoneLoaded(zone, e.dataTransfer.files);
    });
  });
}

/* ---------- Auto-init on DOMContentLoaded ---------- */
document.addEventListener('DOMContentLoaded', () => {
  // Inject favicon once — path derived from common.js script URL so it works at any depth
  if (!document.querySelector('link[rel~="icon"]')) {
    const href = _OT_SCRIPT_SRC
      ? _OT_SCRIPT_SRC.replace(/\/js\/common\.js([?#].*)?$/, '/favicon.svg')
      : '/favicon.svg';
    const link = document.createElement('link');
    link.rel = 'icon'; link.type = 'image/svg+xml'; link.href = href;
    document.head.appendChild(link);
  }

  initThemeToggle();
  initTabs();
  initHeaderSearch();
  initToolSidebar();
  renderBreadcrumbs();
  autoRelatedTools();
  trackToolView();
  initSupportPill();
  initDropZoneFeedback();
  renderSiteFooter();

  // Ctrl+K / Cmd+K → focus the header search wherever it exists
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      const hs = document.getElementById('headerSearch');
      if (hs) { e.preventDefault(); hs.focus(); hs.select(); }
    }
  });
  // Auth nav rendered by auth.js when present (loaded after common.js on auth-enabled pages)

  // Floating donate heart button — shown on all pages except donate.html itself
  if (!window.location.pathname.endsWith('/donate.html')) {
    const root = _otRootPath();
    const btn  = document.createElement('a');
    btn.id    = 'ot-donate-heart';
    btn.href  = root + 'pages/donate.html';
    btn.title = 'Support Grin ❤️';
    btn.setAttribute('aria-label', 'Support Grin');
    btn.textContent = '❤️';
    btn.style.cssText = [
      'position:fixed',
      'bottom:1.5rem',
      'right:1.5rem',
      'z-index:900',
      'width:44px',
      'height:44px',
      'border-radius:50%',
      'background:var(--bg-card)',
      'border:1.5px solid var(--border)',
      'box-shadow:var(--shadow-md)',
      'display:flex',
      'align-items:center',
      'justify-content:center',
      'font-size:1.25rem',
      'text-decoration:none',
      'cursor:pointer',
      'transition:transform .15s, box-shadow .15s',
      'line-height:1',
    ].join(';');
    btn.addEventListener('mouseenter', () => {
      btn.style.transform  = 'scale(1.18)';
      btn.style.boxShadow  = '0 6px 20px rgba(0,0,0,.18)';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.transform  = '';
      btn.style.boxShadow  = '';
    });
    document.body.appendChild(btn);
  }
});

/* ---------- iPhone HEIC/HEIF support (shared) ----------------------------------
   Browsers (except Safari) can't natively decode Apple's HEIC/HEIF photos, so any
   tool that accepts an image should route user files through otNormalizeImage()
   first. Decoding is done fully in-browser via libheif (the `heic-to` library),
   which is lazy-injected the first time a HEIC file is actually seen — pages that
   never receive one pay nothing. The original HEIC File is not retained; only the
   converted PNG Blob is returned, so nothing is uploaded and no temp copy lingers. */
const OT_HEIC_SRC = 'https://cdn.jsdelivr.net/npm/heic-to@1.5.2/dist/iife/heic-to.js';
/* SRI of the pinned file: `openssl dgst -sha384 -binary <file> | openssl base64 -A`. Recompute on every version bump. */
const OT_HEIC_SRI = 'sha384-cVm8gaWQ5+URpoh6ACKXpm8TuyoHkfIDDBkxvDoUdIZ18w8nV5en0lVQvWMwO/6S';
let _otHeicLoader = null;

function otIsHeic(f) {
  return !!f && (f.type === 'image/heic' || f.type === 'image/heif'
    || /\.(heic|heif)$/i.test(f.name || ''));
}

function otLoadHeic() {
  if (window.HeicTo) return Promise.resolve();
  if (_otHeicLoader) return _otHeicLoader;
  _otHeicLoader = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = OT_HEIC_SRC;
    s.integrity = OT_HEIC_SRI;
    s.crossOrigin = 'anonymous';
    s.onload  = () => resolve();
    s.onerror = () => { _otHeicLoader = null; reject(new Error('Could not load the HEIC decoder (network error, or the file failed its integrity check)')); };
    document.head.appendChild(s);
  });
  return _otHeicLoader;
}

/* HEIC/HEIF File → lossless PNG File (in-browser). Rejects if decode fails.
   Returns a File (not a bare Blob) with a .png name + image/png type so callers
   that rely on file.name / extension detection keep working unchanged. */
async function otHeicToPng(f) {
  await otLoadHeic();
  const out  = await HeicTo({ blob: f, type: 'image/png' });
  const blob = Array.isArray(out) ? out[0] : out;   // heic-to may return an array for multi-image files
  const name = (f.name || 'image').replace(/\.[^.]+$/, '') + '.png';
  return new File([blob], name, { type: 'image/png' });
}

/* Pass any user-picked image File; returns a browser-decodable File/Blob.
   HEIC/HEIF is converted to PNG, everything else is returned untouched. */
async function otNormalizeImage(f) {
  return otIsHeic(f) ? await otHeicToPng(f) : f;
}
