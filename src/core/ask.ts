import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentNamed } from './agent.js';
import { log, STATE_DIR } from './log.js';
import { modelsFor } from './models.js';
import { newJob, nextRun } from './jobs.js';
import { reviewedAtHead, reviewMenu, type ReviewMenuAction, reviewMenuText } from './reviewmenu.js';
import { adoptReview, parsePrSpec, reviewId } from './reviews.js';
import { store } from './store.js';
import { type Config, type Job, JOB_ACTIONS, type JobAction, type Review } from './types.js';

/**
 * What the `@` chat's agent may do through colinear. Reading anything, and
 * the review actions that stay local — adding a PR to the list and starting
 * colinear's pre-review of it — at once. What reaches GitHub as the operator
 * is the PR workspace's own `p` and `m` menus (core/reviewmenu.ts), pressed
 * by key: the same items, the same reasons one is off, the same daemon
 * calls. Each press asks the operator first — the chat shows the question
 * and waits for `y` — unless they have told it not to in this conversation.
 * The agent hears what GitHub said, not what it hoped.
 */
export interface AskTools {
  listReviews(filter?: string): string;
  listTasks(filter?: string): string;
  reviewStatus(pr: string): string;
  addReview(pr: string): Promise<string>;
  /** force: review again even if it was reviewed at its current head */
  startReview(pr: string, instructions?: string, force?: boolean): Promise<string>;
  /** wait until these PRs' reviews have finished, then say how each came out */
  waitForReviews(prs: string[], minutes?: number): Promise<string>;
  /** press `p p`, `p a`, `p x`, `m m` or `m w` on a PR, as in its workspace */
  /** force: send again what already went up at this head */
  reviewMenu(pr: string, keys: string, force?: boolean): Promise<string>;
  /** whether a press asks the operator first, for the rest of this conversation */
  setConfirm(ask: boolean): string;
  /** the jobs: schedule, what each may do, how the last run went */
  listJobs(filter?: string): string;
  /** a job's last run, in full: its report and what it did through colinear */
  jobReport(name: string): string;
  /** create a job, or change the fields given on the one with that name — asked first, like a press */
  saveJob(fields: JobSpec): Promise<string>;
  /** run a job now, as `r` in :jobs does */
  runJob(name: string): string;
}

/** A job as the chat's agent writes it; on an existing job, only what is given changes. */
export interface JobSpec {
  name: string;
  prompt?: string;
  /** a cron expression; empty for by hand */
  schedule?: string;
  actions?: string[];
  model?: string;
  paused?: boolean;
}

/** What the daemon does for a menu pick: the calls the workspace's keys make. */
export interface AskActions {
  /** resolves to what happened, rejects with why nothing did */
  run(id: string, action: ReviewMenuAction): Promise<string>;
  /** start a job now, as `r` in :jobs does */
  runJob(id: string): void;
  /** tell a TUI that is not looking at the chat that it is waiting */
  notify(text: string): void;
}

export interface AskMessage {
  from: 'you' | 'colinear';
  text: string;
  at: number;
}

/** What a client draws: the conversation, and what the agent is doing right now. */
export interface AskState {
  /** which conversation this is — the history lists them by it */
  id: string;
  messages: AskMessage[];
  busy: boolean;
  /** the agent's latest step while busy — a tool call, a line of thinking */
  activity?: string;
  /** messages typed while it was busy, answered in turn */
  queued: number;
  /** something it wants to do on GitHub, waiting for the operator's y or n */
  confirm?: { id: string; text: string };
  /** more waiting behind that one */
  confirmQueued?: number;
  /** the operator told it not to ask: menu picks go straight through */
  confirmOff?: boolean;
}

/** A conversation as kept on disk: every message, and the session that resumes it. */
export interface AskConversation {
  id: string;
  startedAt: number;
  updatedAt: number;
  /** the agent session behind it — opening it again resumes this */
  sessionId?: string;
  messages: AskMessage[];
  /** menu picks go through without a y — the operator said so in this conversation */
  noConfirm?: boolean;
}

