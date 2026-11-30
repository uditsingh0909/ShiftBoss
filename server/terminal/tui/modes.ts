// Terminal modes. A program in a pane asks its terminal for things (bracketed paste, application cursor keys, a
// keyboard protocol): the TUI reads those requests out of the pane's output (ModeTracker) and sets them on the outer
// terminal for the pane that has the focus (desiredOuter, outerSeq), so that Shift+Enter and paste reach the program
// the way they would without the TUI in between. On exit every one of them is undone. The program's mouse requests
// are kept too, but never set on the outer terminal as they are: the outer mouse is the TUI's own, and it passes
// clicks inside the focused pane on to a program that asked for them (mouse.ts). Pure, unit tested
// (test/tui.test.ts).

export interface PaneModes {
  bracketedPaste: boolean;
  /** DECCKM (?1): arrows as ESC O A. */
  appCursor: boolean;
  /** DECKPAM (ESC =). */
  appKeypad: boolean;
  /** ?1004: focus in and out reports. */
  focusEvents: boolean;
  /** ?25 off. */
  cursorHidden: boolean;
  /** Kitty keyboard protocol flags now in force (0 = the legacy keyboard). */
  kitty: number;
  /** xterm modifyOtherKeys level (CSI > 4 ; n m). */
  modifyOtherKeys: number;
  /** DECSCUSR (CSI n SP q): 0 = the terminal's own. */
  cursorStyle: number;
  altScreen: boolean;
  /** Which mouse reports the program asked for: MOUSE_* bits (?9, ?1000, ?1002, ?1003). 0 = none. */
  mouse: number;
  /** How it wants them written: ?1006 (SGR), ?1015 (urxvt), ?1005 (UTF-8). None of them is the old X10 form. */
  mouseSgr: boolean; mouseUrxvt: boolean; mouseUtf8: boolean;
  /** ?1007: on the alternate screen, the wheel sends arrow keys to a program that did not ask for the mouse. On unless turned off. */
  altScroll: boolean;
}

/** ?9: presses only. ?1000: presses, releases and the wheel. ?1002: also the pointer moving with a button held. ?1003: every move. */
export const MOUSE_X10 = 1, MOUSE_CLICK = 2, MOUSE_DRAG = 4, MOUSE_ANY = 8;
const MOUSE_BITS: Record<number, number> = { 9: MOUSE_X10, 1000: MOUSE_CLICK, 1002: MOUSE_DRAG, 1003: MOUSE_ANY };

export const NO_MODES: PaneModes = { bracketedPaste: false, appCursor: false, appKeypad: false, focusEvents: false, cursorHidden: false, kitty: 0, modifyOtherKeys: 0, cursorStyle: 0, altScreen: false, mouse: 0, mouseSgr: false, mouseUrxvt: false, mouseUtf8: false, altScroll: true };

/** Has the program asked for the mouse at all? */
export const wantsMouse = (m: PaneModes | null | undefined): boolean => !!m && m.mouse !== 0;

interface KittyStack { base: number; stack: number[] }

/** From this revision on the host says a pane's real modes first on attach (its `modeReplay`): nothing is guessed. */
export const HOST_SAYS_MODES = 5;

/**
 * What a pane's program is taken to have asked for before the TUI attached, with a host older than revision 5.
 * Such a host replays the screen as text (plus bracketed paste), so modes set earlier are not seen, and Claude
 * Code sets its own once, at startup: it hides the cursor (it draws its own) and asks for focus reports. Anything
 * it sets again later replaces the guess. The keyboard protocol is not guessed. A newer host needs no guess: the
 * first output after attach starts with the modes the program really asked for.
 */
export function seedModes(agent: string | undefined, hostRevision = 0): Partial<PaneModes> {
  if (hostRevision >= HOST_SAYS_MODES) return {};
  return agent === 'claude' ? { cursorHidden: true, focusEvents: true } : {};
}

/** Follows one pane's output and keeps the modes its program asked for. Sequences may be split across chunks. */
export class ModeTracker {
  modes: PaneModes;
  constructor(seed: Partial<PaneModes> = {}) { this.modes = { ...NO_MODES, ...seed }; }
  private state: 'ground' | 'esc' | 'csi' | 'str' = 'ground';
  private seq = '';
  private strEsc = false;
  private kittyMain: KittyStack = { base: 0, stack: [] };
  private kittyAlt: KittyStack = { base: 0, stack: [] };

