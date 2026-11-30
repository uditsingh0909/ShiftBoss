// HerdrDriver: the TerminalDriver over the herdr CLI, the terminal runtime ShiftBoss uses until its built-in core
// ships. The only file that runs the herdr binary. ShiftBoss reads state, focuses panes and submits prompts the user
// typed. A prompt in a herdr pane is answered only through `choose` (the owner's answer from the dashboard),
// with the same checks as the built-in host: the visible screen read again right before the key, the very prompt
// that was answered, read with confidence, one choice, the pane still blocked.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HANDOVER_MAX, inWorkspace, pickSplit, tabWithRoom, workspaceFor, type PaneInfo, type PaneRect, type TabInfo } from '../panes';
import { isStartupQuestion } from '../fleet';
import { answerText, promptKey, readPrompt, type ScreenPrompt } from './prompt';
import { promptText, refuseKeys, TerminalError, type ChooseRequest, type ChooseResult, type RuntimeCheck, type SpawnAgentOptions, type TerminalAgent, type TerminalDriver, type WorkspaceInfo } from './types';

const RAISE = join(import.meta.dir, 'raise-herdr.ps1');

/** Windows: bring the terminal hosting herdr to the front. Best effort; never throws. */
async function raiseHerdrWindow(): Promise<void> {
  if (process.platform !== 'win32' || !existsSync(RAISE)) return;
  try {
    const p = Bun.spawn(['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', RAISE], { stdout: 'ignore', stderr: 'ignore', windowsHide: true });
    const t = setTimeout(() => p.kill(), 8000);
    await p.exited; clearTimeout(t);
  } catch { /* the pane is focused either way */ }
}


class SplitUnreadable extends Error {}
/** A split was sent and may have happened: nothing else may be opened, or a bare shell is left behind. */
class SplitUncertain extends Error {}

/** herdr itself failed (not running, pane gone). */
export class HerdrError extends TerminalError {}

