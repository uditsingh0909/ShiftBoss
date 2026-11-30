// `shiftboss terminal check`: does ShiftBoss's own terminal work on THIS computer? A real run in a throwaway folder:
// a pseudo-terminal, the host started the way the product starts it (through WMI on Windows), its socket or named
// pipe, a shell in a pane, typing, reading, resizing, attaching, closing, stopping. Every step reports on its own.
//
// The built-in terminal is the default only where it has been run (BUILTIN_VERIFIED in ../driver.ts). Anywhere
// else a passing check is recorded in the data folder (terminal-check.json), and from then on that computer uses
// it too. So no computer is moved to a terminal that does not work there, and a failing step names what to fix.
// Nothing here touches an installed ShiftBoss's host or sessions: its own folder, its own host, its own shell.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pkg from '../../../package.json';
import { hostCommand, startHostWindows } from './driver';
import { ensureDir, HostConnection, hostPaths, pidAlive, readHostInfo, type HostInfo } from './protocol';

export interface CheckStep { name: string; ok: boolean; note: string }
export interface CheckResult { ok: boolean; steps: CheckStep[]; hostLog: string }
export interface CheckMark { ok: boolean; version: string; platform: string; at: string }

export const checkMarkPath = (dataDir: string) => join(dataDir, 'terminal-check.json');

/** Has the built-in terminal passed its check on this computer? (Read by terminalMode for platforms not yet verified.) */
export function terminalProven(dataDir: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const m = JSON.parse(readFileSync(checkMarkPath(dataDir), 'utf8')) as CheckMark;
    return m.ok === true && m.platform === platform;
  } catch { return false; }
}

export function writeCheckMark(dataDir: string, ok: boolean, platform: NodeJS.Platform = process.platform): void {
  try {
    if (!ok) { rmSync(checkMarkPath(dataDir), { force: true }); return; }
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(checkMarkPath(dataDir), JSON.stringify({ ok: true, version: pkg.version, platform, at: new Date().toISOString() } satisfies CheckMark, null, 2) + '\n');
  } catch { /* the check's result still stands; it is just not remembered */ }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms: number): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try { const v = await f(); if (v) return v as T; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`${what} did not happen within ${Math.round(ms / 1000)} s${last ? ` (${(last as Error).message})` : ''}`);
    await sleep(120);
  }
}

/** The shell a check pane runs: nothing of the owner's, no profile, a prompt that is easy to tell from output. */
export function checkShell(platform: NodeJS.Platform, env: Record<string, string | undefined>): { argv: string[]; env: Record<string, string> } {
  if (platform === 'win32') return { argv: [env.ComSpec || 'cmd.exe', '/d'], env: { PROMPT: '$G$S' } };
  return { argv: ['sh'], env: { PS1: '$ ', ENV: '', HISTFILE: '/dev/null' } };
}

/**
 * The whole check. `say` gets one line per step as it finishes. Steps that depend on a failed one are reported as
 * skipped (not ok), so the list always has the same rows.
 */
