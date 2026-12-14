import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import type { AskState } from '../core/ask.js';
import { AskPopup } from './AskPopup.js';
import { arrowSteps } from './wheel.js';

/**
 * The @ chat, rendered: ↑/↓ scroll the conversation — a touchpad or wheel
 * arrives as exactly those — and something it wants to do on GitHub takes
 * y or n while the input waits.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));

function harness(state: AskState) {
  const out = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true });
  let frame = '';
  out.on('data', (d: Buffer) => {
    const t = d.toString();
    if (t.length > 40) frame = t;
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const calls: string[] = [];
  const app = render(
    createElement(AskPopup, {
      state, width: 96, height: 20, now: Date.now(),
      onSend: (t: string) => calls.push(`send ${t}`), onClose: () => calls.push('close'), onReset: () => {}, onCancel: () => {},
      onHistory: async () => [], onOpen: () => {},
      onConfirm: (id: string, yes: boolean) => calls.push(`confirm ${id} ${yes}`),
    }),
    { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  return { app, stdin, calls, plain: () => frame.replace(/\x1b\[[\d;]*m/g, '') };
}

const long = Array.from({ length: 40 }, (_, i) => `LINE-${String(i).padStart(2, '0')}`).join('\n');
const messages: AskState['messages'] = [
  { from: 'you', text: 'list everything', at: 1 },
  { from: 'colinear', text: long, at: 2 },
];

check('a burst of arrows is every one of them', arrowSteps('\x1b[A\x1b[A\x1bOA') === -3 && arrowSteps('\x1b[B') === 1);
check('typing with an arrow in it is not a scroll', arrowSteps('a\x1b[A') === 0 && arrowSteps('') === 0);

// scrolling
{
  const h = harness({ id: 'c', messages, busy: false, queued: 0 });
  await wait();
  check('it opens on the newest lines', h.plain().includes('LINE-39') && !h.plain().includes('LINE-20'));
  for (let i = 0; i < 20; i++) h.stdin.write('\x1b[A');
  await wait();
  check('↑ scrolls back through the conversation', h.plain().includes('LINE-19') && !h.plain().includes('LINE-39'), h.plain());
  check('and says how far', h.plain().includes('20 lines up'));
  for (let i = 0; i < 20; i++) h.stdin.write('\x1b[B');
  await wait();
  check('↓ scrolls forward again', h.plain().includes('LINE-39'));
  h.stdin.write('typed');
  await wait();
  check('typing still reaches the input', h.plain().includes('typed'));
  h.app.unmount();
}

// a proposal
{
  const h = harness({ id: 'c', messages, busy: true, queued: 0, confirm: { id: 'p1', text: 'merge o/r#2?' }, confirmQueued: 1 });
  await wait();
  check('what it wants to do is on screen', h.plain().includes('merge o/r#2? y does it') && h.plain().includes('1 more after this'), h.plain());
  h.stdin.write('n');
  await wait();
  check('n declines it, and is not typed', h.calls.join() === 'confirm p1 false' && !h.plain().includes('\nn'), h.calls.join());
  h.stdin.write('y');
  await wait();
  check('y does it', h.calls.at(-1) === 'confirm p1 true', h.calls.join());
  h.stdin.write('\x1b[A');
  await wait();
  check('↑ still scrolls while it waits', !h.plain().includes('LINE-39') && h.plain().includes('LINE-38'), h.plain());
  h.app.unmount();
}

// told not to ask: the header says so, so it is never a surprise
{
  const h = harness({ id: 'c', messages, busy: false, queued: 0, confirmOff: true });
  await wait();
  check('asking off is on screen', h.plain().includes('posts and merges without asking'), h.plain());
  h.app.unmount();
}

if (failures.length) {
  console.error(`ask popup: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — the @ chat scrolls with ↑/↓ (and so with a touchpad), and a GitHub action waits for y or n');
process.exit(0);
