/**
 * The integrity JOB data port (M044 A4, migration 0174; ruling R15): the watcher jobs the API starts
 * (`r1_integrity_jobs`), the reads the candidate recording lane needs (the booking's video source, the
 * sticky candidate map, the attempt's recording row, the rule settings), and the post-call
 * reconciliation writes on 0173's flags (the link once, the status forward), behind one interface so
 * the lane and the route are tested with an in-memory fake and the SQL itself is proven on real
 * Postgres (app/supabase/tests/r1_integrity_jobs_assert.sql).
 *
 * The database enforces the invariants (registered running only, one running job per attempt and
 * kind, status forward once, results set once, the erase refusal); this port maps the closed refusals
 * (`r1_integrity_erased`, a unique clash) to answers. Any other failure throws `R1IntegrityStoreError`
 * with the closed code `r1_integrity_db_error`: never a message, a value or an id.
 */
import type { supabase } from '../../../supabase.js';
import type { R1IntegrityRuleId } from './rules.js';
import { R1_INTEGRITY_DB_ERROR, R1IntegrityStoreError, type R1IntegrityCandidateRow } from './store.js';

type Db = typeof supabase;

export type R1IntegrityJobKind = 'post_call' | 'compose';
export type R1IntegrityJobStatus = 'running' | 'done' | 'failed';

export interface R1IntegrityJob {
  readonly id: string;
  readonly kind: R1IntegrityJobKind;
  readonly bookingId: string | null;
  readonly sessionId: string;
  readonly roundId: string;
  readonly attempt: number;
  readonly status: R1IntegrityJobStatus;
  readonly machineId: string | null;
  readonly polls: number;
  readonly error: string | null;
  readonly withVideo: boolean;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly updatedAt: string;
}

export interface R1IntegrityNewJob {
  readonly id: string;
  readonly kind: R1IntegrityJobKind;
  readonly bookingId: string | null;
  readonly sessionId: string;
  readonly roundId: string;
  readonly attempt: number;
  readonly machineId: string | null;
  readonly withVideo: boolean;
  readonly startedAt: string;
}

/** What a finished job keeps (each set once; post-call results only on a post-call job). */
export interface R1IntegrityJobFinish {
  readonly status: 'done' | 'failed';
  readonly error: string | null;
  readonly coverageVideoS?: number;
  readonly coverageAudioS?: number;
  readonly eyesSmallFrames?: number;
  readonly offsetFileMs?: number;
  readonly offsetFileConfidence?: 'good' | 'low' | 'none';
  /** Contracts 1.5 R20. */
  readonly offsetAudioMs?: number;
  readonly offsetAudioConfidence?: 'good' | 'low' | 'none';
  readonly source?: 'file' | 'candidate_inputs' | 'audio_only';
  readonly content?: 'composite_source' | 'composite_360';
}

/** The booking facts the lane reads (never the ticket, never the candidate). */
export interface R1IntegrityLaneBooking {
  readonly id: string;
  readonly status: string;
  readonly recallBotId: string | null;
  readonly staffTrial: boolean;
  readonly videoSource: 'speaker' | 'candidate' | null;
}

/** The attempt's worker recording row, as the lane needs it (the stereo OGG and its clock). */
export interface R1IntegrityLaneRecording {
  readonly status: string;
  readonly deleteRequested: boolean;
  readonly bucket: string;
  readonly prefix: string;
  readonly audioKey: string | null;
  readonly audioEtag: string | null;
  readonly startedAtMs: number | null;
}

/** A flag as the post-call reconciliation reads it. */
export interface R1IntegrityReconcileFlag {
  readonly id: string;
  readonly flag8: string;
  readonly origin: 'live' | 'post_call';
  readonly detectionId: string;
  readonly ruleId: R1IntegrityRuleId;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly postCallDetectionId: string | null;
  readonly postCallStatus: 'none' | 'pending' | 'confirmed' | 'not_confirmed' | 'not_covered';
}

