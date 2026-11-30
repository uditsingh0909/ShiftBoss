// The owner answers a Claude Code prompt with a click in the dashboard: read from the pane's screen, typed once, only
// into that very prompt, and never by a session acting for the owner (CLAUDE.md: "Only a person answers a prompt").
import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../server/config';
import { Store } from '../server/db';
import { Engine } from '../server/engine';
import { makeApi } from '../server/api';
import { promptKey, readPrompt } from '../server/terminal/driver';
import type { Session } from '../shared/types';

const mem = () => new Store('', ':memory:');
const session = (over: Partial<Session> = {}): Session => ({
  name: 's1', paneId: 'w5:p1', sessionId: null, status: 'working', cwd: '/tmp', model: 'claude-opus-5-5', contextTokens: 0, contextWindow: 1e6, contextPct: 20,
  tokensToday: 0, tokens5h: 0, lastActivity: new Date().toISOString(), lastTool: null, lines: [], heat: [], filesTouched: [], lane: '', slots: 2, handoffPath: null, handoffAgeMin: null, prUrls: [], usesShiftbossTools: false, exactUsage: false,
  cache: { read: 0, written: 0, compactions: 0, lastCompactAt: null, warm: null, expiresAt: null, hitRatio: null }, ...over,
});

const RULE80 = '─'.repeat(80), DASH80 = '╌'.repeat(80);
const promptScreen = (command: string) => `${RULE80}
 Bash command
${DASH80}
 ${command}
${DASH80}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm commands in /path/to/project
   3. No, and tell Claude what to do differently (esc)

 Esc to cancel`;
const questionScreen = `${RULE80}
 ☐ Database

 Which database should the cache use?

 ❯ 1. Redis
   2. SQLite
   3. Type something.

 Enter to select · ↑/↓ to navigate · Esc to cancel`;

/** An engine over a made-up terminal: one session, its screen as the test sets it, and what `choose` was asked to type. */
function promptRig(o: { canChoose?: boolean; herdr?: boolean } = {}) {
  const store = mem();
  const rig = { screen: promptScreen('npm test'), typed: [] as [string, number, string | undefined][], focused: [] as string[] };
  const term = {
    screen: async () => rig.screen,
    canChoose: () => o.canChoose !== false,
    // As the host does: types only into the very prompt that was answered.
    choose: async (pane: string, req: any) => {
      const now = readPrompt(rig.screen);
      if (!now || promptKey(now) !== promptKey(req.expect)) throw Object.assign(new Error('the prompt on the screen is not the one that was answered'), { code: 'changed' });
      rig.typed.push([pane, req.n, req.text]);
      return { typed: true, text: !!req.text };
    },
    focus: async (p: string) => { rig.focused.push(p); },
  };
  const e = new Engine(loadConfig(), store, term as any);
  e.sessions = [session({ name: 'billing', paneId: 'p1', status: 'blocked', ...(o.herdr ? { inHerdr: true } : {}) })];
  (e as any).terminalOk = true;
  const tick = () => (e as any).syncNeeds() as Promise<void>;
  const open = () => store.listNeeds(false);
  return { store, e, rig, tick, open };
}

