'use strict';

// tools/yt-downloader/yt-command.js (window.YtCommand): the pure helpers behind the "Get the app"
// tab. A pasted link becomes a yt-dlp command the visitor runs in their own shell, so the URL
// parser, the rebuilt URL and both quoters are tested against hostile input. The file is browser
// code with no DOM access, loaded here into a vm sandbox that has only `window` and `URL`.
// Control and quote-like characters are built with ch(), so none sits in this source as a raw byte.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const ch = (...codes) => String.fromCharCode(...codes);

function load() {
  const sandbox = { window: {}, URL };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'tools', 'yt-downloader', 'yt-command.js'), 'utf8'), sandbox);
  return sandbox.window.YtCommand;
}
const Y = load();
// Results cross a vm realm, so compare plain copies.
const plain = v => JSON.parse(JSON.stringify(v));

const ID = 'dQw4w9WgXcQ';
const WATCH = `https://www.youtube.com/watch?v=${ID}`;

describe('module shape', () => {
  test('window.YtCommand is frozen and exposes exactly the documented API', () => {
    assert.ok(Object.isFrozen(Y));
    assert.deepEqual(Object.keys(Y).sort(), ['FORMATS', 'buildCommand', 'detectPlatform', 'installCommands', 'parseYouTubeUrl', 'quoteBash', 'quotePwsh']);
    assert.ok(Object.isFrozen(Y.FORMATS));
    assert.deepEqual(plain(Y.FORMATS.map(f => f.id)), ['mp4-720', 'mp4-1080', 'mp4-best', 'mp3', 'm4a']);
    for (const f of Y.FORMATS) { assert.ok(Object.isFrozen(f)); assert.ok(Object.isFrozen(f.args)); }
  });
});

