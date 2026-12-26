/**
 * Ask Hiku reads (owner ruling R69; security review M1): the server side of `db.query`. The model sends a
 * STRUCTURED query (reads/query.ts); this file compiles it, checks the compiled SQL with the same check the
 * database runs (reads/sql-check.ts), and sends it to `screening_v2.hiku_read_query` (migration 0201) through
 * PostgREST with the service role. The database checks it again, runs it as `hiku_reader`, at most 200 rows and
 * 512 KB, with a 3 s statement timeout PostgREST applies before the call.
 *
 * Here: ONE query at a time per API process (a second one is refused as busy, never queued). The busy flag is
 * released when the database call has really ended: on its answer, or, when the client gave up first (its
 * deadline, a network error), only once the database's own timeout plus a margin has passed since the call
 * started. The answer is cut to the spec's limit and to what the model may read (HIKU_DB_MODEL_MAX_CHARS).
 * Neither the query nor any row is logged here; failures are stable codes.
 */

import { compileHikuQuery, type HikuColumnClass } from './query.js';
import { checkCompiledSql } from './sql-check.js';

/** Client-side deadline for the RPC (the database's own timeout is 3 s). */
export const HIKU_DB_RPC_TIMEOUT_MS = 8_000;
/** The database's statement timeout (0201) and the margin after it before a lost call frees the slot. */
export const HIKU_DB_STATEMENT_TIMEOUT_MS = 3_000;
export const HIKU_DB_RELEASE_MARGIN_MS = 2_000;
/** Characters of row JSON the model reads per query (an untrusted block holds at most 30,000). */
export const HIKU_DB_MODEL_MAX_CHARS = 24_000;

export type HikuDbRpc = (sql: string, signal: AbortSignal) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;

export type HikuDbQueryOutcome =
  | { ok: true; columns: Array<{ name: string; class: HikuColumnClass }>; rows: Array<Record<string, unknown>>; row_count: number; more: boolean; cut: boolean }
  | { ok: false; code: string; reason?: string };

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** A database error as a stable code and, where it helps, one identifier. */
export function mapDbError(error: { code?: string; message?: string }): HikuDbQueryOutcome {
  const code = typeof error.code === 'string' ? error.code : '';
  const message = typeof error.message === 'string' ? error.message.slice(0, 300) : '';
  if (code === '57014') return { ok: false, code: 'db_timeout' };
  if (code === '55P03') return { ok: false, code: 'db_busy' };
  if (code === '22023' && message.startsWith('hiku_read_refused:')) {
    const reason = message.slice('hiku_read_refused:'.length).toLowerCase().replace(/[^a-z0-9_:]/g, '').slice(0, 63);
    return { ok: false, code: 'db_query_refused', reason: reason || 'refused' };
  }
  if (code === '42501') return { ok: false, code: 'db_not_allowed' };
  const ident = (re: RegExp): string | undefined => {
    const m = re.exec(message)?.[1]?.toLowerCase();
    return m && IDENT_RE.test(m) ? m : undefined;
  };
  if (code === '42703') return { ok: false, code: 'db_unknown_column', reason: ident(/column "?(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)"? does not exist/i) };
  if (code === '42804' || code === '42846' || code === '22P02' || code === '22007' || code === '22008') return { ok: false, code: 'db_type_error' };
  if (code === '22012') return { ok: false, code: 'db_division_by_zero' };
  if (code.startsWith('42') || code.startsWith('22') || code === '21000') return { ok: false, code: 'db_query_error' };
  return { ok: false, code: 'db_unavailable' };
}

/** The views that show STORED figures (the funnel roll-up), not live rows. */
const HIKU_FUNNEL_VIEWS: ReadonlySet<string> = new Set(['funnel_daily_by_agent', 'funnel_daily_by_job']);

