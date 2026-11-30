// Claude's question form (its AskUserQuestion tool: up to 4 questions, each one choice or several) answered from the
// app, page by page. Pure, so every rule is unit tested; the host (builtin/host.ts, `form`) types with these rules
// and the engine checks an answer with them before anything is typed.
//
// What Claude Code 2.1.332 draws (docs/TERMINAL-CORE.md → "Prompt shapes"): a page per question, its options numbered
// from 1, then the free-text row ("Type something." on a one-choice question, "Type something" with a box on a
// multi-select), on a multi-select a Submit (last question) or Next row, under a rule "Chat about this" (never an
// answer). With several questions, or any multi-select, a last page "Review your answers" with 1. Submit answers.
import type { FormAnswer, FormOption, FormQuestion } from '../../shared/types';
import { answerText, type FormPage } from './prompt';

export type { FormAnswer, FormOption, FormQuestion };

/** The limits a form is read with: a form over them is answered in the terminal only. */
export const FORM_LIMITS = { questions: 4, options: 8, n: 99, label: 200, description: 500, question: 2000, header: 200 } as const;

/** A question as the transcript has it (transcripts.ts AskedQuestion). */
interface Asked { question: string; header?: string; multiSelect: boolean; options: { label: string; description?: string }[]; preview?: true }

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The form as Claude Code shows it, from the questions in the transcript: options numbered from 1 and the free-text
 * row last, as kind 'other' (both on a one-choice question and on a multi-select: 2.1.332 hides it only for one of its
 * own confirmations, which never comes from this tool). Null when it is not a form that can be answered whole: no
 * question, more than 4, a question or label empty or too long, more than 8 rows with the free-text row.
 */
export function formOf(questions: readonly Asked[]): FormQuestion[] | null {
  const L = FORM_LIMITS;
  if (!questions.length || questions.length > L.questions) return null;
  const out: FormQuestion[] = [];
  for (const q of questions) {
    const question = q.question.trim();
    if (!question || question.length > L.question) return null;
    if (q.options.length < 1 || q.options.length + 1 > L.options) return null;
    const options: FormOption[] = [];
    for (const [i, o] of q.options.entries()) {
      if (!o.label.trim() || o.label.length > L.label) return null;
      options.push({ n: i + 1, label: o.label, ...(o.description?.trim() ? { description: o.description.slice(0, L.description) } : {}) });
    }
    options.push({ n: q.options.length + 1, label: q.multiSelect ? 'Type something' : 'Type something.', kind: 'other' });
    out.push({ ...(q.header?.trim() ? { header: q.header.slice(0, L.header) } : {}), question, multi: q.multiSelect, options });
  }
  return out;
}

/** Can the host type answers to this form? Not when an option has a preview (there a digit only moves the pointer). */
export const formTypable = (questions: readonly Asked[]): boolean => questions.every((q) => !q.preview);

/** A form from anywhere (the host's request, a stored need) read whole, or null: exactly what formOf could make. */
export function readForm(raw: unknown): FormQuestion[] | null {
  const L = FORM_LIMITS;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > L.questions) return null;
  const out: FormQuestion[] = [];
  for (const q of raw) {
    if (!q || typeof q !== 'object') return null;
    const { header, question, multi, options } = q as Record<string, unknown>;
    if (typeof question !== 'string' || !question.trim() || question.length > L.question || typeof multi !== 'boolean') return null;
    if (header !== undefined && (typeof header !== 'string' || header.length > L.header)) return null;
    if (!Array.isArray(options) || options.length < 1 || options.length > L.options) return null;
    const opts: FormOption[] = [];
    for (const [i, o] of options.entries()) {
      if (!o || typeof o !== 'object') return null;
      const { n, label, description, kind } = o as Record<string, unknown>;
      // Numbered as on screen: 1, 2, 3 … with the free-text row, and only that one, last.
      if (n !== i + 1 || typeof label !== 'string' || !label.trim() || label.length > L.label) return null;
      if (description !== undefined && (typeof description !== 'string' || description.length > L.description)) return null;
      if (kind !== undefined && kind !== 'other') return null;
      if ((kind === 'other') !== (i === options.length - 1)) return null;
      opts.push({ n, label, ...(typeof description === 'string' ? { description } : {}), ...(kind === 'other' ? { kind } : {}) });
    }
    out.push({ ...(typeof header === 'string' ? { header } : {}), question, multi, options: opts });
  }
  return out;
}

/** `answers` as they came (the dashboard's request), or null when they are not that shape. */
export function readFormAnswers(raw: unknown): FormAnswer[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > FORM_LIMITS.questions) return null;
  const out: FormAnswer[] = [];
  for (const a of raw) {
    if (!a || typeof a !== 'object') return null;
    const { question, options, text } = a as Record<string, unknown>;
    if (typeof question !== 'number' || !Number.isInteger(question)) return null;
    if (!Array.isArray(options) || !options.every((n) => typeof n === 'number' && Number.isInteger(n))) return null;
    if (text !== undefined && text !== null && typeof text !== 'string') return null;
    const words = typeof text === 'string' ? answerText(text) : '';
    out.push({ question, options: options as number[], ...(words ? { text: words } : {}) });
  }
  return out;
}

