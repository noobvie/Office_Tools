// Admin shell: hash router, navigation and the session clock.
//
// Session: the server ends a session after 30 min without the operator doing anything
// (js/api.js explains which requests count). This file
//   - polls /auth/me every 30 s with X-OT-Poll: 1, which never extends the session, to
//     learn the time left;
//   - warns when 5 min are left, i.e. after 25 idle minutes, with a "Stay signed in" button;
//   - turns a real click or key press into one ordinary /auth/me request (at most one per
//     2 min), so working in the page keeps the session alive and walking away does not.
// Page modules (pages/<name>.js) export render(root, ctx) → optional cleanup function.

import { api, nextTheme, currentTheme, THEME_LABELS, LOGIN_URL } from './api.js';
import { h, fill, fmtSpan } from './ui.js';

const POLL_MS = 30_000;
const WARN_MS = 5 * 60_000;
const ACTIVITY_MS = 2 * 60_000;

const PAGES = [
  { key: 'dashboard', title: 'Dashboard', load: () => import('./pages/dashboard.js') },
  { key: 'tools', title: 'Tools', load: () => import('./pages/tools.js') },
  { key: 'reviews', title: 'Reviews', load: () => import('./pages/reviews.js') },
  { key: 'bans', title: 'Bans', load: () => import('./pages/bans.js') },
  { key: 'feedback', title: 'Feedback', load: () => import('./pages/feedback.js') },
  { key: 'shares', title: 'Shares', load: () => import('./pages/shares.js') },
  { key: 'youtube', title: 'YouTube', load: () => import('./pages/youtube.js') },
  { key: 'settings', title: 'Settings', load: () => import('./pages/settings.js') },
  { key: 'audit', title: 'Audit log', load: () => import('./pages/audit.js') },
];

const $ = id => document.getElementById(id);
let deadline = 0;               // Date.now() when the session ends, per the server
let lastUserPing = 0;
let cleanup = null;
let navToken = 0;

// ---- session clock ----
function applyMe(r) {
  if (!r.ok) return false;
  deadline = Date.now() + Number(r.data.remainingMs || 0);
  const who = $('who');
  who.textContent = `${r.data.ip || ''} · ${r.data.via === 'cidr' ? 'trusted network' : 'country'}`;
  return true;
}

async function refresh({ userAction }) {
  const r = await api('/auth/me', { poll: !userAction });
  if (userAction) lastUserPing = Date.now();
  applyMe(r);
}

function paintBanner() {
  const left = deadline - Date.now();
  const banner = $('sessionNotice');
  if (deadline && left <= 0) { location.replace(LOGIN_URL); return; }
  if (!deadline || left > WARN_MS) { banner.hidden = true; return; }
  fill(banner,
    h('span', null, 'Your session ends in ', h('strong', null, fmtSpan(left)), '.'),
    h('button', { class: 'btn btn-sm btn-primary', type: 'button', onclick: () => refresh({ userAction: true }) }, 'Stay signed in'));
  banner.hidden = false;
}

function noteActivity() {
  if (Date.now() - lastUserPing > ACTIVITY_MS) refresh({ userAction: true });
}

// ---- navigation ----
function pageFromHash() {
  const key = (location.hash.match(/^#\/([a-z]+)/) || [])[1];
  return PAGES.find(p => p.key === key) || PAGES[0];
}

function paintNav(active) {
  fill($('nav'),
    h('div', { class: 'ota-nav-title' }, 'Manage'),
    PAGES.map(p => h('a', { href: `#/${p.key}`, class: p.key === active.key ? 'active' : '' }, p.title)));
}

async function show() {
  const page = pageFromHash();
  const mine = ++navToken;
  if (typeof cleanup === 'function') { try { cleanup(); } catch { /* the page is going away */ } }
  cleanup = null;
  paintNav(page);
  document.title = `${page.title} — Admin — Office Tools`;
  const view = $('view');
  fill(view, h('p', { class: 'ota-count' }, 'Loading…'));
  let mod;
  try { mod = await page.load(); } catch { fill(view, h('div', { class: 'ota-msg err' }, 'This page could not be loaded.')); return; }
  if (mine !== navToken) return;
  fill(view);
  cleanup = await mod.render(view, { api });
}

async function signOut() {
  await api('/auth/logout', { method: 'POST', redirectOnSession: false });
  location.replace(LOGIN_URL);
}

function paintTheme() { $('themeBtn').textContent = THEME_LABELS[currentTheme()]; }

async function main() {
  $('themeBtn').addEventListener('click', () => { nextTheme(); paintTheme(); });
  $('logoutBtn').addEventListener('click', signOut);
  paintTheme();
  const me = await api('/auth/me');          // opening the page is the operator acting
  lastUserPing = Date.now();
  if (!applyMe(me)) {
    if (me.status === 0) fill($('view'), h('div', { class: 'ota-msg err' }, 'Cannot reach the admin server.'));
    return;
  }
  setInterval(() => { refresh({ userAction: false }); }, POLL_MS);
  setInterval(paintBanner, 1000);
  document.addEventListener('pointerdown', noteActivity, { passive: true });
  document.addEventListener('keydown', noteActivity, { passive: true });
  window.addEventListener('hashchange', show);
  show();
}

main();
