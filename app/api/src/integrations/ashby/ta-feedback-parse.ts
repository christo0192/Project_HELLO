/**
 * ashby/ta-feedback-parse.ts: what the TA feedback worker (0205) keeps of one Ashby feedback
 * submission or one candidate note.
 *
 * Every field is copied BY NAME and checked; nothing is spread. Staff identity is an opaque Ashby
 * user id and a display name (owner D2), never an email. Answer VALUES are kept only for a closed
 * list of field types ({@link VALUE_TYPES}); any other field (email, phone, file, link, location,
 * compensation, currency, date, a reference to another record...) is kept as `{title, type}` with no
 * value, and a submitted value whose path the form does not describe is dropped (its type is unknown).
 *
 * Text is kept AS RECEIVED (no HTML stripping: Ashby documents note content and RichText answers as
 * plain text unless `richTextFormat` is asked for, which this worker never sends), after
 * {@link cleanText}: control characters Postgres refuses or that have no place in text are removed,
 * lone surrogates become U+FFFD, and every text is cut to its bound with `truncated: true`, so one
 * oversized or odd answer can never make the database refuse the whole application (CHALLENGE M8).
 *
 * Bot cards (M2): a card is OUR bot's only on proof. `bot_r1` when the submitting or credited user is
 * the configured Dex user; `bot_christy` when the form is a Christy form (the binding constant plus the
 * mappings' forms); everything else is `ta`. Bot cards keep their answers too; every read leaves them
 * out by `author_kind`, so a wrong rule is a filter fix, never lost data.
 */

import { extractFormDefinition, type ProbeFormField } from './probe.js';

export type TaFeedbackAuthorKind = 'ta' | 'bot_christy' | 'bot_r1';
export type TaFeedbackFormKind = 'christy' | 'r1' | 'other';
export type TaNoteAuthorKind = 'ta' | 'system' | 'bot';

/** Field types whose VALUES are kept (CHALLENGE M9). Any other type keeps title and type only. */
export const VALUE_TYPES = ['Score', 'ValueSelect', 'MultiValueSelect', 'Boolean', 'RichText', 'String', 'LongText', 'Number'] as const;
const TEXT_TYPES = new Set(['RichText', 'String', 'LongText']);

/**
 * Field titles whose VALUE is never kept, whatever the type (review S5): pay, location and contact
 * details. A form with "Expected CTC (LPA)" as a Number or "Current city" as a String keeps
 * `{title, type}` only. Whole words, any case; a false match only hides a value.
 */
export const SENSITIVE_TITLE_RE = new RegExp(
  '\\b(?:' + [
    'salar(?:y|ies)', 'ctc', 'compensation', 'remuneration', 'pay', 'payout', 'wages?', 'stipend', 'income',
    'package', 'lpa', 'lakhs?', 'city', 'town', 'location', 'address', 'pin ?code', 'zip ?code', 'postal ?code',
    'hometown', 'residence', 'phone', 'mobile', 'whats ?app', 'telephone', 'contact (?:number|no|details)',
    'e-?mail', 'date of birth', 'dob', 'aadhaa?r', 'passport',
  ].join('|') + ')\\b',
  'i',
);

/** Whether a field's title names pay, location or contact details (its value is then not kept). */
export function isSensitiveTitle(title: string | null): boolean {
  return title !== null && SENSITIVE_TITLE_RE.test(title);
}

/** Bounds (the 0205 CHECKs are the backstop). */
export const MAX_ANSWER_TEXT = 8_000;
export const MAX_NOTE_TEXT = 20_000;
export const MAX_ANSWERS = 200;
/**
 * Serialized answers of one card, in UTF-8 BYTES the way Postgres counts them (review S1): the 0205
 * CHECK is `octet_length(answers::text) <= 131072`. Each answer is costed as its JSON text in UTF-8
 * plus {@link ANSWER_BYTES_SLACK} for the spaces jsonb's text form adds, so the stored text stays
 * well under the CHECK for any script (Devanagari and CJK are 3 bytes a character, emoji 4).
 */
export const MAX_ANSWERS_BYTES = 100_000;
/** jsonb's text form puts a space after every `:` and `,`: at most 8 keys an answer, plus the comma. */
export const ANSWER_BYTES_SLACK = 24;
/** An answer is not cut to fewer than this many bytes of text; below it the answer is left out. */
const MIN_CUT_TEXT_BYTES = 64;
export const MAX_LABELS = 20;
const MAX_NAME = 120;
const MAX_TITLE = 120;
const MAX_LABEL = 120;
const MAX_VALUE = 64;

