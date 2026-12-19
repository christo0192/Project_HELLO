/**
 * The integrity data port (M044 S02): every read and write of the integrity tables (migration 0173)
 * the API makes, behind one interface so the routes, the ask gate and the participant hook are tested
 * with an in-memory fake, and the SQL itself is proven on real Postgres (r1_integrity_assert.sql).
 *
 * The database enforces the invariants (append-only, set-once, the erase refusal under a FOR SHARE
 * lock, the epoch fence): this port only maps its closed refusals (`r1_integrity_erased`,
 * `r1_integrity_stale_epoch`) to answers. Any other failure throws `R1IntegrityStoreError` with a
 * closed code: never a message, a value or an id.
 */
import { randomUUID } from 'node:crypto';
import { chunkIds } from '../../../id-batches.js';
import type { supabase } from '../../../supabase.js';
import { R1_INTEGRITY_RULE_IDS, type R1IntegrityRuleId } from './rules.js';
import type { R1IntegrityMode } from './switch.js';

type Db = typeof supabase;

export class R1IntegrityStoreError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'R1IntegrityStoreError';
    this.code = code;
  }
}

export const R1_INTEGRITY_DB_ERROR = 'r1_integrity_db_error';
/** Contracts 1.6 R28: a rule count the watcher accepts is at most this (its own bound). */
export const R1_INTEGRITY_RULE_COUNT_MAX = 1_000_000;

export function isR1IntegrityStoreError(value: unknown): value is R1IntegrityStoreError {
  return value instanceof R1IntegrityStoreError;
}

/** The booking facts the integrity lane reads (never the ticket, never the candidate). */
export interface R1IntegrityBooking {
  readonly id: string;
  readonly status: string;
  readonly recallBotId: string | null;
  readonly sessionId: string | null;
  readonly roundId: string | null;
  readonly staffTrial: boolean;
  readonly videoSource: 'speaker' | 'candidate' | null;
  readonly startAt: string;
  readonly endAt: string;
  readonly objectiveProfile: string;
}

export type R1IntegrityLexy = 'none' | 'asked' | 'log_only' | 'push_failed' | 'stale' | 'capped' | 'phase_blocked';

export interface R1IntegrityFlag {
  readonly id: string;
  readonly flag8: string;
  readonly sessionId: string;
  readonly roundId: string;
  readonly bookingId: string | null;
  readonly origin: 'live' | 'post_call';
  readonly detectionId: string;
  readonly epoch: number | null;
  readonly ruleId: R1IntegrityRuleId;
  readonly participantRole: 'candidate' | 'other' | 'host' | 'provisional';
  readonly participantId: number | null;
  readonly mode: 'observe' | 'on';
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly evidenceMask: number;
  readonly askClaimedAt: string | null;
  readonly lexy: R1IntegrityLexy | null;
  readonly lexyClearedAt: string | null;
}

export interface R1IntegrityNewFlag {
  readonly sessionId: string;
  readonly roundId: string;
  readonly bookingId: string;
  readonly origin: 'live' | 'post_call';
  readonly detectionId: string;
  readonly epoch: number | null;
  readonly ruleId: R1IntegrityRuleId;
  readonly ruleVersion: string;
  readonly engine: string;
  readonly participantRole: 'candidate' | 'other' | 'host' | 'provisional';
  readonly participantId: number | null;
  readonly mode: 'observe' | 'on';
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly measured: Readonly<Record<string, unknown>>;
  readonly thresholds: Readonly<Record<string, unknown>>;
  readonly vlmVerdict: Readonly<Record<string, unknown>> | null;
}

export type R1IntegrityRefusal = 'erased' | 'stale_epoch';
export type R1IntegrityInsertFlagAnswer =
  | { readonly status: 'created' | 'duplicate'; readonly flag: R1IntegrityFlag }
  | { readonly status: R1IntegrityRefusal };

export interface R1IntegrityCandidateRow {
  readonly participantId: number;
  readonly role: 'candidate' | 'other' | 'host' | 'provisional';
  readonly decidedBy: 'rule' | 'face' | 'voice' | 'post_call';
  readonly at: string;
}

export interface R1IntegrityRecording {
  readonly status: string;
  readonly deleteRequested: boolean;
  readonly bucket: string;
  readonly prefix: string;
}

