'use strict';

// The worker's log: one file a day, `<dir>/worker-YYYYMMDD.log`, files older than `keepDays`
// deleted when the day changes. Every line goes through redact() first, so the worker key can
// never reach the file even if a caller passes it by mistake. Callers log job ids by their
// first 8 characters and never log video URLs (the log is about the worker, not about what
// visitors download).
//
//   makeLog({ dir, keepDays, secrets, echo, maxBytes }) → { info, warn, error, redact, file }
//     echo      also write each line to stdout (seen when the worker runs in a console)
//     maxBytes  per-day cap; past it one notice is written and the rest of the day is dropped

const fs = require('fs');
const path = require('path');

const KEY_PATTERN = /otw_[A-Za-z0-9_-]{20,}/g;
const FILE_RE = /^worker-(\d{8})\.log$/;

const day = d => d.toISOString().slice(0, 10).replace(/-/g, '');

function makeLog({ dir, keepDays = 14, secrets = [], echo = false, maxBytes = 20 * 1024 * 1024, now = () => new Date() } = {}) {
  const hidden = secrets.filter(s => typeof s === 'string' && s.length >= 8).sort((a, b) => b.length - a.length);
  let current = null, size = 0, capped = false, broken = false;

  function redact(text) {
    let out = String(text);
    for (const s of hidden) out = out.split(s).join('<key>');
    return out.replace(KEY_PATTERN, 'otw_<redacted>').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ');
  }

  function prune(today) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    const cutoff = day(new Date(now().getTime() - keepDays * 86_400_000));
    for (const n of names) {
      const m = FILE_RE.exec(n);
      if (m && m[1] < cutoff && m[1] !== today) {
        try { fs.unlinkSync(path.join(dir, n)); } catch { /* in use or gone */ }
      }
    }
  }

  function fileFor(t) {
    const d = day(t);
    if (d !== current) {
      current = d;
      capped = false;
      try { size = fs.statSync(path.join(dir, `worker-${d}.log`)).size; } catch { size = 0; }
      prune(d);
    }
    return path.join(dir, `worker-${d}.log`);
  }

  if (dir) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch { broken = true; }
  }

  function write(level, parts) {
    const t = now();
    const msg = redact(parts.map(p => (p instanceof Error ? p.message : typeof p === 'string' ? p : JSON.stringify(p))).join(' '));
    const line = `${t.toISOString()} ${level.padEnd(5)} ${msg}\n`;
    if (echo) process.stdout.write(line);
    if (!dir || broken) return;
    const f = fileFor(t);
    if (capped) return;
    if (size + line.length > maxBytes) {
      capped = true;
      try { fs.appendFileSync(f, `${t.toISOString()} WARN  log size cap reached for today; further lines dropped\n`); } catch { /* as below */ }
      return;
    }
    size += Buffer.byteLength(line);
    try { fs.appendFileSync(f, line); } catch { /* a full disk must not stop the worker */ }
  }

  return {
    info: (...p) => write('INFO', p),
    warn: (...p) => write('WARN', p),
    error: (...p) => write('ERROR', p),
    redact,
    file: () => (dir ? fileFor(now()) : null),
  };
}

module.exports = { makeLog, KEY_PATTERN };
