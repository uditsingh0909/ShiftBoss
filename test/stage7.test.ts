// Updating the terminal itself after ShiftBoss updates: the rules for when a host may be handed over to a new one
// (server/terminal/builtin/handover.ts), the server's loop (server/hostupdate.ts), and a real run: a host that looks
// older than this build, sessions busy (a shell running `sleep`, Claude Code working, someone typing) → nothing
// happens; all idle → the old host stops, the new one brings the tabs and splits back and the session resumes.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BuiltinDriver, doneLine, handoverBlockers, HANDOVER_MIN_REVISION, HOST_REVISION, HostConnection, hostIsOlder, layoutMissing, looksAtPrompt,
  hostNotice, paneBlocker, pidAlive, readHostInfo, readLayout, TYPED_REVISION, TYPING_QUIET_MS, waitingLine, type HandoverResult, type Survey, type SurveyPane, type TerminalDriver,
} from '../server/terminal/driver';
import { afterUpdateLine, HostUpdater, overallState, terminalUpdateLines } from '../server/hostupdate';
import { mergeSettings } from '../server/settings';
import { DEFAULT_SETTINGS, Store } from '../server/db';
import { Engine } from '../server/engine';
import { loadConfig } from '../server/config';
import { StubDriver } from '../server/terminal/stub';
import { makeApi } from '../server/api';

const isWin = process.platform === 'win32';
const ROOT = join(import.meta.dir, '..');

