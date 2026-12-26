/**
 * plivo-callback/stores.ts — the call-back line's only database seam: three
 * RPCs of migration 0253, called by their exact SQL parameter names.
 *
 *   phone_callback_answer(p_call_uuid, p_from, p_to, p_now)     → jsonb
 *   phone_callback_digits(p_call_uuid, p_digits, p_from, p_now) → jsonb
 *   phone_callback_hangup(p_call_uuid, p_bill_seconds, p_now)   → text
 *
 * The caller's number is an RPC ARGUMENT only: the database hashes it, matches
 * it and stores at most its digest. Nothing here keeps, returns or logs it.
 *
 * ── FAIL CLOSED WITH ONE BARE CODE ────────────────────────────────────
 * Any RPC error, a throw from the client, or an answer of any other shape
 * rejects with `Error('plivo_callback_store_error')` and nothing else (a
 * PostgREST error can quote the statement and its values). The route turns
 * that into the goodbye XML; it never answers 500 (Plivo would re-post a step).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export type CallbackGreeting = 'open' | 'closed' | 'limited';
export type CallbackSay = 'press1' | 'confirm9' | 'optout_done' | 'goodbye';

export interface PlivoCallbackStore {
  answer(i: { callUuid: string; from: string | null; to: string | null; now: Date }):
    Promise<{ greeting: CallbackGreeting; replay: boolean } | null>;      // null = invalid
  digits(i: { callUuid: string; digits: string; from: string | null; now: Date }):
    Promise<{ say: CallbackSay; outcome: string | null } | 'stale'>;
  hangup(i: { callUuid: string; billSeconds: number | null; now: Date }): Promise<void>;
}

/** Every outcome code of `chk_phone_inbound_outcome` (0250, widened by 0257: the bot talked, or the caller left first). */
export const CALLBACK_OUTCOMES = Object.freeze([
  'stamped', 'again', 'in_call', 'closed', 'booked', 'soon', 'out_of_hours', 'tomorrow',
  'unmatched', 'opted_out', 'opt_out_no_candidate', 'opt_out_failed', 'opt_out_cancelled',
  'no_key', 'rate_limited', 'bridged', 'caller_left',
] as const);
export type CallbackOutcome = (typeof CALLBACK_OUTCOMES)[number];

const GREETINGS: ReadonlySet<string> = new Set<CallbackGreeting>(['open', 'closed', 'limited']);
const SAYS: ReadonlySet<string> = new Set<CallbackSay>(['press1', 'confirm9', 'optout_done', 'goodbye']);
const OUTCOMES: ReadonlySet<string> = new Set<string>(CALLBACK_OUTCOMES);

/** True for a code of the closed outcome list. */
export function isCallbackOutcome(value: unknown): value is CallbackOutcome {
  return typeof value === 'string' && OUTCOMES.has(value);
}

const STORE_ERROR = 'plivo_callback_store_error';

type Row = { readonly [key: string]: unknown };

function asRow(value: unknown): Row | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : null;
}

function isoNow(now: Date): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error(STORE_ERROR);
  return now.toISOString();
}

export function createPlivoCallbackStore(client: SupabaseClient): PlivoCallbackStore {
  /** One RPC; every failure collapses to the bare store code. */
  async function call(fn: string, args: Record<string, unknown>): Promise<unknown> {
    let answer: { data: unknown; error: unknown };
    try {
      answer = (await client.rpc(fn, args)) as { data: unknown; error: unknown };
    } catch {
      throw new Error(STORE_ERROR);
    }
    if (answer === null || typeof answer !== 'object' || answer.error) {
      throw new Error(STORE_ERROR);
    }
    return answer.data;
  }

  return {
    async answer(i) {
      const data = await call('phone_callback_answer', {
        p_call_uuid: i.callUuid,
        p_from: i.from,
        p_to: i.to,
        p_now: isoNow(i.now),
      });
      const row = asRow(data);
      if (row === null) throw new Error(STORE_ERROR);
      if (row.status === 'invalid') return null;
      if (row.status !== 'ok') throw new Error(STORE_ERROR);
      const greeting = row.greeting;
      if (typeof greeting !== 'string' || !GREETINGS.has(greeting)) throw new Error(STORE_ERROR);
      if (typeof row.replay !== 'boolean') throw new Error(STORE_ERROR);
      return { greeting: greeting as CallbackGreeting, replay: row.replay };
    },

    async digits(i) {
      const data = await call('phone_callback_digits', {
        p_call_uuid: i.callUuid,
        p_digits: i.digits,
        p_from: i.from,
        p_now: isoNow(i.now),
      });
      const row = asRow(data);
      if (row === null) throw new Error(STORE_ERROR);
      if (row.status === 'stale') return 'stale';
      if (row.status !== 'ok') throw new Error(STORE_ERROR);
      const say = row.say;
      if (typeof say !== 'string' || !SAYS.has(say)) throw new Error(STORE_ERROR);
      // The `outcome` key is part of the answer (JSON null while confirming):
      // a missing key is a contract break, surfaced as a store error.
      if (!Object.prototype.hasOwnProperty.call(row, 'outcome')) throw new Error(STORE_ERROR);
      const outcome = row.outcome;
      if (outcome !== null && typeof outcome !== 'string') throw new Error(STORE_ERROR);
      return { say: say as CallbackSay, outcome };
    },

    async hangup(i) {
      // The answer ('ok' / 'unknown') is ignored: nothing is decided on it.
      await call('phone_callback_hangup', {
        p_call_uuid: i.callUuid,
        p_bill_seconds: i.billSeconds,
        p_now: isoNow(i.now),
      });
    },
  };
}
