# colinear docs

- **[Demo mode](demo.md)** — `coli demo`: a populated board, no account, nothing billed
- **[Getting started](getting-started.md)** — install, configure, dispatch your first issue
- **[Security & blast radius](security.md)** — what colinear can touch, what it can't, where your data lives
- **[How dispatch works](dispatch.md)** — the triage → work → checks pipeline, messaging agents, sessions
- **[Configuration](configuration.md)** — every option and its default
- **[Remote daemon](remote.md)** — run the daemon on a VM, drive it over ssh *(work in progress)*
- **[Docker](docker.md)** — the daemon (and therefore agents) in a container *(work in progress)*
- **[CLI](cli.md)** — `coli`, `init`, `daemon`, `gc`, `contexts`, `doctor`
- **[Architecture](../DESIGN.md)** — how it works inside

## Views

`:` opens the command bar; tab completes. Most views also have a short alias.

![The command bar open over the board, listing the views it can jump to with a one-line description of each](images/command-palette.png)

<!-- generated: views (bin/gen-docs) -->
| view | aliases | what it's for |
|---|---|---|
| [`:issues`](views/issues.md) | `i` `is` | browse the tracker and dispatch agents |
| [`:board`](views/board.md) | `b` `bo` | agent kanban board |
| [`:task`](views/task.md) | `ta` | task detail + live log (:task CLOUD-123) |
| [`:projects`](views/projects.md) | `pj` `proj` | projects in the tracker |
| [`:project`](views/projects.md) | `p` | project kanban (:project NAME) |
| [`:plan`](views/plan.md) | `chat` | project planning chat (:plan PROJECT) |
| [`:reviews`](views/reviews.md) | `rev` `pr` | one PR's review workspace: diff, document, pre-review, post, merge (bare :reviews opens :pulls) |
| [`:todo`](views/todo.md) | `next` `agenda` `recs` | what to do next: reviews, waiting agents, deadlines, ranked |
| [`:jobs`](views/jobs.md) | `job` `j` `cron` | work asked of colinear directly, by hand or on a schedule, and what each run reported |
| [`:costs`](views/costs.md) | `cost` `$` | spend per ticket |
| [`:logs`](views/logs.md) | `log` `debug` | live debug log (what colinear is actually doing) |
| [`:diff`](views/diff.md) | `selfreview` | read a task's own branch before promoting its draft PR |
| [`:agents`](views/agents.md) | `ps` `ls` | every agent and task: what needs you, what is working, what waits |
| [`:tasks`](views/tasks.md) | `t` | the board as a list: by column, each parent with its sub-issues under it |
| [`:family`](views/family.md) | `fam` `subs` | split work: every tracking parent and its sub-issue tasks |
| [`:gc`](views/gc.md) | `disk` | reclaim worktree disk and finished cards |
| [`:chan`](views/chan.md) | `channel` `irc` | coordination channels (experimental — :chan CLO-67) |
| [`:config`](views/config.md) | `cfg` | view & edit colinear config |
| [`:pulls`](views/pulls.md) | `prs` `mine` `my` | the PR inbox: reviews asked of you and your team, local drafts, your PRs by whose move it is |
| [`:sessions`](views/sessions.md) | `sess` `claude` `codex` | your Claude Code and Codex conversations — enter resumes one |
| [`:theme`](views/theme.md) | `themes` `colors` | pick a colour theme, trying each as you move |
| [`:help`](views/help.md) | `h` | views, keys, custom view schema |
<!-- /generated -->

## Global keys

The line across the top is always there: who you are, how many agents are running (work, reviews,
jobs, plans and drafts alike) and how many need you, what they've cost over the retention window, and the context if it isn't the
default. The keys used to fill a four-row header there; they're behind `` ` `` now.

**Movement is `ijkl` everywhere,** laid out like the arrow keys: `i` up, `k` down, `j` left, `l` right.
That holds in every list, every scrolling pane and every popup, and on a form's choice rows `j`/`l`
step through the options. The arrow keys always work too.

