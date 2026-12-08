/**
 * Lexy's public R1 booking link (M035 S06, dark): the seven routes of contract section 6.
 *
 *   GET  /api/r1/book/consent-template   the newest usable en-IN notice and its item labels
 *   GET  /api/r1/book/slots              the IST grid and a fresh grid token
 *   POST /api/r1/book                    book (or replay) one interview
 *   POST /api/r1/book/manage             what the manage link may see
 *   POST /api/r1/book/manage/move        move the interview to another slot
 *   POST /api/r1/book/manage/cancel      cancel it, optionally withdrawing consent
 *   POST /api/r1/book/manage/consent     consent again to the current notice
 *
 * DARK (D-S06-1). `r1BookBoundary` sits in app.ts after CORS and BEFORE the global per-IP limiter,
 * authentication and every body parser. For exactly these seven method+path pairs it sets
 * `Cache-Control: no-store`, records the monotonic request start and, unless R1, Meet and the public
 * flag are all on (`r1MeetPublicActive`, read on every request), answers `503 booking_disabled` at
 * once: no body read, no limiter, no authentication, no database, no port built, no outbound call.
 * The router repeats the gate (for an isolated mount) and every command re-checks it before any
 * external or commit work. A wrong verb (HEAD included), a trailing slash, other letter case or a
 * suffix is not a booking operation: it falls through to recruiter authentication, as before.
 *
 * BODIES (D-S06-2). `r1BookBodyParser`, mounted before the global 2 MB parser, reads at most 4 KB of
 * JSON for the seven operations. Any parser failure (malformed, oversized, unsupported charset or
 * encoding) answers `400 invalid_request` and nothing else: never a parser message, an issue path or
 * reflected input. The strict schemas belong to the commands. The two GETs take no input: a body is
 * bounded and ignored, and the query string is never read.
 *
 * PORTS. Built per request after the gate, never at import: the service-role client; a read-only
 * Ashby client from the existing ASHBY_API_KEY (one attempt, 5 s; the key-only gate of the calendar
 * lane, not Ashby's write switches), built on its first call; Lexy's Google client, which the
 * preparation step takes from the shared process token cache itself; a release-only Recall client
 * for a move; and the existing queue's enqueue for the ensure_bot recovery. No runner, lane or queue
 * registration happens here.
 *
 * WHAT LEAVES. Only the closed answers of the public http helper: never an id, the on-file email, a
 * typed value, the Meet or manage URL, a capacity or a reason. An unexpected failure answers the
 * closed `503 temporarily_unavailable` (Retry-After 60) and logs one closed setup_error line, never
 * the request, the body or the error object.
 *
 * GET COST (S06 fix round, S06-DRK-2). Each router instance keeps two small in-process caches: the
 * grid for 5 s and the usable notice for 30 s (neither holds personal data). A cached answer reads
 * and writes nothing; only a miss spends the caller's durable `read_ip` bucket (120 an hour) and
 * reads the database, with one read in flight per key. A booking, move or cancel that answers
 * success forgets the grid, and any consent_stale answer forgets the notice, so this process never
 * shows its own change late. Answers stay `Cache-Control: no-store`.
 *
 * CLIENT IP (D-S06-5). `getClientIp(req)`, unchanged: Express's trusted-proxy resolution under the
 * existing TRUSTED_PROXY, never a raw forwarded header. Behind Fly and the Vercel rewrite it can be a
 * shared egress address, so the per-IP throttle bucket is best effort; the email, phone and global
 * buckets are the dependable controls. The user agent is passed as null when empty (the consent
 * proof accepts null or 1..256 characters).
 */

