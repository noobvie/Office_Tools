'use strict';

// scripts/library-fetch.js: list parsing, URL checks, slugs, licence mapping and refusal,
// sidecars built from a fixture info JSON, and the CLI flow end to end with a fake spawner.
// The real yt-dlp and the network are never touched: the fake runner writes the files yt-dlp
// would leave. Every fixture lives under os.tmpdir() and is removed afterwards.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const lf = require('../../scripts/library-fetch');
const { parseVideoUrl, parseListLine, parseList, slugName, youtubeLicence, checkLicence, buildSidecar, ytDlpArgs, installHelp, scpHelp, main } = lf;
const { isValidName, validateSidecar } = require('../lib/library-manifest');

const ID = 'dQw4w9WgXcQ';
const HREF = `https://www.youtube.com/watch?v=${ID}`;
const CC = 'Creative Commons Attribution license (reuse allowed)';
const INFO = Object.freeze({ id: ID, title: 'CPR basics — Ünïcode & "quotes"', uploader: 'Red Cross Demo', duration: 754.4, language: 'en-US', license: CC, webpage_url: 'https://evil.example/x' });
const entryOf = (over = {}) => ({ topic: 'first-aid', videoId: ID, href: HREF, licence: 'CC-BY-3.0', title: '', licence_note: '', ...over });

