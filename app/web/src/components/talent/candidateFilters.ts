/**
 * URL-addressable candidate filter contract.
 *
 * The recruiter dashboard drills into the Candidates list by linking to
 * `/candidates?status=…&role=…`. This module is the single source of truth
 * for parsing and building those params so the dashboard and the Candidates
 * page always agree, and so deep links / browser back-forward behave.
 *
 * - `status` is a comma-separated subset of the candidate DISPLAY status
 *   vocabulary: the stored statuses (DB CHECK 0001/0006/notes) new | queued |
 *   screening | screened | advanced | rejected | consent_declined, then the
 *   seven keys `candidateDisplayStatus` derives from a finished phone cycle:
 *   abandoned_no_answer | abandoned_hung_up | phone_failed | screening_abandoned |
 *   wrong_number | opted_out | phone_cancelled. Applied client-side (the list API only filters by role)
 *   against `candidateStatusKey`, so a filter, its count and the row badge
 *   always agree.
 * - `resume` is a comma-separated subset of the sanitized resume-review enum
 *   the list API returns (processing | needs_review | cancelled). Applied
 *   client-side over the already-loaded page: additive, adds no request, and
 *   changes nothing about the status vocabulary.
 * - `intake` is a comma-separated subset of the intake types the list API
 *   returns (resume_parsing | phone_parsing). Mirrors `resume` exactly:
 *   client-side, additive, and a row with no intake type never matches it.
 * - `arriving=1` is the shells still being read (`isInFlightShell`). Its own key
 *   because they span two others: a resume shell is `resume=processing`, a phone
 *   shell has a null resume review, and the filters here narrow, so no mix of
 *   `resume` and `intake` can select both. Client-side and additive.
 * - `role` is a role id, applied server-side via `listCandidates(roleId)`. No
 *   longer offered by the Candidates dropdown (which lists Ashby jobs), but
 *   every link that carries it (Dashboard, Agents, role pages) still works.
 * - `job` is an Ashby job mapping id (`ashby_job_mappings.id`), a canonical
 *   lower-case uuid only (anything else is dropped). Applied client-side over
 *   the loaded rows on their `ashby_job_id`, never sent to the candidates API,
 *   so choosing a job never refetches the list.
 * - `ashby` (`active` | `paused`) is no longer read (owner, 2026-12-16: the Active / Paused
 *   box is gone). An old link that carries it opens the full list, and the page takes it
 *   out of the address.
 * - `group` (owner, 2026-12-16) is a comma-separated subset of the eight candidate groups
 *   (candidate-group.ts): in_process | select | borderline | reject | no_response |
 *   disconnected | advanced | hired. The colour bar's entries write it. `status` stays for
 *   old links and for Disconnected's sub-statuses (candidateGroupView.ts says how the two
 *   combine).
 * - `added` and `scored` are the two date filters, Date added and Scorecard date:
 *   `today` | `yesterday` | `7d` | `30d` | `YYYY-MM-DD..YYYY-MM-DD`, India days
 *   (candidateDates.ts).
 * - `rubric` (0183) is the rubric filter: `<metric key>:<levels>;…`, levels 1..4 joined by `.`.
 *   Client-side, AND-ed with everything else, and only with a job chosen (rubricFilter.ts holds the
 *   rules and the parser). Changing or clearing the job clears it.
 * - `ta` (0198) is a comma-separated subset of the TA decisions accepted | rejected | pending: what the
 *   TA team did with the Ashby application the shown recommendation comes from. Client-side, AND-ed
 *   with everything else; a row with no TA decision (none shown, or not tracked in Ashby) never matches
 *   it. Applied only while the rows carry the field (`ta_decision`); without it the filter is kept in
 *   the address, shown as not available, and not applied, so the list never quietly widens or empties.
 * - `lead` (0218) is `warm` | `cold`: Hello Christy (warm) or New Lead (cold) leads, by the row's `lead_lane`.
 *   One at a time. Scope, like `job`: the page narrows the loaded rows by it before every other filter and
 *   count (`matchesCandidateFilters` leaves it out). Applied only while the rows carry the field; without it
 *   the filter is kept in the address, said as not available, and not applied.
 * - `bucket` (0227) is one candidate bucket's id (a canonical lower-case uuid): only its people. Server
 *   list only (the server checks access; one the reader cannot open is an empty list). The legacy list
 *   cannot apply it, so the page drops it from the address there (CandidatesPage).
 * - `priority` (0244, M058) is a comma-separated subset of the review priorities high | medium | low. It
 *   narrows the TA-pending candidates to those bands and implies TA pending (a candidate who is not TA
 *   pending matches only through `ta`): the rule `matchesCandidateFilters` and the server share. Applied
 *   only while the rows carry the field (`ta_priority`); without it the filter is kept in the address,
 *   said as not available, and not applied. Never a bucket rule.
 * - `q` is a free-text search (name / email / phone digits). Applied
 *   client-side over the already-loaded rows by `matchesCandidateSearch`
 *   (candidateSearch.ts) and NEVER sent to the API, so it can only narrow
 *   what the server already chose to return (owner scoping, phone
 *   redaction). Normalized by `normalizeCandidateQuery`.
 *
 * Everything here is derived from data the candidate list already returns —
 * no fabricated metrics.
 */

