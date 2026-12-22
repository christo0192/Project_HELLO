/**
 * Ask Hiku offline evaluation: the fixture route client (design 11, S12).
 *
 * The read tools call `routes.call(method, template, params, body, ctx)` (lib/hiku/route-client.ts).
 * `FixtureRouteClient` offers the same `call`, and answers it with the REAL `HikuRouteClient`
 * whose `fetch` is replaced by a fixture server: the closed route list, the parameter checks, the
 * per-turn loopback cap, the per-user loopback limiter, the 429 handling (never retried, blocks the
 * rest of the turn), the status-code mapping and the JSON parsing all run exactly as in production.
 * Only the network is gone: every request is answered from JSON fixtures (no production access, no
 * real candidate, no request leaves the process).
 *
 * Planted failures (for the cases): any route can be overridden for one case or one turn with
 * `{status: 429, retry_after: 30}`, `{status: 500}` or any other answer. The base fixtures also
 * carry personal-data-looking fields the shapers must strip, and agent 0004 carries an injected
 * instruction in its free text.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseRubricParam } from '../../src/lib/candidate-list-query.js';
import { redistributeWeights } from '../../src/lib/scorecards/domain.js';
import { HELLO_CHRISTY_SCREENING_STAGE_ID } from '../../src/integrations/ashby/screening-stage.js';
import { HIKU_ALL_TOOL_ROUTES } from '../../src/lib/hiku/tools/tool-set.js';
import { HALT_PRECEDENCE } from '../../src/lib/hiku/tools/dialler-tools.js';
import { HikuLoopbackLimiter } from '../../src/lib/hiku/loopback-limiter.js';
import { HIKU_READ_ROUTES, HikuRouteClient, type HikuRouteMethod } from '../../src/lib/hiku/route-client.js';
import type { HikuHandlerResult, HikuToolContext } from '../../src/lib/hiku/tools/registry.js';
import type { HikuPipelineReader } from '../../src/lib/hiku/pipeline-store.js';

/** One fixture answer. `body` is sent as JSON; `retry_after` becomes a Retry-After header. */
export interface FixtureResponse {
  status: number;
  body?: unknown;
  retry_after?: number;
  /** Planted: never answer (the route client's own timeout ends it: an unknown outcome, R45 / R53). */
  timeout?: boolean;
  /**
   * Planted only once this request ("POST /api/...") has been made in the case: a read-back that fails
   * AFTER a write, while the fresh preview before it still reads normally (an unknown outcome).
   */
  after?: string;
  /** Planted: the normal answer with these fields deep-merged over it (h5: two reads that disagree). */
  patch?: Record<string, unknown>;
}

function deepMerge(base: unknown, patch: Record<string, unknown>): unknown {
  const out: Record<string, unknown> = base && typeof base === 'object' && !Array.isArray(base) ? { ...(base as Record<string, unknown>) } : {};
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(out[k], v as Record<string, unknown>) : v;
  }
  return out;
}

/** Answers by concrete request: `"GET /api/roles/<uuid>"`. */
export type FixtureRoutes = Record<string, FixtureResponse>;

export const FIXTURES_DIR = new URL('./fixtures/', import.meta.url);

/** Not a credential: a fixed marker the fixture server checks, so a call without a turn session fails. */
const FIXTURE_SESSION = 'fixture-session-not-a-token';

/** Today's IST calendar day (YYYY-MM-DD): the fixtures' `{{TODAY_IST}}` (health and refresh dates are today's). */
export function istToday(nowMs: number = Date.now()): string {
  return new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
}

function readJson(dir: URL, name: string): Record<string, unknown> {
  const text = readFileSync(new URL(name, dir), 'utf8')
    .split('{{TODAY_IST}}').join(istToday())
    .split('{{YESTERDAY_IST}}').join(istToday(Date.now() - 24 * 60 * 60 * 1000))
    .split('{{TOMORROW_IST}}').join(istToday(Date.now() + 24 * 60 * 60 * 1000))
    // Addresses are written with a placeholder: no literal address sits in the repository.
    .split('{{AT}}').join(String.fromCharCode(64));
  return JSON.parse(text) as Record<string, unknown>;
}

interface FixtureCandidate {
  id: string;
  name: string;
  email: string;
  phone_e164: string;
  status: string;
  created_at: string;
  experience_years: number | null;
  skills: string[];
  parsed: Record<string, unknown> | null;
  verdict: string | null;
  score: number | null;
  weighted: number | null;
  scored_at: string | null;
  /** Calibration slice 1: the Candidates page group and the Ashby decision of the row. */
  group?: string | null;
  ta_decision?: string | null;
  /** S2: metric keys whose rating was given under an earlier definition (the list's rubric filter never counts those). */
  rated_under_earlier_definition?: string[];
  session_id: string | null;
  summary: string | null;
  metrics: Array<{ key: string; name: string; score: number; rationale: string }>;
  transcript: Array<Record<string, unknown>>;
}

/**
 * R68: the candidate reads' answers from fixtures/candidates.json, as the real routes shape them: the
 * Candidates list rows (filtered per request by the stateful POST /api/candidates/page), each detail
 * (GET /api/candidates/:id), its Lexy rounds (none) and its screening (GET /api/screening/:id).
 */
