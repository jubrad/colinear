/**
 * Hunks that belong to one logical change, and the order to read them in.
 *
 * A diff is laid out by file, and a change is not: a function renamed is its
 * declaration in one file and every call to it in five others. Reading it file
 * by file means meeting the calls before the thing they call. So each name a
 * change **declares** — a function, type, class, constant, field or variant it
 * adds, removes or redefines, and a file it adds or deletes — forms a group with
 * every hunk that mentions it; the reviewer can name groups of its own in the
 * `tiers` block. Names the change only *uses*, like library calls, form none.
 *
 * The reading order is then by importance, not by file: the critical hunks,
 * then behaviour, then plumbing, each group kept together and filed under its
 * most important member, and the low-signal rest at the end.
 */
import type { DiffLine } from './diff.js';
import { codeOf, hunksOf, IMPORTANT, TIERS, type Classified, type Hunk, type Tier, type TierCall } from './hunks.js';
import type { ReviewFinding } from './types.js';

export interface HunkGroup {
  /** what ties it together: removes, adds or changes around a name, or the reviewer's call */
  kind: 'removes' | 'adds' | 'changes' | 'reviewer' | 'classifier';
  title: string;
  /** member hunks by key, in diff order */
  keys: string[];
}

const STOP = new Set(
  'self Self super crate true false None Some Ok Err Option Result String Vec Box Arc Rc HashMap BTreeMap BTreeSet HashSet clone into unwrap expect iter collect len map push insert default new from to_string as_ref await async impl where match return const static struct enum trait pub use mod let mut ref for while loop else type dyn move unsafe Debug Clone Default Serialize Deserialize PartialEq Eq Hash derive test assert assert_eq format println tracing debug info warn error config value name result this that with should when then TODO main lib index tests __init__ function export import class interface string number boolean undefined null void Promise Record Array Object JSON console length props state children React useState useEffect useMemo useCallback self cls None True False print isinstance dict list str int float bool'.split(
    ' ',
  ),
);

/** a single plain word shorter than this is usually English or a common type */
const PLAIN_WORD = 14;

