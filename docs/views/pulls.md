# `:pulls` — the PR inbox

Aliases: `prs` (its old name), `mine`, `my`; a bare `:reviews` opens it too. An argument opens it on that PR
(`:pulls owner/repo#123`).

**Importing a PR.** `I` asks for one by `owner/repo#123` or its URL, and `:reviews owner/repo#123` does the same.
The list is searched for it, with quiet and hidden PRs included and folded sections opened, and the cursor lands on it.
If neither your PRs nor the review list hold it, it is added to Needs your review. Adding a hidden or stale
one brings it back.

The one list of pull requests: the reviews others want from you and every PR of yours, in foldable sections,
each with a count. Opening one — `enter` reads its diff — takes you to its [workspace in `:reviews`](reviews.md),
where it is read, reviewed, posted on and merged; `esc` comes back here.

| section | holds |
|---|---|
| **Needs your review** | review requests naming you, and PRs you added with `:reviews owner/repo#123`, oldest request first |
| **Needs your team's review** | review requests that reached you through a team; the row says when others have reviewed it |
| **Local drafts, reviewed before they push** | your tasks' work, committed but not pushed yet ([below](#local-drafts)) |
| **Your drafts** | your draft PRs, whatever else is true of them |
| **Waiting for review or checks** | ready for review, waiting on reviewers or on CI |
| **Needs action** | your move: red CI, changes requested, a conflict with the base, or a review thread nobody has answered (the preview says which) |
| **Ready to merge** | approved and green, or already in the merge queue |
| **You reviewed, waiting on the author** | others' PRs you have posted on; folded until you open it |

`enter` on a section's header folds it or opens it, and `z` on any row folds the section it's in (or the PR stack, inside
one). What's folded is remembered. The list opens on its first PR. `h` brings back quiet PRs (no activity in
[`hideStaleDays`](../configuration.md)) and the ones you hid with `H`.

**Three layouts.** `v` cycles how the PRs are grouped. **By state** (the default) is the four sections above;
a stack whose PRs are in different states shows in each section it touches, so its bottom can be in Needs action while
its top is in Ready to merge. **Stacks** puts every PR of yours in one **Your pull requests** section, each stack drawn
whole, bottom first; each row's CI, review and feedback columns, and the preview, still say where it stands. Review
requests, local drafts and what you reviewed keep their sections either way, and the sort and `/` filter apply in both.
Remembered, and the header says which is on.

**By work**, the third `v`, puts every PR in the list under where it sits in the tracker's plan: its
**initiative**, then its **project**, then the **parent issue** of the issue it implements. That covers
review requests, your own PRs, local drafts and what you reviewed. A PR's issue comes from the link the tracker's
GitHub integration records, or else from an issue identifier in its branch or title (`eng-123-fix-it`,
`[ENG-123] Fix it`). An issue outside any project counts as its parent's project. A missing level is
named ("No initiative", "No project"), except a missing parent: those PRs sit straight under their
project, after its parent issues. PRs with no issue come last, under **Not linked to an issue**. Each
header folds (`enter` on it, or `z` from a PR under it), and what's folded is remembered. The links are
read when the layout opens and held for 15 minutes; `u` reads them again. Initiatives need a tracker
that has them (Linear); elsewhere there's one "No initiative" group.

