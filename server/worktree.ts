// Git worktrees (stage 4): a second checkout of a repository on another branch, opened as a workspace of its own and
// shown under the repository's workspace in the view. Pure rules (parsing git's answers, names, paths, grouping) and
// the few git commands, run with an argument list (never a shell) through a runner the caller gives, so tests can
// pass a made-up git or the real one in a throwaway folder. A remove never deletes the branch.
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

/** Runs git with these arguments in `cwd`; resolves to its exit code and output. */
/** The two questions before a forced remove; both must be yes (the CLI and the view ask the same). */
export const FORCE_QUESTIONS = (path: string) => [
  `${path} has changes that are not committed. Remove it anyway?`,
  'Those changes are deleted for good, they cannot be brought back. Remove it?',
];

export type GitRun = (args: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

/** The real git, with a time limit, never through a shell; prompts off (a credential helper must not wait for input). */
export const realGit: GitRun = async (args, cwd) => {
  try {
    const p = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }, windowsHide: true });
    const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 20_000);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(t);
    return { code, out, err };
  } catch (e) { return { code: 127, out: '', err: (e as Error).message.includes('ENOENT') ? 'git is not installed' : (e as Error).message }; }
};

export interface WorktreeInfo {
  path: string;
  /** The branch checked out (refs/heads/ dropped), null when detached. */
  branch: string | null;
  head: string | null;
  bare: boolean; detached: boolean; locked: boolean; prunable: boolean;
  /** The repository's own checkout (the first one git lists), not a linked worktree. */
  main: boolean;
}

/** `git worktree list --porcelain`: one block per worktree, the main checkout first. */
export function parseWorktrees(text: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  for (const block of text.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n').filter(Boolean);
    const path = lines.find((l) => l.startsWith('worktree '))?.slice(9);
    if (!path) continue;
    const branch = lines.find((l) => l.startsWith('branch '))?.slice(7) ?? null;
    out.push({
      path, branch: branch ? branch.replace(/^refs\/heads\//, '') : null, head: lines.find((l) => l.startsWith('HEAD '))?.slice(5) ?? null,
      bare: lines.includes('bare'), detached: lines.includes('detached'), locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
      prunable: lines.some((l) => l === 'prunable' || l.startsWith('prunable ')), main: out.length === 0,
    });
  }
  return out;
}

/** A branch name ShiftBoss accepts (git checks it again): letters, digits, / . _ -, no `..`, no leading - or /. */
export function branchProblem(b: string): string | null {
  if (!b || b.length > 200) return 'a branch name is 1 to 200 characters';
  if (!/^[A-Za-z0-9][A-Za-z0-9/._-]*$/.test(b) || b.includes('..') || b.includes('//') || b.endsWith('/') || b.endsWith('.lock') || b.endsWith('.')) return `${b.slice(0, 60)} is not a branch name git takes`;
  return null;
}

/** The folder name for a branch: feature/login-form becomes feature-login-form. */
export function branchSlug(b: string): string {
  return b.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'worktree';
}

/** A new branch's name when none is given: worktree-<4 letters>, not one of `taken`. */
export function newBranchName(taken: Set<string>, rnd: () => number = Math.random): string {
  for (let i = 0; i < 50; i++) {
    const n = 'worktree-' + Array.from({ length: 4 }, () => 'abcdefghjkmnpqrstuvwxyz'[Math.floor(rnd() * 23)]).join('');
    if (!taken.has(n)) return n;
  }
  return 'worktree-' + Date.now().toString(36);
}

/** Where a new worktree goes by default: <worktrees folder>/<repository's folder name>/<branch slug>. */
export function defaultWorktreePath(worktreesDir: string, repoRoot: string, branch: string): string {
  return join(worktreesDir, basename(repoRoot) || 'repo', branchSlug(branch));
}

const norm = (p: string) => { const r = resolve(p).replace(/[\\/]+$/, ''); try { return realpathSync(r); } catch { return r; } };
export const samePath = (a: string, b: string) => norm(a) === norm(b);

/** The repository a folder is in: its checkout's top, and the main checkout's top (the same unless it is a linked worktree). */
export async function repoOf(git: GitRun, cwd: string): Promise<{ top: string; mainRoot: string; linked: boolean }> {
  const r = await git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], cwd);
  if (r.code !== 0) throw new Error(/not a git repository/i.test(r.err) ? `${cwd} is not in a git repository` : gitSays(r.err));
  const [top, common] = r.out.trim().split('\n');
  // The common folder is <main checkout>/.git for a normal repository (a bare one has no checkout of its own).
  const mainRoot = basename(common) === '.git' ? dirname(common) : top;
  return { top, mainRoot, linked: !samePath(top, mainRoot) };
}

/** git's own words, one line, without its "fatal: " head. */
export function gitSays(err: string): string {
  return (err.split('\n').map((l) => l.trim()).filter(Boolean).find((l) => /^(fatal|error):/.test(l)) ?? err.trim().split('\n')[0] ?? 'git failed').replace(/^(fatal|error):\s*/, '').slice(0, 300);
}

