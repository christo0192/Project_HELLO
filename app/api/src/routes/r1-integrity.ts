/**
 * The integrity watcher's internal routes and the voice worker's intervention report (M044 S02),
 * mounted at `/api/internal/r1/integrity/v1` before recruiter auth, like the other internal routes
 * (the global per-IP limiter applies; a scoped JSON parser):
 *
 *   POST /bind                 watcher bearer   the booking's lease (epoch), what to watch and the
 *                                               spoken interventions to after-check (3.1, R8)
 *   POST /candidate-map        watcher bearer   who the candidate is (3.2)
 *   POST /flags                watcher bearer   store an observation; Lexy's ask gate (3.3)
 *   POST /flags/end            watcher bearer   end an open observation; Lexy's clear (3.4)
 *   POST /flags/after-check    watcher bearer   the after-check of an asked flag (3.5)
 *   POST /flags/still-url      watcher bearer   a presigned PUT for one evidence still (3.6)
 *   POST /flags/still-done     watcher bearer   the still is uploaded: verified and counted (3.6)
 *   POST /health               watcher bearer   counters per (booking, epoch) (3.7, ruling R3)
 *   GET  /live                 watcher bearer   bookings due within 10 minutes or in a call whose bot
 *                                               streams to the watcher (3.8)
 *   POST /intervention         WORKER bearer    what Lexy did about an ask (contracts 6)
 *   POST /presence             watcher bearer   the camera state, relayed to Lexy (slice 1)
 *   POST /presence/still-url   watcher bearer   a presigned PUT for ONE presence still per absence
 *                                               episode (Lexy vision PR 3)
 *   POST /presence/still-done  watcher bearer   that still is uploaded: verified (no database row)
 *   POST /scene/note           watcher bearer   a scene note (or its failure), relayed to Lexy on topic
 *                                               r1scene, never stored (vision bundle S2/S3)
 *   POST /scene/look           WORKER bearer    Lexy asks the watcher machine for a fresh note (S4)
 *   POST /scene/keep           WORKER bearer    Lexy used a note: the watcher uploads its frame (S5)
 *   POST /scene/still-url      watcher bearer   a presigned PUT for a kept note's frame (S6)
 *   POST /scene/still-done     watcher bearer   that frame is uploaded: verified, and the kept note is
 *                                               stored once in r1_integrity_scene_notes (S6, 0221)
 *
 * THE VISION BUNDLE ("she sees"; `R1_LEXY_VISION` off|staff|on, `R1_LEXY_SECOND_PERSON` and
 * `R1_LEXY_COMPLIMENTS` off|on, all read per request, all off by default). Every `/scene/*` route
 * answers 404 BEFORE authentication, having read nothing, while `R1_LEXY_VISION` or
 * `R1_LEXY_CAMERA_TRUTH` is off (or `R1_MEET_INTEGRITY`, as every route). A booking has vision when its
 * integrity mode is not off, the camera truth is effective for it, and `R1_LEXY_VISION` is `on` (or
 * `staff` and the booking is a staff trial); only then does the bind carry
 * `scene: {second_person: <R1_LEXY_SECOND_PERSON is on>}`. Nothing here is scored or shown on a staff
 * page, and no route reads the stored notes (owner ruling M11).
 *
 * RULES THAT HOLD FOR EVERY ROUTE
 *  - `R1_MEET_INTEGRITY` off (unset, `off` or malformed): 404 `{"error":"not_found"}` BEFORE anything
 *    else, having read nothing (a probe learns nothing). A booking whose effective mode is off is
 *    404 too.
 *  - Watcher bearer `R1_INTEGRITY_SERVICE_SECRET`: constant-time compare; unset or shorter than 32
 *    characters is 503 `integrity_auth_not_configured` (fail closed, as routes/voice-worker.ts); a
 *    missing or wrong bearer is 401 with no body. The worker's route uses the worker's EXISTING
 *    credential exactly as `/api/internal/r1/recording/*` does (`workerAuth`, routes/r1.ts).
 *  - Bodies are strict: an unknown or bad field is 400 `{"error":"invalid_request","field":"<name>"}`.
 *  - Every answer is `Cache-Control: no-store`. A database failure is 503 `service_unavailable`.
 *  - Writes are idempotent on their key (detection id; (session, flag8); (booking, epoch)).
 *  - An attempt whose recording is erased or asked to be erased refuses every write with 409
 *    `{"error":"erased"}` (decided in the database under a FOR SHARE lock on the recording row, 0173).
 *  - A live write of an old socket epoch is 409 `{"error":"stale_epoch"}`.
 *
 * Two answers the contract does not name, both 409 (reported to the orchestrator): `no_session` (a
 * flag for a booking whose attempt is not bound yet: there is no attempt to attach it to; the watcher
 * re-binds every 30 s until bind carries a session) and `no_recording` (a still for an attempt with
 * no recording row: there is no recording prefix whose retention and erase would remove it).
 *
 * POST-CALL FLAGS (M044 A4, ruling R15): `origin: post_call` is accepted only with the `job_id` of a
 * registered, RUNNING post-call job of the same booking (`r1_integrity_jobs`, 0174), else 409
 * `unknown_job`; it is reconciled with the live flags (lib/r1/meet/integrity/postcall.ts) and never
 * asks Lexy (`lexy: "none"`).
 *
 * Stills of post-call flags (ruling R21) come with `epoch: 0` and the job's `job_id`, and are accepted
 * only for a detection that running job's attempt stored.
 *
 * PINNING (M044 A4, `R1_MEET_PIN_CANDIDATE`, off by default and until Recall confirms it in writing):
 * the first `candidate` row of a booking's bot, while the booking holds a live bot, pins that
 * participant at Recall once, without waiting (lib/r1/meet/integrity/pin.ts).
 *
 * M044 S03 (ruling R17): a live flag that arrives open before its rule's `speak_after_s` is left
 * undecided and an `integrity_recheck` job is planned on the `r1-meet` queue for the moment the time is
 * up (integrity/recheck.ts); the queue is built on first use.
 *
 * LOGS: closed words only. Never an id, a time, a URL, a presigned URL or a measured value.
 */
import { timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { workerAuth } from './r1.js';
import { Queue } from '../lib/queue/index.js';
import { PgAdapter } from '../lib/queue/pg-adapter.js';
import { supabase } from '../lib/supabase.js';
import { createLogger } from '../lib/logger.js';
import { createR1LexyPresenceRelay, createR1MeetMediaPorts, type R1LexyPresenceRelay } from '../lib/r1/meet/media-ports.js';
import { createR1MeetStore } from '../lib/r1/meet/runtime-store.js';
import { r1MeetBotParticipantId } from '../lib/r1/meet/event-handler.js';
import { getR1MeetProfile, R1_MEET_DEFAULT_PROFILE_ID } from '../lib/r1/meet/profiles.js';
import {
  askR1Integrity,
  clearR1Integrity,
  type R1IntegrityLog,
  type R1IntegrityPush,
  type R1IntegrityRecheck,
} from '../lib/r1/meet/integrity/ask.js';
import { r1IntegrityRecheckViaQueue } from '../lib/r1/meet/integrity/recheck.js';
import {
  R1_INTEGRITY_RULESET_VERSION,
  R1_INTEGRITY_SETTINGS_INVALID,
  R1_LEXY_IDENTITY_RULE,
  R1_LEXY_PRESENCE_RULE,
  r1IntegrityRulesForWatcher,
  resolveR1IntegrityRules,
  type R1IntegrityRules,
} from '../lib/r1/meet/integrity/rules.js';
import {
  R1_INTEGRITY_LIVE_STATUSES,
  createR1IntegrityStore,
  isR1IntegrityStoreError,
  type R1IntegrityBooking,
  type R1IntegrityFlag,
  type R1IntegrityStore,
} from '../lib/r1/meet/integrity/store.js';
import {
  R1_MEET_INTEGRITY_POSTCALL_INVALID,
  R1_LEXY_CAMERA_TRUTH_INVALID,
  R1_LEXY_COMPLIMENTS_INVALID,
  R1_LEXY_FACE_EVERY_TIME_INVALID,
  R1_LEXY_SECOND_PERSON_INVALID,
  R1_LEXY_VISION_INVALID,
  R1_MEET_INTEGRITY_SWITCH_INVALID,
  r1IntegrityCaptureAllowed,
  r1IntegrityEffectiveMode,
  r1IntegrityPostcallSwitch,
  r1IntegritySwitch,
  r1LexyCameraTruthEffective,
  r1LexyCameraTruthSwitch,
  r1LexyFaceEveryTimeSwitch,
  r1LexyComplimentsSwitch,
  r1LexyFaceMode,
  r1LexyIdentityAnyOn,
  r1LexyIdentityModes,
  r1LexySecondPersonSwitch,
  r1LexyVisionEffective,
  r1LexyVisionSwitch,
  type R1IntegrityMode,
  type R1LexyCameraTruthSetting,
  type R1LexyFaceEveryTimeSetting,
  type R1LexyFaceMode,
  type R1LexyIdentityModes,
} from '../lib/r1/meet/integrity/switch.js';
import {
  R1_INTEGRITY_MAX_STILL_BYTES,
  r1IntegrityAfterCheckSchema,
  r1IntegrityBindSchema,
  r1IntegrityCandidateSchema,
  r1IntegrityEndSchema,
  r1IntegrityFieldOf,
  r1IntegrityFlagSchema,
  r1IntegrityHealthFieldOf,
  r1IntegrityHealthSchema,
  r1IntegrityInterventionSchema,
  r1IntegrityPresenceSchema,
  r1IntegrityStillDoneSchema,
  r1IntegrityStillUrlSchema,
  r1LexyPresenceFaceFieldsSchema,
  r1LexyPresenceIdentitySchema,
  r1LexyPresenceStillDoneSchema,
  r1LexyPresenceStillUrlSchema,
} from '../lib/r1/meet/integrity/wire.js';
import { createR1IntegrityJobsStore, type R1IntegrityJobsStore } from '../lib/r1/meet/integrity/jobs-store.js';
import { acceptR1PostCallFlag } from '../lib/r1/meet/integrity/postcall.js';
import {
  R1_MEET_PIN_CANDIDATE_INVALID,
  createR1PinRecallPort,
  pinR1IntegrityCandidate,
  r1MeetPinCandidateSwitch,
} from '../lib/r1/meet/integrity/pin.js';
import {
  r1LexySceneKeepSchema,
  r1LexySceneLookSchema,
  r1LexySceneNotePostSchema,
  r1LexyScenePacket,
  r1LexySceneStillDoneSchema,
  r1LexySceneStillUrlSchema,
  r1LexySceneWatcherAnswer,
  type R1LexySceneAsked,
} from '../lib/r1/meet/integrity/scene.js';
import { createR1IntegritySceneStore, type R1IntegritySceneStore } from '../lib/r1/meet/integrity/scene-store.js';
import { createR1WatchSceneClient, type R1WatchSceneClient } from '../lib/r1/meet/integrity/watch-client.js';
import { getR1RecordingConfig, type R1RecordingConfig } from '../lib/r1/recording/config.js';
import { isUnderPrefix, recordingPrefix } from '../lib/r1/recording/keys.js';
import { getR1RecordingStore } from '../lib/r1/recording/store-factory.js';
import type { R1ObjectStore } from '../lib/r1/recording/store.js';
import type { R1MeetParticipantEventRow } from '../lib/r1/meet/runtime-store.js';

const baseLogger = createLogger('r1-integrity');
const logger: R1IntegrityLog = Object.freeze({
  info: (meta: Parameters<R1IntegrityLog['info']>[0]) => baseLogger.info('unknown_event', meta),
  warn: (meta: Parameters<R1IntegrityLog['warn']>[0]) => baseLogger.warn('unknown_event', meta),
  error: (meta: Parameters<R1IntegrityLog['error']>[0]) => baseLogger.error('unknown_event', meta),
});

/** A still's presigned PUT lives this long. */
export const R1_INTEGRITY_STILL_URL_TTL_SEC = 300;
/** `GET /live`: a scheduled bot is listed from this long before it joins. */
export const R1_INTEGRITY_DUE_WINDOW_MS = 10 * 60_000;
export const R1_INTEGRITY_SECRET_MIN_LENGTH = 32;
export const R1_INTEGRITY_ROUTE_ERROR = 'r1_integrity_route_error';
/**
 * Contracts 1.6 R28: the bind answer's `rule_counts` could not be read. The bind itself stands (its
 * epoch is already raised); the answer leaves `rule_counts` out, which the watcher reads as none.
 */
export const R1_INTEGRITY_RULE_COUNTS_FAILED = 'r1_integrity_rule_counts_failed';

export interface R1IntegrityRouteDeps {
  readonly store?: R1IntegrityStore;
  readonly push?: R1IntegrityPush;
  /** The call's durable join and leave rows (production: the Meet store's). */
  readonly participantEvents?: (recallBotId: string) => Promise<readonly R1MeetParticipantEventRow[]>;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly log?: R1IntegrityLog;
  /** The worker's authentication; production is the shared `workerAuth` of routes/r1.ts. */
  readonly workerAuth?: RequestHandler;
  readonly recordingConfig?: () => R1RecordingConfig;
  /** The object store of an ENABLED recording config (production: the shared S3 store). */
  readonly objectStore?: (config: Extract<R1RecordingConfig, { enabled: true }>) => R1ObjectStore;
  /**
   * M044 S03 (ruling R17): plans the delayed ask re-check of a flag that arrived open before its
   * rule's `speak_after_s` (production: an `integrity_recheck` job on the `r1-meet` queue, the queue
   * built on first use).
   */
  readonly recheck?: R1IntegrityRecheck;
  /** M044 A4: the watcher job registry (post-call flags are accepted only from its running jobs). */
  readonly jobs?: R1IntegrityJobsStore;
  /** M044 A4: pin a participant at Recall (production: pin.ts over the Meet Recall client). Never throws. */
  readonly pin?: (botId: string, participantId: number) => Promise<unknown>;
  /** Slice 1 test seam: the presence relay (production: LiveKit server data, media-ports.ts). */
  readonly presenceRelay?: R1LexyPresenceRelay;
  /** Vision bundle test seam: the kept-note writer and the session's booking (0221). */
  readonly sceneStore?: R1IntegritySceneStore;
  /** Vision bundle test seam: the watcher's look and keep routes (production: watch-client.ts). */
  readonly watchScene?: R1WatchSceneClient;
}

/** Slice 1: closed log categories of the presence route. */
export const R1_LEXY_PRESENCE_RELAYED = 'r1_lexy_presence_relayed';
export const R1_LEXY_PRESENCE_DROPPED = 'r1_lexy_presence_dropped';
/**
 * Lexy identity speaks (A0, P3): a watcher `identity` that failed the strict schema while an identity
 * mode is on. The field is dropped and the presence is still relayed without it (never a 400: that
 * would silence the face-missing lines too).
 */
export const R1_LEXY_IDENTITY_DROPPED = 'r1_lexy_identity_dropped';
/**
 * Lexy vision PR 3: at most this many presence stills (distinct episodes) per booking and socket
 * epoch, counted on this machine (a bounded cache of `R1_LEXY_PRESENCE_STILL_CACHE_MAX` entries).
 */
export const R1_LEXY_PRESENCE_STILL_CAP = 200;
export const R1_LEXY_PRESENCE_STILL_CACHE_MAX = 512;

/** Vision bundle: closed log categories of the scene routes. */
export const R1_LEXY_SCENE_RELAYED = 'r1_lexy_scene_relayed';
export const R1_LEXY_SCENE_DROPPED = 'r1_lexy_scene_dropped';
export const R1_LEXY_SCENE_ASK = 'r1_lexy_scene_ask';
/** At most this many looks per session in any 60 s, counted on this machine (`capped` past it). */
export const R1_LEXY_SCENE_LOOK_CAP = 20;
export const R1_LEXY_SCENE_LOOK_WINDOW_MS = 60_000;
/** At most this many keeps per session, counted on this machine (`capped` past it). */
export const R1_LEXY_SCENE_KEEP_CAP = 60;
/** At most this many distinct kept frames per booking and socket epoch, on this machine (409 cap_reached). */
export const R1_LEXY_SCENE_STILL_CAP = 60;
/** Every scene cap map holds at most this many keys (the oldest goes first). */
export const R1_LEXY_SCENE_CACHE_MAX = 512;

class Answered extends Error {}

function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
}

function send(res: Response, status: number, body: Record<string, unknown>): void {
  noStore(res);
  res.status(status).json(body);
}

function invalid(res: Response, field: string): void {
  send(res, 400, { error: 'invalid_request', field });
}

function notFound(res: Response): void {
  send(res, 404, { error: 'not_found' });
}

/** Parse a body strictly, or answer 400 and throw `Answered`. */
function parse<T extends z.ZodType>(schema: T, body: unknown, res: Response): z.infer<T> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    invalid(res, r1IntegrityFieldOf(parsed.error));
    throw new Answered();
  }
  return parsed.data;
}