/** distinctive enough to tie hunks together: snake or camel case, digits, or simply long */
function distinctive(s: string, module = false): boolean {
  if (s.length < 4 || STOP.has(s) || /^\d/.test(s)) return false;
  if (module) return true;
  if (s.includes('_') || /[A-Z]/.test(s.slice(1)) || /\d/.test(s)) return true;
  return s.length >= PLAIN_WORD;
}

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;
const DECL =
  /\b(fn|struct|enum|trait|mod|type|const|static|union|func|class|protocol|def|interface|function|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
/** a variant on a line of its own: `Name,` `Name(..),` or `Name { .. },` */
const VARIANT = /^\s*([A-Z][A-Za-z0-9_]*)\s*(\(.*\)|\{.*\})?\s*,?\s*$/;
/** a field on a line of its own: `name: Type,` with an optional `pub` */
const FIELD = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:readonly\s+)?([a-z_][A-Za-z0-9_]*)\??\s*:\s*[A-Za-z&(\[][^=]*[,;]?\s*$/;
/** a comment line, in the languages a review meets */
const COMMENT = /^\s*(\/\/|#(?![[!])|\*|\/\*|--)/;

function identifiers(file: string, line: string): string[] {
  if (COMMENT.test(line)) return [];
  // strings stay: a config flag shows up as one
  const code = line.replace(/\s\/\/.*$/, '');
  return (code.match(IDENT) ?? []).filter((s) => s.length >= 4);
}

function declarations(file: string, line: string): Array<{ name: string; module: boolean }> {
  if (COMMENT.test(line)) return [];
  const code = codeOf(file, line);
  const out = [...code.matchAll(DECL)].map((m) => ({ name: m[2], module: m[1] === 'mod' }));
  for (const re of [VARIANT, FIELD]) {
    const m = re.exec(code);
    if (m) out.push({ name: m[1], module: false });
  }
  return out;
}

const MODULE_EXT = /\.(rs|py|go|ts|tsx|js|jsx|mjs|swift|rb|java|kt|scala|ml|ex|hs)$/;

/** the module a source file declares by existing: its stem, or its folder's for a module file */
function fileModule(path: string): string | undefined {
  const name = path.split('/').pop() ?? '';
  if (!MODULE_EXT.test(name)) return undefined;
  const stem = name.replace(/\.[^.]+$/, '');
  if (!['mod', 'index', '__init__'].includes(stem)) return stem;
  const parts = path.split('/');
  return parts[parts.length - 2];
}

const PROSE = /\.(md|markdown|rst|txt|adoc)$/i;
const SKIP = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock)$|\.lock$|(^|\/)(generated|vendor|dist)\//;

/** spelling-insensitive: `ENABLE_FOO`, `enable_foo` and `EnableFoo` are one name */
const normalize = (s: string) => s.toLowerCase().replace(/_/g, '');

/** files the diff adds or deletes outright */
function fileStatus(lines: DiffLine[]): Map<string, 'added' | 'deleted'> {
  const out = new Map<string, 'added' | 'deleted'>();
  for (const l of lines) {
    if (l.kind !== 'meta') continue;
    if (/^new file mode|^--- \/dev\/null/.test(l.text)) out.set(l.file, 'added');
    else if (/^deleted file mode|^\+\+\+ \/dev\/null/.test(l.text)) out.set(l.file, 'deleted');
  }
  return out;
}

/** most groups kept, and how much two may share before they are one */
const MAX_GROUPS = 80;
const OVERLAP = 0.6;

/** The groups around the names a change declares. */
export function symbolGroups(lines: DiffLine[], hunks: Hunk[]): HunkGroup[] {
  const status = fileStatus(lines);
  interface Use {
    removed: Set<number>;
    added: Set<number>;
  }
  const uses = new Map<string, Use>();
  const use = (k: string) => {
    let u = uses.get(k);
    if (!u) uses.set(k, (u = { removed: new Set(), added: new Set() }));
    return u;
  };
  const declared = new Map<string, string>();
  const declaredIn = new Map<string, Set<number>>();
  const modules = new Set<string>();
  const declare = (name: string, module: boolean, i: number) => {
    if (!distinctive(name, module)) return;
    const k = normalize(name);
    if (!declared.has(k)) declared.set(k, name);
    if (!declaredIn.has(k)) declaredIn.set(k, new Set());
    declaredIn.get(k)!.add(i);
  };
  const live: number[] = [];
  hunks.forEach((h, i) => {
    if (SKIP.test(h.file)) return;
    live.push(i);
    const st = status.get(h.file);
    const mod = st ? fileModule(h.file) : undefined;
    if (mod) {
      modules.add(normalize(mod));
      declare(mod, true, i);
      (st === 'deleted' ? use(normalize(mod)).removed : use(normalize(mod)).added).add(i);
    }
    for (let r = h.first; r <= h.last; r++) {
      const l = lines[r];
      if (l.kind !== 'add' && l.kind !== 'del') continue;
      for (const d of declarations(h.file, l.text)) declare(d.name, d.module, i);
      for (const id of identifiers(h.file, l.text)) (l.kind === 'del' ? use(normalize(id)).removed : use(normalize(id)).added).add(i);
    }
  });
  if (live.length < 2) return [];
  // a declared name in up to a third of the hunks still reads as one change
  const cap = Math.max(16, Math.floor(live.length / 3));

  interface Candidate {
    seed: Set<number>;
    keys: Set<string>;
    kind: HunkGroup['kind'];
    symbols: string[];
    members: Set<number>;
    score: number;
  }
  const filesOf = (ms: Iterable<number>) => new Set([...ms].map((m) => hunks[m].file));
  const candidates: Candidate[] = [];
  for (const [key, spelling] of declared) {
    const u = uses.get(key);
    if (!u) continue;
    let members = new Set([...u.removed, ...u.added]);
    // a name mentioned nearly everywhere groups its mentions in code, then only where it is declared
    if (members.size > cap) members = new Set([...members].filter((m) => !PROSE.test(hunks[m].file)));
    if (members.size > cap) members = new Set(declaredIn.get(key) ?? []);
    if (members.size < 2 || members.size > cap) continue;
    const fileCount = filesOf(members).size;
    const kind: HunkGroup['kind'] = !u.added.size ? 'removes' : !u.removed.size ? 'adds' : 'changes';
    // a name edited in place within one file is churn, not a change that cuts across
    if (kind === 'changes' && fileCount < 2) continue;
    if (fileCount < 2 && members.size < 3) continue;
    // a name that appears or disappears everywhere is the clearest unit; one merely mentioned
    // on both sides of many hunks is usually a type passing through
    let score =
      kind === 'changes' ? fileCount * 3 + members.size - Math.max(0, members.size - 12) * 4 : 1000 + fileCount * 3 + members.size;
    // a new or deleted file is listed with its own module before any other group it touches
    if (modules.has(key)) score += 1000;
    candidates.push({ seed: new Set(), keys: new Set([key]), kind, symbols: [spelling], members, score });
  }
  candidates.sort((a, b) => b.score - a.score || a.symbols[0].localeCompare(b.symbols[0]));

  // fold related candidates into the stronger: same kind with one name inside the other
  // (`ENABLE_HALF_JOIN` and `enable_compute_half_join`), or nearly the same hunks
  const kept: Candidate[] = [];
  for (const c of candidates) {
    const ck = [...c.keys][0];
    const into = kept.find((k) => {
      const related =
        k.kind === c.kind &&
        k.kind !== 'changes' &&
        [...k.keys].some((x) => Math.min(x.length, ck.length) >= 6 && (x.includes(ck) || ck.includes(x))) &&
        [...filesOf(c.members)].some((f) => filesOf(k.members).has(f));
      // against the group's seed, not its grown union, so merging does not snowball
      const inter = [...c.members].filter((m) => k.seed.has(m)).length;
      const union = new Set([...k.seed, ...c.members]).size;
      return related || inter / union >= OVERLAP;
    });
    if (into) {
      if (!into.symbols.includes(c.symbols[0])) into.symbols.push(c.symbols[0]);
      for (const m of c.members) into.members.add(m);
      for (const k of c.keys) into.keys.add(k);
      continue;
    }
    kept.push({ ...c, seed: new Set(c.members) });
    if (kept.length >= MAX_GROUPS) break;
  }
  return kept.map((c) => {
    const names = c.symbols.slice(0, 2).join(', ') + (c.symbols.length > 2 ? ` +${c.symbols.length - 2}` : '');
    const verb = c.kind === 'removes' ? 'removes' : c.kind === 'adds' ? 'adds' : 'changes around';
    return { kind: c.kind, title: `${verb} ${names}`, keys: [...c.members].sort((a, b) => a - b).map((m) => hunks[m].key) };
  });
}

/** The reviewer's groups: hunks its `tiers` block gave the same `group`. */
export function reviewerGroups(hunks: Hunk[], calls: TierCall[] = []): HunkGroup[] {
  const titles = [...new Set(calls.map((c) => c.group).filter((g): g is string => Boolean(g)))];
  return titles.flatMap((title) => {
    const mine = calls.filter((c) => c.group === title);
    const keys = hunks
      .filter((h) => mine.some((c) => c.file === h.file && (c.line === undefined || (c.line >= h.from && c.line <= h.to))))
      .map((h) => h.key);
    return keys.length >= 2 ? [{ kind: 'reviewer' as const, title, keys }] : [];
  });
}

export type ReadingItem = { group: HunkGroup; hunks: Hunk[] } | { hunk: Hunk };

export interface ReadingSection {
  /** an important tier, or the low-signal rest together */
  tier: Tier | 'low';
  items: ReadingItem[];
  hunks: Hunk[];
}

const rank = (t: Tier) => TIERS.indexOf(t);

/**
 * The order to read a review in: each important tier in turn, a group listed
 * once under the most important of its members and holding its important
 * members together, then the low-signal hunks in diff order. Groups are the
 * reviewer's first, then the symbols'; a hunk sits in the first that claims it.
 */
export function readingOrder(hunks: Hunk[], groups: HunkGroup[]): ReadingSection[] {
  const byKey = new Map(hunks.map((h) => [h.key, h]));
  const groupOf = new Map<string, number>();
  const placed: Array<{ group: HunkGroup; tier: Tier; hunks: Hunk[] }> = [];
  for (const g of groups) {
    const members = g.keys.map((k) => byKey.get(k)).filter((h): h is Hunk => !!h && !groupOf.has(h.key) && IMPORTANT.has(h.tier));
    if (members.length < 2) continue;
    const tier = members.reduce<Tier>((t, h) => (rank(h.tier) < rank(t) ? h.tier : t), 'plumbing');
    const ordered = [...members].sort((a, b) => rank(a.tier) - rank(b.tier));
    for (const h of members) groupOf.set(h.key, placed.length);
    placed.push({ group: g, tier, hunks: ordered });
  }
  const out: ReadingSection[] = [];
  const emitted = new Set<number>();
  for (const t of TIERS.filter((x) => IMPORTANT.has(x))) {
    const items: ReadingItem[] = [];
    for (const h of hunks.filter((x) => x.tier === t)) {
      const gi = groupOf.get(h.key);
      if (gi === undefined) items.push({ hunk: h });
      else if (placed[gi].tier === t && !emitted.has(gi)) {
        emitted.add(gi);
        items.push({ group: placed[gi].group, hunks: placed[gi].hunks });
      }
    }
    if (items.length) out.push({ tier: t, items, hunks: items.flatMap((i) => ('hunk' in i ? [i.hunk] : i.hunks)) });
  }
  const low = hunks.filter((h) => !IMPORTANT.has(h.tier));
  if (low.length) out.push({ tier: 'low', items: low.map((hunk) => ({ hunk })), hunks: low });
  return out;
}

/** Every hunk in reading order: what `s`, `}` and `{` walk. */
export function readingList(sections: ReadingSection[]): Hunk[] {
  return sections.flatMap((s) => s.hunks);
}

/** The group a hunk is listed under, if any. */
export function listedGroup(sections: ReadingSection[], h: Hunk): { group: HunkGroup; at: number; of: number } | undefined {
  for (const s of sections)
    for (const i of s.items)
      if ('group' in i) {
        const at = i.hunks.findIndex((x) => x.key === h.key);
        if (at !== -1) return { group: i.group, at: at + 1, of: i.hunks.length };
      }
  return undefined;
}

/** Everything the reader needs to walk a diff: the groups, the sections and the flat order. Groups are the reviewer's, then the classifier's, then the names'. */
export function planReading(lines: DiffLine[], hunks: Hunk[], calls: TierCall[] = [], classified?: Array<{ title: string; keys: string[] }>) {
  // the reviewer's first, then the classifier's, then the names': a hunk sits in the first that claims it
  const present = new Set(hunks.map((h) => h.key));
  const quick = (classified ?? [])
    .map((g) => ({ kind: 'classifier' as const, title: g.title, keys: g.keys.filter((k) => present.has(k)) }))
    .filter((g) => g.keys.length >= 2);
  const groups = [...reviewerGroups(hunks, calls), ...quick, ...symbolGroups(lines, hunks)];
  const sections = readingOrder(hunks, groups);
  return { groups, sections, order: readingList(sections) };
}

/**
 * A review's hunks and the order to read them, from every source of tiers:
 * the rules, the classifier's pass, and the full review's own block, in that
 * order of precedence. What the diff, the workspace and :pulls all read.
 */
export function readingFor(lines: DiffLine[], r: { findings?: ReviewFinding[]; tiers?: TierCall[]; classified?: Classified }) {
  const hunks = hunksOf(lines, r.findings, r.tiers, r.classified?.calls);
  return { hunks, ...planReading(lines, hunks, r.tiers, r.classified?.groups) };
}
