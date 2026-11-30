// A headless terminal screen: feed it what a program writes to its pty and read back the text a person would see.
// The visible rows keep each cell's colours and style (bold, italic, underline, inverse), so a screen is replayed in
// colour on attach (`repaint`); the scrollback is text only. `shiftboss attach` streams the raw bytes, so a person attached sees
// the program's own drawing. Pure: no I/O, so it is unit tested directly.
/** A stretch of one screen row in one style: colours as `#rrggbb`, a default colour or a style that is off left out. */
export interface ScreenRun { t: string; fg?: string; bg?: string; b?: true; i?: true; u?: true; inv?: true }

const HISTORY_MAX = 5000;

/**
 * A cell's colours and style. A colour is -1 (the terminal's default), 0-255 (a palette index) or TRUE_COLOR + 0xRRGGBB.
 * Pens are never changed in place: a new style is a new pen, so cells share them.
 */
export interface Pen { fg: number; bg: number; f: number }
export const BOLD = 1, ITALIC = 2, UNDERLINE = 4, INVERSE = 8;
/** Kept for the replay on attach (`repaint`) only: `styled()` does not report them. */
export const DIM = 16, STRIKE = 32;
/** The styles `styled()` reports. */
const SHOWN = BOLD | ITALIC | UNDERLINE | INVERSE;
export const TRUE_COLOR = 0x1000000;
const DEFAULT_PEN: Pen = Object.freeze({ fg: -1, bg: -1, f: 0 });

/** xterm's 16 colours. */
const BASE16 = ['000000', 'cd0000', '00cd00', 'cdcd00', '0000ee', 'cd00cd', '00cdcd', 'e5e5e5',
  '7f7f7f', 'ff0000', '00ff00', 'ffff00', '5c5cff', 'ff00ff', '00ffff', 'ffffff'];
const CUBE = [0, 95, 135, 175, 215, 255];
const hex2 = (n: number) => n.toString(16).padStart(2, '0');

/** A colour as `#rrggbb`: the 16 colours as xterm draws them, the 6x6x6 cube, the 24 greys, or true colour. Null for the default. */
export function colorHex(c: number): string | null {
  if (c < 0) return null;
  if (c >= TRUE_COLOR) return '#' + (c - TRUE_COLOR).toString(16).padStart(6, '0');
  if (c < 16) return '#' + BASE16[c];
  if (c < 232) { const n = c - 16; return '#' + hex2(CUBE[Math.floor(n / 36)]) + hex2(CUBE[Math.floor(n / 6) % 6]) + hex2(CUBE[n % 6]); }
  if (c < 256) { const g = 8 + (c - 232) * 10; return '#' + hex2(g) + hex2(g) + hex2(g); }
  return null;
}

/** SGR that sets exactly this pen (from a reset). */
export function penSgr(p: Pen): string {
  const a = ['0'];
  if (p.f & BOLD) a.push('1');
  if (p.f & DIM) a.push('2');
  if (p.f & ITALIC) a.push('3');
  if (p.f & UNDERLINE) a.push('4');
  if (p.f & INVERSE) a.push('7');
  if (p.f & STRIKE) a.push('9');
  const col = (c: number, base: number) => {
    if (c < 0) return;
    if (c >= TRUE_COLOR) { const v = c - TRUE_COLOR; a.push(`${base + 8};2;${(v >> 16) & 255};${(v >> 8) & 255};${v & 255}`); }
    else if (c < 8) a.push(String(base + c));
    else if (c < 16) a.push(String(base + 60 + c - 8));
    else a.push(`${base + 8};5;${c}`);
  };
  col(p.fg, 30); col(p.bg, 40);
  return `\x1b[${a.join(';')}m`;
}

/** Columns a code point takes: 0 (combining, zero width), 1, or 2 (wide: CJK, most emoji). */
export function charWidth(cp: number): 0 | 1 | 2 {
  if (cp < 0x300) return 1;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x20d0 && cp <= 0x20ff) || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0xfe20 && cp <= 0xfe2f) || cp === 0x2060 || cp === 0xfeff || (cp >= 0xe0100 && cp <= 0xe01ef)) return 0;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff)
    || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xa000 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f)
    || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f)
    || (cp >= 0x1f680 && cp <= 0x1f6ff) || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x1fa70 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  // Symbols that are emoji by default (East Asian Width "W").
  const W = [0x231a, 0x231b, 0x23e9, 0x23ea, 0x23eb, 0x23ec, 0x23f0, 0x23f3, 0x25fd, 0x25fe, 0x2614, 0x2615, 0x267f, 0x2693,
    0x26a1, 0x26aa, 0x26ab, 0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26ce, 0x26d4, 0x26ea, 0x26f2, 0x26f3, 0x26f5, 0x26fa, 0x26fd,
    0x2705, 0x270a, 0x270b, 0x2728, 0x274c, 0x274e, 0x2753, 0x2754, 0x2755, 0x2757, 0x2795, 0x2796, 0x2797, 0x27b0, 0x27bf,
    0x2b1b, 0x2b1c, 0x2b50, 0x2b55];
  if (W.includes(cp) || (cp >= 0x2648 && cp <= 0x2653)) return 2;
  return 1;
}

