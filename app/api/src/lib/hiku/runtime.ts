/**
 * Ask Hiku: the composition root (M047 S3.2). Built ONCE per process by index.ts, in its own
 * try/catch like every other runtime, and handed to createApp.
 *
 * `createHikuRuntime` reads `readHikuConfig(process.env)` and returns null unless `HIKU_ENABLED` is
 * exactly `true`. With the default nothing is constructed: no store, no driver, no engine, no
 * route client, no scheduler, no timer, and no complaint about missing brain settings. createApp
 * then mounts nothing under /api/hiku, so every existing route answers exactly as before (R3).
 *
 * When on, it builds: the Supabase store and chat store (service-role client, schema
 * screening_v2), the `BrainDriver` only when the brain URL and secret are both valid (otherwise a
 * driver that refuses every step as `spawn_failed`, which costs nothing, R32, and tells the user
 * "Something went wrong on my side. Nothing was changed."), the loopback route client and the
 * per-user loopback limiter, the registry of read tools plus calc.compute (S4) and the setup tools (S6), the system prompt ONCE (R20: the same
 * bytes for every user and step), one `HikuEventBus`, the engine with this machine's id, and one
 * scheduler loop that runs `sweepHiku` (every 30 s while there is work, backing off to 270 s when idle).
 *
 * The sweep runs on every machine that has the runtime. That is safe without a lock: every write
 * it makes is a conditional UPDATE (a turn is interrupted, a call made unknown, a card expired only
 * while still in the state it sweeps), so two machines sweeping at once never close a row twice and
 * never post a second notice (the notice is posted only for the turns THIS machine's UPDATE
 * returned).
 */

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabasePipelineReader, type HikuPipelineReader } from './pipeline-store.js';
import { env } from '../env.js';
import { createLogger } from '../logger.js';
import { createLoopScheduler, type LoopSchedulerHandle, type LoopSchedulerOptions } from '../scheduler.js';
import { BrainDriver } from './brain-driver.js';
import { createSupabaseHikuChatStore, type HikuChatStore } from './chat-store.js';
import { createSupabaseHikuFeedbackStore, type HikuFeedbackStore } from './feedback-store.js';
import { hikuVisibleFor, type HikuStaffUser } from './access.js';
import { readHikuConfig, type HikuConfig, type HikuEnv } from './config.js';
import { driverFailure, type HikuModelDriver } from './driver.js';
import { HikuEngine, type HikuTurnUser } from './engine.js';
import { HikuEventBus } from './events.js';
import { HIKU_TEXT } from './messages.js';
import { buildSystemPrompt, loadSystemPromptText, type HikuSystemPrompt } from './render.js';
import { HikuRouteClient, type HikuTurnSession } from './route-client.js';
import { resolveScanner, type Scanner } from '../malware-scanner.js';
import { parseResume } from '../resume-parser.js';
import type { HikuUploadDeps } from './attachments.js';
import { createSupabaseHikuSetupStore, type HikuSetupStore } from './setup-store.js';
import { createHikuToolSet, HIKU_ALL_TOOL_ROUTES } from './tools/tool-set.js';
import { buildHikuStatus, type HikuStatusView } from './status.js';
import { createSupabaseHikuStore, type HikuStore } from './store.js';
import { HikuSweepCadence, sweepHiku } from './sweeper.js';
import { createSupabaseHikuDocumentStore, type HikuDocumentStore } from './documents/store.js';
import { createSupabaseHikuReportStore, type HikuReportStore } from './report-store.js';
import { prepareDigest, type HikuDigestOutcome } from './digest.js';
import { HikuToolRegistry, type HikuToolDefinition } from './tools/registry.js';
import { createHikuReadsDeps, type HikuReadsDeps } from './reads/deps.js';
import { createSupabaseHikuChangeLog, MemoryHikuChangeLog, type HikuChangeLogStore } from './change-log.js';
import { createHikuWritesDeps, type HikuWritesDeps } from './writes/deps.js';
import type { HikuRenderedToolResult } from './render.js';
import { createHikuMinePart, type HikuMinePart } from './mine/runtime-part.js';
import { continuousSystemPrompt, HIKU_CONTINUOUS_UNCAPPED } from './continuous-prompt.js';
import { HikuContinuousEngine } from './continuous-engine.js';
import { createSupabaseHikuSessionStore, type HikuSessionStore } from './session-store.js';
import { createSupabaseHikuPictureStore, type HikuPictureStore } from './picture-store.js';
import { BrainTurnClient, turnFailure, type HikuTurnDriver } from './turn-client.js';
import { agentUnavailablePersonal } from './mine/personal.js';
import type { HikuMineStore } from './mine/store.js';
import { createReviewPart } from './review/runtime-part.js';