async function until<T>(what: string, f: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try { const v = await f(); if (v) return v as T; } catch (e) { last = e; }
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}${last ? ': ' + (last as Error).message : ''}`);
}

const NOW = 1_800_000_000_000;
const pane = (o: Partial<SurveyPane>): SurveyPane => ({ id: 'p1', tab: 't1', name: '', label: '', agent: 'shell', status: 'idle', session: null, attached: 0, fg: { shell: 10, procs: [{ pid: 10, argv: ['/bin/bash'] }] }, ...o });
const survey = (panes: SurveyPane[], revision = HOST_REVISION - 1): Survey => ({ revision, version: '0.0.1', target: HOST_REVISION, panes });

describe('when the terminal may be handed over: the rules', () => {
  test('only a host older than this build is handed over; a newer one (a downgrade) is left alone', () => {
    expect(hostIsOlder(HOST_REVISION - 1, HOST_REVISION)).toBe(true);
    expect(hostIsOlder(HOST_REVISION, HOST_REVISION)).toBe(false);
    expect(hostIsOlder(HOST_REVISION + 1, HOST_REVISION)).toBe(false);
    expect(hostIsOlder(undefined, HOST_REVISION)).toBe(true);
    expect(handoverBlockers(survey([pane({ agent: 'claude', status: 'working' })], HOST_REVISION), { now: NOW })).toEqual([]);
    expect(TYPED_REVISION).toBeLessThanOrEqual(HOST_REVISION);
  });

  test('a Claude Code session: idle or done may go; working, waiting on a prompt or unknown keeps it', () => {
    expect(paneBlocker(pane({ agent: 'claude', status: 'idle', name: 'api' }), NOW)).toBeNull();
    expect(paneBlocker(pane({ agent: 'claude', status: 'done', name: 'api' }), NOW)).toBeNull();
    expect(paneBlocker(pane({ agent: 'claude', status: 'working', name: 'api' }), NOW)!.why).toBe('api is working');
    expect(paneBlocker(pane({ agent: 'claude', status: 'blocked', name: 'api' }), NOW)!.why).toBe('api waits on a question or a permission prompt');
    expect(paneBlocker(pane({ agent: 'claude', status: 'unknown', name: 'api' }), NOW)!.why).toContain('not known');
  });

  test('a plain terminal: at its prompt may go; anything in the foreground (a dev server, a build, sleep, an editor) keeps it', () => {
    expect(paneBlocker(pane({ label: 'web' }), NOW)).toBeNull();
    expect(paneBlocker(pane({ label: 'web', fg: { shell: 10, procs: [{ pid: 22, argv: ['/usr/bin/sleep', '30'] }] } }), NOW)!.why).toBe('web runs sleep');
    expect(paneBlocker(pane({ label: 'web', fg: { shell: 10, procs: [{ pid: 22, argv: ['node', 'server.js'] }, { pid: 23, argv: ['esbuild'] }] } }), NOW)!.why).toBe('web runs node');
    // A command the view opened in a box of its own.
    expect(paneBlocker(pane({ temp: true }), NOW)!.why).toContain('a command the view opened');
  });

  test('where the foreground cannot be read (Windows): the screen must end at a prompt', () => {
    expect(paneBlocker(pane({ fg: null, screen: 'Windows PowerShell\nPS C:\\path\\to\\api>' }), NOW)).toBeNull();
    expect(paneBlocker(pane({ fg: null, screen: 'C:\\path\\to\\api>\n\n' }), NOW)).toBeNull();
    expect(paneBlocker(pane({ fg: null, screen: 'ready in 300 ms\n  Local: http://localhost:5173/' }), NOW)!.why).toContain('does not show a prompt');
    expect(paneBlocker(pane({ fg: null }), NOW)!.why).toContain('does not show a prompt');
    expect(looksAtPrompt('user@box:~/api$ ')).toBe(true);
    expect(looksAtPrompt('~/api ❯')).toBe(true);
    expect(looksAtPrompt('# ')).toBe(true);
    expect(looksAtPrompt('')).toBe(false);
    expect(looksAtPrompt('compiling...')).toBe(false);
  });

  test('someone typing into an attached pane in the last two minutes keeps it; detached, or longer ago, does not', () => {
    expect(paneBlocker(pane({ label: 'web', attached: 1, typedAt: NOW - 10_000 }), NOW)!.why).toBe('someone is typing in web');
    expect(paneBlocker(pane({ label: 'web', attached: 1, typedAt: NOW - TYPING_QUIET_MS - 1 }), NOW)).toBeNull();
    expect(paneBlocker(pane({ label: 'web', attached: 0, typedAt: NOW - 10_000 }), NOW)).toBeNull();
    // An older host does not say (typedAt undefined): the view reconnects to the new host by itself.
    expect(paneBlocker(pane({ label: 'web', attached: 2 }), NOW)).toBeNull();
  });

  test('the server sending something, restoring or resuming turned off, or a host too old to keep its tabs: no hand-over', () => {
    const idle = [pane({ agent: 'claude', status: 'idle', name: 'api', session: '00000000-1111-4222-8333-444455556666' })];
    expect(handoverBlockers(survey(idle), { now: NOW })).toEqual([]);
    expect(handoverBlockers(survey(idle), { now: NOW, busy: 'your answers are sent' })).toEqual([{ why: 'until your answers are sent' }]);
    expect(handoverBlockers(survey(idle), { now: NOW, restore: false })[0]).toMatchObject({ final: true });
    expect(handoverBlockers(survey(idle), { now: NOW, resume: false })[0]).toMatchObject({ final: true });
    expect(handoverBlockers(survey([pane({})]), { now: NOW, resume: false })).toEqual([]); // no session to resume
    expect(handoverBlockers(survey(idle, HANDOVER_MIN_REVISION - 1), { now: NOW })[0]).toMatchObject({ final: true, why: expect.stringContaining('too old') });
    expect(handoverBlockers(survey(idle, HANDOVER_MIN_REVISION), { now: NOW })).toEqual([]);
  });

  test('every blocker is listed, so the owner sees what the update waits for', () => {
    const bs = handoverBlockers(survey([
      pane({ id: 'p1', agent: 'claude', status: 'working', name: 'api' }),
      pane({ id: 'p2', label: 'dev', fg: { shell: 10, procs: [{ pid: 22, argv: ['npm'] }] } }),
      pane({ id: 'p3', label: 'shell' }),
    ]), { now: NOW });
    expect(bs.map((b) => b.pane)).toEqual(['p1', 'p2']);
    expect(waitingLine(HOST_REVISION, bs)).toBe(`The terminal will update to revision ${HOST_REVISION} once every session is idle (waiting: api is working; dev runs npm).`);
    expect(waitingLine(HOST_REVISION, bs, 'work')).toStartWith('The terminal work will update');
    expect(waitingLine(HOST_REVISION, [{ why: 'x is too old', final: true }])).toBe('The terminal keeps running the older version: x is too old.');
    expect(doneLine(16, { panes: 3, resumed: 1 })).toBe('Updated the terminal to revision 16: 3 panes back, 1 Claude Code session resumed.');
  });

  test('never lose a tab: the saved layout must hold every pane, and each session as it runs now', () => {
    const sid = '00000000-1111-4222-8333-444455556666', other = '00000000-1111-4222-8333-777777777777';
    const live = [pane({ id: 'p1', agent: 'claude', session: sid }), pane({ id: 'p2' }), pane({ id: 'p9', temp: true })];
    const kept = (panes: { id: string; session: string | null }[]) => ({ panes: panes.map((p) => ({ ...p, tab: 't1', label: '', name: '', cwd: '/w', kind: 'shell' as const, model: null })) });
    expect(layoutMissing(kept([{ id: 'p1', session: sid }, { id: 'p2', session: null }]), live)).toEqual([]);
    expect(layoutMissing(kept([{ id: 'p1', session: sid }]), live)).toEqual(['p2']);
    expect(layoutMissing(kept([{ id: 'p1', session: other }, { id: 'p2', session: null }]), live)).toEqual(['p1']);
    expect(layoutMissing(null, live)).toEqual(['p1', 'p2']);
    // A plain terminal's saved session (one it was told to resume) is not compared.
    expect(layoutMissing(kept([{ id: 'p1', session: sid }, { id: 'p2', session: other }]), live)).toEqual([]);
  });

  test('what the owner reads: shiftboss update, shiftboss terminal update, the notice of an older host', () => {
    expect(afterUpdateLine(true)).toContain("The terminal's sessions move to the new version once they are all idle");
    expect(afterUpdateLine(false)).toContain('shiftboss terminal update --now');
    const st = { state: 'waiting' as const, note: 'n', terminals: [{ name: 'main', state: 'waiting', revision: 15, note: 'The terminal will update…', blockers: ['api is working'] }] };
    expect(terminalUpdateLines(st, { auto: true })).toEqual(['The terminal will update…', '  It updates by itself as soon as nothing is left running; nothing is cut off meanwhile.']);
    expect(terminalUpdateLines(st, { auto: false })[1]).toContain('--now');
    expect(terminalUpdateLines({ state: 'none', note: '', terminals: [] }, { auto: true })).toEqual(['The terminal is not running; it starts as this version.']);
    expect(terminalUpdateLines({ ...st, terminals: [...st.terminals, { name: 'work', state: 'current', revision: 16, note: 'current', blockers: [] }] }, { auto: true, only: 'work' })).toEqual(['work: current']);
    expect(hostNotice({ version: '0.12.0', revision: 14 }, { version: '0.14.0', revision: 16 })).toContain('by itself once every session is idle');
    // No other terminal named in what the owner reads.
    for (const t of [afterUpdateLine(true), afterUpdateLine(false), waitingLine(16, [{ why: 'a' }]), doneLine(16, { panes: 1, resumed: 1 })]) expect(t.toLowerCase()).not.toContain('herdr');
  });

  test('the setting: on by default, a switch the owner can turn off', () => {
    expect(DEFAULT_SETTINGS.autoHostUpdate).toBe(true);
    expect(mergeSettings(DEFAULT_SETTINGS, { autoHostUpdate: false }).autoHostUpdate).toBe(false);
    expect(() => mergeSettings(DEFAULT_SETTINGS, { autoHostUpdate: 'no' })).toThrow();
  });
});

describe('the server\'s loop: look, wait, say it once, hand over with the poll held', () => {
  const result = (state: HandoverResult['state'], o: Partial<HandoverResult> = {}): HandoverResult => ({ state, revision: 15, target: 16, blockers: [], note: state, ...o });
  const fake = (answers: ((apply: boolean) => HandoverResult)[]) => {
    const calls: boolean[] = [];
    const driver = { handOverHost: async (o: { apply?: boolean }) => { calls.push(o.apply !== false); return (answers.shift() ?? (() => result('current')))(o.apply !== false); } } as unknown as TerminalDriver;
    return { driver, calls };
  };

  test('busy: waits, and the feed hears it once, not every minute; idle: hands over inside hold, then says it is done', async () => {
    const said: string[] = []; let held = 0;
    const busy = result('waiting', { blockers: [{ why: 'api is working' }], note: 'The terminal will update to revision 16 once every session is idle (waiting: api is working).' });
    const { driver, calls } = fake([() => busy, () => ({ ...busy, blockers: [{ why: 'dev runs npm' }] }), () => result('waiting'), () => result('updated', { panes: 3, resumed: 2 })]);
    const u = new HostUpdater({ terminals: () => [{ name: null, driver }], enabled: () => true, busy: () => null, hold: async (fn) => { held++; return fn(); }, log: (t) => said.push(t), mine: 16 });
    expect((await u.check()).state).toBe('waiting');
    expect((await u.check()).state).toBe('waiting');
    expect(said).toEqual([busy.note]); // the second minute's look said nothing new
    const st = await u.check();
    expect(st.state).toBe('updated');
    expect(held).toBe(1);
    expect(calls).toEqual([false, false, false, true]); // looked three times, handed over once
    expect(said.at(-1)).toBe('Updated the terminal to revision 16: 3 panes back, 2 Claude Code sessions resumed.');
  });

  test('turned off: it only looks, says so once, and never hands over; --now (apply) does when it is safe', async () => {
    const said: string[] = []; let held = 0;
    const { driver, calls } = fake([() => result('waiting'), () => result('waiting'), () => result('waiting'), () => result('updated', { panes: 1, resumed: 0 })]);
    const u = new HostUpdater({ terminals: () => [{ name: null, driver }], enabled: () => false, busy: () => null, hold: async (fn) => { held++; return fn(); }, log: (t) => said.push(t), mine: 16 });
    expect((await u.check()).state).toBe('off');
    expect((await u.check()).state).toBe('off');
    expect(said.length).toBe(1);
    expect(said[0]).toContain('shiftboss terminal update --now');
    expect(held).toBe(0);
    expect((await u.check({ apply: true })).state).toBe('updated');
    expect(calls).toEqual([false, false, false, true]);
  });

  test('each named terminal on its own; the overall state is the one that needs the owner most', async () => {
    const a = fake([() => result('current')]), b = fake([() => result('waiting', { blockers: [{ why: 'x is working' }], note: 'w' })]);
    const u = new HostUpdater({ terminals: () => [{ name: null, driver: a.driver }, { name: 'work', driver: b.driver }], enabled: () => true, busy: () => null, hold: (fn) => fn(), log: () => {}, mine: 16 });
    const st = await u.check();
    expect(st.terminals.map((t) => [t.name, t.state])).toEqual([['main', 'current'], ['work', 'waiting']]);
    expect(st.state).toBe('waiting');
    expect(overallState(['current', 'updated'])).toBe('updated');
    expect(overallState(['none'])).toBe('none');
    expect(overallState(['failed', 'waiting'])).toBe('failed');
  });

  test('a driver that throws is a failed look, never a crash', async () => {
    const driver = { handOverHost: async () => { throw new Error('socket gone'); } } as unknown as TerminalDriver;
    const said: string[] = [];
    const u = new HostUpdater({ terminals: () => [{ name: null, driver }], enabled: () => true, busy: () => null, hold: (fn) => fn(), log: (t) => said.push(t), mine: 16 });
    const st = await u.check();
    expect(st.state).toBe('failed');
    expect(said[0]).toContain('socket gone');
  });
});

describe('the engine and the API around it', () => {
  test('while the host is replaced the poll is held and an update\'s restart waits; the update itself does not wait for itself', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hj-s7eng-'));
    try {
      const engine = new Engine({ ...loadConfig(), dataDir: dir, transcriptsDir: join(dir, 'none'), ownerName: 'Sam' }, new Store('', ':memory:'), new StubDriver(dir, dir));
      await engine.tick();
      expect(engine.busyReason()).toBeNull();
      let during: (string | null)[] = [];
      let ticked = false;
      await engine.holdTerminal(async () => {
        during = [engine.busyReason(), engine.busyReason({ self: true })];
        const e = engine as any; const before = e.lastTickAt; await engine.tick(); ticked = e.lastTickAt !== before; // a tick meanwhile does nothing
      });
      expect(during).toEqual(['the terminal is updated', null]);
      expect(ticked).toBe(false);
      expect(engine.busyReason()).toBeNull();
      await engine.tick();
      expect(engine.sessions.length).toBe(3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('GET and POST /api/terminal/update: the state; --now only from the owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hj-s7api-'));
    try {
      const engine = new Engine({ ...loadConfig(), dataDir: dir, transcriptsDir: join(dir, 'none'), ownerName: 'Sam' }, new Store('', ':memory:'), new StubDriver(dir, dir));
      const asked: boolean[] = [];
      engine.terminalUpdater = { check: async (o) => { asked.push(o?.apply === true); return { state: 'current', note: 'ok', target: 16, checkedAt: null, terminals: [] }; } };
      engine.terminalUpdateStatus = () => ({ state: 'waiting', note: 'w', target: 16, checkedAt: null, terminals: [] });
      const api = makeApi(engine);
      const req = (method: string, body?: unknown, session = false) => {
        const url = 'http://127.0.0.1:4400/api/terminal/update';
        return api(new Request(url, { method, headers: { 'x-shiftboss': '1', 'content-type': 'application/json', ...(session ? {} : { 'x-shiftboss-actor': 'owner' }) }, body: body === undefined ? undefined : JSON.stringify(body) }), new URL(url));
      };
      expect(await (await req('GET'))!.json()).toMatchObject({ state: 'waiting' });
      expect((await req('POST', { now: true }))!.status).toBe(200);
      expect((await req('POST', {}))!.status).toBe(200);
      expect(asked).toEqual([true, false]);
      expect((await req('POST', { now: true }, true))!.status).toBe(403); // a session
      expect(engine.snapshot().terminalUpdate).toMatchObject({ state: 'waiting' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

});

// ---------- a real host ----------

function installFakeClaude(folder: string): void {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'claude');
  writeFileSync(file, `#!${process.execPath}\n` + readFileSync(join(import.meta.dir, 'fake-claude.js'), 'utf8'));
  chmodSync(file, 0o755);
}