let scratch;
before(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-library-fetch-test-')); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const freshDir = () => { const d = path.join(scratch, `d${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };

describe('parseVideoUrl', () => {
  const ok = [
    [HREF, ID],
    [`https://youtu.be/${ID}?t=42`, ID],
    [`https://music.youtube.com/watch?v=${ID}&list=OLAK5uy_abc`, ID],
    [`https://m.youtube.com/shorts/${ID}`, ID],
    [`https://www.youtube.com/embed/${ID}`, ID],
    [`http://youtube.com./live/${ID}`, ID],
    [`  ${HREF}  `, ID],
  ];
  for (const [u, id] of ok) {
    test(`accepts ${u.trim()}`, () => {
      const r = parseVideoUrl(u);
      assert.equal(r.ok, true);
      assert.equal(r.videoId, id);
      assert.equal(r.href, `https://www.youtube.com/watch?v=${id}`);
    });
  }
  const bad = [
    [`${HREF}';rm -rf ~;'`, 'invalid_url'],
    [`https://www.youtube.com/watch?v=dQw4w9WgXc\`Q`, 'invalid_url'],
    [`https://evilyoutube.com/watch?v=${ID}`, 'unsupported_host'],
    [`https://youtube.com.evil.example/watch?v=${ID}`, 'unsupported_host'],
    [`https://youtube.com\\@evil.example/watch?v=${ID}`, 'invalid_url'],
    [`https://user:pw@www.youtube.com/watch?v=${ID}`, 'unsupported_host'],
    [`https://www.youtube.com:8443/watch?v=${ID}`, 'unsupported_host'],
    ['javascript:alert(1)', 'invalid_url'],
    ['file:///etc/passwd', 'invalid_url'],
    [`${HREF}\n`, null],
    [`https://www.youtube.com/watch?v=${ID}\u2028x`, 'invalid_url'],
    [`https://www.youtube.com/watch?v=${ID}\0`, 'invalid_url'],
    ['https://www.youtube.com/@channel', 'unsupported_url'],
    ['https://www.youtube.com/results?search_query=x', 'unsupported_url'],
    ['https://www.youtube.com/playlist?list=PLabc123', 'unsupported_url'],
    [`https://www.youtube.com/watch?v=${'a'.repeat(2040)}`, 'invalid_url'],
    ['', 'invalid_url'],
  ];
  for (const [u, code] of bad) {
    test(`refuses ${JSON.stringify(u).slice(0, 70)}`, () => {
      const r = parseVideoUrl(u);
      if (code === null) { assert.equal(r.ok, true, 'a trailing newline is trimmed like other whitespace'); return; }
      assert.equal(r.ok, false);
      assert.equal(r.error, code);
    });
  }
  test('non-string input', () => assert.equal(parseVideoUrl(undefined).ok, false));
});

describe('list parsing', () => {
  test('blank lines and # comments are skipped', () => {
    assert.equal(parseListLine(''), null);
    assert.equal(parseListLine('   '), null);
    assert.equal(parseListLine('# first-aid | x | y'), null);
    assert.equal(parseListLine('\uFEFF# BOM-prefixed comment'), null);
  });
  test('three fields', () => {
    const r = parseListLine(`first-aid | ${HREF} | CC-BY-3.0`);
    assert.deepEqual(r, { ok: true, entry: entryOf() });
  });
  test('title and licence_note overrides', () => {
    const r = parseListLine(`first-aid|https://youtu.be/${ID}|permission| My title |Granted by the author by email 2026-11-01`);
    assert.equal(r.ok, true);
    assert.equal(r.entry.title, 'My title');
    assert.equal(r.entry.licence_note, 'Granted by the author by email 2026-11-01');
    assert.equal(r.entry.href, HREF, 'the URL is rebuilt from the id');
  });
  const bad = [
    ['first-aid | x', /expected/],
    [`a|${HREF}|CC0-1.0|t|n|extra`, /expected/],
    [`First-Aid | ${HREF} | CC0-1.0`, /bad topic/],
    [`../x | ${HREF} | CC0-1.0`, /bad topic/],
    [`first-aid | ${HREF} | CC-BY-2.0`, /unknown licence/],
    [`first-aid | ${HREF} | cc-by-4.0`, /unknown licence/],
    [`first-aid | ${HREF} | permission`, /licence_note/],
    [`first-aid | ${HREF} | permission | title`, /licence_note/],
    ['first-aid | https://evil.example/watch?v=dQw4w9WgXcQ | CC0-1.0', /unsupported_host/],
    ['first-aid | https://www.youtube.com/playlist?list=PLabc | CC0-1.0', /unsupported_url/],
  ];
  for (const [line, re] of bad) {
    test(`refuses ${line.slice(0, 60)}`, () => {
      const r = parseListLine(line);
      assert.equal(r.ok, false);
      assert.match(r.error, re);
    });
  }
  test('NC / ND licences are allowed', () => {
    for (const l of ['CC-BY-NC-4.0', 'CC-BY-NC-SA-4.0', 'CC-BY-ND-4.0', 'CC-BY-NC-ND-4.0']) {
      assert.equal(parseListLine(`t | ${HREF} | ${l}`).ok, true, l);
    }
  });
  test('parseList reports line numbers, CRLF and duplicates', () => {
    const text = ['# library', `first-aid | ${HREF} | CC-BY-3.0`, '', 'bad line', `cooking | https://youtu.be/${ID} | own-work`, `cooking | https://youtu.be/aaaaaaaaaaa | own-work`].join('\r\n');
    const r = parseList(text);
    assert.equal(r.entries.length, 2);
    assert.deepEqual(r.entries.map(e => e.line), [2, 6]);
    assert.deepEqual(r.errors.map(e => e.line), [4, 5]);
    assert.match(r.errors[1].error, /already listed on line 2/);
  });
});

describe('slugName', () => {
  test('ascii slug, lower-cased id, valid library name', () => {
    const name = slugName(INFO.title, ID, 'mp4');
    assert.equal(name, 'cpr-basics-unicode-quotes-dqw4w9wgxcq.mp4');
    assert.ok(isValidName(name));
  });
  test('title capped at 80 characters, no trailing dash', () => {
    const name = slugName(`${'a'.repeat(79)} bcd`, ID, 'mp3');
    assert.equal(name, `${'a'.repeat(79)}-dqw4w9wgxcq.mp3`);
    assert.ok(isValidName(name));
  });
  test('empty or non-latin title falls back to "video"', () => {
    assert.equal(slugName('', ID, 'mp4'), 'video-dqw4w9wgxcq.mp4');
    assert.equal(slugName('日本語のタイトル', ID, 'mp4'), 'video-dqw4w9wgxcq.mp4');
  });
  test('id starting with - or _ still yields a valid name', () => {
    for (const id of ['-abcdefghij', '_abcdefghij']) assert.ok(isValidName(slugName('', id, 'mp4')));
  });
  test('path-like titles cannot escape the topic folder', () => {
    const name = slugName('../../etc/passwd', ID, 'mp4');
    assert.equal(name, 'etc-passwd-dqw4w9wgxcq.mp4');
    assert.ok(!name.includes('/') && !name.includes('..'));
  });
});

describe('licences', () => {
  test('YouTube Creative Commons maps to CC-BY-3.0', () => {
    assert.equal(youtubeLicence({ license: CC }), 'CC-BY-3.0');
    assert.equal(youtubeLicence({ license: 'creative commons' }), 'CC-BY-3.0');
    assert.equal(youtubeLicence({}), null);
    assert.equal(youtubeLicence({ license: 'Standard YouTube License' }), null);
    assert.equal(youtubeLicence(null), null);
  });
  test('a standard-licence video is refused unless permission / own-work', () => {
    for (const l of ['CC-BY-3.0', 'CC-BY-4.0', 'CC0-1.0', 'public-domain']) {
      const r = checkLicence({}, l);
      assert.equal(r.ok, false, l);
      assert.match(r.error, /not Creative Commons/);
    }
    assert.equal(checkLicence({}, 'permission').ok, true);
    assert.equal(checkLicence({ license: 'Standard YouTube License' }, 'own-work').ok, true);
  });
  test('a CC video with a different claimed licence passes with a warning', () => {
    assert.deepEqual(checkLicence({ license: CC }, 'CC-BY-3.0'), { ok: true });
    const r = checkLicence({ license: CC }, 'CC-BY-4.0');
    assert.equal(r.ok, true);
    assert.match(r.warning, /CC-BY-3.0/);
  });
});

describe('buildSidecar', () => {
  test('fixture info JSON → validated sidecar', () => {
    const r = buildSidecar(INFO, entryOf(), '2026-12-01');
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.value, {
      title: INFO.title, source_url: HREF, source_name: 'YouTube', author: 'Red Cross Demo',
      licence: 'CC-BY-3.0', licence_note: '', description: '', lang: 'en', duration_s: 754, added: '2026-12-01',
    });
    assert.equal(validateSidecar(r.value).ok, true, 'the written sidecar re-validates on the server');
  });
  test('source_url comes from the checked id, never webpage_url', () => {
    assert.equal(buildSidecar(INFO, entryOf(), '2026-12-01').value.source_url, HREF);
  });
  test('title override, channel fallback, odd duration/language dropped', () => {
    const r = buildSidecar({ id: ID, title: 'x', channel: 'Chan', duration: 99999, language: 'english' }, entryOf({ title: 'Mine' }), '2026-12-01');
    assert.equal(r.ok, true);
    assert.equal(r.value.title, 'Mine');
    assert.equal(r.value.author, 'Chan');
    assert.equal(r.value.duration_s, null);
    assert.equal(r.value.lang, '');
  });
  test('long title truncated to the sidecar limit; controls stripped', () => {
    const r = buildSidecar({ id: ID, title: `a\u202Eb${'c'.repeat(300)}` }, entryOf(), '2026-12-01');
    assert.equal(r.ok, true);
    assert.ok(r.value.title.length <= 200);
    assert.ok(!r.value.title.includes('\u202E'));
  });
  test('refusals', () => {
    assert.equal(buildSidecar(null, entryOf(), '2026-12-01').ok, false);
    assert.match(buildSidecar({ ...INFO, id: 'aaaaaaaaaaa' }, entryOf(), '2026-12-01').errors[0], /expected/);
    assert.equal(buildSidecar({ id: ID }, entryOf(), '2026-12-01').ok, false, 'no title anywhere');
    assert.equal(buildSidecar(INFO, entryOf({ licence: 'permission' }), '2026-12-01').ok, false, 'permission without a note');
  });
});

