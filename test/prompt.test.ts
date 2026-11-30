// Reading Claude Code's prompts from a pane's screen (server/terminal/prompt.ts). The screens follow what Claude Code
// draws (the permission frame captured from v2 in terminal-core.test.ts; the option wordings and the question selector
// from 2.1.332's own strings); folders and commands are placeholders.
import { describe, expect, test } from 'bun:test';
import { answerText, choiceKind, promptKey, promptOnScreen, readFormPage, readPrompt, samePrompt, type PromptChoice, type PromptChoiceKind, type ScreenPrompt } from '../server/terminal/prompt';
import { checkFormAnswers, formAnswerLabel, formOf, formTypable, hasReview, isPageOf, readForm, readFormAnswers, reviewLists, tickedOn } from '../server/terminal/form';

// The stand-in for Claude Code draws every prompt the way 2.1.332 draws it (its `screens`); the same drawings are
// read here, at several widths, with the linux console's ASCII symbols, and in the states a screen is caught in.
const { screens: S } = require('./fake-claude.js');

const RULE = '─'.repeat(80);
const DASH = '╌'.repeat(80);

export const BASH_PROMPT = `● Bash(touch probe-file.txt)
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

const EDIT_PROMPT = ` Edit file
 src/app.ts
 Do you want to make this edit to app.ts?
 ❯ 1. Yes
   2. Yes, allow all edits during this session (shift+tab)
   3. No, and tell Claude what to do differently (esc)`;

const NPM_PROMPT = `${RULE}
 Bash command
${DASH}
 npm run build
${DASH}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm run build commands in /path/to/a/project/with/a/very/long/name/that
      wraps
   3. No, and tell Claude what to do differently (esc)

 Esc to cancel`;

const PREFIX_PROMPT = `${RULE}
 Bash command
${DASH}
 git log --oneline -5
${DASH}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don’t ask again for: git log *
   3. No

 Esc to cancel · Tab to amend`;

const FETCH_PROMPT = `${RULE}
 Fetch
 https://example.com/docs
 Claude wants to fetch content from example.com
 Do you want to allow Claude to fetch this content?
 ❯ 1. Yes
   2. Yes, and don't ask again for example.com
   3. No, and tell Claude what to do differently (esc)`;

const CREATE_PROMPT = `${RULE}
 Create file
 notes/todo.md
${DASH}
  1 # Todo
  2 - one
${DASH}
 Do you want to create todo.md?
 ❯ 1. Yes
   2. Yes, allow all edits during this session (shift+tab)
   3. No, and tell Claude what to do differently (esc)`;

const ODD_PROMPT = `${RULE}
 Bash command
 rm -rf build
 Do you want to proceed?
 ❯ 1. Yes
   2. Maybe later
   3. No`;

const QUESTION = `${RULE}
 ☐ Approach

 Which database should the cache use?

 ❯ 1. Redis
      Fast, in memory, needs a server
   2. SQLite
      A file next to the app
   3. Type something.
