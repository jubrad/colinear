import { Box, Text, useInput } from 'ink';
import { execFile } from 'node:child_process';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useReviews, useTasks } from '../core/hooks.js';
import { lastReviewed, parsePrSpec, reviewId } from '../core/reviews.js';
import { reviewIsStale } from '../core/staleness.js';
import { store } from '../core/store.js';
import { weightyFindings, type PrRef, type PrWork, type Review, type Task } from '../core/types.js';
import { workTree, type WorkGroup } from './pullswork.js';
import { repoExcluded } from '../core/repofilter.js';
import { feedbackTally, isLocalDraft, isOpenRequest, isReviewedByYou, mergeWhenReadyStep, PULLS_FOLDED_BY_DEFAULT, needsAction, prSection, PULLS_SECTIONS, PULLS_STACK_SECTIONS, taskForPr, type PullsSection, type MyPr, type MyPrsState, type PrThread, type ThreadState } from '../core/myprs.js';
import type { PrAction } from '../core/protocol.js';
import { age } from '../core/fleet.js';
import { REVIEW_COLORS, theme } from '../theme.js';
import { wrapText } from '../ui/AnnotatedDiff.js';
import { CommandBar } from '../ui/CommandBar.js';
import { useColinear, useViewSize } from '../ui/context.js';
import { cell, spinner } from '../ui/format.js';
import { useHeldIndex } from '../ui/held.js';
import { KeyMenu, type KeyMenuDef } from '../ui/KeyMenu.js';
import { HandoffHistory } from '../ui/HandoffHistory.js';
import { attachTo } from '../core/attach.js';
import { stackLines, toggled, type StackedLine, type StackLine } from '../ui/stacks.js';
import { stackOrder } from '../core/reviews.js';
import { Popup } from '../ui/Popup.js';
import { SessionChat } from '../ui/SessionChat.js';
import { TextArea } from '../ui/TextArea.js';
import { SortBar } from '../ui/SortBar.js';
import { freshness } from './ReviewsView.js';
import { reviewMenu, type ReviewMenuItem } from '../core/reviewmenu.js';
import { useTaskActions } from './taskActions.js';
import { authorSession, authorSessions, handoffPlan, sessionTag } from '../core/prhandoff.js';
import type { PrSession } from '../core/prsessions.js';

/** Wide enough for the list and the threads side by side. */
const SPLIT_MIN = 150;
/** How often the list is read again while the view is open. */
const REFRESH_MS = 120_000;

const STATE_GLYPH: Record<ThreadState, string> = { open: '●', outdated: '↺', answered: '↩', resolved: '✓' };
const stateColor = (s: ThreadState) =>
  s === 'open' ? theme.warn : s === 'outdated' ? theme.info : s === 'answered' ? theme.accent : theme.ok;

/** `3m ago`, or `just now` — age() says `now` for the first minute */
const ago = (at: number, now: number) => (age(at, now) === 'now' ? 'just now' : `${age(at, now)} ago`);
const ciText = (ci?: string) => (ci === 'SUCCESS' ? '✓ ci' : ci === 'FAILURE' || ci === 'ERROR' ? '✗ ci' : ci ? '… ci' : '');
const ciColor = (ci?: string) => (ci === 'SUCCESS' ? theme.ok : ci === 'FAILURE' || ci === 'ERROR' ? theme.err : theme.dim);
// merge when ready outranks the verdict in the column: it is what happens next
const decisionText = (pr: MyPr) =>
  pr.queued ? 'queued' : pr.autoMerge ? 'auto' : pr.reviewDecision === 'APPROVED' ? 'approved' : pr.reviewDecision === 'CHANGES_REQUESTED' ? 'changes' : pr.isDraft ? 'draft' : 'in review';
const decisionColor = (pr: MyPr) =>
  pr.queued || pr.autoMerge ? theme.merged : pr.reviewDecision === 'APPROVED' ? theme.ok : pr.reviewDecision === 'CHANGES_REQUESTED' ? theme.err : theme.dim;

/**
 * `:pulls` — every PR you have open, wherever it is: its state, its review
 * feedback and where each piece of it stands, and the colinear task that
 * opened it. From here you talk to that task's agent (`M`, `s`), hand it the
 * open feedback (`a`), answer a reviewer yourself (`c`), and promote or merge
 * the PR (`d`, `!`). Replies, promoting and merging are gh calls you confirm;
 * nothing here is done by an agent on GitHub.
 */
/** The :pulls filter, kept for this run of the TUI so it survives leaving the view and coming back. */
let lastQuery = '';

