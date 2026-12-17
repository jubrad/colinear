import { Box, Text, useInput } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { anchorKey, expandTabs, fileStats, filesIn, layoutMargin, openedFiles, parseDiff, postableLines, toVisualRows, uncommittedFiles, type DiffLine, type MarginItem, type TokenKind, type VisualRow } from '../core/diff.js';
import { stepWord, symbolsOn, wordAt, type CodeHit, type CodeSearchResult, type SearchMode, type Word } from '../core/symbols.js';
import { CodeSearch, type SearchMemo } from './CodeSearch.js';
import { highlightDiff } from '../core/highlight.js';
import type { OtherComment, Review, ReviewFinding, Severity } from '../core/types.js';
import { isFileNote } from '../core/types.js';
import { ChatLog, spinFrame, useAwaitingReply, useFrame } from './ChatLog.js';
import { TextArea, rowsFor } from './TextArea.js';
import { palette, theme } from '../theme.js';
import { useColinear } from './context.js';
import { pickableModels } from '../core/agent.js';
import { modelsFor } from '../core/models.js';
import { KeyMenu } from './KeyMenu.js';
import { Popup, formHeight } from './Popup.js';
import { ReviewOptionsModal } from './ReviewOptionsModal.js';
import { bandRows, IMPORTANT, readProgress, TIER_LABEL, withRead, type Hunk, type Tier } from '../core/hunks.js';
import { listedGroup, readingFor } from '../core/hunkgroups.js';
import { ReadingRowView, readingRows, TIER_COLOR, windowRows } from './ReadingList.js';

const SEVERITY_COLOR: Record<string, string> = palette(() => ({
  blocking: theme.err,
  consider: theme.warn,
  nit: theme.dim,
  praise: theme.ok,
  // a question or a remark: no judgement, so off the severity ramp
  comment: theme.accent,
  // never posted, never a problem: blue keeps it off the severity ramp
  info: theme.annotation,
  // someone else's comment from GitHub: read here, never edited or posted
  other: theme.info,
}));

type Focus = 'diff' | 'compose' | 'chat' | 'read';

/**
 * What a finding can be, in the order you are offered it — and what each one
 * means, because the difference that matters is not severity but whether the
 * author ever sees it.
 */
/**
 * How a block announces itself. Two findings on adjacent lines are two blocks
 * with nothing between them, so the first row of each says what it is — which
 * is both the separator and the severity, for the price of a few characters
 * rather than a whole row nobody has to spare.
 */
const KIND_WORD: Record<string, string> = {
  blocking: 'blocking',
  consider: 'consider',
  nit: 'nit',
  praise: 'praise',
  comment: 'comment',
  info: 'note',
};

/** Rows the PR-wide comment may take before it costs the diff too much. */
const ABOUT_MAX = 3;

/**
 * How long a row spins before it admits nothing is coming. A session that dies
 * writes nothing to the document, so there is no event to wait for — long
 * enough that a slow explanation still lands, short enough that a dead one
 * stops pretending.
 */
const EXPLAIN_TIMEOUT = 5 * 60_000;

/**
 * `letter` picks a kind in the compose pane: the first letter of its severity,
 * except `comment`, which would collide with `consider` and gets `m` instead.
 */
const KINDS: Array<{ severity: Severity; label: string; hint: string; letter: string }> = [
  { severity: 'blocking', label: 'blocking', hint: 'would request changes over it', letter: 'b' },
  { severity: 'consider', label: 'consider', hint: 'worth a second look', letter: 'c' },
  { severity: 'nit', label: 'nit', hint: 'optional polish', letter: 'n' },
  { severity: 'praise', label: 'praise', hint: 'worth saying out loud', letter: 'p' },
  { severity: 'comment', label: 'comment', hint: 'a question or a note — posted with no label', letter: 'm' },
  { severity: 'info', label: 'annotation', hint: 'explains the code — never posted', letter: 'i' },
];

/**
 * The review, read the way it was written: the diff on the left, and beside
 * each line what the agent had to say about it.
 *
 * A review document read end to end tells you the findings in the agent's
 * order; this tells you them in the *code's* order, which is the order you
 * check them in. The right pane is editable because the agent's comment is a
 * draft of yours — edits rewrite the document's fence, so what you send and
 * what the agent sees never diverge.
 */
