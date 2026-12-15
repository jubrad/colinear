import type { MyPrsState } from './myprs.js';
import type { AskState, AskSummary } from './ask.js';
import type { DiskSession } from './disksessions.js';
import type { ModelCatalog } from './modelcatalog.js';
import type { DiffAgainst } from './diff.js';
import { join } from 'node:path';
import type { ChannelMessage } from './channel.js';
import type { Change, Delta, Snapshot } from './delta.js';
import { STATE_DIR } from './log.js';
import type { AgentSession } from './sessions.js';
import type { CodeSearchResult, SearchMode } from './symbols.js';
import type { ProjectBrief } from './newproject.js';
import type { Config, Issue, PrRef, PrWork, RepoConfig, TaskEdits, UiState } from './types.js';

/** What :pulls asks the daemon to do to one of your PRs. Each is a deterministic gh call, or a message to the task's agent. */
export type PrAction =
  | { kind: 'reply'; repository: string; number: number; commentId: number; body: string }
  | { kind: 'ready'; repository: string; number: number }
  | { kind: 'merge'; repository: string; number: number }
  /** merge when ready (GitHub's auto-merge, or the merge queue); enable false turns it off */
  | { kind: 'auto-merge'; repository: string; number: number; enable: boolean }
  | { kind: 'address'; repository: string; number: number }
  /** review it locally, then hand the findings to its author: a disk session by id, or — none named — the task that opened it */
  /**
   * Send a PR's review to whoever wrote it: as it is when it is ready, current and not yet sent,
   * else after reviewing it (handoffPlan). `r` in :pulls, `f` in :reviews.
   */
  /** colinear's pre-review of the PR, to post on GitHub — onto :reviews' list if it is not there */
  | { kind: 'review'; repository: string; number: number }
  /** `M` in :pulls on a PR no colinear task opened: a message to the agent session behind it, resumed headless */
  | { kind: 'message'; repository: string; number: number; session: { runtime: 'claude' | 'codex'; id: string }; text: string }
  | { kind: 'reviewToAgent'; repository: string; number: number; session?: { runtime: 'claude' | 'codex'; id: string } };

/**
 * Normally the socket sits with the rest of the state. COLINEAR_SOCKET moves
 * it, which matters in a container on macOS: Docker Desktop's file sharing
 * cannot represent a unix socket, so one created on a bind mount is invisible
 * from both sides. Point this at a container-internal path (/run/coli.sock)
 * and keep the bind mount for the files you actually want on the host.
 */
export const SOCKET_PATH = process.env.COLINEAR_SOCKET || join(STATE_DIR, 'coli.sock');

/**
 * Bumped when the wire format changes, or when the two halves stop agreeing
 * about who says what: `r`'s feedback now comes from the dispatcher, so a new
 * TUI on an old daemon would report nothing at all and an old TUI on a new one
 * would report a requeue twice. A mismatched client refuses to attach.
 */
export const PROTOCOL_VERSION = 32;

