/** Erasure, the job queue, the reconciler and the join room when the database answers with an error. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAIL, answeringDb } from './support/answering-db.js';

const { db } = vi.hoisted(() => ({
  db: { current: null as unknown as ReturnType<typeof import('./support/answering-db.js').answeringDb> },
}));
vi.mock('../lib/supabase.js', () => ({
  supabase: { from: (t: string) => db.current.client.from(t), rpc: (n: string, a: unknown) => db.current.client.rpc(n, a) },
}));

import { eraseRecording, releaseLegalHold } from '../lib/retention.js';
import { executeRepair, getQuarantineStatus } from '../lib/reconciliation.js';
import { provisionRoomForCreatedSession } from '../lib/room-provisioning.js';
import { PgAdapter } from '../lib/queue/pg-adapter.js';
import { Queue } from '../lib/queue/index.js';

const SESSION = '00000000-0000-4000-8000-000000000001';
const HOLD = '00000000-0000-4000-8000-000000000002';
let lines: string[] = [];
const logged = (name: string) => lines.filter((l) => l.includes('"db_error"') && l.includes(name));

beforeEach(() => {
  db.current = answeringDb();
  lines = [];
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((l: unknown) => { lines.push(String(l)); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('erasure', () => {
  it('a legal hold that cannot be read is not "there is no such hold"', async () => {
    db.current.on('read legal_holds', FAIL);
    await expect(releaseLegalHold(HOLD, HOLD, 'x')).rejects.toThrow('legal_hold_read_failed');
  });

  it.each(['read recording_integrity_events', 'read governance_audit'])('evidence that cannot be read is not written a second time (%s)', async (failing) => {
    db.current.on('read call_sessions', { recording_deleted_at: '2026-01-01T00:00:00.000Z', recording_object_key: null, recording_egress_id: null });
    db.current.on('read recording_integrity_events', { id: 'e' });
    db.current.on('read governance_audit', { id: 'g' });
    db.current.on(failing, FAIL);

    const result = await eraseRecording(SESSION, HOLD, { client: db.current.client as never });

    expect(result.status).toBe('failed_integrity_event');
    expect(db.current.of('insert', 'recording_integrity_events')).toHaveLength(0);
    expect(db.current.of('insert', 'governance_audit')).toHaveLength(0);
    expect(logged('erasure_evidence_read_failed')).toHaveLength(1);
  });
});

describe('the job queue', () => {
  const adapter = () => new PgAdapter(db.current.client as never);

  it.each(['read job_queue', 'read job_dlq'])('a job that cannot be read is not "no such job" (%s)', async (failing) => {
    db.current.on('read job_queue', { data: null, error: null });
    db.current.on('read job_dlq', { data: null, error: null });
    db.current.on(failing, FAIL);
    await expect(adapter().getById('j')).rejects.toThrow('ERR_JOB_READ_FAILED');
  });

  it('the same job twice: the first one that cannot be read keeps the enqueue error, with the cause', async () => {
    db.current.on('insert job_queue', { data: null, error: { code: '23505', message: 'made-up' } });
    db.current.on('read job_queue', FAIL);
    const failed = await new Queue(adapter()).enqueue('q', {}, { dedupKey: 'd' }).catch((e: unknown) => e as Error);
    expect((failed as Error).message).toBe('ERR_ENQUEUE_FAILED');
    expect(((failed as Error).cause as { code: string }).code).toBe('57014');
  });

  it('a job is failed under its lease even when its attempts cannot be read', async () => {
    db.current.on('read job_queue', FAIL);
    db.current.on('rpc fail_job', 'retry_scheduled');
    expect(await new Queue(adapter()).failClaim('j', 'lease', 'x')).toBe('retry_scheduled');
  });
});

describe('the reconciler', () => {
  it('a quarantine that cannot be read is neither "not quarantined" nor set a second time', async () => {
    db.current.on('read quarantined_sessions', FAIL);
    await expect(getQuarantineStatus(SESSION)).rejects.toThrow('quarantine_read_failed');

    const issue = { runId: HOLD, category: 'transcript_gap', severity: 'warning', sessionId: SESSION, signature: 's', details: {} };
    const result = await executeRepair({ issue, action: 'quarantine_session', reason: 'x' } as never);
    expect(result).toMatchObject({ ok: false, code: 'ERR_QUARANTINE_FAILED' });
    expect(db.current.of('insert', 'quarantined_sessions')).toHaveLength(0);
  });
});

describe('the join room, when somebody else moved the session first', () => {
  const provision = (current: unknown) => {
    db.current.on('update call_sessions', []);
    db.current.on('read call_sessions', current);
    return provisionRoomForCreatedSession(SESSION, 'existing_session', {
      db: db.current.client as never,
      endpoint: { target: 'cloud', url: 'wss://made-up.invalid', apiKey: 'k', apiSecret: 's' } as never,
      rooms: { createRoom: vi.fn().mockResolvedValue({}), updateRoomMetadata: vi.fn().mockResolvedValue({}), deleteRoom: vi.fn(), listRooms: vi.fn().mockResolvedValue([]) } as never,
      startRecording: vi.fn().mockResolvedValue({ status: 'started', egressId: 'e' }) as never,
    });
  };

  it('a session that cannot be read again may be tried again', async () => {
    const result = await provision(FAIL);
    expect(result).toMatchObject({ ok: false, code: 'provider_failed', terminated: false });
    expect(logged('room_session_read_failed')).toHaveLength(1);
  });

  it('one that is really gone or over may not', async () => {
    const result = await provision({ status: 'cancelled', external_call_id: null });
    expect(result).toMatchObject({ ok: false, code: 'not_joinable' });
  });
});