import type { Candidate, LeadLane, ReviewState, TaDecision, TaPriority } from '../../types';
import { candidateStatusKey, candidateStatusLabel, candidateStatusMark } from './status';
import { addedAtOf } from './status-key';
import { INTAKE_TYPE_ORDER, RESUME_REVIEW_ORDER } from './ResumeReviewBadge';
import { PAGE_SIZES } from '../design/Pagination';
import type { PageSize } from '../design/Pagination';
import type { AshbyJobState } from '../../lib/mapped-roles';
import { RECOMMENDATION_LABELS } from '../../lib/recommendation-labels';
import { formatRubricParam, matchesRubricFilter, parseRubricParam, type RubricScope, type RubricSelection } from './rubricFilter';
import { CANDIDATE_GROUP_ORDER, type CandidateGroup } from './candidate-group';
import { EXTRA_SUB_STATUS_KEYS, matchesGroupAndStatus, parseGroups } from './candidateGroupView';
import { formatDateFilter, matchesDateFilter, parseDateFilter, type DateFilter } from './candidateDates';

/**
 * Canonical funnel order for the candidate display-status vocabulary. The
 * phone-cycle keys come last: they are terminal outcomes of `queued`, never
 * stored on the candidate (see `candidateDisplayStatus`).
 */
export const CANDIDATE_STATUS_ORDER = [
  'new',
  'queued',
  'screening',
  'screened',
  'advanced',
  'rejected',
  'consent_declined',
  'abandoned_no_answer',
  // 0195: `abandoned_no_answer/pre_consent_hangup_limit`, its own key.
  'abandoned_hung_up',
  'phone_failed',
  // 0125 (M013 D1): `failed/screening_abandoned`, its own key.
  'screening_abandoned',
  'wrong_number',
  'opted_out',
  'phone_cancelled',
] as const;

/**
 * The phone-cycle display keys. The status bar always shows
 * `abandoned_no_answer` and shows the rest only when present or selected.
 */
export const PHONE_OUTCOME_STATUS_KEYS: ReadonlySet<string> = new Set([
  'abandoned_no_answer',
  'abandoned_hung_up',
  'phone_failed',
  'screening_abandoned',
  'wrong_number',
  'opted_out',
  'phone_cancelled',
]);

export type CandidateStatusKey = (typeof CANDIDATE_STATUS_ORDER)[number];

const STATUS_SET = new Set<string>(CANDIDATE_STATUS_ORDER);

/**
 * Every value `status=` accepts, in the order the address writes them: the status keys, then
 * the Disconnected sub-statuses that are not status keys themselves (`stage_conflict`, the
 * routing work's "Not called" key, and `archived_unscreened`).
 */
export const STATUS_FILTER_ORDER: readonly string[] = [...CANDIDATE_STATUS_ORDER, ...EXTRA_SUB_STATUS_KEYS];
const STATUS_FILTER_SET = new Set<string>(STATUS_FILTER_ORDER);

/** Assessment recommendation vocabulary (assessment.recommendation). */
export const RECOMMENDATION_ORDER = ['advance', 'hold', 'reject'] as const;
export type RecommendationKey = (typeof RECOMMENDATION_ORDER)[number];
const RECOMMENDATION_SET = new Set<string>(RECOMMENDATION_ORDER);

const RECOMMENDATION_WORDS: Readonly<Record<string, string>> = RECOMMENDATION_LABELS;

/** Human label for a recommendation (fallback: the raw value). */
export function recommendationLabel(rec: string | null | undefined): string {
  if (!rec) return 'Unassessed';
  return RECOMMENDATION_WORDS[rec] ?? rec;
}

/** TA decision vocabulary (0198), in the panel's and the address's order. */
export const TA_ORDER = ['accepted', 'rejected', 'pending'] as const satisfies readonly TaDecision[];
const TA_SET = new Set<string>(TA_ORDER);

const TA_LABELS: Readonly<Record<TaDecision, string>> = {
  accepted: 'TA accepted',
  rejected: 'TA rejected',
  pending: 'TA pending',
};

/** Said beside the chips when a `ta` in the address cannot be applied (the rows carry no TA decision). */
export const TA_UNAVAILABLE_NOTE = 'TA decisions are not available right now, so the TA filter is not applied.';

/**
 * Whether the loaded rows carry the TA decision (0198): the field is on every row or on none (absent
 * when the server has it switched off, on an older API, or when the decisions could not be read).
 */
export function rowsCarryTaDecision(rows: ReadonlyArray<Candidate>): boolean {
  return rows.length > 0 && rows.every((row) => 'ta_decision' in row);
}

/** Human label for a TA decision ("TA accepted" / "TA rejected" / "TA pending"); null for none. */
export function taDecisionLabel(decision: string | null | undefined): string | null {
  return decision && TA_SET.has(decision) ? TA_LABELS[decision as TaDecision] : null;
}

/** Review priorities (0244, M058), in the panel's and the address's order. */
export const TA_PRIORITY_ORDER = ['high', 'medium', 'low'] as const satisfies readonly TaPriority[];
const TA_PRIORITY_SET = new Set<string>(TA_PRIORITY_ORDER);

/** A review priority value, or false for anything else. */
export function isTaPriority(value: unknown): value is TaPriority {
  return typeof value === 'string' && TA_PRIORITY_SET.has(value);
}

/** The panel option's word for a priority (under the "Review priority" heading). */
export const TA_PRIORITY_OPTION_LABEL: Readonly<Record<TaPriority, string>> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

/** The chip's and the active-filter chip's words for a priority: "High priority" (never a bare "High"). */
export function taPriorityLabel(priority: string | null | undefined): string | null {
  return priority === 'high' ? 'High priority' : priority === 'medium' ? 'Medium priority' : priority === 'low' ? 'Low priority' : null;
}

