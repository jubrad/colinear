import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentFor, agentNamed } from './agent.js';
import { STATE_DIR, log } from './log.js';
import type { Config, Review, SessionSpend, Task } from './types.js';

/**
 * Open a terminal running the configured runtime's resume command in the
 * task's worktree.
 * The transcript is shared, so an interactive session picks up exactly where
 * the headless agent stopped — and a later `r` (resume) hands the same
 * conversation back to colinear.
 *
 * The command is written to a script file and executed directly (never typed
 * into the terminal), so shell config/prompts can't mangle it. Terminal
 * preference: config `terminal` ("ghostty" | "terminal"), else Ghostty when
 * installed, else Terminal.app.
 */
export function attachInTerminal(cfg: Config, target: Attachable, delayMs = 0): boolean {
  if (!target.sessionId || !target.worktree || process.platform !== 'darwin') return false;
  // a runtime that cannot hand a session to a terminal says so here rather
  // than opening a window onto a command that will not work
  const runtime = target.runtime ? agentNamed(cfg, target.runtime) : agentFor(cfg);
  const argv = runtime.attachArgv({
    sessionId: target.sessionId,
    permissionMode: cfg.attachPermissionMode,
  });
  if (!argv) return false;

  const scriptPath = join(STATE_DIR, `attach-${target.identifier.replace(/[^\w.-]/g, '-')}.sh`);
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(
      scriptPath,
      [
        '#!/bin/zsh',
        `cd ${JSON.stringify(target.worktree)} || exit 1`,
        // headless agents run auto-accept; the interactive session should too
        `exec ${runtime.cli.command} ${argv.map((a) => JSON.stringify(a)).join(' ')}`,
        '',
      ].join('\n'),
    );
    chmodSync(scriptPath, 0o755);
  } catch (err) {
    log(`attach script write failed: ${err}`);
    return false;
  }

  const useGhostty =
    cfg.terminal === 'ghostty' || (cfg.terminal === undefined && existsSync('/Applications/Ghostty.app'));

  setTimeout(() => {
    if (useGhostty) {
      // New Ghostty instance running the attach script. --window-save-state=never
      // stops it restoring your existing tabs/splits into the new window.
      // (Ghostty has no IPC/AppleScript yet, so a tab in the current window
      // isn't scriptable — new window is the best it allows.)
      execFile(
        'open',
        ['-na', 'Ghostty.app', '--args', '--window-save-state=never', '-e', scriptPath],
        (err) => {
          if (err) log(`ghostty attach failed for ${target.identifier}: ${err}`);
        },
      );
    } else {
      const osa = [
        'tell application "Terminal"',
        '  activate',
        `  do script "exec ${scriptPath.replace(/"/g, '\\"')}"`,
        'end tell',
      ].join('\n');
      execFile('osascript', ['-e', osa], (err) => {
        if (err) log(`terminal attach failed for ${target.identifier}: ${err}`);
      });
    }
  }, delayMs);
  return true;
}

const ACTIVE_STATUSES = ['triage', 'working', 'checks'];

/** What attaching needs: tasks and PR reviews both qualify. */
export interface Attachable {
  id: string;
  identifier: string;
  sessionId?: string;
  worktree?: string;
  /** an agent is mid-session, so it must be suspended before we take over */
  live: boolean;
  /**
   * Which runtime owns this conversation, from the ledger. Absent means the
   * config's answer will do — either the row predates the ledger, or there is
   * only one runtime in play. It is read from the last session rather than the
   * first because that is the one `sessionId` points at.
   */
  runtime?: string;
}

/**
 * The runtime that owns a row's current session: the last one in its ledger,
 * since that is the session `sessionId` points at. Undefined for rows from
 * before the ledger named runtimes, which the config's answer covers.
 */
export const sessionRuntime = (row: { spend?: SessionSpend[] }): string | undefined => row.spend?.at(-1)?.runtime;

/**
 * A review as something `s` can open. Reviews can run on a runtime other than
 * the config's — `c` picks a model, and the model names its runtime — so the
 * owner is read from the ledger exactly as a task's is. Without it, a Codex
 * review was handed to `claude --resume`, which found nothing and exited.
 */
export const reviewAttachable = (review: Review, live: boolean): Attachable => ({
  id: review.id,
  identifier: `${review.repository.split('/')[1] ?? review.repository}-${review.number}`,
  sessionId: review.sessionId,
  worktree: review.worktree,
  live,
  runtime: sessionRuntime(review),
});

const asAttachable = (task: Task): Attachable => ({
  id: task.issue.id,
  identifier: task.issue.identifier,
  sessionId: task.sessionId,
  worktree: task.worktree,
  live: ACTIVE_STATUSES.includes(task.status),
  runtime: sessionRuntime(task),
});

