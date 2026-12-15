import { Box, Text, useInput } from 'ink';
import { providerFor } from '../core/provider.js';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { openUrl } from '../core/open.js';
import type { Project, Scope } from '../core/types.js';
import { rememberView, setPendingAction, shellIn } from '../core/attach.js';
import { CommandBar, fuzzyMatch, type Candidate } from '../ui/CommandBar.js';
import { SortBar } from '../ui/SortBar.js';
import { CreationProgress, creationHeight, pushActivity, type CreationState } from '../ui/CreationProgress.js';
import { usePlans } from '../core/hooks.js';
import { useColinear } from '../ui/context.js';
import { Table, defaultSort, type Column } from '../ui/Table.js';
import { NewProjectModal, type NewProject } from '../ui/NewProjectModal.js';
import { Popup, formHeight, popupPlacement } from '../ui/Popup.js';
import { theme } from '../theme.js';
import { PRIORITY_COLORS, PRIORITY_LABELS } from './IssuesView.js';
import { useKeptQuery } from '../ui/keptquery.js';

/** module cache so ProjectView/ChatView can resolve a param without refetching */
export let projectCache: Project[] = [];

type BarMode = 'fuzzy' | 'team' | 'sort';

export function ProjectsView(_props: { param?: string }) {
  const ctx = useColinear();
  const plans = usePlans();
  const [projects, setProjects] = useState<Project[]>(projectCache);
  const [loading, setLoading] = useState(projectCache.length === 0);
  const [error, setError] = useState<string>();
  const [cursor, setCursor] = useState(0);
  const [query, setQuery] = useKeptQuery('projects');
  const [teamFilter, setTeamFilter] = useState<string>();
  const [bar, setBar] = useState<BarMode | null>(null);
  const [sortKey, setSortKey] = useState('name');
  const [sortDesc, setSortDesc] = useState(false);
  const [creating, setCreating] = useState(false);
  const [scopes, setScopes] = useState<Scope[]>([]);

  const refresh = useCallback(() => {
    setLoading(projectCache.length === 0);
    providerFor(ctx.cfg).projects()
      .then((p) => {
        projectCache = p;
        setProjects(p);
      })
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, [ctx.cfg]);

  useEffect(() => refresh(), []);
  // the form needs real scope ids, and asking for them once beats asking on open
  useEffect(() => {
    if (!providerFor(ctx.cfg).capabilities.createProjects) return;
    void providerFor(ctx.cfg).scopes().then(setScopes).catch(() => setScopes([]));
  }, [ctx.cfg]);
  const [progress, setProgress] = useState<CreationState | null>(null);
  const [draftId, setDraftId] = useState<string | null>(null);
  /**
   * A project whose worktree we asked the daemon to prepare, and what we mean
   * to do with it when it lands. Cutting a checkout takes a fetch and a
   * `worktree add` — long enough that a keypress with no response reads as a
   * keypress that did nothing, so the wait is shown rather than hidden.
   */
  const [opening, setOpening] = useState<{ name: string; id: string; then: 'chat' | 'shell'; at: number } | null>(
    null,
  );

  useEffect(
    () =>
      ctx.onPlanChatReady?.((r) => {
        if (!opening) return; // a plan view asked for this one, not us
        rememberView('projects');
        if (opening.then === 'shell') {
          setOpening(null);
          shellIn(r.worktree, opening.name, ctx);
          return;
        }
        setPendingAction({
          kind: 'plan-chat',
          projectId: r.projectId,
          projectName: opening.name,
          worktree: r.worktree,
          sessionId: r.sessionId,
          fresh: r.fresh,
          primer: r.primer,
        });
        setOpening(null);
        ctx.quit();
      }),
    [opening],
  );
  // the waiting popup takes the keyboard too, or esc would dismiss it *and*
  // pop the view out from under it
  useEffect(
    () => ctx.setCapture(bar !== null || creating || progress !== null || opening !== null),
    [bar, creating, progress, opening],
  );
  useEffect(() => () => ctx.setCapture(false), []);

  const hasFilters = query !== '' || teamFilter !== undefined;
  useEffect(() => {
    ctx.setEscHandler(
      hasFilters
        ? () => {
            setQuery('');
            setTeamFilter(undefined);
            return true;
          }
        : null,
    );
    return () => ctx.setEscHandler(null);
  }, [hasFilters]);

  const create = useCallback(
    (draft: NewProject) => {
      setCreating(false);
      // drafted in the daemon: esc closes the popup, not the agent
      setProgress({ title: `new project: ${draft.request.slice(0, 60)}`, startedAt: Date.now(), activity: [] });
      ctx.dispatcher.createProject(draft);
    },
    [ctx],
  );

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
      refresh();
      setDraftId(null);
    }
  }), [draftId, refresh]);
  useEffect(() => {
    if (!progress || progress.done) return;
    const timer = setInterval(() => ctx.dispatcher.listAgents(), 700);
    return () => clearInterval(timer);
  }, [progress?.done, progress !== null]);

  useInput(
    (input, key) => {
      if (key.escape || (progress?.done && (key.return || input === 'q'))) setProgress(null);
      if (input === 'o' && progress?.done?.url) openUrl(progress.done.url);
    },
    { isActive: progress !== null && !ctx.cmdOpen },
  );

  const columns = useMemo<Array<Column<Project>>>(
    () => [
      { key: 'name', label: 'PROJECT', width: 'flex', text: (p) => p.name },
      {
        key: 'priority',
        label: 'PRI',
        width: 7,
        // you can set this when creating one, so it has to be visible after
        text: (p) => PRIORITY_LABELS[p.priority ?? 0] ?? '—',
        color: (p) => PRIORITY_COLORS[p.priority ?? 0],
        sort: (a, b) => ((a.priority || 5) - (b.priority || 5)),
      },
      {
        key: 'state',
        label: 'STATE',
        width: 10,
        text: (p) => p.state,
        color: (p) => (p.state === 'started' ? theme.ok : theme.dim),
      },
      {
        key: 'progress',
        label: 'PROGRESS',
        width: 16,
        text: (p) => `${bar10(p.progress)} ${Math.round(p.progress * 100)}%`,
        color: (p) => (p.progress >= 1 ? theme.ok : theme.warn),
        sort: (a, b) => a.progress - b.progress,
      },
      { key: 'lead', label: 'LEAD', width: 16, text: (p) => p.lead ?? '', color: () => theme.dim },
      {
        key: 'teams',
        label: 'TEAMS',
        width: 14,
        text: (p) => p.scopes.map((t) => t.key).join(','),
        color: () => theme.dim,
      },
      { key: 'target', label: 'TARGET', width: 12, text: (p) => p.targetDate ?? '', color: () => theme.dim },
    ],
    [],
  );

  const rows = useMemo(() => {
    let matched = projects;
    if (teamFilter) matched = matched.filter((p) => p.scopes.some((t) => t.key === teamFilter));
    if (query) matched = matched.filter((p) => fuzzyMatch(p.name.toLowerCase(), query.toLowerCase()));
    const col = columns.find((c) => c.key === sortKey);
    const sorted = col ? [...matched].sort(defaultSort(col)) : matched;
    return sortDesc ? sorted.reverse() : sorted;
  }, [projects, query, teamFilter, sortKey, sortDesc, columns]);

  useEffect(() => setCursor((c) => Math.max(0, Math.min(c, rows.length - 1))), [rows.length]);

  useInput(
    (input, key) => {
      if (key.upArrow || input === 'i') setCursor((c) => Math.max(0, c - 1));
      if (key.downArrow || input === 'k') setCursor((c) => Math.min(rows.length - 1, c + 1));
      if (input === '/') setBar('fuzzy');
      if (input === 't') setBar('team');
      if (input === 's' || input === ',') setBar('sort');
      if (input === 'r') refresh();
      // gated on the provider: a tracker without projects has nothing to create
      if (input === 'n' && providerFor(ctx.cfg).capabilities.createProjects) setCreating(true);
      if (input === 'o' && rows[cursor]) openUrl(rows[cursor].url);
      if (input === 'p' && rows[cursor]) ctx.navigate('plan', rows[cursor].name);
      // straight into the conversation: the plan view is where the design
      // document lives, but wanting to talk about a project shouldn't require
      // opening it first
      if ((input === 'c' || input === 'S') && rows[cursor]) {
        const project = rows[cursor];
        // one command for both doors: the daemon cuts the checkout and mints
        // an id, and we decide here whether to hand the terminal to claude or
        // to a shell
        setOpening({ name: project.name, id: project.id, then: input === 'S' ? 'shell' : 'chat', at: Date.now() });
        ctx.dispatcher.startPlanChat(project.id);
      }
      if (key.return && rows[cursor]) ctx.navigate('project', rows[cursor].name);
    },
    { isActive: bar === null && !creating && !progress && !opening && !ctx.cmdOpen },
  );

  // the wait is not a mode to get stuck in: esc stops watching, and whatever
  // the daemon is doing carries on
  useInput(
    (_input, key) => {
      if (key.escape) setOpening(null);
    },
    { isActive: opening !== null && !ctx.cmdOpen },
  );

  const barCandidates = useMemo<Candidate[]>(() => {
    if (bar === 'team') {
      const keys = [...new Set(projects.flatMap((p) => p.scopes.map((t) => t.key)))].sort();
      return [{ label: 'all — clear team filter', value: 'all' }, ...keys.map((k) => ({ label: k, value: k }))];
    }
    if (bar === 'sort') return columns.map((c) => ({ label: c.key, value: c.key }));
    return [];
  }, [bar, projects, columns]);

  const submitBar = (value: string, top?: Candidate) => {
    const pick = top?.value ?? value;
    if (bar === 'team' && pick) {
      setTeamFilter(pick.toLowerCase() === 'all' ? undefined : pick.toUpperCase());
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

  if (!providerFor(ctx.cfg).capabilities.projects) {
    return (
      <Text dimColor>
        {providerFor(ctx.cfg).name} has no projects — this view needs a tracker that groups issues.
      </Text>
    );
  }
  if (loading) return <Text color={theme.warn}>Loading projects…</Text>;
  if (error) return <Text color={theme.err}>Linear error: {error}</Text>;

  return (
    <Box flexDirection="column" flexGrow={1}>
      <Box justifyContent="space-between">
        <Text>
          <Text bold color={theme.accent}>
            projects{teamFilter ? `(${teamFilter})` : ''}
          </Text>
          <Text dimColor>
            [{rows.length}/{projects.length}] · sort: {sortKey}
            {sortDesc ? '↓' : '↑'}
          </Text>
        </Text>
        {query && <Text color={theme.accent}>/{query}</Text>}
      </Box>
      {bar === 'fuzzy' && (
        <CommandBar
          prefix="/"
          initial={query}
          onChange={setQuery}
          onSubmit={() => setBar(null)}
          onCancel={() => {
            setQuery('');
            setBar(null);
          }}
        />
      )}
      {bar === 'sort' && (
        <SortBar
          options={columns.map((c) => ({ key: c.key, label: c.label.toLowerCase() }))}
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
        columns={columns}
        getId={(p) => p.id}
        cursor={cursor}
        width={ctx.size.columns - 2}
        maxRows={Math.max(4, ctx.size.rows - 12)}
        sortKey={sortKey}
        sortDesc={sortDesc}
        emptyText="No projects match."
      />
      {/* last on purpose: an absolute box is painted in tree order */}
      {creating &&
        (() => {
          const rowCount = scopes.length > 1 ? 3 : 3;
          const inner = Math.min(88, ctx.size.columns - 8) - 4;
          const lines = Math.max(3, Math.min(10, ctx.size.rows - 8 - formHeight(rowCount) - 4));
          return (
            <Popup
              {...popupPlacement(
                ctx.size,
                { width: inner + 4, height: formHeight(rowCount, lines + 2) },
                ctx.cmdOpen,
              )}
            >
              <NewProjectModal
                scopes={scopes}
                scopeKey={teamFilter}
                width={inner}
                briefLines={lines}
                onSubmit={create}
                onCancel={() => setCreating(false)}
              />
            </Popup>
          );
        })()}
      {opening &&
        (() => {
          const inner = Math.min(80, ctx.size.columns - 8) - 4;
          const lines = 5;
          const place = popupPlacement(ctx.size, { width: inner + 4, height: creationHeight(lines) }, ctx.cmdOpen);
          return (
            <Popup {...place}>
              <CreationProgress
                state={{
                  title: `${opening.name} — ${opening.then === 'shell' ? 'a shell in its worktree' : 'a design session'}`,
                  startedAt: opening.at,
                  activity: plans.find((p) => p.id === opening.id)?.activity.slice(-lines) ?? [],
                  // a checkout that could not be cut never sends a ready, so
                  // the spinner has to learn about it from the record
                  done: (() => {
                    const err = plans.find((p) => p.id === opening.id)?.error;
                    return err ? { ok: false, summary: err } : undefined;
                  })(),
                }}
                verb="cutting a worktree"
                hint="esc: stop watching — the checkout is still cut, and c or S will be instant"
                width={inner}
                lines={lines}
                now={ctx.now}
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

function bar10(progress: number, width = 8): string {
  const filled = Math.round(progress * width);
  return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

export const projectsKeys: Array<[string, string]> = [
  ['enter', 'open project'],
  ['n', 'new project'],
  ['p', 'the plan document'],
  ['c', 'chat about it (worktree + claude)'],
  ['S', 'shell in its worktree'],
  ['o', 'open in browser'],
  ['/', 'filter'],
  ['t', 'team'],
  [', s', 'sort'],
  ['r', 'refresh'],
];
