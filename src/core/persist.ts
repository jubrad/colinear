import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_DIR, log } from './log.js';
import { store } from './store.js';
import type { Config, Job, ProjectPlan, Review, Task, TaskStatus, TodoList, UiState } from './types.js';

const STATE_FILE = join(STATE_DIR, 'state.json');
const LIVE_STATUSES: TaskStatus[] = ['queued', 'triage', 'working', 'checks', 'needs_input'];

type PersistedTask = Omit<Task, 'question'>;
type PersistedReview = Omit<Review, 'question'>;
type PersistedPlan = Omit<ProjectPlan, 'question'>;

interface PersistedState {
  version: number;
  tasks?: PersistedTask[];
  reviews?: PersistedReview[];
  plans?: PersistedPlan[];
  jobs?: Job[];
  todo?: TodoList;
  ui?: UiState;
}

let uiState: UiState = {};

export function getUiState(): UiState {
  return uiState;
}

export function setUiState(patch: Partial<UiState>): void {
  Object.assign(uiState, patch);
}

function serialize(): string {
  const tasks: PersistedTask[] = store.list().map(({ question: _q, ...rest }) => rest);
  const reviews: PersistedReview[] = store.listReviews().map(({ question: _q, ...rest }) => rest);
  const plans: PersistedPlan[] = store.listPlans().map(({ question: _q, ...rest }) => rest);
  const state: PersistedState = { version: 3, tasks, reviews, plans, jobs: store.listJobs(), todo: store.todo, ui: uiState };
  return JSON.stringify(state, null, 2);
}

/**
 * A hand-off to a PR's author that was still under way when the daemon
 * stopped. The session it was waiting on died with the daemon, so nothing
 * will ever record how it went, and left as it was the PR showed its review
 * "with the agent" for good. It comes back as failed: said in the review's
 * history, and sendable again (handoffPlan treats failed as unsent).
 */
export function interruptedHandoff(r: Pick<Review, 'handoff' | 'handoffs'>): Pick<Review, 'handoff' | 'handoffs'> | Record<string, never> {
  const live = (state?: string) => state === 'reviewing' || state === 'sending';
  if (!live(r.handoff?.state) && !r.handoffs?.some((x) => live(x.state))) return {};
  return {
    ...(r.handoff && live(r.handoff.state) ? { handoff: { ...r.handoff, state: 'failed' as const } } : {}),
    ...(r.handoffs
      ? {
          handoffs: r.handoffs.map((x) =>
            live(x.state) ? { ...x, state: 'failed' as const, reply: x.reply ?? 'colinear restarted while this was with the agent, so its answer was not recorded. Its session has whatever it did (s resumes it).' } : x,
          ),
        }
      : {}),
  };
}

/** Load persisted state; anything that was mid-flight comes back as `interrupted`. */
export function loadState(cfg: Config): void {
  let raw: string;
  try {
    raw = readFileSync(STATE_FILE, 'utf8');
  } catch {
    return;
  }
  try {
    const data = JSON.parse(raw) as PersistedState;
    for (const t of data.tasks ?? []) {
      const status: TaskStatus = LIVE_STATUSES.includes(t.status) ? 'interrupted' : t.status;
      // pre-cache-split states folded cache traffic into `input`. That total
      // is ~95% cache reads in practice, so reclassify it wholesale — a small
      // undercount of real input beats a headline inflated 20x
      const tokens =
        t.tokens.cacheRead === undefined
          ? { input: 0, output: t.tokens.output, cacheRead: t.tokens.input, cacheWrite: 0 }
          : t.tokens;
      // a round before the push still with the agent died with the daemon, as a review's does
      const rounds = t.handoffs ? interruptedHandoff({ handoffs: t.handoffs }).handoffs : undefined;
      store.upsert({ ...t, status, tokens, question: undefined, ...(rounds ? { handoffs: rounds } : {}) });
      if (status === 'interrupted') {
        store.addActivity(t.issue.id, 'colinear restarted — press r to resume');
      }
    }
    for (const r of data.reviews ?? []) {
      // a review that was mid-flight comes back idle; findings survive
      const status =
        r.status === 'reviewing' || r.status === 'posting' || r.status === 'queued'
          ? r.summary
            ? 'ready'
            : 'pending'
          : // 'posted' was colinear's word before GitHub's own (COMMENTED) won
            ((r.status as string) === 'posted' ? 'commented' : r.status);
      const cut = interruptedHandoff(r);
      store.upsertReview({ ...r, status, question: undefined, ...cut });
      if (cut.handoff) store.addReviewActivity(r.id, `colinear restarted while this was with ${r.handoff?.to ?? 'its author'} — its answer was not recorded; r l can send it again`);
    }
    for (const plan of data.plans ?? []) {
      // a plan session mid-chat comes back idle; the draft and its parse survive
      const status = plan.status === 'drafting' && plan.sessionId ? 'ready' : plan.status;
      store.upsertPlan({ ...plan, status, question: undefined });
    }
    for (const job of data.jobs ?? []) {
      // a run cut off by the restart says so; the schedule carries on
      const runs = job.runs.map((r) =>
        r.status === 'running' ? { ...r, status: 'cancelled' as const, endedAt: r.endedAt ?? Date.now(), error: 'colinear restarted mid-run' } : r,
      );
      store.upsertJob({ ...job, runs, running: undefined });
    }
    if (data.todo) {
      // a refresh cut off by the restart: keep what it had, say it stopped
      const live = data.todo.status === 'gathering' || data.todo.status === 'ranking';
      store.setTodo({
        ...data.todo,
        status: live ? (data.todo.items.length ? 'ready' : 'idle') : data.todo.status,
        ...(live ? { error: 'colinear restarted mid-refresh — r to try again' } : {}),
      });
    }
    uiState = data.ui ?? {};
  } catch (err) {
    log(`state load failed: ${err}`);
  }
}

/**
 * Persist on store changes (debounced), on a slow heartbeat (catches UI
 * prefs, which live outside the store), and once on exit.
 * Atomic rename so a crash can't torch state.
 */
export function startPersistence(): () => void {
  mkdirSync(STATE_DIR, { recursive: true });
  let timer: NodeJS.Timeout | undefined;
  const flush = () => {
    try {
      const tmp = `${STATE_FILE}.tmp`;
      writeFileSync(tmp, serialize());
      renameSync(tmp, STATE_FILE);
    } catch (err) {
      log(`state save failed: ${err}`);
    }
  };
  const unsubscribe = store.subscribe(() => {
    clearTimeout(timer);
    timer = setTimeout(flush, 500);
  });
  const heartbeat = setInterval(flush, 10_000);
  return () => {
    clearTimeout(timer);
    clearInterval(heartbeat);
    unsubscribe();
    flush();
  };
}