${RULE}
   4. Chat about this

 Enter to select · ↑/↓ to navigate · Esc to cancel`;

const QUESTION_PLAIN = ` Pick a name for the branch?
 ❯ 1. fix/login
   2. feat/login
   3. Type something.

 Enter to select · ↑/↓ to navigate · Esc to cancel`;

const MULTI_SELECT = `${RULE}
 ☐ Checks

 Which checks should run before the merge?

 ❯ 1. ☐ Unit tests
   2. ☒ Type check
   3. ☐ Lint
   4. Type something
     Submit

 Enter to select · Tab/Arrow keys to navigate · Esc to cancel`;

const SEVERAL = `${RULE}
 ←  ☐ Database  ☐ Tests  ✔ Submit  →

 Which database should the cache use?

 ❯ 1. Redis
   2. SQLite
   3. Type something.

 Enter to select · Tab/Arrow keys to navigate · Esc to cancel`;

const MODEL_PICKER = ` Select model
 Switch between Claude models.

 ❯ 1. Default (recommended)
   2. Opus
   3. Haiku

 Enter to confirm · Esc to exit`;

const TRUST = ` Quick safety check: Is this a project you created or one you trust?

 ❯ No, exit
   Yes, I trust this folder

 Enter to confirm · Esc to cancel`;

const READY = `${RULE}
❯ Try "refactor <filepath>"
${RULE}
  ? for shortcuts`;

describe('prompt: permission prompts on the screen', () => {
  test('a Bash prompt: its question, the command exactly, every option in order with its kind', () => {
    const p = readPrompt(BASH_PROMPT)!;
    expect(p).toMatchObject({ type: 'permission', title: 'Bash command', question: 'Do you want to proceed?', detail: 'touch probe-file.txt', multi: false, sure: true });
    expect(p.choices).toEqual([
      { n: 1, label: 'Yes', kind: 'allow' },
      { n: 2, label: 'Yes, and always allow access to /path/to/project from this project', kind: 'allow_always' },
      { n: 3, label: 'No', kind: 'deny' },
    ]);
  });

  test('an edit: the file is the detail, the labels keep their key hints', () => {
    const p = readPrompt(EDIT_PROMPT)!;
    expect(p).toMatchObject({ type: 'permission', title: 'Edit file', question: 'Do you want to make this edit to app.ts?', detail: 'src/app.ts', sure: true });
    expect(p.choices.map((c) => [c.label, c.kind])).toEqual([
      ['Yes', 'allow'], ['Yes, allow all edits during this session (shift+tab)', 'allow_always'], ['No, and tell Claude what to do differently (esc)', 'deny'],
    ]);
  });

  test('a label wrapped onto a second line is one label', () => {
    const p = readPrompt(NPM_PROMPT)!;
    expect(p.choices[1]).toEqual({ n: 2, label: "Yes, and don't ask again for npm run build commands in /path/to/a/project/with/a/very/long/name/that wraps", kind: 'allow_always' });
    expect(p.detail).toBe('npm run build');
    expect(p.sure).toBe(true);
  });

  test('the editable "don’t ask again for: <prefix>" row, a fetch, a new file', () => {
    expect(readPrompt(PREFIX_PROMPT)!.choices[1]).toEqual({ n: 2, label: 'Yes, and don’t ask again for: git log *', kind: 'allow_always' });
    const f = readPrompt(FETCH_PROMPT)!;
    expect(f).toMatchObject({ title: 'Fetch', question: 'Do you want to allow Claude to fetch this content?', detail: 'https://example.com/docs\nClaude wants to fetch content from example.com', sure: true });
    const c = readPrompt(CREATE_PROMPT)!;
    expect(c).toMatchObject({ title: 'Create file', question: 'Do you want to create todo.md?', detail: '1 # Todo\n2 - one', sure: true });
  });

  test('an option ShiftBoss does not understand: read, but not sure', () => {
    const p = readPrompt(ODD_PROMPT)!;
    expect(p.sure).toBe(false);
    expect(p.choices[1]).toEqual({ n: 2, label: 'Maybe later', kind: 'other' });
  });

  test('what each wording does', () => {
    expect(choiceKind('Yes')).toBe('allow');
    expect(choiceKind('Allow once')).toBe('allow');
    expect(choiceKind("Yes, and don't ask again for git commands in /x")).toBe('allow_always');
    expect(choiceKind('Yes, allow reading from src/ from this project')).toBe('allow_always');
    expect(choiceKind('Allow for this session')).toBe('allow_always');
    expect(choiceKind('No, and tell Claude what to do differently (esc)')).toBe('deny');
    expect(choiceKind('Deny')).toBe('deny');
    expect(choiceKind('Later')).toBeNull();
  });
});

describe("prompt: Claude's questions with choices", () => {
  test('a single question: its words, each option with its description, the free-text row; "Chat about this" is not offered', () => {
    const p = readPrompt(QUESTION)!;
    expect(p).toMatchObject({ type: 'question', title: 'Approach', question: 'Which database should the cache use?', detail: '', multi: false, sure: true });
    expect(p.choices).toEqual([
      { n: 1, label: 'Redis', kind: 'allow', description: 'Fast, in memory, needs a server' },
      { n: 2, label: 'SQLite', kind: 'allow', description: 'A file next to the app' },
      { n: 3, label: 'Type something.', kind: 'other', input: true },
    ]);
    expect(readPrompt(QUESTION_PLAIN)).toMatchObject({ question: 'Pick a name for the branch?', sure: true });
  });

  test('several options at once, or several questions: multi, and never sure', () => {
    expect(readPrompt(MULTI_SELECT)).toMatchObject({ type: 'question', multi: true, sure: false });
    expect(readPrompt(SEVERAL)).toMatchObject({ type: 'question', multi: true, sure: false });
  });

  test('other numbered screens are not sure; screens without numbers are not prompts', () => {
    expect(readPrompt(MODEL_PICKER)).toMatchObject({ sure: false });
    expect(readPrompt(TRUST)).toBeNull();
    // setup screens worded like a prompt are never sure
    expect(readPrompt(` Detected a custom API key in your environment\n\n Do you want to use this API key?\n ❯ 1. Yes\n   2. No (recommended)`)).toMatchObject({ type: 'permission', sure: false });
    expect(readPrompt(` Do you trust the files in this folder?\n ❯ 1. Yes, proceed\n   2. No, exit`)).toMatchObject({ sure: false });
    expect(readPrompt(READY)).toBeNull();
    expect(readPrompt('')).toBeNull();
  });
});

describe('prompt: the same prompt', () => {
  test('the focus moving between options is the same prompt; another command or another option is not', () => {
    const moved = BASH_PROMPT.replace(' ❯ 1. Yes', '   1. Yes').replace('   3. No', ' ❯ 3. No');
    expect(samePrompt(readPrompt(BASH_PROMPT)!, readPrompt(moved)!)).toBe(true);
    expect(samePrompt(readPrompt(BASH_PROMPT)!, readPrompt(BASH_PROMPT.replace('touch probe-file.txt\n', 'rm -rf /\n'))!)).toBe(false);
    expect(samePrompt(readPrompt(BASH_PROMPT)!, readPrompt(BASH_PROMPT.replace('3. No', '3. No, and tell Claude what to do differently (esc)'))!)).toBe(false);
    expect(promptKey(readPrompt(QUESTION)!)).not.toBe(promptKey(readPrompt(QUESTION.replace('SQLite', 'Postgres'))!));
  });

  test('words to go with an answer are one clean line', () => {
    expect(answerText('use\nthe other\x1b[201~ one\r1')).toBe('use the other [201~ one 1');
    expect(answerText(42)).toBe('');
    expect(answerText('x'.repeat(3000)).length).toBe(2000);
  });
});

// ---------- every shape Claude Code 2.1.332 draws ----------

const labels = (p: ScreenPrompt) => p.choices.map((c) => c.label);
const noBox = (p: ScreenPrompt) => {
  for (const t of [p.title, p.question, p.detail, ...p.choices.flatMap((c) => [c.label, c.description ?? ''])]) expect(t).not.toMatch(/[│┃╭╰╮╯]/);
};
/** Each drawing at these widths, with the usual symbols and the linux console's. */
const VARIANTS = [80, 120, 60, 44].flatMap((width) => [false, true].map((linux) => ({ width, linux })));

const PERM_KINDS: Record<string, PromptChoiceKind[]> = {
  bash: ['allow', 'allow_always', 'deny'], 'bash-long': ['allow', 'allow_always', 'deny'], edit: ['allow', 'allow_always', 'deny'],
  write: ['allow', 'allow_always', 'deny'], multiedit: ['allow', 'allow_always', 'deny'], notebook: ['allow', 'deny'],
  fetch: ['allow', 'allow_always', 'deny'], search: ['allow', 'allow_always', 'deny'], mcp: ['allow', 'allow_always', 'deny'],
  task: ['allow', 'allow_always', 'deny'], plan: ['allow_always', 'allow_always', 'allow_always', 'deny'],
  'read-outside': ['allow', 'deny', 'deny'], connection: ['allow', 'allow_always', 'deny'],
};

describe('prompt shapes: permission prompts (2.1.332)', () => {
  for (const shape of Object.keys(S.PERMS)) {
    test(`${shape}: its title, question and options in order, sure, at every width`, () => {
      const spec = S.PERMS[shape]('/path/to/project');
      const want = spec.options.map((o: any) => (typeof o === 'string' ? o : o.label));
      for (const v of VARIANTS) {
        const p = readPrompt(S.permScreen({ ...spec, ...v }))!;
        expect([shape, v, p.type, p.title, p.question, p.multi, p.sure]).toEqual([shape, v, 'permission', spec.title, spec.question ?? 'Do you want to proceed?', false, true]);
        expect(labels(p)).toEqual(want);
        expect(p.choices.map((c) => c.kind)).toEqual(PERM_KINDS[shape]);
        expect(p.focus).toBe(1);
        noBox(p);
        expect(promptOnScreen(S.permScreen({ ...spec, ...v }))).toBe(true);
      }
    });
  }

  test('what each prompt is about: the command, the file and its diff, the address; a long description without its gutter', () => {
    const read = (shape: string, width = 80) => readPrompt(S.permScreen({ ...S.PERMS[shape]('/p'), width }))!;
    expect(read('bash').detail).toBe('Create an empty probe file\ntouch probe-file.txt');
    expect(read('edit').detail).toBe('12 - const port = 3000;\n12 + const port = Number(process.env.PORT ?? 3000);');
    expect(read('fetch').detail).toBe('https://example.com/docs\nClaude wants to fetch content from example.com');
    const long = read('bash-long', 60);
    expect(long.detail).toContain('bun test --coverage --coverage-reporter=lcov');
    expect(long.detail).not.toContain('│');
    // the same command at another width is the same prompt only where the words fall the same way: never mixed up
    // with another command
    expect(samePrompt(read('bash'), readPrompt(S.permScreen({ ...S.PERMS.bash('/p'), body: ['Create an empty probe file', 'rm -rf /'] }))!)).toBe(false);
  });

  test('plan approval: its own options, the row that takes words, the key hint under it as its description', () => {
    const p = readPrompt(S.permScreen({ ...S.PERMS.plan('/p'), width: 80 }))!;
    expect(p.question).toBe('Would you like to proceed?');
    expect(p.choices[3]).toEqual({ n: 4, label: 'Tell Claude what to change', kind: 'deny', description: 'shift+tab to approve with this feedback', input: true });
    expect(p.detail).toBe('Here is Claude’s plan:\n1. Add the setting\n2. Read it in the server\n3. Test both paths');
    // sent to the cloud is a plan, not an answer: never offered as one
    expect(choiceKind('No, refine with Ultraplan in a cloud session')).toBeNull();
  });

  test('every "don\'t ask again" / "for this session" / "allow all edits" wording is a standing yes; every no is a no', () => {
    for (const l of ['Yes, and don’t ask again for: npm run *', 'Yes, and don’t ask again for any Bash command', "Yes, and don't ask again for git commands in /x",
      'Yes, allow all edits during this session (shift+tab)', 'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)',
      'Yes, and always allow access to src/ for this session', 'Yes, allow reading from src/ during this session', 'Yes, and allow Claude to edit files in this project\'s .claude folder for this session',
      'Yes, and switch to auto mode', 'Yes, for this session', 'Allow for this session (2 apps)', 'Yes, and keep allowing any reads outside the working directories']) expect([l, choiceKind(l)]).toEqual([l, 'allow_always']);
    for (const l of ['No', 'No, and tell Claude what to do differently (esc)', 'Deny, and tell Claude what to do differently (esc)', 'No, and ask again next time', 'No, and block reads outside the working directories from now on', 'Tell Claude what to change']) expect([l, choiceKind(l)]).toEqual([l, 'deny']);
    expect(choiceKind('Yes, but ask again next time')).toBe('allow');
  });
});

const ASKED = (shape: string) => S.QUESTIONS[shape] as { question: string; header: string; multiSelect: boolean; options: { label: string; description?: string }[] }[];

describe("prompt shapes: Claude's questions (AskUserQuestion, 2.1.332)", () => {
  test('one question: its words whole (the gutter and the wrapping taken off), options with descriptions, the free-text row; sure', () => {
    for (const shape of ['short', 'long']) {
      const q = ASKED(shape)[0];
      for (const v of VARIANTS) {
        const p = readPrompt(S.askScreen({ questions: ASKED(shape), ...v }))!;
        expect([shape, v, p.type, p.title, p.question, p.multi, p.sure]).toEqual([shape, v, 'question', q.header, q.question, false, true]);
        const want: PromptChoice[] = [...q.options.map((o, i): PromptChoice => ({ n: i + 1, label: o.label, kind: 'allow', ...(o.description ? { description: o.description } : {}) })), { n: q.options.length + 1, label: 'Type something.', kind: 'other', input: true }];
        expect(p.choices).toEqual(want);
        noBox(p);
        expect(promptOnScreen(S.askScreen({ questions: ASKED(shape), ...v }))).toBe(true);
      }
    }
  });

  test('the Windows report: a framed question is a question, not a permission, one choice, no "│" in its words', () => {
    const p = readPrompt(S.askScreen({ questions: ASKED('long'), width: 100 }))!;
    expect(p).toMatchObject({ type: 'question', multi: false, sure: true });
    expect(p.question.startsWith('Should the promo badge')).toBe(true);
  });

  test('several options at once: multi, never sure; the boxes are not part of the labels', () => {
    const q = ASKED('multi')[0];
    for (const v of VARIANTS) {
      const scr = S.askScreen({ questions: ASKED('multi'), checked: { [q.question]: ['Lint'] }, ...v });
      const p = readPrompt(scr)!;
      expect([v, p.type, p.question, p.multi, p.sure]).toEqual([v, 'question', q.question, true, false]);
      expect(labels(p)).toEqual(['Unit tests', 'Type check', 'Lint', 'Type something']);
      expect(promptOnScreen(scr)).toBe(true);
    }
  });

  test('several questions: the page shown, with every header; the page that sends them; multi, never sure', () => {
    const qs = ASKED('several');
    for (const v of VARIANTS) {
      for (let page = 0; page < qs.length; page++) {
        const scr = S.askScreen({ questions: qs, page, answers: page ? { [qs[0].question]: 'Eric' } : {}, ...v });
        const p = readPrompt(scr)!;
        expect([v, page, p.type, p.question, p.multi, p.sure]).toEqual([v, page, 'question', qs[page].question, true, false]);
        expect(labels(p)).toEqual([...qs[page].options.map((o) => o.label), 'Type something.']);
        if (v.width >= 80) expect(p.title).toBe('Call voice · Floor · Release · Store review');
        expect(promptOnScreen(scr)).toBe(true);
      }
      const review = S.askScreen({ questions: qs, page: qs.length, answers: { [qs[0].question]: 'Eric', [qs[1].question]: 'Same 3D Floor' }, ...v });
      const r = readPrompt(review)!;
      expect([v, r.type, r.question, r.multi, r.sure, labels(r)]).toEqual([v, 'question', 'Review your answers', true, false, ['Submit answers', 'Cancel']]);
      expect(promptOnScreen(review)).toBe(true);
    }
  });

  test('an option with a preview beside it: its label only; read, never sure', () => {
    const p = readPrompt(S.askScreen({ questions: ASKED('preview'), width: 80 }))!;
    expect(p).toMatchObject({ type: 'question', question: 'Which layout should the page use?', sure: false });
    expect(labels(p)).toEqual(['Dark, rebuilt', 'Light']);
  });

  test('the focus moving and the ✔ of an earlier answer leave it the same prompt', () => {
    const qs = ASKED('several');
    const a = readPrompt(S.askScreen({ questions: qs, page: 0 }))!;
    const b = readPrompt(S.askScreen({ questions: qs, page: 0, focus: 2, answers: { [qs[0].question]: 'Jessica' } }))!;
    expect(b.focus).toBe(3);
    expect(labels(b)).toEqual(labels(a));
    // the header box turned to ☒: the tabs say what is answered, not which question this is
    expect(b.title).toBe(a.title);
  });
});

describe('prompt shapes: a narrow pane wraps the options', () => {
  const R = '─'.repeat(40), D = '╌'.repeat(40);
  const wrappedAt = (indent: string) => `${R}
 Bash command