/** One line of the history: enough to recognise a conversation and open it. */
export interface AskSummary {
  id: string;
  /** the first thing you asked */
  title: string;
  startedAt: number;
  updatedAt: number;
  count: number;
}

const newId = () => `ask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/**
 * Where conversations are kept: one JSON file each, under the state dir —
 * so they outlive the TUI and the daemon both, and the history is a listing.
 */
export class AskStore {
  constructor(private dir: string) {}

  private path(id: string): string {
    return join(this.dir, `${id.replace(/[^\w-]/g, '')}.json`);
  }

  save(c: AskConversation): void {
    // a conversation nothing was said in is not history
    if (!c.messages.length) return;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.path(c.id), JSON.stringify(c));
  }

  load(id: string): AskConversation | undefined {
    try {
      return JSON.parse(readFileSync(this.path(id), 'utf8')) as AskConversation;
    } catch {
      return undefined;
    }
  }

  /** newest first */
  list(): AskSummary[] {
    let files: string[] = [];
    try {
      files = readdirSync(this.dir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    return files
      .map((f) => this.load(f.replace(/\.json$/, '')))
      .filter((c): c is AskConversation => Boolean(c?.messages?.length))
      .map((c) => ({
        id: c.id,
        title: (c.messages.find((m) => m.from === 'you')?.text ?? '').replace(/\s+/g, ' ').slice(0, 200),
        startedAt: c.startedAt,
        updatedAt: c.updatedAt,
        count: c.messages.length,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

const KEEP = 200;

/** a job by name, case aside */
const jobNamed = (name: string) => store.listJobs().find((j) => j.name.trim().toLowerCase() === name.trim().toLowerCase());

/** a job on one line, as list_jobs gives it */
function jobLine(j: Job): string {
  const last = j.runs.at(-1);
  return [
    j.name,
    j.schedule ? `${j.schedule}${j.paused ? ' (paused)' : ''}` : 'by hand',
    j.schedule && !j.paused && j.nextRunAt ? `next ${new Date(j.nextRunAt).toLocaleString()}` : '',
    `may: ${j.actions.length ? j.actions.join(', ') : 'read and report only'}`,
    j.running ? 'running now' : last ? `last: ${last.status}${last.summary ? ` — ${last.summary}` : ''}` : 'never run',
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * What save_job would do, as the question the operator is asked and the
 * patch it applies — or why it can't. A new job needs a prompt; a schedule
 * has to be one cron understands; actions are the job form's own.
 */
export function jobPlan(spec: JobSpec, existing: Job | undefined): { ask: string; describe: string; patch: Partial<Job>; existing?: Job } | { refuse: string } {
  const name = spec.name?.trim();
  if (!name) return { refuse: 'a job needs a name' };
  if (!existing && !spec.prompt?.trim()) return { refuse: `a new job needs a prompt: what ${name} should do, in the operator's words` };
  const patch: Partial<Job> = {};
  const said: string[] = [];
  if (spec.prompt !== undefined && spec.prompt.trim() !== existing?.prompt) {
    patch.prompt = spec.prompt.trim();
    said.push(`prompt "${patch.prompt.length > 80 ? `${patch.prompt.slice(0, 79)}…` : patch.prompt}"`);
  }
  if (spec.schedule !== undefined) {
    const schedule = spec.schedule.trim() || undefined;
    if (schedule) {
      const next = nextRun(schedule);
      if (next.error) return { refuse: `${schedule} is not a schedule cron understands: ${next.error}` };
      patch.nextRunAt = next.at;
    } else patch.nextRunAt = undefined;
    patch.schedule = schedule;
    said.push(schedule ? `runs ${schedule}` : 'runs by hand');
  }
  if (spec.actions !== undefined) {
    const bad = spec.actions.filter((a) => !(JOB_ACTIONS as string[]).includes(a));
    if (bad.length) return { refuse: `no such job action: ${bad.join(', ')} — they are ${JOB_ACTIONS.join(', ')}` };
    patch.actions = JOB_ACTIONS.filter((a) => spec.actions!.includes(a)) as JobAction[];
    said.push(patch.actions.length ? `may ${patch.actions.join(', ')}` : 'may only read and report');
  }
  if (spec.model !== undefined) {
    patch.model = spec.model.trim() || undefined;
    said.push(`model ${patch.model ?? 'default'}`);
  }
  if (spec.paused !== undefined) {
    patch.paused = spec.paused || undefined;
    said.push(spec.paused ? 'paused' : 'not paused');
  }
  if (existing && !said.length) return { refuse: `nothing to change on ${existing.name}` };
  // a new job says what it may do even when nothing was granted: that is the part that matters
  if (!existing && spec.actions === undefined) said.push('may only read and report');
  if (!existing && spec.schedule === undefined) said.push('runs by hand');
  const describe = said.join(' · ');
  return { ask: `${existing ? `change job ${existing.name}` : `create job ${name}`}: ${describe}?`, describe, patch, existing };
}

