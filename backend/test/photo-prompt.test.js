'use strict';

// The photo editor's prompt box: the command list, the phrases that the page understands by itself, and the route
// that asks the Gemini model for the rest (with a stand-in for Google). What the commands do to a photo needs a
// browser.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');

const PAGE = path.join(__dirname, '../../tools/photo-editor');
const { check, NAMES } = require('../lib/photo-commands');
const { parse } = require(path.join(PAGE, 'pe-phrases.js'));
const { readAnswer, makePhotoPrompt } = require('../lib/photo-prompt');
const { makePhotoPromptRoutes } = require('../routes/photo-prompt');

const one = typed => parse(typed).map(w => w.commands);
const only = typed => { const [commands, ...rest] = one(typed); assert.equal(rest.length, 0, typed); return commands; };

describe('the command list', () => {
  test('the server has the same one as the page', () => {
    assert.equal(fs.readFileSync(path.join(PAGE, 'pe-commands.js'), 'utf8'), fs.readFileSync(path.join(__dirname, '../lib/photo-commands.js'), 'utf8'));
  });
  test('each is done by pe-actions.js or pe-prompt.js', () => {
    const code = fs.readFileSync(path.join(PAGE, 'pe-actions.js'), 'utf8') + fs.readFileSync(path.join(PAGE, 'pe-prompt.js'), 'utf8');
    for (const name of NAMES) assert.match(code, new RegExp(`^    (?:async )?${name}[(:]|do === '${name}'`, 'm'), name);
  });
  test('keeps what belongs to a command, and nothing else', () => {
    assert.deepEqual(check([{ do: 'adjust', what: 'temp', by: 12, script: 'x' }, { do: 'auto', color: '#fff' }]), [{ do: 'adjust', what: 'temp', by: 12 }, { do: 'auto' }]);
    assert.deepEqual(check([{ do: 'background', kind: 'color', color: '#FFAA00' }]), [{ do: 'background', kind: 'color', color: '#ffaa00' }]);
    assert.deepEqual(check([{ do: 'look', name: 'sepia', strength: 400 }]), [{ do: 'look', name: 'sepia', strength: 100 }]);
    assert.deepEqual(check([{ do: 'text', text: ' a\n\u0007b ' + 'c'.repeat(200) }])[0].text.length, 100);
  });
  test('drops what is wrong or not complete', () => {
    for (const bad of [null, 'auto', [], {}, { do: 'constructor' }, { do: 'toString' }, { do: 'adjust', what: 'temp' }, { do: 'adjust', what: 'temp', by: '5' }, { do: 'adjust', what: 'temp', by: NaN },
      { do: 'adjust', what: 'temp', by: 1, to: 2 }, { do: 'look', name: 'nice' }, { do: 'background', kind: 'color', color: 'red' }, { do: 'background', kind: 'color' },
      { do: 'background', kind: 'gradient', from: '#ffffff' }, { do: 'background', kind: 'photo' }, { do: 'crop', width: 1, height: 90 }, { do: 'crop', width: 4 }, { do: 'size', width: 1e9, height: 10 },
      { do: 'size' }, { do: 'text', text: ' \n ' }, { do: 'goal', name: 'visa' }, { do: 'turn' }, { do: 'shadow' }]) assert.deepEqual(check([bad]), [], JSON.stringify(bad));
    assert.deepEqual(check({ do: 'auto' }), []);
    assert.equal(check(Array(50).fill({ do: 'auto' })).length, 10);
  });
});

