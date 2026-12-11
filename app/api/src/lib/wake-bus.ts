/**
 * lib/wake-bus.ts: process-local "there is work now" signals (M045 S3, design 1B).
 *
 * WHY. Every background loop sleeps between ticks, and today the only thing
 * that ends a sleep is its timer. A webhook that records a receipt, a route
 * that enables a mapping or a phone event that frees a fleet slot therefore
 * waits for the next timer of the loop that serves it: up to 60 s. The bus lets
 * the code that just wrote the work say so, and the loop that serves it runs
 * now instead (after the scheduler's short coalescing delay).
 *
 * SHAPE. A closed list of keys ({@link WAKE_KEYS}); a loop subscribes with
 * {@link registerWake} (the scheduler does this for every loop that declares
 * `wakeKeys`); a writer calls {@link wake} AFTER its write returned. Process
 * local by design: another machine sees the work on its own timer, or on the
 * work probe (S4) once that ships. Correctness never depends on a wake: a
 * missed wake costs exactly today's delay, never more.
 *
 * SWITCH `LOOP_WAKE_MODE` = `off` (default) | `on`. Off, {@link wake} returns
 * at once and delivers nothing, so every loop runs on its timer exactly as
 * before this module existed. Read on every call, so a test (or a restarted
 * process) sees the current value.
 *
 * NEVER IN THE WAY. {@link wake} is synchronous, never throws, never awaits and
 * never does I/O: a subscriber only re-arms a timer. A caller on a request path
 * (a webhook) can therefore call it without delaying its answer.
 *
 * BOUNDED. A wake storm costs at most what the scheduler's coalescing and
 * single-flight allow (one tick per loop per coalescing window). Keys fed by an
 * unauthenticated source (a rejected webhook wakes the reconcile) are also
 * rate-limited here ({@link WAKE_MIN_GAP_MS}).
 *
 * PRIVACY. Keys are fixed names. No id, payload or provider text ever passes
 * through the bus.
 */

// NO IMPORTS, on purpose: `Queue` (lib/queue/index.ts) imports this module,
// and the phone Canary-1 CLI's import closure reaches `Queue` and must stay
// free of the API's runtime packages (phone-canary1-import-closure.test.ts).
// So no metrics counter either (its sink is a no-op in production anyway).

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.LOOP_WAKE_MODE];
void _contractVisibleEnvReads;

/**
 * Every queue a loop may be woken for: the queues whose serving loop declares
 * a wake key in S3 (the Ashby runner, the Ashby questions runner, the phone
 * dial runner). Kept as literals (not imported constants) so this module
 * imports nothing from the runtimes it serves; the S3 test pins each literal
 * against the runtime's exported constant. A queue not listed is simply not
 * woken: its loop runs on its timer, as before.
 */
export const WAKE_QUEUE_NAMES = [
  'ashby.signal',
  'ashby.import',
  'ashby.ingestion',
  'ashby.profile',
  'candidate.questions',
  'question.parts',
  'phone.dial',
] as const;

export type WakeQueueName = (typeof WAKE_QUEUE_NAMES)[number];

/** The closed key list. Adding a key is a code change, reviewed here. */
export const WAKE_KEYS = [
  ...WAKE_QUEUE_NAMES.map((name) => `queue:${name}` as const),
  /** Ashby reconcile: a mapping enabled/resumed/repointed, a webhook rejected or answered 5xx. */
  'ashby:reconcile',
  /** Ashby progress: an application's progress row was marked due now. */
  'ashby:progress',
  /** Ashby operation pass: an operation (tag, scorecard, invite) was enqueued or retried. */
  'ashby:operation',
  /** Phone due pass: an engagement may have become dialable (or a fleet slot freed). */
  'phone:due',
  /** Phone finalization: a call ended. No loop subscribes in S3 (see the report). */
  'phone:finalize',
  /** Candidate list facts refresher (step 3, S9). No loop subscribes in S3. */
  'candidate-facts',
] as const;

export type WakeKey = (typeof WAKE_KEYS)[number];

const KEY_SET: ReadonlySet<string> = new Set<string>(WAKE_KEYS);

/** True when `value` is one of the closed keys. */
export function isWakeKey(value: unknown): value is WakeKey {
  return typeof value === 'string' && KEY_SET.has(value);
}

