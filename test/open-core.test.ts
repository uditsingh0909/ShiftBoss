// ShiftBoss is the free, open-source edition. This test keeps it that way: no module of the paid product, none of
// its cloud protocol, and no mention of it except the one "What HeyJason adds" section in the README.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const SELF = 'test/open-core.test.ts';
const files = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: ROOT, windowsHide: true } as any).stdout.toString().split('\0')
  .filter((f) => f && f !== SELF && f !== 'bun.lock' && !/\.(png|jpe?g|gif|ico|icns|woff2?|ttf|wasm)$/i.test(f));
const read = (f: string) => { try { return readFileSync(join(ROOT, f), 'utf8'); } catch { return ''; } };

/** Modules that exist only in the paid product: the cloud link and everything that rides on it. */
const PAID_MODULES = ['cloud', 'relay', 'peers', 'screen', 'conversation', 'attachments', 'keychain', 'service', 'migrate',
  'migrate-host', 'spaces', 'leads', 'leadview', 'suggestion', 'activity', 'release', 'autoupdate'];
const PAID_IMPORT = new RegExp(`(from|import)\\s*\\(?\\s*['"][^'"]*/(${PAID_MODULES.join('|')})(\\.tsx?)?['"]`);

/** The paid product's cloud protocol and hosts. */
const CLOUD_WORDS = /wss:\/\/|dl\.heyjason|device[- ]flow|machine token|call\.say|screen\.frame|screen\.watch|peer\.action|session\.turns|session\.watch/i;

/** The paid product's name, also written apart or in other case ("Hey Jason", "HEYJASON"). */
const NAME = /hey\s*jason/i;

/** The one place the paid product may be named: the README section "What HeyJason adds", and its contents line. */
function outsidePointer(file: string, text: string): string {
  if (file !== 'README.md') return text;
  return text
    .replace(/^## What HeyJason adds\n[\s\S]*?(?=^## )/m, '')
    .replace(/^- \[What HeyJason adds\]\(#what-heyjason-adds\)\n/m, '');
}

describe('open core: ShiftBoss carries no paid code', () => {
  test('no file imports a module of the paid product', () => {
    const bad = files.filter((f) => /\.(ts|tsx|js|cjs|mjs)$/.test(f)).filter((f) => PAID_IMPORT.test(read(f)));
    expect(bad).toEqual([]);
  });

  test('no file speaks the paid product\'s cloud protocol', () => {
    const bad = files.filter((f) => CLOUD_WORDS.test(read(f)));
    expect(bad).toEqual([]);
  });

  test('HeyJason is named only in the README section "What HeyJason adds"', () => {
    const bad = files.filter((f) => NAME.test(outsidePointer(f, read(f))));
    expect(bad).toEqual([]);
    expect(read('README.md')).toMatch(/^## What HeyJason adds\n/m);
    expect(read('README.md')).toContain('https://heyjason.dev');
  });

  test('the checks catch what they are for', () => {
    expect(PAID_IMPORT.test("import { CloudLink } from './cloud';")).toBe(true);
    expect(PAID_IMPORT.test("import { x } from '../shared/leads'")).toBe(true);
    expect(PAID_IMPORT.test("import { x } from './stream';")).toBe(false);
    expect(CLOUD_WORDS.test("ws.send({ type: 'screen.frame' })")).toBe(true);
    expect(NAME.test(outsidePointer('README.md', '# ShiftBoss\n\n## What HeyJason adds\n\nHeyJason.\n\n## How it works\n'))).toBe(false);
    expect(NAME.test(outsidePointer('README.md', '## How it works\nSee HeyJason.\n'))).toBe(true);
    expect(['/Applications/Hey Jason/x', 'hey jason', 'HEYJASON', 'Hey\tJason'].every((t) => NAME.test(t))).toBe(true);
  });
});
