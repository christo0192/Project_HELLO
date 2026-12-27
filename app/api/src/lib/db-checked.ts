/**
 * db-checked.ts: a database call whose failure cannot pass unnoticed.
 *
 * supabase-js answers a failed call with `{ data: null, error }` and does not throw, so a caller that takes only
 * `data` reads a failure as "no such row", and one that takes nothing reads it as "saved". Three ways to ask:
 *
 *  - `mustRead`:  the answer decides something. A failure throws; the queue, the route or the person tries again.
 *  - `mustWrite`: the main action is not done without this write. A failure throws.
 *  - `tryWrite`:  a side write. A failure is logged and answered with `false`; the main action goes on.
 *
 * `name` is a fixed word of ours, never a value from the call. The line names it and the database's own error code
 * and nothing else, because a driver message can quote the row.
 */
import { createLogger } from './logger.js';

const log = createLogger('db-checked');

/** What every supabase-js query and storage call resolves to. `error` stays unknown: the callers only ask "is there one". */
type DbResult = { data: unknown; error: unknown };

/** The message is `<name>` and nothing else, so a caller may log it or map it to an answer. */
export class DbCallError extends Error {
  readonly dbCode: string | null;
  constructor(name: string, error: unknown) {
    super(name);
    this.name = 'DbCallError';
    this.dbCode = dbErrorCode(error);
  }
}

/** The SQLSTATE or PostgREST code of an error (`57014`, `PGRST116`), or null when it carries none of that shape. */
export function dbErrorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9]{5,8}$/.test(code) ? code : null;
}

/**
 * `.single()` answers "no such row" as an error (PGRST116). That is an answer, not a failure. The same code with
 * several rows is a failure: the caller asked for the one row and there is no one row.
 */
export function isNoRow(error: unknown): boolean {
  if (dbErrorCode(error) !== 'PGRST116') return false;
  const details = (error as { details?: unknown }).details;
  return !(typeof details === 'string' && /\b[1-9]\d* rows\b/.test(details));
}

/** The one line every helper here writes; for a caller that handles the answer itself. */
export function logDbError(level: 'warn' | 'error', name: string, error: unknown): void {
  const code = dbErrorCode(error);
  log[level]('db_error', { error_category: name, ...(code ? { error_type: code } : {}) });
}

/** The rows, or null for "no such row". Throws {@link DbCallError} when the read failed. */
export async function mustRead<R extends DbResult>(name: string, query: PromiseLike<R>): Promise<R['data']> {
  const { data, error } = await query;
  if (error && !isNoRow(error)) {
    logDbError('error', name, error);
    throw new DbCallError(name, error);
  }
  return error ? null : data;
}

/** Throws {@link DbCallError} when the write failed; otherwise what the write returned. */
export async function mustWrite<R extends DbResult>(name: string, query: PromiseLike<R>): Promise<R['data']> {
  const { data, error } = await query;
  if (error) {
    logDbError('error', name, error);
    throw new DbCallError(name, error);
  }
  return data;
}

/** True when the write was accepted. Never throws: a lost connection is logged like a refused write. */
export async function tryWrite(name: string, query: PromiseLike<{ error: unknown }>): Promise<boolean> {
  let error: unknown;
  try {
    ({ error } = await query);
  } catch (thrown) {
    error = thrown ?? new Error('no reason given');
  }
  if (!error) return true;
  logDbError('warn', name, error);
  return false;
}
