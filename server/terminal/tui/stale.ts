// An open view after an update: the program file it started from was replaced (shiftboss update, or the automatic
// updates), but this process keeps running the old code until it is closed, so fixes in the view itself (copying,
// keys, drawing) stay off without a word. The view looks at the file now and then and says so once it changed.
import { statSync } from 'node:fs';
import { isCompiled } from '../../../shared/port';

/** How often the view looks at its program file. */
export const STALE_CHECK_MS = 60_000;
/** How often it says so again while it stays open. */
export const STALE_REPEAT_MS = 30 * 60_000;
/** How long the line shows each time. */
export const STALE_NOTE_MS = 20_000;

/** What tells one program file from the one that replaced it, or null when it cannot be read. */
export function fileKey(path: string, stat: (p: string) => { ino: number; size: number; mtimeMs: number } = statSync): string | null {
  try { const s = stat(path); return `${s.ino}:${s.size}:${Math.floor(s.mtimeMs)}`; } catch { return null; }
}

/** Was the program file replaced since the view started? A file that cannot be read (mid-swap) is not yet. */
export const replaced = (start: string | null, now: string | null): boolean => !!start && !!now && start !== now;

/** The line the view shows. */
export const staleLine = (version: string | null): string =>
  `ShiftBoss was updated${version ? ` to ${version}` : ''}: close this window (Ctrl+\\ detaches) and run shiftboss again to use it. Your sessions keep running.`;

/** The installed program's path for an installed view, or null from a source checkout (nothing to watch). */
export const watchedProgram = (): string | null => (isCompiled() ? process.execPath : null);
