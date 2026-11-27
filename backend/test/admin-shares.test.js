'use strict';

// Admin share takedown: lookup by code / link / report text returns METADATA ONLY, a takedown
// deletes the row and the uploaded file (never a path outside the uploads directory), the public
// routes' data disappears, and each takedown is audited. Real admin app on an in-memory database
// with the legacy share tables created the way office-tools-server.js creates them.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { setupAdmin } = require('./helpers/admin-harness');
const { makeShares } = require('../admin/lib/shares-moderation');

const SECRET_PASTE = 'TOP-SECRET-PASTE-BODY-<script>alert(1)</script>';
const SECRET_FILE = 'TOP-SECRET-FILE-BYTES';

describe('admin shares', () => {
  let ctx, dir, uploads, outside;
  const files = {};
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ot-shares-'));
    uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads);
    outside = path.join(dir, 'outside.bin');
    fs.writeFileSync(outside, 'must survive');
    ctx = await setupAdmin({ toolsExtra: { uploadsDir: uploads } });
    ctx.db.exec(`
      CREATE TABLE short_urls (code TEXT PRIMARY KEY, long_url TEXT NOT NULL, expires TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')));
      CREATE TABLE pastes (id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, title TEXT DEFAULT '', content TEXT NOT NULL, syntax TEXT DEFAULT 'plain', expires TEXT DEFAULT '', burn_after_read INTEGER DEFAULT 0, created TEXT DEFAULT (datetime('now')));
      CREATE TABLE file_shares (id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, original_name TEXT DEFAULT '', file_size INTEGER DEFAULT 0, file_path TEXT NOT NULL, expires TEXT DEFAULT '', created TEXT DEFAULT (datetime('now')));`);
    for (const n of ['f1', 'f2', 'f3']) { files[n] = path.join(uploads, `${n}.bin`); fs.writeFileSync(files[n], SECRET_FILE); }
    ctx.db.prepare('INSERT INTO short_urls (code, long_url, created) VALUES (?, ?, ?)').run('phish-1', 'https://evil.example/login?x=1', '2026-11-20 10:00:00');
    ctx.db.prepare('INSERT INTO pastes (id, code, title, content, syntax, burn_after_read, created) VALUES (?, ?, ?, ?, ?, ?, ?)').run('p1', 'AbCd1234', 'My paste', SECRET_PASTE, 'html', 1, '2026-11-21 10:00:00');
    const ins = ctx.db.prepare('INSERT INTO file_shares (id, code, original_name, file_size, file_path, expires, created) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run('s1', 'File0001', 'invoice.pdf.exe', 21, files.f1, '2099-01-01 00:00:00Z', '2026-11-21 11:00:00');
    ins.run('s2', 'File0002', 'gone.bin', 21, path.join(uploads, 'missing.bin'), '2099-01-01 00:00:00Z', '2026-11-21 11:00:00');
    ins.run('s3', 'File0003', 'sneaky', 12, outside, '2099-01-01 00:00:00Z', '2026-11-21 11:00:00');
    ins.run('s4', 'File0004', 'old.bin', 21, files.f3, '2000-01-01 00:00:00Z', '2026-11-21 11:00:00');
    ctx.db.prepare('INSERT INTO feedback (id, page, message, ip) VALUES (?, ?, ?, ?)').run('fb1', '/tools/file-share/', 'Report abuse: file File0001 - what is wrong with it: malware', '198.51.100.7');
  });
  after(async () => { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const look = q => ctx.req('GET', `/shares?q=${encodeURIComponent(q)}`);
  const down = (kind, code, extra = {}) => ctx.req('POST', '/shares/takedown', { body: { kind, code, ...extra } });
  const audits = () => ctx.db.prepare("SELECT * FROM admin_audit WHERE action = 'share.takedown' ORDER BY id").all();
  const tomb = () => ctx.db.prepare('SELECT kind, code FROM share_takedowns ORDER BY ts, kind, code').all().map(r => ({ ...r }));

  test('every route needs a session and the CSRF header', async () => {
    assert.equal((await ctx.req('GET', '/shares?q=AbCd1234', { cookie: null })).status, 401);
    assert.equal((await ctx.req('POST', '/shares/takedown', { body: { kind: 'paste', code: 'AbCd1234' }, cookie: null })).status, 401);
    assert.equal((await ctx.req('POST', '/shares/takedown', { body: { kind: 'paste', code: 'AbCd1234' }, headers: { 'x-ot-admin': null } })).status, 403);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM pastes').get().n, 1);
  });

  test('a lookup shows metadata only: no paste text, no file bytes, the target as plain text', async () => {
    const paste = await look('AbCd1234');
    assert.equal(paste.status, 200);
    assert.equal(paste.json.matches.length, 1);
    assert.deepEqual({ ...paste.json.matches[0], created: undefined }, { kind: 'paste', code: 'AbCd1234', created: undefined, expires: null, expired: false, title: 'My paste', syntax: 'html', chars: SECRET_PASTE.length, burnAfterRead: true });
    const file = (await look('File0001')).json;
    assert.equal(file.matches[0].name, 'invoice.pdf.exe');
    assert.equal(file.matches[0].onDisk, true);
    assert.equal(file.matches[0].diskBytes, SECRET_FILE.length);
    assert.equal(file.matches[0].bytes, 21);
    const short = (await look('phish-1')).json.matches[0];
    assert.equal(short.target, 'https://evil.example/login?x=1');
    for (const r of [paste, await look('File0001'), await look('phish-1')]) {
      assert.ok(!r.text.includes('TOP-SECRET'), 'content never leaves the server');
      assert.ok(!r.text.includes(uploads) && !r.text.includes('file_path'), 'no server path either');
    }
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM pastes').get().n, 1, 'looking up a burn-after-read paste does not burn it');
  });

  test('the code can be given as a share link or as the text of a report; reports that mention it come back', async () => {
    for (const q of ['https://tools.grin.money/tools/file-share/?id=File0001', 'tools.grin.money/tools/file-share/?id=File0001', 'https://tools.grin.money/s/#phish-1', 'https://tools.grin.money/s/?c=phish-1', 'https://tools.grin.money/tools/url-shortener/?report=phish-1']) {
      const r = await look(q);
      assert.equal(r.status, 200, q);
      assert.equal(r.json.matches.length, 1, q);
    }
    assert.equal((await look('https://tools.grin.money/s/phish-1')).json.matches[0].kind, 'short');
    const fromReport = (await look('Report abuse: file File0001 - what is wrong with it: malware')).json;
    assert.equal(fromReport.code, 'File0001');
    assert.equal(fromReport.reports.length, 1);
    assert.equal(fromReport.reports[0].read, false);
    for (const bad of ['', '   ', 'ab', 'has space', 'x'.repeat(21), 'https://example.com/', '../../etc/passwd']) {
      const r = await look(bad);
      assert.deepEqual([r.status, r.json.error], [400, 'bad_code'], JSON.stringify(bad));
    }
  });

  test('an unknown code is a 200 with no matches; a wildcard is refused', async () => {
    assert.deepEqual((await look('Nope1234')).json.matches, []);
    assert.equal((await look('File%')).status, 400, 'a wildcard is not a share code, so it never reaches the LIKE in the reports search');
  });

  test('taking down a file deletes the row and the file, and audits metadata (not content)', async () => {
    const r = await down('file', 'File0001', { reason: 'malware, reported by a visitor' });
    assert.deepEqual([r.status, r.json.ok, r.json.fileRemoved], [200, true, true]);
    assert.equal(fs.existsSync(files.f1), false);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM file_shares WHERE code = 'File0001'").get().n, 0);
    assert.deepEqual((await look('File0001')).json.matches, []);
    const a = audits().at(-1);
    assert.equal(a.target, 'file:File0001');
    assert.equal(JSON.parse(a.before_json).name, 'invoice.pdf.exe');
    assert.equal(JSON.parse(a.after_json).reason, 'malware, reported by a visitor');
    assert.ok(!a.before_json.includes('TOP-SECRET'));
    assert.equal((await down('file', 'File0001')).status, 404, 'a second takedown finds nothing');
    assert.deepEqual(tomb(), [{ kind: 'file', code: 'File0001' }], 'the code is recorded so it cannot be registered again');
    assert.deepEqual(fs.readdirSync(uploads).filter(n => n.endsWith('.takedown')), [], 'no set-aside file is left behind');
  });

  test('a file that is already gone is fine; a path outside the uploads directory is never touched', async () => {
    const gone = await down('file', 'File0002');
    assert.deepEqual([gone.status, gone.json.fileRemoved], [200, false]);
    const sneaky = await down('file', 'File0003');
    assert.deepEqual([sneaky.status, sneaky.json.fileRemoved], [200, false]);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'must survive');
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM file_shares WHERE code IN ('File0002', 'File0003')").get().n, 0);
  });

  test('taking down a paste and a short URL deletes the row, with no content in the audit row', async () => {
    assert.equal((await down('paste', 'AbCd1234')).status, 200);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM pastes').get().n, 0);
    assert.equal((await down('short', 'phish-1')).status, 200);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM short_urls').get().n, 0);
    const all = audits().map(a => a.before_json + a.after_json).join('');
    assert.ok(!all.includes('TOP-SECRET') && !all.includes('<script>'));
    assert.ok(audits().some(a => a.target === 'short:phish-1' && JSON.parse(a.before_json).target === 'https://evil.example/login?x=1'));
    const codes = tomb().map(t => `${t.kind}:${t.code}`);
    assert.ok(codes.includes('paste:AbCd1234') && codes.includes('short:phish-1'), 'every kind leaves a tombstone');
  });

  test('the file is only set aside inside the transaction: a failing audit row puts everything back, a good takedown deletes it after the commit', async () => {
    const keep = path.join(uploads, 'keep.bin');
    fs.writeFileSync(keep, SECRET_FILE);
    ctx.db.prepare('INSERT INTO file_shares (id, code, original_name, file_size, file_path, expires) VALUES (?, ?, ?, ?, ?, ?)').run('s7', 'File0007', 'keep', 21, keep, '2099-01-01 00:00:00Z');
    const tombs = () => tomb().length;
    const before = [audits().length, tombs()];
    ctx.db.exec("CREATE TRIGGER fail_share_audit BEFORE INSERT ON admin_audit WHEN NEW.action = 'share.takedown' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;");
    try {
      const r = await down('file', 'File0007');
      assert.equal(r.status, 500, 'a failed audit insert is a failed takedown');
      assert.equal(fs.existsSync(keep), true, 'the file is back where the row says it is');
      assert.deepEqual(fs.readdirSync(uploads).filter(n => n.endsWith('.takedown')), []);
      assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM file_shares WHERE code = 'File0007'").get().n, 1, 'the row is back');
      assert.deepEqual([audits().length, tombs()], before, 'no audit row, no tombstone');
    } finally {
      ctx.db.exec('DROP TRIGGER fail_share_audit');
    }
    const ok = await down('file', 'File0007');
    assert.deepEqual([ok.status, ok.json.fileRemoved, ok.json.leftover], [200, true, undefined]);
    assert.equal(fs.existsSync(keep), false);
    assert.deepEqual(fs.readdirSync(uploads).filter(n => n.endsWith('.takedown')), []);
    assert.equal(tombs(), before[1] + 1);
  });

  test('finish() reports a set-aside file that cannot be deleted instead of claiming it is gone', () => {
    const sh = makeShares(ctx.db, { uploadsDir: uploads });
    assert.equal(sh.finish({ before: { kind: 'file' }, moved: { from: 'x', to: path.join(uploads, 'does-not-exist.takedown') } }), false);
    assert.equal(sh.finish({ before: { kind: 'file' }, moved: null }), false, 'no file was there');
    assert.equal(sh.finish({ before: { kind: 'paste' }, moved: null }), null, 'not a file share');
    assert.doesNotThrow(() => sh.restore(null));
  });

  test('a kind that does not match the code is a 404, and bad input is a 400 that changes nothing', async () => {
    assert.equal((await down('paste', 'File0004')).status, 404);
    for (const body of [{ kind: 'file', code: '../x' }, { kind: 'zip', code: 'File0004' }, { kind: 'file' }, { kind: 'file', code: 'File0004', reason: 'x'.repeat(201) }, {}]) {
      assert.equal((await ctx.req('POST', '/shares/takedown', { body })).status, 400, JSON.stringify(body).slice(0, 50));
    }
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM file_shares WHERE code = 'File0004'").get().n, 1);
    assert.equal(fs.existsSync(files.f3), true);
  });

  test('a file that cannot be set aside aborts the takedown and the row stays', async () => {
    const stuck = path.join(uploads, 'stuck.bin');
    fs.writeFileSync(stuck, SECRET_FILE);
    fs.mkdirSync(`${stuck}.takedown`);
    fs.writeFileSync(path.join(`${stuck}.takedown`, 'occupied'), 'x');
    ctx.db.prepare('INSERT INTO file_shares (id, code, original_name, file_size, file_path, expires) VALUES (?, ?, ?, ?, ?, ?)').run('s9', 'File0009', 'stuck', 1, stuck, '2099-01-01 00:00:00Z');
    const before = audits().length;
    const r = await down('file', 'File0009');
    assert.deepEqual([r.status, r.json.error], [500, 'file_delete_failed']);
    assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM file_shares WHERE code = 'File0009'").get().n, 1, 'rolled back');
    assert.equal(audits().length, before, 'no audit row for a takedown that did not happen');
    assert.equal(fs.existsSync(stuck), true, 'the file is untouched');
    assert.equal(tomb().some(t => t.code === 'File0009'), false, 'no tombstone either');
  });
});

describe('parseCode', () => {
  const sh = makeShares(new (require('node:sqlite').DatabaseSync)(':memory:'));
  test('reads codes from every link shape and refuses the rest', () => {
    for (const [q, want] of [['AbCd1234', 'AbCd1234'], ['  AbCd1234 ', 'AbCd1234'], ['https://x.test/tools/pastebin/?id=AbCd1234', 'AbCd1234'], ['https://x.test/s/#AbCd1234', 'AbCd1234'],
      ['x.test/s/AbCd1234', 'AbCd1234'], ['javascript:alert(1)', null], ['https://x.test/?id=a%00b', null], [null, null], [42, null], ['https://x.test/s/#%E0%A4%A', null]]) {
      assert.equal(sh.parseCode(q), want, String(q));
    }
  });
});
