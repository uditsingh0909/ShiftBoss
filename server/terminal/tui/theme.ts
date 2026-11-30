// The TUI's colours. Blue is the accent (the current tab, the focused pane's border and name, menus); every other
// role has a token of its own, the way the terminal app people come from names them: the bar the tabs sit on, the
// sidebar's background, the row that has the focus, three steps of surface, two steps of dim text, the text and a
// subdued text, and one colour per state of a session. How they stand to each other is that app's default look:
// headings and second lines in the dimmer of the two dim texts, a name that has the focus in the full text colour
// and bold, a name without it subdued, separators in the faintest surface. The state colours are only ever a
// session's state. The view paints its own dark background and its own text colour, so it looks the same whatever
// the terminal's theme is. True colour where the terminal has it; else the 256 colours, with the dark blues kept
// blue (the nearest of the 256 to a dark navy is a grey); else, on a terminal with only the basic colours, its own
// blue. Pure, unit tested (test/tui.test.ts).
import { DEFAULT, RGB } from './grid';

export interface Theme {
  truecolor: boolean;
  /** How many colours the terminal is taken to have. */
  depth: ColourDepth;
  /** The view's own background and its text colour, under everything it draws. DEFAULT where only the terminal's own can be used. */
  bg: number; ink: number;
  /** The accent, a lighter one for names on a dark background, and text on the accent. */
  blue: number; blueHi: number; onBlue: number;
  /** The tab row and the small boxes. */
  panelBg: number;
  /** The sidebar, open or folded. */
  sidebarBg: number;
  /** The current workspace's row and the focused session's entry. */
  activeRowBg: number;
  /** A row picked with the keys. */
  selectionBg: number;
  /** What is under the mouse pointer and reacts to a click (a tab, a button, a row, a menu item). */
  hoverBg: number;
  /** A tab that is not the current one; borders of panes without the focus; separators and scroll bar tracks. */
  surface0: number; surface1: number; surfaceDim: number;
  /** Dim text: headings, second lines, numbers; and the slightly brighter one. */
  overlay0: number; overlay1: number;
  /** A name without the focus. */
  subtext0: number;
  /** A session's state: idle, working, needs you, done, and a session the view lost. */
  green: number; yellow: number; red: number; teal: number; peach: number;
  /** The resize mode's label, the keys in the keys screen. */
  mauve: number;
  /** Which look this is (THEME_NAMES, or 'shiftboss'), and whether it paints its own background and text colour under everything. */
  name: string;
  paints: boolean;
  /** The state marks as distinct symbols (× ◐ ✓ ○) instead of coloured dots (settings, indicators). */
  symbols: boolean;
}

export const HEX = {
  bg: 0x0b0f18, ink: 0xe6ebf5, blue: 0x5b9dff, blueHi: 0x8fbcff, onBlue: 0x06101f,
  panelBg: 0x0e1420, sidebarBg: 0x0b0f18, activeRowBg: 0x141c2e, selectionBg: 0x1d2942, hoverBg: 0x22304d,
  surface0: 0x1d2942, surface1: 0x2a3550, surfaceDim: 0x1b2436, overlay0: 0x6c7890, overlay1: 0x8a94a8, subtext0: 0xb3bdd2,
  green: 0x4ade80, yellow: 0xf5c542, red: 0xff5a4f, teal: 0x2dd4bf, peach: 0xfb923c, mauve: 0xc49bff,
} as const;

const CUBE = [0, 95, 135, 175, 215, 255];

/** The 256-colour index nearest to 0xrrggbb, among the 6x6x6 cube and the grey ramp (the first 16 follow the user's theme). */
export function nearest256(rgb: number): number {
  const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255;
  let best = 16, dist = Infinity;
  const tryOne = (i: number, cr: number, cg: number, cb: number) => { const d = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2; if (d < dist) { dist = d; best = i; } };
  for (let i = 0; i < 216; i++) tryOne(16 + i, CUBE[Math.floor(i / 36)], CUBE[Math.floor(i / 6) % 6], CUBE[i % 6]);
  for (let i = 0; i < 24; i++) tryOne(232 + i, 8 + 10 * i, 8 + 10 * i, 8 + 10 * i);
  return best;
}