/**
 * The hover on a priority chip. It says what the tag is based on and how often TAs moved past candidates of
 * that band forward, promises no accuracy, and never names how the candidate sounded.
 */
const TA_PRIORITY_SHARED =
  'Ranked from the scorecard against how TAs decided on past candidates of this job. In a check on 162 of them, TAs moved forward about 9 in 10 of the High group, 8 in 10 of Medium and 4 in 10 of Low; High and Medium were close. A guide to the order of review, not a decision.';
export const TA_PRIORITY_HOVER: Readonly<Record<TaPriority, string>> = {
  high: `High review priority: near the top of this job's scored candidates. ${TA_PRIORITY_SHARED}`,
  medium: `Medium review priority: in the middle of this job's scored candidates. ${TA_PRIORITY_SHARED}`,
  low: `Low review priority: near the bottom of this job's scored candidates. ${TA_PRIORITY_SHARED}`,
};

/** The one line under the Review priority options. */
export const TA_PRIORITY_FILTER_HINT = 'Orders TA-pending candidates for review. Ranked from the scorecard; never a decision.';

/** Said under the TA line when a `priority` in the address cannot be applied (the rows carry no priority). */
export const TA_PRIORITY_UNAVAILABLE_NOTE = 'Review priority is not available right now, so that filter is not applied.';

/** Why "+ Bucket from these filters" is not offered while a priority is chosen. */
export const TA_PRIORITY_BUCKET_REASON = 'Remove the review priority filter first: a bucket is never filled by priority.';

/** Whether the loaded rows carry the review priority (0244): the field is on every row or on none. */
export function rowsCarryTaPriority(rows: ReadonlyArray<Candidate>): boolean {
  return rows.length > 0 && rows.every((row) => 'ta_priority' in row);
}

/**
 * Ticking or unticking a review priority. Ticking one also ticks "TA pending" (a priority only ever
 * narrows the TA-pending candidates), so the boxes say what the list shows.
 */
export function toggleTaPriorityChoice(
  current: Pick<CandidateFilters, 'taDecisions' | 'taPriorities'>,
  value: TaPriority,
): { taDecisions: TaDecision[]; taPriorities: TaPriority[] } {
  const was = current.taPriorities ?? [];
  const on = !was.includes(value);
  const taPriorities = TA_PRIORITY_ORDER.filter((p) => (p === value ? on : was.includes(p)));
  const decisions = current.taDecisions ?? [];
  const taDecisions = TA_ORDER.filter((t) => decisions.includes(t) || (on && t === 'pending'));
  return { taDecisions, taPriorities };
}

/**
 * Ticking or unticking a TA decision. Unticking "TA pending" also clears the review priorities, which only
 * ever narrow it.
 */
export function toggleTaDecisionChoice(
  current: Pick<CandidateFilters, 'taDecisions' | 'taPriorities'>,
  value: TaDecision,
): { taDecisions: TaDecision[]; taPriorities: TaPriority[] } {
  const was = current.taDecisions ?? [];
  const taDecisions = TA_ORDER.filter((t) => (t === value ? !was.includes(t) : was.includes(t)));
  const pendingOff = value === 'pending' && !taDecisions.includes('pending');
  return { taDecisions, taPriorities: pendingOff ? [] : [...(current.taPriorities ?? [])] };
}

/** Removing one TA decision (a chip's ×): removing "TA pending" also clears the review priorities. */
export function removeTaDecisionChoice(
  current: Pick<CandidateFilters, 'taDecisions' | 'taPriorities'>,
  value: string,
): { taDecisions: TaDecision[]; taPriorities: TaPriority[] } {
  const taDecisions = (current.taDecisions ?? []).filter((t) => t !== value);
  return { taDecisions, taPriorities: value === 'pending' ? [] : [...(current.taPriorities ?? [])] };
}

/** Lead lanes (0218), in the control's order. */
export const LEAD_LANE_ORDER = ['warm', 'cold'] as const satisfies readonly LeadLane[];

/** The control's and the chip's words for a lane. */
export const LEAD_LANE_LABEL: Readonly<Record<LeadLane, string>> = {
  warm: 'Warm · Hello Christy',
  cold: 'Cold · New Lead',
};

/** The row's and the header's short word for a lane, or null for none. */
export function leadLaneShort(lane: string | null | undefined): string | null {
  return lane === 'warm' ? 'Warm' : lane === 'cold' ? 'Cold' : null;
}

export const LEAD_UNAVAILABLE_NOTE = 'Lead types are not available right now, so the Lead type filter is not applied.';

/** Whether the loaded rows carry the lane (0218): on every row or on none. */
export function rowsCarryLeadLane(rows: ReadonlyArray<Candidate>): boolean {
  return rows.length > 0 && rows.every((row) => 'lead_lane' in row);
}

/** The lane counts the legacy way: `all` the rows given, then each lane. */
export function leadLaneCounts(rows: ReadonlyArray<Candidate>): { all: number; warm: number; cold: number } {
  const out = { all: rows.length, warm: 0, cold: 0 };
  for (const row of rows) if (row.lead_lane === 'warm' || row.lead_lane === 'cold') out[row.lead_lane] += 1;
  return out;
}

const RESUME_REVIEW_SET = new Set<string>(RESUME_REVIEW_ORDER);
const INTAKE_TYPE_SET = new Set<string>(INTAKE_TYPE_ORDER);

