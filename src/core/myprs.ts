import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { log } from './log.js';
import { sessionIdsInBody, type PrSession } from './prsessions.js';
import { viewerLogin } from './reviews.js';
import { store } from './store.js';
import type { Task } from './types.js';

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

/** One of your open PRs, as :prs shows it. */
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
  at: number;
  loading: boolean;
  error?: string;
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

const QUERY = `
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 30, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number title url body isDraft updatedAt headRefName baseRefName reviewDecision mergeable
      autoMergeRequest { enabledAt } isInMergeQueue
      repository { nameWithOwner }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      latestReviews(first: 10) { nodes { author { login } state } }
      reviewThreads(first: 40) { nodes {
        isResolved isOutdated path line
        comments(first: 15) { nodes { databaseId author { login __typename } body createdAt } }
      } }
    } }
  }
}`;

interface Node {
  number: number;
  title: string;
  url: string;
  body?: string;
  isDraft: boolean;
  updatedAt: string;
  headRefName: string;
  baseRefName: string;
  reviewDecision?: string | null;
  mergeable?: string | null;
  autoMergeRequest?: { enabledAt?: string } | null;
  isInMergeQueue?: boolean;
  repository: { nameWithOwner: string };
  commits?: { nodes: Array<{ commit: { statusCheckRollup?: { state: string } | null } }> };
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

/** Every open PR you authored, in any repo your gh auth can see — up to `cap`. */
export async function fetchMyPrs(cap = 120): Promise<MyPr[]> {
  const me = await viewerLogin();
  const out: MyPr[] = [];
  let after: string | undefined;
  do {
    const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `q=is:pr is:open author:${me} archived:false sort:updated-desc`];
    if (after) args.push('-f', `after=${after}`);
    const { stdout } = await exec('gh', args, { maxBuffer: 32 * 1024 * 1024 });
    const data = (JSON.parse(stdout) as { data?: { search?: { pageInfo: { hasNextPage: boolean; endCursor?: string }; nodes: Node[] } } }).data?.search;
    if (!data) break;
    for (const n of data.nodes) {
      if (!n?.repository) continue;
      out.push({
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
      });
    }
    after = data.pageInfo.hasNextPage ? data.pageInfo.endCursor : undefined;
  } while (after && out.length < cap);
  return out;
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
 * What `w` does to a PR, in :prs and :reviews alike: ask before turning merge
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
 * The daemon's copy of your PRs. Read only while someone is looking (:prs
 * asks on open and every couple of minutes after): with ninety open PRs the
 * search costs dozens of GitHub points, too much to spend every minute for
 * a view that is closed.
 */
export class MyPrs {
  private state: MyPrsState = { prs: [], at: 0, loading: false };
  private inflight?: Promise<void>;
  onChange?: (state: MyPrsState) => void;
  /** fills in each PR's sessions, from transcripts on the daemon's disk */
  withSessions?: (prs: MyPr[]) => Promise<MyPr[]>;

  get(): MyPrsState {
    return this.state;
  }

  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.set({ loading: true });
    this.inflight = fetchMyPrs()
      .then(async (prs) => {
        // a client hears only when it asks, so the list waits for its sessions:
        // a few seconds on the daemon's first read, milliseconds after
        const filled = this.withSessions
          ? await this.withSessions(prs).catch((err) => {
              log(`my prs: sessions: ${String(err).slice(0, 200)}`);
              return prs;
            })
          : prs;
        this.set({ prs: filled, at: Date.now(), loading: false, error: undefined });
      })
      .catch((err) => {
        log(`my prs: ${String(err).slice(0, 200)}`);
        this.set({ loading: false, error: String((err as Error)?.message ?? err).slice(0, 200) });
      })
      .finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private set(patch: Partial<MyPrsState>) {
    this.state = { ...this.state, ...patch };
    this.onChange?.(this.state);
  }
}
