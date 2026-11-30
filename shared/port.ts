// Which port this ShiftBoss install listens on, for the CLI, the MCP server and scripts.
// Same order as the server: SHIFTBOSS_PORT, then "port" in the install's config file, then 4400.
// Without this, a second install's tools would quietly talk to whichever ShiftBoss owns 4400.
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** True inside a `bun build --compile` binary (the desktop app's server), where import.meta.dir is a virtual folder. */
export function isCompiled(): boolean {
  const p = import.meta.path.replace(/\\/g, '/');
  return p.startsWith('/$bunfs/') || p.includes('/~BUN/');
}

/** SHIFTBOSS_<name> from the environment, or undefined when unset or empty. */
export function env(name: string): string | undefined {
  const v = process.env['SHIFTBOSS_' + name];
  return v !== undefined && v !== '' ? v : undefined;
}

/** The data folder: SHIFTBOSS_DATA_DIR (the desktop app sets it), else ./data in this checkout (as server/config.ts). */
export function dataDir(): string {
  return env('DATA_DIR') ?? join(import.meta.dir, '..', 'data');
}

export function configPath(): string {
  return process.env.SHIFTBOSS_CONFIG
    ?? (process.env.SHIFTBOSS_DATA_DIR ? join(process.env.SHIFTBOSS_DATA_DIR, 'shiftboss.config.json') : join(import.meta.dir, '..', 'shiftboss.config.json'));
}

/**
 * The data folder holds the database (tasks, chat with the lead, the Slack bot token), the status line copies, the
 * config and the logs: readable by this user only. mkdir and SQLite follow the umask, which leaves them readable by
 * every local user on most systems (macOS home folders are world-readable). No-op on Windows.
 */
export function privateDataDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32' || !existsSync(dir)) return;
  try { chmodSync(dir, 0o700); } catch { /* not ours: leave it */ }
  for (const name of readdirSync(dir)) {
    if (!/^shiftboss\.db(-wal|-shm)?$|\.json$|\.log$/.test(name)) continue;
    try { chmodSync(join(dir, name), 0o600); } catch { /* gone meanwhile */ }
  }
}

export function resolvePort(): number {
  const env = Number(process.env.SHIFTBOSS_PORT);
  if (Number.isInteger(env) && env > 0) return env;
  try {
    const p = configPath();
    if (existsSync(p)) {
      const port = Number(JSON.parse(readFileSync(p, 'utf8')).port);
      if (Number.isInteger(port) && port > 0) return port;
    }
  } catch { /* unreadable config: fall back */ }
  return 4400;
}

if (import.meta.main) console.log(resolvePort());
