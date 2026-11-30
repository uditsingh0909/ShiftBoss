// The CLI and the MCP server offer the same actions (mcp/parity.ts), send the same requests, and meet the same owner
// and lead checks, because the checks live in the server. Three parts: the table is complete both ways; the terminal
// arranging tool builds exactly the CLI's requests; and the real MCP server and the real CLI, run against the real API
// (stub terminal: lead idle on stub:p1, billing working on stub:p2), get the same answers, `call` first.
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { COMMANDS } from '../cli/completion';
import { layoutCmd } from '../cli/layout';
import { ARRANGE_ACTIONS, arrangeRequest, type ArrangeAction, type ArrangeArgs } from '../mcp/arrange';
import { PARITY } from '../mcp/parity';
import { makeApi } from '../server/api';
import { loadConfig } from '../server/config';
import { Store } from '../server/db';
import { Engine } from '../server/engine';
import { StubDriver } from '../server/terminal/stub';

const ROOT = join(import.meta.dir, '..');
const TOOLS = [...readFileSync(join(ROOT, 'mcp/server.ts'), 'utf8').matchAll(/registerTool\('([a-z_]+)'/g)].map((m) => m[1]);

describe('the table: every CLI command and every MCP tool', () => {
  test('every command and sub of the CLI is in the table', () => {
    const have = new Set(PARITY.map((p) => p.cli));
    const missing: string[] = [];
    for (const [cmd, c] of Object.entries(COMMANDS)) {
      if (c.subs?.length) { for (const s of c.subs) if (!have.has(`${cmd} ${s}`)) missing.push(`${cmd} ${s}`); }
      else if (!have.has(cmd)) missing.push(cmd);
    }
    expect(missing).toEqual([]);
  });

  test('every MCP tool is in the table, and the table names only real tools', () => {
    const named = new Set(PARITY.flatMap((p) => p.mcp));
    expect(TOOLS.filter((t) => !named.has(t))).toEqual([]);
    expect([...named].filter((t) => !TOOLS.includes(t))).toEqual([]);
    expect(new Set(TOOLS).size).toBe(TOOLS.length);
  });

  test('a command with no tool says why', () => {
    expect(PARITY.filter((p) => !p.mcp.length && !p.why?.trim()).map((p) => p.cli)).toEqual([]);
  });

  test('the HTTP API actions a session takes all have a tool', () => {
    for (const cli of ['import', 'need undo', 'session replacements', 'session get', 'pane split', 'worktree create', 'api schema', 'status'])
      expect(PARITY.find((p) => p.cli === cli)!.mcp.length).toBeGreaterThan(0);
  });
});

describe('terminal_arrange sends what shiftboss workspace|tab|pane sends', () => {
  const ANSWER = { workspace_id: 'w1', tab_id: 't1', pane_id: 'p1', text: '', focused: 'p1', zoomed: false, changed: true, swapped: true, with: 'p4', neighbour: 'p4',
    shell_pid: 1, foreground: [], cleared: true, boxes: [], label: 'x', closed: 1, index: 1 };
  const norm = (o: unknown) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));
  const cliRequest = async (noun: 'workspace' | 'tab' | 'pane', pos: string[], flags: Record<string, string>) => {
    const sent: any[] = [];
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const write = spyOn(process.stdout, 'write').mockImplementation(() => true);
    try { await layoutCmd(async (method, path, body) => { sent.push({ method, path, body: norm(body) }); return ANSWER; }, noun, pos, flags); }
    finally { log.mockRestore(); write.mockRestore(); }
    expect(sent.length).toBe(1);
    return sent[0];
  };
  const CASES: [ArrangeAction, ArrangeArgs, 'workspace' | 'tab' | 'pane', string[], Record<string, string>][] = [
    ['workspace_create', { cwd: '/tmp', label: 'api', focus: true }, 'workspace', ['create'], { cwd: '/tmp', label: 'api', focus: 'true' }],
    ['tab_create', { workspace: 'w2', env: { A: '1' } }, 'tab', ['create'], { workspace: 'w2', env: 'A=1' }],
    ['pane_split', { id: 'p3', direction: 'down', label: 'logs' }, 'pane', ['split', 'p3'], { direction: 'down', label: 'logs' }],
    ['pane_split', { id: 'p3' }, 'pane', ['split', 'p3'], {}],
    ['pane_read', { id: 'p3', lines: 20, screen: true }, 'pane', ['read', 'p3'], { lines: '20', screen: 'true' }],
    ['pane_focus', { id: 'p3', direction: 'left' }, 'pane', ['focus', 'p3'], { direction: 'left' }],
    ['pane_focus', { id: 'p3' }, 'pane', ['focus', 'p3'], {}],
    ['pane_zoom', { id: 'p3', zoom: 'on' }, 'pane', ['zoom', 'p3'], { on: 'true' }],
    ['pane_zoom', { id: 'p3' }, 'pane', ['zoom', 'p3'], {}],
    ['pane_resize', { id: 'p3', direction: 'up', amount: 0.1 }, 'pane', ['resize', 'p3'], { direction: 'up', amount: '0.1' }],
    ['pane_swap', { id: 'p3', with: 'p4' }, 'pane', ['swap', 'p3'], { with: 'p4' }],
    ['pane_swap', { id: 'p3', direction: 'right' }, 'pane', ['swap', 'p3'], { direction: 'right' }],
    ['pane_neighbour', { id: 'p3', direction: 'down' }, 'pane', ['neighbour', 'p3'], { direction: 'down' }],
    ['pane_process', { id: 'p3' }, 'pane', ['process', 'p3'], {}],
    ['pane_clear', { id: 'p3' }, 'pane', ['clear', 'p3'], {}],
    ['tab_layout', { id: 't2' }, 'tab', ['layout', 't2'], {}],
    ['workspace_rename', { id: 'w2', label: 'billing' }, 'workspace', ['rename', 'w2', 'billing'], {}],
    ['tab_rename', { id: 't2' }, 'tab', ['rename', 't2'], {}],
    ['pane_close', { id: 'p3', force: true }, 'pane', ['close', 'p3'], { force: 'true' }],
    ['workspace_close', { id: 'w2' }, 'workspace', ['close', 'w2'], {}],
    ['tab_move', { id: 't2', position: 1 }, 'tab', ['move', 't2', '1'], {}],
    ['workspace_move', { id: 'w2', position: 0 }, 'workspace', ['move', 'w2', '0'], {}],
    ['tab_close', { id: 't2' }, 'tab', ['close', 't2'], {}],
    ['pane_rename', { id: 'p3', label: 'web' }, 'pane', ['rename', 'p3', 'web'], {}],
    ['pane_move', { id: 'p3', new_tab: true, workspace: 'w1', label: 'z' }, 'pane', ['move', 'p3'], { 'new-tab': 'true', workspace: 'w1', label: 'z' }],
    ['pane_move', { id: 'p3', tab: 't4' }, 'pane', ['move', 'p3'], { tab: 't4' }],
  ];
  for (const [action, args, noun, pos, flags] of CASES) {
    test(`${action} ${JSON.stringify(args)}`, async () => {
      const q = arrangeRequest(action, args);
      expect({ method: q.method, path: q.path, body: norm(q.body) }).toEqual(await cliRequest(noun, pos, flags));
    });
  }

  test('every action is covered, and a wrong id or argument is refused before anything is sent', () => {
    expect(ARRANGE_ACTIONS.filter((a) => !CASES.some((c) => c[0] === a))).toEqual([]);
    expect(() => arrangeRequest('pane_close', { id: 't3' })).toThrow(/pane id/);
    expect(() => arrangeRequest('pane_split', { id: 'p3', direction: 'left' })).toThrow(/right or down/);
    expect(() => arrangeRequest('pane_resize', { id: 'p3' })).toThrow(/direction/);
    expect(() => arrangeRequest('pane_resize', { id: 'p3', direction: 'up', amount: 2 })).toThrow(/amount/);
    expect(() => arrangeRequest('workspace_move', { id: 'w2' })).toThrow(/position/);
  });
});

