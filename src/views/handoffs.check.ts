import { PassThrough } from 'node:stream';
import { Box, render, useInput } from 'ink';
import { createElement } from 'react';
import { Dispatcher } from '../core/dispatcher.js';
import { isLocalDraft } from '../core/myprs.js';
import { withRound, HANDOFF_ROUNDS } from '../core/prhandoff.js';
import { inherited } from '../core/reviews.js';
import { store } from '../core/store.js';
import { sweepTaskReviews } from '../core/taskreview.js';
import type { Config, Review, ReviewHandoffRound, Task } from '../core/types.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { PrsView } from './PrsView.js';
import { HandoffHistory } from '../ui/HandoffHistory.js';
import { useTaskActions } from './taskActions.js';

/**
 * A task's review rounds leave the trail :pulls' `r l` leaves: what went to
 * the agent and what it answered. Before the push they sit on the task and
 * show on its local draft in :pulls; its PR's :reviews entry inherits them;
 * after the push the automatic rounds record theirs on the PR. And a task
 * reaches its PR in :pulls and :reviews from `v`.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));

const round = (at: number, extra: Partial<ReviewHandoffRound> = {}): ReviewHandoffRound => ({ at, to: "APP-1's agent", task: 'APP-1', count: 2, sent: `ROUND-${at}`, state: 'sending', ...extra });
const task = (id: string, extra: Partial<Task> = {}) =>
  ({
    issue: { id, identifier: id, title: `TITLE-${id}`, url: 'u' },
    status: 'pr_open', activity: [], subtasks: [], prs: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...extra,
  }) as unknown as Task;

// the trail itself
{
  let rounds = withRound(undefined, round(1));
  rounds = withRound(rounds, round(1), { state: 'sent', reply: 'FIXED' });
  check('a round is added, then answered in place', rounds.length === 1 && rounds[0].state === 'sent' && rounds[0].reply === 'FIXED');
  rounds = withRound(rounds, round(2), { reply: 'x'.repeat(20_000) });
  check('an answer is kept to its limit', (rounds[1].reply?.length ?? 0) <= 8000);
  let many: ReviewHandoffRound[] = [];
  for (let i = 0; i < HANDOFF_ROUNDS + 5; i++) many = withRound(many, round(i));
  check('the newest rounds are kept', many.length === HANDOFF_ROUNDS && many[0].at === 5);
}

// the PR inherits what came before it
{
  const local = { handoffs: [round(1, { state: 'sent' }), round(2, { state: 'sent' })] };
  const fresh = inherited(undefined, local);
  check("a task's PR review takes its rounds before the push", fresh?.length === 2 && fresh[0].at === 1);
  const later = inherited({ handoffs: [round(5)] } as Review, local);
  check('ahead of its own, oldest first', later?.map((r) => r.at).join() === '1,2,5', later?.map((r) => r.at).join());
  check('and once it has them, there is nothing to add', inherited({ handoffs: later } as Review, local) === undefined);
}

// a local draft: work on the branch, no PR, under or through the review before the push
check('a held task with no PR is a local draft', isLocalDraft(task('A', { status: 'working', worktree: '/w', holdPush: true })));
check('one with rounds and no PR yet still is (publishing)', isLocalDraft(task('A', { status: 'working', worktree: '/w', handoffs: [round(1)] })));
check('one with a PR is not — the PR has the rounds', !isLocalDraft(task('A', { worktree: '/w', holdPush: true, prs: [{ url: 'x' }] } as never)));

// after the push: the automatic round on the PR records itself, and the agent's answer lands on it
{
  store.upsert(task('APP-9', { worktree: '/w' }));
  store.upsertReview({
    id: 'o/app#9', number: 9, repository: 'o/app', title: 't', url: 'u', author: 'me', headRefName: 'h', baseRefName: 'main', isDraft: true,
    additions: 0, deletions: 0, changedFiles: 0, updatedAt: '', activity: [], status: 'ready', task: 'APP-9', repo: { name: 'app', path: '/r', worktreeRoot: '/w' },
    reviewedSha: 'abc', headSha: 'abc', autoRounds: 1, findings: [{ file: 'a.ts', line: 3, severity: 'blocking', comment: 'BROKEN-THING' }],
  } as unknown as Review);
  let answer: ((r: { ok: boolean; text: string }) => void) | undefined;
  sweepTaskReviews({ taskReviews: { auto: true, maxRounds: 2, beforePush: false } } as unknown as Config, {
    startReview: () => {},
    revise: (_id, _text, onReply) => ((answer = onReply), true),
  });
  const after = store.getReview('o/app#9');
  check('the round is on the PR, with what went', after?.handoffs?.length === 1 && /BROKEN-THING/.test(after.handoffs[0].sent) && after.handoffs[0].state === 'sending', JSON.stringify(after?.handoffs));
  answer?.({ ok: true, text: 'FIXED-IT-AND-PUSHED' });
  const answered = store.getReview('o/app#9')?.handoffs?.[0];
  check('and the revision ending is its answer', answered?.state === 'sent' && answered.reply === 'FIXED-IT-AND-PUSHED', JSON.stringify(answered));
}

// a revision tells whoever waits on it how it ended, once
{
  store.upsert(task('APP-7', { worktree: '/w' }));
  const d = new Dispatcher({ repos: [], concurrency: 0 } as unknown as Config) as unknown as {
    revise: Dispatcher['revise'];
    answer: (id: string, r: { ok: boolean; text: string }) => void;
  };
  const heard: string[] = [];
  check('revise takes an idle task', d.revise('APP-7', 'fix it', (r) => heard.push(`${r.ok}:${r.text}`)));
  d.answer('APP-7', { ok: true, text: 'done' });
  d.answer('APP-7', { ok: false, text: 'the revision did not finish' });
  check('the first ending is the answer, and only it', heard.join('|') === 'true:done', heard.join('|'));
}

// rendered: :pulls lists the local draft, and r h reads its rounds; v on a task goes to its PR
const calls: string[] = [];
function harness(view: () => ReturnType<typeof createElement>, dispatcher: object) {
  const out = Object.assign(new PassThrough(), { columns: 170, rows: 40, isTTY: true });
  let frame = '';
  out.on('data', (b: Buffer) => {
    const t = b.toString();
    if (t.length > 40) frame = t;
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const ctx = {
    cfg: { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 } },
    teams: [], size: { columns: 170, rows: 40 }, now: Date.now(), cmdOpen: false, fullScreen: false, setFullScreen() {},
    ui: {}, setUi() {}, setCapture() {}, setEscHandler() {}, toast() {}, back() {}, quit() {},
    navigate: (...a: unknown[]) => calls.push(`navigate ${JSON.stringify(a)}`),
    dispatcher: new Proxy(dispatcher, { get: (t: Record<string, unknown>, k: string) => t[k] ?? ((...args: unknown[]) => calls.push(`${k} ${JSON.stringify(args)}`)) }),
  } as unknown as AppCtx;
  const app = render(createElement(AppContext.Provider, { value: ctx }, createElement(Box, { height: 39, width: 170, flexDirection: 'column' }, view())), {
    stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  return { app, stdin, plain: () => frame.replace(/\x1b\[[\d;]*m/g, '') };
}
{
  store.upsert(
    task('APP-3', {
      status: 'working', worktree: '/w', holdPush: true, autoReviewRounds: 1,
      repo: { name: 'app', path: '/r', defaultBranch: 'main', worktreeRoot: '/w' },
      handoffs: [round(Date.now() - 60_000, { task: 'APP-3', to: "APP-3's agent", state: 'sent', sent: 'LOCAL-FINDINGS-SENT', reply: 'LOCAL-ANSWER: fixed both' })],
    } as never),
  );
  const h = harness(() => createElement(PrsView, {}), { myPrs: async () => ({ prs: [], at: Date.now(), loading: false }), onMyPrs: () => () => {} });
  await wait(800);
  check(':pulls lists the local draft, read against its base', /local → main/.test(h.plain()) && /TITLE-APP-3/.test(h.plain()) && /1 local draft/.test(h.plain()), h.plain().slice(0, 1200));
  check('its preview has the round and its answer', /round 1 · 2 comments/.test(h.plain()) && /LOCAL-ANSWER: fixed both/.test(h.plain()));
  h.stdin.write('r');
  await wait();
  h.stdin.write('h');
  await wait();
  check('r h opens its hand-offs, as a PR’s would', /hand-offs · APP-3, before the push/.test(h.plain()) && /LOCAL-FINDINGS-SENT/.test(h.plain()), h.plain().slice(0, 1200));
  h.stdin.write('\x1b');
  await wait();
  h.stdin.write('\r');
  await wait();
  check('enter reads its diff', calls.some((c) => c === 'navigate ["diff","APP-3"]'), calls.join(' | '));
  h.app.unmount();
}
{
  store.upsert(task('APP-4', { worktree: '/w', prs: [{ number: 44, url: 'https://github.com/o/app/pull/44', state: 'OPEN' }] } as never));
  function View() {
    const actions = useTaskActions();
    useInput((input, key) => actions.handleKey(input, key, store.get('APP-4')), { isActive: !actions.busy });
    return createElement(Box, { flexDirection: 'column' }, actions.modals);
  }
  const h = harness(() => createElement(View), {});
  await wait();
  h.stdin.write('v');
  await wait();
  check('v opens where else the task shows', /view APP-4 · o\/app#44/.test(h.plain()) && /its PR/.test(h.plain()) && !/in :pulls/.test(h.plain()), h.plain().slice(0, 800));
  h.stdin.write('r');
  await wait();
  check('v r opens its PR in :reviews', calls.some((c) => c === 'navigate ["reviews","diff:o/app#44"]'), calls.join(' | '));
  h.app.unmount();
}
{
  store.upsert(task('APP-5', { worktree: '/w', holdPush: true, prs: [] } as never));
  function View() {
    const actions = useTaskActions();
    useInput((input, key) => actions.handleKey(input, key, store.get('APP-5')), { isActive: !actions.busy });
    return createElement(Box, { flexDirection: 'column' }, actions.modals);
  }
  const h = harness(() => createElement(View), {});
  await wait();
  h.stdin.write('v');
  await wait();
  check('before it pushes, v r offers the local draft', /local draft in :pulls/.test(h.plain()), h.plain().slice(0, 800));
  h.stdin.write('r');
  await wait();
  check('and opens it in :pulls', calls.some((c) => c === 'navigate ["pulls","draft:APP-5"]'), calls.join(' | '));
  h.app.unmount();
}

// the history: a task's round shows its answer, and the open one what the agent is doing now
{
  store.upsert(task('APP-6', { activity: ['revising on your review', '⚒ Bash pulumi up --stack review'] } as never));
  const round = (extra: Partial<ReviewHandoffRound>): ReviewHandoffRound =>
    ({ at: Date.now() - 60_000, to: "APP-6's agent", task: 'APP-6', count: 2, sent: 'two comments', state: 'sent', ...extra }) as ReviewHandoffRound;
  const h = harness(
    () =>
      createElement(HandoffHistory, {
        review: { repository: 'o/app', number: 6, handoffs: [round({ reply: 'PUSHED-THE-FIX' }), round({ state: 'sending' })] },
        onClose() {}, onAttach() {}, onTask() {},
      }),
    {},
  );
  await wait();
  const f = h.plain();
  check("a task's round shows the agent's answer", /APP-6's agent answered/.test(f) && /PUSHED-THE-FIX/.test(f), f.slice(0, 1500));
  check('the open round shows what the task is doing now', /working on it/.test(f) && /pulumi up --stack review/.test(f), f.slice(0, 1500));
  h.app.unmount();
}

// a round that found nothing still belongs to the history: it is what let the draft publish
{
  const clean: ReviewHandoffRound = { at: Date.now() - 30_000, to: "APP-6's agent", task: 'APP-6', sha: 'c1ea4ed000', count: 0, sent: '', state: 'clean' };
  const h = harness(
    () =>
      createElement(HandoffHistory, {
        review: { repository: 'o/app', number: 6, handoffs: [{ ...clean, at: clean.at - 60_000, count: 2, sent: 'two comments', state: 'sent', reply: 'FIXED' }, clean] },
        onClose() {}, onAttach() {}, onTask() {},
      }),
    {},
  );
  await wait();
  const f = h.plain();
  check('a clean round shows in the history, at its head', /round 2 .*head c1ea4ed .*nothing to hand back/.test(f) && /found nothing to change/.test(f), f.slice(0, 1500));
  check('and sends nothing', !/round 2[^\n]*0 comments/.test(f) && (f.match(/colinear sent/g) ?? []).length === 1, f.slice(0, 1500));
  h.app.unmount();
}

if (failures.length) {
  console.error(`task hand-offs: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('task hand-offs: rounds before and after the push, the local draft in :pulls, v to its PR — ok');
process.exit(0);
