import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { configPath, env } from '../shared/port';
import { readThemeConfig } from './terminal/tui/theme';
import { tuiSettingProblems } from './terminal/tui/tuiset';

// Everything specific to one team lives in shiftboss.config.json (gitignored).
// The defaults below are safe for anyone.
export interface Config {
  ownerName: string; // who answers Needs-you items; used in prompts sent to sessions
  port: number;
  dataDir: string;
  transcriptsDir: string;
  herdrBin: string;
  /** Which terminal hosts the sessions: 'auto' (default: ShiftBoss's built-in terminal for new sessions, herdr's running
   *  sessions kept), 'builtin' (built-in only) or 'herdr' (herdr only, as in 0.1). SHIFTBOSS_TERMINAL overrides. */
  terminal: string;
  herdrWorkspace: string; // '' = every workspace
  pollMs: number;
  handoffsDir: string;
  contextWindows: Record<string, number>; // substring of model id -> window size
  lanes: Record<string, { lane: string; slots: number }>;
  releaseEnvs: { name: string; url: string }[]; // GET <url> returns a version
  releaseRepo: string; // owner/repo for merged PRs via gh, '' to skip
  freezeVar: { repo: string; name: string } | null;
  openBrowser: boolean; // open the UI in the browser when ShiftBoss first starts (not on automatic restarts)
  /** After a restart of the computer, bring the terminal's tabs back and resume their Claude Code sessions (default
   *  true). `false` starts with an empty terminal. SHIFTBOSS_TERMINAL_RESTORE=0 overrides. */
  terminalRestore?: boolean;
  /** Type `claude --resume` into the tabs that come back (default true; `false` brings them back as plain terminals). */
  terminalResume?: boolean;
  /** Milliseconds between two resume lines after a restart, the first at once (default 100). */
  terminalResumeGapMs?: number;
  /** The key that starts a command in `shiftboss tui`: "ctrl+b" (default) or "ctrl+\\". SHIFTBOSS_TUI_PREFIX overrides. */
  tuiPrefix?: string;
  /** `shiftboss tui`'s own settings: `keys` (bindings and commands of the owner's own, server/terminal/tui/keymap.ts), the looks. */
  tui?: { keys?: unknown; [k: string]: unknown };
  /** Where `shiftboss worktree` puts new git worktrees (default: <data dir>/worktrees). */
  worktreesDir?: string;
}

const defaults: Config = {
  ownerName: 'The owner',
  port: 4400,
  // The desktop app sets SHIFTBOSS_DATA_DIR to its own app-data folder; a source checkout uses ./data.
  dataDir: process.env.SHIFTBOSS_DATA_DIR ?? join(import.meta.dir, '..', 'data'),
  transcriptsDir: join(homedir(), '.claude', 'projects'),
  herdrBin: 'herdr',
  terminal: 'auto',
  herdrWorkspace: '',
  pollMs: 2000,
  handoffsDir: '',
  contextWindows: { opus: 1_000_000, sonnet: 1_000_000, haiku: 200_000 },
  lanes: {},
  releaseEnvs: [],
  releaseRepo: '',
  freezeVar: null,
  openBrowser: true,
};

export function loadConfig(): Config {
  const path = configPath();
  const user = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Partial<Config>) : {};
  const cfg = { ...defaults, ...user, contextWindows: { ...defaults.contextWindows, ...(user.contextWindows ?? {}) } };
  // The names the terminal app people come from uses for the same two settings.
  const u = user as Record<string, unknown>;
  if (cfg.terminalResume === undefined && typeof u.resume_agents_on_restore === 'boolean') cfg.terminalResume = u.resume_agents_on_restore;
  if (cfg.terminalResumeGapMs === undefined && typeof u.startup_per_agent_delay_ms === 'number') cfg.terminalResumeGapMs = u.startup_per_agent_delay_ms;
  if (process.env.SHIFTBOSS_PORT) cfg.port = Number(process.env.SHIFTBOSS_PORT);
  if (env('TERMINAL')) cfg.terminal = env('TERMINAL')!;
  if (env('TUI_PREFIX')) cfg.tuiPrefix = env('TUI_PREFIX')!;
  cfg.worktreesDir ??= join(cfg.dataDir, 'worktrees');
  if (env('TERMINAL_RESTORE')) cfg.terminalRestore = !/^(0|false|no|off)$/i.test(env('TERMINAL_RESTORE')!.trim());
  return cfg;
}

export function contextWindowFor(cfg: Config, model: string | null): number {
  if (!model) return 1_000_000;
  const m = model.toLowerCase();
  for (const [k, v] of Object.entries(cfg.contextWindows)) if (m.includes(k)) return v;
  return 1_000_000;
}

/**
 * `shiftboss --default-config`: every setting with its default, as shiftboss.config.json takes it. The folders are
 * this computer's (where ShiftBoss looks when the file says nothing).
 */