import express, { Router, type NextFunction, type Request, type Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAshbyClient } from '../integrations/ashby/client.js';
import { loadAshbyRuntimeConfig } from '../integrations/ashby/config.js';
import type { AshbyCallOptions, OpaqueRecord } from '../integrations/ashby/types.js';
import { createRecallClient } from '../integrations/recall/client.js';
import { Queue } from '../lib/queue/index.js';
import { PgAdapter } from '../lib/queue/pg-adapter.js';
import { getClientIp } from '../lib/rate-limit.js';
import { getR1Config } from '../lib/r1/config.js';
import { getR1MeetConfig, getR1MeetPublicConfig, r1MeetPublicActive, type R1MeetPublicConfig } from '../lib/r1/meet/config.js';
import { r1MeetAshbyClientLogger } from '../lib/r1/meet/feedback-ashby.js';
import { R1_MEET_QUEUE, type R1MeetJobSpec } from '../lib/r1/meet/jobs.js';
import { createR1MeetLog, r1MeetRecallClientLogger, type R1MeetLog, type R1MeetReleasePort } from '../lib/r1/meet/recall-actions.js';
import { bookR1PublicInterview, R1_PUBLIC_BOOK_BUDGET_MS, type R1PublicBookDeps } from '../lib/r1/meet/public/book.js';
import { createR1PublicTemplateCache, getR1PublicConsentTemplate } from '../lib/r1/meet/public/consent-template.js';
import { r1PublicError, sendR1PublicAnswer, type R1PublicHttpAnswer } from '../lib/r1/meet/public/http.js';
import {
  cancelR1PublicBooking,
  moveR1PublicBooking,
  readR1PublicManage,
  reconsentR1PublicBooking,
  type R1PublicManageDeps,
  type R1PublicManageRequest,
} from '../lib/r1/meet/public/manage.js';
import { bindR1PublicDbDeadline } from '../lib/r1/meet/public/match-facts-store.js';
import { createR1PublicSlotsCache, getR1PublicSlots } from '../lib/r1/meet/public/slots-service.js';
import { createR1MeetPublicStore } from '../lib/r1/meet/public/store.js';
import { supabase } from '../lib/supabase.js';

/** The seven public operations, exact method and full path (contract section 6). */
export const R1_BOOK_OPERATIONS = Object.freeze([
  Object.freeze({ method: 'GET', path: '/api/r1/book/consent-template' }),
  Object.freeze({ method: 'GET', path: '/api/r1/book/slots' }),
  Object.freeze({ method: 'POST', path: '/api/r1/book' }),
  Object.freeze({ method: 'POST', path: '/api/r1/book/manage' }),
  Object.freeze({ method: 'POST', path: '/api/r1/book/manage/move' }),
  Object.freeze({ method: 'POST', path: '/api/r1/book/manage/cancel' }),
  Object.freeze({ method: 'POST', path: '/api/r1/book/manage/consent' }),
] as const);

/** The booking-local JSON bound, in raw wire bytes. */
export const R1_BOOK_BODY_LIMIT = '4kb';

/** True only for one of the seven operations, by exact method and case-sensitive full path. */
export function isR1BookOperation(method: unknown, path: unknown): boolean {
  return typeof method === 'string' && typeof path === 'string'
    && R1_BOOK_OPERATIONS.some((operation) => operation.method === method && operation.path === path);
}

type R1PublicOnConfig = Extract<R1MeetPublicConfig, { status: 'on' }>;
type R1BookAshby = R1PublicBookDeps['ashby'];

export interface R1BookRouterDeps {
  /** The service-role client. Tests pass a double. */
  readonly db?: typeof supabase;
  /**
   * The public-on configuration, or null while R1, Meet or the public flag is off or invalid. Read
   * on every call, never cached, so a flag change applies to the next request (and the next check).
   */
  readonly config?: () => R1PublicOnConfig | null;
  /** Epoch clock (grid token age, RPC `p_now`). */
  readonly now?: () => number;
  /** Monotonic clock (privacy floor, request budget). The boundary and the router must share it. */
  readonly monotonicNow?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly randomUuid?: () => string;
  readonly log?: R1MeetLog;
  /** Key source for the derived HMAC keys; process.env by default. */
  readonly source?: NodeJS.ProcessEnv;
  /** The read-only Ashby port, or null while no usable key exists. Called at most once a request. */
  readonly ashby?: () => R1BookAshby | null;
  /** Tests only: Lexy's Google pair. Production leaves it unset (the shared process cache). */
  readonly google?: R1PublicBookDeps['google'];
  /** The release-only Recall port for a move, or null while Meet is off. */
  readonly recall?: () => R1MeetReleasePort | null;
  /** The existing queue: forwards the spec's payload, dedupKey and maxAttempts unchanged. */
  readonly enqueue?: (spec: R1MeetJobSpec) => Promise<void>;
}

