/* The prompt box in the Quick edits: does what was typed, on the photo on screen.

   pePhrases reads it here in the browser. Only the words it does not understand go to the server, which asks an AI
   model for commands; the photo never does. peActions does the commands, each as a step of its own. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const form = $('promptForm'), input = $('promptInput'), button = $('promptBtn');
  const WAIT_MS = 20000;

  const EXAMPLES = ['Warmer, blur the background', 'Square for Instagram', 'White background with a shadow', 'Black and white, more contrast'];
  const HINT = 'Try simple words, such as “brighter”, “remove the background” or “crop to 4:5”.';

  let isWorking = false;
  let hasServer = true;                    // false once it said that it has no AI model
  let toldFor = '';                        // keyOf() the photo that the message is about

  const keyOf = photo => photo.id + peState.fingerprint(photo);

  function report(message, kind = '') {
    $('promptStatus').textContent = message;
    $('promptStatus').className = 'status-bar ' + kind;
  }

  /** What an AI model makes of these words -> commands, [] when it cannot help either. */
  async function ask(text) {
    if (!hasServer) return [];
    let response, answer;
    try {
      response = await fetch(`${otApiBase()}/api/photo/prompt`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(WAIT_MS),
      });
      answer = await response.json();
    } catch {
      return [];                                     // offline, or no such server: the plain rules have to do
    }
    if (response.ok) return peCommands.check(answer.commands);
    if (answer.configured === false) {
      hasServer = false;
      return [];
    }
    throw new Error(answer.error || 'The AI model did not answer.');
  }

  const quoted = wishes => wishes.map(w => `“${w.text}”`).join(', ');

  /** -> { commands, unknown: wishes that nobody understood, problem } */
  async function read(typed) {
    const wishes = pePhrases.parse(typed), unknown = wishes.filter(w => !w.commands.length);
    let problem = '';
    if (unknown.length) {
      report('Thinking about it…');
      try {
        // Together, because one can need the others. What comes back takes the place of the first.
        const commands = await ask(unknown.map(w => w.text).join(', '));
        if (commands.length) unknown.splice(0)[0].commands = commands;
      } catch (e) {
        problem = e.message;
      }
    }
    return { commands: wishes.flatMap(w => w.commands), unknown, problem };
  }

  /** Opens the Magic eraser: an AI model finds the edges there, but the user has to show the thing. */
  function openEraser({ what, keep }) {
    document.querySelector('.panel-btn[data-panel=eraser]').click();
    peState.notice.say(`Tap ${what ? `“${what}”` : 'it'} in the photo, then press ${keep ? 'Keep only this' : 'Erase it'}.`);
  }

  /** Does the commands one after the other. One that fails does not stop the others; Cancel does. */
  async function perform(commands, photo) {
    const said = [], tips = [], failed = [];
    let steps = 0;
    for (const [i, command] of commands.entries()) {
      report(commands.length > 1 ? `Step ${i + 1} of ${commands.length}…` : 'Working…');       // large photos take seconds
      try {
        const done = await peActions.perform(command, photo, { place: 'prompt', button });
        said.push(done.said);
        tips.push(...done.tips);
        steps = Math.max(0, steps + done.steps);
      } catch (e) {
        failed.push(e.isCancelled && said.length ? 'The rest was cancelled.' : e.message);
        if (e.isCancelled) break;
      }
    }
    return { said, tips, failed, steps };
  }

  async function run() {
    const typed = input.value.trim(), asked = peState.photo;
    if (isWorking || !asked) return;
    if (!typed) {
      input.focus();
      report(HINT);
      return;
    }
    isWorking = true;
    report('');
    try {
      const { commands, unknown, problem } = await read(typed);
      if (asked !== peState.photo) {
        report('Another photo is on screen now, so nothing was done.');
        return;
      }
      const eraser = commands.find(c => c.do === 'eraser'), rest = commands.filter(c => c.do !== 'eraser');
      let result = { said: [], tips: [], failed: [], steps: 0 };
      if (rest.length) {
        await peState.onPhoto(async photo => {
          result = await perform(rest, photo);
          if (result.steps) peUndo.offer(photo, `${result.said.join(' · ')}.`, result.steps);
        });
      }
      const { said, tips, failed } = result;
      report([said.length && `✅ ${said.join(' · ')}.`, ...failed, ...new Set(tips),
        unknown.length && `Not understood: ${quoted(unknown)}. ${problem || HINT}`].filter(Boolean).join(' '), failed.length || unknown.length ? '' : 'ok');
      if (!failed.length && !unknown.length) input.select();
      if (eraser) openEraser(eraser);
    } catch (e) {
      report(e.message, 'err');
    } finally {
      toldFor = peState.photo ? keyOf(peState.photo) : '';
      isWorking = false;
    }
  }

  form.addEventListener('submit', e => {
    e.preventDefault();
    run();
  });

  for (const example of EXAMPLES) {
    const chip = Object.assign(document.createElement('button'), { type: 'button', className: 'prompt-chip', textContent: example });
    chip.addEventListener('click', () => {
      input.value = example;
      run();
    });
    $('promptExamples').append(chip);
  }

  peState.onChange(photo => {
    if (isWorking || !toldFor || toldFor === keyOf(photo)) return;
    toldFor = '';                                    // it was undone, goes on being edited, or is another photo
    report('');
  });
})();