const ID_RE = /^[A-Za-z0-9_.:-]{1,256}$/;

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function opaqueId(raw: unknown): string | null {
  return typeof raw === 'string' && ID_RE.test(raw) ? raw : null;
}

function isoOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// C0 controls except tab, newline and carriage return; DEL; the C1 range.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A text as received, made safe to store: control characters removed (U+0000 included, which
 * Postgres refuses in text and jsonb), lone surrogates replaced, cut to `max` UTF-16 units (never
 * between the two halves of a pair). Empty after cleaning is null. Never trims or rewrites otherwise.
 */
export function cleanText(raw: unknown, max: number): { text: string | null; truncated: boolean } {
  if (typeof raw !== 'string') return { text: null, truncated: false };
  let s = raw.replace(CONTROL_RE, '').replace(LONE_SURROGATE_RE, '�');
  let truncated = false;
  if (s.length > max) {
    s = s.slice(0, max);
    const last = s.charCodeAt(s.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
    truncated = true;
  }
  return { text: s.trim().length === 0 ? null : s, truncated };
}

/** UTF-8 bytes of one code point inside a JSON string: `"`, `\` and the kept controls are escaped. */
function jsonCodePointBytes(cp: number): number {
  if (cp === 0x22 || cp === 0x5c || cp === 0x09 || cp === 0x0a || cp === 0x0d) return 2;
  if (cp < 0x20) return 6;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/** UTF-8 bytes of a value's JSON text, as Postgres counts the stored jsonb text (less its spaces). */
export function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * The longest prefix of `s` whose JSON-escaped UTF-8 text is at most `maxBytes`, never cut inside a
 * character (a surrogate pair stays whole).
 */
export function cutToJsonBytes(s: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    const b = jsonCodePointBytes(ch.codePointAt(0) ?? 0);
    if (bytes + b > maxBytes) break;
    bytes += b;
    end += ch.length;
  }
  return s.slice(0, end);
}

/** What one answer costs inside the card's stored answers (see {@link MAX_ANSWERS_BYTES}). */
export function answerBytes(answer: TaAnswer): number {
  return jsonUtf8Bytes(answer) + ANSWER_BYTES_SLACK;
}

/**
 * An answer cut to fit `room` bytes: its text cut on a character boundary and marked truncated, or
 * null when it has no text to cut or too little room is left.
 */
export function fitAnswer(answer: TaAnswer, room: number): TaAnswer | null {
  if (answer.text === undefined) return null;
  const shell: TaAnswer = { ...answer, text: '', truncated: true };
  const textRoom = room - answerBytes(shell);
  if (textRoom < MIN_CUT_TEXT_BYTES) return null;
  const text = cutToJsonBytes(answer.text, textRoom);
  return text.trim().length === 0 ? null : { ...shell, text };
}

/** A text value given as a plain string or as Ashby's `{ type, value }` wrapper. */
function textOf(raw: unknown): unknown {
  if (typeof raw === 'string') return raw;
  const rec = asRecord(raw);
  return rec && typeof rec.value === 'string' ? rec.value : null;
}

/** A person's display name from `firstName` / `lastName` (never the email). */
function displayName(raw: unknown): string | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const parts = [rec.firstName, rec.lastName].filter((p): p is string => typeof p === 'string');
  const joined = parts.join(' ').replace(/\s+/g, ' ');
  return cleanText(joined, MAX_NAME).text?.trim() ?? null;
}

export interface TaFeedbackContext {
  /** Christy form ids: the binding constant plus every mapping's feedback form. */
  christyFormIds: ReadonlySet<string>;
  /** The R1 Meet form id, if configured (form kind only, never a bot rule). */
  r1FormId: string | null;
  /** The Ashby user id of the Dex / Lexy interviewer, lower-cased, if configured. */
  dexUserId: string | null;
}

/** One kept answer. Only the keys a type allows are present. */
export interface TaAnswer {
  title: string | null;
  type: string | null;
  label?: string;
  labels?: string[];
  score?: number;
  text?: string;
  bool?: boolean;
  number?: number;
  truncated?: true;
}

/** One feedback submission as record_ashby_ta_feedback takes it. */
export interface TaFeedbackRow {
  ashby_feedback_id: string;
  author_kind: TaFeedbackAuthorKind;
  form_kind: TaFeedbackFormKind;
  author_user_id: string | null;
  author_name: string | null;
  form_definition_id: string | null;
  form_title: string | null;
  interview_id: string | null;
  submitted_at: string | null;
  overall_value: string | null;
  overall_label: string | null;
  answers: TaAnswer[];
  truncated: boolean;
}