// The env-contract checker (scripts/check-env-contract.mjs) scans for `process.env.<VAR>` literals;
// config.ts reads every Hiku variable from the environment object it is given, so the names are
// listed here once (a test holds this list equal to the names config.ts reads).
const _contractVisibleEnvReads = [
  process.env.HIKU_ENABLED, process.env.HIKU_PILOT_USER_IDS, process.env.HIKU_CHAT_MODEL,
  process.env.HIKU_BRAIN_URL, process.env.HIKU_BRAIN_SECRET,
  process.env.HIKU_BRAIN_STEP_TIMEOUT_MS, process.env.HIKU_BRAIN_HEALTH_TIMEOUT_MS,
  process.env.HIKU_BRAIN_BREAKER_FAILURES, process.env.HIKU_BRAIN_BREAKER_COOLDOWN_MS,
  process.env.HIKU_READS_ENABLED, process.env.HIKU_WRITES_ENABLED, process.env.HIKU_LIVE_EDITS_ENABLED,
  process.env.HIKU_ASHBY_GO_LIVE_ENABLED, process.env.HIKU_LEXY_GO_LIVE_ENABLED, process.env.HIKU_TEST_CALLS_ENABLED,
  process.env.HIKU_DIALLER_CONTROL_ENABLED, process.env.HIKU_DIALLER_RESUME_ENABLED,
  process.env.HIKU_REPORTS_ENABLED, process.env.HIKU_DIGEST_ENABLED, process.env.HIKU_PICTURES_ENABLED,
  process.env.HIKU_REVIEWS_ENABLED, process.env.HIKU_BUCKETS_ENABLED, process.env.HIKU_DOCUMENTS_ENABLED, process.env.HIKU_REVIEW_CONCURRENCY, process.env.HIKU_REVIEW_DAILY_USD,
  process.env.HIKU_REVIEW_WAIT_MAX, process.env.HIKU_REVIEW_SHOW_VERDICT,
  process.env.HIKU_ENGINE, process.env.HIKU_EFFORT, process.env.HIKU_CONTINUOUS_MAX_MS, process.env.HIKU_CONTINUOUS_MAX_USD,
  process.env.HIKU_DB_QUERY_ENABLED, process.env.HIKU_ASHBY_READ_ENABLED, process.env.HIKU_ASHBY_WRITE_ENABLED,
  process.env.HIKU_MEMORY_ENABLED, process.env.HIKU_USER_AGENTS_ENABLED,
  process.env.HIKU_MAX_STEPS_PER_TURN, process.env.HIKU_MAX_TOOL_CALLS_PER_STEP, process.env.HIKU_MAX_TOOL_CALLS_PER_TURN,
  process.env.HIKU_MAX_LIVE_PROPOSALS_PER_TURN, process.env.HIKU_MAX_LOOPBACK_PER_TURN, process.env.HIKU_TURN_WALL_CLOCK_MS,
  process.env.HIKU_USER_DAILY_STEPS, process.env.HIKU_USER_DAILY_USD, process.env.HIKU_GLOBAL_DAILY_STEPS,
  process.env.HIKU_GLOBAL_DAILY_USD, process.env.HIKU_STEP_MAX_USD,
  process.env.HIKU_GLOBAL_RUNNING_TURNS, process.env.HIKU_USER_RUNNING_TURNS, process.env.HIKU_USER_QUEUED_TURNS,
  process.env.HIKU_QUEUE_MAX, process.env.HIKU_QUEUE_MAX_WAIT_MS,
  process.env.HIKU_TURN_LEASE_SECONDS, process.env.HIKU_TURN_LEASE_RENEW_MS, process.env.HIKU_CLAIM_RETRY_MS,
  process.env.HIKU_ALLOWANCE_STOP_AT, process.env.HIKU_CONTEXT_MAX_MESSAGES, process.env.HIKU_CONTEXT_MAX_CHARS,
  process.env.HIKU_PENDING_ACTION_TTL_SECONDS, process.env.HIKU_TOOL_TIMEOUT_MS, process.env.HIKU_POLL_MAX_HELD,
  process.env.HIKU_POLL_MAX_HELD_PER_USER, process.env.HIKU_MAX_ACTIVE_CONVERSATIONS,
  process.env.FLY_MACHINE_ID,
];
void _contractVisibleEnvReads;

/** The scheduler tick of the sweep loop; whether a tick sweeps is HikuSweepCadence's decision. */
export const HIKU_SWEEP_INTERVAL_MS = 30_000;

const MACHINE_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

/** This process's machine id: the Fly machine id when present, else a random id per process. */
/** The tool-set factory the runtime registers (exported for the offline evaluation and its tests). */
export { createHikuToolSet, HIKU_ALL_TOOL_ROUTES } from './tools/tool-set.js';

export function hikuMachineId(env: HikuEnv): string {
  const fly = env.FLY_MACHINE_ID?.trim();
  if (fly && MACHINE_ID_RE.test(fly)) return fly;
  return `local-${randomUUID()}`;
}

