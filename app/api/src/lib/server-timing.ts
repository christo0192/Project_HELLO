/**
 * M045 S7 (design 2A): where the time of one API answer goes, as numbers only.
 *
 * Every answer carries
 *
 *   Server-Timing: auth;dur=<ms>, db;dur=<ms>, app;dur=<ms>
 *   X-Hello-Region: <FLY_REGION>          (only when FLY_REGION is a plain region code)
 *
 *   auth  time in the global sign-in check (lib/auth.ts requireAuth) for this request; 0 on a public
 *         route. Its database calls are counted in `db` as well.
 *   db    the SUM of the PostgREST calls (`/rest/v1/...`) made by the shared service-role client
 *         (lib/supabase.ts) while this request was being handled, each measured from the call to the
 *         response headers. Calls in parallel are added up, so `db` can exceed `app`. Nothing about a
 *         query changes: the wrapper passes the arguments through and returns the same Response.
 *   app   from the moment this middleware saw the request to the moment the headers are written.
 *
 * Values are milliseconds with one decimal. No identifier, path, user or token data is ever written
 * to these headers: they are built from three numbers and a validated region code only.
 *
 * Switch `SERVER_TIMING`: unset, blank or `on` = on (the default); `off` = no headers and no
 * measurement (the shared client is then created exactly as before this slice, lib/supabase.ts).
 * Anything else = on. Way back: `SERVER_TIMING=off` and restart.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';

interface TimingStore {
  readonly start: number;
  dbMs: number;
  authStart: number | null;
  authMs: number | null;
}

const storage = new AsyncLocalStorage<TimingStore>();
const STORE = Symbol('helloServerTiming');

type WithStore = Request & { [STORE]?: TimingStore };

/** `SERVER_TIMING` as read now (see the header). Never throws. */
export function serverTimingEnabled(raw: string | undefined = process.env.SERVER_TIMING): boolean {
  if (typeof raw !== 'string') return true;
  return raw.trim().toLowerCase() !== 'off';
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
 * The `fetch` the shared Supabase client is given (lib/supabase.ts, only while SERVER_TIMING is on).
 * Without `base` it looks up the platform `fetch` at CALL time, exactly as supabase-js 2.108's own
 * default does (`(...args) => fetch(...args)`), calls it with exactly the arguments it was given and
 * returns its result untouched. Inside a request, a PostgREST call's time to response headers is
 * added to that request's `db`.
 */
export function createTimedFetch(base?: typeof fetch): typeof fetch {
  const call = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    (base ?? globalThis.fetch)(input, init);
  const timed = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<globalThis.Response> => {
    const store = storage.getStore();
    if (!store || !requestUrl(input).includes('/rest/v1/')) return call(input, init);
    const t0 = performance.now();
    try {
      return await call(input, init);
    } finally {
      store.dbMs += performance.now() - t0;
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
 * The first middleware of the app (app.ts). With the switch off it only calls next().
 */
export function createServerTimingMiddleware(options: { enabled: boolean; region: string | null }) {
  const { enabled, region } = options;
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!enabled) {
      next();
      return;
    }
    const store: TimingStore = { start: performance.now(), dbMs: 0, authStart: null, authMs: null };
    (req as WithStore)[STORE] = store;
    beforeHeaders(res, () => {
      const at = performance.now();
      const auth = store.authMs ?? (store.authStart !== null ? at - store.authStart : 0);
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

/** Marks the end of the global sign-in check for this request (app.ts). No-op when off. */
export function markAuthEnd(req: Request): void {
  const store = (req as WithStore)[STORE];
  if (store && store.authStart !== null && store.authMs === null) store.authMs = performance.now() - store.authStart;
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
