// Stage 6: the first batch of the re-audit after 0.12. The view opens where the owner was; through the pure rules, and
// the real view against a real host in a temporary folder (the stand-in for the local API answers what the view asks).
import { afterAll, describe, expect, test } from 'bun:test';
import { version as PKG_VERSION } from '../package.json';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Terminal } from '@xterm/headless';
import { openHost } from '../server/terminal/tui/app';
import { openingPane, parsePrefs, parseWhere, PREFS_FILE } from '../server/terminal/tui/prefs';
import { hostFlagArgs, hostLogger, isPeFile, KEEPS_VIEW_REVISION, readHostFlags, RESUME_GAP_MS, treeKillCommand } from '../server/terminal/driver';
import { inputMessages, pasteCrlf } from '../server/terminal/tui/keys';
import { readdirSync } from 'node:fs';
import { GIT_STATUS_ARGS, GitWatch, gitFolderOk, parseGitStatus } from '../server/gitstatus';
import { realGit } from '../server/worktree';
import { drawConfirm, drawNote, drawRail, drawSide, noDialog } from '../server/terminal/tui/draw';
import { closeQuestion } from '../server/terminal/tui/close';
import { tuiSetting, tuiSettingProblems } from '../server/terminal/tui/tuiset';
import { IDLE_HOLD_MS, screenSignals, settleStatus, titleWorking } from '../server/terminal/driver';
import { Grid } from '../server/terminal/tui/grid';
import { pickTheme } from '../server/terminal/tui/theme';
import { gitRowText, readGitRow, type SpaceRow } from '../server/terminal/tui/sidebar';
import { edgeScrollLines, isDoubleClick, wordSpan } from '../server/terminal/tui/select';
import { HOST_REVISION, HostConnection, hostCommand, layoutText, parseLayout, pidAlive, readHostInfo, readLayout, restorePlan, userShell } from '../server/terminal/driver';
import { checkConfig } from '../server/config';

const isWin = process.platform === 'win32';
const ROOT = join(import.meta.dir, '..');

export async function until<T>(what: string, f: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try { const v = await f(); if (v) return v as T; } catch (e) { last = e; }
    await Bun.sleep(40);
  }
  throw new Error(`timed out waiting for ${what}${last ? ': ' + (last as Error).message : ''}`);
}

describe('where the view opens: the rules', () => {
  test('the pane the host says has the focus, else the one of last time when it is still there, else none', () => {
    const panes = [{ pane_id: 'p1' }, { pane_id: 'p2', focused: true }, { pane_id: 'p3' }];
    expect(openingPane(panes, { pane: 'p3', tabs: {}, focus: {} })).toBe('p2');
    expect(openingPane([{ pane_id: 'p1' }, { pane_id: 'p3' }], { pane: 'p3', tabs: {}, focus: {} })).toBe('p3');
    expect(openingPane([{ pane_id: 'p1' }], { pane: 'p3', tabs: {}, focus: {} })).toBeNull();
    expect(openingPane([{ pane_id: 'p1' }])).toBeNull();
  });

  test('`where` in tui.json is checked: ids of the host\'s shape only', () => {
    expect(parseWhere({ pane: 'p4', tabs: { w1: 't2', bad: 't3', w2: 'x' }, focus: { t2: 'p4', t3: 7 } })).toEqual({ pane: 'p4', tabs: { w1: 't2' }, focus: { t2: 'p4' } });
    expect(parseWhere({ pane: '../p4' })).toBeUndefined();
    expect(parseWhere('p4')).toBeUndefined();
    expect(parsePrefs(JSON.stringify({ side: 'open', where: { pane: 'p9', tabs: {}, focus: {} } })).where).toEqual({ pane: 'p9', tabs: {}, focus: {} });
    expect(parsePrefs('{}').where).toBeUndefined();
  });
});

// ---------- the real view against a real host ----------

const base = isWin ? '' : mkdtempSync(join(tmpdir(), 'hj-s6-'));
const dir = join(base, 'terminal');
const work = join(base, 'work');
let hostProc: ReturnType<typeof Bun.spawn> | null = null;
let api: ReturnType<typeof Bun.serve> | null = null;
const COLS = 112, ROWS = 22;
const shellEnv = { PS1: '$ ', ENV: '', HISTFILE: '/dev/null' };

afterAll(async () => {
  if (isWin) return;
  try { const c = await openHost(dir); await c?.call('stop', { force: true }); c?.close(); } catch { /* already gone */ }
  await Bun.sleep(150);
  try { hostProc?.kill('SIGKILL'); } catch { /* gone */ }
  api?.stop(true);
  rmSync(base, { recursive: true, force: true });
});

export function startView(port: number, dataDir: string, cwd: string, env: Record<string, string> = {}) {
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  let raw = '';
  const proc = Bun.spawn([process.execPath, join(ROOT, 'cli', 'shiftboss.ts'), 'tui'], {
    cwd,
    env: { ...process.env, SHIFTBOSS_DATA_DIR: dataDir, SHIFTBOSS_PORT: String(port), SHIFTBOSS_TERMINAL: 'builtin', SHIFTBOSS_TUI_PREFIX: '', SHIFTBOSS_TUI_SOUND: '0', TERM: 'xterm-256color', COLORTERM: 'truecolor', ...env },
    terminal: { cols: COLS, rows: ROWS, data: (_t, d) => { raw += Buffer.from(d).toString('latin1'); term.write(d); } },
  });
  term.onData((d) => { try { proc.terminal!.write(d); } catch { /* closed */ } });
  const lines = () => { const b = term.buffer.active; return Array.from({ length: ROWS }, (_, y) => (b.getLine(b.baseY + y)?.translateToString(true) ?? '').replace(/ +$/, '')); };
  const mouse = (button: number, x: number, y: number, up = true) => proc.terminal!.write(`\x1b[<${button};${x + 1};${y + 1}M` + (up ? `\x1b[<${button};${x + 1};${y + 1}m` : ''));
  return {
    proc, term, lines, raw: () => raw,
    screen: () => lines().join('\n'),
    type: (s: string) => proc.terminal!.write(s),
    shows: (text: string | RegExp, ms?: number) => until(`the screen to show ${text}`, () => (typeof text === 'string' ? lines().join('\n').includes(text) : text.test(lines().join('\n'))), ms),
    click: (x: number, y: number) => mouse(0, x, y),
    mouse,
  };
}

