'use strict';

// Bot settings saved in the ADMIN process must reach the PUBLIC process. They share one
// SQLite file, each process holding its own connection; the public side reads the provider
// and difficulty rows on every request (lib/bot-guard/settings-read.js, no cache). This runs
// the real admin app on one connection and the real public reviews router on a second one.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { setupAdmin } = require('./helpers/admin-harness');
const { solve } = require('../lib/bot-guard/pow');

describe('admin bot settings reach the public API process', () => {
  let ctx, dir;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-bot-sync-'));
    ctx = await setupAdmin({ dbFile: path.join(dir, 'tools.db'), turnstile: { name: 'turnstile', issue: () => ({ siteKey: 'site-key-not-secret' }), verify: async () => 'ok' } });
  });
  after(async () => { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const challenge = async () => (await ctx.pub('GET', '/api/bot/challenge?surface=reviews')).json;
  const putBot = body => ctx.req('PUT', '/settings/bot', { body });

  test('two separate connections to one file', () => {
    assert.notEqual(ctx.db, ctx.pubDb);
    assert.equal(ctx.pubDb.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  });

  test('a provider saved by the admin is the provider of the very next public challenge', async () => {
    assert.equal((await challenge()).provider, 'pow');
    assert.equal((await putBot({ providers: { reviews: 'turnstile' } })).status, 200);
    const c = await challenge();
    assert.equal(c.provider, 'turnstile');
    assert.deepEqual(Object.keys(c.challenge), ['siteKey']);
    assert.equal((await putBot({ providers: { reviews: 'pow' } })).status, 200);
    assert.equal((await challenge()).provider, 'pow');
  });

  test('a row written behind the admin (the break-glass CLI does this) is read as well', async () => {
    ctx.db.prepare("INSERT INTO admin_settings (key, value_json) VALUES ('bot_providers', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
      .run(JSON.stringify({ reviews: 'turnstile' }));
    assert.equal((await challenge()).provider, 'turnstile');
    ctx.db.prepare("UPDATE admin_settings SET value_json = '{not json' WHERE key = 'bot_providers'").run();
    assert.equal((await challenge()).provider, 'pow', 'a garbled row is the default provider, never no check');
    assert.equal((await putBot({ providers: { reviews: 'pow' } })).status, 200);
  });

  test('a raised difficulty applies to new challenges at once and voids the ones still on screen', async () => {
    assert.equal((await putBot({ powBits: 8 })).status, 200);
    const old = await challenge();
    assert.equal(old.challenge.bits, 8);
    const oldFields = { bg_stamp: old.stamp, pow_token: old.challenge.token, pow_solution: solve(old.challenge.token, 8) };

    assert.equal((await putBot({ powBits: 12 })).status, 200);
    const fresh = await challenge();
    assert.equal(fresh.challenge.bits, 12);

    ctx.clock.t += 3100;
    const body = { stars: 5, comment: 'A rather helpful tool, thank you.', nickname: 'Sync', browserToken: 'sync-token-sync-token-sync-token', ...oldFields };
    const refused = await ctx.pub('POST', '/api/reviews/alpha', { ip: '198.51.100.77', body });
    assert.deepEqual([refused.status, refused.json.error, refused.json.reason], [400, 'bot_check', 'weak']);

    const okFields = { bg_stamp: fresh.stamp, pow_token: fresh.challenge.token, pow_solution: solve(fresh.challenge.token, 12) };
    const accepted = await ctx.pub('POST', '/api/reviews/alpha', { ip: '198.51.100.77', body: { ...body, ...okFields } });
    assert.equal(accepted.status, 200, accepted.text);
    assert.equal((await putBot({ powBits: 8 })).status, 200);
  });
});
