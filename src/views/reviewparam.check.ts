import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement, useState } from 'react';
import { store } from '../core/store.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { ReviewsView } from './ReviewsView.js';

/**
 * :reviews opened with a param — a PR to land on, or `doc:<id>` to reopen its
 * document after $EDITOR or an attached session — applies it once. The param
 * stays on the view while it is up, and the list changing length (`m`, `h`,
 * `t`, a poll) used to apply it again: the document reopened over the list
 * and the cursor snapped back to that PR, which read as the keys doing
 * random things. Rendered for real, since the bug lived in an effect.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean) => {
  if (!ok) failures.push(name);
};

const now = new Date().toISOString();
const base = { status: 'ready', activity: [], chat: [], costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, updatedAt: now, author: 'bob', baseRefName: 'main', headRefName: 'h', url: 'u', repository: 'o/r', findings: [] };
store.upsertReview({ ...base, id: 'o/r#1', number: 1, title: 'FIRST pr', summary: 'one', doc: '# DOCUMENT-ONE\n\nbody' } as never);
store.upsertReview({ ...base, id: 'o/r#2', number: 2, title: 'SECOND pr', summary: 'two', hidden: true, hiddenSince: now } as never);
store.upsertReview({ ...base, id: 'o/r#3', number: 3, title: 'THIRD pr', summary: 'three' } as never);

const out = Object.assign(new PassThrough(), { columns: 160, rows: 34, isTTY: true });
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
    teams: [],
    size: { columns: 160, rows: 34 },
    now: Date.now(),
    cmdOpen: false,
    fullScreen: false,
    setFullScreen() {},
    ui,
    setUi: (p: Record<string, unknown>) => setUi((u) => ({ ...u, ...p })),
    setCapture() {},
    setEscHandler() {},
    toast() {},
    navigate() {},
    back() {},
    quit() {},
    dispatcher: new Proxy({}, { get: () => () => {} }),
  } as unknown as AppCtx;
  return createElement(AppContext.Provider, { value: ctx }, createElement(ReviewsView, { param: 'doc:o/r#1' }));
}

const app = render(createElement(Host), { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const docOpen = () => {
  const plain = frame.replace(/\x1b\[[\d;]*m/g, '');
  return /DOCUMENT-ONE/.test(plain) && !/THIRD pr/.test(plain);
};

await wait(1000);
check('doc:<id> opens on the document', docOpen());
stdin.write('q');
await wait();
check('which closes back to the list', !docOpen());
stdin.write('h');
await wait();
check('h grows the list without reopening the document', !docOpen());
stdin.write('m');
await wait();
check('nor does m', !docOpen());
app.unmount();

if (failures.length) {
  console.error(`FAIL\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — :reviews applies the PR or document it was opened on once; the list changing\n     length does not reopen the document or move the cursor back');
process.exit(0);
