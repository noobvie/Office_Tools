/* The Convert tab: a list of photos, one set of output settings, one queue.
   Per photo only the File, the prepared blob, a thumbnail, statistics and the result blob are kept,
   never pixels. Global icBatch. */
const icBatch = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const { FORMATS, accept, methodHint, prepare } = OTPhotoFormats;
  const { OUTPUTS } = OTPhotoBatch;

  /* An item: { file, opened: Promise, prepared, recipe, thumb, auto, state, error, result, row }
       state    waiting -> opening -> ready -> converting -> ready; or unusable (it could not be opened)
       thumb    a small copy as a blob, without Auto Enhance
       auto     this photo's own { on, strength }, or null = the setting for all photos
       error    of opening or of the last conversion
       result   { blob, width, height, note, key }; key says which settings it was made with */
  const items = [];
  let opening = Promise.resolve();          // photos are opened one after another
  let running = false;

  /* ── settings ── */

  const allPhotos = OTPhotoUi.strengthControl(
    { toggle: $('icAuto'), range: $('icStrength'), output: $('icStrengthValue') }, setAutoForAll);
  let autoWasOn = allPhotos.value.on;

  /** Switching it on or off is meant for every photo. The strength leaves photos with their own setting alone. */
  function setAutoForAll({ on }) {
    const own = on === autoWasOn ? [] : items.filter(item => item.auto).map(item => ({ item, auto: item.auto }));
    autoWasOn = on;
    for (const { item } of own) item.auto = null;
    if (own.length) {
      const what = own.length === 1 ? `${own[0].item.file.name} had its own setting. It was` : `${own.length} photos had their own settings. They were`;
      notice.offer(`${what} replaced.`, () => {
        for (const { item, auto } of own) item.auto = item.auto || auto;
        changed();
      });
    }
    changed();
  }

  const autoOf = item => item.auto || allPhotos.value;

  function editsOf(item) {
    const { on, strength } = autoOf(item);
    return { auto: on ? OTEnhance.atStrength(item.recipe, strength / 100) : null };
  }

  function settingsOf(item) {
    const format = $('icFormat').value;
    return {
      format,
      quality: OUTPUTS[format].lossy ? Number($('icQuality').value) : 100,
      longest: Number($('icLongest').value),
      ...editsOf(item),
    };
  }

  const keyOf = settings => JSON.stringify(settings);
  /** The result is there and was made with the settings shown now. */
  const isCurrent = item => !!item.result && item.result.key === keyOf(settingsOf(item));
  const usable = () => items.filter(item => item.state !== 'unusable');

  /* ── messages ── */

  const notice = OTPhotoUi.noticeBar({ box: $('icNotice'), text: $('icNoticeText'), undo: $('icUndo'), close: $('icNoticeClose') });

  // What the last click did, before and after the line about the list. Out of date after any change.
  let remarks = { before: '', after: '' };

  function changed() {
    remarks = { before: '', after: '' };
    refresh();
  }

  /** How far the list is. Made from the photos themselves, so it stays true when settings or photos change. */
  function status() {
    const failed = items.filter(item => item.state === 'ready' && item.error).length;
    const done = results().length, outdated = items.filter(item => item.result && !item.error && !isCurrent(item)).length;
    if (!done && !failed) {
      if (outdated) return 'Settings changed. Convert again to download.';
      if (items.some(item => item.state === 'waiting' || item.state === 'opening')) return `Opening ${OTPhotoUi.describeCount(items.length)}…`;
      return items.length ? `${OTPhotoUi.describeCount(items.length, items.length - usable().length)}.` : '';
    }
    return [
      remarks.before,
      OTPhotoUi.describeRun({ done, total: items.length, verb: 'converted', failed, unopened: items.length - usable().length }),
      outdated && `${outdated} changed since: convert again.`,
      remarks.after,
    ].filter(Boolean).join(' ');
  }

  /* ── the list ── */

  const pictures = OTPhotoBatch.livePictures({
    source: ({ thumb, prepared }) => thumb && { blob: thumb, width: prepared.width, height: prepared.height },
    look(item) {
      const edits = editsOf(item);
      return { edits, key: JSON.stringify(edits) };
    },
    show(item, src) { Object.assign(item.row.querySelector('img'), { src, hidden: false }); },
  });

  function addFiles(files) {
    for (const file of files) {
      const item = {
        file, prepared: null, recipe: null, thumb: null, auto: null,
        state: 'waiting', error: '', result: null, row: makeRow(),
      };
      items.push(item);
      bindRow(item);
      openLater(item);
    }
    showRows();
    changed();
  }

  const showRows = () => $('icList').replaceChildren(...items.map(item => item.row));
  const openLater = item => { item.opened = opening = opening.then(() => open(item)); };

  /** Never rejects: a photo that cannot be opened says so in its row, and the next one is opened. */
  async function open(item) {
    if (item.state !== 'waiting' || !items.includes(item)) return;    // removed while it waited; if it comes back, so does its turn
    item.state = 'opening';
    refresh();
    try {
      const prepared = await prepare(item.file);
      const { blob, stats } = await OTPhotoBatch.thumbnail(prepared.blob);
      Object.assign(item, { prepared, recipe: OTEnhance.autoRecipe(stats), thumb: blob, state: 'ready' });
    } catch (e) {
      Object.assign(item, { state: 'unusable', error: e.message });
    }
    refresh();
  }

  function remove(removed) {
    OTPhotoUi.removeWithUndo(notice, items, removed, {
      nameOf: item => item.file.name,
      onGone: pictures.forget,
      onBack() {
        items.filter(item => item.state === 'waiting').forEach(openLater);
        showRows();
        changed();
        OTPhotoUi.passFocus(notice.undo, $('icDrop'));
      },
    });
    showRows();
    changed();
  }

  function removeOne(item) {
    const next = item.row.nextElementSibling || item.row.previousElementSibling;
    remove([item]);
    // Keep the keyboard focus near where it was.
    (next ? next.querySelector('.ic-remove') : notice.undo).focus();
  }

  const makeRow = () => $('icRow').content.firstElementChild.cloneNode(true);

  function bindRow(item) {
    const { row, file } = item;
    row.querySelector('.ic-name').textContent = file.name;
    row.querySelector('.ic-name').title = file.name;
    row.querySelector('.ic-thumb').setAttribute('aria-label', 'Preview ' + file.name);
    row.querySelector('.ic-remove').setAttribute('aria-label', 'Remove ' + file.name);
    row.querySelector('.ic-save').setAttribute('aria-label', 'Download converted ' + file.name);
    row.querySelector('.ic-thumb').addEventListener('click', () => icPreview.show(item));
    row.querySelector('.ic-remove').addEventListener('click', () => removeOne(item));
    row.querySelector('.ic-save').addEventListener('click', () => {
      const { blob, name } = results().find(r => r.item === item);
      OTPhotoBatch.saveBlob(blob, name);
    });
  }

  const STATES = { ...OTPhotoUi.STATES, converting: 'Converting…' };

  function paintRow(item) {
    const { row, file, prepared, state } = item;
    const done = state === 'ready' && isCurrent(item);
    const shown = done ? 'done' : state === 'unusable' || (state === 'ready' && item.error) ? 'failed' : state;
    row.dataset.state = shown;
    row.querySelector('.ic-state').textContent = STATES[shown];

    const facts = (size, bytes) => (size ? `${size.width} × ${size.height}, ` : '') + otFmtSize(bytes);
    const { on, strength } = autoOf(item);
    let line = facts(prepared, file.size);
    if (done) {
      const { width, height, blob } = item.result;
      const resized = width !== prepared.width || height !== prepared.height;
      line += ' → ' + facts(resized && item.result, blob.size);
    }
    if (prepared && on && strength) line += ` · enhance ${strength}%`;
    else if (item.auto) line += ' · enhance off';
    if (item.auto) line += ' (own setting)';
    row.querySelector('.ic-meta').textContent = line;

    const note = row.querySelector('.ic-note');
    note.textContent = item.error || [prepared && prepared.warning, done && item.result.note].filter(Boolean).join(' ');
    note.classList.toggle('ic-error', !!item.error);
    row.querySelector('.ic-thumb').disabled = !prepared;
    row.querySelector('.ic-remove').disabled = running;
    row.querySelector('.ic-save').hidden = !done;
  }

  /** Shows the state of everything. Cheap: text, and the pictures only once the user pauses. */
  function refresh() {
    items.forEach(paintRow);
    pictures.update(items);
    $('icWork').hidden = !items.length;
    const size = otFmtSize(items.reduce((sum, item) => sum + item.file.size, 0));
    $('icCount').textContent = `${OTPhotoUi.describeCount(items.length, items.length - usable().length)} · ${size}`;

    const format = $('icFormat').value;
    $('icQualityGroup').hidden = !OUTPUTS[format].lossy;
    $('icQualityValue').textContent = $('icQuality').value;
    $('icUnchangedHint').hidden = format !== 'jpg' || !items.some(item => item.prepared && item.prepared.finished);

    const hints = new Set(usable().map(item => methodHint(item.file, item.prepared)).filter(Boolean));
    $('icMethod').hidden = !hints.size;
    $('icMethod').textContent = [...hints].join(' ');

    $('icSettings').disabled = $('icClear').disabled = running;
    $('icDockRow').hidden = running || !items.length;
    $('icNotice').inert = running;
    if (!running) progress.finish(status());
    $('icConvert').disabled = running || !usable().length;
    $('icConvert').textContent = items.length > 1 ? 'Convert all' : 'Convert';
    const ready = results();
    $('icSaveAll').hidden = running || ready.length < 2;
    $('icSaveAll').textContent = OTPhotoBatch.canZip(ready) ? 'Download all (ZIP)' : 'Download all, one by one';
    // The next step stands out: converting, or once that is done, downloading.
    const next = !$('icSaveAll').hidden && ready.length === usable().length ? $('icSaveAll') : $('icConvert');
    for (const button of [$('icConvert'), $('icSaveAll')]) {
      button.classList.toggle('btn-primary', button === next);
      button.classList.toggle('btn-secondary', button !== next);
    }
  }

  /* ── converting and saving ── */

  const progress = OTPhotoUi.progressControl({
    box: $('icProgress'), bar: $('icProgressBar'), text: $('icProgressText'), cancel: $('icCancel'),
  });

  async function convertOne(item, { signal }) {
    await item.opened;
    if (item.state === 'unusable') throw new Error(item.error);
    const settings = settingsOf(item);
    item.state = 'converting';
    item.error = '';
    refresh();
    try {
      item.result = { ...await OTPhotoBatch.process(item, settings, { signal }), key: keyOf(settings) };
    } catch (e) {
      if (!signal.aborted) item.error = e.message;
      throw e;
    } finally {
      item.state = 'ready';
      refresh();
    }
  }

  async function convertAll() {
    const todo = usable().filter(item => !isCurrent(item));
    remarks = { before: '', after: '' };
    if (todo.length) {
      running = true;
      const signal = progress.start();
      refresh();
      OTPhotoUi.passFocus($('icConvert'), $('icCancel'));
      const { cancelled } = await OTPhotoBatch.runQueue(todo, convertOne, { onProgress: progress.update, signal });
      running = false;
      if (cancelled) remarks.before = 'Cancelled.';
    } else {
      remarks.before = 'Nothing new to convert.';
    }
    if (items.length === 1 && remarks.before !== 'Cancelled.') {
      for (const { blob, name } of results()) {
        OTPhotoBatch.saveBlob(blob, name);
        remarks = { before: '', after: `Saved as ${name}.` };
      }
    }
    refresh();
    OTPhotoUi.passFocus($('icCancel'), $('icSaveAll').hidden ? $('icConvert') : $('icSaveAll'));
  }

  /** The files to save, in list order: { item, blob, name }. Names are the same in the ZIP and one by one. */
  function results() {
    const used = new Set();
    return items.filter(item => item.state === 'ready' && isCurrent(item)).map(item => {
      const { blob } = item.result;
      return { item, blob, name: OTPhotoBatch.uniqueName(used, OTPhotoBatch.outputName(item.file.name, blob)) };
    });
  }

  async function saveAll() {
    const files = results();
    $('icSaveAll').disabled = true;
    $('icSaveAll').textContent = OTPhotoBatch.canZip(files) ? 'Building the ZIP…' : 'Saving…';
    const how = await OTPhotoBatch.saveFiles(files, 'photos.zip');
    remarks = { before: '', after: how };
    $('icSaveAll').disabled = false;
    refresh();
    OTPhotoUi.passFocus($('icSaveAll'), $('icSaveAll'));
  }

  /* ── start ── */

  $('icFormat').append(...Object.entries(OUTPUTS).map(([value, { label }]) => new Option(label, value)));
  $('icFormats').append(...FORMATS.map(({ label }) => Object.assign(document.createElement('span'), { className: 'badge badge-primary', textContent: label })));
  $('icLimits').textContent = OTPhotoFormats.limitsText;

  $('icFile').accept = accept;
  OTPhotoUi.bindDropZone($('icDrop'), $('icFile'), addFiles);
  for (const id of ['icFormat', 'icLongest', 'icQuality']) $(id).addEventListener('input', changed);
  $('icConvert').addEventListener('click', convertAll);
  $('icSaveAll').addEventListener('click', saveAll);
  $('icClear').addEventListener('click', () => { remove([...items]); notice.undo.focus(); });

  icPreview.connect({
    items: () => items.filter(item => item.prepared),
    autoOf, editsOf,
    setAuto(item, value) { item.auto = value; changed(); },
  });

  return { add: addFiles };
})();
