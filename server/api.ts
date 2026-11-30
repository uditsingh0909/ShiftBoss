// HTTP API. Every write needs the X-ShiftBoss header, so a web page on another origin
// cannot trigger one (the custom header forces a CORS preflight that we never allow).
import { MONITOR_DAYS, MONITOR_HOURS, MONITOR_SESSION, resolveLead, taskSessionName, type Need, type PromiseItem, type SlackMsg, type Stage, type Task, type TaskEvent, clockTime, CHAT_MARK } from '../shared/types';
import { monitorSessionPrompt } from './monitors';
import type { Engine } from './engine';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import pkg from '../package.json';
import { API_SCHEMA } from './schema';
import { diffEvents, eventFilter, eventView, type HeyEvent, outputMatcher, parseDuration, parseEventTypes, parseStatuses, waitForOutput, waitForStatus, WAIT_CHUNK_MAX_MS, type EventView } from './automation';
import { join } from 'node:path';
import { buildReport, type Audience } from './report';
import { setupInfo } from './setup';
import { safeUrl } from './guard';
import { isMode, MODE_LABEL, type Actor, type Mode } from './gate';
import { checkDirection, NotFound } from './db';
import { mergeSettings } from './settings';
import { FOLLOW_IDLE_MIN } from './move';
import { onboardingPrompt } from './onboarding';
import { checkSpawn, checkSpawnMany, NAME_RE, NAME_RULE, SPAWN_MANY_CAP } from './fleet';
import { isSessionId, listOutside } from './outside';
import { boxesOf, cleanPaneEnv, isSide, neighbourOf, paneProcesses, placeHints, treeFor, createNamedDriver, listNamed, MAIN_TERMINAL, NAMED_RE, NAMED_RULE, PaneBlockedError, promptText, readFormAnswers, TerminalError, type TerminalDriver } from './terminal/driver';
import { createWorktree, findWorktree, listWorktrees, realGit, removeWorktree, samePath } from './worktree';
import { SnapshotHub } from './stream';

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (msg: string, status = 400) => json({ error: msg }, status);

async function body<T>(req: Request): Promise<T> {
  try { return (await req.json()) as T; } catch { throw new Error('Body must be JSON'); }
}
function str(v: unknown, field: string, max = 4000): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error(field + ' is required');
  if (v.length > max) throw new Error(field + ' is too long');
  return v.trim();
}
const optStr = (v: unknown, max = 4000) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
export const UNDO_MS = 10_000;
const STAGE_WORDS: Record<string, Stage> = { inbox: 0, queued: 1, progress: 2, pr: 3, dev: 4, live: 5, told: 6 };

