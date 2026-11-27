// Dashboard: the numbers worth a glance (totals, 30-day views per tool, ratings, what is waiting
// for you, tools that are not live, disk) and the health card. Read-only: it changes nothing and
// restarts nothing. The health probes refresh on a timer (X-OT-Poll, so they never keep the
// session alive) and on the Refresh button, which skips the server's 15 s cache.

import { api, errorText } from '../api.js';
import { h, fill, fmtTime, fmtNum, fmtBytes } from '../ui.js';

const HEALTH_POLL_MS = 60_000;
const BLOCKS = '▁▂▃▄▅▆▇█';
const STATE_PILL = { ok: 'pill pill-live', warn: 'pill pill-maintenance', down: 'pill pill-retired', off: 'pill pill-hidden' };
const STATE_WORD = { ok: 'OK', warn: 'Check', down: 'Down', off: 'Not set up' };
const STAR = n => '★'.repeat(n) + '☆'.repeat(5 - n);

/** A text sparkline: one block per day, scaled to the series' own maximum (0 stays the lowest block). */
export function spark(values) {
  const max = Math.max(1, ...values);
  return values.map(v => BLOCKS[v <= 0 ? 0 : Math.min(7, Math.ceil((v / max) * 7))]).join('');
}

const stat = (label, value, href) => {
  const body = [h('b', null, value), h('span', null, label)];
  return href ? h('a', { class: 'ad-stat', href }, body) : h('div', { class: 'ad-stat' }, body);
};
const card = (title, ...kids) => h('section', { class: 'ad-card ad-wide' }, h('h2', null, title), kids);
const table = (heads, rows, empty) => rows.length
  ? h('div', { class: 'ad-table-wrap' }, h('table', { class: 'ad-table' }, h('thead', null, h('tr', null, heads.map(c => h('th', null, c)))), h('tbody', null, rows)))
  : h('div', { class: 'ad-empty' }, empty);
const td = (label, ...kids) => h('td', { 'data-label': label }, h('div', null, ...kids));

