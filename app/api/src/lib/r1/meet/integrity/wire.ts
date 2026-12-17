/**
 * The request bodies of the integrity internal routes (M044 S02; contracts sections 3 and 6),
 * validated strictly: an unknown field, a missing field or a value out of range is refused with the
 * name of the first field at fault (`{"error":"invalid_request","field":"<name>"}`). Pure.
 */
import { z } from 'zod';
import { R1_INTEGRITY_ENGINES, R1_INTEGRITY_RULE_IDS } from './rules.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** ISO-8601 UTC with an optional fraction of up to 3 digits (contracts 3: milliseconds). */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const WORD = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
/** A watcher time is at most this far in the future (clock skew) and at most this old. */
const FUTURE_SLACK_MS = 5 * 60_000;
const PAST_LIMIT_MS = 7 * 24 * 60 * 60_000;
export const R1_INTEGRITY_MAX_STILL_BYTES = 300 * 1024;
const MAX_INT = 2_000_000_000;

const uuid = z.string().regex(UUID);
const epoch = z.number().refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= 1_000_000);
const participantId = z.number().refine((value) => Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647);
const count = (max = MAX_INT) => z.number().refine((value) => Number.isSafeInteger(value) && value >= 0 && value <= max);

/** A time the API accepts now (closed window around `nowMs`). */
function instant(nowMs: () => number) {
  return z.string().regex(ISO_UTC).refine((value) => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms <= nowMs() + FUTURE_SLACK_MS && ms >= nowMs() - PAST_LIMIT_MS;
  });
}

/**
 * `measured` / `thresholds` / `vlm_verdict`: a flat object of finite numbers, booleans and short closed
 * words, at most 40 keys and under 4 KB (contracts 3.3). Never names, ids, URLs or embeddings: there is
 * no room for them (no nested values, no long text).
 */
export const r1IntegrityFlatObject = z
  .record(z.string(), z.unknown())
  .refine((value) => {
    const keys = Object.keys(value);
    if (keys.length > 40) return false;
    for (const key of keys) {
      if (!KEY.test(key)) return false;
      const inner = value[key];
      if (typeof inner === 'number') {
        if (!Number.isFinite(inner)) return false;
      } else if (typeof inner === 'string') {
        if (!WORD.test(inner)) return false;
      } else if (typeof inner !== 'boolean') {
        return false;
      }
    }
    return Buffer.byteLength(JSON.stringify(value), 'utf8') < 4096;
  });

/**
 * Contracts 1.6 R29: the closed list of `measured.ended_by` words, copied from the watcher's
 * app/r1-watch/README.md ("What `measured` carries": the socket-close words of every rule, then each
 * rule's own). A test reads the README and fails on drift. `ended_by` is optional (several rules end
 * without one); when present it must be one of these, on `/flags/end` and on a `/flags` body alike.
 * There is no database column: the word lives inside `measured`.
 */
export const R1_INTEGRITY_ENDED_BY = Object.freeze([
  'call_end', 'socket_lost', 'superseded', 'shutdown', 'reclassified', 'not_candidate',
  'face_back', 'camera_off', 'single_face', 'face_gone', 'quiet', 'voice_matches', 'face_matches',
] as const);
const ENDED_BY: ReadonlySet<string> = new Set(R1_INTEGRITY_ENDED_BY);

/** True when `measured` carries no `ended_by`, or one word of the closed list (R29). */
export function r1IntegrityEndedByKnown(measured: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(measured, 'ended_by')) return true;
  const word = measured.ended_by;
  return typeof word === 'string' && ENDED_BY.has(word);
}

const ROLE = z.enum(['candidate', 'other', 'host', 'provisional']);

export function r1IntegrityBindSchema() {
  return z
    .object({ booking_id: uuid, new_socket: z.boolean().optional(), epoch: epoch.optional() })
    .strict()
    // Ruling R1: exactly one of `new_socket: true` or `epoch`.
    .refine((value) => (value.new_socket === true) !== (value.epoch !== undefined), { path: ['new_socket'] });
}

export function r1IntegrityCandidateSchema(nowMs: () => number) {
  return z
    .object({
      booking_id: uuid,
      epoch,
      participant_id: participantId,
      role: ROLE,
      decided_by: z.enum(['rule', 'face', 'voice', 'post_call']),
      at: instant(nowMs),
    })
    .strict();
}

