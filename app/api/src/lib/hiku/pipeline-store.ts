/**
 * Ask Hiku, calibration slice 1 (item 3): the phone facts behind "where is everyone in this job and why".
 *
 * The group counts of a job come from the Candidates list itself (POST /api/candidates/facets, the user's
 * own token: tools/pipeline-tools.ts). What no list route answers for a whole job is WHY each person in the
 * "In process" group is still there: their latest phone screening row, its next call time, a callback, a
 * do-not-call entry, whether the application is archived in Ashby. This module reads exactly that, with the
 * service-role client, in a few bounded batch reads (no N+1, no RPC, no write, no migration).
 *
 * SCOPE, as the list's. The people are the job's "In process" rows of the list read model
 * (candidate_list_facts, staff group), for an interviewer only their own (`owner_id` in the query, then
 * checked once more on the live candidates row, as the list checks a page's rows). An admin sees the
 * whole job. Viewers have no chat (R2). Nothing here takes an owner from the request.
 *
 * Every read fails closed: a failed batch throws `HikuStoreError('hiku_pipeline_read')` and the tool says
 * the reasons could not be read (never zeros, never a made-up reason).
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { chunkIds } from '../id-batches.js';
import { HikuStoreError } from './store.js';

/** At most this many "In process" people are examined (a larger job says so: `truncated`). */
export const PIPELINE_IN_PROCESS_MAX = 1_000;
const BATCH = 100;

export interface HikuPipelinePerson {
  candidateId: string;
  name: string | null;
  /** The latest phone screening row of this candidate on this job (else on any job), or null: none yet. */
  engagement: {
    state: string;
    reason: string | null;
    nextEligibleAt: string | null;
    noAnswerAttempts: number | null;
  } | null;
  /** The newest dial of that row: its outcome class and whether it was answered. */
  lastAttempt: { outcome: string | null; answered: boolean } | null;
  /** A live callback (scheduled or confirmed) of that row: when. */
  callbackAt: string | null;
  /** The candidate or their number is on the do-not-call register. */
  doNotCall: boolean;
  /** The application of that row is archived in Ashby (or closed in HIKU). */
  archivedInAshby: boolean;
}

export interface HikuPipelineFacts {
  /** The job's mapping as HIKU holds it; null when there is no such job. */
  mapping: { status: string | null; archived: boolean } | null;
  inProcess: HikuPipelinePerson[];
  /**
   * The read reached PIPELINE_IN_PROCESS_MAX rows (the data API may cap a read there): the shaper decides
   * whether the reasons cover everyone by comparing with the list's own count (slice 1 review).
   */
  truncated: boolean;
}

export interface HikuPipelineQuery {
  jobId: string;
  /** An interviewer's own id (their scope); null for an admin. */
  ownerId: string | null;
}

export type HikuPipelineReader = (q: HikuPipelineQuery) => Promise<HikuPipelineFacts>;

// ── the plain reasons (pure) ────────────────────────────────────────────

export const PIPELINE_REASONS = [
  'on_a_call',
  'callback_booked',
  'missed_callback_retry_due',
  'first_call_due',
  'no_answer_retry_due',
  'hung_up_retry_due',
  'attempts_used_up',
  'no_usable_number',
  'duplicate',
  'do_not_call',
  'archived',
  'not_queued',
  'awaiting_score',
  'other',
] as const;
export type HikuPipelineReason = (typeof PIPELINE_REASONS)[number];

/** The words for each reason (what Hiku says; the Candidates page has no such column). */
export const PIPELINE_REASON_WORDS: Readonly<Record<HikuPipelineReason, string>> = Object.freeze({
  on_a_call: 'On a call right now',
  callback_booked: 'Callback booked',
  missed_callback_retry_due: 'Missed a booked callback, new call due',
  attempts_used_up: 'Call attempts used up, will not be called again',
  first_call_due: 'Waiting for the first call',
  no_answer_retry_due: 'No answer, retry due',
  hung_up_retry_due: 'Hung up early, retry due',
  no_usable_number: 'No usable phone number',
  duplicate: 'Duplicate application',
  do_not_call: 'On the do-not-call list',
  archived: 'Archived in Ashby',
  not_queued: 'Not queued for a call yet',
  awaiting_score: 'Call finished, score not in yet',
  other: 'Other',
});

