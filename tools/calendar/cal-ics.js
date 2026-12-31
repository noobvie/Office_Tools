/* ---------- Calendar files (.ics) with all-day events -------------------------------------------
   Global OTCalIcs, module.exports in node. No DOM.

     OTCalIcs.build([{ uid: 'mid-autumn-2027', date: new Date(2027, 8, 15), title: '…', text: '…' }])

   The same `uid` must be used for the same event every time: a calendar app then replaces the event
   on a second import where it would otherwise add a copy. Format: RFC 5545. */
(function (root) {
  'use strict';

  const DOMAIN = 'tools.grin.money', CRLF = '\r\n', LINE_OCTETS = 75;

  const pad = (n, width) => String(n).padStart(width, '0');
  const day = d => pad(d.getFullYear(), 4) + pad(d.getMonth() + 1, 2) + pad(d.getDate(), 2);
  const stamp = d => d.toISOString().replace(/[-:]|\.\d+/g, '');
  // line breaks and other control characters would end the line and let a title add lines of its own
  const escape = text => String(text).replace(/\\/g, '\\\\').replace(/[;,]/g, '\\$&')
    .replace(/\r\n|\r|\n/g, '\\n').replace(/[\u0000-\u001f\u007f]/g, ' ');

  /** Lines of at most 75 octets; a continuation starts with a space. Never cuts through a character. */
  function fold(line) {
    const bytes = new TextEncoder();
    let out = '', used = 0;
    for (const char of line) {
      const size = bytes.encode(char).length;
      if (used + size > LINE_OCTETS) { out += CRLF + ' '; used = 1; }
      out += char;
      used += size;
    }
    return out;
  }

  function build(events, now = new Date()) {
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Office Tools//World Calendar//EN', 'CALSCALE:GREGORIAN'];
    for (const e of events) {
      const end = new Date(e.date.getFullYear(), e.date.getMonth(), e.date.getDate() + 1);      // the day after the last day
      lines.push('BEGIN:VEVENT', `UID:${e.uid}@${DOMAIN}`, 'DTSTAMP:' + stamp(now),
        'DTSTART;VALUE=DATE:' + day(e.date), 'DTEND;VALUE=DATE:' + day(end),
        'SUMMARY:' + escape(e.title), 'DESCRIPTION:' + escape(e.text), 'TRANSP:TRANSPARENT', 'END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return lines.map(fold).join(CRLF) + CRLF;
  }

  /** A short code for a text, so that two people with the same lunar birthday get two events. */
  function code(text) {
    let n = 0x811c9dc5;
    for (const char of text) n = Math.imul(n ^ char.codePointAt(0), 0x01000193) >>> 0;
    return n.toString(36);
  }

  const api = { build, code };
  root.OTCalIcs = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
