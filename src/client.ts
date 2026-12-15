import type { MyPrsState } from './core/myprs.js';
import type { PrAction } from './core/protocol.js';
import type { AskState, AskSummary } from './core/ask.js';
import type { DiskSession } from './core/disksessions.js';
import { setCatalog } from './core/modelcatalog.js';
import type { DiffAgainst } from './core/diff.js';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './core/config.js';
import { STATE_DIR, log } from './core/log.js';
import {
  createDecoder,
  encode,
  PROTOCOL_VERSION,
  SOCKET_PATH,
  type ClientMsg,
  type Command,
  type ServerMsg,
} from './core/protocol.js';
import type { ChannelMessage } from './core/channel.js';
import { store } from './core/store.js';
import { openTunnel } from './core/tunnel.js';
import type { AgentSession } from './core/sessions.js';
import type { ProjectBrief } from './core/newproject.js';
import type { CodeSearchResult, SearchMode } from './core/symbols.js';
import type { Config, Issue, PrRef, PrWork, RepoConfig, TaskEdits, UiState } from './core/types.js';

/**
 * What the views call. The daemon implements it for real; the client just
 * ships the call over the socket and lets the resulting deltas land.
 */
export interface DispatcherApi {
  enqueue(
    issues: Issue[],
    opts?: { instructions?: string; model?: string; repo?: RepoConfig; skipTriage?: boolean; manual?: boolean; importRepo?: string },
  ): void;
  cancel(id: string): boolean;
  resume(id: string): boolean;
  /** start a blocked task now, keeping its blockers as merge-order deps */
  force(id: string): boolean;
  /** rebase a conflicting PR onto its base */
  rebase(id: string): void;
  suspend(id: string): boolean;
  redispatch(id: string, repo: RepoConfig, opts?: { retriage?: boolean; skipTriage?: boolean }): boolean;
  pollPrs(): Promise<void>;
  applyEdits(id: string, edits: TaskEdits): void;
  setViewer(viewer: { id: string; displayName: string }): void;
  reloadConfig(): void;
  /** PR review flow — see Reviewer; nothing reaches GitHub until asked */
  startReview(id: string, opts?: { model?: string; instructions?: string }): void;
  /** put a PR on the review list by owner/repo#n or URL */
  adoptReview(spec: string): void;
  cancelReview(id: string): void;
  suspendReview(id: string): void;
  reviewChat(id: string, text: string): void;
  reloadReviewDoc(id: string): void;
  /** force: send it even if this review already went up at this head */
  postReview(id: string, force?: boolean): void;
  reviewVerdict(id: string, verdict: 'approve' | 'request-changes', force?: boolean): void;
  pollReviews(): void;
  /** rebuild :todo — with the ranking agent, or with colinear's scoring alone */
  refreshTodo(agent: boolean): void;
  cancelTodo(): void;
  /** :jobs — run one now, or stop the run in flight */
  runJob(id: string): void;
  cancelJob(id: string): void;
  /** project plans — the design doc drafted here, owned by the tracker */
  startPlan(projectId: string): void;
  planChat(projectId: string, text: string): void;
  reloadPlanDoc(projectId: string): void;
  publishPlan(projectId: string): void;
  approvePlan(projectId: string, drop: string[], dispatch: boolean): void;
  removePlan(projectId: string): void;
  postPlanUpdate(projectId: string): void;
  startPlanChat(projectId: string): void;
  listAgents(): void;
  /** expand: files widened to the whole file, or opened though the change does not touch them */
  reviewDiff(id: string, expand?: string[], against?: DiffAgainst): void;
  /** read a PR's description and per-file counts onto its review */
  prAbout(id: string): void;
  taskDiff(id: string, expand?: string[], against?: DiffAgainst): void;
  /** search the checkout behind a review or a task: `grep` a pattern, `refs` a symbol's call sites */
  codeSearch(id: string, mode: SearchMode, query: string): Promise<CodeSearchResult>;
  /** every Claude Code and Codex conversation on the daemon's disk — :sessions */
  diskSessions(): Promise<DiskSession[]>;
  /** where each PR sits in the tracker's plan, by PR id (null: linked to nothing); fresh skips the daemon's 15-minute hold */
  prWork(prs: PrRef[], fresh?: boolean): Promise<{ work: Record<string, PrWork | null>; error?: string }>;
  /** :pulls — your open PRs; `refresh` reads GitHub again */
  /** the held list now; `refresh` starts a read behind it, `first` (PR ids) read before the rest */
  myPrs(refresh: boolean, first?: string[]): Promise<MyPrsState>;
  /** every step of a :pulls read as it lands; returns an unsubscribe */
  onMyPrs(fn: (state: MyPrsState) => void): () => void;
  /** an action on one of your PRs: what happened, in a line */
  prAction(action: PrAction): Promise<{ ok: boolean; text: string }>;
  /** the @ chat */
  ask(text: string): void;
  askState(): void;
  askReset(): void;
  askCancel(): void;
  /** the @ chat's saved conversations, newest first */
  askHistory(): Promise<AskSummary[]>;
  askOpen(id: string): void;
  /** y or n to what the @ chat's agent wants to do on GitHub */
  askConfirm(id: string, yes: boolean): void;
  explainLines(
    id: string,
    file: string,
    startLine: number,
    endLine: number,
    opts?: { model?: string; instructions?: string },
  ): void;
  reviewTask(id: string): void;
  editTaskFinding(id: string, file: string, line: number, comment: string, severity?: string, startLine?: number, nth?: number): void;
  sendFindings(id: string): void;
  editFinding(
    id: string,
    file: string,
    line: number,
    comment: string,
    severity?: string,
    startLine?: number,
    by?: 'you' | 'agent',
    /** which finding on that line; -1 adds one beside them */
    nth?: number,
  ): void;
  /** scopeId / priority absent: the drafting agent decides */
  createIssue(scopeId: string | undefined, request: string, priority?: number): void;
  createProject(brief: ProjectBrief): void;
  gcScan(olderThanDays: number): void;
  /** submit answers to a pending question set (used by the $EDITOR path) */
  answer(id: string, answers: string[]): void;
  /** say something to a task's agent without attaching (live push, else queued);
      wake:false queues it instead of starting a session to read it */
  message(id: string, text: string, opts?: { wake?: boolean }): void;
  /** change (text) or drop (null) one queued message; `was` is the text the operator saw */
  editQueued(id: string, index: number, was: string, text: string | null): void;
  /** deliver a task's queued messages now */
  sendQueued(id: string): void;
  /** EXPERIMENTAL: operator message onto a coordination channel */
  channelPost(channel: string, text: string): void;
  /** ask the daemon for things that live on its disk (see onLogTail etc.) */
  requestLogTail(bytes?: number): void;
  requestChannels(): void;
  requestChannelHistory(channel: string): void;
  gcRemove(paths: string[]): void;
}

