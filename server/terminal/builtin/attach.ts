// `shiftboss attach <name>` and `shiftboss terminal ls|stop`: looking at and typing into a session of the built-in
// terminal. Attach is the owner at the keyboard, so what they type goes straight to the session (including answers
// to permission prompts, which only they may give). Ctrl+\ detaches; the session keeps running.
import pkg from '../../../package.json';
import { join } from 'node:path';
import { HOST_REVISION, HostConnection, hostNotice, pidAlive, readHostInfo } from './protocol';

/** Ctrl+\ (0x1c): detach. Claude Code does not use it. */
export const DETACH_BYTE = 0x1c;
/** Undo what a program may have switched on in the terminal (mouse, paste mode, keyboard protocol, hidden cursor). */
const RESET = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1004l\x1b[?1l\x1b>\x1b[<u\x1b[>4;0m\x1b[0 q\x1b[?25h\x1b[0m';

async function connect(dir: string): Promise<HostConnection | null> {
  let info;
  try { info = readHostInfo(dir); } catch (e) { console.error((e as Error).message); return null; }
  if (!info || !pidAlive(info.pid)) return null;
  try { return await HostConnection.open(info.socket, info.token); } catch { return null; }
}

/** Ctrl+\ as a terminal sends it once the program turned on the kitty keyboard protocol or modifyOtherKeys. */
const DETACH_SEQS = ['\x1b[92;5u', '\x1b[92;5:1u', '\x1b[27;5;92~'];

/** Split typed bytes at the detach key (in any of its encodings): what to send first, and whether to detach after it. */
export function splitDetach(d: Uint8Array): { send: Uint8Array; detach: boolean } {
  let at = d.indexOf(DETACH_BYTE);
  if (d.includes(0x1b)) {
    const text = Buffer.from(d).toString('latin1');
    for (const s of DETACH_SEQS) { const i = text.indexOf(s); if (i >= 0 && (at < 0 || i < at)) at = i; }
  }
  return at < 0 ? { send: d, detach: false } : { send: d.subarray(0, at), detach: true };
}

export async function attachCmd(dir: string, ref: string | undefined): Promise<number> {
  if (!ref) { console.error('Usage: shiftboss attach <session name or pane id>   (shiftboss terminal ls lists them)'); return 2; }
  if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error('shiftboss attach needs a terminal.'); return 2; }
  const c = await connect(dir);
  if (!c) { console.error('The built-in terminal is not running. ShiftBoss starts it when it starts a session with SHIFTBOSS_TERMINAL=builtin.'); return 1; }
  return new Promise<number>((resolve) => {
    let done = false;
    const finish = (msg: string, code = 0) => {
      if (done) return; done = true;
      try { process.stdin.setRawMode(false); } catch { /* not a tty any more */ }
      process.stdin.pause();
      process.stdout.write(RESET + '\r\n' + msg + '\r\n');
      c.send('detach'); c.close();
      resolve(code);
    };
    c.onEvent = (m) => {
      if (m.ev === 'data') process.stdout.write(Buffer.from(m.b64, 'base64'));
      else if (m.ev === 'exit') finish(`[the session ended${m.code != null ? ` with ${m.code}` : ''}]`);
    };
    c.onClose = () => finish('[the terminal host went away]', 1);
    c.call('attach', { pane: ref, cols: process.stdout.columns, rows: process.stdout.rows }).then((p) => {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', (d: Buffer) => {
        const { send, detach } = splitDetach(d);
        if (send.length) c.send('input', { b64: Buffer.from(send).toString('base64') });
        if (detach) finish(`[detached from ${p.name || p.pane_id}; it keeps running]`);
      });
      process.stdout.on('resize', () => c.send('attach_resize', { cols: process.stdout.columns, rows: process.stdout.rows }));
    }, (e) => { done = true; c.close(); console.error((e as Error).message); resolve(1); });
  });
}

/** What `shiftboss terminal stop` says: `kept` is how many panes the host kept for the next start (null: an older host, which keeps none). */
export function stopLine(kept: number | null, forget: boolean): string {
  if (forget) return "Stopped ShiftBoss's terminal. Its tabs were not kept: the next start is empty.";
  if (!kept) return "Stopped ShiftBoss's terminal.";
  return `Stopped ShiftBoss's terminal. Its tabs (${kept} pane${kept === 1 ? '' : 's'}) come back the next time it starts, and the Claude Code sessions in them resume. To stop without keeping them: shiftboss terminal stop --force --forget`;
}


/**
 * `shiftboss terminal list` as lines: a heading per workspace (when the host knows workspaces), then its panes with
 * their tab, what runs in them (a Claude Code session's state, or "terminal" for a plain shell) and their folder.
 */
export function listLines(s: { workspaces?: any[]; tabs: any[]; panes: any[] }): string[] {
  const out: string[] = [];
  const row = (p: any) => {
    const tab = s.tabs.find((t) => t.tab_id === p.tab_id);
    const tabName = tab ? (tab.label ? `tab ${tab.number} ${tab.label}` : `tab ${tab.number}`) : 'tab ?';
    const what = p.agent === 'claude' ? String(p.status) : 'terminal';
    return `${String(p.pane_id).padEnd(5)} ${String(p.name || p.label || '-').padEnd(24)} ${what.padEnd(9)} ${tabName.padEnd(18)}${p.attached ? ' attached ' : ' '}${p.cwd_now || p.cwd}`.trimEnd();
  };
  const spaces = s.workspaces ?? [];
  if (!spaces.length) return s.panes.map(row);
  for (const w of spaces) {
    const mine = s.panes.filter((p) => (p.workspace_id ?? s.tabs.find((t) => t.tab_id === p.tab_id)?.workspace_id) === w.workspace_id);
    if (!mine.length) continue;
    if (out.length) out.push('');
    out.push(String(w.label || `workspace ${w.number}`));
    for (const p of mine) out.push('  ' + row(p));
  }
  return out;
}
export async function terminalCmd(dir: string, sub: string | undefined, flags: Record<string, string>): Promise<number> {
  // A real run in a throwaway folder: it never connects to this install's own host.
  if (sub === 'check') { const { terminalCheckCmd } = await import('./check'); return terminalCheckCmd(join(dir, '..')); }
  if (sub === 'speed') { const { terminalSpeedCmd } = await import('./speed'); return terminalSpeedCmd(); }
  const c = await connect(dir);
  if (sub === 'ls' || sub === 'list' || !sub) {
    if (!c) { console.log('The built-in terminal is not running.'); return 0; }
    const s = await c.call('list'); c.close();
    const note = hostNotice(c.hello ?? {}, { version: pkg.version, revision: HOST_REVISION });
    if (note) console.log(note + '\n');
    if (flags.json === 'true') { console.log(JSON.stringify(s, null, 2)); return 0; }
    if (!s.panes.length) { console.log("Nothing is open in ShiftBoss's terminal."); return 0; }
    for (const line of listLines(s)) console.log(line);
    console.log('\nshiftboss attach <name> to look and type; Ctrl+\\ detaches.');
    return 0;
  }
  if (sub === 'stop') {
    if (!c) { console.log('The built-in terminal is not running.'); return 0; }
    try {
      const forget = flags.forget === 'true';
      const r = await c.call('stop', { force: flags.force === 'true', forget });
      console.log(stopLine(typeof r?.kept === 'number' ? r.kept : null, forget));
      return 0;
    }
    catch (e) { console.error((e as Error).message); return 1; } finally { c.close(); }
  }
  c?.close();
  console.error('Usage: shiftboss terminal ls | stop [--force] [--forget] | check');
  return 2;
}
