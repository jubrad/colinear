/**
 * The classifier: a cheap model that sorts every PR's hunks into tiers and
 * groups before anyone opens it.
 *
 * The rules (hunks.ts) place what a path or a line's shape can tell, and the
 * full review's ```tiers block places what reading the code can. In between
 * sits most of a PR — code the rules can only call "behaviour" — and a PR
 * asked of you has usually not been reviewed yet. So each PR asked of you is
 * read once by a small model with no tools and nothing but the diff: per hunk,
 * a tier and a few words why, and the groups of hunks that are one change.
 *
 * Results are kept on the review by hunk content key, so a push only sends the
 * hunks it has not seen, and a PR whose head has not moved is never sent again.
 * It may not move what the rules settle (lockfiles, generated code), nor talk
 * a hunk the rules call critical down; the full review's tiers win over it.
 */
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runtimeFor } from './agent.js';
import { isDemo } from './demo.js';
import { parseDiff, type DiffLine } from './diff.js';
import { hunksOf, ruleTier, TIERS, type Classified, type Hunk, type QuickCalls, type Tier } from './hunks.js';
import { STATE_DIR, log } from './log.js';
import { store } from './store.js';
import type { Config, Review } from './types.js';

const exec = promisify(execFile);

/** the model when none is configured for `classify`: the cheapest that reads a diff well */
export const CLASSIFY_DEFAULT_MODEL = 'haiku';
/** per call: hunks, and the diff text they carry */
const BATCH_HUNKS = 120;
const BATCH_BYTES = 60_000;
/** a hunk's changed lines sent, at most; a long one is judged by its start */
const HUNK_LINES = 40;
/** past this the diff is not fetched at all: a vendored tree or a generated dump */
const DIFF_LIMIT = 2_000_000;
/** hunks sent per PR, at most: the rest keep their rule tier */
const PR_HUNKS = 400;

export const CLASSIFY_SYSTEM = `You sort the hunks of a code change into tiers so a reviewer can skip noise and read what matters first. You see only the diff.

Tiers:
- critical: where a mistake costs most — concurrency and locking, data integrity and persistence or wire formats, security and auth, a public API or contract callers depend on, error handling that can now panic or swallow errors, anything subtle and easy to get wrong.
- behavior: logic that changes what the code does.
- plumbing: wiring that follows from a change elsewhere — threading a value through, registering a route, configuration.
- docs: comment and documentation content.
- tests: test code and fixtures.
- mechanical: formatting, renames, moves, imports, typo fixes, generated code.

Each hunk comes with the tier static rules gave it. Keep it unless the diff clearly says otherwise; most "behavior" hunks are behavior. Promote to critical sparingly: a reviewer reads every critical hunk first.

For every hunk, give its tier and a reason of at most 8 concrete words ("takes the lock before reading the map", "passes the new flag through").

Then group hunks that are one logical change a reviewer should read together — a new function and its call sites, a flag and every branch that reads it, a signature change and its callers. A group needs at least two hunks; leave unrelated hunks ungrouped. Titles are short and concrete ("the --dry-run flag, end to end"). Use the hunk ids as given.`;

export const CLASSIFY_SCHEMA = {
  type: 'object',
  properties: {
    hunks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          tier: { type: 'string', enum: TIERS },
          why: { type: 'string' },
        },
        required: ['id', 'tier', 'why'],
      },
    },
    groups: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          hunks: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'hunks'],
      },
    },
  },
  required: ['hunks', 'groups'],
} as const;

/** One call's worth of hunks, and the prompt that carries them. */
export function classifyPrompt(review: Pick<Review, 'id' | 'title' | 'description'>, lines: DiffLine[], batch: Hunk[]): string {
  let out = `PR ${review.id}: ${review.title}\n`;
  const about = review.description?.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (about) out += `\nDescription:\n${about.slice(0, 2000)}\n`;
  out += '\nHunks:\n';
  batch.forEach((h, i) => {
    const body = lines.slice(h.first, h.last + 1).filter((l) => l.kind === 'add' || l.kind === 'del').map((l) => `${l.kind === 'add' ? '+' : '-'}${l.text}`);
    const text = body.length > HUNK_LINES ? [...body.slice(0, HUNK_LINES), `… ${body.length - HUNK_LINES} more lines`] : body;
    out += `\n### h${i} file=${h.file} in=${h.context ?? '-'} rules=${h.tier} (${h.why})\n${text.join('\n')}\n`;
  });
  return out;
}