export interface CandidateFilters {
  /** Selected statuses (empty = all). */
  statuses: string[];
  /** Selected assessment recommendations (empty = all). */
  recommendations: string[];
  /**
   * Selected resume-review states (empty = all). Purely additive: it narrows
   * which rows are shown and never touches the status vocabulary, its order,
   * or its counts.
   */
  resumeReview: string[];
  /** Selected intake types (empty = all). Additive, like `resumeReview`. */
  intakeType: string[];
  /** When true, restrict to shells still being read. Additive, like `resumeReview`. */
  arriving: boolean;
  /** When true, restrict to candidates with a latest assessment score. */
  assessed: boolean;
  /** Selected role id, or null for all roles. */
  roleId: string | null;
  /**
   * Ashby job state scope (`active` | `paused`). No longer read from the address (the box is
   * gone, owner 2026-12-16), so always null from `parseCandidateFilters`.
   */
  jobState: AshbyJobState | null;
  /** Selected Ashby job (mapping id), or null for all jobs. Client-side. */
  jobId: string | null;
  /**
   * 0171: Reviewed / Not reviewed, on the candidate's latest phone screening, or null for all. Client-side,
   * and AND-ed with every other filter. Optional, so a filter object written before it stays valid.
   */
  review?: ReviewState | null;
  /**
   * 0183: the rubric filter's ticked ratings, per metric of the chosen job's agent (rubricFilter.ts).
   * Optional, so a filter object written before it stays valid.
   */
  rubric?: RubricSelection;
  /**
   * 0198: the ticked TA decisions (empty or absent = all). Optional, so a filter object written before
   * it stays valid. Applied only when the caller says the rows carry the field (`taAvailable`).
   */
  taDecisions?: TaDecision[];
  /**
   * The chosen candidate groups (empty or absent = all), in the bar's order. Optional, so a
   * filter object written before it stays valid.
   */
  groups?: CandidateGroup[];
  /** Date added (the Date column's day), or null / absent for any time. */
  added?: DateFilter | null;
  /** Scorecard date (when Christy scored the shown recommendation), or null / absent for any time. */
  scored?: DateFilter | null;
  /** The lead lane (0218), or null / absent for every lead. */
  lead?: LeadLane | null;
  /** One candidate bucket's id (0227), or null / absent for every candidate. Server list only. */
  bucket?: string | null;
  /**
   * 0244 (M058): the ticked review priorities (empty or absent = all). Optional, so a filter object written
   * before it stays valid. Narrows TA pending to those bands; applied only when the caller says the rows
   * carry the field (`priorityAvailable`).
   */
  taPriorities?: TaPriority[];
  /**
   * Normalized free-text search (`''` = none). Client-side only; see
   * `matchesCandidateSearch`. `matchesCandidateFilters` deliberately ignores
   * it so the two predicates stay independently testable.
   */
  query: string;
}

/** Longest search the URL contract keeps, in code points. */
export const CANDIDATE_QUERY_MAX = 100;

/**
 * Canonical form of a search query: trimmed, inner whitespace runs collapsed
 * to one space, capped at `CANDIDATE_QUERY_MAX` code points (never splitting
 * a surrogate pair). `null` / whitespace-only is `''`.
 */
export function normalizeCandidateQuery(raw: string | null | undefined): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  return Array.from(collapsed).slice(0, CANDIDATE_QUERY_MAX).join('').trim();
}

export const EMPTY_CANDIDATE_FILTERS: CandidateFilters = {
  statuses: [],
  recommendations: [],
  resumeReview: [],
  intakeType: [],
  arriving: false,
  assessed: false,
  roleId: null,
  jobState: null,
  jobId: null,
  query: '',
};

/** The only form a `job` param is accepted in: a canonical lower-case uuid. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Normalize a candidate's status to a known key ('new' when missing). */
export function normalizeStatus(status: string | null | undefined): string {
  const s = (status ?? 'new').trim();
  return s || 'new';
}

