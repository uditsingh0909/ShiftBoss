// What the view knows about the terminal, and the rows its sidebar shows. The host lists workspaces, their tabs
// and their panes; the sidebar has two areas: `spaces` (one row per workspace, named after its folder) and `agents`
// (one entry per Claude Code session in any workspace, with what the ShiftBoss server knows about it, and after
// them one quiet entry per session that still runs in the other terminal, saying in a few words why it is not here
// yet). A pane that does not run Claude Code is a plain terminal: it has no state and is not an agent. Pure, unit
// tested (test/tui.test.ts).
import { movingName } from '../../move';

/** What a session shows as. `blocked` is "needs you"; `stuck` is anything else wrong (a state the view does not know, a lost connection). */
export type PaneState = 'working' | 'idle' | 'done' | 'blocked' | 'stuck';

/** A pane as the terminal host lists it. `cwd_now` is the folder its shell is in now, when the host can tell. */
import { groupedOrder } from '../../worktree';

export interface HostPane { pane_id: string; tab_id: string; name: string; label: string; cwd: string; cwd_now?: string; status: string; agent?: string; cols?: number; rows?: number; attached?: number; /** The host's word: the pane the owner was last at. */ focused?: boolean }
/** A tab. `number` counts within its workspace; `label` is '' when it was not named (it then shows its number). */
export interface HostTab { tab_id: string; workspace_id: string; number: number; label: string }
/** A workspace. `label` is ready to show: the person's own name when `custom`, else the folder of its first pane. */
export interface HostWorkspace { workspace_id: string; number: number; label: string; custom?: boolean; /** The folder it is named after (a host of revision 5 or newer). */ folder?: string }

/**
 * The host's list, as the view uses it. `legacy`: the host knows no workspaces (0.3.0 and older) and shows as one.
 * `temp`: panes in a tab of their own that the view shows over a tab or in a box while a command runs (host revision
 * 12); they are in none of the other lists (not a tab, not an agent, not in Go to).
 */
export interface HostList { workspaces: HostWorkspace[]; tabs: HostTab[]; panes: HostPane[]; legacy: boolean; temp?: HostPane[] }
export const NO_LIST: HostList = { workspaces: [], tabs: [], panes: [], legacy: false };

/** The id of the one workspace an older host is shown as. */
export const LEGACY_WORKSPACE = 'w0';

