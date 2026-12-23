/**
 * Ask Hiku reads (owner ruling R69): read-only access to the database and to Ashby, admins only.
 *
 *   db.schema   the hiku_read views, their columns and what each holds (no route; from catalog.ts)
 *   db.query    POST /api/hiku/reads/db-query   one SELECT over the hiku_read views
 *   ashby.read  POST /api/hiku/reads/ashby      one operation from a closed list of Ashby READS
 *
 * Every tool: class `read`, role admin only (the registry checks the role on every call, and each route
 * checks `admin` again on its own request, resolved fresh by the sign-in check), on its own switch
 * (HIKU_DB_QUERY_ENABLED, HIKU_ASHBY_READ_ENABLED; off by default), at most HIKU_READS_PER_TURN calls of
 * each per turn. The statement is checked here first (the same tokenizer the route uses) so a refused
 * query costs no request. Everything that comes back is shaped by reads/shape.ts: structured fields as
 * data, text people wrote in untrusted blocks; only counts and flags are stored.
 */

import { z } from 'zod';
import type { HikuRouteClient, HikuRouteSpec } from '../route-client.js';
import { HIKU_READ_VIEWS } from '../reads/catalog.js';
import { compileHikuQuery, hikuQuerySpec, HIKU_READ_RELATIONS, columnClass, type HikuQuerySpec } from '../reads/query.js';
import { HIKU_READ_TYPES } from '../reads/types.js';
import { sha256Hex } from '../canonical.js';
import { hikuAshbyArgsProblem, hikuAshbyReadArgs, HIKU_ASHBY_READ_OPS, type HikuAshbyReadArgs } from '../reads/ashby-reader.js';
import { shapeAshbyAnswer, shapeDbAnswer } from '../reads/shape.js';
import type { HikuHandlerResult, HikuToolContext, HikuToolDefinition } from './registry.js';

export const HIKU_READ_ACCESS_ROUTES = Object.freeze({
  dbQuery: { method: 'POST', template: '/api/hiku/reads/db-query', params: {} },
  ashbyRead: { method: 'POST', template: '/api/hiku/reads/ashby', params: {} },
} as const satisfies Record<string, HikuRouteSpec>);
export const HIKU_READ_ACCESS_ROUTE_LIST: readonly HikuRouteSpec[] = Object.freeze(Object.values(HIKU_READ_ACCESS_ROUTES));

/** Calls of db.query, and of ashby.read, one turn may make. */
/** Slice 1 review (owner): 10 each per turn (was 3). */
export const HIKU_READS_PER_TURN = 10;

export interface HikuReadAccessToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  turnMemo: (ctx: HikuToolContext) => Map<string, unknown> | null;
  /** Calibration slice 2: the continuous engine lifts the per-question cap (design 5); default HIKU_READS_PER_TURN. */
  readsPerTurn?: number;
}

const ADMIN = ['admin'] as const;

/** Spend one of the turn's calls of `key`; false when the turn has used them all (or has no memo). */
function takeTurnCall(deps: HikuReadAccessToolDeps, ctx: HikuToolContext, key: string): boolean {
  const memo = deps.turnMemo(ctx);
  if (!memo) return false;
  const used = typeof memo.get(key) === 'number' ? (memo.get(key) as number) : 0;
  if (used >= (deps.readsPerTurn ?? HIKU_READS_PER_TURN)) return false;
  memo.set(key, used + 1);
  return true;
}

/** A route's `{ ok: false, code, ... }` as a failed result with flat, server-built facts. */
function routeRefusal(raw: unknown, httpStatus?: number): HikuHandlerResult | null {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!r || r.ok !== false) return null;
  const code = typeof r.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(r.code) ? r.code : 'read_failed';
  const detail: Record<string, string> = {};
  if (typeof r.reason === 'string' && /^[a-z0-9_:]{1,63}$/i.test(r.reason)) detail.reason = r.reason.replace(/:/g, '_');
  if (typeof r.permission === 'string' && /^[A-Za-z]{1,40}$/.test(r.permission)) detail.permission = r.permission;
  return { status: 'failed', code, httpStatus, ...(Object.keys(detail).length > 0 ? { detail } : {}) };
}

