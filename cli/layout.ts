// `shiftboss workspace|tab|pane …`: the built-in terminal's layout from a script (stage 4). Each command is one call to
// the local API's /api/terminal routes, which are the owner's: run from a person's own shell it acts as them; run by a
// Claude Code session it needs --as-owner and the owner's "Claude can make my decisions" setting, like any decision.
import { Usage } from './script';

export type OwnerCall = (method: string, path: string, body?: unknown) => Promise<any>;
type Flags = Record<string, string>;

/** Is this command run by a Claude Code session (its Bash tool marks the process)? Then it is not the owner by itself. */
export const runBySession = (env: Record<string, string | undefined>) => env.CLAUDECODE === '1' || !!env.CLAUDE_CODE_SESSION_ID;

/** `--env KEY=VALUE` (several, comma-separated or repeated as KEY=VALUE,KEY2=VALUE2) as an object. */
export function envFlag(v: string | undefined): Record<string, string> | undefined {
  if (!v || v === 'true') return undefined;
  const out: Record<string, string> = {};
  for (const kv of v.split(',')) {
    const i = kv.indexOf('=');
    if (i < 1) throw new Usage(`--env takes KEY=VALUE, not ${kv}`);
    out[kv.slice(0, i).trim()] = kv.slice(i + 1);
  }
  return out;
}

const ID = { workspace: /^w\d{1,6}$/, tab: /^t\d{1,6}$/, pane: /^p\d{1,6}$/ };

export const LAYOUT_HELP = `The built-in terminal from a script (each takes --json):
  shiftboss workspace list
  shiftboss workspace create [--cwd DIR] [--label TEXT] [--env K=V,…] [--focus]
  shiftboss workspace rename <w-id> "<label>"        ('' goes back to the folder's name)
  shiftboss workspace move <w-id> <position>         (0 is first)
  shiftboss workspace close <w-id> [--force]         (--force also ends panes that work or wait on you)
  shiftboss tab list [--workspace <w-id>]
  shiftboss tab create [--workspace <w-id>] [--cwd DIR] [--label TEXT] [--env K=V,…] [--focus]
  shiftboss tab rename <t-id> "<label>" | move <t-id> <position> | close <t-id> [--force]
  shiftboss pane list [--workspace <w-id>] [--tab <t-id>]
  shiftboss pane split <p-id> [--direction right|down] [--cwd DIR] [--label TEXT] [--env K=V,…] [--focus]
  shiftboss pane focus <p-id> [--direction left|right|up|down]   (the open shiftboss tui shows it, or its neighbour)
  shiftboss pane zoom <p-id> [--on|--off|--toggle]  (only that pane shows in its tab)
  shiftboss pane resize <p-id> --direction left|right|up|down [--amount 0.05]   (moves its border; a share of the tab)
  shiftboss pane swap <p-id> --with <p-id> | --direction left|right|up|down
  shiftboss pane neighbour <p-id> --direction left|right|up|down   (the pane on that side, or none)
  shiftboss pane process <p-id>                      (its shell and what runs in front, with arguments and folders)
  shiftboss pane clear <p-id>                        (empties its scroll-back; the program is told nothing)
  shiftboss tab layout <t-id>                        (its arrangement: zoom, and each pane's box as shares)
  shiftboss pane read <p-id> [--lines N] [--screen]  (its text; --screen: only what is on screen)
  shiftboss pane rename <p-id> "<label>"
  shiftboss pane move <p-id> --tab <t-id> | --new-tab [--workspace <w-id>] [--label TEXT] | --new-workspace
  shiftboss pane close <p-id> [--force]
New ones open a plain shell. Ids are in the lists (w2, t5, p12); inside a pane, $SHIFTBOSS_PANE_ID,
$SHIFTBOSS_TAB_ID and $SHIFTBOSS_WORKSPACE_ID say where you are.`;

function need(kind: keyof typeof ID, v: string | undefined, usage: string): string {
  if (!v || !ID[kind].test(v)) throw new Usage(`${usage}\n(${kind} ids look like ${kind[0]}12; shiftboss ${kind} list shows them)`);
  return v;
}

