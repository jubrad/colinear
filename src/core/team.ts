import { endSession, startSession, updateSession } from './sessions.js';

/**
 * A task worked by a Claude Code agent team: the operator opens the task's
 * session in their terminal as the team's lead (`T`), the lead splits the work
 * among teammates in the task's worktree, and colinear watches over hooks.
 *
 * Teams are interactive-only, so colinear cannot run one headless the way it
 * runs a task's agent. What it can do is everything around the session: name
 * it, prime it, show each teammate in the agents table while it works, log
 * the team's tasks on the issue, and — once the operator quits — put the work
 * through the same local review cycle every task gets before it is pushed.
 */

/** What a teammate hook reports, trimmed to the fields colinear reads. */
export interface TeamEvent {
  hook_event_name: string;
  session_id?: string;
  agent_id?: string;
  agent_type?: string;
  teammate_name?: string;
  task_id?: string;
  task_subject?: string;
}

/** The hook events colinear listens to; each is run in the background so it never slows the team. */
export const TEAM_HOOKS = ['SubagentStart', 'SubagentStop', 'TeammateIdle', 'TaskCreated', 'TaskCompleted'] as const;

/**
 * Claude Code `--settings` for a team-lead session: every hook colinear listens
 * to calls back into it with the task's id. `command` is how to run colinear
 * itself — the operator's `coli`, from source or built.
 */
export function teamSettings(command: string[], issueId: string): string {
  const line = [...command, 'hook', 'team', issueId].map(shellQuote).join(' ');
  const hook = [{ hooks: [{ type: 'command', command: line, async: true, timeout: 10 }] }];
  return JSON.stringify({ hooks: Object.fromEntries(TEAM_HOOKS.map((name) => [name, hook])) });
}

function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The lead's instructions: how a team works a colinear task. */
export function teamInstructions(identifier: string, branch: string | undefined): string {
  return [
    `## Working ${identifier} as a team`,
    `You are the lead of a Claude Code agent team on ${identifier}, opened by the operator from colinear. Split the work into tasks and spawn teammates for the parts that can go in parallel; keep the parts that cannot with one teammate or yourself.`,
    `- Every teammate shares this worktree${branch ? ` and its branch "${branch}"` : ''}. Give each a distinct set of files so their edits do not collide, and have each commit its own work here.`,
    `- Commit locally and stop. Do NOT push and do NOT open a PR: when the operator quits this session, colinear reviews the branch, hands any findings back to this conversation, and then publishes it.`,
    `- colinear shows each teammate and every task you create on ${identifier}, so name them for what they do.`,
    `- When the work is committed, tell the operator it is ready; they quit to hand it to colinear's review.`,
  ].join('\n');
}

interface Member {
  /** registry id in the agents table */
  agent: string;
  name: string;
}

interface Team {
  identifier: string;
  cwd: string;
  /** the lead's own row */
  lead: string;
  members: Map<string, Member>;
}

/**
 * The teams open right now, keyed by task id: who is on each, as rows in the
 * agents table. A teammate is registered the first time a hook names it and
 * goes idle (stays listed, quiet) when Claude Code says it did.
 */
export class TeamRoster {
  private teams = new Map<string, Team>();

  open(issueId: string, identifier: string, cwd: string, sessionId: string): void {
    this.close(issueId);
    const lead = startSession({ kind: 'work', label: identifier, origin: 'team lead, in your terminal', cwd, runtime: 'claude' });
    updateSession(lead, { sessionId, activity: 'leading an agent team' });
    this.teams.set(issueId, { identifier, cwd, lead, members: new Map() });
  }

  has(issueId: string): boolean {
    return this.teams.has(issueId);
  }

  /** The line to log on the task, if the event is one worth a line. */
  event(issueId: string, ev: TeamEvent): string | undefined {
    const team = this.teams.get(issueId);
    if (!team) return undefined;
    const name = ev.teammate_name ?? (ev.hook_event_name.startsWith('Subagent') ? ev.agent_type : undefined);
    const member = name ? this.member(team, name) : undefined;
    switch (ev.hook_event_name) {
      case 'SubagentStart':
        if (member) updateSession(member.agent, { status: 'running', endedAt: undefined, activity: 'working' });
        return undefined;
      case 'TeammateIdle':
      case 'SubagentStop':
        if (member) updateSession(member.agent, { activity: 'idle' });
        return undefined;
      case 'TaskCreated':
        return `team: ${name ? `${name} added` : 'added'} task ${ev.task_id ?? '?'} — ${ev.task_subject ?? ''}`.trim();
      case 'TaskCompleted':
        if (member) updateSession(member.agent, { activity: `finished ${ev.task_subject ?? 'a task'}` });
        return `team: ${name ? `${name} finished` : 'finished'} task ${ev.task_id ?? '?'} — ${ev.task_subject ?? ''}`.trim();
      default:
        return undefined;
    }
  }

  /** Everyone on the team, then the lead, marked finished. The names that were on it, for the log. */
  close(issueId: string): string[] {
    const team = this.teams.get(issueId);
    if (!team) return [];
    this.teams.delete(issueId);
    for (const m of team.members.values()) endSession(m.agent, 'done');
    endSession(team.lead, 'done');
    return [...team.members.values()].map((m) => m.name);
  }

  private member(team: Team, name: string): Member {
    const existing = team.members.get(name);
    if (existing) return existing;
    const agent = startSession({ kind: 'teammate', label: `${team.identifier} · ${name}`, origin: `teammate on ${team.identifier}'s team`, cwd: team.cwd, runtime: 'claude' });
    updateSession(agent, { activity: 'joined the team' });
    const m = { agent, name };
    team.members.set(name, m);
    return m;
  }
}