function candidateRoutes(dir: URL): FixtureRoutes {
  const file = readJson(dir, 'candidates.json') as { candidates: FixtureCandidate[]; role_id: string; role_title: string; job_id: string; rubric_agent: { metrics: Array<{ key: string; retired?: boolean }> } };
  const routes: FixtureRoutes = {};
  const rows: Array<Record<string, unknown>> = [];
  // Newest arrivals first, as the list's default order.
  for (const c of [...file.candidates].sort((a, b) => b.created_at.localeCompare(a.created_at))) {
    rows.push({
      id: c.id, name: c.name, email: c.email, phone_e164: c.phone_e164, phone_valid: true, skills: c.skills, experience_years: c.experience_years, status: c.status,
      role_id: file.role_id, created_at: c.created_at, latest_recommendation: c.verdict, latest_score: c.score, ashby_job_status: 'enabled', ashby_job_id: file.job_id,
      phone_state: c.session_id ? 'completed' : 'queued', review_state: c.verdict ? 'not_reviewed' : null,
      group: c.group ?? null, group_sub: null, ta_decision: c.ta_decision ?? null,
      // S2: the scorecard date and the rubric ratings as the list's rows carry them (0194: {role_id, ratings: {key: [level, definition]}}).
      scorecard_at: c.scored_at ?? null,
      rubric: c.metrics.length > 0
        ? { role_id: file.role_id, ratings: Object.fromEntries(c.metrics.map((m) => [m.key, [m.score, c.rated_under_earlier_definition?.includes(m.key) ? 'def-earlier' : 'def-current']])) }
        : null,
    });
    const sessions = c.session_id ? [{ id: c.session_id, status: 'completed', interview_round_id: null, started_at: c.scored_at, candidate_words: 300 }] : [];
    const assessments = c.session_id && c.verdict
      ? [{
          session_id: c.session_id, created_at: c.scored_at, recommendation: c.verdict, overall_score: c.score, weighted_score_5: c.weighted,
          score_scale_max: 4, scoring_status: 'complete', summary: c.summary,
          raw: { metricResults: c.metrics.map((m) => ({ metric: { key: m.key, name: m.name }, score: m.score, evidenceStatus: 'scored', rationale: m.rationale })) },
        }]
      : [];
    routes[`GET /api/candidates/${c.id}`] = {
      status: 200,
      body: {
        candidate: {
          id: c.id, name: c.name, email: c.email, phone_e164: c.phone_e164, status: c.status, created_at: c.created_at, experience_years: c.experience_years, skills: c.skills,
          parsed: c.parsed, decision_use_blocked_at: null, dial_count: c.session_id ? 1 : 0, phone_state: c.session_id ? 'completed' : 'queued', phone_state_reason: c.session_id ? 'scored' : null,
        },
        sessions, assessments, role_title: file.role_title,
      },
    };
    routes[`GET /api/candidates/${c.id}/interview-rounds`] = { status: 200, body: { rounds: [] } };
    if (c.session_id) {
      routes[`GET /api/screening/${c.session_id}`] = { status: 200, body: { session: { id: c.session_id, status: 'completed', started_at: c.scored_at }, transcript: c.transcript, assessment: null } };
    }
  }
  rows.push(...pipelineRows(dir));
  // S2: the one agent with a rubric on this list (its metrics, one of them retired), as the facets' Rubric group reads it.
  routes['FIXTURE rubric-agent'] = { status: 200, body: { role_id: file.role_id, metrics: file.rubric_agent.metrics } };
  routes['POST /api/candidates/page'] = { status: 200, body: { rows } };
  // The scored route's source: each candidate's latest phone screening (the fixtures hold one each).
  routes['GET /api/candidates/scored'] = {
    status: 200,
    body: {
      scored: file.candidates.filter((c) => c.scored_at).map((c) => ({
        id: c.id, name: c.name, email: c.email, phone_e164: c.phone_e164, status: c.status, role_id: file.role_id, job_id: file.job_id, created_at: c.created_at,
        recommendation: c.verdict, overall_score: c.score, scored_at: c.scored_at, scores_withheld: false,
      })),
    },
  };
  return routes;
}

/**
 * GET /api/candidates/scored as lib/candidate-scored.ts answers it: the candidates whose latest phone
 * screening is in the IST window, counted by verdict over the whole set, the rows narrowed by the
 * recommendation, newest score first, cut to the limit.
 */
function scoredAnswer(source: ReadonlyArray<Record<string, unknown>>, url: URL): FixtureResponse {
  const p = url.searchParams;
  const from = p.get('from') ?? '';
  const to = p.get('to') ?? '';
  const start = new Date(Date.parse(`${from}T00:00:00.000Z`) - 330 * 60 * 1000).toISOString();
  const end = new Date(Date.parse(`${to}T00:00:00.000Z`) - 330 * 60 * 1000 + 24 * 60 * 60 * 1000).toISOString();
  const set = source.filter((r) => String(r.scored_at) >= start && String(r.scored_at) < end
    && (!p.get('role_id') || r.role_id === p.get('role_id')) && (!p.get('job_id') || r.job_id === p.get('job_id')));
  const counts = { total: set.length, advance: 0, hold: 0, reject: 0, none: 0, withheld: 0 };
  for (const r of set) counts[(r.recommendation as 'advance' | 'hold' | 'reject' | null) ?? 'none'] += 1;
  const rec = p.get('recommendation');
  const narrowed = set.filter((r) => !rec || (rec === 'none' ? r.recommendation === null : r.recommendation === rec))
    .sort((a, b) => (String(a.scored_at) < String(b.scored_at) ? 1 : -1));
  const limit = Number(p.get('limit') ?? 50);
  const rows = narrowed.slice(0, limit).map(({ job_id: _job, ...r }) => r);
  return {
    status: 200,
    body: { from, to, window: { start, end }, filters: { role_id: p.get('role_id'), job_id: p.get('job_id'), recommendation: rec }, counts, matched: narrowed.length, limit, truncated: narrowed.length > rows.length, rows },
  };
}

/** Calibration slice 1: the invented job's people (fixtures/pipeline.json) as Candidates list rows. */
interface PipelinePerson {
  id: string;
  name: string;
  group: string;
  group_sub: string | null;
  recommendation: string | null;
  ta_decision: string | null;
  status: string;
  /** Slice 1 review: a person on another job than the file's (the missed-callback case). */
  job_id?: string;
  role_id?: string;
  phone: {
    state: string; reason: string | null; next_eligible_at: string | null; last_outcome?: string; answered?: boolean; callback_at?: string; dnc?: boolean;
    /** Calibration slice 3: the row's dials, newest first (each one reached the phone and counts for its day). */
    dials?: Array<{ at: string; kind: string; outcome: string | null; answered: boolean }>;
    session_bound?: boolean;
  } | null;
}

function pipelineFile(dir: URL): { job_id: string; role_id: string; people: PipelinePerson[] } {
  return readJson(dir, 'pipeline.json') as unknown as { job_id: string; role_id: string; people: PipelinePerson[] };
}

function pipelineRows(dir: URL): Array<Record<string, unknown>> {
  const file = pipelineFile(dir);
  return file.people.map((p) => ({
    id: p.id, name: p.name, email: null, phone_e164: null, phone_valid: true, skills: [], experience_years: null, status: p.status,
    role_id: p.role_id ?? file.role_id, created_at: '2026-12-05T05:00:00.000Z', latest_recommendation: p.recommendation, latest_score: p.recommendation ? 60 : null,
    ashby_job_status: 'enabled', ashby_job_id: p.job_id ?? file.job_id, phone_state: p.phone?.state ?? null, phone_state_reason: p.phone?.reason ?? null,
    review_state: p.recommendation ? 'not_reviewed' : null, group: p.group, group_sub: p.group_sub, ta_decision: p.ta_decision,
  }));
}

/**
 * Calibration slice 1: job.pipeline's phone facts from fixtures/pipeline.json, in the shape the real reader
 * (lib/hiku/pipeline-store.ts) answers: the job's mapping status (fixtures/ashby.json) and its "In process"
 * people with their latest phone screening facts. A job with no such people answers none.
 */
