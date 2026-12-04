import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDecoder, type ClientMsg } from './protocol.js';
import { listSessions } from './sessions.js';
import { TEAM_HOOKS, TeamRoster, teamInstructions, teamSettings } from './team.js';

/**
 * An agent team led from the operator's terminal (`T`). What is pinned: the
 * lead's settings hook every team event back into colinear, in the
 * background; each teammate a hook names becomes one row in the agents table
 * and they all end with the team; the lead is told to commit and leave the
 * push to colinear; the hook command itself reaches the daemon's socket and
 * exits 0 even when there is no daemon.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

// the settings: every hook, async, calling `<coli> hook team <id>`
const settings = JSON.parse(teamSettings(['/usr/bin/node', '/opt/my coli/index.js'], 'issue-1')) as {
  hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; async: boolean }> }>>;
};
check('every team hook is configured', TEAM_HOOKS.every((h) => settings.hooks[h]?.[0]?.hooks[0]?.type === 'command'));
const line = settings.hooks.TeammateIdle[0].hooks[0];
check('a hook runs colinear with the task id, paths quoted', line.command === `/usr/bin/node '/opt/my coli/index.js' hook team issue-1`, line.command);
check('and in the background, so it never slows the team', line.async === true);

// the roster: one row per teammate, all ended with the team
const roster = new TeamRoster();
roster.open('T1', 'APP-12', '/tmp/wt', 'sess-1');
check('the lead is a row', listSessions().some((s) => s.label === 'APP-12' && s.sessionId === 'sess-1' && s.status === 'running'));
roster.event('T1', { hook_event_name: 'SubagentStart', agent_type: 'backend' });
roster.event('T1', { hook_event_name: 'TeammateIdle', teammate_name: 'backend' });
const created = roster.event('T1', { hook_event_name: 'TaskCreated', teammate_name: 'docs', task_id: '3', task_subject: 'Document the flag' });
check('a created task is a line on the issue', created === 'team: docs added task 3 — Document the flag', created);
const done = roster.event('T1', { hook_event_name: 'TaskCompleted', teammate_name: 'backend', task_id: '1', task_subject: 'Wire the endpoint' });
check('and so is a finished one', done === 'team: backend finished task 1 — Wire the endpoint', done);
const mates = listSessions().filter((s) => s.kind === 'teammate');
check('each named teammate is one row', mates.length === 2 && mates.every((m) => m.label.startsWith('APP-12 · ')), JSON.stringify(mates.map((m) => m.label)));
check('an idle teammate says so', mates.find((m) => m.label === 'APP-12 · backend')?.activity === 'finished Wire the endpoint');
check('a hook for a task with no team is ignored', roster.event('T2', { hook_event_name: 'TaskCreated', task_subject: 'x' }) === undefined);
const names = roster.close('T1');
check('closing names who was on it', names.join(',') === 'backend,docs', names.join(','));
check('and ends every row', listSessions().filter((s) => s.label.startsWith('APP-12')).every((s) => s.status === 'done'));

// the lead's instructions: commit, never push — colinear publishes after its review
const how = teamInstructions('APP-12', 'app-12-branch');
check('the lead commits and leaves the push to colinear', /Do NOT push and do NOT open a PR/.test(how) && /app-12-branch/.test(how));

// the hook command, end to end: stdin JSON in, a teamEvent on the socket out, exit 0
const dir = mkdtempSync(join(tmpdir(), 'coli-team-'));
const sock = join(dir, 's.sock');
const got: ClientMsg[] = [];
const server = createServer((s) => {
  s.setEncoding('utf8');
  const decode = createDecoder<ClientMsg>((m) => got.push(m));
  s.on('data', (c: string) => decode(c));
});
await new Promise<void>((r) => server.listen(sock, r));
const runHook = (socket: string, input: string) =>
  new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, join(import.meta.dirname, '..', 'index.tsx'), 'hook', 'team', 'issue-9'], {
      env: { ...process.env, COLINEAR_SOCKET: socket, COLINEAR_STATE_DIR: dir },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.stdin.end(input);
    child.on('exit', (code) => resolve(code ?? -1));
  });
const code = await runHook(sock, JSON.stringify({ hook_event_name: 'TaskCompleted', teammate_name: 'backend', task_id: '1', task_subject: 'Wire it', transcript_path: '/x' }));
await new Promise((r) => setTimeout(r, 200));
check('the hook exits 0', code === 0, String(code));
const sent = got.find((m) => m.t === 'cmd');
check(
  'and sends the daemon the event, trimmed to what colinear reads',
  sent?.t === 'cmd' && sent.cmd.name === 'teamEvent' && sent.cmd.id === 'issue-9' && sent.cmd.event.teammate_name === 'backend' && !('transcript_path' in sent.cmd.event),
  JSON.stringify(sent),
);
check('with no daemon it still exits 0', (await runHook(join(dir, 'nobody.sock'), '{"hook_event_name":"TeammateIdle"}')) === 0);
server.close();
rmSync(dir, { recursive: true, force: true });

if (failures.length) {
  console.error(`FAIL\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — a team-lead session hooks every team event back in the background; each teammate\n     is a row that ends with the team; the lead commits and colinear publishes; the hook\n     reaches the socket and exits 0 without one');
