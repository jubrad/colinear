import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AskActions, AskChat, AskStore, type AskConversation, type AskTools, mergeStep, postStep } from './ask.js';
import { store as tasks } from './store.js';
import type { Config, Review } from './types.js';

/**
 * The @ chat's history: conversations kept on disk, listed newest first,
 * opened again with their session, and the newest one current after a
 * restart. No agent runs here — what is pinned is what is kept.
 *
 * And what reaches GitHub from it: posting and merging are proposed, wait
 * for the operator's y, and say what happened; a no posts nothing.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const dir = join(mkdtempSync(join(tmpdir(), 'colinear-ask-')), 'conversations');
const store = new AskStore(dir);
const conv = (id: string, at: number, first: string, sessionId?: string): AskConversation => ({
  id, startedAt: at, updatedAt: at, sessionId,
  messages: [{ from: 'you', text: first, at }, { from: 'colinear', text: 'done', at: at + 1 }],
});

check('nothing yet is an empty history', store.list().length === 0);
store.save({ id: 'blank', startedAt: 1, updatedAt: 1, messages: [] });
check('a conversation nothing was said in is not kept', store.list().length === 0);
store.save(conv('a', 1000, 'find the stack under o/r#1', 'sess-a'));
store.save(conv('b', 3000, 'review o/r#9'));
store.save(conv('c', 2000, 'list my  tasks\n please'));
const list = store.list();
check('newest first', list.map((h) => h.id).join() === 'b,c,a', list.map((h) => h.id).join());
check('titled by the first thing asked, on one line', list.find((h) => h.id === 'c')?.title === 'list my tasks please');
check('with how long it is', list[0].count === 2);
check('a saved conversation keeps its session', store.load('a')?.sessionId === 'sess-a');

const cfg = {} as Config;
const posted: string[] = [];
const merged: string[] = [];
const notes: string[] = [];
const actions: AskActions = {
  post: async (id, event) => {
    posted.push(`${id} ${event}`);
    return `posted ${id}`;
  },
  merge: async (repository, number, whenReady) => {
    merged.push(`${repository}#${number}${whenReady ? ' when ready' : ''}`);
    return `merged ${repository}#${number}`;
  },
  notify: (text) => notes.push(text),
};
const chat = new AskChat(cfg, () => {}, actions, dir);
check('a restart opens the newest conversation', chat.get().id === 'b' && chat.get().messages.length === 2);
check('opening a past one brings its messages back', chat.open('a') && chat.get().id === 'a' && chat.get().messages[0].text.startsWith('find the stack'));
check('a conversation that is gone does not open', !chat.open('nope') && chat.get().id === 'a');
chat.reset();
check('a new conversation starts empty', chat.get().messages.length === 0 && chat.get().id !== 'a');
check('and the old ones stay in the history', chat.history().length === 3);

// posting: refused up front where `p` would refuse, proposed otherwise
const review = (n: number, extra: Partial<Review>): Review =>
  ({
    id: `o/r#${n}`, number: n, repository: 'o/r', title: 't', url: 'u', status: 'ready', activity: [],
    doc: '# review', summary: 's', findings: [{ severity: 'nit', comment: 'rename', file: 'a.ts', line: 3 }, { severity: 'info', comment: 'explains' }], ...extra,
  }) as unknown as Review;
const ask = (step: ReturnType<typeof postStep> | ReturnType<typeof mergeStep>) => ('ask' in step ? step.ask : `REFUSED ${step.refuse}`);
check('a review is proposed with the comments it would post, info left out', ask(postStep(review(1, {}), 'comment')) === "post colinear's review of o/r#1 (1 comment)");
check('an approval carries the review', ask(postStep(review(1, {}), 'approve')) === "approve o/r#1 with colinear's review (1 comment)");
check('a bare approval needs no findings', ask(postStep(review(1, { findings: [], doc: undefined, summary: undefined }), 'approve')) === 'approve o/r#1');
check('a comment review with nothing parsed is refused', ask(postStep(review(1, { findings: [] }), 'comment')).startsWith('REFUSED'));
check('a review still running is refused', ask(postStep(review(1, { status: 'reviewing' }), 'comment')).startsWith('REFUSED'));

// merging now wants an approval and GitHub's go-ahead; when ready hands the wait to GitHub
const open = { state: 'OPEN', reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', title: 'Fix it' };
check('an approved, clean PR is proposed', ask(mergeStep('o/r#2', open, false)) === 'merge o/r#2 now (approved) — Fix it');
check('one waiting on review is not merged now', ask(mergeStep('o/r#2', { ...open, reviewDecision: 'REVIEW_REQUIRED' }, false)).includes('when_ready'));
check('nor one with no approval at all', ask(mergeStep('o/r#2', { ...open, reviewDecision: '' }, false)).startsWith('REFUSED'));
check('nor a blocked one', ask(mergeStep('o/r#2', { ...open, mergeStateStatus: 'BLOCKED' }, false)).startsWith('REFUSED'));
check('nor a draft, even when ready', ask(mergeStep('o/r#2', { ...open, isDraft: true }, true)).startsWith('REFUSED'));
check('nor a closed one', ask(mergeStep('o/r#2', { ...open, state: 'MERGED' }, false)) === 'REFUSED o/r#2 is merged, not open');
check('when ready is proposed for an unapproved PR', ask(mergeStep('o/r#2', { ...open, reviewDecision: 'REVIEW_REQUIRED' }, true)).startsWith('merge o/r#2 when ready'));

// the round trip: the tool waits on y or n, and only y reaches GitHub
tasks.upsertReview(review(1, {}));
const tools = (chat as unknown as { tools(): AskTools }).tools();
const tick = () => new Promise((r) => setTimeout(r, 0));
const no = tools.postReview('o/r#1', 'comment');
await tick();
const pending = chat.get().confirm;
check('a post waits for the operator', pending?.text === "post colinear's review of o/r#1 (1 comment)", JSON.stringify(pending));
check('and says so outside the chat', notes.some((n) => n.includes('@ to say y or n')));
chat.confirm(pending!.id, false);
check('n posts nothing and says so', (await no).startsWith('the operator said no') && !posted.length && !chat.get().confirm);
const yes = tools.postReview('o/r#1', 'approve');
await tick();
chat.confirm(chat.get().confirm!.id, true);
check('y posts it, the way A does', (await yes) === 'posted o/r#1' && posted.join() === 'o/r#1 APPROVE', posted.join());
const missing = await tools.postReview('o/r#77', 'comment');
check('a PR colinear has not reviewed is not proposed', missing.includes('start_review') && !chat.get().confirm);
const stopped = tools.postReview('o/r#1', 'comment');
await tick();
chat.cancel();
check('ctrl-x takes back what it was asking', (await stopped).startsWith('the operator said no') && posted.length === 1 && !chat.get().confirm);
check('nothing merged along the way', !merged.length);

if (failures.length) {
  console.error(`ask history: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — @ conversations are kept, listed newest first, opened again with their session,\n     and the newest is current after a restart; an empty one is never kept;\n     posting and merging wait for y, refuse what p and ! would, and n posts nothing');