describe('parseYouTubeUrl: URL vectors', () => {
  const p = u => plain(Y.parseYouTubeUrl(u));

  test('1: a watch URL is rebuilt from its id', () => {
    assert.deepEqual(p(WATCH), { ok: true, kind: 'video', videoId: ID, listId: null, href: WATCH, playlistHref: null });
  });
  test('2: youtu.be with ?t= keeps only the id', () => {
    assert.deepEqual(p(`https://youtu.be/${ID}?t=42`), { ok: true, kind: 'video', videoId: ID, listId: null, href: WATCH, playlistHref: null });
  });
  test('3: music.youtube.com video + list → both, rebuilt on www.youtube.com', () => {
    assert.deepEqual(p(`https://music.youtube.com/watch?v=${ID}&list=OLAK5uy_abc`), {
      ok: true, kind: 'both', videoId: ID, listId: 'OLAK5uy_abc', href: WATCH,
      playlistHref: 'https://www.youtube.com/playlist?list=OLAK5uy_abc',
    });
  });
  test('4: shell metacharacters after the id fail the id check', () => {
    assert.deepEqual(p(`${WATCH}';rm -rf ~;'`), { ok: false, error: 'invalid_url' });
  });
  test('5: a command substitution in list= fails the list check', () => {
    assert.deepEqual(p(`${WATCH}&list=PL$(id)`), { ok: false, error: 'invalid_url' });
  });
  test('6: a backtick in the id', () => {
    assert.deepEqual(p('https://www.youtube.com/watch?v=dQw4w9WgXc`Q'), { ok: false, error: 'invalid_url' });
  });
  test('7/8: look-alike hosts are refused (equality, not endsWith)', () => {
    assert.deepEqual(p(`https://evilyoutube.com/watch?v=${ID}`), { ok: false, error: 'unsupported_host' });
    assert.deepEqual(p(`https://youtube.com.evil.example/watch?v=${ID}`), { ok: false, error: 'unsupported_host' });
    assert.deepEqual(p(`https://www.youtube.com.evil.example/watch?v=${ID}`), { ok: false, error: 'unsupported_host' });
  });
  test('9: a backslash-@ trick is refused and never yields a command naming the other host', () => {
    const r = p(`https://youtube.com\\@evil.example/watch?v=${ID}`);
    assert.equal(r.ok, false);
    assert.ok(['unsupported_host', 'invalid_url'].includes(r.error));
    const c = plain(Y.buildCommand({ url: `https://youtube.com\\@evil.example/watch?v=${ID}`, format: 'mp4-best', shell: 'bash' }));
    assert.equal(c.ok, false);
    assert.ok(!JSON.stringify(c).includes('evil'));
  });
  test('10: credentials or a port', () => {
    assert.deepEqual(p(`https://user:pw@www.youtube.com/watch?v=${ID}`), { ok: false, error: 'unsupported_host' });
    assert.deepEqual(p(`https://www.youtube.com:8443/watch?v=${ID}`), { ok: false, error: 'unsupported_host' });
  });
  test('11: non-web schemes', () => {
    assert.deepEqual(p('javascript:alert(1)'), { ok: false, error: 'invalid_url' });
    assert.deepEqual(p('file:///etc/passwd'), { ok: false, error: 'invalid_url' });
  });
  test('12: control characters and U+2028 anywhere, including at the ends', () => {
    for (const c of [ch(10), ch(13), ch(0), ch(0x2028), ch(0x85), ch(0x1b)]) {
      assert.deepEqual(p(`${WATCH}${c}`), { ok: false, error: 'invalid_url' }, `trailing ${c.charCodeAt(0)}`);
      assert.deepEqual(p(`https://www.youtube.com/wa${c}tch?v=${ID}`), { ok: false, error: 'invalid_url' }, `inner ${c.charCodeAt(0)}`);
    }
  });
  test('13: channel and search pages are not videos', () => {
    assert.deepEqual(p('https://www.youtube.com/@channel'), { ok: false, error: 'unsupported_url' });
    assert.deepEqual(p('https://www.youtube.com/results?search_query=x'), { ok: false, error: 'unsupported_url' });
    assert.deepEqual(p('https://www.youtube.com/@channel?list=PLabc'), { ok: false, error: 'unsupported_url' });
  });
  test('14: over 2,048 characters', () => {
    const head = `${WATCH}&x=`;
    assert.equal(p(head + 'a'.repeat(2049 - head.length)).error, 'invalid_url');
    assert.equal(p(head + 'a'.repeat(2048 - head.length)).ok, true);
  });

  test('other accepted shapes: shorts, live, embed, v, m., bare host, playlist page, trailing dot', () => {
    for (const u of [`https://www.youtube.com/shorts/${ID}`, `https://youtube.com/live/${ID}`, `https://www.youtube.com/embed/${ID}`,
      `https://www.youtube.com/v/${ID}`, `https://m.youtube.com/watch?v=${ID}`, `http://youtube.com/watch?v=${ID}`,
      `https://WWW.YouTube.com./watch?v=${ID}`, `  ${WATCH}  `]) {
      const r = p(u);
      assert.equal(r.ok, true, u);
      assert.equal(r.href, WATCH, u);
    }
    assert.deepEqual(p('https://www.youtube.com/playlist?list=PLx_y-1'), {
      ok: true, kind: 'playlist', videoId: null, listId: 'PLx_y-1', href: null, playlistHref: 'https://www.youtube.com/playlist?list=PLx_y-1',
    });
    assert.equal(p(`https://www.youtube.com/playlist?list=PLabc&v=${ID}`).kind, 'playlist');
  });

  test('ids of the wrong length or alphabet are invalid; non-strings are invalid', () => {
    for (const u of [`https://youtu.be/${ID}x`, 'https://youtu.be/short', `https://www.youtube.com/watch?v=`, `${WATCH}&list=P`,
      `${WATCH}&list=${'a'.repeat(65)}`, `https://www.youtube.com/shorts/${ID}%27`]) {
      assert.equal(p(u).error, 'invalid_url', u);
    }
    for (const v of [undefined, null, 42, {}, '']) assert.equal(p(v).error, 'invalid_url');
  });
});