/** The hunks to send, in calls no bigger than a batch. */
export function batches(lines: DiffLine[], hunks: Hunk[]): Hunk[][] {
  const out: Hunk[][] = [];
  let cur: Hunk[] = [];
  let bytes = 0;
  for (const h of hunks) {
    let size = 80;
    for (let i = h.first; i <= h.last && i < h.first + HUNK_LINES * 2; i++) size += lines[i].text.length + 2;
    if (cur.length && (cur.length >= BATCH_HUNKS || bytes + size > BATCH_BYTES)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(h);
    bytes += size;
  }
  if (cur.length) out.push(cur);
  return out;
}

const ALIASES: Record<string, Tier> = { behaviour: 'behavior', supporting: 'plumbing', doc: 'docs', test: 'tests' };

/** The model's answer for one batch, by hunk key; anything malformed is dropped, not guessed at. */
export function readAnswer(answer: unknown, batch: Hunk[]): { calls: QuickCalls; groups: Array<{ title: string; keys: string[] }> } {
  const a = (answer ?? {}) as { hunks?: unknown; groups?: unknown };
  const byId = (id: unknown) => (typeof id === 'string' && /^h\d+$/.test(id) ? batch[Number(id.slice(1))] : undefined);
  const calls: QuickCalls = {};
  for (const raw of Array.isArray(a.hunks) ? a.hunks : []) {
    const r = raw as { id?: unknown; tier?: unknown; why?: unknown };
    const h = byId(r.id);
    const t = typeof r.tier === 'string' ? (ALIASES[r.tier.toLowerCase()] ?? (r.tier.toLowerCase() as Tier)) : undefined;
    if (!h || !t || !TIERS.includes(t)) continue;
    calls[h.key] = { tier: t, why: typeof r.why === 'string' ? r.why.trim().slice(0, 80) : '' };
  }
  const groups: Array<{ title: string; keys: string[] }> = [];
  for (const raw of Array.isArray(a.groups) ? a.groups : []) {
    const g = raw as { title?: unknown; hunks?: unknown };
    if (typeof g.title !== 'string' || !g.title.trim() || !Array.isArray(g.hunks)) continue;
    const keys = [...new Set(g.hunks.map(byId).filter((h): h is Hunk => !!h).map((h) => h.key))];
    if (keys.length >= 2) groups.push({ title: g.title.trim().slice(0, 80), keys });
  }
  return { calls, groups };
}

/**
 * What is worth sending: hunks the classifier has not seen, minus the ones
 * the rules settle (it may not move those, so asking is waste).
 */
export function unseen(hunks: Hunk[], seen: QuickCalls): Hunk[] {
  return hunks.filter((h) => !seen[h.key] && !ruleTier(h.file, ['x'], ['y']).settled);
}

/**
 * The PR's diff from GitHub, by head: the classifier's input, and what a
 * preview shows when there is no checkout to diff in. Kept for the last head
 * asked, so a preview and the classifier share one fetch.
 */
const diffs = new Map<string, { sha?: string; diff: string }>();
/** the one call that reaches GitHub — swapped out by the check */
export const github = {
  prDiff: async (r: Review): Promise<string> =>
    (await exec('gh', ['pr', 'diff', String(r.number), '-R', r.repository], { maxBuffer: DIFF_LIMIT * 2 })).stdout,
};
export async function prDiff(review: Review): Promise<string> {
  const hit = diffs.get(review.id);
  if (hit && hit.sha === review.headSha) return hit.diff;
  const stdout = await github.prDiff(review);
  const diff = stdout.length > DIFF_LIMIT ? '' : stdout;
  diffs.set(review.id, { sha: review.headSha, diff });
  return diff;
}

/** Is this a PR the classifier reads on its own: one asked of you (or added by you), not hidden — a closed one is cleaned away. */
export function wantsClassifying(r: Review): boolean {
  if (!(r.requested || r.adopted) || r.hidden) return false;
  return r.classified?.state !== 'running' && (r.classified?.sha === undefined || r.classified.sha !== r.headSha);
}

export class HunkClassifier {
  private queue: string[] = [];
  private busy = false;

  constructor(private cfg: Config) {}

  /** Every PR asked of you whose head the classifier has not read — after each review poll. */
  sweep(): void {
    if (!this.cfg.classifyHunks || isDemo(this.cfg)) return;
    const due = store
      .listReviews()
      .filter(wantsClassifying)
      .sort((a, b) => Date.parse(b.requestedAt ?? b.updatedAt) - Date.parse(a.requestedAt ?? a.updatedAt))
      .map((r) => r.id);
    for (const id of due) if (!this.queue.includes(id)) this.queue.push(id);
    void this.drain();
  }

  /** This one first: the operator just opened it. */
  request(id: string): void {
    if (!this.cfg.classifyHunks || isDemo(this.cfg)) return;
    const r = store.getReview(id);
    if (!r || !wantsClassifying({ ...r, requested: true })) return;
    this.queue = [id, ...this.queue.filter((x) => x !== id)];
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let id = this.queue.shift(); id; id = this.queue.shift()) await this.classify(id);
    } finally {
      this.busy = false;
    }
  }

  /** One PR: fetch its diff, send what is new, keep what comes back. */
  async classify(id: string): Promise<void> {
    const review = store.getReview(id);
    if (!review) return;
    const sha = review.headSha;
    const prior = review.classified;
    const set = (patch: Partial<Classified>) =>
      store.updateReview(id, { classified: { state: 'done', calls: {}, groups: [], ...store.getReview(id)?.classified, ...patch } });
    let lines: DiffLine[];
    try {
      const diff = await prDiff(review);
      if (!diff) return set({ state: 'done', sha, at: Date.now(), error: 'the diff is too big to classify' });
      lines = parseDiff(diff);
    } catch (err) {
      log(`classify ${id}: gh pr diff failed: ${String((err as { stderr?: string })?.stderr ?? err).slice(0, 200)}`);
      return set({ state: 'error', error: 'could not read the diff from GitHub' });
    }
    const hunks = hunksOf(lines);
    const present = new Set(hunks.map((h) => h.key));
    // what it said before about hunks still here stands; the rest is gone with them
    const calls: QuickCalls = Object.fromEntries(Object.entries(prior?.calls ?? {}).filter(([k]) => present.has(k)));
    const groups = (prior?.groups ?? []).map((g) => ({ ...g, keys: g.keys.filter((k) => present.has(k)) })).filter((g) => g.keys.length >= 2);
    const todo = unseen(hunks, calls).slice(0, PR_HUNKS);
    if (!todo.length) return set({ state: 'done', sha, at: Date.now(), calls, groups, error: undefined });

    const override = this.cfg.model?.classify ? undefined : CLASSIFY_DEFAULT_MODEL;
    const rt = runtimeFor(this.cfg, 'classify', override);
    set({ state: 'running', error: undefined });
    let failed: string | undefined;
    for (const batch of batches(lines, todo)) {
      try {
        const result = await rt.backend.runSession({
          // everything it needs is in the prompt, and a classifier has no business touching anything
          permissions: { mode: this.cfg.agentPermissionMode, deny: [...this.cfg.denyTools, 'Bash', 'Read', 'Grep', 'Glob', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task'] },
          agent: { kind: 'classify', label: id, origin: 'classifier' },
          prompt: `${CLASSIFY_SYSTEM}\n\n${classifyPrompt(review, lines, batch)}`,
          cwd: classifyCwd(),
          callbacks: {
            onActivity: () => {},
            onSessionId: () => {},
            onQuestion: (q) => q.answer(q.questions.map(() => 'use your best judgment')),
          },
          outputSchema: CLASSIFY_SCHEMA as unknown as Record<string, unknown>,
          model: rt.model,
          // a classifier that cannot have its cheap model waits for the next poll, rather than run on an expensive one
          fallbackModel: this.cfg.fallbackModel?.classify ? rt.fallbackModel : undefined,
          maxTurns: 3,
        });
        if (result.spend) store.addReviewSpend(id, result.spend);
        if (result.isError) {
          failed = result.errors.join('; ').slice(0, 160) || 'the model returned an error';
          break;
        }
        let structured: unknown = result.structured;
        if (structured === undefined && result.text) {
          try {
            structured = JSON.parse(result.text.replace(/^```\w*\n?|```\s*$/g, ''));
          } catch {
            /* not JSON: nothing to keep from this batch */
          }
        }
        const got = readAnswer(structured, batch);
        Object.assign(calls, got.calls);
        groups.push(...got.groups);
        // a batch's answer shows as soon as it lands; a big PR fills in as it goes
        set({ state: 'running', calls: { ...calls }, groups: [...groups], model: rt.model });
      } catch (err) {
        failed = String((err as Error)?.message ?? err).slice(0, 160);
        break;
      }
    }
    if (failed) {
      log(`classify ${id}: ${failed}`);
      // no sha: the next poll tries again
      return set({ state: 'error', error: failed, calls, groups });
    }
    set({ state: 'done', sha, at: Date.now(), calls, groups, model: rt.model, error: undefined });
  }
}

/** Scratch cwd: the classifier reads no code, so it gets no checkout. */
function classifyCwd(): string {
  const dir = join(STATE_DIR, 'classify');
  mkdirSync(dir, { recursive: true });
  return dir;
}
