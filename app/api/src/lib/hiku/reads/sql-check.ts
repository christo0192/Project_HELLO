/**
 * Ask Hiku reads: the check on the SQL the query compiler emits (security review M1, ruling: the model no
 * longer writes SQL). This is the API-side mirror of the check inside `screening_v2.hiku_read_query`
 * (migration 0201); a test holds their lists equal and a fuzz test runs thousands of compiled queries
 * through it. It accepts exactly the compiler's grammar and nothing else:
 *
 *   select <items> from hiku_read.<view> t0 [join hiku_read.<view> t1 on t1.<col> = t0.<col>] ...
 *     [where ...] [group by ...] [having ...] [order by <n> asc|desc ...] limit <n>
 *
 *   - characters outside string literals: lower-case letters, digits, `_`, white space, ( ) , . * = < > : -
 *     (so no `||`, `~`, `&`, `^`, `%`, `/`, `[`, `;`, quotes of any other kind);
 *   - one SELECT (no subquery, no CTE); no comments; no prefixed literal (E'', U&'', ...);
 *   - a column only as `t0.` / `t1.` / `t2.` + a column of a hiku_read view; a relation only as
 *     `hiku_read.<view> t0..t2`; an output name only after `as`;
 *   - a function only from HIKU_SQL_CHECK_FUNCTIONS (count, sum, avg, min, max, date_trunc, left);
 *   - a cast only to HIKU_SQL_CHECK_CASTS; every other word from HIKU_SQL_CHECK_KEYWORDS;
 *   - balanced parentheses, at most 8,000 characters.
 *
 * What protects the database is this allowlist plus the role (`hiku_reader` reads the views only); the
 * function being STABLE only makes Postgres refuse writes as well.
 */

import { HIKU_READ_TYPES } from './types.js';

export const HIKU_SQL_CHECK_MAX_CHARS = 8_000;
export const HIKU_SQL_CHECK_KEYWORDS: readonly string[] = Object.freeze([
  'select', 'from', 'join', 'on', 'where', 'and', 'or', 'not', 'in', 'is', 'null', 'between', 'ilike', 'escape',
  'group', 'by', 'having', 'order', 'asc', 'desc', 'nulls', 'first', 'last', 'limit', 'distinct', 'true', 'false',
]);
export const HIKU_SQL_CHECK_FUNCTIONS: readonly string[] = Object.freeze(['count', 'sum', 'avg', 'min', 'max', 'date_trunc', 'left']);
export const HIKU_SQL_CHECK_CASTS: readonly string[] = Object.freeze(['uuid', 'date', 'timestamptz', 'text', 'numeric', 'bigint', 'boolean']);

const KEYWORDS = new Set(HIKU_SQL_CHECK_KEYWORDS);
const FUNCTIONS = new Set(HIKU_SQL_CHECK_FUNCTIONS);
const CASTS = new Set(HIKU_SQL_CHECK_CASTS);
const VIEWS = new Set(Object.keys(HIKU_READ_TYPES));
const COLUMNS = new Set(Object.values(HIKU_READ_TYPES).flatMap((cols) => Object.keys(cols)));
const ALIAS_RE = /^[a-z][a-z0-9_]{0,62}$/;
/** Keywords the compiler writes before a parenthesis (an IN list, the OR group). */
const PAREN_WORDS = new Set(['in', 'where', 'and', 'or', 'not']);

export type HikuSqlCheckResult = { ok: true } | { ok: false; reason: string };

/** The same steps, in the same order, as the database function. */
export function checkCompiledSql(sql: unknown): HikuSqlCheckResult {
  if (typeof sql !== 'string' || sql.length === 0 || sql.length > HIKU_SQL_CHECK_MAX_CHARS) return { ok: false, reason: 'length' };
  if (/[;"$\\`\u0000]/.test(sql)) return { ok: false, reason: 'character' };
  if (sql.includes('--') || sql.includes('/*')) return { ok: false, reason: 'comment' };
  let text = sql.replace(/'(?:[^']|'')*'/g, "''").toLowerCase();
  if (text.replace(/''/g, '').includes("'")) return { ok: false, reason: 'unterminated_literal' };
  if (/(^|[^a-z0-9_])[ebxnu]''/.test(text)) return { ok: false, reason: 'prefixed_literal' };
  // eslint-disable-next-line no-control-regex
  if (/[^\x01-\x7e]/.test(text)) return { ok: false, reason: 'non_ascii_outside_literal' };
  text = text.replace(/''/g, ' ');
  if (/[^a-z0-9_\s(),.*=<>:-]/.test(text)) return { ok: false, reason: 'character' };
  if (!/^\s*select\s/.test(text)) return { ok: false, reason: 'not_select' };
  if ((text.match(/\bselect\b/g) ?? []).length !== 1) return { ok: false, reason: 'subquery' };
  for (const m of text.matchAll(/::\s*([a-z_][a-z0-9_]*)?/g)) {
    if (!m[1] || !CASTS.has(m[1])) return { ok: false, reason: `cast:${m[1] ?? ''}` };
  }
  text = text.replace(/::\s*[a-z_][a-z0-9_]*/g, ' ');
  for (const m of text.matchAll(/\bhiku_read\s*\.\s*([a-z_][a-z0-9_]*)\s+(t[0-2])\b/g)) {
    if (!VIEWS.has(m[1])) return { ok: false, reason: `relation:${m[1]}` };
  }
  text = text.replace(/\bhiku_read\s*\.\s*[a-z_][a-z0-9_]*\s+t[0-2]\b/g, ' ');
  for (const m of text.matchAll(/\bt[0-2]\s*\.\s*([a-z_][a-z0-9_]*)\b/g)) {
    if (!COLUMNS.has(m[1])) return { ok: false, reason: `column:${m[1]}` };
  }
  text = text.replace(/\bt[0-2]\s*\.\s*[a-z_][a-z0-9_]*\b/g, ' ');
  if (/[a-z_]\s*\./.test(text) || /\.\s*[a-z_]/.test(text)) return { ok: false, reason: 'qualified_name' };
  for (const m of text.matchAll(/\bas\s+([a-z_][a-z0-9_]*)\b/g)) {
    if (!ALIAS_RE.test(m[1])) return { ok: false, reason: 'alias' };
  }
  text = text.replace(/\bas\s+[a-z_][a-z0-9_]*\b/g, ' ');
  for (const m of text.matchAll(/\b([a-z_][a-z0-9_]*)\s*\(/g)) {
    if (!FUNCTIONS.has(m[1]) && !PAREN_WORDS.has(m[1])) return { ok: false, reason: `function:${m[1]}` };
  }
  for (const m of text.matchAll(/\b([a-z_][a-z0-9_]*)\b/g)) {
    const w = m[1];
    if (/^[0-9]/.test(w)) continue;
    if (!KEYWORDS.has(w) && !FUNCTIONS.has(w) && !/^t[0-2]$/.test(w)) return { ok: false, reason: `word:${w}` };
  }
  let depth = 0;
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (depth < 0) return { ok: false, reason: 'unbalanced_parenthesis' };
  }
  if (depth !== 0) return { ok: false, reason: 'unbalanced_parenthesis' };
  return { ok: true };
}
