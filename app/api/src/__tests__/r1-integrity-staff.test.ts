/**
 * M044 S03: the staff routes of the integrity watcher (contracts 9.1 to 9.3 with rulings R3, R5, R10,
 * R16): the exact read shape the web's strict reader expects, who may read and decide, the shared viewer
 * kept out, the kill switch, the evidence still (signed, 300 s, audited) and the append-only decision
 * whose latest wins. The database port is an in-memory fake of staff.ts `R1IntegrityStaffStore`.
 * M044 A5 (the join with A4): `post_call` from the job registry (0174), the measured offset of design
 * 1.7, and `never_connected` health for an attempt whose bot the API knows but the watcher never
 * reported for.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

const mocks = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));
vi.mock('../lib/supabase.js', () => ({ supabase: { from: mocks.from, rpc: mocks.rpc } }));

import { createR1IntegrityStaffRouter } from '../routes/r1-integrity-staff.js';
import { setAuditSink, getAuditSink, type AuditEntry } from '../lib/audit.js';
import { isSharedViewerRoute, sharedViewerGate } from '../lib/shared-viewer-routes.js';
import { viewerReadOnly } from '../lib/rbac.js';
import { R1_INTEGRITY_DEFAULT_RULES } from '../lib/r1/meet/integrity/rules.js';
import { R1_POSTCALL_MAX_TRIES } from '../lib/r1/meet/integrity/recording-lane.js';
import {
  R1_INTEGRITY_STAFF_POSTCALL_MAX_TRIES,
  r1IntegrityEvidenceFrameNumbers,
  r1IntegrityHealthOf,
  r1IntegrityMeasuredStart,
  r1IntegrityOffset,
  r1IntegrityPhaseAt,
  r1IntegrityPostCallFacts,
  type R1IntegrityStaffFlagRow,
  type R1IntegrityStaffHealthRow,
  type R1IntegrityStaffInterventionRow,
  type R1IntegrityStaffPostCallJob,
  type R1IntegrityStaffReviewRow,
  type R1IntegrityStaffStore,
} from '../lib/r1/meet/integrity/staff.js';
import type { R1RecordingConfig } from '../lib/r1/recording/config.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';

const ADMIN = 'a0000000-0000-4000-8000-abcdef000001';
const OWNER = 'b0000000-0000-4000-8000-abcdef000002';
const OTHER = 'c0000000-0000-4000-8000-abcdef000003';
const VIEWER = 'd0000000-0000-4000-8000-abcdef000004';
const ROUND = '10000000-0000-4000-8000-abcdef000001';
const CANDIDATE = '20000000-0000-4000-8000-abcdef000001';
const S1 = '30000000-0000-4000-8000-abcdef000001';
const S2 = '30000000-0000-4000-8000-abcdef000002';
const BOOKING = '40000000-0000-4000-8000-abcdef000001';
const F_FACE = '50000000-0000-4000-8000-abcdef000001';
const F_EYES = '50000000-0000-4000-8000-abcdef000002';
const F_HEAD = '50000000-0000-4000-8000-abcdef000003';
const F_PC = '50000000-0000-4000-8000-abcdef000004';
const F_JOIN = '50000000-0000-4000-8000-abcdef000005';
const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const REC_START = Date.parse('2026-12-14T10:30:00.000Z');
const VIDEO_START = Date.parse('2026-12-14T10:30:02.500Z');
const ON = { R1_MEET_INTEGRITY: 'on' };
const BUCKET = 'ik-r1-recordings';
const PREFIX = `r1/${ROUND}/${S1}/`;

function postCallJob(overrides: Partial<R1IntegrityStaffPostCallJob>): R1IntegrityStaffPostCallJob {
  return {
    sessionId: S1, bookingId: BOOKING, attempt: 1, status: 'running', coverageVideoS: null, coverageAudioS: null,
    offsetFileMs: null, offsetFileConfidence: null, offsetAudioMs: null, offsetAudioConfidence: null, source: null,
    ...overrides,
  };
}

function flagRow(overrides: Partial<R1IntegrityStaffFlagRow>): R1IntegrityStaffFlagRow {
  return {
    id: F_FACE, sessionId: S1, roundId: ROUND, origin: 'live', detectionId: '60000000-0000-4000-8000-abcdef000001',
    ruleId: 'face_absent', engine: 'pb', participantRole: 'candidate',
    startedAt: '2026-12-14T10:42:03.000+00:00', endedAt: '2026-12-14T10:42:15.120+00:00',
    measured: { duration_s: 12, absent_ratio: 0.96 }, thresholds: { absent_s: 5 },
    postCallDetectionId: null, postCallStatus: 'none', evidenceMask: 3,
    ...overrides,
  };
}

interface Data {
  round: { id: string; candidateId: string } | null;
  owner: string | null;
  attempts: { sessionId: string; createdAt: string }[];
  sessions: { id: string; startedAt: string | null; endedAt: string | null }[];
  recordings: Record<string, unknown>[];
  meetVideos: { sessionId: string; status: string; recordingStartedAt: string | null; durationMs: number | null; height: number | null }[];
  cutoff: number | undefined;
  flags: R1IntegrityStaffFlagRow[];
  interventions: R1IntegrityStaffInterventionRow[];
  reviews: R1IntegrityStaffReviewRow[];
  health: R1IntegrityStaffHealthRow[];
  bots: { bookingId: string; prewake: string; createdAt: string }[];
  bookings: { id: string; sessionId: string | null }[];
  postCallJobs: R1IntegrityStaffPostCallJob[];
  turns: Record<string, { turnIndex: number; startedAtMs: number | null; phase: string | null }[]>;
  rules: unknown;
  recording: { status: string; deleteRequested: boolean; bucket: string; prefix: string } | null;
  erased: boolean;
  fail: boolean;
}

let data: Data;
let reads: string[];
let audits: AuditEntry[];
let presigned: Array<{ key: string; ttl: number; options: unknown }>;
const previousSink = getAuditSink();

function seed(): Data {
  return {
    round: { id: ROUND, candidateId: CANDIDATE },
    owner: OWNER,
    attempts: [{ sessionId: S1, createdAt: '2026-12-14T10:29:00.000Z' }, { sessionId: S2, createdAt: '2026-12-14T11:30:00.000Z' }],
    sessions: [{ id: S1, startedAt: '2026-12-14T10:30:00.000Z', endedAt: '2026-12-14T10:54:00.000Z' }, { id: S2, startedAt: null, endedAt: null }],
    recordings: [{
      session_id: S1, round_id: ROUND, status: 'ready', layout: 'single', has_video: false, started_at_ms: REC_START, duration_ms: 1_440_000,
      camera_off_ms: null, degraded_at_ms: null, degraded_reason: null, failure_reason: null, delete_after: '2027-03-14T10:30:00.000Z',
      delete_requested_at: null, delete_reason: null, deleted_at: null, updated_at: '2026-12-14T10:55:00.000Z',
    }],
    meetVideos: [{ sessionId: S1, status: 'ready', recordingStartedAt: new Date(VIDEO_START).toISOString(), durationMs: 1_440_000, height: 720 }],
    cutoff: undefined,
    flags: [
      flagRow({}),
      // Hidden from reviewers by default (eyes_away_while_speaking visible_to_reviewers false).
      flagRow({ id: F_EYES, ruleId: 'eyes_away_while_speaking', detectionId: '60000000-0000-4000-8000-abcdef000002', startedAt: '2026-12-14T10:44:00.000Z', endedAt: '2026-12-14T10:44:20.000Z' }),
      // In the transition phase: excluded.
      flagRow({ id: F_HEAD, ruleId: 'head_turned_while_speaking', detectionId: '60000000-0000-4000-8000-abcdef000003', startedAt: '2026-12-14T10:46:00.000Z', endedAt: '2026-12-14T10:46:30.000Z', postCallStatus: 'pending', postCallDetectionId: '60000000-0000-4000-8000-abcdef000099', evidenceMask: 0, measured: {}, thresholds: {} }),
      // The post-call detection matched to F_HEAD: shown on F_HEAD, not twice.
      flagRow({ id: F_PC, origin: 'post_call', ruleId: 'head_turned_while_speaking', detectionId: '60000000-0000-4000-8000-abcdef000099', startedAt: '2026-12-14T10:46:01.000Z', evidenceMask: 0 }),
      // Confirmed by the post-call pass: origin both.
      flagRow({ id: F_JOIN, ruleId: 'participant_joined', engine: 'events', participantRole: 'other', detectionId: '60000000-0000-4000-8000-abcdef000005', startedAt: '2026-12-14T10:40:00.000Z', endedAt: null, postCallStatus: 'confirmed', evidenceMask: 0, measured: { is_host: false }, thresholds: {} }),
    ],
    interventions: [
      { sessionId: S1, flagId: F_FACE, outcome: 'spoken', lineTurnIndex: 41, replyTurnIndexes: [42, 43], spokenAt: '2026-12-14T10:42:05.000+00:00', neutralAnswerUsed: false, afterCheck: 'resolved', livenessResponse: null },
      // A hidden rule's intervention still labels its turns (R10).
      { sessionId: S1, flagId: F_EYES, outcome: 'spoken', lineTurnIndex: 50, replyTurnIndexes: [51], spokenAt: '2026-12-14T10:44:05.000Z', neutralAnswerUsed: true, afterCheck: null, livenessResponse: null },
      // The watcher's after-check arrived but the worker never reported: no intervention shown.
      { sessionId: S1, flagId: F_JOIN, outcome: null, lineTurnIndex: null, replyTurnIndexes: null, spokenAt: null, neutralAnswerUsed: null, afterCheck: 'persisted', livenessResponse: null },
    ],
    reviews: [
      { id: 'r1', flagId: F_FACE, decision: 'concern', note: 'first look', reviewedBy: OTHER, createdAt: '2026-12-14T11:00:00.000Z' },
      { id: 'r2', flagId: F_FACE, decision: 'no_concern', note: 'Watched it: looking at notes on the desk.', reviewedBy: OWNER, createdAt: '2026-12-14T11:05:00.000Z' },
    ],
    health: [
      { bookingId: BOOKING, epoch: 1, sessionId: S1, status: 'lost', firstAt: '2026-12-14T10:30:10.000Z', updatedAt: '2026-12-14T10:40:10.000Z',
        fields: { face_enrol: 'done', voice_enrol: 'insufficient', cam_src_height_p50: 540, share_src_height_p50: null, prewake: 'ok', connects: 1 } },
      { bookingId: BOOKING, epoch: 2, sessionId: S1, status: 'ended', firstAt: '2026-12-14T10:41:00.000Z', updatedAt: '2026-12-14T10:54:00.000Z',
        fields: { face_enrol: 'restarted', voice_enrol: null, cam_src_height_p50: 480, share_src_height_p50: 1080, prewake: null, connects: 1 } },
    ],
    bots: [{ bookingId: BOOKING, prewake: 'failed', createdAt: '2026-12-13T09:00:00.000Z' }],
    bookings: [{ id: BOOKING, sessionId: S1 }],
    postCallJobs: [],
    turns: {
      [S1]: [
        { turnIndex: 0, startedAtMs: Date.parse('2026-12-14T10:30:05.000Z'), phase: 'opening' },
        { turnIndex: 10, startedAtMs: Date.parse('2026-12-14T10:38:00.000Z'), phase: 'icebreaker' },
        { turnIndex: 30, startedAtMs: Date.parse('2026-12-14T10:45:30.000Z'), phase: 'transition' },
        { turnIndex: 31, startedAtMs: null, phase: 'roleplay' },
        { turnIndex: 40, startedAtMs: Date.parse('2026-12-14T10:47:00.000Z'), phase: 'roleplay' },
      ],
    },
    rules: null,
    recording: { status: 'ready', deleteRequested: false, bucket: BUCKET, prefix: PREFIX },
    erased: false,
    fail: false,
  };
}

function store(): R1IntegrityStaffStore {
  const read = async <T>(name: string, value: T): Promise<T> => {
    reads.push(name);
    if (data.fail) throw new Error('r1_integrity_db_error');
    return value;
  };
  return {
    round: (id) => read('round', data.round !== null && data.round.id === id ? data.round : null),
    candidateOwner: () => read('candidateOwner', { ownerId: data.owner }),
    attempts: () => read('attempts', data.attempts),
    sessions: () => read('sessions', data.sessions),
    recordings: () => read('recordings', data.recordings as never),
    meetVideos: () => read('meetVideos', data.meetVideos),
    withdrawalCutoff: () => read('withdrawalCutoff', data.cutoff),
    flags: () => read('flags', data.flags),
    interventions: () => read('interventions', data.interventions),
    reviews: () => read('reviews', data.reviews),
    health: (ids) => read('health', data.health.filter((row) => ids.includes(row.sessionId))),
    bots: (ids) => read('bots', data.bots.filter((row) => ids.includes(row.bookingId))),
    bookings: () => read('bookings', data.bookings),
    postCallJobs: (ids) => read('postCallJobs', data.postCallJobs.filter((row) => ids.includes(row.sessionId))),
    turns: (id) => read('turns', data.turns[id] ?? []),
    storedRules: () => read('storedRules', data.rules),
    flag: (id) => read('flag', data.flags.find((row) => row.id === id) ?? null),
    recording: () => read('recording', data.recording),
    insertReview: async (input) => {
      reads.push('insertReview');
      if (data.fail) throw new Error('r1_integrity_db_error');
      if (data.erased) return 'erased';
      const createdAt = new Date(NOW + data.reviews.length * 1000).toISOString();
      data.reviews.push({ id: `r${data.reviews.length + 1}`, flagId: input.flagId, decision: input.decision, note: input.note, reviewedBy: input.reviewedBy, createdAt });
      return { createdAt };
    },
  };
}

const objects = {
  presignGet: vi.fn(async (key: string, ttl: number, options?: unknown) => {
    presigned.push({ key, ttl, options });
    return `https://r2.example.test/${BUCKET}/${key}?X-Amz-Signature=sig`;
  }),
} as unknown as R1ObjectStore;
const enabledConfig = { enabled: true, s3: { bucket: BUCKET } } as unknown as R1RecordingConfig;

function app(user: { id: string; appRole: 'admin' | 'interviewer' | 'viewer'; shared?: boolean; active?: boolean } | null, env: NodeJS.ProcessEnv = ON, config: R1RecordingConfig = enabledConfig) {
  const a = express();
  a.use(express.json());
  a.use((req: Request, _res: Response, next: NextFunction) => {
    if (user !== null) (req as unknown as { authUser: unknown }).authUser = { active: true, ...user };
    next();
  });
  a.use(sharedViewerGate);
  a.use(viewerReadOnly);
  a.use('/api', createR1IntegrityStaffRouter({
    store: store(), env: () => env, now: () => NOW, recordingConfig: () => config, objectStore: () => objects,
  }));
  return a;
}

const admin = { id: ADMIN, appRole: 'admin' as const };
const owner = { id: OWNER, appRole: 'interviewer' as const };
const other = { id: OTHER, appRole: 'interviewer' as const };
const viewer = { id: VIEWER, appRole: 'viewer' as const };
const READ = `/api/interview-rounds/${ROUND}/integrity`;
const frame = (flag = F_FACE, n: string | number = 1) => `/api/interview-rounds/${ROUND}/integrity/flags/${flag}/frames/${n}`;
const review = (flag = F_FACE) => `/api/interview-rounds/${ROUND}/integrity/flags/${flag}/review`;

beforeEach(() => {
  data = seed();
  reads = [];
  audits = [];
  presigned = [];
  setAuditSink((entry) => { audits.push(entry); });
  return () => setAuditSink(previousSink);
});

describe('9.1 the read: the exact shape', () => {
  it('answers the round, can_review and each attempt with integrity data, character for character', async () => {
    const response = await request(app(owner)).get(READ);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      round_id: ROUND,
      can_review: true,
      attempts: [{
        session_id: S1,
        health: {
          status: 'ended',
          call_s: 1440,
          // 600 s of the first epoch and 780 s of the second (R3: summed across epochs).
          live_watched_s: 1380,
          post_call: 'pending',
          post_call_video_s: null,
          post_call_audio_s: null,
          face_enrol: 'restarted',
          voice_enrol: 'insufficient',
          cam_src_height_p50: 480,
          share_src_height_p50: 1080,
          stored_height: 720,
          // The API's own record of the bot wins over the watcher's report.
          prewake: 'failed',
          // Contracts 1.6 R30: neither epoch row carries them (never sent).
          loop_lag_max_ms: null,
          task_failures: null,
        },
        flags: [
          {
            flag_id: F_JOIN, rule_id: 'participant_joined', engine: 'events', origin: 'both', post_call_status: 'confirmed',
            participant_role: 'other', started_at: '2026-12-14T10:40:00.000Z', ended_at: null,
            // Design 1.7: the nominal start (no measured one) carries the "≈" mark.
            offset_ms: Date.parse('2026-12-14T10:40:00.000Z') - VIDEO_START, offset_estimated: true,
            phase: 'icebreaker', excluded: false, calibrating: true, measured: { is_host: false }, thresholds: {},
            evidence_frames: 0, evidence_frame_numbers: [], interventions: [], review: null,
          },
          {
            flag_id: F_FACE, rule_id: 'face_absent', engine: 'pb', origin: 'live', post_call_status: 'none',
            participant_role: 'candidate', started_at: '2026-12-14T10:42:03.000Z', ended_at: '2026-12-14T10:42:15.120Z',
            offset_ms: 720_500, offset_estimated: true, phase: 'icebreaker', excluded: false, calibrating: true,
            measured: { duration_s: 12, absent_ratio: 0.96 }, thresholds: { absent_s: 5 }, evidence_frames: 2, evidence_frame_numbers: [1, 2],
            interventions: [{ outcome: 'spoken', spoken_at: '2026-12-14T10:42:05.000Z', neutral_answer_used: false, after_check: 'resolved', liveness_response: null }],
            review: { decision: 'no_concern', note: 'Watched it: looking at notes on the desk.', reviewer_label: 'You', at: '2026-12-14T11:05:00.000Z' },
          },
          {
            flag_id: F_HEAD, rule_id: 'head_turned_while_speaking', engine: 'pb', origin: 'live', post_call_status: 'none',
            participant_role: 'candidate', started_at: '2026-12-14T10:46:00.000Z', ended_at: '2026-12-14T10:46:30.000Z',
            offset_ms: Date.parse('2026-12-14T10:46:00.000Z') - VIDEO_START, offset_estimated: true,
            phase: 'transition', excluded: true, calibrating: true, measured: {}, thresholds: {}, evidence_frames: 0,
            evidence_frame_numbers: [], interventions: [], review: null,
          },
        ],
        integrity_turn_indexes: [41, 42, 43, 50, 51],
      }],
    });
    // The read is audited (fail-open), with counts only.
    const entry = audits.find((a) => a.event === 'resource.read');
    expect(entry?.metadata).toEqual({ resource: 'r1_integrity', round_id: ROUND, requested_by: OWNER, role: 'interviewer', attempts: 1, flags: 3 });
  });

  it('another reviewer\'s decision reads "Reviewer <4 hex>"; the latest decision wins', async () => {
    data.reviews.push({ id: 'r3', flagId: F_FACE, decision: 'unclear', note: '', reviewedBy: OTHER, createdAt: '2026-12-14T11:10:00.000Z' });
    const response = await request(app(admin)).get(READ);
    const face = response.body.attempts[0].flags.find((f: { flag_id: string }) => f.flag_id === F_FACE);
    expect(face.review).toEqual({ decision: 'unclear', note: '', reviewer_label: 'Reviewer c000', at: '2026-12-14T11:10:00.000Z' });
  });

  it('a rule made visible and not calibrating shows so; a rule hidden is left out (its turns still labelled)', async () => {
    data.rules = {
      eyes_away_while_speaking: { ...R1_INTEGRITY_DEFAULT_RULES.eyes_away_while_speaking, visible_to_reviewers: true, calibrating: false },
      face_absent: { ...R1_INTEGRITY_DEFAULT_RULES.face_absent, visible_to_reviewers: false },
    };
    const body = (await request(app(admin)).get(READ)).body;
    const ids = body.attempts[0].flags.map((f: { flag_id: string }) => f.flag_id);
    expect(ids).toEqual([F_JOIN, F_EYES, F_HEAD]);
    expect(body.attempts[0].flags[1]).toMatchObject({ rule_id: 'eyes_away_while_speaking', calibrating: false, excluded: false,
      interventions: [{ outcome: 'spoken', neutral_answer_used: true, after_check: null, liveness_response: null, spoken_at: '2026-12-14T10:44:05.000Z' }] });
    expect(body.attempts[0].integrity_turn_indexes).toEqual([41, 42, 43, 50, 51]);
  });

  it('ruling R16: pending and not_covered read none; confirmed and not_confirmed as stored', async () => {
    for (const [stored, shown, origin] of [['pending', 'none', 'live'], ['not_covered', 'none', 'live'], ['not_confirmed', 'not_confirmed', 'live'], ['confirmed', 'confirmed', 'both'], ['none', 'none', 'live']] as const) {
      data = seed();
      data.flags = [flagRow({ postCallStatus: stored })];
      const flag = (await request(app(admin)).get(READ)).body.attempts[0].flags[0];
      expect([flag.post_call_status, flag.origin], stored).toEqual([shown, origin]);
    }
  });

  it('contracts 1.6 R31: evidence_frame_numbers lists the stills the mask holds, ascending; evidence_frames is its length', async () => {
    const cases: ReadonlyArray<readonly [number, number[]]> = [
      [0, []], [1, [1]], [2, [2]], [3, [1, 2]], [4, [3]], [5, [1, 3]], [6, [2, 3]], [7, [1, 2, 3]],
    ];
    for (const [mask, numbers] of cases) {
      data = seed();
      data.flags = [flagRow({ evidenceMask: mask })];
      const flag = (await request(app(admin)).get(READ)).body.attempts[0].flags[0];
      expect([flag.evidence_frame_numbers, flag.evidence_frames], `mask ${mask}`).toEqual([numbers, numbers.length]);
    }
  });

  it('r1IntegrityEvidenceFrameNumbers: only bits 0 to 2 count; a bad mask holds none', () => {
    expect(r1IntegrityEvidenceFrameNumbers(8)).toEqual([]);
    expect(r1IntegrityEvidenceFrameNumbers(15)).toEqual([1, 2, 3]);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(r1IntegrityEvidenceFrameNumbers(bad)).toEqual([]);
  });

  it('a post-call flag of its own reads origin post_call', async () => {
    data.flags = [flagRow({ origin: 'post_call', postCallStatus: 'none' })];
    expect((await request(app(admin)).get(READ)).body.attempts[0].flags[0].origin).toBe('post_call');
  });

  it('offset: from the audio start when there is no ready video; estimated from the first timed turn without a stored start; null with nothing playable', async () => {
    data.meetVideos = [{ ...data.meetVideos[0]!, status: 'fetching' }];
    let flag = (await request(app(admin)).get(READ)).body.attempts[0].flags[1];
    expect([flag.offset_ms, flag.offset_estimated]).toEqual([Date.parse('2026-12-14T10:42:03.000Z') - REC_START, true]);
    data.meetVideos = [];
    data.recordings = [{ ...data.recordings[0]!, started_at_ms: null }];
    flag = (await request(app(admin)).get(READ)).body.attempts[0].flags[1];
    expect([flag.offset_ms, flag.offset_estimated]).toEqual([Date.parse('2026-12-14T10:42:03.000Z') - Date.parse('2026-12-14T10:30:05.000Z'), true]);
    data.recordings = [{ ...data.recordings[0]!, status: 'failed' }];
    flag = (await request(app(admin)).get(READ)).body.attempts[0].flags[1];
    expect([flag.offset_ms, flag.offset_estimated]).toEqual([null, false]);
    data.recordings = [];
    flag = (await request(app(admin)).get(READ)).body.attempts[0].flags[1];
    expect([flag.offset_ms, flag.offset_estimated]).toEqual([null, false]);
  });

  it('health is null when the watcher never reported and the API knows no bot or post-call pass of the attempt; the attempt is still shown for its flags', async () => {
    data.health = [];
    data.bots = [];
    const attempt = (await request(app(admin)).get(READ)).body.attempts[0];
    expect(attempt.health).toBeNull();
    expect(attempt.flags).toHaveLength(3);
  });

  it('never_connected: the API knows the attempt\'s bot (0175) but the watcher never reported: nothing watched, the API\'s pre-wake', async () => {
    data.health = [];
    data.flags = [];
    data.interventions = [];
    const body = (await request(app(admin)).get(READ)).body;
    expect(body.attempts).toEqual([{
      session_id: S1,
      health: {
        status: 'never_connected', call_s: 1440, live_watched_s: 0,
        post_call: 'pending', post_call_video_s: null, post_call_audio_s: null,
        face_enrol: null, voice_enrol: null, cam_src_height_p50: null, share_src_height_p50: null,
        stored_height: 720, prewake: 'failed', loop_lag_max_ms: null, task_failures: null,
      },
      flags: [],
      integrity_turn_indexes: [],
    }]);
    // A pre-wake still running reads none; the booking is found through the attempt it holds.
    data.bots = [{ bookingId: BOOKING, prewake: 'running', createdAt: '2026-12-13T09:00:00.000Z' }];
    expect((await request(app(admin)).get(READ)).body.attempts[0].health).toMatchObject({ status: 'never_connected', prewake: 'none' });
    // No booking holds the attempt and no bot: nothing to show.
    data.bookings = [];
    expect((await request(app(admin)).get(READ)).body.attempts).toEqual([]);
  });

  it('contracts 1.6 R30 / 1.7 R34: loop_lag_max_ms and task_failures are each the maximum across the epoch rows; null when never sent', async () => {
    const withFields = (i: number, fields: Record<string, number | null>) => {
      data.health[i] = { ...data.health[i]!, fields: { ...data.health[i]!.fields, ...fields } };
    };
    withFields(0, { loop_lag_max_ms: 850, task_failures: 1 });
    withFields(1, { loop_lag_max_ms: 120, task_failures: 2 });
    // R34: the watcher sends its process's running total, so the largest row is the total, never a sum.
    expect((await request(app(admin)).get(READ)).body.attempts[0].health).toMatchObject({ loop_lag_max_ms: 850, task_failures: 2 });
    withFields(1, { task_failures: 1 });
    expect((await request(app(admin)).get(READ)).body.attempts[0].health).toMatchObject({ task_failures: 1 });
    // Only one row sent them: that row's values; a row without them does not count as zero.
    withFields(1, { loop_lag_max_ms: null, task_failures: null });
    expect((await request(app(admin)).get(READ)).body.attempts[0].health).toMatchObject({ loop_lag_max_ms: 850, task_failures: 1 });
    // A zero is a value, not "never sent".
    withFields(0, { loop_lag_max_ms: 0, task_failures: 0 });
    expect((await request(app(admin)).get(READ)).body.attempts[0].health).toMatchObject({ loop_lag_max_ms: 0, task_failures: 0 });
    withFields(0, { loop_lag_max_ms: null, task_failures: null });
    expect((await request(app(admin)).get(READ)).body.attempts[0].health).toMatchObject({ loop_lag_max_ms: null, task_failures: null });
  });

  it('never_connected also when only a post-call pass ran (the booking from its job): verified with its covered seconds', async () => {
    data.health = [];
    data.flags = [];
    data.interventions = [];
    data.bookings = [];
    data.postCallJobs = [postCallJob({ status: 'done', coverageVideoS: 1440, coverageAudioS: 1438 })];
    const health = (await request(app(admin)).get(READ)).body.attempts[0].health;
    expect(health).toMatchObject({ status: 'never_connected', post_call: 'verified', post_call_video_s: 1440, post_call_audio_s: 1438, prewake: 'failed' });
  });

  it('pre-wake: the watcher\'s report when the API has no result; none when neither said', async () => {
    data.bots = [{ bookingId: BOOKING, prewake: 'running', createdAt: '2026-12-13T09:00:00.000Z' }];
    expect((await request(app(admin)).get(READ)).body.attempts[0].health.prewake).toBe('ok');
    data.health = data.health.map((row) => ({ ...row, fields: { ...row.fields, prewake: null } }));
    data.bots = [];
    expect((await request(app(admin)).get(READ)).body.attempts[0].health.prewake).toBe('none');
  });

  it('the post-call pass switched off reads off', async () => {
    const body = (await request(app(admin, { ...ON, R1_MEET_INTEGRITY_POSTCALL: 'off' })).get(READ)).body;
    expect(body.attempts[0].health.post_call).toBe('off');
  });

  it('post_call from the job registry (0174): verified with seconds, pending, failed', async () => {
    const postCall = async (jobs: R1IntegrityStaffPostCallJob[], env: NodeJS.ProcessEnv = ON) => {
      data.postCallJobs = jobs;
      const health = (await request(app(admin, env)).get(READ)).body.attempts[0].health;
      return [health.post_call, health.post_call_video_s, health.post_call_audio_s];
    };
    expect(await postCall([postCallJob({ attempt: 1, status: 'failed' }), postCallJob({ attempt: 2, status: 'done', coverageVideoS: 1400, coverageAudioS: 1440 })]))
      .toEqual(['verified', 1400, 1440]);
    expect(await postCall([postCallJob({ status: 'running' })])).toEqual(['pending', null, null]);
    // A failed try with tries left: a retry follows.
    expect(await postCall([postCallJob({ attempt: 1, status: 'failed' })])).toEqual(['pending', null, null]);
    // Every try used, or the pass switched off since: failed.
    expect(await postCall([1, 2, 3].map((attempt) => postCallJob({ attempt, status: 'failed' })))).toEqual(['failed', null, null]);
    expect(await postCall([postCallJob({ attempt: 1, status: 'failed' })], { ...ON, R1_MEET_INTEGRITY_POSTCALL: 'off' })).toEqual(['failed', null, null]);
    // A done pass stays verified with the pass switched off since.
    expect(await postCall([postCallJob({ status: 'done', coverageVideoS: 10, coverageAudioS: 20 })], { ...ON, R1_MEET_INTEGRITY_POSTCALL: 'off' }))
      .toEqual(['verified', 10, 20]);
    // Another attempt's job is not this attempt's.
    expect(await postCall([postCallJob({ sessionId: S2, status: 'done' })])).toEqual(['pending', null, null]);
  });

  it('offset (design 1.7): the measured start when the done pass is sure (good), else the nominal start with the "≈" mark', async () => {
    const face = async () => {
      const flag = (await request(app(admin)).get(READ)).body.attempts[0].flags.find((f: { flag_id: string }) => f.flag_id === F_FACE);
      return [flag.offset_ms, flag.offset_estimated];
    };
    const AT = Date.parse('2026-12-14T10:42:03.000Z');
    // A ready Meet video the pass ran on: the file's measured offset.
    data.postCallJobs = [postCallJob({ status: 'done', source: 'file', offsetFileMs: 1500, offsetFileConfidence: 'good', offsetAudioMs: -400, offsetAudioConfidence: 'good' })];
    expect(await face()).toEqual([AT - (VIDEO_START + 1500), false]);
    // Low confidence: nominal, estimated.
    data.postCallJobs = [postCallJob({ status: 'done', source: 'file', offsetFileMs: 1500, offsetFileConfidence: 'low' })];
    expect(await face()).toEqual([AT - VIDEO_START, true]);
    // The pass ran on the candidate's own inputs, not the stored file: the file's start is not measured.
    data.postCallJobs = [postCallJob({ status: 'done', source: 'candidate_inputs', offsetFileMs: 1500, offsetFileConfidence: 'good' })];
    expect(await face()).toEqual([AT - VIDEO_START, true]);
    // The worker's audio plays (no ready video): the audio's measured offset.
    data.meetVideos = [];
    data.postCallJobs = [postCallJob({ status: 'done', source: 'audio_only', offsetAudioMs: -400, offsetAudioConfidence: 'good' })];
    expect(await face()).toEqual([AT - (REC_START - 400), false]);
    // A running or failed pass measures nothing.
    data.postCallJobs = [postCallJob({ status: 'running' })];
    expect(await face()).toEqual([AT - REC_START, true]);
  });

  it('an attempt whose consent was withdrawn is left out whole; a round with no integrity data has attempts []', async () => {
    data.cutoff = Date.parse('2026-12-14T11:00:00.000Z');
    expect((await request(app(admin)).get(READ)).body).toEqual({ round_id: ROUND, can_review: true, attempts: [] });
    data = seed();
    data.flags = [];
    data.interventions = [];
    data.health = [];
    data.bots = [];
    expect((await request(app(admin)).get(READ)).body).toEqual({ round_id: ROUND, can_review: true, attempts: [] });
  });

  it('the switch off (review 552 S2): 404 on all three routes before anything is read or written, no audit row', async () => {
    for (const env of [{}, { R1_MEET_INTEGRITY: 'off' }, { R1_MEET_INTEGRITY: 'bogus' }]) {
      for (const who of [admin, owner, other, viewer]) {
        reads = [];
        audits = [];
        const label = `${JSON.stringify(env)} ${who.appRole}`;
        const read = await request(app(who, env)).get(READ);
        expect([read.status, read.body], label).toEqual([404, { error: 'not_found' }]);
        expect((await request(app(who, env)).get(frame(F_FACE, 1))).status, label).toBe(404);
        if (who.appRole !== 'viewer') {
          expect((await request(app(who, env)).post(review()).send({ decision: 'concern', note: '' })).status, label).toBe(404);
        }
        expect(reads, label).toEqual([]);
        expect(audits, label).toEqual([]);
        expect(presigned, label).toEqual([]);
      }
    }
  });

  it('a read failure is 503 service_unavailable, never a partial answer', async () => {
    data.fail = true;
    const response = await request(app(admin)).get(READ);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'service_unavailable' });
  });
});

describe('9.1 who may read', () => {
  it('every staff role any round; can_review for admin and interviewer, not for a viewer', async () => {
    expect((await request(app(admin)).get(READ)).body.can_review).toBe(true);
    expect((await request(app(viewer)).get(READ)).body.can_review).toBe(false);
    expect((await request(app(owner)).get(READ)).body.can_review).toBe(true);
  });
  it('an interviewer who does not own the candidate reads the round as an admin does, and may review (M056)', async () => {
    const response = await request(app(other)).get(READ);
    expect(response.status).toBe(200);
    expect(response.body.can_review).toBe(true);
    expect(response.body).toEqual((await request(app(admin)).get(READ)).body);
    expect(audits.map((a) => a.event)).not.toContain('rbac.access_denied');
  });
  it('an inactive interviewer gets 404 (the denial audited), and reads no integrity row', async () => {
    const response = await request(app({ ...owner, active: false })).get(READ);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'not_found' });
    expect(reads.filter((r) => r !== 'round' && r !== 'candidateOwner')).toEqual([]);
    expect(audits.map((a) => a.event)).toEqual(['rbac.access_denied']);
  });
  it('an inactive user, an unknown round: 404; a malformed id: 400', async () => {
    expect((await request(app({ ...admin, active: false })).get(READ)).status).toBe(404);
    data.round = null;
    expect((await request(app(admin)).get(READ)).status).toBe(404);
    expect((await request(app(admin)).get('/api/interview-rounds/not-a-uuid/integrity')).status).toBe(400);
  });
  it('a shared viewer gets nothing: no route of the three is on the allow-list, the gate answers 403 before any read', async () => {
    for (const path of [READ, frame(), review()]) expect(isSharedViewerRoute('GET', path), path).toBe(false);
    const shared = { id: VIEWER, appRole: 'viewer' as const, shared: true };
    for (const path of [READ, frame()]) {
      const response = await request(app(shared)).get(path);
      expect(response.status, path).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain('flag');
    }
    expect((await request(app(shared)).post(review()).send({ decision: 'concern', note: '' })).status).toBe(403);
    expect(reads).toEqual([]);
  });
});

describe('9.2 the evidence still', () => {
  it('a signed GET of the still the watcher uploaded, 300 s, image/jpeg, audited without the URL or the key', async () => {
    const response = await request(app(viewer)).get(frame(F_FACE, 2));
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ url: expect.stringMatching(/^https:\/\//), expires_in: 300 });
    expect(presigned).toEqual([{ key: `${PREFIX}integrity/${F_FACE}-2.jpg`, ttl: 300, options: { contentType: 'image/jpeg' } }]);
    const entry = audits.find((a) => a.event === 'recording.download');
    expect(entry?.metadata).toEqual({ resource: 'r1_integrity_still', round_id: ROUND, session_id: S1, flag_id: F_FACE, n: 2, ttl_sec: 300, requested_by: VIEWER, role: 'viewer' });
    expect(JSON.stringify(audits)).not.toContain('r2.example');
    expect(JSON.stringify(audits)).not.toContain(PREFIX);
    expect(JSON.stringify(audits)).not.toContain('.jpg');
  });
  it('404: a still not uploaded, n outside 1..3, a hidden rule, another round\'s flag, an erased or erase-requested recording, the switch off, withdrawn consent', async () => {
    expect((await request(app(admin)).get(frame(F_FACE, 3))).status).toBe(404);
    for (const n of [0, 4, 'x', '1.0']) expect((await request(app(admin)).get(frame(F_FACE, n))).status, String(n)).toBe(404);
    expect((await request(app(admin)).get(frame(F_EYES, 1))).status).toBe(404);
    data.flags = [flagRow({ roundId: '10000000-0000-4000-8000-abcdef000009' })];
    expect((await request(app(admin)).get(frame(F_FACE, 1))).status).toBe(404);
    data = seed();
    data.recording = { ...data.recording!, deleteRequested: true };
    expect((await request(app(admin)).get(frame(F_FACE, 1))).status).toBe(404);
    data.recording = { ...data.recording!, deleteRequested: false, status: 'deleted' };
    expect((await request(app(admin)).get(frame(F_FACE, 1))).status).toBe(404);
    data = seed();
    expect((await request(app(admin, {})).get(frame(F_FACE, 1))).status).toBe(404);
    data.cutoff = Date.parse('2026-12-14T11:00:00.000Z');
    expect((await request(app(admin)).get(frame(F_FACE, 1))).status).toBe(404);
    expect((await request(app(other)).get(frame(F_FACE, 1))).status).toBe(404);
    expect(presigned).toEqual([]);
  });
  it('a recording store not configured or not this attempt\'s: 503 storage_unavailable, never a URL', async () => {
    expect((await request(app(admin, ON, { enabled: false } as unknown as R1RecordingConfig)).get(frame())).body).toEqual({ error: 'storage_unavailable' });
    data.recording = { ...data.recording!, bucket: 'other-bucket' };
    expect((await request(app(admin)).get(frame())).status).toBe(503);
    expect(presigned).toEqual([]);
  });
});

describe('9.3 the decision', () => {
  it('the owning interviewer decides: append-only, the answer as 9.1 shows it, audited without the note; the latest wins', async () => {
    const response = await request(app(owner)).post(review()).send({ decision: 'concern', note: 'Second face at 12:05.' });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ review: { decision: 'concern', note: 'Second face at 12:05.', reviewer_label: 'You', at: new Date(NOW + 2000).toISOString() } });
    expect(data.reviews).toHaveLength(3);
    const entry = audits.find((a) => a.event === 'resource.create');
    expect(entry?.metadata).toEqual({ resource: 'r1_integrity_review', round_id: ROUND, session_id: S1, flag_id: F_FACE, decision: 'concern' });
    expect(JSON.stringify(audits)).not.toContain('Second face');
    await request(app(admin)).post(review()).send({ decision: 'unclear' });
    expect(data.reviews).toHaveLength(4);
    const shown = (await request(app(owner)).get(READ)).body.attempts[0].flags.find((f: { flag_id: string }) => f.flag_id === F_FACE).review;
    expect(shown).toEqual({ decision: 'unclear', note: '', reviewer_label: 'Reviewer a000', at: new Date(NOW + 3000).toISOString() });
  });
  it('a viewer is refused before the route; an interviewer who does not own the candidate decides (M056)', async () => {
    expect((await request(app(viewer)).post(review()).send({ decision: 'concern', note: '' })).status).toBe(403);
    expect(data.reviews).toHaveLength(2);
    expect((await request(app(other)).post(review()).send({ decision: 'concern', note: '' })).status).toBe(200);
    expect(data.reviews).toHaveLength(3);
  });
  it.each([
    [{ decision: 'guilty', note: '' }, 'decision'],
    [{ note: 'x' }, 'decision'],
    [{ decision: 'concern', note: 'x'.repeat(1001) }, 'note'],
    [{ decision: 'concern', note: 7 }, 'note'],
    [{ decision: 'concern', note: 'a\u0000b' }, 'note'],
    [{ decision: 'concern', note: '', score: 3 }, 'body'],
    [[], 'decision'],
  ])('a bad body %j is 400 invalid_request with the field, nothing written', async (body, field) => {
    const response = await request(app(admin)).post(review()).send(body as object);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'invalid_request', field });
    expect(data.reviews).toHaveLength(2);
  });
  it('1000 characters (astral ones counted once) is accepted', async () => {
    const note = '\u{1F600}'.repeat(1000);
    expect((await request(app(admin)).post(review()).send({ decision: 'concern', note })).status).toBe(200);
  });
  it('404: a hidden rule, the switch off, an erased attempt; 503 on a failure', async () => {
    expect((await request(app(admin)).post(review(F_EYES)).send({ decision: 'concern', note: '' })).status).toBe(404);
    expect((await request(app(admin, {})).post(review()).send({ decision: 'concern', note: '' })).status).toBe(404);
    data.erased = true;
    expect((await request(app(admin)).post(review()).send({ decision: 'concern', note: '' })).status).toBe(404);
    data.erased = false;
    data.fail = true;
    expect((await request(app(admin)).post(review()).send({ decision: 'concern', note: '' })).status).toBe(503);
  });
});

describe('the pure helpers', () => {
  it('the phase at a moment is the last timed turn at or before it', () => {
    const turns = data.turns[S1]!;
    expect(r1IntegrityPhaseAt(turns, Date.parse('2026-12-14T10:30:00.000Z'))).toBeNull();
    expect(r1IntegrityPhaseAt(turns, Date.parse('2026-12-14T10:45:30.000Z'))).toBe('transition');
    expect(r1IntegrityPhaseAt(turns, Date.parse('2026-12-14T10:46:59.000Z'))).toBe('transition');
    expect(r1IntegrityPhaseAt(turns, Date.parse('2026-12-14T11:00:00.000Z'))).toBe('roleplay');
  });
  it('the offset never goes negative', () => {
    expect(r1IntegrityOffset(1000, { state: 'ready', started_at_ms: 5000 }, null)).toEqual({ offset_ms: 0, offset_estimated: true });
    expect(r1IntegrityOffset(1000, { state: 'ready', started_at_ms: 5000 }, null, 4000)).toEqual({ offset_ms: 0, offset_estimated: false });
    expect(r1IntegrityOffset(Number.NaN, { state: 'ready', started_at_ms: 5000 }, null)).toEqual({ offset_ms: null, offset_estimated: false });
    expect(r1IntegrityOffset(9000, { state: 'failed', started_at_ms: 5000 }, null, 4000)).toEqual({ offset_ms: null, offset_estimated: false });
  });
  it('the measured start: only from a good measurement of the recording that plays', () => {
    const done = postCallJob({ status: 'done', source: 'file', offsetFileMs: 100, offsetFileConfidence: 'good', offsetAudioMs: -50, offsetAudioConfidence: 'good' });
    expect(r1IntegrityMeasuredStart(done, { video: true, videoStartMs: 1000, audioStartMs: null })).toBe(1100);
    expect(r1IntegrityMeasuredStart(done, { video: true, videoStartMs: null, audioStartMs: 500 })).toBeNull();
    expect(r1IntegrityMeasuredStart(done, { video: false, videoStartMs: null, audioStartMs: 500 })).toBe(450);
    expect(r1IntegrityMeasuredStart({ ...done, offsetAudioConfidence: 'none' }, { video: false, videoStartMs: null, audioStartMs: 500 })).toBeNull();
    expect(r1IntegrityMeasuredStart(null, { video: true, videoStartMs: 1000, audioStartMs: null })).toBeNull();
  });
  it('the post-call facts: no try reads pending (on) or off; the staff read\'s try limit is the lane\'s', () => {
    expect(R1_INTEGRITY_STAFF_POSTCALL_MAX_TRIES).toBe(R1_POSTCALL_MAX_TRIES);
    expect(r1IntegrityPostCallFacts({}, []).state).toBe('pending');
    expect(r1IntegrityPostCallFacts({ R1_MEET_INTEGRITY_POSTCALL: 'off' }).state).toBe('off');
  });
  it('health: one epoch, a call not ended (call_s null, watched uncapped)', () => {
    const health = r1IntegrityHealthOf({
      rows: [data.health[0]!], session: { startedAt: '2026-12-14T10:30:00.000Z', endedAt: null },
      postCall: { state: 'off', videoS: null, audioS: null }, storedHeight: null, prewake: null,
    });
    expect(health).toMatchObject({ status: 'lost', call_s: null, live_watched_s: 600, prewake: 'ok', stored_height: null, voice_enrol: 'insufficient' });
  });
});
