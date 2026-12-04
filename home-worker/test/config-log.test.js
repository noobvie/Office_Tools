'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig, validateConfig, checkVpsUrl } = require('../lib/config');
const { makeLog } = require('../lib/log');

const KEY = 'otw_' + 'A'.repeat(43);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-hw-cfg-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const tmp = () => fs.mkdtempSync(path.join(root, 'd-'));
const base = (over = {}) => ({ vpsUrl: 'https://tools.example/yt-api/', workerKey: KEY, ytdlp: process.execPath, workDir: path.join(tmp(), 'jobs'), ...over });

test('vpsUrl: https required, http only for loopback, no credentials or query', () => {
  assert.equal(checkVpsUrl('https://tools.example/yt-api').url, 'https://tools.example/yt-api/');
  assert.ok(checkVpsUrl('http://tools.example/yt-api/').error);
  assert.equal(checkVpsUrl('http://127.0.0.1:4000/api/yt/').url, 'http://127.0.0.1:4000/api/yt/');
  assert.ok(checkVpsUrl('http://localhost/x/').url);
  assert.ok(checkVpsUrl('http://127.0.0.1.evil.example/').error);
  assert.ok(checkVpsUrl('https://u:p@tools.example/').error);
  assert.ok(checkVpsUrl('https://tools.example/?a=1').error);
  assert.ok(checkVpsUrl('ftp://tools.example/').error);
  assert.ok(checkVpsUrl('').error);
});

test('config: key format, absolute existing tools, defaults', () => {
  const ok = validateConfig(base());
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.config.ytdlp, { cmd: process.execPath, args: [] });
  assert.equal(ok.config.heartbeatMs, 20000);
  assert.equal(ok.config.logDir, path.join(path.dirname(ok.config.workDir), 'logs'));
  assert.equal(validateConfig(base({ ytdlp: [process.execPath, 'fake.js'] })).config.ytdlp.args[0], 'fake.js');
  assert.deepEqual(ok.config.ceilings, { maxFilesize: 50 * 1024 ** 3, maxRuntimeMs: 240 * 60_000, maxDurationS: 1440 * 60 }, 'default ceilings');
  assert.deepEqual(validateConfig(base({ maxFileGB: 8, maxRuntimeMin: 60, maxDurationMin: 120 })).config.ceilings,
    { maxFilesize: 8 * 1024 ** 3, maxRuntimeMs: 3_600_000, maxDurationS: 7200 });

  for (const bad of [
    { workerKey: 'otw_short' }, { workerKey: undefined }, { ytdlp: 'yt-dlp.exe' }, { ytdlp: path.join(tmp(), 'nope.exe') },
    { ffmpeg: [process.execPath, 'x'] }, { workDir: 'relative' }, { heartbeatMs: 10 }, { vpsUrl: 'http://example.com/' },
    { maxFileGB: 0 }, { maxRuntimeMin: 241 }, { maxDurationMin: 'x' },
  ]) {
    const r = validateConfig(base(bad));
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(!r.errors.join(' ').includes(KEY), 'the key never appears in an error');
  }
});

test('loadConfig: BOM tolerated, bad JSON reported without its content', () => {
  const dir = tmp();
  const f = path.join(dir, 'worker.json');
  fs.writeFileSync(f, '﻿' + JSON.stringify(base()));
  assert.equal(loadConfig(f).ok, true);
  fs.writeFileSync(f, `{"workerKey":"${KEY}",`);
  const r = loadConfig(f);
  assert.equal(r.ok, false);
  assert.ok(!r.errors.join(' ').includes(KEY));
  assert.equal(loadConfig(path.join(dir, 'missing.json')).ok, false);
});

test('log: daily file, key redacted, old files pruned', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'worker-20200101.log'), 'old');
  fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep');
  const t = new Date('2026-12-01T10:00:00Z');
  const log = makeLog({ dir, secrets: [KEY], now: () => t });
  log.info('key is', KEY, 'and another otw_' + 'b'.repeat(43));
  log.error(new Error(`boom ${KEY}`));
  const text = fs.readFileSync(path.join(dir, 'worker-20261201.log'), 'utf8');
  assert.ok(!text.includes(KEY));
  assert.ok(!text.includes('b'.repeat(43)));
  assert.match(text, /INFO  key is <key> and another otw_<redacted>/);
  assert.match(text, /ERROR boom <key>/);
  assert.ok(!fs.existsSync(path.join(dir, 'worker-20200101.log')));
  assert.ok(fs.existsSync(path.join(dir, 'unrelated.txt')));
});

test('log: per-day size cap', () => {
  const dir = tmp();
  const log = makeLog({ dir, maxBytes: 200, now: () => new Date('2026-12-01T10:00:00Z') });
  for (let i = 0; i < 20; i++) log.info('x'.repeat(40));
  const text = fs.readFileSync(path.join(dir, 'worker-20261201.log'), 'utf8');
  assert.ok(text.length < 400);
  assert.match(text, /size cap reached/);
});
