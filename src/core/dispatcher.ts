import { execFile } from 'node:child_process';
import { providerFor } from './provider.js';
import { recoveryNote, worktreeForBranch } from './worktrees.js';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { agentFor, agentNamed, modelOwner, SessionInbox, type AgentBackend, type SessionCallbacks } from './agent.js';
import { runChecks } from './checks.js';
import { measureChanges, sameChanges } from './changes.js';
import { reviewTask, taskRanges } from './selfreview.js';
import { actionable as actionableFindings } from './taskreview.js';
import { demoChecks, demoPullRequest, demoSession, demoWorktree, isDemo } from './demo.js';
import { channels, projectChannel, type SessionChannels } from './channel.js';
import { coordinatorCwd, coordinatorPrompt, familyStatus, type CoordinatorTools } from './coordinator.js';
import { REVIEW_FILE } from './reviewer.js';
import { isSettledReview, isSettledTask, settledAt } from './gc.js';
import { experimentOn } from './config.js';
import { log } from './log.js';
import { modelFor, modelsFor } from './models.js';
import { notify } from './notify.js';
import { pollPrs } from './prs.js';
import { syncIssueState } from './statesync.js';
import { guidanceFor } from './guidance.js';
import { repoForSlug } from './reviews.js';
import { autoSplitDecision, childIssues, fileSplit, trackingFields, type SplitChild } from './split.js';
import { store } from './store.js';
import { TeamRoster, teamInstructions, type TeamEvent } from './team.js';
import { questionSummary, type Config, type Issue, type PrInfo, type PlannedSubtask, type RepoConfig, type ReviewFinding, type Subtask, type Task, type TaskEdits, type TaskStatus, type TriageVerdict, type Verification } from './types.js';

const exec = promisify(execFile);

const SUBTASKS_FILE = '.colinear-subtasks.md';

/** how many new sub-issues one tracking sweep will start (the rest wait a tick) */
const AUTO_DISPATCH_BATCH = 5;

/** the statuses `r` can restart: work that stopped with nobody driving it */
const RESUMABLE: TaskStatus[] = ['interrupted', 'error', 'escalated', 'needs_input', 'blocked'];

/**
 * Why `r` has nothing to do on everything else. A silent no-op was
 * indistinguishable from a broken key, and the board is mostly cards in these
 * states — say which one it is instead.
 */
const NOT_RESUMABLE: Partial<Record<TaskStatus, string>> = {
  queued: 'already queued',
  triage: 'its agent is live — x stops it first',
  working: 'its agent is live — x stops it first',
  checks: 'its checks are running — x stops it first',
  pr_open: 'its PR is open — nothing stopped to resume',
  done: 'done — nothing to resume',
  cancelled: 'cancelled — m re-dispatches it',
};

/**
 * Sub-issues a tracking parent should start on its own: ones colinear has no
 * task for, that nobody has started in Linear either.
 *
 * The Linear state is the guard rather than "do we have a task": a sub-issue
 * that was worked months ago and then dropped from the store by retention has
 * a started/completed state, so it can never be resurrected here.
 */
export function autoDispatchable(parent: Task, subs: Issue[], configDefault: boolean): Issue[] {
  if (parent.status !== 'tracking') return [];
  if (!(parent.autoDispatchSubs ?? configDefault)) return [];
  return subs.filter(
    (sub) => !store.get(sub.id) && ['backlog', 'unstarted', 'triage'].includes(sub.stateType ?? ''),
  );
}

/**
 * Issues a label sweep should start: unstarted in the tracker, in nobody's
 * store, and not another human's. The same purity rule as autoDispatchable —
 * tracker state is the guard, so a labelled issue whose task retention
 * dropped long after it finished can never be resurrected by its label.
 */
export function labelDispatchable(issues: Issue[], viewerId: string | undefined): Issue[] {
  return issues.filter(
    (issue) =>
      !store.get(issue.id) &&
      ['backlog', 'unstarted', 'triage'].includes(issue.stateType ?? '') &&
      // auto-dispatch self-assigns; taking an issue a colleague holds is theft
      (!issue.assigneeId || issue.assigneeId === viewerId),
  );
}

/** repo fields are enum-constrained to the config allowlist so routing can't
    silently miss on a name the model made up ("materialize-cloud", a path…) */
function triageSchema(repoNames: string[]) {
  const repo = { type: 'string', enum: repoNames };
  return {
    type: 'object',
    properties: {
      verdict: { type: 'string', enum: ['do', 'too_big', 'needs_info'] },
      reason: { type: 'string' },
      plan: { type: 'string' },
      verification: { type: 'string', enum: ['local-light', 'ci', 'needs-env'] },
      repo,
      subtasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            description: { type: 'string' },
            priority: { type: 'number' },
            repo,
            blockedBy: { type: 'array', items: { type: 'number' } },
          },
          required: ['title', 'description'],
          additionalProperties: false,
        },
      },
    },
    required: ['verdict', 'reason', 'repo'],
    additionalProperties: false,
  };
}

/** How often a working task's change counts are refreshed. */
const CHANGES_EVERY = 15_000;

export class Dispatcher {
  private queue: string[] = [];
  private running = 0;
  private aborts = new Map<string, AbortController>();
  private suspended = new Set<string>();
  private modes = new Map<string, 'fixci' | 'rebase' | 'coordinate' | 'revise'>();
  /** mailboxes of the sessions running right now, keyed by task id */
  private inboxes = new Map<string, SessionInbox>();
  private viewer?: { id: string; displayName: string };
  /** agent teams open in the operator's terminal (`T`), and who is on each */
  private teams = new TeamRoster();

  /** nativeClaudeChannels: a family's sessions answer to their names and are told how to reach each other */
  private get messaging(): boolean {
    return this.cfg.nativeClaudeChannels !== false;
  }

  constructor(private cfg: Config) {
    // unref: a pending timer must never keep the process alive after quit
    setInterval(() => void this.recheckBlocked(), 60_000).unref();
    setInterval(() => void this.measureLive(), CHANGES_EVERY).unref();
  }

  /** a measuring pass still running — a slow disk must not stack them */
  private measuring = false;
  /** tasks measured last pass because an agent was at work in them */
  private wasLive = new Set<string>();

  /**
   * Refresh what each working task's worktree has changed. Live means an agent
   * is in it: working, waiting on a question mid-change, or repairing an open
   * PR. A task that has just stopped being live is measured once more, so the
   * card's last word is what the agent left — its final commit included — and
   * not what it looked like fifteen seconds before it finished.
   */
  private async measureLive() {
    if (this.measuring || isDemo(this.cfg)) return;
    this.measuring = true;
    try {
      const live = new Set(
        store
          .list()
          .filter((t) => t.status === 'working' || t.status === 'needs_input' || t.maintenance)
          .map((t) => t.issue.id),
      );
      for (const id of new Set([...live, ...this.wasLive])) {
        const task = store.get(id);
        if (!task?.worktree || !existsSync(task.worktree)) continue;
        const now = await measureChanges(task.worktree, taskRanges(this.cfg, task));
        // an agent that has just started (or a daemon that has just) is not
        // stalled because the last edit was yesterday: the clock starts now
        const started = live.has(id) && !this.wasLive.has(id);
        if (!now || (sameChanges(now, task.changes) && !started)) continue;
        store.update(id, { changes: { ...now, movedAt: Date.now() } });
      }
      this.wasLive = live;
    } finally {
      this.measuring = false;
    }
  }

  /** Abort every live session so quitting doesn't wait on (or orphan) agents. */
  shutdown() {
    for (const [id, controller] of this.aborts) {
      store.addActivity(id, 'colinear quit — agent stopped (resumes with r next run)');
      controller.abort();
    }
  }

  /** Where operator-facing messages go (the daemon forwards them to clients). */
  onToast?: (text: string, kind: 'info' | 'ok' | 'err') => void;

  private toast(text: string, kind: 'info' | 'ok' | 'err') {
    this.onToast?.(text, kind);
  }

