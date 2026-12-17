/**
 * Ask Hiku, calibration slice 1 (item 5): clickable choices at the end of a reply.
 *
 * ONE definition (`HIKU_CHOICES_INPUT`): the `choices` value of the reply's hiku-actions block today, and
 * the input schema a native tool can take unchanged in the next slice. 1 to 3 questions, each with a short
 * header, the question, single or multi select, and 2 to 4 options (a label and a one-line description).
 * "Something else" (free text) is always offered by the app; the model never writes it as an option.
 *
 * Strict: unknown keys refused, every string trimmed, one line, no control or invisible character, within
 * its cap; option labels unique within a question (case and spaces ignored) and never "Something else";
 * headers unique. Choices end a reply: never together with tool calls or `ask` (envelope.ts).
 *
 * Stored: the Hiku text message carries the card `{type: 'choices', v: 1, questions}` (`choicesCard`).
 * Answered: the user's click is posted as an ordinary user message whose body is the answer in plain
 * words (`answerText`) and whose card `{type: 'choices_answer', message_id, seq, answers}` ties it to the
 * question (render.ts shows the model that tie). The card is OPEN only while it is the chat's newest choices
 * card and no user message follows it (`choicesState`): one answer, or any typed message, settles it.
 * Options are never a confirmation: a live action still needs its own Confirm card.
 */

import { z } from 'zod';

export const CHOICES_LIMITS = Object.freeze({
  questionsMin: 1,
  questionsMax: 3,
  optionsMin: 2,
  optionsMax: 4,
  headerMax: 30,
  questionMax: 200,
  labelMax: 60,
  descriptionMax: 140,
  otherMax: 500,
});

/** The free-text option the app always adds (never one of the model's options). */
export const CHOICES_OTHER_LABEL = 'Something else';

// Control characters, line breaks, invisible / direction characters, tag characters.
// eslint-disable-next-line no-control-regex
const BAD_CHARS_RE = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩﻿­؜\u{E0000}-\u{E007F}]/u;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// No transform (so the schema converts to JSON Schema for a native tool): `parseChoices` tidies spaces first.
const line = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim() === s && !/ {2}/.test(s), 'trimmed, single spaces')
    .refine((s) => !BAD_CHARS_RE.test(s) && !LONE_SURROGATE_RE.test(s), 'one plain line')
    // R23: nothing the engine stores or matches may rely on an at sign.
    .refine((s) => !s.includes('@'), 'no at sign');

const key = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

export const hikuChoiceOptionSchema = z
  .object({
    label: line(CHOICES_LIMITS.labelMax),
    description: line(CHOICES_LIMITS.descriptionMax),
  })
  .strict();

export const hikuChoiceQuestionSchema = z
  .object({
    header: line(CHOICES_LIMITS.headerMax),
    question: line(CHOICES_LIMITS.questionMax),
    multi_select: z.boolean(),
    options: z.array(hikuChoiceOptionSchema).min(CHOICES_LIMITS.optionsMin).max(CHOICES_LIMITS.optionsMax),
  })
  .strict()
  .refine((q) => new Set(q.options.map((o) => key(o.label))).size === q.options.length, 'option labels must differ')
  .refine((q) => q.options.every((o) => key(o.label) !== key(CHOICES_OTHER_LABEL)), `"${CHOICES_OTHER_LABEL}" is added by the app`);

/** THE schema: the `choices` value of the actions block, and a native tool's input in the next slice. */
export const HIKU_CHOICES_INPUT = z
  .object({
    questions: z.array(hikuChoiceQuestionSchema).min(CHOICES_LIMITS.questionsMin).max(CHOICES_LIMITS.questionsMax),
  })
  .strict()
  .refine((c) => new Set(c.questions.map((q) => key(q.header))).size === c.questions.length, 'headers must differ');

export type HikuChoices = z.infer<typeof HIKU_CHOICES_INPUT>;

/** Every string trimmed and its runs of spaces collapsed (nothing else changes), then the strict schema. */
export function parseChoices(raw: unknown): HikuChoices | null {
  const tidy = (v: unknown, depth: number): unknown => {
    if (depth > 6) return v;
    if (typeof v === 'string') return v.length > 2_000 ? v : v.replace(/ {2,}/g, ' ').trim();
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => tidy(x, depth + 1));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 20).map(([k, x]) => [k, tidy(x, depth + 1)]));
    return v;
  };
  const parsed = HIKU_CHOICES_INPUT.safeParse(tidy(raw, 0));
  return parsed.success ? parsed.data : null;
}
export type HikuChoiceQuestion = HikuChoices['questions'][number];

/** The card stored on the Hiku text message. */
export function choicesCard(c: HikuChoices): Record<string, unknown> {
  return { type: 'choices', v: 1, questions: c.questions.map((q) => ({ header: q.header, question: q.question, multi_select: q.multi_select, options: q.options.map((o) => ({ label: o.label, description: o.description })) })) };
}

/** A stored card read back as choices (strict), or null. */
export function parseChoicesCard(card: unknown): HikuChoices | null {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return null;
  const c = card as Record<string, unknown>;
  if (c.type !== 'choices' || c.v !== 1) return null;
  const parsed = HIKU_CHOICES_INPUT.safeParse({ questions: c.questions });
  return parsed.success ? parsed.data : null;
}

