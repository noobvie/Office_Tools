'use strict';

// Every route of office-tools-server.js is in lib/tool-state-routes.js (a tool row or the
// shared-infra list), every row names a route the server has, every tool id in a row is in
// the registry, and every endpoint a tools/<id>/ page calls has a row listing that tool.
// A new endpoint, or a tool page calling an existing one, fails here until its row exists.
//
// The gate (lib/tool-state-gate.js) only sees what reaches it, so the test also fails on the
// three ways a request could get past it: a middleware mounted on a path (app.use('/api/x',
// fn)) that answers requests the table cannot list; a route registered above the gate's
// app.use(); and a new root-level middleware above the gate that could answer by inspecting
// req.path. Routers mounted on a path are walked with their mount prefix.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { ROUTES, SHARED_INFRA, INTERNAL_PREFIXES } = require('../lib/tool-state-routes');
const toolRegistry = require('../lib/tool-registry');

const BACKEND = path.join(__dirname, '..');
const REPO = path.join(BACKEND, '..');
const TOOLS_DIR = path.join(REPO, 'tools');

// Loads the server in a child process (it listens on require: port 0, loopback, scratch DB)
// and prints, as JSON, every route ("METHOD path", sub-routers included, mount prefix
// applied) with the index of the top-level layer it hangs from, every path-mounted
// middleware, the index of the tool-state gate's own layer (found by its blocksUpgrade
// marker and skipped) and the names of the root-level middleware.
const DUMP = String.raw`
const { app } = require(process.argv[1]);
const out = { routes: [], uses: [], gateIdx: -1, root: [] };
const mountPath = l => (l.regexp.fast_slash ? '' : l.regexp.source
  .replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\(\?:\\\/\(\[\^\/\]\+\?\)\)/g, '/:param').replace(/\\\//g, '/'));
(function walk(stack, prefix, top) {
  stack.forEach((l, i) => {
    const idx = top === null ? i : top;
    if (l.route) {
      const paths = Array.isArray(l.route.path) ? l.route.path : [l.route.path];
      for (const m of Object.keys(l.route.methods)) for (const p of paths) out.routes.push({ key: m.toUpperCase() + ' ' + prefix + p, idx });
    } else if (l.handle && l.handle.stack) {
      if (typeof l.handle.blocksUpgrade === 'function') { if (top === null) out.gateIdx = i; return; }
      walk(l.handle.stack, prefix + mountPath(l), idx);
    } else if (!l.regexp.fast_slash) {
      out.uses.push({ path: prefix + mountPath(l), idx });
    } else if (top === null) {
      out.root.push({ name: l.name, idx });
    }
  });
})(app._router.stack, '', null);
process.stdout.write(JSON.stringify(out), () => process.exit(0));
`;

let dump;
let serverRoutes;

