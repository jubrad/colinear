import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AskActions, AskChat, AskStore, type AskConversation, type AskTools, jobPlan } from './ask.js';
import { reviewMenu } from './reviewmenu.js';
import { store as tasks } from './store.js';
import type { Config, Review } from './types.js';

/**
 * The @ chat's history: conversations kept on disk, listed newest first,
 * opened again with their session, and the newest one current after a
 * restart. No agent runs here — what is pinned is what is kept.
 *
 * And what reaches GitHub from it: the PR workspace's own p and m menus,
 * pressed by key — the same items and the same reasons one is off. A press
 * waits for the operator's y unless they turned asking off for the
 * conversation; a no does nothing.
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
const ran: string[] = [];
const notes: string[] = [];
const actions: AskActions = {
  run: async (id, action) => {
    ran.push(`${id} ${action.kind}`);
    return `did ${action.kind} on ${id}`;
  },
  runJob: (id) => ran.push(`job ${id}`),
  notify: (text) => notes.push(text),
};
const chat = new AskChat(cfg, () => {}, actions, dir, 10);
check('a restart opens the newest conversation', chat.get().id === 'b' && chat.get().messages.length === 2);
check('opening a past one brings its messages back', chat.open('a') && chat.get().id === 'a' && chat.get().messages[0].text.startsWith('find the stack'));
check('a conversation that is gone does not open', !chat.open('nope') && chat.get().id === 'a');
chat.reset();
check('a new conversation starts empty', chat.get().messages.length === 0 && chat.get().id !== 'a');
check('and the old ones stay in the history', chat.history().length === 3);

// the menu is the workspace's: what the TUI draws is what the agent can press
const review = (n: number, extra: Partial<Review>): Review =>
  ({
    id: `o/r#${n}`, number: n, repository: 'o/r', title: 't', url: 'u', status: 'ready', activity: [],
    doc: '# review', summary: 's', findings: [{ severity: 'nit', comment: 'rename', file: 'a.ts', line: 3 }], ...extra,
  }) as unknown as Review;
const keys = (r: Review) => reviewMenu(r).map((i) => `${i.keys}${i.disabled ? '(off)' : ''}`).join(' ');
check('the p and m menus', keys(review(1, {})) === 'p p p a p x m m m w', keys(review(1, {})));
check('nothing written: p p is off', keys(review(1, { doc: undefined, summary: undefined })).startsWith('p p(off) p a p x'));
check('a review still running: nothing posts from under it', keys(review(1, { status: 'reviewing' })).startsWith('p p(off) p a(off) p x(off)'));
check('a draft does not merge', keys(review(1, { isDraft: true })).includes('m m(off)'));
check('merging an unapproved PR says so', reviewMenu(review(1, {})).find((i) => i.keys === 'm m')?.ask === 'merge o/r#1 — it is not approved?');

// the round trip: a press waits on y or n, and only y does anything
tasks.upsertReview(review(1, {}));
tasks.upsertReview(review(2, { doc: undefined, summary: undefined }));
// a conversation with something said in it: an empty one is never kept
chat.open('a');
const tools = (chat as unknown as { tools(): AskTools }).tools();
const tick = () => new Promise((r) => setTimeout(r, 0));
const no = tools.reviewMenu('o/r#1', 'p p');
await tick();
const pending = chat.get().confirm;
check('a press waits for the operator, with the workspace\'s own question', pending?.text === 'post 1 comment(s) to o/r#1?', JSON.stringify(pending));
check('and says so outside the chat', notes.some((n) => n.includes('@ to say y or n')));
chat.confirm(pending!.id, false);
check('n does nothing and says so', (await no).startsWith('the operator said no') && !ran.length && !chat.get().confirm);
const yes = tools.reviewMenu('o/r#1', 'p a');
await tick();
chat.confirm(chat.get().confirm!.id, true);
check('y runs the pick', (await yes) === 'did approve on o/r#1' && ran.join() === 'o/r#1 approve', ran.join());
const off = await tools.reviewMenu('o/r#2', 'p p');
check('an item that is off says why, and asks nothing', off.includes('nothing written to post yet') && !chat.get().confirm);
check('a key that is not in the menu lists the menu', (await tools.reviewMenu('o/r#1', 'p q')).includes('m w  merge when ready'));
const stopped = tools.reviewMenu('o/r#1', 'm m');
await tick();
chat.cancel();
check('ctrl-x takes back what it was asking', (await stopped).startsWith('the operator said no') && ran.length === 1 && !chat.get().confirm);

// a sweep waits for its reviews before posting
tasks.upsertReview(review(3, { status: 'reviewing' }));
const waiting = tools.waitForReviews(['o/r#3', 'o/r#1']);
let settled = false;
void waiting.then(() => (settled = true));
await new Promise((r) => setTimeout(r, 50));
check('wait_for_reviews waits while one is still running', !settled);
tasks.updateReview('o/r#3', { status: 'ready', findings: [{ severity: 'blocking', comment: 'no' }] as Review['findings'] });
const report = await waiting;
check('and then says how each came out', report.includes('o/r#3 · ready') && report.includes('1 asking for a change') && report.includes('o/r#1'), report);
check('a timeout says so', (await (async () => {
  tasks.upsertReview(review(4, { status: 'queued' }));
  return tools.waitForReviews(['o/r#4'], 0);
})()).includes('still running'));

// jobs: what would be created or changed is the question; a bad schedule or action is refused
const plan = (spec: Parameters<typeof jobPlan>[0], j?: Parameters<typeof jobPlan>[1]) => {
  const p = jobPlan(spec, j);
  return 'ask' in p ? p.ask : `REFUSED ${p.refuse}`;
};
check('a new job says what it may do, even when nothing is granted', plan({ name: 'sweep', prompt: 'review deps' }) === 'create job sweep: prompt "review deps" · may only read and report · runs by hand?', plan({ name: 'sweep', prompt: 'review deps' }));
check('and its schedule and grants', plan({ name: 'sweep', prompt: 'p', schedule: '0 9 * * 1-5', actions: ['merge', 'review'] }) === 'create job sweep: prompt "p" · runs 0 9 * * 1-5 · may review, merge?');
check('a new job needs a prompt', plan({ name: 'sweep' }).startsWith('REFUSED'));
check('a schedule cron does not understand is refused', plan({ name: 'sweep', prompt: 'p', schedule: 'every morning' }).startsWith('REFUSED every morning is not a schedule'));
check('an action that does not exist is refused', plan({ name: 'sweep', prompt: 'p', actions: ['deploy'] }).startsWith('REFUSED no such job action'));

const tickJob = () => new Promise((r) => setTimeout(r, 0));
const creating = tools.saveJob({ name: 'Dep sweep', prompt: 'review the dependabot PRs', schedule: '0 9 * * 1-5', actions: ['review', 'approve', 'merge'] });
await tickJob();
check('creating a job asks first', chat.get().confirm?.text.startsWith('create job Dep sweep:') === true && !tasks.listJobs().length, JSON.stringify(chat.get().confirm));
chat.confirm(chat.get().confirm!.id, true);
check('y creates it', (await creating).startsWith('created Dep sweep'));
const job = tasks.listJobs().find((j) => j.name === 'Dep sweep');
check('with its schedule, next run and grants', job?.schedule === '0 9 * * 1-5' && !!job.nextRunAt && job.actions.join() === 'review,approve,merge', JSON.stringify(job));
const pausing = tools.saveJob({ name: 'dep sweep', paused: true });
await tickJob();
check('changing it asks with only what changes', chat.get().confirm?.text === 'change job Dep sweep: paused?', JSON.stringify(chat.get().confirm));
chat.confirm(chat.get().confirm!.id, false);
check('n leaves it alone', (await pausing).startsWith('the operator said no') && !tasks.getJob(job!.id)?.paused);
check('list_jobs shows it', tools.listJobs('dep').includes('Dep sweep · 0 9 * * 1-5') && tools.listJobs('dep').includes('may: review, approve, merge'));
check('run_job starts it as r does', tools.runJob('DEP SWEEP').startsWith('started') && ran.at(-1) === `job ${job!.id}`);
check('job_report on a job that never ran says so', tools.jobReport('dep sweep') === 'Dep sweep has never run');

// "you don't need to ask me": the conversation remembers it
tools.setConfirm(false);
check('asking off shows', chat.get().confirmOff === true);
check('and a press goes straight through', (await tools.reviewMenu('o/r#1', 'm w')) === 'did auto-merge on o/r#1' && !chat.get().confirm);
const id = chat.get().id;
chat.reset();
check('a new conversation asks again', !chat.get().confirmOff);
chat.open(id);
check('the one it was turned off in still does not', chat.get().confirmOff === true);
tools.setConfirm(true);
check('and it can be turned back on', !chat.get().confirmOff);
tools.setConfirm(false);
check('with asking off, a job change goes straight through', (await tools.saveJob({ name: 'dep sweep', schedule: '' })).startsWith('changed Dep sweep: runs by hand') && !tasks.getJob(job!.id)?.schedule && !tasks.getJob(job!.id)?.nextRunAt);
tools.setConfirm(true);

if (failures.length) {
  console.error(`ask history: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — @ conversations are kept, listed newest first, opened again with their session,\n     and the newest is current after a restart; an empty one is never kept;\n     the p and m menus are pressed by key, wait for y unless told not to, and n does nothing');
