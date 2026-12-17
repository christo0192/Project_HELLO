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
import type { ClaimedLexyChat, LexyStore } from './store.js';
import { templateBodyForModelFor } from './texts.js';

export const LEXY_CHAT_CLAIM_LIMIT = 5;
const MEDIA_WORDS = '(sent a voice note, picture or file)';

/** The claim's history as the model reads it, oldest first. */
export function lexyHistoryForModel(item: ClaimedLexyChat): LexyChatMessage[] {
  const out: LexyChatMessage[] = [];
  for (const h of Array.isArray(item.chat) ? item.chat : []) {
    if (h === null || typeof h !== 'object') continue;
    if (h.from === 'candidate') {
      if (h.kind === 'media') out.push({ from: 'candidate', text: MEDIA_WORDS });
      else if (typeof h.text === 'string' && h.text.trim() !== '') out.push({ from: 'candidate', text: h.text });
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
    const r = renderReply(code, null);
    if (r !== null) out.push({ from: 'lexy', text: r.body });
  }
  return out;
}

export function lexyChatInput(item: ClaimedLexyChat): LexyChatInput {
  const answers = Array.isArray(item.approved_answers) ? item.approved_answers : [];
  return {
    job: { title: item.job_title ?? '', description: item.job_description ?? '' },
    inviteStatus: item.invite_status === 'booked' || item.invite_status === 'interviewed' ? item.invite_status : 'not_booked',
    approvedAnswers: answers
      .filter((a) => a !== null && typeof a === 'object' && typeof a.question === 'string' && typeof a.answer === 'string')
      .map((a) => ({ question: a.question, answer: a.answer })),
    chat: lexyHistoryForModel(item),
  };
}

/** The settle arguments for one proposal. */
export function settleArgs(p: LexyChatResult): { kind: string; text: string | null; action: string | null; topic: string | null } {
  switch (p.kind) {
    case 'reply':
      return { kind: 'reply', text: p.text.slice(0, 1000), action: null, topic: null };
    case 'send_link':
      return { kind: 'send_link', text: p.text === null ? null : p.text.slice(0, 1000), action: null, topic: null };
    case 'unknown':
      return { kind: 'unknown', text: p.text ? p.text.slice(0, 1000) : null, action: null, topic: p.topic };
    case 'confirm':
      return { kind: 'confirm', text: null, action: p.action, topic: null };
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
    let proposal: LexyChatResult;
    try {
      proposal = await propose(lexyChatInput(item), deps.chatDeps ?? {});
    } catch {
      proposal = { kind: 'fallback', code: 'propose_threw' };
    }
    if (proposal.kind === 'fallback') deps.log?.('whatsapp_lexy_chat_fallback', { code: proposal.code });
    if (proposal.kind === 'unknown' && proposal.code) deps.log?.('whatsapp_lexy_chat_filtered', { code: proposal.code });
    let a = settleArgs(proposal);
    let settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, a.kind, a.text, a.action, a.topic, clock().toISOString());
    if (settled.status === 'invalid_request' && a.kind !== 'fallback') {
      a = settleArgs({ kind: 'fallback', code: 'settle_refused' });
      settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, a.kind, null, null, null, clock().toISOString());
    }
    const key = settled.status === 'ok' ? String(settled.sent) : `error_${String(settled.status)}`;
    result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
  }
  return result;
}