/** Every string of the choices (for the guards: numbers and claims). */
export function choicesTexts(c: HikuChoices): string[] {
  return c.questions.flatMap((q) => [q.header, q.question, ...q.options.flatMap((o) => [o.label, o.description])]);
}

// ── the answer ──────────────────────────────────────────────────────────

/** What the web sends: per question, in order, the picked option indexes and/or the free text. */
export const hikuChoicesAnswerSchema = z
  .object({
    message_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
    answers: z
      .array(
        z
          .object({
            picked: z.array(z.number().int().min(0).max(CHOICES_LIMITS.optionsMax - 1)).max(CHOICES_LIMITS.optionsMax),
            other: z.string().max(CHOICES_LIMITS.otherMax * 2).optional(),
          })
          .strict(),
      )
      .min(CHOICES_LIMITS.questionsMin)
      .max(CHOICES_LIMITS.questionsMax),
  })
  .strict();

export type HikuChoicesAnswerInput = z.infer<typeof hikuChoicesAnswerSchema>;

export interface HikuChoiceAnswer {
  header: string;
  question: string;
  picked: string[];
  other: string | null;
}

/** The answer checked against the card it answers: one entry per question, or a stable refusal code. */
export function resolveAnswer(card: HikuChoices, input: HikuChoicesAnswerInput): { ok: true; answers: HikuChoiceAnswer[] } | { ok: false; code: string } {
  if (input.answers.length !== card.questions.length) return { ok: false, code: 'answer_mismatch' };
  const out: HikuChoiceAnswer[] = [];
  for (let i = 0; i < card.questions.length; i += 1) {
    const q = card.questions[i];
    const a = input.answers[i];
    const picked = [...new Set(a.picked)];
    if (picked.length !== a.picked.length || picked.some((p) => p >= q.options.length)) return { ok: false, code: 'answer_mismatch' };
    const otherRaw = typeof a.other === 'string' ? a.other.replace(/\s+/g, ' ').trim() : '';
    if (otherRaw.length > CHOICES_LIMITS.otherMax || BAD_CHARS_RE.test(otherRaw) || LONE_SURROGATE_RE.test(otherRaw)) return { ok: false, code: 'answer_invalid' };
    const other = otherRaw === '' ? null : otherRaw;
    const n = picked.length + (other ? 1 : 0);
    if (n === 0) return { ok: false, code: 'answer_incomplete' };
    if (!q.multi_select && n !== 1) return { ok: false, code: 'answer_mismatch' };
    picked.sort((x, y) => x - y);
    out.push({ header: q.header, question: q.question, picked: picked.map((p) => q.options[p].label), other });
  }
  return { ok: true, answers: out };
}

/** The answer in plain words: one line per question, "Header: label, label; something else: text". */
export function answerText(answers: readonly HikuChoiceAnswer[]): string {
  return answers
    .map((a) => {
      const parts = [...a.picked];
      if (a.other) parts.push(`${CHOICES_OTHER_LABEL.toLowerCase()}: ${a.other}`);
      return `${a.header}: ${parts.join(', ')}`;
    })
    .join('\n');
}

/** The card on the user's answer message (what it answers, and how). */
export function answerCard(messageId: string, seq: number, answers: readonly HikuChoiceAnswer[]): Record<string, unknown> {
  return { type: 'choices_answer', message_id: messageId, seq, answers: answers.map((a) => ({ header: a.header, picked: a.picked, other: a.other })) };
}

/**
 * An answer to a chat's choices, checked against the stored card (the message route and the evaluation):
 * the card must be a Hiku message of this chat among its newest `page` messages, the newest choices card,
 * with no user message after it. Answers the user message's body (plain words) and card, or a code.
 */
export async function resolveChoicesAnswer(
  store: { listRecentMessages(conversationId: string, limit: number): Promise<Array<{ id: string; seq: number; author: string; card: Record<string, unknown> | null }>> },
  conversationId: string,
  input: HikuChoicesAnswerInput,
  page = 50,
): Promise<{ ok: true; body: string; card: Record<string, unknown> } | { ok: false; code: 'choices_not_found' | 'choices_settled' | 'answer_invalid' }> {
  const messages = await store.listRecentMessages(conversationId, page);
  const at = messages.findIndex((m) => m.id.toLowerCase() === input.message_id.toLowerCase());
  const target = at >= 0 ? messages[at] : null;
  const card = target && target.author === 'hiku' ? parseChoicesCard(target.card) : null;
  if (!target || !card) return { ok: false, code: 'choices_not_found' };
  if (choicesState(target.id, messages.slice(at + 1)) !== 'open') return { ok: false, code: 'choices_settled' };
  const resolved = resolveAnswer(card, input);
  if (!resolved.ok) return { ok: false, code: 'answer_invalid' };
  return { ok: true, body: answerText(resolved.answers), card: answerCard(target.id, target.seq, resolved.answers) };
}

export type HikuChoicesState = 'open' | 'answered' | 'settled';

/**
 * A choices message's state, from the messages after it (oldest first): `answered` when the next user
 * message is its answer, `settled` when the next user message is anything else (or a newer choices
 * card came first), else `open`.
 */
export function choicesState(messageId: string, after: ReadonlyArray<{ author: string; card: Record<string, unknown> | null }>): HikuChoicesState {
  for (const m of after) {
    if (m.author === 'user') return m.card?.type === 'choices_answer' && m.card.message_id === messageId ? 'answered' : 'settled';
    if (m.card?.type === 'choices') return 'settled';
  }
  return 'open';
}
