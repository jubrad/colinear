import { roundGuidance, type ReviewRound } from './reviewrounds.js';
import { modelsFor } from './models.js';
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, watch, type FSWatcher, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { agentFor, type SessionCallbacks, runtimeFor } from './agent.js';
import { guidanceFor } from './guidance.js';
import { log } from './log.js';
import { notify } from './notify.js';
import {
  deletePendingReviews,
  aboutPr,
  fetchPrDetails,
  fetchReviewThread,
  formatThread,
  notConfigured,
  fetchOthers,
  formatOthers,
  reviewDigest,
  sentReview,
  submitReview,
  viewerLogin,
  type ReviewEvent,
} from './reviews.js';
import { diffOver, expandDiff } from './codesearch.js';
import type { OtherComment } from './types.js';
import type { DiffAgainst } from './diff.js';
import { demoDiff, isDemo } from './demo.js';
import { askedLine, explainPrompt, type AskOptions } from './selfreview.js';
import { store } from './store.js';
import { extractFencedJson, hasFenceOpening, stripFence } from './fence.js';
import { validTierCalls, type TierCall } from './hunks.js';
import { questionSummary } from './types.js';
import type { ChatTurn, Config, Review, ReviewFinding, Severity } from './types.js';

const exec = promisify(execFile);

/** Also the self-review's document: a task's worktree carries the same file. */
export const REVIEW_FILE = '.colinear-review.md';

/** ~64KB of review is already far more than anyone reads; refuse to mirror more. */
const DOC_LIMIT = 64_000;

/** A diff past this is not being read line by line anyway. */
const DIFF_LIMIT = 2_000_000;

const SEVERITIES = new Set(['blocking', 'consider', 'nit', 'praise', 'comment', 'info']);

/**
 * How a reviewer writes each file's overview — shared by the PR review and
 * the task's local review, which draw them the same way: pinned at the top
 * of the margin while the cursor is in that file.
 */
export const FILE_NOTES_GUIDE = `**Each changed file gets one overview**: an \`info\` entry with \`file\` and no \`line\`, saying in a sentence or two what the change does in that file — the core logical change and why, not a list of the edits. The reader sees it pinned above that file's diff while they read it, so keep it brief. Skip files with no logic to explain: generated files, lockfiles, and files that only move versions (requirements.txt, package-lock.json, go.sum, Cargo.lock, a version bump in a manifest). With the overview carrying the file's story, a line-anchored \`info\` is only for a place where a specific line needs context the overview cannot give — a few per review, not one per hunk.`;

/** The reviewer's tier calls: a fence of their own, never posted. */
const TIER_FENCE = ['tiers'];

/**
 * How a reviewer says where the reader's attention should go — shared by the
 * PR review and the task's local review. Rules already tier the obvious
 * hunks (lockfiles, tests, docs, imports); this is for what only reading the
 * code can tell.
 */
export const TIERS_GUIDE = `**Tell the reader where to look.** The person reading your review reads the diff hunk by hunk, and colinear sorts every hunk into a tier: **critical** (where a mistake costs the most: concurrency, data integrity, security, a contract callers depend on, anything subtle that is easy to get wrong), **behavior** (logic that changes what the code does), **plumbing** (threading a value through, wiring, configuration — needed, but not where bugs hide), and the low-signal tiers **docs**, **tests** and **mechanical** (renames, moves, formatting, generated code), which are folded away. Rules already place the obvious ones from the path and the shape of the lines (tests, docs, imports, renames, a value passed through, and in Rust, Go and SQL the usual risk signals) and default everything else to behavior — so outside those languages **nothing is critical unless you say so**. The reader reads the critical hunks first, then behavior, then plumbing, and related hunks together. After the findings block, add a \`tiers\` block — a JSON array of \`{"file", "line", "tier", "why", "group"}\`, where \`line\` is any new-side line inside the hunk and \`why\` is a few words the reader sees on the hunk's header ("takes the lock before reading the map", "only threads the new flag through"). Leave out \`line\` to set every hunk of a file. Promote what is genuinely critical and demote plumbing and mechanical edits that only look like logic; leave the rest to the rules. \`group\` names a logical change that spans hunks ("the retry path", "the new flag, end to end"): give each of its hunks the same title and they are read one after another; an entry may carry only \`file\`, \`line\` and \`group\`. It is never posted.

\`\`\`tiers
[
  {"file": "src/pool.rs", "line": 88, "tier": "critical", "why": "releases the slot before the error path returns"},
  {"file": "src/cli.rs", "tier": "plumbing", "why": "passes the new flag through", "group": "the --dry-run flag"},
  {"file": "src/run.rs", "line": 40, "group": "the --dry-run flag"}
]
\`\`\``;

/** ```findings preferred, ```json accepted. */
const FENCE_NAMES = ['findings', 'json'];

/** Drop anything that isn't a finding rather than posting malformed comments. */
function validFindings(value: unknown): ReviewFinding[] {
  const list = Array.isArray(value)
    ? value
    : Array.isArray((value as { findings?: unknown })?.findings)
      ? (value as { findings: unknown[] }).findings
      : [];
  return list.flatMap((raw) => {
    const f = raw as Partial<ReviewFinding>;
    // the comment is the finding; a missing file just means it can't be
    // anchored, which is the body's job — dropping it would lose real review
    if (typeof f?.comment !== 'string' || !f.comment.trim()) return [];
    // absent severity marks the lead entry; a wrong one is just a typo
    const severity =
      f.severity === undefined || f.severity === null
        ? undefined
        : SEVERITIES.has(f.severity as string)
          ? (f.severity as Severity)
          : 'consider';
    const line = typeof f.line === 'number' && Number.isFinite(f.line) ? f.line : undefined;
    const file = typeof f.file === 'string' && f.file.trim() ? f.file.trim() : undefined;
    // a range that does not end after it starts is not a range; keeping the
    // anchor and dropping the start is better than refusing the whole comment
    const rawStart = typeof f.startLine === 'number' && Number.isFinite(f.startLine) ? f.startLine : undefined;
    const startLine = rawStart !== undefined && line !== undefined && rawStart < line ? rawStart : undefined;
    // only the operator's mark is kept; anything else is the agent's, which is
    // what an absent field already means
    const by = f.by === 'you' ? ('you' as const) : undefined;
    return [{ file, line, startLine, severity, comment: f.comment, ...(by ? { by } : {}) }];
  });
}

/**
 * Write findings back into the document's fence, leaving the prose exactly as
 * it was.
 *
 * The document is the artifact, so an annotation edited in the diff view has
 * to land *there* rather than in a second store the agent cannot see. The
 * splice uses the fence's own offsets for that reason — a rewrite of the whole
 * file would quietly discard whatever the agent wrote around it.
 */
export function writeFindings(text: string, findings: ReviewFinding[]): string {
  const json = JSON.stringify(findings, null, 2);
  const block = `\`\`\`findings\n${json}\n\`\`\``;
  const extracted = extractFencedJson(text, FENCE_NAMES);
  if (!extracted) return `${text.trimEnd()}\n\n${block}\n`;
  return `${text.slice(0, extracted.start)}${block}${text.slice(extracted.end)}`;
}

/**
 * Replace the comment anchored at file:line, add one if there is none, or drop
 * it when the comment is emptied. Returns the document unchanged if nothing
 * would change, so a no-op edit doesn't churn the file the daemon watches.
 */
export function upsertFinding(
  text: string,
  at: { file: string; line: number; startLine?: number },
  comment: string,
  severity?: Severity,
  /** who wrote it: a new finding written here is the operator's unless told otherwise */
  by?: 'you' | 'agent',
  /**
   * Which of the findings on this line, when there is more than one — a
   * comment and a note on the same line is ordinary, and so is the agent
   * flagging one line twice. Counted in document order among the findings
   * anchored at `at.line`; `-1` adds a new one beside them. Left out, it is
   * the first, which is what every caller meant before lines could stack —
   * and how adding a note to a commented line used to overwrite the comment.
   */
  nth?: number,
): string {
  const { findings } = parseDoc(text);
  const mark = (who: 'you' | 'agent' | undefined) => (who === 'you' ? { by: 'you' as const } : {});
  const here = findings.flatMap((f, i) => (f.file === at.file && f.line === at.line ? [i] : []));
  const idx = nth === -1 ? -1 : (here[nth ?? 0] ?? -1);
  const trimmed = comment.trim();
  if (!trimmed) {
    if (idx === -1) return text;
    return writeFindings(text, findings.filter((_, i) => i !== idx));
  }
  const next = [...findings];
  if (idx === -1) {
    next.push({
      file: at.file,
      line: at.line,
      ...(at.startLine ? { startLine: at.startLine } : {}),
      severity: severity ?? 'consider',
      comment: trimmed,
      ...mark(by ?? 'you'),
    });
  } else {
    // rewording the agent's comment leaves it the agent's; the toggle is how
    // it becomes yours
    const { by: was, ...rest } = next[idx];
    next[idx] = {
      ...rest,
      ...mark(by ?? was),
      comment: trimmed,
      severity: severity ?? next[idx].severity ?? 'consider',
      // re-commenting on a single line does not silently un-block an existing
      // range, but selecting a new one replaces it
      ...(at.startLine ? { startLine: at.startLine } : {}),
    };
  }
  return writeFindings(text, next);
}