/** Parse filters from URL search params. Unknown values are dropped (truthful). */
export function parseCandidateFilters(params: URLSearchParams): CandidateFilters {
  const rawStatus = params.get('status');
  const statuses = rawStatus
    ? STATUS_FILTER_ORDER.filter((s) =>
        rawStatus.split(',').map((x) => x.trim()).filter((x) => STATUS_FILTER_SET.has(x)).includes(s),
      )
    : [];
  const rawRec = params.get('recommendation');
  const recommendations = rawRec
    ? RECOMMENDATION_ORDER.filter((r) =>
        rawRec.split(',').map((x) => x.trim()).filter((x) => RECOMMENDATION_SET.has(x)).includes(r),
      )
    : [];
  const rawResume = params.get('resume');
  const resumeReview = rawResume
    ? RESUME_REVIEW_ORDER.filter((r) =>
        rawResume.split(',').map((x) => x.trim()).filter((x) => RESUME_REVIEW_SET.has(x)).includes(r),
      )
    : [];
  const rawIntake = params.get('intake');
  const intakeType = rawIntake
    ? INTAKE_TYPE_ORDER.filter((t) =>
        rawIntake.split(',').map((x) => x.trim()).filter((x) => INTAKE_TYPE_SET.has(x)).includes(t),
      )
    : [];
  const roleId = params.get('role');
  const rawJob = params.get('job');
  const rawReview = params.get('review');
  const rubric = parseRubricParam(params.get('rubric'));
  const rawTa = params.get('ta');
  const taDecisions = rawTa
    ? TA_ORDER.filter((t) => rawTa.split(',').map((x) => x.trim()).filter((x) => TA_SET.has(x)).includes(t))
    : [];
  const groups = parseGroups(params.get('group'));
  const added = parseDateFilter(params.get('added'));
  const scored = parseDateFilter(params.get('scored'));
  const lead = params.get('lead');
  const rawBucket = params.get('bucket')?.trim().toLowerCase() ?? '';
  const rawPriority = params.get('priority');
  const taPriorities = rawPriority
    ? TA_PRIORITY_ORDER.filter((p) => rawPriority.split(',').map((x) => x.trim()).includes(p))
    : [];
  return {
    statuses: [...statuses],
    recommendations: [...recommendations],
    resumeReview: [...resumeReview],
    intakeType: [...intakeType],
    arriving: params.get('arriving') === '1',
    assessed: params.get('assessed') === '1',
    roleId: roleId && roleId.trim() ? roleId.trim() : null,
    // `ashby` is not read any more (see the header): an old link opens the full list.
    jobState: null,
    jobId: rawJob && CANONICAL_UUID.test(rawJob) ? rawJob : null,
    // Only when asked for, so every filter object read from an older link is exactly as it was.
    ...(rawReview === 'reviewed' || rawReview === 'not_reviewed' ? { review: rawReview } : {}),
    ...(rubric.length > 0 ? { rubric } : {}),
    ...(taDecisions.length > 0 ? { taDecisions: [...taDecisions] } : {}),
    ...(groups.length > 0 ? { groups } : {}),
    ...(added ? { added } : {}),
    ...(scored ? { scored } : {}),
    ...(lead === 'warm' || lead === 'cold' ? { lead } : {}),
    ...(CANONICAL_UUID.test(rawBucket) ? { bucket: rawBucket } : {}),
    ...(taPriorities.length > 0 ? { taPriorities: [...taPriorities] } : {}),
    query: normalizeCandidateQuery(params.get('q')),
  };
}

/** Build URL search params from filters (stable, canonical order). */
export function buildCandidateSearch(filters: CandidateFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.statuses.length > 0) {
    params.set('status', STATUS_FILTER_ORDER.filter((s) => filters.statuses.includes(s)).join(','));
  }
  if (filters.recommendations.length > 0) {
    params.set(
      'recommendation',
      RECOMMENDATION_ORDER.filter((r) => filters.recommendations.includes(r)).join(','),
    );
  }
  if (filters.resumeReview.length > 0) {
    params.set(
      'resume',
      RESUME_REVIEW_ORDER.filter((r) => filters.resumeReview.includes(r)).join(','),
    );
  }
  if (filters.intakeType.length > 0) {
    params.set(
      'intake',
      INTAKE_TYPE_ORDER.filter((t) => filters.intakeType.includes(t)).join(','),
    );
  }
  if (filters.arriving) params.set('arriving', '1');
  if (filters.assessed) params.set('assessed', '1');
  if (filters.roleId) params.set('role', filters.roleId);
  if (filters.jobState) params.set('ashby', filters.jobState);
  // After every older key, so each pre-existing canonical href is unchanged.
  if (filters.jobId) params.set('job', filters.jobId);
  // 0171, after the older keys for the same reason.
  if (filters.review) params.set('review', filters.review);
  // 0183, after the older keys for the same reason.
  const rubric = formatRubricParam(filters.rubric ?? []);
  if (rubric) params.set('rubric', rubric);
  // 0198, after the older keys for the same reason.
  if ((filters.taDecisions?.length ?? 0) > 0) {
    params.set('ta', TA_ORDER.filter((t) => filters.taDecisions!.includes(t)).join(','));
  }
  // 2026-12-16, after the older keys for the same reason.
  if ((filters.groups?.length ?? 0) > 0) {
    params.set('group', CANDIDATE_GROUP_ORDER.filter((g) => filters.groups!.includes(g)).join(','));
  }
  if (filters.added) params.set('added', formatDateFilter(filters.added));
  if (filters.scored) params.set('scored', formatDateFilter(filters.scored));
  // 0218, after the older keys for the same reason.
  if (filters.lead) params.set('lead', filters.lead);
  // 0227, after the older keys for the same reason.
  if (filters.bucket) params.set('bucket', filters.bucket);
  // 0244, after the older keys for the same reason.
  if ((filters.taPriorities?.length ?? 0) > 0) {
    params.set('priority', TA_PRIORITY_ORDER.filter((p) => filters.taPriorities!.includes(p)).join(','));
  }
  // LAST, so every pre-existing canonical href is byte-identical.
  const query = normalizeCandidateQuery(filters.query);
  if (query) params.set('q', query);
  return params;
}

/** Build an href to the Candidates page with the given filters applied. */
export function candidatesHref(filters: Partial<CandidateFilters> = {}): string {
  const params = buildCandidateSearch({
    ...EMPTY_CANDIDATE_FILTERS,
    ...filters,
  });
  const qs = params.toString();
  return qs ? `/candidates?${qs}` : '/candidates';
}

/**
 * Client-side status and group predicate (role is filtered server-side). Keyed by the
 * DISPLAY status, so `queued` no longer includes a candidate whose phone
 * cycle ended with no answer, and `abandoned_no_answer` selects exactly them. With groups
 * chosen, a status narrows Disconnected only (candidateGroupView.ts).
 */
export function matchesCandidateStatus(candidate: Candidate, filters: CandidateFilters): boolean {
  return matchesGroupAndStatus(candidate, filters.groups ?? [], filters.statuses);
}

