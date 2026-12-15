import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { log, STATE_DIR } from './log.js';
import { sessionIdsInBody, type PrSession } from './prsessions.js';
import { viewerLogin } from './reviews.js';
import { store } from './store.js';
import type { Review, Task } from './types.js';

const exec = promisify(execFile);

/** Where a piece of feedback stands. */
export type ThreadState =
  /** nobody has answered it, and the code under it has not changed */
  | 'open'
  /** you wrote the last word in it */
  | 'answered'
  /** the lines it was about changed after it was written — likely addressed, worth a look */
  | 'outdated'
  /** closed on GitHub */
  | 'resolved';

export interface PrComment {
  /** what a reply is posted against */
  id: number;
  author: string;
  bot?: boolean;
  body: string;
  at: string;
}

/** One review thread on your PR: a comment on a line, and the replies under it. */
export interface PrThread {
  path?: string;
  line?: number;
  state: ThreadState;
  comments: PrComment[];
}

/** One of your open PRs, as :pulls shows it. */
export interface MyPr {
  /** owner/repo#123 */
  id: string;
  repository: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  headRefName: string;
  baseRefName: string;
  /** APPROVED · CHANGES_REQUESTED · REVIEW_REQUIRED */
  reviewDecision?: string;
  /** MERGEABLE · CONFLICTING · UNKNOWN */
  mergeable?: string;
  /** SUCCESS · FAILURE · PENDING · ERROR, from the head commit's checks */
  ci?: string;
  /** the head commit, to tell whether colinear's review is of what is pushed now */
  headSha?: string;
  /** merge when ready is on: GitHub merges it once its requirements are met */
  autoMerge?: boolean;
  /** waiting in the base branch's merge queue */
  queued?: boolean;
  /** the latest verdict of each reviewer who gave one */
  verdicts: Array<{ author: string; state: string }>;
  threads: PrThread[];
  /** session ids its description names (an `## Agent session` section) */
  sessionIds?: string[];
  /** the Claude Code and Codex sessions behind it, on the daemon's disk */
  sessions?: PrSession[];
}

/** What a client draws: the list and when it was read. */
export interface MyPrsState {
  prs: MyPr[];
  /** when the whole list was last read; 0 before the first read, ever */
  at: number;
  loading: boolean;
  error?: string;
  /** what the read under way has got to, for the view to say while it shows the older list */
  progress?: string;
  /** what you said to each PR's agent session with `M`, and what it answered, by PR id */
  exchanges?: Record<string, PrExchange[]>;
}

/** One message to the agent session behind a PR (`M` in :pulls), and its answer. */
export interface PrExchange {
  at: number;
  /** `claude 1a2b3c4d` */
  to: string;
  session: { runtime: 'claude' | 'codex'; id: string };
  sent: string;
  reply?: string;
  state: 'sending' | 'answered' | 'failed';
}

/** Exchanges kept per PR, and how much of an answer each keeps. */
const EXCHANGES = 20;
const EXCHANGE_REPLY = 8000;

/**
 * The last read laid under a fresh partial one: PRs it carries replace their
 * old copies (keeping the sessions already matched, until they are matched
 * again), new ones are added, the rest stay as they were. Newest activity first.
 */
