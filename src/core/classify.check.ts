import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The classifier: a cheap model sorts a PR's hunks into tiers and groups
 * before anyone opens it. Pinned: what it may and may not move, that its
 * answer is read defensively, that a push only sends what is new, that a PR
 * whose head has not moved is not sent again, and that the full review's own
 * tiers still win.
 */

// its scratch cwd goes under the state dir: never the real one
process.env.COLINEAR_STATE_DIR = mkdtempSync(join(tmpdir(), 'coli-classify-'));
const { registerAgent } = await import('./agent.js');
const { batches, github, HunkClassifier, readAnswer, unseen, wantsClassifying } = await import('./classify.js');
const { parseDiff } = await import('./diff.js');
const { hunksOf } = await import('./hunks.js');
const { planReading } = await import('./hunkgroups.js');
const { store } = await import('./store.js');
import type { AgentBackend, RunSessionOpts } from './agents/shared.js';
import type { Config, Review } from './types.js';

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures.push(detail ? `${name}\n    ${detail}` : name);
};

const DIFF = [
  'diff --git a/src/run.ts b/src/run.ts',
  '--- a/src/run.ts',
  '+++ b/src/run.ts',
  '@@ -1,3 +1,5 @@ export function run() {',
  ' start();',
  '-  go();',
  '+  if (ready) {',
  '+    go();',
  '+  }',
  ' end();',
  '@@ -40,3 +42,4 @@ export function serve() {',
  ' listen();',
  '+  register(router, auth);',
  ' done();',
  'diff --git a/src/auth.ts b/src/auth.ts',
  '--- a/src/auth.ts',
  '+++ b/src/auth.ts',
  '@@ -10,3 +10,3 @@ export function check(token) {',
  '-  return token.length > 0;',
  '+  return verify(token);',
  ' }',
  'diff --git a/package-lock.json b/package-lock.json',
  '--- a/package-lock.json',
  '+++ b/package-lock.json',
  '@@ -1,3 +1,3 @@',
  '-  "version": "1.0.0",',
  '+  "version": "1.0.1",',
].join('\n');
const lines = parseDiff(DIFF);
const ruled = hunksOf(lines);
const at = (file: string, n = 0) => ruled.filter((h) => h.file === file)[n];

// ── what the answer may say, read defensively
{
  const batch = ruled;
  const got = readAnswer(
    {
      hunks: [
        { id: 'h0', tier: 'behaviour', why: 'only runs when ready' },
        { id: 'h1', tier: 'plumbing', why: 'registers the route' },
        { id: 'h99', tier: 'critical', why: 'no such hunk' },
        { id: 'h2', tier: 'scary', why: 'no such tier' },
      ],
      groups: [{ title: 'the ready gate', hunks: ['h0', 'h1', 'h1'] }, { title: 'one hunk is not a group', hunks: ['h2'] }],
    },
    batch,
  );
  check('an alias is read as its tier', got.calls[batch[0].key]?.tier === 'behavior', JSON.stringify(got.calls));
  check('an id it was not given, or a tier that does not exist, is dropped', Object.keys(got.calls).length === 2);
  check('a group keeps each hunk once, and needs two', got.groups.length === 1 && got.groups[0].keys.length === 2, JSON.stringify(got.groups));
  check('nonsense is nothing', Object.keys(readAnswer('not json', batch).calls).length === 0 && readAnswer(undefined, batch).groups.length === 0);
}

// ── what it may move
{
  const lock = at('package-lock.json');
  const quick = {
    [at('src/run.ts', 1).key]: { tier: 'plumbing' as const, why: 'registers the route' },
    [at('src/auth.ts').key]: { tier: 'critical' as const, why: 'token check now verifies' },
    [lock.key]: { tier: 'critical' as const, why: 'nope' },
  };
  const hs = hunksOf(lines, [], [], quick);
  const find = (k: string) => hs.find((h) => h.key === k)!;
  check('it moves a hunk the rules called behaviour', find(at('src/run.ts', 1).key).tier === 'plumbing' && find(at('src/run.ts', 1).key).by === 'quick');
  check('and keeps what the rules said beside it', find(at('src/run.ts', 1).key).ruled?.tier === 'behavior');
  check('it can promote to critical', find(at('src/auth.ts').key).tier === 'critical');
  check('but never moves a lockfile', find(lock.key).tier === 'mechanical' && find(lock.key).by === 'rule');
  // a rule-critical hunk is not talked down from the diff alone
  const rs = parseDiff(['diff --git a/src/p.rs b/src/p.rs', '--- a/src/p.rs', '+++ b/src/p.rs', '@@ -1,1 +1,2 @@', ' fn f() {', '+    let g = m.lock().unwrap();'].join('\n'));
  const k = hunksOf(rs)[0].key;
  check('nor lowers one the rules call critical', hunksOf(rs, [], [], { [k]: { tier: 'mechanical', why: 'x' } })[0].tier === 'critical');
  // the full review's tiers win over it
  const reviewed = hunksOf(lines, [], [{ file: 'src/auth.ts', tier: 'behavior', why: 'reads the same' }], quick);
  check("the full review's tiers win over the classifier's", reviewed.find((h) => h.file === 'src/auth.ts')!.tier === 'behavior' && reviewed.find((h) => h.file === 'src/auth.ts')!.by === 'agent');
  // its groups are read with the rest
  const plan = planReading(lines, hs, [], [{ title: 'the ready gate', keys: [at('src/run.ts', 0).key, at('src/auth.ts').key] }]);
  check("its groups join the reading order", plan.groups.some((g) => g.kind === 'classifier' && g.title === 'the ready gate'), JSON.stringify(plan.groups));
}

