/**
 * Ask Hiku (M047): pure functions over the cached chat (`hikuConversation` key, design 8.5). The long-poll
 * writes each answer in here with `setQueryData`, and a send adds an optimistic message keyed by its
 * `client_message_id`; nothing here reads the network.
 *
 * The cache holds the page's own shape (`HikuCachedDetail`), made from the API's chat read by
 * `fromDetailResponse`: the running turn's status sits beside the turn, and the confirmation cards' states
 * are a list (`actions`), filled from the read's `pending_action` and from what happens on this page.
 */
import { parseConfirmCard } from './cards';
import type {
  HikuActionInfo,
  HikuActionState,
  HikuConversationDetailResponse,
  HikuConversationSummary,
  HikuEventsResponse,
  HikuMessage,
  HikuStatus,
  HikuTurnInfo,
  HikuTurnState,
  HikuWireEvent,
} from './types';

/** A message as the page holds it: the server's, or one of ours still on its way. */
export type HikuCachedMessage = HikuMessage & {
  /** Present only on an optimistic user message the server has not stored yet. */
  local?: { state: 'sending' | 'failed'; error?: string | null };
};

export interface HikuCachedDetail {
  conversation: HikuConversationSummary;
  messages: HikuCachedMessage[];
  has_more: boolean;
  last_seq: number;
  turn: HikuTurnInfo | null;
  /** The running turn's latest status (one at a time; they overwrite each other). */
  status: HikuStatus | null;
  /** Known states of confirmation cards' actions, by id. */
  actions: HikuActionInfo[];
}

const ACTIVE: ReadonlySet<HikuTurnState> = new Set(['queued', 'running']);

/** True while a turn is queued or running: the only time the client polls (design 3.8). */
export function turnActive(detail: HikuCachedDetail | null | undefined): boolean {
  return Boolean(detail?.turn && ACTIVE.has(detail.turn.state));
}

/** The long-poll cursor: the highest stored seq (optimistic messages have none). */
export function maxSeq(detail: HikuCachedDetail | null | undefined): number {
  let max = detail?.last_seq ?? 0;
  for (const m of detail?.messages ?? []) if (!m.local && m.seq > max) max = m.seq;
  return max;
}

function sortMessages(messages: HikuCachedMessage[]): HikuCachedMessage[] {
  // Stored messages by seq; optimistic ones stay last, in the order they were sent.
  const stored = messages.filter((m) => !m.local).sort((a, b) => a.seq - b.seq);
  const local = messages.filter((m) => m.local);
  return [...stored, ...local];
}

/**
 * Insert or replace a stored message (by id or seq). The client id of the copy it replaces is kept, so the
 * page's React key for our own message never changes (the log does not announce it twice).
 */
export function upsertMessage(messages: HikuCachedMessage[], message: HikuMessage): HikuCachedMessage[] {
  const replaced = messages.find((m) => !m.local && (m.seq === message.seq || m.id === message.id));
  const rest = messages.filter((m) => m.local || (m.seq !== message.seq && m.id !== message.id));
  const keep = replaced?.client_message_id && !message.client_message_id ? { ...message, client_message_id: replaced.client_message_id } : message;
  return sortMessages([...rest, keep]);
}

/** The React key of a message: our client id for the life of the list, else the server id. */
export function messageKey(message: HikuCachedMessage): string {
  return message.client_message_id ?? message.id;
}

function upsertAction(actions: HikuActionInfo[], action: HikuActionInfo): HikuActionInfo[] {
  return [...actions.filter((a) => a.id !== action.id), action];
}

/**
 * The server stores an `already_done` confirm (S8) as `failed`: the page that got the confirm answer keeps
 * its "Already done" over the read's `failed` for the same card. Only this page knows; a reload shows
 * the server's `failed`.
 */
function keepsAlreadyDone(before: HikuActionInfo | undefined, state: HikuActionState): boolean {
  return before?.state === 'already_done' && state === 'failed';
}

