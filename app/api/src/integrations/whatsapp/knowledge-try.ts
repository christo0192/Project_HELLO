/**
 * whatsapp/knowledge-try.ts: "Try it" on the Bot knowledge page (M057 spec 3.6). A test chat that runs the
 * real prompt assembly, the real filters AND the real worker with the caller's bot, job and draft-or-live
 * items, and shows what the candidate would receive.
 *
 * API fix round (review minor 5, web B2 and M2): the answer is the worker's FINAL messages, in order, as real
 * text: Try it runs the workers' own `runChatTick` / `runLexyChatTick` (no second copy of their logic) on ONE
 * claimed item built from the request, against an in-memory store that only records the settle; the settled
 * codes are then rendered with the sender's own `renderReply` / `lexyReply`. So the no-detail rotation, the
 * "same as last message" swap, the job description cut, the pay and website lines, the Call me now offer,
 * a confirmation's body and buttons and the fallback line are exactly the bots'. The booking link uses a
 * sample address, marked as one. Separately, a trace for the tester: the items the model had, the dropped
 * sentences with plain reasons, why the pay and website lines did or did not go, and the time taken.
 *
 * WRITES NOTHING: it is given only `KnowledgeTryStore` (one read, `tryItems`), for admins one read of the sources (M067), its own DeepSeek runner (never
 * the bots' shared runner and breaker), and it imports nothing that can send or write (no sender, client,
 * lexy-sender; store.ts for types only; the in-memory store below records and returns). It never touches
 * threads, messages, usage counters or the outbox and never calls Meta. Logs only `bot_knowledge_try` with
 * the bot, the outcome and the time taken.
 */
import type { DeepseekRunner } from '../../lib/deepseek.js';
import { createLogger } from '../../lib/logger.js';
import { asksForPay, knowledgeTurnOf, proposeChatReply, type ChatResult } from './chat.js';
import { readAnswerRows, runChatTick } from './chat-worker.js';
import {
  KNOWLEDGE_HEADING_LABELS,
  KNOWLEDGE_READ_TIMEOUT_MS,
  turnKnowledgeFrom,
  type KnowledgeHeading,
  type KnowledgeTrace,
  type TurnKnowledge,
} from './knowledge.js';
import type { KnowledgeTryStore } from './knowledge-store.js';
import { proposeLexyReply, type LexyChatResult } from './lexy-chat.js';
import { runLexyChatTick } from './lexy-chat-worker.js';
import { chatVoiceOf } from './natural-manners.js';
import { renderReply } from './render.js';
import { sanitizePages, type SourcePage } from './source-pages.js';
import type { ChatHistoryItem, ClaimedChat, ClaimedLexyChat, Json, LexyChatHistoryItem, LexyStore, WhatsappStore } from './store.js';
import { LEXY_LINK_LINE_1, bookingDomainLine, chatLanguageOf, lexyReply, noDetailText, payPointerText, tapOfferText, type ChatLanguage } from './texts.js';

export type { KnowledgeTrace } from './knowledge.js';

export type ChristySituation = 'warm_before_call' | 'cold_waiting' | 'cold_said_yes';
export type LexyTryStatus = 'not_booked' | 'booked' | 'interviewed';

export interface KnowledgeTryRequest {
  bot: 'christy' | 'lexy';
  job_mapping_id: string | null;
  use: 'draft' | 'live';
  christy_situation?: ChristySituation;
  tap?: boolean;
  lexy_status?: LexyTryStatus;
  chat: Array<{ from: 'candidate' | 'bot'; text: string }>;
}

export type KnowledgeTryOutcome = 'reply' | 'no_detail' | 'buttons' | 'call_now_offer' | 'booking_link' | 'fallback';

/** One WhatsApp message as the candidate would get it (routes/whatsapp-knowledge-types.ts). */
export interface KnowledgeTryMessage {
  /** 'bot': it holds the model's checked words; 'code': the system wrote all of it (a fixed line). */
  by: 'bot' | 'code';
  /** Exactly what WhatsApp shows (the booking link with a sample address, see `sample`). */
  text: string;
  kind: 'chat' | 'no_detail' | 'fallback' | 'confirm' | 'call_now_offer' | 'booking_link';
  /** Button labels under the message, in order. */
  buttons?: string[];
  /** The text holds a sample value (the booking page address): `note` says so. */
  sample?: true;
  /** A plain line for the tester about this message. */
  note?: string;
  /** Lines the system added at the end of this message. */
  added?: Array<'pay' | 'website'>;
}

