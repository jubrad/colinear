import { createServer, type Socket } from 'node:net';
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './core/config.js';
import { channels } from './core/channel.js';
import { isDemo, seedDemoBoard, seedDemoIssues } from './core/demo.js';
import { Dispatcher } from './core/dispatcher.js';
import { STATE_DIR, log } from './core/log.js';
import { onNotifyForward } from './core/notify.js';
import { getUiState, loadState, setUiState, startPersistence } from './core/persist.js';
import { startPrPolling } from './core/prs.js';
import { Reviewer } from './core/reviewer.js';
import { PlanManager } from './core/projectplan.js';
import { providerFor } from './core/provider.js';
import type { Project, RepoConfig, ReviewHandoff, ReviewHandoffRound, Severity } from './core/types.js';
import { importRepo } from './core/repoimport.js';
import { actionable, sweepTaskReviews } from './core/taskreview.js';
import { authorSessions, findingsText, handoffPlan, sendToSession, sessionTag, withRound } from './core/prhandoff.js';
import { HunkClassifier, prDiff } from './core/classify.js';
import { aboutPr, adoptReview, fetchPrDetails, notConfigured, pollReviewRequests, startReviewPolling } from './core/reviews.js';
import {
  createDecoder,
  encode,
  PROTOCOL_VERSION,
  SOCKET_PATH,
  type ClientMsg,
  type Command,
  type PrAction,
  type ServerMsg,
} from './core/protocol.js';
import { findReclaimable, removeWorktree } from './core/gc.js';
import * as selfreview from './core/selfreview.js';
import { searchCode } from './core/codesearch.js';
import type { CodeSearchResult } from './core/symbols.js';
import { createIssueFromPrompt } from './core/newissue.js';
import { createProjectFromPrompt } from './core/newproject.js';
import { listSessions, updateSession } from './core/sessions.js';
import { scanDiskSessions } from './core/disksessions.js';
import { PrSessionIndex, type PrSession } from './core/prsessions.js';
import { store } from './core/store.js';
import { TodoManager } from './core/todolist.js';
import { JobRunner } from './core/jobs.js';
import { AskChat } from './core/ask.js';
import type { ReviewMenuAction } from './core/reviewmenu.js';
import { prWork } from './core/prwork.js';
import { addressText, markReady, mergePr, mergeWhenReady, MyPrs, type PrExchange, replyToComment, taskForPr } from './core/myprs.js';
import { agentNamed, knownAgents } from './core/agent.js';
import { CATALOG_REFRESH_MS, getCatalog, loadCatalog, refreshCatalog, saveCatalog } from './core/modelcatalog.js';

/** Liveness marker so `coli daemon status|stop` doesn't need the socket. */
/** The tail of this daemon's log, for a client that can't read its disk. */
function readLogTail(bytes: number): string {
  try {
    const file = join(STATE_DIR, 'colinear.log');
    const { size } = statSync(file);
    const start = Math.max(0, size - bytes);
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(bytes, size));
      const read = readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.subarray(0, read).toString('utf8');
      return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return `could not read the daemon log: ${err}`;
  }
}

export const PID_PATH = join(STATE_DIR, 'coli.pid');

/** Rounds kept on a review, and how much of an agent's answer each keeps: a conversation, not a transcript. */

/**
 * The backend half: owns the dispatcher, the store, persistence, PR polling
 * and the Linear sweeps. Clients attach over a unix socket, hydrate from a
 * snapshot and follow the delta stream, so a TUI can come and go (or crash)
 * without touching a running agent.
 */

