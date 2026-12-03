import { createConnection } from 'node:net';
import { encode, SOCKET_PATH } from './protocol.js';
import type { TeamEvent } from './team.js';

/**
 * `coli hook team <task id>`: what a team-lead session's hooks run. Claude Code
 * pipes the hook's JSON on stdin; the fields colinear reads go to the daemon,
 * and the hook exits 0 whatever happens — it runs in the background, and a
 * daemon that is down must never get in a team's way.
 */
export async function teamHookCommand(id: string | undefined): Promise<void> {
  if (!id) process.exit(0);
  const raw = await readStdin();
  let ev: TeamEvent | undefined;
  try {
    const all = JSON.parse(raw) as Record<string, unknown>;
    const str = (k: string) => (typeof all[k] === 'string' ? (all[k] as string) : undefined);
    const name = str('hook_event_name');
    if (name) {
      ev = {
        hook_event_name: name,
        session_id: str('session_id'),
        agent_id: str('agent_id'),
        agent_type: str('agent_type'),
        teammate_name: str('teammate_name'),
        task_id: str('task_id'),
        task_subject: str('task_subject')?.slice(0, 160),
      };
    }
  } catch {
    // not JSON: nothing to report
  }
  if (ev) await send({ t: 'cmd', cmd: { name: 'teamEvent', id, event: ev } }).catch(() => {});
  process.exit(0);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c: string) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function send(msg: Parameters<typeof encode>[0]): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(SOCKET_PATH);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timeout'));
    }, 3000);
    socket.on('connect', () =>
      socket.end(encode(msg), () => {
        clearTimeout(timer);
        resolve();
      }),
    );
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