| key | what |
|---|---|
| `space` | the **search menu**: `space space` find anything colinear holds (a task, review, your PR or session) and go to it · `space i` an issue in the tracker, past the list's filters · `space p` a PR by `owner/repo#123` or URL · `space s` sessions · `space v` views · `space a` ask |
| `:` | go to a view: a palette listing every view, narrowed as you type. `↑`/`↓` pick, `tab` completes, `enter` opens. An argument after the name still works (`:task CLO-142`) |
| `` ` `` | the keys for the view you're on, and the global ones, in a popup. `` ` ``, `esc` or `q` closes it |
| `@` | [ask colinear](#asking-colinear) to do something |
| `?` | help |
| `esc` | clear filters, then go back. A view's `/` filter is otherwise kept: leave the view (enter on a row, `:` elsewhere) and come back, and it is still on, until you clear it or quit |
| `q` | back, or quit at the root |
| `R` | reload the frontend on new code — agents keep running |
| `\` | the [agent rail](views/agents.md#beside-every-view) beside every view |
| `ctrl+c` | quit |

## Key menus

Some keys open a menu of keys rather than doing one thing, the way Helix's space mode works. The
menu opens in the middle of the screen, like other popups, and the next key picks one, so `r l` is one
action. `esc`, or any key not in the menu, closes it without doing anything. The keys popup (`` ` ``)
lists each menu with what it holds.

