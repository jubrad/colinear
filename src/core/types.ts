import type { HideStaleDays } from './staleness.js';
import type { AgentKind } from './sessions.js';
import type { Classified, TierCall } from './hunks.js';

/**
 * An issue, as colinear needs it — the shape every provider maps into.
 *
 * `identifier` is load-bearing well beyond display: it names branches,
 * worktree directories and coordination channels, and PR matching looks for it
 * in branch names and titles. A provider must supply something short, unique
 * across the repos in play, and safe in a path and a git ref.
 */
/**
 * Where a pull request sits in the tracker's plan: the issue it implements,
 * that issue's parent, its project and the project's initiative. What
 * :pulls' "by work" layout groups by. Any part can be missing — a PR linked
 * to no issue, an issue with no parent, a project in no initiative.
 */
export interface PrWork {
  issue?: { identifier: string; title: string; url?: string };
  parent?: { identifier: string; title: string };
  project?: { id: string; name: string };
  initiative?: { id: string; name: string };
}

/** a PR as the tracker is asked about it: its URL is what a link records; its branch and title may name the issue */
export interface PrRef {
  id: string;
  url: string;
  branch?: string;
  title?: string;
}

export interface Issue {
  id: string;
  identifier: string;
  title: string;
  description?: string;
  priority: number;
  url: string;
  branchName: string;
  stateName: string;
  labels: Array<{ name: string; color: string }>;
  assignee?: string;
  assigneeId?: string;
  /** normalized lifecycle bucket; providers map their own vocabulary into it */
  stateType?: StateType;
  /** the scope this issue lives in — a Linear team, a Jira project, a repo */
  teamId?: string;
  projectId?: string;
  /** carried so a project channel can be named after the project, not its uuid */
  projectName?: string;
  /** the project milestone this issue belongs to, where the provider has them */
  milestoneName?: string;
  /** that milestone's target date (ISO day) — what :todo weighs deadlines by */
  milestoneTargetDate?: string;
  /** the issue's own due date (ISO day), where the tracker has one */
  dueDate?: string;
  /** set when this issue is a sub-issue */
  parent?: { id: string; identifier: string };
}

/**
 * The dimension above an issue: a team in Linear, a project in Jira, a repo in
 * GitHub. `IssueProvider.scopeLabel` is what the UI calls it.
 */
export interface Scope {
  id: string;
  key: string;
  name: string;
}

/**
 * Issue lifecycle, normalized. Linear reports exactly these; Jira maps its
 * status categories; GitHub has only open/closed, so it can only ever answer
 * `unstarted` or `completed`/`canceled` — which is why anything that depends
 * on `started` has to be capability-gated rather than assumed.
 */
export type StateType = 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled' | 'triage';

export interface Project {
  id: string;
  name: string;
  description?: string;
  state: string;
  /** 0..1 */
  progress: number;
  targetDate?: string;
  url: string;
  scopes: Scope[];
  lead?: string;
  /** 0 none, 1 urgent … 4 low — same scale as an issue's */
  priority?: number;
}

export interface WorkflowState {
  id: string;
  name: string;
  type: string;
  position: number;
}

/**
 * Board layout: statuses down the screen as columns (the default), or across
 * it as rows with the cards flowing sideways. Rows trade a card's neighbours
 * for its siblings — a wide terminal fits more of a busy status that way.
 */
export type BoardLayout = 'columns' | 'rows';

/**
 * Operator preferences that outlive a run. The daemon owns the file, so a
 * view sets these through the connection rather than writing them locally —
 * a TUI-side write goes to a copy nothing serializes.
 */
export interface UiState {
  /** last picker team: 'mine', '*', or a team key */
  team?: string;
  /** how :board arranges its statuses */
  boardLayout?: BoardLayout;
  /**
   * Retired with the :reviews list, which :pulls replaced: reviewsSort,
   * reviewsSortDesc, reviewsScope, reviewsHideOwn, reviewsView, reviewsTasks.
   * A saved ui.json may still carry them; nothing reads them.
   */
  /** :pulls sections folded to their header */
  pullsFolded?: string[];
  /** :pulls' order within each section (`,`): unset is each section's own order */
  pullsSort?: 'updated' | 'repo';
  pullsSortDesc?: boolean;
  /**
   * :pulls' layout (`v`): unset is the state sections, `stacks` your own PRs
   * in one section with stacks whole, `work` every PR under its initiative,
   * project and parent issue
   */
  pullsLayout?: 'stacks' | 'work';
  /** the by-work layout's folded groups */
  pullsWorkFolded?: string[];
  /** :reviews: requests (unset), the PRs your colinear tasks opened, or both — `t` cycles */
  reviewsView?: 'tasks' | 'all';
  /** the first version of `reviewsView`, read so a saved choice survives the upgrade */
  reviewsTasks?: boolean;
  /** how :agents lists them: grouped by whose move it is, or every task as a table (`t`) */
  agentsLayout?: 'groups' | 'table';
  /** no longer read: the header is a single title row that is always shown, and `\`` opens the keys popup */
  headerHidden?: boolean;
  /** the agent rail beside every view (`\`) */
  rail?: boolean;
  /** colour theme, picked in :theme (a name in THEMES; unknown falls back to the default) */
  theme?: string;
  /** when you last opened each task, review or plan, keyed by the param that opens it — what makes an agent "new" */
  seen?: Record<string, number>;
}

export type TaskStatus =
  | 'queued'
  | 'triage'
  | 'working'
  | 'checks'
  | 'needs_input'
  | 'pr_open'
  | 'escalated'
  | 'done'
  | 'error'
  /** restored from a previous run while the agent was mid-flight */
  | 'interrupted'
  /** waiting on Linear blocking issues to complete */
  | 'blocked'
  /** parent issue whose work happens via its sub-issues; completes when they all do */
  | 'tracking'
  /** issue closed as cancelled in Linear — parks in the Done column, distinct look */
  | 'cancelled';

export type Verification = 'local-light' | 'ci' | 'needs-env';

export interface PlannedSubtask {
  title: string;
  description: string;
  priority?: number;
  /** repo name from the config allowlist */
  repo?: string;
  /** indices into the subtasks array of items that must finish first */
  blockedBy?: number[];
}