export interface KnowledgeTryResponse {
  outcome: KnowledgeTryOutcome;
  messages: KnowledgeTryMessage[];
  items_given: Array<{ id: string; heading: KnowledgeHeading; label: string }>;
  pay_item_id: string | null;
  website_sent: boolean;
  dropped: Array<{ text: string; reason: string; message: string }>;
  would_list_question: boolean;
  ms: number;
  prompt_version: string;
  enabled: boolean;
  /** Fix round: why the Pay text went or did not go, in plain words. */
  pay_reason: string;
  /** Fix round: why the website line went or did not go, in plain words. */
  website_reason: string;
  /** Fix round: why the bot answered with its standard fallback line, in plain words; null otherwise. */
  fallback_reason: string | null;
  /** Quality round: `pay_reason` as a stable code. */
  pay_code: KnowledgeTryPayCode;
  /** Quality round: the candidate's last message is a pay question (whatever the settings). */
  pay_asked: boolean;
  /** M067, admins while Sources is on: the source and section the bot says it used. Empty: none. Absent: no sources were read. */
  answer_from?: Array<{ source: string; section: string }>;
  /** M067: the sources could not be read this time, so the bot answered without them. */
  sources_unread?: true;
}

/**
 * Quality round: why the Pay text went or not, as a code. `sent`; `off` (pay off in Settings); `no_item` (no Pay
 * text for this bot and job); `repeat` (an earlier bot message already had it); `held` (a pay question, but the bot
 * answered with a confirmation or its standard line); `not_asked` (not a pay question).
 */
export type KnowledgeTryPayCode = 'sent' | 'off' | 'no_item' | 'repeat' | 'held' | 'not_asked';

export interface KnowledgeTryDeps {
  /** tryItems ONLY. */
  store: KnowledgeTryStore;
  /** Its own runner, never the bots' shared one (chat.ts getter). */
  runner: Pick<DeepseekRunner, 'runDeepseek'>;
  /** ms, for timing. */
  clock?: () => number;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
  /** WHATSAPP_HANDOFF_CONTACT, as the sender adds it to the fixed no-detail and fallback lines. */
  handoffContact?: string | null;
  /**
   * Quality round (minor 8): a read of the staff-approved answers (0222 `whatsapp_answers_list`, active rows), so
   * the bot gets the approved answers the worker would (and Christy the same system prompt). Absent or a failed
   * read: none (production has none).
   */
  answers?: () => Promise<Json>;
  /** M066: natural chat is on for candidates, so the fallback lines show the words they would get. */
  natural?: boolean;
  /** M066 release C: Hinglish replies are on for candidates too: the fixed lines show the words of this chat's language. */
  hinglish?: boolean;
  /**
   * M067 "Sources", given only for an admin and only while Sources is on for this server (S20, S25): one read of the
   * live sections, or with drafts of a source's waiting version instead. Absent: Try it is as before.
   */
  pages?: (bot: 'christy' | 'lexy', jobMappingId: string | null, drafts: boolean) => Promise<Record<string, unknown>>;
}

/** A dropped sentence's reason, in words a TA reads (keyed by the filter code). */
export const DROPPED_REASON_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  filter_money: 'Money not written under Pay',
  filter_link: 'A web address',
  filter_contact: 'Contact details',
  filter_promise: 'A promise',
  filter_offer: 'An offer to check or pass it on',
  filter_call_fact: 'A fact about the call that is not written anywhere',
  filter_unapproved_fact: 'A fact that is not written anywhere',
  filter_time: 'A time that is not written anywhere',
  filter_call_promise: 'A promise to call',
  filter_caller: 'Says someone else calls',
  filter_screening: 'A screening question',
  filter_human: 'Claims to be a person',
  filter_source: 'Says where the details came from',
  filter_leak: 'Talks about its own rules',
  filter_all_jobs: 'Jobs differ, and only a page for all jobs says it',
  filter_gender: "Assumes the candidate's gender",
  filter_booking_claim: 'Claims a booking it cannot see',
  filter_long: 'Too long',
  filter_done_claim: 'Says something was noted, changed or passed on',
});