/** Backend calls the UI makes. Anything the daemon owns lives here. */
export type Command =
  | { name: 'enqueue'; issues: Issue[]; opts?: { instructions?: string; model?: string; repo?: RepoConfig; skipTriage?: boolean; manual?: boolean; importRepo?: string } }
  | { name: 'cancel'; id: string }
  | { name: 'resume'; id: string }
  | { name: 'force'; id: string }
  | { name: 'rebase'; id: string }
  | { name: 'suspend'; id: string }
  | { name: 'redispatch'; id: string; repo: RepoConfig; opts?: { retriage?: boolean; skipTriage?: boolean } }
  | { name: 'answer'; id: string; answers: string[] }
  | { name: 'pollPrs' }
  | { name: 'applyEdits'; id: string; edits: TaskEdits }
  | { name: 'setViewer'; viewer: { id: string; displayName: string } }
  /** operator preference that outlives the run — the daemon owns the file */
  | { name: 'setUi'; patch: Partial<UiState> }
  | { name: 'reloadConfig' }
  /** opts: the `c` popup — a model and instructions kept on the review */
  | { name: 'startReview'; id: string; opts?: { model?: string; instructions?: string } }
  /** put a pull request on the review list by name — `:reviews owner/repo#123` */
  | { name: 'adoptReview'; spec: string }
  | { name: 'cancelReview'; id: string }
  | { name: 'suspendReview'; id: string }
  | { name: 'reviewChat'; id: string; text: string }
  | { name: 'reloadReviewDoc'; id: string }
  | { name: 'postReview'; id: string; force?: boolean }
  | { name: 'reviewVerdict'; id: string; verdict: 'approve' | 'request-changes'; force?: boolean }
  | { name: 'startPlan'; projectId: string }
  | { name: 'planChat'; projectId: string; text: string }
  | { name: 'reloadPlanDoc'; projectId: string }
  | { name: 'publishPlan'; projectId: string }
  | { name: 'approvePlan'; projectId: string; drop: string[]; dispatch: boolean }
  | { name: 'removePlan'; projectId: string }
  /** deterministic post of the plan summary as a tracker project update */
  | { name: 'postPlanUpdate'; projectId: string }
  /** ask the reviewing agent what a range of lines does, as an annotation */
  /** opts: `c` over the marked lines — a model and a request, for this one ask */
  | { name: 'explainLines'; id: string; file: string; startLine: number; endLine: number; opts?: { model?: string; instructions?: string } }
  /** the diff of a task's own branch, for reading it before promoting the PR */
  /** expand: files widened to the whole file, or opened though unchanged */
  /** against: the branch (default), only what came after the last hand-back, or the live worktree */
  | { name: 'taskDiff'; id: string; expand?: string[]; against?: DiffAgainst }
  /** review a task's own work with a fresh session */
  | { name: 'reviewTask'; id: string }
  /** edit, add or drop a finding on a task's self-review */
  /** nth: which finding on that line (see upsertFinding); -1 adds one beside them */
  | { name: 'editTaskFinding'; id: string; file: string; line: number; comment: string; severity?: string; startLine?: number; nth?: number }
  /** hand the self-review back to the agent that wrote the code */
  | { name: 'sendFindings'; id: string }
  /** the PR's diff, for the annotated review view */
  /** against: the PR (default), or only what was pushed after the review you posted */
  | { name: 'reviewDiff'; id: string; expand?: string[]; against?: DiffAgainst }
  /** read a PR's description and per-file counts from GitHub onto its review — its workspace opened */
  | { name: 'prAbout'; id: string }
  /** search a review's or a task's checkout — `/` text, `*` a symbol's call sites */
  | { name: 'codeSearch'; id: string; reqId: number; mode: SearchMode; query: string }
  /** the @ chat: a message to colinear's assistant, the state, a fresh conversation, stop */
  | { name: 'ask'; text: string }
  | { name: 'askState' }
  | { name: 'askReset' }
  | { name: 'askCancel' }
  /** the @ chat's saved conversations, newest first, and opening one again */
  | { name: 'askHistory'; reqId: number }
  | { name: 'askOpen'; id: string }
  /** y or n to something the @ chat's agent wants to do on GitHub */
  | { name: 'askConfirm'; id: string; yes: boolean }
  /** every Claude Code and Codex conversation on the daemon's disk, newest first — :sessions */
  | { name: 'diskSessions'; reqId: number }
  /** where each PR sits in the tracker's plan — :pulls' by-work layout */
  | { name: 'prWork'; reqId: number; prs: PrRef[]; fresh?: boolean }
  /** :pulls — your open PRs (read again when `refresh`), and an action on one */
  | { name: 'myPrs'; reqId: number; refresh: boolean; /** read these PRs before the rest — the rows on screen */ first?: string[] }
  | { name: 'prAction'; reqId: number; action: PrAction }
  /** edit, add or drop the comment anchored at a line (rewrites the document) */
  /** by: who wrote it, which decides whether it is signed (absent keeps it as it was) */
  | { name: 'editFinding'; id: string; file: string; line: number; comment: string; severity?: string; startLine?: number; by?: 'you' | 'agent'; nth?: number }
  /** every agent the daemon is running, for :agents and the creation popup */
  | { name: 'listAgents' }
  /** draft an issue from a description and file it (runs in the daemon) */
  /** scopeId absent: the drafting agent picks the team · priority absent: it judges that too */
  | { name: 'createIssue'; scopeId?: string; request: string; priority?: number }
  /** draft a project from a brief and create it (runs in the daemon) */
  | { name: 'createProject'; brief: ProjectBrief }
  /** cut a worktree and mint a session id, then hand them back to attach with */
  | { name: 'startPlanChat'; projectId: string }
  | { name: 'pollReviews' }
  /** rebuild the :todo list; agent:false keeps colinear's own order and spends nothing */
  | { name: 'refreshTodo'; agent: boolean }
  | { name: 'cancelTodo' }
  | { name: 'runJob'; id: string }
  | { name: 'cancelJob'; id: string }
  | { name: 'gcScan'; olderThanDays: number }
  /** say something to a task's agent without attaching */
  | { name: 'message'; id: string; text: string; wake?: boolean }
  /** change (text) or drop (text null) one message queued for a task's next session; was guards against the list moving */
  | { name: 'editQueued'; id: string; index: number; was: string; text: string | null }
  /** deliver a task's queued messages now: into its live session, or by starting one */
  | { name: 'sendQueued'; id: string }
  /** EXPERIMENTAL: operator message onto a coordination channel */
  | { name: 'channelPost'; channel: string; text: string }
  /** the daemon's own disk, for a client that isn't on the same machine */
  | { name: 'logTail'; bytes?: number }
  | { name: 'channelList' }
  | { name: 'channelHistory'; channel: string }
  | { name: 'gcRemove'; paths: string[] }
  /** store writes the UI makes directly (escalation flags, task edits, …) */
  | { name: 'change'; change: Change };

