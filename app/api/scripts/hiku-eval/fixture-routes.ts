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
import { redistributeWeights } from '../../src/lib/scorecards/domain.js';
import { HELLO_CHRISTY_SCREENING_STAGE_ID } from '../../src/integrations/ashby/screening-stage.js';
import { HIKU_ALL_TOOL_ROUTES } from '../../src/lib/hiku/tools/tool-set.js';
import { HikuLoopbackLimiter } from '../../src/lib/hiku/loopback-limiter.js';
import { HIKU_READ_ROUTES, HikuRouteClient, type HikuRouteMethod } from '../../src/lib/hiku/route-client.js';
import type { HikuHandlerResult, HikuToolContext } from '../../src/lib/hiku/tools/registry.js';

/** One fixture answer. `body` is sent as JSON; `retry_after` becomes a Retry-After header. */
export interface FixtureResponse {
  status: number;
  body?: unknown;
  retry_after?: number;
  /** Planted: never answer (the route client's own timeout ends it: an unknown outcome, R45 / R53). */
  timeout?: boolean;
}

/** Answers by concrete request: `"GET /api/roles/<uuid>"`. */
export type FixtureRoutes = Record<string, FixtureResponse>;

export const FIXTURES_DIR = new URL('./fixtures/', import.meta.url);

/** Not a credential: a fixed marker the fixture server checks, so a call without a turn session fails. */
const FIXTURE_SESSION = 'fixture-session-not-a-token';

function readJson(dir: URL, name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as Record<string, unknown>;
}

/** The base answers for every route the registered read tools wrap, built from fixtures/*.json. */
export function loadBaseFixtureRoutes(dir: URL = FIXTURES_DIR): FixtureRoutes {
  const agents = readJson(dir, 'agents.json') as { roles: Array<Record<string, unknown>>; question_parts: Record<string, unknown> };
  const scorecards = readJson(dir, 'scorecards.json') as { library: unknown[]; by_role: Record<string, unknown> };
  const health = readJson(dir, 'health.json') as { phone_health: unknown; phone_halt_state: unknown; ashby_health: unknown };
  const ashby = readJson(dir, 'ashby.json') as { mappings: unknown };
  const golive = JSON.parse(readFileSync(new URL('golive.json', dir), 'utf8').split('{{HELLO_CHRISTY_STAGE}}').join(HELLO_CHRISTY_SCREENING_STAGE_ID)) as { jobs: { jobs: Array<{ id: string }> }; stages: unknown };
  const reports = readJson(dir, 'reports.json') as { ashby_jobs: unknown; funnel: unknown; impact: unknown; candidates_summary: unknown };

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
  };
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
  }

  readonly roles = new Map<string, Record<string, unknown>>();
  readonly scorecards = new Map<string, unknown>();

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
    const planted = this.overrides[key];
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
    const answer = planted ?? this.stateful(method, url.pathname, body) ?? echoFilters(this.base[key], url) ?? { status: 404, body: { error: 'not_found' } };
    this.requests.push({ method, path: url.pathname, status: answer.status });
    const responseHeaders: Record<string, string> = { 'content-type': 'application/json' };
    if (answer.retry_after !== undefined) responseHeaders['retry-after'] = String(answer.retry_after);
    const payload = answer.body === undefined ? JSON.stringify({ error: answer.status >= 500 ? 'upstream_error' : 'error' }) : JSON.stringify(answer.body);
    return new Response(payload, { status: answer.status, headers: responseHeaders });
  }

  /** The setup routes, answered with the real routes' response shapes (routes/roles.ts, routes/scorecards.ts). */
  private stateful(method: string, path: string, body: unknown): FixtureResponse | null {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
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
      const copy = { ...row, id: randomUUID(), title: `${String(row.title)} (copy)`, is_active: true };
      this.roles.set(copy.id, copy);
      return { status: 201, body: { ...copy, active_scorecard_version_id: null, has_ashby_mapping: false, ashby_mapping_statuses: [] } };
    }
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
}
