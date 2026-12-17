/**
 * A diff's hunks: where the reader's attention should go, and what they have
 * already read.
 *
 * A review is read one change at a time, and the changes are not equal: a lock
 * taken in a new order and a lockfile regenerated are both "a hunk". Each one
 * gets a **tier** — critical, behaviour or plumbing are what a review is for;
 * docs, tests and mechanical changes are low signal and fold away — and a
 * **content key**, so "read" survives a rebase, a force-push or a second
 * round: a hunk whose changed lines are the same is the same hunk wherever it
 * lands, and one whose lines changed needs reading again.
 */
import { createHash } from 'node:crypto';
import { OPENED_MARK, type DiffLine } from './diff.js';
import type { ReviewFinding } from './types.js';

export type Tier = 'critical' | 'behavior' | 'plumbing' | 'docs' | 'tests' | 'mechanical';

/** most important first: the order the header counts in and a tie is broken by */
export const TIERS: Tier[] = ['critical', 'behavior', 'plumbing', 'docs', 'tests', 'mechanical'];

/** what a review is for; the rest is low signal and folds away */
export const IMPORTANT: ReadonlySet<Tier> = new Set<Tier>(['critical', 'behavior', 'plumbing']);

export const TIER_LABEL: Record<Tier, string> = {
  critical: 'critical',
  behavior: 'behaviour',
  plumbing: 'plumbing',
  docs: 'docs',
  tests: 'tests',
  mechanical: 'mechanical',
};

/** One entry of the reviewer's ```tiers fence: a hunk (by any line in it) or a whole file. */
export interface TierCall {
  file: string;
  /** a new-side line inside the hunk; absent = every hunk of the file the reviewer did not place */
  line?: number;
  /** absent when the entry only names a group */
  tier?: Tier;
  why?: string;
  /** hunks the reviewer reads as one change share a group title */
  group?: string;
}

/**
 * The classifier's pass over a PR: a cheap model that saw only the diff,
 * run on every PR asked of you before anyone opens it. Kept by hunk key, so a
 * push sends only the hunks it has not seen.
 */
export type QuickCalls = Record<string, { tier: Tier; why: string }>;
export interface Classified {
  state: 'running' | 'done' | 'error';
  /** the head it last finished at: a PR whose head is still this one is not sent again */
  sha?: string;
  at?: number;
  model?: string;
  error?: string;
  calls: QuickCalls;
  /** its logical groups, by hunk key */
  groups: Array<{ title: string; keys: string[] }>;
}

/**
 * Lines of unchanged code that may sit between two changes and still leave
 * them one hunk. Six is git's own: two hunks of three lines' context each meet
 * at six, so a plain diff's @@ hunks and the hunks of a file widened with `x`
 * come out the same — and so do their keys.
 */
const JOIN_GAP = 6;

export interface Hunk {
  /** content key: the file and its changed lines, nothing positional */
  key: string;
  file: string;
  /** index in the parsed diff of its first and last changed line */
  first: number;
  last: number;
  /** new-side lines it spans, context included — what a finding or a tier call is matched against */
  from: number;
  to: number;
  added: number;
  removed: number;
  tier: Tier;
  /** why it has its tier, in a few words */
  why: string;
  /** who decided: the rules, or the reviewer overriding them */
  by: 'rule' | 'quick' | 'agent';
  /** what the rules said, when the classifier or the reviewer moved it */
  ruled?: { tier: Tier; why: string };
  /** a blocking or consider finding sits in it: never low signal, never folded unasked */
  flagged: boolean;
  /** what git says encloses it — the function or block on its @@ line */
  context?: string;
}

/** The content key: stable across line numbers, context and position. */
export function hunkKey(file: string, changed: string[]): string {
  return createHash('sha1').update(`${file}\n${changed.join('\n')}`).digest('hex').slice(0, 16);
}

/**
 * Split a parsed diff into hunks: runs of changed lines, joined across short
 * stretches of context. Files opened only to read (no change) have none.
 */
