# `:prs` — your open PRs, and the feedback on them

Aliases: `mine`, `my`, `pulls`. No argument. Every PR you have open, in any repo your `gh` auth can
see, newest activity first. Each row shows:

- the PR;
- the colinear task that opened it (`TASK`);
- CI on its head commit;
- the review decision (approved, changes, in review, draft);
- a tally of its review feedback (`FEEDBACK`).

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
- `M` messages its agent, and `s` attaches to its session (`S` opens a shell, `v` its diff), as on
  the board.
- `a` hands every open and outdated thread to that agent. It works through them, pushes to the same
  branch, and says which it changed and which it disagrees with. It doesn't reply on GitHub; you do.

**On the PR itself.** Each of these is a `gh` call you confirm; no agent does them:

| key | what |
|---|---|
| `c` | reply to the selected thread, as you: write it, `ctrl-d` posts it under the thread |
| `d` | mark the PR ready for review (asks first) |
| `!` | merge it, with the first method the repo allows: squash, then merge commit, then rebase. It asks first and says if it isn't approved or CI isn't green |
| `w` | **merge when ready**: GitHub merges it once it's approved and green, or adds it to the merge queue where the base branch has one. With a queue, no method is passed, since the queue sets its own. Without one, it uses the method `!` would. It asks first, `w` again turns it off, and a PR already in the queue is left to GitHub. The decision column reads `auto` or `queued` while it's on. The same key does the same in [:reviews](reviews.md) |
| `o` | open it on GitHub · `t` the task |
| `z` | fold or open the PR stack the cursor is in; `enter` on a stack's header does the same. A PR whose base branch is another of your open PRs, in the same repo, is drawn under it as a [stack](reviews.md), bottom first, `└` a level deeper per PR, at the bottom PR's place in the list. Folded, the header says how many have open feedback, failing CI or approval |

| key | what |
|---|---|
| `i` `k` / ↑ ↓ | move · in the threads, move between threads · `g`/`G` top and bottom |
| `l` / → | into the threads · `j` / ← back to the list |
| `/` | filter by repo, number, title, branch or task |
| `h` | show PRs quiet past [`hideStaleDays`](../configuration.md) (the `reviews` value) |
| `u` | read your PRs again |

The list is read from GitHub only while `:prs` is open: when it opens, every two minutes while it
stays open, and on `u`. Ninety open PRs cost dozens of GitHub API points a read, too much to spend
every minute for a view nobody is looking at.
