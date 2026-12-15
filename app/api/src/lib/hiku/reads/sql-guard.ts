/**
 * Ask Hiku reads (owner ruling R69): the statement check for `db.query`, the FIRST of two walls. The
 * second is the same rule set inside `screening_v2.hiku_read_query` (migration 0201), and below both the
 * database itself: the query runs as the NOLOGIN role `hiku_reader`, which may only SELECT the
 * hiku_read views, inside a STABLE function, so Postgres refuses any write, data-changing CTE or row lock.
 *
 * A real tokenizer, not a pattern over the raw text: the text is cut into words, numbers, string
 * literals, operators and punctuation, and the checks run over the tokens.
 *
 * Refused outright (anywhere in the text, literals included): `;`, `"` (quoted identifiers), `$`
 * (dollar quotes, parameters), backslash, backtick, comments (`--`, `/*`), NUL, more than 4,000
 * characters. Outside literals: non-ASCII characters, `~` (regular expressions), `&` (U& escapes), a
 * letter glued to a literal (E'', B'', X'', N'', U&'') unless it is a typed literal (date '...').
 *
 * Then, over the tokens:
 *   - the first word is SELECT or WITH;
 *   - no FORBIDDEN word (insert, update, delete, into, for-share, recursive, set, explain, ...);
 *   - no DENIED name or prefix (pg_*, lo_*, dblink*, http*, other schemas, current_setting, set_config,
 *     query_to_xml, generate_series, reg* types, xml, ...);
 *   - every word followed by `(` is an allowed function, a type, or a keyword that takes a parenthesis;
 *   - no schema-qualified function call (`x.f(`), no three-part name;
 *   - every relation after FROM / JOIN (and after a comma in a FROM list) is a hiku_read view, bare or
 *     as `hiku_read.<view>`, or a name the WITH clause defined; a function in FROM is checked as above.
 *
 * The SQL side keeps the same lists (a test holds them equal to these).
 */

import { HIKU_READ_VIEW_NAMES } from './catalog.js';

export const HIKU_SQL_MAX_CHARS = 4_000;

/** Functions a query may call (aggregates, window, string, date, numeric, JSON and array helpers). */
export const HIKU_SQL_FUNCTIONS: readonly string[] = Object.freeze([
  'count', 'sum', 'avg', 'min', 'max', 'bool_and', 'bool_or', 'every', 'string_agg', 'array_agg',
  'json_agg', 'jsonb_agg', 'json_object_agg', 'jsonb_object_agg', 'percentile_cont', 'percentile_disc',
  'mode', 'stddev', 'stddev_pop', 'stddev_samp', 'variance', 'var_pop', 'var_samp', 'corr',
  'row_number', 'rank', 'dense_rank', 'percent_rank', 'cume_dist', 'ntile', 'lag', 'lead',
  'first_value', 'last_value', 'nth_value',
  'coalesce', 'nullif', 'greatest', 'least',
  'lower', 'upper', 'length', 'char_length', 'character_length', 'octet_length', 'substring', 'substr',
  'position', 'strpos', 'trim', 'btrim', 'ltrim', 'rtrim', 'replace', 'split_part', 'concat', 'concat_ws',
  'left', 'right', 'initcap', 'starts_with', 'to_char',
  'now', 'date_trunc', 'date_part', 'extract', 'age', 'make_date', 'make_time', 'make_timestamp',
  'make_timestamptz', 'make_interval', 'to_date', 'to_timestamp', 'timezone', 'justify_days',
  'justify_hours', 'justify_interval', 'date_bin', 'isfinite',
  'round', 'floor', 'ceil', 'ceiling', 'abs', 'trunc', 'mod', 'power', 'sqrt', 'sign', 'div', 'width_bucket',
  'jsonb_array_length', 'json_array_length', 'jsonb_array_elements', 'jsonb_array_elements_text',
  'json_array_elements', 'json_array_elements_text', 'jsonb_each', 'jsonb_each_text', 'jsonb_extract_path',
  'jsonb_extract_path_text', 'jsonb_object_keys', 'jsonb_typeof', 'jsonb_build_object', 'jsonb_build_array',
  'json_build_object', 'json_build_array', 'jsonb_strip_nulls', 'to_jsonb', 'to_json', 'row_to_json',
  'array_length', 'cardinality', 'unnest', 'array_to_string', 'array_position',
]);

