/**
 * whatsapp/knowledge-try.ts: "Try it" on the Bot knowledge page (M057 spec 3.6). A test chat that runs the
 * real prompt assembly and the real filters with the caller's bot, job and draft-or-live items.
 *
 * WRITES NOTHING: it is given only `KnowledgeTryStore` (one read, `tryItems`), its own DeepSeek runner (never
 * the bots' shared runner and breaker), and it imports nothing that can send or write (no sender, client,
 * lexy-sender; store.ts for types only). It never touches threads, messages, usage counters or the outbox
 * and never calls Meta. Logs only `bot_knowledge_try` with the bot, the outcome and the time taken.
 */
import type { DeepseekRunner } from '../../lib/deepseek.js';
import { createLogger } from '../../lib/logger.js';
import { proposeChatReply, type ChatMessage, type ChatResult } from './chat.js';
import { allowedFor, CHAT_HOURS } from './chat-worker.js';
import {
  KNOWLEDGE_HEADING_LABELS,
  turnKnowledgeFrom,
  type KnowledgeHeading,
  type KnowledgeTrace,
  type TurnKnowledge,
} from './knowledge.js';
import type { KnowledgeTryStore } from './knowledge-store.js';
import { proposeLexyReply, type LexyChatMessage, type LexyChatResult } from './lexy-chat.js';
import { modelTemplateText } from './render.js';
import { chatLanguageOf, noDetailText, tapOfferText, templateBodyForModelFor, websiteLine } from './texts.js';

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

export interface KnowledgeTryResponse {
  outcome: KnowledgeTryOutcome;
  messages: Array<{ by: 'bot' | 'code'; text: string }>;
  items_given: Array<{ id: string; heading: KnowledgeHeading; label: string }>;
  pay_item_id: string | null;
  website_sent: boolean;
  dropped: Array<{ text: string; reason: string; message: string }>;
  would_list_question: boolean;
  ms: number;
  prompt_version: string;
  enabled: boolean;
}

export interface KnowledgeTryDeps {
  /** tryItems ONLY. */
  store: KnowledgeTryStore;
  /** Its own runner, never the bots' shared one (chat.ts getter). */
  runner: Pick<DeepseekRunner, 'runDeepseek'>;
  /** ms, for timing. */
  clock?: () => number;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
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
  filter_gender: "Assumes the candidate's gender",
  filter_booking_claim: 'Claims a booking it cannot see',
  filter_long: 'Too long',
});

export function droppedReasonMessage(code: string): string {
  return DROPPED_REASON_MESSAGES[code] ?? 'Not allowed';
}

const SITUATIONS: Readonly<Record<ChristySituation, { lane: 'warm' | 'cold'; state: string }>> = Object.freeze({
  warm_before_call: { lane: 'warm', state: 'notice_sent' },
  cold_waiting: { lane: 'cold', state: 'asked' },
  cold_said_yes: { lane: 'cold', state: 'yes' },
});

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

