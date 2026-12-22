/**
 * access-matrix-db.ts: the recording database behind access-matrix.test.ts (M056).
 *
 * A small in-memory PostgREST double that writes down, for every call a handler makes, what was asked:
 * the table and operation, EVERY filter with its value, and the values written; for a database function its
 * name and arguments; for storage its operation and path. That record is what the goldens hold, so a dropped
 * or added owner filter shows even where the answer happens to look the same.
 *
 * What it deliberately does NOT record, so that ordinary refactors leave the goldens alone: the column list
 * of a select, ordering, limits and pages, and how often or in which order identical calls were made.
 *
 * Unlike support/scale-db.ts (row limits, one relation shape) it models every builder method the API uses
 * and nested embeds; a method it does not know throws, and the test fails on it, so a filter can never be
 * ignored silently.
 */

export type Row = Record<string, unknown>;
export type RpcAnswers = Record<string, unknown | ((args: Row, db: MatrixDb) => unknown)>;

/** A database function's error answer, for a stub that must refuse. */
export class RpcError {
  constructor(readonly code: string, readonly message = 'refused') {}
}

interface Embed { alias: string; table: string; inner: boolean; hint: string | null; columns: string }

type Test = (row: Row) => boolean;

/** Foreign keys whose column is not `<singular table>_id`. */
const FOREIGN_KEYS: Record<string, readonly string[]> = {
  ashby_application_links: ['application_link_id', 'ashby_application_link_id'],
  ashby_job_mappings: ['ashby_job_mapping_id', 'job_mapping_id', 'mapping_id'],
  call_sessions: ['session_id', 'call_session_id'],
  interview_rounds: ['round_id', 'interview_round_id'],
  phone_engagements: ['engagement_id', 'phone_engagement_id'],
  phone_call_attempts: ['attempt_id', 'phone_call_attempt_id'],
};
/** Child tables with at most one row per parent: a reverse embed answers an object, not a list. */
const ONE_TO_ONE = new Set(['r1_review_marks', 'phone_review_marks']);

const keysOf = (table: string): readonly string[] => FOREIGN_KEYS[table] ?? [`${table.replace(/s$/, '')}_id`];

export function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    const c = list[i];
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (c === ',' && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p !== '');
}

function parseColumns(columns: string): { plain: string[]; embeds: Embed[] } {
  const plain: string[] = [];
  const embeds: Embed[] = [];
  for (const part of splitTopLevel(columns.replace(/\s+/g, ' '))) {
    const m = /^(?:(\w+):)?(\w+)((?:!\w+)*)\s*\((.*)\)$/.exec(part);
    if (m) {
      const hints = m[3]!.split('!').filter(Boolean);
      embeds.push({
        alias: m[1] ?? m[2]!, table: m[2]!, inner: hints.includes('inner'),
        hint: hints.find((h) => h !== 'inner' && h !== 'left') ?? null, columns: m[4]!,
      });
    } else plain.push(part);
  }
  return { plain, embeds };
}

function at(row: Row, path: string): unknown {
  if (path.includes('->')) {
    const [head, ...rest] = path.split(/->>?/);
    let value = at(row, head!);
    for (const key of rest) value = typeof value === 'object' && value !== null ? (value as Row)[key.replace(/^'|'$/g, '')] : undefined;
    return value;
  }
  const dot = path.indexOf('.');
  if (dot === -1) return row[path];
  const inner = row[path.slice(0, dot)];
  if (Array.isArray(inner)) return inner.length > 0 ? at(inner[0] as Row, path.slice(dot + 1)) : undefined;
  return typeof inner === 'object' && inner !== null ? at(inner as Row, path.slice(dot + 1)) : undefined;
}

const missing = (v: unknown): boolean => v === null || v === undefined;

function compare(x: unknown, y: unknown): number {
  if (typeof x === 'number' && !Number.isNaN(Number(y))) return x - Number(y);
  const a = String(x);
  const b = String(y);
  if (/^\d{4}-\d{2}-\d{2}T/.test(a) && /^\d{4}-\d{2}-\d{2}T/.test(b)) return Date.parse(a) - Date.parse(b);
  return a === b ? 0 : a < b ? -1 : 1;
}