/** The last part of a folder's path: what a workspace is named after. */
export function folderName(path: string | undefined | null): string {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * The host's `list` reply, checked. A host that sends no `workspaces` is shown as one workspace named after the
 * first pane's folder, holding every tab.
 */
export function readList(reply: unknown): HostList {
  const r = (reply ?? {}) as { workspaces?: unknown; tabs?: unknown; panes?: unknown };
  const panes: HostPane[] = (Array.isArray(r.panes) ? r.panes : []).filter((p: any) => p && typeof p.pane_id === 'string' && typeof p.tab_id === 'string')
    .map((p: any) => ({ ...p, name: String(p.name ?? ''), label: String(p.label ?? ''), cwd: String(p.cwd ?? ''), status: String(p.status ?? '') }));
  const rawTabs: any[] = (Array.isArray(r.tabs) ? r.tabs : []).filter((t: any) => t && typeof t.tab_id === 'string');
  const tab = (t: any, workspace: string): HostTab => ({ tab_id: t.tab_id, workspace_id: workspace, number: Number(t.number) || 0, label: String(t.label ?? '') });
  if (!Array.isArray(r.workspaces)) {
    if (!panes.length) return { workspaces: [], tabs: [], panes: [], legacy: true };
    const first = panes[0];
    return { workspaces: [{ workspace_id: LEGACY_WORKSPACE, number: 1, label: folderName(first.cwd_now || first.cwd) || 'terminal', custom: false }], tabs: rawTabs.map((t) => tab(t, LEGACY_WORKSPACE)), panes, legacy: true };
  }
  const workspaces: HostWorkspace[] = r.workspaces.filter((w: any) => w && typeof w.workspace_id === 'string')
    .map((w: any, i: number) => ({ workspace_id: w.workspace_id, number: Number(w.number) || i + 1, label: String(w.label ?? ''), custom: !!w.custom, ...(typeof w.folder === 'string' && w.folder ? { folder: w.folder } : {}) }));
  const known = new Set(workspaces.map((w) => w.workspace_id));
  const temp = new Set(rawTabs.filter((t) => t.temp === true).map((t) => t.tab_id));
  const out: HostList = { workspaces, tabs: rawTabs.filter((t) => known.has(String(t.workspace_id)) && !temp.has(t.tab_id)).map((t) => tab(t, String(t.workspace_id))), panes: panes.filter((p) => !temp.has(p.tab_id)), legacy: false };
  if (temp.size) out.temp = panes.filter((p) => temp.has(p.tab_id));
  return out;
}

/**
 * The list with a pane that was a Claude Code session a moment ago still shown as one. The host flips a pane
 * between `shell` and `claude` as Claude Code starts and ends in it, and for a second or two around a restart or a
 * resume it says `shell` for what is a session again right after: without this its entry under agents and its
 * workspace's mark would go and come back. `seen` keeps when each pane was last a session (and is updated here);
 * a pane that stays a plain terminal for longer than `holdMs` is one.
 */
export function holdAgents(list: HostList, seen: Map<string, number>, now: number, holdMs: number): HostList {
  const ids = new Set(list.panes.map((p) => p.pane_id));
  for (const id of [...seen.keys()]) if (!ids.has(id)) seen.delete(id);
  let changed = false;
  const panes = list.panes.map((p) => {
    if (p.agent === 'claude') { seen.set(p.pane_id, now); return p; }
    const at = seen.get(p.pane_id);
    if (at === undefined) return p;
    if (now - at > holdMs) { seen.delete(p.pane_id); return p; }
    changed = true;
    return { ...p, agent: 'claude' };
  });
  return changed ? { ...list, panes } : list;
}

/** What a tab shows on the tab row: its name, or its number when it was not named. */
export const tabText = (t: { label: string; number: number }) => t.label || String(t.number);
/** A workspace's name as shown. */
export const workspaceText = (w: { label: string; number: number }) => w.label || `space ${w.number}`;

/** The tabs of a workspace, in order. */
export function tabsOf(list: HostList, workspace: string | null): HostTab[] {
  return list.tabs.filter((t) => t.workspace_id === workspace).sort((a, b) => a.number - b.number);
}

/** The workspace a pane is in, through its tab. */
export function workspaceOf(list: HostList, pane: { tab_id: string } | undefined): string | null {
  return (pane && list.tabs.find((t) => t.tab_id === pane.tab_id)?.workspace_id) ?? null;
}

/** The few fields of the local API's snapshot the view reads. Everything is optional: the server may be down. */
export interface Snap {
  sessions?: { name: string; paneId?: string; status?: string; contextPct?: number; inHerdr?: boolean; /** In a named terminal: never this view's other terminal. */ terminal?: string }[];
  /** The lead session's name (Settings → Lead session, its newest replacement); absent when none runs. */
  lead?: string | null;
  /** The warn and replace lines for context (Settings → Warnings); absent: 70 and 85. */
  thresholds?: { warn: number; replace: number };
  tasks?: { id: string; session?: string | null; stage?: number }[];
  needs?: { id: number; session?: string | null; answer?: string | null; /** Filed by ShiftBoss from a prompt on the session's screen. */ auto?: boolean }[];
}

/** The word shown for a state. */
export const STATE_WORD: Record<PaneState, string> = { working: 'working', blocked: 'needs you', idle: 'idle', done: 'done', stuck: 'stuck' };

/** The host's status word as a state. A pane that has drawn nothing yet ("unknown") is idle. */
export function paneState(s: string | undefined): PaneState {
  if (s === 'working' || s === 'blocked' || s === 'done') return s;
  return s === 'idle' || s === 'unknown' || !s ? 'idle' : 'stuck';
}
export const paneName = (p: { name?: string; label?: string; pane_id: string }) => p.name || p.label || p.pane_id;
/** A pane the host did not start Claude Code in: a plain terminal (the owner's shell). It has no working or idle state. */
export const isPlain = (p: { agent?: string }) => p.agent !== 'claude';

/** ShiftBoss's own prompt items still open: each was filed from a prompt seen on that session's screen (auto). */
const openPromptItems = (snap: Snap | null) => (snap?.needs ?? []).filter((n) => n.answer == null && n.auto === true);

/**
 * A session's state: the host's, and "needs you" too when ShiftBoss's prompt item for it is still open and it is not
 * working. A plain terminal has none (null).
 * T-102: red ("needs you") means a permission prompt or Claude's own question is on its screen: the host saw it, or the
 * engine filed its item from it (closed by itself about 2 s after the prompt goes). A question a session filed for the
 * owner in ShiftBoss (ask_owner: not auto) is answered in Needs you and does not turn the session red.
 */
export function agentState(p: HostPane, snap: Snap | null, stuck = false): PaneState | null {
  if (isPlain(p)) return null;
  if (stuck) return 'stuck';
  const state = paneState(p.status);
  const asks = openPromptItems(snap).some((n) => n.session === paneName(p));
  return asks && (state === 'idle' || state === 'done') ? 'blocked' : state;
}

/**
 * Which state says most about a group of sessions, the way the terminal app people come from ranks them: one that
 * needs the owner first, then one the view lost, one that finished its turn, one that is working, an idle one.
 */
const WEIGHT: Record<PaneState, number> = { blocked: 0, stuck: 1, done: 2, working: 3, idle: 4 };
export function worst(states: (PaneState | null)[]): PaneState | null {
  let out: PaneState | null = null;
  for (const s of states) if (s && (out === null || WEIGHT[s] < WEIGHT[out])) out = s;
  return out;
}

/**
 * T-102: each tab's state for its dot in the tab row: the worst of the sessions in it (needs you over lost over done
 * over working over idle), exactly as the sidebar ranks a workspace's sessions, from the same agentState. A tab of
 * plain terminals only has none.
 */
export function tabStates(list: HostList, snap: Snap | null, stuck?: ReadonlySet<string>): Map<string, PaneState | null> {
  const out = new Map<string, PaneState | null>();
  for (const t of list.tabs) out.set(t.tab_id, worst(list.panes.filter((p) => p.tab_id === t.tab_id).map((p) => agentState(p, snap, stuck?.has(p.pane_id)))));
  return out;
}

/** A row of `spaces`: a workspace, with the state of its sessions (null when it holds only plain terminals). */
export interface SpaceRow { id: string; number: number; label: string; state: PaneState | null; current: boolean; /** Navigate mode's cursor is on it. */ selected?: boolean; /** A git worktree listed under its repository's workspace (stage 4). */ child?: true; /** Stage 6: what git says of its folder, for its second row. */ git?: GitRow }

/** Stage 6: a workspace's git row: the branch (or the short commit when detached), ahead and behind, files changed. */
export interface GitRow { branch: string | null; head: string | null; ahead: number | null; behind: number | null; changed: number; untracked: number }

/** A git row out of the server's answer (server/gitstatus.ts), checked; null when the folder is no repository. Pure. */
export function readGitRow(v: unknown): GitRow | null {
  if (!v || typeof v !== 'object') return null;
  const g = v as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < 1e7 ? x : null);
  const t = (x: unknown, max: number) => (typeof x === 'string' && x && !/[\u0000-\u001f\u007f]/.test(x) ? x.slice(0, max) : null);
  return { branch: t(g.branch, 200), head: t(g.head, 12), ahead: n(g.ahead), behind: n(g.behind), changed: n(g.changed) ?? 0, untracked: n(g.untracked) ?? 0 };
}