/** The code-written pay and website lines taken off the end of a reply, so each shows as its own message. */
function splitLines(text: string, k: TurnKnowledge | undefined, latest: string, pay: boolean, website: boolean): {
  words: string; lines: string[];
} {
  let rest = text;
  const lines: string[] = [];
  if (website && k?.website) {
    const line = websiteLine(chatLanguageOf(latest), k.website);
    if (rest.endsWith(line)) {
      lines.unshift(line);
      rest = rest.slice(0, rest.length - line.length).replace(/\n$/, '');
    }
  }
  if (pay && k?.payText) {
    if (rest.endsWith(k.payText)) {
      lines.unshift(k.payText);
      rest = rest.slice(0, rest.length - k.payText.length);
    }
  }
  return { words: rest.trim(), lines };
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
  const started = clock();
  const answer = await deps.store.tryItems(req.bot, req.job_mapping_id, req.use === 'draft');
  if (answer.status === 'not_found') return { error: 'not_found' };
  if (answer.status !== 'ok') return { error: 'knowledge_unavailable' };
  // Try it ignores the area switch (it needs no extra arm); `enabled` is only shown.
  const knowledge = turnKnowledgeFrom({ ...answer, enabled: true });
  const job = answer.job !== null && typeof answer.job === 'object' ? (answer.job as Record<string, unknown>) : {};
  const title = typeof job.title === 'string' ? job.title : '';
  const description = typeof job.description === 'string' ? job.description : '';
  const latest = [...req.chat].reverse().find((m) => m.from === 'candidate')?.text ?? '';

  let trace: KnowledgeTrace | null = null;
  const onTrace = (t: KnowledgeTrace) => { trace = t; };
  const messages: KnowledgeTryResponse['messages'] = [];
  let outcome: KnowledgeTryOutcome = 'fallback';
  let wouldList = false;
  let pay = false;
  let website = false;

  if (req.bot === 'christy') {
    const situation = SITUATIONS[req.christy_situation ?? 'warm_before_call'];
    const chat: ChatMessage[] = [
      { from: 'christy', text: modelTemplateText(situation.lane, title) },
      ...req.chat.map((m): ChatMessage => ({ from: m.from === 'bot' ? 'christy' : 'candidate', text: m.text })),
    ];
    const result: ChatResult = await proposeChatReply({
      job: { title, description },
      lane: situation.lane,
      state: situation.state,
      allowed: allowedFor(situation.lane, situation.state, 1),
      hours: CHAT_HOURS,
      chat,
      ...(req.tap === true ? { tap: true } : {}),
      ...(knowledge === undefined ? {} : { knowledge }),
    }, { runner: deps.runner, trace: onTrace });
    const language = chatLanguageOf(latest);
    switch (result.kind) {
      case 'reply': {
        outcome = 'reply';
        pay = result.pay === true;
        website = result.website === true;
        const { words, lines } = splitLines(result.text, knowledge, latest, pay, website);
        if (words !== '') messages.push({ by: 'bot', text: words });
        for (const line of lines) messages.push({ by: 'code', text: line });
        break;
      }
      case 'handoff':
        outcome = 'no_detail';
        if (result.text) messages.push({ by: 'bot', text: result.text });
        messages.push({ by: 'code', text: noDetailText(0, language) });
        wouldList = true;
        break;
      case 'confirm':
        outcome = 'buttons';
        messages.push({ by: 'code', text: `(buttons to confirm: ${result.action})` });
        break;
      case 'offer_now':
        outcome = 'call_now_offer';
        messages.push({ by: 'code', text: tapOfferText(language) });
        break;
      default:
        outcome = 'fallback';
        messages.push({ by: 'code', text: `(the fallback line: ${result.code})` });
    }
  } else {
    const status: LexyTryStatus = req.lexy_status ?? 'not_booked';
    const chat: LexyChatMessage[] = [
      { from: 'lexy', text: templateBodyForModelFor('lexy_invite', title) },
      ...req.chat.map((m): LexyChatMessage => ({ from: m.from === 'bot' ? 'lexy' : 'candidate', text: m.text })),
    ];
    const result: LexyChatResult = await proposeLexyReply({
      job: { title, description },
      inviteStatus: status,
      approvedAnswers: [],
      chat,
      ...(knowledge === undefined ? {} : { knowledge }),
    }, { runner: deps.runner, trace: onTrace });
    const language = chatLanguageOf(latest);
    switch (result.kind) {
      case 'reply':
      case 'send_link': {
        outcome = result.kind === 'reply' ? 'reply' : 'booking_link';
        pay = result.pay === true;
        website = result.website === true;
        const { words, lines } = result.text === null ? { words: '', lines: [] as string[] } : splitLines(result.text, knowledge, latest, pay, website);
        if (words !== '') messages.push({ by: 'bot', text: words });
        for (const line of lines) messages.push({ by: 'code', text: line });
        if (result.kind === 'send_link') messages.push({ by: 'code', text: '(the booking link goes here)' });
        break;
      }
      case 'unknown':
        outcome = 'no_detail';
        if (result.text) messages.push({ by: 'bot', text: result.text });
        messages.push({ by: 'code', text: noDetailText(0, language) });
        wouldList = true;
        break;
      case 'confirm':
        outcome = 'buttons';
        messages.push({ by: 'code', text: `(buttons to confirm: ${result.action})` });
        break;
      default:
        outcome = 'fallback';
        messages.push({ by: 'code', text: `(the fallback line: ${result.code})` });
    }
  }

  const ms = Math.max(0, Math.round(clock() - started));
  const t = trace as KnowledgeTrace | null;
  const given = new Set(t?.itemIds ?? []);
  log('bot_knowledge_try', { bot: req.bot, outcome, ms });
  return {
    outcome,
    messages,
    items_given: (knowledge?.items ?? []).filter((i) => given.has(i.id)).map((i) => ({ id: i.id, heading: i.heading, label: KNOWLEDGE_HEADING_LABELS[i.heading] })),
    pay_item_id: pay ? (knowledge?.payItemId ?? null) : null,
    website_sent: website,
    dropped: (t?.dropped ?? []).map((d) => ({ text: d.text, reason: d.code, message: droppedReasonMessage(d.code) })),
    would_list_question: wouldList,
    ms,
    prompt_version: t?.promptVersion ?? '',
    enabled: answer.enabled === true,
  };
}
