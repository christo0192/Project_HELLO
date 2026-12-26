/**
 * Scoring and recordings when the database answers with an error. An unread role or resume stops the scoring (the
 * caller tries again), and a recording is only called closed when the row says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EgressStatus } from 'livekit-server-sdk';
import { FAIL, answeringDb } from './support/answering-db.js';

const { db, runModel, testEnv } = vi.hoisted(() => ({
  db: { current: null as unknown as ReturnType<typeof import('./support/answering-db.js').answeringDb> },
  runModel: vi.fn(),
  testEnv: {
    livekitUrl: 'wss://made-up.invalid', livekitApiKey: 'k', livekitApiSecret: 's', recordingsBucket: 'recordings_v2',
    recordingEgressEnabled: true, recordingEgressRequired: true, recordingEgressS3Endpoint: 'https://made-up.invalid/s3',
    recordingEgressS3Region: 'ap-south-1', recordingEgressS3AccessKeyId: 'a', recordingEgressS3SecretAccessKey: 's',
    recordingEgressFinalizeTimeoutMs: 2_000, recordingMaxBytes: 1_000, recordingFinalizeMaxAttempts: 5,
  },
}));
vi.mock('../lib/env.js', () => ({ env: testEnv }));
vi.mock('../lib/supabase.js', () => ({
  supabase: { from: (t: string) => db.current.client.from(t), rpc: (n: string, a: unknown) => db.current.client.rpc(n, a) },
}));
vi.mock('../lib/claude.js', () => ({ runClaudeJSONWithProvenance: runModel }));

import { runAssessment } from '../services/assessment.js';
import { finalizeAuthoritativeRecording, finalizeWorkerInbandRecording } from '../lib/recording-egress.js';

const SESSION = '00000000-0000-4000-8000-000000000001';
const CARD = {
  english: { band: 'C1', grammar: 8, vocabulary: 8, fluency: 8, coherence: 8, notes: 'x' },
  tone: { clarity: 8, confidence: 8, professionalism: 8, sentiment: 'positive', notes: 'x' },
  communication: {
    score: 8, clarity: 8, structure: 8, listening: 8, rapport: 8,
    english_proficiency: { band: 'C1', grammar: 8, vocabulary: 8, fluency: 8, coherence: 8, notes: 'x' },
    filler_usage: { level: 'low', impact_score: 8, examples: [], notes: '' },
    native_language_usage: { level: 'none', examples: [], impact_score: 9, notes: '' }, notes: 'x',
  },
  motivation: { score: 8, notes: 'x' }, role_fit: { score: 8, matched_skills: [], gaps: [], red_flags: [], notes: 'x' },
  overall_score: 0, recommendation: 'advance', summary: 'x', resume_conflicts: [],
};
let lines: string[] = [];

beforeEach(() => {
  db.current = answeringDb();
  lines = [];
  for (const m of ['warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((l: unknown) => { lines.push(String(l)); });
  runModel.mockReset().mockResolvedValue({ data: structuredClone(CARD), requestedModel: 'm' });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('scoring a finished screening', () => {
  beforeEach(() => {
    db.current.on('read call_sessions', { id: SESSION, status: 'completed', terminal_reason: 'conversation_complete', candidate_id: 'c', role_id: 'r', external_call_id: null });
    db.current.on('read transcript_turns', [{ speaker: 'candidate', text: 'hello' }]);
    db.current.on('read roles', { title: 'Frontend Engineer', required_skills: ['TypeScript'] });
    db.current.on('read candidates', { name: 'Made Up', parsed: {}, resume_id: 'x' });
    db.current.on('insert assessments', { id: 'a' });
  });

  it.each([
    ['the role', 'read roles', 'assessment_role_read_failed'],
    ['the candidate', 'read candidates', 'assessment_candidate_read_failed'],
  ])('stops before the model when %s cannot be read, and saves nothing', async (_what, key, code) => {
    db.current.on(key, FAIL);
    await expect(runAssessment(SESSION)).rejects.toThrow(code);
    expect(runModel).not.toHaveBeenCalled();
    expect(db.current.of('insert', 'assessments')).toEqual([]);
  });

  it('a role that is really gone still scores, as before', async () => {
    db.current.on('read roles', { data: null, error: { code: 'PGRST116', details: 'The result contains 0 rows' } });
    await expect(runAssessment(SESSION)).resolves.toMatchObject({ id: 'a' });
  });

  it('a saved card stays a success when only the "scored" mark fails, and the failure is logged', async () => {
    db.current.on('update call_sessions', FAIL);
    await expect(runAssessment(SESSION)).resolves.toMatchObject({ id: 'a' });
    expect(lines.join('\n')).toContain('assessment_done_mark');
  });
});

describe('closing a recording', () => {
  const row = { recording_object_key: null, recording_provenance: null, recording_egress_id: 'EG_synthetic123', recording_egress_status: 'active' };
  const client = (status = EgressStatus.EGRESS_COMPLETE) => ({
    stopEgress: vi.fn(async () => ({})),
    listEgress: vi.fn(async () => [{ egressId: 'EG_synthetic123', status, startedAt: 1700000000000000000n }]),
  });
  const run = (status?: EgressStatus) => finalizeAuthoritativeRecording(SESSION, { db: db.current.client, client: client(status), sleep: async () => undefined } as never);
  const reasons = () => db.current.of('rpc', 'record_recording_finalize_deferral').map((c) => (c.payload as { p_reason: string }).p_reason);
  beforeEach(() => {
    db.current.on('read call_sessions', row);
    db.current.on('download recordings_v2', new Blob([Buffer.from('audio')]));
    db.current.on('rpc finalize_authoritative_recording', { status: 'ok' });
    db.current.on('rpc record_recording_finalize_deferral', { attempts: 1, exhausted: false });
  });

  it('a failed recording is closed only when the row took the mark: one more try, then it stays open for the next pass', async () => {
    db.current.on('update call_sessions', FAIL, null);
    expect(await run(EgressStatus.EGRESS_FAILED)).toBe('fallback_required');
    db.current.on('update call_sessions', FAIL);
    expect(await run(EgressStatus.EGRESS_FAILED)).toBe('pending');
    expect(reasons()).toEqual(['rpc_unknown']);
  });

  it('the same for a file that is too large', async () => {
    db.current.on('download recordings_v2', new Blob([Buffer.alloc(2_000)]));
    db.current.on('update call_sessions', FAIL);
    expect(await run()).toBe('pending');
  });

  it.each(['provenance_conflict', 'terminal_state'])('%s: an unread session is asked again, not called "no recording"', async (status) => {
    db.current.on('rpc finalize_authoritative_recording', { status });
    db.current.on('read call_sessions', row, FAIL);
    expect(await run()).toBe('pending');
    expect(reasons()).toEqual(['rpc_unknown']);
  });

  it('a linked recording is ready even when its "complete" mark fails, and the failure is logged', async () => {
    db.current.on('update call_sessions', FAIL);
    expect(await run()).toBe('ready');
    expect(lines.join('\n')).toContain('recording_complete_mark');
  });

  describe('a recording the phone worker uploaded', () => {
    const inband = () => finalizeWorkerInbandRecording(SESSION, { db: db.current.client } as never);
    beforeEach(() => { db.current.on('read phone_call_attempts', { id: 'p', recording_object_key: 'k.mp3', recording_manifest_key: 'k.mp3.json' }); });

    it('out of tries: the "failed" mark is tried twice, so it does not read as "being processed" for ever', async () => {
      db.current.on('download recordings_v2', FAIL);
      db.current.on('rpc record_recording_finalize_deferral', { attempts: 5, exhausted: true });
      db.current.on('update call_sessions', FAIL, null);
      expect(await inband()).toBe('pending');
      expect(db.current.of('update', 'call_sessions')).toHaveLength(2);
      expect(lines.join('\n')).toContain('recording_failed_mark');
    });

    it('too large and not marked: stays open', async () => {
      db.current.on('download recordings_v2', new Blob([Buffer.alloc(2_000)]));
      db.current.on('update call_sessions', FAIL);
      expect(await inband()).toBe('pending');
    });
  });
});
