import { mergeWhenReadyStep } from './myprs.js';
import type { Review } from './types.js';

/**
 * What goes to GitHub from a PR's workspace, as data: the `p` menu (post the
 * comments, approve, request changes) and the `m` menu (merge now, merge when
 * ready). The workspace draws its key menus from this, and the `@` chat's
 * agent presses the same keys through its `review_menu` tool — one set of
 * items, one set of reasons an item is off, one set of daemon calls behind
 * them. `p n` (the note) is the workspace's alone: it opens an editor.
 */
export type ReviewMenuAction =
  | { kind: 'post' }
  | { kind: 'approve' }
  | { kind: 'request-changes' }
  | { kind: 'merge' }
  | { kind: 'auto-merge'; enable: boolean };

export interface ReviewMenuItem {
  /** the keys, as pressed: `p p`, `m w`… */
  keys: string;
  label: string;
  /** why it can't be picked now; a picked disabled item says this instead */
  disabled?: string;
  /** the question, when a pick is confirmed first */
  ask: string;
  action: ReviewMenuAction;
}

/** a review being written or posted: nothing goes up from under it */
const BUSY = ['reviewing', 'queued', 'posting'];

export function reviewMenu(r: Review): ReviewMenuItem[] {
  const pr = `${r.repository}#${r.number}`;
  const written = Boolean(r.summary || r.doc);
  const comments = r.findings?.length ?? 0;
  const busy = BUSY.includes(r.status) ? `${pr} is ${r.status} — wait for it to finish` : undefined;
  const when = mergeWhenReadyStep(r);
  return [
    {
      keys: 'p p',
      label: `post the comments (${comments})`,
      disabled: busy ?? (written ? undefined : 'nothing written to post yet — r r pre-reviews it'),
      ask: `post ${comments} comment(s) to ${pr}?`,
      action: { kind: 'post' },
    },
    { keys: 'p a', label: 'approve, with the review', disabled: busy, ask: `approve ${pr}?`, action: { kind: 'approve' } },
    { keys: 'p x', label: 'request changes, with the review', disabled: busy, ask: `request changes on ${pr}?`, action: { kind: 'request-changes' } },
    {
      keys: 'm m',
      label: 'merge it now',
      disabled: r.isDraft ? `${pr} is a draft — it has to be ready for review first` : undefined,
      ask: `merge ${pr}${r.reviewDecision === 'APPROVED' ? '' : ' — it is not approved'}?`,
      action: { kind: 'merge' },
    },
    {
      keys: 'm w',
      label: when.enable === false ? 'merge when ready: turn it off' : 'merge when ready',
      disabled: when.toast,
      ask: when.ask ?? '',
      action: { kind: 'auto-merge', enable: when.enable ?? true },
    },
  ];
}

/** the menu as the agent reads it: one line per item, and why one is off */
export function reviewMenuText(r: Review): string {
  return reviewMenu(r)
    .map((i) => `  ${i.keys}  ${i.label}${i.disabled ? ` — off: ${i.disabled}` : ''}`)
    .join('\n');
}