  /**
   * Feed pane output. Returns how many times the program asked for the keyboard protocol flags (CSI ? u): the
   * emulator does not know that question, so the TUI answers it (see kittyReply).
   */
  feed(data: Uint8Array): { kittyQueries: number } {
    let kittyQueries = 0;
    for (let i = 0; i < data.length; i++) {
      const b = data[i];
      switch (this.state) {
        case 'ground':
          if (b === 0x1b) this.state = 'esc';
          break;
        case 'esc':
          if (b === 0x5b) { this.state = 'csi'; this.seq = ''; }
          else if (b === 0x5d || b === 0x50 || b === 0x5e || b === 0x5f || b === 0x58) { this.state = 'str'; this.strEsc = false; } // OSC, DCS, PM, APC, SOS
          else if (b === 0x1b) { /* still an escape */ }
          else {
            if (b === 0x3d) this.modes.appKeypad = true; // ESC =
            else if (b === 0x3e) this.modes.appKeypad = false; // ESC >
            else if (b === 0x63) this.reset(); // RIS
            this.state = 'ground';
          }
          break;
        case 'csi':
          if (b >= 0x20 && b <= 0x3f) { if (this.seq.length < 64) this.seq += String.fromCharCode(b); }
          else if (b >= 0x40 && b <= 0x7e) { if (this.csi(this.seq, String.fromCharCode(b))) kittyQueries++; this.state = 'ground'; }
          else if (b === 0x1b) this.state = 'esc';
          else if (b === 0x18 || b === 0x1a) this.state = 'ground'; // CAN, SUB
          break;
        case 'str':
          if (b === 0x07 || (this.strEsc && b === 0x5c)) this.state = 'ground';
          else if (this.strEsc && b !== 0x1b) { this.strEsc = false; if (b === 0x5b) { this.state = 'csi'; this.seq = ''; } else this.state = 'ground'; }
          else this.strEsc = b === 0x1b;
          break;
      }
    }
    return { kittyQueries };
  }

  private get kittyNow(): KittyStack { return this.modes.altScreen ? this.kittyAlt : this.kittyMain; }
  private syncKitty(): void { const k = this.kittyNow; this.modes.kitty = k.stack.length ? k.stack[k.stack.length - 1] : k.base; }

  private reset(): void {
    this.modes = { ...NO_MODES };
    this.kittyMain = { base: 0, stack: [] }; this.kittyAlt = { base: 0, stack: [] };
  }

  /** One CSI sequence. True when it is the keyboard protocol question. */
  private csi(params: string, final: string): boolean {
    const m = this.modes;
    const prefix = /^[<=>?]/.test(params) ? params[0] : '';
    const inter = params.replace(/^[<=>?]/, '').replace(/[0-9;:]/g, '');
    const nums = params.replace(/^[<=>?]/, '').replace(/[^0-9;]/g, '').split(';').map((v) => (v === '' ? NaN : parseInt(v, 10)));
    if (prefix === '?' && (final === 'h' || final === 'l') && !inter) {
      const on = final === 'h';
      for (const n of nums) {
        if (n === 1) m.appCursor = on;
        else if (n === 25) m.cursorHidden = !on;
        else if (n === 1004) m.focusEvents = on;
        else if (n === 2004) m.bracketedPaste = on;
        else if (n === 47 || n === 1047 || n === 1049) { m.altScreen = on; this.syncKitty(); }
        else if (MOUSE_BITS[n]) m.mouse = on ? m.mouse | MOUSE_BITS[n] : m.mouse & ~MOUSE_BITS[n];
        else if (n === 1006) m.mouseSgr = on;
        else if (n === 1015) m.mouseUrxvt = on;
        else if (n === 1005) m.mouseUtf8 = on;
        else if (n === 1007) m.altScroll = on;
      }
      return false;
    }
    if (final === 'u' && !inter) {
      const k = this.kittyNow;
      if (prefix === '?') return true;
      if (prefix === '>') { if (k.stack.length < 32) k.stack.push(Number.isFinite(nums[0]) ? nums[0] & 31 : 0); }
      else if (prefix === '<') {
        const n = Number.isFinite(nums[0]) && nums[0] > 0 ? nums[0] : 1;
        if (n > k.stack.length) { k.stack = []; k.base = 0; } else k.stack.length -= n; // popping past the bottom resets
      } else if (prefix === '=') {
        const flags = Number.isFinite(nums[0]) ? nums[0] & 31 : 0;
        const how = Number.isFinite(nums[1]) ? nums[1] : 1;
        const cur = k.stack.length ? k.stack[k.stack.length - 1] : k.base;
        const next = how === 2 ? cur | flags : how === 3 ? cur & ~flags : flags;
        if (k.stack.length) k.stack[k.stack.length - 1] = next; else k.base = next;
      } else return false;
      this.syncKitty();
      return false;
    }
    if (prefix === '>' && final === 'm' && !inter && nums[0] === 4) { m.modifyOtherKeys = Number.isFinite(nums[1]) ? Math.max(0, Math.min(2, nums[1])) : 0; return false; }
    if (prefix === '>' && final === 'n' && !inter && nums[0] === 4) { m.modifyOtherKeys = 0; return false; }
    if (!prefix && final === 'q' && inter === ' ') { m.cursorStyle = Number.isFinite(nums[0]) ? Math.max(0, Math.min(6, nums[0])) : 0; return false; }
    if (!prefix && final === 'p' && inter === '!') { m.appCursor = false; m.appKeypad = false; m.cursorHidden = false; return false; } // DECSTR
    return false;
  }
}

