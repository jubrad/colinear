/**
 * `excludeRepos`: repositories a context leaves out of its PR lists — :pulls,
 * the review requests it polls, and :todo. A pattern is `owner/repo`,
 * `owner/*` (everything an owner has), or a bare `repo` (that name under any
 * owner). Case is ignored, as GitHub ignores it.
 */
export function repoExcluded(patterns: readonly string[] | undefined, repository: string): boolean {
  if (!patterns?.length) return false;
  const repo = repository.toLowerCase();
  const [owner, name] = repo.split('/');
  return patterns.some((raw) => {
    const p = raw.trim().toLowerCase();
    if (!p) return false;
    if (!p.includes('/')) return p === name;
    if (p.endsWith('/*')) return p.slice(0, -2) === owner;
    return p === repo;
  });
}

/** the config value, kept only if it is a list of strings */
export function normalizeExcludeRepos(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : [];
}