export function defaultConfig(): Record<string, unknown> {
  return { ...defaults, terminalRestore: true, terminalResume: true, terminalResumeGapMs: 100, tuiPrefix: 'ctrl+b', worktreesDir: join(defaults.dataDir, 'worktrees'), tui: { keys: {} } };
}

/** What each key of shiftboss.config.json must be: a check of the value, and the words for what it takes. */
const CONFIG_RULES: Record<string, [(v: unknown) => boolean, string]> = {
  ownerName: [(v) => typeof v === 'string' && !!v.trim() && v.length <= 100, 'a name of 1 to 100 characters'],
  port: [(v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535, 'a port number from 1 to 65535'],
  dataDir: [(v) => typeof v === 'string' && !!v, 'a folder'],
  transcriptsDir: [(v) => typeof v === 'string' && !!v, 'a folder'],
  herdrBin: [(v) => typeof v === 'string' && !!v, 'a program name or path'],
  terminal: [(v) => v === 'auto' || v === 'builtin' || v === 'herdr', '"auto", "builtin" or "herdr"'],
  herdrWorkspace: [(v) => typeof v === 'string', 'text (empty: every workspace)'],
  pollMs: [(v) => Number.isInteger(v) && (v as number) >= 250 && (v as number) <= 60_000, 'milliseconds from 250 to 60000'],
  handoffsDir: [(v) => typeof v === 'string', 'a folder (empty: beside each session)'],
  contextWindows: [(v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((n) => Number.isInteger(n) && (n as number) > 0), 'an object of model names and window sizes'],
  lanes: [(v) => !!v && typeof v === 'object' && !Array.isArray(v), 'an object of session names and { lane, slots }'],
  releaseEnvs: [(v) => Array.isArray(v) && v.every((x) => x && typeof x.name === 'string' && typeof x.url === 'string'), 'a list of { name, url }'],
  releaseRepo: [(v) => typeof v === 'string' && (v === '' || /^[\w.-]+\/[\w.-]+$/.test(v)), '"owner/repo", or empty'],
  freezeVar: [(v) => v === null || (!!v && typeof (v as any).repo === 'string' && typeof (v as any).name === 'string'), 'null or { repo, name }'],
  openBrowser: [(v) => typeof v === 'boolean', 'true or false'],
  terminalRestore: [(v) => typeof v === 'boolean', 'true or false'],
  terminalResume: [(v) => typeof v === 'boolean', 'true or false'],
  terminalResumeGapMs: [(v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10_000, 'milliseconds from 0 to 10000'],
  resume_agents_on_restore: [(v) => typeof v === 'boolean', 'true or false (read as terminalResume)'],
  startup_per_agent_delay_ms: [(v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10_000, 'milliseconds from 0 to 10000 (read as terminalResumeGapMs)'],
  tuiPrefix: [(v) => typeof v === 'string', '"ctrl+b" or "ctrl+\\"'],
  tui: [(v) => !!v && typeof v === 'object' && !Array.isArray(v), 'an object ({ "keys": { … } })'],
  worktreesDir: [(v) => typeof v === 'string' && !!v, 'a folder'],
};

/**
 * `shiftboss config check`: shiftboss.config.json read and checked key by key. `errors` keep ShiftBoss from using a
 * setting as meant (exit 1); `warnings` are keys it does not know (a typo, or one an older version had). Pure over
 * the file's text, so the check is the same wherever it runs; `extra` checks what needs more than the value
 * (the view's keys, the prefix).
 */
export function checkConfig(text: string | null, extra: { prefixKnown?: (v: string) => boolean; keyProblems?: (keys: unknown) => string[] } = {}): { errors: string[]; warnings: string[] } {
  const errors: string[] = [], warnings: string[] = [];
  if (text === null) return { errors, warnings };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return { errors: ['it is not JSON: ' + (e as Error).message], warnings }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['it must be one JSON object, { … }'], warnings };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const rule = CONFIG_RULES[k];
    if (!rule) { warnings.push(`${k}: not a setting ShiftBoss knows; it is left alone`); continue; }
    if (!rule[0](v)) errors.push(`${k}: must be ${rule[1]}, not ${JSON.stringify(v)?.slice(0, 60)}`);
  }
  const r = raw as Record<string, any>;
  if (typeof r.tuiPrefix === 'string' && extra.prefixKnown && !extra.prefixKnown(r.tuiPrefix)) errors.push(`tuiPrefix: "${r.tuiPrefix}" is not a key shiftboss tui knows (try "ctrl+b" or "ctrl+\\")`);
  if (r.tui && typeof r.tui === 'object' && extra.keyProblems) for (const p of extra.keyProblems(r.tui.keys)) errors.push(p);
  if (r.tui && typeof r.tui === 'object') for (const p of readThemeConfig(r.tui.theme).problems) errors.push(p); // stage 5: names, auto_switch, colours
  if (r.tui && typeof r.tui === 'object') for (const p of tuiSettingProblems(r.tui)) errors.push(p); // stage 6: the view's own numbers and switches
  return { errors, warnings };
}
