/**
 * whatsapp/knowledge.ts: "Bot knowledge" (M057), the facts staff write for the two WhatsApp chat bots.
 *
 * What a chat turn may receive: the live items of `whatsapp_knowledge_for_thread` (Christy) or
 * `_for_invite` (Lexy), read once per turn by the workers. Everything new travels in the USER json; the
 * system prompts never change (challenge B1: Christy's is at the runner's 4,000-character cap).
 *
 * The safety is parity: with no live item (or the read failed, or the env arm is "false") a turn gets
 * `undefined` here and every bot input is byte for byte what it was before M057.
 *
 * Money never comes from the model (challenge B3): Pay items never reach it; on a pay question code sends
 * the first Pay item's text word for word (chat.ts, lexy-chat.ts).
 *
 * This module imports nothing from chat.ts or lexy-chat.ts (they import it): no import cycle.
 */

import { withoutJobLines } from './source-job-lines.js';
import { sanitizePages, type SourcePage } from './source-pages.js';

export type KnowledgeBot = 'christy' | 'lexy' | 'both';
export type KnowledgeHeading = 'pay' | 'location' | 'timings' | 'the_call' | 'the_interview' | 'after' | 'company' | 'other';

export const KNOWLEDGE_HEADINGS: readonly KnowledgeHeading[] = Object.freeze([
  'pay', 'location', 'timings', 'the_call', 'the_interview', 'after', 'company', 'other',
] as KnowledgeHeading[]);

export const KNOWLEDGE_HEADING_LABELS: Readonly<Record<KnowledgeHeading, string>> = Object.freeze({
  pay: 'Pay',
  location: 'Location and office',
  timings: 'Timings',
  the_call: 'The phone call',
  the_interview: 'The interview',
  after: 'After the interview',
  company: 'Company',
  other: 'Other',
});

/** The SQL limits (0238 `whatsapp_knowledge_max_*`), re-applied here as defence in depth. */
export const KNOWLEDGE_MAX_ITEMS = 40;
export const KNOWLEDGE_MAX_CHARS = 8_000;
export const KNOWLEDGE_BODY_MAX = 1_200;
export const KNOWLEDGE_PAY_BODY_MAX = 400;
export const KNOWLEDGE_QUESTION_MAX = 300;

export interface KnowledgeItemForModel {
  id: string;
  heading: KnowledgeHeading;
  question: string | null;
  text: string;
}

export interface TurnKnowledge {
  /** Non-pay items, in the SQL order, already capped. */
  items: readonly KnowledgeItemForModel[];
  /** The first pay item's text (pay allowed and one applies), else null. Never sent to the model. */
  payText: string | null;
  payItemId: string | null;
  /** The admin's https address, else null. Never sent to the model: code writes the line. */
  website: string | null;
  /**
   * M067 "Sources": the live sections of web pages and files for this turn (source-pages.ts). They are no notes:
   * `sanitizeTurnKnowledge` leaves them out, and nothing here reads them. Absent: every byte is as before.
   */
  pages?: readonly SourcePage[];
}

/**
 * What Try it shows for one proposal (chat.ts and lexy-chat.ts call `deps.trace` once). Defined here, not in
 * knowledge-try.ts, so the bots' modules need no import of Try it (no cycle).
 */
export interface KnowledgeTrace {
  promptVersion: string;
  itemIds: string[];
  payItemId: string | null;
  website: boolean;
  dropped: Array<{ text: string; code: string }>;
  /** M067: the page sections the model says it used (`from`), only when pages were sent. */
  from?: Array<{ id: string; title: string; source: string }>;
}

// Each rule is a note in the USER json (like TAP_RULE and TEAM_NOTE), sent only when knowledge is.
export const KNOWLEDGE_RULE_CHRISTY = 'Facts from the hiring team are in "knowledge". When the candidate asks about one, answer from it as written (you may translate it, never add to it). For what it says it wins over rules 4, 5 and 9, but the call facts and "call_status" win over it on how and when you call. Where it and "job" differ, use only "knowledge" and do not mention the other. Never promise anything from it.';
export const KNOWLEDGE_RULE_LEXY = 'Facts from the hiring team are in "knowledge". Use them like "approved_answers": as written (you may translate them), never add to them. Your "facts" win over them on booking, joining, moving or cancelling the interview. Where they and "job" differ, use only "knowledge" and do not mention the other. Never promise anything from them.';
export const KNOWLEDGE_PAY_NOTE = 'Pay question: the system sends the approved pay line right after your words. Do not mention pay, money or any amount yourself, and do not say anything will be shared later or on a call; answer only the other parts of the message in the candidate\'s language and script, or leave "reply" empty.';
/**
 * Fix round (review B2): the candidate speaks of pay again right after the pay line went (a thank-you, or the
 * same question): the line is not sent twice; she points to it in a few words, or just answers the rest.
 */
