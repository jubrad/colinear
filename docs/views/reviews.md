# `:reviews` — one PR's review workspace

Aliases: `rev`, `pr`. Opened on a PR: `enter` on any row of [`:pulls`](pulls.md), or `w` on someone
else's PR there. `:reviews owner/repo#123` (or its URL) opens :pulls searched for that PR, adding it
to the list if nothing holds it; `enter` from there opens it here. **There is no list here any more**: [`:pulls`](pulls.md)
is the one list of every PR, the reviews asked of you and your team at the top, and a bare `:reviews`
opens it. This is where a PR is read and reviewed: its annotated diff, the review document, colinear's
pre-review, posting, merging, and the conversation with the reviewing agent.

`enter` from :pulls opens straight into the diff; `esc` there lands here, on the PR with its preview
and every key below, and `esc` again goes back to :pulls. Review requests are refreshed every minute
([`reviewPollSeconds`](../configuration.md)); `u` refreshes now.

![The review workspace: a PR pre-reviewed with four findings graded lead, blocking, consider and nit](../images/reviews.png)

## Side by side

On a terminal 140 columns or wider the PR's row and its review sit **side by side**: the row on the
left, and the preview on the right with the rest.

```
      PR                TITLE                    ┌───────────────────────────────────────────────┐
●   ◆ colinear#162      Search, list call sit…   │ colinear#162 jubrad · open · feat → main      │
○   ⠇ console#882       fix the table header…    │ Search, list call sites and widen the diff    │
●   · db#30112          persist: compact batc…   │                                               │
                                                 │ 5 findings · 1 blocking                       │
                                                 │ lead     Sound overall; the jump race is the… │
                                                 │ blocking src/ui/AnnotatedDiff.tsx:352 the ju… │
                                                 │ consider src/core/codesearch.ts:30 diffOver…  │
                                                 │                                               │
                                                 │ 14 files +1200 -80                            │
                                                 │ src/core/codesearch.ts     +147   -0  ▆▆▆▆▆▆  │
                                                 │ src/ui/AnnotatedDiff.tsx    +88  -12  ▆▆▆▆    │
                                                 └───────────────────────────────────────────────┘
```

The preview holds:
- **The author's description** of the PR. Markdown that only decorates is stripped, and HTML comments
  (what PR templates leave behind) are dropped. A long description gets whatever room the rest
  doesn't need and ends with "… N more lines"; `o` opens the PR for the whole thing.
- **Every finding**, ordered for reading from a list: the lead, then blocking down to praise,
  annotations last. The count over them (`2 findings · 1 blocking`) is blockers and considerations
  only, here and everywhere colinear gives one; nits, praise and notes are listed and counted apart
  (`· 3 nits and notes`).
- **The line summary**, followed by **the files the PR changes**, each with what it adds and removes
  and a bar to its scale.