/** A driver for when the brain is not configured: every step fails before reaching any model. */
/** Calibration slice 2: the continuous engine's driver while the brain is not configured. */
export const UNCONFIGURED_TURN_DRIVER: HikuTurnDriver = Object.freeze({
  name: 'unconfigured',
  async turn() {
    return turnFailure('spawn_failed', 'brain_not_configured');
  },
});

// Calibration slice 2: in their own module so the offline evaluation reads them without this file's env.
export { continuousSystemPrompt, HIKU_CONTINUOUS_UNCAPPED } from './continuous-prompt.js';

export const UNCONFIGURED_DRIVER: HikuModelDriver = Object.freeze({
  name: 'unconfigured',
  async step() {
    return driverFailure('spawn_failed', 'brain_not_configured');
  },
});

export type HikuRuntimeLog = (event: string, fields?: { code?: string }) => void;

export interface HikuRuntimeHandle {
  readonly config: HikuConfig;
  readonly store: HikuStore;
  readonly chats: HikuChatStore;
  readonly engine: HikuEngine;
  readonly events: HikuEventBus;
  readonly registry: HikuToolRegistry;
  readonly routes: HikuRouteClient;
  readonly systemPrompt: HikuSystemPrompt;
  /** S6: attachments, the chat's linked agent and the agent facts behind progress. */
  readonly setup: HikuSetupStore;
  /** S6: the JD upload's scanner and parser (design 3.7). */
  readonly uploads: HikuUploadDeps;
  /** M047 pasted pictures: their bytes, kept with the chat (migration 0241), built on first use. */
  readonly pictures: HikuPictureStore;
  /** S7: stored reports, their export audit, and the digest's once-a-day claim and opt-in. */
  readonly reports: HikuReportStore;
  /** Documents (migration 0242): the pages Hiku wrote, read by the owner-only route and the document tools. */
  readonly documents: HikuDocumentStore;
  /**
   * S7 (design 7): today's digest for one chat, read with the signed-in user's own token (the
   * request's session). Never throws; every failure is an outcome.
   */
  prepareDigest(input: { conversationId: string; userId: string; session: HikuTurnSession }): Promise<HikuDigestOutcome>;
  /** The continuous engine's stored session for a chat goes (a chat that was hidden); a no-op on the step engine. */
  dropSession(conversationId: string, ownerId: string): Promise<void>;
  /** M047 reads (R69): the database and Ashby readers behind /api/hiku/reads and the daily budget count. */
  readonly reads: HikuReadsDeps;
  /** M047 slice M: the attention list, the hiring memory and "My Hiku agents" (mine/runtime-part.ts). */
  readonly mine: HikuMinePart;
  /** R71: the change log (confirmed live actions and saved drafts, by account). */
  readonly changeLog: HikuChangeLogStore;
  /** M047: the thumbs up / down on a reply (0237; built on first use). */
  readonly feedback: HikuFeedbackStore;
  /** R71: the Ashby writer behind /api/hiku/writes (null when HIKU is not connected to Ashby). */
  readonly writes: HikuWritesDeps;
  readonly machineId: string;
  readonly scheduler: LoopSchedulerHandle;
  readonly clock: () => number;
  /** Held long-polls on this machine (design 3.6: capped at HIKU_POLL_MAX_HELD). */
  readonly polls: { held: number; byUser: Map<string, number> };
  /** When the next sweep is due (tests and health). */
  readonly sweepCadence: HikuSweepCadence;
  /** One scheduler tick: sweeps only when due. */
  sweepTick(): Promise<boolean>;
  visibleFor(user: HikuStaffUser | null | undefined): boolean;
  status(userId: string): Promise<HikuStatusView>;
  /**
   * Run a queued turn on this machine, fire and forget. The token is held by the route client for
   * the turn only. Every rejection is caught and logged; a turn that could not run is closed with
   * the "something went wrong" message (or, if even that fails, by the sweeper).
   */
  startTurn(input: {
    turnId: string;
    conversationId: string;
    user: HikuTurnUser;
    session: HikuTurnSession;
    progress: Record<string, unknown> | null;
    chatKind?: string;
    /** A confirmation turn's first input (S4): the synthetic result of the decision. */
    initialResults?: readonly HikuRenderedToolResult[];
    /** A server sentence posted as the turn's last message (S4 review S1). */
    closingNotice?: string | null;
  }): Promise<void>;
  /** Run one sweep now (the scheduler's tick; also used by tests). */
  sweepOnce(): Promise<boolean>;
  stop(): Promise<void>;
}

