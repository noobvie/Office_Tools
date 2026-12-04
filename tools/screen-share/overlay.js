/* Screen Share — the pointer + drawing layer (window.ScreenShareOverlay).

   One model holds the laser pointer and the strokes; it paints onto any number of "surfaces"
   (a canvas laid over a <video>): the viewer's remote video, the host's self-preview, and the
   host's Document Picture-in-Picture window. Every coordinate is normalised 0..1 to the video's
   CONTENT box — the picture inside the element after object-fit: contain letterboxing — so a
   point means the same pixel of the shared screen on both ends whatever the window sizes are.

   Each surface runs its own requestAnimationFrame on its own window: Chrome stops rAF in a tab
   that is hidden or fully covered, which is exactly the host's tab while it presents another
   window, but the PiP window stays visible and keeps painting.

   Pen colours are a fixed palette and travel as an INDEX, so a peer can never hand this page a
   CSS string. They are pen inks, not theme colours: they must read the same over any screen. */
(function () {
  'use strict';

  const PALETTE = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#ffffff'];
  const LASER = '#ff2d55';
  const STROKE_HOLD_MS = 3000, STROKE_FADE_MS = 900;
  const PTR_HOLD_MS = 1200, PTR_FADE_MS = 1800;
  const MAX_STROKES = 150;
  const MAX_STROKE_PTS = 1000;
  const MAX_TOTAL_PTS = 20000;  // across live strokes: a flood of points cannot grow paint cost without bound
  const PTR_EVERY_MS = 33;      // ~30 Hz
  const DRAW_EVERY_MS = 40;
  const DRAW_BATCH_MAX = 200;   // the receiver drops a larger batch

  /** The rectangle the picture occupies inside an element of size rect (object-fit: contain). */
  function contentBox(video, rect) {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh || !rect.width || !rect.height) return null;
    const s = Math.min(rect.width / vw, rect.height / vh);
    const w = vw * s, h = vh * s;
    return { x: (rect.width - w) / 2, y: (rect.height - h) / 2, w, h };
  }

  function createModel() {
    const strokes = new Map();   // id → { color, pts: [[x,y],…], t }
    let totalPts = 0;
    let ptr = null;              // { x, y, t }
    const surfaces = new Set();

    function alive(now) {
      if (ptr && now - ptr.t > PTR_HOLD_MS + PTR_FADE_MS) ptr = null;
      for (const [id, s] of strokes) if (now - s.t > STROKE_HOLD_MS + STROKE_FADE_MS) { totalPts -= s.pts.length; strokes.delete(id); }
      return !!ptr || strokes.size > 0;
    }

    function paint(surf, now) {
      const { canvas, video, win } = surf;
      const rect = canvas.getBoundingClientRect();
      const dpr = win.devicePixelRatio || 1;
      const pw = Math.round(rect.width * dpr), ph = Math.round(rect.height * dpr);
      if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, rect.width, rect.height);
      const box = contentBox(video, rect);
      if (!box) return;
      const X = x => box.x + x * box.w, Y = y => box.y + y * box.h;
      const lw = Math.max(2, Math.min(box.w, box.h) * 0.006);

      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const s of strokes.values()) {
        if (!s.pts.length) continue;
        const age = now - s.t;
        ctx.globalAlpha = age < STROKE_HOLD_MS ? 1 : Math.max(0, 1 - (age - STROKE_HOLD_MS) / STROKE_FADE_MS);
        ctx.strokeStyle = ctx.fillStyle = PALETTE[s.color];
        ctx.lineWidth = lw;
        if (s.pts.length === 1) {
          ctx.beginPath();
          ctx.arc(X(s.pts[0][0]), Y(s.pts[0][1]), lw / 2, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        ctx.beginPath();
        ctx.moveTo(X(s.pts[0][0]), Y(s.pts[0][1]));
        for (let i = 1; i < s.pts.length; i++) ctx.lineTo(X(s.pts[i][0]), Y(s.pts[i][1]));
        ctx.stroke();
      }

      if (ptr) {
        const age = now - ptr.t;
        ctx.globalAlpha = age < PTR_HOLD_MS ? 1 : Math.max(0, 1 - (age - PTR_HOLD_MS) / PTR_FADE_MS);
        const r = Math.max(6, lw * 2.2);
        ctx.shadowColor = LASER;
        ctx.shadowBlur = r * 2;
        ctx.fillStyle = LASER;
        ctx.beginPath();
        ctx.arc(X(ptr.x), Y(ptr.y), r, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
      }
      ctx.globalAlpha = 1;
    }

    function frame(surf) {
      surf.raf = 0;
      if (!surfaces.has(surf)) return;
      const now = performance.now();
      const live = alive(now);
      paint(surf, now);
      if (live) schedule(surf);
    }
    function schedule(surf) {
      if (!surf.raf) surf.raf = surf.win.requestAnimationFrame(() => frame(surf));
    }
    const kick = () => { for (const s of surfaces) schedule(s); };

    return {
      /** Paint the model onto canvas, mapped over video; win is the window both live in. */
      attach(canvas, video, win) {
        const surf = { canvas, video, win: win || window, raf: 0 };
        surfaces.add(surf);
        const repaint = () => schedule(surf);
        video.addEventListener('resize', repaint);
        let ro = null;
        if (typeof surf.win.ResizeObserver === 'function') { ro = new surf.win.ResizeObserver(repaint); ro.observe(canvas); }
        schedule(surf);
        return () => {
          surfaces.delete(surf);
          if (surf.raf) { try { surf.win.cancelAnimationFrame(surf.raf); } catch { /* window gone */ } }
          video.removeEventListener('resize', repaint);
          if (ro) ro.disconnect();
        };
      },
      pointer(x, y) { ptr = { x, y, t: performance.now() }; kick(); },
      /** Append points to stroke id (created on first use). Input must already be validated. */
      stroke(id, pts, color) {
        let s = strokes.get(id);
        if (!s) {
          if (strokes.size >= MAX_STROKES) { const k = strokes.keys().next().value; totalPts -= strokes.get(k).pts.length; strokes.delete(k); }
          s = { color, pts: [], t: 0 };
          strokes.set(id, s);
        }
        // Past either cap new points are dropped, and a full stroke's clock is NOT refreshed, so it still fades.
        const room = Math.min(MAX_STROKE_PTS - s.pts.length, MAX_TOTAL_PTS - totalPts);
        if (room <= 0) return;
        for (const p of pts.slice(0, room)) s.pts.push(p);
        totalPts += Math.min(room, pts.length);
        s.t = performance.now();
        kick();
      },
      clear() { strokes.clear(); totalPts = 0; ptr = null; kick(); },
    };
  }

  /** Viewer input: turn pointer events on canvas into local marks plus throttled messages.
   *  opts.mode() → 'off' | 'ptr' | 'draw'; opts.color() → palette index; opts.send(msg). */
  function bindInput(model, canvas, video, opts) {
    const round = v => Math.round(v * 10000) / 10000;
    function norm(e) {
      const rect = canvas.getBoundingClientRect();
      const box = contentBox(video, rect);
      if (!box) return null;
      const x = (e.clientX - rect.left - box.x) / box.w;
      const y = (e.clientY - rect.top - box.y) / box.h;
      return { x: round(Math.min(1, Math.max(0, x))), y: round(Math.min(1, Math.max(0, y))), inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
    }

    let lastPtr = 0, ptrTimer = 0, pendingPtr = null;
    function sendPtr() {
      ptrTimer = 0;
      if (!pendingPtr) return;
      lastPtr = performance.now();
      opts.send({ t: 'ptr', x: pendingPtr.x, y: pendingPtr.y });
      pendingPtr = null;
    }

    let stroke = null;   // { id, color, buf: [], timer, pointerId }
    function flush() {
      if (!stroke) return;
      stroke.timer = 0;
      while (stroke.buf.length) opts.send({ t: 'draw', id: stroke.id, color: stroke.color, pts: stroke.buf.splice(0, DRAW_BATCH_MAX) });
    }
    function endStroke() {
      if (!stroke) return;
      if (stroke.timer) clearTimeout(stroke.timer);
      flush();
      stroke = null;
    }

    canvas.addEventListener('pointerdown', e => {
      const mode = opts.mode();
      if (mode !== 'draw') return;
      const p = norm(e);
      if (!p || !p.inside) return;
      e.preventDefault();
      try { canvas.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
      endStroke();
      stroke = { id: Math.random().toString(36).slice(2, 10), color: opts.color(), buf: [], timer: 0, pointerId: e.pointerId };
      const pt = [p.x, p.y];
      stroke.buf.push(pt);
      model.stroke(stroke.id, [pt], stroke.color);
      flush();
    });
    canvas.addEventListener('pointermove', e => {
      const mode = opts.mode();
      const p = norm(e);
      if (!p) return;
      if (mode === 'draw' && stroke && e.pointerId === stroke.pointerId) {
        const pt = [p.x, p.y];
        stroke.buf.push(pt);
        model.stroke(stroke.id, [pt], stroke.color);
        if (!stroke.timer) stroke.timer = setTimeout(flush, DRAW_EVERY_MS);
      } else if (mode === 'ptr' && p.inside) {
        model.pointer(p.x, p.y);
        pendingPtr = p;
        const wait = PTR_EVERY_MS - (performance.now() - lastPtr);
        if (wait <= 0) sendPtr();
        else if (!ptrTimer) ptrTimer = setTimeout(sendPtr, wait);
      }
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(ev, e => { if (stroke && e.pointerId === stroke.pointerId) endStroke(); });
    }
  }

  /* Document Picture-in-Picture (Chromium): an always-on-top window holding a muted <video> and a
     canvas, for the host to watch the viewer's marks while presenting another window. The window
     gets the site stylesheet and the current theme; the caller sets video.srcObject and attaches
     the canvas to a model. Rejects where the API is missing or the browser refuses. */
  const PIP_CSS = 'html,body{margin:0;height:100%;background:var(--bg);overflow:hidden}'
    + '.pip-stage{position:relative;width:100vw;height:100vh}'
    + '.pip-stage video,.pip-stage canvas{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}'
    + '.pip-stage canvas{pointer-events:none}';
  async function openPipWindow() {
    const win = await window.documentPictureInPicture.requestWindow({ width: 480, height: 300 });
    const d = win.document;
    d.documentElement.setAttribute('data-theme', document.documentElement.getAttribute('data-theme') || 'matrix');
    const link = d.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('../../css/style.css', location.href).href;
    const style = d.createElement('style');
    style.textContent = PIP_CSS;
    d.head.append(link, style);
    d.title = 'Screen Share preview';
    const stage = d.createElement('div');
    stage.className = 'pip-stage';
    const video = d.createElement('video');
    video.muted = true; video.autoplay = true; video.playsInline = true;
    const canvas = d.createElement('canvas');
    stage.append(video, canvas);
    d.body.append(stage);
    return { win, video, canvas };
  }

  window.ScreenShareOverlay = Object.freeze({ PALETTE, contentBox, createModel, bindInput, openPipWindow });
})();