export function PrsView(props: { param?: string }) {
  const ctx = useColinear();
  const pane = useViewSize();
  const tasks = useTasks();
  /** colinear's local review of each PR, if it has one — what the LOCAL column draws */
  const reviews = useReviews();
  const localOf = useMemo(() => {
    const byId = new Map(reviews.map((r) => [r.id, r]));
    return (pr: MyPr) => byId.get(reviewId(pr.repository, pr.number));
  }, [reviews]);
  const actions = useTaskActions();
  const [state, setState] = useState<MyPrsState>({ prs: [], at: 0, loading: true });
  const [cursor, setCursor] = useState(0);
  const [focus, setFocus] = useState<'list' | 'threads'>('list');
  const [threadIdx, setThreadIdx] = useState(0);
  // the filter outlives the view: enter on a PR leaves :pulls for its diff and
  // workspace, and esc back should land on the same search, not the whole list
  const [query, setQueryState] = useState(() => lastQuery);
  const setQuery = (q: string) => {
    lastQuery = q;
    setQueryState(q);
  };
  const [filtering, setFiltering] = useState(false);
  /** `I`: the import prompt — a PR by owner/repo#123 or its URL */
  const [importing, setImporting] = useState(false);
  /**
   * A PR asked for by name (`I`, or `:reviews owner/repo#123`): the list is
   * searched for it, and if neither your PRs nor the review list hold it, it
   * is added to the review list — once, after your PRs have been read, so
   * your own PR is found rather than adopted.
   */
  const [wanted, setWanted] = useState<{ id: string; spec: string; adopted?: boolean }>();
  /** `h`: the PRs quiet past hideStaleDays */
  const [showQuiet, setShowQuiet] = useState(false);
  /** `,`: the sort bar */
  const [sorting, setSorting] = useState(false);
  /**
   * The order within each section, remembered. Unset is each section's own:
   * requests by how long they have waited (oldest first), what you reviewed
   * and your own PRs by latest activity. `updated` is GitHub's last activity
   * on the PR, `repo` the repository then the number.
   */
  /** `v`: your own PRs in one section with each stack whole, or split by state (the default) */
  const stacked = ctx.ui.pullsLayout === 'stacks';
  /** `v` again: every PR under its initiative, project and parent issue */
  const byWork = ctx.ui.pullsLayout === 'work';
  const sortKey = ctx.ui.pullsSort;
  const sortDesc = Boolean(ctx.ui.pullsSortDesc);
  const ordered = <T extends { repository: string; number: number; updatedAt: string }>(list: T[]): T[] => {
    if (!sortKey) return list;
    const cmp = (a: T, b: T) => (sortKey === 'updated' ? a.updatedAt.localeCompare(b.updatedAt) : a.repository.localeCompare(b.repository) || a.number - b.number);
    const out = [...list].sort(cmp);
    return sortDesc ? out.reverse() : out;
  };
  // a gh call through the daemon (action), or a review send that has its own call (run)
  const [confirm, setConfirm] = useState<{ action?: PrAction; run?: () => void; text: string }>();
  const [replying, setReplying] = useState<{ pr: MyPr; thread: PrThread }>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState<string>();
  /** `e`: which of a PR's sessions its review goes to, when it is not the first */
  const [picked, setPicked] = useState<Record<string, string>>({});

  /** the PRs on the rows drawn last: what a read asks GitHub about first */
  const onScreen = useRef<string[]>([]);
  /** the held list has arrived, so the rows on screen are known and a read can start with them */
  const [primed, setPrimed] = useState(false);
  const load = (refresh: boolean) => void ctx.dispatcher.myPrs(refresh, refresh ? onScreen.current : undefined).then(setState);
  useEffect(() => {
    // the daemon's held list at once — cached on disk, so it is there even
    // after a restart — and every step of a read as it lands
    const off = ctx.dispatcher.onMyPrs(setState);
    void ctx.dispatcher.myPrs(false).then((held) => {
      setState(held);
      setPrimed(true);
    });
    return off;
  }, []);
  useEffect(() => {
    if (!primed) return;
    // rendered on the held list by now, so onScreen names the rows you see
    load(true);
    const t = setInterval(() => load(true), REFRESH_MS);
    return () => clearInterval(t);
  }, [primed]);
  /** the `r` menu, and the hand-off history it opens, over the list */
  const [menu, setMenu] = useState<KeyMenuDef>();
  const [history, setHistory] = useState<string>();
  /** `M` on a PR no colinear task opened: the conversation with the session behind it, by PR id */
  const [chatting, setChatting] = useState<string>();
  useEffect(() => ctx.setCapture(filtering || importing || sorting || Boolean(replying) || Boolean(menu) || Boolean(history) || Boolean(chatting)), [filtering, importing, sorting, replying, menu, history, chatting]);
  useEffect(() => () => ctx.setCapture(false), []);

  const quietMs = ctx.cfg.hideStaleDays.reviews * 86_400_000;
  const hour = Math.floor(ctx.now / 3_600_000) * 3_600_000;
  const excluded = (repository: string) => repoExcluded(ctx.cfg.excludeRepos, repository);
  const quiet = (pr: MyPr) => quietMs > 0 && hour - Date.parse(pr.updatedAt) > quietMs;
  const matched = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return state.prs.filter((pr) => {
      if (excluded(pr.repository)) return false;
      if (!showQuiet && quiet(pr)) return false;
      if (!terms.length) return true;
      const task = taskForPr(pr, tasks);
      const hay = `${pr.id} ${pr.title} ${pr.headRefName} ${task?.issue.identifier ?? ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [state.prs, query, showQuiet, tasks, hour, ctx.cfg.excludeRepos]);
  /** stacks folded to their header line (`z`, or enter on the header) */
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  /**
   * The lines the list draws: a PR on its own, or a stack of them — a PR
   * whose base is another of yours, in the same repo — under a header, bottom
   * first, the same as :reviews. A stack keeps its bottom PR's place.
   */
  /**
   * Local drafts: a task's branch while colinear reviews it before the push
   * (taskReviews.beforePush), with no PR yet. Listed first, read against the
   * base it will open its PR on, with the same hand-off trail a PR's review
   * keeps — which its PR inherits once it opens.
   */
  const drafts = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return tasks.filter((t) => {
      if (!isLocalDraft(t)) return false;
      const hay = `${t.issue.identifier} ${t.issue.title}`.toLowerCase();
      return terms.every((x) => hay.includes(x));
    });
  }, [tasks, query]);
  /**
   * Others' PRs: the ones wanting your review — by name, through a team, or
   * added by you — oldest request first, and the ones you have reviewed. `h`
   * brings back the quiet ones and the ones you hid with `H`, as it does your
   * own quiet PRs.
   */
  const { requests, reviewed } = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = (r: Review) =>
      !excluded(r.repository) &&
      (showQuiet || !reviewIsStale(r, ctx.cfg.hideStaleDays.reviews, hour)) && terms.every((x) => `${r.id} ${r.title} ${r.author} ${r.headRefName}`.toLowerCase().includes(x));
    const asked = (r: Review) => Date.parse(r.requestedAt ?? r.createdAt ?? r.updatedAt);
    return {
      requests: ordered(reviews.filter((r) => isOpenRequest(r, showQuiet) && shown(r)).sort((a, b) => asked(a) - asked(b))),
      reviewed: ordered(reviews.filter((r) => isReviewedByYou(r, showQuiet) && shown(r)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))),
    };
  }, [reviews, query, showQuiet, hour, sortKey, sortDesc, ctx.cfg.excludeRepos]);
  /** sections folded to their header (enter on it, or `z` from inside), kept across visits */
  const folded = new Set<string>(ctx.ui.pullsFolded ?? PULLS_FOLDED_BY_DEFAULT);
  const fold = (key: PullsSection) => ctx.setUi({ pullsFolded: [...toggled(folded, key)] });
  /**
   * The lines the list draws, under foldable section headers: review requests
   * (yours, then your team's, oldest request first), your tasks' local drafts,
   * then your PRs by state. Within a section, a PR built on another of yours
   * stacks under it, as in :reviews; a stack whose PRs are in different states
   * is drawn in each section it touches.
   */
  /** the by-work layout's groups folded to their header, kept across visits */
  const workFolded = new Set<string>(ctx.ui.pullsWorkFolded ?? []);
  const foldWork = (key: string) => ctx.setUi({ pullsWorkFolded: [...toggled(workFolded, key)] });
  /**
   * Where each PR sits in the plan, asked of the tracker (through the daemon,
   * which holds the answers for a while) whenever the by-work layout is up
   * and the set of PRs changes. Undefined for a PR not read yet.
   */
  const [work, setWork] = useState<Record<string, PrWork | null>>({});
  const [workError, setWorkError] = useState<string>();
  const [workReading, setWorkReading] = useState(false);
  const workRefs = useMemo<PrRef[]>(() => {
    if (!byWork) return [];
    return [
      ...requests.map((r) => ({ id: r.id, url: r.url, branch: r.headRefName, title: r.title })),
      ...matched.map((pr) => ({ id: pr.id, url: pr.url, branch: pr.headRefName, title: pr.title })),
      ...reviewed.map((r) => ({ id: r.id, url: r.url, branch: r.headRefName, title: r.title })),
    ];
  }, [byWork, requests, matched, reviewed]);
  const workKey = workRefs.map((r) => r.id).sort().join(' ');
  const readWork = (fresh: boolean) => {
    if (!workRefs.length || !ctx.dispatcher.prWork) return;
    setWorkReading(true);
    void ctx.dispatcher.prWork(workRefs, fresh).then((r) => {
      setWork((w) => ({ ...w, ...r.work }));
      setWorkError(r.error);
      setWorkReading(false);
    });
  };
  useEffect(() => {
    if (byWork) readWork(false);
  }, [byWork, workKey]);
  const { rows, sectionAt, totals } = useMemo(() => {
    const out: PullsLine[] = [];
    const at: PullsSection[] = [];
    const counts = {} as Record<PullsSection, number>;
    if (byWork) {
      // what was asked of you first, then your own, then what you reviewed — the
      // order each group lists its PRs in; local drafts go under their own issue
      const entries = [
        ...requests.map((r) => ({ work: work[r.id], line: { kind: 'req' as const, key: `req:${r.id}`, review: r } })),
        ...ordered(matched).map((pr) => ({ work: work[pr.id], line: { kind: 'pr' as const, item: pr } })),
        ...drafts.map((t) => ({ work: draftWork(t), line: { kind: 'draft' as const, key: `draft:${t.issue.id}`, task: t } })),
        ...reviewed.map((r) => ({ work: work[r.id], line: { kind: 'req' as const, key: `req:${r.id}`, review: r } })),
      ];
      // a search shows every match: folded groups open while one is typed
      const lines = workTree<PullsLine>(entries, query.trim() ? new Set() : workFolded);
      return { rows: lines, sectionAt: [] as PullsSection[], totals: counts };
    }
    // sorted before stacking: a stack keeps its PRs together at its bottom PR's place
    const mine = (s: PullsSection) => ordered(matched.filter((pr) => prSection(pr) === s));
    const members: Record<PullsSection, PullsLine[]> = {
      'review-you': requests.filter((r) => r.requestedVia !== 'team').map((r) => ({ kind: 'req' as const, key: `req:${r.id}`, review: r })),
      'review-team': requests.filter((r) => r.requestedVia === 'team').map((r) => ({ kind: 'req' as const, key: `req:${r.id}`, review: r })),
      local: drafts.map((t) => ({ kind: 'draft' as const, key: `draft:${t.issue.id}`, task: t })),
      drafts: stackLines(stackOrder(mine('drafts')), collapsed),
      waiting: stackLines(stackOrder(mine('waiting')), collapsed),
      action: stackLines(stackOrder(mine('action')), collapsed),
      ready: stackLines(stackOrder(mine('ready')), collapsed),
      reviewed: reviewed.map((r) => ({ kind: 'req' as const, key: `req:${r.id}`, review: r })),
      yours: stacked ? stackLines(stackOrder(ordered(matched)), collapsed) : [],
    };
    for (const { key, title } of stacked ? PULLS_STACK_SECTIONS : PULLS_SECTIONS) {
      const lines = members[key];
      const count = lines.filter((l) => l.kind !== 'stack').length;
      counts[key] = count;
      // a search shows every match: a folded section opens while one is typed
      const shut = folded.has(key) && !query.trim();
      out.push({ kind: 'section', key: `section:${key}`, section: key, title, count, collapsed: shut });
      at.push(key);
      if (shut) continue;
      for (const l of lines) {
        out.push(l);
        at.push(key);
      }
    }
    return { rows: out, sectionAt: at, totals: counts };
  }, [requests, reviewed, drafts, matched, collapsed, ctx.ui.pullsFolded, sortKey, sortDesc, stacked, query, byWork, work, ctx.ui.pullsWorkFolded]);
  const quietCount = state.prs.filter((pr) => !excluded(pr.repository) && quiet(pr)).length;
  /** left out by the context's `excludeRepos`: counted in the header, so a missing PR has an explanation */
  const excludedCount = state.prs.filter((pr) => excluded(pr.repository)).length + reviews.filter((r) => isOpenRequest(r) && excluded(r.repository)).length;

  // the cursor stays on its PR as the list is read again and re-sorts
  const at = useHeldIndex(rows, cursor, setCursor, (l) => (l.kind === 'pr' ? l.item.id : l.key));
  // the list opens on its first PR, not on the header above it — once; after
  // that the cursor is yours, and a header is somewhere you can go
  const placed = useRef(false);
  useEffect(() => {
    if (placed.current || props.param) return;
    const first = rows.findIndex((l) => l.kind !== 'section' && l.kind !== 'group');
    if (first === -1) return;
    placed.current = true;
    setCursor(first);
  }, [rows]);
  /** search the list for a PR by name, adding it to the review list if nothing holds it */
  const findPr = (spec: string) => {
    const text = spec.trim();
    if (!text) return;
    const pr = parsePrSpec(text);
    if (!pr) {
      // not a PR: an ordinary search
      setQuery(text);
      return;
    }
    const id = reviewId(pr.repository, pr.number);
    setQuery(id);
    // asked for by name: a quiet or hidden PR is still the one you meant
    setShowQuiet(true);
    setWanted({ id, spec: text });
  };
  /** found as it is: one of yours, or a review held and live — not hidden, not staled off the list */
  const ownedOrHeld = (id: string) => {
    const want = id.toLowerCase();
    if (state.prs.some((p) => p.id.toLowerCase() === want)) return true;
    const held = reviews.find((r) => r.id.toLowerCase() === want);
    // adopting a hidden or stale one is what brings it back
    return Boolean(held && !held.hidden && held.status !== 'stale');
  };
  useEffect(() => {
    if (!wanted || wanted.adopted || state.loading || !primed) return;
    if (ownedOrHeld(wanted.id)) return;
    setWanted({ ...wanted, adopted: true });
    ctx.toast(`${wanted.id}: adding it to the review list…`, 'info');
    ctx.dispatcher.adoptReview(wanted.spec);
  }, [wanted, state.loading, state.prs, reviews, primed]);
  // once it is on the list, the cursor lands on it
  useEffect(() => {
    if (!wanted) return;
    const want = wanted.id.toLowerCase();
    const idx = rows.findIndex((l) => (l.kind === 'pr' ? l.item.id : l.kind === 'req' ? l.review.id : '').toLowerCase() === want);
    if (idx === -1) return;
    setCursor(idx);
    setWanted(undefined);
  }, [wanted, rows]);
  // :pulls owner/repo#123 lands on that PR (the global finder opens it so), once;
  // `find:<spec>` — what `:reviews owner/repo#123` opens — searches for it
  const applied = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!props.param || applied.current === props.param) return;
    if (props.param.startsWith('find:')) {
      applied.current = props.param;
      findPr(props.param.slice(5));
      return;
    }
    const want = props.param.toLowerCase();
    // `draft:APP-12` — a task's local draft, from its `v r`
    const idx = rows.findIndex((l) =>
      l.kind === 'pr' ? l.item.id.toLowerCase() === want
        : l.kind === 'req' ? l.review.id.toLowerCase() === want
          : l.kind === 'draft' && `draft:${l.task.issue.identifier}`.toLowerCase() === want,
    );
    if (idx === -1) return;
    applied.current = props.param;
    setCursor(idx);
  }, [props.param, rows]);
  const atLine = rows[Math.min(at, Math.max(0, rows.length - 1))];
  /** the PR the keys act on; none on a stack's header, where enter and z fold it */
  const selected = atLine?.kind === 'pr' ? atLine.item : undefined;
  /** a local draft: a task's branch under review before it pushes */
  const localDraft = atLine?.kind === 'draft' ? atLine.task : undefined;
  /** a review asked of you or your team */
  const request = atLine?.kind === 'req' ? atLine.review : undefined;
  const task = selected ? taskForPr(selected, tasks) : localDraft;
  const threads = selected?.threads ?? [];
  const agents = authorSessions(selected?.sessions);
  const agent = selected ? (agents.find((s) => s.id === picked[selected.id]) ?? agents[0]) : undefined;
  const thread = threads[Math.min(threadIdx, Math.max(0, threads.length - 1))];
  useEffect(() => {
    setThreadIdx(0);
    if (!selected?.threads.length) setFocus('list');
  }, [selected?.id]);

  /** a menu pick: run it, or — with `confirmMenuActions` on — ask first */
  const confirmOr = (c: { action?: PrAction; run?: () => void; text: string }) => (ctx.cfg.confirmMenuActions ? setConfirm(c) : c.run ? c.run() : act(c.action!));
  const act = (action: PrAction) => {
    setBusy(`${action.kind === 'reply' ? 'replying' : action.kind === 'ready' ? 'marking ready' : action.kind === 'merge' ? 'merging' : action.kind === 'auto-merge' ? (action.enable ? 'turning on merge when ready' : 'turning off merge when ready') : action.kind === 'reviewToAgent' ? 'starting the review' : action.kind === 'review' ? 'starting the pre-review' : 'handing the feedback over'}…`);
    void ctx.dispatcher.prAction(action).then((r) => {
      setBusy(undefined);
      ctx.toast(r.text, r.ok ? 'ok' : 'err');
      if (r.ok) load(false);
    });
  };

  /** a post or merge menu pick on someone else's PR: the same calls the workspace makes */
  const sendFromMenu = (r: Review, i: ReviewMenuItem) => {
    const a = i.action;
    if (a.kind === 'merge') return act({ kind: 'merge', repository: r.repository, number: r.number });
    if (a.kind === 'auto-merge') return act({ kind: 'auto-merge', repository: r.repository, number: r.number, enable: a.enable });
    const again = a.force ? ' again' : '';
    ctx.toast(a.kind === 'post' ? `posting to ${r.id}${again}…` : a.kind === 'approve' ? `approving ${r.id}${again}…` : `requesting changes on ${r.id}${again}…`, 'info');
    if (a.kind === 'post') ctx.dispatcher.postReview(r.id, a.force);
    else ctx.dispatcher.reviewVerdict(r.id, a.kind, a.force);
  };

  useInput(
    (input, key) => {
      if (confirm) {
        if (input === 'y' || key.return) (confirm.run ? confirm.run() : act(confirm.action!));
        setConfirm(undefined);
        return;
      }
      if (focus === 'threads') {
        if (key.upArrow || input === 'i') return setThreadIdx((n) => Math.max(0, n - 1));
        if (key.downArrow || input === 'k') return setThreadIdx((n) => Math.min(threads.length - 1, n + 1));
        if (key.escape || input === 'j' || key.leftArrow) return setFocus('list');
      } else {
        if (key.upArrow || input === 'i') setCursor(Math.max(0, at - 1));
        if (key.downArrow || input === 'k') setCursor(Math.min(rows.length - 1, at + 1));
        if (input === 'g') setCursor(0);
        if (input === 'G') setCursor(Math.max(0, rows.length - 1));
        if ((input === 'l' || key.rightArrow) && threads.length) return setFocus('threads');
      }
      // a stack folds to its header and back: enter on the header, z anywhere in it
      if (focus === 'list' && (input === 'z' || (key.return && (atLine?.kind === 'stack' || atLine?.kind === 'section' || atLine?.kind === 'group')))) {
        if (atLine?.kind === 'section') return fold(atLine.section);
        if (atLine?.kind === 'group') return foldWork(atLine.key);
        if (byWork) {
          // z on a PR folds the group it is in, and the cursor goes to its header
          for (let i = at - 1; i >= 0; i--) {
            const l = rows[i];
            if (l.kind === 'group') {
              setCursor(i);
              foldWork(l.key);
              break;
            }
          }
          return;
        }
        const stack = atLine?.kind === 'stack' ? atLine : atLine?.kind === 'pr' ? atLine.stack : undefined;
        if (stack) {
          // folding from inside it leaves the cursor on the header
          if (!stack.collapsed && atLine?.kind === 'pr') setCursor(rows.indexOf(stack));
          setCollapsed((c) => toggled(c, stack.key));
          return;
        }
        // z on any other row folds its section, and the cursor goes to the header
        const section = sectionAt[at];
        if (section) {
          setCursor(rows.findIndex((l) => l.kind === 'section' && l.section === section));
          fold(section);
        }
        return;
      }
      if (input === '/') return setFiltering(true);
      if (input === 'I') return setImporting(true);
      if (input === ',' || input === 'S') return setSorting(true);
      if (input === 'v') {
        // by state → stacks → by work → by state
        const next = byWork ? undefined : stacked ? 'work' : 'stacks';
        ctx.setUi({ pullsLayout: next });
        return ctx.toast(
          next === 'work'
            ? 'every PR under its initiative, project and parent issue'
            : next === 'stacks'
              ? 'your PRs in one list, each stack whole'
              : 'your PRs by state: drafts, waiting, needs action, ready',
        );
      }
      if (input === 'u') {
        load(true);
        if (byWork) readWork(true);
        ctx.dispatcher.pollReviews();
        return ctx.toast('reading your PRs again', 'info');
      }
      if (input === 'h') return setShowQuiet((v) => !v);
      // a review request: reading and reviewing it is :reviews' job, so the keys go there
      if (request && focus === 'list') {
        if (key.return) return ctx.navigate('reviews', `diff:${request.id}`);
        if (input === 'o') {
          execFile('open', [request.url], () => {});
          return;
        }
        if (input === 'r') {
          setMenu({
            key: 'r',
            title: `review ${request.id}`,
            items: [
              {
                key: 'r',
                label: "pre-review it: colinear's agent reads it and drafts the comments, for you to edit and post",
                disabled: localState(request, ctx.now)?.live ? `${request.id} is already being reviewed` : undefined,
                run: () => {
                  ctx.dispatcher.startReview(request.id);
                  ctx.toast(`pre-reviewing ${request.id} — :reviews has it`, 'info');
                },
              },
              { key: 'c', label: 'custom: pick the model and give it instructions first (in its workspace)', run: () => ctx.navigate('reviews', request.id) },
              { key: 'h', label: `history: what went to its author and what came back${request.handoffs?.length ? ` (${request.handoffs.length})` : ''}`, disabled: request.handoffs?.length ? undefined : 'nothing has gone to its author', run: () => setHistory(request.id) },
            ],
          });
          return;
        }
        // the post and merge menus, right here: the PR is already under the
        // cursor, so `p p` posts — no detour through its workspace first. The
        // items are core/reviewmenu.ts's, the same the workspace and @ press
        if (input === 'p' || input === 'm') {
          const items = reviewMenu(request)
            .filter((i) => i.keys.startsWith(`${input} `))
            .map((i) => ({ key: i.keys.slice(2), label: i.label, disabled: i.disabled, run: () => confirmOr({ text: i.ask, run: () => sendFromMenu(request, i) }) }));
          setMenu(
            input === 'p'
              ? { key: 'p', title: `post to ${request.id}`, items: [...items, { key: 'n', label: `${request.note ? 'edit the' : 'write a'} note that rides along (in its workspace)`, run: () => ctx.navigate('reviews', request.id) }] }
              : { key: 'm', title: `merge ${request.id}`, items },
          );
          return;
        }
        // the review's own page: its document, the menus, chat — everything but the list
        if (input === 'w') return ctx.navigate('reviews', request.id);
        if (input === 'd') return ctx.navigate('reviews', `doc:${request.id}`);
        if (input === 'x') {
          if (!localState(request, ctx.now)?.live) return ctx.toast(`no review of ${request.id} is running`, 'info');
          ctx.dispatcher.cancelReview(request.id);
          return ctx.toast(`cancelling the review of ${request.id}`, 'info');
        }
        if (input === 'H') {
          // a review write: the mirror forwards it to the daemon. Until the PR moves again
          const hide = !request.hidden;
          store.updateReview(request.id, { hidden: hide || undefined, hiddenSince: hide ? request.updatedAt : undefined });
          return ctx.toast(hide ? `hid ${request.id} until there is new activity on it — h shows hidden ones` : `${request.id} is back`, 'info');
        }
        if (['M', 'a', 'c', 's'].includes(input)) return ctx.toast(`${request.id} is ${request.author}'s — enter reads it, r reviews it, w opens its workspace`, 'info');
        return;
      }
      if (localDraft && focus === 'list') {
        const ident = localDraft.issue.identifier;
        // its code: the task's diff against its base, with the local review's findings beside it
        if (key.return) return ctx.navigate('diff', ident);
        if (input === 't') return ctx.navigate('task', ident);
        if (input === 'r') {
          const n = localDraft.handoffs?.length ?? 0;
          setMenu({
            key: 'r',
            title: `review ${ident} (not pushed yet)`,
            items: [
              {
                key: 'h',
                label: `history: what colinear's local review handed its agent, and what came back${n ? ` (${n})` : ''}`,
                disabled: n ? undefined : `${ident} has had no review round handed back yet`,
                run: () => setHistory(`draft:${localDraft.issue.id}`),
              },
            ],
          });
          return;
        }
        if (['M', 's', 'x'].includes(input)) return actions.handleKey(input, key, localDraft);
        if (['o', 'm', 'a', 'c'].includes(input)) return ctx.toast(`${ident} has no PR yet — it opens one once its local review is done`, 'info');
        return;
      }
      if (!selected) return;
      const ref = { repository: selected.repository, number: selected.number };
      // enter: its code, in :reviews' annotated diff — added there if it is not
      // on the list, checked out to read if nothing has been (no agent runs)
      if (key.return && focus === 'list') return ctx.navigate('reviews', `diff:${reviewId(selected.repository, selected.number)}`);
      if (input === 'o') {
        execFile('open', [selected.url], () => {});
        return;
      }
      // c, not R: the app's global handler owns R (reload the frontend)
      if (input === 'c') {
        if (!thread) return ctx.toast('no review thread to reply to — l walks them', 'info');
        setDraft('');
        return setReplying({ pr: selected, thread });
      }
      if (input === 'a') {
        if (!task) return ctx.toast(`no colinear task opened ${selected.id}`, 'info');
        const open = threads.filter((t) => t.state === 'open' || t.state === 'outdated').length;
        if (!open) return ctx.toast('nothing open to address', 'info');
        return setConfirm({ action: { kind: 'address', ...ref }, text: `hand ${open} open thread${open === 1 ? '' : 's'} on ${selected.id} to ${task.issue.identifier}'s agent?` });
      }
      // review it here, and send what it finds to whoever wrote it
      const reviewLocal = () => {
        if (!task && !agent) {
          return ctx.toast(
            selected.sessions === undefined ? `still looking for the sessions behind ${selected.id}` : `no colinear task or agent session behind ${selected.id} to send a review to`,
            'info',
          );
        }
        const to = task ? `${task.issue.identifier}'s agent` : `${sessionTag(agent!)} (${agent!.via})`;
        const live = !task && ctx.now - agent!.updatedAt < 10 * 60_000 ? ` — it was active ${age(agent!.updatedAt, ctx.now)} ago; if it is open in a terminal, finish there first` : '';
        // a review already made of this head goes as it is; one already sent is not sent twice
        const local = localOf(selected);
        const plan = handoffPlan(local);
        if (plan === 'sent') return ctx.toast(`${selected.id}: its review already went to ${local?.handoff?.to ?? to}, and nothing has been pushed since`, 'info');
        // a session active in the last ten minutes may still be open in a
        // terminal: resuming it here would make a second writer, so that one
        // asks whatever confirmMenuActions says
        return (live ? setConfirm : confirmOr)({
          action: { kind: 'reviewToAgent', ...ref, session: task ? undefined : { runtime: agent!.runtime, id: agent!.id } },
          text: plan === 'send'
            ? `send the review colinear already made of ${selected.id} (${plural(weightyFindings(local?.findings).length, 'finding')}) to ${to}${live}?`
            : `review ${selected.id} locally, then send the findings to ${to}${live}?`,
        });
      };
      if (input === 'r') {
        const local = localOf(selected);
        const rounds = local?.handoffs?.length ?? 0;
        setMenu({
          key: 'r',
          title: `review ${selected.id}`,
          items: [
            { key: 'l', label: `local: review it here and send the findings to ${task ? `${task.issue.identifier}'s agent` : agent ? sessionTag(agent) : 'the agent that wrote it'}`, run: reviewLocal },
            { key: 'r', label: 'remote: pre-review it in :reviews, to post on GitHub', run: () => act({ kind: 'review', ...ref }) },
            {
              key: 'h',
              label: `history: what went to its author and what came back${rounds ? ` (${rounds})` : ''}`,
              disabled: local ? undefined : `${selected.id} has no review yet — r l makes one and sends it`,
              run: () => setHistory(local!.id),
            },
          ],
        });
        return;
      }
      if (input === 'e') {
        if (task) return ctx.toast(`${task.issue.identifier} opened ${selected.id}: its review goes to that task`, 'info');
        if (agents.length < 2) return ctx.toast(agents.length ? `${sessionTag(agents[0])} is the only session behind ${selected.id}` : `no agent session behind ${selected.id}`, 'info');
        const next = agents[(agents.indexOf(agent!) + 1) % agents.length];
        setPicked((p) => ({ ...p, [selected.id]: next.id }));
        return ctx.toast(`review goes to ${sessionTag(next)} (${next.via}): ${next.title}`, 'info');
      }
      // shipping it — ready, merge, merge when ready — is one menu, `m`: all
      // three reach GitHub, and a prefix keeps them a deliberate key away
      if (input === 'm') {
        const verdict = `${selected.reviewDecision !== 'APPROVED' ? ' — it is not approved' : ''}${selected.ci && selected.ci !== 'SUCCESS' ? ` — CI is ${selected.ci.toLowerCase()}` : ''}`;
        const when = mergeWhenReadyStep(selected);
        setMenu({
          key: 'm',
          title: `ship ${selected.id}`,
          items: [
            {
              key: 'r',
              label: 'ready for review',
              disabled: selected.isDraft ? undefined : `${selected.id} is already ready for review`,
              run: () => confirmOr({ action: { kind: 'ready', ...ref }, text: `mark ${selected.id} ready for review?` }),
            },
            {
              key: 'm',
              label: `merge it now${verdict}`,
              disabled: selected.isDraft ? `${selected.id} is a draft — m r marks it ready first` : undefined,
              run: () => confirmOr({ action: { kind: 'merge', ...ref }, text: `merge ${selected.id}${verdict}?` }),
            },
            {
              key: 'w',
              label: when.enable === false ? 'merge when ready: turn it off' : 'merge when ready',
              disabled: when.toast,
              run: () => confirmOr({ action: { kind: 'auto-merge', ...ref, enable: when.enable! }, text: when.ask! }),
            },
          ],
        });
        return;
      }
      if (input === 't' && task) return ctx.navigate('task', task.issue.identifier);
      // the task's keys — message (M), its session menu (s) — on the task that opened it
      if (task && ['M', 's'].includes(input)) return actions.handleKey(input, key, task);
      // no colinear task: M talks to the agent session behind it instead — any
      // Claude Code or Codex session on this machine, colinear's or not
      if (!task && input === 'M') {
        if (agent) return setChatting(selected.id);
        return ctx.toast(selected.sessions === undefined ? `still looking for the sessions behind ${selected.id}` : `no colinear task or agent session behind ${selected.id} to message`, 'info');
      }
      if (!task && input === 's') ctx.toast(`no colinear task opened ${selected.id}`, 'info');
    },
    { isActive: !filtering && !importing && !sorting && !replying && !menu && !history && !chatting && !actions.busy && !ctx.cmdOpen },
  );

  const wide = pane.width >= SPLIT_MIN;
  const listWidth = wide ? Math.min(124, Math.floor(pane.width * 0.6)) : pane.width;
  const bodyHeight = Math.max(6, pane.height - 2 - (filtering || importing || sorting ? 1 : 0) - (confirm || busy ? 1 : 0));
  const listHeight = wide ? bodyHeight : Math.max(4, Math.min(rows.length + 1, Math.floor(bodyHeight / 2)));
  const previewHeight = wide ? bodyHeight : bodyHeight - listHeight;
  const visible = Math.max(1, listHeight - 1);
  const top = Math.max(0, Math.min(at - Math.floor(visible / 2), rows.length - visible));
  onScreen.current = rows.slice(top, top + visible).flatMap((l) => (l.kind === 'pr' ? [l.item.id] : l.kind === 'stack' && l.collapsed ? l.members.map((m) => m.id) : []));
  const titleWidth = Math.max(10, listWidth - 2 - FLAG_W - 20 - AGE_W - AGE_W - 9 - 6 - 10 - FEEDBACK_W - LOCAL_W);
  const running = matched.filter((pr) => localState(localOf(pr), ctx.now)?.live).length;

  return (
    <Box flexDirection="column" flexGrow={1}>
      <Text wrap="truncate">
        <Text bold color={theme.header}>
          pulls{' '}
        </Text>
        <Text dimColor>
          {requests.length} to review · {matched.length} of yours open
          {drafts.length ? ` · ${drafts.length} local draft${drafts.length === 1 ? '' : 's'}` : ''}
        </Text>
        {/* how old the list is, and while a read runs, that what is shown is
            the older one and how far the new one has got */}
        <Text color={state.loading && state.at ? theme.warn : undefined} dimColor={!(state.loading && state.at)}>
          {state.at ? ` · read ${ago(state.at, ctx.now)}` : ''}
          {state.loading ? (state.at ? ` · reading again: ${state.progress ?? 'reading'}…` : ` · first read: ${state.progress ?? 'reading'}…`) : ''}
        </Text>
        <Text dimColor>
          {running ? <Text color={REVIEW_COLORS.reviewing}> · {spinner(ctx.now)} {running} local review{running === 1 ? '' : 's'} running</Text> : null}
          {excludedCount ? ` · ${excludedCount} in excluded repos` : ''}
          {quietCount ? ` · ${quietCount} quiet ${ctx.cfg.hideStaleDays.reviews}d+ ${showQuiet ? 'shown (h hides)' : 'hidden (h shows)'}` : ''}
        </Text>
        {state.error ? <Text color={theme.err}> · {state.error}</Text> : null}
        <Text dimColor> · {byWork ? 'by work' : stacked ? 'stacks' : 'by state'} (v)</Text>
        {byWork && workReading ? <Text dimColor> · reading their issues…</Text> : null}
        {byWork && workError ? <Text color={theme.err}> · {workError}</Text> : null}
        <Text dimColor> · sort: </Text>
        <Text color={sortKey ? theme.accent : theme.dim}>{sortKey ? `${sortKey} ${sortDesc ? '↓' : '↑'}` : 'each section its own (,)'}</Text>
        {query ? <Text color={theme.accent}> /{query}</Text> : null}
      </Text>
      {sorting && (
        <SortBar
          options={[
            { key: 'sections', label: 'each section its own' },
            { key: 'updated', label: 'updated', prefersDesc: true },
            { key: 'repo', label: 'repo' },
          ]}
          current={sortKey ?? 'sections'}
          desc={sortDesc}
          onApply={(k, desc) => {
            ctx.setUi({ pullsSort: k === 'sections' ? undefined : (k as 'updated' | 'repo'), pullsSortDesc: k === 'sections' ? undefined : desc || undefined });
            setSorting(false);
          }}
          onCancel={() => setSorting(false)}
        />
      )}
      {filtering && (
        <CommandBar prefix="/" initial={query} onChange={setQuery} onSubmit={() => setFiltering(false)} onCancel={() => { setQuery(''); setFiltering(false); }} />
      )}
      {importing && (
        <CommandBar
          prefix="import PR "
          placeholder="owner/repo#123 or its URL — found in the list, or added to it"
          onSubmit={(v) => {
            setImporting(false);
            findPr(v);
          }}
          onCancel={() => setImporting(false)}
        />
      )}
      {(confirm || busy) && (
        <Text color={theme.warn} wrap="truncate">
          {busy ?? `${confirm!.text} y / any other key cancels`}
        </Text>
      )}
      <Box flexDirection={wide ? 'row' : 'column'} marginTop={1} height={bodyHeight}>
        <Box flexDirection="column" width={listWidth} height={listHeight} flexShrink={0} overflow="hidden">
          <Text bold color={theme.header} wrap="truncate">
            {cell('', FLAG_W)}
            {cell('PR', 20)}
            {cell('UPD', AGE_W)}
            {cell('RAN', AGE_W)}
            {cell('BY', 9)}
            {cell('CI', 6)}
            {cell('REVIEW', 10)}
            {cell('FEEDBACK', FEEDBACK_W)}
            {cell('LOCAL', LOCAL_W)}
            TITLE
          </Text>
          {rows.slice(top, top + visible).map((line, i) => {
            const on = top + i === at;
            const lit = on && focus === 'list';
            if (line.kind === 'group') {
              const color = line.depth === 0 ? theme.key : line.depth === 1 ? theme.accent : theme.header;
              return (
                <Text key={line.key} wrap="truncate" inverse={lit} bold={line.depth < 2}>
                  {'  '.repeat(line.depth)}
                  <Text color={lit ? undefined : theme.key}>{line.collapsed ? '▸ ' : '▾ '}</Text>
                  <Text color={lit ? undefined : line.level === 'unlinked' || line.level === 'reading' ? theme.dim : color}>{line.title}</Text>
                  <Text dimColor={!lit}> {line.count}</Text>
                </Text>
              );
            }
            if (line.kind === 'section') {
              const color = line.section === 'action' ? theme.warn : line.section === 'ready' ? theme.ok : line.section.startsWith('review') ? theme.key : theme.header;
              return (
                <Text key={line.key} wrap="truncate" inverse={lit} bold>
                  <Text color={lit ? undefined : theme.key}>{line.collapsed ? '▸ ' : '▾ '}</Text>
                  <Text color={lit ? undefined : line.count ? color : theme.dim}>{line.title}</Text>
                  <Text dimColor={!lit}> {line.count}</Text>
                  <Text dimColor={!lit}>{line.collapsed && line.count ? '  (enter opens)' : ''}</Text>
                </Text>
              );
            }
            if (line.kind === 'req') {
              const r = line.review;
              const local = localState(r, ctx.now);
              const asked = r.requestedAt ?? r.createdAt ?? r.updatedAt;
              const others = r.othersReviewed?.length ?? 0;
              const flag = freshness(r);
              return (
                <Text key={line.key} wrap="truncate" inverse={lit} bold={on && !lit}>
                  <Text color={lit ? undefined : flag?.color}>{cell(flag?.glyph ?? '', FLAG_W)}</Text>
                  <Text color={lit ? undefined : r.isDraft ? theme.dim : undefined}>{cell(`${r.repository.split('/')[1]}#${r.number}`, 20)}</Text>
                  <AgeCells updated={r.updatedAt} review={r} now={ctx.now} lit={lit} />
                  <Text color={lit ? undefined : theme.dim}>{cell(r.author, 9)}</Text>
                  <Text color={lit ? undefined : theme.dim}>{cell('', 6)}</Text>
                  <Text color={lit ? undefined : theme.dim}>{cell(`asked ${age(Date.parse(asked), ctx.now)}`, 10)}</Text>
                  <Text color={lit ? undefined : theme.dim}>{cell(others ? `${others} other${others === 1 ? '' : 's'} reviewed` : '—', FEEDBACK_W)}</Text>
                  <Text color={lit ? undefined : local?.color}>{cell(local?.text ?? '', LOCAL_W)}</Text>
                  <Text>{cell(r.title, titleWidth)}</Text>
                </Text>
              );
            }
            if (line.kind === 'stack') return <PrStackHeader key={line.key} line={line} lit={lit} bold={on && !lit} />;
            if (line.kind === 'draft') {
              const d = line.task;
              const st = draftState(d);
              return (
                <Text key={line.key} wrap="truncate" inverse={lit} bold={on && !lit}>
                  {cell('', FLAG_W)}
                  <Text color={lit ? undefined : theme.dim}>{cell(`local → ${draftBase(d)}`, 20)}</Text>
                  {cell('', AGE_W * 2)}
                  <Text color={lit ? undefined : theme.accent}>{cell(d.issue.identifier, 9)}</Text>
                  <Text color={lit ? undefined : theme.dim}>{cell('—', 6)}</Text>
                  <Text color={lit ? undefined : theme.dim}>{cell('unpushed', 10)}</Text>
                  <Text color={lit ? undefined : theme.dim}>{cell(roundsText(d), FEEDBACK_W)}</Text>
                  <Text color={lit ? undefined : st.color}>{cell(st.text, LOCAL_W)}</Text>
                  <Text>{cell(d.issue.title, titleWidth)}</Text>
                </Text>
              );
            }
            const pr = line.item;
            const t = taskForPr(pr, tasks);
            // a stacked PR's number steps in under the one it is built on, inside its
            // own column, so every column after it stays put
            const mark = line.mark ?? '';
            const by = authorSession(pr.sessions);
            const mine = localOf(pr);
            const local = localState(mine, ctx.now);
            // the head comes from this read of the PR, fresher than the review's own poll
            const flag = mine && freshness({ ...mine, headSha: pr.headSha ?? mine.headSha });
            return (
              <Text key={pr.id} wrap="truncate" inverse={lit} bold={on && !lit}>
                <Text color={lit ? undefined : flag?.color}>{cell(flag?.glyph ?? '', FLAG_W)}</Text>
                {mark && <Text color={lit ? undefined : theme.dim}>{mark}</Text>}
                <Text color={lit ? undefined : pr.isDraft ? theme.dim : undefined}>{cell(`${pr.repository.split('/')[1]}#${pr.number}`, Math.max(6, 20 - mark.length))}</Text>
                <AgeCells updated={pr.updatedAt} review={mine} now={ctx.now} lit={lit} />
                <Text color={lit ? undefined : t ? theme.accent : theme.dim}>{cell(t?.issue.identifier ?? by?.runtime ?? '', 9)}</Text>
                <Text color={lit ? undefined : ciColor(pr.ci)}>{cell(ciText(pr.ci), 6)}</Text>
                <Text color={lit ? undefined : decisionColor(pr)}>{cell(decisionText(pr), 10)}</Text>
                <Text color={lit ? undefined : pr.threads.some((th) => th.state === 'open') ? theme.warn : theme.dim}>
                  {cell(feedbackTally(pr.threads) || '—', FEEDBACK_W)}
                </Text>
                <Text color={lit ? undefined : local?.color}>{cell(local?.text ?? '', LOCAL_W)}</Text>
                <Text>{cell(pr.title, titleWidth)}</Text>
              </Text>
            );
          })}
          {!state.at && state.loading && <Text dimColor>reading your PRs — the first read takes a while, later ones open on it at once…</Text>}
        </Box>
        {request && <RequestPreview review={request} width={wide ? pane.width - listWidth - 1 : pane.width} height={previewHeight} now={ctx.now} />}
        {atLine?.kind === 'group' && <GroupPreview group={atLine} width={wide ? pane.width - listWidth - 1 : pane.width} height={previewHeight} />}
        {atLine?.kind === 'section' && <SectionPreview section={atLine.section} count={atLine.count} width={wide ? pane.width - listWidth - 1 : pane.width} height={previewHeight} />}
        {localDraft && <DraftPreview task={localDraft} width={wide ? pane.width - listWidth - 1 : pane.width} height={previewHeight} now={ctx.now} />}
        {selected && (
          <PrPreview
            pr={selected}
            task={task?.issue.identifier}
            local={localOf(selected)}
            agent={agent}
            agents={agents.length}
            talking={Boolean(state.exchanges?.[selected.id]?.some((x) => x.state === 'sending'))}
            threads={threads}
            threadIdx={Math.min(threadIdx, Math.max(0, threads.length - 1))}
            focused={focus === 'threads'}
            width={wide ? pane.width - listWidth - 1 : pane.width}
            height={previewHeight}
            now={ctx.now}
          />
        )}
      </Box>
      {replying &&
        (() => {
          const w = Math.min(110, pane.width - 4);
          const h = 14;
          const first = replying.thread.comments[0];
          return (
            <Popup width={w} height={h} top={2} left={Math.max(0, Math.floor((pane.width - w) / 2))}>
              <Text bold color={theme.key} wrap="truncate">
                reply on {replying.pr.id} · {replying.thread.path ?? 'the PR'}
                {replying.thread.line ? `:${replying.thread.line}` : ''}
              </Text>
              <Text dimColor wrap="truncate">
                {first ? `${first.author}: ${first.body.replace(/\s+/g, ' ')}` : ''}
              </Text>
              <TextArea
                value={draft}
                onChange={setDraft}
                focus
                width={w - 4}
                height={h - 6}
                placeholder="your reply — posted as you, under this thread"
                onSubmit={() => {
                  const body = draft.trim();
                  const target = replying.thread.comments.at(-1) ?? replying.thread.comments[0];
                  setReplying(undefined);
                  if (!body || !target) return;
                  act({ kind: 'reply', repository: replying.pr.repository, number: replying.pr.number, commentId: target.id, body });
                }}
              />
              <ReplyKeys onCancel={() => setReplying(undefined)} />
            </Popup>
          );
        })()}
      {history &&
        (() => {
          const local = history.startsWith('draft:') ? tasks.find((t) => `draft:${t.issue.id}` === history) : undefined;
          const r = local ? { handoffs: local.handoffs } : reviews.find((x) => x.id === history);
          if (!r) return null;
          return (
            <HandoffHistory
              review={r}
              subject={local ? `${local.issue.identifier}, before the push` : undefined}
              onClose={() => setHistory(undefined)}
              onTask={(identifier) => {
                setHistory(undefined);
                ctx.navigate('task', identifier);
              }}
              onAttach={(round) => {
                setHistory(undefined);
                attachTo(
                  { id: '', identifier: round.to, sessionId: round.session!.id, worktree: round.session!.cwd, live: false, runtime: round.session!.runtime },
                  ctx.cfg,
                  () => {},
                  ctx.toast,
                  ctx.quit,
                );
              }}
            />
          );
        })()}
      {chatting &&
        (() => {
          const pr = state.prs.find((p) => p.id === chatting);
          const sessions = authorSessions(pr?.sessions);
          const to = (pr && (sessions.find((x) => x.id === picked[pr.id]) ?? sessions[0])) || undefined;
          if (!pr || !to) return null;
          const w = Math.min(120, pane.width - 4);
          const h = Math.max(14, pane.height - 2);
          return (
            <Popup width={w} height={h} top={1} left={Math.max(0, Math.floor((pane.width - w) / 2))}>
              <SessionChat
                title={`talk to the agent behind ${pr.id}`}
                to={sessionTag(to)}
                exchanges={state.exchanges?.[pr.id] ?? []}
                width={w - 4}
                height={h - 2}
                now={Date.now()}
                onClose={() => setChatting(undefined)}
                onSend={(text) =>
                  void ctx.dispatcher
                    .prAction({ kind: 'message', repository: pr.repository, number: pr.number, session: { runtime: to.runtime, id: to.id }, text })
                    .then((r) => !r.ok && ctx.toast(r.text, 'err'))
                }
              />
            </Popup>
          );
        })()}
      {/* last: absolute boxes paint in tree order */}
      {actions.modals}
      {menu && <KeyMenu menu={menu} onClose={() => setMenu(undefined)} />}
    </Box>
  );
}

