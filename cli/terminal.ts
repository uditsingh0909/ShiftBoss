// `shiftboss attach` and `shiftboss terminal …`: ShiftBoss's built-in terminal from the command line. Looking at it,
// stopping it and checking it talk to its host directly (no server needed); moving sessions off herdr and updating
// the terminal go through the running server, which knows every session.
import { loadConfig } from '../server/config';

type Call = (method: string, path: string, body?: unknown, owner?: boolean) => Promise<any>;

/** A Claude Code session running the command (not the owner at their own keyboard). */
import { runBySession } from './layout';
export { runBySession };

export const TERMINAL_HELP = `shiftboss terminal: ShiftBoss's built-in terminal

  shiftboss terminal ls [--json]           its sessions (pane, name, status, tab, folder)
  shiftboss terminal stop [--force] [--forget]
                                           end the built-in terminal and its sessions. Its tabs come back at the
                                           next start and Claude Code sessions resume; --forget does not keep them
  shiftboss terminal update [--now]        after an update: is the terminal the new version, and if not, what it
                                           waits for (it moves by itself once every session is idle; --now moves
                                           it now when nothing would be cut off, never through a busy session)
  shiftboss terminal delete <name>         forget a stopped named terminal and its saved tabs
  shiftboss terminals [--json]             the main terminal and every named one: running?, panes kept
  shiftboss terminal check                 try it on this computer, step by step, in a throwaway folder
  shiftboss terminal speed                 how fast it is on this computer, in numbers (a 20-second self-test)
  shiftboss terminal move [name...] [--all] [--dry-run] [--no-tui]
                                           move sessions still running in herdr into it: same Claude session,
                                           same folder; a busy session waits until it is idle. At a terminal it
                                           then opens shiftboss tui on them (--no-tui: only print)
  shiftboss attach <name>                  look at and type into one session (Ctrl+\\ detaches)`;

export const ATTACH_HELP = `shiftboss attach <session name or pane id> [--terminal <name>]

  Look at and type into a session of the built-in terminal. Ctrl+\\ detaches; the session keeps running.
  shiftboss terminal ls lists them.`;

/** The words of `args` that are not flags; `valued` names the flags that take the next word as their value. */
export function positional(args: string[], valued: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) { if (!a.includes('=') && valued.includes(a.slice(2)) && i + 1 < args.length) i++; continue; }
    out.push(a);
  }
  return out;
}

/** Runs `attach`, `terminal …` or `terminals`; the exit code. */
export async function terminalCommand(cmd: string, pos: string[], flags: Record<string, string>, call: Call): Promise<number> {
  const d = await import('../server/terminal/driver');
  const cfg = loadConfig();
  if (flags.help === 'true' || pos[0] === 'help') { console.log(cmd === 'attach' ? ATTACH_HELP : TERMINAL_HELP); return 0; }
  if (cmd === 'terminals') {
    const rows = d.listNamed(cfg.dataDir);
    if (flags.json === 'true') { console.log(JSON.stringify(rows.map((r) => ({ name: r.name, main: r.main, running: r.running, savedPanes: r.saved })), null, 2)); return 0; }
    for (const r of rows) console.log(`${r.name.padEnd(20)} ${r.running ? 'running' : 'stopped'}${r.saved ? `  ${r.saved} pane${r.saved === 1 ? '' : 's'}${r.running ? '' : ' come back when it opens'}` : ''}`);
    return 0;
  }
  // A named terminal: --terminal NAME, or the one this pane is in.
  const name = flags.terminal && flags.terminal !== 'true' ? flags.terminal : process.env.SHIFTBOSS_TERMINAL_NAME || d.MAIN_TERMINAL;
  if (name !== d.MAIN_TERMINAL && !d.NAMED_RE.test(name)) { console.error(`A terminal's name is ${d.NAMED_RULE}.`); return 2; }
  const dir = d.namedDir(cfg.dataDir, name);
  if (cmd === 'attach') return d.attachCmd(dir, pos[0]);
  const sub = pos[0];
  if (sub === 'delete') {
    if (!pos[1]) { console.error('usage: shiftboss terminal delete <name>   (shiftboss terminals lists them)'); return 2; }
    try { d.deleteNamed(cfg.dataDir, pos[1]); console.log(`Deleted the terminal ${pos[1]}: its saved tabs are gone.`); return 0; }
    catch (e) { console.error((e as Error).message); return 1; }
  }
  if (sub === 'update') return terminalUpdate(flags, name, call);
  if (sub === 'move') return terminalMove(pos.slice(1), flags, call);
  return d.terminalCmd(dir, sub, flags);
}

