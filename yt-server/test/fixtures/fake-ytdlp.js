'use strict';

// A stand-in for yt-dlp, run as `node fake-ytdlp.js <yt-dlp argv>`. What it does is chosen
// by the video id in the URL after `--`, so one fake serves every test case:
//   okokokokok1  -j: a 3-minute video; download: progress lines, then a small mp4/mp3/m4a
//   liveliveli1  -j: a live stream (refused before any download)
//   longlonglo1  -j: a 99999 s video (over the duration limit)
//   botbotbotb1  -j: YouTube's bot check on stderr, exit 1
//   unavailabl1  download: "Video unavailable" on stderr, exit 1
//   slowslowsl1  download: hangs until killed
//   bigbigbigb1  download: the max-filesize notice, exit 0 without a file
// With FAKE_YTDLP_LOG set, every call appends one JSON line: {argv, config, configMode}.

const fs = require('fs');

const argv = process.argv.slice(2);

function configInfo() {
  const i = argv.indexOf('--config-locations');
  if (i === -1) return { config: null, configMode: null };
  const p = argv[i + 1];
  try {
    return { config: fs.readFileSync(p, 'utf8'), configMode: fs.statSync(p).mode & 0o777 };
  } catch { return { config: '<unreadable>', configMode: null }; }
}

if (process.env.FAKE_YTDLP_LOG) {
  fs.appendFileSync(process.env.FAKE_YTDLP_LOG, JSON.stringify({ argv, pid: process.pid, ...configInfo() }) + '\n');
}

if (argv.includes('--version')) {
  process.stdout.write('2099.01.01-fake\n');
  process.exit(0);
}

const dd = argv.indexOf('--');
const url = dd === -1 ? '' : argv[dd + 1];
let id = '';
try { id = new URL(url).searchParams.get('v') || ''; } catch { /* no url */ }

if (argv.includes('-j')) {
  if (id === 'botbotbotb1') {
    process.stderr.write("ERROR: [youtube] botbotbotb1: Sign in to confirm you're not a bot.\n");
    process.exit(1);
  }
  const info = { id, title: `Fake video ${id}\u0007`, duration: 180, live_status: 'not_live' };
  if (id === 'liveliveli1') Object.assign(info, { is_live: true, live_status: 'is_live' });
  if (id === 'longlonglo1') info.duration = 99999;
  process.stdout.write(JSON.stringify(info) + '\n');
  process.exit(0);
}

const out = argv[argv.indexOf('-o') + 1];
if (id === 'unavailabl1') {
  process.stderr.write('ERROR: [youtube] unavailabl1: Video unavailable\n');
  process.exit(1);
}
if (id === 'slowslowsl1') {
  process.stdout.write('[download]   1.0% of 10.00MiB\n');
  setInterval(() => {}, 1000);
} else if (id === 'bigbigbigb1') {
  process.stdout.write('[info] File is larger than max-filesize (999999 bytes > 1000 bytes). Aborting.\n');
  process.exit(0);
} else {
  let n = 0;
  const step = () => {
    n += 1;
    process.stdout.write(`[download]  ${(n * 33.3).toFixed(1)}% of 1.00KiB\n`);
    if (n < 3) return setTimeout(step, 10);
    if (out.endsWith('.mp4')) process.stdout.write('[Merger] Merging formats into "x.mp4"\n');
    else if (out.endsWith('.mp3')) process.stdout.write('[ExtractAudio] Destination: x.mp3\n');
    const body = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(1000, 7)]);
    fs.writeFileSync(out, body);
    process.exit(0);
  };
  step();
}
