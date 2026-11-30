// The view's key bindings: every action has a binding (or none), written the way the terminal app people come from
// writes them ("prefix+c", "prefix+shift+n", "prefix+1..9" for nine at once, "ctrl+alt+n" for a key that works with
// no prefix at all), and the owner may change any of them, unbind one ("") or add commands of their own, in
// shiftboss.config.json under "tui": { "keys": { … } }. A binding the owner sets takes its key from a default
// without a word; two of the owner's on the same key, a key that is not understood, and a plain printable key with
// no prefix (it could never be typed again) are not used, and say why. Pure, unit tested (test/tui-view.test.ts).
import type { CommandName, Key } from './keys';

/** A key as a binding names it. `key` is a lowercase character, or a key's name; `range` a binding of 1 to 9. */
export interface Combo { prefix: boolean; key: string; ctrl: boolean; alt: boolean; shift: boolean; range?: boolean }

/** Every action that has a binding: its name in the config (the terminal app's own names), what it does, its group in the keys screen, its default. */
interface ActionDef { name: string; cmd: CommandName; what: string; group: 'global' | 'workspaces / tabs' | 'panes'; def: string[] }

export const ACTIONS: ActionDef[] = [
  { name: 'help', cmd: 'help', what: 'keybinds', group: 'global', def: ['prefix+?'] },
  { name: 'settings', cmd: 'settings', what: 'settings', group: 'global', def: ['prefix+s'] },
  { name: 'detach', cmd: 'leave', what: 'detach (everything keeps running)', group: 'global', def: ['prefix+q', 'prefix+d'] },
  { name: 'reload_config', cmd: 'reload', what: 'reload config', group: 'global', def: ['prefix+shift+r'] },
  { name: 'open_notification_target', cmd: 'open-toast', what: 'open notification target', group: 'global', def: ['prefix+o'] },
  { name: 'toggle_mouse', cmd: 'mouse', what: 'mouse off and on', group: 'global', def: ['prefix+shift+m'] },
  { name: 'workspace_picker', cmd: 'navigate', what: 'workspace navigation', group: 'workspaces / tabs', def: ['prefix+w'] },
  { name: 'goto', cmd: 'goto', what: 'session navigator', group: 'workspaces / tabs', def: ['prefix+g'] },
  { name: 'new_workspace', cmd: 'new-workspace', what: 'new workspace', group: 'workspaces / tabs', def: ['prefix+shift+n'] },
  { name: 'rename_workspace', cmd: 'rename-workspace', what: 'rename workspace', group: 'workspaces / tabs', def: ['prefix+shift+w'] },
  { name: 'close_workspace', cmd: 'close-workspace', what: 'close workspace', group: 'workspaces / tabs', def: ['prefix+shift+d'] },
  { name: 'previous_workspace', cmd: 'workspace-prev', what: 'previous workspace', group: 'workspaces / tabs', def: [] },
  { name: 'next_workspace', cmd: 'workspace-next', what: 'next workspace', group: 'workspaces / tabs', def: [] },
  { name: 'switch_workspace', cmd: 'goto-workspace', what: 'switch workspace 1-9', group: 'workspaces / tabs', def: [] },
  { name: 'previous_agent', cmd: 'agent-prev', what: 'previous agent', group: 'workspaces / tabs', def: [] },
  { name: 'next_agent', cmd: 'agent-next', what: 'next agent', group: 'workspaces / tabs', def: [] },
  { name: 'focus_agent', cmd: 'focus-agent', what: 'focus agent 1-9', group: 'workspaces / tabs', def: [] },
  { name: 'new_tab', cmd: 'new-tab', what: 'new tab', group: 'workspaces / tabs', def: ['prefix+c'] },
  { name: 'rename_tab', cmd: 'rename-tab', what: 'rename tab', group: 'workspaces / tabs', def: ['prefix+shift+t'] },
  { name: 'previous_tab', cmd: 'tab-prev', what: 'previous tab', group: 'workspaces / tabs', def: ['prefix+p'] },
  { name: 'next_tab', cmd: 'tab-next', what: 'next tab', group: 'workspaces / tabs', def: ['prefix+n'] },
  { name: 'move_tab_previous', cmd: 'tab-move-prev', what: 'move tab left', group: 'workspaces / tabs', def: ['prefix+<'] },
  { name: 'move_tab_next', cmd: 'tab-move-next', what: 'move tab right', group: 'workspaces / tabs', def: ['prefix+>'] },
  { name: 'switch_tab', cmd: 'goto-tab', what: 'switch tab 1-9', group: 'workspaces / tabs', def: ['prefix+1..9'] },
  { name: 'close_tab', cmd: 'close-tab', what: 'close tab', group: 'workspaces / tabs', def: ['prefix+shift+x'] },
  { name: 'split_vertical', cmd: 'split-side', what: 'split vertical', group: 'panes', def: ['prefix+v'] },
  { name: 'split_horizontal', cmd: 'split-stack', what: 'split horizontal', group: 'panes', def: ['prefix+minus'] },
  { name: 'close_pane', cmd: 'close-pane', what: 'close pane', group: 'panes', def: ['prefix+x'] },
  { name: 'rename_pane', cmd: 'rename-pane', what: 'rename pane', group: 'panes', def: ['prefix+shift+p'] },
  { name: 'edit_scrollback', cmd: 'edit-scrollback', what: 'edit scrollback', group: 'panes', def: ['prefix+e'] },
  { name: 'clear_pane', cmd: 'clear-pane', what: 'clear pane', group: 'panes', def: [] },
  { name: 'copy_mode', cmd: 'scroll', what: 'copy mode', group: 'panes', def: ['prefix+['] },
  { name: 'copy_mode_page_up', cmd: 'scroll-page', what: 'copy mode, a page up', group: 'panes', def: ['prefix+pageup'] },
  { name: 'zoom', cmd: 'zoom', what: 'zoom pane', group: 'panes', def: ['prefix+z'] },
  { name: 'resize_mode', cmd: 'resize', what: 'resize mode', group: 'panes', def: ['prefix+r'] },
  { name: 'resize_pane_left', cmd: 'resize-left', what: 'resize pane left', group: 'panes', def: [] },
  { name: 'resize_pane_down', cmd: 'resize-down', what: 'resize pane down', group: 'panes', def: [] },
  { name: 'resize_pane_up', cmd: 'resize-up', what: 'resize pane up', group: 'panes', def: [] },
  { name: 'resize_pane_right', cmd: 'resize-right', what: 'resize pane right', group: 'panes', def: [] },
  { name: 'toggle_sidebar', cmd: 'sidebar', what: 'toggle sidebar', group: 'panes', def: ['prefix+b'] },
  { name: 'focus_pane_left', cmd: 'focus-left', what: 'focus pane left', group: 'panes', def: ['prefix+h', 'prefix+left'] },
  { name: 'focus_pane_down', cmd: 'focus-down', what: 'focus pane down', group: 'panes', def: ['prefix+j', 'prefix+down'] },
  { name: 'focus_pane_up', cmd: 'focus-up', what: 'focus pane up', group: 'panes', def: ['prefix+k', 'prefix+up'] },
  { name: 'focus_pane_right', cmd: 'focus-right', what: 'focus pane right', group: 'panes', def: ['prefix+l', 'prefix+right'] },
  { name: 'swap_pane_left', cmd: 'swap-left', what: 'swap pane left', group: 'panes', def: ['prefix+shift+h'] },
  { name: 'swap_pane_down', cmd: 'swap-down', what: 'swap pane down', group: 'panes', def: ['prefix+shift+j'] },
  { name: 'swap_pane_up', cmd: 'swap-up', what: 'swap pane up', group: 'panes', def: ['prefix+shift+k'] },
  { name: 'swap_pane_right', cmd: 'swap-right', what: 'swap pane right', group: 'panes', def: ['prefix+shift+l'] },
  { name: 'cycle_pane_next', cmd: 'pane-next', what: 'cycle pane next', group: 'panes', def: ['prefix+tab'] },
  { name: 'cycle_pane_previous', cmd: 'pane-prev', what: 'cycle pane previous', group: 'panes', def: ['prefix+shift+tab'] },
  { name: 'last_pane', cmd: 'last-pane', what: 'last pane', group: 'panes', def: [] },
];

