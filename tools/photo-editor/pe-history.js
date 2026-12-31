/* The steps in which a photo was edited, for undo and redo. Global peHistory, module.exports in node: there is
   no page and there are no pixels in here. pe-undo.js decides what a step is and brings states back.

   A history is { states, at }: what the photo was like at first and after each step, oldest first. `at` is
   the state it is in now; what comes after it can be redone. A state is
     data      peState.stateOf() the photo
     print     peState.fingerprint() of the photo
     label     what the step that led here is called, for the user
     tiles     for a brush: the pixels that the step changed, see pe-tiles.js. Without them, a step that
               changed pixels has data.edited or data.prepared on both sides
     kind, gesture, time      what was changed, during which press of the pointer (0 = none), and when: one
               movement of a slider makes many changes, and is one step */
const peHistory = (() => {
  'use strict';

  const MAX_STEPS = 100;
  const MERGE_MS = 1000;           // for arrow keys, where there is no gesture

  const samePixels = (a, b) => a.data.edits === b.data.edits && a.data.prepared === b.data.prepared;
  const isSame = (a, b) => samePixels(a, b) && a.print === b.print;

  const create = state => ({ states: [{ label: '', kind: '', tiles: null, ...state }], at: 0 });

  /* ── what a step is called ── */

  const SLIDERS = {
    brightness: 'Brightness', contrast: 'Contrast', saturate: 'Saturation', hue: 'Hue', temp: 'Temperature',
    blur: 'Blur', sharpen: 'Sharpen',
  };

  const PLACES = ['x', 'y', 'x1', 'y1', 'x2', 'y2'];

  /** What was done to one text or shape. */
  function describeChange(before, after) {
    const keys = Object.keys(after).filter(key => before[key] !== after[key]);
    if (keys.includes('text')) return 'Edit';
    if (keys.includes('angle')) return 'Turn';
    if (keys.includes('size')) return 'Resize';
    if (!keys.every(key => PLACES.includes(key))) return 'Change';
    const way = (from, to) => after[to] - before[to] - (after[from] - before[from]);
    return 'x' in after || Math.abs(way('x1', 'x2')) + Math.abs(way('y1', 'y2')) < 0.5 ? 'Move' : 'Resize';
  }

  function describeOverlays(before, after) {
    const missing = (list, other) => list.filter(o => !other.some(p => p.id === o.id));
    const added = missing(after, before), gone = missing(before, after), what = o => (o.type === 'text' ? 'text' : 'shape');
    if (added.length + gone.length > 1) return { kind: '', label: 'Edit' };
    if (added.length) return { kind: '', label: 'Add ' + what(added[0]) };
    if (gone.length) return { kind: '', label: 'Remove ' + what(gone[0]) };
    const changed = after.filter(o => !before.includes(o));
    if (!changed.length) return { kind: '', label: 'Change order' };
    if (changed.length > 1) return { kind: '', label: 'Edit' };
    const [o] = changed, label = `${describeChange(before.find(p => p.id === o.id), o)} ${what(o)}`;
    return { kind: label + o.id, label };
  }

  /** What was done to the background, see pe-backdrop.js. */
  function describeCut(before, after) {
    if (!before) return { kind: '', label: after.back.kind === 'none' ? 'Remove background' : 'New background' };
    if (!after) return { kind: '', label: 'Put background back' };
    if (before.mask !== after.mask) return { kind: '', label: 'Edge of the subject' };
    if (before.back !== after.back) return { kind: 'back-' + after.back.kind, label: 'Background' };
    return { kind: 'shadow', label: 'Shadow' };
  }

  /** What differs between two states, other than pixels -> { kind, label }. Only a step with a kind can go
      on in the next change. */
  function describe({ data: a }, { data: b }) {
    const differs = key => JSON.stringify(a[key]) !== JSON.stringify(b[key]);
    const auto = differs('auto'), look = differs('look');
    const sliders = Object.keys(SLIDERS).filter(key => a.adj[key] !== b.adj[key]);
    const overlays = a.overlays.length !== b.overlays.length || a.overlays.some((o, i) => o !== b.overlays[i]);
    const cut = a.cut !== b.cut;
    if (auto + look + (sliders.length > 0) + overlays + cut !== 1) return { kind: '', label: 'Edit' };
    if (auto) return { kind: 'auto', label: 'Auto Enhance' };
    // Trying one look after the other is a step each time.
    if (look) return a.look && b.look && a.look.id === b.look.id ? { kind: 'look', label: 'Look strength' } : { kind: '', label: 'Look' };
    if (overlays) return describeOverlays(a.overlays, b.overlays);
    if (cut) return describeCut(a.cut, b.cut);
    return sliders.length === 1 ? { kind: sliders[0], label: SLIDERS[sliders[0]] } : { kind: '', label: 'Sliders' };
  }

  /* ── adding and leaving out ── */

  // Two presses of the pointer are two steps, however quick. Keys go on for as long as they follow each other.
  const goesOn = (last, next) => !!next.kind && last.kind === next.kind &&
    (next.gesture && last.gesture ? next.gesture === last.gesture : next.time - last.time < MERGE_MS);

  /** Adds the state after a step; what could be redone is gone. -> false when it only went on with the last step */
  function add(history, state) {
    const { states, at } = history;
    states.length = at + 1;
    if (at > 0 && goesOn(states[at], state)) {
      // A slider moved back to where it was: nothing happened.
      if (isSame(states[at - 1], state)) {
        states.pop();
        history.at--;
      } else {
        states[at] = { ...state, tiles: null };
      }
      return false;
    }
    states.push({ tiles: null, ...state });
    history.at++;
    if (state.tiles) dropPixels(states, history.at - 1);
    if (history.at > MAX_STEPS) drop(history);
    return true;
  }

  /** The next step has tiles, so the state before it does not need all of its pixels as a file, unless the step
      that led to it does. */
  function dropPixels(states, i) {
    const state = states[i], needed = i > 0 && !state.tiles && !samePixels(states[i - 1], state);
    if (state.data.edited && !needed) state.data = { ...state.data, edited: null };
  }

  /** Forgets the oldest step, or the last one that could be redone. -> false when there is none */
  function drop(history) {
    const { states } = history;
    if (states.length === 1) return false;
    if (history.at > 0) {
      states.shift();
      history.at--;
      Object.assign(states[0], { label: '', kind: '', tiles: null });
    } else {
      states.pop();
    }
    return true;
  }

  /** What the steps keep in memory, or the browser on disk, apart from the photo as it is now. */
  function bytes({ states, at }) {
    const now = states[at].data, blobs = new Set();
    const kept = new Set(states.flatMap(({ data: { cut } }) => (cut ? [cut.mask, cut.back.image] : [])));
    if (now.cut) [now.cut.mask, now.cut.back.image].forEach(own => kept.delete(own));
    for (const { data } of states) for (const source of [data.edited, data.prepared]) if (source) blobs.add(source.blob);
    for (const source of [now.edited, now.prepared]) if (source) blobs.delete(source.blob);
    let sum = 0;
    for (const { size } of blobs) sum += size;
    for (const own of kept) if (own) sum += own.bytes;
    for (const { tiles } of states) if (tiles) sum += tiles.bytes;
    return sum;
  }

  const api = Object.freeze({
    create, add, drop, bytes, describe, isSame, samePixels, MAX_STEPS, MERGE_MS,
    /** The names of the steps that can be taken back and done again, or ''. */
    undoLabel: ({ states, at }) => (at > 0 ? states[at].label : ''),
    redoLabel: ({ states, at }) => (at + 1 < states.length ? states[at + 1].label : ''),
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
