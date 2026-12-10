/**
 * A small in-memory table double for route tests that need real filtering rather than call-order mocks:
 * `.from(table)` with select / eq / neq / is / not / in / order / range / limit / maybeSingle / single, insert (with
 * `.select().single()` returning the row), upsert, and delete. Every call is recorded as `table:op` with
 * its filters, and `fail` makes chosen `table:op` pairs answer an error.
 *
 * Use one per test file through the supabase mock:
 *
 *   vi.mock('../lib/supabase.js', async () => {
 *     const { tableDb } = await import('./support/table-fake-db.js');
 *     return { supabase: tableDb.client, RESUME_BUCKET: 'resumes_v2' };
 *   });
 */
export type Row = Record<string, unknown>;

export interface RecordedCall {
  table: string;
  op: 'select' | 'insert' | 'upsert' | 'delete';
  filters: Array<[string, string, unknown]>;
}

export interface TableDb {
  tables: Record<string, Row[]>;
  fail: Set<string>;
  calls: RecordedCall[];
  reset(tables?: Record<string, Row[]>): void;
  client: { from(table: string): any };
}

let idCounter = 0;

function createTableDb(): TableDb {
  const db: TableDb = {
    tables: {},
    fail: new Set(),
    calls: [],
    reset(tables = {}) {
      db.tables = structuredClone(tables);
      db.fail = new Set();
      db.calls = [];
    },
    client: { from: (table: string) => builder(table) },
  };

  function builder(table: string) {
    const call: RecordedCall = { table, op: 'select', filters: [] };
    let payload: Row | Row[] | null = null;
    let returning = false;
    let single: 'single' | 'maybeSingle' | null = null;
    const filters: Array<(row: Row) => boolean> = [];
    const orders: Array<[string, boolean]> = [];
    let range: [number, number] | null = null;
    let limit: number | null = null;

    const run = (): { data: unknown; error: unknown } => {
      db.calls.push(call);
      if (db.fail.has(`${table}:${call.op}`)) return { data: null, error: { message: 'boom', code: 'XX000' } };
      const rows = (db.tables[table] ??= []);
      if (call.op === 'insert' || call.op === 'upsert') {
        const list = (Array.isArray(payload) ? payload : [payload]) as Row[];
        const written = list.map((row) => ({ id: `${table}-${++idCounter}`, created_at: '2026-12-10T10:00:00.000Z', ...row }));
        rows.push(...written);
        const data = returning ? written.map((row) => ({ ...row })) : null;
        return { data: single && Array.isArray(data) ? data[0] ?? null : data, error: null };
      }
      let hit = rows.filter((row) => filters.every((f) => f(row)));
      if (call.op === 'delete') {
        db.tables[table] = rows.filter((row) => !hit.includes(row));
        return { data: returning ? hit.map((row) => ({ ...row })) : null, error: null };
      }
      for (const [column, ascending] of [...orders].reverse()) {
        hit = [...hit].sort((a, b) => {
          const x = a[column] as string | number;
          const y = b[column] as string | number;
          return (x > y ? 1 : x < y ? -1 : 0) * (ascending ? 1 : -1);
        });
      }
      if (range) hit = hit.slice(range[0], range[1] + 1);
      if (limit !== null) hit = hit.slice(0, limit);
      const copies = hit.map((row) => ({ ...row }));
      if (single) {
        if (copies.length === 1) return { data: copies[0], error: null };
        if (copies.length === 0 && single === 'maybeSingle') return { data: null, error: null };
        return { data: null, error: { message: 'not one row', code: 'PGRST116' } };
      }
      return { data: copies, error: null };
    };

    const filter = (op: string, column: string, value: unknown, test: (row: Row) => boolean) => {
      call.filters.push([op, column, value]);
      filters.push(test);
      return b;
    };
    const b: Record<string, unknown> = {
      select: () => { if (call.op !== 'select') returning = true; return b; },
      eq: (column: string, value: unknown) => filter('eq', column, value, (row) => row[column] === value),
      neq: (column: string, value: unknown) => filter('neq', column, value, (row) => row[column] !== value),
      is: (column: string, value: unknown) => filter('is', column, value, (row) => (value === null ? row[column] == null : row[column] === value)),
      in: (column: string, values: unknown[]) => filter('in', column, values, (row) => values.includes(row[column])),
      not: (column: string, op: string, value: unknown) => filter(`not.${op}`, column, value, (row) => {
        if (op === 'is') return value === null ? row[column] != null : row[column] !== value;
        if (op === 'eq') return row[column] != null && row[column] !== value;
        throw new Error(`table-fake-db: .not(column, '${op}', ...) is not modelled`);
      }),
      order: (column: string, opts?: { ascending?: boolean }) => { orders.push([column, opts?.ascending !== false]); return b; },
      range: (from: number, to: number) => { range = [from, to]; return b; },
      limit: (n: number) => { limit = n; return b; },
      maybeSingle: () => { single = 'maybeSingle'; return b; },
      single: () => { single = 'single'; return b; },
      insert: (rows: Row | Row[]) => { call.op = 'insert'; payload = rows; return b; },
      upsert: (rows: Row | Row[]) => { call.op = 'upsert'; payload = rows; return b; },
      delete: () => { call.op = 'delete'; return b; },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
    };
    return b;
  }

  return db;
}

export const tableDb = createTableDb();
