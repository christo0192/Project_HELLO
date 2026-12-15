/**
 * Ask Hiku reads (owner ruling R69): the server side of `db.query`. One SELECT, checked by the tokenizer
 * (sql-guard.ts), sent to `screening_v2.hiku_read_query` (migration 0201) through PostgREST with the
 * service role. The database checks it again and runs it as `hiku_reader`, read-only, at most 200 rows
 * and 512 KB, with a 5 s statement timeout PostgREST applies before the call.
 *
 * Here: ONE query at a time per API process (a second one is refused as busy, never queued), a client
 * deadline a little past the database's own 5 s, and the answer cut to what the model may read
 * (HIKU_DB_MODEL_MAX_CHARS of row JSON, with a `cut` flag). Neither the query text nor any row is
 * logged here; failures are stable codes.
 */

import { checkHikuSql } from './sql-guard.js';

/** Client-side deadline for the RPC (the database's own timeout is 5 s). */
export const HIKU_DB_RPC_TIMEOUT_MS = 8_000;
/** Characters of row JSON the model reads per query (an untrusted block holds at most 30,000). */
export const HIKU_DB_MODEL_MAX_CHARS = 24_000;

export type HikuDbRpc = (sql: string, signal: AbortSignal) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;

export type HikuDbQueryOutcome =
  | { ok: true; columns: string[]; rows: Array<Record<string, unknown>>; row_count: number; more: boolean; cut: boolean }
  | { ok: false; code: string; reason?: string };

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** A database error as a stable code and, where it helps the model fix its query, one identifier. */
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
  if (code === '42P01') return { ok: false, code: 'db_unknown_relation', reason: ident(/relation "?(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)"? does not exist/i) };
  if (code === '42883') return { ok: false, code: 'db_unknown_function', reason: ident(/function ([a-z_][a-z0-9_]*)\(/i) };
  if (code === '42601') return { ok: false, code: 'db_syntax_error' };
  if (code === '42803') return { ok: false, code: 'db_grouping_error' };
  if (code === '42804' || code === '42846' || code === '22P02' || code === '22007' || code === '22008') return { ok: false, code: 'db_type_error' };
  if (code === '22012') return { ok: false, code: 'db_division_by_zero' };
  if (code === '42702') return { ok: false, code: 'db_ambiguous_column', reason: ident(/column reference "?([a-z_][a-z0-9_]*)"? is ambiguous/i) };
  if (code.startsWith('42') || code.startsWith('22') || code === '21000') return { ok: false, code: 'db_query_error' };
  return { ok: false, code: 'db_unavailable' };
}

export class HikuDbReader {
  readonly #rpc: HikuDbRpc;
  #busy = false;

  constructor(rpc: HikuDbRpc) {
    this.#rpc = rpc;
  }

  get busy(): boolean {
    return this.#busy;
  }

  async query(sql: string): Promise<HikuDbQueryOutcome> {
    const checked = checkHikuSql(sql);
    if (!checked.ok) return { ok: false, code: 'db_query_refused', reason: checked.reason };
    // One query at a time per process: a second one is refused, never queued behind the first.
    if (this.#busy) return { ok: false, code: 'db_busy' };
    this.#busy = true;
    try {
      let answer: Awaited<ReturnType<HikuDbRpc>>;
      try {
        answer = await this.#rpc(sql, AbortSignal.timeout(HIKU_DB_RPC_TIMEOUT_MS));
      } catch {
        return { ok: false, code: 'db_timeout' };
      }
      if (answer.error) return mapDbError(answer.error);
      return shapeAnswer(answer.data);
    } finally {
      this.#busy = false;
    }
  }
}

/** The function's `{rows, more, cut}`, cut again to what the model may read. */
export function shapeAnswer(data: unknown): HikuDbQueryOutcome {
  const d = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  if (!d || !Array.isArray(d.rows)) return { ok: false, code: 'db_bad_answer' };
  const rows: Array<Record<string, unknown>> = [];
  let size = 2;
  let cut = d.cut === true;
  for (const row of d.rows.slice(0, 200)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const length = JSON.stringify(row).length + 1;
    if (size + length > HIKU_DB_MODEL_MAX_CHARS) {
      cut = true;
      break;
    }
    size += length;
    rows.push(row as Record<string, unknown>);
  }
  const first = d.rows.find((r) => r && typeof r === 'object' && !Array.isArray(r)) as Record<string, unknown> | undefined;
  return { ok: true, columns: first ? Object.keys(first).slice(0, 100) : [], rows, row_count: rows.length, more: d.more === true, cut };
}
