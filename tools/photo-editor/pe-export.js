/* Saving: the photo on screen, or all of them. One format and quality for both. Global peExport. */
const peExport = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const { OUTPUTS } = OTPhotoBatch;
  const SUFFIX = '_edited', ZIP_NAME = 'photos_edited.zip';

  let chosen = '';                         // a key of OUTPUTS; '' until the first photo is opened
  const isBatch = () => peBatch.photos.length > 1;

  /** Only PNG keeps transparent parts. For a file that came with some, a user with one photo may still
      choose white instead; in a batch nobody looks at each photo, so there they are kept. */
  const formatFor = photo => (photo.hasTransparency || (photo.transparent && isBatch()) ? 'png' : chosen);

  const qualityFor = format => (OUTPUTS[format].lossy ? Number($('exportQuality').value) : 100);

  /* ── the settings ── */

  function show() {
    const { photo } = peState, several = isBatch(), select = $('exportFmt');
    if (!peBatch.photos.length) chosen = '';
    if (peBatch.photos.includes(photo)) chosen = chosen || photo.sourceFormat;      // not one on its way out

    const png = !!photo && formatFor(photo) === 'png' && chosen !== 'png';
    const locked = !!photo && photo.hasTransparency && !several;
    select.value = locked ? 'png' : chosen || 'jpg';
    select.disabled = locked;
    select.title = locked ? 'Only PNG keeps the transparent parts of this photo' : '';
    $('exportNote').hidden = !several || !png;
    $('qualityWrap').hidden = !OUTPUTS[select.value].lossy;
    $('exportQualityVal').textContent = $('exportQuality').value + '%';

    $('downloadBtn').textContent = several ? '💾 Download this photo' : '💾 Download';
    $('downloadBtn').classList.toggle('btn-primary', !several);
    $('downloadBtn').classList.toggle('btn-secondary', several);
    $('saveAllBtn').disabled = peBatch.isReading() || !peBatch.usable().length;
  }

  $('exportFmt').append(...Object.entries(OUTPUTS).map(([value, { label }]) => new Option(label, value)));
  $('exportFmt').addEventListener('change', () => { chosen = $('exportFmt').value; show(); });
  $('exportQuality').addEventListener('input', show);

  /* ── one photo ── */

  const download = () => peState.onPhoto(async photo => {
    const format = formatFor(photo), { type, label } = OUTPUTS[format];
    peState.say('Preparing the photo…');
    try {
      const { blob, print } = await peRender.toFile(type, qualityFor(format) / 100);
      const name = OTPhotoBatch.outputName(photo.name, blob, SUFFIX);
      OTPhotoBatch.saveBlob(blob, name);
      photo.saved = print;
      peState.say(`✅ Downloaded as ${name}` + (blob.type === type ? '' : `. This browser cannot write ${label}, so it is a PNG.`), 'ok');
      peState.changed();
    } catch (e) {
      peState.say(e.message, 'err');
    }
  });

  $('downloadBtn').addEventListener('click', () => {
    peCrop.finish();
    download();
  });

  /* ── all photos ── */

  const progress = OTPhotoUi.progressControl({
    box: $('peProgress'), bar: $('peProgressBar'), text: $('peProgressText'), cancel: $('peCancel'),
  });

  /** The finished file of one photo, made from its data: { blob, width, height, note, print }. print = the
      fingerprint of what is in the file. The user can add a text or a shape meanwhile. */
  async function render(photo, { signal }) {
    const format = formatFor(photo), source = peState.pixelsOf(photo);
    const overlays = [...photo.overlays], print = peState.fingerprint(photo);
    photo.state = 'saving';
    photo.error = '';
    peState.changed();
    try {
      if (photo.auto.on && !photo.stats) photo.stats = (await OTPhotoBatch.thumbnail(source.blob, { signal })).stats;
      const out = await OTPhotoBatch.process({ prepared: source },
        { format, quality: qualityFor(format), ...peState.settingsOf(photo) }, {
          signal,
          paint: overlays.length ? ctx => peOverlays.drawAll(ctx, overlays, photo.size) : null,
        });
      const kept = format !== chosen && 'Saved as PNG to keep the transparent parts';
      return { ...out, print, note: [out.note, kept].filter(Boolean).join('. ') };
    } catch (e) {
      if (!signal.aborted) photo.error = e.message;
      throw e;
    } finally {
      photo.state = 'ready';
      peState.changed();
    }
  }

  /** "a.png: Saved as PNG." for one photo, "3 photos: Saved as PNG." for several with the same text. */
  function group(remarks) {
    const names = new Map();
    for (const { photo, text } of remarks) if (text) names.set(text, [...(names.get(text) || []), photo.name]);
    return [...names].map(([text, list]) => `${list.length > 1 ? list.length + ' photos' : list[0]}: ${text.replace(/\.$/, '')}.`);
  }

  // The photos as they were when the line about the last download was written. After an edit it is not true any more.
  let reported = '';
  const lookOfAll = () => peBatch.photos.map(p => p.id + peState.fingerprint(p)).join();
  function forgetReport() {
    if (!reported || reported === lookOfAll()) return;
    reported = '';
    progress.finish('');
  }

  async function saveAll() {
    const todo = peBatch.usable(), unopened = peBatch.photos.length - todo.length;
    reported = '';
    const signal = progress.start();
    peState.say('');
    $('peCancel').focus();
    $('peStrip').inert = true;
    peRender.rest(true);
    try {
      await peRender.store();                        // so that the photo on screen is data like the others
      const outcome = await OTPhotoBatch.runQueue(todo, render, { onProgress: progress.update, signal });
      if (outcome.cancelled) {
        progress.finish('Cancelled. Nothing was downloaded.');
        return;
      }
      const used = new Set();
      const good = outcome.results.filter(r => !r.error);
      const files = good.map(({ item, value: { blob } }) =>
        ({ blob, name: OTPhotoBatch.uniqueName(used, OTPhotoBatch.outputName(item.name, blob, SUFFIX)) }));
      progress.finish('Building the ZIP…');
      const how = files.length ? await OTPhotoBatch.saveFiles(files, ZIP_NAME) : '';
      for (const { item, value } of good) item.saved = value.print;
      const summary = OTPhotoUi.describeRun({
        verb: 'saved', done: good.length, total: todo.length + unopened, failed: todo.length - good.length, unopened,
      });
      progress.finish([summary, how, ...group(outcome.results.map(({ item, value, error }) =>
        ({ photo: item, text: error ? error.message : value.note })))].filter(Boolean).join(' '));
    } catch (e) {
      progress.finish(e.message);
    } finally {
      reported = lookOfAll();
      peRender.rest(false);
      $('peStrip').inert = false;
      peState.changed();
    }
  }

  $('saveAllBtn').addEventListener('click', async () => {
    peCrop.finish();
    await peState.exclusive(saveAll);
    $('saveAllBtn').focus({ preventScroll: true });   // Cancel had the focus, and is gone
  });

  peBatch.onChange(() => { show(); forgetReport(); });
})();