/** The answer to a program's "which keyboard protocol flags are on?" (CSI ? u). */
export const kittyReply = (flags: number) => `\x1b[?${flags}u`;

/**
 * What the TUI has set on the outer terminal. `mouse` is the TUI's own reporting: 'drag' is clicks, the wheel and
 * the pointer moving with a button held; 'any' adds every move, only while the focused pane's program asked for that.
 */
export type OuterMouse = 'off' | 'drag' | 'any';
export interface OuterModes {
  bracketedPaste: boolean; appCursor: boolean; appKeypad: boolean; focusEvents: boolean; cursorHidden: boolean;
  kitty: number; modifyOtherKeys: number; cursorStyle: number; mouse: OuterMouse;
}

/** The outer terminal as the TUI found it (as far as it assumes) and as it leaves it. */
export const OUTER_BASE: OuterModes = { bracketedPaste: false, appCursor: false, appKeypad: false, focusEvents: false, cursorHidden: false, kitty: 0, modifyOtherKeys: 0, cursorStyle: 0, mouse: 'off' };

/**
 * What the outer terminal should be set to. With keys going to a pane, that pane's modes; while one of the TUI's
 * own screens has the keyboard (after the prefix, a list, scrollback), a plain keyboard. Bracketed paste stays on
 * always, so a paste can be told from typing and can never trigger a prefix command; the markers are passed on only
 * to a program that asked for them (keys.ts, inputMessages).
 */
export function desiredOuter(pane: PaneModes | null, ui: { passthrough: boolean; mouse: boolean; cursor: boolean; /** Windows: no kitty keyboard flags pushed (the console does not keep them), and focus reports always on, so the mouse can be set again when the window comes back. */ windows?: boolean }): OuterModes {
  const p = ui.passthrough && pane ? pane : null;
  return {
    bracketedPaste: true,
    appCursor: !!p?.appCursor, appKeypad: !!p?.appKeypad, focusEvents: !!p?.focusEvents || (!!ui.windows && ui.mouse),
    cursorHidden: !ui.cursor || !!p?.cursorHidden,
    kitty: ui.windows ? 0 : p?.kitty ?? 0, modifyOtherKeys: p?.modifyOtherKeys ?? 0,
    cursorStyle: p?.cursorStyle ?? 0,
    // Every move, always (as the terminal people come from does): what is under the pointer lights up.
    mouse: !ui.mouse ? 'off' : 'any',
  };
}

/** The bytes that move the outer terminal from one set of modes to another. '' when they are the same. */
export function outerSeq(from: OuterModes, to: OuterModes): string {
  let s = '';
  const dec = (n: number, on: boolean) => `\x1b[?${n}${on ? 'h' : 'l'}`;
  if (from.bracketedPaste !== to.bracketedPaste) s += dec(2004, to.bracketedPaste);
  if (from.appCursor !== to.appCursor) s += dec(1, to.appCursor);
  if (from.appKeypad !== to.appKeypad) s += to.appKeypad ? '\x1b=' : '\x1b>';
  if (from.focusEvents !== to.focusEvents) s += dec(1004, to.focusEvents);
  if (from.mouse !== to.mouse) {
    // Turning ?1003 off turns all reporting off in some terminals, so the other two are set again after it.
    if (to.mouse === 'off') s += '\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l';
    else if (to.mouse === 'any') s += (from.mouse === 'off' ? '\x1b[?1000h\x1b[?1002h' : '') + '\x1b[?1003h\x1b[?1006h';
    else s += (from.mouse === 'any' ? '\x1b[?1003l' : '') + '\x1b[?1000h\x1b[?1002h\x1b[?1006h';
  }
  if (from.kitty !== to.kitty) {
    // One entry of ours on the terminal's stack while flags are on: pushed, changed in place, popped.
    if (!from.kitty) s += `\x1b[>${to.kitty}u`;
    else if (!to.kitty) s += '\x1b[<u';
    else s += `\x1b[=${to.kitty};1u`;
  }
  if (from.modifyOtherKeys !== to.modifyOtherKeys) s += `\x1b[>4;${to.modifyOtherKeys}m`;
  if (from.cursorStyle !== to.cursorStyle) s += `\x1b[${to.cursorStyle} q`;
  if (from.cursorHidden !== to.cursorHidden) s += dec(25, !to.cursorHidden);
  return s;
}
