// The built-in terminal's layout as MCP calls: the same requests `shiftboss workspace|tab|pane …` (cli/layout.ts) sends,
// built here as data so a test can hold the two side by side (test/parity.test.ts). Every one of these routes is the
// owner's (server/api.ts layoutRoute): the tool sends them as the owner only with owner_asked, and the server still
// refuses unless the owner allows Claude to make their decisions.

export const ARRANGE_ACTIONS = [
  'workspace_create', 'workspace_rename', 'workspace_move', 'workspace_close',
  'tab_create', 'tab_rename', 'tab_move', 'tab_close', 'tab_layout',
  'pane_split', 'pane_focus', 'pane_zoom', 'pane_resize', 'pane_swap', 'pane_neighbour', 'pane_process', 'pane_clear',
  'pane_read', 'pane_rename', 'pane_move', 'pane_close',
] as const;
export type ArrangeAction = typeof ARRANGE_ACTIONS[number];

export interface ArrangeArgs {
  id?: string; label?: string; cwd?: string; workspace?: string; tab?: string;
  direction?: 'left' | 'right' | 'up' | 'down'; amount?: number; with?: string; position?: number;
  force?: boolean; focus?: boolean; env?: Record<string, string>; zoom?: 'on' | 'off' | 'toggle';
  new_tab?: boolean; new_workspace?: boolean; lines?: number; screen?: boolean;
}

export interface ArrangeRequest { method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> }

const ID = { workspace: /^w\d{1,6}$/, tab: /^t\d{1,6}$/, pane: /^p\d{1,6}$/ };
type Noun = keyof typeof ID;

function idOf(noun: Noun, v: string | undefined): string {
  if (!v || !ID[noun].test(v)) throw new Error(`id: a ${noun} id like ${noun[0]}12 (terminal_layout lists them)`);
  return v;
}

/** The request for one action, exactly as the CLI builds it; throws on a missing or wrong argument. */
export function arrangeRequest(action: ArrangeAction, a: ArrangeArgs): ArrangeRequest {
  const [noun, verb] = action.split('_') as [Noun, string];
  const base = `/api/terminal/${noun}s`;
  const focus = a.focus === true;
  if (verb === 'create') return { method: 'POST', path: base, body: { cwd: a.cwd, label: a.label, workspace: a.workspace, env: a.env, focus } };
  const id = idOf(noun, a.id);
  const at = `${base}/${id}`;
  const dir = (required: boolean) => {
    if (a.direction === undefined && !required) return undefined;
    if (!a.direction || !['left', 'right', 'up', 'down'].includes(a.direction)) throw new Error('direction: left, right, up or down');
    return a.direction;
  };
  switch (verb) {
    case 'split': {
      const d = a.direction ?? 'right';
      if (d !== 'right' && d !== 'down') throw new Error('direction: right or down');
      return { method: 'POST', path: `${at}/split`, body: { direction: d, cwd: a.cwd, label: a.label, env: a.env, focus } };
    }
    case 'read': {
      const q = new URLSearchParams({ ...(a.lines ? { lines: String(a.lines) } : {}), ...(a.screen ? { source: 'screen' } : {}) });
      return { method: 'GET', path: `${at}/read?${q}` };
    }
    case 'focus': { const d = dir(false); return { method: 'POST', path: `${at}/focus`, body: d ? { direction: d } : {} }; }
    case 'zoom': return { method: 'POST', path: `${at}/zoom`, body: { mode: a.zoom ?? 'toggle' } };
    case 'resize': {
      if (a.amount !== undefined && !(a.amount > 0 && a.amount <= 1)) throw new Error('amount: a share of the tab, more than 0 and at most 1');
      return { method: 'POST', path: `${at}/resize`, body: { direction: dir(true), ...(a.amount !== undefined ? { amount: a.amount } : {}) } };
    }
    case 'swap': return { method: 'POST', path: `${at}/swap`, body: a.with ? { with: idOf('pane', a.with) } : { direction: dir(true) } };
    case 'neighbour': return { method: 'GET', path: `${at}/neighbour?direction=${dir(true)}` };
    case 'process': return { method: 'GET', path: `${at}/process` };
    case 'clear': return { method: 'POST', path: `${at}/clear`, body: {} };
    case 'layout': return { method: 'GET', path: `${at}/layout` };
    case 'rename': return { method: 'POST', path: `${at}/rename`, body: { label: a.label ?? '' } };
    case 'close': return { method: 'POST', path: `${at}/close`, body: { force: a.force === true } };
    case 'move':
      if (noun === 'pane') return { method: 'POST', path: `${at}/move`, body: { tab: a.tab, newTab: a.new_tab === true, newWorkspace: a.new_workspace === true, workspace: a.workspace, label: a.label } };
      if (!Number.isInteger(a.position) || a.position! < 0) throw new Error('position: 0 is first');
      return { method: 'POST', path: `${at}/move`, body: { index: a.position } };
  }
  throw new Error('unknown action ' + action);
}
