/**
 * Unified diff → a flat list of renderable lines that know where they came
 * from.
 *
 * Flat rather than nested (files → hunks → lines) because the view scrolls and
 * anchors: every row needs its file and its **new-side line number** without
 * walking a tree, and the new-side number is the one GitHub's inline comments
 * take — the same number the posting path already sends.
 */
export type DiffLineKind = 'file' | 'hunk' | 'add' | 'del' | 'context' | 'meta';

/**
 * A syntax token class the diff view colours. A span with no `token` is drawn in
 * the default foreground. The set is deliberately small — colour the frame of the
 * code, not every identifier (see the design doc).
 */
export type TokenKind = 'comment' | 'string' | 'keyword' | 'number' | 'type';

/** A run of a line's text sharing one token class. Spans concatenate to the line. */
export interface Span {
  text: string;
  token?: TokenKind;
}

export interface DiffLine {
  kind: DiffLineKind;
  /** the raw text, without the leading +/-/space */
  text: string;
  /** the file this line belongs to (new path, or the old one for a deletion) */
  file: string;
  /** line number in the new file — the anchor a comment attaches to */
  newLine?: number;
  /** line number in the old file, for context when reading a removal */
  oldLine?: number;
  /** syntax spans for the code column; set by highlight.ts, absent = render plain */
  spans?: Span[];
  /**
   * Set on the row that heads a hunk in the annotated diff — its @@ line, or
   * one put in front of a change inside a widened file — which is drawn as the
   * hunk's banner: its tier, why, and whether it is read or folded.
   */
  band?: { hunk: number; hidden: number; context?: string };
  /** the hunk this row belongs to, by index in the view's hunk list */
  hunk?: number;
}

/**
 * Columns a tab is drawn as.
 *
 * Four rather than eight because the diff shares the width with the
 * annotation pane, and eight pushes tab-indented sources (Go, Make) off the
 * pane at the nesting depth where the interesting code lives.
 */
const TAB_WIDTH = 4;

/**
 * Tabs → spaces, on the tab stop.
 *
 * A tab is one character to `String.length` and to Ink's width measurement,
 * and up to eight columns to the terminal that finally draws it. Those three
 * disagreeing is what broke a Go diff: rows were wrapped at the wrong place,
 * truncated early in proportion to their indent, and still drawn wider than
 * the pane they were laid out in — so the code overflowed onto the annotation
 * pane's border and the frame came apart. Expanding here makes one character
 * one column for everything downstream.
 */
export function expandTabs(text: string): string {
  if (!text.includes('\t')) return text;
  let out = '';
  for (const ch of text) {
    out += ch === '\t' ? ' '.repeat(TAB_WIDTH - (out.length % TAB_WIDTH)) : ch;
  }
  return out;
}

const FILE_HEADER = /^diff --git a\/(.+?) b\/(.+)$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parse `git diff` output. Anything unrecognised is kept as `meta` rather than
 * dropped: a diff you cannot fully parse is still a diff worth reading, and
 * silently swallowing lines is how a review misses a file.
 */
