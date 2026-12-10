import { Box, Text, useInput } from 'ink';
import { useMemo, useState } from 'react';
import { age } from '../core/fleet.js';
import type { PrExchange } from '../core/myprs.js';
import { theme } from '../theme.js';
import { wrapText } from './AnnotatedDiff.js';
import { spinFrame, useFrame } from './ChatLog.js';
import { TextArea } from './TextArea.js';

/**
 * `M` in :pulls on a PR no colinear task opened: a conversation with the
 * agent session behind it — Claude Code or Codex, colinear's or not. What
 * you said and what it answered, oldest first, with the answer in full; a
 * spinner while it works, from the moment you send. The session is resumed
 * headless in the directory it ran in, one turn at a time.
 */
export function SessionChat(props: {
  title: string;
  /** `claude 1a2b3c4d`, what the messages go to */
  to: string;
  exchanges: PrExchange[];
  width: number;
  height: number;
  now: number;
  onSend: (text: string) => void;
  onClose: () => void;
}) {
  const { title, to, exchanges, width, height, now, onSend, onClose } = props;
  const [draft, setDraft] = useState('');
  const working = exchanges.some((x) => x.state === 'sending');
  const frame = useFrame(working);
  const inputRows = 4;
  const rows = Math.max(1, height - inputRows - 4);

  const lines = useMemo(() => {
    const out: Array<{ text: string; color?: string; dim?: boolean }> = [];
    for (const x of exchanges) {
      out.push({ text: `you · ${age(x.at, now)} ago`, color: theme.accent });
      for (const l of x.sent.trim().split('\n').flatMap((p) => wrapText(p, width - 2))) out.push({ text: `  ${l}` });
      if (x.state === 'sending') out.push({ text: `${spinFrame(frame)} ${x.to} is working on it…`, color: theme.warn });
      else {
        out.push({ text: x.state === 'failed' ? `${x.to} failed` : x.to, color: x.state === 'failed' ? theme.err : theme.ok });
        for (const l of (x.reply ?? '').trim().split('\n').flatMap((p) => wrapText(p, width - 2))) out.push({ text: `  ${l}` });
      }
      out.push({ text: '' });
    }
    return out;
  }, [exchanges, width, now, frame]);

  // follows the newest unless scrolled back with pgup
  const [back, setBack] = useState(0);
  const maxBack = Math.max(0, lines.length - rows);
  const top = Math.max(0, maxBack - Math.min(back, maxBack));
  // ↑/↓ scroll the conversation while the message is one line — which is also
  // what a touchpad or wheel does, since the terminal turns scrolling into
  // arrow keys in a full-screen app. A message of several lines keeps them to
  // move between its lines; pgup/pgdn scroll either way.
  const arrows = !draft.includes('\n');
  useInput((_input, key) => {
    if (key.escape) return onClose();
    if (key.pageUp) setBack((b) => Math.min(maxBack, b + rows - 1));
    if (key.pageDown) setBack((b) => Math.max(0, b - rows + 1));
    if (arrows && key.upArrow) setBack((b) => Math.min(maxBack, b + 1));
    if (arrows && key.downArrow) setBack((b) => Math.max(0, b - 1));
  });

  return (
    <Box flexDirection="column">
      <Text bold color={theme.key} wrap="truncate">
        {title} <Text dimColor>· to {to}</Text>
      </Text>
      <Box flexDirection="column" height={rows} overflow="hidden">
        {lines.slice(top, top + rows).map((l, i) => (
          <Text key={`${top + i}`} wrap="truncate" color={l.color} dimColor={l.dim}>
            {l.text || ' '}
          </Text>
        ))}
        {!exchanges.length && <Text dimColor>nothing said yet — it is resumed in the directory it ran in, and answers here</Text>}
      </Box>
      <Text color={theme.border}>{'─'.repeat(Math.max(0, width))}</Text>
      <TextArea
        value={draft}
        onChange={setDraft}
        focus
        width={width}
        height={inputRows}
        placeholder={working ? 'it is still answering — what you send now goes next' : `a message to ${to}`}
        onSubmit={() => {
          const text = draft.trim();
          if (!text) return;
          setDraft('');
          setBack(0);
          onSend(text);
        }}
      />
      <Text dimColor wrap="truncate">
        ctrl+d sends · ↑↓ or scrolling, pgup/pgdn a page · esc closes{lines.length > rows ? ` · ${top + 1}-${Math.min(lines.length, top + rows)} of ${lines.length}` : ''}
      </Text>
    </Box>
  );
}
