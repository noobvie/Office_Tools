/* Does the commands of pe-commands.js to the photo on screen, each as one step that can be undone. Global
   peActions. The Quick edits and the prompt box use the same ones. What they decide by is in pe-measure.js. */
const peActions = (() => {
  'use strict';

  const $ = id => document.getElementById(id);

  /* ── goals ── */

  const WHITE = { kind: 'color', color: '#ffffff' };
  const RULES = 'Compare it with the rules of the office that asks for it.';

  // frame: see peMeasure.frameFor(). back: what comes behind the subject; without it, the background stays.
  const GOALS = {
    product: { icon: '🛍️', name: 'Product photo', about: 'On white, with a soft shadow', width: 1600, height: 1600,
      frame: { kind: 'object', share: 0.84 }, back: WHITE, shadow: 30, hint: 'Other colors and the shadow are under Background.' },
    profile: { icon: '👤', name: 'Profile picture', about: 'Square, soft background', width: 800, height: 800,
      frame: { kind: 'head', share: 0.5, above: 0.15 }, back: { kind: 'blur', strength: 35 }, shadow: 0, hint: 'Other backgrounds are under Background.' },
    'us-passport': { icon: '🪪', name: 'US passport', about: '2 × 2 inch, white', width: 600, height: 600,
      frame: { kind: 'head', share: 0.6, above: 0.13 }, back: WHITE, shadow: 0, isOfficial: true },
    'eu-passport': { icon: '🛂', name: 'EU passport', about: '35 × 45 mm, white', width: 413, height: 531,
      frame: { kind: 'head', share: 0.74, above: 0.09 }, back: WHITE, shadow: 0, isOfficial: true },
    post: { icon: '📸', name: 'Instagram post', about: '4:5, around the subject', width: 1080, height: 1350, frame: { kind: 'scene', share: 0.8 } },
    story: { icon: '📱', name: 'Story', about: '9:16, around the subject', width: 1080, height: 1920, frame: { kind: 'scene', share: 0.8 } },
  };

  /* ── the subject ── */

  // The progress is shown where the user asked for it: in the prompt box or below the goals.
  const PLACES = Object.fromEntries(['goal', 'prompt'].map(place => {
    const cancel = $(place + 'Cancel');
    return [place, { cancel, finder: peSubject.finder({ box: $(place + 'Progress'), bar: $(place + 'ProgressBar'), text: $(place + 'ProgressText'), cancel }) }];
  }));

  const CANCELLED = 'Cancelled. The photo was not changed.';

  /** The subject of the photo on screen -> { mask, problem }. Rejects when the user cancelled. */
  async function lookFor(photo, { place, button }) {
    if (photo.cut) return { mask: photo.cut.mask, problem: '' };
    const { finder, cancel } = PLACES[place];
    const signal = finder.start();
    OTPhotoUi.passFocus(button, cancel);
    try {
      return { mask: await finder.find(peRender.smallCopy(), peRender.size, signal), problem: '' };
    } catch (e) {
      if (signal.aborted) throw Object.assign(new Error(CANCELLED), { isCancelled: true });
      return { mask: null, problem: e.message };
    } finally {
      finder.finish();
      OTPhotoUi.passFocus(cancel, button);
    }
  }

  const middleTip = problem => problem && `${problem} So this is the middle of the photo.`;
  const softTip = (width, frame) => width / frame.w > 1.5 && 'This part of the photo had fewer pixels than that, so it can look soft.';

  /** The largest part of the photo with this shape, around the subject -> { frame, tip } */
  async function partOf(photo, ratio, from) {
    const { size } = peRender, whole = { x: size.width / 2, y: size.height / 2, w: size.width, h: size.height };
    if (Math.abs(size.width - size.height * ratio) <= Math.max(1, ratio)) return { frame: whole, isAll: true };
    const { mask, problem } = await lookFor(photo, from);
    return { frame: peMeasure.frameFor(mask && peMeasure.subjectOf(mask, size), size, { kind: 'scene', ratio, share: 0.01 }, false), tip: middleTip(problem) };
  }

  /* ── each command: (command, photo, from) -> { label, change(), said?, tips? }
        label: in Undo. said: what was done, if it is not the label. without change(): why nothing is done ── */

  function refresh() {
    peRender.update();
    peState.changed();
  }

  // less, more: what the user wanted
  const SLIDERS = {
    brightness: ['Darker', 'Brighter'], contrast: ['Less contrast', 'More contrast'], saturate: ['Paler colors', 'Stronger colors'],
    temp: ['Cooler', 'Warmer'], hue: ['Other colors', 'Other colors'], blur: ['Less blur', 'Blurred'], sharpen: ['Less sharp', 'Sharper'],
  };
  /** Black or white, whichever can be read on this part of the photo. */
  async function readableIn({ x, y, w, h }) {
    const { width, height } = peRender.size, inside = (v, most) => Math.min(most - 1, Math.max(0, Math.round(v)));
    let light = 0;
    for (let i = 0; i < 27; i++) {
      const [r, g, b] = await peRender.colourAt({ x: inside(x + w * (i % 9 / 8 - 0.5), width), y: inside(y + h * (Math.floor(i / 9) / 2 - 0.5), height) });
      light += (0.3 * r + 0.59 * g + 0.11 * b) / 27;
    }
    return light > 140 ? '#111111' : '#ffffff';
  }

  const TURNS = { right: [1, 1], left: [-1, 1], around: [1, 2] };

  const ACTIONS = {
    auto: (c, photo) => ({ label: 'Auto Enhance', change() { photo.auto = { on: true, strength: 100 }; refresh(); } }),

    adjust({ what, by, to }, photo) {
      const [least, most] = peCommands.SLIDERS[what], now = photo.adj[what];
      const wanted = to === undefined ? now + by : to, step = what === 'sharpen' ? 0.1 : 1;
      const turned = what === 'hue' ? (wanted + 360) % 360 : wanted;
      const value = Number((Math.round(Math.min(most, Math.max(least, turned)) / step) * step).toFixed(1));
      const label = SLIDERS[what][value > now ? 1 : 0];
      if (value === now) return { said: `${SLIDERS[what][wanted > now ? 1 : 0]}: it is at ${now} already` };
      return { label, said: `${label} (${value})`, change() { photo.adj = { ...photo.adj, [what]: value }; refresh(); } };
    },

    look({ name, strength = 100 }, photo) {
      if (name === 'none') return photo.look ? { label: 'Look removed', change() { photo.look = null; refresh(); } } : { said: 'There is no look to remove' };
      return { label: `${OTLooks.nameOf(name)} look`, change() { photo.look = { id: name, strength }; refresh(); } };
    },

    async background({ kind, color, from: top, to: bottom, strength = 35 }, photo, from) {
      if (kind === 'original') {
        return photo.cut ? { label: 'Original background', change: () => peRender.setCut(null) } : { said: 'The background is the original one' };
      }
      const { mask, problem } = await lookFor(photo, from);
      if (!mask) throw new Error(problem);
      const back = { none: { kind }, color: { kind, color }, gradient: { kind, from: top, to: bottom }, blur: { kind, strength: Math.round(strength) } }[kind];
      const label = { none: 'Background removed', color: 'New background', gradient: 'New background', blur: 'Background blurred' }[kind];
      return { label, change: () => peRender.setCut({ shadow: 0, ...photo.cut, mask, back }), tips: [kind === 'none' && 'Save it as PNG to keep it transparent.'] };
    },

    shadow({ strength }, photo) {
      if (!photo.cut) {
        if (!strength) return { said: 'There is no added shadow. One that is in the photo itself is a job for the Magic eraser' };
        throw new Error('A shadow needs a new background first, for example “white background with a shadow”.');
      }
      return { label: strength ? 'Shadow' : 'No shadow', change: () => peRender.setCut({ ...photo.cut, shadow: Math.round(strength) }) };
    },

    async goal({ name: id }, photo, from) {
      const { name, width, height, shadow, hint, isOfficial, ...goal } = GOALS[id], { size } = peRender, wanted = { ...goal.frame, ratio: width / height };
      const { mask, problem } = await lookFor(photo, from), subject = mask && peMeasure.subjectOf(mask, size);
      if (!subject && goal.back) throw new Error(problem || 'No clear subject was found.');

      let { back } = goal;
      // A photo that was taken in front of a white wall is better than any cut-out, and offices prefer it.
      const isPlain = isOfficial && !photo.cut && peMeasure.hasPlainBackground(peRender.sample(512), mask, peMeasure.frameFor(subject, size, wanted, false), size);
      if (isPlain) back = null;
      const frame = peMeasure.frameFor(subject, size, wanted, !!back && back.kind !== 'blur');

      const { cut } = photo;
      return {
        label: name, said: `${name}: ${width} × ${height} px`,
        async change() {
          if (back) photo.cut = { mask, back, shadow };
          try {
            await peReframe.toFrame(frame, { width, height });
          } catch (e) {
            photo.cut = cut;
            throw e;
          }
        },
        tips: [middleTip(problem),
          isPlain && 'The background is plain already, so it was kept.',
          isOfficial && back && `${RULES} Many, such as the United States, do not accept photos that were changed on a computer. A photo in front of a white wall is safe.`,
          isPlain && RULES,
          softTip(width, frame),
          hint],
      };
    },

    async crop({ width, height }, photo, from) {
      const { frame, tip, isAll } = await partOf(photo, width / height, from), shape = `${width}:${height}`;
      if (isAll) return { said: `The photo is ${shape} already` };
      return { label: 'Crop', said: `Cropped to ${shape}`, change: () => peReframe.crop(frame, 0), tips: [tip] };
    },

    async size({ width, height }, photo, from) {
      const { size } = peRender;
      const w = width || Math.max(1, Math.round(height * size.width / size.height)), h = height || Math.max(1, Math.round(width * size.height / size.width));
      if (w === size.width && h === size.height) return { said: `The photo is ${w} × ${h} px already` };
      OTPhotoFormats.checkPixels(w, h);
      const { frame, tip } = width && height ? await partOf(photo, w / h, from) : { frame: { x: size.width / 2, y: size.height / 2, w: size.width, h: size.height } };
      return { label: 'Resize', said: `${w} × ${h} px`, change: () => peReframe.toFrame(frame, { width: w, height: h }), tips: [tip, softTip(w, frame)] };
    },

    turn({ way }) {
      const [by, times] = TURNS[way];
      return { label: way === 'around' ? 'Upside down' : `Rotate ${way}`, async change() { for (let i = 0; i < times; i++) await peReframe.turn(by); } };
    },

    mirror: ({ axis }) => ({ label: 'Flip', said: axis === 'x' ? 'Flipped' : 'Flipped top to bottom', change: () => peReframe.mirror(axis) }),

    straighten() {
      const { width, height } = peRender.size, angle = peMeasure.tiltOf(peRender.sample(512));
      if (!angle) return { said: 'The photo looks straight already. Crop & Rotate has a slider for it' };
      return { label: 'Straighten', said: `Straightened by ${Math.abs(angle)}°`, change: () => peReframe.crop({ x: width / 2, y: height / 2, w: width, h: height }, angle) };
    },

    trim(c, photo) {
      const { width, height } = peRender.size, part = !photo.cut && peMeasure.withoutBorder(peRender.sample(512));
      if (!part) return { said: 'No empty border was found' };
      return { label: 'Cut off the border', change: () => peReframe.crop({ x: part.x * width, y: part.y * height, w: part.w * width, h: part.h * height }, 0) };
    },

    async text({ text, place = 'bottom', color }, photo) {
      const o = peObjects.textFor(text, place);
      o.color = color || await readableIn(peOverlays.frameOf(peOverlays.create(o)));
      return { label: 'Add text', said: `Text “${text}”`, change: () => peRender.setOverlays([...photo.overlays, peOverlays.create(o)]), tips: ['Move it with the mouse or a finger.'] };
    },

    reset: () => ({ label: 'Reset', said: 'All edits were reset', change: peRender.reset }),
  };

  /**
   * Does one command. Inside peState.onPhoto() only.
   * @param {{place:string, button:HTMLElement}} from  'goal' or 'prompt', and what the user pressed: it gets the
   *   keyboard focus back from Cancel
   * @param {{offers?:boolean}} [options]  offers: show what was done together with Undo
   * @returns {Promise<{said:string, tips:string[], steps:number}>} steps: how many were made that can be undone.
   *   Rejects when it did not work; isCancelled: by the user
   */
  async function perform(command, photo, from, { offers = false } = {}) {
    if (command.do === 'undo') {
      const label = await peUndo.back(photo);
      return { said: label ? `Undone: ${label}` : 'There is nothing to undo', tips: [], steps: label ? -1 : 0 };
    }
    const { label, said = label, change, tips = [] } = await ACTIONS[command.do](command, photo, from);
    if (!change) return { said, tips: [], steps: 0 };
    const kept = await peUndo.around(photo, label, change, offers ? `${said}.` : '');
    return { said, tips: tips.filter(Boolean), steps: kept ? 1 : 0 };
  }

  return { GOALS, perform };
})();