/** Keywords that may stand before `(` without being a function call. */
export const HIKU_SQL_PAREN_KEYWORDS: readonly string[] = Object.freeze([
  'in', 'exists', 'any', 'all', 'some', 'over', 'filter', 'as', 'values', 'array', 'cast', 'using', 'on',
  'and', 'or', 'not', 'select', 'from', 'where', 'when', 'then', 'else', 'join', 'lateral', 'by', 'row',
  'case', 'between', 'is', 'distinct', 'group', 'within', 'union', 'intersect', 'except', 'having',
  'limit', 'offset', 'like', 'ilike', 'materialized',
]);

/** Type names (casts, typed literals, `numeric(10,2)`). */
export const HIKU_SQL_TYPES: readonly string[] = Object.freeze([
  'int', 'integer', 'bigint', 'smallint', 'numeric', 'decimal', 'real', 'float', 'float4', 'float8',
  'double', 'precision', 'text', 'varchar', 'char', 'character', 'varying', 'boolean', 'bool', 'date',
  'timestamp', 'timestamptz', 'time', 'interval', 'jsonb', 'json', 'uuid',
]);

/** Words that never appear in a read: statements, locking, SELECT INTO, recursion, transaction control. */
export const HIKU_SQL_FORBIDDEN_WORDS: readonly string[] = Object.freeze([
  'insert', 'update', 'delete', 'merge', 'into', 'copy', 'create', 'drop', 'alter', 'grant', 'revoke',
  'truncate', 'execute', 'call', 'do', 'set', 'reset', 'lock', 'listen', 'unlisten', 'notify', 'prepare',
  'deallocate', 'vacuum', 'analyze', 'analyse', 'explain', 'refresh', 'cluster', 'comment', 'load',
  'import', 'declare', 'fetch', 'move', 'close', 'discard', 'checkpoint', 'reindex', 'returning',
  'nowait', 'locked', 'share', 'recursive', 'table', 'security', 'begin', 'commit', 'rollback',
  'savepoint', 'start', 'transaction', 'abort', 'similar', 'tablesample',
]);

/** Names never allowed: other schemas, setting and SQL-executing functions, catalog types. */
export const HIKU_SQL_DENIED_NAMES: readonly string[] = Object.freeze([
  'pg_catalog', 'information_schema', 'screening_v2', 'public', 'auth', 'vault', 'storage', 'extensions',
  'net', 'cron', 'graphql', 'graphql_public', 'realtime', 'supabase_functions', 'supabase_migrations',
  'pgsodium', 'pgsodium_masks', 'pgbouncer', 'pgmq', 'current_setting', 'set_config', 'query_to_xml',
  'query_to_xml_and_xmlschema', 'table_to_xml', 'cursor_to_xml', 'database_to_xml', 'schema_to_xml',
  'xpath', 'xmlparse', 'xml', 'txid_current', 'generate_series', 'regclass', 'regproc', 'regprocedure',
  'regoper', 'regoperator', 'regtype', 'regnamespace', 'regrole', 'regconfig', 'regdictionary',
  'regcollation',
]);

/** Name prefixes never allowed (catalog relations and functions, large objects, dblink, http). */
export const HIKU_SQL_DENIED_PREFIXES: readonly string[] = Object.freeze(['pg_', 'lo_', 'dblink', 'http']);

const FUNCTIONS = new Set(HIKU_SQL_FUNCTIONS);
const PAREN_KEYWORDS = new Set(HIKU_SQL_PAREN_KEYWORDS);
const TYPES = new Set(HIKU_SQL_TYPES);
const FORBIDDEN = new Set(HIKU_SQL_FORBIDDEN_WORDS);
const DENIED = new Set(HIKU_SQL_DENIED_NAMES);
const VIEWS = new Set(HIKU_READ_VIEW_NAMES);
/** Typed literals: `date '2026-12-15'`, `interval '1 day'` (glued or not). */
const TYPED_LITERAL_WORDS = new Set(['date', 'time', 'timestamp', 'timestamptz', 'interval']);
/** Function calls whose parentheses hold a FROM that is not a relation (`extract(day from x)`). */
const FROM_IN_ARGS = new Set(['extract', 'substring', 'trim', 'position', 'overlay']);
/** Words that end a FROM list at the same depth. */
const FROM_LIST_END = new Set([
  'where', 'group', 'having', 'order', 'limit', 'offset', 'window', 'union', 'intersect', 'except', 'on',
  'using', 'join', 'inner', 'left', 'right', 'full', 'cross', 'natural', 'select', 'returning',
]);

export type HikuSqlTokenKind = 'word' | 'number' | 'string' | 'op' | 'punct';

