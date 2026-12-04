'use strict';

// Office Tools YouTube home worker. Runs on a Windows PC at the site owner's home (residential
// IP, which YouTube blocks far less than a datacenter), pulls download jobs from the VPS,
// runs yt-dlp/ffmpeg here and uploads the finished file. It never listens on a port.
//
//   node worker.js [--config <worker.json>]              run until stopped
//   node worker.js [--config <worker.json>] --self-test [--report <file.json>]
//       checks the config, the work and log folders, the tools and the key (GET ping); exit 0/1.
//       install.ps1 runs it as the service account and reads the report.
//
// Default config: %ProgramData%\OfficeToolsWorker\worker.json (lib/config.js). Exit code 2 =
// unusable config; the loop itself never exits on a job error (lib/loop.js). install.ps1 runs
// this as a Scheduled Task that restarts it if it ends.

const fs = require('fs');
const path = require('path');
const { loadConfig, defaultConfigPath } = require('./lib/config');
const { makeLog } = require('./lib/log');
const { makeClient, errorCode } = require('./lib/vps-client');
const { makeRunner } = require('./lib/runner');
const { makeUploader } = require('./lib/uploader');
const { makeWorkerLoop } = require('./lib/loop');

const VERSION = require('./package.json').version;

function parseArgs(argv) {
  const out = { config: null, selfTest: false, report: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') out.config = argv[++i];
    else if (a === '--self-test') out.selfTest = true;
    else if (a === '--report') out.report = argv[++i];
    else { out.bad = a; }
  }
  return out;
}

function writableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch { return false; }
}

async function selfTest(config, log, reportFile) {
  const checks = [];
  const add = (name, ok, detail = '') => { checks.push({ name, ok, detail }); log[ok ? 'info' : 'error'](`self-test ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`); };
  add('config', true, `VPS ${new URL(config.vpsUrl).host}`);
  add('work folder writable', writableDir(config.workDir), config.workDir);
  add('log folder writable', writableDir(config.logDir), config.logDir);
  const v = await makeRunner({ tools: config, log }).versions();
  add('yt-dlp runs', Boolean(v.ytdlp), v.ytdlp || config.ytdlp.cmd);
  if (config.ffmpeg) add('ffmpeg runs', Boolean(v.ffmpeg), v.ffmpeg || config.ffmpeg);
  if (config.deno) add('deno runs', Boolean(v.deno), v.deno || config.deno);
  try {
    const r = await makeClient({ baseUrl: config.vpsUrl, key: config.workerKey }).get('ping', { timeout: 20_000 });
    if (r.status === 200 && r.body?.ok) add('VPS accepts the key', true, `engine: ${r.body.engine}`);
    else add('VPS accepts the key', false, `HTTP ${r.status}${errorCode(r.body) ? ` ${errorCode(r.body)}` : ''}`);
  } catch (e) {
    add('VPS accepts the key', false, e.message);
  }
  const ok = checks.every(c => c.ok);
  if (reportFile) {
    try { fs.writeFileSync(reportFile, JSON.stringify({ ok, version: VERSION, tools: v, checks }, null, 2)); } catch (e) {
      log.error(`cannot write the report: ${e.code || e.message}`);
    }
  }
  return ok;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.bad) { process.stderr.write(`unknown argument: ${args.bad}\n`); process.exit(2); }
  const file = args.config || defaultConfigPath();
  const loaded = loadConfig(file);
  if (!loaded.ok) {
    process.stderr.write(`worker config: ${loaded.errors.join(' ')}\n`);
    if (args.report) { try { fs.writeFileSync(args.report, JSON.stringify({ ok: false, checks: [{ name: 'config', ok: false, detail: loaded.errors.join(' ') }] })); } catch { /* report folder unwritable */ } }
    process.exit(2);
  }
  const config = loaded.config;
  const log = makeLog({ dir: config.logDir, secrets: [config.workerKey], echo: Boolean(process.stdout.isTTY) || args.selfTest });

  if (args.selfTest) process.exit((await selfTest(config, log, args.report)) ? 0 : 1);

  process.on('uncaughtException', e => { log.error(`crash: ${e?.stack || e}`); process.exit(1); });
  process.on('unhandledRejection', e => { log.error(`crash: ${e?.stack || e}`); process.exit(1); });

  const client = makeClient({ baseUrl: config.vpsUrl, key: config.workerKey });
  const loop = makeWorkerLoop({
    config, client, log, version: VERSION,
    runner: makeRunner({ tools: config, log }),
    uploader: makeUploader({ client, log }),
  });
  let stopping = false;
  const stop = () => { if (stopping) process.exit(0); stopping = true; log.info('stopping'); loop.stop(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGBREAK', stop);
  await loop.start();
  process.exit(0);
}

main();