/**
 * The doc carries the prose AND a fenced findings block, so one artifact stays
 * the source of truth. Structured output would have split them, and every chat
 * turn afterwards would need a second pass to keep the two in sync.
 */
export function parseDoc(text: string): { summary: string; findings: ReviewFinding[]; tiers: TierCall[]; fencePresent: boolean } {
  // both shapes turn up in the fence: a bare array, and { "findings": [...] }
  const extracted = extractFencedJson(text, FENCE_NAMES);
  const findings = extracted ? validFindings(extracted.value) : [];
  // the reviewer's say on where the reader's attention goes: its own fence,
  // since it is about the diff rather than anything that reaches GitHub
  const tierFence = extractFencedJson(text, TIER_FENCE);
  const tiers = tierFence ? validTierCalls(tierFence.value) : [];
  let prose = extracted ? text.slice(0, extracted.start) + text.slice(extracted.end) : text;
  prose = stripFence(prose, TIER_FENCE).trim();
  const summary =
    prose
      .split(/\n{2,}/)
      .map((block) => block.trim())
      .find((block) => block && !block.startsWith('#')) ?? prose.slice(0, 500);
  return { summary, findings, tiers, fencePresent: Boolean(extracted) || hasFenceOpening(text, FENCE_NAMES) };
}

/**
 * Runs assisted reviews of other people's PRs: check the branch out in a
 * worktree, read the diff, and produce a summary plus findings. Nothing
 * reaches GitHub until the operator asks for it — posting and the
 * approve/request-changes verdicts are separate, explicit steps.
 */
/** what a send did: went up, or was already there (a no-op), with its URL either way */
export interface SendOutcome {
  sent: boolean;
  url: string;
}

export class Reviewer {
  private aborts = new Map<string, AbortController>();
  /** one per review with a worktree: the doc is live while anything writes it */
  private watchers = new Map<string, FSWatcher>();

  constructor(private cfg: Config) {}

  onToast?: (text: string, kind: 'info' | 'ok' | 'err') => void;

  private toast(text: string, kind: 'info' | 'ok' | 'err' = 'info') {
    this.onToast?.(text, kind);
  }

  shutdown() {
    for (const [id, controller] of this.aborts) {
      store.addReviewActivity(id, 'colinear quit — review stopped');
      controller.abort();
    }
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }

  /**
   * Mirror the doc as it's written. The agent rewrites the file mid-session
   * and you may edit it in another window; without this it only refreshes
   * when a turn ends, so a review appears all at once or not at all.
   */
  private watchDoc(id: string, worktree: string) {
    this.watchers.get(id)?.close();
    try {
      let timer: NodeJS.Timeout | undefined;
      // watch the directory: the file doesn't exist until the agent writes it
      const watcher = watch(worktree, (_event, filename) => {
        if (filename !== REVIEW_FILE) return;
        clearTimeout(timer);
        timer = setTimeout(() => this.absorbDoc(id), 300); // editors write in bursts
        timer.unref();
      });
      watcher.unref();
      this.watchers.set(id, watcher);
    } catch (err) {
      log(`review ${id}: cannot watch ${worktree}: ${String(err).slice(0, 80)}`);
    }
  }

  /** Abort so an interactive session can take the transcript over. */
  /**
   * Demo mode has no repo to check out and no PR to post to. Refuse rather
   * than half-succeed: a demo that quietly calls `gh api` against a made-up
   * PR is a demo that can surprise someone.
   */
  private refuseInDemo(id: string, what: string): boolean {
    if (!isDemo(this.cfg)) return false;
    store.addReviewActivity(id, `demo mode: ${what} does nothing here`);
    this.toast?.(`demo mode — ${what} is not wired to anything`, 'info');
    return true;
  }

  suspend(id: string): boolean {
    const controller = this.aborts.get(id);
    if (!controller) return false;
    controller.abort();
    store.addReviewActivity(id, 'suspended — attaching an interactive session');
    return true;
  }

  cancel(id: string): boolean {
    const controller = this.aborts.get(id);
    if (!controller) return false;
    controller.abort();
    store.addReviewActivity(id, 'cancelled by user');
    return true;
  }

  /**
   * What this review's sessions run on: the model picked for it with `c`, else
   * the config's `review` model. Every session in the conversation — the
   * rounds, chat, re-anchoring, explain — asks here, so a review moved to
   * another model stays on it.
   */
  private session(review: Review) {
    return {
      backend: runtimeFor(this.cfg, 'review', review.model).backend,
      ...modelsFor(this.cfg, 'review', review.model),
    };
  }

  /**
   * Can this review's conversation be resumed on `backend`? A session belongs
   * to the runtime that wrote it, and picking a model on another runtime moves
   * the review there. Rows from before runtimes were recorded ran on the
   * config's review runtime.
   */
  private resumable(review: Review, backend: { name: string }): boolean {
    if (!review.sessionId) return false;
    const ran =
      review.spend?.filter((s) => s.kind === 'review').at(-1)?.runtime ?? runtimeFor(this.cfg, 'review').backend.name;
    return ran === backend.name;
  }

  /**
   * Pre-review: check out the PR and have an agent read the diff. `opts` is
   * the `c` popup: a model and instructions for this review, kept on it so a
   * plain `r` afterwards runs the same way. An empty value clears it.
   */
  async start(id: string, opts?: { model?: string; instructions?: string }, round?: ReviewRound) {
    if (this.refuseInDemo(id, 'starting a pre-review')) return;
    if (opts && store.getReview(id) && !this.aborts.has(id)) {
      store.updateReview(id, {
        model: opts.model?.trim() || undefined,
        instructions: opts.instructions?.trim() || undefined,
      });
    }
    const review = store.getReview(id);
    if (!review || this.aborts.has(id)) return;
    if (!review.repo) {
      store.updateReview(id, { status: 'error', error: notConfigured(review.repository) });
      this.toast(
        `no local clone matches ${review.repository} — r clones it and adds it to your repos`,
        'err',
      );
      return;
    }

    // A review that has already been sent starts a SECOND ROUND rather than a
    // clean slate: the author has your comments, and re-raising what they
    // already fixed or argued about is worse than saying nothing. The existing
    // document is the baseline to revise, so it is deliberately not cleared.
    // (a bare verdict is recorded as posted too, but has no document to revise)
    const roundTwo = Boolean(review.posted && (review.doc || review.summary));
    const controller = new AbortController();
    this.aborts.set(id, controller);
    store.updateReview(id, {
      status: 'reviewing',
      startedAt: Date.now(),
      endedAt: undefined,
      error: undefined,
      ...(roundTwo ? {} : { summary: undefined, findings: undefined, tiers: undefined }),
    });

    try {
      store.addReviewActivity(id, `reading ${review.repository}#${review.number}`);
      const details = await fetchPrDetails(review);
      store.updateReview(id, aboutPr(details));

      const worktree = await this.checkout(review, id, details.headRefName, details.baseRefName);
      store.updateReview(id, { worktree });
      this.watchDoc(id, worktree);
      store.addReviewActivity(id, `reading the diff (${details.changedFiles} files, +${details.additions}/-${details.deletions})`);

      await this.excludeReviewFile(worktree);
      const { backend, ...models } = this.session(review);
      // round two resumes the conversation that wrote the document: it knows
      // what it said and why, which is the whole point of not starting over.
      // A model on another runtime can't resume it, so it starts fresh and
      // reads the document instead
      const resume = roundTwo && this.resumable(review, backend) ? review.sessionId : undefined;
      if (review.model || review.instructions) {
        store.addReviewActivity(
          id,
          [review.model ? `on ${review.model}` : '', review.instructions ? 'with your instructions' : '']
            .filter(Boolean)
            .join(', ') + (roundTwo && !resume ? ' — a fresh session, reading the posted review' : ''),
        );
      }
      const result = await backend.runSession({
        permissions: { mode: this.cfg.agentPermissionMode, deny: this.cfg.denyTools },
        agent: {
          kind: 'review',
          label: `${review.repository}#${review.number}`,
          origin: roundTwo ? 'you asked for another round' : 'you pressed r',
        },
        prompt: roundTwo
          ? rereviewPrompt(this.cfg, review, details, await this.roundTwoContext(review), !resume) + roundSuffix(round)
          : reviewPrompt(this.cfg, review, details) + othersSuffix(await this.refreshOthers(id)) + roundSuffix(round),
        cwd: worktree,
        resume,
        ...models,
        abortController: controller,
        callbacks: this.callbacks(id),
      });

      if (controller.signal.aborted) {
        store.updateReview(id, { status: 'pending', endedAt: Date.now() });
        return;
      }
      if (result.isError) {
        store.updateReview(id, {
          status: 'error',
          error: result.errors.join('; ').slice(0, 300) || 'review session failed',
          endedAt: Date.now(),
        });
        return;
      }

      if (result.spend) store.addReviewSpend(id, result.spend);
      store.updateReview(id, { status: 'ready', endedAt: Date.now() });
      if (!this.absorbDoc(id)) {
        // no doc written: keep the reply rather than losing the work
        store.updateReview(id, { doc: result.text, summary: result.text.slice(0, 2000), findings: [] });
      }
      const count = store.getReview(id)?.findings?.length ?? 0;
      if (roundTwo) {
        store.addReviewActivity(id, `round two ready: ${count} finding${count === 1 ? '' : 's'} now stand`);
        notify(this.cfg, `${review.repository}#${review.number}`, `re-review ready (${count})`, review.url);
      } else if (count === 0) {
        // a written review with no findings is almost always a parse failure,
        // and quietly saying "0" is how one got posted as an empty review
        store.addReviewActivity(id, '⚠ no findings parsed from the review document — check its ```findings fence');
        this.toast(`${review.repository}#${review.number}: review ready but no findings parsed`, 'err');
        notify(this.cfg, `${review.repository}#${review.number}`, `pre-review ready (${count})`, review.url);
      } else {
        store.addReviewActivity(id, `pre-review ready: ${count} finding${count === 1 ? '' : 's'}`);
        notify(this.cfg, `${review.repository}#${review.number}`, `pre-review ready (${count})`, review.url);
      }
    } catch (err) {
      store.updateReview(id, { status: 'error', error: String(err).slice(0, 300), endedAt: Date.now() });
      log(`review ${id} failed: ${err}`);
    } finally {
      this.aborts.delete(id);
    }
  }