export type ClientMsg = { t: 'sync'; version: number } | { t: 'cmd'; cmd: Command };

export type ServerMsg =
  | { t: 'gc'; items: Array<{ path: string; kilobytes: number; label: string; reason: string; ageDays: number }> }
  /** one per worktree as it goes, so the UI can show progress rather than hang */
  | { t: 'gcProgress'; done: number; total: number; path: string; ok: boolean; finished: boolean }
  | { t: 'hello'; protocol: number; pid: number; cfg: Config; snapshot: Snapshot; ui: UiState; models?: ModelCatalog }
  /** what each runtime says it can run — on connect, and whenever the daemon asks again */
  | { t: 'models'; catalog: ModelCatalog }
  /** the config changed under the daemon (a repo imported): the client takes it as it is */
  | { t: 'config'; cfg: Config }
  | { t: 'delta'; delta: Delta }
  | { t: 'snapshot'; snapshot: Snapshot }
  | { t: 'toast'; text: string; kind: 'info' | 'ok' | 'err' }
  | { t: 'logTail'; text: string }
  | { t: 'agents'; list: AgentSession[] }
  | { t: 'reviewDiff'; id: string; diff: string; against?: DiffAgainst }
  | { t: 'taskDiff'; id: string; diff: string; against?: DiffAgainst }
  | { t: 'codeSearch'; id: string; reqId: number; result: CodeSearchResult }
  | { t: 'diskSessions'; reqId: number; list: DiskSession[] }
  | { t: 'prWork'; reqId: number; work: Record<string, PrWork | null>; error?: string }
  | { t: 'myPrs'; reqId: number; state: MyPrsState }
  /** :pulls' list changed: a step of a read landed */
  | { t: 'myPrsState'; state: MyPrsState }
  | { t: 'prAction'; reqId: number; ok: boolean; text: string }
  /** the @ chat changed: every client draws the same conversation */
  | { t: 'ask'; state: AskState }
  | { t: 'askHistory'; reqId: number; list: AskSummary[] }
  /** a daemon-side draft started; watch it in :agents by this id */
  | { t: 'creating'; agentId: string }
  /**
   * A design session is ready to be attached to. `fresh` decides the verb:
   * a new conversation is started under the id we minted (with `primer` as
   * its opening turn), an existing one is resumed.
   */
  | { t: 'planChatReady'; projectId: string; worktree: string; sessionId: string; fresh: boolean; primer?: string }
  | { t: 'channels'; list: Array<{ name: string; messages: number }> }
  | { t: 'channelHistory'; channel: string; messages: ChannelMessage[] }
  /** something the operator should see — raised by whoever has a screen */
  | { t: 'notify'; title: string; body: string; url?: string };

/** Newline-delimited JSON: one message per line, in both directions. */
export function encode(msg: ClientMsg | ServerMsg): string {
  return `${JSON.stringify(msg)}\n`;
}

/** Feed raw chunks in, get whole messages out. */
export function createDecoder<T>(onMessage: (msg: T) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim()) onMessage(JSON.parse(line) as T);
      nl = buffer.indexOf('\n');
    }
  };
}
