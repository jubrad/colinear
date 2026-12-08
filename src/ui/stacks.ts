/**
 * A list of PRs drawn with their stacks, the way :reviews and :pulls both do:
 * a PR on its own is one line; a stack is a header line naming it, then its
 * PRs bottom first, each joined to the one it is built on (`└ `, a level
 * deeper per PR). Folded, the header stands for the whole stack.
 *
 * Takes what `stackOrder` (core/reviews.ts) returns — the drawing order and
 * each PR's depth — so the two views cannot disagree about what a stack is.
 */

/** A stack's header line; its PRs follow it unless it is folded. */
export interface StackLine<R> {
  kind: 'stack';
  key: string;
  /** the PR the rest are built on — the stack is named by its branch */
  bottom: R;
  /** bottom first, each one built on the one before */
  members: R[];
  collapsed: boolean;
}

/** A line of the list: a PR — joined to the stack it is in, when it is in one — or a stack's header. */
export type StackedLine<R> = { kind: 'pr'; item: R; stack?: StackLine<R>; mark?: string } | StackLine<R>;

export function stackLines<R extends { id: string }>(
  stacks: { order: R[]; depth: Map<string, number>; stacked: Set<string> },
  collapsed: Set<string>,
): StackedLine<R>[] {
  const prs = stacks.order;
  const out: StackedLine<R>[] = [];
  for (let i = 0; i < prs.length; i++) {
    const r = prs[i];
    if (!stacks.stacked.has(r.id) || (stacks.depth.get(r.id) ?? 0) > 0) {
      out.push({ kind: 'pr', item: r });
      continue;
    }
    // a stack's bottom: its members follow it, up to the next PR at depth 0
    const members = [r];
    while (i + 1 < prs.length && (stacks.depth.get(prs[i + 1].id) ?? 0) > 0) members.push(prs[++i]);
    const key = `stack:${r.id}`;
    const folded = collapsed.has(key);
    const header: StackLine<R> = { kind: 'stack', key, bottom: r, members, collapsed: folded };
    out.push(header);
    if (!folded) for (const m of members) out.push({ kind: 'pr', item: m, stack: header, mark: `${'  '.repeat(stacks.depth.get(m.id) ?? 0)}└ ` });
  }
  return out;
}

/** Fold a stack, or open it again. */
export function toggled(collapsed: Set<string>, key: string): Set<string> {
  const next = new Set(collapsed);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}
