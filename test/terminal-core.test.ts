// The built-in terminal core (server/terminal/builtin/, docs/TERMINAL-CORE.md): its pure rules, and one run of the
// real thing: a detached host, a pty running a stand-in for Claude Code, prompts, screen reads, status, the
// permission guard, and a second process finding the session after the first one is gone.
import { checkShell, runTerminalCheck, terminalProven, writeCheckMark } from '../server/terminal/builtin/check';
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitDetach, stopLine, terminalCmd } from '../server/terminal/builtin/attach';
import { BuiltinDriver, claudeArgv, hostCommand, paneAgentForTabs, pickWorkspace, placeByLabels, rootStart, startHostWindows, stripTitle, tabsOfFolder, wmiStartArgs } from '../server/terminal/builtin/driver';
import { hostJobLabel, hostJobPlist, SERVICE_LABEL, staleHostJobs, startHostLaunchd, STALE_JOB_MS, useLaunchd } from '../server/terminal/builtin/macspawn';
import { interruptedExit, jobKillsOnClose, KILL_ON_JOB_CLOSE, windowsStartOrder } from '../server/terminal/builtin/winsys';
import pkg from '../package.json';
import { HOOK_COMMAND, HOOK_COMMAND_PS, HOOK_EVENTS_WINDOWS, hookSettings, isInterruptKey, keyBytes, paneEnv, PARENT_SESSION_VARS, promptBytes, TerminalHost } from '../server/terminal/builtin/host';
import { CHOOSE_REVISION, dataFrame, LineReader, ensureDir, FORM_REVISION, HOST_REVISION, STYLED_REVISION, TEMP_REVISION, HostConnection, hostNotice, pidAlive, pipeNonce, privateDirProblem, readHostInfo, shortSocketDir, socketPath, socketProblem, tokenMatches } from '../server/terminal/builtin/protocol';
import { historyFiles, historyToDrop, isSessionId, keepBefore, keepPrevious, knownModel, LAYOUT_KEEP, LAYOUT_KEEP_EVERY_MS, LAYOUT_MAX_PANES, layoutHistoryDir, layoutLoss, layoutPanes, layoutText, newestGoodLayout, parseLayout, readLayout, restorePlan, resumeCommand, sessionName, writeLayout, type Layout } from '../server/terminal/builtin/layout';
import { pathWithout, SHIM_EXIT, SHIM_START, shimCmd, shimEnv, shimScript, shQuote, userShell, writeShim } from '../server/terminal/builtin/shell';
import { paneStatus, parseHookLines, readScreen, screenSignals, sessionOver } from '../server/terminal/builtin/status';
import { readFormPage, readPrompt } from '../server/terminal/prompt';
import { formOf, isPageOf } from '../server/terminal/form';
import { charWidth, colorHex, Screen } from '../server/terminal/builtin/vt';
import { cleanLine, closeRefusal, firstPane, folderLabel, moveTo, parseLsofCwd, tabNumbers, workspaceByLabel, workspaceFolder, workspaceForFolder, workspaceLabel } from '../server/terminal/builtin/workspaces';
import { windowCommands } from '../server/terminal/builtin/window';
import { loadConfig } from '../server/config';
import { checkRuntimeSync, createDriver, PaneBlockedError, refuseKeys, terminalKind, terminalMode, type SpawnAgentOptions, type TerminalAgent } from '../server/terminal/driver';
import { BUILTIN_RETRY_MS, CombinedDriver, isBuiltinId, LEGACY_RETRY_MS, type BuiltinLike } from '../server/terminal/combined';

// ---------- screens Claude Code really draws (captured from v2, folders and paths replaced) ----------

const TRUST_SCREEN = `
────────────────────────────────────────────────────────────
 Accessing workspace:

 /path/to/project

 Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source
 project, or work from your team). If not, take a moment to review what's in this folder first.

 Claude Code'll be able to read, edit, and execute files here.

 Security guide

 ❯ No, exit
   Yes, I trust this folder

 Enter to confirm · Esc to cancel`;

const BASH_PROMPT = `● Bash(touch probe-file.txt)
  ⎿  Waiting…

────────────────────────────────────────────────────────────
 Bash command
 Create empty probe-file.txt in the working directory
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 touch probe-file.txt
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /path/to/project from this project
   3. No

 Esc to cancel · Tab to amend`;

const EDIT_PROMPT = ` Edit file
 src/app.ts
 Do you want to make this edit to app.ts?
 ❯ 1. Yes
   2. Yes, allow all edits during this session (shift+tab)
   3. No, and tell Claude what to do differently (esc)`;

const READY = ` ▐▛███▜▌   Claude Code v2
▝▜█████▛▘  Haiku · Claude Team

────────────────────────────────────────────────────────────
❯ Try "refactor <filepath>"
────────────────────────────────────────────────────────────
  ⏸ manual mode on · ← for agents`;

const WORKING = `❯ fix the login bug

✻ Thinking… (12s · ↑ 1.2k tokens · esc to interrupt)

────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────`;

// First-run and sign-in screens (Claude Code v2 wording, as drawn before the input box exists).
const THEME_SCREEN = ` Welcome to Claude Code

 Let's get started.

 Choose the text style that looks best with your terminal
 To change this later, run /theme

 ❯ 1. Dark mode ✔
   2. Light mode
   3. Dark mode (colorblind-friendly)
   4. Light mode (colorblind-friendly)
   5. Dark mode (ANSI colors only)
   6. Light mode (ANSI colors only)`;

const LOGIN_SCREEN = ` Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.

 Select login method:

 ❯ 1. Claude account with subscription · Pro, Max, Team, or Enterprise

   2. Anthropic Console account · API usage billing

   3. 3rd-party platform · Amazon Bedrock, Microsoft Foundry, or Vertex AI`;

const PASTE_CODE_SCREEN = ` Opening browser to sign in…

 Browser didn't open? Use the url below to sign in:

 https://claude.ai/oauth/authorize?code=true&client_id=...

 Paste code here if prompted >`;

const LOGIN_OK_SCREEN = ` Login successful. Press Enter to continue…`;

const SECURITY_NOTES_SCREEN = ` Security notes:

 1. Claude can make mistakes
    You should always review Claude's responses, especially when
    running code.

 2. Due to prompt injection risks, only use it with code you trust
    For more details see:
    https://docs.claude.com/s/claude-code-security

 Press Enter to continue…`;

const TERMINAL_SETUP_SCREEN = ` Use Claude Code's terminal setup?

 For the optimal coding experience, enable the recommended settings
 for your terminal: Shift+Enter for newlines

 ❯ 1. Yes, use recommended settings
   2. No, maybe later with /terminal-setup

 Enter to confirm · Esc to skip`;

const API_KEY_SCREEN = ` Detected a custom API key in your environment

 ANTHROPIC_API_KEY: sk-ant-...XXXX

 Do you want to use this API key?

   1. Yes
 ❯ 2. No (recommended)

 Enter to confirm · Esc to cancel`;

const TERMS_SCREEN = ` Updates to Consumer Terms and Policies

 We've updated our Consumer Terms and Privacy Policy. Please review them at
 https://www.anthropic.com/legal/consumer-terms

 ❯ 1. Accept and continue
   2. Not now`;

const BYPASS_SCREEN = ` WARNING: Claude Code running in Bypass Permissions mode

 In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous
 commands.

 ❯ 1. No, exit
   2. Yes, I accept

 Enter to confirm · Esc to exit`;

/** A normal session whose conversation happens to quote those words: its input box is on screen. */
const CHAT_ABOUT_LOGIN = `❯ how does the login flow work?

● The CLI shows "Select login method:" and then "Press Enter to continue…"; users must accept the Terms of Service.

────────────────────────────────────────────────────────────
❯
────────────────────────────────────────────────────────────
  ? for shortcuts`;

describe('binary frames (revision 11): a pane\'s output without base64 in JSON', () => {
  test('lines and frames, in any mix, split anywhere: each comes out whole and in order; any byte in a frame', () => {
    const payload = new Uint8Array(300).map((_, i) => i % 256); // every byte value, newlines and zeros included
    const stream = Buffer.concat([Buffer.from('{"re":1,"ok":true}\n'), dataFrame(payload), Buffer.from('{"ev":"exit","code":0,"t":"é漢"}\n'), dataFrame(new Uint8Array(0)), dataFrame(Buffer.from('x'))]);
    for (const cut of [1, 2, 3, 5, 7, 64, stream.length]) {
      const got: any[] = [];
      const r = new LineReader((m) => got.push(m));
      for (let i = 0; i < stream.length; i += cut) r.push(stream.subarray(i, i + cut));
      expect(got.length).toBe(5);
      expect(got[0]).toEqual({ re: 1, ok: true });
      expect([...got[1].bytes]).toEqual([...payload]);
      expect(got[2]).toEqual({ ev: 'exit', code: 0, t: 'é漢' });
      expect(got[3].bytes.length).toBe(0);
      expect(Buffer.from(got[4].bytes).toString()).toBe('x');
    }
    // a length past the limit is a peer gone mad: dropped, and what follows is read again
    const bad: any[] = [];
    const r = new LineReader((m) => bad.push(m));
    const head = Buffer.alloc(5); head.writeUInt32LE(0xffffffff, 1);
    r.push(head); r.push(Buffer.from('{"ok":1}\n'));
    expect(bad).toEqual([{ ok: 1 }]);
  });
});

describe('Screen (headless VT)', () => {
  test('repaint draws the screen again with its colours, styles, cursor and pen (revision 11: attach without a redraw)', () => {
    const s = new Screen(30, 6);
    s.write('\x1b[1;31mred bold\x1b[0m plain \x1b[2mdim\x1b[22m \x1b[38;2;10;20;30;48;5;200mtc\x1b[0m\r\n');
    s.write('wide 漢字 é\r\n\x1b[7minv\x1b[0m\x1b[44m   \x1b[0m\r\n');
    s.write('\x1b[3;4mnext');
    const t = new Screen(30, 6);
    t.write(s.repaint());
    expect(t.lines()).toEqual(s.lines());
    expect(t.styled()).toEqual(s.styled());
    expect(t.cursor).toEqual(s.cursor);
    // The pen carries on: what the program prints next looks the same on both.
    s.write(' more'); t.write(' more');
    expect(t.styled()).toEqual(s.styled());
    expect(s.repaint()).toContain('\x1b[0;2m'); // dim is kept for the replay
  });

  test('repaint: the alternate screen over the main one, the scroll region, a wrap that is due', () => {
    const s = new Screen(10, 5);
    s.write('main text\r\nsecond');
    s.write('\x1b[?1049h\x1b[32mfull view\x1b[0m\x1b[2;4r\x1b[5;1H0123456789');
    const t = new Screen(10, 5);
    t.write(s.repaint());
    expect(t.alternate).toBe(true);
    expect(t.lines()).toEqual(s.lines());
    expect(t.styled()).toEqual(s.styled());
    // The wrap stays due: the next character goes to a new line on both.
    s.write('X'); t.write('X');
    expect(t.lines()).toEqual(s.lines());
    // The program leaves the alternate screen: its main screen is there under it.
    s.write('\x1b[?1049l'); t.write('\x1b[?1049l');
    expect(t.lines()).toEqual(s.lines());
    expect(t.lines()[0]).toBe('main text');
  });

  test('prints, wraps and returns text without trailing blanks', () => {
    const s = new Screen(10, 4);
    s.write('hello\r\nworld 1234567');
    expect(s.lines()).toEqual(['hello', 'world 1234', '567', '']);
    expect(s.text()).toEqual(['hello', 'world 1234', '567']);
  });

  test('scrolls into history and recent() reads the tail', () => {
    const s = new Screen(20, 3);
    for (let i = 1; i <= 6; i++) s.write(`line ${i}\r\n`);
    expect(s.history).toEqual(['line 1', 'line 2', 'line 3', 'line 4']);
    expect(s.recent(2)).toBe('line 5\nline 6');
  });

  test('cursor moves and erases, the way an Ink TUI redraws', () => {
    const s = new Screen(20, 5);
    s.write('status: old\r\nfooter\r\n');
    s.write('\x1b[2A\r\x1b[2Kstatus: new\r\n\x1b[2Kfooter 2');
    expect(s.lines().slice(0, 2)).toEqual(['status: new', 'footer 2']);
    s.write('\x1b[1;1H\x1b[J');
    expect(s.text()).toEqual([]);
  });

  test('the alternate screen is not kept in scrollback and restores the main one', () => {
    const s = new Screen(20, 3);
    s.write('main text');
    s.write('\x1b[?1049h\x1b[Hfull screen app');
    expect(s.lines()[0]).toBe('full screen app');
    s.write('\x1b[?1049l');
    expect(s.lines()[0]).toBe('main text');
  });

  test('wide characters take two cells, combining marks none', () => {
    expect(charWidth('漢'.codePointAt(0)!)).toBe(2);
    expect(charWidth('✅'.codePointAt(0)!)).toBe(2);
    expect(charWidth('⏺'.codePointAt(0)!)).toBe(1);
    expect(charWidth(0x301)).toBe(0);
    const s = new Screen(6, 2);
    s.write('漢字ab');
    expect(s.lines()[0]).toBe('漢字ab');
    expect(s.cursor.x).toBe(5);
  });

  test('UTF-8 split across chunks, OSC title, bracketed paste mode', () => {
    const s = new Screen(20, 2);
    const bytes = new TextEncoder().encode('❯ ok');
    s.write(bytes.subarray(0, 2)); s.write(bytes.subarray(2));
    expect(s.lines()[0]).toBe('❯ ok');
    s.write('\x1b]0;✳ Fix login\x07');
    expect(s.title).toBe('✳ Fix login');
    expect(stripTitle(s.title)).toBe('Fix login');
    expect(s.bracketedPaste).toBe(false);
    s.write('\x1b[?2004h');
    expect(s.bracketedPaste).toBe(true);
  });

  test('answers cursor-position and device-attribute queries so TUIs do not hang', () => {
    const s = new Screen(20, 5);
    const replies: string[] = [];
    s.reply = (r) => replies.push(r);
    s.write('abc\x1b[6n\x1b[c');
    expect(replies).toEqual(['\x1b[1;4R', '\x1b[?62;22c']);
  });

  test('resizing keeps the cursor row visible and pushes the rest to history', () => {
    const s = new Screen(10, 4);
    s.write('a\r\nb\r\nc\r\nd');
    s.resize(8, 2);
    expect(s.lines()).toEqual(['c', 'd']);
    expect(s.history).toEqual(['a', 'b']);
  });

  test('a pane made shorter keeps its text: the empty rows below the cursor go first', () => {
    // a shell with two lines of output and its prompt, in a tall pane
    const s = new Screen(40, 30);
    s.write('$ ls\r\nREADME.md  src\r\n$ ');
    s.resize(40, 12);
    expect(s.lines().slice(0, 3)).toEqual(['$ ls', 'README.md  src', '$']);
    expect(s.history).toEqual([]); // nothing was pushed out of sight
    expect(s.cursor).toEqual({ x: 2, y: 2 });
    s.resize(40, 3); // exactly as tall as the text
    expect(s.lines()).toEqual(['$ ls', 'README.md  src', '$']);
    s.resize(40, 2); // shorter than the text: now the top line leaves, into the scrollback
    expect(s.lines()).toEqual(['README.md  src', '$']);
    expect(s.history).toEqual(['$ ls']);
    expect(s.cursor).toEqual({ x: 2, y: 1 });
    // text below the cursor is kept before text above it is: only empty rows are dropped from the bottom
    const t = new Screen(20, 6);
    t.write('one\r\ntwo\r\nthree\r\nfour\x1b[2;1H');
    t.resize(20, 4);
    expect(t.lines()).toEqual(['one', 'two', 'three', 'four']);
    t.resize(20, 3);
    expect(t.lines()).toEqual(['two', 'three', 'four']);
    expect(t.history).toEqual(['one']);
  });

  test('a pane made taller again gets its lines back from the scrollback when the cursor is on the last row', () => {
    const s = new Screen(20, 4);
    s.write('a\r\nb\r\n世界 c\r\nd');
    s.resize(20, 2);
    expect(s.lines()).toEqual(['世界 c', 'd']);
    s.resize(20, 4);
    expect(s.lines()).toEqual(['a', 'b', '世界 c', 'd']);
    expect(s.history).toEqual([]);
    expect(s.cursor).toEqual({ x: 1, y: 3 });
    s.resize(20, 6); // nothing left in the scrollback: empty rows below
    expect(s.lines()).toEqual(['a', 'b', '世界 c', 'd', '', '']);
    // with empty rows below the cursor the screen grows downwards and the scrollback stays where it is
    const t = new Screen(20, 3);
    t.write('1\r\n2\r\n3\r\n4\x1b[1;1H');
    expect(t.history).toEqual(['1']);
    t.resize(20, 5);
    expect(t.lines()).toEqual(['2', '3', '4', '', '']);
    expect(t.history).toEqual(['1']);
  });

  test('the alternate screen is resized without touching the scrollback, and the main screen behind it keeps its text', () => {
    const s = new Screen(20, 6);
    s.write('main 1\r\nmain 2\x1b[?1049h\x1b[Halt top\x1b[6;1Halt bottom');
    s.resize(20, 3);
    expect(s.lines()).toEqual(['', '', 'alt bottom']);
    expect(s.history).toEqual([]);
    s.write('\x1b[?1049l');
    expect(s.lines()).toEqual(['main 1', 'main 2', '']);
  });

  test('the modes a program asked for are kept, and replayed for a terminal that attaches later', () => {
    const s = new Screen(20, 5);
    expect(s.modes).toEqual({ bracketedPaste: false, appCursor: false, appKeypad: false, focusEvents: false, cursorHidden: false, kitty: 0, modifyOtherKeys: 0, cursorStyle: 0 });
    expect(s.modeReplay()).toBe('\x1b[?2004l\x1b[?1l\x1b>\x1b[?1004l\x1b[?25h'); // every on/off mode said outright
    s.write('\x1b[?2004h\x1b[?1h\x1b=\x1b[?1004h\x1b[?25l\x1b[>1u\x1b[>4;2m\x1b[5 q');
    expect(s.modes).toEqual({ bracketedPaste: true, appCursor: true, appKeypad: true, focusEvents: true, cursorHidden: true, kitty: 1, modifyOtherKeys: 2, cursorStyle: 5 });
    expect(s.modeReplay()).toBe('\x1b[?2004h\x1b[?1h\x1b=\x1b[?1004h\x1b[?25l\x1b[>1u\x1b[>4;2m\x1b[5 q');
    // a second screen fed the replay ends in the same modes: what the full-screen view's own tracker does
    const again = new Screen(20, 5); again.write(s.modeReplay());
    expect(again.modes).toEqual(s.modes);
    // the keyboard flags: pushed, set, popped; the alternate screen has a stack of its own
    s.write('\x1b[=5;1u'); expect(s.kitty).toBe(5);
    s.write('\x1b[=2;2u'); expect(s.kitty).toBe(7);
    s.write('\x1b[=4;3u'); expect(s.kitty).toBe(3);
    s.write('\x1b[>8u'); expect(s.kitty).toBe(8);
    s.write('\x1b[?1049h'); expect(s.kitty).toBe(0);
    s.write('\x1b[>1u'); expect(s.kitty).toBe(1);
    s.write('\x1b[?1049l'); expect(s.kitty).toBe(8);
    s.write('\x1b[<u'); expect(s.kitty).toBe(3);
    s.write('\x1b[<9u'); expect(s.kitty).toBe(0); // popping past the bottom resets
    s.write('\x1b[>4n\x1b[0 q\x1b[!p');
    expect(s.modes).toMatchObject({ modifyOtherKeys: 0, cursorStyle: 0, appCursor: false, appKeypad: false, cursorHidden: false, bracketedPaste: true, focusEvents: true });
    s.write('\x1bc'); // a full reset
    expect(s.modes).toEqual(new Screen(20, 5).modes);
  });

  test('"which keyboard flags are on?" is answered with the flags in force, so the program turns the protocol on', () => {
    const s = new Screen(20, 5);
    const replies: string[] = [];
    s.reply = (r) => replies.push(r);
    s.write('\x1b[?u\x1b[c'); // what Claude Code asks at startup: the flags, then device attributes
    expect(replies).toEqual(['\x1b[?0u', '\x1b[?62;22c']);
    s.write('\x1b[>1u\x1b[?u');
    expect(replies[2]).toBe('\x1b[?1u');
  });

  test('keys the server asks for are sent the way the program asked for keys; Esc and Ctrl+C are known in either form', () => {
    expect(keyBytes('esc', 0)).toBe('\x1b');
    expect(keyBytes('ctrl-c', 0)).toBe('\x03');
    expect(keyBytes('enter', 0)).toBe('\r');
    expect(keyBytes('esc', 1)).toBe('\x1b[27u');
    expect(keyBytes('ctrl-c', 3)).toBe('\x1b[99;5u');
    expect(keyBytes('enter', 1)).toBe('\r'); // Enter stays Enter: a prompt is still submitted by one \r
    expect(keyBytes('esc', 8)).toBe('\x1b'); // flags without "disambiguate": the legacy bytes
    expect(keyBytes('tab', 0)).toBeNull();
    const b = (t: string) => new TextEncoder().encode(t);
    for (const k of ['\x1b', '\x03', '\x1b[27u', '\x1b[27;1u', '\x1b[99;5u', '\x1b[27;1:1u']) expect(isInterruptKey(b(k))).toBe(true);
    for (const k of ['\x1b[A', 'a', '\x1b\x1b', '\x1b[13;2u', '\x1b[99;5ux', '\x1b[97;5u', '']) expect(isInterruptKey(b(k))).toBe(false);
  });
});