  /**
   * Post the review to GitHub. Deterministic: the findings are already
   * structured, so this is a `gh api` call, not a session — it can't cost
   * tokens, can't drift from the document, and can't claim a success it
   * didn't have.
   */
  async post(id: string, event: ReviewEvent = 'COMMENT', opts: { force?: boolean } = {}): Promise<SendOutcome | void> {
    if (this.refuseInDemo(id, 'posting')) return;
    const review = store.getReview(id);
    if (!review) return;
    if (!review.doc && !review.summary) {
      this.toast('nothing to post yet — press r to run a pre-review', 'err');
      return;
    }
    // `info` findings annotate the code for the reader and are deliberately
    // never sent: they would read as review comments to the author, which is
    // the one thing they are not
    const postable = (review.findings ?? []).filter((f) => f.severity !== 'info');
    const anchored = postable.filter((f) => f.line && f.file);
    const loose = postable.filter((f) => !f.line || !f.file);
    // zero findings means the fence failed to parse (or was never written):
    // what would go up is the summary — a description of the PR, not feedback.
    // That exact thing has been posted to a real PR; never again.
    if (!postable.length && event !== 'APPROVE') {
      // refuse WITHOUT touching the status. Setting it to 'ready' here demoted
      // an already-posted review out of the reconcile's protected set, and the
      // next poll staled it — the refusal itself made the review disappear.
      store.updateReview(id, { error: 'no findings parsed — nothing to post' });
      store.addReviewActivity(id, 'post refused: no findings parsed from the review document');
      this.toast(`${review.repository}#${review.number}: post refused — no findings parsed (enter to inspect, e to edit)`, 'err');
      return;
    }
    const body = reviewBody(review, loose, event);
    const signing = { signoff: this.cfg.prSignoff, scope: this.cfg.prSignoffScope, bodyByAgent: bodyByAgent(review, loose) };
    const sha = review.reviewedSha ?? review.headSha;
    const digest = reviewDigest(event, body, anchored, signing);
    if (!opts.force) {
      const already = await this.alreadySent(id, event, sha, digest, anchored.length);
      if (already) return already;
    }

    store.updateReview(id, { status: 'posting', error: undefined });
    try {
      const cleared = await deletePendingReviews(review);
      if (cleared) store.addReviewActivity(id, `cleared ${cleared} leftover pending review(s)`);

      let posted;
      try {
        posted = await submitReview(review, event, body, anchored, signing);
      } catch (err) {
        // Anchors that no longer match the diff are a fixable review, not a
        // failed post. This used to fall back to putting every finding in the
        // body, which posted a shape nobody chose — and, once, annotations
        // that are never meant to leave colinear. Nothing goes up; the agent
        // that wrote the anchors is asked to correct them.
        if (staleAnchors(err)) {
          log(`review ${id}: anchors rejected (${String(err).slice(0, 200)})`);
          await deletePendingReviews(review).catch(() => 0);
          await this.reanchor(id, err);
          return;
        }
        throw err;
      }

      store.updateReview(id, {
        status: event === 'APPROVE' ? 'approved' : event === 'REQUEST_CHANGES' ? 'changes_requested' : 'commented',
        // the commit the author is now holding feedback on: round two diffs
        // from here, not from wherever the branch has drifted to
        posted: { at: Date.now(), event, url: posted.url, comments: anchored.length, sha, digest },
        error: undefined,
      });
      store.addReviewActivity(id, `posted ${event.toLowerCase()} review: ${posted.url}`);
      this.toast(`posted to ${review.repository}#${review.number}`, 'ok');
      return { sent: true, url: posted.url };
    } catch (err) {
      const message = String(err).slice(0, 300);
      store.updateReview(id, { status: 'ready', error: `post failed: ${message}` });
      store.addReviewActivity(id, `post failed: ${message}`);
      this.toast(`post failed for ${review.repository}#${review.number} — p retries`, 'err');
    }
  }

  /**
   * Has this exact review already gone up at this head? Then sending it again
   * is a no-op — a second approval, or the same comments twice, is noise on
   * the author's PR. Asked of colinear's own record first (same event, same
   * commit, same hashed payload), then of GitHub (your review of the same
   * kind at that commit), so a review sent from github.com or another machine
   * counts too, and is recorded here once found. A review edited since it went
   * up is not the same review: it skips GitHub's answer and sends. `force`
   * (the menu's "again", or the agent's `force`) never asks.
   */
  private async alreadySent(
    id: string,
    event: ReviewEvent,
    sha: string | undefined,
    digest: string,
    comments: number,
  ): Promise<SendOutcome | undefined> {
    const review = store.getReview(id);
    if (!review || !sha) return undefined;
    const label = `${review.repository}#${review.number}`;
    const what = event === 'APPROVE' ? 'approval' : event === 'REQUEST_CHANGES' ? 'request for changes' : 'review';
    const say = (url: string) => {
      store.updateReview(id, { error: undefined });
      store.addReviewActivity(id, `not sent: this ${what} is already on GitHub at ${sha.slice(0, 7)} — ${url}`);
      this.toast(`${label}: this ${what} was already sent at this head — nothing sent (press again to resend)`, 'info');
      return { sent: false, url };
    };
    const mine = review.posted;
    if (mine && mine.sha === sha && mine.event === event) {
      if (!mine.digest || mine.digest === digest) return say(mine.url);
      return undefined; // edited since it went up: a new review
    }
    let url: string | undefined;
    try {
      url = await sentReview(review, event, sha);
    } catch (err) {
      // can't tell: sending is what was asked, and it fails loudly on its own
      log(`review ${id}: could not read the PR's reviews (${String(err).slice(0, 200)})`);
      return undefined;
    }
    if (!url) return undefined;
    store.updateReview(id, {
      status: event === 'APPROVE' ? 'approved' : event === 'REQUEST_CHANGES' ? 'changes_requested' : 'commented',
      posted: { at: Date.now(), event, url, comments, sha, digest },
    });
    return say(url);
  }

