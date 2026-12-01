/* YouTube Downloader — pure helpers for the "Get the app" tab (window.YtCommand).

   No DOM access, so the whole file runs in a node vm sandbox (backend/test/yt-command.test.js).
   It turns a pasted YouTube link into a yt-dlp command the visitor runs on their OWN machine, so
   the link is hostile input that ends up in a shell:
   - the host must EQUAL a YouTube host (endsWith would accept evilyoutube.com), and the video and
     playlist ids must match YouTube's id alphabet;
   - the command never carries the pasted text: the URL is rebuilt from the checked ids;
   - every argument is still single-quoted for the target shell, and control characters throw
     (so does anything PowerShell 5.1 cannot hand to a native program intact; see quotePwsh).
   Flag and package strings live here so a yt-dlp or package-id change is a one-file edit. */
(function () {
  'use strict';

  const MAX_URL = 2048;
  // C0, DEL, C1 and the Unicode line/paragraph separators: none belongs in a URL or a shell argument.
  const CTRL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
  const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const LIST_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;
  const PATH_ID_RE = /^\/(shorts|live|embed|v)\/([^/]+)\/?$/;
  const LANG_RE = /^[a-z]{2,3}$/;
  // An argument made only of these is unambiguous in bash, zsh and PowerShell, so it is left bare.
  const BARE_RE = /^[A-Za-z0-9._:=,-]+$/;
  // PowerShell reads U+2018..U+201B as single quotes too, so each must be doubled inside '…'.
  const PWSH_QUOTE_RE = /['\u2018\u2019\u201A\u201B]/g;

  function fail(error) { return { ok: false, error }; }

  /** Parse a pasted link. Returns { ok:true, kind:'video'|'playlist'|'both', videoId, listId, href,
   *  playlistHref } or { ok:false, error:'invalid_url'|'unsupported_host'|'unsupported_url' }.
   *  href/playlistHref are rebuilt on www.youtube.com from the ids alone. */
  function parseYouTubeUrl(raw) {
    if (typeof raw !== 'string') return fail('invalid_url');
    // Checked before trim, so a newline at either end is refused rather than silently dropped.
    // A backslash is refused because the URL parser reads it as "/" and the link would then mean
    // something other than what the visitor sees.
    if (CTRL_RE.test(raw) || raw.includes('\\')) return fail('invalid_url');
    const s = raw.trim();
    if (!s || s.length > MAX_URL) return fail('invalid_url');
    let u;
    try { u = new URL(s); } catch { return fail('invalid_url'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fail('invalid_url');
    if (u.username || u.password || u.port) return fail('unsupported_host');
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!HOSTS.has(host)) return fail('unsupported_host');

    let videoId = null;
    const v = u.searchParams.get('v');
    if (host === 'youtu.be') {
      const seg = u.pathname.replace(/^\/|\/$/g, '');
      if (seg) videoId = seg;
    } else if (u.pathname === '/watch') {
      if (v !== null) videoId = v;
    } else {
      const m = PATH_ID_RE.exec(u.pathname);
      if (m) videoId = m[2];
    }
    const listId = u.searchParams.get('list');

    if (videoId !== null && !VIDEO_ID_RE.test(videoId)) return fail('invalid_url');
    if (listId !== null && !LIST_ID_RE.test(listId)) return fail('invalid_url');

    const isPlaylistPage = host !== 'youtu.be' && u.pathname === '/playlist';
    if (isPlaylistPage) videoId = null;   // /playlist ignores any v=
    if (!videoId && !listId) return fail('unsupported_url');
    if (!videoId && !isPlaylistPage && host !== 'youtu.be' && u.pathname !== '/watch') return fail('unsupported_url');

    const kind = videoId && listId ? 'both' : videoId ? 'video' : 'playlist';
    return {
      ok: true, kind, videoId, listId,
      href: videoId ? `https://www.youtube.com/watch?v=${videoId}` : null,
      playlistHref: listId ? `https://www.youtube.com/playlist?list=${listId}` : null,
    };
  }

  function assertArg(s) {
    if (typeof s !== 'string') throw new TypeError('argument must be a string');
    if (CTRL_RE.test(s)) throw new RangeError('control character in a shell argument');
  }

  /** bash/zsh: single quotes stop every expansion ($, `, !, globbing); an embedded ' becomes '\''. */
  function quoteBash(s) {
    assertArg(s);
    return "'" + s.replaceAll("'", "'\\''") + "'";
  }

  /** PowerShell: inside '…' nothing expands; every single-quote-like character is doubled.
   *  Windows PowerShell 5.1 then rebuilds the native command line itself and does not escape
   *  for the program's argv parser: an embedded " is dropped or splits the argument, a
   *  trailing \ escapes the closing " it adds around an argument with spaces, and an argument
   *  that is exactly --% switches on its stop-parsing mode and disappears. None of these can
   *  be quoted so the program receives the original string, so they throw. buildCommand never
   *  emits them: its URL is rebuilt from id characters and every other argument is fixed. */
  function quotePwsh(s) {
    assertArg(s);
    if (s.includes('"')) throw new RangeError('a double quote cannot be passed safely through PowerShell 5.1');
    if (s.endsWith('\\')) throw new RangeError('a trailing backslash cannot be passed safely through PowerShell 5.1');
    if (s === '--%') throw new RangeError('--% is PowerShell\'s stop-parsing token');
    return "'" + s.replace(PWSH_QUOTE_RE, '$&$&') + "'";
  }

  const QUOTERS = { bash: quoteBash, pwsh: quotePwsh };

  /** Output choices. args come straight from the yt-dlp README "Preset Aliases": -t mp4 sets no -f,
   *  so the height filter combines with it. */
  const FORMATS = Object.freeze([
    { id: 'mp4-720',  label: 'MP4 720p',  kind: 'video', args: ['-t', 'mp4', '-f', 'bv*[height<=720]+ba/b[height<=720]'],   note: '-t mp4 -f …720: H.264/AAC MP4, at most 720p.' },
    { id: 'mp4-1080', label: 'MP4 1080p', kind: 'video', args: ['-t', 'mp4', '-f', 'bv*[height<=1080]+ba/b[height<=1080]'], note: '-t mp4 -f …1080: H.264/AAC MP4, at most 1080p.' },
    { id: 'mp4-best', label: 'MP4 best',  kind: 'video', args: ['-t', 'mp4'],                                               note: '-t mp4: the best quality, saved as an H.264/AAC MP4 where available.' },
    { id: 'mp3',      label: 'MP3',       kind: 'audio', args: ['-t', 'mp3'],                                               note: '-t mp3: audio only, converted to MP3.' },
    { id: 'm4a',      label: 'M4A',       kind: 'audio', args: ['-f', 'ba[ext=m4a]/ba', '-x', '--audio-format', 'm4a'],     note: '-f ba[ext=m4a] -x: audio only, kept as M4A (AAC) without re-encoding when possible.' },
  ].map(f => Object.freeze({ ...f, args: Object.freeze(f.args.slice()) })));

  const PLAYLIST_OUT = '%(playlist_title)s/%(playlist_index)03d - %(title)s.%(ext)s';
  const GENERAL_NOTES = Object.freeze([
    'Needs ffmpeg and a JavaScript runtime (Deno) — see Install below.',
    'Use only for content you may download.',
  ]);

  /** Build a yt-dlp command line. Returns { ok:true, argv, text, notes } — argv is the unquoted
   *  argument list after the program name, text the full quoted line — or { ok:false, error }:
   *  a parseYouTubeUrl error, 'unknown_format', 'unknown_shell' or 'no_playlist'. */
  function buildCommand(opts) {
    const o = opts || {};
    const quote = QUOTERS[o.shell];
    if (!quote) return fail('unknown_shell');
    const fmt = FORMATS.find(f => f.id === o.format);
    if (!fmt) return fail('unknown_format');
    const p = parseYouTubeUrl(o.url);
    if (!p.ok) return p;
    if (o.playlist && !p.listId) return fail('no_playlist');
    // A bare playlist link has no single video to fall back to.
    const playlist = p.kind === 'playlist' ? true : !!o.playlist;

    const argv = [...fmt.args];
    const notes = [fmt.note];
    if (o.subs && fmt.kind === 'video') {
      const want = typeof o.subLang === 'string' ? o.subLang.trim().toLowerCase() : '';
      const lang = LANG_RE.test(want) ? want : 'en';
      argv.push('--write-subs', '--write-auto-subs', '--sub-langs', `${lang}.*`, '--embed-subs');
      notes.push(`--sub-langs ${lang}.*: subtitles in that language (uploaded or automatic), embedded in the file.`);
    }
    if (playlist) {
      argv.push('--yes-playlist', '-o', PLAYLIST_OUT, p.playlistHref);
      notes.push('--yes-playlist -o …: every video of the playlist, numbered, in a folder named after it.');
    } else {
      argv.push('--no-playlist', p.href);
      notes.push('--no-playlist: only this video, even when the link names a playlist.');
    }
    if (argv.includes('--')) throw new Error('a bare -- argument is never emitted');   // some PowerShell versions strip it
    const text = ['yt-dlp', ...argv].map(a => (BARE_RE.test(a) ? a : quote(a))).join(' ');
    return { ok: true, argv, text, notes: [...notes, ...GENERAL_NOTES] };
  }

  /** Package-manager install lines per platform ('windows' | 'mac' | 'linux'; 'chromeos' uses the
   *  Linux set for its Linux environment). Anything else → null. No piped install scripts. */
  const INSTALL = {
    windows: {
      shell: 'pwsh',
      install: ['winget install --id yt-dlp.yt-dlp -e', 'winget install --id Gyan.FFmpeg -e', 'winget install --id DenoLand.Deno -e'],
      upgrade: ['winget upgrade --id yt-dlp.yt-dlp -e'],
      gui: ['winget install --id Nickvision.Parabolic -e', 'winget install --id Stacher.Stacher -e'],
      notes: ['The winget yt-dlp package does not bring ffmpeg or Deno, so all three are installed.', 'After winget, close PowerShell and open a new window, or it will not find yt-dlp yet.'],
    },
    mac: {
      shell: 'bash',
      install: ['brew install yt-dlp ffmpeg'],
      upgrade: ['brew upgrade yt-dlp'],
      gui: [],
      notes: ['Needs Homebrew first — install it from https://brew.sh if the brew command is not found.', 'Homebrew\'s yt-dlp already installs Deno.'],
    },
    linux: {
      shell: 'bash',
      // The double quotes keep the shell from globbing the [extras]; [deno] brings the JS runtime.
      install: ['sudo apt install pipx ffmpeg', 'pipx ensurepath', 'pipx install "yt-dlp[default,deno]"'],
      upgrade: ['pipx upgrade yt-dlp'],
      gui: [],
      notes: ['After pipx ensurepath, open a new terminal so yt-dlp is found.', 'On other distros, install pipx and ffmpeg with their package manager.', 'The yt-dlp package from apt is often too old to work with YouTube.'],
    },
  };
  for (const k of Object.keys(INSTALL)) {
    const e = INSTALL[k];
    INSTALL[k] = Object.freeze({ shell: e.shell, install: Object.freeze(e.install), upgrade: Object.freeze(e.upgrade), gui: Object.freeze(e.gui), notes: Object.freeze(e.notes) });
  }
  Object.freeze(INSTALL);

  function installCommands(platform) {
    const key = platform === 'chromeos' ? 'linux' : platform;
    return Object.prototype.hasOwnProperty.call(INSTALL, key) ? INSTALL[key] : null;
  }

  /** { ua, uaDataPlatform, maxTouchPoints } → 'windows'|'mac'|'linux'|'android'|'ios'|'chromeos'|'unknown'.
   *  Order matters: Android and ChromeOS user agents also say Linux, and iPadOS reports itself as a
   *  Macintosh, told apart only by its touch points. */
  function detectPlatform(info) {
    const i = info || {};
    const ua = typeof i.ua === 'string' ? i.ua : '';
    const touch = typeof i.maxTouchPoints === 'number' ? i.maxTouchPoints : 0;
    if (/Android/i.test(ua)) return 'android';
    if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touch > 1)) return 'ios';
    if (/CrOS/.test(ua)) return 'chromeos';
    if (i.uaDataPlatform === 'Windows' || /Windows/.test(ua)) return 'windows';
    if (/Macintosh|Mac OS X/.test(ua)) return 'mac';
    if (/Linux|X11/.test(ua)) return 'linux';
    return 'unknown';
  }

  window.YtCommand = Object.freeze({ parseYouTubeUrl, quoteBash, quotePwsh, buildCommand, installCommands, detectPlatform, FORMATS });
})();
