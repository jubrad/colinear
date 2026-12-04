import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { describeClaude, describeCodex, listDir, newest, type DiskSession } from './disksessions.js';

const exec = promisify(execFile);

/**
 * How a session was tied to a PR, strongest first:
 * - `named`: the PR's description names it (an `## Agent session` line)
 * - `linked`: Claude Code linked the PR to the session (its `pr-link` entry) — written
 *   for a PR the session created, and for one it only worked with, so a long
 *   session can be linked to many
 * - `branch`: it ran on the PR's head branch, in the PR's repository
 * - `mentions`: its transcript contains the PR's URL — Codex records no link of its own
 */
export type PrSessionVia = 'named' | 'linked' | 'branch' | 'mentions';
const RANK: Record<PrSessionVia, number> = { named: 0, linked: 1, branch: 2, mentions: 3 };

/** A conversation behind a PR: enough to list it, resume it, and hand its transcript to an agent. */
export interface PrSession {
  runtime: DiskSession['runtime'];
  id: string;
  cwd: string;
  title: string;
  branch?: string;
  updatedAt: number;
  interactive: boolean;
  /** what colinear ran it for, when colinear did */
  label?: string;
  /**
   * One of colinear's own reviews of the PR: it read the code, it did not
   * write it, so nothing is ever handed to it. Decided by what the session
   * is — a review's record, or a review checkout — never by its label, which
   * a hand-off to the author shares (see isReviewSession).
   */
  review?: boolean;
  /** the transcript, on the daemon's disk */
  path: string;
  bytes: number;
  via: PrSessionVia;
}

/** What a PR is matched on. */
export interface PrRef {
  repository: string;
  number: number;
  headRefName?: string;
  /** the session ids its description names — sessionIdsInBody */
  sessionIds?: string[];
}

/** What one transcript says about PRs, read once per (mtime, size). */
interface Entry {
  desc: DiskSession;
  path: string;
  mtime: number;
  size: number;
  /** `owner/repo#123`, lowercased: Claude's pr-link entries */
  links: Set<string>;
  /** the same, from PR URLs anywhere in the transcript */
  mentions: Set<string>;
  /** every branch it ran on — a Claude session can switch partway */
  branches: Set<string>;
  /** `owner/repo`, lowercased, where the transcript says (Codex records its origin) */
  repo?: string;
}

/** How far back the index reads: transcripts are big, and an open PR's sessions are recent ones. */
const PER_RUNTIME = 500;
/** Branches too shared to say which work a session was on. */
const COMMON_BRANCHES = new Set(['main', 'master', 'develop', 'trunk', 'HEAD']);

/** `owner/repo`, lowercased, from any GitHub remote URL: ssh, https, with or without `.git`. */
export function repoFromUrl(url: string | undefined): string | undefined {
  const m = url?.trim().match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined;
}

/**
 * The session ids a PR's description names. The convention is an
 * `## Agent session` section with lines like
 * ``- Claude Code session: `<id>` `` — but any line mentioning a session and
 * carrying an id counts, so a hand-written note works too.
 */
export function sessionIdsInBody(body: string | undefined): string[] {
  if (!body) return [];
  const ids = new Set<string>();
  for (const line of body.split('\n')) {
    if (!/session/i.test(line)) continue;
    for (const m of line.matchAll(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi)) ids.add(m[1].toLowerCase());
  }
  return [...ids];
}

/** A review checkout colinear cut: `<repo>-worktrees/review-<n>`. A session that ran there read the PR, it did not write it. */
const REVIEW_CHECKOUT = /-worktrees\/review-\d+(\/|$)/;

const PR_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;

