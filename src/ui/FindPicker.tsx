import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { useMemo, useState } from 'react';
import type { DiskSession } from '../core/disksessions.js';
import type { MyPr } from '../core/myprs.js';
import type { Review, Task } from '../core/types.js';
import { theme } from '../theme.js';
import { rankItems, type PaletteItem } from './CommandPalette.js';

/** One thing colinear holds, and the view that shows it. */
export interface FindItem extends PaletteItem {
  kind: 'task' | 'review' | 'pr' | 'session';
  /** the view, and its argument, that opens on it */
  view: string;
  param: string;
}

/**
 * Everything the finder can reach, from what the client already holds: tasks
 * and reviews from the store, your PRs and the sessions on disk as the daemon
 * last read them. Each is named the way you would type it — `APP-12`,
 * `app#120`, `claude 1a2b3c4d` — with the title and state as its detail, so a
 * word from either finds it.
 */
export function findItems(sources: { tasks: Task[]; reviews: Review[]; prs?: MyPr[]; sessions?: DiskSession[] }): FindItem[] {
  const short = (repository: string) => repository.split('/')[1] ?? repository;
  const out: FindItem[] = [];
  for (const t of sources.tasks) {
    out.push({ kind: 'task', value: t.issue.identifier, detail: `${t.status} · ${t.issue.title}`, view: 'task', param: t.issue.identifier });
  }
  const reviewed = new Set<string>();
  for (const r of sources.reviews) {
    reviewed.add(r.id.toLowerCase());
    out.push({ kind: 'review', value: `${short(r.repository)}#${r.number}`, aliases: [r.id], detail: `${r.status} · ${r.title} · ${r.author}`, view: 'reviews', param: r.id });
  }
  for (const p of sources.prs ?? []) {
    out.push({
      kind: 'pr',
      value: `${short(p.repository)}#${p.number}`,
      aliases: [p.id, p.headRefName],
      detail: `yours · ${p.isDraft ? 'draft' : (p.reviewDecision ?? 'open').toLowerCase().replace('_', ' ')} · ${p.title}`,
      view: 'pulls',
      param: p.id,
    });
  }
  for (const s of sources.sessions ?? []) {
    out.push({
      kind: 'session',
      value: `${s.runtime} ${s.id.slice(0, 8)}`,
      aliases: [s.id, ...(s.branch ? [s.branch] : [])],
      detail: `${s.label ? `${s.label} · ` : ''}${s.title ?? ''} · ${s.cwd}`,
      view: 'sessions',
      param: s.id,
    });
  }
  return out;
}

const KIND_LABEL: Record<FindItem['kind'], string> = { task: 'task', review: 'review', pr: 'your PR', session: 'session' };

/**
 * `space space`: find anything colinear holds and go to it — a task, a review,
 * one of your PRs, a Claude or Codex session — in one list, narrowed as you
 * type. ↑↓ pick, enter opens it in its own view. The `:` palette finds
 * views; this finds the things in them.
 */
export function FindPicker(props: {
  items: FindItem[];
  /** still reading your PRs and sessions: said, so a missing one is not a mystery */
  loading?: boolean;
  width: number;
  listRows: number;
  onPick: (item: FindItem) => void;
  onCancel: () => void;
}) {
  const { items, loading, width, listRows, onPick, onCancel } = props;
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState(0);
  const ranked = useMemo(() => rankItems(items, query.trim()) as FindItem[], [items, query]);
  const at = Math.min(picked, Math.max(0, ranked.length - 1));
  const top = Math.max(0, Math.min(at - listRows + 1, ranked.length - listRows, at));
  const shown = ranked.slice(Math.max(0, top), Math.max(0, top) + listRows);

  useInput((input, key) => {
    if (key.escape) return onCancel();
    if (key.upArrow || (key.ctrl && input === 'p')) return setPicked(Math.max(0, at - 1));
    if (key.downArrow || (key.ctrl && input === 'n')) return setPicked(Math.min(ranked.length - 1, at + 1));
  });

  const nameWidth = Math.min(22, Math.max(8, ...items.map((i) => i.value.length + 1)));
  return (
    <Box flexDirection="column">
      <Box>
        <Text color={theme.key} bold>
          find{' '}
        </Text>
        <TextInput
          value={query}
          placeholder="a task, review, PR or session — type to narrow, ↑↓ pick, enter opens"
          onChange={(v) => {
            setQuery(v);
            setPicked(0);
          }}
          onSubmit={() => ranked[at] && onPick(ranked[at])}
        />
      </Box>
      <Text color={theme.border}>{'─'.repeat(Math.max(0, width))}</Text>
      {shown.map((item) => {
        const on = item === ranked[at];
        return (
          <Text key={`${item.kind}:${item.param}`} wrap="truncate" inverse={on}>
            <Text dimColor={!on}>{` ${KIND_LABEL[item.kind]}`.padEnd(9)}</Text>
            <Text color={on ? undefined : theme.key} bold>
              {` ${item.value}`.padEnd(nameWidth + 1)}
            </Text>
            <Text dimColor={!on}>{` ${item.detail ?? ''}`.padEnd(Math.max(0, width - nameWidth - 10))}</Text>
          </Text>
        );
      })}
      {!ranked.length && <Text dimColor> nothing matches "{query}"{loading ? ' yet — still reading your PRs and sessions' : ''}</Text>}
      {Array.from({ length: Math.max(0, listRows - Math.max(shown.length, ranked.length ? 0 : 1)) }, (_, i) => (
        <Text key={`pad-${i}`}> </Text>
      ))}
      <Text dimColor wrap="truncate">
        {ranked.length} of {items.length}
        {loading ? ' · still reading your PRs and sessions…' : ''}
      </Text>
    </Box>
  );
}