/** The watcher's constant-time bearer (see the header). */
export function r1IntegrityWatcherAuth(env: () => NodeJS.ProcessEnv): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const configured = env().R1_INTEGRITY_SERVICE_SECRET;
    if (typeof configured !== 'string' || configured.length < R1_INTEGRITY_SECRET_MIN_LENGTH) {
      send(res, 503, { error: 'integrity_auth_not_configured' });
      return;
    }
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
      noStore(res);
      res.status(401).end();
      return;
    }
    const supplied = Buffer.from(auth.slice(7), 'utf8');
    const expected = Buffer.from(configured, 'utf8');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      noStore(res);
      res.status(401).end();
      return;
    }
    next();
  };
}

export function createR1IntegrityInternalRouter(deps: R1IntegrityRouteDeps = {}): Router {
  const router = Router();
  const store = deps.store ?? createR1IntegrityStore(supabase);
  const push = deps.push ?? createR1MeetMediaPorts(supabase).push;
  const participantEvents = deps.participantEvents
    ?? ((botId: string) => createR1MeetStore(supabase).participantEvents(botId));
  const env = (): NodeJS.ProcessEnv => deps.env ?? process.env;
  const now = deps.now ?? ((): number => Date.now());
  const log: R1IntegrityLog = deps.log ?? logger;
  const recordingConfig = deps.recordingConfig ?? ((): R1RecordingConfig => getR1RecordingConfig());
  const objectStoreFor = deps.objectStore ?? getR1RecordingStore;
  let queue: Queue | null = null;
  const recheck = deps.recheck ?? r1IntegrityRecheckViaQueue(() =>
    (queue ??= new Queue(new PgAdapter(supabase as unknown as SupabaseClient), { defaultMaxAttempts: 5 })));
  const askDeps = { store, push, now, log, recheck };
  const jobs = deps.jobs ?? createR1IntegrityJobsStore(supabase);
  const pinRecall = deps.pin === undefined ? createR1PinRecallPort() : null;
  const pin = deps.pin
    ?? ((botId: string, participantId: number) => pinR1IntegrityCandidate({ recall: pinRecall!, log }, botId, participantId));

  const presenceRelay = deps.presenceRelay ?? createR1LexyPresenceRelay({ now });
  const sceneStore = deps.sceneStore ?? createR1IntegritySceneStore(supabase);
  const watchScene = deps.watchScene ?? createR1WatchSceneClient({ env });

  /** Vision bundle: `R1_LEXY_VISION` now, with its alert. */
  function visionSetting() {
    const value = r1LexyVisionSwitch(env());
    if (value.invalid) log.error({ error_category: R1_LEXY_VISION_INVALID });
    return value.setting;
  }

  /** Vision bundle: `R1_LEXY_SECOND_PERSON` now, with its alert. */
  function secondPersonOn(): boolean {
    const value = r1LexySecondPersonSwitch(env());
    if (value.invalid) log.error({ error_category: R1_LEXY_SECOND_PERSON_INVALID });
    return value.setting === 'on';
  }

  /** Vision bundle: `R1_LEXY_COMPLIMENTS` now, with its alert. */
  function complimentsOn(): boolean {
    const value = r1LexyComplimentsSwitch(env());
    if (value.invalid) log.error({ error_category: R1_LEXY_COMPLIMENTS_INVALID });
    return value.setting === 'on';
  }

  /** Whether one booking has vision now (its integrity mode, its camera truth and R1_LEXY_VISION). */
  function visionFor(booking: R1IntegrityBooking): boolean {
    if (r1IntegrityEffectiveMode(setting(), booking.staffTrial) === 'off') return false;
    const cameraTruthOn = r1LexyCameraTruthEffective(cameraTruth(), booking.staffTrial);
    return cameraTruthOn && r1LexyVisionEffective(visionSetting(), booking.staffTrial, true);
  }

  /** Slice 1: `R1_LEXY_CAMERA_TRUTH` now, with its alert. */
  function cameraTruth(): R1LexyCameraTruthSetting {
    const value = r1LexyCameraTruthSwitch(env());
    if (value.invalid) log.error({ error_category: R1_LEXY_CAMERA_TRUTH_INVALID });
    return value.setting;
  }

  /** Lexy vision PR 3: `R1_LEXY_FACE_EVERY_TIME` now, with its alert. */
  function faceEveryTime(): R1LexyFaceEveryTimeSetting {
    const value = r1LexyFaceEveryTimeSwitch(env());
    if (value.invalid) log.error({ error_category: R1_LEXY_FACE_EVERY_TIME_INVALID });
    return value.setting;
  }

  /**
   * One booking's camera truth and face mode (read once per request). Both switches are ALWAYS read,
   * so an invalid face setting raises its alert even while the camera truth is not in effect (it is
   * then off either way).
   */
  function lexySight(staffTrial: boolean): { cameraTruth: boolean; faceMode: R1LexyFaceMode } {
    const cameraTruthOn = r1LexyCameraTruthEffective(cameraTruth(), staffTrial);
    return { cameraTruth: cameraTruthOn, faceMode: r1LexyFaceMode(faceEveryTime(), staffTrial, cameraTruthOn) };
  }

  /**
   * Lexy identity speaks (A0): one booking's three identity modes (read once per request; every switch
   * is ALWAYS read, so an invalid one raises its alert whatever the camera truth).
   */
  function identityModes(staffTrial: boolean, cameraTruthOn: boolean, mode: R1IntegrityMode): R1LexyIdentityModes {
    return r1LexyIdentityModes(staffTrial, cameraTruthOn, {
      source: env(),
      integrityMode: mode,
      onInvalid: (category) => log.error({ error_category: category }),
    });
  }

  /**
   * An episode belongs to its own socket epoch (`<epoch>-<n>`, the watcher's `f"{epoch}-{n}"`): its
   * first number must equal the body's epoch, or the answer is 400 `episode`. Checked after the
   * fence, so a stale epoch is still 409 `stale_epoch`.
   */
  function episodeOfEpoch(episode: string, epochValue: number, res: Response): void {
    if (Number(episode.slice(0, episode.indexOf('-'))) !== epochValue) {
      invalid(res, 'episode');
      throw new Answered();
    }
  }

  /** The master switch's setting, with its alert. */
  function setting() {
    const value = r1IntegritySwitch(env());
    if (value.invalid) log.error({ error_category: R1_MEET_INTEGRITY_SWITCH_INVALID });
    return value.setting;
  }

  // The switch first: off answers 404 having read nothing, before any authentication.
  router.use((_req: Request, res: Response, next: NextFunction) => {
    if (setting() === 'off') {
      notFound(res);
      return;
    }
    next();
  });

  const watcher = r1IntegrityWatcherAuth(env);
  const worker = deps.workerAuth ?? workerAuth;

  /** The rules now, with the one alert when the stored settings fell back. */
  async function rules(): Promise<R1IntegrityRules> {
    const resolved = resolveR1IntegrityRules(await store.storedRules());
    if (resolved.invalid !== 'none') log.error({ error_category: R1_INTEGRITY_SETTINGS_INVALID, error_type: resolved.invalid });
    return resolved.rules;
  }

  /** The booking and its effective mode, or 404 (unknown, or its mode is off). */
  async function bookingOf(bookingId: string, res: Response): Promise<{ booking: R1IntegrityBooking; mode: Exclude<R1IntegrityMode, 'off'> }> {
    const booking = await store.booking(bookingId);
    const mode = booking === null ? 'off' : r1IntegrityEffectiveMode(setting(), booking.staffTrial);
    if (booking === null || mode === 'off') {
      notFound(res);
      throw new Answered();
    }
    return { booking, mode };
  }

  /** The epoch fence of a follow-up write (the database fences inserts itself). */
  async function fence(booking: R1IntegrityBooking, epoch: number, res: Response): Promise<void> {
    const lease = await store.binding(booking.id);
    if (lease === null || lease.epoch !== epoch || lease.recallBotId !== booking.recallBotId) {
      send(res, 409, { error: 'stale_epoch' });
      throw new Answered();
    }
  }

  /** The flag of a detection, which must belong to the booking, or 404. */
  async function flagOf(booking: R1IntegrityBooking, detectionId: string, res: Response): Promise<R1IntegrityFlag> {
    const flag = await store.flagByDetection(detectionId);
    if (flag === null || flag.bookingId !== booking.id) {
      notFound(res);
      throw new Answered();
    }
    return flag;
  }

  /** One route's handler: closed answers for `Answered` and store failures. */
  function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
      fn(req, res).catch((error: unknown) => {
        if (error instanceof Answered) return;
        if (isR1IntegrityStoreError(error)) {
          log.error({ error_category: R1_INTEGRITY_ROUTE_ERROR, error_type: error.code });
          if (!res.headersSent) send(res, 503, { error: 'service_unavailable' });
          return;
        }
        next(error);
      });
    };
  }

  // ── 3.1 bind ─────────────────────────────────────────────────────────────
  router.post('/bind', watcher, handle(async (req, res) => {
    const body = parse(r1IntegrityBindSchema(), req.body, res);
    const { booking, mode } = await bookingOf(body.booking_id, res);
    if (booking.recallBotId === null || !(R1_INTEGRITY_LIVE_STATUSES as readonly string[]).includes(booking.status)) {
      notFound(res);
      return;
    }
    const bound = await store.bind({
      bookingId: booking.id,
      recallBotId: booking.recallBotId,
      newSocket: body.new_socket === true,
      epoch: body.epoch ?? null,
      nowIso: new Date(now()).toISOString(),
    });
    if (bound.status === 'stale_epoch') return send(res, 409, { error: 'stale_epoch' });
    if (bound.status !== 'ok') return invalid(res, 'new_socket');
    const [current, map, events, spoken, ruleCounts] = await Promise.all([
      rules(),
      store.candidateMap(booking.id, booking.recallBotId),
      participantEvents(booking.recallBotId),
      // Ruling R8: the current attempt's spoken interventions, for the watcher's after-checks.
      booking.sessionId === null ? Promise.resolve([]) : store.spokenInterventions(booking.sessionId),
      // Contracts 1.6 R28 / 1.7 R33: live flags per rule of the earlier socket epochs (the per-call cap
      // survives a reconnect), read ONLY on a reconnect (a new socket above epoch 1): the watcher reads
      // the field only when it builds a pipeline, and re-binds every 30 s. A failed read leaves the field
      // out with one closed alert; the bind stands.
      body.new_socket !== true || bound.epoch <= 1 ? Promise.resolve(null) : store.ruleCounts(booking.id, bound.epoch).catch((error: unknown) => {
        if (!isR1IntegrityStoreError(error)) throw error;
        log.error({ error_category: R1_INTEGRITY_RULE_COUNTS_FAILED, error_type: error.code });
        return null;
      }),
    ]);
    const postcall = r1IntegrityPostcallSwitch(env());
    if (postcall.invalid) log.error({ error_category: R1_MEET_INTEGRITY_POSTCALL_INVALID });
    const sight = lexySight(booking.staffTrial);
    const identity = identityModes(booking.staffTrial, sight.cameraTruth, mode);
    send(res, 200, {
      booking_id: booking.id,
      epoch: bound.epoch,
      recall_bot_id: booking.recallBotId,
      // The bot's own participant by the Meet lane's rule, without its Recall in-call bound.
      bot_participant_id: r1MeetBotParticipantId(events, null),
      session_id: booking.sessionId,
      round_id: booking.roundId,
      mode,
      video: booking.videoSource === 'candidate',
      capture: r1IntegrityCaptureAllowed(mode, booking.staffTrial),
      postcall: postcall.on,
      ruleset_version: R1_INTEGRITY_RULESET_VERSION,
      rules: r1IntegrityRulesForWatcher(current),
      candidate_map: map.map((row) => ({
        participant_id: row.participantId,
        role: row.role,
        decided_by: row.decidedBy,
        at: new Date(Date.parse(row.at)).toISOString(),
      })),
      interventions: spoken.map((row) => ({
        flag8: row.flag8,
        rule_id: row.ruleId,
        spoken_at: new Date(Date.parse(row.spokenAt)).toISOString(),
      })),
      ...(ruleCounts === null ? {} : { rule_counts: ruleCounts }),
      // Slice 1: the field exists only when R1_LEXY_CAMERA_TRUTH is effective for this booking.
      ...(sight.cameraTruth ? { presence: true } : {}),
      // Lexy vision PR 3: only while the face mode is not off (else the answer is byte-identical).
      ...(sight.faceMode === 'off' ? {} : {
        face_every_time: {
          mode: sight.faceMode,
          presence_ms: R1_LEXY_PRESENCE_RULE.interval_ms,
          presence_rule: { ...R1_LEXY_PRESENCE_RULE },
        },
      }),
      // Vision bundle S1: only while vision is effective for the booking (else byte-identical).
      ...(sight.cameraTruth && visionFor(booking) ? { scene: { second_person: secondPersonOn() } } : {}),
      // Lexy identity speaks (A0, contract 0.3): only while an identity mode is not off (else the
      // answer is byte-identical). The rule is the code-only constant; no database read is added.
      ...(r1LexyIdentityAnyOn(identity) ? {
        identity: {
          v: 1,
          face: identity.face,
          voice: identity.voice,
          lips: identity.lips,
          rule: { ...R1_LEXY_IDENTITY_RULE },
        },
      } : {}),
    });
  }));

  // ── 3.2 candidate-map ────────────────────────────────────────────────────
  router.post('/candidate-map', watcher, handle(async (req, res) => {
    const body = parse(r1IntegrityCandidateSchema(now), req.body, res);
    const { booking } = await bookingOf(body.booking_id, res);
    if (booking.recallBotId === null) return notFound(res);
    // Idempotent: the same decision again (the participant's latest row) writes nothing.
    const map = await store.candidateMap(booking.id, booking.recallBotId);
    const latest = map.find((row) => row.participantId === body.participant_id);
    if (latest !== undefined && latest.role === body.role && latest.decidedBy === body.decided_by
        && Date.parse(latest.at) === Date.parse(body.at)) {
      await fence(booking, body.epoch, res);
      return send(res, 200, { ok: true });
    }
    const answer = await store.insertCandidate({
      bookingId: booking.id,
      recallBotId: booking.recallBotId,
      sessionId: booking.sessionId,
      epoch: body.epoch,
      row: { participantId: body.participant_id, role: body.role, decidedBy: body.decided_by, at: body.at },
    });
    if (answer !== 'ok') return send(res, 409, { error: answer });
    send(res, 200, { ok: true });
    // M044 A4: the map's FIRST candidate of this bot, while the bot is live: pin it once (never awaited).
    if (body.role === 'candidate' && !map.some((row) => row.role === 'candidate')
        && (R1_INTEGRITY_LIVE_STATUSES as readonly string[]).includes(booking.status)) {
      const pinning = r1MeetPinCandidateSwitch(env());
      if (pinning.invalid) log.error({ error_category: R1_MEET_PIN_CANDIDATE_INVALID });
      if (pinning.on) void pin(booking.recallBotId, body.participant_id).catch(() => undefined);
    }
  }));

  // ── 3.3 flags ────────────────────────────────────────────────────────────
  router.post('/flags', watcher, handle(async (req, res) => {
    const body = parse(r1IntegrityFlagSchema(now), req.body, res);
    const { booking, mode } = await bookingOf(body.booking_id, res);
    // Ruling R15: post-call flags come only from a registered, running post-call job of this booking.
    if (body.origin === 'post_call') {
      if (body.job_id === undefined) return send(res, 409, { error: 'unknown_job' });
      const answer = await acceptR1PostCallFlag({ jobs, store }, {
        booking,
        mode,
        flag: {
          jobId: body.job_id,
          detectionId: body.detection_id,
          ruleId: body.rule_id,
          ruleVersion: body.rule_version,
          engine: body.engine,
          participantRole: body.participant_role,
          participantId: body.participant_id,
          startedAt: body.started_at,
          endedAt: body.ended_at,
          measured: body.measured,
          thresholds: body.thresholds,
          vlmVerdict: body.vlm_verdict,
        },
      });
      if (answer.status === 'detection_conflict') return invalid(res, 'detection_id');
      if (answer.status !== 'ok') return send(res, 409, { error: answer.status });
      // Contracts 3.3: a post-call flag never triggers Lexy. R36: `stills: false` only when the detection
      // was not recorded on the flag (the watcher then sends none of its stills); absent otherwise.
      return send(res, 200, {
        flag_id: answer.flagId,
        flag8: answer.flag8,
        lexy: 'none',
        ...(answer.stills === false ? { stills: false } : {}),
      });
    }
    if (booking.sessionId === null || booking.roundId === null) return send(res, 409, { error: 'no_session' });
    const current = await rules();
    const stored = await store.insertFlag({
      sessionId: booking.sessionId,
      roundId: booking.roundId,
      bookingId: booking.id,
      origin: body.origin,
      detectionId: body.detection_id,
      epoch: body.epoch,
      ruleId: body.rule_id,
      ruleVersion: body.rule_version,
      engine: body.engine,
      participantRole: body.participant_role,
      participantId: body.participant_id,
      mode,
      startedAt: body.started_at,
      endedAt: body.ended_at,
      measured: body.measured,
      thresholds: body.thresholds,
      vlmVerdict: body.vlm_verdict,
    });
    if (!('flag' in stored)) return send(res, 409, { error: stored.status });
    // A detection id another booking already used is never answered with that booking's flag.
    if (stored.flag.bookingId !== booking.id) return invalid(res, 'detection_id');
    const lexy = await askR1Integrity(askDeps, {
      flag: stored.flag,
      created: stored.status === 'created',
      booking,
      rule: current[stored.flag.ruleId],
    });
    send(res, 200, { flag_id: stored.flag.id, flag8: stored.flag.flag8, lexy });
  }));

  // ── 3.4 flags/end ────────────────────────────────────────────────────────
  router.post('/flags/end', watcher, handle(async (req, res) => {
    const body = parse(r1IntegrityEndSchema(now), req.body, res);
    const { booking } = await bookingOf(body.booking_id, res);
    await fence(booking, body.epoch, res);
    const flag = await flagOf(booking, body.detection_id, res);
    if (Date.parse(body.ended_at) < Date.parse(flag.startedAt)) return invalid(res, 'ended_at');
    // Ending twice is a no-op: the answer says what the first end did.
    if (flag.endedAt !== null) return send(res, 200, { lexy: flag.lexyClearedAt !== null ? 'cleared' : 'none' });
    const ended = await store.endFlag(flag.id, body.ended_at, body.measured);
    const after = (await store.flagByDetection(body.detection_id)) ?? flag;
    if (!ended) return send(res, 200, { lexy: after.lexyClearedAt !== null ? 'cleared' : 'none' });
    send(res, 200, { lexy: await clearR1Integrity(askDeps, { flag: after, booking }) });
  }));

  // ── 3.5 flags/after-check ────────────────────────────────────────────────
  router.post('/flags/after-check', watcher, handle(async (req, res) => {
    const body = parse(r1IntegrityAfterCheckSchema(), req.body, res);
    const { booking } = await bookingOf(body.booking_id, res);
    await fence(booking, body.epoch, res);
    const flag = await store.flagByBookingFlag8(booking.id, body.flag8);
    if (flag === null) return notFound(res);
    const answer = await store.recordAfterCheck({
      flag,
      check: { afterCheck: body.after_check, livenessResponse: body.liveness_response, at: new Date(now()).toISOString() },
    });
    if (answer === 'erased') return send(res, 409, { error: 'erased' });
    send(res, 200, { ok: true });
  }));

  // ── 3.6 evidence stills ──────────────────────────────────────────────────
  /** The still's key inside the attempt's recording prefix, and the store, or an answer. */
  async function stillTarget(flag: R1IntegrityFlag, n: number, res: Response): Promise<{ key: string; objects: R1ObjectStore }> {
    const recording = await store.recording(flag.sessionId);
    if (recording === null) {
      send(res, 409, { error: 'no_recording' });
      throw new Answered();
    }
    if (recording.status === 'deleted' || recording.deleteRequested) {
      send(res, 409, { error: 'erased' });
      throw new Answered();
    }
    const config = recordingConfig();
    const prefix = recordingPrefix(flag.roundId, flag.sessionId);
    if (!config.enabled || recording.bucket !== config.s3.bucket || recording.prefix !== prefix) {
      send(res, 503, { error: 'storage_unavailable' });
      throw new Answered();
    }
    const key = `${prefix}integrity/${flag.id}-${n}.jpg`;
    if (!isUnderPrefix(key, prefix)) {
      send(res, 503, { error: 'storage_unavailable' });
      throw new Answered();
    }
    return { key, objects: objectStoreFor(config) };
  }

  /**
   * The flag a still belongs to. Live (epoch >= 1): the socket's fence, then the flag of the detection.
   * Post-call (ruling R21: epoch 0 and the job id): the job must be a registered, running post-call job
   * of this booking (else 409 unknown_job), and the detection one that job's attempt stored: a
   * post-call flag of its own, or the live flag it was linked to.
   */
  async function stillFlag(booking: R1IntegrityBooking, body: { epoch: number; job_id?: string; detection_id: string }, res: Response): Promise<R1IntegrityFlag> {
    if (body.epoch !== 0 || body.job_id === undefined) {
      await fence(booking, body.epoch, res);
      return flagOf(booking, body.detection_id, res);
    }
    const job = await jobs.get(body.job_id);
    if (job === null || job.kind !== 'post_call' || job.status !== 'running' || job.bookingId !== booking.id) {
      send(res, 409, { error: 'unknown_job' });
      throw new Answered();
    }
    const row = (await jobs.sessionFlags(job.sessionId)).find((candidate) => candidate.postCallDetectionId === body.detection_id
      || (candidate.origin === 'post_call' && candidate.detectionId === body.detection_id));
    const flag = row === undefined ? null : await store.flagByDetection(row.detectionId);
    if (flag === null || flag.sessionId !== job.sessionId) {
      notFound(res);
      throw new Answered();
    }
    return flag;
  }

  router.post('/flags/still-url', watcher, handle(async (req, res) => {
    const body = parse(r1IntegrityStillUrlSchema(), req.body, res);
    const { booking } = await bookingOf(body.booking_id, res);
    const flag = await stillFlag(booking, body, res);
    const { key, objects } = await stillTarget(flag, body.n, res);
    let url: string;
    try {
      url = await objects.presignPut(key, R1_INTEGRITY_STILL_URL_TTL_SEC, 'image/jpeg');
    } catch {
      log.error({ error_category: R1_INTEGRITY_ROUTE_ERROR, error_type: 'still_presign' });
      return send(res, 503, { error: 'storage_unavailable' });
    }
    // Secret-class: the URL is in this answer only, never logged.
    send(res, 200, { put_url: url, headers: { 'content-type': 'image/jpeg' } });
  }));

  router.post('/flags/still-done', watcher, handle(async (req, res) => {
    const body = parse(r1IntegrityStillDoneSchema(), req.body, res);
    const { booking } = await bookingOf(body.booking_id, res);
    const flag = await stillFlag(booking, body, res);
    let target: { key: string; objects: R1ObjectStore };
    try {
      target = await stillTarget(flag, body.n, res);
    } catch (error) {
      // Erased meanwhile: the still may have landed after the prefix purge; remove it now.
      if (error instanceof Answered && res.statusCode === 409) await removeStillQuietly(flag, body.n);
      throw error;
    }
    const verdict = (await verifyStill(target.objects, target.key)).state;
    if (verdict !== 'ok') {
      if (verdict === 'bad') await target.objects.remove([target.key]).catch(() => undefined);
      return invalid(res, 'n');
    }
    await store.markStill(flag.id, body.n);
    send(res, 200, { ok: true });
  }));

  /** Best effort: the still of an erased attempt, if the recording store is configured. */
  async function removeStillQuietly(flag: R1IntegrityFlag, n: number): Promise<void> {
    try {
      const config = recordingConfig();
      if (!config.enabled) return;
      const prefix = recordingPrefix(flag.roundId, flag.sessionId);
      await objectStoreFor(config).remove([`${prefix}integrity/${flag.id}-${n}.jpg`]);
    } catch {
      log.warn({ error_category: R1_INTEGRITY_ROUTE_ERROR, error_type: 'still_remove' });
    }
  }

  // ── 3.7 health ───────────────────────────────────────────────────────────
  router.post('/health', watcher, handle(async (req, res) => {
    // Anything wrong inside `identity_stats` answers 400 `identity_stats` (A0, P8).
    const parsedHealth = r1IntegrityHealthSchema().safeParse(req.body ?? {});
    if (!parsedHealth.success) return invalid(res, r1IntegrityHealthFieldOf(parsedHealth.error));
    const body = parsedHealth.data;
    const { booking } = await bookingOf(body.booking_id, res);
    const { booking_id: _booking, epoch, ...fields } = body;
    const answer = await store.upsertHealth({
      bookingId: booking.id,
      epoch,
      sessionId: booking.sessionId,
      fields: fields as Record<string, string | number | Readonly<Record<string, unknown>>>,
      nowIso: new Date(now()).toISOString(),
    });
    if (answer !== 'ok') return send(res, 409, { error: answer });
    send(res, 200, { ok: true });
  }));

  // ── 3.8 live ─────────────────────────────────────────────────────────────
  // M044 A5: only a booking whose attached bot streams to the watcher (0175 `watch_stream`, written when
  // Recall made the bot) keeps the watcher awake; a due bot was made at booking time, so the same row
  // says it will stream. A bot made with integrity off, or whose stream Recall refused, is never listed.
  // ── slice 1: presence (Lexy camera truth) ────────────────────────────────
  // Nothing is stored: one reliable server data packet to the session room's agent, or nothing.
  router.post('/presence', (_req: Request, res: Response, next: NextFunction) => {
    if (cameraTruth() === 'off') return notFound(res);
    next();
  }, watcher, handle(async (req, res) => {
    const body = parse(r1IntegrityPresenceSchema(), req.body, res);
    const { booking, mode } = await bookingOf(body.booking_id, res);
    // Every 404 here is final for the socket (the bind refuses the same bookings); a booking whose
    // attempt has no session yet is "not yet": 409 no_session, as for flags, and the watcher holds.
    const sight = lexySight(booking.staffTrial);
    // PR 3: with the face mode on, `episode` and `machine` are checked and relayed; with it off they
    // are accepted as anything and dropped (never a 400: a switch change races the 30 s re-bind).
    let faceFields: { episode?: string; machine?: string } = {};
    if (sight.faceMode !== 'off') {
      faceFields = parse(r1LexyPresenceFaceFieldsSchema(), {
        ...(body.episode === undefined ? {} : { episode: body.episode }),
        ...(body.machine === undefined ? {} : { machine: body.machine }),
      }, res);
    }
    // Lexy identity speaks (A0, P3): with every identity mode off, `identity` is accepted as anything
    // and dropped; with any on (whatever the face mode) it is checked strictly, and a bad one is
    // dropped with one closed warn while the rest of the post goes on.
    const identityMode = identityModes(booking.staffTrial, sight.cameraTruth, mode);
    let identity: z.infer<ReturnType<typeof r1LexyPresenceIdentitySchema>> | undefined;
    if (r1LexyIdentityAnyOn(identityMode) && body.identity !== undefined) {
      const parsedIdentity = r1LexyPresenceIdentitySchema().safeParse(body.identity);
      if (parsedIdentity.success) identity = parsedIdentity.data;
      else log.warn({ error_category: R1_LEXY_IDENTITY_DROPPED });
    }
    if (!sight.cameraTruth
      || booking.recallBotId === null
      || !(R1_INTEGRITY_LIVE_STATUSES as readonly string[]).includes(booking.status)) {
      return notFound(res);
    }
    await fence(booking, body.epoch, res);
    if (faceFields.episode !== undefined) episodeOfEpoch(faceFields.episode, body.epoch, res);
    if (booking.sessionId === null) return send(res, 409, { error: 'no_session' });
    const outcome = await presenceRelay.relay(booking.id, booking.sessionId, {
      epoch: body.epoch,
      seq: body.seq,
      face: body.face,
      faces: body.faces,
      video: body.video,
      why: body.why,
      absent_ms: body.absent_ms,
      ...(sight.faceMode === 'off' ? {} : {
        face_every_time: { face_mode: sight.faceMode, episode: faceFields.episode ?? null, machine: faceFields.machine ?? null },
      }),
      ...(identity === undefined ? {} : {
        identity: { ...identity, modes: { face: identityMode.face, voice: identityMode.voice, lips: identityMode.lips } },
      }),
    });
    if (outcome === 'relayed') {
      // The first packet of each socket epoch is the proof it reached the room (no per-beat line).
      if (body.seq === 1) log.info({ error_category: R1_LEXY_PRESENCE_RELAYED, error_type: body.face });
    } else if (body.seq <= 2 || body.seq % 12 === 0) {
      // Never a broadcast: no agent known (or no room) drops the packet; about once a minute at most.
      log.warn({ error_category: R1_LEXY_PRESENCE_DROPPED, error_type: outcome });
    }
    send(res, 200, { relayed: outcome === 'relayed' });
  }));

  // ── Lexy vision PR 3: one presence still per absence episode ────────────────
  // The 5 s flag may never fire for a short absence, so the watcher may keep ONE still of each face
  // episode, under the attempt's recording prefix (the erase purges it). No database row: the key is
  // derived from the episode (PR 8 joins it to the utterances' episode_id). Requires the face mode not
  // off, the bind's `capture` permission and the live epoch; at most R1_LEXY_PRESENCE_STILL_CAP per
  // booking and epoch. The URL is in the answer only, never logged.
  const presenceStills = new Map<string, Set<string>>();

  /** Counts one episode against the cap; false when the cap is reached (a known episode never is). */
  function presenceStillAllowed(bookingId: string, epochValue: number, episode: string): boolean {
    const key = `${bookingId}:${epochValue}`;
    let episodes = presenceStills.get(key);
    if (episodes === undefined) {
      if (presenceStills.size >= R1_LEXY_PRESENCE_STILL_CACHE_MAX) {
        const oldest = presenceStills.keys().next().value;
        if (oldest !== undefined) presenceStills.delete(oldest);
      }
      episodes = new Set();
      presenceStills.set(key, episodes);
    }
    if (episodes.has(episode)) return true;
    if (episodes.size >= R1_LEXY_PRESENCE_STILL_CAP) return false;
    episodes.add(episode);
    return true;
  }

  /** The booking of a presence still, checked (face mode, capture, session, fence), or an answer. */
  async function presenceStillBooking(
    bookingId: string, epochValue: number, episode: string, res: Response,
  ): Promise<R1IntegrityBooking & { sessionId: string; roundId: string }> {
    const { booking, mode } = await bookingOf(bookingId, res);
    if (lexySight(booking.staffTrial).faceMode === 'off' || !r1IntegrityCaptureAllowed(mode, booking.staffTrial)) {
      notFound(res);
      throw new Answered();
    }
    // As /presence: the fence first, then the episode's epoch (400 `episode`), then a booking whose
    // attempt has no session (or round) yet is "not yet", 409 no_session (never a 404, which the
    // watcher reads as final for the socket).
    await fence(booking, epochValue, res);
    episodeOfEpoch(episode, epochValue, res);
    if (booking.sessionId === null || booking.roundId === null) {
      send(res, 409, { error: 'no_session' });
      throw new Answered();
    }
    return booking as R1IntegrityBooking & { sessionId: string; roundId: string };
  }

  /** The presence still's key inside the attempt's recording prefix, and the store, or an answer. */
  async function presenceStillTarget(sessionId: string, roundId: string, episode: string, res: Response): Promise<{ key: string; objects: R1ObjectStore }> {
    const recording = await store.recording(sessionId);
    if (recording === null) {
      send(res, 409, { error: 'no_recording' });
      throw new Answered();
    }
    if (recording.status === 'deleted' || recording.deleteRequested) {
      send(res, 409, { error: 'erased' });
      throw new Answered();
    }
    const config = recordingConfig();
    const prefix = recordingPrefix(roundId, sessionId);
    if (!config.enabled || recording.bucket !== config.s3.bucket || recording.prefix !== prefix) {
      send(res, 503, { error: 'storage_unavailable' });
      throw new Answered();
    }
    const key = `${prefix}integrity/presence-${episode}.jpg`;
    if (!isUnderPrefix(key, prefix)) {
      send(res, 503, { error: 'storage_unavailable' });
      throw new Answered();
    }
    return { key, objects: objectStoreFor(config) };
  }

  /** Before authentication, as /presence: 404 having read nothing while either Lexy switch is off. */
  function presenceStillGate(_req: Request, res: Response, next: NextFunction): void {
    if (cameraTruth() === 'off' || faceEveryTime() === 'off') return notFound(res);
    next();
  }

  router.post('/presence/still-url', presenceStillGate, watcher, handle(async (req, res) => {
    const body = parse(r1LexyPresenceStillUrlSchema(), req.body, res);
    const booking = await presenceStillBooking(body.booking_id, body.epoch, body.episode, res);
    const { key, objects } = await presenceStillTarget(booking.sessionId, booking.roundId, body.episode, res);
    if (!presenceStillAllowed(booking.id, body.epoch, body.episode)) return send(res, 409, { error: 'cap_reached' });
    let url: string;
    try {
      url = await objects.presignPut(key, R1_INTEGRITY_STILL_URL_TTL_SEC, 'image/jpeg');
    } catch {
      log.error({ error_category: R1_INTEGRITY_ROUTE_ERROR, error_type: 'presence_still_presign' });
      return send(res, 503, { error: 'storage_unavailable' });
    }
    // Secret-class: the URL is in this answer only, never logged.
    send(res, 200, { put_url: url, headers: { 'content-type': 'image/jpeg' } });
  }));

  router.post('/presence/still-done', presenceStillGate, watcher, handle(async (req, res) => {
    const body = parse(r1LexyPresenceStillDoneSchema(), req.body, res);
    const booking = await presenceStillBooking(body.booking_id, body.epoch, body.episode, res);
    let target: { key: string; objects: R1ObjectStore };
    try {
      target = await presenceStillTarget(booking.sessionId, booking.roundId, body.episode, res);
    } catch (error) {
      // Erased meanwhile: the still may have landed after the prefix purge; remove it now.
      if (error instanceof Answered && res.statusCode === 409) {
        try {
          const config = recordingConfig();
          if (config.enabled) {
            await objectStoreFor(config).remove([`${recordingPrefix(booking.roundId, booking.sessionId)}integrity/presence-${body.episode}.jpg`]);
          }
        } catch {
          log.warn({ error_category: R1_INTEGRITY_ROUTE_ERROR, error_type: 'presence_still_remove' });
        }
      }
      throw error;
    }
    const verdict = (await verifyStill(target.objects, target.key)).state;
    if (verdict !== 'ok') {
      if (verdict === 'bad') await target.objects.remove([target.key]).catch(() => undefined);
      return invalid(res, 'episode');
    }
    send(res, 200, { ok: true });
  }));

  // ── Vision bundle ("she sees"): scene notes, looks, keeps and kept frames ─────────────────────
  /** Before authentication: 404 having read nothing while R1_LEXY_VISION or the camera truth is off. */
  function sceneGate(_req: Request, res: Response, next: NextFunction): void {
    if (cameraTruth() === 'off' || visionSetting() === 'off') return notFound(res);
    next();
  }

  /** True for a booking that holds a bot and is not over. */
  function isLive(booking: R1IntegrityBooking): boolean {
    return booking.recallBotId !== null && (R1_INTEGRITY_LIVE_STATUSES as readonly string[]).includes(booking.status);
  }

  // S2 -> S3: nothing is stored; one reliable server data packet to the session room's agent, or nothing.
  router.post('/scene/note', sceneGate, watcher, handle(async (req, res) => {
    const body = parse(r1LexySceneNotePostSchema(), req.body, res);
    const { booking } = await bookingOf(body.booking_id, res);
    // As /presence: every 404 is final for the socket; no session yet is "not yet" (409 no_session).
    if (!visionFor(booking) || !isLive(booking)) return notFound(res);
    await fence(booking, body.epoch, res);
    if (booking.sessionId === null) return send(res, 409, { error: 'no_session' });
    const packet = r1LexyScenePacket(body, { secondPerson: secondPersonOn(), compliments: complimentsOn() });
    const outcome = await presenceRelay.relayScene(booking.id, booking.sessionId, packet);
    if (outcome === 'relayed') {
      if (body.seq === 1) log.info({ error_category: R1_LEXY_SCENE_RELAYED, error_type: body.reason });
    } else if (body.seq <= 2 || body.seq % 12 === 0) {
      log.warn({ error_category: R1_LEXY_SCENE_DROPPED, error_type: outcome });
    }
    send(res, 200, { relayed: outcome === 'relayed' });
  }));

  /** A bounded map: the oldest key goes first once it holds R1_LEXY_SCENE_CACHE_MAX keys. */
  function boundedEntry<T>(map: Map<string, T>, key: string, fresh: () => T): T {
    let entry = map.get(key);
    if (entry === undefined) {
      if (map.size >= R1_LEXY_SCENE_CACHE_MAX) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      entry = fresh();
      map.set(key, entry);
    }
    return entry;
  }

  const sceneLooks = new Map<string, number[]>();
  const sceneKeeps = new Map<string, { n: number }>();

  /** Takes one slot of the session's look or keep cap; null when the cap is reached. The undo gives it back. */
  function sceneSlot(kind: 'look' | 'keep', sessionId: string): (() => void) | null {
    if (kind === 'look') {
      const at = now();
      const times = boundedEntry(sceneLooks, sessionId, () => [] as number[]);
      while (times.length > 0 && at - times[0]! >= R1_LEXY_SCENE_LOOK_WINDOW_MS) times.shift();
      if (times.length >= R1_LEXY_SCENE_LOOK_CAP) return null;
      times.push(at);
      return () => {
        const index = times.lastIndexOf(at);
        if (index >= 0) times.splice(index, 1);
      };
    }
    const count = boundedEntry(sceneKeeps, sessionId, () => ({ n: 0 }));
    if (count.n >= R1_LEXY_SCENE_KEEP_CAP) return null;
    count.n += 1;
    return () => { count.n = Math.max(0, count.n - 1); };
  }

  /**
   * S4/S5: the session's booking (one read beside the booking read), then the watcher machine of the
   * newest packet. Every outcome is 200 {asked, why?}; a session whose booking is not live, not bound or
   * without vision is `off`, and nothing is sent.
   */
  async function sceneAsk(
    kind: 'look' | 'keep',
    sessionId: string,
    machine: string,
    payload: (bookingId: string) => Record<string, unknown>,
  ): Promise<R1LexySceneAsked> {
    const off: R1LexySceneAsked = { asked: false, why: 'off' };
    const bookingId = await sceneStore.bookingIdOfSession(sessionId);
    if (bookingId === null) return off;
    const booking = await store.booking(bookingId);
    if (booking === null || booking.sessionId !== sessionId || !isLive(booking) || !visionFor(booking)) return off;
    const lease = await store.binding(booking.id);
    if (lease === null || lease.recallBotId !== booking.recallBotId) return off;
    const undo = sceneSlot(kind, sessionId);
    if (undo === null) return { asked: false, why: 'capped' };
    const reply = await watchScene.scene(machine, kind === 'look' ? '/v1/scene/look' : '/v1/scene/keep', payload(booking.id));
    if (!reply.sent) {
      undo(); // nothing was sent: the slot is not used
      return { asked: false, why: reply.reason === 'stale_machine' ? 'stale_machine' : 'unreachable' };
    }
    return r1LexySceneWatcherAnswer(kind, reply.reply);
  }

  function askAnswer(res: Response, answer: R1LexySceneAsked): void {
    if (!answer.asked) log.info({ error_category: R1_LEXY_SCENE_ASK, error_type: answer.why ?? 'none' });
    send(res, 200, answer.why === undefined ? { asked: answer.asked } : { asked: answer.asked, why: answer.why });
  }

  router.post('/scene/look', sceneGate, worker, handle(async (req, res) => {
    const body = parse(r1LexySceneLookSchema(), req.body, res);
    askAnswer(res, await sceneAsk('look', body.session_id, body.machine, (bookingId) => ({
      booking_id: bookingId, epoch: body.epoch, look_id: body.look_id,
    })));
  }));

  router.post('/scene/keep', sceneGate, worker, handle(async (req, res) => {
    const body = parse(r1LexySceneKeepSchema(), req.body, res);
    askAnswer(res, await sceneAsk('keep', body.session_id, body.machine, (bookingId) => ({
      booking_id: bookingId, epoch: body.epoch, note_id: body.note_id,
    })));
  }));

  // S6: a kept note's frame. As the presence stills, but WITHOUT the capture permission (the owner
  // allows frames of real candidates while vision is on); the key is under the recording prefix the
  // erase purges; at most R1_LEXY_SCENE_STILL_CAP distinct notes per booking and epoch on this machine.
  const sceneStills = new Map<string, Set<string>>();
  /** D3b: the kept notes this machine stored, per booking and epoch (the database is read too). */
  const sceneStored = new Map<string, Set<string>>();

  /**
   * D3: a note id belongs to its own socket epoch (`<epoch>-<n>`): its first number must equal the
   * body's epoch, or 400 `note_id`. As `episodeOfEpoch`, checked after the fence (a stale epoch is still
   * 409 `stale_epoch`) and before the recording, the stored notes or the object store are read or
   * anything is signed.
   */
  function noteOfEpoch(noteId: string, epochValue: number, res: Response): void {
    if (Number(noteId.slice(0, noteId.indexOf('-'))) !== epochValue) {
      invalid(res, 'note_id');
      throw new Answered();
    }
  }

  function sceneStillAllowed(bookingId: string, epochValue: number, noteId: string): boolean {
    const notes = boundedEntry(sceneStills, `${bookingId}:${epochValue}`, () => new Set<string>());
    if (notes.has(noteId)) return true;
    if (notes.size >= R1_LEXY_SCENE_STILL_CAP) return false;
    notes.add(noteId);
    return true;
  }

  /** The booking of a kept frame, checked (vision, fence, the note's epoch, session), or an answer. */
  async function sceneStillBooking(bookingId: string, epochValue: number, noteId: string, res: Response): Promise<R1IntegrityBooking & { sessionId: string; roundId: string }> {
    const { booking } = await bookingOf(bookingId, res);
    if (!visionFor(booking)) {
      notFound(res);
      throw new Answered();
    }
    await fence(booking, epochValue, res);
    noteOfEpoch(noteId, epochValue, res);
    if (booking.sessionId === null || booking.roundId === null) {
      send(res, 409, { error: 'no_session' });
      throw new Answered();
    }
    return booking as R1IntegrityBooking & { sessionId: string; roundId: string };
  }

  /** The frame's key: `<recording prefix>integrity/scene-<note_id>.jpg`, built from validated ids only. */
  function sceneStillKey(roundId: string, sessionId: string, noteId: string): string {
    return `${recordingPrefix(roundId, sessionId)}integrity/scene-${noteId}.jpg`;
  }

  async function sceneStillTarget(sessionId: string, roundId: string, noteId: string, res: Response): Promise<{ key: string; objects: R1ObjectStore }> {
    const recording = await store.recording(sessionId);
    if (recording === null) {
      send(res, 409, { error: 'no_recording' });
      throw new Answered();
    }
    if (recording.status === 'deleted' || recording.deleteRequested) {
      send(res, 409, { error: 'erased' });
      throw new Answered();
    }
    const config = recordingConfig();
    const prefix = recordingPrefix(roundId, sessionId);
    if (!config.enabled || recording.bucket !== config.s3.bucket || recording.prefix !== prefix) {
      send(res, 503, { error: 'storage_unavailable' });
      throw new Answered();
    }
    const key = sceneStillKey(roundId, sessionId, noteId);
    if (!isUnderPrefix(key, prefix)) {
      send(res, 503, { error: 'storage_unavailable' });
      throw new Answered();
    }
    return { key, objects: objectStoreFor(config) };
  }

  /** Best effort: the frame of an erased attempt, if the recording store is configured. */
  async function removeSceneStillQuietly(roundId: string, sessionId: string, noteId: string): Promise<void> {
    try {
      const config = recordingConfig();
      if (config.enabled) await objectStoreFor(config).remove([sceneStillKey(roundId, sessionId, noteId)]);
    } catch {
      log.warn({ error_category: R1_INTEGRITY_ROUTE_ERROR, error_type: 'scene_still_remove' });
    }
  }

  router.post('/scene/still-url', sceneGate, watcher, handle(async (req, res) => {
    const body = parse(r1LexySceneStillUrlSchema(), req.body, res);
    const booking = await sceneStillBooking(body.booking_id, body.epoch, body.note_id, res);
    const { key, objects } = await sceneStillTarget(booking.sessionId, booking.roundId, body.note_id, res);
    // D3b: a stored kept note's frame is never signed again (the append-only row describes it).
    if (sceneStored.get(`${booking.id}:${body.epoch}`)?.has(body.note_id)
      || await sceneStore.noteStored(booking.sessionId, body.note_id)) {
      return send(res, 409, { error: 'stored' });
    }
    if (!sceneStillAllowed(booking.id, body.epoch, body.note_id)) return send(res, 409, { error: 'cap_reached' });
    let url: string;
    try {
      url = await objects.presignPut(key, R1_INTEGRITY_STILL_URL_TTL_SEC, 'image/jpeg');
    } catch {
      log.error({ error_category: R1_INTEGRITY_ROUTE_ERROR, error_type: 'scene_still_presign' });
      return send(res, 503, { error: 'storage_unavailable' });
    }
    // Secret-class: the URL is in this answer only, never logged.
    send(res, 200, { put_url: url, headers: { 'content-type': 'image/jpeg' } });
  }));

  router.post('/scene/still-done', sceneGate, watcher, handle(async (req, res) => {
    const body = parse(r1LexySceneStillDoneSchema(), req.body, res);
    const booking = await sceneStillBooking(body.booking_id, body.epoch, body.note_id, res);
    let target: { key: string; objects: R1ObjectStore };
    try {
      target = await sceneStillTarget(booking.sessionId, booking.roundId, body.note_id, res);
    } catch (error) {
      // Erased meanwhile: the frame may have landed after the prefix purge; remove it now.
      if (error instanceof Answered && res.statusCode === 409) await removeSceneStillQuietly(booking.roundId, booking.sessionId, body.note_id);
      throw error;
    }
    const verdict = await verifyStill(target.objects, target.key);
    if (verdict.state !== 'ok') {
      if (verdict.state === 'bad') await target.objects.remove([target.key]).catch(() => undefined);
      return invalid(res, 'still');
    }
    let stored: Awaited<ReturnType<R1IntegritySceneStore['insertNote']>>;
    try {
      stored = await sceneStore.insertNote({
      sessionId: booking.sessionId,
      roundId: booking.roundId,
      noteId: body.note_id,
      epoch: body.epoch,
      reason: body.reason,
      note: body.note,
      frameKey: target.key,
      frameBytes: verdict.bytes,
      model: body.model,
      latencyMs: body.latency_ms,
      tokensIn: body.tokens_in,
      tokensOut: body.tokens_out,
      });
    } catch (error) {
      // D2: the row cannot be written (0221 not applied, a database failure): no frame without a row.
      await removeSceneStillQuietly(booking.roundId, booking.sessionId, body.note_id);
      throw error;
    }
    if (stored === 'erased') {
      await removeSceneStillQuietly(booking.roundId, booking.sessionId, body.note_id);
      return send(res, 409, { error: 'erased' });
    }
    // The (session, round) pair is not an attempt: as a booking whose attempt has no session yet.
    if (stored === 'not_found') {
      await removeSceneStillQuietly(booking.roundId, booking.sessionId, body.note_id);
      return send(res, 409, { error: 'no_session' });
    }
    // A duplicate (a retried still-done) is success.
    const storedHere = boundedEntry(sceneStored, `${booking.id}:${body.epoch}`, () => new Set<string>());
    if (storedHere.size < R1_LEXY_SCENE_STILL_CAP) storedHere.add(body.note_id);
    send(res, 200, { ok: true });
  }));

  router.get('/live', watcher, handle(async (_req, res) => {
    const nowMs = now();
    const current = setting();
    const bookings = [];
    const candidates = (await store.liveBookings())
      .filter((booking) => booking.recallBotId !== null && r1IntegrityEffectiveMode(current, booking.staffTrial) !== 'off');
    const streaming = new Set(candidates.length === 0 ? [] : await store.streamingBots(candidates.map((booking) => booking.recallBotId!)));
    for (const booking of candidates) {
      if (!streaming.has(booking.recallBotId!)) continue;
      const profile = getR1MeetProfile(booking.objectiveProfile) ?? getR1MeetProfile(R1_MEET_DEFAULT_PROFILE_ID);
      const startMs = Date.parse(booking.startAt);
      if (!Number.isFinite(startMs) || profile === null) continue;
      const joinMs = startMs - profile.botJoinLeadSec * 1000;
      if (booking.status === 'bot_scheduled') {
        // Due: the bot joins within 10 minutes, and its slot is not over.
        if (joinMs - nowMs > R1_INTEGRITY_DUE_WINDOW_MS || Date.parse(booking.endAt) <= nowMs) continue;
        bookings.push({ booking_id: booking.id, state: 'due', join_at: new Date(joinMs).toISOString() });
      } else {
        bookings.push({ booking_id: booking.id, state: 'live', join_at: new Date(joinMs).toISOString() });
      }
    }
    send(res, 200, { bookings });
  }));

  // ── 6 intervention (the voice worker) ────────────────────────────────────
  router.post('/intervention', worker, handle(async (req, res) => {
    const body = parse(r1IntegrityInterventionSchema(now), req.body, res);
    const flag = await store.flagBySessionFlag8(body.session_id, body.flag8);
    if (flag === null) return notFound(res);
    if (flag.ruleId !== body.rule_id) return invalid(res, 'rule_id');
    const answer = await store.recordIntervention({
      flag,
      report: {
        outcome: body.outcome,
        lineTurnIndex: body.line_turn_index,
        replyTurnIndexes: body.reply_turn_indexes,
        askedAt: body.asked_at,
        spokenAt: body.spoken_at,
        neutralAnswerUsed: body.neutral_answer_used,
        reportedAt: new Date(now()).toISOString(),
      },
    });
    if (answer === 'erased') return send(res, 409, { error: 'erased' });
    send(res, 200, { ok: true });
  }));

  // Anything else under the prefix (switch on): 404, no store.
  router.use((_req: Request, res: Response) => notFound(res));
  return router;
}

/**
 * A still is accepted when it exists, is 1..300 KB, and starts with the JPEG start-of-image marker.
 * `missing` (not uploaded yet) leaves it; `bad` is removed by the caller. `bytes` is the stored object's
 * size from its head (0 when there is no head).
 */
async function verifyStill(objects: R1ObjectStore, key: string): Promise<{ state: 'ok' | 'missing' | 'bad'; bytes: number }> {
  const head = await objects.head(key).catch(() => null);
  if (head === null) return { state: 'missing', bytes: 0 };
  const bytes = head.bytes;
  if (!(bytes >= 1 && bytes <= R1_INTEGRITY_MAX_STILL_BYTES)) return { state: 'bad', bytes };
  try {
    const stream = await objects.read(key);
    for await (const chunk of stream) {
      return { state: chunk.length >= 3 && chunk[0] === 0xff && chunk[1] === 0xd8 && chunk[2] === 0xff ? 'ok' : 'bad', bytes };
    }
    return { state: 'bad', bytes };
  } catch {
    return { state: 'missing', bytes };
  }
}

export const r1IntegrityInternalRouter = createR1IntegrityInternalRouter();