export interface HikuSqlToken {
  kind: HikuSqlTokenKind;
  /** Lower-case for words; the literal's content for strings. */
  value: string;
  /** True when whitespace came right before it. */
  spaced: boolean;
}

export type HikuSqlCheck = { ok: true; tokens: HikuSqlToken[] } | { ok: false; reason: string };

class Refusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function refuse(reason: string): never {
  throw new Refusal(reason);
}

const OP_CHARS = new Set([...'+-*/<>=!%^|@#?']);

/** Cut the text into tokens. Throws a Refusal on anything outside the accepted alphabet. */
export function tokenizeHikuSql(sql: string): HikuSqlToken[] {
  const tokens: HikuSqlToken[] = [];
  let i = 0;
  let spaced = true;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const code = sql.charCodeAt(i);
    if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r') {
      spaced = true;
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') refuse('comment');
    if (ch === '/' && sql[i + 1] === '*') refuse('comment');
    if (ch === "'") {
      let j = i + 1;
      let value = '';
      for (;;) {
        if (j >= n) refuse('unterminated_literal');
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            value += "'";
            j += 2;
            continue;
          }
          break;
        }
        value += sql[j];
        j += 1;
      }
      const prev = tokens[tokens.length - 1];
      if (prev && !spaced && prev.kind === 'word' && !TYPED_LITERAL_WORDS.has(prev.value)) refuse('prefixed_literal');
      if (prev && !spaced && prev.kind === 'op' && prev.value === '&') refuse('operator');
      tokens.push({ kind: 'string', value, spaced });
      spaced = false;
      i = j + 1;
      continue;
    }
    if (code > 0x7e || code < 0x20) refuse('non_ascii_outside_literal');
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(sql[j])) j += 1;
      tokens.push({ kind: 'word', value: sql.slice(i, j).toLowerCase(), spaced });
      spaced = false;
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      let j = i;
      while (j < n && /[0-9.]/.test(sql[j])) j += 1;
      if (j < n && /[eE]/.test(sql[j]) && /[0-9+-]/.test(sql[j + 1] ?? '')) {
        j += 2;
        while (j < n && /[0-9]/.test(sql[j])) j += 1;
      }
      if (j < n && /[A-Za-z_]/.test(sql[j])) refuse('number_glued_to_word');
      tokens.push({ kind: 'number', value: sql.slice(i, j), spaced });
      spaced = false;
      i = j;
      continue;
    }
    if (ch === ':' && sql[i + 1] === ':') {
      tokens.push({ kind: 'punct', value: '::', spaced });
      spaced = false;
      i += 2;
      continue;
    }
    if ('(),.[]'.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch, spaced });
      spaced = false;
      i += 1;
      continue;
    }
    if (ch === '~') refuse('operator');
    if (ch === '&') refuse('operator');
    if (OP_CHARS.has(ch)) {
      let j = i + 1;
      while (j < n && OP_CHARS.has(sql[j])) {
        if (sql[j] === '-' && sql[j + 1] === '-') refuse('comment');
        if (sql[j] === '*' && sql[j - 1] === '/') refuse('comment');
        j += 1;
      }
      tokens.push({ kind: 'op', value: sql.slice(i, j), spaced });
      spaced = false;
      i = j;
      continue;
    }
    refuse('character');
  }
  return tokens;
}

function deniedName(word: string): boolean {
  return DENIED.has(word) || HIKU_SQL_DENIED_PREFIXES.some((p) => word.startsWith(p));
}

/** Names the WITH clauses define (`name as (`, `name as materialized (`, `name (cols) as (`). */
function cteNames(tokens: readonly HikuSqlToken[]): Set<string> {
  const names = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind !== 'word') continue;
    let j = i + 1;
    if (tokens[j]?.value === '(') {
      // a column list: words and commas up to ')'
      j += 1;
      while (j < tokens.length && (tokens[j].kind === 'word' || tokens[j].value === ',')) j += 1;
      if (tokens[j]?.value !== ')') continue;
      j += 1;
    }
    if (tokens[j]?.value !== 'as') continue;
    j += 1;
    if (tokens[j]?.value === 'not') j += 1;
    if (tokens[j]?.value === 'materialized') j += 1;
    if (tokens[j]?.value === '(' && (tokens[i - 1]?.value === 'with' || tokens[i - 1]?.value === ',')) names.add(t.value);
  }
  return names;
}

/**
 * Check one statement. Never throws. `ok` carries the tokens (the caller sends the original text: the
 * tokens only prove it is safe to send).
 */
