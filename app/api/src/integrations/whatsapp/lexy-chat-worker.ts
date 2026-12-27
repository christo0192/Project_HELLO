/**
 * whatsapp/lexy-chat-worker.ts: one pass of Lexy's WhatsApp chat (M052, design 4.2 to 4.4).
 *
 * whatsapp_lexy_chat_claim hands over Lexy threads whose candidate typed something the code lists do
 * not decide, within the turn limits (6 a day and 20 in all per invite, the daily total shared with
 * Christy). For each, the model proposes (lexy-chat.ts, never throws) and the database settles it
 * (whatsapp_lexy_chat_settle), which queues what is sent:
 *   reply      the model's checked words
 *   send_link  the checked words (if any), then the code-written link message `lexy_link`
 *   unknown    the checked words (if any), then the owner's approved "no detail" line, and the
 *              question is listed for staff (topic)
 *   confirm    buttons (Not interested / Stop all messages, each with Keep the invite): only a tap acts
 *   fallback   the fixed fallback
 * The model never writes a link and never changes a state (W9). It never sees a name, number, email or
 * id: our first message goes in with `{name}`, fixed replies by their words.
 *
 * Logs: codes and counts only.
 */
import { proposeLexyReply, type LexyChatDeps, type LexyChatInput, type LexyChatMessage, type LexyChatResult } from './lexy-chat.js';
import { renderReply, templateKeyOf } from './render.js';
import { asksBesides, asksWhatSheIs, saysAiPlainly } from './ai-answer.js';
import { lastBotCode, needsEnding } from './one-answer.js';
import { saysBye } from './small-talk.js';
import { naturalNoDetail, repeatedAnswer, saysNaturalNoDetail } from './natural-manners.js';
import type { ClaimedLexyChat, Json, LexyStore } from './store.js';
import { candidateAsked, repeatsKnowledgeAnswer, repeatsPageAnswer, sentencesOf } from './chat.js';
import { LEXY_REPLY_AI_DISCLOSURE, saidAgain, chatLanguageOf, nextNoDetailIndex, noDetailText, saysNoDetail, templateBodyForModelFor } from './texts.js';
import { knowledgeUnreadCode, knowledgeUnreadLogDue, type TurnKnowledge } from './knowledge.js';

export const LEXY_CHAT_CLAIM_LIMIT = 5;
const MEDIA_WORDS = '(sent a voice note, picture or file)';

/** The claim's history as the model reads it, oldest first. */
export function lexyHistoryForModel(item: ClaimedLexyChat): LexyChatMessage[] {
  const out: LexyChatMessage[] = [];
  for (const h of Array.isArray(item.chat) ? item.chat : []) {
    if (h === null || typeof h !== 'object') continue;
    if (h.from === 'candidate') {
      if (h.kind === 'media') out.push({ from: 'candidate', text: item.natural === true && typeof h.text === 'string' && h.text.trim() !== '' ? h.text : MEDIA_WORDS });
      else if (typeof h.text === 'string' && h.text.trim() !== '') out.push({ from: 'candidate', text: h.text });
      continue;
    }
    // M054 (F7): a TA's reply from HIKU is the team's, never Lexy's own.
    if (h.from === 'team') {
      if (typeof h.text === 'string' && h.text.trim() !== '') out.push({ from: 'team', text: h.text });
      continue;
    }
    if (h.kind === 'template') {
      const key = templateKeyOf(typeof h.code === 'string' ? h.code : 'lexy_invite') ?? 'lexy_invite';
      out.push({ from: 'lexy', text: templateBodyForModelFor(key, item.job_title ?? '') });
      continue;
    }
    if (typeof h.text === 'string' && h.text.trim() !== '') {
      out.push({ from: 'lexy', text: h.text });
      continue;
    }
    const code = typeof h.code === 'string' ? h.code : null;
    if (code === 'lexy_link') {
      // The model sees that the link went out, never the link itself.
      out.push({ from: 'lexy', text: '(sent the booking page link)' });
      continue;
    }
    const r = renderReply(code, null, null, { voice: h.voice ?? null });
    if (r !== null) out.push({ from: 'lexy', text: r.body });
  }
  return out;
}