  /**
   * The anchors have gone stale: hand the review back to the agent that wrote
   * them, rather than posting something nobody chose.
   *
   * The checkout is refreshed first. Re-anchoring against the diff the agent
   * remembers would reproduce the same rejection, and the branch having moved
   * is the usual reason the anchors stopped matching in the first place.
   *
   * Nothing reaches GitHub on this path — not the review, not a comment. The
   * operator posts again once the document is fixed.
   */
  private async reanchor(id: string, err: unknown) {
    const review = store.getReview(id);
    if (!review) return;
    const detail = String((err as { stderr?: string })?.stderr ?? err)
      .replace(/\s+/g, ' ')
      .slice(0, 200);
    store.addReviewActivity(id, `post refused: anchors no longer match the diff (${detail})`);

    const anchored = (review.findings ?? []).filter((f) => f.severity !== 'info' && f.file && f.line);
    const note = (text: string) =>
      store.updateReview(id, {
        chat: [...(store.getReview(id)?.chat ?? []), { role: 'note' as const, text, at: Date.now() }],
      });

    if (!review.sessionId || !review.worktree || this.aborts.has(id)) {
      // no session to ask, or it is already busy — say what is wrong and stop
      store.updateReview(id, {
        status: 'ready',
        error: 'anchors no longer match the diff — re-anchor the findings and post again',
      });
      note('GitHub refused the inline comments: their lines are not in the diff any more. Fix the anchors and post again.');
      this.toast(`${review.repository}#${review.number}: anchors are stale — nothing was posted`, 'err');
      return;
    }

    store.updateReview(id, {
      status: 'ready',
      error: 'anchors no longer match the diff — asking the agent to re-anchor',
      chatting: true,
    });
    note(
      `GitHub refused the inline comments — ${anchored.length} anchored finding(s) name lines that are ` +
        'not in the diff any more. Nothing was posted. Asking you to re-anchor them.',
    );
    this.toast(`${review.repository}#${review.number}: anchors are stale — the agent is fixing them`, 'info');

    const controller = new AbortController();
    this.aborts.set(id, controller);
    try {
      // fetch and reset to the PR's current head, and record the sha the
      // corrected document will describe
      const worktree = await this.checkout(review, id, review.headRefName, review.baseRefName).catch(() => review.worktree!);
      const since = review.reviewedSha;
      const moved = since
        ? (await exec('git', ['-C', worktree, 'log', '--oneline', `${since}..HEAD`], { maxBuffer: 4 * 1024 * 1024 }).catch(
            () => ({ stdout: '' }),
          )).stdout.trim()
        : '';
      const { backend, ...models } = this.session(review);
      const result = await backend.runSession({
        permissions: { mode: this.cfg.agentPermissionMode, deny: this.cfg.denyTools },
        agent: { kind: 'review', label: `${review.repository}#${review.number}`, origin: 're-anchoring a rejected review' },
        prompt: reanchorPrompt(review, anchored, moved, detail),
        cwd: worktree,
        resume: this.resumable(review, backend) ? review.sessionId : undefined,
        ...models,
        abortController: controller,
        callbacks: this.callbacks(id),
      });
      const reply = result.isError
        ? `(the session failed: ${result.errors.join('; ').slice(0, 200)})`
        : result.text.trim() || '(no reply)';
      const current = store.getReview(id);
      store.updateReview(id, {
        chat: [...(current?.chat ?? []), { role: 'agent', text: reply, at: Date.now() }],
      });
      if (result.spend) store.addReviewSpend(id, result.spend);
      this.absorbDoc(id);
      store.updateReview(id, { error: 'anchors were re-checked — read them, then p posts again' });
      this.toast(`${review.repository}#${review.number}: anchors re-checked — p posts again`, 'ok');
    } finally {
      this.aborts.delete(id);
      store.updateReview(id, { chatting: false });
    }
  }

  /**
   * Talk to the agent that did the review. Resuming its session id means the
   * whole PR is still in its context, so a turn is mostly cache reads.
   */
  async chat(id: string, text: string) {
    if (this.refuseInDemo(id, 'the review chat')) return;
    const review = store.getReview(id);
    if (!review) return;
    // whatever happens next, what the operator typed goes in the transcript —
    // silently dropping it is how a message looks like it vanished
    const withTurn = (turns: ChatTurn[]) => [...(review.chat ?? []), ...turns];
    const now = Date.now();
    const typed: ChatTurn = { role: 'operator', text, at: now };

    if (!review.sessionId || !review.worktree) {
      store.updateReview(id, {
        chat: withTurn([typed, { role: 'note', text: 'No review session yet — press r to run a pre-review, then ask again.', at: now }]),
      });
      return;
    }
    if (this.aborts.has(id)) {
      store.updateReview(id, {
        chat: withTurn([typed, { role: 'note', text: 'The agent is still working on the previous turn — this one was not sent.', at: now }]),
      });
      return;
    }
    const { backend, ...models } = this.session(review);
    if (!this.resumable(review, backend)) {
      // the model picked for it lives on another runtime, which can't open
      // this conversation; the next round starts one there
      store.updateReview(id, {
        chat: withTurn([
          typed,
          { role: 'note', text: `This conversation is on another runtime than ${review.model}. Press r to run a round there, then ask again.`, at: now },
        ]),
      });
      return;
    }
    store.updateReview(id, { chat: withTurn([typed]), chatting: true });

    const controller = new AbortController();
    this.aborts.set(id, controller);
    try {
      const result = await backend.runSession({
        permissions: { mode: this.cfg.agentPermissionMode, deny: this.cfg.denyTools },
        agent: { kind: 'review', label: `${review.repository}#${review.number}`, origin: 'you asked it something' },
        prompt: chatPrompt(text, review),
        cwd: review.worktree,
        resume: review.sessionId,
        ...models,
        abortController: controller,
        callbacks: this.callbacks(id),
      });
      const reply = result.isError
        ? `(the session failed: ${result.errors.join('; ').slice(0, 200)})`
        : result.text.trim() || '(no reply)';
      const current = store.getReview(id);
      store.updateReview(id, {
        chat: [...(current?.chat ?? []), { role: 'agent', text: reply, at: Date.now() }],
      });
      if (result.spend) store.addReviewSpend(id, result.spend);
      // the turn may have rewritten the doc; findings ride along inside it
      this.absorbDoc(id);
    } finally {
      this.aborts.delete(id);
      store.updateReview(id, { chatting: false });
    }
  }

  /** Approve / request changes — the same deterministic post, with an event. */
  async verdict(id: string, verdict: 'approve' | 'request-changes', opts: { force?: boolean } = {}): Promise<SendOutcome | void> {
    if (this.refuseInDemo(id, 'approve / request changes')) return;
    const review = store.getReview(id);
    if (!review) return;
    const event: ReviewEvent = verdict === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES';
    // GitHub refuses a verdict on your own pull request. Saying so here beats
    // a 422 from the far side, and points at the half that does work: the
    // comments post fine, which is the point of reading your own PR this way.
    const login = await viewerLogin().catch(() => undefined);
    if (login && review.author === login) {
      const what = verdict === 'approve' ? 'approve' : 'request changes on';
      store.updateReview(id, { error: `GitHub will not let you ${what} your own PR — p posts the comments` });
      this.toast(`${review.repository}#${review.number} is yours — GitHub refuses that; p posts the comments`, 'err');
      return;
    }
    // with a review written, the verdict carries it; without one it's a bare
    // approval, which GitHub still wants a body for on request-changes
    if (review.doc || review.summary) return this.post(id, event, opts);
    const body = review.note?.trim() || (event === 'APPROVE' ? '' : 'Requesting changes.');
    // a bare verdict is yours alone: no review was written to attribute
    const signing = { signoff: this.cfg.prSignoff, scope: this.cfg.prSignoffScope, bodyByAgent: false };
    const sha = review.headSha;
    const digest = reviewDigest(event, body, [], signing);
    if (!opts.force) {
      const already = await this.alreadySent(id, event, sha, digest, 0);
      if (already) return already;
    }
    try {
      const posted = await submitReview(review, event, body, [], signing);
      store.updateReview(id, {
        status: verdict === 'approve' ? 'approved' : 'changes_requested',
        posted: { at: Date.now(), event, url: posted.url, comments: 0, sha, digest },
        error: undefined,
      });
      store.addReviewActivity(id, verdict === 'approve' ? 'approved' : 'requested changes');
      this.toast(`${verdict === 'approve' ? 'approved' : 'requested changes on'} ${review.repository}#${review.number}`, 'ok');
      return { sent: true, url: posted.url };
    } catch (err) {
      const message = String(err).slice(0, 200);
      store.updateReview(id, { error: message });
      this.toast(`gh review failed: ${message}`, 'err');
    }
  }

  /**
   * Drop the worktrees of reviews that are done with: the PR was merged,
   * closed, or taken by someone else. A posted review keeps its worktree —
   * the author may push again and you'd re-review the same PR — so only
   * `stale` releases it. Review checkouts are pure scratch and they are not
   * small (a materialize one is ~36G).
   */
  async cleanupStale() {
    for (const review of store.listReviews()) {
      if (review.status !== 'stale' || !review.worktree) continue;
      await this.removeWorktree(review.id);
    }
  }