export function makeApi(engine: Engine) {
  const store = engine.store;
  const done = (r: Response) => { engine.emit(); return r; };
  const hub = new SnapshotHub(() => engine.snapshot(), () => store.writeCount());
  engine.onChange(() => hub.changed());
  const session = (name: string) => {
    const s = engine.sessions.find((x) => x.name === name);
    if (!s) throw new Error(name + ' is not running in the terminal');
    return s;
  };

  const outsideNow = (days: number) => listOutside(engine.cfg.transcriptsDir,
    new Set(engine.sessions.map((x) => x.sessionId).filter((x): x is string => !!x)), new Set(engine.takenNames()), days);

  // The owner's own clicks (the UI, and setup run with their consent) carry this header and always run.
  // Sessions (MCP, CLI) and ShiftBoss itself go through the gate (server/gate.ts).
  // ShiftBoss's own screens send the owner header with no name. A session acting for the owner (CLI --as-owner, MCP
  // owner_asked) also names itself (x-shiftboss-by): that counts as the owner only while the owner allows it
  // (Settings: Claude can make my decisions), or for setup while setup is not finished.
  const actorOf = (req: Request): Actor => {
    if (req.headers.get('x-shiftboss-actor') !== 'owner') return 'session';
    const by = req.headers.get('x-shiftboss-by');
    if (!by) return 'owner';
    if (by === 'setup' && !store.onboarding().doneAt) return 'owner';
    return store.settings().delegate ? 'owner' : 'session';
  };
  const ownerOnly = (what: string) => fail(`${what} is the owner's decision. Do it in ShiftBoss, or turn on Settings → Claude can make my decisions and ask Claude again.`, 403);
  const byOf = (req: Request, b: any) => (typeof b?.by === 'string' && b.by.trim() ? b.by.trim().slice(0, 100) : 'a session');
  const gated = (r: Awaited<ReturnType<Engine['act']>>, ok: (result: any) => Response) =>
    r.status === 'done' ? ok(r.result)
      : json({ held: r.status, id: r.id, message: r.status === 'dry' ? `Dry run: recorded "${r.summary}", nothing was done` : `Waiting for the owner's approval in Needs you: ${r.summary}` }, 202);

  /**
   * The terminal a request names: the main one (no name, or "main"), else a named terminal's own host (stage 4,
   * builtin/named.ts), made once per name. Throws on a name that is not one.
   */
  const named = new Map<string, TerminalDriver>();
  const terminalFor = (name: unknown): TerminalDriver => {
    if (name === undefined || name === null || name === '' || name === MAIN_TERMINAL) return engine.terminal;
    if (typeof name !== 'string' || !NAMED_RE.test(name)) throw new Error(`A terminal's name is ${NAMED_RULE}`);
    let d = named.get(name) ?? engine.terminal.namedDriver?.(name); // the engine's own when it has one: one connection per host
    if (!d) d = createNamedDriver(engine.cfg, name);
    named.set(name, d);
    return d;
  };

  /**
   * Git worktrees (stage 4, server/worktree.ts): list, create and open as a workspace, remove. Writes are the owner's
   * (as the layout's). A workspace names its folder; a remove closes the worktree's workspaces first (refused while a
   * pane there works or waits, unless `force`) and never deletes the branch.
   */
  /**
   * Git worktrees (server/worktree.ts): list, create and open as a workspace, remove. Writes are the owner's. A
   * workspace names its folder; a remove closes the worktree's workspaces first (refused while a pane there works or
   * waits, unless `force`) and never deletes the branch.
   */
  /**
   * Events a route says itself, not read from the snapshot (worktrees made, opened and removed through ShiftBoss):
   * every open `GET /api/events` stream hears them.
   */
  const told = new Set<(e: HeyEvent) => void>();
  const tell = (e: Omit<HeyEvent, 'at'>) => { const full = { ...e, at: new Date().toISOString() } as HeyEvent; for (const f of told) { try { f(full); } catch { /* that stream is gone */ } } };

  const worktreeRoute = async (verb: string | null, req: Request, url: URL): Promise<Response> => {
    const t = terminalFor(url.searchParams.get('terminal'));
    if (!t.layoutList || !t.spawnShell || !t.arrange) return fail("This needs ShiftBoss's own terminal, and this computer is set to another one.", 400);
    const write = req.method !== 'GET';
    if (write && actorOf(req) !== 'owner') return ownerOnly('Worktrees');
    if (!write && verb) return fail('Use POST', 405);
    const b: any = write ? await body<any>(req).catch(() => ({})) : Object.fromEntries(url.searchParams);
    const lay = await t.layoutList();
    const spaces: { workspace_id: string; folder: string }[] = lay.workspaces;
    // Where: a workspace (its folder), or a folder.
    const ws = optStr(b.workspace, 20);
    if (ws && !/^w\d{1,6}$/.test(ws)) return fail('workspace is an id like w2');
    const cwd = ws ? spaces.find((w) => w.workspace_id === ws)?.folder : optStr(b.cwd, 400);
    if (ws && !cwd) return fail('no workspace ' + ws, 404);
    const openIn = (path: string) => spaces.find((w) => w.folder && samePath(w.folder, path))?.workspace_id ?? null;
    const label = (v: unknown, dflt: string) => (typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 80) : dflt);
    const show = async (pane: string) => { if (b.focus === true || b.focus === 'true') await t.arrange!('show', { pane }).catch(() => {}); };
    try {
      if (!verb && !write) {
        if (!cwd) return fail('Say which repository: cwd or workspace');
        const r = await listWorktrees(realGit, cwd);
        return json({ repo: r.repo, worktrees: r.worktrees.map((w) => ({ ...w, workspace: openIn(w.path) })) });
      }
      if (!verb) {
        if (!cwd) return fail('Say which repository: cwd or workspace');
        const branch = optStr(b.branch, 200), base = optStr(b.base, 200), path = optStr(b.path, 400);
        const r = await createWorktree(realGit, { cwd, branch, base, path, worktreesDir: engine.cfg.worktreesDir ?? join(engine.cfg.dataDir, 'worktrees') });
        const p = await t.spawnShell({ label: '', cwd: r.path, newWorkspace: true, workspaceLabel: label(b.label, r.branch) });
        await show(p.pane_id);
        engine.pushFeed('you', `made the worktree ${r.branch} of ${r.repo}`);
        tell({ type: 'worktree.created', path: r.path, branch: r.branch, repo: r.repo, workspace: p.workspace_id });
        return json({ ...r, ...p }, 201);
      }
      if (verb === 'open') {
        if (!cwd) return fail('Say which repository: cwd or workspace');
        const { wt } = await findWorktree(realGit, cwd, { branch: optStr(b.branch, 200), path: optStr(b.path, 400) });
        const already = openIn(wt.path);
        if (already) return json({ already_open: true, workspace_id: already, path: wt.path, branch: wt.branch });
        const p = await t.spawnShell({ label: '', cwd: wt.path, newWorkspace: true, workspaceLabel: label(b.label, wt.branch ?? '') });
        await show(p.pane_id);
        tell({ type: 'worktree.opened', path: wt.path, branch: wt.branch ?? null, workspace: p.workspace_id });
        return json({ already_open: false, path: wt.path, branch: wt.branch, ...p }, 201);
      }
      if (verb === 'remove') {
        const path = ws ? cwd! : optStr(b.path, 400);
        if (!path) return fail('Say which worktree: workspace or path');
        const force = b.force === true;
        // Its workspaces close first, the host's own rule: a pane that works or waits is refused unless forced.
        for (const w of spaces.filter((x) => x.folder && samePath(x.folder, path))) await t.arrange('workspace_close', { workspace: w.workspace_id, force });
        await removeWorktree(realGit, path, force);
        engine.pushFeed('you', `removed the worktree at ${path}${force ? ' (forced)' : ''}; its branch stays`);
        tell({ type: 'worktree.removed', path, forced: force });
        return json({ ok: true, path });
      }
      return fail('Not found', 404);
    } catch (e) {
      const code = (e as any)?.code;
      return json({ error: (e as Error).message.slice(0, 300), ...(code ? { code } : {}) }, code === 'dirty' || code === 'locked' || code === 'working' || code === 'blocked' || code === 'busy' ? 409 : 400);
    }
  };

  /** A session's state for the waits: its status, pane and last activity, or null when it is not running. */
  const lookSession = (name: string) => {
    const s = engine.sessions.find((x) => x.name === name);
    return s ? { status: s.status, paneId: s.paneId, lastActivity: s.lastActivity } : null;
  };

  const layoutRoute = async (kind: 'workspaces' | 'tabs' | 'panes', id: string | null, verb: string | null, req: Request, url: URL): Promise<Response> => {
    const t = terminalFor(url.searchParams.get('terminal'));
    if (!t.arrange || !t.spawnShell || !t.layoutList) return fail("This needs ShiftBoss's own terminal, and this computer is set to another one.", 400);
    if (id && id[0] !== kind[0]) return fail('Not found', 404);
    const write = req.method !== 'GET';
    if (actorOf(req) !== 'owner') return ownerOnly(write ? 'Arranging the terminal' : "Reading a terminal's text");
    const reading = (kind === 'panes' && (verb === 'read' || verb === 'neighbour' || verb === 'process')) || (kind === 'tabs' && verb === 'layout');
    if (!write && !reading) return fail('Use POST', 405);
    if (write && reading) return fail('Use GET', 405);
    const b: any = write ? await body<any>(req).catch(() => ({})) : {};
    const label = (v: unknown) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 80) : '');
    const env = cleanPaneEnv(b.env, true);
    if (typeof env === 'string') return fail(env);
    const cwdOf = (v: unknown) => { const c = optStr(v, 400)?.trim(); return c && existsSync(c) && statSync(c).isDirectory() ? c : null; };
    const showIf = async (pane: string) => { if (b.focus === true) await t.arrange!('show', { pane }).catch(() => {}); };
    const hostErr = (e: unknown) => { const code = (e as any)?.code; return fail((e as Error).message.slice(0, 300), code === 'old_host' ? 409 : code === 'no_pane' || code === 'no_tab' || /^no (such )?(pane|tab|workspace)/.test((e as Error).message) ? 404 : e instanceof PaneBlockedError || code === 'blocked' || code === 'working' || code === 'busy' ? 409 : 400); };
    try {
      // New ones: a workspace (its first tab and shell), a tab in a workspace, a split of a pane.
      if (!id && !verb && write) {
        if (kind === 'panes') return fail('Split a pane: POST /api/terminal/panes/<id>/split', 400);
        const cwd = b.cwd === undefined ? homedir() : cwdOf(b.cwd);
        if (!cwd) return fail('That folder does not exist.');
        const ws = kind === 'tabs' ? optStr(b.workspace, 20) : undefined;
        if (kind === 'tabs' && ws && !/^w\d{1,6}$/.test(ws)) return fail('workspace is an id like w2');
        const r = await t.spawnShell({ label: label(kind === 'tabs' ? b.label : b.tabLabel), cwd, ...(kind === 'workspaces' ? { newWorkspace: true, workspaceLabel: label(b.label) } : ws ? { workspace: ws } : {}), env });
        await showIf(r.pane_id);
        return json(r, 201);
      }
      if (!id) return fail('Not found', 404);
      if (kind === 'panes' && verb === 'read') {
        const lines = Math.max(1, Math.min(5000, Number(url.searchParams.get('lines')) || 80));
        const text = url.searchParams.get('source') === 'screen' && t.screen ? await t.screen(id) : await t.read(id, lines);
        return json({ pane: id, text });
      }
      if (kind === 'panes' && verb === 'split') {
        const dir = b.direction === undefined ? 'right' : b.direction;
        if (dir !== 'right' && dir !== 'down') return fail('direction is right or down');
        const lay = await t.layoutList();
        const at = lay.panes.find((x: any) => x.pane_id === id);
        if (!at) return fail('no pane ' + id, 404);
        const cwd = b.cwd === undefined ? (at.cwd_now || at.cwd) : cwdOf(b.cwd);
        if (!cwd) return fail('That folder does not exist.');
        const r = await t.spawnShell({ label: label(b.label), cwd, tab: at.tab_id, beside: id, dir, env });
        await showIf(r.pane_id);
        return json(r, 201);
      }
      if (verb === 'rename') {
        const l = label(b.label);
        if (kind === 'workspaces') await t.arrange('workspace_rename', { workspace: id, label: l });
        else if (kind === 'tabs') await t.arrange('tab_rename', { tab: id, label: l });
        else await t.arrange('rename', { pane: id, label: l });
        return json({ ok: true, label: l });
      }
      if (verb === 'close') {
        const force = b.force === true;
        const r = kind === 'workspaces' ? await t.arrange('workspace_close', { workspace: id, force })
          : kind === 'tabs' ? await t.arrange('tab_close', { tab: id, force })
          : await t.arrange('close', { pane: id, force });
        return json({ ok: true, closed: r?.closed ?? 1 });
      }
      if (verb === 'move') {
        if (kind === 'panes') {
          const tab = optStr(b.tab, 20);
          if (tab && !/^t\d{1,6}$/.test(tab)) return fail('tab is an id like t3');
          const ws = optStr(b.workspace, 20);
          if (ws && !/^w\d{1,6}$/.test(ws)) return fail('workspace is an id like w2');
          if (!tab && b.newTab !== true && b.newWorkspace !== true) return fail('Say where: tab, newTab or newWorkspace');
          const r = await t.arrange('move', tab ? { pane: id, tab } : b.newWorkspace === true ? { pane: id, new_workspace: true, workspace_label: label(b.workspaceLabel), label: label(b.label) } : { pane: id, label: label(b.label), ...(ws ? { workspace: ws } : {}) });
          return json({ ok: true, ...r });
        }
        const index = Number(b.index);
        if (!Number.isInteger(index) || index < 0 || index > 999) return fail('index is a position from 0');
        const r = await t.arrange(kind === 'tabs' ? 'tab_move' : 'workspace_move', kind === 'tabs' ? { tab: id, index } : { workspace: id, index });
        return json({ ok: true, ...r });
      }
      // Stage 5: the tab's arrangement from a script. Read without a view (the boxes in a nominal area); a change goes
      // through the host, and the open view takes it.
      const tabOf = async (pane: string) => {
        const lay = await t.layoutList!();
        const at = lay.panes.find((x: any) => x.pane_id === pane);
        if (!at) throw Object.assign(new Error('no pane ' + pane), { code: 'no_pane' });
        const tab = lay.tabs.find((x: any) => x.tab_id === at.tab_id);
        const ids = lay.panes.filter((x: any) => x.tab_id === at.tab_id).map((x: any) => x.pane_id);
        return { at, tab, ids, tree: treeFor(tab?.arrangement?.tree, ids, placeHints(lay.panes)), zoom: (tab?.arrangement?.zoom as string | null) ?? null };
      };
      const side = (v: unknown) => (isSide(v) ? v : null);
      if (kind === 'panes' && verb === 'neighbour') {
        const s = side(url.searchParams.get('direction'));
        if (!s) return fail('direction is left, right, up or down');
        const { tree } = await tabOf(id);
        return json({ pane: id, direction: s, neighbour: neighbourOf(tree, id, s) });
      }
      if (kind === 'panes' && verb === 'process') {
        const { at } = await tabOf(id);
        return json({ pane: id, ...paneProcesses(Number(at.pid)) });
      }
      if (kind === 'tabs' && verb === 'layout') {
        const lay = await t.layoutList();
        const tab = lay.tabs.find((x: any) => x.tab_id === id);
        if (!tab) return fail('no tab ' + id, 404);
        const ids = lay.panes.filter((x: any) => x.tab_id === id).map((x: any) => x.pane_id);
        const tree = treeFor(tab.arrangement?.tree, ids, placeHints(lay.panes));
        return json({ tab: id, zoomed: tab.arrangement?.zoom ?? null, manual: !!tab.arrangement?.tree, tree, boxes: boxesOf(tree) });
      }
      if (kind === 'panes' && verb === 'zoom') {
        const mode = b.mode === undefined ? 'toggle' : b.mode;
        if (mode !== 'on' && mode !== 'off' && mode !== 'toggle') return fail('mode is on, off or toggle');
        return json({ ok: true, ...(await t.arrange('zoom', { pane: id, mode })) });
      }
      if (kind === 'panes' && verb === 'resize') {
        const s = side(b.direction);
        if (!s) return fail('direction is left, right, up or down');
        const amount = b.amount === undefined ? undefined : Number(b.amount);
        if (amount !== undefined && !(amount > 0 && amount <= 1)) return fail('amount is a share of the area: more than 0, at most 1 (0.05 is a twentieth)');
        return json({ ok: true, ...(await t.arrange('layout_resize', { pane: id, side: s, ...(amount !== undefined ? { amount } : {}) })) });
      }
      if (kind === 'panes' && verb === 'swap') {
        let other = optStr(b.with, 20) ?? null;
        if (other && !/^p\d{1,6}$/.test(other)) return fail('with is a pane id like p3');
        if (!other) {
          const s = side(b.direction);
          if (!s) return fail('Say which: with (a pane id) or direction (left, right, up, down)');
          other = neighbourOf((await tabOf(id)).tree, id, s);
          if (!other) return json({ ok: true, swapped: false, with: null });
        }
        const r = await t.arrange('swap', { pane: id, with: other });
        return json({ ok: true, ...r, with: other });
      }
      if (kind === 'panes' && verb === 'clear') return json({ ok: true, ...(await t.arrange('clear', { pane: id })) });
      if (verb === 'focus' && kind === 'panes') {
        let target = id;
        if (b.direction !== undefined) {
          const s = side(b.direction);
          if (!s) return fail('direction is left, right, up or down');
          const n = neighbourOf((await tabOf(id)).tree, id, s);
          if (!n) return json({ ok: true, focused: null });
          target = n;
        }
        await t.arrange('show', { pane: target });
        return json({ ok: true, focused: target });
      }
      return fail('Not found', 404);
    } catch (e) { return hostErr(e); }
  };

  return async function handle(req: Request, url: URL): Promise<Response | null> {
    const p = url.pathname;
    if (!p.startsWith('/api/')) return null;
    const write = req.method !== 'GET';
    if (write && req.headers.get('x-shiftboss') !== '1') return fail('Missing X-ShiftBoss header', 403);
    const m = (re: RegExp) => p.match(re);
    // A session acting on the owner's behalf (CLI --as-owner, MCP owner_asked) names itself: the feed says so.
    const onBehalf = write && req.headers.get('x-shiftboss-by') && actorOf(req) === 'owner' ? req.headers.get('x-shiftboss-by') : null;
    if (onBehalf) engine.pushFeed(onBehalf.slice(0, 60), `on your behalf: ${req.method} ${p.replace('/api/', '')}`);
    try {
      if (p === '/api/snapshot' && req.method === 'GET') return json(engine.snapshot());

      if (p === '/api/stream' && req.method === 'GET') {
        // All tabs share one hub: one snapshot build and one serialized frame per change, none when unchanged.
        let off: (() => void) | null = null;
        const stream = new ReadableStream({
          start(ctrl) { off = hub.add((frame) => { try { ctrl.enqueue(frame); } catch { off?.(); } }); },
          cancel() { off?.(); },
        });
        return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' } });
      }

      // ----- tasks -----
      if (p === '/api/tasks' && req.method === 'POST') {
        const b = await body<any>(req);
        const t = store.addTask({ title: str(b.title, 'title', 300), ask: optStr(b.ask), requester: optStr(b.requester, 100), source: optStr(b.source, 200),
          sourceUrl: safeUrl(b.sourceUrl), session: optStr(b.session, 100) ?? null, prio: ['P1', 'P2', 'P3'].includes(b.prio) ? b.prio : 'P2', direction: checkDirection(b.direction) });
        if (actorOf(req) === 'owner' && t.session) store.vetTask(t.id);
        engine.pushFeed('shiftboss', `filed ${t.id}: ${t.title}`);
        return done(json(t, 201));
      }
      let r = m(/^\/api\/tasks\/(T-\d+)\/new-session$/);
      if (r && write) {
        // Start a new session just for this task: assign it, and its first prompt is the task's brief.
        const t = store.getTask(r[1]);
        if (!t) return fail('No task ' + r[1], 404);
        if (t.stage >= 6) return fail(`${t.id} is finished`, 409);
        const b = await body<any>(req);
        const running = engine.snapshot().sessions;
        const name = optStr(b.name, 40)?.trim() || taskSessionName(t, running.map((x) => x.name));
        const lead = resolveLead(running, store.settings().leadSession ?? '');
        const cwd = optStr(b.cwd, 400)?.trim() || running.find((x) => x.name === t.session)?.cwd || lead?.cwd || running[0]?.cwd || '';
        const spec = { ...checkSpawn({ name, cwd, model: optStr(b.model, 20) ?? null }, new Set(running.map((x) => x.name))), prompt: engine.briefFor(t.id), taskId: t.id };
        store.updateTask(t.id, { session: name, ...(t.stage === 0 ? { stage: 1 as Stage } : {}) }, 'you');
        if (actorOf(req) === 'owner') store.vetTask(t.id);
        const g = await engine.act('spawn', { spec }, { actor: actorOf(req), by: byOf(req, b), summary: `start a new session ${name} for ${t.id}`, detail: t.title });
        if (g.status === 'done') engine.pushFeed('you', `starting ${name} for ${t.id}`);
        return done(gated(g, () => json({ ok: true, name, cwd }, 202)));
      }
      r = m(/^\/api\/tasks\/(T-\d+)$/);
      if (r && req.method === 'GET') {
        const t = store.getTask(r[1]);
        if (!t) return fail('No task ' + r[1], 404);
        return json({ task: t, events: store.events(t.id), slack: store.slack(t.id), promises: store.listPromises().filter((x) => x.taskId === t.id) });
      }
      if (r && req.method === 'PATCH') {
        const b = await body<any>(req);
        const patch: Partial<Task> = {};
        if (b.stage !== undefined) {
          const st = typeof b.stage === 'string' ? STAGE_WORDS[b.stage] : b.stage;
          if (!Number.isInteger(st) || st < 0 || st > 6) throw new Error('stage must be 0-6 or inbox|queued|progress|pr|dev|live|told');
          patch.stage = st as Stage;
        }
        if (b.session !== undefined) patch.session = b.session || null;
        if (b.prio !== undefined) patch.prio = b.prio;
        if (b.held !== undefined) patch.held = !!b.held;
        if (b.title !== undefined) patch.title = str(b.title, 'title', 300);
        if (b.ask !== undefined) patch.ask = String(b.ask);
        // A person fixing a missing link ("Add link"), or a session adding it later. null or "" clears it.
        if (b.sourceUrl !== undefined) patch.sourceUrl = safeUrl(b.sourceUrl);
        if (b.direction !== undefined) patch.direction = checkDirection(b.direction) ?? null;
        if (patch.session && patch.stage === undefined) { const cur = store.getTask(r[1]); if (cur?.stage === 0) patch.stage = 1; }
        const who = optStr(b.who, 100) ?? 'session';
        const updated = store.updateTask(r[1], patch, who);
        if (actorOf(req) === 'owner' && (patch.session || patch.stage === 1)) store.vetTask(r[1]);
        return done(json(updated));
      }
      r = m(/^\/api\/tasks\/(T-\d+)\/dispatch$/);
      if (r && write) {
        const b = await body<any>(req).catch(() => ({}));
        const actor = actorOf(req);
        if (actor === 'owner') store.vetTask(r[1]);
        const t = store.getTask(r[1]);
        if (!t) throw new NotFound('No task ' + r[1]);
        const kind = actor === 'owner' || t.vetted ? 'dispatch' : 'dispatch-unvetted';
        const g = await engine.act(kind, { taskId: r[1] }, { actor, by: byOf(req, b), summary: `send ${r[1]}'s brief to ${t.session ?? 'its session'}${t.vetted ? '' : ' (nobody queued it yet)'}`, detail: t.title });
        return done(gated(g, () => json({ ok: true })));
      }
      r = m(/^\/api\/tasks\/(T-\d+)\/brief$/);
      if (r) return json({ brief: engine.briefFor(r[1]) });
      r = m(/^\/api\/tasks\/(T-\d+)\/events$/);
      if (r && write) {
        const b = await body<any>(req);
        const src = (['Slack', 'GitHub', 'Session', 'ShiftBoss'].includes(b.src) ? b.src : 'Session') as TaskEvent['src'];
        store.addEvent(r[1], src, str(b.who, 'who', 100), str(b.text, 'text', 1000));
        return done(json({ ok: true }, 201));
      }
      r = m(/^\/api\/tasks\/(T-\d+)\/slack$/);
      if (r && write) {
        const b = await body<any>(req);
        const kind = (['ask', 'promise', 'sent', 'draft'].includes(b.kind) ? b.kind : 'sent') as SlackMsg['kind'];
        const link = safeUrl(b.url);
        store.addSlack(r[1], str(b.who, 'who', 100), str(b.text, 'text', 4000), kind);
        // The thread's permalink: fills a task that has no source link yet (never replaces one).
        if (link && !store.getTask(r[1])?.sourceUrl) store.updateTask(r[1], { sourceUrl: link }, optStr(b.who, 100) ?? 'session');
        return done(json({ ok: true }, 201));
      }
      r = m(/^\/api\/slack\/(\d+)\/approve$/);
      if (r && write) {
        if (actorOf(req) !== 'owner') return ownerOnly('This');
        const id = Number(r[1]);
        const msg: any = store.db.query('SELECT * FROM slack_msgs WHERE id = ?').get(id);
        if (!msg || msg.kind !== 'draft') return fail('Not a draft', 404);
        const t = store.getTask(msg.task_id);
        const s = t?.session ? engine.sessions.find((x) => x.name === t.session) : null;
        if (!s) return fail('The session that owns this draft is not running, so nobody can post it', 409);
        store.approveSlack(id);
        await engine.terminal.prompt(s.paneId, `${engine.cfg.ownerName} approved your draft for ${t!.id}. Post it exactly as written, then run: shiftboss slack sent ${id}\n\n${msg.text}`);
        store.addEvent(t!.id, 'Slack', 'you', 'Approved the draft; ' + s.name + ' will post it');
        return done(json({ ok: true }));
      }
      r = m(/^\/api\/slack\/(\d+)\/sent$/);
      if (r && write) {
        const id = Number(r[1]);
        const msg: any = store.db.query('SELECT * FROM slack_msgs WHERE id = ?').get(id);
        if (!msg) return fail('No message ' + id, 404);
        store.setSlackKind(id, 'sent');
        store.addAudit({ where: 'Slack', channel: '', text: msg.text, by: store.getTask(msg.task_id)?.session ?? '', approval: msg.approved_at ? 'approved by you' : 'not approved' }); // only a draft approved here counts
        return done(json({ ok: true }));
      }

      if (p === '/api/import' && write) {
        const b = await body<{ tasks: any[] }>(req);
        if (!Array.isArray(b.tasks) || b.tasks.length > 2000) throw new Error('tasks must be an array of at most 2000');
        let created = 0, updated = 0;
        const tx = store.db.transaction(() => {
          for (const t of b.tasks) {
            const stage = Number(t.stage);
            if (!Number.isInteger(stage) || stage < 0 || stage > 6) throw new Error(`stage for ${t.extId} must be 0-6`);
            const r = store.importTask({ extId: str(t.extId, 'extId', 200), title: str(t.title, 'title', 300), ask: optStr(t.ask), requester: optStr(t.requester, 100), source: optStr(t.source, 200),
              sourceUrl: safeUrl(t.sourceUrl), session: optStr(t.session, 100) ?? null, stage: stage as Stage, prio: ['P1', 'P2', 'P3'].includes(t.prio) ? t.prio : 'P2', held: !!t.held,
              links: Array.isArray(t.links) ? t.links.filter((l: any) => typeof l?.url === 'string').slice(0, 10).map((l: any) => ({ ...l, url: safeUrl(l.url)! })) : [] });
            r.created ? created++ : updated++;
          }
        });
        tx();
        engine.pushFeed('import', `${created} tasks added, ${updated} updated`);
        return done(json({ created, updated }));
      }

      // ----- promises -----
      if (p === '/api/promises' && write) {
        const b = await body<any>(req);
        const pr = store.addPromise({ to: str(b.to, 'to', 100), where: optStr(b.where, 200), said: str(b.said, 'said', 1000), keptWhen: optStr(b.keptWhen, 300), taskId: optStr(b.taskId, 20) ?? null, dueAt: dueIso(b.dueAt),
          url: safeUrl(b.url), direction: checkDirection(b.direction) });
        return done(json(pr, 201));
      }
      r = m(/^\/api\/promises\/(\d+)$/);
      if (r && req.method === 'PATCH') {
        const b = await body<any>(req);
        if (b.url !== undefined || b.direction !== undefined) {
          store.updatePromiseSource(Number(r[1]), { url: b.url === undefined ? undefined : safeUrl(b.url), direction: checkDirection(b.direction) }, optStr(b.who, 100) ?? 'you');
        }
        if (b.taskId !== undefined) store.linkPromise(Number(r[1]), str(b.taskId, 'taskId', 20));
        if (b.state !== undefined) {
          if (!['open', 'ready', 'waiting', 'due', 'kept'].includes(b.state)) throw new Error('state must be open|ready|waiting|due|kept');
          store.setPromiseState(Number(r[1]), b.state as PromiseItem['state']);
        }
        return done(json({ ok: true }));
      }

      // ----- needs -----
      if (p === '/api/needs' && write) {
        const b = await body<any>(req);
        const answers = Array.isArray(b.answers) ? [...new Set(b.answers.map((a: unknown) => str(a, 'answer', 60).trim()))].slice(0, 4) as string[] : [];
        if (!answers.length) throw new Error('answers must list 1-4 choices');
        // 'Permission' is reserved for blocked panes ShiftBoss detects itself.
        const kinds = ['Decision', 'Production write', 'Live customers', 'Money', 'Access'];
        if (b.kind !== undefined && !kinds.includes(b.kind)) throw new Error('kind must be one of: ' + kinds.join(', '));
        const n = store.addNeed({ kind: b.kind ?? 'Decision', source: optStr(b.source, 200), title: str(b.title, 'title', 300), body: optStr(b.body, 2000),
          code: optStr(b.code, 2000), answers, session: optStr(b.session, 100) ?? null, taskId: optStr(b.taskId, 20) ?? null });
        engine.pushFeed(n.session ?? 'shiftboss', 'asked you: ' + n.title);
        return done(json(n, 201));
      }
      r = m(/^\/api\/needs\/(\d+)\/answer$/);
      if (r && write) {
        if (actorOf(req) !== 'owner') return ownerOnly('This');
        const b = await body<any>(req);
        const n = store.listNeeds().find((x) => x.id === Number(r![1]));
        if (!n) return fail('No item ' + r[1], 404);
        if (n.answer) return fail('Already answered: ' + n.answer, 409);
        const option = b.option === undefined || b.option === null ? undefined : Number(b.option);
        if (option !== undefined && (!Number.isInteger(option) || option < 1 || option > 9)) throw new Error('option must be a number from 1 to 9');
        const text = typeof b.text === 'string' ? b.text.slice(0, 2000) : undefined;
        // Claude's question form: one answer per question ({question, options, text?}).
        const answers = b.answers === undefined || b.answers === null ? undefined : readFormAnswers(b.answers);
        if (answers === null) throw new Error('answers must be a list of {question, options, text?}, one per question');
        // A prompt of a blocked pane takes only the owner's own click in this dashboard. Never a session acting for the
        // owner (CLI --as-owner, MCP), whatever the delegate setting says.
        if (n.auto && (req.headers.get('x-shiftboss-by') || (typeof b.by === 'string' && b.by.trim())) && (option !== undefined || answers || n.prompt?.choices.some((c) => c.label === b.answer)))
          return fail('A prompt in the terminal is answered only by you: in the ShiftBoss dashboard, or in the terminal. A session cannot answer it.', 403);
        const answer = option !== undefined || answers ? (typeof b.answer === 'string' ? b.answer.slice(0, 300) : '') : str(b.answer, 'answer', 300);
        const out = await engine.answerNeed(n.id, answer, 'you', { option, text, ...(answers ? { answers } : {}) });
        if ('focused' in out) return json({ ok: true, focused: true });
        if ('typed' in out) return done(json(out));
        return done(json({ ...out, undoMs: UNDO_MS }));
      }
      r = m(/^\/api\/needs\/(\d+)\/undo$/);
      if (r && write) {
        if (actorOf(req) !== 'owner') return ownerOnly('This');
        // If the engine is typing this answer into the pane right now, let it finish first: the undo then
        // sees it as sent and tells the session to disregard it, instead of racing the send.
        await engine.sendingAnswers.get(Number(r[1]));
        const { was } = store.undoAnswer(Number(r[1]));
        if (was.sentAt) {
          const s = was.session ? engine.sessions.find((x) => x.name === was.session) : null;
          if (s) await engine.terminal.prompt(s.paneId, `${engine.cfg.ownerName} took back the answer "${was.answer}" to "${was.title}". Do not act on it; wait for a new answer.`);
        }
        if (was.taskId) store.addEvent(was.taskId, 'ShiftBoss', 'you', `Took back the answer "${was.answer}"`);
        engine.pushFeed('you', `took back: ${was.title}`);
        return done(json({ ok: true, wasSent: !!was.sentAt }));
      }

      // ----- audit, intake, decisions -----
      if (p === '/api/audit' && req.method === 'GET') return json(store.listAudit());
      if (p === '/api/audit' && write) {
        const b = await body<any>(req);
        store.addAudit({ where: ['Slack', 'Jira', 'GitHub', 'Email'].includes(b.where) ? b.where : 'Slack', channel: optStr(b.channel, 200) ?? '', text: str(b.text, 'text', 4000), by: optStr(b.by, 100) ?? '', approval: optStr(b.approval, 100) ?? '', note: optStr(b.note, 500) });
        return done(json({ ok: true }, 201));
      }
      r = m(/^\/api\/audit\/(\d+)\/correct$/);
      if (r && write) { const b = await body<any>(req); store.markCorrected(Number(r[1]), str(b.note, 'note', 500)); return done(json({ ok: true })); }
      if (p === '/api/intake/pause' && write) {
        const b = await body<any>(req);
        const st = store.pauseIntake(optStr(b.until, 40) ?? null);
        engine.pushFeed('you', st.resumeAt ? 'paused intake until ' + st.resumeAt : 'paused intake');
        return done(json(st));
      }
      if (p === '/api/intake/resume' && write) {
        const b = await body<any>(req);
        const st = store.resumeIntake(b.catchUp !== false);
        engine.pushFeed('you', b.catchUp !== false ? 'resumed intake and asked it to catch up' : 'resumed intake from now');
        return done(json(st));
      }
      if (p === '/api/sessions/spawn' && write) {
        // Quick action: a new terminal tab running Claude Code, optionally with a first prompt.
        const b = await body<any>(req);
        const name = str(b.name, 'name', 40).trim();
        if (!NAME_RE.test(name)) return json({ error: 'Name: ' + NAME_RULE + '.' }, 400);
        if (engine.snapshot().sessions.some((x) => x.name === name)) return json({ error: `A session named ${name} is already running.` }, 409);
        const cwd = str(b.cwd, 'cwd', 400).trim();
        if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return json({ error: 'That folder does not exist.' }, 400);
        const model = optStr(b.model, 20);
        if (model && !['sonnet', 'opus', 'haiku', 'fable'].includes(model)) return json({ error: 'Unknown model.' }, 400);
        const first = optStr(b.prompt, 8000)?.trim();
        // herdr waits for Claude to be ready (several seconds); answer now and report the result in the feed.
        // A folder Claude has not seen before asks "trust this folder?": ShiftBoss never answers it (see spawnOne).
        const spec = { name, cwd, model: model ?? null, prompt: first ?? null };
        const g = await engine.act('spawn', { spec }, { actor: actorOf(req), by: byOf(req, b), summary: `start a new session ${name} in ${cwd}`, detail: first ?? '' });
        if (g.status === 'done') engine.pushFeed('you', `starting session ${name}`);
        return done(gated(g, () => json({ ok: true, name }, 202)));
      }
      if (p === '/api/herdr/tidy' && write) {
        // Regroup running sessions into shared tabs (Settings → Sessions per tab). herdr moves live panes: nothing restarts.
        const b = await body<any>(req);
        const perTab = b.perTab === undefined ? undefined : Number(b.perTab);
        if (perTab !== undefined && ![1, 2, 3, 4].includes(perTab)) return json({ error: 'perTab must be 1, 2, 3 or 4' }, 400);
        const g = await engine.act('tidy', perTab ? { perTab } : {}, { actor: actorOf(req), by: byOf(req, b), summary: `regroup terminal tabs so ${perTab ?? 'the set number of'} sessions share each` });
        return done(gated(g, (res) => json(res ?? { ok: true })));
      }
      if (p === '/api/terminal/shell' && write) {
        // A plain terminal (the full-screen view's new tab, split and new workspace): the owner's own shell, nothing typed.
        if (actorOf(req) !== 'owner') return ownerOnly('Opening a terminal');
        const b = await body<any>(req);
        const cwdIn = optStr(b.cwd, 400)?.trim();
        const cwd = cwdIn && existsSync(cwdIn) && statSync(cwdIn).isDirectory() ? cwdIn : homedir();
        const tab = optStr(b.tab, 40)?.trim() || undefined;
        // Where it goes: a tab (a split), a workspace (a new tab in it), a new workspace; with none of them the
        // workspace whose folder is `cwd`, made when there is none.
        const workspace = optStr(b.workspace, 40)?.trim() || undefined;
        const newWorkspace = b.newWorkspace === true;
        // A named terminal (stage 4): its own host, started here when it is not running.
        const term = terminalFor(b.terminal);
        if (!term.spawnShell) return json({ error: "Plain terminals need ShiftBoss's own terminal, and this computer is set to another one." }, 400);
        // The size the view will show it at, so the shell starts at that size and is not resized while it starts.
        const dim = (v: unknown, lo: number, hi: number) => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : undefined);
        const cols = dim(b.cols, 20, 500), rows = dim(b.rows, 5, 200);
        const size = cols && rows ? { cols, rows } : {};
        try { return done(json(await term.spawnShell({ label: optStr(b.name, 200) ?? '', cwd, tab, workspace, newWorkspace, ...size }))); }
        catch (e) { return json({ error: (e as Error).message.slice(0, 300) }, 502); }
      }
      if (p === '/api/schema' && req.method === 'GET') return json(API_SCHEMA);
      if (p === '/api/version' && req.method === 'GET') return json({ version: pkg.version, supervised: process.env.SHIFTBOSS_SUPERVISED === '1' });
      // ----- scripting the built-in terminal's layout: the owner's, like a plain terminal -----
      if (p === '/api/terminal/layout' && req.method === 'GET') {
        const t = terminalFor(url.searchParams.get('terminal'));
        if (!t.layoutList) return fail("This needs ShiftBoss's own terminal, and this computer is set to another one.", 400);
        return json(await t.layoutList());
      }
      {
        const lm = p.match(/^\/api\/terminal\/(workspaces|tabs|panes)(?:\/([wtp]\d{1,6}))?(?:\/(rename|close|move|split|focus|read|zoom|resize|swap|clear|neighbour|process|layout))?$/);
        if (lm) return done(await layoutRoute(lm[1] as 'workspaces' | 'tabs' | 'panes', lm[2] ?? null, lm[3] ?? null, req, url));
      }
      if (p === '/api/git/status' && req.method === 'GET') return json({ folders: await engine.gitWatch.ask(url.searchParams.getAll('folder')) });
      if (p === '/api/terminals' && req.method === 'GET') return json(listNamed(engine.cfg.dataDir));
      {
        const wm = p.match(/^\/api\/worktrees(?:\/(open|remove))?$/);
        if (wm) return done(await worktreeRoute(wm[1] ?? null, req, url));
      }
      if (p === '/api/terminal/restore' && write) {
        // The full-screen view opening on a stopped terminal: bring the tabs of last time back (and resume their
        // sessions) before it opens a shell of its own. Answers how many panes come back; 0 when there is nothing
        // to bring back, the terminal already runs, or restoring is turned off.
        if (actorOf(req) !== 'owner') return ownerOnly('Bringing the terminal back');
        const rb: any = await body<any>(req).catch(() => ({}));
        try { return done(json({ panes: (await terminalFor(rb?.terminal).restore?.()) ?? 0 })); }
        catch (e) { return json({ error: (e as Error).message.slice(0, 300) }, 502); }
      }
      // ----- updating the terminal itself (server/hostupdate.ts) -----
      if (p === '/api/terminal/update' && req.method === 'GET') return json(engine.terminalUpdateStatus() ?? { state: 'none', note: 'Not checked yet', target: 0, checkedAt: null, terminals: [] });
      if (p === '/api/terminal/update' && write) {
        // `now`: hand over now when nothing would be cut off (never through a busy session); else look and say.
        if (actorOf(req) !== 'owner') return ownerOnly('Updating the terminal');
        if (!engine.terminalUpdater) return fail('The terminal is not updated here', 404);
        const b = await body<any>(req).catch(() => ({}));
        const st = await engine.terminalUpdater.check({ apply: b?.now === true });
        engine.emit();
        return done(json(st));
      }
      // ----- moving sessions off herdr into the built-in terminal (server/move.ts) -----
      if (p === '/api/terminal/move' && req.method === 'GET') return json({ plan: engine.movePlan(), herdr: engine.herdrState() });
      if (p === '/api/terminal/move' && write) {
        // Idle herdr sessions move one at a time (claude --resume, same session id, name and tasks); busy ones wait.
        const b = await body<any>(req);
        const names: string[] | null = b.all === true ? null : Array.isArray(b.sessions) ? [...new Set<string>(b.sessions.filter((x: unknown) => typeof x === 'string' && x.trim()).map((x: string) => x.trim()))] : [];
        if (names && !names.length) return json({ error: 'Name at least one session, or pass all: true.' }, 400);
        if (names && names.length > 50) return json({ error: 'At most 50 sessions at once.' }, 400);
        const plan = engine.movePlan();
        // follow: the ones that are busy now come over by themselves once free (Settings → autoMoveFromHerdr), unless
        // the owner already chose a value there, 0 (never) included.
        if (b.follow === true && b.dryRun !== true && actorOf(req) === 'owner' && store.settings().autoMoveFromHerdr === undefined) store.saveSettings(mergeSettings(store.settings(), { autoMoveFromHerdr: FOLLOW_IDLE_MIN }));
        if (b.dryRun === true) return json({ dryRun: true, plan: names ? plan.filter((r) => names.includes(r.name)) : plan, unknown: names ? names.filter((n) => !plan.some((r) => r.name === n)) : [], herdr: engine.herdrState() });
        const g = await engine.act('move', { names }, { actor: actorOf(req), by: byOf(req, b), summary: names ? `move ${names.join(', ')} into ShiftBoss's terminal` : "move every idle herdr session into ShiftBoss's terminal" });
        return done(gated(g, (res) => json({ results: res.results, herdr: engine.herdrState() })));
      }
      if (p === '/api/sessions/spawn-many' && write) {
        // Start up to SPAWN_MANY_CAP sessions, one after another. Every row is checked like a single
        // spawn before any starts, so a typo never leaves half a batch running.
        const b = await body<any>(req);
        const specs = checkSpawnMany(b.sessions, engine.sessions.map((x) => x.name));
        const g = await engine.act('spawn-many', { specs }, { actor: actorOf(req), by: byOf(req, b), summary: `start ${specs.length} new sessions: ${specs.map((x) => x.name).join(', ')}` });
        return done(gated(g, () => json({ ok: true, names: specs.map((x) => x.name) }, 202)));
      }
      if (p === '/api/sessions/replace' && write) {
        const b = await body<any>(req);
        const names: string[] = Array.isArray(b.sessions) ? [...new Set<string>(b.sessions.filter((x: unknown) => typeof x === 'string' && x.trim()).map((x: string) => x.trim()))] : [];
        if (!names.length) return json({ error: 'Pick at least one session.' }, 400);
        if (names.length > SPAWN_MANY_CAP) return json({ error: `At most ${SPAWN_MANY_CAP} sessions at once.` }, 400);
        for (const n of names) if (!engine.sessions.some((x) => x.name === n)) return json({ error: n + ' is not running in the terminal' }, 400);
        const g = await engine.act('replace', { names }, { actor: actorOf(req), by: byOf(req, b), summary: `replace ${names.join(', ')} with fresh sessions through a handoff` });
        return done(gated(g, (res) => {
          const results = res.results as { id?: number; error?: string }[];
          return results.some((x) => x.id) ? json({ results }, 202) : json({ error: results.map((x) => x.error).join('; '), results }, 400);
        }));
      }
      r = m(/^\/api\/replacements\/(\d+)\/hold$/);
      if (r && write) {
        const b = await body<any>(req);
        const until = b.until === null || b.until === '' || b.until === undefined ? null : new Date(String(b.until));
        if (until && Number.isNaN(until.getTime())) throw new Error('until must be a date and time');
        store.holdReplacement(Number(r[1]), until ? until.toISOString() : null);
        const rep = store.getReplacement(Number(r[1]))!;
        engine.pushFeed(req.headers.get('x-shiftboss-by') || (actorOf(req) === 'owner' ? 'you' : 'a session'),
          until ? `keeps ${rep.oldName} open until ${clockTime(until)}` : `lets ${rep.oldName} close on the normal rule`);
        return done(json(rep));
      }
      r = m(/^\/api\/replacements\/(\d+)\/dismiss$/);
      if (r && write) { store.dismissReplacement(Number(r[1])); return done(json({ ok: true })); }
      // ----- the optional Slack bot (server/slack.ts); the token never leaves this machine's database -----
      if (p === '/api/slack' && req.method === 'GET') return json({ status: engine.slack.status(), settings: store.settings().slack });
      if (p === '/api/slack/manifest' && req.method === 'GET') return new Response(readFileSync(join(import.meta.dir, '..', 'slack', 'manifest.json'), 'utf8'), { headers: { 'content-type': 'application/json' } });
      if (p === '/api/slack/connect' && write) {
        if (actorOf(req) !== 'owner') return ownerOnly('Connecting the Slack bot');
        const b = await body<any>(req);
        const who = await engine.slack.connect(str(b.token, 'token', 300));
        engine.pushFeed('you', `connected the ShiftBoss bot to Slack (${who.team})`);
        return done(json({ ok: true, ...who }));
      }
      if (p === '/api/slack/disconnect' && write) {
        if (actorOf(req) !== 'owner') return ownerOnly('Disconnecting the Slack bot');
        engine.slack.disconnect();
        engine.pushFeed('you', 'disconnected the Slack bot');
        return done(json({ ok: true }));
      }
      if (p === '/api/slack/test' && write) {
        const b = await body<any>(req);
        if (b.dest !== 'dm' && b.dest !== 'channel') throw new Error('dest must be dm or channel');
        await engine.slack.test(b.dest);
        return done(json({ ok: true }));
      }
      if (p === '/api/slack/channels' && req.method === 'GET') {
        const api = engine.slack.api();
        if (!api) return fail('Connect the bot first', 409);
        return json(await api.channels());
      }
      if (p === '/api/slack/me' && write) {
        const api = engine.slack.api();
        if (!api) return fail('Connect the bot first', 409);
        const b = await body<any>(req);
        const u = (await api.lookupByEmail(str(b.email, 'email', 200))).user;
        return json({ id: u.id, label: u.real_name || u.name });
      }
      // ----- Needs attention: dismiss with a note, until it changes -----
      if (p === '/api/dismiss' && write) {
        const b = await body<any>(req);
        const key = str(b.key, 'key', 200), what = str(b.what, 'what', 300), note = optStr(b.note, 1000) ?? '';
        const by = req.headers.get('x-shiftboss-by') || (actorOf(req) === 'owner' ? 'you' : 'a session');
        store.dismiss({ key, what, note, by });
        engine.pushFeed(by, `dismissed "${what}"` + (note ? ': ' + note : ''));
        return done(json({ ok: true }));
      }
      r = m(/^\/api\/dismiss\/(.+)$/);
      if (r && req.method === 'DELETE') { store.undismiss(decodeURIComponent(r[1])); return done(json({ ok: true })); }
      r = m(/^\/api\/replacements\/(\d+)\/cancel$/);
      if (r && write) { engine.cancelReplacement(Number(r[1])); return done(json({ ok: true })); }
      // ----- approvals and mode (server/gate.ts) -----
      r = m(/^\/api\/actions\/(\d+)\/(approve|reject)$/);
      if (r && write) {
        if (actorOf(req) !== 'owner') return ownerOnly('Approving or rejecting');
        if (r[2] === 'reject') { engine.rejectAction(Number(r[1])); return done(json({ ok: true })); }
        return done(json({ ok: true, result: await engine.approveAction(Number(r[1])) }));
      }
      if (p === '/api/actions/decide-all' && write) {
        if (actorOf(req) !== 'owner') return ownerOnly('Approving or rejecting');
        const b = await body<any>(req);
        const ids = store.listActions().filter((a) => a.state === 'waiting').map((a) => a.id);
        let ok = 0; const failed: string[] = [];
        for (const id of ids) {
          try { if (b.approve) await engine.approveAction(id); else engine.rejectAction(id); ok++; } catch (e) { failed.push((e as Error).message.slice(0, 120)); }
        }
        return done(json({ ok, failed }));
      }
      if (p === '/api/mode' && write) {
        // Switching modes. Leaving Dry run, what it recorded is either reviewed (it becomes approvals) or dropped.
        if (actorOf(req) !== 'owner') return ownerOnly('The mode');
        const b = await body<any>(req);
        if (!isMode(b.mode)) return fail('mode must be dry, ask, safe or auto');
        const was = store.settings().mode ?? 'auto';
        store.saveSettings(mergeSettings(store.settings(), { mode: b.mode }));
        const settled = was === 'dry' && b.mode !== 'dry' ? store.settleDryActions(b.dryRun === 'review') : 0;
        engine.pushFeed('you', `switched to ${MODE_LABEL[b.mode as Mode]}` + (settled ? `; ${settled} dry-run action${settled === 1 ? '' : 's'} ${b.dryRun === 'review' ? 'moved to Needs you' : 'dropped'}` : ''));
        return done(json({ mode: b.mode, settled }));
      }
      // ----- monitors -----
      if (p === '/api/monitors' && req.method === 'GET') {
        const ms = store.listMonitors();
        const ms2 = engine.monitorSession();
        const lead = resolveLead(engine.sessions, store.settings().leadSession ?? '');
        return json({
          monitors: ms.map((x) => ({ ...x, checks: store.monitorChecks(x.id, 200) })),
          session: ms2 ? { name: ms2.name, status: ms2.status, cwd: ms2.cwd } : null,
          sessionName: MONITOR_SESSION, leadCwd: lead?.cwd ?? null,
          startPrompt: monitorSessionPrompt(engine.cfg.ownerName, setupInfo(engine.cfg.port).repoPath),
        });
      }
      if (p === '/api/monitors' && req.method === 'POST') {
        const mon = store.addMonitor(monitorInput(await body<any>(req), store, true) as Parameters<typeof store.addMonitor>[0]);
        engine.pushFeed('you', `started watching ${mon.title} for ${mon.durationDays} day${mon.durationDays === 1 ? '' : 's'}, every ${mon.intervalHours} h`);
        return done(json(mon, 201));
      }
      r = m(/^\/api\/monitors\/(\d+)$/);
      if (r && req.method === 'GET') return json({ ...store.getMonitor(Number(r[1])), checks: store.monitorChecks(Number(r[1]), 200) });
      if (r && req.method === 'PATCH') {
        const id = Number(r[1]);
        const b = await body<any>(req);
        let mon = store.getMonitor(id);
        const edit = monitorInput(b, store, false);
        if (Object.keys(edit).length) mon = store.updateMonitor(id, edit);
        if (b.action !== undefined) {
          if (!['pause', 'resume', 'stop', 'resolve'].includes(b.action)) throw new Error('action must be pause, resume, stop or resolve');
          mon = store.setMonitorState(id, b.action);
          const note = optStr(b.note, 1000);
          if (note) { store.addMonitorNote(id, note, req.headers.get('x-shiftboss-by') || (actorOf(req) === 'owner' ? 'you' : 'a session')); mon = store.getMonitor(id); }
          if (b.action !== 'resume' && b.action !== 'resolve') engine.ownerMonitorChecks.delete(id);
          const who = req.headers.get('x-shiftboss-by') || (actorOf(req) === 'owner' ? 'you' : 'a session');
          engine.pushFeed(who, b.action === 'resolve' ? `marked ${mon.title} fixed` : `${b.action === 'pause' ? 'paused' : b.action === 'resume' ? 'resumed' : 'stopped'} the monitor for ${mon.title}`);
        }
        return done(json(mon));
      }
      r = m(/^\/api\/monitors\/(\d+)\/notes$/);
      if (r && write) {
        const b = await body<any>(req);
        const n = store.addMonitorNote(Number(r[1]), str(b.text, 'note', 1000), req.headers.get('x-shiftboss-by') || (actorOf(req) === 'owner' ? 'you' : 'a session'));
        engine.pushFeed(n.by, `noted on ${store.getMonitor(Number(r[1])).title}: ${n.text}`);
        return done(json(n, 201));
      }
      r = m(/^\/api\/monitors\/(\d+)\/notes\/(\d+)$/);
      if (r && req.method === 'DELETE') { store.deleteMonitorNote(Number(r[1]), Number(r[2])); return done(json({ ok: true })); }
      r = m(/^\/api\/monitors\/(\d+)\/check-now$/);
      if (r && write) {
        const id = Number(r[1]);
        store.getMonitor(id); // 404 for an unknown id
        const s = engine.monitorSession();
        if (!s) return fail(`No monitor session is running, so nobody can check. Start it on the Monitors page (a session named ${MONITOR_SESSION}).`, 409);
        const mon = store.checkMonitorNow(id);
        if (actorOf(req) === 'owner') engine.ownerMonitorChecks.add(id); // the owner's click: runs in every mode
        const busy = s.status !== 'idle' && s.status !== 'done';
        const queued = !!store.monitorInFlight();
        engine.pushFeed('you', `asked for a check of ${mon.title} now`);
        return done(json({ ...mon, session: s.name, waiting: s.status === 'blocked' ? `${s.name} is waiting on a prompt in the terminal; the check goes once you answer it there`
          : busy ? `${s.name} is busy; the check goes when it is idle` : queued ? 'another check is running; this one goes next' : null }));
      }
      r = m(/^\/api\/monitors\/(\d+)\/report$/);
      if (r && write) {
        const b = await body<any>(req);
        if (!['ok', 'warn', 'bad', 'error'].includes(b.verdict)) throw new Error('verdict must be ok, warn, bad or error');
        const links: string[] = Array.isArray(b.links) ? b.links.slice(0, 5).map((u: unknown) => safeUrl(u)).filter((u: string | null): u is string => !!u) : [];
        const res = store.reportMonitor(Number(r[1]), { verdict: b.verdict, summary: str(b.summary, 'summary', 500), details: optStr(b.details, 4000), links });
        engine.pushFeed('monitor', `${res.monitor.title}: ${b.verdict}, ${res.check.summary}`);
        if (res.becameAlerting) engine.pushFeed('monitor', `${res.monitor.title} is alerting`);
        if (b.verdict === 'bad' || res.becameAlerting) void engine.tellLeadAboutMonitor(res.monitor, res.check.summary, false);
        else if (res.recovered) void engine.tellLeadAboutMonitor(res.monitor, res.check.summary, true);
        return done(json(res));
      }
      // ----- self-update -----
      if (p === '/api/update' && req.method === 'GET') return json(engine.updateStatus() ?? { supported: false });
      if (p === '/api/update/check' && write) {
        if (!engine.updater) return fail('Updates are not available here', 404);
        const b = await body<any>(req).catch(() => ({}));
        const st = await engine.updater.check(b?.apply !== false);
        engine.emit();
        return done(json(st));
      }
      // ----- sessions that run outside the terminal -----
      if (p === '/api/outside-sessions' && req.method === 'GET') {
        const days = Math.min(60, Math.max(1, Number(url.searchParams.get('days')) || 14));
        return json(outsideNow(days));
      }
      if (p === '/api/sessions/bring-in' && write) {
        // Reopen sessions from plain Claude Code (CLI, TUI, desktop app) inside the terminal with `claude --resume`.
        const b = await body<any>(req);
        const rows: any[] = Array.isArray(b.sessions) ? b.sessions : [];
        if (!rows.length) throw new Error('Pick at least one session.');
        if (rows.length > SPAWN_MANY_CAP) throw new Error(`At most ${SPAWN_MANY_CAP} at once.`);
        const known = new Map(outsideNow(60).map((o) => [o.sessionId, o]));
        const specs = checkSpawnMany(rows.map((r) => {
          if (!isSessionId(r?.sessionId)) throw new Error('Each row needs a Claude session id.');
          const o = known.get(r.sessionId);
          if (!o) throw new Error(`No history found for ${r.sessionId}, or it is already running in the terminal.`);
          if (!o.cwdExists) throw new Error(`${o.suggestedName}: its folder ${o.cwd} no longer exists.`);
          return { name: typeof r.name === 'string' && r.name.trim() ? r.name : o.suggestedName, cwd: o.cwd, model: null, prompt: null };
        }), engine.takenNames()).map((spec, i) => ({ ...spec, resume: rows[i].sessionId }));
        const g = await engine.act('bring-in', { specs }, { actor: actorOf(req), by: byOf(req, b), summary: `reopen ${specs.length} session${specs.length === 1 ? '' : 's'} in the terminal: ${specs.map((x) => x.name).join(', ')}` });
        return done(gated(g, () => json({ ok: true, starting: specs.map((x) => x.name) }, 202)));
      }
      // ----- first-run onboarding -----
      if (p === '/api/onboarding' && req.method === 'GET') {
        // Everything a setup run (Claude, the CLI or the Get started screen) needs to decide the next step.
        const snap = engine.snapshot();
        const ob = store.onboarding();
        const intake = snap.sessions.find((x) => /intake/i.test(x.name));
        return json({
          setup: setupInfo(engine.cfg.port), onboarding: ob, owner: engine.cfg.ownerName, terminalOk: snap.terminalOk, terminalError: snap.terminalError,
          settings: { leadSession: snap.settings.leadSession ?? '', herdrWorkspace: snap.settings.herdrWorkspace ?? '', watchedChannels: snap.settings.watchedChannels ?? [] },
          sessions: snap.sessions.map((x) => ({ name: x.name, status: x.status, cwd: x.cwd, tasks: snap.tasks.filter((t) => t.session === x.name).length, askedAt: ob.asked[x.name] ?? null, usesTools: x.usesShiftbossTools })),
          intake: { running: intake?.name ?? null, state: snap.intakeState },
          board: { tasks: snap.tasks.length, promises: snap.promises.length },
        });
      }

      if (p === '/api/onboarding/ask' && write) {
        // Ask running sessions to put their current work on the board. Never touches their work.
        const b = await body<any>(req);
        const names: string[] = Array.isArray(b.sessions) ? b.sessions.filter((x: any) => typeof x === 'string').slice(0, 50) : [];
        if (!names.length) return json({ error: 'Pick at least one session.' }, 400);
        const g = await engine.act('onboarding-ask', { sessions: names }, { actor: actorOf(req), by: byOf(req, b), summary: `ask ${names.length} session(s) to put their work on the board: ${names.join(', ')}` });
        return done(gated(g, (res) => json(res)));
      }
      if (p === '/api/onboarding/backfill' && write) {
        const b = await body<any>(req);
        const days = Number(b.days);
        if (![1, 2, 3, 7, 14].includes(days)) return json({ error: 'days must be 1, 2, 3, 7 or 14' }, 400);
        const st = store.backfillIntake(new Date(Date.now() - days * 864e5).toISOString());
        const s = engine.snapshot().sessions.find((x) => /intake/i.test(x.name));
        // The read-back time is saved either way: the intake starts from it on its next run. A nudge now just
        // saves waiting for the loop; if the tab is at a startup or permission prompt, it waits for the owner.
        let prompted = false, waiting: string | null = null;
        if (s) {
          // The nudge is an action on a session, so it goes through the mode like any other.
          try {
            const b2 = { by: req.headers.get('x-shiftboss-by') ?? 'a session' };
            const g = await engine.act('intake-run', {}, { actor: actorOf(req), by: b2.by, summary: `ask the intake to read back ${days} day(s) now` });
            if (g.status === 'done') prompted = true; else waiting = g.status === 'dry' ? 'not asked (Dry run)' : 'waiting for your approval in Needs you';
          } catch (e) { waiting = /blocked|interactive|not ready/i.test((e as Error).message) ? 'waiting on a prompt in the terminal' : (e as Error).message.slice(0, 200); }
        }
        engine.pushFeed('you', `sent the intake back ${days} day(s)`);
        return done(json({ ...st, prompted, intake: s?.name ?? null, waiting }));
      }
      if (p === '/api/onboarding/done' && write) {
        const b = await body<any>(req);
        return done(json(store.saveOnboarding({ doneAt: b.done === false ? null : new Date().toISOString() })));
      }
      if (p === '/api/intake/run' && write) {
        // "Check now": ask the intake session for one pass right away instead of waiting for its loop.
        if (store.intakeState().paused) return json({ error: 'Intake is paused. Resume it first.' }, 409);
        const s = engine.snapshot().sessions.find((x) => /intake/i.test(x.name));
        if (!s) return json({ error: 'No intake session is running in the terminal.' }, 404);
        const b = await body<any>(req).catch(() => ({}));
        const g = await engine.act('intake-run', {}, { actor: actorOf(req), by: byOf(req, b), summary: 'ask the intake for a pass now' });
        return done(gated(g, (res) => json(res)));
      }
      if (p === '/api/intake/begin' && write) {
        const st = store.intakeBegin();
        const set = store.settings();
        return done(json({ ...st, run: !st.paused, readFrom: st.since ?? st.catchUpFrom, owner: engine.cfg.ownerName, watchedChannels: set.watchedChannels ?? [], ownerInstructions: set.instructions ?? '',
          note: st.paused ? 'Intake is paused: do nothing this run.' : st.catchUpFrom ? `Catching up: read everything since ${st.since ?? st.catchUpFrom}, oldest first, then checkpoint.` : st.since ? `Read messages newer than ${st.since}.` : 'First run: read the last 2 hours.' }));
      }
      if (p === '/api/intake/checkpoint' && write) {
        const b = await body<any>(req);
        return done(json(store.intakeCheckpoint(str(b.readUntil, 'readUntil', 40))));
      }
      if (p === '/api/intake/page' && req.method === 'GET') {
        const q = url.searchParams, iso = (v: string | null) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);
        return json(store.pageIntake({ from: iso(q.get('from')), to: iso(q.get('to')), kind: q.get('kind') ?? undefined, q: q.get('q') ?? undefined,
          direction: q.get('direction') ?? undefined, offset: Number(q.get('offset')) || 0, limit: Number(q.get('limit')) || 50 }));
      }
      if (p === '/api/intake' && write) {
        const b = await body<any>(req);
        store.addIntake({ src: str(b.src, 'src', 200), who: optStr(b.who, 100) ?? '', text: str(b.text, 'text', 2000), verdict: str(b.verdict, 'verdict', 100), taskId: optStr(b.taskId, 20) ?? null,
          url: safeUrl(b.url), direction: checkDirection(b.direction) });
        return done(json({ ok: true }, 201));
      }
      r = m(/^\/api\/intake\/(\d+)\/resolve$/);
      if (r && write) { store.resolveIntake(Number(r[1])); return done(json({ ok: true })); }
      if (p === '/api/owner-instructions' && req.method === 'GET') return json({ owner: engine.cfg.ownerName, instructions: store.settings().instructions ?? '' });
      if (p === '/api/intake/days') { const tz = Number(url.searchParams.get('tz') ?? 0); return json(store.intakeCountsByDay(14, Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 0)); }
      if (p === '/api/decisions' && write) { const b = await body<any>(req); store.addDecision(str(b.text, 'text', 500)); return done(json({ ok: true }, 201)); }

      // ----- lead chat -----
      if (p === '/api/chat' && write) {
        const b = await body<any>(req);
        const text = str(b.text, 'text', 4000).trim();
        if (!text) return fail('Write a message first', 400);
        const lead = resolveLead(engine.sessions, store.settings().leadSession ?? '');
        if (!lead) return fail('No lead session is running. Set one in Settings → Lead session.', 409);
        // ShiftBoss never answers a permission prompt: a message typed into a blocked pane could do exactly that.
        if (lead.status === 'blocked') return fail(`${lead.name} is waiting on a permission prompt: answer it in the terminal, then send again`, 409);
        // The row goes in first: the lead's transcript can show the message before herdr returns.
        const row = store.addChatOut(lead.name, text);
        let g;
        try { g = await engine.act('prompt', { session: lead.name, text: `${CHAT_MARK} ${text}` }, { actor: actorOf(req), by: byOf(req, b), summary: `chat with ${lead.name}`, detail: text.slice(0, 1000) }); }
        catch (e) { store.dropChat(row); throw e; }
        if (g.status !== 'done') { store.dropChat(row); return done(gated(g, () => json({ ok: true }))); }
        return done(json({ ok: true, lead: lead.name }, 201));
      }
      if (p === '/api/chat/clear' && write) { store.clearChat(); return done(json({ ok: true })); }

      // ----- scripting: waits and the typed event stream (server/automation.ts) -----
      if (p === '/api/events' && req.method === 'GET') {
        const types = parseEventTypes(url.searchParams.get('types'));
        if (typeof types === 'string') return fail(types);
        const keep = eventFilter(types, url.searchParams.get('session') || null);
        let off: (() => void) | null = null, timer: ReturnType<typeof setTimeout> | null = null, ping: ReturnType<typeof setInterval> | null = null;
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(ctrl) {
            const send = (o: unknown) => { try { ctrl.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch { stop(); } };
            const stop = () => { off?.(); off = null; if (timer) clearTimeout(timer); if (ping) clearInterval(ping); };
            let view: EventView | null = null;
            const look = () => {
              timer = null;
              let next: EventView;
              try { next = eventView(engine.snapshot()); } catch { return; }
              for (const e of diffEvents(view, next, new Date().toISOString())) if (keep(e)) send(e);
              view = next;
            };
            // The first line says what is there now, so a script knows where it starts from.
            const first = engine.snapshot();
            view = eventView(first);
            send({ type: 'hello', at: new Date().toISOString(), version: pkg.version, sessions: first.sessions.map((x) => ({ session: x.name, pane: x.paneId, status: x.status })), needs: first.needs.filter((n) => !n.answer).map((n) => ({ need: n.id, kind: n.kind, title: n.title, session: n.session })) });
            off = engine.onChange(() => { if (!timer) timer = setTimeout(look, 100); });
            const heard = (e: HeyEvent) => { if (keep(e)) send(e); };
            told.add(heard);
            const offChange = off;
            off = () => { offChange(); told.delete(heard); };
            ping = setInterval(() => send({ type: 'ping', at: new Date().toISOString() }), 30_000);
          },
          cancel() { off?.(); off = null; if (timer) clearTimeout(timer); if (ping) clearInterval(ping); },
        });
        return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' } });
      }
      r = m(/^\/api\/sessions\/([^/]+)\/(wait|wait-output)$/);
      if (r && req.method === 'GET') {
        const name = decodeURIComponent(r[1]);
        const q = url.searchParams;
        const tmo = parseDuration(q.get('timeout'));
        if (typeof tmo === 'string') return fail(tmo);
        // One request waits at most a minute: the CLI asks again, pinned to the same pane, for longer waits.
        const timeoutMs = Math.min(tmo ?? WAIT_CHUNK_MAX_MS, WAIT_CHUNK_MAX_MS);
        const now = engine.sessions.find((x) => x.name === name);
        const pin = q.get('pin') || now?.paneId;
        if (r[2] === 'wait') {
          const until = parseStatuses(q.get('until'));
          if (typeof until === 'string') return fail(until);
          if (!pin) return fail(name + ' is not running in the terminal runtime', 404);
          const w = await waitForStatus({ look: () => lookSession(name), subscribe: (fn) => engine.onChange(fn) }, { pin, until, timeoutMs });
          return json({ ...w, session: name, pane: pin, more: w.result === 'timeout' && (tmo === null || tmo > timeoutMs) });
        }
        // An output wait: a session by name, or any pane of ShiftBoss's terminal by its id (a plain terminal too).
        const pane = pin ?? (/^p\d+$/.test(name) ? name : null);
        if (!pane) return fail(name + ' is not running in the terminal runtime', 404);
        const match = outputMatcher({ match: q.get('match') ?? undefined, regex: q.get('regex') ?? undefined });
        if (typeof match === 'string') return fail(match);
        const lines = Math.max(1, Math.min(5000, Number(q.get('lines')) || 80));
        const screenOnly = q.get('source') === 'screen' && engine.terminal.screen;
        const read = async () => {
          if (now && lookSession(name)?.paneId !== pane) throw new Error('gone');
          return screenOnly ? engine.terminal.screen!(pane) : engine.terminal.read(pane, lines);
        };
        const w = await waitForOutput(read, match, { timeoutMs });
        return json({ ...w, session: now ? name : null, pane, more: w.result === 'timeout' && (tmo === null || tmo > timeoutMs) });
      }

      // ----- sessions -----
      r = m(/^\/api\/sessions\/([^/]+)\/(prompt|focus|interrupt|screen|meta)$/);
      if (r) {
        const name = decodeURIComponent(r[1]);
        if (r[2] === 'screen') return json({ text: await engine.terminal.read(session(name).paneId, 80) });
        if (!write) return fail('Use POST', 405);
        if (r[2] === 'prompt') {
          const b = await body<any>(req);
          session(name);
          const text = str(b.text, 'text', 8000);
          // A session prompting another: never a "!" shell command, which Claude Code runs with no permission prompt
          // (it would let one session run commands in another without the owner seeing a question).
          if (actorOf(req) !== 'owner' && promptText(text).trim().startsWith('!')) return fail('A shell command ("!") is never sent to another session. Ask it in words instead.', 403);
          // --wait: the prompt and the wait are one request, pinned to this pane (server/automation.ts).
          let waitFor: { until: string[]; timeoutMs: number | null } | null = null;
          if (b.wait !== undefined && b.wait !== null && b.wait !== false) {
            const until = parseStatuses(b.wait?.until);
            if (typeof until === 'string') return fail(until);
            const tmo = parseDuration(b.wait?.timeoutMs ?? b.wait?.timeout);
            if (typeof tmo === 'string') return fail(tmo);
            waitFor = { until, timeoutMs: tmo };
          }
          const before = lookSession(name);
          let g;
          try { g = await engine.act('prompt', { session: name, text }, { actor: actorOf(req), by: byOf(req, b), summary: `send a prompt to ${name}`, detail: text.slice(0, 1000) }); }
          catch (e) { if (e instanceof PaneBlockedError || /permission prompt/.test((e as Error).message)) return fail(`${name} is waiting on a permission prompt or a question: answer it in Needs you`, 409); throw e; }
          if (g.status !== 'done') return done(gated(g, () => json({ ok: true })));
          if (waitFor && before) {
            engine.emit();
            const chunk = Math.min(waitFor.timeoutMs ?? WAIT_CHUNK_MAX_MS, WAIT_CHUNK_MAX_MS);
            const w = await waitForStatus({ look: () => lookSession(name), subscribe: (fn) => engine.onChange(fn) },
              { pin: before.paneId, until: waitFor.until, timeoutMs: chunk, afterPrompt: { status: before.status, lastActivity: before.lastActivity } });
            return done(json({ ok: true, wait: { ...w, session: name, pane: before.paneId, more: w.result === 'timeout' && (waitFor.timeoutMs === null || waitFor.timeoutMs > chunk) } }));
          }
        }
        if (r[2] === 'focus') await engine.terminal.focus(session(name).paneId);
        // Esc on a permission prompt denies it. ShiftBoss never answers a permission prompt, so no interrupt then.
        // The last poll is checked here and herdr's live status again in Herdr.interrupt.
        if (r[2] === 'interrupt') {
          const blocked = () => fail(`${name} is waiting on a permission prompt: answer it in the terminal`, 409);
          if (session(name).status === 'blocked') return blocked();
          const b = await body<any>(req).catch(() => ({}));
          let g;
          try { g = await engine.act('interrupt', { session: name }, { actor: actorOf(req), by: byOf(req, b), summary: `stop what ${name} is doing (Esc)` }); }
          catch (e) { if (e instanceof PaneBlockedError || /permission prompt/.test((e as Error).message)) return blocked(); throw e; }
          if (g.status !== 'done') return done(gated(g, () => json({ ok: true })));
        }
        if (r[2] === 'meta') { const b = await body<any>(req); store.setMeta(name, { lane: typeof b.lane === 'string' ? b.lane.trim().slice(0, 300) : undefined, slots: b.slots === undefined ? undefined : Number(b.slots), handoffPath: b.handoffPath === undefined ? undefined : optStr(b.handoffPath, 500) ?? null }); }
        return done(json({ ok: true }));
      }

      // ----- settings, report, dispatcher -----
      if (p === '/api/settings' && req.method === 'PUT') {
        if (actorOf(req) !== 'owner') return ownerOnly('Settings');
        const cur = store.settings();
        const input: any = await body<unknown>(req);
        if (input && typeof input === 'object') { delete input.mode; if ('delegate' in input && req.headers.get('x-shiftboss-by')) delete input.delegate; }
        const next = mergeSettings(cur, input);
        if ((next.instructions ?? '') !== (cur.instructions ?? '')) { next.instructionsPrev = cur.instructions ?? ''; engine.pushFeed('you', 'changed your way of working'); }
        store.saveSettings(next);
        return done(json(next));
      }
      if (p === '/api/owner-instructions' && write) {
        // From the CLI (shiftboss instructions add/set): a session doing it because the owner asked. Logged, undoable.
        if (actorOf(req) !== 'owner') return ownerOnly('Your way of working');
        const b = await body<any>(req);
        if (b.undo && store.settings().instructionsPrev === undefined) return fail('There is no earlier version to go back to');
        const cur = store.settings();
        const old = cur.instructions ?? '';
        const text = b.add !== undefined ? (old.trim() ? old.trimEnd() + '\n' : '') + '- ' + str(b.add, 'add', 500).trim().replace(/^-\s*/, '')
          : b.set !== undefined ? String(b.set) : b.undo ? cur.instructionsPrev ?? '' : null;
        if (text === null) return fail('Pass add, set or undo');
        store.saveSettings(mergeSettings(cur, { instructions: text, instructionsPrev: old }));
        engine.pushFeed(byOf(req, b), b.undo ? 'restored the previous way of working' : 'updated your way of working');
        return done(json({ instructions: text }));
      }
      if (p === '/api/report') {
        const aud = (['plain', 'team', 'me'].includes(url.searchParams.get('aud') ?? '') ? url.searchParams.get('aud') : 'plain') as Audience;
        return json(buildReport(aud, store.listTasks(), store.listNeeds()));
      }
      if (p === '/api/ready') return json(engine.readyToDispatch());
      if (p === '/api/setup') return json(setupInfo(engine.cfg.port));
      return fail('Not found', 404);
    } catch (e) {
      return fail((e as Error).message, e instanceof NotFound ? 404 : e instanceof TerminalError ? 502 : 400);
    }
  };
}

