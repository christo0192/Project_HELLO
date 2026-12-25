/**
 * lib/phone-runtime/due-read.ts — the two read-only RPCs of migration 0186
 * (M045 S5a) the due pass can use instead of today's reads, each behind its
 * own switch (`loadPhoneDueModes` in `config.ts`; both default to today).
 *
 *   * `phone_due_gate`: the halt switch exactly as `phone_backlog` reports it,
 *     plus the one active test gate, in one single-row read. Replaces the
 *     pass's `phone_test_gates` read and its whole-table `phone_backlog`
 *     counts under `PHONE_DUE_GATE_MODE=gate`.
 *   * `list_phone_due`: the due rows that can dial now, in the reader's order
 *     and shape. Replaces `listDueEngagements` under
 *     `PHONE_DUE_READ_MODE=dialable`.
 *
 * ── WHY A FILE OF ITS OWN ─────────────────────────────────────────────
 * `read.ts` is the table-read seam and is pinned to call no RPC
 * (`phone-runtime-structural.test.ts`, section 10). These two are RPCs, but
 * both are STABLE, write nothing and return no number: the database reads
 * the number only to check it, inside SQL. So they live beside the seam
 * rather than in it, and the rule that pins `read.ts` stays true.
 *
 * ── FAIL CLOSED, EXACTLY AS TODAY ─────────────────────────────────────
 * Every error is a bare stable code. A gate answer that cannot be read as
 * the shape below THROWS, and the due pass turns any throw from the gate into
 * `halted`, the same inversion it applies to an unreadable backlog today. A
 * read that fails throws too, as `listDueEngagements` does.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { projectDueRows, type DuePhoneEngagement, type PhoneTestGate } from './read.js';

/** What the due pass needs from the halt switch, and the active test gate. */
export interface PhoneDueGateAnswer {
  readonly controlPresent: boolean;
  readonly halted: boolean;
  readonly haltReason: string | null;
  readonly testGate: PhoneTestGate | null;
}

/** The input of the dialable read: the reader's `listDueEngagements` input. */
export interface PhoneDialableDueInput {
  readonly nowIso: string;
  readonly limit: number;
  readonly reconnectBackoffSeconds: number;
  readonly onlyEngagementId?: string;
  readonly excludePhoneParsing?: boolean;
}

export interface PhoneDueRpcReader {
  dueGate(input: { now: Date }): Promise<PhoneDueGateAnswer>;
  listDialableDue(input: PhoneDialableDueInput): Promise<readonly DuePhoneEngagement[]>;
  /**
   * Call now (0214): `list_phone_call_now_due`, at most 5 eligible rows with an
   * honoured stamp that the due read would offer, first requested first. The
   * due pass calls it only while the call-now switch is on. Optional so a
   * reader without it (an older test double) gives the pass no urgent read.
   */
  listCallNowDue?(input: PhoneDialableDueInput): Promise<readonly DuePhoneEngagement[]>;
  /**
   * WhatsApp tap to call (0230): `list_phone_wa_tap_due`, at most 5 eligible
   * rows whose WhatsApp "Call me now" tap is honoured, first tapped first. The
   * same arguments and the same cap as `listCallNowDue`. The runtime joins it
   * to the Call now read (`urgent-read.ts`) only while the tap switch is on.
   * Optional for the same reason.
   */
  listWaTapDue?(input: PhoneDialableDueInput): Promise<readonly DuePhoneEngagement[]>;
  /**
   * M063 WhatsApp-booked calls (0246): `list_phone_wa_book_due`, at most 5
   * `scheduled` rows whose `candidate_whatsapp` appointment has started and not
   * ended, earliest slot first. The same arguments and cap as `listWaTapDue`.
   * The runtime joins it to the urgent read only while WHATSAPP_BOOK_ENABLED is
   * on. Optional for the same reason.
   */
  listWaBookDue?(input: PhoneDialableDueInput): Promise<readonly DuePhoneEngagement[]>;
  /**
   * M064 call-back line (0253): `list_phone_callback_due`, at most 5 eligible
   * rows whose call-back press (key 1 on our number) is honoured, first pressed
   * first. The same arguments and cap as `listWaBookDue`. The runtime joins it
   * to the urgent read only while PLIVO_CALLBACK_ENABLED is on. Optional for
   * the same reason.
   */
  listCallbackDue?(input: PhoneDialableDueInput): Promise<readonly DuePhoneEngagement[]>;
  /**
   * `phone_due_stuck_sessions`: due engagements bound to a session that can
   * never resume, which the dialable read drops. A count only.
   */
  stuckSessions(): Promise<number>;
}