/** a review still being written: wait_for_reviews waits these out */
const BUSY_REVIEW = ['reviewing', 'queued', 'posting'];

/**
 * Over the operator's own denyTools: no file edits, and none of the `gh` and
 * `git` calls that would reach GitHub around review_menu, which asks first.
 */
const ASK_DENY = ['Edit', 'Write', 'NotebookEdit', 'Bash(gh pr merge:*)', 'Bash(gh pr review:*)', 'Bash(gh pr comment:*)', 'Bash(gh pr close:*)', 'Bash(gh pr ready:*)', 'Bash(gh pr edit:*)', 'Bash(gh issue:*)', 'Bash(gh api:*)', 'Bash(git push:*)'];

const PREFACE = `You are colinear's assistant, in a chat with the operator who runs colinear: a terminal tool that dispatches coding agents to issues and runs local pre-reviews of pull requests.

You act on their behalf through the colinear tools: list_reviews, list_tasks, review_status, add_review (put a PR on colinear's review list) start_review (start colinear's local pre-review of a PR; it runs in the background, so start several at once) and wait_for_reviews (wait for those to finish and read how each came out). A sweep — "review every dependency PR in owner/repo, post the reviews, and turn on merge when ready for the clean ones" — is start_review on each, wait_for_reviews, then review_menu on each as asked. Each PR is reviewed and sent once per head: start_review on a PR already reviewed at its current head says so and doesn't review it again (send what it has), and a review_menu press of a review already sent at this head sends nothing and says so. Pass force only when the operator asks to re-review or to send again. You also have a shell with the GitHub CLI, \`gh\`, for finding things — PRs in a stack (follow each PR's base branch: \`gh pr view <n> -R owner/repo --json baseRefName,headRefName\`, \`gh pr list -R owner/repo --head <branch>\`), a PR's details, a search.

One tool reaches GitHub as the operator: review_menu, which presses a key in the PR's colinear workspace exactly as the operator would — \`p p\` posts colinear's review comments, \`p a\` approves with the review, \`p x\` requests changes with it, \`m m\` merges now, \`m w\` turns merge when ready on (or off). review_status lists the menu and says why an item is off. Press only what the operator asked for in this conversation — never on your own initiative. By default each press shows the operator the question and waits for their y; if they say they don't need to be asked (or want to be asked again), call set_confirm. Tell them what happened from the tool's result, and if they declined, leave it.

You can also manage colinear's jobs — work that runs by hand or on a cron schedule, unattended, and ends in a report the operator reads in :jobs: list_jobs, job_report (a job's last run), save_job (create one, or change the fields you give on an existing one; it asks the operator first, like a press, unless they turned asking off) and run_job. A job's prompt is its whole brief: write it for an agent nobody is watching. Its actions are what it may do through colinear — review, approve, comment, merge (merge when ready) — and nothing else; grant only what the operator asked for. A job with none can only read and report. Nothing else you do may reach GitHub or the tracker: never post, comment, review, approve, merge or push through \`gh\` or \`git\`, and never edit issues. Do not edit files.

Keep replies short. Say what you did, as a list when it is a list (each PR as owner/repo#123), and anything you could not do and why. If you need something from the operator, ask it at the end of your reply; they will answer in their next message.`;

