import { useCallback, useState } from 'react';

/**
 * A view's `/` filter, kept for this run of the TUI. A view's state goes when
 * the view does, and most lists send you somewhere — enter on a task, a PR, a
 * project — that esc comes back from; without this, coming back landed on the
 * whole list again. Esc in the filter bar (or on a filtered list) sets it to ''
 * and so clears it for good. Not persisted: a fresh start opens unfiltered.
 */
const kept = new Map<string, string>();

export function useKeptQuery(view: string): [string, (q: string) => void] {
  const [query, setState] = useState(() => kept.get(view) ?? '');
  const setQuery = useCallback(
    (q: string) => {
      if (q) kept.set(view, q);
      else kept.delete(view);
      setState(q);
    },
    [view],
  );
  return [query, setQuery];
}
