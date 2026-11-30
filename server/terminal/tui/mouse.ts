// The mouse for a program that asked for it. A click, a drag or the wheel inside the focused pane's screen is
// turned into the report that program's terminal would send: in the pane's own coordinates, in the form it asked
// for (SGR, urxvt, UTF-8 or the old X10 bytes), and only the kinds of report it asked for. Also the wheel as arrow
// keys for a full-screen program that did not ask for the mouse. Pure, unit tested (test/tui.test.ts).
import type { Rect } from './grid';
import { MOUSE_ANY, MOUSE_CLICK, MOUSE_DRAG, MOUSE_X10, type PaneModes } from './modes';

/** One thing the mouse did, in the pane's own cells from 0. `button` 0 left, 1 middle, 2 right, 3 none. */
export interface PaneMouse {
  kind: 'down' | 'up' | 'move' | 'wheel';
  x: number; y: number;
  button: number;
  /** With `wheel`: -1 up, 1 down. */
  wheel?: -1 | 1;
  /** Stage 5, with `wheel`: the wheel tilted left (-1) or right (1) instead. */
  hwheel?: -1 | 1;
  shift?: boolean; alt?: boolean; ctrl?: boolean;
}

type MouseAsk = Pick<PaneModes, 'mouse' | 'mouseSgr' | 'mouseUrxvt' | 'mouseUtf8'>;

/** Did the program ask for this kind of report? */
export function wantsReport(m: MouseAsk, e: PaneMouse): boolean {
  if (!m.mouse) return false;
  const full = m.mouse & (MOUSE_CLICK | MOUSE_DRAG | MOUSE_ANY);
  if (e.kind === 'down') return true;
  if (e.kind === 'up' || e.kind === 'wheel') return !!full; // ?9 alone reports presses only
  return e.button === 3 ? !!(m.mouse & MOUSE_ANY) : !!(m.mouse & (MOUSE_DRAG | MOUSE_ANY));
}

/** A coordinate as the UTF-8 form (?1005) writes it: one byte up to 95, two bytes up to 2015. */
function utf8Coord(n: number): number[] {
  const v = n + 32;
  return v < 0x80 ? [v] : [0xc0 | (v >> 6), 0x80 | (v & 0x3f)];
}

/**
 * The bytes for one report, or null when the program did not ask for it or the form it asked for cannot say it
 * (the old X10 form stops at column and row 223).
 */
export function encodeMouse(m: MouseAsk, e: PaneMouse): Uint8Array | null {
  if (!wantsReport(m, e) || e.x < 0 || e.y < 0) return null;
  const onlyX10 = !(m.mouse & ~MOUSE_X10);
  let code = e.kind === 'wheel' ? (e.hwheel ? 66 + (e.hwheel === 1 ? 1 : 0) : 64 + (e.wheel === 1 ? 1 : 0)) : e.button & 3;
  if (e.kind === 'move') code += 32;
  if (!onlyX10) code += (e.shift ? 4 : 0) + (e.alt ? 8 : 0) + (e.ctrl ? 16 : 0); // ?9 never reports the keys held
  const col = e.x + 1, row = e.y + 1;
  if (m.mouseSgr) return Buffer.from(`\x1b[<${code};${col};${row}${e.kind === 'up' ? 'm' : 'M'}`, 'latin1');
  // Every other form has no "which button went up": a release is button 3.
  if (e.kind === 'up') code = (code & ~3) | 3;
  if (m.mouseUrxvt) return Buffer.from(`\x1b[${code + 32};${col};${row}M`, 'latin1');
  if (m.mouseUtf8) {
    if (col > 2015 || row > 2015) return null;
    return Uint8Array.from([0x1b, 0x5b, 0x4d, ...utf8Coord(code), ...utf8Coord(col), ...utf8Coord(row)]);
  }
  if (col > 223 || row > 223) return null;
  return Uint8Array.of(0x1b, 0x5b, 0x4d, code + 32, col + 32, row + 32);
}

/** A point on the screen as a cell of the pane whose screen is at `body`; outside it, the nearest cell. */
export function toPane(body: Rect, x: number, y: number): { x: number; y: number } {
  return { x: Math.max(0, Math.min(body.w - 1, x - body.x)), y: Math.max(0, Math.min(body.h - 1, y - body.y)) };
}

/** Lines the wheel moves, per notch. */
export const WHEEL_LINES = 3;

/**
 * The wheel as arrow keys: for a full-screen program (the alternate screen) that did not ask for the mouse, as
 * most terminals do (?1007), so a pager scrolls. Null when the wheel is not the program's.
 */
export function wheelKeys(m: Pick<PaneModes, 'altScreen' | 'altScroll' | 'mouse' | 'appCursor'>, wheel: -1 | 1, lines = WHEEL_LINES): Uint8Array | null {
  if (!m.altScreen || !m.altScroll || m.mouse) return null;
  const key = (m.appCursor ? '\x1bO' : '\x1b[') + (wheel === 1 ? 'B' : 'A');
  return Buffer.from(key.repeat(lines), 'latin1');
}
