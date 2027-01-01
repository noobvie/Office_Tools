/* The Quick edits panel: one click for what a photo is needed for, and suggestions for what could be better.
   Global peGoals. Each of them is one step that can be undone. The goals are made in pe-actions.js. */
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

  async function reach(name, photo, button) {
    report('');
    const { said, tips } = await peActions.perform({ do: 'goal', name }, photo, { place: 'goal', button }, { offers: true });
    report([`✅ ${said}.`, ...tips].join(' '), 'ok');
    toldFor = keyOf(photo);
  }

  for (const [id, goal] of Object.entries(peActions.GOALS)) {
    const button = make('button', 'goal-btn', ''), icon = make('span', 'goal-icon', goal.icon), words = make('span', '', '');
    button.type = 'button';
    icon.setAttribute('aria-hidden', true);
    words.append(make('strong', '', goal.name), make('span', 'pe-note', goal.about));
    button.append(icon, words);
    button.addEventListener('click', async () => {
      try {
        await peState.onPhoto(photo => reach(id, photo, button));
      } catch (e) {
        report(e.message, e.isCancelled ? '' : 'err');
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
