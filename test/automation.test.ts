// Stage 4: scripting ShiftBoss. Waits (a session's state, a pane's output, a prompt and its wait as one request), the
// exit codes, the typed event stream and --json, through the pure rules and the real API with the stub terminal.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffEvents, eventFilter, eventLine, eventView, EXIT, exitFor, outputMatcher, parseDuration, parseEventTypes, parseStatuses, PROMPT_START_MS, waitForOutput, waitForStatus, waitLine, type WaitLook } from '../server/automation';
import { Store } from '../server/db';
import { Engine } from '../server/engine';
import { makeApi } from '../server/api';
import { loadConfig } from '../server/config';
import { StubDriver } from '../server/terminal/stub';

describe('waits: the rules', () => {
  test('statuses, times and patterns as a person types them', () => {
    expect(parseStatuses(undefined)).toEqual(['idle', 'done', 'blocked']);
    expect(parseStatuses('idle')).toEqual(['idle']);
    expect(parseStatuses('done, blocked,done')).toEqual(['done', 'blocked']);
    expect(parseStatuses('sleeping')).toContain('not sleeping');
    expect(parseDuration('30s')).toBe(30_000);
    expect(parseDuration('2m')).toBe(120_000);
    expect(parseDuration('1500')).toBe(1500);
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration(undefined)).toBeNull();
    expect(parseDuration('soon')).toContain('--timeout');
    expect(parseDuration('9999h')).toBe(86_400_000);
    const m = outputMatcher({ match: 'PASS' });
    expect(typeof m).toBe('function');
    expect((m as any)('a\nall tests PASS here\nz')).toBe('all tests PASS here');
    expect((m as any)('nothing')).toBeNull();
    const r = outputMatcher({ regex: '\\d+ pass' }) as any;
    expect(r('x\n 12 pass, 0 fail\ny')).toBe(' 12 pass, 0 fail');
    expect(outputMatcher({})).toContain('exactly one');
    expect(outputMatcher({ match: 'a', regex: 'b' })).toContain('exactly one');
    expect(outputMatcher({ regex: '(' })).toContain('Not a regular expression');
  });

  test('exit codes are distinct and the CLI maps each ending to one', () => {
    expect(new Set(Object.values(EXIT)).size).toBe(Object.keys(EXIT).length);
    expect([exitFor('matched'), exitFor('timeout'), exitFor('gone'), exitFor('stalled'), exitFor('what')]).toEqual([0, 3, 4, 5, 1]);
    expect(waitLine('lead', { result: 'matched', status: 'idle', waitedMs: 1200 })).toBe('lead is idle (after 1.2 s)');
    expect(waitLine('lead', { result: 'gone', waitedMs: 0 })).toContain('ended');
  });

  const fake = (states: (WaitLook | null)[]) => {
    let i = 0, t = 0;
    const subs = new Set<() => void>();
    return {
      io: { look: () => states[Math.min(i, states.length - 1)], subscribe: (fn: () => void) => { subs.add(fn); return () => subs.delete(fn); }, now: () => t, pollMs: 5 },
      step: (ms = 100) => { i++; t += ms; for (const f of subs) f(); },
      subs,
    };
  };

  test('a wait ends at once when the state is already there, and lets go of the engine', async () => {
    const f = fake([{ status: 'idle', paneId: 'p1' }]);
    expect(await waitForStatus(f.io, { pin: 'p1', until: ['idle'], timeoutMs: null })).toMatchObject({ result: 'matched', status: 'idle' });
    expect(f.subs.size).toBe(0);
  });

  test('working then done: matched on the change; a replaced session in another pane is gone; time runs out', async () => {
    const a = fake([{ status: 'working', paneId: 'p1' }, { status: 'working', paneId: 'p1' }, { status: 'done', paneId: 'p1' }]);
    const w = waitForStatus(a.io, { pin: 'p1', until: ['idle', 'done'], timeoutMs: null });
    a.step(); a.step();
    expect(await w).toMatchObject({ result: 'matched', status: 'done' });
    const b = fake([{ status: 'working', paneId: 'p1' }, { status: 'idle', paneId: 'p9' }]);
    const w2 = waitForStatus(b.io, { pin: 'p1', until: ['idle'], timeoutMs: null });
    b.step();
    expect(await w2).toMatchObject({ result: 'gone' });
    const c = fake([{ status: 'working', paneId: 'p1' }, null]);
    const w3 = waitForStatus(c.io, { pin: 'p1', until: ['idle'], timeoutMs: null });
    c.step();
    expect((await w3).result).toBe('gone');
    const d = fake([{ status: 'working', paneId: 'p1' }]);
    const w4 = waitForStatus(d.io, { pin: 'p1', until: ['idle'], timeoutMs: 250 });
    d.step(100); d.step(100); d.step(100);
    expect(await w4).toMatchObject({ result: 'timeout', status: 'working' });
  });

  test('after a prompt: the state it had before is not the answer; it must start within the time, or it stalled', async () => {
    // idle before the prompt; still idle a moment later is not "idle again".
    const a = fake([{ status: 'idle', paneId: 'p1', lastActivity: 'a' }, { status: 'idle', paneId: 'p1', lastActivity: 'a' }, { status: 'working', paneId: 'p1', lastActivity: 'b' }, { status: 'done', paneId: 'p1', lastActivity: 'c' }]);
    const w = waitForStatus(a.io, { pin: 'p1', until: ['idle', 'done'], timeoutMs: null, afterPrompt: { status: 'idle', lastActivity: 'a' } });
    let settled = false; void w.then(() => { settled = true; });
    a.step(); await Bun.sleep(20);
    expect(settled).toBe(false);
    a.step(); a.step();
    expect(await w).toMatchObject({ result: 'matched', status: 'done' });
    // A turn so short that only the activity time moved still counts as started.
    const b = fake([{ status: 'idle', paneId: 'p1', lastActivity: 'a' }, { status: 'idle', paneId: 'p1', lastActivity: 'b' }]);
    const w2 = waitForStatus(b.io, { pin: 'p1', until: ['idle'], timeoutMs: null, afterPrompt: { status: 'idle', lastActivity: 'a' } });
    b.step();
    expect((await w2).result).toBe('matched');
    // Nothing moves: stalled after PROMPT_START_MS.
    const c = fake([{ status: 'idle', paneId: 'p1', lastActivity: 'a' }]);
    const w3 = waitForStatus(c.io, { pin: 'p1', until: ['idle'], timeoutMs: null, afterPrompt: { status: 'idle', lastActivity: 'a' } });
    c.step(PROMPT_START_MS);
    expect(await w3).toMatchObject({ result: 'stalled', status: 'idle' });
  });

  test('an output wait reads until the pattern shows, ends as gone when the pane closes, or times out', async () => {
    let n = 0, t = 0;
    const r = await waitForOutput(async () => (++n >= 3 ? 'build ok\nDONE 3' : 'building'), outputMatcher({ regex: 'DONE \\d' }) as any, { timeoutMs: null, now: () => t, sleep: async () => { t += 250; } });
    expect(r).toMatchObject({ result: 'matched', line: 'DONE 3', waitedMs: 500 });
    expect((await waitForOutput(async () => { throw new Error('no pane'); }, () => null, { timeoutMs: null })).result).toBe('gone');
    t = 0;
    expect((await waitForOutput(async () => 'x', () => null, { timeoutMs: 1000, now: () => t, sleep: async () => { t += 250; } })).result).toBe('timeout');
  });
});

