import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bodyByAgent, clearBrokenSubmodules, FILE_NOTES_GUIDE, leadFinding, parseDoc, reviewBody, reviewPrompt, rereviewPrompt, staleAnchors, upsertFinding, writeFindings } from './reviewer.js';
import { formatOthers, involvesMe, lastReviewed, stackOrder, othersReviewed, parsePrSpec, refreshMeta, reviewPayload, revivedStatus, wakesHidden, type CurrentPr } from './reviews.js';
import { store } from './store.js';
import { stackLines } from '../ui/stacks.js';
import { askedLine, explainPrompt } from './selfreview.js';
import { isFileNote, type Config, type Review, type ReviewFinding } from './types.js';

/**
 * An `info` finding must never reach GitHub. Not by any path.
 *
 * `info` is the one severity written for the operator rather than the author:
 * it explains what the code does so a human can judge the change. Posted to
 * the PR it reads as review feedback, which is the single thing it is not.
 *
 * It has escaped twice. Both times the renderer was innocent and a caller
 * handed it the wrong list — most recently the fallback taken when GitHub
 * rejects a review's inline comments, which passed every finding instead of
 * the postable ones and published three annotations onto a real pull request
 * as part of an approval. So this checks the guarantee at the renderer, over
 * every caller shape that exists and one that should not, because that is the
 * level the guarantee has to hold at.
 *
 * That fallback is gone — a rejected anchor is now handed back to the agent
 * that wrote it — so the second half of this file checks the detector that
 * decides which failures are anchors and which are everything else.
 */

