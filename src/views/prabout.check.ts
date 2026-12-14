import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement, useState } from 'react';
import { store } from '../core/store.js';
import type { AppCtx } from '../ui/context.js';
import { AppContext } from '../ui/context.js';
import { aboutLines, ReviewsView } from './ReviewsView.js';

/**
 * A PR's workspace says what the PR is before anything is checked out: the
 * author's description, the line counts, and every file with what it
 * changes — GitHub's counts until there is a local diff. Side by side and
 * stacked alike, and the workspace asks the daemon for them when it opens.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const calls: string[] = [];

function harness(columns: number, rows: number) {
  const out = Object.assign(new PassThrough(), { columns, rows, isTTY: true });
  let frame = '';
  out.on('data', (d: Buffer) => {
    const t = d.toString();
    if (t.length > 40) frame = t;
  });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  function Host() {
    const [ui, setUi] = useState<Record<string, unknown>>({});
    const ctx = {
      cfg: { repos: [], hideStaleDays: { board: 21, tasks: 21, reviews: 21 } },
      teams: [], size: { columns, rows }, now: Date.now(), cmdOpen: false, fullScreen: false, setFullScreen() {},
      ui, setUi: (p: Record<string, unknown>) => setUi((u) => ({ ...u, ...p })),
      setCapture() {}, setEscHandler() {}, toast() {}, navigate() {}, back() {}, quit() {},
      dispatcher: new Proxy({}, { get: (_t, k: string) => (...args: unknown[]) => void calls.push(`${k} ${JSON.stringify(args)}`) }),
    } as unknown as AppCtx;
    return createElement(AppContext.Provider, { value: ctx }, createElement(ReviewsView, { param: 'o/r#7' }));
  }
  const app = render(createElement(Host), { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
  return { app, plain: () => frame.replace(/\x1b\[[\d;]*m/g, '') };
}

const now = new Date().toISOString();
store.upsertReview({
  activity: [], chat: [], costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, updatedAt: now,
  author: 'alice', baseRefName: 'main', headRefName: 'bump', url: 'u', repository: 'o/r', id: 'o/r#7', number: 7,
  title: 'Bump the parser', status: 'pending', findings: [],
  additions: 12, deletions: 3, changedFiles: 2,
  description: '## Why\n\nThe **old parser** chokes on DESCRIPTION-MARK tabs.\n\n\n\n- fixes the tab case',
  prFiles: [{ path: 'src/parse.ts', additions: 10, deletions: 3 }, { path: 'test/parse.test.ts', additions: 2, deletions: 0 }],
} as never);

check('markdown that only decorates comes off', aboutLines('## Why\n\n**bold** ![x](y)', 80).join('|') === 'Why||bold [image]');
check('runs of blank lines are one', aboutLines('a\n\n\n\nb\n\n', 80).join('|') === 'a||b');

// a long description takes the room the rest does not need, and says how much more there is
{
  store.updateReview('o/r#7', { description: Array.from({ length: 80 }, (_, i) => `LONGLINE-${i}`).join('\n') });
  const h = harness(180, 40);
  await wait();
  const f = h.plain();
  if (process.env.SHOW) console.log(f);
  const shown = (f.match(/LONGLINE-\d+/g) ?? []).length;
  check('a long description fills the spare room', shown >= 14, `${shown} lines shown`);
  check('and ends saying how much more', /… \d+ more lines — o opens the PR/.test(f));
  check('without pushing the files out', f.includes('src/parse.ts') && f.includes('test/parse.test.ts'), f);
  h.app.unmount();
  store.updateReview('o/r#7', { description: '## Why\n\nThe **old parser** chokes on DESCRIPTION-MARK tabs.\n\n\n\n- fixes the tab case' });
}

for (const [name, columns] of [['side by side', 180], ['stacked', 110]] as const) {
  calls.length = 0;
  const h = harness(columns, 40);
  await wait();
  const f = h.plain();
  if (process.env.SHOW) console.log(f);
  check(`${name}: the description is there`, f.includes('description — alice') && f.includes('The old parser chokes on DESCRIPTION-MARK tabs.') && f.includes('- fixes the tab case'), f);
  check(`${name}: with the line counts`, /2 files \+12 -3/.test(f), f);
  check(`${name}: and every file, from GitHub before a checkout`, f.includes('src/parse.ts') && f.includes('test/parse.test.ts') && !f.includes('r checks it out, and the files'), f);
  check(`${name}: opening it asks for them`, calls.some((c) => c.startsWith('prAbout') && c.includes('o/r#7')), calls.join(' | '));
  h.app.unmount();
}

if (failures.length) {
  console.error(`pr about: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('pr about: the description, the line counts and the files, side by side and stacked — ok');
process.exit(0);