export function AnnotatedDiff(props: {
  review: Review;
  diff?: string;
  width: number;
  height: number;
  busy: boolean;
  onSend: (text: string) => void;
  onEditFinding: (
    file: string,
    line: number,
    comment: string,
    severity?: Severity,
    startLine?: number,
    by?: 'you' | 'agent',
    /** which finding on `line` (see upsertFinding); -1 adds one beside them */
    nth?: number,
  ) => void;
  /**
   * Where findings get posted under the operator's signoff — :reviews. With it,
   * the compose pane says who wrote a comment and `s` on the level row flips
   * it, which decides whether the signoff goes on it. Absent (:diff, where
   * nothing is posted) the question does not come up.
   */
  signing?: { signoff?: string; scope: 'all' | 'body' };
  /**
   * Ask an agent about a range of lines; the answer lands as a finding there.
   * No opts is `a` (what does this do?); opts is `c` — a model and a request.
   */
  onExplain?: (
    file: string,
    startLine: number,
    endLine: number,
    opts?: { model?: string; instructions?: string },
  ) => void;
  /**
   * Files widened to the whole file, or opened though the change does not
   * touch them; `onExpand` asks for the diff again with a new list. Absent,
   * `x` and jumping to a search hit outside the diff do nothing.
   */
  expanded?: string[];
  onExpand?: (files: string[]) => void;
  /** search the checkout behind this diff — `/` text, `*` call sites */
  onSearch?: (mode: SearchMode, query: string) => Promise<CodeSearchResult>;
  /** open on this line rather than the top — enter on a finding in the review list's preview */
  startAt?: { file: string; line: number };
  onPost: () => void;
  /** run an agent over this diff; absent where the review already has one */
  onReview?: () => void;
  /**
   * `L`, the same as `r l` from the workspace: review the PR locally and send
   * the findings to the agent that wrote it. `ask` is the question to confirm
   * with `y` first (confirmMenuActions); without one it runs at once.
   */
  toAuthor?: { ask?: string; run: () => void };
  /** a line of status beside the PR in the header: where a hand-off to its author stands */
  note?: { text: string; color: string };
  /**
   * Why nothing can be written here, when nothing can: a diff still being
   * written under you, whose lines would move before a comment on them landed.
   * The keys that write say this instead of doing it.
   */
  readOnly?: string;
  /**
   * What this diff is measured against, and `w` to measure it against the next
   * thing — the whole branch, only what came after your comments, the live
   * worktree. Absent where there is only one answer.
   */
  compare?: { label: string; next: string; onNext: () => void };
  /** what an empty diff means here, when it is not "nothing fetched" */
  emptyText?: string;
  /**
   * The hunks you have read changed: the whole list, by content key, to keep
   * on the review. Absent, read marks last as long as the view.
   */
  onRead?: (keys: string[]) => void;
  onClose: () => void;
}) {
  const { review, diff, width, height, busy, onSend, onEditFinding, onExplain, onPost, onReview, onClose, signing, onExpand, onSearch, toAuthor, note } = props;
  /** `L` waiting on its `y` */
  const [askingAuthor, setAskingAuthor] = useState<string | null>(null);
  const { readOnly, compare } = props;
  const expanded = props.expanded ?? [];
  const { fullScreen, setFullScreen, cfg, toast } = useColinear();
  // the annotated diff wants the room: claim the whole terminal while it is open,
  // and give it back on the way out. `f` toggles the header back if you want it.
  useEffect(() => {
    setFullScreen(true);
    return () => setFullScreen(false);
  }, [setFullScreen]);

  const [cursor, setCursor] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [focus, setFocus] = useState<Focus>('diff');
  const [draft, setDraft] = useState('');
  const [kindIdx, setKindIdx] = useState(1);
  /** in the compose pane, which half has the keyboard — the level row or the text */
  const [composeFocus, setComposeFocus] = useState<'kind' | 'text'>('text');
  /** who the comment being written is by — the agent's stay its own until flipped with `s` */
  const [by, setBy] = useState<'you' | 'agent'>('you');
  /** the kind being written, read live off the selector */
  const editAs: Severity = KINDS[kindIdx].severity;
  /** where a visual selection started, in diff rows; null when not selecting */
  const [markRow, setMarkRow] = useState<number | null>(null);
  /**
   * Ranges we have asked the agent to explain and are still waiting on. `was`
   * is what the margin said when we asked, which is how we know the answer has
   * landed: the text at that anchor changed.
   */
  const [pending, setPending] = useState<
    Array<{ file: string; start: number; end: number; was?: string; since: number; custom?: boolean }>
  >([]);
  /** the `c` popup is open over these lines */
  const [asking, setAsking] = useState<{ file: string; start: number; end: number } | null>(null);
  const [chat, setChat] = useState('');
  /**
   * Which of the findings on the cursor's line is the one in hand — read by
   * enter, edited by e, dropped by d. Tied to the row it was chosen on, so
   * moving the cursor starts again from the first.
   */
  const [pick, setPick] = useState<{ row: number; idx: number }>({ row: -1, idx: 0 });
  /** what the compose pane writes: a finding by its line and place on it, or a new one (nth -1) */
  const [writing, setWriting] = useState<{ file: string; line: number; startLine?: number; nth: number } | null>(null);
  // the explain spinner's own clock: the app's is stopped unless a task runs
  const frame = useFrame(pending.length > 0);
  /** how far into a finding being read in full we have scrolled */
  const [readScroll, setReadScroll] = useState(0);
  /** the search popup: `/` (text) or `*` (call sites of a symbol on this line) */
  const [searching, setSearching] = useState<{ mode: SearchMode; symbols?: string[]; start?: string } | null>(null);
  /**
   * The word cursor's column on the line, once j/l has put it on one; null
   * until then. A column rather than a word, so i/k carry it down the code
   * the way an editor does: each line lights whichever word sits under it.
   */
  const [col, setCol] = useState<number | null>(null);
  /** the last search and where in it you were, so `/` + enter goes back to it */
  const [searchMemo, setSearchMemo] = useState<SearchMemo | undefined>();
  /**
   * Where the cursor should land once the diff that has it arrives — a search
   * hit in a file being widened or opened, or the line you were on when `x`
   * changed what is around it. `from` is the diff it was asked against: until
   * that changes, a line not found is a line not here *yet*. `offset` keeps the
   * row where it was on screen.
   */
  const [jumpTo, setJumpTo] = useState<{ file: string; line: number; from?: string; offset?: number } | null>(
    props.startAt ?? null,
  );

  // parse then highlight, both keyed on the diff so tokenizing runs once per
  // diff and never in the frame loop (the app re-renders on a clock)
  const parsed = useMemo(() => (diff ? highlightDiff(parseDiff(diff)) : []), [diff]);
  // the gutter this pane spends before the code: marker, line number, sign
  const codeWidth = Math.max(8, Math.floor(width * 0.62) - 11);
  /** what is actually drawn — long lines wrap, so a row is not always a line */
  /**
   * The hunks, each with its tier, and which of them you have read. Read marks
   * are kept here as well as on the review, so a press shows at once rather
   * than after the daemon's echo.
   */
  // the rules, the classifier's pass and the review's own tiers, with the order to read them in
  const reading = useMemo(() => readingFor(parsed, review), [parsed, review.findings, review.tiers, review.classified]);
  const hunks = reading.hunks;
  /** the order to read them in: by importance, related hunks together, low signal last */
  const plan = reading;
  const [readList, setReadList] = useState<string[]>(review.readHunks ?? []);
  useEffect(() => setReadList(review.readHunks ?? []), [review.readHunks]);
  const read = useMemo(() => new Set(readList), [readList]);
  /** folds you opened or closed by hand; the rest fold when read or low signal */
  const [folds, setFolds] = useState<Map<string, boolean>>(() => new Map());
  const expandedKey = expanded.join('\n');
  /** a widened file is one you asked to see whole, so nothing in it folds on its own */
  const isFolded = useCallback(
    (h: Hunk) => folds.get(h.key) ?? (!expanded.includes(h.file) && (read.has(h.key) || !IMPORTANT.has(h.tier))),
    [folds, read, expandedKey],
  );
  const display = useMemo(() => bandRows(parsed, hunks, isFolded), [parsed, hunks, isFolded]);
  const lines = useMemo(() => toVisualRows(display, codeWidth), [display, codeWidth]);
  const progress = useMemo(() => readProgress(hunks, read), [hunks, read]);
  /** each file's line counts, for its header */
  const stats = useMemo(() => new Map(fileStats(parsed).map((f) => [f.file, f])), [parsed]);
  /** land the cursor on this hunk's banner once the rows that have it are drawn */
  const [landOn, setLandOn] = useState<string | null>(null);
  /** files changed, in diff order — the tabs across the top */
  const files = useMemo(() => filesIn(parsed), [parsed]);
  /** files here only because a search hit opened them */
  const opened = useMemo(() => openedFiles(parsed), [parsed]);
  /** files with work the agent has not committed yet — a live diff only */
  const uncommitted = useMemo(() => uncommittedFiles(parsed), [parsed]);
  /** is this file part of the change, rather than one opened to read */
  const inChange = useCallback((file: string) => files.includes(file) && !opened.has(file), [files, opened]);
  /** the lines GitHub takes an inline comment on — not every line of a widened file */
  const postable = useMemo(() => postableLines(parsed), [parsed]);

  /**
   * Each finding's identity on screen, and its place among the findings
   * anchored on the same line — which is how an edit names it, since a line
   * can carry a comment and a note, or two of the agent's.
   */
  const { ids, slots } = useMemo(() => {
    const ids = new Map<ReviewFinding, string>();
    const slots = new Map<ReviewFinding, number>();
    const count = new Map<string, number>();
    (review.findings ?? []).forEach((f, i) => {
      ids.set(f, `f${i}`);
      if (!f.file || typeof f.line !== 'number') return;
      const key = anchorKey(f.file, f.line);
      const n = count.get(key) ?? 0;
      slots.set(f, n);
      count.set(key, n + 1);
    });
    return { ids, slots };
  }, [review.findings]);

  /**
   * file:line → everything on that line: what is anchored there and every
   * block that covers it. A list, not one finding: it used to be a map of one,
   * so a note added to a commented line, or a range overlapping another,
   * silently replaced what was there on screen. Comments come before notes.
   */
  const byLine = useMemo(() => {
    const map = new Map<string, ReviewFinding[]>();
    for (const f of review.findings ?? []) {
      if (!f.file || typeof f.line !== 'number') continue;
      // a block is marked on every line it covers, so the diff shows its
      // extent; the text still hangs off the anchor row alone
      const from = f.startLine && f.startLine < f.line ? f.startLine : f.line;
      for (let n = from; n <= f.line; n++) {
        const key = anchorKey(f.file, n);
        map.set(key, [...(map.get(key) ?? []), f]);
      }
    }
    for (const list of map.values()) list.sort((a, b) => Number(a.severity === 'info') - Number(b.severity === 'info'));
    return map;
  }, [review.findings]);
  /** others' inline comments by file:line — GitHub's, drawn beside the code and never posted */
  const othersByLine = useMemo(() => {
    const map = new Map<string, OtherComment[]>();
    for (const o of review.others ?? []) {
      if (o.kind !== 'inline' || !o.file || typeof o.line !== 'number') continue;
      const key = anchorKey(o.file, o.line);
      map.set(key, [...(map.get(key) ?? []), o]);
    }
    return map;
  }, [review.others]);
  const othersAt = (file: string, line: number) => othersByLine.get(anchorKey(file, line)) ?? [];
  /** the findings whose text hangs off this line — the margin's stack for its row */
  const anchoredAt = (file: string, line: number) => (byLine.get(anchorKey(file, line)) ?? []).filter((f) => f.line === line);
  /** what is anchored on a line, as text — an explanation has landed when this changes */
  const stampAt = (file: string, line: number) =>
    anchoredAt(file, line)
      .map((f) => `${f.severity}:${f.comment}`)
      .join('\n');

  // the answer landed where we asked: stop spinning. Keyed on the findings the
  // store pushes back, so a row goes from spinner to text in one frame.
  useEffect(() => {
    setPending((p) => p.filter((r) => stampAt(r.file, r.end) === r.was));
  }, [byLine]);

  /** the first line in a hunk (or just around it) that has a finding, if any */
  const findingIn = (h: Hunk | undefined): number | undefined => {
    if (!h) return undefined;
    const at = (review.findings ?? [])
      .filter((f) => f.file === h.file && typeof f.line === 'number' && f.line >= h.from - 3 && f.line <= h.to + 3)
      .map((f) => f.line!);
    return at.length ? Math.min(...at) : undefined;
  };
  const annotatedRows = useMemo(
    () =>
      lines.reduce<number[]>((acc, row, i) => {
        // only the first row of a wrapped line: n/N should land on the line,
        // not walk its continuations
        // a folded hunk with something in it is a stop too: n opens it
        if (row.line.band?.hidden && findingIn(hunks[row.line.band.hunk]) !== undefined) acc.push(i);
        if (!row.first || row.line.newLine === undefined) return acc;
        if (byLine.has(anchorKey(row.line.file, row.line.newLine))) acc.push(i);
        return acc;
      }, []),
    [lines, byLine, hunks],
  );

  const chatTurns = review.chat ?? [];
  const reply = useAwaitingReply(chatTurns, busy);
  /**
   * The conversation's pane: a few rows while you read the diff — enough for
   * the start of an answer and the line saying more is there — and half the
   * screen once tab puts you in it, because reading the reply is why you went.
   */
  const chatRows = focus === 'chat' ? Math.max(8, Math.floor(height / 2)) : 7;
  /** the input grows with what you type, out of the conversation's rows */
  const inputRows = focus === 'chat' ? rowsFor(chat, width - 6) : 1;
  /** findings with no anchor: the lead, and anything about the PR as a whole */
  const unanchored = (review.findings ?? []).filter((f) => (!f.file || typeof f.line !== 'number') && !isFileNote(f));
  /** what the title counts as comments: everything but the files' overviews, which it counts apart */
  const commentCount = (review.findings ?? []).filter((f) => !isFileNote(f)).length;
  /** each file's overview, by path — the last one written wins */
  const fileNotes = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of review.findings ?? []) if (isFileNote(f) && f.comment.trim()) map.set(f.file!, f.comment.trim());
    return map;
  }, [review.findings]);
  /**
   * The PR-wide comments, wrapped rather than cut at the right edge — the lead
   * is usually the sentence saying whether the whole thing is sound, so losing
   * its second half loses the point. Capped: these rows come out of the diff's,
   * and three lines is a paragraph. The document has the rest.
   */
  const aboutLines = useMemo(() => {
    if (!unanchored.length) return [];
    const text = unanchored.map((f) => f.comment.trim()).join(' · ');
    const wrapped = wrapText(text, Math.max(20, width - 15));
    if (wrapped.length <= ABOUT_MAX) return wrapped;
    const shown = wrapped.slice(0, ABOUT_MAX);
    shown[ABOUT_MAX - 1] = `${shown[ABOUT_MAX - 1].trimEnd()}…`;
    return shown;
  }, [unanchored, width]);
  // the panes get what is left: one row per line the PR-wide comment takes
  // the behind-the-head notice is a row like any other: taking it out of the
  // pane here is what stops it pushing the last diff line off the bottom
  // Both shas are known: the poll records where the pull request is, and the
  // review records what it was read at. They are only comparable when both are
  // present, which excludes a task's own diff — it has no upstream head to move.
  const behind = Boolean(review.headSha && review.reviewedSha && review.headSha !== review.reviewedSha);
  // the file-tab strip is a row like the title and footer: subtract it here, or
  // the panes overflow by one and Ink paints the overflow over the title
  // (DESIGN.md rendering gotchas)
  const paneHeight = Math.max(
    4,
    height - chatRows - 2 - Math.max(1, aboutLines.length) - (behind ? 1 : 0) - (files.length ? 1 : 0),
  );
  const diffWidth = Math.max(30, Math.floor(width * 0.62));
  const noteWidth = width - diffWidth - 3;
  // What a margin row has left for words: the pane's border and padding (4),
  // then the severity bar and its space (2). Wrapping to anything wider makes
  // every line overflow by exactly that much and lose its tail to truncation —
  // which reads as the text being mangled rather than the column being narrow.
  const marginText = Math.max(8, noteWidth - 6);

  useEffect(() => {
    // keep the cursor on screen, following it rather than snapping to it. The
    // pane draws two rows fewer than its height — its border — and following to
    // the height let the cursor walk two rows off the bottom before it scrolled
    const shown = Math.max(1, paneHeight - 2);
    if (cursor < scroll) setScroll(cursor);
    else if (cursor >= scroll + shown) setScroll(cursor - shown + 1);
  }, [cursor, paneHeight]);

  /** the row a line starts on, or -1 when it is not in the diff */
  const rowOf = (file: string, line: number) =>
    lines.findIndex((r) => r.first && r.line.file === file && r.line.newLine === line);
  /** the closest row to a line in the same file — where a jump lands when the line itself is not shown */
  const nearestRow = (file: string, line: number) => {
    let best = -1;
    let gap = Infinity;
    lines.forEach((r, i) => {
      if (r.line.file !== file) return;
      const d = r.first && r.line.newLine !== undefined ? Math.abs(r.line.newLine - line) : Infinity;
      if (best === -1 || d < gap) {
        best = i;
        gap = d;
      }
    });
    return best;
  };

  useEffect(() => {
    if (!jumpTo) return;
    // the diff this is waiting on has not come back yet. Resolving against the
    // old one is wrong even when the line is in it: the row index found there
    // points somewhere else once the wider diff replaces it
    if (jumpTo.from !== undefined && diff === jumpTo.from) return;
    // nothing to land in yet: opened at a finding before its diff arrived
    if (!lines.length) return;
    // a line folded away is opened first; this runs again once it is drawn
    const hidden = hunks.find((h) => h.file === jumpTo.file && jumpTo.line >= h.from - 3 && jumpTo.line <= h.to + 3 && isFolded(h));
    if (hidden) return setFolds((f) => new Map(f).set(hidden.key, false));
    const exact = rowOf(jumpTo.file, jumpTo.line);
    setJumpTo(null);
    const row = exact !== -1 ? exact : nearestRow(jumpTo.file, jumpTo.line);
    if (row === -1) return setCursor((c) => Math.min(c, Math.max(0, lines.length - 1)));
    setCursor(row);
    setScroll(Math.max(0, row - (jumpTo.offset ?? Math.floor(paneHeight / 3))));
  }, [lines, jumpTo]);

  /**
   * The line the cursor is on, kept across a new diff arriving. A live diff is
   * re-read every few seconds and a switch of what it is measured against
   * replaces it whole; either way the row index points somewhere else after,
   * so the cursor follows the line rather than the index. Only updated when the
   * cursor moves, so it always names a line in the diff the cursor moved in.
   */
  const held = useRef<{ file: string; line: number; text: string; offset: number } | undefined>(undefined);
  useEffect(() => {
    const l = lines[cursor]?.line;
    if (l?.newLine !== undefined) held.current = { file: l.file, line: l.newLine, text: l.text, offset: cursor - scroll };
  }, [cursor, scroll]);
  const lastDiff = useRef(diff);
  useEffect(() => {
    const had = lastDiff.current;
    lastDiff.current = diff;
    // the first diff, or one a jump is already waiting on (x, a search hit)
    if (had === undefined || had === diff || jumpTo || !held.current) return;
    const { file, line, text, offset } = held.current;
    // By its text first: an agent writing above the cursor renumbers every line
    // below, and following the number would walk the cursor onto a neighbour.
    // The nearest match wins, so a repeated line (a lone brace) stays local.
    let best: number | undefined;
    for (const r of lines) {
      const n = r.line.newLine;
      if (!r.first || n === undefined || r.line.file !== file || r.line.text !== text) continue;
      if (best === undefined || Math.abs(n - line) < Math.abs(best - line)) best = n;
    }
    setJumpTo({ file, line: best ?? line, offset });
  }, [diff]);

  useEffect(() => {
    if (!landOn) return;
    const row = lines.findIndex((r) => r.line.band && hunks[r.line.band.hunk]?.key === landOn);
    setLandOn(null);
    if (row === -1) return;
    setCursor(row);
    // the banner a row from the top: the hunk below it is what you came for
    setScroll(Math.max(0, row - 1));
  }, [lines, landOn]);

  /**
   * The next hunk to read from `from` (a hunk index) going `dir`, wrapping: an
   * unread important one first, then anything unread.
   */
  const nextUnread = (from: number, dir: 1 | -1, done: ReadonlySet<string> = read): Hunk | undefined => {
    // `from` is a hunk index; the walk is in reading order, not diff order
    const list = plan.order;
    const n = list.length;
    if (!n) return undefined;
    const at = from >= 0 && from < hunks.length ? list.indexOf(hunks[from]) : dir === 1 ? -1 : n;
    const order = Array.from({ length: n }, (_, k) => list[(((at + dir * (k + 1)) % n) + n) % n]);
    return order.find((h) => IMPORTANT.has(h.tier) && !done.has(h.key)) ?? order.find((h) => !done.has(h.key));
  };

  // open on the first thing worth reading, not on the top of the diff: on a
  // big PR the top is as likely to be a lockfile as anything. Once, when the
  // hunks first arrive; a finding asked for (startAt) wins
  const landed = useRef(false);
  useEffect(() => {
    if (landed.current || !hunks.length) return;
    landed.current = true;
    if (props.startAt) return;
    const first = nextUnread(-1, 1);
    if (first) setLandOn(first.key);
  }, [hunks]);

  // a file closed with `x` takes its rows with it
  useEffect(() => {
    if (!jumpTo && cursor > lines.length - 1) setCursor(Math.max(0, lines.length - 1));
  }, [lines.length]);

  const current = lines[cursor]?.line;
  /** the word the cursor is on, when j/l have put it on one and this is a line of code */
  const word = col !== null && current && CODE_KINDS.includes(current.kind) ? wordAt(lines[cursor].text, col) : undefined;
  // the changed file the cursor is in, and its place in the tab strip
  const fileIdx = current ? Math.max(0, files.indexOf(current.file)) : 0;
  const anchor =
    current?.newLine !== undefined ? { file: current.file, line: current.newLine } : undefined;
  /**
   * Everything on the cursor's line, and which of it is in hand: what is
   * anchored here first, in the order the margin draws it, then any block from
   * further down that covers this line.
   */
  const stack = useMemo(() => {
    if (!anchor) return [];
    const all = byLine.get(anchorKey(anchor.file, anchor.line)) ?? [];
    return [...all.filter((f) => f.line === anchor.line), ...all.filter((f) => f.line !== anchor.line)];
  }, [byLine, anchor?.file, anchor?.line]);
  const pickIdx = pick.row === cursor ? Math.min(pick.idx, Math.max(0, stack.length - 1)) : 0;
  const finding: ReviewFinding | undefined = stack[pickIdx];
  /**
   * The block in hand — which is not the cursor's own line when the finding
   * covers a range. This is what gets read in full and what stays undimmed, so
   * it has to survive standing anywhere inside it.
   */
  const focusedKey = finding ? ids.get(finding) : undefined;

  /**
   * The finding under the cursor, wrapped for the reading pane. Computed here
   * rather than in the render because the keys that scroll it need to know how
   * far there is to go — a reader that scrolls past the end is worse than one
   * that does not scroll.
   */
  const readLines = useMemo(
    () => (finding ? wrapText(finding.comment, Math.max(8, noteWidth - 4)) : []),
    [finding?.comment, noteWidth],
  );
  const readRows = Math.max(1, paneHeight - 5);

  const visibleRows = Math.max(1, paneHeight - 2);
  const visible = lines.slice(scroll, scroll + visibleRows);
  /**
   * The overview of the file the cursor is in, wrapped for the box it sits in
   * at the top of the margin: the pane's inner width less the box's own
   * border. Shown whole: it is the one note about the file, and a cap of four
   * lines cut off the end of most of them mid-sentence. Only one longer than
   * half the margin is cut, so the findings keep room beneath it.
   */
  const overview = useMemo(() => {
    const text = current ? fileNotes.get(current.file) : undefined;
    if (!text) return [];
    const cap = Math.floor(visibleRows / 2);
    if (cap < 1) return [];
    const wrapped = wrapText(text, Math.max(4, noteWidth - 8));
    if (wrapped.length <= cap) return wrapped;
    const shown = wrapped.slice(0, cap);
    shown[cap - 1] = `${shown[cap - 1].slice(0, Math.max(0, noteWidth - 9)).trimEnd()}…`;
    return shown;
  }, [current?.file, fileNotes, noteWidth, visibleRows]);
  /** the margin rows the overview's box covers: its lines and its border */
  const overviewRows = overview.length ? overview.length + 2 : 0;
  /** the right column, row-for-row with the diff on the left */
  const margin = useMemo(() => {
    // Lay out over the pane's rows rather than only the diff's: a comment
    // anchored near the end of a short file would otherwise be cut off with
    // blank screen underneath it, having no more code rows to flow into.
    const rowCount = Math.max(visible.length, visibleRows);
    const annotated = Array.from({ length: rowCount }, (_, i) => visible[i]).map((row): MarginItem[] => {
      // a continuation carries no annotation of its own: the block already
      // started on the row above, and starting it again would double it
      if (!row?.first || row.line.newLine === undefined) return [];
      // only what is anchored on this row opens text here: a block's middle
      // lines map to it too, and drawing it there would draw it five times
      const here = anchoredAt(row.line.file, row.line.newLine);
      const items: MarginItem[] = here.map((f, k) => {
        const info = f.severity === 'info';
        // a stack says how big it is on every item, so the second one never
        // reads as a continuation of the first
        const count = here.length > 1 ? `${k + 1}/${here.length} ` : '';
        const label = `${count}${KIND_WORD[f.severity ?? 'consider'] ?? 'comment'}${signing && f.by === 'you' ? ' (you)' : ''} · `;
        return {
          key: ids.get(f),
          comment: info ? undefined : `${label}${f.comment}`,
          note: info ? `${label}${f.comment}` : undefined,
          severity: f.severity,
          line: row.line.newLine,
        };
      });
      // what other reviewers said on this line, after colinear's own: read-only
      for (const o of othersAt(row.line.file, row.line.newLine)) {
        items.push({
          comment: `@${o.author}${o.bot ? ' (bot)' : ''} · ${o.body.trim().replace(/\s+/g, ' ')}`,
          severity: 'other',
          line: row.line.newLine,
        });
      }
      // an explanation is on its way and what is written here is still what
      // was written when we asked: say so beneath it, where the answer will
      // land. A session that dies leaves the row saying so rather than
      // spinning for the rest of the day.
      const asked = pending.find((r) => r.file === row.line.file && r.end === row.line.newLine);
      if (asked && stampAt(asked.file, asked.end) === asked.was) {
        items.push({
          note:
            Date.now() - asked.since > EXPLAIN_TIMEOUT
              ? asked.custom
                ? 'no answer came back — see :logs'
                : 'no explanation came back — see :logs'
              : `${spinFrame(frame)} ${asked.custom ? 'asking about' : 'explaining'} these lines…`,
          severity: 'info',
          line: row.line.newLine,
        });
      }
      return items;
    });
    return layoutMargin(annotated, marginText, wrapText, 14, focusedKey, overviewRows);
  }, [visible, visibleRows, byLine, othersByLine, ids, signing, marginText, pending, frame, focusedKey, overviewRows]);

  /**
   * The lines a comment would land on: just the cursor's, or the block marked
   * with `v`. The anchor is always the LAST line, because that is what GitHub
   * takes and what the margin hangs the block from.
   */
  const selection = useMemo(() => {
    if (!anchor) return undefined;
    const other = markRow === null ? undefined : lines[markRow]?.line;
    if (!other || other.file !== anchor.file || other.newLine === undefined) {
      return { file: anchor.file, start: anchor.line, end: anchor.line };
    }
    return {
      file: anchor.file,
      start: Math.min(other.newLine, anchor.line),
      end: Math.max(other.newLine, anchor.line),
    };
  }, [anchor?.file, anchor?.line, markRow, lines]);

  // start at the top of the diff; n/N walk what the agent flagged from there
  /** cursor to the first row of the next/previous changed file — the tab hop */
  const hopFile = (dir: 1 | -1) => {
    if (!files.length || !current) return;
    const idx = files.indexOf(current.file);
    const next = Math.min(files.length - 1, Math.max(0, idx + dir));
    if (next === idx) return;
    const row = lines.findIndex((r) => r.line.file === files[next]);
    if (row !== -1) setCursor(row);
  };

  const jump = (dir: 1 | -1) => {
    // a line with more than one on it is walked item by item before moving on
    if (dir === 1 && pickIdx < stack.length - 1) return setPick({ row: cursor, idx: pickIdx + 1 });
    if (dir === -1 && pickIdx > 0) return setPick({ row: cursor, idx: pickIdx - 1 });
    if (!annotatedRows.length) return;
    const next =
      dir === 1
        ? annotatedRows.find((i) => i > cursor) ?? annotatedRows[0]
        : [...annotatedRows].reverse().find((i) => i < cursor) ?? annotatedRows.at(-1)!;
    const band = lines[next]?.line.band;
    if (band?.hidden) {
      // a folded hunk: open it and land on what it was hiding
      const h = hunks[band.hunk];
      const line = findingIn(h);
      setFolds((f) => new Map(f).set(h.key, false));
      if (line !== undefined) setJumpTo({ file: h.file, line });
      return;
    }
    setCursor(next);
    // arriving backwards lands on the last of the line's stack, so N retraces n
    const there = lines[next]?.line;
    const size = there?.newLine !== undefined ? (byLine.get(anchorKey(there.file, there.newLine))?.length ?? 0) : 0;
    setPick({ row: next, idx: dir === 1 ? 0 : Math.max(0, size - 1) });
  };

  /**
   * Open the compose pane on a finding that exists, or on a new one at the
   * cursor (or the marked block). Which it is decides what saving writes: an
   * existing finding is named by its line and place on it, so editing the note
   * on a commented line edits the note, and a new one is added beside whatever
   * is there instead of replacing it.
   */
  const compose = (existing: ReviewFinding | undefined, as?: Severity) => {
    if (!anchor) return;
    if (existing?.file && typeof existing.line === 'number') {
      setWriting({ file: existing.file, line: existing.line, startLine: existing.startLine, nth: slots.get(existing) ?? 0 });
      setDraft(existing.comment);
      const kind = KINDS.findIndex((k) => k.severity === existing.severity);
      setKindIdx(kind === -1 ? 1 : kind);
      setBy(authorOf(existing));
    } else {
      const at = selection ?? { file: anchor.file, start: anchor.line, end: anchor.line };
      setWriting({ file: at.file, line: at.end, startLine: at.end > at.start ? at.start : undefined, nth: -1 });
      setDraft('');
      // off the diff GitHub shows, only an annotation can stay where it is put
      const offDiff = Boolean(signing) && !postable.has(anchorKey(at.file, at.end));
      const kind = KINDS.findIndex((k) => k.severity === (as ?? (offDiff ? 'info' : 'consider')));
      setKindIdx(kind === -1 ? 1 : kind);
      setBy('you');
    }
    setComposeFocus('text');
    setFocus('compose');
  };

  /** hand a range to the agent, and hold its row until the answer lands */
  const ask = (at: { file: string; start: number; end: number }, opts?: { model?: string; instructions?: string }) => {
    onExplain?.(at.file, at.start, at.end, opts);
    const was = stampAt(at.file, at.end);
    setPending((p) => [
      ...p.filter((r) => !(r.file === at.file && r.end === at.end)),
      { ...at, was, since: Date.now(), custom: Boolean(opts) },
    ]);
    setMarkRow(null);
  };

  /** go to a search hit — widening or opening its file first if the line is not in the diff */
  const goToHit = (hit: CodeHit, memo: SearchMemo) => {
    setSearchMemo(memo);
    setSearching(null);
    const row = rowOf(hit.file, hit.line);
    if (row !== -1) return setJumpTo({ file: hit.file, line: hit.line });
    if (onExpand && !expanded.includes(hit.file)) {
      setJumpTo({ file: hit.file, line: hit.line, from: diff });
      onExpand([...expanded, hit.file]);
      return;
    }
    setJumpTo({ file: hit.file, line: hit.line });
  };

  /**
   * `x`: the whole of the cursor's file, or back to the diff alone. A file
   * opened from a search closes. The cursor stays on its line, at the same
   * height on screen, so what you were reading is still under your eye.
   */
  /**
   * What a file's tab says about its hunks: ✓ when every one is read, ! while
   * a critical one is not, nothing otherwise. One column either way, so the
   * strip's windowing counts it.
   */
  const tabMark = (file: string): string => {
    const own = hunks.filter((h) => h.file === file);
    if (!own.length) return '';
    if (own.every((h) => read.has(h.key))) return '✓';
    if (own.some((h) => h.tier === 'critical' && !read.has(h.key))) return '!';
    return '';
  };
  /** the `/` menu: reading around the change */
  const [readMenu, setReadMenu] = useState(false);
  /** `H`: the reading list over the diff, with a cursor on its hunks */
  const [listing, setListing] = useState<number | null>(null);
  const lineText = () => {
    const row = lines[cursor];
    return row && ['add', 'del', 'context'].includes(row.line.kind) ? row.line.text : '';
  };
  /** the call sites of the word under the cursor, or of a symbol picked from the line */
  const callSites = () => {
    if (!onSearch) return;
    // aimed: straight to that word's call sites
    if (word) return setSearching({ mode: 'refs', symbols: [word.text], start: word.text });
    setSearching({ mode: 'refs', symbols: symbolsOn(lineText()) });
  };
  const toggleExpand = () => {
    if (!onExpand || !current?.file) return;
    const file = current.file;
    let line = current.newLine;
    for (let i = cursor; line === undefined && i < lines.length && lines[i].line.file === file; i++) line = lines[i].line.newLine;
    setJumpTo({ file, line: line ?? 1, from: diff, offset: cursor - scroll });
    onExpand(expanded.includes(file) ? expanded.filter((f) => f !== file) : [...expanded, file]);
  };

  /** the hunk the cursor is in, or the last one above it */
  const hunkNear = (): number => {
    for (let r = cursor; r >= 0; r--) {
      const h = lines[r]?.line.hunk;
      if (h !== undefined) return h;
    }
    return -1;
  };
  const curHunk: Hunk | undefined = lines[cursor]?.line.hunk !== undefined ? hunks[lines[cursor].line.hunk!] : undefined;
  const saveRead = (next: string[]) => {
    setReadList(next);
    props.onRead?.(next);
  };
  /** `s`: this hunk is read — fold it and go to the next one worth reading; again unmarks it */
  const toggleRead = () => {
    const h = curHunk;
    if (!h) return toast('put the cursor in a hunk to mark it read', 'info');
    const was = read.has(h.key);
    const next = withRead(readList, [h.key], !was);
    saveRead(next);
    setFolds((f) => {
      const m = new Map(f);
      m.delete(h.key);
      return m;
    });
    if (was) return setLandOn(h.key);
    const done = new Set(next);
    const after = nextUnread(hunks.indexOf(h), 1, done);
    // the last important one: say so, since what comes next is the low-signal rest
    if (IMPORTANT.has(h.tier) && progress.total && !hunks.some((x) => IMPORTANT.has(x.tier) && !done.has(x.key))) {
      const low = hunks.filter((x) => !IMPORTANT.has(x.tier) && !done.has(x.key)).length;
      toast(`all ${progress.total} important hunk${progress.total === 1 ? '' : 's'} read${low ? ` — ${low} low-signal left, S marks them read` : ''}`, 'ok');
    } else if (!after) {
      toast('every hunk is read', 'ok');
    }
    setLandOn(after?.key ?? h.key);
  };
  /** `S`: the low-signal hunks, all read at once — what a skim of them is for */
  const readLowSignal = () => {
    const keys = hunks.filter((h) => !IMPORTANT.has(h.tier) && !read.has(h.key)).map((h) => h.key);
    if (!keys.length) return toast('no unread low-signal hunks', 'info');
    saveRead(withRead(readList, keys, true));
    toast(`marked ${keys.length} low-signal hunk${keys.length === 1 ? '' : 's'} read`, 'info');
  };
  /** `z`: fold or open the hunk under the cursor */
  const toggleFold = () => {
    const h = curHunk;
    if (!h) return;
    setFolds((f) => new Map(f).set(h.key, !isFolded(h)));
    setLandOn(h.key);
  };
  /** `Z`: open every hunk, or fold back to the default */
  const foldAll = () => {
    const any = hunks.some((h) => isFolded(h));
    setFolds(any ? new Map(hunks.map((h) => [h.key, false])) : new Map());
    const near = hunkNear();
    if (near !== -1) setLandOn(hunks[near].key);
    toast(any ? 'every hunk open — Z folds them back' : 'read and low-signal hunks folded', 'info');
  };
  const groupLabel = (h: Hunk | undefined): string | undefined => {
    const g = h && listedGroup(plan.sections, h);
    return g ? `${g.group.title} ${g.at}/${g.of}` : undefined;
  };
  /** the reading list's rows, low-signal hunks included, and which of them are hunks */
  const listRows = useMemo(() => readingRows(plan.sections, read, { lowHunks: true }), [plan, read]);
  const openList = () => {
    if (!hunks.length) return toast('no hunks in this diff', 'info');
    const near = hunkNear();
    const at = near === -1 ? -1 : listRows.findIndex((r) => r.kind === 'hunk' && r.hunk.key === hunks[near].key);
    setListing(at === -1 ? Math.max(0, listRows.findIndex((r) => r.kind === 'hunk')) : at);
  };
  const listKeys = (input: string, key: { escape?: boolean; return?: boolean; upArrow?: boolean; downArrow?: boolean }) => {
    const at = listing ?? 0;
    const step = (dir: 1 | -1) => {
      for (let i = at + dir; i >= 0 && i < listRows.length; i += dir) if (listRows[i].kind === 'hunk') return setListing(i);
    };
    if (key.escape || input === 'H' || input === 'q') return setListing(null);
    if (input === 'k' || key.downArrow) return step(1);
    if (input === 'i' || key.upArrow) return step(-1);
    const row = listRows[at];
    if (row?.kind !== 'hunk') return;
    if (key.return) {
      setFolds((f) => new Map(f).set(row.hunk.key, false));
      setLandOn(row.hunk.key);
      return setListing(null);
    }
    if (input === 's') saveRead(withRead(readList, [row.hunk.key], !read.has(row.hunk.key)));
  };
  /** `}` / `{`: the next or previous hunk still to read */
  const goUnread = (dir: 1 | -1) => {
    const near = hunkNear();
    const h = nextUnread(near === -1 && dir === -1 ? hunks.length : near, dir);
    if (!h) return toast('nothing left unread', 'info');
    setLandOn(h.key);
  };

  useInput((input, key) => {
    // the popup has the keyboard while it is open
    if (asking || searching || readMenu) return;
    if (listing !== null) return listKeys(input, key);
    if (askingAuthor !== null) {
      if (input === 'y' || key.return) toAuthor?.run();
      setAskingAuthor(null);
      return;
    }
    if (focus === 'compose') {
      // one pane, both halves: the level row and the comment, tab between them.
      if (key.escape) {
        setFocus('diff');
        setDraft('');
        return;
      }
      if (key.tab) return setComposeFocus((f) => (f === 'kind' ? 'text' : 'kind'));
      if (composeFocus === 'kind') {
        // j/l sideways, as everywhere: i is the annotation level's own letter
        if (key.leftArrow || input === 'j' || key.upArrow) setKindIdx((i) => Math.max(0, i - 1));
        if (key.rightArrow || input === 'l' || key.downArrow) setKindIdx((i) => Math.min(KINDS.length - 1, i + 1));
        // the first letter of each kind, for anyone who already knows the level
        const typed = KINDS.findIndex((k) => k.letter === input);
        if (typed !== -1) setKindIdx(typed);
        // who wrote it, which is whether the signoff goes on it
        if (input === 's' && signing) setBy((b) => (b === 'you' ? 'agent' : 'you'));
        if (key.return) setComposeFocus('text');
        return;
      }
      return; // composeFocus === 'text': the TextArea owns everything but tab/esc
    }
    if (focus === 'chat') {
      if (key.escape || key.tab) setFocus('diff');
      return;
    }
    if (focus === 'read') {
      // long enough to need scrolling is exactly why you opened it — but it is
      // still a reading pane, so anything that is not a movement leaves
      const last = Math.max(0, readLines.length - readRows);
      if (input === 'k' || key.downArrow) return setReadScroll((r) => Math.min(last, r + 1));
      if (input === 'i' || key.upArrow) return setReadScroll((r) => Math.max(0, r - 1));
      if (key.pageDown || input === ' ') return setReadScroll((r) => Math.min(last, r + readRows));
      if (key.pageUp) return setReadScroll((r) => Math.max(0, r - readRows));
      if (input === 'G') return setReadScroll(last);
      if (input === 'g') return setReadScroll(0);
      // the others on this line, without leaving the reader
      if ((input === 'n' || input === 'N') && stack.length > 1) {
        setReadScroll(0);
        const step = input === 'n' ? 1 : stack.length - 1;
        return setPick({ row: cursor, idx: (pickIdx + step) % stack.length });
      }
      // the one thing the pane offers besides reading: rewrite what you just read
      if (input === 'e' && finding) return compose(finding);
      setFocus('diff');
      return;
    }
    // a jump still waiting on a diff that may never differ (widening a file
    // the diff already shows whole) must not move the cursor later, under you
    if (jumpTo) setJumpTo(null);
    // a selection is the innermost thing esc should let go of
    if (key.escape && markRow !== null) return setMarkRow(null);
    // then the word cursor, so esc hands you back the line before it leaves
    if (key.escape && col !== null) return setCol(null);
    if (key.escape || input === 'q') return onClose();
    if (key.tab) return setFocus('chat');
    // ijkl, like the list this was opened from: i/k up and down the lines,
    // j/l along the words of one — which is how * is aimed at a word
    if (input === 'k' || key.downArrow) setCursor((c) => Math.min(lines.length - 1, c + 1));
    if (input === 'i' || key.upArrow) setCursor((c) => Math.max(0, c - 1));
    if (key.pageDown || input === ' ') setCursor((c) => Math.min(lines.length - 1, c + paneHeight - 1));
    if (key.pageUp) setCursor((c) => Math.max(0, c - (paneHeight - 1)));
    if (input === 'g') setCursor(0);
    if (input === 'G') setCursor(Math.max(0, lines.length - 1));
    if (input === 'j' || input === 'l' || key.leftArrow || key.rightArrow) {
      const row = lines[cursor];
      if (!row || !CODE_KINDS.includes(row.line.kind)) return;
      const next = stepWord(row.text, word, input === 'l' || key.rightArrow ? 1 : -1);
      if (next) setCol(next.start);
      return;
    }
    // the reason this view exists: walk what the agent flagged, in code order
    // the margin cuts a block that would run into the next one; this is how you
    // read the rest without editing it
    if (key.return && finding) {
      setReadScroll(0);
      return setFocus('read');
    }
    if (input === 'n') jump(1);
    if (input === 'N') jump(-1);
    if (input === ']') return hopFile(1);
    if (input === '[') return hopFile(-1);
    if (input === 'f') return setFullScreen(!fullScreen);
    // reading the change hunk by hunk: what is read folds, what is next comes up
    if (input === 's') return toggleRead();
    if (input === 'S') return readLowSignal();
    if (input === 'z') return toggleFold();
    if (input === 'Z') return foldAll();
    if (input === '}') return goUnread(1);
    if (input === '{') return goUnread(-1);
    if (input === 'w' && compare) return compare.onNext();
    // a diff still being written: reading and searching, never writing
    if (readOnly && ['v', 'a', 'c', 'e', 'I', 'd', 'p', 'R'].includes(input)) return toast(readOnly, 'info');
    // pick what kind of finding this is *before* writing it: the old default
    // put every new comment on the author's PR at `consider` without asking,
    // and left blocking, nit and praise unreachable from this view entirely
    // mark a block: v again (or esc) drops it, and moving extends it
    if (input === 'v') return setMarkRow((m) => (m === null ? cursor : null));
    // hand the selection to the agent and ask what it does
    if (input === 'a' && selection && onExplain) return ask(selection);
    // the same, with a model and a request of your own
    if (input === 'c' && selection && onExplain) return setAsking(selection);
    // e edits the one in hand; with a block marked it writes a new one there
    if (input === 'e' && anchor) compose(markRow === null ? finding : undefined);
    // straight to an annotation: the common case when reading unfamiliar code.
    // The note already on this line if there is one — never the comment, which
    // a note used to overwrite — and a new one beside it otherwise
    if (input === 'I' && anchor) {
      const note =
        markRow !== null
          ? undefined
          : finding?.severity === 'info'
            ? finding
            : stack.find((f) => f.severity === 'info' && f.line === anchor.line);
      compose(note, 'info');
    }
    if (input === 'd' && finding?.file && typeof finding.line === 'number') {
      onEditFinding(finding.file, finding.line, '', undefined, undefined, undefined, slots.get(finding));
    }
    if (input === 'p') onPost();
    if (input === 'R' && onReview) onReview();
    if (input === 'L' && toAuthor) {
      if (toAuthor.ask) return setAskingAuthor(toAuthor.ask);
      toAuthor.run();
    }
    // reading around the change — search the checkout, a symbol's call sites,
    // the rest of the file the hunk is cut out of — is one menu, `/`. `*`
    // stays a key of its own too: aimed at a word, it is the one used most
    if (input === '/') return setReadMenu(true);
    if (input === 'H') return openList();
    if (input === '*') return callSites();
  });

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Text wrap="truncate">
        <Text bold color={theme.accent}>
          {review.repository}#{review.number}
        </Text>
        {progress.total + progress.low > 0 && <ReadMeter progress={progress} />}
        {note && <Text color={note.color}> {note.text}</Text>}
        {markRow !== null && selection && (
          <Text color={theme.selection} bold>
            {' '}
            ▏{selection.start}–{selection.end} selected
          </Text>
        )}
        <Text dimColor>
          {' '}
          {review.title} · {commentCount} comment
          {commentCount === 1 ? '' : 's'}
          {fileNotes.size ? ` · ${fileNotes.size} file overview${fileNotes.size === 1 ? '' : 's'}` : ''}
          {annotatedRows.length ? ` · ${annotatedRows.length} anchored (n/N)` : ''}
          {review.posted ? ' · posted' : ''}
        </Text>
        {compare && <Text color={theme.accent}> · {compare.label}</Text>}
      </Text>
      {files.length > 0 &&
        (() => {
          // basenames, windowed so the current file is always on screen; the
          // full relative path would blow the row apart on a deep tree
          const bases = files.map((f) => `${tabMark(f)}${f.split('/').pop() ?? f}`);
          const { lo, hi } = windowTabs(bases, fileIdx, Math.max(20, width - 18));
          return (
            <Text wrap="truncate">
              <Text dimColor>{lo > 0 ? '‹ ' : '  '}</Text>
              {bases.slice(lo, hi + 1).map((b, k) => {
                const idx = lo + k;
                const here = idx === fileIdx;
                return (
                  <Text
                    key={files[idx]}
                    inverse={here}
                    bold={here}
                    // a file opened to read is not part of the change: tinted, so the
                    // strip still says at a glance which files the PR touches
                    // and a file with work not committed yet is the one still moving
                    color={
                      opened.has(files[idx])
                        ? theme.annotation
                        : uncommitted.has(files[idx])
                          ? theme.warn
                          : here
                            ? theme.accent
                            : theme.dim
                    }
                  >
                    {' '}{b}{' '}
                  </Text>
                );
              })}
              <Text dimColor>
                {hi < files.length - 1 ? ' ›' : ''} {fileIdx + 1}/{files.length}
                {current && opened.has(current.file) ? ' · opened, not changed' : current && expanded.includes(current.file) ? ' · whole file' : ''}
                {current && uncommitted.has(current.file) ? ' · not committed yet' : ''} · ]/[ file
              </Text>
            </Text>
          );
        })()}
      {/*
        The diff is the one this review is about, read out of a checkout pinned
        at the sha that was reviewed — which is what keeps the annotations in
        the margin pointing at the lines they were written against. When the
        author pushes, that stays right and stops being the whole story, and
        the only symptom was a diff that looked as though it just stopped. So
        the gap is stated rather than left to be noticed.
      */}
      {behind && (
        <Text color={theme.warn} wrap="truncate">
          showing {review.reviewedSha?.slice(0, 8)} — the author has pushed since ({review.headSha?.slice(0, 8)}); r re-reviews at the new head
        </Text>
      )}

      <Box height={paneHeight}>
        <Box flexDirection="column" width={diffWidth} borderStyle="single" borderColor={focus === 'diff' ? theme.borderFocus : theme.border} paddingX={1} overflow="hidden">
          {/* undefined is "not arrived yet"; empty is an answer, and reading
              the two as one left the pane loading for ever on a diff that came
              back with nothing in it */}
          {diff === undefined && <Text dimColor>loading the diff…</Text>}
          {diff !== undefined && !lines.length && <Text dimColor>{props.emptyText ?? 'no diff — has the branch been fetched?'}</Text>}
          {lines.slice(scroll, scroll + paneHeight - 2).map((row, i) => (
            <DiffRow
              key={`${scroll + i}-${row.text.slice(0, 12)}`}
              row={row}
              hunk={row.line.band ? hunks[row.line.band.hunk] : undefined}
              group={row.line.band ? groupLabel(hunks[row.line.band.hunk]) : undefined}
              stat={row.line.kind === 'file' ? stats.get(row.line.file) : undefined}
              read={row.line.band ? read.has(hunks[row.line.band.hunk]?.key ?? '') : false}
              width={diffWidth - 4}
              onCursor={scroll + i === cursor}
              word={scroll + i === cursor ? word : undefined}
              stacked={row.line.newLine !== undefined ? (byLine.get(anchorKey(row.line.file, row.line.newLine)) ?? []) : []}
              others={row.line.newLine !== undefined ? othersAt(row.line.file, row.line.newLine).length : 0}
              selected={
                Boolean(markRow !== null && selection) &&
                row.line.file === selection?.file &&
                row.line.newLine !== undefined &&
                row.line.newLine >= (selection?.start ?? 0) &&
                row.line.newLine <= (selection?.end ?? 0)
              }
            />
          ))}
        </Box>

        <Box flexDirection="column" width={noteWidth} borderStyle="single" borderColor={focus === 'compose' ? theme.borderFocus : theme.border} paddingX={1} overflow="hidden">
          {focus === 'read' && finding && anchor ? (
            <Box flexDirection="column">
              <Text bold color={SEVERITY_COLOR[finding.severity ?? 'consider']} wrap="truncate">
                {stack.length > 1 ? `${pickIdx + 1}/${stack.length} · ` : ''}
                {KIND_WORD[finding.severity ?? 'consider'] ?? 'comment'} · {finding.file}:
                {finding.startLine && finding.startLine < (finding.line ?? 0)
                  ? `${finding.startLine}–${finding.line}`
                  : finding.line}
              </Text>
              <Box height={1} />
              {readLines.slice(readScroll, readScroll + readRows).map((line, i) => (
                <Text key={`r${readScroll + i}-${line.slice(0, 8)}`}>{line}</Text>
              ))}
              <Box flexGrow={1} />
              <Text dimColor wrap="truncate">
                {readLines.length > readRows
                  ? `i/k scrolls · ${Math.min(readScroll + readRows, readLines.length)}/${readLines.length} · `
                  : ''}
                {stack.length > 1 ? 'n/N the others here · ' : ''}any other key returns · e edits it
              </Text>
            </Box>
          ) : focus === 'compose' && writing ? (
            <Box flexDirection="column">
              <Text bold color={SEVERITY_COLOR[editAs]} wrap="truncate">
                {editAs === 'info' ? 'annotation on ' : `${editAs} on `}
                {writing.file}:{writing.startLine && writing.startLine < writing.line ? `${writing.startLine}–${writing.line}` : writing.line}
                {writing.nth === -1 && anchoredAt(writing.file, writing.line).length ? ' · added beside what is there' : ''}
              </Text>
              {/* the consequence, said plainly */}
              {signing && editAs !== 'info' && !postable.has(anchorKey(writing.file, writing.line)) ? (
                <Text color={theme.warn} wrap="truncate">
                  outside the PR's diff — GitHub won't take it inline; make it an annotation or move it
                </Text>
              ) : (
                <Text dimColor wrap="truncate">
                  {editAs === 'info' ? 'stays in colinear — never posted' : 'goes to the author when you post'}
                </Text>
              )}
              {signing && (
                <Text wrap="truncate">
                  <Text bold color={by === 'you' ? theme.accent : theme.key}>
                    by {by === 'you' ? 'you' : 'the agent'}
                  </Text>
                  <Text dimColor>
                    {' — '}
                    {signedNote(by, editAs, signing)}
                    {composeFocus === 'kind' ? ' · s flips it' : ''}
                  </Text>
                </Text>
              )}
              {/* the level selector, one row; tab moves the keyboard here. On a
                  margin too narrow for all six it shows the one picked and where
                  it is in the list, rather than truncating it out of sight */}
              {(() => {
                const fits = KINDS.reduce((n, k) => n + k.label.length + 2, 0) <= noteWidth - 4;
                const shown = fits ? KINDS.map((k, i) => [k, i] as const) : [[KINDS[kindIdx], kindIdx] as const];
                return (
                  <Text wrap="truncate">
                    {!fits && <Text dimColor>‹</Text>}
                    {shown.map(([kind, i]) => (
                      <Text
                        key={kind.severity}
                        inverse={composeFocus === 'kind' && i === kindIdx}
                        bold={i === kindIdx}
                        color={i === kindIdx ? SEVERITY_COLOR[kind.severity] : theme.dim}
                      >
                        {' '}{kind.label}{' '}
                      </Text>
                    ))}
                    {!fits && (
                      <Text dimColor>
                        ›  {kindIdx + 1}/{KINDS.length}
                      </Text>
                    )}
                  </Text>
                );
              })()}
              <TextArea
                value={draft}
                onChange={setDraft}
                focus={composeFocus === 'text'}
                width={noteWidth - 4}
                height={Math.max(3, paneHeight - 6)}
                placeholder={
                  editAs === 'info'
                    ? 'what this code does, for whoever reads the review — never posted'
                    : editAs === 'comment'
                      ? 'a question or a note for the author — posted with no label'
                      : "what you'd say to the author"
                }
                onSubmit={() => {
                  onEditFinding(
                    writing.file,
                    writing.line,
                    draft,
                    editAs,
                    writing.startLine,
                    signing ? by : undefined,
                    writing.nth,
                  );
                  setFocus('diff');
                  setDraft('');
                  setMarkRow(null);
                }}
              />
              <Text dimColor wrap="truncate">
                {composeFocus === 'kind'
                  ? `j/l or a letter picks the level (m: comment)${signing ? ' · s: who wrote it' : ''} · tab to write it`
                  : 'tab to the level · ctrl+d saves · empty removes it'}{' '}
                · esc cancels
              </Text>
            </Box>
          ) : (
            <>
            {overview.length > 0 && (
              // the file's overview, sticky: it stays at the top of the margin
              // however far down the file you are, and findings anchored on
              // the rows it covers start beneath it, naming their line
              <Box flexDirection="column" height={overviewRows} borderStyle="round" borderColor={theme.border} paddingX={1} overflow="hidden">
                {overview.map((line, i) => (
                  <Text key={`ov${i}`} wrap="truncate" color={theme.annotation}>
                    {line}
                  </Text>
                ))}
              </Box>
            )}
            {margin.slice(overviewRows).map((row, j) => {
              const i = j + overviewRows;
              // the block the cursor is in stays lit even when the cursor is on
              // one of its middle lines, which is where you stand while reading it
              const mine = row.owner !== undefined && row.owner === focusedKey;
              const bar = row.kind === 'empty' ? ' ' : row.kind === 'note' ? '│' : '▌';
              const barColor =
                row.kind === 'note' ? theme.annotation : SEVERITY_COLOR[row.severity ?? 'consider'] ?? theme.dim;
              return (
                <Text key={`m${scroll + i}`} wrap="truncate">
                  <Text color={barColor}>{bar} </Text>
                  <Text
                    // the head row carries the severity word and wears its
                    // colour, so where one finding ends and the next begins is
                    // visible even when their lines are adjacent
                    bold={row.head}
                    color={row.head ? barColor : undefined}
                    dimColor={!row.head && !mine}
                  >
                    {row.text}
                  </Text>
                </Text>
              );
            })}
            </>
          )}
        </Box>
      </Box>

      {aboutLines.map((line, i) => (
        // outside both columns on purpose: a comment about the PR as a whole
        // has no line to sit beside, and inventing one would break the margin
        <Text key={`about${i}`} wrap="truncate">
          <Text color={theme.header}>{i === 0 ? 'about the PR ' : '             '}</Text>
          <Text dimColor>{line}</Text>
        </Text>
      ))}
      <Box flexDirection="column" height={chatRows} borderStyle="single" borderColor={focus === 'chat' ? theme.borderFocus : theme.border} paddingX={1} overflow="hidden">
        <ChatLog
          turns={chatTurns}
          width={width - 4}
          rows={chatRows - 2 - inputRows}
          active={focus === 'chat'}
          arrows={inputRows === 1}
          empty="tab to ask the agent about any of this"
          working={
            busy || reply.awaiting
              ? {
                  label: busy ? 'thinking' : 'sending',
                  since: reply.since ?? [...chatTurns].reverse().find((t) => t.role === 'operator')?.at,
                  detail: busy ? review.activity[review.activity.length - 1] : undefined,
                }
              : undefined
          }
        />
        <Box>
          <Text color={focus === 'chat' ? theme.accent : theme.dim}>{'> '}</Text>
          <TextArea
            value={chat}
            onChange={setChat}
            focus={focus === 'chat'}
            width={width - 6}
            height={inputRows}
            submitOnEnter
            placeholder={focus === 'chat' ? 'ask the agent — enter sends · ↑/↓ scroll · esc back' : 'tab to talk to the agent'}
            onSubmit={() => {
              if (!chat.trim()) return;
              reply.sent();
              onSend(chat.trim());
              setChat('');
              // stay: the answer lands here, and the pane is open to read it
            }}
          />
        </Box>
      </Box>

      {askingAuthor !== null ? (
        <Text wrap="truncate" color={theme.warn}>
          {askingAuthor} <Text bold>y</Text> sends · anything else cancels
        </Text>
      ) : (
      <Text dimColor wrap="truncate">
        {/* a line with more than one finding says so where the keys are */}
        {stack.length > 1 && focus === 'diff' ? (
          <Text color={theme.key} bold>
            {pickIdx + 1}/{stack.length} on this line · n/N steps through them ·{' '}
          </Text>
        ) : null}
        i/k move · n/N next · ]/[ file · enter reads · s read · {'}'}/{'{'} unread · H list · z fold ·{' '}
        {toAuthor ? 'L review and send to its author · ' : ''}
        {readOnly ? '' : 'v select · a explain · c ask · e finding · I annotate · d drop · '}
        {onSearch ? (word ? `/ search · * callers of ${word.text} · ` : '/ search · j/l word · * callers · ') : ''}
        {onExpand ? 'x expand · ' : ''}
        {compare ? `w ${compare.next} · ` : ''}
        {readOnly ? <Text color={theme.warn}>read-only while it is being written · </Text> : onReview ? 'R review · p hand back · ' : 'p post · '}
        f {fullScreen ? 'header' : 'full'} · esc
      </Text>
      )}

      {/* last: an absolute box is overdrawn by anything rendered after it */}
      {asking &&
        (() => {
          const inner = Math.min(96, width - 4) - 4;
          const lines = Math.max(3, Math.min(8, height - formHeight(2) - 6));
          const h = Math.min(height, formHeight(2, lines + 2));
          const w = inner + 4;
          const where = asking.start === asking.end ? `${asking.end}` : `${asking.start}–${asking.end}`;
          return (
            <Popup
              width={w}
              height={h}
              top={Math.max(0, Math.floor((height - h) / 2))}
              left={Math.max(0, Math.floor((width - w) / 2))}
            >
              <ReviewOptionsModal
                title={`ask about ${asking.file}:${where}`}
                models={pickableModels(cfg)}
                model={review.model}
                configured={review.model ?? modelsFor(cfg, 'review').model}
                hint="for this ask only — the answer lands in the margin beside these lines"
                placeholder="what you want: a question, or 'review this for races'"
                verb="ask"
                width={inner}
                instructionLines={lines}
                onSubmit={(opts) => {
                  ask(asking, opts);
                  setAsking(null);
                }}
                onCancel={() => setAsking(null)}
              />
            </Popup>
          );
        })()}
      {searching &&
        onSearch &&
        (() => {
          const w = Math.min(124, width - 4);
          const h = Math.min(height - 2, 28);
          return (
            <Popup
              width={w}
              height={h}
              top={Math.max(0, Math.floor((height - h) / 2))}
              left={Math.max(0, Math.floor((width - w) / 2))}
            >
              <CodeSearch
                mode={searching.mode}
                symbols={searching.symbols}
                start={searching.start}
                width={w - 4}
                height={h - 2}
                last={searchMemo}
                run={onSearch}
                inChange={inChange}
                onPick={goToHit}
                onCancel={() => setSearching(null)}
              />
            </Popup>
          );
        })()}
      {readMenu && (
        <KeyMenu
          menu={{
            key: '/',
            title: 'read around the change',
            items: [
              { key: '/', label: 'search the checkout for text', disabled: onSearch ? undefined : 'nothing to search here', run: () => setSearching({ mode: 'grep' }) },
              { key: '*', label: word ? `call sites of ${word.text}` : 'call sites of a symbol on this line', disabled: onSearch ? undefined : 'nothing to search here', run: callSites },
              { key: 's', label: 'pick a symbol on this line, then its call sites', disabled: onSearch ? undefined : 'nothing to search here', run: () => setSearching({ mode: 'refs', symbols: symbolsOn(lineText()) }) },
              { key: 'x', label: 'the whole file around the hunks · back to the diff', disabled: onExpand ? undefined : 'this diff cannot be widened', run: toggleExpand },
            ],
          }}
          onClose={() => setReadMenu(false)}
        />
      )}
      {listing !== null &&
        (() => {
          const w = Math.min(130, width - 4);
          const h = Math.min(height - 2, Math.max(8, listRows.length + 4));
          const body = h - 4;
          const { shown, start, below } = windowRows(listRows, body, listing);
          return (
            <Popup width={w} height={h} top={Math.max(0, Math.floor((height - h) / 2))} left={Math.max(0, Math.floor((width - w) / 2))}>
              <Text wrap="truncate">
                <Text bold color={theme.header}>what to read</Text>
                <Text dimColor> · by importance, related hunks together · i/k move · enter goes there · s read · esc</Text>
              </Text>
              {shown.map((r, i) => (
                <ReadingRowView key={start + i} row={r} read={read} width={w - 4} selected={start + i === listing} />
              ))}
              {below ? <Text dimColor>… {below} more</Text> : null}
            </Popup>
          );
        })()}
    </Box>
  );
}

