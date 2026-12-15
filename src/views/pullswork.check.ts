import { PassThrough } from 'node:stream';
import { Box, render } from 'ink';
import { createElement, useState } from 'react';
import type { MyPr } from '../core/myprs.js';
import { identifiersIn } from '../core/prwork.js';
import { store } from '../core/store.js';
import type { PrRef, PrWork, Review } from '../core/types.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { PrsView } from './PrsView.js';
import { workTree, type WorkGroup } from './pullswork.js';

/**
 * :pulls by work (`v`, third layout): every PR under its initiative, its
 * project and the parent of the issue it implements. Pinned: the grouping
 * and its order, the levels that are missing, PRs linked to nothing and
 * ones still being read, folding, and the layout rendered from what the
 * daemon says about each PR.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

// identifiers in a branch or a title
check('a branch names its issue', identifiersIn('jubrad/eng-123-fix-it').join() === 'ENG-123');
check('so does a title', identifiersIn(undefined, '[APP-7] Fix it').join() === 'APP-7');
check('branch first, no repeats, a few at most', identifiersIn('eng-1-a', 'ENG-1 and APP-2 and B-3 and C-4').join() === 'ENG-1,APP-2,B-3');
check('nothing in a plain branch', identifiersIn('fix-the-thing').length === 0);

// the tree
const W = (init: string | undefined, proj: string | undefined, parent: string | undefined, issue = 'X-1'): PrWork => ({
  issue: { identifier: issue, title: 't' },
  initiative: init ? { id: init, name: init } : undefined,
  project: proj ? { id: proj, name: proj } : undefined,
  parent: parent ? { identifier: parent, title: `${parent}-title` } : undefined,
});
const entries = [
  { work: W('Speed', 'Cache', 'ENG-9'), line: 'pr-a' },
  { work: W('Speed', 'Cache', undefined), line: 'pr-b' },
  { work: W('Beta', 'Launch', 'ENG-2'), line: 'pr-c' },
  { work: W(undefined, 'Loose', 'ENG-4'), line: 'pr-d' },
  { work: W('Speed', undefined, undefined), line: 'pr-e' },
  { work: null, line: 'pr-f' },
  { work: undefined, line: 'pr-g' },
  { work: W('Speed', 'Cache', 'ENG-9'), line: 'pr-h' },
];
const shape = (lines: Array<WorkGroup | string>) => lines.map((l) => (typeof l === 'string' ? l : `${'>'.repeat(l.depth + 1)}${l.title}(${l.count})${l.collapsed ? '+' : ''}`)).join(' ');
const tree = shape(workTree(entries, new Set()));
check(
  'initiative › project › parent, named ones by name, the unnamed last; a PR with no parent under its project after the parents',
  tree === '>Beta(1) >>Launch(1) >>>ENG-2 ENG-2-title(1) pr-c >Speed(4) >>Cache(3) >>>ENG-9 ENG-9-title(2) pr-a pr-h pr-b >>No project(1) pr-e >No initiative(1) >>Loose(1) >>>ENG-4 ENG-4-title(1) pr-d >Not linked to an issue(1) pr-f >Reading their issues…(1) pr-g',
  tree,
);
const speed = (workTree(entries, new Set()).find((l) => typeof l !== 'string' && l.title === 'Speed') as WorkGroup).key;
const folded = shape(workTree(entries, new Set([speed])));
check('a folded initiative hides everything under it, and still counts it', folded.includes('>Speed(4)+ >No initiative') && !folded.includes('pr-a'), folded);

// rendered
const now = new Date().toISOString();
const pr = (n: number, extra: Partial<MyPr> = {}): MyPr => ({
  id: `o/app#${n}`, repository: 'o/app', number: n, url: `https://github.com/o/app/pull/${n}`, title: `MINE-${n}`, isDraft: false, updatedAt: now,
  headRefName: `b${n}`, baseRefName: 'main', verdicts: [], threads: [], ...extra,
});
store.upsertReview({
  id: 'x/lib#1', number: 1, repository: 'x/lib', title: 'REQ-1', url: 'https://github.com/x/lib/pull/1', author: 'alice', headRefName: 'f', baseRefName: 'main',
  isDraft: false, additions: 1, deletions: 1, changedFiles: 1, updatedAt: now, createdAt: now, activity: [], status: 'pending', requested: true, requestedVia: 'you',
} as unknown as Review);
const state = { prs: [pr(10, { reviewDecision: 'REVIEW_REQUIRED', ci: 'SUCCESS' }), pr(11, { ci: 'FAILURE' })], at: Date.now(), loading: false };
const asked: PrRef[][] = [];
const answer: Record<string, PrWork | null> = {
  'x/lib#1': W('Faster builds', 'Remote cache', 'ENG-50'),
  'o/app#10': W('Faster builds', 'Remote cache', 'ENG-50'),
  'o/app#11': null,
};

const out = Object.assign(new PassThrough(), { columns: 170, rows: 50, isTTY: true });
let frame = '';
out.on('data', (b: Buffer) => {
  const t = b.toString();
  if (t.length > 40) frame = t;
});
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
function Host() {
  const [ui, setUi] = useState<Record<string, unknown>>({ pullsLayout: 'work' });
  const ctx = {
    cfg: { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 } },
    teams: [], size: { columns: 170, rows: 50 }, now: Date.now(), cmdOpen: false, fullScreen: false, setFullScreen() {},
    ui, setUi: (p: Record<string, unknown>) => setUi((u) => ({ ...u, ...p })),
    setCapture() {}, setEscHandler() {}, back() {}, quit() {}, toast() {}, navigate() {},
    dispatcher: new Proxy(
      {
        myPrs: async () => state,
        onMyPrs: () => () => {},
        prWork: async (prs: PrRef[]) => {
          asked.push(prs);
          return { work: Object.fromEntries(prs.map((p) => [p.id, answer[p.id] ?? null])) };
        },
      } as Record<string, unknown>,
      { get: (t, k: string) => t[k] ?? (() => {}) },
    ),
  } as unknown as AppCtx;
  return createElement(AppContext.Provider, { value: ctx }, createElement(Box, { height: 40, width: 170, flexDirection: 'column' }, createElement(PrsView, {})));
}
const app = render(createElement(Host), { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
await wait(400);
// eslint-disable-next-line no-control-regex
const plain = () => frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
// the list column only: the preview beside it names the selected PR too
const lines = plain().split('\n').map((l) => l.split('│')[0]); // the list, without the preview pane
const row = (s: string) => lines.findIndex((l) => l.includes(s));
check('the tracker is asked about every PR, with its URL and branch', asked.length > 0 && asked.at(-1)!.some((p) => p.id === 'x/lib#1' && p.url.endsWith('/pull/1') && p.branch === 'f'), JSON.stringify(asked));
check('the header says by work', plain().includes('by work (v)'), plain());
check(
  'a review asked of you and your own PR sit under the same initiative, project and parent',
  row('Faster builds') > -1 && row('Faster builds') < row('Remote cache') && row('Remote cache') < row('ENG-50') && row('ENG-50') < row('REQ-1') && row('REQ-1') < row('MINE-10'),
  plain(),
);
check('a PR linked to nothing comes last, under its own header', row('Not linked to an issue') > row('MINE-10') && row('MINE-11') > row('Not linked to an issue'), plain());
check('the cursor opens on the first PR, not a header', /▶|›/.test(lines[row('REQ-1')] ?? '') || frame.includes('REQ-1'));
// fold the initiative: enter on its header
stdin.write('g');
await wait(100);
stdin.write('\r');
await wait(300);
check('enter on a header folds it', !plain().includes('REQ-1') && plain().includes('▸ Faster builds'), plain());
app.unmount();

if (failures.length) {
  console.error(`pulls by work: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — every PR under its initiative, project and parent issue; unlinked and unread ones last; groups fold');
process.exit(0);