export function lexyChatInput(item: ClaimedLexyChat, knowledge?: TurnKnowledge): LexyChatInput {
  const answers = Array.isArray(item.approved_answers) ? item.approved_answers : [];
  return {
    job: { title: item.job_title ?? '', description: item.job_description ?? '' },
    inviteStatus: item.invite_status === 'booked' || item.invite_status === 'interviewed' ? item.invite_status : 'not_booked',
    approvedAnswers: answers
      .filter((a) => a !== null && typeof a === 'object' && typeof a.question === 'string' && typeof a.answer === 'string')
      .map((a) => ({ question: a.question, answer: a.answer })),
    chat: lexyHistoryForModel(item),
    // M057: only when knowledge applies; absent, the input is exactly as before.
    ...(knowledge === undefined ? {} : { knowledge }),
    ...(item.natural === true ? { natural: true as const } : {}),
  };
}

/** Lexy's last message before the candidate's newest ones, and the candidate's newest words. */
function around(input: LexyChatInput | undefined): { last: string | null; latest: string | null } {
  const chat = input?.chat ?? [];
  let last: string | null = null;
  for (let i = chat.length - 1; i >= 0; i -= 1) if (chat[i].from === 'lexy') { last = chat[i].text; break; }
  const latest = chat.length > 0 && chat[chat.length - 1].from === 'candidate' ? chat[chat.length - 1].text : null;
  return { last, latest };
}

/** Every message the candidate sent since Lexy's last one (review of #680). */
function trailingCandidate(input: LexyChatInput | undefined): string[] {
  const chat = input?.chat ?? [];
  const out: string[] = [];
  for (let i = chat.length - 1; i >= 0 && chat[i].from === 'candidate'; i -= 1) out.push(chat[i].text);
  return out;
}

const FIXED_CODES = ['lexy_unknown', 'lexy_unknown_2', 'lexy_unknown_3'] as const;

export interface LexySettleArgs {
  kind: string;
  text: string | null;
  action: string | null;
  topic: string | null;
  /** 0222 v7, kind unknown: false = only `text`, no fixed line. */
  fixed?: boolean;
  /** 0222 v7, kind unknown: which fixed line. */
  fixedCode?: string;
  /** N70, kind confirm: the approved AI line, in front of the question. */
  lead?: string;
  /** 0222 v8, kind send_link: the candidate says the link does not open, so a new one goes anyway. */
  newLink?: boolean;
}

