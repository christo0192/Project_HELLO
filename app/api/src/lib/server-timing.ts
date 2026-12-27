/**
 * M045 S7 (design 2A): where the time of one API answer goes, as numbers only.
 *
 * With the switch on, an answer to a STAFF request carries
 *
 *   Server-Timing: auth;dur=<ms>, db;dur=<ms>, app;dur=<ms>
 *   X-Hello-Region: <FLY_REGION>          (only when FLY_REGION is a plain region code)
 *
 * "Staff request" = the global sign-in check (lib/auth.ts requireAuth, app.ts) succeeded for this
 * request and the principal is not a shared viewer. Every other answer carries NEITHER header: public
 * routes (the booking pages promise identical headers for every refusal cause, and timings would tell
 * an anonymous caller which cause it hit), a 401/403 from the sign-in check, webhooks and worker
 * routes. The region rides only with the timing, so no header differs on a public answer.
 *
 *   auth  time in the global sign-in check for this request. Its database calls count in `db` too.
 *   db    the SUM of the PostgREST calls (`/rest/v1/...`) made by the shared service-role client
 *         (lib/supabase.ts) while this request was being handled, each measured from the call to the
 *         response headers. Calls in parallel are added up, so `db` can exceed `app`. Nothing about a
 *         query changes: the wrapper passes the arguments through and returns the same Response.
 *   app   from the moment this middleware saw the request to the moment the headers are written.
 *
 * Values are milliseconds with one decimal. No identifier, path, user or token data is ever written
 * to these headers: they are built from three numbers and a validated region code only.
 *
 * Switch `SERVER_TIMING`: `on` (trimmed, any case) = on; unset, blank, `off` or anything else = OFF
 * (the default): no headers. Way back: unset it (or `off`) and restart.
 *
 * The same three numbers also feed the log of slow calls and slow requests (lib/slow-log.ts), which
 * has its own two settings and is on by default. With all three off nothing is measured and the shared
 * client is created without a `fetch` of ours.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import type { AuthUser } from './auth.js';
import { reportSlowDbCall, reportSlowRequest } from './slow-log.js';

interface TimingStore {
  readonly start: number;
  dbMs: number;
  authStart: number | null;
  authMs: number | null;
  /** Set only when the global sign-in check let this request through (markAuthEnd). */
  authPassed: boolean;
}

const storage = new AsyncLocalStorage<TimingStore>();
const STORE = Symbol('helloServerTiming');

type WithStore = Request & { [STORE]?: TimingStore };

/** `SERVER_TIMING` as read now (see the header). Never throws. */
export function serverTimingEnabled(raw: string | undefined = process.env.SERVER_TIMING): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'on';
}

/** A Fly region code as Fly sets it (e.g. `sin`); anything else is not sent. */
const REGION_RE = /^[a-z0-9]{2,8}$/;

/** `FLY_REGION`, validated (see REGION_RE); null when unset or not a plain code. */
export function helloRegion(raw: string | undefined = process.env.FLY_REGION): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return REGION_RE.test(value) ? value : null;
}

function requestUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === 'object' && typeof (input as { url?: unknown }).url === 'string') {
    return (input as { url: string }).url;
  }
  return '';
}

/**
 * The `fetch` the shared Supabase client is given (lib/supabase.ts, while anything asks for its numbers).
 * Without `base` it looks up the platform `fetch` at CALL time, exactly as supabase-js 2.108's own
 * default does (`(...args) => fetch(...args)`), calls it with exactly the arguments it was given and
 * returns its result untouched. Inside a request, a PostgREST call's time to response headers is
 * added to that request's `db`. A call slower than `slowMs` (0 = never) is logged, inside a request or not.
 */
export function createTimedFetch(base?: typeof fetch, slowMs = 0): typeof fetch {
  const call = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    (base ?? globalThis.fetch)(input, init);
  const timed = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<globalThis.Response> => {
    const store = storage.getStore();
    if (!store && slowMs <= 0) return call(input, init);
    const url = requestUrl(input);
    if (!url.includes('/rest/v1/')) return call(input, init);
    const t0 = performance.now();
    let status = 0;
    try {
      const response = await call(input, init);
      status = response.status;
      return response;
    } finally {
      const took = performance.now() - t0;
      if (store) store.dbMs += took;
      if (slowMs > 0 && took > slowMs) {
        reportSlowDbCall(url, init?.method ?? (input as { method?: string }).method, took, status);
      }
    }
  };
  return timed as typeof fetch;
}