  /** Remove a review's worktree and the branch we made for it. */
  async removeWorktree(id: string) {
    const review = store.getReview(id);
    if (!review?.worktree || !review.repo) return;
    this.watchers.get(id)?.close();
    this.watchers.delete(id);
    const { path } = review.repo;
    const worktree = review.worktree;
    try {
      if (existsSync(worktree)) {
        await exec('git', ['-C', path, 'worktree', 'remove', '--force', worktree]);
      }
      await exec('git', ['-C', path, 'worktree', 'prune']).catch(() => {});
      await exec('git', ['-C', path, 'branch', '-D', `review/${review.number}`]).catch(() => {});
      store.updateReview(id, { worktree: undefined });
      store.addReviewActivity(id, 'review worktree removed');
      log(`review ${id}: removed worktree ${worktree}`);
    } catch (err) {
      log(`review ${id}: could not remove ${worktree}: ${String(err).slice(0, 200)}`);
    }
  }

  /** After a restart, pick the watches back up for reviews already checked out. */
  resumeWatching() {
    for (const review of store.listReviews()) {
      if (review.worktree && existsSync(review.worktree)) this.watchDoc(review.id, review.worktree);
    }
  }

  /** Re-read the doc after the operator edited it in $EDITOR. */
  reloadDoc(id: string) {
    // also (re)establish the watch: this is the other way a review learns it
    // has a worktree, and an unwatched doc silently stops being live
    const worktree = store.getReview(id)?.worktree;
    if (worktree && existsSync(worktree)) this.watchDoc(id, worktree);
    if (this.absorbDoc(id)) store.addReviewActivity(id, 'review doc reloaded from disk');
  }

  /** Pull the doc off disk into the store, where the UI mirrors it. */
  private absorbDoc(id: string): boolean {
    const review = store.getReview(id);
    if (!review?.worktree) return false;
    const path = join(review.worktree, REVIEW_FILE);
    if (!existsSync(path)) return false;
    const doc = readFileSync(path, 'utf8').slice(0, DOC_LIMIT);
    const { summary, findings, tiers } = parseDoc(doc);
    store.updateReview(id, { doc, summary, findings, tiers });
    return true;
  }