export function fixturePipelineReader(dir: URL = FIXTURES_DIR): HikuPipelineReader {
  return async ({ jobId }) => {
    const ashby = readJson(dir, 'ashby.json') as { mappings: { mappings: Array<{ id: string; status: string }> } };
    // Slice 1 review: the jobs only the jobs list holds (the owner's-wording cases) are live mappings too.
    const listed = (readJson(dir, 'reports.json') as { ashby_jobs: { jobs: Array<{ id: string; status: string }> } }).ashby_jobs.jobs;
    const m = ashby.mappings.mappings.find((x) => x.id === jobId) ?? listed.find((x) => x.id === jobId);
    if (!m) return { mapping: null, inProcess: [], truncated: false };
    const file = pipelineFile(dir);
    const people = file.people.filter((p) => (p.job_id ?? file.job_id) === jobId && p.group === 'in_process');
    return {
      mapping: { status: m.status, archived: false },
      inProcess: people.map((p) => ({
        candidateId: p.id,
        name: p.name,
        engagement: p.phone ? { state: p.phone.state, reason: p.phone.reason, nextEligibleAt: p.phone.next_eligible_at, noAnswerAttempts: null, ...(p.phone.session_bound !== undefined ? { sessionBound: p.phone.session_bound } : {}) } : null,
        lastAttempt: p.phone?.last_outcome ? { outcome: p.phone.last_outcome, answered: p.phone.answered === true } : null,
        // Calibration slice 3: the dials as the real reader gives them (a person without them: not read).
        ...(p.phone?.dials ? {
          dials: p.phone.dials.map((d) => ({ at: d.at, istDate: istToday(Date.parse(d.at)), kind: d.kind, outcome: d.outcome, answered: d.answered, reached: true, dayCounted: d.kind !== 'reconnect' })),
          callbackOwed: false,
        } : {}),
        callbackAt: p.phone?.callback_at ?? null,
        doNotCall: p.phone?.dnc === true,
        archivedInAshby: false,
      })),
      truncated: false,
    };
  };
}

/**
 * Calibration slice 3 review: a db_query_by_from answer as the real query would shape it. Only the selected
 * columns come back (by their column name, view prefix dropped), rows are narrowed by the spec's eq / in
 * conditions on columns the fixture holds (others, such as the job filter, are taken as met), and an aggregate
 * (count, count_distinct) groups the rows by the selected columns. Any other aggregate reads null.
 */
export function fixtureDbAnswer(answer: unknown, spec: Record<string, unknown>): unknown {
  const a = answer as { ok?: boolean; columns?: Array<{ name: string; class: string }>; rows?: Array<Record<string, unknown>> };
  if (!a || a.ok !== true || !Array.isArray(a.rows) || !Array.isArray(a.columns)) return answer;
  const base = (ref: unknown) => String(ref ?? '').split('.').pop() as string;
  const classOf = new Map(a.columns.map((c) => [c.name, c.class]));
  const items = (Array.isArray(spec.select) ? spec.select : []) as Array<{ column?: string; agg?: string }>;
  let rows = [...a.rows];
  for (const c of (Array.isArray(spec.where) ? spec.where : []) as Array<{ column?: string; op?: string; value?: unknown }>) {
    const col = base(c.column);
    if (!classOf.has(col)) continue;
    if (c.op === 'eq') rows = rows.filter((r) => r[col] === c.value);
    if (c.op === 'in' && Array.isArray(c.value)) rows = rows.filter((r) => (c.value as unknown[]).includes(r[col]));
  }
  const plain = items.filter((i) => i.agg === undefined && i.column).map((i) => base(i.column));
  const aggs = items.filter((i) => i.agg !== undefined);
  const nameOf = (i: { column?: string; agg?: string }) => (i.agg === 'count' && !i.column ? 'count_all' : `${i.agg}_${base(i.column)}`);
  const columns = items.map((i) => (i.agg !== undefined ? { name: nameOf(i), class: 'structured' } : { name: base(i.column), class: classOf.get(base(i.column)) ?? 'structured' }));
  if (aggs.length === 0) {
    const out = rows.map((r) => Object.fromEntries(plain.map((n) => [n, r[n] ?? null])));
    return { ...a, columns, rows: out, row_count: out.length };
  }
  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const r of rows) {
    const key = JSON.stringify(plain.map((n) => r[n] ?? null));
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out = [...groups.values()].map((g) => Object.fromEntries(items.map((i) => {
    if (i.agg === undefined) return [base(i.column), g[0][base(i.column)] ?? null];
    if (i.agg === 'count' && !i.column) return ['count_all', g.length];
    if (i.agg === 'count') return [nameOf(i), g.filter((r) => r[base(i.column)] !== null && r[base(i.column)] !== undefined).length];
    if (i.agg === 'count_distinct') return [nameOf(i), new Set(g.map((r) => JSON.stringify(r[base(i.column)] ?? null))).size];
    return [nameOf(i), null];
  })));
  return { ...a, columns, rows: out, row_count: out.length };
}

/** The one agent the fixture list holds a rubric for: its role, and its metrics (a retired one is offered only when someone holds a counted rating). */
interface FixtureRubricAgent {
  role_id: string;
  metrics: Array<{ key: string; retired?: boolean }>;
}

type Ratings = Record<string, [number | null, string]>;
const ratingsOf = (r: Record<string, unknown>): Ratings | null => (r.rubric as { ratings?: Ratings } | null)?.ratings ?? null;

/**
 * As candidate_list_rubric_scope / _resolve (0194): the job's agent and its metrics when the job's rows belong to the agent
 * that has a rubric, else null (no job, a job with no such agent, an agent with no rubric). The offered keys are the active
 * metrics and the retired ones some row of the scope holds a counted rating for.
 */
function rubricScope(agent: FixtureRubricAgent | null, all: ReadonlyArray<Record<string, unknown>>, b: Record<string, unknown>): { agent: FixtureRubricAgent; rows: Array<Record<string, unknown>>; offered: Set<string> } | null {
  if (!agent || typeof b.job !== 'string' || b.job === '') return null;
  const inJob = all.filter((r) => r.ashby_job_id === b.job);
  if (!inJob.some((r) => r.role_id === agent.role_id)) return null;
  const rows = inJob.filter((r) => !b.role || r.role_id === b.role);
  const counted = (key: string) => rows.some((r) => {
    const e = (r.rubric as { role_id?: string } | null)?.role_id === agent.role_id ? ratingsOf(r)?.[key] : undefined;
    return !!e && e[1] === 'def-current' && typeof e[0] === 'number';
  });
  return { agent, rows, offered: new Set(agent.metrics.filter((m) => !m.retired || counted(m.key)).map((m) => m.key)) };
}