before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-routes-'));
  try {
    const raw = execFileSync(process.execPath, ['-e', DUMP, path.join(BACKEND, 'office-tools-server.js')], {
      cwd: BACKEND,
      env: { ...process.env, HOST: '127.0.0.1', PORT: '0', TOOLS_DB: path.join(dir, 'tools.db'), UPLOADS_DIR: path.join(dir, 'up'), TOOLS_DIR },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
    });
    dump = JSON.parse(String(raw));
    serverRoutes = dump.routes.map(r => r.key);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Root-level middleware allowed above the gate, by name: Express's own two, cors, the JSON
// body parser wrapper. A new one there could answer an /api path the table never sees.
const ROOT_BEFORE_GATE = ['query', 'expressInit', 'corsMiddleware', '<anonymous>'];
// Middleware mounted on a path, which would answer requests without a route. None today.
const ALLOWED_MOUNTS = [];

const isInternal = key => INTERNAL_PREFIXES.some(p => key.split(' ')[1].startsWith(p));

test('the dump sees the server routes (sanity)', () => {
  assert.ok(serverRoutes.length > 30);
  assert.ok(serverRoutes.includes('GET /api/domain/dns'));
  assert.ok(serverRoutes.includes('GET /api/tools/state'), 'the tool-state router is walked');
  assert.ok(serverRoutes.includes('GET /internal/tool-page/:id'));
});

test('every server route is mapped to tools, shared infrastructure or internal', () => {
  const known = new Set([...Object.keys(ROUTES), ...SHARED_INFRA]);
  const unmapped = serverRoutes.filter(k => !known.has(k) && !isInternal(k));
  assert.deepEqual(unmapped, [], `add these to lib/tool-state-routes.js: ${unmapped.join(', ')}`);
});

test('every row names a route the server has; no route is both mapped and shared', () => {
  const have = new Set(serverRoutes);
  const stale = [...Object.keys(ROUTES), ...SHARED_INFRA].filter(k => !k.startsWith('WS ') && !have.has(k));
  assert.deepEqual(stale, [], `rows for routes the server no longer has: ${stale.join(', ')}`);
  assert.deepEqual(SHARED_INFRA.filter(k => k in ROUTES), []);
  // WebSocket paths are registered on the lib/ws-common.js router, by the server itself or
  // by a lib whose attach function the server calls.
  const libDir = path.join(BACKEND, 'lib');
  const src = [path.join(BACKEND, 'office-tools-server.js'),
    ...fs.readdirSync(libDir).filter(n => n.endsWith('.js')).map(n => path.join(libDir, n))]
    .map(p => fs.readFileSync(p, 'utf8')).join('\n');
  for (const k of Object.keys(ROUTES).filter(r => r.startsWith('WS '))) {
    assert.ok(src.includes(`.register('${k.slice(3)}'`), `${k} is a WebSocket path of the server`);
  }
});

// A draft tool may own a row: the gate serves a draft as hidden, so its endpoints answer 503
// until the tool is released, and the row is what lets the gate find them.
test('every tool in a row is a registry tool (draft or released)', () => {
  const ids = toolRegistry.ids(toolRegistry.loadFromFile(path.join(REPO, 'js', 'common.js')), { drafts: true });
  for (const [k, tools] of Object.entries(ROUTES)) {
    assert.ok(Array.isArray(tools) && tools.length, `${k}: at least one tool`);
    for (const t of tools) assert.ok(ids.has(t), `${k}: "${t}" is not a registry tool id`);
  }
});

test('the gate is mounted, and no mapped route is registered above it', () => {
  assert.ok(dump.gateIdx >= 0, 'the tool-state gate is not in the router stack');
  const above = dump.routes.filter(r => r.key in ROUTES && r.idx < dump.gateIdx).map(r => r.key);
  assert.deepEqual(above, [], `registered above the gate (never gated): ${above.join(', ')}`);
  const early = dump.routes.filter(r => r.idx < dump.gateIdx && !isInternal(r.key) && r.key.split(' ')[1].startsWith('/api/')).map(r => r.key);
  assert.deepEqual(early, [], `/api routes above the gate: ${early.join(', ')}`);
});

test('no middleware is mounted on a path, and the root middleware above the gate is the known set', () => {
  const mounts = dump.uses.map(u => u.path).filter(p => !ALLOWED_MOUNTS.includes(p));
  assert.deepEqual(mounts, [], `app.use(path, fn) answers requests the route table cannot list: ${mounts.join(', ')}`);
  const names = dump.root.filter(r => r.idx < dump.gateIdx).map(r => r.name);
  assert.deepEqual(names, ROOT_BEFORE_GATE, 'a root-level middleware above the gate can answer by req.path; place it after the gate or list it here on purpose');
});

// The backend paths a page calls: /api/… and /ip not preceded by a host name (so
// api.coingecko.com/api/v3 is not ours), and the WebSocket paths.
const CALL_RES = [
  /(?<![\w.])\/api\/[A-Za-z0-9_/.:-]*/g,
  /(?<![\w.])\/ip(?=[`'"?])/g,
  /(?<![\w.])\/(?:drop|chat|share)-ws\b/g,
];

function routeRegex(p) {
  return new RegExp(`^${p.split('/').map(seg => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/')}/?$`);
}

function routesFor(literal) {
  const all = [...Object.keys(ROUTES), ...SHARED_INFRA];
  return all.filter(k => {
    const p = k.split(' ')[1];
    return routeRegex(p).test(literal) || (literal.endsWith('/') && p.startsWith(literal));
  });
}

test('every endpoint a tool page calls has a row that lists the tool', () => {
  const problems = [];
  let calls = 0;
  for (const id of fs.readdirSync(TOOLS_DIR)) {
    const dir = path.join(TOOLS_DIR, id);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir).filter(n => /\.(html|js)$/.test(n))) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      const literals = new Set(CALL_RES.flatMap(re => text.match(re) || []));
      for (const lit of literals) {
        calls++;
        const keys = routesFor(lit);
        if (!keys.length) { problems.push(`${id}/${f}: calls ${lit}, which no row covers`); continue; }
        if (!keys.some(k => SHARED_INFRA.includes(k) || (ROUTES[k] || []).includes(id))) {
          problems.push(`${id}/${f}: calls ${lit} (${keys.join(', ')}) but no row lists "${id}"`);
        }
      }
    }
  }
  assert.ok(calls > 30, 'the scan found the pages\' calls');
  assert.deepEqual(problems, []);
});