  /** Keep the review doc out of the PR's own git status. */
  private async excludeReviewFile(worktree: string) {
    try {
      const { stdout } = await exec('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir']);
      const excludePath = join(stdout.trim(), 'info', 'exclude');
      mkdirSync(dirname(excludePath), { recursive: true });
      const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
      if (!existing.includes(REVIEW_FILE)) appendFileSync(excludePath, `${REVIEW_FILE}\n`);
    } catch {
      // non-fatal; the prompt also tells the agent never to commit it
    }
  }

  private callbacks(id: string): SessionCallbacks {
    return {
      onActivity: (line) => store.addReviewActivity(id, line),
      onSessionId: (sessionId) => store.updateReview(id, { sessionId }),
      onUsage: (u) => {
        const review = store.getReview(id);
        if (!review) return;
        store.updateReview(id, {
          tokens: {
            input: review.tokens.input + u.input,
            output: review.tokens.output + u.output,
            cacheRead: review.tokens.cacheRead + u.cacheRead,
            cacheWrite: review.tokens.cacheWrite + u.cacheWrite,
          },
        });
      },
      onQuestion: (question) => {
        const review = store.getReview(id);
        if (!review) return;
        notify(this.cfg, `${review.repository}#${review.number}`, `needs input: ${questionSummary(question).slice(0, 80)}`, review.url);
        const asked: ChatTurn = {
          role: 'agent',
          text: question.questions
            .map((q) =>
              q.options.length
                ? `${q.text}\n${q.options.map((o, i) => `  ${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n')}`
                : q.text,
            )
            .join('\n\n'),
          at: Date.now(),
        };
        store.updateReview(id, {
          chat: [...(review.chat ?? []), asked],
          question: {
            ...question,
            answer: (answers: string[]) => {
              const current = store.getReview(id);
              store.updateReview(id, {
                question: undefined,
                chat: [...(current?.chat ?? []), { role: 'operator', text: answers.join(' · '), at: Date.now() }],
              });
              store.addReviewActivity(id, `↩ answered: ${answers.join(' · ').slice(0, 80)}`);
              question.answer(answers);
            },
          },
        });
      },
    };
  }

  /** A worktree on the PR's head branch, reused across re-reviews. */
  private async checkout(review: Review, id: string, head: string, base: string): Promise<string> {
    const repo = review.repo!;
    const worktree = join(repo.worktreeRoot, `review-${review.number}`);
    const remote = await this.remoteFor(repo.path, review.repository);

    // The head branch of a fork's PR does not exist on the base repository, so
    // fetching `<remote>/<branch>` fails and takes the whole review with it —
    // and no amount of adding the contributor's remote helps, because the
    // branch is then under *their* name, not the one the PR reports. GitHub
    // publishes every PR's head on the BASE repo as refs/pull/<n>/head, fork
    // or not, so that is what colinear fetches: one ref, one code path, no
    // remotes to keep in step with whoever opened the PR.
    const prRef = `refs/remotes/${remote}/pr/${review.number}`;
    store.addReviewActivity(id, `fetching pull/${review.number}/head from ${remote}…`);
    const viaPullRef = await exec('git', [
      '-C', repo.path,
      'fetch', remote,
      `+refs/pull/${review.number}/head:${prRef}`,
    ]).then(
      () => true,
      () => false,
    );

    let source = prRef;
    if (!viaPullRef) {
      // not GitHub, or the ref is not published: fall back to the branch name,
      // which is right for a same-repo PR and the best available guess otherwise
      store.addReviewActivity(id, `pull/${review.number}/head unavailable — trying the branch ${head}`);
      await exec('git', ['-C', repo.path, 'fetch', remote, `${head}:refs/remotes/${remote}/${head}`]).catch(
        () => exec('git', ['-C', repo.path, 'fetch', remote]).catch(() => {}),
      );
      source = `${remote}/${head}`;
    }
    // the base is needed too: it is what the diff is taken against
    await exec('git', ['-C', repo.path, 'fetch', remote, base]).catch(() => {});

    if (existsSync(worktree)) {
      store.addReviewActivity(id, `reusing worktree ${worktree}`);
      const cleared = clearBrokenSubmodules(worktree);
      for (const path of cleared) {
        store.addReviewActivity(id, `cleared a half-initialised submodule at ${path}`);
      }
      // --force because a review checkout is scratch: it tracks the pull
      // request and holds nothing of the operator's. Without it, a run that
      // died partway through updating the tree leaves modifications that
      // refuse every later checkout, and the review is wedged for good.
      await exec('git', [...NO_SUBMODULES, '-C', worktree, 'checkout', '--force', '-B', `review/${review.number}`, source]);
      await this.recordSha(id, worktree);
      return worktree;
    }
    store.addReviewActivity(id, `creating worktree ${worktree}…`);
    mkdirSync(repo.worktreeRoot, { recursive: true });
    await exec('git', [
      ...NO_SUBMODULES,
      '-C', repo.path,
      'worktree', 'add',
      '-B', `review/${review.number}`,
      worktree,
      source,
    ]);
    await this.recordSha(id, worktree);
    return worktree;
  }

  /**
   * What a second round needs beyond the checkout: what changed since the
   * author got your comments, and how they answered. Both are read
   * deterministically — an agent told to "check the thread" can report having
   * read replies it never fetched.
   */
  /**
   * Read what others have said on the PR and keep it on the review: the
   * annotated diff draws it beside the code, and a review about to start is
   * told it. Kept as it was when GitHub cannot be read, rather than emptied.
   */
  async refreshOthers(id: string): Promise<OtherComment[] | undefined> {
    const review = store.getReview(id);
    if (!review || isDemo(this.cfg)) return review?.others;
    const viewer = await viewerLogin().catch(() => undefined);
    const others = await fetchOthers(review, viewer).catch(() => undefined);
    if (others) store.updateReview(id, { others: others.length ? others : undefined });
    return others ?? review.others;
  }

  private async roundTwoContext(review: Review): Promise<{ delta: string; thread: string }> {
    const since = review.posted?.sha ?? review.reviewedSha;
    let delta = '';
    if (since && review.worktree) {
      const { stdout } = await exec('git', ['-C', review.worktree, 'log', '--oneline', `${since}..HEAD`], {
        maxBuffer: 4 * 1024 * 1024,
      }).catch(() => ({ stdout: '' }));
      delta = stdout.trim();
    }
    const viewer = await viewerLogin().catch(() => undefined);
    const thread = formatThread(await fetchReviewThread(review, viewer));
    return { delta, thread };
  }

  /** What HEAD the document about to be written describes — a later round's anchor. */
  private async recordSha(id: string, worktree: string) {
    const { stdout } = await exec('git', ['-C', worktree, 'rev-parse', 'HEAD']).catch(() => ({ stdout: '' }));
    const sha = stdout.trim();
    if (sha) store.updateReview(id, { reviewedSha: sha });
  }

  /** The remote whose URL matches the PR's repo (forks push elsewhere). */
  /**
   * The PR's diff, for the annotated view. Read on demand rather than mirrored:
   * it is large, it changes with every push, and it belongs to the worktree
   * rather than the record.
   *
   * `expand` widens files — a changed one to the whole file, one the PR does
   * not touch opened as context (see codesearch.ts).
   */
  /** checkouts being cut for reading, so two asks for one PR share the work */
  private preparing = new Map<string, Promise<void>>();

  /**
   * A checkout of the PR's head to read, with no agent: what opening a PR's
   * diff needs before anyone has pre-reviewed it — `enter` in :pulls, or on a
   * request nobody has run `r r` on. It used to come only from a review
   * session, so the diff of an unreviewed PR was empty.
   */
  prepare(id: string): Promise<void> {
    const running = this.preparing.get(id);
    if (running) return running;
    const job = (async () => {
      const review = store.getReview(id);
      if (!review?.repo || (review.worktree && existsSync(review.worktree))) return;
      store.addReviewActivity(id, `checking out ${review.repository}#${review.number} to read — no agent runs`);
      const details = await fetchPrDetails(review);
      store.updateReview(id, aboutPr(details));
      const worktree = await this.checkout(review, id, details.headRefName, details.baseRefName);
      store.updateReview(id, { worktree });
    })()
      .catch((err: unknown) => {
        store.addReviewActivity(id, `could not check it out: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
      })
      .finally(() => this.preparing.delete(id));
    this.preparing.set(id, job);
    return job;
  }

  async diff(id: string, expand: string[] = [], against: DiffAgainst = 'base'): Promise<string> {
    // nothing checked out yet: cut it now, rather than answer with an empty diff
    const asked = store.getReview(id);
    if (asked && !isDemo(this.cfg) && (!asked.worktree || !existsSync(asked.worktree))) await this.prepare(id);
    const review = store.getReview(id);
    // opening the diff is when others' comments are read: refreshed alongside, never waited on
    if (review && against === 'base') void this.refreshOthers(id);
    // demo mode has no repository to read a diff out of, and an empty one
    // leaves the annotated view loading for ever
    if (isDemo(this.cfg)) return demoDiff();
    if (!review?.worktree) return '';
    const remote = review.repo ? await this.remoteFor(review.repo.path, review.repository) : 'origin';
    // three dots: what this branch added since it left the base, which is the
    // diff GitHub shows and the one the review is about. The base ref may not
    // be fetched (an old worktree, a renamed default); the merge base with
    // HEAD's own history is the next best anchor
    // `since`: only what the author pushed after the review you posted — the
    // round-two question, "what did they do about it?". Two dots: the commits
    // themselves, not a merge base, since the old head is an ancestor
    const since = against === 'since' ? review.posted?.sha : undefined;
    const { text, range } = await diffOver(
      review.worktree,
      since ? [`${since}..HEAD`] : [`${remote}/${review.baseRefName}...HEAD`, 'HEAD~1...HEAD'],
    );
    const stdout = await expandDiff(review.worktree, text, range, expand);
    return stdout.length > DIFF_LIMIT ? `${stdout.slice(0, DIFF_LIMIT)}\n\n[diff truncated at ${DIFF_LIMIT} bytes]` : stdout;
  }

  /**
   * Edit — or add, or drop — the comment anchored at a line, by rewriting the
   * document's fence. The operator's words land in the same artifact the agent
   * writes, so a later chat turn sees them and `p` posts them.
   */
  editFinding(
    id: string,
    at: { file: string; line: number; startLine?: number },
    comment: string,
    severity?: Severity,
    by?: 'you' | 'agent',
    nth?: number,
  ): void {
    const review = store.getReview(id);
    if (!review?.worktree) return this.toast('no worktree for this review yet', 'err');
    const path = join(review.worktree, REVIEW_FILE);
    if (!existsSync(path)) return this.toast('no review document yet — press r first', 'err');
    const before = readFileSync(path, 'utf8');
    const after = upsertFinding(before, at, comment, severity, by, nth);
    if (after === before) return;
    writeFileSync(path, after);
    // the watcher would catch this too; absorbing directly means the card is
    // right by the time the keystroke returns
    this.absorbDoc(id);
    store.addReviewActivity(id, comment.trim() ? `you edited the comment on ${at.file}:${at.line}` : `you removed the comment on ${at.file}:${at.line}`);
  }

  /**
   * Ask what a range of lines does, on a PR you are reviewing. The answer
   * lands as an `info` finding in the same document — annotating the code for
   * you, never posted to the author.
   */
  async explainLines(
    id: string,
    at: { file: string; startLine: number; endLine: number },
    opts: AskOptions = {},
  ): Promise<void> {
    const review = store.getReview(id);
    if (!review?.worktree) return this.toast('no worktree for this review yet', 'err');
    if (this.refuseInDemo(id, 'explaining code')) return;
    const where = at.startLine === at.endLine ? `line ${at.endLine}` : `lines ${at.startLine}\u2013${at.endLine}`;
    store.addReviewActivity(id, askedLine(at.file, where, opts));
    try {
      // a model named for this one ask outranks the review's own
      const { backend, ...models } = this.session(opts.model ? { ...review, model: opts.model } : review);
      const explained = await backend.runSession({
        permissions: { mode: this.cfg.agentPermissionMode, deny: this.cfg.denyTools },
        agent: {
          kind: 'review',
          label: `${review.repository}#${review.number}`,
          origin: `you asked about ${at.file}:${at.endLine}`,
        },
        prompt: explainPrompt(this.cfg, at, where, opts.instructions),
        cwd: review.worktree,
        ...models,
        callbacks: this.callbacks(id),
      });
      if (explained.spend) store.addReviewSpend(id, explained.spend);
    } catch (err) {
      store.addReviewActivity(id, `explain failed: ${String(err).slice(0, 120)}`);
    } finally {
      // the watcher usually catches the write; absorbing here means the margin
      // is right the moment the session ends rather than a beat later
      this.absorbDoc(id);
    }
  }

  private async remoteFor(path: string, repository: string): Promise<string> {
    const { stdout } = await exec('git', ['-C', path, 'remote', '-v']).catch(() => ({ stdout: '' }));
    for (const line of stdout.split('\n')) {
      const [name, url] = line.split(/\s+/);
      if (name && url?.toLowerCase().includes(repository.toLowerCase())) return name;
    }
    return 'origin';
  }
}

/**
 * GitHub refuses an entire review when any one comment names a line it cannot
 * anchor to, and says which field it choked on. That is worth telling apart
 * from every other way a post can fail: it is not a network problem or a
 * permission problem, it is a review whose anchors have gone stale — nearly
 * always because the author pushed after it was written.
 */
/**
 * Never let git recurse into submodules on colinear's behalf.
 *
 * `submodule.recurse = true` is a perfectly reasonable thing to have in your
 * own git config, and it is not ours to change — but it turns every checkout
 * colinear runs into one that also tries to set up submodules, and git's
 * support for that inside a *linked worktree* is incomplete. What it leaves
 * behind is described on clearBrokenSubmodules below.
 *
 * Passed as `-c` rather than written into the repo's config: this is about
 * what colinear's own commands do, not about the operator's repository.
 */
const NO_SUBMODULES = ['-c', 'submodule.recurse=false'];

/**
 * Put half-initialised submodules in a review checkout back to uninitialised.
 *
 * With submodule recursion on, a checkout in a linked worktree writes a `.git`
 * pointer into the submodule directory and a stub gitdir holding nothing but a
 * `config`, then gives up. Every later git command in that worktree — not just
 * checkout, but `status` and `diff` too — then dies with `not a git
 * repository`, and the review can never be refreshed again.
 *
 * Uninitialised is what a fresh worktree has anyway: colinear reads the pull
 * request's own diff and never wants submodule contents. So a pointer whose
 * gitdir is not a repository is removed rather than repaired.
 */
export function clearBrokenSubmodules(worktree: string): string[] {
  const modules = join(worktree, '.gitmodules');
  if (!existsSync(modules)) return [];
  const cleared: string[] = [];
  const text = readFileSync(modules, 'utf8');
  for (const m of text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)) {
    const path = m[1];
    const pointer = join(worktree, path, '.git');
    if (!existsSync(pointer) || statSync(pointer).isDirectory()) continue;
    const target = readFileSync(pointer, 'utf8').replace(/^gitdir:\s*/, '').trim();
    if (!target) continue;
    const gitdir = target.startsWith('/') ? target : join(worktree, path, target);
    // a real submodule checkout has a HEAD; the stub has only a config
    if (existsSync(join(gitdir, 'HEAD'))) continue;
    rmSync(pointer, { force: true });
    rmSync(gitdir, { recursive: true, force: true });
    cleared.push(path);
  }
  return cleared;
}

