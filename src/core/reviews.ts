import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { log } from './log.js';
import { store } from './store.js';
import type { Config, OtherComment, RepoConfig, Review, ReviewFinding, ReviewHandoffRound, Task } from './types.js';
import { HANDOFF_ROUNDS } from './prhandoff.js';
import { repoExcluded } from './repofilter.js';

const exec = promisify(execFile);

interface SearchedPr {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  // a team's entry comes back null without an org scope, which is all the
  // signal needed: a request that is not you by name reached you by team
  reviewRequests?: { nodes: Array<{ requestedReviewer: { __typename?: string; login?: string } | null }> };
  createdAt?: string;
  // newest last; a team reviewer reads as null for the same reason as above
  timelineItems?: {
    nodes: Array<{ createdAt?: string; requestedReviewer?: { __typename?: string; login?: string } | null }>;
  };
  author: { login: string } | null;
  repository: { nameWithOwner: string };
  reviewDecision?: string | null;
  autoMergeRequest?: { enabledAt?: string } | null;
  isInMergeQueue?: boolean;
  latestReviews?: ReviewNodes;
}

type ReviewNodes = { nodes: Array<{ state: string; submittedAt?: string; author: { __typename?: string; login?: string } | null }> };

/** Asked of every PR the list follows: the verdict, and the latest review per person. */
const REVIEWS_FIELDS = `reviewDecision autoMergeRequest { enabledAt } isInMergeQueue
      latestReviews(first: 20) { nodes { state submittedAt author { __typename login } } }`;

/**
 * Everyone else's latest review: not yours, not the author's (a reply to
 * their own PR), not a bot's. A pending review is a draft nobody can see yet,
 * and a dismissed one has been withdrawn, so neither counts.
 */
export function othersReviewed(nodes: ReviewNodes | undefined, me: string, author: string | undefined): Review['othersReviewed'] {
  const out = (nodes?.nodes ?? [])
    .filter((n) => n.author?.login && n.author.__typename !== 'Bot' && !n.author.login.endsWith('[bot]'))
    .filter((n) => n.author!.login !== me && n.author!.login !== author)
    .filter((n) => n.state !== 'PENDING' && n.state !== 'DISMISSED')
    .map((n) => ({ login: n.author!.login!, state: n.state, ...(n.submittedAt ? { at: n.submittedAt } : {}) }));
  return out.length ? out : undefined;
}

/**
 * One GraphQL query for everything the list shows. `gh search prs` omits the
 * diff stats and branch names, which would otherwise need a `gh pr view` per
 * PR — 35 extra requests just to fill in a column.
 */
const SEARCH_QUERY = `
query($q: String!) {
  search(query: $q, type: ISSUE, first: 50) {
    nodes { ... on PullRequest {
      number title url isDraft createdAt updatedAt additions deletions changedFiles
      headRefName baseRefName
      headRefOid
      reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } } } }
      timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 20) {
        nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } } } }
      }
      author { login }
      repository { nameWithOwner }
      ${REVIEWS_FIELDS}
    } }
  }
}`;

let cachedLogin: string | undefined;

/** A PR you opened: what `v o` in :reviews leaves out. Undefined rather than false, so the field stays off rows it is not on. */
export function isMine(author: string | undefined, login: string): true | undefined {
  return author && login && author.toLowerCase() === login.toLowerCase() ? true : undefined;
}

/** GraphQL search has no @me, so resolve the login once. */
export async function viewerLogin(): Promise<string> {
  if (!cachedLogin) {
    const { stdout } = await exec('gh', ['api', 'user', '-q', '.login']);
    cachedLogin = stdout.trim();
  }
  return cachedLogin;
}

export interface PrDetails {
  headRefName: string;
  baseRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  body: string;
  files?: Array<{ path: string; additions: number; deletions: number }>;
}

export const reviewId = (repository: string, number: number) => `${repository}#${number}`;

/**
 * Is this review yours to care about? A request aimed at you personally, a PR
 * you added, one you have posted on, noted, or had colinear review — anything
 * you asked for or acted on. What it leaves out is the list's long tail: team
 * requests anyone on the team can take, and PRs that stopped asking you that
 * you never touched. `m` in :reviews narrows the list to these.
 */
export function involvesMe(r: Review): boolean {
  if (r.requested && r.requestedVia !== 'team') return true;
  return Boolean(r.adopted || r.posted || r.note || r.reviewedSha || r.doc || r.status === 'reviewing' || r.status === 'queued');
}

/**
 * When colinear last reviewed it: a running review is newest of all, one that
 * produced a document is dated by when its session ended, and one never
 * reviewed has no date — it sorts after every one that has.
 */
export function lastReviewed(r: Review, now = Date.now()): number | undefined {
  if (r.status === 'reviewing' || r.status === 'queued') return now;
  return (r.doc || r.summary) && r.endedAt ? r.endedAt : undefined;
}

/** The one spelling of "no local clone for this PR", so the poll can recognise
    the error it is curing rather than string-matching a near-copy. */
export const notConfigured = (repository: string) => `${repository} is not a configured repo`;

/** owner/repo for each configured repo, read from its git remotes (cached). */
const slugCache = new Map<string, string[]>();

