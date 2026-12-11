import { Box, Text, useInput } from 'ink';
import { useMemo, useState } from 'react';
import { age } from '../core/fleet.js';
import type { Review, ReviewHandoffRound } from '../core/types.js';
import { theme } from '../theme.js';
import { wrapText } from './AnnotatedDiff.js';
import { useViewSize } from './context.js';
import { Popup, popupPlacement } from './Popup.js';
import { useColinear } from './context.js';

/**
 * Every round of a PR's review going back to the agent that wrote it, as a
 * conversation, oldest first: what colinear sent, at which head, and what the
 * agent answered. Follow review → reply → push → review again without
 * opening the author's transcript, where those turns are buried among
 * everything else that session did. `s` resumes that session; for a task's
 * agent, whose answer is in the task's own activity, `enter` opens the task.
 */
export function HandoffHistory(props: {
  /** a PR's review, or a task's local draft before it has one */
  review: Pick<Review, 'handoffs'> & Partial<Pick<Review, 'repository' | 'number'>>;
  /** what the title names; a PR's id by default */
  subject?: string;
  onClose: () => void;
  /** resume the session a round went to */
  onAttach: (round: ReviewHandoffRound) => void;
  /** open the task a round went to */
  onTask: (identifier: string) => void;
}) {
  const { review, onClose, onAttach, onTask } = props;
  const ctx = useColinear();
  const view = useViewSize();
  const place = popupPlacement(ctx.size, { width: Math.min(120, view.width), height: view.height }, ctx.cmdOpen);
  const inner = place.width - 4;
  const rows = Math.max(1, place.height - 4);
  const rounds = review.handoffs ?? [];
  const last = rounds.at(-1);

  const lines = useMemo(() => {
    const out: Array<{ text: string; color?: string; bold?: boolean; dim?: boolean }> = [];
    rounds.forEach((r, n) => {
      const state = r.state === 'sending' ? 'working on it…' : r.state === 'failed' ? 'failed' : 'answered';
      out.push({
        text: `── round ${n + 1} · ${age(r.at, ctx.now)} ago · ${r.sha ? `head ${r.sha.slice(0, 7)} · ` : ''}${r.count} comment${r.count === 1 ? '' : 's'} → ${r.to} · ${r.task ? 'handed to the task' : state}`,
        color: theme.header,
        bold: true,
      });
      out.push({ text: 'colinear sent', color: theme.accent });
      for (const l of r.sent.trim().split('\n').flatMap((p) => wrapText(p, inner - 2))) out.push({ text: `  ${l}` });
      if (r.task) {
        out.push({ text: `${r.to}: its answer is in ${r.task}'s activity — enter opens the task`, dim: true });
      } else if (r.reply) {
        out.push({ text: `${r.to} answered`, color: r.state === 'failed' ? theme.err : theme.ok });
        for (const l of r.reply.trim().split('\n').flatMap((p) => wrapText(p, inner - 2))) out.push({ text: `  ${l}` });
      } else {
        out.push({ text: `${r.to}: ${r.state === 'failed' ? 'no answer — it failed' : 'working on it…'}`, dim: true });
      }
      out.push({ text: '' });
    });
    return out;
  }, [rounds, inner, ctx.now]);

  // opens at the newest round, which is what you came to read
  const [top, setTop] = useState(() => Math.max(0, lines.length - rows));
  const maxTop = Math.max(0, lines.length - rows);
  useInput((input, key) => {
    if (key.escape || input === 'q') return onClose();
    if (key.upArrow || input === 'i') return setTop((t) => Math.max(0, t - 1));
    if (key.downArrow || input === 'k') return setTop((t) => Math.min(maxTop, t + 1));
    if (key.pageUp) return setTop((t) => Math.max(0, t - rows));
    if (key.pageDown || input === ' ') return setTop((t) => Math.min(maxTop, t + rows));
    if (input === 'g') return setTop(0);
    if (input === 'G') return setTop(maxTop);
    if (input === 's' && last?.session) return onAttach(last);
    if (key.return && last?.task) return onTask(last.task);
  });

  return (
    <Popup {...place}>
      <Text bold color={theme.key} wrap="truncate">
        hand-offs · {props.subject ?? `${review.repository}#${review.number}`} <Text dimColor>· {rounds.length} round{rounds.length === 1 ? '' : 's'}</Text>
      </Text>
      {lines.slice(top, top + rows).map((l, i) => (
        <Text key={`${top + i}`} wrap="truncate" color={l.color} bold={l.bold} dimColor={l.dim}>
          {l.text || ' '}
        </Text>
      ))}
      {!rounds.length && <Text dimColor>nothing sent to this PR's author yet — r l reviews it and sends the findings</Text>}
      <Box flexGrow={1} />
      <Text dimColor wrap="truncate">
        {lines.length > rows ? `i/k scrolls · ${Math.min(top + rows, lines.length)}/${lines.length} · ` : ''}
        {last?.session ? 's resumes that session · ' : last?.task ? 'enter opens the task · ' : ''}esc closes
      </Text>
    </Popup>
  );
}
