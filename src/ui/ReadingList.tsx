import { Text } from 'ink';
import type { ReadingSection } from '../core/hunkgroups.js';
import { IMPORTANT, TIER_LABEL, type Hunk, type Tier } from '../core/hunks.js';
import { palette, theme } from '../theme.js';
import { cell } from './format.js';

/**
 * A review as a list of what to read, in the order to read it: each important
 * tier with how much of it is read, its groups with their hunks under them,
 * and the low-signal rest at the end — as one line, or hunk by hunk. The
 * `:reviews` preview shows it, and `H` in the diff opens it to jump around.
 */
/** an important tier wears its colour; the low-signal ones are grey */
export const TIER_COLOR: Record<Tier, string> = palette(() => ({
  critical: theme.err,
  behavior: theme.warn,
  plumbing: theme.accent,
  docs: theme.dim,
  tests: theme.dim,
  mechanical: theme.dim,
}));

export type ReadingRow =
  | { kind: 'section'; tier: Tier | 'low'; read: number; total: number; counts?: string }
  | { kind: 'group'; title: string; read: number; total: number; files: number }
  | { kind: 'hunk'; hunk: Hunk; nested: boolean };

export function readingRows(sections: ReadingSection[], read: ReadonlySet<string>, opts: { lowHunks: boolean }): ReadingRow[] {
  const out: ReadingRow[] = [];
  for (const s of sections) {
    const done = s.hunks.filter((h) => read.has(h.key)).length;
    if (s.tier === 'low') {
      const by = new Map<Tier, number>();
      for (const h of s.hunks) by.set(h.tier, (by.get(h.tier) ?? 0) + 1);
      const counts = [...by].map(([t, n]) => `${n} ${TIER_LABEL[t]}`).join(' · ');
      out.push({ kind: 'section', tier: 'low', read: done, total: s.hunks.length, counts });
      if (opts.lowHunks) for (const h of s.hunks) out.push({ kind: 'hunk', hunk: h, nested: false });
      continue;
    }
    out.push({ kind: 'section', tier: s.tier, read: done, total: s.hunks.length });
    for (const item of s.items) {
      if ('hunk' in item) {
        out.push({ kind: 'hunk', hunk: item.hunk, nested: false });
        continue;
      }
      out.push({
        kind: 'group',
        title: item.group.title,
        read: item.hunks.filter((h) => read.has(h.key)).length,
        total: item.hunks.length,
        files: new Set(item.hunks.map((h) => h.file)).size,
      });
      for (const h of item.hunks) out.push({ kind: 'hunk', hunk: h, nested: true });
    }
  }
  return out;
}

/** the path, shortened from the left so the file name survives */
function shortPath(p: string, room: number): string {
  if (p.length <= room) return p;
  return `…${p.slice(p.length - room + 1)}`;
}

export function ReadingRowView(props: { row: ReadingRow; read: ReadonlySet<string>; width: number; selected?: boolean }) {
  const { row, read, width, selected } = props;
  if (row.kind === 'section') {
    const label = row.tier === 'low' ? 'low signal' : TIER_LABEL[row.tier];
    const color = row.tier === 'low' ? theme.dim : TIER_COLOR[row.tier];
    const done = row.read === row.total;
    return (
      <Text wrap="truncate" inverse={selected}>
        <Text bold color={color} dimColor={row.tier === 'low'}>
          {label}
        </Text>
        <Text color={done ? theme.ok : undefined} dimColor={!done}>
          {' '}
          {row.read}/{row.total} read
        </Text>
        {row.counts ? <Text dimColor> · {row.counts}</Text> : null}
      </Text>
    );
  }
  if (row.kind === 'group') {
    const done = row.read === row.total;
    return (
      <Text wrap="truncate" inverse={selected}>
        <Text color={theme.accent}>{'  ▾ '}</Text>
        <Text bold>{row.title}</Text>
        <Text dimColor>
          {' '}
          · {row.total} hunks{row.files > 1 ? ` in ${row.files} files` : ''}
        </Text>
        {done ? <Text color={theme.ok}> ✓</Text> : null}
      </Text>
    );
  }
  const h = row.hunk;
  const isRead = read.has(h.key);
  const indent = row.nested ? '      ' : '    ';
  const size = ` +${h.added} -${h.removed}`;
  const mark = isRead ? '▰ ' : '▱ ';
  // the tier shows on a hunk only when it differs from its section's, inside a group
  const tierTag = row.nested ? cell(TIER_LABEL[h.tier], 10) : '';
  const fixed = indent.length + mark.length + (h.flagged ? 2 : 0) + tierTag.length + size.length + 1;
  const room = Math.max(10, width - fixed);
  const where = `${h.file}:${h.from}`;
  const pathRoom = Math.min(where.length, Math.max(16, Math.floor(room * 0.5)));
  const placed = shortPath(where, pathRoom);
  const rest = Math.max(0, room - placed.length - 2);
  const why = h.why + (h.context ? ` · ${h.context}` : '');
  const tail = why.length > rest ? `${why.slice(0, Math.max(0, rest - 1))}…` : why;
  const color = isRead ? theme.dim : TIER_COLOR[h.tier];
  return (
    <Text wrap="truncate" inverse={selected}>
      {indent}
      <Text color={isRead ? theme.ok : color}>{mark}</Text>
      {h.flagged ? <Text color={theme.err}>! </Text> : null}
      {tierTag ? <Text color={color} dimColor={!IMPORTANT.has(h.tier) || isRead}>{tierTag}</Text> : null}
      <Text dimColor={isRead}>{placed}</Text>
      <Text dimColor>{cell(`  ${tail}`, rest + 2)}</Text>
      <Text color={isRead ? theme.dim : theme.ok}>{size}</Text>
    </Text>
  );
}

/**
 * The rows that fit in `height`, kept around `cursor`. Returns the window and
 * how many rows sit below it, for an "N more" line.
 */
export function windowRows<T>(rows: T[], height: number, cursor: number): { shown: T[]; start: number; below: number } {
  if (rows.length <= height) return { shown: rows, start: 0, below: 0 };
  const start = Math.max(0, Math.min(cursor - Math.floor(height / 3), rows.length - height));
  return { shown: rows.slice(start, start + height), start, below: rows.length - start - height };
}