export function overlay(held: MyPr[], fresh: MyPr[], drop: Set<string> = new Set()): MyPr[] {
  const old = new Map(held.map((p) => [p.id, p]));
  const byId = new Map(held.filter((p) => !drop.has(p.id)).map((p) => [p.id, p]));
  for (const p of fresh) byId.set(p.id, { ...p, sessions: p.sessions ?? old.get(p.id)?.sessions });
  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Where a thread stands, from GitHub's own record: resolved if closed there;
 * answered if you wrote its last comment; outdated if the lines it is about
 * changed since (the push that likely addressed it); open otherwise.
 */
export function threadState(t: { isResolved: boolean; isOutdated: boolean; comments: Array<{ author: string }> }, me: string): ThreadState {
  if (t.isResolved) return 'resolved';
  const last = t.comments.at(-1);
  if (last && me && last.author.toLowerCase() === me.toLowerCase()) return 'answered';
  if (t.isOutdated) return 'outdated';
  return 'open';
}

/** `2 open · 1 answered · 3 resolved` — the states present, in the order that matters. */
export function feedbackTally(threads: PrThread[]): string {
  const order: ThreadState[] = ['open', 'outdated', 'answered', 'resolved'];
  return order
    .map((s) => [s, threads.filter((t) => t.state === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`)
    .join(' · ');
}

/** Everything :pulls shows about one PR — asked by the search and by the read of named PRs alike. */
const PR_FIELDS = `
      number title url body isDraft state updatedAt headRefName baseRefName reviewDecision mergeable
      autoMergeRequest { enabledAt } isInMergeQueue
      repository { nameWithOwner }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
      latestReviews(first: 10) { nodes { author { login } state } }
      reviewThreads(first: 40) { nodes {
        isResolved isOutdated path line
        comments(first: 15) { nodes { databaseId author { login __typename } body createdAt } }
      } }`;

const QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 30, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {${PR_FIELDS}
    } }
  }
}`;

interface Node {
  number: number;
  title: string;
  url: string;
  body?: string;
  isDraft: boolean;
  /** OPEN · CLOSED · MERGED */
  state?: string;
  updatedAt: string;
  headRefName: string;
  baseRefName: string;
  reviewDecision?: string | null;
  mergeable?: string | null;
  autoMergeRequest?: { enabledAt?: string } | null;
  isInMergeQueue?: boolean;
  repository: { nameWithOwner: string };
  commits?: { nodes: Array<{ commit: { oid?: string; statusCheckRollup?: { state: string } | null } }> };
  latestReviews?: { nodes: Array<{ author?: { login: string } | null; state: string }> };
  reviewThreads?: {
    nodes: Array<{
      isResolved: boolean;
      isOutdated: boolean;
      path?: string;
      line?: number | null;
      comments: { nodes: Array<{ databaseId: number; author?: { login: string; __typename?: string } | null; body: string; createdAt: string }> };
    }>;
  };
}

/** One PR as GitHub answered it, in the shape :pulls keeps. */
function toMyPr(n: Node, me: string): MyPr {
  return {
    id: `${n.repository.nameWithOwner}#${n.number}`,
    repository: n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    url: n.url,
    sessionIds: sessionIdsInBody(n.body),
    isDraft: n.isDraft,
    updatedAt: n.updatedAt,
    headRefName: n.headRefName,
    baseRefName: n.baseRefName,
    reviewDecision: n.reviewDecision ?? undefined,
    mergeable: n.mergeable ?? undefined,
    autoMerge: n.autoMergeRequest ? true : undefined,
    queued: n.isInMergeQueue || undefined,
    ci: n.commits?.nodes[0]?.commit.statusCheckRollup?.state ?? undefined,
    headSha: n.commits?.nodes[0]?.commit.oid ?? undefined,
    verdicts: (n.latestReviews?.nodes ?? [])
      .filter((r) => r.author?.login && r.author.login.toLowerCase() !== me.toLowerCase())
      .map((r) => ({ author: r.author!.login, state: r.state })),
    threads: (n.reviewThreads?.nodes ?? []).map((t) => {
      const comments = t.comments.nodes.map((c) => ({
        id: c.databaseId,
        author: c.author?.login ?? '?',
        bot: c.author?.__typename === 'Bot' || /\[bot\]$/.test(c.author?.login ?? '') || undefined,
        body: c.body,
        at: c.createdAt,
      }));
      return { path: t.path, line: t.line ?? undefined, comments, state: threadState({ ...t, comments }, me) };
    }),
  };
}

/**
 * Every open PR you authored, in any repo your gh auth can see — up to `cap`.
 * The search is paged and each page is a few seconds, so `onPage` hears each
 * one as it lands: newest activity first, which is where a change is.
 */
export async function fetchMyPrs(cap = 120, onPage?: (page: MyPr[]) => void): Promise<MyPr[]> {
  const me = await viewerLogin();
  const out: MyPr[] = [];
  let after: string | undefined;
  do {
    const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `q=is:pr is:open author:${me} archived:false sort:updated-desc`];
    if (after) args.push('-f', `after=${after}`);
    const { stdout } = await exec('gh', args, { maxBuffer: 32 * 1024 * 1024 });
    const data = (JSON.parse(stdout) as { data?: { search?: { pageInfo: { hasNextPage: boolean; endCursor?: string }; nodes: Node[] } } }).data?.search;
    if (!data) break;
    const page = data.nodes.filter((n) => n?.repository).map((n) => toMyPr(n, me));
    out.push(...page);
    onPage?.(page);
    after = data.pageInfo.hasNextPage ? data.pageInfo.endCursor : undefined;
  } while (after && out.length < cap);
  return out;
}

/**
 * Named PRs, read directly rather than searched for: one aliased query, a
 * second or two where the whole search is fifteen. What :pulls reads first —
 * the rows on screen. Each comes back with its state, so one that merged or
 * closed since the last read can be dropped instead of shown open.
 */
export async function fetchPrsByRef(refs: Array<{ repository: string; number: number }>): Promise<Array<MyPr & { state?: string }>> {
  if (!refs.length) return [];
  const me = await viewerLogin();
  const parts = refs.map((r, i) => {
    const [owner, name] = r.repository.split('/');
    return `p${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${Math.floor(r.number)}) { ...F } }`;
  });
  const query = `query {\n${parts.join('\n')}\n}\nfragment F on PullRequest {${PR_FIELDS}\n}`;
  // One PR GitHub will not return — deleted, or in a repo this login lost —
  // makes gh exit non-zero for the whole batch, though the answer still
  // carries every other PR. Read what came back rather than lose them all.
  const stdout = await exec('gh', ['api', 'graphql', '-f', `query=${query}`], { maxBuffer: 32 * 1024 * 1024 })
    .then((r) => r.stdout)
    .catch((err: { stdout?: string }) => {
      if (err?.stdout?.includes('"data"')) return err.stdout;
      throw err;
    });
  const data = (JSON.parse(stdout) as { data?: Record<string, { pullRequest?: Node | null } | null> }).data ?? {};
  return Object.values(data).flatMap((repo) => (repo?.pullRequest?.repository ? [{ ...toMyPr(repo.pullRequest, me), state: repo.pullRequest.state }] : []));
}

/** The colinear task that opened this PR, if any: matched on the PR's own URL in the task's PR list. */
export function taskForPr(pr: Pick<MyPr, 'url' | 'repository' | 'number'>, tasks: Task[] = store.list()): Task | undefined {
  return tasks.find((t) =>
    t.prs.some((p) => p.url === pr.url || (p.number === pr.number && p.url.toLowerCase().includes(`/${pr.repository.toLowerCase()}/pull/`))),
  );
}

/** What an agent is handed to address a PR's open feedback. */
export function addressText(pr: MyPr): string {
  const open = pr.threads.filter((t) => t.state === 'open' || t.state === 'outdated');
  const lines = open.map((t) => {
    const where = t.path ? `${t.path}${t.line ? `:${t.line}` : ''}` : 'the PR';
    const convo = t.comments.map((c) => `  - ${c.author}${c.bot ? ' (bot)' : ''}: ${c.body.trim().replace(/\s+/g, ' ').slice(0, 800)}`).join('\n');
    return `- **${where}**${t.state === 'outdated' ? ' (the code under it has changed since — check whether it is already addressed)' : ''}\n${convo}`;
  });
  return `Review feedback on your PR ${pr.id} that is not yet resolved or answered:

${lines.join('\n')}

Work through each: fix what should be fixed, push to the same branch (${pr.headRefName}), and say plainly in your reply which you changed and which you disagree with and why. Do not reply on GitHub yourself — the operator answers there. PRs stay draft unless the operator promotes them.`;
}

/** Post a reply under a review comment, as you. Deterministic: a gh api call, never a session. */
export async function replyToComment(repository: string, number: number, commentId: number, body: string): Promise<void> {
  await exec('gh', ['api', '-X', 'POST', `/repos/${repository}/pulls/${number}/comments/${commentId}/replies`, '-f', `body=${body}`]);
}

export async function markReady(repository: string, number: number): Promise<void> {
  await exec('gh', ['pr', 'ready', String(number), '-R', repository]);
}

/**
 * Merge with a method the repo allows — squash first, then a merge commit,
 * then rebase — rather than guessing and failing. Returns the method used.
 */
export async function mergePr(repository: string, number: number): Promise<string> {
  const method = await mergeMethod(repository);
  await exec('gh', ['pr', 'merge', String(number), '-R', repository, `--${method}`]);
  return method;
}

/**
 * Merge when ready: GitHub merges the PR once its requirements are met — the
 * approvals, the checks — or, where the base branch has a merge queue, puts
 * it in the queue. `enable: false` turns it off again. Tried without a merge
 * method first, because a merge queue sets its own and refuses one; a repo
 * without a queue then asks for a method, and gets the one `!` would use.
 * What GitHub said comes back, since "will be merged" and "added to the
 * merge queue" are different news.
 */
export async function mergeWhenReady(repository: string, number: number, enable = true): Promise<string> {
  const pr = [String(number), '-R', repository];
  if (!enable) {
    await exec('gh', ['pr', 'merge', ...pr, '--disable-auto']);
    return `merge when ready is off for ${repository}#${number}`;
  }
  const said = (r: { stdout: string; stderr: string }) => (r.stdout || r.stderr).trim().split('\n')[0] || `${repository}#${number} merges when ready`;
  try {
    return said(await exec('gh', ['pr', 'merge', ...pr, '--auto']));
  } catch (err) {
    const text = String((err as { stderr?: string })?.stderr ?? err);
    if (/clean status|is in clean|already mergeable/i.test(text)) throw new Error(`${repository}#${number} can merge right now — ! merges it`);
    if (!/--merge|--squash|--rebase|not running interactively/i.test(text)) throw err;
  }
  const method = await mergeMethod(repository);
  return said(await exec('gh', ['pr', 'merge', ...pr, '--auto', `--${method}`]));
}

/**
 * What `w` does to a PR, in :pulls and :reviews alike: ask before turning merge
 * when ready on or off, or say why it does neither. A queued PR is past what
 * it can undo — taking one out of the queue is GitHub's to do.
 */
export function mergeWhenReadyStep(pr: { id?: string; repository: string; number: number; isDraft?: boolean; autoMerge?: boolean; queued?: boolean; reviewDecision?: string }): { enable?: boolean; ask?: string; toast?: string } {
  const name = `${pr.repository}#${pr.number}`;
  if (pr.queued) return { toast: `${name} is in the merge queue — o opens it to take it out` };
  if (pr.autoMerge) return { enable: false, ask: `turn off merge when ready for ${name}?` };
  if (pr.isDraft) return { toast: `${name} is a draft — it has to be ready for review first` };
  const waiting = pr.reviewDecision && pr.reviewDecision !== 'APPROVED' ? ' (it merges once approved and green)' : '';
  return { enable: true, ask: `merge ${name} when ready${waiting}? GitHub merges it, or queues it, once its requirements are met` };
}

/** The method `!` merges with: squash where the repo allows it, then a merge commit, then rebase. */
async function mergeMethod(repository: string): Promise<string> {
  const { stdout } = await exec('gh', ['repo', 'view', repository, '--json', 'squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed']);
  const allowed = JSON.parse(stdout) as { squashMergeAllowed?: boolean; mergeCommitAllowed?: boolean; rebaseMergeAllowed?: boolean };
  const method = allowed.squashMergeAllowed ? 'squash' : allowed.mergeCommitAllowed ? 'merge' : allowed.rebaseMergeAllowed ? 'rebase' : undefined;
  if (!method) throw new Error(`${repository} allows no merge method colinear knows`);
  return method;
}

/**
 * The daemon's copy of your PRs. Read only while someone is looking (:pulls
 * asks on open and every couple of minutes after): with ninety open PRs the
 * search costs dozens of GitHub points, too much to spend every minute for
 * a view that is closed.
 */
/** Where the last read is kept, so :pulls opens on it instantly — even after a restart. */
const CACHE_FILE = join(STATE_DIR, 'myprs.json');

export class MyPrs {
  private state: MyPrsState;
  private inflight?: Promise<void>;
  onChange?: (state: MyPrsState) => void;
  /** fills in each PR's sessions, from transcripts on the daemon's disk */
  withSessions?: (prs: MyPr[]) => Promise<MyPr[]>;

  constructor(private cacheFile: string | undefined = CACHE_FILE) {
    this.state = { prs: [], at: 0, loading: false };
    if (!cacheFile) return;
    try {
      const saved = JSON.parse(readFileSync(cacheFile, 'utf8')) as { prs?: MyPr[]; at?: number; exchanges?: MyPrsState['exchanges'] };
      if (Array.isArray(saved.prs)) this.state = { prs: saved.prs, at: saved.at ?? 0, loading: false, exchanges: saved.exchanges };
    } catch {
      // no cache yet, or an unreadable one: the first read fills it
    }
  }

  get(): MyPrsState {
    return this.state;
  }

  /**
   * Read GitHub again, the PRs named in `first` before anything else — the
   * rows on screen. They are one direct query, a second or two; the whole
   * search is pages of several seconds each, and each page lands in the list
   * as it arrives. Everything already held stays shown, marked by `at` as the
   * old read, until the new one replaces it. A read under way is joined
   * rather than doubled.
   */
  refresh(first: string[] = []): Promise<void> {
    if (this.inflight) return this.inflight;
    this.set({ loading: true, progress: first.length ? 'the PRs on screen first' : 'reading' });
    this.inflight = (async () => {
      const named = first.flatMap((id) => {
        const p = this.state.prs.find((x) => x.id === id);
        return p ? [{ repository: p.repository, number: p.number }] : [];
      });
      if (named.length) {
        const fresh = await fetchPrsByRef(named).catch((err) => {
          log(`my prs: on screen: ${String(err).slice(0, 200)}`);
          return [];
        });
        // merged or closed since the last read: gone from the list now, not after the search
        const gone = new Set(fresh.filter((p) => p.state && p.state !== 'OPEN').map((p) => p.id));
        this.set({ prs: overlay(this.state.prs, fresh.filter((p) => !gone.has(p.id)), gone), progress: 'the rest' });
      }
      let read = 0;
      const all = await fetchMyPrs(120, (page) => {
        read += page.length;
        this.set({ prs: overlay(this.state.prs, page), progress: `the rest — ${read} read` });
      });
      // the whole list is in: anything not in it is no longer open
      this.set({ prs: overlay([], all.map((p) => ({ ...p, sessions: this.state.prs.find((x) => x.id === p.id)?.sessions }))), at: Date.now(), error: undefined, progress: 'matching sessions' });
      const filled = this.withSessions
        ? await this.withSessions(this.state.prs).catch((err) => {
            log(`my prs: sessions: ${String(err).slice(0, 200)}`);
            return this.state.prs;
          })
        : this.state.prs;
      this.set({ prs: filled, loading: false, progress: undefined });
      this.save();
    })()
      .catch((err) => {
        log(`my prs: ${String(err).slice(0, 200)}`);
        this.set({ loading: false, progress: undefined, error: String((err as Error)?.message ?? err).slice(0, 200) });
      })
      .finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  /**
   * What an action just did to one PR, shown at once rather than after the
   * next read: marked ready, merge when ready on or off. `null` drops it —
   * merged. The read that follows confirms it or puts it right.
   */
  patch(id: string, change: Partial<MyPr> | null): void {
    const prs = change === null ? this.state.prs.filter((p) => p.id !== id) : this.state.prs.map((p) => (p.id === id ? { ...p, ...change } : p));
    this.set({ prs });
  }

  /** A message to a PR's agent session, or what became of it: kept with the PR, newest last. */
  exchange(prId: string, ex: PrExchange): void {
    const list = this.state.exchanges?.[prId] ?? [];
    const at = list.findIndex((x) => x.at === ex.at);
    const next = (at === -1 ? [...list, ex] : list.map((x, i) => (i === at ? ex : x))).slice(-EXCHANGES);
    this.set({ exchanges: { ...this.state.exchanges, [prId]: next.map((x) => (x.reply ? { ...x, reply: x.reply.slice(0, EXCHANGE_REPLY) } : x)) } });
    this.save();
  }

  private save() {
    if (!this.cacheFile) return;
    try {
      mkdirSync(dirname(this.cacheFile), { recursive: true });
      writeFileSync(`${this.cacheFile}.tmp`, JSON.stringify({ prs: this.state.prs, at: this.state.at, exchanges: this.state.exchanges }));
      renameSync(`${this.cacheFile}.tmp`, this.cacheFile);
    } catch (err) {
      log(`my prs: cache: ${String(err).slice(0, 200)}`);
    }
  }

  private set(patch: Partial<MyPrsState>) {
    this.state = { ...this.state, ...patch };
    this.onChange?.(this.state);
  }
}

/**
 * A task with work on its branch and no PR yet, under (or through) colinear's
 * review before the push. Leaves the list once the PR is up, which then has
 * the rounds.
 */
export function isLocalDraft(t: Pick<Task, 'prs' | 'worktree' | 'status' | 'holdPush' | 'handoffs'>): boolean {
  if (t.prs.length || !t.worktree || ['done', 'cancelled'].includes(t.status)) return false;
  return Boolean(t.holdPush || t.handoffs?.length);
}


/**
 * The sections :pulls groups everything into, in order: what is asked of you
 * first — a review by name, then through a team — then your tasks' work not
 * pushed yet, and then your own PRs by whose move it is.
 */
export type PullsSection = 'review-you' | 'review-team' | 'local' | 'drafts' | 'waiting' | 'action' | 'ready' | 'reviewed' | 'yours';
export const PULLS_SECTIONS: Array<{ key: PullsSection; title: string }> = [
  { key: 'review-you', title: 'Needs your review' },
  { key: 'review-team', title: "Needs your team's review" },
  { key: 'local', title: 'Local drafts, reviewed before they push' },
  { key: 'drafts', title: 'Your drafts' },
  { key: 'waiting', title: 'Waiting for review or checks' },
  { key: 'action', title: 'Needs action' },
  { key: 'ready', title: 'Ready to merge' },
  { key: 'reviewed', title: 'You reviewed, waiting on the author' },
];

/**
 * :pulls' other layout (`v`): your own PRs in one section, so a stack is drawn
 * whole instead of split across the sections its PRs' states put them in.
 */
export const PULLS_STACK_SECTIONS: Array<{ key: PullsSection; title: string }> = [
  ...PULLS_SECTIONS.filter((s) => ['review-you', 'review-team', 'local'].includes(s.key)),
  { key: 'yours', title: 'Your pull requests' },
  ...PULLS_SECTIONS.filter((s) => s.key === 'reviewed'),
];

/** folded until you open them: what you have already done is there to find, not to read every visit */
export const PULLS_FOLDED_BY_DEFAULT: PullsSection[] = ['reviewed'];

/**
 * Why one of your PRs is waiting on you, or nothing when it isn't: red CI,
 * changes requested, a conflict with its base, a review thread nobody has
 * answered. The first that applies, since that is the one to do first.
 */
export function needsAction(pr: Pick<MyPr, 'ci' | 'reviewDecision' | 'mergeable' | 'threads'>): string | undefined {
  if (pr.ci === 'FAILURE' || pr.ci === 'ERROR') return 'CI is failing';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'changes requested';
  if (pr.mergeable === 'CONFLICTING') return 'conflicts with its base';
  const open = pr.threads.filter((t) => t.state === 'open').length;
  if (open) return `${open} open thread${open === 1 ? '' : 's'}`;
  return undefined;
}

/**
 * Which section one of your PRs belongs in. A draft is a draft whatever else
 * is true of it — it is not asking anyone for anything yet. Then anything you
 * have to act on; then approved and green (or already queued) is ready; the
 * rest is waiting on reviewers or on CI.
 */
export function prSection(pr: Pick<MyPr, 'isDraft' | 'ci' | 'reviewDecision' | 'mergeable' | 'threads' | 'queued'>): Exclude<PullsSection, 'review-you' | 'review-team' | 'local' | 'reviewed'> {
  if (pr.isDraft) return 'drafts';
  if (needsAction(pr)) return 'action';
  if (pr.queued) return 'ready';
  if (pr.reviewDecision === 'APPROVED' && (!pr.ci || pr.ci === 'SUCCESS')) return 'ready';
  return 'waiting';
}

/**
 * Someone else's PR that wants your review: requested of you (or your team),
 * or one you added yourself (`:reviews owner/repo#123`) and have not posted
 * on. Not settled, not your own PR or your task's. Hidden ones (`H`) only
 * when asked for.
 */
export function isOpenRequest(r: Pick<Review, 'requested' | 'adopted' | 'posted' | 'hidden' | 'status' | 'mine' | 'task'>, withHidden = false): boolean {
  if (r.status === 'stale' || r.mine || r.task || (r.hidden && !withHidden)) return false;
  return Boolean(r.requested || (r.adopted && !r.posted));
}

/** Someone else's PR you have posted a review on, and that is no longer asking for you. */
export function isReviewedByYou(r: Pick<Review, 'requested' | 'adopted' | 'posted' | 'hidden' | 'status' | 'mine' | 'task'>, withHidden = false): boolean {
  if (r.status === 'stale' || r.mine || r.task || (r.hidden && !withHidden)) return false;
  return Boolean(r.posted) && !isOpenRequest(r, withHidden);
}
