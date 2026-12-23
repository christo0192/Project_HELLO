/**
 * The rule of a bucket that fills itself (release 3, migration 0228): the Candidates page's filters, read from
 * the page's own address text (`rule_params`), cleaned, and turned into the rule the database keeps.
 *
 * KEYS. The list's filter keys (LIST_FILTER_KEYS) minus the search (`q`), the view (`page`, `size`, `sort`, `dir`),
 * the bucket filter (`bucket`, 0227) and the four resolved dates (`added_from`, `added_to`, `scored_from`,
 * `scored_to`), plus the page's own date keys `added` and `scored` (`today`, `yesterday`, `7d`, `30d` or
 * `YYYY-MM-DD..YYYY-MM-DD`), read as the page reads them (a copy of web candidateDates.ts parseDateFilter, held
 * to it by bucket-rule.test.ts). A key whose switch is off (`ta` while CANDIDATE_TA_DECISION is off) is not
 * understood, as on the list.
 *
 * DROPPED. The view keys (`page`, `size`, `sort`, `dir`) are dropped unread: they never change who matches.
 *
 * ANSWERS. The bucket filter (`bucket`) is 422 `unsupported_filter` (a rule never holds another bucket). An unknown key is 422 `unsupported_filter` with the keys, as the list answers it. Search text (`q`) is
 * 422 `invalid_rule`: it is candidate personal data and is never saved. A value the list itself refuses (a repeated
 * key, a role that is not a UUID, a NUL) is 400 `invalid_request`. Nothing left after the page's own reading (no
 * filter at all) is 422 `invalid_rule`. The page drops what it cannot read inside a known key, and so does this.
 *
 * The saved address (`rule_params`) is rebuilt here from the cleaned rule in a fixed order; what was sent is never
 * stored. The database cleans the rule again (candidate_bucket_rule_clean) and refuses it with `invalid_rule`.
 */
import {
  LIST_FILTER_KEYS,
  candidateListQuerySchema,
  parseCandidateListQuery,
  unsupportedListKeys,
  type CandidateListFilters,
  type RubricChoice,
} from './candidate-list-query.js';

/**
 * The list keys a rule never takes (the search, the view, the bucket filter, the resolved dates, and the review
 * priority: 0244, M058, a bucket is never filled by priority, and the database refuses the key in a stored rule).
 */
export const RULE_EXCLUDED_LIST_KEYS: readonly string[] = Object.freeze([
  'q', 'page', 'size', 'sort', 'dir', 'bucket', 'added_from', 'added_to', 'scored_from', 'scored_to', 'priority',
]);
/** The view keys: dropped from `rule_params` unread (never refused, never saved). */
export const RULE_DROPPED_VIEW_KEYS = Object.freeze(['page', 'size', 'sort', 'dir'] as const);
/** The page's own date keys, taken in place of the resolved ones. */
export const RULE_DATE_KEYS = ['added', 'scored'] as const;
/** The longest `rule_params` taken, and the longest saved (the database's check). */
export const RULE_PARAMS_MAX = 4096;

/** The keys a rule takes now (a switched-off list key is not one). */
export function bucketRuleKeys(): string[] {
  const listKeys = (LIST_FILTER_KEYS as readonly string[]).filter((k) => !RULE_EXCLUDED_LIST_KEYS.includes(k));
  // A list key the list does not understand right now (its switch is off) is not a rule key either.
  const understood = listKeys.filter((k) => unsupportedListKeys({ [k]: '' }).length === 0);
  return [...understood, ...RULE_DATE_KEYS];
}

// ── The page's date filter (copy of web/src/components/talent/candidateDates.ts parseDateFilter) ──────────

export const RULE_DATE_PRESETS = ['today', 'yesterday', '7d', '30d'] as const;
export type RuleDatePreset = (typeof RULE_DATE_PRESETS)[number];
export type RuleDateFilter = { kind: 'preset'; preset: RuleDatePreset } | { kind: 'range'; from: string; to: string };

