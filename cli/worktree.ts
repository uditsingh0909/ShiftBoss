// `shiftboss worktree list|create|open|remove` (stage 4): git worktrees as workspaces of ShiftBoss's terminal, over the
// local API's /api/worktrees (server/worktree.ts). A forced remove (one that throws away changes not committed) is
// asked twice at a terminal; without one it needs --yes as well.
import { Usage } from './script';

type Call = (method: string, path: string, body?: unknown) => Promise<any>;
type Flags = Record<string, string>;

export const WORKTREE_HELP = `shiftboss worktree: git worktrees as workspaces (each takes --json)
  shiftboss worktree list [--workspace <w-id> | --cwd DIR]
  shiftboss worktree create [--workspace <w-id> | --cwd DIR] [--branch NAME] [--base REF] [--path DIR] [--label TEXT] [--focus]
      a new checkout on that branch (made from --base, default HEAD, when it does not exist), opened as a workspace
      shown under the repository's own; by default in <data dir>/worktrees/<repository>/<branch>
  shiftboss worktree open [--workspace <w-id> | --cwd DIR] (--branch NAME | --path DIR) [--label TEXT] [--focus]
      an existing worktree as a workspace (or the one already open)
  shiftboss worktree remove (<w-id> | --path DIR) [--force [--yes]]
      closes its workspace and removes the checkout; the branch stays. Changes not committed stop it:
      --force removes them too, after two questions (--yes answers them, for scripts)`;

/** A yes to a question at the terminal. */
export type Ask = (q: string) => Promise<boolean>;
const askTty: Ask = async (q) => /^(y|yes)$/i.test((prompt(q + ' [y/N]') ?? '').trim());

import { FORCE_QUESTIONS } from '../server/worktree';
export { FORCE_QUESTIONS };

export async function worktreeCmd(call: Call, pos: string[], flags: Flags, o: { tty: boolean; ask?: Ask; say?: (l: string) => void } = { tty: !!process.stdin.isTTY && !!process.stdout.isTTY }): Promise<number> {
  const [verb, a1] = pos;
  const say = o.say ?? ((l: string) => console.log(l));
  const json = flags.json === 'true';
  const where = { ...(flags.workspace ? { workspace: flags.workspace } : {}), ...(flags.cwd ? { cwd: flags.cwd } : !flags.workspace ? { cwd: process.cwd() } : {}) };
  if (!verb || verb === 'help') { say(WORKTREE_HELP); return verb ? 0 : 2; }
  if (verb === 'list' || verb === 'ls') {
    const q = new URLSearchParams(where as Record<string, string>);
    const r = await call('GET', `/api/worktrees?${q}`);
    if (json) { say(JSON.stringify(r, null, 2)); return 0; }
    say(r.repo);
    for (const w of r.worktrees) say(`  ${(w.branch ?? (w.detached ? '(detached)' : '-')).padEnd(28)} ${(w.workspace ?? '').padEnd(5)} ${w.main ? 'main checkout  ' : ''}${w.path}`);
    return 0;
  }
  if (verb === 'create') {
    const r = await call('POST', '/api/worktrees', { ...where, branch: flags.branch, base: flags.base, path: flags.path, label: flags.label, focus: flags.focus === 'true' });
    say(json ? JSON.stringify(r, null, 2) : `${r.created ? 'made branch ' + r.branch + ' and ' : ''}checked ${r.branch} out at ${r.path}; workspace ${r.workspace_id}`);
    return 0;
  }
  if (verb === 'open') {
    if (!flags.branch && !flags.path) throw new Usage('usage: shiftboss worktree open (--branch NAME | --path DIR)');
    const r = await call('POST', '/api/worktrees/open', { ...where, branch: flags.branch, path: flags.path, label: flags.label, focus: flags.focus === 'true' });
    say(json ? JSON.stringify(r, null, 2) : r.already_open ? `already open: workspace ${r.workspace_id}` : `opened ${r.branch ?? r.path} as workspace ${r.workspace_id}`);
    return 0;
  }
  if (verb === 'remove' || verb === 'rm') {
    const target = a1 && /^w\d{1,6}$/.test(a1) ? { workspace: a1 } : flags.path ? { path: flags.path } : null;
    if (!target) throw new Usage('usage: shiftboss worktree remove <w-id> | --path DIR [--force]');
    const what = target.workspace ?? target.path!;
    const confirmForce = async (): Promise<boolean> => {
      if (flags.yes === 'true') return true;
      if (!o.tty) { say('A forced remove deletes changes that are not committed: add --yes as well to say so.'); return false; }
      const ask = o.ask ?? askTty;
      for (const q of FORCE_QUESTIONS(what)) if (!(await ask(q))) { say('Kept as it is.'); return false; }
      return true;
    };
    if (flags.force === 'true' && !(await confirmForce())) return 1;
    try {
      const r = await call('POST', '/api/worktrees/remove', { ...target, force: flags.force === 'true' });
      say(json ? JSON.stringify(r, null, 2) : `removed ${r.path}; its branch stays`);
      return 0;
    } catch (e) {
      // Git refused: changes not committed. At a terminal it may be forced, after the two questions.
      if (flags.force === 'true' || !/not committed|modified or untracked|use --force/i.test((e as Error).message) || !o.tty) throw e;
      say((e as Error).message);
      if (!(await confirmForce())) return 1;
      const r = await call('POST', '/api/worktrees/remove', { ...target, force: true });
      say(json ? JSON.stringify(r, null, 2) : `removed ${r.path} and its changes; its branch stays`);
      return 0;
    }
  }
  throw new Usage(WORKTREE_HELP);
}