export function hunksOf(lines: DiffLine[], findings: ReviewFinding[] = [], calls: TierCall[] = [], quick?: QuickCalls): Hunk[] {
  const out: Hunk[] = [];
  const opened = new Set(lines.filter((l) => l.kind === 'meta' && l.text === OPENED_MARK).map((l) => l.file));
  let run: { file: string; idx: number[] } | null = null;
  let gap = 0;
  const close = () => {
    if (run?.idx.length) out.push(build(lines, run.file, run.idx, findings, calls, quick));
    run = null;
    gap = 0;
  };
  lines.forEach((l, i) => {
    if (l.kind === 'file' || l.kind === 'hunk') {
      // a new @@ is a gap git already judged too long to show
      if (l.kind === 'file' || run) close();
      return;
    }
    if (opened.has(l.file)) return;
    if (l.kind === 'add' || l.kind === 'del') {
      if (run && (run.file !== l.file || gap > JOIN_GAP)) close();
      run ??= { file: l.file, idx: [] };
      run.idx.push(i);
      gap = 0;
    } else if (l.kind === 'context' && run) {
      gap++;
    }
  });
  close();
  return out;
}

function build(lines: DiffLine[], file: string, idx: number[], findings: ReviewFinding[], calls: TierCall[], quick?: QuickCalls): Hunk {
  const first = idx[0];
  const last = idx[idx.length - 1];
  const changed = idx.map((i) => `${lines[i].kind === 'add' ? '+' : '-'}${lines[i].text.trimEnd()}`);
  const added = changed.filter((c) => c[0] === '+').map((c) => c.slice(1));
  const removed = changed.filter((c) => c[0] === '-').map((c) => c.slice(1));
  // the new-side lines it spans: the nearest numbered line either side of the
  // change, so a deletion-only hunk still has somewhere to be found
  let from = Infinity;
  let to = -Infinity;
  for (let i = first; i <= last; i++) {
    const n = lines[i].newLine;
    if (n !== undefined) {
      from = Math.min(from, n);
      to = Math.max(to, n);
    }
  }
  if (from === Infinity) {
    const before = lines.slice(0, first).reverse().find((l) => l.file === file && l.newLine !== undefined)?.newLine;
    const after = lines.slice(last + 1).find((l) => l.file === file && l.newLine !== undefined)?.newLine;
    from = before ?? after ?? 1;
    to = after ?? before ?? 1;
  }
  const flagged = findings.some(
    (f) => f.file === file && typeof f.line === 'number' && f.line >= from && f.line <= to && (f.severity === 'blocking' || f.severity === 'consider'),
  );
  let context: string | undefined;
  for (let i = first; i >= 0 && lines[i].file === file; i--) {
    if (lines[i].kind !== 'hunk') continue;
    context = lines[i].text.replace(/^@@[^@]*@@\s*/, '').trim() || undefined;
    break;
  }
  const ruled = ruleTier(file, added, removed, context);
  // the reviewer's call on this hunk, then on its file; the rules otherwise
  const tiered = calls.filter((c) => c.tier);
  const call =
    tiered.find((c) => c.file === file && c.line !== undefined && c.line >= from && c.line <= to) ??
    tiered.find((c) => c.file === file && c.line === undefined);
  // what the rules settle (a lockfile, generated code) a call does not move
  const key = hunkKey(file, changed);
  // the classifier's call, under the reviewer's: it may not move what the rules
  // settle, nor talk a hunk the rules call critical down — it saw only the diff
  const q = quick?.[key];
  const quickTier = q && !ruled.settled && q.tier !== ruled.tier && ruled.tier !== 'critical' ? q : undefined;
  const base = quickTier ? { tier: quickTier.tier, why: quickTier.why || ruled.why } : { tier: ruled.tier, why: q?.why || ruled.why };
  const agentTier = call && !ruled.settled && call.tier !== base.tier ? call : undefined;
  let tier = agentTier ? agentTier.tier! : base.tier;
  let why = agentTier ? agentTier.why?.trim() || base.why : call?.why?.trim() || base.why;
  // something worth raising is never low signal
  if (flagged && !IMPORTANT.has(tier)) {
    tier = 'behavior';
    why = `${why} · has a finding`;
  }
  return {
    key,
    file,
    first,
    last,
    from,
    to,
    added: added.length,
    removed: removed.length,
    tier,
    why,
    by: agentTier ? 'agent' : quickTier ? 'quick' : 'rule',
    ...(agentTier || quickTier ? { ruled: { tier: ruled.tier, why: ruled.why } } : {}),
    flagged,
    ...(context ? { context } : {}),
  };
}

const LOCKFILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|uv\.lock|composer\.lock|bun\.lockb?)$/;
const GENERATED = /(^|\/)(generated|vendor|dist|__generated__)\/|\.(generated|pb|min)\.[a-z]+$|\.snap$|_pb2\.py$|\.pb\.go$/;
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|testdata|fixtures|benches)\/|[._-](test|spec)\.[a-z]+$|_tests?\.(go|rs|py)$|(^|\/)tests?\.rs$|(^|\/)test_[^/]+\.py$|\.(slt|td)$|(^|\/)[^/]+\.check\.ts$/;
const DOC_PATH = /\.(md|mdx|rst|adoc|txt)$|(^|\/)(docs?|doc)\//i;
const CONFIG_PATH = /(^|\/)\.github\/|\.(ya?ml|toml|ini|cfg|conf)$|(^|\/)(Dockerfile|Makefile|\.gitignore|\.editorconfig)$|(^|\/)(package|tsconfig)\.json$|(^|\/)Cargo\.toml$|(^|\/)requirements[^/]*\.txt$/;
/** a manifest line that only moves a version */
const VERSION_LINE = /^\s*("version"\s*:|version\s*=|"[@\w./-]+"\s*:\s*"[~^<>=]*\d|[\w.-]+\s*=\s*"[~^<>=]*\d|[\w.-]+[=<>~]=)/;
/**
 * A line that only names what a file uses or exposes. Multi-line imports
 * count too: their middle lines are bare names and commas, and their last is
 * `} from '…'`.
 */
const IMPORT_LINE =
  /^\s*(import\s|from\s+\S+\s+import\s|use\s+[\w:{}]|pub\s+use\s|export\s+(\*|\{[^}]*\}?)\s*(from\s|$)|export\s+type\s+\{|#include\s|(const|let|var)\s+[\w{}\s,]+=\s*require\(|package\s+\w+\s*;?$|mod\s+\w+;|pub\s+mod\s+\w+;|\}\s*from\s+['"])/;
/** the middle of a multi-line import: names and commas, only an import when an import line is beside it */
const IMPORT_MIDDLE = /^\s*(type\s+)?[\w:*]+(\s+as\s+\w+)?\s*,?\s*$|^\s*[\w:]+::\{\s*$|^\s*\}\s*[,;]?\s*$|^\s*\)\s*$/;
/** a line that is no more than brackets and punctuation */
const BARE = /^[\s{}()[\],;]*$/;

/**
 * The risk signals worth calling critical however small the hunk. They are
 * per language and matched against code only — comments, strings and import
 * lines taken out first — because a pattern that also matches prose is how a
 * comment saying "unsafe", an `exec(` that is a regex call, or a new file that
 * imports `spawn` came out critical. A language with no set here gets none from
 * the rules: everything that is not low signal is behaviour, and the reviewer's
 * `tiers` block is what promotes a hunk.
 */