/** One cell per column ('' is the right half of a wide character), and each cell's pen beside it. */
type Row = string[] & { pen: Pen[] };

/** A line of text back into cells (a history line returning to the screen when it gets taller). */
function rowFromText(text: string, cols: number): Row {
  const r = [] as unknown as Row;
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0)!);
    if (w === 0) { if (r.length) r[r.length - (r[r.length - 1] === '' && r.length > 1 ? 2 : 1)] += ch; continue; }
    if (r.length + w > cols) break;
    r.push(ch); if (w === 2) r.push('');
  }
  while (r.length < cols) r.push(' ');
  r.pen = new Array(cols).fill(DEFAULT_PEN);
  return r;
}

/** The keyboard protocol flags a program pushed (CSI > n u), per screen: the main and the alternate screen each keep their own. */
interface KittyStack { base: number; stack: number[] }

/**
 * What the program asked its terminal for, as far as a terminal that attaches later must know to behave the same:
 * how keys are sent (application cursor keys and keypad, the kitty keyboard protocol flags, modifyOtherKeys), paste
 * and focus reports, and the cursor (hidden, its shape). Mouse modes are left out: the full-screen view keeps the
 * mouse, and `shiftboss attach` gets them when the program sets them again.
 */
export interface ScreenModes {
  bracketedPaste: boolean; appCursor: boolean; appKeypad: boolean; focusEvents: boolean; cursorHidden: boolean;
  kitty: number; modifyOtherKeys: number; cursorStyle: number;
}

const blank = (cols: number, pen: Pen = DEFAULT_PEN): Row => {
  const r = new Array(cols).fill(' ') as Row;
  r.pen = new Array(cols).fill(pen);
  return r;
};
const rowText = (r: Row) => r.join('').trimEnd();

export class Screen {
  cols: number;
  rows: number;
  /** Lines that scrolled off the top of the main screen, oldest first. */
  history: string[] = [];
  title = '';
  /** The program asked for bracketed paste (CSI ? 2004 h): multi-line text can be pasted without submitting early. */
  bracketedPaste = false;
  /** Called with bytes the terminal must answer (cursor position, device attributes, the keyboard protocol flags). */
  reply: (s: string) => void = () => {};
  /** DECCKM (?1), DECKPAM (ESC =), focus reports (?1004), hidden cursor (?25 off), modifyOtherKeys, cursor shape. */
  appCursor = false;
  appKeypad = false;
  focusEvents = false;
  cursorHidden = false;
  modifyOtherKeys = 0;
  cursorStyle = 0;
  private kittyMain: KittyStack = { base: 0, stack: [] };
  private kittyAlt: KittyStack = { base: 0, stack: [] };

  private main: Row[];
  private altBuf: Row[] | null = null;
  private grid: Row[];
  private x = 0;
  private y = 0;
  private saved: { x: number; y: number; pen?: Pen } = { x: 0, y: 0 };
  /** The style the next character is drawn in (SGR). */
  private pen: Pen = DEFAULT_PEN;
  private top = 0;
  private bottom: number;
  private wrapPending = false;
  private autowrap = true;
  private dec = new TextDecoder();
  private state: 'ground' | 'esc' | 'escInter' | 'csi' | 'osc' | 'str' = 'ground';
  private seq = '';
  private strEsc = false;

  constructor(cols = 80, rows = 24) {
    this.cols = Math.max(2, cols);
    this.rows = Math.max(2, rows);
    this.main = Array.from({ length: this.rows }, () => blank(this.cols));
    this.grid = this.main;
    this.bottom = this.rows - 1;
  }

  get alternate(): boolean { return this.altBuf !== null; }

  /** In the middle of a sequence the program is writing: bytes of the host's own must wait. */
  get midSequence(): boolean { return this.state !== 'ground'; }

