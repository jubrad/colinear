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
 * old single keys were not), :prs' `m` (ship), and the global finder behind
 * `space space`.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

function harness(view: () => ReturnType<typeof createElement>, dispatcher: object = {}) {
  const out = Object.assign(new PassThrough(), { columns: 160, rows: 40, isTTY: true });
  let frame = '';
  out.on('data', (d: Buffer) => {
    const t = d.toString();
    if (t.length > 40) frame = t;
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const toasts: string[] = [];
  function Host() {
    const [ui, setUi] = useState<Record<string, unknown>>({});
    const ctx = {
      cfg: { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 } },
      teams: [], size: { columns: 160, rows: 40 }, now: Date.now(), cmdOpen: false, fullScreen: false, setFullScreen() {},
      ui, setUi: (p: Record<string, unknown>) => setUi((u) => ({ ...u, ...p })),
      setCapture() {}, setEscHandler() {}, toast: (t: string) => toasts.push(t), navigate() {}, back() {}, quit() {},
      dispatcher: new Proxy(dispatcher, { get: (t: Record<string, unknown>, k: string) => t[k] ?? (() => {}) }),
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
  check('p a asks before approving', /approve o\/r#1\?/.test(h.plain()), h.plain().slice(-400));
  h.stdin.write('n');
  await wait();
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

// :prs — m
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
  check('m m asks before merging', /merge o\/app#12\?/.test(h.plain()));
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
  check('each opens in its own view', items.map((i) => `${i.view}:${i.param}`).join() === 'task:APP-12,reviews:o/r#7,prs:o/app#13,sessions:1a2b3c4d-0000-4000-8000-000000000000');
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
console.log("ok — p posts, v changes what the list shows (even an empty one), m ships, and the finder\n     narrows everything colinear holds and opens the one you pick");
process.exit(0);
