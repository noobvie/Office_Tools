'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../ytdlp-core');

const URL_OK = 'https://youtu.be/dQw4w9WgXcQ?t=42&list=PLx';
const HREF = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

test('validateSpec: the three spec shapes, normalised', () => {
  assert.deepEqual(core.validateSpec({ mode: 'video', height: 720 }), { spec: { mode: 'video', height: 720 } });
  assert.deepEqual(core.validateSpec({ mode: 'video', height: '1080', extra: 1 }), { spec: { mode: 'video', height: 1080 } });
  assert.deepEqual(core.validateSpec({ mode: 'video' }), { spec: { mode: 'video', height: 0 } });
  assert.deepEqual(core.validateSpec({ mode: 'video', height: 900 }), { spec: { mode: 'video', height: 900 } });
  assert.deepEqual(core.validateSpec({ mode: 'audio', format: 'mp3', bitrate: '320' }),
    { spec: { mode: 'audio', format: 'mp3', bitrate: 320 } });
  assert.deepEqual(core.validateSpec({ mode: 'audio', format: 'm4a', bitrate: 'junk' }),
    { spec: { mode: 'audio', format: 'm4a' } });
  assert.equal(core.specExt({ mode: 'video', height: 0 }), 'mp4');
  assert.equal(core.specExt({ mode: 'audio', format: 'mp3', bitrate: 128 }), 'mp3');
  assert.equal(core.specExt({ mode: 'audio', format: 'm4a' }), 'm4a');
});

test('validateSpec: anything else is refused with the field', () => {
  for (const [spec, field] of [
    [null, 'spec'], ['video', 'spec'], [[], 'spec'], [{}, 'mode'], [{ mode: 'mute' }, 'mode'],
    [{ mode: 'video', height: 100 }, 'height'], [{ mode: 'video', height: 5000 }, 'height'],
    [{ mode: 'video', height: '720p' }, 'height'], [{ mode: 'video', height: 1.5 }, 'height'],
    [{ mode: 'video', height: '720\0--exec' }, 'height'],
    [{ mode: 'audio', format: 'wav' }, 'format'], [{ mode: 'audio', format: 'mp3', bitrate: 129 }, 'bitrate'],
    [{ mode: 'audio', format: 'mp3' }, 'bitrate'], [{ mode: 'audio', format: 'mp3', bitrate: '128K' }, 'bitrate'],
  ]) assert.deepEqual(core.validateSpec(spec), { error: 'invalid_spec', field }, JSON.stringify(spec));
});

test('argv frame: --ignore-config first, runtime next, -- right before the URL', () => {
  const a = core.ytdlpArgs(['-j', '--no-playlist'], '-https://x', ['--js-runtimes', 'node:/n']);
  assert.deepEqual(a, ['--ignore-config', '--js-runtimes', 'node:/n', '-j', '--no-playlist', '--', '-https://x']);
  assert.deepEqual(core.ytdlpArgs(['-j'], 'https://x'), ['--ignore-config', '-j', '--', 'https://x']);
});

test('JS runtime: caller Node by default, operator value passed through, "none" drops the flag', () => {
  assert.deepEqual(core.jsRuntimeArgs(undefined, '/usr/bin/node'), ['--js-runtimes', 'node:/usr/bin/node']);
  assert.deepEqual(core.jsRuntimeArgs('  ', '/usr/bin/node'), ['--js-runtimes', 'node:/usr/bin/node']);
  assert.deepEqual(core.jsRuntimeArgs(' deno:/opt/deno ', '/usr/bin/node'), ['--js-runtimes', 'deno:/opt/deno']);
  assert.deepEqual(core.jsRuntimeArgs('None', '/usr/bin/node'), []);
});

