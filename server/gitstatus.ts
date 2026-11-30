// Stage 6: the git row under each workspace in the full-screen view: the branch, how far it is ahead of and behind its
// upstream, and how many files changed. The server reads `git status --porcelain=v2 --branch` for the folders a view
// asked about (at most every 1.5 s each, a few at a time) through a GitRun (server/worktree.ts: an argument list,
// never a shell); the view asks `GET /api/git/status`, and the snapshot carries what is known. Pure parser plus the
// small watcher; `test/stage6.test.ts`.
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { GitRun } from './worktree';

export interface GitState {
  /** The branch checked out; null when detached (then `head` is the short commit). */
  branch: string | null;
  head: string | null;
  /** Commits ahead of and behind its upstream; null when it has none. */
  ahead: number | null;
  behind: number | null;
  /** Files changed (staged, not staged, in conflict), and files git does not know yet. */
  changed: number;
  untracked: number;
}

/** How often a folder is read again while a view asks about it; how long it is read after the last ask. */
export const GIT_EVERY_MS = 1500;
export const GIT_INTEREST_MS = 30_000;
/** At most this many folders per ask, and this many git processes at once. */
export const GIT_MAX_FOLDERS = 32;
const GIT_PARALLEL = 4;

/**
 * The arguments for one read. fsmonitor and untracked-cache are off: a repository's own config could otherwise name a
 * program that `git status` runs (core.fsmonitor), and a view looking at a folder must never run one.
 */
export const GIT_STATUS_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z'];

/** `git status --porcelain=v2 --branch -z` read. Pure; anything it does not know is skipped. */
export function parseGitStatus(text: string): GitState {
  const s: GitState = { branch: null, head: null, ahead: null, behind: null, changed: 0, untracked: 0 };
  const parts = text.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const l = parts[i];
    if (l.startsWith('# branch.oid ')) { const o = l.slice(13).trim(); s.head = o === '(initial)' ? null : o.slice(0, 7); }
    else if (l.startsWith('# branch.head ')) { const h = l.slice(14).trim(); s.branch = h === '(detached)' ? null : h.slice(0, 200); }
    else if (l.startsWith('# branch.ab ')) { const m = /^\+(\d+) -(\d+)$/.exec(l.slice(12).trim()); if (m) { s.ahead = Number(m[1]); s.behind = Number(m[2]); } }
    else if (l.startsWith('1 ') || l.startsWith('u ')) s.changed++;
    else if (l.startsWith('2 ')) { s.changed++; i++; } // a rename: the old path follows as its own field
    else if (l.startsWith('? ')) s.untracked++;
  }
  return s;
}

/** A folder a view may ask about: absolute, a folder that exists, one line. */
export function gitFolderOk(f: unknown): f is string {
  if (typeof f !== 'string' || !f || f.length > 4096 || /[\u0000-\u001f]/.test(f) || !isAbsolute(f)) return false;
  try { return statSync(f).isDirectory(); } catch { return false; }
}

/** The folders asked about, read again every GIT_EVERY_MS while asked about within GIT_INTEREST_MS. */
export class GitWatch {
  private known = new Map<string, { state: GitState | null; at: number }>();
  private asked = new Map<string, number>();
  private busy = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private git: GitRun, private now: () => number = Date.now) {}

  /** What is known of these folders now; they are read from now on, the ones never read before right away. */
  async ask(folders: string[], waitMs = 1500): Promise<Record<string, GitState | null>> {
    const list = [...new Set(folders.filter(gitFolderOk))].slice(0, GIT_MAX_FOLDERS);
    const t = this.now();
    for (const f of list) this.asked.set(f, t);
    this.start();
    const fresh = list.filter((f) => !this.known.has(f));
    if (fresh.length) await Promise.race([Promise.all(fresh.map((f) => this.read(f))), Bun.sleep(waitMs)]);
    return Object.fromEntries(list.map((f) => [f, this.known.get(f)?.state ?? null]));
  }

  /** Everything known of the folders still asked about (the snapshot's `git`). */
  snapshot(): Record<string, GitState> {
    const out: Record<string, GitState> = {};
    for (const [f, k] of this.known) if (k.state && this.asked.has(f)) out[f] = k.state;
    return out;
  }

  /** One round: drop folders nobody asked about lately, read the ones due, a few at a time. */
  async tick(): Promise<void> {
    const t = this.now();
    for (const [f, at] of this.asked) if (t - at > GIT_INTEREST_MS) { this.asked.delete(f); this.known.delete(f); }
    const due = [...this.asked.keys()].filter((f) => !this.busy.has(f) && t - (this.known.get(f)?.at ?? 0) >= GIT_EVERY_MS);
    for (let i = 0; i < due.length; i += GIT_PARALLEL) await Promise.all(due.slice(i, i + GIT_PARALLEL).map((f) => this.read(f)));
    if (!this.asked.size) this.stop();
  }

  stop(): void { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  private start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, GIT_EVERY_MS);
    (this.timer as any).unref?.();
  }

  private async read(f: string): Promise<void> {
    if (this.busy.has(f)) return;
    this.busy.add(f);
    try {
      const r = await this.git(GIT_STATUS_ARGS, f);
      this.known.set(f, { state: r.code === 0 ? parseGitStatus(r.out) : null, at: this.now() });
    } catch { this.known.set(f, { state: null, at: this.now() }); } finally { this.busy.delete(f); }
  }
}