/**
 * The git row's pieces: the branch, then ↑ahead ↓behind when not zero, then +changed and ?untracked when not zero.
 * Pure; the caller draws the branch dim and the counts a step brighter.
 */
export function gitRowText(g: GitRow): { branch: string; counts: string } {
  const branch = g.branch ?? (g.head ? `@${g.head}` : 'no commit yet');
  const c = [g.ahead ? `↑${g.ahead}` : '', g.behind ? `↓${g.behind}` : '', g.changed ? `+${g.changed}` : '', g.untracked ? `?${g.untracked}` : ''].filter(Boolean).join(' ');
  return { branch, counts: c };
}

/** `parents`: a worktree workspace's repository workspace, by id (server/worktree.ts `worktreeParents`): listed under it. */
export function spaceRows(list: HostList, snap: Snap | null, current: string | null, stuck?: ReadonlySet<string>, parents?: Map<string, string>): SpaceRow[] {
  const rows = [...list.workspaces].sort((a, b) => a.number - b.number).map((w) => {
    const tabs = new Set(list.tabs.filter((t) => t.workspace_id === w.workspace_id).map((t) => t.tab_id));
    return { id: w.workspace_id, number: w.number, label: workspaceText(w), state: worst(list.panes.filter((p) => tabs.has(p.tab_id)).map((p) => agentState(p, snap, stuck?.has(p.pane_id)))), current: w.workspace_id === current };
  });
  return parents?.size ? groupedOrder(rows, parents) : rows;
}

