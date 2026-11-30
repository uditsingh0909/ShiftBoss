// The TUI's frame: a grid of cells (character, colours, attributes), and the diff that turns the previous frame and
// the next one into the fewest bytes for the outer terminal. Pure: no I/O, unit tested (test/tui.test.ts).
import { charWidth } from '../builtin/vt';

/** A colour: DEFAULT, a palette index 0-255, or RGB | 0xrrggbb. */
export const DEFAULT = -1;
export const RGB = 0x1000000;

/** Attribute bits of a cell. WIDE marks the first half of a two-column character, CONT the half after it. */
export const BOLD = 1, DIM = 2, ITALIC = 4, UNDERLINE = 8, INVERSE = 16, STRIKE = 32, WIDE = 64, CONT = 128;

export interface Style { fg?: number; bg?: number; at?: number }
export interface Rect { x: number; y: number; w: number; h: number }

/** Nothing a cell holds may move the outer terminal's cursor or start a sequence: control characters become spaces. */
export function safeChar(ch: string): string {
  if (!ch) return ' ';
  const cp = ch.codePointAt(0)!;
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return ' ';
  return ch;
}

/**
 * Stage 5: OSC 8 links a pane's program wrote, passed through to the outer terminal. Each address gets a number once
 * (the same in every frame, so the diff can compare cells); 0 is no link. An address with a control character, or
 * past the first LINKS_MAX addresses, is not passed on (its text still shows).
 */
const LINKS_MAX = 4096;
const linkIds = new Map<string, number>();
const linkUris: string[] = [''];
export function linkId(uri: string): number {
  let id = linkIds.get(uri);
  if (id !== undefined) return id;
  if (!uri || uri.length > 2048 || /[\u0000-\u001f\u007f-\u009f]/.test(uri) || linkUris.length > LINKS_MAX) return 0;
  id = linkUris.length;
  linkUris.push(uri); linkIds.set(uri, id);
  return id;
}
export const linkUri = (id: number) => linkUris[id] ?? '';

export class Grid {
  readonly ch: string[];
  readonly fg: Int32Array;
  readonly bg: Int32Array;
  readonly at: Uint8Array;
  /** The OSC 8 link of each cell (linkId), 0 for none. */
  readonly link: Int32Array;

  constructor(readonly cols: number, readonly rows: number) {
    const n = cols * rows;
    this.ch = new Array<string>(n).fill(' ');
    this.fg = new Int32Array(n).fill(DEFAULT);
    this.bg = new Int32Array(n).fill(DEFAULT);
    this.at = new Uint8Array(n);
    this.link = new Int32Array(n);
  }

  clear(): void {
    this.ch.fill(' '); this.fg.fill(DEFAULT); this.bg.fill(DEFAULT); this.at.fill(0); this.link.fill(0);
  }

