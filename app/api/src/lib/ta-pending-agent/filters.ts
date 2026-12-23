/**
 * lib/ta-pending-agent/filters.ts — the Candidates page filters the assistant may apply (owner, 2026-12-23).
 *
 * The interpret call may answer `filters: { "<key>": "<value>" }`. Nothing of it reaches the database as the model
 * wrote it: every key must be one of AGENT_FILTER_KEYS (and understood by the list right now), every value is read
 * by the page's own parsers (candidate-list-query.ts parseCandidateListQuery, bucket-rule.ts parseRuleDate), a job
 * must be one of the jobs the user may see, and anything they reject is dropped. Then `ta=pending` is FORCED,
 * whatever the model said: the assistant only ever works on TA-pending candidates.
 *
 * Dates use the page's presets (today, yesterday, 7d, 30d) or `YYYY-MM-DD..YYYY-MM-DD`, worked out in India days
 * exactly as the page does (candidateDates.ts: 7d = today and the six days before it).
 */
import {
  CANDIDATE_STATUS_ORDER,
  candidateListQuerySchema,
  parseCandidateListQuery,
  unsupportedListKeys,
  type CandidateListFilters,
  type CandidateListQueryRaw,
  type CandidateListView,
} from '../candidate-list-query.js';
import { parseRuleDate, RULE_DATE_PRESETS, type RuleDateFilter } from '../bucket-rule.js';
import { CANDIDATE_GROUP_ORDER } from '../candidate-facts/candidate-group.js';

/** A job the user may filter by (the Candidates page's job dropdown: id and saved name). */
export interface AgentJobOption {
  id: string;
  name: string | null;
}

/** The keys the model may set: the page's filters minus the search, the view, the bucket, the role and the rubric. */
export const AGENT_FILTER_KEYS = [
  'job', 'added', 'scored', 'status', 'recommendation', 'lead', 'review', 'group', 'resume', 'intake',
  'arriving', 'assessed', 'priority',
] as const;
export type AgentFilterKey = (typeof AGENT_FILTER_KEYS)[number];

/** The keys usable right now (a list key whose switch is off, such as `priority`, is not). */
export function agentFilterKeys(): AgentFilterKey[] {
  return AGENT_FILTER_KEYS.filter((k) => {
    if (k === 'added' || k === 'scored') return true;
    return unsupportedListKeys({ [k]: '' }).length === 0;
  });
}

/** What each key takes, as the interpret prompt tells the model. */
const VALUE_HELP: Record<AgentFilterKey, string> = {
  job: 'one job id from the JOBS list',
  added: `date the candidate was added: ${RULE_DATE_PRESETS.join(' | ')} | YYYY-MM-DD..YYYY-MM-DD`,
  scored: `date the AI scorecard was made: ${RULE_DATE_PRESETS.join(' | ')} | YYYY-MM-DD..YYYY-MM-DD`,
  status: `comma-separated: ${CANDIDATE_STATUS_ORDER.join(', ')}`,
  recommendation: 'comma-separated AI recommendation: advance (= Select), hold (= Borderline), reject',
  lead: 'cold (New Lead) | warm (Hello Christy)',
  review: 'reviewed | not_reviewed',
  group: `comma-separated: ${CANDIDATE_GROUP_ORDER.join(', ')}`,
  resume: 'comma-separated: processing, needs_review, cancelled',
  intake: 'comma-separated: resume_parsing, phone_parsing',
  arriving: '1 (only candidates still arriving)',
  assessed: '1 (only assessed candidates)',
  priority: 'comma-separated review priority: high, medium, low',
};

export function filterHelpLines(): string[] {
  return agentFilterKeys().map((k) => `${k}: ${VALUE_HELP[k]}`);
}

const LABELS: Record<AgentFilterKey, string> = {
  job: 'Job', added: 'Added', scored: 'Scored', status: 'Status', recommendation: 'AI recommendation', lead: 'Lead type',
  review: 'Review', group: 'Group', resume: 'Resume review', intake: 'Intake', arriving: 'Arriving', assessed: 'Assessed',
  priority: 'Review priority',
};

const PRESET_WORDS: Record<string, string> = { today: 'Today', yesterday: 'Yesterday', '7d': 'Last 7 days', '30d': 'Last 30 days' };
const REC_WORDS: Record<string, string> = { advance: 'Select', hold: 'Borderline', reject: 'Reject' };
const LEAD_WORDS: Record<string, string> = { cold: 'New Lead', warm: 'Hello Christy' };
const words = (values: readonly string[], map: Record<string, string> = {}) =>
  values.map((v) => map[v] ?? v.replace(/_/g, ' ')).join(', ');

/** One applied filter in plain words. */
export interface FilterApplied {
  label: string;
  value: string;
}