interface Ports {
  readonly db: typeof supabase;
  readonly config: () => R1PublicOnConfig | null;
  readonly active: () => boolean;
  readonly now: () => number;
  readonly monotonicNow: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly randomUuid?: () => string;
  readonly log: () => R1MeetLog;
  readonly source?: NodeJS.ProcessEnv;
  readonly ashby: () => R1BookAshby | null;
  readonly google?: R1PublicBookDeps['google'];
  readonly recall: () => R1MeetReleasePort | null;
  readonly enqueue: (spec: R1MeetJobSpec) => Promise<void>;
}

// One module-level monotonic clock, so the production boundary and router read the same one.
const defaultMonotonicNow = (): number => performance.now();
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

function alert(log: R1MeetLog, type: string): void {
  try { log.error({ error_category: 'r1_meet_public_setup_error', error_type: type }); } catch { /* closed metadata only */ }
}

/** One closed line per process when the public flag is set but its configuration is not valid. */
let invalidConfigReported = false;
function livePublicConfig(log: () => R1MeetLog): R1PublicOnConfig | null {
  try {
    const pub = getR1MeetPublicConfig();
    if (pub.status === 'invalid' && !invalidConfigReported) {
      invalidConfigReported = true;
      alert(log(), 'public_config_invalid');
    }
    return pub.status === 'on' && r1MeetPublicActive(getR1Config(), getR1MeetConfig(), pub) ? pub : null;
  } catch {
    // A switch that cannot be read grants nothing.
    return null;
  }
}

function resolvePorts(deps: R1BookRouterDeps): Ports {
  let built: R1MeetLog | undefined = deps.log;
  const log = (): R1MeetLog => (built ??= createR1MeetLog());
  const db = deps.db ?? supabase;
  const config = deps.config ?? (() => livePublicConfig(log));
  let queue: Queue | null = null;
  return Object.freeze({
    db,
    config,
    active: (): boolean => {
      try { return config() !== null; } catch { return false; }
    },
    now: deps.now ?? Date.now,
    monotonicNow: deps.monotonicNow ?? defaultMonotonicNow,
    sleep: deps.sleep ?? defaultSleep,
    randomUuid: deps.randomUuid,
    log,
    source: deps.source,
    ashby: deps.ashby ?? ((): R1BookAshby | null => {
      const ashby = loadAshbyRuntimeConfig();
      if (!ashby.apiKeyConfigured) return null;
      return createAshbyClient({ apiKey: ashby.apiKey, maxAttempts: 1, timeoutMs: 5000, logger: r1MeetAshbyClientLogger(log()) });
    }),
    google: deps.google,
    recall: deps.recall ?? ((): R1MeetReleasePort | null => {
      const meet = getR1MeetConfig();
      if (!meet.enabled) return null;
      return createRecallClient({ apiKey: meet.recall.apiKey, baseUrl: meet.recall.baseUrl, logger: r1MeetRecallClientLogger(log()) });
    }),
    enqueue: deps.enqueue ?? (async (spec: R1MeetJobSpec): Promise<void> => {
      queue ??= new Queue(new PgAdapter(db as unknown as SupabaseClient), { defaultMaxAttempts: 5 });
      await queue.enqueue(R1_MEET_QUEUE, spec.payload, { dedupKey: spec.dedupKey, maxAttempts: spec.maxAttempts });
    }),
  });
}

/**
 * The Ashby port, built on its first call. No usable key (or a key the client refuses) makes every
 * call fail, which the match flow answers as Ashby unavailable (503 plus its closed alert) at the
 * point the contract order reaches Ashby, never earlier.
 */
function lazyAshby(build: () => R1BookAshby | null): R1BookAshby {
  let client: R1BookAshby | null | undefined;
  const get = (): R1BookAshby => {
    if (client === undefined) {
      try { client = build(); } catch { client = null; }
    }
    if (client === null) throw new Error('r1_public_ashby_unconfigured');
    return client;
  };
  return Object.freeze({
    applicationInfo: async <T = OpaqueRecord>(id: string, extra?: OpaqueRecord, options?: AshbyCallOptions) =>
      get().applicationInfo<T>(id, extra, options),
    candidateInfo: async <T = OpaqueRecord>(id: string, extra?: OpaqueRecord, options?: AshbyCallOptions) =>
      get().candidateInfo<T>(id, extra, options),
    candidateSearch: async <T = OpaqueRecord[]>(email: string, options?: AshbyCallOptions) =>
      get().candidateSearch<T>(email, options),
  });
}

