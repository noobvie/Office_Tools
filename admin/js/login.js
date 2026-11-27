// The sign-in form. Order of events:
//   1. fetch a bot-guard challenge (the signed stamp + a proof-of-work or a Turnstile widget);
//   2. solve it while the operator types (the proof of work runs in js/pow-worker.js);
//   3. post password + stamp + solution once the server's minimum fill time has passed;
//   4. whatever the answer, the challenge is spent: fetch a new one.
// The honeypot input stays empty for a person; the server refuses a filled one.

import { api, errorText, nextTheme, currentTheme, THEME_LABELS } from './api.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const REFRESH_MS = 4 * 60_000;       // a pow token lives 5 min; renew before it dies
const FILL_MARGIN_MS = 150;

let challenge = null;                // the server's answer + when it arrived
let solved = null;                   // Promise of the provider's body fields
let worker = null;
let busy = false;
let refreshTimer = null;

function setStatus(text) { $('status').textContent = text; }
function showError(text) { const e = $('error'); e.textContent = text; e.hidden = !text; }
function stopWorker() { if (worker) { worker.terminate(); worker = null; } }

function solvePow(ch) {
  return new Promise((resolve, reject) => {
    const { token, bits } = ch.challenge;
    try { worker = new Worker(new URL('./pow-worker.js', import.meta.url)); } catch (e) { reject(e); return; }
    worker.onmessage = e => {
      if (e.data.solution) resolve({ pow_token: token, pow_solution: e.data.solution });
      else if (e.data.error) reject(new Error(e.data.error));
      else if (e.data.progress) setStatus(`Security check running… ${Math.round(e.data.progress / 1000)}k tries`);
    };
    worker.onerror = () => reject(new Error('worker'));
    worker.postMessage({ token, bits });
  });
}

function solveTurnstile(ch) {
  return new Promise((resolve, reject) => {
    const mount = () => window.turnstile.render('#turnstile', {
      sitekey: ch.challenge.siteKey,
      callback: t => resolve({ 'cf-turnstile-response': t }),
      'error-callback': () => reject(new Error('turnstile')),
    });
    if (window.turnstile) { mount(); return; }
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = mount;
    s.onerror = () => reject(new Error('turnstile load'));
    document.head.appendChild(s);
  });
}

async function startChallenge() {
  clearTimeout(refreshTimer);
  stopWorker();
  $('turnstile').replaceChildren();
  $('submit').disabled = true;
  solved = null;
  setStatus('Preparing the security check…');
  const r = await api('/auth/challenge', { redirectOnSession: false });
  if (!r.ok) { setStatus(''); showError(errorText(r)); return; }
  const ch = r.data;
  challenge = { ...ch, at: performance.now() };
  const mine = ch.provider === 'turnstile' ? solveTurnstile(ch) : solvePow(ch);
  solved = mine;
  try {
    await mine;
  } catch {
    if (solved !== mine) return;
    setStatus('');
    showError('Your browser could not complete the security check. Reload the page to try again.');
    return;
  }
  if (solved !== mine) return;
  stopWorker();
  setStatus('Ready.');
  if (!busy) $('submit').disabled = false;
  refreshTimer = setTimeout(() => { if (!busy) startChallenge(); }, REFRESH_MS);
}

function lockedText(d) {
  const mins = Math.max(1, Math.ceil((Number(d.retryAfterMs) || 60_000) / 60_000));
  return `Too many attempts from this address. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`;
}

async function submit(ev) {
  ev.preventDefault();
  if (busy || !solved || !challenge) return;
  const password = $('password').value;
  if (!password) { showError('Enter the password.'); return; }
  busy = true;
  showError('');
  $('submit').disabled = true;

  let fields;
  try { fields = await solved; } catch { busy = false; return; }
  const wait = challenge.minFillMs + FILL_MARGIN_MS - (performance.now() - challenge.at);
  if (wait > 0) { setStatus('Checking…'); await sleep(wait); }

  const body = { password, bg_stamp: challenge.stamp, [challenge.honeypot]: $('website').value, ...fields };
  const r = await api('/auth/login', { method: 'POST', body, redirectOnSession: false });
  if (r.ok) {
    $('password').value = '';
    location.replace('index.html');
    return;
  }
  const d = r.data;
  if (d.error === 'invalid') showError('Wrong password.');
  else if (d.error === 'locked') showError(lockedText(d));
  else if (d.error === 'bot_check') showError('The security check expired or failed. Please try again.');
  else showError(errorText(r));
  busy = false;
  $('password').focus();
  await startChallenge();
}

function paintThemeButton() { $('themeBtn').textContent = THEME_LABELS[currentTheme()]; }

$('loginForm').addEventListener('submit', submit);
$('themeBtn').addEventListener('click', () => { nextTheme(); paintThemeButton(); });
paintThemeButton();
startChallenge();