/** db.schema's answer: generated from the catalogue, so it says exactly what the database exposes. */
export function hikuDbSchema(): Record<string, unknown> {
  return {
    schema: 'hiku_read',
    rules: [
      'db.query takes a structured query, never SQL: from, optional join (up to 2 views, along the relations below), select (columns, aggregates count / count_distinct / sum / avg / min / max, or a day / week / month bucket), where (all of), any_of (one of), having (on an aggregate, by its select position), order_by (by select position), limit (at most 200).',
      'Columns are written "view.column", or just "column" when only one view in the query has it.',
      'Operators: eq, ne, in, gt, gte, lt, lte, between, is_null, not_null, contains (text). Dates as YYYY-MM-DD; times as ISO instants (a plain date means 00:00 IST).',
      'Text people wrote (free_text below: JDs, resumes, transcripts, notes, reasons) is selectable only with an eq or in filter on a key (id, candidate_id, session_id, role_id, engagement_id, round_id, application_id) and is cut to 2,000 characters; searching it with contains needs such a filter or a date range.',
      'Days in India: use scored_on_ist, dialled_on_ist, started_on_ist, created_on_ist; cohort_day in the funnel views is the UTC day candidates entered.',
      'TA decisions: ta_decisions has the product\'s rule per application (ta_decision accepted, rejected or pending); decided_on_ist is the IST day of the current decision (the archive day when rejected, the day the current stage was entered when accepted), has_ai_scorecard marks the application the candidate\'s latest AI recommendation belongs to; stage names: ashby_stages (join ta_decisions.current_stage_id = ashby_stages.stage_id). For a day\'s funnel use report.daily_funnel first.',
      'Verdicts: assessments.recommendation advance = Select, hold = Borderline, reject = Reject.',
      'How many were scored, or who, on a day: use the candidates.scored tool first. assessments has several rows per candidate (every screening, re-screen, rescore, and Lexy rounds with source r1).',
      'With an aggregate, join only from a child to its parent (e.g. from assessments to candidates): the other way repeats rows and is refused (count_would_repeat); count_distinct of the parent id is allowed on any join.',
      'sum, avg and count(column) only on columns of the `from` view (a joined parent\'s value repeats once per child row); min, max and count_distinct may read any joined view; count without a column counts `from` rows. To add up sessions\' durations, query from sessions.',
      'Why the talent team rejected or advanced people: the Calibration page\'s stored copy (application_progress.archive_reason, ta_feedback, ta_notes; ta_feedback_reads says how complete it is). Counts for a whole group: an aggregate, e.g. count grouped by application_progress.archive_reason_type or archive_reason, or by ta_feedback.overall_label (join applications, filter applications.job_mapping_id). Text (ta_feedback.answers, ta_notes.content_text): an in filter of about 10 application_id / candidate_id values per query, only the columns needed. Use ashby.read only for what the copy lacks.',
      'A result holds at most 200 rows and about 24,000 characters, with no next page (more / cut say so): split a large group by a filter (archive_reason_type, a date range, an id batch) rather than asking the same query again.',
    ],
    examples: [
      { question: 'How many phone screenings were scored today, by verdict?', query: { from: 'assessments', select: [{ column: 'recommendation' }, { agg: 'count' }], where: [{ column: 'scored_on_ist', op: 'eq', value: 'YYYY-MM-DD' }, { column: 'source', op: 'eq', value: 'phone' }], order_by: [{ select: 2, dir: 'desc' }] } },
      { question: 'Dials per IST day this week for one agent', query: { from: 'phone_attempts', join: [{ view: 'phone_engagements' }], select: [{ column: 'dialled_on_ist' }, { agg: 'count' }], where: [{ column: 'phone_engagements.role_id', op: 'eq', value: '<agent id>' }, { column: 'dialled_on_ist', op: 'gte', value: 'YYYY-MM-DD' }], order_by: [{ select: 1, dir: 'asc' }] } },
    ],
    relations: HIKU_READ_RELATIONS.map(([a, ac, b, bc]) => `${a}.${ac} = ${b}.${bc}`),
    views: HIKU_READ_VIEWS.map((v) => ({
      name: v.name,
      about: v.comment,
      columns: v.columns.map((c) => ({ name: c, type: HIKU_READ_TYPES[v.name]?.[c] ?? 'text', ...(columnClass(v.name, c) === 'free' ? { free_text: true } : {}) })),
    })),
  };
}

