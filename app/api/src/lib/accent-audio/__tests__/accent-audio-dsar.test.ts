/**
 * M060: the accent listening rows and the data-subject export (lib/dsar.ts). A candidate's rows are part of their
 * access request; an export of a candidate with none is unchanged (no key); a database before 0245 reads as none; any
 * other read failure fails the export. Erasure: the rows go with the candidate through the foreign key's cascade
 * (pinned on the migration text below; proven on Postgres in app/supabase/tests/candidate_accent_scores_assert.sql).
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
const DSAR_ID = 'dsar-00000000-0000-4000-8000-000000000245';
const iso = (ms: number): string => new Date(ms).toISOString();

const accent = (n: number, candidate: string, extra: Row = {}): Row => ({
  candidate_id: candidate,
  model_version: `xlsr16-s2-p5-v${n}`,
  status: 'ok',
  score: 0.5,
  speech_seconds: 120,
  calls: 2,
  recordings_key: String(n).repeat(64).slice(0, 64),
  attempts: 1,
  last_error: null,
  claimed_until: null,
  scored_at: iso(FIXTURE_NOW_MS - 1000 * n),
  created_at: iso(FIXTURE_NOW_MS - 1000 * n),
  updated_at: iso(FIXTURE_NOW_MS - 1000 * n),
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

describe('the DSAR export of accent listening rows', () => {
  it('lists the candidate\'s rows, every model version and a claim-only row, newest first, and no one else\'s', async () => {
    const db = createRecordingFakeDb(tables({
      candidate_accent_scores: [
        accent(1, CANDIDATE), accent(2, OTHER),
        accent(3, CANDIDATE, { status: null, score: null, speech_seconds: null, calls: null, recordings_key: null, attempts: 0, scored_at: null }),
      ],
    }), { now: () => FIXTURE_NOW_MS });
    const result = await exportDSAR(DSAR_ID, db.client as never);
    const rows = (result as unknown as { accent_scores: Array<Record<string, unknown>> }).accent_scores;
    expect(rows.map((r) => r.model_version)).toEqual(['xlsr16-s2-p5-v1', 'xlsr16-s2-p5-v3']);
    expect(rows.every((r) => r.candidate_id === CANDIDATE)).toBe(true);
    expect(rows[0]).toMatchObject({ status: 'ok', score: 0.5, speech_seconds: 120 });
  });

  it('omits the key when the candidate has none (the export is unchanged), and when the table is not there yet', async () => {
    const none = createRecordingFakeDb(tables({ candidate_accent_scores: [accent(2, OTHER)] }), { now: () => FIXTURE_NOW_MS });
    const a = await exportDSAR(DSAR_ID, none.client as never);
    expect(a).not.toBeNull();
    expect('accent_scores' in a!).toBe(false);

    const base = createRecordingFakeDb(tables(), { now: () => FIXTURE_NOW_MS });
    const chain = (code: string): any => {
      const c: any = {};
      for (const m of ['select', 'eq', 'in', 'order']) c[m] = () => c;
      c.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { code, message: 'not there' } }).then(resolve);
      return c;
    };
    for (const code of ['PGRST205', '42P01']) {
      const client = { ...base.client, from: (t: string) => (t === 'candidate_accent_scores' ? chain(code) : base.client.from(t)) };
      const b = await exportDSAR(DSAR_ID, client as never);
      expect(b, code).not.toBeNull();
      expect('accent_scores' in b!, code).toBe(false);
    }
  });

  it('fails the export on any other read failure, never a quietly incomplete one', async () => {
    const db = createRecordingFakeDb(tables({ candidate_accent_scores: [accent(1, CANDIDATE)] }), { now: () => FIXTURE_NOW_MS });
    db.failOn('candidate_accent_scores', 'select');
    await expect(exportDSAR(DSAR_ID, db.client as never)).rejects.toThrow('dsar_accent_scores_read_failed');
  });
});

describe('the erasure of a candidate takes their accent listening rows', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const SQL = readFileSync(path.resolve(here, '../../../../../supabase/migrations/0245_candidate_accent_scores.sql'), 'utf8')
    .replace(/\r\n/g, '\n').replace(/^\s*--.*$/gm, '');

  it('the candidate key is a foreign key with ON DELETE CASCADE', () => {
    expect(SQL).toMatch(/candidate_id\s+uuid\s+not null\s+references\s+screening_v2\.candidates\s*\(\s*id\s*\)\s+on delete cascade/i);
  });
});
