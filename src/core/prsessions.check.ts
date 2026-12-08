import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorSession, authorSessions, handoffPlan } from './prhandoff.js';
import { interruptedHandoff } from './persist.js';
import { PrSessionIndex, repoFromUrl, sessionIdsInBody } from './prsessions.js';

/**
 * `r` in :pulls sends a review into the session that wrote the PR, so what is
 * pinned is which session that is: the one the PR names, then the one Claude
 * Code linked to it, then one that ran on its branch in its repo —
 * and never one that only mentions it, or colinear's own review of it. All
 * from a fabricated home, never the real one.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const home = mkdtempSync(join(tmpdir(), 'colinear-prsessions-'));
const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const user = (cwd: string, branch: string, text: string) =>
  line({ type: 'user', cwd, gitBranch: branch, entrypoint: 'cli', message: { role: 'user', content: text } });

const NAMED = '11111111-1111-4111-8111-111111111111';
const OPENED = '22222222-2222-4222-8222-222222222222';
const BRANCH = '33333333-3333-4333-8333-333333333333';
const OTHER_REPO = '44444444-4444-4444-8444-444444444444';
const REVIEW = '55555555-5555-4555-8555-555555555555';
const CODEX = '66666666-6666-7666-8666-666666666666';
const LOOKED = '77777777-7777-4777-8777-777777777777';

const cdir = join(home, '.claude', 'projects', '-work');
mkdirSync(cdir, { recursive: true });
// cwds that do not exist: the repo comes from the path, as for a removed worktree
writeFileSync(join(cdir, `${NAMED}.jsonl`), user('/gone/app-worktrees/old', 'feat-x', 'Start the parser'));
writeFileSync(join(cdir, `${OPENED}.jsonl`),
  user('/gone/app-worktrees/feat-x', 'feat-x', 'Build feature x') +
  line({ type: 'pr-link', sessionId: OPENED, prNumber: 7, prUrl: 'https://github.com/acme/app/pull/7', prRepository: 'acme/app' }));
// newer, linked too — but it only checked the PR's CI from somewhere else
writeFileSync(join(cdir, `${LOOKED}.jsonl`),
  user('/gone/ops', 'main', 'Why is CI red on these?') +
  line({ type: 'pr-link', sessionId: LOOKED, prNumber: 7, prUrl: 'https://github.com/acme/app/pull/7', prRepository: 'acme/app' }));
writeFileSync(join(cdir, `${BRANCH}.jsonl`), user('/gone/app', 'main', 'Look around') + user('/gone/app', 'feat-x', 'Now fix the test'));
writeFileSync(join(cdir, `${OTHER_REPO}.jsonl`), user('/gone/website', 'feat-x', 'Same branch name, other repo'));
writeFileSync(join(cdir, `${REVIEW}.jsonl`), user('/gone/app-worktrees/review-7', 'feat-x', 'Review acme/app#7'));

const xdir = join(home, '.codex', 'sessions', '2026', '11', '20');
mkdirSync(xdir, { recursive: true });
writeFileSync(join(xdir, `rollout-2026-11-20T10-00-00-${CODEX}.jsonl`),
  line({ type: 'session_meta', payload: { id: CODEX, cwd: '/gone/elsewhere', originator: 'codex-tui', git: { branch: 'unrelated', repository_url: 'git@github.com:acme/other.git' } } }) +
  line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Is https://github.com/acme/app/pull/7 good?' }] } }));

const t = Date.now() / 1000;
utimesSync(join(cdir, `${NAMED}.jsonl`), t - 600, t - 600);
utimesSync(join(cdir, `${OPENED}.jsonl`), t - 300, t - 300);
utimesSync(join(cdir, `${BRANCH}.jsonl`), t - 100, t - 100);
utimesSync(join(cdir, `${LOOKED}.jsonl`), t - 50, t - 50);

check('ssh and https remotes name the same repo', repoFromUrl('git@github.com:Acme/App.git') === 'acme/app' && repoFromUrl('https://github.com/acme/app') === 'acme/app');
const body = `Fixes it.\n\n## Agent session\n\n- Claude Code session: \`${NAMED.toUpperCase()}\`\n\nSee 99999999-9999-4999-8999-999999999999 for the benchmark.`;
check('a description names a session on a line that says so, and only there', sessionIdsInBody(body).join() === NAMED, sessionIdsInBody(body).join());

const index = new PrSessionIndex(home);
await index.refresh();
const label = (id: string) => (id === REVIEW ? 'acme/app#7' : undefined);
const isReview = (id: string) => id === REVIEW;
const found = await index.sessionsFor({ repository: 'acme/app', number: 7, headRefName: 'feat-x', sessionIds: [NAMED] }, label, isReview);
const via = Object.fromEntries(found.map((s) => [s.id, s.via]));
check('the session the PR names is found, and ranks first', found[0]?.id === NAMED && via[NAMED] === 'named', JSON.stringify(via));
check("Claude Code's pr-link ties the session it was linked to", via[OPENED] === 'linked');
check('a session that switched onto the branch, in that repo, is tied by branch', via[BRANCH] === 'branch');
check('the same branch name in another repo is not', !(OTHER_REPO in via));
check('a Codex transcript that only mentions the PR is the weakest tie', via[CODEX] === 'mentions' && found.at(-1)?.id === CODEX);
check('a transcript is kept with its path, for resuming', found.every((s) => s.path.endsWith('.jsonl') && s.cwd.startsWith('/gone/')));

const authors = authorSessions(found).map((s) => s.id);
check("the review goes to the PR's author, never a mention or colinear's own review", authorSession(found)?.id === NAMED && !authors.includes(CODEX) && !authors.includes(REVIEW), authors.join());
check('with no named session, the linked one that worked on the branch is the author, over a newer one that only looked', authorSession(await index.sessionsFor({ repository: 'acme/app', number: 7, headRefName: 'feat-x' }, label, isReview))?.id === OPENED);
// r resumes the author's session under the PR's own name — the shape a review's label has.
// It is still the author: what a session is decides it, not what it is called
{
  const handedOff = await index.sessionsFor({ repository: 'acme/app', number: 7, headRefName: 'feat-x', sessionIds: [NAMED] }, (id) => (id === NAMED || id === REVIEW ? 'acme/app#7' : undefined), isReview);
  check('the author stays the author while a hand-off runs under the PR\'s name', authorSession(handedOff)?.id === NAMED && !authorSessions(handedOff).some((s) => s.id === REVIEW), authorSessions(handedOff).map((s) => s.id).join());
}
check('a main-branch PR is not matched by branch', !(await index.sessionsFor({ repository: 'acme/app', number: 8, headRefName: 'main' })).some((s) => s.via === 'branch'));

// sending a review to its author: as it is when current and unsent, never twice at one head
{
  const ready = { status: 'ready' as const, headSha: 'h1', reviewedSha: 'h1' };
  check('a current review not yet sent goes as it is', handoffPlan(ready) === 'send');
  check('one already sent at this head is not sent again', handoffPlan({ ...ready, handoff: { to: 'x', state: 'sent', at: 1, sha: 'h1' } }) === 'sent');
  check('once the PR moves on, it is reviewed again', handoffPlan({ ...ready, headSha: 'h2', handoff: { to: 'x', state: 'sent', at: 1, sha: 'h1' } }) === 'review');
  check('a review sent at an older head, then redone, can go again', handoffPlan({ status: 'ready', headSha: 'h2', reviewedSha: 'h2', handoff: { to: 'x', state: 'sent', at: 1, sha: 'h1' } }) === 'send');
  check('a failed hand-off can be sent again', handoffPlan({ ...ready, handoff: { to: 'x', state: 'failed', at: 1, sha: 'h1' } }) === 'send');
  check('no review, or one not finished, is reviewed first', handoffPlan(undefined) === 'review' && handoffPlan({ status: 'pending' }) === 'review' && handoffPlan({ status: 'error' }) === 'review');
}

// a hand-off under way when the daemon stopped: its session died with it, so it comes back failed — and sendable
{
  const r = { handoff: { to: 'claude x', state: 'sending' as const, at: 1, count: 2, sha: 'h1' }, handoffs: [{ at: 1, to: 'claude x', count: 2, sent: 's', state: 'sending' as const }] };
  const cut = interruptedHandoff(r);
  check('an interrupted hand-off comes back failed', cut.handoff?.state === 'failed' && cut.handoffs?.[0].state === 'failed');
  check('its round says why there is no answer', /colinear restarted/.test(cut.handoffs?.[0].reply ?? ''));
  check('and it can be sent again', handoffPlan({ status: 'ready', headSha: 'h1', reviewedSha: 'h1', handoff: cut.handoff }) === 'send');
  check('a finished hand-off is left alone', Object.keys(interruptedHandoff({ handoff: { to: 'x', state: 'sent', at: 1 } })).length === 0);
}

if (failures.length) {
  console.error(`pr sessions: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log("ok — a PR's sessions are found by what names, links, branched or mentions it, ranked\n     in that order, and its review goes to the author, not a mention or a review");