/**
 * A monitor from a request body. `create`: title, prompt, days and hours are required. Otherwise only the
 * fields present are returned, for an edit. Links must be http(s); a task must exist.
 */
function monitorInput(b: any, store: Engine['store'], create: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (create || b.title !== undefined) out.title = str(b.title, 'title', 200);
  if (create || b.prompt !== undefined) out.prompt = str(b.prompt, 'what to check', 4000);
  if (b.links !== undefined) {
    if (typeof b.links !== 'object' || b.links === null) throw new Error('links must be { pr, ticket, dashboard }');
    const l: Record<string, string | null> = {};
    for (const k of ['pr', 'ticket', 'dashboard'] as const) if (b.links[k] !== undefined) l[k] = safeUrl(b.links[k]);
    out.links = l;
  }
  if (b.taskId !== undefined) {
    const t = optStr(b.taskId, 20) ?? null;
    if (t && (!/^T-\d+$/.test(t) || !store.getTask(t))) throw new Error('No task ' + t);
    out.taskId = t;
  }
  if (create || b.durationDays !== undefined) {
    const d = Number(b.durationDays);
    if (!(MONITOR_DAYS as readonly number[]).includes(d)) throw new Error('days must be ' + MONITOR_DAYS.join(', '));
    out.durationDays = d;
  }
  if (create || b.intervalHours !== undefined) {
    const h = Number(b.intervalHours);
    if (!(MONITOR_HOURS as readonly number[]).includes(h)) throw new Error('every must be ' + MONITOR_HOURS.join(', ') + ' hours');
    out.intervalHours = h;
  }
  if (b.informLead !== undefined) {
    if (typeof b.informLead !== 'boolean') throw new Error('informLead must be true or false');
    out.informLead = b.informLead;
  } else if (create) out.informLead = true; // new monitors tell the lead unless asked not to
  return out;
}

/** A promise's due time: an ISO date or time, stored as ISO, or nothing. */
function dueIso(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  const t = Date.parse(String(v));
  if (!Number.isFinite(t)) throw new Error('due must be a date or time, e.g. 2026-12-01 or 2026-12-01T17:00');
  return new Date(t).toISOString();
}