test('info argv: canonical URL rebuilt, raw input never reaches yt-dlp', () => {
  const a = core.buildInfoArgs(URL_OK, { runtimeArgs: ['--js-runtimes', 'node:/n'] });
  assert.equal(a[0], '--ignore-config');
  assert.deepEqual(a.slice(-2), ['--', HREF]);
  assert.ok(a.includes('-j') && a.includes('--no-playlist'));
  assert.ok(!a.some(x => x.includes('list=') || x.includes('t=42')));
  assert.throws(() => core.buildInfoArgs('https://evilyoutube.com/watch?v=dQw4w9WgXcQ'), e => e.code === 'unsupported_host');
  assert.throws(() => core.buildInfoArgs('https://www.youtube.com/playlist?list=PL1'), e => e.code === 'unsupported_url');
  assert.throws(() => core.buildInfoArgs(undefined), e => e.code === 'invalid_url');
});

test('download argv per spec: video height cap, mp3 bitrate, m4a, fixed -o, size limit', () => {
  const opts = { url: URL_OK, ffmpeg: '/usr/bin/ffmpeg' };
  const v = core.buildDownloadArgs({ mode: 'video', height: 720 }, '/tmp/ytdl-x.mp4', { maxFilesize: '2G' }, opts);
  assert.deepEqual(v.slice(-2), ['--', HREF]);
  assert.equal(v[v.indexOf('-f') + 1], 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best');
  assert.equal(v[v.indexOf('--merge-output-format') + 1], 'mp4');
  assert.equal(v[v.indexOf('--ffmpeg-location') + 1], '/usr/bin/ffmpeg');
  assert.equal(v[v.indexOf('-o') + 1], '/tmp/ytdl-x.mp4');
  assert.equal(v[v.indexOf('--max-filesize') + 1], '2G');
  assert.ok(v.includes('--newline'));

  const unc = core.buildDownloadArgs({ mode: 'video', height: 0 }, '/o.mp4', {}, opts);
  assert.equal(unc[unc.indexOf('-f') + 1], 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best/best');
  assert.equal(unc[unc.indexOf('--max-filesize') + 1], '4G', 'default size limit');

  const mp3 = core.buildDownloadArgs({ mode: 'audio', format: 'mp3', bitrate: 256 }, '/o.mp3', { maxFilesize: 0 }, opts);
  assert.ok(mp3.includes('-x'));
  assert.equal(mp3[mp3.indexOf('--audio-format') + 1], 'mp3');
  assert.equal(mp3[mp3.indexOf('--audio-quality') + 1], '256K');
  assert.ok(!mp3.includes('--max-filesize'), '0 = no limit');

  const m4a = core.buildDownloadArgs({ mode: 'audio', format: 'm4a' }, '/o.m4a', { maxFilesize: 1048576 }, opts);
  assert.equal(m4a[m4a.indexOf('-f') + 1], 'bestaudio[ext=m4a]/bestaudio/best');
  assert.equal(m4a[m4a.indexOf('--max-filesize') + 1], '1048576');
  assert.ok(!m4a.includes('--ffmpeg-location'));

  assert.throws(() => core.buildDownloadArgs({ mode: 'video', height: 1 }, '/o.mp4', {}, opts), e => e.code === 'invalid_spec');
  assert.throws(() => core.buildDownloadArgs({ mode: 'video', height: 720 }, '/o.mp4', {}, { url: 'https://example.com/' }),
    e => e.code === 'unsupported_host');
  assert.throws(() => core.buildDownloadArgs({ mode: 'video', height: 720 }, '', {}, opts));
});

test('player client override: plain list only', () => {
  const a = core.buildInfoArgs(URL_OK, { playerClient: 'web,tv' });
  assert.equal(a[a.indexOf('--extractor-args') + 1], 'youtube:player_client=web,tv');
  assert.ok(!core.buildInfoArgs(URL_OK, { playerClient: 'web --exec x' }).includes('--extractor-args'));
});

test('a proxy reaches yt-dlp only through --config-locations, never in argv', () => {
  const proxy = 'http://user:s3cr3tpass@proxy.example:8080';
  const info = core.buildInfoArgs(URL_OK, { configFile: '/tmp/ytdl-a.proxy.conf' });
  const dl = core.buildDownloadArgs({ mode: 'video', height: 720 }, '/o.mp4', {}, { url: URL_OK, configFile: '/tmp/ytdl-a.proxy.conf' });
  for (const a of [info, dl]) {
    assert.equal(a[a.indexOf('--config-locations') + 1], '/tmp/ytdl-a.proxy.conf');
    assert.ok(a.indexOf('--config-locations') > a.indexOf('--ignore-config'));
    assert.ok(!a.includes('--proxy'));
    assert.ok(!a.some(x => x.includes(proxy) || x.includes('s3cr3tpass')));
  }
  assert.ok(!core.buildInfoArgs(URL_OK).includes('--config-locations'));
});

test('proxy URL check: schemes, no path/query/whitespace/quotes, length', () => {
  for (const ok of ['http://p.example:3128', 'https://u:p@p.example', 'socks5://10.0.0.1:1080',
    'socks5h://u:p%40ss@p.example:1080', 'http://p.example:3128/']) {
    assert.deepEqual(core.checkProxyUrl(ok), { url: ok }, ok);
  }
  for (const bad of [undefined, 42, '', 'ftp://p.example', 'file:///etc/passwd', 'http://p.example/path',
    'http://p.example?x=1', 'http://p.example#f', 'http://p.example:1 --exec rm', 'http://p.example\n--exec x',
    "http://u:p'q@p.example", 'http://u:p"q@p.example', 'http://u:p\\q@p.example', 'http://p.exa`mple',
    'socks4://p.example', 'http://' + 'a'.repeat(510), 'not a url', 'http://pé.example']) {
    assert.deepEqual(core.checkProxyUrl(bad), { error: 'invalid_proxy' }, String(bad));
  }
});

test('secrets are scrubbed: URL, credentials raw and decoded, longest first', () => {
  const proxy = 'http://alice:p%40ssw0rd@proxy.example:8080';
  const parts = core.proxySecretParts(proxy);
  assert.ok(parts.includes(proxy) && parts.includes('p%40ssw0rd') && parts.includes('p@ssw0rd') && parts.includes('alice'));
  const line = `ERROR: Unable to connect to proxy ${proxy}: auth p@ssw0rd rejected for alice`;
  const out = core.scrubSecrets(line, parts);
  assert.ok(!/p@ssw0rd|p%40ssw0rd|alice|proxy\.example:8080@/.test(out), out);
  assert.match(out, /<secret>/);
  assert.equal(core.scrubSecrets('nothing here', []), 'nothing here');
  assert.equal(core.scrubSecrets('abc', undefined), 'abc');
  assert.deepEqual(core.proxySecretParts('http://a:b@h'), ['http://a:b@h', 'a:b'], 'short credentials are not listed alone');
});

test('absolute paths are scrubbed, URLs and messages kept', () => {
  assert.equal(core.scrubPaths("ERROR: unable to open for writing: [Errno 13] Permission denied: '/tmp/ytdl-0123.mp4.part'"),
    "ERROR: unable to open for writing: [Errno 13] Permission denied: '<path>'");
  assert.equal(core.scrubPaths('config file /opt/office-tools/yt-server/x.conf is invalid'), 'config file <path> is invalid');
  assert.equal(core.scrubPaths('bad file:/opt/x/y.txt'), 'bad file:<path>');
  assert.equal(core.scrubPaths('spawn C:\\tools\\yt-dlp.exe ENOENT'), 'spawn <path> ENOENT');
  const withUrl = 'ERROR: see https://github.com/yt-dlp/yt-dlp/wiki/FAQ for help';
  assert.equal(core.scrubPaths(withUrl), withUrl);
  assert.equal(core.scrubPaths('Video unavailable. 1/2 done'), 'Video unavailable. 1/2 done');
});

test('live, upcoming and over-long videos are refused before download', () => {
  assert.match(core.infoRefusal({ is_live: true }, 14400), /Live streams/);
  assert.match(core.infoRefusal({ live_status: 'is_live' }, 14400), /Live streams/);
  assert.match(core.infoRefusal({ live_status: 'is_upcoming' }, 14400), /not started/);
  assert.match(core.infoRefusal({ duration: 14401 }, 14400), /4 hours/);
  assert.equal(core.infoRefusal({ duration: 14400, live_status: 'not_live' }, 14400), null);
  assert.equal(core.infoRefusal({ duration: 99999, live_status: 'was_live' }, 0), null);
  assert.equal(core.infoRefusal({ title: 'no duration' }, 14400), null);
  assert.equal(core.infoRefusal(null, 14400), null);
});

test('file size limits: operator strings and job values', () => {
  assert.equal(core.parseFilesizeLimit(undefined), '4G');
  assert.equal(core.parseFilesizeLimit(''), '4G');
  assert.equal(core.parseFilesizeLimit('500M'), '500M');
  assert.equal(core.parseFilesizeLimit('1.5g'), '1.5g');
  assert.equal(core.parseFilesizeLimit('0'), '');
  assert.equal(core.parseFilesizeLimit('none'), '');
  assert.equal(core.parseFilesizeLimit('4 GB; rm'), '4G');
  assert.equal(core.normalizeFilesize(4294967296), '4294967296');
  assert.equal(core.normalizeFilesize(0), '');
  assert.equal(core.normalizeFilesize('2G'), '2G');
  assert.equal(core.normalizeFilesize(-1), '4G');
  assert.equal(core.normalizeFilesize(1.5), '4G');
  assert.equal(core.normalizeFilesize(null, '1G'), '1G');
});

test('yt-dlp errors map to job codes', () => {
  const cases = [
    ["ERROR: [youtube] abc: Sign in to confirm you're not a bot.", 'youtube_blocked'],
    ['ERROR: unable to download video data: HTTP Error 403: Forbidden', 'youtube_blocked'],
    ['ERROR: HTTP Error 429: Too Many Requests', 'youtube_blocked'],
    ['ERROR: [youtube] abc: Video unavailable', 'video_unavailable'],
    ['ERROR: [youtube] abc: Private video. Sign in if you\'ve been granted access', 'video_unavailable'],
    ['ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate', 'video_unavailable'],
    ['ERROR: [youtube] abc: This video is available to this channel\'s members only', 'video_unavailable'],
    ['File is larger than max-filesize (5 bytes > 1 bytes). Aborting.', 'too_large'],
    ['spawn yt-dlp ENOENT', 'tool_missing'],
    ['ERROR: Postprocessing: ffprobe and ffmpeg not found. Please install', 'tool_missing'],
    ['ERROR: Unable to download webpage: The read operation timed out', 'timeout'],
    ['ERROR: something new and strange', 'ytdlp_error'],
    ['', 'ytdlp_error'],
    [undefined, 'ytdlp_error'],
  ];
  for (const [line, code] of cases) assert.equal(core.classifyYtdlpError(line), code, String(line));
});

test('progress lines', () => {
  assert.deepEqual(core.parseProgress('[download]  42.3% of   10.00MiB at  1.00MiB/s ETA 00:05'), { phase: 'download', progress: 42 });
  assert.deepEqual(core.parseProgress('[download] 100% of 10.00MiB in 00:00:03'), { phase: 'download', progress: 100 });
  assert.deepEqual(core.parseProgress('[download]   0.0% of ~ 1.00GiB'), { phase: 'download', progress: 0 });
  assert.deepEqual(core.parseProgress('[Merger] Merging formats into "x.mp4"'), { phase: 'convert' });
  assert.deepEqual(core.parseProgress('[ExtractAudio] Destination: x.mp3'), { phase: 'convert' });
  assert.deepEqual(core.parseProgress('[FixupM4a] Correcting container'), { phase: 'convert' });
  assert.equal(core.parseProgress('[download] Destination: x.mp4'), null);
  assert.equal(core.parseProgress('[youtube] abc: Downloading webpage'), null);
  assert.equal(core.parseProgress(undefined), null);
});
