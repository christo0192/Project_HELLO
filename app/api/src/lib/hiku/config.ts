/**
 * Ask Hiku (M047 S3.1): every Hiku setting, parsed strictly from an environment object.
 *
 * Nothing in this slice calls `readHikuConfig` with the real process environment: the engine is a
 * library and no route, worker or scheduler imports it yet. The caller passes the environment in
 * (`readHikuConfig(process.env)` in the slice that wires the routes), which is also why no variable
 * is read by name from the process here: the slice that wires it declares every name below in
 * `config/environment.schema.json` and `app/api/.env.example`.
 *
 * Parsing rules (fail closed):
 *  - A boolean is on only when its value is exactly `true`. Unset or empty means the default. Any
 *    other value (`True`, `yes`, `1`, `ture`) is OFF, whatever the default, and is reported in
 *    `problems`. So a typo can never switch anything on, and a typo in an attempt to switch a
 *    default-on capability off switches it off too.
 *  - A number outside its bounds, or not a plain number, is the default and is reported.
 *  - `HIKU_PILOT_USER_IDS`: unset or empty means NOBODY (the first switch-on is owner-only, design
 *    3.9); `*` means every staff member allowed to chat; otherwise a comma-separated list of UUIDs.
 *    One malformed entry voids the whole list (nobody) and is reported.
 *  - The brain URL must be a plain http(s) origin with no credentials, query or fragment; the secret
 *    must be 32+ characters. Either missing leaves the brain unusable (`brain.ready` false) and the
 *    engine answers with the "something went wrong" wording instead of calling anything.
 *
 * Numbers: limits per ruling R17 (they replace design 3.6), lease 90 s / renew 20 s (design 3.8),
 * claim retry at most every 1 s (R28), allowance stop 0.95 (R18), context caps (design 3.8).
 */

/** The capabilities a tool can be switched by. Only `reads` is on by default (design 2.1). */
export const HIKU_CAPABILITIES = [
  'reads',
  'writes',
  'live_edits',
  'ashby_go_live',
  'lexy_go_live',
  'test_calls',
  'dialler_control',
  'dialler_resume',
  // M047 S7: the report tools (they store a report row of Hiku's own; nothing in the product changes).
  'reports',
  // M047 reads (R69): read-only database queries and Ashby reads, admins only.
  'db_query',
  'ashby_read',
  // M047 slice M (R71): the hiring memory and each user's own "My Hiku agents" (their proposal cards).
  'memory',
  'user_agents',
  // R71: two Ashby writes (a note, a stage move), each only after a person clicks Confirm; admins only.
  'ashby_write',
  // M047 S5: Hiku's own review of a candidate's screening call (the reviewer job and review.start / review.results).
  'reviews',
  // Candidate buckets (owner, 2026-12-19): bucket.create and bucket.add_candidates, each after one click.
  'buckets',
] as const;
export type HikuCapability = (typeof HIKU_CAPABILITIES)[number];

/** Environment variable for each capability switch, and its default. */
export const HIKU_CAPABILITY_SWITCHES: Readonly<Record<HikuCapability, { name: string; default: boolean }>> = Object.freeze({
  reads: { name: 'HIKU_READS_ENABLED', default: true },
  writes: { name: 'HIKU_WRITES_ENABLED', default: false },
  live_edits: { name: 'HIKU_LIVE_EDITS_ENABLED', default: false },
  ashby_go_live: { name: 'HIKU_ASHBY_GO_LIVE_ENABLED', default: false },
  lexy_go_live: { name: 'HIKU_LEXY_GO_LIVE_ENABLED', default: false },
  test_calls: { name: 'HIKU_TEST_CALLS_ENABLED', default: false },
  dialler_control: { name: 'HIKU_DIALLER_CONTROL_ENABLED', default: false },
  dialler_resume: { name: 'HIKU_DIALLER_RESUME_ENABLED', default: false },
  reports: { name: 'HIKU_REPORTS_ENABLED', default: false },
  db_query: { name: 'HIKU_DB_QUERY_ENABLED', default: false },
  ashby_read: { name: 'HIKU_ASHBY_READ_ENABLED', default: false },
  memory: { name: 'HIKU_MEMORY_ENABLED', default: false },
  user_agents: { name: 'HIKU_USER_AGENTS_ENABLED', default: false },
  ashby_write: { name: 'HIKU_ASHBY_WRITE_ENABLED', default: false },
  reviews: { name: 'HIKU_REVIEWS_ENABLED', default: false },
  buckets: { name: 'HIKU_BUCKETS_ENABLED', default: false },
});

