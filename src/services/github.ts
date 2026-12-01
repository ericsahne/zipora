import { EngineError, type GitHubClient } from '../engine';
import type { Branch, Repo } from '../types';

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const enc = encodeURIComponent;

export function parseRepo(raw: unknown): Repo | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof r.id !== 'number') return null;
  // GitHub always sends full_name ("owner/name"); use it when the owner object or name is missing instead of dropping the repository.
  const full = typeof r.full_name === 'string' && r.full_name.includes('/') ? r.full_name : undefined;
  const ownerLogin = (r.owner as Record<string, unknown> | null | undefined)?.login;
  const owner = typeof ownerLogin === 'string' ? ownerLogin : full?.split('/')[0];
  const name = typeof r.name === 'string' ? r.name : full?.split('/').slice(1).join('/');
  if (!owner || !name) return null;
  const perms = r.permissions as Record<string, unknown> | undefined;
  return {
    id: r.id, name, owner,
    fullName: full ?? `${owner}/${name}`,
    private: r.private === true,
    description: typeof r.description === 'string' ? r.description : null,
    defaultBranch: str(r.default_branch, 'main'),
    htmlUrl: str(r.html_url),
    canPush: perms ? perms.push === true || perms.admin === true : true, // unknown → allow; GitHub will enforce
    archived: r.archived === true,
    fork: r.fork === true,
    updatedAt: str(r.pushed_at) || str(r.updated_at),
  };
}

const unexpected = () => new EngineError('GITHUB_API', 'GitHub returned an unexpected response.', { hint: 'Try again in a moment.' });

/** The one repository-list request: used by the list and by the diagnostics probe so they can never differ. */
export const repoListPath = (page: number): string => `/user/repos?visibility=all&affiliation=owner,collaborator,organization_member&per_page=100&page=${page}`;

/**
 * Pages through the user's repositories (owner, collaborator, organisation member; all visibilities).
 * The query is exactly the one the diagnostics use (proven against GitHub); newest-first ordering is done here, not via `sort=`.
 * Only an EMPTY page ends the list: GitHub may return a short page while more remain. Items that cannot be read are counted
 * in `skipped` (never silently dropped), and a response whose items are all unreadable is an error, not an empty list.
 */
export async function listRepositories(client: GitHubClient, opts: { maxPages?: number; signal?: AbortSignal } = {}): Promise<{ repos: Repo[]; truncated: boolean; skipped: number }> {
  const max = opts.maxPages ?? 10;
  const repos: Repo[] = [];
  let skipped = 0;
  const done = (truncated: boolean) => {
    if (repos.length === 0 && skipped > 0) {
      throw new EngineError('GITHUB_API', `GitHub returned ${skipped} repositories that could not be read.`, { hint: 'Use "Not seeing your repositories?" to run diagnostics and report the result.' });
    }
    repos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); // newest first (ISO timestamps sort lexicographically)
    return { repos, truncated, skipped };
  };
  for (let page = 1; page <= max; page++) {
    const raw = await client.request<unknown>('GET', repoListPath(page), { signal: opts.signal });
    if (!Array.isArray(raw)) throw unexpected();
    if (raw.length === 0) return done(false);
    for (const x of raw) { const r = parseRepo(x); if (r) repos.push(r); else skipped++; }
  }
  return done(true);
}

export async function listBranches(client: GitHubClient, owner: string, repo: string, signal?: AbortSignal): Promise<Branch[]> {
  const out: Branch[] = [];
  for (let page = 1; page <= 5; page++) {
    const raw = await client.request<unknown>('GET', `/repos/${enc(owner)}/${enc(repo)}/branches?per_page=100&page=${page}`, { signal });
    if (!Array.isArray(raw)) throw unexpected();
    for (const b of raw as Array<Record<string, unknown>>) {
      if (typeof b?.name === 'string') out.push({ name: b.name, sha: str((b.commit as Record<string, unknown> | undefined)?.sha), protected: b.protected === true });
    }
    if (raw.length < 100) break;
  }
  return out;
}

export async function listOrgs(client: GitHubClient, signal?: AbortSignal): Promise<string[]> {
  const raw = await client.request<unknown>('GET', '/user/orgs?per_page=100', { signal });
  if (!Array.isArray(raw)) throw unexpected();
  return (raw as Array<Record<string, unknown>>).map((o) => o.login).filter((l): l is string => typeof l === 'string').sort((a, b) => a.localeCompare(b));
}

export interface NewRepo { org?: string; name: string; description: string; private: boolean }

/** Creates the repository with an initial commit (auto_init) so it has a branch to deploy to. */
export async function createRepository(client: GitHubClient, input: NewRepo): Promise<Repo> {
  const path = input.org ? `/orgs/${enc(input.org)}/repos` : '/user/repos';
  const raw = await client.request<unknown>('POST', path, { body: { name: input.name, description: input.description || undefined, private: input.private, auto_init: true } });
  const repo = parseRepo(raw);
  if (!repo) throw unexpected();
  return repo;
}

/** Creates `name` pointing at the current tip of `from`. */
export async function createBranch(client: GitHubClient, owner: string, repo: string, name: string, from: string): Promise<void> {
  const head = await client.getBranch(owner, repo, from);
  await client.createRef(owner, repo, name, head.commitSha);
}

export function validateRepoName(name: string): string | null {
  if (!name) return 'Enter a repository name.';
  if (name.length > 100) return 'Use 100 characters or fewer.';
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return 'Use only letters, numbers, ".", "-" and "_".';
  if (name === '.' || name === '..' || name.endsWith('.git')) return 'That name is reserved.';
  return null;
}

export function validateBranchName(name: string, existing: readonly string[]): string | null {
  if (!name) return 'Enter a branch name.';
  if (name.length > 200) return 'Use 200 characters or fewer.';
  if (/[\s~^:?*[\\\u0000-\u001f\u007f]/.test(name) || name.includes('..') || name.includes('@{') || name.includes('//')) return 'This name contains characters Git does not allow.';
  if (name.startsWith('/') || name.endsWith('/') || name.startsWith('-') || name.endsWith('.') || name.endsWith('.lock')) return 'This is not a valid branch name.';
  if (existing.includes(name)) return 'A branch with this name already exists.';
  return null;
}
