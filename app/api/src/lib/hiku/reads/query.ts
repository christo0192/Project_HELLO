/**
 * Ask Hiku reads: the STRUCTURED query of `db.query` and its compiler (security review M1, ruling: the model
 * no longer writes SQL). The model sends a spec; this file validates it strictly against the catalogue and
 * writes the SQL itself. Nothing in the SQL comes from the model as text except escaped string literals.
 *
 * GRAMMAR (HikuQuerySpec, every object strict):
 *   from      a hiku_read view
 *   join      up to 2 more views; each joins key to key along a relation the catalogue declares
 *             (HIKU_READ_RELATIONS) with a view already in the query; a view at most once (no self join),
 *             never a cross join
 *   select    1 to 12 items, each one of
 *               { column }                                    a column ("view.column", or "column" when only
 *                                                             one view in the query has it)
 *               { agg: count | count_distinct | sum | avg | min | max, column? }
 *                                                             count without a column counts `from` rows; sum /
 *                                                             avg on numbers only; sum, avg and count(column)
 *                                                             only on columns of the `from` view (a joined
 *                                                             parent's value repeats per child); min / max
 *                                                             never on text people wrote or on names
 *               { bucket: day | week | month, column }        a date or time column, IST days
 *   where     up to 10 conditions, all of them (AND): { column, op, value? } with op one of eq, ne, in, gt,
 *             gte, lt, lte, between, is_null, not_null, contains; values are typed against the column
 *   any_of    up to 5 conditions, at least one of them (one OR group, ANDed with `where`)
 *   having    up to 3 { select: <1-based index of an aggregate item>, op: eq|ne|gt|gte|lt|lte, value: number }
 *   order_by  up to 3 { select: <1-based index>, dir: asc|desc }
 *   limit     1 to 200 (default 50)
 * GROUP BY is derived: every plain column and bucket in `select` when there is an aggregate.
 *
 * VALUES are written by this file: uuids, dates and times re-rendered from the parsed value and cast,
 * numbers from the parsed number, booleans as true / false, strings at most 200 characters with quotes
 * doubled (no `;`, `"`, `$`, backslash or backtick at all), `contains` as ILIKE with % _ ! escaped.
 *
 * TEXT PEOPLE WROTE (the catalogue's free-text columns: a JD, resume facts, a transcript, a note, the
 * scorer's reasons): selectable only with an eq / in filter on a key (id, candidate_id, session_id, role_id,
 * engagement_id, round_id, application_id, scorecard_version_id) and cut to 2,000 characters per value;
 * `contains` on one needs such a key filter or a date range. JSON columns are free text too.
 *
 * What the model can no longer ask: any function, operator, expression, cast, subquery, CTE, set
 * operation, window, string or array or JSON aggregate, self or cross join, or a name outside the catalogue.
 */

import { z } from 'zod';
import { HIKU_READ_VIEWS } from './catalog.js';
import { HIKU_READ_TYPES, type HikuSqlType } from './types.js';