/** Reasons that are a call HIKU will make on its own, when the job is live and calling is not halted. */
const AUTO_CALL: ReadonlySet<HikuPipelineReason> = new Set(['callback_booked', 'missed_callback_retry_due', 'first_call_due', 'no_answer_retry_due', 'hung_up_retry_due']);
/** Terminal rows whose dial budget ran out (checked against production states, slice 1 review). */
const USED_UP_REASONS = /^(?:[a-z_]+_budget_exhausted|dial_limit_reached)$/;
const USED_UP_STATES = new Set(['abandoned_no_answer', 'failed', 'completed']);
const ON_CALL_STATES = new Set(['dialing', 'in_call', 'reconnecting']);
const WAITING_STATES = new Set(['eligible', 'scheduled', 'awaiting_retry']);
/** An answered call dropped before the recording notice, or one the person ended or declined. */
const HUNG_UP_OUTCOMES = new Set(['abandoned_pre_disclosure', 'disconnected', 'declined']);
const NO_ANSWER_OUTCOMES = new Set(['no_answer', 'busy', 'voicemail']);

export interface HikuPipelineVerdict {
  reason: HikuPipelineReason;
  /** The raw state and reason codes for `other` (so Hiku can say what it is without inventing). */
  codes: string | null;
  /** The next call this person has (IST shown by the shaper), or null. */
  nextCallAt: string | null;
  /** HIKU will call them without anyone acting: true / false, null when not known (the halt could not be read). */
  willBeCalled: boolean | null;
  /** Why a due call is held: the job is paused, or all calling is halted. */
  heldBy: 'job_paused' | 'calling_halted' | null;
}

/** One person's plain reason. Pure: the same facts give the same answer. */
export function classifyInProcess(p: HikuPipelinePerson, job: { live: boolean; halted: boolean | null }): HikuPipelineVerdict {
  const e = p.engagement;
  const codes = e ? `${e.state}${e.reason ? `/${e.reason}` : ''}` : null;
  let reason: HikuPipelineReason;
  let nextCallAt: string | null = null;
  if (!e) reason = 'not_queued';
  else if (ON_CALL_STATES.has(e.state)) reason = 'on_a_call';
  else if (USED_UP_STATES.has(e.state) && e.reason !== null && USED_UP_REASONS.test(e.reason)) reason = 'attempts_used_up';
  // A completed cycle waits for its score only when its last dial was answered; one that closed on an
  // unanswered or busy dial (completed/same_day_retry_due, exhausted) will not be called again.
  else if (e.state === 'completed') reason = !p.lastAttempt || p.lastAttempt.answered ? 'awaiting_score' : 'attempts_used_up';
  else if (e.state !== 'pending_prereqs' && !WAITING_STATES.has(e.state)) reason = 'other';
  else if (p.archivedInAshby) reason = 'archived';
  else if (p.doNotCall) reason = 'do_not_call';
  else if (e.state === 'pending_prereqs' && e.reason === 'phone_invalid') reason = 'no_usable_number';
  else if (e.state === 'pending_prereqs' && e.reason === 'duplicate_application') reason = 'duplicate';
  else if (e.state === 'pending_prereqs') reason = 'other';
  else if (p.callbackAt) {
    reason = 'callback_booked';
    nextCallAt = p.callbackAt;
  } else if (e.reason === 'appointment_missed') {
    // A booked callback nobody answered: the cycle is back to eligible with a new call due.
    reason = 'missed_callback_retry_due';
    nextCallAt = e.nextEligibleAt;
  } else if (!p.lastAttempt) {
    reason = 'first_call_due';
    nextCallAt = e.nextEligibleAt;
  } else if (p.lastAttempt.outcome && HUNG_UP_OUTCOMES.has(p.lastAttempt.outcome)) {
    reason = 'hung_up_retry_due';
    nextCallAt = e.nextEligibleAt;
  } else if (!p.lastAttempt.answered && (p.lastAttempt.outcome === null || NO_ANSWER_OUTCOMES.has(p.lastAttempt.outcome))) {
    reason = 'no_answer_retry_due';
    nextCallAt = e.nextEligibleAt;
  } else {
    reason = 'other';
    nextCallAt = e.nextEligibleAt;
  }
  let willBeCalled: boolean | null = false;
  let heldBy: HikuPipelineVerdict['heldBy'] = null;
  if (AUTO_CALL.has(reason)) {
    if (!job.live) {
      heldBy = 'job_paused';
    } else if (job.halted === true) {
      heldBy = 'calling_halted';
    } else {
      willBeCalled = job.halted === null ? null : true;
    }
  }
  return { reason, codes: reason === 'other' ? codes : null, nextCallAt, willBeCalled, heldBy };
}