  /** Mark a cell as part of a link (a pane's OSC 8 link); outside the grid is ignored. */
  setLink(x: number, y: number, id: number): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    this.link[y * this.cols + x] = id;
  }

  /** One cell; outside the grid is ignored. */
  set(x: number, y: number, ch: string, fg = DEFAULT, bg = DEFAULT, at = 0): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const i = y * this.cols + x;
    this.ch[i] = safeChar(ch); this.fg[i] = fg; this.bg[i] = bg; this.at[i] = at; this.link[i] = 0;
  }

  /** A cell's background, or null outside the grid. */
  bgAt(x: number, y: number): number | null {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return null;
    return this.bg[y * this.cols + x];
  }

  /** Change only a cell's background (outside the grid is ignored). */
  setBg(x: number, y: number, bg: number): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    this.bg[y * this.cols + x] = bg;
  }

  fill(r: Rect, ch = ' ', s: Style = {}): void {
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) this.set(x, y, ch, s.fg ?? DEFAULT, s.bg ?? DEFAULT, s.at ?? 0);
  }

  /**
   * Write text from (x, y), at most `max` columns, never past the row. Wide characters take two cells; one that
   * would be cut in half becomes a space. Returns the columns used.
   */
  text(x: number, y: number, s: string, st: Style = {}, max = this.cols - x): number {
    const fg = st.fg ?? DEFAULT, bg = st.bg ?? DEFAULT, at = (st.at ?? 0) & ~(WIDE | CONT);
    const end = Math.min(this.cols, x + Math.max(0, max));
    let cx = x;
    for (const c of s) {
      const w = charWidth(c.codePointAt(0)!);
      if (w === 0) { // a combining mark joins the cell before it
        if (cx > x) { const i = y * this.cols + cx - 1; if (y >= 0 && y < this.rows && cx - 1 >= 0 && !(this.at[i] & CONT) && this.ch[i].length < 8) this.ch[i] += c; }
        continue;
      }
      if (cx + w > end) { if (w === 2 && cx < end) { this.set(cx, y, ' ', fg, bg, at); cx++; } break; }
      if (w === 2) { this.set(cx, y, c, fg, bg, at | WIDE); this.set(cx + 1, y, ' ', fg, bg, at | CONT); }
      else this.set(cx, y, c, fg, bg, at);
      cx += w;
    }
    return cx - x;
  }

  /**
   * Give every cell that has the terminal's own text colour or background the view's instead, so the frame looks
   * the same whatever the terminal's theme is. DEFAULT for either leaves that one as it is.
   */
  base(fg: number, bg: number): void {
    if (fg !== DEFAULT) for (let i = 0; i < this.fg.length; i++) if (this.fg[i] === DEFAULT) this.fg[i] = fg;
    if (bg !== DEFAULT) for (let i = 0; i < this.bg.length; i++) if (this.bg[i] === DEFAULT) this.bg[i] = bg;
    // Faint text (SGR 2: Claude Code's placeholder and hints) on an exact colour: many terminals (GNOME Terminal,
    // Ptyxis and the other VTE ones) do not dim an exact colour, so it showed as bright as the rest. Mixed here
    // halfway into its background instead, it is grey in every terminal.
    for (let i = 0; i < this.at.length; i++) {
      if (!(this.at[i] & DIM) || (this.at[i] & INVERSE)) continue;
      const f = this.fg[i], b = this.bg[i];
      if (!(f & RGB) || !(b & RGB)) continue;
      this.fg[i] = mixRgb(f, b, 0.5);
      this.at[i] &= ~DIM;
    }
  }

  /** Recolour one cell, keeping its character: for a highlight over what is already drawn (selected text). */
  tint(x: number, y: number, fg: number, bg: number): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const i = y * this.cols + x;
    this.fg[i] = fg; this.bg[i] = bg; this.at[i] &= ~(INVERSE | DIM);
  }

  /** The frame as plain text, one string per row (the second half of a wide character is skipped). For tests and dumps. */
  toText(): string[] {
    const out: string[] = [];
    for (let y = 0; y < this.rows; y++) {
      let s = '';
      for (let x = 0; x < this.cols; x++) { const i = y * this.cols + x; if (!(this.at[i] & CONT)) s += this.ch[i]; }
      out.push(s.replace(/\s+$/, ''));
    }
    return out;
  }

  copyFrom(o: Grid): void {
    for (let i = 0; i < this.ch.length; i++) this.ch[i] = o.ch[i];
    this.fg.set(o.fg); this.bg.set(o.bg); this.at.set(o.at); this.link.set(o.link);
  }
}

/** Columns a string takes on screen. */
export function textWidth(s: string): number {
  let w = 0;
  for (const c of s) w += charWidth(c.codePointAt(0)!);
  return w;
}

/** Cut a string to `max` columns, ending in … when something was cut. */
export function clip(s: string, max: number): string {
  if (max <= 0) return '';
  if (textWidth(s) <= max) return s;
  let out = '', w = 0;
  for (const c of s) {
    const cw = charWidth(c.codePointAt(0)!);
    if (w + cw > max - 1) break;
    out += c; w += cw;
  }
  return out + '…';
}

function colour(c: number, base: 38 | 48): string {
  if (c === DEFAULT) return '';
  if (c & RGB) return `;${base};2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`;
  const n = c & 255;
  // The first 16 in the form every terminal knows (30-37, 90-97; 40-47, 100-107), also one with no 256 colours.
  if (n < 16) return `;${(base === 38 ? (n < 8 ? 30 : 82) : n < 8 ? 40 : 92) + n}`;
  return `;${base};5;${n}`;
}

