import { addressText, feedbackTally, taskForPr, threadState, type MyPr } from './myprs.js';
import type { Task } from './types.js';

/**
 * :prs says where each piece of review feedback stands, ties a PR to the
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

if (failures.length) {
  console.error(`my prs: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — feedback is open, answered, outdated or resolved; a PR finds the task that opened it;\n     and only what is still open goes to the agent');