/**
 * The `@` chat: one conversation with an agent that can run colinear. It
 * lives in the daemon, so it survives the TUI closing; each message resumes
 * the same session, so "and the next one" means something. Messages typed
 * while it is working wait their turn rather than interrupting it.
 */
export class AskChat {
  private conv: AskConversation;
  private busy = false;
  private activity?: string;
  private pending: Array<{ conv: string; text: string }> = [];
  private abort?: AbortController;
  private store: AskStore;
  /** GitHub actions the agent proposed, oldest first, each waiting for y or n */
  private proposals: Array<{ id: string; text: string; resolve: (yes: boolean) => void }> = [];
  onChange?: (state: AskState) => void;

  constructor(
    private cfg: Config,
    /** starts a review the way `r` does — importing a repo you have not got */
    private start: (id: string, opts?: { instructions?: string }) => void,
    private actions: AskActions,
    dir = join(STATE_DIR, 'ask', 'conversations'),
    /** how often wait_for_reviews looks again */
    private pollMs = 5000,
  ) {
    this.store = new AskStore(dir);
    // a restart picks up where you were: the newest conversation stays current
    const last = this.store.list()[0];
    this.conv = (last && this.store.load(last.id)) || this.blank();
  }

  private blank(): AskConversation {
    return { id: newId(), startedAt: Date.now(), updatedAt: Date.now(), messages: [] };
  }

  get(): AskState {
    return {
      id: this.conv.id,
      messages: this.conv.messages,
      busy: this.busy,
      activity: this.activity,
      queued: this.pending.length,
      confirm: this.proposals[0] ? { id: this.proposals[0].id, text: this.proposals[0].text } : undefined,
      confirmQueued: this.proposals.length > 1 ? this.proposals.length - 1 : undefined,
      confirmOff: this.conv.noConfirm || undefined,
    };
  }

  /** the operator's answer to a proposal; the id guards against answering one that has moved on */
  confirm(id: string, yes: boolean): void {
    const i = this.proposals.findIndex((p) => p.id === id);
    if (i < 0) return;
    const [p] = this.proposals.splice(i, 1);
    p.resolve(yes);
    this.changed();
  }

  /** show what it would do, and wait for y or n */
  private propose(text: string): Promise<boolean> {
    return new Promise((resolve) => {
      this.proposals.push({ id: newId(), text, resolve });
      this.changed();
      this.actions.notify(`colinear asks: ${text} — @ to say y or n`);
    });
  }

  /** every saved conversation, newest first */
  history(): AskSummary[] {
    return this.store.list();
  }

  send(text: string): void {
    const t = text.trim();
    if (!t) return;
    this.append(this.conv.id, { from: 'you', text: t, at: Date.now() });
    this.pending.push({ conv: this.conv.id, text: t });
    this.changed();
    if (!this.busy) void this.drain();
  }

  /** a new conversation; the one before stays in the history */
  reset(): void {
    this.cancel();
    this.conv = this.blank();
    this.changed();
  }

  /** bring a past conversation back: its messages, and its session to resume */
  open(id: string): boolean {
    if (id === this.conv.id) return true;
    const found = this.store.load(id);
    if (!found) return false;
    this.cancel();
    this.conv = found;
    this.changed();
    return true;
  }

  /** stop what it is doing now; what was queued is dropped too */
  cancel(): void {
    this.pending = [];
    // a stopped turn takes back what it was asking
    for (const p of this.proposals.splice(0)) p.resolve(false);
    this.abort?.abort();
  }

  private changed(): void {
    this.onChange?.(this.get());
  }