/** Two exact colours mixed: `t` of the way from `a` to `b`. */
export function mixRgb(a: number, b: number, t: number): number {
  const ch = (sh: number) => Math.round(((a >> sh) & 255) * (1 - t) + ((b >> sh) & 255) * t);
  return RGB | (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** The SGR sequence for a style, always from a clean slate (0 first), so no state leaks from the cell before. */
export function sgr(fg: number, bg: number, at: number): string {
  let s = '\x1b[0';
  if (at & BOLD) s += ';1';
  if (at & DIM) s += ';2';
  if (at & ITALIC) s += ';3';
  if (at & UNDERLINE) s += ';4';
  if (at & INVERSE) s += ';7';
  if (at & STRIKE) s += ';9';
  return s + colour(fg, 38) + colour(bg, 48) + 'm';
}

const STYLE_BITS = BOLD | DIM | ITALIC | UNDERLINE | INVERSE | STRIKE;
const same = (a: Grid, b: Grid, i: number) => a.ch[i] === b.ch[i] && a.fg[i] === b.fg[i] && a.bg[i] === b.bg[i] && a.at[i] === b.at[i] && a.link[i] === b.link[i];
/** OSC 8: open a link (with an id, so the terminal joins its pieces across rows), and close it. */
const LINK_CLOSE = '\x1b]8;;\x1b\\';
const linkOpen = (id: number) => `\x1b]8;id=hj${id};${linkUri(id)}\x1b\\`;
/** Up to this many unchanged cells between two changed ones are redrawn rather than jumped over (a jump costs more). */
const BRIDGE = 3;

/**
 * The bytes that turn `prev` into `next` on the outer terminal: only changed runs, each with a cursor move, the
 * style set when it changes. `prev` null (first frame, after a resize) clears the screen and draws what is not
 * blank. After a wide or combined character the cursor is placed again, since the outer terminal may count its
 * width differently. Returns '' when nothing changed. The style is left reset.
 */
export function diff(prev: Grid | null, next: Grid): string {
  const full = !prev || prev.cols !== next.cols || prev.rows !== next.rows;
  const old = full ? new Grid(next.cols, next.rows) : prev!;
  let out = full ? '\x1b[0m\x1b[2J' : '';
  let wrote = false;
  const { cols, rows } = next;
  for (let y = 0; y < rows; y++) {
    const row = y * cols;
    let x = 0;
    while (x < cols) {
      if (same(old, next, row + x)) { x++; continue; }
      // Never start in the second half of a wide character: redraw it from its first half.
      if (x > 0 && (next.at[row + x] & CONT)) x--;
      // The run ends at the last changed cell that has no other changed cell within BRIDGE cells after it.
      let end = x;
      for (let k = x, quiet = 0; k < cols && quiet <= BRIDGE; k++) { if (same(old, next, row + k)) quiet++; else { quiet = 0; end = k; } }
      if (end + 1 < cols && (next.at[row + end + 1] & CONT)) end++;
      let style = -1, sf = 0, sb = 0, place = true, open = 0;
      for (; x <= end; x++) {
        const i = row + x;
        const at = next.at[i];
        if (at & CONT) continue;
        if (place) { out += `\x1b[${y + 1};${x + 1}H`; place = false; }
        const ln = next.link[i];
        if (ln !== open) { if (open) out += LINK_CLOSE; if (ln) out += linkOpen(ln); open = ln; }
        const st = at & STYLE_BITS;
        if (style !== st || sf !== next.fg[i] || sb !== next.bg[i]) { style = st; sf = next.fg[i]; sb = next.bg[i]; out += sgr(sf, sb, st); }
        const ch = next.ch[i];
        out += ch;
        if ((at & WIDE) || ch.length > 1 || ch.charCodeAt(0) > 0x2e7f) place = true;
      }
      if (open) out += LINK_CLOSE; // a link never runs past the cells it is on
      wrote = true;
    }
  }
  if (!wrote && !full) return '';
  return out + '\x1b[0m';
}