export interface R1IntegrityWorkerReport {
  readonly outcome: string;
  readonly lineTurnIndex: number | null;
  readonly replyTurnIndexes: readonly number[];
  readonly askedAt: string;
  readonly spokenAt: string | null;
  readonly neutralAnswerUsed: boolean;
  readonly reportedAt: string;
}

export interface R1IntegrityAfterCheck {
  readonly afterCheck: 'resolved' | 'persisted' | 'unknown';
  readonly livenessResponse: 'done' | 'not_done' | 'unknown' | null;
  readonly at: string;
}

/** One rule's Lexy event for the attribute (contracts 5): the newest `<ms>` per key wins. */
export interface R1IntegrityAskEvent {
  readonly kind: 'ask' | 'clear';
  readonly flag8: string;
  readonly ms: number;
  readonly speech: 'say' | 'log';
}

/** M044 S03 (0175): what one Recall bot streams to the watcher, and its pre-wake. */
export type R1IntegrityPrewakeState = 'none' | 'running' | 'ok' | 'failed';
export type R1IntegrityPrewakeReason = 'ready' | 'not_ready' | 'partial' | 'unreachable' | 'not_configured';

export interface R1IntegrityBot {
  readonly recallBotId: string;
  readonly bookingId: string;
  readonly watchStream: boolean;
  readonly watchVideo: boolean;
  readonly prewake: R1IntegrityPrewakeState;
  readonly prewakeReason: R1IntegrityPrewakeReason | null;
  readonly prewakeRuns: number;
  readonly prewakeAt: string | null;
}

