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
import { checkHikuSql, HIKU_SQL_MAX_CHARS } from '../reads/sql-guard.js';
import { hikuAshbyArgsProblem, hikuAshbyReadArgs, HIKU_ASHBY_READ_OPS, type HikuAshbyReadArgs } from '../reads/ashby-reader.js';
import { shapeAshbyAnswer, shapeDbAnswer } from '../reads/shape.js';
import type { HikuHandlerResult, HikuToolContext, HikuToolDefinition } from './registry.js';

export const HIKU_READ_ACCESS_ROUTES = Object.freeze({
  dbQuery: { method: 'POST', template: '/api/hiku/reads/db-query', params: {} },
  ashbyRead: { method: 'POST', template: '/api/hiku/reads/ashby', params: {} },
} as const satisfies Record<string, HikuRouteSpec>);
export const HIKU_READ_ACCESS_ROUTE_LIST: readonly HikuRouteSpec[] = Object.freeze(Object.values(HIKU_READ_ACCESS_ROUTES));

/** Calls of db.query, and of ashby.read, one turn may make. */
export const HIKU_READS_PER_TURN = 3;

export interface HikuReadAccessToolDeps {
  routes: Pick<HikuRouteClient, 'call'>;
  turnMemo: (ctx: HikuToolContext) => Map<string, unknown> | null;
}

const ADMIN = ['admin'] as const;

/** Spend one of the turn's calls of `key`; false when the turn has used them all (or has no memo). */
function takeTurnCall(deps: HikuReadAccessToolDeps, ctx: HikuToolContext, key: string): boolean {
  const memo = deps.turnMemo(ctx);
  if (!memo) return false;
  const used = typeof memo.get(key) === 'number' ? (memo.get(key) as number) : 0;
  if (used >= HIKU_READS_PER_TURN) return false;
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
      'One SELECT (or WITH ... SELECT) over these views, written as hiku_read.<view> or <view>.',
      'At most 200 rows and 5 seconds; more than 200 rows is reported as more = true.',
      'Aggregates, window functions, string, date, number, JSON and array helpers only; no generate_series, no regular expressions, no comments, no semicolons, no double quotes.',
      'Days in India: use scored_on_ist, dialled_on_ist, started_on_ist, created_on_ist; cohort_day in the funnel views is the UTC day candidates entered.',
      'Verdicts: assessments.recommendation advance = Select, hold = Borderline, reject = Reject.',
    ],
    views: HIKU_READ_VIEWS.map((v) => ({ name: v.name, about: v.comment, columns: v.columns, free_text: v.freeText })),
  };
}

export function createReadAccessTools(deps: HikuReadAccessToolDeps): HikuToolDefinition[] {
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
      description: 'Admins only. Runs ONE read-only SELECT over the hiku_read views (see db.schema) for a question no other tool answers. At most 200 rows, 5 seconds, 3 queries a turn. Text people wrote comes back as untrusted text.',
      input: z.object({ sql: z.string().min(1).max(HIKU_SQL_MAX_CHARS) }).strict(),
      label: 'Querying the database',
      handler: async (args: { sql: string }, ctx) => {
        const checked = checkHikuSql(args.sql);
        if (!checked.ok) return { status: 'failed', code: 'db_query_refused', detail: { reason: checked.reason.replace(/:/g, '_').slice(0, 63) } };
        if (!takeTurnCall(deps, ctx, 'reads:db_query')) return { status: 'failed', code: 'turn_read_limit' };
        const r = HIKU_READ_ACCESS_ROUTES.dbQuery;
        const answer = await deps.routes.call(r.method, r.template, {}, { sql: args.sql }, ctx);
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
      description: `Admins only. Reads Ashby (never writes). op is one of: ${HIKU_ASHBY_READ_OPS.join(', ')}. find_candidates takes name or email; candidate, candidate_notes, candidate_applications take candidate_id; application, application_history, application_feedback, interview_schedules take application_id; job, interview_plan, job_applications (optional status) take job_id; jobs (optional job_status) and tags take nothing. 3 reads a turn. Notes and feedback answers come back as untrusted text.`,
      input: hikuAshbyReadArgs,
      label: 'Reading Ashby',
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
