// Making sure the ShiftBoss server answers before the TUI opens: when it does not, it is started detached. The terminal
// host is not started here: as everywhere else in ShiftBoss it starts with the first new session (an empty host
// would only undo `shiftboss terminal stop`), and the TUI shows an empty screen until then.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { isCompiled } from '../../../shared/port';
import { join } from 'node:path';
import { clip } from './grid';

/**
 * A line that is on screen only while something is being waited for: written at the start of the row with no line
 * end, cut to the row so it never wraps, and taken away again with ERASE_LINE. Nothing of it stays in the
 * terminal's scroll-back.
 */
export const ERASE_LINE = '\r\x1b[2K';
export function transientLine(line: string, cols: number): string {
  return ERASE_LINE + clip(line.replace(/[\x00-\x1f\x7f]/g, ' '), Math.max(1, cols - 1));
}

export const apiBase = (port: number) => `http://127.0.0.1:${port}`;

/** The owner's own screens send this pair, with no session name (server/api.ts, actorOf). */
export const OWNER_HEADERS = { 'content-type': 'application/json', 'x-shiftboss': '1', 'x-shiftboss-actor': 'owner' };

export async function serverUp(port: number, timeoutMs = 1500): Promise<boolean> {
  try { return (await fetch(apiBase(port) + '/api/update', { signal: AbortSignal.timeout(timeoutMs) })).ok; } catch { return false; }
}

/** The command that starts this ShiftBoss's server: the compiled binary itself, else `bun server/index.ts` in this checkout. */
export function serverCommand(): string[] {
  return isCompiled() ? [process.execPath] : [process.execPath, join(import.meta.dir, '..', '..', 'index.ts')];
}

export interface EnsureResult { ok: boolean; started: boolean; why?: string }

/**
 * Returns once the server answers. When it does not, starts it detached (one plain line through `say`), and waits up
 * to `waitMs`. Never stops, restarts or reconfigures anything.
 */
export async function ensureServer(o: { port: number; dataDir: string; say: (line: string) => void; waitMs?: number }): Promise<EnsureResult> {
  if (await serverUp(o.port)) return { ok: true, started: false };
  const log = join(o.dataDir, 'server.log');
  o.say('ShiftBoss is not running: starting it…');
  let problem = '';
  try {
    mkdirSync(o.dataDir, { recursive: true });
    const out = openSync(log, 'a');
    try {
      const [cmd, ...args] = serverCommand();
      const child = spawn(cmd, args, { detached: true, stdio: ['ignore', out, out], windowsHide: true, env: { ...process.env, SHIFTBOSS_OPEN: '0' } });
      child.on('error', (e) => { problem = e.message; });
      child.unref();
    } finally { closeSync(out); }
  } catch (e) { return { ok: false, started: false, why: `it could not be started (${(e as Error).message})` }; }
  const end = Date.now() + (o.waitMs ?? 20_000);
  while (Date.now() < end) {
    await Bun.sleep(250);
    if (await serverUp(o.port, 1000)) return { ok: true, started: true };
    if (problem) break;
  }
  return { ok: false, started: false, why: problem ? `it could not be started (${problem})` : `it did not answer on port ${o.port} in time; see ${log}` };
}