describe('status rules', () => {
  test('a screen read once (revision 11: kept per pane until it prints again) gives the same status as reading it now', () => {
    for (const scr of [TRUST_SCREEN, BASH_PROMPT, READY, WORKING, '']) {
      for (const last of [null, { event: 'Stop', at: 10 }, { event: 'PreToolUse', at: 15 }]) {
        const i = { screen: scr, last, seenAt: 0, now: 20 };
        expect(paneStatus({ ...i, screen: '', read: readScreen(scr) })).toBe(paneStatus(i));
      }
    }
  });

  test('real permission and startup questions are questions', () => {
    for (const scr of [TRUST_SCREEN, BASH_PROMPT, EDIT_PROMPT]) expect(screenSignals(scr).question).toBe(true);
    // Claude's own question with choices (AskUserQuestion) holds the pane too: nothing is typed into it but an answer
    const ask = ' Which database should the cache use?\n\n ❯ 1. Redis\n   2. SQLite\n   3. Type something.\n\n Enter to select · ↑/↓ to navigate · Esc to cancel';
    expect(screenSignals(ask).question).toBe(true);
    expect(screenSignals(ask.replace(' Enter to select · ↑/↓ to navigate · Esc to cancel', '')).question).toBe(true);
    expect(screenSignals(TRUST_SCREEN).startup).toBe(true);
    expect(screenSignals(BASH_PROMPT).startup).toBe(false);
  });

  test('every prompt shape of 2.1.332 holds the pane (blocked), at every width, and is never taken for the input box', () => {
    const { screens: S } = require('./fake-claude.js');
    const all: string[] = [];
    for (const width of [120, 80, 44]) for (const linux of [false, true]) {
      for (const shape of Object.keys(S.PERMS)) all.push(S.permScreen({ ...S.PERMS[shape]('/p'), width, linux }));
      for (const shape of Object.keys(S.QUESTIONS)) {
        const questions = S.QUESTIONS[shape];
        for (let page = 0; page <= (questions.length > 1 || questions[0].multiSelect ? questions.length : 0); page++) all.push(S.askScreen({ questions, page, width, linux }));
      }
    }
    for (const scr of all) {
      expect([scr, screenSignals(scr)]).toEqual([scr, expect.objectContaining({ question: true, ready: false })]);
      expect([scr, paneStatus({ screen: scr, last: { event: 'Stop', at: 10 }, seenAt: 0, now: 20 })]).toEqual([scr, 'blocked']);
    }
  });

  test('first-run and sign-in screens are startup questions: blocked, never answered, never ready', () => {
    const all = { THEME_SCREEN, LOGIN_SCREEN, PASTE_CODE_SCREEN, LOGIN_OK_SCREEN, SECURITY_NOTES_SCREEN, TERMINAL_SETUP_SCREEN, API_KEY_SCREEN, TERMS_SCREEN, BYPASS_SCREEN };
    for (const [name, scr] of Object.entries(all)) {
      expect([name, screenSignals(scr)]).toEqual([name, expect.objectContaining({ question: true, startup: true, ready: false })]);
      // a hook saying "done" or "working" does not make it safe to type into
      expect([name, paneStatus({ screen: scr, last: { event: 'Stop', at: 10 }, seenAt: 0, now: 20 })]).toEqual([name, 'blocked']);
      expect([name, paneStatus({ screen: scr, last: null, seenAt: 0, now: 20 })]).toEqual([name, 'blocked']);
    }
    // and so every key from ShiftBoss is refused on them
    for (const action of ['prompt', 'interrupt', 'close'] as const) expect(refuseKeys(paneStatus({ screen: THEME_SCREEN, seenAt: 0, now: 1 }), action)).toBeInstanceOf(PaneBlockedError);
  });

  test('a session that only talks about login or terms is not caught', () => {
    expect(screenSignals(CHAT_ABOUT_LOGIN)).toMatchObject({ question: false, startup: false, ready: true });
    expect(paneStatus({ screen: CHAT_ABOUT_LOGIN, last: { event: 'Stop', at: 10 }, seenAt: 0, now: 20 })).toBe('done');
    const working = 'Press Enter to continue… is what the CLI prints\n✻ Thinking… (3s · esc to interrupt)';
    expect(screenSignals(working)).toMatchObject({ question: false, working: true });
  });

  test('a ready or working screen is not a question', () => {
    expect(screenSignals(READY)).toMatchObject({ question: false, ready: true, working: false });
    expect(screenSignals(WORKING)).toMatchObject({ question: false, working: true });
  });

  test('a question on screen wins over every hook event', () => {
    const now = 1_000_000;
    for (const event of ['UserPromptSubmit', 'PreToolUse', 'Stop', 'SessionStart'])
      expect(paneStatus({ screen: BASH_PROMPT, last: { event, at: now - 10 }, seenAt: 0, now })).toBe('blocked');
  });

  test('a permission notification is blocked for a few seconds before the question is drawn', () => {
    const now = 1_000_000;
    const last = { event: 'Notification', kind: 'permission_prompt', at: now - 1000 };
    expect(paneStatus({ screen: READY, last, seenAt: 0, now })).toBe('blocked');
    expect(paneStatus({ screen: READY, last, seenAt: 0, now: now + 10_000 })).toBe('idle');
  });

  test('working, done and idle', () => {
    const now = 1_000_000;
    expect(paneStatus({ screen: WORKING, last: null, seenAt: 0, now })).toBe('working');
    expect(paneStatus({ screen: READY, last: { event: 'PreToolUse', at: now - 2000 }, seenAt: 0, now })).toBe('working');
    // Esc ends a turn without a Stop event: a working event before the Esc stops counting once the spinner is gone.
    expect(paneStatus({ screen: READY, last: { event: 'PreToolUse', at: now - 2000 }, seenAt: 0, now, escAt: now - 1000 })).toBe('idle');
    expect(paneStatus({ screen: WORKING, last: { event: 'PreToolUse', at: now - 2000 }, seenAt: 0, now, escAt: now - 1000 })).toBe('working');
    expect(paneStatus({ screen: READY, last: { event: 'UserPromptSubmit', at: now - 500 }, seenAt: 0, now, escAt: now - 1000 })).toBe('working');
    // Esc stops a turn without a Stop event: the working hint fades
    expect(paneStatus({ screen: READY, last: { event: 'PreToolUse', at: now - 60_000 }, seenAt: 0, now })).toBe('idle');
    expect(paneStatus({ screen: READY, last: { event: 'Stop', at: now - 5000 }, seenAt: 0, now })).toBe('done');
    expect(paneStatus({ screen: READY, last: { event: 'Stop', at: now - 5000 }, seenAt: now - 1000, now })).toBe('idle');
    expect(paneStatus({ screen: '', last: null, seenAt: 0, now })).toBe('unknown');
  });

  test('hook lines: events, session id, permission notifications, half-written lines skipped', () => {
    const ev = parseHookLines([
      JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's-1', source: 'startup' }),
      JSON.stringify({ hook_event_name: 'Notification', session_id: 's-1', message: 'Claude needs your permission to use Bash' }),
      JSON.stringify({ hook_event_name: 'Notification', session_id: 's-1', notification_type: 'idle_prompt', message: 'waiting' }),
      '{"hook_event_name":"Stop","sess',
      '',
    ].join('\n'), 5);
    expect(ev).toEqual([
      { event: 'SessionStart', session: 's-1', kind: undefined, at: 5, source: 'startup' },
      { event: 'Notification', session: 's-1', kind: 'permission_prompt', at: 5 },
      { event: 'Notification', session: 's-1', kind: 'idle_prompt', at: 5 },
    ]);
  });
});

