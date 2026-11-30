// Stage 5: the local API's routes that scripts use, as an OpenAPI 3.1 document (`GET /api/schema`,
// `shiftboss api schema`). Kept as code so the binary serves it without a file; test/stage5.test.ts checks that every
// path here is a route the API answers and that every route the scripting commands call (cli/layout.ts,
// cli/script.ts, cli/worktree.ts) is here. Only what a script needs: the screens' own routes are not listed.
import pkg from '../package.json';

type Obj = Record<string, unknown>;

const str = (description: string, extra: Obj = {}): Obj => ({ type: 'string', description, ...extra });
const int = (description: string, extra: Obj = {}): Obj => ({ type: 'integer', description, ...extra });
const bool = (description: string): Obj => ({ type: 'boolean', description });
const obj = (properties: Obj, required: string[] = [], description?: string): Obj => ({ type: 'object', properties, ...(required.length ? { required } : {}), ...(description ? { description } : {}) });

const SIDE = str('A side', { enum: ['left', 'right', 'up', 'down'] });
const STATUS = str('A session\'s state', { enum: ['working', 'idle', 'done', 'blocked', 'unknown'] });
const WAITED = obj({ result: str('How it ended', { enum: ['matched', 'timeout', 'gone', 'stalled'] }), status: { type: ['string', 'null'] }, waitedMs: int('How long it waited'), session: { type: ['string', 'null'] }, pane: str('The pane it is pinned to: pass it back as pin to go on waiting'), more: bool('Timed out at this request\'s minute while the wait asked for longer: ask again') }, ['result']);
const ok = (description: string, schema: Obj = { $ref: '#/components/schemas/Ok' }): Obj => ({ description, content: { 'application/json': { schema } } });
const ERRORS: Obj = {
  400: { $ref: '#/components/responses/Error' }, 403: { $ref: '#/components/responses/Error' }, 404: { $ref: '#/components/responses/Error' }, 409: { $ref: '#/components/responses/Error' },
};
const body = (schema: Obj): Obj => ({ required: true, content: { 'application/json': { schema } } });
const pathParam = (name: string, description: string, pattern?: string): Obj => ({ name, in: 'path', required: true, description, schema: { type: 'string', ...(pattern ? { pattern } : {}) } });
const query = (name: string, description: string, schema: Obj = { type: 'string' }, required = false): Obj => ({ name, in: 'query', required, description, schema });
const TERMINAL = query('terminal', 'A named terminal (`shiftboss tui --terminal <name>`); the main one when left out', { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' });
const OWNER = { 'x-owner-only': true } as Obj;

/** `op(summary, …)`: one operation; `owner` marks the owner's routes (the CLI sends X-ShiftBoss-Actor: owner from a person's shell). */
function op(summary: string, o: { params?: Obj[]; body?: Obj; res?: Obj; owner?: boolean; description?: string } = {}): Obj {
  return {
    summary, ...(o.description ? { description: o.description } : {}),
    ...(o.params?.length ? { parameters: o.params } : {}),
    ...(o.body ? { requestBody: o.body } : {}),
    responses: { 200: o.res ?? ok('Done'), ...ERRORS },
    ...(o.owner ? OWNER : {}),
  };
}

const PANE = pathParam('id', 'A pane id', '^p\\d{1,6}$');
const TAB = pathParam('id', 'A tab id', '^t\\d{1,6}$');
const WS = pathParam('id', 'A workspace id', '^w\\d{1,6}$');
const NAME = pathParam('name', 'A session\'s name');
const NEW_SHELL = obj({ cwd: str('Its folder (default: home)'), label: str('Its name'), env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment (names of letters, digits and _, never SHIFTBOSS_*)' }, focus: bool('Show it in the open view') });
const TERMINAL_UPDATE = obj({
  state: str('none, current, waiting, off, updating, updated or failed'), note: str('In plain words'), target: int('This version\'s terminal revision'),
  checkedAt: { type: ['string', 'null'] },
  terminals: { type: 'array', items: obj({ name: str('main, or a named terminal'), state: str('Its state'), revision: { type: ['integer', 'null'] }, note: str('In plain words'), blockers: { type: 'array', items: { type: 'string' } } }) },
});
const PANE_REF = obj({ pane_id: str('The new pane'), tab_id: str('Its tab'), workspace_id: str('Its workspace') }, ['pane_id', 'tab_id', 'workspace_id']);

const layoutVerb = (kind: 'workspaces' | 'tabs' | 'panes', param: Obj): Obj => ({
  [`/api/terminal/${kind}/{id}/rename`]: { post: op(`Rename a ${kind.slice(0, -1)}`, { params: [param, TERMINAL], body: body(obj({ label: str("The new name; '' goes back to the default") })), owner: true }) },
  [`/api/terminal/${kind}/{id}/close`]: { post: op(`Close a ${kind.slice(0, -1)}`, { params: [param, TERMINAL], body: body(obj({ force: bool('Also end panes that work or wait on a prompt') })), owner: true, res: ok('Closed', obj({ ok: bool('Done'), closed: int('Panes closed') })) }) },
  [`/api/terminal/${kind}/{id}/move`]: { post: op(kind === 'panes' ? 'Move a pane to a tab, a new tab or a new workspace' : `Move a ${kind.slice(0, -1)} in the order`, { params: [param, TERMINAL], body: body(kind === 'panes' ? obj({ tab: str('A tab id'), newTab: bool('Into a new tab'), newWorkspace: bool('Into a new workspace'), workspace: str('The new tab\'s workspace'), label: str('The new tab\'s name') }) : obj({ index: int('The position, 0 first') }, ['index'])), owner: true }) },
});

export const API_SCHEMA = {
  openapi: '3.1.0',
  info: {
    title: 'ShiftBoss local API (scripts)',
    version: pkg.version,
    description: 'The routes scripts use, on 127.0.0.1 only. Every request other than GET needs the header X-ShiftBoss: 1. '
      + 'Routes marked x-owner-only act as the owner: send X-ShiftBoss-Actor: owner from your own shell (a Claude Code session needs the owner\'s "Claude can make my decisions" setting and names itself with X-ShiftBoss-By). '
      + 'Errors are { "error": "…" } with a status of 400, 403, 404 or 409.',
  },
  servers: [{ url: 'http://127.0.0.1:4400', description: 'The default port; SHIFTBOSS_PORT or the config may change it' }],
  paths: {
    '/api/schema': { get: op('This document', { res: ok('The OpenAPI document', { type: 'object' }) }) },
    '/api/version': { get: op('The running version', { res: ok('The version', obj({ version: str('ShiftBoss\'s version') })) }) },
    '/api/snapshot': { get: op('Everything on the board now: sessions, tasks, needs, the feed', { res: ok('The snapshot', { $ref: '#/components/schemas/Snapshot' }) }) },
    '/api/events': {
      get: op('A stream of typed events, one JSON object a line (application/x-ndjson)', {
        params: [query('types', 'Comma-separated types or groups (session.*, need.*, task.*, worktree.*)'), query('session', 'Only this session\'s events')],
        description: 'The first line is { type: "hello", sessions, needs }; then one line per change; a { type: "ping" } every 30 s.',
        res: { description: 'The stream', content: { 'application/x-ndjson': { schema: { $ref: '#/components/schemas/Event' } } } },
      }),
    },
    '/api/sessions/spawn': { post: op('Start a Claude Code session', { body: body(obj({ name: str('Its name'), cwd: str('Its folder'), prompt: str('Its first prompt'), model: str('A model'), lane: str('Its lane') }, ['name', 'cwd'])), res: ok('Starting (202): it shows in the snapshot once it runs', obj({ ok: bool('Taken'), name: str('Its name') })) }) },
    '/api/sessions/{name}/screen': { get: op('A session\'s recent screen text', { params: [NAME], res: ok('The text', obj({ text: str('The last 80 lines') })) }) },
    '/api/sessions/{name}/prompt': {
      post: op('Type a prompt into a session', {
        params: [NAME],
        body: body(obj({ text: str('The prompt'), by: str('Who sends it'), wait: obj({ until: str('States to wait for, comma-separated'), timeoutMs: int('At most this long, at most a minute a request') }) }, ['text'])),
        description: 'Refused for a blocked session. With `wait`, the same request waits until the session shows one of the states after it took the prompt.',
        res: ok('Typed (and waited)', obj({ ok: bool('Typed'), wait: WAITED })),
      }),
    },
    '/api/sessions/{name}/interrupt': { post: op('Press Esc in a session (refused while it waits on a prompt)', { params: [NAME] }) },
    '/api/sessions/{name}/wait': {
      get: op('Wait until a session shows one of the states', {
        params: [NAME, query('until', 'States, comma-separated (default idle,done)'), query('timeout', 'At most this long (30s, 2m), at most a minute a request'), query('pin', 'The pane the wait is pinned to (from the first answer)')],
        res: ok('How it ended', WAITED),
      }),
    },
    '/api/sessions/{name}/wait-output': {
      get: op('Wait until text shows in a session\'s pane (or a pane id)', {
        params: [NAME, query('match', 'Text to find'), query('regex', 'A pattern to find'), query('lines', 'Lines read (default 200)'), query('source', '"screen" for what is on screen only'), query('timeout', 'At most this long'), query('pin', 'The pane it is pinned to')],
        res: ok('How it ended', { ...WAITED, properties: { ...(WAITED.properties as Obj), line: str('With matched: the line the text is on') } }),
      }),
    },
    '/api/tasks': { post: op('File a task', { body: body(obj({ title: str('Its title'), brief: str('What to do'), session: str('Assign it to'), direction: str('inbound or outbound') }, ['title'])), res: ok('Filed', { $ref: '#/components/schemas/Task' }) }) },
    '/api/tasks/{id}': {
      get: op('One task with its events', { params: [pathParam('id', 'A task id', '^T-\\d+$')], res: ok('The task', { $ref: '#/components/schemas/Task' }) }),
      patch: op('Change a task (stage, session, title …)', { params: [pathParam('id', 'A task id', '^T-\\d+$')], body: body(obj({ stage: int('0 inbox to 6 told'), session: str('Assign it to') })), res: ok('The task', { $ref: '#/components/schemas/Task' }) }),
    },
    '/api/needs/{id}/answer': { post: op('Answer a decision (a person\'s; an answer to a prompt in the terminal is the owner\'s own click only)', { params: [pathParam('id', 'A need id', '^\\d+$')], body: body(obj({ answer: str('One of its choices') }, ['answer'])), owner: true }) },
    '/api/terminals': { get: op('The main terminal and every named one', { res: ok('The terminals', { type: 'array', items: obj({ name: str('Its name'), main: bool('The main one'), running: bool('Its host runs'), saved: int('Panes kept') }) }) }) },
    '/api/terminal/update': {
      get: op('Is the terminal this version, and if not, what its update waits for', { res: ok('The state', TERMINAL_UPDATE) }),
      post: op('Look again; with now, update the terminal now when nothing would be cut off (never through a busy session)', { body: body(obj({ now: bool('Update now when it is safe') })), owner: true, res: ok('The state', TERMINAL_UPDATE) }),
    },
    '/api/terminal/layout': { get: op('Every workspace, tab and pane of ShiftBoss\'s terminal', { params: [TERMINAL], owner: true, res: ok('The layout', { $ref: '#/components/schemas/Layout' }) }) },
    '/api/terminal/workspaces': { post: op('A new workspace with a shell', { params: [TERMINAL], body: body(NEW_SHELL), owner: true, res: ok('Made', PANE_REF) }) },
    '/api/terminal/tabs': { post: op('A new tab with a shell', { params: [TERMINAL], body: body({ ...NEW_SHELL, properties: { ...(NEW_SHELL.properties as Obj), workspace: str('Its workspace (default: the focused one)') } }), owner: true, res: ok('Made', PANE_REF) }) },
    ...layoutVerb('workspaces', WS),
    ...layoutVerb('tabs', TAB),
    ...layoutVerb('panes', PANE),
    '/api/terminal/tabs/{id}/layout': { get: op('A tab\'s arrangement: the pane zoomed, and each pane\'s box as shares of the tab', { params: [TAB, TERMINAL], owner: true, res: ok('The arrangement', obj({ tab: str('The tab'), zoomed: { type: ['string', 'null'] }, manual: bool('Arranged by hand or by a script'), tree: { type: ['object', 'null'] }, boxes: { type: 'array', items: obj({ pane: str('A pane'), x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } }) } })) }) },
    '/api/terminal/panes/{id}/split': { post: op('Split a pane: a new shell beside or under it', { params: [PANE, TERMINAL], body: body({ ...NEW_SHELL, properties: { ...(NEW_SHELL.properties as Obj), direction: str('right (default) or down', { enum: ['right', 'down'] }) } }), owner: true, res: ok('Made', PANE_REF) }) },
    '/api/terminal/panes/{id}/focus': { post: op('Show a pane (or its neighbour on a side) in the open view', { params: [PANE, TERMINAL], body: body(obj({ direction: SIDE })), owner: true, res: ok('Shown', obj({ ok: bool('Done'), focused: { type: ['string', 'null'] } })) }) },
    '/api/terminal/panes/{id}/read': { get: op('A pane\'s text', { params: [PANE, TERMINAL, query('lines', 'How many lines (default 80, at most 5000)'), query('source', '"screen": only what is on screen')], owner: true, res: ok('The text', obj({ pane: str('The pane'), text: str('Its text') })) }) },
    '/api/terminal/panes/{id}/zoom': { post: op('Show only this pane in its tab, or not', { params: [PANE, TERMINAL], body: body(obj({ mode: str('on, off or toggle (default)', { enum: ['on', 'off', 'toggle'] }) })), owner: true, res: ok('Zoomed or not', obj({ ok: bool('Done'), zoomed: bool('It is zoomed now') })) }) },
    '/api/terminal/panes/{id}/resize': { post: op('Move a pane\'s border', { params: [PANE, TERMINAL], body: body(obj({ direction: SIDE, amount: { type: 'number', exclusiveMinimum: 0, maximum: 1, description: 'A share of the tab (default 0.05)' } }, ['direction'])), owner: true, res: ok('Moved or not', obj({ ok: bool('Done'), changed: bool('A border moved') })) }) },
    '/api/terminal/panes/{id}/swap': { post: op('Swap two panes\' places', { params: [PANE, TERMINAL], body: body(obj({ with: str('The other pane'), direction: SIDE })), owner: true, res: ok('Swapped or not', obj({ ok: bool('Done'), swapped: bool('They swapped'), with: { type: ['string', 'null'] } })) }) },
    '/api/terminal/panes/{id}/clear': { post: op('Empty a pane\'s scroll-back (the program is told nothing)', { params: [PANE, TERMINAL], owner: true, res: ok('Cleared or not', obj({ ok: bool('Done'), cleared: bool('False on a full-screen program') })) }) },
    '/api/terminal/panes/{id}/neighbour': { get: op('The pane on a side, or null', { params: [PANE, TERMINAL, query('direction', 'left, right, up or down', SIDE, true)], owner: true, res: ok('The neighbour', obj({ pane: str('The pane'), direction: SIDE, neighbour: { type: ['string', 'null'] } })) }) },
    '/api/terminal/panes/{id}/process': { get: op('What runs in a pane: its shell and the processes in front', { params: [PANE, TERMINAL], owner: true, res: ok('The processes', obj({ pane: str('The pane'), shell_pid: int('The shell'), foreground_group: { type: ['integer', 'null'] }, foreground: { type: 'array', items: obj({ pid: int('A process'), argv: { type: 'array', items: { type: 'string' } }, cwd: { type: ['string', 'null'] } }) } })) }) },
    '/api/worktrees': {
      get: op('A repository\'s git worktrees, with the workspace that has each open', { params: [query('cwd', 'A folder in the repository'), query('workspace', 'Or a workspace id'), TERMINAL], res: ok('The worktrees', obj({ repo: str('The repository'), worktrees: { type: 'array', items: { type: 'object' } } })) }),
      post: op('Make a worktree and open it as a workspace', { params: [TERMINAL], body: body(obj({ cwd: str('A folder in the repository'), workspace: str('Or a workspace id'), branch: str('Its branch (made from base when new)'), base: str('Where a new branch starts (default HEAD)'), path: str('Its folder'), label: str('The workspace\'s name'), focus: bool('Show it') })), owner: true, res: ok('Made', { type: 'object' }) }),
    },
    '/api/worktrees/open': { post: op('Open a worktree as a workspace', { params: [TERMINAL], body: body(obj({ cwd: str('A folder in the repository'), workspace: str('Or a workspace id'), branch: str('Its branch'), path: str('Its folder'), focus: bool('Show it') })), owner: true, res: ok('Opened', { type: 'object' }) }) },
    '/api/worktrees/remove': { post: op('Remove a worktree (never its branch); its workspaces close first', { params: [TERMINAL], body: body(obj({ workspace: str('A workspace id'), path: str('Or its folder'), force: bool('Also with changes not committed: they are deleted') })), owner: true, res: ok('Removed', obj({ ok: bool('Done'), path: str('The folder') })) }) },
  },
  components: {
    responses: { Error: { description: 'Refused or failed', content: { 'application/json': { schema: obj({ error: str('Why'), code: str('A short code when there is one') }, ['error']) } } } },
    schemas: {
      Ok: obj({ ok: bool('Done') }),
      Session: obj({ name: str('Its name'), paneId: str('Its pane (@<terminal>/p<n> in a named terminal)'), status: STATUS, cwd: str('Its folder'), model: { type: ['string', 'null'] }, contextPct: { type: 'number' }, lane: str('Its lane'), terminal: str('The named terminal it runs in; none for the main one'), space: { oneOf: [{ $ref: '#/components/schemas/Space' }, { type: 'null' }], description: 'The workspace of the terminal it runs in' } }, ['name', 'paneId', 'status']),
      Task: obj({ id: str('T-<n>'), title: str('Its title'), stage: int('0 inbox to 6 told'), session: { type: ['string', 'null'] } }, ['id', 'title', 'stage']),
      Need: obj({ id: int('Its id'), kind: str('Its kind'), title: str('What is asked'), session: { type: ['string', 'null'] }, answers: { type: 'array', items: { type: 'string' } }, answer: { type: ['string', 'null'] } }, ['id', 'title']),
      Snapshot: obj({ now: str('When'), sessions: { type: 'array', items: { $ref: '#/components/schemas/Session' } }, tasks: { type: 'array', items: { $ref: '#/components/schemas/Task' } }, needs: { type: 'array', items: { $ref: '#/components/schemas/Need' } } }, ['sessions', 'tasks', 'needs']),
      Layout: obj({ workspaces: { type: 'array', items: { type: 'object' } }, tabs: { type: 'array', items: { type: 'object' } }, panes: { type: 'array', items: { type: 'object' } } }, ['workspaces', 'tabs', 'panes']),
      Event: obj({
        type: str('The kind', { enum: ['hello', 'ping', 'session.started', 'session.status', 'session.ended', 'need.opened', 'need.answered', 'need.closed', 'task.created', 'task.stage', 'task.assigned', 'worktree.created', 'worktree.opened', 'worktree.removed'] }),
        at: str('When (ISO 8601)'),
      }, ['type', 'at']),
    },
  },
} as const;