  /** a message onto its own conversation — the current one, or one you have since left */
  private append(id: string, m: AskMessage): void {
    const conv = id === this.conv.id ? this.conv : this.store.load(id);
    if (!conv) return;
    conv.messages = [...conv.messages, m].slice(-KEEP);
    conv.updatedAt = m.at;
    this.store.save(conv);
  }

  private async drain(): Promise<void> {
    this.busy = true;
    while (this.pending.length) {
      const next = this.pending.shift()!;
      this.activity = 'thinking…';
      this.changed();
      const reply = await this.turn(next.conv, next.text);
      // the reply goes where the question was asked, even if you have moved on
      this.append(next.conv, { from: 'colinear', text: reply, at: Date.now() });
      this.changed();
    }
    this.busy = false;
    this.activity = undefined;
    this.changed();
  }

  private async turn(convId: string, text: string): Promise<string> {
    // the colinear tools are an MCP server only Claude Code's adapter builds
    const backend = agentNamed(this.cfg, 'claude');
    const cwd = join(STATE_DIR, 'ask');
    mkdirSync(cwd, { recursive: true });
    const controller = new AbortController();
    this.abort = controller;
    // each conversation resumes its own session
    const conv = convId === this.conv.id ? this.conv : this.store.load(convId);
    const sessionId = conv?.sessionId;
    try {
      const result = await backend.runSession({
        prompt: sessionId ? text : `${PREFACE}\n\n---\n\n${text}`,
        cwd,
        resume: sessionId,
        permissions: { mode: this.cfg.agentPermissionMode, deny: [...this.cfg.denyTools, ...ASK_DENY] },
        agent: { kind: 'ask', label: 'ask colinear', origin: 'you, in the @ chat' },
        callbacks: {
          onActivity: (line) => {
            this.activity = line;
            this.changed();
          },
          onSessionId: (id) => {
            const target = convId === this.conv.id ? this.conv : this.store.load(convId);
            if (!target) return;
            target.sessionId = id;
            this.store.save(target);
          },
          // the operator is right there, but not inside this turn: ask in the reply
          onQuestion: (q) => q.answer(q.questions.map(() => 'Ask this at the end of your reply instead; the operator answers in their next message.')),
        },
        askTools: this.tools(convId),
        ...modelsFor(this.cfg, 'general'),
        maxTurns: 80,
        abortController: controller,
      });
      if (controller.signal.aborted) return '(stopped)';
      if (result.isError) return `something went wrong: ${result.errors.join('; ').slice(0, 300) || 'the session failed'}`;
      return result.text.trim() || '(no reply)';
    } catch (err) {
      log(`ask: ${String(err).slice(0, 200)}`);
      return controller.signal.aborted ? '(stopped)' : `something went wrong: ${String((err as Error)?.message ?? err).slice(0, 300)}`;
    } finally {
      this.abort = undefined;
    }
  }