export function r1IntegrityFlagSchema(nowMs: () => number) {
  return z
    .object({
      booking_id: uuid,
      epoch: z.number().refine((value) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000),
      origin: z.enum(['live', 'post_call']),
      job_id: uuid.optional(),
      detection_id: uuid,
      rule_id: z.enum(R1_INTEGRITY_RULE_IDS),
      rule_version: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,31}$/),
      engine: z.enum(R1_INTEGRITY_ENGINES),
      participant_role: ROLE,
      participant_id: participantId.nullable(),
      started_at: instant(nowMs),
      ended_at: instant(nowMs).nullable(),
      measured: r1IntegrityFlatObject,
      thresholds: r1IntegrityFlatObject,
      vlm_verdict: r1IntegrityFlatObject.nullable(),
    })
    .strict()
    // Live flags carry the socket's epoch (>= 1) and no job; post-call flags epoch 0 and the job id.
    .refine((value) => (value.origin === 'live' ? value.epoch >= 1 && value.job_id === undefined : value.epoch === 0), {
      path: ['epoch'],
    })
    .refine((value) => value.origin === 'live' || value.job_id !== undefined, { path: ['job_id'] })
    // Ruling R2: candidate_unclear has no participant and is provisional; every other rule has one,
    // except a post-call flag (ruling R21: the pass works on the stored file).
    .refine(
      (value) => (value.rule_id === 'candidate_unclear'
        ? value.participant_id === null && value.participant_role === 'provisional'
        : value.participant_id !== null || value.origin === 'post_call'),
      { path: ['participant_id'] },
    )
    .refine((value) => value.ended_at === null || Date.parse(value.ended_at) >= Date.parse(value.started_at), {
      path: ['ended_at'],
    })
    // Contracts 1.6 R29: an `ended_by` word is one of the closed list.
    .refine((value) => r1IntegrityEndedByKnown(value.measured), { path: ['measured'] });
}

export function r1IntegrityEndSchema(nowMs: () => number) {
  return z
    .object({ booking_id: uuid, epoch, detection_id: uuid, ended_at: instant(nowMs), measured: r1IntegrityFlatObject })
    .strict()
    // Contracts 1.6 R29: an `ended_by` word is one of the closed list (400 `measured` otherwise).
    .refine((value) => r1IntegrityEndedByKnown(value.measured), { path: ['measured'] });
}

export function r1IntegrityAfterCheckSchema() {
  return z
    .object({
      booking_id: uuid,
      epoch,
      flag8: z.string().regex(/^[0-9a-f]{8}$/),
      after_check: z.enum(['resolved', 'persisted', 'unknown']),
      liveness_response: z.enum(['done', 'not_done', 'unknown']).nullable(),
    })
    .strict();
}

/**
 * Ruling R21: a still of a POST-CALL flag is asked for with `epoch: 0` and the post-call job's
 * `job_id`; a live one with the socket's epoch (>= 1) and no job.
 */
const stillEpoch = z.number().refine((value) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000);
const stillJob = (value: { epoch: number; job_id?: string }): boolean => (value.epoch === 0) === (value.job_id !== undefined);

export function r1IntegrityStillUrlSchema() {
  return z
    .object({
      booking_id: uuid,
      epoch: stillEpoch,
      job_id: uuid.optional(),
      detection_id: uuid,
      n: z.number().refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= 3),
      bytes: z.number().refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= R1_INTEGRITY_MAX_STILL_BYTES),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .strict()
    .refine(stillJob, { path: ['job_id'] });
}

export function r1IntegrityStillDoneSchema() {
  return z
    .object({
      booking_id: uuid,
      epoch: stillEpoch,
      job_id: uuid.optional(),
      detection_id: uuid,
      n: z.number().refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= 3),
    })
    .strict()
    .refine(stillJob, { path: ['job_id'] });
}

/** The health counters (contracts 3.7): every one optional; missing keep their stored value. */
export const R1_INTEGRITY_HEALTH_COUNTERS = Object.freeze([
  'connects', 'frames_decoded', 'frames_analysed', 'frames_skipped', 'decode_errors', 'max_gap_s', 'lag_p95_ms',
  'speech_s', 'candidate_ambiguous_s', 'cam_src_height_p10', 'cam_src_height_p50', 'cam_src_height_max',
  'share_src_height_p50', 'share_src_height_max',
  // Contracts 1.5 R24 (0174): the watcher's vision-AI use.
  'vlm_calls', 'vlm_fallbacks',
  // Contracts 1.6 R30 (0176): the worst event-loop lag of the window (the API keeps the maximum) and the
  // watcher process's background tasks that died (its running total).
  'loop_lag_max_ms', 'task_failures',
] as const);

export function r1IntegrityHealthSchema() {
  const counters = Object.fromEntries(R1_INTEGRITY_HEALTH_COUNTERS.map((name) => [name, count().optional()]));
  return z
    .object({
      booking_id: uuid,
      epoch,
      status: z.enum(['bound', 'lost', 'ended']).optional(),
      ...counters,
      cam_share_ge_720_pct: count(100).optional(),
      pool_busy_pct_max: count(100).optional(),
      face_enrol: z.enum(['done', 'insufficient', 'restarted', 'off']).optional(),
      voice_enrol: z.enum(['done', 'insufficient', 'restarted', 'off']).optional(),
      prewake: z.enum(['ok', 'failed', 'none']).optional(),
      first_live_frame_abs_ms: count(4_102_444_800_000).optional(),
      busy_ms: count(4_102_444_800_000).optional(),
      vlm_tokens_in: count(4_102_444_800_000).optional(),
    })
    .strict();
}