describe('phrases', () => {
  const understood = {
    'Warmer': { do: 'adjust', what: 'temp', by: 14 },
    'make it a bit brighter': { do: 'adjust', what: 'brightness', by: 9 },
    'it is too dark': { do: 'adjust', what: 'brightness', by: 18 },
    'less contrast': { do: 'adjust', what: 'contrast', by: -18 },
    '20% brighter': { do: 'adjust', what: 'brightness', by: 20 },
    'darker by 30': { do: 'adjust', what: 'brightness', by: -30 },
    'set the contrast to 130': { do: 'adjust', what: 'contrast', to: 130 },
    'contrast -10': { do: 'adjust', what: 'contrast', by: -10 },
    'sharpen': { do: 'adjust', what: 'sharpen', by: 1.5 },
    'black & white': { do: 'look', name: 'mono' },
    'sepia 50%': { do: 'look', name: 'sepia', strength: 50 },
    'give it a cool look': { do: 'look', name: 'cool' },
    'remove the filter': { do: 'look', name: 'none' },
    'remove the white background': { do: 'background', kind: 'none' },
    'on a light blue background': { do: 'background', kind: 'color', color: '#cfe4f7' },
    'change the background to #F80': { do: 'background', kind: 'color', color: '#ff8800' },
    'very blurry background': { do: 'background', kind: 'blur', strength: 61 },
    'put the background back': { do: 'background', kind: 'original' },
    'US passport photo': { do: 'goal', name: 'us-passport' },
    'for my online shop': { do: 'goal', name: 'product' },
    'for Instagram': { do: 'goal', name: 'post' },
    'instagram story': { do: 'goal', name: 'story' },
    'square for Instagram': { do: 'size', width: 1080, height: 1080 },
    'crop to 4:5': { do: 'crop', width: 4, height: 5 },
    'crop it square': { do: 'crop', width: 1, height: 1 },
    'resize to 1,200 x 800 px': { do: 'size', width: 1200, height: 800 },
    '1600 pixels wide': { do: 'size', width: 1600 },
    'rotate to the left': { do: 'turn', way: 'left' },
    'turn it upside down': { do: 'turn', way: 'around' },
    'flip it': { do: 'mirror', axis: 'x' },
    'straighten the horizon': { do: 'straighten' },
    'cut off the black border': { do: 'trim' },
    'please fix the colors': { do: 'auto' },
    'undo': { do: 'undo' },
    'undo everything': { do: 'reset' },
    'lighter shadow': { do: 'shadow', strength: 15 },
    "it's too cold": { do: 'adjust', what: 'temp', by: 14 },
    'remove the lamp': { do: 'eraser', what: 'lamp' },
    'remove the people in the background': { do: 'eraser', what: 'people in the background' },
    'keep only the dog': { do: 'eraser', what: 'dog', keep: true },
    'add the text "Sale, and more!" at the top in red': { do: 'text', text: 'Sale, and more!', place: 'top', color: '#d64545' },
    'Write Hello World': { do: 'text', text: 'Hello World', place: 'bottom' },
  };
  for (const [typed, command] of Object.entries(understood)) test(typed, () => assert.deepEqual(only(typed), [command]));

  test('several wishes, in their order', () => {
    assert.deepEqual(one('Warmer, blur the background and then crop to 16:9. Sharper!').map(([c]) => c.do), ['adjust', 'background', 'crop', 'adjust']);
    assert.deepEqual(only('white background with a soft shadow').map(c => c.do), ['background', 'shadow']);
    assert.deepEqual(one('black and white and more contrast').map(([c]) => c.do), ['look', 'adjust']);
  });
  test('one unknown word, and nothing of that wish is done', () => {
    for (const typed of ['make the sky warmer', 'not too dark', "don't crop it", 'blur', 'make the background darker', 'add a red border', 'passport photo', 'make the car red', 'remove everything', 'undo the crop', 'keep the background white', 'add the text at the top', 'crop', 'light', 'làm ấm hơn']) {
      assert.deepEqual(only(typed), [], typed);
    }
    assert.deepEqual(parse('warmer, like a “rainy day” in May').map(w => [w.text, w.commands.length]), [['warmer', 1], ['like a "rainy day" in May', 0]]);
  });
  test('empty, strange and long input', () => {
    for (const typed of ['', ' , ;. ', '\u0001', '""', '🙂']) assert.ok(parse(typed).every(w => !w.commands.length), typed);
    const start = performance.now();
    for (const long of ['a '.repeat(150), 'remove the '.repeat(30), '"'.repeat(300), 'blur the '.repeat(33), 'write ' + 'at the top '.repeat(26), '1'.repeat(300)]) parse(long);
    assert.ok(performance.now() - start < 1000);
  });
});