export function droppedReasonMessage(code: string): string {
  return DROPPED_REASON_MESSAGES[code] ?? 'Not allowed';
}

/** Why the fallback line went, in words (keyed by the proposal's code). */
export function fallbackReasonMessage(code: string): string {
  if (code === 'model_timeout') return 'The model did not answer in time. On WhatsApp the candidate gets the standard line above.';
  if (/^model_(?:bad_json|bad_action|empty_reply)$/.test(code)) return "The model's answer could not be used. On WhatsApp the candidate gets the standard line above.";
  if (code.startsWith('model_')) return 'The model could not be reached. On WhatsApp the candidate gets the standard line above.';
  return 'The bot could not write an answer this time. On WhatsApp the candidate gets the standard line above.';
}

/** The booking page address Try it shows: a sample, never a real link. */
export const TRY_SAMPLE_BOOK_URL = 'https://booking-link.example/book';
const SAMPLE_NOTE = 'Sample address: on WhatsApp the candidate gets the real booking page link here.';

const SITUATIONS: Readonly<Record<ChristySituation, { lane: 'warm' | 'cold'; state: string; answer: 'yes' | null }>> = Object.freeze({
  warm_before_call: { lane: 'warm', state: 'notice_sent', answer: null },
  cold_waiting: { lane: 'cold', state: 'asked', answer: null },
  cold_said_yes: { lane: 'cold', state: 'yes', answer: 'yes' },
});

/** Placeholder ids of the one in-memory claim (no row anywhere has them). */
const TRY_THREAD = '00000000-0000-4000-8000-000000000001';
const TRY_INVITE = '00000000-0000-4000-8000-000000000002';
/** The claims cut the job description to 4,000 characters (0216, 0222, 0235). */
const CLAIM_JD_MAX = 4_000;

let defaultLogger: ReturnType<typeof createLogger> | null = null;
/** The structured logger takes allowlisted keys only: event as the category, outcome as the type, ms in seconds. */
function defaultLog(event: string, fields: Record<string, string | number | boolean>): void {
  if (defaultLogger === null) defaultLogger = createLogger('bot-knowledge');
  defaultLogger.info('unknown_event', {
    error_category: event,
    ...(typeof fields.outcome === 'string' ? { error_type: fields.outcome } : {}),
    ...(typeof fields.bot === 'string' ? { speaker: fields.bot } : {}),
    ...(typeof fields.ms === 'number' ? { duration_sec: Math.round(fields.ms) / 1000 } : {}),
  });
}

interface Settled {
  kind: string;
  text: string | null;
  action: string | null;
  tap?: true;
  fixed?: boolean;
  fixedCode?: string;
}

/** Which code-written lines a message carries at its end. */
function addedOf(text: string, k: TurnKnowledge | undefined): Array<'pay' | 'website'> {
  const out: Array<'pay' | 'website'> = [];
  if (k?.payText && text.includes(k.payText)) out.push('pay');
  if (k?.website && text.includes(k.website)) out.push('website');
  return out;
}

/** A chat message the worker settled: the model's words, a no-detail line, or words with one after them. */
function chatMessage(text: string, handoff: boolean, language: ChatLanguage, k: TurnKnowledge | undefined): KnowledgeTryMessage {
  const added = addedOf(text, k);
  // Quality round: with the pay and website lines taken out, nothing of the model's is left (pay alone, the line alone).
  let rest = text;
  if (k?.payText) rest = rest.split(k.payText).join('');
  if (k?.website) rest = rest.split('\n').filter((line) => !line.includes(k.website as string) && ![bookingDomainLine('en'), bookingDomainLine('hinglish'), bookingDomainLine('hi')].includes(line)).join('\n');
  const fixedOnly = [0, 1, 2].some((i) => text === noDetailText(i, language)) || text === payPointerText(language)
    || (added.length > 0 && rest.trim() === '');
  return {
    by: fixedOnly ? 'code' : 'bot',
    text,
    kind: handoff ? 'no_detail' : 'chat',
    ...(added.length > 0 ? { added } : {}),
  };
}