const STALE_ANCHOR = /must be part of the diff|not part of the diff|pull_request_review_thread\.(line|start_line|path)/i;

export function staleAnchors(err: unknown): boolean {
  const e = err as { stderr?: string; stdout?: string } | undefined;
  return STALE_ANCHOR.test(`${String(err)} ${e?.stderr ?? ''} ${e?.stdout ?? ''}`);
}

/** How a severity reads in the count. */
const SEVERITY_LABEL: Record<Severity, [string, string]> = {
  blocking: ['blocker', 'blockers'],
  consider: ['consideration', 'considerations'],
  nit: ['nit', 'nits'],
  praise: ['praise', 'praise'],
  // never counted: a question is not a verdict on the PR
  comment: ['comment', 'comments'],
  // never reaches a count: an info finding is not posted
  info: ['note', 'notes'],
};

/**
 * Does the posted body carry the agent's words? Its verdict (the lead) and any
 * finding with no line to hang on are what the body quotes; the operator's
 * note and the tally colinear computes are not the agent's. Info never posts.
 */
export function bodyByAgent(review: Review, unanchored: ReviewFinding[]): boolean {
  const postable = (f: ReviewFinding) => f.severity !== 'info';
  const lead = leadFinding((review.findings ?? []).filter(postable));
  return [lead, ...unanchored.filter(postable)].some((f) => f && f.by !== 'you');
}

/** The lead: no file, no line, no severity — the verdict that opens the review. */
export function leadFinding(findings: ReviewFinding[]): ReviewFinding | undefined {
  const first = findings[0];
  return first && !first.file && !first.line && !first.severity ? first : undefined;
}

/**
 * The review body, kept deliberately small. The document is written for the
 * operator — an overview, and where the agent's own judgement is weakest —
 * and none of that belongs on someone else's PR. The body opens with one
 * line, the shape a reviewer types by hand: the lead's verdict with the count
 * of what was raised folded in ("Looks good — 1 nit."). Then whatever
 * couldn't be anchored to a line, then the operator's note. The inline
 * comments are the review.
 *
 * The document's prose never reaches here. It used to, as the fallback when
 * nothing was anchored, and what went up was the "What this changes"
 * paragraph — the pull request described back to the person who wrote it.
 */
export function reviewBody(review: Review, unanchored: ReviewFinding[], event: ReviewEvent): string {
  // Info findings never reach GitHub, so they never reach the body either.
  //
  // Both lists are filtered here rather than at the call sites. The caller's
  // list used to be trusted, and the one path that passed an unfiltered one —
  // the fallback taken when GitHub rejects the inline comments — published
  // three annotations onto a real PR as part of an approval. A guarantee this
  // absolute belongs in the function that renders the body, where no caller
  // can get it wrong.
  const postable = (f: ReviewFinding) => f.severity !== 'info';
  const findings = (review.findings ?? []).filter(postable);
  const unanchoredPostable = unanchored.filter(postable);
  const lead = leadFinding(findings);
  const rest = findings.filter((f) => f !== lead);
  const parts: string[] = [];

  const counts = new Map<Severity, number>();
  for (const f of rest) if (f.severity) counts.set(f.severity, (counts.get(f.severity) ?? 0) + 1);
  const tally = (['blocking', 'consider', 'nit', 'praise'] as Severity[])
    .filter((sev) => counts.get(sev))
    .map((sev) => {
      const n = counts.get(sev)!;
      return `${n} ${SEVERITY_LABEL[sev][n === 1 ? 0 : 1]}`;
    })
    .join(', ');
  // the verdict and the count share one line, so the verdict's own full stop
  // moves to the end of it
  const verdict = lead?.comment.trim().replace(/\.+$/, '') ?? '';
  const opening = [verdict, tally].filter(Boolean).join(' — ');
  if (opening) parts.push(`${opening}.`);

  // a finding with no line to hang on rides in the body as its own paragraph
  for (const f of unanchoredPostable) {
    if (f === lead) continue;
    const where = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\` — ` : '';
    // a comment is unlabelled on GitHub wherever it lands, the body included
    const label = f.severity === 'comment' ? '' : `**${f.severity ?? 'note'}** — `;
    parts.push(`${label}${where}${f.comment.trim()}`);
  }

  if (review.note?.trim()) parts.push(review.note.trim());
  const body = parts.join('\n\n');
  // GitHub rejects a request-changes review with an empty body
  return body || (event === 'REQUEST_CHANGES' ? 'Requesting changes — see comments.' : '');
}

function findingsBlock(review: Review): string {
  return (review.findings ?? [])
    .map((f) => `- [${f.severity}] ${f.file ?? 'general'}${f.line ? `:${f.line}` : ''} — ${f.comment}`)
    .join('\n');
}

/**
 * Round two. The document already exists and the author has already read it,
 * so this revises rather than restarts: the session is resumed, the diff is
 * what landed since they got your comments, and their replies are quoted so
 * a point they answered is engaged with rather than repeated.
 */
export function rereviewPrompt(
  cfg: Config,
  review: Review,
  details: { baseRefName: string; body: string },
  context: { delta: string; thread: string },
  /** a new session rather than the one that wrote the review — a model on another runtime */
  fresh = false,
): string {
  const since = review.posted?.sha ?? review.reviewedSha;
  const opening = fresh
    ? `A review of ${review.repository}#${review.number} was written in an earlier session, and posted to GitHub`
    : `You reviewed ${review.repository}#${review.number} before, and your review was posted to GitHub`;
  return `${fresh ? `You are taking over a review someone else started. Read \`${REVIEW_FILE}\` first: it is that review, and you are revising it as your own.\n\n` : ''}${opening}${
    review.posted ? ` on ${new Date(review.posted.at).toISOString().slice(0, 10)} (${review.posted.event})` : ''
  }. The author has since pushed changes, replied, or both. This is round two: revise your existing review at \`${REVIEW_FILE}\`, do not start it again.

## What changed since they got your comments
${
  since
    ? context.delta
      ? `Commits after ${since.slice(0, 8)}:\n${context.delta}\n\nRead that delta first: \`git diff ${since}...HEAD\`. The full PR is still \`git diff ${details.baseRefName}...HEAD\` if you need the wider context.`
      : `Nothing new has landed since ${since.slice(0, 8)} — if the conversation is the only thing that moved, say so plainly rather than inventing new findings.`
    : `The commit you reviewed wasn't recorded, so compare against the base yourself: \`git diff ${details.baseRefName}...HEAD\`.`
}

## The conversation
${context.thread}

## What to do
Go through your existing findings one at a time and decide, honestly, which of these each one is:

- **fixed** — the new commits address it. Drop it. Do not keep a finding alive to look thorough.
- **answered** — the author explained why it is fine and they are right. Drop it, and say in the prose that you were satisfied.
- **still standing** — not addressed, or the answer doesn't hold. Keep it, and if they pushed back, engage with what they actually said rather than restating the original comment.
- **new** — the new commits introduced something. Add it.

Entries with severity \`comment\` are the operator's own questions and notes, and an entry carrying \`"by": "you"\` is in their words whatever its severity. Keep both exactly — wording and the \`by\` field. Drop one only when the conversation shows it has been answered or fixed.

Then rewrite the document with the same three sections and a closing \`findings\` block, exactly as before — it is fully replaced each round, so it must contain everything you still want posted, not just the changes. The first entry is still the lead: a verdict in a few words, and for a second round it says where things now stand — \`All addressed, looks good.\`, \`One still open.\` — never what the PR does.

Only what is in the findings array reaches GitHub. Keep your chat reply short.${operatorInstructions(review)}${guidanceFor(cfg.guidance, 'review')}`;
}

/**
 * The operator's instructions for this one review, from the `c` popup. They
 * outrank standing guidance — they were written for this PR — so they come
 * first and say so.
 */
function operatorInstructions(review: Review): string {
  const text = review.instructions?.trim();
  return text
    ? `\n\n## Instructions from the operator for this review\nThese were written for this pull request and outrank the standing guidance below.\n\n${text}`
    : '';
}

