/**
 * whatsapp/store.ts: the database calls of the WhatsApp sender, webhook and panel (M050, migration 0216).
 * Every call is one service-role RPC; every decision is in SQL. A failed call answers
 * `{ status: 'db_error' }` (the error text is never passed on: it could hold a value), or
 * `{ status: 'not_deployed' }` when the function does not exist yet (the API is newer than the
 * migration, F9).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export type Json = Record<string, unknown>;

export interface ClaimedMessage {
  message_id: string;
  thread_id: string;
  purpose: 'warm_notice' | 'cold_question' | 'reply';
  lane: 'warm' | 'cold';
  reply_code: string | null;
  phone_e164: string | null;
  name: string | null;
  job_title: string | null;
  text: string | null;
}

export interface ChatHistoryItem {
  from: 'christy' | 'candidate';
  kind: string;
  text?: string | null;
  code?: string | null;
}

export interface ClaimedChat {
  thread_id: string;
  lane: 'warm' | 'cold';
  state: string;
  claimed_at: string;
  job_title: string | null;
  job_description: string | null;
  deferrals_left: number;
  chat: ChatHistoryItem[];
}

export interface InboundItem {
  mid_sha: string;
  from_sha: string;
  context_sha?: string;
  thread_hint?: string;
  kind: 'button' | 'text' | 'media' | 'reaction' | 'other';
  choice?: string;
  class?: string;
  text?: string;
  label?: string;
  at: string;
}

export interface StatusItem {
  id_sha: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  code?: string;
  kind?: string;
}

/** What the dialler would dial, read per tick (F8, F12). */
export interface PlanScope {
  /** The API's due read holds phone-parsing rows (Ashby phone parsing switched off). */
  excludePhoneParsing: boolean;
  /** Under the allowlist dial scope: the sha256 digests the dialler may call; null = pipeline scope. */
  dialAllowlist: readonly string[] | null;
}

export interface WhatsappStore {
  heartbeat(now: string): Promise<Json>;
  plan(now: string, dailyCap: number, inFlightMax: number, limit: number, scope: PlanScope): Promise<Json>;
  claim(now: string, limit: number): Promise<{ status: string; items: ClaimedMessage[] }>;
  settle(id: string, outcome: 'sent' | 'failed' | 'unknown', providerSha: string | null, failureCode: string | null, failureKind: string | null, now: string): Promise<Json>;
  applyStatuses(items: StatusItem[], now: string): Promise<Json>;
  recordInbound(items: InboundItem[], chatEnabled: boolean, now: string): Promise<Json>;
  chatClaim(now: string, limit: number, dailyTurns: number): Promise<{ status: string; items: ClaimedChat[] }>;
  chatSettle(threadId: string, claimedAt: string, kind: string, text: string | null, action: string | null, now: string): Promise<Json>;
  reconcile(now: string, limit: number): Promise<Json>;
  overview(now: string): Promise<Json>;
  setSwitch(sw: string, on: boolean, expectedVersion: number, actorId: string, now: string): Promise<Json>;
  candidateView(candidateId: string): Promise<Json | null>;
}

/** PostgREST / Postgres: the function is not in the schema cache, or does not exist. */
export function isMissingFunction(error: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (error === null || error === undefined) return false;
  if (error.code === 'PGRST202' || error.code === '42883') return true;
  const m = typeof error.message === 'string' ? error.message : '';
  return /Could not find the function|function .* does not exist/i.test(m);
}

function asJson(v: unknown): Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : { status: 'bad_answer' };
}

export function createSupabaseWhatsappStore(client: SupabaseClient): WhatsappStore {
  async function call(fn: string, args: Record<string, unknown>): Promise<Json> {
    try {
      const { data, error } = await client.rpc(fn, args);
      if (error) return { status: isMissingFunction(error) ? 'not_deployed' : 'db_error' };
      return asJson(data);
    } catch {
      return { status: 'db_error' };
    }
  }
  const items = <T>(j: Json): T[] => (Array.isArray(j.items) ? (j.items as T[]) : []);
  return {
    heartbeat: (now) => call('whatsapp_heartbeat', { p_now: now }),
    plan: (now, dailyCap, inFlightMax, limit, scope) =>
      call('whatsapp_plan', {
        p_now: now,
        p_daily_cap: dailyCap,
        p_in_flight_max: inFlightMax,
        p_limit: limit,
        p_exclude_phone_parsing: scope.excludePhoneParsing,
        p_dial_allowlist: scope.dialAllowlist === null ? null : [...scope.dialAllowlist],
      }),
    async claim(now, limit) {
      const j = await call('whatsapp_claim', { p_now: now, p_limit: limit });
      return { status: String(j.status), items: items<ClaimedMessage>(j) };
    },
    settle: (id, outcome, providerSha, failureCode, failureKind, now) =>
      call('whatsapp_settle', {
        p_message_id: id,
        p_outcome: outcome,
        p_provider_sha256: providerSha,
        p_failure_code: failureCode,
        p_failure_kind: failureKind,
        p_now: now,
      }),
    applyStatuses: (list, now) => call('whatsapp_apply_statuses', { p_items: list, p_now: now }),
    recordInbound: (list, chatEnabled, now) =>
      call('whatsapp_record_inbound', { p_items: list, p_chat_enabled: chatEnabled, p_now: now }),
    async chatClaim(now, limit, dailyTurns) {
      const j = await call('whatsapp_chat_claim', { p_now: now, p_limit: limit, p_daily_turns: dailyTurns });
      return { status: String(j.status), items: items<ClaimedChat>(j) };
    },
    chatSettle: (threadId, claimedAt, kind, text, action, now) =>
      call('whatsapp_chat_settle', {
        p_thread_id: threadId,
        p_claimed_at: claimedAt,
        p_kind: kind,
        p_text: text,
        p_action: action,
        p_now: now,
      }),
    reconcile: (now, limit) => call('whatsapp_reconcile', { p_now: now, p_limit: limit }),
    overview: (now) => call('whatsapp_overview', { p_now: now }),
    setSwitch: (sw, on, expectedVersion, actorId, now) =>
      call('set_whatsapp_switch', {
        p_switch: sw,
        p_on: on,
        p_expected_version: expectedVersion,
        p_actor_id: actorId,
        p_now: now,
      }),
    async candidateView(candidateId) {
      const j = await call('whatsapp_candidate_view', { p_candidate_id: candidateId });
      // Not deployed yet (F9): nothing to show, not an error.
      if (j.status === 'not_deployed') return { first_name: null, threads: [] };
      return j.status === 'db_error' || j.status === 'bad_answer' ? null : j;
    },
  };
}