export const HIKU_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** R16: the effort is requested, never reported. Medium unless HIKU_EFFORT says otherwise (slice 2 decision 8). */
export const HIKU_EFFORT_REQUESTED = 'medium' as const;
export type HikuEffort = (typeof HIKU_EFFORTS)[number];

/** Calibration slice 2: the step loop (`step`, the default) or one continuous run per question. */
export const HIKU_ENGINES = ['step', 'continuous'] as const;
export type HikuEngineKind = (typeof HIKU_ENGINES)[number];
/** Design 2: tool calls of one continuous run, numbered onto the 0196 checks (step 1..50 x idx 0..50). */
export const HIKU_CONTINUOUS_MAX_CALLS = 2_550;
/** A continuous run needs at least this much of the day's USD left to start (its own cap is then what is left). */
export const HIKU_CONTINUOUS_MIN_RUN_USD = 0.1;

export type HikuPilot =
  | { readonly mode: 'none' }
  | { readonly mode: 'all' }
  | { readonly mode: 'list'; readonly ids: ReadonlySet<string> };

export interface HikuConfig {
  readonly enabled: boolean;
  readonly pilot: HikuPilot;
  readonly model: string;
  readonly effort: HikuEffort;
  /** Calibration slice 2: HIKU_ENGINE, read once per process; `step` unless set to `continuous`. */
  readonly engine: HikuEngineKind;
  /** Calibration slice 2: the backstops of one continuous run (design 5). */
  readonly continuous: {
    /** The run's wall clock (API timer and the brain's timeout_ms). */
    readonly maxMs: number;
    /** One question's USD cap (the brain's --max-budget-usd, also bounded by what is left today). */
    readonly maxUsd: number;
    /** Tool calls in one run before the model is told to answer with what it has. */
    readonly maxCalls: number;
    /** A stored session unused this many minutes is past the model's prompt cache (about an hour); 0 = never treated as cold. */
    readonly sessionColdMin: number;
    /** Only a stored session of at least this many bytes is rebuilt from the chat's messages when cold. */
    readonly sessionColdMinBytes: number;
    /** HIKU_RESULT_TABLES: record lists in a tool result go to the model as a table (render.ts packRecords). */
    readonly resultTables: boolean;
  };
  readonly brain: {
    readonly url: string | null;
    readonly secret: string | null;
    /** True only when both the URL and the secret are valid. */
    readonly ready: boolean;
    /** Client-side ceiling for one POST /v1/step (brain step timeout + its slot wait + slack). */
    readonly stepTimeoutMs: number;
    readonly healthTimeoutMs: number;
    readonly breakerFailures: number;
    readonly breakerCooldownMs: number;
  };
  readonly limits: {
    readonly stepsPerTurn: number;
    readonly toolCallsPerStep: number;
    readonly toolCallsPerTurn: number;
    /** Live proposals (accepted or refused) a turn may make; the first accepted one ends the turn. */
    readonly liveProposalsPerTurn: number;
    readonly loopbackPerTurn: number;
    readonly turnWallClockMs: number;
  };
  readonly budgets: {
    readonly userDailySteps: number;
    readonly userDailyUsd: number;
    readonly globalDailySteps: number;
    readonly globalDailyUsd: number;
    /** R32: the per-step cap (the brain's --max-budget-usd); a failed step that may have reached the model counts at it. */
    readonly stepMaxUsd: number;
  };
  readonly concurrency: {
    readonly globalRunning: number;
    readonly userRunning: number;
    readonly userQueued: number;
    readonly queueMax: number;
    readonly queueMaxWaitMs: number;
  };
  readonly lease: {
    readonly seconds: number;
    readonly renewEveryMs: number;
    /** R28: a queued turn's machine retries the claim on this fixed cadence (at most 1 s apart). */
    readonly claimRetryMs: number;
  };
  /** R18: refuse new turns (and further steps) at or above this utilization. */
  readonly allowanceStopAt: number;
  readonly context: {
    readonly maxMessages: number;
    readonly maxChars: number;
    readonly sayMaxChars: number;
    readonly longChatMessages: number;
    readonly untrustedMaxChars: number;
  };
  readonly pendingActionTtlSeconds: number;
  /** One tool handler or live preview; also bounded by what is left of the turn's wall clock (review F5). */
  readonly toolTimeoutMs: number;
  readonly pollMaxHeld: number;
  /** Held long-polls per user on one machine (M047 S3.2 review). */
  readonly pollMaxHeldPerUser: number;
  /** Active (not archived) chats one user may have (M047 S3.2 review). */
  readonly maxActiveConversations: number;
  readonly capabilities: Readonly<Record<HikuCapability, boolean>>;
  /** M047 S7 (design 7): the once-a-day digest on a chat's first open or message. Off by default. */
  readonly digestEnabled: boolean;
  /** M047 S5: the reviewer job's own limits (the switch is `capabilities.reviews`). */
  readonly reviews: {
    /** Reviewer runs at once on the brain (it holds 3 slots shared with the chat). */
    readonly concurrency: number;
    /** USD of reviews per IST day; also counted in the global daily figure. */
    readonly dailyUsd: number;
    /** At most this many candidates are waited for inside one chat reply; more finish in the background. */
    readonly waitMax: number;
    /** Whether the tools return the verdict and agreement (off: findings, criteria, evidence and confidence only). */
    readonly showVerdict: boolean;
  };
}

