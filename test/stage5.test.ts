// Stage 5: the gaps left by stages 3 and 4. A tab's arrangement kept by the host and changed from a script (zoom,
// resize, swap, neighbour, the layout), what runs in a pane, clearing a pane; through the pure rules and a real host.
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boxesOf, isSide, neighbourOf, parsePs, parseStat, placeHints, resizeBy, splitNamedId, swapPanes, tagAgents, treeFor, VtScreen as Screen, withNamed, zoomAfter, type TerminalDriver } from '../server/terminal/driver';
import { leaves } from '../server/terminal/tui/tree';
import { Store } from '../server/db';
import { Engine } from '../server/engine';
import { makeApi } from '../server/api';
import { loadConfig } from '../server/config';

describe('a tab\'s arrangement: the rules', () => {
  test('a tab without one is the automatic row; a kept one is brought in line with the panes; a scripted split goes where it asked', () => {
    expect(treeFor(null, [])).toBeNull();
    expect(leaves(treeFor(null, ['p1', 'p2', 'p3']))).toEqual(['p1', 'p2', 'p3']);
    const kept = { dir: 'col', ratio: 0.5, a: { pane: 'p1' }, b: { pane: 'p9' } };
    expect(leaves(treeFor(kept, ['p1', 'p2']))).toEqual(['p1', 'p2']); // p9 is gone, p2 has a place
    expect(treeFor({ dir: 'nope' }, ['p1'])).toEqual({ pane: 'p1' }); // not a tree: the automatic one
    const hint = placeHints([{ pane_id: 'p2', place: { beside: 'p1', dir: 'down' } }, { pane_id: 'p3' }]);
    expect(treeFor(null, ['p1', 'p3', 'p2'], hint)).toEqual({ dir: 'row', ratio: 0.5, a: { dir: 'col', ratio: 0.5, a: { pane: 'p1' }, b: { pane: 'p2' } }, b: { pane: 'p3' } });
  });

  test('boxes as shares of the tab, the neighbour on each side (never round the edge), a swap keeps the shape', () => {
    const t = treeFor({ dir: 'col', ratio: 0.5, a: { dir: 'row', ratio: 0.5, a: { pane: 'p1' }, b: { pane: 'p2' } }, b: { pane: 'p3' } }, ['p1', 'p2', 'p3'])!;
    expect(boxesOf(t)).toEqual([{ pane: 'p1', x: 0, y: 0, w: 0.5, h: 0.5 }, { pane: 'p2', x: 0.5, y: 0, w: 0.5, h: 0.5 }, { pane: 'p3', x: 0, y: 0.5, w: 1, h: 0.5 }]);
    expect(neighbourOf(t, 'p1', 'right')).toBe('p2');
    expect(neighbourOf(t, 'p1', 'down')).toBe('p3');
    expect(neighbourOf(t, 'p3', 'up')).toBe('p1');
    expect(neighbourOf(t, 'p1', 'left')).toBeNull();
    expect(neighbourOf(t, 'p7', 'left')).toBeNull();
    const s = swapPanes(t, 'p1', 'p3');
    expect(leaves(s)).toEqual(['p3', 'p2', 'p1']);
    expect(boxesOf(s).map((b) => [b.w, b.h])).toEqual(boxesOf(t).map((b) => [b.w, b.h]));
    expect(swapPanes(t, 'p1', 'p1')).toBe(t);
  });

  test('a resize moves the pane\'s own border by a share of the tab; with no border that way nothing changes', () => {
    const t = treeFor(null, ['p1', 'p2'])!;
    const r = resizeBy(t, 'p1', 'right', 0.1) as any;
    expect(r.ratio).toBe(0.6);
    expect((resizeBy(t, 'p1', 'right') as any).ratio).toBe(0.55); // a twentieth by default
    expect(resizeBy(t, 'p1', 'up')).toEqual(t); // nothing stacked: no border to move
    expect(isSide('left')).toBe(true);
    expect(isSide('north')).toBe(false);
  });

  test('zoom: on, off, the other way; another pane takes the zoom over; a pane alone is never zoomed', () => {
    expect(zoomAfter(null, 'p1', 'toggle', 2)).toBe('p1');
    expect(zoomAfter('p1', 'p1', 'toggle', 2)).toBeNull();
    expect(zoomAfter('p2', 'p1', 'toggle', 2)).toBe('p1');
    expect(zoomAfter('p1', 'p1', 'on', 2)).toBe('p1');
    expect(zoomAfter('p1', 'p1', 'off', 2)).toBeNull();
    expect(zoomAfter(null, 'p1', 'on', 1)).toBeNull();
  });
});