export function parseDiff(text: string): DiffLine[] {
  const out: DiffLine[] = [];
  let file = '';
  let newLine = 0;
  let oldLine = 0;
  let inHunk = false;

  const rows = text.split('\n');
  // the final newline yields one empty element; treating it as a blank context
  // line invents a row and advances the counters past the end of the file. A
  // blank line *inside* the body is still honoured below — some diffs arrive
  // with the leading space stripped, and dropping those would misalign every
  // line number after them.
  if (rows.length && rows[rows.length - 1] === '') rows.pop();

  for (const raw of rows) {
    const header = FILE_HEADER.exec(raw);
    if (header) {
      file = header[2] === '/dev/null' ? header[1] : header[2];
      inHunk = false;
      out.push({ kind: 'file', text: file, file });
      continue;
    }
    const hunk = HUNK.exec(raw);
    if (hunk) {
      oldLine = Number.parseInt(hunk[1], 10);
      newLine = Number.parseInt(hunk[3], 10);
      inHunk = true;
      out.push({ kind: 'hunk', text: expandTabs(raw), file });
      continue;
    }
    if (!inHunk) {
      // index/mode/similarity lines, and the +++/--- pair
      if (raw.trim()) out.push({ kind: 'meta', text: expandTabs(raw), file });
      continue;
    }
    // "\ No newline at end of file" belongs to the line before it and moves
    // neither counter
    if (raw.startsWith('\\')) {
      out.push({ kind: 'meta', text: expandTabs(raw), file });
      continue;
    }
    const marker = raw[0];
    const body = raw.slice(1);
    if (marker === '+') {
      out.push({ kind: 'add', text: expandTabs(body), file, newLine });
      newLine++;
    } else if (marker === '-') {
      out.push({ kind: 'del', text: expandTabs(body), file, oldLine });
      oldLine++;
    } else if (marker === ' ' || raw === '') {
      // a truly empty line in the diff body is an unchanged empty line
      out.push({ kind: 'context', text: expandTabs(body), file, newLine, oldLine });
      newLine++;
      oldLine++;
    } else {
      out.push({ kind: 'meta', text: expandTabs(raw), file });
    }
  }
  return out;
}

/** Files touched, in the order they appear — the diff's table of contents. */
export function filesIn(lines: DiffLine[]): string[] {
  return lines.filter((l) => l.kind === 'file').map((l) => l.file);
}

/**
 * Index of anchored comments by `file:line`, so a row lookup is O(1) while
 * scrolling. Anything without both a file and a line has no anchor and is
 * deliberately left out — the view shows those separately rather than
 * pretending they belong to a row.
 */
export function anchorKey(file: string, line: number): string {
  return `${file}:${line}`;
}

/** What the margin shows beside one diff row. */
export interface MarginRow {
  text: string;
  /** a comment the agent would send, a note about what the code does, or filler */
  kind: 'comment' | 'note' | 'empty';
  /** the anchor whose block this row belongs to, so the cursor's block can be highlighted */
  owner?: string;
  severity?: string;
  /** true on the first row of a block — where the severity bar reads */
  head?: boolean;
  /** the block moved off its own line to fit, so it must name the line */
  drifted?: boolean;
  /** the line it is about, for when it has drifted away from it */
  line?: number;
}

/**
 * Lay annotations out beside the code.
 *
 * Alignment is what makes the margin worth having, but it cannot be absolute:
 * two findings a line apart cannot both start at their own row and both be
 * readable, and cutting the first one off mid-sentence is the worst of the
 * three options. So a block starts at its line **or just after the block above
 * it finishes**, whichever is later, and is never truncated for want of room.
 *
 * A block that has moved off its line says which line it belongs to
 * (`drifted`), because that is exactly when you can no longer read it off the
 * row opposite. The block the cursor is in is the exception to all of it: it is
 * the one being read, so it takes as many rows as it needs and may climb *up*
 * the pane to get them.
 */
export interface MarginItem {
  comment?: string;
  note?: string;
  severity?: string;
  key?: string;
  line?: number;
}

/**
 * Several items on one row — a comment and a note on the same line, or two
 * findings the agent anchored together — are laid out one after another as a
 * single stack: the first starts on its line, the rest follow it directly, and
 * they drift (or don't) together. Laid out one per row, the last one written
 * simply replaced the others, and nothing said there had been more.
 */