/** Relations the compiler may join on: [view, column, view, column], key to key. */
export const HIKU_READ_RELATIONS: ReadonlyArray<readonly [string, string, string, string]> = Object.freeze([
  ['candidates', 'role_id', 'agents', 'id'],
  ['sessions', 'candidate_id', 'candidates', 'id'],
  ['sessions', 'role_id', 'agents', 'id'],
  ['transcript_turns', 'session_id', 'sessions', 'id'],
  ['assessments', 'candidate_id', 'candidates', 'id'],
  ['assessments', 'session_id', 'sessions', 'id'],
  ['applications', 'candidate_id', 'candidates', 'id'],
  ['applications', 'job_mapping_id', 'ashby_mappings', 'id'],
  ['application_progress', 'application_id', 'applications', 'id'],
  ['phone_engagements', 'candidate_id', 'candidates', 'id'],
  ['phone_engagements', 'application_id', 'applications', 'id'],
  ['phone_attempts', 'engagement_id', 'phone_engagements', 'id'],
  ['phone_appointments', 'engagement_id', 'phone_engagements', 'id'],
  ['candidate_questions', 'engagement_id', 'phone_engagements', 'id'],
  ['recruiter_notes', 'candidate_id', 'candidates', 'id'],
  ['lexy_rounds', 'candidate_id', 'candidates', 'id'],
  ['lexy_attempts', 'round_id', 'lexy_rounds', 'id'],
  ['lexy_bookings', 'candidate_id', 'candidates', 'id'],
  ['ashby_mappings', 'role_id', 'agents', 'id'],
  ['ashby_operations', 'application_id', 'applications', 'id'],
  ['scorecard_versions', 'role_id', 'agents', 'id'],
  ['scorecard_metrics', 'scorecard_version_id', 'scorecard_versions', 'id'],
  ['funnel_daily_by_agent', 'role_id', 'agents', 'id'],
  ['funnel_daily_by_job', 'job_mapping_id', 'ashby_mappings', 'id'],
  // Calibration slice 3 (0223): the TA's stored reasons.
  ['ta_feedback', 'application_id', 'applications', 'id'],
  ['ta_feedback', 'candidate_id', 'candidates', 'id'],
  ['ta_notes', 'candidate_id', 'candidates', 'id'],
  ['ta_feedback_reads', 'application_id', 'applications', 'id'],
  // M047 own reviews (0229): Hiku's stored review of a candidate's call.
  ['candidate_reviews', 'candidate_id', 'candidates', 'id'],
  ['candidate_reviews', 'session_id', 'sessions', 'id'],
  ['candidate_reviews', 'assessment_id', 'assessments', 'id'],
  ['candidate_review_criteria', 'review_id', 'candidate_reviews', 'id'],
  ['candidate_review_criteria', 'candidate_id', 'candidates', 'id'],
  // Ready-made reports (0236): the TA decision per application, and the named stage a person is in.
  ['ta_decisions', 'application_id', 'applications', 'id'],
  ['ta_decisions', 'candidate_id', 'candidates', 'id'],
  ['ta_decisions', 'current_stage_id', 'ashby_stages', 'stage_id'],
  ['application_progress', 'current_stage_id', 'ashby_stages', 'stage_id'],
] as const);

/** Text columns that are codes, ids or staff-written agent titles: structured data (review S4). */
const STRUCTURED_TEXT: Readonly<Record<string, readonly string[]>> = Object.freeze({
  agents: ['title', 'agent_name', 'bot_type', 'interview_kind'],
  application_progress: ['status', 'current_stage_id', 'current_job_id', 'archive_reason_type', 'check_error_code'],
  applications: ['ashby_application_id', 'ashby_candidate_id', 'ashby_job_id', 'ashby_stage_id_at_import', 'lifecycle', 'terminal_state', 'intake_type', 'profile_outcome'],
  ashby_mappings: ['ashby_job_id', 'status', 'status_reason', 'mapping_kind', 'screening_mode', 'delivery_mode', 'ai_screening_stage_id', 'ta_screening_stage_id', 'reference_check_stage_id', 'interview_id', 'feedback_form_id'],
  ashby_operations: ['operation_type', 'state', 'error_code'],
  ashby_stages: ['stage_id', 'interview_plan_id', 'stage_type', 'milestone'],
  assessments: ['source', 'scoring_status', 'recommendation', 'evidence_grade', 'evidence_reason'],
  candidate_questions: ['status'],
  candidate_review_criteria: ['criterion_key', 'result', 'confidence'],
  candidate_reviews: ['scorer_recommendation', 'verdict', 'agreement', 'confidence', 'model', 'effort'],
  candidates: ['status', 'ats_source', 'ats_external_id', 'consent_source'],
  lexy_attempts: ['persona_id', 'persona_variant', 'outcome'],
  lexy_bookings: ['status', 'source', 'calendar_state', 'video_source', 'ashby_application_id', 'ashby_interview_stage_id'],
  lexy_rounds: ['kind', 'channel', 'status', 'recommendation'],
  metric_library: ['key'],
  phone_appointments: ['status', 'source'],
  phone_attempts: ['kind', 'state', 'outcome_class', 'abandon_reason', 'prior_engagement_state'],
  phone_engagements: ['state', 'state_reason'],
  scorecard_metrics: ['metric_key'],
  sessions: ['mode', 'provider', 'status', 'terminal_reason'],
  ta_decisions: ['ta_decision', 'current_stage_id'],
  ta_feedback: ['author_kind', 'form_kind'],
  ta_feedback_reads: ['check_error_code'],
  ta_notes: ['author_kind'],
  transcript_turns: ['speaker', 'phase'],
});