export interface CreateHikuRuntimeOptions {
  env?: HikuEnv;
  supabase?: SupabaseClient;
  /** Factories (test seams); production builds the Supabase stores and the brain driver. */
  makeStore?: (config: HikuConfig) => HikuStore;
  makeChatStore?: (config: HikuConfig) => HikuChatStore;
  makeDriver?: (config: HikuConfig) => HikuModelDriver;
  /** S6 test seams: the setup store, the upload scanner and the text extraction. */
  makeSetupStore?: (config: HikuConfig) => HikuSetupStore;
  /** S7 test seam: the report store (production builds the Supabase one on first use). */
  makeReportStore?: (config: HikuConfig) => HikuReportStore;
  /** Documents test seam: the document store (production builds the Supabase one on first use). */
  makeDocumentStore?: (config: HikuConfig) => HikuDocumentStore;
  /** M047 reads test seam: the database / Ashby readers (production builds them from the client and env). */
  makeReads?: () => HikuReadsDeps;
  /** M047 slice M test seam: the memory and agents store (production builds the Supabase one on first use). */
  makeMineStore?: (config: HikuConfig) => HikuMineStore;
  /** Reply feedback test seam: the ratings store (production builds the Supabase one on first use). */
  makeFeedbackStore?: () => HikuFeedbackStore;
  /** R71 test seam: the change log (production builds the Supabase one on first use). */
  makeChangeLog?: () => HikuChangeLogStore;
  /** R71 test seam: the Ashby writer (production builds it from HIKU's Ashby configuration). */
  makeWrites?: () => HikuWritesDeps;
  /** Calibration slice 1 test seam: job.pipeline's phone facts (production reads them with the client). */
  makePipeline?: () => HikuPipelineReader;
  /** Calibration slice 2 test seams (HIKU_ENGINE=continuous): the run driver and the session store. */
  makeTurnDriver?: (config: HikuConfig) => HikuTurnDriver;
  makeSessionStore?: () => HikuSessionStore;
  /** M047 pasted pictures test seam: the picture store (production builds the Supabase one on first use). */
  makePictureStore?: () => HikuPictureStore;
  scanner?: Scanner;
  parseAttachment?: HikuUploadDeps['parse'];
  port?: number | (() => number);
  fetchImpl?: typeof fetch;
  machineId?: string;
  clock?: () => number;
  engineTiming?: ConstructorParameters<typeof HikuEngine>[0]['timing'];
  /**
   * TEST SEAM ONLY (production passes nothing): extra tool definitions appended to the registry, for
   * the route-level tests of the confirmation protocol with the test-only live tool.
   */
  extraTools?: (deps: { routes: HikuRouteClient }) => HikuToolDefinition[];
  scheduler?: Pick<LoopSchedulerOptions, 'setTimer' | 'clearTimer' | 'random' | 'now'>;
  log?: HikuRuntimeLog;
  /** M047 S5 test seams: the review database, loader, queue and prompt (production builds the real ones). */
  makeReviewDeps?: Pick<NonNullable<Parameters<typeof createReviewPart>[0]>, 'makeDb' | 'makeLoader' | 'makeQueue' | 'prompt'>;
}

function defaultLog(): HikuRuntimeLog {
  const logger = createLogger('hiku');
  return (event, fields) => {
    logger.warn('unknown_event', { error_category: event, ...(fields?.code ? { error_type: fields.code } : {}) });
  };
}

