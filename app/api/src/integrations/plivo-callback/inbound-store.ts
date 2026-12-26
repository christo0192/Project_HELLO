/**
 * plivo-callback/inbound-store.ts: the database calls of an inbound call that may reach the bot.
 *
 *   phone_inbound_answer                  who is calling, and may they be put through (writes the attempt)
 *   phone_inbound_set_session             the session of the call
 *   phone_inbound_mark_barrier            the bot is in the room
 *   phone_inbound_mark_bridged            the conversation took place
 *   phone_inbound_bot_lost                its bot was lost: the keys of the recorded message count again
 *   end_phone_inbound_attempt_for_call    the call never reached the bot: put everything back
 *   phone_inbound_orphan_read             what the newest attempt of a room's session is
 *
 * As in stores.ts the caller's number is an argument only, and every failure is one bare code. Every
 * request is also given up after its time, so each promise here settles.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { OrphanRow, UnbridgedReason } from '../livekit-phone-inbound/bridge/room.js';
import type { CallbackGreeting } from './stores.js';

export type InboundRoute =
  | { readonly kind: 'invalid' }
  | { readonly kind: 'recorded'; readonly greeting: CallbackGreeting; readonly fallback: string | null; readonly roomName: string | null }
  | { readonly kind: 'unknown_clips' }
  | {
      readonly kind: 'bot'; readonly replay: boolean; readonly attemptId: string; readonly epoch: number;
      readonly engagementId: string; readonly candidateId: string; readonly roleId: string | null;
      readonly existingSessionId: string | null;
    };

export type EndStatus = 'ended' | 'already_ended' | 'answered' | 'not_found' | 'invalid';

export interface InboundCallStore {
  answer(i: {
    callUuid: string; from: string | null; to: string | null; now: Date; honourHalt: boolean; audience: 'pilot' | 'all';
    allowDigests: readonly string[]; unknownClips: boolean; infoCalls: boolean;
  }): Promise<InboundRoute>;
  setSession(callUuid: string, sessionId: string): Promise<boolean>;
  markBarrier(callUuid: string, now: Date): Promise<boolean>;
  markBridged(callUuid: string): Promise<void>;
  /** True: both keys count from now on. False: the database has no such call. */
  botLost(callUuid: string, now: Date): Promise<boolean>;
  end(callUuid: string, reason: UnbridgedReason, now: Date): Promise<{ readonly status: EndStatus; readonly roomName: string | null }>;
  orphanRead(sessionIds: readonly string[]): Promise<readonly OrphanRow[]>;
}

/** The first question may answer long after the caller got a reply; it is followed this long. */
export const ANSWER_GIVE_UP_MS = 10_000;
const GIVE_UP_MS = 5_000;

const ERROR = 'plivo_callback_store_error';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GREETINGS: readonly string[] = ['open', 'closed', 'limited'];
const END_STATUSES: readonly string[] = ['ended', 'already_ended', 'answered', 'not_found', 'invalid'];

type Row = { readonly [key: string]: unknown };
const asRow = (v: unknown): Row => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error(ERROR);
  return v as Row;
};
const uuid = (v: unknown): string => {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw new Error(ERROR);
  return v;
};
const uuidOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : uuid(v));
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export function createInboundCallStore(client: SupabaseClient): InboundCallStore {
  async function call(fn: string, args: Record<string, unknown>, giveUpMs = GIVE_UP_MS): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const request = client.rpc(fn, args);
      const stop = new AbortController();
      const asked = typeof request.abortSignal === 'function' ? request.abortSignal(stop.signal) : request;
      const answer = await Promise.race([
        asked,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => { resolve(null); stop.abort(); }, giveUpMs);
        }),
      ]) as { data: unknown; error: unknown } | null;
      if (answer === null || typeof answer !== 'object' || answer.error) throw new Error(ERROR);
      return answer.data;
    } catch {
      throw new Error(ERROR);
    } finally {
      clearTimeout(timer);
    }
  }
  const live = (data: unknown): boolean => {
    const { status } = asRow(data);
    if (status !== 'ok' && status !== 'not_live') throw new Error(ERROR);
    return status === 'ok';
  };

  return {
    async answer(i) {
      const row = asRow(await call('phone_inbound_answer', {
        p_call_uuid: i.callUuid,
        p_from: i.from,
        p_to: i.to,
        p_now: i.now.toISOString(),
        p_lease_owner: 'inbound-answer',
        p_honour_halt: i.honourHalt,
        p_audience: i.audience,
        p_allow_digests: [...i.allowDigests],
        p_unknown_clips: i.unknownClips,
        p_info_calls: i.infoCalls,
      }, ANSWER_GIVE_UP_MS));
      if (row.status === 'invalid') return { kind: 'invalid' };
      if (row.status !== 'ok') throw new Error(ERROR);
      if (row.route === 'bot') {
        if (typeof row.epoch !== 'number' || !Number.isSafeInteger(row.epoch)) throw new Error(ERROR);
        return {
          kind: 'bot', replay: row.replay === true, attemptId: uuid(row.attempt_id), epoch: row.epoch,
          engagementId: uuid(row.engagement_id), candidateId: uuid(row.candidate_id), roleId: uuidOrNull(row.role_id),
          existingSessionId: uuidOrNull(row.existing_session_id),
        };
      }
      if (row.route === 'unknown_clips') return { kind: 'unknown_clips' };
      if (row.route !== 'recorded' || !GREETINGS.includes(row.greeting as string)) throw new Error(ERROR);
      return {
        kind: 'recorded', greeting: row.greeting as CallbackGreeting, fallback: textOrNull(row.bot_fallback),
        roomName: textOrNull(row.room_name),
      };
    },
    async setSession(callUuid, sessionId) {
      return live(await call('phone_inbound_set_session', { p_call_uuid: callUuid, p_session_id: sessionId }));
    },
    async markBarrier(callUuid, now) {
      return live(await call('phone_inbound_mark_barrier', { p_call_uuid: callUuid, p_now: now.toISOString() }));
    },
    async markBridged(callUuid) {
      await call('phone_inbound_mark_bridged', { p_call_uuid: callUuid });
    },
    async botLost(callUuid, now) {
      const { status } = asRow(await call('phone_inbound_bot_lost', { p_call_uuid: callUuid, p_now: now.toISOString() }));
      if (status !== 'ok' && status !== 'not_found') throw new Error(ERROR);
      return status === 'ok';
    },
    async end(callUuid, reason, now) {
      const row = asRow(await call('end_phone_inbound_attempt_for_call', {
        p_call_uuid: callUuid, p_reason: reason, p_now: now.toISOString(),
      }));
      if (!END_STATUSES.includes(row.status as string)) throw new Error(ERROR);
      return { status: row.status as EndStatus, roomName: textOrNull(row.room_name) };
    },
    async orphanRead(sessionIds) {
      const rows = await call('phone_inbound_orphan_read', { p_session_ids: [...sessionIds] });
      if (!Array.isArray(rows)) throw new Error(ERROR);
      return rows.map((r) => {
        const row = asRow(r);
        return {
          sessionId: uuid(row.session_id), found: row.found === true, kind: textOrNull(row.kind),
          state: textOrNull(row.state), endedAt: textOrNull(row.ended_at),
        };
      });
    },
  };
}
