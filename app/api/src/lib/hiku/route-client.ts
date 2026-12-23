/**
 * Ask Hiku: the loopback route client (design 2.1 and 3.5, rulings R23 and R37).
 *
 * Every tool reaches HIKU through the SAME route a person would use, over loopback, with the
 * signed-in user's own bearer token, so the route's own sign-in check, role, ownership,
 * validation, rate limit and audit apply unchanged. What this file adds:
 *
 *  - A closed list of routes. A call names a method and a FIXED path template from the list
 *    (`/api/roles/:id`); each `:param` must be given and must be a UUID or an opaque Ashby id
 *    (`OPAQUE_ID_RE` of routes/ashby-mission-control.ts) before it is substituted. No path is
 *    ever built from model text, and no other route can be called.
 *  - The token is held in memory for the turn only (`openTurn` when the turn starts on this
 *    machine, `closeTurn` when it ends). It is never stored, logged, put in an error, or sent to
 *    the brain; a call for a turn with no open session is refused without a request.
 *  - `X-Hiku-Ticket` (M056): for an interviewer, on the admin-only routes of HIKU_TICKET_ROUTES, a pass good for
 *    this one request (lib/hiku-ticket.ts), withdrawn when the request ends. No other call carries one, so the
 *    route's own rule answers it.
 *  - `X-Correlation-Id: <tool_call_id>` (a UUIDv4, joinable to hiku_tool_calls) and `X-Forwarded-For: <the originating request's
 *    req.ip>`. Production trusts the loopback hop (`TRUSTED_PROXY="loopback"`), so the global
 *    per-IP limiter and every IP-keyed bucket count the user's own address, not 127.0.0.1.
 *  - Limits: at most `HIKU_MAX_LOOPBACK_PER_TURN` requests per turn (R37; the request past it is
 *    refused as `loopback_limit` and never sent), and the per-user loopback limiter of design 3.5
 *    (60 per rolling 60 s since the slice 1 review: inside an engine turn a full limiter is WAITED out while
 *    the turn's time allows (`ctx.limiterWaitMs`, cancel stops the wait), else refused as `loopback_limit`
 *    so the engine's last answer step runs; outside a turn refused as `rate_limited`). A 429 from any route answers
 *    `rate_limited` with its Retry-After, is never retried, and blocks every further loopback call
 *    of the turn.
 *  - Transport: `redirect: 'error'`, a per-request timeout, a response size cap; anything that is
 *    not a JSON answer is `bad_response`. Failure codes are stable snake_case words, never the
 *    route's error text.
 *
 * A request already sent is not cancelled by the turn's cancel (design 3.8): its answer is read and
 * recorded.
 */

import { isIP } from 'node:net';
import type { HikuHandlerResult, HikuToolContext } from './tools/registry.js';
import { HIKU_TICKET_HEADER, issueHikuTicket } from '../hiku-ticket.js';
import { HikuLoopbackLimiter } from './loopback-limiter.js';

export type HikuRouteMethod = 'GET' | 'POST' | 'PUT';
export type HikuRouteParamKind = 'uuid' | 'opaque';
/**
 * M047 S7: the kinds a query value may be. A route spec names the query keys it accepts and each
 * key's kind; any other key, or a value that does not match its kind, is refused before a request.
 *   uuid     a UUID
 *   day      YYYY-MM-DD
 *   instant  a UTC ISO-8601 instant (2026-12-14T00:00:00.000Z)
 *   int      1 to 6 digits
 *   code     a lower-case code ([a-z][a-z0-9_-]{0,31})
 */
export type HikuRouteQueryKind = 'uuid' | 'day' | 'instant' | 'int' | 'code' | 'tool';

