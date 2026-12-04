'use strict';

// yt-server's fake yt-dlp plus two video ids that produce a multi-chunk file (~5 MiB, see
// fake-media.js), for the upload and end-to-end tests:
//   e2efiveMiB1, e2eresume01   -j: a 3-minute video; download: progress lines, then the file
// Every other id is handled by yt-server/test/fixtures/fake-ytdlp.js (loaded here, so it reads
// the same argv and FAKE_YTDLP_LOG).

const fs = require('fs');
const path = require('path');
const { mediaFor } = require('./fake-media');

const BIG = new Set(['e2efiveMiB1', 'e2eresume01']);
const argv = process.argv.slice(2);
const dd = argv.indexOf('--');
let id = '';
try { id = new URL(argv[dd + 1]).searchParams.get('v') || ''; } catch { /* no url */ }

if (!BIG.has(id) || argv.includes('--version')) {
  require(path.join(__dirname, '..', '..', 'yt-server', 'test', 'fixtures', 'fake-ytdlp.js'));
} else {
  if (process.env.FAKE_YTDLP_LOG) fs.appendFileSync(process.env.FAKE_YTDLP_LOG, JSON.stringify({ argv, pid: process.pid }) + '\n');
  if (argv.includes('-j')) {
    process.stdout.write(JSON.stringify({ id, title: `Big ${id}`, duration: 180, live_status: 'not_live' }) + '\n');
    process.exit(0);
  }
  const out = argv[argv.indexOf('-o') + 1];
  process.stdout.write('[download]  50.0% of 5.00MiB\n');
  process.stdout.write('[download] 100.0% of 5.00MiB\n');
  fs.writeFileSync(out, mediaFor(id));
  process.exit(0);
}
