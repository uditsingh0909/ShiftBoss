// `shiftboss terminal speed`: how fast ShiftBoss's terminal is on THIS computer, in numbers. A real run in a throwaway
// folder with its own host and its own shell (nothing of an installed ShiftBoss is touched): how long the program
// takes to start, how long a typed key takes to come back, how fast a burst of output passes through, how long it
// takes to attach to a pane. For telling where a slow or laggy terminal loses its time: in ShiftBoss, or outside it.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pkg from '../../../package.json';
import { checkShell } from './check';
import { hostCommand, startHostWindows } from './driver';
import { ensureDir, HostConnection, hostPaths, pidAlive, readHostInfo, type HostInfo } from './protocol';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface Timing { what: string; ms: number | null; note?: string }

/** The middle and the slowest of a list of times. */
export function summarize(ms: number[]): { median: number; worst: number } | null {
  if (!ms.length) return null;
  const s = [...ms].sort((a, b) => a - b);
  return { median: s[Math.floor(s.length / 2)], worst: s[s.length - 1] };
}

/** One line per measurement, the numbers in a column. */
export function speedLines(rows: Timing[]): string[] {
  return rows.map((r) => `${r.ms === null ? '   (failed)' : (r.ms < 10 ? r.ms.toFixed(1) : r.ms.toFixed(0)).padStart(8) + ' ms'}  ${r.what}${r.note ? `  (${r.note})` : ''}`);
}

/** What the numbers mean, in a sentence or two. */
export function speedVerdict(rows: Timing[]): string {
  const get = (k: string) => rows.find((r) => r.what.startsWith(k))?.ms ?? null;
  const key = get('a typed key'), start = get('starting the program');
  const out: string[] = [];
  if (key === null) out.push('The key test did not finish, so this computer\'s terminal could not be measured.');
  else if (key <= 20) out.push('A typed key comes back in well under a blink: ShiftBoss\'s own part is not what makes typing feel slow here.');
  else if (key <= 60) out.push('A typed key takes long enough to notice when typing fast.');
  else out.push('A typed key takes far too long to come back: the delay is inside ShiftBoss\'s terminal on this computer.');
  if (start !== null && start > 400) out.push(`The program itself takes ${start.toFixed(0)} ms just to start, before it does anything: that is most of what "slow to open" is here (a virus scanner reading the file each time is the usual cause).`);
  return out.join(' ');
}

