/* The Adjustments panel: Auto Enhance and the seven sliders, for the photo on screen and for all. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);

  const SLIDERS = [
    { range: $('aBrightness'), output: $('vBrightness'), key: 'brightness', unit: '%' },
    { range: $('aContrast'), output: $('vContrast'), key: 'contrast', unit: '%' },
    { range: $('aSaturate'), output: $('vSaturate'), key: 'saturate', unit: '%' },
    { range: $('aHue'), output: $('vHue'), key: 'hue', unit: '°' },
    { range: $('aTemp'), output: $('vTemp'), key: 'temp', unit: '' },
    { range: $('aBlur'), output: $('vBlur'), key: 'blur', unit: 'px' },
    { range: $('aSharpen'), output: $('vSharpen'), key: 'sharpen', unit: '' },
  ];

  /** Gives the photo on screen a new `auto` or `adj`. */
  function set(key, value) {
    peState.photo[key] = value;
    peRender.update();
    peState.changed();
  }

  /* ── this photo ── */

  const strength = OTPhotoUi.strengthControl(
    { toggle: $('autoOn'), range: $('autoStrength'), output: $('autoStrengthValue') }, value => set('auto', value));

  for (const { range, key } of SLIDERS) {
    range.addEventListener('input', () => set('adj', { ...peState.photo.adj, [key]: Number(range.value) }));
  }
  // Released: no reason to wait for a pause.
  for (const range of [...SLIDERS.map(s => s.range), $('autoStrength')]) range.addEventListener('change', peRender.finishSoon);

  OTPhotoUi.holdToCompare($('autoCompare'), $('peOriginal'), peRender.compare);
  $('resetAdjBtn').addEventListener('click', () => set('adj', { ...OTEnhance.NEUTRAL }));

  /* ── RAW files ── */

  const raw = OTPhotoUi.developControl(
    { method: $('rawMethod'), exposure: $('rawExposure'), output: $('rawExposureValue'), row: $('rawExposureRow') },
    OTPhotoFormats.FORMATS.find(f => f.methods).methods,
    value => peState.onPhoto(async photo => {
      peState.say(value.method === 'develop' ? 'Developing from RAW. This takes a few seconds…' : 'Opening…');
      try {
        await peBatch.readAgain(photo, value);
        peState.say('');
      } catch (e) {
        peState.say(e.message, 'err');
      }
      peState.changed();                    // shows the method that was really used
    }));

  /* ── all photos ── */

  const count = () => `all ${peBatch.usable().length} photos`;

  // Photos that are enhanced already keep their own strength.
  $('autoAllBtn').addEventListener('click', () => {
    peBatch.setForAll('auto', ({ auto }) => (auto.on ? auto : { on: true, strength: 100 }), `Auto Enhance is on for ${count()}.`);
    OTPhotoUi.passFocus($('autoAllBtn'), peState.notice.undo);        // it has nothing left to do, and is disabled
  });

  $('autoStrengthAllBtn').addEventListener('click', () => {
    const { auto } = peState.photo;
    peBatch.setForAll('auto', () => ({ ...auto }),
      auto.on ? `Auto Enhance is at ${auto.strength}% for ${count()}.` : `Auto Enhance is off for ${count()}.`);
  });

  $('copyAdjBtn').addEventListener('click', () => {
    const { adj } = peState.photo;
    peBatch.setForAll('adj', () => ({ ...adj }), `The seven sliders are the same for ${count()} now.`);
  });

  peState.onChange(photo => {
    const { auto, adj, prepared } = photo;
    $('rawBox').hidden = !prepared.method;
    // An HDR file is developed without being asked for it, and at no other exposure.
    if (prepared.method) raw.set({ method: prepared.method, exposure: photo.raw.method === 'develop' ? photo.raw.exposure : 0 });
    for (const { range, output, key, unit } of SLIDERS) {
      range.value = adj[key];
      output.textContent = adj[key] + unit;
    }
    strength.set(auto);
    const enhanced = auto.on && auto.strength > 0;
    $('autoNote').textContent = enhanced
      ? OTPhotoUi.describeRecipe(OTEnhance.autoRecipe(peRender.measure())) + '.'
      : 'Corrects exposure, contrast and color casts, and sharpens lightly.';
    $('autoCompare').disabled = OTEnhance.isNeutral(peState.settingsOf(photo));      // both would look the same
    $('autoStrengthAllBtn').textContent = auto.on ? 'Use this strength for all photos' : 'Turn Auto Enhance off for all photos';
  });
})();
