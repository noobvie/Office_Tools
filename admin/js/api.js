// The admin UI's one door to the admin API (nginx: /tools-admin-api/, prefix stripped).
//
// Every request carries X-OT-Admin: 1, GETs included: the server counts a request as the
// operator doing something (and extends the idle timeout) only with that header, and
// timer-driven requests add X-OT-Poll: 1 so they never keep a session alive by themselves.
// Bodies are JSON. A 401 {error:'session'} sends the browser to the login page.

export const BASE = '/tools-admin-api';
export const LOGIN_URL = 'login.html';

/**
 * @returns {Promise<{ok:boolean, status:number, data:object}>}  never rejects: a network
 *   failure is {ok:false, status:0, data:{error:'network'}}; `data` is {} for a non-JSON body.
 */
export async function api(path, { method = 'GET', body, poll = false, redirectOnSession = true } = {}) {
  const headers = { 'X-OT-Admin': '1' };
  if (poll) headers['X-OT-Poll'] = '1';
  const init = { method, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(BASE + path, init);
  } catch {
    return { ok: false, status: 0, data: { error: 'network' } };
  }
  let data = {};
  try { data = await res.json(); } catch { /* 204, or not JSON */ }
  if (data === null || typeof data !== 'object') data = {};
  if (res.status === 401 && data.error === 'session' && redirectOnSession) location.replace(LOGIN_URL);
  return { ok: res.ok, status: res.status, data };
}

/** A short operator-facing sentence for a failed call. */
export function errorText(r) {
  const d = r.data || {};
  if (r.status === 0) return 'Cannot reach the admin server.';
  if (typeof d.detail === 'string' && d.detail) return d.detail;
  if (d.error === 'locked') return 'Too many attempts. Try again later.';
  if (d.error === 'csrf') return 'The request was refused (CSRF check). Reload the page.';
  return `Request failed (${r.status}${d.error ? `: ${d.error}` : ''}).`;
}

// ---- theme: the site's four themes, same storage key as the public pages ----
export const THEMES = ['light', 'dark', 'matrix', 'anime'];
export const THEME_LABELS = { light: 'Light', dark: 'Dark', matrix: 'Matrix', anime: 'Anime' };

export function currentTheme() {
  const t = document.documentElement.getAttribute('data-theme');
  return THEMES.includes(t) ? t : 'matrix';
}

export function nextTheme() {
  const t = THEMES[(THEMES.indexOf(currentTheme()) + 1) % THEMES.length];
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('ot-theme', t); } catch { /* storage blocked: applies for this page only */ }
  return t;
}