describe('helpers', () => {
  test('yt-dlp args: an array, single video, info JSON, URL last', () => {
    const a = ytDlpArgs(HREF, '/tmp/x', false);
    assert.deepEqual(a.slice(0, 3), ['--no-playlist', '-t', 'mp4']);
    assert.ok(a.includes('--write-info-json'));
    assert.equal(a[a.indexOf('-o') + 1], path.join('/tmp/x', '%(id)s.%(ext)s'));
    assert.equal(a.at(-1), HREF);
    assert.equal(ytDlpArgs(HREF, '/tmp/x', true)[2], 'mp3');
  });
  test('install help is package managers only', () => {
    for (const p of ['win32', 'darwin', 'linux']) {
      const lines = installHelp(p).join('\n');
      assert.ok(lines.length > 0);
      assert.doesNotMatch(lines, /curl|iex|irm|\| *sh/);
    }
    assert.match(installHelp('win32').join('\n'), /winget install --id yt-dlp\.yt-dlp -e/);
    assert.match(installHelp('darwin')[0], /brew install yt-dlp ffmpeg/);
    assert.match(installHelp('linux').join('\n'), /pipx install "yt-dlp\[default,deno\]"/);
  });
  test('scp help names each topic folder, quotes paths with spaces', () => {
    const l = scpHelp(path.join('C:', 'My Videos', 'out'), new Set(['b', 'a']));
    assert.match(l[0], /^scp -r ".*a" ".*b" root@<your-vps>:\/opt\/office-tools\/library\/incoming\/$/);
  });
});