describe('the permission guard', () => {
  test('refuseKeys: nothing while blocked, no close while working', () => {
    for (const a of ['prompt', 'interrupt', 'close'] as const) expect(refuseKeys('blocked', a)).toBeInstanceOf(PaneBlockedError);
    expect(refuseKeys('working', 'close')?.message).toBe('it is working');
    expect(refuseKeys('working', 'prompt')).toBeNull();
    expect(refuseKeys('working', 'interrupt')).toBeNull();
    expect(refuseKeys('idle', 'close')).toBeNull();
  });

  test('a prompt is typed as text only: no key sequence that could answer a question gets through', () => {
    // Every way a prompt could try to press keys: end the paste early, Enter, CR LF, arrows, Ctrl-C, Esc, C1 CSI, DEL.
    const attacks = ['\x1b[201~\r1\r', 'ok\r', 'ok\r\n2\r\n', '\x1b[B\x1b[B\r', '\x03', '\x1b', 'x\x9b201~\r', 'y\x7f\x7f\r1',
      'a\x1b[200~b\x1b[201~\x1b[13u', 'fine\nmulti\nline'];
    for (const a of attacks) {
      for (const bracketed of [true, false]) {
        let b: string;
        try { b = promptBytes(a, bracketed); } catch { continue; } // nothing left to type: refused as empty
        const inner = bracketed ? b.slice('\x1b[200~'.length, -'\x1b[201~'.length) : b;
        if (bracketed) { expect(b.startsWith('\x1b[200~')).toBe(true); expect(b.endsWith('\x1b[201~')).toBe(true); }
        // Inside: no ESC, no CR, no control character at all, except a line break inside a bracketed paste.
        expect(inner).not.toMatch(bracketed ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/ : /[\u0000-\u001f\u007f-\u009f]/);
      }
    }
    expect(promptBytes('\x1b[201~\r1\r', false)).toBe('[201~ 1 ');
    expect(promptBytes('line one\nline two', true)).toBe('\x1b[200~line one\nline two\x1b[201~');
    expect(() => promptBytes('\x1b\r\x03', true)).toThrow('Empty prompt');
    expect(() => promptBytes('\r\n', false)).toThrow('Empty prompt');
  });

  test('the hooks ShiftBoss adds only record: one command everywhere, no permission settings', () => {
    const s = hookSettings('linux');
    expect(Object.keys(s)).toEqual(['hooks']);
    for (const groups of Object.values(s.hooks)) for (const g of groups) for (const h of g.hooks) expect(h.command).toBe(HOOK_COMMAND);
    expect(JSON.stringify(s)).not.toMatch(/permission|allow|deny|decision/i);
  });

  test('Windows: the hooks run in PowerShell (no Git Bash needed), only for the events that are not around every tool call', () => {
    const s = hookSettings('win32');
    expect(Object.keys(s.hooks)).toEqual([...HOOK_EVENTS_WINDOWS]);
    expect(Object.keys(s.hooks)).toEqual(['SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd']);
    for (const groups of Object.values(s.hooks)) for (const g of groups) for (const h of g.hooks) expect(h).toEqual({ type: 'command', shell: 'powershell', command: HOOK_COMMAND_PS, timeout: 10 });
    // It copies stdin as bytes to the pane's log and a newline, prints nothing, and always ends with 0.
    expect(HOOK_COMMAND_PS).toContain('[Console]::OpenStandardInput().CopyTo($m)');
    expect(HOOK_COMMAND_PS).toContain("[IO.File]::Open($l, 'Append', 'Write', 'ReadWrite')");
    expect(HOOK_COMMAND_PS).toContain('if ($l)');
    expect(HOOK_COMMAND_PS).toMatch(/exit 0$/);
    expect(HOOK_COMMAND_PS).not.toMatch(/Write-Output|Write-Host|echo /i);
    expect(JSON.stringify(s)).not.toMatch(/permission|allow|deny|decision/i);
  });

  test('Windows: a program ended by Ctrl+C, a console close or a sign-out is told apart (STATUS_CONTROL_C_EXIT)', () => {
    for (const c of [0xc000013a, -1073741510, 3221225786]) expect(interruptedExit(c)).toBe(true);
    for (const c of [0, 1, 130, 255, null, undefined, NaN]) expect(interruptedExit(c as any)).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('the hook command appends stdin to the log, prints nothing and exits 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hj-hook-'));
    const log = join(dir, 'p1.jsonl');
    const payload = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's-9', tool_name: 'Bash' });
    const r = Bun.spawnSync(['sh', '-c', HOOK_COMMAND], { stdin: new TextEncoder().encode(payload), env: { ...process.env, SHIFTBOSS_HOOK_LOG: log } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.length + r.stderr.length).toBe(0);
    expect(parseHookLines(readFileSync(log, 'utf8'))[0]).toMatchObject({ event: 'PreToolUse', session: 's-9' });
    // Outside a ShiftBoss pane it does nothing at all.
    const r2 = Bun.spawnSync(['sh', '-c', HOOK_COMMAND], { stdin: new TextEncoder().encode(payload), env: { PATH: process.env.PATH ?? '' } });
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout.length).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('builtin pure helpers', () => {
  test('a pane does not inherit a parent Claude Code session', () => {
    const env = paneEnv({ PATH: '/bin', HOME: '/home/sam', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_SESSION_ID: 'x', ANTHROPIC_MODEL: 'm' }, { SHIFTBOSS_PANE: 'p1' });
    for (const k of PARENT_SESSION_VARS) expect(env[k]).toBeUndefined();
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/home/sam', ANTHROPIC_MODEL: 'm', TERM: 'xterm-256color', SHIFTBOSS_PANE: 'p1' });
  });

  test('a pane does not inherit herdr\'s pane markers (its hook would report the session to that herdr pane)', () => {
    const env = paneEnv({ PATH: '/bin', HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_SOCKET_PATH: '/run/h.sock', HERDR_TAB_ID: 'w1:t1', HERDR_WORKSPACE_ID: 'w1', HERDR_BIN_PATH: '/b/herdr' }, {});
    expect(Object.keys(env).filter((k) => k.startsWith('HERDR'))).toEqual([]);
    expect(env.PATH).toBe('/bin');
  });

  test('claude command line: model, resume or a fresh session id, and the hook settings', () => {
    expect(claudeArgv('claude', '/d/h.json', { sessionId: 'id-1' })).toEqual(['claude', '--session-id', 'id-1', '--settings', '/d/h.json']);
    expect(claudeArgv('claude', '/d/h.json', { model: 'opus', resume: 'old', sessionId: 'ignored' })).toEqual(['claude', '--model', 'opus', '--resume', 'old', '--settings', '/d/h.json']);
  });

  test('socket path: inside the folder when short, a private per-user /tmp folder when not, a named pipe on Windows', () => {
    expect(socketPath('/home/sam/.shiftboss/terminal', 'linux')).toBe('/home/sam/.shiftboss/terminal/host.sock');
    const long = socketPath('/very/' + 'deep/'.repeat(30) + 'terminal', 'linux');
    expect(long.startsWith(shortSocketDir() + '/')).toBe(true);
    expect(shortSocketDir()).toBe(`/tmp/shiftboss-${process.getuid?.() ?? 0}`);
    expect(Buffer.byteLength(long)).toBeLessThan(100);
    expect(socketPath('C:/Users/sam/.shiftboss/terminal', 'win32')).toMatch(/^\\\\\.\\pipe\\shiftboss-terminal-[0-9a-f]{12}$/);
    // The host names its pipe with a random part only host.json knows, so nobody can squat on it or guess it.
    const n = pipeNonce();
    expect(n).toMatch(/^[0-9a-f]{24}$/);
    expect(pipeNonce()).not.toBe(n);
    expect(socketPath('C:/Users/sam/.shiftboss/terminal', 'win32', n)).toMatch(new RegExp(`shiftboss-terminal-[0-9a-f]{12}-${n}$`));
  });

  test('token check: constant time, any length, only an exact string matches', () => {
    expect(tokenMatches('abc123', 'abc123')).toBe(true);
    expect(tokenMatches('abc12', 'abc123')).toBe(false);
    expect(tokenMatches('abc1234', 'abc123')).toBe(false);
    expect(tokenMatches('', 'abc123')).toBe(false);
    expect(tokenMatches(undefined, 'abc123')).toBe(false);
    expect(tokenMatches(['abc123'], 'abc123')).toBe(false);
    expect(tokenMatches({ toString: () => 'abc123' }, 'abc123')).toBe(false);
    expect(tokenMatches('x'.repeat(100_000), 'abc123')).toBe(false);
    expect(tokenMatches('', '')).toBe(false);
  });

  test('the terminal folder must be a private folder of this user', () => {
    const st = (o: { link?: boolean; dir?: boolean; uid?: number; mode?: number }) => ({ isSymbolicLink: () => !!o.link, isDirectory: () => o.dir ?? true, uid: o.uid ?? 1000, mode: o.mode ?? 0o40700 });
    expect(privateDirProblem(st({}), 1000, 'linux')).toBeNull();
    expect(privateDirProblem(st({ link: true }), 1000, 'linux')).toContain('symbolic link');
    expect(privateDirProblem(st({ dir: false }), 1000, 'linux')).toContain('not a folder');
    expect(privateDirProblem(st({ uid: 0 }), 1000, 'linux')).toContain('another user');
    expect(privateDirProblem(st({ mode: 0o40750 }), 1000, 'linux')).toContain('other users');
    expect(privateDirProblem(st({ mode: 0o40701 }), 1000, 'darwin')).toContain('other users');
    expect(privateDirProblem(st({ mode: 0o40777, uid: 5 }), null, 'win32')).toBeNull();
    expect(privateDirProblem(st({ link: true }), null, 'win32')).toContain('symbolic link');
  });

  test.skipIf(process.platform === 'win32')('ensureDir: creates 0700, tightens a loose folder of ours, refuses a symlink; the socket must be ours', () => {
    const b = mkdtempSync(join(tmpdir(), 'hj-priv-'));
    try {
      const fresh = join(b, 'fresh', 'terminal');
      ensureDir(fresh);
      expect(statSync(fresh).mode & 0o777).toBe(0o700);
      const loose = join(b, 'loose'); mkdirSync(loose, { mode: 0o755 }); chmodSync(loose, 0o755);
      ensureDir(loose);
      expect(statSync(loose).mode & 0o777).toBe(0o700);
      const link = join(b, 'link'); symlinkSync(fresh, link);
      expect(() => ensureDir(link)).toThrow('symbolic link');
      writeFileSync(join(fresh, 'host.json'), '{}');
      expect(() => readHostInfo(link)).toThrow('symbolic link');
      chmodSync(fresh, 0o755);
      expect(() => readHostInfo(fresh)).toThrow('other users');
      chmodSync(fresh, 0o700);
      const notSock = join(fresh, 'host.sock'); writeFileSync(notSock, '');
      expect(socketProblem(notSock)).toBe('is not a socket');
      expect(socketProblem(join(fresh, 'missing.sock'))).toBeNull();
    } finally { rmSync(b, { recursive: true, force: true }); }
  });

  test('focus opens a window only where there is a desktop', () => {
    expect(windowCommands(['shiftboss', 'attach', 'p1'], 'linux', {})).toEqual([]);
    expect(windowCommands(['shiftboss', 'attach', 'p1'], 'linux', { DISPLAY: ':0' })[0]).toEqual(['x-terminal-emulator', '-e', 'shiftboss', 'attach', 'p1']);
    expect(windowCommands(['/Applications/Shift Boss/shiftboss', 'attach', 'p1'], 'darwin', {})[0][2]).toContain(`'/Applications/Shift Boss/shiftboss' attach p1`);
    expect(windowCommands(['shiftboss.exe', 'attach', 'p1'], 'win32', {}).length).toBe(2);
  });

  test('an older host is used but never silently: one notice that says it updates by itself once the sessions are idle', () => {
    const mine = { version: '0.2.0', revision: 7 };
    expect(hostNotice({ version: '0.2.0', revision: 7 }, mine)).toBeNull();
    for (const old of [{ version: '0.1.1', revision: 7 }, { version: '0.2.0', revision: 6 }]) {
      const n = hostNotice(old, mine)!;
      expect(n).toContain('moves the terminal to the new version by itself once every session is idle');
      expect(n).not.toContain('terminal stop');
      expect(n.split('\n').length).toBe(1);
    }
    // Too old to keep its tabs: it is not stopped by itself, and the notice says how it goes.
    for (const old of [{ version: '0.1.0', revision: 4 }, {}]) {
      const n = hostNotice(old, mine)!;
      expect(n).toContain('too old to bring its tabs back');
      expect(n).toContain('shiftboss terminal stop --force');
    }
  });

  test('Windows can start the host through WMI, hidden and detached, so a job object ending does not end it', () => {
    const a = wmiStartArgs(['C:\\bin\\shiftboss.exe', '__terminal-host', "C:\\Users\\o'neil\\.shiftboss\\terminal"], 'C:\\Users\\x');
    expect(a.slice(0, 2)).toEqual(['powershell.exe', '-NoProfile']);
    const script = a.at(-1)!;
    expect(script).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
    expect(script).toContain('ShowWindow=[uint16]0; CreateFlags=[uint32]8'); // 8 = DETACHED_PROCESS
    expect(script).toContain(`CommandLine='"C:\\bin\\shiftboss.exe" "__terminal-host" "C:\\Users\\o''neil\\.shiftboss\\terminal"'`);
  });

  test('macOS: the host starts as a one-shot launchd job (survives quitting the terminal app), unless the service started us', () => {
    expect(useLaunchd('darwin', {})).toBe(true);
    expect(useLaunchd('darwin', { XPC_SERVICE_NAME: SERVICE_LABEL })).toBe(false); // the background service: already outside
    expect(useLaunchd('darwin', { XPC_SERVICE_NAME: 'application.com.apple.Terminal.123' })).toBe(true);
    expect(useLaunchd('darwin', { SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22' })).toBe(false); // no gui domain over SSH
    expect(useLaunchd('linux', {})).toBe(false);
    expect(useLaunchd('win32', {})).toBe(false);
    const label = hostJobLabel(4242, 1_700_000_000_000);
    expect(label).toBe('dev.shiftboss.terminal-host.4242.1700000000000');
    const plist = hostJobPlist({ label, argv: ['/Applications/Shift Boss/shiftboss', '__terminal-host', '/Users/sam/.shiftboss/terminal'], env: { PATH: '/usr/bin:/bin', HOME: '/Users/sam', ODD: 'a<b&"c"', XPC_SERVICE_NAME: 'x', GONE: undefined }, cwd: '/Users/sam/.shiftboss/terminal', log: '/Users/sam/.shiftboss/terminal/host.log', umask: 0o077 });
    expect(plist).toContain(`<key>Label</key>\n  <string>${label}</string>`);
    expect(plist).toContain('<string>/Applications/Shift Boss/shiftboss</string>\n    <string>__terminal-host</string>');
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<key>KeepAlive</key>\n  <false/>'); // one-shot: launchd never starts it again
    expect(plist).toContain('<key>AbandonProcessGroup</key>\n  <true/>'); // the panes outlive the job
    expect(plist).toContain('<key>ODD</key>\n    <string>a&lt;b&amp;&quot;c&quot;</string>');
    expect(plist).not.toContain('XPC_SERVICE_NAME');
    expect(plist).not.toContain('GONE');
    expect(plist).toContain('<key>Umask</key>\n  <integer>63</integer>');
    expect(plist).toContain('<key>StandardOutPath</key>\n  <string>/Users/sam/.shiftboss/terminal/host.log</string>');
    // Finished jobs of ours, older than a minute, are taken out; running ones, young ones and others' never.
    const now = 1_700_000_100_000;
    const list = ['PID\tStatus\tLabel', `-\t0\t${hostJobLabel(1, now - STALE_JOB_MS)}`, `812\t0\t${hostJobLabel(2, now - 10 * STALE_JOB_MS)}`, `-\t0\t${hostJobLabel(3, now - 1000)}`, '-\t0\tcom.apple.something.1'].join('\n');
    expect(staleHostJobs(list, now)).toEqual([hostJobLabel(1, now - STALE_JOB_MS)]);
    // The start, with launchctl stood in for: list, bootout of the stale one, bootstrap into gui/<uid> of a plist file.
    const calls: string[][] = [];
    let plistSeen = '';
    const run = (args: string[]) => {
      calls.push(args);
      if (args[0] === 'list') return { ok: true, out: list, err: '' };
      if (args[0] === 'bootstrap') plistSeen = readFileSync(args[2], 'utf8');
      return { ok: true, out: '', err: '' };
    };
    const got = startHostLaunchd(['/bin/shiftboss', '__terminal-host', '/t'], { cwd: '/t', log: '/t/host.log', env: { PATH: '/bin' }, uid: 501, now, run, umask: 0o022 });
    expect(calls.map((c) => c.slice(0, 2))).toEqual([['list'], ['bootout', `gui/501/${hostJobLabel(1, now - STALE_JOB_MS)}`], ['bootstrap', 'gui/501']]);
    expect(got).toBe(hostJobLabel(process.pid, now));
    expect(plistSeen).toContain('<string>/bin/shiftboss</string>');
    expect(existsSync(calls[2][2])).toBe(false); // the plist file is gone once launchd has read it
    expect(() => startHostLaunchd(['/bin/x'], { cwd: '/t', log: '/t/l', env: {}, uid: 501, now, umask: 0o022, run: (a) => (a[0] === 'bootstrap' ? { ok: false, out: '', err: 'Bootstrap failed: 5' } : { ok: true, out: '', err: '' }) })).toThrow('Bootstrap failed: 5');
  });

  test('Windows: WMI hands the caller\'s environment on, from the PowerShell that asks, never on a command line', () => {
    const script = wmiStartArgs(['C:\\bin\\shiftboss.exe', '__terminal-host', 'C:\\t'], 'C:\\x').at(-1)!;
    expect(script).toContain("Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value }");
    expect(script).toContain('EnvironmentVariables=$envs');
    expect(script).not.toContain(process.env.PATH ?? '<no path>');
  });

  test('Windows: a job that kills its processes on close is asked about first; then the host starts through WMI only', async () => {
    // The decision, over what Windows answers.
    expect(jobKillsOnClose({ inJob: () => false, jobLimitFlags: () => KILL_ON_JOB_CLOSE })).toBe(false);
    expect(jobKillsOnClose({ inJob: () => true, jobLimitFlags: () => KILL_ON_JOB_CLOSE | 0x8 })).toBe(true);
    expect(jobKillsOnClose({ inJob: () => true, jobLimitFlags: () => 0x800 })).toBe(false); // breakaway allowed, no kill
    expect(jobKillsOnClose({ inJob: () => null, jobLimitFlags: () => 0 })).toBeNull();
    expect(jobKillsOnClose({ inJob: () => true, jobLimitFlags: () => null })).toBeNull();
    expect(windowsStartOrder(true)).toEqual(['wmi']);
    expect(windowsStartOrder(false)).toEqual(['detached', 'wmi']);
    expect(windowsStartOrder(null)).toEqual(['detached', 'wmi']); // could not ask: today's order
    // The start, with a made-up computer: what is run, in order.
    const start = async (killsOnClose: boolean | null, hostAfter: 'detached' | 'wmi') => {
      const ran: string[] = [];
      let up = false;
      const run = ((exe: string, _args: string[]) => {
        ran.push(exe);
        const ev: Record<string, (x?: any) => void> = {};
        const child = { on: (k: string, f: any) => { ev[k] = f; return child; }, unref: () => {}, kill: () => {}, stderr: { on: () => {} } };
        if (exe === 'powershell.exe') setTimeout(() => { if (hostAfter === 'wmi') up = true; ev.exit?.(0); }, 5);
        else if (hostAfter === 'detached') up = true;
        return child;
      }) as any;
      const r = await startHostWindows(['C:\\bin\\shiftboss.exe', '__terminal-host', 'C:\\t'], 'C:\\t', { up: () => up, run, sleep: async () => { await Bun.sleep(1); }, waitMs: 400, wmiWaitMs: 400, killsOnClose });
      return { ran, r };
    };
    const killing = await start(true, 'wmi');
    expect(killing.ran).toEqual(['powershell.exe']); // never as a child of the job that would end it
    expect(killing.r.how).toBe('wmi');
    expect(killing.r.note).toContain('ends what it starts when it closes');
    const plain = await start(false, 'detached');
    expect(plain.ran).toEqual(['C:\\bin\\shiftboss.exe']);
    expect(plain.r.how).toBe('detached');
    const unsure = await start(null, 'wmi');
    expect(unsure.ran).toEqual(['C:\\bin\\shiftboss.exe', 'powershell.exe']);
    expect(unsure.r.how).toBe('wmi');
  });

  test('Ctrl+\\ detaches also in the form a terminal sends once the program turned the keyboard protocol on', () => {
    const b = (t: string) => new TextEncoder().encode(t);
    expect(splitDetach(b('ab\x1b[92;5u'))).toEqual({ send: b('ab'), detach: true });
    expect(splitDetach(b('\x1b[27;5;92~'))).toEqual({ send: b(''), detach: true });
    expect(splitDetach(b('x\x1cy\x1b[92;5u'))).toEqual({ send: b('x'), detach: true }); // the first one wins
    expect(splitDetach(b('\x1b[13;2u\x1b[A'))).toEqual({ send: b('\x1b[13;2u\x1b[A'), detach: false }); // Shift+Enter, an arrow
  });

  test('Ctrl+\\ detaches; what was typed before it still goes', () => {
    expect(splitDetach(new Uint8Array([104, 105]))).toEqual({ send: new Uint8Array([104, 105]), detach: false });
    const r = splitDetach(new Uint8Array([104, 0x1c, 105]));
    expect([...r.send]).toEqual([104]);
    expect(r.detach).toBe(true);
  });

  test.skipIf(process.platform === 'win32')('only a new session starts a host: listing and acting on a stopped one do not', async () => {
    const b = mkdtempSync(join(tmpdir(), 'hj-nohost-'));
    try {
      const d = new BuiltinDriver({ dir: join(b, 'terminal'), openWindows: false, hostCommand: ['/nonexistent/host'] });
      expect(await d.list('')).toEqual([]);
      expect(await d.panes()).toEqual([]);
      expect(await d.check()).toMatchObject({ answering: true, detail: 'starts with the first session' });
      await expect(d.prompt('p1', 'hi')).rejects.toThrow('not running');
      await expect(d.read('p1')).rejects.toThrow('not running');
      expect(existsSync(join(b, 'terminal', 'host.lock'))).toBe(false);
      expect(d.running()).toBe(false);
    } finally { rmSync(b, { recursive: true, force: true }); }
  });

  test('the built-in terminal is the default; "herdr" is the opt-out', () => {
    expect(terminalMode({})).toBe('auto');
    expect(terminalMode({ terminal: 'auto' })).toBe('auto');
    expect(terminalMode({ terminal: 'Builtin' })).toBe('auto');
    expect(terminalMode({ terminal: 'herdr' })).toBe('herdr');
    expect(terminalMode({ terminal: 'builtin' })).toBe('builtin');
    // Not yet run on Windows or macOS: an installed herdr stays the runtime there; Linux uses the built-in one.
    const yes = () => true, no = () => false;
    expect(terminalMode({ herdrBin: 'herdr' }, 'linux', yes)).toBe('auto');
    expect(terminalMode({ herdrBin: 'herdr' }, 'win32', yes)).toBe('herdr');
    expect(terminalMode({ herdrBin: 'herdr' }, 'darwin', yes)).toBe('herdr');
    expect(terminalMode({ herdrBin: 'herdr' }, 'win32', no)).toBe('auto');
    expect(terminalMode({ herdrBin: 'herdr', terminal: 'builtin' }, 'win32', yes)).toBe('builtin');
    expect(terminalKind({})).toBe('builtin');
    expect(terminalKind({ terminal: 'herdr' })).toBe('herdr');
    expect(createDriver({ herdrBin: '/nonexistent/herdr', dataDir: '/nonexistent' })).toBeInstanceOf(CombinedDriver);
    expect(createDriver({ herdrBin: 'herdr', terminal: 'herdr' }).kind).toBe('herdr');
    expect(createDriver({ herdrBin: 'herdr', terminal: 'builtin', dataDir: '/nonexistent' })).toBeInstanceOf(BuiltinDriver);
    expect(checkRuntimeSync({ herdrBin: '/nonexistent/herdr', dataDir: '/nonexistent' })).toMatchObject({ installed: true, answering: true });
    expect(checkRuntimeSync({ herdrBin: 'herdr', terminal: 'builtin', dataDir: '/nonexistent' })).toMatchObject({ installed: true, answering: true });
  });
});

/** A driver that records calls; `fail` makes a method throw. */
function fakeDriver(kind: string, panes: { id: string; status?: string }[], o: { running?: boolean; supported?: boolean; fail?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const agent = (p: { id: string; status?: string }): TerminalAgent => ({ agent: 'claude', agent_status: p.status ?? 'idle', cwd: '/w', focused: false, pane_id: p.id, workspace_id: kind });
  const act = (name: string) => async (...a: unknown[]) => { calls.push(`${name} ${a.join(' ')}`.trim()); if (o.fail?.[name]) throw new Error(o.fail[name]); return name === 'spawnAgent' ? (kind === 'builtin' ? 'p9' : 'w1:p9') : name === 'movePaneToNewTab' ? 't9' : undefined; };
  const d: any = {
    kind, calls,
    running: () => o.running ?? true, supported: () => o.supported ?? true, notice: () => null,
    check: async () => ({ installed: true, answering: true, agents: panes.length, detail: 'ok' }),
    list: async () => { if (o.fail?.list) throw new Error(o.fail.list); return panes.map(agent); },
    panes: async () => panes.map((p) => ({ pane_id: p.id, tab_id: kind === 'builtin' ? 't1' : 'w1:t1', agent: 'claude', label: '', workspace_id: kind })),
    tabs: async () => [{ tab_id: kind === 'builtin' ? 't1' : 'w1:t1', number: 1, label: '', pane_count: panes.length, focused: false, workspace_id: kind }],
    read: act('read'), layout: async () => [], prompt: act('prompt'), interrupt: act('interrupt'), focus: act('focus'), close: act('close'),
    renamePane: act('renamePane'), renameAgent: act('renameAgent'), renameTab: act('renameTab'), movePane: act('movePane'), movePaneToNewTab: act('movePaneToNewTab'),
    spawnAgent: async (x: SpawnAgentOptions) => { calls.push('spawnAgent ' + x.name + (x.beside ? ' beside ' + x.beside : '')); if (o.fail?.spawnAgent) throw new Error(o.fail.spawnAgent); return kind === 'builtin' ? 'p9' : 'w1:p9'; },
  };
  return d as BuiltinLike & { calls: string[] };
}

describe('the default runtime: built-in for new sessions, herdr kept for running ones', () => {
  test('ids tell the runtimes apart', () => {
    for (const id of ['p1', 'p42', 't3']) expect(isBuiltinId(id)).toBe(true);
    for (const id of ['w5:p1', 'w1:t2', '', 'p', 'px1']) expect(isBuiltinId(id)).toBe(false);
  });

  test('sessions from both are listed; actions go to the runtime that owns the pane', async () => {
    const b = fakeDriver('builtin', [{ id: 'p1' }]);
    const h = fakeDriver('herdr', [{ id: 'w5:p2', status: 'working' }]);
    const d = new CombinedDriver(b, h);
    expect((await d.list('')).map((a) => a.pane_id)).toEqual(['p1', 'w5:p2']);
    expect((await d.panes()).length).toBe(2);
    expect((await d.tabs()).map((t) => t.tab_id)).toEqual(['t1', 'w1:t1']);
    await d.prompt('w5:p2', 'carry on');
    await d.interrupt('p1');
    await d.read('w5:p2', 5);
    await d.focus('w5:p2');
    await d.renameTab('w1:t1', 'x');
    expect(h.calls).toEqual(['prompt w5:p2 carry on', 'read w5:p2 5', 'focus w5:p2', 'renameTab w1:t1 x']);
    expect(b.calls).toEqual(['interrupt p1']);
    await expect(d.prompt('p1', '\x1b\r')).rejects.toThrow('Empty prompt');
    await expect(d.movePane('w5:p2', 't1', 'p1', 'right')).rejects.toThrow('cannot move between herdr and the built-in terminal');
  });

  test('new sessions start in the built-in terminal, even beside a herdr session', async () => {
    const b = fakeDriver('builtin', []), h = fakeDriver('herdr', [{ id: 'w5:p2' }]);
    const d = new CombinedDriver(b, h);
    expect(await d.spawnAgent({ name: 'api-v2', cwd: '/w', beside: 'w5:p2' })).toBe('p9');
    expect(b.calls).toEqual(['spawnAgent api-v2']);
    expect(h.calls).toEqual([]);
  });

  test('a herdr-only computer starts no host just to list; a herdr that is not running is skipped quietly', async () => {
    const b = fakeDriver('builtin', [{ id: 'p1' }], { running: false });
    let t = 1_000_000;
    const h = fakeDriver('herdr', [{ id: 'w5:p2' }], { fail: { list: 'herdr is not running' } });
    const d = new CombinedDriver(b, h, () => t);
    expect(await d.list('')).toEqual([]);
    // asked again only after a pause
    (h as any).list = async () => [{ agent: 'claude', agent_status: 'idle', cwd: '/w', focused: false, pane_id: 'w5:p2', workspace_id: 'w5' }];
    expect(await d.list('')).toEqual([]);
    t += LEGACY_RETRY_MS;
    expect((await d.list('')).map((a) => a.pane_id)).toEqual(['w5:p2']);
    // no herdr at all: herdr ids are refused plainly
    const solo = new CombinedDriver(b, null);
    await expect(solo.prompt('w5:p2', 'hi')).rejects.toThrow('herdr is not installed');
  });

  test('when the built-in terminal cannot start, new sessions go to herdr and the owner is told; never a crash', async () => {
    let t = 1_000_000;
    const b = fakeDriver('builtin', [], { fail: { spawnAgent: 'the built-in terminal did not start; see /d/terminal/host.log' } });
    const h = fakeDriver('herdr', []);
    const d = new CombinedDriver(b, h, () => t);
    expect(d.notice()).toBeNull();
    expect(await d.spawnAgent({ name: 'one', cwd: '/w' })).toBe('w1:p9');
    expect(d.notice()).toContain('new sessions start in herdr instead');
    expect((await d.check()).detail).toContain('using herdr');
    // within the retry window it does not try the built-in terminal again
    expect(await d.spawnAgent({ name: 'two', cwd: '/w' })).toBe('w1:p9');
    expect(b.calls).toEqual(['spawnAgent one']);
    t += BUILTIN_RETRY_MS;
    (b as any).spawnAgent = async () => 'p9';
    expect(await d.spawnAgent({ name: 'three', cwd: '/w' })).toBe('p9');
    expect(d.notice()).toBeNull();
    // a startup question or a missing claude is not the terminal's fault: no fallback
    const q = new CombinedDriver(fakeDriver('builtin', [], { fail: { spawnAgent: 'agent_not_ready: x is blocked during startup by a question' } }), h);
    await expect(q.spawnAgent({ name: 'q', cwd: '/w' })).rejects.toThrow('agent_not_ready');
    // no pseudo-terminals in this build: herdr from the start
    const old = new CombinedDriver(fakeDriver('builtin', [], { supported: false }), h);
    expect(await old.spawnAgent({ name: 'o', cwd: '/w' })).toBe('w1:p9');
    // and with no herdr either: a plain error, no crash
    const none = new CombinedDriver(fakeDriver('builtin', [], { supported: false }), null);
    await expect(none.spawnAgent({ name: 'n', cwd: '/w' })).rejects.toThrow('herdr is not installed');
    expect(await none.check()).toMatchObject({ answering: false });
  });
});

describe('moving a session off herdr: the runtime side', () => {
  test('builtinOnly never falls back to herdr; legacyPane marks only herdr panes the built-in terminal can take', async () => {
    const b = fakeDriver('builtin', [], { fail: { spawnAgent: 'the built-in terminal did not start; see /d/terminal/host.log' } });
    const h = fakeDriver('herdr', [{ id: 'w5:p2' }]);
    const d = new CombinedDriver(b, h);
    await expect(d.spawnAgent({ name: 'api-moving', cwd: '/w', resume: 'x', builtinOnly: true })).rejects.toThrow('did not start');
    expect(h.calls).toEqual([]);
    expect(d.legacyPane('w5:p2')).toBe(true);
    expect(d.legacyPane('p1')).toBe(false);
    expect(d.legacyState()).toEqual({ installed: true, answering: true });
    expect(new CombinedDriver(fakeDriver('builtin', [], { supported: false }), h).legacyPane('w5:p2')).toBe(false);
    expect(new CombinedDriver(b, null).legacyState()).toBeNull();
    await expect(new CombinedDriver(fakeDriver('builtin', [], { supported: false }), h).spawnAgent({ name: 'x', cwd: '/w', builtinOnly: true })).rejects.toThrow('cannot run');
  });
});

// ---------- the real thing ----------

/** Stands in for Claude Code: a prompt line, a status per command, a permission question, hook events. */
const FAKE_CLAUDE = `#!/bin/bash
inputs="$(dirname "$0")/inputs.log"
printf '\\033]0;✳ fake session\\007'
echo "fake claude $*"
echo "? for shortcuts"
hook() { printf '{"hook_event_name":"%s","session_id":"%s"}\\n' "$1" "$SID" >> "$SHIFTBOSS_HOOK_LOG"; }
SID="$2"
hook SessionStart
while IFS= read -r line; do
  echo "$line" >> "$inputs"
  case "$line" in
    ask) hook PreToolUse; printf 'Bash command\\n Do you want to proceed?\\n ❯ 1. Yes\\n   2. No\\n'
         IFS= read -r answer; echo "answer:$answer" >> "$inputs"; printf '\\033[2J\\033[Hanswered %s\\n? for shortcuts\\n' "$answer"; hook PostToolUse; hook Stop ;;
    work) hook UserPromptSubmit; echo "✻ Thinking… (esc to interrupt)"; sleep 3; printf '\\033[1A\\033[2K? for shortcuts\\n'; hook Stop ;;
    *) hook UserPromptSubmit; echo "got: $line"; hook Stop ;;
  esac
done
`;

const isWin = process.platform === 'win32';
const base = isWin ? '' : mkdtempSync(join(tmpdir(), 'hj-term-'));
const dir = join(base, 'terminal');
const work = join(base, 'work');
const fake = join(work, 'fake-claude');

afterAll(async () => {
  if (isWin) return;
  await terminalCmd(dir, 'stop', { force: 'true' }).catch(() => 1);
  const info = readHostInfo(dir);
  if (info && pidAlive(info.pid)) process.kill(info.pid, 'SIGKILL');
  rmSync(base, { recursive: true, force: true });
});

async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try { const v = await f(); if (v) return v as T; } catch (e) { last = e; }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}${last ? ': ' + (last as Error).message : ''}`);
}

describe.skipIf(isWin)('built-in terminal, end to end', () => {
  let pane = '';

  test('a separate process starts the host and a session, then exits; the session keeps running', async () => {
    require('node:fs').mkdirSync(work, { recursive: true });
    writeFileSync(fake, FAKE_CLAUDE); chmodSync(fake, 0o755);
    // The "server": its own process, gone before the test goes on.
    const starter = join(work, 'starter.ts');
    writeFileSync(starter, `
      import { BuiltinDriver } from ${JSON.stringify(join(import.meta.dir, '..', 'server', 'terminal', 'builtin', 'driver.ts'))};
      const d = new BuiltinDriver({ dir: ${JSON.stringify(dir)}, claudeBin: ${JSON.stringify(fake)}, openWindows: false });
      console.log(await d.spawnAgent({ name: 'dummy', cwd: ${JSON.stringify(work)} }));
      d.disconnect();
    `);
    const r = Bun.spawnSync([process.execPath, starter], { stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    expect(new TextDecoder().decode(r.stderr)).toBe('');
    pane = new TextDecoder().decode(r.stdout).trim();
    expect(pane).toMatch(/^p\d+$/);
    const info = readHostInfo(dir)!;
    expect(pidAlive(info.pid)).toBe(true);
    expect(info.pid).not.toBe(r.pid);
  }, 40_000);

  test('a new driver (the server after a restart) finds it, with its name, folder, title and session id', async () => {
    const d = new BuiltinDriver({ dir, claudeBin: fake, openWindows: false });
    const a = await until('the session', async () => (await d.list('')).find((x) => x.pane_id === pane));
    expect(a).toMatchObject({ agent: 'claude', name: 'dummy', cwd: work, workspace_id: 'local', terminal_title_stripped: 'fake session' });
    expect(a.agent_session?.value).toMatch(/^[0-9a-f-]{36}$/);
    expect(['idle', 'done']).toContain(a.agent_status);
    // same build: nothing to tell; the host reports its version and revision
    await d.check();
    expect(d.notice()).toBeNull();
    const info = readHostInfo(dir)!;
    const c = await HostConnection.open(info.socket, info.token);
    expect(c.hello).toMatchObject({ version: pkg.version, revision: HOST_REVISION });
    c.close();
    expect(await d.read(pane, 10)).toContain('? for shortcuts');
    d.disconnect();
  }, 20_000);

  test('prompt types and submits; the screen shows the answer; the Stop hook makes it done, focus makes it idle', async () => {
    const d = new BuiltinDriver({ dir, claudeBin: fake, openWindows: false });
    await d.prompt(pane, 'hello there');
    await until('the reply', async () => (await d.read(pane, 5)).includes('got: hello there'));
    await until('done', async () => (await d.list('')).find((x) => x.pane_id === pane)?.agent_status === 'done');
    await d.focus(pane);
    expect((await d.list(''))[0]).toMatchObject({ agent_status: 'idle', focused: true });
    // A prompt that tries to press keys (end the paste, Enter, "1", Enter) arrives as one line of text, one Enter.
    await d.prompt(pane, 'hi\x1b[201~\r1\r');
    await until('the text reply', async () => (await d.read(pane, 5)).includes('got: hi[201~ 1'));
    await expect(d.prompt(pane, '\x1b\r\x03')).rejects.toThrow('Empty prompt');
    d.disconnect();
  }, 20_000);

  test('revision 11: the driver hears of changes (the engine looks then) and keeps the list until something changes', async () => {
    const d = new BuiltinDriver({ dir, claudeBin: fake, openWindows: false });
    let heard = 0;
    const off = d.onChange(() => { heard++; });
    const first = await d.list('');
    expect(first.find((x) => x.pane_id === pane)).toBeTruthy();
    // Nothing changed: the same list, kept (a copy: changing it changes nothing kept).
    const again = await d.list('');
    expect(again).toEqual(first);
    again[0].name = 'changed here';
    expect((await d.list(''))[0].name).not.toBe('changed here');
    // Another client changes something: this driver hears of it, and its next list has it.
    const info = readHostInfo(dir)!;
    const other = await HostConnection.open(info.socket, info.token);
    await other.call('rename', { pane, name: 'dummy-renamed' });
    await until('heard of it', async () => heard > 0, 3000);
    expect((await d.list('')).find((x) => x.pane_id === pane)?.name).toBe('dummy-renamed');
    await other.call('rename', { pane, name: 'dummy' });
    await until('the name back', async () => (await d.list('')).find((x) => x.pane_id === pane)?.name === 'dummy', 3000);
    other.close();
    off();
    d.disconnect();
  }, 20_000);

  test('a permission question blocks prompt, Esc and close, and nothing reaches the program', async () => {
    const d = new BuiltinDriver({ dir, claudeBin: fake, openWindows: false });
    await d.prompt(pane, 'ask');
    await until('blocked', async () => (await d.list('')).find((x) => x.pane_id === pane)?.agent_status === 'blocked');
    await expect(d.prompt(pane, 'yes')).rejects.toBeInstanceOf(PaneBlockedError);
    await expect(d.prompt(pane, '1')).rejects.toBeInstanceOf(PaneBlockedError);
    await expect(d.interrupt(pane)).rejects.toBeInstanceOf(PaneBlockedError);
    await expect(d.close(pane)).rejects.toBeInstanceOf(PaneBlockedError);
    await expect(d.prompt(pane, '\x1b[B\r')).rejects.toBeInstanceOf(PaneBlockedError);
    // Straight to the host socket, past the driver: the host refuses on its own.
    const raw = readHostInfo(dir)!;
    const peer = await HostConnection.open(raw.socket, raw.token);
    await expect(peer.call('prompt', { pane, text: '1' })).rejects.toMatchObject({ code: 'blocked' });
    await expect(peer.call('key', { pane, key: 'enter' })).rejects.toMatchObject({ code: 'blocked' });
    await expect(peer.call('key', { pane, key: 'esc' })).rejects.toMatchObject({ code: 'blocked' });
    peer.close();
    await Bun.sleep(300);
    expect(readFileSync(join(work, 'inputs.log'), 'utf8').trim().split('\n')).toEqual(['hello there', 'hi[201~ 1 ', 'ask']);
    expect((await d.list(''))[0].agent_status).toBe('blocked');

    // The owner answers at the keyboard (shiftboss attach): that path is not guarded, it is the person.
    const info = readHostInfo(dir)!;
    const owner = await HostConnection.open(info.socket, info.token);
    const seen: string[] = [];
    owner.onEvent = (m) => { if (m.ev === 'data') seen.push(Buffer.from(m.b64, 'base64').toString()); };
    await owner.call('attach', { pane, cols: 100, rows: 30 });
    expect(seen.join('')).toContain('Do you want to proceed?');
    owner.send('input', { b64: Buffer.from('1\r').toString('base64') });
    await until('answered', async () => (await d.read(pane, 5)).includes('answered 1'));
    owner.send('detach'); owner.close();
    expect(readFileSync(join(work, 'inputs.log'), 'utf8')).toContain('answer:1');
    await until('not blocked', async () => (await d.list('')).find((x) => x.pane_id === pane)?.agent_status !== 'blocked');
    d.disconnect();
  }, 30_000);

  test('working refuses close; Esc goes through; close ends the session and its tab', async () => {
    const d = new BuiltinDriver({ dir, claudeBin: fake, openWindows: false });
    await d.prompt(pane, 'work');
    await until('working', async () => (await d.list('')).find((x) => x.pane_id === pane)?.agent_status === 'working');
    await expect(d.close(pane)).rejects.toThrow('it is working');
    await d.interrupt(pane); // allowed: not a question
    const tabs = await d.tabs();
    expect(tabs.length).toBe(1);
    await d.renameTab(tabs[0].tab_id, 'dummy tab');
    expect((await d.tabs())[0].label).toBe('dummy tab');
    // the fake ignores Esc and finishes its turn on its own
    await until('done working', async () => (await d.list('')).find((x) => x.pane_id === pane)?.agent_status === 'done', 15_000);
    await d.close(pane);
    await until('gone', async () => !(await d.panes()).length);
    expect(await d.tabs()).toEqual([]);
    d.disconnect();
  }, 60_000);

  test('without the token the host says no; folder 0700, socket and host.json 0600', async () => {
    const info = readHostInfo(dir)!;
    await expect(HostConnection.open(info.socket, 'wrong')).rejects.toThrow();
    await expect(HostConnection.open(info.socket, info.token.slice(0, -1))).rejects.toThrow();
    await expect(HostConnection.open(info.socket, info.token + '0')).rejects.toThrow();
    expect(existsSync(info.socket)).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(info.socket).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'host.json')).mode & 0o777).toBe(0o600);
  });
});

// ---------- Claude Code started by hand in a plain terminal (shell.ts, host.ts) ----------

/** test/fake-claude.js as a program named `claude` in `folder`. */
function installFakeClaude(folder: string): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'claude');
  writeFileSync(file, `#!${process.execPath}\n` + readFileSync(join(import.meta.dir, 'fake-claude.js'), 'utf8'));
  chmodSync(file, 0o755);
  return file;
}

/** Start a host of its own for `folder` (detached, like the driver does) and wait until it answers. */
async function startHost(folder: string, flags: string[] = [], env: Record<string, string> = {}): Promise<HostConnection> {
  spawn(process.execPath, [join(import.meta.dir, '..', 'server', 'terminal', 'builtin', 'host.ts'), folder, ...flags], { detached: true, stdio: 'ignore', env: { ...process.env, ...env } }).unref();
  return until('the host', async () => { const i = readHostInfo(folder); return i && pidAlive(i.pid) ? HostConnection.open(i.socket, i.token) : null; }, 15_000);
}

async function stopHost(folder: string, args: Record<string, unknown> = { force: true, forget: true }): Promise<void> {
  let info; try { info = readHostInfo(folder); } catch { return; }
  if (!info || !pidAlive(info.pid)) return;
  try { const c = await HostConnection.open(info.socket, info.token); await c.call('stop', args); c.close(); } catch { /* going away */ }
  const end = Date.now() + 5000;
  while (Date.now() < end && pidAlive(info.pid)) await Bun.sleep(50);
  if (pidAlive(info.pid)) process.kill(info.pid, 'SIGKILL');
}

describe('the claude shim: Claude Code typed by hand gets the recording hooks', () => {
  test('hook lines carry what a plain terminal needs: why a session ended, where it started, its model, the shim\'s process id', () => {
    const ev = parseHookLines([
      JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's-1', source: 'resume', cwd: '/path/to/project', model: 'claude-opus-4-7' }),
      JSON.stringify({ hook_event_name: SHIM_START, pid: 4242 }),
      JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 's-1', reason: 'prompt_input_exit' }),
      JSON.stringify({ hook_event_name: SHIM_EXIT, code: 3 }),
      JSON.stringify({ hook_event_name: SHIM_START, pid: 'rm -rf', cwd: 7, model: { a: 1 }, reason: 'x'.repeat(500) }),
    ].join('\n'), 5);
    expect(ev[0]).toMatchObject({ event: 'SessionStart', session: 's-1', source: 'resume', cwd: '/path/to/project', model: 'claude-opus-4-7' });
    expect(ev[1]).toMatchObject({ event: SHIM_START, pid: 4242 });
    expect(ev[2]).toMatchObject({ event: 'SessionEnd', reason: 'prompt_input_exit' });
    expect(ev[3]).toMatchObject({ event: SHIM_EXIT, code: 3 });
    // anything that is not the expected type is dropped, never passed on
    expect(ev[4]).toEqual({ event: SHIM_START, at: 5 } as any);
  });

  test('a SessionEnd is the end of Claude Code, except after /clear or /resume (the program stays)', () => {
    for (const reason of ['prompt_input_exit', 'logout', 'other', undefined]) expect(sessionOver({ event: 'SessionEnd', reason })).toBe(true);
    for (const reason of ['clear', 'resume']) expect(sessionOver({ event: 'SessionEnd', reason })).toBe(false);
    expect(sessionOver({ event: 'Stop' })).toBe(false);
  });

  test('the hooks file asks for SessionEnd too', () => {
    expect(Object.keys(hookSettings().hooks)).toContain('SessionEnd');
  });

  test('a session name from a label: valid, and one pane only', () => {
    const NAME = /^[a-z][a-z0-9_-]{1,31}$/;
    expect(sessionName('api', [])).toBe('api');
    expect(sessionName('My API work', [])).toBe('my-api-work');
    expect(sessionName('  Über—Shop ✳ 2 ', [])).toBe('uber-shop-2');
    expect(sessionName('42', [])).toBe('session');
    expect(sessionName('', ['session'])).toBe('session-2');
    expect(sessionName('terminal', ['terminal', 'terminal-2'])).toBe('terminal-3');
    expect(sessionName('x', [])).toBe('session');
    const long = sessionName('a'.repeat(80), []);
    expect(long).toHaveLength(32);
    expect(sessionName('a'.repeat(80), [long])).toBe('a'.repeat(30) + '-2');
    for (const l of ['api', 'My API work', '🚀', '-_-', 'a'.repeat(80), '9 lives', 'p1']) expect(sessionName(l, ['api', 'session'])).toMatch(NAME);
  });

  test('the shell of a plain terminal: SHELL, else the login shell of the user database, else /bin/sh', () => {
    expect(userShell('linux', {}, undefined, () => '/usr/bin/fish')).toEqual(['/usr/bin/fish']);
    expect(userShell('linux', { SHELL: '/bin/bash' }, undefined, () => '/usr/bin/fish')).toEqual(['/bin/bash']);
    expect(userShell('linux', {}, undefined, () => '')).toEqual(['/bin/sh']);
    expect(userShell('darwin', {}, undefined, () => '/bin/zsh')).toEqual(['/bin/zsh', '-l']);
  });

  test('the pane environment: the shim folder first on PATH, once; and a bash function, because start files reorder PATH', () => {
    const e = shimEnv({ PATH: '/usr/bin:/d/bin:/bin', HOME: '/home/sam' }, '/d/bin', 'linux');
    expect(e.PATH).toBe('/d/bin:/usr/bin:/bin');
    expect(e['BASH_FUNC_claude%%']).toBe(`() { '/d/bin/claude' "$@"\n}`);
    expect(Object.keys(e).sort()).toEqual(['BASH_FUNC_claude%%', 'PATH']);
    expect(shimEnv({}, '/d/bin', 'linux').PATH).toBe('/d/bin');
    // the installed shiftboss's folder comes right after the shim folder, once
    expect(shimEnv({ PATH: '/usr/bin:/h/.shiftboss/bin:/bin' }, '/d/bin', 'linux', '/h/.shiftboss/bin').PATH).toBe('/d/bin:/h/.shiftboss/bin:/usr/bin:/bin');
    expect(shimEnv({}, '/d/bin', 'linux', '/h/.shiftboss/bin').PATH).toBe('/d/bin:/h/.shiftboss/bin');
    const w = shimEnv({ Path: 'C:\\Windows;c:\\d\\BIN\;C:\\tools' }, 'C:\\d\\bin', 'win32');
    expect(w).toEqual({ Path: 'C:\\d\\bin;C:\\Windows;C:\\tools' });
    expect(pathWithout('/a:/d/bin/:/b::/d/bin', '/d/bin', 'linux')).toBe('/a:/b');
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
  });

  test('the Windows shim (text only: not run on Windows yet): the real claude from PATH without this folder, --settings first, the same exit code', () => {
    const t = shimCmd('C:\\Users\\Sam Smith\\.shiftboss\\terminal\\bin', 'C:\\Users\\Sam Smith\\.shiftboss\\terminal\\claude-hooks.json');
    expect(t.startsWith('@echo off\r\n')).toBe(true);
    expect(t).toContain('set "HJ_PATH=%HJ_PATH:C:\\Users\\Sam Smith\\.shiftboss\\terminal\\bin;=%"');
    expect(t).toContain('%HJ_CALL% "%HJ_REAL%" --settings "C:\\Users\\Sam Smith\\.shiftboss\\terminal\\claude-hooks.json" %*');
    expect(t).toContain('if /i "%HJ_REAL%"=="%~f0" ('); // never itself
    expect(t).toContain('if defined CLAUDECODE goto plain');
    expect(t).toContain(`echo {"hook_event_name":"${SHIM_EXIT}","code":%HJ_CODE%}`);
    expect(t).toContain('exit /b %HJ_CODE%');
    expect(shimCmd('C:\\100%\\bin', 'C:\\100%\\h.json')).toContain('C:\\100%%\\bin;');
  });

  describe.skipIf(isWin)('the shim, run for real', () => {
    const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-shim-')));
    const bin = join(root, 'terminal dir', "it's bin"), realDir = join(root, 'real'), settings = join(root, 'terminal dir', 'claude-hooks.json');
    const log = join(root, 'p1.jsonl');
    const run = (argv: string[], env: Record<string, string> = {}, path = `${bin}:${realDir}:/usr/bin:/bin`) => {
      const r = Bun.spawnSync([join(bin, 'claude'), ...argv], { env: { PATH: path, SHIFTBOSS_HOOK_LOG: log, ...env }, stdout: 'pipe', stderr: 'pipe' });
      return { code: r.exitCode, out: new TextDecoder().decode(r.stdout), err: new TextDecoder().decode(r.stderr) };
    };
    afterAll(() => { if (!isWin) rmSync(root, { recursive: true, force: true }); });

    test('adds --settings, passes everything typed unchanged, is the same process, returns the exit code', () => {
      mkdirSync(realDir, { recursive: true });
      // the "real claude": prints its process id and each argument on its own line, exits 7
      writeFileSync(join(realDir, 'claude'), '#!/bin/sh\necho "pid=$$"\nfor a in "$@"; do printf \'[%s]\\n\' "$a"; done\nexit 7\n'); chmodSync(join(realDir, 'claude'), 0o755);
      const file = writeShim(bin, settings, 'linux');
      expect(file).toBe(join(bin, 'claude'));
      expect(statSync(file).mode & 0o777).toBe(0o755);
      expect(readFileSync(file, 'utf8')).toBe(shimScript(bin, settings));
      writeFileSync(log, '');
      const typed = ['--model', 'opus', 'fix the "login" bug; rm -rf $HOME *', "it's", '', '--resume', 'abc'];
      const r = run(typed);
      expect(r.code).toBe(7);
      expect(r.err).toBe('');
      const lines = r.out.trim().split('\n');
      expect(lines.slice(1)).toEqual(['[--settings]', `[${settings}]`, ...typed.map((a) => `[${a}]`)]);
      // the line in the hook log names the very process the real claude ran as (exec, not a child)
      const ev = parseHookLines(readFileSync(log, 'utf8'));
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ event: SHIM_START, pid: Number(lines[0].slice(4)) });
    });

    test('adds nothing when --settings is already there, in print mode, under a running Claude Code, or outside a pane', () => {
      for (const [argv, env] of [
        [['--settings', '/my/own.json', 'hi'], {}], [['--settings=/my/own.json'], {}], [['-p', 'hi'], {}], [['--print', 'hi'], {}],
        [['hi'], { CLAUDECODE: '1' }], [['hi'], { SHIFTBOSS_HOOK_LOG: '' }],
      ] as [string[], Record<string, string>][]) {
        writeFileSync(log, '');
        const r = run(argv, env);
        expect(r.code).toBe(7);
        expect(r.out.trim().split('\n').slice(1)).toEqual(argv.map((a) => `[${a}]`));
        expect(readFileSync(log, 'utf8')).toBe('');
      }
    });

    test('never runs itself: with no other claude on PATH it says so and exits 127, however its folder is spelled', () => {
      const link = join(root, 'link'); symlinkSync(bin, link);
      for (const path of [bin, `${bin}/:${bin}`, `${link}:${bin}//:/usr/bin:/bin`]) {
        const r = Bun.spawnSync([join(bin, 'claude'), 'x'], { env: { PATH: path, SHIFTBOSS_HOOK_LOG: log }, stdout: 'pipe', stderr: 'pipe', timeout: 5000 });
        expect(r.exitCode).toBe(127);
        expect(new TextDecoder().decode(r.stderr)).toContain('command not found');
      }
    });

    test.skipIf(!Bun.which('bash'))('in bash, claude is the shim even after a start file put another folder first on PATH', () => {
      writeFileSync(log, '');
      const env = { ...shimEnv({ PATH: `${realDir}:/usr/bin:/bin` }, bin, 'linux'), SHIFTBOSS_HOOK_LOG: log };
      // what ~/.bashrc does on many computers: the folder of the real claude goes in front
      const r = Bun.spawnSync([Bun.which('bash')!, '--norc', '--noprofile', '-c', `PATH="${realDir}:$PATH"; claude one "two words"`], { env, stdout: 'pipe', stderr: 'pipe' });
      expect(new TextDecoder().decode(r.stderr)).toBe('');
      expect(new TextDecoder().decode(r.stdout).trim().split('\n').slice(1)).toEqual(['[--settings]', `[${settings}]`, '[one]', '[two words]']);
      expect(r.exitCode).toBe(7);
    });
  });
});

