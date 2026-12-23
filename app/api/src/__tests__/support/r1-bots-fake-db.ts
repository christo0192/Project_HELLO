/**
 * Structured Lexy bots (slice S4) test double for the Supabase client: an in-memory PostgREST that
 * models what migration 0233 promises the builder API, so the S4 route tests can drive the REAL app
 * (`createApp`) without knowing how the builder arranged its store.
 *
 *   - tables with real filtering, ordering, ranges, counts, simple column lists and the embeds the
 *     R1 code uses (many-to-one by foreign key; `!hint` and `!inner` honoured);
 *   - the 0233 privileges: `r1_bots` takes INSERT and a column-level UPDATE of exactly the granted
 *     columns; versions, attachments and ledgers are written only by the functions; the round's four
 *     bot columns change only through the functions (trg_interview_rounds_bot_pin_locked). A write
 *     outside them answers the PostgREST error AND is recorded in `violations`;
 *   - the `r1_bots` CHECKs and the unique live name;
 *   - the 0233 functions the builder calls, answering exactly what the SQL answers, with PostgREST's
 *     named-argument matching (an unknown or missing required argument is PGRST202, as live).
 *
 * Use it through the supabase mock (the factory must import only this module):
 *
 *   vi.mock('../lib/supabase.js', async () => {
 *     const { botsDb } = await import('./support/r1-bots-fake-db.js');
 *     return { supabase: botsDb.client, RESUME_BUCKET: 'resumes_v2' };
 *   });
 */
import { randomUUID } from 'node:crypto';

export type Row = Record<string, any>;
type Result = { data: any; error: any; count?: number | null };

/** 0233 §90: the only `r1_bots` columns service_role may UPDATE. */
export const R1_BOTS_UPDATE_GRANT: ReadonlySet<string> = new Set([
  'name', 'role_name', 'job_description', 'candidate_facts', 'max_minutes', 'draft_script', 'draft_scorecard',
  'draft_revision', 'draft_valid', 'updated_at', 'updated_by',
]);

/** Tables the API may only read (0233 §90); their rows are written by the functions alone. */
const READ_ONLY_TABLES: ReadonlySet<string> = new Set(['r1_bot_versions', 'r1_bot_job_attachments', 'r1_structured_runs']);

/** The round columns guarded by trg_interview_rounds_bot_pin_locked. */
const ROUND_BOT_COLUMNS = ['r1_bot_id', 'r1_bot_version_id', 'r1_bot_resolved_at', 'r1_bot_tie_source'];

