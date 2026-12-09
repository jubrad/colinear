import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressText, feedbackTally, MyPrs, overlay, mergeWhenReady, mergeWhenReadyStep, taskForPr, threadState, type MyPr } from './myprs.js';
import type { Task } from './types.js';

/**
 * :pulls says where each piece of review feedback stands, ties a PR to the
 * task that opened it, and hands the open feedback to that task's agent.
 * The states are what a typecheck cannot see, so they are pinned here.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const c = (author: string) => ({ author });
check('closed on GitHub is resolved', threadState({ isResolved: true, isOutdated: false, comments: [c('alice')] }, 'me') === 'resolved');
check('you wrote the last word: answered', threadState({ isResolved: false, isOutdated: false, comments: [c('alice'), c('ME')] }, 'me') === 'answered');
check('the code under it changed: outdated', threadState({ isResolved: false, isOutdated: true, comments: [c('alice')] }, 'me') === 'outdated');
check('otherwise open', threadState({ isResolved: false, isOutdated: false, comments: [c('alice')] }, 'me') === 'open');
check('your reply counts even on outdated code', threadState({ isResolved: false, isOutdated: true, comments: [c('alice'), c('me')] }, 'me') === 'answered');

const th = (state: 'open' | 'answered' | 'outdated' | 'resolved') => ({ state, comments: [] });
check('the tally lists what is there, open first', feedbackTally([th('resolved'), th('open'), th('open'), th('answered')]) === '2 open · 1 answered · 1 resolved', feedbackTally([th('resolved'), th('open'), th('open'), th('answered')]));
check('no threads, no tally', feedbackTally([]) === '');

const pr = {
  id: 'o/app#12', repository: 'o/app', number: 12, url: 'https://github.com/o/app/pull/12', headRefName: 'feat', baseRefName: 'main',
  title: 't', isDraft: true, updatedAt: '', verdicts: [],
  threads: [
    { path: 'a.ts', line: 3, state: 'open', comments: [{ id: 1, author: 'alice', body: 'this drops the error', at: '' }] },
    { path: 'b.ts', line: 9, state: 'resolved', comments: [{ id: 2, author: 'bob', body: 'RESOLVED-ONE', at: '' }] },
    { path: 'c.ts', state: 'outdated', comments: [{ id: 3, author: 'carol', body: 'rename this', at: '' }] },
  ],
} as MyPr;
const tasks = [
  { issue: { identifier: 'APP-1' }, prs: [{ number: 12, url: 'https://github.com/o/app/pull/12' }] },
  { issue: { identifier: 'APP-2' }, prs: [{ number: 12, url: 'https://github.com/o/other/pull/12' }] },
] as unknown as Task[];
check('a PR is tied to the task that opened it, by its URL', taskForPr(pr, tasks)?.issue.identifier === 'APP-1');
check('the same number in another repo is not it', taskForPr({ ...pr, url: 'https://github.com/o/third/pull/12', repository: 'o/third' }, tasks) === undefined);

const text = addressText(pr);
check('the agent gets the open and outdated feedback, with who said it', /a\.ts:3/.test(text) && /alice: this drops the error/.test(text) && /c\.ts/.test(text));
check('an outdated one is flagged to check before changing', /already addressed/.test(text));
check('a resolved one is not handed over', !/RESOLVED-ONE/.test(text));
check('it is told not to reply on GitHub itself, and to keep the PR draft', /Do not reply on GitHub yourself/.test(text) && /draft/.test(text));

// w: merge when ready — what it asks, and what it refuses to do
const ref = { repository: 'o/app', number: 12 };
check('w asks before turning it on', mergeWhenReadyStep(ref).enable === true && /merge o\/app#12 when ready/.test(mergeWhenReadyStep(ref).ask ?? ''));
check('and says it waits for approval when there is none yet', /once approved/.test(mergeWhenReadyStep({ ...ref, reviewDecision: 'REVIEW_REQUIRED' }).ask ?? ''));
check('on a PR already set, it asks to turn it off', mergeWhenReadyStep({ ...ref, autoMerge: true }).enable === false);
check('a queued PR is left to GitHub', !mergeWhenReadyStep({ ...ref, queued: true }).ask && /merge queue/.test(mergeWhenReadyStep({ ...ref, queued: true }).toast ?? ''));
check('a draft has to be ready first', !mergeWhenReadyStep({ ...ref, isDraft: true }).ask);

// the gh calls, against a fake gh: no method first (a merge queue refuses one),
// then the repo's method when gh asks for one; never --admin
{
  const dir = mkdtempSync(join(tmpdir(), 'coli-gh-'));
  const logFile = join(dir, 'calls');
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/sh
echo "$*" >> "${logFile}"
case "$*" in
  "repo view"*) echo '{"squashMergeAllowed":false,"mergeCommitAllowed":true}' ;;
  *"--auto --merge"*) echo "Pull request o/app#12 will be automatically merged via merge when all requirements are met" ;;
  *"--auto"*) echo "--merge, --rebase, or --squash required when not running interactively" >&2; exit 1 ;;
  *"--disable-auto"*) exit 0 ;;
esac
`,
  );
  chmodSync(join(dir, 'gh'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  const said = await mergeWhenReady('o/app', 12, true).catch((e: Error) => `ERR ${e.message}`);
  const calls = readFileSync(logFile, 'utf8').trim().split('\n');
  check('without a queue it falls back to the repo\'s method', /automatically merged via merge/.test(said), said);
  check('trying no method first', calls[0] === 'pr merge 12 -R o/app --auto' && calls.at(-1) === 'pr merge 12 -R o/app --auto --merge', calls.join(' | '));
  check('and never bypasses anything', !calls.some((c) => c.includes('--admin')));
  await mergeWhenReady('o/app', 12, false);
  check('off is --disable-auto', readFileSync(logFile, 'utf8').trim().split('\n').at(-1) === 'pr merge 12 -R o/app --disable-auto');
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
}

// the cache and the read that refreshes it
{
  const p = (id: string, updatedAt: string, extra: Partial<MyPr> = {}) => ({ id, repository: 'o/app', number: Number(id.split('#')[1]), title: id, url: '', isDraft: false, updatedAt, headRefName: 'h', baseRefName: 'main', verdicts: [], threads: [], ...extra }) as MyPr;
  const held = [p('o/app#1', '2026-01-03', { sessions: [{ id: 'S1' } as never] }), p('o/app#2', '2026-01-02'), p('o/app#3', '2026-01-01')];
  const after = overlay(held, [p('o/app#1', '2026-01-05', { title: 'NEW' }), p('o/app#4', '2026-01-04')], new Set(['o/app#3']));
  check('a fresh copy replaces the held one', after.find((x) => x.id === 'o/app#1')?.title === 'NEW');
  check('and keeps the sessions already matched', after.find((x) => x.id === 'o/app#1')?.sessions?.length === 1);
  check('a new PR is added, an untouched one stays, a merged one goes', after.some((x) => x.id === 'o/app#4') && after.some((x) => x.id === 'o/app#2') && !after.some((x) => x.id === 'o/app#3'));
  check('newest activity first', after.map((x) => x.number).join() === '1,4,2', after.map((x) => x.number).join());
  const dir = mkdtempSync(join(tmpdir(), 'coli-myprs-'));
  const file = join(dir, 'myprs.json');
  writeFileSync(file, JSON.stringify({ prs: held, at: 1234 }));
  const cached = new MyPrs(file).get();
  check('a new MyPrs opens on the cached list, with when it was read', cached.prs.length === 3 && cached.at === 1234 && !cached.loading);
  writeFileSync(file, '{broken');
  check('an unreadable cache is an empty list, not a crash', new MyPrs(file).get().prs.length === 0);
  rmSync(dir, { recursive: true, force: true });
}

// an action shows on its row at once, and a conversation with a PR's session is kept
{
  const dir2 = mkdtempSync(join(tmpdir(), 'coli-myprs2-'));
  const file2 = join(dir2, 'myprs.json');
  const row = { id: 'o/app#5', repository: 'o/app', number: 5, title: 't', url: '', isDraft: true, updatedAt: '2026-01-01', headRefName: 'h', baseRefName: 'main', verdicts: [], threads: [] } as MyPr;
  writeFileSync(file2, JSON.stringify({ prs: [row], at: 1 }));
  const m = new MyPrs(file2);
  m.patch('o/app#5', { isDraft: false });
  check('marked ready shows at once', m.get().prs[0].isDraft === false);
  m.exchange('o/app#5', { at: 1, to: 'claude x', session: { runtime: 'claude', id: 'x' }, sent: 'hi', state: 'sending' });
  m.exchange('o/app#5', { at: 1, to: 'claude x', session: { runtime: 'claude', id: 'x' }, sent: 'hi', state: 'answered', reply: 'hello' });
  check('an exchange is updated in place, not added twice', m.get().exchanges?.['o/app#5']?.length === 1 && m.get().exchanges?.['o/app#5']?.[0].reply === 'hello');
  check('and kept across a restart', new MyPrs(file2).get().exchanges?.['o/app#5']?.[0].reply === 'hello');
  m.patch('o/app#5', null);
  check('merged drops it from the list at once', m.get().prs.length === 0);
  rmSync(dir2, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`my prs: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — feedback is open, answered, outdated or resolved; a PR finds the task that opened it;\n     and only what is still open goes to the agent; w asks, tries the merge-queue way first, and\n     never bypasses');
