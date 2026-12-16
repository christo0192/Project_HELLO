/**
 * The candidate GROUP: the eight buckets of the Candidates page's colour bar, its
 * filter and the row badge (owner, 2026-12-16).
 *
 * ONE implementation in TWO byte-identical copies, because the API and the web
 * build and deploy separately and neither may import the other's source:
 *   app/web/src/components/talent/candidate-group.ts   (the page: bar, badge, filter)
 *   app/api/src/lib/candidate-facts/candidate-group.ts (the list read model's refresher)
 * candidate-facts-candidate-group.test.ts (API) fails the moment the two differ by
 * one byte, and both packages test the cases in candidate-group.cases.json (web
 * folder). Edit one, copy it over the other. No imports, no enums, no parameter
 * properties: it must compile under both packages' settings.
 *
 * Exactly one group per candidate. The first rule that matches wins:
 * 1. Where the application stands in Ashby (the application the row shows, the
 *    same one as its Ashby job and TA decision), when it is NOT archived:
 *    `hired` (application status Hired, or Reference Check itself or any later
 *    stage of the plan; owner, 2026-12-16: "reference check and further is
 *    hired") -> hired; `advanced` (a stage after Hello Christy and before
 *    Reference Check) -> advanced. Still in or before Hello Christy goes on. A
 *    stored status `advanced` (not archived) -> advanced.
 * 2. Christy's recommendation: advance / hold / reject -> select / borderline /
 *    reject. A stored status `rejected` -> reject. An archived application comes
 *    back here: "Advanced" shows only people still moving forward.
 * 3. The status key: `abandoned_no_answer` -> no_response. new / queued /
 *    screening / screened (no verdict yet) -> in_process, EXCEPT when the
 *    application is archived in Ashby: nothing more will happen, so it is
 *    disconnected with the sub-status `archived_unscreened`.
 * 4. Everything else, unknown keys included -> disconnected, the status key being
 *    its sub-status.
 *
 * Viewers' rows carry no phone reason, so the read model stores a second group
 * computed from `status_key_viewer` (a hung-up cycle reads no_response for them).
 */

/** The eight groups, in the order the bar, its entries and the filter show them. */
export const CANDIDATE_GROUP_ORDER = [
  'in_process',
  'select',
  'borderline',
  'reject',
  'no_response',
  'disconnected',
  'advanced',
  'hired',
] as const;

export type CandidateGroup = (typeof CANDIDATE_GROUP_ORDER)[number];

/** The words staff see for each group. */
export const CANDIDATE_GROUP_LABEL: Readonly<Record<CandidateGroup, string>> = {
  in_process: 'In process',
  select: 'Select',
  borderline: 'Borderline',
  reject: 'Reject',
  no_response: 'No response',
  disconnected: 'Disconnected',
  advanced: 'Advanced',
  hired: 'Hired',
};

/**
 * Where the application stands in Ashby, worked out by the server from the stage
 * catalog: `christy_or_before` (in or before Hello Christy), `advanced` (after
 * Hello Christy and before Reference Check), `hired` (status Hired, or Reference
 * Check or any later stage), `archived` (archived in Ashby), or null (no Ashby
 * application, or its stage is unknown).
 */
export type AshbyPosition = 'christy_or_before' | 'advanced' | 'hired' | 'archived' | null;

/** What the group is computed from. */
export interface CandidateGroupInput {
  /** The stored candidates.status. */
  status: unknown;
  /** The display status key (status-key.ts), or the viewer's key for a viewer's group. */
  status_key: unknown;
  /** Christy's latest recommendation: advance | hold | reject, or null. */
  latest_recommendation: unknown;
  ashby_position: unknown;
}

export interface CandidateGroupResult {
  group: CandidateGroup;
  /** The disconnected sub-status; null for every other group. */
  sub: string | null;
}

/** Christy's recommendation to its group. Anything else is no verdict. */
export const RECOMMENDATION_GROUP: Readonly<Record<string, CandidateGroup>> = {
  advance: 'select',
  hold: 'borderline',
  reject: 'reject',
};

/** Status keys still on their way to a verdict: in process unless the application is archived. */
export const IN_PROCESS_STATUS_KEYS: ReadonlySet<string> = new Set(['new', 'queued', 'screening', 'screened']);

/** The sub-status of a candidate archived in Ashby before any verdict. */
export const ARCHIVED_UNSCREENED_SUB = 'archived_unscreened';

/**
 * The words for each disconnected sub-status. A key not listed here is shown
 * through its own words (`disconnectedSubLabel`).
 */
export const DISCONNECTED_SUB_LABEL: Readonly<Record<string, string>> = {
  abandoned_hung_up: 'Hung up',
  phone_failed: 'Phone screen failed',
  screening_abandoned: 'Dropped before screening',
  opted_out: 'Opted out',
  phone_cancelled: 'Phone screen cancelled',
  wrong_number: 'Wrong number',
  consent_declined: 'Consent declined',
  stage_conflict: 'Not called: moved between New Lead and Hello Christy',
  archived_unscreened: 'Archived before screening',
};

/** The words for a disconnected sub-status: the known label, else the key in plain words. */
export function disconnectedSubLabel(sub: string | null | undefined): string {
  const key = typeof sub === 'string' ? sub.trim() : '';
  if (key === '') return 'Other';
  if (Object.prototype.hasOwnProperty.call(DISCONNECTED_SUB_LABEL, key)) return DISCONNECTED_SUB_LABEL[key];
  const words = key.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** True for one of the eight group names. */
export function isCandidateGroup(value: unknown): value is CandidateGroup {
  return typeof value === 'string' && (CANDIDATE_GROUP_ORDER as readonly string[]).indexOf(value) >= 0;
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function candidateGroupOf(c: CandidateGroupInput): CandidateGroupResult {
  const position = trimmed(c.ashby_position);
  const archived = position === 'archived';
  const status = trimmed(c.status) || 'new';
  // 1. Still moving forward in Ashby.
  if (position === 'hired') return { group: 'hired', sub: null };
  if (position === 'advanced') return { group: 'advanced', sub: null };
  if (!archived && status === 'advanced') return { group: 'advanced', sub: null };
  // 2. Christy's verdict, or a person's rejection.
  const rec = trimmed(c.latest_recommendation);
  if (Object.prototype.hasOwnProperty.call(RECOMMENDATION_GROUP, rec)) return { group: RECOMMENDATION_GROUP[rec], sub: null };
  if (status === 'rejected') return { group: 'reject', sub: null };
  // 3. The call result.
  const key = trimmed(c.status_key) || 'new';
  if (key === 'abandoned_no_answer') return { group: 'no_response', sub: null };
  // An archived application whose stored status is still `advanced` (moved on
  // by a person, then archived, no verdict) has nothing more coming either.
  if (IN_PROCESS_STATUS_KEYS.has(key) || key === 'advanced') {
    return archived ? { group: 'disconnected', sub: ARCHIVED_UNSCREENED_SUB } : { group: 'in_process', sub: null };
  }
  // 4. Every other ending, unknown keys included.
  return { group: 'disconnected', sub: key };
}