const RISKS: Array<{ path: RegExp; signals: Array<[RegExp, string, 'touches' | 'adds']> }> = [
  {
    path: /\.rs$/,
    signals: [
      [/\bunsafe\b/, 'unsafe code', 'touches'],
      [/Ordering::(SeqCst|Acquire|Release|AcqRel|Relaxed)|\bAtomic[A-Z]\w*|\bfence\(/, 'atomics or memory ordering', 'touches'],
      [/\bMutex\b|\bRwLock\b|\.lock\(\)|\bCondvar\b|\bSemaphore\b/, 'locking', 'touches'],
      [/\bspawn\w*\(|\bselect!|\bjoin!|\bmpsc::|\boneshot::|\bbroadcast::|\bwatch::/, 'concurrency or channels', 'touches'],
      [/impl\s*(<[^>]*>\s*)?Drop\b|unsafe\s+impl\s*(<[^>]*>\s*)?(Send|Sync)\b/, 'Drop, Send or Sync', 'touches'],
      [/#\[serde\b|#\[derive\([^)]*\b(Serialize|Deserialize)\b|\bprost::/, 'serialization format', 'touches'],
      [/\bpanic!|\bunreachable!|\btodo!|\bunimplemented!/, 'adds a panic path', 'adds'],
    ],
  },
  {
    path: /\.go$/,
    signals: [
      [/\bsync\.(Mutex|RWMutex|Cond)\b|\.(R?Lock|R?Unlock)\(\)/, 'locking', 'touches'],
      [/\batomic\.\w+|\bsync\/atomic\b/, 'atomics', 'touches'],
      [/\bgo\s+(func\b|\w+\()|\bselect\s*\{|\bchan\b/, 'concurrency or channels', 'touches'],
      [/\bunsafe\./, 'unsafe code', 'touches'],
    ],
  },
  {
    path: /\.sql$|(^|\/)migrations?\//i,
    signals: [[/\b(CREATE|ALTER|DROP)\s+(TABLE|INDEX|SCHEMA|TYPE|VIEW|COLUMN)\b|\bALTER\s+TABLE\b/i, 'schema change', 'touches']],
  },
];

const COMMENT_PREFIX: Array<[RegExp, RegExp]> = [
  [/\.(py|sh|bash|zsh|rb|ya?ml|toml|pl|r|cmake|tf)$|(^|\/)(Makefile|Dockerfile)$/i, /^\s*#(?![[!])/],
  [/\.(sql|lua|hs)$/i, /^\s*--/],
  [/\.(html|xml|svg|vue)$/i, /^\s*(<!--|-->)/],
  [/./, /^\s*(\/\/|\/\*|\*|\*\/|""")/],
];
/** where a comment starts after code on the same line, by language */
const TRAILING_COMMENT: Array<[RegExp, RegExp]> = [
  [/\.(py|sh|bash|zsh|rb|ya?ml|toml|pl|r|tf)$/i, /\s#.*$/],
  [/\.(sql|lua|hs)$/i, /\s--.*$/],
  [/./, /\s\/\/.*$|\/\*.*?\*\//],
];

/**
 * A line as code: its comment cut off and the inside of its string literals
 * emptied, so a pattern matches what the code does and not what it says.
 */
export function codeOf(file: string, line: string): string {
  const noStrings = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, (m) => m[0] + m[0]);
  return noStrings.replace(TRAILING_COMMENT.find(([p]) => p.test(file))![1], '').trimEnd();
}

const KEYWORDS = new Set(
  'if else for while loop return match let const var fn function def class await async new throw try catch finally break continue yield in of not and or is lambda with raise except elif switch case default do impl pub use mod struct enum trait type interface export import from as where move ref mut static self Self this super go defer select chan func package'.split(' '),
);
/** what a change may add or drop and still only be passing a value along */
const PLUMBING_TOKENS = new Set([',', ':', '&', '.', '(', ')', '<', '>', '{', '}', '::', '?', 'clone', 'into', 'to_owned', 'to_string', 'as_ref', 'mut', 'ref', 'self', 'this', 'Arc', 'Rc', 'Some', 'await']);
/** control flow and arithmetic: a change that adds these changes what the code decides */
const STRUCTURAL = new Set(['if', 'else', 'elif', 'match', 'switch', 'case', 'for', 'while', 'loop', 'return', 'break', 'continue', 'throw', 'raise', 'try', 'catch', 'except', '=>', '==', '!=', '===', '!==', '<=', '>=', '&&', '||', '!', '+', '-', '*', '/', '%', '=', 'let', 'const', 'var', 'yield', 'await', '?.', '??']);
const STRING_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
const TOKEN = /[A-Za-z_][A-Za-z0-9_]*|===|!==|::|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\S/g;

/** tokens one side has more of than the other: what the change actually adds, or takes away */
function netTokens(a: string[], b: string[]): string[] {
  const count = new Map<string, number>();
  for (const l of b) for (const t of l.match(TOKEN) ?? []) count.set(t, (count.get(t) ?? 0) + 1);
  const out: string[] = [];
  for (const l of a)
    for (const t of l.match(TOKEN) ?? []) {
      const n = count.get(t) ?? 0;
      if (n) count.set(t, n - 1);
      else out.push(t);
    }
  return out;
}

/**
 * The shapes of an edit that look like logic and are not: every use of one
 * name swapped for another, or a value passed along — an argument, a field, a
 * `.clone()` — with nothing deciding anything differently.
 */
function editShape(added: string[], removed: string[], rawAdded: string[], rawRemoved: string[]): { tier: Tier; why: string } | undefined {
  if (!added.length || !removed.length) return undefined;
  // a literal that changed is data that changed — a key binding, a route, a message
  const literals = (ls: string[]) => ls.flatMap((l) => l.match(STRING_LITERAL) ?? []).sort().join('\0');
  if (literals(rawAdded) !== literals(rawRemoved)) return undefined;
  const plus = netTokens(added, removed);
  const minus = netTokens(removed, added);
  const ident = (t: string) => /^[A-Za-z_]\w*$/.test(t) && !KEYWORDS.has(t);
  if (plus.length && plus.length === minus.length && new Set(plus).size === 1 && new Set(minus).size === 1 && ident(plus[0]) && ident(minus[0]))
    return { tier: 'mechanical', why: `renames ${minus[0]} → ${plus[0]}` };
  if (Math.max(added.length, removed.length) > 12) return undefined;
  if ([...plus, ...minus].some((t) => STRUCTURAL.has(t))) return undefined;
  if ([...plus, ...minus].every((t) => PLUMBING_TOKENS.has(t) || ident(t))) return { tier: 'plumbing', why: 'threads values through' };
  return undefined;
}

/** The deterministic tier: what a hunk is on its face. `settled` ones a reviewer cannot move. */
export function ruleTier(file: string, added: string[], removed: string[], context = ''): { tier: Tier; why: string; settled?: boolean } {
  if (LOCKFILE.test(file)) return { tier: 'mechanical', why: 'lockfile', settled: true };
  if (GENERATED.test(file)) return { tier: 'mechanical', why: 'generated or vendored', settled: true };
  const changed = [...added, ...removed];
  const squash = (ls: string[]) => ls.join('').replace(/\s+/g, '');
  if (added.length && removed.length && squash(added) === squash(removed)) return { tier: 'mechanical', why: 'whitespace only' };
  if (DOC_PATH.test(file)) return { tier: 'docs', why: 'documentation' };
  if (TEST_PATH.test(file)) return { tier: 'tests', why: 'test file' };
  // inside a test module or a test function, by what git says encloses it
  if (/\bmod tests\b|#\[cfg\(test\)\]|^\s*(async\s+)?(fn|def|func)\s+test_?\w*|^\s*(describe|it|test)\(/.test(context)) return { tier: 'tests', why: 'test code' };
  const nonBlank = changed.filter((l) => l.trim());
  if (!nonBlank.length) return { tier: 'mechanical', why: 'blank lines' };
  const comment = COMMENT_PREFIX.find(([path]) => path.test(file))![1];
  const isComment = (l: string) => comment.test(l);
  if (nonBlank.every(isComment)) {
    // a safety argument rewritten is the one comment worth a careful read
    if (/\.rs$/.test(file) && nonBlank.some((l) => /SAFETY|INVARIANT|#\s*(Safety|Panics)|\bunsafe\b|\bmust (not|never|always|only)\b/.test(l)))
      return { tier: 'critical', why: 'safety comment changed' };
    return { tier: 'docs', why: 'comments only' };
  }
  const code = (ls: string[]) => ls.filter((l) => l.trim() && !isComment(l)).map((l) => codeOf(file, l)).filter((l) => l.trim());
  const codeAdded = code(added);
  const codeRemoved = code(removed);
  const all = [...codeAdded, ...codeRemoved];
  if (!all.length) return { tier: 'docs', why: 'comments only' };
  // imports before risk: `import { spawn }` names a thing, it does not run it
  if (all.some((l) => IMPORT_LINE.test(l)) && all.every((l) => IMPORT_LINE.test(l) || IMPORT_MIDDLE.test(l) || BARE.test(l)))
    return { tier: 'mechanical', why: 'imports' };
  if (CONFIG_PATH.test(file)) {
    // the raw lines: a version is a string, and emptying strings would hide it
    const raw = nonBlank.filter((l) => !isComment(l));
    if (raw.every((l) => VERSION_LINE.test(l) || BARE.test(l))) return { tier: 'mechanical', why: 'version bump' };
    return { tier: 'plumbing', why: 'configuration' };
  }
  const risky = (ls: string[]) => ls.filter((l) => !IMPORT_LINE.test(l));
  for (const lang of RISKS) {
    if (!lang.path.test(file)) continue;
    const reasons = lang.signals
      .filter(([re, , mode]) => (mode === 'adds' ? risky(codeAdded) : risky(all)).some((l) => re.test(l)))
      .map(([, why]) => why);
    if (reasons.length) return { tier: 'critical', why: reasons.slice(0, 2).join(', ') };
  }
  const shape = editShape(codeAdded, codeRemoved, added, removed);
  if (shape) return shape;
  if (!codeRemoved.length) return { tier: 'behavior', why: 'added code' };
  if (!codeAdded.length) return { tier: 'behavior', why: 'removed code' };
  return { tier: 'behavior', why: 'code change' };
}

/** Drop anything that is not a tier call rather than misfiling hunks. */
export function validTierCalls(value: unknown): TierCall[] {
  const list = Array.isArray(value) ? value : Array.isArray((value as { tiers?: unknown })?.tiers) ? (value as { tiers: unknown[] }).tiers : [];
  const aliases: Record<string, Tier> = { behaviour: 'behavior', supporting: 'plumbing', doc: 'docs', test: 'tests' };
  return list.flatMap((raw) => {
    const c = raw as Partial<TierCall> & { tier?: string };
    const tier = typeof c?.tier === 'string' ? (aliases[c.tier.toLowerCase()] ?? (c.tier.toLowerCase() as Tier)) : undefined;
    const group = typeof c.group === 'string' && c.group.trim() ? c.group.trim().slice(0, 80) : undefined;
    const known = tier && TIERS.includes(tier) ? tier : undefined;
    if ((!known && !group) || typeof c.file !== 'string' || !c.file.trim()) return [];
    const line = typeof c.line === 'number' && Number.isFinite(c.line) ? c.line : undefined;
    const why = typeof c.why === 'string' && c.why.trim() ? c.why.trim().slice(0, 120) : undefined;
    return [
      {
        file: c.file.trim(),
        ...(known ? { tier: known } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(why ? { why } : {}),
        ...(group ? { group } : {}),
      },
    ];
  });
}

/** How far through the important hunks you are, and how many low-signal ones are left. */
export function readProgress(hunks: Hunk[], read: ReadonlySet<string>): { read: number; total: number; low: number; lowRead: number } {
  let r = 0;
  let total = 0;
  let low = 0;
  let lowRead = 0;
  for (const h of hunks) {
    if (IMPORTANT.has(h.tier)) {
      total++;
      if (read.has(h.key)) r++;
    } else {
      low++;
      if (read.has(h.key)) lowRead++;
    }
  }
  return { read: r, total, low, lowRead };
}

/**
 * A file's hunks as the review preview lists them: the most important tier
 * still unread (or, every hunk read, the most important there is), and how
 * many of its hunks are read.
 */
export function fileHunks(hunks: Hunk[], read: ReadonlySet<string>): Map<string, { hunks: Hunk[]; top: Tier; read: number }> {
  const out = new Map<string, { hunks: Hunk[]; top: Tier; read: number }>();
  for (const h of hunks) {
    const f = out.get(h.file) ?? { hunks: [], top: 'mechanical' as Tier, read: 0 };
    f.hunks.push(h);
    if (read.has(h.key)) f.read++;
    out.set(h.file, f);
  }
  const rank = (t: Tier) => TIERS.indexOf(t);
  for (const f of out.values()) {
    const unread = f.hunks.filter((h) => !read.has(h.key));
    f.top = (unread.length ? unread : f.hunks).reduce<Tier>((t, h) => (rank(h.tier) < rank(t) ? h.tier : t), 'mechanical');
  }
  return out;
}

/** Marks kept on a review: the most recent win, so a long-lived PR cannot grow its record without end. */
export const READ_CAP = 2000;
export function withRead(prev: string[] | undefined, keys: string[], read: boolean): string[] {
  const drop = new Set(keys);
  const rest = (prev ?? []).filter((k) => !drop.has(k));
  return (read ? [...rest, ...keys] : rest).slice(-READ_CAP);
}

/**
 * The rows the annotated diff draws: the parsed diff with each hunk headed by
 * a banner, and the hunks that are folded reduced to that banner.
 *
 * A hunk's banner is its own @@ row when it has one; a second change inside
 * one @@ (a widened file is a single @@) gets a banner row put in front of it,
 * with up to three lines of the context before it. A hunk's region runs from
 * its banner to the next banner, @@ or file.
 */
export function bandRows(lines: DiffLine[], hunks: Hunk[], folded: (h: Hunk) => boolean): DiffLine[] {
  const claimed = new Map<number, number>(); // @@ row → hunk
  const inserted = new Map<number, number>(); // insert a banner before this row → hunk
  hunks.forEach((h, i) => {
    let k = h.first - 1;
    while (k >= 0 && lines[k].kind === 'context' && lines[k].file === h.file) k--;
    if (k >= 0 && lines[k].kind === 'hunk' && lines[k].file === h.file && !claimed.has(k)) claimed.set(k, i);
    else inserted.set(Math.max(k + 1, h.first - 3), i);
  });
  // where a region stops, for the folded banner's count
  const regionEnd = (start: number) => {
    let e = start + 1;
    while (e < lines.length && lines[e].kind !== 'file' && lines[e].kind !== 'hunk' && !inserted.has(e)) e++;
    return e;
  };
  const out: DiffLine[] = [];
  let current: number | undefined;
  let hiding = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const ins = inserted.get(i);
    if (ins !== undefined) {
      current = ins;
      hiding = folded(hunks[ins]);
      const end = regionEnd(i);
      out.push({ kind: 'hunk', text: '', file: l.file, band: { hunk: ins, hidden: hiding ? end - i : 0 }, hunk: ins });
    }
    if (l.kind === 'file' || l.kind === 'hunk') {
      current = undefined;
      hiding = false;
      const own = claimed.get(i);
      if (own !== undefined) {
        current = own;
        hiding = folded(hunks[own]);
        const end = regionEnd(i);
        const context = /^@@[^@]*@@\s?(.*)$/.exec(l.text)?.[1]?.trim();
        out.push({ ...l, band: { hunk: own, hidden: hiding ? end - i - 1 : 0, ...(context ? { context } : {}) }, hunk: own });
        continue;
      }
      out.push(l);
      continue;
    }
    if (hiding) continue;
    // git's own bookkeeping: the file's header already names it, and these
    // were three rows per file of nothing to read
    if (l.kind === 'meta' && /^(index [0-9a-f]+\.\.|--- |\+\+\+ )/.test(l.text)) continue;
    out.push(current === undefined ? l : { ...l, hunk: current });
  }
  return out;
}
