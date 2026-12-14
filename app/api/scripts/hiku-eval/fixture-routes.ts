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

import { readFileSync } from 'node:fs';
import { HikuLoopbackLimiter } from '../../src/lib/hiku/loopback-limiter.js';
import { HIKU_READ_ROUTES, HikuRouteClient, type HikuRouteMethod } from '../../src/lib/hiku/route-client.js';
import type { HikuHandlerResult, HikuToolContext } from '../../src/lib/hiku/tools/registry.js';

/** One fixture answer. `body` is sent as JSON; `retry_after` becomes a Retry-After header. */
export interface FixtureResponse {
  status: number;
  body?: unknown;
  retry_after?: number;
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

  const routes: FixtureRoutes = {
    [`GET ${HIKU_READ_ROUTES.rolesList.template}`]: { status: 200, body: agents.roles },
    [`GET ${HIKU_READ_ROUTES.scorecardMetrics.template}`]: { status: 200, body: scorecards.library },
    [`GET ${HIKU_READ_ROUTES.phoneHealth.template}`]: { status: 200, body: health.phone_health },
    [`GET ${HIKU_READ_ROUTES.phoneHaltState.template}`]: { status: 200, body: health.phone_halt_state },
    [`GET ${HIKU_READ_ROUTES.ashbyHealth.template}`]: { status: 200, body: health.ashby_health },
    [`GET ${HIKU_READ_ROUTES.ashbyMappings.template}`]: { status: 200, body: ashby.mappings },
  };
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
    });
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
    ctx: Pick<HikuToolContext, 'turnId' | 'userId' | 'callId'>,
  ): Promise<HikuHandlerResult> {
    return this.inner.call(method, pathTemplate, params, body, ctx);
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
    const answer = this.overrides[key] ?? this.base[key] ?? { status: 404, body: { error: 'not_found' } };
    this.requests.push({ method, path: url.pathname, status: answer.status });
    const responseHeaders: Record<string, string> = { 'content-type': 'application/json' };
    if (answer.retry_after !== undefined) responseHeaders['retry-after'] = String(answer.retry_after);
    const payload = answer.body === undefined ? JSON.stringify({ error: answer.status >= 500 ? 'upstream_error' : 'error' }) : JSON.stringify(answer.body);
    return new Response(payload, { status: answer.status, headers: responseHeaders });
  }
}
