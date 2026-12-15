import { AskChat, type AskActions, type AskTools } from './ask.js';
import { Reviewer, type SendOutcome } from './reviewer.js';
import { reviewedAtHead, reviewMenu, sentAtHead } from './reviewmenu.js';
import { store } from './store.js';
import type { Config, Review } from './types.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A review goes to GitHub once per head. Sending the same thing again — a
 * second approval, the same comments twice — is noise on someone else's PR,
 * and a sweep that is re-run (or a job on a cron) would otherwise do exactly
 * that. Likewise a review of a head already reviewed reads the same code to
 * say the same thing: the sweep sends what it has. Both can be forced: the
 * workspace's menu offers the sent item as "again", and the agent's tools
 * take `force` — which the agent sets only when told to.
 *
 * Only the paths that never reach GitHub are exercised here: colinear's own
 * record decides before any `gh` call is made.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const review = (n: number, extra: Partial<Review>): Review =>
  ({
    id: `o/r#${n}`, number: n, repository: 'o/r', title: 't', url: 'u', status: 'ready', activity: [],
    doc: '# review', summary: 's', headSha: 'abc', reviewedSha: 'abc',
    findings: [{ severity: 'nit', comment: 'rename', file: 'a.ts', line: 3 }], ...extra,
  }) as unknown as Review;
const posted = (event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES', sha = 'abc', digest?: string) =>
  ({ posted: { at: 1, event, url: `https://example.test/${event}`, comments: 1, sha, digest } }) as Partial<Review>;

// re-reviewing: only when something changed
check('a finished review of the current head is not run again', reviewedAtHead(review(1, {})));
check('new commits are', !reviewedAtHead(review(1, { headSha: 'def' })));
check('nothing written yet is', !reviewedAtHead(review(1, { doc: undefined, summary: undefined })));
check('a failed review is', !reviewedAtHead(review(1, { status: 'error' })));
check('a review posted at this head counts', reviewedAtHead(review(1, { reviewedSha: 'old', status: 'commented', ...posted('COMMENT') })));

// the menu: a sent item is offered as "again", forced
check('nothing sent: p p sends', !sentAtHead(review(1, {}), 'post') && !reviewMenu(review(1, {}))[0].label.includes('again'));
const sent = reviewMenu(review(1, posted('COMMENT')));
check('the comments sent at this head: p p says so', sent[0].label.includes('sent already; again resends') && sent[0].ask.startsWith('already sent at this head'), sent[0].label);
check('and resends when pressed', sent[0].action.kind === 'post' && sent[0].action.force === true);
check('but approving is still a first send', !sent[1].label.includes('again') && !('force' in sent[1].action && sent[1].action.force));
check('sent at an older head: a first send again', !sentAtHead(review(1, { reviewedSha: 'def', headSha: 'def', ...posted('COMMENT') }), 'post'));
check('a bare approval counts at the head', sentAtHead(review(1, { doc: undefined, summary: undefined, ...posted('APPROVE') }), 'approve'));

// the reviewer: colinear's own record makes it a no-op, before any gh call
const reviewer = new Reviewer({} as Config);
store.upsertReview(review(1, { status: 'commented', ...posted('COMMENT') }));
const again = (await reviewer.post('o/r#1')) as SendOutcome | undefined;
check('posting what already went up at this head is a no-op', again?.sent === false && again.url === 'https://example.test/COMMENT', JSON.stringify(again));
check('and leaves the review as it was', store.getReview('o/r#1')?.status === 'commented' && !store.getReview('o/r#1')?.error);
check('with a line in its activity', store.getReview('o/r#1')!.activity.some((a) => /not sent: this review is already on GitHub/.test(a)), JSON.stringify(store.getReview('o/r#1')!.activity));
const alreadySent = (reviewer as unknown as {
  alreadySent(id: string, event: string, sha: string | undefined, digest: string, comments: number): Promise<SendOutcome | undefined>;
}).alreadySent.bind(reviewer);
store.upsertReview(review(2, { status: 'commented', ...posted('COMMENT', 'abc', 'd1') }));
check('the same payload is already sent', (await alreadySent('o/r#2', 'COMMENT', 'abc', 'd1', 1))?.sent === false);
check('an edited review is not the same review', (await alreadySent('o/r#2', 'COMMENT', 'abc', 'd2', 1)) === undefined);
check('no head to compare against: not known to be sent', (await alreadySent('o/r#2', 'COMMENT', undefined, 'd1', 1)) === undefined);

// the @ chat's agent: it resends only with force
const ran: string[] = [];
const actions: AskActions = {
  run: async (id, action) => {
    ran.push(`${id} ${action.kind}${'force' in action && action.force ? ' forced' : ''}`);
    return `did ${action.kind} on ${id}`;
  },
  runJob: () => {},
  notify: () => {},
};
const chat = new AskChat({} as Config, () => {}, actions, join(mkdtempSync(join(tmpdir(), 'colinear-resend-')), 'conversations'), 10);
const tools = (chat as unknown as { tools(): AskTools }).tools();
tools.setConfirm(false);
const unforced = await tools.reviewMenu('o/r#1', 'p p');
check('pressing a sent item without force sends nothing', /already sent at its current head/.test(unforced) && !ran.length, unforced);
check('and says force sends it again', /with force/.test(unforced));
check('with force it goes', (await tools.reviewMenu('o/r#1', 'p p', true)) === 'did post on o/r#1' && ran.join() === 'o/r#1 post forced', ran.join());
check('force on a first send is passed along', (await tools.reviewMenu('o/r#1', 'p a', true)) === 'did approve on o/r#1' && ran.at(-1) === 'o/r#1 approve forced');
check('and a first send without force goes as usual', (await tools.reviewMenu('o/r#1', 'p x')) === 'did request-changes on o/r#1' && ran.at(-1) === 'o/r#1 request-changes');

if (failures.length) {
  console.error(`resend: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — a review goes up once per head unless forced, and a head already reviewed is sent, not reviewed again');