const IST_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RANGE = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/;

/** A real calendar day written YYYY-MM-DD (lib/ist-datetime.ts isIstDate). */
function isDay(value: string): boolean {
  if (!IST_DATE.test(value)) return false;
  const [y, m, d] = [Number(value.slice(0, 4)), Number(value.slice(5, 7)), Number(value.slice(8, 10))];
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() + 1 === m && probe.getUTCDate() === d;
}

/** A day of this century (candidateDates.ts isFilterDay). */
function isFilterDay(value: string): boolean {
  return isDay(value) && value.startsWith('20');
}

/** The page's reading of `added=` / `scored=`: a preset, a range, or null for none or anything unreadable. */
export function parseRuleDate(raw: string | null | undefined): RuleDateFilter | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if ((RULE_DATE_PRESETS as readonly string[]).includes(value)) return { kind: 'preset', preset: value as RuleDatePreset };
  const match = RANGE.exec(value);
  if (!match) return null;
  const [, from, to] = match;
  if (!isFilterDay(from) || !isFilterDay(to) || from > to) return null;
  return { kind: 'range', from, to };
}

/** The address value of a date filter (candidateDates.ts formatDateFilter). */
export function formatRuleDate(filter: RuleDateFilter): string {
  return filter.kind === 'preset' ? filter.preset : `${filter.from}..${filter.to}`;
}

// ── The rule ──────────────────────────────────────────────────────────────────────────────────────────

/** A date filter as the database keeps it (0228 candidate_bucket_rule_days). */
export type RuleDays = { preset: RuleDatePreset } | { from: string; to: string };

/** The rule the database keeps (0228 candidate_bucket_rule_clean): the list query's keys, only those set. */
export interface BucketRule {
  statuses?: string[];
  recommendations?: string[];
  resume?: string[];
  intake?: string[];
  arriving?: true;
  assessed?: true;
  role_id?: string;
  job_id?: string;
  job_state?: 'enabled' | 'paused';
  review?: 'reviewed' | 'not_reviewed';
  rubric?: RubricChoice[];
  ta?: string[];
  groups?: string[];
  lead?: string;
  added?: RuleDays;
  scored?: RuleDays;
}

export type ParsedBucketRule =
  | { ok: true; rule: BucketRule; params: string }
  | { ok: false; status: 400 | 422; body: Record<string, unknown> };

const daysOf = (f: RuleDateFilter): RuleDays => (f.kind === 'preset' ? { preset: f.preset } : { from: f.from, to: f.to });

/** The rule of a reading (empty values left out; rubric ticks only with a job, as the page applies them). */
export function ruleOfFilters(filters: CandidateListFilters, added: RuleDateFilter | null, scored: RuleDateFilter | null): BucketRule {
  const rule: BucketRule = {};
  if (filters.statuses.length > 0) rule.statuses = [...filters.statuses];
  if (filters.recommendations.length > 0) rule.recommendations = [...filters.recommendations];
  if (filters.resumeReview.length > 0) rule.resume = [...filters.resumeReview];
  if (filters.intakeType.length > 0) rule.intake = [...filters.intakeType];
  if (filters.arriving) rule.arriving = true;
  if (filters.assessed) rule.assessed = true;
  if (filters.roleId) rule.role_id = filters.roleId;
  if (filters.jobId) rule.job_id = filters.jobId;
  if (filters.jobState === 'active') rule.job_state = 'enabled';
  if (filters.jobState === 'paused') rule.job_state = 'paused';
  if (filters.review) rule.review = filters.review;
  // With no job the page's ticks change nothing; a rule keeps them only with the job they belong to.
  if (filters.jobId && filters.rubric.length > 0) rule.rubric = filters.rubric.map((c) => ({ key: c.key, levels: [...c.levels] }));
  if (filters.taDecisions.length > 0) rule.ta = [...filters.taDecisions];
  if (filters.groups && filters.groups.length > 0) rule.groups = [...filters.groups];
  if (filters.lead) rule.lead = filters.lead;
  if (added) rule.added = daysOf(added);
  if (scored) rule.scored = daysOf(scored);
  return rule;
}