export async function runTerminalCheck(say: (line: string) => void = () => {}, o: { startHost?: (dir: string) => void } = {}): Promise<CheckResult> {
  const win = process.platform === 'win32';
  const base = mkdtempSync(join(tmpdir(), 'shiftboss-check-'));
  const dir = join(base, 'terminal');
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  const steps: CheckStep[] = [];
  const done = (name: string, ok: boolean, note: string) => { steps.push({ name, ok, note }); say(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${note ? ': ' + note : ''}`); };
  const step = async <T>(name: string, need: unknown, f: () => Promise<T>): Promise<T | null> => {
    if (!need) { done(name, false, 'skipped: an earlier step failed'); return null; }
    try { const v = await f(); done(name, true, typeof v === 'string' ? v : ''); return v; }
    catch (e) { done(name, false, String((e as Error).message ?? e).split('\n')[0].slice(0, 300)); return null; }
  };
  let info: HostInfo | null = null;
  let c: HostConnection | null = null;
  try {
    await step('a terminal for a program (pseudo-terminal)', true, async () => {
      let out = '';
      const sh = checkShell(process.platform, process.env);
      const p = Bun.spawn(win ? [sh.argv[0], '/d', '/c', 'echo pty-works'] : ['sh', '-c', 'echo pty-works'], { terminal: { cols: 80, rows: 24, data: (_t, d) => { out += Buffer.from(d).toString(); } } });
      await Promise.race([p.exited, sleep(8000)]);
      await sleep(250);
      try { p.kill(); } catch { /* ended */ }
      if (!out.includes('pty-works')) throw new Error(`a program's output did not come through (got ${JSON.stringify(out.slice(0, 80))})`);
      return '';
    });

    let startedHow = '';
    info = await step('the terminal host starts in the background', true, async () => {
      ensureDir(dir);
      const here = () => { try { const i = readHostInfo(dir); return !!i && pidAlive(i.pid); } catch { return false; } };
      if (o.startHost) o.startHost(dir);
      else if (win) {
        // The way the product starts it: a detached background process, and through WMI when that brings none up.
        const r = await startHostWindows(hostCommand(dir), dir, { up: here });
        startedHow = r.note;
        if (!r.how) throw new Error(r.note);
      } else {
        const [cmd, ...args] = hostCommand(dir);
        const outFd = openSync(hostPaths(dir).log, 'a');
        try { const child = spawn(cmd, args, { detached: true, stdio: ['ignore', outFd, outFd], cwd: dir, windowsHide: true }); child.on('error', () => {}); child.unref(); } finally { closeSync(outFd); }
      }
      const i = await until('the host writing its file', () => { try { return readHostInfo(dir); } catch { return null; } }, 25_000);
      if (!pidAlive(i.pid)) throw new Error('the host stopped right after starting');
      return i;
    }) as HostInfo | null;
    if (info && startedHow && startedHow !== 'started as a background process') say('        (' + startedHow + ')');

    c = await step(win ? 'connecting over its named pipe' : 'connecting over its socket', info, () => HostConnection.open(info!.socket, info!.token, 8000));
    await step('a wrong key is refused', info, async () => {
      try { const x = await HostConnection.open(info!.socket, 'not-the-key', 5000); x.close(); } catch { return ''; }
      throw new Error('a connection with a wrong key was accepted');
    });

    const sh = checkShell(process.platform, process.env);
    let pane = '';
    await step('starting a shell in it', c, async () => { pane = String((await c!.call('spawn', { argv: sh.argv, cwd: work, name: 'check', label: 'check', cols: 100, rows: 30, env: sh.env })).pane_id); return ''; });
    const read = async () => String((await c!.call('read', { pane, lines: 60 })).text);
    await step('typing a command and reading its answer', pane, async () => {
      await until('the shell being ready', async () => (await read()).trim().length > 0, 10_000);
      await c!.call('prompt', { pane, text: 'echo hello-from-shiftboss' });
      await until('the answer on the screen', async () => (await read()).split('\n').some((l) => l.trim() === 'hello-from-shiftboss'), 12_000);
      return '';
    });
    await step('changing its size', pane, async () => {
      await c!.call('resize', { pane, cols: 120, rows: 20 });
      const p = (await c!.call('list')).panes.find((x: any) => x.pane_id === pane);
      if (p?.cols !== 120 || p?.rows !== 20) throw new Error(`the size is ${p?.cols}x${p?.rows}, not 120x20`);
      return '';
    });
    await step('watching and typing live, as ShiftBoss\'s terminal does', pane, async () => {
      const a = await HostConnection.open(info!.socket, info!.token, 8000);
      try {
        let seen = '';
        a.onEvent = (m) => { if (m.ev === 'data') seen += Buffer.from(m.b64, 'base64').toString(); };
        await a.call('attach', { pane, cols: 100, rows: 30 });
        await sleep(500);
        a.send('input', { b64: Buffer.from('echo typed-live\r').toString('base64') });
        await until('the typed command\'s answer in the live stream', () => seen.split(/\r?\n/).some((l) => l.includes('typed-live') && !l.includes('echo')), 12_000);
        a.send('detach');
      } finally { a.close(); }
      return '';
    });
    await step('closing the shell', pane, async () => {
      await c!.call('close', { pane });
      await until('the shell ending', async () => !(await c!.call('list')).panes.some((x: any) => x.pane_id === pane), 10_000);
      return '';
    });
    await step('stopping the host', c, async () => {
      await c!.call('stop', { force: true });
      c!.close(); c = null;
      await until('the host ending', () => !pidAlive(info!.pid), 12_000);
      return '';
    });
  } finally {
    try { c?.close(); } catch { /* closed */ }
    // The host is this check's own process (its pid from the check's own folder): never an installed one.
    if (info && pidAlive(info.pid)) { try { process.kill(info.pid); } catch { /* gone */ } }
  }
  let hostLog = '';
  try { if (existsSync(hostPaths(dir).log)) hostLog = readFileSync(hostPaths(dir).log, 'utf8').trim().split('\n').slice(-15).join('\n'); } catch { /* no log */ }
  await sleep(150);
  try { rmSync(base, { recursive: true, force: true }); } catch { /* a file still held on Windows: the temp folder is cleaned by the system */ }
  return { ok: steps.every((s) => s.ok), steps, hostLog };
}

/** The command: prints the steps and the verdict, remembers a pass. Exit 0 when everything works. */
export async function terminalCheckCmd(dataDir: string, o: { quiet?: boolean } = {}): Promise<number> {
  const os = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  const say = o.quiet ? () => {} : (l: string) => console.log(l);
  say(`Checking ShiftBoss's terminal on this computer (${os} ${process.arch}, ShiftBoss ${pkg.version})…`);
  const r = await runTerminalCheck(say);
  writeCheckMark(dataDir, r.ok);
  if (r.ok) { say("ShiftBoss's terminal works on this computer."); return 0; }
  const bad = r.steps.filter((s) => !s.ok && !s.note.startsWith('skipped')).length;
  say(`${bad} step${bad === 1 ? '' : 's'} did not work, so ShiftBoss's terminal is not used on this computer yet.`);
  if (r.hostLog) say("What the terminal host wrote:\n" + r.hostLog.split('\n').map((l) => '    ' + l).join('\n'));
  return 1;
}
