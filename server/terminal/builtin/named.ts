// Named terminals (stage 4): more than one set of workspaces, tabs and panes on one computer, each kept running by its
// own host and coming back after a restart on its own, the way a named session works in the terminal people come
// from. The main one is the terminal ShiftBoss has always had (<data dir>/terminal); a named one lives in
// <data dir>/terminals/<name>/terminal, with the view's own settings (tui.json) beside it. Settings (the config file)
// are shared. Stage 5: Claude Code sessions in a named one are on the board too (../named-router.ts).
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { layoutPanes } from './layout';
import { hostPaths, pidAlive, readHostInfo } from './protocol';

/** The main terminal's name where a name is asked for. */
export const MAIN = 'main';
/** A name: a lowercase letter, then letters, digits, - and _, 32 at most. */
export const NAMED_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const NAMED_RULE = 'a lowercase letter, then lowercase letters, digits, - or _ (32 at most)';

/** The folder whose `terminal` subfolder is that terminal's host, and which holds its view's settings. */
export function namedRoot(dataDir: string, name: string | null | undefined): string {
  if (!name || name === MAIN) return dataDir;
  if (!NAMED_RE.test(name)) throw new Error(`A terminal's name is ${NAMED_RULE}, not ${name.slice(0, 40)}`);
  return join(dataDir, 'terminals', name);
}

/** The host's folder for that terminal. */
export const namedDir = (dataDir: string, name: string | null | undefined) => join(namedRoot(dataDir, name), 'terminal');

/** Which named terminal a host folder is (null: the main one), so its panes can say so (SHIFTBOSS_TERMINAL_NAME). */
export function nameOfDir(dir: string): string | null {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]+/);
  const n = parts.length;
  return n >= 3 && parts[n - 1] === 'terminal' && parts[n - 3] === 'terminals' && NAMED_RE.test(parts[n - 2]) ? parts[n - 2] : null;
}

export interface NamedInfo { name: string; main: boolean; running: boolean; pid: number | null; saved: number; dir: string }

/** The main terminal and every named one there is, with whether its host runs and how many panes it keeps. */
export function listNamed(dataDir: string): NamedInfo[] {
  const one = (name: string): NamedInfo => {
    const dir = namedDir(dataDir, name);
    let pid: number | null = null;
    try { const i = readHostInfo(dir); if (i && pidAlive(i.pid)) pid = i.pid; } catch { /* an unsafe folder: not running as far as this says */ }
    let saved = 0;
    try { saved = layoutPanes(hostPaths(dir).layout); } catch { /* unreadable: none */ }
    return { name, main: name === MAIN, running: pid !== null, pid, saved, dir };
  };
  const root = join(dataDir, 'terminals');
  const names = existsSync(root) ? readdirSync(root).filter((n) => NAMED_RE.test(n) && n !== MAIN).sort() : [];
  return [one(MAIN), ...names.map(one)];
}

/**
 * Forget a named terminal: its folder (saved tabs, its view's settings) goes. Refused for the main one and while its
 * host runs (stop it first: `shiftboss terminal stop --terminal <name>`). Returns what was removed.
 */
export function deleteNamed(dataDir: string, name: string): string {
  if (!name || name === MAIN) throw new Error('The main terminal is not deleted; shiftboss terminal stop --forget empties it.');
  const root = namedRoot(dataDir, name);
  if (!existsSync(root)) throw new Error(`There is no terminal called ${name}.`);
  const info = listNamed(dataDir).find((x) => x.name === name);
  if (info?.running) throw new Error(`${name} is running: stop it first (shiftboss terminal stop --terminal ${name} --force).`);
  if (!root.startsWith(join(dataDir, 'terminals') + sep)) throw new Error('not a named terminal folder');
  rmSync(root, { recursive: true, force: true });
  return root;
}