/** `shiftboss terminal update [--now]`: through the server when it runs, else straight to the host. */
async function terminalUpdate(flags: Record<string, string>, name: string, call: Call): Promise<number> {
  const { terminalUpdateLines } = await import('../server/hostupdate');
  const now = flags.now === 'true';
  let st: any = null;
  try {
    // Only looking reads the status, which anyone may; updating is the owner's (their own shell, not a session).
    st = now ? await call('POST', '/api/terminal/update', { now }, !runBySession(process.env)) : await call('GET', '/api/terminal/update');
  } catch (e) {
    if (!/not running/.test((e as Error).message)) { console.error((e as Error).message); return 1; }
  }
  if (st) {
    if (flags.json === 'true') { console.log(JSON.stringify(st, null, 2)); return 0; }
    const settings = (await call('GET', '/api/snapshot').catch(() => null))?.settings;
    for (const l of terminalUpdateLines(st, { auto: settings?.autoHostUpdate !== false, only: flags.terminal && flags.terminal !== 'true' ? name : null })) console.log(l);
    return st.state === 'failed' ? 1 : 0;
  }
  const { createNamedDriver } = await import('../server/terminal/driver');
  const drv = createNamedDriver(loadConfig(), name);
  const r = await drv.handOverHost!({ apply: now });
  (drv as { disconnect?: () => void }).disconnect?.();
  if (flags.json === 'true') { console.log(JSON.stringify(r, null, 2)); return 0; }
  let note = r.note;
  if (r.state === 'waiting' && !r.blockers.length && !now) note = `The terminal runs an older version (revision ${r.revision}); shiftboss terminal update --now updates it now (nothing would be cut off).`;
  console.log(note);
  if (r.state === 'waiting' && r.blockers.length && !r.blockers.some((b) => b.final)) console.log('  ShiftBoss is not running, so nothing updates it by itself: run shiftboss terminal update --now again once they are idle.');
  return r.state === 'failed' ? 1 : 0;
}

/** `shiftboss terminal move [name...] [--all] [--dry-run]`: one call per session, so each result shows as it lands. */
async function terminalMove(names: string[], flags: Record<string, string>, call: Call): Promise<number> {
  const all = flags.all === 'true';
  const dry = flags['dry-run'] === 'true' || (!all && !names.length);
  if (dry) {
    const r = await call('POST', '/api/terminal/move', { ...(names.length ? { sessions: names } : { all: true }), dryRun: true });
    if (!r.plan.length) console.log('No session runs in herdr: nothing to move.');
    for (const x of r.plan) console.log(`${x.name.padEnd(32)} ${x.wait ? 'waiting: ' + x.wait : 'can move now'}`);
    for (const n of r.unknown ?? []) console.log(`${n.padEnd(32)} not running in herdr`);
    if (!all && !names.length && r.plan.some((x: any) => !x.wait)) console.log('\nMove them: shiftboss terminal move --all (or name them)');
    return 0;
  }
  const plan: { name: string; status: string; wait: string | null }[] = (await call('GET', '/api/terminal/move')).plan;
  const want = all ? plan.map((x) => x.name) : names;
  if (!want.length) { console.log('No session runs in herdr: nothing to move.'); return 0; }
  let moved = 0, waiting = 0, failed = 0;
  for (const name of want) {
    const p = plan.find((x) => x.name === name);
    if (!p) { console.log(`${name.padEnd(32)} failed: not running in herdr`); failed++; continue; }
    if (p.wait) { console.log(`${name.padEnd(32)} waiting: ${p.wait}`); waiting++; continue; }
    process.stdout.write(`${name.padEnd(32)} moving… `);
    const r = await call('POST', '/api/terminal/move', { sessions: [name] });
    const x = r.results[0];
    console.log(x.result === 'moved' ? 'moved' : `${x.result}: ${x.why}`);
    if (x.result === 'moved') moved++; else if (x.result === 'waiting') waiting++; else failed++;
  }
  console.log(`\n${moved} moved, ${waiting} waiting, ${failed} failed.${waiting ? ' Run it again once they are idle.' : ''}`);
  // One action ends on the sessions: at a terminal, with something moved, the full-screen view opens on them.
  const { opensTuiAfterMove, openTuiIfTerminal } = await import('../server/terminal/driver');
  if (opensTuiAfterMove({ moved, tty: !!process.stdin.isTTY && !!process.stdout.isTTY, noTui: flags['no-tui'] === 'true', dryRun: false })) {
    console.log("\nOpening ShiftBoss's terminal on them (shiftboss tui)…");
    const code = await openTuiIfTerminal();
    process.exit(code || (failed ? 1 : 0));
  }
  return failed ? 1 : 0;
}