/**
 * Full client-side predicate: status + recommendation + assessed. Role is
 * filtered server-side; the free-text `query` is applied separately by
 * `matchesCandidateSearch` and ignored here. Recommendation/assessed use the
 * list-enriched latest_recommendation / latest_score fields.
 */
export function matchesCandidateFilters(
  candidate: Candidate,
  filters: CandidateFilters,
  /**
   * The chosen job's agent (role) and its metrics' current definitions: the only rubric a ticked rating is
   * read against (0183). `taAvailable`: the rows carry `ta_decision` (0198); without it a ticked TA
   * decision is not applied (the page shows it as not available). `priorityAvailable`: the rows carry
   * `ta_priority` (0244); without it a ticked review priority is not applied, said the same way.
   */
  context: {
    rubricScope?: RubricScope | null;
    taAvailable?: boolean;
    priorityAvailable?: boolean;
    /** The clock the date presets are read with (default: now). */
    now?: number;
    /** The rows carry `scorecard_at`; without it a Scorecard date filter is not applied (default true). */
    scoredAvailable?: boolean;
  } = {},
): boolean {
  if (!matchesCandidateStatus(candidate, filters)) return false;
  if (filters.added && !matchesDateFilter(candidateAddedAt(candidate), filters.added, context.now)) return false;
  if (filters.scored && context.scoredAvailable !== false && !matchesDateFilter(candidate.scorecard_at, filters.scored, context.now)) {
    return false;
  }
  if (
    filters.recommendations.length > 0 &&
    !(candidate.latest_recommendation && filters.recommendations.includes(candidate.latest_recommendation))
  ) {
    return false;
  }
  if (
    filters.resumeReview.length > 0 &&
    !(candidate.resume_review && filters.resumeReview.includes(candidate.resume_review))
  ) {
    return false;
  }
  if (
    filters.intakeType.length > 0 &&
    !(candidate.intake_type && filters.intakeType.includes(candidate.intake_type))
  ) {
    return false;
  }
  if (filters.arriving && !isInFlightShell(candidate)) return false;
  if (filters.assessed && candidate.latest_score == null) return false;
  // 0171: a candidate with nothing to review (null) is in neither Reviewed nor Not reviewed.
  if (filters.review && candidate.review_state !== filters.review) return false;
  // 0183: every ticked metric must fit (rubricFilter.ts); no job, no rating, another role's rubric or an
  // earlier definition of the metric never fits.
  if (!matchesRubricFilter(candidate, filters.rubric ?? [], context.rubricScope)) return false;
  // 0198: a row with no TA decision (none shown, or not tracked in Ashby) is in none of the three.
  // 0244: a review priority narrows TA pending to its bands and implies TA pending; a candidate who is not
  // TA pending matches only through a ticked TA decision. The server's rule (0244 truth table) exactly.
  const T = context.taAvailable ? (filters.taDecisions ?? []) : [];
  const P = context.priorityAvailable ? (filters.taPriorities ?? []) : [];
  if (T.length > 0 || P.length > 0) {
    if (candidate.ta_decision === 'pending') {
      if (!(T.includes('pending') || P.length > 0)) return false;
      if (P.length > 0 && !(candidate.ta_priority && P.includes(candidate.ta_priority))) return false;
    } else if (!(candidate.ta_decision && T.includes(candidate.ta_decision))) return false;
  }
  return true;
}

/**
 * Where the reader is in the list: page, rows per page and sort.
 *
 * Kept apart from `CandidateFilters` because it answers a different question,
 * and because a change of filter must drop the page and keep the rest. It goes in
 * the same URL, so a trip to a candidate and back lands on the same rows. The
 * defaults print nothing, so every existing href stays byte-identical.
 */
export type CandidateSortKey = 'score' | 'date';

export interface CandidateListView {
  page: number;
  size: PageSize;
  sort: CandidateSortKey | null;
  dir: 'asc' | 'desc';
}

export const DEFAULT_CANDIDATE_VIEW: CandidateListView = { page: 1, size: 10, sort: null, dir: 'desc' };

export function parseCandidateListView(params: URLSearchParams): CandidateListView {
  const page = Number(params.get('page'));
  const size = Number(params.get('size'));
  const rawSort = params.get('sort');
  // `waiting` (the Date column's name before 2026-12-15) is no sort now: an old link opens unsorted.
  const sort = rawSort === 'score' || rawSort === 'date' ? rawSort : null;
  return {
    page: Number.isInteger(page) && page > 0 ? page : 1,
    size: (PAGE_SIZES as readonly number[]).includes(size) ? (size as PageSize) : 10,
    sort,
    dir: sort !== null && params.get('dir') === 'asc' ? 'asc' : 'desc',
  };
}

/** Add the view to a filter search. LAST, so a filter href is unchanged by it. */
export function applyCandidateListView(params: URLSearchParams, view: CandidateListView): URLSearchParams {
  const next = new URLSearchParams(params);
  if (view.sort) {
    next.set('sort', view.sort);
    if (view.dir === 'asc') next.set('dir', 'asc');
  }
  if (view.size !== 10) next.set('size', String(view.size));
  if (view.page > 1) next.set('page', String(view.page));
  return next;
}

/**
 * The first direction a column sorts in; the second press flips it, the third
 * hands the order back. The Date column starts oldest first: newest first is
 * already the list's own order, so a first press that kept it would change
 * nothing on page 1, or, while an import is arriving, would put the nameless
 * rows still being read above every named one.
 */