/** What is known about the other terminal's sessions coming over. Nobody asks for it: the view starts it once, when it opens. */
export interface MoveView {
  /** Sessions the request is running for: while there are any, the server is bringing them over one after another. */
  moving: ReadonlySet<string>;
  /** What the server said about a session that did not come over. */
  results: ReadonlyMap<string, string>;
  /** The server's plan, in its order: null when a session can come now, else what it waits for. Null when not known. */
  plan: ReadonlyMap<string, string | null> | null;
}
export const NO_MOVES: MoveView = { moving: new Set(), results: new Map(), plan: null };

/** Text from the server, with the other runtime's name taken out: the view says "the other terminal". */
export const plainWords = (s: string) => s.replace(/\bherdr\b/gi, 'the other terminal');

/** Where a session that is not here yet runs, as its entry says it. */
export const FROM_OTHER = 'other terminal';
/** The few words for a session that is not here yet: the one being brought over, one whose turn comes, and the two usual reasons one waits. */
export const WHY = { now: 'moving now', next: 'next', working: 'working: comes when free', asking: 'waiting on a question' } as const;

/** How the entry of a session the server tried to bring and could not begins. */
export const NOT_MOVED = 'not moved: ';

/** What the server gives as the reason a session waits, in the view's few words. */
export function waitWords(wait: string): string {
  const w = wait.trim();
  if (/^working$/i.test(w)) return WHY.working;
  if (/^waiting on (a permission prompt|a question)/i.test(w)) return WHY.asking;
  if (/^being moved now$/i.test(w)) return WHY.now;
  return plainWords(w);
}

/**
 * Why each session that still runs in the other terminal is not here yet. The server brings them over one after
 * another, so exactly one is "moving now" at a time: the one whose copy is already a pane here (`arriving`), else
 * the one the server says it is moving, else, while the request runs, the first one in the plan that is free to
 * come. The others that are free say "next" (or why the server could not bring them when it tried); one that is
 * busy says what it waits for. A session the server does not plan to move, or before the plan is known, says
 * nothing more than where it is ('').
 */
export function comingWhy(names: string[], m: MoveView, arriving: ReadonlySet<string> = new Set()): Map<string, string> {
  const here = new Set(names), plan = m.plan;
  const said = (n: string) => (plan && plan.has(n) ? plan.get(n) ?? null : undefined);
  // What the server said when it tried counts only while it still holds: a session it could not bring keeps that
  // reason; one that was busy then says what the plan says now.
  const failed = (n: string) => (m.results.get(n) ?? '').startsWith(NOT_MOVED);
  const free = plan ? [...plan.keys()].filter((n) => here.has(n) && plan.get(n) === null && !failed(n)) : [];
  const now = names.find((n) => arriving.has(n))
    ?? names.find((n) => { const w = said(n); return typeof w === 'string' && waitWords(w) === WHY.now; })
    ?? (m.moving.size ? free[0] : undefined);
  const out = new Map<string, string>();
  for (const n of names) {
    const w = said(n);
    if (n === now) out.set(n, WHY.now);
    else if (typeof w === 'string' && waitWords(w) !== WHY.now) out.set(n, waitWords(w)); // what it waits for now
    else if (w !== undefined) out.set(n, failed(n) ? m.results.get(n)! : WHY.next);
    else out.set(n, m.results.get(n) ?? ''); // no plan: what the server said when it tried, if anything
  }
  return out;
}