/** Read a whole transcript for what ties it to PRs. Exported for the check. */
export function scanTranscript(runtime: DiskSession['runtime'], text: string): Pick<Entry, 'links' | 'mentions' | 'branches' | 'repo'> {
  const links = new Set<string>();
  const mentions = new Set<string>();
  const branches = new Set<string>();
  let repo: string | undefined;
  if (runtime === 'claude') {
    for (const m of text.matchAll(/^.*"type":"pr-link".*$/gm)) {
      try {
        const d = JSON.parse(m[0]) as { prNumber?: number; prRepository?: string };
        if (d.prRepository && d.prNumber) links.add(`${d.prRepository}#${d.prNumber}`.toLowerCase());
      } catch {
        // a line cut mid-write: the next refresh reads it whole
      }
    }
    for (const m of text.matchAll(/"gitBranch":"([^"]+)"/g)) branches.add(m[1]);
  } else {
    // Codex keeps no PR link, only where it ran and what the transcript says
    const meta = text.match(/"type":"session_meta".*?"git":\{([^}]*)\}/);
    if (meta) {
      const branch = meta[1].match(/"branch":"([^"]+)"/)?.[1];
      if (branch) branches.add(branch);
      repo = repoFromUrl(meta[1].match(/"repository_url":"([^"]+)"/)?.[1]);
    }
    for (const m of text.matchAll(PR_URL)) mentions.add(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
  }
  return { links, mentions, branches, repo };
}

/**
 * Every recent Claude Code and Codex transcript, read whole for the PRs it
 * touched. Reading them is the expensive part — hundreds of megabytes — so a
 * transcript is read again only when it has changed, and all of it is async:
 * the daemon goes on answering while the first pass runs.
 */
export class PrSessionIndex {
  private entries = new Map<string, Entry>();
  /** a worktree's `owner/repo`, from its origin; undefined when it is gone */
  private cwdRepo = new Map<string, Promise<string | undefined>>();
  private inflight?: Promise<void>;

  constructor(private home = homedir()) {}

  private files(): Array<{ path: string; mtime: number; size: number; runtime: DiskSession['runtime'] }> {
    const out: Array<{ path: string; mtime: number; size: number; runtime: DiskSession['runtime'] }> = [];
    const claudeRoot = join(this.home, '.claude', 'projects');
    if (existsSync(claudeRoot)) {
      const files = listDir(claudeRoot, true).flatMap((dir) => listDir(dir, false).filter((f) => f.endsWith('.jsonl')));
      for (const f of newest(files, PER_RUNTIME)) out.push({ ...f, runtime: 'claude' });
    }
    const codexRoot = join(this.home, '.codex', 'sessions');
    if (existsSync(codexRoot)) {
      const days = listDir(codexRoot, true).flatMap((y) => listDir(y, true).flatMap((m) => listDir(m, true)));
      const files = days.flatMap((d) => listDir(d, false).filter((f) => f.endsWith('.jsonl')));
      for (const f of newest(files, PER_RUNTIME)) out.push({ ...f, runtime: 'codex' });
    }
    return out;
  }

