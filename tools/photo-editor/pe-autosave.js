/* Keeps the open photos and their edits in this browser, and offers them again on the next visit. Global peAutosave.

   pack() makes plain data of a photo and names the large things that it needs; those are written once. Undo steps are
   not kept. The photo on screen can be ahead of its data after a brush: then its pixels are stored first. */
const peAutosave = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const SWITCH = 'ot-photo-editor-keep';   // 'off' in localStorage: the user does not want it
  const PAUSE_MS = 1000;                   // after the last change
  const PIXELS_PAUSE_MS = 3000;            // when all pixels have to be stored first
  const LOOK_AGAIN_MS = [500, 1500, 4000];
  const OWN_LOOK = /^own-/;

  const isPossible = !!(window.indexedDB && navigator.locks);
  let isOn = isPossible && localStorage.getItem(SWITCH) !== 'off';
  let session = null;                      // { id, letGo } of this page; null until there is something to keep
  let left = [];                           // sessions of closed pages, the latest first
  let isResuming = false;                  // its photos become those of this page

  /* ── a photo as data ── */

  let lastKey = 0;
  const newKey = () => `${Date.now().toString(36)}-${++lastKey}`;
  const partKeys = new WeakMap();          // a file, a mask, a color table -> its key

  /** -> { record, parts: Map key -> value }. The same photo gives the same record again. */
  function pack(photo) {
    const parts = new Map(), { name, note, sourceFormat, transparent, raw, size, auto, adj, look, overlays, sampled, hasTransparency, frame, prepared, edited, cut, stats } = photo;
    const part = value => {
      if (!partKeys.has(value)) partKeys.set(value, newKey());
      parts.set(partKeys.get(value), value);
      return partKeys.get(value);
    };
    const record = {
      name, note, sourceFormat, transparent, raw, size, auto, adj, overlays, sampled, hasTransparency, frame,
      stats: edited && stats,              // measured anew, Auto Enhance could change the colors of an edited photo
      isSaved: peState.isSaved(photo),
      prepared: { ...prepared, blob: part(prepared.blob) },
      file: prepared.method ? part(photo.file) : '',                 // a RAW file can be read in another way later
      edited: edited && { ...edited, blob: part(edited.blob) },
      look: look && { ...look, name: OTLooks.nameOf(look.id), lut: OWN_LOOK.test(look.id) ? part(OTLooks.settingsOf({ ...look, strength: 100 }).lut) : '' },
      cut: cut && {
        shadow: cut.shadow,
        mask: { width: cut.mask.width, height: cut.mask.height, alpha: part(cut.mask.alpha) },
        back: cut.back.image ? { kind: 'photo', image: part(cut.back.image.blob) } : cut.back,
      },
    };
    record.needs = [...parts.keys()];
    return { record, parts };
  }

  /** The other way round: a photo that is ready to be shown. */
  async function unpack({ name, isSaved, prepared, file, edited, look, cut, overlays, needs, ...same }, parts) {
    for (const [key, value] of parts) if (value) partKeys.set(value, key);
    const photo = peState.create(parts.get(file) || new File([], name));
    Object.assign(photo, same, {
      state: 'ready', prepared: { ...prepared, blob: parts.get(prepared.blob) }, overlays: overlays.map(peOverlays.create),
    });
    if (edited) Object.assign(photo, { edits: peState.nextEdit(), edited: { ...edited, blob: parts.get(edited.blob) } });
    if (look) photo.look = { id: look.lut ? OTLooks.add(look.name, parts.get(look.lut)) : look.id, strength: look.strength };
    if (cut) {
      const back = cut.back.image ? { kind: 'photo', image: await peBackdrop.picture(parts.get(cut.back.image)) } : cut.back;
      photo.cut = { mask: peBackdrop.newMask({ ...cut.mask, alpha: parts.get(cut.mask.alpha) }), back, shadow: cut.shadow };
    }
    if (isSaved) photo.saved = peState.fingerprint(photo);
    return photo;
  }

  /* ── keeping them ── */

  const kept = new Map();                  // photo -> { key, print, needs, refused }: what is in the browser of it
  const users = new Map();                 // key of a part that is kept -> the photos that need it
  let written = '';                        // the order and the photo on screen, as they were written last
  let timer = 0, saving = null, again = false;
  let isKept = false, problem = '';

  const { isBehind } = peRender;
  const printOf = photo => JSON.stringify(pack(photo).record);

  function needPart(key, photo) {
    if (!users.has(key)) users.set(key, new Set());
    users.get(key).add(photo);
  }

  /** The photo does not need these parts any more -> the ones that nobody needs now */
  function leaveParts(photo, needs) {
    return needs.filter(part => {
      const list = users.get(part);
      if (!list) return false;
      list.delete(photo);
      return !list.size && users.delete(part);
    });
  }

  async function keepPhoto(photo) {
    const { record, parts } = pack(photo), print = JSON.stringify(record), before = kept.get(photo);
    const missing = [...parts].filter(([key]) => !users.has(key)), wanted = missing.map(([key]) => key).join();
    if (before.print === print || (wanted && before.refused === wanted)) return;       // refused: it would not fit again
    for (const key of parts.keys()) needPart(key, photo);
    const unused = leaveParts(photo, before.needs.filter(key => !parts.has(key)));
    Object.assign(before, { print: '', needs: record.needs, refused: '' });
    try {
      await peStore.putPhoto(session.id, before.key, record, missing, unused);
      before.print = print;
    } catch (e) {
      for (const [key] of missing) users.delete(key);
      Object.assign(before, { needs: record.needs.filter(key => users.has(key)), refused: wanted });
      if (e.name !== 'QuotaExceededError') throw e;
    }
  }

  async function takeSession() {
    const id = peStore.newId();
    session = { id, letGo: await peStore.take(id) };
  }

  async function keepAll() {
    await peState.idle();
    const photos = peBatch.usable().filter(p => p.prepared);
    if (!session && !photos.length) return;
    if (!session) await takeSession();
    const gone = [...kept.keys()].filter(p => !photos.includes(p)).map(photo => {
      const { key, needs } = kept.get(photo);
      kept.delete(photo);
      return { key, needs: leaveParts(photo, needs) };
    });
    if (gone.length) for (const own of kept.values()) own.refused = '';                // there is more room now
    for (const photo of photos) if (!kept.has(photo)) kept.set(photo, { key: newKey(), print: '', needs: [], refused: '' });
    const shown = kept.get(peBatch.wanted) || kept.get(photos[0]);
    const about = { order: photos.map(p => kept.get(p).key), shown: shown ? shown.key : '', name: photos.length ? photos[0].name : '' };
    const changed = photos.filter(p => isBehind(p) || printOf(p) !== kept.get(p).print);
    if (!changed.length && !gone.length && written === JSON.stringify(about)) return;
    // Before the photos: one that no session knows of would stay for good.
    await peStore.putSession(session.id, about, gone);
    written = JSON.stringify(about);
    for (const photo of changed) {
      if (isBehind(photo) && photo === peState.photo && !peRender.hasStroke) await peRender.snapshot();
      if (isBehind(photo)) again = true;                             // it was edited meanwhile
      else if (peBatch.photos.includes(photo)) await keepPhoto(photo);
    }
  }

  /** Writes what is not kept yet. Never rejects. */
  function save() {
    clearTimeout(timer);
    if (!isOn || isResuming) return Promise.resolve();
    if (saving) {
      again = true;
      return saving;
    }
    again = false;
    saving = keepAll().then(() => {
      problem = [...kept.values()].some(own => own.refused) ? 'There is no room in this browser for all photos.' : '';
    }, e => {
      console.warn(e);
      problem = 'This browser could not keep them.';
      again = false;                                 // the next change tries again
    }).then(() => {
      saving = null;
      isKept = peBatch.usable().every(has);
      show();
      if (again) saveSoon();
    });
    return saving;
  }

  function saveSoon() {
    const { photo } = peState;
    isKept = isKept && peBatch.usable().every(p => kept.has(p)) && (!photo || has(photo));
    show();
    if (!isOn) return;
    if ([...kept.keys()].some(p => !peBatch.photos.includes(p))) {
      save();                                        // what the user removed should be gone at once
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(save, photo && isBehind(photo) ? PIXELS_PAUSE_MS : PAUSE_MS);
  }

  /** Is the photo in the browser just as it is now? */
  const has = photo => isOn && kept.has(photo) && !isBehind(photo) && kept.get(photo).print === printOf(photo);

  /** Deletes what is kept of this page. */
  async function forget() {
    clearTimeout(timer);
    if (saving) await saving;
    const mine = session;
    session = null;
    written = '';
    kept.clear();
    users.clear();
    if (!mine) return;
    await peStore.drop(mine.id);
    mine.letGo();
  }

  /* ── the next visit ── */

  function whenText(time) {
    const at = new Date(time), clock = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(time).setHours(0, 0, 0, 0)) / (24 * 3600e3));
    return days < 1 ? `today at ${clock}` : days === 1 ? `yesterday at ${clock}` : `${days} days ago`;
  }

  /** Photos from another page's session, which becomes the one of this page. */
  async function resume() {
    const [latest] = left, letGo = await peStore.take(latest.id);
    if (!letGo) {
      left.shift();
      peState.say('These photos are open in another tab.', 'err');
      return;
    }
    const photos = [];
    let found;
    try {
      found = await peStore.read(latest.id);
      await forget();
    } catch (e) {
      letGo();
      throw e;
    }
    session = { id: latest.id, letGo };
    left.shift();
    for (const { key, record, parts } of found) {
      try {
        const photo = await unpack(record, parts);
        photos.push(photo);
        kept.set(photo, { key, print: '', needs: record.needs, refused: '' });
        for (const part of record.needs) needPart(part, photo);
      } catch (e) {
        console.warn(e);                             // the others are worth more than this one
      }
    }
    peState.say(photos.length < latest.order.length ? 'Some photos could not be opened again.' : '', 'err');
    if (photos.length) await peBatch.addReady(photos, photos.find(p => kept.get(p).key === latest.shown) || photos[0]);
  }

  $('leftOpenBtn').addEventListener('click', async () => {
    isResuming = $('peLeft').inert = true;
    peState.say('Opening your photos…');
    try {
      await resume();
    } catch (e) {
      peState.say('The photos could not be opened again: ' + e.message, 'err');
    }
    isResuming = $('peLeft').inert = false;
    saveSoon();
  });
  $('leftDropBtn').addEventListener('click', () => {
    const { id } = left.shift();
    deleted.add(id);
    show();
    OTPhotoUi.passFocus($('leftDropBtn'), left.length ? $('leftOpenBtn') : $('openDrop'));
    peStore.dropFree(id).catch(e => peState.say('They could not be deleted: ' + e.message, 'err'));
  });

  /* ── the page ── */

  function show() {
    const [latest] = left, open = peBatch.photos.length > 0;
    $('peLeft').hidden = !latest || open;
    if (latest) {
      const more = latest.order.length - 1;
      $('leftText').textContent = `${latest.name}${more ? ` and ${more} more` : ''}, from ${whenText(latest.time)}, with all edits.`;
    }
    $('keepOn').checked = isOn;
    $('keepState').textContent = !isOn || !open ? '' : problem || (isKept ? '✓ Kept' : '');
  }

  $('keepOn').addEventListener('change', async () => {
    isOn = $('keepOn').checked;
    localStorage.setItem(SWITCH, isOn ? 'on' : 'off');
    if (isOn) {
      saveSoon();
      return;
    }
    const others = left.splice(0);
    show();
    await Promise.all([forget(), ...others.map(s => peStore.dropFree(s.id))]).catch(e => peState.say('They could not be deleted: ' + e.message, 'err'));
  });

  peBatch.onChange(saveSoon);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) look();                    // another tab may have been closed
    else if (session || peBatch.photos.length) save();                 // on a phone, this page can be closed at any time now
  });

  /** A private window of some browsers keeps nothing. */
  function giveUp() {
    isOn = false;
    $('peKeep').hidden = true;
    show();
  }

  const deleted = new Set();               // ids of sessions that are on their way out

  /** Finds what closed pages have left. -> true when other pages have photos */
  async function look() {
    if (!isOn || isResuming || peBatch.photos.length) return false;
    const found = await peStore.look();
    if (isOn && !isResuming) left = found.left.filter(({ id }) => !deleted.has(id));
    show();
    return found.busy;
  }

  /** After a reload, the browser can take a moment to see that the page before is closed. */
  async function start() {
    for (const wait of LOOK_AGAIN_MS) {
      if (!await look() || left.length) return;
      await new Promise(resolve => { setTimeout(resolve, wait); });
    }
    await look();
  }

  show();
  if (isPossible) start().catch(giveUp);
  else giveUp();

  return { has, save };
})();