/** Named-argument signatures of the 0233 functions: required, then defaulted. */
const RPC_SIGNATURES: Record<string, { required: string[]; optional: string[] }> = {
  r1_bot_publish: { required: ['p_bot_id', 'p_expected_revision', 'p_content_sha', 'p_scorecard_sha', 'p_spoken', 'p_go_live', 'p_actor'], optional: [] },
  r1_bot_set_status: { required: ['p_bot_id', 'p_status', 'p_actor'], optional: [] },
  r1_bot_archive: { required: ['p_bot_id', 'p_actor'], optional: [] },
  r1_bot_attach_job: { required: ['p_bot_id', 'p_external_job_id', 'p_job_label'], optional: ['p_replace', 'p_actor'] },
  r1_bot_detach_job: { required: ['p_external_job_id'], optional: ['p_keep_booked', 'p_actor', 'p_expected_bot_id'] },
  r1_bot_booked_count: { required: ['p_external_job_id'], optional: [] },
  r1_send_round_with_bot: {
    required: ['p_candidate_id', 'p_role_id', 'p_created_by', 'p_link_token_digest', 'p_candidate_status_at_send', 'p_expires_at', 'p_bot_id'],
    optional: ['p_now'],
  },
  r1_structured_bot_for_round: { required: ['p_round_id'], optional: [] },
  r1_structured_pin_round: { required: ['p_round_id', 'p_bot_id'], optional: ['p_now'] },
  r1_structured_record_run: { required: ['p_session_id', 'p_seq', 'p_final', 'p_ledger'], optional: [] },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_RE = /^[a-f0-9]{64}$/;

export interface RpcCall { fn: string; args: Record<string, any> }
export interface WriteCall { table: string; op: 'insert' | 'update' | 'upsert' | 'delete'; payload: unknown }
/** One table request as sent: the select list (if any) and every filter `[operator, column, value]`. */
export interface QueryCall { table: string; op: 'select' | 'insert' | 'update' | 'upsert' | 'delete'; select: string | null; filters: Array<[string, string, unknown]> }

/** 0233 byte caps on the jsonb columns (octet_length of the jsonb text). */
export const R1_BOTS_JSONB_CAPS: Readonly<Record<string, number>> = { draft_script: 262_144, draft_scorecard: 32_768 };

/**
 * The text Postgres prints for a jsonb value (`jsonb::text`): `", "` between items and `": "` after
 * keys, strings escaped as JSON, non-ASCII kept as UTF-8. Its UTF-8 length is what the CHECKs count.
 */
export function jsonbText(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(jsonbText).join(', ')}]`;
  if (typeof value === 'object') return `{${Object.entries(value as Row).map(([k, v]) => `${JSON.stringify(k)}: ${jsonbText(v)}`).join(', ')}}`;
  return JSON.stringify(value);
}

export interface BotsDb {
  tables: Record<string, Row[]>;
  rpcCalls: RpcCall[];
  writes: WriteCall[];
  /** Every table request, in order (select lists and filters as sent). */
  queries: QueryCall[];
  /** Test seam: runs just before an UPDATE of `table` is applied (to stage a racing write). */
  beforeUpdate: ((table: string, patch: Row) => void) | null;
  /** Every write the database would refuse for privileges or the pin trigger. Must stay empty. */
  violations: string[];
  /** `rpc name` -> answer a transport error; `table:op` -> answer a PostgREST error. */
  failRpc: Set<string>;
  failTable: Set<string>;
  /** Test seam: replace one function's answer. */
  rpcOverride: Map<string, (args: Record<string, any>) => Result | Promise<Result>>;
  reset(seed?: Record<string, Row[]>): void;
  rows(table: string): Row[];
  roundJob(roundId: string): string | null;
  client: {
    from(table: string): any;
    rpc(fn: string, args?: Record<string, any>): Promise<Result>;
    storage: { from(bucket: string): any };
    schema(name: string): any;
  };
}

// ---------------------------------------------------------------------------------------------
// Select parsing (columns, json arrows, embeds)
// ---------------------------------------------------------------------------------------------

interface SelectSpec {
  all: boolean;
  columns: Array<{ key: string; column: string; path: Array<{ arrow: '->' | '->>'; key: string }> }>;
  embeds: Array<{ key: string; rel: string; hint: string | null; inner: boolean; spec: SelectSpec }>;
}

function splitTop(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { out.push(current); current = ''; continue; }
    current += ch;
  }
  if (current.trim() !== '') out.push(current);
  return out.map((part) => part.trim()).filter(Boolean);
}

function parseSelect(text: string | undefined): SelectSpec {
  const spec: SelectSpec = { all: false, columns: [], embeds: [] };
  if (text === undefined || text.trim() === '' || text.trim() === '*') { spec.all = true; return spec; }
  for (const token of splitTop(text.replace(/\s+/g, ' '))) {
    if (token === '*') { spec.all = true; continue; }
    const open = token.indexOf('(');
    if (open > 0 && token.endsWith(')')) {
      let head = token.slice(0, open).trim();
      let key: string | null = null;
      const colon = head.indexOf(':');
      if (colon > 0) { key = head.slice(0, colon).trim(); head = head.slice(colon + 1).trim(); }
      const [rel, ...hints] = head.split('!');
      const inner = hints.includes('inner');
      const hint = hints.find((h) => h !== 'inner' && h !== 'left') ?? null;
      spec.embeds.push({ key: key ?? (rel as string), rel: rel as string, hint, inner, spec: parseSelect(token.slice(open + 1, -1)) });
      continue;
    }
    let head = token.replace(/::[a-z0-9_ ]+$/i, '');
    let key: string | null = null;
    const colon = head.search(/:(?!:)/);
    if (colon > 0 && !head.slice(0, colon).includes('-')) { key = head.slice(0, colon).trim(); head = head.slice(colon + 1).trim(); }
    const parts = head.split(/(->>|->)/);
    const column = (parts[0] as string).trim();
    const path: Array<{ arrow: '->' | '->>'; key: string }> = [];
    for (let i = 1; i < parts.length; i += 2) path.push({ arrow: parts[i] as '->' | '->>', key: (parts[i + 1] as string).trim() });
    spec.columns.push({ key: key ?? (path.length ? (path[path.length - 1] as { key: string }).key : column), column, path });
  }
  return spec;
}

/** Many-to-one (`one`) and one-to-many (`many`) relations the R1 code may embed. */
function relationOf(table: string, rel: string, hint: string | null): { kind: 'one' | 'many'; target: string; local: string; remote: string } | null {
  const one = (target: string, local: string) => ({ kind: 'one' as const, target, local, remote: 'id' });
  const many = (target: string, remote: string) => ({ kind: 'many' as const, target, local: 'id', remote });
  const key = `${table}.${rel}`;
  switch (key) {
    case 'interview_round_attempts.interview_rounds': return one('interview_rounds', 'round_id');
    case 'interview_rounds.r1_bots': return one('r1_bots', 'r1_bot_id');
    case 'interview_rounds.r1_bot_versions': return one('r1_bot_versions', 'r1_bot_version_id');
    case 'interview_rounds.candidates': return one('candidates', 'candidate_id');
    case 'interview_rounds.assessments': return one('assessments', 'assessment_id');
    case 'interview_rounds.interview_round_attempts': return many('interview_round_attempts', 'round_id');
    case 'interview_rounds.r1_structured_runs': return many('r1_structured_runs', 'round_id');
    case 'r1_bots.r1_bot_versions':
      return hint && /latest/.test(hint) ? one('r1_bot_versions', 'latest_version_id') : many('r1_bot_versions', 'bot_id');
    case 'r1_bots.r1_bot_job_attachments': return many('r1_bot_job_attachments', 'bot_id');
    case 'r1_bot_versions.r1_bots': return one('r1_bots', 'bot_id');
    case 'r1_bot_job_attachments.r1_bots': return one('r1_bots', 'bot_id');
    case 'call_sessions.interview_rounds': return one('interview_rounds', 'interview_round_id');
    case 'r1_meet_bookings.interview_rounds': return one('interview_rounds', 'round_id');
    case 'ashby_application_links.candidates': return one('candidates', 'candidate_id');
    case 'candidates.interview_rounds': return many('interview_rounds', 'candidate_id');
    case 'assessments.call_sessions': return one('call_sessions', 'session_id');
    case 'r1_structured_runs.interview_rounds': return one('interview_rounds', 'round_id');
    default: return null;
  }
}

function jsonPath(value: unknown, path: SelectSpec['columns'][number]['path']): unknown {
  let current: any = value;
  for (const step of path) {
    if (current === null || current === undefined) return null;
    if (typeof current === 'string' && step.arrow === '->') {
      try { current = JSON.parse(current); } catch { return null; }
    }
    current = typeof current === 'object' ? current[step.key] : undefined;
    if (current === undefined) return null;
    if (step.arrow === '->>') current = current === null ? null : (typeof current === 'object' ? JSON.stringify(current) : String(current));
  }
  return current;
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return String(a) === String(b);
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const na = Number(a);
  const nb = Number(b);
  if (typeof a !== 'boolean' && typeof b !== 'boolean' && a !== '' && b !== '' && Number.isFinite(na) && Number.isFinite(nb)
    && !/^\d{4}-\d{2}-\d{2}/.test(String(a))) return na - nb;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function readPath(row: Row, column: string): unknown {
  if (!column.includes('.') && !column.includes('->')) return row[column];
  if (column.includes('->')) {
    const spec = parseSelect(column).columns[0];
    return spec ? jsonPath(row[spec.column], spec.path) : undefined;
  }
  return column.split('.').reduce<any>((value, part) => (value === null || value === undefined ? value : value[part]), row);
}

function likeToRegExp(pattern: string, insensitive: boolean): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${escaped}$`, insensitive ? 'is' : 's');
}

