import { createElement, type ComponentType } from 'react';
import { loadCustomViews } from '../core/customviews.js';
import type { Candidate } from '../ui/CommandBar.js';
import { BoardView, boardKeys } from './BoardView.js';
import { ConfigView, configKeys } from './ConfigView.js';
import { CostsView, costsKeys } from './CostsView.js';
import { ChannelView, channelKeys } from './ChannelView.js';
import { ChatView, chatKeys } from './ChatView.js';
import { AgentsView, agentsKeys } from './AgentsView.js';
import { DiffView, diffKeys } from './DiffView.js';
import { FamilyView, familyKeys } from './FamilyView.js';
import { GcView, gcKeys } from './GcView.js';
import { HelpView, helpKeys } from './HelpView.js';
import { IssuesView, issuesKeys } from './IssuesView.js';
import { JobsView, jobsKeys } from './JobsView.js';
import { LogsView, logsKeys } from './LogsView.js';
import { ProjectsView, projectsKeys } from './ProjectsView.js';
import { ProjectView, projectKeys } from './ProjectView.js';
import { ReviewsView, reviewsKeys } from './ReviewsView.js';
import { TaskView, taskKeys } from './TaskView.js';
import { ThemeView, themeKeys } from './ThemeView.js';
import { PrsView, prsKeys } from './PrsView.js';
import { TasksView, tasksKeys } from './TaskTable.js';
import { SessionsView, sessionsKeys } from './SessionsView.js';
import { TodoView, todoKeys } from './TodoView.js';

export interface ViewDef {
  name: string;
  aliases: string[];
  describe: string;
  Component: ComponentType<{ param?: string }>;
  keys: Array<[string, string]>;
  custom?: boolean;
}

const builtinViews: ViewDef[] = [
  {
    name: 'issues',
    aliases: ['i', 'is'],
    describe: 'browse the tracker and dispatch agents',
    Component: IssuesView,
    keys: issuesKeys,
  },
  {
    name: 'board',
    aliases: ['b', 'bo'],
    describe: 'agent kanban board',
    Component: BoardView,
    keys: boardKeys,
  },
  {
    name: 'task',
    aliases: ['ta'],
    describe: 'task detail + live log (:task CLOUD-123)',
    Component: TaskView,
    keys: taskKeys,
  },
  {
    name: 'projects',
    aliases: ['pj', 'proj'],
    describe: 'projects in the tracker',
    Component: ProjectsView,
    keys: projectsKeys,
  },
  {
    // not "pr": that reads as pull request, and :reviews owns it
    name: 'project',
    aliases: ['p'],
    describe: 'project kanban (:project NAME)',
    Component: ProjectView,
    keys: projectKeys,
  },
  {
    name: 'plan',
    aliases: ['chat'],
    describe: 'project planning chat (:plan PROJECT)',
    Component: ChatView,
    keys: chatKeys,
  },
  {
    name: 'reviews',
    aliases: ['rev', 'pr'],
    describe: "one PR's review workspace: diff, document, pre-review, post, merge (bare :reviews opens :pulls)",
    Component: ReviewsView,
    keys: reviewsKeys,
  },
  {
    name: 'todo',
    aliases: ['next', 'agenda', 'recs'],
    describe: 'what to do next: reviews, waiting agents, deadlines, ranked',
    Component: TodoView,
    keys: todoKeys,
  },
  {
    name: 'jobs',
    aliases: ['job', 'j', 'cron'],
    describe: 'work asked of colinear directly, by hand or on a schedule, and what each run reported',
    Component: JobsView,
    keys: jobsKeys,
  },
  {
    name: 'costs',
    aliases: ['cost', '$'],
    describe: 'spend per ticket',
    Component: CostsView,
    keys: costsKeys,
  },
  {
    name: 'logs',
    aliases: ['log', 'debug'],
    describe: 'live debug log (what colinear is actually doing)',
    Component: LogsView,
    keys: logsKeys,
  },
  {
    name: 'diff',
    aliases: ['selfreview'],
    describe: "read a task's own branch before promoting its draft PR",
    Component: DiffView,
    keys: diffKeys,
  },
  {
    name: 'agents',
    aliases: ['ps', 'ls'],
    describe: 'every agent and task: what needs you, what is working, what waits',
    Component: AgentsView,
    keys: agentsKeys,
  },
  {
    name: 'tasks',
    aliases: ['t'],
    describe: 'the board as a list: by column, each parent with its sub-issues under it',
    Component: TasksView,
    keys: tasksKeys,
  },
  {
    name: 'family',
    aliases: ['fam', 'subs'],
    describe: 'split work: every tracking parent and its sub-issue tasks',
    Component: FamilyView,
    keys: familyKeys,
  },
  {
    name: 'gc',
    aliases: ['disk'],
    describe: 'reclaim worktree disk and finished cards',
    Component: GcView,
    keys: gcKeys,
  },
  {
    name: 'chan',
    aliases: ['channel', 'irc'],
    describe: 'coordination channels (experimental — :chan CLO-67)',
    Component: ChannelView,
    keys: channelKeys,
  },
  {
    name: 'config',
    aliases: ['cfg'],
    describe: 'view & edit colinear config',
    Component: ConfigView,
    keys: configKeys,
  },
  {
    name: 'pulls',
    aliases: ['prs', 'mine', 'my'],
    describe: 'the PR inbox: reviews asked of you and your team, local drafts, your PRs by whose move it is',
    Component: PrsView,
    keys: prsKeys,
  },
  {
    name: 'sessions',
    aliases: ['sess', 'claude', 'codex'],
    describe: 'your Claude Code and Codex conversations — enter resumes one',
    Component: SessionsView,
    keys: sessionsKeys,
  },
  {
    name: 'theme',
    aliases: ['themes', 'colors'],
    describe: 'pick a colour theme, trying each as you move',
    Component: ThemeView,
    keys: themeKeys,
  },
  {
    name: 'help',
    aliases: ['h'],
    describe: 'views, keys, custom view schema',
    Component: HelpView,
    keys: helpKeys,
  },
];

export let views: ViewDef[] = [...builtinViews];

/** (Re)load ~/.config/colinear/views/*.json into the registry. Returns count. */
export function reloadCustomViews(): number {
  const specs = loadCustomViews();
  const custom: ViewDef[] = specs.map((spec) => ({
    name: spec.name,
    aliases: spec.aliases ?? [],
    describe: spec.describe ?? `custom view (${spec.name}.json)`,
    Component: (props: { param?: string }) => createElement(IssuesView, { ...props, spec }),
    keys: issuesKeys,
    custom: true,
  }));
  views = [...builtinViews, ...custom.filter((c) => !builtinViews.some((b) => b.name === c.name))];
  return custom.length;
}

reloadCustomViews();

export function findView(nameOrAlias: string): ViewDef | undefined {
  const n = nameOrAlias.toLowerCase();
  return views.find((v) => v.name === n || v.aliases.includes(n));
}

export function commandCandidates(): Candidate[] {
  return [
    ...views.map((v) => ({ label: `${v.name} — ${v.describe}`, value: v.name })),
    { label: 'reload — reload custom views', value: 'reload' },
  ];
}
