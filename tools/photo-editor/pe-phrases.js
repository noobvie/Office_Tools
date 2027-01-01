/* Typed wishes -> commands (pe-commands.js), by plain rules: "warmer, blur the background". Global pePhrases.

   A wish is only understood when every word of it is: "warmer" is, "make the sky warmer" is not, because that
   would change more than what was asked for. What is not understood is for the server, see pe-prompt.js. */
const pePhrases = (() => {
  'use strict';

  const { check } = typeof peCommands === 'undefined' ? require('./pe-commands.js') : peCommands;

  const BG = '(?:background|backdrop|bg)';
  const THE = '(?:(?:the|its|this|that|my|whole|entire|a|an) )*';

  const COLORS = {
    white: '#ffffff', black: '#111111', gray: '#9aa0a6', 'light gray': '#e8eaed', 'dark gray': '#4a4f55', beige: '#efe4d6', cream: '#f6efe0',
    brown: '#7a5537', pink: '#f8d3dc', 'hot pink': '#ff5fa2', red: '#d64545', 'dark red': '#8e2323', orange: '#f28c38', yellow: '#ffdf80',
    green: '#3f9d5a', 'light green': '#c9ecc9', 'dark green': '#1f5a35', mint: '#cdebdd', teal: '#1f7f86', turquoise: '#5cc8c8',
    blue: '#2f6fde', 'light blue': '#cfe4f7', 'sky blue': '#8cc4f2', 'dark blue': '#1c3766', navy: '#14284b', purple: '#7b4fc4',
    'light purple': '#d9c9f3', lilac: '#c9b3ea', gold: '#d8aa45',
  };
  const COLOR = `(${Object.keys(COLORS).sort((a, b) => b.length - a.length).join('|')}|#[0-9a-f]{6}|#[0-9a-f]{3}\\b)`;
  const SHADE = '(?:(?:plain|solid|pure|clean|simple|bright) )*';

  function colorOf(word) {
    if (word[0] !== '#') return COLORS[word];
    return word.length === 7 ? word : '#' + [...word.slice(1)].map(c => c + c).join('');
  }

  const MORE = '(?:more|add|increase|raise|boost|higher|stronger|extra|better)(?: some| more| of| the)*';
  const LESS = '(?:less|decrease|reduce|lower|weaker|softer)(?: some| of| the)*';

  // step: how much "more" is. more, less: other words for it, next to "more contrast" and "less contrast".
  const SLIDERS = [
    { what: 'brightness', step: 18, noun: 'brightness|light|exposure', more: 'too dark|brighter|brighten(?: up)?|lighter|lighten(?: up)?|less dark', less: 'too (?:bright|light)|darker|darken|dimmer|less bright' },
    { what: 'contrast', step: 18, noun: 'contrast', more: 'too flat|punchier|more punch', less: 'too much contrast|flatter' },
    { what: 'saturate', step: 25, noun: 'saturation|colou?r', more: '(?:too pale|more (?:vivid|colou?rful|saturated|vibrant)|colou?rful|vibrant|(?:richer|stronger|fresher|brighter) colou?rs)', less: '(?:too colou?rful|less (?:vivid|colou?rful|saturated|vibrant)|desaturate|muted|paler|(?:weaker|softer) colou?rs)' },
    { what: 'temp', step: 14, noun: 'warmth|temperature', more: 'too (?:cold|cool|blue)|warmer|warm(?: up)?|less cold', less: 'too (?:warm|yellow|orange)|cooler|colder|cool down|cool (?:tones?|colou?rs?|light)|less warm' },
    { what: 'sharpen', step: 1.5, noun: 'sharpness|detail', more: 'too (?:blurry|soft)|(?:more )?sharpen|sharper|crisper|less blurry', less: 'too sharp|less sharp' },
    { what: 'blur', step: 4, noun: 'blur', more: `blurrier|blur ${THE}(?:photo|picture|image)|blur (?:it|everything|all)`, less: 'less blurred' },
    { what: 'hue', step: 30, noun: 'hue' },
  ];

  const LOOKS = [
    ['ink', '(?:bold|strong|hard|dramatic|high contrast) blackwhite'],
    ['mono', 'blackwhite|mono(?:chrome)?|gr[ae]y ?scale|without colou?rs?|no colou?rs?|remove (?:the |all )*colou?rs?'],
    ['sepia', 'sepia'],
    ['film', '(?:vintage|retro|analogu?e)(?: film)?|film'],
    ['cinema', 'cinema(?:tic)?|movie'],
    ['moody', 'moody'],
    ['faded', 'faded|matte'],
    ['golden', 'golden(?: hour)?'],
    ['vivid', 'vivid'],
    // everyday words: only with "look" or the like
    ...['clear', 'soft', 'cool', 'forest', 'coast', 'blush', 'ink', 'mono'].map(name => [name, `${name}(?= (?:look|filter|style|effect|mood))`]),
  ];

  // Sizes of other websites, next to the goals.
  const SIZES = [
    ['square (?:for |on )?(?:an? )?instagram(?: post)?|instagram (?:post )?square', 1080, 1080],
    ['(?:youtube )?thumbnail', 1280, 720], ['facebook cover', 851, 315], ['facebook post', 1200, 630],
    ['linkedin (?:cover|banner)', 1584, 396], ['(?:twitter|x) (?:header|banner|cover)', 1500, 500],
  ];
  const GOALS = [
    ['us-passport', '(?:us|usa|american) (?:passport|visa)'],
    ['eu-passport', '(?:eu|european) passport'],
    ['product', 'product (?:photo|picture|shot|image)(?: for (?:(?:my|the|an?) )?(?:online )?(?:shop|store|amazon|ebay|etsy))?|(?:online )?(?:shop|store|amazon|ebay|etsy)'],
    ['profile', '(?:(?:linkedin|facebook|whatsapp) )?(?:profile (?:picture|photo|pic|image)|avatar|headshot)'],
    ['story', '(?:instagram |facebook )?(?:story|stories|reels?)|tiktok|(?:youtube )?shorts'],
    ['post', 'instagram(?: post)?|insta(?: post)?'],
  ];
  const SHAPES = [
    ['square', 1, 1], ['widescreen|wide ?screen', 16, 9], ['(?:portrait|vertical|upright) (?:format|shape|crop)|vertical', 4, 5],
    ['(?:landscape|horizontal) (?:format|shape|crop)', 3, 2],
  ];

  const sized = (w, h) => (Math.min(w, h) >= 50 ? { do: 'size', width: w, height: h } : { do: 'crop', width: w, height: h });

  // [pattern, (match, how) => command]. how: { factor } for "much" and "a bit". The first ones take their words first.
  const RULES = [
    ['^(?:reset(?: (?:it|all|everything))?|start (?:over|again)|undo (?:all|everything)(?: edits| changes)?|(?:(?:go )?back to|restore) (?:the )?original(?: photo| picture| image)?|remove all (?:edits|changes))$', () => ({ do: 'reset' })],
    ['^(?:undo(?: (?:that|it|this))?(?: (?:the )?last (?:step|change|edit))?|go back(?: one step)?)$', () => ({ do: 'undo' })],

    [`(?:(?:original|old) ${BG}(?: back)?|(?:restore|bring back|put back) ${THE}${BG}|put ${THE}${BG} back)`, () => ({ do: 'background', kind: 'original' })],
    [`blur(?:red|ry|ring)?(?: out)? ${THE}${BG}|${BG} (?:blur(?:red|ry)?|out of focus)|${BG} (?:more |very )?blur(?:red|ry)?|bokeh|portrait mode`, (m, { factor }) => ({ do: 'background', kind: 'blur', strength: Math.round(35 * factor) })],
    [`(?:remove|delete|erase|cut (?:out|off|away)|take away|get rid of|hide|no|without|transparent|clear) ${THE}(?:[a-z]+ )?${BG}|${BG} (?:transparent|removed|away|gone)|cut out (?:the )?subject`, () => ({ do: 'background', kind: 'none' })],
    [`${BG} (?:(?:to|in|with|color|colour|is|be) )*(?:a )?${SHADE}${COLOR}`, m => ({ do: 'background', kind: 'color', color: colorOf(m[1]) })],
    [`${SHADE}${COLOR}(?: colou?r| colou?red)? ${BG}`, m => ({ do: 'background', kind: 'color', color: colorOf(m[1]) })],
    [`(?:on|onto|in front of) (?:a |an )?${SHADE}${COLOR}$`, m => ({ do: 'background', kind: 'color', color: colorOf(m[1]) })],
    ['(?:no|without(?: a| the)?|remove (?:the )?|delete (?:the )?)shadow|(?:no|without(?: a| the)?|remove(?: the)?|delete(?: the)?) shadow', () => ({ do: 'shadow', strength: 0 })],
    ['(?:lighter|weaker|softer|less) shadow', () => ({ do: 'shadow', strength: 15 })],
    ['(?:darker|stronger|harder|more) shadow', () => ({ do: 'shadow', strength: 55 })],
    ['(?:soft |light |drop |gentle )*shadow', (m, { factor }) => ({ do: 'shadow', strength: Math.round(30 * factor) })],

    ['(?:remove|trim|cut off|crop off|crop|delete) (?:(?:the|its|empty|white|black) )*(?:borders?|edges?|margins?|frame)|trim', () => ({ do: 'trim' })],
    ['(?:straighten|level)(?: (?:the |this |my )?(?:horizon|photo|picture|image))?|(?:fix|correct) (?:the )?(?:horizon|tilt)|(?:is |too )?(?:crooked|tilted)', () => ({ do: 'straighten' })],
    ['(?:flip|mirror)(?: it| (?:the |this )?(?:photo|picture|image))? (?:vertically|top to bottom)', () => ({ do: 'mirror', axis: 'y' })],
    ['(?:flip|mirror)(?:ed)?(?: it| (?:the |this )?(?:photo|picture|image))?(?: horizontally| left to right)?', () => ({ do: 'mirror', axis: 'x' })],
    ['(?:rotate|turn)(?: it| (?:the |this )?(?:photo|picture|image))? (?:by )?(?:180(?: degrees| ?°)?|upside down|around)|upside down', () => ({ do: 'turn', way: 'around' })],
    ['(?:rotate|turn)(?: it| (?:the |this )?(?:photo|picture|image))?(?: (?:by )?90(?: degrees| ?°)?)?(?: to)?(?: the)? (?:left|counter ?clockwise|anti ?clockwise)', () => ({ do: 'turn', way: 'left' })],
    ['(?:rotate|turn)(?: it| (?:the |this )?(?:photo|picture|image))?(?: (?:by )?90(?: degrees| ?°)?)?(?: to)?(?: the)? (?:right|clockwise)|rotate(?: it| (?:the |this )?(?:photo|picture|image))?(?: (?:by )?90(?: degrees| ?°)?)?$', () => ({ do: 'turn', way: 'right' })],

    ...SIZES.map(([words, width, height]) => [words, () => ({ do: 'size', width, height })]),
    ...GOALS.map(([name, words]) => [`(?:${words})(?: photo| picture| image)?`, () => ({ do: 'goal', name })]),
    ['(\\d{1,5}) ?(?:x|×|\\*|by) ?(\\d{1,5})(?: ?(?:px|pixels?))?', m => sized(Number(m[1]), Number(m[2]))],
    ['(\\d{1,2}(?:\\.\\d+)?) ?(?::|to) ?(\\d{1,2}(?:\\.\\d+)?)', m => ({ do: 'crop', width: Number(m[1]), height: Number(m[2]) })],
    ['width (?:to |of |= ?)?(\\d{2,5})(?: ?(?:px|pixels?))?|(\\d{2,5}) ?(?:px|pixels?) (?:wide|in width)', m => ({ do: 'size', width: Number(m[1] || m[2]) })],
    ['height (?:to |of |= ?)?(\\d{2,5})(?: ?(?:px|pixels?))?|(\\d{2,5}) ?(?:px|pixels?) (?:high|tall|in height)', m => ({ do: 'size', height: Number(m[1] || m[2]) })],
    ...SHAPES.map(([words, width, height]) => [words, () => ({ do: 'crop', width, height })]),

    ['(?:no|without(?: an?)?|remove(?: the)?) (?:look|filter|effect)s?', () => ({ do: 'look', name: 'none' })],
    ...SLIDERS.flatMap(({ what, step, noun, more, less }) => {
      const by = sign => (m, { factor }) => ({ do: 'adjust', what, by: sign * step * factor });
      return [
        [`(?:${noun})s? ?(?:to |at |= ?|: ?|by )?([+-]?)(\\d+(?:\\.\\d+)?) ?(?:%|percent)?`, m => ({ do: 'adjust', what, [m[1] ? 'by' : 'to']: Number(m[1] + m[2]) })],
        ...(less ? [[less, by(-1)]] : []),
        ...(more ? [[more, by(1)]] : []),
        [`${LESS} (?:${noun})s?`, by(-1)],
        [`${MORE} (?:${noun})s?`, by(1)],
      ];
    }),
    ...LOOKS.map(([name, words]) => [`(?:${words})(?: (?:look|filter|style|effect|mood|tones?))?`, () => ({ do: 'look', name })]),
    ['auto(?:matic(?:ally)?)?(?: ?(?:enhance|fix|correct))?|enhance|improve|(?:fix|correct) (?:(?:the|this|my) )*(?:photo|picture|image|colou?rs?|light(?:ing)?|exposure|white balance)|(?:look )?(?:better|nicer|beautiful|prettier)', () => ({ do: 'auto' })],
  ].map(([words, command]) => [new RegExp(`(?<![a-z0-9#])(?:${words})(?![a-z0-9])`), command]);

  // Words that say nothing about what to do.
  const FILLER = new RegExp(`(?<![a-z0-9])(?:${[
    '(?:around|centered on|centred on) (?:the |my )?subject', 'in front of', 'can you', 'could you', 'i want', 'i would like', 'i need', "i'd like", 'i like', 'please', 'make', 'give', 'turn', 'change', 'replace',
    'convert', 'apply', 'put', 'set', 'use', 'add', 'crop', 'resize', 'scale', 'cut', 'have', 'get', "it's", 'its', 'it', 'is', 'this', 'that', 'the', 'a', 'an', 'my', 'me', 'some', 'more', 'bit',
    'photo', 'picture', 'image', 'photos?', 'pic', 'look', 'looks', 'looking', 'filter', 'effect', 'style', 'mood', 'tones?', 'colou?rs?', 'light(?:ing)?', 'format', 'shape', 'size', 'ratio', 'aspect',
    'to', 'for', 'in', 'into', 'on', 'of', 'with', 'as', 'be', 'so', 'just', 'all', 'overall', 'post',
  ].join('|')})(?![a-z0-9])`, 'g');

  const STRONG = /\b(?:much|a lot|lots|very|really|way|far|strongly|super|extremely)\b/g;
  const WEAK = /\b(?:(?:just )?a (?:tiny |little )?bit(?: of)?|a little|a touch(?: of)?|slightly|somewhat|a hint of|subtly)\b/g;
  const tidy = s => s.replace(/\s+/g, ' ').trim();

  /** The commands of one wish in small letters; [] unless all of it is understood. */
  function readWish(wish) {
    let rest = tidy(wish), factor = 1;
    for (const [words, by] of [[WEAK, 0.5], [STRONG, 1.75]]) {
      const without = tidy(rest.replace(words, ' '));
      if (without !== rest) factor = by;
      rest = without;
    }
    const found = [];
    for (const [words, command] of RULES) {
      const m = words.exec(rest);
      if (!m) continue;
      found.push(command(m, { factor }));
      rest = tidy(rest.slice(0, m.index) + ' ' + rest.slice(m.index + m[0].length));
    }
    // "20% brighter", "sepia 50%": a number that is left belongs to the only command
    const amount = /(?<![a-z0-9.])(?:by |at )?\+?(\d+(?:\.\d+)?) ?(?:%|percent)?(?![a-z0-9])/.exec(rest);
    if (amount && found.length === 1) {
      const [only] = found, value = Number(amount[1]);
      if (only.do === 'adjust' && only.by) only.by = Math.sign(only.by) * value;
      else if (only.do === 'look' || only.do === 'shadow' || only.kind === 'blur') only.strength = value;
      else return [];
      rest = tidy(rest.replace(amount[0], ' '));
    }
    return /[\p{L}\p{N}]/u.test(rest.replace(FILLER, ' ')) ? [] : found;
  }

  const PLACE = '(?:(?:at|on|in|to) (?:the )?(top|bottom|middle|center|centre)(?: of (?:the )?(?:photo|picture|image))?)';
  const IS_PLACE = new RegExp(`^${PLACE}$`, 'i');
  const INK = `(?:in |colou?red )?${COLOR}(?: letters| text)?`;
  const AFTER = new RegExp(`^(.*?)(?: ${PLACE})?(?: ${INK})?(?: ${PLACE})?$`, 'i');
  const WRITE = /^(?:please )?(?:add|write|put|insert|place|type|print)?(?: ?(?:the|a|an|this))?(?: ?(?:text|title|caption|words?|heading|headline|label))?(?: ?(?:saying|that says|with))?:?$/i;
  const WRITE_FREE = /^(?:please )?(?:(?:add|insert|put|place) (?:the |a |an |this )?(?:text|title|caption|words?|heading|headline|label)(?: saying| that says|:)?|write(?: the (?:text|words?))?:?) (.+)$/i;

  /** “add the text "Summer sale" at the top in red”, with or without quotes -> command or null */
  function readText(wish, quotes) {
    const quoted = /^(.*?)\s*\u0001(\d+)\u0001\s*(.*)$/.exec(wish), free = quoted ? null : WRITE_FREE.exec(wish);
    if (!free && !(quoted && WRITE.test(quoted[1]))) return null;
    const m = AFTER.exec(quoted ? ' ' + quoted[3] : free[1]);
    const text = (quoted ? quotes[Number(quoted[2])] : m[1]).trim(), place = (m[2] || m[4] || 'bottom').toLowerCase();
    if (!text || (quoted ? m[1].trim() : IS_PLACE.test(text))) return null;
    return { do: 'text', text, place: /^cent/.test(place) ? 'middle' : place, ...(m[3] && { color: colorOf(m[3].toLowerCase()) }) };
  }

  const ERASE = new RegExp(`^(?:please |can you |could you )*(?:remove|erase|delete|get rid of|take out|clone out|crop out) (?:(?:the|this|that|these|those|my|all|a|an) )*(.+)$`);
  const KEEP = /^(?:please )?(?:keep only|only keep|keep just|remove everything (?:except|but)(?: for)?|cut out) (?:(?:the|this|that|my) )*(.+)$/;
  const NOT_THINGS = new RegExp(`^(?:[a-z]+ )?${BG}$|\\b(?:everything|all|look|filter|effect|text|blur|noise|colou?rs?|subject|it|that|this)\\b`);

  /** Something in the photo that has to go: only the user can show where it is. */
  function readErase(wish) {
    const keep = KEEP.exec(wish), m = keep || ERASE.exec(wish);
    if (!m || NOT_THINGS.test(m[1]) || m[1].split(' ').length > 6) return null;
    return { do: 'eraser', what: m[1], ...(keep && { keep: true }) };
  }

  /** What was typed, wish by wish -> [{ text, commands }]. commands is [] where it was not understood. */
  function parse(typed) {
    const quotes = [], keep = text => `\u0001${quotes.push(text) - 1}\u0001`;
    const plain = tidy(String(typed).replace(/\u0001/g, ' ').replace(/[“”„«»]/g, '"').replace(/[‘’]/g, "'"))
      .replace(/"([^"]+)"/g, (all, text) => keep(text)).replace(/(?<=^|\s)'([^']+)'(?=$|[\s,.;!])/g, (all, text) => keep(text))
      .replace(/\bblack ?(?:and|&|n) ?white\b|\bb ?& ?w\b|\bb\/w\b/gi, 'blackwhite').replace(/\bdark and moody\b/gi, 'moody')
      .replace(/(\d),(\d{3})\b/g, '$1$2');
    const wishes = plain.split(/\s*(?:[,;!]|\.(?!\d)|&|\b(?:and then|and also|and|then|also|plus|but)\b)\s*/i).filter(w => /[\p{L}\p{N}\u0001]/u.test(w));
    return wishes.map(wish => {
      const small = wish.toLowerCase(), text = readText(wish, quotes);
      let commands = text ? [text] : wish.includes('\u0001') ? [] : readWish(small);
      if (!commands.length && !wish.includes('\u0001')) commands = [readErase(small)].filter(Boolean);
      const checked = check(commands);
      return {
        text: wish.replace(/\u0001(\d+)\u0001/g, (all, i) => `"${quotes[i]}"`).replace(/blackwhite/g, 'black and white'),
        commands: checked.length === commands.length ? checked : [],
      };
    });
  }

  const api = Object.freeze({ parse });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  return api;
})();