describe.skipIf(isWin)('the view opens where the owner was', () => {
  const gitWatch = new GitWatch(realGit);
  afterAll(() => gitWatch.stop());
  let c: NonNullable<Awaited<ReturnType<typeof openHost>>>;
  const shells: string[] = [];
  let view: ReturnType<typeof startView>;
  const read = async (id: string) => String((await c.call('read', { pane: id, lines: 50 })).text);
  const attached = async () => Object.fromEntries(((await c.call('list')).panes as any[]).map((p) => [p.pane_id, p.attached]));

  test('a host with three panes in two workspaces, the owner last at the third', async () => {
    mkdirSync(join(work, 'a'), { recursive: true }); mkdirSync(join(work, 'b'), { recursive: true });
    // The first workspace's folder is a git repository on a branch of its own, with a file changed.
    const git = (...x: string[]) => realGit(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...x], join(work, 'a'));
    await git('init', '-q', '-b', 'topic'); writeFileSync(join(work, 'a', 'f.txt'), '1'); await git('add', 'f.txt'); await git('commit', '-qm', 'one'); writeFileSync(join(work, 'a', 'f.txt'), '2');
    hostProc = Bun.spawn([process.execPath, join(ROOT, 'server', 'terminal', 'builtin', 'host.ts'), dir], { stdout: 'ignore', stderr: 'ignore' });
    c = await until('the host', () => openHost(dir));
    for (const [cwd, extra] of [[join(work, 'a'), {}], [join(work, 'a'), {}], [join(work, 'b'), { new_workspace: true }]] as const) {
      const p = await c.call('spawn', { argv: ['sh'], cwd, label: '', agent: 'shell', env: shellEnv, ...extra });
      shells.push(p.pane_id);
    }
    for (const [i, id] of shells.entries()) { await until('a prompt', async () => (await read(id)).includes('$')); await c.call('prompt', { pane: id, text: `echo marker-${i + 1}-here` }); }
    await c.call('focus', { pane: shells[2] });
    api = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/update') return Response.json({ supported: false });
        if (u.pathname === '/api/version') return Response.json({ version: PKG_VERSION, supervised: false });
        if (u.pathname === '/api/snapshot') return Response.json({ sessions: [], tasks: [], needs: [] });
        if (u.pathname === '/api/terminal/restore') return Response.json({ panes: 0 });
        if (u.pathname === '/api/terminal/move') return Response.json({ plan: [] });
        if (u.pathname === '/api/git/status') return gitWatch.ask(u.searchParams.getAll('folder')).then((folders) => Response.json({ folders })); // the server's own watcher, on real git
        return new Response('not found', { status: 404 });
      },
    });
  }, 30_000);

  test('it opens on the pane the host says has the focus, not the first workspace', async () => {
    view = startView(api!.port!, base, work);
    await view.shows('marker-3-here');
    expect(view.screen()).not.toContain('marker-1-here');
    await until('the third pane attached', async () => (await attached())[shells[2]] === 1);
  }, 30_000);

  test('it remembers where it was in tui.json; with no focus from the host it opens there', async () => {
    // A script asks the view to show the second pane (the first workspace, its second tab).
    await c.call('show', { pane: shells[1] });
    await view.shows('marker-2-here');
    view.type('\x02q');
    expect(await view.proc.exited).toBe(0);
    const prefs = JSON.parse(readFileSync(join(base, PREFS_FILE), 'utf8'));
    expect(prefs.where.pane).toBe(shells[1]);
    // The host forgets (its focused pane is closed and gone); the view's own memory is the fallback.
    expect(existsSync(join(base, PREFS_FILE))).toBe(true);
    const at = openingPane(((await c.call('list')).panes as any[]).map((p) => ({ pane_id: p.pane_id })), prefs.where);
    expect(at).toBe(shells[1]);
  }, 30_000);

  test('a workspace whose folder is a git repository has a second row: the branch and the files changed', async () => {
    view = startView(api!.port!, base, work);
    await until('the git row', () => view.lines().some((l) => l.startsWith('   topic · +1')));
    const y = view.lines().findIndex((l) => l.startsWith('   topic · +1'));
    expect(view.lines()[y - 1]).toMatch(/^ . a /); // under its workspace
    view.type('\x02q');
    expect(await view.proc.exited).toBe(0);
  }, 30_000);

  test('with a host running the view is drawn before ShiftBoss\'s server has answered (stage 6: start-up draws first)', async () => {
    let answeredAt = 0;
    const slow = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/update') { await Bun.sleep(1200); answeredAt ||= Date.now(); return Response.json({ supported: false }); }
        if (u.pathname === '/api/version') return Response.json({ version: PKG_VERSION, supervised: false });
        if (u.pathname === '/api/snapshot') return Response.json({ sessions: [], tasks: [], needs: [] });
        return new Response('not found', { status: 404 });
      },
    });
    try {
      view = startView(slow.port!, base, work);
      await view.shows(/marker-\d-here/);
      const drawnAt = Date.now();
      await until('the server answered', () => answeredAt > 0, 5000);
      expect(drawnAt).toBeLessThan(answeredAt);
      view.type('\x02q');
      expect(await view.proc.exited).toBe(0);
    } finally { slow.stop(true); }
  }, 30_000);
});

// ---------- what a restart keeps (host revision 15) ----------