export const supportsTruecolor = (env: Record<string, string | undefined>) => /^(truecolor|24bit)$/i.test((env.COLORTERM ?? '').trim());

export type ColourDepth = 'truecolor' | '256' | 'basic';

/**
 * How many colours to use. True colour when the terminal says so (COLORTERM), in Windows Terminal (WT_SESSION) and
 * on Windows at all (its console has had 24-bit colour since Windows 10), or when TERM names it. Only the basic
 * colours on a terminal known to have no more (the Linux console, a plain vt). The 256 colours everywhere else.
 */
export function colourDepth(env: Record<string, string | undefined>, platform: string = process.platform): ColourDepth {
  const term = (env.TERM ?? '').trim().toLowerCase();
  if (supportsTruecolor(env) || !!env.WT_SESSION || platform === 'win32' || /direct|truecolor/.test(term)) return 'truecolor';
  if (/^(linux|dumb|ansi|vt\d|cons|sun)/.test(term)) return 'basic';
  return '256';
}

/**
 * In the 256 colours the dark blues are picked by hand: the nearest colour to each is a grey, and the look is blue.
 * The focused row and a tab without the focus are the darkest navy, a picked row the next one, lines the slate.
 */
const BLUE_256: Partial<Record<keyof typeof HEX, number>> = { activeRowBg: 17, surface0: 17, selectionBg: 18, hoverBg: 18, surface1: 60, surfaceDim: 60 };

/**
 * The basic colours, for a terminal with nothing else: its own blue, bright blue for names, its own background and
 * text. No row has a background there: the name with the focus is bold.
 */
const BASIC: Omit<Theme, 'truecolor' | 'depth' | 'name' | 'paints' | 'symbols'> = {
  bg: DEFAULT, ink: DEFAULT, blue: 4, blueHi: 12, onBlue: 15,
  panelBg: DEFAULT, sidebarBg: DEFAULT, activeRowBg: DEFAULT, selectionBg: DEFAULT, hoverBg: 8,
  surface0: DEFAULT, surface1: 8, surfaceDim: 8, overlay0: 7, overlay1: 7, subtext0: DEFAULT,
  green: 2, yellow: 3, red: 1, teal: 6, peach: 5, mauve: 5,
};

const D = DEFAULT, N = (i: number) => -100 - i; // a colour of the terminal's own palette (0-15), as written below

/**
 * The 18 looks of the terminal app people come from, as its source has them (Apache-2.0; colours are data):
 * Catppuccin Mocha and Latte, the terminal's own 16 colours, Tokyo Night and Day, Dracula, Nord, Gruvbox dark and
 * light, One Dark and Light, Solarized dark and light, Kanagawa and Lotus, Rosé Pine and Dawn, Vesper. D is the
 * terminal's own colour, N(i) one of its 16.
 */