export function layoutMargin(
  visible: Array<MarginItem | MarginItem[]>,
  width: number,
  wrap: (text: string, width: number) => string[],
  /** a single enormous finding should not push every other one off the screen */
  maxRows = 14,
  /**
   * The block the cursor is in, which is the one being read. It is exempt from
   * the cap and may start higher than its own line, because a cap that saves
   * room for findings you are not reading — by cutting the one you are — has
   * the trade backwards.
   */
  focused?: string,
  /**
   * Rows at the top that something else covers — the file's overview, sticky
   * above the margin. Nothing starts in them: a finding anchored there starts
   * just below instead and, having left its line, names it.
   */
  reserved = 0,
): MarginRow[] {
  const rows: MarginRow[] = visible.map(() => ({ text: '', kind: 'empty' as const }));
  let next = Math.min(reserved, visible.length); // the first row not already spoken for

  for (const [start, entry] of visible.entries()) {
    const stack = (Array.isArray(entry) ? entry : [entry]).filter((item) => item.comment ?? item.note);
    // a stack moves as one: whether its first item had to leave its line is
    // whether the whole stack is somewhere else, and says so once
    let stackDrifted: boolean | undefined;
    for (const item of stack) {
      const body = (item.comment ?? item.note)!;
      const mine = focused !== undefined && item.key === focused;
      // measured unmarked first: whether it needs to move is what decides
      // whether it carries a marker, and the marker costs a line of its own
      const height = wrap(body, Math.max(4, width)).length;
      // the one being read climbs toward its own end of the pane rather than
      // hanging off its line and running out of rows — every line it gains this
      // way is a line that was being thrown away
      const wanted = mine ? Math.max(next, Math.min(start, visible.length - height)) : start;
      const at = Math.max(wanted, next);
      if (at >= visible.length) break; // below the fold; it appears once scrolled
      const drifted = stackDrifted ?? at !== start;
      const first = stackDrifted === undefined;
      stackDrifted = drifted;
      // the marker is wrapped WITH the text, not painted over it: a prefix the
      // wrap width does not know about is a row that overflows and loses its end
      const marked =
        drifted && first && item.line !== undefined ? `${at > start ? '↑' : '↓'}${item.line} ${body}` : body;
      const lines = wrap(marked, Math.max(4, width));
      const room = Math.min(visible.length - at, mine ? visible.length : maxRows);
      const shown = lines.slice(0, room);
      // cut only against the bottom of the pane or the cap — never against the
      // next finding, which is what used to eat the end of a sentence
      if (lines.length > shown.length && shown.length) {
        const last = shown[shown.length - 1];
        shown[shown.length - 1] = `${last.slice(0, Math.max(0, width - 1)).trimEnd()}…`;
      }
      shown.forEach((text, k) => {
        rows[at + k] = {
          text,
          kind: item.comment ? 'comment' : 'note',
          owner: item.key,
          severity: item.severity,
          head: k === 0,
          drifted,
          line: item.line,
        };
      });
      next = at + shown.length;
    }
  }
  return rows;
}

/** One rendered row of the diff: a source line, or a continuation of one. */
export interface VisualRow {
  line: DiffLine;
  text: string;
  /** the row's slice of the line's syntax spans; concatenates to `text` */
  spans: Span[];
  /** false on the wrapped remainder of a long line */
  first: boolean;
}

/**
 * Expand diff lines into the rows actually drawn, wrapping anything too wide.
 *
 * Truncating was losing the end of every long line — exactly where a call's
 * arguments and a condition's tail live — so long lines wrap. Both panes then
 * iterate *these* rows rather than the source lines, which is what keeps the
 * margin aligned: a comment still starts on the row its line starts on, and a
 * line that takes three rows pushes the next annotation down by three.
 */
export function toVisualRows(lines: DiffLine[], width: number): VisualRow[] {
  const w = Math.max(8, width);
  const out: VisualRow[] = [];
  for (const line of lines) {
    // one plain span when nothing highlighted the line, so every row carries a
    // span list and the renderer has one code path
    const spans = line.spans ?? [{ text: line.text }];
    // headers and hunk markers stay one row: they are chrome, not content
    if (line.kind === 'file' || line.kind === 'hunk' || line.kind === 'meta' || line.text.length <= w) {
      out.push({ line, text: line.text, spans, first: true });
      continue;
    }
    // tabs were expanded at parse time, so a character is a column and the wrap
    // offsets below are painted columns — the spans are cut at the same offsets
    for (let i = 0; i < line.text.length; i += w) {
      out.push({ line, text: line.text.slice(i, i + w), spans: sliceSpans(spans, i, i + w), first: i === 0 });
    }
  }
  return out;
}

/**
 * The spans covering `[start, end)` of a line, splitting the spans that straddle
 * either edge. Wrapping has to cut the span list, not re-tokenize the slice: a
 * token split across a wrap boundary keeps its colour on both rows this way,
 * where re-lexing the remainder alone would mis-colour everything after the break.
 */