describe('what runs in a pane, and clearing one: the rules', () => {
  test('/proc stat lines, a name with spaces and brackets included; ps lines', () => {
    expect(parseStat('4242 (my (odd) prog) S 1 4242 4200 34816 4300 4194304 0')).toEqual({ pid: 4242, pgrp: 4242, session: 4200, tpgid: 4300 });
    expect(parseStat('garbage')).toBeNull();
    expect(parsePs('  101   101   205 /bin/zsh -l\n  205   205   205 vim notes.md\nnot a line\n')).toEqual([
      { pid: 101, pgrp: 101, tpgid: 205, command: '/bin/zsh -l' }, { pid: 205, pgrp: 205, tpgid: 205, command: 'vim notes.md' },
    ]);
  });

  test('a clear empties the scroll-back and brings the cursor\'s line to the top; nothing on the alternate screen; it waits out a sequence', () => {
    const s = new Screen(20, 4);
    s.write('one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n$ ab');
    expect(s.history.length).toBeGreaterThan(0);
    const b = s.clearBytes()!;
    s.write(b);
    expect(s.history).toEqual([]);
    expect(s.lines()[0]).toBe('$ ab');
    expect(s.cursor).toEqual({ x: 4, y: 0 });
    s.write('\x1b[?1049h');
    expect(s.clearBytes()).toBeNull();
    s.write('\x1b[?1049l\x1b[3');
    expect(s.midSequence).toBe(true);
    s.write('1m');
    expect(s.midSequence).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('the arrangement from a script (a real host)', () => {
  test('zoom, resize, swap, neighbour, focus by direction, the tab\'s layout, what runs in a pane, clear; owner only', async () => {
    const { BuiltinDriver, HostConnection, readHostInfo, pidAlive } = await import('../server/terminal/driver');
    const root = mkdtempSync(join(tmpdir(), 'hj-arr-'));
    const dir = join(root, 't'), work = join(root, 'work'); mkdirSync(work);
    const d = new BuiltinDriver({ dir, openWindows: false });
    const store = new Store('', ':memory:');
    const engine = new Engine({ ...loadConfig(), dataDir: root, transcriptsDir: join(root, 'projects'), ownerName: 'Sam' }, store, d);
    const api = makeApi(engine);
    const call = async (method: string, path: string, body?: unknown, owner = true) => {
      const r = (await api(new Request('http://127.0.0.1:4400' + path, { method, headers: { 'x-shiftboss': '1', 'content-type': 'application/json', ...(owner ? { 'x-shiftboss-actor': 'owner' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }), new URL('http://127.0.0.1:4400' + path)))!;
      return { status: r.status, body: await r.json() as any };
    };
    try {
      const ws = (await call('POST', '/api/terminal/workspaces', { cwd: work })).body;
      const a = ws.pane_id, tab = ws.tab_id;
      const b = (await call('POST', `/api/terminal/panes/${a}/split`, { direction: 'right' })).body.pane_id;
      const c = (await call('POST', `/api/terminal/panes/${b}/split`, { direction: 'down' })).body.pane_id;
      // read without a view: a | (b over c)
      let lay = (await call('GET', `/api/terminal/tabs/${tab}/layout`)).body;
      expect(lay.boxes.map((x: any) => x.pane)).toEqual([a, b, c]);
      expect(lay).toMatchObject({ zoomed: null, manual: false });
      expect((await call('GET', `/api/terminal/panes/${a}/neighbour?direction=right`)).body.neighbour).toBe(b);
      expect((await call('GET', `/api/terminal/panes/${b}/neighbour?direction=down`)).body.neighbour).toBe(c);
      expect((await call('GET', `/api/terminal/panes/${a}/neighbour?direction=left`)).body.neighbour).toBeNull();
      expect((await call('GET', `/api/terminal/panes/${a}/neighbour?direction=sideways`)).status).toBe(400);
      expect((await call('GET', `/api/terminal/panes/${a}/neighbour?direction=left`, undefined, false)).status).toBe(403);
      expect((await call('POST', `/api/terminal/panes/${a}/neighbour`, {})).status).toBe(405);
      // focus by direction
      expect((await call('POST', `/api/terminal/panes/${c}/focus`, { direction: 'up' })).body.focused).toBe(b);
      // swap by direction and by id; the shape stays
      expect((await call('POST', `/api/terminal/panes/${a}/swap`, { direction: 'right' })).body).toMatchObject({ swapped: true, with: b });
      lay = (await call('GET', `/api/terminal/tabs/${tab}/layout`)).body;
      expect(lay.boxes.map((x: any) => x.pane)).toEqual([b, a, c]);
      expect(lay.manual).toBe(true);
      expect((await call('POST', `/api/terminal/panes/${a}/swap`, { with: b })).body.swapped).toBe(true);
      expect((await call('POST', `/api/terminal/panes/${a}/swap`, { direction: 'left' })).body).toMatchObject({ swapped: false, with: null });
      expect((await call('POST', `/api/terminal/panes/${a}/swap`, {})).status).toBe(400);
      // resize: a's border right by a tenth
      expect((await call('POST', `/api/terminal/panes/${a}/resize`, { direction: 'right', amount: 0.1 })).body.changed).toBe(true);
      lay = (await call('GET', `/api/terminal/tabs/${tab}/layout`)).body;
      expect(lay.boxes[0].w).toBe(0.6);
      expect((await call('POST', `/api/terminal/panes/${a}/resize`, { direction: 'up' })).body.changed).toBe(false);
      expect((await call('POST', `/api/terminal/panes/${a}/resize`, { direction: 'right', amount: 3 })).status).toBe(400);
      // zoom on, the other way, off
      expect((await call('POST', `/api/terminal/panes/${c}/zoom`, { mode: 'on' })).body.zoomed).toBe(true);
      expect((await call('GET', `/api/terminal/tabs/${tab}/layout`)).body.zoomed).toBe(c);
      const listed = await d.layoutList();
      expect(listed.panes.find((p: any) => p.pane_id === c).focused).toBe(true);
      expect((await call('POST', `/api/terminal/panes/${c}/zoom`, {})).body.zoomed).toBe(false);
      expect((await call('POST', `/api/terminal/panes/${c}/zoom`, { mode: 'big' })).status).toBe(400);
      // what runs in it: the shell, and in front of it a program started there
      await d.arrange('show', { pane: c });
      const proc = (await call('GET', `/api/terminal/panes/${c}/process`)).body;
      expect(proc.shell_pid).toBe(listed.panes.find((p: any) => p.pane_id === c).pid);
      if (process.platform === 'linux') expect(proc.foreground.some((f: any) => f.pid === proc.shell_pid || f.argv.length > 0)).toBe(true);
      // clear: what was printed goes; the program is told nothing
      const info = readHostInfo(dir)!;
      const h = await HostConnection.open(info.socket, info.token);
      try {
        await h.call('spawn', { argv: ['sh', '-c', 'for i in 1 2 3 4 5 6 7 8 9; do echo line-$i; done; sleep 30'], cwd: work, tab, agent: 'shell', label: 'printer' });
        // The driver's list follows the host's change notice, so the new pane may take a moment to show.
        let printer = '';
        for (let i = 0; i < 60 && !printer; i++) {
          printer = (await d.layoutList()).panes.find((p: any) => p.label === 'printer')?.pane_id ?? '';
          if (!printer) await Bun.sleep(50);
        }
        expect(printer).not.toBe('');
        for (let i = 0; i < 50 && !(await d.read(printer, 50)).includes('line-9'); i++) await Bun.sleep(100);
        expect((await call('POST', `/api/terminal/panes/${printer}/clear`, {})).body).toMatchObject({ ok: true, cleared: true });
        expect(await d.read(printer, 50)).not.toContain('line-1');
        const p2 = (await call('GET', `/api/terminal/panes/${printer}/process`)).body;
        if (process.platform === 'linux') expect(p2.foreground.map((f: any) => f.argv[0])).toContain('sleep');
      } finally { h.close(); }
      expect((await call('POST', `/api/terminal/panes/p999/zoom`, {})).status).toBe(404);
    } finally {
      engine.stop(); d.disconnect();
      const info = readHostInfo(dir);
      if (info && pidAlive(info.pid)) { try { const c = await HostConnection.open(info.socket, info.token); await c.call('stop', { force: true, forget: true }); c.close(); } catch { /* going */ } }
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});

describe('named terminals on the board: the rules', () => {
  test('a named terminal\'s ids say which terminal; the main one\'s and the other terminal\'s are left alone', () => {
    expect(splitNamedId('@build/p3')).toEqual({ name: 'build', inner: 'p3' });
    expect(splitNamedId('p3')).toBeNull();
    expect(splitNamedId('w5:p1')).toBeNull();
    expect(splitNamedId('@Build/p3')).toBeNull();
    expect(splitNamedId('@build/x3')).toBeNull();
    expect(tagAgents('build', [{ agent: 'claude', agent_status: 'idle', cwd: '/w', focused: false, pane_id: 'p3', tab_id: 't2', workspace_id: 'w1', name: 'api' }]))
      .toEqual([{ agent: 'claude', agent_status: 'idle', cwd: '/w', focused: false, pane_id: '@build/p3', tab_id: '@build/t2', workspace_id: '@build/w1', name: 'api', terminal: 'build' }]);
  });

  test('listing adds the running named terminals; each call reaches the terminal its pane is in; a move between terminals is refused', async () => {
    const calls: string[] = [];
    const fake = (who: string, panes: string[]): TerminalDriver => ({
      kind: 'builtin', check: async () => ({ installed: true, answering: true, agents: 0, detail: 'ok' }),
      list: async () => panes.map((p) => ({ agent: 'claude', agent_status: 'idle', cwd: '/w', focused: false, pane_id: p, tab_id: 't1', workspace_id: 'w1', name: `${who}-${p}` })),
      read: async (p: string) => { calls.push(`${who} read ${p}`); return 'text'; }, panes: async () => [], tabs: async () => [], layout: async () => [],
      spawnAgent: async () => 'p9', prompt: async (p: string, t: string) => { calls.push(`${who} prompt ${p} ${t}`); },
      interrupt: async (p: string) => { calls.push(`${who} esc ${p}`); }, focus: async () => {}, close: async (p: string) => { calls.push(`${who} close ${p}`); },
      renamePane: async () => {}, renameAgent: async () => {}, renameTab: async () => {}, movePane: async () => {}, movePaneToNewTab: async () => 't5',
      canChoose: (p: string) => p === 'p1', choose: async (p: string) => { calls.push(`${who} choose ${p}`); return { typed: true } as any; },
      legacyPane: () => true,
    });
    let running = ['build'];
    const d = withNamed(fake('main', ['p1']), { running: () => running, driver: (n) => fake(n, ['p1', 'p2']) });
    expect((await d.list('')).map((a) => [a.pane_id, a.terminal ?? null])).toEqual([['p1', null], ['@build/p1', 'build'], ['@build/p2', 'build']]);
    await d.prompt('@build/p2', 'hello'); await d.prompt('p1', 'hi'); await d.interrupt('@build/p1'); await d.close('@build/p2'); await d.read('p1');
    await d.choose!('@build/p1', {} as any);
    expect(calls).toEqual(['build prompt p2 hello', 'main prompt p1 hi', 'build esc p1', 'build close p2', 'main read p1', 'build choose p1']);
    expect(d.canChoose!('@build/p1')).toBe(true);
    expect(d.canChoose!('@build/p2')).toBe(false);
    expect(d.legacyPane!('@build/p1')).toBe(false); // never "in the other terminal"
    expect(d.legacyPane!('w5:p1')).toBe(true);
    expect(await d.movePaneToNewTab('@build/p1', 'x')).toBe('@build/t5');
    await expect(d.movePane('@build/p1', 't1', 'p1', 'right')).rejects.toThrow('between terminals');
    expect(d.kind).toBe('builtin');
    running = [];
    expect((await d.list('')).map((a) => a.pane_id)).toEqual(['p1']); // a stopped one is not asked
  });
});

describe.skipIf(process.platform === 'win32')('named terminals on the board (a real host, the stand-in Claude)', () => {
  test('a session in a named terminal is in the snapshot with the terminal\'s name; a prompt and Esc reach its pane', async () => {
    const { BuiltinDriver, createDriver, namedDir, HostConnection, readHostInfo, pidAlive } = await import('../server/terminal/driver');
    const root = mkdtempSync(join(tmpdir(), 'hj-named-'));
    const work = join(root, 'work'); mkdirSync(work);
    const fake = join(work, 'claude');
    writeFileSync(fake, `#!${process.execPath}\n` + readFileSync(join(import.meta.dir, 'fake-claude.js'), 'utf8')); chmodSync(fake, 0o755);
    const ndir = namedDir(root, 'build');
    const was = process.env.FAKE_CLAUDE_STATE;
    process.env.FAKE_CLAUDE_STATE = join(root, 'fake-state');
    const starter = new BuiltinDriver({ dir: ndir, claudeBin: fake, openWindows: false });
    const d = createDriver({ ...loadConfig(), terminal: 'builtin', dataDir: root });
    const store = new Store('', ':memory:');
    const engine = new Engine({ ...loadConfig(), dataDir: root, transcriptsDir: join(root, 'projects'), ownerName: 'Sam' }, store, d);
    const api = makeApi(engine);
    const until = async <T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 10_000): Promise<T> => {
      const end = Date.now() + ms;
      while (Date.now() < end) { const v = await f().catch(() => null); if (v) return v as T; await Bun.sleep(100); }
      throw new Error('timed out waiting for ' + what);
    };
    try {
      const pane = await starter.spawnAgent({ name: 'builder', cwd: work });
      expect(pane).toMatch(/^p\d+$/);
      await until('the session listed', async () => { await engine.tick(); return engine.snapshot().sessions.find((s) => s.name === 'builder'); });
      const snap = await (await api(new Request('http://127.0.0.1:4400/api/snapshot'), new URL('http://127.0.0.1:4400/api/snapshot')))!.json() as any;
      const s = snap.sessions.find((x: any) => x.name === 'builder');
      expect(s).toMatchObject({ terminal: 'build', paneId: `@build/${pane}` });
      expect(s.inHerdr).toBeUndefined();
      // the driver routes to the named host: a prompt is typed there and answered
      await until('idle', async () => { await engine.tick(); return engine.snapshot().sessions.find((x) => x.name === 'builder')?.status === 'idle'; });
      await d.prompt(s.paneId, 'hello from the board');
      await until('the answer on its screen', async () => (await d.read(s.paneId, 40)).includes('got: hello from the board'));
      expect(await starter.read(pane, 40)).toContain('got: hello from the board');
      await d.interrupt(s.paneId);
    } finally {
      engine.stop(); starter.disconnect(); (d as any).disconnect?.(); d.namedDriver?.('build') && (d.namedDriver('build') as any).disconnect?.();
      if (was === undefined) delete process.env.FAKE_CLAUDE_STATE; else process.env.FAKE_CLAUDE_STATE = was;
      const info = readHostInfo(ndir);
      if (info && pidAlive(info.pid)) { try { const c = await HostConnection.open(info.socket, info.token); await c.call('stop', { force: true, forget: true }); c.close(); } catch { /* going */ } }
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});

describe('worktree events', () => {
  test('the types, their groups and lines', async () => {
    const { parseEventTypes, eventFilter, eventLine } = await import('../server/automation');
    expect(parseEventTypes('worktree.*')).toEqual(['worktree.*']);
    expect(parseEventTypes('worktree.removed')).toEqual(['worktree.removed']);
    expect(String(parseEventTypes('worktree.moved'))).toContain('worktree.*');
    const keep = eventFilter(['worktree.'], null);
    expect(keep({ type: 'worktree.created', at: 'x' })).toBe(true);
    expect(keep({ type: 'session.ended', at: 'x' })).toBe(false);
    expect(eventLine({ type: 'worktree.created', at: '2026-11-28T10:00:00Z', branch: 'feat/x', path: '/w/api/feat-x', workspace: 'w3' })).toBe('10:00:00 worktree feat/x made at /w/api/feat-x (w3)');
    expect(eventLine({ type: 'worktree.removed', at: '2026-11-28T10:00:01Z', path: '/w/api/feat-x', forced: true })).toBe('10:00:01 worktree at /w/api/feat-x removed (forced)');
  });

  test.skipIf(process.platform === 'win32')('for real: made, opened and removed through ShiftBoss are told on the event stream', async () => {
    const { BuiltinDriver, HostConnection, readHostInfo, pidAlive } = await import('../server/terminal/driver');
    const root = mkdtempSync(join(tmpdir(), 'hj-wtev-'));
    const repo = join(root, 'api'); mkdirSync(repo);
    const git = (...args: string[]) => { const r = Bun.spawnSync(['git', '-c', 'user.name=Sam', '-c', 'user.email=sam@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' }); if (r.exitCode !== 0) throw new Error(r.stderr.toString()); return r.stdout.toString(); };
    git('init', '-q'); writeFileSync(join(repo, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'first');
    const dir = join(root, 'terminal');
    const d = new BuiltinDriver({ dir, openWindows: false });
    const engine = new Engine({ ...loadConfig(), dataDir: root, transcriptsDir: join(root, 'projects'), ownerName: 'Sam', worktreesDir: join(root, 'wt') }, new Store('', ':memory:'), d);
    const api = makeApi(engine);
    const req = (method: string, path: string, body?: unknown) => api(new Request('http://127.0.0.1:4400' + path, { method, headers: { 'x-shiftboss': '1', 'content-type': 'application/json', 'x-shiftboss-actor': 'owner' }, body: body === undefined ? undefined : JSON.stringify(body) }), new URL('http://127.0.0.1:4400' + path));
    const call = async (method: string, path: string, body?: unknown) => { const r = (await req(method, path, body))!; return { status: r.status, body: await r.json() as any }; };
    try {
      const res = (await req('GET', '/api/events?types=worktree.*'))!;
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const next = async () => { while (!buf.includes('\n')) { const { value } = await reader.read(); buf += dec.decode(value); } const i = buf.indexOf('\n'); const l = buf.slice(0, i); buf = buf.slice(i + 1); return JSON.parse(l); };
      expect((await next()).type).toBe('hello');
      const made = await call('POST', '/api/worktrees', { cwd: repo, branch: 'feat/x' });
      expect(made.status).toBe(201);
      expect(await next()).toMatchObject({ type: 'worktree.created', branch: 'feat/x', path: made.body.path, workspace: made.body.workspace_id });
      await call('POST', `/api/terminal/workspaces/${made.body.workspace_id}/close`, { force: true });
      for (let i = 0; i < 50 && (await call('GET', '/api/terminal/layout')).body.workspaces.some((w: any) => w.workspace_id === made.body.workspace_id); i++) await Bun.sleep(100);
      const opened = await call('POST', '/api/worktrees/open', { cwd: repo, branch: 'feat/x' });
      expect(await next()).toMatchObject({ type: 'worktree.opened', branch: 'feat/x', workspace: opened.body.workspace_id });
      expect((await call('POST', '/api/worktrees/remove', { path: made.body.path, force: true })).status).toBe(200);
      expect(await next()).toMatchObject({ type: 'worktree.removed', path: made.body.path, forced: true });
      await reader.cancel();
    } finally {
      engine.stop(); d.disconnect();
      const info = readHostInfo(dir);
      if (info && pidAlive(info.pid)) { try { const c = await HostConnection.open(info.socket, info.token); await c.call('stop', { force: true, forget: true }); c.close(); } catch { /* going */ } }
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});

describe('the view: links passed through, layout options, the clipboard, the wheel sideways', () => {
  test('an OSC 8 link a program wrote reaches the outer terminal around its own cells, by id, and is closed after them', async () => {
    const { Emulator } = await import('../server/terminal/tui/emu');
    const { diff, Grid, linkId, linkUri } = await import('../server/terminal/tui/grid');
    const e = new Emulator(30, 2);
    await e.writeAsync('see \x1b]8;;https://example.com/docs\x1b\\the docs\x1b]8;;\x1b\\ now');
    const g = new Grid(30, 2);
    e.paint(g, { x: 0, y: 0, w: 30, h: 2 });
    const id = linkId('https://example.com/docs');
    expect(id).toBeGreaterThan(0);
    expect(linkUri(id)).toBe('https://example.com/docs');
    expect([...g.link.slice(0, 16)]).toEqual([0, 0, 0, 0, id, id, id, id, id, id, id, id, 0, 0, 0, 0]);
    const out = diff(null, g);
    expect(out).toContain(`\x1b]8;id=hj${id};https://example.com/docs\x1b\\\x1b[0;4mthe docs\x1b]8;;\x1b\\`); // (the emulator underlines a link)
    // Unchanged cells with the same link send nothing; drawing over a link takes it away.
    const g2 = new Grid(30, 2); g2.copyFrom(g);
    expect(diff(g, g2)).toBe('');
    g2.set(5, 0, 'X');
    expect(g2.link[5]).toBe(0);
    // An address with a control character in it is never passed on.
    expect(linkId('https://example.com/\x1b[2J')).toBe(0);
    expect(linkId('')).toBe(0);
    e.dispose();
  });

  test('the tab row at the bottom; pane borders always, auto and off', async () => {
    const { computeLayout } = await import('../server/terminal/tui/layout');
    const top = computeLayout({ cols: 120, rows: 30, panes: 2, focus: 0, side: 'open', zoom: false });
    expect([top.tabRow.y, top.main.y]).toEqual([0, 1]);
    const bottom = computeLayout({ cols: 120, rows: 30, panes: 2, focus: 0, side: 'open', zoom: false, tabBar: 'bottom' });
    expect([bottom.tabRow.y, bottom.main.y, bottom.main.h]).toEqual([29, 0, 29]);
    const off = computeLayout({ cols: 120, rows: 30, panes: 2, focus: 0, side: 'open', zoom: false, borders: 'off' });
    expect(off.panes.map((p) => [p.boxed, p.box.w, p.body.w, p.body.h])).toEqual([[false, 47, 46, 29], [false, 47, 47, 29]]); // an empty cell between them
    expect(off.panes[0].body.x).toBe(off.panes[0].box.x);
    const one = computeLayout({ cols: 120, rows: 30, panes: 1, focus: 0, side: 'open', zoom: false, borders: 'always' });
    expect([one.panes[0].boxed, one.panes[0].body.w]).toEqual([true, one.main.w - 2]);
    const auto = computeLayout({ cols: 120, rows: 30, panes: 1, focus: 0, side: 'open', zoom: false });
    expect(auto.panes[0].boxed).toBe(false);
  });

  test('the system clipboard: which program reads it where, one line of it for a field, none when nothing answers', async () => {
    const { clipboardLine, clipboardReaders, readClipboard } = await import('../server/terminal/tui/notify');
    expect(clipboardReaders('darwin', {})).toEqual([['pbpaste']]);
    expect(clipboardReaders('linux', { WAYLAND_DISPLAY: 'wayland-0' })[0][0]).toBe('wl-paste');
    expect(clipboardReaders('linux', { DISPLAY: ':0' }).map((r) => r[0])).toEqual(['xclip', 'xsel']);
    expect(clipboardReaders('linux', {})).toEqual([]); // no display: none
    expect(clipboardReaders('win32', {})[0][0]).toBe('powershell.exe');
    expect(clipboardLine('\n  needle\x1b[2J here\nsecond')).toBe('  needle[2J here');
    if (process.platform !== 'win32') {
      expect(await readClipboard([['no-such-program-for-hj'], ['sh', '-c', 'printf "from the clipboard"']])).toBe('from the clipboard');
      expect(await readClipboard([['no-such-program-for-hj']])).toBeNull();
      expect(await readClipboard([])).toBeNull();
    }
  });

  test('copying also reaches the system clipboard on a local display (many terminals ignore OSC 52), never over SSH', async () => {
    const { clipboardWriters, writeClipboard } = await import('../server/terminal/tui/notify');
    expect(clipboardWriters('darwin', {})).toEqual([['pbcopy']]);
    expect(clipboardWriters('linux', { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }).map((r) => r[0])).toEqual(['wl-copy', 'xclip', 'xsel']);
    expect(clipboardWriters('linux', {})).toEqual([]);
    expect(clipboardWriters('linux', { DISPLAY: ':0', SSH_CONNECTION: '1 2 3 4' })).toEqual([]);
    expect(clipboardWriters('darwin', { SSH_TTY: '/dev/pts/1' })).toEqual([]);
    expect(clipboardWriters('win32', {})[0][0]).toBe('powershell.exe');
    expect(writeClipboard('x', [['no-such-program-for-hj']])).toBe(false);
    expect(writeClipboard('x', [])).toBe(false);
    if (process.platform !== 'win32') {
      const { mkdtempSync, readFileSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const out = join(mkdtempSync(join(tmpdir(), 'hj-clip-')), 'got');
      expect(writeClipboard('copied 漢', [['no-such-program-for-hj'], ['sh', '-c', `cat > ${out}`]])).toBe(true);
      for (let i = 0; i < 50 && readFileSync(out, { flag: 'a+' }).toString() !== 'copied 漢'; i++) await Bun.sleep(20);
      expect(readFileSync(out, 'utf8')).toBe('copied 漢');
    }
  });

  test('the outer terminal\'s look and background are answers, never typing; an OSC is read only while one was asked for', async () => {
    const { InputParser, parseOscColour } = await import('../server/terminal/tui/keys');
    const p = new InputParser();
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(p.feed(enc('\x1b[?997;1n\x1b[?997;2n'))).toEqual([{ t: 'reply', kind: 'scheme', dark: true }, { t: 'reply', kind: 'scheme', dark: false }]);
    p.oscUntil = Date.now() + 2000;
    expect(p.feed(enc('\x1b]11;rgb:ffff/ffff/f0f0\x1b\\'))).toEqual([{ t: 'reply', kind: 'bg', rgb: 0xfffff0 }]);
    expect(p.oscUntil).toBe(0);
    expect(p.feed(enc('\x1b]x')).map((t) => t.t)).toEqual(['seq', 'text']); // not asked: Alt+] and a key, as typed
    expect(parseOscColour('11;rgb:00/80/ff')).toBe(0x0080ff);
    expect(parseOscColour('12;rgb:00/80/ff')).toBeNull();
    // the wheel tilted sideways is its own report for a program
    const { encodeMouse } = await import('../server/terminal/tui/mouse');
    const { MOUSE_CLICK } = await import('../server/terminal/tui/modes');
    const modes = { mouse: MOUSE_CLICK, mouseSgr: true, mouseUrxvt: false, mouseUtf8: false };
    expect(Buffer.from(encodeMouse(modes, { kind: 'wheel', x: 1, y: 2, button: 0, hwheel: -1 })!).toString()).toBe('\x1b[<66;2;3M');
    expect(Buffer.from(encodeMouse(modes, { kind: 'wheel', x: 1, y: 2, button: 0, hwheel: 1 })!).toString()).toBe('\x1b[<67;2;3M');
  });
});

describe('themes: light and dark, and colours of the owner\'s own', () => {
  test('tui.theme as a name or an object; what is wrong in it is said', async () => {
    const { readThemeConfig } = await import('../server/terminal/tui/theme');
    expect(readThemeConfig('nord')).toEqual({ cfg: { name: 'nord', autoSwitch: false, darkName: null, lightName: null, custom: {}, customLight: {}, customDark: {} }, problems: [] });
    const r = readThemeConfig({ name: 'dracula', auto_switch: true, dark_name: 'tokyo-night', light_name: 'one-light', custom: { accent: '#ff79c6', red: 'rgb(255, 85, 85)', light: { accent: '#010203' }, dark: { text: 'default' }, sparkle: '#fff', green: 'nope' } });
    expect(r.cfg).toMatchObject({ name: 'dracula', autoSwitch: true, darkName: 'tokyo-night', lightName: 'one-light', custom: { accent: '#ff79c6', red: 'rgb(255, 85, 85)' }, customLight: { accent: '#010203' }, customDark: { text: 'default' } });
    expect(r.problems.length).toBe(2);
    expect(r.problems.join('\n')).toContain('sparkle');
    expect(r.problems.join('\n')).toContain('"nope" is not a colour');
    expect(readThemeConfig({ dark_name: 'tokio' }).problems[0]).toContain('tui.theme.dark_name');
  });

  test('auto_switch picks by the terminal\'s look; the owner\'s colours go over the look, for light or dark too', async () => {
    const { customFor, lightBackground, parseColour, pickTheme, readThemeConfig, themeFor } = await import('../server/terminal/tui/theme');
    const { RGB, DEFAULT } = await import('../server/terminal/tui/grid');
    const cfg = readThemeConfig({ name: 'nord', auto_switch: true, dark_name: 'tokyo-night', custom: { accent: '#112233', light: { accent: '#445566' } } }).cfg;
    expect(themeFor(cfg, true)).toBe('tokyo-night');
    expect(themeFor(cfg, false)).toBe('catppuccin-latte'); // no light_name: that app's light default
    expect(themeFor(cfg, null)).toBe('tokyo-night'); // not told yet: the dark one
    expect(themeFor({ ...cfg, autoSwitch: false }, false)).toBe('nord');
    expect(themeFor({ ...cfg, autoSwitch: false }, false, 'gruvbox')).toBe('gruvbox');
    expect(customFor(cfg, false)).toEqual({ accent: '#445566' });
    expect(customFor(cfg, true)).toEqual({ accent: '#112233' });
    expect(lightBackground(0xfafafa)).toBe(true);
    expect(lightBackground(0x1e1e2e)).toBe(false);
    expect(parseColour('#abc')).toEqual({ rgb: 0xaabbcc });
    expect(parseColour('Transparent')).toBe('default');
    expect(parseColour('lightblue')).toEqual({ index: 12 });
    expect(parseColour('rgb(300, 0, 0)')).toBeNull();
    const env = { COLORTERM: 'truecolor', TERM: 'xterm-256color' };
    const t = pickTheme(env, 'linux', { name: 'nord', custom: { accent: '#112233', text: 'default', green: 'lightgreen' } });
    expect([t.blue, t.blueHi, t.ink, t.green]).toEqual([RGB | 0x112233, RGB | 0x112233, DEFAULT, 10]);
    const t256 = pickTheme({ TERM: 'xterm-256color' }, 'linux', { name: 'nord', custom: { accent: '#ff0000' } });
    expect(t256.blue).toBe(196);
    const basic = pickTheme({ TERM: 'linux' }, 'linux', { custom: { accent: '#ff0000', red: 'magenta' } });
    expect([basic.blue, basic.red]).toEqual([4, 5]); // a colour of its own needs more than the basic ones; a named one is kept
  });

  test('shiftboss config check names a wrong theme setting', async () => {
    const { checkConfig } = await import('../server/config');
    const r = checkConfig(JSON.stringify({ tui: { theme: { name: 'nord', custom: { accent: 'blurple' } } } }));
    expect(r.errors.join('\n')).toContain('tui.theme.custom.accent');
    expect(checkConfig(JSON.stringify({ tui: { theme: 'nord' } })).errors).toEqual([]);
  });
});

describe('the published schema of the local API', () => {
  const sample = (path: string) => path.replace(/\{id\}/g, () => (path.includes('/panes/') ? 'p1' : path.includes('/tabs/') ? 't1' : path.includes('/workspaces/') ? 'w1' : path.includes('/tasks/') ? 'T-1' : '1')).replace('{name}', 'lead');

  test('served at GET /api/schema, and every path in it is a route the API answers', async () => {
    const { API_SCHEMA } = await import('../server/schema');
    const { StubDriver } = await import('../server/terminal/stub');
    const dir = mkdtempSync(join(tmpdir(), 'hj-schema-'));
    const engine = new Engine({ ...loadConfig(), dataDir: dir, transcriptsDir: join(dir, 'projects'), ownerName: 'Sam' }, new Store('', ':memory:'), new StubDriver(dir, dir));
    const api = makeApi(engine);
    try {
      const r = (await api(new Request('http://127.0.0.1:4400/api/schema'), new URL('http://127.0.0.1:4400/api/schema')))!;
      const served = await r.json() as any;
      expect(served.openapi).toBe('3.1.0');
      expect(Object.keys(served.paths).length).toBeGreaterThan(30);
      for (const [path, ops] of Object.entries(API_SCHEMA.paths)) {
        for (const method of Object.keys(ops as object)) {
          const p = sample(path) + (path.endsWith('/neighbour') ? '?direction=left' : '');
          const url = new URL('http://127.0.0.1:4400' + p);
          const res = await api(new Request(url, { method: method.toUpperCase(), headers: { 'x-shiftboss': '1', 'content-type': 'application/json', 'x-shiftboss-actor': 'owner' }, body: method === 'get' ? undefined : '{}' }), url);
          expect([method, path, res === null]).toEqual([method, path, false]);
          if (path === '/api/events') { await res!.body?.cancel(); continue; }
          const b = await res!.json().catch(() => ({})) as any;
          expect([method, path, res!.status === 404 && b.error === 'Not found']).toEqual([method, path, false]); // the route exists (the stub may refuse it)
        }
      }
    } finally { engine.stop(); rmSync(dir, { recursive: true, force: true }); }
  });

  test('every route the scripting commands call is in it', async () => {
    const { API_SCHEMA } = await import('../server/schema');
    const paths = Object.entries(API_SCHEMA.paths).flatMap(([path, ops]) => Object.keys(ops as object).map((m) => [m.toUpperCase(), sample(path)] as const));
    let seen = 0;
    for (const file of ['cli/layout.ts', 'cli/script.ts', 'cli/worktree.ts']) {
      const src = readFileSync(join(import.meta.dir, '..', file), 'utf8');
      for (const m of src.matchAll(/call\('(GET|POST|PATCH|PUT|DELETE)', [`']([^`']+)[`']/g)) {
        const route = m[2].split('?')[0];
        const re = new RegExp('^' + route.split(/\$\{[^}]*\}/).map((x) => x.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('[^/]+') + '$');
        seen++;
        expect([file, m[1], route, paths.some(([meth, p]) => meth === m[1] && re.test(p))]).toEqual([file, m[1], route, true]);
      }
    }
    expect(seen).toBeGreaterThan(20);
  });
});
