import { useStdin } from 'ink';
import { useEffect, useRef } from 'react';

const ARROW = /\x1b(?:\[|O)([AB])/g;

/**
 * Lines to scroll for one chunk of input that is nothing but ↑ and ↓: down
 * minus up. A touchpad or wheel arrives as arrow keys (index.tsx asks the
 * terminal for that, mode 1007), several to a notch and often in one read —
 * and Ink's useInput reports a chunk of five ↑ as a single ↑, so a swipe that
 * reads key by key barely moves. Anything else in the chunk is typing: 0.
 */
export function arrowSteps(chunk: string): number {
  if (!chunk || chunk.replace(ARROW, '') !== '') return 0;
  let steps = 0;
  for (const m of chunk.matchAll(ARROW)) steps += m[1] === 'B' ? 1 : -1;
  return steps;
}

/**
 * ↑/↓ — and so a touchpad — as a scroll, counted from the raw chunk rather
 * than from useInput's one-event-per-read. `onScroll` gets lines, negative
 * for up. Only while `active`, so a multi-line input can keep its arrows.
 */
export function useArrowScroll(active: boolean, onScroll: (lines: number) => void): void {
  const { internal_eventEmitter: events } = useStdin();
  const handler = useRef(onScroll);
  handler.current = onScroll;
  useEffect(() => {
    if (!active || !events) return;
    const onInput = (chunk: string | Buffer) => {
      const steps = arrowSteps(String(chunk));
      if (steps) handler.current(steps);
    };
    events.on('input', onInput);
    return () => {
      events.removeListener('input', onInput);
    };
  }, [active, events]);
}