export async function slugsFor(repo: RepoConfig): Promise<string[]> {
  const cached = slugCache.get(repo.path);
  if (cached) return cached;
  let slugs: string[] = [];
  try {
    const { stdout } = await exec('git', ['-C', repo.path, 'remote', '-v']);
    // both git@host:owner/name(.git) and https://host/owner/name(.git)
    slugs = [...stdout.matchAll(/[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s/g)].map((m) => m[1].toLowerCase());
  } catch (err) {
    // a path that doesn't exist yet (bad config, repo not cloned) must not be
    // remembered as "has no remotes" — that outlives the fix and the operator
    // is then told the repo isn't in the allowlist, which sends them to the
    // wrong file entirely
    log(`review: could not read remotes for ${repo.name} at ${repo.path}: ${String(err).slice(0, 80)}`);
    return [];
  }
  slugCache.set(repo.path, [...new Set(slugs)]);
  return slugCache.get(repo.path)!;
}

/**
 * The configured repo a PR belongs to, matched on git remotes rather than
 * names — a repo's colinear name rarely equals its GitHub slug.
 */
export async function repoForSlug(cfg: Config, nameWithOwner: string): Promise<RepoConfig | undefined> {
  const want = nameWithOwner.toLowerCase();
  for (const repo of cfg.repos) {
    if ((await slugsFor(repo)).includes(want)) return repo;
  }
  return undefined;
}

/**
 * PRs waiting on my review, across every repo my gh auth can see. Existing
 * reviews keep their state — only the PR metadata refreshes — so a pre-review
 * in flight is never clobbered by a poll.
 */
let recoveredOnce = false;

export async function pollReviewRequests(cfg: Config): Promise<void> {
  if (!recoveredOnce) {
    recoveredOnce = true;
    await recoverPostedReviews().catch((err) => log(`review recovery failed: ${String(err).slice(0, 160)}`));
  }
  await adoptTaskPrs(cfg).catch((err) => log(`adopting task PRs failed: ${String(err).slice(0, 160)}`));
  let prs: SearchedPr[];
  // needed past the query too: it is what tells a request of you from a
  // request of a team you are on
  let login = '';
  try {
    login = await viewerLogin();
    const { stdout } = await exec(
      'gh',
      [
        'api', 'graphql',
        '-f', `query=${SEARCH_QUERY}`,
        // archived repos can't be reviewed, merged, or commented on
        '-f', `q=is:pr is:open archived:false review-requested:${login}`,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    // a repo this context leaves out never becomes a review here
    prs = ((JSON.parse(stdout).data?.search?.nodes ?? []) as SearchedPr[]).filter((pr) => !repoExcluded(cfg.excludeRepos, pr.repository.nameWithOwner));
  } catch (err) {
    log(`review request poll failed: ${String(err).slice(0, 200)}`);
    return;
  }

  const seen = new Set<string>();
  for (const pr of prs) {
    const id = reviewId(pr.repository.nameWithOwner, pr.number);
    seen.add(id);
    const existing = store.getReview(id);
    const meta = {
      title: pr.title,
      url: pr.url,
      author: pr.author?.login ?? 'unknown',
      isDraft: pr.isDraft,
      updatedAt: pr.updatedAt,
      additions: pr.additions,
      deletions: pr.deletions,
      changedFiles: pr.changedFiles,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
      headSha: pr.headRefOid,
      // it came back from a review-requested search, so it is asking for yours
      requested: true,
      requestedVia: requestedVia(pr, login),
      createdAt: pr.createdAt,
      requestedAt: requestedAt(pr, login),
      reviewDecision: pr.reviewDecision ?? undefined,
      autoMerge: pr.autoMergeRequest ? true : undefined,
      queued: pr.isInMergeQueue || undefined,
      othersReviewed: othersReviewed(pr.latestReviews, login, pr.author?.login),
      mine: isMine(pr.author?.login, login),
    };
    if (existing) {
      // A review whose repo never resolved is stuck: the config it needed may
      // since have been fixed, or the repo cloned, and nothing else ever looks
      // again. Re-resolving is cheap (slugs are cached per path) and it is the
      // only way that record heals — retention would otherwise be the cure.
      const healed = existing.repo ? undefined : await repoForSlug(cfg, pr.repository.nameWithOwner);
      const patch: Partial<Review> = { ...meta };
      // re-requested, pushed to, commented on: whatever it was, it is new
      if (wakesHidden(existing, pr.updatedAt)) Object.assign(patch, wake(id));
      if (healed) {
        patch.repo = { name: healed.name, path: healed.path, worktreeRoot: healed.worktreeRoot };
        // and clear the refusal it caused — but only that one, so a real
        // failure is never quietly promoted back to reviewable
        if (existing.status === 'error' && existing.error === notConfigured(pr.repository.nameWithOwner)) {
          patch.status = 'pending';
          patch.error = undefined;
        }
        log(`review ${id}: repo resolved to ${healed.name}`);
      }
      // metadata only: status, findings and worktree belong to the operator
      if (JSON.stringify({ ...existing, ...patch }) !== JSON.stringify(existing)) {
        store.updateReview(id, patch);
      }
      // a PR can be pushed to and re-request review in one go, so this is
      // checked here too rather than only for the ones that left the search
      announceNewCommits(id, pr.headRefOid);
      continue;
    }
    const repo = await repoForSlug(cfg, pr.repository.nameWithOwner);
    store.upsertReview({
      id,
      number: pr.number,
      repository: pr.repository.nameWithOwner,
      status: 'pending',
      activity: [],
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0,
      ...(repo ? { repo: { name: repo.name, path: repo.path, worktreeRoot: repo.worktreeRoot } } : {}),
      ...meta,
    });
  }

  // A PR that stopped requesting my review is *usually* finished with: merged,
  // closed, or someone else took it. The exception is the review I just posted
  // — submitting a review FULFILS the request, so the PR drops out of the
  // search at the exact moment the work succeeds. Staling on absence alone
  // therefore forgot every PR reviewed through colinear within one poll.
  const inFlight = new Set(['reviewing', 'posting', 'queued']);
  // Investment: a posted verdict, findings written and waiting, a session that
  // can be resumed, or a checkout on disk. Absence from the search must never
  // stale these — submitting a review, suspending for attach, and answering a
  // question all fulfil or pause the request, and each has already destroyed
  // work by being read as "finished with". Absence alone only settles a review
  // nothing and nobody has touched.
  const posted = new Set(['commented', 'approved', 'changes_requested']);
  const invested = (r: Review) =>
    // adopted first: the operator asked for this one by name, and it was never
    // in the search whose absence this loop is reading
    Boolean(r.adopted) ||
    posted.has(r.status) ||
    r.status === 'ready' ||
    Boolean(r.sessionId) ||
    Boolean(r.findings?.length) ||
    Boolean(r.worktree);
  // Everything still live that the search did not return — your own pull
  // requests, ones you have already reviewed, ones a session is busy with —
  // is read back from GitHub directly, in batches. The search is the only
  // thing that used to refresh a review, so these kept whatever they were
  // when they last appeared in it: a PR marked ready out of band stayed a
  // draft in colinear for good.
  const absent = store.listReviews().filter((r) => !seen.has(r.id) && r.status !== 'stale');
  const lookups = absent.filter((r) => inFlight.has(r.status) || invested(r));
  const current = lookups.length ? await fetchPrs(lookups) : new Map<string, CurrentPr>();
  for (const review of absent) {
    const pr = current.get(review.id);
    // the metadata is GitHub's, whatever happens to the review itself
    if (pr) refreshMeta(review, pr);
    if (inFlight.has(review.status)) continue;
    if (invested(review)) {
      // stale only when the PR actually settles. Until then it stays on the
      // list — the author may push again, and the worktree is deliberately
      // kept for exactly that (docs/views/reviews.md). A PR that could not be
      // read is not a settled one.
      if (!pr || pr.state === 'OPEN') {
        // still open, but no longer asking: you have already had your say
        if (review.requested !== false || review.requestedVia !== undefined) {
          store.updateReview(review.id, { requested: false, requestedVia: undefined });
        }
        if (pr) announceNewCommits(review.id, pr.headRefOid);
        continue;
      }
      store.updateReview(review.id, { status: 'stale' });
      store.addReviewActivity(review.id, `PR ${pr.state.toLowerCase()} — review settled`);
      continue;
    }
    store.updateReview(review.id, { status: 'stale' });
    store.addReviewActivity(review.id, 'no longer awaiting my review');
  }
}

/** A pull request as the reconcile reads it back. */
export interface CurrentPr {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  /** OPEN · CLOSED · MERGED */
  state: string;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  author: { login: string } | null;
  reviewDecision?: string | null;
  autoMergeRequest?: { enabledAt?: string } | null;
  isInMergeQueue?: boolean;
  latestReviews?: ReviewNodes;
}

const PR_FIELDS = `number title url isDraft state createdAt updatedAt additions deletions changedFiles
  headRefName baseRefName headRefOid author { login }
  ${REVIEWS_FIELDS}`;

/** How many pull requests one GraphQL request asks about. */
const PR_BATCH = 25;

/**
 * The current state of many pull requests, keyed by review id, in one GraphQL
 * request per batch rather than a `gh pr view` each. A PR that comes back null
 * (deleted, or no longer visible to you) is simply absent from the map, and so
 * is a whole batch that fails — "could not read it" must never be mistaken for
 * "it closed".
 */
export async function fetchPrs(prs: Array<{ id: string; repository: string; number: number }>): Promise<Map<string, CurrentPr>> {
  const out = new Map<string, CurrentPr>();
  for (let i = 0; i < prs.length; i += PR_BATCH) {
    const batch = prs.slice(i, i + PR_BATCH);
    const parts = batch.map((pr, k) => {
      const [owner, name] = pr.repository.split('/');
      // GraphQL string literals take JSON's escaping, so JSON.stringify quotes them
      return `p${k}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${pr.number}) { ${PR_FIELDS} } }`;
    });
    let stdout = '';
    try {
      ({ stdout } = await exec('gh', ['api', 'graphql', '-f', `query=query { ${parts.join('\n')} }`], {
        maxBuffer: 10 * 1024 * 1024,
      }));
    } catch (err) {
      // one missing PR fails the whole response with errors, but gh still
      // prints the data it did get — keep that rather than losing the batch
      stdout = String((err as { stdout?: string }).stdout ?? '');
      if (!stdout.trim()) {
        log(`review refresh failed for ${batch.length} PR(s): ${String(err).slice(0, 160)}`);
        continue;
      }
    }
    let data: Record<string, { pullRequest?: CurrentPr | null } | null> = {};
    try {
      data = (JSON.parse(stdout) as { data?: typeof data }).data ?? {};
    } catch {
      continue;
    }
    batch.forEach((pr, k) => {
      const found = data[`p${k}`]?.pullRequest;
      if (found) out.set(pr.id, found);
    });
  }
  return out;
}

/**
 * Has a hidden review had activity since it was hidden? GitHub's own
 * `updatedAt` against the one recorded when you hid it — not the clock, so a
 * skewed machine cannot wake or bury anything. A review hidden before the
 * mark was kept has none, and is measured from the last `updatedAt` seen.
 */
export function wakesHidden(review: Review, updatedAt: string | undefined): boolean {
  if (!review.hidden || !updatedAt) return false;
  const since = review.hiddenSince ?? review.updatedAt;
  return !since || updatedAt > since;
}

/** The patch that puts a hidden review back, and the line that says why. */
function wake(id: string): Partial<Review> {
  store.addReviewActivity(id, 'new activity on the PR since you hid it — back on the list');
  return { hidden: undefined, hiddenSince: undefined };
}

/** GitHub's own description of the PR onto the review; nothing that is the operator's. */
export function refreshMeta(review: Review, pr: CurrentPr): void {
  const meta: Partial<Review> = {
    title: pr.title,
    url: pr.url,
    author: pr.author?.login ?? review.author,
    isDraft: pr.isDraft,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    headSha: pr.headRefOid,
    reviewDecision: pr.reviewDecision ?? undefined,
    autoMerge: pr.autoMergeRequest ? true : undefined,
    queued: pr.isInMergeQueue || undefined,
    othersReviewed: othersReviewed(pr.latestReviews, cachedLogin ?? '', pr.author?.login ?? review.author),
    mine: cachedLogin ? isMine(pr.author?.login ?? review.author, cachedLogin) : review.mine,
  };
  const changed = (Object.keys(meta) as Array<keyof Review>).filter(
    (key) => JSON.stringify(meta[key]) !== JSON.stringify(review[key]),
  );
  if (wakesHidden(review, pr.updatedAt)) {
    Object.assign(meta, wake(review.id));
    changed.push('hidden', 'hiddenSince');
  }
  if (!changed.length) return;
  if (changed.includes('isDraft')) {
    store.addReviewActivity(review.id, pr.isDraft ? 'PR moved back to draft' : 'PR marked ready for review');
  }
  store.updateReview(review.id, Object.fromEntries(changed.map((key) => [key, meta[key]])) as Partial<Review>);
}

/**
 * Un-stale reviews the sweep settled and should not have. Two ways that has
 * happened, both recovered here once per daemon start.
 *
 * The fulfilled-request bug: for a while, posting a review dropped the PR out
 * of the review-requested search and the reconcile read that absence as
 * "finished with". GitHub still knows the truth — the submitted review is
 * right there on the PR — so its status comes back from GitHub's own record.
 *
 * And adoption after staling: `:reviews <spec>` pinned the row but left the
 * status, so a pull request adopted *after* the sweep had settled it kept the
 * pin and stayed invisible, with nothing able to bring it back — the sweep
 * skips `stale` rows for good, and importing it again only re-set the pin.
 * `revivedStatus` stops new ones; this is for the ones already lost.
 *
 * Bounded by what staling never touches: retention drops settled reviews after
 * 30 days, so this walks at most a month of them, once.
 */
async function recoverPostedReviews(): Promise<void> {
  const stale = store.listReviews().filter((r) => r.status === 'stale');
  if (!stale.length) return;
  const login = await viewerLogin();
  for (const review of stale) {
    let state: string | undefined;
    let mine: string | undefined;
    try {
      const { stdout } = await exec('gh', [
        'pr', 'view', String(review.number), '--repo', review.repository,
        '--json', 'state,reviews',
      ]);
      const data = JSON.parse(stdout) as {
        state?: string;
        reviews?: Array<{ author?: { login?: string }; state?: string }>;
      };
      state = data.state;
      // the LATEST of my reviews decides: an approve after a comment is an approve
      mine = (data.reviews ?? []).filter((r) => r.author?.login === login).at(-1)?.state;
    } catch {
      continue; // could not check ≠ anything; leave it stale
    }
    if (state !== 'OPEN') continue;
    if (!mine) {
      // no review of ours to read a verdict from, but the operator had asked
      // for this one by name and the pull request is still open
      const revived = review.adopted ? revivedStatus(review, state) : undefined;
      if (!revived) continue;
      store.updateReview(review.id, { status: revived, error: undefined });
      store.addReviewActivity(review.id, 'recovered: adopted, and its PR is still open');
      log(`review recovery: ${review.id} stale -> ${revived} (adopted)`);
      continue;
    }
    const status =
      mine === 'APPROVED' ? 'approved' : mine === 'CHANGES_REQUESTED' ? 'changes_requested' : 'commented';
    store.updateReview(review.id, { status });
    store.addReviewActivity(review.id, `recovered: review is ${status} on an open PR`);
    log(`review recovery: ${review.id} stale -> ${status}`);
  }
}


/**
 * Say once when the author pushes past what you reviewed.
 *
 * The anchor is the commit your review was posted about (or, before posting,
 * the one the document was written against). `movedSince` records what has
 * already been announced, so a push is reported on the poll that finds it and
 * not on every poll thereafter.
 */
/**
 * Directly, or through a team you are on.
 *
 * The search returns both, and the PR lists its requested reviewers: if you
 * are among them by name it was asked of you, and if you are not — yet the PR
 * came back from a search for *your* requests — it reached you through a team.
 */
function requestedVia(pr: SearchedPr, login: string): 'you' | 'team' {
  const nodes = pr.reviewRequests?.nodes ?? [];
  const byName = nodes.some((n) => n.requestedReviewer?.login?.toLowerCase() === login.toLowerCase());
  return byName ? 'you' : 'team';
}

/**
 * When the request that is open now was made — the start of the review SLA
 * clock `:todo` weighs. The latest request event naming you, or naming a
 * team (unreadable without an org scope, which is itself the sign), since a
 * re-request restarts the wait. Falls back to the PR's creation: a PR opened
 * with reviewers already set may carry no event at all.
 */
function requestedAt(pr: SearchedPr, login: string): string | undefined {
  const events = pr.timelineItems?.nodes ?? [];
  const mine = events.filter((e) => {
    const who = e.requestedReviewer;
    return !who?.login || who.login.toLowerCase() === login.toLowerCase();
  });
  return mine.at(-1)?.createdAt ?? pr.createdAt;
}

function announceNewCommits(id: string, headSha?: string): void {
  const review = store.getReview(id);
  if (!review || !headSha) return;
  const reviewed = review.posted?.sha ?? review.reviewedSha;
  if (!reviewed || headSha === reviewed) return;
  if (review.movedSince === headSha) return;
  store.updateReview(id, { movedSince: headSha });
  store.addReviewActivity(
    id,
    review.posted
      ? `the author pushed since your review (${headSha.slice(0, 8)}) — r re-reviews`
      : `the author pushed since this was written (${headSha.slice(0, 8)}) — r refreshes it`,
  );
}

/**
 * `owner/repo#123`, `owner/repo/pull/123`, or the URL you copied out of the
 * browser. Returns undefined rather than throwing: this parses whatever the
 * operator typed into a command bar, and "that isn't a pull request" is an
 * answer, not an exception.
 */
export function parsePrSpec(spec: string): { repository: string; number: number } | undefined {
  const text = spec.trim().replace(/^https?:\/\/[^/]+\//, '');
  const m = /^([\w.-]+\/[\w.-]+)(?:#|\/pull\/|\/)(\d+)\/?$/.exec(text);
  if (!m) return undefined;
  const number = Number.parseInt(m[2], 10);
  return Number.isSafeInteger(number) && number > 0 ? { repository: m[1], number } : undefined;
}

/**
 * Put a pull request on the review list because the operator asked for it.
 *
 * The list is filled by `review-requested:<you>`, which by construction never
 * contains your own pull requests — you cannot request a review from yourself.
 * That default is right: the list is a queue of what other people are waiting
 * on. But reading your own work with the same tools is worth having, so this
 * is the door: name a PR and it joins the list, marked as adopted so the
 * reconcile knows the search's silence about it means nothing.
 */
/**
 * What adopting does to the status of a review already on the list.
 *
 * `undefined` means leave it alone, which is the answer for every status the
 * operator owns — a posted verdict, a written review, a session in flight.
 * Only `stale` is the sweep's, and only it is undone, because adopting is the
 * operator saying "no, keep this".
 *
 * Reviving to `ready` rather than `pending` where a review was already written
 * is the difference between getting the pull request back and getting it back
 * with the work that had been done on it.
 */
export function revivedStatus(existing: Review, prState: string): Review['status'] | undefined {
  if (existing.status !== 'stale') return undefined;
  // a settled pull request has nothing to come back to
  if (prState !== 'OPEN') return undefined;
  return existing.findings?.length || existing.doc ? 'ready' : 'pending';
}

/**
 * Every open PR a colinear task opened, as a review in its own view of
 * :reviews (`t`). Adopted, because that is what keeps a review that never
 * came from the request search alive and refreshed until its PR settles —
 * and it is never asked of you, so it stays out of :todo's review queue.
 * One already on the list is only tagged; adopting it again would revive
 * what you settled or hid.
 */
/**
 * A task's PR review takes over the rounds its local review had before the
 * push, first, so `r h` on the PR reads from the first round to the last.
 * Undefined when there is nothing it lacks. Matched by when each was sent.
 */
export function inherited(review: Pick<Review, 'handoffs'> | undefined, task: Pick<Task, 'handoffs'>): ReviewHandoffRound[] | undefined {
  const have = new Set((review?.handoffs ?? []).map((r) => r.at));
  const missing = (task.handoffs ?? []).filter((r) => !have.has(r.at));
  if (!missing.length) return undefined;
  return [...missing, ...(review?.handoffs ?? [])].sort((a, b) => a.at - b.at).slice(-HANDOFF_ROUNDS);
}

export async function adoptTaskPrs(cfg: Config): Promise<void> {
  for (const task of store.list()) {
    for (const pr of task.prs) {
      if (pr.state !== 'OPEN') continue;
      const spec = parsePrSpec(pr.url);
      if (!spec) continue;
      const id = reviewId(spec.repository, spec.number);
      const existing = store.getReview(id);
      if (existing) {
        if (existing.task !== task.issue.identifier) store.updateReview(id, { task: task.issue.identifier });
        const rounds = inherited(existing, task);
        if (rounds) store.updateReview(id, { handoffs: rounds });
        continue;
      }
      try {
        await adoptReview(cfg, pr.url);
        const rounds = inherited(store.getReview(id), task);
        store.updateReview(id, { task: task.issue.identifier, requested: false, ...(rounds ? { handoffs: rounds } : {}) });
        store.addReviewActivity(id, `opened by colinear for ${task.issue.identifier} — r has an agent review it`);
      } catch (err) {
        log(`review: could not add ${task.issue.identifier}'s PR ${pr.url}: ${String(err).slice(0, 160)}`);
      }
    }
  }
}

export async function adoptReview(cfg: Config, spec: string): Promise<Review> {
  const parsed = parsePrSpec(spec);
  if (!parsed) {
    throw new Error(`${spec}: not a pull request — try owner/repo#123, or paste its URL`);
  }
  const { repository, number } = parsed;
  const id = reviewId(repository, number);
  const existing = store.getReview(id);

  const { stdout } = await exec(
    'gh',
    [
      'pr', 'view', String(number),
      '--repo', repository,
      '--json', 'title,url,isDraft,createdAt,updatedAt,additions,deletions,changedFiles,headRefName,baseRefName,headRefOid,author,state',
    ],
    { maxBuffer: 10 * 1024 * 1024 },
  ).catch((err: unknown) => {
    throw new Error(`${repository}#${number}: ${String((err as { stderr?: string })?.stderr ?? err).slice(0, 200)}`);
  });
  const pr = JSON.parse(stdout) as {
    title: string; url: string; isDraft: boolean; createdAt?: string; updatedAt: string;
    additions: number; deletions: number; changedFiles: number;
    headRefName: string; baseRefName: string; headRefOid: string;
    author: { login?: string } | null; state: string;
  };

  const meta = {
    title: pr.title,
    url: pr.url,
    author: pr.author?.login ?? 'unknown',
    isDraft: pr.isDraft,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    headSha: pr.headRefOid,
    adopted: true,
    mine: isMine(pr.author?.login, await viewerLogin().catch(() => '')),
  };

  if (existing) {
    // Already known. Adopting pins it and refreshes what the search would have
    // refreshed; nothing the operator owns is touched — except `stale`, which
    // is not theirs. Naming a pull request is asking for it back, and a review
    // the sweep had already settled would otherwise take the flag and stay
    // invisible, with nothing left to revive it: the sweep skips `stale` rows
    // for good. A review you hid with `H` comes back for the same reason.
    const revived = revivedStatus(existing, pr.state);
    const shown = { ...meta, hidden: undefined, hiddenSince: undefined };
    store.updateReview(id, revived ? { ...shown, status: revived, error: undefined } : shown);
    store.addReviewActivity(
      id,
      revived
        ? `adopted — back on the list${revived === 'ready' ? ' with the review it already had' : ''}`
        : 'adopted — it stays on the list until the PR settles',
    );
    return store.getReview(id)!;
  }

  const repo = await repoForSlug(cfg, repository);
  const review: Review = {
    id,
    number,
    repository,
    status: pr.state === 'OPEN' ? 'pending' : 'stale',
    activity: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    ...(repo ? { repo: { name: repo.name, path: repo.path, worktreeRoot: repo.worktreeRoot } } : {}),
    ...meta,
  } as Review;
  store.upsertReview(review);
  store.addReviewActivity(
    id,
    pr.state === 'OPEN'
      ? 'adopted — r runs a pre-review'
      : `adopted, but the PR is ${pr.state.toLowerCase()}`,
  );
  return review;
}

/**
 * What a PR's workspace shows about it, from a details read: the author's
 * description (HTML comments out — templates leave their instructions in
 * them) and GitHub's per-file counts.
 */
export function aboutPr(d: PrDetails): Pick<Review, 'description' | 'prFiles' | 'additions' | 'deletions' | 'changedFiles' | 'headRefName' | 'baseRefName'> {
  return {
    description: d.body.replace(/<!--[\s\S]*?-->/g, '').trim() || undefined,
    prFiles: (d.files ?? []).map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
    additions: d.additions,
    deletions: d.deletions,
    changedFiles: d.changedFiles,
    headRefName: d.headRefName,
    baseRefName: d.baseRefName,
  };
}

/** Fields the search endpoint doesn't return; needed before checking out. */
export async function fetchPrDetails(review: Review): Promise<PrDetails> {
  const { stdout } = await exec(
    'gh',
    [
      'pr', 'view', String(review.number),
      '--repo', review.repository,
      '--json', 'headRefName,baseRefName,additions,deletions,changedFiles,body,files',
    ],
    { maxBuffer: 10 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as PrDetails;
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

/**
 * GitHub allows one pending review per user per PR, and a leftover blocks
 * every new one. Clear ours before posting.
 */
export async function deletePendingReviews(review: Review): Promise<number> {
  const login = await viewerLogin();
  const { stdout } = await exec(
    'gh',
    [
      'api',
      `/repos/${review.repository}/pulls/${review.number}/reviews`,
      '--paginate',
      '--jq',
      `.[] | select(.user.login == "${login}" and .state == "PENDING") | .id`,
    ],
    { maxBuffer: 10 * 1024 * 1024 },
  );
  const ids = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const reviewId of ids) {
    await exec('gh', [
      'api', '--method', 'DELETE',
      `/repos/${review.repository}/pulls/${review.number}/reviews/${reviewId}`,
    ]);
  }
  return ids.length;
}

/**
 * Your review of this kind on GitHub at commit `sha`, if there is one: what
 * makes sending again a no-op even when colinear lost its own record — the
 * review was posted from github.com, another machine, or before a restore.
 */
export async function sentReview(review: Review, event: ReviewEvent, sha: string): Promise<string | undefined> {
  const login = await viewerLogin();
  const state = { COMMENT: 'COMMENTED', APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' }[event];
  const { stdout } = await exec(
    'gh',
    [
      'api',
      `/repos/${review.repository}/pulls/${review.number}/reviews`,
      '--paginate',
      '--jq',
      `.[] | select(.user.login == "${login}" and .commit_id == "${sha}" and .state == "${state}") | .html_url`,
    ],
    { maxBuffer: 10 * 1024 * 1024 },
  );
  return stdout.split('\n').map((l) => l.trim()).filter(Boolean).pop();
}

export interface PostedReview {
  id: number;
  url: string;
}

/**
 * Post a review straight to GitHub. The findings are already structured, so
 * this needs no model — which also means it either works or throws, instead
 * of a session reporting success it didn't have.
 */
/** One message in a PR's review conversation. */
export interface ThreadComment {
  author: string;
  body: string;
  /** inline comments carry a location; general discussion doesn't */
  file?: string;
  line?: number;
  /** true when it answers one of ours */
  isReply: boolean;
  at: string;
}

/**
 * The PR's conversation: inline review comments and general discussion,
 * oldest first. Read deterministically rather than by a session — an agent
 * asked to "check the thread" can report having read replies it never saw.
 */
export async function fetchReviewThread(review: Review, viewer?: string): Promise<ThreadComment[]> {
  const out: ThreadComment[] = [];
  const get = async (path: string) => {
    try {
      const { stdout } = await exec('gh', ['api', '--paginate', path], { maxBuffer: 10 * 1024 * 1024 });
      // --paginate concatenates arrays as separate JSON documents on one line
      return stdout
        .split(/(?<=\])\s*(?=\[)/)
        .flatMap((chunk) => (chunk.trim() ? (JSON.parse(chunk) as Record<string, unknown>[]) : []));
    } catch (err) {
      log(`review ${review.id}: could not read ${path}: ${String(err).slice(0, 80)}`);
      return [];
    }
  };

  const ours = new Set<number>();
  for (const c of await get(`/repos/${review.repository}/pulls/${review.number}/comments`)) {
    const user = String((c.user as { login?: string })?.login ?? '?');
    const id = Number(c.id);
    if (viewer && user === viewer) ours.add(id);
    out.push({
      author: user,
      body: String(c.body ?? ''),
      file: c.path ? String(c.path) : undefined,
      line: typeof c.line === 'number' ? c.line : undefined,
      isReply: Boolean(c.in_reply_to_id) && (!viewer || ours.has(Number(c.in_reply_to_id))),
      at: String(c.created_at ?? ''),
    });
  }
  for (const c of await get(`/repos/${review.repository}/issues/${review.number}/comments`)) {
    out.push({
      author: String((c.user as { login?: string })?.login ?? '?'),
      body: String(c.body ?? ''),
      isReply: false,
      at: String(c.created_at ?? ''),
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** The thread as the re-review prompt shows it: locations, authors, replies marked. */
export function formatThread(comments: ThreadComment[], limit = 40): string {
  if (!comments.length) return '(no comments on the PR yet)';
  const shown = comments.slice(-limit);
  const head = comments.length > shown.length ? `(showing the last ${limit} of ${comments.length})\n` : '';
  return (
    head +
    shown
      .map((c) => {
        const where = c.file ? `${c.file}${c.line ? `:${c.line}` : ''}` : 'discussion';
        return `- **${c.author}** on ${where}${c.isReply ? ' (replying to your comment)' : ''}:\n  ${c.body.trim().replace(/\n/g, '\n  ')}`;
      })
      .join('\n')
  );
}

/** How a posted review is attributed: the configured line, where it goes, and what the body holds. */
export interface Signing {
  signoff?: string;
  scope: 'all' | 'body';
  /** the body carries words the agent wrote (its verdict, an unanchored finding) */
  bodyByAgent: boolean;
}

/**
 * What goes to GitHub, built apart from the call so the rules can be checked.
 *
 * Two of them. A finding is labelled by its severity — `**nit** — …` — except
 * a `comment`, which is the operator's unlabelled question or note. And the
 * signoff goes only on what the agent wrote: with scope `all`, on each of its
 * inline comments and on a body that carries its words; with scope `body`, on
 * the body whenever the agent wrote any of the review. The operator's own words
 * are never attributed to it.
 */
export function reviewPayload(event: ReviewEvent, body: string, comments: ReviewFinding[], signing: Signing) {
  const line = signing.signoff?.trim();
  const sign = (text: string) => (line ? `${text}\n\n${line}` : text);
  const byAgent = (f: ReviewFinding) => f.by !== 'you';
  const inline = comments.filter((f) => f.line && f.file);
  const signBody = signing.scope === 'body' ? signing.bodyByAgent || inline.some(byAgent) : signing.bodyByAgent;
  return {
    event,
    body: body.trim() && signBody ? sign(body) : body,
    comments: inline.map((f) => {
      const label = f.severity && f.severity !== 'comment' ? `**${f.severity}** — ` : '';
      const text = `${label}${f.comment}`;
      return {
        path: f.file,
        line: f.line,
        side: 'RIGHT',
        // GitHub takes a block as start_line..line; both sides must be given
        // or it rejects the whole review rather than the one comment
        ...(f.startLine ? { start_line: f.startLine, start_side: 'RIGHT' } : {}),
        body: signing.scope === 'all' && byAgent(f) ? sign(text) : text,
      };
    }),
  };
}

/** what a review sends, hashed: the same review at the same head is sent once */
export function reviewDigest(event: ReviewEvent, body: string, comments: ReviewFinding[], signing: Signing): string {
  return createHash('sha256').update(JSON.stringify(reviewPayload(event, body, comments, signing))).digest('hex').slice(0, 16);
}

export async function submitReview(
  review: Review,
  event: ReviewEvent,
  body: string,
  comments: ReviewFinding[],
  signing: Signing,
): Promise<PostedReview> {
  const payload = reviewPayload(event, body, comments, signing);
  const dir = mkdtempSync(join(tmpdir(), 'coli-review-'));
  const file = join(dir, 'review.json');
  try {
    writeFileSync(file, JSON.stringify(payload));
    const { stdout } = await exec(
      'gh',
      ['api', '--method', 'POST', `/repos/${review.repository}/pulls/${review.number}/reviews`, '--input', file],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    const posted = JSON.parse(stdout) as { id: number; html_url: string };
    return { id: posted.id, url: posted.html_url };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function startReviewPolling(
  cfg: Config,
  afterPoll?: () => void | Promise<void>,
  intervalMs = 60_000,
): () => void {
  // at a minute's cadence a slow poll (gh retrying, a batch of new task PRs
  // to adopt) can still be running when the next is due; two at once would
  // adopt the same PR twice, so the later one just skips its turn
  let running = false;
  const poll = async () => {
    if (running) return;
    running = true;
    try {
      await pollReviewRequests(cfg);
      await afterPoll?.();
    } finally {
      running = false;
    }
  };
  void poll();
  const timer = setInterval(() => void poll(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * PR stacks, in the order the list draws them. A PR whose base branch is
 * another listed PR's head branch, in the same repository, sits on top of
 * it: the stack is drawn bottom first, each PR above one level deeper, right
 * under its base wherever the sort put the bottom of the stack. PRs in no
 * stack keep the sort's order untouched.
 *
 * `sorted` is the list as sorted; a stack's place is its bottom PR's place.
 * Only PRs in the list are linked — a stack whose bottom is filtered out or
 * settled starts at the lowest PR still shown.
 */
export function stackOrder<R extends Pick<Review, 'id' | 'repository' | 'headRefName' | 'baseRefName'>>(
  sorted: R[],
): { order: R[]; depth: Map<string, number>; stacked: Set<string> } {
  const key = (repo: string, branch: string) => `${repo.toLowerCase()}\u0000${branch}`;
  const byHead = new Map<string, R>();
  for (const r of sorted) if (r.headRefName) byHead.set(key(r.repository, r.headRefName), r);
  const parentOf = (r: R): R | undefined => {
    if (!r.baseRefName) return undefined;
    const p = byHead.get(key(r.repository, r.baseRefName));
    return p && p.id !== r.id ? p : undefined;
  };
  const children = new Map<string, R[]>();
  for (const r of sorted) {
    const p = parentOf(r);
    if (p) children.set(p.id, [...(children.get(p.id) ?? []), r]);
  }
  const order: R[] = [];
  const depth = new Map<string, number>();
  const stacked = new Set<string>();
  const placed = new Set<string>();
  const walk = (r: R, d: number) => {
    if (placed.has(r.id)) return; // a cycle of bases: draw each PR once
    placed.add(r.id);
    order.push(r);
    depth.set(r.id, d);
    const kids = children.get(r.id) ?? [];
    if (kids.length || d > 0) stacked.add(r.id);
    for (const k of kids) walk(k, d + 1);
  };
  for (const r of sorted) if (!parentOf(r)) walk(r, 0);
  // anything left sat in a cycle with no bottom: listed where the sort put it
  for (const r of sorted) if (!placed.has(r.id)) walk(r, 0);
  return { order, depth, stacked };
}


/**
 * Everything other people have said on the PR: inline comments (with the line
 * they sit on in the current head, if GitHub still places them), each review's
 * summary and verdict, and the discussion. Yours are left out — they are your
 * own words, already in colinear or posted from it. Read deterministically,
 * like the thread, rather than by asking an agent to look.
 */
export async function fetchOthers(review: Pick<Review, 'id' | 'repository' | 'number'>, viewer?: string): Promise<OtherComment[]> {
  const get = async (path: string): Promise<Record<string, unknown>[]> => {
    try {
      const { stdout } = await exec('gh', ['api', '--paginate', path], { maxBuffer: 10 * 1024 * 1024 });
      return stdout
        .split(/(?<=\])\s*(?=\[)/)
        .flatMap((chunk) => (chunk.trim() ? (JSON.parse(chunk) as Record<string, unknown>[]) : []));
    } catch (err) {
      log(`review ${review.id}: could not read ${path}: ${String(err).slice(0, 80)}`);
      return [];
    }
  };
  const who = (c: Record<string, unknown>) => {
    const user = c.user as { login?: string; type?: string } | undefined;
    return { author: String(user?.login ?? '?'), bot: user?.type === 'Bot' || /\[bot\]$/.test(String(user?.login ?? '')) || undefined };
  };
  const mine = (author: string) => Boolean(viewer) && author.toLowerCase() === viewer!.toLowerCase();
  const out: OtherComment[] = [];
  const base = `/repos/${review.repository}`;
  for (const c of await get(`${base}/pulls/${review.number}/comments`)) {
    const { author, bot } = who(c);
    if (mine(author) || !String(c.body ?? '').trim()) continue;
    out.push({
      author,
      bot,
      kind: 'inline',
      body: String(c.body),
      file: c.path ? String(c.path) : undefined,
      line: typeof c.line === 'number' ? c.line : undefined,
      startLine: typeof c.start_line === 'number' ? c.start_line : undefined,
      at: String(c.created_at ?? ''),
    });
  }
  for (const r of await get(`${base}/pulls/${review.number}/reviews`)) {
    const { author, bot } = who(r);
    const state = String(r.state ?? '');
    // a review with no summary is only the container for its inline comments, already above
    if (mine(author) || state === 'PENDING' || !String(r.body ?? '').trim()) continue;
    out.push({ author, bot, kind: 'review', body: String(r.body), state, at: String(r.submitted_at ?? '') });
  }
  for (const c of await get(`${base}/issues/${review.number}/comments`)) {
    const { author, bot } = who(c);
    if (mine(author) || !String(c.body ?? '').trim()) continue;
    out.push({ author, bot, kind: 'discussion', body: String(c.body), at: String(c.created_at ?? '') });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * Others' comments as the review prompt shows them: who, where, and what,
 * each cut short enough that forty of them do not crowd out the diff.
 */
export function formatOthers(others: OtherComment[] | undefined, limit = 40): string {
  if (!others?.length) return '';
  const shown = others.slice(-limit);
  const lines = shown.map((o) => {
    const where =
      o.kind === 'inline'
        ? `${o.file ?? '?'}${o.line ? `:${o.line}` : ' (outdated)'}`
        : o.kind === 'review'
          ? `review${o.state ? ` (${o.state.toLowerCase().replace('_', ' ')})` : ''}`
          : 'discussion';
    const body = o.body.trim().replace(/\s+/g, ' ');
    return `- **${o.author}**${o.bot ? ' (bot)' : ''} on ${where}: ${body.length > 600 ? `${body.slice(0, 600)}…` : body}`;
  });
  return `${others.length > shown.length ? `(the last ${limit} of ${others.length})\n` : ''}${lines.join('\n')}`;
}