describe('the real MCP server and the real CLI against the real API', () => {
  let dir = '', port = 0, server: ReturnType<typeof Bun.serve>, store: Store;
  const sent: { method: string; path: string; actor: string | null; by: string | null; body: any }[] = [];
  const clients: Client[] = [];

  // A session's environment, as Claude Code gives a pane: never this test runner's own session.
  const envFor = (pane?: string): Record<string, string> => {
    const e: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(SHIFTBOSS_|SHIFTBOSS_|HERDR_|CLAUDE)/.test(k)) e[k] = v;
    return { ...e, SHIFTBOSS_PORT: String(port), SHIFTBOSS_DATA_DIR: dir, ...(pane ? { SHIFTBOSS_PANE: pane } : {}), CLAUDECODE: '1' };
  };
  const mcp = async (pane?: string) => {
    const c = new Client({ name: 'parity', version: '1' });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'mcp/server.ts')], env: envFor(pane), stderr: 'ignore' }));
    clients.push(c);
    return async (name: string, args: Record<string, unknown> = {}) => {
      // Arguments that do not fit the tool's schema are refused by the MCP layer, before the tool runs.
      try { const r: any = await c.callTool({ name, arguments: args }); return { error: !!r.isError, text: String(r.content?.[0]?.text ?? '') }; }
      catch (e) { return { error: true, text: (e as Error).message }; }
    };
  };
  const cli = async (args: string[], pane?: string) => {
    const p = Bun.spawn([process.execPath, join(ROOT, 'cli/shiftboss.ts'), ...args], { env: envFor(pane), stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: true });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out: out.trim(), err: err.trim() };
  };
  const writes = (path: string) => sent.filter((s) => s.path.startsWith(path) && s.method !== 'GET');
  const last = (path: string) => writes(path).slice(-2);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hj-parity-'));
    store = new Store('', ':memory:');
    store.saveSettings({ ...store.settings(), leadSession: 'lead' });
    const engine = new Engine({ ...loadConfig(), dataDir: dir, transcriptsDir: join(dir, 'none'), ownerName: 'Sam' }, store, new StubDriver(dir, dir));
    await engine.tick();
    const api = makeApi(engine);
    server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const text = req.method === 'GET' ? '' : await req.clone().text();
        sent.push({ method: req.method, path: url.pathname + url.search, actor: req.headers.get('x-shiftboss-actor'), by: req.headers.get('x-shiftboss-by'), body: text ? JSON.parse(text) : undefined });
        return (await api(req, url)) ?? new Response('Not found', { status: 404 });
      },
    });
    port = server.port!;
  });
  afterAll(async () => {
    for (const c of clients) await c.close().catch(() => {});
    server?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("need undo: the owner's, refused for a session in both until the owner allows Claude to decide", async () => {
    const n = store.addNeed({ kind: 'Decision', title: 'Ship it?', answers: ['Yes', 'No'], session: 'lead' });
    const tool = await mcp('stub:p2');
    expect((await tool('need_undo', { id: n.id })).error).toBe(true); // no owner_asked: refused by the tool itself
    const m = await tool('need_undo', { id: n.id, owner_asked: true });
    const c = await cli(['need', 'undo', String(n.id), '--as-owner'], 'stub:p2');
    expect(m.error).toBe(true);
    expect(m.text).toContain("is the owner's decision");
    expect(c.code).toBe(1);
    expect(c.err).toBe('shiftboss: ' + m.text.replace(/^ShiftBoss: /, ''));
    const [a, b] = last(`/api/needs/${n.id}/undo`);
    expect([a.actor, b.actor]).toEqual(['owner', 'owner']);
    expect(a.by && b.by).toBeTruthy();
  }, 30_000);

  test('import: the same body, the same result', async () => {
    const tasks = [{ extId: 'X-1', title: 'Fix the login', stage: 1 }, { extId: 'X-2', title: 'Write the notes', stage: 0, prio: 'P1' }];
    const file = join(dir, 'tasks.json');
    writeFileSync(file, JSON.stringify(tasks));
    const tool = await mcp('stub:p2');
    expect(await tool('tasks_import', { tasks })).toEqual({ error: false, text: '2 added, 0 updated' });
    expect(await cli(['import', file], 'stub:p2')).toMatchObject({ code: 0, out: '0 added, 2 updated' });
    const [a, b] = last('/api/import');
    expect(a.body).toEqual(b.body);
  }, 30_000);

  test('terminal arranging: the same request and the same answer in both', async () => {
    const tool = await mcp('stub:p2');
    const m = await tool('terminal_arrange', { action: 'pane_close', id: 'p1', force: true, owner_asked: true });
    const c = await cli(['pane', 'close', 'p1', '--force', '--as-owner'], 'stub:p2');
    expect(m.error).toBe(true);
    expect(c.code).toBe(1);
    expect(c.err).toBe('shiftboss: ' + m.text.replace(/^ShiftBoss: /, ''));
    const [a, b] = last('/api/terminal/panes/p1/close');
    expect([a.method, a.path, a.body, a.actor]).toEqual([b.method, b.path, b.body, b.actor]);
  }, 30_000);

  test('waiting for text: the same request', async () => {
    const tool = await mcp();
    await tool('session_wait', { session: 'lead', match: 'NEVER-SHOWN', timeoutSeconds: 1 });
    await cli(['wait', 'lead', '--match', 'NEVER-SHOWN', '--timeout', '1s']);
    const reqs = sent.filter((s) => s.path.startsWith('/api/sessions/lead/wait-output?')).map((s) => s.path.replace(/&pin=[^&]*/, ''));
    expect(reqs.length).toBeGreaterThanOrEqual(2);
    expect(reqs[0]).toBe('/api/sessions/lead/wait-output?timeout=1000&match=NEVER-SHOWN');
    expect(reqs.filter((r) => r === reqs[0]).length).toBe(2);
  }, 30_000);

  test('the read-only tools answer', async () => {
    const tool = await mcp();
    expect(await tool('replacements_list')).toEqual({ error: false, text: 'No replacements in the last day.' });
    const st = JSON.parse((await tool('status_get')).text);
    expect(st.sessions.map((s: any) => [s.name, s.status])).toEqual([['lead', 'idle'], ['billing', 'working'], ['ops', 'blocked']]);
    expect(JSON.parse((await tool('session_get', { session: 'lead' })).text)).toMatchObject({ name: 'lead', pane: 'stub:p1', status: 'idle' });
    expect((await tool('session_get', { session: 'nobody' })).error).toBe(true);
    expect(JSON.parse((await tool('api_schema')).text).openapi).toBeTruthy();
    expect((await tool('terminal_update_status')).error).toBe(false);
    expect((await tool('worktree', { action: 'create', branch: 'x' })).text).toContain("owner's");
  }, 30_000);
});