/** The reply popup's footer, and its esc. */
function ReplyKeys(props: { onCancel: () => void }) {
  useInput((_input, key) => {
    if (key.escape) props.onCancel();
  });
  return <Text dimColor>ctrl-d posts it · enter starts a new line · esc cancels</Text>;
}

/** The selected PR: what it is, who has weighed in, and every review thread with where it stands. */
function PrPreview(props: {
  pr: MyPr;
  task?: string;
  /** colinear's local review of it, if any */
  local?: Review;
  agent?: PrSession;
  agents: number;
  /** a message sent with M is still being answered */
  talking?: boolean;
  threads: PrThread[];
  threadIdx: number;
  focused: boolean;
  width: number;
  height: number;
  now: number;
}) {
  const { pr, task, threads, threadIdx, focused } = props;
  const w = Math.max(20, props.width - 4);
  const h = Math.max(4, props.height - 2);
  const verdicts = pr.verdicts.map((v) => `${v.author} ${v.state.toLowerCase().replace('_', ' ')}`).join(', ');
  const local = localState(props.local, props.now);
  const ran = lastRan(props.local, props.now);
  const flag = props.local && freshness({ ...props.local, headSha: pr.headSha ?? props.local.headSha });
  const moved = flag?.glyph === '↻' ? flag : undefined;
  const head = (task ? 4 : 5) + (local ? 1 : 0);
  const sel = threads[threadIdx];
  // the selected thread's conversation, wrapped; the list above it gets what is left
  const convo = sel
    ? sel.comments.flatMap((c) => [`${c.author}${c.bot ? ' (bot)' : ''} · ${ago(Date.parse(c.at), props.now)}`, ...wrapText(c.body.trim(), w - 2).map((l) => `  ${l}`)])
    : [];
  const listRows = Math.max(1, Math.min(threads.length, Math.floor((h - head) / 2)));
  const convoRows = Math.max(0, h - head - listRows - 2);
  const tTop = Math.max(0, Math.min(threadIdx - Math.floor(listRows / 2), threads.length - listRows));
  return (
    <Box flexDirection="column" width={props.width} height={props.height} marginLeft={1} borderStyle="single" borderColor={focused ? theme.key : theme.border} paddingX={1} overflow="hidden">
      <Text bold wrap="truncate">
        {pr.id} {pr.title}
      </Text>
      <Text dimColor wrap="truncate">
        {pr.headRefName} → {pr.baseRefName} · {pr.isDraft ? 'draft' : 'ready'} · {decisionText(pr)} · updated {ago(Date.parse(pr.updatedAt), props.now)}
        {pr.mergeable === 'CONFLICTING' ? ' · conflicts' : ''}
        {!pr.isDraft && needsAction(pr) ? <Text color={theme.warn}> · needs action: {needsAction(pr)}</Text> : null}
        {pr.queued ? ' · in the merge queue' : pr.autoMerge ? ' · merges when ready (w turns it off)' : ''}
        {task ? <Text color={theme.accent}> · task {task} (M message · s session menu · a address · r review menu)</Text> : <Text> · no colinear task</Text>}
      </Text>
      {!task && (
        <Text wrap="truncate" dimColor>
          {props.agent ? (
            <>
              agent <Text color={theme.accent}>{sessionTag(props.agent)}</Text> · {props.agent.via} · {ago(props.agent.updatedAt, props.now)}
              {props.agents > 1 ? ` · e: 1 of ${props.agents}` : ''}
              {props.talking ? <Text color={theme.warn}> · it is answering your message (M)</Text> : ' · M talks to it · r l sends it a review'} · {props.agent.title}
            </>
          ) : pr.sessions === undefined ? (
            'looking for the agent session behind it…'
          ) : (
            'no agent session behind it on this machine'
          )}
        </Text>
      )}
      {local && props.local && (
        <Text wrap="truncate">
          <Text color={local.color}>local review {local.text}</Text>
          {ran ? <Text dimColor> · ran {ago(ran, props.now)}</Text> : null}
          {moved ? <Text color={moved.color}> · {moved.why}</Text> : null}
          <Text dimColor>
            {props.local.handoff ? ` · for ${props.local.handoff.to}` : ''}
            {props.local.activity.length ? ` · ${props.local.activity.at(-1)}` : ''}
            {' · :reviews has it'}
          </Text>
        </Text>
      )}
      <Text wrap="truncate" color={theme.info}>
        {verdicts ? `reviews: ${verdicts}` : 'no reviews yet'}
        {threads.length ? <Text dimColor> · {feedbackTally(threads)}</Text> : null}
      </Text>
      <Text dimColor>{threads.length ? `── threads (l walks · c replies) ──` : '── no review threads ──'}</Text>
      {threads.slice(tTop, tTop + listRows).map((t, i) => {
        const on = tTop + i === threadIdx;
        const first = t.comments[0];
        return (
          <Text key={`${tTop + i}`} wrap="truncate" inverse={focused && on} bold={on}>
            <Text color={focused && on ? undefined : stateColor(t.state)}>{STATE_GLYPH[t.state]} </Text>
            {cell(`${t.state}`, 9)}
            <Text dimColor={!on}>{t.path ? `${t.path.split('/').pop()}${t.line ? `:${t.line}` : ''} ` : ''}</Text>
            {first ? `${first.author}: ${first.body.replace(/\s+/g, ' ')}` : ''}
          </Text>
        );
      })}
      {convoRows > 0 && sel && (
        <>
          <Text dimColor>── {sel.path ?? 'the PR'}{sel.line ? `:${sel.line}` : ''} ──</Text>
          {convo.slice(0, convoRows).map((l, i) => (
            <Text key={`c${i}`} wrap="truncate" dimColor={l.startsWith('  ')}>
              {l}
            </Text>
          ))}
        </>
      )}
    </Box>
  );
}