export interface MoveResult { name: string; result: 'moved' | 'waiting' | 'failed' | string; why?: string }

/** The note when sessions arrived from the other terminal: "3 sessions came over". */
export function cameOverNote(n: number): string {
  return `${n} session${n === 1 ? '' : 's'} came over`;
}

/** What to show for the sessions that did not come over: why one waits, or why it could not. */
export function moveResultNotes(results: MoveResult[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of results) if (r.result !== 'moved') out.set(r.name, r.result === 'waiting' ? waitWords(r.why ?? 'not free yet') : NOT_MOVED + plainWords(r.why ?? 'no reason given'));
  return out;
}

/** Which of the names seen in the other terminal are now panes of this one: they came over. */
export function arrived(seen: ReadonlySet<string>, panes: HostPane[]): string[] {
  return panes.map((p) => p.name).filter((n) => !!n && seen.has(n));
}

/** Sessions the server lists that are not panes of this terminal (they still run in the other terminal). */
export function otherSessions(panes: HostPane[], snap: Snap | null): { name: string; state: PaneState }[] {
  const ids = new Set(panes.map((p) => p.pane_id)), names = new Set(panes.map((p) => p.name).filter(Boolean));
  return (snap?.sessions ?? []).filter((s) => !s.terminal && !(s.paneId && ids.has(s.paneId)) && !names.has(s.name)).map((s) => ({ name: s.name, state: paneState(s.status) }));
}

/**
 * The session a pane is the arriving copy of: while a session moves here its new pane carries a temporary name
 * (the session's name and "-moving") until the old one is closed. Null for any other pane, and for a pane called
 * that with no such session left in the other terminal.
 */
export function arrivingAs(pane: { name?: string }, others: { name: string }[]): string | null {
  const n = pane.name ?? '';
  if (!n.endsWith('-moving')) return null;
  return others.find((s) => movingName(s.name) === n)?.name ?? null;
}

/** A pane's name as shown: a session that is arriving shows under its own name, never the temporary one. */
export function shownName(p: HostPane, snap: Snap | null, panes: HostPane[]): string {
  return arrivingAs(p, otherSessions(panes, snap)) ?? paneName(p);
}

/**
 * An entry of `agents`, two lines. A session that is here: the state mark, its workspace and its tab (the tab only
 * when the workspace has more than one or the tab was named), then its name. A session that is not here yet: the
 * mark, why it is not (`why`, '' when nothing is known) and where it runs (`from`, '' for a session the server
 * knows but does not plan to bring from anywhere: one whose pane just closed), then its name; `paneId` is its copy
 * here while it is the one moving, so its entry can be clicked.
 */
export type AgentRow =
  | { kind: 'agent'; paneId: string; workspace: string; tab: string; name: string; state: PaneState; focused: boolean; /** It is the lead (a dim "lead" tag after its name). */ lead?: true; /** Context at or past the warn line: its % at the end of the second row, amber, red past the replace line (T-91). */ ctx?: { pct: number; tone: 'amber' | 'red' } }
  | { kind: 'coming'; name: string; state: PaneState; why: string; from: string; paneId?: string; focused?: boolean };

export interface AgentInput { list: HostList; snap: Snap | null; focus: string | null; /** Panes whose connection was lost. */ stuck?: ReadonlySet<string>; move?: MoveView; /** By workspace and tab, or the ones that need the owner first. */ order?: 'grouped' | 'priority' }

