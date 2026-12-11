/**
 * The Supabase side of the staff integrity routes (M044 S03; staff.ts `R1IntegrityStaffStore`). Every
 * read names its columns and is keyed by the round, a session, a flag or a booking; lists page past
 * PostgREST's row cap up to a bound far beyond a real round (contracts ruling R7: at most 50 episodes per
 * rule per call). Any failure throws `R1IntegrityStoreError` with a closed code, never a message.
 */
import type { supabase } from '../../../supabase.js';
import { withdrawalCutoffs } from '../../recording/erase.js';
import { RECORDINGS_TABLE } from '../../recording/service.js';
import { SUMMARY_COLUMNS } from '../../recording/summary.js';
import { R1IntegrityStoreError, R1_INTEGRITY_DB_ERROR } from './store.js';
import type {
  R1IntegrityStaffFlagRow,
  R1IntegrityStaffHealthRow,
  R1IntegrityStaffInterventionRow,
  R1IntegrityStaffPostCallJob,
  R1IntegrityStaffRecordingSummaryRow,
  R1IntegrityStaffReviewRow,
  R1IntegrityStaffStore,
} from './staff.js';

type Db = typeof supabase;
type Row = Record<string, unknown>;

const PAGE = 1000;
const MAX_PAGES = 5;
const FLAG_COLUMNS =
  'id, session_id, round_id, origin, detection_id, rule_id, engine, participant_role, started_at, ended_at, '
  + 'measured, thresholds, post_call_detection_id, post_call_status, evidence_mask, evidence_frames';
const HEALTH_FIELDS = [
  'connects', 'frames_decoded', 'frames_analysed', 'frames_skipped', 'decode_errors', 'max_gap_s', 'lag_p95_ms',
  'speech_s', 'candidate_ambiguous_s', 'face_enrol', 'voice_enrol', 'cam_src_height_p10', 'cam_src_height_p50',
  'cam_src_height_max', 'share_src_height_p50', 'share_src_height_max', 'cam_share_ge_720_pct', 'pool_busy_pct_max',
  'prewake', 'first_live_frame_abs_ms', 'busy_ms',
  // Contracts 1.6 R30 (0176).
  'loop_lag_max_ms', 'task_failures',
] as const;

function fail(): never {
  throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
}

async function rows(query: PromiseLike<unknown>): Promise<Row[]> {
  let answer: unknown;
  try {
    answer = await query;
  } catch {
    fail();
  }
  const { data, error } = (answer ?? {}) as { data?: unknown; error?: unknown };
  if (error !== null && error !== undefined) fail();
  if (data === null || data === undefined) return [];
  if (!Array.isArray(data)) fail();
  return data as Row[];
}

/** Every page of a list, up to the bound (a list longer than that is a failure, never a cut list). */
async function allPages(page: (from: number, to: number) => PromiseLike<unknown>): Promise<Row[]> {
  const out: Row[] = [];
  for (let n = 0; n < MAX_PAGES; n += 1) {
    const batch = await rows(page(n * PAGE, n * PAGE + PAGE - 1));
    out.push(...batch);
    if (batch.length < PAGE) return out;
  }
  fail();
}

const text = (value: unknown): string => (typeof value === 'string' ? value : fail());
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : text(value));
const intOrNull = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^\d{1,15}$/.test(value)) return Number(value);
  return null;
};
/** A signed whole number (a measured offset may be negative). */
const signedIntOrNull = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d{1,15}$/.test(value)) return Number(value);
  return null;
};
const POST_CALL_JOB_COLUMNS =
  'session_id, booking_id, attempt, status, coverage_video_s, coverage_audio_s, offset_file_ms, offset_file_confidence, '
  + 'offset_audio_ms, offset_audio_confidence, source';

function flagOf(row: Row): R1IntegrityStaffFlagRow {
  return Object.freeze({
    id: text(row.id),
    sessionId: text(row.session_id),
    roundId: text(row.round_id),
    origin: text(row.origin),
    detectionId: text(row.detection_id),
    ruleId: text(row.rule_id),
    engine: text(row.engine),
    participantRole: text(row.participant_role),
    startedAt: text(row.started_at),
    endedAt: textOrNull(row.ended_at),
    measured: row.measured,
    thresholds: row.thresholds,
    postCallDetectionId: textOrNull(row.post_call_detection_id),
    postCallStatus: text(row.post_call_status),
    evidenceMask: intOrNull(row.evidence_mask) ?? 0,
    evidenceFrames: intOrNull(row.evidence_frames) ?? 0,
  });
}

