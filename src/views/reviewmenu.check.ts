import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement, useState } from 'react';
import { store } from '../core/store.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { ReviewsView } from './ReviewsView.js';

/**
 * `r` in :reviews is a menu now (ui/KeyMenu): `r` remote, `l` local, `c`
 * custom, `h` history. Rendered for real: the menu opens over the list and
 * owns the next key, `l` sends the review at once (the menu is the deliberate
 * step; confirmMenuActions brings a `y` back), `h` opens every round
 * that went to the PR's author with the agent's answer, and a key not in
 * the menu closes it rather than running anything.
 */

const failures: string[] = [];
/** what reached the daemon, in order */
const calls: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const now = new Date().toISOString();
store.upsertReview({
  id: 'o/r#1', number: 1, repository: 'o/r', title: 'FIRST pr', url: 'u', status: 'ready', summary: 's', findings: [{ file: 'a.ts', line: 1, severity: 'nit', comment: 'x' }],
  activity: [], chat: [], costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, updatedAt: now, author: 'me', baseRefName: 'main', headRefName: 'h',
  headSha: 'aaa1111', reviewedSha: 'aaa1111',
  handoffs: [{ at: Date.now() - 3_600_000, to: 'claude 1a2b3c4d', session: { runtime: 'claude', id: '1a2b3c4d-0000-4000-8000-000000000000', cwd: '/w' }, sha: 'old0000', count: 2, sent: 'SENT-FINDINGS fix the leak', reply: 'AGENT-REPLY fixed it and pushed', state: 'sent' }],
} as never);

const out = Object.assign(new PassThrough(), { columns: 160, rows: 40, isTTY: true });
let frame = '';
out.on('data', (d: Buffer) => {
  const t = d.toString();
  if (t.length > 40) frame = t;
});
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
function Host() {
  const [ui, setUi] = useState<Record<string, unknown>>({});
  const ctx = {
    cfg: { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 } },
    teams: [], size: { columns: 160, rows: 40 }, now: Date.now(), cmdOpen: false, fullScreen: false, setFullScreen() {},
    ui, setUi: (p: Record<string, unknown>) => setUi((u) => ({ ...u, ...p })),
    setCapture() {}, setEscHandler() {}, toast() {}, navigate() {}, back() {}, quit() {},
    dispatcher: new Proxy({}, {
      get: (_t, k: string) => (...args: unknown[]) => {
        calls.push(`${k} ${JSON.stringify(args)}`);
        return k === 'prAction' ? Promise.resolve({ ok: true, text: 'ok' }) : undefined;
      },
    }),
  } as unknown as AppCtx;
  return createElement(AppContext.Provider, { value: ctx }, createElement(ReviewsView, { param: 'o/r#1' }));
}
const app = render(createElement(Host), { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const plain = () => frame.replace(/\x1b\[[\d;]*m/g, '');

await wait(800);
stdin.write('r');
await wait();
check('r opens the review menu', /remote: pre-review/.test(plain()) && /local: send the findings/.test(plain()) && /history:.*\(1\)/.test(plain()), plain().slice(-1500));
stdin.write('l');
await wait();
check('l sends it at once, asking nothing', calls.some((c) => c.startsWith('prAction') && c.includes('reviewToAgent')) && !/send this review's findings/.test(plain()) && !/remote: pre-review/.test(plain()), calls.join(' | '));
await wait();
stdin.write('r');
await wait();
stdin.write('h');
await wait();
check('h opens the history: what went, and what came back', /round 1/.test(plain()) && /SENT-FINDINGS/.test(plain()) && /AGENT-REPLY/.test(plain()) && /s resumes that session/.test(plain()));
stdin.write('\x1b');
await wait();
check('esc closes it', !/round 1/.test(plain()));
stdin.write('r');
await wait();
stdin.write('z');
await wait();
check('a key not in the menu closes it and runs nothing', !/remote: pre-review/.test(plain()) && !/send this review/.test(plain()));
app.unmount();

if (failures.length) {
  console.error(`FAIL\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — r is a menu: it owns the next key, l reaches the hand-off, h shows every round with\n     its answer, and any other key closes it');
process.exit(0);