export const FIRST_SORT_DIR: Readonly<Record<CandidateSortKey, 'asc' | 'desc'>> = { score: 'desc', date: 'asc' };

/**
 * When the candidate was added (their `created_at`), for every candidate
 * whatever the status: the list's Date column (status-key.ts addedAtOf, the
 * same rule the server's read model stores). Null only when it is not a time.
 */
export function candidateAddedAt(candidate: Candidate): string | null {
  return addedAtOf(candidate.created_at);
}

/** "22 min", "5 h", "6 d". Under a minute reads "Just now", never a bare 0. */
export function formatWaiting(since: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(since)) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

/**
 * A shell still being read: no name yet, and either its resume in progress or a
 * phone intake, which has no resume (the API gives it a null resume review) and
 * stays nameless until the Ashby profile is read. These arrive in batches and
 * would otherwise fill page 1 with identical rows for as long as an import takes.
 */
export function isInFlightShell(candidate: Candidate): boolean {
  if (candidate.name?.trim()) return false;
  return candidate.resume_review === 'processing' || candidate.intake_type === 'phone_parsing';
}

/**
 * The rows in the order the view asks for.
 *
 * With no sort chosen the API's order stands, except that shells being read go
 * after the named candidates: page 1 starts at someone, and the summary row above
 * the table says how many are arriving. Nothing is left out, so a shell that is
 * stuck is still in the list and still counted.
 *
 * A sort puts rows with nothing to sort by last in either direction, because a
 * candidate with no score is not the lowest or the highest.
 */
export function orderCandidates(
  rows: ReadonlyArray<Candidate>,
  view: Pick<CandidateListView, 'sort' | 'dir'>,
  { keepArrivals = false }: { keepArrivals?: boolean } = {},
): Candidate[] {
  if (view.sort === null) {
    if (keepArrivals) return [...rows];
    return [...rows.filter((c) => !isInFlightShell(c)), ...rows.filter(isInFlightShell)];
  }
  const keyOf = (c: Candidate): number | null => {
    if (view.sort === 'score') return c.latest_score ?? null;
    // By the date added: ascending is oldest first, descending newest first.
    const added = candidateAddedAt(c);
    return added === null ? null : Date.parse(added);
  };
  const direction = view.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const [x, y] = [keyOf(a), keyOf(b)];
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return (x - y) * direction;
  });
}

/** True when any filter is active. */
export function hasActiveFilters(filters: CandidateFilters): boolean {
  return (
    filters.statuses.length > 0 ||
    filters.recommendations.length > 0 ||
    filters.resumeReview.length > 0 ||
    filters.intakeType.length > 0 ||
    filters.arriving ||
    filters.assessed ||
    filters.roleId !== null ||
    filters.jobState !== null ||
    filters.jobId !== null ||
    (filters.review ?? null) !== null ||
    (filters.rubric?.length ?? 0) > 0 ||
    (filters.taDecisions?.length ?? 0) > 0 ||
    (filters.groups?.length ?? 0) > 0 ||
    Boolean(filters.added) ||
    Boolean(filters.scored) ||
    Boolean(filters.lead) ||
    Boolean(filters.bucket) ||
    (filters.taPriorities?.length ?? 0) > 0 ||
    filters.query !== ''
  );
}

/**
 * The obvious next recruiter action for a candidate, by status (pass the
 * DISPLAY key, `candidateStatusKey`). Keeps the list actionable without
 * inventing data — purely a restatement of status. The phone-outcome keys are
 * never emphasised: a rescreen is an interviewer action on the profile, not a
 * list button.
 */
export function candidateNextAction(status: string | null | undefined): {
  label: string;
  emphasis: boolean;
} {
  switch (normalizeStatus(status)) {
    case 'new':
      return { label: 'Start screening', emphasis: true };
    case 'queued':
      return { label: 'In process, waiting for the phone screen', emphasis: false };
    case 'screening':
      return { label: 'Screening in progress', emphasis: false };
    case 'screened':
      return { label: 'Review', emphasis: true };
    case 'advanced':
      return { label: 'Advanced', emphasis: false };
    case 'rejected':
      return { label: 'Rejected', emphasis: false };
    case 'consent_declined':
      return { label: 'Consent declined', emphasis: false };
    case 'abandoned_no_answer':
      return { label: 'No answer after every attempt', emphasis: false };
    case 'abandoned_hung_up':
      return { label: 'Hung up before consent, 3 times in a row', emphasis: false };
    case 'phone_failed':
      return { label: 'Phone screen failed', emphasis: false };
    case 'screening_abandoned':
      // Never requeued (owner decision): a rescreen is an interviewer action
      // on the profile, which recommends one for this evidence.
      return { label: 'Dropped before screening', emphasis: false };
    case 'wrong_number':
      return { label: 'Wrong number', emphasis: false };
    case 'opted_out':
      return { label: 'Opted out', emphasis: false };
    case 'phone_cancelled':
      return { label: 'Phone screen cancelled', emphasis: false };
    default:
      return { label: 'Open profile', emphasis: false };
  }
}

/**
 * Count candidates per DISPLAY status, in canonical funnel order, keeping only
 * statuses actually present. Each entry carries its status key so callers can
 * build drill-down links. Derived purely from the list — never fabricated.
 */