/**
 * The API's chat read in the page's shape, keeping our unsent messages, our client ids (stable keys) and
 * the decisions made here. The read's pending card is authoritative: a held "pending" for another card
 * is dropped.
 */
export function fromDetailResponse(fresh: HikuConversationDetailResponse, held?: HikuCachedDetail): HikuCachedDetail {
  const heldMessages = held?.messages ?? [];
  const locals = heldMessages.filter((m) => m.local);
  const ids = new Map(heldMessages.filter((m) => !m.local && m.client_message_id).map((m) => [m.id, m.client_message_id]));
  const messages = fresh.messages.map((m) => (ids.has(m.id) && !m.client_message_id ? { ...m, client_message_id: ids.get(m.id) } : m));
  const pending = fresh.pending_action ? parseConfirmCard(fresh.pending_action) : null;
  const kept = (held?.actions ?? []).filter((a) => a.state !== 'pending' && a.id !== pending?.id);
  let actions: HikuActionInfo[] = pending ? [...kept, { id: pending.id, state: pending.state ?? ('pending' as const), expires_at: pending.expires_at }] : kept;
  // A card message that carries a settled state is the server's word: it replaces what the page held (an
  // `unknown` that has since settled to executed or failed). A server "pending" does not undo a decision
  // this page has already made.
  for (const m of fresh.messages) {
    const card = m.kind === 'card' ? parseConfirmCard(m.card) : null;
    if (!card?.state || card.state === 'pending' || card.id === pending?.id) continue;
    const before = actions.find((x) => x.id === card.id);
    if (before?.state === card.state || keepsAlreadyDone(before, card.state)) continue;
    actions = upsertAction(actions, { id: card.id, state: card.state, expires_at: card.expires_at });
  }
  const { status, ...turn } = fresh.turn ?? { status: null };
  return {
    conversation: fresh.conversation,
    messages: sortMessages([...messages, ...locals]),
    has_more: fresh.has_more,
    last_seq: fresh.last_seq,
    turn: fresh.turn ? (turn as HikuTurnInfo) : null,
    status: fresh.turn && ACTIVE.has(fresh.turn.state) ? (status ?? null) : null,
    actions,
  };
}

/** An empty chat (a chat we just made). */
export function emptyDetail(conversation: HikuConversationSummary): HikuCachedDetail {
  return { conversation, messages: [], has_more: false, last_seq: 0, turn: null, status: null, actions: [] };
}

export interface AppliedEvents {
  detail: HikuCachedDetail;
  /** A `turn_end` arrived. */
  ended: boolean;
  /** A confirmation card arrived: the turn waits for the user, so polling stops. */
  pendingCard: boolean;
}

/** Apply one events answer. Status events overwrite each other (design 3.8). */
export function applyEvents(detail: HikuCachedDetail, events: HikuWireEvent[], response?: Pick<HikuEventsResponse, 'turn' | 'last_seq'>): AppliedEvents {
  let next = detail;
  let ended = false;
  let pendingCard = false;
  for (const event of events) {
    switch (event.type) {
      case 'message': {
        next = { ...next, messages: upsertMessage(next.messages, event.message) };
        const card = event.message.kind === 'card' ? parseConfirmCard(event.message.card) : null;
        if (card) {
          const state = card.state ?? 'pending';
          if (state === 'pending') pendingCard = true;
          const prev = next.actions.find((x) => x.id === card.id);
          if (keepsAlreadyDone(prev, state)) break;
          const message = prev?.state === state ? prev.message : null;
          next = { ...next, actions: upsertAction(next.actions, { id: card.id, state, expires_at: card.expires_at, ...(message ? { message } : {}) }) };
        }
        break;
      }
      case 'status':
        next = { ...next, status: event.status };
        break;
      case 'turn_end':
        // An older turn's end never overwrites a newer turn that is still queued or running.
        if (next.turn && next.turn.id !== event.turn_id && ACTIVE.has(next.turn.state)) break;
        next = { ...next, status: null, turn: { ...(next.turn && next.turn.id === event.turn_id ? next.turn : {}), id: event.turn_id, state: event.state } };
        ended = true;
        break;
      default:
        break;
    }
  }
  if (response?.turn && !ended) {
    const older = next.turn && next.turn.id !== response.turn.id && ACTIVE.has(next.turn.state) && !ACTIVE.has(response.turn.state);
    if (!older) next = { ...next, turn: response.turn, status: ACTIVE.has(response.turn.state) ? next.status : null };
  }
  // The poll stops on a pending card: the turn waits for the user, so no "Thinking…" and no Stop.
  if (pendingCard && !ended && turnActive(next)) {
    next = { ...next, status: null, turn: next.turn ? { ...next.turn, state: 'awaiting_confirmation' } : next.turn };
  }
  if (typeof response?.last_seq === 'number' && response.last_seq > next.last_seq) next = { ...next, last_seq: response.last_seq };
  return { detail: next, ended, pendingCard };
}