  /**
   * Revision 14 (`clear`): the bytes that empty the scroll-back and move the cursor's line to the top, the rows under it
   * kept, written as if the program had printed them, so every attached view does the same. Null on the alternate
   * screen (a full-screen program draws all of it). With a scroll region of the program's own only the scroll-back goes.
   */
  clearBytes(): string | null {
    if (this.alternate) return null;
    const y = this.y;
    const up = y > 0 && this.top === 0 && this.bottom === this.rows - 1 ? `\x1b[${y}S\x1b[${y}A` : '';
    return up + '\x1b[3J';
  }

  private get kittyNow(): KittyStack { return this.altBuf ? this.kittyAlt : this.kittyMain; }
  /** The kitty keyboard protocol flags in force (0: the legacy keyboard). */
  get kitty(): number { const k = this.kittyNow; return k.stack.length ? k.stack[k.stack.length - 1] : k.base; }

  get modes(): ScreenModes {
    return { bracketedPaste: this.bracketedPaste, appCursor: this.appCursor, appKeypad: this.appKeypad, focusEvents: this.focusEvents, cursorHidden: this.cursorHidden, kitty: this.kitty, modifyOtherKeys: this.modifyOtherKeys, cursorStyle: this.cursorStyle };
  }

  /**
   * The bytes that put a terminal attaching now into the modes the program asked for earlier. Every on/off mode is
   * said outright, on or off, so a guess the attaching side made is replaced by what is true; the keyboard protocol
   * flags are pushed once (the program pops them itself when it leaves).
   */
  modeReplay(): string {
    const m = this.modes;
    const dec = (n: number, on: boolean) => `\x1b[?${n}${on ? 'h' : 'l'}`;
    return dec(2004, m.bracketedPaste) + dec(1, m.appCursor) + (m.appKeypad ? '\x1b=' : '\x1b>') + dec(1004, m.focusEvents) + dec(25, !m.cursorHidden)
      + (m.kitty ? `\x1b[>${m.kitty}u` : '') + (m.modifyOtherKeys ? `\x1b[>4;${m.modifyOtherKeys}m` : '') + (m.cursorStyle ? `\x1b[${m.cursorStyle} q` : '');
  }
  get cursor(): { x: number; y: number } { return { x: this.x, y: this.y }; }

  /** The visible screen, one string per row, trailing spaces removed. */
  lines(): string[] { return this.grid.map(rowText); }

  /** Scrollback plus the visible screen, without the blank rows below the last text. */
  text(): string[] {
    const all = [...(this.alternate ? [] : this.history), ...this.lines()];
    let end = all.length;
    while (end > 0 && !all[end - 1]) end--;
    return all.slice(0, end);
  }

  /** The last `n` lines of text(): what a person scrolled to the bottom would see last. */
  recent(n: number): string { return this.text().slice(-Math.max(1, n)).join('\n'); }

  write(data: Uint8Array | string): void {
    const s = typeof data === 'string' ? data : this.dec.decode(data, { stream: true });
    for (const ch of s) this.step(ch);
  }

  resize(cols: number, rows: number): void {
    cols = Math.max(2, cols); rows = Math.max(2, rows);
    if (cols === this.cols && rows === this.rows) return;
    const isBlank = (r: Row) => r.every((c) => c === ' ');
    /** `y` is the cursor's row in `buf`; returns where it is afterwards. `keep`: rows leaving at the top go to the scrollback, and come back from it. */
    const fit = (buf: Row[], y: number, keep: boolean): number => {
      for (const r of buf) {
        if (r.length > cols) { r.length = cols; r.pen.length = cols; if (r[cols - 1] === '') r[cols - 1] = ' '; }
        while (r.length < cols) { r.push(' '); r.pen.push(DEFAULT_PEN); }
      }
      // Shorter: empty rows below the cursor go first, so a screen with two lines of text keeps them. Only then do
      // rows leave at the top (into the scrollback) while the cursor stays visible, and last from the bottom.
      while (buf.length > rows) {
        if (buf.length - 1 > y && isBlank(buf[buf.length - 1])) buf.pop();
        else if (y > 0) { const gone = buf.shift()!; if (keep) this.pushHistory(rowText(gone)); y--; }
        else buf.pop();
      }
      // Taller: with the cursor on the last row, lines come back from the scrollback above it (what a terminal
      // does); otherwise empty rows are added below.
      while (buf.length < rows) {
        if (keep && this.history.length && y === buf.length - 1) { buf.unshift(rowFromText(this.history.pop()!, cols)); y++; }
        else buf.push(blank(cols));
      }
      return y;
    };
    if (this.altBuf) { this.saved.y = fit(this.main, Math.min(this.saved.y, this.main.length - 1), true); this.y = fit(this.altBuf, this.y, false); }
    else this.y = fit(this.main, this.y, true);
    this.cols = cols; this.rows = rows;
    this.top = 0; this.bottom = rows - 1;
    this.x = Math.min(this.x, cols - 1); this.y = Math.min(this.y, rows - 1);
    this.saved = { x: Math.min(this.saved.x, cols - 1), y: Math.min(this.saved.y, rows - 1) };
    this.wrapPending = false;
  }

