'use strict';

// install.ps1 / uninstall.ps1 are never run here (they register system tasks). This test parses
// both with PowerShell's own parser, then evaluates ONLY the pure helper functions out of
// install.ps1's syntax tree (no script body runs) and checks them.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const skip = process.platform !== 'win32' ? 'Windows PowerShell only' : false;
const INSTALL = path.join(__dirname, '..', 'install.ps1');
const UNINSTALL = path.join(__dirname, '..', 'uninstall.ps1');

function ps(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const q = s => `'${s.replace(/'/g, "''")}'`;

test('both scripts parse without errors', { skip }, () => {
  for (const f of [INSTALL, UNINSTALL]) {
    const r = ps(`$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile(${q(f)},[ref]$t,[ref]$e);$e.Count`);
    assert.equal(r.out, '0', `${path.basename(f)}: ${r.err}`);
  }
});

test('the scripts are ASCII (Windows PowerShell 5.1 misreads UTF-8 without a BOM)', () => {
  const fs = require('fs');
  for (const f of [INSTALL, UNINSTALL]) assert.ok(!/[^\x00-\x7f]/.test(fs.readFileSync(f, 'utf8')), path.basename(f));
});

test('pure helpers: key, VPS URL, user-profile paths, config JSON', { skip }, () => {
  const load = `$t=$null;$e=$null;$ast=[System.Management.Automation.Language.Parser]::ParseFile(${q(INSTALL)},[ref]$t,[ref]$e);`
    + `$want=@('Test-WorkerKey','ConvertTo-VpsUrl','Test-InUserProfile','New-WorkerConfigJson');`
    + `foreach($f in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst]},$true)){ if($want -contains $f.Name){ . ([ScriptBlock]::Create($f.Extent.Text)) } };`;
  const key = 'otw_' + 'a'.repeat(43);
  const r = ps(load + [
    `Test-WorkerKey ${q(key)}`,
    `Test-WorkerKey 'otw_short'`,
    `Test-WorkerKey ${q(key.toUpperCase())}`,
    `ConvertTo-VpsUrl 'https://tools.example.com/yt-api'`,
    `ConvertTo-VpsUrl 'https://tools.example.com:8443/yt-api/'`,
    `[string](ConvertTo-VpsUrl 'http://tools.example.com/yt-api/')`,
    `[string](ConvertTo-VpsUrl 'https://u:p@tools.example.com/')`,
    `[string](ConvertTo-VpsUrl 'https://tools.example.com/?x=1')`,
    `Test-InUserProfile 'C:\\Users\\bob\\AppData\\Local\\x.exe' 'C:\\Users'`,
    `Test-InUserProfile 'C:\\Program Files\\WinGet\\Links\\yt-dlp.exe' 'C:\\Users'`,
    `(New-WorkerConfigJson @{ vpsUrl='https://t/yt-api/'; workerKey=${q(key)}; ytdlp='C:\\y.exe'; ffmpeg=$null; workDir='C:\\d\\jobs' }) -replace '\\s',''`,
  ].join(';'));
  assert.equal(r.err, '');
  const lines = r.out.split(/\r?\n/);
  assert.deepEqual(lines.slice(0, 10), [
    'True', 'False', 'False',
    'https://tools.example.com/yt-api/', 'https://tools.example.com:8443/yt-api/', '', '', '',
    'True', 'False',
  ]);
  const cfg = JSON.parse(lines.slice(10).join(''));
  assert.deepEqual(Object.keys(cfg), ['vpsUrl', 'workerKey', 'ytdlp', 'workDir']);
  assert.equal(cfg.ytdlp, 'C:\\y.exe');
});

test('owner and update-path guards: only admin owners are trusted; the update task runs only AppRoot/bin/<tool>', { skip }, () => {
  // Windows paths are joined from parts here, so no backslash has to be escaped in this file.
  const win = (...parts) => parts.join(String.fromCharCode(92));
  const bin = win('C:', 'PF', 'OTW', 'bin');
  const load = `$t=$null;$e=$null;$ast=[System.Management.Automation.Language.Parser]::ParseFile(${q(INSTALL)},[ref]$t,[ref]$e);`
    + `$want=@('Test-TrustedOwnerSid','Test-ToolPathAllowed','Invoke-ToolUpdate');`
    + `foreach($f in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst]},$true)){ if($want -contains $f.Name){ . ([ScriptBlock]::Create($f.Extent.Text)) } };`
    + `$AppRoot=${q(win('C:', 'PF', 'OTW'))};$UpdatableTools=@('yt-dlp.exe','deno.exe');`;
  const outside = win('C:', 'tools', 'yt-dlp.exe');
  const r = ps(load + [
    `Test-TrustedOwnerSid 'S-1-5-18'`,
    `Test-TrustedOwnerSid 'S-1-5-32-544'`,
    `Test-TrustedOwnerSid 'S-1-5-21-1-2-3-1001'`,
    `Test-ToolPathAllowed ${q(win(bin, 'yt-dlp.exe'))} ${q(bin)} $UpdatableTools`,
    `Test-ToolPathAllowed ${q(win('c:', 'pf', 'otw', 'BIN', 'Deno.exe'))} ${q(bin)} $UpdatableTools`,
    `Test-ToolPathAllowed ${q(win('C:', 'Users', 'bob', 'AppData', 'Local', 'yt-dlp.exe'))} ${q(bin)} $UpdatableTools`,
    `Test-ToolPathAllowed ${q(outside)} ${q(bin)} $UpdatableTools`,
    `Test-ToolPathAllowed ${q(win(bin, '..', 'bin', 'yt-dlp.exe'))} ${q(bin)} $UpdatableTools`,
    `Test-ToolPathAllowed ${q(win(bin, 'node.exe'))} ${q(bin)} $UpdatableTools`,
    `Test-ToolPathAllowed 'yt-dlp.exe' ${q(bin)} $UpdatableTools`,
    `$l=New-Object System.Collections.Generic.List[string]; Invoke-ToolUpdate $l ${q(outside)} @('-U'); $l[0]`,
  ].join(';'));
  assert.equal(r.err, '');
  const lines = r.out.split(/\r?\n/);
  assert.deepEqual(lines.slice(0, 10), ['True', 'True', 'False', 'True', 'True', 'False', 'False', 'False', 'False', 'False']);
  assert.ok(lines[10].startsWith(`refused to run ${outside}`), lines[10]);
});

test('the update runs native tools under ErrorActionPreference Continue and logs their exit code (PowerShell 5.1 stderr)', () => {
  const fs = require('fs');
  const src = fs.readFileSync(INSTALL, 'utf8');
  const fn = src.match(/function Invoke-ToolUpdate[\s\S]*?\n}\n/)[0];
  const cont = fn.indexOf("$ErrorActionPreference = 'Continue'");
  const call = fn.indexOf('& $Path @ToolArgs 2>&1');
  assert.ok(cont > 0 && call > cont, 'Continue is set before the redirected native call');
  assert.match(fn, /\$code = \$LASTEXITCODE/);
  assert.match(fn, /finally \{ \$ErrorActionPreference = \$eap \}/);
  const outside = src.replace(fn, '');
  assert.ok(!/&\s*\$cfg\.\w+[^\n]*2>&1/.test(outside), 'no other native call combines 2>&1 with Stop');
  assert.match(src, /function Invoke-UpdateTools[\s\S]*?Join-Path \$AppRoot 'logs'/, 'the update log is in the admin-only AppRoot');
});

test('ownership is taken over on every install: setowner Administrators, then the grants, then children reset', () => {
  const fs = require('fs');
  const src = fs.readFileSync(INSTALL, 'utf8');
  const fn = src.match(/function Reset-RootAcls[\s\S]*?\n}\n/)[0];
  const own = fn.indexOf("'/setowner', \"*$SidAdmins\", '/T'");
  const grant = fn.indexOf("'/inheritance:r', '/grant:r'");
  const reset = fn.indexOf("'/reset', '/T'");
  assert.ok(own > 0 && grant > own && reset > grant, 'owner first, then the root grants, then the children inherit them');
  assert.match(src, /Reset-RootAcls \$InstallRoot \$workerSid|Reset-RootAcls \$InstallRoot \$WorkerSid/);
  assert.match(src, /Reset-RootAcls \$AppRoot \$WorkerSid/);
  assert.ok(!/Get-ServiceToolPath/.test(src), 'every tool goes through Copy-ToolToBin');
  for (const t of ['$node = Copy-ToolToBin', '$ytdlp = Copy-ToolToBin', '$ffmpeg = Copy-ToolToBin', '$deno = Copy-ToolToBin']) assert.ok(src.includes(t), t);
});