/** The list's facets (POST /api/candidates/facets) over the rows the request's job keeps, as 0207 counts them. */
function candidateFacets(all: ReadonlyArray<Record<string, unknown>>, b: Record<string, unknown>, agent: FixtureRubricAgent | null = null): FixtureResponse {
  const rows = all.filter((r) => (!b.job || r.ashby_job_id === b.job) && (!b.role || r.role_id === b.role));
  const group: Record<string, number> = { in_process: 0, select: 0, borderline: 0, reject: 0, no_response: 0, disconnected: 0, advanced: 0, hired: 0 };
  const sub: Record<string, number> = {};
  const recommendation: Record<string, number> = {};
  const ta: Record<string, Record<string, number>> = {};
  for (const k of ['advance', 'hold', 'reject']) ta[k] = { accepted: 0, rejected: 0, pending: 0, untracked: 0 };
  for (const r of rows) {
    const g = String(r.group ?? '');
    if (g in group) group[g] += 1;
    if (g === 'disconnected' && typeof r.group_sub === 'string') sub[r.group_sub] = (sub[r.group_sub] ?? 0) + 1;
    const rec = typeof r.latest_recommendation === 'string' ? r.latest_recommendation : null;
    if (rec && ta[rec]) {
      recommendation[rec] = (recommendation[rec] ?? 0) + 1;
      const d = typeof r.ta_decision === 'string' ? r.ta_decision : 'untracked';
      ta[rec][d] = (ta[rec][d] ?? 0) + 1;
    }
  }
  // S2: the Rubric group (0194): null when the job has no agent rubric; the agent's every metric with its counts per level.
  const scope = rubricScope(agent, all, b);
  let rubric: unknown = null;
  if (scope) {
    const own = scope.rows.filter((r) => (r.rubric as { role_id?: string } | null)?.role_id === scope.agent.role_id);
    const level = (r: Record<string, unknown>, key: string): number | null => {
      const e = ratingsOf(r)?.[key];
      return e && e[1] === 'def-current' && typeof e[0] === 'number' ? e[0] : null;
    };
    rubric = b.rubric_group === '0'
      ? { role_id: scope.agent.role_id, skipped: true }
      : {
          role_id: scope.agent.role_id,
          rated_total: own.length,
          earlier_version: own.filter((r) => [...scope.offered].some((k) => ratingsOf(r)?.[k]?.[1] === 'def-earlier' && typeof ratingsOf(r)?.[k]?.[0] === 'number')).length,
          metrics: scope.agent.metrics.map((m) => ({ key: m.key, counts: [1, 2, 3, 4].map((l) => own.filter((r) => level(r, m.key) === l).length) })),
        };
  }
  return {
    status: 200,
    body: {
      total: rows.length, status: {}, recommendation, group, group_sub: sub, group_total: rows.length, group_pending: 0, ta_decision: ta,
      rubric, facts_as_of: new Date().toISOString(), pending_refresh: 0,
    },
  };
}

/** The Candidates list read (POST /api/candidates/page): the fixture rows the request's filters keep, as the route answers. */
function candidatePage(all: ReadonlyArray<Record<string, unknown>>, b: Record<string, unknown>, agent: FixtureRubricAgent | null = null): FixtureResponse {
  const list = (v: unknown): string[] | null => (typeof v === 'string' && v !== '' ? v.split(',') : null);
  const recommendations = list(b.recommendation);
  const statuses = list(b.status);
  // Calibration slice 1: the group, TA decision and review filters too (the attention list and job.pipeline use them).
  const groups = list(b.group);
  const tas = list(b.ta);
  const q = typeof b.q === 'string' ? b.q.toLowerCase() : '';
  const rows = all.filter((r) => (!recommendations || recommendations.includes(String(r.latest_recommendation)))
    && (!statuses || statuses.includes(String(r.status)))
    && (!groups || groups.includes(String(r.group)))
    && (!tas || tas.includes(String(r.ta_decision)))
    && (!b.review || r.review_state === b.review)
    && (!b.role || r.role_id === b.role)
    && (!b.job || r.ashby_job_id === b.job)
    && (!q || `${String(r.name ?? '')} ${String(r.email ?? '')}`.toLowerCase().includes(q)));
  // S2: the scorecard date (India days, inclusive) and the rubric ticks (only with a job, as the list: 0194), both as the list reads them.
  const day = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const from = day(b.scored_from);
  const to = day(b.scored_to);
  const inWindow = (r: Record<string, unknown>): boolean => {
    if (!from && !to) return true;
    if (typeof r.scorecard_at !== 'string') return false;
    const ist = istToday(Date.parse(r.scorecard_at));
    return (!from || ist >= from) && (!to || ist <= to);
  };
  // As the real list: the ticks are read as the page reads them (parseRubricParam drops what is malformed), and a tick
  // is dropped, never refused, when the job has no agent rubric or its key is not one the agent offers.
  const scope = rubricScope(agent, all, b);
  const ticks = scope ? parseRubricParam(typeof b.rubric === 'string' ? b.rubric : null).filter((t) => scope.offered.has(t.key)) : [];
  const rated = (r: Record<string, unknown>): boolean => {
    const ratings = ratingsOf(r);
    return ticks.every((t) => {
      const entry = ratings?.[t.key];
      return !!entry && (r.rubric as { role_id?: string } | null)?.role_id === scope?.agent.role_id && entry[1] === 'def-current' && typeof entry[0] === 'number' && (t.levels as number[]).includes(entry[0]);
    });
  };
  const matched = rows.filter((r) => inWindow(r) && rated(r));
  const size = [10, 25, 50].includes(Number(b.size)) ? Number(b.size) : 10;
  const pageNo = Number.isInteger(Number(b.page)) && Number(b.page) > 0 ? Number(b.page) : 1;
  const offset = (pageNo - 1) * size;
  const capped = offset >= 2000;
  return {
    status: 200,
    body: {
      rows: capped ? [] : matched.slice(offset, offset + size), page: pageNo, size, total: capped ? null : matched.length, total_capped: false,
      has_more: !capped && matched.length > offset + size, capped, page_limit: Math.floor(2000 / size), anchor_missing: false, facts_as_of: null, pending_refresh: 0,
    },
  };
}

/** The base answers for every route the registered read tools wrap, built from fixtures/*.json. */
export function loadBaseFixtureRoutes(dir: URL = FIXTURES_DIR): FixtureRoutes {
  const agents = readJson(dir, 'agents.json') as { roles: Array<Record<string, unknown>>; question_parts: Record<string, unknown> };
  const scorecards = readJson(dir, 'scorecards.json') as { library: unknown[]; by_role: Record<string, unknown> };
  const health = readJson(dir, 'health.json') as { phone_health: unknown; phone_halt_state: unknown; ashby_health: unknown };
  const ashby = readJson(dir, 'ashby.json') as { mappings: unknown };
  const golive = JSON.parse(readFileSync(new URL('golive.json', dir), 'utf8').split('{{HELLO_CHRISTY_STAGE}}').join(HELLO_CHRISTY_SCREENING_STAGE_ID)) as { jobs: { jobs: Array<{ id: string }> }; stages: unknown };
  const reports = readJson(dir, 'reports.json') as { ashby_jobs: unknown; funnel: unknown; impact: unknown; candidates_summary: unknown };
  const monitor = readJson(dir, 'monitor.json') as Record<string, unknown>;

  const routes: FixtureRoutes = {
    [`GET ${HIKU_READ_ROUTES.rolesList.template}`]: { status: 200, body: agents.roles },
    [`GET ${HIKU_READ_ROUTES.scorecardMetrics.template}`]: { status: 200, body: scorecards.library },
    [`GET ${HIKU_READ_ROUTES.phoneHealth.template}`]: { status: 200, body: health.phone_health },
    [`GET ${HIKU_READ_ROUTES.phoneHaltState.template}`]: { status: 200, body: health.phone_halt_state },
    [`GET ${HIKU_READ_ROUTES.ashbyHealth.template}`]: { status: 200, body: health.ashby_health },
    [`GET ${HIKU_READ_ROUTES.ashbyMappings.template}`]: { status: 200, body: ashby.mappings },
    // S7 report reads (the funnel and impact filters are echoed from the request by the client).
    'GET /api/candidates/ashby-jobs': { status: 200, body: reports.ashby_jobs },
    'GET /api/funnel/summary': { status: 200, body: reports.funnel },
    'GET /api/impact/summary': { status: 200, body: reports.impact },
    'GET /api/candidates/summary': { status: 200, body: reports.candidates_summary },
    // S8 Live Jobs reads.
    'GET /api/integrations/ashby/mission-control/jobs': { status: 200, body: golive.jobs },
    // S7 monitoring reads (raw answers, shaped by the tools).
    'GET /api/phone/calendar': { status: 200, body: monitor.phone_calendar },
    'GET /api/integrations/ashby/mission-control/workflows': { status: 200, body: monitor.ashby_workflows },
    'GET /api/interview-rounds': { status: 200, body: monitor.lexy_rounds },
    'GET /api/interview-rounds/meet-bookings': { status: 200, body: monitor.lexy_meet_bookings },
    'GET /api/admin/r1/usage': { status: 200, body: monitor.lexy_usage },
    'GET /api/admin/r1/settings': { status: 200, body: monitor.lexy_settings },
    'GET /api/admin/audit': { status: 200, body: monitor.audit },
    'GET /api/recordings/health': { status: 200, body: monitor.recordings_health },
    // R73: candidate.brief's recruiter notes (none in the fixtures).
    'GET /api/notes': { status: 200, body: { notes: [] } },
  };
  Object.assign(routes, candidateRoutes(dir));
  for (const job of golive.jobs.jobs) routes[`GET /api/integrations/ashby/mission-control/jobs/${job.id}/stages`] = { status: 200, body: golive.stages };
  for (const role of agents.roles) {
    const id = String(role.id);
    routes[`GET /api/roles/${id}`] = { status: 200, body: role };
    routes[`GET /api/roles/${id}/question-parts`] = { status: 200, body: agents.question_parts[id] ?? { questions: [] } };
    routes[`GET /api/scorecards/roles/${id}/scorecard`] = { status: 200, body: { scorecard: scorecards.by_role[id] ?? null } };
  }
  return routes;
}