export const KNOWLEDGE_PAY_SENT_NOTE = 'Pay: one of your earlier messages already gave the approved pay line, and it is all the pay detail you have. Do not repeat it, state any amount or say more will be shared later or on a call; if they ask about pay again, say in a few words in their language that the pay detail you have is in that message, then answer the rest.';
export const WEBSITE_RULE = 'For our official website, a link to check us, or when the candidate asks whether we are real, use action "website", also when the same message asks something else (answer that part in "reply"): the system sends the official address after your words. Never write a web address yourself.';
export const LEXY_BOOKING_GENUINE_FACT = 'The booking link in your messages is the official Interview Kickstart booking page. It runs on HIKU, the hiring platform Interview Kickstart uses, so its address differs from the company website.';

/** The same pattern as the 0238 settings check (lower-case host, https only, a dot in the host). */
const WEBSITE = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(\/[A-Za-z0-9._~/-]*)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The admin's website address when it is a valid one, else null. */
export function knowledgeWebsite(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 200 && WEBSITE.test(value) ? value : null;
}

/**
 * A text as the model and the filters read it: NFC, no control character but the line break, trimmed. Fix
 * round (review M5): zero-width, direction and bidi characters are removed too (the save already removes
 * them; this is defence in depth for the Pay line, which goes to the candidate word for word).
 */
function clean(value: string): string {
  return value
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

const len = (s: string): number => Array.from(s).length;

/**
 * A turn's knowledge, re-checked (defence in depth for an input built anywhere else): items with a wrong
 * shape are dropped, the 40 / 8,000 cap is applied in order, a pay text over 400 characters is not used,
 * a website that is not a valid https address is not used. Undefined when nothing is left.
 */
export function sanitizeTurnKnowledge(k: unknown): TurnKnowledge | undefined {
  if (k === null || typeof k !== 'object' || Array.isArray(k)) return undefined;
  const r = k as Record<string, unknown>;
  const items: KnowledgeItemForModel[] = [];
  let chars = 0;
  for (const raw of Array.isArray(r.items) ? r.items : []) {
    const item = itemOf(raw);
    if (item === null) continue;
    const size = len(item.text) + (item.question === null ? 0 : len(item.question));
    // The SQL window: the first item that does not fit and every later one are left out.
    if (items.length >= KNOWLEDGE_MAX_ITEMS || chars + size > KNOWLEDGE_MAX_CHARS) break;
    chars += size;
    items.push(item);
  }
  const payRaw = typeof r.payText === 'string' ? clean(r.payText) : '';
  const payText = payRaw !== '' && len(payRaw) <= KNOWLEDGE_PAY_BODY_MAX ? payRaw : null;
  const payItemId = payText !== null && typeof r.payItemId === 'string' && UUID.test(r.payItemId) ? r.payItemId : null;
  const website = knowledgeWebsite(r.website);
  if (items.length === 0 && payText === null && website === null) return undefined;
  return { items, payText, payItemId, website };
}

function itemOf(raw: unknown): KnowledgeItemForModel | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !UUID.test(r.id)) return null;
  if (typeof r.heading !== 'string' || !(KNOWLEDGE_HEADINGS as readonly string[]).includes(r.heading) || r.heading === 'pay') return null;
  if (typeof r.text !== 'string') return null;
  const text = clean(r.text);
  if (text === '' || len(text) > KNOWLEDGE_BODY_MAX) return null;
  let question: string | null = null;
  if (r.question !== null && r.question !== undefined) {
    if (typeof r.question !== 'string') return null;
    const q = clean(r.question);
    if (len(q) > KNOWLEDGE_QUESTION_MAX) return null;
    question = q === '' ? null : q;
  }
  return { id: r.id, heading: r.heading as KnowledgeHeading, question, text };
}

