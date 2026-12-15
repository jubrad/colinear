import { pickableModels } from '../core/agent.js';
import { Box, Text, useInput } from 'ink';
import { providerFor } from '../core/provider.js';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CustomViewSpec } from '../core/customviews.js';
import { openUrl } from '../core/open.js';
import { getUiState, setUiState } from '../core/persist.js';
import { store } from '../core/store.js';
import type { Issue } from '../core/types.js';
import { CommandBar, fuzzyMatch, type Candidate } from '../ui/CommandBar.js';
import { SortBar } from '../ui/SortBar.js';
import { CreationProgress, creationHeight, pushActivity, type CreationState } from '../ui/CreationProgress.js';
import { NewIssueModal, newIssuePopup, type NewIssue } from '../ui/NewIssueModal.js';
import { useColinear } from '../ui/context.js';
import { Popup, popupPlacement, formHeight } from '../ui/Popup.js';
import { DispatchModal, type DispatchOptions } from '../ui/DispatchModal.js';
import { Table, defaultSort, type Column } from '../ui/Table.js';
import { theme } from '../theme.js';
import { useKeptQuery } from '../ui/keptquery.js';

export const PRIORITY_LABELS = ['—', 'Urgent', 'High', 'Med', 'Low'];
export const PRIORITY_COLORS: Array<string | undefined> = [undefined, 'red', 'yellow', 'white', 'gray'];

type BarMode = 'fuzzy' | 'team' | 'label' | 'sort';

export function filterIssues(issues: Issue[], query: string, labelFilters: string[]): Issue[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  return issues.filter((issue) => {
    const haystack = `${issue.identifier} ${issue.title}`.toLowerCase();
    const labels = issue.labels.map((l) => l.name.toLowerCase());
    if (!labelFilters.every((f) => labels.some((l) => l.includes(f.toLowerCase())))) return false;
    return tokens.every((token) => {
      const labelTerm = token.startsWith('#')
        ? token.slice(1)
        : token.startsWith('label:')
          ? token.slice(6)
          : null;
      if (labelTerm !== null) return labels.some((l) => l.includes(labelTerm));
      // parent:CAD-12 or parent:cadence — an issue's parent is either the issue
      // above it or the project it belongs to, and both are the same question
      // ("what is this part of?") from where the operator sits
      const parentTerm = token.startsWith('parent:')
        ? token.slice(7)
        : token.startsWith('under:')
          ? token.slice(6)
          : null;
      if (parentTerm !== null) {
        if (!parentTerm) return false;
        return [issue.parent?.identifier, issue.projectName, issue.projectId, issue.parent?.id]
          .filter((v): v is string => Boolean(v))
          .some((v) => v.toLowerCase().includes(parentTerm));
      }
      return fuzzyMatch(haystack, token);
    });
  });
}

function resolveTeamParam(param: string | undefined, fallback: string | undefined): string | undefined {
  if (!param) return fallback;
  const p = param.toLowerCase();
  if (p === 'mine' || p === 'me') return undefined;
  if (p === 'all' || p === '*') return '*';
  return param.toUpperCase();
}