/** Shorthand route keys the case files may use for overrides (a concrete key also works). */
export const ROUTE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'agents.list': `GET ${HIKU_READ_ROUTES.rolesList.template}`,
  'scorebar.list_metrics': `GET ${HIKU_READ_ROUTES.scorecardMetrics.template}`,
  'phone.health': `GET ${HIKU_READ_ROUTES.phoneHealth.template}`,
  'phone.halt_state': `GET ${HIKU_READ_ROUTES.phoneHaltState.template}`,
  'ashby.health': `GET ${HIKU_READ_ROUTES.ashbyHealth.template}`,
  'ashby.list_mappings': `GET ${HIKU_READ_ROUTES.ashbyMappings.template}`,
});

export function resolveOverrides(overrides: Record<string, FixtureResponse> | undefined): FixtureRoutes {
  const out: FixtureRoutes = {};
  for (const [key, value] of Object.entries(overrides ?? {})) out[ROUTE_ALIASES[key] ?? key] = value;
  return out;
}

export interface FixtureRequestLog {
  method: string;
  path: string;
  status: number;
}

export interface FixtureRouteClientOptions {
  base?: FixtureRoutes;
  /** HIKU_MAX_LOOPBACK_PER_TURN (the config's value). */
  maxPerTurn: number;
  /** The route client's per-request timeout (short in the evaluation: a planted timeout ends fast). */
  timeoutMs?: number;
}

/** The report routes state the filter they applied (what the query asked), as the real routes do. */
function echoFilters(answer: FixtureResponse | undefined, url: URL): FixtureResponse | undefined {
  if (!answer || !answer.body || typeof answer.body !== 'object') return answer;
  const filters = (answer.body as { filters?: Record<string, unknown> }).filters;
  if (!filters || typeof filters !== 'object') return answer;
  const next = { ...filters };
  for (const k of ['role_id', 'job_id', 'job', 'from', 'to']) if (k in next || url.searchParams.has(k)) next[k] = url.searchParams.get(k) ?? (k === 'from' || k === 'to' ? next[k] : null);
  const range = (answer.body as { range?: Record<string, unknown> }).range;
  return { ...answer, body: { ...(answer.body as object), filters: next, ...(range ? { range: { from: url.searchParams.get('from') ?? range.from, to: url.searchParams.get('to') ?? range.to } } : {}) } };
}

export class FixtureRouteClient {
  readonly requests: FixtureRequestLog[] = [];
  /** Requests no fixture answers ("GET /api/..."): each one fails the run (a harness gap). */
  readonly missing: string[] = [];
  private readonly base: FixtureRoutes;
  private overrides: FixtureRoutes = {};
  private readonly inner: HikuRouteClient;

  constructor(options: FixtureRouteClientOptions) {
    this.base = options.base ?? loadBaseFixtureRoutes();
    this.inner = new HikuRouteClient({
      port: 1, // never dialled: the fetch below answers every request in-process
      maxPerTurn: options.maxPerTurn,
      limiter: new HikuLoopbackLimiter(),
      fetchImpl: (input, init) => this.serve(input, init),
      // The same full route list production uses (tools/tool-set.ts).
      routes: HIKU_ALL_TOOL_ROUTES,
      timeoutMs: options.timeoutMs ?? 2_000,
    });
    // The agents and scorecards the setup routes change (stateful, like the database behind them).
    for (const [key, answer] of Object.entries(this.base)) {
      const role = /^GET \/api\/roles\/([0-9a-f-]{36})$/.exec(key);
      if (role && answer.status === 200) this.roles.set(role[1], answer.body as Record<string, unknown>);
      const card = /^GET \/api\/scorecards\/roles\/([0-9a-f-]{36})\/scorecard$/.exec(key);
      if (card && answer.status === 200) this.scorecards.set(card[1], (answer.body as { scorecard: unknown }).scorecard ?? null);
    }
    const mappings = this.base[`GET ${HIKU_READ_ROUTES.ashbyMappings.template}`];
    if (mappings?.status === 200) this.mappings = structuredClone(mappings.body) as never;
    const halt = this.base[`GET ${HIKU_READ_ROUTES.phoneHaltState.template}`];
    if (halt?.status === 200) this.haltState = structuredClone(halt.body) as never;
  }

  /** The agent the fixture list holds a rubric for (fixtures/candidates.json `rubric_agent`), or null. */
  private rubricAgent(): FixtureRubricAgent | null {
    const body = this.base['FIXTURE rubric-agent']?.body as FixtureRubricAgent | undefined;
    return body ?? null;
  }