export interface HikuDbReaderOptions {
  now?: () => number;
  /** Bring the funnel roll-up up to date; awaited before a query that reads a funnel view, and only then. */
  freshenFunnel?: () => Promise<void>;
  /** Test seam for the delayed release. */
  setTimer?: (fn: () => void, ms: number) => void;
}

export class HikuDbReader {
  readonly #rpc: HikuDbRpc;
  readonly #now: () => number;
  readonly #setTimer: (fn: () => void, ms: number) => void;
  readonly #freshenFunnel: (() => Promise<void>) | undefined;
  #busy = false;

  constructor(rpc: HikuDbRpc, options: HikuDbReaderOptions = {}) {
    this.#rpc = rpc;
    this.#now = options.now ?? Date.now;
    this.#freshenFunnel = options.freshenFunnel;
    this.#setTimer = options.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      if (typeof t.unref === 'function') t.unref();
    });
  }

  get busy(): boolean {
    return this.#busy;
  }

  async query(spec: unknown): Promise<HikuDbQueryOutcome> {
    const compiled = compileHikuQuery(spec);
    if (!compiled.ok) return { ok: false, code: 'db_query_refused', reason: compiled.reason.slice(0, 63) };
    const checked = checkCompiledSql(compiled.query.sql);
    // Never expected: the compiler only emits what the check accepts (fuzz-tested). Refused, not sent.
    if (!checked.ok) return { ok: false, code: 'db_query_refused', reason: `compiled_${checked.reason}`.slice(0, 63) };
    if (this.#busy) return { ok: false, code: 'db_busy' };
    this.#busy = true;
    if (this.#freshenFunnel && compiled.query.views.some((v) => HIKU_FUNNEL_VIEWS.has(v))) {
      // A refresh that fails leaves the stored figures, which is what the query then answers from.
      try { await this.#freshenFunnel(); } catch { /* serve what is stored */ }
    }
    const started = this.#now();
    let answered = false;
    try {
      let answer: Awaited<ReturnType<HikuDbRpc>>;
      try {
        answer = await this.#rpc(compiled.query.sql, AbortSignal.timeout(HIKU_DB_RPC_TIMEOUT_MS));
        answered = true;
      } catch {
        return { ok: false, code: 'db_timeout' };
      }
      if (answer.error) return mapDbError(answer.error);
      const limit = typeof (spec as { limit?: unknown })?.limit === 'number' ? (spec as { limit: number }).limit : 50;
      return shapeAnswer(answer.data, compiled.query.columns, limit);
    } finally {
      if (answered) {
        this.#busy = false;
      } else {
        // The client gave up; the database may still be running it. Free the slot only after its timeout.
        const wait = Math.max(0, started + HIKU_DB_STATEMENT_TIMEOUT_MS + HIKU_DB_RELEASE_MARGIN_MS - this.#now());
        if (wait === 0) this.#busy = false;
        else this.#setTimer(() => { this.#busy = false; }, wait);
      }
    }
  }
}

/** The function's `{rows, more, cut}`, cut to the spec's limit and to what the model may read. */
export function shapeAnswer(data: unknown, columns: Array<{ name: string; class: HikuColumnClass }>, limit: number): HikuDbQueryOutcome {
  const d = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  if (!d || !Array.isArray(d.rows)) return { ok: false, code: 'db_bad_answer' };
  const rows: Array<Record<string, unknown>> = [];
  let size = 2;
  let cut = d.cut === true;
  let more = d.more === true;
  const all = d.rows.filter((r) => r && typeof r === 'object' && !Array.isArray(r)) as Array<Record<string, unknown>>;
  // The compiler asks for one row past the limit, so a fuller answer means there is more.
  if (all.length > limit) more = true;
  for (const row of all.slice(0, limit)) {
    const length = JSON.stringify(row).length + 1;
    if (size + length > HIKU_DB_MODEL_MAX_CHARS) {
      cut = true;
      break;
    }
    size += length;
    rows.push(row);
  }
  return { ok: true, columns, rows, row_count: rows.length, more, cut };
}
