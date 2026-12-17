/**
 * Ask Hiku, calibration slice 1 (item 5): the choices card on a Hiku message, the page's side.
 *
 * The API stores `{type: 'choices', v: 1, questions}` on the Hiku text message (api lib/hiku/choices.ts is the
 * one definition; this module only reads it). Checked in full before it is drawn: anything this page cannot
 * draw is `null` and the message shows as plain text. Every string is cleaned (text.ts).
 *
 * State, from the messages after it (the same rule as the server's `choicesState`, so a reload shows the
 * same thing): `answered` when the next user message is its answer (that message's card names it),
 * `settled` when the next user message is anything else or a newer choices card came first, else `open`.
 * The answer is sent as `{message_id, answers: [{picked, other?}]}`; the server writes the plain words.
 */
import { cleanLine } from './text';

export const HIKU_CHOICES_OTHER_LABEL = 'Something else';

/** Every sentence the choices card shows (all NEW: no design text existed). */
export const CHOICES_COPY = Object.freeze({
  heading: 'Pick what fits',
  hint: 'Your answer is sent as your next message. Nothing else happens until you send it.',
  send: 'Send answer',
  otherPlaceholder: 'Type your own answer',
  answered: 'Answered',
  settled: 'You replied in the chat instead.',
  failed: 'Not sent. Try again.',
  pickAll: 'Answer each question to send.',
});

export const HIKU_CHOICES_OTHER_MAX = 500;

export interface HikuChoiceOption {
  label: string;
  description: string;
}

export interface HikuChoiceQuestion {
  header: string;
  question: string;
  multi_select: boolean;
  options: HikuChoiceOption[];
}

export interface HikuChoicesCardData {
  questions: HikuChoiceQuestion[];
}

/** One question's answer as the page holds it: picked option indexes, and the free text. */
export interface HikuChoiceDraft {
  picked: number[];
  other: string | null;
}

export interface HikuChoicesAnswerPayload {
  message_id: string;
  answers: Array<{ picked: number[]; other?: string }>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() !== '' && v.length <= max ? cleanLine(v) : null);

/** The choices card, checked in full; null when this page cannot draw it. Never throws. */
export function parseChoicesCard(raw: unknown): HikuChoicesCardData | null {
  try {
    if (!isObj(raw) || raw.type !== 'choices' || raw.v !== 1 || !Array.isArray(raw.questions)) return null;
    if (raw.questions.length < 1 || raw.questions.length > 3) return null;
    const questions: HikuChoiceQuestion[] = [];
    for (const q of raw.questions) {
      if (!isObj(q) || typeof q.multi_select !== 'boolean' || !Array.isArray(q.options)) return null;
      const header = text(q.header, 30);
      const question = text(q.question, 200);
      if (!header || !question || q.options.length < 2 || q.options.length > 4) return null;
      const options: HikuChoiceOption[] = [];
      for (const o of q.options) {
        const label = isObj(o) ? text(o.label, 60) : null;
        const description = isObj(o) ? text(o.description, 140) : null;
        if (!label || !description) return null;
        options.push({ label, description });
      }
      questions.push({ header, question, multi_select: q.multi_select, options });
    }
    return { questions };
  } catch {
    return null;
  }
}

/** What a user message's answer card says it answers (`message_id`), or null. */
export function answeredMessageId(card: unknown): string | null {
  return isObj(card) && card.type === 'choices_answer' && typeof card.message_id === 'string' ? card.message_id : null;
}

/** The answer a user message carries, as the page shows it on a settled card (labels per header). */
export function answerOf(card: unknown): Array<{ header: string; picked: string[]; other: string | null }> | null {
  if (!isObj(card) || card.type !== 'choices_answer' || !Array.isArray(card.answers)) return null;
  const out: Array<{ header: string; picked: string[]; other: string | null }> = [];
  for (const a of card.answers) {
    if (!isObj(a) || typeof a.header !== 'string' || !Array.isArray(a.picked) || !a.picked.every((p) => typeof p === 'string')) return null;
    out.push({ header: cleanLine(a.header), picked: (a.picked as string[]).map(cleanLine), other: typeof a.other === 'string' ? cleanLine(a.other) : null });
  }
  return out;
}

export type HikuChoicesState = 'open' | 'answered' | 'settled';

/** The state of the choices on message `id`, from the messages after it (oldest first). */
export function choicesStateOf(id: string, after: ReadonlyArray<{ author: string; card: unknown }>): HikuChoicesState {
  for (const m of after) {
    if (m.author === 'user') return answeredMessageId(m.card) === id ? 'answered' : 'settled';
    if (isObj(m.card) && m.card.type === 'choices') return 'settled';
  }
  return 'open';
}

/** The drafts are a complete answer: every question has a pick or some free text, a single choice exactly one. */
export function answerComplete(card: HikuChoicesCardData, drafts: readonly HikuChoiceDraft[]): boolean {
  return card.questions.every((q, i) => {
    const d = drafts[i];
    if (!d) return false;
    const n = d.picked.length + (d.other && d.other.trim() !== '' ? 1 : 0);
    return q.multi_select ? n >= 1 : n === 1;
  });
}

/** The request body for the answer (the server checks it against the stored card). */
export function answerPayload(messageId: string, drafts: readonly HikuChoiceDraft[]): HikuChoicesAnswerPayload {
  return {
    message_id: messageId,
    answers: drafts.map((d) => ({ picked: [...d.picked].sort((a, b) => a - b), ...(d.other && d.other.trim() !== '' ? { other: d.other.trim().slice(0, HIKU_CHOICES_OTHER_MAX) } : {}) })),
  };
}

/** The answer in plain words, as the server writes it (shown at once; the stored body replaces it). */
export function answerPreview(card: HikuChoicesCardData, drafts: readonly HikuChoiceDraft[]): string {
  return card.questions
    .map((q, i) => {
      const d = drafts[i] ?? { picked: [], other: null };
      const parts = [...d.picked].sort((a, b) => a - b).map((p) => q.options[p]?.label ?? '');
      if (d.other && d.other.trim() !== '') parts.push(`${HIKU_CHOICES_OTHER_LABEL.toLowerCase()}: ${d.other.replace(/\s+/g, ' ').trim()}`);
      return `${q.header}: ${parts.filter(Boolean).join(', ')}`;
    })
    .join('\n');
}