const FREE_TEXT = new Map(HIKU_READ_VIEWS.map((v) => [v.name, new Set(v.freeText)]));
const KEY_COLUMNS = new Set(['id', 'candidate_id', 'session_id', 'role_id', 'engagement_id', 'round_id', 'application_id', 'scorecard_version_id']);
export const HIKU_QUERY_MAX_ROWS = 200;
export const HIKU_QUERY_TEXT_CUT = 2_000;
const STRING_MAX = 200;

/** How a result column reaches the model (review S4): structured data, an untrusted string, or free text. */
export type HikuColumnClass = 'structured' | 'untrusted' | 'free';

export function columnClass(view: string, column: string): HikuColumnClass {
  const type = HIKU_READ_TYPES[view]?.[column];
  if (FREE_TEXT.get(view)?.has(column) || type === 'json') return 'free';
  if (type === 'text') return (STRUCTURED_TEXT[view] ?? []).includes(column) ? 'structured' : 'untrusted';
  return 'structured';
}

const VIEW_NAMES = Object.keys(HIKU_READ_TYPES) as [string, ...string[]];
const colRef = z.string().regex(/^([a-z_][a-z0-9_]{0,40}\.)?[a-z_][a-z0-9_]{0,62}$/);
const scalar = z.union([z.string().max(STRING_MAX), z.number().finite(), z.boolean()]);
const condition = z.object({
  column: colRef,
  op: z.enum(['eq', 'ne', 'in', 'gt', 'gte', 'lt', 'lte', 'between', 'is_null', 'not_null', 'contains']),
  value: z.union([scalar, z.array(scalar).min(1).max(50)]).optional(),
}).strict();
const selectItem = z.union([
  z.object({ column: colRef }).strict(),
  z.object({ agg: z.enum(['count', 'count_distinct', 'sum', 'avg', 'min', 'max']), column: colRef.optional() }).strict(),
  z.object({ bucket: z.enum(['day', 'week', 'month']), column: colRef }).strict(),
]);