describe('prompts in the terminal: read, answered once, only into that very prompt', () => {
  test('a blocked pane becomes a need with its prompt: question, command, one answer per choice, then the pane', async () => {
    const { tick, open } = promptRig();
    await tick();
    const [n] = open();
    expect(n).toMatchObject({ kind: 'Permission', auto: true, session: 'billing', code: 'npm test', title: 'billing is waiting for your permission.' });
    expect(n.prompt).toMatchObject({ type: 'permission', question: 'Do you want to proceed?', detail: 'npm test', sure: true, remote: true, multi: false });
    expect(n.answers).toEqual(['Yes', "Yes, and don't ask again for npm commands in /path/to/project", 'No, and tell Claude what to do differently (esc)', 'Open in terminal']);
    await tick();
    expect(open().length).toBe(1); // the same prompt: the same need
  });

  test('a host without choose, an option not understood: shown, answered in the terminal only; a herdr pane like any other', async () => {
    const old = promptRig({ canChoose: false });
    await old.tick();
    expect(old.open()[0].prompt).toMatchObject({ sure: true, remote: false });
    expect(old.open()[0].answers).toEqual(['Open in terminal']);
    // A session in the other terminal: its screen is read too and a click answers it (herdr's own CLI types the key).
    const herdr = promptRig({ herdr: true });
    await herdr.tick();
    expect(herdr.open()[0].prompt).toMatchObject({ sure: true, remote: true });
    const herdrOld = promptRig({ herdr: true, canChoose: false });
    await herdrOld.tick();
    expect(herdrOld.open()[0].prompt).toMatchObject({ remote: false });
    const odd = promptRig();
    odd.rig.screen = odd.rig.screen.replace('2. Yes, and', '2. Perhaps, and');
    await odd.tick();
    expect(odd.open()).toEqual([]); // not sure: it waits for a second tick that reads the same
    await odd.tick();
    expect(odd.open()[0].prompt).toMatchObject({ sure: false, remote: false });
    await expect(odd.e.answerNeed(odd.open()[0].id, 'Yes', 'you')).rejects.toThrow(/terminal only/);
    expect(odd.rig.typed).toEqual([]);
  });

  test('the owner picks a choice: its number is typed once; a second answer is refused', async () => {
    const { e, tick, open, rig, store } = promptRig();
    await tick();
    const n = open()[0];
    expect(await e.answerNeed(n.id, 'Yes', 'you')).toEqual({ ok: true, typed: true, changed: false });
    expect(rig.typed).toEqual([['p1', 1, undefined]]);
    expect(store.listNeeds()[0].answer).toBe('Yes');
    await expect(e.answerNeed(n.id, 'Yes', 'you')).rejects.toThrow(/Already answered/);
    expect(rig.typed.length).toBe(1);
  });

  test('a refusal with words, a question with its free-text row; words with a yes are refused', async () => {
    const r = promptRig();
    await r.tick();
    const n = r.open()[0];
    await expect(r.e.answerNeed(n.id, 'Yes', 'you', { text: 'and quickly' })).rejects.toThrow(/Words go only/);
    expect(await r.e.answerNeed(n.id, '', 'you', { option: 3, text: 'run the unit tests only' })).toMatchObject({ typed: true });
    expect(r.rig.typed).toEqual([['p1', 3, 'run the unit tests only']]);
    const q = promptRig();
    q.rig.screen = questionScreen;
    await q.tick();
    const qn = q.open()[0];
    expect(qn.title).toBe('billing is asking you a question.');
    await expect(q.e.answerNeed(qn.id, 'Type something.', 'you')).rejects.toThrow(/Type the answer/);
    expect(await q.e.answerNeed(qn.id, 'Type something.', 'you', { text: 'Postgres' })).toMatchObject({ typed: true });
    expect(q.rig.typed).toEqual([['p1', 3, 'Postgres']]);
  });

  test('the prompt changed before the answer arrived: nothing is typed, the need is closed as resolved', async () => {
    const { e, tick, open, rig, store } = promptRig();
    await tick();
    const n = open()[0];
    rig.screen = promptScreen('rm -rf build'); // the same words, another command
    expect(await e.answerNeed(n.id, 'Yes', 'you')).toEqual({ ok: true, typed: false, changed: true });
    expect(rig.typed).toEqual([]);
    expect(store.listNeeds()[0].answer).toBe('The prompt changed in the terminal; nothing was typed');
    // the next tick files the new prompt as its own need
    await tick();
    expect(open().map((x) => x.prompt?.detail)).toEqual(['rm -rf build']);
  });

  test('answered or changed at the computer: the need closes on the next tick', async () => {
    const { e, tick, open, rig, store } = promptRig();
    await tick();
    const first = open()[0].id;
    rig.screen = promptScreen('npm run lint');
    await tick();
    expect(store.listNeeds().find((x) => x.id === first)!.answer).toBe('The prompt changed in the terminal');
    expect(open().length).toBe(1);
    // Gone from the screen: closed only once that lasts (three reads over two seconds), never on one read.
    e.goneMs = 0;
    e.sessions = [session({ name: 'billing', paneId: 'p1', status: 'working' })];
    await tick();
    await tick();
    expect(open().length).toBe(1);
    await tick();
    expect(open()).toEqual([]);
    expect(store.listNeeds().at(-1)!.answer).toBe('Answered in the terminal');
  });

  test('a status that flickers or a screen caught half drawn never closes an open prompt', async () => {
    const { e, tick, open, rig } = promptRig();
    await tick();
    const id = open()[0].id;
    // one read not blocked, then blocked on the same prompt again: still the same item
    e.sessions = [session({ name: 'billing', paneId: 'p1', status: 'working' })];
    await tick();
    e.sessions = [session({ name: 'billing', paneId: 'p1', status: 'blocked' })];
    await tick();
    expect(open().map((n) => n.id)).toEqual([id]);
    // blocked but nothing readable (a redraw, a scrolled pane) for two reads: kept
    const full = rig.screen;
    rig.screen = '';
    await tick(); await tick();
    expect(open().map((n) => n.id)).toEqual([id]);
    rig.screen = full;
    await tick();
    expect(open().map((n) => n.id)).toEqual([id]);
    // gone for three reads, but within two seconds: kept
    e.sessions = [session({ name: 'billing', paneId: 'p1', status: 'working' })];
    await tick(); await tick(); await tick();
    expect(open().map((n) => n.id)).toEqual([id]);
    // and an answer while it is not waiting types nothing and does not close it
    await expect(e.answerNeed(id, 'Yes', 'you')).rejects.toThrow(/not waiting/);
    expect(rig.typed).toEqual([]);
    expect(open().map((n) => n.id)).toEqual([id]);
  });


});

describe('prompts in the terminal: who may answer through the API', () => {
  test("the owner's own click types the choice; a session acting for the owner (CLI --as-owner, MCP) is refused", async () => {
    const { e, tick, open, rig, store } = promptRig();
    store.saveSettings({ ...store.settings(), delegate: true }); // even with "Claude can make my decisions" on
    await tick();
    const api = makeApi(e);
    const post = (body: unknown, h: Record<string, string>) => api(new Request('http://127.0.0.1/api/needs/' + open()[0].id + '/answer', { method: 'POST', headers: { 'content-type': 'application/json', 'x-shiftboss': '1', ...h }, body: JSON.stringify(body) }), new URL('http://127.0.0.1/api/needs/' + open()[0].id + '/answer'));
    expect((await post({ option: 1 }, {}))!.status).toBe(403); // a session: not the owner
    expect((await post({ option: 1 }, { 'x-shiftboss-actor': 'owner', 'x-shiftboss-by': 'billing' }))!.status).toBe(403);
    expect((await post({ answer: 'Yes', by: 'billing' }, { 'x-shiftboss-actor': 'owner' }))!.status).toBe(403);
    expect(rig.typed).toEqual([]);
    const ok = await post({ option: 1 }, { 'x-shiftboss-actor': 'owner' });
    expect(ok!.status).toBe(200);
    expect(await ok!.json()).toEqual({ ok: true, typed: true, changed: false });
    expect(rig.typed).toEqual([['p1', 1, undefined]]);
  });
});