export const TUI_HELP = `shiftboss tui [--terminal <name>]

  ShiftBoss's terminal, full screen in this terminal. Plain shiftboss at a terminal opens it too. It opens straight
  into a shell. --terminal <name> opens a named terminal instead (made when new): its own workspaces and tabs.
  On the left: your workspaces (one per folder) and, under them, every Claude Code session. On top: the tabs of
  the current workspace and a + for a new one. What you type goes to the focused pane. Everything keeps running
  when you leave; shiftboss tui shows it again.

  Right-click a pane, a tab or a workspace for its actions. Or Ctrl+b first, then:
    c new tab   1-9 tab   n p next, previous tab   v split right   - split down   x close pane   z zoom
    H J K L swap the pane with its neighbour
    N new workspace   w pick a workspace   b fold the sidebar   ? all the keys   q leave
  Ctrl+b twice sends Ctrl+b to the pane. "tuiPrefix": "ctrl+\\\\" in shiftboss.config.json (or
  SHIFTBOSS_TUI_PREFIX) makes the key Ctrl+\\ instead, for use inside tmux.`;

/** `shiftboss tui`: the full-screen view. Returns its exit code. */
export async function tuiCommand(flags: Record<string, string>): Promise<number> {
  if (flags.help === 'true') { console.log(TUI_HELP); return 0; }
  // Opened inside another terminal manager's pane, its sidebar would be drawn around ShiftBoss's: two sidebars.
  const { nestedIn } = await import('../server/move');
  const nested = flags.nested === 'true' ? null : nestedIn(process.env);
  if (nested) {
    console.error(nested === 'shiftboss'
      ? "This window is already inside ShiftBoss's terminal, so it is not opened again here. (shiftboss tui --nested opens it anyway.)"
      : "This window is a pane of your other terminal app, so ShiftBoss's terminal would appear inside it, with two sidebars. Open a plain terminal window and run shiftboss tui there. (shiftboss tui --nested opens it here anyway.)");
    return 1;
  }
  // The view shows ShiftBoss's own terminal: this computer must use it.
  if (loadConfig().terminal === 'herdr') {
    console.error('ShiftBoss\'s terminal opens right here in this window, but this computer is set to use herdr only ("terminal": "herdr" in shiftboss.config.json, or SHIFTBOSS_TERMINAL=herdr). Take that out and run shiftboss tui again.');
    return 1;
  }
  const { tuiCmd, NAMED_RE, NAMED_RULE, MAIN_TERMINAL } = await import('../server/terminal/driver');
  const name = flags.terminal && flags.terminal !== 'true' ? flags.terminal : null;
  if (name && name !== MAIN_TERMINAL && !NAMED_RE.test(name)) { console.error(`A terminal's name is ${NAMED_RULE}.`); return 2; }
  return tuiCmd(name);
}
