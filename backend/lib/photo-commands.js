/* The commands that a photo can be given in words, and the check of their arguments. Global peCommands.

   pe-phrases.js makes them from what was typed, the server makes them from what it does not know, pe-actions.js
   does them. The server has the same file as backend/lib/photo-commands.js, because only backend/ is deployed
   there: change both (backend/test/photo-prompt.test.js compares them). */
const peCommands = (() => {
  'use strict';

  const MOST = 10;                          // commands in one go
  const LONGEST_TEXT = 100;

  /** The sliders: smallest and largest value. */
  const SLIDERS = {
    brightness: [50, 200], contrast: [50, 200], saturate: [0, 200], hue: [0, 360], temp: [-50, 50], blur: [0, 20], sharpen: [0, 5],
  };
  const LOOKS = ['clear', 'vivid', 'soft', 'golden', 'cool', 'faded', 'film', 'cinema', 'moody', 'forest', 'coast', 'blush', 'mono', 'ink', 'sepia'];
  const GOALS = ['product', 'profile', 'us-passport', 'eu-passport', 'post', 'story'];

  /* ── kinds of arguments: value -> the checked value, undefined when it cannot be used ── */

  const oneOf = (...names) => v => (names.includes(v) ? v : undefined);
  const number = (least, most) => v => (Number.isFinite(v) ? Math.min(most, Math.max(least, v)) : undefined);
  const whole = (least, most) => v => (Number.isFinite(v) && v >= least && v <= most ? Math.round(v) : undefined);
  const color = v => (/^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : undefined);
  const text = v => (typeof v === 'string' ? v.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, LONGEST_TEXT).trim() : '') || undefined;
  const flag = v => v === true || undefined;

  // args: those it can have. isWhole: has it all it needs?
  const COMMANDS = {
    auto: {},
    // by = more or less than now, to = this value
    adjust: {
      args: { what: oneOf(...Object.keys(SLIDERS)), by: number(-360, 360), to: number(-360, 360) },
      isWhole: c => c.what && (c.by === undefined) !== (c.to === undefined) && c.by !== 0,
    },
    look: { args: { name: oneOf('none', ...LOOKS), strength: number(0, 100) }, isWhole: c => c.name },
    background: {
      args: { kind: oneOf('none', 'color', 'gradient', 'blur', 'original'), color, from: color, to: color, strength: number(5, 100) },
      isWhole: c => c.kind && (c.kind !== 'color' || c.color) && (c.kind !== 'gradient' || (c.from && c.to)),
    },
    shadow: { args: { strength: number(0, 100) }, isWhole: c => c.strength !== undefined },
    goal: { args: { name: oneOf(...GOALS) }, isWhole: c => c.name },
    // the shape of the photo, such as 4 to 5
    crop: { args: { width: number(1, 100), height: number(1, 100) }, isWhole: c => c.width && c.height && Math.max(c.width / c.height, c.height / c.width) <= 10 },
    // in pixels; with only one of them the photo keeps its shape
    size: { args: { width: whole(16, 16384), height: whole(16, 16384) }, isWhole: c => c.width || c.height },
    turn: { args: { way: oneOf('right', 'left', 'around') }, isWhole: c => c.way },
    mirror: { args: { axis: oneOf('x', 'y') }, isWhole: c => c.axis },
    straighten: {},
    trim: {},
    text: { args: { text, place: oneOf('top', 'middle', 'bottom'), color }, isWhole: c => c.text },
    // opens the Magic eraser: what has to be marked by hand
    eraser: { args: { what: text, keep: flag } },
    undo: {},
    reset: {},
  };

  /** One command with only what belongs to it, or null. */
  function checkOne(command) {
    if (!command || typeof command !== 'object' || !Object.hasOwn(COMMANDS, command.do)) return null;
    const { args = {}, isWhole = () => true } = COMMANDS[command.do], checked = { do: command.do };
    for (const [key, valueOf] of Object.entries(args)) {
      if (command[key] === undefined || command[key] === null) continue;
      const value = valueOf(command[key]);
      if (value === undefined) return null;          // a wrong argument: what was meant is not known
      checked[key] = value;
    }
    return isWhole(checked) ? checked : null;
  }

  /** What can be used of a list of commands. */
  const check = list => (Array.isArray(list) ? list.slice(0, MOST).map(checkOne).filter(Boolean) : []);

  const api = Object.freeze({ SLIDERS, LOOKS, GOALS, NAMES: Object.keys(COMMANDS), check });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