/** The whole measurement. `say` gets a line as each part finishes. */
export async function runTerminalSpeed(say: (line: string) => void = () => {}): Promise<Timing[]> {
  const win = process.platform === 'win32';
  const rows: Timing[] = [];
  const add = (t: Timing) => { rows.push(t); say(speedLines([t])[0]); };
  const base = mkdtempSync(join(tmpdir(), 'shiftboss-speed-'));
  const dir = join(base, 'terminal'), work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  let info: HostInfo | null = null, c: HostConnection | null = null, a: HostConnection | null = null;
  try {
    // 1. The program starting at all (the same file, asked for its version).
    {
      const times: number[] = [];
      for (let i = 0; i < 3; i++) { const t0 = performance.now(); Bun.spawnSync([process.execPath, ...(process.execPath.toLowerCase().includes('bun') && process.argv[1] ? [process.argv[1]] : []), '--version'], { stdout: 'ignore', stderr: 'ignore', windowsHide: true }); times.push(performance.now() - t0); }
      const s = summarize(times)!;
      add({ what: 'starting the program (shiftboss --version)', ms: s.median, note: `slowest of 3: ${s.worst.toFixed(0)} ms` });
    }
    // 2. The host.
    ensureDir(dir);
    const here = () => { try { const i = readHostInfo(dir); return !!i && pidAlive(i.pid); } catch { return false; } };
    const t0 = performance.now();
    if (win) { const r = await startHostWindows(hostCommand(dir), dir, { up: here }); if (!r.how) throw new Error(r.note); }
    else { const [cmd, ...args] = hostCommand(dir); const fd = openSync(hostPaths(dir).log, 'a'); try { const ch = spawn(cmd, args, { detached: true, stdio: ['ignore', fd, fd], cwd: dir, windowsHide: true }); ch.on('error', () => {}); ch.unref(); } finally { closeSync(fd); } }
    for (let i = 0; i < 250 && !here(); i++) await sleep(100);
    info = readHostInfo(dir);
    if (!info) throw new Error('the terminal host did not start');
    add({ what: 'the terminal host starting in the background', ms: performance.now() - t0 });
    c = await HostConnection.open(info.socket, info.token, 8000);
    // 3. One question to the host and its answer.
    {
      const times: number[] = [];
      for (let i = 0; i < 20; i++) { const t = performance.now(); await c.call('list'); times.push(performance.now() - t); }
      const s = summarize(times)!;
      add({ what: 'one question to the host and its answer', ms: s.median, note: `slowest of 20: ${s.worst.toFixed(1)} ms` });
    }
    // 4. A shell, attached to as the view attaches.
    const sh = checkShell(process.platform, process.env);
    const tSpawn = performance.now();
    const pane = String((await c.call('spawn', { argv: sh.argv, cwd: work, name: 'speed', label: 'speed', cols: 120, rows: 30, env: sh.env })).pane_id);
    a = await HostConnection.open(info.socket, info.token, 8000);
    let seen = '', events = 0, total = 0;
    a.onEvent = (m) => { if (m.ev === 'data') { const d = Buffer.from(m.b64, 'base64'); seen += d.toString('latin1'); events++; total += d.length; if (seen.length > 200_000) seen = seen.slice(-50_000); } };
    await a.call('attach', { pane, cols: 120, rows: 30 });
    for (let i = 0; i < 100 && !seen.trim(); i++) await sleep(50);
    add({ what: 'opening a shell and seeing its prompt', ms: performance.now() - tSpawn });
    await sleep(600);
    // 5. A typed key coming back (the shell echoes it).
    {
      const times: number[] = [];
      for (const ch of 'qwertyuiopasdfghjklzxcvbnm') {
        seen = '';
        const t = performance.now();
        a.send('input', { b64: Buffer.from(ch).toString('base64') });
        let ok = false;
        for (let i = 0; i < 1500; i++) { if (seen.includes(ch)) { ok = true; break; } await sleep(1); }
        if (ok) times.push(performance.now() - t);
        await sleep(40);
      }
      const s = summarize(times);
      add(s ? { what: 'a typed key coming back from the shell', ms: s.median, note: `slowest of ${times.length}: ${s.worst.toFixed(0)} ms` } : { what: 'a typed key coming back from the shell', ms: null });
      a.send('input', { b64: Buffer.from(win ? '\x1b' : '\x15').toString('base64') }); // clear the typed letters
      await sleep(300);
    }
    // 6. A burst of output: 3000 numbered lines.
    {
      const N = 3000;
      seen = ''; events = 0; total = 0;
      const t = performance.now();
      const line = win ? `for /L %i in (1,1,${N}) do @echo line-%i-end` : `i=1; while [ $i -le ${N} ]; do echo line-$i-end; i=$((i+1)); done`;
      a.send('input', { b64: Buffer.from(line + '\r').toString('base64') });
      let ok = false;
      for (let i = 0; i < 6000; i++) { if (seen.includes(`line-${N}-end`)) { ok = true; break; } await sleep(5); }
      add(ok ? { what: `${N} lines of output passing through`, ms: performance.now() - t, note: `${Math.round(total / 1024)} KB in ${events} pieces` } : { what: `${N} lines of output passing through`, ms: null });
    }
    // 7. Attaching to a pane that already runs (switching to a tab).
    {
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t = performance.now();
        const x = await HostConnection.open(info.socket, info.token, 8000);
        let got = false; x.onEvent = (m) => { if (m.ev === 'data') got = true; };
        await x.call('attach', { pane, cols: 120, rows: 30 });
        for (let k = 0; k < 400 && !got; k++) await sleep(2);
        times.push(performance.now() - t);
        x.send('detach'); x.close();
        await sleep(80);
      }
      const s = summarize(times)!;
      add({ what: 'attaching to a running pane (going to a tab)', ms: s.median, note: `slowest of 5: ${s.worst.toFixed(0)} ms` });
    }
    await c.call('close', { pane }).catch(() => {});
  } catch (e) {
    add({ what: 'the measurement stopped: ' + String((e as Error).message ?? e).split('\n')[0].slice(0, 200), ms: null });
  } finally {
    try { a?.send('detach'); a?.close(); } catch { /* closed */ }
    try { await c?.call('stop', { force: true, forget: true }); } catch { /* stopping */ }
    try { c?.close(); } catch { /* closed */ }
    for (let i = 0; i < 60 && info && pidAlive(info.pid); i++) await sleep(100);
    if (info && pidAlive(info.pid)) { try { process.kill(info.pid); } catch { /* gone */ } }
    await sleep(150);
    try { rmSync(base, { recursive: true, force: true }); } catch { /* the system's temp cleanup takes it */ }
  }
  return rows;
}

/** The command. */
export async function terminalSpeedCmd(): Promise<number> {
  const os = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  console.log(`Measuring ShiftBoss's terminal on this computer (${os} ${process.arch}, ShiftBoss ${pkg.version}); about 20 seconds…`);
  const rows = await runTerminalSpeed((l) => console.log(l));
  console.log('\n' + speedVerdict(rows));
  return rows.some((r) => r.ms === null) ? 1 : 0;
}