const PALETTES: Record<string, { accent: number; panelBg: number; sidebarBg: number; activeRowBg: number; selectionBg: number; surface0: number; surface1: number; surfaceDim: number; overlay0: number; overlay1: number; text: number; subtext0: number; mauve: number; green: number; yellow: number; red: number; blue: number; teal: number; peach: number }> = {
  'catppuccin': { accent: 0x89b4fa, panelBg: 0x181825, sidebarBg: D, activeRowBg: 0x1e1e2e, selectionBg: 0x313244, surface0: 0x313244, surface1: 0x45475a, surfaceDim: 0x1e1e2e, overlay0: 0x6c7086, overlay1: 0x7f849c, text: 0xcdd6f4, subtext0: 0xa6adc8, mauve: 0xcba6f7, green: 0xa6e3a1, yellow: 0xf9e2af, red: 0xf38ba8, blue: 0x89b4fa, teal: 0x94e2d5, peach: 0xfab387 },
  'catppuccin-latte': { accent: 0x1e66f5, panelBg: 0xeff1f5, sidebarBg: D, activeRowBg: 0xe6e9ef, selectionBg: 0xbdd0f5, surface0: 0xccd0da, surface1: 0xbcc0cc, surfaceDim: 0xe6e9ef, overlay0: 0x9ca0b0, overlay1: 0x8c8fa1, text: 0x4c4f69, subtext0: 0x6c6f85, mauve: 0x8839ef, green: 0x40a02b, yellow: 0xdf8e1d, red: 0xd20f39, blue: 0x1e66f5, teal: 0x179299, peach: 0xfe640b },
  'terminal': { accent: N(4), panelBg: D, sidebarBg: D, activeRowBg: N(8), selectionBg: D, surface0: D, surface1: N(8), surfaceDim: N(8), overlay0: N(7), overlay1: N(15), text: D, subtext0: N(7), mauve: N(7), green: N(2), yellow: N(3), red: N(9), blue: N(4), teal: N(6), peach: N(3) },
  'tokyo-night': { accent: 0x7aa2f7, panelBg: 0x1a1b26, sidebarBg: D, activeRowBg: 0x232636, selectionBg: 0x2d3650, surface0: 0x24283b, surface1: 0x414868, surfaceDim: 0x1a1b26, overlay0: 0x565f89, overlay1: 0x697196, text: 0xc0caf5, subtext0: 0xa9b1d6, mauve: 0xbb9af7, green: 0x9ece6a, yellow: 0xe0af68, red: 0xf7768e, blue: 0x7aa2f7, teal: 0x7dcfff, peach: 0xff9e64 },
  'tokyo-night-day': { accent: 0x2e7de9, panelBg: 0xe1e2e7, sidebarBg: D, activeRowBg: 0xd2d3da, selectionBg: 0xb6cae7, surface0: 0xc4c8da, surface1: 0xa8aecb, surfaceDim: 0xd2d3da, overlay0: 0x8990b3, overlay1: 0x68709a, text: 0x3760bf, subtext0: 0x6172b0, mauve: 0x7847bd, green: 0x587539, yellow: 0x8c6c3e, red: 0xf52a65, blue: 0x2e7de9, teal: 0x118c74, peach: 0xb15c00 },
  'dracula': { accent: 0xbd93f9, panelBg: 0x282a36, sidebarBg: D, activeRowBg: 0x373c52, selectionBg: 0x463f5d, surface0: 0x44475a, surface1: 0x6272a4, surfaceDim: 0x282a36, overlay0: 0x6272a4, overlay1: 0x828cb4, text: 0xf8f8f2, subtext0: 0xd2d2dc, mauve: 0xff79c6, green: 0x50fa7b, yellow: 0xf1fa8c, red: 0xff5555, blue: 0x8be9fd, teal: 0x8be9fd, peach: 0xffb86c },
  'nord': { accent: 0x88c0d0, panelBg: 0x2e3440, sidebarBg: D, activeRowBg: 0x434c5e, selectionBg: 0x40505d, surface0: 0x3b4252, surface1: 0x434c5e, surfaceDim: 0x2e3440, overlay0: 0x4c566a, overlay1: 0x646e82, text: 0xeceff4, subtext0: 0xd8dee9, mauve: 0xb48ead, green: 0xa3be8c, yellow: 0xebcb8b, red: 0xbf616a, blue: 0x81a1c1, teal: 0x8fbcbb, peach: 0xd08770 },
  'gruvbox': { accent: 0xd79921, panelBg: 0x282828, sidebarBg: D, activeRowBg: 0x323130, selectionBg: 0x4b3f27, surface0: 0x3c3836, surface1: 0x504945, surfaceDim: 0x282828, overlay0: 0x928374, overlay1: 0xa89984, text: 0xebdbb2, subtext0: 0xd5c4a1, mauve: 0xd3869b, green: 0xb8bb26, yellow: 0xfabd2f, red: 0xfb4934, blue: 0x83a598, teal: 0x8ec07c, peach: 0xfe8019 },
  'gruvbox-light': { accent: 0x076678, panelBg: 0xfbf1c7, sidebarBg: D, activeRowBg: 0xf2e5bc, selectionBg: 0xebdbb2, surface0: 0xebdbb2, surface1: 0xd5c4a1, surfaceDim: 0xf2e5bc, overlay0: 0x928374, overlay1: 0x7c6f64, text: 0x3c3836, subtext0: 0x504945, mauve: 0x8f3f71, green: 0x79740e, yellow: 0xb57614, red: 0x9d0006, blue: 0x076678, teal: 0x427b58, peach: 0xaf3a03 },
  'one-dark': { accent: 0x61afef, panelBg: 0x282c34, sidebarBg: D, activeRowBg: 0x313640, selectionBg: 0x334659, surface0: 0x2c313a, surface1: 0x3e4451, surfaceDim: 0x282c34, overlay0: 0x5c6370, overlay1: 0x737a87, text: 0xabb2bf, subtext0: 0x969ca8, mauve: 0xc678dd, green: 0x98c379, yellow: 0xe5c07b, red: 0xe06c75, blue: 0x61afef, teal: 0x56b6c2, peach: 0xd19a66 },
  'one-light': { accent: 0x4078f2, panelBg: 0xfafafa, sidebarBg: D, activeRowBg: 0xd8dbe2, selectionBg: 0xcddbf8, surface0: 0xf0f0f1, surface1: 0xe5e5e6, surfaceDim: 0xf5f5f6, overlay0: 0xa0a1a7, overlay1: 0x686b77, text: 0x383a42, subtext0: 0x686b77, mauve: 0xa626a4, green: 0x50a14f, yellow: 0xc18401, red: 0xe45649, blue: 0x4078f2, teal: 0x0184bc, peach: 0x986801 },
  'solarized': { accent: 0x268bd2, panelBg: 0x002b36, sidebarBg: D, activeRowBg: 0x164b57, selectionBg: 0x083e55, surface0: 0x073642, surface1: 0x586e75, surfaceDim: 0x002b36, overlay0: 0x586e75, overlay1: 0x657b83, text: 0x93a1a1, subtext0: 0x839496, mauve: 0xd33682, green: 0x859900, yellow: 0xb58900, red: 0xdc322f, blue: 0x268bd2, teal: 0x2aa198, peach: 0xcb4b16 },
  'solarized-light': { accent: 0x268bd2, panelBg: 0xfdf6e3, sidebarBg: D, activeRowBg: 0xeee8d5, selectionBg: 0xc9dcdf, surface0: 0xeee8d5, surface1: 0x93a1a1, surfaceDim: 0xeee8d5, overlay0: 0x93a1a1, overlay1: 0x586e75, text: 0x657b83, subtext0: 0x839496, mauve: 0xd33682, green: 0x859900, yellow: 0xb58900, red: 0xdc322f, blue: 0x268bd2, teal: 0x2aa198, peach: 0xcb4b16 },
  'kanagawa': { accent: 0x7e9cd8, panelBg: 0x1f1f28, sidebarBg: D, activeRowBg: 0x363646, selectionBg: 0x32384b, surface0: 0x2a2a37, surface1: 0x363646, surfaceDim: 0x1f1f28, overlay0: 0x727169, overlay1: 0x87867d, text: 0xdcd7ba, subtext0: 0xc8c3aa, mauve: 0x957fb8, green: 0x76946a, yellow: 0xc0a36e, red: 0xc34043, blue: 0x7e9cd8, teal: 0x7fb4ca, peach: 0xffa066 },
  'kanagawa-lotus': { accent: 0x4d699b, panelBg: 0xf2ecbc, sidebarBg: D, activeRowBg: 0xd5cea3, selectionBg: 0xdcd5ac, surface0: 0xdcd5ac, surface1: 0xc9cbd1, surfaceDim: 0xd5cea3, overlay0: 0xa09cac, overlay1: 0x8a8980, text: 0x545464, subtext0: 0x43436c, mauve: 0x624c83, green: 0x6f894e, yellow: 0x77713f, red: 0xc84053, blue: 0x4d699b, teal: 0x4e8ca2, peach: 0xcc6d00 },
  'rose-pine': { accent: 0xc4a7e7, panelBg: 0x191724, sidebarBg: D, activeRowBg: 0x26233a, selectionBg: 0x3b344b, surface0: 0x1f1d2e, surface1: 0x26233a, surfaceDim: 0x26233a, overlay0: 0x6e6a86, overlay1: 0x908caa, text: 0xe0def4, subtext0: 0xc8c5dc, mauve: 0xc4a7e7, green: 0x31748f, yellow: 0xf6c177, red: 0xeb6f92, blue: 0x31748f, teal: 0x9ccfd8, peach: 0xea9a97 },
  'rose-pine-dawn': { accent: 0x907aa9, panelBg: 0xfaf4ed, sidebarBg: D, activeRowBg: 0xe3d9cf, selectionBg: 0xf2e9e1, surface0: 0xf2e9e1, surface1: 0xfffaf3, surfaceDim: 0xf2e9e1, overlay0: 0x9893a5, overlay1: 0x797593, text: 0x464261, subtext0: 0x797593, mauve: 0x907aa9, green: 0x286983, yellow: 0xea9d34, red: 0xb4637a, blue: 0x286983, teal: 0x56949f, peach: 0xd7827e },
  'vesper': { accent: 0xffc799, panelBg: 0x1a1a1a, sidebarBg: D, activeRowBg: 0x101010, selectionBg: 0x232323, surface0: 0x232323, surface1: 0x282828, surfaceDim: 0x101010, overlay0: 0x5c5c5c, overlay1: 0x7e7e7e, text: 0xffffff, subtext0: 0xa0a0a0, mauve: 0xffd1a8, green: 0x99ffe4, yellow: 0xffc799, red: 0xff8080, blue: 0xb0b0b0, teal: 0x66ddcc, peach: 0xffc799 },
};

