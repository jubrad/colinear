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
  | { kind: 'post'; force?: boolean }
  | { kind: 'approve'; force?: boolean }
  | { kind: 'request-changes'; force?: boolean }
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

/**
 * Whether this kind of review has already gone up at the PR's current state:
 * colinear's record of the last send, at the commit it would be sent at now.
 * Sending it again is a no-op unless forced, so the menu offers it as "again".
 */
export function sentAtHead(r: Review, kind: 'post' | 'approve' | 'request-changes'): boolean {
  const event = kind === 'post' ? 'COMMENT' : kind === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES';
  const sha = r.summary || r.doc ? (r.reviewedSha ?? r.headSha) : r.headSha;
  return Boolean(r.posted && sha && r.posted.sha === sha && r.posted.event === event);
}

/**
 * A finished colinear review of the PR's current head: running it again would
 * read the same code to say the same thing, so a sweep goes straight to
 * sending. Forced (or `r r` in the workspace), it runs anyway.
 */
export function reviewedAtHead(r: Review): boolean {
  if (!(r.summary || r.doc) || !r.headSha) return false;
  if (!['ready', 'commented', 'approved', 'changes_requested'].includes(r.status)) return false;
  return r.reviewedSha === r.headSha || r.posted?.sha === r.headSha;
}

/** a review being written or posted: nothing goes up from under it */
const BUSY = ['reviewing', 'queued', 'posting'];

export function reviewMenu(r: Review): ReviewMenuItem[] {
  const pr = `${r.repository}#${r.number}`;
  const written = Boolean(r.summary || r.doc);
  const comments = r.findings?.length ?? 0;
  const busy = BUSY.includes(r.status) ? `${pr} is ${r.status} — wait for it to finish` : undefined;
  const when = mergeWhenReadyStep(r);
  // already sent at this head: the same keys send it again, said as such
  const again = (kind: 'post' | 'approve' | 'request-changes', label: string, ask: string) =>
    sentAtHead(r, kind)
      ? { label: `${label} — sent already; again resends`, ask: `already sent at this head — ${ask.replace(/\?$/, '')} again?`, action: { kind, force: true } }
      : { label, ask, action: { kind } };
  return [
    {
      keys: 'p p',
      ...again('post', `post the comments (${comments})`, `post ${comments} comment(s) to ${pr}?`),
      disabled: busy ?? (written ? undefined : 'nothing written to post yet — r r pre-reviews it'),
    },
    { keys: 'p a', ...again('approve', 'approve, with the review', `approve ${pr}?`), disabled: busy },
    { keys: 'p x', ...again('request-changes', 'request changes, with the review', `request changes on ${pr}?`), disabled: busy },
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