describe('layout.json keeps what the view showed: the rules', () => {
  const tree: any = { dir: 'col', ratio: 0.3, a: { pane: 'p1' }, b: { dir: 'row', ratio: 0.6, a: { pane: 'p2' }, b: { pane: 'p3' } } };
  const panes = ['p1', 'p2', 'p3', 'p4'].map((id, i) => ({ id, tab: i < 3 ? 't1' : 't2', label: '', name: '', cwd: '/work', kind: 'shell' as const, session: null, model: null }));
  test('the revision is 15 or later (16: typed_at), and every new field is optional: a file of an older host reads as before', () => {
    expect(HOST_REVISION).toBeGreaterThanOrEqual(15);
    expect(KEEPS_VIEW_REVISION).toBe(15);
    const old = { version: 1, workspaces: [{ id: 'w1', label: '' }], tabs: [{ id: 't1', workspace: 'w1', label: '' }], panes: [panes[0]] };
    expect(parseLayout(JSON.stringify(old))).toEqual({ ...old, panes: [panes[0]], last: { pane: 0, tab: 0, ws: 0 } });
  });

  test('splits, zoom, the focused pane of each tab, each workspace\'s tab and the pane the owner was at: written and read back', () => {
    const l = { workspaces: [{ id: 'w1', label: '', tab: 't2' }], tabs: [{ id: 't1', workspace: 'w1', label: '', arr: { tree: tree as any, zoom: 'p2' }, focus: 'p2' }, { id: 't2', workspace: 'w1', label: 'b', focus: 'p4' }], panes, focused: 'p4' };
    const back = parseLayout(layoutText(l))!;
    expect(back.workspaces).toEqual([{ id: 'w1', label: '', tab: 't2' }]);
    expect(back.tabs).toEqual([{ id: 't1', workspace: 'w1', label: '', arr: { tree, zoom: 'p2' }, focus: 'p2' }, { id: 't2', workspace: 'w1', label: 'b', focus: 'p4' }]);
    expect(back.focused).toBe('p4');
    expect(restorePlan(back, { isDir: () => true, home: '/h' }).focused).toBe('p4');
  });

  test('nothing points outside the layout: a tree of other panes, a zoom or focus in another tab, a tab of another workspace are dropped', () => {
    const raw = {
      version: 1, focused: 'p9',
      workspaces: [{ id: 'w1', label: '', tab: 't9' }, { id: 'w2', label: '', tab: 't1' }],
      tabs: [{ id: 't1', workspace: 'w1', label: '', arr: { tree: { dir: 'row', ratio: 0.5, a: { pane: 'p1' }, b: { pane: 'p4' } }, zoom: 'p4' }, focus: 'p4' }, { id: 't2', workspace: 'w2', label: '', arr: { tree: 'nope', zoom: 7 } }],
      panes,
    };
    const l = parseLayout(JSON.stringify(raw))!;
    expect(l.focused).toBeUndefined();
    expect(l.workspaces).toEqual([{ id: 'w1', label: '' }, { id: 'w2', label: '' }]);
    expect(l.tabs).toEqual([{ id: 't1', workspace: 'w1', label: '' }, { id: 't2', workspace: 'w2', label: '' }]);
  });

  test('the host is started with the config\'s choices as flags; the other app\'s names are read as the same settings', () => {
    expect(hostFlagArgs({})).toEqual([]);
    expect(hostFlagArgs({ restore: false, resume: false, resumeGapMs: 250 })).toEqual(['--no-restore', '--no-resume', '--resume-gap=250']);
    expect(hostFlagArgs({ resumeGapMs: RESUME_GAP_MS })).toEqual([]);
    expect(hostFlagArgs({ resumeGapMs: 99_999 })).toEqual([]);
    expect(readHostFlags(['x', '--no-resume', '--resume-gap=0'])).toEqual({ restore: true, resume: false, resumeGapMs: 0 });
    expect(readHostFlags(['x', '--resume-gap=;rm'])).toEqual({ restore: true, resume: true, resumeGapMs: 100 });
    expect(hostCommand('/d/terminal', { restore: true, resume: false }).slice(-2)).toEqual(['/d/terminal', '--no-resume']);
    expect(checkConfig(JSON.stringify({ terminalResume: false, terminalResumeGapMs: 50, resume_agents_on_restore: true, startup_per_agent_delay_ms: 100 }))).toEqual({ errors: [], warnings: [] });
    expect(checkConfig(JSON.stringify({ terminalResumeGapMs: -1 })).errors).toHaveLength(1);
  });

  test('host.log starts over past its cap, the old one kept as host.log.1', () => {
    const d = mkdtempSync(join(tmpdir(), 'hj-log-'));
    const f = join(d, 'host.log');
    const log = hostLogger(f, 200);
    for (let i = 0; i < 10; i++) log(`line ${i} ${'x'.repeat(40)}`);
    expect(statSync(f).size).toBeLessThanOrEqual(200);
    expect(statSync(f + '.1').size).toBeLessThanOrEqual(200);
    expect(readFileSync(f, 'utf8')).toContain('line 9');
    rmSync(d, { recursive: true, force: true });
  });
});

/** test/fake-claude.js as a program named `claude` in `folder`. */
function installFakeClaude(folder: string): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'claude');
  writeFileSync(file, `#!${process.execPath}\n` + readFileSync(join(import.meta.dir, 'fake-claude.js'), 'utf8'));
  chmodSync(file, 0o755);
  return file;
}

async function startHost(folder: string, flags: string[] = [], env: Record<string, string> = {}): Promise<HostConnection> {
  spawn(process.execPath, [join(ROOT, 'server', 'terminal', 'builtin', 'host.ts'), folder, ...flags], { detached: true, stdio: 'ignore', env: { ...process.env, ...env } }).unref();
  return until('the host', async () => { const i = readHostInfo(folder); return i && pidAlive(i.pid) ? HostConnection.open(i.socket, i.token) : null; }, 15_000);
}
async function killHost(folder: string, c: HostConnection): Promise<void> {
  const i = readHostInfo(folder)!; c.close(); process.kill(i.pid, 'SIGKILL');
  await until('the host gone', async () => !pidAlive(i.pid));
}
async function stopHost(folder: string): Promise<void> {
  let info; try { info = readHostInfo(folder); } catch { return; }
  if (!info || !pidAlive(info.pid)) return;
  try { const c = await HostConnection.open(info.socket, info.token); await c.call('stop', { force: true, forget: true }); c.close(); } catch { /* going away */ }
  await until('the host stopped', async () => !pidAlive(info!.pid), 10_000).catch(() => {});
}