/** "The link does not open" in English, Hinglish or Hindi. */
const LINK_BROKEN = /\b(?:link|page|button)\b[^.?!\n]{0,30}\b(?:not|nahi|nhi|doesn'?t|isn'?t|won'?t|didn'?t|can'?t)\s*(?:be\s+)?(?:open|opening|opens|work|working|load|loading|khul|chal)|\b(?:not|nahi|nhi)\s+(?:opening|khul|khulta|chal raha)\b|\u0932\u093f\u0902\u0915[^\u0964?!\n]{0,20}(?:\u0928\u0939\u0940\u0902\s*\u0916\u0941\u0932|\u0915\u093e\u092e\s*\u0928\u0939\u0940\u0902)/i;

/**
 * A no-detail answer that never repeats the previous bot message (simulation round S2) and is in the
 * candidate's language (wave 2): English goes by its code (V1 to V3); Hinglish and Hindi as the matching
 * words, with no fixed line after them. `words` (checked) go first when given.
 */
function noDetail(topic: string, last: string | null, latest: string | null, duplicate: boolean, words: string | null = null, input?: LexyChatInput, hinglish = false): LexySettleArgs {
  const index = nextNoDetailIndex(last, duplicate);
  const language = chatLanguageOf(latest);
  // M066 release C (N48, N105): T14 and T15 on a natural turn.
  const own = input?.natural !== true ? null
    : naturalNoDetail({ last, language, hinglish, canBook: false, job: input.job.description, asked: trailingCandidate(input) });
  if (own !== null) return { kind: 'unknown', text: (words ? `${words} ${own}` : own).slice(0, 1000), action: null, topic, fixed: false };
  if (language === 'en') return { kind: 'unknown', text: words, action: null, topic, fixed: true, fixedCode: FIXED_CODES[index] };
  const line = noDetailText(index, language);
  return { kind: 'unknown', text: (words ? `${words} ${line}` : line).slice(0, 1000), action: null, topic, fixed: false };
}

/**
 * The settle arguments for one proposal. With `input` (simulation round S2, S4): the same text never goes
 * twice in a row; checked words that stand alone go without the fixed line (the question is still listed).
 */
export function settleArgs(p: LexyChatResult, input?: LexyChatInput, hinglish = false): LexySettleArgs {
  const { last, latest } = around(input);
  const none = (topic: string, duplicate: boolean, words: string | null = null) => noDetail(topic, last, latest, duplicate, words, input, hinglish);
  const same = (t: string) => last !== null && t.trim() === last.trim();
  const whatSheIs = (t: string): boolean => asksWhatSheIs(t, input?.natural === true);
  switch (p.kind) {
    case 'reply':
      // M057: a code-written pay or website line asked for again is answered again, never swapped.
      if (same(p.text) && p.pay !== true && p.website !== true) {
        // N70, N94: asked again if she is an AI, she says it again, in the same words. Another question is listed for staff.
        if (trailingCandidate(input).some(whatSheIs) && saysAiPlainly(p.text)) {
          return asksBesides(trailingCandidate(input), candidateAsked, sentencesOf, input?.natural === true) ? { kind: 'unknown', text: p.text.slice(0, 1000), action: null, topic: 'other', fixed: false }
            : { kind: 'reply', text: p.text.slice(0, 1000), action: null, topic: null };
        }
        const known = repeatsKnowledgeAnswer(p.text, input?.knowledge, trailingCandidate(input)) || repeatsPageAnswer(p.text, p.pages, trailingCandidate(input));
        const asked = trailingCandidate(input).some((t) => candidateAsked(t));
        const again = input?.natural === true ? repeatedAnswer(p.text, chatLanguageOf(latest), asked, hinglish) : null;
        // M066 release C (N48): any answer goes again. An old answer may have met a new question: staff get it, as today.
        if (again !== null) return asked && !known ? { kind: 'unknown', text: again, action: null, topic: 'other', fixed: false } : { kind: 'reply', text: again, action: null, topic: null };
        // M057 quality round: with knowledge, one item answering two questions goes again after a short lead.
        if (known) return { kind: 'reply', text: saidAgain(p.text, chatLanguageOf(latest)), action: null, topic: null };
        return none('other', true);
      }
      return { kind: 'reply', text: p.text.slice(0, 1000), action: null, topic: null };
    case 'send_link':
      return {
        kind: 'send_link', text: p.text === null || (same(p.text) && p.pay !== true && p.website !== true) ? null : p.text.slice(0, 1000), action: null, topic: null,
        newLink: latest !== null && LINK_BROKEN.test(latest),
      };
    case 'unknown': {
      const words = p.text ? p.text.slice(0, 1000) : null;
      if (words === null) return none(p.topic, false);
      // N70: an answer to "are you an AI?" is never swapped for a no-detail line, said before or not.
      if (same(words) && !(trailingCandidate(input).some(whatSheIs) && saysAiPlainly(words))) return none(p.topic, true);
      // Simulation 2026-12-22 (problems 9, 10): her words go alone only when they already say she has no detail,
      // or when the candidate asked nothing (a thank-you); otherwise the no-detail line follows, however long
      // the words are (L02: "No Google account is needed..." answered neither question).
      // Review of #680: every message since her last one is read, not only the newest.
      // N92: "are you an AI?" itself is answered by the line, so only another question brings the no-detail line.
      const theirs = trailingCandidate(input);
      if (saysNoDetail(words) || (input?.natural === true && (saysNaturalNoDetail(words) || !needsEnding(words, theirs, candidateAsked, input.job.title))) || !(theirs.some(whatSheIs) ? asksBesides(theirs, candidateAsked, sentencesOf, input?.natural === true) : theirs.some((t) => candidateAsked(t)))) return { kind: 'unknown', text: words, action: null, topic: p.topic, fixed: false };
      return none(p.topic, false, words);
    }
    case 'confirm':
      return { kind: 'confirm', text: null, action: p.action, topic: null, ...(p.ai === true ? { lead: LEXY_REPLY_AI_DISCLOSURE } : {}) };
    default:
      return { kind: 'fallback', text: null, action: null, topic: null };
  }
}

export interface LexyChatTickResult {
  claimed: number;
  outcomes: Record<string, number>;
}

export async function runLexyChatTick(deps: {
  store: LexyStore;
  dailyTurns: number;
  chatDeps?: LexyChatDeps;
  propose?: typeof proposeLexyReply;
  /**
   * M057 Bot knowledge: one read per claimed invite. Absent (env arm "false"): no read. Undefined or a failed
   * read: the turn is exactly today's.
   */
  knowledgeFor?: (inviteId: string) => Promise<TurnKnowledge | undefined>;
  /** Can the booking page link be sent now? The database does not know. Absent: yes, as before. Read on a natural turn only. */
  canSendLink?: () => boolean;
  /** M066: blue ticks and "typing...", as in Christy's worker (only for items marked `natural`). */
  showTyping?: (midSha: string | null) => void;
  clock?: () => Date;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
}): Promise<LexyChatTickResult> {
  const clock = deps.clock ?? (() => new Date());
  const propose = deps.propose ?? proposeLexyReply;
  const result: LexyChatTickResult = { claimed: 0, outcomes: {} };
  const claim = await deps.store.chatClaim(clock().toISOString(), LEXY_CHAT_CLAIM_LIMIT, deps.dailyTurns);
  if (claim.status !== 'ok') {
    if (claim.status !== 'not_deployed') deps.log?.('whatsapp_lexy_chat_claim_error', { code: claim.status });
    return result;
  }
  result.claimed = claim.items.length;
  for (const item of claim.items) {
    let knowledge: TurnKnowledge | undefined;
    if (typeof deps.knowledgeFor === 'function') {
      try {
        knowledge = await deps.knowledgeFor(item.invite_id);
      } catch (err) {
        knowledge = undefined;
        // Fix round (review minor 9): `not_deployed` (before 0238 is applied) at most once a minute.
        const code = knowledgeUnreadCode(err);
        if (knowledgeUnreadLogDue('whatsapp_lexy_chat_knowledge_unread', code, clock().getTime())) deps.log?.('whatsapp_lexy_chat_knowledge_unread', { code });
      }
    }
    // Natural chat: no link can be made now (the booking page is closed), so can_do does not offer it.
    const noLink = item.natural === true && deps.canSendLink !== undefined && !deps.canSendLink();
    const input = { ...lexyChatInput(item, knowledge), ...(noLink ? { noLink: true as const } : {}) };
    if (item.natural === true) deps.showTyping?.(item.mid_sha ?? null);
    let proposal: LexyChatResult;
    try {
      proposal = await propose(input, deps.chatDeps ?? {});
    } catch {
      proposal = { kind: 'fallback', code: 'propose_threw' };
    }
    if (proposal.kind === 'fallback') deps.log?.('whatsapp_lexy_chat_fallback', { code: proposal.code });
    if (proposal.kind === 'unknown' && proposal.code) deps.log?.('whatsapp_lexy_chat_filtered', { code: proposal.code });
    // N117, N129 (D-12): "Not interested" is answered and closed. A thank-you after it is never asked "are you not interested?" again.
    if (proposal.kind === 'confirm' && proposal.action === 'no' && item.natural === true && lastBotCode(item.chat) === 'lexy_not_interested'
      && typeof deps.store.chatFinish === 'function' && trailingCandidate(input).every((t) => sentencesOf(t).every(saysBye))) {
      const done = await deps.store.chatFinish(item.thread_id, item.claimed_at, clock().toISOString());
      const key = done.status === 'ok' ? 'bye_quiet' : done.status === 'superseded' ? 'superseded' : `error_${String(done.status)}`;
      result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
      continue;
    }
    let a = settleArgs(proposal, input, item.hinglish === true);
    // N70: as Christy's `settleLed`. Not deployed: the question goes without the line, as before.
    let settled: Json = { status: 'not_deployed' };
    if (a.lead !== undefined && typeof deps.store.settleLed === 'function') {
      settled = await deps.store.settleLed(item.thread_id, item.claimed_at, 'lexy', { kind: a.kind, text: a.text, action: a.action, topic: a.topic }, a.lead, clock().toISOString());
    }
    if (settled.status === 'not_deployed') {
      settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, a.kind, a.text, a.action, a.topic, clock().toISOString(), a.fixed, a.fixedCode, a.newLink);
    }
    if (settled.status === 'invalid_request' && a.kind !== 'fallback') {
      // N70: a question that no longer fits the thread is not asked; that they asked if she is an AI is answered all the same.
      a = settleArgs(a.lead === undefined ? { kind: 'fallback', code: 'settle_refused' } : { kind: 'reply', text: a.lead });
      settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, a.kind, a.text, null, null, clock().toISOString());
    }
    // M066 (N4): `superseded` sends nothing and is never settled again.
    const key = settled.status === 'ok' ? String(settled.sent) : settled.status === 'superseded' ? 'superseded' : `error_${String(settled.status)}`;
    result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
  }
  return result;
}