/** Runs `shiftboss <workspace|tab|pane> <verb> …`; returns the exit code. */
export async function layoutCmd(call: OwnerCall, noun: 'workspace' | 'tab' | 'pane', pos: string[], flags: Flags): Promise<number> {
  const [verb, a1, a2] = pos;
  const json = flags.json === 'true';
  const out = (o: any, text: string) => console.log(json ? JSON.stringify(o, null, 2) : text);
  const env = envFlag(flags.env);
  const focus = flags.focus === 'true';
  if (!verb || verb === 'help') { console.log(LAYOUT_HELP); return verb ? 0 : 2; }
  if (verb === 'list' || verb === 'ls') {
    const l = await call('GET', '/api/terminal/layout');
    if (noun === 'workspace') {
      const rows = l.workspaces.map((w: any) => ({ id: w.workspace_id, number: w.number, label: w.label, folder: w.folder, focused: !!w.focused, tabs: l.tabs.filter((t: any) => t.workspace_id === w.workspace_id).length }));
      out(rows, rows.length ? rows.map((w: any) => `${w.id.padEnd(5)} ${String(w.label).padEnd(24)} ${String(w.tabs).padStart(2)} tab${w.tabs === 1 ? ' ' : 's'}  ${w.folder}`).join('\n') : "Nothing is open in ShiftBoss's terminal.");
    } else if (noun === 'tab') {
      const rows = l.tabs.filter((t: any) => !flags.workspace || t.workspace_id === flags.workspace).map((t: any) => ({ id: t.tab_id, workspace: t.workspace_id, number: t.number, label: t.label, panes: t.pane_count, focused: !!t.focused }));
      out(rows, rows.map((t: any) => `${t.id.padEnd(5)} ${String(t.workspace).padEnd(5)} ${String(t.number).padStart(2)} ${String(t.label || '-').padEnd(24)} ${t.panes} pane${t.panes === 1 ? '' : 's'}`).join('\n') || 'No tabs.');
    } else {
      const rows = l.panes.filter((p: any) => (!flags.workspace || p.workspace_id === flags.workspace) && (!flags.tab || p.tab_id === flags.tab))
        .map((p: any) => ({ id: p.pane_id, tab: p.tab_id, workspace: p.workspace_id, name: p.name || null, label: p.label || null, kind: p.agent === 'claude' ? 'session' : 'terminal', status: p.agent === 'claude' ? p.status : null, cwd: p.cwd_now || p.cwd, focused: !!p.focused }));
      out(rows, rows.map((p: any) => `${p.id.padEnd(5)} ${p.tab.padEnd(5)} ${String(p.name || p.label || '-').padEnd(24)} ${(p.status ?? 'terminal').padEnd(9)} ${p.cwd}`).join('\n') || 'No panes.');
    }
    return 0;
  }
  if (verb === 'create' && noun !== 'pane') {
    const r = await call('POST', `/api/terminal/${noun}s`, { cwd: flags.cwd, label: flags.label, workspace: flags.workspace, env, focus });
    out(r, `${noun === 'workspace' ? r.workspace_id + ' with ' : ''}${r.tab_id}, pane ${r.pane_id}`);
    return 0;
  }
  if (verb === 'split' && noun === 'pane') {
    const id = need('pane', a1, 'usage: shiftboss pane split <p-id> [--direction right|down]');
    const dir = flags.direction ?? 'right';
    if (dir !== 'right' && dir !== 'down') throw new Usage('--direction is right or down');
    const r = await call('POST', `/api/terminal/panes/${id}/split`, { direction: dir, cwd: flags.cwd, label: flags.label, env, focus });
    out(r, `pane ${r.pane_id} in ${r.tab_id}`);
    return 0;
  }
  if (verb === 'read' && noun === 'pane') {
    const id = need('pane', a1, 'usage: shiftboss pane read <p-id> [--lines N] [--screen]');
    const q = new URLSearchParams({ ...(flags.lines ? { lines: flags.lines } : {}), ...(flags.screen === 'true' ? { source: 'screen' } : {}) });
    const r = await call('GET', `/api/terminal/panes/${id}/read?${q}`);
    if (json) out(r, ''); else process.stdout.write(r.text.endsWith('\n') ? r.text : r.text + '\n');
    return 0;
  }
  const dirFlag = (required: boolean, usage: string): string | undefined => {
    const d = flags.direction;
    if (d === undefined && !required) return undefined;
    if (!d || !['left', 'right', 'up', 'down'].includes(d)) throw new Usage(`${usage}\n(--direction is left, right, up or down)`);
    return d;
  };
  if (verb === 'focus' && noun === 'pane') {
    const usage = 'usage: shiftboss pane focus <p-id> [--direction left|right|up|down]';
    const id = need('pane', a1, usage);
    const direction = dirFlag(false, usage);
    const r = await call('POST', `/api/terminal/panes/${id}/focus`, direction ? { direction } : {});
    out(r, r.focused ? `showing ${r.focused}` : `no pane ${direction} of ${id}`);
    return 0;
  }
  if (verb === 'zoom' && noun === 'pane') {
    const id = need('pane', a1, 'usage: shiftboss pane zoom <p-id> [--on|--off|--toggle]');
    const mode = flags.on === 'true' ? 'on' : flags.off === 'true' ? 'off' : 'toggle';
    const r = await call('POST', `/api/terminal/panes/${id}/zoom`, { mode });
    out(r, r.zoomed ? `${id} is zoomed` : `${id} is not zoomed`);
    return 0;
  }
  if (verb === 'resize' && noun === 'pane') {
    const usage = 'usage: shiftboss pane resize <p-id> --direction left|right|up|down [--amount 0.05]';
    const id = need('pane', a1, usage);
    const direction = dirFlag(true, usage);
    const amount = flags.amount === undefined ? undefined : Number(flags.amount);
    if (amount !== undefined && !(amount > 0 && amount <= 1)) throw new Usage(`${usage}\n(--amount is a share of the tab: more than 0, at most 1)`);
    const r = await call('POST', `/api/terminal/panes/${id}/resize`, { direction, ...(amount !== undefined ? { amount } : {}) });
    out(r, r.changed ? `moved ${id}'s border ${direction}` : `${id} has no border to move ${direction}`);
    return 0;
  }
  if (verb === 'swap' && noun === 'pane') {
    const usage = 'usage: shiftboss pane swap <p-id> --with <p-id> | --direction left|right|up|down';
    const id = need('pane', a1, usage);
    const w = flags.with ? need('pane', flags.with, usage) : undefined;
    const direction = w ? undefined : dirFlag(true, usage);
    const r = await call('POST', `/api/terminal/panes/${id}/swap`, w ? { with: w } : { direction });
    out(r, r.swapped ? `swapped ${id} and ${r.with}` : `no pane ${direction} of ${id}`);
    return 0;
  }
  if ((verb === 'neighbour' || verb === 'neighbor') && noun === 'pane') {
    const usage = 'usage: shiftboss pane neighbour <p-id> --direction left|right|up|down';
    const id = need('pane', a1, usage);
    const direction = dirFlag(true, usage)!;
    const r = await call('GET', `/api/terminal/panes/${id}/neighbour?direction=${direction}`);
    out(r, r.neighbour ?? `no pane ${direction} of ${id}`);
    return r.neighbour || json ? 0 : 1;
  }
  if (verb === 'process' && noun === 'pane') {
    const id = need('pane', a1, 'usage: shiftboss pane process <p-id>');
    const r = await call('GET', `/api/terminal/panes/${id}/process`);
    out(r, [`shell ${r.shell_pid}`, ...r.foreground.map((f: any) => `${String(f.pid).padEnd(8)} ${f.argv.join(' ')}${f.cwd ? `   (${f.cwd})` : ''}`)].join('\n'));
    return 0;
  }
  if (verb === 'clear' && noun === 'pane') {
    const id = need('pane', a1, 'usage: shiftboss pane clear <p-id>');
    const r = await call('POST', `/api/terminal/panes/${id}/clear`, {});
    out(r, r.cleared ? `cleared ${id}` : `${id} shows a full-screen program: nothing to clear`);
    return 0;
  }
  if (verb === 'layout' && noun === 'tab') {
    const id = need('tab', a1, 'usage: shiftboss tab layout <t-id>');
    const r = await call('GET', `/api/terminal/tabs/${id}/layout`);
    const pct = (n: number) => `${Math.round(n * 100)}%`;
    out(r, [r.zoomed ? `zoomed on ${r.zoomed}` : r.manual ? 'arranged by hand' : 'side by side', ...r.boxes.map((b: any) => `${b.pane.padEnd(6)} at ${pct(b.x)},${pct(b.y)}  ${pct(b.w)} x ${pct(b.h)}`)].join('\n'));
    return 0;
  }
  if (verb === 'rename') {
    const id = need(noun, a1, `usage: shiftboss ${noun} rename <id> "<label>"`);
    const r = await call('POST', `/api/terminal/${noun}s/${id}/rename`, { label: a2 ?? '' });
    out(r, r.label ? `${id} is now ${r.label}` : `${id} has no name of its own now`);
    return 0;
  }
  if (verb === 'close') {
    const id = need(noun, a1, `usage: shiftboss ${noun} close <id> [--force]`);
    const r = await call('POST', `/api/terminal/${noun}s/${id}/close`, { force: flags.force === 'true' });
    out(r, `closed ${id}${noun === 'pane' ? '' : ` (${r.closed} pane${r.closed === 1 ? '' : 's'})`}`);
    return 0;
  }
  if (verb === 'move') {
    const id = need(noun, a1, `usage: shiftboss ${noun} move <id> ${noun === 'pane' ? '--tab <t-id> | --new-tab | --new-workspace' : '<position>'}`);
    const body = noun === 'pane'
      ? { tab: flags.tab, newTab: flags['new-tab'] === 'true', newWorkspace: flags['new-workspace'] === 'true', workspace: flags.workspace, label: flags.label }
      : { index: Number(a2) };
    if (noun !== 'pane' && !/^\d+$/.test(a2 ?? '')) throw new Usage(`usage: shiftboss ${noun} move <id> <position>   (0 is first)`);
    const r = await call('POST', `/api/terminal/${noun}s/${id}/move`, body);
    out(r, noun === 'pane' ? `${id} is in ${r.tab_id}` : `${id} is at ${r.index}`);
    return 0;
  }
  throw new Usage(LAYOUT_HELP);
}