function fixedMessage(r: { kind: 'text' | 'list'; body: string } | { kind: 'buttons'; body: string; buttons: ReadonlyArray<{ label: string }> } | null, kind: KnowledgeTryMessage['kind']): KnowledgeTryMessage | null {
  if (r === null) return null;
  return { by: 'code', text: r.body, kind, ...(r.kind === 'buttons' ? { buttons: r.buttons.map((b) => b.label) } : {}) };
}

/** The pay line's story for the tester, as a code (quality round) and in plain words. */
function payCode(answer: Json, k: TurnKnowledge | undefined, mode: ReturnType<typeof knowledgeTurnOf>['payMode'], sent: boolean): KnowledgeTryPayCode {
  if (sent) return 'sent';
  if (answer.pay_allowed !== true) return 'off';
  if (!k?.payText) return 'no_item';
  if (mode === 'sent') return 'repeat';
  if (mode === 'ask') return 'held';
  return 'not_asked';
}
function payReason(code: KnowledgeTryPayCode, use: 'draft' | 'live'): string {
  if (code === 'sent') return 'Sent: the candidate asked about pay, so the system added the Pay text word for word.';
  if (code === 'off') return 'Pay is switched off in Settings, so the bots never send Pay text.';
  if (code === 'no_item') return use === 'draft' ? 'No Pay text applies to this bot and job.' : 'No live Pay text applies to this bot and job.';
  if (code === 'repeat') return 'Not sent again: an earlier message already had the Pay text.';
  if (code === 'held') return 'Not sent: the bot answered with a confirmation or its standard line instead.';
  return "Not sent: the candidate's message is not a question about pay.";
}

function websiteReason(k: TurnKnowledge | undefined, turn: boolean, sent: boolean, previousBot: string | null): string {
  if (!k?.website) return 'No official website is set in Settings.';
  if (sent) return 'Sent: the candidate asked for the website or whether we are genuine.';
  if (previousBot !== null && previousBot.includes(k.website)) return 'Not sent again: the previous message already had the website.';
  if (turn) return 'Not sent: the bot answered with a confirmation instead.';
  return 'Not sent: the candidate did not ask for the website or whether we are genuine.';
}

/**
 * One Try it turn. `not_found`: the job does not exist. `knowledge_unavailable`: the read failed or the
 * SQL is not deployed. Never writes.
 */