export async function listWorktrees(git: GitRun, cwd: string): Promise<{ repo: string; worktrees: WorktreeInfo[] }> {
  const { mainRoot } = await repoOf(git, cwd);
  const r = await git(['worktree', 'list', '--porcelain'], mainRoot);
  if (r.code !== 0) throw new Error(gitSays(r.err));
  return { repo: mainRoot, worktrees: parseWorktrees(r.out) };
}

/**
 * `git worktree add`: a local branch that exists is checked out; else a new one is made from `base` (default HEAD).
 * The folder must not exist yet. Returns the new worktree.
 */
export async function createWorktree(git: GitRun, o: { cwd: string; branch?: string; base?: string; path?: string; worktreesDir: string }): Promise<{ repo: string; path: string; branch: string; created: boolean }> {
  const { mainRoot } = await repoOf(git, o.cwd);
  const have = (await listWorktrees(git, mainRoot)).worktrees;
  const branches = (await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], mainRoot)).out.split('\n').map((x) => x.trim()).filter(Boolean);
  const branch = o.branch ?? newBranchName(new Set(branches));
  const bad = branchProblem(branch);
  if (bad) throw new Error(bad);
  if (o.base !== undefined && (branchProblem(o.base) && !/^[0-9a-f]{7,40}$/i.test(o.base))) throw new Error(`${o.base.slice(0, 60)} is not a branch or commit`);
  if (have.some((w) => w.branch === branch)) throw new Error(`${branch} is checked out already, at ${have.find((w) => w.branch === branch)!.path}: open it instead (shiftboss worktree open --branch ${branch})`);
  const path = o.path ? resolve(o.cwd, o.path) : defaultWorktreePath(o.worktreesDir, mainRoot, branch);
  if (!isAbsolute(path)) throw new Error('the path must be a full path');
  if (existsSync(path)) throw new Error(`${path} exists already; pick another --path`);
  const exists = branches.includes(branch);
  const args = exists ? ['worktree', 'add', '--', path, branch] : ['worktree', 'add', '-b', branch, '--', path, ...(o.base ? [o.base] : [])];
  const r = await git(args, mainRoot);
  if (r.code !== 0) throw new Error(gitSays(r.err));
  return { repo: mainRoot, path, branch, created: !exists };
}

/** The worktree for a branch or a path, of the repository `cwd` is in. */
export async function findWorktree(git: GitRun, cwd: string, by: { branch?: string; path?: string }): Promise<{ repo: string; wt: WorktreeInfo }> {
  const { repo, worktrees } = await listWorktrees(git, cwd);
  const wt = by.path ? worktrees.find((w) => samePath(w.path, resolve(cwd, by.path!))) : worktrees.find((w) => w.branch === by.branch);
  if (!wt) throw new Error(by.path ? `${by.path} is not a worktree of ${repo}` : `no worktree has ${by.branch} checked out (shiftboss worktree create --branch ${by.branch} makes one)`);
  return { repo, wt };
}

/**
 * `git worktree remove`: only a linked worktree, never the repository's own checkout, and never its branch. Without
 * `force` git refuses a worktree with changes not committed (the answer says so: code 'dirty').
 */
export async function removeWorktree(git: GitRun, path: string, force: boolean): Promise<void> {
  const { mainRoot, linked } = await repoOf(git, path);
  if (!linked) throw Object.assign(new Error(`${path} is the repository's own checkout, not a worktree: it is never removed`), { code: 'main' });
  const r = await git(['worktree', 'remove', ...(force ? ['--force'] : []), '--', path], mainRoot);
  if (r.code !== 0) {
    const says = gitSays(r.err);
    throw Object.assign(new Error(says), { code: /modified or untracked|contains (modified|untracked)|use --force/i.test(r.err) ? 'dirty' : /locked/i.test(r.err) ? 'locked' : 'git' });
  }
}

/**
 * Which workspace each worktree workspace goes under in the view: the one whose folder is its repository's own
 * checkout. `info` is what git said about each folder (`repoOf`), by folder; unknown or not a repository: no parent.
 * Returns the parent's id by the child's id.
 */
export function worktreeParents(spaces: { id: string; folder: string }[], info: Map<string, { mainRoot: string; linked: boolean } | null>): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of spaces) {
    const i = info.get(s.folder);
    if (!i?.linked) continue;
    const parent = spaces.find((p) => p.id !== s.id && p.folder && samePath(p.folder, i.mainRoot));
    if (parent) out.set(s.id, parent.id);
  }
  return out;
}

/** The workspaces in the order the view lists them: each followed by the worktrees grouped under it. */
export function groupedOrder<T extends { id: string }>(rows: T[], parents: Map<string, string>): (T & { child?: true })[] {
  const ids = new Set(rows.map((r) => r.id));
  const out: (T & { child?: true })[] = [];
  for (const r of rows) {
    const p = parents.get(r.id);
    if (p && ids.has(p)) continue; // listed under its parent
    out.push(r);
    for (const c of rows) if (parents.get(c.id) === r.id) out.push({ ...c, child: true });
  }
  return out;
}
