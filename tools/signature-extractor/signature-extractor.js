/* Signature Extractor: the page. The pixel work is in js/signature-ink.js.

   Coordinates: `photo` is the picture as shown (turned and straightened). The box and the eraser are
   kept in its pixels, so they survive every other setting; turning the photo turns them with it. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const PHOTO_PIXELS = 16_000_000;     // iOS refuses larger canvases
  const PART_PIXELS = 4_000_000;       // what is worked on: enough for detail, and the sliders stay quick
  const SIGN_SIDE = 2400;              // a larger picture may not fit into the session storage
  const INKS = { own: null, black: [17, 17, 17], blue: [16, 52, 143] };
  const SLIDERS = ['strength', 'crisp', 'smooth', 'specks', 'margin'];

  let original = null, photo = null, name = 'signature';
  let turns = 0, angle = 0, box = null, strokes = [];
  let job = null, part = null;         // part: { x, y, k }: photo pixel -> pixel of the part, (p - x) * k
  let result = null, scale = 2, inkMode = 'own', erasing = false;
  let running = false, again = false, loads = 0;
  let stroke = null;                   // the eraser stroke being drawn

  const outCanvas = $('outCanvas'), photoCanvas = $('photoCanvas');

  function say(id, text, bad = false) { $(id).textContent = text; $(id).classList.toggle('bad', bad); }
  function canvasOf(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
  function press(segment, value) { for (const b of $(segment).children) b.setAttribute('aria-pressed', String(b.dataset.v === String(value))); }

  /* ---- load ---- */

  async function load(file) {
    if (!file) return;
    const mine = ++loads;
    say('loadStatus', 'Opening the photo…');
    let url = '';
    try {
      const readable = await otNormalizeImage(file);          // iPhone HEIC -> PNG in the browser
      url = URL.createObjectURL(readable);
      const img = new Image();
      img.src = url;
      await img.decode();
      if (mine !== loads) return;
      const k = Math.min(1, Math.sqrt(PHOTO_PIXELS / (img.naturalWidth * img.naturalHeight)));
      original = canvasOf(img.naturalWidth * k, img.naturalHeight * k);
      const ctx = original.getContext('2d');
      ctx.fillStyle = 'white';                       // from here on, transparent means "outside the photo"
      ctx.fillRect(0, 0, original.width, original.height);
      ctx.drawImage(img, 0, 0, original.width, original.height);
      ctx.getImageData(0, 0, 1, 1);                  // throws now if the browser will not give the pixels back
    } catch {
      if (mine === loads) say('loadStatus', 'This file could not be opened as a picture.', true);
      return;
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
    name = (file.name || 'signature').replace(/\.[^.]+$/, '') || 'signature';
    turns = 0; $('tilt').value = 0; angle = 0;
    strokes = []; box = null; photo = null;
    if (erasing) $('eraseBtn').click();
    say('loadStatus', '');
    $('workspace').hidden = false;
    turn();
  }

  const drop = $('drop'), fileInput = $('file'), camera = $('camera');
  drop.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('click', e => e.stopPropagation());
  drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('dragover'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('dragover'); load(e.dataTransfer.files[0]); });
  $('cameraBtn').addEventListener('click', () => camera.click());
  for (const input of [fileInput, camera]) input.addEventListener('change', () => { const f = input.files[0]; load(f); input.value = ''; });
  document.addEventListener('paste', e => {
    const f = [...(e.clipboardData ? e.clipboardData.files : [])].find(x => x.type.startsWith('image/'));
    if (f) { e.preventDefault(); otMarkZoneLoaded(drop, [f]); load(f); }
  });

  /* ---- turn, straighten, box ---- */

  function turn() {
    const old = photo, side = turns % 2 !== 0, w = side ? original.height : original.width, h = side ? original.width : original.height;
    photo = canvasOf(w, h);
    const ctx = photo.getContext('2d', { willReadFrequently: true });
    ctx.translate(w / 2, h / 2);
    const to = turns * 90 + Number($('tilt').value);
    ctx.rotate(to * Math.PI / 180);
    ctx.drawImage(original, -original.width / 2, -original.height / 2);
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    const k = Math.min(1, 1200 / Math.max(w, h));
    photoCanvas.width = Math.round(w * k); photoCanvas.height = Math.round(h * k);
    photoCanvas.getContext('2d').drawImage(photo, 0, 0, photoCanvas.width, photoCanvas.height);
    if (old) turnMarks(old, to - angle);
    angle = to;
    showBox();
    cut();
  }
  /** Turns the box and the eraser strokes around the middle, like the photo. */
  function turnMarks(old, degrees) {
    const sin = Math.sin(degrees * Math.PI / 180), cos = Math.cos(degrees * Math.PI / 180);
    const move = p => {
      const x = p.x - old.width / 2, y = p.y - old.height / 2;
      return { ...p, x: photo.width / 2 + x * cos - y * sin, y: photo.height / 2 + x * sin + y * cos };
    };
    strokes = strokes.map(s => s.map(move));
    if (!box) return;
    const c = move({ x: box.x + box.w / 2, y: box.y + box.h / 2 }), lying = Math.abs(sin) > 0.7;      // the box itself stays upright
    const w = lying ? box.h : box.w, h = lying ? box.w : box.h;
    const x0 = Math.max(0, c.x - w / 2), y0 = Math.max(0, c.y - h / 2), x1 = Math.min(photo.width, c.x + w / 2), y1 = Math.min(photo.height, c.y + h / 2);
    box = x1 - x0 > 8 && y1 - y0 > 8 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }
  $('leftBtn').addEventListener('click', () => { turns = (turns + 3) % 4; turn(); });
  $('rightBtn').addEventListener('click', () => { turns = (turns + 1) % 4; turn(); });
  $('tilt').addEventListener('input', () => { $('tiltVal').textContent = $('tilt').value + '°'; });
  $('tilt').addEventListener('change', () => turn());

  function showBox() {
    $('tiltVal').textContent = $('tilt').value + '°';
    $('box').hidden = !box; $('wholeBtn').disabled = !box;
    if (box) for (const [css, v] of [['left', box.x / photo.width], ['top', box.y / photo.height], ['width', box.w / photo.width], ['height', box.h / photo.height]]) $('box').style[css] = v * 100 + '%';
  }
  $('wholeBtn').addEventListener('click', () => { box = null; showBox(); cut(); });

  let corner = null, before = null;
  const inPhoto = e => {
    const r = photoCanvas.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * photo.width, y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) * photo.height };
  };
  $('photo').addEventListener('pointerdown', e => {
    if (!photo || corner || e.button) return;
    corner = inPhoto(e); before = box;
    $('photo').setPointerCapture(e.pointerId);
  });
  $('photo').addEventListener('pointermove', e => {
    if (!corner) return;
    const p = inPhoto(e);
    box = { x: Math.min(p.x, corner.x), y: Math.min(p.y, corner.y), w: Math.abs(p.x - corner.x), h: Math.abs(p.y - corner.y) };
    showBox();
  });
  const boxDone = e => {
    if (!corner) return;
    corner = null;
    if (box === before) return;
    if (e.type === 'pointercancel' || box.w < photo.width * 0.02 || box.h < photo.height * 0.02) { box = before; showBox(); return; }     // a click, not a box
    showBox(); cut();
  };
  $('photo').addEventListener('pointerup', boxDone);
  $('photo').addEventListener('pointercancel', boxDone);

  /* ---- extract ---- */

  /** Hands the marked part of the photo to the engine. */
  function cut() {
    const x = box ? Math.floor(box.x) : 0, y = box ? Math.floor(box.y) : 0;
    const w = box ? Math.min(photo.width - x, Math.ceil(box.w)) : photo.width, h = box ? Math.min(photo.height - y, Math.ceil(box.h)) : photo.height;
    const k = Math.min(1, Math.sqrt(PART_PIXELS / (w * h)));
    let pixels;
    if (k === 1) pixels = photo.getContext('2d').getImageData(x, y, w, h);
    else {
      const c = canvasOf(w * k, h * k), ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(photo, x, y, w, h, 0, 0, c.width, c.height);
      pixels = ctx.getImageData(0, 0, c.width, c.height);
    }
    if (job) job.close();
    job = OTSignature.open(pixels, { outside: true });
    part = { x, y, k };
    refresh();
  }

  function settings() {
    const o = { stray: $('stray').checked, scale, color: inkMode === 'pick' ? [1, 3, 5].map(i => parseInt($('inkColor').value.slice(i, i + 2), 16)) : INKS[inkMode] };
    for (const id of SLIDERS) o[id] = Number($(id).value);
    o.erase = strokes.flat().map(d => ({ x: (d.x - part.x) * part.k, y: (d.y - part.y) * part.k, r: d.r * part.k }));
    return o;
  }

  /** Draws the result. Calls during the work are answered by one more run with the latest settings. */
  async function refresh() {
    if (!job) return;
    again = true;
    if (running) return;
    running = true;
    ready(false);
    $('out').classList.add('busy');
    while (again) {
      again = false;
      const used = job;
      try {
        const r = await used.render(settings());
        if (used === job && !again && !stroke) show(r);          // the end of the stroke asks for a new run
      } catch (e) {
        if (used === job && !again) { show({ empty: true }); say('info', 'This photo could not be processed. It may be too large for this device.', true); }
      }
    }
    running = false;
    $('out').classList.remove('busy');
    ready(Boolean(result));
  }

  function ready(yes) { document.querySelectorAll('[data-save]').forEach(b => { b.disabled = !yes; }); $('undoBtn').disabled = !strokes.length; }

  function show(r) {
    result = r.empty ? null : r;
    say('saveStatus', '');
    if (!result) {
      outCanvas.width = outCanvas.height = 1;
      say('info', strokes.length ? 'Nothing is left. Undo the eraser, or raise Ink strength.' : 'No signature found. Drag a box around it, or raise Ink strength.', true);
      return;
    }
    outCanvas.width = r.width; outCanvas.height = r.height;
    outCanvas.getContext('2d').putImageData(new ImageData(r.data, r.width, r.height), 0, 0);
    r.data = null;                                   // the canvas has the pixels now
    const cm = px => (px / 300 * 2.54).toFixed(1);
    say('info', `${r.width} × ${r.height} px, sharp in print up to ${cm(r.width)} × ${cm(r.height)} cm (300 dpi)` + (r.scale < scale - 0.01 ? `. Limited to ${r.scale.toFixed(1)}×, the most a browser can hold.` : ''));
  }

  /* ---- controls ---- */

  let timer = 0;
  const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 120); };
  function showSliders() { for (const id of SLIDERS) $(id).nextElementSibling.textContent = $(id).value + '%'; }
  function reset() {
    for (const id of SLIDERS) $(id).value = OTSignature.DEFAULTS[id];
    $('stray').checked = OTSignature.DEFAULTS.stray;
    showSliders();
  }
  $('sliders').addEventListener('input', () => { showSliders(); soon(); });
  $('stray').addEventListener('change', refresh);
  $('resetBtn').addEventListener('click', () => { reset(); refresh(); });
  function segment(id, value, change) {
    press(id, value);
    $(id).addEventListener('click', e => { const b = e.target.closest('button'); if (b) { press(id, b.dataset.v); change(b.dataset.v); } });
  }
  segment('onSeg', 'clear', v => { $('out').dataset.on = v; });
  segment('scaleSeg', scale, v => { scale = Number(v); refresh(); });
  segment('inkSeg', inkMode, v => { inkMode = v; $('inkColor').hidden = v !== 'pick'; refresh(); });
  $('inkColor').addEventListener('input', soon);
  reset();

  /* ---- eraser ---- */

  $('eraseBtn').addEventListener('click', () => {
    erasing = !erasing;
    $('eraseBtn').setAttribute('aria-pressed', String(erasing));
    $('eraseBtn').classList.toggle('btn-primary', erasing); $('eraseBtn').classList.toggle('btn-secondary', !erasing);
    $('out').classList.toggle('erasing', erasing);
    $('brush').hidden = !erasing; $('ring').hidden = true;
  });
  $('undoBtn').addEventListener('click', () => { strokes.pop(); refresh(); });

  let last = null;
  function erase(e) {
    const r = outCanvas.getBoundingClientRect(), k = outCanvas.width / r.width, size = Number($('brush').value) / 2;
    const to = { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k }, from = last || to, radius = size * k;
    const ctx = outCanvas.getContext('2d'), steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / (radius / 3)));
    ctx.globalCompositeOperation = 'destination-out';
    for (let i = last ? 1 : steps; i <= steps; i++) {
      const x = from.x + (to.x - from.x) * i / steps, y = from.y + (to.y - from.y) * i / steps;
      ctx.beginPath(); ctx.arc(x, y, radius, 0, 7); ctx.fill();
      const c = result.crop, unit = c.w / outCanvas.width / part.k;
      stroke.push({ x: part.x + c.x / part.k + x * unit, y: part.y + c.y / part.k + y * unit, r: radius * unit });
    }
    ctx.globalCompositeOperation = 'source-over';
    last = to;
  }
  outCanvas.addEventListener('pointerdown', e => {
    if (!erasing || !result || stroke || e.button) return;
    outCanvas.setPointerCapture(e.pointerId);
    stroke = []; last = null;
    erase(e);
  });
  outCanvas.addEventListener('pointermove', e => {
    if (!erasing) return;
    const o = $('out').getBoundingClientRect(), ring = $('ring');
    ring.hidden = false;
    ring.style.left = e.clientX - o.left - $('out').clientLeft + 'px'; ring.style.top = e.clientY - o.top - $('out').clientTop + 'px';
    ring.style.width = ring.style.height = $('brush').value + 'px';
    if (stroke) erase(e);
  });
  outCanvas.addEventListener('pointerleave', () => { $('ring').hidden = true; });
  const strokeDone = () => { if (stroke) { strokes.push(stroke); stroke = null; refresh(); } };
  outCanvas.addEventListener('pointerup', strokeDone);
  outCanvas.addEventListener('pointercancel', strokeDone);

  /* ---- save ---- */

  const blobOf = (canvas, type, quality) => new Promise((ok, no) => canvas.toBlob(b => {
    if (!b) no(new Error('The browser could not write the picture. Try a lower resolution.'));
    else if (b.type !== type) no(new Error('This browser cannot write this format. Use PNG.'));      // Safari has no WebP
    else ok(b);
  }, type, quality));
  function download(blob, extension) {
    const a = document.createElement('a'), url = URL.createObjectURL(blob);
    a.href = url; a.download = `${name}-signature.${extension}`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    say('saveStatus', `✓ Saved as ${a.download} (${otFmtSize(blob.size)}).`);
  }
  const onSave = (id, work) => $(id).addEventListener('click', async () => {
    try { await work(); } catch (e) { say('saveStatus', e.message || 'That did not work.', true); }
  });

  onSave('pngBtn', async () => download(await blobOf(outCanvas, 'image/png'), 'png'));
  onSave('webpBtn', async () => download(await blobOf(outCanvas, 'image/webp', 1), 'webp'));
  onSave('svgBtn', async () => {
    say('saveStatus', 'Drawing the outlines…');
    const v = await job.trace(settings());
    if (v.empty) throw new Error('There is nothing to draw.');
    const ink = '#' + v.ink.map(c => c.toString(16).padStart(2, '0')).join('');
    download(new Blob([`<svg xmlns="http://www.w3.org/2000/svg" width="${v.width}" height="${v.height}" viewBox="0 0 ${v.width} ${v.height}"><path fill="${ink}" fill-rule="evenodd" d="${v.path}"/></svg>\n`], { type: 'image/svg+xml' }), 'svg');
  });
  onSave('copyBtn', async () => {
    if (!navigator.clipboard || !window.ClipboardItem) throw new Error('This browser cannot copy pictures. Use Download PNG.');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blobOf(outCanvas, 'image/png') })]);      // the promise keeps Safari's permission
    say('saveStatus', '✓ Copied. Some programs paste it with a white background; the PNG file always stays transparent.');
  });
  onSave('signBtn', async () => {
    const k = Math.min(1, SIGN_SIDE / Math.max(outCanvas.width, outCanvas.height));
    let c = outCanvas;
    if (k < 1) {
      c = canvasOf(outCanvas.width * k, outCanvas.height * k);
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(outCanvas, 0, 0, c.width, c.height);
    }
    try { OTSignature.handOff(c.toDataURL('image/png')); } catch { throw new Error('The signature could not be passed on. Download the PNG and choose it in Sign PDF under Upload.'); }
    location.href = '../pdf-sign/index.html';
  });
})();