/**
 * The read RPC's answer (`whatsapp_knowledge_for_thread` / `_for_invite` / `_try_items`) as a turn's
 * knowledge; undefined when off (`enabled` not true), unread (`status` not ok), or nothing applies.
 * Pay: the first item with `is_pay === true` in the SQL order (job-specific, then bot-specific, then newest).
 */
export function turnKnowledgeFrom(answer: unknown): TurnKnowledge | undefined {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return undefined;
  const a = answer as Record<string, unknown>;
  if (a.status !== 'ok' || a.enabled !== true) return undefined;
  const rows = Array.isArray(a.items) ? a.items : [];
  const nonPay: unknown[] = [];
  let pay: { text: string; id: string } | null = null;
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (r.is_pay === true || r.heading === 'pay') {
      // Only the first pay item counts; pay is sent only when the admin allows it.
      if (pay === null && a.pay_allowed === true && r.is_pay === true && r.heading === 'pay'
        && typeof r.text === 'string' && typeof r.id === 'string' && UUID.test(r.id)) {
        pay = { text: r.text, id: r.id };
      }
      continue;
    }
    nonPay.push(r);
  }
  return sanitizeTurnKnowledge({
    items: nonPay,
    payText: pay?.text ?? null,
    payItemId: pay?.id ?? null,
    website: a.website,
  });
}

/** `knowledge` as the model reads it: the heading's label, the question when there is one, the text. */
export function knowledgeForModel(items: readonly KnowledgeItemForModel[]): Array<{ heading: string; question?: string; text: string }> {
  return items.map((i) => ({
    heading: KNOWLEDGE_HEADING_LABELS[i.heading],
    ...(i.question !== null ? { question: i.question } : {}),
    text: i.text,
  }));
}

/**
 * The items' texts joined for the filters (questions excluded, as approvedTextOf does: a staff question is
 * not a fact). Undefined when there is no item: the filters are then exactly as before M057.
 */
export function knowledgeTextOf(k: TurnKnowledge | undefined): string | undefined {
  if (k === undefined || k.items.length === 0) return undefined;
  return k.items.map((i) => i.text).join('\n');
}

/** M067: the turn's page sections, re-checked and without what a page for all jobs may not answer (S7); undefined when there is none (the turn is then byte for byte as before). */
export function turnPagesOf(k: unknown): readonly SourcePage[] | undefined {
  if (k === null || typeof k !== 'object' || Array.isArray(k)) return undefined;
  const pages = sanitizePages((k as { pages?: unknown }).pages).map(withoutJobLines).filter((p): p is SourcePage => p !== null);
  return pages.length > 0 ? pages : undefined;
}

/** M067 (S40): the turn's all-jobs pages as staff made them live, before `turnPagesOf` took sentences out. For the reply check only. */
export function allJobsTextOf(k: unknown): string {
  if (k === null || typeof k !== 'object' || Array.isArray(k)) return '';
  return sanitizePages((k as { pages?: unknown }).pages).filter((p) => !p.oneJob).map((p) => `${p.title}\n${p.text}`).join('\n');
}

/** A failed knowledge read, with a code for the log (never a text). */
export class KnowledgeUnreadError extends Error {
  readonly code: string;
  constructor(code: string) {
    super('knowledge_unread');
    this.code = /^[a-z0-9_]{1,48}$/.test(code) ? code : 'bad_answer';
  }
}

/** A knowledge read never holds a turn up longer than this; then the turn goes without it. */
export const KNOWLEDGE_READ_TIMEOUT_MS = 3_000;

/**
 * The worker's per-turn reader built from one RPC: undefined when the area is off or nothing applies;
 * throws KnowledgeUnreadError when the read failed (the worker logs the code and the turn goes without
 * knowledge: today's turn).
 */
