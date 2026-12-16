import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { App } from '../app.js';
import { newJob } from '../core/jobs.js';
import { store } from '../core/store.js';

/**
 * :jobs moves with ↑ ↓ the way a touchpad sends them: several arrows to one
 * read. useInput saw a burst as a single arrow, so a swipe moved the list by
 * one row at most; the view counts every arrow now, in the list and in the
 * report once enter is in it.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(detail ? `${name}\n    ${detail}` : name);
};
const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

for (const n of ['ALPHA', 'BRAVO', 'CHARLIE', 'DELTA']) {
  store.upsertJob({ ...newJob({ name: n, prompt: 'p' }), createdAt: Date.now() + n.length, runs: [{ startedAt: Date.now() - 1000, endedAt: Date.now(), status: 'ok', actions: [], summary: `s-${n}`, report: Array.from({ length: 80 }, (_, i) => `${n} line ${i}`).join('\n') }] } as never);
  await wait(5);
}
const out = Object.assign(new PassThrough(), { columns: 160, rows: 40, isTTY: true });
let frame = '';
out.on('data', (d: Buffer) => {
  const t = d.toString();
  if (t.length > 40) frame = t;
});
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
const cfg = { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 }, retentionDays: 0 };
const dispatcher = new Proxy(
  { myPrs: async () => ({ prs: [], at: 0, loading: false }), diskSessions: async () => [] },
  { get: (t: Record<string, unknown>, k: string) => t[k] ?? (() => undefined) },
);
const app = render(createElement(App, { cfg, dispatcher } as never), { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
// eslint-disable-next-line no-control-regex
const plain = () => frame.replace(/\x1b\[[\d;?]*[A-Za-z]/g, '');
// the selected job is the one the preview reports on
const shown = () => /s-(ALPHA|BRAVO|CHARLIE|DELTA)/.exec(plain().split('\n').map((l) => l.split('│').slice(2).join('│')).join('\n'))?.[1];
const firstLine = () => /([A-Z]+ line \d+)/.exec(plain())?.[1];

await wait(1000);
stdin.write(':');
await wait();
stdin.write('jobs');
await wait();
stdin.write('\r');
await wait(600);
check('opens on the first job', shown() === 'ALPHA', plain().slice(0, 1500));
stdin.write('\x1b[B\x1b[B\x1b[B');
await wait();
check('a burst of three ↓ moves three jobs', shown() === 'DELTA', plain().slice(0, 1500));
stdin.write('\x1b[A');
await wait();
check('a single ↑ moves one', shown() === 'CHARLIE');
stdin.write('i');
await wait();
check('and i moves one', shown() === 'BRAVO');
stdin.write('\r');
await wait();
stdin.write('\x1b[B'.repeat(10));
await wait();
check('in the report, a burst of ten ↓ scrolls ten lines', firstLine() === 'BRAVO line 10', String(firstLine()));
stdin.write('k');
await wait();
check('and k one more', firstLine() === 'BRAVO line 11', String(firstLine()));
app.unmount();

if (failures.length) {
  console.error(`jobs scroll: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — :jobs counts every arrow of a touchpad burst, in the list and in the report');
process.exit(0);
