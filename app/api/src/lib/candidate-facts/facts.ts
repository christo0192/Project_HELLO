/**
 * lib/candidate-facts/facts.ts — the stored facts row, and the ONE field-by-field comparison of a
 * stored row with what the legacy list answers for the same candidate (M045 S9).
 *
 * The comparison is used by shadow mode (a sample of live list answers, shadow.ts), by the
 * complete comparison an operator runs on demand (compare-all.ts) and by the parity tests. It
 * answers field NAMES only; callers count them and log or print counts, never ids or values.
 *
 * What the legacy row cannot vouch for is SKIPPED, not counted as a mismatch: the legacy list
 * degrades a failed read (dial_count null = unknown; the review fields or the job fields left off
 * every row), and a degraded legacy value says nothing about the stored one.
 */
import type { AshbyJobStatus } from '../candidate-list-enrichment.js';
import type { CandidateRubric } from '../candidate-rubric.js';
import type { TaDecision } from '../candidate-ta-decision.js';
import { addedAtOf, candidateStatusKeyOf, isInFlightShellOf } from './status-key.js';
import type { CandidateGroup } from './candidate-group.js';

/** One stored row as the refresher writes it (the apply RPC adds version and times). */
export interface CandidateFactsRow {
  candidate_id: string;
  role_id: string | null;
  owner_id: string | null;
  created_at: string;
  status: string;
  status_key: string;
  status_key_viewer: string;
  decision_blocked: boolean;
  latest_session_id: string | null;
  latest_recommendation: string | null;
  latest_score: number | null;
  resume_review: string | null;
  intake_type: string | null;
  ashby_job_mapping_id: string | null;
  dial_count: number | null;
  phone_state: string | null;
  phone_state_reason: string | null;
  last_dialed_at: string | null;
  review_state: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  in_flight_shell: boolean;
  /**
   * `waiting_since` keeps its 0188 name and, since version 5, holds the date added (`created_at`) for
   * every candidate (status-key.ts addedAtOf): the list's Date column and its sort.
   */
  waiting_since: string | null;
  /**
   * The legacy row's `rubric` (0183, 0194): the latest non-R1 assessment's ratings, or null when that
   * assessment is not a four-level role scorecard or a decision-use block hides it.
   */
  rubric: CandidateRubric | null;
  /**
   * The legacy row's `ta_decision` (0198): what the talent team did in Ashby with the application of the
   * latest recommendation; null when there is no recommendation or no tracked application, and always
   * null while CANDIDATE_TA_DECISION is off (apply_v2 writes the column as null).
   */
  ta_decision: TaDecision | null;
  /**
   * The candidate group (0207, candidate-group.ts) from the staff status key, and from the viewer's (a
   * viewer's row has no phone reason); each with its Disconnected sub-status (null for any other group).
   */
  candidate_group: CandidateGroup;
  candidate_group_viewer: CandidateGroup;
  group_sub: string | null;
  group_sub_viewer: string | null;
  /** When Christy scored the assessment of the shown recommendation (0207); null when none is shown. */
  scorecard_at: string | null;
}

/** A row ready to apply: the facts and the source stamp taken when its mark was claimed. */
export interface StampedFactsRow extends CandidateFactsRow {
  source_stamp: string;
}

/** A row as read back from the table. */
export interface StoredFactsRow extends StampedFactsRow {
  facts_version: number;
  source_claimed_at: string;
  refreshed_at: string;
}

/** The columns read back (every column: there is nothing personal in the table). */
export const FACTS_COLUMNS = [
  'candidate_id', 'role_id', 'owner_id', 'created_at', 'status', 'status_key', 'status_key_viewer',
  'decision_blocked', 'latest_session_id', 'latest_recommendation', 'latest_score', 'resume_review',
  'intake_type', 'ashby_job_mapping_id', 'dial_count', 'phone_state', 'phone_state_reason', 'last_dialed_at',
  'review_state', 'reviewed_at', 'reviewed_by', 'in_flight_shell', 'waiting_since', 'rubric', 'ta_decision',
  'candidate_group', 'candidate_group_viewer', 'group_sub', 'group_sub_viewer', 'scorecard_at',
  'source_stamp', 'facts_version', 'source_claimed_at', 'refreshed_at',
].join(',');