describe('quoters', () => {
  const VEC = [
    // input, bash, pwsh (null = quotePwsh refuses it)
    ["a'b", "'a'\\''b'", "'a''b'"],
    ['a"b', `'a"b'`, null],
    ['a "b" c', `'a "b" c'`, null],
    ['a b\\', "'a b\\'", null],
    ['x\\"y', `'x\\"y'`, null],
    ['--%', "'--%'", null],
    ['a\\b c', "'a\\b c'", "'a\\b c'"],
    ['$HOME', "'$HOME'", "'$HOME'"],
    ['a`b', "'a`b'", "'a`b'"],
    ['a;b', "'a;b'", "'a;b'"],
    ['a&b', "'a&b'", "'a&b'"],
    ['a|b', "'a|b'", "'a|b'"],
    ['$(x)', "'$(x)'", "'$(x)'"],
    ['!x', "'!x'", "'!x'"],
    ['*?[]', "'*?[]'", "'*?[]'"],
    [`a${ch(0x2018)}b${ch(0x2019)}c`, `'a${ch(0x2018)}b${ch(0x2019)}c'`, `'a${ch(0x2018, 0x2018)}b${ch(0x2019, 0x2019)}c'`],
    [`a${ch(0x201A)}b${ch(0x201B)}`, `'a${ch(0x201A)}b${ch(0x201B)}'`, `'a${ch(0x201A, 0x201A)}b${ch(0x201B, 0x201B)}'`],
    ['', "''", "''"],
  ];

  test('quoteBash: exact output', () => { for (const [s, b] of VEC) assert.equal(Y.quoteBash(s), b, s); });
  test('quotePwsh: exact output, and a RangeError for what PowerShell 5.1 would mangle', () => {
    for (const [s, , w] of VEC) {
      if (w === null) assert.throws(() => Y.quotePwsh(s), e => e.name === 'RangeError', s);   // the vm realm has its own RangeError
      else assert.equal(Y.quotePwsh(s), w, s);
    }
  });

  test('control characters and non-strings throw', () => {
    for (const c of [ch(10), ch(0), ch(0x1b), ch(13), ch(0x9b), ch(0x2028)]) {
      assert.throws(() => Y.quoteBash(`a${c}b`));
      assert.throws(() => Y.quotePwsh(`a${c}b`));
    }
    for (const v of [undefined, null, 1, {}]) { assert.throws(() => Y.quoteBash(v)); assert.throws(() => Y.quotePwsh(v)); }
  });

  // Optional round trips: the shell must print the original string back. Skipped (never failed)
  // when the shell is absent. bash is skipped on Windows, where the bash on PATH may be WSL or
  // Git Bash with its own argument translation.
  const ascii = VEC.map(v => v[0]).filter(s => s && /^[\x20-\x7e]+$/.test(s));
  const asciiPwsh = VEC.filter(v => v[2] !== null).map(v => v[0]).filter(s => ascii.includes(s));
  const has = (cmd, args) => { try { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 }).status === 0; } catch { return false; } };

  const bashOk = process.platform !== 'win32' && has('bash', ['-c', 'true']);
  test('bash round trip', { skip: !bashOk && 'bash not available (or Windows)' }, () => {
    for (const s of ascii) {
      const r = spawnSync('bash', ['-c', `printf %s ${Y.quoteBash(s)}`], { encoding: 'utf8' });
      assert.equal(r.stdout, s);
    }
  });

  const pwsh = ['pwsh', 'powershell.exe'].find(c => has(c, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0']));
  test('PowerShell round trip', { skip: !pwsh && 'pwsh/powershell.exe not available' }, () => {
    const script = asciiPwsh.map(s => `Write-Output ${Y.quotePwsh(s)}`).join('; ');
    const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', '-'], { input: script, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.replace(/\r/g, '').split('\n').filter((l, i, a) => i < a.length - 1 || l), asciiPwsh);
  });
});

