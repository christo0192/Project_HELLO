/**
 * One log line for a database call or a request that took long. Log only: nothing is cut off, no answer changes.
 *
 *   {"level":"warn","component":"db","event":"db_call_slow","kind":"read","target":"candidates","duration_ms":1840,"status":200}
 *   {"level":"warn","component":"api","event":"request_slow","method":"GET","route":"/api/candidates/:id","status":200,"total_ms":2100,"db_ms":1900,"auth_ms":12}
 *
 * WHAT A LINE MAY HOLD. Names from the code and numbers, nothing else. A database call is named by its table or
 * function, never by its filters or its query string (they hold ids and names). A request is named by its route
 * pattern, never by its address. `status` 0 = no answer came (the connection failed, or the person left before it).
 *
 * TIMES. A database call: from the call to its response headers. A request: from the first middleware to its response
 * headers, so a large download on a slow line does not count as a slow server. `db_ms` adds up calls made side by side
 * and can be longer than `total_ms`.
 *
 * HOW MANY LINES. When the database slows down, every call is slow, and hundreds of lines a minute would push the
 * useful ones out of the log. So per minute and per server process: 5 lines for one name and 30 in all, for each of
 * the two events. What is held back is counted and written as one `<event>_held_back` line when the minute is over.
 *
 * Settings: `DB_SLOW_CALL_LOG_MS` and `SLOW_REQUEST_LOG_MS`, each 1000 when unset or not a number; 0 = off.
 */
import type { Request, Response } from 'express';

export const SLOW_LOG_DEFAULT_MS = 1_000;
export const SLOW_LOG_WINDOW_MS = 60_000;
export const SLOW_LOG_MAX_LINES = 30;
export const SLOW_LOG_MAX_PER_NAME = 5;
/** Below this a "limit" would log ordinary calls. */
const LOWEST_LIMIT_MS = 50;

function limitFrom(raw: string | undefined): number {
  const text = raw?.trim() ?? '';
  if (!/^\d{1,9}$/.test(text)) return SLOW_LOG_DEFAULT_MS;
  const value = Number(text);
  return value === 0 ? 0 : Math.max(LOWEST_LIMIT_MS, value);
}
export const readDbSlowCallLogMs = (raw: string | undefined = process.env.DB_SLOW_CALL_LOG_MS): number => limitFrom(raw);
export const readSlowRequestLogMs = (raw: string | undefined = process.env.SLOW_REQUEST_LOG_MS): number => limitFrom(raw);

type Fields = Record<string, string | number>;

/** The per-minute budget of one event (see the header). */
function cappedLog(component: string, event: string) {
  let perName = new Map<string, number>();
  let written = 0;
  let heldBack = 0;
  let slowestMs = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const line = (name: string, fields: Fields) => console.warn(JSON.stringify({ level: 'warn', component, event: name, ...fields }));
  const closeWindow = () => {
    timer = null;
    if (heldBack > 0) line(`${event}_held_back`, { count: heldBack, slowest_ms: slowestMs });
    perName = new Map();
    written = 0;
    heldBack = 0;
    slowestMs = 0;
  };
  return (name: string, durationMs: number, fields: Fields): void => {
    if (timer === null) {
      timer = setTimeout(closeWindow, SLOW_LOG_WINDOW_MS);
      timer.unref?.();
    }
    const count = perName.get(name) ?? 0;
    if (written >= SLOW_LOG_MAX_LINES || count >= SLOW_LOG_MAX_PER_NAME) {
      heldBack += 1;
      slowestMs = Math.max(slowestMs, Math.round(durationMs));
      return;
    }
    perName.set(name, count + 1);
    written += 1;
    line(event, fields);
  };
}

const logDbCall = cappedLog('db', 'db_call_slow');
const logRequest = cappedLog('api', 'request_slow');

const NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** What a PostgREST address asks for, by kind and name only. Exported for tests. */
export function dbCallName(url: string, method: string | undefined): { kind: 'read' | 'write' | 'function'; target: string } {
  const at = url.indexOf('/rest/v1/');
  const path = at < 0 ? '' : url.slice(at + '/rest/v1/'.length).split(/[?#]/, 1)[0]!;
  const isFunction = path.startsWith('rpc/');
  const name = isFunction ? path.slice('rpc/'.length) : path;
  const verb = (method ?? 'GET').toUpperCase();
  return {
    kind: isFunction ? 'function' : verb === 'GET' || verb === 'HEAD' ? 'read' : 'write',
    target: NAME_RE.test(name) ? name : 'other',
  };
}

/** Called by the measuring fetch for a call that took longer than the limit. Never throws. */
export function reportSlowDbCall(url: string, method: string | undefined, durationMs: number, status: number): void {
  try {
    const { kind, target } = dbCallName(url, method);
    logDbCall(`${kind} ${target}`, durationMs, { kind, target, duration_ms: Math.round(durationMs), status });
  } catch {
    // A log line is never allowed to break a database call.
  }
}

/** Mounts whose own path holds an id. The guard in slow-log.test.ts finds one that is missing here. */
export const MOUNTS_WITH_AN_ID = ['/api/hiku/conversations/:id'] as const;
/** No line: the platform's health check, and the chat's long poll, which waits up to 20 s on purpose. */
export const ROUTES_WITHOUT_A_LINE: ReadonlySet<string> = new Set(['/api/health', '/api/hiku/conversations/:id/events']);

const segments = (path: string): string[] => path.split('/').filter(Boolean);
const FIXED_WORD_RE = /^(?:[a-z]+(?:-[a-z]+)*|r1)$/;

/**
 * The pattern of the route that answered, from the root: `/api/candidates/:id`. Express keeps the route's own pattern,
 * but its mount only as the address that matched, which can hold an id. The mount is therefore rebuilt: a known mount
 * with an id by its pattern, any other segment only when it is a plain fixed word. `(no route)`: a middleware answered.
 */
export function routePattern(req: Pick<Request, 'originalUrl'> & { route?: { path?: unknown } }): string {
  const own = Array.isArray(req.route?.path) ? req.route?.path[0] : req.route?.path;
  if (typeof own !== 'string') return '(no route)';
  if (/[*?+()]/.test(own)) return own;
  const asked = segments(req.originalUrl.split(/[?#]/, 1)[0]!);
  const ownSegments = segments(own);
  const mount = asked.slice(0, Math.max(0, asked.length - ownSegments.length));
  const known = MOUNTS_WITH_AN_ID.map(segments).find((pattern) => pattern.length <= mount.length
    && pattern.every((part, i) => part.startsWith(':') || part === mount[i]));
  const named = mount.map((part, i) => {
    if (known && i < known.length) return known[i]!;
    return FIXED_WORD_RE.test(part) ? part : ':id';
  });
  return `/${[...named, ...ownSegments].join('/')}`;
}

/** One line for a request that took longer than the limit; none for a health check or a held-open answer. Never throws. */
export function reportSlowRequest(
  req: Request, res: Response, answered: boolean, times: { totalMs: number; dbMs: number; authMs: number },
): void {
  try {
    const route = routePattern(req);
    if (ROUTES_WITHOUT_A_LINE.has(route)) return;
    logRequest(`${req.method} ${route}`, times.totalMs, {
      method: req.method,
      route,
      status: answered ? res.statusCode : 0,
      total_ms: Math.round(times.totalMs),
      db_ms: Math.round(times.dbMs),
      auth_ms: Math.round(times.authMs),
    });
  } catch {
    // A log line is never allowed to break an answer.
  }
}