/** One note as record_ashby_ta_feedback takes it. */
export interface TaNoteRow {
  ashby_note_id: string;
  author_kind: TaNoteAuthorKind;
  author_user_id: string | null;
  author_name: string | null;
  noted_at: string | null;
  is_private: boolean;
  content_text: string | null;
  truncated: boolean;
}

/** Whose card it is (M2): only on proof is it a bot's. */
export function classifyFeedback(
  entry: { formDefinitionId: string | null; submittedByUserId: string | null; creditedToUserId: string | null },
  ctx: TaFeedbackContext,
): { authorKind: TaFeedbackAuthorKind; formKind: TaFeedbackFormKind } {
  const formKind: TaFeedbackFormKind = entry.formDefinitionId !== null && ctx.christyFormIds.has(entry.formDefinitionId)
    ? 'christy'
    : entry.formDefinitionId !== null && ctx.r1FormId !== null && entry.formDefinitionId.toLowerCase() === ctx.r1FormId
      ? 'r1'
      : 'other';
  const dex = ctx.dexUserId;
  if (dex !== null && [entry.submittedByUserId, entry.creditedToUserId].some((id) => id !== null && id.toLowerCase() === dex)) {
    return { authorKind: 'bot_r1', formKind };
  }
  if (formKind === 'christy') return { authorKind: 'bot_christy', formKind };
  return { authorKind: 'ta', formKind };
}

function isOverallField(field: ProbeFormField): boolean {
  if (field.type !== 'ValueSelect' && field.type !== 'Score') return false;
  if (field.path !== null && /overall/i.test(field.path)) return true;
  return field.title !== null && /overall/i.test(field.title);
}

function scoreOf(raw: unknown): { score: number | null; comments: unknown } {
  if (typeof raw === 'number') return { score: Number.isFinite(raw) ? raw : null, comments: null };
  const rec = asRecord(raw);
  if (!rec) return { score: null, comments: null };
  const s = rec.score;
  const n = typeof s === 'number' ? s : typeof s === 'string' && /^-?\d{1,3}(\.\d{1,3})?$/.test(s) ? Number(s) : null;
  return { score: n !== null && Number.isFinite(n) && Math.abs(n) <= 1_000 ? n : null, comments: rec.comments ?? null };
}

function labelFor(field: ProbeFormField, value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const key = String(value);
  const option = field.options.find((o) => o.value === key);
  return cleanText(option?.label ?? key, MAX_LABEL).text;
}

/**
 * One answer of an allowlisted type, or `{title, type}` with no value for any other type and for a
 * title that names pay, location or contact details ({@link isSensitiveTitle}). Null when nothing
 * usable was submitted for the field.
 */
export function answerFor(field: ProbeFormField, value: unknown): TaAnswer | null {
  if (value === undefined || value === null) return null;
  const base: TaAnswer = { title: field.title, type: field.type };
  const type = field.type ?? '';
  if (!(VALUE_TYPES as readonly string[]).includes(type) || isSensitiveTitle(field.title)) return base;
  if (type === 'Score') {
    const { score, comments } = scoreOf(value);
    const c = cleanText(textOf(comments), MAX_ANSWER_TEXT);
    if (score === null && c.text === null) return null;
    return {
      ...base,
      ...(score !== null ? { score } : {}),
      ...(c.text !== null ? { text: c.text } : {}),
      ...(c.truncated ? { truncated: true as const } : {}),
    };
  }
  if (type === 'ValueSelect') {
    const label = labelFor(field, value);
    return label === null ? null : { ...base, label };
  }
  if (type === 'MultiValueSelect') {
    if (!Array.isArray(value)) return null;
    const labels = value.map((v) => labelFor(field, v)).filter((l): l is string => l !== null);
    if (labels.length === 0) return null;
    return { ...base, labels: labels.slice(0, MAX_LABELS), ...(labels.length > MAX_LABELS ? { truncated: true as const } : {}) };
  }
  if (type === 'Boolean') return typeof value === 'boolean' ? { ...base, bool: value } : null;
  if (type === 'Number') {
    return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 1e12 ? { ...base, number: value } : null;
  }
  if (TEXT_TYPES.has(type)) {
    const c = cleanText(textOf(value), MAX_ANSWER_TEXT);
    if (c.text === null) return null;
    return { ...base, text: c.text, ...(c.truncated ? { truncated: true as const } : {}) };
  }
  return base;
}

/**
 * One `applicationFeedback.list` entry, or null when it names no usable feedback id (the caller then
 * counts the read as incomplete: nothing is marked gone).
 */