// ── the reads ───────────────────────────────────────────────────────────

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

async function rowsOf(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<Row[]> {
  const { data, error } = await query;
  if (error) throw new HikuStoreError('hiku_pipeline_read');
  return Array.isArray(data) ? (data as Row[]) : [];
}

/** Each chunk of ids read one after another (a big job is still a handful of requests per table). */
async function byChunks(ids: readonly string[], read: (chunk: string[]) => PromiseLike<{ data: unknown; error: unknown }>): Promise<Row[]> {
  const out: Row[] = [];
  for (const chunk of chunkIds([...ids], BATCH)) out.push(...(await rowsOf(read(chunk))));
  return out;
}

/** The phone number's digest as the do-not-call register keys it (0016 sha256_hex: hex of the text). */
export function phoneDigest(phone: string): string {
  return createHash('sha256').update(phone, 'utf8').digest('hex');
}

export function createSupabasePipelineReader(client: SupabaseClient): HikuPipelineReader {
  return async ({ jobId, ownerId }) => {
    const maps = await rowsOf(client.from('ashby_job_mappings').select('id, status, archived_at').eq('id', jobId).limit(1));
    const mapping = maps[0] ? { status: str(maps[0].status), archived: maps[0].archived_at !== null && maps[0].archived_at !== undefined } : null;
    if (!mapping) return { mapping: null, inProcess: [], truncated: false };

    let facts = client
      .from('candidate_list_facts')
      .select('candidate_id')
      .eq('ashby_job_mapping_id', jobId)
      .eq('candidate_group', 'in_process')
      .order('candidate_id', { ascending: true })
      .limit(PIPELINE_IN_PROCESS_MAX);
    if (ownerId !== null) facts = facts.eq('owner_id', ownerId);
    const factRows = await rowsOf(facts);
    const truncated = factRows.length >= PIPELINE_IN_PROCESS_MAX;
    const wanted = factRows.slice(0, PIPELINE_IN_PROCESS_MAX).map((r) => str(r.candidate_id)).filter((id): id is string => id !== null);
    if (wanted.length === 0) return { mapping, inProcess: [], truncated };

    // The live candidates row: the interviewer's scope checked once more, the name, the number's digest.
    const cands = (await byChunks(wanted, (chunk) => client.from('candidates').select('id, name, owner_id, phone_e164').in('id', chunk)))
      .filter((c) => ownerId === null || c.owner_id === ownerId);
    const ids = cands.map((c) => str(c.id)).filter((id): id is string => id !== null);

    const engagements = await byChunks(ids, (chunk) => client
      .from('phone_engagements')
      .select('id, candidate_id, application_link_id, state, state_reason, next_eligible_at, no_answer_attempts, cycle_number, created_at')
      .in('candidate_id', chunk));
    const linkIds = [...new Set(engagements.map((e) => str(e.application_link_id)).filter((id): id is string => id !== null))];
    const links = await byChunks(linkIds, (chunk) => client.from('ashby_application_links').select('id, job_mapping_id, terminal_state').in('id', chunk));
    const linkById = new Map(links.map((l) => [str(l.id), l]));

    // The latest row per candidate, this job's first.
    const chosen = new Map<string, Row>();
    const rank = (e: Row) => [linkById.get(str(e.application_link_id))?.job_mapping_id === jobId ? 1 : 0, int(e.cycle_number) ?? 0, str(e.created_at) ?? ''] as const;
    for (const e of engagements) {
      const cid = str(e.candidate_id);
      if (!cid) continue;
      const prev = chosen.get(cid);
      if (!prev) {
        chosen.set(cid, e);
        continue;
      }
      const [a1, a2, a3] = rank(e);
      const [b1, b2, b3] = rank(prev);
      if (a1 > b1 || (a1 === b1 && (a2 > b2 || (a2 === b2 && a3 > b3)))) chosen.set(cid, e);
    }
    const engIds = [...chosen.values()].map((e) => str(e.id)).filter((id): id is string => id !== null);
    const chosenLinks = [...chosen.values()].map((e) => str(e.application_link_id)).filter((id): id is string => id !== null);

    const [attempts, appointments, progress, byCandidate, byPhone] = await Promise.all([
      byChunks(engIds, (chunk) => client.from('phone_call_attempts').select('engagement_id, attempt_seq, outcome_class, answered_at').in('engagement_id', chunk).order('attempt_seq', { ascending: false }).limit(5_000)),
      byChunks(engIds, (chunk) => client.from('phone_appointments').select('engagement_id, starts_at').in('engagement_id', chunk).in('status', ['scheduled', 'confirmed'])),
      byChunks(chosenLinks, (chunk) => client.from('ashby_application_progress').select('application_link_id, status').in('application_link_id', chunk)),
      byChunks(ids, (chunk) => client.from('phone_suppressions').select('candidate_id').in('candidate_id', chunk)),
      byChunks(
        cands.map((c) => (typeof c.phone_e164 === 'string' && c.phone_e164 !== '' ? phoneDigest(c.phone_e164) : null)).filter((d): d is string => d !== null),
        (chunk) => client.from('phone_suppressions').select('phone_sha256').in('phone_sha256', chunk),
      ),
    ]);
    const lastAttempt = new Map<string, Row>();
    for (const a of attempts) {
      const eid = str(a.engagement_id);
      if (!eid) continue;
      const prev = lastAttempt.get(eid);
      if (!prev || (int(a.attempt_seq) ?? 0) > (int(prev.attempt_seq) ?? 0)) lastAttempt.set(eid, a);
    }
    const callback = new Map<string, string>();
    for (const a of appointments) {
      const eid = str(a.engagement_id);
      const at = str(a.starts_at);
      if (eid && at && (!callback.has(eid) || at < (callback.get(eid) as string))) callback.set(eid, at);
    }
    const archivedLinks = new Set(progress.filter((p) => p.status === 'Archived').map((p) => str(p.application_link_id)));
    const dncCandidates = new Set(byCandidate.map((s) => str(s.candidate_id)));
    const dncPhones = new Set(byPhone.map((s) => str(s.phone_sha256)));

    const inProcess: HikuPipelinePerson[] = cands.map((c) => {
      const cid = str(c.id) as string;
      const e = chosen.get(cid) ?? null;
      const eid = e ? str(e.id) : null;
      const linkId = e ? str(e.application_link_id) : null;
      const link = linkId ? linkById.get(linkId) : undefined;
      const a = eid ? lastAttempt.get(eid) : undefined;
      const phone = typeof c.phone_e164 === 'string' && c.phone_e164 !== '' ? phoneDigest(c.phone_e164) : null;
      return {
        candidateId: cid,
        name: str(c.name),
        engagement: e ? { state: str(e.state) ?? 'unknown', reason: str(e.state_reason), nextEligibleAt: str(e.next_eligible_at), noAnswerAttempts: int(e.no_answer_attempts) } : null,
        lastAttempt: a ? { outcome: str(a.outcome_class), answered: typeof a.answered_at === 'string' } : null,
        callbackAt: eid ? callback.get(eid) ?? null : null,
        doNotCall: dncCandidates.has(cid) || (phone !== null && dncPhones.has(phone)),
        archivedInAshby: (linkId !== null && archivedLinks.has(linkId)) || (link !== undefined && link.terminal_state !== null && link.terminal_state !== undefined),
      };
    });
    return { mapping, inProcess, truncated };
  };
}