export function candidateFunnel(
  candidates: ReadonlyArray<Candidate>,
): Array<{ status: string; label: string; value: number }> {
  const counts = new Map<string, number>();
  for (const c of candidates) {
    const key = candidateStatusKey(c);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ordered = [
    ...CANDIDATE_STATUS_ORDER.filter((s) => counts.has(s)),
    // Any unknown statuses last, alphabetized, still truthful.
    ...[...counts.keys()].filter((s) => !STATUS_SET.has(s)).sort(),
  ];
  return ordered.map((status) => ({
    status,
    label: candidateStatusLabel(status),
    value: counts.get(status) ?? 0,
  }));
}

/**
 * The Filters panel's "Stage" column (owner-approved picture "Filter A", 2026-12-10): every status the
 * list knows, in four groups by what it asks of a recruiter, with the headings the owner saw. The
 * groups follow the status colour families (`candidateStatusMark`, status.ts): moving is In progress,
 * ready is Ready, unresolved and danger are Needs a look, closed is Ended. A status added later that is
 * not listed here falls into the group of its family (`statusStageGroup`).
 */
export interface StatusStageGroup {
  id: 'in_progress' | 'ready' | 'needs_a_look' | 'ended';
  label: string;
  statuses: readonly string[];
}

export const STATUS_STAGE_GROUPS: readonly StatusStageGroup[] = [
  { id: 'in_progress', label: 'In progress', statuses: ['new', 'queued', 'screening'] },
  { id: 'ready', label: 'Ready', statuses: ['screened', 'advanced'] },
  { id: 'needs_a_look', label: 'Needs a look', statuses: ['abandoned_no_answer', 'abandoned_hung_up', 'phone_failed', 'screening_abandoned', 'wrong_number'] },
  { id: 'ended', label: 'Ended', statuses: ['rejected', 'consent_declined', 'opted_out', 'phone_cancelled'] },
];

/** The group a status sits in: its listed group, else the group of its colour family. */
export function statusStageGroup(status: string): StatusStageGroup['id'] {
  const listed = STATUS_STAGE_GROUPS.find((group) => group.statuses.includes(status));
  if (listed) return listed.id;
  const mark = candidateStatusMark(status);
  if (mark.startsWith('moving')) return 'in_progress';
  if (mark.startsWith('ready')) return 'ready';
  if (mark.startsWith('closed')) return 'ended';
  return 'needs_a_look';
}

/**
 * The statuses the panel offers, in order: the same rule the status bar's toggles had. "Abandoned: no
 * answer" is always offered; the other phone outcomes only when a loaded candidate has one, or a link
 * selected it.
 */
export function offeredStatuses(counts: ReadonlyMap<string, number>, selected: readonly string[]): string[] {
  return CANDIDATE_STATUS_ORDER.filter(
    (status) =>
      status === 'abandoned_no_answer'
      || !PHONE_OUTCOME_STATUS_KEYS.has(status)
      || (counts.get(status) ?? 0) > 0
      || selected.includes(status),
  );
}

/**
 * How many choices the Filters panel holds: groups, statuses, recommendations, TA decisions, intake, resume,
 * the lead type, each ticked rubric metric once, and the review priority (0244) once for any ticked.
 */
export function panelFilterCount(filters: CandidateFilters): number {
  return (filters.groups?.length ?? 0) + filters.statuses.length + filters.recommendations.length + filters.intakeType.length
    + filters.resumeReview.length + (filters.rubric?.length ?? 0) + (filters.taDecisions?.length ?? 0) + (filters.lead ? 1 : 0)
    + ((filters.taPriorities?.length ?? 0) > 0 ? 1 : 0);
}

/**
 * The TA group's counts (0198), the page's way: per recommendation, over the scoped candidates the
 * recommendation filter keeps, the three decisions and `untracked` (a shown recommendation with no
 * tracked Ashby application). Per recommendation the four add up to its count. Every recommendation is
 * present (zeros for one the filter leaves out), as the server's facets answer it.
 */
export type TaCounts = Record<'accepted' | 'rejected' | 'pending' | 'untracked', number>;

export function taDecisionCounts(
  candidates: ReadonlyArray<Candidate>,
  recommendations: readonly string[],
): Record<RecommendationKey, TaCounts> {
  const out = Object.fromEntries(
    RECOMMENDATION_ORDER.map((r) => [r, { accepted: 0, rejected: 0, pending: 0, untracked: 0 }]),
  ) as Record<RecommendationKey, TaCounts>;
  for (const c of candidates) {
    const rec = c.latest_recommendation;
    if (!rec || !RECOMMENDATION_SET.has(rec)) continue;
    if (recommendations.length > 0 && !recommendations.includes(rec)) continue;
    const ta = c.ta_decision && TA_SET.has(c.ta_decision) ? c.ta_decision : 'untracked';
    out[rec as RecommendationKey][ta] += 1;
  }
  return out;
}

/** The TA group's totals over the ticked recommendations (all three when none is ticked). */
export function taDecisionTotals(
  counts: Readonly<Record<string, TaCounts>> | null | undefined,
  recommendations: readonly string[],
): TaCounts & { all: number } {
  const recs = recommendations.length > 0 ? recommendations : RECOMMENDATION_ORDER;
  const sum = { accepted: 0, rejected: 0, pending: 0, untracked: 0, all: 0 };
  for (const r of recs) {
    const g = counts?.[r];
    if (!g) continue;
    sum.accepted += g.accepted;
    sum.rejected += g.rejected;
    sum.pending += g.pending;
    sum.untracked += g.untracked;
  }
  sum.all = sum.accepted + sum.rejected + sum.pending + sum.untracked;
  return sum;
}