export function parseFeedbackEntry(raw: unknown, ctx: TaFeedbackContext): TaFeedbackRow | null {
  const rec = asRecord(raw);
  const id = opaqueId(rec?.id);
  if (!rec || !id) return null;
  const formDefinitionId = opaqueId(rec.feedbackFormDefinitionId);
  const definition = asRecord(rec.formDefinition);
  // The entry's own id is the FEEDBACK id; the form is read under the FORM id (CHALLENGE S4).
  const form = formDefinitionId !== null && definition
    ? extractFormDefinition({ id: formDefinitionId, title: definition.title ?? null, formDefinition: definition })
    : null;
  const submittedBy = asRecord(rec.submittedByUser);
  const credited = asRecord(rec.creditedToUser);
  const { authorKind, formKind } = classifyFeedback({
    formDefinitionId,
    submittedByUserId: opaqueId(submittedBy?.id),
    creditedToUserId: opaqueId(credited?.id),
  }, ctx);

  const values = asRecord(rec.submittedValues) ?? {};
  const answers: TaAnswer[] = [];
  let truncated = false;
  let bytes = 2;
  let overallValue: string | null = null;
  let overallLabel: string | null = null;
  const seenPaths = new Set<string>();
  for (const section of form?.sections ?? []) {
    for (const field of section.fields) {
      if (field.path === null || seenPaths.has(field.path)) continue;
      seenPaths.add(field.path);
      if (!Object.prototype.hasOwnProperty.call(values, field.path)) continue;
      const value = values[field.path];
      if (overallValue === null && isOverallField(field) && value !== null && value !== undefined) {
        const raw = field.type === 'Score' ? scoreOf(value).score : value;
        const v = typeof raw === 'string' || typeof raw === 'number' ? cleanText(String(raw), MAX_VALUE).text : null;
        if (v !== null) {
          overallValue = v;
          overallLabel = field.type === 'Score' ? v : labelFor(field, raw);
        }
      }
      let answer = answerFor(field, value);
      if (!answer) continue;
      if (answer.truncated) truncated = true;
      if (answers.length >= MAX_ANSWERS) {
        truncated = true;
        continue;
      }
      let size = answerBytes(answer);
      if (bytes + size > MAX_ANSWERS_BYTES) {
        // Over the card's byte bound: a text answer is cut to the room left, anything else is left out.
        truncated = true;
        answer = fitAnswer(answer, MAX_ANSWERS_BYTES - bytes);
        if (!answer) continue;
        size = answerBytes(answer);
      }
      bytes += size;
      answers.push(answer);
    }
  }
  // The form read is bounded (probe.ts, 200 fields): a form cut at that bound leaves submitted values
  // with no described path, and the card is marked incomplete rather than read as whole. Below the
  // bound, an undescribed path is just dropped (its type is unknown).
  if (!truncated && form !== null && form.fieldCount >= MAX_ANSWERS
    && Object.keys(values).some((path) => !seenPaths.has(path) && values[path] !== null && values[path] !== undefined)) {
    truncated = true;
  }

  return {
    ashby_feedback_id: id,
    author_kind: authorKind,
    form_kind: formKind,
    author_user_id: opaqueId(submittedBy?.id),
    author_name: displayName(submittedBy),
    form_definition_id: formDefinitionId,
    form_title: cleanText(form?.title ?? null, MAX_TITLE).text,
    interview_id: opaqueId(rec.interviewId),
    submitted_at: isoOrNull(rec.submittedAt),
    overall_value: overallValue,
    overall_label: overallLabel,
    answers,
    truncated,
  };
}

/** One `candidate.listNotes` entry, or null when it names no usable note id. */
export function parseNote(raw: unknown, ctx: Pick<TaFeedbackContext, 'dexUserId'>): TaNoteRow | null {
  const rec = asRecord(raw);
  const id = opaqueId(rec?.id);
  if (!rec || !id) return null;
  const author = asRecord(rec.author);
  const authorId = opaqueId(author?.id);
  const authorKind: TaNoteAuthorKind = !author
    ? 'system'
    : ctx.dexUserId !== null && authorId !== null && authorId.toLowerCase() === ctx.dexUserId
      ? 'bot'
      : 'ta';
  const content = cleanText(textOf(rec.content), MAX_NOTE_TEXT);
  return {
    ashby_note_id: id,
    author_kind: authorKind,
    author_user_id: authorId,
    author_name: displayName(author),
    noted_at: isoOrNull(rec.createdAt),
    is_private: rec.isPrivate === true,
    content_text: content.text,
    truncated: content.truncated,
  };
}
