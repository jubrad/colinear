import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement, useState } from 'react';
import type { MyPr } from '../core/myprs.js';
import { store } from '../core/store.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { FindPicker, findItems, type FindItem } from '../ui/FindPicker.js';
import { PrsView } from './PrsView.js';
import { ReviewsView } from './ReviewsView.js';
import { App } from '../app.js';

/**
 * The key menus beyond `r` (ui/KeyMenu), rendered for real: :reviews' `p`
 * (post) and `v` (what the list shows — reachable on an empty list, which the
 * old single keys were not), :pulls' `m` (ship), and the global finder behind
 * `space space`.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

/** what reached the daemon, and where the view navigated, in order */
const calls: string[] = [];
function harness(view: () => ReturnType<typeof createElement>, dispatcher: object = {}, cfgExtra: object = {}, uiStart: Record<string, unknown> = {}) {
  const out = Object.assign(new PassThrough(), { columns: 160, rows: 40, isTTY: true });
  let frame = '';
  out.on('data', (d: Buffer) => {
    const t = d.toString();
    if (t.length > 40) frame = t;
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const toasts: string[] = [];
  function Host() {
    const [ui, setUi] = useState<Record<string, unknown>>(uiStart);
    const ctx = {
      cfg: { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 }, ...cfgExtra },
      teams: [], size: { columns: 160, rows: 40 }, now: Date.now(), cmdOpen: false, fullScreen: false, setFullScreen() {},
      ui, setUi: (p: Record<string, unknown>) => setUi((u) => ({ ...u, ...p })),
      setCapture() {}, setEscHandler() {}, toast: (t: string) => toasts.push(t), navigate: (...a: unknown[]) => calls.push(`navigate ${JSON.stringify(a)}`), back() {}, quit() {},
      dispatcher: new Proxy(dispatcher, {
        get: (t: Record<string, unknown>, k: string) =>
          t[k] ??
          ((...args: unknown[]) => {
            calls.push(`${k} ${JSON.stringify(args)}`);
            return k === 'prAction' ? Promise.resolve({ ok: true, text: 'ok' }) : undefined;
          }),
      }),
    } as unknown as AppCtx;
    return createElement(AppContext.Provider, { value: ctx }, view());
  }
  const app = render(createElement(Host), { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
  return { app, stdin, toasts, plain: () => frame.replace(/\x1b\[[\d;]*m/g, '') };
}

const now = new Date().toISOString();
const base = { activity: [], chat: [], costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, updatedAt: now, author: 'bob', baseRefName: 'main', headRefName: 'h', url: 'u', repository: 'o/r' };

// :reviews — p and v
{
  store.upsertReview({ ...base, id: 'o/r#1', number: 1, title: 'FIRST pr', status: 'ready', summary: 's', findings: [{ file: 'a.ts', line: 1, severity: 'nit', comment: 'x' }] } as never);
  const h = harness(() => createElement(ReviewsView, {}));
  await wait(800);
  h.stdin.write('p');
  await wait();
  check('p opens the post menu', /post the comments \(1\)/.test(h.plain()) && /approve, with the review/.test(h.plain()) && /request changes/.test(h.plain()));
  h.stdin.write('a');
  await wait();
  check('p a approves at once, asking nothing', calls.some((c) => c.startsWith('reviewVerdict') && c.includes('approve')) && !/approve o\/r#1\?/.test(h.plain()), calls.join(' | '));
  h.stdin.write('v');
  await wait();
  check('v opens the view menu', /what the list shows/.test(h.plain()) && /only yours/.test(h.plain()));
  h.stdin.write('t');
  await wait();
  check("v t switches to your tasks' PRs — an empty list", /from your tasks/.test(h.plain()), h.plain().slice(0, 400));
  h.stdin.write('v');
  await wait();
  check('and v still opens on the empty list, so you can switch back', /what the list shows/.test(h.plain()));
  h.app.unmount();
  store.deleteReview('o/r#1');
}

// :reviews — your own PRs out with v o, and diff:<id> opens one even while it is filtered out
{
  calls.length = 0;
  store.upsertReview({ ...base, id: 'o/r#3', number: 3, title: 'THEIRS pr', status: 'pending', findings: [] } as never);
  store.upsertReview({ ...base, id: 'o/r#4', number: 4, title: 'MINE pr', status: 'pending', findings: [], mine: true } as never);
  const h = harness(() => createElement(ReviewsView, {}));
  await wait(800);
  check('both are listed to start', /THEIRS pr/.test(h.plain()) && /MINE pr/.test(h.plain()));
  h.stdin.write('v');
  await wait();
  h.stdin.write('o');
  await wait();
  check('v o leaves your own PRs out', /THEIRS pr/.test(h.plain()) && !/MINE pr/.test(h.plain()) && /without your own PRs/.test(h.plain()), h.plain().slice(0, 600));
  h.app.unmount();
  const d = harness(() => createElement(ReviewsView, { param: 'diff:o/r#4' }), {}, {}, { reviewsHideOwn: true });
  await wait(800);
  check('diff:<id> opens that PR in the annotated diff, filtered out or not', calls.some((c) => c.startsWith('reviewDiff') && c.includes('o/r#4')) && /o\/r#4/.test(d.plain()), calls.join(' | '));
  d.app.unmount();
  store.deleteReview('o/r#3');
  store.deleteReview('o/r#4');
}

// confirmMenuActions on: the same pick asks first, and sends nothing until y
{
  calls.length = 0;
  store.upsertReview({ ...base, id: 'o/r#2', number: 2, title: 'SECOND pr', status: 'ready', summary: 's', findings: [] } as never);
  const h = harness(() => createElement(ReviewsView, {}), {}, { confirmMenuActions: true });
  await wait(800);
  h.stdin.write('p');
  await wait();
  h.stdin.write('a');
  await wait();
  check('with confirmMenuActions on, p a asks first', /approve o\/r#2\?/.test(h.plain()) && !calls.some((c) => c.startsWith('reviewVerdict')), calls.join(' | '));
  h.stdin.write('y');
  await wait();
  check('and approves on y', calls.some((c) => c.startsWith('reviewVerdict') && c.includes('approve')));
  h.app.unmount();
  store.deleteReview('o/r#2');
}

// :pulls — M on a PR with no colinear task: a conversation with the session behind it
{
  calls.length = 0;
  const session = { runtime: 'claude' as const, id: '1a2b3c4d-0000-4000-8000-000000000000', cwd: '/w', title: 'built it', updatedAt: 0, interactive: true, via: 'named' as const, path: '/p', bytes: 0 };
  const pr: MyPr = { id: 'o/app#20', repository: 'o/app', number: 20, url: 'u20', title: 'SOLO', isDraft: true, updatedAt: now, headRefName: 'f', baseRefName: 'main', verdicts: [], threads: [], sessions: [session] };
  let push: (st: unknown) => void = () => {};
  const state = { prs: [pr], at: Date.now(), loading: false, exchanges: { 'o/app#20': [{ at: 1, to: 'claude 1a2b3c4d', session: { runtime: 'claude', id: session.id }, sent: 'EARLIER-QUESTION', reply: 'EARLIER-ANSWER in full', state: 'answered' }] } };
  const h = harness(() => createElement(PrsView, {}), { myPrs: async () => state, onMyPrs: (fn: (st: unknown) => void) => ((push = fn), () => {}) });
  await wait(800);
  h.stdin.write('M');
  await wait();
  check('M opens a conversation with the session, showing what was said and answered', /talk to the agent behind o\/app#20/.test(h.plain()) && /EARLIER-QUESTION/.test(h.plain()) && /EARLIER-ANSWER in full/.test(h.plain()), h.plain().slice(0, 900));
  h.stdin.write('NEW-MESSAGE');
  await wait();
  h.stdin.write('\x04');
  await wait();
  check('ctrl+d sends it to that session', calls.some((c) => c.startsWith('prAction') && c.includes('"kind":"message"') && c.includes('NEW-MESSAGE') && c.includes(session.id)), calls.join(' | '));
  push({ ...state, exchanges: { 'o/app#20': [...state.exchanges['o/app#20'], { at: 2, to: 'claude 1a2b3c4d', session: { runtime: 'claude', id: session.id }, sent: 'NEW-MESSAGE', state: 'sending' }] } });
  await wait();
  check('a spinner shows while it answers', /is working on it/.test(h.plain()));
  // a conversation longer than the pane: ↑ (what a touchpad scroll arrives as) goes back through it
  const long = Array.from({ length: 30 }, (_, i) => `LINE-${i}`).join('\n');
  push({ ...state, exchanges: { 'o/app#20': [{ at: 1, to: 'claude 1a2b3c4d', session: { runtime: 'claude', id: session.id }, sent: 'FIRST-ASK', reply: long, state: 'answered' }] } });
  await wait();
  check('a long conversation opens at its end', /LINE-29/.test(h.plain()) && !/FIRST-ASK/.test(h.plain()), h.plain().slice(0, 400));
  for (let i = 0; i < 40; i++) {
    h.stdin.write('\x1b[A');
    await wait(10);
  }
  await wait();
  check('and ↑ scrolls back to its start', /FIRST-ASK/.test(h.plain()) && !/LINE-29/.test(h.plain()), h.plain().slice(0, 400));
  h.app.unmount();
}

// :pulls — m
{
  const pr: MyPr = { id: 'o/app#12', repository: 'o/app', number: 12, url: 'u12', title: 'SHIP-ME', isDraft: false, updatedAt: now, headRefName: 'f', baseRefName: 'main', reviewDecision: 'APPROVED', ci: 'SUCCESS', verdicts: [], threads: [] };
  const state = { prs: [pr], at: Date.now(), loading: false };
  const h = harness(() => createElement(PrsView, {}), { myPrs: async () => state, onMyPrs: () => () => {} });
  await wait(800);
  h.stdin.write('m');
  await wait();
  check('m opens the ship menu', /ship o\/app#12/.test(h.plain()) && /merge it now/.test(h.plain()) && /merge when ready/.test(h.plain()), h.plain().slice(-800));
  h.stdin.write('r');
  await wait();
  check('m r on a PR already ready says so, and asks nothing', !/ready for review\?/.test(h.plain()) && h.toasts.some((t) => /already ready/.test(t)), h.toasts.join(' | '));
  h.stdin.write('m');
  await wait();
  h.stdin.write('m');
  await wait();
  check('m m merges at once, asking nothing', calls.some((c) => c.includes('"kind":"merge"')) && !/merge o\/app#12\?/.test(h.plain()), calls.join(' | '));
  h.stdin.write('\r');
  await wait();
  check("enter opens its code in :reviews' diff", calls.some((c) => c === 'navigate ["reviews","diff:o/app#12"]'), calls.join(' | '));
  h.app.unmount();
}

// the finder: everything held, narrowed by what you type, enter picks
{
  const items = findItems({
    tasks: [{ issue: { id: 'T', identifier: 'APP-12', title: 'Rotate tokens' }, status: 'pr_open' } as never],
    reviews: [{ id: 'o/r#7', repository: 'o/r', number: 7, title: 'Add retries', status: 'ready', author: 'bob' } as never],
    prs: [{ id: 'o/app#13', repository: 'o/app', number: 13, title: 'Webhooks', isDraft: true, headRefName: 'hooks' } as never],
    sessions: [{ runtime: 'claude', id: '1a2b3c4d-0000-4000-8000-000000000000', cwd: '/w/app', title: 'fix the flaky test', updatedAt: 0, bytes: 0, interactive: true }],
  });
  check('the finder holds tasks, reviews, PRs and sessions', items.map((i) => i.kind).join() === 'task,review,pr,session');
  check('each opens in its own view', items.map((i) => `${i.view}:${i.param}`).join() === 'task:APP-12,reviews:o/r#7,pulls:o/app#13,sessions:1a2b3c4d-0000-4000-8000-000000000000');
  let picked: FindItem | undefined;
  const h = harness(() => createElement(FindPicker, { items, width: 120, listRows: 8, onPick: (i: FindItem) => (picked = i), onCancel() {} }));
  await wait(400);
  h.stdin.write('flaky');
  await wait();
  check('a word from the title narrows to it', /fix the flaky test/.test(h.plain()) && !/Rotate tokens/.test(h.plain()), h.plain().slice(0, 600));
  h.stdin.write('\r');
  await wait();
  check('enter picks it', picked?.kind === 'session');
  h.app.unmount();
}

// the whole app: space opens the search menu over any view, space space the finder
{
  store.upsert({ issue: { id: 'T9', identifier: 'APP-9', title: 'FINDABLE task', url: 'u' }, status: 'pr_open', activity: [], subtasks: [], checks: [], inbox: [], prs: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0 } as never);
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
  const plain = () => frame.replace(/\x1b\[[\d;]*m/g, '');
  await wait(1000);
  stdin.write(' ');
  await wait();
  check('space opens the search menu over the view', /space · find/.test(plain()) && /anything: a task, review, PR or session/.test(plain()), plain().slice(-1200));
  stdin.write(' ');
  await wait(400);
  check('space space opens the finder, holding what the store holds', /find /.test(plain()) && /APP-9/.test(plain()) && /FINDABLE task/.test(plain()), plain().slice(0, 1200));
  stdin.write('\x1b');
  await wait();
  stdin.write(' ');
  await wait();
  stdin.write('p');
  await wait();
  check('space p asks for a PR', /owner\/repo#123 or its URL/.test(plain()));
  stdin.write('\x1b');
  await wait();
  check('esc closes it', !/owner\/repo#123 or its URL/.test(plain()));
  app.unmount();
}

if (failures.length) {
  console.error(`FAIL\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log("ok — a menu pick runs at once (confirmMenuActions asks first), p posts, v changes what the list shows (even an empty one), m ships, and the finder\n     narrows everything colinear holds and opens the one you pick");
process.exit(0);