export function createReadAccessTools(deps: HikuReadAccessToolDeps): HikuToolDefinition[] {
  // The per-reply cap as the model is told it: the step engine's number; nothing when the continuous engine
  // lifted it (a stated limit must be the real one).
  const cap = deps.readsPerTurn ?? HIKU_READS_PER_TURN;
  const perReply = (noun: string): string => (cap > 1_000 ? '' : `${cap} ${noun} a reply (more steps are fine). `);
  return [
    {
      name: 'db.schema',
      class: 'read',
      roles: ADMIN,
      capability: 'db_query',
      description: 'Admins only. The read-only database views db.query can read: each view, what it holds, its columns, the query rules. Call it before writing a query.',
      input: z.object({}).strict(),
      label: 'Reading the database views',
      handler: async () => ({ status: 'ok', raw: hikuDbSchema() }),
      shaper: (raw) => ({ data: raw as Record<string, unknown>, summary: { views: HIKU_READ_VIEWS.length } }),
    },
    {
      name: 'db.query',
      class: 'read',
      roles: ADMIN,
      capability: 'db_query',
      description: `Admins only. Answers a question no other tool answers with ONE structured, read-only query over the hiku_read views (call db.schema first: views, columns, relations, rules, examples). Never SQL. For how many were scored or who on a day use candidates.scored first. At most 200 rows and 3 seconds a query, ${perReply('queries')}Names and text people wrote come back as untrusted text. Why the talent team rejected or advanced people: the stored copy (application_progress.archive_reason, ta_feedback, ta_notes, ta_feedback_reads): counts by an aggregate, text in batches of about 10 ids.`,
      input: hikuQuerySpec,
      label: 'Querying the database',
      // Review NIT: stored with every value hashed (column and operator names stay readable).
      storedArgsOf: (args: unknown) => hashSpecValues(args),
      handler: async (args: HikuQuerySpec, ctx) => {
        const compiled = compileHikuQuery(args);
        if (!compiled.ok) return { status: 'failed', code: 'db_query_refused', detail: { reason: compiled.reason.replace(/[^a-z0-9_]/gi, '_').slice(0, 63) } };
        if (!takeTurnCall(deps, ctx, 'reads:db_query')) return { status: 'failed', code: 'turn_read_limit' };
        const r = HIKU_READ_ACCESS_ROUTES.dbQuery;
        const answer = await deps.routes.call(r.method, r.template, {}, args, ctx);
        if (answer.status !== 'ok') return answer;
        return routeRefusal(answer.raw, answer.httpStatus) ?? answer;
      },
      shaper: (raw) => shapeDbAnswer(raw),
    },
    {
      name: 'ashby.read',
      class: 'read',
      roles: ADMIN,
      capability: 'ashby_read',
      description: `Admins only. Reads Ashby (never writes). op is one of: ${HIKU_ASHBY_READ_OPS.join(', ')}. find_candidates takes name or email; candidate, candidate_notes, candidate_applications take candidate_id; application, application_history, application_feedback, interview_schedules take application_id; job, interview_plan, job_applications (optional status) take job_id; jobs (optional job_status) and tags take nothing. ${perReply('reads')}For why the talent team rejected or advanced people, read the stored copy with db.query first; use this for what it lacks. Notes and feedback answers come back as untrusted text.`,
      input: hikuAshbyReadArgs,
      label: 'Reading Ashby',
      // Review NIT: a searched name or e-mail is stored as {chars, sha256} only.
      storedArgsOf: (args: unknown) => {
        const a = args && typeof args === 'object' ? { ...(args as Record<string, unknown>) } : {};
        for (const k of ['name', 'email']) if (typeof a[k] === 'string') a[k] = { chars: (a[k] as string).length, sha256: sha256Hex(a[k] as string) };
        return a;
      },
      handler: async (args: HikuAshbyReadArgs, ctx) => {
        const problem = hikuAshbyArgsProblem(args);
        if (problem) return { status: 'failed', code: 'invalid_args', detail: { reason: problem } };
        if (!takeTurnCall(deps, ctx, 'reads:ashby_read')) return { status: 'failed', code: 'turn_read_limit' };
        const r = HIKU_READ_ACCESS_ROUTES.ashbyRead;
        const answer = await deps.routes.call(r.method, r.template, {}, args, ctx);
        if (answer.status !== 'ok') return answer;
        return routeRefusal(answer.raw, answer.httpStatus) ?? answer;
      },
      shaper: (raw) => shapeAshbyAnswer((raw as { result?: unknown })?.result),
    },
  ];
}

/** A query spec as stored: every value replaced by {chars, sha256} (or a count for a list). */
export function hashSpecValues(spec: unknown): Record<string, unknown> {
  const s = spec && typeof spec === 'object' ? structuredClone(spec as Record<string, unknown>) : {};
  const hash = (v: unknown): unknown => (Array.isArray(v)
    ? { values: v.length, sha256: sha256Hex(JSON.stringify(v)) }
    : v === undefined ? undefined : { chars: String(v).length, sha256: sha256Hex(String(v)) });
  for (const key of ['where', 'any_of', 'having'] as const) {
    const list = (s as Record<string, unknown>)[key];
    if (Array.isArray(list)) {
      (s as Record<string, unknown>)[key] = list.map((c) => (c && typeof c === 'object' && 'value' in (c as object) ? { ...(c as object), value: hash((c as { value: unknown }).value) } : c));
    }
  }
  return s;
}