export async function render(root) {
  const flash = h('div');
  const tiles = h('div', { class: 'ad-stats' });
  const healthBody = h('div');
  const healthStamp = h('span', { class: 'ad-count' });
  const refresh = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => loadHealth(true) }, 'Refresh');
  const sections = h('div');
  root.append(h('h1', null, 'Dashboard'), flash, tiles,
    card('Health', h('div', { class: 'ad-toolbar' }, refresh, healthStamp), healthBody),
    sections);

  async function loadHealth(userAction) {
    refresh.disabled = true;
    const r = await api(`/dashboard/health${userAction ? '?fresh=1' : ''}`, { poll: !userAction });
    refresh.disabled = false;
    if (!r.ok) { fill(healthBody, h('div', { class: 'ad-msg err' }, errorText(r))); return; }
    healthStamp.textContent = `checked ${fmtTime(r.data.checkedAt)}`;
    fill(healthBody, r.data.items.map(i => h('div', { class: 'ad-health' },
      h('span', { class: STATE_PILL[i.state] || 'pill' }, STATE_WORD[i.state] || i.state),
      h('strong', null, i.label), h('span', { class: 'ad-sub' }, i.detail))));
  }

  function views(v) {
    const max = Math.max(1, ...v.tools.map(t => t.total));
    return card('Page views, last 30 days',
      h('p', { class: 'ad-count' }, `${fmtNum(v.site.reduce((a, b) => a + b, 0))} views in all. The bars show each tool's days, oldest to newest, scaled to that tool's own busiest day. Counted from the day the daily counter was installed.`),
      h('p', null, h('span', { class: 'ad-spark', 'aria-label': 'Site-wide views per day' }, spark(v.site))),
      table(['Tool', 'Views', '', 'Per day'], v.tools.map(t => h('tr', null,
        td('Tool', h('span', { class: 'ad-tool-name' }, t.name), h('span', { class: 'ad-sub' }, t.id)),
        td('Views', fmtNum(t.total)),
        td('Share', h('meter', { min: 0, max, value: t.total, 'aria-label': `${t.name}: ${t.total} views` })),
        td('Per day', h('span', { class: 'ad-spark' }, spark(t.perDay))))), 'No views recorded yet.'));
  }

  function ratings(r) {
    return card('Ratings',
      h('p', { class: 'ad-count' }, r.visible ? `${fmtNum(r.visible)} visible ratings${r.avg === null ? ' (the average is shown publicly from 5 on)' : `, average ${r.avg}`}.` : 'No ratings yet.'),
      h('div', { class: 'ad-spark-row' }, [5, 4, 3, 2, 1].map(n => h('span', { class: 'tag' }, `${n}★ ${fmtNum(r.dist[n])}`))),
      r.tools.length ? table(['Tool', 'Ratings', 'Average'], r.tools.map(t => h('tr', null,
        td('Tool', h('a', { href: '#/reviews' }, t.name)), td('Ratings', fmtNum(t.count)),
        td('Average', t.avg === null ? h('span', { class: 'ad-sub' }, 'under 5 ratings') : `${t.avg} ${STAR(Math.round(t.avg))}`))), '') : null);
  }

  function pending(p) {
    const none = !p.reported && !p.autoHidden && !p.feedbackUnread;
    return card('Waiting for you',
      h('div', { class: 'ad-stats' },
        stat('Reported reviews', fmtNum(p.reported), '#/reviews'), stat('Auto-hidden', fmtNum(p.autoHidden), '#/reviews'),
        stat('Unread feedback', fmtNum(p.feedbackUnread), '#/feedback'), stat('Abuse reports', fmtNum(p.abuseReports), '#/feedback')),
      none ? h('p', { class: 'ad-count' }, 'Nothing is waiting.') : null,
      p.items.length ? table(['Review', 'Reports', 'Status', 'Comment'], p.items.map(i => h('tr', null,
        td('Review', i.tool, h('span', { class: 'ad-stars' }, ` ${STAR(i.stars)}`)), td('Reports', String(i.reports)),
        td('Status', h('span', { class: `pill pill-${i.status}` }, i.status)), td('Comment', i.comment || '—'))), '') : null);
  }

  function nonLive(list) {
    return card('Tools that are not live', table(['Tool', 'State', 'Until'], list.map(t => h('tr', null,
      td('Tool', h('a', { href: '#/tools' }, t.name), t.draft ? h('span', { class: 'tag' }, 'draft') : null),
      td('State', h('span', { class: `pill pill-${t.state}` }, t.state), t.expired ? h('span', { class: 'tag tag-warn' }, 'overran') : null),
      td('Until', t.until ? fmtTime(t.until) : '—'))), 'Every tool is live.'));
  }

  function disk(d) {
    return card('Storage',
      h('div', { class: 'ad-stats' },
        stat('Database', fmtBytes(d.database.bytes)), stat('Write-ahead log', fmtBytes(d.database.wal)),
        stat('Uploads', `${fmtBytes(d.uploads.bytes)}`), stat('Uploaded files', `${fmtNum(d.uploads.files)}${d.uploads.truncated ? '+' : ''}`)),
      h('p', { class: 'ad-count' }, `File shares account for ${fmtBytes(d.uploads.tracked)} of the uploads directory; the rest is File Drop and chat transfers.${d.uploads.truncated ? ' The directory is large: the count stopped at 100,000 entries.' : ''}`));
  }

  async function load() {
    const r = await api('/dashboard');
    if (!r.ok) { fill(flash, h('div', { class: 'ad-msg err' }, errorText(r))); return; }
    const s = r.data;
    const t = s.totals;
    fill(flash);
    fill(tiles,
      stat('Tools', fmtNum(t.tools), '#/tools'), stat('Not live', fmtNum(t.nonLive), '#/tools'), stat('Views, all time', fmtNum(t.views)), stat('Views, 30 days', fmtNum(t.views30)),
      stat('Reviews', fmtNum(t.reviews.visible), '#/reviews'), stat('Hidden reviews', fmtNum(t.reviews.hidden), '#/reviews'), stat('Active bans', fmtNum(t.bans), '#/bans'), stat('Unread feedback', fmtNum(t.feedbackUnread), '#/feedback'),
      stat('Short URLs', fmtNum(t.shortUrls), '#/shares'), stat('Pastes', fmtNum(t.pastes), '#/shares'), stat('Shared files', fmtNum(t.files), '#/shares'));
    fill(sections, pending(s.pending), views(s.views), ratings(s.ratings), nonLive(s.nonLive), disk(s));
  }

  await Promise.all([load(), loadHealth(false)]);
  const timer = setInterval(() => loadHealth(false), HEALTH_POLL_MS);
  return () => clearInterval(timer);
}