function ms(value: number): string {
  return (Number.isFinite(value) && value > 0 ? value : 0).toFixed(1);
}

/** Runs `fn` once, just before the response headers are written (whatever writes them). */
function beforeHeaders(res: Response, fn: () => void): void {
  const original = res.writeHead;
  let fired = false;
  res.writeHead = function writeHeadWithTiming(this: Response, ...args: unknown[]) {
    if (!fired) {
      fired = true;
      try {
        if (!this.headersSent) fn();
      } catch {
        // Timing is never allowed to break an answer.
      }
    }
    return (original as (...a: unknown[]) => Response).apply(this, args);
  } as typeof res.writeHead;
}

/**
 * The first middleware of the app (app.ts). `enabled`: the two headers. `slowRequestMs`: the log line for a
 * request slower than this (0 = never). With both off it only calls next().
 */
export function createServerTimingMiddleware(options: { enabled: boolean; region: string | null; slowRequestMs?: number }) {
  const { enabled, region, slowRequestMs = 0 } = options;
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!enabled && slowRequestMs <= 0) {
      next();
      return;
    }
    const store: TimingStore = { start: performance.now(), dbMs: 0, authStart: null, authMs: null, authPassed: false };
    (req as WithStore)[STORE] = store;
    let looked = false;
    const slowLine = (answered: boolean) => {
      if (looked) return;
      looked = true;
      const at = performance.now();
      const totalMs = at - store.start;
      if (slowRequestMs <= 0 || totalMs <= slowRequestMs) return;
      // `authMs` is known only after a sign-in that let the request through; a refused or hanging one took this long.
      const authMs = store.authMs ?? (store.authStart === null ? 0 : at - store.authStart);
      reportSlowRequest(req, res, answered, { totalMs, dbMs: store.dbMs, authMs });
    };
    // The person left before an answer: such a wait is the one worth knowing about.
    res.once('close', () => { if (!res.headersSent) slowLine(false); });
    beforeHeaders(res, () => {
      slowLine(true);
      if (!enabled) return;
      // Staff answers only (see the header): never public routes, refusals of the sign-in check,
      // webhooks, worker routes or shared viewers.
      const user = (req as Request & { authUser?: AuthUser }).authUser;
      if (!store.authPassed || !user || user.shared === true) return;
      const at = performance.now();
      const auth = store.authMs ?? 0;
      res.setHeader('Server-Timing', `auth;dur=${ms(auth)}, db;dur=${ms(store.dbMs)}, app;dur=${ms(at - store.start)}`);
      if (region) res.setHeader('X-Hello-Region', region);
    });
    storage.run(store, () => next());
  };
}

/** Marks the start of the global sign-in check for this request (app.ts). No-op when off. */
export function markAuthStart(req: Request): void {
  const store = (req as WithStore)[STORE];
  if (store) store.authStart = performance.now();
}

/**
 * Marks that the global sign-in check let this request through (app.ts calls it only from the
 * success continuation). No-op when off.
 */
export function markAuthEnd(req: Request): void {
  const store = (req as WithStore)[STORE];
  if (store && store.authStart !== null && store.authMs === null) {
    store.authMs = performance.now() - store.authStart;
    store.authPassed = true;
  }
}

/**
 * Defensive, mounted right after the global JSON parser (app.ts): if a body parser ever ran its
 * callback outside the request's async context, handlers after it would stop counting their database
 * calls; this puts them back. With the installed body-parser the context survives (tested: the count
 * holds with and without this), so today it is a no-op that only compares two references.
 */
export function serverTimingReenter(req: Request, _res: Response, next: NextFunction): void {
  const store = (req as WithStore)[STORE];
  if (store && storage.getStore() !== store) {
    storage.run(store, () => next());
    return;
  }
  next();
}