export const hikuQuerySpec = z.object({
  from: z.enum(VIEW_NAMES),
  join: z.array(z.object({ view: z.enum(VIEW_NAMES) }).strict()).max(2).optional(),
  select: z.array(selectItem).min(1).max(12),
  where: z.array(condition).max(10).optional(),
  any_of: z.array(condition).min(1).max(5).optional(),
  having: z.array(z.object({ select: z.number().int().min(1).max(12), op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte']), value: z.number().finite() }).strict()).max(3).optional(),
  order_by: z.array(z.object({ select: z.number().int().min(1).max(12), dir: z.enum(['asc', 'desc']) }).strict()).max(3).optional(),
  limit: z.number().int().min(1).max(HIKU_QUERY_MAX_ROWS).optional(),
}).strict();
export type HikuQuerySpec = z.infer<typeof hikuQuerySpec>;
type Condition = z.infer<typeof condition>;

export interface HikuCompiledQuery {
  sql: string;
  /** Every view the query reads, `from` first. */
  views: string[];
  columns: Array<{ name: string; class: HikuColumnClass }>;
}
export type HikuCompileResult = { ok: true; query: HikuCompiledQuery } | { ok: false; reason: string };

class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
const refuse = (reason: string): never => {
  throw new Refused(reason);
};

interface Col { alias: string; view: string; column: string; type: HikuSqlType }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A string literal: at most 200 characters, quotes doubled, the characters the check refuses refused here. */
function str(value: unknown): string {
  if (typeof value !== 'string') refuse('value_type');
  const s = value as string;
  if (s.length > STRING_MAX) refuse('value_too_long');
  // eslint-disable-next-line no-control-regex
  if (/[;"$\\`\u0000-\u001f\u007f]/.test(s)) refuse('value_character');
  return `'${s.replace(/'/g, "''")}'`;
}

function literal(type: HikuSqlType, value: unknown): string {
  switch (type) {
    case 'uuid':
      if (typeof value !== 'string' || !UUID_RE.test(value)) refuse('value_not_uuid');
      return `'${(value as string).toLowerCase()}'::uuid`;
    case 'int':
    case 'num': {
      if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e12) refuse('value_not_number');
      const n = value as number;
      if (type === 'int' && !Number.isInteger(n)) refuse('value_not_integer');
      return Number.isInteger(n) ? String(n) : n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    }
    case 'bool':
      if (typeof value !== 'boolean') refuse('value_not_boolean');
      return value ? 'true' : 'false';
    case 'date': {
      const m = typeof value === 'string' ? DATE_RE.exec(value) : null;
      if (!m) refuse('value_not_date');
      const d = new Date(Date.UTC(Number(m![1]), Number(m![2]) - 1, Number(m![3])));
      if (d.toISOString().slice(0, 10) !== value) refuse('value_not_date');
      return `'${d.toISOString().slice(0, 10)}'::date`;
    }
    case 'ts': {
      if (typeof value !== 'string' || value.length > 40) refuse('value_not_time');
      const ms = DATE_RE.test(value as string) ? Date.parse(`${value}T00:00:00+05:30`) : Date.parse(value as string);
      if (!Number.isFinite(ms) || ms < Date.parse('2000-01-01') || ms > Date.parse('2100-01-01')) refuse('value_not_time');
      return `'${new Date(ms).toISOString()}'::timestamptz`;
    }
    case 'text':
      return str(value);
    default:
      return refuse('value_on_json');
  }
}

/** Compile a spec. Never throws. */
export function compileHikuQuery(input: unknown): HikuCompileResult {
  const parsed = hikuQuerySpec.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'invalid_spec' };
  try {
    return { ok: true, query: compile(parsed.data) };
  } catch (err) {
    if (err instanceof Refused) return { ok: false, reason: err.reason };
    return { ok: false, reason: 'invalid_spec' };
  }
}

function compile(spec: HikuQuerySpec): HikuCompiledQuery {
  // The views and how each joins.
  const views: string[] = [spec.from];
  const joins: string[] = [];
  /** Views joined from a parent onto its children: each can repeat the rows before it (fan-out). */
  const fanOut: string[] = [];
  for (const j of spec.join ?? []) {
    if (views.includes(j.view)) refuse('self_join');
    const found: Array<{ on: string; toChildren: boolean; from: number }> = [];
    for (const [a, ac, b, bc] of HIKU_READ_RELATIONS) {
      // The new view is the child (`a`): many of its rows per row already in the query (fan-out).
      if (a === j.view && views.includes(b)) found.push({ on: `t${views.length}.${ac} = t${views.indexOf(b)}.${bc}`, toChildren: true, from: views.indexOf(b) });
      // The new view is the parent (`b`): one row per row already in the query.
      if (b === j.view && views.includes(a)) found.push({ on: `t${views.length}.${bc} = t${views.indexOf(a)}.${ac}`, toChildren: false, from: views.indexOf(a) });
    }
    if (found.length === 0) refuse(`no_relation:${j.view}`);
    let chosen = found[0];
    if (found.length > 1) {
      // Several relations: the child-to-parent one from the EARLIEST view in the query, when exactly one
      // exists there (assessments, candidates + sessions: assessments.session_id -> sessions.id); else refuse.
      const toParent = found.filter((f) => !f.toChildren);
      const earliest = Math.min(...toParent.map((f) => f.from));
      const atEarliest = toParent.filter((f) => f.from === earliest);
      if (atEarliest.length !== 1) refuse(`ambiguous_join:${j.view}`);
      chosen = atEarliest[0];
    }
    if (chosen.toChildren) fanOut.push(j.view);
    joins.push(` join hiku_read.${j.view} t${views.length} on ${chosen.on}`);
    views.push(j.view);
  }
  const resolve = (ref: string): Col => {
    const [maybeView, maybeCol] = ref.includes('.') ? ref.split('.') : [null, ref];
    const candidates = views
      .map((v, i) => ({ v, i }))
      .filter(({ v }) => (maybeView === null || v === maybeView) && HIKU_READ_TYPES[v]?.[maybeCol as string] !== undefined);
    if (candidates.length === 0) refuse(`unknown_column:${ref}`);
    if (candidates.length > 1) refuse(`ambiguous_column:${ref}`);
    const { v, i } = candidates[0];
    return { alias: `t${i}`, view: v, column: maybeCol as string, type: HIKU_READ_TYPES[v][maybeCol as string] };
  };

  // Key filters (eq / in on a key column) and a date range, for free text.
  const conditions: Condition[] = [...(spec.where ?? [])];
  const keyFiltered = conditions.some((c) => (c.op === 'eq' || c.op === 'in') && KEY_COLUMNS.has(resolve(c.column).column));
  const dateRanged = conditions.some((c) => ['gt', 'gte', 'between'].includes(c.op) && ['date', 'ts'].includes(resolve(c.column).type));

  const items: string[] = [];
  const groupBy: string[] = [];
  const columns: HikuCompiledQuery['columns'] = [];
  const used = new Set<string>();
  const name = (base: string): string => {
    let n = base.slice(0, 60);
    let k = 2;
    while (used.has(n)) n = `${base.slice(0, 56)}_${k++}`;
    used.add(n);
    return n;
  };
  let hasAgg = false;
  const aggIndex = new Set<number>();
  spec.select.forEach((item, idx) => {
    if ('agg' in item) {
      hasAgg = true;
      aggIndex.add(idx + 1);
      if (!item.column) {
        if (item.agg !== 'count') refuse('aggregate_needs_column');
        items.push(`count(*) as ${name('count_all')}`);
        columns.push({ name: [...used].pop() as string, class: 'structured' });
        return;
      }
      const c = resolve(item.column);
      const cls = columnClass(c.view, c.column);
      if (cls === 'free') refuse(`aggregate_on_text:${c.column}`);
      // A joined parent's row repeats once per child row of `from` (two assessments of one session add its
      // duration twice): sum, avg and count(column) only on columns of the `from` view; min, max and
      // count_distinct may read any view.
      if ((item.agg === 'sum' || item.agg === 'avg' || item.agg === 'count') && c.alias !== 't0') refuse(`count_would_repeat:${c.view}`);
      if ((item.agg === 'sum' || item.agg === 'avg') && c.type !== 'int' && c.type !== 'num') refuse(`aggregate_needs_number:${c.column}`);
      if ((item.agg === 'min' || item.agg === 'max') && cls !== 'structured') refuse(`aggregate_on_text:${c.column}`);
      const expr = item.agg === 'count_distinct' ? `count(distinct ${c.alias}.${c.column})` : `${item.agg}(${c.alias}.${c.column})`;
      const alias = name(`${item.agg}_${c.column}`);
      items.push(`${expr} as ${alias}`);
      columns.push({ name: alias, class: 'structured' });
      return;
    }
    if ('bucket' in item) {
      const c = resolve(item.column);
      if (c.type !== 'date' && c.type !== 'ts') refuse(`bucket_needs_time:${c.column}`);
      const expr = c.type === 'ts' ? `date_trunc('${item.bucket}', ${c.alias}.${c.column}, 'Asia/Kolkata')` : `date_trunc('${item.bucket}', ${c.alias}.${c.column})`;
      const alias = name(`${item.bucket}_${c.column}`);
      items.push(`${expr} as ${alias}`);
      groupBy.push(expr);
      columns.push({ name: alias, class: 'structured' });
      return;
    }
    const c = resolve(item.column);
    const cls = columnClass(c.view, c.column);
    let expr = `${c.alias}.${c.column}`;
    if (cls === 'free') {
      if (!keyFiltered) refuse(`text_needs_key_filter:${c.column}`);
      expr = c.type === 'json' ? `left(${expr}::text, ${HIKU_QUERY_TEXT_CUT})` : `left(${expr}, ${HIKU_QUERY_TEXT_CUT})`;
    }
    const alias = name(views.length > 1 && used.has(c.column) ? `${c.view}_${c.column}` : c.column);
    items.push(`${expr} as ${alias}`);
    groupBy.push(expr);
    columns.push({ name: alias, class: cls });
  });

  // Fan-out (the owner was once given wrong numbers): with an aggregate, every join must go from child to
  // parent, or a parent's rows repeat once per child and count / sum / avg come out too high. count_distinct
  // alone is safe on any declared join.
  if (hasAgg && fanOut.length > 0 && spec.select.some((item) => 'agg' in item && item.agg !== 'count_distinct')) {
    refuse(`count_would_repeat:${fanOut[0]}`);
  }

  const cond = (c: Condition): string => {
    const col = resolve(c.column);
    const cls = columnClass(col.view, col.column);
    const ref = `${col.alias}.${col.column}`;
    if (c.op === 'is_null' || c.op === 'not_null') {
      if (c.value !== undefined) refuse('value_not_expected');
      return `${ref} is ${c.op === 'is_null' ? '' : 'not '}null`;
    }
    if (col.type === 'json') refuse(`filter_on_json:${col.column}`);
    if (c.value === undefined) refuse('value_missing');
    if (c.op === 'in') {
      if (!Array.isArray(c.value)) refuse('in_needs_list');
      return `${ref} in (${(c.value as unknown[]).map((v) => literal(col.type, v)).join(', ')})`;
    }
    if (c.op === 'between') {
      if (!Array.isArray(c.value) || c.value.length !== 2) refuse('between_needs_two');
      const [a, b] = c.value as unknown[];
      return `${ref} between ${literal(col.type, a)} and ${literal(col.type, b)}`;
    }
    if (Array.isArray(c.value)) refuse('value_list_not_expected');
    if (c.op === 'contains') {
      if (col.type !== 'text') refuse(`contains_needs_text:${col.column}`);
      if (cls === 'free' && !keyFiltered && !dateRanged) refuse(`text_search_needs_key_or_dates:${col.column}`);
      if (typeof c.value !== 'string' || c.value.length === 0) refuse('value_type');
      const escaped = (c.value as string).replace(/[!%_]/g, (ch) => `!${ch}`);
      return `${ref} ilike ${str(`%${escaped}%`)} escape '!'`;
    }
    if (cls === 'free') refuse(`compare_on_text:${col.column}`);
    const op = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }[c.op as 'eq'];
    return `${ref} ${op} ${literal(col.type, c.value)}`;
  };

  const where = conditions.map(cond);
  if (spec.any_of) where.push(`(${spec.any_of.map(cond).join(' or ')})`);
  const having = (spec.having ?? []).map((h) => {
    if (!aggIndex.has(h.select)) refuse('having_needs_aggregate');
    const expr = items[h.select - 1].replace(/ as [a-z0-9_]+$/, '');
    const op = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }[h.op];
    return `${expr} ${op} ${literal('num', h.value)}`;
  });
  const order = (spec.order_by ?? []).map((o) => {
    if (o.select > items.length) refuse('order_by_out_of_range');
    return `${o.select} ${o.dir} nulls last`;
  });

  let sql = `select ${items.join(', ')} from hiku_read.${spec.from} t0${joins.join('')}`;
  if (where.length > 0) sql += ` where ${where.join(' and ')}`;
  if (hasAgg && groupBy.length > 0) sql += ` group by ${groupBy.join(', ')}`;
  if (having.length > 0) {
    if (!hasAgg) refuse('having_needs_aggregate');
    sql += ` having ${having.join(' and ')}`;
  }
  if (order.length > 0) sql += ` order by ${order.join(', ')}`;
  // One row past the limit, so the reader can tell that there is more (it never shows that row).
  sql += ` limit ${(spec.limit ?? 50) + 1}`;
  return { sql, views, columns };
}
