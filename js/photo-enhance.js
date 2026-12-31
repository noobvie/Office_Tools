/* ---------- Photo enhancement: analysis, Auto Enhance, slider maths, band renderer ---
   Global OTEnhance (page and worker), module.exports in node. Touches no DOM at load time;
   only renderBands() uses canvases, and only those it is given or asks for.

     const stats  = OTEnhance.analyse(smallCopy);             // RGBA of a copy at most 512 px wide
     const recipe = OTEnhance.autoRecipe(stats);              // what 100% strength would do
     const settings = { auto: OTEnhance.atStrength(recipe, 0.8), adj: { brightness: 110 } };
     await OTEnhance.renderBands(bitmap, ctx, w, h, settings);

   `settings`: auto = a recipe from atStrength(), or null for off; look = { id, strength: 0..1, lut },
   a color table for photo-lut.js, which has to be loaded then, or null; adj = slider values, where
   anything missing is neutral (see NEUTRAL). Auto Enhance is a layer of its own under the
   sliders: levels and gamma have no honest equivalent in "Brightness %". The look lies between
   the two: it gets a well exposed photo, and the sliders correct what the user sees.

   Pixels are always RGBA in a Uint8ClampedArray and are changed in place. (A plain
   Uint8Array would wrap around instead of clamping.) Alpha is never changed.

   Results depend only on a pixel and its neighbours inside bandPadding(), and every running
   sum is an exact integer. That is why a photo rendered in bands equals the same photo
   rendered whole, byte for byte: no visible seams. */