/**
 * null when `answers` answer `form` exactly, else why not: every question once, in any order; one option on a
 * one-choice question, at least one on a multi-select, none twice, each one of its own; words only with the free-text
 * row and that row only with words.
 */
export function checkFormAnswers(form: readonly FormQuestion[], answers: readonly FormAnswer[]): string | null {
  if (answers.length !== form.length) return 'every question needs exactly one answer';
  const seen = new Set<number>();
  for (const a of answers) {
    const q = form[a.question - 1];
    if (!q || seen.has(a.question)) return `there is no question ${a.question}, or it was answered twice`;
    seen.add(a.question);
    if (!a.options.length) return `question ${a.question} has no option picked`;
    if (!q.multi && a.options.length !== 1) return `question ${a.question} takes one option`;
    if (new Set(a.options).size !== a.options.length) return `question ${a.question} has an option picked twice`;
    const picked = a.options.map((n) => q.options.find((o) => o.n === n));
    if (picked.some((o) => !o)) return `that is not one of the options of question ${a.question}`;
    const other = picked.some((o) => o!.kind === 'other');
    const words = typeof a.text === 'string' && answerText(a.text) !== '';
    if (words && !other) return `words go only with the row for your own answer (question ${a.question})`;
    if (other && !words) return `the row for your own answer needs the words to type (question ${a.question})`;
  }
  return null;
}

/** The answers in question order. Call after checkFormAnswers. */
export const inOrder = (answers: readonly FormAnswer[]): FormAnswer[] => [...answers].sort((a, b) => a.question - b.question);

/** The answers as one line for the item ("Database: Redis · Checks: Lint, Type check"). */
export function formAnswerLabel(form: readonly FormQuestion[], answers: readonly FormAnswer[]): string {
  return inOrder(answers).map((a) => {
    const q = form[a.question - 1];
    const picked = a.options.map((n) => q.options.find((o) => o.n === n)!).map((o) => (o.kind === 'other' ? a.text ?? '' : o.label));
    return (form.length > 1 ? (q.header || `Question ${a.question}`) + ': ' : '') + picked.join(', ');
  }).join(' · ').slice(0, 300);
}

/** Does a form have a review page (several questions, or a multi-select)? Its answers are sent with 1 there. */
export const hasReview = (form: readonly FormQuestion[]): boolean => form.length > 1 || form.some((q) => q.multi);

/**
 * Is `page` the page of question `q`: its question, its options in order with the free-text row last (its placeholder
 * while `typed` is undefined, else those words), the same kind (boxes or not) and nothing beside a preview?
 */
export function isPageOf(page: FormPage | null, q: FormQuestion, typed?: string): page is FormPage {
  if (!page || page.kind !== 'question' || page.preview) return false;
  if (page.question !== clean(q.question) || page.multi !== q.multi) return false;
  if (q.multi && page.submit === null) return false;
  if (page.rows.length !== q.options.length) return false;
  return q.options.every((o, i) => {
    const r = page.rows[i];
    if (r.n !== o.n) return false;
    if (o.kind !== 'other') return r.label === clean(o.label);
    if (typed === undefined) return /^Type something\.?$/.test(r.label);
    return typed === '' || clean(typed).startsWith(r.label) && r.label.length > 0;
  });
}

/** The ticked rows of a multi-select page, by number. */
export const tickedOn = (page: FormPage): number[] => page.rows.filter((r) => r.checked).map((r) => r.n);

/**
 * Does the review page list exactly these answers: no "unanswered" warning, and each question in order followed by its
 * answer (the labels picked, or the words, after "→")?
 */
export function reviewLists(page: FormPage | null, form: readonly FormQuestion[], answers: readonly FormAnswer[]): boolean {
  if (!page || page.kind !== 'review') return false;
  const t = page.text;
  if (/\bunanswered\b/i.test(t)) return false;
  let at = 0;
  for (const a of inOrder(answers)) {
    const q = form[a.question - 1];
    const qi = t.indexOf(clean(q.question), at);
    if (qi < 0) return false;
    at = qi + clean(q.question).length;
    const arrow = t.indexOf('→', at);
    if (arrow < 0) return false;
    const next = a.question < form.length ? t.indexOf(clean(form[a.question].question), arrow) : t.length;
    const shown = t.slice(arrow + 1, next < 0 ? t.length : next);
    for (const n of a.options) {
      const o = q.options.find((x) => x.n === n)!;
      if (!shown.includes(clean(o.kind === 'other' ? a.text ?? '' : o.label))) return false;
    }
    at = arrow + 1;
  }
  return true;
}