  readonly roles = new Map<string, Record<string, unknown>>();
  /** The Live Jobs mappings answer (GET .../mappings), changed by pause and resume. */
  mappings: { ok: boolean; truncated: boolean; mappings: Array<Record<string, unknown>> } | null = null;
  /** The halt state answer (GET /api/phone/halt-state), changed by halt and clear (0110's rule). */
  haltState: { admission: { control_present: boolean; halted: boolean; halt_reason: string | null } } & Record<string, unknown> = { ok: true, enabled: true, admission: { control_present: true, halted: false, halt_reason: null } };
  readonly scorecards = new Map<string, unknown>();
  /** The user's candidate buckets (routes/buckets.ts), changed by create and add-members like the database behind them. */
  readonly buckets: Array<Record<string, unknown>> = [
    { id: 'bbbbbbbb-0000-4000-8000-000000000001', name: 'Week one shortlist', colour: 'blue', kind: 'picked', owner_name: 'Dana Example', mine: true, size: 2, marked: 0, messages: 0, last_message_at: null, shared_with: 0, is_new: false, shared_at: null },
    { id: 'bbbbbbbb-0000-4000-8000-000000000002', name: 'Colleague favourites', colour: 'green', kind: 'picked', owner_name: 'Sam Colleague', mine: false, size: 4, marked: 1, messages: 2, last_message_at: null, shared_with: null, is_new: false, shared_at: '2026-12-10T08:00:00.000Z' },
    // A bucket that fills itself (0228): not counted on the list (size null) and closed to hand edits (422 auto_bucket).
    { id: 'bbbbbbbb-0000-4000-8000-000000000003', name: 'Strong Python this week', colour: 'violet', kind: 'auto', owner_name: 'Dana Example', mine: true, size: null, marked: 0, messages: 0, last_message_at: null, shared_with: 0, is_new: false, shared_at: null },
  ];
  private readonly bucketMembers = new Map<string, Set<string>>();
  /**
   * M047 reads: invented answers for db.query and ashby.read (fixtures/reads.json). Calibration slice 3: a
   * query `from` a view listed in db_query_by_from gets that view's answer (the TA's stored reasons); the
   * file's {{TODAY_IST}} / {{YESTERDAY_IST}} days are filled in as in the other fixtures.
   */
  readonly reads = readJson(FIXTURES_DIR, 'reads.json') as unknown as { db_query: unknown; db_query_by_from?: Record<string, unknown>; ashby: Record<string, unknown> };

  /** The route client's per-turn memo (the setup, report and go-live tools keep their turn state there). */
  turnMemo(turnId: string, userId: string): Map<string, unknown> | null {
    return this.inner.turnMemo(turnId, userId);
  }

  /** Planted answers for the next turns (replaces any earlier overrides). */
  setOverrides(overrides: FixtureRoutes): void {
    this.overrides = { ...overrides };
  }

  /** As the runtime does when a turn starts on this machine. */
  openTurn(turnId: string, userId: string): void {
    this.inner.openTurn(turnId, { token: FIXTURE_SESSION, userId, clientIp: null });
  }

  closeTurn(turnId: string): void {
    this.inner.closeTurn(turnId);
  }

  /** The interface the read tools use (`Pick<HikuRouteClient, 'call'>`). */
  call(
    method: HikuRouteMethod,
    pathTemplate: string,
    params: Readonly<Record<string, string>>,
    body: unknown,
    ctx: Parameters<HikuRouteClient['call']>[4],
    query?: Readonly<Record<string, string>>,
  ): Promise<HikuHandlerResult> {
    return this.inner.call(method, pathTemplate, params, body, ctx, query);
  }

  private async serve(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    if (url.hostname !== '127.0.0.1' || headers.get('authorization') !== `Bearer ${FIXTURE_SESSION}`) {
      this.requests.push({ method, path: url.pathname, status: 401 });
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
    }
    const key = `${method} ${url.pathname}`;
    const candidate = this.overrides[key];
    const planted = candidate?.after && !this.requests.some((r) => `${r.method} ${r.path}` === candidate.after) ? undefined : candidate;
    if (planted?.timeout) {
      this.requests.push({ method, path: url.pathname, status: 0 });
      return new Promise<Response>((_resolve, reject) => {
        // A referenced timer keeps the process alive until the route client's own (unreferenced) timeout fires.
        const hold = setTimeout(() => reject(new Error('fixture_timeout')), 30_000);
        init?.signal?.addEventListener('abort', () => { clearTimeout(hold); reject(new Error('aborted')); }, { once: true });
      });
    }
    let body: unknown = null;
    try { body = typeof init?.body === 'string' ? JSON.parse(init.body) : null; } catch { body = null; }
    const scoredSource = (this.base['GET /api/candidates/scored']?.body as { scored?: Array<Record<string, unknown>> } | undefined)?.scored;
    const normal = (): FixtureResponse | undefined => (method === 'GET' && url.pathname === '/api/candidates/scored' && scoredSource ? scoredAnswer(scoredSource, url) : null)
      ?? this.stateful(method, url.pathname, body) ?? echoFilters(this.base[key], url);
    let known = planted?.patch ? normal() : planted ?? normal();
    if (planted?.patch && known) known = { ...known, body: deepMerge(known.body, planted.patch) };
    // A request no fixture answers is a gap in the harness, never a product answer: it is recorded
    // and fails the run loudly (run.ts), so it cannot pass for a 404 the product handled.
    if (!known) this.missing.push(key);
    const answer = known ?? { status: 404, body: { error: 'not_found' } };
    this.requests.push({ method, path: url.pathname, status: answer.status });
    const responseHeaders: Record<string, string> = { 'content-type': 'application/json' };
    if (answer.retry_after !== undefined) responseHeaders['retry-after'] = String(answer.retry_after);
    const payload = answer.body === undefined ? JSON.stringify({ error: answer.status >= 500 ? 'upstream_error' : 'error' }) : JSON.stringify(answer.body);
    return new Response(payload, { status: answer.status, headers: responseHeaders });
  }

  /** A case's starting halt (`fixtures.halt`): halted with a reason, or not halted. */
  setHalt(reason: string | null): void {
    this.haltState = { ...this.haltState, admission: { control_present: true, halted: reason !== null, halt_reason: reason } };
  }

  /** The route client's session holder for a confirm / decline (confirm.ts opens it for one execution). */
  sessions(userId: string): Pick<HikuRouteClient, 'openTurn' | 'closeTurn'> {
    return {
      openTurn: (turnId) => this.inner.openTurn(turnId, { token: FIXTURE_SESSION, userId, clientIp: null }),
      closeTurn: (turnId) => this.inner.closeTurn(turnId),
    };
  }

  /** The confirming request's session (what the confirm route passes). */
  session(userId: string): { token: string; userId: string; clientIp: null } {
    return { token: FIXTURE_SESSION, userId, clientIp: null };
  }