function containsJson(haystack: unknown, needle: unknown): boolean {
  if (needle === null || typeof needle !== 'object') return same(haystack, needle);
  if (Array.isArray(needle)) {
    return Array.isArray(haystack) && needle.every((n) => haystack.some((h) => containsJson(h, n)));
  }
  if (haystack === null || typeof haystack !== 'object') return false;
  return Object.entries(needle).every(([k, v]) => containsJson((haystack as Row)[k], v));
}

function opTest(op: string, column: string, value: unknown): (row: Row) => boolean {
  const parseList = (v: unknown): unknown[] => (Array.isArray(v) ? v : String(v).replace(/^\(|\)$/g, '').split(',').map((s) => s.trim().replace(/^"|"$/g, '')));
  const literal = (v: unknown): unknown => (v === 'null' ? null : v === 'true' ? true : v === 'false' ? false : v);
  switch (op) {
    case 'eq': return (row) => same(readPath(row, column), value);
    case 'neq': return (row) => { const v = readPath(row, column); return v !== null && v !== undefined && !same(v, value); };
    case 'gt': return (row) => { const v = readPath(row, column); return v !== null && v !== undefined && compare(v, value) > 0; };
    case 'gte': return (row) => { const v = readPath(row, column); return v !== null && v !== undefined && compare(v, value) >= 0; };
    case 'lt': return (row) => { const v = readPath(row, column); return v !== null && v !== undefined && compare(v, value) < 0; };
    case 'lte': return (row) => { const v = readPath(row, column); return v !== null && v !== undefined && compare(v, value) <= 0; };
    case 'in': { const list = parseList(value); return (row) => list.some((item) => same(readPath(row, column), item)); }
    case 'is': { const v = literal(value); return (row) => (v === null ? readPath(row, column) == null : readPath(row, column) === v); }
    case 'like': return (row) => likeToRegExp(String(value), false).test(String(readPath(row, column) ?? ''));
    case 'ilike': return (row) => likeToRegExp(String(value), true).test(String(readPath(row, column) ?? ''));
    case 'cs': case 'contains': return (row) => containsJson(readPath(row, column), typeof value === 'string' ? JSON.parse(value) : value);
    default: throw new Error(`r1-bots-fake-db: filter operator '${op}' is not modelled`);
  }
}

function orTest(expression: string): (row: Row) => boolean {
  const tests = splitTop(expression).map((part) => {
    if (part.startsWith('and(') && part.endsWith(')')) {
      const inner = splitTop(part.slice(4, -1)).map((p) => orTest(p));
      return (row: Row) => inner.every((t) => t(row));
    }
    const [column, maybeNot, ...rest] = part.split('.');
    if (maybeNot === 'not') {
      const [op, ...value] = rest;
      const t = opTest(op as string, column as string, value.join('.'));
      return (row: Row) => !t(row);
    }
    return opTest(maybeNot as string, column as string, rest.join('.'));
  });
  return (row) => tests.some((t) => t(row));
}

// ---------------------------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------------------------

function nowIso(): string { return new Date().toISOString(); }

function pgError(code: string, message: string): Result { return { data: null, error: { code, message, details: null, hint: null } }; }