export interface HikuRouteSpec {
  readonly method: HikuRouteMethod;
  readonly template: string;
  readonly params: Readonly<Record<string, HikuRouteParamKind>>;
  /** The query keys this route may be given (GET only), each with its kind. None when absent. */
  readonly query?: Readonly<Record<string, HikuRouteQueryKind>>;
  /**
   * A refusal of this route carries its own reason (`{ "error": "name_taken" }`): the failed result's code is that
   * reason (lower-case letters, digits and underscores only) instead of the generic one for the status. Only the
   * candidate-bucket routes ask for it; every other route keeps `not_found`, `conflict` and the rest.
   */
  readonly reasonOnError?: true;
}

const QUERY_KIND_RE: Readonly<Record<HikuRouteQueryKind, RegExp>> = Object.freeze({
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  day: /^\d{4}-\d{2}-\d{2}$/,
  instant: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/,
  int: /^\d{1,6}$/,
  code: /^[a-z][a-z0-9_-]{0,31}$/,
  // R71: a Hiku tool name ("ashby.pause_mapping"), as the change log's `action` filter takes it.
  tool: /^[a-z][a-z0-9_]{0,40}(?:\.[a-z][a-z0-9_]{0,40}){0,2}$/,
});
const QUERY_KEY_RE = /^[a-z][a-z_]{0,31}$/;

export const UUID_PARAM_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * An opaque Ashby id: the character set of routes/ashby-mission-control.ts (`OPAQUE_ID_RE`), but it must
 * START with a letter or digit, so `.`, `..` and `...` (which fetch would resolve as dot segments and
 * collapse the template onto another route) can never be a parameter.
 */
export const OPAQUE_PARAM_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const DOTS_ONLY_RE = /^\.+$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The routes the read tools of this slice may call. Writes arrive with their slices. */
export const HIKU_READ_ROUTES = Object.freeze({
  rolesList: { method: 'GET', template: '/api/roles', params: {} },
  roleGet: { method: 'GET', template: '/api/roles/:id', params: { id: 'uuid' } },
  roleQuestionParts: { method: 'GET', template: '/api/roles/:id/question-parts', params: { id: 'uuid' } },
  scorecardMetrics: { method: 'GET', template: '/api/scorecards/metrics', params: {} },
  roleScorecard: { method: 'GET', template: '/api/scorecards/roles/:roleId/scorecard', params: { roleId: 'uuid' } },
  phoneHealth: { method: 'GET', template: '/api/phone/health', params: {} },
  phoneHaltState: { method: 'GET', template: '/api/phone/halt-state', params: {} },
  ashbyHealth: { method: 'GET', template: '/api/integrations/ashby/mission-control/health', params: {} },
  ashbyMappings: { method: 'GET', template: '/api/integrations/ashby/mission-control/mappings', params: {} },
} as const satisfies Record<string, HikuRouteSpec>);

/** Largest route answer read (an admin's full agent list carries every JD; 100,000 chars each at most). */
export const HIKU_LOOPBACK_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Largest request body sent (the biggest route body, an agent with a 100,000-char JD, fits). */
export const HIKU_LOOPBACK_MAX_BODY_BYTES = 512 * 1024;

/** Sleep `ms`, or until `signal` aborts (false then). */
function waitFor(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
export const HIKU_LOOPBACK_TIMEOUT_MS = 15_000;

export interface HikuTurnSession {
  /** The signed-in user's bearer token (never stored, logged or sent to the brain). */
  token: string;
  userId: string;
  /** The originating request's `req.ip`; forwarded only when it is a plain IP address. */
  clientIp: string | null;
}

export interface HikuRouteClientOptions {
  /** The API's own port (`PORT`); a function so a test server's port can be read after listen. */
  port: number | (() => number);
  maxPerTurn: number;
  limiter?: HikuLoopbackLimiter;
  routes?: readonly HikuRouteSpec[];
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}

interface Session extends HikuTurnSession {
  count: number;
  blocked: boolean;
  /** Per-turn facts the write tools keep (R52 / R53: one create per turn, a tool refused after an unknown outcome). */
  memo: Map<string, unknown>;
}

function failed(code: string, httpStatus?: number): HikuHandlerResult {
  return httpStatus === undefined ? { status: 'failed', code } : { status: 'failed', code, httpStatus };
}

function statusCode(status: number): string {
  if (status === 400 || status === 422) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 503) return 'unavailable';
  return 'route_error';
}

function retryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const n = Number(header.trim());
  if (Number.isFinite(n) && n >= 0) return Math.min(3_600, Math.ceil(n));
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, Math.min(3_600, Math.ceil((at - Date.now()) / 1000))) : undefined;
}

async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

const TEMPLATE_PARAM_RE = /:([A-Za-z][A-Za-z0-9]*)/g;

export class HikuRouteClient {
  readonly #sessions = new Map<string, Session>();
  readonly #routes: ReadonlyMap<string, HikuRouteSpec>;
  readonly #port: () => number;
  readonly #maxPerTurn: number;
  readonly #limiter: HikuLoopbackLimiter;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #fetch: typeof fetch;

  constructor(options: HikuRouteClientOptions) {
    const routes = new Map<string, HikuRouteSpec>();
    for (const spec of (options.routes ?? Object.values(HIKU_READ_ROUTES)) as readonly HikuRouteSpec[]) {
      const declared = [...spec.template.matchAll(TEMPLATE_PARAM_RE)].map((m) => m[1]).sort();
      if (!spec.template.startsWith('/api/') || /[?#@\s]|\/\.\.?(\/|$)/.test(spec.template)
        || declared.join(',') !== Object.keys(spec.params).sort().join(',')) {
        throw new Error(`hiku_route_spec_invalid:${spec.method} ${spec.template}`);
      }
      const query: Readonly<Record<string, HikuRouteQueryKind>> = spec.query ?? {};
      const queryEntries = Object.entries(query) as Array<[string, HikuRouteQueryKind]>;
      if ((spec.method !== 'GET' && queryEntries.length > 0)
        || !queryEntries.every(([key, kind]) => QUERY_KEY_RE.test(key) && Object.prototype.hasOwnProperty.call(QUERY_KIND_RE, kind))) {
        throw new Error(`hiku_route_spec_invalid:${spec.method} ${spec.template}`);
      }
      const key = `${spec.method} ${spec.template}`;
      // The same route listed twice (two slices both read it) merges its query keys; a key listed
      // with two different kinds is a spec error.
      const earlier = routes.get(key);
      const mergedQuery: Record<string, HikuRouteQueryKind> = { ...(earlier?.query ?? {}) };
      for (const [name, kind] of queryEntries) {
        if (mergedQuery[name] !== undefined && mergedQuery[name] !== kind) throw new Error(`hiku_route_spec_invalid:${key}`);
        mergedQuery[name] = kind;
      }
      routes.set(key, Object.freeze({ ...spec, params: Object.freeze({ ...spec.params }), query: Object.freeze(mergedQuery) }));
    }
    this.#routes = routes;
    const port = options.port;
    this.#port = typeof port === 'function' ? port : () => port;
    this.#maxPerTurn = options.maxPerTurn;
    this.#limiter = options.limiter ?? new HikuLoopbackLimiter();
    this.#timeoutMs = options.timeoutMs ?? HIKU_LOOPBACK_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? HIKU_LOOPBACK_MAX_RESPONSE_BYTES;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  /** Hold the user's token for one turn on this machine. */
  openTurn(turnId: string, session: HikuTurnSession): void {
    const clientIp = typeof session.clientIp === 'string' && isIP(session.clientIp.replace(/^::ffff:/, '')) !== 0
      ? session.clientIp.replace(/^::ffff:/, '')
      : null;
    this.#sessions.set(turnId, { token: session.token, userId: session.userId, clientIp, count: 0, blocked: false, memo: new Map() });
  }

  /** Forget the token (the turn ended on this machine). */
  closeTurn(turnId: string): void {
    this.#sessions.delete(turnId);
  }

  hasSession(turnId: string): boolean {
    return this.#sessions.has(turnId);
  }

  /**
   * The turn's own memo (R52 / R53), shared by every step of the turn on this machine, the repair
   * step included, and forgotten with the token. Null when the turn has no session here.
   */
  turnMemo(turnId: string, userId: string): Map<string, unknown> | null {
    const session = this.#sessions.get(turnId);
    return session && session.userId === userId ? session.memo : null;
  }

  /** Loopback requests sent (or refused at the per-turn cap) for a turn so far. */
  loopbackCount(turnId: string): number {
    return this.#sessions.get(turnId)?.count ?? 0;
  }

  /** Never serialise a held token. */
  toJSON(): Record<string, unknown> {
    return { routes: this.#routes.size, open_turns: this.#sessions.size };
  }

  /**
   * Call one listed route as the turn's user. `params` fill the template's `:name` parts and must
   * be exactly the template's parameters, each a UUID or an opaque id as the route list says.
   * `query` (GET only, M047 S7): keys the route spec lists, each value matching its kind; sent in
   * sorted key order, and the URL is checked to carry exactly that query.
   */
  async call(
    method: HikuRouteMethod,
    pathTemplate: string,
    params: Readonly<Record<string, string>>,
    body: unknown,
    ctx: Pick<HikuToolContext, 'turnId' | 'userId' | 'callId' | 'deadline'> & Partial<Pick<HikuToolContext, 'role' | 'signal' | 'limiterWaitMs'>>,
    query?: Readonly<Record<string, string>>,
    /**
     * S10 review (R63): `noBlock` — a 429 from this read does not block the rest of the turn (the halt's
     * preview read); `essential` — the halt of all calling itself: never refused by Hiku's own limiter, the
     * turn's loopback cap or an earlier 429 (the route's own limits still apply; a 429 it answers is an
     * unknown outcome).
     */
    options: { noBlock?: boolean; essential?: boolean } = {},
  ): Promise<HikuHandlerResult> {
    const spec = this.#routes.get(`${method} ${pathTemplate}`);
    if (!spec) return failed('route_not_allowed');
    const given = Object.keys(params ?? {});
    const wanted = Object.keys(spec.params);
    if (given.length !== wanted.length || !wanted.every((name) => Object.prototype.hasOwnProperty.call(params, name))) {
      return failed('invalid_route_param');
    }
    for (const name of wanted) {
      const value = params[name];
      const re = spec.params[name] === 'uuid' ? UUID_PARAM_RE : OPAQUE_PARAM_RE;
      if (typeof value !== 'string' || DOTS_ONLY_RE.test(value) || !re.test(value)) return failed('invalid_route_param');
    }
    const path = spec.template.replace(TEMPLATE_PARAM_RE, (_m, name: string) => encodeURIComponent(params[name]));
    const allowedQuery = spec.query ?? {};
    const queryKeys = Object.keys(query ?? {}).sort();
    for (const name of queryKeys) {
      const kind = Object.prototype.hasOwnProperty.call(allowedQuery, name) ? allowedQuery[name] : undefined;
      const value = (query as Record<string, unknown>)[name];
      if (kind === undefined || typeof value !== 'string' || !QUERY_KIND_RE[kind].test(value)) return failed('invalid_route_param');
    }
    const search = queryKeys.length === 0 ? '' : `?${new URLSearchParams(queryKeys.map((name) => [name, (query as Record<string, string>)[name]])).toString()}`;
    const url = `http://127.0.0.1:${this.#port()}${path}${search}`;
    // Defence in depth: the URL fetch will request must have exactly the path (and query) built
    // here (no dot segment resolved, nothing re-encoded), or the call never leaves.
    try {
      const parsed = new URL(url);
      if (parsed.pathname !== path || parsed.search !== search) return failed('invalid_args');
    } catch {
      return failed('invalid_args');
    }

    let payload: string | undefined;
    if (body !== undefined && body !== null) {
      if (method === 'GET') return failed('invalid_route_body');
      try {
        payload = JSON.stringify(body);
      } catch {
        return failed('invalid_route_body');
      }
      if (Buffer.byteLength(payload, 'utf8') > HIKU_LOOPBACK_MAX_BODY_BYTES) return failed('request_body_too_large');
    }

    const session = this.#sessions.get(ctx.turnId);
    if (!session || session.userId !== ctx.userId) return failed('no_session');
    if (session.blocked && !options.essential) return { status: 'rate_limited' };
    session.count += 1;
    if (session.count > this.#maxPerTurn && !options.essential) return failed('loopback_limit');
    if (!options.essential) {
      for (;;) {
        const take = this.#limiter.take(session.userId);
        if (take.ok) break;
        // Slice 1 review: inside an engine turn, wait for a free slot while the turn's time allows.
        if (!ctx.limiterWaitMs) return { status: 'rate_limited', retryAfterS: take.retryAfterS };
        const waitMs = Math.max(250, take.retryAfterS * 1000);
        if (ctx.signal?.aborted) return failed('turn_stopped');
        if (waitMs > ctx.limiterWaitMs()) return failed('loopback_limit');
        if (!(await waitFor(waitMs, ctx.signal))) return failed('turn_stopped');
      }
    }

    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${session.token}`,
    };
    // The bare tool-call id (a UUIDv4, the only form lib/correlation.ts accepts), so the wrapped
    // route's audit row carries the hiku_tool_calls id as its correlation id.
    if (typeof ctx.callId === 'string' && UUID_V4_RE.test(ctx.callId)) headers['x-correlation-id'] = ctx.callId.toLowerCase();
    if (session.clientIp) headers['x-forwarded-for'] = session.clientIp;
    if (payload !== undefined) headers['content-type'] = 'application/json';
    // An interviewer only: an admin passes these routes as themselves, and a viewer has no tools.
    const ticket = ctx.role === 'interviewer'
      ? issueHikuTicket({ userId: session.userId, method, template: spec.template, target: `${path}${search}` })
      : null;
    if (ticket) headers[HIKU_TICKET_HEADER] = ticket.value;

    let response: Response;
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    // The handler's own deadline too (S4 review M1b: a confirm-time handler's timeout aborts it; the
    // turn's cancel signal is NOT used here, design 3.8). A request already sent may still have been
    // done by the route: the caller treats that outcome as unknown.
    const signal = ctx.deadline ? AbortSignal.any([timeout, ctx.deadline]) : timeout;
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        body: payload,
        redirect: 'error',
        signal,
      });
    } catch {
      return failed(timeout.aborted || ctx.deadline?.aborted ? 'timeout' : 'transport_error');
    } finally {
      ticket?.release();
    }

    if (response.status === 429) {
      if (!options.noBlock && !options.essential) session.blocked = true;
      await response.body?.cancel().catch(() => undefined);
      const retryAfterS = retryAfterSeconds(response.headers.get('retry-after'));
      // httpStatus 429 marks a refusal that came back from the route (the request WAS sent); the
      // local refusals above carry none (S4 review M1).
      return retryAfterS === undefined ? { status: 'rate_limited', httpStatus: 429 } : { status: 'rate_limited', retryAfterS, httpStatus: 429 };
    }
    let text: string | null;
    try {
      text = await readCapped(response, this.#maxResponseBytes);
    } catch {
      return failed(timeout.aborted ? 'timeout' : 'transport_error', response.status);
    }
    if (text === null) return failed('response_too_large', response.status);
    if (response.status < 200 || response.status > 299) {
      if (spec.reasonOnError === true && response.status >= 400 && response.status < 500 && response.status !== 408) {
        try {
          const reason = (JSON.parse(text) as { error?: unknown }).error;
          if (typeof reason === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(reason)) return failed(reason, response.status);
        } catch {
          // No readable reason: the generic code for the status.
        }
      }
      return failed(statusCode(response.status), response.status);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return failed('bad_response', response.status);
    }
    return { status: 'ok', raw, httpStatus: response.status };
  }
}