export function IssuesView(props: { param?: string; spec?: CustomViewSpec }) {
  const { spec } = props;
  const ctx = useColinear();
  const { cfg, teams } = ctx;
  /** `:issues /` opens on the search, which reaches past the list's narrowing — `space i` */
  const searching = props.param === '/';
  const [team, setTeam] = useState<string | undefined>(() =>
    resolveTeamParam(searching ? undefined : props.param, resolveTeamParam(getUiState().team, cfg.team)),
  );
  const [issues, setIssues] = useState<Issue[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [cursor, setCursor] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useKeptQuery('issues');
  const [labelFilters, setLabelFilters] = useState<string[]>([]);
  const [bar, setBar] = useState<BarMode | null>(searching ? 'fuzzy' : null);
  const [dispatching, setDispatching] = useState(false);
  /** opened by `D` with several repos: skip triage is asked for, and needs a repo named */
  const [presetSkip, setPresetSkip] = useState(false);
  /** the `n` form is open */
  const [filing, setFiling] = useState(false);
  const [progress, setProgress] = useState<CreationState | null>(null);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState(spec?.sort ?? 'updated');
  const [sortDesc, setSortDesc] = useState(false);
  const [includeProjects, setIncludeProjects] = useState(false);
  const [includeSubs, setIncludeSubs] = useState(false);

  const refresh = useCallback(
    (teamKey: string | undefined, withProjects = includeProjects, withSubs = includeSubs) => {
      setLoading(true);
      setError(undefined);
      const fetch = spec
        ? providerFor(cfg).filteredIssues(spec.filter ?? {})
        : providerFor(cfg).issues(teamKey, { includeProjects: withProjects, includeSubIssues: withSubs });
      fetch
        .then((all) => setIssues(all.filter((i) => !store.get(i.id))))
        .catch((e) => setError(String(e)))
        .finally(() => setLoading(false));
    },
    [cfg, spec, includeProjects, includeSubs],
  );

  useEffect(() => refresh(team), []);


  useEffect(() => ctx.onCreating?.((id) => setDraftId(id)), []);
  useEffect(() => ctx.onAgents?.((list) => {
    if (!draftId) return;
    const mine = list.find((a) => a.id === draftId);
    if (!mine) return;
    setProgress((p) => {
      if (!p) return p;
      const activity = mine.activity && mine.activity !== p.activity.at(-1) ? pushActivity(p, mine.activity).activity : p.activity;
      const done = mine.result ?? (mine.status === 'error' ? { ok: false, summary: 'the draft session failed' } : undefined);
      return { ...p, activity, done };
    });
    if (mine.result?.ok) {
      refresh(team);
      setDraftId(null);
    }
  }), [draftId, team, refresh]);
  // the popup is a window onto the registry, so it has to ask for it
  useEffect(() => {
    if (!progress || progress.done) return;
    const timer = setInterval(() => ctx.dispatcher.listAgents(), 700);
    return () => clearInterval(timer);
  }, [progress?.done, progress !== null]);

  useEffect(
    () => ctx.setCapture(bar !== null || dispatching || filing || progress !== null),
    [bar, dispatching, filing, progress],
  );
  useEffect(() => () => ctx.setCapture(false), []);

  const provider = providerFor(cfg);
  const columns = useMemo<Array<Column<Issue>>>(
    () => [
      { key: 'issue', label: 'ISSUE', width: 11, text: (i) => i.identifier },
      {
        key: 'parent',
        label: 'PARENT',
        width: 11,
        text: (i) => (i.parent ? `↳ ${i.parent.identifier}` : ''),
        color: () => theme.info,
        sort: (a, b) => (a.parent?.identifier ?? '￿').localeCompare(b.parent?.identifier ?? '￿'),
      },
      {
        key: 'priority',
        label: 'PRI',
        width: 8,
        text: (i) => PRIORITY_LABELS[i.priority] ?? '—',
        color: (i) => PRIORITY_COLORS[i.priority],
        sort: (a, b) => (a.priority || 5) - (b.priority || 5),
      },
      { key: 'title', label: 'TITLE', width: 'flex', text: (i) => i.title },
      {
        key: 'labels',
        label: 'LABELS',
        width: 22,
        text: (i) => i.labels.map((l) => l.name).join(' '),
        render: (i, w) => <LabelsCell labels={i.labels} width={w} />,
        sort: (a, b) => (a.labels[0]?.name ?? '￿').localeCompare(b.labels[0]?.name ?? '￿'),
      },
      { key: 'state', label: 'STATE', width: 12, text: (i) => i.stateName, color: () => theme.dim },
      {
        key: 'assignee',
        label: 'ASSIGNEE',
        width: 16,
        text: (i) => i.assignee ?? '',
        color: () => theme.dim,
        sort: (a, b) => (a.assignee ?? '￿').localeCompare(b.assignee ?? '￿'),
      },
    ],
    [],
  );

  const visibleColumns = useMemo(() => {
    // a tracker without priorities shouldn't show an empty PRI column
    const supported = columns.filter((c) => c.key !== 'priority' || provider.capabilities.priority);
    return spec?.columns?.length ? supported.filter((c) => spec.columns!.includes(c.key)) : supported;
  }, [columns, spec, provider]);

  /**
   * What a search found past this list's own narrowing — an issue in a
   * project, assigned to someone else, or in another team. Asked of the
   * tracker once the typing settles, and listed with the rest, workable like
   * them. Issues already on the board stay off this list, as everywhere here.
   */
  const [found, setFound] = useState<Issue[]>([]);
  useEffect(() => {
    const term = query.trim();
    if (!term || spec) {
      setFound([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      void provider
        .search(term)
        .then((hits) => live && setFound(hits.filter((i) => !store.get(i.id))))
        .catch(() => live && setFound([]));
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query, spec, provider]);
  const extra = useMemo(() => {
    const have = new Set(issues.map((i) => i.id));
    return found.filter((i) => !have.has(i.id));
  }, [issues, found]);

  const rows = useMemo(() => {
    // the search's finds are matches already: they skip the local text filter
    const matched = [...filterIssues(issues, query, labelFilters), ...filterIssues(extra, '', labelFilters)];
    const ordered = (() => {
      if (sortKey === 'updated') return sortDesc ? [...matched].reverse() : matched;
      const col = columns.find((c) => c.key === sortKey);
      if (!col) return matched;
      const sorted = [...matched].sort(defaultSort(col));
      return sortDesc ? sorted.reverse() : sorted;
    })();
    return includeSubs ? nestUnderParents(ordered) : ordered;
  }, [issues, extra, query, labelFilters, sortKey, sortDesc, columns, includeSubs]);

  useEffect(() => setCursor((c) => Math.max(0, Math.min(c, rows.length - 1))), [rows.length]);

  const hasFilters = query !== '' || labelFilters.length > 0;
  useEffect(() => {
    ctx.setEscHandler(
      hasFilters
        ? () => {
            setQuery('');
            setLabelFilters([]);
            return true;
          }
        : null,
    );
    return () => ctx.setEscHandler(null);
  }, [hasFilters]);

  const picked = useCallback(
    () =>
      selected.size ? issues.filter((i) => selected.has(i.id)) : rows[cursor] ? [rows[cursor]] : [],
    [selected, issues, rows, cursor],
  );

  const createNewIssue = useCallback(
    (issue: NewIssue) => {
      // the daemon drafts it, so closing this popup — or reloading the UI —
      // doesn't kill the agent. :agents is where it lives now.
      setProgress({
        title: `new issue in ${issue.scopeLabel}: ${issue.request.slice(0, 60)}`,
        startedAt: Date.now(),
        activity: [],
      });
      ctx.dispatcher.createIssue(issue.scopeId, issue.request, issue.priority);
    },
    [ctx],
  );

  /** where the `n` form starts: the team on screen, else auto */
  const startingTeam = team && team !== '*' ? team : undefined;

  const dispatch = useCallback(
    (picked: Issue[], opts?: DispatchOptions) => {
      if (!picked.length) return;
      // enqueue self-assigns and moves the Linear state to started
      ctx.dispatcher.enqueue(picked, opts);
      ctx.toast(`dispatched ${picked.length} issue${picked.length > 1 ? 's' : ''}`, 'ok');
      ctx.navigate('board');
    },
    [ctx],
  );

  useInput(
    (input, key) => {
      if (key.upArrow || input === 'i') setCursor((c) => Math.max(0, c - 1));
      if (key.downArrow || input === 'k') setCursor((c) => Math.min(rows.length - 1, c + 1));
      if (input === '/') setBar('fuzzy');
      if (input === 't') setBar('team');
      if (input === 'l') setBar('label');
      if (input === 's' || input === ',') setBar('sort');
      if (input === 'r') refresh(team);
      if (input === 'n') {
        if (!teams.length) ctx.toast('no teams to file into — check the tracker connection', 'err');
        else setFiling(true);
      }
      if (input === 'p') {
        setIncludeProjects((v) => {
          refresh(team, !v);
          return !v;
        });
      }
      // everything at once: every team, project issues, sub-issues
      if (input === 'A') {
        const all = team === '*' && includeProjects && (includeSubs || !provider.capabilities.subIssues);
        const next = all ? undefined : '*';
        const subs = !all && provider.capabilities.subIssues;
        setTeam(next);
        setIncludeProjects(!all);
        setIncludeSubs(Boolean(subs));
        refresh(next, !all, Boolean(subs));
        ctx.toast(all ? 'back to your issues' : 'every open issue: all teams, projects and sub-issues', 'info');
      }
      // a tracker without sub-issues has nothing to toggle
      if (input === 'S' && provider.capabilities.subIssues) {
        setIncludeSubs((v) => {
          refresh(team, includeProjects, !v);
          return !v;
        });
      }
      if (input === 'b') ctx.navigate('board');
      // x marks, as in every list; space is the global search menu
      if (input === 'x') {
        const issue = rows[cursor];
        if (!issue) return;
        setSelected((prev) => {
          const next = new Set(prev);
          if (next.has(issue.id)) next.delete(issue.id);
          else next.add(issue.id);
          return next;
        });
      }
      if (key.return && picked().length) dispatch(picked());
      if (input === 'D' && picked().length) {
        // with one repo there is nothing to choose; with several, skipping
        // triage needs one named, and sending none ran triage anyway
        if (ctx.cfg.repos.length > 1) {
          setPresetSkip(true);
          setDispatching(true);
        } else dispatch(picked(), { skipTriage: true });
      }
      if (input === 'c' && picked().length) {
        setPresetSkip(false);
        setDispatching(true);
      }
      if (input === 'o' && rows[cursor]) openUrl(rows[cursor].url);
    },
    { isActive: bar === null && !dispatching && !filing && !progress && !ctx.cmdOpen },
  );

  useInput(
    (input, key) => {
      if (key.escape || (progress?.done && (key.return || input === 'q'))) setProgress(null);
      if (input === 'o' && progress?.done?.url) openUrl(progress.done.url);
    },
    { isActive: progress !== null && !ctx.cmdOpen },
  );

  const barCandidates = useMemo<Candidate[]>(() => {
    if (bar === 'team') {
      return [
        { label: `mine — my issues, any ${provider.scopeLabel}`, value: 'mine' },
        { label: `all — every ${provider.scopeLabel}`, value: 'all' },
        ...teams.map((t) => ({ label: `${t.key} — ${t.name}`, value: t.key })),
      ];
    }
    if (bar === 'label') {
      return [...new Set(issues.flatMap((i) => i.labels.map((l) => l.name)))]
        .sort()
        .map((n) => ({ label: n, value: n }));
    }
    if (bar === 'sort') {
      return ['updated', ...columns.map((c) => c.key)].map((k) => ({ label: k, value: k }));
    }
    return [];
  }, [bar, teams, issues, columns]);

  const submitBar = (value: string, top?: Candidate) => {
    const pick = top?.value ?? value;
    if (bar === 'team' && pick) {
      const next = resolveTeamParam(pick, undefined);
      setTeam(next);
      setUiState({ team: next ?? 'mine' }); // survives restarts
      refresh(next);
    }
    if (bar === 'label' && pick) {
      setLabelFilters((prev) => (prev.includes(pick) ? prev : [...prev, pick]));
    }
    if (bar === 'sort' && pick) {
      if (pick === sortKey) setSortDesc((d) => !d);
      else {
        setSortKey(pick);
        setSortDesc(false);
      }
    }
    setBar(null);
  };

  if (loading) return <Text color={theme.warn}>Loading Linear issues…</Text>;
  if (error)
    return (
      <Box flexDirection="column">
        <Text color={theme.err}>Linear error: {error}</Text>
        <Text dimColor>press r to retry</Text>
      </Box>
    );

  return (
    <Box flexDirection="column" flexGrow={1}>
      <Box justifyContent="space-between">
        <Text>
          <Text bold color={theme.accent}>
            {spec
              ? spec.name
              : `issues(${team === '*' ? 'all' : (team ?? 'mine')}${includeProjects ? '+projects' : ''}${includeSubs ? '+subs' : ''})`}
          </Text>
          <Text dimColor>
            [{rows.length}/{issues.length}]
          </Text>
          {extra.length > 0 && <Text color={theme.accent}> +{extra.length} found by search outside this list</Text>}
          {selected.size > 0 && <Text color={theme.selection}> {selected.size} selected</Text>}
        </Text>
        <Text>
          {query && <Text color={theme.accent}>/{query} </Text>}
          {labelFilters.map((f) => (
            <Text key={f} color={theme.info}>
              #{f}{' '}
            </Text>
          ))}
        </Text>
      </Box>
      {bar === 'fuzzy' && (
        <CommandBar prefix="/" initial={query} onChange={setQuery} onSubmit={() => setBar(null)} onCancel={() => { setQuery(''); setBar(null); }} />
      )}
      {bar === 'sort' && (
        <SortBar
          options={[{ key: 'updated' }, ...columns.map((c) => ({ key: c.key, label: c.label.toLowerCase() }))]}
          current={sortKey}
          desc={sortDesc}
          onApply={(key, desc) => {
            setSortKey(key);
            setSortDesc(desc);
            setBar(null);
          }}
          onCancel={() => setBar(null)}
        />
      )}
      {bar && bar !== 'fuzzy' && bar !== 'sort' && (
        <CommandBar prefix={`${bar}> `} candidates={barCandidates} onSubmit={submitBar} onCancel={() => setBar(null)} />
      )}
      <Table
        rows={rows}
        columns={visibleColumns}
        getId={(i) => i.id}
        cursor={cursor}
        selectedIds={selected}
        width={ctx.size.columns - 2}
        maxRows={Math.max(4, ctx.size.rows - 12)}
        sortKey={sortKey === 'updated' ? undefined : sortKey}
        sortDesc={sortDesc}
        emptyText="No issues match."
      />
      {/* last: absolute boxes paint in tree order, so a popup rendered
          before its siblings is overdrawn by them */}
      {dispatching && (
        (() => {
          // options + a paragraph-sized instructions box, capped so a short
          // terminal still shows the whole form rather than clipping the footer
          const optionRows = 5; // the repo row is always there now: it can clone one
          const inner = Math.min(112, ctx.size.columns - 6) - 4;
          const lines = Math.max(3, Math.min(10, ctx.size.rows - 8 - formHeight(optionRows) - 4));
          const place = popupPlacement(
            ctx.size,
            { width: inner + 4, height: formHeight(optionRows, lines + 2) },
            ctx.cmdOpen,
          );
          return (
            <Popup {...place}>
              <DispatchModal
                models={pickableModels(cfg)}
                count={picked().length}
                repos={ctx.cfg.repos}
                width={inner}
                instructionLines={lines}
                skipTriage={presetSkip}
                onSubmit={(opts) => {
                  setDispatching(false);
                  dispatch(picked(), opts);
                }}
                onCancel={() => setDispatching(false)}
              />
            </Popup>
          );
        })()
      )}
      {filing &&
        (() => {
          const { place, inner, lines, compact } = newIssuePopup(ctx.size, ctx.cmdOpen);
          return (
            <Popup {...place}>
              <NewIssueModal
                teams={teams}
                teamKey={startingTeam}
                width={inner}
                textLines={lines}
                compact={compact}
                onSubmit={(issue) => {
                  setFiling(false);
                  createNewIssue(issue);
                }}
                onCancel={() => setFiling(false)}
              />
            </Popup>
          );
        })()}
      {progress &&
        (() => {
          const inner = Math.min(80, ctx.size.columns - 8) - 4;
          const lines = 6;
          const place = popupPlacement(ctx.size, { width: inner + 4, height: creationHeight(lines) }, ctx.cmdOpen);
          return (
            <Popup {...place} borderColor={progress.done ? (progress.done.ok ? theme.ok : theme.err) : undefined}>
              <CreationProgress state={progress} width={inner} lines={lines} now={ctx.now} />
            </Popup>
          );
        })()}
    </Box>
  );
}

function LabelsCell(props: { labels: Array<{ name: string; color: string }>; width: number }) {
  const { labels, width } = props;
  let used = 0;
  const parts: Array<{ name: string; color: string; text: string }> = [];
  for (const l of labels) {
    const sep = parts.length ? 1 : 0;
    const room = width - used - sep;
    if (room < 2) break;
    const text = l.name.length > room ? `${l.name.slice(0, room - 1)}…` : l.name;
    parts.push({ name: l.name, color: l.color, text: (sep ? ' ' : '') + text });
    used += text.length + sep;
  }
  return (
    <Text>
      {parts.map((p) => (
        <Text key={p.name} color={p.color} bold>
          {p.text}
        </Text>
      ))}
      {' '.repeat(Math.max(0, width - used))}
    </Text>
  );
}

/**
 * Children immediately after their parent, everything else where the sort put
 * it. A child whose parent isn't in the list keeps its own place — it is a
 * top-level row as far as this view is concerned.
 */
function nestUnderParents(rows: Issue[]): Issue[] {
  const children = new Map<string, Issue[]>();
  const present = new Set(rows.map((i) => i.id));
  for (const issue of rows) {
    if (!issue.parent || !present.has(issue.parent.id)) continue;
    const list = children.get(issue.parent.id) ?? [];
    list.push(issue);
    children.set(issue.parent.id, list);
  }
  if (!children.size) return rows;
  const nested = new Set([...children.values()].flat().map((i) => i.id));
  const out: Issue[] = [];
  for (const issue of rows) {
    if (nested.has(issue.id)) continue;
    out.push(issue, ...(children.get(issue.id) ?? []));
  }
  return out;
}

export const issuesKeys: Array<[string, string]> = [
  ['x', 'select'],
  ['enter', 'dispatch'],
  ['D', 'dispatch, no triage'],
  ['c', 'custom dispatch'],
  ['o', 'open in browser'],
  ['b', 'board'],
  ['/', 'filter'],
  ['t', 'team'],
  ['l', 'label'],
  [', s', 'sort'],
  ['n', 'new issue'],
  ['p', 'projects on/off'],
  ['A', 'everything: all teams, projects and sub-issues'],
  ['S', 'sub-issues on/off'],
  ['r', 'refresh'],
];
