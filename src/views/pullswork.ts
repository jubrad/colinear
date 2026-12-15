import type { PrWork } from '../core/types.js';

/**
 * :pulls "by work" (`v`): every PR under where it sits in the tracker's plan
 * — initiative, then project, then the parent issue of the issue it
 * implements. A level that is missing is said as such ("No initiative",
 * "No project"), except a missing parent: those PRs sit straight under their
 * project, after its parents, rather than under a header that says nothing.
 * PRs linked to no issue come last, under their own header, and so do the
 * ones whose link is still being read.
 */

export interface WorkGroup {
  kind: 'group';
  key: string;
  depth: 0 | 1 | 2;
  title: string;
  /** what the preview says it is: initiative, project, parent issue… */
  level: 'initiative' | 'project' | 'parent' | 'unlinked' | 'reading';
  /** the headers above it and it, for the preview */
  path: string[];
  count: number;
  collapsed: boolean;
}

export interface WorkEntry<L> {
  /** the PR's place: undefined while it is being read, null when it is linked to nothing */
  work: PrWork | null | undefined;
  line: L;
}

const NONE = '\u0000none';

/** named groups by name; the unnamed one ("No …") last */
function sortedKeys(groups: Map<string, { title: string }>): string[] {
  return [...groups.keys()].sort((a, b) => {
    if (a === NONE) return 1;
    if (b === NONE) return -1;
    return groups.get(a)!.title.localeCompare(groups.get(b)!.title);
  });
}

export function workTree<L>(entries: WorkEntry<L>[], folded: Set<string>): Array<WorkGroup | L> {
  type Parent = { title: string; lines: L[] };
  type Proj = { title: string; parents: Map<string, Parent>; loose: L[] };
  type Init = { title: string; projects: Map<string, Proj> };
  const inits = new Map<string, Init>();
  const unlinked: L[] = [];
  const reading: L[] = [];

  for (const { work, line } of entries) {
    if (work === undefined) {
      reading.push(line);
      continue;
    }
    if (!work?.issue) {
      unlinked.push(line);
      continue;
    }
    const iKey = work.initiative?.id ?? NONE;
    if (!inits.has(iKey)) inits.set(iKey, { title: work.initiative?.name ?? 'No initiative', projects: new Map() });
    const init = inits.get(iKey)!;
    const pKey = work.project?.id ?? NONE;
    if (!init.projects.has(pKey)) init.projects.set(pKey, { title: work.project?.name ?? 'No project', parents: new Map(), loose: [] });
    const proj = init.projects.get(pKey)!;
    if (!work.parent) {
      proj.loose.push(line);
      continue;
    }
    const aKey = work.parent.identifier;
    if (!proj.parents.has(aKey)) proj.parents.set(aKey, { title: `${work.parent.identifier} ${work.parent.title}`, lines: [] });
    proj.parents.get(aKey)!.lines.push(line);
  }

  const out: Array<WorkGroup | L> = [];
  const header = (g: Omit<WorkGroup, 'kind' | 'collapsed'>): boolean => {
    const collapsed = folded.has(g.key);
    out.push({ kind: 'group', ...g, collapsed });
    return collapsed;
  };
  for (const iKey of sortedKeys(inits)) {
    const init = inits.get(iKey)!;
    const projects = [...init.projects.values()];
    const count = projects.reduce((n, p) => n + p.loose.length + [...p.parents.values()].reduce((m, a) => m + a.lines.length, 0), 0);
    const iId = `work:i:${iKey}`;
    if (header({ key: iId, depth: 0, title: init.title, level: 'initiative', path: [init.title], count })) continue;
    for (const pKey of sortedKeys(init.projects)) {
      const proj = init.projects.get(pKey)!;
      const pCount = proj.loose.length + [...proj.parents.values()].reduce((m, a) => m + a.lines.length, 0);
      const pId = `${iId}:p:${pKey}`;
      if (header({ key: pId, depth: 1, title: proj.title, level: 'project', path: [init.title, proj.title], count: pCount })) continue;
      for (const aKey of [...proj.parents.keys()].sort()) {
        const parent = proj.parents.get(aKey)!;
        const aId = `${pId}:a:${aKey}`;
        if (header({ key: aId, depth: 2, title: parent.title, level: 'parent', path: [init.title, proj.title, parent.title], count: parent.lines.length })) continue;
        out.push(...parent.lines);
      }
      out.push(...proj.loose);
    }
  }
  if (unlinked.length && !header({ key: 'work:unlinked', depth: 0, title: 'Not linked to an issue', level: 'unlinked', path: ['Not linked to an issue'], count: unlinked.length })) {
    out.push(...unlinked);
  }
  if (reading.length && !header({ key: 'work:reading', depth: 0, title: 'Reading their issues…', level: 'reading', path: ['Reading their issues…'], count: reading.length })) {
    out.push(...reading);
  }
  return out;
}