describe('the typed event stream: rules', () => {
  const snap = (sessions: [string, string, string][], needs: [number, string | null][] = [], tasks: [string, number, string | null][] = []) => eventView({
    sessions: sessions.map(([name, status, paneId]) => ({ name, status, paneId, cwd: '/w' })) as any,
    needs: needs.map(([id, answer]) => ({ id, kind: 'Decision', title: 'Ship?', session: 'lead', answer })) as any,
    tasks: tasks.map(([id, stage, session]) => ({ id, stage, session, title: 'Fix it' })) as any,
  });

  test('what changed, as typed events in order; nothing on the first look', () => {
    const a = snap([['lead', 'idle', 'p1'], ['ops', 'working', 'p2']], [[1, null]], [['T-1', 1, null]]);
    const b = snap([['lead', 'working', 'p1'], ['ops', 'working', 'p7'], ['new', 'idle', 'p8']], [[1, 'Yes'], [2, null]], [['T-1', 2, 'lead'], ['T-2', 0, null]]);
    expect(diffEvents(null, a, 'x')).toEqual([]);
    const ev = diffEvents(a, b, '2026-11-28T10:00:00.000Z');
    expect(ev.map((e) => e.type)).toEqual(['session.status', 'session.ended', 'session.started', 'session.started', 'need.answered', 'need.opened', 'task.stage', 'task.assigned', 'task.created']);
    expect(ev[0]).toMatchObject({ session: 'lead', from: 'idle', to: 'working', pane: 'p1' });
    expect(ev[1]).toMatchObject({ session: 'ops', pane: 'p2' }); // same name, another pane: the old one ended
    expect(eventLine(ev[0])).toBe('10:00:00 lead: idle -> working');
    const gone = diffEvents(b, snap([['lead', 'working', 'p1']], [[1, 'Yes']]), 'x');
    expect(gone.filter((e) => e.type === 'session.ended').map((e) => e.session)).toEqual(['ops', 'new']);
    expect(gone.some((e) => e.type === 'need.closed' && e.need === 2)).toBe(true);
  });

  test('filters by type, by group and by session; unknown types are refused', () => {
    expect(parseEventTypes('session.status,need')).toEqual(['session.status', 'need.']);
    expect(parseEventTypes('session.*')).toEqual(['session.*']);
    expect(parseEventTypes('pane.moved')).toContain('Unknown event type');
    const keep = eventFilter(['session.*'], 'lead');
    expect(keep({ type: 'session.status', at: '', session: 'lead' })).toBe(true);
    expect(keep({ type: 'session.status', at: '', session: 'ops' })).toBe(false);
    expect(keep({ type: 'need.opened', at: '', session: 'lead' })).toBe(false);
    expect(eventFilter([], null)({ type: 'task.stage', at: '' })).toBe(true);
  });
});