export interface TriageVerdict {
  verdict: 'do' | 'too_big' | 'needs_info';
  reason: string;
  plan?: string;
  /** how the change should be verified (drives the work-pass test strategy) */
  verification?: Verification;
  /** repo (by config name) triage decided the work belongs in */
  repo?: string;
  /** too_big only: proposed single-repo sub-issues with dependencies */
  subtasks?: PlannedSubtask[];
}

export interface QuestionOption {
  label: string;
  /** what picking this means — the agent writes it, and it's most of the value */
  description?: string;
}

export interface AskedQuestion {
  /** short chip the agent supplies ("Auth method"), if any */
  header?: string;
  text: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

/**
 * What an agent is waiting on. AskUserQuestion sends up to four questions at
 * once, each with its own options and per-option descriptions, so this models
 * the whole set — answering one of four and discarding the rest was why the
 * agent kept asking again.
 */
export interface PendingQuestion {
  questions: AskedQuestion[];
  /** a permission gate reads differently from a question about the work */
  kind: 'ask' | 'permission';
  /** one answer per question, in order */
  answer: (answers: string[]) => void;
}

/** One-line form for cards, notifications and logs. */
export function questionSummary(q: PendingQuestion): string {
  const first = q.questions[0]?.text ?? 'needs input';
  return q.questions.length > 1 ? `${first} (+${q.questions.length - 1} more)` : first;
}

export interface CheckResult {
  name: string;
  ok: boolean;
  output: string;
}

export interface PrInfo {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  checksStatus: string;
  /** APPROVED / CHANGES_REQUESTED / REVIEW_REQUIRED (unset = no reviews yet) */
  reviewDecision?: string;
  /** MERGEABLE / CONFLICTING / UNKNOWN — GitHub is still computing on UNKNOWN */
  mergeable?: string;
  headRefName: string;
  baseRefName: string;
}

export interface Subtask {
  text: string;
  done: boolean;
}

/**
 * How much a task's worktree has changed against where its branch started —
 * committed or not, untracked files included — measured by the daemon while an
 * agent is at work, so a card says what it has done and not only how long it
 * has been doing it.
 */
export interface WorkChanges {
  files: number;
  added: number;
  removed: number;
  /** files changed since the last commit, untracked ones included — work in flight */
  uncommitted: number;
  /** when any of the above last moved: an agent busy for an hour that has edited nothing is a fact worth seeing */
  movedAt: number;
}

export interface Task {
  issue: Issue;
  status: TaskStatus;
  /** status to restore when a pending question is answered */
  statusBeforeQuestion?: TaskStatus;
  activity: string[];
  subtasks: Subtask[];
  /** input/output are uncached (what Claude Code's /cost calls input/output);
      cache reads/writes tracked separately — they dwarf the rest and mislead */
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  startedAt?: number;
  endedAt?: number;
  sessionId?: string;
  worktree?: string;
  branch?: string;
  /**
   * The work pass was told to commit and stop rather than push: colinear
   * reviews the worktree first (taskReviews.beforePush), then publishes.
   */
  holdPush?: boolean;
  /**
   * The review rounds before the push, in the shape a review's hand-offs
   * take: what colinear's local review handed the agent, and its answer.
   * :pulls shows them on the task's local draft (`r h`), and its PR's
   * :reviews entry inherits them when the PR opens, so the trail runs
   * from the first round to the last.
   */
  handoffs?: ReviewHandoffRound[];
  /** local review rounds run on this task before it was published */
  autoReviewRounds?: number;
  /** the reviewed commit whose findings went back to the agent */
  handedSha?: string;
  verdict?: TriageVerdict;
  question?: PendingQuestion;
  checks: CheckResult[];
  prs: PrInfo[];
  error?: string;
  costUsd: number;
  escalationCommented?: boolean;
  /** user-provided special instructions passed to triage + work prompts */
  instructions?: string;
  /** operator chose to go straight to the work pass */
  skipTriage?: boolean;
  /** per-dispatch model override (falls back to config model) */
  model?: string;
  /** repo this task works on (defaults to the first configured repo) */
  repo?: { name: string; path: string; defaultBranch: string; remote?: string; pushRemote?: string; prBase?: string; worktreeRoot: string };
  /**
   * Dispatched manually: the worktree exists and the card sits in Working, but
   * no agent has been started. `r` starts one — the point is to lay a skeleton
   * down by hand first (a design doc, a file layout) and have the agent pick it
   * up rather than invent its own.
   */
  awaitingStart?: boolean;
  /** set while a CI-failure fix has been dispatched for the current red rollup */
  ciFixAttempted?: boolean;
  /** rebase this PR automatically when GitHub reports a conflict */
  autoRebase?: boolean;
  /** dispatch sub-issues that turn up on this parent (undefined = follow config) */
  autoDispatchSubs?: boolean;
  /**
   * A maintenance session is live on an already-open PR. The task keeps its
   * status throughout — it is not back in development — and the card shows a
   * blinking dot instead of moving columns.
   */
  maintenance?: 'rebase' | 'fixci' | 'revise';
  /**
   * Your review of the agent's own work, read before the draft PR is promoted.
   * Parsed from `.colinear-review.md` in the task's worktree — the same
   * document a PR review writes, so the annotated diff reads it unchanged.
   */
  findings?: ReviewFinding[];
  /** the reviewer's say on which hunks matter (its ```tiers fence) */
  tiers?: TierCall[];
  /** hunks you have read in the annotated diff, by content key (see core/hunks.ts) */
  readHunks?: string[];
  /** the commit the findings were written against, so they can go stale */
  reviewedSha?: string;
  /** a self-review session is running over the worktree */
  reviewing?: boolean;
  /** one rebase per conflict; re-arms when the PR is mergeable again */
  rebaseAttempted?: boolean;
  /** operator-pinned PR number: PR matching uses exactly this, never guesses */
  pinnedPr?: number;
  /** sub-issues a `tracking` parent is waiting on */
  subIssues?: Array<{ id: string; identifier: string; title: string; done: boolean }>;
  /**
   * Sub-issues a coordinator session proposed. They are not created: the
   * operator reviews them on the parent (`A` creates, `D` creates and
   * dispatches), because nothing reaches Linear without being asked.
   */
  proposals?: PlannedSubtask[];
  /**
   * Linear "blocks" relations this task is subject to. `start` parks it out of
   * the queue; `merge` lets the work happen in parallel but holds the PR in
   * draft until the blocker lands. Linear has no such distinction — forcing a
   * blocked task (`f`) is what converts one to the other.
   */
  blockedBy?: Array<{ id: string; identifier: string; kind: 'start' | 'merge'; done?: boolean }>;
  /** one automatic retry after a rate-limit failure */
  retried?: boolean;
  /** the commit the branch was at when the self-review was last handed back — `:diff`'s "since" */
  handedBackSha?: string;
  /** what the worktree has changed, refreshed while an agent works in it */
  changes?: WorkChanges;
  /**
   * Operator messages typed while no session was live (`M`). They ride into
   * the next session's opening prompt and are cleared once delivered; a live
   * agent gets them pushed straight into its conversation instead.
   */
  inbox?: string[];
  /** what each session on this task spent, and what ran it */
  spend?: SessionSpend[];
  /** superseded session pointers — recovery when a new session clobbers a good one */
  sessionHistory?: Array<{ sessionId: string; worktree?: string; at: number }>;
}

/** A plan session's lifecycle. The tracker doc is the source of truth;
    "published" means the draft made it up there. */
export type PlanStatus = 'drafting' | 'ready' | 'published' | 'error';

export interface PlanMilestone {
  name: string;
  targetDate?: string;
  description?: string;
}

/** One proposed issue in the ```plan fence. blockedBy names sibling titles. */
export interface PlanIssue {
  title: string;
  description: string;
  repo?: string;
  milestone?: string;
  priority?: number;
  blockedBy?: string[];
}

/**
 * A project's plan: the local draft of a design whose source of truth is the
 * tracker (project document, description fallback). Keyed by project id —
 * one plan per project. CDC'd like tasks and reviews.
 */
export interface ProjectPlan {
  /** project id */
  id: string;
  projectName: string;
  status: PlanStatus;
  activity: string[];
  /** the draft: prose + ```plan fence. Never the source of truth. */
  draft?: string;
  /** parsed from the draft's fence */
  summary?: string;
  milestones?: PlanMilestone[];
  issues?: PlanIssue[];
  /** the tracker-side document being mirrored */
  docId?: string;
  /** tracker's updatedAt when the draft was cut — publish refuses when it moved */
  docUpdatedAt?: string;
  /**
   * the last tracker revision announced (activity/toast/channel notice) —
   * deliberately separate from docUpdatedAt so noticing an outside edit
   * never disarms the publish-conflict guard
   */
  docSeenAt?: string;
  /** mirrored published content, what sub-issue prompts read */
  published?: string;
  publishedAt?: number;
  /**
   * The plan's conversation. One session, two ways in: chat turns typed in
   * `:plan` resume it headlessly, and `c` hands the same id to an interactive
   * `claude` in the worktree below.
   */
  sessionId?: string;
  /**
   * Checkout for the plan's session, cut on demand by `c`. A design
   * conversation wants somewhere to poke at the code from, and a session that
   * has one must keep using it: Claude Code files transcripts per directory,
   * so a resume from anywhere else cannot find the conversation.
   */
  worktree?: string;
  /** the worktree is being cut and the session id minted */
  preparingChat?: boolean;
  question?: PendingQuestion;
  chat?: ChatTurn[];
  chatting?: boolean;
  error?: string;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd: number;
  /** what each session spent, and what ran it */
  spend?: SessionSpend[];
  startedAt?: number;
  endedAt?: number;
}

/**
 * A review on its way to the PR's author, for :pulls to draw:
 * `reviewing` until the review ends (including cloning the repo first),
 * `sending` while a resumed session works through the findings, then `sent`
 * (a task was handed them, or the session answered), `nothing` (the review
 * found nothing to act on) or `failed`.
 */
export interface ReviewHandoff {
  /** `APP-12's agent`, `claude 3604853a` */
  to: string;
  state: 'reviewing' | 'sending' | 'sent' | 'nothing' | 'failed';
  at: number;
  /** comments handed over */
  count?: number;
  /** the head the handed-over review was of: sending again at the same head would only repeat it */
  sha?: string;
}

/**
 * One round of a review going back to the agent that wrote the PR: what was
 * sent, to whom, at which head, and what came back. Kept as a list on the
 * review, so the whole back-and-forth — review, reply, push, review again —
 * can be read in order (`r h` in :reviews and :pulls).
 */
export interface ReviewHandoffRound {
  at: number;
  /** `APP-12's agent`, `claude 3604853a` */
  to: string;
  /** the colinear task it went to, when one opened the PR */
  task?: string;
  /** the session it went to otherwise, which `s` resumes */
  session?: { runtime: 'claude' | 'codex'; id: string; cwd: string };
  /** the head the review was of */
  sha?: string;
  count: number;
  /** the findings, exactly as the agent was handed them */
  sent: string;
  /** a session's answer; a task's agent answers in its own activity */
  reply?: string;
  /** clean: a local review round that found nothing to hand back; kept so the history shows every round, not only the ones that sent something */
  state: 'sending' | 'sent' | 'failed' | 'clean';
}

export type ReviewStatus =
  /** listed as awaiting my review; nothing done yet */
  | 'pending'
  | 'queued'
  /** agent is reading the diff */
  | 'reviewing'
  /** findings are ready for the operator to look over */
  | 'ready'
  /** agent is posting the findings to GitHub */
  | 'posting'
  /** submitted as a COMMENT review — GitHub's own word for it */
  | 'commented'
  | 'approved'
  | 'changes_requested'
  /** no longer requesting my review (someone else took it, or it was withdrawn) */
  | 'stale'
  | 'error';

export interface ChatTurn {
  /** `note` is colinear talking, not the agent — refusals, errors, hints */
  role: 'operator' | 'agent' | 'note';
  text: string;
  at: number;
}

/**
 * `info` is the odd one out: it is never posted. It annotates code for whoever
 * reads the review — what a dense block is doing — so an explanation and a
 * criticism can live in the same list without one being mistaken for the other.
 *
 * `comment` is the unlabelled one: posted like any other, but it is a question
 * or a remark rather than a judgement, so nothing names it and the verdict's
 * tally ("2 nits") does not count it.
 */
export type Severity = 'blocking' | 'consider' | 'nit' | 'praise' | 'comment' | 'info';

/**
 * A file's overview: an `info` finding with a file and no line — what the
 * change does in that file, in a sentence or two. Never posted (it is info),
 * never in the PR-wide comments (it has a file), and drawn once at the top
 * of the margin while the cursor is in that file.
 */
/**
 * The findings worth a count: blockers and considerations. A "3 findings"
 * that was two nits and a word of praise read as work to do; nits, praise,
 * plain comments and notes stay in the diff and the list, but are not counted.
 */
export function weightyFindings<F extends { severity?: string }>(findings: F[] | undefined): F[] {
  return (findings ?? []).filter((f) => f.severity === 'blocking' || f.severity === 'consider');
}

export function isFileNote(f: { severity?: string; file?: string; line?: number }): boolean {
  return f.severity === 'info' && Boolean(f.file) && typeof f.line !== 'number';
}

/** A comment someone else left on a PR, as GitHub has it. */
export interface OtherComment {
  author: string;
  /** a bot — Copilot, a linter — rather than a person */
  bot?: boolean;
  body: string;
  /** inline: anchored to a line; review: a review's summary; discussion: the PR's conversation */
  kind: 'inline' | 'review' | 'discussion';
  file?: string;
  /** the line in the PR's current head; absent on an inline comment GitHub marks outdated */
  line?: number;
  startLine?: number;
  /** a review's verdict: APPROVED, CHANGES_REQUESTED, COMMENTED */
  state?: string;
  at: string;
}

export interface ReviewFinding {
  /** unset when the point isn't about a particular file — it goes in the body */
  file?: string;
  /**
   * The line the comment anchors to — the LAST line of the range, which is
   * what GitHub's inline comments take. `startLine` makes it a block.
   */
  line?: number;
  /** first line of a multi-line comment; absent for a single-line one */
  startLine?: number;
  /**
   * blocking = would request changes over it; nit = optional polish. Unset on
   * the lead entry: no file, no line, no severity, one sentence — it opens the
   * posted review.
   */
  severity?: Severity;
  comment: string;
  /**
   * Who wrote it. Absent means the agent, which is every finding a review
   * session writes; `you` is the operator's own words. Signing follows it: the
   * prSignoff attribution goes only on what the agent wrote.
   */
  by?: 'you' | 'agent';
}

/** An LLM pre-review of someone else's PR; the operator decides what to post. */
/** A file a PR changes, as GitHub counts it. */
export interface PrFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface Review {
  /** stable key: "<owner>/<repo>#<number>" */
  id: string;
  number: number;
  /** owner/repo as GitHub reports it */
  repository: string;
  title: string;
  url: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** the author's description of the PR, as GitHub has it — read when its workspace opens */
  description?: string;
  /** each file the PR changes, with GitHub's counts: the breakdown before anything is checked out */
  prFiles?: PrFile[];
  updatedAt: string;
  /** when the PR was opened */
  createdAt?: string;
  /**
   * When the review request open now was made (the latest one — a re-request
   * restarts it). Where :todo starts the review SLA clock; absent on rows
   * polled before it was recorded, which fall back to createdAt.
   */
  requestedAt?: string;
  /** GitHub's overall verdict on the PR: APPROVED · CHANGES_REQUESTED · REVIEW_REQUIRED */
  reviewDecision?: string;
  /** you opened it — `v o` in :reviews hides these */
  mine?: true;
  /** merge when ready is on: GitHub merges it once its requirements are met */
  autoMerge?: boolean;
  /** waiting in the base branch's merge queue */
  queued?: boolean;
  /**
   * The latest review from each person other than you and the author, bots
   * left out. Someone else having reviewed it is what makes yours a second
   * opinion rather than the thing the PR is waiting on.
   */
  othersReviewed?: Array<{ login: string; state: string; at?: string }>;
  status: ReviewStatus;
  activity: string[];
  /** local repo the diff was reviewed in, when one is configured */
  repo?: { name: string; path: string; worktreeRoot: string };
  worktree?: string;
  sessionId?: string;
  /** the pre-review itself: prose the operator reads, parsed findings for GitHub */
  summary?: string;
  findings?: ReviewFinding[];
  /** the reviewer's say on which hunks matter (its ```tiers fence) */
  tiers?: TierCall[];
  /** the classifier's tiers and groups for its hunks, from a cheap model run on the PR's diff (classify.ts) */
  classified?: Classified;
  /**
   * Hunks you have read in the annotated diff, by content key: the changed
   * lines, not where they sit, so a rebase or a second round keeps what you
   * read and a hunk the author rewrote comes back unread.
   */
  readHunks?: string[];
  /** the full review document the agent wrote (.colinear-review.md) */
  doc?: string;
  /** conversation with the reviewing agent about this PR */
  chat?: ChatTurn[];
  /** a chat turn is in flight (the review's own status doesn't change) */
  chatting?: boolean;
  /** operator's own note, appended to whatever gets posted */
  note?: string;
  /**
   * Model this review's sessions run on, picked with `c` — outranks the
   * config's `review` model, and stays until changed, so a plain `r` later
   * runs the same way.
   */
  model?: string;
  /** operator's instructions for this review, from `c`; ride into every round's prompt */
  instructions?: string;
  /** head commit the current document was written against — the anchor a
      second round diffs from, so it reviews what changed rather than the PR again */
  reviewedSha?: string;
  /**
   * Is the PR asking for *your* review right now? False once you have posted:
   * submitting fulfils the request, and the PR leaves the search while the
   * record stays. It is the difference between "waiting on you" and "done".
   */
  /**
   * Pulled in by the operator rather than by a review request — `:reviews
   * owner/repo#123`. Your own pull requests never reach the list on their own,
   * because the search that fills it asks for PRs requesting *your* review and
   * you cannot request one from yourself. An adopted review is exempt from
   * absence-staling for the same reason: it was never in that search to begin
   * with, so leaving it means nothing.
   */
  adopted?: boolean;
  /**
   * You took it off the list with `H` — until something new happens on the
   * PR. A push, a comment, a review, a re-request: anything that moves
   * GitHub's `updatedAt` past `hiddenSince` puts it back (see `wakesHidden`).
   * Hiding is "nothing for me here right now", not "never": the PR that
   * changes after you shelved it is the one you would want to see again.
   * Being off the list also keeps it out of `:todo`.
   */
  hidden?: boolean;
  /** the PR's `updatedAt` when you hid it — activity after this brings it back */
  hiddenSince?: string;
  /**
   * The colinear task that opened this PR, by identifier. Your own work, not
   * a request: listed in :reviews only in its own view (`t`), so a pre-review
   * of what an agent wrote is one key away without crowding what others
   * asked of you.
   */
  task?: string;
  /**
   * What other people have said on the PR — inline review comments, review
   * summaries, discussion — read from GitHub when colinear reviews it. Drawn
   * in the annotated diff beside the code (read-only, never posted), and
   * given to the reviewing agent so it builds on them instead of repeating
   * them. Your own comments are not here: those are yours.
   */
  others?: OtherComment[];
  /** reviews of a task's PR colinear started on its own (taskReviews, after the push) */
  autoRounds?: number;
  /** the reviewed commit whose findings went back to the task — handed once per review */
  handedSha?: string;
  /** `r` in :pulls: this review's findings are bound for the agent that wrote the PR — where that stands */
  handoff?: ReviewHandoff;
  /** every round sent to the PR's author, oldest first (the last few) */
  handoffs?: ReviewHandoffRound[];
  requested?: boolean;
  /**
   * Who it was asked of. GitHub's `review-requested:<you>` search returns both
   * kinds, so the two are told apart by whether you are listed as a reviewer
   * yourself: if you are not, it reached you through a team. `team` therefore
   * also covers the case where the team's name is unreadable — naming it needs
   * an org scope colinear does not ask for, and the distinction does not.
   */
  requestedVia?: 'you' | 'team';
  /** the PR's head as of the last poll — compared against what you reviewed */
  headSha?: string;
  /** the head we last said had moved, so a push is announced once, not every poll */
  movedSince?: string;
  /** what was sent to GitHub, so a later discussion knows it's already out */
  posted?: {
    at: number;
    event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
    url: string;
    comments: number;
    /** what the author actually received feedback on */
    sha?: string;
    /**
     * what went up, hashed — the event, the body and the inline comments. The
     * same review sent again at the same head is a no-op; an edited one is not.
     */
    digest?: string;
  };
  startedAt?: number;
  endedAt?: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd: number;
  /** what each session spent, and what ran it */
  spend?: SessionSpend[];
  error?: string;
  question?: PendingQuestion;
}

/** What a :todo entry points at. */
export type TodoKind = 'review' | 'task' | 'issue' | 'milestone' | 'project';

/**
 * How soon, in the operator's words rather than a score: a list you read
 * top-down wants "now / today / this week / later", not 87.3.
 */
export type TodoUrgency = 'now' | 'today' | 'week' | 'later';

/**
 * The signals a todo entry is ranked on — every one a fact colinear read, so
 * the ranking agent can cite them and the operator can check them. Absent
 * means "doesn't apply" (a review has no milestone), never zero.
 */
export interface TodoFacts {
  /** tracker priority: 0 none, 1 urgent … 4 low */
  priority?: number;
  /** the project's own priority, same scale */
  projectPriority?: number;
  project?: string;
  milestone?: string;
  /** the nearest date that bears on it: issue due date, milestone, project target (ISO day) */
  due?: string;
  /** which of those `due` is */
  dueFrom?: 'issue' | 'milestone' | 'project';
  /** whole days until `due`; negative when overdue */
  daysToDue?: number;
  /** tracker state name ("In Progress") */
  state?: string;
  /** started in the tracker — finishing beats starting */
  started?: boolean;
  /** review: working hours since the open request was made */
  waitingHours?: number;
  /** review: the SLA it is measured against */
  slaHours?: number;
  /** review: a draft, opened `oldDays` ago, or untouched for `staleDays` — the SLA stops counting */
  stale?: boolean;
  /**
   * review: why colinear holds it below its clock — the ranking may reorder it
   * but cannot call it more urgent than colinear did
   */
  parked?: 'draft' | 'old' | 'untouched' | 'reviewed';
  /** review: who else has reviewed it, and how ("alice approved") */
  reviewedBy?: string;
  /** review: days since the PR was opened */
  ageDays?: number;
  /** review: the author, and how big it is */
  author?: string;
  size?: string;
  /** review: asked of you by name, or through a team */
  via?: 'you' | 'team';
  /** task: its colinear status */
  status?: string;
  /** anything else worth one line: the agent's question, the error, the CI state */
  note?: string;
  /** project: 0..1 */
  progress?: number;
  /** milestone: how many of your open issues sit in it */
  openIssues?: number;
}

/**
 * One entry on the :todo list — the general form every source is reduced to
 * before anything ranks it. Reviews, tasks, issues, milestones and projects
 * all arrive as this, so the view renders one shape and the ranking agent
 * compares like with like.
 */
export interface TodoItem {
  /**
   * Stable identity: "review:owner/repo#12", "task:<issue id>",
   * "issue:<issue id>", "milestone:<project id>:<name>", "project:<id>".
   * The ranking agent answers in keys, and an answer naming a key colinear
   * never offered is dropped — the agent orders the list, it can't add to it.
   */
  key: string;
  kind: TodoKind;
  /** short handle: CLO-12, cloud#902, a project name */
  ref: string;
  title: string;
  /** the next move, imperative and short: "Review it", "Answer the agent" */
  action: string;
  /** one sentence on why it is here, citing the facts */
  why: string;
  urgency: TodoUrgency;
  facts: TodoFacts;
  url?: string;
  /** where `enter` goes: the view that owns it (a view name and its param) */
  open?: { view: string; param?: string };
  /** colinear's own ranking score — the order before (or without) the agent */
  score: number;
}

/**
 * What a job may do through colinear. Each is a tool the job's session gets
 * only when its job lists it — the security profile is the list.
 */
export type JobAction =
  /** start a colinear pre-review of a PR and read its findings */
  | 'review'
  /** submit an approval on a reviewed PR — refused while it has findings */
  | 'approve'
  /** post a review's findings to the PR as comments */
  | 'comment'
  /** turn on merge when ready for a cleanly reviewed PR — GitHub merges or queues it once its rules are met */
  | 'merge';

export const JOB_ACTIONS: JobAction[] = ['review', 'approve', 'comment', 'merge'];

/**
 * Work asked of colinear directly — no tracker issue, no PR behind it. Run
 * once on demand, or on a cron schedule by the daemon.
 */
export interface Job {
  id: string;
  name: string;
  /** what to do, in your words: the session's whole brief */
  prompt: string;
  /** a cron expression (`0 9 * * 1-5`), or absent for a job you run by hand */
  schedule?: string;
  /** a paused job keeps its schedule but the clock skips it */
  paused?: boolean;
  /** model for this job (falls back to the config's `job` model) */
  model?: string;
  /** the colinear actions its session may call */
  actions: JobAction[];
  /**
   * Load your user-level Claude settings into the session — your own MCP
   * servers (a Slack or Linear server you have connected) come with it.
   */
  userSettings?: boolean;
  /** permission mode for its session; absent = the config's agentPermissionMode */
  permissionMode?: string;
  /** tools denied on top of the config's denyTools */
  deny?: string[];
  createdAt: number;
  /** when the clock will next start it; absent for a job with no schedule */
  nextRunAt?: number;
  /** newest last, capped */
  runs: JobRun[];
  /** a run is live: what `:agents` shows and what stops a second one starting */
  running?: boolean;
  activity: string[];
  costUsd: number;
  spend?: SessionSpend[];
}

export interface JobRun {
  startedAt: number;
  endedAt?: number;
  status: 'running' | 'ok' | 'error' | 'cancelled';
  /** what started it: the clock, or you */
  trigger: 'schedule' | 'manual';
  /** one line on how it went */
  summary?: string;
  /** what it reports — markdown, read in :jobs */
  report?: string;
  /** every colinear action it took, in order — what reached GitHub or the tracker */
  actions: string[];
  error?: string;
  costUsd?: number;
  sessionId?: string;
}

/**
 * The :todo list. A singleton, CDC'd like the other entities: gathering and
 * ranking happen in the daemon, the view only reads.
 */
export interface TodoList {
  /** gathering = reading the tracker and GitHub; ranking = the agent is ordering it */
  status: 'idle' | 'gathering' | 'ranking' | 'ready' | 'error';
  /** in rank order */
  items: TodoItem[];
  /** how many candidates were gathered — the agent may leave some out */
  considered: number;
  /** who ordered `items`: the agent, or colinear's scoring alone */
  rankedBy?: 'agent' | 'baseline';
  /** the agent's one-paragraph read of the day */
  summary?: string;
  generatedAt?: number;
  /** what started the last refresh — "you pressed r", "hourly refresh" */
  origin?: string;
  error?: string;
  activity: string[];
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd: number;
  spend?: SessionSpend[];
}

/** Operator's edits from the board's `m` modal; applied by the dispatcher. */
export interface TaskEdits {
  repo: RepoConfig;
  /** undefined = auto-match, number = pinned */
  pinnedPr?: number;
  instructions?: string;
  model?: string;
  retriage: boolean;
  /** true = straight to work, false = triage wanted, undefined = keep as-is */
  skipTriage?: boolean;
  /** rebase this task's PR automatically on conflict (undefined = follow config) */
  autoRebase?: boolean;
  /** dispatch new sub-issues of this parent automatically (undefined = follow config) */
  autoDispatchSubs?: boolean;
  /** true when the operator asked to requeue (ctrl+r) */
  requeue: boolean;
}

/**
 * Features that work but aren't settled — shape, cost or prompt discipline
 * may change, and they can affect what agents do. Each is off unless the
 * master `experimental` switch AND its own flag are on.
 */
export type ExperimentName = 'coordination';

export const EXPERIMENTS: Record<ExperimentName, string> = {
  coordination: 'family coordination channels: sub-issue agents get a shared channel (:chan)',
};

/** Which prompt a piece of standing guidance applies to. */
export type GuidanceScope = 'triage' | 'work' | 'review' | 'plan';

export type Guidance = { general?: string } & Partial<Record<GuidanceScope, string>>;

/**
 * Which kind of session a model choice applies to.
 *
 * The same eight kinds a session already announces to `:agents`, plus
 * `general` for "everything I haven't named". Keying on `AgentKind` rather
 * than on `GuidanceScope` costs nothing and means the scope is the value the
 * session is already carrying, instead of a second vocabulary to map onto.
 */
export type ModelScope = AgentKind | 'general';

/**
 * Which model runs which kind of work.
 *
 * A bare string is `{ general: it }`, so `"model": "fable"` keeps meaning what
 * it always did. The map exists because the kinds genuinely want different
 * answers: a review is short and wants the sharpest model available, a
 * maintenance pass is mechanical, and drafting an issue is neither.
 */
export type ModelChoice = Partial<Record<ModelScope, string>>;

/**
 * What one agent session spent, and what ran it.
 *
 * A row's `costUsd` is an accumulator: a task adds to it from its coordinator,
 * triage and work sessions in turn. That was a complete answer while one model
 * ran everything, and stopped being one when models became per kind — triage
 * can now run on a different model from the work it triages, so no single
 * field on the task can say what ran it.
 *
 * So the ledger is per session rather than per row. It is written by the
 * session itself, which is the only thing that knows the answer: a session
 * that started on a model with no allowance left finishes on the one it
 * demoted to, and nothing upstream of `runSession` sees that happen.
 *
 * `costUsd` is optional because not every runtime prices a run. A missing
 * price means "this runtime doesn't say", which is not zero, and the views
 * have to keep the two apart or a total silently understates what was spent.
 */
export interface SessionSpend {
  kind: AgentKind;
  /**
   * Which runtime ran it. Absent on rows written before runtimes were scoped
   * per kind, when there could only be one. It matters beyond bookkeeping:
   * with triage on one runtime and work on another, `s` has to hand the
   * terminal to whichever one owns that conversation.
   */
  runtime?: string;
  /** what colinear asked for; unset = whatever the runtime defaults to */
  model?: string;
  /**
   * The models that actually answered, from the runtime's own per-model
   * accounting rather than from what was requested. The two differ more often
   * than they look: a session demoted off a spent allowance, a runtime's own
   * internal fallback for an overloaded model, and a subagent are all cases
   * where the answer came from somewhere the caller never named.
   */
  ran?: string[];
  startedAt: number;
  endedAt: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** absent when the runtime reports no price — never write 0 to mean that */
  costUsd?: number;
}

/** `todo` in the config: what :todo ranks by. */
export interface TodoConfig {
  /**
   * The whole feature: the view, the ranking agent, the refresh clock. On by
   * default; `"todo": false` is shorthand for switching it off.
   */
  enabled: boolean;
  /**
   * Replaces the ranking policy the agent is given — how to weigh reviews,
   * deadlines and priority. The data and the answer format around it are not
   * configurable: those are what colinear parses.
   */
  prompt?: string;
  /** added after the policy (default or replaced), for a rule or two */
  guidance?: string;
  /** the review turnaround you hold yourself to, in working hours (default 24) */
  reviewSlaHours: number;
  /** a PR untouched this many days is stale and stops climbing (default 14) */
  staleDays: number;
  /** a PR opened this many days ago is stale however recently it was touched (default 30) */
  oldDays: number;
  /** how far ahead a deadline starts to count, in days (default 21) */
  horizonDays: number;
  /** re-rank on a clock, in minutes; 0 = only when asked (default 0) */
  refreshMinutes: number;
  /** most candidates handed to the agent, best-scored first (default 60) */
  maxCandidates: number;
}

export interface CheckConfig {
  name: string;
  cmd: string;
}

/** A repo agents are allowed to work on (always via worktrees, never in place). */
export interface RepoConfig {
  name: string;
  /** what lives here — triage uses this to route issues to the right repo */
  description?: string;
  path: string;
  defaultBranch: string;
  /** upstream remote: worktree base + the repo PRs target (default "origin") */
  remote: string;
  /** remote branches are pushed to — your fork in a fork workflow (default: remote) */
  pushRemote: string;
  /** branch PRs are opened against (default: defaultBranch, i.e. "main") */
  prBase: string;
  worktreeRoot: string;
  checks: CheckConfig[];
}

export interface Config {
  /** which issue tracker this context talks to (default "linear") */
  provider: string;
  /** sqlite provider: where the tracker lives (default <state dir>/local.db) */
  sqlitePath?: string;
  /**
   * Demo mode: a fabricated board, scripted agents, no network. Nothing is
   * dispatched for real, nothing is billed, and no PR or review is ever
   * fetched or posted. For showing colinear, screenshotting it, and testing
   * the UI without an account or an agent budget.
   */
  demo?: boolean;
  linearApiKey: string;
  /** repos agents may work on; first entry is the default */
  repos: RepoConfig[];
  /** where a repo imported from GitHub is cloned (default: the directory most of `repos` share) */
  cloneRoot?: string;
  /**
   * Review a task's work automatically and hand the findings back to its
   * agent, up to `maxRounds` (default on, 2 rounds). `beforePush` (default)
   * runs the cycle on the task's own worktree before anything is pushed;
   * off, it reviews the pushed PR after each push instead.
   */
  /**
   * A cheap model sorts the hunks of every PR asked of you into tiers and
   * groups before you open it (classify.ts). Default on; `false` leaves the
   * rules and the full review to do it.
   */
  classifyHunks: boolean;
  taskReviews: {
    auto: boolean;
    maxRounds: number;
    beforePush: boolean;
    /**
     * A CI-tier task pushes first and is reviewed on its PR after (the
     * after-push loop), instead of the local cycle (default off: it too
     * is reviewed locally, then pushed, and CI runs on what was reviewed).
     */
    ciPushesFirst: boolean;
  };
  /**
   * Native Claude channels (default on): a family's Claude sessions answer to
   * `coli-<identifier>` and may message each other directly with Claude
   * Code's SendMessage while they run — alongside colinear's own channels.
   */
  nativeClaudeChannels: boolean;
  /**
   * Ask `y` before running what a key menu picked — `r l`, `p a`, `m m`, …
   * (default off: the menu is the deliberate step, two keys no stray press
   * hits). Single keys that reach GitHub still ask either way.
   */
  confirmMenuActions: boolean;
  /** how often the daemon asks GitHub for review requests and refreshes the PRs it tracks (default 60, at least 30) */
  reviewPollSeconds: number;
  /**
   * Days without an update before :board, :tasks (and :agents' table) and :reviews hide
   * an item (`h` shows them). One number for all three or one per view;
   * default 21, 0 never hides.
   */
  hideStaleDays: HideStaleDays;
  /** repositories left out of :pulls, review requests and :todo: `owner/repo`, `owner/*`, or a bare `repo` (repofilter.ts) */
  excludeRepos: string[];
  /** absolute path to the default repo (mirror of repos[0].path) */
  repo: string;
  defaultBranch: string;
  /** where per-issue worktrees are created */
  worktreeRoot: string;
  concurrency: number;
  checks: CheckConfig[];
  /**
   * The runtime to use for a model nothing claims. Most model names say which
   * runtime they belong to on their own, so this is the answer for an exact
   * id no runtime recognises rather than a thing to set per kind of session.
   */
  agent?: string;
  /** which model runs which kind of session; a bare string sets `general` */
  model: ModelChoice;
  /**
   * What a session demotes to when its model is overloaded or out of
   * allowance. Defaults to `"default"` — the model Claude Code would have
   * picked anyway, which is the useful answer when the operator has pinned an
   * expensive one. A comma-separated list is tried in order; an empty string
   * turns the fallback off. Scoped the same way as `model`, so a role given
   * its own model can be given its own way down as well.
   */
  fallbackModel: ModelChoice;
  /**
   * Operator's standing guidance. `general` reaches every agent; the rest add
   * to it for one kind of work. House rules that outlive any one issue —
   * code style, what a good PR looks like. Per-task `instructions` outrank it.
   */
  guidance: Guidance;
  /**
   * Appended to what colinear posts on a PR — e.g. "written by claude on
   * behalf of @jubrad". Unset posts nothing extra.
   */
  prSignoff?: string;
  /**
   * Where the signoff goes: "all" signs the review body and every inline
   * comment; "body" signs only the body, so a review with six findings
   * carries one attribution instead of seven.
   */
  prSignoffScope: 'all' | 'body';
  /** Linear team key (e.g. "CLOUD") to browse; unset = my assigned issues */
  team?: string;
  /** macOS notifications on needs_input / done / error (default true) */
  notifications: boolean;
  /** auto-move Linear states: dispatch -> started, PR -> In Review (default true) */
  stateSync: boolean;
  /** auto-dispatch a fix session when a task's PR checks go red (default true) */
  ciAutofix: boolean;
  /** default for a task's autoRebase; a conflicting PR gets a rebase session */
  autoRebase: boolean;
  /**
   * Default for a task's autoDispatchSubs: when a tracking parent gains a
   * sub-issue nobody has started, dispatch it. Off by default — creating an
   * issue and spending an agent on it are not the same statement.
   */
  autoDispatchSubs: boolean;
  /**
   * When triage judges an issue too big and returns a split plan, file the
   * plan as sub-issues and dispatch them instead of parking the issue for
   * review (default true). Off, the plan waits in Needs Input for `A`/`D`.
   */
  autoSplit: boolean;
  /**
   * How long finished work stays on the board, in days. Past this a done,
   * cancelled or settled review is dropped from the store — which is also the
   * window the header's token and cost figures cover. 0 keeps everything.
   */
  retentionDays: number;
  /**
   * How long a finished task's worktree is kept before `coli gc` / `:gc` offer
   * it (default 7). Separate from `retentionDays`: a checkout is exactly what
   * you want the day a task lands, long after the card stops being interesting.
   */
  worktreeRetentionDays: number;
  /**
   * Master switch for unfinished features. Nothing in `experiments` runs
   * unless this is true — one place to turn all of it off when an experiment
   * misbehaves, without editing the per-feature flags you want to keep.
   */
  experimental: boolean;
  /** per-feature opt-in; only consulted when `experimental` is true */
  experiments: Partial<Record<ExperimentName, boolean>>;
  /** how :todo gathers and ranks; see TodoConfig */
  todo: TodoConfig;
  /** UI refresh tick in ms — raise it (e.g. 2000) if your terminal/mux flickers (default 1000) */
  tickMs: number;
  /**
   * Permission mode for headless agents (default "auto": a classifier approves
   * routine work and anything risky falls through to you as an allow/deny
   * question). "acceptEdits" is narrower, "bypassPermissions" asks nothing —
   * that one hands an unattended agent your shell, so it is yours to choose
   * deliberately.
   */
  agentPermissionMode: string;
  /** permission mode for interactive attach sessions (default "auto", matching headless agents) */
  attachPermissionMode: string;
  /**
   * Operator-level permission rules, applied to every agent as policy. Unlike a
   * repo's own .claude/settings.json — which lives inside the worktree an agent
   * can write to — these come from your config and cannot be loosened by the
   * project, the model, or a prompt.
   *
   * Bare tool names ("Read", "WebFetch") or Claude Code rule patterns
   * ("Bash(cat:*)", "Bash(git push --force:*)"). Both are refused outright —
   * there is no "ask" tier here, because the SDK has no option that routes a
   * matched rule to a prompt, and a knob that quietly does nothing is worse
   * than no knob.
   */
  denyTools: string[];
  /** terminal for session attach: "ghostty" | "terminal" (default: Ghostty if installed) */
  terminal?: string;
  /**
   * Where this context's daemon runs. Unset — the default — means local, and
   * nothing about colinear changes. Set it and the client stops assuming the
   * daemon's paths exist here: attach, shell and doc editing run through
   * `exec`, and anything read from the daemon's disk comes over the socket.
   *
   * `exec` is a command prefix that takes ONE shell-command argument:
   *   ssh:     ["ssh", "-t", "vm"]
   *   docker:  ["docker", "exec", "-it", "coli", "sh", "-lc"]
   *   kubectl: ["kubectl", "exec", "-it", "pod/coli", "--", "sh", "-lc"]
   *
   * `{ "ssh": "vm" }` is sugar for the first. See docs/remote.md.
   */
  /**
   * Per-team dispatch labels: issues in a listed team carrying that team's
   * label dispatch themselves through the normal pipeline — triage included,
   * which is the safety net. The map is the scope: a team with no entry is
   * opted out entirely, and labels aren't namespaced so each team names its
   * own. Removing a label stops future dispatch and cancels nothing running.
   *
   *   "autoDispatchLabels": { "CLOUD": "agent", "SAS": ["colinear", "bot"] }
   *
   * (Config files may write a bare string per team; loading normalizes to
   * lists.)
   */
  autoDispatchLabels?: Record<string, string[]>;
  /**
   * What `e` opens — answers, review docs, the config itself. Beats $EDITOR
   * (the same precedence git gives core.editor), and may carry flags:
   * "code --wait". Unset falls through to $EDITOR, then vi.
   */
  editor?: string;
  remote?: {
    exec: string[];
    label: string;
    /** the ssh destination, when this remote came from `{ "ssh": "vm" }` — the
        only form that can forward a unix socket for us */
    ssh?: string;
    /** open (and own) the ssh tunnel to the daemon's socket automatically */
    forward?: boolean;
    /** the daemon's socket path on that machine; discovered when omitted */
    socket?: string;
  };
}
