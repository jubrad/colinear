import { PassThrough } from 'node:stream';
import { Box, render } from 'ink';
import { createElement, useState } from 'react';
import { needsAction, prSection, type MyPr } from '../core/myprs.js';
import { repoExcluded } from '../core/repofilter.js';
import { store } from '../core/store.js';
import type { Review, Task } from '../core/types.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { PrsView } from './PrsView.js';

/**
 * :pulls is the inbox: foldable sections for the reviews asked of you (by
 * name, then through a team), your tasks' local drafts, and your own PRs by
 * whose move it is. Pinned: which section a PR is in, the order and counts,
 * the cursor opening on the first PR rather than a header, enter on a
 * request reading it in :reviews, and folding.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

const now = new Date().toISOString();
const pr = (n: number, extra: Partial<MyPr> = {}): MyPr => ({
  id: `o/app#${n}`, repository: 'o/app', number: n, url: `u${n}`, title: `PR-${n}`, isDraft: false, updatedAt: now,
  headRefName: `b${n}`, baseRefName: 'main', verdicts: [], threads: [], ...extra,
});

// excludeRepos patterns
check('owner/repo matches that repo only, any case', repoExcluded(['Skip/App'], 'skip/app') && !repoExcluded(['skip/app'], 'skip/other'));
check('owner/* matches everything the owner has', repoExcluded(['skip/*'], 'skip/anything') && !repoExcluded(['skip/*'], 'o/skip'));
check('a bare name matches it under any owner', repoExcluded(['app'], 'o/app') && !repoExcluded(['app'], 'o/apps'));
check('no patterns exclude nothing', !repoExcluded(undefined, 'o/app') && !repoExcluded([], 'o/app'));

// which section
check('a draft is a draft, even with red CI', prSection(pr(1, { isDraft: true, ci: 'FAILURE' })) === 'drafts');
check('red CI needs action', prSection(pr(1, { ci: 'FAILURE' })) === 'action' && needsAction(pr(1, { ci: 'FAILURE' })) === 'CI is failing');
check('so do requested changes', prSection(pr(1, { reviewDecision: 'CHANGES_REQUESTED' })) === 'action');
check('and a conflict', prSection(pr(1, { mergeable: 'CONFLICTING', reviewDecision: 'APPROVED', ci: 'SUCCESS' })) === 'action');
check('and an unanswered thread', needsAction(pr(1, { threads: [{ state: 'open' }, { state: 'open' }] as never })) === '2 open threads');
check('approved and green is ready', prSection(pr(1, { reviewDecision: 'APPROVED', ci: 'SUCCESS' })) === 'ready');
check('approved with CI still running waits', prSection(pr(1, { reviewDecision: 'APPROVED', ci: 'PENDING' })) === 'waiting');
check('queued is ready', prSection(pr(1, { queued: true })) === 'ready');
check('the rest waits on reviewers', prSection(pr(1, { reviewDecision: 'REVIEW_REQUIRED', ci: 'SUCCESS' })) === 'waiting');

// rendered
const review = (n: number, extra: Partial<Review>): Review =>
  ({
    id: `x/lib#${n}`, number: n, repository: 'x/lib', title: `REQ-${n}`, url: `r${n}`, author: 'alice', headRefName: 'f', baseRefName: 'main',
    isDraft: false, additions: 1, deletions: 1, changedFiles: 1, updatedAt: now, createdAt: now, activity: [], status: 'pending', requested: true, ...extra,
  }) as Review;
store.upsertReview(review(1, { requestedVia: 'you', reviewedSha: 'a', headSha: 'b', summary: 'looked', endedAt: Date.now() - 2 * 3_600_000 })); // pushed since colinear reviewed it
store.upsertReview(review(2, { requestedVia: 'team' }));
store.upsertReview(review(3, { requestedVia: 'you', requested: false })); // already answered: not asking any more
store.upsertReview(
  review(5, {
    requested: false, adopted: true, worktree: '/wt/5', description: 'DESC-MARK: why the PR exists', createdAt: new Date(Date.now() - 86_400_000).toISOString(), summary: 'read it',
    findings: [{ file: 'a.ts', line: 1, severity: 'consider', comment: 'c' }, { file: 'a.ts', line: 2, severity: 'nit', comment: 'n' }, { file: 'a.ts', line: 3, severity: 'praise', comment: 'p' }],
  } as never),
); // added by you, pre-reviewed: one consideration, a nit and some praise
store.upsertReview(review(6, { requested: false, posted: { sha: 's', at: now } } as never)); // you posted on it
store.upsert({
  issue: { id: 'T1', identifier: 'APP-1', title: 'LOCAL-ONE', url: 'u' }, status: 'working', worktree: '/w', holdPush: true,
  activity: [], subtasks: [], prs: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, repo: { name: 'app', path: '/r', defaultBranch: 'main', worktreeRoot: '/w' },
} as unknown as Task);
const older = new Date(Date.now() - 5 * 86_400_000).toISOString();
const prs = [pr(10, { isDraft: true }), pr(11, { reviewDecision: 'REVIEW_REQUIRED', ci: 'PENDING', updatedAt: older }), pr(14, { reviewDecision: 'REVIEW_REQUIRED', ci: 'SUCCESS' }), pr(20, { ci: 'FAILURE', title: 'STACK-BOTTOM' }), pr(21, { baseRefName: 'b20', reviewDecision: 'APPROVED', ci: 'SUCCESS', title: 'STACK-TOP' }), pr(15, { id: 'skip/app#15', repository: 'skip/app', title: 'PR-SKIPPED', ci: 'FAILURE' }), pr(12, { ci: 'FAILURE' }), pr(13, { reviewDecision: 'APPROVED', ci: 'SUCCESS' })];

const calls: string[] = [];
let sendDiff: ((id: string, diff: string) => void) | undefined;
const out = Object.assign(new PassThrough(), { columns: 170, rows: 64, isTTY: true });
let frame = '';
out.on('data', (b: Buffer) => {
  const t = b.toString();
  if (t.length > 40) frame = t;
});
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
const state = { prs, at: Date.now(), loading: false };
function Host() {
  const [ui, setUi] = useState<Record<string, unknown>>({});
  const ctx = {
    cfg: { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 }, excludeRepos: ['skip/*'] },
    teams: [], size: { columns: 170, rows: 64 }, now: Date.now(), cmdOpen: false, fullScreen: false, setFullScreen() {},
    ui, setUi: (p: Record<string, unknown>) => setUi((u) => ({ ...u, ...p })),
    setCapture() {}, setEscHandler() {}, toast() {}, back() {}, quit() {},
    onReviewDiff: (fn: (id: string, diff: string) => void) => ((sendDiff = fn), () => {}),
    navigate: (...a: unknown[]) => calls.push(`navigate ${JSON.stringify(a)}`),
    dispatcher: new Proxy(
      { myPrs: async () => state, onMyPrs: () => () => {} } as Record<string, unknown>,
      { get: (t, k: string) => t[k] ?? ((...args: unknown[]) => calls.push(`${k} ${JSON.stringify(args)}`)) },
    ),
  } as unknown as AppCtx;
  return createElement(AppContext.Provider, { value: ctx }, createElement(Box, { height: 43, width: 170, flexDirection: 'column' }, createElement(PrsView, {})));
}
const app = render(createElement(Host), { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
const plain = () => frame.replace(/\x1b\[[\d;]*m/g, '');
await wait(800);
{
  const f = plain();
  const order = ['Needs your review 2', "Needs your team's review 1", 'Local drafts, reviewed before they push 1', 'Your drafts 1', 'Waiting for review or checks 2', 'Needs action 2', 'Ready to merge 2', 'You reviewed, waiting on the author 1'];
  const where = order.map((t) => f.indexOf(t));
  check('every section, in order, with its count', where.every((i, n) => i !== -1 && (n === 0 || i > where[n - 1])), `${where.join(',')}\n${f.slice(0, 2500)}`);
  check('each row under its own section', f.indexOf('REQ-1') < f.indexOf("Needs your team's") && f.indexOf('REQ-2') > f.indexOf("Needs your team's") && f.indexOf('PR-12') > f.indexOf('Needs action') && f.indexOf('PR-13') > f.indexOf('Ready to merge'));
  check('a request already answered is not asking any more', !/REQ-3/.test(f));
  check('UPD and RAN say whether the PR moved since colinear ran, and ↻ flags a push since its review', /UPD\s+RAN/.test(f) && /↻ lib#1\s+now\s+2h/.test(f) && /● lib#2|○ lib#2/.test(f) && /\+ lib#5\s+now\s+—/.test(f), f.slice(0, 1500));
  check('a PR in an excluded repo is left out, and the header counts it', !/app#15/.test(f) && /1 in excluded repos/.test(f), f.slice(0, 400));
  check('the cursor opens on the first PR, not a header', /asked of you/.test(f), f.slice(0, 2500));
  // a request's preview is the workspace's: the description, the findings, what to read
  check('the request preview has the PR description', /description — alice/.test(f) && f.includes('DESC-MARK: why the PR exists'), f.slice(0, 3000));
  check("and colinear's findings", /1 finding · 2 nits and notes/.test(f) && /consider\s+a\.ts:1 c/.test(f), f.slice(0, 3000));
  check('it asks for the description and the diff itself', calls.some((c) => c.startsWith('prAbout') && c.includes('x/lib#5')) && calls.some((c) => c.startsWith('reviewDiff') && c.includes('x/lib#5')), calls.join(' | '));
  check('a PR you added yourself wants your review too', f.indexOf('REQ-5') !== -1 && f.indexOf('REQ-5') < f.indexOf("Needs your team's"));
  check('what you already reviewed is folded until opened', /▸ You reviewed, waiting on the author 1/.test(f) && !/REQ-6/.test(f));
}
// with the local diff, the preview lists what to read in it
{
  sendDiff?.(
    'x/lib#5',
    ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1,2 +1,4 @@ function run() {', '-  go();', '+  if (ok) {', '+    go();', '+  }', ' end();'].join('\n'),
  );
  await wait();
  const f = plain();
  check('the request preview lists what to read once the diff is in', /behaviour 0\/1 read/.test(f) && /▱ ! a\.ts:1/.test(f), f.slice(0, 4000));
}
stdin.write('\r');
await wait();
check('enter on a request reads its diff (oldest request first)', calls.includes('navigate ["reviews","diff:x/lib#5"]'), calls.join(' | '));
stdin.write('w');
await wait();
check('w opens its workspace, to post and merge', calls.includes('navigate ["reviews","x/lib#5"]'), calls.join(' | '));
check('the count is blockers and considerations only, not nits or praise', /\b1 finding · 2 nits and notes/.test(plain()) && !/3 findings/.test(plain()), plain().slice(0, 2500));
calls.length = 0;
stdin.write('p');
await wait();
check('p on a request opens the post menu right here', /post to x\/lib#5/.test(plain()) && !calls.some((c) => c.startsWith('navigate')), plain().slice(-1500));
stdin.write('p');
await wait();
check('and p p posts its comments, without leaving :pulls', calls.some((c) => c.startsWith('postReview ["x/lib#5"')) && !calls.some((c) => c.startsWith('navigate')), calls.join(' | '));
stdin.write('m');
await wait();
check('m opens the merge menu right here', /merge x\/lib#5/.test(plain()) && !calls.some((c) => c.startsWith('navigate')), plain().slice(-1500));
stdin.write('\x1b');
await wait();
stdin.write('z');
await wait();
check('z folds the section it is in, to its header', /▸ Needs your review 2/.test(plain()) && !/REQ-1/.test(plain()), plain().slice(0, 1500));
stdin.write('\r');
await wait();
check('enter on the header opens it again', /▾ Needs your review 2/.test(plain()) && /REQ-1/.test(plain()));
check('by default a section keeps its own order', plain().indexOf('PR-11') < plain().indexOf('PR-14'));
stdin.write(',');
await wait();
check(', opens the sort bar', /each section its own/.test(plain()) && /updated/.test(plain()), plain().slice(0, 600));
stdin.write('\x1b[C');
await wait();
stdin.write('\r');
await wait();
check('sorted by updated, newest first, within each section', plain().indexOf('PR-14') < plain().indexOf('PR-11') && /sort: updated ↓/.test(plain()), plain().slice(0, 1500));
{
  const f = plain();
  check('by state, a stack is split across the sections its PRs are in', f.indexOf('app#20') < f.indexOf('Ready to merge') && f.indexOf('app#21') > f.indexOf('Ready to merge'), f.slice(0, 2500));
}
stdin.write('v');
await wait();
{
  const f = plain();
  const bottom = f.indexOf('app#20');
  const top = f.indexOf('app#21');
  check('v: your PRs in one section, the stack whole, top right under its bottom', /Your pull requests/.test(f) && !/Ready to merge/.test(f) && bottom !== -1 && top > bottom && f.slice(bottom, top).split('\n').length <= 2 && /stacks \(v\)/.test(f), f.slice(0, 2500));
  check('the sort still applies', /sort: updated ↓/.test(f));
}
app.unmount();

if (failures.length) {
  console.error(`:pulls sections: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log(':pulls sections: requests by you and your team, local drafts, your PRs by state, folding — ok');
process.exit(0);
