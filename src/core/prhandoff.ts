import { existsSync } from 'node:fs';
import { agentNamed } from './agent.js';
import type { PrSession } from './prsessions.js';
import type { Config, Review, ReviewFinding, ReviewHandoffRound } from './types.js';

/** how many hand-off rounds a review (or a task, before it pushes) keeps, and how much of each answer */
export const HANDOFF_ROUNDS = 20;
export const HANDOFF_REPLY = 8000;

/**
 * A hand-off history with one round added or brought up to date — matched by
 * when it was sent, which is what stays fixed while it waits for an answer.
 * Every hand-off writes its trail through this: :pulls' `r l`, a task's
 * rounds before it pushes, and the automatic rounds on its PR after.
 */
export function withRound(rounds: ReviewHandoffRound[] | undefined, round: ReviewHandoffRound, patch: Partial<ReviewHandoffRound> = {}): ReviewHandoffRound[] {
  const list = rounds ?? [];
  const at = list.findIndex((r) => r.at === round.at);
  const next = at === -1 ? [...list, { ...round, ...patch }] : list.map((r, i) => (i === at ? { ...r, ...patch } : r));
  return next.map((r) => (r.reply && r.reply.length > HANDOFF_REPLY ? { ...r, reply: r.reply.slice(0, HANDOFF_REPLY) } : r)).slice(-HANDOFF_ROUNDS);
}

/**
 * `r` in :pulls: review one of your PRs locally, then hand what the review
 * found to the agent that wrote the PR — the Claude Code or Codex session
 * behind it, resumed headless in the directory it ran in, so the findings
 * arrive in the conversation that already knows why the code is the way it
 * is. Nothing reaches GitHub: the agent fixes and pushes, or says why not.
 */

/**
 * The session to hand a PR's review to: the strongest tie that wrote code —
 * named by the PR, linked to it, or run on its branch. A transcript
 * that only mentions the PR is too weak a tie to send work into, and
 * colinear's own reviews of it never wrote it.
 */
export function authorSession(sessions: PrSession[] | undefined): PrSession | undefined {
  return authorSessions(sessions)[0];
}

/** Every session a PR's review could go to, the default first — what `e` in :pulls walks. */
export function authorSessions(sessions: PrSession[] | undefined): PrSession[] {
  // Not by label: `r` resumes the author's own session under the PR's name
  // (`owner/repo#123`), the same shape a review's label has, and filtering on
  // it hid the author from its own PR for as long as that session ran and ten
  // minutes after.
  return (sessions ?? []).filter((s) => s.via !== 'mentions' && !s.review);
}

/**
 * What sending a PR's review to its author should do, decided by its head:
 * - `send` — a finished review of the head as it stands, not yet sent: send
 *   it as it is, rather than reviewing again;
 * - `sent` — it was already sent at this head: the agent has pushed nothing
 *   since, so sending again would only repeat it;
 * - `review` — never reviewed, failed, or the PR has moved on: review first.
 */
export function handoffPlan(review: Pick<Review, 'status' | 'headSha' | 'reviewedSha' | 'handoff'> | undefined): 'send' | 'sent' | 'review' {
  if (!review || review.status !== 'ready') return 'review';
  if (review.headSha && review.reviewedSha && review.headSha !== review.reviewedSha) return 'review';
  const h = review.handoff;
  if (h && (h.state === 'sent' || h.state === 'sending') && (!h.sha || h.sha === review.reviewedSha)) return 'sent';
  return 'send';
}

/** Short enough for a confirm line: `claude 3604853a`. */
export const sessionTag = (s: Pick<PrSession, 'runtime' | 'id'>) => `${s.runtime} ${s.id.slice(0, 8)}`;

/** The turn the agent is given: the review's findings, and what to do with them. */
export function findingsText(review: Review, findings: ReviewFinding[]): string {
  const lines = findings.map((f) => {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'the change as a whole';
    return `- **${where}** (${f.severity ?? 'consider'}) — ${f.comment.trim()}`;
  });
  return [
    `colinear reviewed your PR ${review.repository}#${review.number} (${review.url}) locally and left ${findings.length} comment${findings.length === 1 ? '' : 's'}.`,
    '',
    ...lines,
    '',
    `Work through them: fix what should be fixed, and say plainly where you disagree rather than making a change you think is wrong. Push to the PR's branch${review.headRefName ? ` (${review.headRefName})` : ''} when you are done. Do not comment on the PR or reply on GitHub — the operator does that.`,
  ].join('\n');
}

/**
 * Resume the session with the findings as its next turn. Headless, in the
 * directory it ran in — Claude Code files a conversation under its working
 * directory, and the agent's edits belong in that checkout. Shows in :agents
 * while it works.
 */
export async function sendToSession(
  cfg: Config,
  session: PrSession,
  review: Pick<Review, 'repository' | 'number'>,
  text: string,
  origin = 'you pressed r in :pulls: the review, back to its author',
): Promise<{ ok: boolean; text: string }> {
  if (!existsSync(session.cwd)) {
    return { ok: false, text: `${sessionTag(session)} ran in ${session.cwd}, which is gone — it cannot be resumed there` };
  }
  const backend = agentNamed(cfg, session.runtime);
  const result = await backend.runSession({
    prompt: text,
    cwd: session.cwd,
    resume: session.id,
    permissions: { mode: cfg.agentPermissionMode, deny: cfg.denyTools },
    agent: { kind: 'work', label: `${review.repository}#${review.number}`, origin },
    callbacks: {
      onActivity: () => {},
      onSessionId: () => {},
      // nobody is at this session's terminal: it decides, and says what it decided
      onQuestion: (q) => q.answer(q.questions.map(() => 'The operator is not watching this turn. Use your judgement and say in your reply what you decided and why.')),
    },
  });
  if (result.isError) return { ok: false, text: `${sessionTag(session)}: ${result.errors.join('; ').slice(0, 200) || 'the session failed'}` };
  return { ok: true, text: result.text.trim() };
}