export function reviewPrompt(cfg: Config, review: Review, details: { baseRefName: string; body: string }): string {
  return `You are reviewing someone else's pull request. Your working directory is a git worktree checked out on the PR's head branch.

## The pull request
${review.repository}#${review.number}: ${review.title}
Author: ${review.author}
URL: ${review.url}
Base branch: ${details.baseRefName}

Description:
${details.body?.trim() || '(none)'}

## What to do
Read the diff (\`git diff ${details.baseRefName}...HEAD\`, \`git log\`), then read enough of the surrounding code to judge the changes in context — a diff alone hides most real problems. Investigate; do not modify the PR's code, and do not post anything to GitHub. Your review goes to the operator first.

Write your review to \`${REVIEW_FILE}\` in the working directory (it is git-excluded; never commit it, and never touch any other file). **The prose in this document is for the operator only and is never posted** — it is how they decide what to send. Only the findings array at the end reaches GitHub, as one inline comment per entry.

It must be **markdown**, with these three sections as \`##\` headings, in this order:

\`\`\`markdown
## What this changes

Prose: what the PR does and how it hangs together, a few sentences. Lead with the outcome.

## What I'd look at yourself

Prose: where your judgement is weakest, or where the cost of being wrong is highest.

## Findings

### path/to/file.rs:42 — one-line summary (severity)

Why it matters, and the comment as you would write it to the author.
\`\`\`

Write prose as prose — paragraphs, not bullet fragments — and use fenced code blocks for any code you quote. Don't wrap lines by hand; the reader reflows them.

End the file with a \`findings\` block: a JSON **array**, one object per finding. This is what actually reaches GitHub — colinear posts each entry as an inline comment on that file and line, so write \`comment\` as the complete review comment you want the author to read, in markdown. The prose above is context for the operator; the array is the review.

**The first entry is the lead**: no \`file\`, no \`line\`, no \`severity\` — the verdict that opens the posted review, in a few words: \`Looks good.\`, \`Solid, but one thing to fix before this merges.\`, \`Not ready.\` It is the one line a human reviewer types at the top of a review, and it says only whether the change is ready. It does not describe the PR — the author wrote it, and their own description read back to them is noise — and it does not say what you checked or how; that belongs to the operator, in the prose above. Don't count or list what you found either: colinear folds the count into your line itself (\`Looks good — 1 nit.\`).

\`\`\`findings
[
  {"comment": "Solid; the precedence rule is the one thing worth a second look."},
  {"file": "src/x.rs", "severity": "info", "comment": "Config merging now applies scoped values over global ones, where global used to win; only config::merge changes behaviour, the rest threads the new scope through."},
  {"file": "src/x.rs", "line": 42, "severity": "blocking", "comment": "Full comment to the author, in markdown.\\n\\nParagraphs are fine."},
  {"file": "src/x.rs", "line": 38, "severity": "info", "comment": "Scoped values win over global ones here; the precedence is set in config::merge and nothing else depends on the order, so this is safe to read on its own."}
]
\`\`\`

**\`info\` findings exist to make a human's review possible.** They are never posted. Their reader is the person who has to decide whether this change is safe, and who has not spent the last twenty minutes in this file the way you have. Write them to close that gap: the context that lets someone judge the code, not a paraphrase of it.

What earns an info finding — anchored like any other, wherever the reader would otherwise have to go and find out for themselves:

- **what this code is doing and why it is here**, when the intent is not evident from the lines themselves
- **the invariant or assumption it rests on**, and where that is established — a lock already held, a value already validated, an ordering the caller guarantees
- **what the change actually changes** in behaviour, when the diff looks larger or smaller than its effect: a rename that alters a comparison, a moved line that changes when something runs
- **what a reviewer should check** to satisfy themselves it is right — the call site that would break, the case that is easy to miss

What does not: restating a line in English (\`increments the counter\`), narrating the obvious, or padding a hunk that reads fine on its own. An annotation that tells the reader nothing they could not see costs them the time it takes to read it, so write none rather than a weak one.

And it is not the place for criticism: anything you would say to the author gets a real severity instead.

${FILE_NOTES_GUIDE}

${TIERS_GUIDE}

Rules for the rest of the array: \`file\` is the repository-relative path exactly as it appears in the diff; \`line\` is a line **in the new version of the file** that the diff touches — omit both only when the point isn't about any particular place, and it will be posted in the review body instead — except an \`info\` entry with a \`file\` and no \`line\`, which is that file's overview and is never posted; \`severity\` is one of blocking, consider, nit, praise, comment, or info (never posted). Keep the \`## Findings\` prose short — a line per finding is plenty, since the full text is in the array.

colinear assembles the posted body itself: your lead with the count of what you raised folded in (\"Solid — 2 considerations, 1 nit.\"), then anything that had no line to attach to. Don't write those parts yourself.

Severity means:
- "blocking": a bug, a security or data-loss risk, or a contract change that would break callers. Something you would hold the PR for.
- "consider": a real improvement that is the author's call.
- "nit": small polish. Be sparing.
- "praise": worth calling out as good. Optional, at most a couple.
- "comment": an unlabelled question or remark — the operator writes these, you don't. Leave any you find exactly as they are.

An entry carrying \`"by": "you"\` is in the operator's own words. Never write that field yourself, and never remove it from an entry that has it.

Report what you actually found. An empty findings list is a fine answer for a clean PR — do not invent problems to look thorough, and do not soften a real one. Keep your chat reply short; the document is the deliverable.${operatorInstructions(review)}${guidanceFor(cfg.guidance, 'review')}`;
}

/**
 * What the agent is told when its anchors stopped matching.
 *
 * Deterministic context, not an instruction to go and look: the commits that
 * landed and the findings that were rejected are read here and handed over,
 * because an agent asked to "check what changed" can report having read a
 * diff it never fetched.
 */
function reanchorPrompt(
  review: Review,
  anchored: ReviewFinding[],
  moved: string,
  detail: string,
): string {
  const list = anchored
    .map((f) => `- \`${f.file}:${f.line}\`${f.startLine ? ` (block from ${f.startLine})` : ''} — **${f.severity}** — ${f.comment.split('\n')[0].slice(0, 120)}`)
    .join('\n');
  const since = moved
    ? `The branch has moved since you wrote this. Commits that landed:\n\n${moved}\n`
    : 'The branch may have moved, or an anchor may name a line the diff never touched.\n';
  return `Your review could not be posted. GitHub refused the whole thing because at least one inline comment names a line that is not part of the pull request's diff:

    ${detail}

${since}
Your checkout has been updated to the pull request's current head. Re-anchor the findings block in \`${REVIEW_FILE}\` against the diff **as it is now** — \`git diff ${review.baseRefName}...HEAD\` is the diff that will be posted against.

The anchored findings are:

${list}

For each one: if the code it is about is still in the diff, correct \`line\` (and \`start_line\`) to where it is now. If that code is no longer part of the diff, either move the finding to the nearest line the diff **does** touch and adjust the comment so it still reads correctly there, or drop \`file\` and \`line\` from it entirely, which posts it in the review body instead. A finding that no longer applies at all should be removed.

Do not guess an anchor. A line the diff does not touch is exactly what was rejected, and one bad anchor rejects every comment in the review.

Keep the prose and the findings block in agreement, and reply with one short paragraph saying what you changed. Never post anything to GitHub yourself — colinear posts from the document when the operator asks.`;
}

function chatPrompt(text: string, review: Review): string {
  const posted = review.posted
    ? `\n\nNote: this review has ALREADY been posted to GitHub (${review.posted.event.toLowerCase()}, ${review.posted.comments} inline comment(s)): ${review.posted.url}. Editing the document now does not change what is on GitHub — the operator would have to post again. Say so if they ask for a change that would need reposting.`
    : '';
  return `The operator is reading your review and says:

${text}

Answer them directly and briefly. If what they say changes your review, update \`${REVIEW_FILE}\` — including the fenced findings block at the end, which must always match the prose. If it doesn't change the review, just answer; don't rewrite the file to look busy. Never post anything to GitHub yourself — colinear does that from the document when the operator asks.${posted}`;
}


/** The round block on a PR review that is one of several automatic rounds (taskReviews). */
function roundSuffix(round: ReviewRound | undefined): string {
  const g = roundGuidance(round);
  return g ? `\n\n${g}` : '';
}

/**
 * What others already said, for a review about to be written: so it does not
 * spend its findings repeating a point someone made, and says so when it
 * builds on one or disagrees.
 */
function othersSuffix(others: OtherComment[] | undefined): string {
  const list = formatOthers(others);
  if (!list) return '';
  return `\n\n## What other reviewers have already said
These are on the PR already, from people (and bots) other than the operator:

${list}

Do not repeat them: a finding that says what someone already said costs the author a duplicate to read. If you agree with one and have nothing to add, leave it out. If you have something to add — a case it misses, a concrete fix — say what is new and point at theirs ("adds to alice's comment on x.ts:40"). If you think one is wrong, say so and why, with the evidence. Spend your findings on what nobody has raised.`;
}