/** The same hard ceiling the table reader applies (`PHONE_RUNTIME_MAX_ROWS`). */
const DUE_READ_MAX_ROWS = 200;
/** Call now (0214) and the WhatsApp tap (0230): the urgent reads' own ceiling, the SQL's and the due pass's. */
const CALL_NOW_READ_MAX_ROWS = 5;

interface Row {
  readonly [key: string]: unknown;
}

function asRow(value: unknown): Row | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : null;
}

function text(row: Row, key: string): string | null {
  const v = row[key];
  return typeof v === 'string' && v !== '' ? v : null;
}

/** An ISO-8601 UTC instant, as the reader validates it before a filter. */
function isoInstant(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(value)) {
    throw new Error('phone_runtime_bad_now');
  }
  return value;
}

/**
 * Read a `phone_due_gate` answer. Throws on anything but the exact shape: an
 * answer we cannot read is never "not halted".
 *
 * `controlPresent` defaults to false and `halted` to true, the same defaults
 * the backlog parser in `phone-screening/stores.ts` applies, so a missing
 * field reads as the switch being unreadable.
 */
export function parsePhoneDueGate(data: unknown): PhoneDueGateAnswer {
  const row = asRow(data);
  if (row === null || row.status !== 'ok') throw new Error('phone_runtime_due_gate_error');
  const admission = asRow(row.admission);
  if (admission === null) throw new Error('phone_runtime_due_gate_error');
  const controlPresent = admission.control_present === true;
  const halted = admission.halted === false ? false : true;
  const haltReason = text(admission, 'halt_reason');

  let testGate: PhoneTestGate | null = null;
  if (row.test_gate !== null && row.test_gate !== undefined) {
    const gate = asRow(row.test_gate);
    const id = gate === null ? null : text(gate, 'id');
    const candidateId = gate === null ? null : text(gate, 'candidate_id');
    const engagementId = gate === null ? null : text(gate, 'engagement_id');
    const expiresAt = gate === null ? null : text(gate, 'expires_at');
    // A gate row we cannot read in full is the reader's error too: halted.
    if (id === null || candidateId === null || engagementId === null || expiresAt === null) {
      throw new Error('phone_runtime_due_gate_error');
    }
    testGate = { id, candidateId, engagementId, expiresAt };
  }
  return { controlPresent, halted, haltReason, testGate };
}