/** The looks the settings offer, in order: ShiftBoss's own first, then the 18. */
export const THEME_NAMES = ['shiftboss', ...Object.keys(PALETTES)];

/** A theme's name as written (any case, spaces or _ for -, and the other app's aliases), or null when it is none. */
export function themeName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const n = name.trim().toLowerCase().replace(/[ _]/g, '-');
  const alias: Record<string, string> = { 'catppuccin-mocha': 'catppuccin', latte: 'catppuccin-latte', light: 'catppuccin-latte', tokyonight: 'tokyo-night', 'tokyo-day': 'tokyo-night-day', 'tokyonight-day': 'tokyo-night-day', 'gruvbox-dark': 'gruvbox', onedark: 'one-dark', onelight: 'one-light', 'solarized-dark': 'solarized', lotus: 'kanagawa-lotus', rosepine: 'rose-pine', 'rosepine-dawn': 'rose-pine-dawn', dawn: 'rose-pine-dawn' };
  const c = alias[n] ?? n;
  return THEME_NAMES.includes(c) ? c : null;
}

// ---------- stage 5: the theme from the config, light and dark, and colours of the owner's own ----------

/** The colour tokens a config may set, as the terminal app people come from names them, and the field each one sets. */
export const CUSTOM_TOKENS: Record<string, (keyof Theme)[]> = {
  accent: ['blue', 'blueHi'], panel_bg: ['panelBg'], sidebar_bg: ['sidebarBg'], active_row_bg: ['activeRowBg'], selection_bg: ['selectionBg'],
  surface0: ['surface0'], surface1: ['surface1', 'hoverBg'], surface_dim: ['surfaceDim'], overlay0: ['overlay0'], overlay1: ['overlay1'],
  text: ['ink'], subtext0: ['subtext0'], mauve: ['mauve'], green: ['green'], yellow: ['yellow'], red: ['red'], teal: ['teal'], peach: ['peach'],
  blue: [], // that app's own blue is a colour of its own; ShiftBoss's blue is the accent, so it is read and not used
};