/** The key for a queue name, or null when the queue is not on the closed list. */
export function queueWakeKey(queueName: string): WakeKey | null {
  const key = `queue:${queueName}`;
  return isWakeKey(key) ? key : null;
}

export type LoopWakeMode = 'off' | 'on';

/** `LOOP_WAKE_MODE`: exactly `on` (case and space ignored) turns wakes on; anything else is off. */
export function loopWakeMode(source: NodeJS.ProcessEnv = process.env): LoopWakeMode {
  return (source.LOOP_WAKE_MODE ?? '').trim().toLowerCase() === 'on' ? 'on' : 'off';
}

/**
 * Minimum gap between two DELIVERED wakes of one key, for keys whose loop is
 * expensive or that an unauthenticated request can trigger. A rejected webhook
 * wakes the reconcile; without this, anyone able to post garbage to the
 * webhook URL could run a reconcile pass (Ashby calls) every coalescing
 * window. 30 s keeps that below the reconcile's own legacy cadence (30 to
 * 60 s). A wake inside the gap is dropped, not deferred: that event waits for
 * the loop's timer, which is never longer than before M045.
 */
export const WAKE_MIN_GAP_MS: Readonly<Partial<Record<WakeKey, number>>> = Object.freeze({
  'ashby:reconcile': 30_000,
  // A due pass is the phone lane's most expensive read (gate, backlog, due
  // rows). An import of hundreds of candidates ensures hundreds of
  // engagements; without a gap the due pass would run back to back for the
  // whole import. 2 s still beats its own 7.5 to 15 s cadence by far.
  'phone:due': 2_000,
});

const subscribers = new Map<WakeKey, Set<() => void>>();
const lastDeliveredAt = new Map<WakeKey, number>();
let clock: () => number = () => Date.now();

/**
 * Subscribe `fn` to `key`. Returns the unsubscribe function (idempotent). An
 * unknown key is refused (returns a no-op unsubscribe) rather than widening
 * the closed list at run time.
 */
export function registerWake(key: WakeKey, fn: () => void): () => void {
  if (!isWakeKey(key) || typeof fn !== 'function') return () => {};
  let set = subscribers.get(key);
  if (!set) {
    set = new Set();
    subscribers.set(key, set);
  }
  // A distinct wrapper per registration, so registering the same function
  // twice yields two independent subscriptions with independent unsubscribes.
  const entry = (): void => fn();
  set.add(entry);
  return () => {
    const current = subscribers.get(key);
    if (!current) return;
    current.delete(entry);
    if (current.size === 0) subscribers.delete(key);
  };
}

/**
 * Signal that work for `key` exists now. Returns true when at least one
 * subscriber was told. With `LOOP_WAKE_MODE` off, an unknown key, no
 * subscriber, or inside the key's minimum gap: returns false and does nothing.
 * Never throws.
 */
export function wake(key: WakeKey): boolean {
  try {
    if (loopWakeMode() !== 'on') return false;
    if (!isWakeKey(key)) return false;
    const set = subscribers.get(key);
    if (!set || set.size === 0) return false;
    const gap = WAKE_MIN_GAP_MS[key];
    if (gap !== undefined) {
      const nowMs = clock();
      const last = lastDeliveredAt.get(key);
      if (last !== undefined && nowMs - last < gap) {
        return false;
      }
      lastDeliveredAt.set(key, nowMs);
    }
    let delivered = false;
    for (const fn of [...set]) {
      try {
        fn();
        delivered = true;
      } catch {
        // A subscriber must never break the writer that woke it.
      }
    }
    return delivered;
  } catch {
    return false;
  }
}

/** {@link wake} for a queue name; a queue off the closed list is a no-op. */
export function wakeQueue(queueName: string): boolean {
  const key = queueWakeKey(queueName);
  return key === null ? false : wake(key);
}

/** Test seam: forget every subscription and throttle stamp; optionally pin the clock. */
export function resetWakeBusForTests(nowMs?: () => number): void {
  subscribers.clear();
  lastDeliveredAt.clear();
  clock = nowMs ?? (() => Date.now());
}

/** Number of live subscriptions for `key` (tests and health only). */
export function wakeSubscriberCount(key: WakeKey): number {
  return subscribers.get(key)?.size ?? 0;
}