describe.skipIf(isWin)('a real host keeps splits, zoom and the focus over a restart', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-s6back-')));
  const tdir = join(root, 'terminal'), w = join(root, 'work');
  const env = { HOME: root, SHIFTBOSS_SHELL: '/bin/sh', PS1: '$ ', ENV: '' };
  let c: HostConnection;
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('three panes split by hand and zoomed in one tab, the owner in another tab: all of it after a kill and a new host', async () => {
    mkdirSync(w, { recursive: true });
    c = await startHost(tdir, [], env);
    const a = await c.call('spawn', { argv: ['/bin/sh'], cwd: w, label: '', tab_label: '', agent: 'shell' });
    const b = await c.call('spawn', { argv: ['/bin/sh'], cwd: w, label: '', agent: 'shell', tab: a.tab_id });
    const d = await c.call('spawn', { argv: ['/bin/sh'], cwd: w, label: '', agent: 'shell', tab: a.tab_id });
    const e = await c.call('spawn', { argv: ['/bin/sh'], cwd: w, label: '', tab_label: 'other', agent: 'shell', workspace: a.workspace_id });
    const tree = { dir: 'col', ratio: 0.3, a: { pane: a.pane_id }, b: { dir: 'row', ratio: 0.6, a: { pane: b.pane_id }, b: { pane: d.pane_id } } };
    await c.call('arrange', { tab: a.tab_id, tree, zoom: null });
    await c.call('zoom', { pane: b.pane_id, mode: 'on' });
    await c.call('focus', { pane: e.pane_id });
    const l = await until('layout.json with all of it', () => { const x = readLayout(join(tdir, 'layout.json')); return x && x.focused === e.pane_id && x.tabs[0]?.arr?.zoom === b.pane_id ? x : null; }, 15_000);
    expect(l.tabs[0]).toMatchObject({ arr: { tree, zoom: b.pane_id }, focus: b.pane_id });
    expect(l.workspaces[0]).toMatchObject({ tab: e.tab_id });
    await killHost(tdir, c);
    c = await startHost(tdir, [], env);
    const back = await c.call('list');
    const t1 = back.tabs.find((t: any) => t.tab_id === a.tab_id);
    expect(t1.arrangement).toMatchObject({ tree, zoom: b.pane_id });
    expect(t1.focus_pane).toBe(b.pane_id);
    expect(back.workspaces[0].active_tab).toBe(e.tab_id);
    expect(back.panes.filter((p: any) => p.focused).map((p: any) => p.pane_id)).toEqual([e.pane_id]);
  }, 60_000);

  test('the full-screen view attaching a pane does not move the focus (`focus: false`); an attach without it does', async () => {
    const panes = (await c.call('list')).panes;
    const other = panes.find((p: any) => !p.focused).pane_id;
    const i = readHostInfo(tdir)!; const o = await HostConnection.open(i.socket, i.token);
    await o.call('attach', { pane: other, cols: 80, rows: 24, focus: false });
    expect((await c.call('list')).panes.find((p: any) => p.focused).pane_id).not.toBe(other);
    await o.call('attach', { pane: other, cols: 80, rows: 24 });
    expect((await c.call('list')).panes.find((p: any) => p.focused).pane_id).toBe(other);
    o.close();
  }, 20_000);
});

describe.skipIf(isWin)('restoring: every shell at once, the resumes 100 ms apart', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-s6pace-')));
  const tdir = join(root, 'terminal'), w = join(root, 'work'), fakeDir = join(root, 'fake bin'), state = join(root, 'fake-state');
  const env = { PATH: `${fakeDir}:${process.env.PATH ?? ''}`, FAKE_CLAUDE_STATE: state, HOME: root, SHIFTBOSS_SHELL: Bun.which('bash') ?? '/bin/sh', PS1: '$ ' };
  const ids = Array.from({ length: 6 }, (_, i) => `0000000${i}-1111-4222-8333-444455556666`);
  let c: HostConnection | null = null;
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);
  const writeSaved = () => {
    mkdirSync(tdir, { recursive: true, mode: 0o700 });
    writeFileSync(join(tdir, 'layout.json'), layoutText({ workspaces: [{ id: 'w1', label: '' }], tabs: ids.map((_, i) => ({ id: `t${i + 1}`, workspace: 'w1', label: '' })),
      panes: ids.map((s, i) => ({ id: `p${i + 1}`, tab: `t${i + 1}`, label: '', name: `s${i + 1}`, cwd: w, kind: 'shell' as const, session: s, model: null })) }), { mode: 0o600 });
  };
  const typedAt = () => readFileSync(join(tdir, 'host.log'), 'utf8').split('\n').filter((l) => / typed claude --resume /.test(l)).map((l) => Date.parse(l.slice(0, 24)));

  test('six sessions: all six lines typed within about two seconds of the start, in order, at least 100 ms apart', async () => {
    mkdirSync(w, { recursive: true }); installFakeClaude(fakeDir);
    writeSaved();
    const t0 = Date.now();
    c = await startHost(tdir, [], env);
    const at = await until('six resume lines', () => { const t = typedAt(); return t.length === 6 ? t : null; }, 20_000);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(95); // the log's clock is in milliseconds
    expect(at[5] - at[0]).toBeLessThan(2000); // one after the other used to take 6 × (0.4 s quiet + 0.5 s gap) at least
    expect(at[0] - t0).toBeLessThan(6000);
    const lines = readFileSync(join(tdir, 'host.log'), 'utf8').split('\n').filter((l) => / typed /.test(l)).map((l) => l.match(/(p\d+) /)![1]);
    expect(lines).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  }, 40_000);

  test('--no-resume: the tabs come back as plain terminals, and the log says why', async () => {
    await stopHost(tdir);
    c = null;
    rmSync(join(tdir, 'host.log'), { force: true });
    writeSaved();
    c = await startHost(tdir, ['--no-resume'], env);
    await until('the restore logged', () => existsSync(join(tdir, 'host.log')) && readFileSync(join(tdir, 'host.log'), 'utf8').includes('restored 6 pane'), 15_000);
    expect(readFileSync(join(tdir, 'host.log'), 'utf8')).toContain('resuming Claude Code sessions is turned off');
    await Bun.sleep(1500);
    expect(typedAt()).toEqual([]);
    expect((await c.call('list')).panes).toHaveLength(6);
  }, 40_000);
});

describe.skipIf(isWin)('a client that does not read: the host drops its output and repaints it when it drains', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-s6slow-')));
  const tdir = join(root, 'terminal'), w = join(root, 'work');
  let c: HostConnection;
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('a flood to a stalled client stays bounded, the host answers others meanwhile, and the client gets the screen afterwards', async () => {
    mkdirSync(w, { recursive: true });
    c = await startHost(tdir, [], { HOME: root, PS1: '$ ', ENV: '' });
    const p = await c.call('spawn', { argv: ['/bin/sh'], cwd: w, label: '', tab_label: '', agent: 'shell' });
    const info = readHostInfo(tdir)!;
    // A raw client: hello, attach, then it stops reading.
    const sock = connect(info.socket);
    let got = 0; const chunks: Buffer[] = [];
    sock.on('data', (d) => { got += d.length; chunks.push(Buffer.from(d)); });
    await new Promise<void>((ok) => sock.once('connect', () => ok()));
    sock.write(JSON.stringify({ id: 1, op: 'hello', token: info.token, protocol: 1, binary: true }) + '\n');
    sock.write(JSON.stringify({ id: 2, op: 'attach', pane: p.pane_id, cols: 80, rows: 24, focus: false }) + '\n');
    await until('attached', () => got > 0);
    sock.pause();
    await c.call('prompt', { pane: p.pane_id, text: "head -c 40000000 /dev/zero | tr '\\0' x; echo; echo flood-$((1+1))-done" });
    const t0 = performance.now();
    await until('the flood printed', async () => (await c.call('read', { pane: p.pane_id, lines: 5 })).text.includes('flood-2-done'), 60_000);
    expect(performance.now() - t0).toBeLessThan(60_000);
    const t1 = performance.now();
    await c.call('list');
    expect(performance.now() - t1).toBeLessThan(1000); // the host still answers at once
    sock.resume();
    await until('the screen as it is now', () => Buffer.concat(chunks).includes('flood-2-done'), 15_000);
    const all = Buffer.concat(chunks);
    expect(all.includes(Buffer.from('\x18\x1b[?1049l'))).toBe(true); // the catch-up starts by ending any cut sequence
    expect(all.length).toBeLessThan(12_000_000); // far less than the 40 MB printed: the backlog was dropped
    sock.destroy();
  }, 120_000);
});

