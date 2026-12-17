# Code map

Where things live. Kept out of the [documentation site](https://jubrad.github.io/colinear/) on
purpose: it is a map for someone editing this repository, and it goes stale the moment a file moves.
The site covers what colinear does; [DESIGN.md](DESIGN.md) covers how it works.

```
src/index.tsx        entry + process modes: bare `coli` supervises a TUI child (respawns it on
                     exit code 75 = `R` reload); `--tui` runs the client (alt-screen, DEC-2026
                     sync-output wrapping, stderr diversion, the attach loop TUI ⇄ interactive
                     claude/shell/editor); `daemon [status|stop|socket]` runs/controls the backend;
                     `gc`, `contexts`, `init`, `issue add`, `backup`/`restore` and `demo` are
                     standalone commands, most of which work with the daemon down
src/daemon.ts        the backend process: owns Dispatcher, store, persistence, PR polling and the
                     Linear sweeps; unix-socket server — hello(snapshot) then a delta stream per
                     client, commands in, toasts out; pidfile for status/stop
src/client.ts        the TUI's half: connects (spawning a detached daemon if none is up), turns the
                     local store into a mirror, and exposes DispatcherApi — the interface views call,
                     implemented for real by Dispatcher and by message-passing here
src/app.tsx          view stack + `:` palette, AppCtx provider, global keys (`` ` `` keys popup, `@`
                     chat, `\` rail, the `space` search menu and its finder), the one-row title bar and crumbs, clock (pauses when no
                     task is timing), terminal size, toasts. Hands views a size corrected for
                     the title row and floating overlays (see DESIGN.md, rendering gotchas)
src/theme.ts         colour themes: seventeen role tokens per theme (THEMES), applyTheme fills
                     `theme`/STATUS_COLORS/REVIEW_COLORS in place so a switch is a re-render,
                     and palette() for maps built from them at import. theme.check.ts fails on
                     any colour literal outside it
src/core/
  types.ts           all shared types: Task, TaskStatus, TriageVerdict (incl. split-plan subtasks,
                     verification tier, repo pick), PrInfo, RepoConfig, Config
  context.ts         which config + state dir this process uses (--context/-c, COLINEAR_CONTEXT,
                     COLINEAR_STATE_DIR). A leaf module evaluated before anything derives a path
                     from it; re-exports STATE_DIR through log.ts
  config.ts          ~/.config/colinear/config.json (legacy ~/.colinear.json), the context layer
                     over it, repos allowlist normalization (remote/pushRemote/prBase are GIT
                     REMOTE NAMES), --team flag
  store.ts           observable Map<issueId, Task> + version counter. Two modes: the daemon's is the
                     source of truth and emits a CDC delta per mutation; a client's is a mirror
                     (hydrate + apply) whose writes forward to the daemon instead of applying locally
  delta.ts           wire format: Change/Delta/Snapshot, WireTask (question minus its callback), and
                     encodePatch — cleared fields travel separately because JSON drops undefined
  protocol.ts        socket path, PROTOCOL_VERSION, Command/ClientMsg/ServerMsg, NDJSON codec
                     (a command the daemon has no case for is reported, not swallowed —
                     an additive command needs no version bump, but it must not go quiet)
  store.check.ts     `npm run check`: replays a realistic mutation sequence into a mirror and asserts
                     they agree (cleared fields, activity cap, answer callback, gap → re-snapshot,
                     the :todo singleton)
  hooks.ts           useTasks(): memoized per store.version — identity stability is load-bearing (see gotchas)
  dispatcher.ts      the heart: queue + concurrency (default 3), runTask (triage→work→checks),
                     worktree management (PR-branch adoption, existing-worktree reuse), prompts
                     (taskContext block shared by all sessions), fixci mode, suspend/cancel/resume/
                     redispatch, blocked-task queueing on Linear "blocks" relations, shutdown
  agent.ts           which runtime runs a session: agentFor(scope), agentNamed, runtimeFor/splitModel
                     (a model name may carry its runtime), and the registry of adapters. Nothing
                     outside core/agents/ imports an agent SDK
  agents/shared.ts   AgentBackend + RunSessionOpts + AgentCapabilities — the interface every
                     runtime implements, asked rather than assumed
  agents/claude.ts   Claude Code through the agent SDK: runSession(): query() wrapper — canUseTool intercepts AskUserQuestion and
                     relays the human answers via a deny message (hack; SDK "defer" would be cleaner).
                     The WHOLE question set is kept: AskUserQuestion carries up to four questions,
                     each with per-option descriptions, and answering only the first made the agent
                     re-ask the rest. Permission gates ride the same shape with allow/deny options,
                     usage/token accounting, structured output via outputFormat json_schema, resume/abort.
                     SessionInbox turns the prompt into an async iterable so the operator can push a
                     message into a live session (`M`); the session closes on `result` unless one is
                     pending, which is what keeps a normal run from hanging open. Gives task
                     sessions their `coli-<id>` name for cross-session messaging
  agents/codex.ts    OpenAI Codex through @openai/codex-sdk (`codex exec --json`): no questions,
                     no approvals, no in-process tools — capabilities say so
  models.ts          modelsFor(cfg, kind, override): the model + fallback for one kind of session
  sessions.ts        the in-memory registry of every running agent (AgentKind, start/update/end),
                     what :agents, the rail and the title bar's count read
  repoimport.ts       `r` on a review of an unconfigured repo / "clone from GitHub" in custom dispatch:
                     gh repo clone into cloneRoot, append to the config file's repos, reload
  modelcatalog.ts     the models each runtime reports (discoverModels), asked by the daemon on start
                     and daily, saved to models.json, pushed to clients; pickers and splitModel read it
  provider.ts        the IssueProvider interface + ProviderCapabilities: the only thing the app
                     knows about issue trackers. Adapters are registered in the map here rather
                     than by import side-effect, so a refactor can't silently unregister one
  providers/shared.ts leaf helpers every adapter needs (safeBranch, stateTypeOf, ALL_SCOPES) —
                     a leaf so provider.ts can import adapters without a cycle
  providers/linear.ts GraphQL client; queryIssuesPaged (cursor pagination, 500 cap) backs all issue
                     fetches; teams/projects/viewer/labels; mutations (create/assign/state/comment);
                     fetchBlockers (inverseRelations type "blocks")
  reviews.ts         the GitHub side of PR review: one GraphQL search for PRs awaiting me
                     (diff stats + branches included, archived repos excluded), repo matching
                     by git remote (a repo's colinear name rarely equals its GitHub slug),
                     deletePendingReviews + submitReview (deterministic posting);
                     adoptReview/parsePrSpec put a PR on the list by name, for your own,
                     which the review-requested search can never return
  reviewer.ts        assisted review: worktree on the PR head, one session that writes
                     .colinear-review.md, chat turns that resume it, doc watch, and the
                     deterministic post/approve/request-changes path; prepare() checks a PR out to
                     read with no session, so a diff never waits on one. The prompt carries
                     other reviewers' comments (fetchOthers) and asks for one overview per
                     changed file (FILE_NOTES_GUIDE)
  reviewrounds.ts    which pass this is when a review is one of several on the same change, and
                     the pacing guidance a reviewer gets for it
  fence.ts           fenced-JSON extraction for ```findings and ```plan: the block ends at the
                     first ``` where the JSON parses, never at a regex match
  selfreview.ts      the review machinery pointed at a task's branch: reviewTask writes the same
                     document in the task's worktree, absorb/editFinding/handBack, explainPrompt
                     (`a`/`c` in the annotated diff)
  taskreview.ts      the review loop around a task's work: actionable findings, the hand-back
                     text, and sweepTaskReviews — after-push reviews of a task's PR, driven by
                     the review poll. The before-push cycle lives in Dispatcher.reviewBeforePublishing
  prwork.ts          where each PR sits in the tracker's plan (issue, parent, project, initiative)
                     for :pulls' by-work layout: the provider's workForPrs (Linear: GitHub-link
                     attachments, then an identifier in the branch or title), else the issue an
                     identifier names; held 15 minutes
  myprs.ts           :pulls, the daemon half: one paged GraphQL search for every open PR you
                     authored (CI, verdicts, review threads, auto-merge and queue state),
                     threadState (open / answered / outdated / resolved), taskForPr, and the
                     deterministic actions — reply, mark ready, merge, mergeWhenReady (no method
                     first, for a merge queue; never --admin). MyPrs reads only while viewed:
                     cached on disk (myprs.json), the rows on screen first (fetchPrsByRef),
                     then the search page by page, each step merged (overlay) and broadcast
  prsessions.ts      which Claude Code / Codex sessions are behind a PR: reads whole transcripts
                     (async, re-read only on mtime/size change) for pr-link records, branches and
                     PR URLs; ties ranked named (PR body) > linked > branch > mentions
  prhandoff.ts       :pulls `r`: picks the author session (never a mention, never colinear's own
                     review) and resumes it headless in its cwd with the review's findings
  prs.ts             gh pr list per repo w/ tasks; matching: pinnedPr > branch match > identifier in
                     head/title, ranked OPEN > MERGED > CLOSED; stack chaining by baseRef; status
                     transitions (incl. un-failing error tasks that gain a live PR); CI babysitter
  statesync.ts       Linear state moves (dispatch→started, first PR→In Review), per-team state cache
  persist.ts         state.json v3: tasks (minus live question fn) + planner snapshots + UI prefs
                     the daemon owns; a view sets one over the socket (setUi), never locally;
                     debounced on store change + 10s heartbeat + flush on exit; atomic tmp+rename;
                     live statuses restore as `interrupted`
  guidance.ts        guidanceFor(scope): the general block plus whatever is scoped to this
                     prompt (triage / work / review / plan)
  coordinator.ts     EXPERIMENTAL: a tracking parent's coordinator session — prompt, family
                     snapshot, scratch cwd, and the CoordinatorTools interface the dispatcher
                     implements (message/cancel/propose against its own sub-issues only)
  channel.ts         EXPERIMENTAL coordination channels, per issue family AND per project
                     (SessionChannels is what one session belongs to; the tools' scope enum
                     holds exactly those, so membership stays enforced by construction):
                     per-channel jsonl message log +
                     per-reader cursors, behind a ChannelStore interface (the remote seam).
                     Off unless config `experimental` AND `experiments.coordination`
  gc.ts              which worktrees can go: finished tasks past a keep-window, review
                     checkouts of stale reviews, and directories no task claims (repo
                     re-routes leave those). Refuses to classify anything as an orphan
                     when no tasks loaded — empty state is indistinguishable from live work
  backup.ts          `coli backup` / `coli restore`: one archive per machine. Worktrees are
                     recorded as (git bundle of un-upstreamed commits, patch of the dirty
                     tree, tar of untracked) rather than copied — a copied worktree is inert
                     (.git is a pointer file) and git's own ignore rules drop target/ and
                     friends for free. Restore rewrites every absolute path when home moves:
                     config, state, plans, the *encoding* of transcript directory names, and
                     the transcripts' own contents (every record carries the cwd it happened
                     in, plus the files tools touched) — by extension, never by sniffing
  backupcrypt.ts     the archive's encryption: a random AES-256-GCM key for the body, wrapped
                     by scrypt over the operator's passphrase and carried in the header, so one
                     file moves and one secret is remembered; authenticated, so a tampered
                     archive fails instead of restoring
  backup.check.ts    the round trip as a gate: a whole fake installation moved between two
                     home directories, asserting on what came out (bin/check runs it)
  worktrees.ts       what git thinks is checked out vs what is there. A worktree removed by
                     anything but `git worktree remove` stays *registered* (`prunable` in
                     the porcelain), and that stale entry was what the branch lookup
                     answered with — so a resume started an agent in a deleted directory.
                     The lookup prunes, skips prunable/locked, and reports what was lost
  worktrees.check.ts clobber a checkout and prove it comes back: branch, HEAD and committed
                     work restored, uncommitted honestly not (bin/check runs it)
  diff.ts            unified diff → flat rows that know their file and new-side line number;
                     expands tabs at parse time (one character, one column) and wraps long
                     lines into visual rows; layoutMargin aligns annotations beside them
  diff.check.ts      a tab-indented diff measured in the columns a terminal actually paints:
                     every row fits its pane at every width (bin/check runs it)
  hunks.ts           a diff's hunks for reading: each tiered (critical · behaviour · plumbing ·
                     docs · tests · mechanical) by path/shape rules and the reviewer's ```tiers
                     fence, keyed by its changed lines so a read mark survives a rebase;
                     bandRows draws the banners and folds (ui/hunks.check.ts covers it).
                     Risk rules are per language and match code only — comments, strings
                     and imports out first; a rename or a value passed along is a shape
  classify.ts        the classifier: a cheap model (Haiku unless model.classify) tiers and groups
                     every PR asked of you from GitHub's diff after each review poll; answers kept
                     on the review by hunk key so a push sends only what changed (classify.check.ts)
  hunkgroups.ts      related hunks and the order to read them: each name a change declares
                     groups every hunk that mentions it (plus the reviewer's own groups);
                     readingOrder lists critical → behaviour → plumbing with groups kept
                     together, low signal last — what s, }/{ and the H list walk
  symbols.ts         reading around a diff, the pure half: the symbols on a line (declared name
                     first), what kind of mention a hit is (def/call/ref/import), hit ranking
  codesearch.ts      the daemon half: git grep over a checkout's HEAD (`/` and `*` in the
                     annotated diff), diffOver (the review/self-review range fallback), and
                     expandDiff — a changed file widened to the whole file, an unchanged one
                     opened as an all-context diff; liveDiff — a task's worktree as it stands,
                     uncommitted and untracked work included, marked with markFiles. codesearch.check.ts runs both against a
                     throwaway repo: line numbers survive widening, nothing new is commentable
  changes.ts         live change counts for a working task's worktree: files, lines in and out
                     against where the branch left its base, uncommitted files — untracked ones
                     read rather than `git add -N`'d, so the agent's index is never touched.
                     Polled by Dispatcher.measureLive; changes.check.ts runs it on a real repo
                     clearBrokenSubmodules undoes the wreckage `submodule.recurse` leaves in
                     a linked worktree, which otherwise wedges a review permanently
  reviewer.check.ts  an info finding reaches no review body, over every caller shape and
                     every event — the guarantee that has escaped twice — and only a stale
                     anchor is read as one (bin/check runs it)
  todo.ts            :todo's pure half — every source (reviews, tasks, issues, milestones,
                     projects) reduced to one TodoItem shape and scored; the ranking prompt
                     (policy configurable, contract not), applyRanking (the agent orders by key,
                     can't add), and handledReason, which ticks rows off against live state
  todo.check.ts      the scoring with a fixed clock: working-hour SLA, dedupe, ranking can't
                     invent (bin/check runs it)
  jobs.ts            JobRunner: the cron clock (croner), a run's session, and the job's colinear
                     actions as tools — only the granted ones exist; approve refuses without a
                     clean review of the current head. jobs.check.ts holds those rules
  todolist.ts        TodoManager, the daemon half: gather (tracker + a fresh review poll),
                     land colinear's order, then one read-only ranking session; optional clock
  planner.ts         :plan chat — long-lived SDK session (streaming input via AsyncIterable),
                     read-only (denies Write/Edit), parses ```json subtasks fence into drafts,
                     approve() creates Linear sub-issues; snapshot/restore for persistence
  answers.ts         the $EDITOR path for questions: renders a question set as a markdown form and
                     parses the filled-in `Answer:` blocks back (forgiving — a human edited it)
  attach.ts          `s`/`S`: in-place terminal handoff (pending-action consumed by index.tsx loop)
                     or external window via script file (Ghostty/Terminal); suspend-first for live agents
  checks.ts          per-repo shell checks in the worktree
  customviews.ts     ~/.config/colinear/views/*.json → declarative issue filters
  newissue.ts        `n`: one-off structured-output session drafts an issue from a description;
                     with team `auto` it picks one of the tracker's teams by key (an enum in the
                     schema, refused if it names anything else). newissue.check.ts holds that
  split.ts           a too_big plan → sub-issues: fileSplit (blocks relations, drops, partial-failure
                     message) shared by plan review's A/D and the dispatcher's autoSplit, and
                     autoSplitDecision (when the daemon splits on its own). split.check.ts holds it
  fleet.ts           every agent and task by whose move it is — a question, a step only you can
                     take (nextStep: failed, draft to promote, approved, …), working, waiting on
                     someone else, done. A task's row comes from the store (its sessions end long
                     before it does); sessions with no task (plans, drafts) from the registry.
                     Plus the seen-map that makes one "new". :agents and the rail both read it;
                     fleet.check.ts holds the grouping and unread rules
  ask.ts             the `@` chat: AskChat (one resumable conversation whose tools read colinear and
                     add/start local reviews; review_menu presses a PR's p/m menus, waiting for the
                     operator's y unless set_confirm turned that off; list/save/run jobs, save
                     asked first too — jobPlan says what it would change), AskStore (every
                     conversation kept under ask/conversations)
  reviewmenu.ts      a PR workspace's p and m menus as data: items, why one is off, the action —
                     ReviewsView draws them and the @ chat's agent presses them. sentAtHead and
                     reviewedAtHead: a review goes up once per head, and a head reviewed is sent,
                     not reviewed again, unless forced — resend.check.ts holds that
  disksessions.ts    :sessions — every Claude Code and Codex transcript on disk, described from
                     its first lines (project, branch, title), newest first
  staleness.ts       hideStaleDays: per-view thresholds, and what "quiet" means for a task or review
  spend.ts           a row's cost from its ledger, keeping "unpriced" distinct from zero
  projectplan.ts     project plans: the tracker's document is the truth, plans/<project>.md a draft
                     workspace, nothing published until the operator says
  newproject.ts      drafting a tracker project from a prompt (`:projects` n)
  init.ts            `coli init`: tracker, key, repos, scope — asks, never overwrites unasked
  demo.ts            demo mode: a populated board over the sqlite tracker with nothing behind it —
                     no sessions, no git, no gh, nothing billed
  highlight.ts       syntax spans for the diff, lexed per hunk so multi-line constructs colour right
  tunnel.ts          the ssh forward to a remote daemon's socket (`"forward": true`), a child of the
                     session that opened it
  open.ts            openUrl
  providers/sqlite.ts a local tracker in a sqlite file (node:sqlite, loaded lazily): the no-account
                     path, the demo's backing store, and the second implementation of the
                     provider interface
  notify.ts          terminal-notifier (click-through URL) with osascript fallback
  log.ts             append log at ~/.local/state/colinear/colinear.log (also captures diverted stderr)
src/ui/              presentation primitives: Table (generic sortable), CommandBar (prompt+ranked
                     completion; rank = prefix>substring>subsequence), CommandPalette (`:`),
                     Popup.tsx (an edit over the view it came from — renders last, explicit
                     height), TextArea, AnnotatedDiff.tsx (the review/task diff with its margin,
                     file overviews and comment counts), ReadingList.tsx (what to read, in order:
                     tiers, groups and hunks — the :reviews preview and H in the diff), held.ts (useHeldIndex/useHeldPos: a
                     cursor that stays on its item as a list re-sorts), keptquery.ts (useKeptQuery: a view's
                     `/` filter kept for the run, so esc back lands on the same search; keptquery.check.ts), stacks.ts (PR stacks as
                     header + member lines, used by :pulls), KeyMenu.tsx (a prefix key's
                     menu of keys, Helix-style: space, r, p, m, v, s, /), FindPicker.tsx (`space space`:
                     everything colinear holds, narrowed as you type), PromptInput.tsx, HandoffHistory.tsx (every round a
                     review went to a PR's author, and the answer), SortBar, AskPopup (`@`; askpopup.check.ts renders it), wheel.ts (↑/↓ and a touchpad as a scroll, every arrow of a burst counted),
                     clipboard.ts, modals (Dispatch/EditTask/SubIssue/ReviewOptions — `c` in :reviews, NewIssue — `n` in :issues, NewProject, Job, ReviewDoc, Answer, CreationProgress), and Form.tsx — the pieces new popup forms are built from (one label column, one-line choice rows, a fixed-height help area, key hints, the standard form's sizing), ChatLog.tsx (an agent conversation wrapped and scrollable, plus `Working`, the spinner shown while an agent has something of yours), CodeSearch.tsx (the `/` and `*` popup over the annotated diff), AgentRail.tsx (every agent beside every view, `\`),
                     Header.tsx (the title bar) / Crumbs, format helpers, AppCtx definition (context.ts)
src/views/           registry.ts maps names/aliases → components + hotkey help; issues/board/tasks/
                     agents/family/task/diff/projects/project/plan/reviews/pulls/todo/jobs/sessions/
                     costs/logs/gc/chan/config/theme/help; custom views wrap
                     IssuesView with a spec. taskActions.tsx holds the verbs a task has (cancel,
                     resume, force, rebase, attach, edit, escalate, …) plus their modals, so the
                     board and :agents (its groups and its table, TaskTable.tsx) are renderings of one set of actions.
                     taskLens.ts is the other half of that: status words, CI text, the fuzzy
                     matcher and the sort comparator, so a query or a sort key means the same
                     thing everywhere rather than being reimplemented per view.
                     BoardView draws one grid two ways — statuses as columns, or `t` to transpose
                     them into full-width rows — off the same cursor; windowColumn windows cards
                     down a column, windowLane windows cards across a row.
                     ChannelView tails a coordination channel (experimental). TaskTable.tsx is
                     :tasks (the board as a list, families folded under parents) and :agents'
                     table; DetailPane.tsx the task pane beside them. reviewparam.check.ts, prabout.check.ts (a PR workspace shows its description and files before a checkout), pullsfind.check.ts (a PR asked for by name is :pulls searched for it), pullswork.check.ts (:pulls by work: pullswork.ts groups every PR by initiative › project › parent issue),
                     reviewmenu.check.ts and menus.check.ts render views (and the whole app): :reviews
                     applies its param once, and every key menu works
src/tools/gen-docs.ts the docs generator behind bin/gen-docs: the views table from registry.ts,
                     a page per view, every alias documented
src/doctor.ts        npm run doctor — env sanity CLI
```