describe('CLI (fake spawner, no yt-dlp, no network)', () => {
  /** A runner that does what yt-dlp would: write <id>.<ext> and <id>.info.json into the -o dir. */
  function fakeYtDlp(infoFor, calls) {
    return async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const dir = path.dirname(args[args.indexOf('-o') + 1]);
      const id = /v=([A-Za-z0-9_-]{11})$/.exec(args.at(-1))[1];
      const ext = args[args.indexOf('-t') + 1];
      const info = infoFor(id);
      if (info === 'fail') return { code: 1 };
      fs.writeFileSync(path.join(dir, `${id}.${ext}`), 'media-bytes');
      fs.writeFileSync(path.join(dir, `${id}.info.json`), JSON.stringify(info));
      return { code: 0 };
    };
  }
  const okProbe = async () => ({ code: 0 });
  async function runCli(argv, deps) {
    const out = [], err = [];
    const code = await main(argv, s => out.push(s), s => err.push(s), deps);
    return { code, out: out.join('\n'), err: err.join('\n') };
  }
  const tmpLeft = tmp => fs.readdirSync(tmp).filter(f => f.startsWith('ot-library-fetch-'));

  test('happy path: files + sidecars written, info JSON and temp dirs gone, scp printed', async () => {
    const d = freshDir(), tmp = freshDir(), outDir = path.join(d, 'out');
    const list = path.join(d, 'list.txt');
    fs.writeFileSync(list, `# test\nfirst-aid | ${HREF} | CC-BY-3.0\ncooking | https://youtu.be/bbbbbbbbbbb | own-work | Soup\n`);
    const calls = [];
    const r = await runCli([list, '--out', outDir], {
      run: fakeYtDlp(id => (id === ID ? INFO : { id, title: 'x', uploader: 'Me' }), calls),
      probe: okProbe, tmpdir: tmp, now: new Date('2026-12-01T10:00:00Z'),
    });
    assert.equal(r.code, 0, r.err);
    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.cmd, 'yt-dlp');
      assert.ok(Array.isArray(c.args));
    }
    const a = path.join(outDir, 'first-aid', 'cpr-basics-unicode-quotes-dqw4w9wgxcq.mp4');
    assert.equal(fs.readFileSync(a, 'utf8'), 'media-bytes');
    const side = JSON.parse(fs.readFileSync(`${a}.meta.json`, 'utf8'));
    assert.equal(side.licence, 'CC-BY-3.0');
    assert.equal(side.added, '2026-12-01');
    assert.ok(fs.existsSync(path.join(outDir, 'cooking', 'soup-bbbbbbbbbbb.mp4.meta.json')));
    const all = fs.readdirSync(outDir, { recursive: true });
    assert.ok(!all.some(f => f.endsWith('.info.json')), 'no info JSON in the output');
    assert.deepEqual(tmpLeft(tmp), [], 'temp folders removed');
    assert.match(r.out, /scp -r .*cooking.*first-aid root@<your-vps>:\/opt\/office-tools\/library\/incoming\//);
  });

  test('the default runner spawns without a shell', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'library-fetch.js'), 'utf8');
    const spawns = [...src.matchAll(/spawn\(cmd, args, \{([^}]*)\}/g)];
    assert.equal(spawns.length, 2);
    for (const m of spawns) assert.match(m[1], /shell: false/);
    assert.doesNotMatch(src, /\b(exec|execSync|execFile)\s*\(/);
  });

  test('--audio downloads mp3', async () => {
    const d = freshDir(), tmp = freshDir(), outDir = path.join(d, 'out');
    const list = path.join(d, 'list.txt');
    fs.writeFileSync(list, `talks | ${HREF} | CC-BY-3.0\n`);
    const r = await runCli([list, '--out', outDir, '--audio'], { run: fakeYtDlp(() => INFO, []), probe: okProbe, tmpdir: tmp });
    assert.equal(r.code, 0, r.err);
    assert.ok(fs.existsSync(path.join(outDir, 'talks', 'cpr-basics-unicode-quotes-dqw4w9wgxcq.mp3')));
  });

  test('a standard-licence video is refused, nothing written, exit 1', async () => {
    const d = freshDir(), tmp = freshDir(), outDir = path.join(d, 'out');
    const list = path.join(d, 'list.txt');
    fs.writeFileSync(list, `first-aid | ${HREF} | CC-BY-4.0\n`);
    const r = await runCli([list, '--out', outDir], { run: fakeYtDlp(() => ({ ...INFO, license: undefined }), []), probe: okProbe, tmpdir: tmp });
    assert.equal(r.code, 1);
    assert.match(r.err, /not Creative Commons/);
    assert.ok(!fs.existsSync(outDir));
    assert.deepEqual(tmpLeft(tmp), []);
    assert.doesNotMatch(r.out, /scp/);
  });

  test('yt-dlp failure on one item: the other is still written, exit 1', async () => {
    const d = freshDir(), tmp = freshDir(), outDir = path.join(d, 'out');
    const list = path.join(d, 'list.txt');
    fs.writeFileSync(list, `a | https://youtu.be/aaaaaaaaaaa | own-work\nb | ${HREF} | CC-BY-3.0\n`);
    const r = await runCli([list, '--out', outDir], { run: fakeYtDlp(id => (id === ID ? INFO : 'fail'), []), probe: okProbe, tmpdir: tmp });
    assert.equal(r.code, 1);
    assert.match(r.err, /line 1\): yt-dlp exited with code 1/);
    assert.match(r.out, /ready 1, failed 1/);
    assert.ok(fs.existsSync(path.join(outDir, 'b')));
    assert.ok(!fs.existsSync(path.join(outDir, 'a')));
  });

  test('an existing output file is not overwritten', async () => {
    const d = freshDir(), tmp = freshDir(), outDir = path.join(d, 'out');
    const list = path.join(d, 'list.txt');
    fs.writeFileSync(list, `first-aid | ${HREF} | CC-BY-3.0\n`);
    const deps = { run: fakeYtDlp(() => INFO, []), probe: okProbe, tmpdir: tmp };
    assert.equal((await runCli([list, '--out', outDir], deps)).code, 0);
    const r = await runCli([list, '--out', outDir], deps);
    assert.equal(r.code, 1);
    assert.match(r.err, /already exists/);
  });

  test('missing yt-dlp / ffmpeg prints install commands, exit 2, nothing run', async () => {
    const d = freshDir();
    const list = path.join(d, 'list.txt');
    fs.writeFileSync(list, `first-aid | ${HREF} | CC-BY-3.0\n`);
    const calls = [];
    const r = await runCli([list, '--out', path.join(d, 'out')], {
      run: fakeYtDlp(() => INFO, calls), platform: 'win32',
      probe: async cmd => (cmd === 'ffmpeg' ? { code: null, error: Object.assign(new Error('nope'), { code: 'ENOENT' }) } : { code: 0 }),
    });
    assert.equal(r.code, 2);
    assert.match(r.err, /missing: ffmpeg/);
    assert.match(r.err, /winget install --id Gyan\.FFmpeg -e/);
    assert.equal(calls.length, 0);
  });

  test('a bad list line stops everything before any download', async () => {
    const d = freshDir();
    const list = path.join(d, 'list.txt');
    fs.writeFileSync(list, `first-aid | ${HREF} | CC-BY-3.0\nfirst-aid | https://evil.example/ | CC0-1.0\n`);
    const calls = [];
    const r = await runCli([list, '--out', path.join(d, 'out')], { run: fakeYtDlp(() => INFO, calls), probe: okProbe });
    assert.equal(r.code, 2);
    assert.match(r.err, /list\.txt:2: unsupported_host/);
    assert.equal(calls.length, 0);
  });

  test('--dry-run spawns nothing', async () => {
    const d = freshDir();
    const list = path.join(d, 'list.txt');
    fs.writeFileSync(list, `first-aid | ${HREF} | CC-BY-3.0\n`);
    const calls = [];
    const probe = async () => { calls.push('probe'); return { code: 0 }; };
    const r = await runCli([list, '--out', path.join(d, 'out'), '--dry-run'], { run: fakeYtDlp(() => INFO, calls), probe });
    assert.equal(r.code, 0);
    assert.equal(calls.length, 0);
    assert.match(r.out, /yt-dlp --no-playlist -t mp4 .* https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ/);
    assert.ok(!fs.existsSync(path.join(d, 'out')));
  });

  test('usage errors exit 2', async () => {
    for (const argv of [[], ['list.txt'], ['list.txt', '--out'], ['a', 'b', '--out', 'x'], ['l', '--out', 'x', '--bogus']]) {
      assert.equal((await runCli(argv, {})).code, 2, argv.join(' '));
    }
    assert.equal((await runCli([path.join(scratch, 'nope.txt'), '--out', 'x'], {})).code, 2);
  });
});