export interface R1IntegrityJobsStore {
  booking(bookingId: string): Promise<R1IntegrityLaneBooking | null>;
  /** 0173: the latest row per participant of the booking's bot (contracts 3.2). */
  candidateMap(bookingId: string, recallBotId: string): Promise<readonly R1IntegrityCandidateRow[]>;
  recording(sessionId: string): Promise<R1IntegrityLaneRecording | null>;
  /** `r1_settings.integrity_rules` as stored (null = the code defaults). */
  storedRules(): Promise<unknown>;

  /** Register a running job: `erased` for an erased attempt, `conflict` when a running job of the kind exists. */
  register(job: R1IntegrityNewJob): Promise<'ok' | 'erased' | 'conflict'>;
  get(jobId: string): Promise<R1IntegrityJob | null>;
  /** Every try of one kind of one attempt, oldest first. */
  jobs(sessionId: string, kind: R1IntegrityJobKind): Promise<readonly R1IntegrityJob[]>;
  /** Count status polls (never lowers the count). */
  setPolls(jobId: string, polls: number, nowIso: string): Promise<void>;
  /** Finish a RUNNING job once; false when it was not running any more. */
  finish(jobId: string, finish: R1IntegrityJobFinish, nowIso: string): Promise<boolean>;
  /** The attempts of running jobs untouched since `before` (the lane's sweep), oldest first. */
  staleRunning(before: string, limit: number): Promise<readonly string[]>;
  /** Composing Meet video rows untouched since `before` (the lane's sweep), oldest first. */
  staleComposing(before: string, limit: number): Promise<readonly string[]>;

  /** Every flag of one attempt (at most 1000, oldest first). */
  sessionFlags(sessionId: string): Promise<readonly R1IntegrityReconcileFlag[]>;
  /** Link a post-call detection to a flag once (and confirm it): false when it already had a link. */
  linkPostCall(flagId: string, detectionId: string): Promise<boolean>;
  /** Move a flag's post-call status forward, only from one of `from`: false when it was not there. */
  setPostCallStatus(flagId: string, from: readonly string[], to: 'pending' | 'confirmed' | 'not_confirmed' | 'not_covered'): Promise<boolean>;
}

const JOB_COLUMNS = 'id, kind, booking_id, session_id, round_id, attempt, status, machine_id, polls, error, with_video, started_at, finished_at, updated_at';
const FLAG_COLUMNS = 'id, flag8, origin, detection_id, rule_id, started_at, ended_at, post_call_detection_id, post_call_status';
const UNIQUE_VIOLATION = '23505';

interface DbAnswer {
  readonly data: unknown;
  readonly error: { readonly code?: unknown; readonly message?: unknown } | null;
}

async function run(query: PromiseLike<unknown>): Promise<DbAnswer> {
  let answer: unknown;
  try {
    answer = await query;
  } catch {
    throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  }
  if (answer === null || typeof answer !== 'object') throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  return answer as DbAnswer;
}

function rowsOf(answer: DbAnswer): Record<string, unknown>[] {
  if (answer.error || !Array.isArray(answer.data)) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  return answer.data as Record<string, unknown>[];
}

function str(value: unknown): string {
  if (typeof value !== 'string') throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  return value;
}
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : str(value));
const intOr = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isSafeInteger(value) ? value : fallback);

function toJob(row: Record<string, unknown>): R1IntegrityJob {
  return Object.freeze({
    id: str(row.id),
    kind: str(row.kind) as R1IntegrityJobKind,
    bookingId: strOrNull(row.booking_id),
    sessionId: str(row.session_id),
    roundId: str(row.round_id),
    attempt: intOr(row.attempt, 1),
    status: str(row.status) as R1IntegrityJobStatus,
    machineId: strOrNull(row.machine_id),
    polls: intOr(row.polls, 0),
    error: strOrNull(row.error),
    withVideo: row.with_video === true,
    startedAt: str(row.started_at),
    finishedAt: strOrNull(row.finished_at),
    updatedAt: str(row.updated_at),
  });
}