const NAMED_COLOURS: Record<string, number> = {
  black: 0, red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, purple: 5, cyan: 6, white: 7, gray: 7, grey: 7,
  darkgray: 8, darkgrey: 8, lightred: 9, lightgreen: 10, lightyellow: 11, lightblue: 12, lightmagenta: 13, lightcyan: 14,
};

/**
 * A colour as a config writes it: `#rrggbb`, `#rgb`, `rgb(r, g, b)`, one of the terminal's own 16 by name, or
 * `default` (also `reset`, `none`, `transparent`): the terminal's own. As { rgb } or { index } or 'default'; null when it is none of these.
 */
export function parseColour(v: unknown): { rgb: number } | { index: number } | 'default' | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (['reset', 'default', 'none', 'transparent'].includes(s)) return 'default';
  let m = /^#([0-9a-f]{6})$/.exec(s);
  if (m) return { rgb: parseInt(m[1], 16) };
  m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (m) return { rgb: (parseInt(m[1], 16) * 17 << 16) | (parseInt(m[2], 16) * 17 << 8) | parseInt(m[3], 16) * 17 };
  m = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(s);
  if (m && [m[1], m[2], m[3]].every((x) => Number(x) <= 255)) return { rgb: (Number(m[1]) << 16) | (Number(m[2]) << 8) | Number(m[3]) };
  return s in NAMED_COLOURS ? { index: NAMED_COLOURS[s] } : null;
}