export function createPhoneDueRpcReader(client: SupabaseClient): PhoneDueRpcReader {
  return {
    async dueGate(input): Promise<PhoneDueGateAnswer> {
      const { data, error } = await client.rpc('phone_due_gate', {
        p_now: isoInstant(input.now.toISOString()),
      });
      if (error) throw new Error('phone_runtime_due_gate_error');
      return parsePhoneDueGate(data);
    },

    async listDialableDue(input): Promise<readonly DuePhoneEngagement[]> {
      const backoff = input.reconnectBackoffSeconds;
      if (!Number.isFinite(backoff) || backoff < 0) throw new Error('phone_runtime_bad_backoff');
      const limit = !Number.isFinite(input.limit) || input.limit < 1
        ? 1
        : Math.min(DUE_READ_MAX_ROWS, Math.floor(input.limit));
      const { data, error } = await client.rpc('list_phone_due', {
        p_now: isoInstant(input.nowIso),
        p_limit: limit,
        p_reconnect_backoff_seconds: Math.floor(backoff),
        p_only_engagement_id: input.onlyEngagementId ?? null,
        p_exclude_phone_parsing: input.excludePhoneParsing === true,
      });
      // Sanitized, as the table read is: a PostgREST error can carry values.
      if (error) throw new Error('phone_runtime_due_read_error');
      // An answer that is not a row list cannot be read: it is an error (the
      // pass then falls back to the legacy read), never "nothing is due".
      if (!Array.isArray(data)) throw new Error('phone_runtime_due_read_error');
      // Bounded again in process: the function caps the rows, this caps the trust.
      return projectDueRows(data).slice(0, limit);
    },

    async listCallNowDue(input): Promise<readonly DuePhoneEngagement[]> {
      const backoff = input.reconnectBackoffSeconds;
      if (!Number.isFinite(backoff) || backoff < 0) throw new Error('phone_runtime_bad_backoff');
      const limit = !Number.isFinite(input.limit) || input.limit < 1
        ? 1
        : Math.min(CALL_NOW_READ_MAX_ROWS, Math.floor(input.limit));
      const { data, error } = await client.rpc('list_phone_call_now_due', {
        p_now: isoInstant(input.nowIso),
        p_limit: limit,
        p_reconnect_backoff_seconds: Math.floor(backoff),
        p_exclude_phone_parsing: input.excludePhoneParsing === true,
      });
      // Sanitized, as the due read is: a PostgREST error can carry values.
      if (error) throw new Error('phone_runtime_call_now_read_error');
      if (!Array.isArray(data)) throw new Error('phone_runtime_call_now_read_error');
      return projectDueRows(data).slice(0, limit);
    },

    // WhatsApp tap to call (0230): the Call now read's twin, with its own RPC
    // and its own fixed error code; the same arguments and the same cap of 5.
    async listWaTapDue(input): Promise<readonly DuePhoneEngagement[]> {
      const backoff = input.reconnectBackoffSeconds;
      if (!Number.isFinite(backoff) || backoff < 0) throw new Error('phone_runtime_bad_backoff');
      const limit = !Number.isFinite(input.limit) || input.limit < 1
        ? 1
        : Math.min(CALL_NOW_READ_MAX_ROWS, Math.floor(input.limit));
      const { data, error } = await client.rpc('list_phone_wa_tap_due', {
        p_now: isoInstant(input.nowIso),
        p_limit: limit,
        p_reconnect_backoff_seconds: Math.floor(backoff),
        p_exclude_phone_parsing: input.excludePhoneParsing === true,
      });
      // Sanitized, as the due read is: a PostgREST error can carry values.
      if (error) throw new Error('phone_runtime_wa_tap_read_error');
      if (!Array.isArray(data)) throw new Error('phone_runtime_wa_tap_read_error');
      return projectDueRows(data).slice(0, limit);
    },

    // M063 WhatsApp-booked calls (0246): the tap read's twin, with its own RPC
    // and its own fixed error code; the same arguments and the same cap of 5.
    async listWaBookDue(input): Promise<readonly DuePhoneEngagement[]> {
      const backoff = input.reconnectBackoffSeconds;
      if (!Number.isFinite(backoff) || backoff < 0) throw new Error('phone_runtime_bad_backoff');
      const limit = !Number.isFinite(input.limit) || input.limit < 1
        ? 1
        : Math.min(CALL_NOW_READ_MAX_ROWS, Math.floor(input.limit));
      const { data, error } = await client.rpc('list_phone_wa_book_due', {
        p_now: isoInstant(input.nowIso),
        p_limit: limit,
        p_reconnect_backoff_seconds: Math.floor(backoff),
        p_exclude_phone_parsing: input.excludePhoneParsing === true,
      });
      // Sanitized, as the due read is: a PostgREST error can carry values.
      if (error) throw new Error('phone_runtime_wa_book_read_error');
      if (!Array.isArray(data)) throw new Error('phone_runtime_wa_book_read_error');
      return projectDueRows(data).slice(0, limit);
    },

    // M064 call-back line (0253): the booked read's twin, with its own RPC and
    // its own fixed error code; the same arguments and the same cap of 5.
    async listCallbackDue(input): Promise<readonly DuePhoneEngagement[]> {
      const backoff = input.reconnectBackoffSeconds;
      if (!Number.isFinite(backoff) || backoff < 0) throw new Error('phone_runtime_bad_backoff');
      const limit = !Number.isFinite(input.limit) || input.limit < 1
        ? 1
        : Math.min(CALL_NOW_READ_MAX_ROWS, Math.floor(input.limit));
      const { data, error } = await client.rpc('list_phone_callback_due', {
        p_now: isoInstant(input.nowIso),
        p_limit: limit,
        p_reconnect_backoff_seconds: Math.floor(backoff),
        p_exclude_phone_parsing: input.excludePhoneParsing === true,
      });
      // Sanitized, as the due read is: a PostgREST error can carry values.
      if (error) throw new Error('phone_runtime_callback_read_error');
      if (!Array.isArray(data)) throw new Error('phone_runtime_callback_read_error');
      return projectDueRows(data).slice(0, limit);
    },

    async stuckSessions(): Promise<number> {
      const { data, error } = await client.rpc('phone_due_stuck_sessions');
      if (error) throw new Error('phone_runtime_stuck_sessions_error');
      if (typeof data !== 'number' || !Number.isInteger(data) || data < 0) {
        throw new Error('phone_runtime_stuck_sessions_error');
      }
      return data;
    },
  };
}
