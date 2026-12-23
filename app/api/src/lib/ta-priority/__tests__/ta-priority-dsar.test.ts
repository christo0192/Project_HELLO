/**
 * M058: the review priority rows and the data-subject export (lib/dsar.ts, ruling minor 13). A candidate's rows
 * are part of their access request; an export of a candidate with none is unchanged (no key); a database before
 * 0244 reads as none; any other read failure fails the export. Erasure: the rows go with the candidate through
 * the foreign key's cascade (pinned on the migration text below; proven on Postgres in
 * app/supabase/tests/candidate_ta_priority_assert.sql).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAuditSink, setAuditSink } from '../../audit.js';
import { exportDSAR } from '../../dsar.js';
import { FIXTURE_NOW_MS, createRecordingFakeDb, fixtureId, type Row, type Tables } from '../../../__tests__/support/r1-recording-fake-db.js';

const CANDIDATE = fixtureId('c', 1);
const OTHER = fixtureId('c', 2);
const DSAR_ID = 'dsar-00000000-0000-4000-8000-000000000244';
const iso = (ms: number): string => new Date(ms).toISOString();

const priority = (n: number, candidate: string, extra: Row = {}): Row => ({
  id: `0b580003-0000-4000-8000-${String(n).padStart(12, '0')}`,
  candidate_id: candidate,
  assessment_id: `0b580001-0000-4000-8000-${String(n).padStart(12, '0')}`,
  band: 'high',
  band_basis: 'relative',
  model_version: 'ta-priority-v1',
  created_at: iso(FIXTURE_NOW_MS - 1000 * n),
  superseded_at: null,
  ...extra,
});

function tables(extra: Tables = {}): Tables {
  return {
    data_subject_requests: [{
      id: DSAR_ID, candidate_id: CANDIDATE, request_type: 'export', request_status: 'pending', requested_by: 'staff-1',
      requested_at: iso(FIXTURE_NOW_MS - 1000), legal_hold_blocked: false, notes: null, metadata: null,
      created_at: iso(FIXTURE_NOW_MS - 1000), updated_at: iso(FIXTURE_NOW_MS - 1000),
    }],
    candidates: [{ id: CANDIDATE, name: 'A', email: 'a@x.test', consent_source: 'job_application', owner_id: null }, { id: OTHER, owner_id: null }],
    call_sessions: [], transcript_turns: [], assessments: [], resumes: [], interview_rounds: [], interview_round_attempts: [],
    interview_round_recordings: [], legal_holds: [], erasure_exceptions: [], governance_audit: [],
    ...extra,
  };
}

let originalSink: ReturnType<typeof getAuditSink>;
beforeEach(() => {
  originalSink = getAuditSink();
  setAuditSink(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  setAuditSink(originalSink);
  vi.restoreAllMocks();
});

describe('the DSAR export of review priority rows', () => {
  it('lists the candidate\'s rows, current and superseded, newest first, and no one else\'s', async () => {
    const db = createRecordingFakeDb(tables({
      candidate_ta_priorities: [priority(1, CANDIDATE), priority(2, OTHER), priority(3, CANDIDATE, { band: 'low', superseded_at: iso(FIXTURE_NOW_MS) })],
    }), { now: () => FIXTURE_NOW_MS });
    const result = await exportDSAR(DSAR_ID, db.client as never);
    const rows = (result as unknown as { ta_priorities: Array<Record<string, unknown>> }).ta_priorities;
    expect(rows.map((r) => r.band)).toEqual(['high', 'low']);
    expect(rows.every((r) => r.candidate_id === CANDIDATE)).toBe(true);
  });

  it('omits the key when the candidate has none (the export is unchanged), and when the table is not there yet', async () => {
    const none = createRecordingFakeDb(tables({ candidate_ta_priorities: [priority(2, OTHER)] }), { now: () => FIXTURE_NOW_MS });
    const a = await exportDSAR(DSAR_ID, none.client as never);
    expect(a).not.toBeNull();
    expect('ta_priorities' in a!).toBe(false);

    const base = createRecordingFakeDb(tables(), { now: () => FIXTURE_NOW_MS });
    const chain = (code: string): any => {
      const c: any = {};
      for (const m of ['select', 'eq', 'in', 'order']) c[m] = () => c;
      c.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { code, message: 'not there' } }).then(resolve);
      return c;
    };
    for (const code of ['PGRST205', '42P01']) {
      const client = { ...base.client, from: (t: string) => (t === 'candidate_ta_priorities' ? chain(code) : base.client.from(t)) };
      const b = await exportDSAR(DSAR_ID, client as never);
      expect(b, code).not.toBeNull();
      expect('ta_priorities' in b!, code).toBe(false);
    }
  });

  it('fails the export on any other read failure, never a quietly incomplete one', async () => {
    const db = createRecordingFakeDb(tables({ candidate_ta_priorities: [priority(1, CANDIDATE)] }), { now: () => FIXTURE_NOW_MS });
    db.failOn('candidate_ta_priorities', 'select');
    await expect(exportDSAR(DSAR_ID, db.client as never)).rejects.toThrow('dsar_ta_priorities_read_failed');
  });
});

describe('the erasure of a candidate takes their review priority rows', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const SQL = readFileSync(path.resolve(here, '../../../../../supabase/migrations/0244_candidate_ta_priority.sql'), 'utf8')
    .replace(/\r\n/g, '\n').replace(/^\s*--.*$/gm, '');

  it('the candidate key is a foreign key with ON DELETE CASCADE', () => {
    expect(SQL).toMatch(/candidate_id\s+uuid\s+not null\s+references\s+screening_v2\.candidates\s*\(\s*id\s*\)\s+on delete cascade/i);
  });
});
