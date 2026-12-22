/**
 * whatsapp/staff-reply-store.ts: the database calls of a TA's WhatsApp reply from HIKU (M054, migration
 * 0231). One service-role RPC each; every rule is in SQL. A failed call answers `{ status: 'db_error' }`
 * (the error text is never passed on: it could hold a value), or `{ status: 'not_deployed' }` when the
 * function does not exist yet (the API is newer than the migration, F9). Never throws, never logs.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingFunction, type Json } from './store.js';

export interface StaffReplySendInput {
  threadId: string;
  actorId: string;
  /** The interviewer scope: the caller's id for an interviewer, null for an admin. */
  ownerId: string | null;
  text: string;
  /** The public booking URL while /book is open, else null. */
  allowedUrl: string | null;
  clientKey: string;
  /** The time of the newest message the panel showed, exactly as the API gave it (microseconds kept). */
  seenUntil: string;
  now: string;
}

export interface StaffReplyStore {
  check(threadId: string, ownerId: string | null, now: string): Promise<Json>;
  send(input: StaffReplySendInput): Promise<Json>;
  handback(threadId: string, actorId: string, ownerId: string | null, now: string): Promise<Json>;
  settings(): Promise<Json>;
  setSwitch(on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
}

function asJson(v: unknown): Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : { status: 'bad_answer' };
}

export function createSupabaseStaffReplyStore(client: SupabaseClient): StaffReplyStore {
  async function call(fn: string, args: Record<string, unknown>): Promise<Json> {
    try {
      const { data, error } = await client.rpc(fn, args);
      if (error) return { status: isMissingFunction(error) ? 'not_deployed' : 'db_error' };
      return asJson(data);
    } catch {
      return { status: 'db_error' };
    }
  }
  return {
    check: (threadId, ownerId, now) =>
      call('whatsapp_staff_reply_check', { p_thread_id: threadId, p_owner_id: ownerId, p_now: now }),
    send: (i) =>
      call('whatsapp_staff_reply', {
        p_thread_id: i.threadId,
        p_actor: i.actorId,
        p_owner_id: i.ownerId,
        p_text: i.text,
        p_allowed_url: i.allowedUrl,
        p_client_key: i.clientKey,
        p_seen_until: i.seenUntil,
        p_now: i.now,
      }),
    handback: (threadId, actorId, ownerId, now) =>
      call('whatsapp_staff_handback', { p_thread_id: threadId, p_actor: actorId, p_owner_id: ownerId, p_now: now }),
    settings: () => call('whatsapp_staff_reply_settings', {}),
    setSwitch: (on, expectedVersion, actorId, now) =>
      call('set_whatsapp_staff_reply_switch', { p_on: on, p_expected_version: expectedVersion, p_actor: actorId, p_now: now }),
  };
}