/** The owner's colours: token to colour as written. */
export type CustomColours = Record<string, string>;

/** `tui.theme` from the config: a name, or { name, auto_switch, dark_name, light_name, custom: { …, light: {…}, dark: {…} } }. */
export interface ThemeConfig { name: string | null; autoSwitch: boolean; darkName: string | null; lightName: string | null; custom: CustomColours; customLight: CustomColours; customDark: CustomColours }

/** `tui.theme` read, with what in it is not used and why (for `shiftboss config check` and the view's corner). */
export function readThemeConfig(raw: unknown): { cfg: ThemeConfig; problems: string[] } {
  const cfg: ThemeConfig = { name: null, autoSwitch: false, darkName: null, lightName: null, custom: {}, customLight: {}, customDark: {} };
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { cfg, problems };
  const nameOf = (v: unknown, field: string): string | null => {
    if (v === undefined || v === null) return null;
    const n = themeName(v);
    if (!n) problems.push(`tui.theme${field}: "${String(v).slice(0, 40)}" is not a theme (${THEME_NAMES.join(', ')})`);
    return n;
  };
  if (typeof raw === 'string') { cfg.name = nameOf(raw, ''); return { cfg, problems }; }
  if (typeof raw !== 'object' || Array.isArray(raw)) { problems.push('tui.theme: a theme\'s name, or an object with name, auto_switch, dark_name, light_name and custom'); return { cfg, problems }; }
  const o = raw as Record<string, unknown>;
  cfg.name = nameOf(o.name, '.name');
  cfg.autoSwitch = o.auto_switch === true;
  if (o.auto_switch !== undefined && typeof o.auto_switch !== 'boolean') problems.push('tui.theme.auto_switch: true or false');
  cfg.darkName = nameOf(o.dark_name, '.dark_name');
  cfg.lightName = nameOf(o.light_name, '.light_name');
  const colours = (v: unknown, field: string, nested: boolean): CustomColours => {
    const out: CustomColours = {};
    if (v === undefined || v === null) return out;
    if (typeof v !== 'object' || Array.isArray(v)) { problems.push(`tui.theme.${field}: an object of colours`); return out; }
    for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
      if (nested && (k === 'light' || k === 'dark')) continue;
      if (!(k in CUSTOM_TOKENS)) { problems.push(`tui.theme.${field}.${k}: not a colour token (${Object.keys(CUSTOM_TOKENS).join(', ')})`); continue; }
      if (!parseColour(c)) { problems.push(`tui.theme.${field}.${k}: "${String(c).slice(0, 30)}" is not a colour (#rrggbb, #rgb, rgb(r, g, b), a colour's name or default)`); continue; }
      out[k] = c as string;
    }
    return out;
  };
  cfg.custom = colours(o.custom, 'custom', true);
  const c = (o.custom && typeof o.custom === 'object' ? o.custom : {}) as Record<string, unknown>;
  cfg.customLight = colours(c.light, 'custom.light', false);
  cfg.customDark = colours(c.dark, 'custom.dark', false);
  return { cfg, problems };
}