  /**
   * Say something to a task's agent without attaching. A live session takes it
   * at its next turn boundary; otherwise it waits for the next session, since
   * dropping it silently is the one behaviour nobody can work with.
   */
  message(id: string, text: string, opts?: { wake?: boolean }) {
    const task = store.get(id);
    if (!task) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.inboxes.get(id)?.push(trimmed)) {
      store.addActivity(id, `you → agent: ${trimmed.slice(0, 120)}`);
      this.toast(`${task.issue.identifier}: delivered at the agent's next turn`, 'ok');
      return;
    }
    store.update(id, { inbox: [...(task.inbox ?? []), trimmed] });
    store.addActivity(id, `you → agent (queued): ${trimmed.slice(0, 120)}`);
    if (opts?.wake !== false && this.wake(id)) return;
    this.toast(`${task.issue.identifier}: no live agent — queued for its next session`, 'info');
  }

  /**
   * Start a session so a task reads what's waiting for it. Anything already
   * on its way (live, queued) needs no help, and `blocked` is left alone: a
   * message is not a reason to jump a dependency — `f` is.
   */
  private wake(id: string): boolean {
    const task = store.get(id);
    if (!task) return false;
    if (this.aborts.has(id) || this.queue.includes(id)) return false; // already coming
    if (['queued', 'blocked'].includes(task.status)) return false;
    if (task.question) return false; // it's mid-question; the answer resumes it
    // a tracking parent has no work of its own: waking it means coordinating
    // the family, which is the coordination experiment's job
    if (task.status === 'tracking') {
      if (!experimentOn(this.cfg, 'coordination')) return false;
      this.modes.set(id, 'coordinate');
    }
    store.update(id, {
      ...(task.status === 'tracking' ? {} : { status: 'queued' }),
      error: undefined,
      endedAt: undefined,
    });
    store.addActivity(id, task.status === 'tracking' ? 'woken to coordinate the family' : 'woken to read a message');
    this.toast(`${task.issue.identifier}: waking the agent to read it`, 'ok');
    this.queue.push(id);
    this.pump();
    return true;
  }

  /**
   * A tracking parent's coordinator session. It manages the family rather than
   * the code: no worktree of its own, no checks, no PR — and it stays
   * `tracking` throughout, because coordinating is not the parent going back
   * into development.
   */
  private async runCoordinator(id: string, controller: AbortController) {
    const task = store.get(id);
    if (!task) return;
    const messages = task.inbox ?? [];
    if (messages.length) store.update(id, { inbox: undefined });
    const coordChannels = experimentOn(this.cfg, 'coordination')
      ? channelsFor(task.issue, task.issue.identifier)
      : undefined;
    const inbox = new SessionInbox();
    this.inboxes.set(id, inbox);
    store.addActivity(id, 'coordinator session');
    try {
      const result = await this.session({
        agent: { kind: 'coordinator', label: task.issue.identifier, origin: messages.length ? 'you messaged the parent' : 'you woke the parent' },
        prompt: coordinatorPrompt(task, coordChannels?.scopes.map((c) => c.id) ?? [], messages, this.messaging),
        cwd: coordinatorCwd(task),
        callbacks: this.callbacks(id),
        ...modelsFor(this.cfg, 'coordinator', store.get(id)?.model),
        maxTurns: 30,
        abortController: controller,
        permissions: this.permissions(),
        channels: coordChannels,
        inbox,
        // the operator messaged it: this turn may create what they ask for
        coordinator: this.coordinatorTools(id, messages.length > 0),
      });
      if (result.spend) store.addSpend(id, result.spend);
      if (result.isError) {
        store.addActivity(id, `coordinator failed: ${result.errors.join('; ').slice(0, 120)}`);
      } else if (result.text.trim()) {
        store.addActivity(id, `coordinator: ${result.text.trim().split('\n')[0].slice(0, 140)}`);
      }
    } catch (err) {
      store.addActivity(id, `coordinator failed: ${String(err).slice(0, 120)}`);
    } finally {
      this.inboxes.delete(id);
      inbox.close();
      this.requeueUndelivered(id, inbox);
      // refreshTracking owns this status; a coordinator never changes it
      store.update(id, { status: 'tracking', endedAt: Date.now() });
    }
  }

  /**
   * What a coordinator may do to its family. Everything here is something the
   * operator can already do by hand — message, cancel, propose a split — so
   * the agent gains reach, not authority. Creating Linear issues is absent on
   * purpose: proposals wait for `A`.
   */
  private coordinatorTools(parentId: string, operatorAsked = false): CoordinatorTools {
    const sub = (identifier: string): Task | undefined => {
      const parent = store.get(parentId);
      const match = parent?.subIssues?.find((s) => s.identifier.toLowerCase() === identifier.toLowerCase());
      return match ? store.get(match.id) : undefined;
    };
    return {
      status: () => {
        const parent = store.get(parentId);
        return parent ? familyStatus(parent) : 'parent is gone';
      },
      message: (identifier, text) => {
        const target = sub(identifier);
        if (!target) return `${identifier} is not a sub-issue of this family (or was never dispatched)`;
        this.message(target.issue.id, `${text}\n\n(relayed by the ${store.get(parentId)?.issue.identifier} coordinator)`);
        store.addActivity(parentId, `→ ${identifier}: ${text.slice(0, 80)}`);
        return `sent to ${identifier}`;
      },
      cancel: (identifier, reason) => {
        const target = sub(identifier);
        if (!target) return `${identifier} is not a sub-issue of this family`;
        const stopped = this.cancel(target.issue.id);
        store.addActivity(target.issue.id, `cancelled by the coordinator: ${reason.slice(0, 100)}`);
        store.addActivity(parentId, `cancelled ${identifier}: ${reason.slice(0, 80)}`);
        return stopped ? `cancelled ${identifier}` : `${identifier} had nothing running; it is parked`;
      },
      propose: (subtasks) => {
        const parent = store.get(parentId);
        if (!parent) return 'parent is gone';
        // the same proposal twice is a coordinator that lost track, not two
        // pieces of work: anything already proposed or already a sub-issue
        // under the same title is dropped
        const seen = new Set([...(parent.proposals ?? []), ...(parent.subIssues ?? [])].map((p) => p.title.trim().toLowerCase()));
        const fresh = subtasks.filter((s) => !seen.has(s.title.trim().toLowerCase()));
        const how = `enter on ${parent.issue.identifier} opens them, A creates them, D creates and starts them`;
        if (!fresh.length) return `already proposed or already a sub-issue — nothing new. They wait for the operator: ${how}`;
        store.update(parentId, { proposals: [...(parent.proposals ?? []), ...fresh] });
        store.addActivity(parentId, `proposed ${fresh.length} sub-issue(s) — waiting on you: ${how}`);
        this.toast(`${parent.issue.identifier}: ${fresh.length} proposed sub-issue(s) — enter, then A (or D to start them)`, 'info');
        return `proposed ${fresh.length}; they are NOT created — the operator approves them: ${how}`;
      },
      ...(operatorAsked
        ? {
            create: async ({ titles, subtasks, start }: { titles?: string[]; subtasks?: PlannedSubtask[]; start: boolean }) => {
              const parent = store.get(parentId);
              if (!parent) return 'parent is gone';
              const pending = parent.proposals ?? [];
              const wanted = new Set((titles ?? []).map((t) => t.trim().toLowerCase()));
              // proposals by title, or all of them when nothing else was named
              const takeAll = !titles?.length && !subtasks?.length;
              const pick = (i: number) => takeAll || wanted.has(pending[i].title.trim().toLowerCase());
              const have = new Set((parent.subIssues ?? []).map((s) => s.title.trim().toLowerCase()));
              const extra = (subtasks ?? []).filter((s) => !have.has(s.title.trim().toLowerCase()));
              if (!pending.some((_, i) => pick(i)) && !extra.length) {
                return titles?.length ? `no pending proposal matches ${titles.join(', ')}` : 'nothing to create: no pending proposals, and no new sub-issues given';
              }
              try {
                // proposals keep their own blockedBy indices, so they are filed as their batch
                const fromProposals = pending.some((_, i) => pick(i)) ? await fileSplit(this.cfg, parent, pending, pick) : [];
                const fromNew = extra.length ? await fileSplit(this.cfg, store.get(parentId) ?? parent, extra) : [];
                const children = [...fromProposals, ...fromNew];
                const after = store.get(parentId) ?? parent;
                store.update(parentId, {
                  ...trackingFields(after, children),
                  proposals: pending.filter((_, i) => !pick(i)).length ? pending.filter((_, i) => !pick(i)) : undefined,
                });
                const names = children.map((c) => c.identifier);
                if (start) {
                  for (const { issue, repo } of await childIssues(this.cfg, children)) this.enqueue([issue], { repo, skipTriage: true });
                }
                store.addActivity(parentId, `created ${names.join(', ')} on your request${start ? ' and started them' : ''}`);
                this.toast(`${parent.issue.identifier}: created ${names.join(', ')}${start ? ' and started them' : ''}`, 'ok');
                return `created ${names.join(', ')}${start ? ' and started their agents (anything blocked waits for its blocker)' : ' — not started; the operator can start them, or ask you to'}`;
              } catch (err) {
                return `creating failed: ${String((err as Error)?.message ?? err).slice(0, 200)}`;
              }
            },
          }
        : {}),
    };
  }

  /**
   * Act on a too_big verdict instead of parking it (`autoSplit`): file the
   * plan as sub-issues, make the parent track them, and dispatch each into
   * the repo the plan named, with triage skipped — triage is what wrote the
   * plan, and a child that could be judged too big again would split forever.
   * Dependents wait on their blockers the way any blocked issue does.
   *
   * False leaves the verdict to park for the operator as before: the option
   * off, no plan, a tracker without sub-issues, an issue that is already a
   * sub-issue, or filing failed. Coordinator
   * proposals never come through here — those still wait for `A`.
   */
  private async autoSplit(id: string, verdict: TriageVerdict): Promise<boolean> {
    const task = store.get(id);
    if (!task || isDemo(this.cfg)) return false;
    const decision = autoSplitDecision(this.cfg, task, verdict, providerFor(this.cfg).capabilities.subIssues);
    if (!decision.split) {
      if (decision.note) store.addActivity(id, decision.note);
      return false;
    }
    const plan = verdict.subtasks ?? [];
    store.addActivity(id, `too big: ${verdict.reason.slice(0, 100)}`);
    store.addActivity(id, `splitting into ${plan.length} sub-issue${plan.length === 1 ? '' : 's'} (autoSplit)`);
    let children: SplitChild[];
    try {
      children = await fileSplit(this.cfg, task, plan);
    } catch (err) {
      // whatever was filed before the failure is named in the message; the
      // parent parks with the plan so the operator can finish it by hand
      store.addActivity(id, `auto-split failed: ${String(err).slice(0, 160)}`);
      log(`auto-split of ${task.issue.identifier} failed: ${err}`);
      return false;
    }
    const names = children.map((c) => c.identifier);
    store.addActivity(id, `split into ${names.join(', ')}`);
    store.update(id, trackingFields(store.get(id) ?? task, children));
    // filed is filed: from here a failure leaves a tracking parent, never a
    // parked plan that a second approval would file twice
    try {
      const issues = await childIssues(this.cfg, children);
      for (const { issue, repo } of issues) this.enqueue([issue], { repo, skipTriage: true });
      store.addActivity(id, `dispatched ${issues.length}; dependents wait for their blockers`);
      notify(this.cfg, task.issue.identifier, `split into ${names.length}: ${names.join(', ')}`, task.issue.url);
      this.toast(`${task.issue.identifier} was too big — split into ${names.join(', ')} and dispatched`, 'info');
    } catch (err) {
      store.addActivity(id, `split into ${names.join(', ')} but could not dispatch them: ${String(err).slice(0, 120)} — u dispatches them`);
      log(`auto-split of ${task.issue.identifier}: dispatch failed: ${err}`);
    }
    return true;
  }

  /** A session can die between a push and the next turn; don't eat the message. */
  private requeueUndelivered(id: string, inbox: SessionInbox) {
    const undelivered = inbox.drain();
    if (!undelivered.length) return;
    const task = store.get(id);
    if (!task) return;
    store.update(id, { inbox: [...(task.inbox ?? []), ...undelivered] });
    store.addActivity(id, `${undelivered.length} message(s) went unread — kept for the next session`);
  }

  /** operator message onto a coordination channel (experimental) */
  channelPost(channel: string, text: string) {
    channels.post(channel, 'operator', 'operator', text);
    log(`channel ${channel}: operator posted`);
  }

  setViewer(viewer: { id: string; displayName: string }) {
    this.viewer = viewer;
  }

  /** Dispatch a session to fix red CI on the task's draft PR(s). */
  fixCi(id: string) {
    const task = store.get(id);
    if (!task || !task.prs.length || this.aborts.has(id) || this.queue.includes(id)) return;
    this.modes.set(id, 'fixci');
    store.update(id, { maintenance: 'fixci' });
    store.addActivity(id, 'CI failing — dispatching fix session');
    notify(this.cfg, task.issue.identifier, 'CI failing — dispatching fix', task.prs[0]?.url);
    this.queue.push(id);
    this.pump();
  }

  /**
   * Act on the operator's review of this branch.
   *
   * Maintenance rather than a wake, deliberately: waking sets the task back to
   * `queued`, which drops it out of PR Open and reads as the feature going
   * back into development. It is not — the PR stays where it is, the card
   * blinks, and the agent works through comments on code it already wrote.
   */
  revise(id: string, instructions: string): boolean {
    const task = store.get(id);
    if (!task || task.status !== 'pr_open' || this.aborts.has(id) || this.queue.includes(id)) return false;
    this.modes.set(id, 'revise');
    store.update(id, { maintenance: 'revise', inbox: [...(task.inbox ?? []), instructions], error: undefined });
    store.addActivity(id, 'revising on your review');
    this.queue.push(id);
    this.pump();
    return true;
  }

  /**
   * Rebase a conflicting PR onto its base. Runs as a session because resolving
   * a conflict is a judgement call, not a mechanical merge — but the prompt
   * confines it to that: no scope changes, no new work.
   */
  rebase(id: string) {
    const task = store.get(id);
    if (!task || !task.prs.length || this.aborts.has(id) || this.queue.includes(id)) return;
    if (!task.worktree) {
      this.toast(`${task.issue.identifier}: no worktree to rebase in`, 'err');
      return;
    }
    this.modes.set(id, 'rebase');
    store.update(id, { maintenance: 'rebase' });
    store.addActivity(id, 'conflicts with base — dispatching a rebase');
    notify(this.cfg, task.issue.identifier, 'PR conflicts — rebasing', task.prs[0]?.url);
    this.queue.push(id);
    this.pump();
  }

  /**
   * `T`: hand a task to an agent team led from the operator's terminal
   * (agentTeamLead). A live agent is suspended first — one
   * writer per transcript — and the task's own Claude session is what the
   * lead resumes, so it starts knowing everything the agent did; a task with
   * no session starts one under a new id, primed with the task. The TUI then
   * runs `claude` with what this returns.
   */
  async teamStart(id: string): Promise<{ ok: true; worktree: string; sessionId: string; fresh: boolean; primer: string; identifier: string } | { ok: false; error: string }> {
    const task = store.get(id);
    if (!task) return { ok: false, error: 'no such task' };
    if (this.cfg.agentTeamLead === false) return { ok: false, error: 'agent teams are off (agentTeamLead in the config)' };
    if (isDemo(this.cfg)) return { ok: false, error: 'the demo has no Claude Code to lead a team' };
    if (this.teams.has(id)) return { ok: false, error: `${task.issue.identifier} already has a team open` };
    const runtime = task.spend?.at(-1)?.runtime ?? agentFor(this.cfg, 'work').name;
    if (task.sessionId && runtime !== 'claude') return { ok: false, error: `${task.issue.identifier}'s session is ${runtime}'s — agent teams are Claude Code's` };
    if (this.aborts.has(id)) {
      this.suspend(id);
      // the suspended session flushes its transcript before the lead resumes it
      await new Promise((r) => setTimeout(r, 1500));
    }
    let worktree = task.worktree;
    let branch = task.branch;
    if (!worktree || !existsSync(worktree)) {
      const repo = task.repo ?? this.cfg.repos[0];
      try {
        ({ worktree, branch } = await this.ensureWorktree(task.issue, repo, task.prs.find((p) => p.state === 'OPEN')?.headRefName, (line) => store.addActivity(id, line)));
      } catch (err) {
        return { ok: false, error: `no worktree for ${task.issue.identifier}: ${String((err as Error)?.message ?? err).slice(0, 160)}` };
      }
      store.update(id, { worktree, branch, ...(task.repo ? {} : { repo: { name: repo.name, path: repo.path, defaultBranch: repo.defaultBranch, remote: repo.remote, pushRemote: repo.pushRemote, prBase: repo.prBase, worktreeRoot: repo.worktreeRoot } }) });
    }
    const current = store.get(id)!;
    const fresh = !current.sessionId;
    const sessionId = current.sessionId ?? randomUUID();
    let primer = teamInstructions(current.issue.identifier, branch);
    if (fresh) {
      const repo = current.repo ?? this.cfg.repos[0];
      const family = current.issue.parent
        ? await Promise.all([
            providerFor(this.cfg).issuesByIds([current.issue.parent.id]).then((r) => r[0]).catch(() => undefined),
            providerFor(this.cfg).subIssues(current.issue.parent.id).catch(() => undefined),
          ]).then(([parent, siblings]) => ({ parent, siblings: siblings?.filter((x) => x.id !== current.issue.id) }))
        : undefined;
      primer = `${taskContext(current, repo, branch ?? '', family, guidanceFor(this.cfg.guidance, 'work'), this.messaging)}\n\n${primer}`;
    }
    store.update(id, { sessionId, teamLead: { sessionId, startedAt: Date.now() }, status: 'working', error: undefined });
    store.addActivity(id, `agent team opened in your terminal${fresh ? '' : ` — the lead resumes session ${sessionId.slice(0, 8)}…`}`);
    this.teams.open(id, current.issue.identifier, worktree!, sessionId);
    return { ok: true, worktree: worktree!, sessionId, fresh, primer, identifier: current.issue.identifier };
  }

  /** A hook from a team's session: a teammate starting, idling, or a task on the team's list. */
  teamEvent(id: string, ev: TeamEvent): void {
    if (!store.get(id)) return;
    const line = this.teams.event(id, ev);
    if (line) store.addActivity(id, line.slice(0, 200));
  }

  /**
   * The operator quit the team's lead. Nothing committed: the task is parked
   * as it was. Otherwise the work goes through the local review cycle — the
   * findings handed back to the lead's session, now headless — and is
   * published, the way any task's work is.
   */
  async teamDone(id: string): Promise<void> {
    const task = store.get(id);
    if (!task) return;
    const names = this.teams.close(id);
    store.update(id, { teamLead: undefined });
    store.addActivity(id, `agent team closed${names.length ? ` (${names.join(', ')})` : ''}`);
    const worktree = task.worktree;
    const repo = task.repo ?? this.cfg.repos[0];
    if (!worktree || !existsSync(worktree)) {
      store.update(id, { status: 'interrupted' });
      return;
    }
    const base = `${repo.remote ?? 'origin'}/${repo.prBase ?? repo.defaultBranch}`;
    const git = (args: string[]) => promisify(execFile)('git', args, { cwd: worktree }).then((r) => r.stdout.trim()).catch(() => '');
    const [ahead, dirty] = await Promise.all([git(['rev-list', '--count', `${base}..HEAD`]), git(['status', '--porcelain'])]);
    if (!Number(ahead) && !dirty) {
      store.update(id, { status: 'interrupted' });
      store.addActivity(id, 'nothing committed — parked; T opens the team again, r hands it to an agent');
      return;
    }
    const controller = new AbortController();
    this.aborts.set(id, controller);
    try {
      const knownPr = task.prs.find((pr) => pr.number === task.pinnedPr) ?? task.prs.find((pr) => pr.state === 'OPEN');
      await this.reviewBeforePublishing(id, worktree, repo, task.issue, knownPr, controller, this.cfg.taskReviews.auto ? undefined : 0);
      if (controller.signal.aborted) throw new Error('cancelled');
      await pollPrs(this.cfg, this);
      const prs = store.get(id)?.prs ?? [];
      if (prs.some((pr) => pr.state === 'OPEN')) store.setStatus(id, 'pr_open');
      else if (prs.length && prs.every((pr) => pr.state === 'MERGED')) store.setStatus(id, 'done');
      else store.update(id, { status: 'error', error: 'the team\'s work was reviewed but no open PR turned up (check activity)' });
      notify(this.cfg, task.issue.identifier, 'team work published', store.get(id)?.prs[0]?.url ?? task.issue.url);
    } catch (err) {
      if (this.suspended.delete(id)) {
        store.update(id, { status: 'interrupted', error: undefined });
        return;
      }
      store.update(id, { status: 'error', error: String((err as Error)?.message ?? err).slice(0, 200) });
    } finally {
      this.aborts.delete(id);
    }
  }

  /** Abort a live session but park it as `interrupted` (for interactive attach). */
  suspend(id: string): boolean {
    const controller = this.aborts.get(id);
    if (!controller) return false;
    this.suspended.add(id);
    controller.abort();
    return true;
  }

  /** Abort a live session; task lands in error state with a cancel note. */
  cancel(id: string): boolean {
    // queued/blocked tasks have no live session — pull them out directly
    const qi = this.queue.indexOf(id);
    if (qi !== -1) this.queue.splice(qi, 1);
    const controller = this.aborts.get(id);
    if (controller) {
      controller.abort();
      store.addActivity(id, 'cancelled by user');
      return true;
    }
    const task = store.get(id);
    // a manually dispatched task has no controller to abort: it sits in Working
    // with a worktree and no agent, so it cancels like a queued one
    if (task && (task.awaitingStart || ['queued', 'blocked'].includes(task.status))) {
      // operator stop is not a failure — park it resumable, not in Failed
      store.update(id, {
        status: 'interrupted',
        awaitingStart: undefined,
        error: undefined,
        blockedBy: undefined,
        endedAt: Date.now(),
      });
      store.addActivity(id, 'cancelled before start — r to requeue');
      return true;
    }
    return false;
  }

  /**
   * Resume an interrupted/errored task. With a saved session id the SDK
   * continues the original transcript; otherwise the work pass restarts.
   *
   * Every branch says what it did. `r` reaches the daemon fire-and-forget, so
   * a view that toasted on its own reported a requeue it had no way to know
   * about — and on a card that was never stopped (a PR open, an agent already
   * live) that toast was simply false, which reads as the key being broken.
   */
  resume(id: string) {
    const task = store.get(id);
    if (!task) return;
    const ident = task.issue.identifier;
    // a tracking parent has no work of its own to resume; running it means
    // coordinating the family (experimental — otherwise r stays a no-op)
    if (task.status === 'tracking') {
      if (!this.wake(id)) this.toast(`${ident}: coordination is off`, 'info');
      return;
    }
    // a manually dispatched task sits in Working with no agent: r is how you
    // hand it over once your skeleton is in place
    if (task.awaitingStart) {
      store.update(id, { awaitingStart: undefined, status: 'queued' });
      store.addActivity(id, 'starting the agent on the prepared worktree');
      this.toast(`${ident}: starting the agent on the prepared worktree`, 'ok');
      this.queue.push(id);
      this.pump();
      return;
    }
    if (task.question) {
      // a live agent is waiting on an answer, not a restart
      this.toast(`${ident} is waiting on an answer — a`, 'info');
      return;
    }
    if (!RESUMABLE.includes(task.status)) {
      this.toast(`${ident}: ${NOT_RESUMABLE[task.status] ?? 'nothing to resume'}`, 'info');
      return;
    }
    store.update(id, { status: 'queued', error: undefined, endedAt: undefined, blockedBy: undefined });
    store.addActivity(id, task.sessionId ? 'resuming session' : 'restarting');
    this.toast(`${ident}: ${task.sessionId ? 'resuming its session' : 'restarting'}`, 'ok');
    this.queue.push(id);
    this.pump();
  }

  /**
   * Start a blocked task anyway. The blockers stay on the task as merge-order
   * dependencies: the work happens in parallel, the PR stays draft until they
   * land, and the agent is told what it is building ahead of.
   */
  force(id: string): boolean {
    const task = store.get(id);
    if (!task || task.status !== 'blocked') return false;
    const deps = (task.blockedBy ?? []).map((b) => ({ ...b, kind: 'merge' as const }));
    store.update(id, { status: 'queued', blockedBy: deps, error: undefined, endedAt: undefined });
    store.addActivity(
      id,
      deps.length
        ? `forced past ${deps.map((d) => d.identifier).join(', ')} — they must still merge first`
        : 'forced past blockers',
    );
    this.queue.push(id);
    this.pump();
    return true;
  }

  enqueue(
    issues: Issue[],
    opts?: { instructions?: string; model?: string; repo?: RepoConfig; skipTriage?: boolean; manual?: boolean },
  ) {
    for (const issue of issues) {
      if (store.get(issue.id)) continue;
      const task: Task = {
        issue,
        status: 'queued',
        activity: [],
        subtasks: [],
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        checks: [],
        prs: [],
        costUsd: 0,
        instructions: opts?.instructions,
        model: opts?.model,
        // No repo named means triage picks it, and triage is the only thing
        // that can — so the two cannot both be honoured. Enforced here rather
        // than only in the form, because `skipTriage` also arrives from a
        // config default and from re-dispatch, and a task that skipped triage
        // without a repo would silently run in whichever repo happened to be
        // first in the allowlist.
        skipTriage: opts?.repo || this.cfg.repos.length === 1 ? opts?.skipTriage : false,
        awaitingStart: opts?.manual || undefined,
        repo: (({ name, path, defaultBranch, remote, pushRemote, prBase, worktreeRoot }) => ({ name, path, defaultBranch, remote, pushRemote, prBase, worktreeRoot }))(
          opts?.repo ?? this.cfg.repos[0],
        ),
      };
      store.upsert(task);
      if (opts?.instructions) store.addActivity(issue.id, `instructions: ${opts.instructions.slice(0, 100)}`);
      if (opts?.model) store.addActivity(issue.id, `model: ${opts.model}`);
      if (opts?.repo) {
        store.addActivity(issue.id, `repo: ${opts.repo.name}`);
        if (opts.skipTriage) store.addActivity(issue.id, 'triage skipped by operator');
      } else if (this.cfg.repos.length > 1) {
        // say which repo the worktree is being cut in, because the board will
        // show it until triage moves the task — and it is a placeholder, not a
        // decision anyone made
        store.addActivity(
          issue.id,
          `repo: auto — triage chooses; starting in ${this.cfg.repos[0].name}${opts?.skipTriage ? ' (triage kept: it is what picks the repo)' : ''}`,
        );
      } else if (opts?.skipTriage) {
        store.addActivity(issue.id, 'triage skipped by operator');
      }
      // dispatch = mine + in progress, immediately (not when an agent slot frees up)
      const viewer = this.viewer;
      if (viewer && issue.assigneeId !== viewer.id) {
        void providerFor(this.cfg).assign(issue.id, viewer.id)
          .then(() => store.addActivity(issue.id, `assigned to ${viewer.displayName}`))
          .catch((err) => store.addActivity(issue.id, `assign failed: ${String(err).slice(0, 80)}`));
      }
      void syncIssueState(this.cfg, issue, 'started');
      if (opts?.manual) {
        // the whole point is to get a checkout without an agent in it; blockers
        // aren't consulted because nothing is going to run yet either way
        void this.prepareOnly(issue.id);
        continue;
      }
      // respect Linear "blocks" relations: park behind unresolved blockers
      void (providerFor(this.cfg).capabilities.blockers
        ? providerFor(this.cfg).blockers(issue.id)
        : Promise.resolve([]))
        .catch(() => [])
        .then((blockers) => {
          const open = (blockers || []).filter((b) => !b.done && store.get(b.id)?.status !== 'done');
          if (store.get(issue.id)?.status !== 'queued') return; // already picked up/cancelled
          if (open.length) {
            store.update(issue.id, {
              status: 'blocked',
              blockedBy: open.map(({ id: bid, identifier }) => ({ id: bid, identifier, kind: 'start' as const })),
            });
            store.addActivity(issue.id, `blocked by ${open.map((b) => b.identifier).join(', ')}`);
          } else {
            this.queue.push(issue.id);
            this.pump();
          }
        });
    }
  }

  /**
   * Re-dispatch a task from scratch in a (possibly different) repo: fresh
   * worktree, fresh session, fresh triage. Keeps instructions/model/activity.
   * The old worktree (in the old repo) is left behind for inspection.
   */
  redispatch(id: string, repo: RepoConfig, opts?: { retriage?: boolean; skipTriage?: boolean }): boolean {
    const task = store.get(id);
    if (!task || this.aborts.has(id) || this.queue.includes(id)) return false;
    // a successful triage travels with the task unless the operator asks for a redo
    const keepTriage = !opts?.retriage && task.verdict?.verdict === 'do';
    // same repo: known/pinned PRs stay so the requeued agent adopts them;
    // different repo: they belong to the old repo and would mislead
    const repoChanged = repo.path !== (task.repo?.path ?? this.cfg.repos[0].path);
    store.update(id, {
      repo: { name: repo.name, path: repo.path, defaultBranch: repo.defaultBranch, remote: repo.remote, pushRemote: repo.pushRemote, prBase: repo.prBase, worktreeRoot: repo.worktreeRoot },
      status: 'queued',
      sessionId: undefined,
      // the wiped pointer stays recoverable (TaskView shows previous sessions)
      sessionHistory: task.sessionId
        ? [...(task.sessionHistory ?? []), { sessionId: task.sessionId, worktree: task.worktree, at: Date.now() }].slice(-5)
        : task.sessionHistory,
      worktree: undefined,
      branch: undefined,
      verdict: keepTriage ? task.verdict : undefined,
      // explicit operator choice wins; keep-plan implies skipping the triage pass
      skipTriage: opts?.skipTriage ?? (keepTriage ? true : task.skipTriage),
      subtasks: [],
      checks: [],
      prs: repoChanged ? [] : task.prs,
      pinnedPr: repoChanged ? undefined : task.pinnedPr,
      error: undefined,
      blockedBy: undefined,
      endedAt: undefined,
      retried: false,
      ciFixAttempted: false,
    });
    store.addActivity(
      id,
      `re-dispatched in repo ${repo.name}${keepTriage ? ' (keeping triage plan)' : opts?.skipTriage ? ' (triage skipped)' : ' (fresh triage)'}`,
    );
    this.queue.push(id);
    this.pump();
    return true;
  }

  /**
   * Refresh `tracking` parents (issues handled entirely by their sub-issues):
   * update sub-issue progress, complete the parent when every sub lands, and
   * auto-convert failed/escalated parents that have Linear sub-issues and no
   * PRs of their own — no agent tokens needed to close those out.
   */
  async refreshTracking() {
    for (const task of store.list()) {
      const candidate =
        task.status === 'tracking' ||
        (['error', 'escalated'].includes(task.status) && !task.prs.length);
      if (!candidate) continue;
      if (!providerFor(this.cfg).capabilities.subIssues) continue;
      const subs = await providerFor(this.cfg).subIssues(task.issue.id).catch(() => null);
      if (!subs || !subs.length) continue;
      const subIssues = subs.map((s) => ({
        id: s.id,
        identifier: s.identifier,
        title: s.title,
        done:
          s.stateType === 'completed' ||
          s.stateType === 'canceled' ||
          store.get(s.id)?.status === 'done',
      }));
      // a sub-issue nobody has started, on a parent set up to run them: the
      // Linear state is the guard, so a task dropped by retention long after
      // it finished can't be resurrected here
      {
        const fresh = autoDispatchable(task, subs, this.cfg.autoDispatchSubs);
        if (fresh.length) {
          // bounded per sweep: nobody is watching a 60s timer, and a bulk
          // import shouldn't assign twenty issues to you at once
          const batch = fresh.slice(0, AUTO_DISPATCH_BATCH);
          const repo = this.cfg.repos.find((r) => r.path === task.repo?.path);
          this.enqueue(batch, { repo });
          store.addActivity(
            task.issue.id,
            `auto-dispatched ${batch.map((i) => i.identifier).join(', ')}` +
              (fresh.length > batch.length ? ` (${fresh.length - batch.length} more next sweep)` : ''),
          );
          this.toast(`${task.issue.identifier}: dispatched ${batch.length} new sub-issue(s)`, 'ok');
        }
      }

      const allDone = subIssues.every((s) => s.done);
      const nextStatus = allDone ? 'done' : 'tracking';
      const changed =
        task.status !== nextStatus || JSON.stringify(subIssues) !== JSON.stringify(task.subIssues);
      if (!changed) continue;
      if (task.status !== 'tracking' && !allDone) {
        store.addActivity(task.issue.id, `tracking ${subIssues.length} sub-issues`);
      }
      store.update(task.issue.id, { status: nextStatus, subIssues, error: undefined });
      if (allDone && task.status !== 'done') {
        store.addActivity(task.issue.id, 'all sub-issues done');
        notify(this.cfg, task.issue.identifier, 'all sub-issues done', task.issue.url);
      }
    }
  }

  /**
   * Park tasks whose Linear issue was closed by a human: abort any live agent
   * and move them to the Done column. Cancelled keeps its own distinct look;
   * completed lands as plain done. colinear never sets either state itself
   * (state sync only moves issues to started/review), so both always mean the
   * operator closed it out and whatever the board thinks is stale.
   */
  async sweepClosed() {
    const open = store.list().filter((t) => !['done', 'cancelled'].includes(t.status));
    if (!open.length) return;
    const fresh = await providerFor(this.cfg).issuesByIds(open.map((t) => t.issue.id)).catch(() => null);
    if (!fresh) return;
    for (const issue of fresh) {
      const closed =
        issue.stateType === 'canceled' ? 'cancelled' : issue.stateType === 'completed' ? 'done' : undefined;
      if (!closed) continue;
      if (!store.get(issue.id)) continue;
      this.cancel(issue.id); // dequeue / abort; the status below wins the race
      store.update(issue.id, {
        status: closed,
        issue,
        error: undefined,
        question: undefined,
        blockedBy: undefined,
        endedAt: store.get(issue.id)?.endedAt ?? Date.now(),
      });
      store.addActivity(issue.id, `issue ${closed === 'done' ? 'completed' : 'cancelled'} in Linear`);
    }
  }

  /**
   * Dispatch issues that opted in by label. Capped per sweep like the
   * sub-issue sweep — a bulk labelling lands as a trickle, not a stampede.
   */
  private async sweepLabels() {
    const perTeam = this.cfg.autoDispatchLabels;
    if (!perTeam) return;
    // the map is the scope: each team is swept for its own labels, and a team
    // with no entry is never touched. Labels aren't namespaced, so "agent"
    // meaning dispatch in CLOUD says nothing about what it means in SAS.
    const eligible: Array<{ issue: Issue; label: string }> = [];
    for (const [team, labels] of Object.entries(perTeam)) {
      const found = await providerFor(this.cfg)
        .filteredIssues({ scope: team, labels })
        .catch(() => [] as Issue[]);
      for (const issue of labelDispatchable(found, this.viewer?.id)) {
        eligible.push({ issue, label: issue.labels.find((l) => labels.includes(l.name))?.name ?? labels[0] });
      }
    }
    if (!eligible.length) return;
    // one cap across every team — a bulk labelling lands as a trickle
    const batch = eligible.slice(0, 3);
    for (const { issue, label } of batch) {
      this.enqueue([issue]);
      store.addActivity(issue.id, `auto-dispatched by label "${label}"`);
    }
    this.toast(
      `label dispatch: started ${batch.map((b) => b.issue.identifier).join(', ')}` +
        (eligible.length > batch.length ? ` (${eligible.length - batch.length} more next sweep)` : ''),
      'ok',
    );
  }

  /**
   * Drop finished work older than the retention window. Only terminal states
   * go — nothing with an agent, a question, or an open PR — and the window is
   * also what the header's totals cover, so the two can't disagree.
   */
  sweepRetention() {
    const days = this.cfg.retentionDays;
    if (!days) return; // 0 keeps everything
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    // the same predicates :gc offers to forget by hand — see gc.ts
    for (const task of store.list()) {
      if (!isSettledTask(task) || settledAt(task) > cutoff) continue;
      store.delete(task.issue.id);
      log(`retention: forgot ${task.issue.identifier} (${task.status})`);
    }
    for (const review of store.listReviews()) {
      if (!isSettledReview(review) || settledAt(review) > cutoff) continue;
      store.deleteReview(review.id);
      log(`retention: forgot review ${review.id} (${review.status})`);
    }
  }

  /** Re-check blocked tasks; queue the ones whose Linear blockers finished. */
  /**
   * Apply the board's edit modal. The decision of whether an agent still
   * needs to run depends on what re-polling finds, so the whole sequence
   * belongs here rather than split across the wire.
   */
  async applyEdits(id: string, edits: TaskEdits) {
    const task = store.get(id);
    if (!task) return;
    const pinChanged = edits.pinnedPr !== task.pinnedPr;
    const repoChanged = edits.repo.path !== (task.repo?.path ?? this.cfg.repos[0].path);
    const { name, path, defaultBranch, remote, pushRemote, prBase, worktreeRoot } = edits.repo;
    store.update(id, {
      instructions: edits.instructions,
      model: edits.model,
      pinnedPr: edits.pinnedPr,
      // tri-state: undefined = keep plan chosen, leave the stored flag alone
      ...(edits.skipTriage !== undefined ? { skipTriage: edits.skipTriage } : {}),
      // also tri-state, but here undefined is a real choice: "follow config"
      autoRebase: edits.autoRebase,
      autoDispatchSubs: edits.autoDispatchSubs,
      // persist the repo even without a requeue: PR matching polls per repo,
      // so a pin can only resolve once the task points at the right one
      ...(repoChanged ? { repo: { name, path, defaultBranch, remote, pushRemote, prBase, worktreeRoot } } : {}),
    });
    const ident = task.issue.identifier;
    if (pinChanged || repoChanged) {
      // drop the stale match and re-poll; if the pin resolves the task on its
      // own (PR merged -> done, PR open -> pr_open), no agent needs to run
      store.update(id, { prs: [] });
      await this.pollPrs();
      const after = store.get(id);
      if (after?.status === 'done') return this.toast(`${ident}: PR already merged — moved to Done`, 'ok');
      if (after?.status === 'pr_open' && !edits.requeue) {
        return this.toast(`${ident}: linked to open PR — no agent needed`, 'ok');
      }
    }
    if (edits.requeue || repoChanged) {
      if (['triage', 'working', 'checks'].includes(store.get(id)?.status ?? '')) {
        return this.toast('agent is live — x to cancel before requeueing', 'err');
      }
      if (this.redispatch(id, edits.repo, { retriage: edits.retriage, skipTriage: edits.skipTriage })) {
        this.toast(`${ident} requeued in ${edits.repo.name}`, 'ok');
      }
    } else {
      this.toast(`${ident} updated`, 'ok');
    }
  }

  /** Re-match PRs now (the UI asks for this after editing a pin or repo). */
  async pollPrs() {
    await pollPrs(this.cfg, this).catch(() => {});
  }

  async recheckBlocked() {
    // demo blockers are fabricated: the tracker has never heard of them, so a
    // re-check would report "no blockers" and start work the board says is parked
    if (isDemo(this.cfg)) return;
    this.sweepRetention();
    await this.sweepClosed().catch(() => {});
    await this.refreshTracking().catch(() => {});
    await this.sweepLabels().catch(() => {});
    // merge-order dependencies are tracked on every task, not just blocked ones:
    // the promote gate reads them long after the work is done
    for (const task of store.list()) {
      if (task.status !== 'blocked' && !task.blockedBy?.length) continue;
      if (!providerFor(this.cfg).capabilities.blockers) continue;
      const blockers = await providerFor(this.cfg).blockers(task.issue.id).catch(() => null);
      if (!blockers) continue;
      const kinds = new Map((task.blockedBy ?? []).map((b) => [b.id, b.kind]));
      const deps = blockers.map(({ id, identifier, done }) => ({
        id,
        identifier,
        kind: kinds.get(id) ?? ('start' as const),
        done: done || store.get(id)?.status === 'done',
      }));
      const holdingStart = deps.filter((d) => d.kind === 'start' && !d.done);

      if (task.status === 'blocked' && !holdingStart.length) {
        store.update(task.issue.id, { status: 'queued', blockedBy: deps.filter((d) => !d.done) });
        store.addActivity(task.issue.id, 'blockers resolved — queued');
        this.queue.push(task.issue.id);
        continue;
      }
      const next = deps.filter((d) => !d.done);
      if (JSON.stringify(next) !== JSON.stringify(task.blockedBy ?? [])) {
        store.update(task.issue.id, { blockedBy: next.length ? next : undefined });
      }
    }
    this.pump();
  }

  private pump() {
    while (this.running < this.cfg.concurrency && this.queue.length) {
      const id = this.queue.shift()!;
      this.running++;
      void this.runTask(id).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  /** what every session this dispatcher starts is allowed to do */
  private permissions() {
    return { mode: this.cfg.agentPermissionMode, deny: this.cfg.denyTools };
  }

  /** demo mode swaps the agent for a script; everything else is unchanged */
  private session: AgentBackend['runSession'] = (opts) => {
    // the fallback for this kind of session is attached here rather than at
    // each call site, so a new kind of dispatcher session cannot be added
    // without one. An explicit value in `opts` still wins.
    const scope = opts.agent?.kind ?? 'general';
    const withFallback = { fallbackModel: modelFor(this.cfg.fallbackModel, scope), ...opts };
    if (isDemo(this.cfg)) return demoSession(withFallback);
    // The runtime that owns the model runs it. It used to be the runtime for
    // this kind of session regardless, so a task given a Codex model (`m`, or
    // custom dispatch) was handed to Claude Code, which refused the name.
    const forScope = agentFor(this.cfg, scope);
    const owner = opts.model ? modelOwner(this.cfg, opts.model) : undefined;
    const backend = owner && owner !== forScope.name ? agentNamed(this.cfg, owner) : forScope;
    let run = withFallback;
    // a task's sessions answer to its name, so its family can message them directly
    if (!run.sessionName && this.messaging && opts.agent && NAMED_KINDS.includes(opts.agent.kind)) run = { ...run, sessionName: sessionNameFor(opts.agent.label) };
    // the scope's fallback is the scope runtime's model; another runtime cannot demote to it
    if (backend !== forScope && !opts.fallbackModel) run = { ...run, fallbackModel: undefined };
    // a session the runtime does not have — written by the other one, before
    // the model changed — cannot be resumed: start fresh rather than fail
    if (run.resume && !backend.sessionExists(run.cwd, run.resume)) {
      log(`${opts.agent?.label ?? 'session'}: ${backend.name} has no session ${run.resume.slice(0, 8)}… — starting fresh`);
      run = { ...run, resume: undefined };
    }
    return backend.runSession(run);
  };

  private checks(...args: Parameters<typeof runChecks>) {
    return isDemo(this.cfg) ? demoChecks() : runChecks(...args);
  }

  private callbacks(id: string): SessionCallbacks {
    return {
      onActivity: (line) => store.addActivity(id, line),
      onSessionId: (sessionId) => {
        const prev = store.get(id);
        // a resume that crashes after init still mints a new id — keep the
        // old pointer so the real transcript is always recoverable
        const history =
          prev?.sessionId && prev.sessionId !== sessionId
            ? [...(prev.sessionHistory ?? []), { sessionId: prev.sessionId, worktree: prev.worktree, at: Date.now() }].slice(-5)
            : prev?.sessionHistory;
        store.update(id, { sessionId, sessionHistory: history });
      },
      onUsage: (u) => {
        const task = store.get(id);
        if (!task) return;
        store.update(id, {
          tokens: {
            input: task.tokens.input + u.input,
            output: task.tokens.output + u.output,
            cacheRead: (task.tokens.cacheRead ?? 0) + u.cacheRead,
            cacheWrite: (task.tokens.cacheWrite ?? 0) + u.cacheWrite,
          },
        });
      },
      onQuestion: (question) => {
        const task = store.get(id);
        if (!task) return;
        notify(this.cfg, task.issue.identifier, `needs input: ${questionSummary(question).slice(0, 80)}`, task.issue.url);
        store.update(id, {
          question: {
            ...question,
            answer: (answers: string[]) => {
              store.update(id, {
                question: undefined,
                status: store.get(id)?.statusBeforeQuestion ?? 'working',
              });
              for (const [i, a] of answers.entries()) {
                store.addActivity(id, `↩ ${question.questions[i]?.header ?? 'answered'}: ${a.slice(0, 80)}`);
              }
              question.answer(answers);
            },
          },
          statusBeforeQuestion: task.status,
          status: 'needs_input',
        });
      },
    };
  }

  /**
   * The review cycle on a task's own worktree, before anything is pushed:
   * colinear reviews the branch where the agent left it, hands the findings
   * back on the same session to fix and commit, and goes again — up to
   * taskReviews.maxRounds, or until a round finds nothing to change. Then
   * one last turn publishes it: the push and the draft PR, or a push onto
   * the PR it already had.
   */
  private async reviewBeforePublishing(
    id: string,
    worktree: string,
    taskRepo: { defaultBranch: string; remote?: string; pushRemote?: string; prBase?: string },
    issue: Issue,
    knownPr: PrInfo | undefined,
    controller: AbortController,
    /** rounds to run; a team's work with taskReviews off runs none and is only published */
    rounds = this.cfg.taskReviews.maxRounds,
  ): Promise<void> {
    const max = rounds;
    const pushRemote = taskRepo.pushRemote ?? taskRepo.remote ?? 'origin';
    const upstream = taskRepo.remote ?? 'origin';
    const prBase = taskRepo.prBase ?? taskRepo.defaultBranch;
    store.setStatus(id, 'working');
    for (let round = 1; round <= max; round++) {
      if (controller.signal.aborted) return;
      const before = store.get(id);
      if (!before) return;
      store.addActivity(id, `local review, round ${round} of ${max}`);
      await reviewTask(this.cfg, { ...before, worktree }, { n: round, max });
      const reviewed = store.get(id);
      if (!reviewed) return;
      store.update(id, { autoReviewRounds: round });
      const findings = actionableFindings(reviewed.findings);
      if (!findings.length) {
        store.addActivity(id, `local review round ${round}: nothing to change`);
        break;
      }
      store.addActivity(id, `local review round ${round}: ${findings.length} comment${findings.length === 1 ? '' : 's'} handed back`);
      const revised = await this.session({
        agent: { kind: 'work', label: issue.identifier, origin: `colinear's local review, round ${round}` },
        prompt: localRevisePrompt(findings, round, max),
        cwd: worktree,
        callbacks: this.callbacks(id),
        ...modelsFor(this.cfg, 'work', store.get(id)?.model),
        resume: store.get(id)?.sessionId,
        abortController: controller,
        permissions: this.permissions(),
      });
      if (revised.spend) store.addSpend(id, revised.spend);
      store.update(id, { handedSha: reviewed.reviewedSha });
      if (revised.isError) {
        store.addActivity(id, `revising on round ${round} failed: ${revised.errors.join('; ').slice(0, 120)}`);
        break;
      }
    }
    if (controller.signal.aborted) return;
    store.addActivity(id, knownPr ? `reviewed locally — pushing to PR #${knownPr.number}` : 'reviewed locally — pushing and opening the draft PR');
    const published = await this.session({
      agent: { kind: 'work', label: issue.identifier, origin: 'publishing after the local review' },
      prompt: publishPrompt(issue, pushRemote, upstream, prBase, knownPr),
      cwd: worktree,
      callbacks: this.callbacks(id),
      ...modelsFor(this.cfg, 'work', store.get(id)?.model),
      resume: store.get(id)?.sessionId,
      abortController: controller,
      permissions: this.permissions(),
    });
    if (published.spend) store.addSpend(id, published.spend);
    store.update(id, { holdPush: undefined });
  }

  /**
   * A task that finished with no PR in its repo, whose agent reported one in
   * another configured repo — the work belonged there and the agent went
   * where it had to. Rather than failing work that exists, the task moves to
   * that repo (and the worktree there, if one was cut) and its PR is picked
   * up from it. True when it moved.
   */
  private async followPrElsewhere(id: string, repoPath: string): Promise<boolean> {
    const task = store.get(id);
    if (!task) return false;
    const urls = task.activity.slice(-40).join('\n').match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g) ?? [];
    for (const url of [...new Set(urls)].reverse()) {
      const slug = url.replace('https://github.com/', '').split('/').slice(0, 2).join('/');
      const repo = await repoForSlug(this.cfg, slug).catch(() => undefined);
      if (!repo || repo.path === repoPath) continue;
      const there = join(repo.worktreeRoot, task.issue.identifier);
      store.update(id, {
        repo: { name: repo.name, path: repo.path, defaultBranch: repo.defaultBranch, remote: repo.remote, pushRemote: repo.pushRemote, prBase: repo.prBase, worktreeRoot: repo.worktreeRoot },
        ...(existsSync(there) ? { worktree: there } : {}),
      });
      store.addActivity(id, `its PR is in ${repo.name} (${url}) — the task follows it there`);
      await pollPrs(this.cfg, this);
      if (store.get(id)?.prs.length) return true;
    }
    return false;
  }

  private async runTask(id: string) {
    const task = store.get(id);
    if (!task) return;
    let issue = task.issue;
    let stopSubtaskPoll: (() => void) | undefined;
    const controller = new AbortController();
    this.aborts.set(id, controller);
    const mode = this.modes.get(id);
    this.modes.delete(id);
    if (mode === 'coordinate') {
      try {
        await this.runCoordinator(id, controller);
      } finally {
        this.aborts.delete(id);
      }
      return;
    }
    // all PRs merged = the work already landed; never burn an agent on it
    if (mode === undefined && task.prs.length && task.prs.every((pr) => pr.state === 'MERGED')) {
      store.update(id, { status: 'done', error: undefined });
      store.addActivity(id, 'PR(s) already merged — nothing to run');
      void this.recheckBlocked();
      return;
    }
    const resumeSession = task.sessionId && task.worktree && existsSync(task.worktree) ? task.sessionId : undefined;
    try {
      store.update(id, {
        // maintenance runs against a PR that already exists: moving the card
        // back to Working would read as the feature being rewritten
        ...(mode ? {} : { status: resumeSession || task.skipTriage ? 'working' : 'triage' }),
        startedAt: task.startedAt ?? Date.now(),
        endedAt: undefined,
      });
      // refresh the issue snapshot: persisted tasks carry dispatch-time data,
      // which goes stale (edited descriptions, parent links added later)
      const freshIssue = (await providerFor(this.cfg).issuesByIds([issue.id]).catch(() => []))[0];
      if (freshIssue) {
        issue = freshIssue;
        store.update(id, { issue: freshIssue });
      }
      // sub-issue agents get the family picture: parent goal + sibling scopes,
      // so parallel agents don't overlap or wander across boundaries
      let family: IssueFamily | undefined;
      if (issue.parent) {
        const [parentIssue, siblings] = await Promise.all([
          providerFor(this.cfg).issuesByIds([issue.parent.id]).then((r) => r[0]).catch(() => undefined),
          providerFor(this.cfg).subIssues(issue.parent.id).catch(() => undefined),
        ]);
        family = { parent: parentIssue, siblings: siblings?.filter((s) => s.id !== issue.id) };
      }
      store.addActivity(id, 'creating worktree');
      let taskRepo = task.repo ?? this.cfg.repos[0];
      // adopt an existing PR (operator-pinned first, else any open one):
      // work happens on its branch and the agent is told not to open another
      const knownPr =
        task.prs.find((pr) => pr.number === task.pinnedPr) ??
        task.prs.find((pr) => pr.state === 'OPEN');
      if (knownPr) store.addActivity(id, `adopting PR #${knownPr.number} (${knownPr.headRefName})`);
      // demo mode has no repo to cut a worktree from, and running git here
      // would be the one thing in it that touches your machine
      let { worktree, branch } = isDemo(this.cfg)
        ? demoWorktree(issue)
        : await this.ensureWorktree(issue, taskRepo, knownPr?.headRefName, (line) => store.addActivity(id, line));
      store.update(id, { worktree, branch });

      let plan: string | undefined;
      if (!resumeSession && task.skipTriage) {
        // a kept triage plan (e.g. repo re-dispatch) still feeds the work pass
        plan = store.get(id)?.verdict?.plan;
        store.addActivity(id, plan ? 'work pass (existing triage plan)' : 'work pass (triage skipped)');
      }
      // EXPERIMENTAL coordination channel, one per issue family: a sub-issue
      // joins its parent's, a tracking parent hosts its own. Sub-issue triage
      // joins too — scope questions surface earliest there.
      const sessionChannels = experimentOn(this.cfg, 'coordination')
        ? channelsFor(issue, store.get(id)?.subIssues?.length ? issue.identifier : undefined)
        : undefined;
      if (!resumeSession && !task.skipTriage) {
        store.addActivity(id, 'triage pass');
        const triageChannels = issue.parent ? sessionChannels : undefined;
        const triage = await this.session({
          agent: { kind: 'triage', label: task.issue.identifier, origin: mode === 'fixci' ? 'CI failing' : mode === 'rebase' ? 'PR conflicted' : 'dispatch' },
          prompt: `${triagePrompt(issue, this.cfg.repos, store.get(id)?.instructions, guidanceFor(this.cfg.guidance, 'triage'), this.cfg.autoSplit && !issue.parent)}\n${familyBlock(issue, family, this.messaging)}${triageChannels ? channelBlock(triageChannels) : ''}`,
          cwd: worktree,
          callbacks: this.callbacks(id),
          outputSchema: triageSchema(this.cfg.repos.map((r) => r.name)),
          ...modelsFor(this.cfg, 'triage', store.get(id)?.model),
          maxTurns: 40,
          abortController: controller,
          permissions: this.permissions(),
          channels: triageChannels,
        });
        if (triage.spend) store.addSpend(id, triage.spend);
        if (triage.isError) throw new Error(`triage failed: ${triage.errors.join('; ')}`);

        const verdict = triage.structured as TriageVerdict;
        store.update(id, { verdict });
        if (verdict.verification) store.addActivity(id, `verification: ${verdict.verification}`);

        // triage routes the work: switch repo (fresh worktree) if it picked another
        const chosen = verdict.repo && this.cfg.repos.find((r) => r.name === verdict.repo);
        if (verdict.repo && !chosen) {
          store.addActivity(id, `triage picked unknown repo "${verdict.repo}" — staying in ${taskRepo.name}`);
        } else if (chosen && chosen.path === taskRepo.path) {
          store.addActivity(id, `triage confirmed repo ${taskRepo.name}`);
        }
        if (chosen && chosen.path !== taskRepo.path) {
          store.addActivity(id, `triage routed to repo ${chosen.name}`);
          taskRepo = chosen;
          ({ worktree, branch } = isDemo(this.cfg)
            ? demoWorktree(issue)
            : await this.ensureWorktree(issue, chosen, undefined, (line) => store.addActivity(id, line)));
          store.update(id, {
            worktree,
            branch,
            repo: { name: chosen.name, path: chosen.path, defaultBranch: chosen.defaultBranch, remote: chosen.remote, pushRemote: chosen.pushRemote, prBase: chosen.prBase, worktreeRoot: chosen.worktreeRoot },
          });
        }
        if (await this.autoSplit(id, verdict)) return;
        if (verdict.verdict !== 'do') {
          // a too_big / needs_info verdict is a human decision — park it with
          // the questions, not the failures
          store.setStatus(id, 'needs_input');
          store.addActivity(id, `needs your input (${verdict.verdict}): ${verdict.reason.slice(0, 100)}`);
          notify(this.cfg, issue.identifier, `needs input: ${verdict.verdict}`, issue.url);
          return;
        }
        plan = verdict.plan;
        store.setStatus(id, 'working');
        store.addActivity(id, 'work pass');
      }

      stopSubtaskPoll = this.pollSubtasks(id, worktree);
      const current = store.get(id) ?? task;
      // messages typed while nothing was running ride into the opening prompt;
      // clear them here so a later session doesn't replay old instructions
      const queued = store.get(id)?.inbox ?? [];
      if (queued.length) store.update(id, { inbox: undefined });
      const ctx =
        taskContext(current, taskRepo, branch, family, guidanceFor(this.cfg.guidance, 'work'), this.messaging) +
        (sessionChannels ? channelBlock(sessionChannels) : '') +
        operatorBlock(queued);
      // the mailbox keeps this session open between turns, so `M` can reach it
      const inbox = new SessionInbox();
      this.inboxes.set(id, inbox);
      // maintenance is a different animal from development: it runs against an
      // open PR, which is what the board's blinking dot says too — and it is
      // the kind of work an operator most often wants on a cheaper model, so
      // the same distinction picks the model
      const workScope = mode === 'fixci' || mode === 'rebase' || mode === 'revise' ? 'maintenance' : 'work';
      // Review before publishing: a fresh work pass commits locally and stops,
      // colinear reviews the worktree and hands back what it finds, and only
      // then is the branch pushed. Not for the CI tier, whose whole point is
      // pushing early so CI runs, nor in demo mode. A session resumed after a
      // restart keeps whatever its pass was told.
      const holdPush = isDemo(this.cfg)
        ? false
        : resumeSession
          ? Boolean(current.holdPush)
          : !mode && reviewsLocally(this.cfg, current.verdict?.verification);
      if (holdPush !== Boolean(current.holdPush)) store.update(id, { holdPush: holdPush || undefined });
      const work = await this.session({
        agent: {
          kind: workScope,
          label: task.issue.identifier,
          origin:
            mode === 'fixci'
              ? 'CI failing'
              : mode === 'rebase'
                ? 'PR conflicted'
                : mode === 'revise'
                  ? 'your review of the branch'
                  : mode === 'resume'
                    ? 'you resumed it'
                    : 'dispatch',
        },
        prompt:
          mode === 'rebase'
            ? rebasePrompt(ctx, issue, current.prs, taskRepo.prBase ?? taskRepo.defaultBranch, taskRepo.remote ?? 'origin', taskRepo.pushRemote ?? taskRepo.remote ?? 'origin')
            : mode === 'fixci'
              ? ciFixPrompt(ctx, issue, current.prs)
              : mode === 'revise'
                ? revisePrompt(ctx, current.prs)
              : resumeSession && queued.length
                ? `${ctx}\n\nYou were idle and the operator sent you the message(s) above. Deal with them — check ${SUBTASKS_FILE} and git status to reorient first if you need to. If a message asks for a change, make it and push; if it only asks a question, answer it and stop. PRs stay DRAFT whatever a message says: never run "gh pr ready" — promoting a PR is the operator's own decision, made in colinear.${knownPr ? ` The PR for this issue is #${knownPr.number} (branch "${knownPr.headRefName}") — push further commits there; do NOT open a new PR.` : ''}`
                : resumeSession
                ? `${ctx}\n\ncolinear was restarted and your session was interrupted. Review where you left off (check ${SUBTASKS_FILE}, git status, and your last steps) and finish the task, following all the original requirements.${knownPr ? ` The PR for this issue is #${knownPr.number} (branch "${knownPr.headRefName}") — push further commits there; do NOT open a new PR.` : ''}`
                : workPrompt(ctx, issue, taskRepo.pushRemote ?? taskRepo.remote ?? 'origin', taskRepo.remote ?? 'origin', taskRepo.prBase ?? taskRepo.defaultBranch, current.verdict?.verification, task.skipTriage, knownPr, holdPush),
        cwd: worktree,
        callbacks: this.callbacks(id),
        ...modelsFor(this.cfg, workScope, store.get(id)?.model),
        resume: resumeSession,
        abortController: controller,
        permissions: this.permissions(),
        channels: sessionChannels,
        inbox,
      });
      this.inboxes.delete(id);
      inbox.close();
      this.requeueUndelivered(id, inbox);
      if (work.spend) store.addSpend(id, work.spend);
      // PR polling is off in demo mode, so the PR a real agent would have
      // opened has to come from somewhere
      if (isDemo(this.cfg) && !work.isError && !store.get(id)?.prs.length) {
        store.update(id, { prs: [demoPullRequest(issue)] });
        store.addActivity(id, 'opened draft PR (demo — nothing was pushed)');
      }
      if (work.isError) {
        // auto-recovery: a spawn that died before its first assistant turn
        // clobbered the previous (good) session pointer at init — roll it
        // back, and retry once. Only when the superseded pointer belongs to
        // THIS worktree (a redispatch wipe is deliberate, don't undo it).
        const now = store.get(id);
        const prevPtr = now?.sessionHistory?.at(-1);
        if (work.assistantTurns === 0 && prevPtr && (!prevPtr.worktree || prevPtr.worktree === worktree)) {
          store.update(id, {
            sessionId: prevPtr.sessionId,
            sessionHistory: now!.sessionHistory!.slice(0, -1),
          });
          store.addActivity(id, `session crashed before starting — restored session ${prevPtr.sessionId.slice(0, 8)}…`);
          if (!now?.retried) {
            store.update(id, { status: 'queued', retried: true });
            store.addActivity(id, 'auto-retrying with the restored session in 5s');
            setTimeout(() => {
              this.queue.push(id);
              this.pump();
            }, 5_000);
            return;
          }
        }
        throw new Error(`work failed: ${work.errors.join('; ')}`);
      }

      // maintenance sessions run the repo's checks themselves, in the prompt —
      // re-running them here would flip the card to `checks` for no new signal
      const repoChecks = mode ? [] : (this.cfg.repos.find((r) => r.path === taskRepo.path)?.checks ?? this.cfg.checks);
      if (repoChecks.length) {
        store.setStatus(id, 'checks');
        store.addActivity(id, 'running checks');
        const results = await this.checks(repoChecks, worktree, controller.signal);
        store.update(id, { checks: results });
      }

      if (holdPush && !controller.signal.aborted) {
        await this.reviewBeforePublishing(id, worktree, taskRepo, issue, knownPr, controller);
        if (controller.signal.aborted) throw new Error('cancelled');
      }

      // decide the terminal status from actual PR state — setting done first
      // caused a visible done -> pr_open flicker (and stuck-done when the PR
      // wasn't matched)
      await pollPrs(this.cfg, this);
      const prs = store.get(id)?.prs ?? [];
      if (prs.some((pr) => pr.state === 'OPEN')) {
        store.setStatus(id, 'pr_open');
      } else if (prs.length && prs.every((pr) => pr.state === 'MERGED')) {
        store.setStatus(id, 'done');
      } else if (!prs.length && (await this.followPrElsewhere(id, taskRepo.path))) {
        // its PR turned up in another configured repo: the task now lives there
        const moved = store.get(id)?.prs ?? [];
        store.setStatus(id, moved.some((pr) => pr.state === 'OPEN') ? 'pr_open' : moved.length ? 'done' : 'pr_open');
      } else if (!prs.length) {
        store.update(id, { status: 'error', error: 'agent finished without an open PR (check activity)' });
      } else {
        store.setStatus(id, 'done');
      }
      notify(this.cfg, issue.identifier, 'agent finished', store.get(id)?.prs[0]?.url ?? issue.url);
      void this.recheckBlocked();
    } catch (err) {
      if (this.suspended.delete(id)) {
        store.update(id, { status: 'interrupted', error: undefined });
        store.addActivity(id, 'suspended — attached in terminal; press r to hand back to colinear');
        return;
      }
      // the cancelled-in-Linear sweep aborted us and already parked the task
      if (store.get(id)?.status === 'cancelled') return;
      const cancelled = controller.signal.aborted;
      // dead session pointer (transcript moved/deleted — e.g. the task was
      // re-routed to another repo and the old worktree's transcript can't be
      // found from the new cwd): retire it and restart fresh instead of
      // looping the same resume error on every r
      if (!cancelled && /No conversation found/i.test(String(err))) {
        const cur = store.get(id);
        store.update(id, {
          sessionId: undefined,
          sessionHistory: cur?.sessionId
            ? [...(cur.sessionHistory ?? []), { sessionId: cur.sessionId, worktree: cur.worktree, at: Date.now() }].slice(-5)
            : cur?.sessionHistory,
          status: 'queued',
          error: undefined,
        });
        store.addActivity(id, 'session transcript not found — pointer retired, restarting fresh');
        this.queue.push(id);
        this.pump();
        return;
      }
      const rateLimited = /529|overloaded|rate.?limit/i.test(String(err));
      if (!cancelled && rateLimited && !store.get(id)?.retried) {
        store.update(id, { status: 'queued', retried: true });
        store.addActivity(id, 'rate limited — retrying in 30s');
        setTimeout(() => {
          this.queue.push(id);
          this.pump();
        }, 30_000);
        return;
      }
      // a cancelled needs-input task must not keep its dead question around;
      // an operator stop parks as interrupted (resumable), never as a failure
      const now = store.get(id);
      // no verdict yet = stopped during triage: that transcript is a read-only
      // triage session, resuming it as the work pass would go sideways
      const midTriage = cancelled && !now?.verdict && !task.skipTriage;
      store.update(id, {
        status: cancelled ? 'interrupted' : 'error',
        error: cancelled ? undefined : String(err),
        question: undefined,
        ...(midTriage && now?.sessionId
          ? {
              sessionId: undefined,
              sessionHistory: [
                ...(now.sessionHistory ?? []),
                { sessionId: now.sessionId, worktree: now.worktree, at: Date.now() },
              ].slice(-5),
            }
          : {}),
      });
      store.addActivity(
        id,
        cancelled ? (midTriage ? 'stopped during triage — r restarts triage' : 'stopped — r to resume') : `error: ${String(err).slice(0, 200)}`,
      );
      if (!cancelled) {
        log(`task ${issue.identifier} failed: ${err}`);
        notify(this.cfg, issue.identifier, `error: ${String(err).slice(0, 80)}`);
      }
    } finally {
      this.aborts.delete(id);
      // a session that threw still has a registered mailbox; leaving it there
      // would swallow every later message into a stream nobody is reading
      const orphaned = this.inboxes.get(id);
      this.inboxes.delete(id);
      if (orphaned) {
        orphaned.close();
        this.requeueUndelivered(id, orphaned);
      }
      stopSubtaskPoll?.();
      // however a rebase ends — done, failed, aborted — it is no longer running
      // however it ended — done, failed, aborted — nothing is running now
      store.update(id, { endedAt: Date.now(), ...(store.get(id)?.maintenance ? { maintenance: undefined } : {}) });
    }
  }

  /** Agents maintain a checkbox list in .colinear-subtasks.md; poll and mirror it onto the card. */
  private pollSubtasks(id: string, worktree: string): () => void {
    const file = join(worktree, SUBTASKS_FILE);
    const read = () => {
      let content: string;
      try {
        content = readFileSync(file, 'utf8');
      } catch {
        return;
      }
      const subtasks: Subtask[] = [];
      for (const line of content.split('\n')) {
        const m = line.match(/^\s*[-*]\s*\[([ xX])\]\s*(.+)$/);
        if (m) subtasks.push({ done: m[1] !== ' ', text: m[2].trim() });
      }
      const task = store.get(id);
      if (task && JSON.stringify(subtasks) !== JSON.stringify(task.subtasks)) {
        store.update(id, { subtasks });
      }
    };
    read();
    const timer = setInterval(read, 2_000);
    return () => {
      clearInterval(timer);
      read();
    };
  }

  /**
   * Manual dispatch: cut the worktree, park the card in Working, start nothing.
   * The operator lays down whatever skeleton they wanted (a design doc, a file
   * layout) and `r` hands it to an agent — which reuses this same worktree, so
   * their work is what the agent finds.
   */
  private async prepareOnly(id: string) {
    const task = store.get(id);
    if (!task) return;
    try {
      const repo = task.repo ?? this.cfg.repos[0];
      store.addActivity(id, 'creating worktree');
      const { worktree, branch } = isDemo(this.cfg)
        ? demoWorktree(task.issue)
        : await this.ensureWorktree(task.issue, repo, undefined, (line) => store.addActivity(id, line));
      store.update(id, { status: 'working', worktree, branch, startedAt: Date.now() });
      store.addActivity(id, `worktree ready at ${worktree} — r starts the agent`);
    } catch (err) {
      store.update(id, { status: 'error', awaitingStart: undefined, error: String(err).slice(0, 300) });
      store.addActivity(id, `worktree failed: ${String(err).slice(0, 120)}`);
    }
  }

  private async ensureWorktree(
    issue: Issue,
    repoCfg: { path: string; defaultBranch: string; remote?: string; pushRemote?: string; worktreeRoot: string },
    /** adopt an existing PR: check out its head branch instead of a fresh one */
    branchOverride?: string,
    /** somewhere to say what had to be repaired on the way */
    note: (line: string) => void = () => {},
  ): Promise<{ worktree: string; branch: string }> {
    const { path: repo, defaultBranch, worktreeRoot } = repoCfg;
    const remote = repoCfg.remote ?? 'origin';
    const branch = branchOverride ?? providerFor(this.cfg).branchFor(issue);
    // git allows one checkout per branch: if some worktree (old path scheme,
    // manual checkout, attach shell) already has it, reuse that worktree.
    // A checkout that has been deleted out from under us is *still listed* —
    // and was still returned here, which is how a resume ended up starting an
    // agent in a directory that no longer existed. The lookup clears those.
    const found = await worktreeForBranch(repo, branch);
    for (const gone of found.cleared) {
      if (gone !== found.lost?.path) note(`cleared a stale worktree registration for ${gone}`);
    }
    if (found.lost) note(recoveryNote(branch, found.lost.head));
    const existing = found.path;
    if (existing && existing !== repo) {
      await this.excludeSubtasksFile(existing);
      return { worktree: existing, branch };
    }
    const worktree = join(worktreeRoot, issue.identifier);
    if (existsSync(worktree)) {
      if (branchOverride) {
        // adopting a PR into a pre-existing worktree: make sure it's on the PR's branch
        const { stdout } = await exec('git', ['-C', worktree, 'rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ({ stdout: '' }));
        if (stdout.trim() !== branchOverride) {
          const prRemote = repoCfg.pushRemote ?? remote;
          await exec('git', ['-C', repo, 'fetch', prRemote, branchOverride]).catch(() => {});
          await exec('git', ['-C', worktree, 'checkout', branchOverride]).catch(async () => {
            await exec('git', ['-C', worktree, 'checkout', '-b', branchOverride, `${prRemote}/${branchOverride}`]).catch(() => {});
          });
        }
      }
      return { worktree, branch };
    }

    mkdirSync(worktreeRoot, { recursive: true });
    if (branchOverride) {
      // the PR's branch lives on the push remote in a fork workflow
      const prRemote = repoCfg.pushRemote ?? remote;
      await exec('git', ['-C', repo, 'fetch', prRemote, branchOverride]).catch(() => {});
      try {
        await exec('git', ['-C', repo, 'worktree', 'add', worktree, branchOverride]);
      } catch {
        await exec('git', ['-C', repo, 'worktree', 'add', worktree, '-b', branchOverride, `${prRemote}/${branchOverride}`]);
      }
      await this.excludeSubtasksFile(worktree);
      return { worktree, branch };
    }
    await exec('git', ['-C', repo, 'fetch', remote, defaultBranch]);
    try {
      await exec('git', ['-C', repo, 'worktree', 'add', worktree, '-b', branch, `${remote}/${defaultBranch}`]);
    } catch {
      // branch already exists — attach the worktree to it instead
      await exec('git', ['-C', repo, 'worktree', 'add', worktree, branch]);
    }
    await this.excludeSubtasksFile(worktree);
    return { worktree, branch };
  }

  /** Keep the subtask scratch file out of git via the per-worktree exclude file. */
  /**
   * Keep colinear's own scratch files out of git, per worktree. Both of them:
   * the subtask checklist the agent writes, and the review document the
   * operator's read of the branch lands in — a review accidentally committed
   * to a PR is worse than no review at all.
   */
  private async excludeSubtasksFile(worktree: string) {
    try {
      // the COMMON git dir, not this worktree's. `info/exclude` is only ever
      // read from the shared one — writing it under
      // `.git/worktrees/<name>/info/` looks right, is what
      // `--absolute-git-dir` hands you in a linked worktree, and is silently
      // ignored, which left both scratch files showing up in every agent's
      // `git status` (and one `git add -A` away from being committed).
      const { stdout } = await exec('git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
      const excludePath = join(stdout.trim(), 'info', 'exclude');
      mkdirSync(dirname(excludePath), { recursive: true });
      const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
      for (const file of [SUBTASKS_FILE, REVIEW_FILE]) {
        if (!existing.includes(file)) appendFileSync(excludePath, `${file}\n`);
      }
    } catch {
      // non-fatal; the prompt also tells the agent not to commit it
    }
  }
}

function issueBlock(issue: Issue): string {
  return [
    `Linear issue ${issue.identifier}: ${issue.title}`,
    `URL: ${issue.url}`,
    '',
    'Description:',
    issue.description?.trim() || '(no description)',
  ].join('\n');
}

function instructionsBlock(instructions?: string): string {
  return instructions
    ? `\nSpecial instructions from the user (these take precedence over the defaults below when they conflict):\n${instructions}\n`
    : '';
}

interface RepoLike {
  name?: string;
  path: string;
  defaultBranch: string;
  remote?: string;
  pushRemote?: string;
  prBase?: string;
}

/** Everything the agent should know about this task, shared by all session prompts. */
interface IssueFamily {
  parent?: Issue;
  siblings?: Issue[];
}

/**
 * What this issue must land after. An agent that doesn't know it is building
 * ahead of something else reimplements it, or writes a PR nobody can order.
 */
function dependencyBlock(task: Task): string {
  const deps = (task.blockedBy ?? []).filter((d) => !d.done);
  if (!deps.length) return '';
  const merge = deps.filter((d) => d.kind === 'merge');
  const start = deps.filter((d) => d.kind === 'start');
  const lines = ['', '## Dependencies'];
  if (merge.length) {
    lines.push(
      `This issue must MERGE after: ${merge.map((d) => d.identifier).join(', ')}. That work is happening in parallel — possibly in another repository — and is not merged yet.`,
      '',
      'So: build against the current state of your base branch, and do not wait for it or reimplement what it provides. If you depend on something it introduces that does not exist yet, code against the interface it will expose and say so plainly in the PR body — state which issue must land (and deploy) first, and why. Never mark your PR ready; the operator promotes it once the dependency has shipped.',
    );
  }
  if (start.length) {
    lines.push(`Blocked by (not yet resolved): ${start.map((d) => d.identifier).join(', ')}.`);
  }
  return lines.join('\n');
}

/**
 * The channel an issue belongs to: its parent's family, or — for a parent
 * tracking sub-issues — its own. Nothing else gets one; a lone task has
 * nobody to coordinate with.
 */
function channelsFor(issue: Issue, ownFamily?: string): SessionChannels | undefined {
  const scopes: SessionChannels['scopes'] = [];
  const family = issue.parent?.identifier ?? ownFamily;
  if (family) scopes.push({ scope: 'family', id: `#${family}` });
  // a project channel reaches the agents you would otherwise never hear from:
  // different families, same release
  if (issue.projectName) scopes.push({ scope: 'project', id: projectChannel(issue.projectName) });
  return scopes.length ? { username: issue.identifier, scopes } : undefined;
}

/** Operator messages that arrived while nothing was running. */
function operatorBlock(messages: string[]): string {
  if (!messages.length) return '';
  return `

## Messages from the operator
These arrived while you weren't running. They come from the human running colinear and outrank the task description wherever they conflict.
${messages.map((m) => `- ${m}`).join('\n')}`;
}

function channelBlock(membership: SessionChannels): string {
  const family = membership.scopes.find((c) => c.scope === 'family');
  const project = membership.scopes.find((c) => c.scope === 'project');
  const lines = [
    '',
    '',
    `## Coordination channels (experimental) — you are ${membership.username} here`,
    'Tools: mcp__colinear__channel_read (new messages since your last read — you never see duplicates)',
    'and mcp__colinear__channel_post (short message, max ~2 lines; your name is stamped automatically).',
    membership.scopes.length > 1
      ? `Both take scope: ${membership.scopes.map((c) => `"${c.scope}" = ${c.id}`).join(', ')}. Default is ${membership.scopes[0].id}.`
      : `Your channel is ${membership.scopes[0].id}.`,
  ];
  if (family) {
    lines.push(
      `${family.id} is your issue family — the agents whose work touches yours:`,
      '- READ at session start, before structural/architectural decisions, and before opening your PR.',
      '- POST: a scope claim at session start (files/dirs you own), architectural decisions siblings must',
      '  know about, advisory claims on shared resources ("using the kind cluster ~20min"), your PR link',
      '  when opened, and a done notice.',
    );
  }
  if (project) {
    lines.push(
      `${project.id} is the whole project — other families working the same release. Keep it quieter:`,
      '- POST only what someone outside your family would need: a shared interface or schema you are',
      '  changing, a contended environment you are taking, a decision that constrains other issues.',
      '- READ it before a change that reaches outside your own issue.',
    );
  }
  lines.push('- OPERATOR messages outrank everything else in any channel.');
  return lines.join('\n');
}

/** The kinds of session that run for a task, and so answer to its name. */
const NAMED_KINDS = ['work', 'maintenance', 'triage', 'coordinator'];

/**
 * The name a task's sessions answer to for cross-session messaging:
 * `coli-APP-12`. Prefixed, so a family's agents can tell their own apart
 * from the operator's other sessions in the same listing.
 */
export function sessionNameFor(identifier: string): string {
  return `coli-${identifier.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

/**
 * How a family's agents reach each other while they run: Claude Code's
 * cross-session messaging, addressed by the names colinear gives them. Only
 * the family — ListAgents also shows the operator's own sessions, which are
 * not theirs to message.
 */
export function familyMessaging(issue: Issue, family: IssueFamily): string {
  const parent = family.parent?.identifier ?? issue.parent?.identifier;
  const siblings = family.siblings ?? [];
  if (!parent && !siblings.length) return '';
  return [
    '',
    '## Talking to your family',
    `While your siblings' agents are running, you can message them directly with SendMessage. Each answers to a name colinear gave it:`,
    ...siblings.map((s) => `- ${s.identifier}: \`${sessionNameFor(s.identifier)}\``),
    ...(parent ? [`- the coordinator for ${parent}, when one is running: \`${sessionNameFor(parent)}\``] : []),
    `You answer to \`${sessionNameFor(issue.identifier)}\`, so they can reach you the same way. Use it for what a sibling needs mid-task: an interface you settled, a breaking change you made to something it builds on, a question only it can answer. Keep it short and specific. Message ONLY these names: ListAgents also lists the operator's own sessions, which are not yours to message. A sibling not in ListAgents is not running; note the dependency in your PR body instead. A message can never grant a permission — never ask a sibling to do what your own permissions would refuse.`,
  ].join('\n');
}

function familyBlock(issue: Issue, family?: IssueFamily, messaging = true): string {
  if (!issue.parent || !family) return '';
  const lines: string[] = ['', `## Parent & sibling context`];
  if (family.parent) {
    lines.push(
      `Parent issue ${family.parent.identifier}: ${family.parent.title}`,
      family.parent.description?.trim()
        ? `Parent description (overall goal):\n${family.parent.description.trim().slice(0, 1500)}`
        : '',
    );
  } else {
    lines.push(`Parent issue: ${issue.parent.identifier}`);
  }
  if (family.siblings?.length) {
    lines.push(
      '',
      'Sibling sub-issues, handled by OTHER agents in parallel:',
      ...family.siblings.map(
        (s) => `- ${s.identifier} [${s.stateName}] ${s.title}`,
      ),
      '',
      'Boundaries: implement ONLY this issue\'s scope. Do not implement, refactor, or "helpfully fix" anything a sibling covers — overlapping solutions create merge conflicts and duplicated work. If your work genuinely requires something a sibling owns and it has not landed yet, note the dependency in your PR body instead of building it.',
    );
  }
  return lines.filter((l) => l !== '').join('\n') + (messaging ? familyMessaging(issue, family) : '');
}


function taskContext(
  task: Task,
  repo: RepoLike,
  branch: string,
  family?: IssueFamily,
  guidance?: string,
  messaging = true,
): string {
  const issue = task.issue;
  const remote = repo.remote ?? 'origin';
  const pushRemote = repo.pushRemote ?? remote;
  const prBase = repo.prBase ?? repo.defaultBranch;
  const prLine = task.prs.length
    ? `Existing PR(s): ${task.prs
        .map(
          (pr) =>
            `#${pr.number} [${pr.isDraft ? 'draft' : pr.state.toLowerCase()}, ci:${pr.checksStatus}${
              task.pinnedPr === pr.number ? ', PINNED by operator — this is the canonical PR' : ''
            }] ${pr.url}`,
        )
        .join('; ')}`
    : '';
  return [
    '## Task context',
    `Linear issue ${issue.identifier}: ${issue.title}`,
    `URL: ${issue.url}`,
    issue.parent ? `Parent issue: ${issue.parent.identifier} (this is a sub-issue of it)` : '',
    '',
    'Issue description:',
    issue.description?.trim() || '(no description)',
    '',
    `Repository: ${repo.name ?? repo.path} at ${repo.path}. You are in a dedicated git worktree on branch "${branch}". PRs target "${prBase}" on remote "${remote}"; pushes go to "${pushRemote}"${pushRemote !== remote ? ' (fork workflow)' : ''}.`,
    prLine,
    task.verdict
      ? `Triage verdict: ${task.verdict.verdict}${task.verdict.verification ? ` · verification tier: ${task.verdict.verification}` : ''} — ${task.verdict.reason}`
      : '',
    task.verdict?.plan ? `\nTriage plan:\n${task.verdict.plan}` : '',
    guidance ?? '',
    task.instructions
      ? `\nOperator instructions for THIS issue (these take precedence over the standing guidance and anything else):\n${task.instructions}`
      : '',
    dependencyBlock(task),
    familyBlock(task.issue, family, messaging),
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function triagePrompt(
  issue: Issue,
  repos: RepoConfig[],
  instructions?: string,
  guidance?: string,
  autoSplit = false,
): string {
  const roster = repos
    .map((r) => `- ${r.name} (${r.path}): ${r.description ?? '(no description)'}`)
    .join('\n');
  return `You are triaging a Linear issue before implementation. Investigate the codebase (read-only — do not modify files) to judge scope.

${issueBlock(issue)}${guidance ?? ''}
${instructionsBlock(instructions)}
Work for this team can live in any of these repositories:
${roster}

FIRST decide which repository this issue's work belongs in — return it as "repo" (one of: ${repos.map((r) => r.name).join(', ')}). Your current working directory is a worktree of one of them, but you can and should read the other repos at their listed paths to check where the relevant code actually lives. If you pick a different repo than your cwd, the work session will start there.

Decide one of:
- "do": clearly scoped, a single agent can complete it with one PR (or a small stack). Include a short implementation plan.
- "too_big": needs to be broken up into multiple issues. Explain why — AND include "subtasks": an ordered array of proposed sub-issues, each completable by one agent with one PR in ONE repository. Per subtask: title (actionable, self-contained), description (context + acceptance criteria, markdown — assume the reader has not seen this issue), optional priority (1 urgent … 4 low), repo (one of: ${repos.map((r) => r.name).join(', ')}), and blockedBy (array of zero-based indices of subtasks that must land first). ${
    autoSplit
      ? 'These are created in Linear and dispatched to agents as written, with no human review in between, and those agents skip triage — so each must stand on its own, name its repo correctly, and declare every dependency in blockedBy.'
      : 'The user will review, edit selection, and approve these into Linear.'
  }
- "needs_info": the issue is ambiguous or missing decisions only a human can make. State exactly what's missing.

Also decide HOW the change should be verified ("verification") — this repo may have expensive, contended local environments (shared clusters, personal cloud stacks, fixed local ports), so prefer the cheapest sufficient tier:
- "local-light": linters + unit tests near the change are sufficient. The default.
- "ci": the repository's CI covers this change. Before choosing this, read the CI configuration (.github/workflows/, buildkite, etc.) and confirm the jobs that exercise your changed area actually run on pull requests. Prefer this over heavyweight local verification when true.
- "needs-env": verification truly requires a local cluster, deployed stack, or other exclusive environment. Choose only when unavoidable.

Only use AskUserQuestion if a single quick answer would flip you from needs_info to do.`;
}

/**
 * Does this task get the review cycle on its own worktree, before it pushes?
 * The default for every tier. A CI-tier task pushes first instead only when
 * taskReviews.ciPushesFirst says so — then its PR is reviewed after the
 * push (sweepTaskReviews), so no task goes without a review.
 */
export function reviewsLocally(cfg: Config, verification?: Verification): boolean {
  const r = cfg.taskReviews;
  if (!r.auto || !r.beforePush) return false;
  return !(verification === 'ci' && r.ciPushesFirst);
}

function verificationBlock(verification?: Verification, holdPush?: boolean): string {
  switch (verification) {
    case 'ci':
      // held for the local review cycle, the push — and so CI — comes after it
      return holdPush
        ? `- Verification tier: CI. Run linters and fast unit tests locally, but do NOT run heavyweight local suites or spin up local environments — GitHub CI carries the expensive tests once the branch is published, after colinear's local review.`
        : `- Verification tier: CI. Run linters and fast unit tests locally, but do NOT run heavyweight local suites or spin up local environments — push the branch and open the draft PR EARLY so GitHub CI carries the expensive tests. After pushing, check "gh pr checks" and fix any failures.`;
    case 'needs-env':
      return `- Verification tier: needs-env. Local environments here are shared and contended — run linters, unit tests, and whatever verification you can without claiming a cluster/stack. List everything you could NOT verify in the PR body under a "Needs environment verification" section so the human knows what to exercise.`;
    default:
      return `- Verification tier: local-light. Run the repository's linters and the relevant unit tests for the code you touch before committing. Include "run lints" and "run tests" as subtasks.`;
  }
}

export function workPrompt(
  ctx: string,
  issue: Issue,
  pushRemote: string,
  upstreamRemote: string,
  prBase: string,
  verification?: Verification,
  triageSkipped?: boolean,
  existingPr?: PrInfo,
  /** commit locally and stop: colinear reviews the branch before it is published */
  holdPush?: boolean,
): string {
  const forked = pushRemote !== upstreamRemote;
  const skipNote = triageSkipped
    ? `\nNo triage pass ran for this issue (the operator skipped it). Do a brief investigation before writing code. If the issue turns out to be far larger than a single PR, or hinges on decisions only a human can make, use AskUserQuestion instead of guessing.\n`
    : '';
  const adoptNote = existingPr
    ? `\nA PR ALREADY EXISTS for this issue: #${existingPr.number} (${existingPr.url}), branch "${existingPr.headRefName}" — your worktree is on that branch. Start by reviewing its current diff ("gh pr view ${existingPr.number}", "git log", "git diff ${prBase}...HEAD") and ADOPT it: continue the work with additional commits pushed to this branch. Do NOT create a new branch or open another PR.\n`
    : '';
  return `${ctx}

Implement this Linear issue.${skipNote}${adoptNote}
Before writing any code, create ${SUBTASKS_FILE} in the worktree root: a short markdown checklist (3-8 items) of the subtasks needed to complete this issue. As you finish each subtask, immediately update its checkbox to [x]. Keep this file current — it drives a progress display. Never commit it (it is git-excluded).

Requirements:
- Follow the repository's CLAUDE.md conventions.
${verificationBlock(verification, holdPush)}
- Commit with clear messages referencing ${issue.identifier}.
- Before opening the PR, spawn a subagent (Task tool) to review your full branch diff for bugs, missed edge cases, and convention violations. Address any real findings. Include this review as a subtask.
${holdPush ? `- Commit your work locally and stop there. Do NOT push and do NOT open a PR yet: colinear reviews your branch locally first, hands you what it finds, and tells you when to publish.` : `- ${pushInstruction(issue, pushRemote, upstreamRemote, prBase, existingPr)}`}
- PRs stay DRAFT: never run "gh pr ready" or mark a PR ready for review — promoting a PR out of draft is always a human decision.
${forked ? '- Do NOT create stacked PRs: this repo uses a fork workflow and stacked PRs require pushing to the upstream. Keep it to a single PR.' : '- If the change is genuinely better split into stacked PRs, create stacked branches off this one and open a draft PR per layer, each based on the previous branch.'}
- If you get blocked on a decision only a human can make, use AskUserQuestion.`;
}

function rebasePrompt(
  ctx: string,
  issue: Issue,
  prs: Task['prs'],
  prBase: string,
  remote: string,
  pushRemote: string,
): string {
  const pr = prs[0];
  return `${ctx}

Your PR for ${issue.identifier}${pr ? ` (#${pr.number}, branch "${pr.headRefName}")` : ''} now conflicts with ${prBase}. Rebase it — nothing else.

1. \`git -C . fetch ${remote} ${prBase}\`, then \`git rebase ${remote}/${prBase}\`.
2. Resolve each conflict on its merits. Read enough of both sides to understand what the other change was for: the base moved for a reason, and keeping your version wholesale is usually wrong. Where the two genuinely disagree about behaviour, prefer the base's intent and adapt your change to it.
3. Run the repository's linters and the tests around what you touched. A rebase that compiles but breaks a test the base added is a failed rebase.
4. \`git push --force-with-lease ${pushRemote} ${pr?.headRefName ?? 'HEAD'}\`.

Do NOT change scope, add features, or "improve" anything while you are in here — a rebase that also refactors is impossible to review. If a conflict cannot be resolved without a decision only a human can make (the base removed something you depend on, two features genuinely collide), stop and use AskUserQuestion rather than guessing.

Never mark the PR ready; promoting it stays the operator's call. Say plainly in your final message what conflicted and how you resolved it.`;
}

/**
 * The operator read this branch and left comments on it. This is not new work
 * and it is not a rewrite: the PR stays where it is, and the agent answers
 * what was raised — including by pushing back, which is more useful than a
 * change made to satisfy a comment the agent thinks is wrong.
 */
/** How the work is published: onto the PR it already has, or as a new draft PR. */
function pushInstruction(issue: Issue, pushRemote: string, upstreamRemote: string, prBase: string, existingPr?: PrInfo): string {
  const forked = pushRemote !== upstreamRemote;
  return existingPr
    ? `Push further commits to the "${pushRemote}" remote branch "${existingPr.headRefName}" — they land on the existing PR #${existingPr.number}. Never open a second PR.`
    : `Push the branch to the "${pushRemote}" remote${forked ? ` (a fork — the upstream is "${upstreamRemote}")` : ''} and open a DRAFT PR against ${prBase} of the upstream repo with "gh pr create --draft --base ${prBase}"${forked ? ' (gh handles fork PRs; pass --head <fork-owner>:<branch> if it asks)' : ''}, title prefixed with "${issue.identifier}:", body linking ${issue.url}.`;
}

/** A local review round's findings, handed back before anything is pushed. */
export function localRevisePrompt(findings: ReviewFinding[], round: number, max: number): string {
  const lines = findings.map((f) => {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'the change as a whole';
    return `- **${where}** (${f.severity ?? 'consider'}) — ${f.comment.trim()}`;
  });
  return `colinear reviewed your branch locally (round ${round} of ${max}) and left ${findings.length} comment${findings.length === 1 ? '' : 's'}. The same list is in \`${REVIEW_FILE}\` in this worktree.

${lines.join('\n')}

Work through them: fix what should be fixed, and say so plainly where you disagree rather than making a change you think is wrong. Commit locally when you are done. Do NOT push or open a PR yet — ${round < max ? 'colinear reviews the branch again first' : 'colinear tells you when to publish'}.`;
}

/** The last turn of a held task: everything reviewed, now publish it. */
export function publishPrompt(issue: Issue, pushRemote: string, upstreamRemote: string, prBase: string, existingPr?: PrInfo): string {
  return `colinear's local review of your branch is done. Publish it now: ${pushInstruction(issue, pushRemote, upstreamRemote, prBase, existingPr)}
PRs stay DRAFT: never run "gh pr ready". Make no further changes to the code in this turn unless publishing fails and needs one.`;
}

function revisePrompt(ctx: string, prs: Task['prs']): string {
  const pr = prs[0];
  return `${ctx}

The operator has read your branch and left review comments — they are in the message(s) above, and in \`.colinear-review.md\` in this worktree with any wording they changed.

Work through them one at a time. Fix what should be fixed and push to the same branch${pr ? ` (PR #${pr.number}, branch "${pr.headRefName}" — do NOT open a new one)` : ''}. Where you disagree, say so plainly in your reply and leave the code alone: a change you believe is wrong, made because you were asked, is worse than the disagreement.

Do not take on anything that was not raised. When you are done, say briefly what you changed and what you pushed back on.`;
}

function ciFixPrompt(ctx: string, issue: Issue, prs: Task['prs']): string {
  const prList = prs.map((pr) => `#${pr.number} (${pr.headRefName})`).join(', ');
  return `${ctx}

CI is failing on your draft PR(s) for ${issue.identifier}: ${prList}.

Diagnose and fix:
1. "gh pr checks <number>" to see which checks failed.
2. "gh run view <run-id> --log-failed" for the failing logs.
3. Fix the root cause in this worktree, run the relevant linters/tests locally, commit, and push.
4. If a failure is clearly unrelated flaky infrastructure (not your change), do not chase it — say so in your final message and stop.

PRs stay DRAFT: never run "gh pr ready" — promoting is a human decision.`;
}
