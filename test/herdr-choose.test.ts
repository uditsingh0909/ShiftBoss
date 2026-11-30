// A person's answer to a prompt in a herdr pane (HerdrDriver.choose), against a stand-in herdr program that logs
// every call: the visible screen is read again before the key, and nothing is typed when the prompt is not the one
// that was answered or the pane is not blocked.
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chooseCheck, HerdrDriver } from '../server/terminal/herdr';
import { CombinedDriver } from '../server/terminal/combined';
import { readPrompt } from '../server/terminal/prompt';

const RULE = '─'.repeat(80);
const DASH = '╌'.repeat(80);
const PROMPT = `● Bash(touch probe-file.txt)
  ⎿  Waiting…

${RULE}
 Bash command
 Create empty probe-file.txt in the working directory
${DASH}
 touch probe-file.txt
${DASH}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /path/to/project from this project
   3. No

 Esc to cancel · Tab to amend`;
const OTHER = PROMPT.replace('touch probe-file.txt', 'rm -rf build').replace('touch probe-file.txt', 'rm -rf build');

const dir = mkdtempSync(join(tmpdir(), 'hj-herdr-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, 'herdr');
const log = join(dir, 'log');
const screenFile = join(dir, 'screen');
const statusFile = join(dir, 'status');
writeFileSync(bin, `#!/bin/sh
echo "$*" >> "${log}"
case "$1 $2" in
  "agent list") printf '{"result":{"agents":[{"agent":"claude","pane_id":"w1:p3","workspace_id":"w1","agent_status":"%s"}]}}' "$(cat "${statusFile}")" ;;
  "agent read") cat "${screenFile}" ;;
esac
exit 0
`);
chmodSync(bin, 0o755);

function setup(screen: string, status = 'blocked') {
  writeFileSync(screenFile, screen);
  writeFileSync(statusFile, status);
  writeFileSync(log, '');
}
const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
const want = readPrompt(PROMPT)!;

describe('answering a prompt in a herdr pane', () => {
  test('the stand-in screen reads as a sure, single-choice prompt', () => {
    expect(want.sure).toBe(true);
    expect(want.multi).toBeFalsy();
  });

  test('the same prompt, blocked: the digit goes in, after a fresh read of the visible screen', async () => {
    setup(PROMPT);
    const d = new HerdrDriver(bin);
    expect(d.canChoose('w1:p3')).toBe(true);
    const r = await d.choose('w1:p3', { expect: want, n: 1 });
    expect(r).toEqual({ typed: true, text: false });
    const c = calls();
    expect(c).toContain('agent read w1:p3 --source visible');
    expect(c.at(-1)).toBe('agent send-keys w1:p3 1');
    expect(c.indexOf('agent read w1:p3 --source visible')).toBeLessThan(c.indexOf('agent send-keys w1:p3 1'));
  });

  test('another prompt on screen: nothing typed', async () => {
    setup(OTHER);
    await expect(new HerdrDriver(bin).choose('w1:p3', { expect: want, n: 1 })).rejects.toThrow(/not the one that was answered/);
    expect(calls().some((l) => l.includes('send-keys'))).toBe(false);
  });

  test('not blocked any more: nothing typed', async () => {
    setup(PROMPT, 'working');
    await expect(new HerdrDriver(bin).choose('w1:p3', { expect: want, n: 1 })).rejects.toThrow(/not waiting/);
    expect(calls().some((l) => l.includes('send-keys'))).toBe(false);
  });

  test("Claude's question: herdr does not call it blocked; the question on screen is enough", async () => {
    const Q = `${RULE}
 ☐ Migration

 Can I start the move now?

 ❯ 1. Yes, start now
   2. Not yet
   3. Type something.
${RULE}
   4. Chat about this

 Enter to select · ↑/↓ to navigate · Esc to cancel`;
    setup(Q, 'idle');
    const q = readPrompt(Q)!;
    expect(q.type).toBe('question');
    const r = await new HerdrDriver(bin).choose('w1:p3', { expect: q, n: 1 });
    expect(r.typed).toBe(true);
    expect(calls().at(-1)).toBe('agent send-keys w1:p3 1');
    // A permission prompt still needs herdr to say blocked.
    setup(PROMPT, 'idle');
    await expect(new HerdrDriver(bin).choose('w1:p3', { expect: want, n: 1 })).rejects.toThrow(/not waiting/);
  });

  test('a number past the options: nothing typed', async () => {
    setup(PROMPT);
    await expect(new HerdrDriver(bin).choose('w1:p3', { expect: want, n: 7 })).rejects.toThrow(/not one of its options/);
    expect(calls().some((l) => l.includes('send-keys'))).toBe(false);
  });

  test('chooseCheck: words only with a refusal or the free-text row', () => {
    expect(() => chooseCheck(want, want, 1, 'because', true)).toThrow(/words go only/);
    expect(chooseCheck(want, want, 3, 'not that', true).n).toBe(3);
    expect(() => chooseCheck(null, want, 1, '', true)).toThrow(/does not show a prompt/);
    expect(() => chooseCheck({ ...want, sure: false }, want, 1, '', true)).toThrow(/does not show a prompt/);
  });

  test('the combined driver routes a herdr pane to herdr, a built-in one to the host', async () => {
    setup(PROMPT);
    const builtin: any = { kind: 'builtin', canChoose: () => false, running: () => true, supported: () => true };
    const c = new CombinedDriver(builtin, new HerdrDriver(bin));
    expect(c.canChoose('w1:p3')).toBe(true);
    expect(c.canChoose('p2')).toBe(false);
    expect((await c.screen('w1:p3')).includes('Do you want to proceed?')).toBe(true);
    await c.choose('w1:p3', { expect: want, n: 2 });
    expect(calls().at(-1)).toBe('agent send-keys w1:p3 2');
  });
});
