import { Box, Text, useInput } from 'ink';
import { useMemo, useState } from 'react';
import type { AskState, AskSummary } from '../core/ask.js';
import { age } from '../core/fleet.js';
import { theme } from '../theme.js';
import { spinner } from './format.js';
import { TextArea, wrap } from './TextArea.js';
import { useArrowScroll } from './wheel.js';

/**
 * `@`: a chat with an agent that can run colinear. Ask it for something —
 * "find every PR in this stack, add them to reviews and start a local review
 * on each" — and it does it with colinear's own tools and `gh`, then says
 * what it did. The conversation lives in the daemon: close this and it keeps
 * working, and it is still here when you come back.
 */
export function AskPopup(props: {
  state: AskState;
  /** inner width and height, inside the popup frame */
  width: number;
  height: number;
  now: number;
  onSend: (text: string) => void;
  onClose: () => void;
  onReset: () => void;
  onCancel: () => void;
  /** the saved conversations, newest first */
  onHistory: () => Promise<AskSummary[]>;
  onOpen: (id: string) => void;
  /** y or n to what it wants to do on GitHub */
  onConfirm: (id: string, yes: boolean) => void;
}) {
  const { state, width, height, now, onSend, onClose, onReset, onCancel, onHistory, onOpen, onConfirm } = props;

  const [draft, setDraft] = useState('');
  /** `ctrl-o`: the past conversations, in place of this one */
  const [history, setHistory] = useState<AskSummary[] | null>(null);
  const [pick, setPick] = useState(0);
  /** lines scrolled up from the bottom of the conversation */
  const [back, setBack] = useState(0);

  // the conversation as rows, newest at the bottom
  const lines = useMemo(() => {
    const out: Array<{ text: string; who?: 'you' | 'colinear' }> = [];
    for (const m of state.messages) {
      const label = m.from === 'you' ? 'you' : 'colinear';
      const body = m.text.split('\n').flatMap((l) => (l ? wrap(l, width - 2).map((w) => w.text) : ['']));
      // a gap between messages, not after the last: the newest line sits on the bottom
      if (out.length) out.push({ text: '' });
      out.push({ text: label, who: m.from });
      for (const b of body) out.push({ text: `  ${b}` });
    }
    return out;
  }, [state.messages, width]);

  // title, status, a rule, the two-line input, the hints
  const room = Math.max(3, height - 7);
  const maxBack = Math.max(0, lines.length - room);
  const from = Math.max(0, lines.length - room - Math.min(back, maxBack));
  const shown = lines.slice(from, from + room);
  /** it is waiting on a y or n: the keyboard answers that, and the input waits */
  const asking = !history && state.confirm ? state.confirm : undefined;
  // ↑/↓ scroll the conversation while the message is one line — which is also
  // what a touchpad or wheel does, since the terminal turns scrolling into
  // arrow keys in a full-screen app (index.tsx asks for that). A message of
  // several lines keeps them to move between its lines; pgup/pgdn scroll either way.
  const arrows = !draft.includes('\n');
  useArrowScroll(!history && arrows, (lines) => setBack((b) => Math.max(0, Math.min(maxBack, b - lines))));

  const openHistory = () => {
    setPick(0);
    setHistory([]);
    void onHistory().then(setHistory);
  };

  useInput((input, key) => {
    if (history) {
      // the list has the keyboard: nothing is being typed
      if (key.escape || (key.ctrl && input === 'o')) return setHistory(null);
      if (key.upArrow || input === 'i') return setPick((p) => Math.max(0, p - 1));
      if (key.downArrow || input === 'k') return setPick((p) => Math.min(Math.max(0, history.length - 1), p + 1));
      if (key.return && history[pick]) {
        onOpen(history[pick].id);
        setBack(0);
        return setHistory(null);
      }
      if (key.ctrl && input === 'n') {
        onReset();
        return setHistory(null);
      }
      return;
    }
    if (key.escape) return onClose();
    if (asking && (input === 'y' || input === 'n')) {
      setBack(0);
      return onConfirm(asking.id, input === 'y');
    }
    if (key.ctrl && input === 'o') return openHistory();
    if (key.pageUp) return setBack((b) => Math.min(maxBack, b + room - 1));
    if (key.pageDown) return setBack((b) => Math.max(0, b - (room - 1)));
    if (key.ctrl && input === 'n') {
      setBack(0);
      return onReset();
    }
    if (key.ctrl && input === 'x' && state.busy) return onCancel();
  });

  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text bold color={theme.key}>
          ask colinear
        </Text>
        {state.confirmOff ? (
          <Text color={theme.warn}> — posts and merges without asking in this conversation (tell it to ask again)</Text>
        ) : (
          <Text dimColor> — it finds PRs, reviews them, and posts or merges with the p and m menus once you say y</Text>
        )}
      </Text>
      {history ? (
        <Box flexDirection="column" height={room + 4}>
          <Text bold color={theme.header}>
            past conversations <Text dimColor>({history.length})</Text>
          </Text>
          {!history.length && <Text dimColor>  nothing yet — what you ask is kept here</Text>}
          {history.slice(Math.max(0, Math.min(pick - Math.floor((room + 2) / 2), history.length - (room + 2))), Math.max(0, Math.min(pick - Math.floor((room + 2) / 2), history.length - (room + 2))) + room + 2).map((h) => {
            const on = h === history[pick];
            const current = h.id === state.id;
            return (
              <Text key={h.id} wrap="truncate" inverse={on}>
                {` ${age(h.updatedAt, now).padEnd(5)}`}
                <Text dimColor={!on}>{`${String(h.count).padStart(3)} msgs  `}</Text>
                {current ? <Text color={on ? undefined : theme.accent}>(open) </Text> : null}
                {h.title || '(empty)'}
              </Text>
            );
          })}
        </Box>
      ) : (
      <Box flexDirection="column" height={room}>
        {!lines.length && (
          <Text dimColor>
            {'  '}e.g. "find all PRs in the stack under owner/repo#123, add them to reviews and start a local review on each"
          </Text>
        )}
        {shown.map((l, i) =>
          l.who ? (
            <Text key={i} bold color={l.who === 'you' ? theme.accent : theme.ok}>
              {l.text}
            </Text>
          ) : (
            <Text key={i} wrap="truncate">
              {l.text}
            </Text>
          ),
        )}
      </Box>
      )}
      {asking && (
      <Text wrap="truncate">
        <Text bold color={theme.warn}>{asking.text}</Text>
        <Text color={theme.key}> y</Text>
        <Text dimColor> does it · </Text>
        <Text color={theme.key}>n</Text>
        <Text dimColor> declines{state.confirmQueued ? ` · ${state.confirmQueued} more after this` : ''}</Text>
      </Text>
      )}
      {!history && !asking && (
      <Text wrap="truncate" color={state.busy ? theme.warn : theme.dim}>
        {state.busy ? `${spinner(now)} ${state.activity ?? 'working…'}${state.queued ? ` · ${state.queued} more queued` : ''}` : back ? `↑ ${back} lines up · ↓/pgdn` : ' '}
      </Text>
      )}
      {!history && <Text color={theme.border}>{'─'.repeat(Math.max(0, width))}</Text>}
      {!history && (
      <TextArea
        value={draft}
        onChange={setDraft}
        focus={!asking}
        width={width}
        height={2}
        submitOnEnter
        placeholder={state.busy ? 'type the next thing — it waits its turn' : 'ask colinear to do something…'}
        onSubmit={() => {
          if (!draft.trim()) return;
          onSend(draft);
          setDraft('');
          setBack(0);
        }}
      />
      )}
      <Text dimColor wrap="truncate">
        {history
          ? 'i/k pick · enter opens it · ctrl-n new conversation · esc back'
          : asking
            ? 'y does it · n declines · ↑/↓ pgup/pgdn scroll · esc closes (it waits)'
            : `enter sends · ↑/↓ pgup/pgdn scroll · ${state.busy ? 'ctrl-x stops it · ' : ''}ctrl-o past conversations · ctrl-n new · esc closes (it keeps working)`}
      </Text>
    </Box>
  );
}