describe.skipIf(isWin)('a real hand-over: busy sessions keep the old host; idle ones move, tabs, splits and the session back', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-s7hand-')));
  const tdir = join(root, 'terminal'), w = join(root, 'work'), fakeDir = join(root, 'fake bin'), state = join(root, 'fake-state');
  const bash = Bun.which('bash') ?? '/bin/sh';
  const env: Record<string, string> = { PATH: `${fakeDir}:${process.env.PATH ?? ''}`, FAKE_CLAUDE_STATE: state, HOME: root, SHIFTBOSS_SHELL: bash, PS1: '$ ', ENV: '' };
  // The host the driver starts gets the same environment (the env program sets it), so the fake claude is found.
  const hostCommand = [Bun.which('env') ?? '/usr/bin/env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), process.execPath, join(ROOT, 'server', 'terminal', 'builtin', 'host.ts'), tdir];
  // The running host is this build's: compared with a revision one higher, it is "older", as after an update.
  const mine = HOST_REVISION + 1;
  let c: HostConnection | null = null;
  let d: BuiltinDriver;
  const ids: Record<string, string> = {};
  const list = async () => (await c!.call('list')).panes as any[];
  const status = async (id: string) => (await list()).find((p) => p.pane_id === id);
  afterAll(async () => {
    if (isWin) return;
    c?.close(); d?.disconnect();
    try { const i = readHostInfo(tdir); if (i && pidAlive(i.pid)) { const x = await HostConnection.open(i.socket, i.token); await x.call('stop', { force: true, forget: true }).catch(() => {}); x.close(); await until('stopped', () => !pidAlive(i.pid), 10_000).catch(() => {}); } } catch { /* gone */ }
    rmSync(root, { recursive: true, force: true });
  }, 30_000);

  test('setting up: a Claude Code session and a plain terminal split in one tab, a plain terminal in another', async () => {
    mkdirSync(w, { recursive: true }); installFakeClaude(fakeDir);
    spawn(hostCommand[0], hostCommand.slice(1), { detached: true, stdio: 'ignore' }).unref();
    c = await until('the host', async () => { const i = readHostInfo(tdir); return i && pidAlive(i.pid) ? HostConnection.open(i.socket, i.token) : null; }, 15_000);
    const a = await c.call('spawn', { argv: [bash, '--norc', '--noprofile'], cwd: w, label: 'api', tab_label: '', agent: 'shell' });
    const b = await c.call('spawn', { argv: [bash, '--norc', '--noprofile'], cwd: w, label: 'dev', agent: 'shell', tab: a.tab_id });
    const e = await c.call('spawn', { argv: [bash, '--norc', '--noprofile'], cwd: w, label: 'other', tab_label: 'other', agent: 'shell', workspace: a.workspace_id });
    Object.assign(ids, { a: a.pane_id, b: b.pane_id, e: e.pane_id, tab: a.tab_id });
    await c.call('arrange', { tab: a.tab_id, tree: { dir: 'row', ratio: 0.4, a: { pane: a.pane_id }, b: { pane: b.pane_id } }, zoom: null });
    await until('the shells ready', async () => (await c!.call('read', { pane: a.pane_id, source: 'screen' })).text.includes('$'), 10_000);
    await c.call('prompt', { pane: a.pane_id, text: 'claude' });
    const s = await until('a Claude Code session, idle', async () => { const x = await status(a.pane_id); return x?.agent === 'claude' && x.session && (x.status === 'idle' || x.status === 'done') ? x : null; }, 20_000);
    ids.session = s.session;
    d = new BuiltinDriver({ dir: tdir, openWindows: false, hostCommand });
  }, 60_000);

  test('a plain terminal running sleep: nothing happens, and the reason names it', async () => {
    await c!.call('prompt', { pane: ids.b, text: 'sleep 4' });
    await until('sleep in the foreground', async () => (await d.handOverHost({ mine, apply: false })).blockers.some((x) => x.why === 'dev runs sleep'), 5000);
    const pid = readHostInfo(tdir)!.pid;
    const r = await d.handOverHost({ mine, apply: true });
    expect(r.state).toBe('waiting');
    expect(r.blockers.map((x) => x.why)).toContain('dev runs sleep');
    expect(r.note).toContain(`will update to revision ${mine} once every session is idle`);
    expect(readHostInfo(tdir)!.pid).toBe(pid);
    expect(pidAlive(pid)).toBe(true);
  }, 20_000);

  test('a Claude Code session working: nothing happens until its turn ends', async () => {
    await until('sleep over', async () => !(await d.handOverHost({ mine, apply: false })).blockers.some((x) => x.why.includes('runs')), 10_000);
    const pid = readHostInfo(tdir)!.pid;
    await c!.call('prompt', { pane: ids.a, text: 'work' });
    await until('working', async () => (await status(ids.a))?.status === 'working', 5000);
    const r = await d.handOverHost({ mine, apply: true });
    expect(r.state).toBe('waiting');
    expect(r.blockers.some((x) => x.why.endsWith('is working'))).toBe(true);
    expect(pidAlive(pid)).toBe(true);
  }, 20_000);

  test('every session idle: the old host stops, the new one has the same tabs, the split, and the session resumed', async () => {
    const old = readHostInfo(tdir)!.pid;
    const ready = await until('nothing in the way', async () => { const r = await d.handOverHost({ mine, apply: false }); return r.state === 'waiting' && !r.blockers.length ? r : null; }, 20_000);
    expect(ready.note).toContain('can update');
    c!.close(); c = null;
    const r = await d.handOverHost({ mine, apply: true });
    expect(r.state).toBe('updated');
    expect(r).toMatchObject({ panes: 3, resumed: 1 });
    expect(r.note).toBe(`Updated the terminal to revision ${mine}: 3 panes back, 1 Claude Code session resumed.`);
    expect(pidAlive(old)).toBe(false);
    const info = readHostInfo(tdir)!;
    expect(info.pid).not.toBe(old);
    c = await HostConnection.open(info.socket, info.token);
    const back = await c.call('list');
    expect(back.panes.map((p: any) => p.pane_id).sort()).toEqual([ids.a, ids.b, ids.e].sort());
    expect(back.tabs.find((t: any) => t.tab_id === ids.tab).arrangement.tree).toMatchObject({ dir: 'row', a: { pane: ids.a }, b: { pane: ids.b } });
    // The same Claude Code session, resumed with its id (the fake records every start).
    const s = await until('the session resumed', async () => { const x = await status(ids.a); return x?.agent === 'claude' && x.session === ids.session ? x : null; }, 20_000);
    expect(s.session).toBe(ids.session);
    const calls = readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(calls.at(-1).args).toContain('--resume');
    expect(calls.at(-1).args).toContain(ids.session);
    expect(readLayout(join(tdir, 'layout.json'))!.panes.map((p) => p.id).sort()).toEqual([ids.a, ids.b, ids.e].sort());
    // This build's own host now: nothing more to do.
    expect((await d.handOverHost({ apply: false })).state).toBe('current');
  }, 60_000);

  test('someone typing in an attached pane (the new host says when): no hand-over for two minutes', async () => {
    const info = readHostInfo(tdir)!;
    const o = await HostConnection.open(info.socket, info.token);
    await o.call('attach', { pane: ids.e, cols: 80, rows: 24 });
    o.send('input', { b64: Buffer.from('echo hi').toString('base64') });
    const r = await until('typing seen', async () => { const x = await d.handOverHost({ mine: HOST_REVISION + 1, apply: false }); return x.blockers.some((b) => b.why === 'someone is typing in other') ? x : null; }, 5000);
    expect(r.state).toBe('waiting');
    const later = await d.handOverHost({ mine: HOST_REVISION + 1, apply: false, now: Date.now() + TYPING_QUIET_MS + 1000 });
    expect(later.blockers.some((b) => b.why.startsWith('someone is typing'))).toBe(false);
    o.close();
  }, 20_000);
});