export type HikuEnv = Readonly<Record<string, string | undefined>>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_RE = /^[a-z0-9][a-z0-9.-]{0,99}$/;

class Reader {
  readonly problems: string[] = [];
  constructor(private readonly env: HikuEnv) {}

  raw(name: string): string | undefined {
    const value = this.env[name];
    return typeof value === 'string' ? value.trim() : undefined;
  }

  bool(name: string, fallback: boolean): boolean {
    const value = this.raw(name);
    if (value === undefined || value === '') return fallback;
    if (value === 'true') return true;
    if (value === 'false') return false;
    this.problems.push(`${name} must be exactly "true" or "false"; treated as false`);
    return false;
  }

  int(name: string, fallback: number, min: number, max: number): number {
    const value = this.raw(name);
    if (value === undefined || value === '') return fallback;
    if (!/^\d{1,12}$/.test(value)) {
      this.problems.push(`${name} must be a whole number between ${min} and ${max}; using ${fallback}`);
      return fallback;
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      this.problems.push(`${name} must be a whole number between ${min} and ${max}; using ${fallback}`);
      return fallback;
    }
    return parsed;
  }

  decimal(name: string, fallback: number, min: number, max: number): number {
    const value = this.raw(name);
    if (value === undefined || value === '') return fallback;
    if (!/^\d{1,6}(\.\d{1,4})?$/.test(value)) {
      this.problems.push(`${name} must be a number between ${min} and ${max}; using ${fallback}`);
      return fallback;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
      this.problems.push(`${name} must be a number between ${min} and ${max}; using ${fallback}`);
      return fallback;
    }
    return parsed;
  }
}

function readEffort(reader: Reader): HikuEffort {
  const value = reader.raw('HIKU_EFFORT') ?? '';
  if (value === '') return HIKU_EFFORT_REQUESTED;
  if ((HIKU_EFFORTS as readonly string[]).includes(value)) return value as HikuEffort;
  reader.problems.push(`HIKU_EFFORT must be one of ${HIKU_EFFORTS.join(', ')}; using ${HIKU_EFFORT_REQUESTED}`);
  return HIKU_EFFORT_REQUESTED;
}

function readEngine(reader: Reader): HikuEngineKind {
  const value = reader.raw('HIKU_ENGINE') ?? '';
  if (value === '' || value === 'step') return 'step';
  if (value === 'continuous') return 'continuous';
  reader.problems.push('HIKU_ENGINE must be step or continuous; using step');
  return 'step';
}

function readPilot(reader: Reader): HikuPilot {
  const value = reader.raw('HIKU_PILOT_USER_IDS');
  if (value === undefined || value === '') return { mode: 'none' };
  if (value === '*') return { mode: 'all' };
  const ids = new Set<string>();
  for (const part of value.split(',')) {
    const id = part.trim().toLowerCase();
    if (id === '') continue;
    if (!UUID_RE.test(id)) {
      reader.problems.push('HIKU_PILOT_USER_IDS must be "*" or a comma-separated list of user ids; nobody is allowed');
      return { mode: 'none' };
    }
    ids.add(id);
  }
  if (ids.size === 0) return { mode: 'none' };
  return { mode: 'list', ids };
}

