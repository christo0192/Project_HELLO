/**
 * The Candidates page's filters in words: the ONE place that words them. The page's "Active filters" chips
 * are drawn from it, and a bucket that fills itself says its saved filters with the same words ("Fills
 * itself: Added: Last 7 days; Job: Sales Advisor"), on the Candidates page before it is saved and on the
 * bucket page after.
 *
 * Each word carries what it stands for (`id`), so the page can hang the chip's remove action on it.
 */

import type { LeadLane, ReviewState } from '../../types';
import type { AshbyJobState } from '../../lib/mapped-roles';
import { REVIEW_WORDS } from '../../lib/review-marks';
import { CANDIDATE_GROUP_LABEL, DISCONNECTED_SUB_ORDER, disconnectedSubLabel, type CandidateGroup } from './candidateGroupView';
import { dateFilterLabel, type DateFilter } from './candidateDates';
import { LEAD_LANE_LABEL, parseCandidateFilters, recommendationLabel, taDecisionLabel, taPriorityLabel } from './candidateFilters';
import { intakeTypeLabel, resumeReviewLabel } from './ResumeReviewBadge';
import { rubricChipLabel, type RubricLevel } from './rubricFilter';
import { candidateStatusLabel } from './status';

export type FilterWordId =
  | { kind: 'query' }
  | { kind: 'group'; value: CandidateGroup }
  | { kind: 'added' }
  | { kind: 'scored' }
  | { kind: 'review' }
  | { kind: 'job' }
  | { kind: 'jobState' }
  | { kind: 'lead' }
  | { kind: 'bucket' }
  | { kind: 'role' }
  | { kind: 'status'; value: string }
  | { kind: 'recommendation'; value: string }
  | { kind: 'ta'; value: string }
  | { kind: 'priority'; value: string }
  | { kind: 'rubric'; value: string }
  | { kind: 'intake'; value: string }
  | { kind: 'resume'; value: string }
  | { kind: 'arriving' }
  | { kind: 'assessed' };

export interface FilterWord {
  /** Unique among the words: a React key. */
  key: string;
  id: FilterWordId;
  label: string;
  /** The chip's remove button name, when it must say more than "Remove filter <label>". */
  removeLabel?: string;
}

export interface FilterWordsInput {
  query?: string;
  groups?: readonly CandidateGroup[];
  added?: DateFilter | null;
  scored?: DateFilter | null;
  review?: ReviewState | null;
  /** A job is applied: its name, or null when it cannot be named. */
  job?: { label: string | null } | null;
  jobState?: AshbyJobState | null;
  lead?: LeadLane | null;
  /** A bucket is applied: the words its chip shows. */
  bucket?: { label: string } | null;
  /** A role is applied: its title, or null when it cannot be named. */
  role?: { title: string | null } | null;
  statuses?: readonly string[];
  recommendations?: readonly string[];
  taDecisions?: readonly string[];
  /** 0244: the ticked review priorities ("High priority" and so on, each removable). */
  taPriorities?: readonly string[];
  rubric?: ReadonlyArray<{ key: string; name: string; levels: readonly RubricLevel[] }>;
  intakeType?: readonly string[];
  resumeReview?: readonly string[];
  arriving?: boolean;
  assessed?: boolean;
}

const isSubStatusKey = (key: string): boolean => DISCONNECTED_SUB_ORDER.includes(key);

