/* Signature Extractor: the page, in three steps (photo, select, adjust and save). The pixel work is in
   js/signature-ink.js.

   Coordinates: the box and the eraser strokes are kept in pixels of the photo as shown, that is turned
   and straightened. They survive every other setting; turning the photo turns them with it. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const PHOTO_PIXELS = 16_000_000;     // iOS refuses larger canvases
  const PART_PIXELS = 4_000_000;       // what is worked on: enough for detail, and the sliders stay quick
  const FIND_PIXELS = 1_500_000;       // enough to see where the signature is
  const SIGN_SIDE = 2400;              // a larger picture may not fit into the session storage
  const INKS = { own: null, black: [17, 17, 17], blue: [16, 52, 143] };
  const SLIDERS = ['crisp', 'smooth', 'specks', 'margin'];      // named like the engine's settings; `remove` is 100 - strength

  let original = null, name = 'signature', loads = 0, step = 1;
  let turns = 0, angle = 0;
  let box = null, boxIsOurs = true, finds = 0;       // boxIsOurs: the suggestion, not touched by the user
  let job = null, part = null, cutBox = '';          // part: { x, y, k }: photo pixel -> pixel of the part, (p - x) * k
  let result = null, scale = '2', inkMode = 'own';
  let running = false, again = false;
  let erasing = false, strokes = [], stroke = null;  // stroke: the one being drawn

  const outCanvas = $('outCanvas'), photoCanvas = $('photoCanvas'), beforeCanvas = $('beforeCanvas');
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function say(id, text, bad = false) { $(id).textContent = text; $(id).classList.toggle('bad', bad); }
  function sayLoad(text, bad) { say('loadStatus', text, bad); $('loadStatus').hidden = !text; }
  function canvasOf(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
  function press(segment, value) { for (const b of $(segment).children) b.setAttribute('aria-pressed', String(b.dataset.v === String(value))); }

  /* ---- steps ---- */

  function show(n) {
    step = original ? n : 1;
    for (const i of [1, 2, 3]) $('step' + i).hidden = i !== step;
    for (const b of $('steps').querySelectorAll('button')) {
      const own = Number(b.dataset.step);
      b.disabled = own > 1 && !original;
      if (own === step) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    }
    if (step === 2) showBox();
    if (step === 3) cut();
  }
  /** A step the user asked for: the Back button of the browser returns to the one before. */
  function go(n) {
    if (n === step) return;
    show(n);
    history.pushState({ sxStep: step }, '');
    $('card').scrollIntoView({ block: 'start' });
    $('step' + step).querySelector('h2').focus({ preventScroll: true });
  }
  $('card').addEventListener('click', e => { const b = e.target.closest('[data-step]'); if (b) go(Number(b.dataset.step)); });
  window.addEventListener('popstate', e => show((e.state && e.state.sxStep) || 1));

  /* ---- step 1: the photo ---- */

  async function load(file) {
    if (!file) return;
    const mine = ++loads;
    sayLoad('Opening the photo…');
    let url = '', next = null;
    try {
      const readable = await otNormalizeImage(file);          // iPhone HEIC -> PNG in the browser
      url = URL.createObjectURL(readable);
      const img = new Image();
      img.src = url;
      await img.decode();
      if (mine !== loads) return;
      const k = Math.min(1, Math.sqrt(PHOTO_PIXELS / (img.naturalWidth * img.naturalHeight)));
      next = canvasOf(img.naturalWidth * k, img.naturalHeight * k);
      const ctx = next.getContext('2d');
      ctx.fillStyle = 'white';                       // from here on, transparent means "outside the photo"
      ctx.fillRect(0, 0, next.width, next.height);
      ctx.drawImage(img, 0, 0, next.width, next.height);
      ctx.getImageData(0, 0, 1, 1);                  // throws now if the browser will not give the pixels back
    } catch {
      if (mine === loads) sayLoad('This file could not be opened as a picture.', true);
      return;
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
    sayLoad('');
    original = next;
    name = (file.name || 'signature').replace(/\.[^.]+$/, '') || 'signature';
    turns = angle = 0; $('tilt').value = 0;
    strokes = []; cutBox = ''; result = null;
    if (job) { job.close(); job = null; }
    if (erasing) $('eraseBtn').click();
    if (comparing()) $('beforeBtn').click();
    box = whole(); boxIsOurs = true;
    drawPhoto();
    if (step === 2) show(2); else go(2);
    find();
  }

  const drop = $('drop'), fileInput = $('file'), camera = $('camera');
  drop.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('click', e => e.stopPropagation());
  drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  // A photo dropped anywhere on the tool counts; missing the zone would make the browser leave the page.
  $('card').addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('dragover'); });
  $('card').addEventListener('dragleave', () => drop.classList.remove('dragover'));
  $('card').addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('dragover'); load(e.dataTransfer.files[0]); });
  $('cameraBtn').addEventListener('click', () => camera.click());
  for (const input of [fileInput, camera]) input.addEventListener('change', () => { const f = input.files[0]; load(f); input.value = ''; });
  document.addEventListener('paste', e => {
    const f = [...(e.clipboardData ? e.clipboardData.files : [])].find(x => x.type.startsWith('image/'));
    if (f) { e.preventDefault(); load(f); }
  });

  /* ---- step 2: turn, straighten, select ---- */

  /** The size of the photo as shown. */
  const size = () => turns % 2 ? { w: original.height, h: original.width } : { w: original.width, h: original.height };
  const whole = () => ({ x: 0, y: 0, ...size() });
  const degrees = () => turns * 90 + Number($('tilt').value);

  /** A part of the photo as shown, k canvas pixels per photo pixel, drawn into a canvas. */
  function drawPart(canvas, { x, y, w, h }, k) {
    const all = size(), ctx = canvas.getContext('2d', { willReadFrequently: canvas !== photoCanvas });
    canvas.width = Math.max(1, Math.round(w * k)); canvas.height = Math.max(1, Math.round(h * k));
    ctx.imageSmoothingQuality = 'high';
    ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, -x * canvas.width / w, -y * canvas.height / h);
    ctx.translate(all.w / 2, all.h / 2);
    ctx.rotate(degrees() * Math.PI / 180);
    ctx.drawImage(original, -original.width / 2, -original.height / 2);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return ctx;
  }
  function drawPhoto() {
    const all = whole();
    drawPart(photoCanvas, all, Math.min(1, 1400 / Math.max(all.w, all.h)));
    $('tiltVal').textContent = $('tilt').value + '°';
  }
  /** Hands a part of the photo to the engine. */
  function openPart(area, pixels) {
    const k = Math.min(1, Math.sqrt(pixels / (area.w * area.h))), c = canvasOf(1, 1), ctx = drawPart(c, area, k);
    return { k: c.width / area.w, job: OTSignature.open(ctx.getImageData(0, 0, c.width, c.height), { outside: true }) };
  }

  /** Looks for the signature and puts the box around it, unless the user has drawn one meanwhile. */
  async function find() {
    const mine = ++finds;
    boxIsOurs = true;
    say('findStatus', 'Looking for the signature…');
    let crop = null, k = 1, search = null;
    try {
      search = openPart(whole(), FIND_PIXELS); k = search.k;
      const r = await search.job.render({ margin: 7 });      // roomy: thin ends may be too faint at this size
      crop = r.empty ? null : r.crop;
    } catch { /* the user draws the box */ }
    if (search) search.job.close();
    if (mine !== finds || !boxIsOurs) return;
    box = crop ? inside({ x: crop.x / k, y: crop.y / k, w: crop.w / k, h: crop.h / k }) : whole();
    showBox();
    if (crop) say('findStatus', '✓ Signature found. Check the box, then continue.');
    else say('findStatus', 'No signature was found. Draw a box around it.', true);
  }
  function chosen(next) { box = next; boxIsOurs = false; say('findStatus', ''); showBox(); }

  /** The part of a box that lies in the photo. */
  function inside(b) {
    const all = size(), x = clamp(b.x, 0, all.w - 1), y = clamp(b.y, 0, all.h - 1);
    return { x, y, w: clamp(b.x + b.w, x + 1, all.w) - x, h: clamp(b.y + b.h, y + 1, all.h) - y };
  }
  function showBox() {
    const all = size(), style = $('box').style;
    $('box').hidden = false;
    for (const [css, v] of [['left', box.x / all.w], ['top', box.y / all.h], ['width', box.w / all.w], ['height', box.h / all.h]]) style[css] = v * 100 + '%';
  }

  function turn(by) {
    const old = size();
    turns = (turns + by + 4) % 4;
    const to = degrees(), all = size(), a = (to - angle) * Math.PI / 180, sin = Math.sin(a), cos = Math.cos(a);
    angle = to;
    const move = p => {
      const x = p.x - old.w / 2, y = p.y - old.h / 2;
      return { ...p, x: all.w / 2 + x * cos - y * sin, y: all.h / 2 + x * sin + y * cos };
    };
    strokes = strokes.map(s => s.map(move));
    drawPhoto();
    if (boxIsOurs) { box = whole(); showBox(); find(); return; }
    const c = move({ x: box.x + box.w / 2, y: box.y + box.h / 2 }), lying = Math.abs(sin) > 0.7;      // the box itself stays upright
    const w = lying ? box.h : box.w, h = lying ? box.w : box.h;
    box = inside({ x: c.x - w / 2, y: c.y - h / 2, w, h });
    showBox();
  }
  $('leftBtn').addEventListener('click', () => turn(-1));
  $('rightBtn').addEventListener('click', () => turn(1));
  $('tilt').addEventListener('input', drawPhoto);
  $('tilt').addEventListener('change', () => turn(0));
  $('findBtn').addEventListener('click', find);
  $('wholeBtn').addEventListener('click', () => chosen(whole()));

  let drag = null;                     // { how: 'new' | 'move' | a handle such as 'nw', from, box, was }
  const least = () => Math.max(8, Math.max(size().w, size().h) * 0.02);
  const inPhoto = e => {
    const r = photoCanvas.getBoundingClientRect(), all = size();
    return { x: clamp((e.clientX - r.left) / r.width, 0, 1) * all.w, y: clamp((e.clientY - r.top) / r.height, 0, 1) * all.h };
  };
  $('photo').addEventListener('pointerdown', e => {
    if (drag || e.button) return;
    const handle = e.target.closest('[data-h]'), all = size(), full = box.w > all.w * 0.98 && box.h > all.h * 0.98;
    // A box around everything cannot be moved, so there a drag draws a new one.
    drag = { how: handle ? handle.dataset.h : e.target === $('box') && !full ? 'move' : 'new', from: inPhoto(e), box, was: boxIsOurs };
    $('photo').setPointerCapture(e.pointerId);
  });
  $('photo').addEventListener('pointermove', e => {
    if (!drag) return;
    const p = inPhoto(e), { how, from, box: b } = drag, all = size(), dx = p.x - from.x, dy = p.y - from.y;
    if (how === 'new') chosen({ x: Math.min(p.x, from.x), y: Math.min(p.y, from.y), w: Math.abs(dx), h: Math.abs(dy) });
    else if (how === 'move') chosen({ ...b, x: clamp(b.x + dx, 0, all.w - b.w), y: clamp(b.y + dy, 0, all.h - b.h) });
    else {
      let x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h;
      if (how.includes('w')) x0 = clamp(x0 + dx, 0, x1 - least());
      if (how.includes('e')) x1 = clamp(x1 + dx, x0 + least(), all.w);
      if (how.includes('n')) y0 = clamp(y0 + dy, 0, y1 - least());
      if (how.includes('s')) y1 = clamp(y1 + dy, y0 + least(), all.h);
      chosen({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
  });
  const dragDone = e => {
    if (!drag) return;
    const { box: old, was } = drag;
    drag = null;
    if (e.type === 'pointercancel' || box.w < least() || box.h < least()) { box = old; boxIsOurs = was; showBox(); }      // a click, not a box
  };
  $('photo').addEventListener('pointerup', dragDone);
  $('photo').addEventListener('pointercancel', dragDone);
  $('box').addEventListener('keydown', e => {
    const way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!way) return;
    e.preventDefault();
    const all = size(), d = Math.max(all.w, all.h) * 0.01, dx = way[0] * d, dy = way[1] * d;
    if (e.shiftKey) chosen({ ...box, w: clamp(box.w + dx, least(), all.w - box.x), h: clamp(box.h + dy, least(), all.h - box.y) });
    else chosen({ ...box, x: clamp(box.x + dx, 0, all.w - box.w), y: clamp(box.y + dy, 0, all.h - box.h) });
  });

  /* ---- step 3: the result ---- */

  /** Opens the selected part, unless it is open already. */
  function cut() {
    const x = Math.floor(box.x), y = Math.floor(box.y), area = inside({ x, y, w: Math.ceil(box.x + box.w) - x, h: Math.ceil(box.y + box.h) - y });
    const key = JSON.stringify([area, angle]);
    if (job && key === cutBox) return;
    if (job) { job.close(); job = null; }
    result = null; outCanvas.width = outCanvas.height = 1;
    say('info', 'Removing the background…');
    try {
      const opened = openPart(area, PART_PIXELS);
      job = opened.job; part = { x: area.x, y: area.y, k: opened.k }; cutBox = key;
    } catch { tooLarge(); return; }
    refresh();
  }
  function tooLarge() { display({ empty: true }); say('info', 'This photo could not be processed. It may be too large for this device.', true); }

  const exact = () => scale === 'exact' ? { w: clamp(Math.round(Number($('exactW').value)) || 300, 16, 4000), h: clamp(Math.round(Number($('exactH').value)) || 100, 16, 4000) } : null;
  function settings() {
    const o = { stray: $('stray').checked, strength: 100 - Number($('remove').value) };
    for (const id of SLIDERS) o[id] = Number($(id).value);
    o.color = inkMode === 'pick' ? [1, 3, 5].map(i => parseInt($('inkColor').value.slice(i, i + 2), 16)) : INKS[inkMode];
    o.erase = strokes.flat().map(d => ({ x: (d.x - part.x) * part.k, y: (d.y - part.y) * part.k, r: d.r * part.k }));
    const fit = exact();               // an exact size is reached by shrinking, so it is made at least that large first
    o.scale = !fit ? Number(scale) : result ? clamp(Math.ceil(Math.min(fit.w / result.crop.w, fit.h / result.crop.h)), 1, 4) : 2;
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
      if (!used) break;
      try {
        const r = await used.render(settings());
        if (used === job && !again && !stroke) display(r);          // the end of the stroke asks for a new run
      } catch {
        if (used === job && !again) tooLarge();
      }
    }
    running = false;
    $('out').classList.remove('busy');
    ready(Boolean(result));
  }

  function ready(yes) { document.querySelectorAll('[data-save]').forEach(b => { b.disabled = !yes; }); $('undoBtn').disabled = !strokes.length; }

  function display(r) {
    result = r.empty ? null : r;
    say('saveStatus', '');
    if (!result) {
      outCanvas.width = outCanvas.height = 1;
      say('info', strokes.length ? 'Nothing is left. Undo the eraser, or lower Background removal.' : 'No signature here. Lower Background removal, or go back and check the box.', true);
      return;
    }
    outCanvas.width = r.width; outCanvas.height = r.height;
    outCanvas.getContext('2d').putImageData(new ImageData(r.data, r.width, r.height), 0, 0);
    r.data = null;                                   // the canvas has the pixels now
    const cm = px => (px / 300 * 2.54).toFixed(1), fit = exact();
    if (fit) say('info', `Saved as exactly ${fit.w} × ${fit.h} px; the free space stays empty.`);
    else say('info', `${r.width} × ${r.height} px, sharp in print up to ${cm(r.width)} × ${cm(r.height)} cm (300 dpi)` + (r.scale < Number(scale) - 0.01 ? `. Limited to ${r.scale.toFixed(1)}×, the most a browser can hold.` : ''));
    if (comparing()) drawBefore();
  }

  const comparing = () => $('beforeBtn').getAttribute('aria-pressed') === 'true';
  function drawBefore() {
    const c = result.crop, area = { x: part.x + c.x / part.k, y: part.y + c.y / part.k, w: c.w / part.k, h: c.h / part.k };
    drawPart(beforeCanvas, area, Math.min(1, 1600 / Math.max(area.w, area.h)));
    if (outCanvas.offsetWidth) beforeCanvas.style.width = outCanvas.offsetWidth + 'px';      // both the same size, so nothing jumps
  }
  $('beforeBtn').addEventListener('click', () => {
    const on = !comparing() && Boolean(result);
    if (on) drawBefore();
    $('beforeBtn').setAttribute('aria-pressed', String(on));
    $('beforeBtn').textContent = on ? 'Show result' : 'Show original';
    beforeCanvas.hidden = !on; outCanvas.hidden = on; $('ring').hidden = true;
  });

  /* ---- controls ---- */

  let timer = 0;
  const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 120); };
  function showSliders() { for (const id of ['remove', ...SLIDERS]) $(id).nextElementSibling.textContent = $(id).value + '%'; }
  function reset() {
    for (const id of SLIDERS) $(id).value = OTSignature.DEFAULTS[id];
    $('remove').value = 100 - OTSignature.DEFAULTS.strength;
    $('stray').checked = OTSignature.DEFAULTS.stray;
    showSliders();
  }
  $('sliders').addEventListener('input', e => { if (e.target.type === 'range') { showSliders(); soon(); } });
  $('stray').addEventListener('change', refresh);
  $('resetBtn').addEventListener('click', () => { reset(); refresh(); });
  function segment(id, value, change) {
    press(id, value);
    $(id).addEventListener('click', e => { const b = e.target.closest('button'); if (b) { press(id, b.dataset.v); change(b.dataset.v); } });
  }
  segment('onSeg', 'clear', v => { $('out').dataset.on = v; });
  segment('scaleSeg', scale, v => { scale = v; $('exactRow').hidden = v !== 'exact'; refresh(); });
  segment('inkSeg', inkMode, v => { inkMode = v; $('inkColor').hidden = v !== 'pick'; refresh(); });
  for (const id of ['inkColor', 'exactW', 'exactH']) $(id).addEventListener('input', soon);
  for (const [id, side] of [['exactW', 'w'], ['exactH', 'h']]) $(id).addEventListener('change', () => { $(id).value = exact()[side]; });
  reset();

  /* ---- eraser ---- */

  $('eraseBtn').addEventListener('click', () => {
    erasing = !erasing;
    if (erasing && comparing()) $('beforeBtn').click();
    $('eraseBtn').setAttribute('aria-pressed', String(erasing));
    $('eraseBtn').classList.toggle('btn-primary', erasing); $('eraseBtn').classList.toggle('btn-secondary', !erasing);
    $('out').classList.toggle('erasing', erasing);
    $('brush').hidden = !erasing; $('ring').hidden = true;
  });
  $('undoBtn').addEventListener('click', () => { strokes.pop(); refresh(); });

  let last = null;
  function erase(e) {
    const r = outCanvas.getBoundingClientRect(), k = outCanvas.width / r.width, radius = Number($('brush').value) / 2 * k;
    const to = { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k }, from = last || to;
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

  /** The picture to save: the result, or the result in the middle of a picture of the exact size. */
  function finished(paper) {
    const fit = exact();
    if (!fit && !paper) return outCanvas;
    const c = canvasOf(fit ? fit.w : outCanvas.width, fit ? fit.h : outCanvas.height), ctx = c.getContext('2d');
    if (paper) { ctx.fillStyle = paper; ctx.fillRect(0, 0, c.width, c.height); }
    const k = Math.min(c.width / outCanvas.width, c.height / outCanvas.height), w = outCanvas.width * k, h = outCanvas.height * k;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(outCanvas, (c.width - w) / 2, (c.height - h) / 2, w, h);
    return c;
  }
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

  onSave('pngBtn', async () => download(await blobOf(finished(), 'image/png'), 'png'));
  onSave('webpBtn', async () => download(await blobOf(finished(), 'image/webp', 1), 'webp'));
  onSave('jpgBtn', async () => download(await blobOf(finished('white'), 'image/jpeg', 0.92), 'jpg'));
  onSave('svgBtn', async () => {
    say('saveStatus', 'Drawing the outlines…');
    const v = await job.trace(settings());
    if (v.empty) throw new Error('There is nothing to draw.');
    const ink = '#' + v.ink.map(c => c.toString(16).padStart(2, '0')).join('');
    download(new Blob([`<svg xmlns="http://www.w3.org/2000/svg" width="${v.width}" height="${v.height}" viewBox="0 0 ${v.width} ${v.height}"><path fill="${ink}" fill-rule="evenodd" d="${v.path}"/></svg>\n`], { type: 'image/svg+xml' }), 'svg');
  });
  onSave('copyBtn', async () => {
    if (!navigator.clipboard || !window.ClipboardItem) throw new Error('This browser cannot copy pictures. Use Download PNG.');
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blobOf(finished(), 'image/png') })]);      // the promise keeps Safari's permission
    } catch { throw new Error('The browser did not allow copying. Click into the page and try again, or use Download PNG.'); }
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

  history.replaceState({ sxStep: 1 }, '');           // after a reload there is no photo
  show(1);
})();
