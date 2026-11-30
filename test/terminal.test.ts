// The terminal runtime sits behind one interface (server/terminal/driver.ts) so the built-in terminal core can
// replace herdr by changing server/terminal/ only. This file is the one test allowed to import the herdr driver.
import { givenTabName, moveStart, moveSummary, nestedIn, terminalStage } from '../server/move';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { HerdrDriver, parseAgentList, parseWorkspaceList } from '../server/terminal/herdr';
import { StubDriver } from '../server/terminal/stub';
import { BuiltinDriver, cleanLabel, startHostWindows, userShell, wmiSays } from '../server/terminal/builtin/driver';
import { listLines } from '../server/terminal/builtin/attach';
import { usableLoginShell } from '../server/terminal/builtin/shell';
import { speedLines, speedVerdict, summarize } from '../server/terminal/builtin/speed';
import { createDriver, herdrMissingNote, herdrPlaces, nameOf, PaneBlockedError, resolveHerdr, runtimeLine, terminalMode, type HerdrLookup, type TerminalDriver } from '../server/terminal/driver';

const ROOT = join(import.meta.dir, '..');
const SCAN = ['server', 'web', 'shared', 'cli', 'mcp', 'scripts', 'install', 'npm', 'desktop/src-tauri/src', 'desktop/ui', 'test'];
const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', '.git']);
const SOURCE = /\.(ts|tsx|js|cjs|mjs|sh|ps1|rs|html)$/;

function files(dir: string): string[] {
  let out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (SKIP_DIRS.has(n)) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out = out.concat(files(p));
    else if (SOURCE.test(n)) out.push(p);
  }
  return out;
}