/** A command of the owner's own (`"command": [{ "key": …, "command": …, "type": … }]`). */
export interface CustomCommand { combos: Combo[]; label: string; command: string; type: 'shell' | 'pane' | 'popup'; description: string; width?: string; height?: string }

const NAMED: Record<string, string> = {
  minus: '-', plus: '+', comma: ',', period: '.', dot: '.', ampersand: '&', backtick: '`', grave: '`', space: ' ', slash: '/', backslash: '\\',
  semicolon: ';', colon: ':', quote: "'", apostrophe: "'", lbracket: '[', rbracket: ']', lt: '<', gt: '>', question: '?', bang: '!', at: '@', hash: '#',
  dollar: '$', percent: '%', caret: '^', asterisk: '*', star: '*', equals: '=', equal: '=', pipe: '|', tilde: '~', underscore: '_',
};
const KEY_NAMES = new Set(['enter', 'esc', 'tab', 'backspace', 'up', 'down', 'left', 'right', 'pageup', 'pagedown', 'home', 'end', 'delete']);
const ALIASES: Record<string, string> = { escape: 'esc', return: 'enter', pgup: 'pageup', pgdn: 'pagedown', del: 'delete', bs: 'backspace' };

/** One binding as written ("prefix+shift+n"), or why it cannot be one. */
export function parseCombo(spec: string): Combo | { error: string } {
  const s = spec.trim();
  if (!s) return { error: 'empty' };
  const parts = s.toLowerCase() === '+' ? ['+'] : s.split('+').map((p) => p.trim());
  // "prefix++" and "ctrl++": a plus at the end is the + key
  if (parts.length > 1 && parts[parts.length - 1] === '' && parts[parts.length - 2] === '') parts.splice(-2, 2, '+');
  const c: Combo = { prefix: false, key: '', ctrl: false, alt: false, shift: false };
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i], p = raw.toLowerCase();
    const last = i === parts.length - 1;
    if (!last) {
      if (p === 'prefix' && i === 0) c.prefix = true;
      else if (p === 'ctrl' || p === 'control') c.ctrl = true;
      else if (p === 'alt' || p === 'meta' || p === 'option') c.alt = true;
      else if (p === 'shift') c.shift = true;
      else if (p === 'cmd' || p === 'super') return { error: `${raw} is not a key this view can read` };
      else return { error: `${raw} is not a modifier` };
      continue;
    }
    if (p === '1..9') { c.key = '1..9'; c.range = true; continue; }
    const name = ALIASES[p] ?? p;
    if (KEY_NAMES.has(name)) c.key = name;
    else if (NAMED[name]) c.key = NAMED[name];
    else if ([...raw].length === 1) {
      // A capital is Shift with the letter.
      if (/^[A-Z]$/.test(raw)) { c.key = raw.toLowerCase(); c.shift = true; } else c.key = raw.toLowerCase();
    } else return { error: `${raw} is not a key` };
  }
  if (!c.key) return { error: 'no key' };
  return c;
}