  /** Bring the index up to date with the disk. Concurrent callers share one pass. */
  refresh(): Promise<void> {
    if (!this.inflight) this.inflight = this.pass().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private async pass(): Promise<void> {
    const seen = new Set<string>();
    for (const f of this.files()) {
      seen.add(f.path);
      const had = this.entries.get(f.path);
      if (had && had.mtime === f.mtime && had.size === f.size) continue;
      const desc = f.runtime === 'claude' ? describeClaude(f.path, f.mtime, f.size) : describeCodex(f.path, f.mtime, f.size);
      if (!desc) continue;
      let text: string;
      try {
        text = await readFile(f.path, 'utf8');
      } catch {
        continue;
      }
      this.entries.set(f.path, { desc, path: f.path, mtime: f.mtime, size: f.size, ...scanTranscript(f.runtime, text) });
    }
    for (const path of this.entries.keys()) if (!seen.has(path)) this.entries.delete(path);
  }

  private repoOf(cwd: string): Promise<string | undefined> {
    let p = this.cwdRepo.get(cwd);
    if (!p) {
      p = existsSync(cwd)
        ? exec('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], { timeout: 5000 })
            .then(({ stdout }) => repoFromUrl(stdout))
            .catch(() => undefined)
        : Promise.resolve(undefined);
      this.cwdRepo.set(cwd, p);
    }
    return p;
  }

  /** Is this session's working directory in that repository? From its origin, or — the worktree long gone — its path. */
  private async inRepo(e: Entry, repository: string): Promise<boolean> {
    const want = repository.toLowerCase();
    if (e.repo) return e.repo === want;
    const origin = await this.repoOf(e.desc.cwd);
    if (origin) return origin === want;
    const name = want.split('/')[1];
    return e.desc.cwd
      .toLowerCase()
      .split('/')
      .some((seg) => seg === name || seg === `${name}-worktrees` || seg.startsWith(`${name}-`));
  }

  /** A transcript by session id, even one older than the index reads: Claude names files by id, Codex puts it in the name. */
  private byId(id: string): Entry | undefined {
    for (const e of this.entries.values()) if (e.desc.id.toLowerCase() === id) return e;
    const claudeRoot = join(this.home, '.claude', 'projects');
    for (const dir of listDir(claudeRoot, true)) {
      const path = join(dir, `${id}.jsonl`);
      const [f] = newest([path], 1);
      const desc = f && describeClaude(f.path, f.mtime, f.size);
      if (desc) return { desc, path: f.path, mtime: f.mtime, size: f.size, links: new Set(), mentions: new Set(), branches: new Set() };
    }
    const codexRoot = join(this.home, '.codex', 'sessions');
    const days = listDir(codexRoot, true).flatMap((y) => listDir(y, true).flatMap((m) => listDir(m, true)));
    for (const d of days) {
      const hit = listDir(d, false).find((p) => basename(p).toLowerCase().includes(id));
      const [f] = hit ? newest([hit], 1) : [];
      const desc = f && describeCodex(f.path, f.mtime, f.size);
      if (desc) return { desc, path: f.path, mtime: f.mtime, size: f.size, links: new Set(), mentions: new Set(), branches: new Set() };
    }
    return undefined;
  }

  /** The sessions behind one PR, strongest tie first, then newest. */
  async sessionsFor(pr: PrRef, label?: (id: string) => string | undefined, isReview?: (id: string) => boolean): Promise<PrSession[]> {
    const key = `${pr.repository}#${pr.number}`.toLowerCase();
    const found = new Map<string, { e: Entry; via: PrSessionVia }>();
    const add = (e: Entry, via: PrSessionVia) => {
      const k = `${e.desc.runtime}:${e.desc.id}`;
      const had = found.get(k);
      if (!had || RANK[via] < RANK[had.via]) found.set(k, { e, via });
    };
    for (const id of pr.sessionIds ?? []) {
      const e = this.byId(id);
      if (e) add(e, 'named');
    }
    const head = pr.headRefName && !COMMON_BRANCHES.has(pr.headRefName) ? pr.headRefName : undefined;
    /** ran on the PR's branch: among sessions tied the same way, the one that worked on it beats one that only looked */
    const branched = new Set<Entry>();
    for (const e of this.entries.values()) {
      const onBranch = Boolean(head && e.branches.has(head) && (await this.inRepo(e, pr.repository)));
      if (onBranch) branched.add(e);
      if (e.links.has(key)) add(e, 'linked');
      else if (onBranch) add(e, 'branch');
      else if (e.mentions.has(key)) add(e, 'mentions');
    }
    return [...found.values()]
      .sort(
        (a, b) =>
          RANK[a.via] - RANK[b.via] ||
          Number(branched.has(b.e)) - Number(branched.has(a.e)) ||
          b.e.desc.updatedAt - a.e.desc.updatedAt,
      )
      .map(({ e, via }) => ({
        runtime: e.desc.runtime,
        id: e.desc.id,
        cwd: e.desc.cwd,
        title: e.desc.title,
        branch: e.desc.branch,
        updatedAt: e.desc.updatedAt,
        interactive: e.desc.interactive,
        label: label?.(e.desc.id),
        review: isReview?.(e.desc.id) || REVIEW_CHECKOUT.test(e.desc.cwd) || undefined,
        path: e.path,
        bytes: e.size,
        via,
      }));
  }
}