  // ---------- parser ----------

  private step(ch: string): void {
    const c = ch.codePointAt(0)!;
    switch (this.state) {
      case 'ground':
        if (c === 0x1b) { this.state = 'esc'; return; }
        if (c < 0x20 || c === 0x7f) { this.control(c); return; }
        if (c >= 0x80 && c < 0xa0) return; // C1 controls are not used by anything we run
        this.print(ch, c);
        return;
      case 'esc':
        this.state = 'ground';
        switch (ch) {
          case '[': this.state = 'csi'; this.seq = ''; return;
          case ']': this.state = 'osc'; this.seq = ''; this.strEsc = false; return;
          case 'P': case 'X': case '^': case '_': this.state = 'str'; this.strEsc = false; return;
          case '(': case ')': case '*': case '+': case '#': case '%': case ' ': this.state = 'escInter'; return;
          case '7': this.saved = { x: this.x, y: this.y, pen: this.pen }; return;
          case '8': this.x = this.saved.x; this.y = this.saved.y; if (this.saved.pen) this.pen = this.saved.pen; this.wrapPending = false; return;
          case 'D': this.lineFeed(); return;
          case 'E': this.x = 0; this.lineFeed(); return;
          case 'M': this.reverseIndex(); return;
          case 'c': this.reset(); return;
          case '=': this.appKeypad = true; return;
          case '>': this.appKeypad = false; return;
          default: return; // anything unknown
        }
      case 'escInter': this.state = 'ground'; return;
      case 'csi':
        if (c === 0x1b) { this.state = 'esc'; return; }
        if (c < 0x20) { this.control(c); return; }
        if (c >= 0x40 && c <= 0x7e) { this.state = 'ground'; this.csi(this.seq, ch); return; }
        if (this.seq.length < 256) this.seq += ch; // room for an SGR with two true colours and more
        return;
      case 'osc':
        if (c === 0x07) { this.osc(this.seq); this.state = 'ground'; return; }
        if (this.strEsc) { this.strEsc = false; if (ch === '\\') { this.osc(this.seq); this.state = 'ground'; return; } }
        if (c === 0x1b) { this.strEsc = true; return; }
        if (this.seq.length < 4096) this.seq += ch;
        return;
      case 'str':
        if (c === 0x07) { this.state = 'ground'; return; }
        if (this.strEsc && ch === '\\') { this.state = 'ground'; return; }
        this.strEsc = c === 0x1b;
        return;
    }
  }