/**
 * Token colours. `ok`/`err` are deliberately absent — those are reserved for the
 * sign column and gutter (what changed), so a green string literal never fights a
 * green `+`. Colour the frame of the code, not every identifier.
 */
const SYNTAX_COLOR: Record<TokenKind, string> = palette(() => ({
  comment: theme.dim,
  string: theme.warn,
  keyword: theme.key,
  number: theme.annotation,
  type: theme.accent,
}));

/**
 * Which changed-file tabs fit on one row, always keeping the current one shown.
 * Grows outward from the current file until the width budget is spent; the
 * caller draws ‹ › when there is more off either edge.
 */
function windowTabs(basenames: string[], cur: number, budget: number): { lo: number; hi: number } {
  if (!basenames.length) return { lo: 0, hi: -1 };
  let lo = cur;
  let hi = cur;
  let used = basenames[cur].length + 2;
  for (let grew = true; grew; ) {
    grew = false;
    if (hi + 1 < basenames.length && used + basenames[hi + 1].length + 2 <= budget) {
      used += basenames[++hi].length + 2;
      grew = true;
    }
    if (lo - 1 >= 0 && used + basenames[lo - 1].length + 2 <= budget) {
      used += basenames[--lo].length + 2;
      grew = true;
    }
  }
  return { lo, hi };
}