const like = (pattern: string, flags: string): RegExp =>
  new RegExp(`^${pattern.replace(/\\(.)|([%*])|([.+?^${}()|[\]\\])/gs, (_all, escaped, any, special) => (
    any ? '.*' : `\\${escaped ?? special}`)).replace(/_/g, '.')}$`, flags);

function holds(row: Row, column: string, op: string, value: unknown): boolean | null {
  const actual = at(row, column);
  if (op === 'is') return value === null || value === 'null' ? missing(actual) : String(actual) === String(value);
  if (missing(actual)) return null;
  switch (op) {
    case 'eq': return String(actual) === String(value);
    case 'neq': return String(actual) !== String(value);
    case 'gt': return compare(actual, value) > 0;
    case 'gte': return compare(actual, value) >= 0;
    case 'lt': return compare(actual, value) < 0;
    case 'lte': return compare(actual, value) <= 0;
    case 'like': return like(String(value), 's').test(String(actual));
    case 'ilike': return like(String(value), 'is').test(String(actual));
    case 'in': {
      const list = Array.isArray(value) ? value : splitTopLevel(String(value).replace(/^\(|\)$/g, '')).map((v) => v.replace(/^"|"$/g, ''));
      return list.map(String).includes(String(actual));
    }
    case 'contains': case 'cs': {
      if (Array.isArray(actual)) return (Array.isArray(value) ? value : [value]).every((v) => actual.includes(v));
      return typeof value === 'object' && value !== null
        && Object.entries(value).every(([k, v]) => JSON.stringify((actual as Row)[k]) === JSON.stringify(v));
    }
    case 'overlaps': return Array.isArray(actual) && Array.isArray(value) && value.some((v) => actual.includes(v));
    default: throw new Error(`access-matrix-db: operator ${op} is not modelled`);
  }
}

