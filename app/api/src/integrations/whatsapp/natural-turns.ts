/**
 * whatsapp/natural-turns.ts: one answer per burst, for M066 "Natural chat" (rulings N2 to N4).
 *
 * While WHATSAPP_NATURAL_ENABLED is on, the chat loops claim and settle through 0260's wrappers instead of the
 * functions of the day. With the database switch off those wrappers ARE the functions of the day (0260 S02), so
 * the workers need no second path: this file only swaps the calls. A database without 0260 answers
 * `not_deployed`: then the function of the day is called.
 *
 * `superseded` means this draft must not go: another worker holds the turn, or the candidate wrote again while it
 * was being written. It is never settled in another way (N4). `again` means a message is still waiting: the chat
 * loop is woken after the quiet wait.
 */
import { CALL_ASK_STATE } from './asked-call.js';
import type { ClaimedChat, ClaimedLexyChat, Json, LexyStore, WhatsappStore } from './store.js';

/** A little over 0260's quiet wait of 4 seconds, so the lease has run out when the loop looks. */
export const NATURAL_WAKE_MS = 4_100;

/** Wake the chat loop after the quiet wait. The timer never keeps the process alive; never throws. */
export function wakeChatAfterQuiet(wakeChat: () => void, ms: number = NATURAL_WAKE_MS): void {
  const timer = setTimeout(() => {
    try {
      wakeChat();
    } catch {
      /* a wake never breaks anything */
    }
  }, ms);
  timer.unref?.();
}

const again = (r: Json, onAgain: () => void): Json => {
  if (r.again === true) onAgain();
  return r;
};

/**
 * Christy's turn state after the screening call, or while an open question of ours holds the call (N25, N26): the
 * model never says she will call (design 2.3). After calls that did not reach them she may offer one (0268).
 */
export function naturalChatState(item: Pick<ClaimedChat, 'natural' | 'call' | 'state' | 'ask'>): string {
  if (item.natural !== true) return item.state;
  if (item.call === 'held') return 'call_held';
  if (item.call === 'ended') return item.ask === true ? CALL_ASK_STATE : 'call_ended';
  return item.call === 'done' ? 'call_done' : item.state;
}

export function withNaturalTurns(store: WhatsappStore, onAgain: () => void): WhatsappStore {
  const { naturalClaim, naturalSettle } = store;
  if (typeof naturalClaim !== 'function' || typeof naturalSettle !== 'function') return store;
  const settle = async (
    fn: 'chat' | 'tap' | 'book', threadId: string, claimedAt: string, args: Json, now: string, old: () => Promise<Json>,
  ): Promise<Json> => {
    const r = await naturalSettle(threadId, claimedAt, fn, args, now);
    return r.status === 'not_deployed' ? old() : again(r, onAgain);
  };
  const out: WhatsappStore = {
    ...store,
    chatClaim: async (now, limit, dailyTurns) => {
      const c = await naturalClaim(now, limit, dailyTurns);
      if (c.status === 'not_deployed') return store.chatClaim(now, limit, dailyTurns);
      return { ...c, items: c.items.map((i) => (i.natural === true ? { ...i, state: naturalChatState(i) } : i)) };
    },
    chatSettle: (threadId, claimedAt, kind, text, action, now) =>
      settle('chat', threadId, claimedAt, { kind, text, action }, now, () => store.chatSettle(threadId, claimedAt, kind, text, action, now)),
    chatFinish: (threadId, claimedAt, now) => naturalSettle(threadId, claimedAt, 'finish', {}, now),
    chatSettleAgain: async (threadId, claimedAt, xpp, now, team, when) =>
      again(await naturalSettle(threadId, claimedAt, 'again',
        { xpp, ...(team === true ? { team } : {}), ...(when === undefined ? {} : { when }) }, now), onAgain),
  };
  const { chatSettleTap, chatSettleBook, settleLed } = store;
  if (typeof settleLed === 'function') out.settleLed = async (...a) => again(await settleLed(...a), onAgain);
  if (typeof chatSettleTap === 'function') {
    out.chatSettleTap = (threadId, claimedAt, kind, text, action, now) =>
      settle('tap', threadId, claimedAt, { kind, text, action }, now, () => chatSettleTap(threadId, claimedAt, kind, text, action, now));
  }
  if (typeof chatSettleBook === 'function') {
    out.chatSettleBook = (threadId, claimedAt, kind, arg, xpp, now) =>
      settle('book', threadId, claimedAt, { kind, arg, xpp }, now, () => chatSettleBook(threadId, claimedAt, kind, arg, xpp, now));
  }
  return out;
}

export function withNaturalLexyTurns(store: LexyStore, onAgain: () => void): LexyStore {
  const { naturalClaim, naturalSettle, settleLed } = store;
  if (typeof naturalClaim !== 'function' || typeof naturalSettle !== 'function') return store;
  return {
    ...store,
    chatClaim: async (now, limit, dailyTurns): Promise<{ status: string; items: ClaimedLexyChat[] }> => {
      const c = await naturalClaim(now, limit, dailyTurns);
      return c.status === 'not_deployed' ? store.chatClaim(now, limit, dailyTurns) : c;
    },
    chatFinish: (threadId, claimedAt, now) => naturalSettle(threadId, claimedAt, 'finish', {}, now),
    chatSettle: async (threadId, claimedAt, kind, text, action, topic, now, fixed, fixedCode, newLink) => {
      const args: Json = {
        kind, text, action, topic,
        ...(fixed === undefined ? {} : { fixed }),
        ...(fixedCode === undefined ? {} : { fixed_code: fixedCode }),
        ...(newLink === true ? { new_link: true } : {}),
      };
      const r = await naturalSettle(threadId, claimedAt, 'lexy', args, now);
      return r.status === 'not_deployed'
        ? store.chatSettle(threadId, claimedAt, kind, text, action, topic, now, fixed, fixedCode, newLink)
        : again(r, onAgain);
    },
    ...(typeof settleLed === 'function' ? { settleLed: async (...a: Parameters<typeof settleLed>) => again(await settleLed(...a), onAgain) } : {}),
  };
}