export interface GcItem {
  path: string;
  kilobytes: number;
  label: string;
  reason: string;
  ageDays: number;
}

export interface GcProgress {
  done: number;
  total: number;
  path: string;
  ok: boolean;
  finished: boolean;
}

/** A design session the daemon has prepared: where it lives, and how to enter it. */
export interface PlanChatReady {
  projectId: string;
  worktree: string;
  sessionId: string;
  /** true: start this id with `primer` · false: resume the existing conversation */
  fresh: boolean;
  primer?: string;
}

export interface Connection {
  cfg: Config;
  /** results of a gcScan; returns an unsubscribe */
  onGc(fn: (items: GcItem[]) => void): () => void;
  /** per-worktree progress while gcRemove runs; returns an unsubscribe */
  onGcProgress(fn: (p: GcProgress) => void): () => void;
  onPlanChatReady(fn: (r: PlanChatReady) => void): () => void;
  onAgents(fn: (list: AgentSession[]) => void): () => void;
  /** the @ chat's conversation, whenever it changes */
  onAsk(fn: (state: AskState) => void): () => void;
  onReviewDiff(fn: (id: string, diff: string, against?: DiffAgainst) => void): () => void;
  onTaskDiff(fn: (id: string, diff: string, against?: DiffAgainst) => void): () => void;
  onCreating(fn: (agentId: string) => void): () => void;
  /** daemon-side messages (edit results, etc.); returns an unsubscribe */
  onToast(fn: (text: string, kind: 'info' | 'ok' | 'err') => void): () => void;
  /** the daemon's log tail, in reply to requestLogTail */
  onLogTail(fn: (text: string) => void): () => void;
  /** channel list / one channel's history, in reply to the matching request */
  onChannels(fn: (list: Array<{ name: string; messages: number }>) => void): () => void;
  onChannelHistory(fn: (channel: string, messages: ChannelMessage[]) => void): () => void;
  /** something worth surfacing on whichever machine has a screen */
  onNotify(fn: (n: { title: string; body: string; url?: string }) => void): () => void;
  dispatcher: DispatcherApi;
  /** operator preferences as the daemon has them, at connect time */
  ui: UiState;
  /** persist one — the daemon owns the file; nothing here writes it locally */
  setUi(patch: Partial<UiState>): void;
  daemonPid: number;
  close(): void;
}