/**
 * Every Claude Code session in any workspace, then the sessions still in the other terminal: the one moving now
 * first, then those whose turn comes, then those that wait. A session never has two entries: the pane that is its
 * arriving copy is part of its one entry.
 */
export function agentRows(o: AgentInput): AgentRow[] {
  const ws = new Map(o.list.workspaces.map((w) => [w.workspace_id, w]));
  const tabs = new Map(o.list.tabs.map((t) => [t.tab_id, t]));
  const tabCount = new Map<string, number>();
  for (const t of o.list.tabs) tabCount.set(t.workspace_id, (tabCount.get(t.workspace_id) ?? 0) + 1);
  const others = otherSessions(o.list.panes, o.snap);
  const copies = new Map<string, HostPane>();
  const rows: (Extract<AgentRow, { kind: 'agent' }> & { key: number[] })[] = [];
  o.list.panes.forEach((p, i) => {
    const state = agentState(p, o.snap, o.stuck?.has(p.pane_id));
    if (!state) return;
    const of = arrivingAs(p, others);
    if (of) { if (!copies.has(of)) copies.set(of, p); return; }
    const t = tabs.get(p.tab_id), w = t ? ws.get(t.workspace_id) : undefined;
    const showTab = !!t && (!!t.label || (tabCount.get(t.workspace_id) ?? 0) > 1);
    const ps = sessionOf(o.snap, p);
    const lead = !!ps && !!o.snap?.lead && ps.name === o.snap.lead;
    const ctx = contextMark(sessionOf(o.snap, p)?.contextPct, o.snap?.thresholds);
    // Grouped: by workspace, its lead first (as on the Sessions page), then by tab.
    rows.push({ kind: 'agent', paneId: p.pane_id, workspace: w ? workspaceText(w) : '', tab: showTab ? tabText(t!) : '', name: paneName(p), state, focused: p.pane_id === o.focus, ...(lead ? { lead: true as const } : {}), ...(ctx ? { ctx } : {}), key: [w?.number ?? 1e9, lead ? 0 : 1, t?.number ?? 1e9, i] });
  });
  const by = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3];
  rows.sort((a, b) => (o.order === 'priority' ? WEIGHT[a.state] - WEIGHT[b.state] : 0) || by(a.key, b.key));
  const m = o.move ?? NO_MOVES;
  const why = comingWhy(others.map((s) => s.name), m, new Set(copies.keys()));
  const rank = (w: string) => (w === WHY.now ? 0 : w === WHY.next ? 1 : 2);
  const coming = others.map((s, i): AgentRow & { i: number } => {
    const copy = copies.get(s.name);
    // Where it runs is said only for a session the server plans to bring from there (or before its plan is known).
    const from = !m.plan || m.plan.has(s.name) || copy ? FROM_OTHER : '';
    return { kind: 'coming', name: s.name, state: s.state, why: why.get(s.name) ?? '', from, ...(copy ? { paneId: copy.pane_id, focused: copy.pane_id === o.focus } : {}), i };
  }).sort((a, b) => rank((a as { why: string }).why) - rank((b as { why: string }).why) || a.i - b.i);
  return [...rows.map(({ key: _key, ...r }) => r), ...coming.map(({ i: _i, ...r }) => r as AgentRow)];
}

/** A session's context when it is at or past the warn line: its % and amber, red past the replace line. */
export function contextMark(pct: number | undefined, th?: { warn: number; replace: number }): { pct: number; tone: 'amber' | 'red' } | null {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;
  const warn = th?.warn ?? 70, replace = th?.replace ?? 85;
  return pct >= replace ? { pct: Math.round(pct), tone: 'red' } : pct >= warn ? { pct: Math.round(pct), tone: 'amber' } : null;
}

/** The server's session a pane holds: by its pane id, else by its name. */
function sessionOf(snap: Snap | null, p: HostPane) {
  const all = snap?.sessions ?? [];
  return all.find((s) => s.paneId === p.pane_id && !s.terminal) ?? all.find((s) => s.name === paneName(p) && !s.terminal) ?? null;
}


