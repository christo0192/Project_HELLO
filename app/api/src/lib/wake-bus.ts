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
 * process) sees the current value. Phone keys also need `PHONE_WAKE_MODE=on`
 * (default off), so turning wakes on for Ashby changes no phone timing.
 *
 * NEVER IN THE WAY. {@link wake} is synchronous, never throws, never awaits and
 * never does I/O: a subscriber only re-arms a timer. A caller on a request path
 * (a webhook) can therefore call it without delaying its answer.
 *
 * BOUNDED. A wake storm costs at most what the scheduler's coalescing and
 * single-flight allow (one tick per loop per coalescing window). Sources that
 * can arrive in bulk or unauthenticated (a rejected webhook waking the
 * reconcile, an import ensuring engagements) are also rate-limited here per
 * source, with one trailing wake at the end of the gap
 * ({@link WAKE_MIN_GAP_MS}).
 *
 * PRIVACY. Keys are fixed names. No id, payload or provider text ever passes
 * through the bus.
 */

// NO IMPORTS, on purpose: `Queue` (lib/queue/index.ts) imports this module,
// and the phone Canary-1 CLI's import closure reaches `Queue` and must stay
// free of the API's runtime packages (phone-canary1-import-closure.test.ts).
// So no metrics counter either (its sink is a no-op in production anyway).

// The env-contract checker scans for `process.env.<VAR>` literals.
const _contractVisibleEnvReads = [process.env.LOOP_WAKE_MODE, process.env.PHONE_WAKE_MODE];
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
  /**
   * WhatsApp chat (simulation 2026-12-22): the webhook stored a typed message the chat answers (Christy or
   * Lexy). Wakes the `whatsapp-chat` loop instead of waiting for its timer (up to 60 s when idle).
   */
  'whatsapp:chat',
  /**
   * WhatsApp sender: a reply was queued (a chat turn settled, or the webhook's action queued a fixed reply).
   * Wakes the `whatsapp-sender` loop instead of waiting for its timer (up to 60 s when idle).
   */
  'whatsapp:sender',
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

/**
 * `LOOP_WAKE_MODE`: exactly `on` (case and surrounding space ignored) turns
 * wakes on; unset, empty or anything else is off (today). The repo's on/off
 * switches (QUESTION_PARTS_AUTO, PHONE_M036_BUNDLE, ...) accept exactly `on`, so
 * `true` and `1` are NOT accepted here either; an unrecognised value is
 * reported once at boot (`lib/scheduler-modes.ts`) and means off.
 */
export function loopWakeMode(source: NodeJS.ProcessEnv = process.env): LoopWakeMode {
  return (source.LOOP_WAKE_MODE ?? '').trim().toLowerCase() === 'on' ? 'on' : 'off';
}

/**
 * `PHONE_WAKE_MODE` (default off): the phone lane's own wake switch, on top of
 * LOOP_WAKE_MODE. Off, no phone loop subscribes and no `phone:*` or
 * `queue:phone.dial` wake is delivered, so phone timing is exactly today's
 * even with every other wake on. The owner decides the phone flow.
 */
export function phoneWakeMode(source: NodeJS.ProcessEnv = process.env): LoopWakeMode {
  return (source.PHONE_WAKE_MODE ?? '').trim().toLowerCase() === 'on' ? 'on' : 'off';
}

/** True for the keys that belong to the phone lane (gated by PHONE_WAKE_MODE too). */
export function isPhoneWakeKey(key: WakeKey): boolean {
  return key.startsWith('phone:') || key === 'queue:phone.dial';
}

/**
 * Where a wake comes from, for the keys whose rate depends on it. Closed list.
 *  - `unauthenticated`: a rejected webhook (anyone can post to the URL).
 *  - `engagement_ensured`: an import ensured a phone engagement (hundreds per batch).
 *  - `call_ended`: an attempt ended (a fleet slot is free).
 *  - `default`: everything else (an admin action, a 5xx we owe a retry for, ...).
 */
export type WakeSource = 'default' | 'unauthenticated' | 'engagement_ensured' | 'call_ended';