describe('buildCommand', () => {
  const FORMAT_ARGS = {
    'mp4-720':  ['-t', 'mp4', '-f', 'bv*[height<=720]+ba/b[height<=720]'],
    'mp4-1080': ['-t', 'mp4', '-f', 'bv*[height<=1080]+ba/b[height<=1080]'],
    'mp4-best': ['-t', 'mp4'],
    'mp3':      ['-t', 'mp3'],
    'm4a':      ['-f', 'ba[ext=m4a]/ba', '-x', '--audio-format', 'm4a'],
  };
  const FORMAT_TEXT = {
    'mp4-720':  "-t mp4 -f 'bv*[height<=720]+ba/b[height<=720]'",
    'mp4-1080': "-t mp4 -f 'bv*[height<=1080]+ba/b[height<=1080]'",
    'mp4-best': '-t mp4',
    'mp3':      '-t mp3',
    'm4a':      "-f 'ba[ext=m4a]/ba' -x --audio-format m4a",
  };
  const VIDEO = new Set(['mp4-720', 'mp4-1080', 'mp4-best']);
  const LIST = 'PLabc_DEF-123';
  const PL_HREF = `https://www.youtube.com/playlist?list=${LIST}`;
  const URL_IN = `https://www.youtube.com/watch?v=${ID}&list=${LIST}&index=3`;
  const OUT = '%(playlist_title)s/%(playlist_index)03d - %(title)s.%(ext)s';

  for (const shell of ['bash', 'pwsh']) for (const format of Object.keys(FORMAT_ARGS)) for (const playlist of [false, true]) for (const subs of [false, true]) {
    test(`${shell} ${format} playlist=${playlist} subs=${subs}`, () => {
      const r = plain(Y.buildCommand({ url: URL_IN, format, playlist, subs, subLang: 'de', shell }));
      const subArgs = subs && VIDEO.has(format) ? ['--write-subs', '--write-auto-subs', '--sub-langs', 'de.*', '--embed-subs'] : [];
      const tail = playlist ? ['--yes-playlist', '-o', OUT, PL_HREF] : ['--no-playlist', WATCH];
      assert.equal(r.ok, true);
      assert.deepEqual(r.argv, [...FORMAT_ARGS[format], ...subArgs, ...tail]);
      const subText = subArgs.length ? " --write-subs --write-auto-subs --sub-langs 'de.*' --embed-subs" : '';
      const tailText = playlist ? ` --yes-playlist -o '${OUT}' '${PL_HREF}'` : ` --no-playlist '${WATCH}'`;
      assert.equal(r.text, `yt-dlp ${FORMAT_TEXT[format]}${subText}${tailText}`);
      assert.ok(!r.argv.includes('--'));
      assert.ok(!r.text.includes('"'));
      assert.ok(r.notes.length >= 3 && r.notes.every(n => typeof n === 'string' && n));
      assert.ok(r.notes.some(n => /Deno/.test(n)) && r.notes.some(n => /may download/.test(n)));
    });
  }

  test('the URL argument is always exactly the rebuilt URL, never the pasted text', () => {
    for (const [u, want] of [[WATCH, WATCH], [`https://youtu.be/${ID}?t=42&si=abc`, WATCH], [`https://music.youtube.com/watch?v=${ID}&list=OLAK5uy_abc`, WATCH]]) {
      const r = plain(Y.buildCommand({ url: u, format: 'mp4-best', shell: 'bash' }));
      assert.equal(r.argv[r.argv.length - 1], want);
    }
  });

  test('a bare playlist link always downloads the playlist', () => {
    const r = plain(Y.buildCommand({ url: PL_HREF, format: 'mp3', playlist: false, shell: 'pwsh' }));
    assert.deepEqual(r.argv.slice(-4), ['--yes-playlist', '-o', OUT, PL_HREF]);
  });

  test('subtitle language: invalid → en; ignored for audio', () => {
    for (const lang of ['xx-YY', 'e', 'english', "en';x", '', undefined, 7]) {
      const r = plain(Y.buildCommand({ url: WATCH, format: 'mp4-best', subs: true, subLang: lang, shell: 'bash' }));
      assert.ok(r.argv.includes('en.*'), String(lang));
    }
    assert.ok(plain(Y.buildCommand({ url: WATCH, format: 'mp4-best', subs: true, subLang: ' FR ', shell: 'bash' })).argv.includes('fr.*'));
    assert.ok(!plain(Y.buildCommand({ url: WATCH, format: 'm4a', subs: true, shell: 'bash' })).argv.includes('--write-subs'));
  });

  test('errors: bad URL, unknown format/shell, playlist without list=', () => {
    assert.deepEqual(plain(Y.buildCommand({ url: 'https://evil.example/', format: 'mp3', shell: 'bash' })), { ok: false, error: 'unsupported_host' });
    assert.deepEqual(plain(Y.buildCommand({ url: WATCH, format: 'flac', shell: 'bash' })), { ok: false, error: 'unknown_format' });
    assert.deepEqual(plain(Y.buildCommand({ url: WATCH, format: 'mp3', shell: 'cmd' })), { ok: false, error: 'unknown_shell' });
    assert.deepEqual(plain(Y.buildCommand({ url: WATCH, format: 'mp3', shell: 'bash', playlist: true })), { ok: false, error: 'no_playlist' });
    assert.deepEqual(plain(Y.buildCommand()), { ok: false, error: 'unknown_shell' });
  });
});