export async function runKnowledgeTry(
  req: KnowledgeTryRequest,
  deps: KnowledgeTryDeps,
): Promise<KnowledgeTryResponse | { error: 'not_found' | 'knowledge_unavailable' }> {
  const clock = deps.clock ?? (() => Date.now());
  const log = deps.log ?? defaultLog;
  const handoffContact = deps.handoffContact ?? null;
  const started = clock();
  // M067: side by side, as on WhatsApp; a failed read of the pages is shown and the bot answers without them.
  const [answer, pages] = await Promise.all([
    deps.store.tryItems(req.bot, req.job_mapping_id, req.use === 'draft'),
    typeof deps.pages === 'function'
      ? pagesRead(() => (deps.pages as NonNullable<KnowledgeTryDeps['pages']>)(req.bot, req.job_mapping_id, req.use === 'draft'))
      : Promise.resolve(undefined),
  ]);
  if (answer.status === 'not_found') return { error: 'not_found' };
  if (answer.status !== 'ok') return { error: 'knowledge_unavailable' };
  // Try it ignores the area switch (it needs no extra arm); `enabled` is only shown.
  const notes = turnKnowledgeFrom({ ...answer, enabled: true });
  const knowledge: TurnKnowledge | undefined = pages == null || pages.length === 0
    ? notes
    : { ...(notes ?? { items: [], payText: null, payItemId: null, website: null }), pages };
  const job = answer.job !== null && typeof answer.job === 'object' ? (answer.job as Record<string, unknown>) : {};
  const title = typeof job.title === 'string' ? job.title : '';
  const description = (typeof job.description === 'string' ? job.description : '').slice(0, CLAIM_JD_MAX);
  const latest = [...req.chat].reverse().find((m) => m.from === 'candidate')?.text ?? '';
  const language = chatLanguageOf(latest);
  const lastBotLine = [...req.chat.slice(0, -1)].reverse().find((m) => m.from === 'bot')?.text ?? null;
  const turnFacts = knowledgeTurnOf(knowledge, lastBotLine, latest, req.chat.filter((m) => m.from === 'bot').map((m) => m.text));
  // Quality round (minor 8): the approved answers the worker would read (one read-only call; none on failure).
  let answerRows: ReturnType<typeof readAnswerRows> = null;
  if (typeof deps.answers === 'function') {
    try {
      answerRows = readAnswerRows(await deps.answers());
    } catch {
      answerRows = null;
    }
  }
  const now = new Date().toISOString();
  // M066: the words a fixed line would go in, as the database sets a reply's `voice`; and the marks of a natural claim.
  const natural = deps.natural === true;
  const hinglish = natural && deps.hinglish === true;
  const voice = !natural ? null : hinglish ? chatVoiceOf(req.chat.filter((m) => m.from === 'candidate').map((m) => m.text).reverse()) : 'en';
  const marks = natural ? { natural: true, ...(hinglish ? { hinglish: true } : {}) } : {};

  let trace: KnowledgeTrace | null = null;
  const onTrace = (t: KnowledgeTrace) => { trace = t; };
  const settled: Settled[] = [];
  let fallbackCode: string | null = null;
  const messages: KnowledgeTryMessage[] = [];
  let outcome: KnowledgeTryOutcome = 'fallback';
  let wouldList = false;
  let payFlag = false;

  if (req.bot === 'christy') {
    const situation = SITUATIONS[req.christy_situation ?? 'warm_before_call'];
    const chat: ChatHistoryItem[] = [
      { from: 'christy', kind: 'template', code: situation.lane },
      ...req.chat.map((m): ChatHistoryItem => (m.from === 'bot'
        ? { from: 'christy', kind: 'text', text: m.text }
        : { from: 'candidate', kind: 'text', text: m.text })),
    ];
    const claim: ClaimedChat = {
      thread_id: TRY_THREAD, lane: situation.lane, state: situation.state, claimed_at: now,
      job_title: title, job_description: description, deferrals_left: 1, chat, ...marks,
    };
    // In memory: hands over the one claim and records the settle; nothing is written anywhere.
    const store = {
      chatClaim: async () => ({ status: 'ok', items: [claim] }),
      chatSettle: async (_t: string, _c: string, kind: string, text: string | null, action: string | null) => {
        settled.push({ kind, text, action });
        return { status: 'ok', sent: kind };
      },
      // The worker filters these by bot and job title itself, as on WhatsApp.
      ...(answerRows !== null ? { answersList: async () => ({ status: 'ok', items: answerRows }) } : {}),
      ...(req.tap === true ? {
        tapOfferable: async () => true,
        chatSettleTap: async (_t: string, _c: string, kind: string, text: string | null, action: string | null) => {
          settled.push({ kind, text, action, tap: true });
          return { status: 'ok', tap: true, sent: 'chat_tap' };
        },
      } : {}),
      // N70: the AI line in front of a fixed text, as the database joins them.
      settleLed: async (_t: string, _c: string, _fn: string, args: Record<string, unknown>, lead: string) => {
        settled.push({ kind: String(args.kind), text: lead, action: typeof args.action === 'string' ? args.action : null });
        return { status: 'ok', sent: String(args.kind) };
      },
    } as unknown as WhatsappStore;
    let proposal: ChatResult | null = null;
    await runChatTick({
      store,
      dailyTurns: 1_000,
      tapEnabled: req.tap === true,
      knowledgeFor: async () => knowledge,
      chatDeps: { runner: deps.runner, trace: onTrace },
      propose: async (input, d) => {
        proposal = await proposeChatReply(input, d);
        return proposal;
      },
      clock: () => new Date(now),
      log: (event, fields) => {
        if (event === 'whatsapp_chat_fallback' && typeof fields.code === 'string') fallbackCode = fields.code;
      },
    });
    const p = proposal as ChatResult | null;
    payFlag = p !== null && p.kind === 'reply' && p.pay === true;
    const s = settled[0];
    if (s === undefined) {
      outcome = 'fallback';
    } else if (s.tap === true) {
      outcome = 'call_now_offer';
      messages.push({ by: 'code', text: s.text ?? tapOfferText(language), kind: 'call_now_offer', buttons: renderButtons(renderReply('chat_tap', handoffContact, s.text)) });
    } else if (s.kind === 'reply' && s.text !== null) {
      const handoff = s.action === 'handoff';
      outcome = handoff ? 'no_detail' : 'reply';
      wouldList = handoff;
      messages.push(chatMessage(s.text, handoff, language, knowledge));
    } else if (s.kind === 'handoff') {
      outcome = 'no_detail';
      wouldList = true;
      const m = fixedMessage(renderReply('handoff', handoffContact, null, { voice }), 'no_detail');
      if (m) messages.push(m);
    } else if (s.kind === 'confirm' && s.action !== null && !(s.action === 'yes' && !(situation.lane === 'cold' && situation.answer === null))
      && !(s.action === 'tomorrow' && situation.lane === 'cold' && situation.answer !== 'yes')) {
      outcome = 'buttons';
      const m = fixedMessage(renderReply(`confirm_${s.action}`, handoffContact, s.text, { voice }), 'confirm');
      if (m) messages.push(m);
    } else {
      // A fallback, or a confirmation the thread cannot take (0216 settles it as the fallback).
      outcome = 'fallback';
      const open = situation.lane === 'cold' && situation.answer === null;
      const m = fixedMessage(renderReply(open ? 'fallback_buttons' : 'fallback', handoffContact, s.kind === 'confirm' ? s.text : null, { voice }), 'fallback');
      if (m) messages.push({ ...m, note: fallbackReasonMessage(fallbackCode ?? (p !== null && p.kind === 'fallback' ? p.code : 'internal')) });
    }
  } else {
    const status: LexyTryStatus = req.lexy_status ?? 'not_booked';
    const chat: LexyChatHistoryItem[] = [
      { from: 'lexy', kind: 'template', code: 'lexy_invite' },
      ...req.chat.map((m): LexyChatHistoryItem => (m.from === 'candidate'
        ? { from: 'candidate', kind: 'text', text: m.text }
        // The link message as the worker shows it to the model: that it went, never the address.
        : m.text.startsWith(LEXY_LINK_LINE_1) ? { from: 'lexy', kind: 'reply', code: 'lexy_link' } : { from: 'lexy', kind: 'text', text: m.text })),
    ];
    const claim: ClaimedLexyChat = {
      thread_id: TRY_THREAD, invite_id: TRY_INVITE, claimed_at: now, job_title: title, job_description: description,
      // 0222's claim gives Lexy's answers: bot lexy or both, this job or all jobs.
      invite_status: status, chat, ...marks,
      approved_answers: (answerRows ?? [])
        .filter((r) => (r.bot === 'lexy' || r.bot === 'both') && (r.job_mapping_id === null || r.job_mapping_id === req.job_mapping_id))
        .map((r) => ({ question: r.question, answer: r.answer })),
    };
    const store = {
      chatClaim: async () => ({ status: 'ok', items: [claim] }),
      chatSettle: async (_t: string, _c: string, kind: string, text: string | null, action: string | null, _topic: string | null, _now: string, fixed?: boolean, fixedCode?: string) => {
        settled.push({ kind, text, action, ...(fixed === undefined ? {} : { fixed }), ...(fixedCode === undefined ? {} : { fixedCode }) });
        return { status: 'ok', sent: kind };
      },
      settleLed: async (_t: string, _c: string, _fn: string, args: Record<string, unknown>, lead: string) => {
        settled.push({ kind: String(args.kind), text: lead, action: typeof args.action === 'string' ? args.action : null });
        return { status: 'ok', sent: String(args.kind) };
      },
    } as unknown as LexyStore;
    let proposal: LexyChatResult | null = null;
    await runLexyChatTick({
      store,
      dailyTurns: 1_000,
      knowledgeFor: async () => knowledge,
      chatDeps: { runner: deps.runner, trace: onTrace },
      propose: async (input, d) => {
        proposal = await proposeLexyReply(input, d);
        return proposal;
      },
      clock: () => new Date(now),
      log: (event, fields) => {
        if (event === 'whatsapp_lexy_chat_fallback' && typeof fields.code === 'string') fallbackCode = fields.code;
      },
    });
    const p = proposal as LexyChatResult | null;
    payFlag = p !== null && (p.kind === 'reply' || p.kind === 'send_link') && p.pay === true;
    const s = settled[0];
    // 0222 settle: the model's checked words first, then the code-written line.
    if (s !== undefined && (s.kind === 'reply' || s.kind === 'send_link' || s.kind === 'unknown') && s.text !== null && s.text.trim() !== '') {
      messages.push(chatMessage(s.text, s.kind === 'unknown', language, knowledge));
    }
    if (s === undefined) {
      outcome = 'fallback';
    } else if (s.kind === 'reply') {
      outcome = 'reply';
    } else if (s.kind === 'send_link') {
      outcome = 'booking_link';
      const m = fixedMessage(lexyReply('lexy_link', { bookUrl: TRY_SAMPLE_BOOK_URL }), 'booking_link');
      if (m) messages.push({ ...m, sample: true, note: SAMPLE_NOTE });
    } else if (s.kind === 'unknown') {
      outcome = 'no_detail';
      wouldList = true;
      if (s.fixed !== false) {
        const m = fixedMessage(lexyReply(s.fixedCode ?? 'lexy_unknown'), 'no_detail');
        if (m) messages.push(m);
      }
    } else if (s.kind === 'confirm' && s.action !== null) {
      outcome = 'buttons';
      const m = fixedMessage(renderReply(`lexy_confirm_${s.action}`, null, s.text), 'confirm');
      if (m) messages.push(m);
    } else {
      outcome = 'fallback';
      const m = fixedMessage(renderReply('lexy_fallback', null, null, { voice }), 'fallback');
      if (m) messages.push({ ...m, note: fallbackReasonMessage(fallbackCode ?? (p !== null && p.kind === 'fallback' ? p.code : 'internal')) });
    }
  }

  const ms = Math.max(0, Math.round(clock() - started));
  const t = trace as KnowledgeTrace | null;
  const given = new Set(t?.itemIds ?? []);
  const websiteSent = knowledge?.website != null && messages.some((m) => m.added?.includes('website') === true);
  const paySent = payFlag;
  const code = payCode(answer, knowledge, turnFacts.payMode, paySent);
  log('bot_knowledge_try', { bot: req.bot, outcome, ms });
  return {
    outcome,
    messages,
    items_given: (knowledge?.items ?? []).filter((i) => given.has(i.id)).map((i) => ({ id: i.id, heading: i.heading, label: KNOWLEDGE_HEADING_LABELS[i.heading] })),
    pay_item_id: paySent ? (knowledge?.payItemId ?? null) : null,
    website_sent: websiteSent,
    dropped: (t?.dropped ?? []).map((d) => ({ text: d.text, reason: d.code, message: droppedReasonMessage(d.code) })),
    would_list_question: wouldList,
    ms,
    prompt_version: t?.promptVersion ?? '',
    enabled: answer.enabled === true,
    pay_reason: payReason(code, req.use),
    website_reason: websiteReason(knowledge, turnFacts.websiteTurn, websiteSent, lastBotLine),
    fallback_reason: outcome === 'fallback' ? fallbackReasonMessage(fallbackCode ?? 'internal') : null,
    pay_code: code,
    pay_asked: asksForPay(latest),
    ...(pages === null ? { sources_unread: true as const } : {}),
    // Only for words the bot wrote itself: a fixed line or a confirmation comes from no page.
    ...(pages != null ? { answer_from: messages.some((m) => m.by === 'bot') ? (t?.from ?? []).map((f) => ({ source: f.source, section: f.title })) : [] } : {}),
  };
}

/** The pages of one try, or null when they could not be read within the bots' own time limit. */
async function pagesRead(read: () => Promise<Record<string, unknown>>): Promise<SourcePage[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      read(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), KNOWLEDGE_READ_TIMEOUT_MS); }),
    ]);
    return answer !== null && answer.status === 'ok' ? sanitizePages(answer.pages) : null;
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function renderButtons(r: ReturnType<typeof renderReply>): string[] {
  return r !== null && r.kind === 'buttons' ? r.buttons.map((b) => b.label) : [];
}