export interface R1IntegrityStore {
  booking(bookingId: string): Promise<R1IntegrityBooking | null>;
  /** Bookings that hold a bot and are not over (bot_scheduled, bot_joining, human_present, in_call). */
  liveBookings(): Promise<readonly R1IntegrityBooking[]>;
  bind(input: {
    readonly bookingId: string;
    readonly recallBotId: string;
    readonly newSocket: boolean;
    readonly epoch: number | null;
    readonly nowIso: string;
  }): Promise<{ readonly status: 'ok'; readonly epoch: number } | { readonly status: 'stale_epoch' | 'invalid_request' }>;
  /**
   * Contracts 1.6 R28 (0176 `r1_integrity_rule_counts`): the booking's LIVE flags per rule written by
   * socket epochs below `beforeEpoch`. Only the watcher's rule ids, each 0..1,000,000 (the watcher's
   * own bounds); rules with none are absent. One aggregate over the booking's flags.
   */
  ruleCounts(bookingId: string, beforeEpoch: number): Promise<Readonly<Record<string, number>>>;
  /** The current lease of a booking, or null. */
  binding(bookingId: string): Promise<{ readonly epoch: number; readonly recallBotId: string } | null>;
  candidateMap(bookingId: string, recallBotId: string): Promise<readonly R1IntegrityCandidateRow[]>;
  insertCandidate(input: {
    readonly bookingId: string;
    readonly recallBotId: string;
    readonly sessionId: string | null;
    readonly epoch: number;
    readonly row: R1IntegrityCandidateRow;
  }): Promise<'ok' | R1IntegrityRefusal>;
  insertFlag(flag: R1IntegrityNewFlag): Promise<R1IntegrityInsertFlagAnswer>;
  flagByDetection(detectionId: string): Promise<R1IntegrityFlag | null>;
  flagBySessionFlag8(sessionId: string, flag8: string): Promise<R1IntegrityFlag | null>;
  /** The one flag of a booking with this flag8 (null when none, or when two attempts share it). */
  flagByBookingFlag8(bookingId: string, flag8: string): Promise<R1IntegrityFlag | null>;
  /** The open API-made participant_joined flags of one participant of a booking's session. */
  openFlags(sessionId: string, ruleId: R1IntegrityRuleId, participantId: number | null): Promise<readonly R1IntegrityFlag[]>;
  /** End an open flag (once): false when it was already ended or is gone. */
  endFlag(flagId: string, endedAt: string, measured: Readonly<Record<string, unknown>> | null): Promise<boolean>;
  /** 0173 r1_integrity_claim_ask. */
  claimAsk(flagId: string, maxPerInterview: number, cooldownS: number, nowIso: string): Promise<'claimed' | 'capped' | 'cooldown' | 'duplicate' | 'not_found'>;
  /** Set Lexy's decision once: false when it was already set. */
  setLexy(flagId: string, lexy: R1IntegrityLexy, atIso: string): Promise<boolean>;
  /** Record Lexy's clear once: false when it was already recorded. */
  setCleared(flagId: string, atIso: string): Promise<boolean>;
  /** `r1_settings.integrity_rules` as stored (null = the code defaults). */
  storedRules(): Promise<unknown>;
  /** The ask and clear events of one rule of one attempt (from the durable rows). */
  askEvents(sessionId: string, ruleId: R1IntegrityRuleId): Promise<readonly R1IntegrityAskEvent[]>;
  /** Gain still bit `n` (1..3) of a flag. */
  markStill(flagId: string, n: number): Promise<void>;
  recording(sessionId: string): Promise<R1IntegrityRecording | null>;
  /** The worker's report (contracts 6), set once; answers whether this call wrote it. */
  recordIntervention(input: {
    readonly flag: R1IntegrityFlag;
    readonly report: R1IntegrityWorkerReport;
  }): Promise<'ok' | 'duplicate' | 'erased'>;
  /**
   * Ruling R8 (contracts 1.2): the attempt's interventions Lexy SPOKE (outcome `spoken`, `spoken_at`
   * set), oldest first, at most 16: the watcher runs its after-checks from them.
   */
  spokenInterventions(sessionId: string): Promise<readonly { readonly flag8: string; readonly ruleId: string; readonly spokenAt: string }[]>;
  /** The watcher's after-check (contracts 3.5), set once. */
  recordAfterCheck(input: { readonly flag: R1IntegrityFlag; readonly check: R1IntegrityAfterCheck }): Promise<'ok' | 'duplicate' | 'erased'>;
  /** M044 S03 (0175): one flag by its id, or null. */
  flagById(flagId: string): Promise<R1IntegrityFlag | null>;
  /**
   * M044 S03 (0175): what a bot Recall just made streams to the watcher. Idempotent on the bot id (a
   * replayed create writes nothing new).
   */
  recordBot(input: {
    readonly recallBotId: string;
    readonly bookingId: string;
    readonly watchStream: boolean;
    readonly watchVideo: boolean;
  }): Promise<void>;
  /** M044 S03 (0175): the bot's row, or null (created with integrity off, or before 0175). */
  bot(recallBotId: string): Promise<R1IntegrityBot | null>;
  /** M044 A5 (contracts 3.8): which of these bots stream to the watcher (0175 `watch_stream`). */
  streamingBots(recallBotIds: readonly string[]): Promise<readonly string[]>;
  /** M044 S03 (0175 r1_integrity_prewake_mark): a pre-wake run starts, or its result. */
  markPrewake(input: {
    readonly recallBotId: string;
    readonly status: 'running' | 'ok' | 'failed';
    readonly reason: R1IntegrityPrewakeReason | null;
    readonly machines: number | null;
    readonly ready: number | null;
    readonly nowIso: string;
  }): Promise<'ok' | 'kept' | 'no_stream' | 'not_found'>;
  /**
   * Upsert of the counters by (booking, epoch); only the fields given change. `identity_stats` (A0,
   * P8) is the one object field: before 0224 is applied its column is unknown, and the write is retried
   * once without it (the counters are still stored).
   */
  upsertHealth(input: {
    readonly bookingId: string;
    readonly epoch: number;
    readonly sessionId: string | null;
    readonly fields: Readonly<Record<string, string | number | Readonly<Record<string, unknown>>>>;
    readonly nowIso: string;
  }): Promise<'ok' | R1IntegrityRefusal>;
}

// ── Production ──────────────────────────────────────────────────────────────

const BOOKING_COLUMNS =
  'id, status, recall_bot_id, session_id, round_id, staff_trial, video_source, start_at, end_at, objective_profile';
const FLAG_COLUMNS =
  'id, flag8, session_id, round_id, booking_id, origin, detection_id, epoch, rule_id, participant_role, participant_id, '
  + 'mode, started_at, ended_at, evidence_mask, ask_claimed_at, lexy, lexy_cleared_at';
/** 0142's bot binding: only these statuses hold a bot. */
export const R1_INTEGRITY_LIVE_STATUSES = Object.freeze(['bot_scheduled', 'bot_joining', 'human_present', 'in_call'] as const);

interface DbAnswer {
  readonly data: unknown;
  readonly error: { readonly code?: unknown; readonly message?: unknown } | null;
}

