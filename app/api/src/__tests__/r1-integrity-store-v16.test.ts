/**
 * Contracts 1.6: the Supabase store's new reads and writes (lib/r1/meet/integrity/store.ts) against a
 * recording double of the client. The database rules behind them are proven on real Postgres by
 * app/supabase/tests/r1_integrity_contracts_v16_assert.sql.
 */
import { describe, expect, it } from 'vitest';
import { createR1IntegrityStore, R1IntegrityStoreError } from '../lib/r1/meet/integrity/store.js';

type Answer = { data: unknown; error: unknown };

/** A thenable query builder that records every call and answers from a queue. */
function client(answers: Answer[]) {
  const log: { op: string; args: unknown[] }[][] = [];
  const builder = () => {
    const calls: { op: string; args: unknown[] }[] = [];
    log.push(calls);
    const proxy: Record<string, unknown> = {};
    for (const op of ['select', 'insert', 'upsert', 'update', 'eq', 'or', 'limit', 'in', 'is', 'not', 'order']) {
      proxy[op] = (...args: unknown[]) => { calls.push({ op, args }); return proxy; };
    }
    proxy.then = (resolve: (value: Answer) => unknown, reject: (error: unknown) => unknown) => {
      const next = answers.shift();
      return next === undefined ? reject(new Error('no answer queued')) : resolve(next);
    };
    return proxy;
  };
  const db = {
    from: (table: string) => { const b = builder(); log.at(-1)!.push({ op: 'from', args: [table] }); return b; },
    rpc: (name: string, args: unknown) => { const b = builder(); log.at(-1)!.push({ op: 'rpc', args: [name, args] }); return b; },
  };
  return { db: db as never, log };
}

const BOOKING = '7d000000-0000-4000-8000-000000000001';

describe('ruleCounts (contracts 1.6 R28)', () => {
  it('calls r1_integrity_rule_counts once with the booking and the epoch', async () => {
    const { db, log } = client([{ data: { face_absent: 2 }, error: null }]);
    expect(await createR1IntegrityStore(db).ruleCounts(BOOKING, 3)).toEqual({ face_absent: 2 });
    expect(log).toHaveLength(1);
    expect(log[0]).toEqual([{ op: 'rpc', args: ['r1_integrity_rule_counts', { p_booking_id: BOOKING, p_epoch: 3 }] }]);
  });

  it('keeps only the rule ids the watcher knows (the same twelve), drops zeros, clamps to 1,000,000', async () => {
    const { db } = client([{ data: { face_absent: 2, not_a_rule: 1, faces_multiple: 0, voice_mismatch: 5_000_000 }, error: null }]);
    expect(await createR1IntegrityStore(db).ruleCounts(BOOKING, 2)).toEqual({ face_absent: 2, voice_mismatch: 1_000_000 });
  });

  it.each([
    [{ data: null, error: null }], [{ data: [], error: null }], [{ data: 'x', error: null }],
    [{ data: { face_absent: -1 }, error: null }], [{ data: { face_absent: 1.5 }, error: null }], [{ data: { face_absent: '2' }, error: null }],
    [{ data: null, error: { code: '42883', message: 'function does not exist' } }],
  ])('a malformed or failed answer is the store error (%j)', async (answer) => {
    const { db } = client([answer]);
    await expect(createR1IntegrityStore(db).ruleCounts(BOOKING, 2)).rejects.toBeInstanceOf(R1IntegrityStoreError);
  });
});

describe('upsertHealth keeps the maximum loop_lag_max_ms (contracts 1.6 R30)', () => {
  const input = (fields: Record<string, string | number>) => ({
    bookingId: BOOKING, epoch: 2, sessionId: '7d000000-0000-4000-8000-000000000003', fields, nowIso: '2026-12-14T10:45:00.000Z',
  });

  it('the first report inserts both fields as sent', async () => {
    const { db, log } = client([{ data: [{ id: 'h1' }], error: null }]);
    expect(await createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 120, task_failures: 0 }))).toBe('ok');
    expect(log).toHaveLength(1);
    const upsert = log[0]!.find((c) => c.op === 'upsert')!;
    expect(upsert.args[0]).toMatchObject({ loop_lag_max_ms: 120, task_failures: 0 });
  });

  it('a later report writes task_failures plainly and raises loop_lag_max_ms only with a guarded update', async () => {
    const { db, log } = client([
      { data: [], error: null }, { data: [{ reports: 3 }], error: null }, { data: null, error: null }, { data: null, error: null },
    ]);
    expect(await createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 40, task_failures: 2, connects: 1 }))).toBe('ok');
    expect(log).toHaveLength(4);
    const plain = log[2]!.find((c) => c.op === 'update')!.args[0] as Record<string, unknown>;
    expect(plain).toMatchObject({ task_failures: 2, connects: 1, reports: 4 });
    expect(plain).not.toHaveProperty('loop_lag_max_ms');
    expect(log[3]).toEqual(expect.arrayContaining([
      { op: 'from', args: ['r1_integrity_health'] },
      { op: 'update', args: [{ loop_lag_max_ms: 40 }] },
      { op: 'eq', args: ['booking_id', BOOKING] },
      { op: 'eq', args: ['epoch', 2] },
      { op: 'or', args: ['loop_lag_max_ms.is.null,loop_lag_max_ms.lt.40'] },
    ]));
  });

  it('a later report without loop_lag_max_ms makes no guarded update', async () => {
    const { db, log } = client([{ data: [], error: null }, { data: [{ reports: 1 }], error: null }, { data: null, error: null }]);
    expect(await createR1IntegrityStore(db).upsertHealth(input({ task_failures: 1 }))).toBe('ok');
    expect(log).toHaveLength(3);
  });

  it('a failed guarded update is the store error', async () => {
    const { db } = client([
      { data: [], error: null }, { data: [{ reports: 1 }], error: null }, { data: null, error: null }, { data: null, error: { code: '42703', message: 'x' } },
    ]);
    await expect(createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 9 }))).rejects.toBeInstanceOf(R1IntegrityStoreError);
  });
});
