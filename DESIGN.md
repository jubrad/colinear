# colinear — design notes

## What it is

A k9s-style Ink TUI that dispatches Claude Code agents (via `@anthropic-ai/claude-agent-sdk`) against Linear issues. One git worktree per issue, kanban board of agent progress, draft-PR-only output, human-in-the-loop for questions/escalations/promotion. Runs on Claude subscription auth: the SDK uses the logged-in `claude` CLI when `ANTHROPIC_API_KEY` is unset — never set that env var here.

Stack: TypeScript (strict, NodeNext ESM — all internal imports use `.js` suffixes), React 18 + Ink 5, no test framework. `npm run dev` = tsx; `npm run build` = tsc → `dist/` (`coli`/`colinear` bins via `npm link` run dist, so **rebuild after changes**).

## How it works

Two processes, one authoritative store, and a mirror that is never allowed to lie. (File-by-file map: [CODEMAP.md](https://github.com/jubrad/colinear/blob/main/CODEMAP.md).)

```mermaid
flowchart LR
  subgraph tui["TUI process — coli --tui"]
    views["views (Ink)"] <--> mirror[("store mirror")]
  end
  subgraph daemon["daemon process — coli daemon"]
    store[("store")] --> disp["dispatcher"]
    disp --> sessions["agent sessions<br/>(one worktree each)"]
    store --> disk[("~/.local/state/colinear")]
    disp <--> tracker["tracker + gh"]
  end
  mirror -- "commands, changes" --> store
  store -- "snapshot, then deltas" --> mirror
```

The **daemon** owns everything stateful: the dispatcher, the store, persistence, PR polling and the
tracker sweeps. Agents therefore outlive the terminal — close it, `q`, or `R` onto a new build and
the work keeps running. `coli daemon stop` is the only thing that interrupts an agent.

The **TUI** is a client. It hydrates a mirror of the store and follows changes. `coli` starts both,
the daemon only if one isn't already listening on the context's socket.

The split is deliberately invisible to views:

| | |
|---|---|
| **Reads** | the mirror is a `Store` with the same API — `useTasks()` and `store.get()` don't know |
| **Writes** | `store.update()` on a mirror **forwards** and applies nothing locally; the authoritative delta comes back |
| **Callbacks** | `question.answer` can't cross a socket, so the mirror synthesizes one that sends `{answer, id, text}`; the real closure lives in the daemon |
| **Decisions** | anything that depends on what re-polling finds (`applyEdits`, promotion gates) is a dispatcher method, not view logic |

The rule that keeps it honest: **a mirror never mutates itself.** One local write that isn't
echoed by the daemon and the two copies disagree forever, silently.

### The mirror follows a log, not a feed

State reaches the client by change data capture. Every mutation stamps a delta with the version it
produced, so the client can tell "I have everything" from "I missed something" — a distinction a
plain event feed can't make.

```mermaid
sequenceDiagram
  participant V as view
  participant M as mirror
  participant D as daemon store
  V->>M: store.update(id, patch)
  M->>D: change
  D->>D: apply · version++ · append to log
  D-->>M: delta { version: n }
  alt n == mirror.version + 1
    M->>M: apply
  else gap
    M->>D: since(mirror.version)
    D-->>M: the tail, or a fresh snapshot if it<br/>fell off the 1000-delta log
  end
```

`npm run check` (`bin/check`) replays a recorded delta stream into a fresh mirror and asserts it
matches the daemon's store field for field. That replay is the only test in the repo, and it exists
because divergence here is invisible until someone acts on a stale card.

### Clocks

Nothing polls on render. Every recurring read lives in the daemon on a fixed timer:

| every | what runs | why that number |
|---|---|---|
| 2s | the running task's subtask checklist file | it drives a progress bar; the agent rewrites it mid-turn |
| 15s | what each working task's worktree has changed (`measureLive()`): files, lines, uncommitted | a card says what an agent has done, not only for how long; four cheap git reads per live task, nothing written when unchanged |
| 60s | PR state, CI rollup, review decision, mergeability | GitHub's own numbers move on this order; faster mostly buys rate limits |
| 60s | blocked recheck, retention sweep, closed-issue sweep, sub-issue rollup | one tick, four jobs — see `recheckBlocked()` |
| 5m | `gh` search for PRs awaiting your review, then a batched read of every live review it didn't return | a review request is not urgent, and the search is expensive. The second half is what keeps your own PRs and ones you have reviewed current, since the search no longer returns them |
| `todo.refreshMinutes` | re-rank `:todo` with the agent — off (`0`) by default | it spends tokens, so the operator chooses whether a clock may |
| 30s | due jobs (`JobRunner.tick`) | cron's grain is a minute; half that starts a run on its minute |

Two retries also sit on clocks: a session that dies before starting is requeued once after **5s**,
and a rate-limited session after **30s**. Both are one-shot — a second failure parks the task rather
than looping.

The blocked recheck is also **event-driven**: it runs whenever a task completes or a PR merges, so a
dependency clearing doesn't wait out the minute.

### The task state machine

```mermaid
stateDiagram-v2
  [*] --> queued: dispatch
  queued --> blocked: tracker says blocked
  blocked --> queued: blockers done · f forces
  queued --> triage: slot free
  triage --> working: verdict do
  triage --> needs_input: too_big · needs_info
  queued --> working: manual r · skip triage
  working --> needs_input: agent asks
  needs_input --> working: you answer · r
  working --> checks: agent done
  checks --> pr_open: draft PR
  checks --> error: checks failed
  pr_open --> done: merged
  working --> error: session failed
  error --> queued: r · a live PR appears
  working --> interrupted: cancel · quit
  interrupted --> queued: r
  done --> [*]: retention, after 30d
```

Concurrency is the whole scheduler: `pump()` starts tasks while `running < concurrency` and refills
as each finishes. There is no priority queue — the board's ordering is a view concern.

Three states sit outside that flow:

- **`tracking`** — a parent whose work happens in its sub-issues. A task enters it when its split
  plan is filed — by `A`/`D` in plan review, or straight from triage with `autoSplit`. It never
  runs a work session; the 60s sweep rolls its children up, and `M` or `r` starts a *coordinator* session instead (no
  worktree, no checks, no PR).
- **Manual dispatch** — `awaitingStart`. The worktree exists and the card sits in Working with
  nothing running, waiting for you to lay a skeleton down. `r` hands that same worktree to an agent.
- **Maintenance** (`fixci`, `rebase`) — runs against an already-open PR. The task keeps its status
  and shows a blinking dot rather than moving back to Working: the feature isn't being rewritten.

## Experiments

Features that work but aren't settled sit behind two flags: `experimental` (master) and
`experiments.<name>`. `experimentOn(cfg, name)` is the only way to ask; both must be true.
Two switches rather than one because the master is how you turn everything off at once
after a bad session, without losing which features you'd chosen. A feature named while the
master is off, or a name that isn't an experiment, is logged — an experiment that silently
doesn't run wastes an afternoon.

`EXPERIMENTS` in types.ts is the registry (name → one-line description); adding a feature
means adding a key there, gating it with `experimentOn`, and documenting it in README's
experiments table. Experimental views stay registered when disabled and explain how to turn
themselves on — a `:chan` that says "unknown view" teaches nothing.

Live experiment: **coordination channels** (COORDINATION.md). Worth knowing structurally:
the agent tools are an in-process MCP server built per session with the channel and username
closed over, so identity can't be spoofed by prompt; the message log lives in the state dir
and is written by the daemon, which is why the TUI polls it and sends operator posts back
over the socket instead of appending itself.

## Contexts

A context is a config file plus a state directory, and because the socket lives in that directory
it is also a whole separate daemon — two contexts can run at once and neither sees the other's
tasks. `--context work` / `-c work` / `COLINEAR_CONTEXT=work` select one; the default context keeps
the historical paths exactly.

Two constraints shaped the implementation:

- **Resolution has to happen before any path is derived.** `STATE_DIR` and `SOCKET_PATH` are
  module-level constants, and ESM evaluates imports before the importing module's body — so
  parsing argv in index.tsx would be too late. `core/context.ts` is a leaf module that resolves at
  its own evaluation time and everything path-shaped imports it.
- **Children must inherit it.** Rather than thread a flag through the supervisor's TUI spawn and
  the client's detached daemon spawn, resolution sets `COLINEAR_CONTEXT` in `process.env` when the
  context isn't default. Every spawn site inherits the environment and stays unaware contexts exist.

Config layering is one shallow merge of the context file over the base config (`{...base, ...ctx}`),
so shared settings are written once and top-level keys replace wholesale — a context that sets
`repos` gets exactly those. A named context with no file is a hard error rather than a fallback to
the default: dispatching agents into the wrong workspace is not a recoverable mistake. So is a
config file that exists and doesn't parse, which used to fall through to built-in defaults and run
against `~/work/cloud` with none of your settings.

Constraint on the UI side: every view sizes its panes against a **four-row header**
(`ctx.size.rows - 12` and friends), none in full screen, and four more rows while `:` is open. The
header is now a single title row, always shown, and the `:` palette and the `` ` `` keys popup float
over the view rather than pushing it down. Views were not rewritten for it: the view's context
reports a terminal whose rows are corrected to what is really there (three taller normally, one
shorter in full screen, four taller while an overlay is up), the same trick the rail plays on the
width. A view that sizes itself honestly from `ctx.size` keeps working.

## Lifecycle detours

The diagram above is the shape. These are the parts that surprise people:
- `blocked` (Linear blockers open; rechecked every 60s + on merges/completions). Linear has one
  kind of "blocks"; colinear has two. A blocker starts as `start` (parks the task); `f` converts
  it to `merge`, which dispatches the work in parallel but keeps it on the task — the agent's
  prompt says what it is building ahead of, and `d` refuses to promote the PR until the blocker
  lands. Deployment is outside what colinear can see, so `D` overrides.
- `needs_input` (agent AskUserQuestion, or too_big/needs_info triage verdicts — split-plan review lives here).
  With `autoSplit` a too_big plan skips it: the dispatcher files the plan, the parent goes to
  `tracking`, and the children are enqueued with triage skipped. `autoSplitDecision()` is the
  whole rule and is pure; it refuses an issue that is already a sub-issue, so it is one level deep
- `interrupted` (restart/suspend/attach; `r` resumes the SDK session by id)
- `error` (failures; auto-unfails if a live PR turns up), `escalated` (legacy; verdicts now park as needs_input)
- new sub-issues: the tracking sweep dispatches ones nobody has started when `autoDispatchSubs`
  is on for that parent (or globally). `autoDispatchable()` is the whole rule and is pure —
  the Linear state, not the absence of a task, is what makes a sub-issue eligible, so a task
  dropped by retention long after it finished can't be resurrected. Capped per sweep
- `coordinate` mode: the coordinator's tools can message and cancel its *own* sub-issues and
  propose new ones; creating them stays behind the operator's `A`, the same review UI a too_big
  split uses
- maintenance modes leave the repo's checks to the prompt rather than re-running them here, which
  would flip the card to `checks` for no new signal
- fixci mode: red PR rollup → resume session with failing logs, one attempt per red, re-arms on green
- rebase mode: PR conflicts with its base → session that rebases and force-with-leases, same
  one-attempt-per-conflict shape. `mergeable: UNKNOWN` means GitHub is still computing and never
  triggers one. The prompt confines it to the rebase: resolve, test, push, no scope changes,
  AskUserQuestion when a conflict needs a human decision

## Sessions and messages

Work sessions are **streaming-input** conversations (`SessionInbox`): the prompt is an async
iterable that yields the opening prompt and then whatever the operator sends with `M`. The catch
is termination — a streaming session waits for more input instead of ending, so `runSession`
closes the stream when a `result` arrives with nothing pending. Miss that and every task hangs
forever. Triage keeps a plain string prompt: it is short, structured-output, and nobody needs to
message it. Messages for a task with no live session are stored on `task.inbox` and rendered into
the next session's opening prompt — and, unless the operator said otherwise, `Dispatcher.wake()`
queues the task so that session happens now. Waking deliberately skips `blocked` (a message is
not a reason to jump a dependency), `tracking` and already-queued tasks, and it pushes onto the
queue like `resume()` rather than going through `enqueue()`, so no Linear state moves.
`M` on a task with a non-empty inbox opens the queue: `editQueued(id, index, was, text|null)`
changes or drops one message only if `inbox[index]` is still `was` (a session opening empties
the list under the operator, and an index alone would then edit a message they never saw), and
`sendQueued()` pushes the lot into a live `SessionInbox` or starts a session — splicing a task
out of the wait queue and running it past `concurrency`, because "now" is the operator
overriding the limit. It still won't jump `blocked` or a pending question.

**Which model runs a session is a property of what kind of session it is.** `AgentKind` already
tags all eleven — triage, work, maintenance, coordinator, review, plan, draft-issue, draft-project, todo, job, ask —
and every session announces one to `:agents`, so that tag is the routing key and no call site needed
new plumbing to carry it. `model` and `fallbackModel` take the `guidance` shape: a bare string is
`{ general: it }`, a map names a kind. `modelsFor(cfg, kind, override)` resolves the pair together
because `fallbackFor` has to compare them, and a per-task `m`/`c` override outranks the kind. A kind
named with an empty string is off, and is stored as an empty string rather than deleted — deleting
it would let the kind inherit `general` again, so switching one off would switch it back on
(`src/core/models.check.ts`).

**What a session spent is recorded per session, not per row.** A task's `costUsd` is an
accumulator — coordinator, triage and work sessions each add to it — which was a complete answer
only while one model ran everything. `SessionSpend` (kind, model, tokens, cost, timing) is appended
to `task.spend` / `review.spend` / `plan.spend` by `store.addSpend` and friends, which advance the
running total in the *same* change so a row's total stays the sum of its ledger. The entry is built
inside `runSession`, the only place that knows which model actually answered. It records both what
was asked for and what ran: `ran` comes from the SDK result's `modelUsage`, which is keyed by model
and covers every call the query made. The two differ routinely — asking for `sonnet` and measuring
it reports `claude-sonnet-5` *and* `claude-haiku-4-5`, and a session that demotes off a spent
allowance finishes somewhere its caller never named — so attribution reads `ran` and falls back to
the request only when the runtime reported nothing. The ledger rides the
ordinary `update` delta rather than a delta kind of its own (`store.check.ts` replays it, including
an entry with no price at all). **Tokens come from `modelUsage`, not from the assistant frames.** Summing `usage` off each
assistant message was wrong three ways at once: one message arrives as several frames sharing a
message id and each carries the same usage (exactly 2x on cache traffic), a frame's `output_tokens`
is partial, and auxiliary model calls never appear as assistant messages at all. Measured on one
ordinary session asking for sonnet, the frames reported 8 input and 8 output tokens where the truth
was 907 and 561. `modelUsage` on the result is the runtime's own per-model account of every call
the query made; it is cumulative across a streaming session's turns, so it is assigned rather than
added, like `total_cost_usd`. The frames still drive a live counter during a turn, deduplicated by
message id, and each result hands `onUsage` the *difference* between the authoritative figure and
what has been reported so far — consumers add, so a correction can be negative.

`costUsd` on an entry is optional and absent means "this runtime
priced nothing", which `core/spend.ts` keeps distinct from zero all the way to the view — summing
an unpriced run as free would leave a total that reads as authoritative and is quietly too small
(`spend.check.ts`). Recording it also closed two leaks: self-review and both explain passes spent
money and recorded none of it.

**Model fallback lives in `runSession`**, so it covers reviews and self-reviews as well as work
and triage — a spent allowance stops all of them equally. Two different failures, two remedies:

- **Overloaded** (429/529) — passes. The agent SDK's own `fallbackModel` handles it, and the
  dispatcher's 30s retry catches what reaches it. Demoting would be wrong; the model is fine.
- **Out of allowance** — doesn't pass. Claude Code returns an error *result*
  (`You've hit your monthly spend limit. Switch to another model to continue.`) and the SDK's
  `fallbackModel` does **not** rescue it, verified against a genuinely exhausted one: the error
  is identical with and without a fallback configured. So `runSession` catches it and re-runs on
  the next model in the chain itself.

`outOfAllowance` checks the overload wording first, because "rate limit reached" would otherwise
satisfy the allowance pattern and demote a task that only needed to wait. `fallbackFor` drops the
primary out of the chain: the SDK *throws* on a fallback equal to the model, so an operator whose
fallback matched the model they pinned would get every session failing rather than no fallback.
`bin/check` covers both (`src/core/agent.check.ts`).

Delivery is best-effort in one specific way worth knowing: the SDK pulls from the input stream as
soon as something is yielded, long before the agent acts on it, so a pushed message is only
*certainly* delivered once a turn completes behind it. `SessionInbox` tracks that window as
`inFlight`, clears it on each `result`, and hands anything still open back to the task when the
session ends. The bias is towards repeating a message rather than losing one.

Sessions are Claude Code sessions keyed by worktree cwd (`~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`). colinear stores only the session id + worktree; interactive attach (`claude --resume`) and headless resume share the same transcript.

**A family's agents can message each other directly** (`nativeClaudeChannels`, on by default).
Claude Code's cross-session messaging lets sessions on one machine `SendMessage` each other, and a
headless SDK session binds an inbox like an interactive one. So the dispatcher names every task
session `coli-<identifier>` (passed as `--name` through the SDK's `extraArgs`), and each sub-issue's
prompt lists its siblings' and its coordinator's names. This sits beside the coordination channels
rather than replacing them. A channel is pull: a sibling sees a post when it reads. A message is
delivered into the running conversation. The prompt limits agents to the family's names, because
`ListAgents` also lists the operator's own sessions. Messages ride Claude Code's default inbound
rule, with no `crossSessionInbound` override, and a message can never grant a permission.

**The `@` chat is a session in the daemon** (`core/ask.ts`), so it outlives the TUI. Each message
resumes the same conversation, and messages typed mid-turn wait for it. Most of its colinear tools
read or start local work: list reviews and tasks, a review's status, add a PR to the list, start a
pre-review. One reaches GitHub: `review_menu`, which presses the PR workspace's `p` and `m` menus by
key. Those menus are data (`core/reviewmenu.ts`), and `ReviewsView` draws its key menus from the
same items, so the agent can't do anything a key can't, and the reasons an item is disabled are the
same. A press puts the item's own question on the chat's state and blocks until the operator presses
`y` or `n`. The operator can tell it not to ask (`set_confirm`, kept on the conversation, shown in
the chat's title). The daemon's `runReviewMenu` then calls `Reviewer.post`/`verdict`, or
`mergeAction` (also behind :pulls' merges), and returns what GitHub said. An agent never reports a
post it only believes happened. Jobs are the other thing it writes: `save_job` goes through the same proposal, its question built by
`jobPlan` from exactly the fields that would change (grants included). The patch is applied to the job
as it is when the operator says yes. Its shell exists for `gh` lookups such as walking a stack. The `gh` and `git` calls that
would post, merge or push are in its deny list, on top of the prompt. Every
conversation is kept under `ask/conversations/`, and `ctrl+o` reopens one.

**`:sessions` reads transcripts, not the registry.** `core/disksessions.ts` lists every Claude
Code and Codex conversation on disk, colinear's or not, from the first lines of each file
(project, branch, opening prompt). `enter` resumes it in its own cwd with its own runtime. It's
read-only: nothing is registered, and nothing stops a session open elsewhere from also being
resumed here.

**A stored worktree path is a claim, not a fact.** A checkout can be removed by anything — you, an
agent, a disk sweep, a recycled host — and git keeps the *registration* when it goes: the porcelain
still names the path and the branch and marks it `prunable`. Reading that list without pruning
answers "where is this branch?" with a directory that is not there, which is how a resume once
started an agent in nothing. `core/worktrees.ts` owns the lookup: prune first, skip `prunable` and
`locked`, check the directory anyway, and report what was cleared. Anything that takes `task.worktree`
on faith gets the same treatment — `existsSync` before spawning into it, and a message rather than a
mystery. The recovery is real but partial, and saying which half is missing is part of the fix:
commits and the transcript come back, uncommitted work does not.

## PR review

A second entity beside tasks, with the same CDC contract (`review-*` deltas, keyed
`owner/repo#number`). `gh` search finds PRs awaiting my review every `reviewPollSeconds` (60 by default, 30 at least); `r` checks the
PR's head out in `<repo>-worktrees/review-<n>` and runs one session.

**The document is the artifact.** The agent writes `.colinear-review.md` (git-excluded) —
prose for the operator, ending in a ```findings fence holding a JSON array. Findings are
parsed from that fence, so a chat turn that changes the agent's mind can't leave prose and
findings disagreeing; structured output would have needed a second pass to keep them in sync.
The closing fence is found by parsing, not by regex: the block ends at the first ``` where the
JSON is valid, because a finding whose comment carries a fenced code suggestion puts a ``` in
the middle of a string — a non-greedy match ended there once, and a full review posted empty.
The daemon watches the file, so it fills in as it's written and picks up edits made anywhere.

**Posting is deterministic — no session.** The findings are already structured, so colinear
clears any pending review of ours (GitHub allows one per user per PR, and a leftover blocks
every new one), then calls `gh api` itself. An agent posting could finish happily with the
`gh` call inside it having failed; this can't. Approve and request-changes are the same call
with a different event, so a verdict carries the written review.

What reaches GitHub is deliberately small, because the document is written for the operator
and none of it belongs on someone else's PR:

- **inline comments** — one per finding with a `file` and a `line`
- **the body** — one line, the shape a reviewer types by hand: the lead finding's verdict (no
  file/line/severity, a few words) with the count by severity folded in (`Looks good — 1 nit.`),
  then each finding with no line as a paragraph, then the operator's `n` note. The document's
  prose never goes up — it did once, as the fallback when nothing was anchored, and what was
  posted was the "What this changes" paragraph: the PR described back to its author
- `prSignoff` / `prSignoffScope` attribute what the **agent** wrote: each finding carries `by`
  (absent means the agent, `you` is the operator's), and the signoff goes on the agent's inline
  comments and on a body that quotes the agent, or on the body alone. The operator's words are never
  signed as the agent's. `reviewPayload` builds the request apart from the `gh` call so
  `reviewer.check.ts` can hold it to that

**A review can carry its own model and instructions** (`c`). They live on the row rather than
riding one command, so every session in that review's conversation reads them: the rounds, chat,
re-anchoring and explain. A later `r` then can't quietly run a different reviewer than the
one the operator chose. Instructions go into the prompt ahead of standing guidance, because they
were written for this PR. The one constraint is the runtime seam: a session can only be resumed by
the runtime that wrote it. So round two resumes only when the chosen model's runtime matches the
one recorded on the review's last spend. Otherwise it starts fresh, with a prompt that says it is
taking over and must read the posted document first.

`c` over marked lines in the annotated diff is the one-off counterpart. The model and request ride
the `explainLines` command and are not stored, because an ask is a single question rather than a
review's standing setup. The prompt keeps `info` for answers, and lets a requested critique come
back at a review severity: by then the operator has asked for a judgment and will see it before
anything is posted.

**`comment` is a severity that isn't one.** It exists for the operator's questions and notes, which
were being forced into `consider` or `nit` and counted in the verdict as judgements. It is postable
like any other finding, but with no severity label, inline or in the body, and the tally skips it. It lives in the same fence rather than in a separate list, so editing, re-anchoring and round
two handle it with no new path. The prompts tell the agent never to write one, and to keep the
operator's verbatim in a rewrite.

Findings survive missing fields: no `line` or no `file` means the body rather than the bin;
only a missing `comment` drops one. A line outside the diff makes GitHub reject the whole
review; nothing is posted, and the findings go back to the agent to re-anchor against the
current head (docs/views/reviews.md, "When the anchors have gone stale").

**A diff never waits for an agent.** Opening the diff of a PR nobody has pre-reviewed (`enter` in :pulls, or on a fresh request) cuts the review checkout on demand (`Reviewer.prepare`: the same fetch and checkout a review session starts with, and no session). A repo not in the config is cloned first, as reviewing it would. Before, the checkout came only from a review session, so an unreviewed PR's diff was empty.

**Reading around the change is one more diff, not another view.** `x` (whole file), `/` (search)
and `*` (call sites) all end at a line of code, and the cheapest place to show a line of code is
the annotated diff that is already open. So the daemon widens the diff it sends rather than the
view growing a file reader: `reviewDiff`/`taskDiff` take an `expand` list, a changed file in it
is re-read with `-U1000000`, and an unchanged one is appended as a hunk that is all context,
headed by a meta row (`OPENED_MARK`) so the view can tint its tab. Line numbers are the file's
own either way, so findings, `n`/`N`, `a` and the margin work on opened code with no new path.
Three things follow:

**What a diff is measured against is a parameter, not a view.** `taskDiff` and `reviewDiff` take
`against`: `base` (the branch, the PR), `since` (after a recorded commit — the review you posted,
the comments you handed back) and `live` (a task's worktree, uncommitted work included). The reply
carries it back so the view caches each separately and `w` switching is instant. `live` diffs the
working tree against the merge base and diffs untracked files against `/dev/null` — never
`git add -N`, because the index belongs to the agent writing in it — then marks files with work not
committed as a meta row, *after* widening, since `expandDiff` replaces a widened file's chunk whole.
The view re-reads a live diff on a 4s clock and follows the cursor's line **by its text**: an agent
writing above it renumbers everything below, and following the number lands on a neighbour.
Commenting stays gated on `pr_open` (and off in `live` on an open PR): reading a moving diff is
useful, commenting on one is not.

- **Searches read `HEAD`, not the working tree** — the diff and opened files come from commits,
  and a hit has to name a line in that same text.
- **A widened file makes every line look commentable, and GitHub disagrees.** `postableLines`
  recomputes the lines GitHub will take (added lines, plus three lines of context either side),
  and the compose pane defaults to an annotation off them and warns if you pick a posting level.
- **The cursor follows a line, not a row index.** Widening changes every index below the cursor,
  so a jump waits for the new diff and resolves by `file:line` at the same screen height. It must
  not resolve against the old diff even when the line is in it: that index is wrong in the new one.

Call sites are a whole-word `git grep`, classified per hit (def / call / ref / import) by
`symbols.ts`. No language server: a review spans every language a PR touches, and the question
"who calls this?" is answered well enough by text, provided each hit says what kind of mention it
is.

**Others' reviews are input.** `fetchOthers` reads what other people have said on the PR
(inline comments, each review's summary and verdict, the discussion; never yours) deterministically,
like the thread. The annotated diff draws their inline comments read-only beside colinear's own,
and `formatOthers` puts them in the review prompt so the review builds on them rather than
repeating them. They never go into the findings fence, so nothing of theirs can be posted back.

**A file's overview is an `info` finding with a `file` and no `line`.** One per changed file,
skipping generated, lock and version-only files (`FILE_NOTES_GUIDE`, shared by the PR review and
the task's local review). Reusing the fence rather than adding a field means editing, round two and
re-anchoring carry it with no new path. Being `info`, it's filtered out of every posting path, and
the annotated diff keeps it out of the PR-wide comments. It draws as a sticky box at the top of the
margin for the file the cursor is in. `layoutMargin`'s `reserved` rows keep findings out from
under the box: one anchored there starts below it and names its line.

### Your own work, reviewed

A task's work goes through the same review before anyone else sees it (`taskReviews`, on by
default). **Before the push** (`beforePush`, the default, for every verification tier): the work
prompt is told to commit and stop (`task.holdPush`), and `Dispatcher.reviewBeforePublishing`
runs `reviewTask` on the worktree. It hands the actionable findings back on the same session to
fix and commit, for up to `maxRounds` rounds or until a round finds nothing. Then one last turn
publishes: the push and the draft PR, or a push onto the PR it already had. A CI-tier task is
reviewed locally too, so CI runs on what was reviewed, unless `ciPushesFirst` sends it down the
after-push path. **After the push** (`beforePush: false`): `taskreview.sweepTaskReviews` runs on
the review poll. A task's PR appears as a review record (`adoptTaskPrs`; in :pulls, one of
your own PRs); its findings go to an idle agent once; the PR is reviewed again after the next push, up
to the cap. Both paths tell each reviewer it is round `n` of `max` (`reviewrounds.ts`) so it paces
itself. Neither posts anything: findings go to the agent, never to GitHub.
Every hand-off, on either path and from :pulls' `r l`, writes its trail through
`prhandoff.withRound`: a `ReviewHandoffRound` with the text as sent and, once the agent is done,
its answer. Before the push the rounds live on `task.handoffs` (the PR does not exist yet) and
:pulls lists the task as a *local draft* (`isLocalDraft`: no PR, a worktree, held or with rounds);
`adoptTaskPrs` merges them into the PR's review record when it appears (`inherited`, matched by
send time). After the push, a task's answer is the revision session's result:
`Dispatcher.revise(id, text, onReply)` calls back once, when the revision ends or fails, which is
what fills the round's reply instead of leaving it in the task's activity.

### Your PRs

`:pulls` is the PR inbox. It draws foldable sections (`PULLS_SECTIONS` in `myprs.ts`): the
review requests :reviews already holds (`isOpenRequest`, split by `requestedVia`), the tasks' local
drafts, and your own PRs placed by `prSection` — a draft is a draft; then red CI, changes
requested, a conflict or an unanswered thread is `needsAction`; approved and green (or queued) is
ready; the rest waits. Section headers are rows the cursor can sit on; folds persist in
`UiState.pullsFolded`. Stacks are computed per section, so one split across states shows in each.
It is also the only PR list: :reviews was a second one and is now one PR's workspace
(`ReviewsView` narrowed to `focusId` from its param — `diff:`/`doc:` open straight into reading).
`navigate('reviews')` with no PR lands on :pulls, so every old path to the list still arrives
somewhere. Esc from the diff drops into the workspace (the PR's row, preview and every review key),
and esc again goes back. Its own PRs are every open PR you authored, in any repo `gh` can see. `MyPrs` is a
daemon-side read that runs only while the view is open, because with ninety open PRs the search
costs dozens of GitHub points, too much to spend every minute for a closed view. That read is about
fifteen seconds of sequential search pages, so the last one is cached on disk (`myprs.json`) and
the view opens on it at once. A read starts with the rows on screen, read directly by
`fetchPrsByRef` (one aliased query with each PR's state, so a merged one drops out), then pages
through the search. Each step is merged with `overlay` and broadcast (`myPrsState`), not returned
as one answer at the end. Each review
thread gets a state (open, answered, outdated, resolved) from who spoke last and GitHub's own
flags. A PR is tied to the colinear task that opened it (`taskForPr`), or else to the Claude Code
or Codex session behind it, read from transcripts (`prsessions.ts`). Every action is a
deterministic `gh` call: reply, mark ready, merge, merge when ready. Merge when ready tries no
method first, because a merge queue sets its own, and never `--admin`. The exceptions are `a`,
which hands the open feedback to the task's agent, and `r`, which reviews locally and hands the
findings to the author session (`prhandoff.ts`). Every round is kept on the review as `handoffs` (what was sent, at which head, to whom, and the session's full answer), which `r h` reads as a conversation. PR stacks draw the same way here as in
:reviews, from one helper (`ui/stacks.ts`) over `stackOrder`.

## Project plans

A third entity beside tasks and reviews, same CDC contract (`plan-*` deltas, keyed by project id).
It is the review-document pattern with the storage **inverted**: there, colinear owns the file and
GitHub gets a deliberate posting; here the **tracker owns the design** — a project document named
`Design`, falling back to the project's description — and the file under `plans/` is a draft
workspace. Reopening always pulls the tracker's copy fresh, because someone else may have edited it.

**Nothing starts on open.** The view pulls the doc and waits. Planning is a conversation, and the
first move is the operator's — the agent leading with a finished design makes the operator a
reviewer of its ideas, which is the opposite of the point. Two ways in, one conversation:

- `c` cuts a worktree, mints a session id (`claude --session-id`) and hands the terminal to a real
  interactive session, primed with the project, its issues and the published design.
- the chat box runs the same session headlessly, a turn at a time.

The id is minted rather than discovered, which is what lets those two be the same conversation.
Once a plan has a worktree **every** session for it runs there: Claude Code files transcripts per
directory, so a resume from anywhere else silently finds nothing.

**The fence is scaffolding, not content.** The draft is prose ending in one ```plan fence
(milestones, issues, `blockedBy` by sibling title) parsed by the same parse-don't-regex rule the
review doc uses. Publishing strips it: machine JSON does not belong in a document teammates read.
The fence dissolves into tracker objects at approval instead.

**Two gates, two decisions.** `U` publishes the prose; `A`/`D` approve the fence. Both refuse
rather than guess:

- Publish compares the tracker's `updatedAt` against the revision the draft was cut from and
  refuses when it moved — overwriting a teammate blind is how a shared doc loses work.
- Approval is **reconciliation**: milestones first (by name), then issues missing from the project
  (by title), skipping what exists and *listing* what the plan no longer mentions without
  cancelling it. Cancellation stays a per-item operator keypress. `D` dispatches wave 1 — issues
  with no in-plan blockers — and the blocked-recheck sweep pulls later waves as those land.

**Outside edits are noticed, never absorbed.** The review poll also compares each planned project's
mirrored `docUpdatedAt`. A change must survive one quiet sweep (Linear saves continuously while
someone types) before it raises an activity line, a toast, and — coordination on — a deterministic
notice to the project channel as the identity `colinear`. The announced revision lands in a
separate `docSeenAt`: noticing an edit must not disarm the publish guard. No agent is woken; live
sessions finish on the brief they started with and read the channel at their pre-PR checkpoint.

Plans never leave the store on their own — retention drops finished tasks and settled reviews, but
a plan is a conversation the operator can return to, so only they remove one. `:gc` spares a live
plan's worktree for the same reason and offers it once the plan is gone.

## The todo list

A fourth CDC entity, and the first singleton: `store.todo`, travelling whole as `todo-set` (a
patch protocol for one small document buys nothing) plus `todo-activity` lines. The owner brings
the list into being before its first activity line, because a mirror rejects a line with nothing
to land on.

**One shape, then one order.** `core/todo.ts` reduces reviews, tasks, issues, milestones and
projects to a `TodoItem` — key, kind, ref, next move, reason, urgency, the facts it was scored on —
and scores each with plain rules. Pure, clock-injected, and held to its word by `todo.check.ts`. The
agent then orders those items. It answers in **keys**, and a key colinear never offered is dropped
and counted, so the agent can reorder, reword and leave out but never add. What an entry points at,
its facts and its link always come from colinear.

**Two answers on purpose.** `TodoManager.refresh` lands colinear's scored order the moment
gathering finishes, then runs the ranking session. A ranking that fails, is cancelled or doesn't
parse costs the operator the ranking, not the list. The agent is denied every writing tool and
given nothing but its prompt, so it runs in a scratch directory with no checkout.

**The policy is config; the contract isn't.** `todo.prompt` replaces the section that says how to
weigh reviews, deadlines and priority. The description of the data and the answer format are
fixed, since those are what `applyRanking` parses. Letting an operator edit them would mean a typo
silently turns every ranking into a fallback.

**Deduplication is by construction.** An issue with a live task is represented by the task, and
only when the task needs the operator. When an agent holds it, it isn't listed at all. Several
issues sharing a milestone date also produce a milestone entry, because three rows due Friday are
really one deadline.

**The review clock** starts at the latest `ReviewRequestedEvent` naming you or a team (a
re-request restarts it), read in the same GraphQL search that fills `:reviews`. It counts working
hours, so a Friday request isn't late on Monday morning. A draft, or a PR untouched for
`staleDays`, stops the clock. Deadlines are read as local midnight, because trackers store them as
bare days and parsing them as UTC moves every date by one for anyone west of Greenwich.

**On by default, behind `todo.enabled`.** A plain flag rather than an experiment, because
experiments are off until the master `experimental` switch is on and this one ships on. The gate
sits in the daemon, not only the view. `refresh` and the clock both check it, so a client that
disagrees with the daemon's config still cannot start a ranking session. Switched off, the view
stays registered and says how to turn it back on, the same rule experimental views follow.

**A snapshot that ticks itself off.** The view asks `handledReason` about each row against the
live store, using the same predicates that listed it (`reviewNeed`, `taskNeed`). "Handled" therefore
means exactly "would not be listed now", and posting a review or answering a question marks the row
without re-ranking anything.

## Jobs

The fifth CDC entity (`job-upsert`, `job-update`, `job-activity`, `job-delete`). A job holds its
definition and its last 20 runs together, and a run's report travels with it, so `:jobs` reads it
like any other row. The daemon's `JobRunner` (`core/jobs.ts`) owns the clock and the runs. The view
writes definitions through the store like any mirror, and asks the daemon to run or cancel.

**The security profile is the tool list.** A job's colinear actions (`review`, `approve`, `comment`, `merge`)
are tools in the in-process `colinear` MCP server, which the coordinator's family tools also use.
Only granted ones are built, so an ungranted action doesn't exist in the session rather than being
refused at call time. They're closed over the job and its run, so every call is recorded on the run
with no parameter for the agent to misreport.

**Through colinear, not around it.** `approve_pr` calls `reviewer.verdict`, the same deterministic
`gh api` post `a` makes, and refuses unless the PR has a finished colinear review of its *current
head* with no finding asking for a change. That's why the dependabot job has to review first: there
is no path to an approval colinear hasn't read. `merge_when_ready_pr` is held to the same bar and
then makes `m w`'s `mergeWhenReady` call; GitHub still enforces the repo's approvals and checks. `review_pr` adopts the PR into `:reviews` (it
usually isn't asking for your review) and awaits `reviewer.start`, which resolves when the session
ends.

**User settings are opt-in.** Every session loads only `project` settings. A job with `user tools`
on adds `user`, which brings the operator's own MCP servers: that's how a job reaches Slack or
Linear. claude.ai connectors aren't loaded by Agent SDK sessions even then; a probe on 2026-11-11
found them only in the interactive CLI. So the route is a local MCP server, not the connector.

**Unattended means no questions.** A job's `onQuestion` answers "no one is available, make the
conservative call", and its prompt says the same. The answer comes back through `REPORT_SCHEMA`
(`summary` + markdown `report`), so a run with no report is an error rather than an empty success.

## Agent runtimes

Everything above `core/agent.ts` is runtime-agnostic; everything below it is one adapter.
`runtimeFor(cfg, kind, override)` answers the whole question — what runs this, on what model, with
what to demote to — and **nothing outside `agents/` imports an agent SDK**.

**The model names its runtime; there is no second map.** A runtime `claims()` its own names
(`fable` is Claude Code's, `gpt-5.6-sol` is Codex's, plus the `claude-*` and `gpt-*` id shapes), an
explicit `runtime/model` prefix overrides that, and `cfg.agent` catches whatever nothing claims.
Two maps keyed alike would drift, and the pairing they encode is a single decision. It is also the
only shape in which a *per-task* override works: `m` picking a Codex model has to move the runtime
with it, or the task runs a Codex model on Claude Code. A fallback resolving to a different runtime
is dropped, because a session cannot demote across one.

The cache is per config object and then per runtime name: one config resolving to two runtimes
would otherwise thrash a single-instance cache every time a review followed a work session.

**A conversation remembers its runtime.** `SessionSpend.runtime` is stamped by the adapter, and
`s` resolves by that name (`agentNamed`) rather than by the config, because with triage on one
runtime and work on another the config's answer is not necessarily the one that owns the session
you are attaching to. Absent on rows written before this, which correctly falls back to the
config. That is the same arrangement `core/provider.ts` has with
trackers, for the same reason.

That rule has to hold at every door, and for a while it held at one. The external-window attach
read the runtime, but the in-place handoff (`PendingAction` → index.tsx) always launched the
config's, and `:reviews` built its target without one. A review moved to a Codex model with `c`
therefore handed its Codex id to `claude --resume`, which found nothing and exited. Now every
attach target is built from the ledger (`sessionRuntime`): tasks, reviews, and the session
registry, which each adapter stamps. The handoff carries the runtime through, and the resume hints
in `:task`, `:reviews` and `:agents` follow the same answer. The plan chat resolves on the `plan`
scope, which is what runs plan sessions.

`AgentCapabilities` is asked rather than assumed: `questions`, `messaging`, `attach`, `denyRules`,
`cost`, `structuredOutput`, `resume`, `sharedSessionId`. These are not cosmetic. A runtime that
cannot stop and ask does not park a task in `needs_input` — it guesses — so `questions: false` is a
statement about what the work will be like, not about which key is greyed out. `:config` lists what
the configured runtime cannot do, next to the same line for the tracker.

`SessionInbox` is shared: it yields plain strings and the adapter puts its own message envelope
around them, because the queueing, the in-flight bookkeeping and the re-queue on a dead session are
the same problem whatever reads the stream. The model pickers read `backend.models`, so a different
runtime offers its own models rather than Claude's four aliases. Ahead of those come what each
runtime *reports* (`discoverModels`: the SDK's `supportedModels()`, `codex debug models` from the
bundled binary), asked by the daemon on start and daily, saved to `models.json` and pushed to
clients as a `models` message (core/modelcatalog.ts). The compiled-in list was out of date the week
a model shipped. A reported name is also a claim, so `splitModel` routes `opus[1m]` to the runtime
that listed it, though no pattern matches it.

The config can change under the daemon too: importing a repo (core/repoimport.ts) clones it, appends
it to the config file's `repos` and reloads, all in the daemon, because the clone has to be on the
daemon's machine. The clients' copy of the config only came in `hello`, so a `config` message carries
the reloaded one, and the client assigns it in place over the object the app already holds.

The lifecycle around a session is behind the seam too, not just the session: `cli` (what `doctor`
probes), `sessionExists` and `transcriptDir` (which decide fresh-vs-resume, and what backup
archives), `attachArgv` (what `s` hands a terminal, and what the plan chat starts under a minted
id), and `resumeHint` (what the views tell you to type). `transcripts.ts` is gone; its knowledge of
`~/.claude/projects/<encoded cwd>/<id>.jsonl` is Claude Code's business and lives in its adapter.

**Capabilities gate rather than decorate.** `attachTo` refuses once, for every view's `s`, when
`capabilities.attach` is false — a key that appears to work and opens a window onto a broken
command is worse than one that says why. `attachArgv` returning undefined and `transcriptDir`
returning undefined are real answers, not missing methods: a runtime that files no per-directory
transcript has nothing for backup to archive. `messaging: false` needs no gate, because `M` already
degrades correctly — the message lands on `task.inbox` and rides into the next session's opening
prompt instead of reaching a live one.

**Two runtimes ship.** `agents/claude.ts` and `agents/codex.ts`. The Codex adapter is a wrapper
over `codex exec --json` through `@openai/codex-sdk`, imported lazily inside its factory so a
Claude-only operator never loads it — the same reason the sqlite provider defers `node:sqlite`.
Two of its capabilities are `false` because `codex exec` *rejects* the thing, not because the
adapter skipped it: it answers approval requests with "not supported in exec mode", and reports
tokens with no price. The rich surface for those is `codex app-server`, an experimental JSON-RPC
protocol with no published client; that is the door if per-command approval is ever needed, not
this one.

**Questions are the case where the adapter supplies what the runtime will not.** `codex exec`
refuses `request_user_input` the same way, but a question does not need a tool: the adapter
prepends a preamble saying that ending a turn with `NEEDS INPUT: <question>` is how you ask here,
reads that sentinel off the finished turn, raises a real `PendingQuestion`, and feeds the answer
back as the next turn. Prompts keep saying "use AskUserQuestion" and the adapter translates —
teaching colinear's vocabulary to a runtime is what an adapter is for, and it is why `questions`
is honestly true. Bounded at eight rounds, because an agent that re-asks after every answer would
otherwise loop on the operator's attention rather than on tokens.

Two mappings are worth knowing. Codex takes **consecutive turns on a thread**, so the shared
mailbox drives them directly: its first yield is the opening prompt and each later one becomes the
next turn, which is colinear's delivery promise rather than an approximation of it. And Codex files
rollouts by **date** (`~/.codex/sessions/YYYY/MM/DD/rollout-<iso>-<uuid>.jsonl`), not by working
directory, so `transcriptDir` returns undefined and `sessionExists` ignores `cwd` and walks that
fixed shape for the id.

One thing is knowingly still Claude-shaped: **restore** re-encodes into Claude Code's transcript
layout. Restore runs before you have a config, so it cannot ask `agentFor` which runtime wrote the
archive; a second runtime that files transcripts per directory needs the manifest to record which
one did. Capture already goes through the seam.

`agent.check.ts` registers a fake runtime and drives a session through it. An interface nothing has
ever been substituted through is a shape rather than a seam — demo mode proved only that the
*type* fits, since it ignores cwd, model, resume, cancellation and the mailbox.

## Issue providers

Everything above `core/provider.ts` is tracker-agnostic; everything below it is one adapter.
`providerFor(cfg)` returns the instance for a config (cached per config object, so a
`reloadConfig` that mutates in place keeps working), and nothing outside `providers/` imports a
tracker's client.

Features ask `capabilities` rather than assuming: `workflowStates` gates stateSync, `blockers`
gates the blocked column and `f`, `subIssues` gates tracking parents and `u`, `priority` gates the
PRI column, `projects` gates `:projects`, `createProjects` gates its `n`, `comments` gates escalation, and `branchNames` decides
whether the provider supplies a branch or `safeBranch()` derives one. A missing capability turns a
feature off where the operator can see it (`:config` lists them), which is the difference between
a tracker that isn't supported and one that is supported partially.

The types are the contract: `Issue`, `Scope` (team/project/repo), `Project`, `StateType`
(`backlog | unstarted | started | completed | canceled | triage`). Providers map their own
vocabulary into `StateType` — anything unrecognized becomes undefined rather than a state nobody
handles.

## Retention

Nothing left the store until `retentionDays` (default 30): done and cancelled tasks and settled
reviews are dropped by a sweep on the 60s tick, which is also the window the header's token and
cost figures cover — a total over "everything colinear has ever seen" answers no question anyone
has. Anything live, questioning, erroring or PR-open is never touched, however old.

That needed the store's first delete: `delete` / `review-delete` deltas, so a mirror drops the row
instead of keeping a ghost the daemon has forgotten.

## Disk

A worktree is a full checkout: materialize is ~30G each, and one accumulates per task and
per PR reviewed. Nothing reclaimed them until `coli gc` / `:gc`, which is why 249G had piled
up by the time this was written.

Three sources: finished tasks (kept for a window — a worktree is exactly what you want the
day a task completes), review checkouts (released when the review goes stale, meaning the PR
merged, closed, or someone else took it — *not* when it's posted, since the author may push
again), and orphans (repo re-routes and removed tasks leave directories no task claims).

Removal reports per worktree as it goes (a 60G tree is not instant) and only counts one as reclaimed once the directory is actually gone. The daemon removes them so the store's pointers get cleared in the same step; `coli gc` reads
state.json directly so it also works with the daemon down. Both refuse to report orphans when
the task list is empty — that state is indistinguishable from "state failed to load", where
every live worktree looks dead.

## Prompts

All agent-facing text lives at the bottom of dispatcher.ts. `taskContext()` renders the shared context block (issue+description+parent, repo/remotes/branch, PRs with pin markers, triage verdict/plan, operator instructions) and heads every work/resume/fixci prompt. Invariants encoded in prompts: draft PRs only (`gh pr ready` forbidden — human presses `d`), adopt existing PRs (never duplicate), subtask checklist file `.colinear-subtasks.md` (git-excluded per worktree, polled every 2s onto the card), verification tiers, fork-workflow rules.

## Testing strategy

No unit-test framework (deliberate — UI-heavy, fast-moving). What there is instead: `bin/check`
runs a few dozen `*.check.ts` scripts, each a plain tsx program that pins what a typecheck can't
see. They cover pure helpers (layout, scoring, parsing), the CDC replay, a backup round trip
between two homes, worktree recovery and change counting on throwaway repos, `gh` calls against a
fake `gh` on `PATH`, and :reviews rendered for real with Ink (`views/reviewparam.check.ts`, for a bug
that lived in an effect; `views/reviewmenu.check.ts`, for its key menu). The verification loop is:

1. `npx tsc --noEmit` — must be clean before every commit. **Ignore editor/LSP diagnostics in this repo; they are chronically stale — trust tsc.**
2. `npm run build` — refreshes dist so the linked `coli` binary picks up changes.
3. `npm run check` — CDC replay: mirror must match the source store exactly.
4. Smoke boot: `LINEAR_API_KEY=lin_api_dummy script -q /dev/null timeout 5 npm run dev >/dev/null 2>&1` → it rendered if you see board chrome. Ignore the exit code: macOS `script` doesn't propagate its child's status, so it is not evidence of anything. Note this now *starts a daemon* against your real config and state — `coli daemon stop` afterwards, and don't enqueue fake issues into a daemon holding live state.
5. Real verification is dogfooding against the live Linear workspace; `~/.local/state/colinear/colinear.log` catches runtime errors and diverted stderr (React warnings land there — check it when behavior is weird).

If adding tests someday: core/ is mostly pure-ish and dependency-injectable (store is a singleton — the main obstacle); prs.ts matching and dispatcher redispatch/adoption logic are the highest-value targets.

## Rendering gotchas (hard-won — do not relearn these)

- **Colours come from the theme, read at render time.** `theme`, `STATUS_COLORS` and
  `REVIEW_COLORS` are filled in place by `applyTheme` (the app calls it with `UiState.theme` at the
  top of every render), so switching in `:theme` is a re-render. Two ways to break it: a colour
  literal in a view (`theme.check.ts` fails on those), and a module-level map like
  `const X = { a: theme.ok }`, which copies the colour the theme had at import and never changes.
  Build those with `palette(() => ({ ... }))`, which reads through on every access.

- **A cursor over data that re-sorts itself holds an item, not an index.** The reviews list
  re-orders on every poll, and a cursor kept as a number named whatever moved into its row: the
  preview, and the document or diff opened from it, switched PRs with no key pressed. `useHeldIndex`
  (ui/held.ts) moves the index with its item when the list changes under a still cursor, and what
  is open is held by id, so it stays open even after its PR drops off the list.

- **A pane that overflows by one row loses its title.** Ink paints the overflow over the first
  line rather than clipping the last, so a fixed-height pane must slice its content to
  `height - borders - header rows`. Both panes of the review modal hit this the moment an
  error line appeared above the doc.
- **A question is a set, not a string.** `PendingQuestion` holds every question the agent asked
  (1–4) with per-option descriptions, and `answer` takes an array in the same order. The wire
  format carries the set minus the callback, which the mirror rebuilds; `npm run check` asserts a
  two-question set with descriptions survives the round trip.
- **An empty `<Text>` has no height**, so blank lines vanish and markdown paragraphs run
  together — render `' '` for them.
- **A tab is one character to Ink and eight columns to the terminal.** Nothing in the layout
  measures what the terminal will actually paint, so a tab-indented source (Go, Make) wrapped at
  the wrong column, truncated early in proportion to its indent, and still overflowed the pane it
  was laid out in — taking the review view's frame apart. `core/diff.ts` expands tabs at parse
  time so a character is a column downstream; `diff.check.ts` measures in painted columns, because
  an assertion in code units repeats the bug rather than catching it.
- **Under height pressure yoga pays by squeezing a `<Text>` to nothing.** Text nodes take the
  default `flexShrink: 1`, so in a fixed-height box whose children overflow, the *label* is what
  disappears while the oversized content stays. The transposed board lost the status name off
  every row that didn't fit and kept the cards. Anything inside a height-constrained box that
  must survive needs `flexShrink={0}` — which is also why windowing beats clipping: Ink overflows
  rather than clips, so content that doesn't fit has to not be rendered at all.
- **Edits are popups; whole surfaces are full screen.** Anything that edits a thing — the task
  form, custom dispatch, the answer form, the sub-issue picker, messaging an agent — floats over
  the view it was opened from via `Popup`, because the context you are editing against is worth
  keeping on screen. Full screen is for surfaces rather than edits: `:config`'s `$EDITOR` handoff,
  the PR review doc + discussion split. A one-line y/n confirmation (`:gc`, review posting) is
  neither — it stays inline at the foot of its view.
- **Modals are popups, and two things make that work.** Ink supports `position="absolute"`, so
  `Popup` (ui/Popup.tsx) floats a dialog over the view instead of displacing it — but Ink only
  writes cells that hold characters, so an absolute bordered box is **transparent**: the board
  shows through every gap between its own words. Hence the backdrop, an explicit block of spaces
  at the same coordinates drawn first. And **absolute boxes paint in tree order**: a popup
  rendered before its siblings is silently overdrawn by them, so it goes last in the view.
  Height is passed in rather than measured (yoga lays out after we'd need it); overshooting just
  makes the dialog roomier, undershooting clips it, so callers round up.
- **A view's budget is `rows - 8` by `columns - 6`** (`- 4` more rows while the command bar is
  open): the app pane is `rows - 4 - 2 - cmd` and its border costs 2; the width goes to the
  root's padding, the frame's border and its padding. `useViewSize()` (ui/context.ts) is the
  one place those numbers live — **use it rather than measuring off `ctx.size` yourself.**
  Overshooting does *not* clip politely: boxes laid out past the bottom are written **over** the
  ones above them, so a terminal row ends up holding two lines and one of them looks like it
  simply vanished. The annotated diff asked for `rows - 6` for months and dropped roughly a
  third of its rows on a 44-row terminal, with the tail of the overwritten line still showing
  past the end of the shorter one. Anything with a fixed-height companion — the agents table's 15-row
  detail pane — has to subtract it *and* the table's own header and count rows, and drop the
  companion when what's left is unreadable.

- **Ink full-clears every frame when output height ≥ terminal rows (equality included).** Root box renders `rows - 1` lines, `overflow="hidden"`, fixed heights on panes. Violate this and the app "vibrates".
- **Identity stability is load-bearing.** useTasks memoizes per store.version; BoardView's cursor-clamp effect returns the same object when unchanged. A fresh-array-every-render regression once caused an infinite render loop that looked like terminal flicker (React "Maximum update depth" — found via the stderr diversion).
- Frames are wrapped in DEC 2026 synchronized-output guards (index.tsx) so supporting terminals paint atomically; stderr is diverted to the log while the TUI owns the screen; the clock stops when nothing is timing. All three exist to kill flicker — keep them. A wait spinner (`Working` in ui/ChatLog.tsx) runs its own timer at four frames per tick, but only while it is mounted. The app clock ticks only for a running task or a review an agent is working on, so a spinner driven by it would freeze through exactly the wait it is meant to show.
- Avoid ambiguous-width glyphs (⎈ ？ etc.) in always-visible chrome: terminals render them 2 cells, Ink counts 1, lines wrap, height overflows.
- **An empty needle used to fuzzy-match everything.** `fuzzyMatch(x, '')` returned true on the first
  character (`i === needle.length` is `0 === 0`), so a bare `:plan` resolved to whatever project came
  back first — and started a planner agent against it. Empty now means no match; callers that mean
  "no filter" special-case it themselves.
- Key input: views gate their useInput with `isActive` (modals/bars/cmdOpen, and an open `KeyMenu`: a prefix key whose menu owns the next key, then closes). The global `space` menu is an app overlay like the `:` palette, so views stand down through `cmdOpen`; since Ink runs every active hook, no view may also act on `space` (marking a row is `x`); AppCtx.setCapture disables global keys while text inputs own the keyboard; setEscHandler lets a view consume esc (clear filters) before the stack pops.

## State & files

| what | where |
|---|---|
| config | `~/.config/colinear/config.json` |
| contexts | `~/.config/colinear/contexts/<name>.json` (layered over the config above) |
| custom views | `~/.config/colinear/views/*.json` |
| task/review/plan/todo/UI state | `~/.local/state/colinear/state.json` (pruned by `retentionDays`; plans only leave when the operator removes them) |
| todo ranking scratch cwd | `~/.local/state/colinear/todo/` (empty — the ranking session reads no code) |
| plan drafts | `~/.local/state/colinear/plans/<project>.md` (workspace only — the tracker's document is the source of truth) |
| debug log + diverted stderr | `~/.local/state/colinear/colinear.log` |
| `@` chat | `~/.local/state/colinear/ask/` (its session cwd) and `ask/conversations/*.json` (every conversation) |
| model catalog | `~/.local/state/colinear/models.json` (what each runtime reports, refreshed daily) |
| `:pulls` cache | `~/.local/state/colinear/myprs.json` (the last read of your open PRs) |
| question forms in $EDITOR | `~/.local/state/colinear/answers/` |
| coordinator and job scratch cwds | `~/.local/state/colinear/coordinator/<ISSUE>/`, `jobs/<id>/` |
| local tracker | `~/.local/state/colinear/local.db` (the sqlite provider, unless `sqlitePath` says otherwise) |
| demo worktrees | `~/.local/state/colinear/demo-worktrees/` |
| coordination channels (experimental) | `~/.local/state/colinear/channels/*.jsonl` + `cursors.json` |
| socket + pidfile | `~/.local/state/colinear/coli.sock`, `coli.pid` |
| attach scripts | `~/.local/state/colinear/attach-*.sh` |
| worktrees | `<repo>-worktrees/<ISSUE-KEY>` (per repo config) |
| session transcripts | `~/.claude/projects/<encoded-worktree>/<session>.jsonl` (Claude Code's, not ours) |

Every `~/.local/state/colinear/` path above moves under `contexts/<name>/` in a non-default context;
`COLINEAR_STATE_DIR` overrides the lot (tests set it so they can't touch a live daemon's socket).

## Known hacks / debt

- AskUserQuestion answers ride back on a `behavior: "deny"` message (agent told it's not an error). SDK's `defer` mechanism is the cleaner replacement.
- store is a module singleton; version-counter subscription, not granular. In client mode the
  singleton *is* the mirror — which is what keeps views ignorant of the split, but it also means
  nothing stops daemon-only code from being imported into the client and silently mutating a mirror.
- Snapshots are whole-store; fine at this scale (activity is capped at 200 lines/task) but a diffed
  snapshot is the obvious next move if boards get big.
- Every session registers in `core/sessions.ts` from inside `runSession`, which is what `:agents`
  reads. It is a plain in-memory registry rather than a CDC entity: the client asks for the list
  while the view is open instead of following deltas, because it is a "what is happening now"
  question and nothing persists it across a daemon restart. The client asks while `:agents` is
  open, or every 2s while the rail (`\`) is shown. `core/fleet.ts` merges it with the store,
  and the store leads: a task's sessions end long before it does — on a question, a failure, a
  draft PR, a restart — so each task gets a row from its own state, grouped by whose move it is
  (`nextStep`), and the registry only says whether an agent is on it right now. Sessions with no
  task behind them (plans, drafts) come from the registry alone, for ten minutes after they end.
- **The rail narrows the terminal rather than the views.** The app wraps the view in a second
  `AppContext.Provider` whose `size.columns` is the terminal less the rail, so every view — many
  size themselves from `ctx.size` directly — lays out as on a smaller screen and none of them knows
  a rail exists. "New" is `UiState.seen` (when each task or review was last opened, stamped on the
  way in and out, pruned to 200) — daemon-persisted like the board layout, so it survives `R`.
- `escalated` status is vestigial (verdicts now park as needs_input) but kept for old persisted state.
- Interactive attach + headless resume share one session id; concurrent writers are prevented by suspend-first, not enforced.
- No pagination UI past the 500-issue cap; silently truncates.
- Commit style: imperative subject, body explains why, `Co-Authored-By: Claude <model> <noreply@anthropic.com>`; typecheck+build before committing; push to origin main after committing.