${D}
 npm test
${D}
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm
${indent}commands in /path/to/project
   3. No, and tell Claude what to do
${indent}differently (esc)

 Esc to cancel`;
  const full = ['Yes', "Yes, and don't ask again for npm commands in /path/to/project", 'No, and tell Claude what to do differently (esc)'];

  test('a permission prompt whose options wrap at a smaller indent, or at the first column, is read whole and sure', () => {
    for (const indent of ['   ', '']) {
      const p = readPrompt(wrappedAt(indent))!;
      expect(p.choices.map((c) => c.label)).toEqual(full);
      expect(p.choices.map((c) => c.kind)).toEqual(['allow', 'allow_always', 'deny']);
      expect(p.sure).toBe(true);
      // The same prompt as on a wide screen: an answer read on one is typed into the other.
      expect(promptKey(p)).toBe(promptKey(readPrompt(wrappedAt(indent).replace(/npm\n\s*commands/, 'npm commands').replace(/do\n\s*differently/, 'do differently'))!));
    }
  });

  test("a question's option label that wraps goes on in its label; its description stays the description", () => {
    const q = `${R}
 ☐ Database

 Which database should the cache use?

 ❯ 1. Redis, the in-memory store everyone
   already runs
      In memory, fast
   2. SQLite
      A file next to the app
   3. Type something.

 Enter to select · ↑/↓ to navigate · Esc to cancel`;
    const p = readPrompt(q)!;
    expect(p.choices.map((c) => [c.label, c.description ?? null])).toEqual([['Redis, the in-memory store everyone already runs', 'In memory, fast'], ['SQLite', 'A file next to the app'], ['Type something.', null]]);
    expect(p.sure).toBe(true);
  });

  test('a short line under the last option is not taken for a wrap: the key hints, Submit', () => {
    const p = readPrompt(wrappedAt('').replace('\n\n Esc to cancel', '\nEsc to cancel'))!;
    expect(p.choices.at(-1)!.label).toBe('No, and tell Claude what to do differently (esc)');
  });
});

describe('prompt shapes: how a screen is caught', () => {
  const dialog = S.askScreen({ questions: ASKED('long'), width: 80 });
  const bash = S.permScreen({ ...S.PERMS.bash('/p'), width: 80 });

  test('output arriving above while the prompt stays open: the same prompt', () => {
    const above = Array.from({ length: 30 }, (_, i) => `● line ${i} of what Claude printed`).join('\n') + '\n';
    expect(promptKey(readPrompt(above + dialog)!)).toBe(promptKey(readPrompt(dialog)!));
    expect(promptKey(readPrompt(above + bash)!)).toBe(promptKey(readPrompt(bash)!));
  });

  test('half drawn: options missing, or the top cut off by a short pane, is never sure', () => {
    const lines = dialog.split('\n');
    const at = lines.findIndex((l: string) => l.includes('2. Money saved'));
    expect(readPrompt(lines.slice(0, at).join('\n'))?.sure ?? false).toBe(false);
    const q = lines.findIndex((l: string) => l.includes('1. Percentage'));
    expect(readPrompt(lines.slice(q).join('\n'))?.sure ?? false).toBe(false);
    const b = bash.split('\n');
    expect(readPrompt(b.slice(0, b.findIndex((l: string) => l.includes('3. No'))).join('\n'))?.sure ?? false).toBe(false);
    expect(readPrompt(b.slice(0, b.findIndex((l: string) => l.includes('1. Yes'))).join('\n'))).toBeNull();
  });

  test('a narrow pane wraps the question and the labels: the words read back whole', () => {
    const p = readPrompt(S.askScreen({ questions: ASKED('long'), width: 40 }))!;
    expect(p.question).toBe(ASKED('long')[0].question);
    expect(p.choices[0].description).toBe(ASKED('long')[0].options[0].description);
  });

  test('a scrolled pane (the prompt below a page of output, the screen not at the bottom) reads only what is shown', () => {
    // scrolled up: the options are not on the visible screen any more
    expect(readPrompt(dialog.split('\n').slice(0, 6).join('\n'))).toBeNull();
  });
});


// ---------- Claude's question form answered page by page (server/terminal/form.ts, host revision 10) ----------

describe("question forms: the form as Claude Code shows it, and an answer that fits it", () => {
  const form = formOf(ASKED('form'))!;

  test('every question with its options numbered as on screen and the free-text row last, as kind other', () => {
    expect(form.map((q) => [q.header, q.multi, q.options.map((o) => [o.n, o.label, o.kind ?? ''])])).toEqual([
      ['Database', false, [[1, 'Redis', ''], [2, 'SQLite', ''], [3, 'Type something.', 'other']]],
      ['Checks', true, [[1, 'Unit tests', ''], [2, 'Type check', ''], [3, 'Lint', ''], [4, 'Type something', 'other']]],
      ['Logs', false, [[1, 'Files', ''], [2, 'Standard output', ''], [3, 'Type something.', 'other']]],
    ]);
    expect(form[0].options[0].description).toBe('Fast, in memory');
    expect(readForm(form)).toEqual(form);
    expect(hasReview(form)).toBe(true);
    expect(hasReview(formOf(ASKED('short'))!)).toBe(false);
    expect(hasReview(formOf(ASKED('multi'))!)).toBe(true);
  });

  test('a form too big to answer whole is not made: five questions, eight options and the free-text row, an empty label, a long label', () => {
    const q = ASKED('short')[0];
    expect(formOf([q, q, q, q, q])).toBeNull();
    expect(formOf([{ ...q, options: Array.from({ length: 8 }, (_, i) => ({ label: 'o' + i })) }])).toBeNull();
    expect(formOf([{ ...q, options: Array.from({ length: 7 }, (_, i) => ({ label: 'o' + i })) }])!.at(0)!.options.length).toBe(8);
    expect(formOf([{ ...q, options: [{ label: ' ' }] }])).toBeNull();
    expect(formOf([{ ...q, options: [{ label: 'x'.repeat(201) }] }])).toBeNull();
    expect(formOf([])).toBeNull();
    expect(formTypable([{ ...q, preview: true }])).toBe(false);
    // read back: numbers out of order, the free-text row not last, an unknown kind
    expect(readForm([{ question: 'Q', multi: false, options: [{ n: 2, label: 'a' }, { n: 1, label: 'b', kind: 'other' }] }])).toBeNull();
    expect(readForm([{ question: 'Q', multi: false, options: [{ n: 1, label: 'a', kind: 'other' }, { n: 2, label: 'b' }] }])).toBeNull();
    expect(readForm([{ question: 'Q', multi: false, options: [{ n: 1, label: 'a', kind: 'deny' }] }])).toBeNull();
    expect(readForm([{ question: 'Q', multi: 'yes', options: [{ n: 1, label: 'a' }] }])).toBeNull();
  });

  test('answers: each question once, one option on a one-choice question, at least one on a multi-select, words only with the free-text row', () => {
    const ok = [{ question: 1, options: [2] }, { question: 2, options: [1, 3] }, { question: 3, options: [3], text: 'Loki' }];
    expect(checkFormAnswers(form, ok)).toBeNull();
    expect(checkFormAnswers(form, [ok[2], ok[0], ok[1]])).toBeNull(); // any order
    expect(checkFormAnswers(form, ok.slice(0, 2))).toMatch(/every question/);
    expect(checkFormAnswers(form, [ok[0], ok[0], ok[1]])).toMatch(/twice/);
    expect(checkFormAnswers(form, [ok[0], ok[1], { question: 4, options: [1] }])).toMatch(/no question 4/);
    expect(checkFormAnswers(form, [{ question: 1, options: [1, 2] }, ok[1], ok[2]])).toMatch(/takes one option/);
    expect(checkFormAnswers(form, [ok[0], { question: 2, options: [] }, ok[2]])).toMatch(/no option/);
    expect(checkFormAnswers(form, [ok[0], { question: 2, options: [1, 1] }, ok[2]])).toMatch(/twice/);
    expect(checkFormAnswers(form, [ok[0], { question: 2, options: [5] }, ok[2]])).toMatch(/not one of the options/);
    expect(checkFormAnswers(form, [{ question: 1, options: [2], text: 'why' }, ok[1], ok[2]])).toMatch(/words go only/);
    expect(checkFormAnswers(form, [ok[0], ok[1], { question: 3, options: [3] }])).toMatch(/needs the words/);
    expect(checkFormAnswers(form, [ok[0], { question: 2, options: [1, 4], text: 'Fuzz' }, ok[2]])).toBeNull(); // a multi-select's own words
    expect(formAnswerLabel(form, ok)).toBe('Database: SQLite · Checks: Unit tests, Lint · Logs: Loki');
    expect(readFormAnswers([{ question: 1, options: [2], text: 'a\x1b[Bb\r\nc' }])).toEqual([{ question: 1, options: [2], text: 'a [Bb c' }]);
    expect(readFormAnswers([{ question: 1, options: ['2'] }])).toBeNull();
    expect(readFormAnswers({ question: 1 })).toBeNull();
    expect(readFormAnswers([])).toBeNull();
  });
});

describe('question forms: a page read from the screen', () => {
  const qs = ASKED('form');
  const form = formOf(qs)!;

  test('each page of the form, at every width and with the ASCII symbols: its question, its rows, where the pointer is', () => {
    for (const v of VARIANTS) {
      for (let page = 0; page < 3; page++) {
        const p = readFormPage(S.askScreen({ questions: qs, page, ...v }))!;
        expect([v, page, isPageOf(p, form[page])]).toEqual([v, page, true]);
        expect(p.focus).toBe(1);
        for (const other of form.filter((_, i) => i !== page)) expect(isPageOf(p, other)).toBe(false);
      }
      const multi = readFormPage(S.askScreen({ questions: qs, page: 1, ...v }))!;
      expect([multi.multi, multi.submit, tickedOn(multi)]).toEqual([true, 'Next', []]);
      const ticked = readFormPage(S.askScreen({ questions: qs, page: 1, checked: { [qs[1].question]: ['Unit tests', 'Lint'] }, focus: 4, ...v }))!;
      expect([v, tickedOn(ticked), ticked.focus, isPageOf(ticked, form[1])]).toEqual([v, [1, 3], 'submit', true]);
      const chat = readFormPage(S.askScreen({ questions: qs, page: 1, focus: 5, ...v }))!;
      expect(chat.focus).toBe('chat');
      const chat0 = readFormPage(S.askScreen({ questions: qs, page: 0, focus: 3, ...v }))!;
      expect(chat0.focus).toBe('chat');
    }
  });

  test("the free-text row: its placeholder while empty, the person's words once typed, ticked on a multi-select", () => {
    const one = readFormPage(S.askScreen({ questions: qs, page: 2, focus: 2, typing: 'Loki' }))!;
    expect(isPageOf(one, form[2])).toBe(false);
    expect(isPageOf(one, form[2], 'Loki')).toBe(true);
    expect(isPageOf(one, form[2], 'Grafana')).toBe(false);
    expect(one.focus).toBe(3);
    const many = readFormPage(S.askScreen({ questions: ASKED('multi-other'), checked: { [qs[1].question]: ['__other__'] }, others: { [qs[1].question]: 'Fuzz' }, focus: 3 }))!;
    expect([isPageOf(many, formOf(ASKED('multi-other'))![0], 'Fuzz'), tickedOn(many), many.focus]).toEqual([true, [4], 4]);
  });

  test('the page that sends the answers: it lists exactly the answers given, or it is not sent', () => {
    const ok = [{ question: 1, options: [2] }, { question: 2, options: [1, 3] }, { question: 3, options: [3], text: 'Loki' }];
    const answers = { [qs[0].question]: 'SQLite', [qs[1].question]: 'Unit tests, Lint', [qs[2].question]: 'Loki' };
    for (const v of VARIANTS) {
      const r = readFormPage(S.askScreen({ questions: qs, page: 3, answers, ...v }))!;
      expect([v, r.kind, r.rows.map((x) => x.label)]).toEqual([v, 'review', ['Submit answers', 'Cancel']]);
      expect(reviewLists(r, form, ok)).toBe(true);
      expect(reviewLists(r, form, [ok[0], { question: 2, options: [1, 2] }, ok[2]])).toBe(false);
      expect(reviewLists(r, form, [{ question: 1, options: [1] }, ok[1], ok[2]])).toBe(false);
      const missing = readFormPage(S.askScreen({ questions: qs, page: 3, answers: { ...answers, [qs[1].question]: undefined }, ...v }))!;
      expect(reviewLists(missing, form, ok)).toBe(false);
      expect(isPageOf(r, form[0])).toBe(false);
    }
  });

  test('not a page to type into: a preview beside the options, a permission prompt, nothing', () => {
    const pv = readFormPage(S.askScreen({ questions: ASKED('preview') }))!;
    expect(pv.preview).toBe(true);
    expect(isPageOf(pv, formOf(ASKED('preview'))![0])).toBe(false);
    expect(readFormPage(BASH_PROMPT)?.kind).toBe('question'); // read, but no form's page: its rows are not the form's
    expect(isPageOf(readFormPage(BASH_PROMPT), form[0])).toBe(false);
    expect(readFormPage('just output\n$ ')).toBeNull();
  });
});