/** What only server/terminal/ may do: import a runtime's own module, run its binary, or read the binary's path. */
const RULES: [string, RegExp][] = [
  ['imports a terminal runtime module directly (use server/terminal/driver)', /from\s+['"][^'"]*(?:terminal\/herdr|\/herdr)(?:\.ts)?['"]|import\(\s*['"][^'"]*(?:terminal\/herdr|\/herdr)(?:\.ts)?['"]/],
  ['runs the herdr binary (go through the TerminalDriver)', /(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|\bsh|\bhas|\brun)\s*\(\s*\[?\s*['"`]herdr(?:\.exe)?['"`]/],
  ['runs the herdr binary in a script (go through the TerminalDriver)', /^\s*(?:&\s*)?herdr(?:\.exe)?\s+(?:agent|pane|tab|workspace)\b/m],
  ['reads the herdr binary path (only the driver uses cfg.herdrBin)', /\bherdrBin\b/],
  ['imports the built-in terminal core directly (use server/terminal/driver)', /from\s+['"][^'"]*terminal\/builtin\/|import\(\s*['"][^'"]*terminal\/builtin\//],
];
const ALLOWED = (rel: string) => rel.startsWith('server/terminal/') || rel === 'test/terminal.test.ts' || rel === 'test/herdr-choose.test.ts' || rel === 'test/terminal-core.test.ts' || rel === 'server/config.ts';

describe('terminal driver boundary', () => {
  test('nothing outside server/terminal/ imports herdr or runs its binary', () => {
    const bad: string[] = [];
    for (const d of SCAN) for (const f of files(join(ROOT, d))) {
      const rel = relative(ROOT, f).replace(/\\/g, '/');
      if (ALLOWED(rel)) continue;
      const text = readFileSync(f, 'utf8');
      for (const [why, re] of RULES) if (re.test(text)) bad.push(`${rel}: ${why}`);
    }
    expect(bad).toEqual([]);
  });

  test('the rules catch what they should', () => {
    const hit = (s: string) => RULES.some(([, re]) => re.test(s));
    expect(hit("import { Herdr } from './herdr';")).toBe(true);
    expect(hit("import { HerdrDriver } from '../server/terminal/herdr';")).toBe(true);
    expect(hit("await import('./terminal/herdr')")).toBe(true);
    expect(hit("Bun.spawn(['herdr', 'agent', 'list'])")).toBe(true);
    expect(hit("spawnSync('herdr', ['agent', 'list'])")).toBe(true);
    expect(hit("const h = has('herdr', ['agent', 'list']);")).toBe(true);
    expect(hit('herdr agent list')).toBe(true);
    expect(hit('new X(cfg.herdrBin)')).toBe(true);
    expect(hit("import { BuiltinDriver } from '../server/terminal/builtin/driver';")).toBe(true);
    expect(hit("await import('../server/terminal/builtin/host')")).toBe(true);
    expect(hit("import { createDriver } from './terminal/driver';")).toBe(false);
    expect(hit("api('POST', '/api/herdr/tidy')")).toBe(false);
  });

  test('both drivers implement every TerminalDriver method', () => {
    const methods = ['check', 'list', 'read', 'panes', 'tabs', 'layout', 'spawnAgent', 'prompt', 'interrupt', 'focus', 'close', 'renamePane', 'renameAgent', 'renameTab', 'movePane', 'movePaneToNewTab'];
    const drivers: TerminalDriver[] = [new HerdrDriver('herdr'), new BuiltinDriver({ dir: '/nonexistent' })];
    for (const d of drivers) for (const m of methods) expect(typeof (d as any)[m]).toBe('function');
    expect(drivers.map((d) => d.kind)).toEqual(['herdr', 'builtin']);
  });

  test('a missing runtime is one plain line with how to install it, never the runtime\'s name first', async () => {
    const c = await new HerdrDriver('/nonexistent/terminal-runtime-bin').check();
    expect(c).toMatchObject({ installed: false, answering: false });
    const line = runtimeLine(c)!;
    expect(line).toMatch(/^The terminal runtime is not available \(.*\)\. Update ShiftBoss \(shiftboss update\) for the built-in terminal, or install herdr from https:\/\//);
    expect(line.split('\n').length).toBe(1);
    expect(runtimeLine({ installed: true, answering: true, agents: 2, detail: 'ok' })).toBeNull();
    expect(runtimeLine({ installed: true, answering: false, agents: 0, detail: 'socket refused' })).toMatch(/installed but not answering \(socket refused\)/);
  });
});

describe('HerdrDriver', () => {
  test('workspaces with their names; a reply of another shape is an empty list, never an error', () => {
    expect(parseWorkspaceList(JSON.stringify({ result: { workspaces: [{ workspace_id: 'w5', label: 'whizo-ai', number: 1 }, { workspace_id: 'w6', label: '' }, { label: 'no id' }] } })))
      .toEqual([{ workspace_id: 'w5', label: 'whizo-ai' }, { workspace_id: 'w6', label: '' }]);
    expect(parseWorkspaceList(JSON.stringify({ result: { workspaces: [{ id: 'w1', name: ' api ' }] } }))).toEqual([{ workspace_id: 'w1', label: 'api' }]);
    for (const odd of ['', 'not json', '{}', '{"result":{"workspaces":"x"}}', '[]', 'null']) expect(parseWorkspaceList(odd)).toEqual([]);
  });

  test('keeps only claude panes in the workspace', () => {
    const json = JSON.stringify({ result: { agents: [
      { agent: 'claude', agent_status: 'idle', cwd: 'D:\\', focused: false, pane_id: 'w5:p1', terminal_title_stripped: 'billing', workspace_id: 'w5' },
      { agent: 'claude', agent_status: 'idle', cwd: 'D:\\', focused: false, pane_id: 'w6:p1', terminal_title_stripped: 'other', workspace_id: 'w6' },
      { agent: 'shell', agent_status: 'idle', cwd: 'D:\\', focused: false, pane_id: 'w5:p2', workspace_id: 'w5' },
    ] } });
    const a = parseAgentList(json, 'w5');
    expect(a.map(nameOf)).toEqual(['billing']);
    expect(parseAgentList(json, '').length).toBe(2);
    expect(nameOf({ ...a[0], name: 'intake', terminal_title_stripped: 'Rename intake' })).toBe('intake');
  });
});

describe('StubDriver (test only)', () => {
  test('only SHIFTBOSS_TERMINAL=stub selects it', () => {
    const was = process.env.SHIFTBOSS_TERMINAL;
    try {
      delete process.env.SHIFTBOSS_TERMINAL;
      expect(createDriver({ herdrBin: 'herdr', terminal: 'herdr' }).kind).toBe('herdr');
      expect(createDriver({ herdrBin: 'herdr', dataDir: tmpdir() }).kind).toBe('builtin');
      process.env.SHIFTBOSS_TERMINAL = 'stub';
      expect(createDriver({ herdrBin: 'herdr', dataDir: tmpdir() }).kind).toBe('stub');
    } finally { if (was === undefined) delete process.env.SHIFTBOSS_TERMINAL; else process.env.SHIFTBOSS_TERMINAL = was; }
  });

  test('serves fixed sessions, records keys instead of typing, and never types into a blocked pane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hj-stub-'));
    try {
      const d = new StubDriver(dir, dir);
      const list = await d.list();
      expect(list.map((a) => [nameOf(a), a.agent_status])).toEqual([['lead', 'idle'], ['billing', 'working'], ['ops', 'blocked']]);
      const pane = (n: string) => list.find((a) => nameOf(a) === n)!.pane_id;
      await d.prompt(pane('lead'), 'hello\u001b[201~');
      await expect(d.prompt(pane('ops'), 'yes')).rejects.toBeInstanceOf(PaneBlockedError);
      await expect(d.interrupt(pane('ops'))).rejects.toBeInstanceOf(PaneBlockedError);
      await expect(d.close(pane('billing'))).rejects.toThrow(/working/);
      const p = await d.spawnAgent({ name: 'fresh', cwd: dir });
      await d.prompt(p, 'first');
      const log = readFileSync(join(dir, 'stub-terminal.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(log.map((l) => [l.op, l.name, l.text])).toEqual([['prompt', 'lead', 'hello[201~'], ['spawn', 'fresh', undefined], ['prompt', 'fresh', 'first']]);
      // The control file sets the sessions while it runs.
      writeFileSync(join(dir, 'stub-terminal.json'), JSON.stringify({ agents: [{ name: 'lead', status: 'blocked' }, { name: 'ops', status: 'idle' }] }));
      expect((await d.list()).map((a) => [nameOf(a), a.agent_status])).toEqual([['lead', 'blocked'], ['ops', 'idle']]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('finding herdr without the shell PATH', () => {
  // A background service starts with a short PATH: `which` finds nothing, the files are still there.
  const lookup = (files: string[], platform: NodeJS.Platform = 'linux', home = '/home/sam', env: Record<string, string | undefined> = {}): HerdrLookup =>
    ({ which: () => null, exists: (p) => files.includes(p), home, platform, env });

  test('a service with a minimal PATH still finds herdr in the usual folders', () => {
    expect(resolveHerdr('herdr', lookup(['/home/sam/.local/bin/herdr']))).toBe('/home/sam/.local/bin/herdr');
    expect(resolveHerdr('herdr', lookup(['/home/sam/.cargo/bin/herdr']))).toBe('/home/sam/.cargo/bin/herdr');
    expect(resolveHerdr('herdr', lookup(['/opt/homebrew/bin/herdr'], 'darwin', '/Users/sam'))).toBe('/opt/homebrew/bin/herdr');
    expect(resolveHerdr('herdr', lookup(['/home/linuxbrew/.linuxbrew/bin/herdr']))).toBe('/home/linuxbrew/.linuxbrew/bin/herdr');
  });
  test('Windows: herdr.exe under the user profile', () => {
    const l = lookup(['C:\\Users\\Sam\\.cargo\\bin\\herdr.exe'], 'win32', 'C:\\Users\\Sam', { LOCALAPPDATA: 'C:\\Users\\Sam\\AppData\\Local' });
    expect(resolveHerdr('herdr', l)).toBe('C:\\Users\\Sam\\.cargo\\bin\\herdr.exe');
    expect(herdrPlaces(l)).toContain('C:\\Users\\Sam\\AppData\\Local\\herdr');
  });
  test('PATH wins when it has herdr; a configured path is that file or nothing', () => {
    expect(resolveHerdr('herdr', { ...lookup(['/home/sam/.local/bin/herdr']), which: () => '/usr/bin/herdr' })).toBe('/usr/bin/herdr');
    expect(resolveHerdr('/opt/tools/herdr', lookup(['/opt/tools/herdr']))).toBe('/opt/tools/herdr');
    expect(resolveHerdr('/opt/tools/herdr', lookup(['/home/sam/.local/bin/herdr']))).toBeNull();
    expect(resolveHerdr('herdr', lookup([]))).toBeNull();
  });
  test('the default mode keeps herdr on a platform not yet verified when it is only in a usual folder', () => {
    const l = lookup(['/opt/homebrew/bin/herdr'], 'darwin', '/Users/sam');
    expect(terminalMode({ herdrBin: 'herdr' }, 'darwin', (bin) => !!resolveHerdr(bin, l))).toBe('herdr');
  });
  test('herdr in use but not found is said out loud, not shown as zero sessions', () => {
    const used = lookup(['/home/sam/.config/herdr']);
    expect(herdrMissingNote({ herdrBin: 'herdr' }, used)).toContain('sessions running in herdr are not listed');
    expect(herdrMissingNote({ herdrBin: 'herdr' }, used)).toContain('"herdrBin"');
    // nothing to say: herdr found, herdr never used here, or built-in only by choice
    expect(herdrMissingNote({ herdrBin: 'herdr' }, lookup(['/home/sam/.config/herdr', '/home/sam/.local/bin/herdr']))).toBeNull();
    expect(herdrMissingNote({ herdrBin: 'herdr' }, lookup([]))).toBeNull();
    expect(herdrMissingNote({ herdrBin: 'herdr', terminal: 'builtin' }, used)).toBeNull();
  });
});

describe('after login: bringing sessions into ShiftBoss\'s terminal', () => {
  test('where a computer stands: chosen otherwise, to be tried first, or ready', () => {
    // Linux (verified): ready, herdr or not
    expect(terminalStage({ verified: true, hasHerdr: true, proven: false })).toBe('ready');
    // Windows or macOS with herdr: tried on this computer first, then ready
    expect(terminalStage({ verified: false, hasHerdr: true, proven: false })).toBe('check');
    expect(terminalStage({ verified: false, hasHerdr: true, proven: true })).toBe('ready');
    // no herdr there: the built-in terminal is what it has
    expect(terminalStage({ verified: false, hasHerdr: false, proven: false })).toBe('ready');
    // the owner's own choice in the config is never second-guessed
    expect(terminalStage({ configured: 'herdr', verified: true, hasHerdr: true, proven: true })).toBe('other');
    expect(terminalStage({ configured: 'builtin', verified: false, hasHerdr: true, proven: false })).toBe('ready');
  });
  test('no question: one line says the sessions are coming over, and what happens to the idle and the busy ones', () => {
    expect(moveStart([{ wait: null }, { wait: null }, { wait: 'it is working' }])).toBe("Bringing the 3 sessions that still run in herdr into ShiftBoss's terminal. Each restarts there as the same session, with its history. 2 move now, and the other 1 by itself once free.");
    expect(moveStart([{ wait: null }])).toContain('the 1 session that still runs in herdr');
    expect(moveStart([{ wait: null }])).toContain('It moves now.');
    expect(moveStart([{ wait: 'x' }, { wait: 'y' }])).toContain('They are busy, so each moves by itself once it is free.');
    expect(moveStart([{ wait: null }, { wait: null }])).not.toContain('?');
  });
  test('what the move did, in one line', () => {
    expect(moveSummary([{ result: 'moved' }, { result: 'moved' }], false)).toBe('2 moved.');
    expect(moveSummary([{ result: 'moved' }, { result: 'waiting', why: 'it is working' }], true)).toBe('1 moved, 1 waits until free and then moves by itself.');
    expect(moveSummary([{ result: 'waiting' }, { result: 'waiting' }], false)).toBe('0 moved, 2 wait until free.');
    expect(moveSummary([{ result: 'moved' }, { result: 'failed', why: 'a question appeared' }], false)).toBe('1 moved, 1 could not be moved (a question appeared) and stays where it is.');
  });
});

describe('a plain terminal (the full-screen view\'s new tab)', () => {
  test('runs the person\'s own shell', () => {
    expect(userShell('linux', { SHELL: '/usr/bin/zsh' })).toEqual(['/usr/bin/zsh']);
    expect(userShell('linux', {})).toEqual(['/bin/sh']); // a service started without SHELL
    expect(userShell('darwin', { SHELL: '/bin/zsh' })).toEqual(['/bin/zsh', '-l']); // terminals on macOS start a login shell
    expect(userShell('win32', {}, () => true)).toEqual(['pwsh.exe', '-NoLogo']);
    expect(userShell('win32', {}, () => false)).toEqual(['powershell.exe', '-NoLogo']);
    expect(userShell('linux', { SHELL: '/bin/bash', SHIFTBOSS_SHELL: ' fish ' })).toEqual(['fish']);
  });
  test('a label is one clean line', () => {
    expect(cleanLabel('  api   work \n')).toBe('api work');
    expect(cleanLabel('a\u001b[31mb')).toBe('a [31mb');
    expect(cleanLabel(undefined)).toBe('');
    expect(cleanLabel('x'.repeat(80))).toHaveLength(40);
  });
});

describe('what the other terminal really reports (captured from it, 0.9.5)', () => {
  // `workspace list` and `tab list` as printed by the real program in a throwaway home: two workspaces, one renamed
  // by hand, a tab named "build" and two tabs nobody named.
  const WORKSPACES = '{"id":"cli:workspace:list","result":{"type":"workspace_list","workspaces":[{"active_tab_id":"w1:t2","agent_status":"unknown","focused":false,"label":"whizo-ai","number":1,"pane_count":2,"tab_count":2,"workspace_id":"w1"},{"active_tab_id":"w2:t1","agent_status":"unknown","focused":true,"label":"my space","number":2,"pane_count":1,"tab_count":1,"workspace_id":"w2"}]}}';
  const TABS = [{ label: '1', number: 1, tab_id: 'w1:t1' }, { label: 'build', number: 2, tab_id: 'w1:t2' }, { label: '1', number: 1, tab_id: 'w2:t1' }];
  test('its workspaces are read with their names', () => {
    expect(parseWorkspaceList(WORKSPACES).map((w) => [w.workspace_id, w.label])).toEqual([['w1', 'whizo-ai'], ['w2', 'my space']]);
  });
  test('a tab nobody named carries its number as the label there: it is unnamed here', () => {
    expect(TABS.map((t) => givenTabName(t.label, t.number))).toEqual([undefined, 'build', undefined]);
    expect(givenTabName('2', 1)).toBe('2'); // a tab the person really called "2"
    expect(givenTabName('  ', 3)).toBeUndefined();
    expect(givenTabName(undefined, undefined)).toBeUndefined();
    expect(givenTabName('api', undefined)).toBe('api');
  });
});

describe('shiftboss terminal list', () => {
  const tabs = [{ tab_id: 't1', workspace_id: 'w1', number: 1, label: '' }, { tab_id: 't2', workspace_id: 'w1', number: 2, label: 'build' }, { tab_id: 't3', workspace_id: 'w2', number: 1, label: '' }];
  const panes = [
    { pane_id: 'p1', tab_id: 't1', workspace_id: 'w1', name: '', label: 'terminal', agent: 'shell', status: 'idle', attached: 0, cwd: '/work/acme', cwd_now: '/work/acme/src' },
    { pane_id: 'p2', tab_id: 't2', workspace_id: 'w1', name: 'acme', label: 'acme', agent: 'claude', status: 'working', attached: 1, cwd: '/work/acme' },
    { pane_id: 'p3', tab_id: 't3', workspace_id: 'w2', name: '', label: 'terminal', agent: 'shell', status: 'idle', attached: 0, cwd: '/work/site' },
  ];
  test('groups panes under their workspace and says what runs in each', () => {
    const lines = listLines({ workspaces: [{ workspace_id: 'w1', number: 1, label: 'acme' }, { workspace_id: 'w2', number: 2, label: 'site' }], tabs, panes });
    expect(lines).toEqual([
      'acme',
      '  p1    terminal                 terminal  tab 1              /work/acme/src',
      '  p2    acme                     working   tab 2 build        attached /work/acme',
      '',
      'site',
      '  p3    terminal                 terminal  tab 1              /work/site',
    ]);
  });
  test('a host that knows no workspaces is listed flat', () => {
    expect(listLines({ tabs, panes: panes.slice(0, 1) })).toEqual(['p1    terminal                 terminal  tab 1              /work/acme/src']);
  });
});

describe('starting the terminal host on Windows: a detached background process, else through WMI', () => {
  // A stand-in for spawn. The host "comes up" after the detached start, after WMI's, or never; WMI's PowerShell
  // exits with `wmiCode`.
  const world = (o: { upAfter: 'detached' | 'wmi' | 'never'; wmiCode?: number | null; wmiErr?: string; spawnThrows?: string }) => {
    const calls: { cmd: string; args: string[]; opts: any }[] = [];
    let up = false;
    const run: any = (cmd: string, args: string[], opts: any) => {
      calls.push({ cmd, args, opts });
      const on: Record<string, (x: any) => void> = {};
      const child: any = { on: (ev: string, f: (x: any) => void) => { on[ev] = f; return child; }, unref() {}, kill() {}, stderr: { on: (_e: string, f: (d: Buffer) => void) => { if (o.wmiErr) queueMicrotask(() => f(Buffer.from(o.wmiErr!))); } } };
      if (cmd === 'powershell.exe') queueMicrotask(() => queueMicrotask(() => { if (o.wmiCode === 0 && o.upAfter === 'wmi') up = true; on.exit?.(o.wmiCode ?? null); }));
      else { if (o.spawnThrows) throw new Error(o.spawnThrows); if (o.upAfter === 'detached') up = true; }
      return child;
    };
    return { calls, opts: { up: () => up, run, sleep: async () => {}, waitMs: 400, wmiWaitMs: 400 } };
  };
  const cmd = ['C:\\bin\\shiftboss.exe', '__terminal-host', 'C:\\data\\terminal'];
  test('the normal way: a detached, hidden process of the caller; WMI is not touched', async () => {
    const w = world({ upAfter: 'detached' });
    expect(await startHostWindows(cmd, 'C:\\data\\terminal', w.opts)).toEqual({ how: 'detached', note: 'started as a background process' });
    expect(w.calls).toEqual([{ cmd: 'C:\\bin\\shiftboss.exe', args: ['__terminal-host', 'C:\\data\\terminal'], opts: { detached: true, stdio: 'ignore', windowsHide: true, cwd: 'C:\\data\\terminal' } }]);
  });
  test('it does not come up that way: WMI is the second try, and the note says so', async () => {
    const w = world({ upAfter: 'wmi', wmiCode: 0 });
    expect(await startHostWindows(cmd, 'C:\\data\\terminal', w.opts)).toEqual({ how: 'wmi', note: 'as a background process it did not come up; started through WMI instead' });
    expect(w.calls.map((c) => c.cmd)).toEqual(['C:\\bin\\shiftboss.exe', 'powershell.exe']);
    expect(w.calls[1].args.at(-1)).toContain('CreateFlags=[uint32]8'); // DETACHED_PROCESS there too
  });
  test('neither way brings one up: said plainly, with why the process could not start and what WMI answered', async () => {
    const w = world({ upAfter: 'never', wmiCode: 2, wmiErr: 'Access denied \r\n at line 1', spawnThrows: 'ENOENT' });
    const r = await startHostWindows(cmd, 'C:\\data\\terminal', w.opts);
    expect(r).toEqual({ how: null, note: 'as a background process it did not come up (ENOENT), and through WMI neither (WMI: access denied: Access denied at line 1)' });
  });
  test('WMI says it created the host but none comes up: still a failure, with WMI\'s answer', async () => {
    const w = world({ upAfter: 'never', wmiCode: 0 });
    const r = await startHostWindows(cmd, 'C:\\data\\terminal', w.opts);
    expect(r.how).toBeNull();
    expect(r.note).toBe('as a background process it did not come up, and through WMI neither (WMI: created)');
  });
  test('what WMI answered, in words', () => {
    expect(wmiSays(0)).toBe('created');
    expect(wmiSays(2, 'ignored when it is only noise?')).toBe('access denied: ignored when it is only noise?');
    expect(wmiSays(77)).toBe('code 77');
    expect(wmiSays(null, ' timed  out ')).toBe('no answer in time: timed out');
    expect(wmiSays(0, 'a warning')).toBe('created');
  });
});

describe('shiftboss terminal speed', () => {
  test('the middle and the slowest of the times', () => {
    expect(summarize([5, 1, 9, 3])).toEqual({ median: 5, worst: 9 });
    expect(summarize([])).toBeNull();
  });
  test('one line per measurement, with the numbers in a column', () => {
    expect(speedLines([{ what: 'a typed key coming back from the shell', ms: 1.24, note: 'slowest of 26: 2 ms' }, { what: 'starting the program (shiftboss --version)', ms: 812.4 }, { what: 'x', ms: null }])).toEqual([
      '     1.2 ms  a typed key coming back from the shell  (slowest of 26: 2 ms)',
      '     812 ms  starting the program (shiftboss --version)',
      '   (failed)  x',
    ]);
  });
  test('what the numbers mean', () => {
    const rows = (key: number | null, start: number) => [{ what: 'starting the program (shiftboss --version)', ms: start }, { what: 'a typed key coming back from the shell', ms: key }];
    expect(speedVerdict(rows(2, 30))).toBe("A typed key comes back in well under a blink: ShiftBoss's own part is not what makes typing feel slow here.");
    expect(speedVerdict(rows(35, 30))).toContain('long enough to notice');
    expect(speedVerdict(rows(180, 30))).toContain("inside ShiftBoss's terminal on this computer");
    expect(speedVerdict(rows(2, 900))).toContain('takes 900 ms just to start');
    expect(speedVerdict(rows(null, 30))).toContain('could not be measured');
  });
});

describe('the login shell from the user database is used only when it is a shell', () => {
  test('a placeholder, a no-login program or a missing file is not', () => {
    const exists = (p: string) => ['/bin/bash', '/usr/sbin/nologin', '/bin/false'].includes(p);
    expect(usableLoginShell('/bin/bash', exists)).toBe(true);
    expect(usableLoginShell('unknown', exists)).toBe(false); // what a system with no entry for the user answers
    expect(usableLoginShell('', exists)).toBe(false);
    expect(usableLoginShell('/usr/sbin/nologin', exists)).toBe(false);
    expect(usableLoginShell('/bin/false', exists)).toBe(false);
    expect(usableLoginShell('/opt/gone/zsh', exists)).toBe(false);
  });
});

describe('shiftboss opened inside a terminal manager', () => {
  test('inside the other terminal app, inside ShiftBoss itself, or in a plain window', () => {
    expect(nestedIn({ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3' })).toBe('other');
    expect(nestedIn({ HERDR_PANE_ID: 'w1:p3' })).toBe('other');
    expect(nestedIn({ SHIFTBOSS_PANE: 'p4' })).toBe('shiftboss');
    expect(nestedIn({ SHIFTBOSS_PANE: 'p4', HERDR_ENV: '1' })).toBe('shiftboss');
    expect(nestedIn({ TERM: 'xterm-256color', HERDR_ENV: '0' })).toBeNull();
    expect(nestedIn({})).toBeNull();
  });
});