export function checkHikuSql(sql: unknown): HikuSqlCheck {
  try {
    if (typeof sql !== 'string' || sql.trim() === '') refuse('empty');
    const text = sql as string;
    if (text.length > HIKU_SQL_MAX_CHARS) refuse('length');
    // Anywhere, literals included (the SQL side refuses them anywhere too).
    if (/[;"$\\`\u0000]/.test(text)) refuse('character');
    const tokens = tokenizeHikuSql(text);
    if (tokens.length === 0) refuse('empty');
    const first = tokens[0];
    if (first.kind !== 'word' || (first.value !== 'select' && first.value !== 'with')) refuse('not_select');
    const ctes = cteNames(tokens);
    /** Per open parenthesis: the word that opened it (a function name) or null. */
    const parens: Array<{ opener: string | null; fromList: boolean }> = [{ opener: null, fromList: false }];
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      const next = tokens[i + 1];
      const prev = tokens[i - 1];
      const top = parens[parens.length - 1];
      if (t.kind === 'punct' && t.value === '(') {
        parens.push({ opener: prev?.kind === 'word' ? prev.value : null, fromList: false });
        continue;
      }
      if (t.kind === 'punct' && t.value === ')') {
        if (parens.length === 1) refuse('unbalanced_parenthesis');
        parens.pop();
        continue;
      }
      if (t.kind === 'punct' && t.value === '.') {
        if (prev?.kind !== 'word' || next?.kind !== 'word') {
          if (next?.value !== '*') refuse('qualified_name');
        }
        if (next?.kind === 'word' && tokens[i + 2]?.value === '(') refuse('qualified_function');
        if (next?.kind === 'word' && tokens[i + 2]?.value === '.' && tokens[i + 3]?.kind === 'word') refuse('three_part_name');
        if (prev?.kind === 'word' && prev.value === 'hiku_read' && next?.kind === 'word' && !VIEWS.has(next.value)) refuse(`relation:${next.value}`);
        continue;
      }
      if (t.kind !== 'word') {
        if (t.kind === 'punct' && t.value === ',' && top.fromList) checkRelation(tokens, i + 1, ctes);
        continue;
      }
      const w = t.value;
      if (FORBIDDEN.has(w)) refuse(`word:${w}`);
      if (deniedName(w)) refuse(`name:${w}`);
      if (next?.kind === 'punct' && next.value === '(' && prev?.value !== '.') {
        if (!FUNCTIONS.has(w) && !PAREN_KEYWORDS.has(w) && !TYPES.has(w)) refuse(`function:${w}`);
      }
      if (FROM_LIST_END.has(w)) top.fromList = false;
      if (w === 'from') {
        const inArgs = top.opener !== null && FROM_IN_ARGS.has(top.opener);
        if (!inArgs && prev?.value !== 'distinct') {
          top.fromList = true;
          checkRelation(tokens, i + 1, ctes);
        }
      }
      if (w === 'join') checkRelation(tokens, i + 1, ctes);
    }
    if (parens.length !== 1) refuse('unbalanced_parenthesis');
    return { ok: true, tokens };
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, reason: err.reason };
    return { ok: false, reason: 'unreadable' };
  }
}

/** The from-item starting at `at`: a subquery, LATERAL, a function call, or a view / CTE name. */
function checkRelation(tokens: readonly HikuSqlToken[], at: number, ctes: ReadonlySet<string>): void {
  let i = at;
  if (tokens[i]?.value === 'lateral') i += 1;
  const t = tokens[i];
  if (!t) refuse('relation_missing');
  if (t.kind === 'punct' && t.value === '(') return;
  if (t.kind !== 'word') refuse('relation_missing');
  if (deniedName(t.value)) refuse(`name:${t.value}`);
  if (FORBIDDEN.has(t.value)) refuse(`word:${t.value}`);
  if (tokens[i + 1]?.value === '(') return; // a function in FROM: checked as a function call
  if (t.value === 'hiku_read') {
    if (tokens[i + 1]?.value !== '.' || tokens[i + 2]?.kind !== 'word' || !VIEWS.has(tokens[i + 2].value)) {
      refuse(`relation:${tokens[i + 2]?.value ?? 'hiku_read'}`);
    }
    return;
  }
  if (tokens[i + 1]?.value === '.') refuse(`relation:${t.value}`);
  if (!VIEWS.has(t.value) && !ctes.has(t.value)) refuse(`relation:${t.value}`);
}
