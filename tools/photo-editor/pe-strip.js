/* The strip of photos above the editor. Shows what pe-batch.js holds. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const strip = $('peStrip');
  const { photos } = peBatch, { notice } = peState;

  const STATES = { ...OTPhotoUi.STATES, edited: '✎ Edited', saving: 'Saving…' };

  function stateOf(photo) {
    if (photo.state === 'unusable' || photo.error) return 'failed';
    if (photo.state !== 'ready') return photo.state;
    if (peState.isSaved(photo)) return 'done';
    return peState.isEdited(photo) ? 'edited' : 'ready';
  }

  /* ── one item per photo ── */

  const items = new Map();                 // photo -> its <li>

  function makeItem(photo) {
    const item = $('peItem').content.firstElementChild.cloneNode(true);
    item.querySelector('.pe-name').textContent = photo.name;
    item.querySelector('.pe-pick').addEventListener('click', () => {
      peCrop.finish();
      // The photo is below the strip on a small screen. Scrolls no further than needed, so the strip stays as
      // well, and not before the photo is there, because every photo has another height.
      peBatch.show(photo).then(() => {
        if (photo.state !== 'unusable' && photo === peBatch.wanted) $('canvasWrap').scrollIntoView({ block: 'nearest' });
      });
    });
    const remove = item.querySelector('.pe-remove');
    remove.setAttribute('aria-label', 'Remove ' + photo.name);
    remove.addEventListener('click', () => {
      const next = item.nextElementSibling || item.previousElementSibling;
      peBatch.remove([photo]);
      // Keep the keyboard focus near where it was.
      (next && !$('pePhotos').hidden ? next.querySelector('.pe-remove') : notice.undo).focus();
    });
    items.set(photo, item);
    return item;
  }

  function paintItem(photo) {
    const item = items.get(photo) || makeItem(photo);
    const state = stateOf(photo), pick = item.querySelector('.pe-pick'), img = item.querySelector('img');
    item.dataset.state = state;
    item.querySelector('.pe-state').textContent = STATES[state];
    pick.title = photo.error ? `${photo.name}: ${photo.error}` : photo.name;
    pick.setAttribute('aria-current', photo === peBatch.wanted);
    img.hidden = !photo.thumbUrl;
    if (photo.thumbUrl && img.src !== photo.thumbUrl) img.src = photo.thumbUrl;
    return item;
  }

  let inView = null;

  /** Scrolls the strip sideways, and never the page, to the photo that was chosen. */
  function scrollToWanted() {
    const { wanted } = peBatch;
    if (wanted === inView || strip.closest('[hidden]')) return;
    inView = wanted;
    const item = items.get(wanted);
    if (!item) return;
    const a = item.getBoundingClientRect(), b = strip.getBoundingClientRect();
    if (a.left < b.left) strip.scrollLeft += a.left - b.left;
    else if (a.right > b.right) strip.scrollLeft += a.right - b.right;
  }

  /* ── all of it ── */

  function countText() {
    const unread = photos.filter(p => p.state === 'waiting' || p.state === 'opening').length;
    return unread ? `Opening ${photos.length - unread + 1} of ${photos.length}…` : OTPhotoUi.describeCount(photos.length, photos.length - peBatch.usable().length);
  }

  /** Cheap enough for every step of a slider: text only, unless photos came or went. */
  function paint() {
    const wanted = photos.map(paintItem);
    if (wanted.length !== strip.children.length || wanted.some((item, i) => item !== strip.children[i])) {
      strip.replaceChildren(...wanted);
      for (const photo of items.keys()) if (!photos.includes(photo)) items.delete(photo);
    }
    const several = photos.length > 1;
    // A single photo needs no list, unless it is one that could not be opened.
    $('pePhotos').hidden = !several && !(photos.length && !peBatch.usable().length);
    document.querySelectorAll('[data-pe-several]').forEach(el => { el.hidden = !several; });
    $('peCount').textContent = countText();
    $('autoAllBtn').disabled = !peBatch.usable().some(p => !p.auto.on);
    scrollToWanted();
  }

  $('clearBtn').addEventListener('click', () => { peBatch.remove([...photos]); notice.undo.focus(); });
  // After it did its work the button is gone.
  notice.undo.addEventListener('click', () => {
    const item = items.get(peBatch.wanted);
    OTPhotoUi.passFocus(notice.undo, item && !$('pePhotos').hidden ? item.querySelector('.pe-pick') : $('addBtn'));
  });

  peBatch.onChange(paint);
})();