/** The request start the boundary recorded, keyed by response, with the clock that measured it. */
const starts = new WeakMap<Response, { readonly startedAt: number; readonly clock: () => number }>();
function startOf(res: Response, clock: () => number): number {
  const mark = starts.get(res);
  return mark !== undefined && mark.clock === clock ? mark.startedAt : clock();
}

const fullPath = (req: Request): string => req.baseUrl + req.path;
const userAgentOf = (req: Request): string | null => {
  const value = req.get('user-agent');
  return typeof value === 'string' && value.length > 0 ? value : null;
};

/**
 * The early boundary (see the header). Mount it after CORS and before the global per-IP limiter.
 * Reads the flags only: no body, no database, no port.
 */
export function createR1BookBoundary(deps: R1BookRouterDeps = {}) {
  const ports = resolvePorts(deps);
  return function r1BookBoundaryMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (!isR1BookOperation(req.method, fullPath(req))) {
      next();
      return;
    }
    starts.set(res, { startedAt: ports.monotonicNow(), clock: ports.monotonicNow });
    res.setHeader('Cache-Control', 'no-store');
    if (!ports.active()) {
      sendR1PublicAnswer(res, r1PublicError('booking_disabled'));
      return;
    }
    next();
  };
}

/**
 * The booking-local JSON parser (see the header). Mount it before the global JSON parser; the global
 * parser then skips the request it already read.
 */
export function createR1BookBodyParser() {
  const parse = express.json({ limit: R1_BOOK_BODY_LIMIT });
  return function r1BookBodyParserMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (!isR1BookOperation(req.method, fullPath(req))) {
      next();
      return;
    }
    parse(req, res, (error?: unknown) => {
      if (error !== undefined && error !== null) {
        res.setHeader('Cache-Control', 'no-store');
        sendR1PublicAnswer(res, r1PublicError('invalid_request'));
        return;
      }
      next();
    });
  };
}

type Handler = (req: Request, startedAt: number, config: R1PublicOnConfig) => Promise<R1PublicHttpAnswer>;