function createBotsDb(): BotsDb {
  const db: BotsDb = {
    tables: {},
    rpcCalls: [],
    writes: [],
    queries: [],
    beforeUpdate: null,
    violations: [],
    failRpc: new Set(),
    failTable: new Set(),
    rpcOverride: new Map(),
    reset(seed = {}) {
      db.tables = structuredClone(seed);
      db.rpcCalls = [];
      db.writes = [];
      db.queries = [];
      db.beforeUpdate = null;
      db.violations = [];
      db.failRpc = new Set();
      db.failTable = new Set();
      db.rpcOverride = new Map();
    },
    rows(table) { return (db.tables[table] ??= []); },
    roundJob(roundId) {
      const bookings = db.rows('r1_meet_bookings').filter((b) => same(b.round_id, roundId))
        .sort((a, b) => compare(b.created_at, a.created_at) || compare(b.id, a.id));
      const newest = bookings[0];
      if (!newest) return null;
      const link = db.rows('ashby_application_links').find((l) => (l.provider ?? 'ashby') === 'ashby' && same(l.external_application_id, newest.ashby_application_id));
      return (link?.external_job_id as string | undefined) ?? null;
    },
    client: {
      from: (table: string) => builder(table),
      // supabase-js answers rpc() with a builder: awaitable, and chainable with select/single/... .
      rpc: (fn: string, args: Record<string, any> = {}) => {
        let shape: 'single' | 'maybeSingle' | null = null;
        const chain: Record<string, any> = {
          select: () => chain, single: () => { shape = 'single'; return chain; }, maybeSingle: () => { shape = 'maybeSingle'; return chain; },
          returns: () => chain, abortSignal: () => chain, throwOnError: () => chain,
          then: (resolve: (v: Result) => unknown, reject?: (e: unknown) => unknown) => rpc(fn, args).then((result) => {
            if (shape && Array.isArray(result.data)) return { ...result, data: result.data[0] ?? null };
            return result;
          }).then(resolve, reject),
        };
        return chain as unknown as Promise<Result>;
      },
      storage: {
        from: () => ({
          upload: async () => ({ data: { path: 'fake' }, error: null }),
          createSignedUrl: async () => ({ data: { signedUrl: 'https://storage.invalid/signed' }, error: null }),
          remove: async () => ({ data: null, error: null }),
          download: async () => ({ data: null, error: { message: 'no object' } }),
        }),
      },
      schema: () => db.client,
    },
  };

  function materialize(table: string, row: Row, spec: SelectSpec): Row {
    const out: Row = { ...row };
    for (const embed of spec.embeds) {
      const relation = relationOf(table, embed.rel, embed.hint);
      if (!relation) { out[embed.key] = null; continue; }
      if (relation.kind === 'one') {
        const target = db.rows(relation.target).find((r) => row[relation.local] != null && same(r[relation.remote], row[relation.local]));
        out[embed.key] = target ? materialize(relation.target, target, embed.spec) : null;
      } else {
        out[embed.key] = db.rows(relation.target).filter((r) => same(r[relation.remote], row[relation.local]))
          .map((r) => materialize(relation.target, r, embed.spec));
      }
    }
    return out;
  }

  function project(table: string, row: Row, spec: SelectSpec): Row {
    const out: Row = {};
    if (spec.all) for (const [k, v] of Object.entries(row)) if (!spec.embeds.some((e) => e.key === k)) out[k] = structuredClone(v);
    for (const column of spec.columns) {
      if (!(column.column in row) && column.path.length === 0) continue;
      out[column.key] = structuredClone(column.path.length ? jsonPath(row[column.column], column.path) : row[column.column]);
    }
    for (const embed of spec.embeds) {
      const value = row[embed.key];
      const relation = relationOf(table, embed.rel, embed.hint);
      const target = relation?.target ?? embed.rel;
      out[embed.key] = value === null || value === undefined
        ? (relation?.kind === 'many' ? [] : null)
        : Array.isArray(value) ? value.map((v) => project(target, v, embed.spec)) : project(target, value, embed.spec);
    }
    return out;
  }

  function r1BotCheck(row: Row): Result | null {
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (name.length < 1 || name.length > 80) return pgError('23514', 'new row violates check constraint "chk_r1_bots_name"');
    if (row.bot_type !== 'structured') return pgError('23514', 'chk_r1_bots_bot_type');
    if (!['draft', 'live', 'archived'].includes(row.status)) return pgError('23514', 'chk_r1_bots_status');
    if (!Number.isInteger(row.max_minutes) || row.max_minutes < 10 || row.max_minutes > 60) return pgError('23514', 'chk_r1_bots_max_minutes');
    if (typeof row.role_name !== 'string' || row.role_name.length > 120) return pgError('23514', 'chk_r1_bots_role_name');
    if (typeof row.job_description !== 'string' || row.job_description.length > 6000) return pgError('23514', 'chk_r1_bots_job_description');
    if (typeof row.candidate_facts !== 'string' || row.candidate_facts.length > 2000) return pgError('23514', 'chk_r1_bots_candidate_facts');
    for (const column of ['draft_script', 'draft_scorecard']) {
      const value = row[column];
      if (value === null || value === undefined) return pgError('23502', `null value in column "${column}"`);
      if (typeof value !== 'object' || Array.isArray(value)) return pgError('23514', `chk_r1_bots_${column}`);
    }
    if (!Number.isInteger(row.draft_revision) || row.draft_revision < 1) return pgError('23514', 'chk_r1_bots_draft_revision');
    if (typeof row.draft_valid !== 'boolean') return pgError('23502', 'draft_valid');
    if ((row.status === 'archived') !== (row.archived_at != null)) return pgError('23514', 'chk_r1_bots_archived');
    if (row.status === 'live' && row.latest_version_id == null) return pgError('23514', 'chk_r1_bots_live_has_version');
    if (row.owner_id == null) return pgError('23502', 'null value in column "owner_id"');
    // A text column cannot hold U+0000 (22021), and jsonb refuses the \u0000 escape (22P05).
    for (const column of ['name', 'role_name', 'job_description', 'candidate_facts']) {
      if (typeof row[column] === 'string' && row[column].includes('\u0000')) return pgError('22021', 'invalid byte sequence for encoding "UTF8": 0x00');
    }
    for (const [column, cap] of Object.entries(R1_BOTS_JSONB_CAPS)) {
      const text = jsonbText(row[column]);
      if (text.includes('\\u0000')) return pgError('22P05', 'unsupported Unicode escape sequence');
      if (Buffer.byteLength(text, 'utf8') > cap) return pgError('23514', `new row violates check constraint "chk_r1_bots_${column}"`);
    }
    const lower = name.toLowerCase();
    if (row.archived_at == null && db.rows('r1_bots').some((other) => other !== row && other.id !== row.id && other.archived_at == null
      && String(other.name).trim().toLowerCase() === lower)) {
      return pgError('23505', 'duplicate key value violates unique constraint "uq_r1_bots_live_name"');
    }
    return null;
  }

  function withDefaults(table: string, input: Row): Row {
    const now = nowIso();
    if (table === 'r1_bots') {
      return {
        id: randomUUID(), bot_type: 'structured', status: 'draft', max_minutes: 30, role_name: '', job_description: '',
        candidate_facts: '', draft_revision: 1, draft_valid: false, latest_version_id: null, created_by: null, updated_by: null,
        created_at: now, updated_at: now, archived_at: null, archived_by: null, ...input,
      };
    }
    return { id: randomUUID(), created_at: now, ...input };
  }

  function builder(table: string) {
    let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: Row | Row[] | null = null;
    let upsertConflict: string[] = ['id'];
    let selectText: string | undefined;
    let returning = false;
    let single: 'single' | 'maybeSingle' | null = null;
    let countMode: string | null = null;
    let head = false;
    const filters: Array<(row: Row) => boolean> = [];
    const orders: Array<[string, boolean, boolean | undefined]> = [];
    let range: [number, number] | null = null;
    let limit: number | null = null;

    const finish = (rows: Row[], spec: SelectSpec): Result => {
      const projected = rows.map((row) => project(table, row, spec));
      const count = countMode ? projected.length : null;
      if (head) return { data: null, error: null, count };
      if (single) {
        if (projected.length === 1) return { data: projected[0], error: null, count };
        if (projected.length === 0 && single === 'maybeSingle') return { data: null, error: null, count };
        return { data: null, error: { code: 'PGRST116', message: `JSON object requested, ${projected.length} rows returned` }, count };
      }
      return { data: projected, error: null, count };
    };

    const recorded: Array<[string, string, unknown]> = [];
    const run = (): Result => {
      db.queries.push({ table, op, select: selectText ?? null, filters: recorded.map((f) => [...f] as [string, string, unknown]) });
      if (db.failTable.has(`${table}:${op}`) || db.failTable.has(`${table}:*`)) return pgError('XX000', 'boom');
      const rows = db.rows(table);
      const spec = parseSelect(selectText);
      if (op === 'insert' || op === 'upsert') {
        db.writes.push({ table, op, payload: structuredClone(payload) });
        if (READ_ONLY_TABLES.has(table)) {
          db.violations.push(`${op} on ${table}`);
          return pgError('42501', `permission denied for table ${table}`);
        }
        const list = (Array.isArray(payload) ? payload : [payload]) as Row[];
        const written: Row[] = [];
        for (const input of list) {
          const existing = op === 'upsert'
            ? rows.find((r) => upsertConflict.every((c) => input[c] !== undefined && same(r[c], input[c])))
            : undefined;
          if (existing) {
            if (table === 'r1_bots') {
              const bad = Object.keys(input).filter((k) => !R1_BOTS_UPDATE_GRANT.has(k) && !same(existing[k], input[k]));
              if (bad.length) { db.violations.push(`upsert-update of r1_bots.${bad.join(',')}`); return pgError('42501', 'permission denied for table r1_bots'); }
            }
            Object.assign(existing, structuredClone(input));
            written.push(existing);
            continue;
          }
          const row = withDefaults(table, structuredClone(input));
          if (table === 'r1_bots') {
            const problem = r1BotCheck(row);
            if (problem) return problem;
          }
          rows.push(row);
          written.push(row);
        }
        if (!returning) return { data: null, error: null };
        return finish(written.map((row) => materialize(table, row, spec)), spec);
      }

      let hit = rows.map((row) => ({ raw: row, view: materialize(table, row, spec) }))
        .filter(({ view }) => filters.every((f) => f(view)));
      for (const embed of spec.embeds) {
        if (embed.inner) hit = hit.filter(({ view }) => view[embed.key] !== null && !(Array.isArray(view[embed.key]) && view[embed.key].length === 0));
      }

      if (op === 'update') {
        db.writes.push({ table, op, payload: structuredClone(payload) });
        const patch = (payload ?? {}) as Row;
        if (db.beforeUpdate) {
          db.beforeUpdate(table, patch);
          hit = hit.filter(({ raw }) => filters.every((f) => f(materialize(table, raw, spec))));
        }
        if (READ_ONLY_TABLES.has(table)) {
          db.violations.push(`update on ${table}`);
          return pgError('42501', `permission denied for table ${table}`);
        }
        if (table === 'r1_bots') {
          const bad = Object.keys(patch).filter((k) => !R1_BOTS_UPDATE_GRANT.has(k));
          if (bad.length) {
            db.violations.push(`update of r1_bots.${bad.join(',')}`);
            return pgError('42501', 'permission denied for table r1_bots');
          }
        }
        if (table === 'interview_rounds') {
          for (const { raw } of hit) {
            if (ROUND_BOT_COLUMNS.some((c) => c in patch && !same(raw[c] ?? null, patch[c] ?? null))) {
              db.violations.push('direct write of interview_rounds bot columns');
              return pgError('P0001', 'interview_rounds bot tie changes only through the screening_v2 r1 bot functions');
            }
          }
        }
        for (const { raw } of hit) {
          const next = { ...raw, ...structuredClone(patch) };
          if (table === 'r1_bots') {
            const problem = r1BotCheck(next);
            if (problem) return problem;
          }
        }
        for (const { raw } of hit) Object.assign(raw, structuredClone(patch));
        if (!returning) return { data: null, error: null, count: countMode ? hit.length : null };
        return finish(hit.map(({ raw }) => materialize(table, raw, spec)), spec);
      }

      if (op === 'delete') {
        db.writes.push({ table, op, payload: null });
        if (READ_ONLY_TABLES.has(table) || table === 'r1_bots') {
          db.violations.push(`delete on ${table}`);
          return pgError('42501', `permission denied for table ${table}`);
        }
        db.tables[table] = rows.filter((row) => !hit.some((h) => h.raw === row));
        if (!returning) return { data: null, error: null };
        return finish(hit.map(({ view }) => view), spec);
      }

      let views = hit.map(({ view }) => view);
      for (const [column, ascending, nullsFirst] of [...orders].reverse()) {
        views = [...views].sort((a, b) => {
          const x = readPath(a, column);
          const y = readPath(b, column);
          if (x == null || y == null) {
            if (x == null && y == null) return 0;
            const nullFirst = nullsFirst ?? !ascending;
            return (x == null ? -1 : 1) * (nullFirst ? 1 : -1);
          }
          return compare(x, y) * (ascending ? 1 : -1);
        });
      }
      const total = views.length;
      if (range) views = views.slice(range[0], range[1] + 1);
      if (limit !== null) views = views.slice(0, limit);
      const result = finish(views, spec);
      if (countMode) result.count = total;
      return result;
    };

    const filter = (test: (row: Row) => boolean, op?: string, column?: string, value?: unknown) => {
      filters.push(test);
      if (op !== undefined) recorded.push([op, column ?? '', value]);
      return b;
    };
    const b: Record<string, any> = {
      select: (columns?: string, opts?: { count?: string; head?: boolean }) => {
        if (op !== 'select') returning = true;
        selectText = columns;
        if (opts?.count) countMode = opts.count;
        if (opts?.head) head = true;
        return b;
      },
      eq: (c: string, v: unknown) => filter(opTest('eq', c, v), 'eq', c, v),
      neq: (c: string, v: unknown) => filter(opTest('neq', c, v), 'neq', c, v),
      gt: (c: string, v: unknown) => filter(opTest('gt', c, v), 'gt', c, v),
      gte: (c: string, v: unknown) => filter(opTest('gte', c, v), 'gte', c, v),
      lt: (c: string, v: unknown) => filter(opTest('lt', c, v), 'lt', c, v),
      lte: (c: string, v: unknown) => filter(opTest('lte', c, v), 'lte', c, v),
      in: (c: string, v: unknown[]) => filter(opTest('in', c, v), 'in', c, v),
      is: (c: string, v: unknown) => filter(opTest('is', c, v), 'is', c, v),
      like: (c: string, v: unknown) => filter(opTest('like', c, v), 'like', c, v),
      ilike: (c: string, v: unknown) => filter(opTest('ilike', c, v), 'ilike', c, v),
      contains: (c: string, v: unknown) => filter(opTest('cs', c, v), 'cs', c, v),
      match: (obj: Row) => { for (const [k, v] of Object.entries(obj)) filter(opTest('eq', k, v), 'eq', k, v); return b; },
      not: (c: string, o: string, v: unknown) => { const t = opTest(o, c, v); return filter((row) => !t(row), `not.${o}`, c, v); },
      filter: (c: string, o: string, v: unknown) => filter(opTest(o, c, v), o, c, v),
      or: (expression: string) => filter(orTest(expression), 'or', '', expression),
      order: (column: string, opts?: { ascending?: boolean; nullsFirst?: boolean; foreignTable?: string; referencedTable?: string }) => {
        if (!opts?.foreignTable && !opts?.referencedTable) orders.push([column, opts?.ascending !== false, opts?.nullsFirst]);
        return b;
      },
      range: (from: number, to: number) => { range = [from, to]; return b; },
      limit: (n: number, opts?: { foreignTable?: string; referencedTable?: string }) => { if (!opts?.foreignTable && !opts?.referencedTable) limit = n; return b; },
      single: () => { single = 'single'; return b; },
      maybeSingle: () => { single = 'maybeSingle'; return b; },
      returns: () => b,
      abortSignal: () => b,
      throwOnError: () => b,
      insert: (rows: Row | Row[]) => { op = 'insert'; payload = rows; return b; },
      upsert: (rows: Row | Row[], opts?: { onConflict?: string }) => {
        op = 'upsert'; payload = rows;
        if (opts?.onConflict) upsertConflict = opts.onConflict.split(',').map((s) => s.trim());
        return b;
      },
      update: (patch: Row, opts?: { count?: string }) => { op = 'update'; payload = patch; if (opts?.count) countMode = opts.count; return b; },
      delete: () => { op = 'delete'; return b; },
      then: (resolve: (v: Result) => unknown, reject?: (e: unknown) => unknown) => {
        let result: Result;
        try { result = run(); } catch (error) { return Promise.reject(error).then(resolve as never, reject); }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return b;
  }

  // -------------------------------------------------------------------------------------------
  // Functions (0233 §6), answering what the SQL answers
  // -------------------------------------------------------------------------------------------

  function audit(actor: unknown, targetId: string, metadata: Row): void {
    db.rows('audit_events').push({
      id: randomUUID(), actor_id: actor, actor_type: 'recruiter', action: 'resource_update', target_type: 'r1_bot',
      target_id: targetId, result: 'success', metadata, created_at: nowIso(),
    });
  }

  function botById(id: unknown): Row | undefined { return db.rows('r1_bots').find((b) => same(b.id, id)); }
  function liveAttachment(job: unknown): Row | undefined {
    return db.rows('r1_bot_job_attachments').find((a) => a.provider === 'ashby' && same(a.external_job_id, job) && a.detached_at == null);
  }
  function liveRound(r: Row): boolean {
    return ['invited', 'in_progress'].includes(r.status) && r.expires_at != null && String(r.expires_at) > nowIso();
  }

  const functions: Record<string, (a: Record<string, any>) => Result> = {
    r1_bot_publish(a) {
      if (a.p_actor == null) return { data: { status: 'actor_required' }, error: null };
      const spoken = a.p_spoken;
      if (a.p_bot_id == null || a.p_expected_revision == null || typeof a.p_content_sha !== 'string' || !SHA_RE.test(a.p_content_sha)
        || typeof a.p_scorecard_sha !== 'string' || !SHA_RE.test(a.p_scorecard_sha)
        || (spoken != null && (typeof spoken !== 'object' || Array.isArray(spoken) || typeof spoken.max_minutes !== 'number'
          || !/^[0-9]{1,4}$/.test(String(spoken.max_minutes))))) {
        return { data: { status: 'invalid_request' }, error: null };
      }
      const bot = botById(a.p_bot_id);
      if (!bot) return { data: { status: 'bot_not_found' }, error: null };
      if (bot.status === 'archived') return { data: { status: 'archived' }, error: null };
      if (bot.draft_revision !== a.p_expected_revision) return { data: { status: 'revision_conflict', revision: bot.draft_revision }, error: null };
      if (!bot.draft_valid) return { data: { status: 'draft_invalid' }, error: null };
      if (bot.max_minutes > 30 || (spoken?.max_minutes ?? 0) > 30) return { data: { status: 'max_minutes_over_limit' }, error: null };
      if (bot.max_minutes < 10 || (spoken?.max_minutes ?? 10) < 10) return { data: { status: 'invalid_request' }, error: null };
      const built = { max_minutes: bot.max_minutes, role_name: bot.role_name, job_description: bot.job_description, candidate_facts: bot.candidate_facts };
      if (spoken != null && JSON.stringify(Object.keys(spoken).sort().map((k) => [k, spoken[k]])) !== JSON.stringify(Object.keys(built).sort().map((k) => [k, (built as Row)[k]]))) {
        return { data: { status: 'spoken_mismatch' }, error: null };
      }
      const latest = db.rows('r1_bot_versions').find((v) => same(v.id, bot.latest_version_id));
      let version: number;
      let versionId: string;
      let created = false;
      if (latest && latest.content_sha === a.p_content_sha) {
        version = latest.version; versionId = latest.id;
      } else {
        version = Math.max(0, ...db.rows('r1_bot_versions').filter((v) => same(v.bot_id, bot.id)).map((v) => v.version as number)) + 1;
        versionId = randomUUID();
        db.rows('r1_bot_versions').push({
          id: versionId, bot_id: bot.id, version, schema_version: 1, script: structuredClone(bot.draft_script),
          scorecard: structuredClone(bot.draft_scorecard), spoken: built, content_sha: a.p_content_sha, scorecard_sha: a.p_scorecard_sha,
          created_by: a.p_actor, created_at: nowIso(),
        });
        created = true;
      }
      const status = a.p_go_live === true ? 'live' : bot.status;
      if (created || status !== bot.status) Object.assign(bot, { latest_version_id: versionId, status, updated_by: a.p_actor, updated_at: nowIso() });
      audit(a.p_actor, bot.id, { resource: 'r1_bot', event: 'publish', version, version_id: versionId, created, go_live: a.p_go_live === true, status });
      return { data: { status: 'ok', version, version_id: versionId, created, bot_status: status }, error: null };
    },
    r1_bot_set_status(a) {
      if (a.p_actor == null) return { data: { status: 'actor_required' }, error: null };
      if (a.p_status !== 'draft') return { data: { status: 'invalid_status' }, error: null };
      const bot = botById(a.p_bot_id);
      if (!bot) return { data: { status: 'bot_not_found' }, error: null };
      if (bot.status === 'archived') return { data: { status: 'bot_archived' }, error: null };
      if (db.rows('r1_bot_job_attachments').some((x) => same(x.bot_id, bot.id) && x.detached_at == null)) return { data: { status: 'attached_to_jobs' }, error: null };
      if (bot.status === 'draft') return { data: { status: 'ok', changed: false, bot_status: 'draft' }, error: null };
      const from = bot.status;
      Object.assign(bot, { status: 'draft', updated_by: a.p_actor, updated_at: nowIso() });
      audit(a.p_actor, bot.id, { resource: 'r1_bot', event: 'status', from, to: 'draft' });
      return { data: { status: 'ok', changed: true, bot_status: 'draft' }, error: null };
    },
    r1_bot_archive(a) {
      if (a.p_actor == null) return { data: { status: 'actor_required' }, error: null };
      const bot = botById(a.p_bot_id);
      if (!bot) return { data: { status: 'bot_not_found' }, error: null };
      if (bot.status === 'archived') return { data: { status: 'ok', already_archived: true }, error: null };
      if (db.rows('r1_bot_job_attachments').some((x) => same(x.bot_id, bot.id) && x.detached_at == null)) return { data: { status: 'attached_to_jobs' }, error: null };
      const from = bot.status;
      const now = nowIso();
      Object.assign(bot, { status: 'archived', archived_at: now, archived_by: a.p_actor, updated_by: a.p_actor, updated_at: now });
      audit(a.p_actor, bot.id, { resource: 'r1_bot', event: 'archive', from });
      return { data: { status: 'ok', already_archived: false }, error: null };
    },
    r1_bot_attach_job(a) {
      if (a.p_actor == null) return { data: { status: 'actor_required' }, error: null };
      const job = a.p_external_job_id;
      if (a.p_bot_id == null || typeof job !== 'string' || job.length < 1 || job.length > 256) return { data: { status: 'invalid_request' }, error: null };
      const bot = botById(a.p_bot_id);
      if (!bot) return { data: { status: 'bot_not_found' }, error: null };
      if (bot.status === 'archived') return { data: { status: 'bot_archived' }, error: null };
      if (bot.status !== 'live') return { data: { status: 'bot_not_live' }, error: null };
      if (!db.rows('ashby_job_mappings').some((m) => (m.provider ?? 'ashby') === 'ashby' && same(m.external_job_id, job) && m.archived_at == null)) {
        return { data: { status: 'no_live_mapping' }, error: null };
      }
      const current = liveAttachment(job);
      let replaced: string | null = null;
      if (current) {
        if (same(current.bot_id, bot.id)) return { data: { status: 'unchanged', attachment_id: current.id, bot_id: bot.id }, error: null };
        if (a.p_replace !== true) return { data: { status: 'job_has_bot', bot_id: current.bot_id, bot_name: botById(current.bot_id)?.name ?? null }, error: null };
        Object.assign(current, { detached_at: nowIso(), detached_by: a.p_actor });
        replaced = current.bot_id;
        audit(a.p_actor, current.bot_id, { resource: 'r1_bot_job', event: 'detach', external_job_id: job, replaced_by_bot_id: bot.id });
      }
      const attachment = {
        id: randomUUID(), bot_id: bot.id, provider: 'ashby', external_job_id: job, job_label: String(a.p_job_label ?? '').trim().slice(0, 120),
        attached_by: a.p_actor, attached_at: nowIso(), detached_at: null, detached_by: null,
      };
      db.rows('r1_bot_job_attachments').push(attachment);
      let tied = 0;
      for (const r of db.rows('interview_rounds')) {
        if (r.r1_bot_resolved_at == null && (r.starts_used ?? 0) === 0 && liveRound(r)
          && (r.r1_bot_id == null || (replaced !== null && same(r.r1_bot_id, replaced) && r.r1_bot_tie_source === 'job'))
          && db.roundJob(r.id) === job) {
          r.r1_bot_id = bot.id; r.r1_bot_tie_source = 'job'; tied += 1;
        }
      }
      audit(a.p_actor, bot.id, { resource: 'r1_bot_job', event: 'attach', external_job_id: job, replaced_bot_id: replaced, tied });
      return { data: { status: 'ok', attachment_id: attachment.id, bot_id: bot.id, replaced_bot_id: replaced, tied }, error: null };
    },
    r1_bot_detach_job(a) {
      if (a.p_actor == null) return { data: { status: 'actor_required' }, error: null };
      const job = a.p_external_job_id;
      if (typeof job !== 'string' || job.length < 1 || job.length > 256) return { data: { status: 'invalid_request' }, error: null };
      const keep = a.p_keep_booked == null ? true : a.p_keep_booked === true;
      const current = liveAttachment(job);
      if (!current) return { data: { status: 'not_attached', detached: false, kept: 0, untied: 0 }, error: null };
      if (a.p_expected_bot_id != null && !same(current.bot_id, a.p_expected_bot_id)) {
        return { data: { status: 'bot_mismatch', bot_id: current.bot_id, detached: false, kept: 0, untied: 0 }, error: null };
      }
      Object.assign(current, { detached_at: nowIso(), detached_by: a.p_actor });
      let kept = 0;
      let untied = 0;
      for (const r of db.rows('interview_rounds')) {
        if (r.r1_bot_tie_source !== 'job' || r.r1_bot_resolved_at != null || db.roundJob(r.id) !== job) continue;
        if (keep) { if (liveRound(r)) kept += 1; } else { r.r1_bot_id = null; r.r1_bot_tie_source = null; untied += 1; }
      }
      audit(a.p_actor, current.bot_id, { resource: 'r1_bot_job', event: 'detach', external_job_id: job, keep_booked: keep, kept, untied });
      return { data: { status: 'ok', detached: true, bot_id: current.bot_id, kept, untied }, error: null };
    },
    r1_bot_booked_count(a) {
      const rounds = db.rows('interview_rounds').filter((r) => r.r1_bot_id != null && r.r1_bot_resolved_at == null && liveRound(r)
        && db.roundJob(r.id) === a.p_external_job_id);
      return {
        data: {
          status: 'ok', booked: rounds.length,
          job_tied: rounds.filter((r) => r.r1_bot_tie_source === 'job').length,
          send_tied: rounds.filter((r) => r.r1_bot_tie_source === 'send').length,
        },
        error: null,
      };
    },
    r1_structured_bot_for_round(a) {
      const round = db.rows('interview_rounds').find((r) => same(r.id, a.p_round_id));
      if (!round) return { data: null, error: null };
      const job = db.roundJob(round.id);
      const botId = round.r1_bot_id ?? (job ? liveAttachment(job)?.bot_id : null);
      const bot = botId ? botById(botId) : undefined;
      if (!bot) return { data: null, error: null };
      return { data: { bot_id: bot.id, version_id: round.r1_bot_version_id ?? bot.latest_version_id }, error: null };
    },
    r1_structured_record_run(a) {
      const ledger = a.p_ledger;
      if (a.p_session_id == null || a.p_seq == null || a.p_seq < 1 || ledger == null || typeof ledger !== 'object' || Array.isArray(ledger)
        || Buffer.byteLength(JSON.stringify(ledger), 'utf8') > 49152) {
        return { data: { status: 'invalid' }, error: null };
      }
      const versionText = ledger.bot_version_id;
      if (typeof versionText !== 'string' || !UUID_RE.test(versionText)) return { data: { status: 'invalid' }, error: null };
      const session = db.rows('call_sessions').find((s) => same(s.id, a.p_session_id));
      if (!session || session.mode !== 'browser' || session.interview_round_id == null) return { data: { status: 'session_mismatch' }, error: null };
      const round = db.rows('interview_rounds').find((r) => same(r.id, session.interview_round_id));
      if (!round || !same(round.r1_bot_version_id, versionText.toLowerCase())) return { data: { status: 'session_mismatch' }, error: null };
      const open = ['created', 'waiting', 'in_progress'].includes(session.status);
      const recent = ['completed', 'failed'].includes(session.status)
        && Date.parse(session.ended_at ?? session.updated_at ?? 0) > Date.now() - 10 * 60_000;
      if (!open && !recent) return { data: { status: 'session_closed' }, error: null };
      const runs = db.rows('r1_structured_runs');
      const existing = runs.find((r) => same(r.session_id, a.p_session_id));
      if (!existing) {
        runs.push({ session_id: a.p_session_id, round_id: round.id, bot_version_id: round.r1_bot_version_id, seq: a.p_seq, final: a.p_final === true, ledger: structuredClone(ledger), created_at: nowIso(), updated_at: nowIso() });
        return { data: { status: 'ok', created: true }, error: null };
      }
      if (!(existing.seq < a.p_seq)) return { data: { status: 'ignored' }, error: null };
      Object.assign(existing, { seq: a.p_seq, final: existing.final || a.p_final === true, ledger: structuredClone(ledger), updated_at: nowIso() });
      return { data: { status: 'ok', created: false }, error: null };
    },
    r1_send_round(a) {
      const settings = db.rows('r1_settings')[0];
      if (settings && (!settings.enabled || settings.paused)) return { data: { status: settings.paused ? 'paused' : 'disabled' }, error: null };
      const id = `0000aaaa-0000-4000-8000-${String(db.rows('interview_rounds').length + 1).padStart(12, '0')}`;
      db.rows('interview_rounds').push({
        id, status: 'invited', candidate_id: a.p_candidate_id, role_id: a.p_role_id, created_by: a.p_created_by,
        link_token_digest: a.p_link_token_digest, expires_at: a.p_expires_at, starts_used: 0, attempts_allowed: 2, attempts_counted: 0,
        r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null, r1_bot_tie_source: null, created_at: nowIso(),
      });
      return { data: { status: 'ok', id, round_status: 'invited', expires_at: a.p_expires_at }, error: null };
    },
    // The existing usage write (0147), as r1-routes.test.ts models it: ok, a replayed key is a duplicate.
    r1_record_usage(a) {
      const ledger = db.rows('r1_usage_ledger');
      const duplicate = ledger.some((r) => same(r.session_id, a.p_session_id) && r.event_key === a.p_event_key);
      if (!duplicate) {
        ledger.push({ session_id: a.p_session_id, round_id: a.p_round_id, participant_kind: a.p_participant_kind, event: a.p_event, seconds: a.p_seconds, event_key: a.p_event_key });
      }
      return { data: { status: 'ok', duplicate }, error: null };
    },
    r1_send_round_with_bot(a) {
      const bot = botById(a.p_bot_id);
      if (!bot) return { data: { status: 'bot_not_found' }, error: null };
      if (bot.status === 'archived') return { data: { status: 'bot_archived' }, error: null };
      if (bot.status !== 'live') return { data: { status: 'bot_not_live' }, error: null };
      const sent = functions.r1_send_round!(a);
      if (sent.data?.status !== 'ok') return sent;
      const round = db.rows('interview_rounds').find((r) => r.id === sent.data.id) as Row;
      round.r1_bot_id = bot.id; round.r1_bot_tie_source = 'send';
      return { data: { ...sent.data, bot_id: bot.id }, error: null };
    },
  };

  async function rpc(fn: string, args: Record<string, any>): Promise<Result> {
    db.rpcCalls.push({ fn, args: structuredClone(args ?? {}) });
    if (db.failRpc.has(fn)) return { data: null, error: { code: 'XX000', message: 'boom' } };
    const override = db.rpcOverride.get(fn);
    if (override) return override(args ?? {});
    const signature = RPC_SIGNATURES[fn];
    if (signature) {
      const names = Object.keys(args ?? {});
      const known = new Set([...signature.required, ...signature.optional]);
      if (names.some((n) => !known.has(n)) || signature.required.some((n) => !(n in (args ?? {})))) {
        return { data: null, error: { code: 'PGRST202', message: `Could not find the function screening_v2.${fn}(${names.sort().join(', ')}) in the schema cache` } };
      }
    }
    const implementation = functions[fn];
    if (!implementation) return { data: null, error: { code: 'PGRST202', message: `unknown rpc ${fn}` } };
    return implementation(args ?? {});
  }

  return db;
}

export const botsDb = createBotsDb();
