/**
 * whatsapp/chat-worker.ts: one pass of the WhatsApp chat (M050, behind WHATSAPP_CHAT_ENABLED).
 *
 * whatsapp_chat_claim hands over threads whose candidate typed something the code lists do not
 * decide, within the per-thread and daily turn limits (W19: one chat job per thread, leased). For
 * each, the model proposes (chat.ts, never throws); the database settles it (whatsapp_chat_settle):
 *   reply    the model's words, already checked by chat.ts's filter, sent as a chat message
 *   confirm  buttons asking the candidate to confirm (yes, no, stop or tomorrow, W9): the model never
 *            changes a state, only a tap does
 *   handoff  the fixed handoff text, and the thread is marked for the team
 *   fallback a real failure: the fixed fallback text (buttons again on an open cold question)
 *
 * The model never sees a name: our first message goes in as templateBodyForModel (W18), fixed replies
 * by their text, and the claim carries no name.
 */
import { proposeChatReply, type ChatDeps, type ChatMessage, type ChatProposal } from './chat.js';
import { modelTemplateText, renderReply } from './render.js';
import type { ClaimedChat, WhatsappStore } from './store.js';

export const CHAT_HOURS = Object.freeze({ open: '09:00', close: '21:00' });
export const CHAT_CLAIM_LIMIT = 5;
const MEDIA_WORDS = '(sent a voice note, picture or file)';

/** The state changes the model may propose now; `stop` always (chat.ts adds it too). */
export function allowedFor(lane: 'warm' | 'cold', state: string, deferralsLeft: number): ChatProposal[] {
  const out: ChatProposal[] = ['stop'];
  if (lane === 'cold') {
    if (state === 'asked') out.push('yes', 'no');
    else if (state === 'yes' || state === 'deferred' || state === 'late_yes') {
      out.push('no');
      if (deferralsLeft > 0 && state !== 'late_yes') out.push('tomorrow');
    }
    return out;
  }
  if (state === 'notice_sent' || state === 'notice_failed' || state === 'notice_skipped' || state === 'deferred') {
    out.push('no');
    if (deferralsLeft > 0) out.push('tomorrow');
  }
  return out;
}

export function historyForModel(item: ClaimedChat): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const h of Array.isArray(item.chat) ? item.chat : []) {
    if (h === null || typeof h !== 'object') continue;
    if (h.from === 'candidate') {
      if (h.kind === 'media') out.push({ from: 'candidate', text: MEDIA_WORDS });
      else if (typeof h.text === 'string' && h.text.trim() !== '') out.push({ from: 'candidate', text: h.text });
      continue;
    }
    if (h.kind === 'template') {
      out.push({ from: 'christy', text: modelTemplateText(item.lane, item.job_title) });
    } else if (h.kind === 'reply') {
      const r = renderReply(typeof h.code === 'string' ? h.code : null, null);
      if (r !== null) out.push({ from: 'christy', text: r.body });
    } else if (typeof h.text === 'string' && h.text.trim() !== '') {
      out.push({ from: 'christy', text: h.text });
    }
  }
  return out;
}

export interface ChatTickResult {
  claimed: number;
  outcomes: Record<string, number>;
}

export async function runChatTick(deps: {
  store: WhatsappStore;
  dailyTurns: number;
  chatDeps?: ChatDeps;
  propose?: typeof proposeChatReply;
  clock?: () => Date;
  log?: (event: string, fields: Record<string, string | number | boolean>) => void;
}): Promise<ChatTickResult> {
  const clock = deps.clock ?? (() => new Date());
  const propose = deps.propose ?? proposeChatReply;
  const result: ChatTickResult = { claimed: 0, outcomes: {} };
  const claim = await deps.store.chatClaim(clock().toISOString(), CHAT_CLAIM_LIMIT, deps.dailyTurns);
  if (claim.status !== 'ok') {
    deps.log?.('whatsapp_chat_claim_error', { code: claim.status });
    return result;
  }
  result.claimed = claim.items.length;
  for (const item of claim.items) {
    const proposal = await propose(
      {
        job: { title: item.job_title ?? '', description: item.job_description ?? '' },
        lane: item.lane,
        state: item.state,
        allowed: allowedFor(item.lane, item.state, Number(item.deferrals_left) || 0),
        hours: CHAT_HOURS,
        chat: historyForModel(item),
      },
      deps.chatDeps ?? {},
    );
    let kind: string = proposal.kind;
    let text: string | null = null;
    let action: string | null = null;
    if (proposal.kind === 'reply') text = proposal.text.slice(0, 1000);
    if (proposal.kind === 'confirm') action = proposal.action;
    if (proposal.kind === 'fallback') deps.log?.('whatsapp_chat_fallback', { code: proposal.code });
    if (proposal.kind === 'handoff' && proposal.code) deps.log?.('whatsapp_chat_filtered', { code: proposal.code });
    let settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, kind, text, action, clock().toISOString());
    if (settled.status === 'invalid_request' && kind !== 'fallback') {
      kind = 'fallback';
      settled = await deps.store.chatSettle(item.thread_id, item.claimed_at, kind, null, null, clock().toISOString());
    }
    const key = settled.status === 'ok' ? String(settled.sent) : `error_${String(settled.status)}`;
    result.outcomes[key] = (result.outcomes[key] ?? 0) + 1;
  }
  return result;
}
