/* All opened photos: reading files, which photo is on screen, removing, and changes to every photo.
   Global peBatch. pe-strip.js shows the list.

   Every photo is data (see pe-state.js); only the one on screen has canvases. Files are read one after
   another, and photos change places inside peState.exclusive(), so two of them can never mix. */
const peBatch = (() => {
  'use strict';

  const { methodHint, prepare } = OTPhotoFormats;

  const photos = [];
  let wanted = null;               // the photo that should be on screen; it may still have to be read
  let reading = null;              // Promise while files are being read
  let complaint = '';              // about a photo that could not be shown; stays readable when another one is shown instead
  const listeners = [];

  const repaint = () => listeners.forEach(show => show());

  /* ── the pictures in the list ── */

  const isOutdated = ({ thumb, edits }) => !!thumb && thumb.edits !== edits;

  const pictures = OTPhotoBatch.livePictures({
    async renew(photo) {
      if (!isOutdated(photo)) return;
      if (photo === peState.photo && photo.edits && !photo.edited) {
        const { edits } = photo;                     // its canvases are ahead of its data
        photo.thumb = { blob: await peRender.copy(), edits };
      } else {
        await makeThumbnail(photo);
      }
    },
    source: ({ thumb, size, prepared }) => thumb && { ...(size || prepared), blob: thumb.blob },
    look(photo) {
      return {
        edits: peState.settingsOf(photo),
        paint: peBackdrop.painterOf(photo),
        key: peState.fingerprint(photo) + !!photo.stats,               // Auto Enhance waits for the statistics
      };
    },
    show(photo, url) {
      photo.thumbUrl = url;
      repaint();
    },
  });

  function changed() {
    pictures.update(photos);
    repaint();
  }

  /* ── reading files ── */

  // Formats that stand for graphics or may be transparent are offered as PNG, photos as JPG.
  const EXPORT_FIRST = { png: 'png', svg: 'png', gif: 'png', tiff: 'png', pdf: 'png', webp: 'webp' };
  const NOTES = {
    gif: 'GIF: only the first frame is opened. An animation is not preserved.',
    svg: 'SVG: opened as pixels. The vector shapes are not preserved.',
    pdf: 'PDF: page 1 is opened as an image.',
  };

  /** What the user should know about this file, for example which picture inside it is used. */
  function noteFor(file, prepared) {
    const { source, warning } = prepared;
    return [NOTES[source] || methodHint(file, prepared), warning].filter(Boolean).join(' ');
  }

  /** Adds files behind the photos that are there. The first photo of all is shown at once. -> the new photos */
  function add(files) {
    const added = files.map(file => peState.create(file));
    complaint = '';                                  // about earlier files
    peState.say('');
    photos.push(...added);
    wanted = wanted || added[0];
    readWaiting();
    return added;
  }

  function readWaiting() {
    reading = reading || readAll().finally(() => { reading = null; changed(); });
    changed();
  }

  async function readAll() {
    const next = () => (wanted && wanted.state === 'waiting' ? wanted : photos.find(p => p.state === 'waiting'));
    const failed = [];
    for (let photo; (photo = next());) {
      await read(photo);
      if (photo.state === 'unusable') failed.push(photo);
    }
    if (failed.length === 1) peState.say(`${failed[0].name}: ${failed[0].error}`, 'err');
    else if (failed.length) peState.say(`${failed.length} files could not be opened. Select one to see why.`, 'err');
  }

  /** Never rejects: a file that cannot be opened is marked, and the next one is read. */
  async function read(photo) {
    const { file } = photo;
    photo.state = 'opening';
    if (photo === wanted) peState.say(`Opening ${photo.name}…`);
    changed();
    try {
      const prepared = await (pePdf.match(file) ? pePdf.prepare(file) : prepare(file, photo.raw));
      Object.assign(photo, {
        prepared, note: noteFor(file, prepared), sourceFormat: EXPORT_FIRST[prepared.source] || 'jpg', state: 'ready',
      });
      peUndo.begin(photo);
    } catch (e) {
      fail(photo, e);
      return;
    }
    if (photo === wanted) await show(photo);         // before its thumbnail: the user is waiting for it
    if (photo.state === 'ready') await makeThumbnail(photo);
  }

  /** Adds photos that were kept with their edits, and shows `first`. */
  async function addReady(ready, first) {
    ready.forEach(peUndo.begin);
    photos.push(...ready);
    show(first);
    for (const photo of ready) if (photos.includes(photo)) await makeThumbnail(photo);
  }

  /** Reads the RAW file of the photo on screen in another way. Inside peState.exclusive() only. Rejects when it
      cannot be read; the photo is as before then. */
  async function readAgain(photo, raw) {
    const prepared = await prepare(photo.file, raw);
    const apply = async () => {
      const sizeNote = await peRender.reread(prepared);
      Object.assign(photo, { raw, note: [noteFor(photo.file, prepared), sizeNote && sizeNote + '.'].filter(Boolean).join(' ') });
    };
    // Everything else about the photo stays, so the message is only for edited pixels.
    const lost = photo.edits ? `${photo.name} was developed anew, without crop, brush and color edits.` : '';
    await peUndo.around(photo, 'RAW setting', apply, lost);
    await makeThumbnail(photo);
  }

  /** The small copy for the list, and the statistics of a photo that is not on screen. */
  async function makeThumbnail(photo) {
    const { edits, edited } = photo;
    try {
      const { blob, stats, transparent } = await OTPhotoBatch.thumbnail(peState.pixelsOf(photo).blob);
      photo.thumb = { blob, edits };
      if (!edited) photo.transparent = transparent;
      // Statistics of other pixels than the photo has now would mislead Auto Enhance.
      if (photo.edits === edits && (!edits || edited)) photo.stats = photo.stats || stats;
    } catch (e) {
      if (!photo.size) fail(photo, e);               // one that was on screen works, with or without a thumbnail
      if (photo.thumb) photo.thumb.edits = edits;    // the picture before stays; no second try
    }
    changed();
  }

  /** A photo that was on screen before keeps its edits and can be tried again; any other is unusable. */
  function fail(photo, { message }, instead) {
    Object.assign(photo, { error: message, state: photo.size ? 'ready' : 'unusable' });
    if (!photos.includes(photo)) return;             // removed meanwhile
    if (photo === wanted) showNear(photo, photos, instead);
    if (photos.length === 1 && !photo.size) photos.length = 0;       // alone, its message says everything
    complaint = `${photo.name}: ${message}`;
    peState.say(complaint, 'err');
    changed();
  }

  /* ── the photo on screen ── */

  /** Shows a photo as soon as it can be. When several are asked for in a row, the last one counts. */
  function show(photo) {
    if (photo.state === 'unusable') {
      peState.say(`${photo.name}: ${photo.error}`, 'err');
      return Promise.resolve();
    }
    wanted = photo;
    changed();
    if (photo.state !== 'ready') return Promise.resolve();           // read() goes on from here
    return peState.exclusive(async () => {
      if (photo === wanted && photo !== peState.photo) await swap(photo);
    });
  }

  /** `photo` cannot be shown: takes `instead`, or the next photo in `order` that can, or none. */
  function showNear(photo, order, instead = peState.photo) {
    const i = order.indexOf(photo);
    wanted = [instead, ...order.slice(i + 1), ...order.slice(0, i).reverse()]
      .find(p => p && p !== photo && photos.includes(p) && p.state !== 'unusable' && !p.error) || null;
    if (wanted) show(wanted);
    else peState.exclusive(async () => { if (!wanted) await swap(null); });
  }

  /** Puts the photo on screen away and shows another one, or none. Inside peState.exclusive() only. */
  async function swap(photo) {
    const previous = peState.photo;
    let stored = false;
    try {
      stored = !!previous && await peRender.store();
    } catch (e) {
      if (photos.includes(previous)) {
        wanted = previous;
        peState.say(`${previous.name} stays open, because its edits could not be stored: ${e.message}`, 'err');
        changed();
        return;
      }
      peState.notice.clear();                        // it was removed, and could only come back without them
    }
    peRender.clear(photo);
    if (photo) {
      peState.say(`Opening ${photo.name}…`);
      changed();
      try {
        const sizeNote = await peRender.open(photo);
        photo.error = '';
        if (sizeNote && !photo.note.includes(sizeNote)) photo.note = `${photo.note} ${sizeNote}.`.trim();
        peState.say(complaint, complaint && 'err');
        complaint = '';
        peState.changed();
      } catch (e) {
        fail(photo, e, previous);
      }
    }
    changed();
    if (stored) makeThumbnail(previous);
  }

  /* ── removing ── */

  function remove(removed) {
    const before = [...photos], shown = wanted;
    OTPhotoUi.removeWithUndo(peState.notice, photos, removed, {
      nameOf: photo => photo.name,
      onGone: pictures.forget,
      onBack() {
        if (shown && removed.includes(shown)) show(shown);
        readWaiting();
      },
    });
    if (removed.includes(shown)) showNear(shown, before);
    changed();
  }

  /* ── every photo ── */

  const usable = () => photos.filter(p => p.state !== 'unusable');

  /** Sets `key`, 'auto', 'look', 'adj' or 'cut', of every photo to valueOf(photo). It is a step in the history of
      each. Undoing it for all leaves photos alone that got another value since. */
  function setForAll(key, valueOf, message) {
    const changes = usable().map(photo => {
      const before = photo[key];
      photo[key] = valueOf(photo);
      peUndo.record(photo);
      return { photo, before, after: photo[key] };
    });
    const refresh = () => { peRender.update(); peState.changed(); };
    peState.notice.offer(message, () => {
      for (const { photo, before, after } of changes) {
        if (photo[key] !== after) continue;
        photo[key] = before;
        peUndo.takenBack(photo);
      }
      refresh();
    });
    refresh();
  }

  peState.onChange(changed);

  return {
    photos, usable, add, addReady, show, remove, setForAll, readAgain,
    get wanted() { return wanted; },
    isReading: () => !!reading,
    onChange(show) { listeners.push(show); },
  };
})();