export async function runDaemon(): Promise<void> {
  const cfg = loadConfig();
  const dispatcher = new Dispatcher(cfg);
  const reviewer = new Reviewer(cfg);
  // every PR asked of you, sorted into tiers and groups by a cheap model before you open it
  const classifier = new HunkClassifier(cfg);
  const plans = new PlanManager(cfg, {
    enqueue: (issues) => dispatcher.enqueue(issues),
    message: (id, text) => dispatcher.message(id, text),
    cancel: (id) => dispatcher.cancel(id),
  });
  const todo = new TodoManager(cfg);
  const jobs = new JobRunner(cfg, reviewer);
  /** :pulls — your open PRs, read while someone is looking */
  const myPrs = new MyPrs();
  /**
   * What a PR workspace's `p` and `m` menu picks do (core/reviewmenu.ts),
   * said back as a line: posting and verdicts through the reviewer, merging
   * through the gh calls :pulls makes. The TUI's keys reach the same calls by
   * their own commands; the @ chat's agent comes through here, and hears what
   * actually happened.
   */
  const runReviewMenu = async (id: string, action: ReviewMenuAction): Promise<string> => {
    if (isDemo(cfg)) throw new Error('the demo reaches no GitHub');
    const before = store.getReview(id);
    if (!before) throw new Error(`${id} is not on the review list`);
    const label = `${before.repository}#${before.number}`;
    if (action.kind === 'merge' || action.kind === 'auto-merge') return mergeAction(before.repository, before.number, action.kind === 'merge' ? 'merge' : action.enable);
    const force = { force: action.force };
    const outcome = action.kind === 'post' ? await reviewer.post(id, 'COMMENT', force) : await reviewer.verdict(id, action.kind, force);
    if (outcome && !outcome.sent) {
      return `${label}: that was already sent at its current head — nothing sent (${outcome.url}). Pass force to send it again.`;
    }
    // the reviewer keeps what happened on the review, not in a return value
    const after = store.getReview(id);
    if (after?.error) throw new Error(after.error);
    const done = after && (after.posted?.at !== before.posted?.at || (after.status !== before.status && ['approved', 'changes_requested', 'commented'].includes(after.status)));
    if (!done) throw new Error('GitHub did not take it — :reviews has the details');
    const what = action.kind === 'approve' ? 'approved' : action.kind === 'request-changes' ? 'requested changes on' : 'posted the review of';
    return `${what} ${label}${after.posted?.url ? ` — ${after.posted.url}` : ''}`;
  };
  /** `m m` / `m w`, from :pulls, a PR's workspace or the @ chat: the gh call, and the rows that show it at once */
  const mergeAction = async (repository: string, number: number, how: 'merge' | boolean): Promise<string> => {
    const id = `${repository}#${number}`;
    if (how === 'merge') {
      const method = await mergePr(repository, number);
      myPrs.patch(id, null);
      return `merged ${id} (${method})`;
    }
    const said = await mergeWhenReady(repository, number, how);
    myPrs.patch(id, { autoMerge: how || undefined });
    return said;
  };
  /** the @ chat: one conversation with an agent that can run colinear — its reviews start the way `r` does */
  const ask = new AskChat(cfg, (id, opts) => startReview(id, opts), {
    run: async (id, action) => {
      const said = await runReviewMenu(id, action);
      const r = store.getReview(id);
      if (r && (action.kind === 'merge' || action.kind === 'auto-merge')) {
        void myPrs.refresh([`${r.repository}#${r.number}`]);
        void pollReviewRequests(cfg);
      }
      return said;
    },
    runJob: (id) => void jobs.run(id, 'manual'),
    notify: (text) => broadcast({ t: 'toast', text, kind: 'info' }),
  });
  /** which sessions on disk are behind which PR — read whole, so kept and only re-read when a transcript changes */
  const prSessions = new PrSessionIndex();
  /** colinear's own headless sessions say what they were for */
  const sessionLabels = (): Map<string, string> => {
    const label = new Map<string, string>();
    for (const t of store.list()) {
      if (t.sessionId) label.set(t.sessionId, t.issue.identifier);
      for (const h of t.sessionHistory ?? []) label.set(h.sessionId, t.issue.identifier);
    }
    for (const r of store.listReviews()) if (r.sessionId) label.set(r.sessionId, `${r.repository}#${r.number}`);
    for (const s of listSessions()) if (s.sessionId) label.set(s.sessionId, s.label);
    return label;
  };
  /** the sessions that are colinear's own reviews: a review's record, or an agent running as one */
  const reviewSessionIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const r of store.listReviews()) if (r.sessionId) ids.add(r.sessionId);
    for (const s of listSessions()) if (s.kind === 'review' && s.sessionId) ids.add(s.sessionId);
    return ids;
  };
  myPrs.withSessions = async (prs) => {
    await prSessions.refresh();
    const label = sessionLabels();
    const reviews = reviewSessionIds();
    return Promise.all(prs.map(async (p) => ({ ...p, sessions: await prSessions.sessionsFor(p, (id) => label.get(id), (id) => reviews.has(id)) })));
  };

  loadState(cfg);
  reviewer.resumeWatching(); // reviews restored from disk keep their live doc
  plans.resumeWatching();
  const stopPersistence = startPersistence();

  // demo mode fabricates a board and never reaches the network: polling would
  // ask `gh` about PRs that don't exist and wipe the fiction
  if (isDemo(cfg)) {
    seedDemoBoard(cfg);
    void seedDemoIssues(cfg).catch((err) => log(`demo seed: ${err}`));
    log('demo mode: fabricated board, scripted agents, no network');
  }
  const stopPrPolling = isDemo(cfg) ? () => {} : startPrPolling(cfg, dispatcher);
  const stopReviewPolling = isDemo(cfg)
    ? () => {}
    : startReviewPolling(
        cfg,
        async () => {
          // a poll is what discovers a PR is merged or taken, so cleanup follows it
          await reviewer.cleanupStale();
          // and what brings in a task's PR and moves its head: the loop that
          // reviews it and hands the findings back to its agent rides on it
          sweepTaskReviews(cfg, {
            startReview: (id, round) => void reviewer.start(id, undefined, round),
            revise: (taskId, text, onReply) => dispatcher.revise(taskId, text, onReply),
          });
          classifier.sweep();
        },
        cfg.reviewPollSeconds * 1000,
      );
  // Planned projects are checked for outside design edits on their own clock.
  // It used to ride the review poll, but its debounce waits for one quiet
  // sweep, and a sweep a minute is too short a quiet for someone mid-edit.
  if (!isDemo(cfg)) {
    setInterval(() => void plans.sweepDocChanges().catch((err) => log(`plan sweep: ${err}`)), 300_000).unref();
  }

  const clients = new Set<Socket>();
  const broadcast = (msg: ServerMsg) => {
    const line = encode(msg);
    for (const socket of clients) socket.write(line);
  };

  dispatcher.onToast = (text, kind) => broadcast({ t: 'toast', text, kind });
  reviewer.onToast = (text, kind) => broadcast({ t: 'toast', text, kind });
  plans.onToast = (text, kind) => broadcast({ t: 'toast', text, kind });
  todo.onToast = (text, kind) => broadcast({ t: 'toast', text, kind });
  todo.startClock();
  jobs.onToast = (text, kind) => broadcast({ t: 'toast', text, kind });
  ask.onChange = (state) => broadcast({ t: 'ask', state });
  // :pulls fills in as its read goes: the PRs on screen, then each page of the search
  myPrs.onChange = (state) => broadcast({ t: 'myPrsState', state });
  // demo mode reaches no network, and a scheduled job would
  if (!isDemo(cfg)) jobs.startClock();

  // the models each runtime can run, asked of the runtimes themselves: on
  // start (the saved answer is offered meanwhile) and daily after. A model
  // that shipped this week is in the pickers by tomorrow with no upgrade.
  const catalogPath = join(STATE_DIR, 'models.json');
  loadCatalog(catalogPath);
  const askModels = async () => {
    const runtimes = knownAgents().map((name) => {
      const backend = agentNamed(cfg, name);
      return { name, discover: backend.discoverModels?.bind(backend) };
    });
    const { catalog, failed } = await refreshCatalog(runtimes);
    saveCatalog(catalogPath);
    broadcast({ t: 'models', catalog });
    log(`models: ${Object.entries(catalog).map(([n, c]) => `${n} ${c.models.length}`).join(', ') || 'none'}${failed.length ? ` (no answer: ${failed.join(', ')})` : ''}`);
  };
  if (!isDemo(cfg)) {
    setTimeout(() => void askModels(), 5_000).unref();
    setInterval(() => void askModels(), CATALOG_REFRESH_MS).unref();
  }

  // every store mutation fans out to attached clients as a delta
  let sent = store.version;
  store.subscribe(() => {
    const deltas = store.since(sent);
    if (!deltas) {
      // a client can't be that far behind mid-session, but if the log wrapped
      // between notifications, resync everyone rather than skip changes
      broadcast({ t: 'snapshot', snapshot: store.snapshot() });
      sent = store.version;
      return;
    }
    for (const delta of deltas) broadcast({ t: 'delta', delta });
    sent = store.version;
  });

  /** `reply` answers just the client that asked; `broadcast` tells everyone. */
  const run = (cmd: Command, reply: (msg: ServerMsg) => void) => {
    switch (cmd.name) {
      case 'enqueue': {
        const { importRepo: slug, ...opts } = cmd.opts ?? {};
        if (!slug) {
          dispatcher.enqueue(cmd.issues, cmd.opts);
          break;
        }
        // "clone from GitHub" in custom dispatch: the repo first, then the work in it
        void importAndReport(slug).then((repo) => {
          if (repo) dispatcher.enqueue(cmd.issues, { ...opts, repo });
        });
        break;
      }
      case 'cancel':
        dispatcher.cancel(cmd.id);
        break;
      case 'resume':
        dispatcher.resume(cmd.id);
        break;
      case 'force':
        dispatcher.force(cmd.id);
        break;
      case 'rebase':
        dispatcher.rebase(cmd.id);
        break;
      case 'suspend':
        dispatcher.suspend(cmd.id);
        break;
      case 'redispatch':
        dispatcher.redispatch(cmd.id, cmd.repo, cmd.opts);
        break;
      case 'answer': {
        // the callback lives here; the client only ever sends the text.
        // reviews are keyed "owner/repo#n", tasks by Linear id — no overlap
        const pending = store.get(cmd.id)?.question ?? store.getReview(cmd.id)?.question;
        pending?.answer(cmd.answers);
        break;
      }
      case 'applyEdits':
        void dispatcher.applyEdits(cmd.id, cmd.edits);
        break;
      case 'pollPrs':
        if (!isDemo(cfg)) void dispatcher.pollPrs();
        break;
      // no broadcast: this is one operator's preference, and the 10s
      // persistence heartbeat is what puts it on disk
      case 'setUi':
        setUiState(cmd.patch);
        break;
      case 'setViewer':
        dispatcher.setViewer(cmd.viewer);
        break;
      case 'reloadConfig':
        Object.assign(cfg, loadConfig());
        todo.startClock(); // refreshMinutes may have changed
        log('config reloaded');
        break;
      case 'change':
        store.applyChange(cmd.change);
        break;
      case 'adoptReview':
        void adoptReview(cfg, cmd.spec)
          .then((r) => broadcast({ t: 'toast', text: `${r.repository}#${r.number} added to reviews`, kind: 'ok' }))
          .catch((err: unknown) =>
            broadcast({ t: 'toast', text: String((err as Error)?.message ?? err).slice(0, 160), kind: 'err' }),
          );
        break;
      case 'startReview':
        void startReview(cmd.id, cmd.opts);
        break;
      case 'cancelReview':
        reviewer.cancel(cmd.id);
        break;
      case 'suspendReview':
        reviewer.suspend(cmd.id);
        break;
      case 'reviewChat':
        void reviewer.chat(cmd.id, cmd.text);
        break;
      case 'reloadReviewDoc':
        reviewer.reloadDoc(cmd.id);
        break;
      case 'postReview':
        void reviewer.post(cmd.id, 'COMMENT', { force: cmd.force });
        break;
      case 'reviewVerdict':
        void reviewer.verdict(cmd.id, cmd.verdict, { force: cmd.force });
        break;
      case 'pollReviews':
        if (!isDemo(cfg)) void pollReviewRequests(cfg);
        break;
      case 'refreshTodo':
        void todo.refresh({ agent: cmd.agent, origin: cmd.agent ? 'you pressed r in :todo' : "colinear's own order, no agent" });
        break;
      case 'runJob':
        void jobs.run(cmd.id, 'manual');
        break;
      case 'cancelJob':
        jobs.cancel(cmd.id);
        break;
      case 'cancelTodo':
        todo.cancel();
        break;
      case 'startPlan':
        void withProject(cmd.projectId, (project) => plans.start(project));
        break;
      case 'planChat':
        void plans.chat(cmd.projectId, cmd.text);
        break;
      case 'reloadPlanDoc':
        plans.reloadDraft(cmd.projectId);
        break;
      case 'publishPlan':
        void plans.publish(cmd.projectId);
        break;
      case 'approvePlan':
        void plans.approve(cmd.projectId, { drop: cmd.drop, dispatch: cmd.dispatch });
        break;
      case 'removePlan':
        plans.remove(cmd.projectId);
        break;
      case 'postPlanUpdate':
        void plans.postUpdate(cmd.projectId);
        break;
      case 'startPlanChat': {
        // the reply goes to the client that asked, once the worktree exists:
        // it is the one about to hand its terminal to claude
        const projectId = cmd.projectId;
        void withProject(projectId, async (project) => {
          // startChat decides fresh-vs-resume by looking for the transcript,
          // not by whether an id was once stored
          const ready = await plans.startChat(project);
          if (!ready) return;
          reply({
            t: 'planChatReady',
            projectId,
            worktree: ready.worktree,
            sessionId: ready.sessionId,
            fresh: ready.fresh,
            primer: ready.fresh ? await plans.chatPrimer(projectId) : undefined,
          });
        });
        break;
      }
      case 'message':
        dispatcher.message(cmd.id, cmd.text, { wake: cmd.wake });
        break;
      case 'editQueued':
        dispatcher.editQueued(cmd.id, cmd.index, cmd.was, cmd.text);
        break;
      case 'sendQueued':
        dispatcher.sendQueued(cmd.id);
        break;
      case 'explainLines': {
        // reviews are keyed "owner/repo#n" and tasks by tracker id, so which
        // one this is needs no extra flag — the same trick `answer` uses
        const at = { file: cmd.file, startLine: cmd.startLine, endLine: cmd.endLine };
        const task = store.get(cmd.id);
        if (task) void selfreview.explainLines(cfg, task, at, cmd.opts);
        else if (store.getReview(cmd.id)) void reviewer.explainLines(cmd.id, at, cmd.opts);
        break;
      }
      case 'taskDiff': {
        const task = store.get(cmd.id);
        if (task) {
          void selfreview
            .taskDiff(cfg, task, cmd.expand, cmd.against)
            .then((diff) => reply({ t: 'taskDiff', id: cmd.id, diff, against: cmd.against }));
        }
        break;
      }
      case 'reviewTask': {
        const task = store.get(cmd.id);
        // only on an open draft PR: the work is committed and the agent is
        // idle, so the diff being read is the diff that exists
        if (task?.status === 'pr_open') void selfreview.reviewTask(cfg, task);
        break;
      }
      case 'editTaskFinding': {
        const task = store.get(cmd.id);
        if (task) {
          selfreview.editFinding(
            task,
            { file: cmd.file, line: cmd.line, startLine: cmd.startLine },
            cmd.comment,
            cmd.severity as Severity | undefined,
            cmd.nth,
          );
        }
        break;
      }
      case 'sendFindings': {
        const task = store.get(cmd.id);
        const handed = task && selfreview.handBack(task);
        if (!task || !handed) {
          broadcast({ t: 'toast', text: 'nothing to hand back — no findings to act on', kind: 'err' });
          break;
        }
        // where the branch is now, before the agent starts answering: `:diff`'s
        // "since" is what it commits after this point. A rev-parse is done long
        // before a session that has to start, read and edit gets to a commit
        void selfreview.markHandBack(task);
        // maintenance, not a wake: waking would set the task back to `queued`
        // and drop it out of PR Open, which is not what happened
        if (!dispatcher.revise(task.issue.id, handed.text)) {
          broadcast({ t: 'toast', text: `${task.issue.identifier}: not idle on an open PR — nothing sent`, kind: 'err' });
          break;
        }
        broadcast({
          t: 'toast',
          text: `${task.issue.identifier}: ${handed.count} comment${handed.count === 1 ? '' : 's'} handed to the agent`,
          kind: 'ok',
        });
        break;
      }
      case 'prAbout': {
        // the workspace opened: what the author wrote, and the files, without a checkout
        const r = store.getReview(cmd.id);
        if (r && !isDemo(cfg)) {
          // opened: its hunks go to the front of the classifier's line
          classifier.request(cmd.id);
          void fetchPrDetails(r)
            .then((d) => store.updateReview(cmd.id, aboutPr(d)))
            .catch((err: unknown) => log(`prAbout ${cmd.id}: ${String((err as { stderr?: string })?.stderr ?? err).trim().slice(0, 200)}`));
        }
        break;
      }
      case 'reviewDiff':
        // a PR in a repo you have not got is cloned first, as reviewing it does
        void (async () => {
          const r = store.getReview(cmd.id);
          // a preview with no checkout reads GitHub's diff, rather than cut a checkout to show a list
          if (cmd.against === 'github') return r && !isDemo(cfg) ? prDiff(r) : '';
          if (r && !r.repo && !isDemo(cfg)) await importAndReport(r.repository);
          return reviewer.diff(cmd.id, cmd.expand, cmd.against);
        })()
          .catch(() => '')
          .then((diff) => reply({ t: 'reviewDiff', id: cmd.id, diff, against: cmd.against }));
        break;
      case 'codeSearch': {
        // the checkout the diff came from: a task's own, or the review's
        const worktree = store.get(cmd.id)?.worktree ?? store.getReview(cmd.id)?.worktree;
        const answer = (result: CodeSearchResult) => reply({ t: 'codeSearch', id: cmd.id, reqId: cmd.reqId, result });
        if (isDemo(cfg)) answer({ mode: cmd.mode, query: cmd.query, hits: [], error: 'the demo has no checkout to search' });
        else if (!worktree || !existsSync(worktree)) answer({ mode: cmd.mode, query: cmd.query, hits: [], error: 'no checkout yet — r reads the PR first' });
        else void searchCode(worktree, cmd.mode, cmd.query).then(answer);
        break;
      }
      case 'editFinding':
        reviewer.editFinding(
          cmd.id,
          { file: cmd.file, line: cmd.line, startLine: cmd.startLine },
          cmd.comment,
          cmd.severity as Severity | undefined,
          cmd.by === 'you' || cmd.by === 'agent' ? cmd.by : undefined,
          cmd.nth,
        );
        break;
      case 'ask':
        if (isDemo(cfg)) reply({ t: 'toast', text: 'the demo has no assistant to ask', kind: 'info' });
        else ask.send(cmd.text);
        break;
      case 'askState':
        reply({ t: 'ask', state: ask.get() });
        break;
      case 'askReset':
        ask.reset();
        break;
      case 'askCancel':
        ask.cancel();
        break;
      case 'askHistory':
        reply({ t: 'askHistory', reqId: cmd.reqId, list: ask.history() });
        break;
      case 'askConfirm':
        ask.confirm(cmd.id, cmd.yes);
        break;
      case 'askOpen':
        if (!ask.open(cmd.id)) reply({ t: 'toast', text: 'that conversation is gone', kind: 'err' });
        break;
      case 'myPrs': {
        const answer = () => reply({ t: 'myPrs', reqId: cmd.reqId, state: myPrs.get() });
        if (isDemo(cfg)) {
          reply({ t: 'myPrs', reqId: cmd.reqId, state: { prs: [], at: Date.now(), loading: false } });
          break;
        }
        // the held list, at once — cached on disk, so even a fresh daemon has one.
        // A read starts behind it, the PRs on screen first, and every step of it
        // reaches the view as a myPrsState broadcast
        answer();
        if (cmd.refresh || !myPrs.get().at) void myPrs.refresh(cmd.first ?? []);
        break;
      }
      case 'prAction': {
        const a = cmd.action;
        const done = (ok: boolean, text: string) => reply({ t: 'prAction', reqId: cmd.reqId, ok, text });
        const label = `${a.repository}#${a.number}`;
        const run = async (): Promise<string> => {
          if (a.kind === 'reply') {
            await replyToComment(a.repository, a.number, a.commentId, a.body);
            return `replied on ${label}`;
          }
          // each shows on its row the moment GitHub says yes, not after the next read
          const id = `${a.repository}#${a.number}`;
          if (a.kind === 'ready') {
            await markReady(a.repository, a.number);
            myPrs.patch(id, { isDraft: false });
            return `${label} is ready for review`;
          }
          if (a.kind === 'merge') return mergeAction(a.repository, a.number, 'merge');
          if (a.kind === 'auto-merge') return mergeAction(a.repository, a.number, a.enable);
          if (a.kind === 'message') return messageSession(a);
          if (a.kind === 'reviewToAgent') return reviewToAgent(a);
          if (a.kind === 'review') {
            const pr = myPrs.get().prs.find((p) => p.repository === a.repository && p.number === a.number);
            const review = await adoptReview(cfg, pr?.url ?? `${a.repository}#${a.number}`);
            if (['reviewing', 'queued', 'posting'].includes(review.status)) return `${label} is already being reviewed — :reviews has it`;
            void startReview(review.id);
            return `${review.posted ? 're-reviewing' : 'pre-reviewing'} ${label} — :reviews has it, to edit and post`;
          }
          // address: the open feedback, to the agent of the task that opened it
          const pr = myPrs.get().prs.find((p) => p.repository === a.repository && p.number === a.number);
          if (!pr) throw new Error(`${label} is not in the list — u reads it again`);
          const task = taskForPr(pr);
          if (!task) throw new Error(`no colinear task opened ${label}`);
          const text = addressText(pr);
          if (dispatcher.revise(task.issue.id, text)) return `${task.issue.identifier}: its agent is working through the open feedback`;
          dispatcher.message(task.issue.id, text, { wake: true });
          return `${task.issue.identifier}: the open feedback is queued for its agent`;
        };
        if (isDemo(cfg)) {
          done(false, 'the demo reaches no GitHub');
          break;
        }
        void run()
          .then((text) => {
            done(true, text);
            // that PR first: a read of the rows on screen is seconds, the whole list fifteen
            void myPrs.refresh([`${a.repository}#${a.number}`]);
            // the same PR may be on :reviews, which shows merge when ready too
            if (a.kind === 'auto-merge' || a.kind === 'merge') void pollReviewRequests(cfg);
          })
          .catch((err: unknown) => done(false, String((err as { stderr?: string })?.stderr ?? (err as Error)?.message ?? err).trim().slice(0, 200)));
        break;
      }
      case 'prWork': {
        if (isDemo(cfg)) {
          reply({ t: 'prWork', reqId: cmd.reqId, work: {} });
          break;
        }
        void prWork(cfg, cmd.prs, cmd.fresh).then(({ work, error }) => reply({ t: 'prWork', reqId: cmd.reqId, work, error }));
        break;
      }
      case 'diskSessions': {
        const label = sessionLabels();
        const list = isDemo(cfg) ? [] : scanDiskSessions().map((s) => ({ ...s, label: label.get(s.id) }));
        reply({ t: 'diskSessions', reqId: cmd.reqId, list });
        break;
      }
      case 'listAgents':
        reply({ t: 'agents', list: listSessions() });
        break;
      case 'createIssue': {
        // Drafting runs here rather than in the TUI, so it survives `esc`, a
        // reload, and the terminal closing — and shows up in :agents like
        // every other agent. The client watches it there.
        let agentId: string | undefined;
        void (async () => {
          try {
            const issue = await createIssueFromPrompt(
              cfg,
              { scopeId: cmd.scopeId, request: cmd.request, priority: cmd.priority },
              undefined,
              (id) => {
                agentId = id;
                reply({ t: 'creating', agentId: id });
              },
            );
            // say where it went when the agent was the one who chose
            const where = !cmd.scopeId && issue.team ? ` in ${issue.team}` : '';
            if (agentId) updateSession(agentId, { result: { ok: true, summary: `created ${issue.identifier}${where}` } });
            broadcast({ t: 'toast', text: `created ${issue.identifier}${where}`, kind: 'ok' });
          } catch (err) {
            if (agentId) updateSession(agentId, { result: { ok: false, summary: String(err).slice(0, 160) } });
            broadcast({ t: 'toast', text: `issue creation failed: ${String(err).slice(0, 80)}`, kind: 'err' });
          }
        })();
        break;
      }
      case 'createProject': {
        let agentId: string | undefined;
        void (async () => {
          try {
            const project = await createProjectFromPrompt(cfg, cmd.brief, undefined, (id) => {
              agentId = id;
              reply({ t: 'creating', agentId: id });
            });
            if (agentId) {
              updateSession(agentId, { result: { ok: true, summary: `created "${project.name}"`, url: project.url } });
            }
            broadcast({ t: 'toast', text: `created ${project.name}`, kind: 'ok' });
          } catch (err) {
            if (agentId) updateSession(agentId, { result: { ok: false, summary: String(err).slice(0, 160) } });
            broadcast({ t: 'toast', text: `project creation failed: ${String(err).slice(0, 80)}`, kind: 'err' });
          }
        })();
        break;
      }
      case 'logTail':
        reply({ t: 'logTail', text: readLogTail(cmd.bytes ?? 512 * 1024) });
        break;
      case 'channelList':
        reply({
          t: 'channels',
          list: channels.channels().map((name) => ({ name, messages: channels.history(name).length })),
        });
        break;
      case 'channelHistory':
        reply({ t: 'channelHistory', channel: cmd.channel, messages: channels.history(cmd.channel) });
        break;
      case 'channelPost':
        dispatcher.channelPost(cmd.channel, cmd.text);
        break;
      case 'gcScan':
        void findReclaimable(cfg, store.list(), store.listReviews(), store.listPlans(), cmd.olderThanDays).then((items) =>
          broadcast({
            t: 'gc',
            items: items.map(({ path, kilobytes, label, reason, ageDays }) => ({
              path,
              kilobytes,
              label,
              reason,
              ageDays,
            })),
          }),
        );
        break;
      case 'gcRemove':
        void (async () => {
          // re-check what's reclaimable, but skip du: the sizes came with the
          // scan, and du over a 60G checkout is most of the wait
          const safe = await findReclaimable(cfg, store.list(), store.listReviews(), store.listPlans(), 0, { sizes: false });
          const targets = safe.filter((i) => cmd.paths.includes(i.path));
          let failed = 0;
          for (const [index, item] of targets.entries()) {
            broadcast({ t: 'gcProgress', done: index, total: targets.length, path: item.path, ok: true, finished: false });
            const ok = await removeWorktree(item).then(
              () => true,
              (err) => {
                log(`gc: ${item.path}: ${err}`);
                failed++;
                return false;
              },
            );
            if (ok) {
              // the pointer died with the directory; don't leave a dead path
              for (const task of store.list()) {
                if (task.worktree === item.path) store.update(task.issue.id, { worktree: undefined });
              }
              for (const review of store.listReviews()) {
                if (review.worktree === item.path) store.updateReview(review.id, { worktree: undefined });
              }
            }
            broadcast({ t: 'gcProgress', done: index + 1, total: targets.length, path: item.path, ok, finished: false });
          }
          broadcast({ t: 'gcProgress', done: targets.length, total: targets.length, path: '', ok: !failed, finished: true });
          broadcast({
            t: 'toast',
            text: failed
              ? `removed ${targets.length - failed} of ${targets.length} — ${failed} failed, see the log`
              : `removed ${targets.length} worktrees`,
            kind: failed ? 'err' : 'ok',
          });
        })();
        break;
      default: {
        // A command this daemon has never heard of means the frontend is newer
        // than the backend — `npm run build` and `R` reload the TUI, but the
        // daemon keeps running whatever it started with. Without this the
        // switch swallowed it and the key looked broken: the operator asked
        // for something and got silence, which is the worst answer available.
        const unknown = (cmd as { name?: string }).name ?? 'unnamed';
        log(`daemon: unknown command ${unknown} — frontend is newer than this daemon`);
        reply({
          t: 'toast',
          text: `this daemon does not know "${unknown}" — it is older than the UI. coli daemon stop && coli`,
          kind: 'err',
        });
        break;
      }
    }
  };

  /**
   * Clone a GitHub repo (or find the clone already on disk), add it to the
   * config, and tell everyone: the toasts, the clients' copy of the config,
   * and every review of that repo, which until now had nowhere to check out.
   */
  /**
   * Start a review the way `r` does: a PR in a repo you have not got is
   * cloned and added first, since reviewing it is asking for it.
   */
  /**
   * `r` in :pulls: review the PR locally, then send what the review found to
   * whoever wrote it — the colinear task that opened it, or the Claude Code /
   * Codex session behind it. Answers at once; the review and the hand-off run
   * on, and say how they went in toasts and the review's activity.
   */
  /** the hand-off each author session is busy with, so the next waits its turn */
  const sessionTurns = new Map<string, Promise<{ ok: boolean; text: string }>>();
  /** one conversation, one writer: a turn in a session waits for the one before it, hand-off or message */
  const takeTurn = (session: PrSession, run: () => Promise<{ ok: boolean; text: string }>) => {
    const key = `${session.runtime}:${session.id}`;
    const ahead = sessionTurns.get(key);
    const turn = (ahead ?? Promise.resolve()).then(run, run);
    sessionTurns.set(key, turn);
    void turn.finally(() => {
      if (sessionTurns.get(key) === turn) sessionTurns.delete(key);
    });
    return { turn, waited: Boolean(ahead) };
  };

  /**
   * `M` in :pulls on a PR no colinear task opened: the message, to the agent
   * session behind it, resumed headless in the directory it ran in. Answers
   * at once; the exchange — sent, then the answer in full — lands on the PR's
   * conversation, which the view draws as it changes.
   */
  async function messageSession(a: Extract<PrAction, { kind: 'message' }>): Promise<string> {
    const label = `${a.repository}#${a.number}`;
    const pr = myPrs.get().prs.find((p) => p.repository === a.repository && p.number === a.number);
    if (!pr) throw new Error(`${label} is not in the list — u reads it again`);
    const session = pr.sessions?.find((s) => s.runtime === a.session.runtime && s.id === a.session.id);
    if (!session) throw new Error(`that session is no longer behind ${label} — u reads the list again`);
    const to = sessionTag(session);
    const ex: PrExchange = { at: Date.now(), to, session: { runtime: session.runtime, id: session.id }, sent: a.text, state: 'sending' };
    myPrs.exchange(pr.id, ex);
    const { turn, waited } = takeTurn(session, () =>
      sendToSession(cfg, session, pr, a.text, 'you messaged it from :pulls (M)').catch((err: unknown) => ({ ok: false, text: String((err as Error)?.message ?? err) })),
    );
    void turn.then((r) => {
      myPrs.exchange(pr.id, { ...ex, state: r.ok ? 'answered' : 'failed', reply: r.text });
      broadcast({ t: 'toast', text: r.ok ? `${to} answered about ${label} — M shows it` : `${label}: ${r.text.slice(0, 160)}`, kind: r.ok ? 'ok' : 'err' });
    });
    return waited ? `${to} is busy with another turn — your message goes next` : `sent to ${to}, resumed in ${session.cwd}`;
  }
  async function reviewToAgent(a: Extract<PrAction, { kind: 'reviewToAgent' }>): Promise<string> {
    const label = `${a.repository}#${a.number}`;
    const same = (p: { repository: string; number: number }) => p.repository.toLowerCase() === a.repository.toLowerCase() && p.number === a.number;
    // from :pulls the PR is in its list; from :reviews it may not be, and its
    // review record says enough to find the author by
    const pr = myPrs.get().prs.find(same);
    const held = store.listReviews().find(same);
    if (!pr && !held) throw new Error(`${label} is in neither :pulls nor :reviews — u reads it again`);
    const ref = pr ?? { repository: held!.repository, number: held!.number, url: held!.url, headRefName: held!.headRefName };
    const task = a.session ? undefined : taskForPr(ref);
    let session: PrSession | undefined;
    if (!task) {
      let sessions = pr?.sessions;
      if (!sessions) {
        await prSessions.refresh();
        const labels = sessionLabels();
        const reviews = reviewSessionIds();
        sessions = await prSessions.sessionsFor(ref, (id) => labels.get(id), (id) => reviews.has(id));
      }
      session = a.session ? sessions.find((s) => s.runtime === a.session!.runtime && s.id === a.session!.id) : authorSessions(sessions)[0];
    }
    if (!task && !session) throw new Error(`nothing to send ${label}'s review to — no colinear task or agent session on this machine wrote it`);
    const to = task ? `${task.issue.identifier}'s agent` : sessionTag(session!);
    const review = held ?? (await adoptReview(cfg, ref.url));
    if (['reviewing', 'queued', 'posting'].includes(review.status)) throw new Error(`${label} is already being reviewed — :reviews has it`);
    // a finished review of the head as it stands is sent as it is, once;
    // anything else — never reviewed, failed, the PR pushed since — is reviewed first
    const plan = handoffPlan(review);
    if (plan === 'sent') throw new Error(`${label}: this review already went to ${review.handoff?.to ?? 'its author'}, and nothing has been pushed since`);
    const reuse = plan === 'send';
    const toast = (text: string, kind: 'ok' | 'err' | 'info') => broadcast({ t: 'toast', text, kind });
    // where the hand-off stands, on the review record: :pulls draws it from there
    const handoff = (state: ReviewHandoff['state'], count?: number) =>
      store.updateReview(review.id, { handoff: { to, state, at: Date.now(), count, sha: store.getReview(review.id)?.reviewedSha } });
    handoff(reuse ? 'sending' : 'reviewing');
    void (async () => {
      if (!reuse) await startReview(review.id);
      const done = store.getReview(review.id);
      if (done?.status !== 'ready') {
        handoff('failed');
        return toast(`${label}: the review did not finish${done?.error ? ` — ${done.error.slice(0, 120)}` : ''}; nothing sent`, 'err');
      }
      const findings = actionable(done.findings);
      if (!findings.length) {
        handoff('nothing');
        store.addReviewActivity(review.id, `nothing for ${to} to change`);
        return toast(`${label}: reviewed — nothing for ${to} to change`, 'ok');
      }
      const text = findingsText(done, findings);
      const what = `${findings.length} comment${findings.length === 1 ? '' : 's'}`;
      // the round, in full, on the review: what went, to whom, and — once it
      // answers — what came back
      const round: ReviewHandoffRound = {
        at: Date.now(),
        to,
        ...(task ? { task: task.issue.identifier } : { session: { runtime: session!.runtime, id: session!.id, cwd: session!.cwd } }),
        sha: done.reviewedSha,
        count: findings.length,
        sent: text,
        state: task ? 'sent' : 'sending',
      };
      const record = (patch: Partial<ReviewHandoffRound>) =>
        store.updateReview(review.id, { handoffs: withRound(store.getReview(review.id)?.handoffs, round, patch) });
      record({});
      if (task) {
        // a revision answers when it ends, and that answer is the round's reply;
        // a task mid-run takes it as a message and answers in its own activity
        const revising = dispatcher.revise(task.issue.id, text, (r) => {
          record({ state: r.ok ? 'sent' : 'failed', reply: r.text });
          store.addReviewActivity(review.id, r.ok ? `${to} answered: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}` : `${to} failed: ${r.text.slice(0, 200)}`);
        });
        if (!revising) {
          dispatcher.message(task.issue.id, text, { wake: true });
          record({ state: 'sent' });
        } else record({ state: 'sending' });
        handoff('sent', findings.length);
        store.addReviewActivity(review.id, `${what} handed to ${to}`);
        return toast(`${label}: ${what} handed to ${to}`, 'ok');
      }
      handoff('sending', findings.length);
      store.addReviewActivity(review.id, `${what} sent to ${to}, resumed in ${session!.cwd}`);
      toast(`${label}: ${what} sent to ${to} — it is working on them (:agents)`, 'info');
      // one conversation, one writer: hand-offs to the same session take turns.
      // Three PRs by one author used to resume its session three times at once
      const { turn, waited } = takeTurn(session!, () =>
        sendToSession(cfg, session!, done, text).catch((err: unknown) => ({ ok: false, text: String((err as Error)?.message ?? err) })),
      );
      if (waited) store.addReviewActivity(review.id, `waiting for ${to} to finish another turn first`);
      const r = await turn;
      handoff(r.ok ? 'sent' : 'failed', findings.length);
      record({ state: r.ok ? 'sent' : 'failed', reply: r.text });
      store.addReviewActivity(review.id, r.ok ? `${to} answered: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}` : `${to} failed: ${r.text}`);
      toast(r.ok ? `${label}: ${to} is done with the review — :reviews has its answer` : `${label}: ${r.text}`, r.ok ? 'ok' : 'err');
      void myPrs.refresh();
    })().catch((err: unknown) => {
      handoff('failed');
      toast(`${label}: ${String((err as Error)?.message ?? err).slice(0, 200)}`, 'err');
    });
    return reuse ? `sending ${label}'s review to ${to}` : `reviewing ${label} locally — its findings go to ${to} when it is done`;
  }
  /** resolves when the review has ended, however it ended — read its status for which */
  async function startReview(id: string, opts?: { model?: string; instructions?: string }): Promise<void> {
    const asked = store.getReview(id);
    if (asked && !asked.repo && !isDemo(cfg)) {
      const repo = await importAndReport(asked.repository);
      if (repo) await reviewer.start(id, opts);
      return;
    }
    await reviewer.start(id, opts);
  }
  const importing = new Map<string, Promise<RepoConfig | undefined>>();
  const importAndReport = (slug: string): Promise<RepoConfig | undefined> => {
    const key = slug.toLowerCase();
    const running = importing.get(key);
    if (running) return running;
    broadcast({ t: 'toast', text: `${slug}: not configured — cloning it and adding it to your repos…`, kind: 'info' });
    const job = importRepo(cfg, slug, () => Object.assign(cfg, loadConfig()))
      .then(({ repo, how, path }) => {
        broadcast({ t: 'config', cfg });
        for (const r of store.listReviews()) {
          if (r.repository.toLowerCase() !== key || r.repo) continue;
          store.updateReview(r.id, {
            repo: { name: repo.name, path: repo.path, worktreeRoot: repo.worktreeRoot },
            ...(r.status === 'error' && r.error === notConfigured(r.repository) ? { status: 'pending', error: undefined } : {}),
          });
        }
        const said = how === 'cloned' ? `cloned into ${path}` : how === 'found' ? `found at ${path}` : 'already configured';
        broadcast({ t: 'toast', text: `${slug}: ${said} and added to your repos as ${repo.name}`, kind: 'ok' });
        return repo;
      })
      .catch((err: unknown) => {
        broadcast({ t: 'toast', text: String((err as Error)?.message ?? err).slice(0, 200), kind: 'err' });
        return undefined;
      })
      .finally(() => importing.delete(key));
    importing.set(key, job);
    return job;
  };

  mkdirSync(STATE_DIR, { recursive: true });
  if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH); // stale socket from a killed daemon
  writeFileSync(PID_PATH, String(process.pid));

  // a notification raised here also goes to connected clients, which is the
  // only way it reaches you when the daemon is on another machine
  onNotifyForward((n) => broadcast({ t: 'notify', ...n }));

  const server = createServer((socket) => {
    clients.add(socket);
    socket.setNoDelay(true);
    socket.write(
      encode({ t: 'hello', protocol: PROTOCOL_VERSION, pid: process.pid, cfg, snapshot: store.snapshot(), ui: getUiState(), models: getCatalog() }),
    );
    const decode = createDecoder<ClientMsg>((msg) => {
      if (msg.t === 'cmd') run(msg.cmd, (out) => socket.write(encode(out)));
      else if (msg.t === 'sync') {
        const deltas = store.since(msg.version);
        if (deltas) for (const delta of deltas) socket.write(encode({ t: 'delta', delta }));
        else socket.write(encode({ t: 'snapshot', snapshot: store.snapshot() }));
      }
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      try {
        decode(chunk);
      } catch (err) {
        log(`daemon: bad message from client: ${err}`);
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => clients.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(SOCKET_PATH, resolve);
  });
  log(`daemon listening on ${SOCKET_PATH} (pid ${process.pid})`);

  const shutdown = () => {
    log('daemon shutting down');
    dispatcher.shutdown();
    reviewer.shutdown();
    plans.shutdown();
    todo.shutdown();
    jobs.shutdown();
    stopPrPolling();
    stopReviewPolling();
    setTimeout(() => {
      stopPersistence();
      server.close();
      if (existsSync(SOCKET_PATH)) unlinkSync(SOCKET_PATH);
      if (existsSync(PID_PATH)) unlinkSync(PID_PATH);
      process.exit(0);
    }, 200);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

/** Resolve a project id to the full project the PlanManager needs. */
async function withProject(projectId: string, run: (project: Project) => Promise<void>): Promise<void> {
  const cfg = loadConfig({ requireKey: false });
  const project = (await providerFor(cfg).projects().catch(() => [] as Project[])).find((p) => p.id === projectId);
  if (!project) {
    log(`startPlan: no project ${projectId}`);
    return;
  }
  await run(project);
}