/** How a binding is shown: "prefix+shift+n", "ctrl+alt+g", "prefix+1..9". */
export function comboLabel(c: Combo): string {
  const name = ({ '-': 'minus', '+': 'plus', ',': 'comma', ' ': 'space' } as Record<string, string>)[c.key] ?? c.key;
  return [c.prefix ? 'prefix' : '', c.ctrl ? 'ctrl' : '', c.alt ? 'alt' : '', c.shift ? 'shift' : '', name].filter(Boolean).join('+');
}

const SHIFTED_DIGITS = ')!@#$%^&*(';

/** Does a key (after the prefix, or typed with no prefix) fit a binding's key and modifiers? With a 1..9 binding, which number. */
export function matches(c: Combo, k: Key): number | null | false {
  if (!!k.ctrl !== c.ctrl || !!k.alt !== c.alt) return false;
  if (k.name !== 'char') {
    return c.key === k.name && !!k.shift === c.shift ? null : false;
  }
  const ch = k.ch ?? '';
  if (c.range) {
    const n = c.shift ? SHIFTED_DIGITS.indexOf(ch) : /^[1-9]$/.test(ch) && !k.shift ? Number(ch) : -1;
    return n >= 1 && n <= 9 ? n : false;
  }
  if (/^[a-z]$/.test(c.key)) {
    const letter = ch.toLowerCase(), shifted = !!k.shift || (ch !== letter);
    return letter === c.key && shifted === c.shift ? null : false;
  }
  if (c.shift && /^[0-9]$/.test(c.key)) return ch === SHIFTED_DIGITS[Number(c.key)] ? null : false;
  return ch === c.key ? null : false;
}

const same = (a: Combo, b: Combo) => a.prefix === b.prefix && a.key === b.key && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift;