async function run(bin: string, args: string[], timeoutMs = 8000): Promise<string> {
  const proc = Bun.spawn([bin, ...args], { stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new HerdrError((err || out).trim() || `the terminal runtime (${args.slice(0, 2).join(' ')}) exited ${code}`);
  return out;
}

/**
 * `herdr workspace list` as { workspace_id, label }. The reply's shape is taken to follow `tab list` and `pane list`
 * ({ result: { workspaces: [...] } }); it has not been checked against a running herdr, so anything else gives an
 * empty list (a moved session then lands in the workspace of its folder) rather than an error.
 */
export function parseWorkspaceList(json: string): WorkspaceInfo[] {
  let data: any;
  try { data = JSON.parse(json); } catch { return []; }
  const list: unknown = data?.result?.workspaces ?? data?.workspaces;
  if (!Array.isArray(list)) return [];
  const out: WorkspaceInfo[] = [];
  for (const w of list) {
    const id = typeof w?.workspace_id === 'string' ? w.workspace_id : typeof w?.id === 'string' ? w.id : '';
    const label = [w?.label, w?.name, w?.title].find((v) => typeof v === 'string' && v.trim());
    if (id) out.push({ workspace_id: id, label: typeof label === 'string' ? label.trim() : '' });
  }
  return out;
}

export function parseAgentList(json: string, workspace: string): TerminalAgent[] {
  const data = JSON.parse(json);
  const agents: TerminalAgent[] = data?.result?.agents ?? [];
  return agents.filter((a) => a.agent === 'claude' && (!workspace || a.workspace_id === workspace));
}

/** Installed (on PATH, or the configured path exists) and answering `agent list`. */
export function herdrCheckSync(bin: string): RuntimeCheck {
  const installed = !!Bun.which(bin) || existsSync(bin);
  if (!installed) return { installed: false, answering: false, agents: 0, detail: `${bin} not found` };
  try {
    const r = Bun.spawnSync([bin, 'agent', 'list'], { stdout: 'pipe', stderr: 'pipe', timeout: 8000, windowsHide: true });
    if (r.exitCode !== 0) return { installed, answering: false, agents: 0, detail: (new TextDecoder().decode(r.stderr).trim() || new TextDecoder().decode(r.stdout).trim()).split('\n')[0].slice(0, 200) || `exit ${r.exitCode}` };
    return { installed, answering: true, agents: parseAgentList(new TextDecoder().decode(r.stdout), '').length, detail: 'ok' };
  } catch (e) { return { installed, answering: false, agents: 0, detail: (e as Error).message.slice(0, 200) }; }
}

/**
 * The checks before a person's answer is typed into a herdr pane, on the screen read just now (the same rules as the
 * built-in host's choose). Returns the choice, or throws an error with code 'changed' (the prompt is not the one that
 * was answered) or 'bad' (the answer does not fit it).
 */
export function chooseCheck(now: ScreenPrompt | null, want: unknown, n: number, text: string, blocked: boolean): ScreenPrompt['choices'][number] {
  const no = (why: string, code = 'changed') => Object.assign(new Error(why), { code });
  if (!now || !now.sure || now.multi) throw no('the pane does not show a prompt that can be answered from here');
  let same = false;
  try { same = !!want && promptKey(want as ScreenPrompt) === promptKey(now); } catch { same = false; }
  if (!same) throw no('the prompt on the screen is not the one that was answered');
  if (!blocked) throw no('the pane is not waiting on that prompt');
  const c = now.choices.find((x) => x.n === n);
  if (!c) throw no('that is not one of its options', 'bad');
  if (c.input && !text) throw no('that option needs the words to type', 'bad');
  if (text && !c.input && c.kind !== 'deny') throw no('words go only with a refusal or the free-text row', 'bad');
  return c;
}

export class HerdrDriver implements TerminalDriver {
  readonly kind = 'herdr';
  constructor(private bin: string) {}
  async check(): Promise<RuntimeCheck> { return herdrCheckSync(this.bin); }
  async list(workspace: string): Promise<TerminalAgent[]> {
    return parseAgentList(await run(this.bin, ['agent', 'list']), workspace);
  }
  async read(pane: string, lines = 40): Promise<string> {
    return run(this.bin, ['agent', 'read', pane, '--source', 'recent', '--lines', String(lines)]);
  }
  /** The pane's visible screen as text (what a prompt is read from). */
  async screen(pane: string): Promise<string> {
    return run(this.bin, ['agent', 'read', pane, '--source', 'visible']);
  }
  private async blocked(pane: string): Promise<boolean> {
    const a = parseAgentList(await run(this.bin, ['agent', 'list']), '').find((x) => x.pane_id === pane) as (TerminalAgent & { agent_status?: string }) | undefined;
    return a?.agent_status === 'blocked';
  }
  private choosing = new Map<string, Promise<unknown>>();
  canChoose(_pane: string): boolean { return true; }
  /** A person's answer to the prompt in a herdr pane: one at a time per pane, the screen checked before every key. */
  async choose(pane: string, req: ChooseRequest): Promise<ChooseResult> {
    const before = this.choosing.get(pane) ?? Promise.resolve();
    const mine = before.catch(() => {}).then(() => this.chooseNow(pane, req));
    this.choosing.set(pane, mine.catch(() => {}));
    return mine;
  }
  private async chooseNow(pane: string, req: ChooseRequest): Promise<ChooseResult> {
    const n = Number(req.n), text = answerText(req.text);
    const look = async () => readPrompt(await this.screen(pane));
    const now = await look();
    // herdr counts a permission prompt as blocked but not Claude's own question selector (the engine knows that one
    // from the transcript): for a question, the very question read again on the screen is the proof it waits.
    const c = chooseCheck(now, req.expect, n, text, now?.type === 'question' || await this.blocked(pane));
    await run(this.bin, ['agent', 'send-keys', pane, String(n)]);
    if (c.input) {
      // The digit only moved to the row that takes words: the same prompt, the pointer on that row? Then the words;
      // the same prompt still there? Then Enter. Anything else: nothing more is typed.
      const still = async (onRow: boolean) => {
        await Bun.sleep(250);
        const r = await look().catch(() => null);
        return !!r && r.type === now!.type && r.question === now!.question && r.choices.length === now!.choices.length && (!onRow || r.focus === n);
      };
      if (!(await still(true))) return { typed: true, text: false };
      await run(this.bin, ['pane', 'send-text', pane, text]);
      if (!(await still(false))) return { typed: true, text: false };
      await run(this.bin, ['agent', 'send-keys', pane, 'enter']);
      return { typed: true, text: true };
    }
    if (!text) return { typed: true, text: false };
    // Words with a refusal: once the prompt is gone, as an ordinary prompt (herdr refuses one into a blocked agent).
    for (let i = 0; i < 30; i++) {
      await Bun.sleep(200);
      if (!(await this.blocked(pane).catch(() => true))) {
        try { await this.prompt(pane, text); return { typed: true, text: true }; } catch { break; }
      }
    }
    return { typed: true, text: false };
  }
  async prompt(pane: string, text: string): Promise<void> {
    const clean = promptText(text);
    if (!clean.trim()) throw new Error('Empty prompt');
    await run(this.bin, ['agent', 'prompt', pane, clean]);
  }
  async focus(pane: string): Promise<void> {
    await run(this.bin, ['agent', 'focus', pane]);
    await raiseHerdrWindow();
  }
  async panes(workspace = ''): Promise<PaneInfo[]> {
    const ps: (PaneInfo & { workspace_id?: string })[] = JSON.parse(await run(this.bin, ['pane', 'list']))?.result?.panes ?? [];
    return ps.filter((p) => !workspace || p.workspace_id === workspace);
  }
  async tabs(workspace = ''): Promise<TabInfo[]> {
    const ts: TabInfo[] = JSON.parse(await run(this.bin, ['tab', 'list']))?.result?.tabs ?? [];
    return ts.filter((t) => !workspace || t.workspace_id === workspace);
  }
  async workspaces(): Promise<WorkspaceInfo[]> {
    return parseWorkspaceList(await run(this.bin, ['workspace', 'list']));
  }
  async layout(pane: string): Promise<PaneRect[]> {
    return JSON.parse(await run(this.bin, ['pane', 'layout', '--pane', pane]))?.result?.layout?.panes ?? [];
  }
  async renamePane(pane: string, label: string): Promise<void> { await run(this.bin, ['pane', 'rename', pane, label]); }
  async renameAgent(pane: string, name: string): Promise<void> { await run(this.bin, ['agent', 'rename', pane, name]); }
  async renameTab(tab: string, label: string): Promise<void> { await run(this.bin, ['tab', 'rename', tab, label]); }
  /** Move a live pane next to another one (in another tab). Nothing restarts. */
  async movePane(pane: string, tab: string, target: string, split: 'right' | 'down'): Promise<void> {
    await run(this.bin, ['pane', 'move', pane, '--tab', tab, '--target-pane', target, '--split', split, '--no-focus']);
  }
  /** Move a live pane into a tab of its own; returns that tab's id. */
  async movePaneToNewTab(pane: string, label: string): Promise<string> {
    await run(this.bin, ['pane', 'move', pane, '--new-tab', '--label', label, '--no-focus']);
    const p = (await this.panes()).find((x) => x.pane_id === pane);
    if (!p) throw new Error('the terminal runtime moved it but the pane is gone');
    return p.tab_id;
  }
  /**
   * Split `at` and return the new pane. Once the split is sent, a slow or unreadable reply is not trusted: the tab
   * is listed again and a pane that was not there before is the new one, so no bare shell is left behind unnoticed.
   */
  private async split(at: { pane: string; direction: 'right' | 'down' }, cwd: string, tab: string): Promise<string> {
    const before = new Set((await this.panes()).filter((p) => p.tab_id === tab).map((p) => p.pane_id));
    let refused = false; const t0 = Date.now();
    try {
      const out = JSON.parse(await run(this.bin, ['pane', 'split', at.pane, '--direction', at.direction, '--cwd', cwd, '--no-focus'], 20_000));
      const pane: string | undefined = out?.result?.pane?.pane_id;
      if (pane) return pane;
    } catch (e) { refused = e instanceof HerdrError && Date.now() - t0 < 15_000; } // a quick error is herdr saying no; a timeout is not
    // Look twice, a few seconds apart, for a split that landed late.
    for (let i = 0; i < 2; i++) {
      let now;
      try { now = await this.panes(); } catch { throw new SplitUncertain('the terminal runtime may have split a pane but did not say; look for a bare shell in the terminal'); }
      const fresh = now.find((p) => p.tab_id === tab && !before.has(p.pane_id));
      if (fresh) return fresh.pane_id;
      if (refused) break;
      await Bun.sleep(3000);
    }
    if (refused) throw new SplitUnreadable('the terminal runtime did not split the pane');
    throw new SplitUncertain('the terminal runtime may have split a pane but did not say; look for a bare shell in the terminal');
  }

  /**
   * Where a new session goes: with perTab > 1, a split of the newest Claude-only tab that has room
   * (the widest pane, split to the right, so sessions sit side by side); otherwise, or when every tab is full, a new tab.
   */
  private async placeNewPane(opts: { name: string; cwd: string; workspace?: string; perTab?: number; avoidTabs?: Set<string>; beside?: string }): Promise<{ pane: string; split: boolean }> {
    const workspace = opts.workspace;
    if (opts.beside) {
      try {
        const panes = await this.panes();
        const home = panes.find((p) => p.pane_id === opts.beside);
        const mates = home ? panes.filter((p) => p.tab_id === home.tab_id) : [];
        if (home && mates.length < HANDOVER_MAX && mates.every((p) => p.agent === 'claude')) {
          const at = pickSplit(await this.layout(home.pane_id));
          if (at) return { pane: await this.split(at, opts.cwd, home.tab_id), split: true };
        }
      } catch (e) { if (e instanceof SplitUncertain) throw e; /* nothing was split: use the usual rule */ }
    }
    if ((opts.perTab ?? 1) > 1) {
      try {
        const [allTabs, allPanes] = await Promise.all([this.tabs(), this.panes()]);
        // With no workspace set, share tabs in the one the owner is looking at; a new tab still goes to herdr's default.
        const ws = workspaceFor(allTabs, opts.workspace ?? '');
        const room = tabWithRoom(inWorkspace(allTabs, ws), inWorkspace(allPanes, ws), opts.perTab!, opts.avoidTabs);
        const at = room ? pickSplit(await this.layout(room.panes[0])) : null;
        if (at && room) return { pane: await this.split(at, opts.cwd, room.tab), split: true };
      } catch (e) { if (e instanceof SplitUncertain) throw e; /* no split happened: a tab of its own */ }
    }
    const tabArgs = ['tab', 'create', '--cwd', opts.cwd, '--label', opts.name, '--no-focus'];
    if (workspace) tabArgs.push('--workspace', workspace);
    const out = JSON.parse(await run(this.bin, tabArgs));
    const pane: string | undefined = out?.result?.root_pane?.pane_id;
    if (!pane) throw new Error('the terminal runtime did not return a pane for the new tab');
    return { pane, split: false };
  }

  /**
   * A Claude Code session in a new pane (see placeNewPane), labelled with its name. Returns the pane id. Waits
   * until Claude is ready for input. If Claude does not start in a split pane, the pane is closed again so no bare
   * shell is left in a shared tab (a startup question such as "trust this folder?" keeps it: the owner answers it).
   */
  async spawnAgent(opts: SpawnAgentOptions): Promise<string> {
    const { pane, split } = await this.placeNewPane(opts);
    try {
      try { await this.renamePane(pane, opts.name); } catch { /* the label is cosmetic */ }
      const startArgs = ['agent', 'start', opts.name, '--kind', 'claude', '--pane', pane, '--timeout', '60000'];
      const claudeArgs = [...(opts.model ? ['--model', opts.model] : []), ...(opts.resume ? ['--resume', opts.resume] : []), ...(opts.addDir ? ['--add-dir', opts.addDir] : [])];
      if (claudeArgs.length) startArgs.push('--', ...claudeArgs);
      await run(this.bin, startArgs, 70_000); // herdr waits up to 60 s for Claude to be ready
    } catch (e) {
      if (split && !isStartupQuestion((e as Error).message)) {
        let loading = false;
        try { loading = parseAgentList(await run(this.bin, ['agent', 'list']), '').some((a) => a.pane_id === pane); } catch { loading = true; } // unsure: leave it
        if (!loading) { try { await run(this.bin, ['pane', 'close', pane]); } catch { /* already gone */ } }
      }
      throw e;
    }
    return pane;
  }
  /**
   * Same as pressing Esc in the pane: stops the current turn. Esc on a permission prompt would deny it,
   * so this checks the pane's live status first and refuses while it is blocked (unlike `agent prompt`,
   * `send-keys` has no agent_blocked check of its own).
   */
  async interrupt(pane: string): Promise<void> {
    const live = parseAgentList(await run(this.bin, ['agent', 'list']), '').find((a) => a.pane_id === pane);
    const no = refuseKeys(live?.agent_status, 'interrupt'); if (no) throw no;
    await run(this.bin, ['agent', 'send-keys', pane, 'esc']);
  }
  /** Close a pane (its Claude session ends; the transcript stays, so it can be resumed). Refuses while it works or waits on a prompt. */
  async close(pane: string): Promise<void> {
    const live = parseAgentList(await run(this.bin, ['agent', 'list']), '').find((a) => a.pane_id === pane);
    const no = refuseKeys(live?.agent_status, 'close'); if (no) throw no;
    await run(this.bin, ['pane', 'close', pane]);
  }
}