function readBrainUrl(reader: Reader): string | null {
  const value = reader.raw('HIKU_BRAIN_URL');
  if (value === undefined || value === '') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
    if (url.username || url.password || url.search || url.hash) throw new Error('parts');
    if (url.pathname !== '/' && url.pathname !== '') throw new Error('path');
    return url.origin;
  } catch {
    reader.problems.push('HIKU_BRAIN_URL must be a plain http(s) origin such as http://host:80');
    return null;
  }
}

function readBrainSecret(reader: Reader): string | null {
  const value = reader.raw('HIKU_BRAIN_SECRET');
  if (value === undefined || value === '') return null;
  if (value.length < 32 || /\s/.test(value)) {
    reader.problems.push('HIKU_BRAIN_SECRET must be at least 32 characters with no spaces');
    return null;
  }
  return value;
}

/**
 * Read every Hiku setting. Never throws: a malformed value becomes its safe default and a line in
 * `problems` (names and bounds only, never a value).
 */
export function readHikuConfig(env: HikuEnv): { config: HikuConfig; problems: string[] } {
  const reader = new Reader(env);
  const enabled = reader.bool('HIKU_ENABLED', false);
  const pilot = readPilot(reader);

  let model = reader.raw('HIKU_CHAT_MODEL') ?? '';
  if (model === '') model = 'claude-opus-5-6';
  else if (!MODEL_RE.test(model)) {
    reader.problems.push('HIKU_CHAT_MODEL is not a model id; using claude-opus-5-6');
    model = 'claude-opus-5-6';
  }

  const url = readBrainUrl(reader);
  const secret = readBrainSecret(reader);

  const capabilities = {} as Record<HikuCapability, boolean>;
  for (const key of HIKU_CAPABILITIES) {
    const sw = HIKU_CAPABILITY_SWITCHES[key];
    capabilities[key] = reader.bool(sw.name, sw.default);
  }

  // Slice 1 review (owner, 2026-12-17: "looking things up let it keeps going until it has the answer"; this
  // overrides R17's per-turn numbers): 12 steps, 25 tool calls, 100 loopback requests, 300 s per turn.
  const stepsPerTurn = reader.int('HIKU_MAX_STEPS_PER_TURN', 12, 1, 12);
  const config: HikuConfig = {
    enabled,
    pilot,
    model,
    effort: readEffort(reader),
    engine: readEngine(reader),
    continuous: {
      maxMs: reader.int('HIKU_CONTINUOUS_MAX_MS', 600_000, 60_000, 600_000),
      maxUsd: reader.decimal('HIKU_CONTINUOUS_MAX_USD', 2, 0.1, 5),
      maxCalls: HIKU_CONTINUOUS_MAX_CALLS,
      sessionColdMin: reader.int('HIKU_SESSION_COLD_MIN', 55, 0, 10_080),
      sessionColdMinBytes: reader.int('HIKU_SESSION_COLD_MIN_BYTES', 150_000, 0, 268_435_456),
      resultTables: reader.bool('HIKU_RESULT_TABLES', true),
    },
    brain: {
      url,
      secret,
      ready: url !== null && secret !== null,
      stepTimeoutMs: reader.int('HIKU_BRAIN_STEP_TIMEOUT_MS', 125_000, 5_000, 180_000),
      healthTimeoutMs: reader.int('HIKU_BRAIN_HEALTH_TIMEOUT_MS', 5_000, 500, 30_000),
      breakerFailures: reader.int('HIKU_BRAIN_BREAKER_FAILURES', 5, 1, 50),
      breakerCooldownMs: reader.int('HIKU_BRAIN_BREAKER_COOLDOWN_MS', 30_000, 1_000, 600_000),
    },
    limits: {
      stepsPerTurn,
      toolCallsPerStep: reader.int('HIKU_MAX_TOOL_CALLS_PER_STEP', 3, 1, 3),
      toolCallsPerTurn: reader.int('HIKU_MAX_TOOL_CALLS_PER_TURN', 25, 1, 25),
      liveProposalsPerTurn: reader.int('HIKU_MAX_LIVE_PROPOSALS_PER_TURN', 2, 1, 2),
      loopbackPerTurn: reader.int('HIKU_MAX_LOOPBACK_PER_TURN', 100, 1, 100),
      turnWallClockMs: reader.int('HIKU_TURN_WALL_CLOCK_MS', 300_000, 10_000, 300_000),
    },
    budgets: {
      userDailySteps: reader.int('HIKU_USER_DAILY_STEPS', 100, 1, 10_000),
      userDailyUsd: reader.decimal('HIKU_USER_DAILY_USD', 5, 0.01, 1_000),
      globalDailySteps: reader.int('HIKU_GLOBAL_DAILY_STEPS', 300, 1, 100_000),
      globalDailyUsd: reader.decimal('HIKU_GLOBAL_DAILY_USD', 15, 0.01, 10_000),
      stepMaxUsd: reader.decimal('HIKU_STEP_MAX_USD', 0.5, 0.01, 5),
    },
    concurrency: {
      globalRunning: reader.int('HIKU_GLOBAL_RUNNING_TURNS', 2, 1, 50),
      userRunning: reader.int('HIKU_USER_RUNNING_TURNS', 1, 1, 10),
      userQueued: reader.int('HIKU_USER_QUEUED_TURNS', 1, 1, 10),
      queueMax: reader.int('HIKU_QUEUE_MAX', 10, 1, 100),
      queueMaxWaitMs: reader.int('HIKU_QUEUE_MAX_WAIT_MS', 300_000, 5_000, 1_800_000),
    },
    lease: {
      seconds: reader.int('HIKU_TURN_LEASE_SECONDS', 90, 30, 600),
      renewEveryMs: reader.int('HIKU_TURN_LEASE_RENEW_MS', 20_000, 1_000, 60_000),
      claimRetryMs: reader.int('HIKU_CLAIM_RETRY_MS', 1_000, 100, 1_000),
    },
    allowanceStopAt: reader.decimal('HIKU_ALLOWANCE_STOP_AT', 0.95, 0.1, 1),
    context: {
      maxMessages: reader.int('HIKU_CONTEXT_MAX_MESSAGES', 30, 2, 100),
      maxChars: reader.int('HIKU_CONTEXT_MAX_CHARS', 60_000, 5_000, 200_000),
      sayMaxChars: 4_000,
      longChatMessages: 300,
      untrustedMaxChars: 30_000,
    },
    pendingActionTtlSeconds: reader.int('HIKU_PENDING_ACTION_TTL_SECONDS', 600, 60, 3_600),
    toolTimeoutMs: reader.int('HIKU_TOOL_TIMEOUT_MS', 20_000, 1_000, 60_000),
    pollMaxHeld: reader.int('HIKU_POLL_MAX_HELD', 12, 1, 20),
    pollMaxHeldPerUser: reader.int('HIKU_POLL_MAX_HELD_PER_USER', 2, 1, 10),
    maxActiveConversations: reader.int('HIKU_MAX_ACTIVE_CONVERSATIONS', 200, 1, 10_000),
    capabilities: Object.freeze(capabilities),
    digestEnabled: reader.bool('HIKU_DIGEST_ENABLED', false),
    reviews: {
      concurrency: reader.int('HIKU_REVIEW_CONCURRENCY', 1, 1, 2),
      dailyUsd: reader.decimal('HIKU_REVIEW_DAILY_USD', 3, 0.01, 1_000),
      waitMax: reader.int('HIKU_REVIEW_WAIT_MAX', 6, 1, 20),
      showVerdict: reader.bool('HIKU_REVIEW_SHOW_VERDICT', false),
    },
  };
  // The lease must outlive several renewals, or one slow renewal loses the slot.
  if (config.lease.renewEveryMs * 3 > config.lease.seconds * 1000) {
    reader.problems.push('HIKU_TURN_LEASE_RENEW_MS must be at most a third of the lease; using 20000 / 90');
    (config as { lease: HikuConfig['lease'] }).lease = { seconds: 90, renewEveryMs: 20_000, claimRetryMs: config.lease.claimRetryMs };
  }
  return { config: deepFreeze(config), problems: reader.problems };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !(value instanceof Set)) {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** Whether a user may use Hiku at all under the pilot list (the role check is separate). */
export function isPilotUser(config: HikuConfig, userId: string): boolean {
  if (config.pilot.mode === 'all') return true;
  if (config.pilot.mode === 'none') return false;
  return config.pilot.ids.has(userId.toLowerCase());
}