export function r1IntegrityInterventionSchema(nowMs: () => number) {
  const index = z.number().refine((value) => Number.isSafeInteger(value) && value >= 0 && value <= 100_000);
  return z
    .object({
      session_id: uuid,
      rule_id: z.enum(R1_INTEGRITY_RULE_IDS),
      flag8: z.string().regex(/^[0-9a-f]{8}$/),
      outcome: z.enum(['spoken', 'cleared_first', 'no_clean_point', 'cap', 'phase_blocked', 'paused', 'observe_only']),
      line_turn_index: index.nullable(),
      reply_turn_indexes: z.array(index).max(3),
      asked_at: instant(nowMs),
      spoken_at: instant(nowMs).nullable(),
      neutral_answer_used: z.boolean(),
    })
    .strict()
    // Contracts 6 and ruling R4: a line index only with `spoken` (and it may be null then).
    .refine((value) => value.outcome === 'spoken' || value.line_turn_index === null, { path: ['line_turn_index'] })
    .refine((value) => new Set(value.reply_turn_indexes).size === value.reply_turn_indexes.length, { path: ['reply_turn_indexes'] });
}

/** The first field at fault of a failed parse (an unknown key names itself). */
export function r1IntegrityFieldOf(error: z.ZodError): string {
  for (const issue of error.issues) {
    if (issue.code === 'unrecognized_keys' && Array.isArray((issue as { keys?: unknown }).keys)) {
      const key = (issue as { keys: unknown[] }).keys[0];
      if (typeof key === 'string') return safeField(key);
    }
    const first = issue.path[0];
    if (typeof first === 'string') return safeField(first);
  }
  return 'body';
}

/** A field name is echoed only when it is a plain short key (an unknown key could be any text). */
function safeField(name: string): string {
  return /^[a-z_][a-z0-9_]{0,39}$/.test(name) ? name : 'body';
}

/**
 * Slice 1 (Lexy camera truth): `POST /presence`. Durations and counters only: `seq` rises within
 * one epoch, `absent_ms` is how long the absence has lasted. No time of day crosses machines.
 */
export function r1IntegrityPresenceSchema() {
  return z
    .object({
      booking_id: uuid,
      epoch,
      seq: z.number().refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_INT),
      face: z.enum(['present', 'absent', 'unknown']),
      faces: count(32),
      video: z.enum(['on', 'stalled', 'unknown']),
      why: z.enum(['ok', 'speaker_view', 'lag', 'stalled']),
      absent_ms: count(86_400_000),
      // Lexy vision PR 3: checked by the route only while the face mode is on (a switch change races
      // the watcher's 30 s re-bind, so with the mode off they are accepted as anything and dropped).
      episode: z.unknown().optional(),
      machine: z.unknown().optional(),
    })
    .strict();
}

/** Lexy vision PR 3: one face-absence episode of a socket epoch, and the watcher's machine id. */
export const R1_LEXY_PRESENCE_EPISODE = /^[0-9]{1,6}-[0-9]{1,6}$/;
export const R1_LEXY_PRESENCE_MACHINE = /^[a-z0-9]{1,32}$/;

/** The two PR 3 presence fields, as the route checks them while the face mode is on. */
export function r1LexyPresenceFaceFieldsSchema() {
  return z
    .object({
      episode: z.string().regex(R1_LEXY_PRESENCE_EPISODE).optional(),
      machine: z.string().regex(R1_LEXY_PRESENCE_MACHINE).optional(),
    })
    .strict();
}

/**
 * Lexy vision PR 3: `POST /presence/still-url`, one presence still per episode (live epochs only).
 * `sha256` is checked for shape only and never verified against the upload, as with the flag stills
 * (review N4: kept required because the watcher sends it; still-done checks the size bound and the
 * JPEG marker). The episode's epoch is checked against `epoch` by the route, after the fence.
 */
export function r1LexyPresenceStillUrlSchema() {
  return z
    .object({
      booking_id: uuid,
      epoch,
      episode: z.string().regex(R1_LEXY_PRESENCE_EPISODE),
      bytes: z.number().refine((value) => Number.isSafeInteger(value) && value >= 1 && value <= R1_INTEGRITY_MAX_STILL_BYTES),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .strict();
}

/** Lexy vision PR 3: `POST /presence/still-done`. */
export function r1LexyPresenceStillDoneSchema() {
  return z
    .object({
      booking_id: uuid,
      epoch,
      episode: z.string().regex(R1_LEXY_PRESENCE_EPISODE),
    })
    .strict();
}
