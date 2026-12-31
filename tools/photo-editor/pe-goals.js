/* The Quick edits panel: one click for what a photo is needed for, and suggestions for what could be better.
   Global peGoals. Each of them is one step that can be undone. What they decide by is in pe-measure.js. */
const peGoals = (() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const make = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent });

  let open = true;                         // the panel is on screen
  let toldFor = '';                        // keyOf() the photo that the message is about

  /** Changes with everything that is seen of a photo. */
  const keyOf = photo => photo.id + peState.fingerprint(photo) + photo.raw.method + photo.raw.exposure;

  function report(message, kind = '') {
    $('goalStatus').textContent = message;
    $('goalStatus').className = 'status-bar ' + kind;
  }

  /* ── goals ── */

  const WHITE = { kind: 'color', color: '#ffffff' };
  const RULES = 'Compare it with the rules of the office that asks for it.';

  // frame: see peMeasure.frameFor(). back: what comes behind the subject; without it, the background stays.
  const GOALS = [
    { icon: '🛍️', name: 'Product photo', about: 'On white, with a soft shadow', width: 1600, height: 1600,
      frame: { kind: 'object', share: 0.84 }, back: WHITE, shadow: 30, hint: 'Other colors and the shadow are under Background.' },
    { icon: '👤', name: 'Profile picture', about: 'Square, soft background', width: 800, height: 800,
      frame: { kind: 'head', share: 0.5, above: 0.15 }, back: { kind: 'blur', strength: 35 }, shadow: 0, hint: 'Other backgrounds are under Background.' },
    { icon: '🪪', name: 'US passport', about: '2 × 2 inch, white', width: 600, height: 600,
      frame: { kind: 'head', share: 0.6, above: 0.13 }, back: WHITE, shadow: 0, isOfficial: true },
    { icon: '🛂', name: 'EU passport', about: '35 × 45 mm, white', width: 413, height: 531,
      frame: { kind: 'head', share: 0.74, above: 0.09 }, back: WHITE, shadow: 0, isOfficial: true },
    { icon: '📸', name: 'Instagram post', about: '4:5, around the subject', width: 1080, height: 1350, frame: { kind: 'scene', share: 0.8 } },
    { icon: '📱', name: 'Story', about: '9:16, around the subject', width: 1080, height: 1920, frame: { kind: 'scene', share: 0.8 } },
  ];

  const finder = peSubject.finder({
    box: $('goalProgress'), bar: $('goalProgressBar'), text: $('goalProgressText'), cancel: $('goalCancel'),
  });

  /** The subject of the photo on screen -> { mask, problem }. Rejects when the user cancelled. */
  async function lookFor(photo, button) {
    if (photo.cut) return { mask: photo.cut.mask, problem: '' };
    const signal = finder.start();
    OTPhotoUi.passFocus(button, $('goalCancel'));
    try {
      return { mask: await finder.find(peRender.smallCopy(), peRender.size, signal), problem: '' };
    } catch (e) {
      if (signal.aborted) throw new Error('Cancelled. The photo was not changed.');
      return { mask: null, problem: e.message };
    } finally {
      finder.finish();
      OTPhotoUi.passFocus($('goalCancel'), button);
    }
  }

  async function reach(goal, photo, button) {
    const { name, width, height, shadow, hint, isOfficial } = goal, { size } = peRender, wanted = { ...goal.frame, ratio: width / height };
    report('');
    const { mask, problem } = await lookFor(photo, button), subject = mask && peMeasure.subjectOf(mask, size);
    if (!subject && goal.back) throw new Error(problem || 'No clear subject was found.');

    let { back } = goal;
    // A photo that was taken in front of a white wall is better than any cut-out, and offices prefer it.
    const isPlain = isOfficial && !photo.cut && peMeasure.hasPlainBackground(peRender.sample(512), mask, peMeasure.frameFor(subject, size, wanted, false), size);
    if (isPlain) back = null;
    const frame = peMeasure.frameFor(subject, size, wanted, !!back && back.kind !== 'blur');

    const { cut } = photo;
    await peUndo.around(photo, name, async () => {
      if (back) photo.cut = { mask, back, shadow };
      try {
        await peReframe.toFrame(frame, { width, height });
      } catch (e) {
        photo.cut = cut;
        throw e;
      }
    }, `${name}: ${width} × ${height} px.`);
    report([`✅ ${name}: ${width} × ${height} px.`,
      problem && `${problem} So this is the middle of the photo.`,
      isPlain && 'The background is plain already, so it was kept.',
      isOfficial && back && `${RULES} Many, such as the United States, do not accept photos that were changed on a computer. A photo in front of a white wall is safe.`,
      isPlain && RULES,
      width / frame.w > 1.5 && 'This part of the photo had fewer pixels than that, so it can look soft.',
      hint].filter(Boolean).join(' '), 'ok');
    toldFor = keyOf(photo);
  }

  for (const goal of GOALS) {
    const button = make('button', 'goal-btn', ''), icon = make('span', 'goal-icon', goal.icon), words = make('span', '', '');
    button.type = 'button';
    icon.setAttribute('aria-hidden', true);
    words.append(make('strong', '', goal.name), make('span', 'pe-note', goal.about));
    button.append(icon, words);
    button.addEventListener('click', async () => {
      try {
        await peState.onPhoto(photo => reach(goal, photo, button));
      } catch (e) {
        report(e.message, /^Cancelled/.test(e.message) ? '' : 'err');
      }
    });
    $('goalGrid').append(button);
  }

  /* ── suggestions ── */

  const PAUSE_MS = 150;
  const PREVIEW_SIDE = 220;

  // What Auto Enhance would do, by the notes of its recipe. The first one that applies is the title.
  const LIGHT = [['brightened', 'Make it brighter'], ['darkened', 'Make it less pale'], ['white-balance', 'Correct the colors'],
    ['contrast', 'More contrast'], ['saturation', 'Fresher colors']];

  /** What could be better about the photo, at most one of a kind -> [{ title, about, done, change(), settings?, frame?, angle? }]
      The last three say what its picture looks like. */
  function findFixes(photo) {
    const fixes = [], { width, height } = peRender.size;
    if (!photo.auto.on) {
      const recipe = OTEnhance.autoRecipe(peRender.measure()), found = LIGHT.find(([note]) => recipe.notes.includes(note));
      const auto = { on: true, strength: 100 };
      if (found) {
        fixes.push({
          title: found[1], about: OTPhotoUi.describeRecipe(recipe), done: 'Auto Enhance is on.',
          settings: peState.settingsOf({ ...photo, auto }),
          async change() { photo.auto = auto; peRender.update(); peState.changed(); },
        });
      }
    }
    if (photo.cut) return fixes;                     // its background is not what was photographed
    const copy = peRender.sample(512), part = peMeasure.withoutBorder(copy);
    if (part) {
      const frame = { x: part.x * width, y: part.y * height, w: part.w * width, h: part.h * height, angle: 0 };
      fixes.push({ title: 'Cut off the border', about: 'There is an empty border around the picture', done: 'The border was cut off.', frame: part, change: () => peReframe.crop(frame, 0) });
      return fixes;                                  // its lines would hide that the picture inside is tilted
    }
    const angle = peMeasure.tiltOf(copy);
    if (angle) {
      fixes.push({
        title: 'Straighten', about: `Turn it by ${Math.abs(angle)}° to the ${angle > 0 ? 'right' : 'left'}`, done: 'The photo was straightened.', angle,
        change: () => peReframe.crop({ x: width / 2, y: height / 2, w: width, h: height, angle: 0 }, angle),
      });
    }
    return fixes;
  }

  /** Draws what the photo would look like. */
  async function drawFix(canvas, photo, { settings, frame, angle = 0 }) {
    const plain = peRender.sample(PREVIEW_SIDE), { width, height } = plain, full = peRender.size;
    OTEnhance.render(plain.data, width, height, OTEnhance.atScale(settings || peState.settingsOf(photo), width / full.width));
    const ctx = OTPhotoRender.canvasContext(width, height), paint = peBackdrop.painterOf(photo);
    ctx.putImageData(plain, 0, 0);
    if (paint) await paint(ctx);
    const { x, y, w, h } = frame || { x: 0.5, y: 0.5, w: 1, h: 1 };
    Object.assign(canvas, { width: Math.round(w * width), height: Math.round(h * height) });
    const target = canvas.getContext('2d'), scale = peGeometry.coverFactor(plain, angle);
    target.imageSmoothingQuality = 'high';
    target.translate(canvas.width / 2, canvas.height / 2);
    target.rotate(angle * Math.PI / 180);
    target.scale(scale, scale);
    target.drawImage(ctx.canvas, -x * width, -y * height);
    OTPhotoRender.release(ctx.canvas);
  }

  let timer = 0, latest = 0, shownFor = '';

  function checkSoon() {
    if (!open || !peState.photo || keyOf(peState.photo) === shownFor) return;
    latest++;                                        // the pictures of an earlier check are out of date
    clearTimeout(timer);
    timer = setTimeout(check, PAUSE_MS);
  }

  async function check() {
    const { photo } = peState;
    if (!open || !photo) return;
    const mine = ++latest;
    shownFor = keyOf(photo);
    const fixes = findFixes(photo), drawn = [];
    for (const fix of fixes) {
      const button = $('fixItem').content.firstElementChild.cloneNode(true);
      button.querySelector('strong').textContent = fix.title;
      button.querySelector('.pe-note').textContent = fix.about;
      button.addEventListener('click', () => use(fix, button));
      await drawFix(button.querySelector('canvas'), photo, fix);
      if (mine !== latest) return;
      drawn.push(button);
    }
    $('fixList').replaceChildren(...drawn);
    $('fixNote').textContent = fixes.length ? '' : photo.auto.on ? 'Nothing else to suggest.' : 'Nothing to correct: light and colors look good.';
  }

  async function use(fix, button) {
    for (const other of $('fixList').children) other.disabled = true;           // they are for the photo as it was
    report('');
    try {
      await peState.onPhoto(photo => peUndo.around(photo, fix.title, fix.change, fix.done));
      OTPhotoUi.passFocus(button, peState.notice.undo);
    } catch (e) {
      report(e.message, 'err');
      shownFor = '';
      checkSoon();
    }
  }

  let shown = null;

  peState.onChange(photo => {
    if (toldFor && toldFor !== keyOf(photo)) {       // it was undone, or goes on being edited
      toldFor = '';
      report('');
    }
    if (photo !== shown) {
      report('');
      $('fixList').replaceChildren();
      $('fixNote').textContent = '';
      shownFor = '';
    }
    shown = photo;
    checkSoon();
  });

  return {
    /** The panel came on screen, or left it. */
    show(on) {
      open = on;
      checkSoon();
    },
  };
})();