- **What to read, in order**, once there is a local diff, in place of the file list. The line
  summary carries the diff's [read meter](#hunk-by-hunk-what-matters-and-what-you-have-read) and how
  many critical hunks are still unread. Under it is the [reading list](#the-reading-order-and-groups):
  each important tier with how much of it is read, its groups and hunks, and the low-signal rest as
  one line. A hunk is `▱` until you mark it read in the diff and `▰` after; a red `!` means a finding
  sits in it.

  ```
  4 files +196 -0  ▱▱▱▱▱▱▱▱▱▱ 0/3 read · 1 low-signal
  behaviour 0/3 read
      ▱ console/src/fronteggRoutes.ts:38  added code · const ROUTES_SKIPPED_BY_…  +5 -0
    ▾ adds fronteggSocialLogin, restoreMicrosoftCodeVerifier · 2 hunks in 2 files
        ▱ behaviour console/src/fronteggSocialLogin.ts:1  added code             +58 -0
        ▱ behaviour console/src/index.tsx:25  added code · import "~/sentry";     +4 -0
  low signal 0/1 read · 1 tests
  ```

The description and file counts are read from GitHub when the workspace opens, and again when the PR
gets new commits. They show before anything is checked out. Once the review has a checkout, the
file list comes from its local diff instead.

`l` (or `→`) moves into the preview, where `i`/`k` walk the findings and **`enter` opens the
annotated diff on the one you are on**, not at the top. `j`, `←` or `esc` step back out of it. Every
other key — `r`, `p`, `m`, `s`, `o` — acts on the PR from either side.

Narrower than that, the same preview stacks under the row, with the description and the files too.

## What wants you

:pulls decides that now, with its sections: **Needs your review** (asked of you by name, or added by
you), **Needs your team's review** (it reached you through a team, so anyone on it can take it), and
**You reviewed, waiting on the author** once you have posted. GitHub's `review-requested:<you>`
search returns both kinds of request, and the PR lists its requested reviewers: if you are there by
name it was asked of you, and if not, yet the PR came back from a search for *your* requests, it
reached you through a team.

**When the author has pushed since you reviewed** (`↻` on the row), what you said may no longer
apply. The push is written to the review's activity, once, on the poll that finds it, and pressing
`r` starts [round two](#round-two) rather than a fresh review.

## Adding a pull request yourself

The review requests come from one search, pull requests asking for **your** review, which never
contains your own: you cannot request a review from yourself. To read any other PR with these tools,
name it:

```
:reviews jubrad/colinear#104
:reviews https://github.com/jubrad/colinear/pull/104
```

Anything that names a pull request works: `owner/repo#123`, `owner/repo/pull/123`, or the URL you
copied out of the browser. **The owner is not optional**: `13317` and `cloud#13317` name no
repository, and colinear says so rather than doing nothing. An unknown one is fetched and its
workspace opens. Someone else's PR added this way waits in :pulls' **Needs your review** until you
post on it, and stays until it merges or closes: it was never in the search, so the search's silence
about it means nothing. Your own PRs are already in :pulls.

Everything else is the same — `r` pre-reviews it, `enter` reads it against the diff, findings and
annotations behave identically. The one difference is at the end: **GitHub will not let you approve
or request changes on your own pull request**, so `p a` and `p x` say so rather than posting into a 422.
`p` still posts the comments, which is the part worth having on your own PR.

## Assisted pre-review

`r` checks the PR out in a worktree and runs one agent over the diff in context. Progress streams
onto the card. **Nothing is posted.**

The detail pane shows the review's worktree and its **session id** as a ready-to-paste
`claude --resume` — the same handles a task shows, and the way back into a review session from
outside colinear.

## Reading it against the code

![The annotated diff full-screen: a file-tab strip across the top with the current file lit, the diff on the left with a blocking finding beside the line it is about, and the PR-wide comment and agent chat below](../images/annotated-diff.png)

`enter` opens the **annotated diff**: the PR's diff on the left, and beside each line what the agent
had to say about it. Chat sits along the bottom.

The code is **syntax-highlighted** — TypeScript, Go, Rust, Python, SQL, YAML, Markdown and the
JS/TS family, by file extension; anything else stays plain. Add and removed stay legible underneath
it: the `+`/`-` sign and the gutter keep green and red, so highlighting owns only the code itself,
and a removed line is dimmed whole. Each file is lexed a hunk at a time, so a comment or string that
runs across several lines is coloured on every one.

The view **fills the screen** — the board's header steps aside to give the diff the room; `f` brings
it back if you want the context bar. Across the top is a **tab per changed file**, the one you are in
lit; `]` and `[` hop to the next and previous file, and the strip tracks your scroll so it always
says where you are (`2/5`). It opens on **the first hunk worth reading** (below) — `n`/`N` still walk
what the agent flagged, from wherever you are.

```
┌ diff ──────────────────────────────┬──────────────────────────┐
│     1  fn reconnect(&mut self) {   │ ╭──────────────────────╮ │
│     2      let n = self.retries;   │ │ Reconnect now retries│ │
│     3      self.reset();           │ │ with a fixed budget. │ │
│    41      ...                     │ ╰──────────────────────╯ │
│ 1  42 +    for _ in 0..RETRIES {   │ ▌ This retry loop has no │
│     43        self.call()?;        │ ▌ backoff, so a flapping…│
│ │  44 +    self.handle = sub()?;   │ │ Re-opens the SUBSCRIBE │
├────────────────────────────────────┴──────────────────────────┤
│ you  why does the casing matter?                              │
└───────────────────────────────────────────────────────────────┘
```

The right column is a **margin**: every comment sits at the height of the line it is about, so you
read the two together without looking anything up. A review document read end to end gives you the
findings in the agent's order; this gives them in the **code's** order, which is the order you check
them in. A line with comments on it shows **how many** in the gutter (`1`, `2`, … `+` past nine,
counting other reviewers' too) on a faint tint the width of the pane, so you can see from a long
way off where the conversation is. A block's other lines carry a `│` for its extent, and so does
a line with only an annotation, which is untinted. `n`/`N` walk between them, and the view opens
on the first one rather than on a file header.

At the top of the margin sits **the file's overview**, in a small box: a sentence or two on what
the change does in the file the cursor is in, shown in full (only one taller than half the margin is cut). It's sticky, so it stays put however far down the
file you scroll, and it follows you when you move to another file. Findings anchored on the rows
it covers start just beneath it and name their line (`↑2`). The reviewer writes one per changed
file, skipping generated files, lockfiles and files that only bump versions such as
`requirements.txt`. With the overview carrying each file's story, it writes far fewer
line annotations. In the review document an overview is an `info` finding with a `file` and no
`line`, so like any annotation it's never posted. The title counts overviews separately from
comments.

Two kinds share the margin, told apart by their bar:

- **`▌` a comment** the agent would send, coloured by severity — red *blocking*, yellow *consider*,
  grey *nit*, green *praise* — or cyan for a plain **comment** of yours (below);
- **`│` an annotation** in **blue** — severity **`info`**, which is *never posted*. Its job is to
  make **your** review possible: the context that lets you judge the code rather than a paraphrase
  of it. The agent is asked for the intent behind a hunk, the invariant it rests on and where that
  is established, what the change really changes when the diff misleads, and what you should check
  to satisfy yourself — and asked *not* to narrate lines that read fine on their own. Blue is
  deliberately off the red → yellow → green ramp: context is not a mild problem, and any colour on
  that ramp reads as one.

They live in one list, so an annotation is editable exactly like a comment — and promoting one to a
real severity is how "I had to explain this to myself" becomes "the author should know this". An
`info` finding is filtered out of the inline comments, out of the body, and out of the severity
counts; a review holding nothing but annotations has nothing to post, and says so. That filtering
happens where the body is rendered rather than at each call site, so no posting path — including
the fallback taken when GitHub rejects a review's inline comments — can leak one.

Long code lines **wrap** rather than being cut — the end of a line is where a call's arguments and a
condition's tail live. A wrapped line keeps its line number on the first row only, and the margin
follows: a line that takes three rows pushes the next annotation down by three, so the two stay
aligned.

**Tabs are drawn as four spaces.** A tab is one character to the layout and up to eight columns to
the terminal, and on a tab-indented source (Go, Make) that gap wrapped rows at the wrong column,
cut the deepest-nested lines shortest, and pushed the code over the annotation pane's border. Four
rather than eight keeps a nested Go function inside a pane it shares with the margin.

Each block opens with **what it is** — `blocking ·`, `nit ·`, `note ·` — in the severity's colour,
so two findings on adjacent lines read as two findings rather than one run-on. Continuation rows are
dimmed, which is the other half of the same signal.

A block starts on its line's row, or **just after the block above it finishes** — whichever is
later. Two findings a line apart cannot both start opposite their own line and both be readable, and
cutting the first one off mid-sentence is the worst of the three ways out, so a crowded block is
pushed down instead of truncated. When a block has moved off its own line it says which line it
belongs to (`↑40`, or `↓40` if it moved the other way), because that is exactly when you can no
longer read it off the row opposite.

**The block you are standing in is the exception to all of it.** It is the one you are reading, so
it is exempt from the cap that keeps a runaway finding from hiding the rest, and it may climb *up*
the pane to find the rows it needs rather than hanging off its own line and running out of them. A
long annotation anchored three rows from the bottom used to show three lines and an ellipsis; now it
takes the pane. Move off it and everything returns to where it was.

Nothing is cut against the next finding; a block is only ever shortened by the bottom of the pane.
When even that is not enough, **`enter` reads the current one in full** in the right pane — `i`/`k`,
`g`/`G` and page keys scroll it, it says where you are (`16/25`), `e` edits what you are reading,
and anything else returns. A comment about the PR as a whole has no line to sit beside, so it gets
its own line under both panes.

The chat along the bottom **sends on enter**. Its input grows as you type, up to four rows, so the
start of a long question stays in view while you finish it. Its pane shows the
conversation wrapped in full, not cut at the edge. A new reply is shown from its first line, with a
marker saying how much more there is. **`tab` puts you in the chat** and opens it to half the
screen; `↑`/`↓` and the page keys scroll it, and `esc` or `tab` goes back to the diff. After you
send, you stay in the chat so the answer lands where you are looking.

**Anything you hand an agent shows that it is working.** From the moment you press enter, the pane
shows a spinner, how long the turn has taken, and the last thing the agent reported doing. It reads
`sending` until the daemon picks the turn up, then `thinking` until the reply lands. `a` and `c`
spin on the lines you asked about in the same way.

**The right pane is editable**, because the agent's comment is a draft of yours.

`e` on any line opens one pane with **both** the level and the comment in it — you start typing
straight away, and `tab` moves the keyboard up to the level row (blocking · consider · nit · praise ·
comment · annotation) and back down to the text. No separate picker step: set the level before, during
or after writing, whichever you reach for. On the level row, a kind's first letter picks it, except
**`m`** for comment, since `c` is consider.

**`comment` is for what isn't a judgement**: a question for the author, a note, a "ping me when the
follow-up lands". It is posted like any other comment, but nothing labels it. The verdict's count
leaves it out ("Looks good, 1 nit" doesn't become "1 nit, 2 comments"). One with no line to anchor
to goes in the review body as a plain paragraph, without the bold severity the others carry. The
agent never writes one, and in round two it keeps yours word for word, dropping one only when the
conversation shows it was answered.

![The compose pane: the level row with blocking selected above the comment being typed, the target line lit in the diff](../images/review-compose.png)

The pane names the level and what happens to it — "goes to the author when you post", or "stays in
colinear — never posted" — because that is the difference that matters. Editing an existing finding
opens with its level already selected. `ctrl+d` saves, an empty comment removes it, and `d` drops one
outright. **`I`** opens the same pane pre-set to an annotation — the common case while reading
unfamiliar code — still one `tab` from any other level. Every edit rewrites the ```findings fence in
the review document, so what you post and what the agent sees never diverge — a later chat turn reads
your wording, and `p` posts it.

**A line can hold more than one finding.** A comment and a note on the same line, two findings from
the agent, or a block that covers a line with its own comment are all normal. The margin draws
everything anchored on a line as one stack, numbered `1/2`, `2/2`. The diff's marker column counts
the comments on it, and the footer says `1/2 on this line`. `n`/`N` step through a line's
findings before moving to the next line, and inside the reader (`enter`) they move between them
without leaving it. `e`, `d` and `enter` act on the selected finding. `I` edits the line's note if
there is one, and otherwise adds a new note beside what's there. Before, a note added to a commented
line replaced the comment.

### Hunk by hunk: what matters, and what you have read

A review is read one change at a time, and the changes are not equal: a lock taken in a new order
and a regenerated lockfile are both "a hunk". So every hunk is headed by a **banner** saying what
kind of change it is and why, and the diff is laid out around where your attention should go.

```
── src/pool.rs ───────────────────────────────────────── +2 -1
▾  critical  locking ───────────────────── impl Pool {  +2 -1
    40     fn take(&self) -> Slot {
 -  41         let slots = self.slots.lock().unwrap();
 +  41         let mut slots = self.slots.lock().unwrap();
 +  42         slots.retain(|s| s.alive());
── tests/pool_test.rs ─────────────────────────────────── +2 -0
▸  tests  test file ───────────────────────────── 5 lines folded
▸  behaviour ✓ code change ──── fn run(args) {  6 lines read
```

**The tiers.** `critical`, `behaviour` and `plumbing` are what a review is for, and each wears its
colour as a chip: red, yellow, cyan. `docs`, `tests` and `mechanical` are low signal: grey, and
**folded to their banner**, so a PR that is mostly lockfile and snapshots reads as the three hunks
that matter.

Three things decide a tier, each over the one before:

- **Rules**, from the path and the shape of the lines, with no model involved:
  - **Settled:** lockfiles and generated or vendored files are mechanical, and nothing moves them.
  - **Low signal:** test files and test code (a Rust `mod tests`, a `test_` function) are tests.
    Markdown and comment-only edits are docs. Whitespace-only, import-only and version-bump edits are
    mechanical, and so is a **rename**: every use of one name swapped for another.
  - **Critical**, in the languages where a pattern can tell: in Rust, `unsafe`, atomics and memory
    ordering, locking, spawning and channels, `Drop`/`Send`/`Sync`, a serialization format, or a new
    `panic!`; in Go, locking, atomics and goroutines; in SQL and migrations, a schema change. The
    patterns match **code only**: comments, the inside of strings and import lines are taken out
    first, so `import { spawn }`, a comment that says "unsafe" or a regex's `.exec(` is not critical.
    In other languages the rules call nothing critical, and the classifier or the reviewer decides.
  - **Plumbing:** other configuration, and a small edit that only **passes a value along**: an
    argument, a field, a `.clone()`, with no new control flow and no changed literal.
  - **Everything else** is behaviour.
- **[The classifier](#the-classifier)**, a cheap model that has read the PR's diff before you open
  it. It moves hunks the rules could only call behaviour, gives each a reason, and groups the ones
  that are one change. `✧ was behaviour` on a banner says it moved the hunk. It may not move a
  lockfile or generated code, nor lower a hunk the rules call critical.
- **The reviewer**, which knows what only reading the code can tell. Next to its findings it writes a
  `tiers` block: "this hunk is critical: it releases the slot before the error path returns", or "this
  file only threads the new flag through". Its reason replaces the rule's on the banner, and `✦ was
  behaviour` says it moved the hunk. It never moves a lockfile. It can also give hunks a `group`
  (below).

A hunk with a blocking or consider finding in it is never low signal.

#### The classifier

Most of a PR is code the rules can only call behaviour, and a PR asked of you has usually not been
reviewed yet. So after each poll for review requests, colinear sends every PR asked of you (or added
with `I`) to a **cheap model**, Haiku unless you set
[`model.classify`](../configuration.md#models-per-kind-of-session). The model gets no tools and
nothing but the diff from GitHub, so no checkout is needed. It answers with a tier and a few words for
each hunk, and the groups of hunks that are one change. It reads the PR you have just opened first.

- **Only what is new is sent.** Answers are kept by hunk content, so a push sends only the hunks it
  changed, and a PR whose head has not moved is never sent again. A PR of a few dozen hunks costs a
  few cents.
- **The preview shows it at once.** With no checkout, the `:pulls` and workspace previews read the
  PR's diff from GitHub and list what to read in it. The line summary says `tiers by haiku`, or
  `classifying` while it runs.
- **It answers to the rules and the review.** It cannot move what the rules settle or lower what they
  call critical, and the full review's own `tiers` block wins over it. Its groups come after the
  reviewer's and before the ones from declared names.
- **A failure is retried** on the next poll, and the preview says why it failed.

`"classifyHunks": false` switches it off.

#### The reading order and groups

A diff is laid out by file, and a change is not. A function renamed is its declaration in one file and
every call to it in five others, and reading file by file meets the calls before the thing they call.
So colinear reads a review **by importance**: the critical hunks, then behaviour, then plumbing, then
the low-signal rest. Within that, **related hunks are read together**:

- **Each name the change declares** (a function, type, class, constant, field or variant it adds,
  removes or redefines, and a file it adds or deletes) forms a group with every hunk that mentions
  it, in any file. `adds restoreMicrosoftCodeVerifier` is the new function and the line that calls it.
  Names the change only *uses*, like library calls, form none, and a name mentioned nearly everywhere
  groups only where it is declared. Spellings like `ENABLE_FOO`, `enable_foo` and `EnableFoo` are one
  name.
- **The reviewer's groups**: hunks its `tiers` block gives the same `group` ("the retry path"). These
  come first, then the [classifier's](#the-classifier).

A group is filed under its most important hunk. A hunk's banner names its group and its place in it:
`· adds spendBudget 2/3`.

**`H` lists it all** over the diff: each tier with how much of it is read, its groups and hunks, and
the low-signal hunks after. `i`/`k` move, `enter` goes to the hunk (opening it if it was folded), `s`
marks one read from the list, and `esc` closes it. The [workspace's preview](#side-by-side) shows the
same list, with the low-signal hunks as one line.

**Read marks.** `s` marks the hunk under the cursor read: it folds, its banner turns grey with a ✓,
and the cursor goes to **the next hunk in the reading order** — the next unread important one, then the
low-signal rest. `s` on a read hunk unmarks it. `}` and `{` jump to the next and previous unread hunk
without marking anything. `S` marks every low-signal hunk read at once, which is what a skim of them
is for.

The header keeps count: `▰▰▰▰▱▱▱▱▱▱ 2/5 read · 7 low-signal`. It counts the important hunks only, and
turns green when they are all read; your last `s` on one says so, with how many low-signal ones are
left. A file's tab gets a `✓` when every hunk in it is read, and a `!` while a critical one is not.

**A mark is kept by the hunk's content, not by where it is.** The key is the file and its changed
lines, without line numbers or context. A rebase, a force-push, or the same change moving thirty lines
down keeps what you read. A hunk the author rewrote has different lines, so it comes back unread.
That makes a PR that has [moved under you](#when-the-branch-has-moved-under-you) easy to re-read:
open it, and what is unread is exactly what changed. The marks are kept on the review, so they
outlast closing the view, a restart, and [round two](#round-two).

**Folding.** `z` folds or opens the hunk under the cursor, whatever its tier. `Z` opens every hunk,
and `Z` again folds them back. `n` onto a folded hunk with a finding in it opens it. So does jumping
there from a search or from the workspace's preview. A file widened with `x` is one you asked to see
whole, so nothing in it folds on its own.

The file's header is a rule across the pane, with its line counts. Git's own `index`, `---` and
`+++` lines are no longer drawn.

### Other reviewers, beside the code

colinear reads what other people have said on a PR from GitHub when it reviews the PR, and again
whenever you open its diff:

- inline review comments;
- each review's summary and verdict;
- the PR's discussion.

Your own comments are left out, since they're yours already. Bots such as Copilot are kept and
marked.

**In the diff,** others' inline comments sit in the margin beside their line, after colinear's own,
as `@login · …` in their own colour. They're read-only: they're not findings, `n`/`N` don't stop on
them, and nothing of theirs is ever posted. A comment GitHub marks outdated has no line in the
current head, so it isn't drawn there. **In the preview,** one line says who has commented, how many
inline comments there are, and any verdicts (`others: alice, copilot · 3 inline · alice approved`).

**In the review,** the agent is given all of it before it writes. It doesn't repeat a point someone
already made, says what's new when it builds on one ("adds to alice's comment on x.ts:40"), and says
why when it thinks one is wrong. Its findings go on what nobody has raised.

### The keys, in one place

The flow above spread across a few pages; this is the whole of it. Everything except `p` and `tab`
acts on the line under the cursor, or on the marked block when there is one.

| key | what |
|---|---|
| `i`/`k` ↑↓ | move a line · `space`/`pagedown` a page down, `pageup` up · `g`/`G` top and bottom — the same `ijkl` as everywhere |
| `j`/`l` ←→ | move along the line a word at a time, to aim `*` at one · `esc` lets go of the word |
| `n` `N` | the next and previous finding: each one on a line in turn, then the next line |
| `]` `[` | hop to the next / previous changed file |
| `s` | mark the hunk read: it folds, and the cursor goes to the next one worth reading · `s` on a read one unmarks it · `S` marks every low-signal hunk read ([hunk by hunk](#hunk-by-hunk-what-matters-and-what-you-have-read)) |
| `}` `{` | the next / previous hunk still unread, in [reading order](#the-reading-order-and-groups) |
| `H` | [what to read](#the-reading-order-and-groups): tiers, groups and hunks; `enter` goes to one |
| `z` `Z` | fold or open this hunk · open every hunk, and fold them back |
| `/` | [search the checkout](#reading-around-the-change) — a regex over every file |
| `*` | the call sites of the word under the cursor — or, with none, of a symbol picked from the line — definitions first |
| `x` | the whole of this file around its hunks · `x` again, back to the diff (closes an opened file) |
| `w` | the whole PR · only what was pushed since the review you posted ([round two](#round-two)) |
| `enter` | read the current finding in full, scrolling inside it |
| `v` | mark a block — move to grow it, `v` or `esc` to drop it |
| `e` | write a finding — level and comment in one pane, `tab` between them |
| `I` | the same pane, pre-set to an annotation: the line's note if it has one, otherwise a new one beside the rest |
| `a` | ask an agent what the marked lines do — the answer lands as an annotation |
| `c` | ask about the marked lines your own way — pick a model, write the request |
| `d` | drop the selected finding, block and all |
| `ctrl+d` | save what you are writing · an empty comment removes it |
| `p` | post the comments, asking first, as `p p` does from the workspace. Approving and requesting changes are `p a` and `p x` there |
| `L` | **review it locally and send the findings to the agent that wrote it**, the same as [`r l`](#keys) from the workspace: a finished review of this head that hasn't gone yet is sent as it is, and anything else is reviewed first. It runs at once, or asks `y` in the diff with [`confirmMenuActions`](../configuration.md); the agent's answer lands in [the history](#what-went-to-its-author) (`r h`) |
| `tab` | talk to the reviewing agent · in compose, switch level ⇄ comment · `esc` back to the diff, then out |
| `f` | full screen on/off (the header) |

The task-side view, [`:diff`](diff.md), has the same keys against your own agent's branch — the one
difference being where `p` sends them.

### Reading around the change

A diff shows what changed, and the question a review keeps asking is about what didn't: who calls
this, where else the pattern appears, what the function looks like above the hunk. Three keys answer
it without leaving the view, all against the review's own checkout at the reviewed sha — so every
line they take you to is numbered the way the margin is.

**`x` widens the file under the cursor to the whole file.** The hunks stay where they were, with the
rest of the file filled in around them; the strip says `whole file`, and the cursor stays on its line
at the same height on screen, so what you were reading is still under your eye. `x` again goes back to
the diff alone.

**`/` searches the checkout** — a regex over every tracked file, case-insensitive unless the pattern
has a capital in it. **`*` lists the call sites of a symbol.** Put the cursor on a word with `j`/`l` (`←`/`→`) and `*`
searches for that word at once. Without one, it offers the line's names, best guess first (what the
line declares, then what it calls), and `enter` on one finds every
whole-word mention, each tagged `def`, `call`, `ref` or `use` (an import) and listed in that order.
Hits in files this change touches are marked `*` and come first within each kind, because those are
the callers a PR is likeliest to have broken. It is a textual match rather than a language server,
so it works the same in every language a PR can touch and can be fooled by a name that means two
things; the tags say which hits look like what.

**`enter` on a hit takes the diff there.** A line already on screen is a cursor move. A line in a
changed file that the hunks leave out widens that file first. A file the change never touches is
**opened** — appended after the changed files with a tinted tab, and a first row saying it is
unchanged — and read like any other: highlighted, with `n`/`N`, `v`, `a` and `I` working on it. `x`
on an opened file closes it. `/` again starts from the last pattern, so `enter` on it goes straight
back to those results, at the hit you left.

A line outside the diff GitHub shows (anything more than three lines from a change, and everything in
an opened file) can't take an inline comment: GitHub refuses it. So `e` there starts on
**annotation**, and if you pick a posting level anyway the pane says so in yellow.

### Commenting on a block

A comment is often about a *passage*, not a line: the loop rather than its first statement. **`v`
marks a block** — press it, move, and the range grows with the cursor; `▏` runs down the gutter
beside every line in it and the header says what is marked (`▏41–43 selected`). `v` again or `esc`
drops it, and `esc` drops the selection before it closes the view.

With a block marked, `e` writes one finding across the whole range and `d` removes it whole. It is
stored — and posted — the way GitHub stores a multi-line comment: anchored to the **last** line,
with the first recorded as its start. That is why the picker and the editor name the range rather
than the cursor; mark upward from 43 to 41 and the finding is still on 43.

In the margin the block is marked on every line it covers, so its extent is visible in the diff,
while the text hangs off the anchor row alone rather than being drawn once per line.

### Asking what a passage does

**`a` hands the marked lines to an agent and asks it to explain them**, as an `info` annotation on
that range — the same annotation a review writes unprompted, asked for on demand while you are
reading. It is a short, focused session rather than a whole review: it reads those lines and enough
around them to answer properly, appends one finding to the review document, and changes nothing
else.

The row you asked about holds itself open with a spinner (`⠋ explaining these lines…`) until the
answer lands, which it does in place, in the margin, beside the code — the view follows the document
rather than waiting for you to reopen it. A session that dies writes nothing, so after five minutes
the row says **`no explanation came back — see :logs`** instead of spinning for the rest of the day.

`a` with nothing marked asks about the line under the cursor.

### Asking with a model and a request

**`c` is `a` with a popup first**, the same one `c` opens from the workspace. Pick a model, then write
what you want to know: *is this safe under cancellation?*, *why not a map here?*, *review this for
races*. The session reads the marked lines and what is around them, then answers that request
rather than giving a general explanation. The row holds a spinner (`asking about these lines…`)
until the answer lands in the margin, exactly as with `a`.

A question gets an `info` annotation, which is never posted. When you ask for a critique and the
agent finds a real problem, the answer comes back as an ordinary finding (`blocking`, `consider` or
`nit`). It sits with the rest, for you to edit, drop or post. Finding nothing is an annotation that
says so.

The choice applies to **this ask only**. The model starts on the review's own (the one set with
`c` from the workspace, if any), and `default` means that one. Nothing is kept for the next ask.

`d` from the workspace (or on a row in :pulls) opens the **document** itself instead — the agent's prose write-up with the same
chat beside it (`tab` switches, `i/k` scrolls the document and `↑`/`↓` or the page keys scroll the chat, `e` edits it in `$EDITOR`). Your turn resumes the
reviewing session, so the PR is still in context; when the agent needs a decision it asks in the
same pane.

### The checkout is disposable

A review worktree tracks the pull request and holds nothing of yours, so colinear resets it forcibly
rather than asking. That matters after a run that died partway through updating it: without the
reset, the leftover modifications refuse every later checkout and the review can never be refreshed
again.

Colinear also runs its own git commands with `submodule.recurse` off. If you have that on — a
reasonable thing to want, and not colinear's to change — a checkout inside a *linked* worktree tries
to set the submodules up there too, and git's support for that is incomplete: it leaves a `.git`
pointer and a stub gitdir with nothing in it, after which every git command in that worktree,
`status` and `diff` included, fails with `not a git repository`. A review that has already been
wedged that way is repaired on the next `r`: a submodule pointing at a gitdir that is not a
repository is put back to uninitialised, which is what a fresh worktree has anyway. Colinear reads
the pull request's own diff and never wants submodule contents.

## Round two

Press `r` again on a review you have already posted and it does something different: instead of
reviewing the PR from scratch, it **revises the review you sent**. The worktree is reset to the new
head, the reviewing session is *resumed* — so it remembers what it said and why — and it is handed
two things it could not otherwise know:

- **what landed since**, as the commits after the exact SHA the author received feedback on
  (recorded when you posted), so the diff it reads is the response to your comments rather than the
  whole PR again;
- **the conversation**, inline comments and general discussion, fetched with `gh api` rather than
  by asking an agent to go and look — replies to your own comments are marked as such.

It then goes through the existing findings and decides which are **fixed**, which were **answered**
(the author explained, and was right), which **still stand**, and what is **new** — dropping the
first two rather than keeping them alive to look thorough, and engaging with the pushback on the
third rather than restating the original comment. The document is rewritten whole each round, so
what you see is what round two would post.

`p` then posts the revised review as a second one on the PR.

You can read the same thing yourself: **`w` in the annotated diff** switches between the whole PR and
**only what was pushed since the review you posted** — the commits after that SHA, which is the
author's answer to you. Findings still sit beside their lines; anything anchored on a line the
author has not touched since is simply not on screen until you `w` back. Before `r` has re-read the
PR at its new head the checkout is still at the old one, and the diff says so rather than showing
nothing.

## A different model, your own instructions

`c` is `r` with a popup first. It runs the same thing `r` would: a pre-review, or round two once
you have posted. Before it starts, you pick:

- **a model**, from the ones your runtimes offer. `default` is the config's `review` model, and
  the popup says which one that is.
- **instructions** for this review. Write what to concentrate on, what to leave alone, or how hard
  to push. They go into the prompt ahead of your standing `guidance.review`, which still applies.

Both are **kept on the review**, so a plain `r` afterwards runs the same way. The chat,
re-anchoring and "what does this do" all run on that model too, because they continue the same
conversation. The review's detail pane shows what is set, and `c` changes or clears it.

A conversation belongs to the runtime that wrote it. Round two on a model from the **same**
runtime resumes the session as usual, just on the new model. A model from **another** runtime
can't open it, so round two starts a fresh session there. That session reads the posted review
first and revises it as its own. The thread and the commits since you posted are handed over
exactly as before.

## Adopting a pull request

`I` in [`:pulls`](pulls.md), `:reviews owner/repo#123` or the URL adds a pull request nobody asked
you to review to :pulls' Needs your review, with the list searched for it. It stays there until the PR settles, rather than being dropped by the next sweep the way an
unasked-for one would be.

Adopting one that is **already held and settled brings it back**. The sweep marks a review
`stale` when the PR stops asking for you, and adopting is you saying otherwise — so the status
comes back to `pending`, or to `ready` when a review had already been written for it. Every other
status is yours and is left exactly as it is: a posted verdict stays posted, a session in flight
stays in flight.

Reviews that got stuck this way before are recovered at the next daemon start, so they do not need
re-importing.

## When the branch has moved under you

The annotated diff is read out of the review's own checkout, pinned at the sha the agent read. That
is deliberate: the margin's comments are anchored to those lines, and re-reading a newer diff
underneath them would point every one of them somewhere else.

So when the author pushes, the diff stays right about the review and stops being the whole pull
request. It used to say nothing, which looked exactly like a diff that had been cut short. Now the
header says which sha you are looking at, which one the branch is on, and that `r` re-reviews at
the new head — which refetches `pull/<n>/head`, resets the checkout and reads it again.

## Posting

`p p` posts, `p a` approves, `p x` requests changes — the same review with a different event. Posting is
**deterministic, not agentic**: the findings are already structured, so colinear clears any leftover
pending review of yours and makes the `gh api` call itself. It costs no tokens and either works or
says why.

**A review goes up once per head.** Sending what is already on GitHub at the PR's current head does
nothing and says so in a toast and in the activity. Before any call, colinear checks its own record
of the last send: same event, same commit and the same payload. Then it asks GitHub whether you have
a review of that kind at that commit, so one sent from github.com or another machine counts too.
A review edited since it went up is a different review and is sent. Once sent, the menu item reads
"sent already; again resends", and pressing it then sends it again. In the annotated diff and the
document, a second `p` does the same.

What actually gets sent is deliberately small:

- **inline comments** — one per finding with a file and a line, opening with its severity in bold
  (`**nit** — …`). A `comment` has no label
- **the body** — one line, the shape you would type yourself: the lead finding's verdict (no file,
  no line, a few words on whether it is ready) with the count by severity folded in — `Looks good —
  1 nit.`, `Solid, but one thing to fix — 1 blocker, 2 considerations.` — then each finding with no
  line as its own paragraph, and your note. The agent is told the lead never describes the PR or
  narrates what it checked: the author wrote the change, and the checking is for you, in the
  document
- `prSignoff` attributes **what the agent wrote**, and never your own words. See [who wrote it](#who-wrote-it)

### Who wrote it

Every finding records whether it is **yours or the agent's**, and that decides where `prSignoff`
goes. A finding the review session wrote is the agent's. A comment you add with `e` is yours.
Rewording one of the agent's leaves it the agent's, because a light edit doesn't make the thinking
yours. In the compose pane, the line under the level row says which it is and what that means
("signed with your prSignoff", "posted as yours, unsigned"). **`s`** on the level row flips it. In
the margin, yours are marked `(you)`.

| `prSignoffScope` | the agent's inline comment | your inline comment | the body |
|---|---|---|---|
| `all` | signed | unsigned | signed when it carries the agent's words: its verdict, or a finding with no line |
| `body` | unsigned | unsigned | signed when the agent wrote any of the review |

A bare `p a` or `p x` with no review written is entirely yours, so it goes up unsigned. The agent is told
never to write the field, and to keep it on any entry that has it when it rewrites the document in
round two.

The document's prose is written for you, to decide what to send. It never leaves your machine.

### When the anchors have gone stale

GitHub rejects a review **entirely** if any one comment names a line that is not part of the diff,
and the ordinary way to get there is the author pushing after the review was written. Colinear used
to fall back to putting every finding in the body — which posted a shape nobody chose, and once put
annotations onto a real pull request.

Now nothing is posted. The rejection is recognised as what it is, any pending review is cleared, and
the review goes back to the agent that wrote the anchors: the checkout is fetched forward to the
PR's current head, and the agent is handed the commits that landed and the exact findings that were
rejected, to re-anchor them against the diff as it is now. A finding whose code has left the diff
can move to a line the diff does touch, or lose its anchor and ride in the body instead.

You get a note in the chat, and `p` posts again once you have read what changed. Nothing reaches
GitHub on that path — not the review, not a comment. Every other kind of failure (auth, a closed PR,
the network) still just fails and says so, because re-anchoring cannot help with any of them.

## Keys

| key | what |
|---|---|
| `r` | the **review menu** ([key menus](../README.md#key-menus)): `r r` pre-review to post on GitHub, or **re-review** once posted · `r l` local: send the findings to the agent that wrote the PR (below) · `r c` remote on a [model and with instructions](#a-different-model-your-own-instructions) you pick, kept on the review (`c` alone too) · `r h` the [hand-off history](#what-went-to-its-author). On a PR in a repo you have not configured, a review clones it and adds it to your repos first ([details](../configuration.md#repos)). `x` cancels one, `u` refreshes |
| `enter` | the annotated diff · `d` the review document |
| `l` `j` / → ← | into and out of the [preview](#side-by-side), on a wide terminal — `enter` there opens the diff at that finding |
| `esc` | back to [:pulls](pulls.md) |
| `p` | the **post menu**: `p p` post the comments · `p a` approve · `p x` request changes · `p n` the note that rides along. A pick runs at once; [`confirmMenuActions`](../configuration.md) makes each ask first |
| `s` | hand the terminal to that review's claude session |
| `r l` | **send the findings to the agent that wrote the PR**: the colinear task that opened it, or else the Claude Code or Codex session behind it, found the way [:pulls](pulls.md) finds it. The same rule as `r` in :pulls: a finished review of the PR's current head that hasn't been sent goes as it is. One already sent at this head isn't sent twice. Anything else (never reviewed, failed, or pushed since) is reviewed first, and the findings sent when that's done. Nothing reaches GitHub: the agent fixes and pushes, or says why not, and its answer lands in the review's activity |
| `m` | the **merge menu**: `m m` merge it now · `m w` **merge when ready**: GitHub merges the PR once its requirements are met, or adds it to the merge queue where the base branch has one, and `m w` again turns it off. A PR already in the queue is left to GitHub (`o` opens it). The row shows `auto` or `queued` where the draft/open column was. It runs at once (`confirmMenuActions` makes it ask first); never `--admin` |
| `o` | open the PR |
| `H` | hide this PR until it has new activity, or put a hidden one back now |

**Every live review follows its PR**, on the same five-minute poll: draft or ready, title, size,
head, last update. The search for review requests refreshes the reviews it returns. Everything else
still live is read back from GitHub in batches: PRs you added yourself, ones you have already
reviewed, ones a session is busy with. Marking a PR ready (or back to draft) outside colinear shows
up within one poll, with a line in the review's activity. `u` polls now.

A posted review stays (in :pulls' **You reviewed** section) while its PR is open: submitting a review
*fulfils* the review request on GitHub's side, so colinear checks the PR itself before letting go.
When the PR merges or closes, the review settles to stale and its worktree is reclaimed — not when
it's posted, since the author may push again. A PR with no activity on GitHub and no colinear review
in [`hideStaleDays`](../configuration.md) (21 days by default) goes quiet, and :pulls holds it back
until `h`; the next push or comment brings it back on its own.

**Your tasks' PRs** are reviews too, added by the review poll (every minute). They are kept out of
the requests and out of `:todo`'s review queue, since nobody asked you to review your own work; in
:pulls they are your own PRs, with colinear's review of each in the `LOCAL` column. `r` has an agent
pre-review what the task's agent wrote, and `enter` reads it against the code, as with any review.

### Your tasks, reviewed before they push

With [`taskReviews`](../configuration.md) on (the default), a colinear task gets its review cycle
**locally, before anything is pushed**. You don't start the reviews or carry the comments across:

1. The work pass commits on the task's branch and stops, instead of pushing.
2. colinear reviews the task's own worktree: the whole branch against its base, uncommitted work
   included. It's the same review `R` runs in [`:diff`](diff.md), and its findings are there to read.
3. The findings the agent should act on go back to **the same session**, which fixes, commits and
   still doesn't push. Annotations and praise stay in the review for you.
4. colinear reviews again, up to `maxRounds` (2 by default), or stops early when a round finds
   nothing to change. That round still goes in the hand-off history (`r h`), marked "nothing to hand
   back" at the head it reviewed, so the history shows every round, including the one that let the
   draft publish.
5. Then one last turn publishes it: the push and the draft PR, or a push onto the PR the task already
   had.

Each reviewer is told which round it is and how many there are, and paces itself by that. The first
round raises everything that matters at once, grouped, because anything held back costs a whole
extra revision. A middle round checks that the last round's findings were addressed and looks at
what the fixes disturbed, without raising settled points again. The last round raises only what
would stop the change shipping and leaves the rest in its prose for you. The after-push loop below
tells its PR reviews the same.

The card stays in Working throughout, and its activity log records each round. This applies to
every verification tier. A **CI**-tier task runs its fast checks locally, goes through the review
rounds, and then pushes, so GitHub CI runs on what was reviewed. Two kinds of task push right away
instead:

- a CI-tier task with `"ciPushesFirst": true`, for when CI's early signal matters more than a review
  before the push. Its PR is then reviewed after the push (below), so it isn't left unreviewed;
- any task with `beforePush` turned off.

Nothing reaches GitHub until the publish step, and the review's findings never do unless you post
them.

**The trail.** Every round is kept the way [`:pulls`' `r l`](pulls.md) keeps a hand-off: the findings
exactly as the agent was handed them, and its answer once it finishes. Before the push the rounds
sit on the task, on its *local draft* in `:pulls` (`r h` reads them). When the PR opens, its entry
here inherits them, and the after-push rounds and any `r l` add theirs, so `r h` on the PR reads
the whole conversation, oldest first.

**Where to read that review.** It lives with the task, not on the PR's row here. In a task's PR
workspace, a PR whose only review was the local one shows it in the preview: how many rounds ran and the
findings left. `enter` (or `d`) opens the task's own annotated diff in [`:diff`](diff.md), with the
findings beside the code. `r` still runs a fresh pre-review of the PR itself if you want one.

**After the push instead.** With `"taskReviews": { "beforePush": false }` the cycle runs on the PR.
When a task's PR appears (the review poll adds it), colinear pre-reviews it
and hands the findings to the task's agent. When the agent pushes, it reviews the PR again, up to
`maxRounds`. Each step waits for the task to be idle on its open PR. The same findings are never
handed twice, and a round that fails is retried only by `r`.

PRs that aren't colinear tasks are reviewed on their PR, as always, whatever this setting says.

**PR stacks** are drawn in [:pulls](pulls.md): a PR whose base branch is another listed PR's
branch, in the same repo, sits under it, bottom first.

**`H` hides a PR until something new happens on it** (here, or on its row in :pulls). It leaves
:pulls and `:todo`; `h` in :pulls shows hidden ones again, and `H` on one puts it back straight away. Otherwise it comes back by itself the next time
the PR has new activity: a push, a comment, a review, a re-request, or anything else that moves
GitHub's last-updated time past what it was when you hid it. Its activity log says so. Bot
comments count too, since GitHub doesn't tell them apart there. Naming it with
`:reviews owner/repo#123` brings it back as well.

Reviews staled by the old behaviour recover on their own: once per daemon start, stale reviews whose
PR is still open and carries a review of yours get their status back from GitHub's record.

## What went to its author

`r h` shows every round of a PR's review that went back to the agent that wrote it, as a
conversation, oldest first. Each round shows the head it reviewed, how many comments, and who
they went to, then what colinear sent and what the agent answered. You can follow review, reply,
push and review again without opening the author's transcript, where those turns are mixed in with
everything else the session did. `s` resumes that session to pick it up yourself. When a colinear
task opened the PR, the revision's last message is the answer, and while it is still working the open
round shows the task's latest activity, so a long revision visibly does something. `enter` opens the
task. While a hand-off is under way, the workspace and diff headers say so too (`2 comments with
APP-1's agent, working on them`), and how it ended stays there for an hour. The
last twenty rounds are kept on the review, each answer up to 8,000 characters. Hand-offs to one session take turns, so three PRs by the same author don't resume it three times at once. One that was under way when colinear restarted comes back as failed, since the agent's answer was lost with the daemon, and `r l` can send it again. The same history
opens from [:pulls](pulls.md) with `r h`.
