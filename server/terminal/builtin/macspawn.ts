// macOS: start the terminal host through a one-shot launchd job, so it survives quitting the terminal app it was
// started from. A plain detached child (setsid) stays in the terminal app's "coalition", and Cmd-Q ends the
// coalition: the host and every session with it. This is what the terminal app people come from found and does
// (read from its source, src/platform/macos/launchd_spawn.rs): a job in the person's gui/<uid> domain, RunAtLoad,
// KeepAlive off, AbandonProcessGroup on (the panes outlive the job), the caller's environment and folder. That app
// then forks out of the job; Bun cannot fork, so the host stays the job's process, and finished jobs are taken out
// of launchd (`bootout`) the next time a host is started this way.
//
// Not used when the background service (the launchd agent `shiftboss login` installs) started the server: that is
// already outside any terminal app. Nor over SSH, where there is no gui domain. The plist and the decisions are pure
// (unit tested); `startHostLaunchd` runs launchctl through `run`, which tests replace. Not run on a Mac here.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const LAUNCHCTL = '/bin/launchctl';
/** A launchd agent that runs ShiftBoss itself, if the owner set one up: the host is then already outside the terminal app. */
export const SERVICE_LABEL = 'dev.shiftboss.agent';
export const HOST_JOB_PREFIX = 'dev.shiftboss.terminal-host.';
/** A finished job older than this is taken out of launchd. */
export const STALE_JOB_MS = 60_000;

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Should the host be started through launchd? Only on macOS, not over SSH, and not under the background service. */
export function useLaunchd(platform: NodeJS.Platform, env: Record<string, string | undefined>, serviceLabel = SERVICE_LABEL): boolean {
  if (platform !== 'darwin') return false;
  if (env.SSH_CONNECTION || env.SSH_CLIENT) return false;
  if (env.XPC_SERVICE_NAME === serviceLabel) return false;
  return true;
}

/** A label of its own per start: the prefix, the starting process, and the time in milliseconds. */
export function hostJobLabel(pid: number, nowMs: number): string { return `${HOST_JOB_PREFIX}${pid}.${nowMs}`; }

/** The one-shot job: the host's command, the caller's environment (no NUL, no empty name), its folder and its log. */
export function hostJobPlist(o: { label: string; argv: string[]; env: Record<string, string | undefined>; cwd: string; log: string; umask: number }): string {
  const str = (s: string) => `    <string>${xml(s)}</string>`;
  const env = Object.entries(o.env).filter(([k, v]) => k && v !== undefined && !k.includes('\0') && !v.includes('\0') && k !== 'XPC_SERVICE_NAME')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v!)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(o.label)}</string>
  <key>ProgramArguments</key>
  <array>
${o.argv.map(str).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xml(o.cwd)}</string>
  <key>StandardInPath</key>
  <string>/dev/null</string>
  <key>StandardOutPath</key>
  <string>${xml(o.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(o.log)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>Umask</key>
  <integer>${o.umask}</integer>
</dict>
</plist>
`;
}

/** From `launchctl list` (PID, status, label per line): host jobs of ours that run no process and are older than STALE_JOB_MS. */
export function staleHostJobs(list: string, nowMs: number): string[] {
  const out: string[] = [];
  for (const line of list.split('\n')) {
    const f = line.split('\t');
    if (f.length < 3) continue;
    const pid = f[0].trim(), label = f[2].trim();
    if (!label.startsWith(HOST_JOB_PREFIX)) continue;
    const at = Number(label.slice(label.lastIndexOf('.') + 1));
    if (pid === '-' && Number.isFinite(at) && nowMs - at >= STALE_JOB_MS) out.push(label);
  }
  return out;
}

export type Launchctl = (args: string[]) => { ok: boolean; out: string; err: string };

const realLaunchctl: Launchctl = (args) => {
  const r = spawnSync(LAUNCHCTL, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: String(r.stdout ?? ''), err: String(r.stderr ?? '').trim() };
};

/**
 * Start `argv` as a one-shot launchd job in gui/<uid>. Finished host jobs are taken out first. Throws when launchctl
 * refuses (the caller then starts the host as before). The plist is written to a private temporary folder, removed
 * once launchd has read it.
 */
export function startHostLaunchd(argv: string[], o: { cwd: string; log: string; env?: Record<string, string | undefined>; uid?: number; now?: number; run?: Launchctl; umask?: number }): string {
  const run = o.run ?? realLaunchctl;
  const uid = o.uid ?? process.getuid?.() ?? 0;
  const now = o.now ?? Date.now();
  const domain = `gui/${uid}`;
  const list = run(['list']);
  if (list.ok) for (const label of staleHostJobs(list.out, now)) run(['bootout', `${domain}/${label}`]);
  const label = hostJobLabel(process.pid, now);
  let umask = o.umask;
  if (umask === undefined) { umask = process.umask(0o077); process.umask(umask); }
  const plist = hostJobPlist({ label, argv, env: o.env ?? process.env, cwd: o.cwd, log: o.log, umask });
  const dir = mkdtempSync(join(tmpdir(), 'shiftboss-launchd-'));
  try {
    const file = join(dir, 'job.plist');
    writeFileSync(file, plist, { mode: 0o600, flag: 'wx' });
    const r = run(['bootstrap', domain, file]);
    if (!r.ok) throw new Error(`launchctl bootstrap failed${r.err ? ': ' + r.err : ''}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return label;
}