function toFlag(row: Record<string, unknown>): R1IntegrityReconcileFlag {
  return Object.freeze({
    id: str(row.id),
    flag8: str(row.flag8),
    origin: str(row.origin) as R1IntegrityReconcileFlag['origin'],
    detectionId: str(row.detection_id),
    ruleId: str(row.rule_id) as R1IntegrityRuleId,
    startedAt: str(row.started_at),
    endedAt: strOrNull(row.ended_at),
    postCallDetectionId: strOrNull(row.post_call_detection_id),
    postCallStatus: str(row.post_call_status) as R1IntegrityReconcileFlag['postCallStatus'],
  });
}

export function createR1IntegrityJobsStore(db: Db): R1IntegrityJobsStore {
  const jobs = () => db.from('r1_integrity_jobs');
  const flags = () => db.from('r1_integrity_flags');
  return Object.freeze({
    async booking(bookingId: string) {
      const rows = rowsOf(await run(db.from('r1_meet_bookings').select('id, status, recall_bot_id, staff_trial, video_source').eq('id', bookingId).limit(1)));
      if (rows.length === 0) return null;
      const row = rows[0]!;
      const source = row.video_source;
      return Object.freeze({
        id: str(row.id),
        status: str(row.status),
        recallBotId: strOrNull(row.recall_bot_id),
        staffTrial: row.staff_trial === true,
        videoSource: source === 'speaker' || source === 'candidate' ? source : null,
      });
    },

    async candidateMap(bookingId: string, recallBotId: string) {
      const rows = rowsOf(
        await run(
          db.from('r1_integrity_candidate_map').select('participant_id, role, decided_by, at, created_at')
            .eq('booking_id', bookingId).eq('recall_bot_id', recallBotId)
            .order('at', { ascending: false }).order('created_at', { ascending: false })
            .limit(500),
        ),
      );
      const seen = new Set<number>();
      const out: R1IntegrityCandidateRow[] = [];
      for (const row of rows) {
        const id = typeof row.participant_id === 'number' && Number.isSafeInteger(row.participant_id) ? row.participant_id : null;
        if (id === null || seen.has(id)) continue;
        seen.add(id);
        out.push(Object.freeze({
          participantId: id,
          role: str(row.role) as R1IntegrityCandidateRow['role'],
          decidedBy: str(row.decided_by) as R1IntegrityCandidateRow['decidedBy'],
          at: str(row.at),
        }));
      }
      return Object.freeze(out);
    },

    async recording(sessionId: string) {
      const rows = rowsOf(
        await run(
          db.from('interview_round_recordings').select('status, delete_requested_at, bucket, prefix, audio_key, audio_etag, started_at_ms')
            .eq('session_id', sessionId).limit(1),
        ),
      );
      if (rows.length === 0) return null;
      const row = rows[0]!;
      const started = typeof row.started_at_ms === 'number' && Number.isSafeInteger(row.started_at_ms) && row.started_at_ms > 0 ? row.started_at_ms : null;
      return Object.freeze({
        status: str(row.status),
        deleteRequested: row.delete_requested_at !== null && row.delete_requested_at !== undefined,
        bucket: str(row.bucket),
        prefix: str(row.prefix),
        audioKey: strOrNull(row.audio_key),
        audioEtag: strOrNull(row.audio_etag),
        startedAtMs: started,
      });
    },

    async storedRules() {
      const rows = rowsOf(await run(db.from('r1_settings').select('integrity_rules').eq('singleton', true).limit(1)));
      if (rows.length === 0) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
      return rows[0]!.integrity_rules ?? null;
    },

    async register(job: R1IntegrityNewJob) {
      const answer = await run(
        jobs().insert({
          id: job.id,
          kind: job.kind,
          booking_id: job.bookingId,
          session_id: job.sessionId,
          round_id: job.roundId,
          attempt: job.attempt,
          status: 'running',
          machine_id: job.machineId,
          with_video: job.kind === 'post_call' ? job.withVideo : false,
          started_at: job.startedAt,
          updated_at: job.startedAt,
        }),
      );
      if (answer.error === null) return 'ok' as const;
      const message = typeof answer.error.message === 'string' ? answer.error.message : '';
      if (message.includes('r1_integrity_erased')) return 'erased' as const;
      if (answer.error.code === UNIQUE_VIOLATION) return 'conflict' as const;
      throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    },

    async get(jobId: string) {
      const rows = rowsOf(await run(jobs().select(JOB_COLUMNS).eq('id', jobId).limit(1)));
      return rows.length === 0 ? null : toJob(rows[0]!);
    },

    async jobs(sessionId: string, kind: R1IntegrityJobKind) {
      const rows = rowsOf(await run(jobs().select(JOB_COLUMNS).eq('session_id', sessionId).eq('kind', kind).order('attempt', { ascending: true }).limit(10)));
      return Object.freeze(rows.map(toJob));
    },

    async setPolls(jobId: string, polls: number, nowIso: string) {
      const answer = await run(jobs().update({ polls: Math.min(Math.max(polls, 0), 100), updated_at: nowIso }).eq('id', jobId).lt('polls', polls));
      if (answer.error) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    },

    async finish(jobId: string, finish: R1IntegrityJobFinish, nowIso: string) {
      const patch: Record<string, unknown> = { status: finish.status, error: finish.error, finished_at: nowIso, updated_at: nowIso };
      if (finish.coverageVideoS !== undefined) patch.coverage_video_s = finish.coverageVideoS;
      if (finish.coverageAudioS !== undefined) patch.coverage_audio_s = finish.coverageAudioS;
      if (finish.eyesSmallFrames !== undefined) patch.eyes_small_frames = finish.eyesSmallFrames;
      if (finish.offsetFileMs !== undefined) patch.offset_file_ms = finish.offsetFileMs;
      if (finish.offsetFileConfidence !== undefined) patch.offset_file_confidence = finish.offsetFileConfidence;
      if (finish.offsetAudioMs !== undefined) patch.offset_audio_ms = finish.offsetAudioMs;
      if (finish.offsetAudioConfidence !== undefined) patch.offset_audio_confidence = finish.offsetAudioConfidence;
      if (finish.source !== undefined) patch.source = finish.source;
      if (finish.content !== undefined) patch.content = finish.content;
      const rows = rowsOf(await run(jobs().update(patch).eq('id', jobId).eq('status', 'running').select('id')));
      return rows.length > 0;
    },

    async staleRunning(before: string, limit: number) {
      const rows = rowsOf(await run(jobs().select('session_id').eq('status', 'running').lte('updated_at', before).order('updated_at', { ascending: true }).limit(limit)));
      return Object.freeze([...new Set(rows.map((row) => str(row.session_id)))]);
    },

    async staleComposing(before: string, limit: number) {
      const rows = rowsOf(
        await run(db.from('interview_round_meet_videos').select('session_id').eq('status', 'composing').lte('updated_at', before)
          .order('updated_at', { ascending: true }).limit(limit)),
      );
      return Object.freeze(rows.map((row) => str(row.session_id)));
    },

    async sessionFlags(sessionId: string) {
      const rows = rowsOf(await run(flags().select(FLAG_COLUMNS).eq('session_id', sessionId).order('started_at', { ascending: true }).limit(1000)));
      return Object.freeze(rows.map(toFlag));
    },

    async linkPostCall(flagId: string, detectionId: string) {
      const answer = await run(
        flags().update({ post_call_detection_id: detectionId, post_call_status: 'confirmed' })
          .eq('id', flagId).is('post_call_detection_id', null).in('post_call_status', ['none', 'pending']).select('id'),
      );
      // A unique clash: the detection already links another flag (a concurrent duplicate).
      if (answer.error && answer.error.code === UNIQUE_VIOLATION) return false;
      return rowsOf(answer).length > 0;
    },

    async setPostCallStatus(flagId: string, from: readonly string[], to: 'pending' | 'confirmed' | 'not_confirmed' | 'not_covered') {
      const rows = rowsOf(await run(flags().update({ post_call_status: to }).eq('id', flagId).in('post_call_status', [...from]).select('id')));
      return rows.length > 0;
    },
  });
}
