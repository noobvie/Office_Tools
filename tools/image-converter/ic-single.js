/* The Compress and Resize tabs: one photo each, the same decoding and encoding as the Convert tab.
   And what all three tabs share. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const { OUTPUTS } = OTPhotoBatch;
  const outputOptions = () => Object.entries(OUTPUTS).map(([value, { label }]) => new Option(label, value));

  /**
   * Opens the photo dropped on one tab. Its elements are found by the tab's id prefix.
   * onOpen({ file, prepared, url }) runs when it is ready; url shows the photo until the next one is opened.
   */
  function photoTab(prefix, onOpen) {
    const status = $(prefix + 'Status');
    let latest = 0, url = '';
    const say = (message, isError = false) => {
      status.textContent = message;
      status.classList.toggle('ic-error', isError);
    };
    async function open([file]) {
      const mine = ++latest;
      $(prefix + 'Controls').hidden = true;
      say(`Opening ${file.name}…`);
      try {
        const prepared = await OTPhotoFormats.prepare(file);
        if (mine !== latest) return;                                  // another photo was chosen meanwhile
        URL.revokeObjectURL(url);
        url = URL.createObjectURL(prepared.blob);
        say([`${file.name}: ${prepared.width} × ${prepared.height} px, ${otFmtSize(file.size)}.`, prepared.warning].filter(Boolean).join(' '));
        $(prefix + 'Controls').hidden = false;
        onOpen({ file, prepared, url });
      } catch (e) {
        if (mine === latest) say(`${file.name}: ${e.message}`, true);
      }
    }
    $(prefix + 'File').accept = OTPhotoFormats.accept;
    OTPhotoUi.bindDropZone($(prefix + 'Drop'), $(prefix + 'File'), open);
    return { say, open };
  }

  /* ── Compress ── */

  let comp = null, compResult = null, compUrl = '', compTimer = 0, compRun = null;

  function compFormat() {
    if ($('compFormat').value !== 'same') return $('compFormat').value;
    // Formats that browsers cannot write (CR3, HEIC, TIFF ...) become a JPG.
    return Object.keys(OUTPUTS).find(key => OUTPUTS[key].type === comp.file.type) || 'jpg';
  }

  async function compress() {
    clearTimeout(compTimer);
    if (compRun) compRun.abort();                                     // its settings are out of date
    const { signal } = compRun = new AbortController();
    const { file, prepared } = comp;
    const format = compFormat();
    compResult = null;
    $('compSave').disabled = true;
    $('compQualityGroup').hidden = !OUTPUTS[format].lossy;
    $('compAfterSize').textContent = 'Compressing…';
    $('compSaving').textContent = '';
    try {
      const { blob, note } = await OTPhotoBatch.process({ prepared }, { format, quality: Number($('compQuality').value) }, { signal });
      compResult = blob;
      URL.revokeObjectURL(compUrl);
      $('compAfter').src = compUrl = URL.createObjectURL(blob);
      $('compAfterSize').textContent = [otFmtSize(blob.size), note].filter(Boolean).join(' · ');
      const percent = Math.abs(1 - blob.size / file.size) * 100;
      const smaller = blob.size < file.size;
      $('compSaving').textContent = smaller ? `▼ ${percent.toFixed(1)}% smaller` : `▲ ${percent.toFixed(1)}% larger`;
      $('compSaving').className = smaller ? 'size-shrink' : 'size-grow';
      $('compSave').disabled = false;
    } catch (e) {
      if (!signal.aborted) $('compAfterSize').textContent = e.message;
    }
  }

  $('compFormat').append(...outputOptions());
  const compTab = photoTab('comp', photo => {
    comp = photo;
    $('compBefore').src = photo.url;
    $('compBeforeSize').textContent = otFmtSize(photo.file.size);
    $('compAfter').removeAttribute('src');
    compress();
  });
  $('compQuality').addEventListener('input', () => {
    $('compQualityValue').textContent = $('compQuality').value;
    clearTimeout(compTimer);
    compTimer = setTimeout(compress, 250);
  });
  $('compFormat').addEventListener('change', compress);
  $('compSave').addEventListener('click', () => {
    OTPhotoBatch.saveBlob(compResult, OTPhotoBatch.outputName(comp.file.name, compResult, '_compressed'));
  });

  /* ── Resize ── */

  let res = null;
  const keepsRatio = () => $('resLock').getAttribute('aria-pressed') === 'true';

  $('resFormat').append(...outputOptions());
  const resTab = photoTab('res', photo => {
    res = photo;
    $('resThumb').src = photo.url;
    $('resWidth').value = photo.prepared.width;
    $('resHeight').value = photo.prepared.height;
  });

  /** Typing one side sets the other while the lock is on. */
  function follow(from, to, ratio) {
    $(from).addEventListener('input', () => {
      const n = Number($(from).value);
      if (keepsRatio() && n > 0) $(to).value = Math.max(1, Math.round(n * ratio()));
    });
  }
  follow('resWidth', 'resHeight', () => res.prepared.height / res.prepared.width);
  follow('resHeight', 'resWidth', () => res.prepared.width / res.prepared.height);

  $('resLock').addEventListener('click', () => {
    const on = !keepsRatio();
    $('resLock').setAttribute('aria-pressed', on);
    $('resLock').textContent = on ? '🔒' : '🔓';
  });
  $('resFormat').addEventListener('change', () => { $('resQualityGroup').hidden = !OUTPUTS[$('resFormat').value].lossy; });
  $('resQuality').addEventListener('input', () => { $('resQualityValue').textContent = $('resQuality').value; });

  $('resSave').addEventListener('click', async () => {
    const width = Math.round(Number($('resWidth').value)), height = Math.round(Number($('resHeight').value));
    if (!(width >= 1 && height >= 1 && width <= 16000 && height <= 16000)) {
      resTab.say('Enter a width and a height from 1 to 16000.', true);
      return;
    }
    const { file, prepared } = res;
    $('resSave').disabled = true;
    resTab.say('Resizing…');
    try {
      const out = await OTPhotoBatch.process({ prepared }, {
        format: $('resFormat').value, quality: Number($('resQuality').value), width, height,
      });
      const name = OTPhotoBatch.outputName(file.name, out.blob, `_${out.width}x${out.height}`);
      OTPhotoBatch.saveBlob(out.blob, name);
      resTab.say([`${name}: ${otFmtSize(out.blob.size)}.`, out.note].filter(Boolean).join(' '));
    } catch (e) {
      resTab.say(e.message, true);
    }
    $('resSave').disabled = false;
  });

  /* ── the three tabs ── */

  OTPhotoUi.choice(document.querySelectorAll('.tab-btn'));

  // A drop anywhere belongs to the open tab. Without this the browser would leave the page and show the file.
  const openIn = { convTab: icBatch.add, compTab: compTab.open, resTab: resTab.open };
  OTPhotoUi.bindDrop(document.body, files => openIn[document.querySelector('.tab-pane.active').id](files));
})();