/** The field names the comparison reports. */
export const COMPARED_FIELDS = [
  'status', 'role_id', 'status_key', 'latest_recommendation', 'latest_score', 'resume_review', 'intake_type',
  'ashby_job_status', 'ashby_job_id', 'dial_count', 'phone_state', 'phone_state_reason', 'last_dialed_at',
  'review_state', 'reviewed_at', 'reviewed_by', 'in_flight_shell', 'waiting_since', 'rubric', 'ta_decision',
  'group', 'group_sub', 'scorecard_at',
] as const;
export type ComparedField = (typeof COMPARED_FIELDS)[number];

/**
 * Fields of a legacy list row that are the candidate row as read, not a derived fact: never compared,
 * never counted (owner_id appears only in test doubles that return whole rows).
 */
export const PASSTHROUGH_FIELDS: ReadonlySet<string> = new Set([
  'id', 'name', 'email', 'phone_e164', 'phone_valid', 'skills', 'experience_years', 'created_at', 'owner_id',
]);

/**
 * Derived fields of a legacy list row that the stored facts deliberately do NOT hold, so they are not
 * compared: an explicit list, counted per field in the tally's `not_compared`, never a silent skip.
 * `lead_lane` (0218) is read from the link at query time, never stored. `ta_priority` (0244) is read from its
 * own side table at query time, never stored in the facts.
 */
export const NOT_COMPARED_FIELDS: ReadonlySet<string> = new Set<string>(['lead_lane', 'ta_priority']);

const KNOWN_FIELDS: ReadonlySet<string> = new Set([...COMPARED_FIELDS, ...PASSTHROUGH_FIELDS, ...NOT_COMPARED_FIELDS]);

const isStaff = (role: string | null | undefined): boolean => role === 'admin' || role === 'interviewer';