/** A0 P8: an unknown column (PostgREST's PGRST204, Postgres's 42703): 0224 is not applied yet. */
const UNKNOWN_COLUMN_ERRORS: readonly unknown[] = Object.freeze(['PGRST204', '42703']);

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

/** The closed refusal of a guard trigger, or null. */
function refusalOf(error: DbAnswer['error']): R1IntegrityRefusal | null {
  if (error === null) return null;
  const message = typeof error.message === 'string' ? error.message : '';
  if (message.includes('r1_integrity_erased')) return 'erased';
  if (message.includes('r1_integrity_stale_epoch')) return 'stale_epoch';
  return null;
}

function ok(answer: DbAnswer): unknown {
  if (answer.error) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  return answer.data;
}

function rowsOf(answer: DbAnswer): Record<string, unknown>[] {
  const data = ok(answer);
  if (!Array.isArray(data)) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  return data as Record<string, unknown>[];
}

function str(value: unknown): string {
  if (typeof value !== 'string') throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
  return value;
}
function strOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : str(value);
}
function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function toBooking(row: Record<string, unknown>): R1IntegrityBooking {
  const source = row.video_source;
  return Object.freeze({
    id: str(row.id),
    status: str(row.status),
    recallBotId: strOrNull(row.recall_bot_id),
    sessionId: strOrNull(row.session_id),
    roundId: strOrNull(row.round_id),
    staffTrial: row.staff_trial === true,
    videoSource: source === 'speaker' || source === 'candidate' ? source : null,
    startAt: str(row.start_at),
    endAt: str(row.end_at),
    objectiveProfile: str(row.objective_profile),
  });
}

function toFlag(row: Record<string, unknown>): R1IntegrityFlag {
  return Object.freeze({
    id: str(row.id),
    flag8: str(row.flag8),
    sessionId: str(row.session_id),
    roundId: str(row.round_id),
    bookingId: strOrNull(row.booking_id),
    origin: str(row.origin) as R1IntegrityFlag['origin'],
    detectionId: str(row.detection_id),
    epoch: intOrNull(row.epoch),
    ruleId: str(row.rule_id) as R1IntegrityRuleId,
    participantRole: str(row.participant_role) as R1IntegrityFlag['participantRole'],
    participantId: intOrNull(row.participant_id),
    mode: str(row.mode) as R1IntegrityFlag['mode'],
    startedAt: str(row.started_at),
    endedAt: strOrNull(row.ended_at),
    evidenceMask: intOrNull(row.evidence_mask) ?? 0,
    askClaimedAt: strOrNull(row.ask_claimed_at),
    lexy: strOrNull(row.lexy) as R1IntegrityLexy | null,
    lexyClearedAt: strOrNull(row.lexy_cleared_at),
  });
}