function DiffRow(props: {
  row: VisualRow;
  /** the hunk this row heads, when it is a banner */
  hunk?: Hunk;
  /** the group the hunk is read with, and its place in it */
  group?: string;
  /** on a file's header: what it adds and removes */
  stat?: { added: number; removed: number };
  read?: boolean;
  width: number;
  onCursor: boolean;
  /** the findings on this line: what is anchored here, and any block covering it */
  stacked: ReviewFinding[];
  /** other reviewers' comments anchored on this line */
  others: number;
  selected?: boolean;
  /** the word cursor, on the cursor's row: drawn as a block of its own inside the inverted row */
  word?: Word;
}) {
  const { row, width, onCursor, stacked, selected, word, others } = props;
  const here = row.line.newLine;
  // comments are what goes to the author, and what others said: they get a
  // count and a tint. Annotations explain code and are never posted, so they
  // keep the quiet bar.
  const comments = stacked.filter((f) => f.severity !== 'info');
  const anchoredHere = comments.filter((f) => f.line === here).length + others;
  const commented = comments.length > 0 || others > 0;
  const info = !commented && stacked.length > 0;
  /** the count on the line a comment hangs from; a block's other lines show its extent */
  const marker = selected
    ? '▏'
    : !row.first
      ? ' '
      : anchoredHere
        ? anchoredHere > 9
          ? '+'
          : String(anchoredHere)
        : commented
          ? '│'
          : info
            ? '│'
            : ' ';
  const tint = commented && theme.commented ? theme.commented : undefined;
  const line = { ...row.line, text: row.text };
  if (line.band && props.hunk) return <Banner hunk={props.hunk} band={line.band} read={Boolean(props.read)} width={width} onCursor={onCursor} group={props.group} />;
  if (line.kind === 'file') {
    // a rule across the pane: where one file ends and the next begins is the
    // first thing a scroll through a long diff needs to see
    const stat = props.stat ? ` +${props.stat.added} -${props.stat.removed} ` : ' ';
    const fill = Math.max(1, width - 5 - line.text.length - stat.length);
    return (
      <Text wrap="truncate" inverse={onCursor}>
        <Text color={theme.border}>── </Text>
        <Text bold color={theme.accent}>
          {line.text}
        </Text>
        <Text color={theme.border}> {'─'.repeat(fill)}</Text>
        <Text dimColor>{stat}</Text>
      </Text>
    );
  }
  if (line.kind === 'hunk' || line.kind === 'meta') {
    return (
      <Text dimColor wrap="truncate" inverse={onCursor}>
        {line.text.slice(0, width)}
      </Text>
    );
  }
  const sign = row.first ? (line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ') : ' ';
  // add/del now live in the sign column, not the code foreground, so syntax can
  // own the code. A removed row is dimmed whole so what is going away recedes.
  const signColor = line.kind === 'add' ? theme.ok : line.kind === 'del' ? theme.err : undefined;
  const dimCode = line.kind === 'del';
  // a continuation shows no number: it is the same line, still
  const num = (row.first ? (line.newLine ?? line.oldLine ?? '') : '').toString().padStart(4);
  // the tint runs the width of the pane, not just under the code's characters
  const pad = tint ? ' '.repeat(Math.max(0, width - 7 - row.text.length)) : '';
  return (
    <Text wrap="truncate" inverse={onCursor} backgroundColor={tint}>
      {/* the marker column: how many comments hang from this line, visible
          while scrolling past; a bar for an annotation, or a block's extent —
          and while a block is marked, the selection instead */}
      <Text bold={anchoredHere > 0} color={selected ? theme.selection : commented ? theme.key : info ? theme.annotation : undefined}>
        {marker}
      </Text>
      {/* the +/- sits left of the number: that gutter has the room, and it puts
          "what changed" closest to the eye scanning down the margin */}
      <Text color={onCursor ? undefined : signColor}>{sign}</Text>
      <Text dimColor={!selected} color={selected ? theme.selection : undefined} bold={selected}>
        {num}{' '}
      </Text>
      {splitAt(row.spans, word).map((sp, i) => (
        <Text
          key={i}
          // under the cursor the whole row is inverted, so colour is dropped —
          // except on the word cursor, whose colour the inversion turns into
          // its background
          color={sp.word ? theme.selection : onCursor ? undefined : sp.token ? SYNTAX_COLOR[sp.token] : undefined}
          bold={sp.word}
          dimColor={dimCode && !onCursor}
        >
          {sp.text}
        </Text>
      ))}
      {pad}
    </Text>
  );
}


/**
 * The head of a hunk: what tier it is and why, then where it is, then how big
 * — or, folded, how much is folded and whether you read it. An important tier
 * wears its colour as a chip, so a critical hunk is visible from a scroll away;
 * a read one goes grey whatever it was, because it is done.
 */
function Banner(props: { hunk: Hunk; band: NonNullable<DiffLine['band']>; read: boolean; width: number; onCursor: boolean; group?: string }) {
  const { hunk, band, read, width, onCursor } = props;
  const color = read ? theme.dim : TIER_COLOR[hunk.tier];
  const important = IMPORTANT.has(hunk.tier);
  const arrow = band.hidden ? '▸' : '▾';
  const label = ` ${TIER_LABEL[hunk.tier]} `;
  const mark = read ? ' ✓' : '';
  const right = band.hidden
    ? ` ${band.hidden} line${band.hidden === 1 ? '' : 's'}${read ? ' read' : ' folded'} `
    : ` +${hunk.added} -${hunk.removed} `;
  // the reviewer moved it from where the rules put it: ✦, and both reasons
  const by =
    // ✦ the full review moved it; ✧ the classifier did, from the diff alone
    (hunk.by === 'agent' ? ` ✦ was ${TIER_LABEL[hunk.ruled?.tier ?? 'behavior']}` : hunk.by === 'quick' ? ` ✧ was ${TIER_LABEL[hunk.ruled?.tier ?? 'behavior']}` : '') +
    (props.group ? ` · ${props.group}` : '');
  // arrow and space, chip, mark, the space before the rule, and one spare
  // column: a row exactly the pane's width wraps in some terminals
  const fixed = 2 + label.length + mark.length + 1 + right.length + 1;
  let why = ` ${hunk.why}`;
  let context = band.context ? ` ${band.context} ` : '';
  const room = Math.max(0, width - fixed);
  if (why.length + by.length + context.length > room) context = '';
  if (why.length + by.length > room) why = `${why.slice(0, Math.max(0, room - by.length - 1))}…`;
  const fill = Math.max(1, width - fixed - why.length - by.length - context.length);
  return (
    <Text wrap="truncate" inverse={onCursor}>
      <Text color={color}>{arrow} </Text>
      {/* a chip: the tier's colour as the background, unless the cursor row is already inverted */}
      <Text bold color={color} inverse={important && !read && !onCursor}>
        {label}
      </Text>
      <Text color={theme.ok}>{mark}</Text>
      <Text color={read ? theme.dim : undefined} dimColor={read || !important}>
        {why}
      </Text>
      <Text color={theme.annotation} dimColor={read}>
        {by}
      </Text>
      <Text color={theme.border}> {'─'.repeat(fill)}</Text>
      <Text dimColor>{context}</Text>
      <Text color={color} dimColor={!important || read}>
        {right}
      </Text>
    </Text>
  );
}

/**
 * How far through the review you are: a bar over the important hunks, then
 * the count, then the low-signal ones folded away. Green once it is all read.
 */
export function ReadMeter(props: { progress: { read: number; total: number; low: number; lowRead: number } }) {
  const { read, total, low, lowRead } = props.progress;
  const cells = 10;
  const filled = total ? Math.round((read / total) * cells) : cells;
  const done = read === total;
  return (
    <Text>
      {'  '}
      <Text color={done ? theme.ok : theme.accent}>{'▰'.repeat(filled)}</Text>
      <Text color={theme.border}>{'▱'.repeat(cells - filled)}</Text>
      <Text bold color={done ? theme.ok : undefined}>
        {' '}
        {total ? `${read}/${total} read` : 'nothing important'}
      </Text>
      {low > 0 && (
        <Text dimColor>
          {' '}
          · {low - lowRead} low-signal{lowRead ? ` (+${lowRead} read)` : ''}
        </Text>
      )}
    </Text>
  );
}

const CODE_KINDS: DiffLine['kind'][] = ['add', 'del', 'context'];

/** A row's spans cut at the word cursor's edges, the word's pieces marked. */
function splitAt<S extends { text: string }>(spans: S[], word: Word | undefined): Array<S & { word?: boolean }> {
  if (!word) return spans;
  const out: Array<S & { word?: boolean }> = [];
  let at = 0;
  for (const sp of spans) {
    const end = at + sp.text.length;
    const cuts = [at, Math.min(end, Math.max(at, word.start)), Math.min(end, Math.max(at, word.end)), end];
    for (let k = 0; k < 3; k++) {
      if (cuts[k + 1] > cuts[k]) out.push({ ...sp, text: sp.text.slice(cuts[k] - at, cuts[k + 1] - at), word: k === 1 });
    }
    at = end;
  }
  return out;
}

/** Word wrap for the annotation pane; the comment is prose and must stay readable. */
export function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  // an agent's comment quotes code, so it carries tabs too — and a tab here
  // overflows this pane the same way it overflowed the diff's
  for (const paragraph of expandTabs(text).split('\n')) {
    if (!paragraph.trim()) {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of paragraph.split(' ')) {
      const next = line ? `${line} ${word}` : word;
      if (next.length > width) {
        if (line) out.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/** A finding with no `by` is the agent's; a line with no finding yet is yours to write. */
function authorOf(finding: ReviewFinding | undefined): 'you' | 'agent' {
  if (!finding) return 'you';
  return finding.by === 'you' ? 'you' : 'agent';
}

/** What the author choice means for the signoff, in the words the pane shows. */
function signedNote(by: 'you' | 'agent', severity: Severity, signing: { signoff?: string; scope: 'all' | 'body' }): string {
  if (severity === 'info') return 'never posted, so never signed';
  if (!signing.signoff?.trim()) return by === 'you' ? 'your words' : 'no prSignoff is set, so nothing is signed';
  if (by === 'you') return 'posted as yours, unsigned';
  return signing.scope === 'all' ? 'signed with your prSignoff' : 'the review body carries the prSignoff';
}
