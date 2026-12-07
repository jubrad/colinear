import { optionWindow } from './EditTaskModal.js';

/**
 * A form's row of options stays on one line: all of them when they fit, else
 * the picked one alone, with `‹ › n/total` beside it. The model row
 * outgrew the edit modal's width once the runtimes reported a few dozen
 * models, wrapped, and pushed the rest of the form out of its popup.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const few = ['triage', 'skip triage'];
check('options that fit are all shown', JSON.stringify(optionWindow(few, 1, 40)) === JSON.stringify({ from: 0, to: 2 }));

const many = Array.from({ length: 30 }, (_, i) => `model-${i}`);
for (const active of [0, 15, 29]) {
  const { from, to } = optionWindow(many, active, 60);
  check(`too many to fit: only the picked one is shown (${active})`, from === active && to === active + 1, `${from}..${to}`);
}
const one = optionWindow(['a-very-long-model-name-indeed'], 0, 10);
check('a single option wider than the room is still the one shown', one.from === 0 && one.to === 1);

if (failures.length) {
  console.error(`option rows: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — a row of options stays on one line, with the picked one in view');
