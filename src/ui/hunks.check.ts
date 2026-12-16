import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement, useState } from 'react';
import { parseDiff } from '../core/diff.js';
import { bandRows, hunksOf, readProgress, ruleTier, withRead } from '../core/hunks.js';
import { parseDoc, writeFindings } from '../core/reviewer.js';
import type { Review } from '../core/types.js';
import { AnnotatedDiff } from './AnnotatedDiff.js';
import { AppContext } from './context.js';

/**
 * Reading a review hunk by hunk: every hunk has a tier — from the rules, or
 * the reviewer's ```tiers fence — and a key made of its changed lines, so a
 * hunk you have read stays read through a rebase and comes back when its
 * lines change. The annotated diff opens on the first hunk worth reading,
 * folds the low-signal ones, and `s` marks one read and moves on.
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(detail ? `${name}\n    ${detail}` : name);
};
const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));

const DIFF = `diff --git a/package-lock.json b/package-lock.json
index 1..2 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -10,3 +10,3 @@
   "name": "x",
-  "version": "1.0.0",
+  "version": "1.0.1",
   "lockfileVersion": 3,
diff --git a/src/cli.rs b/src/cli.rs
index 1..2 100644
--- a/src/cli.rs
+++ b/src/cli.rs
@@ -1,4 +1,5 @@
 use std::env;
+use crate::pool::Pool;

 fn main() {
     let args = env::args();
@@ -20,4 +21,6 @@ fn run(args: Args) {
     let n = args.count;
-    serve(n);
+    if n > 0 {
+        serve(n, args.verbose);
+    }
 }
diff --git a/src/pool.rs b/src/pool.rs
index 1..2 100644
--- a/src/pool.rs
+++ b/src/pool.rs
@@ -40,6 +40,7 @@ impl Pool {
     fn take(&self) -> Slot {
-        let slots = self.slots.lock().unwrap();
+        let mut slots = self.slots.lock().unwrap();
+        slots.retain(|s| s.alive());
         slots.pop()
     }
 }
diff --git a/tests/pool_test.rs b/tests/pool_test.rs
index 1..2 100644
--- a/tests/pool_test.rs
+++ b/tests/pool_test.rs
@@ -5,3 +5,5 @@
 #[test]
 fn takes() {
+    let p = Pool::new();
+    assert!(p.take().alive());
 }
diff --git a/README.md b/README.md
index 1..2 100644
--- a/README.md
+++ b/README.md
@@ -1,2 +1,2 @@
 # pool
-A pool.
+A pool of slots.
`;

// ── the rules ────────────────────────────────────────────────────────────────
check('a lockfile is mechanical and settled', ruleTier('package-lock.json', ['x'], ['y']).tier === 'mechanical' && ruleTier('package-lock.json', ['x'], ['y']).settled === true);
check('a test file is tests', ruleTier('tests/pool_test.rs', ['assert!(x);'], []).tier === 'tests');
check('a .check.ts is tests', ruleTier('src/ui/hunks.check.ts', ['check(1);'], []).tier === 'tests');
check('markdown is docs', ruleTier('README.md', ['A pool of slots.'], ['A pool.']).tier === 'docs');
check('a comment-only change is docs', ruleTier('src/a.ts', ['// explains it better'], ['// explains it']).tier === 'docs');
check('a # in a Rust attribute is not a comment', ruleTier('src/a.rs', ['#[derive(Debug)]'], []).tier !== 'docs');
check('whitespace only is mechanical', ruleTier('src/a.ts', ['  foo(a,  b);'], ['foo(a, b);']).why === 'whitespace only');
check('imports only are mechanical', ruleTier('src/a.ts', ["import { x } from './x.js';"], []).why === 'imports');
check('a lock is critical', ruleTier('src/a.rs', ['let g = m.lock().unwrap();'], []).tier === 'critical');
check('a lock in a comment is not', ruleTier('src/a.rs', ['// the lock is held here'], []).tier === 'docs');
check('a version bump in a manifest is mechanical', ruleTier('package.json', ['  "version": "1.2.0",'], ['  "version": "1.1.0",']).why === 'version bump');
check('other config is plumbing', ruleTier('.github/workflows/ci.yml', ['    runs-on: ubuntu-latest'], []).tier === 'plumbing');
check('code is behaviour', ruleTier('src/a.ts', ['if (x) return y;'], []).tier === 'behavior');

// ── hunks and keys ───────────────────────────────────────────────────────────
const parsed = parseDiff(DIFF);
const plainHunks = hunksOf(parsed);
check('one hunk per change', plainHunks.length === 6, plainHunks.map((h) => `${h.file}:${h.from}`).join(' '));
check(
  'each tiered',
  plainHunks.map((h) => h.tier).join(',') === 'mechanical,mechanical,behavior,critical,tests,docs',
  plainHunks.map((h) => `${h.file} ${h.tier} (${h.why})`).join(' · '),
);
// the same change, moved 30 lines down and with different context
const moved = parseDiff(DIFF.replace('@@ -40,6 +40,7 @@ impl Pool {\n     fn take', '@@ -70,6 +70,7 @@ impl Pool {\n     fn grab'));
const poolKey = (hs: typeof plainHunks) => hs.find((h) => h.file === 'src/pool.rs')!.key;
check('a hunk keeps its key when it moves and its context changes', poolKey(hunksOf(moved)) === poolKey(plainHunks));
const rewritten = parseDiff(DIFF.replace('slots.retain(|s| s.alive());', 'slots.retain(|s| s.alive() && !s.stale());'));
check('and gets a new one when its lines change', poolKey(hunksOf(rewritten)) !== poolKey(plainHunks));

// a file widened with x is one @@: the same changes, the same keys
const widened = parseDiff(`diff --git a/src/w.ts b/src/w.ts
--- a/src/w.ts
+++ b/src/w.ts
@@ -1,20 +1,20 @@
 a
-b
+B
 c
 d
 e
 f
 g
 h
 i
 j
 k
-l
+L
 m
`);
const wh = hunksOf(widened);
check('two changes far apart in one @@ are two hunks', wh.length === 2, String(wh.length));
const banded = bandRows(widened, wh, () => false);
check('the first heads the @@, the second gets a banner of its own', banded.filter((l) => l.band).length === 2 && banded.find((l) => l.band)?.kind === 'hunk');
const folded = bandRows(widened, wh, (h) => h === wh[1]);
check('a folded hunk is only its banner', folded.length < banded.length && !folded.some((l) => l.text === 'L') && folded.some((l) => l.text === 'B'));

// ── the reviewer's say ───────────────────────────────────────────────────────
const doc = `## What this changes\n\nIt prunes.\n\n${writeFindings('', [
  { comment: 'Looks fine.' },
  { file: 'src/cli.rs', line: 24, severity: 'blocking', comment: 'verbose is never read' },
])}\n\`\`\`tiers\n[{"file": "src/cli.rs", "line": 22, "tier": "plumbing", "why": "only threads the flag through"}, {"file": "package-lock.json", "tier": "critical"}, {"file": "README.md", "tier": "bogus"}]\n\`\`\`\n`;
const { findings, tiers, summary } = parseDoc(doc);
check('the tiers fence is read', tiers.length === 2 && tiers[0].tier === 'plumbing', JSON.stringify(tiers));
check('and kept out of the summary and the findings', !summary.includes('tiers') && findings.length === 2, summary);
const told = hunksOf(parsed, findings, tiers);
const run = told.find((h) => h.file === 'src/cli.rs' && h.from > 10)!;
check('a reviewer call moves a hunk, and the rules are kept beside it', run.tier === 'plumbing' && run.by === 'agent' && run.ruled?.tier === 'behavior', JSON.stringify(run));
check('but not a lockfile', told[0].tier === 'mechanical');
check('a hunk with a blocking finding is flagged', run.flagged);

check('progress counts the important hunks', JSON.stringify(readProgress(plainHunks, new Set([poolKey(plainHunks)]))) === JSON.stringify({ read: 1, total: 2, low: 4, lowRead: 0 }));
check('marks are capped, newest kept', withRead(Array.from({ length: 2100 }, (_, i) => `k${i}`), ['new'], true).at(-1) === 'new' && withRead([], Array.from({ length: 2100 }, (_, i) => `k${i}`), true).length === 2000);

// ── the view ─────────────────────────────────────────────────────────────────
const out = Object.assign(new PassThrough(), { columns: 150, rows: 44, isTTY: true });
let frame = '';
out.on('data', (d: Buffer) => {
  const t = d.toString();
  if (t.length > 40) frame = t;
});
const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
const saved: string[][] = [];
const review = {
  id: 'o/r#1',
  number: 1,
  repository: 'o/r',
  title: 'Prune dead slots',
  findings,
  tiers: [],
  activity: [],
  chat: [],
  status: 'ready',
} as unknown as Review;
function Host() {
  const [read, setRead] = useState<string[]>([]);
  return createElement(AnnotatedDiff, {
    review: { ...review, readHunks: read },
    diff: DIFF,
    width: 150,
    height: 42,
    busy: false,
    onSend: () => {},
    onEditFinding: () => {},
    onPost: () => {},
    onClose: () => {},
    onRead: (keys: string[]) => {
      saved.push(keys);
      setRead(keys);
    },
  });
}
const ctx = { fullScreen: true, setFullScreen: () => {}, cfg: {}, toast: () => {} };
const app = render(createElement(AppContext.Provider, { value: ctx as never }, createElement(Host)), {
  stdout: out as never,
  stdin: stdin as never,
  debug: true,
  patchConsole: false,
  exitOnCtrlC: false,
});
// eslint-disable-next-line no-control-regex
const plain = () => frame.replace(/\x1b\[[\d;?]*[A-Za-z]/g, '');
const diffPane = () => plain().split('\n').map((l) => l.split('│')[1] ?? '').join('\n');
const keyOf = (file: string, from?: number) => plainHunks.find((h) => h.file === file && (from === undefined || h.from === from))!.key;
const runKey = plainHunks.find((h) => h.file === 'src/cli.rs' && h.tier === 'behavior')!.key;
await wait(600);
if (process.env.SHOW) console.log(plain());
check('the header says how far through it you are', /▱+ 0\/2 read/.test(plain()) && /4 low-signal/.test(plain()), plain().split('\n').slice(0, 3).join('\n'));
check('a hunk is headed by its tier and why', /behaviour\s+code change/.test(diffPane()) && /critical\s+locking or atomics/.test(diffPane()), diffPane());
check('low-signal hunks are folded to their banner', /mechanical\s+imports.*5 lines folded/.test(diffPane()) && /tests\s+test file.*folded/.test(diffPane()) && !diffPane().includes('use crate::pool::Pool') && !diffPane().includes('assert!(p.take()'), diffPane());
check('important ones are open', diffPane().includes('slots.retain'));
check('a hunk with a finding shows it', /blocking/.test(plain()));
stdin.write('s');
await wait();
check('it opened on the first hunk worth reading: s marks that one read and saves it', saved.length === 1 && saved[0][0] === runKey, JSON.stringify(saved));
stdin.write('g');
await wait();
check('the read one folds, and says so', /✓.*lines read/.test(diffPane()) && !diffPane().includes('serve(n, args.verbose)'), diffPane());
check('the meter moves', /1\/2 read/.test(plain()));
stdin.write('}');
await wait();
stdin.write('s');
await wait();
check('s had moved on to the next one worth reading', saved.at(-1)?.[1] === keyOf('src/pool.rs'), JSON.stringify(saved));
check('the last one read: the meter is full', /▰{10} 2\/2 read/.test(plain()), plain().split('\n')[0]);
stdin.write('z');
await wait();
check('with the important ones read, s went on to the low-signal rest, and z opens it', diffPane().includes('assert!(p.take()'), diffPane());
stdin.write('s');
await wait();
check('s on a low-signal hunk reads it', saved.at(-1)?.includes(keyOf('tests/pool_test.rs')) === true);
stdin.write('{');
await wait();
stdin.write('{');
await wait();
stdin.write('z');
await wait();
check('{ goes back to an earlier unread one', diffPane().includes('use crate::pool::Pool') || diffPane().includes('"version": "1.0.1"'), diffPane());
stdin.write('S');
await wait();
check('S reads every low-signal hunk', saved.at(-1)?.length === 6, JSON.stringify(saved.at(-1)));
check('and the tabs say every file is read', (plain().split('\n')[1].match(/✓/g) ?? []).length === 5, plain().split('\n')[1]);
stdin.write('Z');
await wait();
check('Z opens everything', diffPane().includes('use crate::pool::Pool') && diffPane().includes('"version": "1.0.1"'), diffPane());
check("git's index and ---/+++ lines are not drawn: the file's header says it", !/index 1\.\.2|\+\+\+ b\//.test(diffPane()) && /── src\/pool\.rs ─+ \+2 -1/.test(diffPane()), diffPane());
app.unmount();

if (failures.length) {
  console.error(`hunks: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — hunks are tiered by rule and by the reviewer, keyed by content, read with s and folded when read or low signal');
process.exit(0);