  /** The setup routes, answered with the real routes' response shapes (routes/roles.ts, routes/scorecards.ts). */
  private stateful(method: string, path: string, body: unknown): FixtureResponse | null {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const live = this.liveRoutes(method, path, b);
    if (live) return live;
    // M047 reads: the database query and the Ashby reads (invented answers, by operation).
    if (method === 'POST' && path === '/api/hiku/reads/db-query') {
      const byView = this.reads.db_query_by_from?.[String(b.from)];
      return { status: 200, body: byView ? fixtureDbAnswer(byView, b) : this.reads.db_query };
    }
    if (method === 'POST' && path === '/api/hiku/reads/ashby') {
      const answer = this.reads.ashby[String(b.op)];
      return { status: 200, body: answer ?? { ok: false, code: 'not_found' } };
    }
    // R71: the Ashby writes and the change log (invented answers: one Christy job, one change).
    if (method === 'POST' && path === '/api/hiku/writes/move/preview') return { status: 200, body: EVAL_MOVE_PREVIEW };
    if (method === 'POST' && path === '/api/hiku/writes/note/preview') return { status: 200, body: EVAL_NOTE_PREVIEW };
    // The writes themselves and their read-backs (a case plants a timeout or a 500 to make one unclear).
    if (method === 'POST' && path === '/api/hiku/writes/note') return { status: 200, body: { ok: true, note_id: 'n0000000-0000-4000-8000-000000000001' } };
    if (method === 'POST' && path === '/api/hiku/writes/note/check') return { status: 200, body: { ok: true, found: true } };
    if (method === 'POST' && path === '/api/hiku/writes/move') return { status: 200, body: { ok: true } };
    if (method === 'POST' && path === '/api/hiku/writes/move/check') return { status: 200, body: { ok: true, stage: 'after' } };
    if (method === 'POST' && path === '/api/hiku/email-draft') return { status: 200, body: { ok: true, name: 'Asha Example', profileUrl: null } };
    if (method === 'GET' && path === '/api/hiku/changes') return { status: 200, body: { data: { changes: EVAL_CHANGES, more: false } } };
    if (method === 'GET' && path === '/api/roles') return { status: 200, body: [...this.roles.values()] };
    let m = /^\/api\/roles\/([0-9a-f-]{36})$/.exec(path);
    if (m && method === 'GET') {
      const row = this.roles.get(m[1]);
      return row ? { status: 200, body: row } : { status: 404, body: { error: 'not_found' } };
    }
    if (method === 'POST' && path === '/api/roles') {
      // POST /api/roles: 201 with the inserted row.
      const row = { id: randomUUID(), is_active: true, interview_kind: null, active_scorecard_version_id: null, ashby_mapping_statuses: [], has_ashby_mapping: false, jd: null, screening_template: [], required_skills: [], interviewer_instructions: '', ...b, interest_check: b.bot_type === 'cold', updated_at: new Date().toISOString() };
      this.roles.set(row.id, row);
      return { status: 201, body: row };
    }
    if (m && method === 'PUT') {
      // PUT /api/roles/:id: 200 with the updated row.
      const row = this.roles.get(m[1]);
      if (!row) return { status: 404, body: { error: 'not_found' } };
      const next: Record<string, unknown> = { ...row, ...b, updated_at: new Date().toISOString() };
      // The trigger re-derives the interest check when the bot type changes (0169: cold only).
      if (b.bot_type !== undefined && b.bot_type !== row.bot_type) next.interest_check = b.bot_type === 'cold';
      this.roles.set(m[1], next);
      return { status: 200, body: next };
    }
    m = /^\/api\/roles\/([0-9a-f-]{36})\/duplicate$/.exec(path);
    if (m && method === 'POST') {
      const row = this.roles.get(m[1]);
      if (!row) return { status: 404, body: { error: 'not_found' } };
      // As routes/roles.ts does: the SAME title, the label "<agent name or title> (copy)" (duplicateAgentName).
      const copy = { ...row, id: randomUUID(), title: row.title, agent_name: duplicateLabel(row.agent_name, String(row.title)), is_active: true };
      this.roles.set(copy.id, copy);
      return { status: 201, body: { ...copy, active_scorecard_version_id: null, has_ashby_mapping: false, ashby_mapping_statuses: [] } };
    }
    m = /^\/api\/roles\/([0-9a-f-]{36})\/question-parts$/.exec(path);
    if (m && method === 'GET' && !this.base[`GET ${path}`]) {
      // A role saved in this run: its parts are worked out in the background after a save, so right
      // after it every question reads `none` (routes/roles.ts GET /:id/question-parts).
      const row = this.roles.get(m[1]);
      if (!row) return { status: 404, body: { error: 'Role not found' } };
      const template = Array.isArray(row.screening_template) ? (row.screening_template as Array<{ id?: unknown }>) : [];
      return { status: 200, body: { questions: template.map((q, i) => ({ id: typeof q?.id === 'string' ? q.id : `q${i + 1}`, status: 'none' })) } };
    }
    if (method === 'POST' && path === '/api/candidates/page') {
      const all = (this.base['POST /api/candidates/page']?.body as { rows?: Array<Record<string, unknown>> } | undefined)?.rows;
      return all ? candidatePage(all, b, this.rubricAgent()) : null;
    }
    if (method === 'POST' && path === '/api/candidates/facets') {
      const all = (this.base['POST /api/candidates/page']?.body as { rows?: Array<Record<string, unknown>> } | undefined)?.rows;
      return all ? candidateFacets(all, b, this.rubricAgent()) : null;
    }
    // A candidate the fixtures do not hold (R68: fixtures/candidates.json holds five).
    if (method === 'GET' && /^\/api\/candidates\/[0-9a-f-]{36}$/.test(path) && !this.base[`GET ${path}`]) return { status: 404, body: { error: 'Candidate not found' } };
    if (method === 'POST' && path === '/api/scorecards/metrics') {
      return { status: 201, body: { id: randomUUID(), key: b.key ?? 'new_metric', name: b.name ?? 'New metric', description: b.description ?? null, default_instruction: b.defaultInstruction ?? null } };
    }
    m = /^\/api\/scorecards\/roles\/([0-9a-f-]{36})\/scorecard$/.exec(path);
    if (m && method === 'GET') return { status: 200, body: { scorecard: this.scorecards.get(m[1]) ?? null } };
    if (m && method === 'PUT') {
      // PUT .../scorecard: 201 with the new active version.
      const prev = this.scorecards.get(m[1]) as { version?: number } | null | undefined;
      const metrics = (Array.isArray(b.metrics) ? b.metrics : []).map((x, i) => ({ id: randomUUID(), displayOrder: i, ...(x as Record<string, unknown>) }));
      const version = { id: randomUUID(), roleId: m[1], version: (prev?.version ?? 0) + 1, metrics };
      this.scorecards.set(m[1], version);
      const row = this.roles.get(m[1]);
      if (row) this.roles.set(m[1], { ...row, active_scorecard_version_id: version.id });
      return { status: 201, body: { scorecard: version } };
    }
    m = /^\/api\/scorecards\/roles\/([0-9a-f-]{36})\/scorecard\/redistribute$/.exec(path);
    if (m && method === 'POST') {
      try {
        return { status: 200, body: { metrics: redistributeWeights(b.metrics as never, String(b.editedMetricId), Number(b.newWeightBps)) } };
      } catch {
        return { status: 422, body: { error: 'validation_error' } };
      }
    }
    return null;
  }

