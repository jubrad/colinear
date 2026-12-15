import { log } from './log.js';
import { providerFor } from './provider.js';
import { identifiersIn } from './providers/shared.js';

export { identifiersIn };
import type { Config, PrRef, PrWork } from './types.js';

/**
 * Where each PR sits in the tracker's plan — the issue it implements, the
 * issue's parent, its project and the project's initiative — for :pulls'
 * "by work" layout. Asked of the tracker in one batch and held for a while:
 * a PR's issue rarely changes, and the layout is redrawn on every poll.
 */

const TTL_MS = 15 * 60_000;
const held = new Map<string, { at: number; work: PrWork | null }>();

/** For trackers without workForPrs: the issue an identifier names, and its parent. No initiatives. */
async function byIdentifier(cfg: Config, prs: PrRef[]): Promise<Record<string, PrWork>> {
  const provider = providerFor(cfg);
  const out: Record<string, PrWork> = {};
  for (const pr of prs) {
    for (const id of identifiersIn(pr.branch, pr.title)) {
      const issue = (await provider.search(id).catch(() => [])).find((i) => i.identifier.toUpperCase() === id);
      if (!issue) continue;
      const parent = issue.parent ? (await provider.search(issue.parent.identifier).catch(() => []))[0] : undefined;
      out[pr.id] = {
        issue: { identifier: issue.identifier, title: issue.title, url: issue.url },
        parent: parent ? { identifier: parent.identifier, title: parent.title } : undefined,
        project: issue.projectId ? { id: issue.projectId, name: issue.projectName ?? issue.projectId } : parent?.projectId ? { id: parent.projectId, name: parent.projectName ?? parent.projectId } : undefined,
      };
      break;
    }
  }
  return out;
}

/**
 * Each PR's place in the plan, by PR id: null for one the tracker knows
 * nothing of. Held for 15 minutes; `fresh` asks again.
 */
export async function prWork(cfg: Config, prs: PrRef[], fresh = false): Promise<{ work: Record<string, PrWork | null>; error?: string }> {
  const now = Date.now();
  const ask = prs.filter((p) => fresh || !held.has(p.id) || now - held.get(p.id)!.at > TTL_MS);
  let error: string | undefined;
  if (ask.length) {
    try {
      const provider = providerFor(cfg);
      const found = provider.workForPrs ? await provider.workForPrs(ask) : await byIdentifier(cfg, ask);
      for (const p of ask) held.set(p.id, { at: now, work: found[p.id] ?? null });
    } catch (err) {
      error = String((err as Error)?.message ?? err).slice(0, 300);
      log(`prWork: ${error}`);
    }
  }
  const work: Record<string, PrWork | null> = {};
  for (const p of prs) if (held.has(p.id)) work[p.id] = held.get(p.id)!.work;
  return { work, error };
}