describe('the answer of the model', () => {
  test('plain JSON, a list, or JSON with words around it', () => {
    for (const answer of ['{"commands":[{"do":"auto"}]}', '[{"do":"auto"}]', 'Sure!\n```json\n{"commands":[{"do":"auto"}]}\n```']) assert.deepEqual(readAnswer(answer, 'x'), [{ do: 'auto' }]);
    for (const answer of ['', 'no', '{"commands":', '{"a":1}', '{}', 'null']) assert.equal(readAnswer(answer, 'x'), null, answer);
    assert.deepEqual(readAnswer('{"commands":[]}', 'x'), []);
  });
  test('it cannot bring in words of its own', () => {
    const answer = JSON.stringify({ commands: [{ do: 'text', text: 'A poem that I wrote' }, { do: 'text', text: 'Big  sale' }, { do: 'eraser', what: 'my poem' }] });
    assert.deepEqual(JSON.parse(JSON.stringify(readAnswer(answer, 'put big sale on it, and remove the thing'))), [{ do: 'text', text: 'Big sale' }, { do: 'eraser' }]);
  });
});

describe('POST /api/photo/prompt', () => {
  const reply = (text, { ok = true, status = 200 } = {}) => async () => ({ ok, status, json: async () => (ok ? { candidates: [{ content: { parts: [{ text }] } }] } : { error: { message: 'secret detail' } }) });

  async function serve(t, options) {
    const app = express().use(express.json(), makePhotoPromptRoutes({ key: 'k', model: 'm', env: {}, log() {}, ...options }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    t.after(() => server.close());
    return async body => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/photo/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
  }

  test('sends the words and the key in a header, and gives commands', async t => {
    const calls = [];
    const post = await serve(t, { fetch: (url, init) => { calls.push({ url, init }); return reply('{"commands":[{"do":"look","name":"moody"},{"do":"rm"}]}')(); } });
    assert.deepEqual(await post({ text: ' like a rainy day ' }), { status: 200, body: { commands: [{ do: 'look', name: 'moody' }] } });
    const [{ url, init }] = calls, sent = JSON.parse(init.body);
    assert.ok(url.includes('/models/m:generateContent') && !url.includes('key'));
    assert.equal(init.headers['x-goog-api-key'], 'k');
    assert.deepEqual(sent.contents, [{ role: 'user', parts: [{ text: 'like a rainy day' }] }]);
    for (const name of NAMES) assert.ok(sent.systemInstruction.parts[0].text.includes(`"do":"${name}"`), name);
  });
  test('without a key it says so', async t => {
    const post = await serve(t, { key: '', fetch: () => assert.fail('asked') });
    const { status, body } = await post({ text: 'x' });
    assert.deepEqual([status, body.configured], [503, false]);
  });
  test('wrong input costs nothing', async t => {
    const post = await serve(t, { fetch: () => assert.fail('asked') });
    for (const text of [undefined, '', '  ', 7, ['a'], 'a'.repeat(301)]) assert.equal((await post({ text })).status, 400);
  });
  test('a limit for each visitor, and one for the day', async t => {
    const many = await serve(t, { fetch: reply('[]') }), few = await serve(t, { fetch: reply('[]'), env: { PHOTO_PROMPT_DAILY_MAX: '2' } });
    const statuses = async (post, n) => { const all = []; for (let i = 0; i < n; i++) all.push((await post({ text: 'x' })).status); return all; };
    assert.deepEqual(await statuses(many, 11), [...Array(10).fill(200), 429]);
    assert.deepEqual(await statuses(few, 3), [200, 200, 429]);
  });
  test('errors of the model are not passed on', async t => {
    for (const [fetch, status] of [[reply('', { ok: false, status: 429 }), 429], [reply('', { ok: false, status: 403 }), 500], [reply('hm'), 500], [async () => { throw new Error('secret detail'); }, 500]]) {
      const answer = await (await serve(t, { fetch }))({ text: 'x' });
      assert.equal(answer.status, status);
      assert.ok(answer.body.error && !/secret/.test(answer.body.error));
    }
  });
  test('without an answer it gives up', async () => {
    await assert.rejects(makePhotoPrompt({ key: 'k', model: 'm', log() {}, fetch: async () => ({ ok: true, json: async () => { throw new Error('cut off'); } }) })('x'), { status: 500 });
  });
});
