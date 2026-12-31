/* ---------- Looks: ready-made moods for a photo -------------------------------------------
   Global OTLooks (page), module.exports in node. Needs photo-lut.js.

     OTLooks.list                          // [{ id, name }], the ones of the user's own files last
     OTLooks.settingsOf({ id, strength })  // for OTEnhance.renderBands(): { id, strength: 0..1, lut }
     OTLooks.add(name, OTLut.parseCube(text))

   Each look is a short recipe, and its color table is worked out when it is first needed. They are our own:
   no values, names or files of other products. A recipe has, in the order in which it works:
     mix      black and white: how much red, green and blue count for the brightness
     bands    [{ hue, width, turn, sat, light }]: only the colors within `width` degrees of `hue`. turn = degrees,
              sat and light = 1 for no change
     sat      saturation of all colors; pale = the same, mostly for pale ones, so that strong ones do not glow
     curve    [[in, out], ...] for brightness, a smooth line through these points
     shadows, lights      a tint for the dark and the bright parts, as [r, g, b] to add. The brightness stays */
(function (root) {
  'use strict';

  const RECIPES = [
    { id: 'clear', name: 'Clear', pale: 1.18, curve: [[0, 0], [0.22, 0.21], [0.5, 0.56], [0.78, 0.85], [1, 1]] },
    { id: 'vivid', name: 'Vivid', sat: 1.06, pale: 1.38, curve: [[0, 0], [0.22, 0.17], [0.5, 0.51], [0.78, 0.84], [1, 1]] },
    { id: 'soft', name: 'Soft', sat: 0.88, curve: [[0, 0.06], [0.25, 0.32], [0.5, 0.58], [0.75, 0.79], [1, 0.97]],
      shadows: [0.01, 0, 0.015], lights: [0.015, 0.005, -0.01] },
    { id: 'golden', name: 'Golden', sat: 1.04, pale: 1.1, curve: [[0, 0.01], [0.25, 0.25], [0.5, 0.54], [0.78, 0.83], [1, 0.99]],
      shadows: [0.045, 0.005, -0.05], lights: [0.1, 0.035, -0.12] },
    { id: 'cool', name: 'Cool', sat: 0.92, curve: [[0, 0.01], [0.25, 0.235], [0.5, 0.52], [0.78, 0.82], [1, 1]],
      shadows: [-0.05, 0, 0.06], lights: [-0.05, 0.005, 0.05] },
    { id: 'faded', name: 'Faded', sat: 0.76, curve: [[0, 0.11], [0.25, 0.3], [0.5, 0.52], [0.75, 0.73], [1, 0.92]],
      shadows: [0.005, 0.005, 0.02], lights: [0.035, 0.015, -0.035] },
    { id: 'film', name: 'Film', sat: 0.94, curve: [[0, 0.045], [0.2, 0.18], [0.5, 0.53], [0.8, 0.84], [1, 0.965]],
      bands: [{ hue: 115, width: 60, turn: -10, sat: 0.8, light: 0.97 }], shadows: [-0.025, 0.02, 0.012], lights: [0.05, 0.02, -0.055] },
    { id: 'cinema', name: 'Cinema', sat: 0.95, curve: [[0, 0.02], [0.2, 0.15], [0.5, 0.49], [0.8, 0.83], [1, 0.98]],
      bands: [{ hue: 215, width: 60, turn: -16, sat: 1.05, light: 0.96 }, { hue: 110, width: 55, turn: 14, sat: 0.6, light: 0.92 }],
      shadows: [-0.075, 0.018, 0.075], lights: [0.075, 0.02, -0.075] },
    { id: 'moody', name: 'Moody', sat: 0.74, curve: [[0, 0.035], [0.25, 0.175], [0.5, 0.4], [0.78, 0.73], [1, 0.95]],
      bands: [{ hue: 110, width: 60, turn: -12, sat: 0.6, light: 0.88 }], shadows: [-0.012, 0.008, 0.018], lights: [0.035, 0.01, -0.035] },
    { id: 'forest', name: 'Forest', sat: 0.95, curve: [[0, 0.02], [0.25, 0.215], [0.5, 0.48], [0.78, 0.79], [1, 0.98]],
      bands: [{ hue: 90, width: 65, turn: 22, sat: 0.85, light: 0.88 }], shadows: [-0.03, 0.025, 0.005], lights: [0.035, 0.022, -0.045] },
    { id: 'coast', name: 'Coast', sat: 1.02, curve: [[0, 0.02], [0.25, 0.265], [0.5, 0.56], [0.78, 0.84], [1, 1]],
      bands: [{ hue: 210, width: 60, turn: -14, sat: 1.25, light: 1.04 }], shadows: [-0.045, 0.015, 0.035], lights: [0.022, 0.008, -0.02] },
    { id: 'blush', name: 'Blush', sat: 0.9, curve: [[0, 0.04], [0.25, 0.295], [0.5, 0.57], [0.75, 0.81], [1, 0.99]],
      shadows: [0.04, -0.015, 0.03], lights: [0.05, -0.012, 0.015] },
    { id: 'mono', name: 'Black & white', mix: [0.3, 0.55, 0.15], curve: [[0, 0], [0.22, 0.2], [0.5, 0.52], [0.78, 0.82], [1, 1]] },
    { id: 'ink', name: 'Bold B&W', mix: [0.52, 0.4, 0.08], curve: [[0, 0], [0.22, 0.11], [0.5, 0.49], [0.78, 0.89], [1, 1]] },
    { id: 'sepia', name: 'Sepia', mix: [0.33, 0.52, 0.15], curve: [[0, 0.05], [0.25, 0.26], [0.5, 0.52], [0.78, 0.8], [1, 0.97]],
      shadows: [0.065, 0.01, -0.065], lights: [0.11, 0.02, -0.14] },
  ];

  const MAX_ADDED = 30;                 // a table of 65 has 3 MB, and packs with hundreds of files exist

  const LR = 0.2126, LG = 0.7152, LB = 0.0722;
  const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);
  const luma = (r, g, b) => LR * r + LG * g + LB * b;
  const smooth = (from, to, v) => { const x = clamp01((v - from) / (to - from)); return x * x * (3 - 2 * x); };

  /** A smooth line through points with rising x, that rises wherever the points do (Fritsch-Carlson). */
  function curveThrough(points) {
    const n = points.length, rise = [], slope = [];
    for (let i = 0; i < n - 1; i++) rise.push((points[i + 1][1] - points[i][1]) / (points[i + 1][0] - points[i][0]));
    for (let i = 0; i < n; i++) {
      const a = rise[Math.max(0, i - 1)], b = rise[Math.min(n - 2, i)];
      slope.push(a * b <= 0 ? 0 : 2 * a * b / (a + b));
    }
    return x => {
      let i = 0;
      while (i < n - 2 && x > points[i + 1][0]) i++;
      const [x0, y0] = points[i], [x1, y1] = points[i + 1], h = x1 - x0, t = (x - x0) / h;
      return y0 * (1 + 2 * t) * (1 - t) ** 2 + slope[i] * h * t * (1 - t) ** 2 +
        y1 * t * t * (3 - 2 * t) + slope[i + 1] * h * t * t * (t - 1);
    };
  }

  /** Hue in degrees of a color that is not grey. */
  function hueOf(r, g, b, max, chroma) {
    const h = max === r ? (g - b) / chroma : max === g ? 2 + (b - r) / chroma : 4 + (r - g) / chroma;
    return (h * 60 + 360) % 360;
  }

  /** The color of this hue with the same lowest and highest value. */
  function withHue(hue, min, chroma) {
    const h = ((hue % 360) + 360) % 360 / 60, part = k => {
      const p = (h + k) % 6;                              // up, up, down, low, low, up around the circle
      return min + chroma * clamp01(Math.min(p, 4 - p));
    };
    return [part(2), part(0), part(4)];
  }

  function applyBands(rgb, bands) {
    const [r, g, b] = rgb, max = Math.max(r, g, b), min = Math.min(r, g, b), chroma = max - min;
    if (chroma < 1e-6) return rgb;
    const hue = hueOf(r, g, b, max, chroma);
    let turn = 0, sat = 1, light = 1;
    for (const band of bands) {
      const away = Math.abs(((hue - band.hue + 540) % 360) - 180);
      const weight = smooth(band.width, 0, away) * smooth(0, 0.25, chroma);        // near grey the hue is noise
      turn += band.turn * weight;
      sat *= 1 + (band.sat - 1) * weight;
      light *= 1 + (band.light - 1) * weight;
    }
    const turned = withHue(hue + turn, min, chroma), y = luma(...turned);
    const wanted = luma(r, g, b) * light;                 // another hue must not look brighter or darker by itself
    return turned.map(v => clamp01(wanted + (v - y) * sat));
  }

  /** A tint without brightness of its own. */
  const balanced = tint => { const y = luma(...tint); return tint.map(v => v - y); };

  /** A recipe as a function of one color, all values 0..1. */
  function formulaOf({ mix, bands, sat = 1, pale = 1, curve, shadows = [0, 0, 0], lights = [0, 0, 0] }) {
    const bend = curveThrough(curve), dark = balanced(shadows), bright = balanced(lights);
    return (r, g, b) => {
      let rgb = [r, g, b];
      if (mix) {
        const y = r * mix[0] + g * mix[1] + b * mix[2];
        rgb = [y, y, y];
      } else {
        if (bands) rgb = applyBands(rgb, bands);
        const y = luma(...rgb), chroma = Math.max(...rgb) - Math.min(...rgb);
        const k = sat * (1 + (pale - 1) * (1 - chroma) ** 2);
        rgb = rgb.map(v => clamp01(y + (v - y) * k));
      }
      rgb = rgb.map(bend);
      // Black and white keep only a third of the tint, or a white background would turn yellow.
      const y = clamp01(luma(...rgb));
      const inShadows = (1 - y) ** 2 * (1 - 0.67 * smooth(0.12, 0, y));
      const inLights = y ** 2 * (1 - 0.67 * smooth(0.85, 1, y));
      return rgb.map((v, c) => clamp01(v + dark[c] * inShadows + bright[c] * inLights));
    };
  }

  /* ── the list ── */

  const looks = RECIPES.map(({ id, name }) => ({ id, name }));
  const tables = new Map();                               // id -> table

  function tableOf(id) {
    if (!tables.has(id)) {
      const recipe = RECIPES.find(r => r.id === id);
      if (!recipe) throw new Error('This look does not exist.');
      tables.set(id, root.OTLut.fromFormula(formulaOf(recipe)));
    }
    return tables.get(id);
  }

  const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  /** Adds the user's own table until the page is closed -> its id. The same one again gives the same id. An id
      stays valid for good, because the steps that can be undone may still use it. */
  function add(name, lut) {
    const same = looks.find(({ id, name: n }) => {
      const other = tables.get(id);
      return n === name && other && equal(other.table, lut.table) && other.axes.every((a, c) => equal(a, lut.axes[c]));
    });
    if (same) return same.id;
    const added = looks.length - RECIPES.length;
    if (added >= MAX_ADDED) throw new Error(`You can add up to ${MAX_ADDED} LUTs. Reload the page to start over.`);
    const id = `own-${added + 1}`;
    looks.push({ id, name });
    tables.set(id, lut);
    return id;
  }

  /** What OTEnhance needs for { id, strength }, strength in percent. null when nothing changes. */
  const settingsOf = look => (look && look.strength > 0 ? { id: look.id, strength: look.strength / 100, lut: tableOf(look.id) } : null);

  const api = Object.freeze({
    get list() { return [...looks]; },
    nameOf: id => (looks.find(look => look.id === id) || { name: '' }).name,
    settingsOf, add, formulaOf, RECIPES,
  });
  root.OTLooks = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