export function sliceSpans(spans: Span[], start: number, end: number): Span[] {
  const out: Span[] = [];
  let at = 0;
  for (const s of spans) {
    const from = Math.max(start, at);
    const to = Math.min(end, at + s.text.length);
    if (to > from) out.push(s.token ? { text: s.text.slice(from - at, to - at), token: s.token } : { text: s.text.slice(from - at, to - at) });
    at += s.text.length;
    if (at >= end) break;
  }
  return out;
}

/**
 * The meta row that heads a file the change never touched, opened for reading
 * (see codesearch.ts). Written there and recognised here, so the view can tell
 * a file someone changed from one you went to look at.
 */
export const OPENED_MARK = 'colinear: unchanged in this change — opened for reading';

/**
 * What a diff is measured against. `base` is the branch since it left its base
 * — the PR. `since` is only what landed after a point you care about: the
 * review you posted, the comments you handed back. `live` is a task's worktree
 * as it stands, uncommitted work included, while its agent is still writing.
 */
/** `github`: the PR's diff as GitHub has it, for a preview with no checkout to diff in */
export type DiffAgainst = 'base' | 'since' | 'live' | 'github';

/** The meta row heading a file with work not committed yet, in a `live` diff. */
export const UNCOMMITTED_MARK = 'colinear: not committed yet — the agent is still writing this';

/** Files in a live diff with work the agent has not committed. */
export function uncommittedFiles(lines: DiffLine[]): Set<string> {
  return new Set(lines.filter((l) => l.kind === 'meta' && l.text === UNCOMMITTED_MARK).map((l) => l.file));
}

/** Files in the diff only because they were opened from a search, not because they changed. */
export function openedFiles(lines: DiffLine[]): Set<string> {
  return new Set(lines.filter((l) => l.kind === 'meta' && l.text === OPENED_MARK).map((l) => l.file));
}

export interface FileStat {
  file: string;
  added: number;
  removed: number;
}

/**
 * Lines added and removed per changed file, in diff order — the `--numstat`
 * of a diff already in hand. A file opened only to read is not a change and is
 * left out; a widened one counts the same as before, since context is neither.
 */
export function fileStats(lines: DiffLine[]): FileStat[] {
  const opened = openedFiles(lines);
  const out = new Map<string, FileStat>();
  for (const l of lines) {
    if (l.kind === 'file') {
      if (!opened.has(l.file) && !out.has(l.file)) out.set(l.file, { file: l.file, added: 0, removed: 0 });
      continue;
    }
    const s = out.get(l.file);
    if (!s) continue;
    if (l.kind === 'add') s.added++;
    else if (l.kind === 'del') s.removed++;
  }
  return [...out.values()];
}

/** Context git shows around a change by default — and the lines GitHub will take a comment on. */
const DEFAULT_CONTEXT = 3;

/**
 * The new-side lines an inline comment can land on: every added line, and the
 * context within three lines of a change. That is the diff GitHub shows, and a
 * comment anywhere else is refused — which matters once a file has been widened
 * to the whole file, because every line of it then looks just as commentable.
 */
export function postableLines(lines: DiffLine[]): Set<string> {
  const out = new Set<string>();
  const body = lines.filter((l) => l.kind === 'add' || l.kind === 'del' || l.kind === 'context');
  // distance in context lines to the nearest change, walked from both ends
  const dist = new Array<number>(body.length).fill(Infinity);
  for (const order of [body.map((_, i) => i), body.map((_, i) => body.length - 1 - i)]) {
    let since = Infinity;
    let file = '';
    for (const i of order) {
      const l = body[i];
      if (l.file !== file) {
        file = l.file;
        since = Infinity;
      }
      since = l.kind === 'context' ? since + 1 : 0;
      dist[i] = Math.min(dist[i], since);
    }
  }
  body.forEach((l, i) => {
    if (l.newLine !== undefined && dist[i] <= DEFAULT_CONTEXT) out.add(anchorKey(l.file, l.newLine));
  });
  return out;
}