/** The page address of a rule, keys in a fixed order (what the bucket saves and "Open as filters" opens). */
export function ruleParamsOf(rule: BucketRule): string {
  const out = new URLSearchParams();
  if (rule.statuses) out.set('status', rule.statuses.join(','));
  if (rule.recommendations) out.set('recommendation', rule.recommendations.join(','));
  if (rule.resume) out.set('resume', rule.resume.join(','));
  if (rule.intake) out.set('intake', rule.intake.join(','));
  if (rule.arriving) out.set('arriving', '1');
  if (rule.assessed) out.set('assessed', '1');
  if (rule.role_id) out.set('role', rule.role_id);
  if (rule.job_state) out.set('ashby', rule.job_state === 'enabled' ? 'active' : 'paused');
  if (rule.job_id) out.set('job', rule.job_id);
  if (rule.review) out.set('review', rule.review);
  if (rule.rubric) out.set('rubric', rule.rubric.map((c) => `${c.key}:${c.levels.join('.')}`).join(';'));
  if (rule.ta) out.set('ta', rule.ta.join(','));
  if (rule.groups) out.set('group', rule.groups.join(','));
  if (rule.added) out.set('added', 'preset' in rule.added ? rule.added.preset : `${rule.added.from}..${rule.added.to}`);
  if (rule.scored) out.set('scored', 'preset' in rule.scored ? rule.scored.preset : `${rule.scored.from}..${rule.scored.to}`);
  if (rule.lead) out.set('lead', rule.lead);
  return out.toString();
}

/** Reads `rule_params` (the page's address text, with or without a leading `?`). */
export function parseBucketRuleParams(text: string): ParsedBucketRule {
  const invalidRequest = { ok: false, status: 400, body: { error: 'invalid_request' } } as const;
  const invalidRule = { ok: false, status: 422, body: { error: 'invalid_rule' } } as const;
  if (text.length > RULE_PARAMS_MAX || text.includes('\u0000')) return invalidRequest;
  let search: URLSearchParams;
  try {
    search = new URLSearchParams(text.startsWith('?') ? text.slice(1) : text);
  } catch {
    return invalidRequest;
  }
  const raw: Record<string, string> = {};
  for (const key of new Set(search.keys())) {
    // The view (sort order, page, page size) never changes who matches: dropped unread, so a bucket can be made from
    // a sorted list or from page 2.
    if ((RULE_DROPPED_VIEW_KEYS as readonly string[]).includes(key)) continue;
    const values = search.getAll(key);
    // A key sent twice is refused, as the list refuses it; so is a NUL inside a value.
    if (values.length !== 1 || values[0].includes('\u0000')) return invalidRequest;
    raw[key] = values[0];
  }
  if ('q' in raw) return invalidRule;
  const keys = new Set(bucketRuleKeys());
  const unknown = Object.keys(raw).filter((k) => !keys.has(k)).sort();
  if (unknown.length > 0) return { ok: false, status: 422, body: { error: 'unsupported_filter', keys: unknown } };

  const listRaw = Object.fromEntries(Object.entries(raw).filter(([k]) => !(RULE_DATE_KEYS as readonly string[]).includes(k)));
  const schema = candidateListQuerySchema.safeParse(listRaw);
  if (!schema.success) return invalidRequest;
  const parsed = parseCandidateListQuery(schema.data);
  if (!parsed.ok) return invalidRequest;
  const rule = ruleOfFilters(parsed.filters, parseRuleDate(raw.added), parseRuleDate(raw.scored));
  if (Object.keys(rule).length === 0) return invalidRule;
  const params = ruleParamsOf(rule);
  if (params.length > RULE_PARAMS_MAX) return invalidRule;
  return { ok: true, rule, params };
}