/** Add our own message before the server answers (design 8.5: optimistic, keyed by client id). */
export function addOptimistic(detail: HikuCachedDetail, clientMessageId: string, text: string, nowIso: string, card: HikuMessage['card'] = null): HikuCachedDetail {
  const without = detail.messages.filter((m) => !(m.local && m.client_message_id === clientMessageId));
  const message: HikuCachedMessage = {
    id: `local-${clientMessageId}`,
    seq: -1,
    author: 'user',
    kind: 'text',
    body: text,
    card,
    turn_id: null,
    client_message_id: clientMessageId,
    created_at: nowIso,
    local: { state: 'sending' },
  };
  return { ...detail, messages: sortMessages([...without, message]) };
}

/** The server stored our message (id and seq from its answer): it becomes an ordinary message. */
export function resolveOptimistic(detail: HikuCachedDetail, clientMessageId: string, stored: { id: string; seq: number } & Partial<HikuMessage>): HikuCachedDetail {
  const mine = detail.messages.find((m) => m.local && m.client_message_id === clientMessageId);
  const others = detail.messages.filter((m) => m !== mine);
  if (others.some((m) => !m.local && (m.id === stored.id || m.seq === stored.seq))) return { ...detail, messages: others };
  const base: HikuCachedMessage = mine ?? {
    id: stored.id, seq: stored.seq, author: 'user', kind: 'text', body: stored.body ?? null, card: null, turn_id: null, created_at: new Date().toISOString(),
  };
  const { local: _local, ...rest } = base;
  const message: HikuCachedMessage = { ...rest, ...stored, client_message_id: clientMessageId };
  return { ...detail, messages: sortMessages([...others, message]) };
}

/** Calibration slice 1: an answer to choices that was not taken leaves no message (the card says why). */
export function dropOptimistic(detail: HikuCachedDetail, clientMessageId: string): HikuCachedDetail {
  return { ...detail, messages: detail.messages.filter((m) => !(m.local && m.client_message_id === clientMessageId)) };
}

export function failOptimistic(detail: HikuCachedDetail, clientMessageId: string, error: string | null): HikuCachedDetail {
  return {
    ...detail,
    messages: detail.messages.map((m) =>
      m.local && m.client_message_id === clientMessageId ? { ...m, local: { state: 'failed', error } } : m,
    ),
  };
}

/**
 * A new message declines a pending card on the server (design 3.8 step 1, D17); say so on the card at once
 * (the server's notice arrives as a message).
 */
export function declinePendingLocally(detail: HikuCachedDetail, nowIso: string): HikuCachedDetail {
  if (!detail.actions.some((a) => a.state === 'pending')) return detail;
  return {
    ...detail,
    actions: detail.actions.map((a) =>
      a.state === 'pending' ? { ...a, state: 'declined', decided_by: 'new_message', decided_at: nowIso } : a,
    ),
  };
}

/** The known state of a confirmation card's action, by pending action id. */
export function actionFor(detail: HikuCachedDetail | null | undefined, actionId: string): HikuActionInfo | null {
  return detail?.actions.find((a) => a.id === actionId) ?? null;
}