export function knowledgeReader(
  read: (id: string) => Promise<Record<string, unknown>>,
  timeoutMs = KNOWLEDGE_READ_TIMEOUT_MS,
): (id: string) => Promise<TurnKnowledge | undefined> {
  return async (id) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new KnowledgeUnreadError('timeout')), timeoutMs);
    });
    try {
      const answer = await Promise.race([read(id), timeout]);
      const status = answer !== null && typeof answer === 'object' ? answer.status : undefined;
      if (status !== 'ok') throw new KnowledgeUnreadError(typeof status === 'string' ? status : 'bad_answer');
      return turnKnowledgeFrom(answer);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/**
 * M067 (S3): the notes and the live page sections of one turn, read side by side, each within the same time limit, so
 * a turn never waits longer than for the notes alone. A failed section read is told once (a code, never a text) and
 * the turn goes without pages. A failed note read fails the turn's knowledge as before, pages included: a page must
 * not speak on a turn that cannot see the note that corrects it.
 * After a section read that ran into the time limit no section is read for a minute (S44): a slow table then costs one
 * turn its three seconds, not every turn.
 */
export const PAGES_PAUSE_MS = 60_000;
export function knowledgeWithPagesReader(
  notes: (id: string) => Promise<TurnKnowledge | undefined>,
  read: (id: string) => Promise<Record<string, unknown>>,
  unread: (code: string) => void,
  timeoutMs = KNOWLEDGE_READ_TIMEOUT_MS,
  clock: () => number = () => Date.now(),
): (id: string) => Promise<TurnKnowledge | undefined> {
  let pausedUntil = 0;
  let told = false;
  return async (id) => {
    const pagesOf = async (): Promise<readonly SourcePage[]> => {
      if (clock() < pausedUntil) {
        // Told once per pause, not on every turn of that minute (S49).
        if (!told) unread('paused');
        told = true;
        return [];
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new KnowledgeUnreadError('timeout')), timeoutMs);
      });
      try {
        const answer = await Promise.race([read(id), timeout]);
        const status = answer !== null && typeof answer === 'object' ? answer.status : undefined;
        if (status !== 'ok') throw new KnowledgeUnreadError(typeof status === 'string' ? status : 'bad_answer');
        return answer.enabled === true ? sanitizePages(answer.pages) : [];
      } catch (err) {
        const code = knowledgeUnreadCode(err);
        if (code === 'timeout') {
          pausedUntil = clock() + PAGES_PAUSE_MS;
          told = false;
        }
        unread(code);
        return [];
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    const [note, pages] = await Promise.all([notes(id), pagesOf()]);
    if (pages.length === 0) return note;
    return { ...(note ?? { items: [], payText: null, payItemId: null, website: null }), pages };
  };
}

const CALL_TALK = /\b(?:call|calls|calling|phone|screening)\b|\u0915\u0949\u0932|\u092b\u093c?\u094b\u0928/i;
const INTERVIEW_TALK = /\b(?:interviews?|google meet|meet link|lexy)\b|\u0907\u0902\u091f\u0930\u0935\u094d\u092f\u0942/i;

/**
 * Fix round (review minor 3): the knowledge sentences that may ground ONE bot's claims. A sentence only about
 * the interview (Lexy's) never grounds Christy's call facts, and one only about the phone call (Christy's)
 * never grounds Lexy's interview facts, even in an item written for both bots. A sentence about both stays.
 */
export function knowledgeFactsFor(text: string, bot: 'christy' | 'lexy'): string {
  if (typeof text !== 'string' || text === '') return '';
  return text
    .split(/\n+|(?<=[.!?\u0964])\s+/)
    .filter((s) => {
      const call = CALL_TALK.test(s);
      const interview = INTERVIEW_TALK.test(s);
      return bot === 'christy' ? !(interview && !call) : !(call && !interview);
    })
    .join('\n');
}

const unreadLogAt = new Map<string, number>();
/**
 * Fix round (review minor 9): between the API deploy and 0238 being applied every turn's read answers
 * `not_deployed`; that log goes at most once a minute per worker. Every other code is logged each time.
 */
export function knowledgeUnreadLogDue(event: string, code: string, nowMs: number): boolean {
  if (code !== 'not_deployed') return true;
  const last = unreadLogAt.get(event);
  if (last !== undefined && nowMs >= last && nowMs - last < 60_000) return false;
  unreadLogAt.set(event, nowMs);
  return true;
}
/** Tests only: forget when the last `not_deployed` log went. */
export function resetKnowledgeUnreadLog(): void {
  unreadLogAt.clear();
}

/** The log code of a failed read. */
export function knowledgeUnreadCode(err: unknown): string {
  return err instanceof KnowledgeUnreadError ? err.code : 'threw';
}