describe('installCommands', () => {
  test('per platform, package managers only', () => {
    const w = plain(Y.installCommands('windows'));
    assert.deepEqual(w.install, ['winget install --id yt-dlp.yt-dlp -e', 'winget install --id Gyan.FFmpeg -e', 'winget install --id DenoLand.Deno -e']);
    assert.deepEqual(w.upgrade, ['winget upgrade --id yt-dlp.yt-dlp -e']);
    assert.deepEqual(w.gui, ['winget install --id Nickvision.Parabolic -e', 'winget install --id Stacher.Stacher -e']);
    assert.equal(w.shell, 'pwsh');
    assert.deepEqual(plain(Y.installCommands('mac')).install, ['brew install yt-dlp ffmpeg']);
    assert.deepEqual(plain(Y.installCommands('mac')).upgrade, ['brew upgrade yt-dlp']);
    const l = plain(Y.installCommands('linux'));
    assert.deepEqual(l.install, ['sudo apt install pipx ffmpeg', 'pipx ensurepath', 'pipx install "yt-dlp[default,deno]"']);
    assert.deepEqual(l.upgrade, ['pipx upgrade yt-dlp']);
    assert.ok(l.notes.some(n => /too old/.test(n)));
    assert.ok(l.notes.some(n => /new terminal/.test(n)), 'pipx ensurepath only takes effect in a new terminal');
    assert.ok(w.notes.some(n => /new window/.test(n)), 'winget changes PATH for new windows only');
    assert.ok(plain(Y.installCommands('mac')).notes.some(n => n.includes('https://brew.sh')), 'Homebrew is a prerequisite');
    assert.deepEqual(plain(Y.installCommands('chromeos')), l);
    for (const p of ['android', 'ios', 'unknown', '__proto__', 'constructor', undefined]) assert.equal(Y.installCommands(p), null, String(p));
  });

  test('no piped installer and frozen', () => {
    for (const p of ['windows', 'mac', 'linux']) {
      const e = Y.installCommands(p);
      assert.ok(Object.isFrozen(e) && Object.isFrozen(e.install));
      // Notes are rendered as plain text (textContent), so they carry no Markdown backticks.
      for (const n of e.notes) assert.ok(!n.includes('`'), n);
      for (const c of [...e.install, ...e.upgrade, ...e.gui]) assert.ok(!/\|\s*(?:sh|bash|iex)\b|\bcurl\b|\birm\b|\biwr\b/i.test(c), c);
    }
  });
});

describe('detectPlatform', () => {
  const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const CROS = 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const LINUX = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
  const CASES = [
    [{ ua: ANDROID, maxTouchPoints: 5 }, 'android'],
    [{ ua: IPHONE, maxTouchPoints: 5 }, 'ios'],
    [{ ua: MAC, maxTouchPoints: 5 }, 'ios'],          // iPadOS reports itself as a Mac
    [{ ua: MAC, maxTouchPoints: 1 }, 'mac'],
    [{ ua: MAC, maxTouchPoints: 0 }, 'mac'],
    [{ ua: CROS }, 'chromeos'],
    [{ ua: WIN }, 'windows'],
    [{ ua: '', uaDataPlatform: 'Windows' }, 'windows'],
    [{ ua: LINUX }, 'linux'],
    [{ ua: 'Mozilla/5.0 (X11; FreeBSD amd64)' }, 'linux'],
    [{ ua: 'curl/8.0' }, 'unknown'],
    [{}, 'unknown'],
    [undefined, 'unknown'],
  ];
  test('the documented table', () => { for (const [i, want] of CASES) assert.equal(Y.detectPlatform(i), want, JSON.stringify(i)); });
});
