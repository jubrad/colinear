import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement, useState } from 'react';
import { parseDiff } from '../core/diff.js';
import { bandRows, hunksOf, readProgress, ruleTier, validTierCalls, withRead } from '../core/hunks.js';
import { planReading } from '../core/hunkgroups.js';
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
// what came out critical before: risk is matched on code, per language, after imports
check('a TypeScript exec( is not critical', ruleTier('src/a.ts', ["const m = re.exec(line);"], []).tier === 'behavior');
check('importing spawn is an import', ruleTier('src/a.ts', ["import { execFile, spawn } from 'node:child_process';"], []).why === 'imports');
check('a multi-line import is an import', ruleTier('src/a.ts', ['import {', '  spawn,', '  execFile,', "} from 'node:child_process';"], []).why === 'imports');
check('a lock named in a Rust string is not critical', ruleTier('src/a.rs', ['let msg = "take the lock() first";'], []).tier !== 'critical');
check('nor unsafe in a trailing comment', ruleTier('src/a.rs', ['let x = 1; // not unsafe'], []).tier !== 'critical');
check('a secret-looking name is not critical', ruleTier('src/a.ts', ['const clientSecret = form.secret;'], []).tier !== 'critical');
check('Go locking is critical', ruleTier('pkg/a.go', ['\tmu.Lock()'], []).tier === 'critical');
check('a schema change in SQL is critical', ruleTier('migrations/001.sql', ['ALTER TABLE users ADD COLUMN x int;'], []).tier === 'critical');
check('a panic added in Rust test code is tests', ruleTier('src/a.rs', ['    panic!("boom");'], [], 'mod tests {').tier === 'tests');
check('a rename is mechanical', ruleTier('src/a.ts', ['return stacks.map(f);'], ['return rows.map(f);']).why === 'renames rows → stacks');
check('passing a value along is plumbing', ruleTier('src/a.ts', ['run(cfg, opts, workspace);'], ['run(cfg, opts);']).why === 'threads values through');
check('but a changed literal is behaviour', ruleTier('src/a.ts', ["if (input === 'k') down();"], ["if (input === 'j') down();"]).tier === 'behavior');
check('and new control flow is behaviour', ruleTier('src/a.ts', ['if (ok) run(cfg);'], ['run(cfg);']).tier === 'behavior');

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
// Groups: a name the change declares ties together every hunk that mentions it,
// and the reading order keeps them together, filed under the most important.
{
  const G = [
    'diff --git a/src/budget.ts b/src/budget.ts',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/budget.ts',
    '@@ -0,0 +1,3 @@',
    '+export function spendBudget(n: number) {',
    '+  return n * 2;',
    '+}',
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,4 @@',
    ' function a() {',
    '+  if (x) spendBudget(1);',
    '   other();',
    ' }',
    '@@ -40,3 +41,4 @@',
    ' function c() {',
    '+  if (y) unrelatedThing(2);',
    '   other();',
    ' }',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1,3 +1,4 @@',
    ' function b() {',
    '+  if (z) spendBudget(3);',
    '   other();',
    ' }',
  ].join('\n');
  const gl = parseDiff(G);
  const gh = hunksOf(gl);
  const { groups, sections, order } = planReading(gl, gh);
  const g = groups.find((x) => x.title.includes('spendBudget'));
  check('a declared name groups the hunks that use it', !!g && g.keys.length === 3 && g.kind === 'adds', JSON.stringify(groups));
  const files = order.map((h) => `${h.file}:${h.from}`);
  check(
    'and they are read together, the unrelated hunk after',
    files.join(' ') === 'src/budget.ts:1 src/a.ts:2 src/b.ts:2 src/a.ts:42',
    files.join(' '),
  );
  check('the list puts them under one group row', sections[0].items.length === 2 && 'group' in sections[0].items[0]);
  // the reviewer names a group of its own: it comes first and wins its hunks
  const calls = validTierCalls([
    { file: 'src/a.ts', line: 42, group: 'the y path' },
    { file: 'src/b.ts', line: 2, group: 'the y path' },
  ]);
  check('a tiers entry may only name a group', calls.length === 2 && calls[0].tier === undefined && calls[0].group === 'the y path', JSON.stringify(calls));
  const mine = planReading(gl, hunksOf(gl, [], calls), calls);
  check("the reviewer's group is listed first", mine.groups[0].kind === 'reviewer' && mine.groups[0].keys.length === 2, JSON.stringify(mine.groups));
  check('and does not move a tier', hunksOf(gl, [], calls).every((h) => h.by === 'rule'));
}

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
// critical before behaviour, whatever the file order: it opens on the lock
check('it opens on the critical hunk, headed by its tier and why', /critical\s+locking/.test(diffPane()) && diffPane().includes('slots.retain'), diffPane());
check('low-signal hunks are folded to their banner', /tests\s+test file.*folded/.test(diffPane()) && !diffPane().includes('assert!(p.take()'), diffPane());
stdin.write('s');
await wait();
check('s marks that one read and saves it', saved.length === 1 && saved[0][0] === keyOf('src/pool.rs'), JSON.stringify(saved));
stdin.write('g');
await wait();
check('the behaviour hunk is headed too, and open', /behaviour\s+code change/.test(diffPane()) && diffPane().includes('serve(n, args.verbose)'), diffPane());
check('an import is mechanical, and folded', /mechanical\s+imports.*folded/.test(diffPane()) && !diffPane().includes('use crate::pool::Pool'), diffPane());
check('a hunk with a finding shows it', /blocking/.test(plain()));
check('the meter moves', /1\/2 read/.test(plain()));
stdin.write('}');
await wait();
stdin.write('s');
await wait();
check('} found the other important one, and s read it', saved.at(-1)?.includes(runKey) === true && saved.at(-1)?.length === 2, JSON.stringify(saved));
check('the last one read: the meter is full', /▰{10} 2\/2 read/.test(plain()), plain().split('\n')[0]);
stdin.write('z');
await wait();
check('with the important ones read, s went on to the low-signal rest, and z opens it', diffPane().includes('"version": "1.0.1"'), diffPane());
stdin.write('s');
await wait();
check('s on a low-signal hunk reads it', saved.at(-1)?.includes(keyOf('package-lock.json')) === true, JSON.stringify(saved.at(-1)));
stdin.write('H');
await wait();
check('H lists what to read, by importance', /what to read/.test(plain()) && /critical 1\/1 read/.test(plain()) && /behaviour 1\/1 read/.test(plain()) && /low signal 1\/4 read/.test(plain()), plain());
stdin.write('k');
await wait();
stdin.write('\r');
await wait();
check('enter goes to the hunk and closes the list', !/what to read/.test(plain()), plain());
stdin.write('S');
await wait();
check('S reads every low-signal hunk', saved.at(-1)?.length === 6, JSON.stringify(saved.at(-1)));
check('and the tabs say every file is read', (plain().split('\n')[1].match(/✓/g) ?? []).length === 5, plain().split('\n')[1]);
stdin.write('Z');
await wait();
stdin.write('g');
await wait();
check('Z opens everything', diffPane().includes('use crate::pool::Pool') && diffPane().includes('"version": "1.0.1"'), diffPane());
check("git's index and ---/+++ lines are not drawn: the file's header says it", !/index 1\.\.2|\+\+\+ b\//.test(diffPane()) && /── src\/cli\.rs ─+ \+4 -1/.test(diffPane()), diffPane());
app.unmount();

if (failures.length) {
  console.error(`hunks: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('ok — hunks are tiered by rule and by the reviewer, keyed by content, read with s and folded when read or low signal');
process.exit(0);
