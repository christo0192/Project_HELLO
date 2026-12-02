/**
 * The person-wide gate of the public booking page (migration 0154, "person first").
 *
 * WHY. The owner's third production test (2026-12-02): the page offered his roles, he picked one,
 * and only then got 404, because the person had done R1 under another candidate. The rules over
 * the whole person (a DSAR hold, a decision block, a live booking, one R1 per person) ran only after
 * the pick. So match-flow.ts asks 0154 §3 about the person right after the pool of Ashby records is
 * read, BEFORE any application is read or any role is offered. It is an earlier gate, not a
 * replacement: the import, the person check (person-store.ts), the precheck and the create keep
 * every check they have. 0154 refuses only where those later steps would refuse too.
 *
 * WHAT IT SENDS. `readR1PublicPersonState(db, input)` makes ONE call over the service-role client
 * (`db.rpc`, a POST body): `screening_v2.r1_meet_public_person_state(p_ashby_candidate_ids text[],
 * p_now timestamptz)`, with exactly those two keys (ids and the clock only; never a typed value).
 *
 * WHAT IT ANSWERS. One of three closed shapes, read strictly into a frozen answer:
 *   {status:'eligible'}
 *   {status:'refused', code}            code in R1_PUBLIC_PERSON_STATE_REFUSAL_CODES
 *   {status:'invalid_request', field}   field in R1_PUBLIC_PERSON_STATE_INVALID_FIELDS
 * with exactly those keys; anything else is drift. match-flow.ts maps `already_booked` -> 409 (with
 * book.ts's replay re-read), the other refusals -> 404 `not_found`, each logged once as
 * `r1_meet_public_refused` / `person_<code>`; `invalid_request` or a thrown error -> 503.
 *
 * WHAT IT NEVER DOES. It reads no table, writes nothing, logs nothing and never puts a value into
 * an error. A database failure, a rejected call, a throwing builder or an answer the contract does
 * not allow throws `R1MeetJobError('r1_meet_db_error')`: the code is the whole message.
 */

import type { supabase } from '../../../supabase.js';
import { R1MeetJobError, R1_MEET_DB_ERROR } from '../jobs.js';

type Db = typeof supabase;

/** The gate RPC (migration 0154 §3). */
export const R1_PUBLIC_PERSON_STATE_RPC = 'r1_meet_public_person_state';

/** Its refusal codes, in its order (0154 §3). Frozen. */
export const R1_PUBLIC_PERSON_STATE_REFUSAL_CODES = Object.freeze([
  'dsar_hold', 'candidate_ineligible', 'already_booked', 'r1_completed',
] as const);
export type R1PublicPersonStateRefusalCode = (typeof R1_PUBLIC_PERSON_STATE_REFUSAL_CODES)[number];

/** Its invalid_request fields, in its check order. Frozen. */
export const R1_PUBLIC_PERSON_STATE_INVALID_FIELDS = Object.freeze(['ashby_candidate_ids', 'now'] as const);
export type R1PublicPersonStateInvalidField = (typeof R1_PUBLIC_PERSON_STATE_INVALID_FIELDS)[number];

/** What the call sends: every Ashby record of the person, and the clock. */
export interface R1PublicPersonStateInput {
  /** Every Ashby record of the person (1..200 UUID-shaped ids). */
  readonly ashbyCandidateIds: readonly string[];
  readonly nowIso: string;
}

/** The RPC's answer, read strictly. */
export type R1PublicPersonStateAnswer =
  | { readonly status: 'eligible' }
  | { readonly status: 'refused'; readonly code: R1PublicPersonStateRefusalCode }
  | { readonly status: 'invalid_request'; readonly field: R1PublicPersonStateInvalidField };

const REFUSAL_CODES: ReadonlySet<string> = new Set(R1_PUBLIC_PERSON_STATE_REFUSAL_CODES);
const INVALID_FIELDS: ReadonlySet<string> = new Set(R1_PUBLIC_PERSON_STATE_INVALID_FIELDS);

const dbError = (): R1MeetJobError => new R1MeetJobError(R1_MEET_DB_ERROR);

/** The object has exactly these keys (any order). */
function hasExactKeys(row: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(row);
  return own.length === keys.length && keys.every((name) => Object.prototype.hasOwnProperty.call(row, name));
}

/** One RPC answer, read strictly (see the header). */
function readAnswer(raw: unknown): R1PublicPersonStateAnswer {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw dbError();
  const answer = raw as Record<string, unknown>;
  const status = answer.status;
  if (status === 'eligible') {
    if (!hasExactKeys(answer, ['status'])) throw dbError();
    return Object.freeze({ status });
  }
  if (status === 'refused') {
    if (!hasExactKeys(answer, ['status', 'code'])) throw dbError();
    const code = answer.code;
    if (typeof code !== 'string' || !REFUSAL_CODES.has(code)) throw dbError();
    return Object.freeze({ status, code: code as R1PublicPersonStateRefusalCode });
  }
  if (status === 'invalid_request') {
    if (!hasExactKeys(answer, ['status', 'field'])) throw dbError();
    const field = answer.field;
    if (typeof field !== 'string' || !INVALID_FIELDS.has(field)) throw dbError();
    return Object.freeze({ status, field: field as R1PublicPersonStateInvalidField });
  }
  throw dbError();
}

/**
 * Ask 0154 §3 about the whole person (see the header).
 * Throws `R1MeetJobError('r1_meet_db_error')` on any failure.
 */
export async function readR1PublicPersonState(db: Db, input: R1PublicPersonStateInput): Promise<R1PublicPersonStateAnswer> {
  let answer: { data: unknown; error: unknown } | null;
  try {
    answer = await db.rpc(R1_PUBLIC_PERSON_STATE_RPC, {
      p_ashby_candidate_ids: [...input.ashbyCandidateIds],
      p_now: input.nowIso,
    });
  } catch {
    throw dbError();
  }
  if (answer === null || typeof answer !== 'object' || answer.error) throw dbError();
  return readAnswer(answer.data);
}
