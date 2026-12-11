/**
 * Contracts 1.6: the Supabase store's new reads and writes (lib/r1/meet/integrity/store.ts) against a
 * recording double of the client. The database rules behind them are proven on real Postgres by
 * app/supabase/tests/r1_integrity_contracts_v16_assert.sql.
 */
import { describe, expect, it } from 'vitest';
import { createR1IntegrityStore, R1IntegrityStoreError } from '../lib/r1/meet/integrity/store.js';
import { createR1IntegrityStaffStore } from '../lib/r1/meet/integrity/staff-store.js';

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

describe('upsertHealth keeps the maximum loop_lag_max_ms in the one update (contracts 1.6 R30, 1.7 R35)', () => {
  const input = (fields: Record<string, string | number>) => ({
    bookingId: BOOKING, epoch: 2, sessionId: '7d000000-0000-4000-8000-000000000003', fields, nowIso: '2026-12-14T10:45:00.000Z',
  });
  /** The statements a later report makes: the insert that finds the row, the read, the one update. */
  const later = (stored: Record<string, unknown>) => client([
    { data: [], error: null }, { data: [stored], error: null }, { data: null, error: null },
  ]);
  const updateOf = (log: { op: string; args: unknown[] }[][]) => {
    const updates = log.flatMap((calls) => calls.filter((c) => c.op === 'update'));
    expect(updates).toHaveLength(1);
    return updates[0]!.args[0] as Record<string, unknown>;
  };

  it('a first report on a new row stores both fields as sent, in the insert alone', async () => {
    const { db, log } = client([{ data: [{ id: 'h1' }], error: null }]);
    expect(await createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 120, task_failures: 0 }))).toBe('ok');
    expect(log).toHaveLength(1);
    expect(log[0]!.find((c) => c.op === 'upsert')!.args[0]).toMatchObject({ loop_lag_max_ms: 120, task_failures: 0 });
  });

  it('reads the stored value in the same select as reports, and makes exactly three statements', async () => {
    const { db, log } = later({ reports: 3, loop_lag_max_ms: 100 });
    expect(await createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 40, task_failures: 2, connects: 1 }))).toBe('ok');
    expect(log).toHaveLength(3);
    expect(log[1]).toContainEqual({ op: 'select', args: ['reports, loop_lag_max_ms'] });
    expect(log.flat().some((c) => c.op === 'or')).toBe(false);
  });

  it('raises: a larger lag is written in the one update with the rest of the report', async () => {
    const { db, log } = later({ reports: 3, loop_lag_max_ms: 100 });
    await createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 250, task_failures: 2, connects: 1 }));
    expect(updateOf(log)).toMatchObject({ loop_lag_max_ms: 250, task_failures: 2, connects: 1, reports: 4 });
  });

  it('never lowers: a smaller lag writes the stored maximum back', async () => {
    const { db, log } = later({ reports: 3, loop_lag_max_ms: 100 });
    await createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 40 }));
    expect(updateOf(log)).toMatchObject({ loop_lag_max_ms: 100 });
  });

  it('a stored null takes the value sent', async () => {
    const { db, log } = later({ reports: 1, loop_lag_max_ms: null });
    await createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 7 }));
    expect(updateOf(log)).toMatchObject({ loop_lag_max_ms: 7 });
  });

  it('a report without the field leaves the stored value untouched (the update does not name it)', async () => {
    const { db, log } = later({ reports: 1, loop_lag_max_ms: 300 });
    await createR1IntegrityStore(db).upsertHealth(input({ task_failures: 1 }));
    expect(updateOf(log)).not.toHaveProperty('loop_lag_max_ms');
  });

  it('a failed update is the store error', async () => {
    const { db } = client([
      { data: [], error: null }, { data: [{ reports: 1, loop_lag_max_ms: 1 }], error: null }, { data: null, error: { code: '42703', message: 'x' } },
    ]);
    await expect(createR1IntegrityStore(db).upsertHealth(input({ loop_lag_max_ms: 9 }))).rejects.toBeInstanceOf(R1IntegrityStoreError);
  });
});

describe('the staff flag read selects the evidence mask only (contracts 1.6 R31: the count derives from it)', () => {
  it('flag(id) asks for evidence_mask and no longer for the stored evidence_frames', async () => {
    const { db, log } = client([{ data: [], error: null }]);
    expect(await createR1IntegrityStaffStore(db).flag('7d000000-0000-4000-8000-0000000000f1')).toBeNull();
    const columns = String(log[0]!.find((c) => c.op === 'select')!.args[0]).split(',').map((c) => c.trim());
    expect(columns).toContain('evidence_mask');
    expect(columns).not.toContain('evidence_frames');
  });
});