/** The store, noting activity that a later sweep may have to close (a turn queued, a card inserted). */
function withActivity(store: HikuStore, onActivity: () => void): HikuStore {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      if (prop === 'enqueueTurn' || prop === 'insertPendingAction') {
        return async (...args: unknown[]) => {
          const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          onActivity();
          return result;
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
}

/** The chat's budget figures, with a hook that may add other Hiku spend (the day's reviews) to the global cost. */
function withBudgetHook(store: HikuStore, hook: () => (usage: Awaited<ReturnType<HikuStore['budgetUsage']>>) => Promise<Awaited<ReturnType<HikuStore['budgetUsage']>>>): HikuStore {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      if (prop === 'budgetUsage') return async (userId: string, atIso: string) => hook()(await target.budgetUsage(userId, atIso));
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
}

export function createHikuRuntime(options: CreateHikuRuntimeOptions = {}): HikuRuntimeHandle | null {
  const { config, problems } = readHikuConfig(options.env ?? process.env);
  if (!config.enabled) return null;

  const log = options.log ?? defaultLog();
  // Names and bounds only, never a value (config.ts).
  for (const problem of problems) log('hiku_config_problem', { code: problem.slice(0, 200) });

  const clock = options.clock ?? (() => Date.now());
  const needClient = (): SupabaseClient => {
    if (!options.supabase) throw new Error('hiku_supabase_client_missing');
    return options.supabase;
  };
  const cadence = new HikuSweepCadence(clock);
  // M047 S5: the day's review spend counts towards the global daily figure the chat budget uses (set below).
  let reviewSpend: (usage: Awaited<ReturnType<HikuStore['budgetUsage']>>) => Promise<Awaited<ReturnType<HikuStore['budgetUsage']>>> = async (u) => u;
  const baseStore = withActivity(options.makeStore ? options.makeStore(config) : createSupabaseHikuStore(needClient()), () => cadence.activity());
  // Nothing is wrapped (and nothing changes) while the review switch is off.
  const store = config.capabilities.reviews ? withBudgetHook(baseStore, () => reviewSpend) : baseStore;
  const chats = options.makeChatStore ? options.makeChatStore(config) : createSupabaseHikuChatStore(needClient());
  // Calibration slice 2 (0220): built on first use, so the step engine never touches the table.
  let sessionStore: HikuSessionStore | null = null;
  const realSessions = (): HikuSessionStore => {
    sessionStore ??= options.makeSessionStore ? options.makeSessionStore() : createSupabaseHikuSessionStore(needClient());
    return sessionStore;
  };
  const sessions: HikuSessionStore = {
    get: (c, o) => realSessions().get(c, o),
    epoch: () => realSessions().epoch(),
    put: (s, epoch) => realSessions().put(s, epoch),
    drop: (c, o) => realSessions().drop(c, o),
    dropIdle: (before) => realSessions().dropIdle(before),
  };
  // M047 pasted pictures (0241): built on first use, so a deployment before its migration only fails a picture upload.
  let pictureStore: HikuPictureStore | null = null;
  const pictures: HikuPictureStore = {
    insert: (r) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).insert(r),
    expireUnclaimed: (c, o) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).expireUnclaimed(c, o),
    deleteUnclaimed: (id, o, c) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).deleteUnclaimed(id, o, c),
    markRefused: (ids, o, c) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).markRefused(ids, o, c),
    countPending: (c, o) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).countPending(c, o),
    claim: (ids, o, c, m) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).claim(ids, o, c, m),
    release: (ids, o, c, m) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).release(ids, o, c, m),
    read: (id, o, c) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).read(id, o, c),
    readMany: (ids, o, c) => (pictureStore ??= options.makePictureStore ? options.makePictureStore() : createSupabaseHikuPictureStore(needClient())).readMany(ids, o, c),
  };
  const driver = options.makeDriver
    ? options.makeDriver(config)
    : config.brain.ready && config.brain.url && config.brain.secret
      ? new BrainDriver({
          url: config.brain.url,
          secret: config.brain.secret,
          stepTimeoutMs: config.brain.stepTimeoutMs,
          healthTimeoutMs: config.brain.healthTimeoutMs,
          breakerFailures: config.brain.breakerFailures,
          breakerCooldownMs: config.brain.breakerCooldownMs,
        })
      : UNCONFIGURED_DRIVER;
  if (!config.brain.ready) log('hiku_brain_not_configured');

  const machineId = options.machineId ?? hikuMachineId(options.env ?? process.env);
  const events = new HikuEventBus();
  const routes = new HikuRouteClient({
    port: options.port ?? env.port,
    maxPerTurn: config.engine === 'continuous' ? HIKU_CONTINUOUS_UNCAPPED : config.limits.loopbackPerTurn,
    fetchImpl: options.fetchImpl,
    // Every tool route (tools/tool-set.ts): reads and setup writes, monitoring and report reads, Live Jobs.
    routes: HIKU_ALL_TOOL_ROUTES,
  });
  // Built on first use, so a runtime without a Supabase client (tests) only fails if it uploads or
  // reads progress for a linked agent.
  let setupStore: HikuSetupStore | null = null;
  const realSetup = (): HikuSetupStore => {
    if (!setupStore) setupStore = options.makeSetupStore ? options.makeSetupStore(config) : createSupabaseHikuSetupStore(needClient());
    return setupStore;
  };
  const setup: HikuSetupStore = {
    countAttachments: (id) => realSetup().countAttachments(id),
    insertAttachment: (row) => realSetup().insertAttachment(row),
    getAttachment: (id, ownerId, conversationId) => realSetup().getAttachment(id, ownerId, conversationId),
    linkConversationRole: (c, o, r) => realSetup().linkConversationRole(c, o, r),
    agentFacts: (ids, opts) => realSetup().agentFacts(ids, opts),
    countCandidateQuestions: (roleId) => realSetup().countCandidateQuestions(roleId),
    mappingStatuses: (roleId) => realSetup().mappingStatuses(roleId),
  };
  // R71: the change log, built on first use like the stores below.
  let changeLogStore: HikuChangeLogStore | null = null;
  const realChangeLog = (): HikuChangeLogStore => {
    // Production always passes the Supabase client; a runtime built without one (tests) logs in memory.
    if (!changeLogStore) changeLogStore = options.makeChangeLog ? options.makeChangeLog() : options.supabase ? createSupabaseHikuChangeLog(options.supabase, clock) : new MemoryHikuChangeLog(clock);
    return changeLogStore;
  };
  const changeLog: HikuChangeLogStore = {
    insert: (e) => realChangeLog().insert(e),
    finish: (id, o, c) => realChangeLog().finish(id, o, c),
    list: (f) => realChangeLog().list(f),
    countSince: (a, acts, since) => realChangeLog().countSince(a, acts, since),
    claim: (t, a, act) => realChangeLog().claim(t, a, act),
    markStale: (a, before) => realChangeLog().markStale(a, before),
    findCard: (t, a, act) => realChangeLog().findCard(t, a, act),
  };
  // Reply feedback (0237): built on first use, so a runtime without a Supabase client (tests) only fails if a rating is read.
  let feedbackStore: HikuFeedbackStore | null = null;
  const realFeedback = (): HikuFeedbackStore => {
    feedbackStore ??= options.makeFeedbackStore ? options.makeFeedbackStore() : createSupabaseHikuFeedbackStore(needClient());
    return feedbackStore;
  };
  const feedback: HikuFeedbackStore = {
    messageForRating: async (c, m) => realFeedback().messageForRating(c, m),
    turnModel: async (t) => realFeedback().turnModel(t),
    getRating: async (u, m) => realFeedback().getRating(u, m),
    ratingsFor: async (u, c, ids) => realFeedback().ratingsFor(u, c, ids),
    setRating: async (i) => realFeedback().setRating(i),
    clearRating: async (u, m) => realFeedback().clearRating(u, m),
    listRatings: async (f, p) => realFeedback().listRatings(f, p),
    dailyTotals: async (f) => realFeedback().dailyTotals(f),
  };
  // S7: built on first use, like the setup store.
  let reportStore: HikuReportStore | null = null;
  const realReports = (): HikuReportStore => {
    if (!reportStore) reportStore = options.makeReportStore ? options.makeReportStore(config) : createSupabaseHikuReportStore(needClient());
    return reportStore;
  };
  const reports: HikuReportStore = {
    insertReport: (r) => realReports().insertReport(r),
    getReport: (id) => realReports().getReport(id),
    countReportsSince: (ownerId, sinceIso) => realReports().countReportsSince(ownerId, sinceIso),
    recordExport: (a) => realReports().recordExport(a),
    claimDigest: (i) => realReports().claimDigest(i),
    setDigestOptIn: (i) => realReports().setDigestOptIn(i),
  };
  // Documents: built on first use, like the report store.
  let documentStore: HikuDocumentStore | null = null;
  const realDocuments = (): HikuDocumentStore => {
    if (!documentStore) documentStore = options.makeDocumentStore ? options.makeDocumentStore(config) : createSupabaseHikuDocumentStore(needClient());
    return documentStore;
  };
  const documents: HikuDocumentStore = {
    insert: (d) => realDocuments().insert(d),
    latest: (id) => realDocuments().latest(id),
    get: (id, v) => realDocuments().get(id, v),
    countSince: (o, s) => realDocuments().countSince(o, s),
    countInConversation: (c) => realDocuments().countInConversation(c),
  };
  const uploads: HikuUploadDeps = {
    scanner: options.scanner ?? resolveScanner(),
    parse: options.parseAttachment
      ?? (async (buffer, mime) => {
        const r = await parseResume(buffer, mime, { maxTextLength: 100_000, maxOutputBytes: 1_000_000 });
        return { text: r.text, totalLength: r.totalLength };
      }),
  };
  // The one tool set (tools/tool-set.ts), shared with the offline evaluation: each group gets its real
  // deps here and fakes there.
  const turnMemo = (ctx: { turnId: string; userId: string }) => routes.turnMemo(ctx.turnId, ctx.userId);
  // A server-built card, only while this machine still runs the turn (R29, R33): reports and slice M cards.
  const postCard = async (ctx: { turnId: string; conversationId: string }, card: Record<string, unknown>, body: string) => {
    const turn = await store.getTurn(ctx.turnId);
    if (!turn || turn.state !== 'running' || turn.machineId !== machineId) throw new Error('hiku_turn_not_running');
    const { seq } = await store.appendMessage({ conversationId: ctx.conversationId, author: 'hiku', kind: 'card', body, card, turnId: ctx.turnId });
    events.emit(ctx.conversationId, { type: 'message', seq });
  };
  // M047 slice M: the registry is read lazily (personalFor runs at a turn's start, after it exists).
  let registryRef: HikuToolRegistry | null = null;
  let pipelineReader: HikuPipelineReader | null = null;
  const mine = createHikuMinePart({
    config, store, routes, clock, supabase: options.supabase, makeMineStore: options.makeMineStore, log,
    registry: () => registryRef as HikuToolRegistry,
  });
  // M047 S5: the reviewer queue and the review tools (HIKU_REVIEWS_ENABLED and the continuous engine only).
  const reviewPart = createReviewPart({ config, store, driver, clock, machineId, supabase: options.supabase, log: (e, f) => log(e, f), ...(options.makeReviewDeps ?? {}) });
  reviewSpend = (usage) => reviewPart.withReviewSpend(usage);
  // M047 reads (R69): built once, shared by the /api/hiku/reads routes (the handle's `reads`) and the ready-made
  // reports' database figures (the same reader, so the same role and views).
  const readsDeps = options.makeReads ? options.makeReads() : createHikuReadsDeps(options.supabase);
  const registry = new HikuToolRegistry(createHikuToolSet({
    routes,
    turnMemo,
    clock,
    status: (ctx) => buildHikuStatus({ config, store, userId: ctx.userId, nowMs: clock() }),
    setup: {
      attachments: setup,
      candidateQuestions: (roleId) => setup.countCandidateQuestions(roleId),
      mappingStatuses: (roleId) => setup.mappingStatuses(roleId),
      linkRole: async (ctx, roleId) => {
        await setup.linkConversationRole(ctx.conversationId, ctx.userId, roleId);
      },
      // A fixed server sentence as a notice, only while this machine still runs the turn (R29).
      notify: async (ctx, text) => {
        const turn = await store.getTurn(ctx.turnId);
        if (!turn || turn.state !== 'running' || turn.machineId !== machineId) return;
        const { seq } = await store.appendMessage({ conversationId: ctx.conversationId, author: 'hiku', kind: 'notice', body: text, turnId: ctx.turnId });
        events.emit(ctx.conversationId, { type: 'message', seq });
      },
    },
    reports: {
      store: reports,
      // A server-built card, only while this machine still runs the turn (R29, R33).
      postCard,
    },
    mine: mine.toolDeps(postCard),
    // Calibration slice 1: built on first use (a runtime without a client fails only this read).
    pipeline: {
      facts: (q) => {
        pipelineReader ??= options.makePipeline ? options.makePipeline() : createSupabasePipelineReader(needClient());
        return pipelineReader(q);
      },
    },
    readyReports: {
      db: () => readsDeps.db,
      dbReadsOn: () => config.capabilities.db_query,
      countCallsSince: (userId, tool, sinceIso) => readsDeps.countCallsSince(userId, tool, sinceIso),
      toolTimeoutMs: config.toolTimeoutMs,
    },
    ...(config.engine === 'continuous' ? { readsPerTurn: HIKU_CONTINUOUS_UNCAPPED } : {}),
    ...(reviewPart.toolDeps() ? { reviews: reviewPart.toolDeps()! } : {}),
    // Documents: the tools exist on the continuous engine only (the step engine is the rollback path and caps a call's arguments far below a page).
    ...(config.engine === 'continuous' ? { documents: { store: documents } } : {}),
    extraTools: options.extraTools ? options.extraTools({ routes }) : [],
  }));
  registryRef = registry;
  const systemPrompt = buildSystemPrompt(loadSystemPromptText(), registry);
  const engineDeps: ConstructorParameters<typeof HikuEngine>[0] = {
    config,
    store,
    driver,
    registry,
    systemPrompt,
    machineId,
    events,
    clock: options.clock,
    timing: options.engineTiming,
    // R71: saved drafts are written to the change log.
    changeLog,
    log: (event, fields) => {
      if (event === 'engine_error' || event === 'lease_lost' || event === 'halted') log(`hiku_${event}`, { code: fields.code });
      // S4 review S4: a confirmed action whose outcome a read-back still cannot tell, with its age.
      // R49: one line per refused step: conversation, turn and step only (nothing from the model).
      if (event === 'model_refused') log('hiku_model_refused', { code: `conversation=${fields.conversation_id ?? '?'} turn=${fields.turn_id ?? '?'} step=${fields.step ?? 0}` });
      // R56: the claims guard replaced a sentence: which patterns fired (ids only, never the sentence).
      // R57: a guard sent the reply back for repair, or removed numbers: the reason ids only.
      if (event === 'guard_repair' || event === 'grounding_removed') log(`hiku_${event}`, { code: `turn=${fields.turn_id ?? '?'} step=${fields.step ?? 0} ${fields.code ?? ''}` });
      if (event === 'claims_replaced') log('hiku_claims_replaced', { code: `turn=${fields.turn_id ?? '?'} step=${fields.step ?? 0} ${fields.code ?? ''}` });
      // Calibration slice 2: the continuous engine's ids-only events, and the stored session's size (decision 1).
      if (event === 'guard_would_replace' || event === 'turn_retry' || event === 'session_rebuilt' || event === 'cost_baseline_unknown' || event === 'pictures_not_sent') log(`hiku_${event}`, { code: `turn=${fields.turn_id ?? '?'} ${fields.code ?? ''}` });
      if (event === 'session_saved') log('hiku_session_saved', { code: `turn=${fields.turn_id ?? '?'} ${fields.code ?? ''} bytes=${fields.bytes ?? 0}` });
      if (event === 'reconcile_unresolved') log('hiku_reconcile_unresolved', { code: `${fields.code ?? 'tool'} age_ms=${Math.round(fields.age_ms ?? 0)}` });
    },
  };
  // Calibration slice 2: HIKU_ENGINE, read once per process (rollback: step and a restart; the step engine
  // ignores stored sessions).
  const engine: HikuEngine = config.engine === 'continuous'
    ? new HikuContinuousEngine(engineDeps, {
      driver: options.makeTurnDriver
        ? options.makeTurnDriver(config)
        : config.brain.ready && config.brain.url && config.brain.secret
          ? new BrainTurnClient({ url: config.brain.url, secret: config.brain.secret })
          : UNCONFIGURED_TURN_DRIVER,
      sessions,
      pictures,
      systemPrompt: continuousSystemPrompt(),
    })
    : new HikuEngine(engineDeps);

  const sweepOnce = async (): Promise<boolean> => {
    // Review NIT: change-log rows of accounts that never come back are settled here too (15 minutes on).
    // Calibration slice 2: stored sessions idle 30 days go (only where the continuous engine stores them).
    const result = await sweepHiku({ store, events, clock, changeLog, ...(config.engine === 'continuous' && { sessions }) });
    cadence.recordSweep(result);
    if (result.errors > 0) log('hiku_sweep_errors', { code: String(result.errors) });
    return true;
  };
  // The loop ticks every 15 to 30 s; a tick sweeps only when the cadence says a sweep is due (see
  // HikuSweepCadence: 30 s after activity or a sweep that changed something, backing off to 270 s
  // when idle). It always reports work so the scheduler keeps its 30 s base.
  const sweepTick = async (): Promise<boolean> => {
    if (cadence.due()) await sweepOnce();
    return true;
  };
  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'hiku',
    loops: [{ name: 'hiku-sweeper', intervalMs: HIKU_SWEEP_INTERVAL_MS, idleCeilingMs: 60_000, tick: sweepTick }, ...(reviewPart.loop() ? [reviewPart.loop()!] : [])],
  });
  reviewPart.setWake(() => { scheduler.wake('hiku-reviews'); });

  async function closeAfterRejection(turnId: string, conversationId: string): Promise<void> {
    try {
      if (!(await store.finishTurn({ turnId, machineId, state: 'failed', errorCode: 'engine_error' }))) return;
      try {
        const { seq } = await store.appendMessage({ conversationId, author: 'hiku', kind: 'error', body: HIKU_TEXT.wentWrong, turnId });
        events.emit(conversationId, { type: 'message', seq });
      } finally {
        events.emit(conversationId, { type: 'turn_end', turnId, state: 'failed' });
      }
    } catch {
      // The store is down: the turn's lease lapses and the sweeper posts the notice.
      log('hiku_turn_close_failed');
    }
  }

  return {
    config,
    store,
    chats,
    engine,
    events,
    registry,
    routes,
    systemPrompt,
    setup,
    uploads,
    pictures,
    reports,
    documents,
    prepareDigest: (input) => prepareDigest({ config, routes, reports, store, events, clock }, input),
    dropSession: (conversationId, ownerId) => (config.engine === 'continuous' ? sessions.drop(conversationId, ownerId) : Promise.resolve()),
    reads: readsDeps,
    mine,
    changeLog,
    feedback,
    writes: options.makeWrites ? options.makeWrites() : createHikuWritesDeps(options.supabase),
    machineId,
    scheduler,
    clock,
    polls: { held: 0, byUser: new Map() },
    sweepCadence: cadence,
    sweepTick,
    visibleFor: (user) => hikuVisibleFor(config, user),
    status: (userId) => buildHikuStatus({ config, store, userId, nowMs: clock() }),
    async startTurn(input) {
      routes.openTurn(input.turnId, input.session);
      try {
        // M047 slice M: the user's own memory and the chat's own agent, read once at the turn's start.
        // Review S2: a failure here fails closed (only the always-tools), never open.
        const personal = await mine.personalFor({ userId: input.user.id, conversationId: input.conversationId, turnId: input.turnId }).catch(() => agentUnavailablePersonal());
        const user = personal ? { ...input.user, personal: { block: personal.block, ground: personal.ground, ...(personal.allowTool ? { allowTool: personal.allowTool } : {}) } } : input.user;
        await engine.runTurn({ turnId: input.turnId, user, progress: input.progress, chatKind: input.chatKind, initialResults: input.initialResults, closingNotice: input.closingNotice });
      } catch {
        log('hiku_turn_runner_rejected');
        await closeAfterRejection(input.turnId, input.conversationId);
      } finally {
        routes.closeTurn(input.turnId);
        mine.endTurn(input.turnId);
      }
    },
    sweepOnce,
    async stop() {
      await scheduler.stop();
      await reviewPart.stop();
    },
  };
}