/** A plain printable key with no prefix and no Ctrl or Alt: bound directly it could never be typed again. */
const unsafeDirect = (c: Combo) => !c.prefix && !c.ctrl && !c.alt && (c.key.length === 1 || c.range === true || c.key === 'enter' || c.key === 'tab' || c.key === 'backspace' || c.key === 'esc');

export interface Keymap {
  /** Each action's bindings, by its command. */
  bindings: Map<CommandName, Combo[]>;
  custom: CustomCommand[];
  /** What in the config was not used, and why: shown once when the view opens (and after a reload). */
  problems: string[];
}

const toList = (v: unknown): string[] | null => (typeof v === 'string' ? [v] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null);

/** The bindings: the defaults, with the owner's own (`keys`, from the config) put over them. */
export function buildKeymap(keys: unknown = undefined): Keymap {
  const problems: string[] = [];
  const user = keys && typeof keys === 'object' && !Array.isArray(keys) ? (keys as Record<string, unknown>) : {};
  if (keys !== undefined && keys !== null && (typeof keys !== 'object' || Array.isArray(keys))) problems.push('tui.keys must be an object');
  const parsed = (specs: string[], where: string): Combo[] => specs.flatMap((s) => { if (s.trim() === '') return []; const c = parseCombo(s); if ('error' in c) { problems.push(`${where}: "${s}": ${c.error}`); return []; } return [c]; });
  const mine = new Map<string, Combo[]>();
  for (const [k, v] of Object.entries(user)) {
    if (k === 'command' || k === 'prefix') continue;
    if (!ACTIONS.some((a) => a.name === k)) { problems.push(`tui.keys.${k}: not an action`); continue; }
    const list = toList(v);
    if (!list) { problems.push(`tui.keys.${k}: a key or a list of keys`); continue; }
    mine.set(k, parsed(list, `tui.keys.${k}`));
  }
  // Commands of the owner's own.
  const custom: CustomCommand[] = [];
  const cmds = user.command;
  if (cmds !== undefined) {
    if (!Array.isArray(cmds)) problems.push('tui.keys.command must be a list');
    else cmds.forEach((x, i) => {
      const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
      const list = toList(o.key), type = o.type ?? 'shell';
      if (!list || typeof o.command !== 'string' || !o.command.trim()) return problems.push(`tui.keys.command[${i}]: needs a key and a command`);
      if (type !== 'shell' && type !== 'pane' && type !== 'popup') return problems.push(`tui.keys.command[${i}]: type is shell, pane or popup`);
      const combos = parsed(list, `tui.keys.command[${i}]`);
      if (combos.length) custom.push({ combos, label: combos.map(comboLabel).join(' / '), command: o.command, type, description: typeof o.description === 'string' ? o.description : '', width: typeof o.width === 'string' || typeof o.width === 'number' ? String(o.width) : undefined, height: typeof o.height === 'string' || typeof o.height === 'number' ? String(o.height) : undefined });
    });
  }
  // A plain printable key with no prefix would never reach a pane again: not used.
  const safe = (where: string) => (c: Combo) => { if (unsafeDirect(c)) { problems.push(`${where}: "${comboLabel(c)}" needs the prefix or Ctrl or Alt`); return false; } return true; };
  for (const [k, list] of mine) mine.set(k, list.filter(safe(`tui.keys.${k}`)));
  for (const c of custom) c.combos = c.combos.filter(safe(`tui.keys.command "${c.command}"`));
  // Two of the owner's own on one key: neither is used.
  const owned: { c: Combo; who: string }[] = [...[...mine].flatMap(([k, l]) => l.map((c) => ({ c, who: k }))), ...custom.flatMap((x, i) => x.combos.map((c) => ({ c, who: `#${i}` })))];
  const clash = owned.filter((a) => owned.some((b) => b !== a && b.who !== a.who && same(a.c, b.c)));
  for (const a of clash) problems.push(`"${comboLabel(a.c)}" is bound twice (${a.who.startsWith('#') ? 'a command' : a.who}); not used`);
  const drop = (c: Combo) => !clash.some((x) => same(x.c, c));
  const bindings = new Map<CommandName, Combo[]>();
  for (const a of ACTIONS) {
    const set = mine.has(a.name) ? mine.get(a.name)!.filter(drop) : parsed(a.def, a.name).filter((c) => !owned.some((o) => same(o.c, c))); // a default gives its key up to the owner's binding
    bindings.set(a.cmd, set);
  }
  for (const c of custom) c.combos = c.combos.filter(drop);
  return { bindings, custom: custom.filter((c) => c.combos.length), problems };
}