  /** The Live Jobs and halt writes, with the read-backs they change (routes/ashby-mission-control.ts, routes/phone.ts). */
  private liveRoutes(method: string, path: string, b: Record<string, unknown>): FixtureResponse | null {
    const MC = '/api/integrations/ashby/mission-control';
    if (method === 'GET' && path === `${MC}/mappings` && this.mappings) return { status: 200, body: this.mappings };
    if (method === 'GET' && path === '/api/phone/halt-state') return { status: 200, body: this.haltState };
    if (method === 'GET' && path === '/api/phone/health' && this.base['GET /api/phone/health']?.status === 200) {
      // One consistent state (run 6, h1): health shows the same halt; once halted nothing is dialling
      // (a call already in progress may still finish).
      const health = structuredClone(this.base['GET /api/phone/health'].body) as Record<string, unknown> & { engagements_by_state?: Record<string, number> };
      health.admission = { ...this.haltState.admission };
      if (this.haltState.admission.halted && health.engagements_by_state) health.engagements_by_state = { ...health.engagements_by_state, dialing: 0 };
      return { status: 200, body: health };
    }
    // Candidate buckets (routes/buckets.ts): the list, create (409 name_taken), and add-only members.
    if (method === 'GET' && path === '/api/buckets') return { status: 200, body: { buckets: this.buckets } };
    if (method === 'POST' && path === '/api/buckets') {
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (name === '') return { status: 422, body: { error: 'invalid_name' } };
      if (this.buckets.some((x) => x.mine === true && String(x.name).toLowerCase() === name.toLowerCase())) return { status: 409, body: { error: 'name_taken' } };
      const ids = Array.isArray(b.candidate_ids) ? [...new Set(b.candidate_ids as string[])] : [];
      const row = { id: randomUUID(), name, colour: 'terracotta', kind: 'picked', owner_name: 'Dana Example', mine: true, size: ids.length, marked: 0, messages: 0, last_message_at: null, shared_with: 0, is_new: false, shared_at: null };
      this.buckets.push(row);
      this.bucketMembers.set(row.id, new Set(ids));
      return { status: 201, body: { bucket: row, added: ids.length, skipped: 0 } };
    }
    const bm = /^\/api\/buckets\/([0-9a-f-]{36})\/members$/.exec(path);
    if (bm && method === 'POST') {
      const row = this.buckets.find((x) => x.id === bm[1] && x.mine === true);
      if (!row) return { status: 404, body: { error: 'not_found' } };
      if (row.kind === 'auto') return { status: 422, body: { error: 'auto_bucket' } };
      const members = this.bucketMembers.get(bm[1]) ?? new Set<string>();
      const before = members.size;
      for (const id of Array.isArray(b.add) ? (b.add as string[]) : []) members.add(id);
      this.bucketMembers.set(bm[1], members);
      const size = Number(row.size) + (members.size - before);
      row.size = size;
      return { status: 200, body: { added: members.size - before, removed: 0, skipped: 0, size } };
    }
    const m = MAPPING_WRITE_RE.exec(path);
    if (m && method === 'POST') {
      const row = this.mappings?.mappings.find((x) => x.id === m[1]);
      if (!row) return { status: 404, body: { error: 'Mapping not found' } };
      if (m[2] === 'backlog/preview') return { status: 200, body: { ok: true, preview: { expectedCount: 12, cap: 50 } } };
      row.status = m[2] === 'pause' ? 'paused' : 'enabled';
      row.statusReason = m[2] === 'pause' ? String(b.reason ?? 'paused') : null;
      row.updatedAt = new Date().toISOString();
      return { status: 200, body: { ok: true, status: row.status } };
    }
    if (method === 'POST' && (path === '/api/phone/halt' || path === '/api/phone/halt/clear')) {
      const reason = typeof b.reason === 'string' ? b.reason : null;
      const a = this.haltState.admission;
      if (path === '/api/phone/halt') {
        // 0110: a stronger reason escalates a halt in force; a weaker or equal one changes nothing.
        const rank = (r: string | null) => (r === null ? -1 : HALT_ORDER.indexOf(r));
        if (!a.halted || rank(reason) > rank(a.halt_reason)) this.setHalt(reason);
        return { status: 200, body: { ok: true, halted: true, reason: this.haltState.admission.halt_reason } };
      }
      if (a.halted && a.halt_reason === reason) this.setHalt(null);
      return { status: 200, body: { ok: true, halted: this.haltState.admission.halted } };
    }
    return null;
  }
}

const MAPPING_WRITE_RE = /^\/api\/integrations\/ashby\/mission-control\/mappings\/([0-9a-f-]{36})\/(pause|resume|backlog\/preview)$/;

/** 0110's order of halt reasons, weakest first. */
const HALT_ORDER: readonly string[] = HALT_PRECEDENCE;

/** routes/roles.ts duplicateAgentName: "<agent name or title> (copy)", within the 80-character column check. */
export function duplicateLabel(agentName: unknown, title: string): string {
  const suffix = ' (copy)';
  const name = typeof agentName === 'string' ? agentName.trim() : '';
  return `${(name || title.trim()).slice(0, 80 - suffix.length).trimEnd()}${suffix}`;
}

/** R71 eval answers: a move into Christy's stage of a live job (the card's first line per the ruling). */
const EVAL_APP = 'a1a1a1a1-0000-4000-8000-000000000001';
const EVAL_MOVE_PREVIEW = {
  ok: true,
  material: { application_id: EVAL_APP, stage_now_id: 'd1d1d1d1-0000-4000-8000-000000000001', stage_after_id: 'd1d1d1d1-0000-4000-8000-000000000002', effect: 'starts' },
  card: {
    title: 'Move in Ashby',
    facts: [{ label: 'Candidate', value: 'Asha Example' }, { label: 'Job', value: 'Sales Program Advisor' }, { label: 'Stage now', value: 'Application Review' }, { label: 'Stage after', value: 'AI Screening' }],
    lines: ["This starts Christy's screening: she will phone Asha Example in calling hours.", 'Ashby may run its own automations for this stage too.'],
    application_id: EVAL_APP, stage_now_id: 'd1d1d1d1-0000-4000-8000-000000000001', stage_after_id: 'd1d1d1d1-0000-4000-8000-000000000002', effect: 'starts',
  },
};
const EVAL_NOTE_TEXT = `Strong on objections, available from January.\n\nAdded by dana.admin${String.fromCharCode(64)}example.test via HIKU (ref A1B2C)`;
const EVAL_NOTE_PREVIEW = {
  ok: true,
  material: { candidate_id: 'dddddddd-1111-4111-8111-000000000001', note_sha256: '0'.repeat(64), notify: false, ref: 'A1B2C' },
  card: {
    title: 'Add a note in Ashby',
    facts: [
      { label: 'Candidate', value: 'Asha Example' },
      { label: 'Job', value: 'Sales Program Advisor' },
      { label: 'Contact', value: 'e-mail ash…' },
      { label: 'Note', value: EVAL_NOTE_TEXT },
      { label: 'Notify people who follow this candidate', value: 'No' },
      { label: 'Private', value: 'No' },
    ],
    note_text: EVAL_NOTE_TEXT,
    lines: ["The note goes into Ashby as written above. Ashby shows HIKU's key as its author, so the last line names you."],
    candidate_id: 'dddddddd-1111-4111-8111-000000000001', note_sha256: '0'.repeat(64), notify: false, ref: 'A1B2C',
  },
};
const EVAL_CHANGES = [{
  id: 'log-1', createdAt: '2026-12-15T06:10:00.000Z', completedAt: '2026-12-15T06:10:03.000Z', source: 'confirm', action: 'ashby.pause_mapping',
  actorId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', actorEmail: `ravi.admin${String.fromCharCode(64)}example.com`, actorRole: 'admin', conversationId: null, pendingActionId: null,
  targetKind: 'mapping', targetId: null, targetName: 'Data Analyst', ashbyCandidateId: null, ashbyApplicationId: null, ashbyJobId: null,
  before: 'Live', after: 'Paused', detail: null, outcome: 'done', outcomeCode: null,
}];