| menu | where | holds |
|---|---|---|
| `space` | everywhere | finding things: `space` anything, `i` an issue, `p` a PR, `s` sessions, `v` views, `a` ask |
| `r` | [:reviews](views/reviews.md), [:pulls](views/pulls.md) | reviewing: `r` remote (to post), `l` local (to the agent that wrote it), `c` custom, `h` the hand-off history |
| `p` | :reviews (a PR's workspace) | posting: `p` comments, `a` approve, `x` request changes, `n` the note |
| `m` | :reviews, :pulls | shipping: `m` merge now, `w` merge when ready, and in :pulls `r` ready for review |
| `v` | the board, :tasks, :agents, :family | where else a task shows: `r` its PR (or its local draft, before it pushes), `d` its diff |
| `s` | [the board](views/board.md), :tasks, :agents, :family, :pulls | getting into a task: `s` attach claude, `h` a shell, `d` the diff |
| `/` | the [annotated diff](views/diff.md) | reading around the change: `/` text, `*` call sites, `s` a symbol, `x` the whole file |

Everything that reaches GitHub (posting, a verdict, merging) is behind a menu, so a stray key never
does it. The menu is the deliberate step, so a pick runs at once: `p a` approves, `r l` sends.
Set [`confirmMenuActions`](configuration.md) to `true` for a `y` after each pick as well. With `space` taken by the search menu, **`x` marks** a row wherever a
list lets you pick several: issues to dispatch, worktrees to remove (`D` removes them), sub-issues
to drop from a plan.

## Asking colinear

`@` opens a chat with an agent that can run colinear. Ask it for something in your own words:
"find all PRs in the stack under owner/repo#123, add them to reviews and start a local review on each".
It works it out with the GitHub CLI and colinear's own tools, then says what it did. Its tools:

- `list_reviews` and `list_tasks`;
- `review_status` for one PR's review;
- `add_review`, which puts a PR on the review list;
- `start_review`, which starts colinear's local pre-review of a PR in the background, so it can start
  several and report back;
- `wait_for_reviews`, which waits for the reviews it started to finish and says how each came out,
  so a sweep can start them all, wait, then post;
- `review_menu`, which presses a key in a PR's workspace, as you would: `p p` posts the comments,
  `p a` approves with the review, `p x` requests changes with it, `m m` merges now, and `m w` turns
  merge when ready on or off;
- `list_jobs`, `job_report`, `save_job` and `run_job`, which manage [jobs](views/jobs.md): list
  them, read a job's last run, create one or change it, and run one now.

**It posts and merges through the workspace's own menus.** `review_menu` is the same `p` and `m`
menus you press. It has the same items, it says why an item is off when the menu would grey it out,
and it makes the same calls. `review_status` lists the menu for the agent. It only presses what
you've asked for.

**It reviews and sends once per head.** `start_review` on a PR already reviewed at its current head
doesn't review it again: the review there is the one to send. A press that would send what already
went up at this head sends nothing and says so. Both take `force`, which the agent sets only when you
ask it to re-review or to send again.

**It can set up jobs.** Ask for "a job that sweeps the dependabot PRs in owner/repo every weekday at
9" and it writes the job's prompt, schedule and what it may do. `save_job` asks first, the same way
a press does, and shows exactly what would be created or changed, e.g. "create job dep sweep: … ·
runs 0 9 * * 1-5 · may review, approve, merge?". It only grants what you asked for. A job it can't
create, such as one with a schedule cron doesn't understand, is refused with the reason. Running an
existing job doesn't ask, because its permissions were approved when it was saved.

**Each press asks you first, unless you tell it not to.** The chat shows the workspace's question
("approve owner/repo#12?"): `y` does it and `n` declines. If you've closed the chat, a toast says
it's waiting. `ctrl-x` withdraws a pending question. Tell it you don't need to be asked and it
stops asking for the rest of that conversation; the chat's title line says so while it's off. Tell
it to ask again to turn asking back on. A new conversation always asks. The agent is told what
GitHub said, not what it expected.

For example: "you don't need to ask me. Review every open dependabot PR in owner/repo, post the
reviews, and turn on merge when ready for the clean ones." To run that every morning without
being there, make it a [job](views/jobs.md#a-hands-off-dependency-sweep).

Nothing else reaches GitHub. Its shell can't run `gh pr merge`, `gh pr review`, `gh pr comment`,
`gh api` or `git push`, and it can't edit files. It runs under your `agentPermissionMode` and
`denyTools`, on Claude Code.

- **Scrolling:** `↑`/`↓` scroll the conversation, and so does a touchpad or mouse wheel.
  `pgup`/`pgdn` move a page. While your message spans several lines, `↑`/`↓` move between its lines.
- **Messages and replies:** `enter` sends. A message typed while it's working waits its turn. The line
  above the input shows what it's doing right now.
- **Closing:** `esc` closes the chat and the agent keeps working. When it replies, a toast says so,
  and `@` shows the conversation again.
- **Starting over:** `ctrl-n` starts a new conversation; the one before is kept. `ctrl-x` stops the
  current one.
- **History:** every conversation is kept. `ctrl-o` lists them, newest first, with when each was last
  used and how long it is. `enter` opens one again, and the next message resumes its session, so
  the agent remembers it. A reply to a conversation you've moved away from still lands in that
  conversation. After a restart, the most recent one is open.

Conversations are saved in the state directory (`ask/conversations/`), so they survive the frontend
and the daemon restarting. Each message resumes
the same session, so "and the next one" means what you'd expect.

## Sorting

Every sortable view (the agents table, the board, `:issues`, `:projects`, `:pulls`, `:costs`)
sorts the same way. `,` opens the sort bar, which lists the columns in a row:

- **Pick a column:** `tab` or `←` `→` walks the columns, and typing jumps to one (`tok` lands on
  tokens).
- **Sort:** `enter` sorts by the column under the cursor. On the column that's already sorted, it
  reverses. A date, a size or a cost starts descending (newest or biggest first); anything else
  starts ascending.
- **Choose a direction:** `↑` sorts ascending and `↓` descending, so a direction never takes two
  steps. `shift-enter` also reverses in terminals that report it; most send plain enter for it, which
  is why `↓` exists.
- **Leave:** `esc` closes the bar without changing anything.

The sorted column's header carries ↑ or ↓. The old keys (`s` in `:issues`, `:projects` and
`:costs`) open the same bar.
