// The settings box (prefix s, or menu > settings): the look, the state marks, sound and notifications, each a tab
// of choices, as the terminal app people come from has them (76 x 22, ` settings`, the tabs in a row, a choice per
// row with ` ▸ ` on the picked one and ` ✓` on the one in use, ` ↵ apply ` and ` esc close `). Moving over the looks
// shows each at once; Esc puts the old one back. Choices are kept in tui.json. Pure, unit tested
// (test/tui-view.test.ts).
import { BOLD, type Grid, type Rect, textWidth } from './grid';
import { type ToastDelivery, TOAST_DELIVERIES } from './prefs';
import { THEME_NAMES, type Theme } from './theme';

export const SECTIONS = ['theme', 'indicators', 'sound', 'toasts'] as const;
export type Section = (typeof SECTIONS)[number];

/** What the view uses now: the choices a section starts on. */
export interface Settings { theme: string; symbols: boolean; sound: boolean; toasts: ToastDelivery }

export interface SettingsView { section: number; selected: number; /** The look in use when the box opened (Esc goes back to it). */ original: string }

const TOAST_WORDS: Record<ToastDelivery, string> = { off: 'off', inside: 'inside ShiftBoss', terminal: 'via terminal', system: 'via system' };

/** The choices of a section, as shown. */
export function choices(section: Section): string[] {
  if (section === 'theme') return THEME_NAMES;
  if (section === 'indicators') return ['color dots  ● ● ● ○ ·', 'distinct symbols  × ◐ ✓ ○ ·'];
  if (section === 'sound') return ['on', 'off'];
  return TOAST_DELIVERIES.map((d) => TOAST_WORDS[d]);
}

/** Which choice is the one in use. */
export function current(section: Section, s: Settings): number {
  if (section === 'theme') return Math.max(0, THEME_NAMES.indexOf(s.theme));
  if (section === 'indicators') return s.symbols ? 1 : 0;
  if (section === 'sound') return s.sound ? 0 : 1;
  return Math.max(0, TOAST_DELIVERIES.indexOf(s.toasts));
}

/** The settings with a section's choice `i` taken. */
export function choose(section: Section, i: number, s: Settings): Settings {
  if (section === 'theme') return { ...s, theme: THEME_NAMES[i] ?? s.theme };
  if (section === 'indicators') return { ...s, symbols: i === 1 };
  if (section === 'sound') return { ...s, sound: i === 0 };
  return { ...s, toasts: TOAST_DELIVERIES[i] ?? s.toasts };
}

export function openSettings(s: Settings, section = 0): SettingsView { return { section, selected: current(SECTIONS[section], s), original: s.theme }; }

export interface SettingsHits { box: Rect | null; tabs: { rect: Rect; index: number }[]; choices: { rect: Rect; index: number }[]; apply: Rect | null; close: Rect | null }

/** The box. `s` is what is in use (the look shown may be a preview of the picked one). */
export function drawSettings(g: Grid, area: Rect, th: Theme, v: SettingsView, s: Settings): SettingsHits {
  const hits: SettingsHits = { box: null, tabs: [], choices: [], apply: null, close: null };
  const w = Math.min(76, area.w - 4), h = Math.min(22, area.h - 2);
  if (w < 22 || h < 10) return hits;
  const q: Rect = { x: area.x + Math.floor((area.w - w) / 2), y: area.y + Math.floor((area.h - h) / 2), w, h };
  hits.box = q;
  const bg = th.panelBg, fill = th.panelBg === -1 ? th.surfaceDim : th.panelBg;
  g.fill(q, ' ', { bg });
  for (let x = q.x; x < q.x + w; x++) { g.set(x, q.y, '─', th.blue, bg); g.set(x, q.y + h - 1, '─', th.blue, bg); }
  for (let y = q.y; y < q.y + h; y++) { g.set(q.x, y, '│', th.blue, bg); g.set(q.x + w - 1, y, '│', th.blue, bg); }
  g.set(q.x, q.y, '┌', th.blue, bg); g.set(q.x + w - 1, q.y, '┐', th.blue, bg); g.set(q.x, q.y + h - 1, '└', th.blue, bg); g.set(q.x + w - 1, q.y + h - 1, '┘', th.blue, bg);
  const i: Rect = { x: q.x + 1, y: q.y + 1, w: w - 2, h: h - 2 };
  g.text(i.x, i.y, ' settings', { fg: th.ink, bg, at: BOLD }, i.w);
  let tx = i.x;
  SECTIONS.forEach((name, k) => {
    if (tx >= i.x + i.w) return;
    const label = ` ${name} `, tw = Math.min(textWidth(label), i.x + i.w - tx), on = k === v.section;
    const st = on ? { fg: fill, bg: th.blue, at: BOLD } : { fg: th.overlay1, bg };
    g.text(tx, i.y + 1, label, st, tw);
    hits.tabs.push({ rect: { x: tx, y: i.y + 1, w: tw, h: 1 }, index: k });
    tx += tw + 1;
  });
  for (let x = i.x; x < i.x + i.w; x++) g.set(x, i.y + 2, '─', th.surface0, bg);
  const content: Rect = { x: i.x, y: i.y + 4, w: i.w, h: Math.max(1, i.h - 7) };
  const section = SECTIONS[v.section], list = choices(section), using = current(section, { ...s, theme: v.original });
  const row = (y: number, k: number) => {
    const sel = k === v.selected, st = sel ? { fg: fill, bg: th.blue, at: BOLD } : { fg: th.ink, bg };
    g.fill({ x: content.x, y, w: content.w, h: 1 }, ' ', st);
    g.text(content.x, y, ` ${sel ? '▸' : ' '} ${list[k]}${section === 'theme' && k === using ? ' ✓' : ''}`, st, content.w);
    hits.choices.push({ rect: { x: content.x, y, w: content.w, h: 1 }, index: k });
  };
  if (section === 'theme') {
    const scroll = Math.max(0, v.selected - (content.h - 1));
    for (let k = scroll; k < list.length && k - scroll < content.h; k++) row(content.y + k - scroll, k);
  } else {
    const words: Record<Section, [string, string]> = {
      theme: ['', ''],
      indicators: ['agent status indicators', 'choose color dots or distinct symbols for each state'],
      sound: ['sound alerts', 'play sounds when agents change state in background'],
      toasts: ['notification popups', 'choose where background popup notifications should appear'],
    };
    g.text(content.x, content.y, words[section][0], { fg: th.ink, bg, at: BOLD }, content.w);
    g.text(content.x, content.y + 1, words[section][1], { fg: th.overlay1, bg }, content.w);
    const gap = list.length > 2 ? 1 : 0;
    list.forEach((_, k) => { const y = content.y + 3 + k * (1 + gap); if (y < content.y + content.h) row(y, k); });
  }
  g.text(i.x, i.y + i.h - 2, ' ↑↓ select  tab section', { fg: th.overlay1, bg }, i.w);
  // The two buttons, in the middle of the last row, two columns apart.
  const by = i.y + i.h - 1, bx = i.x + Math.floor((i.w - (10 + 12 + 2)) / 2);
  hits.apply = { x: bx, y: by, w: 10, h: 1 };
  hits.close = { x: bx + 12, y: by, w: 12, h: 1 };
  g.fill(hits.apply, ' ', { bg: th.blue });
  g.text(bx + 1, by, '↵ apply', { fg: fill, bg: th.blue, at: BOLD });
  g.fill(hits.close, ' ', { bg: th.surface0 });
  g.text(bx + 13, by, 'esc close', { fg: th.ink, bg: th.surface0, at: BOLD });
  return hits;
}
