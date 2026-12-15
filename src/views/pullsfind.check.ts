import { PassThrough } from 'node:stream';
import { Box, render } from 'ink';
import { createElement, useState } from 'react';
import type { MyPr } from '../core/myprs.js';
import { store } from '../core/store.js';
import type { Review } from '../core/types.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { PrsView } from './PrsView.js';

/**
 * A PR asked for by name — `:reviews owner/repo#123`, its URL, or `I` in
 * :pulls — is the inbox searched for it, not a workspace opened on nothing.
 * The workspace opened on a PR it held no record of drew an empty page; now
 * the list narrows to it, a PR nobody holds is added to the review list
 * (once, and not your own, which :pulls already has), and the cursor lands
 * on it when it arrives — in a folded section too.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

const now = new Date().toISOString();
const pr = (n: number, extra: Partial<MyPr> = {}): MyPr => ({
  id: `o/app#${n}`, repository: 'o/app', number: n, url: `u${n}`, title: `MINE-${n}`, isDraft: false, updatedAt: now,
  headRefName: `b${n}`, baseRefName: 'main', verdicts: [], threads: [], ...extra,
});
const review = (n: number, extra: Partial<Review>): Review =>
  ({
    id: `x/lib#${n}`, number: n, repository: 'x/lib', title: `REQ-${n}`, url: `r${n}`, author: 'alice', headRefName: 'f', baseRefName: 'main',
    isDraft: false, additions: 1, deletions: 1, changedFiles: 1, updatedAt: now, createdAt: now, activity: [], status: 'pending', requested: true, ...extra,
  }) as Review;
store.upsertReview(review(1, { requestedVia: 'you' }));
// one you posted on: its section is folded by default
store.upsertReview(review(6, { requested: false, posted: { sha: 's', at: Date.now(), event: 'COMMENT', url: 'u', comments: 0 } }));
const state = { prs: [pr(10, { reviewDecision: 'REVIEW_REQUIRED', ci: 'SUCCESS' }), pr(11, { reviewDecision: 'REVIEW_REQUIRED', ci: 'SUCCESS' })], at: Date.now(), loading: false };

async function mount(param: string | undefined) {
  const calls: string[] = [];
  const out = Object.assign(new PassThrough(), { columns: 170, rows: 50, isTTY: true });
  let frame = '';
  out.on('data', (b: Buffer) => {
    const t = b.toString();
    if (t.length > 40) frame = t;
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  function Host() {
    const [ui, setUi] = useState<Record<string, unknown>>({});
    const ctx = {
      cfg: { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 } },
      teams: [], size: { columns: 170, rows: 50 }, now: Date.now(), cmdOpen: false, fullScreen: false, setFullScreen() {},
      ui, setUi: (p: Record<string, unknown>) => setUi((u) => ({ ...u, ...p })),
      setCapture() {}, setEscHandler() {}, back() {}, quit() {},
      toast: (t: string) => calls.push(`toast ${t}`),
      navigate: (...a: unknown[]) => calls.push(`navigate ${JSON.stringify(a)}`),
      dispatcher: new Proxy(
        { myPrs: async () => state, onMyPrs: () => () => {} } as Record<string, unknown>,
        { get: (t, k: string) => t[k] ?? ((...args: unknown[]) => calls.push(`${k} ${JSON.stringify(args)}`)) },
      ),
    } as unknown as AppCtx;
    return createElement(AppContext.Provider, { value: ctx }, createElement(Box, { height: 40, width: 170, flexDirection: 'column' }, createElement(PrsView, { param })));
  }
  const app = render(createElement(Host), { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
  await wait();
  // eslint-disable-next-line no-control-regex
  const plain = () => frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  return { app, stdin, calls, plain, selectedLine: () => plain().split('\n').find((l) => l.includes('▶') || l.includes('›')) ?? '' };
}

// your own PR, by URL: found, not adopted
{
  const h = await mount('find:https://github.com/o/app/pull/11');
  const f = h.plain();
  check('your own PR, by its URL, narrows the list to it', f.includes('MINE-11') && !f.includes('MINE-10') && !f.includes('REQ-1 '), f);
  check('and is not added to the review list', !h.calls.some((c) => c.startsWith('adoptReview')), h.calls.join(' | '));
  h.app.unmount();
}

// a PR nothing holds: added, once, then landed on
{
  const h = await mount('find:x/lib#7');
  check('a PR nothing holds is added to the review list', h.calls.filter((c) => c.startsWith('adoptReview')).length === 1 && h.calls.some((c) => c === 'adoptReview ["x/lib#7"]'), h.calls.join(' | '));
  check('and says so', h.calls.some((c) => c.includes('adding it to the review list')));
  check('the list is narrowed while it arrives', !h.plain().includes('MINE-10') && !h.plain().includes('REQ-1 '));
  store.upsertReview(review(7, { requested: false, adopted: true, title: 'ADOPTED-SEVEN' }));
  await wait();
  check('once added, it shows', h.plain().includes('ADOPTED-SEVEN'), h.plain());
  check('and it is added only once', h.calls.filter((c) => c.startsWith('adoptReview')).length === 1);
  h.app.unmount();
}

// one in a folded section: the search opens it
{
  const h = await mount('find:x/lib#6');
  check('a match in a folded section is shown', h.plain().includes('REQ-6'), h.plain());
  check('held, so not added', !h.calls.some((c) => c.startsWith('adoptReview')));
  h.app.unmount();
}

// I: the import prompt
{
  const h = await mount(undefined);
  h.stdin.write('I');
  await wait();
  check('I opens the import prompt', h.plain().includes('import PR'), h.plain());
  h.stdin.write('x/lib#9');
  await wait(50);
  h.stdin.write('\r');
  await wait();
  check('enter searches for it and adds it', h.calls.some((c) => c === 'adoptReview ["x/lib#9"]') && !h.plain().includes('MINE-10'), h.calls.join(' | '));
  h.app.unmount();
}

// the search outlives the view: enter on a PR leaves :pulls, esc comes back to it
{
  const h = await mount(undefined);
  check('back in :pulls, the search is still on', h.plain().includes('/x/lib#9') && !h.plain().includes('MINE-10'), h.plain().slice(0, 600));
  h.stdin.write('/');
  await wait(50);
  h.stdin.write('\x1b');
  await wait();
  h.app.unmount();
  const again = await mount(undefined);
  check('and esc in the filter bar clears it for good', again.plain().includes('MINE-10'), again.plain().slice(0, 600));
  again.app.unmount();
}

if (failures.length) {
  console.error(`pulls find: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — a PR asked for by name is the inbox searched for it, added to the review list if nothing holds it');
process.exit(0);