/**
 * Minimum gap between two DELIVERED wakes of one key from one source. A wake
 * inside the gap is DEFERRED, not dropped: one trailing wake is delivered at
 * the end of the gap (a burst inside the gap coalesces into it), so no event
 * waits longer than the gap.
 *  - `ashby:reconcile` from a rejected (unauthenticated) webhook: 30 s, so
 *    posting garbage to the webhook URL cannot run a reconcile pass (Ashby
 *    calls) more than twice a minute. Admin actions and 5xx recovery are
 *    authenticated and go through at once (the scheduler's 200 ms coalescing
 *    still applies).
 *  - `phone:due` from an import's ensured engagement: 7.5 s, the due loop's
 *    shortest base interval (15 s x 0.5), so an import never runs the due pass
 *    more often than its own cadence could. From an ended call: 2 s.
 */
export const WAKE_MIN_GAP_MS: Readonly<Partial<Record<WakeKey, Partial<Record<WakeSource, number>>>>> = Object.freeze({
  'ashby:reconcile': { unauthenticated: 30_000 },
  'phone:due': { default: 2_000, call_ended: 2_000, engagement_ensured: 7_500 },
});

/** The gap for a key and source (0 = none). */
export function wakeMinGapMs(key: WakeKey, source: WakeSource = 'default'): number {
  return WAKE_MIN_GAP_MS[key]?.[source] ?? 0;
}

type TimerHandle = { unref?: () => void } | unknown;

const subscribers = new Map<WakeKey, Set<() => void>>();
const lastDeliveredAt = new Map<string, number>();
const trailing = new Map<string, TimerHandle>();
let clock: () => number = () => Date.now();
let setTimer: (fn: () => void, ms: number) => TimerHandle = (fn, ms) => setTimeout(fn, ms);
let clearTimer: (h: TimerHandle) => void = (h) => clearTimeout(h as ReturnType<typeof setTimeout>);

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

function enabledFor(key: WakeKey): boolean {
  if (loopWakeMode() !== 'on') return false;
  return !isPhoneWakeKey(key) || phoneWakeMode() === 'on';
}

function deliver(key: WakeKey): boolean {
  const set = subscribers.get(key);
  if (!set || set.size === 0) return false;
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
}

/**
 * Signal that work for `key` exists now. Returns true when the wake was taken:
 * delivered now, or (inside the source's minimum gap) deferred to one trailing
 * delivery at the end of the gap. False, doing nothing: LOOP_WAKE_MODE off
 * (or PHONE_WAKE_MODE off for a phone key), an unknown key, or no subscriber.
 * Synchronous, no I/O, never throws.
 */
export function wake(key: WakeKey, source: WakeSource = 'default'): boolean {
  try {
    if (!isWakeKey(key) || !enabledFor(key)) return false;
    const set = subscribers.get(key);
    if (!set || set.size === 0) return false;
    const gap = wakeMinGapMs(key, source);
    if (gap <= 0) return deliver(key);
    const slot = `${key}|${source}`;
    const nowMs = clock();
    const last = lastDeliveredAt.get(slot);
    if (last === undefined || nowMs - last >= gap) {
      lastDeliveredAt.set(slot, nowMs);
      return deliver(key);
    }
    // Inside the gap: ONE trailing wake at its end (a burst coalesces into it).
    if (!trailing.has(slot)) {
      const handle = setTimer(() => {
        trailing.delete(slot);
        try {
          if (!enabledFor(key)) return;
          lastDeliveredAt.set(slot, clock());
          deliver(key);
        } catch {
          /* never throws */
        }
      }, Math.max(1, last + gap - nowMs));
      const h = handle as { unref?: () => void } | undefined;
      if (h && typeof h.unref === 'function') h.unref();
      trailing.set(slot, handle);
    }
    return true;
  } catch {
    return false;
  }
}

/** {@link wake} for a queue name; a queue off the closed list is a no-op. */
export function wakeQueue(queueName: string): boolean {
  const key = queueWakeKey(queueName);
  return key === null ? false : wake(key);
}

/**
 * Test seam: forget every subscription, throttle stamp and pending trailing
 * wake; optionally pin the clock and the timer.
 */
export function resetWakeBusForTests(
  nowMs?: () => number,
  timers?: { setTimer: (fn: () => void, ms: number) => unknown; clearTimer: (h: unknown) => void },
): void {
  for (const h of trailing.values()) {
    try { clearTimer(h); } catch { /* ignore */ }
  }
  trailing.clear();
  subscribers.clear();
  lastDeliveredAt.clear();
  clock = nowMs ?? (() => Date.now());
  setTimer = timers?.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  clearTimer = timers?.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
}

/** Number of live subscriptions for `key` (tests and health only). */
export function wakeSubscriberCount(key: WakeKey): number {
  return subscribers.get(key)?.size ?? 0;
}