function sameText(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

function sameNumber(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  return Number(a) === Number(b);
}

/** A value with every object's keys in one order, so two equal JSON values print alike. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map((k) => [k, canonical((value as Record<string, unknown>)[k])]));
  }
  return value ?? null;
}

/** Two rubrics as values (key order does not matter; absent and null are both "none"). */
function sameRubric(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
}

/** Two timestamps as instants (PostgREST writes `+00:00`, JavaScript writes `Z`). */
function sameInstant(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  const x = Date.parse(String(a));
  const y = Date.parse(String(b));
  return Number.isFinite(x) && Number.isFinite(y) ? x === y : a === b;
}

export interface FieldComparison {
  /** The stored row is missing altogether. */
  missing: boolean;
  /** Fields whose stored value differs from the legacy one. */
  mismatched: ComparedField[];
  /** Fields the legacy row could not vouch for (a degraded read). */
  skipped: ComparedField[];
  /** Fields of the legacy row in NOT_COMPARED_FIELDS (derived, not held by the facts). */
  notCompared: string[];
  /**
   * Fields of the legacy row this comparison does not know at all: a field the list gained after the
   * read model was built. Counted and logged (field names only) so it cannot pass unnoticed.
   */
  unlisted: string[];
}

/**
 * Compares one legacy list row (as `GET /api/candidates` answered it for `role`) with the stored
 * facts of the same candidate. `mappingStatus` is the status of every non-archived mapping with a
 * known status (readJobMappingStatuses): the job fields are not stored, they are joined at read.
 */
export function compareListRowWithFacts(
  legacy: Record<string, unknown>,
  facts: CandidateFactsRow | null | undefined,
  ctx: { mappingStatus: ReadonlyMap<string, AshbyJobStatus>; role: string | null | undefined },
): FieldComparison {
  const notCompared = Object.keys(legacy).filter((k) => NOT_COMPARED_FIELDS.has(k));
  const unlisted = Object.keys(legacy).filter((k) => !KNOWN_FIELDS.has(k));
  if (!facts) return { missing: true, mismatched: [], skipped: [], notCompared, unlisted };
  const mismatched: ComparedField[] = [];
  const skipped: ComparedField[] = [];
  const check = (field: ComparedField, same: boolean, vouched = true): void => {
    if (!vouched) skipped.push(field);
    else if (!same) mismatched.push(field);
  };

  // The legacy list says the links (and the job mappings) were read in full only by sending the job
  // fields; without them its resume review, intake type and shell flag may be degraded.
  const linksVouched = 'ashby_job_status' in legacy;
  // dial_count null in the legacy row is UNKNOWN (a failed or capped read) unless the stored row
  // says unknown too.
  const phoneVouched = !(legacy.dial_count === null && facts.dial_count !== null);
  const reviewVouched = 'review_state' in legacy;
  const staff = isStaff(ctx.role);

  check('status', sameText(legacy.status, facts.status));
  check('role_id', sameText(legacy.role_id, facts.role_id));
  const legacyKey = candidateStatusKeyOf({
    status: legacy.status, phone_state: legacy.phone_state, phone_state_reason: legacy.phone_state_reason,
  });
  check('status_key', legacyKey === (staff ? facts.status_key : facts.status_key_viewer), phoneVouched);
  check('latest_recommendation', sameText(legacy.latest_recommendation, facts.latest_recommendation));
  check('latest_score', sameNumber(legacy.latest_score, facts.latest_score));
  check('resume_review', sameText(legacy.resume_review, facts.resume_review), linksVouched);
  check('intake_type', sameText(legacy.intake_type, facts.intake_type), linksVouched);

  const mappingId = facts.ashby_job_mapping_id;
  const storedJobStatus = mappingId ? ctx.mappingStatus.get(mappingId) ?? null : null;
  check('ashby_job_status', sameText(legacy.ashby_job_status, storedJobStatus), linksVouched);
  check('ashby_job_id', sameText(legacy.ashby_job_id, storedJobStatus ? mappingId : null), linksVouched);

  check('dial_count', sameNumber(legacy.dial_count, facts.dial_count), phoneVouched);
  check('phone_state', sameText(legacy.phone_state, facts.phone_state), phoneVouched);
  check('phone_state_reason', sameText(legacy.phone_state_reason, staff ? facts.phone_state_reason : null), phoneVouched);
  check('last_dialed_at', sameInstant(legacy.last_dialed_at, facts.last_dialed_at), phoneVouched);

  check('review_state', sameText(legacy.review_state, facts.review_state), reviewVouched);
  check('reviewed_at', sameInstant(legacy.reviewed_at, facts.reviewed_at), reviewVouched);
  check('reviewed_by', sameText(legacy.reviewed_by, facts.reviewed_by), reviewVouched);

  check('in_flight_shell', isInFlightShellOf(legacy) === facts.in_flight_shell, linksVouched);
  // The date added depends on no phone data, so a legacy row with an unknown dial count still vouches for it.
  check('waiting_since', sameInstant(addedAtOf(legacy.created_at), facts.waiting_since));
  // The legacy list leaves `rubric` off every row when its ratings read failed: then it vouches for nothing.
  check('rubric', sameRubric(legacy.rubric, facts.rubric), 'rubric' in legacy);
  // The legacy list leaves `ta_decision` off every row when the switch is off or its read failed.
  check('ta_decision', sameText(legacy.ta_decision, facts.ta_decision), 'ta_decision' in legacy);
  // Candidate groups (0207): the role's group (staff or viewer, as the status key). The legacy list leaves
  // them off every row when its positions read failed, and a row whose phone progress it could not read
  // computed its group from an unknown status key: neither vouches.
  check('group', sameText(legacy.group, staff ? facts.candidate_group : facts.candidate_group_viewer), 'group' in legacy && phoneVouched);
  check('group_sub', sameText(legacy.group_sub, staff ? facts.group_sub : facts.group_sub_viewer), 'group' in legacy && phoneVouched);
  // The scorecard date depends on the assessments only (a failed read is the list's 503).
  check('scorecard_at', sameInstant(legacy.scorecard_at, facts.scorecard_at));
  return { missing: false, mismatched, skipped, notCompared, unlisted };
}

/** Counts of a comparison run: totals and, per field name, mismatches and skips. No id, no value. */
export interface ComparisonTally {
  compared: number;
  missing: number;
  /** Rows with at least one mismatch, whose candidate holds no pending mark. */
  mismatched_rows: number;
  /** Rows with a mismatch whose candidate is marked dirty or whose stored row is of an older facts version: pending, not a defect. */
  mismatched_rows_pending_refresh: number;
  /** Per field: mismatches on rows with no pending mark. */
  fields: Record<string, number>;
  /** Per field: rows the legacy answer could not vouch for. */
  skipped: Record<string, number>;
  /** Per field: rows that carried a field the facts deliberately do not hold (NOT_COMPARED_FIELDS). */
  not_compared: Record<string, number>;
  /** Per field: rows that carried a field this comparison does not know (a new list field). */
  unlisted_fields: Record<string, number>;
}

export function emptyTally(): ComparisonTally {
  return {
    compared: 0, missing: 0, mismatched_rows: 0, mismatched_rows_pending_refresh: 0, fields: {}, skipped: {},
    not_compared: {}, unlisted_fields: {},
  };
}

/**
 * Whether a compared row is waiting for a refresh rather than wrong: its candidate holds a dirty mark, or
 * its stored row is of another facts version (written before a derivation change, such as the rubric
 * of 0194, and not rebuilt yet): a mismatch there is pending, not a defect.
 */
export function pendingRefreshOf(stored: { facts_version?: unknown } | null | undefined, dirty: boolean, version: number): boolean {
  return dirty || (stored != null && typeof stored.facts_version === 'number' && stored.facts_version !== version);
}

export function addToTally(tally: ComparisonTally, result: FieldComparison, pendingRefresh: boolean): void {
  tally.compared += 1;
  for (const f of result.skipped) tally.skipped[f] = (tally.skipped[f] ?? 0) + 1;
  for (const f of result.notCompared) tally.not_compared[f] = (tally.not_compared[f] ?? 0) + 1;
  for (const f of result.unlisted) tally.unlisted_fields[f] = (tally.unlisted_fields[f] ?? 0) + 1;
  if (result.missing) {
    tally.missing += 1;
    return;
  }
  if (result.mismatched.length === 0) return;
  if (pendingRefresh) {
    tally.mismatched_rows_pending_refresh += 1;
    return;
  }
  tally.mismatched_rows += 1;
  for (const f of result.mismatched) tally.fields[f] = (tally.fields[f] ?? 0) + 1;
}

export function mergeTally(into: ComparisonTally, from: ComparisonTally): void {
  into.compared += from.compared;
  into.missing += from.missing;
  into.mismatched_rows += from.mismatched_rows;
  into.mismatched_rows_pending_refresh += from.mismatched_rows_pending_refresh;
  for (const [k, v] of Object.entries(from.fields)) into.fields[k] = (into.fields[k] ?? 0) + v;
  for (const [k, v] of Object.entries(from.skipped)) into.skipped[k] = (into.skipped[k] ?? 0) + v;
  for (const [k, v] of Object.entries(from.not_compared)) into.not_compared[k] = (into.not_compared[k] ?? 0) + v;
  for (const [k, v] of Object.entries(from.unlisted_fields)) into.unlisted_fields[k] = (into.unlisted_fields[k] ?? 0) + v;
}