  private control(c: number): void {
    switch (c) {
      case 0x08: if (this.x > 0) this.x--; this.wrapPending = false; return; // BS
      case 0x09: this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8); this.wrapPending = false; return; // HT
      case 0x0a: case 0x0b: case 0x0c: this.lineFeed(); return; // LF VT FF (the pty turns \n into \r\n itself)
      case 0x0d: this.x = 0; this.wrapPending = false; return; // CR
      default: return; // BEL, SO, SI, NUL...
    }
  }

  private print(ch: string, cp: number): void {
    const w = charWidth(cp);
    if (w === 0) { // combine with the previous cell
      const px = this.wrapPending ? this.x : this.x - 1;
      if (px >= 0) { const r = this.grid[this.y]; const at = r[px] === '' && px > 0 ? px - 1 : px; r[at] += ch; }
      return;
    }
    if (this.wrapPending) { this.wrapPending = false; if (this.autowrap) { this.x = 0; this.lineFeed(); } }
    if (this.x + w > this.cols) { if (this.autowrap) { this.x = 0; this.lineFeed(); } else this.x = this.cols - w; }
    const r = this.grid[this.y];
    if (r[this.x] === '' && this.x > 0) r[this.x - 1] = ' '; // overwriting the right half of a wide char
    if (w === 1 && r[this.x + 1] === '') r[this.x + 1] = ' ';
    r[this.x] = ch; r.pen[this.x] = this.pen;
    if (w === 2) { r[this.x + 1] = ''; r.pen[this.x + 1] = this.pen; }
    this.x += w;
    if (this.x >= this.cols) { this.x = this.cols - 1; this.wrapPending = true; }
  }

  private pushHistory(line: string): void {
    this.history.push(line);
    if (this.history.length > HISTORY_MAX) this.history.splice(0, this.history.length - HISTORY_MAX);
  }

  private scrollUp(n: number): void {
    for (let i = 0; i < n; i++) {
      const gone = this.grid.splice(this.top, 1)[0];
      if (!this.alternate && this.top === 0) this.pushHistory(rowText(gone));
      this.grid.splice(this.bottom, 0, blank(this.cols, this.erasePen()));
    }
  }

  private scrollDown(n: number): void {
    for (let i = 0; i < n; i++) {
      this.grid.splice(this.bottom, 1);
      this.grid.splice(this.top, 0, blank(this.cols, this.erasePen()));
    }
  }

  private lineFeed(): void {
    this.wrapPending = false;
    if (this.y === this.bottom) this.scrollUp(1);
    else if (this.y < this.rows - 1) this.y++;
  }

  private reverseIndex(): void {
    this.wrapPending = false;
    if (this.y === this.top) this.scrollDown(1);
    else if (this.y > 0) this.y--;
  }

  private reset(): void {
    this.altBuf = null;
    this.main = Array.from({ length: this.rows }, () => blank(this.cols));
    this.grid = this.main;
    this.x = this.y = 0; this.top = 0; this.bottom = this.rows - 1; this.wrapPending = false; this.autowrap = true;
    this.bracketedPaste = false; this.appCursor = false; this.appKeypad = false; this.focusEvents = false; this.cursorHidden = false;
    this.modifyOtherKeys = 0; this.cursorStyle = 0; this.kittyMain = { base: 0, stack: [] }; this.kittyAlt = { base: 0, stack: [] };
    this.pen = DEFAULT_PEN;
  }

  /** What erased cells take: the current background (as terminals do), nothing else. */
  private erasePen(): Pen { return this.pen.bg === -1 ? DEFAULT_PEN : { fg: -1, bg: this.pen.bg, f: 0 }; }

  private eraseCells(y: number, from: number, to: number): void {
    const r = this.grid[y];
    const pen = this.erasePen();
    for (let i = Math.max(0, from); i < Math.min(this.cols, to); i++) { r[i] = ' '; r.pen[i] = pen; }
    if (from > 0 && r[from] === '' ) r[from] = ' ';
  }

  private setAlt(on: boolean): void {
    if (on && !this.altBuf) {
      this.saved = { x: this.x, y: this.y };
      this.altBuf = Array.from({ length: this.rows }, () => blank(this.cols));
      this.grid = this.altBuf;
    } else if (!on && this.altBuf) {
      this.altBuf = null;
      this.grid = this.main;
      this.x = this.saved.x; this.y = this.saved.y;
    }
    this.top = 0; this.bottom = this.rows - 1; this.wrapPending = false;
  }

  private osc(s: string): void {
    const i = s.indexOf(';');
    const code = i < 0 ? s : s.slice(0, i);
    if (code === '0' || code === '2') this.title = s.slice(i + 1).slice(0, 256);
  }

  private csi(seq: string, final: string): void {
    const priv = /^[?>=<]/.test(seq) ? seq[0] : '';
    const inter = seq.match(/[\x20-\x2f]+$/)?.[0] ?? '';
    const body = seq.slice(priv.length, seq.length - inter.length);
    const ps = body.split(';').map((p) => (p === '' ? NaN : parseInt(p.split(':')[0], 10)));
    const p = (i: number, d = 1) => (Number.isNaN(ps[i]) || ps[i] === undefined ? d : ps[i]) || d;
    const p0 = (i: number) => (Number.isNaN(ps[i]) || ps[i] === undefined ? 0 : ps[i]);
    const clampX = (v: number) => Math.max(0, Math.min(this.cols - 1, v));
    const clampY = (v: number) => Math.max(0, Math.min(this.rows - 1, v));
    if (inter) {
      if (!priv && inter === ' ' && final === 'q') this.cursorStyle = Math.max(0, Math.min(6, p0(0))); // DECSCUSR: the cursor's shape
      else if (!priv && inter === '!' && final === 'p') { this.appCursor = false; this.appKeypad = false; this.cursorHidden = false; this.pen = DEFAULT_PEN; } // DECSTR: soft reset
      return;
    }
    if (priv === '?') {
      if (final === 'h' || final === 'l') {
        const on = final === 'h';
        for (const m of ps) {
          if (m === 1049 || m === 1047 || m === 47) this.setAlt(on);
          else if (m === 7) this.autowrap = on;
          else if (m === 2004) this.bracketedPaste = on;
          else if (m === 1) this.appCursor = on;
          else if (m === 25) this.cursorHidden = !on;
          else if (m === 1004) this.focusEvents = on;
        }
      } else if (final === 'u') {
        // "Which keyboard protocol flags are on?" A program (Claude Code at startup) turns the protocol on only when
        // this is answered, and Shift+Enter is a key of its own only with the protocol on.
        this.reply(`\x1b[?${this.kitty}u`);
      }
      return;
    }
    if (final === 'u' && priv) {
      // The kitty keyboard protocol: push (>), pop (<) and set (=) the flags of the screen in use.
      const k = this.kittyNow;
      if (priv === '>') { if (k.stack.length < 32) k.stack.push(p0(0) & 31); }
      else if (priv === '<') { const n = p0(0) > 0 ? p0(0) : 1; if (n > k.stack.length) { k.stack = []; k.base = 0; } else k.stack.length -= n; }
      else if (priv === '=') {
        const flags = p0(0) & 31, how = Number.isNaN(ps[1]) || ps[1] === undefined ? 1 : ps[1];
        const cur = k.stack.length ? k.stack[k.stack.length - 1] : k.base;
        const next = how === 2 ? cur | flags : how === 3 ? cur & ~flags : flags;
        if (k.stack.length) k.stack[k.stack.length - 1] = next; else k.base = next;
      }
      return;
    }
    if (priv === '>') {
      if (final === 'c') this.reply('\x1b[>0;0;0c');
      else if (final === 'm' && p0(0) === 4) this.modifyOtherKeys = Math.max(0, Math.min(2, p0(1))); // xterm modifyOtherKeys
      else if (final === 'n' && p0(0) === 4) this.modifyOtherKeys = 0;
      return;
    }
    if (priv) return;
    if (final !== 'm') this.wrapPending = false;
    switch (final) {
      case 'A': this.y = Math.max(this.y >= this.top ? this.top : 0, this.y - p(0)); return;
      case 'B': this.y = Math.min(this.y <= this.bottom ? this.bottom : this.rows - 1, this.y + p(0)); return;
      case 'C': case 'a': this.x = clampX(this.x + p(0)); return;
      case 'D': this.x = clampX(this.x - p(0)); return;
      case 'E': this.x = 0; this.y = clampY(this.y + p(0)); return;
      case 'F': this.x = 0; this.y = clampY(this.y - p(0)); return;
      case 'G': case '`': this.x = clampX(p(0) - 1); return;
      case 'H': case 'f': this.y = clampY(p(0) - 1); this.x = clampX(p(1) - 1); return;
      case 'd': this.y = clampY(p(0) - 1); return;
      case 'e': this.y = clampY(this.y + p(0)); return;
      case 'I': for (let i = 0; i < p(0); i++) this.control(0x09); return;
      case 'Z': this.x = Math.max(0, (Math.ceil(this.x / 8) - p(0)) * 8); return;
      case 'J': {
        const m = p0(0);
        if (m === 0) { this.eraseCells(this.y, this.x, this.cols); for (let y = this.y + 1; y < this.rows; y++) this.eraseCells(y, 0, this.cols); }
        else if (m === 1) { this.eraseCells(this.y, 0, this.x + 1); for (let y = 0; y < this.y; y++) this.eraseCells(y, 0, this.cols); }
        else if (m === 2) { for (let y = 0; y < this.rows; y++) this.eraseCells(y, 0, this.cols); }
        else if (m === 3) this.history = [];
        return;
      }
      case 'K': {
        const m = p0(0);
        if (m === 0) this.eraseCells(this.y, this.x, this.cols);
        else if (m === 1) this.eraseCells(this.y, 0, this.x + 1);
        else this.eraseCells(this.y, 0, this.cols);
        return;
      }
      case 'X': this.eraseCells(this.y, this.x, this.x + p(0)); return;
      case '@': {
        const r = this.grid[this.y]; const n = Math.min(p(0), this.cols - this.x);
        r.splice(this.x, 0, ...new Array(n).fill(' ')); r.length = this.cols;
        r.pen.splice(this.x, 0, ...new Array(n).fill(this.erasePen())); r.pen.length = this.cols;
        return;
      }
      case 'P': {
        const r = this.grid[this.y]; const n = Math.min(p(0), this.cols - this.x);
        r.splice(this.x, n); r.pen.splice(this.x, n);
        const pen = this.erasePen();
        while (r.length < this.cols) { r.push(' '); r.pen.push(pen); }
        return;
      }
      case 'L': case 'M': {
        if (this.y < this.top || this.y > this.bottom) return;
        const n = Math.min(p(0), this.bottom - this.y + 1);
        for (let i = 0; i < n; i++) {
          if (final === 'L') { this.grid.splice(this.bottom, 1); this.grid.splice(this.y, 0, blank(this.cols, this.erasePen())); }
          else { this.grid.splice(this.y, 1); this.grid.splice(this.bottom, 0, blank(this.cols, this.erasePen())); }
        }
        this.x = 0;
        return;
      }
      case 'S': this.scrollUp(Math.min(p(0), this.rows)); return;
      case 'T': this.scrollDown(Math.min(p(0), this.rows)); return;
      case 'r': {
        const t = p(0) - 1, b = (Number.isNaN(ps[1]) || ps[1] === undefined ? this.rows : ps[1]) - 1;
        if (t < b && b < this.rows) { this.top = t; this.bottom = b; this.x = 0; this.y = 0; }
        return;
      }
      case 's': this.saved = { x: this.x, y: this.y, pen: this.pen }; return;
      case 'u': this.x = this.saved.x; this.y = this.saved.y; if (this.saved.pen) this.pen = this.saved.pen; return;
      case 'm': this.sgr(body); return;
      case 'n':
        if (p0(0) === 5) this.reply('\x1b[0n');
        else if (p0(0) === 6) this.reply(`\x1b[${this.y + 1};${this.x + 1}R`);
        return;
      case 'c': this.reply('\x1b[?62;22c'); return;
      default: return; // t (window ops), h/l (non-private modes)
    }
  }

  /** SGR: colours (16, 256 and true colour, `;` and `:` forms) and bold, italic, underline, inverse. */
  private sgr(body: string): void {
    const parts = body === '' ? ['0'] : body.split(';');
    let { fg, bg, f } = this.pen;
    const byte = (v: unknown) => { const n = Number(v); return Number.isInteger(n) ? Math.max(0, Math.min(255, n)) : 0; };
    const index = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= 255 ? n : -2; };
    const rgb = (r: unknown, g: unknown, b: unknown) => TRUE_COLOR + (byte(r) << 16) + (byte(g) << 8) + byte(b);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.includes(':')) { // 38:2::r:g:b, 38:2:r:g:b, 38:5:n, 4:3 (a curly underline is an underline)
        const sub = part.split(':');
        const c = Number(sub[0]);
        let col = -2;
        if (sub[1] === '5') col = index(sub[2]);
        else if (sub[1] === '2') col = sub.length >= 6 ? rgb(sub[3], sub[4], sub[5]) : rgb(sub[2], sub[3], sub[4]);
        if (c === 38 && col !== -2) fg = col;
        else if (c === 48 && col !== -2) bg = col;
        else if (c === 4) f = sub[1] === '0' ? f & ~UNDERLINE : f | UNDERLINE;
        continue;
      }
      const n = part === '' ? 0 : Number(part);
      if (!Number.isInteger(n)) continue;
      if (n === 38 || n === 48 || n === 58) {
        let col = -2;
        if (parts[i + 1] === '5') { col = index(parts[i + 2]); i += 2; }
        else if (parts[i + 1] === '2') { col = rgb(parts[i + 2], parts[i + 3], parts[i + 4]); i += 4; }
        else break; // malformed: the rest cannot be read safely
        if (col === -2 || n === 58) continue; // 58: the underline's colour, not drawn
        if (n === 38) fg = col; else bg = col;
        continue;
      }
      if (n === 0) { fg = -1; bg = -1; f = 0; }
      else if (n === 1) f |= BOLD;
      else if (n === 2) f |= DIM;
      else if (n === 3) f |= ITALIC;
      else if (n === 4 || n === 21) f |= UNDERLINE;
      else if (n === 7) f |= INVERSE;
      else if (n === 9) f |= STRIKE;
      else if (n === 22) f &= ~(BOLD | DIM);
      else if (n === 29) f &= ~STRIKE;
      else if (n === 23) f &= ~ITALIC;
      else if (n === 24) f &= ~UNDERLINE;
      else if (n === 27) f &= ~INVERSE;
      else if (n >= 30 && n <= 37) fg = n - 30;
      else if (n === 39) fg = -1;
      else if (n >= 40 && n <= 47) bg = n - 40;
      else if (n === 49) bg = -1;
      else if (n >= 90 && n <= 97) fg = n - 90 + 8;
      else if (n >= 100 && n <= 107) bg = n - 100 + 8;
    }
    const p = this.pen;
    if (fg !== p.fg || bg !== p.bg || f !== p.f) this.pen = fg === -1 && bg === -1 && f === 0 ? DEFAULT_PEN : { fg, bg, f };
  }

  /**
   * Bytes that draw this screen again, with its colours and styles, on a terminal that attaches now (revision 11): the
   * main screen, and over it the alternate one when the program uses it; the scroll region, autowrap, the cursor (a
   * wrap that is due stays due) and the pen the next character is drawn in. A program's own redraw is then not needed.
   * The modes (modeReplay) are not part of it.
   */
  repaint(): string {
    const at = (y: number, x: number) => `\x1b[${y + 1};${x + 1}H`;
    let out = '\x1b[0m\x1b[r\x1b[?7h\x1b[H\x1b[2J' + this.drawRows(this.main);
    if (this.altBuf) out += at(this.saved.y, this.saved.x) + '\x1b[0m\x1b[?1049h' + this.drawRows(this.altBuf);
    if (this.top !== 0 || this.bottom !== this.rows - 1) out += `\x1b[${this.top + 1};${this.bottom + 1}r`;
    if (!this.autowrap) out += '\x1b[?7l';
    const r = this.grid[this.y];
    if (this.wrapPending && this.autowrap && r && r[this.x] && r[this.x] !== '' && charWidth(r[this.x].codePointAt(0)!) === 1) {
      // Writing the last cell again leaves the terminal with the same wrap due as the program's.
      out += at(this.y, this.x) + penSgr(r.pen[this.x]) + r[this.x];
    } else out += at(this.y, this.x);
    return out + penSgr(this.pen);
  }

  private drawRows(rows: Row[]): string {
    let out = '';
    for (let y = 0; y < rows.length; y++) {
      const r = rows[y];
      let end = r.length;
      while (end > 0 && (r[end - 1] === ' ' || r[end - 1] === '') && r.pen[end - 1] === DEFAULT_PEN) end--;
      if (!end) continue;
      out += `\x1b[${y + 1};1H`;
      let pen: Pen | null = null;
      for (let x = 0; x < end; x++) {
        const c = r[x];
        if (c === '') continue; // the right half of a wide character
        const p = r.pen[x];
        if (pen === null || (p !== pen && (p.fg !== pen.fg || p.bg !== pen.bg || p.f !== pen.f))) { out += penSgr(p); pen = p; }
        out += c;
      }
      out += '\x1b[0m';
    }
    return out;
  }

  /**
   * The visible screen with its colours: per row, the runs of cells that share a style, left to right. The right half
   * of a wide character adds nothing (the character itself takes two columns). Trailing cells that show nothing (a
   * space with no background, underline or inverse) are left out, so an empty row is [].
   * Used to check that a replay on attach (`repaint`) draws the very same screen.
   */
  styled(): ScreenRun[][] {
    const shown = SHOWN;
    return this.grid.map((r) => {
      let end = r.length;
      while (end > 0) {
        const c = r[end - 1], p = r.pen[end - 1];
        if ((c === ' ' || c === '') && p.bg === -1 && !(p.f & (UNDERLINE | INVERSE))) end--;
        else break;
      }
      const runs: ScreenRun[] = [];
      let cur: Pen | null = null, text = '';
      const flush = () => {
        if (!cur || !text) return;
        const run: ScreenRun = { t: text };
        const fg = colorHex(cur.fg), bg = colorHex(cur.bg);
        if (fg) run.fg = fg;
        if (bg) run.bg = bg;
        if (cur.f & BOLD) run.b = true;
        if (cur.f & ITALIC) run.i = true;
        if (cur.f & UNDERLINE) run.u = true;
        if (cur.f & INVERSE) run.inv = true;
        runs.push(run);
      };
      for (let x = 0; x < end; x++) {
        const c = r[x];
        if (c === '') continue;
        const p = r.pen[x];
        if (!cur || (p !== cur && (p.fg !== cur.fg || p.bg !== cur.bg || (p.f & shown) !== (cur.f & shown)))) { flush(); cur = p; text = ''; }
        text += c;
      }
      flush();
      return runs;
    });
  }
}
