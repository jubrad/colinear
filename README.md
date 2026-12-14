# colinear

A k9s-style terminal UI that runs Claude Code agents against your issue tracker. Pick issues, dispatch an agent per issue into its own git worktree, and watch a live board of what they're doing — questions answered inline, draft PRs, CI, review state, cost.

It runs on **Claude subscription auth** (the logged-in `claude` CLI), works on **Linear** today behind a provider interface, and never touches your working copy: agents get worktrees, and they only ever open draft PRs.

📖 **[Read the docs](https://jubrad.github.io/colinear/)** · 🚀 **[Getting started](https://jubrad.github.io/colinear/docs/getting-started/)**

*Disclaimer: This is an app I find productive and have developed almost blindly with claude. I've done typescript development, but this is far out of my expertise and the code could very well be vibe-coded trash. I don't really care. The goal is to get something out that is productive. I'm also adding features and fixes to it regularly.. while  I am putting thought into preventing backwards compatible issues I have no guarantees. Use at your own risk, at this point in time I'm not accepting contributions from the general public, but feel free to open an issue.*


![The board: seven columns of dispatched agents, with the selected task's subtasks and live activity in the pane below](docs/images/board.png)

Every task is also a searchable, sortable table — same data, same keys, `t` in `:agents`:

![The task table: one row per task with status, repo, PR, CI, elapsed time and tokens](docs/images/tasks.png)

*Both frames are `coli demo` — a fabricated board you can run yourself in thirty seconds.*

## Try it in thirty seconds

```bash
git clone https://github.com/jubrad/colinear && cd colinear
npm install && npm link
coli demo                        # a populated board — no account, no agents, nothing billed
```

## Quick start

```bash
git clone https://github.com/jubrad/colinear && cd colinear
npm install && npm link          # builds dist, puts `coli` on PATH
coli init                        # pick `sqlite` to try it with no account, or `linear` for the real thing
npm run doctor                   # claude CLI, gh auth, key, repos
coli                             # `?` for help, `:` to jump between views
```

Requirements: the `claude` CLI logged in (leave `ANTHROPIC_API_KEY` unset) and `gh` authenticated. A Linear API key too, unless you start with the built-in local tracker.

## What it does

- **Dispatch** — an agent per issue, in a worktree cut from your repo. Triage picks the repo and scopes the work, the work pass implements it and opens a **draft** PR. Agents never mark a PR ready; that's your keypress.
- **Watch** — a kanban board and a table view of every task: live duration, tokens, cost, subtask progress, CI and review state, blocked-by chains. `:agents` (or `\` for a rail beside every view) lists every agent and task by whose move it is: asking you a question, stopped on a step only you can take, working, waiting on someone else, just done.
- **Steer** — answer an agent's questions in a form, message a running agent without attaching, attach to its session and hand it back, cancel, resume, rebase.
- **Review** — PRs awaiting your review get an assisted pre-review, written alongside what other reviewers already said, which you edit and post deterministically, never by an agent. Your own tasks' work is reviewed locally before it's pushed, and the findings go back to the agent that wrote it.
- **Your PRs** — `:pulls` is the PR inbox, in foldable sections: reviews asked of you and of your team, your tasks' local drafts, then your own PRs as drafts, waiting, needing action, or ready to merge. It lists every PR you have open, with its CI, its reviewers' feedback and whether that feedback is still open, ties each to the task or session that wrote it, and lets you reply, mark ready, merge, or merge when ready.
- **Ask** — `@` opens a chat with an agent that can run colinear ("add every PR in this stack to reviews and start a local review on each"). It can post, approve or merge through the same `p` and `m` menus you use, and it asks for your `y` first unless you tell it not to. `:sessions` lists every Claude Code and Codex conversation on the machine, and `enter` resumes one.
- **Plan** — a read-only planning chat that drafts sub-issues for you to approve.
- **Prioritize** — `:todo` pulls reviews, waiting agents, your issues, milestones and projects into one list, ranked by an agent against a policy you can rewrite: reviews within a working day, deadlines, then priority.
- **Jobs** — `:jobs` runs work you ask for directly, by hand or on a cron schedule: "review the dependabot PRs and approve the clean ones", "summarise my week on GitHub". Each job's permissions are its own — which colinear actions it may take, whether your MCP servers come with it — and every run leaves a report.
- **Theme** — `:theme` tries each colour theme live as you move: Catppuccin, Dracula, Nord, Gruvbox, Tokyo Night, Solarized, or `terminal` for your terminal's own palette.

## Documentation

**[jubrad.github.io/colinear](https://jubrad.github.io/colinear/)** — every page below, with search and navigation.

| | |
|---|---|
| [Getting started](docs/getting-started.md) | install, configure, first dispatch |
| [Security & blast radius](docs/security.md) | what it can touch, what it can't, where your data goes |
| [Demo mode](docs/demo.md) | `coli demo` — see it working before configuring anything |
| [How dispatch works](docs/dispatch.md) | triage → work → checks, messaging agents, sessions |
| [Configuration](docs/configuration.md) | every option, with defaults |
| [Remote daemon](docs/remote.md) · [Docker](docs/docker.md) | run the daemon on a VM or in a container *(work in progress)* |
| [CLI](docs/cli.md) | `coli`, `init`, `daemon`, `gc`, `contexts` |
| [Views](docs/README.md#views) | one page per view — `:board`, `:issues`, `:reviews`, … |
| [Architecture](DESIGN.md) | how it works inside, and the gotchas |

## Status

Used daily by its author against a real Linear workspace; APIs and keybindings still move. Two issue providers today: **Linear**, and a **local sqlite tracker** for trying it without an account — [the interface and its capability flags](docs/configuration.md#issue-providers) are what a third one plugs into.

MIT licensed.