export const DEFAULT_KEYMAP = buildKeymap();

/** What a key does after the prefix (`prefix`) or with none: an action (with its number, for 1..9), a command of the owner's (`custom`: its index), or nothing. */
export function resolve(m: Keymap, k: Key, prefix: boolean): { name: CommandName; n?: number } | { custom: number } | null {
  if (k.paste) return null;
  for (const [cmd, list] of m.bindings) for (const c of list) {
    if (c.prefix !== prefix) continue;
    const hit = matches(c, k);
    if (hit !== false) return hit === null ? { name: cmd } : { name: cmd, n: hit };
  }
  for (let i = 0; i < m.custom.length; i++) for (const c of m.custom[i].combos) if (c.prefix === prefix && matches(c, k) === null) return { custom: i };
  return null;
}

/** Is any key bound with no prefix? (Only then is typing looked at for them.) */
export const hasDirect = (m: Keymap) => [...m.bindings.values()].some((l) => l.some((c) => !c.prefix)) || m.custom.some((c) => c.combos.some((x) => !x.prefix));

/** A command's bindings, as shown ("unset" when it has none). */
export function labelOf(m: Keymap, cmd: CommandName): string {
  const l = m.bindings.get(cmd) ?? [];
  return l.length ? l.map(comboLabel).join(' / ') : 'unset';
}

/** The key after the prefix that runs a command, as the mode bar shows it ("w"), or "unset". */
export function prefixKeyLabel(m: Keymap, cmd: CommandName): string {
  const c = (m.bindings.get(cmd) ?? []).find((x) => x.prefix);
  return c ? comboLabel(c).replace(/^prefix\+/, '') : 'unset';
}

/**
 * T-102: what each state dot means, on the keys screen and in the docs (README → The terminal view). A tab's and a
 * workspace's dot is the worst of their sessions, in this order from the top.
 */
export const STATE_LEGEND: { mark: string; what: string }[] = [
  { mark: 'red ●', what: 'needs you: a permission prompt or a question on its screen now' },
  { mark: 'orange ●', what: 'lost: the view lost its connection to it' },
  { mark: 'teal ●', what: 'done: finished a turn you have not looked at' },
  { mark: 'yellow ●', what: 'working' },
  { mark: 'green ○', what: 'idle: waiting for your next message' },
  { mark: 'grey ·', what: 'no Claude Code session (plain terminals)' },
];

/** The keys screen's groups: global (the prefix first), navigation (navigate mode), workspaces / tabs, panes, and the owner's commands. */
export function helpGroups(m: Keymap, prefixLabel: string): { group: string; rows: { key: string; what: string }[] }[] {
  const of = (group: ActionDef['group']) => ACTIONS.filter((a) => a.group === group).map((a) => ({ key: labelOf(m, a.cmd), what: a.what }));
  const out = [
    { group: 'global', rows: [{ key: prefixLabel.toLowerCase(), what: 'prefix mode' }, ...of('global')] },
    { group: 'navigation', rows: [{ key: 'esc', what: 'back' }, { key: 'up / down', what: 'workspace list' }, { key: 'h / j / k / l / left / right', what: 'move focus' }, { key: 'tab / shift+tab', what: 'cycle pane' }, { key: 'enter', what: 'open workspace' }, { key: '1..9', what: 'switch workspace' }] },
    { group: 'workspaces / tabs', rows: of('workspaces / tabs') },
    { group: 'panes', rows: of('panes') },
  ];
  if (m.custom.length) out.push({ group: 'custom', rows: m.custom.map((c) => ({ key: c.label, what: c.description || 'custom command' })) });
  out.push({ group: 'state dots (sidebar and tabs)', rows: STATE_LEGEND.map((r) => ({ key: r.mark, what: r.what })) });
  return out;
}

/** The groups that keep a row whose key or words hold what was typed (case does not count); empty groups go. */
export function filterHelp(groups: ReturnType<typeof helpGroups>, query: string): ReturnType<typeof helpGroups> {
  const q = query.toLowerCase();
  if (!q) return groups;
  return groups.map((g) => ({ group: g.group, rows: g.rows.filter((r) => r.key.toLowerCase().includes(q) || r.what.toLowerCase().includes(q)) })).filter((g) => g.rows.length);
}