const failures: string[] = [];
const eqStatus = (name: string, got: unknown, want: unknown): void =>
  check(name, got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const check = (name: string, ok: boolean, detail = ''): void => {
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
};

const INFO_ONE = 'PRECEDENCE-IS-SET-IN-CONFIG-MERGE';
const INFO_TWO = 'THIS-CACHE-IS-KEYED-BY-EPOCH';
const BLOCKING = 'THIS-UNWRAPS-ON-USER-INPUT';
const LOOSE = 'NO-PARTICULAR-PLACE';

const lead = { comment: 'Overall this looks right.' } as ReviewFinding;
const findings: ReviewFinding[] = [
  lead,
  { file: 'src/a.rs', line: 12, comment: BLOCKING, severity: 'blocking' },
  { file: 'src/b.rs', line: 40, comment: INFO_ONE, severity: 'info' },
  { file: 'src/c.rs', line: 9, comment: INFO_TWO, severity: 'info' },
  { comment: LOOSE, severity: 'consider' } as ReviewFinding,
];

const review = {
  repository: 'MaterializeInc/materialize',
  number: 38556,
  findings,
  summary: 'A summary of the change, written for the operator.',
} as unknown as Review;

const anchored = findings.filter((f) => f.severity !== 'info' && f.file && f.line);
const loose = findings.filter((f) => f.severity !== 'info' && (!f.file || !f.line));

/** Every shape a caller has ever passed as `unanchored`, and the wrong one. */
const shapes: Array<[string, ReviewFinding[]]> = [
  ['the normal path passes the loose findings', loose],
  ['the fallback passes everything postable', findings.filter((f) => f.severity !== 'info')],
  ['a caller that passes the raw finding list', findings],
  ['a caller that passes only annotations', findings.filter((f) => f.severity === 'info')],
];

for (const [what, unanchored] of shapes) {
  for (const event of ['APPROVE', 'COMMENT', 'REQUEST_CHANGES'] as const) {
    const body = reviewBody(review, unanchored, event);
    check(
      `no annotation reaches an ${event.toLowerCase()} body when ${what}`,
      !body.includes(INFO_ONE) && !body.includes(INFO_TWO),
      body.slice(0, 400),
    );
    check(
      `and no annotation is counted when ${what}`,
      !/\bnotes?\b/.test(body),
      body.slice(0, 200),
    );
  }
}

// the other half of the bargain: filtering must not swallow real feedback
const fallback = reviewBody(review, findings.filter((f) => f.severity !== 'info'), 'APPROVE');
check('the fallback still carries an anchored finding into the body', fallback.includes(BLOCKING), fallback);
check('and still carries an unanchorable one', fallback.includes(LOOSE), fallback);
check(
  'the body opens with the verdict and the count on one line',
  fallback.split('\n')[0] === 'Overall this looks right — 1 blocker, 1 consideration.',
  fallback.split('\n')[0],
);
check('and carries no headings', !/^#/m.test(fallback), fallback);

// without a lead the line is the count alone — "1 nit." is what a reviewer types
const unled = { ...review, findings: findings.slice(1) } as unknown as Review;
check(
  'a review with no lead opens with the count',
  reviewBody(unled, loose, 'COMMENT').split('\n')[0] === '1 blocker, 1 consideration.',
  reviewBody(unled, loose, 'COMMENT').split('\n')[0],
);

// the document's prose is the operator's. It was once the fallback body, and
// what went up was the PR described back to its author.
const proseOnly = { ...review, findings: [] } as unknown as Review;
check('a review with no findings posts none of the document', reviewBody(proseOnly, [], 'APPROVE') === '', reviewBody(proseOnly, [], 'APPROVE'));
check(
  'and a request for changes still gets the body GitHub insists on',
  reviewBody(proseOnly, [], 'REQUEST_CHANGES') === 'Requesting changes — see comments.',
);
check('the summary never reaches a body', !reviewBody(review, loose, 'APPROVE').includes(review.summary!), reviewBody(review, loose, 'APPROVE'));

// a review whose only findings are annotations has nothing to say to the author
const annotationsOnly = {
  ...review,
  findings: [lead, findings[2], findings[3]],
} as unknown as Review;
const quiet = reviewBody(annotationsOnly, [findings[2], findings[3]], 'APPROVE');
check('an annotations-only review counts nothing', !/\d+ (blocker|consideration|nit|praise)/.test(quiet), quiet);
check(
  'and says only the one thing meant for the author',
  quiet.trim() === 'Overall this looks right.',
  JSON.stringify(quiet),
);

check('the lead is the finding with no file, line or severity', leadFinding(findings) === lead);

/**
 * The other half: a rejected post is only handed back to the agent when it was
 * rejected for anchors. Read too broadly it would swallow a real failure —
 * auth, a closed PR — into a re-anchor that cannot help; read too narrowly it
 * falls through to a plain failure and the operator re-posts into the same
 * rejection.
 *
 * These are the shapes `gh api` actually hands back, wrapped as execFile
 * rejects them: the message carries the command, and the body arrives on
 * stderr.
 */
const rejected = (stderr: string) =>
  Object.assign(new Error('Command failed: gh api --method POST /repos/o/r/pulls/1/reviews'), { stderr });

const ANCHOR_ERRORS: Array<[string, string]> = [
  ['a line outside the diff', '{"message":"Unprocessable Entity","errors":[{"resource":"PullRequestReviewComment","field":"pull_request_review_thread.line","code":"invalid","message":"pull_request_review_thread.line must be part of the diff"}]}'],
  ['a block whose start is outside it', 'pull_request_review_thread.start_line must be part of the diff'],
  ['a file the diff does not touch', 'pull_request_review_thread.path is not part of the diff'],
];
for (const [what, stderr] of ANCHOR_ERRORS) {
  check(`${what} is recognised as a stale anchor`, staleAnchors(rejected(stderr)), stderr.slice(0, 120));
}

const OTHER_ERRORS: Array<[string, string]> = [
  ['a permission failure', '{"message":"Resource not accessible by integration","status":"403"}'],
  ['a closed pull request', '{"message":"Unprocessable Entity","errors":[{"resource":"PullRequestReview","code":"custom","message":"Can not approve your own pull request"}]}'],
  ['a network failure', 'error connecting to api.github.com'],
  ['a missing gh', 'spawn gh ENOENT'],
];
for (const [what, stderr] of OTHER_ERRORS) {
  check(`${what} is not mistaken for one`, !staleAnchors(rejected(stderr)), stderr.slice(0, 120));
}
check('and neither is nothing at all', !staleAnchors(new Error('Command failed: gh api')));

/**
 * What the operator types to pull a pull request onto the review list. It is
 * whatever was in the command bar, so the parser has to take the three forms
 * a PR is written in and reject the rest without throwing — including the
 * plain review id, which is the form `:reviews <id>` already used to select a
 * row and must keep meaning that.
 */
const SPECS: Array<[string, string | undefined, number | undefined]> = [
  ['MaterializeInc/materialize#38556', 'MaterializeInc/materialize', 38556],
  ['jubrad/colinear#104', 'jubrad/colinear', 104],
  ['jubrad/colinear/pull/104', 'jubrad/colinear', 104],
  ['https://github.com/jubrad/colinear/pull/104', 'jubrad/colinear', 104],
  ['https://github.com/jubrad/colinear/pull/104/', 'jubrad/colinear', 104],
  ['  jubrad/colinear#104  ', 'jubrad/colinear', 104],
  ['jubrad/coli.near#7', 'jubrad/coli.near', 7],
  // not pull requests
  ['jubrad/colinear', undefined, undefined],
  ['#104', undefined, undefined],
  ['104', undefined, undefined],
  ['jubrad/colinear#0', undefined, undefined],
  ['jubrad/colinear#abc', undefined, undefined],
  ['', undefined, undefined],
  ['doc:jubrad/colinear#104', undefined, undefined],
];
for (const [spec, repository, number] of SPECS) {
  const got = parsePrSpec(spec);
  check(
    repository ? `${spec.trim() || '(empty)'} parses` : `${spec.trim() || '(empty)'} is not a pull request`,
    repository ? got?.repository === repository && got?.number === number : got === undefined,
    JSON.stringify(got),
  );
}

/**
 * Adopting a pull request the sweep had already settled.
 *
 * `:reviews <spec>` is how a pull request nobody asked you to review gets onto
 * the list. Adopting one that was already there set the pin and left the
 * status alone — deliberately, since the statuses are the operator's. But
 * `stale` is not theirs, it is the sweep's, and the sweep skips `stale` rows
 * for good. So a pull request adopted after being staled took the flag, stayed
 * invisible, and had nothing left that could bring it back. Importing it again
 * did nothing, which is exactly how it was found.
 */
{
  const at = (status: string, extra: Partial<Review> = {}) =>
    ({ status, ...extra }) as unknown as Review;

  eqStatus('a staled review comes back', revivedStatus(at('stale'), 'OPEN'), 'pending');
  eqStatus(
    'and comes back with the review it already had',
    revivedStatus(at('stale', { findings: [{ file: 'a.ts', line: 1, comment: 'x', severity: 'nit' }] } as Partial<Review>), 'OPEN'),
    'ready',
  );
  eqStatus('a document counts as that work too', revivedStatus(at('stale', { doc: '## What this changes' } as Partial<Review>), 'OPEN'), 'ready');

  // a settled pull request has nothing to come back to
  eqStatus('a merged one stays settled', revivedStatus(at('stale'), 'MERGED'), undefined);
  eqStatus('and so does a closed one', revivedStatus(at('stale'), 'CLOSED'), undefined);

  // every other status belongs to the operator and is left exactly as it is
  for (const status of ['pending', 'ready', 'reviewing', 'posting', 'queued', 'approved', 'commented', 'changes_requested']) {
    eqStatus(`adopting does not touch ${status}`, revivedStatus(at(status), 'OPEN'), undefined);
  }
}

/**
 * A review checkout must survive a half-initialised submodule.
 *
 * With `submodule.recurse = true` in the operator's own git config, a checkout
 * inside a linked worktree writes a `.git` pointer into the submodule and a
 * stub gitdir holding only a `config`, then gives up — and every later git
 * command in that worktree, `status` and `diff` included, dies with `not a git
 * repository`. The review is then wedged permanently, which is exactly how
 * this was found. None of that is visible to a typechecker, so it is built.
 */
{
  const root = mkdtempSync(join(tmpdir(), 'coli-submodule-check-'));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const sub = join(root, 'sub');
    const main = join(root, 'main');
    for (const [dir, file] of [[sub, 'sub.txt'], [main, 'main.txt']] as const) {
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main', dir], { stdio: 'ignore' });
      git(dir, 'config', 'user.email', 'check@example.invalid');
      git(dir, 'config', 'user.name', 'check');
      writeFileSync(join(dir, file), 'one\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'first');
    }
    git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/sub');
    git(main, 'commit', '-qm', 'add the submodule');

    // a linked worktree, as a review gets — and then the wreckage git leaves
    // when it half-initialises the submodule inside one
    const wt = join(root, 'wt');
    git(main, 'worktree', 'add', '-q', '-B', 'review/1', wt, 'main');
    const stub = join(main, '.git', 'worktrees', 'wt', 'modules', 'vendor', 'sub');
    mkdirSync(stub, { recursive: true });
    writeFileSync(join(stub, 'config'), '[core]\n\tworktree = ../../\n');
    mkdirSync(join(wt, 'vendor', 'sub'), { recursive: true });
    writeFileSync(join(wt, 'vendor', 'sub', '.git'), `gitdir: ${stub}\n`);

    const wedged = (() => {
      try {
        git(wt, 'status', '--porcelain');
        return false;
      } catch {
        return true;
      }
    })();
    check('a stub submodule gitdir wedges the whole worktree', wedged, 'the fixture did not reproduce the bug');

    const cleared = clearBrokenSubmodules(wt);
    check('the broken submodule is found and cleared', cleared.includes('vendor/sub'), JSON.stringify(cleared));
    check('the dangling pointer is gone', !existsSync(join(wt, 'vendor', 'sub', '.git')));
    check('and so is the stub gitdir', !existsSync(stub));
    check(
      'git works in the worktree again',
      (() => {
        try {
          git(wt, 'status', '--porcelain');
          return true;
        } catch (err) {
          return String(err).slice(0, 120) as unknown as boolean;
        }
      })() === true,
    );

    // a healthy submodule is none of its business
    const healthy = join(root, 'healthy');
    git(main, '-c', 'protocol.file.allow=always', 'worktree', 'add', '-q', '-B', 'review/2', healthy, 'main');
    mkdirSync(join(healthy, 'vendor', 'sub'), { recursive: true });
    const realdir = join(healthy, 'vendor', 'sub', '.realgit');
    mkdirSync(realdir, { recursive: true });
    writeFileSync(join(realdir, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(healthy, 'vendor', 'sub', '.git'), `gitdir: ${realdir}\n`);
    check(
      'an initialised submodule is left alone',
      clearBrokenSubmodules(healthy).length === 0 && existsSync(join(healthy, 'vendor', 'sub', '.git')),
    );

    check('a worktree with no submodules is a no-op', clearBrokenSubmodules(join(root, 'main')).length === 0);
  } catch (err) {
    check('the submodule fixture built', false, String(err).slice(0, 200));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── an unlabelled comment: a question or a note, not a judgement ──
{
  const asked = { file: 'src/a.ts', line: 3, severity: 'comment', comment: 'Why not reuse the existing pool here?' } as ReviewFinding;
  const aside = { severity: 'comment', comment: 'Ping me when the follow-up lands.' } as ReviewFinding;
  const nit = { file: 'src/a.ts', line: 9, severity: 'nit', comment: 'Typo.' } as ReviewFinding;
  const withComments = { ...review, findings: [lead, asked, aside, nit] } as unknown as Review;
  const body = reviewBody(withComments, [aside], 'COMMENT');
  check('a comment is not counted in the verdict', body.split('\n')[0] === 'Overall this looks right — 1 nit.', body);
  check('one with no line rides in the body with no label', body.includes('\n\nPing me when the follow-up lands.') && !body.includes('**comment**'), body);
  const onlyQuestions = { ...review, findings: [asked] } as unknown as Review;
  check('a review of nothing but an inline question has an empty body, not a count', reviewBody(onlyQuestions, [], 'COMMENT') === '');
  const doc = writeFindings('# Review\n', [asked]);
  check('a comment keeps its kind through the document', parseDoc(doc).findings[0]?.severity === 'comment', JSON.stringify(parseDoc(doc).findings));
  const edited = upsertFinding(doc, { file: 'src/a.ts', line: 3 }, 'Why not reuse the pool?', 'comment');
  check('and through an edit', parseDoc(edited).findings[0]?.severity === 'comment' && parseDoc(edited).findings[0]?.comment === 'Why not reuse the pool?');
}

// ── what reaches GitHub: labels, and the signoff only on the agent's words ──
{
  const SIG = '_written by claude_';
  const agentNit = { file: 'a.ts', line: 1, severity: 'nit', comment: 'Typo.' } as ReviewFinding;
  const myNit = { file: 'a.ts', line: 2, severity: 'nit', comment: 'Rename?', by: 'you' } as ReviewFinding;
  const myQuestion = { file: 'a.ts', line: 3, severity: 'comment', comment: 'Why here?', by: 'you' } as ReviewFinding;
  const all = reviewPayload('COMMENT', 'Looks good.', [agentNit, myNit, myQuestion], { signoff: SIG, scope: 'all', bodyByAgent: true });
  const text = (n: number) => all.comments[n].body;
  check('a severity is labelled inline', text(0).startsWith('**nit** — Typo.'), text(0));
  check('a comment is not labelled inline', text(2) === 'Why here?', text(2));
  check("the agent's inline comment is signed", text(0).endsWith(SIG), text(0));
  check('yours is not', !text(1).includes(SIG) && !text(2).includes(SIG), JSON.stringify(all.comments));
  check('a body with the agent in it is signed', all.body.endsWith(SIG), all.body);
  const mine = reviewPayload('COMMENT', 'My note.', [myNit], { signoff: SIG, scope: 'all', bodyByAgent: false });
  check('a body of only your words is not', mine.body === 'My note.', mine.body);
  const bodyScope = reviewPayload('COMMENT', 'My note.', [agentNit, myNit], { signoff: SIG, scope: 'body', bodyByAgent: false });
  check('scope body signs no inline comment', bodyScope.comments.every((c) => !c.body.includes(SIG)));
  check('but signs the body when the agent wrote any of the review', bodyScope.body.endsWith(SIG), bodyScope.body);
  const yoursOnly = reviewPayload('COMMENT', 'My note.', [myNit], { signoff: SIG, scope: 'body', bodyByAgent: false });
  check('and not when it wrote none of it', yoursOnly.body === 'My note.', yoursOnly.body);

  const verdict = (by?: 'you') => ({ comment: 'Looks good.', ...(by ? { by } : {}) }) as ReviewFinding;
  const withLead = (lead: ReviewFinding, ...rest: ReviewFinding[]) => ({ ...review, findings: [lead, ...rest] }) as unknown as Review;
  check("the agent's verdict makes the body its", bodyByAgent(withLead(verdict(), myNit), []));
  check('your verdict and your loose comment do not', !bodyByAgent(withLead(verdict('you')), [{ comment: 'x', severity: 'comment', by: 'you' }]));
  check("an agent finding with no line does", bodyByAgent(withLead(verdict('you')), [{ comment: 'x', severity: 'nit' }]));

  const doc = writeFindings('# R\n', [agentNit, myNit, { ...agentNit, line: 5, by: 'agent' } as ReviewFinding]);
  const parsed = parseDoc(doc).findings;
  check('"by": "you" survives the document', parsed[1]?.by === 'you', JSON.stringify(parsed));
  check('and an agent mark reads as absent, which already means the agent', parsed[0]?.by === undefined && parsed[2]?.by === undefined);
  const added = parseDoc(upsertFinding('# R\n', { file: 'a.ts', line: 9 }, 'Mine.', 'nit')).findings[0];
  check('a comment you add is yours', added?.by === 'you', JSON.stringify(added));
  const reworded = parseDoc(upsertFinding(doc, { file: 'a.ts', line: 1 }, 'Typo here.', 'nit')).findings[0];
  check("rewording the agent's comment leaves it the agent's", reworded?.by === undefined && reworded?.comment === 'Typo here.');
  const flipped = parseDoc(upsertFinding(doc, { file: 'a.ts', line: 1 }, 'Typo.', 'nit', 'you')).findings[0];
  check('the toggle makes it yours', flipped?.by === 'you');
  const back = parseDoc(upsertFinding(doc, { file: 'a.ts', line: 2 }, 'Rename?', 'nit', 'agent')).findings[1];
  check("and back to the agent's", back?.by === undefined, JSON.stringify(back));
}

// ── more than one finding on a line ──
// A comment and a note on one line is ordinary. The edit used to name only the
// line, so it always hit the first finding there: adding a note to a
// commented line replaced the comment, and editing the second edited the first.
{
  const comment = { file: 'a.ts', line: 4, severity: 'consider', comment: 'Leaks on error.' } as ReviewFinding;
  const doc = writeFindings('# R\n', [comment]);
  const both = upsertFinding(doc, { file: 'a.ts', line: 4 }, 'Retries three times.', 'info', 'you', -1);
  const pair = parseDoc(both).findings;
  check('a note added to a commented line sits beside the comment', pair.length === 2 && pair[0].comment === 'Leaks on error.' && pair[1].severity === 'info', JSON.stringify(pair));
  const second = parseDoc(upsertFinding(both, { file: 'a.ts', line: 4 }, 'Retries up to three times.', 'info', undefined, 1)).findings;
  check('editing the second edits the second', second[0].comment === 'Leaks on error.' && second[1].comment === 'Retries up to three times.', JSON.stringify(second));
  const dropped = parseDoc(upsertFinding(both, { file: 'a.ts', line: 4 }, '', undefined, undefined, 1)).findings;
  check('and dropping it leaves the first', dropped.length === 1 && dropped[0].comment === 'Leaks on error.', JSON.stringify(dropped));
  const legacy = parseDoc(upsertFinding(both, { file: 'a.ts', line: 4 }, 'Leaks.', 'consider')).findings;
  check('with no place named it is the first, as before', legacy[0].comment === 'Leaks.' && legacy.length === 2);
  check('an empty new one writes nothing', upsertFinding(both, { file: 'a.ts', line: 4 }, '  ', 'nit', undefined, -1) === both);
}

// ── instructions and a model picked with `c` ──
{
  const cfg = { guidance: { review: 'HOUSE RULE' } } as unknown as Config;
  const details = { baseRefName: 'main', body: 'the description' };
  const context = { delta: 'abc123 fix it', thread: '(no replies)' };
  const asked = {
    ...review,
    instructions: 'FOCUS ON THE MIGRATION',
    posted: { at: 0, event: 'COMMENT', url: '', comments: 1, sha: 'abc12345' },
  } as unknown as Review;
  const first = reviewPrompt(cfg, asked, details);
  const second = rereviewPrompt(cfg, asked, details, context);
  for (const [name, prompt] of [['a first round', first], ['round two', second]] as const) {
    check(`${name} carries the operator's instructions`, prompt.includes('FOCUS ON THE MIGRATION'));
    check(
      `${name} puts them ahead of standing guidance, which still follows`,
      prompt.indexOf('FOCUS ON THE MIGRATION') < prompt.indexOf('HOUSE RULE'),
    );
  }
  const plain = { ...asked, instructions: undefined } as unknown as Review;
  check('no instructions, no instructions section', !reviewPrompt(cfg, plain, details).includes('Instructions from the operator'));
  check('a resumed round two is told it wrote the review', !second.includes('taking over'));
  const fresh = rereviewPrompt(cfg, asked, details, context, true);
  check('a fresh session on another runtime is told to read the posted review first', fresh.startsWith('You are taking over'));
  check('and still gets the round-two brief', fresh.includes('This is round two'));
}

// ── `c` over marked lines: a request of your own ──
{
  const cfg = { guidance: { review: 'HOUSE RULE' } } as unknown as Config;
  const at = { file: 'src/a.ts', startLine: 10, endLine: 14 };
  const plain = explainPrompt(cfg, at, 'lines 10–14');
  const asked = explainPrompt(cfg, at, 'lines 10–14', 'Is the retry loop safe under cancellation?');
  check('a plain ask is unchanged: explain, as info', plain.includes('wants to understand') && !plain.includes('Their request'));
  check('a request reaches the prompt', asked.includes('Is the retry loop safe under cancellation?'));
  check('it still anchors to the marked range', asked.includes('"line": 14, "startLine": 10'));
  check('a critique may come back as a postable finding', asked.includes('"blocking"') && !plain.includes('"blocking"'));
  check('an empty request is no request', explainPrompt(cfg, at, 'lines 10–14', '   ') === plain);
  check(
    'the activity line names the model and the request',
    askedLine('src/a.ts', 'lines 10–14', { model: 'opus', instructions: 'is it safe?' }) ===
      'asked about src/a.ts lines 10–14 on opus: "is it safe?"',
  );
}

// ── a review the search no longer returns still follows its PR ──
// Only the review-requested search used to refresh a review, so your own PRs
// and ones you had reviewed kept whatever they were when last seen: marked
// ready on GitHub, still a draft here.
{
  const id = 'o/r#77';
  store.upsertReview({
    ...review, id, number: 77, repository: 'o/r', isDraft: true, requested: false, adopted: true,
    title: 'Old title', updatedAt: '2026-01-01T00:00:00Z', headSha: 'aaa', activity: [],
  } as unknown as Review);
  const pr: CurrentPr = {
    number: 77, title: 'New title', url: 'u', isDraft: false, state: 'OPEN', createdAt: '2025-12-01T00:00:00Z',
    updatedAt: '2026-02-01T00:00:00Z', additions: 1, deletions: 2, changedFiles: 3,
    headRefName: 'h', baseRefName: 'main', headRefOid: 'bbb', author: { login: 'someone' },
  };
  refreshMeta(store.getReview(id)!, pr);
  const after = store.getReview(id)!;
  check('a PR marked ready out of band stops being a draft', after.isDraft === false);
  check('and the rest of its description follows', after.title === 'New title' && after.headSha === 'bbb' && after.updatedAt === pr.updatedAt);
  check('the change is said, once', after.activity.at(-1) === 'PR marked ready for review', JSON.stringify(after.activity));
  check('nothing of the operator\'s is touched', after.adopted === true && after.requested === false);
  const v = store.version;
  refreshMeta(store.getReview(id)!, pr);
  check('an unchanged PR writes nothing', store.version === v);
  store.deleteReview(id);
}

// `H` hides a PR until it has new activity, measured by GitHub's updatedAt
{
  const id = 'o/r#78';
  const at = '2026-03-01T00:00:00Z';
  const pr = (updatedAt: string): CurrentPr => ({
    number: 78, title: 't', url: 'u', isDraft: false, state: 'OPEN', createdAt: '2026-01-01T00:00:00Z',
    updatedAt, additions: 1, deletions: 1, changedFiles: 1, headRefName: 'h', baseRefName: 'main', headRefOid: 'aaa', author: { login: 'someone' },
  });
  store.upsertReview({
    ...review, id, number: 78, repository: 'o/r', title: 't', isDraft: false, updatedAt: at, headSha: 'aaa', activity: [],
    hidden: true, hiddenSince: at,
  } as unknown as Review);
  refreshMeta(store.getReview(id)!, pr(at));
  check('a hidden PR with nothing new stays hidden', store.getReview(id)!.hidden === true);
  refreshMeta(store.getReview(id)!, pr('2026-03-02T00:00:00Z'));
  const woke = store.getReview(id)!;
  check('new activity puts it back on the list', !woke.hidden && woke.hiddenSince === undefined);
  check('and says why', /new activity on the PR since you hid it/.test(woke.activity.at(-1) ?? ''), JSON.stringify(woke.activity));
  check('one hidden before the mark existed is measured from the last update seen',
    !wakesHidden({ ...woke, hidden: true, updatedAt: at } as Review, at) && wakesHidden({ ...woke, hidden: true, updatedAt: at } as Review, '2026-03-05T00:00:00Z'));
  check('a review on the list is never "woken"', !wakesHidden(woke, '2027-01-01T00:00:00Z'));
  store.deleteReview(id);
}

// PR stacks: drawn together, bottom first, at the bottom's place in the sort
{
  const pr = (id: string, head: string, base: string, repository = 'o/r') => ({ id, repository, headRefName: head, baseRefName: base });
  // sorted with the stack scattered through it, and a lone PR between
  const sorted = [pr('top', 'c', 'b'), pr('lone', 'x', 'main'), pr('bottom', 'a', 'main'), pr('middle', 'b', 'a'), pr('other-repo', 'b2', 'a', 'o/other')];
  const { order, depth, stacked } = stackOrder(sorted);
  check('a stack is drawn bottom first, each PR under the one it is built on', order.map((r) => r.id).join() === 'lone,bottom,middle,top,other-repo', order.map((r) => r.id).join());
  check('each PR one level deeper than its base', depth.get('bottom') === 0 && depth.get('middle') === 1 && depth.get('top') === 2);
  check('a PR in no stack is not marked as one', !stacked.has('lone') && stacked.has('bottom') && stacked.has('top'));
  check('a base branch in another repo does not join a stack', !stacked.has('other-repo'));
  const cycle = stackOrder([pr('p', 'one', 'two'), pr('q', 'two', 'one')]);
  check('a cycle of bases still draws each PR once', cycle.order.length === 2);
  // the lines both lists draw from that order: :reviews and :pulls share them
  const lines = stackLines({ order, depth, stacked }, new Set());
  check('a stack gets a header, then its PRs marked by depth', lines.map((l) => (l.kind === 'stack' ? 'H' : `${l.mark ?? ''}${l.item.id}`)).join() === 'lone,H,└ bottom,  └ middle,    └ top,other-repo', lines.map((l) => (l.kind === 'stack' ? 'H' : `${l.mark ?? ''}${l.item.id}`)).join());
  const folded = stackLines({ order, depth, stacked }, new Set(['stack:bottom']));
  check('folded, the header stands for the stack', folded.length === 3 && folded[1].kind === 'stack' && folded[1].members.length === 3);
}

// what others said, as the review prompt is told it
{
  const block = formatOthers([
    { author: 'alice', kind: 'inline', file: 'a.ts', line: 40, body: 'this drops the error', at: '1' },
    { author: 'copilot', bot: true, kind: 'inline', file: 'b.ts', body: 'old point', at: '2' },
    { author: 'bob', kind: 'review', state: 'CHANGES_REQUESTED', body: 'needs tests', at: '3' },
    { author: 'carol', kind: 'discussion', body: 'x'.repeat(800), at: '4' },
  ]);
  check('an inline comment says who and where', /\*\*alice\*\* on a\.ts:40: this drops the error/.test(block), block);
  check('a bot is marked, and an outdated comment says so', /\*\*copilot\*\* \(bot\) on b\.ts \(outdated\)/.test(block));
  check('a review carries its verdict', /\*\*bob\*\* on review \(changes requested\): needs tests/.test(block));
  check('a long comment is cut short', /x{600}…/.test(block) && !/x{601}/.test(block));
  check('nobody else commenting is no section at all', formatOthers([]) === '' && formatOthers(undefined) === '');
}

// "yours" and "last reviewed": what `m` keeps and what the `reviewed` sort reads
{
  const base = { id: 'o/r#1', status: 'pending', requested: true } as unknown as Review;
  check('a request aimed at you is yours', involvesMe({ ...base, requestedVia: 'you' }));
  check('a team request you never touched is not', !involvesMe({ ...base, requestedVia: 'team' }));
  check('a team request colinear reviewed for you is', involvesMe({ ...base, requestedVia: 'team', reviewedSha: 'abc', doc: '#' }));
  check('one that stopped asking you, untouched, is not', !involvesMe({ ...base, requested: false }));
  check('one you added is', involvesMe({ ...base, requested: false, adopted: true }));
  check('one you posted on is', involvesMe({ ...base, requested: false, posted: { at: 1, event: 'COMMENT', url: '', comments: 0 } }));
  check('one under review right now is', involvesMe({ ...base, requestedVia: 'team', status: 'reviewing' }));
  check('never reviewed has no date', lastReviewed({ ...base, endedAt: 5 }) === undefined);
  check('a finished review is dated by its end', lastReviewed({ ...base, status: 'ready', doc: '#', endedAt: 5 }) === 5);
  check('a running review is the newest', lastReviewed({ ...base, status: 'reviewing', doc: '#', endedAt: 5 }, 99) === 99);
}

// everyone else's reviews: not mine, not the author's, not a bot's, not a draft or a withdrawn one
{
  const node = (login: string, state: string, type = 'User') => ({ state, submittedAt: '2026-11-01T00:00:00Z', author: { __typename: type, login } });
  const got = othersReviewed(
    {
      nodes: [
        node('me', 'APPROVED'),
        node('author', 'COMMENTED'),
        node('dependabot', 'COMMENTED', 'Bot'),
        node('copilot-pull-request-reviewer[bot]', 'COMMENTED'),
        node('carol', 'PENDING'),
        node('dave', 'DISMISSED'),
        node('alice', 'APPROVED'),
      ],
    },
    'me',
    'author',
  );
  check('only a person other than you and the author counts', got?.length === 1 && got[0].login === 'alice', JSON.stringify(got));
  check('nobody else reviewed is undefined, not empty', othersReviewed({ nodes: [node('me', 'APPROVED')] }, 'me', 'author') === undefined);
}

// a file's overview: info with a file and no line — parsed, never posted, never the PR-wide comment
{
  const doc = 'x\n\n```findings\n' + JSON.stringify([{ comment: 'Looks good.' }, { file: 'src/a.ts', severity: 'info', comment: 'Retries now back off.' }, { file: 'src/a.ts', line: 3, severity: 'nit', comment: 'typo' }]) + '\n```\n';
  const parsed = parseDoc(doc).findings;
  const note = parsed.find((f) => isFileNote(f));
  check('an overview survives parsing', note?.file === 'src/a.ts' && note.line === undefined, JSON.stringify(parsed));
  check('a line finding is not an overview, nor is the lead', parsed.filter((f) => isFileNote(f)).length === 1);
  const r = { id: 'r', findings: parsed } as unknown as Review;
  const loose = parsed.filter((f) => f.severity !== 'info' && (!f.file || !f.line));
  check('an overview never reaches the posted body', !reviewBody(r, loose, 'COMMENT').includes('back off'));
  check('both review prompts ask for one per file, skipping lockfiles', /one overview/.test(FILE_NOTES_GUIDE) && /requirements\.txt/.test(FILE_NOTES_GUIDE));
}

if (failures.length) {
  console.error(`review posting: ${failures.length} failure(s)`);
  for (const f of failures) console.error(`  ✖ ${f}`);
  process.exit(1);
}
console.log(
  'ok — no info finding and none of the document reaches a review body, the body opens\n     on one line, only a stale anchor is read as one, adopting a settled review brings it\n     back without touching a status the operator owns, a PR spec parses in every form\n     they write it, a half-initialised submodule cannot wedge a review checkout, and\n     the instructions given for a review reach every round ahead of standing guidance,\n     a plain comment posts with no label and no place in the count, and the signoff\n     goes only on what the agent wrote, and a review the search no longer returns\n     still follows its PR, and a hidden one comes back on new activity, and a line holds\n     more than one finding and an edit names which',
);