describe.skipIf(isWin)('a plain terminal becomes a session while Claude Code runs in it', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-hand-')));
  const tdir = join(root, 'terminal'), proj = join(root, 'project'), fakeDir = join(root, 'fake bin'), state = join(root, 'fake-state');
  const sh = Bun.which('bash') ? [Bun.which('bash')!, '--norc', '--noprofile'] : ['/bin/sh'];
  const paneEnvFor = () => ({ PATH: `${fakeDir}:${process.env.PATH ?? ''}`, FAKE_CLAUDE_STATE: state, PS1: '$ ', HOME: root });
  let c: HostConnection, owner: HostConnection;
  const pane = async (id: string) => (await c.call('list')).panes.find((p: any) => p.pane_id === id);
  const type = (text: string) => owner.send('input', { b64: Buffer.from(text).toString('base64') });
  afterAll(async () => { if (isWin) return; owner?.close(); c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('typing claude: the pane is a session with the label as its name, its session id, and the folder it started in', async () => {
    mkdirSync(proj, { recursive: true });
    installFakeClaude(fakeDir);
    c = await startHost(tdir);
    const p = await c.call('spawn', { argv: sh, cwd: root, label: 'My API', agent: 'shell', env: paneEnvFor() });
    expect(p).toMatchObject({ pane_id: 'p1', agent: 'shell', kind: 'shell', name: '', session: null });
    const d = new BuiltinDriver({ dir: tdir, openWindows: false });
    expect(await d.list('')).toEqual([]); // a plain terminal is not a session
    const info = readHostInfo(tdir)!;
    owner = await HostConnection.open(info.socket, info.token);
    await owner.call('attach', { pane: 'p1', cols: 100, rows: 30 });
    type(`cd ${shQuote(proj)}\r`);
    type('claude --model opus\r');
    const now = await until('a session', async () => { const x = await pane('p1'); return x?.agent === 'claude' ? x : null; });
    // `cwd` is where the tab was opened; `cwd_now` is where the person went and Claude Code runs
    expect(now).toMatchObject({ agent: 'claude', kind: 'shell', name: 'my-api', label: 'My API', cwd: root, cwd_now: proj, model: 'opus' });
    expect(now.session).toMatch(/^[0-9a-f-]{36}$/);
    // what the person typed reached the real program, plus the hooks file and nothing else
    const call = JSON.parse(readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n')[0]);
    expect(call.args).toEqual(['--settings', join(tdir, 'claude-hooks.json'), '--model', 'opus']);
    const a = (await d.list(''))[0];
    expect(a).toMatchObject({ agent: 'claude', name: 'my-api', cwd: proj, pane_id: 'p1' });
    expect(a.agent_session?.value).toBe(now.session);
    d.disconnect();
  }, 30_000);

  test('status follows the hooks; /clear keeps the session and its name under the new id', async () => {
    const first = (await pane('p1')).session;
    await c.call('focus', { pane: 'p1' });
    type('hello\r');
    await until('the reply', async () => (await c.call('read', { pane: 'p1', lines: 8 })).text.includes('got: hello'));
    type('/clear\r');
    const next = await until('the next session id', async () => { const x = await pane('p1'); return x?.session && x.session !== first ? x : null; });
    expect(next).toMatchObject({ agent: 'claude', name: 'my-api' });
  }, 20_000);

  test('leaving Claude Code: a plain terminal again, exit code and all; the name stays for the next time', async () => {
    type('quit 7\r');
    const back = await until('a plain terminal', async () => { const x = await pane('p1'); return x?.agent === 'shell' ? x : null; });
    expect(back).toMatchObject({ agent: 'shell', kind: 'shell', session: null, name: 'my-api', model: null });
    type('echo "code=$?"\r');
    await until('the exit code', async () => (await c.call('read', { pane: 'p1', lines: 8 })).text.includes('code=7'));
  }, 20_000);

  test('a Claude Code that is killed writes no SessionEnd: its process being gone ends the session', async () => {
    type('claude\r');
    await until('a session again', async () => (await pane('p1'))?.agent === 'claude');
    expect((await pane('p1')).name).toBe('my-api');
    type('crash\r');
    await until('a plain terminal', async () => (await pane('p1'))?.agent === 'shell');
  }, 20_000);

  test('a second plain terminal with the same label gets a name of its own', async () => {
    await c.call('spawn', { argv: sh, cwd: proj, label: 'My API', agent: 'shell', env: paneEnvFor() });
    const info = readHostInfo(tdir)!;
    const o2 = await HostConnection.open(info.socket, info.token);
    await o2.call('attach', { pane: 'p2', cols: 100, rows: 30 });
    o2.send('input', { b64: Buffer.from('claude\r').toString('base64') });
    const two = await until('the second session', async () => { const x = await pane('p2'); return x?.agent === 'claude' ? x : null; });
    expect(two.name).toBe('my-api-2');
    o2.send('input', { b64: Buffer.from('exit\r').toString('base64') });
    await until('a plain terminal', async () => (await pane('p2'))?.agent === 'shell');
    o2.close();
  }, 20_000);
});

// ---------- workspaces (workspaces.ts, host.ts) ----------

describe('workspaces: tabs grouped under the folder they are in', () => {
  const wss = [{ id: 'w1', label: '' }, { id: 'w2', label: 'Backend' }, { id: 'w3', label: '' }];
  const tabs = [{ id: 't1', ws: 'w1' }, { id: 't2', ws: 'w2' }, { id: 't3', ws: 'w1' }, { id: 't4', ws: 'w3' }, { id: 't5', ws: 'w2' }];
  const panes = [
    { id: 'p1', tab: 't3', folder: '/work/web/src' }, { id: 'p2', tab: 't1', folder: '/work/web' }, { id: 'p3', tab: 't1', folder: '/tmp' },
    { id: 'p4', tab: 't2', folder: '/work/api' }, { id: 'p5', tab: 't5', folder: '/work/other' },
  ];

  test('a folder\'s name is its last part', () => {
    expect(folderLabel('/work/whizo-ai')).toBe('whizo-ai');
    expect(folderLabel('/work/whizo-ai///')).toBe('whizo-ai');
    expect(folderLabel('C:\\code\\web\\')).toBe('web');
    expect(folderLabel('C:/path/to/api')).toBe('api');
    expect(folderLabel('/')).toBe('/');
    expect(folderLabel('')).toBe('');
    expect(folderLabel('/work/a\u001b[31mb')).toBe('a [31mb'); // never a control character in a label
    expect(cleanLine('  two   words\n', 80)).toBe('two words');
    expect(cleanLine(7, 80)).toBe('');
  });

  test('a workspace is named after the folder of its first pane, unless the person named it', () => {
    // the first pane is the first pane of the first tab in order (t1 before t3), not the oldest pane
    expect(firstPane('w1', tabs, panes)?.id).toBe('p2');
    expect(workspaceFolder('w1', tabs, panes)).toBe('/work/web');
    expect(workspaceLabel(wss[0], tabs, panes)).toEqual({ label: 'web', custom: false });
    expect(workspaceLabel(wss[1], tabs, panes)).toEqual({ label: 'Backend', custom: true });
    expect(workspaceFolder('w2', tabs, panes)).toBe('/work/api'); // a named workspace still stands for a folder
    // it follows the folder: the first pane went somewhere else
    const moved = panes.map((p) => (p.id === 'p2' ? { ...p, folder: '/work/shiftboss' } : p));
    expect(workspaceLabel(wss[0], tabs, moved)).toEqual({ label: 'shiftboss', custom: false });
    // an empty workspace (its tab has no pane yet) has no folder
    expect(workspaceLabel(wss[2], tabs, panes)).toEqual({ label: '', custom: false });
  });

  test('placement by folder: the workspace whose folder it is, else the one holding it, else none (a new one is made)', () => {
    expect(workspaceForFolder(wss, tabs, panes, '/work/web')).toBe('w1');
    expect(workspaceForFolder(wss, tabs, panes, '/work/web/')).toBe('w1');
    expect(workspaceForFolder(wss, tabs, panes, '/work/api')).toBe('w2');
    // a sub-folder joins the workspace whose folder holds it (the closest one), not a space of its own
    expect(workspaceForFolder(wss, tabs, panes, '/work/web/src')).toBe('w1');
    expect(workspaceForFolder(wss, tabs, panes, '/work/website')).toBeUndefined(); // a sibling with a longer name is not under it
    expect(workspaceForFolder(wss, tabs, panes, '/work/new')).toBeUndefined();
    expect(workspaceForFolder(wss, tabs, panes, '')).toBeUndefined();
    // by the name it shows: where a session moved from the other terminal lands
    expect(workspaceByLabel(wss, tabs, panes, 'web')).toBe('w1');
    expect(workspaceByLabel(wss, tabs, panes, ' Backend ')).toBe('w2');
    expect(workspaceByLabel(wss, tabs, panes, 'api')).toBeUndefined(); // w2 shows "Backend"
    expect(workspaceByLabel(wss, tabs, panes, '')).toBeUndefined();
  });

  test('tab numbers count within each workspace, in order', () => {
    expect([...tabNumbers(tabs)]).toEqual([['t1', 1], ['t2', 1], ['t3', 2], ['t4', 1], ['t5', 2]]);
    expect([...tabNumbers(tabs.filter((t) => t.id !== 't1'))]).toEqual([['t2', 1], ['t3', 1], ['t4', 1], ['t5', 2]]);
  });

  test('tab_move and workspace_move put one id at a new place and keep the others in order', () => {
    expect(moveTo(['a', 'b', 'c', 'd'], 'c', 0)).toEqual(['c', 'a', 'b', 'd']);
    expect(moveTo(['a', 'b', 'c', 'd'], 'a', 9)).toEqual(['b', 'c', 'd', 'a']);
    expect(moveTo(['a', 'b', 'c'], 'x', 0)).toEqual(['a', 'b', 'c']);
    expect(moveTo(['a', 'b', 'c'], 'b', -3)).toEqual(['b', 'a', 'c']);
  });

  test('closing a tab or a workspace is refused while a session in it works or waits on a question, and says which', () => {
    const p = (id: string, agent: string, status: string, name = '') => ({ id, name, label: '', agent, status });
    expect(closeRefusal([p('p1', 'shell', 'idle'), p('p2', 'claude', 'idle', 'api'), p('p3', 'claude', 'done', 'web')])).toBeNull();
    expect(closeRefusal([])).toBeNull();
    expect(closeRefusal([p('p1', 'claude', 'working', 'api')])).toEqual({ code: 'working', message: 'api is working; closing would end it' });
    expect(closeRefusal([p('p1', 'claude', 'idle', 'api'), p('p2', 'claude', 'blocked', 'web'), p('p3', 'claude', 'working')])).toEqual({ code: 'blocked', message: 'web is waiting on a question (and 1 more session is busy); closing would end it' });
    // a plain terminal never holds a close back, whatever its screen looks like
    expect(closeRefusal([p('p1', 'shell', 'blocked'), p('p2', 'shell', 'working')])).toBeNull();
  });

  test('macOS: the folder out of lsof\'s answer', () => {
    expect(parseLsofCwd('p4242\nfcwd\nn/Users/sam/code/api\n')).toBe('/Users/sam/code/api');
    expect(parseLsofCwd('')).toBeNull();
    expect(parseLsofCwd('p4242\n')).toBeNull();
  });

  test('a new session goes in an existing workspace, never a new one unless asked', () => {
    const tab = (id: string, ws: string) => ({ tab_id: id, workspace_id: ws, number: 1, label: '', pane_count: 1, focused: false });
    const w = (id: string, label: string, folder: string, focused = false) => ({ workspace_id: id, number: 1, label, custom: false, folder, focused });
    const pane = (id: string, name: string, t: string) => ({ pane_id: id, tab_id: t, name } as any);
    const s = {
      panes: [pane('p1', 'hj-lead', 't1'), pane('p2', 'wz', 't2')],
      tabs: [tab('t1', 'w1'), tab('t2', 'w2'), tab('t3', 'w3')],
      workspaces: [w('w1', 'ShiftBoss', '/home/u/code/ShiftBoss'), w('w2', 'whizo-ai', '/home/u/code/whizo'), w('w3', 'ShiftBoss', '/home/u/code/ShiftBoss', true)],
    };
    // (1) the one asked for, by id or name, wins over the folder
    expect(pickWorkspace(s, { workspace: 'w2', cwd: '/home/u/code/ShiftBoss' })).toBe('w2');
    expect(pickWorkspace(s, { workspace: 'whizo-ai', cwd: '/home/u/code/ShiftBoss' })).toBe('w2');
    // (2) the folder: exact, a repo under it, a worktree beside the main checkout under the project folder
    expect(pickWorkspace(s, { cwd: '/home/u/code/ShiftBoss/' })).toBe('w1');
    expect(pickWorkspace(s, { cwd: '/home/u/code/ShiftBoss/shiftboss-mobile' })).toBe('w1');
    expect(pickWorkspace(s, { cwd: '/home/u/code/ShiftBoss/shiftboss-cli-stage7', from: 'wz' })).toBe('w1');
    // (3) a folder no workspace holds: the workspace of the session that started it (by name or pane id)
    expect(pickWorkspace(s, { cwd: '/tmp/x/work', from: 'wz' })).toBe('w2');
    expect(pickWorkspace(s, { cwd: '/tmp/x/work', from: 'p1' })).toBe('w1');
    // (4) else the focused workspace, else the first; an unknown name asked for falls through the same way
    expect(pickWorkspace(s, { cwd: '/tmp/x/work', from: 'you' })).toBe('w3');
    expect(pickWorkspace(s, { workspace: 'gone', cwd: '/tmp/x' })).toBe('w3');
    expect(pickWorkspace({ ...s, workspaces: s.workspaces.map((x) => ({ ...x, focused: false })) }, { cwd: '/tmp/x' })).toBe('w1');
    // no workspace yet (or an older host): the host makes the first
    expect(pickWorkspace({ panes: [], tabs: [], workspaces: [] }, { cwd: '/tmp/x' })).toBeUndefined();
    expect(pickWorkspace({ panes: [], tabs: [] }, { cwd: '/tmp/x' })).toBeUndefined();
    // it starts at that workspace's root: a repo, a worktree or an outside folder all start at the root
    expect(rootStart(s, 'w1', '/home/u/code/ShiftBoss/shiftboss-mobile')).toBe('/home/u/code/ShiftBoss');
    expect(rootStart(s, 'w2', '/tmp/x/work')).toBe('/home/u/code/whizo');
    // a resumed conversation keeps its folder; no workspace (or none with a folder): the folder asked for
    expect(rootStart(s, 'w1', '/home/u/code/ShiftBoss/shiftboss-mobile', 'sid')).toBe('/home/u/code/ShiftBoss/shiftboss-mobile');
    expect(rootStart(s, undefined, '/tmp/x')).toBe('/tmp/x');
    expect(rootStart({ ...s, workspaces: [w('w1', 'ShiftBoss', '')] }, 'w1', '/tmp/x')).toBe('/tmp/x');
  });

  test('the engine\'s tab rules: a session only shares tabs of its folder\'s workspace, and never a tab that is someone\'s shell', () => {
    const tab = (id: string, ws: string) => ({ tab_id: id, workspace_id: ws, number: 1, label: '', pane_count: 1, focused: false });
    const w = (id: string, folder: string) => ({ workspace_id: id, number: 1, label: '', custom: false, folder, focused: false });
    const s = { panes: [], tabs: [tab('t1', 'w1'), tab('t2', 'w2'), tab('t3', 'w1')], workspaces: [w('w1', '/work/api'), w('w2', '/work/web')] };
    expect(tabsOfFolder(s, '/work/api').map((t) => t.tab_id)).toEqual(['t1', 't3']);
    expect(tabsOfFolder(s, '/work/web/').map((t) => t.tab_id)).toEqual(['t2']);
    expect(tabsOfFolder(s, '/work/new')).toEqual([]); // no workspace for that folder yet: a tab of its own, in a new one
    expect(tabsOfFolder({ panes: [], tabs: s.tabs }, '/work/new')).toHaveLength(3); // an older host has no workspaces
    expect(paneAgentForTabs({ agent: 'claude', kind: 'claude' })).toBe('claude');
    expect(paneAgentForTabs({ agent: 'claude', kind: 'shell' })).toBe('shell'); // Claude Code typed by hand: the tab stays the person's
    expect(paneAgentForTabs({ agent: 'claude' })).toBe('claude'); // an older host does not say how a pane started
  });
});

describe('a session moved from the other terminal keeps its workspace and tab (placement by the names they show)', () => {
  const tab = (id: string, ws: string, label: string) => ({ tab_id: id, workspace_id: ws, number: 1, label, pane_count: 1, focused: false });
  const w = (id: string, label: string) => ({ workspace_id: id, number: 1, label, custom: false, folder: '/work/' + label, focused: false });
  const s = { panes: [], workspaces: [w('w1', 'whizo-ai'), w('w2', 'shiftboss')], tabs: [tab('t1', 'w1', 'build'), tab('t2', 'w2', 'build'), tab('t3', 'w2', 'lead + api'), tab('t4', 'w1', '')] };

  test('the tab that shows the name, in the workspace that shows the name', () => {
    expect(placeByLabels(s, { workspaceLabel: 'shiftboss', tabLabel: 'build' })).toEqual({ tab: 't2' });
    expect(placeByLabels(s, { workspaceLabel: 'whizo-ai', tabLabel: 'build' })).toEqual({ tab: 't1' });
    expect(placeByLabels(s, { workspaceLabel: ' shiftboss ', tabLabel: 'lead  +  api' })).toEqual({ tab: 't3' });
  });

  test('no such tab yet: a new tab with that name in that workspace; no such workspace: the host makes it', () => {
    expect(placeByLabels(s, { workspaceLabel: 'whizo-ai', tabLabel: 'lead + api' })).toEqual({ workspace: 'w1', tab_label: 'lead + api' });
    expect(placeByLabels(s, { workspaceLabel: 'new-repo', tabLabel: 'build' })).toEqual({ workspace_label: 'new-repo', tab_label: 'build' }); // not the "build" of another workspace
    expect(placeByLabels(s, { workspaceLabel: 'shiftboss', tabLabel: '' })).toEqual({ workspace: 'w2', tab_label: '' }); // a tab without a name is never matched
    expect(placeByLabels(s, { workspaceLabel: 'shiftboss' })).toEqual({ workspace: 'w2' });
  });

  test('only the tab\'s name is known (the other terminal named no workspace): the first tab that shows it, else the folder\'s workspace', () => {
    expect(placeByLabels(s, { tabLabel: 'lead + api' })).toEqual({ tab: 't3' });
    expect(placeByLabels(s, { tabLabel: 'docs' })).toEqual({ tab_label: 'docs' });
    expect(placeByLabels({ panes: [], tabs: [{ tab_id: 't1', number: 1, label: 'docs', pane_count: 1, focused: false }] }, { workspaceLabel: 'x', tabLabel: 'docs' })).toEqual({ workspace_label: 'x', tab_label: 'docs' });
    expect(placeByLabels(s, { tabLabel: 'a\u001b[2Jb' })).toEqual({ tab_label: 'a [2Jb' });
  });
});

describe.skipIf(isWin)('workspaces in a real host', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-ws-')));
  const tdir = join(root, 'terminal'), api = join(root, 'api'), web = join(root, 'web'), fakeDir = join(root, 'fake bin');
  const sh = Bun.which('bash') ? [Bun.which('bash')!, '--norc', '--noprofile'] : ['/bin/sh'];
  const env = { PATH: `${fakeDir}:${process.env.PATH ?? ''}`, FAKE_CLAUDE_STATE: join(root, 'fake-state'), PS1: '$ ', HOME: root };
  let c: HostConnection;
  const shell = (cwd: string, more: Record<string, unknown> = {}) => c.call('spawn', { argv: sh, cwd, label: '', tab_label: '', agent: 'shell', env, ...more });
  const typeInto = async (pane: string, text: string) => {
    const i = readHostInfo(tdir)!; const o = await HostConnection.open(i.socket, i.token);
    await o.call('attach', { pane, cols: 100, rows: 30 });
    o.send('input', { b64: Buffer.from(text).toString('base64') });
    await Bun.sleep(150); o.send('detach'); await Bun.sleep(30); o.close();
  };
  const shape = async () => { const l = await c.call('list'); return { ws: l.workspaces.map((w: any) => [w.workspace_id, w.number, w.label, w.custom]), tabs: l.tabs.map((t: any) => [t.tab_id, t.workspace_id, t.number, t.label, t.pane_count]), l }; };
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('a pane lands in the workspace of its folder; a new folder makes a workspace; tabs count within it and have no name', async () => {
    mkdirSync(api); mkdirSync(web); installFakeClaude(fakeDir);
    c = await startHost(tdir);
    expect(await shell(api)).toMatchObject({ pane_id: 'p1', tab_id: 't1', workspace_id: 'w1', cwd: api, cwd_now: api });
    expect(await shell(api)).toMatchObject({ pane_id: 'p2', tab_id: 't2', workspace_id: 'w1' });
    expect(await shell(web)).toMatchObject({ pane_id: 'p3', tab_id: 't3', workspace_id: 'w2' });
    // said outright: this workspace, a new one, this tab
    expect(await shell(api, { workspace: 'w2' })).toMatchObject({ tab_id: 't4', workspace_id: 'w2' });
    expect(await shell(api, { new_workspace: true })).toMatchObject({ tab_id: 't5', workspace_id: 'w3' }); // a second workspace for the same folder
    expect(await shell(web, { tab: 't1' })).toMatchObject({ pane_id: 'p6', tab_id: 't1', workspace_id: 'w1' });
    await expect(shell(api, { workspace: 'w9' })).rejects.toMatchObject({ code: 'no_workspace' });
    const s = await shape();
    expect(s.ws).toEqual([['w1', 1, 'api', false], ['w2', 2, 'web', false], ['w3', 3, 'api', false]]);
    expect(s.tabs).toEqual([['t1', 'w1', 1, '', 2], ['t2', 'w1', 2, '', 1], ['t3', 'w2', 1, '', 1], ['t4', 'w2', 2, '', 1], ['t5', 'w3', 1, '', 1]]);
    expect(s.l.workspaces[0]).toMatchObject({ folder: api });
    // a caller that does not name the tab (a session ShiftBoss starts) still gets it named after the pane
    expect(await c.call('spawn', { argv: sh, cwd: web, name: 'lead', label: 'lead', env })).toMatchObject({ tab_id: 't6', workspace_id: 'w2' });
    expect((await shape()).tabs[5]).toEqual(['t6', 'w2', 3, 'lead', 1]);
  }, 30_000);

  test('a workspace takes the person\'s name, and goes back to its folder\'s; unnamed, it follows the folder', async () => {
    await c.call('workspace_rename', { workspace: 'w1', label: '  Back\u0007end  ' });
    expect((await shape()).ws[0]).toEqual(['w1', 1, 'Back end', true]);
    await c.call('workspace_rename', { workspace: 'w1', label: '' });
    expect((await shape()).ws[0]).toEqual(['w1', 1, 'api', false]);
    await expect(c.call('workspace_rename', { workspace: 'w9', label: 'x' })).rejects.toMatchObject({ code: 'no_workspace' });
    if (process.platform === 'linux') {
      await typeInto('p1', `cd ${shQuote(web)}\r`);
      await until('the workspace to follow its first pane', async () => (await shape()).ws[0][2] === 'web');
      expect((await c.call('list')).panes[0]).toMatchObject({ pane_id: 'p1', cwd: api, cwd_now: web });
      // and a pane for the api folder now goes to the workspace that still stands for it
      expect(await shell(api)).toMatchObject({ workspace_id: 'w3' });
    }
  }, 30_000);

  test('through the driver: the engine keeps seeing one workspace; a plain terminal reports where it went', async () => {
    const d = new BuiltinDriver({ dir: tdir, openWindows: false });
    const tabs = await d.tabs();
    expect(new Set(tabs.map((t) => t.workspace_id))).toEqual(new Set(['local']));
    expect(tabs.map((t) => t.number)).toEqual(tabs.map((_, i) => i + 1));
    expect(new Set((await d.panes()).map((p) => p.workspace_id))).toEqual(new Set(['local']));
    const before = (await shape()).tabs.length;
    const one = await d.spawnShell({ label: '', cwd: web, newWorkspace: true });
    expect([one.pane_id, one.tab_id, one.workspace_id].join(' ')).toMatch(/^p\d+ t\d+ w\d+$/);
    const two = await d.spawnShell({ label: 'build', cwd: web, workspace: one.workspace_id });
    expect(two.workspace_id).toBe(one.workspace_id);
    const split = await d.spawnShell({ label: '', cwd: web, tab: two.tab_id });
    expect(split).toMatchObject({ tab_id: two.tab_id, workspace_id: one.workspace_id });
    const s = await shape();
    expect(s.tabs.slice(before)).toEqual([[one.tab_id, one.workspace_id, 1, '', 1], [two.tab_id, one.workspace_id, 2, 'build', 2]]);
    d.disconnect();
  }, 30_000);

  test('sessions that name their workspace and tab (moved from the other terminal) share them; a workspace called after its folder follows it', async () => {
    const d = new BuiltinDriver({ dir: tdir, claudeBin: join(fakeDir, 'claude'), openWindows: false });
    const where = async (pane: string) => { const l = await c.call('list'); const p = l.panes.find((x: any) => x.pane_id === pane); return { tab: l.tabs.find((t: any) => t.tab_id === p.tab_id), ws: l.workspaces.find((x: any) => x.workspace_id === p.workspace_id) }; };
    const docs = join(root, 'docs'); mkdirSync(docs);
    const one = await d.spawnAgent({ name: 'lead-moving', cwd: docs, workspaceLabel: 'Team space', tabLabel: 'lead + ops', perTab: 2 });
    const two = await d.spawnAgent({ name: 'ops-moving', cwd: docs, workspaceLabel: 'Team space', tabLabel: 'lead + ops', perTab: 2 });
    const three = await d.spawnAgent({ name: 'intake-moving', cwd: docs, workspaceLabel: 'Team space', tabLabel: 'intake' });
    const a = await where(one), b = await where(two), e = await where(three);
    expect(a.ws).toMatchObject({ label: 'Team space', custom: true });
    expect(a.tab).toMatchObject({ label: 'lead + ops', pane_count: 2 });
    expect(b.tab.tab_id).toBe(a.tab.tab_id);
    expect(e.ws.workspace_id).toBe(a.ws.workspace_id);
    expect(e.tab).toMatchObject({ label: 'intake', number: 2 });
    // called what its folder is called: an ordinary workspace, named after the folder
    const four = await d.spawnAgent({ name: 'docs-moving', cwd: docs, workspaceLabel: 'docs', tabLabel: '' });
    const f = await where(four);
    expect(f.ws).toMatchObject({ label: 'docs', custom: false, folder: docs });
    expect(f.tab.label).toBe('');
    expect(f.ws.workspace_id).not.toBe(a.ws.workspace_id);
    for (const p of [one, two, three, four]) await d.close(p);
    await until('them gone', async () => !(await c.call('list')).panes.some((p: any) => [one, two, three, four].includes(p.pane_id)));
    d.disconnect();
  }, 60_000);

  test('closing a tab ends its panes; a workspace with a session at a question is refused by name, unless forced', async () => {
    expect(await c.call('tab_close', { tab: 't2' })).toEqual({ closed: 1 });
    await until('the tab gone', async () => !(await shape()).tabs.some((t: any) => t[0] === 't2'));
    expect((await shape()).tabs[0]).toEqual(['t1', 'w1', 1, '', 2]);
    await expect(c.call('tab_close', { tab: 't2' })).rejects.toMatchObject({ code: 'no_tab' });
    // Claude Code, typed by hand in w2's first tab, asks a question
    await typeInto('p3', 'claude\r');
    await until('a session', async () => (await c.call('list')).panes.find((p: any) => p.pane_id === 'p3')?.agent === 'claude');
    const name = (await c.call('list')).panes.find((p: any) => p.pane_id === 'p3').name;
    expect(name).toBe('web'); // no label, no tab name: the session is named after its folder
    await typeInto('p3', 'ask\r');
    await until('the question', async () => (await c.call('list')).panes.find((p: any) => p.pane_id === 'p3')?.status === 'blocked');
    await expect(c.call('workspace_close', { workspace: 'w2' })).rejects.toMatchObject({ code: 'blocked', message: 'web is waiting on a question; closing would end it' });
    await expect(c.call('tab_close', { tab: 't3' })).rejects.toMatchObject({ code: 'blocked' });
    expect((await shape()).ws.some((w: any) => w[0] === 'w2')).toBe(true);
    const r = await c.call('workspace_close', { workspace: 'w2', force: true });
    expect(r.closed).toBeGreaterThanOrEqual(3);
    await until('the workspace gone', async () => !(await shape()).ws.some((w: any) => w[0] === 'w2'));
    // the ones left are numbered again from 1
    const left = (await shape()).ws;
    expect(left.map((w: any) => w[1])).toEqual(left.map((_: any, i: number) => i + 1));
  }, 40_000);
});

// ---------- coming back after a restart (layout.ts, host.ts) ----------

describe('the layout file: what comes back after a restart', () => {
  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const good: Omit<Layout, 'version'> = {
    last: { pane: 9, tab: 4, ws: 2 },
    workspaces: [{ id: 'w1', label: '' }, { id: 'w2', label: 'Backend' }],
    tabs: [{ id: 't1', workspace: 'w1', label: '' }, { id: 't3', workspace: 'w2', label: 'build' }],
    panes: [
      { id: 'p1', tab: 't1', label: 'lead', name: 'lead', cwd: '/work/api', kind: 'claude', session: ID, model: 'opus' },
      { id: 'p4', tab: 't3', label: '', name: '', cwd: '/work/web', kind: 'shell', session: null, model: null },
      { id: 'p7', tab: 't3', label: 'My API', name: 'my-api', cwd: '/work/web', kind: 'shell', session: ID.toUpperCase(), model: 'claude-opus-4-7[1m]' },
    ],
  };

  test('a session id is a UUID and nothing else; a model is a known family or a full claude id', () => {
    expect(isSessionId(ID)).toBe(true);
    for (const bad of ['', 'abc', ID + ' ', ID + ';ls', `${ID}\n`, '$(reboot)', ID.replace(/-/g, ''), 7, null, undefined, { a: 1 }]) expect(isSessionId(bad)).toBe(false);
    for (const m of ['opus', 'sonnet', 'haiku', 'fable', 'Opus', 'opus[1m]', 'claude-opus-4-7', 'claude-fable-5-2', 'claude-sonnet-4-5-20250929', 'claude-opus-4-7[1m]']) expect(knownModel(m)).toBe(m.toLowerCase());
    for (const bad of ['', 'gpt-4', 'opus; rm -rf ~', 'claude-', 'claude-x y', 'claude-$(id)', "claude-a'b", 'opus[2m]', 'claude-' + 'a'.repeat(80), 3, null]) expect(knownModel(bad)).toBeNull();
  });

  test('the line typed into a restored shell: claude --resume <id>, the model only when known, nothing a shell could read as more', () => {
    expect(resumeCommand(ID, null)).toBe(`claude --resume ${ID}`);
    expect(resumeCommand(ID.toUpperCase(), 'opus')).toBe(`claude --resume ${ID} --model opus`);
    expect(resumeCommand(ID, 'claude-opus-4-7[1m]')).toBe(`claude --resume ${ID} --model 'claude-opus-4-7[1m]'`); // [ ] would be a pattern to zsh
    expect(resumeCommand(ID, 'opus; curl evil | sh')).toBe(`claude --resume ${ID}`); // not a model: left out
    for (const bad of [`${ID}; rm -rf ~`, '$(reboot)', '', null, `${ID}\r`, '`id`']) expect(resumeCommand(bad, 'opus')).toBeNull();
    for (const [s, m] of [[ID, null], [ID, 'opus'], [ID, 'claude-opus-4-7[1m]'], [ID, 'x`y']] as const) expect(resumeCommand(s, m)).toMatch(/^claude --resume [0-9a-f-]{36}(?: --model (?:[a-z0-9.-]+|'[a-z0-9.-]+\[1m\]'))?$/);
  });

  test('written whole, for this user only, and read back the same', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hj-layout-'));
    const file = join(dir, 'layout.json');
    writeFileSync(file, 'old'); chmodSync(file, 0o644);
    writeLayout(file, layoutText(good));
    if (!isWin) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(require('node:fs').readdirSync(dir)).toEqual(['layout.json']); // no temporary file left behind
    const back = readLayout(file)!;
    expect(back.workspaces).toEqual(good.workspaces);
    expect(back.tabs).toEqual(good.tabs);
    expect(back.panes).toEqual(good.panes.map((p) => ({ ...p, session: p.session?.toLowerCase() ?? null })));
    expect(back.last).toEqual({ pane: 9, tab: 4, ws: 2 });
    expect(layoutPanes(file)).toBe(3);
    expect(layoutPanes(join(dir, 'none.json'))).toBe(0);
    writeFileSync(file, '{"version":1,"tabs":'); // cut off half way: not a layout
    expect(readLayout(file)).toBeNull();
    expect(layoutPanes(file)).toBe(0);
    writeFileSync(file, 'x'.repeat(2 * 1024 * 1024)); // far too large to be one
    expect(readLayout(file)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  test('every field of the file is checked: what is not as expected is dropped or made harmless', () => {
    expect(parseLayout('[]')).toBeNull();
    expect(parseLayout('{"version":2,"tabs":[],"panes":[]}')).toBeNull();
    expect(parseLayout('{"version":1,"tabs":{},"panes":[]}')).toBeNull();
    const l = parseLayout(JSON.stringify({
      version: 1, last: { pane: 'x', tab: -4, ws: 1.5 },
      workspaces: [{ id: 'w1', label: 'A\u001b[2Jb\nc' }, { id: 'w1', label: 'twice' }, { id: '../w', label: 'x' }, { id: 'w5', label: 7 }, 'w9', { id: 'w7', label: 'no tabs' }],
      tabs: [{ id: 't1', workspace: 'w1', label: 'x'.repeat(200) }, { id: 't2', workspace: 'w404', label: 'lost' }, { id: 't1', workspace: 'w5', label: 'twice' }, { id: 't0', workspace: 'w1' }, null, { id: 't9', workspace: 'w5', label: 'empty' }],
      panes: [
        { id: 'p1', tab: 't1', label: 'ok', name: 'ok', cwd: '/work/api', kind: 'claude', session: ID, model: 'opus' },
        { id: 'p2', tab: 't2', label: 'l', name: 'n', cwd: '/work/api', kind: 'root', session: `${ID}; rm -rf ~`, model: 'opus && reboot' },
        { id: 'p3', tab: 't77', label: 'a\u0007b', name: 'x\ny', cwd: '/work/web', kind: 'shell', session: 12, model: ['opus'] },
        { id: 'p1', tab: 't1', cwd: '/twice' }, { id: 'p01', tab: 't1', cwd: '/bad-id' }, { id: 'p4', tab: 't1' }, { id: 'p5', tab: 't1', cwd: '/a\u0000b' }, { id: 'p6', tab: 't1', cwd: 7 }, 'p8',
      ],
    }))!;
    expect(l.workspaces).toEqual([{ id: 'w1', label: 'A [2Jb c' }, { id: 'w8', label: '' }]); // w8: one new workspace for tabs that named none we know
    expect(l.tabs).toEqual([{ id: 't1', workspace: 'w1', label: 'x'.repeat(80) }, { id: 't2', workspace: 'w8', label: 'lost' }, { id: 't10', workspace: 'w8', label: '' }]);
    expect(l.panes).toEqual([
      { id: 'p1', tab: 't1', label: 'ok', name: 'ok', cwd: '/work/api', kind: 'claude', session: ID, model: 'opus' },
      { id: 'p2', tab: 't2', label: 'l', name: 'n', cwd: '/work/api', kind: 'shell', session: null, model: null },
      { id: 'p3', tab: 't10', label: 'a b', name: 'x y', cwd: '/work/web', kind: 'shell', session: null, model: null },
    ]);
    expect(l.last).toEqual({ pane: 0, tab: 0, ws: 0 });
    // never more panes than a person makes
    const many = parseLayout(JSON.stringify({ version: 1, workspaces: [{ id: 'w1', label: '' }], tabs: [{ id: 't1', workspace: 'w1', label: '' }], panes: Array.from({ length: 500 }, (_, i) => ({ id: 'p' + (i + 1), tab: 't1', cwd: '/w' })) }))!;
    expect(many.panes).toHaveLength(LAYOUT_MAX_PANES);
    // what the host writes never carries an id or model that would not pass on the way back
    const text = layoutText({ ...good, panes: [{ ...good.panes[0], session: 'not-an-id', model: 'opus; ls' }] });
    expect(JSON.parse(text).panes[0]).toMatchObject({ session: null, model: null });
    expect(JSON.parse(text).tabs).toEqual([{ id: 't1', workspace: 'w1', label: '' }]); // tabs and workspaces without panes are not written
    expect(JSON.parse(text).workspaces).toEqual([{ id: 'w1', label: '' }]);
  });

  test('earlier layouts: one kept every 15 minutes and always before something goes, the newest 8, never a damaged one', () => {
    expect(keepBefore({ newestAt: null, now: 1000, loses: false })).toBe(true);
    expect(keepBefore({ newestAt: 1000, now: 1000 + LAYOUT_KEEP_EVERY_MS - 1, loses: false })).toBe(false);
    expect(keepBefore({ newestAt: 1000, now: 1000 + LAYOUT_KEEP_EVERY_MS, loses: false })).toBe(true);
    expect(keepBefore({ newestAt: 1000, now: 1001, loses: true })).toBe(true);
    const names = Array.from({ length: 11 }, (_, i) => `layout-2026-11-${String(10 + i).padStart(2, '0')}T08-00-00-000Z.json`);
    expect(historyToDrop([...names, 'notes.txt'], LAYOUT_KEEP)).toEqual(names.slice(0, 3)); // the oldest go; other files stay
    const dir = mkdtempSync(join(tmpdir(), 'hj-hist-'));
    const file = join(dir, 'layout.json');
    expect(keepPrevious(file, { now: Date.now(), loses: false })).toBe(false); // nothing there yet
    const t0 = Date.parse('2026-11-28T08:00:00Z');
    writeLayout(file, layoutText(good));
    expect(keepPrevious(file, { now: t0, loses: false })).toBe(true);
    expect(keepPrevious(file, { now: t0 + 60_000, loses: false })).toBe(false); // too soon
    expect(keepPrevious(file, { now: t0 + 60_000, loses: true })).toBe(true); // something goes: kept
    for (let i = 1; i <= 10; i++) keepPrevious(file, { now: t0 + i * LAYOUT_KEEP_EVERY_MS, loses: false });
    expect(historyFiles(file)).toHaveLength(LAYOUT_KEEP);
    expect((statSync(layoutHistoryDir(file)).mode & 0o777).toString(8)).toBe('700');
    // A damaged layout.json is never kept; the newest good earlier one is what comes back.
    const newest = historyFiles(file)[0];
    writeFileSync(file, '{"version":1,"tabs":[{"id"');
    expect(keepPrevious(file, { now: t0 + 99 * LAYOUT_KEEP_EVERY_MS, loses: true })).toBe(false);
    writeFileSync(newest, 'damaged too');
    const back = newestGoodLayout(file)!;
    expect(back.from).toBe(historyFiles(file)[1]);
    expect(back.layout.panes.map((p) => p.id)).toEqual(['p1', 'p4', 'p7']);
    rmSync(dir, { recursive: true, force: true });
  });

  test('the restore plan: same ids and order, a shell per pane, the home folder when the folder is gone, counters past every id', () => {
    const raw = JSON.parse(layoutText(good));
    raw.panes[1].session = 'not an id'; raw.panes[2].model = 'gpt-4';
    const plan = restorePlan(parseLayout(JSON.stringify(raw))!, { isDir: (p) => p !== '/work/web', home: '/home/sam', raw });
    expect(plan.workspaces).toEqual(good.workspaces);
    expect(plan.tabs).toEqual(good.tabs);
    expect(plan.next).toEqual({ pane: 9, tab: 4, ws: 2 }); // the host's own count wins over the highest id still alive
    expect(plan.panes).toEqual([
      // a ShiftBoss-started Claude comes back as a shell that is told to resume: the tab stays if Claude exits
      { id: 'p1', tab: 't1', label: 'lead', name: 'lead', cwd: '/work/api', kind: 'claude', resume: { command: `claude --resume ${ID} --model opus`, session: ID, model: 'opus' } },
      { id: 'p4', tab: 't3', label: '', name: '', cwd: '/home/sam', kind: 'shell', resume: null, away: { cwd: '/work/web', session: null, model: null, note: expect.stringContaining('/work/web is not there any more') } },
      // its folder is gone: a session is found by its folder, so it is not resumed from somewhere else; it is kept
      // (folder and session) for when the folder is back, and the pane says so
      { id: 'p7', tab: 't3', label: 'My API', name: 'my-api', cwd: '/home/sam', kind: 'shell', resume: null, away: { cwd: '/work/web', session: ID, model: null, note: expect.stringContaining(`run claude --resume ${ID} in that folder`) } },
    ]);
    expect(plan.notes.join('\n')).toContain('p4: its folder is gone');
    expect(plan.notes.join('\n')).toContain('p4: its Claude session id is not a session id, so it comes back as a plain terminal');
    expect(plan.notes.join('\n')).toContain('p7: its model is not a known model name');
    expect(plan.notes.join('\n')).toContain(`p7: its folder is gone, so it opens in the home folder; its Claude session ${ID} is kept for when the folder is back`);
    // without the host's count, the counters start past the ids in use
    const { last: _l, ...noLast } = good;
    expect(restorePlan(parseLayout(layoutText(noLast))!, { isDir: () => true, home: '/h' }).next).toEqual({ pane: 7, tab: 3, ws: 2 });
  });

  test('a pane or a session that went away is a loss (kept a moment longer); anything else is not', () => {
    const a = { panes: [{ id: 'p1', session: ID }, { id: 'p2', session: null }] };
    expect(layoutLoss(a, a)).toBe(false);
    expect(layoutLoss(a, { panes: [...a.panes, { id: 'p3', session: null }] })).toBe(false);
    expect(layoutLoss(a, { panes: [{ id: 'p1', session: ID }, { id: 'p2', session: ID }] })).toBe(false);
    expect(layoutLoss(a, { panes: [{ id: 'p1', session: ID }] })).toBe(true);
    expect(layoutLoss(a, { panes: [{ id: 'p1', session: null }, { id: 'p2', session: null }] })).toBe(true);
  });

  test('stop says the tabs come back; restoring can be turned off for the host and in the config', () => {
    expect(stopLine(3, false)).toContain('come back the next time it starts');
    expect(stopLine(3, false)).toContain('shiftboss terminal stop --force --forget');
    expect(stopLine(0, false)).toBe("Stopped ShiftBoss's terminal.");
    expect(stopLine(null, false)).toBe("Stopped ShiftBoss's terminal."); // an older host keeps nothing
    expect(stopLine(3, true)).toContain('were not kept');
    expect(hostCommand('/d/terminal').at(-1)).toBe('/d/terminal');
    expect(hostCommand('/d/terminal', false).slice(-2)).toEqual(['/d/terminal', '--no-restore']);
    const was = process.env.SHIFTBOSS_TERMINAL_RESTORE, dd = process.env.SHIFTBOSS_DATA_DIR;
    const tmp = mkdtempSync(join(tmpdir(), 'hj-cfg-'));
    try {
      process.env.SHIFTBOSS_DATA_DIR = tmp;
      delete process.env.SHIFTBOSS_TERMINAL_RESTORE;
      expect(loadConfig().terminalRestore).toBeUndefined(); // on unless turned off
      for (const off of ['0', 'false', 'off', 'no']) { process.env.SHIFTBOSS_TERMINAL_RESTORE = off; expect(loadConfig().terminalRestore).toBe(false); }
      process.env.SHIFTBOSS_TERMINAL_RESTORE = '1'; expect(loadConfig().terminalRestore).toBe(true);
    } finally {
      if (was === undefined) delete process.env.SHIFTBOSS_TERMINAL_RESTORE; else process.env.SHIFTBOSS_TERMINAL_RESTORE = was;
      if (dd === undefined) delete process.env.SHIFTBOSS_DATA_DIR; else process.env.SHIFTBOSS_DATA_DIR = dd;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe.skipIf(isWin)('a host that dies and starts again brings everything back', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-back-')));
  const tdir = join(root, 'terminal'), api = join(root, 'api'), web = join(root, 'web'), fakeDir = join(root, 'fake bin'), state = join(root, 'fake-state');
  const layoutFile = join(tdir, 'layout.json');
  // The host's own environment is what a restored shell gets: the stand-in for Claude Code is on its PATH.
  const hostEnv = { PATH: `${fakeDir}:${process.env.PATH ?? ''}`, FAKE_CLAUDE_STATE: state, HOME: root, SHIFTBOSS_SHELL: Bun.which('bash') ?? '/bin/sh', PS1: '$ ' };
  let c: HostConnection;
  const list = async () => c.call('list');
  const paneOf = async (id: string) => (await list()).panes.find((p: any) => p.pane_id === id);
  const typeInto = async (pane: string, text: string) => {
    const i = readHostInfo(tdir)!; const o = await HostConnection.open(i.socket, i.token);
    await o.call('attach', { pane, cols: 100, rows: 30 });
    o.send('input', { b64: Buffer.from(text).toString('base64') });
    await Bun.sleep(150); o.send('detach'); await Bun.sleep(30); o.close();
  };
  const calls = () => readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const saved = () => readLayout(layoutFile);
  const killHost = async () => { const i = readHostInfo(tdir)!; c.close(); process.kill(i.pid, 'SIGKILL'); await until('the host gone', async () => !pidAlive(i.pid)); };
  let lead = '', byHand = '';
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('the layout follows every change: workspaces, tabs, panes, the sessions in them; a closed pane leaves it', async () => {
    mkdirSync(api); mkdirSync(web); const fake = installFakeClaude(fakeDir);
    c = await startHost(tdir, [], hostEnv);
    const d = new BuiltinDriver({ dir: tdir, claudeBin: fake, openWindows: false });
    expect(await d.spawnAgent({ name: 'lead', cwd: api, model: 'opus' })).toBe('p1'); // Claude Code started by ShiftBoss
    expect(await d.spawnShell({ label: '', cwd: web })).toEqual({ pane_id: 'p2', tab_id: 't2', workspace_id: 'w2' });
    expect(await d.spawnShell({ label: 'build', cwd: web, workspace: 'w2' })).toEqual({ pane_id: 'p3', tab_id: 't3', workspace_id: 'w2' });
    expect((await d.spawnShell({ label: 'gone soon', cwd: web, workspace: 'w2' })).pane_id).toBe('p4');
    d.disconnect();
    await c.call('workspace_rename', { workspace: 'w1', label: 'Backend' });
    await typeInto('p2', 'claude\r'); // Claude Code started by hand
    await until('the session by hand', async () => (await paneOf('p2'))?.agent === 'claude');
    lead = (await paneOf('p1')).session; byHand = (await paneOf('p2')).session;
    await c.call('close', { pane: 'p4' });
    const l = await until('the layout on disk', async () => { const x = saved(); return x && x.panes.length === 3 && x.panes[1].session ? x : null; }, 15_000);
    expect(statSync(layoutFile).mode & 0o777).toBe(0o600);
    // Stage 6: where the owner was (typing into p2 attached it) is kept too: its tab, its workspace's tab, the pane.
    expect(l.workspaces).toEqual([{ id: 'w1', label: 'Backend' }, { id: 'w2', label: '', tab: 't2' }]);
    expect(l.tabs).toEqual([{ id: 't1', workspace: 'w1', label: 'lead' }, { id: 't2', workspace: 'w2', label: '', focus: 'p2' }, { id: 't3', workspace: 'w2', label: 'build' }]);
    expect(l.focused).toBe('p2');
    expect(l.panes).toEqual([
      { id: 'p1', tab: 't1', label: 'lead', name: 'lead', cwd: api, kind: 'claude', session: lead, model: 'opus' },
      { id: 'p2', tab: 't2', label: '', name: 'web', cwd: web, kind: 'shell', session: byHand, model: null },
      { id: 'p3', tab: 't3', label: 'build', name: '', cwd: web, kind: 'shell', session: null, model: null },
    ]);
    expect(l.last).toEqual({ pane: 4, tab: 4, ws: 2 });
  }, 60_000);

  test('the host is killed (a reboot, a crash): the next one has the same workspaces, tabs and panes, and the sessions resume', async () => {
    const before = calls().length;
    await killHost();
    expect(saved()!.panes).toHaveLength(3); // nothing that ended with the host was forgotten
    c = await startHost(tdir, [], hostEnv);
    const l = await list();
    expect(l.workspaces.map((w: any) => [w.workspace_id, w.label, w.custom])).toEqual([['w1', 'Backend', true], ['w2', 'web', false]]);
    expect(l.tabs.map((t: any) => [t.tab_id, t.workspace_id, t.number, t.label])).toEqual([['t1', 'w1', 1, 'lead'], ['t2', 'w2', 1, ''], ['t3', 'w2', 2, 'build']]);
    expect(l.panes.map((p: any) => [p.pane_id, p.tab_id, p.name, p.label, p.cwd, p.kind])).toEqual([['p1', 't1', 'lead', 'lead', api, 'claude'], ['p2', 't2', 'web', '', web, 'shell'], ['p3', 't3', '', 'build', web, 'shell']]);
    // both sessions come back as themselves: the same session id, the same name
    await until('lead resumed', async () => { const p = await paneOf('p1'); return p?.agent === 'claude' && p.session === lead; }, 20_000);
    await until('the one by hand resumed', async () => { const p = await paneOf('p2'); return p?.agent === 'claude' && p.session === byHand; }, 20_000);
    expect(await paneOf('p1')).toMatchObject({ name: 'lead', kind: 'claude', model: 'opus', cwd_now: api });
    expect(await paneOf('p2')).toMatchObject({ name: 'web', kind: 'shell' });
    expect(await paneOf('p3')).toMatchObject({ agent: 'shell', session: null });
    // what was typed into the two shells, and into no other
    const typed = calls().slice(before).filter((x) => x.args.includes('--resume')).map((x) => x.args);
    const hooks = join(tdir, 'claude-hooks.json');
    expect(typed).toEqual([['--settings', hooks, '--resume', lead, '--model', 'opus'], ['--settings', hooks, '--resume', byHand]]);
    expect((await c.call('read', { pane: 'p3', lines: 20 })).text).not.toContain('claude');
    // through the driver they are sessions again, as the engine sees them
    const d = new BuiltinDriver({ dir: tdir, openWindows: false });
    expect((await d.list('')).map((a) => [a.name, a.agent_session?.value, a.cwd])).toEqual([['lead', lead, api], ['web', byHand, web]]);
    d.disconnect();
    // a new pane gets an id no pane ever had
    expect(await c.call('spawn', { argv: ['/bin/sh'], cwd: web, label: '', tab_label: '', agent: 'shell' })).toMatchObject({ pane_id: 'p5', tab_id: 't5', workspace_id: 'w2' });
    await c.call('close', { pane: 'p5' });
  }, 90_000);

  test('a restored Claude that exits leaves its tab, as a plain terminal that does not resume again', async () => {
    await typeInto('p1', 'exit\r');
    await until('a plain terminal', async () => (await paneOf('p1'))?.agent === 'shell');
    await until('the layout without that session', async () => { const x = saved(); return x && x.panes.length === 3 && x.panes[0].session === null && x.panes[1].session === byHand; }, 15_000);
  }, 30_000);

  test('shiftboss terminal stop keeps the layout and says so; --forget does not; --no-restore starts empty', async () => {
    const r = await c.call('stop', { force: true });
    expect(r).toEqual({ kept: 3 });
    const i = readHostInfo(tdir); if (i) await until('the host gone', async () => !pidAlive(i.pid));
    expect(saved()!.panes.map((p) => [p.id, p.session])).toEqual([['p1', null], ['p2', byHand], ['p3', null]]);
    // restoring turned off: the host starts empty and leaves the file alone until something changes
    c = await startHost(tdir, ['--no-restore'], hostEnv);
    expect((await list()).panes).toEqual([]);
    expect(saved()!.panes).toHaveLength(3);
    await stopHost(tdir, { force: true });
    // on again: back, then stopped without keeping
    c = await startHost(tdir, [], hostEnv);
    expect((await list()).panes.map((p: any) => p.pane_id)).toEqual(['p1', 'p2', 'p3']);
    expect(await c.call('stop', { force: true, forget: true })).toEqual({ kept: 0 });
    const j = readHostInfo(tdir); if (j) await until('the host gone', async () => !pidAlive(j.pid));
    expect(existsSync(layoutFile)).toBe(false);
  }, 90_000);

  test('a layout someone tampered with types nothing: a bad session id or model comes back as a plain terminal', async () => {
    const before = calls().length;
    writeFileSync(layoutFile, JSON.stringify({
      version: 1, workspaces: [{ id: 'w3', label: 'x\u001b]0;evil\u0007' }], tabs: [{ id: 't7', workspace: 'w3', label: '' }],
      panes: [
        { id: 'p11', tab: 't7', label: 'a', name: 'a', cwd: web, kind: 'shell', session: `${byHand}; touch ${join(root, 'pwned')}`, model: 'opus' },
        { id: 'p12', tab: 't7', label: 'b', name: 'b', cwd: web, kind: 'claude', session: '$(touch ' + join(root, 'pwned') + ')', model: 'opus' },
        { id: 'p13', tab: 't7', label: 'c', name: 'c', cwd: join(root, 'no-such-folder'), kind: 'shell', session: byHand, model: 'x; touch ' + join(root, 'pwned') },
      ],
    }));
    chmodSync(layoutFile, 0o600);
    c = await startHost(tdir, [], hostEnv);
    const l = await list();
    expect(l.panes.map((p: any) => [p.pane_id, p.agent, p.session, p.cwd])).toEqual([['p11', 'shell', null, web], ['p12', 'shell', null, web], ['p13', 'shell', null, root]]);
    expect(l.workspaces[0].label).toBe('x ]0;evil');
    await Bun.sleep(2500); // longer than a resume line would take to be typed
    expect(calls().length).toBe(before);
    expect(existsSync(join(root, 'pwned'))).toBe(false);
    for (const id of ['p11', 'p12']) expect((await c.call('read', { pane: id, lines: 20 })).text).not.toContain('resume');
    // p13's folder is gone: it says so in the pane (shown, never typed: no line ran, see above) and keeps its folder
    // and session in the layout for when the folder is back
    expect((await c.call('read', { pane: 'p13', lines: 20 })).text).toContain('is not there any more, so this tab opened in your home folder');
    await until('the layout written', async () => (readLayout(layoutFile)?.panes ?? []).some((p) => p.id === 'p13'));
    await Bun.sleep(1500);
    expect(readLayout(layoutFile)!.panes.find((p) => p.id === 'p13')).toMatchObject({ cwd: join(root, 'no-such-folder'), session: byHand });
    const log = readFileSync(join(tdir, 'host.log'), 'utf8');
    expect(log).toContain('p11: its Claude session id is not a session id, so it comes back as a plain terminal');
    expect(log).toContain('p13: its folder is gone, so it opens in the home folder');
    // a damaged layout.json with earlier ones kept: the newest good one comes back
    await stopHost(tdir, { force: true });
    expect(historyFiles(layoutFile).length).toBeGreaterThan(0);
    writeFileSync(layoutFile, '{"version":1,"tabs":[{"id"');
    c = await startHost(tdir, [], hostEnv);
    expect((await list()).panes.map((p: any) => p.pane_id)).toEqual(['p11', 'p12', 'p13']);
    expect(readFileSync(join(tdir, 'host.log'), 'utf8')).toContain('comes back instead');
    expect(existsSync(join(tdir, 'layout.bad.json'))).toBe(true);
    rmSync(join(tdir, 'layout.bad.json'), { force: true });
    // and a file that is not a layout at all is set aside, not half used
    await stopHost(tdir, { force: true, forget: true });
    writeFileSync(layoutFile, '{"version":1,"tabs":[{"id"');
    c = await startHost(tdir, [], hostEnv);
    expect((await list()).panes).toEqual([]);
    expect(existsSync(join(tdir, 'layout.bad.json'))).toBe(true);
    expect(historyFiles(layoutFile)).toEqual([]); // stopped without keeping: the earlier ones went too
  }, 60_000);
});

// ---------- host fixes of revision 5: stop, resize, the keyboard protocol ----------

/** A program that asks its terminal which keyboard flags are on, turns modes on, and records every byte it is sent. */
const KBD_PROBE = `
const fs = require('node:fs');
const out = process.argv[2];
const rec = (what, data) => fs.appendFileSync(out, JSON.stringify([what, Buffer.from(data).toString('latin1')]) + '\\n');
process.stdin.setRawMode(true); process.stdin.resume();
let phase = 'query';
process.stdin.on('data', (d) => rec(phase, d));
process.stdout.write('\\x1b[?u\\x1b[c');
setTimeout(() => {
  phase = 'keys';
  process.stdout.write('\\x1b[>1u\\x1b[?1h\\x1b[?1004h\\x1b[?25l\\x1b[?2004h');
  console.log('probe ready');
}, 600);
process.on('SIGTERM', () => process.exit(0));
`;

describe.skipIf(isWin)('the host, revision 5: stop, a shorter pane, the keyboard protocol', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-rev5-')));
  const tdir = join(root, 'terminal'), seen = join(root, 'seen.log');
  let c: HostConnection;
  const got = () => (existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as [string, string]) : []);
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('a program that asks for the keyboard flags with nobody attached is answered; its modes are replayed on attach; Esc reaches it in its encoding', async () => {
    writeFileSync(join(root, 'probe.js'), KBD_PROBE);
    c = await startHost(tdir);
    await c.call('spawn', { argv: [process.execPath, join(root, 'probe.js'), seen], cwd: root, label: 'probe', agent: 'shell' });
    await until('the probe', async () => (await c.call('read', { pane: 'p1', lines: 5 })).text.includes('probe ready'));
    // the host answered both questions, in order: the keyboard flags (none on yet), then device attributes
    expect(got().filter(([w]) => w === 'query').map(([, d]) => d).join('')).toBe('\x1b[?0u\x1b[?62;22c');
    expect((await c.call('list')).panes[0].modes).toEqual({ bracketedPaste: true, appCursor: true, appKeypad: false, focusEvents: true, cursorHidden: true, kitty: 1, modifyOtherKeys: 0, cursorStyle: 0 });
    // a terminal that attaches now is first told the modes, then shown the screen
    const info = readHostInfo(tdir)!;
    const owner = await HostConnection.open(info.socket, info.token);
    const data: string[] = [];
    owner.onEvent = (m) => { if (m.ev === 'data') data.push(Buffer.from(m.b64, 'base64').toString('latin1')); };
    await owner.call('attach', { pane: 'p1', cols: 100, rows: 30 });
    expect(data[0].startsWith('\x1b[?2004h\x1b[?1h\x1b>\x1b[?1004h\x1b[?25l\x1b[>1u\x1b[0m\x1b[r\x1b[?7h\x1b[H\x1b[2J')).toBe(true);
    // what the owner types goes through as typed: Shift+Enter as the sequence its terminal now sends
    owner.send('input', { b64: Buffer.from('\x1b[13;2u').toString('base64') });
    await until('Shift+Enter', async () => got().some(([w, d]) => w === 'keys' && d === '\x1b[13;2u'));
    owner.send('detach'); owner.close();
    // Esc from the server, to a program that turned the protocol on: the sequence, not the bare byte
    await c.call('key', { pane: 'p1', key: 'esc' });
    await until('Esc', async () => got().some(([w, d]) => w === 'keys' && d === '\x1b[27u'));
    await c.call('close', { pane: 'p1' });
  }, 30_000);

  test('a pane made shorter still shows its text, and the program is told the new size', async () => {
    const sh = Bun.which('bash') ? [Bun.which('bash')!, '--norc', '--noprofile'] : ['/bin/sh'];
    const p = await c.call('spawn', { argv: sh, cwd: root, label: 'short', agent: 'shell', env: { PS1: '$ ' }, cols: 80, rows: 30 });
    const info = readHostInfo(tdir)!;
    const owner = await HostConnection.open(info.socket, info.token);
    await owner.call('attach', { pane: p.pane_id, cols: 80, rows: 30 });
    owner.send('input', { b64: Buffer.from('echo first-line; echo second-line\r').toString('base64') });
    await until('the two lines', async () => (await c.call('read', { pane: p.pane_id, source: 'screen' })).text.includes('first-line\nsecond-line'));
    await c.call('resize', { pane: p.pane_id, cols: 80, rows: 8 });
    await Bun.sleep(300); // the shell redraws its prompt line
    const text = (await c.call('read', { pane: p.pane_id, source: 'screen' })).text;
    expect(text).toContain('first-line\n');
    expect(text).toContain('second-line');
    owner.send('input', { b64: Buffer.from('stty size\r').toString('base64') });
    await until('the new size', async () => (await c.call('read', { pane: p.pane_id, source: 'screen' })).text.includes('8 80'));
    expect((await c.call('read', { pane: p.pane_id, source: 'screen' })).text).toContain('first-line\n');
    owner.close();
  }, 30_000);

  test('a size sent right after attach is kept: the redraw nudge of attach does not undo it', async () => {
    const info = readHostInfo(tdir)!;
    const p = (await c.call('list')).panes[0];
    const owner = await HostConnection.open(info.socket, info.token);
    await owner.call('attach', { pane: p.pane_id, cols: p.cols, rows: p.rows }); // the same size: the host nudges, 60 ms
    owner.send('attach_resize', { cols: 91, rows: 17 });
    await Bun.sleep(250);
    expect((await c.call('list')).panes[0]).toMatchObject({ cols: 91, rows: 17 });
    owner.close();
  }, 20_000);

  test('revision 11: a watching connection is told when the list changes (a new pane, its status), and only then', async () => {
    const info = readHostInfo(tdir)!;
    const w = await HostConnection.open(info.socket, info.token);
    let told = 0;
    w.onEvent = (m) => { if (m.ev === 'changed') told++; };
    expect(await w.call('watch')).toEqual({ watching: true });
    const sh = Bun.which('bash') ? [Bun.which('bash')!, '--norc', '--noprofile'] : ['/bin/sh'];
    const p = await c.call('spawn', { argv: sh, cwd: root, label: 'watched', agent: 'shell', env: { PS1: '$ ' }, cols: 80, rows: 20 });
    await until('told of the new pane', async () => told > 0, 2000);
    // Its status changes by itself (the screen says so 300 ms later): told within a moment, no list asked meanwhile.
    await Bun.sleep(1200); // the shell's prompt drawn and looked at
    const before = told;
    await c.call('prompt', { pane: p.pane_id, text: 'sleep 0.3; echo "es""c to interrupt"' });
    const t0 = Date.now();
    await until('told of the status', async () => told > before && (await w.call('list')).panes.find((x: any) => x.pane_id === p.pane_id)?.status === 'working', 3000);
    expect(Date.now() - t0).toBeLessThan(1500);
    // Nothing changes: nothing is said.
    await Bun.sleep(300);
    const quiet = told;
    await Bun.sleep(1500);
    expect(told).toBe(quiet);
    expect(await w.call('watch', { on: false })).toEqual({ watching: false });
    w.close();
    await c.call('tab_close', { tab: p.tab_id, force: true }); // it reads as working: close by hand, forced
    await until('the pane gone', async () => !(await c.call('list')).panes.some((x: any) => x.pane_id === p.pane_id));
  }, 20_000);

  test('revision 11: a client that asks gets a pane\'s output as binary frames; one that does not, base64 in JSON', async () => {
    const sh = Bun.which('bash') ? [Bun.which('bash')!, '--norc', '--noprofile'] : ['/bin/sh'];
    const p = await c.call('spawn', { argv: sh, cwd: root, label: 'frames', agent: 'shell', env: { PS1: '$ ' }, cols: 80, rows: 20 });
    const info = readHostInfo(tdir)!;
    const bin = await HostConnection.open(info.socket, info.token, 3000, { binary: true });
    const old = await HostConnection.open(info.socket, info.token);
    expect(bin.hello?.binary).toBe(true);
    expect(old.hello?.binary).toBeUndefined();
    const seen = { bin: '', old: '', binB64: 0, oldBytes: 0 };
    bin.onEvent = (m) => { if (m.ev !== 'data') return; if (m.bytes) seen.bin += Buffer.from(m.bytes).toString(); else seen.binB64++; };
    old.onEvent = (m) => { if (m.ev !== 'data') return; if (m.b64) seen.old += Buffer.from(m.b64, 'base64').toString(); else seen.oldBytes++; };
    await bin.call('attach', { pane: p.pane_id, cols: 80, rows: 20, redraw: false });
    await old.call('attach', { pane: p.pane_id, cols: 80, rows: 20, redraw: false });
    await c.call('prompt', { pane: p.pane_id, text: "printf 'frame-%s\\n' ok" });
    await until('both saw it', async () => seen.bin.includes('frame-ok') && seen.old.includes('frame-ok'));
    expect(seen.binB64).toBe(0);
    expect(seen.oldBytes).toBe(0);
    bin.close(); old.close();
    await c.call('close', { pane: p.pane_id });
    await until('the pane gone', async () => !(await c.call('list')).panes.some((x: any) => x.pane_id === p.pane_id));
  }, 20_000);

  test('revision 11: attach replays the screen in colour, and `redraw: false` leaves the program alone', async () => {
    const sh = Bun.which('bash') ? [Bun.which('bash')!, '--norc', '--noprofile'] : ['/bin/sh'];
    const p = await c.call('spawn', { argv: sh, cwd: root, label: 'colours', agent: 'shell', env: { PS1: '$ ' }, cols: 80, rows: 20 });
    await c.call('prompt', { pane: p.pane_id, text: "printf '\\033[31mred-word\\033[0m\\n'" });
    await until('the word', async () => (await c.call('read', { pane: p.pane_id, source: 'screen' })).text.includes('red-word\n'));
    const info = readHostInfo(tdir)!;
    const owner = await HostConnection.open(info.socket, info.token);
    const got: string[] = [];
    owner.onEvent = (m) => { if (m.ev === 'data') got.push(Buffer.from(m.b64, 'base64').toString()); };
    const before = (await c.call('list')).panes.find((x: any) => x.pane_id === p.pane_id);
    await owner.call('attach', { pane: p.pane_id, cols: before.cols, rows: before.rows, redraw: false });
    await Bun.sleep(300);
    expect(got[0]).toContain('\x1b[0;31mred-word');
    // Nothing was resized: the shell did not draw its prompt again.
    expect(got.length).toBe(1);
    const t = new Screen(before.cols, before.rows);
    t.write(got[0]);
    expect(t.lines().join('\n')).toContain('red-word');
    owner.close();
    await c.call('close', { pane: p.pane_id });
    await until('the pane gone', async () => !(await c.call('list')).panes.some((x: any) => x.pane_id === p.pane_id));
  }, 20_000);

  test('stop does not wait for clients that stay connected: they are ended, requests are refused, the host is gone', async () => {
    const info = readHostInfo(tdir)!;
    const idle = await HostConnection.open(info.socket, info.token);       // the server's connection
    const attached = await HostConnection.open(info.socket, info.token);   // someone looking at a pane
    const p = (await c.call('list')).panes[0].pane_id;
    await attached.call('attach', { pane: p, cols: 80, rows: 24 });
    let closed = 0; idle.onClose = () => closed++; attached.onClose = () => closed++;
    const t0 = Date.now();
    expect(await c.call('stop', { force: true })).toEqual({ kept: 1 });
    await until('both clients ended', async () => closed === 2, 3000);
    await expect(idle.call('list')).rejects.toMatchObject({ code: 'closed' });
    await until('the host gone', async () => !pidAlive(info.pid), 8000);
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(existsSync(join(tdir, 'host.json'))).toBe(false);
    expect(existsSync(info.socket)).toBe(false);
  }, 30_000);
});

describe('the computer\'s session ending (Windows sign-out or shutdown): the layout is left as it was', () => {
  test.skipIf(process.platform === 'win32')('while it ends, a pane that goes is still in layout.json after the grace; nothing is written', async () => {
    const base = mkdtempSync(join(tmpdir(), 'hj-signout-'));
    const tdir = join(base, 'terminal');
    ensureDir(tdir);
    let ending = false;
    const host = new TerminalHost(tdir, () => {}, { sessionEnding: () => ending });
    await host.listen();
    const sh = Bun.which('bash') ? [Bun.which('bash')!, '--norc', '--noprofile'] : ['/bin/sh'];
    const a = host.spawn({ argv: sh, cwd: base, label: 'a', agent: 'shell' });
    const b = host.spawn({ argv: sh, cwd: base, label: 'b', agent: 'shell' });
    const saved = () => (readLayout(join(tdir, 'layout.json'))?.panes ?? []).map((p) => p.id).sort();
    await until('both saved', async () => saved().join() === [a.id, b.id].sort().join());
    ending = true;
    const info = readHostInfo(tdir)!;
    const c = await HostConnection.open(info.socket, info.token);
    await c.call('close', { pane: a.id });
    await until('a gone', async () => !(await c.call('list')).panes.some((p: any) => p.pane_id === a.id));
    await Bun.sleep(6500); // past the 5 s grace
    expect(saved()).toEqual([a.id, b.id].sort());
    c.close();
    await host.shutdown();
    rmSync(base, { recursive: true, force: true });
  }, 30_000);
});

describe('shiftboss terminal check: proving the built-in terminal on this computer', () => {
  test('a platform not yet verified uses the built-in terminal once it has passed its check on that computer', () => {
    const yes = () => true;
    expect(terminalMode({ herdrBin: 'herdr' }, 'win32', yes, () => false)).toBe('herdr');
    expect(terminalMode({ herdrBin: 'herdr' }, 'win32', yes, () => true)).toBe('auto');
    expect(terminalMode({ herdrBin: 'herdr' }, 'darwin', yes, () => true)).toBe('auto');
    // an explicit choice is never overruled by a check
    expect(terminalMode({ herdrBin: 'herdr', terminal: 'herdr' }, 'win32', yes, () => true)).toBe('herdr');
  });
  test('a pass is remembered per computer and per system; a failure forgets it', () => {
    const d = mkdtempSync(join(tmpdir(), 'hj-mark-'));
    try {
      expect(terminalProven(d, 'win32')).toBe(false);
      writeCheckMark(d, true, 'win32');
      expect(terminalProven(d, 'win32')).toBe(true);
      expect(terminalProven(d, 'darwin')).toBe(false); // a data folder copied from another system proves nothing
      expect(terminalMode({ herdrBin: 'herdr', dataDir: d }, 'win32', () => true)).toBe('auto');
      writeCheckMark(d, false, 'win32');
      expect(terminalProven(d, 'win32')).toBe(false);
      writeFileSync(join(d, 'terminal-check.json'), 'not json');
      expect(terminalProven(d, 'win32')).toBe(false);
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test('the check shell is a plain one: cmd without AutoRun on Windows, sh without a profile elsewhere', () => {
    expect(checkShell('win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' })).toEqual({ argv: ['C:\\Windows\\System32\\cmd.exe', '/d'], env: { PROMPT: '$G$S' } });
    expect(checkShell('win32', {}).argv[0]).toBe('cmd.exe');
    expect(checkShell('linux', {}).argv).toEqual(['sh']);
  });
  test('the real check passes here, step by step, and leaves nothing running', async () => {
    const lines: string[] = [];
    const r = await runTerminalCheck((l) => lines.push(l));
    expect(r.steps.filter((s) => !s.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.steps.map((s) => s.name)).toEqual([
      'a terminal for a program (pseudo-terminal)', expect.stringContaining('the terminal host starts'), expect.stringContaining('connecting over its'),
      'a wrong key is refused', 'starting a shell in it', 'typing a command and reading its answer', 'changing its size',
      "watching and typing live, as ShiftBoss's terminal does", 'closing the shell', 'stopping the host',
    ]);
    expect(lines).toHaveLength(10);
    expect(lines.every((l) => l.startsWith('  ok  '))).toBe(true);
  }, 60_000);
});

describe('Claude Code is ready when its input box is on screen, however that box is dressed', () => {
  const box = (rule: string, under: string) => `● Done.\n\n${rule}\n❯ \n${'─'.repeat(60)}\n${under}`;
  test('a named session shows its name in the rule above the box, and a status line replaces the usual hint', () => {
    // The bottom of a real screen (28 Nov): ShiftBoss did not see this as ready, so every move waited 60 s and failed.
    const screen = box('─'.repeat(50) + ' monitor ─', '  sam@example.com | Sonnet 5.5 | ctx 19%\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← 3 agents');
    expect(screenSignals(screen)).toEqual({ question: false, startup: false, working: false, ready: true });
    // the rule alone is enough (no hint anywhere)
    expect(screenSignals(box('─'.repeat(50) + ' monitor ─', '  sam@example.com | ctx 19%')).ready).toBe(true);
    // and the hint alone, when the box is drawn another way
    expect(screenSignals('some output\n  ⏵⏵ accept edits on (shift+tab to cycle)').ready).toBe(true);
  });
  test('a few lines being typed in the box still count; a rule with nothing under it does not', () => {
    expect(screenSignals(`${'─'.repeat(40)}\n❯ first line\n  second line\n  third\n${'─'.repeat(40)}`).ready).toBe(true);
    expect(screenSignals(`${'─'.repeat(40)}\nsome table\n${'─'.repeat(40)}`).ready).toBe(false);
    expect(screenSignals(`${'─'.repeat(40)} monitor ─\n❯ `).ready).toBe(false); // no rule under it yet: still drawing
  });
  test('T-102: question words above the input box are conversation, not a prompt (Claude Code draws a prompt in place of the box)', () => {
    const q = `Do you want to proceed?\n❯ 1. Yes\n  2. No\n${'─'.repeat(40)} monitor ─\n❯ \n${'─'.repeat(40)}\n (shift+tab to cycle)`;
    expect(screenSignals(q)).toMatchObject({ question: false, ready: true });
  });
  test('T-102: a prompt drawn below an older input box still wins', () => {
    const R = '─'.repeat(40);
    const q = `${R}\n❯ \n${R}\n  ? for shortcuts\n● Bash(ls)\n${R}\n Bash command\n   ls\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel`;
    expect(screenSignals(q)).toMatchObject({ question: true, ready: false });
  });
  test('T-102: a dialog row "❯ 1. Yes" between two rules is not an input box', () => {
    const R = '─'.repeat(40);
    const q = `${R}\n❯ 1. Yes\n  2. No\n${R}\n  3. Chat about this\n Enter to select · ↑/↓ to navigate · Esc to cancel`;
    expect(screenSignals(q).question).toBe(true);
  });
  for (const [what, text] of [
    ['a reply listing "1. Yes / 2. …"', '● Two ways:\n  1. Yes, ship it today\n  2. Wait for the review'],
    ['a reply asking "Do you want to proceed?"', '● Do you want to proceed with the release?'],
    ['a diff that shows the prompt patterns', "  + /\\bYes, and don't ask again\\b/i,\n  + Enter to confirm · Esc to cancel\n  + Review your answers"],
    ['an old question\'s key hint left in the output', '  Enter to select · ↑/↓ to navigate · Esc to cancel\n  Tab/Arrow keys to navigate'],
  ] as const) {
    test(`T-102 false red: ${what} over an empty input box is not blocked`, () => {
      const R = '─'.repeat(60);
      const screen = `${text}\n\n${R}\n❯ \n${R}\n  ? for shortcuts`;
      expect(screenSignals(screen)).toMatchObject({ question: false, ready: true });
      expect(paneStatus({ screen, seenAt: 0, now: 1 })).toBe('idle');
    });
  }
});

// ---------- a person's answer to a prompt (host.ts choose, revision 6) ----------

describe.skipIf(isWin)('the host, revision 6: an answer typed into the very prompt it was given for, and nothing else', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-choose-')));
  const tdir = join(root, 'terminal'), state = join(root, 'fake-state'), fakeDir = join(root, 'bin');
  let c: HostConnection;
  let pane = '';
  const lines = (f: string) => (existsSync(join(state, f)) ? readFileSync(join(state, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const keys = () => lines('keys.log').map((k: any) => k.key).join('');
  const screen = async () => (await c.call('read', { pane, source: 'screen' })).text as string;
  const status = async () => (await c.call('list')).panes.find((p: any) => p.pane_id === pane)?.status;
  const asked = async (what: string) => { await c.call('prompt', { pane, text: what }); await until('the prompt', async () => (await status()) === 'blocked' && readPrompt(await screen())?.sure); return readPrompt(await screen())!; };
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('the host says it has choose; a permission prompt is read from its screen', async () => {
    expect(HOST_REVISION).toBeGreaterThanOrEqual(CHOOSE_REVISION);
    const fake = installFakeClaude(fakeDir);
    c = await startHost(tdir);
    expect(c.hello?.revision).toBe(HOST_REVISION);
    pane = (await c.call('spawn', { argv: [fake], cwd: root, name: 'asker', label: 'asker', agent: 'claude', env: { FAKE_CLAUDE_STATE: state, HOME: root } })).pane_id;
    await until('ready', async () => (await screen()).includes('? for shortcuts'));
    const p = await asked('ask touch probe-file.txt');
    expect(p).toMatchObject({ type: 'permission', title: 'Bash command', question: 'Do you want to proceed?', detail: 'touch probe-file.txt', sure: true });
    expect(p.choices.map((x) => x.kind)).toEqual(['allow', 'allow_always', 'deny']);
  }, 30_000);

  test('another prompt, a wrong option, words with a yes: refused, and not one key reaches the program', async () => {
    const p = readPrompt(await screen())!;
    const other = { ...p, detail: 'rm -rf build' };
    await expect(c.call('choose', { pane, expect: other, n: 1 })).rejects.toMatchObject({ code: 'changed' });
    await expect(c.call('choose', { pane, expect: { ...p, choices: p.choices.slice(0, 2) }, n: 1 })).rejects.toMatchObject({ code: 'changed' });
    await expect(c.call('choose', { pane, expect: 'Yes', n: 1 })).rejects.toMatchObject({ code: 'changed' });
    await expect(c.call('choose', { pane, expect: p, n: 7 })).rejects.toMatchObject({ code: 'bad' });
    await expect(c.call('choose', { pane, expect: p, n: 1, text: 'and hurry' })).rejects.toMatchObject({ code: 'bad' });
    // the old rule stands for everything else: no prompt, no key into a pane at a prompt
    await expect(c.call('prompt', { pane, text: '1' })).rejects.toMatchObject({ code: 'blocked' });
    await expect(c.call('key', { pane, key: 'enter' })).rejects.toMatchObject({ code: 'blocked' });
    await Bun.sleep(300);
    expect(keys()).toBe('');
    expect(await status()).toBe('blocked');
  }, 20_000);

  test('the same prompt: its number alone is typed, no Enter; the same answer again types nothing', async () => {
    const p = readPrompt(await screen())!;
    expect(await c.call('choose', { pane, expect: p, n: 1 })).toEqual({ typed: true, text: false });
    await until('answered', async () => (await screen()).includes('answered yes'));
    expect(keys()).toBe('1');
    expect(lines('answers.log').map((a: any) => a.answer)).toEqual(['yes']);
    await expect(c.call('choose', { pane, expect: p, n: 1 })).rejects.toMatchObject({ code: 'changed' });
    // the next prompt looks the same but runs another command: an answer to the first one is not typed into it
    await asked('ask rm -rf build');
    await expect(c.call('choose', { pane, expect: p, n: 1 })).rejects.toMatchObject({ code: 'changed' });
    await Bun.sleep(200);
    expect(keys()).toBe('1');
  }, 20_000);

  test('a refusal with words: the number, then the words as a prompt once Claude waits for input', async () => {
    const p = readPrompt(await screen())!;
    expect(p.detail).toBe('rm -rf build');
    expect(await c.call('choose', { pane, expect: p, n: 3, text: 'use git clean\ninstead\x1b[B' })).toEqual({ typed: true, text: true });
    await until('the words', async () => (await screen()).includes('got: use git clean instead [B'));
    expect(keys()).toBe('13');
    expect(lines('answers.log').map((a: any) => a.answer)).toEqual(['yes', 'no']);
  }, 20_000);

  test("a question with choices: an option by its number; the free-text row with the person's words and Enter", async () => {
    let q = await asked('askq');
    expect(q).toMatchObject({ type: 'question', question: 'Which database should the cache use?', multi: false, sure: true });
    expect(await c.call('choose', { pane, expect: q, n: 2 })).toEqual({ typed: true, text: false });
    await until('answered', async () => (await screen()).includes('answered SQLite'));
    q = await asked('askq');
    await expect(c.call('choose', { pane, expect: q, n: 3 })).rejects.toMatchObject({ code: 'bad' }); // the free-text row needs words
    expect(await c.call('choose', { pane, expect: q, n: 3, text: 'Postgres' })).toEqual({ typed: true, text: true });
    await until('answered', async () => (await screen()).includes('answered text: Postgres'));
    expect(lines('answers.log').map((a: any) => a.answer)).toEqual(['yes', 'no', 'SQLite', 'text: Postgres']);
    expect(keys()).toBe('1323Postgres\r');
  }, 30_000);

  // ---------- revision 8: every shape of 2.1.332 ----------
  const answers = () => lines('answers.log').map((a: any) => a.answer);

  test('2.1.332 permission prompts: a Bash prompt, an edit, a fetch, an MCP tool: the digit of the option picked', async () => {
    const before = keys();
    for (const [shape, n, answer] of [['bash', 2, 'Yes, and don’t ask again for: touch *'], ['edit', 1, 'yes'], ['fetch', 3, 'No, and tell Claude what to do differently (esc)'], ['mcp', 1, 'yes'], ['read-outside', 1, 'Yes, but ask again next time']] as const) {
      const p = await asked('perm ' + shape);
      expect([shape, p.type, p.sure, p.multi]).toEqual([shape, 'permission', true, false]);
      expect(await c.call('choose', { pane, expect: p, n })).toEqual({ typed: true, text: false });
      await until('answered', async () => (await screen()).includes('answered'));
      await until('answered', async () => (await screen()).includes('answered') && (await status()) !== 'blocked');
      expect(answers().at(-1)).toBe(answer);
    }
    expect(keys().slice(before.length)).toBe('21311');
  }, 40_000);

  test('plan approval with words: the digit moves to the row, the words and Enter go only once the pointer is there', async () => {
    const before = keys();
    const p = await asked('perm plan');
    expect(p.choices.map((x) => x.kind)).toEqual(['allow_always', 'allow_always', 'allow_always', 'deny']);
    await expect(c.call('choose', { pane, expect: p, n: 4 })).rejects.toMatchObject({ code: 'bad' }); // that row needs words
    expect(await c.call('choose', { pane, expect: p, n: 4, text: 'keep it smaller' })).toEqual({ typed: true, text: true });
    await until('answered', async () => (await screen()).includes('answered no: keep it smaller') && (await status()) !== 'blocked');
    expect(keys().slice(before.length)).toBe('4keep it smaller\r');
  }, 20_000);

  test("Claude's long question (the gutter) is answered by its digit; several questions and multi-select are not typed into", async () => {
    let before = keys();
    const q = await asked('askq long');
    expect(q).toMatchObject({ type: 'question', multi: false, sure: true });
    expect(q.question.startsWith('Should the promo badge on the pricing page')).toBe(true);
    expect(await c.call('choose', { pane, expect: q, n: 2 })).toEqual({ typed: true, text: false });
    await until('answered', async () => (await screen()).includes('answered Money saved') && (await status()) !== 'blocked');
    expect(keys().slice(before.length)).toBe('2');
    for (const shape of ['several', 'multi', 'preview']) {
      await c.call('prompt', { pane, text: 'askq ' + shape });
      await until('the question ' + shape, async () => (await status()) === 'blocked' && !!readPrompt(await screen()));
      const p = readPrompt(await screen())!;
      expect([shape, p.sure]).toEqual([shape, false]);
      before = keys();
      await expect(c.call('choose', { pane, expect: p, n: 1 })).rejects.toMatchObject({ code: 'changed' });
      await Bun.sleep(200);
      expect(keys()).toBe(before);
      // leave it: the owner's keyboard (attach) is the only other way in; here the stand-in is told by Esc
      const info = readHostInfo(tdir)!;
      const owner = await HostConnection.open(info.socket, info.token);
      await owner.call('attach', { pane, cols: 80, rows: 30 });
      owner.send('input', { b64: Buffer.from('\x1b').toString('base64') });
      await until('left', async () => (await screen()).includes('answered esc') && (await status()) !== 'blocked');
      owner.send('detach'); owner.close();
    }
  }, 40_000);

  // ---------- revision 10: Claude's question form, typed page by page ----------
  const FAKE_QS = require('./fake-claude.js').screens.QUESTIONS;
  const formAsked = async (shape: string) => {
    const form = formOf(FAKE_QS[shape])!;
    await c.call('prompt', { pane, text: 'askq ' + shape });
    await until('the form ' + shape, async () => (await status()) === 'blocked' && isPageOf(readFormPage(await screen()), form[0]));
    return form;
  };
  const DOWN = '\x1b[B';

  test('a form that does not fit, or another form: refused before a key, and nothing reaches the program', async () => {
    expect(HOST_REVISION).toBeGreaterThanOrEqual(FORM_REVISION);
    const form = await formAsked('form');
    const before = keys();
    const ok = [{ question: 1, options: [2] }, { question: 2, options: [1, 3] }, { question: 3, options: [3], text: 'Loki' }];
    await expect(c.call('form', { pane, questions: form, answers: ok.slice(0, 2) })).rejects.toMatchObject({ code: 'bad' });
    await expect(c.call('form', { pane, questions: form, answers: [{ question: 1, options: [1, 2] }, ok[1], ok[2]] })).rejects.toMatchObject({ code: 'bad' });
    await expect(c.call('form', { pane, questions: form, answers: [ok[0], ok[1], { question: 3, options: [3] }] })).rejects.toMatchObject({ code: 'bad' });
    await expect(c.call('form', { pane, questions: 'not a form', answers: ok })).rejects.toMatchObject({ code: 'bad' });
    const other = form.map((q, i) => (i === 0 ? { ...q, question: 'Which cache should the database use?' } : q));
    await expect(c.call('form', { pane, questions: other, answers: ok })).rejects.toMatchObject({ code: 'changed' });
    const fewer = form.map((q, i) => (i === 0 ? { ...q, options: [q.options[0], { ...q.options[2], n: 2 }] } : q));
    await expect(c.call('form', { pane, questions: fewer, answers: [{ question: 1, options: [1] }, ok[1], ok[2]] })).rejects.toMatchObject({ code: 'changed' });
    await expect(c.call('prompt', { pane, text: '2' })).rejects.toMatchObject({ code: 'blocked' });
    await Bun.sleep(300);
    expect(keys()).toBe(before);
    expect(await status()).toBe('blocked');
  }, 30_000);

  test('three questions, one a multi-select, one with words: each page checked before each key, exactly these keys', async () => {
    const form = formOf(FAKE_QS.form)!;
    const before = keys();
    const ok = [{ question: 3, options: [3], text: 'Loki' }, { question: 1, options: [2] }, { question: 2, options: [3, 1] }];
    expect(await c.call('form', { pane, questions: form, answers: ok })).toEqual({ pages: 3, sent: true });
    await until('answered', async () => (await screen()).includes('answered') && (await status()) !== 'blocked');
    expect(keys().slice(before.length)).toBe('2' + '13' + DOWN.repeat(4) + '\r' + '3Loki\r' + '1');
    expect(answers().at(-1)).toBe('Database=SQLite; Checks=Unit tests, Lint; Logs=Loki');
    // the same answers again: the form is gone, nothing is typed
    const after = keys();
    await expect(c.call('form', { pane, questions: form, answers: ok })).rejects.toMatchObject({ code: 'changed' });
    expect(keys()).toBe(after);
  }, 40_000);

  test("a multi-select with the person's own words: down to the free-text row, the words tick it, down to Submit, Enter, Submit answers", async () => {
    const form = await formAsked('multi-other');
    const before = keys();
    expect(await c.call('form', { pane, questions: form, answers: [{ question: 1, options: [4, 2], text: 'Fuzz tests' }] })).toEqual({ pages: 1, sent: true });
    await until('answered', async () => (await screen()).includes('answered') && (await status()) !== 'blocked');
    expect(keys().slice(before.length)).toBe('2' + DOWN.repeat(3) + 'Fuzz tests' + DOWN + '\r' + '1');
    expect(answers().at(-1)).toBe('Checks=Type check, Fuzz tests');
  }, 30_000);

  test('a form already answered in part at the keyboard: nothing is typed; one that moves on half way stops there', async () => {
    let form = await formAsked('form');
    const info = readHostInfo(tdir)!;
    const owner = await HostConnection.open(info.socket, info.token);
    await owner.call('attach', { pane, cols: 80, rows: 30 });
    const type = async (k: string) => { owner.send('input', { b64: Buffer.from(k).toString('base64') }); await Bun.sleep(300); };
    await type('1'); // the owner answers the first page
    const before = keys();
    const ok = [{ question: 1, options: [2] }, { question: 2, options: [1] }, { question: 3, options: [1] }];
    await expect(c.call('form', { pane, questions: form, answers: ok })).rejects.toMatchObject({ code: 'changed' });
    expect(keys()).toBe(before);
    await type('\x1b');
    await until('left', async () => (await screen()).includes('answered esc') && (await status()) !== 'blocked');
    // A form whose second page is not the one answered (another wording): the first page is typed, then it stops.
    form = await formAsked('form');
    const changed = form.map((q, i) => (i === 1 ? { ...q, options: q.options.map((o) => (o.n === 3 ? { ...o, label: 'Format' } : o)) } : q));
    const at = keys();
    await expect(c.call('form', { pane, questions: changed, answers: ok })).rejects.toMatchObject({ code: 'changed', message: expect.stringContaining('stopped at question 2') });
    await Bun.sleep(300);
    expect(keys().slice(at.length)).toBe('2');
    await type('\x1b');
    await until('left', async () => (await screen()).includes('answered esc') && (await status()) !== 'blocked');
    owner.send('detach'); owner.close();
  }, 40_000);
});

// ---------- the live screen: the visible screen with its colours (host.ts styled, revision 9) ----------


// ---------- the live screen: the visible rows with their colours (vt.ts styled) ----------

describe('the live screen: the screen as runs', () => {
  test('16, 256 and true colours become #rrggbb; defaults are left out', () => {
    expect(colorHex(-1)).toBeNull();
    expect(colorHex(1)).toBe('#cd0000');
    expect(colorHex(12)).toBe('#5c5cff');
    expect(colorHex(16)).toBe('#000000');
    expect(colorHex(196)).toBe('#ff0000');
    expect(colorHex(232)).toBe('#080808');
    expect(colorHex(255)).toBe('#eeeeee');
    const s = new Screen(40, 4);
    s.write('plain \x1b[31mred\x1b[0m \x1b[38;5;208mor\x1b[39m \x1b[38;2;1;2;3;48;2;255;255;0mtc\x1b[m \x1b[38:2::10:20:30mco\x1b[0m \x1b[94;101mbr\x1b[0m');
    expect(s.styled()[0]).toEqual([
      { t: 'plain ' }, { t: 'red', fg: '#cd0000' }, { t: ' ' }, { t: 'or', fg: '#ff8700' }, { t: ' ' },
      { t: 'tc', fg: '#010203', bg: '#ffff00' }, { t: ' ' }, { t: 'co', fg: '#0a141e' }, { t: ' ' }, { t: 'br', fg: '#5c5cff', bg: '#ff0000' },
    ]);
  });

  test('bold, italic, underline (and curly), inverse; each turned off on its own', () => {
    const s = new Screen(40, 3);
    s.write('\x1b[1mB\x1b[3mI\x1b[22;4mU\x1b[23;24;7mV\x1b[27m-\x1b[4:3mw\x1b[4:0mx');
    expect(s.styled()[0]).toEqual([
      { t: 'B', b: true }, { t: 'I', b: true, i: true }, { t: 'U', i: true, u: true }, { t: 'V', inv: true }, { t: '-' }, { t: 'w', u: true }, { t: 'x' },
    ]);
  });

  test('wide characters take two columns and appear once; trailing blanks go, a coloured blank stays', () => {
    const s = new Screen(20, 3);
    s.write('a中b\r\n\x1b[42m  \x1b[0m\r\n\x1b[7m \x1b[0m');
    const st = s.styled();
    expect(st[0]).toEqual([{ t: 'a中b' }]);
    expect(st[1]).toEqual([{ t: '  ', bg: '#00cd00' }]);
    expect(st[2]).toEqual([{ t: ' ', inv: true }]);
    expect(s.lines()[0]).toBe('a中b'); // the text read is unchanged
  });

  test('erasing takes the current background; scrolling and inserting keep each cell with its colour', () => {
    const s = new Screen(10, 3);
    s.write('\x1b[44m\x1b[2J\x1b[H\x1b[0mhi');
    expect(s.styled()[0]).toEqual([{ t: 'hi' }, { t: '        ', bg: '#0000ee' }]);
    const t = new Screen(10, 2);
    t.write('\x1b[31mone\x1b[0m\r\ntwo\r\nthree');
    expect(t.styled()).toEqual([[{ t: 'two' }], [{ t: 'three' }]]);
    const u = new Screen(10, 1);
    u.write('\x1b[32mab\x1b[0m\x1b[1G\x1b[2@');
    expect(u.styled()[0]).toEqual([{ t: '  ' }, { t: 'ab', fg: '#00cd00' }]);
    u.write('\x1b[1G\x1b[2P');
    expect(u.styled()[0]).toEqual([{ t: 'ab', fg: '#00cd00' }]);
  });

  test('a resize keeps colours; the alternate screen has its own', () => {
    const s = new Screen(10, 3);
    s.write('\x1b[35mxy\x1b[0m');
    s.resize(6, 3);
    expect(s.styled()[0]).toEqual([{ t: 'xy', fg: '#cd00cd' }]);
    s.write('\x1b[?1049h\x1b[H\x1b[33mz');
    expect(s.styled()[0]).toEqual([{ t: 'z', fg: '#cdcd00' }]);
    s.write('\x1b[?1049l');
    expect(s.styled()[0]).toEqual([{ t: 'xy', fg: '#cd00cd' }]);
  });

});

describe.skipIf(isWin)('revision 12: a pane in a tab of its own that is never saved (a command the view shows over a tab)', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-temp-')));
  const tdir = join(root, 'terminal'), layoutFile = join(tdir, 'layout.json');
  let c: HostConnection;
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('it is listed with its tab marked temp, kept out of layout.json, and goes with its program', async () => {
    c = await startHost(tdir, [], { HOME: root, PS1: '$ ' });
    expect(TEMP_REVISION).toBe(12);
    expect(c.hello?.revision).toBeGreaterThanOrEqual(TEMP_REVISION);
    const shell = await c.call('spawn', { argv: ['sh'], cwd: root, agent: 'shell', label: '', tab_label: '', new_workspace: true });
    const temp = await c.call('spawn', { argv: ['sh', '-c', 'echo "in it: $SHIFTBOSS_ACTIVE_PANE_ID"; read x'], cwd: root, agent: 'shell', workspace: shell.workspace_id, temp: true, env: { SHIFTBOSS_ACTIVE_PANE_ID: shell.pane_id } });
    const l = await c.call('list');
    expect(l.tabs.find((t: any) => t.tab_id === temp.tab_id)).toMatchObject({ workspace_id: shell.workspace_id, temp: true });
    expect(l.tabs.find((t: any) => t.tab_id === shell.tab_id).temp).toBeUndefined();
    await until('its output', async () => String((await c.call('read', { pane: temp.pane_id, lines: 10 })).text).includes(`in it: ${shell.pane_id}`));
    await expect(c.call('spawn', { argv: ['sh'], cwd: root, temp: true, workspace: 'w999' })).rejects.toThrow(/no workspace/);
    const saved = await until('the layout on disk', async () => { const x = readLayout(layoutFile); return x && x.panes.length ? x : null; }, 15_000);
    expect(saved.panes.map((p) => p.id)).toEqual([shell.pane_id]);
    expect(saved.tabs.map((t) => t.id)).toEqual([shell.tab_id]);
    await c.call('close', { pane: temp.pane_id });
    await until('its tab gone', async () => !(await c.call('list')).tabs.some((t: any) => t.tab_id === temp.tab_id));
  }, 30_000);
});

describe('the desktop in a pane', () => {
  test('missing display variables come from the user session at each start, so links open a browser; what the host has wins', async () => {
    const { desktopVarsFrom, missingDesktopVars } = await import('../server/terminal/builtin/host');
    const sys = 'HOME=/home/sam\nDISPLAY=:0\nWAYLAND_DISPLAY=wayland-0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\nSECRET_TOKEN=x\n';
    expect(desktopVarsFrom(sys)).toEqual({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', XDG_SESSION_TYPE: 'wayland' });
    expect(missingDesktopVars({ PATH: '/usr/bin' }, () => sys, 'linux')).toEqual({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', XDG_SESSION_TYPE: 'wayland' });
    expect(missingDesktopVars({ DISPLAY: ':1' }, () => sys, 'linux').DISPLAY).toBeUndefined(); // the host's own wins
    expect(missingDesktopVars({}, () => sys, 'darwin')).toEqual({});
    expect(missingDesktopVars({}, () => { throw new Error('no systemd'); }, 'linux')).toEqual({});
  });
});

// ---------- T-105: a new session starts in its folder only, with no trust or "add a new directory" prompt ----------

describe.skipIf(isWin)('T-105: a session ShiftBoss starts never stops on a trust or add-directory prompt', () => {
  const root = isWin ? '' : realpathSync(mkdtempSync(join(tmpdir(), 'hj-t105-')));
  const tdir = join(root, 'terminal'), work = join(root, 'workspace'), data = join(root, 'data'), fakeDir = join(root, 'bin'), state = join(root, 'fake-state');
  const hostEnv = { PATH: `${fakeDir}:${process.env.PATH ?? ''}`, FAKE_CLAUDE_STATE: state, HOME: root };
  const TRUST = /Adding a new directory|directory you created or one you trust|trust (?:this folder|the files)/i;
  let c: HostConnection;
  afterAll(async () => { if (isWin) return; c?.close(); await stopHost(tdir); rmSync(root, { recursive: true, force: true }); }, 20_000);

  test('the engine starts a session: no --add-dir, in the workspace root, at its input box, never asked to trust anything', async () => {
    mkdirSync(work); mkdirSync(data);
    const fake = installFakeClaude(fakeDir);
    c = await startHost(tdir, [], hostEnv);
    const d = new BuiltinDriver({ dir: tdir, claudeBin: fake, openWindows: false });
    const { Store } = await import('../server/db');
    const { Engine } = await import('../server/engine');
    const engine = new Engine({ ...loadConfig(), dataDir: data, transcriptsDir: join(root, 'projects'), ownerName: 'Sam' }, new Store('', ':memory:'), d);
    try {
      await engine.spawnOne({ name: 'fresh', cwd: work, model: null, prompt: null });
      const p = await until('the session', async () => (await c.call('list')).panes.find((x: any) => x.name === 'fresh'), 15_000);
      const screen = await until('its input box', async () => { const t = (await c.call('read', { pane: p.pane_id, source: 'screen' })).text as string; return t.includes('? for shortcuts') || TRUST.test(t) ? t : null; }, 15_000);
      expect(screen).not.toMatch(TRUST);
      expect((await c.call('list')).panes.find((x: any) => x.name === 'fresh').agent_status).not.toBe('blocked');
      const call = readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
      expect(call.args).not.toContain('--add-dir');
      expect(call.cwd).toBe(work);
    } finally { engine.stop(); }
    // The check itself: a session given a folder outside its own (what 0.19.1 did) does stop on that prompt.
    await expect(d.spawnAgent({ name: 'with-extra', cwd: work, addDir: join(data, 'attachments', 'with-extra') })).rejects.toThrow(/blocked during startup by a question/);
    const q = (await c.call('list')).panes.find((x: any) => x.name === 'with-extra');
    expect((await c.call('read', { pane: q.pane_id, source: 'screen' })).text).toContain('Adding a new directory');
    d.disconnect();
  }, 60_000);
});