export type PendingAction =
  | {
      kind: 'attach';
      mode: 'claude' | 'shell';
      worktree: string;
      sessionId?: string;
      /** the runtime that owns the session; absent means the config's */
      runtime?: string;
      identifier: string;
      issueId: string;
      /** transcript flush grace when a live agent was just suspended */
      waitMs: number;
    }
  /** enter a project's design session in a real terminal (see :plan `c`) */
  | {
      kind: 'plan-chat';
      projectId: string;
      projectName: string;
      worktree: string;
      sessionId: string;
      /** start this id, or resume it */
      fresh: boolean;
      primer?: string;
    }
  /** lead an agent team on a task from this terminal (`T`); the daemon prepared the session */
  | {
      kind: 'team';
      issueId: string;
      identifier: string;
      worktree: string;
      sessionId: string;
      /** start this id, or resume the task's session */
      fresh: boolean;
      primer: string;
    }
  | { kind: 'edit-config'; path: string }
  /** open a file in $EDITOR, then tell the daemon to re-read it */
  | { kind: 'edit-file'; path: string; reviewId: string }
  /** open a file in $EDITOR to read or copy from — nothing is re-read after */
  | { kind: 'view-file'; path: string }
  /** open a plan draft in $EDITOR, then tell the daemon to re-absorb it */
  | { kind: 'edit-plan'; path: string; projectId: string }
  /** answer a question set in $EDITOR, then submit what came back */
  | { kind: 'edit-answers'; path: string; issueId: string; count: number }
  /** restart the TUI process on new code; the daemon and its agents stay up */
  | { kind: 'reload-ui' };

let pending: PendingAction | null = null;

/**
 * The view to land on when the TUI comes back from handing the terminal to
 * something else. Without it, editing a review doc drops you on the board.
 */
let resumeView: { name: string; param?: string } | null = null;

export function rememberView(name: string, param?: string): void {
  resumeView = { name, param };
}

export function consumeResumeView(): { name: string; param?: string } | null {
  const v = resumeView;
  resumeView = null;
  return v;
}

export function setPendingAction(action: PendingAction): void {
  pending = action;
}

/** index.tsx consumes this after the TUI unmounts to run a child in place. */
export function consumePendingAction(): PendingAction | null {
  const p = pending;
  pending = null;
  return p;
}

/**
 * Shared view action. Default mode hands THIS terminal to claude: the TUI
 * unmounts, `claude --resume` runs in place, and colinear re-renders when you
 * quit claude. Config terminal: "ghostty" | "terminal" opens a window instead.
 */
export function attachSession(
  task: Task,
  ctx: {
    cfg: Config;
    dispatcher: { suspend(id: string): boolean };
    toast: (text: string, kind?: 'info' | 'ok' | 'err') => void;
    quit: () => void;
  },
): void {
  attachTo(asAttachable(task), ctx.cfg, (id) => ctx.dispatcher.suspend(id), ctx.toast, ctx.quit);
}

/**
 * Hand the terminal to the runtime's resume command on this session. A live agent is
 * suspended first — one writer per transcript — and the caller decides what
 * suspending means for its own kind of work.
 */
export function attachTo(
  target: Attachable,
  cfg: Config,
  suspend: (id: string) => void,
  toast: (text: string, kind?: 'info' | 'ok' | 'err') => void,
  quit: () => void,
): void {
  if (!target.sessionId || !target.worktree) {
    toast('no session to attach yet', 'err');
    return;
  }
  // Gated here rather than at each view's `s`, so a runtime that cannot hand a
  // session to a terminal says so once and says it everywhere. This is the
  // difference between a feature that is off and a key that appears to work.
  const runtime = target.runtime ? agentNamed(cfg, target.runtime) : agentFor(cfg);
  if (!runtime.capabilities.attach) {
    toast(`${runtime.name} sessions cannot be opened in a terminal — enter reads the transcript`, 'err');
    return;
  }
  // The stored path is a claim, not a fact — a checkout can be removed by
  // anything, and dropping someone into a directory that is not there is a
  // worse answer than saying so. `r` rebuilds it from the branch.
  if (!existsSync(target.worktree)) {
    toast(`${target.identifier}: its worktree is gone — r rebuilds it from the branch`, 'err');
    return;
  }
  if (target.live) suspend(target.id);

  if (cfg.terminal === 'ghostty' || cfg.terminal === 'terminal') {
    attachInTerminal(cfg, target, target.live ? 1500 : 0);
    toast(`${target.identifier}: opening terminal${target.live ? ' (agent suspended)' : ''}`, 'info');
    return;
  }

  pending = {
    kind: 'attach',
    mode: 'claude',
    worktree: target.worktree,
    sessionId: target.sessionId,
    runtime: target.runtime,
    identifier: target.identifier,
    issueId: target.id,
    waitMs: target.live ? 1500 : 0,
  };
  quit();
}

/** Drop into a plain shell in the task's worktree (agent keeps running). */
export function attachShell(
  task: Task,
  ctx: { toast: (text: string, kind?: 'info' | 'ok' | 'err') => void; quit: () => void },
): void {
  if (!task.worktree) {
    ctx.toast('no worktree yet', 'err');
    return;
  }
  if (!existsSync(task.worktree)) {
    ctx.toast(`${task.issue.identifier}: its worktree is gone — r rebuilds it from the branch`, 'err');
    return;
  }
  shellIn(task.worktree, task.issue.identifier, ctx, task.issue.id);
}

/**
 * A shell in any checkout colinear cut — a task's, or a project's design
 * worktree. The same door as `S` on a task: nothing is suspended and nothing
 * is resumed on the way out, because opening a shell is not taking over a
 * conversation. `issueId` is only there so the caller that *is* a task keeps
 * its "resume in the background?" prompt.
 */
export function shellIn(
  worktree: string,
  identifier: string,
  ctx: { quit: () => void },
  issueId = '',
): void {
  pending = { kind: 'attach', mode: 'shell', worktree, identifier, issueId, waitMs: 0 };
  ctx.quit();
}