(function (root) {
  'use strict';

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  // Rec. 709 luma weights
  const LR = 0.2126, LG = 0.7152, LB = 0.0722;

  /** Slider values that change nothing. Units as in the editor: %, %, %, degrees, -50..50, px, 0..5. */
  const NEUTRAL = Object.freeze({
    brightness: 100, contrast: 100, saturate: 100, hue: 0, temp: 0, blur: 0, sharpen: 0,
  });

  const MAX_BLUR = 100;         // the slider ends at 20; this only bounds bandPadding()
  const DEFAULT_BAND_ROWS = 512;

  /* ══ Analysis ══ */

  /**
   * Statistics of a photo, on a 0..1 scale. Pixels that are more than half transparent are ignored.
   * @returns {object|null} null when nothing is visible
   */
  function analyse(rgba) {
    const histogram = new Uint32Array(256);
    let n = 0, sumY = 0, sumY2 = 0, sumChroma = 0, black = 0, white = 0;
    let neutralN = 0, neutralR = 0, neutralG = 0, neutralB = 0;
    let sumU = 0, sumV = 0, sumU2 = 0, sumV2 = 0;

    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] < 128) continue;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const y = LR * r + LG * g + LB * b;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      histogram[y | 0]++;
      n++;
      sumY += y;
      sumY2 += y * y;
      sumChroma += max - min;
      if (max <= 3) black++;
      if (min >= 252) white++;
      const u = (b - y) / 255, v = (r - y) / 255;
      sumU += u; sumV += v; sumU2 += u * u; sumV2 += v * v;
      // Near-neutral midtones show the colour of the light. Colourful things do not.
      if (y > 38 && y < 230 && max - min <= 0.25 * max) {
        neutralN++; neutralR += r; neutralG += g; neutralB += b;
      }
    }
    if (!n) return null;

    const percentile = p => {
      let seen = 0;
      for (let i = 0; i < 256; i++) {
        seen += histogram[i];
        if (seen >= p * n) return i / 255;
      }
      return 1;
    };
    const meanY = sumY / n, meanU = sumU / n, meanV = sumV / n;
    return {
      n, histogram,
      p005: percentile(0.005), p05: percentile(0.05), p50: percentile(0.5),
      p95: percentile(0.95), p995: percentile(0.995),
      mean: meanY / 255,
      sd: Math.sqrt(Math.max(0, sumY2 / n - meanY * meanY)) / 255,
      chroma: sumChroma / n / 255,
      black: black / n, white: white / n,                       // share of clipped pixels
      neutralShare: neutralN / n,
      neutral: neutralN ? [neutralR / neutralN, neutralG / neutralN, neutralB / neutralN] : null,
      // One uniform hue (sepia, a toned print) = a clear mean colour with little spread around it.
      hueMean: Math.hypot(meanU, meanV),
      hueSpread: Math.sqrt(Math.max(0, sumU2 / n - meanU * meanU + sumV2 / n - meanV * meanV)),
    };
  }

  /* ══ Auto Enhance ══ */

  /** White balance gain, levels, gamma and S-curve for one brightness v, all on a 0..1 scale. */
  function toneCurve(v, recipe, gain = 1) {
    const x = Math.pow(clamp((v * gain - recipe.black) / (recipe.white - recipe.black), 0, 1), recipe.gamma);
    return x + (x * x * (3 - 2 * x) - x) * recipe.curve;
  }

  /** How much brighter the photo gets on average, on a 0..1 scale. */
  function brightnessShift({ histogram, n, mean }, recipe) {
    const [r, g, b] = recipe.wb, gain = LR * r + LG * g + LB * b;
    return histogram.reduce((sum, count, i) => sum + count * toneCurve(i / 255, recipe, gain), 0) / n - mean;
  }

  const identityRecipe = () => ({ black: 0, white: 1, gamma: 1, curve: 0, wb: [1, 1, 1], sat: 1, sharpen: 0, notes: [] });

  /**
   * Statistics -> what Auto Enhance does at 100%.
   * notes: what kind of photo it is ('flat', 'low-key', 'high-key', 'toned', 'coloured-light')
   * and what changes ('brightened', 'darkened', 'contrast', 'white-balance', 'saturation';
   * 'good' = nothing but light sharpening).
   */
  function autoRecipe(stats) {
    const out = identityRecipe();
    // Nothing to enhance in one flat colour; stretching it would only amplify noise.
    if (!stats || stats.p995 - stats.p005 < 0.04) {
      out.notes.push('flat');
      return out;
    }
    out.sharpen = 0.35;

    const s = stats;
    const mono = s.chroma < 0.02;
    const toned = s.hueMean > 0.06 && s.hueSpread < 0.35 * s.hueMean;
    const colouredLight = s.neutralShare < 0.02 && s.chroma > 0.2;    // a stage or neon: meant to look like that
    const highKey = s.p05 > 0.60;                                     // even the shadows are bright: snow, white background
    let lowKeyScene = false, brightScene = false;

    // Levels. The limits keep a photo without real black or white from being torn apart.
    out.black = Math.min(s.p005, highKey ? 0.04 : 0.12);
    out.white = Math.min(1, Math.max(s.p995, colouredLight ? 0.80 : 0.45, s.p50 / 0.60));
    if (out.black < 0.012) out.black = 0;
    if (out.white > 0.985) out.white = 1;

    // Exposure: only a median outside the range from the target to 0.68 is moved, and only towards it.
    // No highlights at all = underexposed, and such a photo may become a little brighter.
    const median = clamp((s.p50 - out.black) / (out.white - out.black), 0.01, 0.99);
    const under = clamp((0.92 - s.p995) / 0.30, 0, 1) * (colouredLight ? 0.3 : 1);
    const target = 0.36 + 0.10 * under;
    if (median < target) {
      // Bright highlights in a dark photo mean the exposure was right and the scene is dark (night,
      // low-key), so it gets 35% of the lift. So does an object in front of black: where the median
      // itself is black, a full lift would turn the backdrop grey.
      const backdrop = 1 - clamp((s.p50 - 0.03) / 0.04, 0, 1);
      const full = Math.log(target) / Math.log(median);
      out.gamma = clamp(1 + (full - 1) * (0.35 + 0.65 * under * (1 - backdrop)), 0.55, 1);
      lowKeyScene = under < 0.2;
    } else if (median > 0.68) {
      // Grey shadows mean washed out. Real shadows or blown whites mean a bright scene (a white
      // background, a face against the light), and darkening would only hurt what is in front.
      const washed = highKey || s.white >= 0.25 ? 0 : clamp((s.p05 - 0.20) / 0.25, 0, 1);
      const full = Math.log(0.68) / Math.log(median);
      out.gamma = clamp(1 + (full - 1) * washed, 1, 1.45);
      brightScene = washed < 0.2;
    }

    // Contrast: only when the tones sit close together even after the levels.
    const spread = s.sd / (out.white - out.black);
    out.curve = clamp((0.19 - spread) / 0.12, 0, 1) * 0.35;
    if (lowKeyScene || brightScene) out.curve *= 0.3;

    // White balance: grey world over the near-neutral midtones, 70% of the way at most. A strong
    // cast fades it out, because that is more likely a sunset or a coloured wall than bad light. So
    // does clipped white: it has no cast to correct, and a white background would only get a tint.
    if (!toned && !mono && !highKey && s.neutral && s.neutralShare >= 0.08) {
      const grey = (s.neutral[0] + s.neutral[1] + s.neutral[2]) / 3;
      const cast = Math.max(...s.neutral) / Math.min(...s.neutral) - 1;
      const confidence = clamp((s.neutralShare - 0.08) / 0.25, 0, 1) * clamp((0.30 - cast) / 0.12, 0, 1) *
        clamp((0.30 - s.white) / 0.25, 0, 1);
      if (cast > 0.03) out.wb = s.neutral.map(x => clamp(1 + (grey / x - 1) * 0.7 * confidence, 0.88, 1.14));
    }

    if (!toned && !mono && s.chroma < 0.22) out.sat = 1 + 0.10 * clamp((0.22 - s.chroma) / 0.12, 0, 1);
    if (out.gamma < 0.75) out.sharpen = 0.18;       // lifted shadows are noisy, and sharpening shows it

    if (lowKeyScene) out.notes.push('low-key');
    if (highKey || brightScene) out.notes.push('high-key');
    if (toned) out.notes.push('toned');
    if (colouredLight) out.notes.push('coloured-light');
    // Levels, gamma and white balance can cancel each other out, so the note goes by the outcome.
    const changes = [], shift = brightnessShift(s, out);
    if (shift > 0.03) changes.push('brightened');
    if (shift < -0.03) changes.push('darkened');
    if (out.black > 0 || out.white < 1 || out.curve > 0) changes.push('contrast');
    if (out.wb.some(x => Math.abs(x - 1) > 0.005)) changes.push('white-balance');
    if (out.sat > 1.005) changes.push('saturation');
    out.notes.push(...(changes.length ? changes : ['good']));
    return out;
  }

  /**
   * A recipe at 0..1.5 of its strength; 0 is "no change", 1 the recipe itself. Interpolates, so
   * the photo is not analysed again. The clamps keep an extrapolated recipe usable.
   */
  function atStrength(recipe, strength) {
    const k = Number.isFinite(strength) ? clamp(strength, 0, 1.5) : 0;
    const from1 = x => 1 + (x - 1) * k;
    const black = clamp(recipe.black * k, 0, 0.25);
    return {
      black,
      white: clamp(from1(recipe.white), black + 0.2, 1),
      gamma: clamp(Math.pow(recipe.gamma, k), 0.4, 2.5),
      curve: clamp(recipe.curve * k, 0, 1),                     // above 1 the S-curve would run backwards
      wb: recipe.wb.map(x => clamp(from1(x), 0.7, 1.4)),
      sat: clamp(from1(recipe.sat), 0, 2),
      sharpen: clamp(recipe.sharpen * k, 0, 1),
      notes: recipe.notes ? recipe.notes.slice() : [],
    };
  }

  const isToneNeutral = a => a.black === 0 && a.white === 1 && a.gamma === 1 && a.curve === 0 &&
    a.sat === 1 && a.wb.every(x => x === 1);

  /** White balance, levels, gamma, S-curve (one table per channel), then saturation. */
  function applyTone(rgba, recipe) {
    if (isToneNeutral(recipe)) return;
    const [R, G, B] = recipe.wb.map(gain => {
      const table = new Uint8ClampedArray(256);
      for (let i = 0; i < 256; i++) {
        table[i] = Math.round(toneCurve(i / 255, recipe, gain) * 255);
      }
      return table;
    });
    const sat = recipe.sat;
    for (let i = 0; i < rgba.length; i += 4) {
      let r = R[rgba[i]], g = G[rgba[i + 1]], b = B[rgba[i + 2]];
      if (sat !== 1) {
        const y = LR * r + LG * g + LB * b;
        r = y + (r - y) * sat;
        g = y + (g - y) * sat;
        b = y + (b - y) * sat;
      }
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
    }
  }

  /* ══ Sliders ══ */

  /** Fills in missing or unusable values with neutral ones. */
  function normaliseAdj(adj) {
    const out = {};
    for (const key of Object.keys(NEUTRAL)) {
      const v = adj ? Number(adj[key] ?? NEUTRAL[key]) : NEUTRAL[key];
      out[key] = Number.isFinite(v) ? v : NEUTRAL[key];
    }
    out.blur = Math.round(clamp(out.blur, 0, MAX_BLUR));
    out.sharpen = Math.max(0, out.sharpen);
    return out;
  }

  const isColourNeutral = a => a.brightness === 100 && a.contrast === 100 && a.saturate === 100 &&
    a.hue % 360 === 0 && a.temp === 0;

  /**
   * Brightness, contrast, saturation, hue and temperature (blur and sharpen are separate steps).
   * The first four use the formulas of the CSS filters brightness(), contrast(), saturate() and
   * hue-rotate(), in plain code because Safari has no ctx.filter by default. Temperature is a
   * multiply with orange or blue.
   */
  function applyManual(rgba, adj) {
    const a = normaliseAdj(adj);
    if (isColourNeutral(a)) return;

    const table = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) {
      const v = clamp(i / 255 * a.brightness / 100, 0, 1);
      table[i] = Math.round(clamp((v - 0.5) * a.contrast / 100 + 0.5, 0, 1) * 255);
    }

    const s = a.saturate / 100, doSat = s !== 1;
    const S = [
      0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s,
      0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s,
      0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s,
    ];
    const doHue = a.hue % 360 !== 0;
    const c = Math.cos(a.hue * Math.PI / 180), n = Math.sin(a.hue * Math.PI / 180);
    const H = [
      0.213 + c * 0.787 - n * 0.213, 0.715 - c * 0.715 - n * 0.715, 0.072 - c * 0.072 + n * 0.928,
      0.213 - c * 0.213 + n * 0.143, 0.715 + c * 0.285 + n * 0.140, 0.072 - c * 0.072 - n * 0.283,
      0.213 - c * 0.213 - n * 0.787, 0.715 - c * 0.715 + n * 0.715, 0.072 + c * 0.928 + n * 0.072,
    ];
    const opacity = Math.min(1, Math.abs(a.temp) / 200);
    const [TR, TG, TB] = (a.temp > 0 ? [255, 153, 51] : [51, 153, 255]).map(x => 1 - opacity + opacity * x / 255);
    const byte = x => (x < 0 ? 0 : x > 255 ? 255 : x);        // each CSS filter clamps its own result

    for (let i = 0; i < rgba.length; i += 4) {
      let r = table[rgba[i]], g = table[rgba[i + 1]], b = table[rgba[i + 2]];
      if (doSat) {
        const p = r, q = g, t = b;
        r = byte(S[0] * p + S[1] * q + S[2] * t);
        g = byte(S[3] * p + S[4] * q + S[5] * t);
        b = byte(S[6] * p + S[7] * q + S[8] * t);
      }
      if (doHue) {
        const p = r, q = g, t = b;
        r = byte(H[0] * p + H[1] * q + H[2] * t);
        g = byte(H[3] * p + H[4] * q + H[5] * t);
        b = byte(H[6] * p + H[7] * q + H[8] * t);
      }
      rgba[i] = r * TR;
      rgba[i + 1] = g * TG;
      rgba[i + 2] = b * TB;
    }
  }

  /**
   * Two box blurs with half the radius each, close to a triangle filter reaching exactly `radius`.
   * Colours are weighted by alpha, so invisible pixels (usually black) cannot darken an edge.
   * Alpha itself stays: the outline of a cut-out keeps its shape. Outside the image the border
   * pixel repeats.
   * Only 2 * radius + 2 rows are kept, and a row is overwritten after its last use, so no
   * second copy of the photo is needed.
   */
  function blur(rgba, w, h, radius) {
    const r = Math.round(clamp(radius, 0, MAX_BLUR));
    if (!r || !w || !h) return;
    const r1 = r >> 1, r2 = r - r1, n1 = 2 * r1 + 1, n2 = 2 * r2 + 1;
    const lineLength = w * 4;

    // Horizontal: premultiplied row with repeated borders -> box -> box. Nothing is divided before
    // the very end: the sums stay integers below 2^53, which a double holds exactly.
    const ext = new Float64Array((w + 2 * r) * 4), mid = new Float64Array((w + 2 * r2) * 4);
    const box = (src, size, out, count) => {
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let k = 0; k < size; k++) sum += src[k * 4 + c];
        for (let x = 0; x < count; x++) {
          out[x * 4 + c] = sum;
          sum += (src[(x + size) * 4 + c] || 0) - src[x * 4 + c];      // || 0: one past the end, after the last use
        }
      }
    };
    function readRow(y, out) {
      const start = y * lineLength;
      for (let x = -r; x < w + r; x++) {
        const i = start + clamp(x, 0, w - 1) * 4, o = (x + r) * 4, alpha = rgba[i + 3];
        ext[o] = rgba[i] * alpha;
        ext[o + 1] = rgba[i + 1] * alpha;
        ext[o + 2] = rgba[i + 2] * alpha;
        ext[o + 3] = alpha * 255;
      }
      box(ext, n1, mid, w + 2 * r2);
      box(mid, n2, out, w);
    }

    // Vertical: the same two boxes as running sums over rows.
    const rows1 = Array.from({ length: n1 }, () => new Float64Array(lineLength));
    const rows2 = Array.from({ length: n2 }, () => new Float64Array(lineLength));
    const sum1 = new Float64Array(lineLength), sum2 = new Float64Array(lineLength);
    for (let t = 0; t < h + 2 * r; t++) {
      const in1 = rows1[t % n1];
      for (let i = 0; i < lineLength; i++) sum1[i] -= in1[i];          // the row this slot held n1 steps ago
      readRow(clamp(t - r, 0, h - 1), in1);
      for (let i = 0; i < lineLength; i++) sum1[i] += in1[i];
      if (t < n1 - 1) continue;

      const in2 = rows2[t % n2];
      for (let i = 0; i < lineLength; i++) {
        sum2[i] += sum1[i] - in2[i];
        in2[i] = sum1[i];
      }
      if (t < 2 * r) continue;

      const start = (t - 2 * r) * lineLength;
      for (let i = 0; i < lineLength; i += 4) {
        if (rgba[start + i + 3] === 0) continue;
        const weight = sum2[i + 3];
        rgba[start + i] = sum2[i] * 255 / weight;
        rgba[start + i + 1] = sum2[i + 1] * 255 / weight;
        rgba[start + i + 2] = sum2[i + 2] * 255 / weight;
      }
    }
  }

  /**
   * Auto Enhance's sharpening: 3x3 unsharp mask on brightness only, so edges get no colour
   * fringes. Differences below `threshold` are noise and stay as they are. The outermost
   * pixels are not changed, nor are neighbours of invisible pixels, whose colour means nothing.
   */
  function sharpen(rgba, w, h, amount, threshold = 3) {
    if (!(amount > 0) || w < 3 || h < 3) return;
    const readRow = (y, out) => {
      for (let x = 0, i = y * w * 4; x < w; x++, i += 4) {
        // NaN spreads through the 3x3 sum and fails both comparisons below.
        out[x] = rgba[i + 3] === 0 ? NaN : LR * rgba[i] + LG * rgba[i + 1] + LB * rgba[i + 2];
      }
    };
    let above = new Float32Array(w), row = new Float32Array(w), below = new Float32Array(w);
    readRow(0, above);
    readRow(1, row);
    for (let y = 1; y < h - 1; y++) {
      readRow(y + 1, below);
      for (let x = 1; x < w - 1; x++) {
        const soft = (above[x - 1] + 2 * above[x] + above[x + 1] +
          2 * (row[x - 1] + 2 * row[x] + row[x + 1]) +
          below[x - 1] + 2 * below[x] + below[x + 1]) / 16;
        let edge = row[x] - soft;
        if (edge > threshold) edge -= threshold;
        else if (edge < -threshold) edge += threshold;
        else continue;
        edge *= amount * 2;
        const i = (y * w + x) * 4;
        rgba[i] += edge;
        rgba[i + 1] += edge;
        rgba[i + 2] += edge;
      }
      [above, row, below] = [row, below, above];
    }
  }

  /** The Sharpen slider and brush: a cross-shaped kernel on each channel, strong on purpose. */
  function sharpenManual(rgba, w, h, amount) {
    if (!(amount > 0) || w < 3 || h < 3) return;
    const line = w * 4;
    // Unchanged copies of the row above and the current one; the row below is not written yet.
    let above = rgba.slice(0, line), row = rgba.slice(line, 2 * line);
    for (let y = 1; y < h - 1; y++) {
      const start = y * line;
      const below = rgba.slice(start + line, start + 2 * line);
      for (let x = 4; x < line - 4; x += 4) {
        for (let i = x; i < x + 3; i++) {
          rgba[start + i] = (1 + 4 * amount) * row[i] - amount * (above[i] + below[i] + row[i - 4] + row[i + 4]);
        }
      }
      above = row;
      row = below;
    }
  }

  /* ══ Rendering ══ */

  /** True when rendering with these settings would change no byte. */
  function isNeutral(settings) {
    const { auto, look, adj } = settings || {};
    const a = normaliseAdj(adj);
    return isColourNeutral(a) && a.blur === 0 && a.sharpen === 0 && !(look && look.strength > 0) &&
      (!auto || (isToneNeutral(auto) && !(auto.sharpen > 0)));
  }

  /** All steps in their fixed order, in place. Neutral steps are skipped. Returns `rgba`. */
  function render(rgba, w, h, settings) {
    const { auto, look, adj } = settings || {};
    const a = normaliseAdj(adj);
    if (auto) applyTone(rgba, auto);
    if (look && look.strength > 0) root.OTLut.apply(rgba, look.lut, look.strength);
    applyManual(rgba, a);
    blur(rgba, w, h, a.blur);
    if (auto) sharpen(rgba, w, h, auto.sharpen);
    sharpenManual(rgba, w, h, a.sharpen);
    return rgba;
  }

  /** The same look on a copy scaled by k. Sharpening acts on details of a pixel or two, most of which a
      smaller copy does not show: at visible scales its effect shrinks with k squared. */
  function atScale({ auto, look, adj }, k) {
    const a = normaliseAdj(adj);
    return {
      look,
      auto: auto && { ...auto, sharpen: auto.sharpen * k * k },
      adj: { ...a, blur: a.blur * k, sharpen: a.sharpen * k * k },
    };
  }

  /** Settings as a text that differs when their result does. The id of a look stands for its color table. */
  const keyOf = settings => JSON.stringify(settings, (name, value) => (name === 'lut' ? undefined : value));

  /** Rows above and below a band that its result depends on: one per sharpening, plus the blur's reach. */
  function bandPadding(settings) {
    const { auto, adj } = settings || {};
    const a = normaliseAdj(adj);
    return a.blur + (auto && auto.sharpen > 0 ? 1 : 0) + (a.sharpen > 0 ? 1 : 0);
  }

  /**
   * Splits `height` rows into bands: write rows y .. y+rows, after rendering rows
   * top .. top+height, which include the padding that exists inside the image.
   * @returns {{y:number, rows:number, top:number, height:number}[]}
   */
  function bandPlan(height, bandRows, padding) {
    const step = Math.max(1, Math.floor(bandRows) || DEFAULT_BAND_ROWS);
    const bands = [];
    for (let y = 0; y < height; y += step) {
      const rows = Math.min(step, height - y);
      const top = Math.max(0, y - padding);
      bands.push({ y, rows, top, height: Math.min(height, y + rows + padding) - top });
    }
    return bands;
  }

  function defaultCanvas(w, h) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    return Object.assign(document.createElement('canvas'), { width: w, height: h });
  }

  /**
   * Renders `source` into `destContext` band by band, so that a 45 MP photo never needs its
   * pixels in one 180 MB array.
   *
   * - source: anything drawImage takes, exactly w x h pixels, and not destContext's own canvas:
   *   a band reads rows that the band before it has already written.
   * - Transparent pixels REPLACE what the destination held. For a white background, fill with
   *   globalCompositeOperation 'destination-over' afterwards, not before.
   * - onYield(rowsDone, h) runs after each band and is awaited: progress, and a chance to let
   *   the page breathe. isCancelled() is asked before each band.
   * @returns {Promise<boolean>} false when cancelled; the destination is then partly drawn
   */
  async function renderBands(source, destContext, w, h, settings, options = {}) {
    const { bandRows = DEFAULT_BAND_ROWS, makeCanvas = defaultCanvas, onYield, isCancelled } = options;
    if (isCancelled && isCancelled()) return false;
    if (isNeutral(settings)) {
      destContext.clearRect(0, 0, w, h);
      destContext.drawImage(source, 0, 0);
      if (onYield) await onYield(h, h);
      return true;
    }

    const bands = bandPlan(h, bandRows, bandPadding(settings));
    const canvas = makeCanvas(w, Math.max(...bands.map(b => b.height)));
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('The browser could not create a canvas for this photo.');
      for (const band of bands) {
        if (isCancelled && isCancelled()) return false;
        ctx.clearRect(0, 0, w, canvas.height);
        ctx.drawImage(source, 0, band.top, w, band.height, 0, 0, w, band.height);
        const image = ctx.getImageData(0, 0, w, band.height);
        render(image.data, w, band.height, settings);
        destContext.putImageData(image, 0, band.top, 0, band.y - band.top, w, band.rows);
        if (onYield) await onYield(band.y + band.rows, h);
      }
      return true;
    } finally {
      canvas.width = canvas.height = 0;       // frees the pixels now; Safari keeps them until garbage collection
    }
  }

  const api = Object.freeze({
    NEUTRAL,
    analyse, autoRecipe, atStrength,
    applyTone, applyManual, blur, sharpen, sharpenManual,
    isNeutral, atScale, keyOf, render, bandPadding, bandPlan, renderBands, makeCanvas: defaultCanvas,
  });
  root.OTEnhance = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