/** The router, mounted at /api/r1 right after the candidate router. */
export function createR1BookRouter(deps: R1BookRouterDeps = {}): Router {
  const ports = resolvePorts(deps);
  const router = Router({ caseSensitive: true, strict: true });
  const slotsCache = createR1PublicSlotsCache();
  const templateCache = createR1PublicTemplateCache();
  /** A commit this process answered changes the grid; a stale notice means a newer one exists. */
  function forget(answer: R1PublicHttpAnswer, changesGrid: boolean): R1PublicHttpAnswer {
    if (changesGrid && answer.status >= 200 && answer.status < 300) slotsCache.clear();
    if (answer.body.error === 'consent_stale') templateCache.clear();
    return answer;
  }

  function route(method: 'GET' | 'POST', handle: Handler) {
    return (req: Request, res: Response, next: NextFunction): void => {
      // HEAD reaches GET routes in Express; only the exact operation is served here.
      if (req.method !== method || !isR1BookOperation(req.method, fullPath(req))) {
        next();
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      const startedAt = startOf(res, ports.monotonicNow);
      const run = async (): Promise<R1PublicHttpAnswer> => {
        const config = ports.config();
        // The gate again, for a mount without the boundary.
        if (config === null) return r1PublicError('booking_disabled');
        return handle(req, startedAt, config);
      };
      run()
        .catch(() => {
          alert(ports.log(), 'route_unexpected');
          return r1PublicError('temporarily_unavailable');
        })
        .then((answer) => {
          if (!res.headersSent) sendR1PublicAnswer(res, answer);
        })
        .catch(() => undefined);
    };
  }

  /** A read with the request's admission budget; a failure is unavailable, or disabled once off. */
  async function bounded(startedAt: number, read: (bound: ReturnType<typeof bindR1PublicDbDeadline>) => Promise<R1PublicHttpAnswer>) {
    let bound: ReturnType<typeof bindR1PublicDbDeadline> | undefined;
    try {
      bound = bindR1PublicDbDeadline(ports.db, {
        monotonicNow: ports.monotonicNow,
        deadlineAt: startedAt + R1_PUBLIC_BOOK_BUDGET_MS,
        active: ports.active,
      });
      return await read(bound);
    } catch {
      return r1PublicError(ports.active() ? 'temporarily_unavailable' : 'booking_disabled');
    } finally {
      bound?.dispose();
    }
  }

  /** A port that cannot be built is a missing port: the move command answers 503 for a held bot. */
  const recall = (): R1MeetReleasePort | undefined => {
    try { return ports.recall() ?? undefined; } catch { return undefined; }
  };
  const manageDeps = (config: R1PublicOnConfig, withRecall: boolean): R1PublicManageDeps => ({
    db: ports.db,
    config,
    active: ports.active,
    now: ports.now,
    monotonicNow: ports.monotonicNow,
    sleep: ports.sleep,
    log: ports.log(),
    source: ports.source,
    recall: withRecall ? recall() : undefined,
    enqueue: ports.enqueue,
  });
  const manageRequest = (req: Request, startedAt: number): R1PublicManageRequest => ({
    body: req.body,
    startedAt,
    ip: getClientIp(req),
    userAgent: userAgentOf(req),
  });

  // 1. The notice the form shows. The template id stays private.
  router.get('/book/consent-template', route('GET', (req, startedAt) => bounded(startedAt, ({ db, check }) =>
    getR1PublicConsentTemplate({
      db,
      now: ports.now,
      check,
      source: ports.source,
      reads: { cache: templateCache, monotonicNow: ports.monotonicNow, ip: getClientIp(req), store: createR1MeetPublicStore(db) },
      log: ports.log(),
    }))));

  // 2. The grid, from the same capacity snapshot and slot rules the booking command uses.
  router.get('/book/slots', route('GET', (req, startedAt, config) => bounded(startedAt, ({ db, check }) => {
    const store = createR1MeetPublicStore(db);
    return getR1PublicSlots({
      store,
      config,
      now: ports.now,
      check,
      active: ports.active,
      source: ports.source,
      reads: { cache: slotsCache, monotonicNow: ports.monotonicNow, ip: getClientIp(req), store },
    });
  })));

  // 3. Book. The typed name, email and phone stay in memory inside the command.
  router.post('/book', route('POST', async (req, startedAt, config) => forget(await bookR1PublicInterview({
    db: ports.db,
    ashby: lazyAshby(ports.ashby),
    config,
    active: ports.active,
    now: ports.now,
    monotonicNow: ports.monotonicNow,
    sleep: ports.sleep,
    log: ports.log(),
    source: ports.source,
    randomUuid: ports.randomUuid,
    google: ports.google,
  }, { body: req.body, startedAt, ip: getClientIp(req), userAgent: userAgentOf(req) }), true)));

  // 4-7. The manage link: a per-IP bucket, then one digest bucket for all four, inside the commands.
  router.post('/book/manage', route('POST', (req, startedAt, config) =>
    readR1PublicManage(manageDeps(config, false), manageRequest(req, startedAt))));
  router.post('/book/manage/move', route('POST', async (req, startedAt, config) =>
    forget(await moveR1PublicBooking(manageDeps(config, true), manageRequest(req, startedAt)), true)));
  router.post('/book/manage/cancel', route('POST', async (req, startedAt, config) =>
    forget(await cancelR1PublicBooking(manageDeps(config, false), manageRequest(req, startedAt)), true)));
  router.post('/book/manage/consent', route('POST', async (req, startedAt, config) =>
    forget(await reconsentR1PublicBooking(manageDeps(config, false), manageRequest(req, startedAt)), false)));

  return router;
}

/** The production instances app.ts mounts. Building them reads nothing and starts nothing. */
export const r1BookBoundary = createR1BookBoundary();
export const r1BookBodyParser = createR1BookBodyParser();
export const r1BookRouter = createR1BookRouter();