/** The filters in words, in the order the chips show them. */
export function candidateFilterWords(input: FilterWordsInput): FilterWord[] {
  const out: FilterWord[] = [];
  const groups = input.groups ?? [];
  if (input.query) out.push({ key: 'query', id: { kind: 'query' }, label: `Search: “${input.query}”` });
  for (const group of groups) {
    out.push({ key: `group-${group}`, id: { kind: 'group', value: group }, label: CANDIDATE_GROUP_LABEL[group] });
  }
  if (input.added) out.push({ key: 'added', id: { kind: 'added' }, label: `Added: ${dateFilterLabel(input.added)}` });
  if (input.scored) out.push({ key: 'scored', id: { kind: 'scored' }, label: `Scorecard: ${dateFilterLabel(input.scored)}` });
  if (input.review) {
    const label = input.review === 'reviewed' ? REVIEW_WORDS.reviewed : REVIEW_WORDS.notReviewed;
    // The chip says what the picture shows; its button still says which group it clears.
    out.push({ key: 'review', id: { kind: 'review' }, label, removeLabel: `Remove filter: Review, ${label}` });
  }
  if (input.job) out.push({ key: 'job', id: { kind: 'job' }, label: input.job.label ? `Job: ${input.job.label}` : 'Job' });
  if (input.jobState) {
    out.push({ key: 'job-state', id: { kind: 'jobState' }, label: input.jobState === 'paused' ? 'Paused jobs' : 'Active jobs' });
  }
  if (input.lead) out.push({ key: 'lead', id: { kind: 'lead' }, label: `Lead type: ${LEAD_LANE_LABEL[input.lead]}` });
  if (input.bucket) out.push({ key: 'bucket', id: { kind: 'bucket' }, label: input.bucket.label });
  if (input.role) out.push({ key: 'role', id: { kind: 'role' }, label: input.role.title ? `Role: ${input.role.title}` : 'Role' });
  for (const s of input.statuses ?? []) {
    // A Disconnected sub-status says so; any other status (an older link) says it is one.
    const label =
      isSubStatusKey(s) && (groups.length === 0 || groups.includes('disconnected'))
        ? `Disconnected: ${disconnectedSubLabel(s)}`
        : `Status: ${candidateStatusLabel(s)}`;
    out.push({ key: `status-${s}`, id: { kind: 'status', value: s }, label });
  }
  for (const r of input.recommendations ?? []) {
    out.push({ key: `rec-${r}`, id: { kind: 'recommendation', value: r }, label: `Rec: ${recommendationLabel(r)}` });
  }
  for (const t of input.taDecisions ?? []) {
    out.push({ key: `ta-${t}`, id: { kind: 'ta', value: t }, label: taDecisionLabel(t) ?? t });
  }
  for (const p of input.taPriorities ?? []) {
    out.push({ key: `priority-${p}`, id: { kind: 'priority', value: p }, label: taPriorityLabel(p) ?? p });
  }
  for (const choice of input.rubric ?? []) {
    out.push({ key: `rubric-${choice.key}`, id: { kind: 'rubric', value: choice.key }, label: rubricChipLabel(choice.name, choice.levels) });
  }
  for (const t of input.intakeType ?? []) {
    out.push({ key: `intake-${t}`, id: { kind: 'intake', value: t }, label: `Intake: ${intakeTypeLabel(t) ?? t}` });
  }
  for (const r of input.resumeReview ?? []) {
    out.push({ key: `resume-${r}`, id: { kind: 'resume', value: r }, label: resumeReviewLabel(r) ?? r });
  }
  if (input.arriving) out.push({ key: 'arriving', id: { kind: 'arriving' }, label: 'Arriving from Ashby' });
  if (input.assessed) out.push({ key: 'assessed', id: { kind: 'assessed' }, label: 'Assessed' });
  return out;
}

/** Words joined into one line: "Added: Last 7 days; Rec: Advance". */
export function filterWordsLine(words: readonly FilterWord[]): string {
  return words.map((w) => w.label).join('; ');
}

export interface SavedFilterNames {
  /** A job's name by its id (undefined: not known yet or not visible). */
  jobLabel?: (id: string) => string | undefined;
  roleTitle?: (id: string) => string | undefined;
  /** A scorecard question's name by its key, within the saved job. */
  rubricName?: (key: string) => string | undefined;
}

/**
 * A saved bucket's filters (its Candidates page address) in the page's own words. The address is read by
 * the page's own reader, so a value the page would not apply is not worded either.
 */
export function savedFilterWords(params: string, names: SavedFilterNames = {}): FilterWord[] {
  const search = new URLSearchParams(params.startsWith('?') ? params.slice(1) : params);
  const f = parseCandidateFilters(search);
  const ashby = search.get('ashby');
  return candidateFilterWords({
    groups: f.groups,
    added: f.added,
    scored: f.scored,
    review: f.review ?? null,
    job: f.jobId ? { label: names.jobLabel?.(f.jobId) ?? null } : null,
    jobState: ashby === 'active' || ashby === 'paused' ? ashby : null,
    lead: f.lead ?? null,
    role: f.roleId ? { title: names.roleTitle?.(f.roleId) ?? null } : null,
    statuses: f.statuses,
    recommendations: f.recommendations,
    taDecisions: f.taDecisions,
    rubric: (f.rubric ?? []).map((c) => ({ key: c.key, name: names.rubricName?.(c.key) ?? c.key, levels: c.levels })),
    intakeType: f.intakeType,
    resumeReview: f.resumeReview,
    arriving: f.arriving,
    assessed: f.assessed,
  });
}