describe('waits and events through the real API (stub terminal)', () => {
  const setup = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hj-auto-'));
    const work = join(dir, 'work'); mkdirSync(work);
    const agents = (rows: [string, string][]) => writeFileSync(join(dir, 'stub-terminal.json'), JSON.stringify({ agents: rows.map(([name, status]) => ({ name, status, cwd: work })) }));
    agents([['lead', 'idle'], ['billing', 'working'], ['ops', 'blocked']]);
    const store = new Store('', ':memory:');
    const engine = new Engine({ ...loadConfig(), dataDir: dir, transcriptsDir: join(dir, 'projects'), ownerName: 'Sam' }, store, new StubDriver(dir, work));
    await engine.tick();
    const api = makeApi(engine);
    const req = (method: string, path: string, body?: unknown, h: Record<string, string> = {}) => api(new Request('http://127.0.0.1:4400' + path, { method, headers: { 'x-shiftboss': '1', 'content-type': 'application/json', ...h }, body: body === undefined ? undefined : JSON.stringify(body) }), new URL('http://127.0.0.1:4400' + path));
    const call = async (method: string, path: string, body?: unknown, h?: Record<string, string>) => { const r = (await req(method, path, body, h))!; return { status: r.status, body: await r.json() as any }; };
    return { dir, engine, store, agents, call, req, done: () => { engine.stop(); rmSync(dir, { recursive: true, force: true }); } };
  };

  test('wait: at once when idle; waits while working, matched once it is done; timeout; not running is 404', async () => {
    const t = await setup();
    try {
      expect((await t.call('GET', '/api/sessions/lead/wait')).body).toMatchObject({ result: 'matched', status: 'idle', session: 'lead', pane: expect.any(String) });
      expect((await t.call('GET', '/api/sessions/billing/wait?timeout=300')).body).toMatchObject({ result: 'timeout', status: 'working', more: false });
      expect((await t.call('GET', '/api/sessions/billing/wait?until=sleeping')).status).toBe(400);
      expect((await t.call('GET', '/api/sessions/nobody/wait')).status).toBe(404);
      const w = t.call('GET', '/api/sessions/billing/wait?until=done&timeout=10s');
      await Bun.sleep(100);
      t.agents([['lead', 'idle'], ['billing', 'done'], ['ops', 'blocked']]);
      await t.engine.tick();
      expect((await w).body).toMatchObject({ result: 'matched', status: 'done' });
      // Pinned to a pane that is not the session's any more: gone.
      expect((await t.call('GET', '/api/sessions/billing/wait?pin=stub:p99')).body.result).toBe('gone');
    } finally { t.done(); }
  });

  test('prompt --wait: one request types and waits; a blocked session is refused before anything is typed', async () => {
    const t = await setup();
    try {
      const w = t.call('POST', '/api/sessions/lead/prompt', { text: 'run the tests', wait: { until: ['idle', 'done'], timeoutMs: 20_000 } }, { 'x-shiftboss-actor': 'owner' });
      await Bun.sleep(150);
      t.agents([['lead', 'working'], ['billing', 'working'], ['ops', 'blocked']]); await t.engine.tick();
      await Bun.sleep(100);
      t.agents([['lead', 'done'], ['billing', 'working'], ['ops', 'blocked']]); await t.engine.tick();
      expect((await w).body).toMatchObject({ ok: true, wait: { result: 'matched', status: 'done', session: 'lead' } });
      expect((await t.call('POST', '/api/sessions/ops/prompt', { text: 'hello', wait: {} }, { 'x-shiftboss-actor': 'owner' })).status).toBe(409);
      expect((await t.call('POST', '/api/sessions/lead/prompt', { text: 'x', wait: { until: 'nap' } }, { 'x-shiftboss-actor': 'owner' })).status).toBe(400);
    } finally { t.done(); }
  });

  test('prompt --wait when the session never starts on it: stalled', async () => {
    const t = await setup();
    try {
      const r = await t.call('POST', '/api/sessions/lead/prompt', { text: 'anything', wait: {} }, { 'x-shiftboss-actor': 'owner' });
      expect(r.body.wait).toMatchObject({ result: 'stalled', status: 'idle' });
    } finally { t.done(); }
  }, 15_000);

  test('wait-output on a session (the stub screen is empty): timeout; a bad pattern is 400', async () => {
    const t = await setup();
    try {
      expect((await t.call('GET', '/api/sessions/lead/wait-output?match=PASS&timeout=300')).body).toMatchObject({ result: 'timeout', session: 'lead' });
      expect((await t.call('GET', '/api/sessions/lead/wait-output?regex=(')).status).toBe(400);
      expect((await t.call('GET', '/api/sessions/nobody/wait-output?match=x')).status).toBe(404);
    } finally { t.done(); }
  });

  test('events: a hello line, then typed lines as things change; a filter keeps only what was asked', async () => {
    const t = await setup();
    try {
      const res = (await t.req('GET', '/api/events?types=session.status&session=billing'))!;
      expect(res.headers.get('content-type')).toContain('ndjson');
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const next = async () => { while (!buf.includes('\n')) { const { value } = await reader.read(); buf += dec.decode(value); } const i = buf.indexOf('\n'); const l = buf.slice(0, i); buf = buf.slice(i + 1); return JSON.parse(l); };
      expect(await next()).toMatchObject({ type: 'hello', sessions: expect.arrayContaining([{ session: 'lead', pane: expect.any(String), status: 'idle' }]) });
      t.agents([['lead', 'working'], ['billing', 'done'], ['ops', 'blocked']]);
      await t.engine.tick();
      expect(await next()).toMatchObject({ type: 'session.status', session: 'billing', from: 'working', to: 'done' });
      await reader.cancel();
      expect((await t.call('GET', '/api/events?types=nope')).status).toBe(400);
    } finally { t.done(); }
  });
});