**Sorting.** `,` (or `S`) opens the [sort bar](../README.md#sorting), which orders the rows *within* each section; the
sections themselves stay in place. `updated` is the PR's latest activity on GitHub (newest first when picked), `repo`
the repository then the number, and **each section its own** (the default) is requests by how long they've waited,
oldest first, and everything else by latest activity. A stack keeps its PRs together at its bottom PR's place.
Remembered, and the header says which is on. Within a section, a PR built on another of yours stacks
under it; a stack whose PRs are in different states shows in each section it touches.

**Every row** starts with the same three things, so you can tell at a glance whether there is anything new since colinear
last looked:

- a flag before the PR: `↻` the PR has been pushed since colinear's review of it (`r` reviews it again), `●` a
  review asked of you, `○` asked of a team you are on, `+` one you added, `-` hidden;
- `UPD`, when the PR last moved on GitHub (a push, a comment, a review) — what the `updated` sort orders by;
- `RAN`, when colinear last ran on it: `now` while a review runs, else the latest of its last review, a hand-off of
  the findings to the author, or a post; `—` when it never has.

The preview repeats both times, and says so when the PR has been pushed since the review.

A review asked of you previews the same way its [workspace](reviews.md#side-by-side) does, under who
asked and where colinear's review stands. It shows the author's description, colinear's findings, and,
[what to read in it](reviews.md#the-reading-order-and-groups): each tier with how much of it is read,
its groups and its hunks. Without a checkout the list comes from GitHub's diff, tiered by the
[classifier](reviews.md#the-classifier), which has usually read the PR before you get to it. You no longer have to open the workspace
to see what the PR is.

**Someone else's PR.** Its row shows who wrote it, how long ago you were asked, how many others have
already reviewed, and colinear's own review of it (`LOCAL`). On it:

| key | does |
|---|---|
| `enter` | its annotated diff; `esc` lands in its workspace, `esc` again back here |
| `p` | the post menu, right here: `p p` post the comments · `p a` approve · `p x` request changes · `p n` the note (in its workspace). The same menu as the [workspace](reviews.md)'s, and [`confirmMenuActions`](../configuration.md) makes each ask first |
| `m` | the merge menu: `m m` merge now · `m w` merge when ready |
| `w` | its [workspace](reviews.md): the note, chat, every review key |
| `d` | the review document |
| `r` | `r r` have colinear pre-review it · `r c` with a model and instructions · `r h` the hand-off history |
| `x` | cancel a review that is running |
| `H` | hide it until it has new activity (`h` shows hidden ones) |
| `o` | open it on GitHub |

**Your own PRs** are every PR you have open, in any repo your `gh` auth can see. Each row shows:

- the PR;
- who wrote it (`BY`): the colinear task that opened it, or else `claude` / `codex` when an agent
  session on this machine is behind it (see below);
- CI on its head commit;
- the review decision (approved, changes, in review, draft);
- a tally of its review feedback (`FEEDBACK`);
- colinear's own local review of it (`LOCAL`), the way [`:reviews`](reviews.md) shows it: a spinner
  while it runs, and after `r l` while its findings are with the agent (`with agent`). Then how it
  came out: `◆ reviewed` with its finding count (blockers and considerations; nits and praise are not counted), `✓ sent` with the comments handed over, `◆ clean`
  when there was nothing to act on, `✖ failed`, or `↑` once posted. The header counts the reviews
  still running, and the preview shows the latest step and who the findings are for.

### Local drafts

A colinear task under its [review before the push](reviews.md#your-tasks-reviewed-before-they-push)
has no PR yet, but it is listed in its own section as a local draft: `local → main` in the PR column (the base its PR
will open on), `unpushed` for its review, and in `LOCAL` where the cycle stands (`writing`, `reviewing r2`, `fixing
r1`, `publishing`). The header counts them. Its preview shows each round colinear's local review handed back and the
agent's answer. On a draft:

| key | does |
|---|---|
| `enter` | its diff in [`:diff`](diff.md), against its base, with the local review's findings beside it |
| `r h` | its hand-offs, round by round: exactly what the agent was handed and what it answered (the same history a PR's `r h` shows) |
| `M` · `s` · `x` | message its agent, its session menu, cancel it, as on the board |
| `t` | the task |

When the task opens its PR the draft leaves the list, and the PR's [`:reviews`](reviews.md) entry inherits its rounds,
so `r h` on the PR reads from the first round before the push to the last one after it.

**Where each piece of feedback stands.** Every review thread is in one of four states, read from
GitHub's own record:

| state | means |
|---|---|
| `●` open | nobody has answered it, and the code under it hasn't changed |
| `↺` outdated | the lines it's about changed after it was written, likely addressed by a later push. Worth a look |
| `↩` answered | you wrote the last comment in it |
| `✓` resolved | closed on GitHub |

The preview shows the PR's branch, review verdicts, every thread with its state, and the selected
thread's whole conversation.

**From here, on the task that opened the PR:**
- `M` messages its agent (for a PR with no colinear task, see *Talking to the session behind it* below), and `s` opens its session menu (`s s` attach, `s h` a shell, `s d` its diff), as on
  the board.
- `a` hands every open and outdated thread to that agent. It works through them, pushes to the same
  branch, and says which it changed and which it disagrees with. It doesn't reply on GitHub; you do.

**Review it, and send the review to the agent that wrote it.** `r l` runs colinear's local review
of the PR (the same review `:reviews` runs, and it shows up there). When the review finishes, the
findings it wants acted on go straight to the PR's author. A review colinear already made of the
PR's current head, and hasn't sent, goes as it is, with no second review. One already sent at this
head isn't sent again, because the agent hasn't pushed anything since; `r l` says so instead. Once the
PR moves on, `r l` reviews it afresh. The findings go to:

- for a PR a colinear task opened, that task's agent, as with `a`;
- otherwise, the Claude Code or Codex session behind it, resumed headless in the directory it ran
  in, with the findings as its next turn. It fixes and pushes, or says where it disagrees, and
  shows in [`:agents`](agents.md) while it works. Its answer is added to the review's activity.

Nothing reaches GitHub. If the session was active in the last ten minutes, the confirm warns you:
a session still open in a terminal and the same session resumed here would both write to one
conversation.

colinear finds that session by reading the transcripts under `~/.claude/projects` and
`~/.codex/sessions`, strongest tie first:

| tie | means |
|---|---|
| `named` | the PR's description names the session: a line mentioning a session, carrying its id, such as an `## Agent session` section with ``- Claude Code session: `<id>` `` |
| `linked` | Claude Code linked the PR to the session (its `pr-link` record). It writes one for a PR the session created and for one it only worked with, so among linked sessions one that also ran on the PR's branch wins |
| `branch` | the session ran on the PR's head branch, in the PR's repository |
| `mentions` | the transcript contains the PR's URL. Codex records no link of its own. Too weak a tie to send a review to, so it is never picked |

colinear's own review sessions are never picked. A review session is one a review recorded, one running as a review, or one that ran in a `review-<n>` checkout. It's never judged by its name: `r l` resumes the author's session under the PR's own name, and that session stays the author. The preview names the session `r l` would use, and
`e` steps through the others when there are several. Reading the transcripts makes the daemon's first
`:pulls` read take a few seconds longer. After that only changed transcripts are read again.

**On the PR itself.** Each of these is a `gh` call you confirm; no agent does them:

| key | what |
|---|---|
| `c` | reply to the selected thread, as you: write it, `ctrl-d` posts it under the thread |
| `m` | the **ship menu**: `m r` mark it ready for review · `m m` merge it now, with the first method the repo allows (squash, then merge commit, then rebase), saying if it isn't approved or CI isn't green · `m w` merge when ready (below), or turn it off. Each runs at once; `confirmMenuActions` makes them ask first |
| `m w` | **merge when ready**: GitHub merges it once it's approved and green, or adds it to the merge queue where the base branch has one. With a queue, no method is passed, since the queue sets its own. Without one, it uses the method `!` would. `w` again turns it off, and a PR already in the queue is left to GitHub. The decision column reads `auto` or `queued` while it's on. The same key does the same in [:reviews](reviews.md) |
| `enter` | **read its code**: opens the PR's annotated diff in its [workspace](reviews.md). If nothing has checked it out yet, colinear checks it out to read; no agent runs. From there every reading key works (`/`, `*`, comments); `esc` lands in the workspace, and `esc` again comes back |
| `o` | open it on GitHub · `t` the task |
| `z` | fold or open the PR stack the cursor is in; `enter` on a stack's header does the same. A PR whose base branch is another of your open PRs, in the same repo, is drawn under it as a [stack](reviews.md), bottom first, each PR's number stepped in a level deeper behind a `└` while the other columns stay put, at the bottom PR's place in the list. Folded, the header says how many have open feedback, failing CI or approval |

| key | what |
|---|---|
| `i` `k` / ↑ ↓ | move · in the threads, move between threads · `g`/`G` top and bottom |
| `l` / → | into the threads · `j` / ← back to the list |
| `r` | the review menu ([key menus](../README.md#key-menus)): `r l` review it locally, then send the findings to the agent that wrote it (it asks first only when that session was active in the last ten minutes, or with `confirmMenuActions`) · `r r` pre-review it in [:reviews](reviews.md), to edit and post on GitHub · `r h` what went to its author and what came back ([the history](reviews.md#what-went-to-its-author)) |
| `e` | which agent session gets them, when there are several |
| `/` | filter by repo, number, title, branch or task. It stays on when you open a PR and esc back (as in every view); esc clears it |
| `h` | show PRs quiet past [`hideStaleDays`](../configuration.md) (the `reviews` value), and others' PRs you hid with `H` |
| `u` | read your PRs again, the ones on screen first |

The list is read from GitHub only while `:pulls` is open: when it opens, every two minutes while it
stays open, and on `u`. Ninety open PRs cost dozens of GitHub API points a read, too much to spend
every minute for a view nobody is looking at.

**It opens on the last read, at once.** The daemon keeps the list it last read, on disk
(`myprs.json` in the state directory), so `:pulls` shows it immediately, even after a restart. The
header says how old it is (`read 12m ago`), and while a new read runs it says so in yellow, with how
far it has got. A whole read is a search of several pages, a few seconds each. So the read starts
with **the PRs on your screen**: one direct query, a second or two, which also drops any that merged
or closed since. The search then fills in the rest page by page, and each step reaches the view as
it lands. Anything still shown from the old read stays until the search confirms or replaces it.

## Talking to the session behind it

A PR no colinear task opened can still have an agent behind it: the Claude Code or Codex session
found the way `r l` finds it (the preview names it, and `e` picks another). `M` opens a
conversation with that session. Type a message and `ctrl+d` sends it. The session is resumed
headless in the directory it ran in, a spinner shows while it works, and its answer appears in
full beneath your message. Earlier messages stay in the conversation, kept with the PR across
restarts. `↑`/`↓`, or scrolling with a wheel or touchpad, move back through it while your message is one line; `pgup`/`pgdn` move a page. Turns take their place in line: a message sent while the
session is answering another (or working through a review from `r l`) goes next, never alongside.
Nothing reaches GitHub. Whatever the session does, it does with its own permissions, as when you
resume it yourself.

**`m r`, `m m` and `m w` show at once.** The row changes the moment GitHub confirms, and that PR is
read again first, so you don't wait on the whole list.
