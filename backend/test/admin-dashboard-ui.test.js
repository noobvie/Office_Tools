'use strict';

// Pure helpers of the new admin pages (the pages themselves are checked in a browser and by the
// admin-ui test's no-inline-HTML scan, which covers every file under admin/js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const adminJs = p => pathToFileURL(path.join(__dirname, '..', '..', 'admin', 'js', p)).href;

test('spark scales to the series maximum and keeps zero on the lowest block', async () => {
  const { spark } = await import(adminJs('pages/dashboard.js'));
  assert.equal(spark([0, 0, 0]), '▁▁▁');
  assert.equal(spark([0, 5, 10]), '▁▅█');
  assert.equal(spark([]), '');
  assert.equal(spark([1, 1]).length, 2);
});

test('health pill: "Off" only for the switched yt item, "Not set up" for any other off item', async () => {
  const { stateWord } = await import(adminJs('pages/dashboard.js'));
  assert.equal(stateWord({ key: 'yt', state: 'off' }), 'Off');
  assert.equal(stateWord({ key: 'turn', state: 'off' }), 'Not set up');
  assert.equal(stateWord({ key: 'yt', state: 'ok' }), 'OK');
  assert.equal(stateWord({ key: 'ytworker', state: 'off' }), 'Off');
  assert.equal(stateWord({ key: 'x', state: 'odd' }), 'odd');
});

test('fmtBytes uses decimal units', async () => {
  const { fmtBytes } = await import(adminJs('ui.js'));
  assert.deepEqual([0, 999, 1000, 1500, 1_234_567, 98_000_000_000].map(fmtBytes), ['0 B', '999 B', '1.0 KB', '1.5 KB', '1.2 MB', '98.0 GB']);
  assert.equal(fmtBytes(undefined), '0 B');
});

test('the admin nav lists the new pages and every page module exists', async () => {
  const fs = require('fs');
  const app = fs.readFileSync(path.join(__dirname, '..', '..', 'admin', 'js', 'app.js'), 'utf8');
  for (const k of ['dashboard', 'feedback', 'shares', 'youtube']) {
    assert.match(app, new RegExp(`key: '${k}'.*pages/${k}\\.js`));
    assert.ok(fs.existsSync(path.join(__dirname, '..', '..', 'admin', 'js', 'pages', `${k}.js`)));
  }
});
