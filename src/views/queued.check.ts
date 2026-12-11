import { PassThrough } from 'node:stream';
import { Box, render, useInput } from 'ink';
import { createElement } from 'react';
import { SessionInbox } from '../core/agents/shared.js';
import { Dispatcher } from '../core/dispatcher.js';
import { store } from '../core/store.js';
import type { Config, Task } from '../core/types.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { useTaskActions } from './taskActions.js';

/**
 * Messages queued for a task's next session can be edited, dropped, or sent
 * now. Pinned: an edit only lands on the message the operator saw (the list
 * moves when a session takes it), "send now" reaches a live session or jumps
 * the queue past the concurrency limit, and blockers and questions are not
 * jumped. Then the `M` list, rendered for real.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));

const task = (id: string, extra: Partial<Task> = {}) =>
  ({
    issue: { id, identifier: id, title: `task ${id}` },
    status: 'pr_open', activity: [], subtasks: [], prs: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...extra,
  }) as unknown as Task;

type Internals = {
  editQueued: Dispatcher['editQueued'];
  sendQueued: Dispatcher['sendQueued'];
  inboxes: Map<string, SessionInbox>;
  queue: string[];
  runTask: (id: string) => Promise<void>;
};
const toasts: string[] = [];
const d = new Dispatcher({ repos: [], concurrency: 0 } as unknown as Config) as unknown as Internals;
(d as unknown as { onToast: (t: string) => void }).onToast = (t) => toasts.push(t);
const ran: string[] = [];
d.runTask = async (id) => {
  ran.push(id);
};

// editing and dropping
store.upsert(task('A', { inbox: ['one', 'two', 'three'] }));
check('an edit lands on the message it was made against', d.editQueued('A', 1, 'two', 'TWO, better') && store.get('A')?.inbox?.[1] === 'TWO, better');
check('not on whatever moved into its place', !d.editQueued('A', 0, 'two', 'x') && store.get('A')?.inbox?.[0] === 'one');
d.editQueued('A', 0, 'one', null);
check('null drops it', JSON.stringify(store.get('A')?.inbox) === JSON.stringify(['TWO, better', 'three']));
d.editQueued('A', 0, 'TWO, better', '   ');
d.editQueued('A', 0, 'three', null);
check('the last one gone leaves no empty list behind', store.get('A')?.inbox === undefined);

// sending now
store.upsert(task('L', { status: 'working', inbox: ['hi', 'there'] }));
const live = new SessionInbox();
d.inboxes.set('L', live);
check('a live session takes them at its next turn', d.sendQueued('L') && live.pending === 2 && store.get('L')?.inbox === undefined);

store.upsert(task('Q', { status: 'queued', inbox: ['go'] }));
d.queue.push('Q');
check('a task waiting for a slot starts now, past the limit', d.sendQueued('Q') && ran.includes('Q') && !d.queue.includes('Q'));

store.upsert(task('B', { status: 'blocked', inbox: ['wait'] }));
check('a blocked one is not jumped — f is the key for that', !d.sendQueued('B') && store.get('B')?.inbox?.length === 1 && /f starts it/.test(toasts.at(-1) ?? ''), toasts.at(-1));

store.upsert(task('E', { status: 'pr_open' }));
check('nothing queued says so', !d.sendQueued('E') && /nothing queued/.test(toasts.at(-1) ?? ''));

// the `M` list, rendered
{
  store.upsert(task('M1', { status: 'queued', inbox: ['FIRST message', 'SECOND message'] }));
  const calls: string[] = [];
  const out = Object.assign(new PassThrough(), { columns: 140, rows: 40, isTTY: true });
  let frame = '';
  out.on('data', (b: Buffer) => {
    const t = b.toString();
    if (t.length > 40) frame = t;
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  function View() {
    const actions = useTaskActions();
    useInput((input, key) => !actions.busy && actions.handleKey(input, key, store.get('M1')), { isActive: !actions.busy });
    return createElement(Box, { height: 39, width: 140, flexDirection: 'column' }, actions.modals);
  }
  const ctx = {
    cfg: { repos: [] }, teams: [], size: { columns: 140, rows: 40 }, now: Date.now(), cmdOpen: false,
    ui: {}, setUi() {}, setCapture() {}, setEscHandler() {}, toast() {}, navigate() {}, back() {}, quit() {},
    dispatcher: new Proxy({}, { get: (_t, k: string) => (...args: unknown[]) => calls.push(`${k} ${JSON.stringify(args)}`) }),
  } as unknown as AppCtx;
  const app = render(createElement(AppContext.Provider, { value: ctx }, createElement(View)), {
    stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  const plain = () => frame.replace(/\x1b\[[\d;]*m/g, '');
  await wait();
  stdin.write('M');
  await wait();
  check('M on a task with messages waiting opens the list', /queued for M1 — 2 messages/.test(plain()) && /FIRST message/.test(plain()) && /SECOND message/.test(plain()), plain());
  stdin.write('\x1b[B');
  await wait();
  stdin.write('d');
  await wait();
  check('↓ d drops the second, by its text', calls.some((c) => c === 'editQueued ["M1",1,"SECOND message",null]'), calls.join(' | '));
  stdin.write('\x1b[A');
  await wait();
  stdin.write('e');
  await wait();
  check('e edits the one under the cursor', /editing message 1/.test(plain()), plain());
  stdin.write('!');
  await wait();
  stdin.write('\x04');
  await wait();
  check('ctrl+d saves the edit', calls.some((c) => c.startsWith('editQueued ["M1",0,"FIRST message","FIRST message!"')), calls.join(' | '));
  stdin.write('s');
  await wait();
  check('s sends them now', calls.includes('sendQueued ["M1"]'), calls.join(' | '));
  stdin.write('n');
  await wait();
  check('n writes a new one', /message M1/.test(plain()) && !/queued for M1/.test(plain()), plain());
  app.unmount();
}

if (failures.length) {
  console.error(`queued messages: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('queued messages: edit, drop, send now — ok');
process.exit(0);