  /** the tools for one turn, bound to the conversation it was asked in */
  private tools(convId: string = this.conv.id): AskTools {
    const target = (spec: string) => {
      const pr = parsePrSpec(spec);
      return pr ? { id: reviewId(pr.repository, pr.number), label: `${pr.repository}#${pr.number}` } : undefined;
    };
    const line = (r: Review) =>
      `${r.repository}#${r.number} · ${r.status}${r.task ? ` · task ${r.task}` : ''}${r.isDraft ? ' · draft' : ''} · ${r.title}`;
    const matches = (hay: string, filter?: string) => !filter || hay.toLowerCase().includes(filter.toLowerCase());
    return {
      listReviews: (filter) => {
        const rows = store.listReviews().filter((r) => r.status !== 'stale' && matches(line(r), filter));
        return rows.length ? rows.map(line).join('\n') : 'no reviews match';
      },
      listTasks: (filter) => {
        const rows = store
          .list()
          .map((t) => `${t.issue.identifier} · ${t.status}${t.prs[0] ? ` · PR ${t.prs[0].url}` : ''} · ${t.issue.title}`)
          .filter((l) => matches(l, filter));
        return rows.length ? rows.join('\n') : 'no tasks match';
      },
      reviewStatus: (spec) => {
        const t = target(spec);
        if (!t) return `${spec} is not a pull request — use owner/repo#123 or its URL`;
        const r = store.getReview(t.id);
        if (!r) return `${t.label} is not on colinear's review list — add_review puts it there`;
        const findings = r.findings ?? [];
        return [line(r), r.summary ? r.summary.trim().slice(0, 1500) : '', `${findings.length} finding(s)`, ...findings.map((f) => `- [${f.severity ?? 'lead'}] ${f.file ?? ''}${f.line ? `:${f.line}` : ''} ${f.comment.split('\n')[0]}`)]
          .concat(`menu (review_menu presses these):\n${reviewMenuText(r)}`)
          .filter(Boolean)
          .join('\n');
      },
      addReview: async (spec) => {
        const t = target(spec);
        if (!t) return `${spec} is not a pull request — use owner/repo#123 or its URL`;
        try {
          const r = await adoptReview(this.cfg, spec);
          return `${t.label} is on the review list (${r.status})`;
        } catch (err) {
          return String((err as Error)?.message ?? err).slice(0, 300);
        }
      },
      startReview: async (spec, instructions, force) => {
        const t = target(spec);
        if (!t) return `${spec} is not a pull request — use owner/repo#123 or its URL`;
        let r: Review;
        try {
          r = await adoptReview(this.cfg, spec);
        } catch (err) {
          return String((err as Error)?.message ?? err).slice(0, 300);
        }
        if (['reviewing', 'queued', 'posting'].includes(r.status)) return `${t.label} is already ${r.status}`;
        // nothing new to read: the review there is the one to send
        if (!force && reviewedAtHead(r)) {
          return `${t.label} was already reviewed at its current head — not reviewing it again; its review is ready to send with review_menu (force re-reviews):\n${line(r)}`;
        }
        // in the background: a review takes minutes, and the point is to start several
        this.start(t.id, instructions ? { instructions } : undefined);
        return r.repo
          ? `started colinear's review of ${t.label} — it shows in :reviews`
          : `${t.label}'s repo is not configured yet: colinear is cloning it and adding it to the repos, then the review starts — it shows in :reviews`;
      },
      waitForReviews: async (specs, minutes = 30) => {
        const ids = specs.map((s) => ({ spec: s, t: target(s) }));
        const bad = ids.filter((x) => !x.t).map((x) => x.spec);
        if (bad.length) return `not pull requests: ${bad.join(', ')} — use owner/repo#123 or its URL`;
        const signal = this.abort?.signal;
        const until = Date.now() + Math.min(120, Math.max(1, minutes)) * 60_000;
        const busy = () => ids.filter((x) => BUSY_REVIEW.includes(store.getReview(x.t!.id)?.status ?? ''));
        // a review just started may not have left 'ready' yet; poll, and stop with the turn
        while (busy().length && Date.now() < until && !signal?.aborted) await new Promise((r) => setTimeout(r, this.pollMs));
        const lines = ids.map(({ t }) => {
          const r = store.getReview(t!.id);
          if (!r) return `${t!.label} · not on the review list`;
          const asks = (r.findings ?? []).filter((f) => f.severity && f.severity !== 'info' && f.severity !== 'praise').length;
          return `${line(r)} · ${r.findings?.length ?? 0} finding(s), ${asks} asking for a change${r.error ? ` · error: ${r.error}` : ''}`;
        });
        const still = busy().length;
        return `${still ? `${still} still running after ${minutes} min — call again to keep waiting\n` : ''}${lines.join('\n')}`;
      },
      reviewMenu: async (spec, keys, force) => {
        const t = target(spec);
        if (!t) return `${spec} is not a pull request — use owner/repo#123 or its URL`;
        let r = store.getReview(t.id);
        if (!r) {
          // the workspace's menu needs the PR on the list, as `:reviews owner/repo#1` would put it
          try {
            r = await adoptReview(this.cfg, spec);
          } catch (err) {
            return String((err as Error)?.message ?? err).slice(0, 300);
          }
        }
        const pressed = keys.trim().replace(/\s+/g, ' ');
        const item = reviewMenu(r).find((i) => i.keys === pressed);
        if (!item) return `no ${pressed} in ${t.label}'s menu:\n${reviewMenuText(r)}`;
        if (item.disabled) return `${pressed} (${item.label}) is off: ${item.disabled}`;
        // the menu offers an already-sent review as "again"; the agent resends only when told to
        const a = item.action;
        const sends = a.kind === 'post' || a.kind === 'approve' || a.kind === 'request-changes';
        if (sends && a.force && !force) {
          return `${t.label}: that was already sent at its current head${r.posted?.url ? ` (${r.posted.url})` : ''} — nothing sent. If the operator wants it sent again (or the review was edited since), press with force.`;
        }
        const action: ReviewMenuAction = sends && force ? { kind: a.kind, force: true } : a;
        // asked in the conversation the press came from, even if you have moved on
        const conv = convId === this.conv.id ? this.conv : this.store.load(convId);
        if (!conv?.noConfirm && !(await this.propose(item.ask))) return `the operator said no — ${pressed} on ${t.label} did nothing`;
        try {
          return await this.actions.run(t.id, action);
        } catch (err) {
          return `${pressed} on ${t.label} failed: ${String((err as { stderr?: string })?.stderr ?? (err as Error)?.message ?? err).trim().slice(0, 300)}`;
        }
      },
      listJobs: (filter) => {
        const rows = store.listJobs().map(jobLine).filter((l) => matches(l, filter));
        return rows.length ? rows.join('\n') : 'no jobs match';
      },
      jobReport: (name) => {
        const job = jobNamed(name);
        if (!job) return `no job named ${name} — list_jobs has them`;
        const run = job.runs.at(-1);
        if (!run) return `${job.name} has never run`;
        return [
          `${job.name} · ${run.status} · ${run.trigger} · started ${new Date(run.startedAt).toLocaleString()}`,
          run.summary ?? '',
          run.error ? `error: ${run.error}` : '',
          run.actions.length ? `through colinear:\n${run.actions.map((a) => `- ${a}`).join('\n')}` : 'through colinear: nothing',
          run.report ? `report:\n${run.report.slice(0, 6000)}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      },
      saveJob: async (spec) => {
        const plan = jobPlan(spec, jobNamed(spec.name));
        if ('refuse' in plan) return plan.refuse;
        const conv = convId === this.conv.id ? this.conv : this.store.load(convId);
        if (!conv?.noConfirm && !(await this.propose(plan.ask))) return `the operator said no — ${spec.name} was not ${plan.existing ? 'changed' : 'created'}`;
        // a job edited by key or by the clock while it waited: apply to what is there now
        const existing = plan.existing && store.getJob(plan.existing.id);
        if (existing) {
          store.updateJob(existing.id, plan.patch);
          return `changed ${existing.name}: ${plan.describe} — it is in :jobs`;
        }
        store.upsertJob(newJob({ name: spec.name.trim(), prompt: '', ...plan.patch } as Partial<Job> & { name: string; prompt: string }));
        return `created ${spec.name.trim()}: ${plan.describe} — it is in :jobs${plan.patch.schedule ? '' : '; it runs when run_job or r in :jobs starts it'}`;
      },
      runJob: (name) => {
        const job = jobNamed(name);
        if (!job) return `no job named ${name} — list_jobs has them`;
        if (job.running) return `${job.name} is already running`;
        this.actions.runJob(job.id);
        return `started ${job.name} — job_report reads how it went once it ends`;
      },
      setConfirm: (ask) => {
        const conv = convId === this.conv.id ? this.conv : this.store.load(convId);
        if (!conv) return 'that conversation is gone';
        conv.noConfirm = ask ? undefined : true;
        this.store.save(conv);
        this.changed();
        return ask ? 'each press asks the operator first again' : 'presses go straight through for the rest of this conversation — the operator is not asked';
      },
    };
  }
}