const daemonScript = () =>
  fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './index.tsx' : './index.js', import.meta.url));

/** Start a detached daemon that outlives this process (and this terminal). */
function spawnDaemon(): void {
  // execArgv carries the loader in dev (tsx), where the entry point is .tsx
  const child = spawn(process.execPath, [...process.execArgv, daemonScript(), 'daemon'], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  log(`spawned daemon pid ${child.pid}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whatever the daemon last refused to start over, if it said so recently. */
function recentFatal(): string {
  try {
    const lines = readFileSync(join(STATE_DIR, 'colinear.log'), 'utf8').trimEnd().split('\n');
    const last = lines.filter((l) => l.includes('fatal:')).at(-1);
    if (!last) return '';
    const [stamp] = last.split(' ');
    // only if it's from this attempt — an old failure would be a red herring
    if (Date.now() - Date.parse(stamp) > 60_000) return '';
    return `\n\n  ${last.slice(last.indexOf('fatal:') + 7).trim()}\n`;
  } catch {
    return '';
  }
}

function tryConnect(): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = connect(SOCKET_PATH);
    socket.once('connect', () => resolve(socket));
    socket.once('error', () => {
      socket.destroy();
      resolve(null);
    });
  });
}

/**
 * Attach to the daemon, starting one if it isn't up, and turn the local store
 * into a mirror of its state. Returns once the first snapshot has landed.
 */
export async function connectToDaemon(): Promise<Connection> {
  let socket = await tryConnect();
  // set when we opened the tunnel: it is ours to take down again
  let closeTunnel: (() => void) | undefined;
  if (!socket) {
    // A context whose daemon lives elsewhere must never get a local one
    // started under it: you'd end up with two daemons, or a local one holding
    // a socket the real work isn't behind.
    const remote = loadConfig({ requireKey: false }).remote;
    if (remote) {
      if (remote.forward) {
        // the socket is missing because nothing is forwarding it yet: open the
        // tunnel ourselves and try again
        const tunnel = await openTunnel(remote, SOCKET_PATH);
        if (tunnel) {
          socket = await tryConnect();
          if (socket) closeTunnel = tunnel.close;
        }
      }
      if (!socket) {
        throw new Error(
          `no daemon behind ${SOCKET_PATH}, and this context runs on ${remote.label}.\n` +
            (remote.forward
              ? `The tunnel did not come up — check ${join(STATE_DIR, 'colinear.log')}, and that ` +
                `\`ssh ${remote.ssh} 'coli daemon status'\` reports one running.`
              : 'Start it there (or open the tunnel) — colinear will not start a local one for a remote context.'),
        );
      }
    }
    // a socket file left by a killed daemon refuses connections forever
    if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);
    spawnDaemon();
    // 10s, not the 2s this used to allow: a cold daemon on a loaded machine
    // (or under tsx in dev) can take several seconds to reach listen(), and
    // failing there tells the operator colinear is broken when it is merely slow
    for (let i = 0; i < 100 && !socket; i++) {
      await sleep(100);
      socket = await tryConnect();
    }
  }
  if (!socket) {
    // the daemon we just spawned is detached with stdio ignored, so its own
    // reason for dying is only in the log — quote it rather than making the
    // operator go and find it
    throw new Error(
      `could not reach or start the colinear daemon (${SOCKET_PATH}).${recentFatal()}\n` +
        `Run \`coli daemon\` in the foreground for the full output, or check ${join(STATE_DIR, 'colinear.log')}.`,
    );
  }

  socket.setEncoding('utf8');
  socket.setNoDelay(true);
  const send = (msg: ClientMsg) => {
    socket?.write(encode(msg));
  };
  // returns void deliberately: these are called straight from effects and
  // handlers, and a stray return value gets mistaken for a cleanup function
  const command = (cmd: Command) => send({ t: 'cmd', cmd });

  const toastListeners = new Set<(text: string, kind: 'info' | 'ok' | 'err') => void>();
  const logListeners = new Set<(text: string) => void>();
  const channelListeners = new Set<(list: Array<{ name: string; messages: number }>) => void>();
  const historyListeners = new Set<(channel: string, messages: ChannelMessage[]) => void>();
  const notifyListeners = new Set<(n: { title: string; body: string; url?: string }) => void>();
  const gcListeners = new Set<(items: GcItem[]) => void>();
  const gcProgressListeners = new Set<(p: GcProgress) => void>();
  const planChatListeners = new Set<(r: PlanChatReady) => void>();
  const agentListeners = new Set<(list: AgentSession[]) => void>();
  const askListeners = new Set<(state: AskState) => void>();
  const myPrsListeners = new Set<(state: MyPrsState) => void>();
  const diffListeners = new Set<(id: string, diff: string, against?: DiffAgainst) => void>();
  const taskDiffListeners = new Set<(id: string, diff: string, against?: DiffAgainst) => void>();
  const creatingListeners = new Set<(agentId: string) => void>();
  /** code searches in flight, by the id their reply will carry */
  const searches = new Map<number, (result: CodeSearchResult) => void>();
  let nextSearch = 1;
  /** :sessions lists in flight, by request id */
  const sessionLists = new Map<number, (list: DiskSession[]) => void>();
  /** :pulls requests in flight */
  const prLists = new Map<number, (state: MyPrsState) => void>();
  const prActions = new Map<number, (r: { ok: boolean; text: string }) => void>();
  const prWorks = new Map<number, (r: { work: Record<string, PrWork | null>; error?: string }) => void>();
  /** @ chat history lists in flight */
  const histories = new Map<number, (list: AskSummary[]) => void>();

  /** the config the app was handed, kept so a `config` message can update it in place */
  let liveCfg: Config | undefined;
  return await new Promise<Connection>((resolve, reject) => {
    let ready = false;
    const decode = createDecoder<ServerMsg>((msg) => {
      if (msg.t === 'hello') {
        if (msg.protocol !== PROTOCOL_VERSION) {
          reject(
            new Error(
              `daemon speaks protocol ${msg.protocol}, this client speaks ${PROTOCOL_VERSION}. ` +
                'Restart it: coli daemon stop && coli',
            ),
          );
          return;
        }
        store.hydrate(msg.snapshot);
        if (msg.models) setCatalog(msg.models);
        store.attach(
          (change) => command({ name: 'change', change }),
          (id, answers) => command({ name: 'answer', id, answers }),
        );
        ready = true;
        liveCfg = msg.cfg;
        resolve({
          cfg: msg.cfg,
          ui: msg.ui,
          setUi: (patch) => command({ name: 'setUi', patch }),
          daemonPid: msg.pid,
          close: () => {
            socket?.destroy();
            // a forward we opened outlives the socket otherwise, leaving a
            // path that accepts connections with nothing behind it
            closeTunnel?.();
          },
          onToast: (fn) => {
            toastListeners.add(fn);
            return () => toastListeners.delete(fn);
          },
          onLogTail: (fn) => {
            logListeners.add(fn);
            return () => logListeners.delete(fn);
          },
          onChannels: (fn) => {
            channelListeners.add(fn);
            return () => channelListeners.delete(fn);
          },
          onChannelHistory: (fn) => {
            historyListeners.add(fn);
            return () => historyListeners.delete(fn);
          },
          onNotify: (fn) => {
            notifyListeners.add(fn);
            return () => notifyListeners.delete(fn);
          },
          onGc: (fn) => {
            gcListeners.add(fn);
            return () => gcListeners.delete(fn);
          },
          onPlanChatReady: (fn) => {
            planChatListeners.add(fn);
            return () => planChatListeners.delete(fn);
          },
          onAsk: (fn) => {
            askListeners.add(fn);
            return () => askListeners.delete(fn);
          },
          onAgents: (fn) => {
            agentListeners.add(fn);
            return () => agentListeners.delete(fn);
          },
          onReviewDiff: (fn) => {
            diffListeners.add(fn);
            return () => diffListeners.delete(fn);
          },
          onTaskDiff: (fn) => {
            taskDiffListeners.add(fn);
            return () => taskDiffListeners.delete(fn);
          },
          onCreating: (fn) => {
            creatingListeners.add(fn);
            return () => creatingListeners.delete(fn);
          },
          onGcProgress: (fn) => {
            gcProgressListeners.add(fn);
            return () => gcProgressListeners.delete(fn);
          },
          dispatcher: {
            enqueue: (issues, opts) => command({ name: 'enqueue', issues, opts }),
            cancel: (id) => (command({ name: 'cancel', id }), true),
            resume: (id) => (command({ name: 'resume', id }), true),
            force: (id) => (command({ name: 'force', id }), true),
            rebase: (id) => command({ name: 'rebase', id }),
            suspend: (id) => (command({ name: 'suspend', id }), true),
            redispatch: (id, repo, opts) => (command({ name: 'redispatch', id, repo, opts }), true),
            pollPrs: async () => {
              command({ name: 'pollPrs' });
            },
            applyEdits: (id, edits) => command({ name: 'applyEdits', id, edits }),
            setViewer: (viewer) => command({ name: 'setViewer', viewer }),
            reloadConfig: () => command({ name: 'reloadConfig' }),
            startReview: (id, opts) => command({ name: 'startReview', id, opts }),
            adoptReview: (spec) => command({ name: 'adoptReview', spec }),
            cancelReview: (id) => command({ name: 'cancelReview', id }),
            suspendReview: (id) => command({ name: 'suspendReview', id }),
            reviewChat: (id, text) => command({ name: 'reviewChat', id, text }),
            reloadReviewDoc: (id) => command({ name: 'reloadReviewDoc', id }),
            postReview: (id, force) => command({ name: 'postReview', id, force }),
            reviewVerdict: (id, verdict, force) => command({ name: 'reviewVerdict', id, verdict, force }),
            pollReviews: () => command({ name: 'pollReviews' }),
            refreshTodo: (agent) => command({ name: 'refreshTodo', agent }),
            cancelTodo: () => command({ name: 'cancelTodo' }),
            runJob: (id) => command({ name: 'runJob', id }),
            cancelJob: (id) => command({ name: 'cancelJob', id }),
          startPlan: (projectId) => command({ name: 'startPlan', projectId }),
          planChat: (projectId, text) => command({ name: 'planChat', projectId, text }),
          reloadPlanDoc: (projectId) => command({ name: 'reloadPlanDoc', projectId }),
          publishPlan: (projectId) => command({ name: 'publishPlan', projectId }),
          approvePlan: (projectId, drop, dispatch) => command({ name: 'approvePlan', projectId, drop, dispatch }),
          removePlan: (projectId) => command({ name: 'removePlan', projectId }),
          postPlanUpdate: (projectId) => command({ name: 'postPlanUpdate', projectId }),
          startPlanChat: (projectId) => command({ name: 'startPlanChat', projectId }),
          listAgents: () => command({ name: 'listAgents' }),
          reviewDiff: (id, expand, against) => command({ name: 'reviewDiff', id, expand, against }),
          prAbout: (id) => command({ name: 'prAbout', id }),
          taskDiff: (id, expand, against) => command({ name: 'taskDiff', id, expand, against }),
          ask: (text) => command({ name: 'ask', text }),
          askState: () => command({ name: 'askState' }),
          askReset: () => command({ name: 'askReset' }),
          askCancel: () => command({ name: 'askCancel' }),
          askOpen: (id) => command({ name: 'askOpen', id }),
          askConfirm: (id, yes) => command({ name: 'askConfirm', id, yes }),
          askHistory: () =>
            new Promise<AskSummary[]>((resolve) => {
              const reqId = nextSearch++;
              const timer = setTimeout(() => {
                histories.delete(reqId);
                resolve([]);
              }, 15_000);
              histories.set(reqId, (list) => {
                clearTimeout(timer);
                resolve(list);
              });
              command({ name: 'askHistory', reqId });
            }),
          onMyPrs: (fn) => {
            myPrsListeners.add(fn);
            return () => myPrsListeners.delete(fn);
          },
          myPrs: (refresh, first) =>
            new Promise<MyPrsState>((resolve) => {
              const reqId = nextSearch++;
              const timer = setTimeout(() => {
                prLists.delete(reqId);
                resolve({ prs: [], at: 0, loading: false, error: 'no answer from the daemon' });
              }, 120_000);
              prLists.set(reqId, (state) => {
                clearTimeout(timer);
                resolve(state);
              });
              command({ name: 'myPrs', reqId, refresh, first });
            }),
          prAction: (action) =>
            new Promise<{ ok: boolean; text: string }>((resolve) => {
              const reqId = nextSearch++;
              const timer = setTimeout(() => {
                prActions.delete(reqId);
                resolve({ ok: false, text: 'no answer from the daemon' });
              }, 120_000);
              prActions.set(reqId, (r) => {
                clearTimeout(timer);
                resolve(r);
              });
              command({ name: 'prAction', reqId, action });
            }),
          prWork: (prs, fresh) =>
            new Promise<{ work: Record<string, PrWork | null>; error?: string }>((resolve) => {
              const reqId = nextSearch++;
              const timer = setTimeout(() => {
                prWorks.delete(reqId);
                resolve({ work: {}, error: 'no answer from the daemon' });
              }, 120_000);
              prWorks.set(reqId, (r) => {
                clearTimeout(timer);
                resolve(r);
              });
              command({ name: 'prWork', reqId, prs, fresh });
            }),
          diskSessions: () =>
            new Promise<DiskSession[]>((resolve) => {
              const reqId = nextSearch++;
              const timer = setTimeout(() => {
                sessionLists.delete(reqId);
                resolve([]);
              }, 30_000);
              sessionLists.set(reqId, (list) => {
                clearTimeout(timer);
                resolve(list);
              });
              command({ name: 'diskSessions', reqId });
            }),
          codeSearch: (id, mode, query) =>
            new Promise<CodeSearchResult>((resolve) => {
              const reqId = nextSearch++;
              // a daemon that never answers (restarted mid-search) must not
              // leave the popup spinning for ever
              const timer = setTimeout(() => {
                searches.delete(reqId);
                resolve({ mode, query, hits: [], error: 'no answer from the daemon' });
              }, 30_000);
              searches.set(reqId, (result) => {
                clearTimeout(timer);
                resolve(result);
              });
              command({ name: 'codeSearch', id, reqId, mode, query });
            }),
          explainLines: (id, file, startLine, endLine, opts) =>
            command({ name: 'explainLines', id, file, startLine, endLine, opts }),
          reviewTask: (id) => command({ name: 'reviewTask', id }),
          editTaskFinding: (id, file, line, comment, severity, startLine, nth) =>
            command({ name: 'editTaskFinding', id, file, line, comment, severity, startLine, nth }),
          sendFindings: (id) => command({ name: 'sendFindings', id }),
          editFinding: (id, file, line, comment, severity, startLine, by, nth) =>
            command({ name: 'editFinding', id, file, line, comment, severity, startLine, by, nth }),
          createIssue: (scopeId, request, priority) => command({ name: 'createIssue', scopeId, request, priority }),
          createProject: (brief) => command({ name: 'createProject', brief }),
            gcScan: (olderThanDays) => command({ name: 'gcScan', olderThanDays }),
            answer: (id, answers) => command({ name: 'answer', id, answers }),
            message: (id, text, opts) => command({ name: 'message', id, text, wake: opts?.wake }),
            editQueued: (id, index, was, text) => command({ name: 'editQueued', id, index, was, text }),
            sendQueued: (id) => command({ name: 'sendQueued', id }),
            channelPost: (channel, text) => command({ name: 'channelPost', channel, text }),
            requestLogTail: (bytes) => command({ name: 'logTail', bytes }),
            requestChannels: () => command({ name: 'channelList' }),
            requestChannelHistory: (channel) => command({ name: 'channelHistory', channel }),
            gcRemove: (paths) => command({ name: 'gcRemove', paths }),
          },
        });
      } else if (msg.t === 'taskDiff') {
        for (const fn of taskDiffListeners) fn(msg.id, msg.diff, msg.against);
      } else if (msg.t === 'askHistory') {
        const done = histories.get(msg.reqId);
        histories.delete(msg.reqId);
        done?.(msg.list);
      } else if (msg.t === 'ask') {
        for (const fn of askListeners) fn(msg.state);
      } else if (msg.t === 'myPrsState') {
        for (const fn of myPrsListeners) fn(msg.state);
      } else if (msg.t === 'myPrs') {
        const done = prLists.get(msg.reqId);
        prLists.delete(msg.reqId);
        done?.(msg.state);
      } else if (msg.t === 'prAction') {
        const done = prActions.get(msg.reqId);
        prActions.delete(msg.reqId);
        done?.({ ok: msg.ok, text: msg.text });
      } else if (msg.t === 'prWork') {
        const done = prWorks.get(msg.reqId);
        prWorks.delete(msg.reqId);
        done?.({ work: msg.work, error: msg.error });
      } else if (msg.t === 'diskSessions') {
        const done = sessionLists.get(msg.reqId);
        sessionLists.delete(msg.reqId);
        done?.(msg.list);
      } else if (msg.t === 'codeSearch') {
        const done = searches.get(msg.reqId);
        searches.delete(msg.reqId);
        done?.(msg.result);
      } else if (msg.t === 'reviewDiff') {
        for (const fn of diffListeners) fn(msg.id, msg.diff, msg.against);
      } else if (msg.t === 'config') {
        // in place: the app holds this object, and every view reads it at render
        if (liveCfg) Object.assign(liveCfg, msg.cfg);
      } else if (msg.t === 'models') {
        setCatalog(msg.catalog);
      } else if (msg.t === 'agents') {
        for (const fn of agentListeners) fn(msg.list);
      } else if (msg.t === 'creating') {
        for (const fn of creatingListeners) fn(msg.agentId);
      } else if (msg.t === 'planChatReady') {
        for (const fn of planChatListeners) fn(msg);
      } else if (msg.t === 'gcProgress') {
        for (const fn of gcProgressListeners) fn(msg);
      } else if (msg.t === 'gc') {
        for (const fn of gcListeners) fn(msg.items);
      } else if (msg.t === 'toast') {
        for (const fn of toastListeners) fn(msg.text, msg.kind);
      } else if (msg.t === 'logTail') {
        for (const fn of logListeners) fn(msg.text);
      } else if (msg.t === 'channels') {
        for (const fn of channelListeners) fn(msg.list);
      } else if (msg.t === 'channelHistory') {
        for (const fn of historyListeners) fn(msg.channel, msg.messages);
      } else if (msg.t === 'notify') {
        for (const fn of notifyListeners) fn(msg);
      } else if (msg.t === 'snapshot') {
        store.hydrate(msg.snapshot);
      } else if (msg.t === 'delta') {
        // a rejected delta means we missed one — ask for the tail we're due
        if (!store.apply(msg.delta)) send({ t: 'sync', version: store.version });
      }
    });
    socket?.on('data', (chunk: string) => {
      try {
        decode(chunk);
      } catch (err) {
        log(`client: bad message from daemon: ${err}`);
      }
    });
    socket?.on('close', () => {
      closeTunnel?.();
      if (!ready) reject(new Error('daemon closed the connection during handshake'));
    });
    socket?.on('error', (err) => {
      if (!ready) reject(err);
      else log(`client socket error: ${err}`);
    });
  });
}