function msOf(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

const UNIQUE_VIOLATION = '23505';

export function createR1IntegrityStore(db: Db): R1IntegrityStore {
  const flags = () => db.from('r1_integrity_flags');

  async function flagWhere(column: string, value: string): Promise<R1IntegrityFlag | null> {
    const rows = rowsOf(await run(flags().select(FLAG_COLUMNS).eq(column, value).limit(1)));
    return rows.length === 0 ? null : toFlag(rows[0]!);
  }

  async function interventionUpsert(
    flag: R1IntegrityFlag,
    fields: Record<string, unknown>,
    isSet: (row: Record<string, unknown>) => boolean,
  ): Promise<'ok' | 'duplicate' | 'erased'> {
    // Insert first; on the (session, flag8) conflict fill the other side's fields once.
    const inserted = await run(
      db.from('r1_integrity_interventions').insert({
        session_id: flag.sessionId,
        round_id: flag.roundId,
        flag_id: flag.id,
        flag8: flag.flag8,
        rule_id: flag.ruleId,
        ...fields,
      }),
    );
    if (inserted.error === null) return 'ok';
    const refusal = refusalOf(inserted.error);
    if (refusal === 'erased') return 'erased';
    if (inserted.error.code !== UNIQUE_VIOLATION) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    const existing = rowsOf(
      await run(
        db.from('r1_integrity_interventions').select('outcome, after_check')
          .eq('session_id', flag.sessionId).eq('flag8', flag.flag8).limit(1),
      ),
    );
    if (existing.length === 0) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    if (isSet(existing[0]!)) return 'duplicate';
    const key = Object.keys(fields)[0]!;
    const updated = rowsOf(
      await run(
        db.from('r1_integrity_interventions').update(fields)
          .eq('session_id', flag.sessionId).eq('flag8', flag.flag8).is(key, null).select('id'),
      ),
    );
    return updated.length > 0 ? 'ok' : 'duplicate';
  }

  const store: R1IntegrityStore = {
    async booking(bookingId: string) {
      const rows = rowsOf(await run(db.from('r1_meet_bookings').select(BOOKING_COLUMNS).eq('id', bookingId).limit(1)));
      return rows.length === 0 ? null : toBooking(rows[0]!);
    },

    async liveBookings() {
      const rows = rowsOf(
        await run(
          db.from('r1_meet_bookings').select(BOOKING_COLUMNS)
            .in('status', [...R1_INTEGRITY_LIVE_STATUSES])
            .not('recall_bot_id', 'is', null)
            .order('start_at', { ascending: true })
            .limit(200),
        ),
      );
      return Object.freeze(rows.map(toBooking));
    },

    async bind(input) {
      const answer = await run(
        db.rpc('r1_integrity_bind', {
          p_booking_id: input.bookingId,
          p_recall_bot_id: input.recallBotId,
          p_new_socket: input.newSocket,
          p_epoch: input.epoch,
          p_now: input.nowIso,
        }),
      );
      const data = ok(answer) as { status?: unknown; epoch?: unknown } | null;
      if (data?.status === 'ok' && typeof data.epoch === 'number' && Number.isSafeInteger(data.epoch)) {
        return { status: 'ok', epoch: data.epoch } as const;
      }
      if (data?.status === 'stale_epoch') return { status: 'stale_epoch' } as const;
      if (data?.status === 'invalid_request') return { status: 'invalid_request' } as const;
      throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    },

    async ruleCounts(bookingId: string, beforeEpoch: number) {
      const data = ok(await run(db.rpc('r1_integrity_rule_counts', { p_booking_id: bookingId, p_epoch: beforeEpoch })));
      if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
      const counts: Record<string, number> = {};
      for (const [ruleId, n] of Object.entries(data as Record<string, unknown>)) {
        if (!(R1_INTEGRITY_RULE_IDS as readonly string[]).includes(ruleId)) continue;
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
        if (n > 0) counts[ruleId] = Math.min(n, R1_INTEGRITY_RULE_COUNT_MAX);
      }
      return Object.freeze(counts);
    },

    async binding(bookingId: string) {
      const rows = rowsOf(
        await run(db.from('r1_integrity_bindings').select('epoch, recall_bot_id').eq('booking_id', bookingId).limit(1)),
      );
      if (rows.length === 0) return null;
      const epoch = intOrNull(rows[0]!.epoch);
      if (epoch === null) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
      return { epoch, recallBotId: str(rows[0]!.recall_bot_id) };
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
      // The latest row per participant wins (contracts 3.2).
      const seen = new Set<number>();
      const out: R1IntegrityCandidateRow[] = [];
      for (const row of rows) {
        const id = intOrNull(row.participant_id);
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

    async insertCandidate(input) {
      const answer = await run(
        db.from('r1_integrity_candidate_map').insert({
          booking_id: input.bookingId,
          recall_bot_id: input.recallBotId,
          session_id: input.sessionId,
          epoch: input.epoch,
          participant_id: input.row.participantId,
          role: input.row.role,
          decided_by: input.row.decidedBy,
          at: input.row.at,
        }),
      );
      const refusal = refusalOf(answer.error);
      if (refusal !== null) return refusal;
      ok(answer);
      return 'ok';
    },

    async insertFlag(flag) {
      const row: Record<string, unknown> = {
        session_id: flag.sessionId,
        round_id: flag.roundId,
        booking_id: flag.bookingId,
        origin: flag.origin,
        detection_id: flag.detectionId,
        epoch: flag.epoch,
        rule_id: flag.ruleId,
        rule_version: flag.ruleVersion,
        engine: flag.engine,
        participant_role: flag.participantRole,
        participant_id: flag.participantId,
        mode: flag.mode,
        started_at: flag.startedAt,
        ended_at: flag.endedAt,
        measured: flag.measured,
        thresholds: flag.thresholds,
        vlm_verdict: flag.vlmVerdict,
      };
      // Two tries: the second with a fresh id, for the (vanishing) case of an 8-hex clash within
      // the attempt (uq_r1_integrity_flags_flag8).
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const answer = await run(flags().insert(attempt === 0 ? row : { ...row, id: randomUUID() }).select(FLAG_COLUMNS));
        const refusal = refusalOf(answer.error);
        if (refusal !== null) return { status: refusal };
        if (answer.error === null) {
          const rows = rowsOf(answer);
          if (rows.length !== 1) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
          return { status: 'created', flag: toFlag(rows[0]!) };
        }
        if (answer.error.code !== UNIQUE_VIOLATION) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
        const existing = await flagWhere('detection_id', flag.detectionId);
        if (existing !== null) return { status: 'duplicate', flag: existing };
      }
      throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    },

    flagByDetection: (detectionId: string) => flagWhere('detection_id', detectionId),

    flagById: (flagId: string) => flagWhere('id', flagId),

    async recordBot(input) {
      ok(
        await run(
          db.from('r1_integrity_bots').upsert(
            {
              recall_bot_id: input.recallBotId,
              booking_id: input.bookingId,
              watch_stream: input.watchStream,
              watch_video: input.watchVideo,
            },
            { onConflict: 'recall_bot_id', ignoreDuplicates: true },
          ),
        ),
      );
    },

    async bot(recallBotId) {
      const rows = rowsOf(
        await run(
          db.from('r1_integrity_bots')
            .select('recall_bot_id, booking_id, watch_stream, watch_video, prewake, prewake_reason, prewake_runs, prewake_at')
            .eq('recall_bot_id', recallBotId).limit(1),
        ),
      );
      if (rows.length === 0) return null;
      const row = rows[0]!;
      const prewake = str(row.prewake);
      if (!['none', 'running', 'ok', 'failed'].includes(prewake)) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
      return Object.freeze({
        recallBotId: str(row.recall_bot_id),
        bookingId: str(row.booking_id),
        watchStream: row.watch_stream === true,
        watchVideo: row.watch_video === true,
        prewake: prewake as R1IntegrityPrewakeState,
        prewakeReason: strOrNull(row.prewake_reason) as R1IntegrityPrewakeReason | null,
        prewakeRuns: intOrNull(row.prewake_runs) ?? 0,
        prewakeAt: strOrNull(row.prewake_at),
      });
    },

    async streamingBots(recallBotIds) {
      // The live bookings' bots (at most 200, liveBookings' bound), read in id batches of 100.
      const out: string[] = [];
      for (const chunk of chunkIds(recallBotIds)) {
        const rows = rowsOf(
          await run(
            db.from('r1_integrity_bots').select('recall_bot_id')
              .in('recall_bot_id', chunk).eq('watch_stream', true).limit(chunk.length),
          ),
        );
        for (const row of rows) out.push(str(row.recall_bot_id));
      }
      return Object.freeze(out);
    },

    async markPrewake(input) {
      const data = ok(
        await run(db.rpc('r1_integrity_prewake_mark', {
          p_recall_bot_id: input.recallBotId,
          p_status: input.status,
          p_reason: input.reason,
          p_machines: input.machines,
          p_ready: input.ready,
          p_now: input.nowIso,
        })),
      );
      if (data === 'ok' || data === 'kept' || data === 'no_stream' || data === 'not_found') return data;
      throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    },

    async flagBySessionFlag8(sessionId: string, flag8: string) {
      const rows = rowsOf(await run(flags().select(FLAG_COLUMNS).eq('session_id', sessionId).eq('flag8', flag8).limit(1)));
      return rows.length === 0 ? null : toFlag(rows[0]!);
    },

    async flagByBookingFlag8(bookingId: string, flag8: string) {
      const rows = rowsOf(await run(flags().select(FLAG_COLUMNS).eq('booking_id', bookingId).eq('flag8', flag8).limit(2)));
      return rows.length === 1 ? toFlag(rows[0]!) : null;
    },

    async openFlags(sessionId, ruleId, participantId) {
      let query = flags().select(FLAG_COLUMNS).eq('session_id', sessionId).eq('rule_id', ruleId).is('ended_at', null);
      query = participantId === null ? query.is('participant_id', null) : query.eq('participant_id', participantId);
      return Object.freeze(rowsOf(await run(query.limit(50))).map(toFlag));
    },

    async endFlag(flagId, endedAt, measured) {
      const rows = rowsOf(
        await run(
          flags().update(measured === null ? { ended_at: endedAt } : { ended_at: endedAt, measured })
            .eq('id', flagId).is('ended_at', null).select('id'),
        ),
      );
      return rows.length > 0;
    },

    async claimAsk(flagId, maxPerInterview, cooldownS, nowIso) {
      const data = ok(
        await run(db.rpc('r1_integrity_claim_ask', {
          p_flag_id: flagId,
          p_max_per_interview: maxPerInterview,
          p_cooldown_s: cooldownS,
          p_now: nowIso,
        })),
      );
      if (data === 'claimed' || data === 'capped' || data === 'cooldown' || data === 'duplicate' || data === 'not_found') return data;
      throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    },

    async setLexy(flagId, lexy, atIso) {
      const rows = rowsOf(await run(flags().update({ lexy, lexy_at: atIso }).eq('id', flagId).is('lexy', null).select('id')));
      return rows.length > 0;
    },

    async setCleared(flagId, atIso) {
      const rows = rowsOf(
        await run(flags().update({ lexy_cleared_at: atIso }).eq('id', flagId).is('lexy_cleared_at', null).select('id')),
      );
      return rows.length > 0;
    },

    async storedRules() {
      const rows = rowsOf(await run(db.from('r1_settings').select('integrity_rules').eq('singleton', true).limit(1)));
      if (rows.length === 0) throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
      return rows[0]!.integrity_rules ?? null;
    },

    async askEvents(sessionId, ruleId) {
      // Every claimed ask of the rule whose push did not fail (a claim whose decision is still being
      // written counts: it is the one being pushed now), and the clears recorded for them.
      const rows = rowsOf(
        await run(
          flags().select('flag8, mode, started_at, ended_at, lexy, lexy_cleared_at')
            .eq('session_id', sessionId).eq('rule_id', ruleId).not('ask_claimed_at', 'is', null)
            .limit(200),
        ),
      );
      const events: R1IntegrityAskEvent[] = [];
      for (const row of rows) {
        if (row.lexy !== null && row.lexy !== undefined && row.lexy !== 'asked' && row.lexy !== 'log_only') continue;
        const flag8 = str(row.flag8);
        const speech = row.mode === 'on' ? 'say' : 'log';
        const startMs = msOf(row.started_at);
        if (startMs !== null) events.push({ kind: 'ask', flag8, ms: startMs, speech });
        const endMs = row.lexy_cleared_at === null ? null : msOf(row.ended_at);
        if (endMs !== null) events.push({ kind: 'clear', flag8, ms: endMs, speech });
      }
      return Object.freeze(events);
    },

    async markStill(flagId, n) {
      const rows = rowsOf(await run(flags().select('evidence_mask').eq('id', flagId).limit(1)));
      if (rows.length === 0) return;
      const mask = intOrNull(rows[0]!.evidence_mask) ?? 0;
      const bit = 1 << (n - 1);
      if ((mask & bit) !== 0) return;
      // Compare-and-set on the mask read: a concurrent still of the same flag re-reads and retries.
      for (let pass = 0, current = mask; pass < 4; pass += 1) {
        const updated = rowsOf(
          await run(flags().update({ evidence_mask: current | bit }).eq('id', flagId).eq('evidence_mask', current).select('id')),
        );
        if (updated.length > 0) return;
        const again = rowsOf(await run(flags().select('evidence_mask').eq('id', flagId).limit(1)));
        if (again.length === 0) return;
        current = intOrNull(again[0]!.evidence_mask) ?? 0;
        if ((current & bit) !== 0) return;
      }
      throw new R1IntegrityStoreError(R1_INTEGRITY_DB_ERROR);
    },

    async recording(sessionId) {
      const rows = rowsOf(
        await run(
          db.from('interview_round_recordings').select('status, delete_requested_at, bucket, prefix')
            .eq('session_id', sessionId).limit(1),
        ),
      );
      if (rows.length === 0) return null;
      const row = rows[0]!;
      return Object.freeze({
        status: str(row.status),
        deleteRequested: row.delete_requested_at !== null && row.delete_requested_at !== undefined,
        bucket: str(row.bucket),
        prefix: str(row.prefix),
      });
    },

    async spokenInterventions(sessionId) {
      const rows = rowsOf(
        await run(
          db.from('r1_integrity_interventions').select('flag8, rule_id, spoken_at')
            .eq('session_id', sessionId).eq('outcome', 'spoken').not('spoken_at', 'is', null)
            .order('spoken_at', { ascending: true }).order('flag8', { ascending: true })
            .limit(16),
        ),
      );
      return Object.freeze(rows.map((row) => Object.freeze({ flag8: str(row.flag8), ruleId: str(row.rule_id), spokenAt: str(row.spoken_at) })));
    },

    recordIntervention({ flag, report }) {
      return interventionUpsert(
        flag,
        {
          outcome: report.outcome,
          line_turn_index: report.lineTurnIndex,
          reply_turn_indexes: [...report.replyTurnIndexes],
          asked_at: report.askedAt,
          spoken_at: report.spokenAt,
          neutral_answer_used: report.neutralAnswerUsed,
          reported_at: report.reportedAt,
        },
        (row) => row.outcome !== null && row.outcome !== undefined,
      );
    },

    recordAfterCheck({ flag, check }) {
      return interventionUpsert(
        flag,
        { after_check: check.afterCheck, liveness_response: check.livenessResponse, after_check_at: check.at },
        (row) => row.after_check !== null && row.after_check !== undefined,
      );
    },

    async upsertHealth(input) {
      // Insert the row of this (booking, epoch) once, then write the fields given: the fields not
      // given keep their stored value (contracts 3.7).
      // A0 P8: `identity_stats` needs 0224's column. Before 0224 the write fails as an unknown column
      // (PostgREST PGRST204 or Postgres 42703); it is then retried ONCE without the field.
      let withStats = Object.prototype.hasOwnProperty.call(input.fields, 'identity_stats');
      const fieldsNow = (): Record<string, unknown> => {
        if (withStats) return { ...input.fields };
        const { identity_stats: _stats, ...rest } = input.fields;
        return rest;
      };
      const insertRow = (): Promise<DbAnswer> => run(
        db.from('r1_integrity_health').upsert(
          {
            booking_id: input.bookingId,
            epoch: input.epoch,
            session_id: input.sessionId,
            // The first report of an epoch without a status is a bound socket.
            status: 'bound',
            ...fieldsNow(),
            first_at: input.nowIso,
            updated_at: input.nowIso,
          },
          { onConflict: 'booking_id,epoch', ignoreDuplicates: true },
        ).select('id'),
      );
      let insert = await insertRow();
      if (withStats && insert.error && UNKNOWN_COLUMN_ERRORS.includes(insert.error.code)) {
        withStats = false;
        insert = await insertRow();
      }
      const refusal = refusalOf(insert.error);
      if (refusal !== null) return refusal;
      const inserted = rowsOf(insert);
      if (inserted.length > 0) return 'ok';
      const current = rowsOf(
        await run(
          db.from('r1_integrity_health').select('reports, loop_lag_max_ms')
            .eq('booking_id', input.bookingId).eq('epoch', input.epoch).limit(1),
        ),
      );
      const reports = Math.min((intOrNull(current[0]?.reports) ?? 1) + 1, 100000);
      // Contracts 1.6 R30 / 1.7 R35: loop_lag_max_ms is the worst lag of each report's window, so the
      // row keeps the maximum, written in this one update: the larger of the stored and the sent value.
      // A report without it leaves the stored value untouched (the update does not name it).
      const { loop_lag_max_ms: lagSent, ...fields } = fieldsNow();
      const lagStored = intOrNull(current[0]?.loop_lag_max_ms);
      const lag = typeof lagSent === 'number' && Number.isSafeInteger(lagSent) && lagSent >= 0
        ? { loop_lag_max_ms: lagStored !== null && lagStored > lagSent ? lagStored : lagSent }
        : {};
      const updateRow = (values: Record<string, unknown>): Promise<DbAnswer> => run(
        db.from('r1_integrity_health')
          .update({
            ...values,
            ...lag,
            ...(input.sessionId === null ? {} : { session_id: input.sessionId }),
            reports,
            updated_at: input.nowIso,
          })
          .eq('booking_id', input.bookingId).eq('epoch', input.epoch),
      );
      let update = await updateRow(fields);
      if (withStats && update.error && UNKNOWN_COLUMN_ERRORS.includes(update.error.code)) {
        const { identity_stats: _stats, ...rest } = fields;
        update = await updateRow(rest);
      }
      ok(update);
      return 'ok';
    },
  };
  return Object.freeze(store);
}

/** The mode a flag is stored with: an off booking never stores one. */
export function r1IntegrityFlagMode(mode: R1IntegrityMode): 'observe' | 'on' | null {
  return mode === 'off' ? null : mode;
}