export function createR1IntegrityStaffStore(db: Db): R1IntegrityStaffStore {
  const store: R1IntegrityStaffStore = {
    async round(roundId) {
      const found = await rows(db.from('interview_rounds').select('id, candidate_id').eq('id', roundId).limit(1));
      return found.length === 0 ? null : { id: text(found[0]!.id), candidateId: text(found[0]!.candidate_id) };
    },

    async candidateOwner(candidateId) {
      const found = await rows(db.from('candidates').select('id, owner_id').eq('id', candidateId).limit(1));
      return found.length === 0 ? null : { ownerId: textOrNull(found[0]!.owner_id) };
    },

    async attempts(roundId) {
      const found = await rows(
        db.from('interview_round_attempts').select('session_id, attempt_number, created_at').eq('round_id', roundId)
          .order('attempt_number', { ascending: true }).order('created_at', { ascending: true }).limit(200),
      );
      return found.map((row) => ({ sessionId: text(row.session_id), createdAt: text(row.created_at) }));
    },

    async sessions(roundId) {
      const found = await rows(db.from('call_sessions').select('id, started_at, ended_at').eq('interview_round_id', roundId).limit(200));
      return found.map((row) => ({ id: text(row.id), startedAt: textOrNull(row.started_at), endedAt: textOrNull(row.ended_at) }));
    },

    async recordings(roundId) {
      const found = await rows(db.from(RECORDINGS_TABLE).select(SUMMARY_COLUMNS).eq('round_id', roundId).limit(200));
      return found as unknown as R1IntegrityStaffRecordingSummaryRow[];
    },

    async meetVideos(roundId) {
      const found = await rows(
        db.from('interview_round_meet_videos').select('session_id, status, recording_started_at, duration_ms, height')
          .eq('round_id', roundId).limit(200),
      );
      return found.map((row) => ({
        sessionId: text(row.session_id),
        status: text(row.status),
        recordingStartedAt: textOrNull(row.recording_started_at),
        durationMs: intOrNull(row.duration_ms),
        height: intOrNull(row.height),
      }));
    },

    async withdrawalCutoff(roundId) {
      try {
        return (await withdrawalCutoffs(db as never, [roundId])).get(roundId);
      } catch {
        return fail();
      }
    },

    async flags(roundId) {
      const found = await allPages((from, to) =>
        db.from('r1_integrity_flags').select(FLAG_COLUMNS).eq('round_id', roundId)
          .order('started_at', { ascending: true }).order('id', { ascending: true }).range(from, to));
      return found.map(flagOf);
    },

    async interventions(roundId) {
      const found = await allPages((from, to) =>
        db.from('r1_integrity_interventions')
          .select('session_id, flag_id, outcome, line_turn_index, reply_turn_indexes, spoken_at, neutral_answer_used, after_check, liveness_response')
          .eq('round_id', roundId).order('id', { ascending: true }).range(from, to));
      return found.map((row): R1IntegrityStaffInterventionRow => ({
        sessionId: text(row.session_id),
        flagId: text(row.flag_id),
        outcome: textOrNull(row.outcome),
        lineTurnIndex: intOrNull(row.line_turn_index),
        replyTurnIndexes: Array.isArray(row.reply_turn_indexes)
          ? (row.reply_turn_indexes as unknown[]).map(intOrNull).filter((value): value is number => value !== null)
          : null,
        spokenAt: textOrNull(row.spoken_at),
        neutralAnswerUsed: typeof row.neutral_answer_used === 'boolean' ? row.neutral_answer_used : null,
        afterCheck: textOrNull(row.after_check),
        livenessResponse: textOrNull(row.liveness_response),
      }));
    },

    async reviews(roundId) {
      const found = await allPages((from, to) =>
        db.from('r1_integrity_reviews').select('id, flag_id, decision, note, reviewed_by, created_at').eq('round_id', roundId)
          .order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to));
      return found.map((row): R1IntegrityStaffReviewRow => ({
        id: text(row.id),
        flagId: text(row.flag_id),
        decision: text(row.decision) as R1IntegrityStaffReviewRow['decision'],
        note: typeof row.note === 'string' ? row.note : '',
        reviewedBy: text(row.reviewed_by),
        createdAt: text(row.created_at),
      }));
    },

    async health(sessionIds) {
      if (sessionIds.length === 0) return [];
      const found = await rows(
        db.from('r1_integrity_health')
          .select(`booking_id, epoch, session_id, status, first_at, updated_at, ${HEALTH_FIELDS.join(', ')}`)
          .in('session_id', [...sessionIds]).order('updated_at', { ascending: true }).limit(500),
      );
      return found.map((row): R1IntegrityStaffHealthRow => {
        const fields: Record<string, number | string | null> = {};
        for (const name of HEALTH_FIELDS) {
          const value = row[name];
          fields[name] = typeof value === 'string' && !/^\d{1,15}$/.test(value) ? value : intOrNull(value);
        }
        return {
          bookingId: textOrNull(row.booking_id),
          epoch: intOrNull(row.epoch) ?? fail(),
          sessionId: text(row.session_id),
          status: text(row.status),
          fields,
          firstAt: text(row.first_at),
          updatedAt: text(row.updated_at),
        };
      });
    },

    async bots(bookingIds) {
      if (bookingIds.length === 0) return [];
      const found = await rows(
        db.from('r1_integrity_bots').select('booking_id, prewake, created_at').in('booking_id', [...bookingIds])
          .order('created_at', { ascending: false }).limit(200),
      );
      return found.map((row) => ({ bookingId: text(row.booking_id), prewake: text(row.prewake), createdAt: text(row.created_at) }));
    },

    async bookings(roundId) {
      const found = await rows(db.from('r1_meet_bookings').select('id, session_id').eq('round_id', roundId).limit(200));
      return found.map((row) => ({ id: text(row.id), sessionId: textOrNull(row.session_id) }));
    },

    async postCallJobs(sessionIds) {
      if (sessionIds.length === 0) return [];
      // At most 3 tries per attempt (recording-lane.ts), a few attempts per round.
      const found = await rows(
        db.from('r1_integrity_jobs').select(POST_CALL_JOB_COLUMNS).eq('kind', 'post_call').in('session_id', [...sessionIds])
          .order('attempt', { ascending: true }).limit(200),
      );
      return found.map((row): R1IntegrityStaffPostCallJob => ({
        sessionId: text(row.session_id),
        bookingId: textOrNull(row.booking_id),
        attempt: intOrNull(row.attempt) ?? fail(),
        status: text(row.status),
        coverageVideoS: intOrNull(row.coverage_video_s),
        coverageAudioS: intOrNull(row.coverage_audio_s),
        offsetFileMs: signedIntOrNull(row.offset_file_ms),
        offsetFileConfidence: textOrNull(row.offset_file_confidence),
        offsetAudioMs: signedIntOrNull(row.offset_audio_ms),
        offsetAudioConfidence: textOrNull(row.offset_audio_confidence),
        source: textOrNull(row.source),
      }));
    },

    async turns(sessionId) {
      const found = await allPages((from, to) =>
        db.from('transcript_turns').select('turn_index, turn_started_at_ms, phase').eq('session_id', sessionId)
          .order('turn_index', { ascending: true }).range(from, to));
      return found.map((row) => ({
        turnIndex: intOrNull(row.turn_index) ?? fail(),
        startedAtMs: intOrNull(row.turn_started_at_ms),
        phase: textOrNull(row.phase),
      }));
    },

    async storedRules() {
      const found = await rows(db.from('r1_settings').select('integrity_rules').eq('singleton', true).limit(1));
      if (found.length === 0) fail();
      return found[0]!.integrity_rules ?? null;
    },

    async flag(flagId) {
      const found = await rows(db.from('r1_integrity_flags').select(FLAG_COLUMNS).eq('id', flagId).limit(1));
      return found.length === 0 ? null : flagOf(found[0]!);
    },

    async recording(sessionId) {
      const found = await rows(
        db.from(RECORDINGS_TABLE).select('status, delete_requested_at, bucket, prefix').eq('session_id', sessionId).limit(1),
      );
      if (found.length === 0) return null;
      const row = found[0]!;
      return {
        status: text(row.status),
        deleteRequested: row.delete_requested_at !== null && row.delete_requested_at !== undefined,
        bucket: text(row.bucket),
        prefix: text(row.prefix),
      };
    },

    async insertReview(input) {
      let answer: unknown;
      try {
        answer = await db.from('r1_integrity_reviews').insert({
          flag_id: input.flagId,
          session_id: input.sessionId,
          round_id: input.roundId,
          decision: input.decision,
          note: input.note,
          reviewed_by: input.reviewedBy,
        }).select('created_at');
      } catch {
        fail();
      }
      const { data, error } = (answer ?? {}) as { data?: unknown; error?: { message?: unknown } | null };
      if (error) {
        if (typeof error.message === 'string' && error.message.includes('r1_integrity_erased')) return 'erased';
        fail();
      }
      if (!Array.isArray(data) || data.length !== 1) fail();
      return { createdAt: text((data[0] as Row).created_at) };
    },
  };
  return Object.freeze(store);
}