/**
 * `- stack · app · feature/auth · 3 PRs`, or `+` when folded. Folded, it also
 * says what inside wants you — open feedback, a failing check, an approved PR
 * to merge — so a closed stack does not hide it.
 */
function PrStackHeader(props: { line: StackLine<MyPr>; lit: boolean; bold: boolean }) {
  const { line, lit, bold } = props;
  const open = line.members.filter((m) => m.threads.some((th) => th.state === 'open')).length;
  const failing = line.members.filter((m) => m.ci === 'FAILURE' || m.ci === 'ERROR').length;
  const approved = line.members.filter((m) => m.reviewDecision === 'APPROVED').length;
  return (
    <Text wrap="truncate" inverse={lit} bold={bold}>
      <Text color={lit ? undefined : theme.key} bold>
        {line.collapsed ? '+ ' : '- '}
      </Text>
      <Text color={lit ? undefined : theme.header}>stack</Text>
      <Text dimColor={!lit}>
        {' · '}
        {line.bottom.repository.split('/')[1]} · {line.bottom.headRefName} · {line.members.length} PRs
      </Text>
      {line.collapsed && open > 0 && <Text color={lit ? undefined : theme.warn}> · {open} with open feedback</Text>}
      {line.collapsed && failing > 0 && <Text color={lit ? undefined : theme.err}> · {failing} failing CI</Text>}
      {line.collapsed && approved > 0 && <Text color={lit ? undefined : theme.ok}> · {approved} approved</Text>}
      <Text dimColor={!lit}>{line.collapsed ? '  (enter opens)' : ''}</Text>
    </Text>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The LOCAL column: colinear's own review of the PR. */
const LOCAL_W = 14;
/** FEEDBACK: `2 open · 1 resolved`. */
const FEEDBACK_W = 18;
/** The flag before the PR: ↻ pushed since colinear's review, ● / ○ asked of you / a team, + added by you. */
const FLAG_W = 2;
/** UPD and RAN: `3h`, `2d`. */
const AGE_W = 4;

/**
 * When colinear last ran on it: a review running now, the end of the last one
 * that left a document, or the last hand-off of its findings to the PR's
 * author, whichever is latest.
 */
export function lastRan(r: Review | undefined, now: number): number | undefined {
  if (!r) return undefined;
  const at = Math.max(lastReviewed(r, now) ?? 0, r.handoff?.at ?? 0, r.posted?.at ?? 0);
  return at || undefined;
}

/**
 * UPD, when the PR last moved on GitHub (what the `updated` sort orders by),
 * and RAN, when colinear last ran on it — the two side by side say whether
 * there is anything new since.
 */
function AgeCells(props: { updated: string; review: Review | undefined; now: number; lit: boolean }) {
  const at = Date.parse(props.updated);
  const ran = lastRan(props.review, props.now);
  const running = props.review && (ACTIVE_REVIEW.includes(props.review.status) || props.review.handoff?.state === 'reviewing');
  return (
    <Text color={props.lit ? undefined : theme.dim}>
      {cell(Number.isFinite(at) ? age(at, props.now) : '', AGE_W)}
      {cell(running ? 'now' : ran ? age(ran, props.now) : '—', AGE_W)}
    </Text>
  );
}

/** a :pulls line: a PR, a stack's header, or a task's local draft */
type PullsLine =
  | StackedLine<MyPr>
  | { kind: 'draft'; key: string; task: Task }
  /** a review someone asked of you (or your team) */
  | { kind: 'req'; key: string; review: Review }
  | { kind: 'section'; key: string; section: PullsSection; title: string; count: number; collapsed: boolean }
  /** the by-work layout's initiative, project and parent-issue headers */
  | WorkGroup;

/** a local draft's place in the plan, from its own issue: no initiative, and its parent by identifier alone */
function draftWork(t: Task): PrWork {
  const i = t.issue;
  return {
    issue: { identifier: i.identifier, title: i.title, url: i.url },
    parent: i.parent ? { identifier: i.parent.identifier, title: '' } : undefined,
    project: i.projectId ? { id: i.projectId, name: i.projectName ?? i.projectId } : undefined,
  };
}

const LEVEL_HELP: Record<WorkGroup['level'], string> = {
  initiative: 'An initiative in the tracker, with every PR whose issue is in one of its projects.',
  project: 'A project, with every PR whose issue (or its parent) is in it: grouped under each parent issue, then the ones with none.',
  parent: 'A parent issue, with the PRs of its sub-issues.',
  unlinked: "PRs the tracker has no issue for: no link from its GitHub integration, and no issue identifier in the branch or title.",
  reading: 'Asking the tracker which issue each of these PRs is for.',
};

function GroupPreview(props: { group: WorkGroup; width: number; height: number }) {
  const g = props.group;
  return (
    <Box flexDirection="column" width={props.width} height={props.height} marginLeft={1} borderStyle="single" borderColor={theme.border} paddingX={1} overflow="hidden">
      <Text bold wrap="truncate">
        {g.title} · {g.count}
      </Text>
      {g.path.length > 1 ? <Text dimColor wrap="truncate">{g.path.join(' › ')}</Text> : null}
      <Text> </Text>
      <Text wrap="wrap">{LEVEL_HELP[g.level]}</Text>
      <Text> </Text>
      <Text dimColor>enter or z folds it · z on a PR folds the group it is in · u reads the links again</Text>
    </Box>
  );
}

/** where its PR will go: the repo's PR base, else its default branch */
const draftBase = (t: Task) => t.repo?.prBase ?? t.repo?.defaultBranch ?? 'base';

const roundsText = (t: Task) => {
  const n = t.handoffs?.length ?? 0;
  return n ? `${n} round${n === 1 ? '' : 's'} handed back` : '—';
};

/** where the cycle stands: the review reading, the agent fixing, the push */
function draftState(t: Task): { text: string; color?: string } {
  const last = t.handoffs?.at(-1);
  const n = t.autoReviewRounds ?? t.handoffs?.length ?? 0;
  if (t.reviewing) return { text: `reviewing r${n + 1}`, color: REVIEW_COLORS.reviewing };
  if (last?.state === 'sending') return { text: `fixing r${t.handoffs!.length}`, color: theme.warn };
  if (['working', 'checks'].includes(t.status) && !t.holdPush && n) return { text: 'publishing', color: theme.ok };
  if (['working', 'checks', 'triage'].includes(t.status)) return { text: 'writing', color: theme.dim };
  return { text: t.status, color: t.status === 'error' ? theme.err : theme.dim };
}

/** What a section holds and why: the header is selectable, so it explains itself. */
const SECTION_HELP: Record<PullsSection, string> = {
  'review-you': 'Pull requests asking for your review by name, and ones you added (:reviews owner/repo#123), oldest request first. enter reads the diff; r r has colinear pre-review it; w opens its workspace to post.',
  'review-team': 'Pull requests asking a team you are on. Someone on the team may already have it — the row says when others have reviewed.',
  local: "Your tasks' work, committed but not pushed: colinear reviews it before the push, then it opens its draft PR. r h reads the rounds.",
  drafts: 'Your draft PRs: not asking anyone for anything yet. m r marks one ready for review.',
  waiting: 'Ready for review and waiting on reviewers or on CI: nothing for you to do yet.',
  action: 'Your move: red CI, changes requested, a conflict with the base, or a review thread nobody has answered.',
  ready: 'Approved and green, or already in the merge queue. m m merges, m w merges when ready.',
  yours: 'Every PR you have open, each stack drawn whole, bottom first. v splits them by state again (drafts, waiting, needs action, ready); the row and its preview still say which.',
  reviewed: "Others' PRs you have posted a review on, newest activity first. A re-request or a push brings one back up; enter reads what changed since your review.",
};

function SectionPreview(props: { section: PullsSection; count: number; width: number; height: number }) {
  return (
    <Box flexDirection="column" width={props.width} height={props.height} marginLeft={1} borderStyle="single" borderColor={theme.border} paddingX={1} overflow="hidden">
      <Text bold>{[...PULLS_SECTIONS, ...PULLS_STACK_SECTIONS].find((s) => s.key === props.section)?.title} · {props.count}</Text>
      <Text> </Text>
      <Text wrap="wrap">{SECTION_HELP[props.section]}</Text>
      <Text> </Text>
      <Text dimColor>enter or z folds it · z on any row folds the section it is in</Text>
    </Box>
  );
}

/** A review asked of you: who wants it, since when, and where colinear's own review of it stands. */
function RequestPreview(props: { review: Review; width: number; height: number; now: number }) {
  const r = props.review;
  const w = Math.max(20, props.width - 4);
  const local = localState(r, props.now);
  const asked = r.requestedAt ?? r.createdAt ?? r.updatedAt;
  const ran = lastRan(r, props.now);
  const flag = freshness(r);
  const moved = flag?.glyph === '↻' ? flag : undefined;
  const summary = r.summary ? wrapText(r.summary.trim(), w).slice(0, Math.max(0, props.height - 10)) : [];
  return (
    <Box flexDirection="column" width={props.width} height={props.height} marginLeft={1} borderStyle="single" borderColor={theme.border} paddingX={1} overflow="hidden">
      <Text bold wrap="truncate">
        {r.id} {r.title}
      </Text>
      <Text dimColor wrap="truncate">
        {r.author} · {r.headRefName} → {r.baseRefName} · {r.isDraft ? 'draft' : 'ready'} · +{r.additions} −{r.deletions} in {r.changedFiles} files
      </Text>
      <Text wrap="truncate">
        asked of {r.requestedVia === 'team' ? 'a team you are on' : 'you'} {ago(Date.parse(asked), props.now)}
        {r.othersReviewed?.length ? <Text dimColor> · already reviewed by {r.othersReviewed.map((o) => `${o.login} (${o.state.toLowerCase().replace('_', ' ')})`).join(', ')}</Text> : null}
      </Text>
      <Text color={local?.color} wrap="truncate">
        {local ? `colinear's review: ${local.text}` : 'colinear has not reviewed it'}
        {weightyFindings(r.findings).length ? ` · ${plural(weightyFindings(r.findings).length, 'finding')}` : ''}
      </Text>
      <Text dimColor wrap="truncate">
        updated {ago(Date.parse(r.updatedAt), props.now)} · colinear last ran {ran ? ago(ran, props.now) : 'never'}
        {moved ? <Text color={moved.color}> · {moved.why}</Text> : null}
      </Text>
      <Text dimColor wrap="truncate">
        enter reads the diff · r r pre-reviews it · p p posts · m merge · w its workspace · d the document · H hide · o on GitHub
      </Text>
      <Text> </Text>
      {summary.map((l, i) => (
        <Text key={i} wrap="truncate">
          {l}
        </Text>
      ))}
    </Box>
  );
}

/** The selected local draft: its branch, where it is in the cycle, and each round's answer. */
function DraftPreview(props: { task: Task; width: number; height: number; now: number }) {
  const { task } = props;
  const w = Math.max(20, props.width - 4);
  const rounds = task.handoffs ?? [];
  const lines = rounds.flatMap((r, i) => [
    `round ${i + 1} · ${r.count} comment${r.count === 1 ? '' : 's'} · ${ago(r.at, props.now)}${r.sha ? ` · at ${r.sha.slice(0, 7)}` : ''} · ${r.state === 'sending' ? 'fixing…' : r.state === 'failed' ? 'failed' : 'answered'}`,
    ...(r.reply ? wrapText(r.reply.trim().replace(/\n{2,}/g, '\n'), w - 2).slice(0, 4).map((l) => `  ${l}`) : []),
  ]);
  return (
    <Box flexDirection="column" width={props.width} height={props.height} marginLeft={1} borderStyle="single" borderColor={theme.border} paddingX={1} overflow="hidden">
      <Text bold wrap="truncate">
        {task.issue.identifier} {task.issue.title}
      </Text>
      <Text dimColor wrap="truncate">
        local draft · {task.branch ?? task.issue.identifier} → {draftBase(task)} · not pushed: colinear reviews it first, then it opens its PR
      </Text>
      <Text color={draftState(task).color} wrap="truncate">
        {draftState(task).text}
        {task.findings?.length ? ` · latest review: ${plural(weightyFindings(task.findings).length, 'finding')}` : ''}
      </Text>
      <Text dimColor wrap="truncate">
        enter reads the diff · r h the hand-offs · M message its agent · s session menu · t the task
      </Text>
      <Text> </Text>
      {lines.length ? lines.map((l, i) => <Text key={i} wrap="truncate" dimColor={l.startsWith('  ')}>{l}</Text>) : <Text dimColor>no round handed back yet</Text>}
    </Box>
  );
}
const ACTIVE_REVIEW: Review['status'][] = ['reviewing', 'queued', 'posting'];

/**
 * Where colinear's local review of a PR stands, as one short cell: a spinner
 * while it runs — and, after `r`, while its findings are with the agent —
 * then how it came out. `live` is what the header counts. Nothing for a PR
 * colinear never reviewed.
 */
export function localState(r: Review | undefined, now: number): { text: string; color?: string; live: boolean } | undefined {
  if (!r) return undefined;
  const spin = spinner(now);
  if (ACTIVE_REVIEW.includes(r.status)) return { text: `${spin} ${r.status}`, color: REVIEW_COLORS[r.status] ?? theme.info, live: true };
  const h = r.handoff;
  if (h?.state === 'reviewing') return { text: `${spin} starting`, color: REVIEW_COLORS.reviewing ?? theme.info, live: true };
  if (h?.state === 'sending') return { text: `${spin} with agent`, color: theme.accent, live: true };
  if (h?.state === 'sent') return { text: `✓ sent ${h.count ?? ''}`.trim(), color: theme.ok, live: false };
  if (h?.state === 'nothing') return { text: '◆ clean', color: theme.ok, live: false };
  if (h?.state === 'failed') return { text: '✖ failed', color: theme.err, live: false };
  if (r.status === 'ready') return { text: `◆ reviewed ${weightyFindings(r.findings).length}`, color: REVIEW_COLORS.ready, live: false };
  if (r.status === 'error') return { text: '✖ error', color: theme.err, live: false };
  if (r.status === 'commented' || r.status === 'approved' || r.status === 'changes_requested') return { text: `↑ ${r.status === 'changes_requested' ? 'changes' : r.status}`, color: REVIEW_COLORS[r.status], live: false };
  return undefined;
}

export const prsKeys: Array<[string, string]> = [
  ['i/k ↑↓', 'PR · in the threads, a thread'],
  ['l j / → ←', 'into and out of the threads'],
  ['M', "message its author: the colinear task's agent, or else the Claude Code / Codex session behind it, whose answer shows in full"],
  ['s', "the task's session menu (s attach · h shell · d diff)"],
  ['a', "hand the open feedback to the task's agent"],
  ['r', 'review menu: l local (review, send to the agent that wrote it) · r remote (pre-review to post) · h history'],
  ['e', 'which agent session gets them, when there are several'],
  ['c', 'reply to the selected thread, as you'],
  ['m', 'ship menu: r ready for review · m merge now · w merge when ready (each asks first)'],
  ['o t', 'open on GitHub · the task'],
  ['z', 'fold the PR stack under the cursor, else its section (enter on a header folds or opens it)'],
  ['enter', 'any PR: its diff, with annotations — esc lands in its workspace (document, p post, r review, m merge), esc again back here'],
  ['p m', "someone else's PR: the post menu (p p comments · p a approve · p x request changes) · the merge menu, right here"],
  ['w d', "someone else's PR: its workspace (the note, chat, every review key) · the review document"],
  ['r', "someone else's PR: r pre-review · c custom · h hand-off history"],
  ['x H', "someone else's PR: cancel a running review · hide it until it moves (h shows hidden)"],
  [',', 'sort within each section: updated · repo · each section its own (S too). Remembered'],
  ['v', 'layout: your PRs split by state · in one section with every stack whole · every PR by work (initiative › project › parent issue). Remembered'],
  ['/ h u', 'filter · quiet PRs · read again'],
  ['I', 'import a PR by owner/repo#123 or its URL: the list is searched for it, and it is added to the review list if nothing holds it'],
];