// ── what is sent
check('a lockfile is never sent: it could not move it', !unseen(ruled, {}).some((h) => h.file === 'package-lock.json'));
check('nor a hunk it has already read', unseen(ruled, { [ruled[0].key]: { tier: 'behavior', why: '' } }).every((h) => h.key !== ruled[0].key));
{
  const many = Array.from({ length: 250 }, () => ruled[0]);
  const b = batches(lines, many);
  check('a big PR goes in batches', b.length === 3 && b[0].length === 120, b.map((x) => x.length).join(','));
}

// ── the whole pass, against a fake model and a fake GitHub
{
  const prompts: string[] = [];
  let answer: (opts: RunSessionOpts) => unknown = () => ({ hunks: [], groups: [] });
  const fake: AgentBackend = {
    name: 'fake',
    capabilities: { questions: false, messaging: false, attach: false, denyRules: true, cost: true, structuredOutput: true, resume: false, sharedSessionId: false, colinearTools: false },
    async runSession(opts: RunSessionOpts) {
      prompts.push(opts.prompt);
      return { text: '', structured: answer(opts), costUsd: 0.001, isError: false, errors: [], assistantTurns: 1 };
    },
    claims: (m: string) => m.startsWith('fake-'),
    cli: { command: 'fake', versionArgs: ['-v'], install: 'install the fake' },
    sessionExists: () => false,
    transcriptDir: () => undefined,
    attachArgv: () => undefined,
    resumeHint: () => undefined,
  } as unknown as AgentBackend;
  registerAgent('fake', () => fake);
  let diff = DIFF;
  let fetched = 0;
  github.prDiff = async () => {
    fetched++;
    return diff;
  };
  const cfg = { repos: [], model: { classify: 'fake-small' }, fallbackModel: {}, denyTools: [], classifyHunks: true } as unknown as Config;
  const now = new Date().toISOString();
  store.upsertReview({
    id: 'o/r#9', number: 9, repository: 'o/r', title: 'Gate run on ready', url: 'u', author: 'a', headRefName: 'f', baseRefName: 'main',
    isDraft: false, additions: 5, deletions: 2, changedFiles: 3, updatedAt: now, createdAt: now, activity: [], status: 'pending', requested: true, headSha: 'sha1',
  } as unknown as Review);
  check('a PR asked of you, never classified, is due', wantsClassifying(store.getReview('o/r#9')!));
  answer = (opts) => {
    // every hunk sent gets an answer: h0 plumbing, the rest as the rules had them
    const ids = [...opts.prompt.matchAll(/^### (h\d+) .* rules=(\w+)/gm)].map((m) => ({ id: m[1], tier: m[1] === 'h0' ? 'plumbing' : m[2], why: 'said so' }));
    return { hunks: ids, groups: [{ title: 'one change', hunks: ids.slice(0, 2).map((x) => x.id) }] };
  };
  const c = new HunkClassifier(cfg);
  await c.classify('o/r#9');
  const done = store.getReview('o/r#9')!.classified!;
  check('it ran, and kept an answer per hunk sent', done.state === 'done' && Object.keys(done.calls).length === 3 && done.sha === 'sha1', JSON.stringify(done));
  check('the prompt carries the PR, the hunks and their rule tiers', /Gate run on ready/.test(prompts[0]) && /### h0 file=src\/run\.ts in=export function run\(\) \{ rules=behavior/.test(prompts[0]) && !prompts[0].includes('package-lock'), prompts[0]);
  check('and its groups', done.groups.length === 1 && done.groups[0].title === 'one change');
  check('it is not due again until the head moves', !wantsClassifying(store.getReview('o/r#9')!));

  // a push: one hunk rewritten; only that one is sent
  diff = DIFF.replace('+  register(router, auth);', '+  register(router, auth, limits);');
  store.updateReview('o/r#9', { headSha: 'sha2' });
  check('a push makes it due', wantsClassifying(store.getReview('o/r#9')!));
  await c.classify('o/r#9');
  const sent = [...prompts[1].matchAll(/^### h\d+ file=(\S+)/gm)].map((m) => m[1]);
  check('a push sends only the hunk that changed', sent.length === 1 && sent[0] === 'src/run.ts' && prompts[1].includes('limits'), sent.join(' '));
  const after = store.getReview('o/r#9')!.classified!;
  check('what it said about the rest stands, and the rewritten hunk\'s old call is gone', Object.keys(after.calls).length === 3 && after.sha === 'sha2', JSON.stringify(after.calls));
  check('the diff was fetched once per head', fetched === 2, String(fetched));

  // a failure leaves it due, with the reason
  store.updateReview('o/r#9', { headSha: 'sha3' });
  diff = DIFF.replace('+  return verify(token);', '+  return verifyStrict(token);');
  fake.runSession = async () => ({ text: '', costUsd: 0, isError: true, errors: ['overloaded'], assistantTurns: 0 });
  await c.classify('o/r#9');
  const failed = store.getReview('o/r#9')!.classified!;
  check('a failed run says why, and stays due', failed.state === 'error' && failed.error === 'overloaded' && failed.sha === 'sha2', JSON.stringify(failed));

  // switched off, nothing runs
  const off = new HunkClassifier({ ...cfg, classifyHunks: false } as Config);
  const before = prompts.length;
  off.sweep();
  await new Promise((r) => setTimeout(r, 50));
  check('classifyHunks: false runs nothing', prompts.length === before);
}

if (failures.length) {
  console.error(`classify: ${failures.length} failed\n  ${failures.join('\n  ')}`);
  process.exit(1);
}
console.log('classify: a cheap pass tiers and groups every PR asked of you, sends only what is new, and never outranks the rules or the review — ok');
process.exit(0);