describe.skipIf(process.platform === 'win32')('the terminal layout from a script (a real host)', () => {
  test('workspaces, tabs and splits: create, rename, move, read, focus, close; owner only; every pane knows where it is', async () => {
    const { BuiltinDriver } = await import('../server/terminal/driver');
    const { HostConnection, readHostInfo, pidAlive } = await import('../server/terminal/driver');
    const root = mkdtempSync(join(tmpdir(), 'hj-lay-'));
    const dir = join(root, 't'), work = join(root, 'work'); mkdirSync(work);
    const was = { TMUX: process.env.TMUX, WT_SESSION: process.env.WT_SESSION, SHIFTBOSS_PANE_ID: process.env.SHIFTBOSS_PANE_ID };
    // The host is started from a terminal inside tmux and inside another pane: none of that reaches its panes.
    process.env.TMUX = '/tmp/tmux-1/default,1,0'; process.env.WT_SESSION = 'abc'; process.env.SHIFTBOSS_PANE_ID = 'p999';
    const d = new BuiltinDriver({ dir, openWindows: false });
    const store = new Store('', ':memory:');
    const engine = new Engine({ ...loadConfig(), dataDir: root, transcriptsDir: join(root, 'projects'), ownerName: 'Sam' }, store, d);
    const api = makeApi(engine);
    const call = async (method: string, path: string, body?: unknown, owner = true) => {
      const r = (await api(new Request('http://127.0.0.1:4400' + path, { method, headers: { 'x-shiftboss': '1', 'content-type': 'application/json', ...(owner ? { 'x-shiftboss-actor': 'owner' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }), new URL('http://127.0.0.1:4400' + path)))!;
      return { status: r.status, body: await r.json() as any };
    };
    const environ = (pid: number) => Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    try {
      expect((await call('POST', '/api/terminal/workspaces', { cwd: work }, false)).status).toBe(403);
      expect((await call('POST', '/api/terminal/workspaces', { cwd: work, env: { SHIFTBOSS_ENV: '0' } })).status).toBe(400);
      expect((await call('POST', '/api/terminal/workspaces', { cwd: work, env: { 'BAD NAME': '1' } })).status).toBe(400);
      const ws = await call('POST', '/api/terminal/workspaces', { cwd: work, label: 'Build', env: { DEPLOY_ENV: 'staging' } });
      expect(ws.status).toBe(201);
      // (checked one by one: toMatchObject with matchers would write the matchers into the object)
      expect([/^w\d+$/.test(ws.body.workspace_id), /^t\d+$/.test(ws.body.tab_id), /^p\d+$/.test(ws.body.pane_id)]).toEqual([true, true, true]);
      let lay = (await call('GET', '/api/terminal/layout')).body;
      expect(lay.workspaces.find((w: any) => w.workspace_id === ws.body.workspace_id).label).toBe('Build');
      const first = lay.panes.find((p: any) => p.pane_id === ws.body.pane_id);
      if (process.platform === 'linux') {
        const e = environ(first.pid);
        expect(e).toMatchObject({ SHIFTBOSS_ENV: '1', SHIFTBOSS_WORKSPACE_ID: ws.body.workspace_id, SHIFTBOSS_TAB_ID: ws.body.tab_id, SHIFTBOSS_PANE_ID: ws.body.pane_id, SHIFTBOSS_PANE: ws.body.pane_id, DEPLOY_ENV: 'staging', TERM_PROGRAM: 'ShiftBoss' });
        expect(e.TMUX).toBeUndefined(); expect(e.WT_SESSION).toBeUndefined();
      }
      // A split under it: the same tab, and the view is told where it goes.
      const sp = await call('POST', `/api/terminal/panes/${ws.body.pane_id}/split`, { direction: 'down', label: 'logs' });
      expect(sp.body.tab_id).toBe(ws.body.tab_id);
      expect((await call('POST', `/api/terminal/panes/${ws.body.pane_id}/split`, { direction: 'up' })).status).toBe(400);
      lay = (await call('GET', '/api/terminal/layout')).body;
      expect(lay.panes.find((p: any) => p.pane_id === sp.body.pane_id).place).toEqual({ beside: ws.body.pane_id, dir: 'down' });
      // A second tab, renamed, moved first; the workspace and a pane renamed.
      const tb = await call('POST', '/api/terminal/tabs', { workspace: ws.body.workspace_id, cwd: work, label: 'tests' });
      expect(tb.status).toBe(201);
      expect((await call('POST', `/api/terminal/tabs/${tb.body.tab_id}/rename`, { label: 'unit tests' })).body.label).toBe('unit tests');
      expect((await call('POST', `/api/terminal/tabs/${tb.body.tab_id}/move`, { index: 0 })).body.index).toBe(0);
      expect((await call('POST', `/api/terminal/workspaces/${ws.body.workspace_id}/rename`, { label: 'Ship' })).status).toBe(200);
      expect((await call('POST', `/api/terminal/panes/${sp.body.pane_id}/rename`, { label: 'tail' })).status).toBe(200);
      lay = (await call('GET', '/api/terminal/layout')).body;
      expect(lay.tabs.filter((t: any) => t.workspace_id === ws.body.workspace_id).map((t: any) => t.label)).toEqual(['unit tests', '']);
      expect(lay.workspaces[0].label).toBe('Ship');
      // Focus: the host marks it (an open view shows it); reading its text is the owner's.
      expect((await call('POST', `/api/terminal/panes/${tb.body.pane_id}/focus`, {})).status).toBe(200);
      lay = (await call('GET', '/api/terminal/layout')).body;
      expect(lay.panes.find((p: any) => p.pane_id === tb.body.pane_id).focused).toBe(true);
      expect((await call('GET', `/api/terminal/panes/${tb.body.pane_id}/read?lines=20`, undefined, false)).status).toBe(403);
      expect(typeof (await call('GET', `/api/terminal/panes/${tb.body.pane_id}/read?lines=20`)).body.text).toBe('string');
      // A pane into a new tab; a tab closed; the workspace closed; unknown ids are 404.
      const mv = await call('POST', `/api/terminal/panes/${sp.body.pane_id}/move`, { newTab: true, label: 'moved' });
      expect(mv.body.tab_id).not.toBe(ws.body.tab_id);
      expect((await call('POST', `/api/terminal/tabs/${tb.body.tab_id}/close`, {})).body).toMatchObject({ ok: true, closed: 1 });
      expect((await call('POST', '/api/terminal/tabs/t999/close', {})).status).toBe(404);
      expect((await call('POST', '/api/terminal/tabs/w1/close', {})).status).toBe(404);
      expect((await call('POST', `/api/terminal/workspaces/${ws.body.workspace_id}/close`, { force: true })).body.ok).toBe(true);
      // The shells end a moment later.
      for (let i = 0; i < 50 && (await call('GET', '/api/terminal/layout')).body.panes.length; i++) await Bun.sleep(100);
      expect((await call('GET', '/api/terminal/layout')).body.panes).toEqual([]);
    } finally {
      engine.stop(); d.disconnect();
      Object.assign(process.env, was); for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k];
      const info = readHostInfo(dir);
      if (info && pidAlive(info.pid)) { try { const c = await HostConnection.open(info.socket, info.token); await c.call('stop', { force: true, forget: true }); c.close(); } catch { /* going */ } }
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});

describe('the small things: config check, defaults, the update channel, completions, what a pane is told', () => {
  test('config check: errors for wrong values, notes for unknown keys, the view\'s keys and prefix checked too', async () => {
    const { checkConfig, defaultConfig } = await import('../server/config');
    const { prefixKnown } = await import('../server/terminal/tui/keys');
    const { buildKeymap } = await import('../server/terminal/tui/keymap');
    const extra = { prefixKnown, keyProblems: (k: unknown) => buildKeymap(k).problems };
    expect(checkConfig(null)).toEqual({ errors: [], warnings: [] });
    expect(checkConfig('{"ownerName": "Sam", "port": 4401, "terminal": "builtin"}', extra)).toEqual({ errors: [], warnings: [] });
    expect(checkConfig('{ nope', extra).errors[0]).toContain('not JSON');
    expect(checkConfig('[1]', extra).errors[0]).toContain('one JSON object');
    const r = checkConfig(JSON.stringify({ port: 99999, terminal: 'tmux', prot: 1, tuiPrefix: 'ctrl+q', tui: { keys: { 'no-such-action': 'ctrl+x' } } }), extra);
    expect(r.errors.map((e) => e.split(':')[0])).toEqual(['port', 'terminal', 'tuiPrefix', 'tui.keys.no-such-action']);
    expect(r.warnings).toEqual(['prot: not a setting ShiftBoss knows; it is left alone']);
    // The defaults pass their own check.
    expect(checkConfig(JSON.stringify(defaultConfig()), extra)).toEqual({ errors: [], warnings: [] });
    expect(defaultConfig()).toMatchObject({ port: 4400, terminal: 'auto', tuiPrefix: 'ctrl+b' });
  });


  test('completions: one script per shell from one table; bash completes commands, words and running sessions', async () => {
    const { completionScript, COMMANDS, SHELLS } = await import('../cli/completion');
    for (const sh of SHELLS) {
      const t = completionScript(sh);
      for (const c of ['wait', 'events', 'workspace', 'pane', 'worktree', 'completion']) expect([sh, c, t.includes(c)]).toEqual([sh, c, true]);
      expect(t).not.toMatch(/herdr/i);
    }
    expect(COMMANDS.prompt.flags).toContain('--wait');
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'hj-comp-'));
    try {
      writeFileSync(join(dir, 'c.bash'), completionScript('bash'));
      // A stand-in shiftboss on PATH that answers `sessions --json` as the real one does.
      writeFileSync(join(dir, 'shiftboss'), '#!/bin/sh\necho \'[{"name": "api", "status": "idle"}, {"name": "web-2", "status": "working", "task": {"id": "T-1", "title": "x"}}]\'\n', { mode: 0o755 });
      const complete = (...words: string[]) => {
        const sh = `source ${join(dir, 'c.bash')}; COMP_WORDS=(shiftboss ${words.map((w) => `'${w}'`).join(' ')}); COMP_CWORD=${words.length}; _shiftboss; printf '%s\\n' "\${COMPREPLY[@]}"`;
        return Bun.spawnSync(['bash', '-c', sh], { env: { PATH: `${dir}:/usr/bin:/bin` }, stdout: 'pipe' }).stdout.toString().trim().split('\n').filter(Boolean).sort();
      };
      expect(complete('wor')).toEqual(['workspace', 'worktree']);
      expect(complete('pane', 'sp')).toEqual(['split']);
      expect(complete('wait', '')).toEqual(expect.arrayContaining(['api', 'web-2', '--status', '--timeout']));
      expect(complete('prompt', 'w')).toEqual(['web-2']);
      expect(complete('prompt', '--w')).toEqual(['--wait']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('what a pane is told: inside ShiftBoss and where; the outer terminal\'s handles and ShiftBoss\'s own names cannot be passed in', async () => {
    const { paneEnv, paneIdentity, cleanPaneEnv, OUTER_TERMINAL_VARS } = await import('../server/terminal/driver');
    const base: Record<string, string> = { PATH: '/bin', HOME: '/home/sam', TERM_PROGRAM: 'iTerm.app', SHIFTBOSS_PANE_ID: 'p9', SHIFTBOSS_ENV: '1', LANG: 'C' };
    for (const k of OUTER_TERMINAL_VARS) base[k] ??= 'x';
    const env = { ...paneEnv(base, { DEPLOY_ENV: 'staging' }), ...paneIdentity({ pane: 'p3', tab: 't2', workspace: 'w1', hookLog: '/t/hooks/p3.jsonl' }) };
    for (const k of OUTER_TERMINAL_VARS.filter((k) => !k.startsWith('TERM_PROGRAM'))) expect(`${k}=${env[k] ?? ''}`).toBe(`${k}=`);
    expect(env).toMatchObject({ PATH: '/bin', LANG: 'C', TERM_PROGRAM: 'ShiftBoss', TERM: 'xterm-256color', DEPLOY_ENV: 'staging', SHIFTBOSS_ENV: '1', SHIFTBOSS_PANE_ID: 'p3', SHIFTBOSS_PANE: 'p3', SHIFTBOSS_TAB_ID: 't2', SHIFTBOSS_WORKSPACE_ID: 'w1' });
    expect(cleanPaneEnv({ A_B: '1', x9: 'y' })).toEqual({ A_B: '1', x9: 'y' });
    expect(cleanPaneEnv({ SHIFTBOSS_PANE_ID: 'p1' })).toContain("ShiftBoss's own");
    expect(cleanPaneEnv({ SHIFTBOSS_ACTIVE_PANE_ID: 'p1' })).toEqual({ SHIFTBOSS_ACTIVE_PANE_ID: 'p1' }); // the view's own commands
    expect(cleanPaneEnv({ SHIFTBOSS_ACTIVE_PANE_ID: 'p1' }, true)).toContain("ShiftBoss's own"); // a script
    expect(cleanPaneEnv({ 'A-B': '1' })).toContain('not a variable name');
    expect(cleanPaneEnv({ A: 1 })).toContain('text');
    expect(cleanPaneEnv(['A=1'])).toContain('object');
    expect(cleanPaneEnv(Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['V' + i, '1'])))).toContain('at most 50');
  });
});

describe('named terminals', () => {
  test('where each lives, which one a folder is, the list, and delete only when stopped', async () => {
    const { namedRoot, namedDir, nameOfDir, listNamed, deleteNamed, MAIN_TERMINAL: MAIN } = await import('../server/terminal/driver');
    const { positional } = await import('../cli/terminal');
    expect(namedDir('/d', null)).toBe(join('/d', 'terminal'));
    expect(namedDir('/d', MAIN)).toBe(join('/d', 'terminal'));
    expect(namedDir('/d', 'work')).toBe(join('/d', 'terminals', 'work', 'terminal'));
    expect(namedRoot('/d', 'work')).toBe(join('/d', 'terminals', 'work'));
    expect(() => namedRoot('/d', '../x')).toThrow("A terminal's name");
    expect(() => namedRoot('/d', 'Work')).toThrow();
    expect(nameOfDir(join('/d', 'terminals', 'work', 'terminal'))).toBe('work');
    expect(nameOfDir(join('/d', 'terminal'))).toBeNull();
    const { tuiOptions } = await import('../server/terminal/tui/app');
    const o = tuiOptions('work');
    expect([o.terminal, o.dir.endsWith(join('terminals', 'work', 'terminal')), o.prefsDir!.endsWith(join('terminals', 'work'))]).toEqual(['work', true, true]);
    expect(tuiOptions().terminal).toBeUndefined();
    expect(tuiOptions('main').dir.endsWith(join('terminals', 'main', 'terminal'))).toBe(false);
    expect(positional(['ls', '--terminal', 'work', '--json'], ['terminal'])).toEqual(['ls']);
    expect(positional(['api', '--terminal=work'], ['terminal'])).toEqual(['api']);
    const d = mkdtempSync(join(tmpdir(), 'hj-named-'));
    try {
      expect(listNamed(d).map((x) => [x.name, x.main, x.running])).toEqual([['main', true, false]]);
      mkdirSync(join(d, 'terminals', 'work', 'terminal'), { recursive: true, mode: 0o700 });
      mkdirSync(join(d, 'terminals', 'Not A Name'), { recursive: true });
      expect(listNamed(d).map((x) => x.name)).toEqual(['main', 'work']);
      expect(() => deleteNamed(d, 'main')).toThrow('not deleted');
      expect(() => deleteNamed(d, 'nope')).toThrow('no terminal called nope');
      expect(deleteNamed(d, 'work')).toBe(join(d, 'terminals', 'work'));
      expect(listNamed(d).map((x) => x.name)).toEqual(['main']);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === 'win32')('a named terminal has its own host: a shell there, its own layout, its panes say its name; the main one is untouched', async () => {
    const { BuiltinDriver } = await import('../server/terminal/driver');
    const { HostConnection, readHostInfo, pidAlive } = await import('../server/terminal/driver');
    const { namedDir } = await import('../server/terminal/driver');
    const root = mkdtempSync(join(tmpdir(), 'hj-nm-'));
    const work = join(root, 'work'); mkdirSync(work);
    const main = new BuiltinDriver({ dir: join(root, 'terminal'), openWindows: false });
    const engine = new Engine({ ...loadConfig(), dataDir: root, transcriptsDir: join(root, 'projects'), ownerName: 'Sam' }, new Store('', ':memory:'), main);
    const api = makeApi(engine);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = (await api(new Request('http://127.0.0.1:4400' + path, { method, headers: { 'x-shiftboss': '1', 'content-type': 'application/json', 'x-shiftboss-actor': 'owner' }, body: body === undefined ? undefined : JSON.stringify(body) }), new URL('http://127.0.0.1:4400' + path)))!;
      return { status: r.status, body: await r.json() as any };
    };
    try {
      expect((await call('POST', '/api/terminal/shell', { cwd: work, terminal: 'Bad Name' })).status).toBe(400);
      const p = await call('POST', '/api/terminal/shell', { cwd: work, newWorkspace: true, terminal: 'work' });
      expect(p.status).toBe(200);
      const lay = (await call('GET', '/api/terminal/layout?terminal=work')).body;
      expect(lay.panes.map((x: any) => x.pane_id)).toEqual([p.body.pane_id]);
      expect((await call('GET', '/api/terminal/layout')).body.panes).toEqual([]); // the main terminal is not running, and was not started
      expect(main.running()).toBe(false);
      if (process.platform === 'linux') expect(readFileSync(`/proc/${lay.panes[0].pid}/environ`, 'utf8').split('\0')).toContain('SHIFTBOSS_TERMINAL_NAME=work');
      expect((await call('GET', '/api/terminals')).body.map((x: any) => [x.name, x.running])).toEqual([['main', false], ['work', true]]);
      // The layout routes take the name too.
      expect((await call('POST', '/api/terminal/tabs?terminal=work', { workspace: p.body.workspace_id, cwd: work, label: 'two' })).status).toBe(201);
      expect((await call('GET', '/api/terminal/layout?terminal=work')).body.tabs.length).toBe(2);
    } finally {
      engine.stop(); main.disconnect();
      const dir = namedDir(root, 'work');
      const info = readHostInfo(dir);
      if (info && pidAlive(info.pid)) { try { const c = await HostConnection.open(info.socket, info.token); await c.call('stop', { force: true, forget: true }); c.close(); } catch { /* going */ } }
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('worktrees', () => {
  test('git\'s list, names, paths, and where each is listed in the view', async () => {
    const w = await import('../server/worktree');
    const list = w.parseWorktrees('worktree /r/api\nHEAD 1111\nbranch refs/heads/main\n\nworktree /w/api/feat-x\nHEAD 2222\nbranch refs/heads/feat/x\nlocked\n\nworktree /w/api/det\nHEAD 3333\ndetached\nprunable gitdir file points to non-existent location\n');
    expect(list.map((x) => [x.path, x.branch, x.main, x.locked, x.detached, x.prunable])).toEqual([['/r/api', 'main', true, false, false, false], ['/w/api/feat-x', 'feat/x', false, true, false, false], ['/w/api/det', null, false, false, true, true]]);
    expect(w.branchProblem('feat/login-form')).toBeNull();
    for (const bad of ['', '-x', 'a..b', 'a b', 'a/', 'x.lock', '/a', 'a;rm']) expect([bad, w.branchProblem(bad) !== null]).toEqual([bad, true]);
    expect(w.branchSlug('feat/login form')).toBe('feat-login-form');
    expect(w.newBranchName(new Set(), () => 0)).toBe('worktree-aaaa');
    expect(w.defaultWorktreePath('/d/worktrees', '/code/api', 'feat/x')).toBe(join('/d/worktrees', 'api', 'feat-x'));
    const spaces = [{ id: 'w1', folder: '/code/api' }, { id: 'w2', folder: '/code/web' }, { id: 'w3', folder: '/d/worktrees/api/feat-x' }, { id: 'w4', folder: '/d/worktrees/web/y' }];
    const info = new Map<string, any>([['/code/api', { mainRoot: '/code/api', linked: false }], ['/d/worktrees/api/feat-x', { mainRoot: '/code/api', linked: true }], ['/d/worktrees/web/y', { mainRoot: '/elsewhere/web', linked: true }]]);
    const parents = w.worktreeParents(spaces, info);
    expect([...parents]).toEqual([['w3', 'w1']]); // w4's repository has no workspace here: listed on its own
    expect(w.groupedOrder(spaces, parents).map((r) => (r.child ? '└' : '') + r.id)).toEqual(['w1', '└w3', 'w2', 'w4']);
    const { spaceRows, readList } = await import('../server/terminal/tui/sidebar');
    const hl = readList({ workspaces: [{ workspace_id: 'w1', number: 1, label: 'api', folder: '/code/api' }, { workspace_id: 'w2', number: 2, label: 'web' }, { workspace_id: 'w3', number: 3, label: 'feat/x', folder: '/d/worktrees/api/feat-x' }], tabs: [], panes: [] });
    expect(hl.workspaces[0].folder).toBe('/code/api');
    expect(spaceRows(hl, null, 'w3', undefined, new Map([['w3', 'w1']])).map((r) => [r.id, r.child ?? false, r.current])).toEqual([['w1', false, false], ['w3', true, true], ['w2', false, false]]);
  });

  test('the CLI: a forced remove is asked twice at a terminal; one no keeps it; without a terminal it needs --yes', async () => {
    const { worktreeCmd, FORCE_QUESTIONS } = await import('../cli/worktree');
    const calls: any[] = [];
    let dirty = true;
    const call = async (m: string, p: string, b?: any) => { calls.push([m, p, b]); if (p === '/api/worktrees/remove' && !b.force && dirty) throw new Error("'/w/api/x' contains modified or untracked files, use --force to delete it"); return { ok: true, path: '/w/api/x' }; };
    const said: string[] = [];
    const asks = (answers: boolean[]) => { const asked: string[] = []; return { asked, ask: async (q: string) => { asked.push(q); return answers.shift() ?? false; } }; };
    // --force at a terminal: both questions, then removed with force.
    let a = asks([true, true]);
    expect(await worktreeCmd(call, ['remove', 'w3'], { force: 'true' }, { tty: true, ask: a.ask, say: (l) => said.push(l) })).toBe(0);
    expect(a.asked).toEqual(FORCE_QUESTIONS('w3'));
    expect(calls.at(-1)).toEqual(['POST', '/api/worktrees/remove', { workspace: 'w3', force: true }]);
    // The second answer no: nothing is asked of the server.
    calls.length = 0; a = asks([true, false]);
    expect(await worktreeCmd(call, ['remove', 'w3'], { force: 'true' }, { tty: true, ask: a.ask, say: (l) => said.push(l) })).toBe(1);
    expect(calls).toEqual([]);
    // No --force: git refuses for the changes; at a terminal the two questions follow, then it is forced.
    calls.length = 0; a = asks([true, true]);
    expect(await worktreeCmd(call, ['remove', 'w3'], {}, { tty: true, ask: a.ask, say: (l) => said.push(l) })).toBe(0);
    expect(calls.map((c) => c[2].force)).toEqual([false, true]);
    expect(a.asked.length).toBe(2);
    // Without a terminal: --force alone is refused, --force --yes goes; a refusal without --force is an error.
    calls.length = 0;
    expect(await worktreeCmd(call, ['remove', 'w3'], { force: 'true' }, { tty: false, say: (l) => said.push(l) })).toBe(1);
    expect(calls).toEqual([]);
    expect(await worktreeCmd(call, ['remove', 'w3'], { force: 'true', yes: 'true' }, { tty: false, say: (l) => said.push(l) })).toBe(0);
    await expect(worktreeCmd(call, ['remove', 'w3'], {}, { tty: false, say: () => {} })).rejects.toThrow('modified or untracked');
    dirty = false;
  });

  test.skipIf(process.platform === 'win32')('for real: create opens a workspace, open finds it, remove refuses changes until forced and keeps the branch', async () => {
    const { BuiltinDriver, HostConnection, readHostInfo, pidAlive } = await import('../server/terminal/driver');
    const root = mkdtempSync(join(tmpdir(), 'hj-wt-'));
    const repo = join(root, 'api'); mkdirSync(repo);
    const git = (...args: string[]) => { const r = Bun.spawnSync(['git', '-c', 'user.name=Sam', '-c', 'user.email=sam@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' }); if (r.exitCode !== 0) throw new Error(r.stderr.toString()); return r.stdout.toString(); };
    git('init', '-q'); writeFileSync(join(repo, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'first');
    const d = new BuiltinDriver({ dir: join(root, 'terminal'), openWindows: false });
    const engine = new Engine({ ...loadConfig(), dataDir: root, transcriptsDir: join(root, 'projects'), ownerName: 'Sam', worktreesDir: join(root, 'wt') }, new Store('', ':memory:'), d);
    const api = makeApi(engine);
    const call = async (method: string, path: string, body?: unknown, owner = true) => {
      const r = (await api(new Request('http://127.0.0.1:4400' + path, { method, headers: { 'x-shiftboss': '1', 'content-type': 'application/json', ...(owner ? { 'x-shiftboss-actor': 'owner' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }), new URL('http://127.0.0.1:4400' + path)))!;
      return { status: r.status, body: await r.json() as any };
    };
    try {
      // The repository's own workspace first, so the worktree has somewhere to be listed under.
      const home = await call('POST', '/api/terminal/workspaces', { cwd: repo });
      expect((await call('POST', '/api/worktrees', { cwd: repo, branch: 'feat/x' }, false)).status).toBe(403);
      expect((await call('POST', '/api/worktrees', { cwd: repo, branch: 'a..b' })).status).toBe(400);
      const made = await call('POST', '/api/worktrees', { workspace: home.body.workspace_id, branch: 'feat/x' });
      expect(made.status).toBe(201);
      expect(made.body).toMatchObject({ branch: 'feat/x', created: true });
      expect(made.body.path).toBe(join(root, 'wt', 'api', 'feat-x'));
      const lay = (await call('GET', '/api/terminal/layout')).body;
      expect(lay.workspaces.find((w: any) => w.workspace_id === made.body.workspace_id).label).toBe('feat/x');
      const listed = (await call('GET', `/api/worktrees?cwd=${encodeURIComponent(repo)}`)).body;
      expect(listed.worktrees.map((w: any) => [w.branch, w.main, w.workspace])).toEqual([['main', true, home.body.workspace_id], ['feat/x', false, made.body.workspace_id]]);
      expect((await call('POST', '/api/worktrees', { cwd: repo, branch: 'feat/x' })).body.error).toContain('checked out already');
      expect((await call('POST', '/api/worktrees/open', { cwd: repo, branch: 'feat/x' })).body).toMatchObject({ already_open: true, workspace_id: made.body.workspace_id });
      // The view lists it under the repository's workspace.
      const w = await import('../server/worktree');
      const info = new Map<string, any>();
      for (const s of lay.workspaces) info.set(s.folder, await w.repoOf(w.realGit, s.folder).catch(() => null));
      expect([...w.worktreeParents(lay.workspaces.map((s: any) => ({ id: s.workspace_id, folder: s.folder })), info)]).toEqual([[made.body.workspace_id, home.body.workspace_id]]);
      // A change not committed: refused (409, dirty), the workspace closed meanwhile; forced, it goes; the branch stays.
      writeFileSync(join(made.body.path, 'b.txt'), 'new\n');
      const no = await call('POST', '/api/worktrees/remove', { path: made.body.path });
      expect(no.status).toBe(409);
      expect(no.body.code).toBe('dirty');
      expect((await call('POST', '/api/worktrees/remove', { path: repo })).body.code).toBe('main');
      expect((await call('POST', '/api/worktrees/remove', { path: made.body.path, force: true })).body.ok).toBe(true);
      expect(existsSync(made.body.path)).toBe(false);
      expect(git('branch', '--list', 'feat/x').trim()).toContain('feat/x');
      // Open an existing branch's worktree by branch, made by hand.
      git('worktree', 'add', join(root, 'byhand'), '-b', 'byhand');
      const op = await call('POST', '/api/worktrees/open', { cwd: repo, branch: 'byhand', label: 'by hand' });
      expect(op.body).toMatchObject({ already_open: false, branch: 'byhand' });
    } finally {
      engine.stop(); d.disconnect();
      const info = readHostInfo(join(root, 'terminal'));
      if (info && pidAlive(info.pid)) { try { const c = await HostConnection.open(info.socket, info.token); await c.call('stop', { force: true, forget: true }); c.close(); } catch { /* going */ } }
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});