/** One item of PostgREST's logic grammar. */
function logic(item: string): Test {
  const group = /^(not\.)?(and|or)\((.*)\)$/s.exec(item);
  if (group) {
    const tests = splitTopLevel(group[3]!).map(logic);
    const test: Test = group[2] === 'and' ? (r) => tests.every((t) => t(r)) : (r) => tests.some((t) => t(r));
    return group[1] ? (r) => !test(r) : test;
  }
  const leaf = /^([\w.>\-']+?)\.(not\.)?(eq|neq|is|in|gte|gt|lte|lt|like|ilike)\.(.*)$/s.exec(item);
  if (!leaf) throw new Error(`access-matrix-db: logic item ${item} is not modelled`);
  const value = leaf[4]!.replace(/^"(.*)"$/s, '$1');
  return (r) => {
    const held = holds(r, leaf[1]!, leaf[3]!, value);
    return held === null ? false : leaf[2] ? !held : held;
  };
}

export interface MatrixDb {
  tables: Record<string, Row[]>;
  /** Everything asked since the last `begin`, one record per call. */
  calls: Array<{ kind: string; target: string; filters: Array<[string, string, unknown]>; values?: unknown }>;
  /** Functions called with no stub, and builder methods not modelled: the test refuses both. */
  problems: Set<string>;
  /** Stored files whose bytes matter; any other path answers fixed bytes. */
  files: ReadonlyMap<string, string>;
  /** Columns the database fills in on insert. */
  defaults: Record<string, Row>;
  /** Who a token belongs to, for the one route that asks again. */
  whoIs: (token: string) => Promise<unknown>;
  begin(tables: Record<string, Row[]>, rpc: RpcAnswers): void;
  note(kind: string, target: string, values?: unknown): void;
  client: { from(table: string): unknown; rpc(name: string, args?: Row): unknown; schema(name: string): unknown; storage: unknown; auth: unknown };
}

export function createMatrixDb(): MatrixDb {
  let answers: RpcAnswers = {};
  let inserted = 0;

  const db: MatrixDb = {
    tables: {},
    calls: [],
    problems: new Set(),
    files: new Map(),
    defaults: {},
    whoIs: async () => ({ data: { user: null }, error: { message: 'unknown token' } }),
    begin(tables, rpc) {
      db.tables = tables;
      db.calls = [];
      answers = rpc;
      inserted = 0;
    },
    note(kind, target, values) { db.calls.push({ kind, target, filters: [], ...(values === undefined ? {} : { values: structuredClone(values) }) }); },
    client: {
      from: (table) => query(table),
      rpc: (name, args) => rpcCall(name, args ?? {}),
      schema: () => db.client,
      storage: {
        from: (bucket: string) => ({
          createSignedUrl: async (path: string) => { db.note('storage sign', `${bucket}/${path}`); return { data: { signedUrl: 'https://storage.test/signed' }, error: null }; },
          createSignedUploadUrl: async (path: string) => { db.note('storage sign-upload', `${bucket}/${path}`); return { data: { signedUrl: 'https://storage.test/upload', token: 'upload', path }, error: null }; },
          upload: async (path: string) => { db.note('storage upload', bucket); return { data: { path }, error: null }; },
          download: async (path: string) => { db.note('storage download', `${bucket}/${path}`); return { data: new Blob([db.files.get(path) ?? 'OggS stored bytes']), error: null }; },
          remove: async (paths: string[]) => { db.note('storage remove', `${bucket}/${paths.join(',')}`); return { data: [], error: null }; },
          list: async (path: string) => { db.note('storage list', `${bucket}/${path}`); return { data: [], error: null }; },
          info: async (path: string) => { db.note('storage info', `${bucket}/${path}`); return { data: { size: 1000 }, error: null }; },
        }),
      },
      auth: { getUser: (token: string) => db.whoIs(token) },
    },
  };

  /** Adds the builder methods every PostgREST call shares, over `apply`, which turns the state into an answer. */
  function chainable(target: string, state: State, run: () => Answer): unknown {
    const add = (op: string) => (column: string, value: unknown) => {
      state.recorded.push([column, op, value]);
      state.tests.push((r) => holds(r, column, op, value) === true);
      return proxy;
    };
    const self = (fn: (...a: never[]) => void) => (...a: never[]) => { fn(...a); return proxy; };
    const b: Record<string, unknown> = {
      not: (column: string, op: string, value: unknown) => {
        state.recorded.push([column, `not.${op}`, value]);
        state.tests.push((r) => { const h = holds(r, column, op, value); return h === null ? false : !h; });
        return proxy;
      },
      filter: (column: string, op: string, value: unknown) => add(op)(column, value),
      match: (wanted: Row) => { for (const [k, v] of Object.entries(wanted)) add('eq')(k, v); return proxy; },
      or: (list: string, opts?: { referencedTable?: string; foreignTable?: string }) => {
        state.recorded.push(['', 'or', list]);
        const tests = splitTopLevel(list).map(logic);
        const table = opts?.referencedTable ?? opts?.foreignTable;
        state.tests.push((r) => tests.some((t) => t(table ? (r[table] as Row) ?? {} : r)));
        return proxy;
      },
      order: self((column: string, opts?: { ascending?: boolean; referencedTable?: string; foreignTable?: string }) => {
        if (!opts?.referencedTable && !opts?.foreignTable) state.orders.push([column, opts?.ascending !== false]);
      }),
      limit: self((n: number, opts?: { referencedTable?: string; foreignTable?: string }) => {
        if (!opts?.referencedTable && !opts?.foreignTable) state.limit = n;
      }),
      range: self((from: number, to: number) => { state.range = [from, to]; }),
      single: self(() => { state.single = 'single'; }),
      maybeSingle: self(() => { state.single = 'maybe'; }),
      abortSignal: self(() => {}),
      returns: self(() => {}),
      throwOnError: self(() => { state.throws = true; }),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        let answer: Answer;
        try {
          answer = run();
          if (state.throws && answer.error) throw answer.error;
        } catch (error) {
          return Promise.reject(error).then(resolve, reject);
        }
        return Promise.resolve(answer).then(resolve, reject);
      },
    };
    for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains', 'overlaps']) b[op] = add(op);
    const proxy: unknown = new Proxy(b, {
      get(own, prop) {
        if (typeof prop !== 'string' || prop in own) return own[prop as string];
        if (['toJSON', 'constructor', 'asymmetricMatch', '$$typeof', 'nodeType', 'toString', 'valueOf', 'catch', 'finally'].includes(prop)) return undefined;
        db.problems.add(`${target}.${prop}() is not modelled`);
        throw new Error(`access-matrix-db: ${target}.${prop}() is not modelled`);
      },
    });
    state.proxy = proxy;
    state.methods = b;
    return proxy;
  }

  interface State {
    recorded: Array<[string, string, unknown]>;
    tests: Test[];
    orders: Array<[string, boolean]>;
    limit: number | null;
    range: [number, number] | null;
    single: 'single' | 'maybe' | null;
    throws: boolean;
    proxy?: unknown;
    methods?: Record<string, unknown>;
  }
  interface Answer { data: unknown; error: unknown; count: number | null; status: number; statusText: string }
  const newState = (): State => ({ recorded: [], tests: [], orders: [], limit: null, range: null, single: null, throws: false });
  const answerOf = (data: unknown, count: number | null = null): Answer => ({ data, error: null, count, status: 200, statusText: 'OK' });
  const errorOf = (code: string, message: string, status = 400): Answer =>
    ({ data: null, error: { code, message, details: '', hint: null }, count: null, status, statusText: '' });

  function finish(rows: Row[], state: State, columns: string | null, wantCount: boolean, head: boolean): Answer {
    let out = rows.filter((r) => state.tests.every((t) => t(r)));
    const count = wantCount ? out.length : null;
    if (state.orders.length > 0) {
      out = [...out].sort((x, y) => {
        for (const [column, ascending] of state.orders) {
          const a = at(x, column);
          const b = at(y, column);
          if (missing(a) && missing(b)) continue;
          if (missing(a) || missing(b)) return missing(a) === ascending ? 1 : -1;
          const c = compare(a, b);
          if (c !== 0) return ascending ? c : -c;
        }
        return 0;
      });
    }
    if (state.range) out = out.slice(state.range[0], state.range[1] + 1);
    if (state.limit !== null) out = out.slice(0, state.limit);
    if (head) return answerOf(null, count);
    const picked = out.map((r) => project(r, columns));
    if (!state.single) return answerOf(picked, count);
    if (picked.length === 1) return answerOf(picked[0], count);
    if (picked.length === 0 && state.single === 'maybe') return answerOf(null, count);
    return errorOf('PGRST116', `JSON object requested, ${picked.length} rows returned`, 406);
  }

  /** The columns asked for, null for one the row does not hold (a seeded row need not spell every column). */
  function project(row: Row, columns: string | null): Row {
    if (columns === null) return structuredClone(row);
    const { plain, embeds } = parseColumns(columns);
    const out: Row = plain.includes('*') ? structuredClone(row) : {};
    for (const embed of embeds) delete out[embed.alias];
    for (const column of plain) {
      if (column === '*') continue;
      const m = /^(?:(\w+):)?([\w\->']+?)(?:::\w+)?$/.exec(column);
      if (!m) throw new Error(`access-matrix-db: column ${column} is not modelled`);
      const value = at(row, m[2]!);
      out[m[1] ?? m[2]!.split(/->>?/).pop()!] = value === undefined ? null : structuredClone(value);
    }
    for (const embed of embeds) {
      const joined = row[embed.alias];
      out[embed.alias] = Array.isArray(joined) ? joined.map((r) => project(r as Row, embed.columns))
        : missing(joined) ? null : project(joined as Row, embed.columns);
    }
    return out;
  }

  function join(parent: string, rows: Row[], embeds: Embed[]): Row[] {
    let out = rows;
    for (const embed of embeds) {
      const nested = parseColumns(embed.columns).embeds;
      const children = join(embed.table, db.tables[embed.table] ?? [], nested);
      out = out.flatMap((row) => {
        const forward = (embed.hint && embed.hint in row ? [embed.hint] : keysOf(embed.table)).find((k) => k in row);
        if (forward) {
          const found = children.find((c) => c.id === row[forward]) ?? null;
          return found === null && embed.inner ? [] : [{ ...row, [embed.alias]: found }];
        }
        const back = children.filter((c) => keysOf(parent).some((k) => k in c && c[k] === row.id));
        if (back.length === 0 && embed.inner) return [];
        return [{ ...row, [embed.alias]: ONE_TO_ONE.has(embed.table) ? back[0] ?? null : back }];
      });
    }
    return out;
  }

  function query(table: string): unknown {
    const state = newState();
    let op = 'read';
    let columns: string | null = null;
    let values: unknown;
    let conflict: string[] | null = null;
    let ignore = false;
    let wantCount = false;
    let head = false;
    let returning = false;

    const run = (): Answer => {
      db.calls.push({ kind: op, target: table, filters: state.recorded, ...(op === 'read' ? {} : { values: structuredClone(values) }) });
      const stored = (db.tables[table] ??= []);
      const embeds = columns === null ? [] : parseColumns(columns).embeds;
      if (op === 'read') return finish(join(table, stored, embeds), state, columns, wantCount, head);
      let touched: Row[];
      if (op === 'insert' || op === 'upsert') {
        touched = [];
        for (const given of (Array.isArray(values) ? values : [values]) as Row[]) {
          const clash = conflict ? stored.find((r) => conflict!.every((k) => r[k] === given[k])) : undefined;
          if (clash) {
            if (ignore) continue;
            Object.assign(clash, given);
            touched.push(clash);
            continue;
          }
          inserted += 1;
          const row: Row = {
            id: `99999999-0000-4000-8000-${String(inserted).padStart(12, '0')}`,
            created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...db.defaults[table], ...structuredClone(given),
          };
          stored.push(row);
          touched.push(row);
        }
        state.tests = [];
      } else {
        touched = stored.filter((r) => state.tests.every((t) => t(r)));
        if (op === 'update') for (const row of touched) Object.assign(row, structuredClone(values) as Row);
        else db.tables[table] = stored.filter((r) => !touched.includes(r));
        // The filters chose the rows before the write; the answer is those rows as written.
        state.tests = [];
      }
      if (!returning) return { ...answerOf(null, wantCount ? touched.length : null), status: 204 };
      return finish(join(table, touched, embeds), state, columns, wantCount, head);
    };

    const proxy = chainable(table, state, run);
    const options = (o?: { count?: string; head?: boolean }) => { if (o?.count) wantCount = true; if (o?.head) head = true; };
    Object.assign(state.methods!, {
      select: (list?: string, o?: { count?: string; head?: boolean }) => {
        options(o);
        columns = list === undefined || list === '*' ? null : list;
        if (op !== 'read') returning = true;
        return proxy;
      },
      insert: (rows: unknown, o?: { count?: string }) => { op = 'insert'; values = rows; options(o); return proxy; },
      upsert: (rows: unknown, o?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        op = 'upsert'; values = rows; ignore = o?.ignoreDuplicates === true;
        conflict = o?.onConflict ? o.onConflict.split(',').map((c) => c.trim()) : ['id'];
        return proxy;
      },
      update: (patch: unknown, o?: { count?: string }) => { op = 'update'; values = patch; options(o); return proxy; },
      delete: (o?: { count?: string }) => { op = 'delete'; options(o); return proxy; },
    });
    return proxy;
  }

  function rpcCall(name: string, args: Row): unknown {
    const state = newState();
    let columns: string | null = null;
    const run = (): Answer => {
      db.calls.push({ kind: 'function', target: name, filters: state.recorded, values: structuredClone(args) });
      if (!(name in answers)) {
        db.problems.add(`database function ${name} has no stub (support/access-matrix-world.ts)`);
        return errorOf('PGRST202', `function ${name} is not stubbed`, 404);
      }
      const stub = answers[name];
      const value = typeof stub === 'function' ? (stub as (a: Row, d: MatrixDb) => unknown)(args, db) : structuredClone(stub);
      if (value instanceof RpcError) return errorOf(value.code, value.message);
      if (Array.isArray(value) && value.every((v) => typeof v === 'object' && v !== null)) return finish(value as Row[], state, columns, false, false);
      return answerOf(value ?? null);
    };
    const proxy = chainable(`rpc ${name}`, state, run);
    state.methods!.select = (list?: string) => { columns = list === undefined || list === '*' ? null : list; return proxy; };
    return proxy;
  }

  return db;
}

/** The one database the test file's supabase mock points at. */
export const matrixDb = createMatrixDb();