// ---------- Windows hygiene that needs no Windows run ----------

describe('Windows: helpers hide their window, a pane ends with its tree, pwsh is a real program, a paste is CR LF', () => {
  test('every helper the server, the host, the view and the CLI start is started with windowsHide (a pty, the supervisor and the build are not helpers)', () => {
    const files: string[] = [];
    const walk = (d: string) => { for (const n of readdirSync(d, { withFileTypes: true })) { const p = join(d, n.name); if (n.isDirectory()) walk(p); else if (n.name.endsWith('.ts')) files.push(p); } };
    for (const d of ['server', 'cli', 'shared', 'mcp']) walk(join(ROOT, d));
    const missing: string[] = [];
    for (const f of files) {
      const s = readFileSync(f, 'utf8');
      for (const m of s.matchAll(/(?<![.\w])(?:Bun\.spawnSync|Bun\.spawn|spawnSync|spawn)\(/g)) {
        let i = m.index! + m[0].length, depth = 1;
        while (i < s.length && depth) { const ch = s[i++]; if (ch === '(') depth++; else if (ch === ')') depth--; }
        const call = s.slice(m.index!, i);
        if (/windowsHide|terminal:|stdout: 'inherit'/.test(call) || /^spawn\(\w+: /.test(call)) continue; // a pty has no window; the supervisor shares the console on purpose
        missing.push(`${f.slice(ROOT.length + 1)}:${s.slice(0, m.index!).split('\n').length}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test('a pane is ended with its whole tree; only a real pid', () => {
    expect(treeKillCommand(4321)).toEqual(['taskkill', '/PID', '4321', '/T', '/F']);
    expect(() => treeKillCommand(0)).toThrow();
    expect(() => treeKillCommand(1.5)).toThrow();
  });

  test('a pwsh.exe that is no program file (the Store\'s alias) is passed over for Windows PowerShell', () => {
    const d = mkdtempSync(join(tmpdir(), 'hj-pe-'));
    writeFileSync(join(d, 'real.exe'), Buffer.from('MZ\x90\x00rest'));
    writeFileSync(join(d, 'alias.exe'), '');
    expect(isPeFile(join(d, 'real.exe'))).toBe(true);
    expect(isPeFile(join(d, 'alias.exe'))).toBe(false);
    expect(isPeFile(join(d, 'none.exe'))).toBe(false);
    expect(userShell('win32', {}, () => false)).toEqual(['powershell.exe', '-NoLogo']);
    expect(userShell('win32', {}, () => true)).toEqual(['pwsh.exe', '-NoLogo']);
    rmSync(d, { recursive: true, force: true });
  });

  test('pasted lines reach a Windows pane as CR LF, typing is untouched, and elsewhere a paste goes as it came', () => {
    const str = (b: Uint8Array) => Buffer.from(b).toString('latin1');
    expect(str(pasteCrlf(Buffer.from('a\nb\r\nc\rd')))).toBe('a\r\nb\r\nc\r\nd');
    const toks = [{ t: 'paste-start' as const }, { t: 'text' as const, data: Buffer.from('one\ntwo'), paste: true }, { t: 'paste-end' as const }, { t: 'text' as const, data: Buffer.from('x\n') }];
    expect(inputMessages(toks as any, true, true).map(str)).toEqual(['\x1b[200~one\r\ntwo\x1b[201~x\n']);
    expect(inputMessages(toks as any, true, false).map(str)).toEqual(['\x1b[200~one\ntwo\x1b[201~x\n']);
  });
});

// ---------- the git row in the sidebar ----------

describe('the git row under a workspace', () => {
  const TH = pickTheme({}, 'linux');
  test('git status --porcelain=v2 --branch -z read: branch, ahead and behind, files changed, a rename counted once', () => {
    const out = ['# branch.oid 0123456789abcdef', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 a a src/a.ts', '2 R. N... 100644 100644 100644 a a R100 new.ts', 'old.ts', 'u UU N... 1 2 3 4 a b c x.ts', '? notes.txt', '? b.txt', ''].join('\0');
    expect(parseGitStatus(out)).toEqual({ branch: 'main', head: '0123456', ahead: 2, behind: 1, changed: 3, untracked: 2 });
    expect(parseGitStatus(['# branch.oid (initial)', '# branch.head (detached)', ''].join('\0'))).toEqual({ branch: null, head: null, ahead: null, behind: null, changed: 0, untracked: 0 });
    expect(GIT_STATUS_ARGS).toContain('core.fsmonitor=false'); // a repository's config never makes `git status` run a program
  });

  test('the row reads branch then counts; what comes from the server is checked', () => {
    expect(gitRowText({ branch: 'main', head: 'abc', ahead: 2, behind: 0, changed: 3, untracked: 1 })).toEqual({ branch: 'main', counts: '↑2 +3 ?1' });
    expect(gitRowText({ branch: null, head: 'abc1234', ahead: null, behind: null, changed: 0, untracked: 0 })).toEqual({ branch: '@abc1234', counts: '' });
    expect(readGitRow({ branch: 'x\x1b[31m', head: 'a', ahead: -1, behind: 2, changed: 'many' })).toEqual({ branch: null, head: 'a', ahead: null, behind: 2, changed: 0, untracked: 0 });
    expect(readGitRow(null)).toBeNull();
    expect(gitFolderOk('relative/path')).toBe(false);
    expect(gitFolderOk(tmpdir())).toBe(true);
  });

  test('a workspace with a git row takes two rows in spaces; the folded rail stays one row each', () => {
    const spaces: SpaceRow[] = [
      { id: 'w1', number: 1, label: 'api', state: null, current: true, git: { branch: 'feature/login', head: 'abc', ahead: 1, behind: 0, changed: 4, untracked: 0 } },
      { id: 'w2', number: 2, label: 'notes', state: null, current: false },
    ];
    const g = new Grid(26, 12);
    const hits = drawSide(g, { x: 0, y: 0, w: 26, h: 12 }, TH, { spaces, agents: [], order: 'grouped' });
    const rows = g.toText();
    expect(rows[2].slice(0, 25).trimEnd()).toBe(' · api');
    expect(rows[3].slice(0, 25).trimEnd()).toBe('   feature/login · ↑1 +4');
    expect(rows[4].slice(0, 25).trimEnd()).toBe(' · notes');
    expect([hits.spaces.get(2), hits.spaces.get(3), hits.spaces.get(4)]).toEqual(['w1', 'w1', 'w2']); // a click on the git row is a click on its workspace
    const r = new Grid(4, 12);
    drawRail(r, { x: 0, y: 0, w: 4, h: 12 }, TH, { spaces, agents: [] });
    expect(r.toText().join('\n')).not.toContain('feature');
  });

  test('the watcher reads a real repository, and again after a change; a folder that is no repository has none', async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'hj-git-')));
    const repo = join(d, 'repo'), plain = join(d, 'plain');
    mkdirSync(repo); mkdirSync(plain);
    const git = (...a: string[]) => realGit(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], repo);
    expect((await git('init', '-q', '-b', 'main')).code).toBe(0);
    writeFileSync(join(repo, 'a.txt'), 'a'); await git('add', 'a.txt'); await git('commit', '-qm', 'one');
    let t = 0;
    const w = new GitWatch(realGit, () => t);
    const first = await w.ask([repo, plain, 'not/absolute']);
    expect(first).toEqual({ [repo]: { branch: 'main', head: expect.any(String), ahead: null, behind: null, changed: 0, untracked: 0 }, [plain]: null });
    writeFileSync(join(repo, 'a.txt'), 'b'); writeFileSync(join(repo, 'new.txt'), 'n');
    t += 2000; await w.tick();
    expect(w.snapshot()[repo]).toMatchObject({ changed: 1, untracked: 1 });
    t += 40_000; await w.tick(); // nobody asked for 30 s: no longer read
    expect(w.snapshot()).toEqual({});
    w.stop();
    rmSync(d, { recursive: true, force: true });
  });
});

// ---------- mouse feel ----------

describe('mouse feel: double-click, words, a drag past the edge', () => {
  const cells = (t: string) => [...t];
  const word = (t: string, col: number) => { const w = wordSpan(cells(t), col); return w ? cells(t).slice(w[0], w[1] + 1).join('') : null; };
  test('a double-click is a second press within 350 ms and at most one cell away', () => {
    const a = { x: 10, y: 5, at: 1000 };
    expect(isDoubleClick(a, { x: 11, y: 6, at: 1300 })).toBe(true);
    expect(isDoubleClick(a, { x: 12, y: 5, at: 1100 })).toBe(false);
    expect(isDoubleClick(a, { x: 10, y: 5, at: 1360 })).toBe(false);
    expect(isDoubleClick(null, a)).toBe(false);
  });

  test('the word rule: an address whole without the sentence\'s full stop or bracket, a quoted path whole, no full stop or colon at the end', () => {
    expect(word('see https://example.com/a_(b)?x=1. next', 10)).toBe('https://example.com/a_(b)?x=1');
    expect(word('(https://example.com/docs) here', 5)).toBe('https://example.com/docs');
    expect(word('open "/path/to/My Folder/file.txt" now', 20)).toBe('/path/to/My Folder/file.txt');
    expect(word('say "hello there" now', 6)).toBe('hello'); // quotes without a path: words as usual
    expect(word('error in server/api.ts: bad', 12)).toBe('server/api.ts');
    expect(word('the end.', 5)).toBe('end');
    expect(word('see server/api.ts:42 (and more)', 9)).toBe('server/api.ts:42');
    expect(word('a  b', 1)).toBeNull();
  });

  test('past the top or bottom a drag scrolls 3 lines per row of distance, 3 to 15; inside, none', () => {
    expect(edgeScrollLines(5, 5, 10)).toBe(0);
    expect(edgeScrollLines(14, 5, 10)).toBe(0);
    expect(edgeScrollLines(4, 5, 10)).toBe(3);
    expect(edgeScrollLines(2, 5, 10)).toBe(9);
    expect(edgeScrollLines(0, 10, 10)).toBe(15);
    expect(edgeScrollLines(15, 5, 10)).toBe(-3);
    expect(edgeScrollLines(40, 5, 10)).toBe(-15);
  });
});

describe.skipIf(isWin)('mouse feel in the real view', () => {
  const base3 = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-s6m-')));
  const dir3 = join(base3, 'terminal'), w3 = join(base3, 'work');
  let c: HostConnection;
  let view: ReturnType<typeof startView>;
  let api3: ReturnType<typeof Bun.serve> | null = null;
  const ids: string[] = [];
  const shellAsks: any[] = [];
  const read = async (id: string) => String((await c.call('read', { pane: id, lines: 80 })).text);
  const attached = async () => Object.fromEntries(((await c.call('list')).panes as any[]).map((p) => [p.pane_id, p.attached]));
  afterAll(async () => { if (isWin) return; view?.proc.kill(); c?.close(); await stopHost(dir3); api3?.stop(true); rmSync(base3, { recursive: true, force: true }); }, 20_000);

  test('two panes side by side in one tab, a second tab; the left pane runs cat -v', async () => {
    mkdirSync(w3, { recursive: true });
    writeFileSync(join(base3, 'shiftboss.config.json'), JSON.stringify({ tui: { copy_on_select: false, prompt_new_tab_name: false, sidebar_width: 30, mouse_scroll_lines: 7 } }));
    c = await startHost(dir3, [], { HOME: base3, PS1: '$ ', ENV: '' });
    const a = await c.call('spawn', { argv: ['/bin/sh'], cwd: w3, label: '', tab_label: '', agent: 'shell', env: shellEnv });
    const b = await c.call('spawn', { argv: ['/bin/sh'], cwd: w3, label: '', agent: 'shell', env: shellEnv, tab: a.tab_id });
    const t = await c.call('spawn', { argv: ['/bin/sh'], cwd: w3, label: '', tab_label: 'two', agent: 'shell', env: shellEnv, workspace: a.workspace_id });
    ids.push(a.pane_id, b.pane_id, t.pane_id);
    for (const id of ids) await until('a prompt', async () => (await read(id)).includes('$'));
    await c.call('prompt', { pane: a.pane_id, text: 'i=1; while [ $i -le 80 ]; do echo row-$i; i=$((i+1)); done; cat -v' });
    await c.call('focus', { pane: a.pane_id });
    api3 = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/api/terminal/shell' && req.method === 'POST') { // a new tab, as the server opens one
        const b: any = await req.json();
        shellAsks.push(b);
        const p = await c.call('spawn', { argv: ['/bin/sh'], cwd: w3, label: '', tab_label: b.name ?? '', agent: 'shell', env: shellEnv, ...(b.workspace ? { workspace: b.workspace } : {}) });
        return Response.json({ pane_id: p.pane_id, tab_id: p.tab_id, workspace_id: p.workspace_id });
      }
      if (u.pathname === '/api/update') return Response.json({ supported: false });
      if (u.pathname === '/api/version') return Response.json({ version: PKG_VERSION, supervised: false });
      if (u.pathname === '/api/snapshot') return Response.json({ sessions: [], tasks: [], needs: [] });
      return new Response('not found', { status: 404 });
    } });
    view = startView(api3.port!, base3, w3);
    await view.shows('row-80');
    await until('both panes attached', async () => { const n = await attached(); return n[a.pane_id] === 1 && n[b.pane_id] === 1; });
  }, 40_000);

  test('Esc with text selected takes the selection away and still reaches the pane', async () => {
    const y = await until('a row on screen', () => { const i = view.lines().findIndex((l) => /│row-7\d/.test(l)); return i >= 0 ? i : null; });
    const x = view.lines()[y].indexOf('row-');
    view.mouse(0, x, y, false); view.proc.terminal!.write(`\x1b[<32;${x + 4};${y + 1}M\x1b[<0;${x + 4};${y + 1}m`); // drag over "row-"
    await Bun.sleep(300);
    view.type('\x1b'); view.type('\r');
    await until('Esc in the pane', async () => (await read(ids[0])).includes('^['));
  }, 20_000);

  test('a right-click on another tab goes to that tab, then opens its menu', async () => {
    const tab = await until('the second tab', () => { const l = view.lines()[0]; const i = l.indexOf('two'); return i >= 0 ? i : null; });
    view.mouse(2, tab + 1, 0);
    await until('the second tab shown', async () => (await attached())[ids[2]] === 1);
    await view.shows('New tab');
    view.type('\x1b'); // the menu closes
    await Bun.sleep(200);
    const one = view.lines()[0].indexOf(' 1 ');
    view.click(one + 1, 0);
    await until('back on the first tab', async () => (await attached())[ids[0]] === 1);
  }, 20_000);

  test('the first click on another pane also reaches its program when it asked for the mouse', async () => {
    // The program asks for the mouse while the view shows it (the view learns it from the pane's output).
    await c.call('prompt', { pane: ids[1], text: "printf '\\033[?1000h\\033[?1002h\\033[?1006h'; cat -v" });
    await Bun.sleep(500);
    const right = await until('the right box', () => { const l = view.lines()[1]; const i = l.lastIndexOf('┌'); return i > 40 ? i : null; });
    view.click(right + 5, 6);
    await until('the click in the right pane', async () => /\^\[\[<0;\d+;\d+M/.test((await read(ids[1])).replace(/\n/g, '')));
  }, 20_000);

  test('a selection dragged past the top and held there keeps scrolling back', async () => {
    const left = view.lines()[1].indexOf('┌');
    view.click(left + 5, 10); // the left pane has the focus again
    await Bun.sleep(200);
    view.mouse(0, left + 3, 10, false); // press, then move above the box and hold
    view.proc.terminal!.write(`\x1b[<32;${left + 4};2M\x1b[<32;${left + 4};1M`);
    await Bun.sleep(700);
    const back = await until('scrolled back', () => { const m = view.screen().match(/scrolled back (\d+) of/); return m ? Number(m[1]) : null; });
    expect(back).toBeGreaterThan(9); // more than the 3 + 3 two moves give at once: the hold kept scrolling
    view.proc.terminal!.write(`\x1b[<0;${left + 4};1m`);
  }, 20_000);
  test('the view\'s settings from the config: the sidebar 30 wide, the wheel 7 lines, + opens a tab at once with no name asked', async () => {
    expect(view.lines()[1].indexOf('┌')).toBe(30); // the sidebar's 29 columns and its rule, then the first box
    const left = view.lines()[1].indexOf('┌');
    view.proc.terminal!.write(`\x1b[<0;${left + 4};10M\x1b[<0;${left + 4};10m`); // a click on the left pane first
    view.type('a'); // a key brings it back to the bottom (the test before left it scrolled back)
    await until('at the bottom', () => !view.screen().includes('scrolled back'));
    view.proc.terminal!.write(`\x1b[<64;${left + 4};10M`); // one turn of the wheel
    await until('scrolled back 7', () => /scrolled back 7 of/.test(view.screen()));
    const before = ((await c.call('list')).panes as any[]).length;
    const plus = view.lines()[0].lastIndexOf('+');
    view.click(plus, 0);
    await until('a new pane', async () => ((await c.call('list')).panes as any[]).length === before + 1);
    expect(view.screen()).not.toContain('│new tab');
    expect(shellAsks.at(-1).name).toBeUndefined(); // no name was asked for: a tab without one
  }, 20_000);
});

// ---------- close questions and notes (chunk 7) ----------

describe('closing asks when a workspace would go; a note is clicked away', () => {
  const TH = pickTheme({}, 'linux');
  const pane = (pane_id: string, tab_id: string, o: Record<string, unknown> = {}) => ({ pane_id, tab_id, name: '', label: '', cwd: '/w', status: 'idle', agent: 'shell', ...o });
  const list = (panes: any[], tabs: any[], spaces = [{ workspace_id: 'w1', number: 1, label: 'acme' }, { workspace_id: 'w2', number: 2, label: 'notes' }]) => ({ workspaces: spaces, tabs, panes, legacy: false });
  const tabs = [{ tab_id: 't1', workspace_id: 'w1', number: 1, label: '' }, { tab_id: 't2', workspace_id: 'w1', number: 2, label: '' }, { tab_id: 't3', workspace_id: 'w2', number: 1, label: '' }];
  test('a workspace goes: closing it, its last tab, or the last pane of its last tab; the setting turns it off', () => {
    const l = list([pane('p1', 't1'), pane('p2', 't1', { agent: 'claude', name: 'api' }), pane('p3', 't2'), pane('p4', 't3')], tabs);
    expect(closeQuestion(l, 'workspace', 'w1')).toEqual({ title: 'Close workspace?', detail: 'acme — 3 panes. It ends a Claude Code session.' });
    expect(closeQuestion(l, 'tab', 't1')).toBeNull(); // another tab stays
    expect(closeQuestion(l, 'pane', 'p3')).toBeNull(); // its tab goes, the workspace stays
    expect(closeQuestion(l, 'tab', 't3')).toEqual({ title: 'Close workspace?', detail: 'notes — 1 pane' });
    expect(closeQuestion(l, 'pane', 'p4')).toEqual({ title: 'Close workspace?', detail: 'notes — 1 pane' });
    expect(closeQuestion(l, 'pane', 'p4', { confirmClose: false })).toBeNull();
    expect(closeQuestion(l, 'pane', 'p9')).toBeNull();
  });

  test('the red box: 64 wide, the title in red, the detail, two buttons that take clicks', () => {
    const g = new Grid(80, 12), hits = noDialog();
    drawConfirm(g, { x: 0, y: 0, w: 80, h: 12 }, TH, { title: 'Close workspace?', text: 'acme — 3 panes', red: true }, hits);
    const rows = g.toText();
    expect(rows[3].slice(8, 72)).toMatch(/^┌─+┐$/); // 6 rows high, in the middle
    expect(rows[3].slice(8, 72).length).toBe(64);
    expect(rows[4]).toContain('Close workspace?');
    expect(rows[5]).toContain('acme — 3 panes');
    expect(rows[7]).toContain(' ↵ confirm    esc cancel ');
    expect(rows[8].slice(8, 72)).toMatch(/^└─+┘$/);
    expect(hits.buttons.map((b) => b.key)).toEqual(['↵', 'esc']);
  });

  test('a note says where it is drawn, so a click there can take it away', () => {
    const g = new Grid(60, 10);
    expect(drawNote(g, { x: 0, y: 0, w: 60, h: 10 }, TH, 'Not closed: it is working')).toEqual({ x: 31, y: 7, w: 29, h: 3 });
    expect(drawNote(g, { x: 0, y: 0, w: 60, h: 10 }, TH, '')).toBeNull();
  });
});

// ---------- Claude Code's state from the screen (chunk 11) ----------

describe('Claude Code\'s state, closer to the other app', () => {
  test('a spinner in the window title and agents in the background are work; the transcript viewer and the model picker hold the state', () => {
    expect(titleWorking('⠂ Fix the login')).toBe(true);
    expect(titleWorking('✳ Fix the login')).toBe(false);
    expect(titleWorking('')).toBe(false);
    expect(screenSignals('some text', '⠐ Fix').working).toBe(true);
    expect(screenSignals('some text', '✳ Fix').working).toBe(false);
    expect(screenSignals('  Waiting for 2 background agents to finish').working).toBe(true);
    expect(screenSignals('Showing detailed transcript · ctrl+o to toggle').hold).toBe(true);
    expect(screenSignals(' Select model\n 1. Default').hold).toBe(true);
    expect(screenSignals('Showing detailed transcript', '⠐ Fix').working).toBe(false); // the viewer holds, whatever the title says
  });

  test('working turns idle only after 0.3 s; a turn that ended while nobody looked is done until seen; held screens keep the state; blocked wins', () => {
    let m = settleStatus('working', { now: 1000, seenAt: 0, looked: false }, {}).mem;
    expect(settleStatus('idle', { now: 1000 + IDLE_HOLD_MS - 1, seenAt: 0, looked: false }, m).status).toBe('working');
    const ended = settleStatus('idle', { now: 1400, seenAt: 0, looked: false }, m);
    expect(ended.status).toBe('done');
    expect(settleStatus('idle', { now: 1500, seenAt: 1450, looked: true }, ended.mem).status).toBe('idle'); // seen: idle
    const watched = settleStatus('idle', { now: 1400, seenAt: 0, looked: true }, m);
    expect(watched.status).toBe('idle'); // it ended on screen: not done
    m = settleStatus('working', { now: 2000, seenAt: 0, looked: false }, {}).mem;
    expect(settleStatus('idle', { now: 5000, seenAt: 0, looked: false, hold: true }, m).status).toBe('working');
    expect(settleStatus('blocked', { now: 2100, seenAt: 0, looked: false }, m).status).toBe('blocked');
  });
});

describe.skipIf(isWin)('a real host reads the window title', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-s6st-')));
  const tdir = join(root, 'terminal'), w = join(root, 'work');
  let c: HostConnection;
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('a spinner in the title is working; the idle title after it, with nobody looking, is done', async () => {
    mkdirSync(w, { recursive: true });
    c = await startHost(tdir, [], { HOME: root, PS1: '$ ', ENV: '' });
    const p = await c.call('spawn', { argv: ['/bin/sh'], cwd: w, name: 'api', label: 'api', agent: 'claude', env: shellEnv });
    const status = async () => ((await c.call('list')).panes as any[]).find((x) => x.pane_id === p.pane_id).status;
    await until('a prompt', async () => (await c.call('read', { pane: p.pane_id, lines: 5 })).text.includes('$'));
    await until('idle', async () => (await status()) === 'idle');
    await c.call('prompt', { pane: p.pane_id, text: "printf '\\033]0;\\342\\240\\202 Fix the login\\007'" });
    await until('working from the title', async () => (await status()) === 'working');
    await c.call('prompt', { pane: p.pane_id, text: "printf '\\033]0;\\342\\234\\263 Fix the login\\007'" });
    await until('done: it ended while nobody looked', async () => (await status()) === 'done');
  }, 30_000);
});

// ---------- the view's settings (chunk 9, part) ----------

describe('the view\'s settings read from the config', () => {
  test('numbers in their range, else the default; switches true or false; the config check says what is wrong', () => {
    expect(tuiSetting({ mouse_scroll_lines: 5 }, 'mouse_scroll_lines')).toBe(5);
    expect(tuiSetting({ mouse_scroll_lines: 0 }, 'mouse_scroll_lines')).toBeUndefined();
    expect(tuiSetting({ sidebar_width: 40 }, 'sidebar_width')).toBeUndefined();
    expect(tuiSetting(undefined, 'sidebar_width')).toBeUndefined();
    expect(tuiSettingProblems({ mouse_scroll_lines: 'x', prompt_new_tab_name: 'no', sidebar_width: 24 })).toEqual([
      'tui.mouse_scroll_lines: must be a whole number from 1 to 20 (lines one turn of the wheel scrolls a pane back)', 'tui.prompt_new_tab_name: must be true or false']);
    expect(checkConfig(JSON.stringify({ tui: { sidebar_width: 99, confirm_close: false } })).errors).toEqual([`tui.sidebar_width: must be a whole number from 18 to 36 (the open sidebar's width in columns, until it is dragged)`]);
  });
});