/**
 * The look to use: the one picked in the settings when there is one; with auto_switch, the one for the terminal's
 * light or dark look (`dark` null: not known yet, the dark one), dark_name else the theme's name else ShiftBoss's own,
 * light_name else Catppuccin Latte; otherwise the config's name, else ShiftBoss's own.
 */
export function themeFor(cfg: ThemeConfig, dark: boolean | null, picked: string | null = null): string {
  if (picked) return picked;
  if (cfg.autoSwitch) return dark === false ? cfg.lightName ?? 'catppuccin-latte' : cfg.darkName ?? cfg.name ?? 'shiftboss';
  return cfg.name ?? 'shiftboss';
}

/** The owner's colours for this look: the common ones, then those for light or dark when auto_switch knows which. */
export function customFor(cfg: ThemeConfig, dark: boolean | null): CustomColours {
  return { ...cfg.custom, ...(cfg.autoSwitch && dark === true ? cfg.customDark : cfg.autoSwitch && dark === false ? cfg.customLight : {}) };
}

/** Is a background colour (0xrrggbb) a light one? As the terminal app people come from tells it. */
export const lightBackground = (rgb: number) => ((rgb >> 16) & 255) * 299 + ((rgb >> 8) & 255) * 587 + (rgb & 255) * 114 >= 128_000;

/** The look with the owner's colours put over it, each in the colours the terminal has. */
export function withCustom(t: Theme, custom: CustomColours): Theme {
  const out = { ...t };
  for (const [k, v] of Object.entries(custom)) {
    const c = parseColour(v);
    if (!c) continue;
    let n: number;
    if (c === 'default') n = DEFAULT;
    else if ('index' in c) n = c.index;
    else if (t.depth === 'basic') continue; // a colour of its own needs more than the basic ones
    else n = t.truecolor ? RGB | c.rgb : nearest256(c.rgb);
    for (const f of CUSTOM_TOKENS[k] ?? []) (out as any)[f] = n;
  }
  return out;
}

export function pickTheme(env: Record<string, string | undefined> = process.env, platform: string = process.platform, o: { name?: string | null; symbols?: boolean; custom?: CustomColours } = {}): Theme {
  const t = pickBase(env, platform, o);
  return o.custom && Object.keys(o.custom).length ? withCustom(t, o.custom) : t;
}

function pickBase(env: Record<string, string | undefined>, platform: string, o: { name?: string | null; symbols?: boolean }): Theme {
  const depth = colourDepth(env, platform);
  const name = themeName(o.name) ?? 'shiftboss', symbols = !!o.symbols;
  if (depth === 'basic') return { truecolor: false, depth, ...BASIC, name, paints: false, symbols };
  const truecolor = depth === 'truecolor';
  if (name !== 'shiftboss') {
    const p = PALETTES[name];
    const c = (v: number) => (v === D ? DEFAULT : v <= -100 ? -100 - v : truecolor ? RGB | v : nearest256(v));
    const onBlue = p.panelBg === D ? c(p.surfaceDim) : c(p.panelBg);
    // The other app leaves the terminal's own background under its sidebar and the panes: so does this look.
    return { truecolor, depth, name, paints: false, symbols, bg: DEFAULT, ink: c(p.text), blue: c(p.accent), blueHi: c(p.accent), onBlue, panelBg: c(p.panelBg), sidebarBg: c(p.sidebarBg), activeRowBg: c(p.activeRowBg), selectionBg: c(p.selectionBg), hoverBg: c(p.surface1), surface0: c(p.surface0), surface1: c(p.surface1), surfaceDim: c(p.surfaceDim), overlay0: c(p.overlay0), overlay1: c(p.overlay1), subtext0: c(p.subtext0), green: c(p.green), yellow: c(p.yellow), red: c(p.red), teal: c(p.teal), peach: c(p.peach), mauve: c(p.mauve) };
  }
  const c = (k: keyof typeof HEX) => (truecolor ? RGB | HEX[k] : BLUE_256[k] ?? nearest256(HEX[k]));
  const out = {} as Record<keyof typeof HEX, number>;
  for (const k of Object.keys(HEX) as (keyof typeof HEX)[]) out[k] = c(k);
  return { truecolor, depth, ...out, name, paints: true, symbols };
}
