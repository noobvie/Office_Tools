/* Screen Share — the peer-to-peer "session" DataChannel protocol (window.ScreenShareProtocol).
   Kept apart from the page logic so the one place that decides what a peer may send is small and
   readable. Message list and limits: flowcharts/webrtc-tools.md. Load after overlay.js (the
   palette size comes from there). */
(function () {
  'use strict';

  // C0 controls except tab/newline, DEL, and the bidi overrides/isolates that can reorder rendered text.
  const CTL_RE = /[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;
  const STROKE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
  const DC_MAX_BYTES = 32 * 1024;   // raw frames above this are dropped before JSON.parse
  const CHAT_MAX = 2000;
  const DRAW_MAX_PTS = 200;
  const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);

  /** Every peer message is untrusted: known type, exact field types, finite clamped numbers, capped
   *  lengths, colour as a palette index. Anything else is dropped whole. */
  function cleanDc(m) {
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return null;
    const pt = (x, y) => (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) ? [clamp01(x), clamp01(y)] : null;
    const sid = s => (typeof s === 'string' && s.length <= 100 ? s : '');
    switch (m.t) {
      case 'chat': {
        if (typeof m.text !== 'string') return null;
        const text = m.text.slice(0, CHAT_MAX).replace(CTL_RE, '');
        return text.trim() ? { t: 'chat', text } : null;
      }
      case 'ptr': { const p = pt(m.x, m.y); return p ? { t: 'ptr', x: p[0], y: p[1] } : null; }
      case 'draw': {
        if (typeof m.id !== 'string' || !STROKE_ID_RE.test(m.id)) return null;
        if (!Number.isInteger(m.color) || m.color < 0 || m.color >= window.ScreenShareOverlay.PALETTE.length) return null;
        if (!Array.isArray(m.pts) || !m.pts.length || m.pts.length > DRAW_MAX_PTS) return null;
        const pts = [];
        for (const q of m.pts) {
          const p = Array.isArray(q) && q.length === 2 ? pt(q[0], q[1]) : null;
          if (!p) return null;
          pts.push(p);
        }
        return { t: 'draw', id: m.id, pts, color: m.color };
      }
      case 'clear': return { t: 'clear' };
      case 'bye':   return { t: 'bye' };
      case 'media':
        return { t: 'media', screen: m.screen === true, mic: m.mic === true, cam: m.cam === true,
                 screenStreamId: sid(m.screenStreamId), camStreamId: sid(m.camStreamId) };
    }
    return null;
  }

  window.ScreenShareProtocol = Object.freeze({ CTL_RE, DC_MAX_BYTES, CHAT_MAX, DRAW_MAX_PTS, cleanDc });
})();
