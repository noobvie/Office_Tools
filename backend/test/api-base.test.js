'use strict';

// js/common.js otApiBase(): the one place a page learns the API address. A configured value wins;
// localhost:3001 only when the page itself is on localhost; anywhere else the same-origin /tools-api.
// Every caller (tool-state.js, the view counter, the feedback modal, the captcha, the review widget and
// every tool page that talks to the API) uses it, so a page that never loads config.js (46 of them)
// can no longer send visitors' requests to their own machine.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { otApiBaseSource } = require('./helpers/api-base');

const ROOT = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

function base({ cfg, hostname = 'tools.example.org', origin = `https://${hostname}` } = {}) {
  const sandbox = { window: cfg === undefined ? {} : { OT_CONFIG: { API_SERVER_URL: cfg } }, location: { hostname, origin } };
  vm.createContext(sandbox);
  return vm.runInContext(`${otApiBaseSource()}; otApiBase()`, sandbox);
}

describe('otApiBase()', () => {
  test('a configured address wins, without its trailing slashes', () => {
    assert.equal(base({ cfg: 'https://tools.example.org/tools-api' }), 'https://tools.example.org/tools-api');
    assert.equal(base({ cfg: 'https://tools.example.org/tools-api//' }), 'https://tools.example.org/tools-api');
    assert.equal(base({ cfg: 'http://localhost:3001', hostname: 'localhost', origin: 'http://localhost:8080' }), 'http://localhost:3001');
  });

  test('without config on a public host it is the same-origin /tools-api, never the visitor\'s localhost', () => {
    assert.equal(base({}), 'https://tools.example.org/tools-api');
    assert.equal(base({ cfg: '' }), 'https://tools.example.org/tools-api');
    for (const hostname of ['localhost.evil.example', 'notlocalhost', '127.0.0.1.evil.example', '1270.0.0.1', '']) {
      assert.ok(!base({ hostname, origin: `https://${hostname || 'x'}` }).includes('localhost:3001'), hostname);
    }
  });

  test('without config on localhost or 127.0.0.1 it is the dev server', () => {
    assert.equal(base({ hostname: 'localhost', origin: 'http://localhost:8080' }), 'http://localhost:3001');
    assert.equal(base({ hostname: '127.0.0.1', origin: 'http://127.0.0.1:8080' }), 'http://localhost:3001');
  });
});

describe('every caller goes through it', () => {
  test('common.js, tool-state.js and the review widget carry no address of their own', () => {
    const common = read('js', 'common.js');
    assert.equal((common.match(/localhost:3001/g) || []).length, 2, 'the helper only (its comment and its one return)');
    for (const fn of ['trackToolView', 'otCaptchaCreate', 'openFeedbackModal']) {
      const body = common.slice(common.indexOf(`function ${fn}`));
      assert.match(body.slice(0, body.indexOf('\n}\n') + 3), /otApiBase\(\)/, fn);
    }
    assert.match(read('js', 'tool-state.js'), /otApiBase\(\)/);
    assert.doesNotMatch(read('js', 'tool-state.js'), /localhost/);
    for (const f of ['reviews.js', 'reviews-form.js']) assert.doesNotMatch(read('js', f), /localhost|config\.js/, f);
    assert.match(read('js', 'reviews.js'), /otApiBase\(\)/);
  });

  test('no page or script hard-codes localhost:3001 outside the helper and js/config.js', () => {
    const hits = [];
    const walk = dir => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === 'backend' || e.name === 'scripts' || e.name === '.git' || e.name === 'yt-server') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(html|js)$/.test(e.name) && fs.readFileSync(p, 'utf8').includes('localhost:3001')) hits.push(path.relative(ROOT, p).replace(/\\/g, '/'));
      }
    };
    walk(ROOT);
    assert.deepEqual(hits.sort(), ['js/common.js', 'js/config.js']);
  });
});

describe('check-tools rule apibase', () => {
  const { spawnSync } = require('child_process');
  const os = require('os');

  function findings(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-apibase-'));
    try {
      fs.mkdirSync(path.join(root, 'tools'));
      const base = { 'index.html': '<html></html>', 'sitemap.xml': '<urlset></urlset>', 'js/common.js': 'const OT_TOOLS = [\n];\n', 'css/style.css': ':root{ --text: black; }' };
      for (const [name, text] of Object.entries({ ...base, ...files })) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text);
      }
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-tools.js'), `--root=${root}`, '--only=apibase', '--strict', '--json'], { encoding: 'utf8' });
      assert.ok(r.status === 0 || r.status === 1, r.stderr);
      return JSON.parse(r.stdout).new.map(f => `${f.file}`).sort();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  const HELPER = "function otApiBase() {\n  return location.hostname === 'localhost' ? 'http://localhost:3001' : location.origin + '/tools-api';\n}\n";

  test('the helper, js/config.js and comments are fine; any other spelling in a page or shared script is a finding', () => {
    assert.deepEqual(findings({
      'js/common.js': `// the dev server is localhost:3001\n${HELPER}`,
      'js/config.js': "window.OT_CONFIG = { API_SERVER_URL: 'http://localhost:3001' };\n",
      'js/other.js': '/* talks to localhost:3001 in dev */\n',
    }), []);
    assert.deepEqual(findings({
      'js/common.js': HELPER,
      'js/other.js': "fetch('http://localhost:3001/api/x');\n",
      'tools/foo/index.html': "<script>const API = window.OT_CONFIG?.API_SERVER_URL || 'http://localhost:3001';</script>",
      's/index.html': "<script>const API = 'http://localhost:3001';</script>",
      'pages/p.html': "<script>fetch('http://localhost:3001/x')</script>",
    }), ['js/other.js', 'pages/p.html', 's/index.html', 'tools/foo/index.html']);
  });

  test('a second copy of the helper in common.js is not exempt', () => {
    assert.deepEqual(findings({ 'js/common.js': `${HELPER}const API = 'http://localhost:3001';\n` }), ['js/common.js']);
  });

  test('the repo itself passes', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-tools.js'), '--only=apibase', '--strict', '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout.slice(0, 400));
  });
});