/** The cleaned filters: the list's raw keys to send (ta forced elsewhere) and their plain-word labels. */
export interface CleanFilters {
  raw: Partial<Record<keyof CandidateListQueryRaw, string>>;
  applied: FilterApplied[];
}

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;

/** The India day `back` days before the day of `nowMs`, as YYYY-MM-DD. */
export function istDay(nowMs: number, back = 0): string {
  return new Date(nowMs + IST_OFFSET_MS - back * DAY_MS).toISOString().slice(0, 10);
}

/** A page date filter as the list's from / to days (candidateDates.ts PRESET_DAYS). */
export function resolveRuleDate(filter: RuleDateFilter, nowMs: number): { from: string; to: string } {
  if (filter.kind === 'range') return { from: filter.from, to: filter.to };
  const span = { today: [0, 0], yesterday: [1, 1], '7d': [6, 0], '30d': [29, 0] }[filter.preset];
  return { from: istDay(nowMs, span[0]), to: istDay(nowMs, span[1]) };
}

/** The list's reading of one raw key alone; null when it is refused or reads as no filter. */
function readsAsFilter(key: string, value: string): CandidateListFilters | null {
  const schema = candidateListQuerySchema.safeParse({ [key]: value });
  if (!schema.success) return null;
  const parsed = parseCandidateListQuery(schema.data);
  const empty = parseCandidateListQuery({});
  if (!parsed.ok || !empty.ok) return null;
  return JSON.stringify(parsed.filters) === JSON.stringify(empty.filters) ? null : parsed.filters;
}

/**
 * The model's filters, cleaned. Unknown keys, non-string values, values the page's parsers drop, and a job the
 * user may not see are all dropped (never refused: the run goes on with what is left).
 */
export function cleanAgentFilters(input: unknown, jobs: readonly AgentJobOption[], nowMs: number): CleanFilters {
  const out: CleanFilters = { raw: {}, applied: [] };
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return out;
  const allowed = new Set<string>(agentFilterKeys());
  for (const key of AGENT_FILTER_KEYS) {
    if (!allowed.has(key)) continue;
    const rawValue = (input as Record<string, unknown>)[key];
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') continue;
    const value = String(rawValue).trim();
    if (value === '' || value.length > 200 || value.includes('\u0000')) continue;
    if (key === 'added' || key === 'scored') {
      const date = parseRuleDate(value);
      if (!date) continue;
      const { from, to } = resolveRuleDate(date, nowMs);
      out.raw[`${key}_from`] = from;
      out.raw[`${key}_to`] = to;
      out.applied.push({ label: LABELS[key], value: date.kind === 'preset' ? PRESET_WORDS[date.preset] : `${from} to ${to}` });
      continue;
    }
    if (key === 'job') {
      const job = jobs.find((j) => j.id.toLowerCase() === value.toLowerCase());
      if (!job) continue;
      const id = job.id.toLowerCase();
      if (!readsAsFilter('job', id)) continue;
      out.raw.job = id;
      out.applied.push({ label: LABELS.job, value: job.name ?? 'Unnamed job' });
      continue;
    }
    const filters = readsAsFilter(key, value);
    if (!filters) continue;
    const plain = labelValue(key, filters);
    if (plain === null) continue;
    out.raw[key] = value;
    out.applied.push({ label: LABELS[key], value: plain });
  }
  return out;
}

function labelValue(key: AgentFilterKey, f: CandidateListFilters): string | null {
  switch (key) {
    case 'status': return f.statuses.length ? words(f.statuses) : null;
    case 'recommendation': return f.recommendations.length ? words(f.recommendations, REC_WORDS) : null;
    case 'lead': return f.lead ? words([f.lead], LEAD_WORDS) : null;
    case 'review': return f.review ? words([f.review]) : null;
    case 'group': return f.groups && f.groups.length ? words(f.groups) : null;
    case 'resume': return f.resumeReview.length ? words(f.resumeReview) : null;
    case 'intake': return f.intakeType.length ? words(f.intakeType) : null;
    case 'arriving': return f.arriving ? 'Yes' : null;
    case 'assessed': return f.assessed ? 'Yes' : null;
    case 'priority': return f.taPriorities && f.taPriorities.length ? words(f.taPriorities) : null;
    default: return null;
  }
}

/**
 * The list query of one page of a run: the cleaned filters with `ta=pending` FORCED (any `ta` the cleaned filters
 * could carry is overwritten). Null only if the list's own parser refuses the result (it never should).
 */
export function pendingListQuery(clean: CleanFilters, page: number, size: number):
  { filters: CandidateListFilters; view: CandidateListView } | null {
  const raw = { ...clean.raw, ta: 'pending', page: String(page), size: String(size) };
  const schema = candidateListQuerySchema.safeParse(raw);
  if (!schema.success) return null;
  const parsed = parseCandidateListQuery(schema.data);
  if (!parsed.ok) return null;
  return { filters: parsed.filters, view: parsed.view };
}
