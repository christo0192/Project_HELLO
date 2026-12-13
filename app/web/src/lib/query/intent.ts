/**
 * lib/query/intent.ts — the prefetch guard (M045 S14, design 4c). Pure: no API, no network, no cache
 * import, so the sidebar link that uses it stays clear of the data layer (pages/shared-structure.test.ts
 * walks the shared-only page's imports, the sidebar's included).
 *
 * A link "means" to be opened when the pointer rests on it or keyboard focus lands on it for
 * `PREFETCH_DELAY_MS` (a sidebar link) or `ROW_PREFETCH_DELAY_MS` (a candidate row: a list has many,
 * and a pointer crossing it should not read each one). Then, and only then, its prefetch runs:
 *   - never on a touch device (no hover: a tap is already the click) and never for a touch pointer;
 *   - never while the browser reports `saveData`;
 *   - at most `PREFETCH_MAX_IN_FLIGHT` API READS in flight across the tab, counted by the reads each
 *     prefetch may make (`PrefetchTask.requests`), so four route prefetches of several reads each can
 *     never put more than four reads on the database at once; a further intent is dropped, not queued.
 * A prefetch is a normal authenticated read of an unaudited endpoint (route-prefetch.ts says which).
 */
import { useCallback, useEffect, useRef } from 'react';

/** Dwell before a sidebar link's prefetch. */
export const PREFETCH_DELAY_MS = 100;
/** Dwell before a candidate row's prefetch (`GET /api/candidates/:id`). */
export const ROW_PREFETCH_DELAY_MS = 300;
/** The most API reads prefetches may have in flight at once, across the tab. */
export const PREFETCH_MAX_IN_FLIGHT = 4;

/**
 * A prefetch. `requests`: the most API reads it makes (a route's named reads); absent, one. A task that
 * names more than the bound takes the whole bound (it runs only when no other prefetch is in flight).
 */
export type PrefetchTask = (() => Promise<unknown> | void) & { requests?: number };

/** The reads a task holds while it runs: at least one, at most the bound. */
function requestsOf(task: PrefetchTask): number {
  const declared = task.requests;
  if (typeof declared !== 'number' || !Number.isFinite(declared)) return 1;
  return Math.min(PREFETCH_MAX_IN_FLIGHT, Math.max(1, Math.floor(declared)));
}

/** What the guard reads from the browser; a parameter so tests can state it. */
export interface PrefetchEnvironment {
  /** `(hover: none)` matches: a touch-first device. */
  noHover: boolean;
  /** `navigator.connection.saveData`. */
  saveData: boolean;
}

export function browserPrefetchEnvironment(): PrefetchEnvironment {
  const noHover =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(hover: none)').matches;
  const connection =
    typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: { saveData?: unknown } }).connection : undefined;
  return { noHover, saveData: connection?.saveData === true };
}

/** Whether this browser may prefetch at all. */
export function prefetchAllowed(env: PrefetchEnvironment = browserPrefetchEnvironment()): boolean {
  return !env.noHover && !env.saveData;
}

let inFlight = 0;

/** API reads held by the prefetches running now (each prefetch holds its `requests`). */
export function prefetchesInFlight(): number {
  return inFlight;
}

/** Tests only. */
export function resetPrefetchGuardForTests(): void {
  inFlight = 0;
}

/**
 * Run one prefetch if its reads fit under the tab's bound; false when it was dropped. The task's own
 * failure is swallowed: a prefetch never shows anything, and the page's real read reports its own errors.
 */
export function runBoundedPrefetch(
  task: PrefetchTask,
  env: PrefetchEnvironment = browserPrefetchEnvironment(),
): boolean {
  const requests = requestsOf(task);
  if (!prefetchAllowed(env) || inFlight + requests > PREFETCH_MAX_IN_FLIGHT) return false;
  inFlight += requests;
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    inFlight -= requests;
  };
  try {
    Promise.resolve(task()).then(done, done);
  } catch {
    done();
  }
  return true;
}

/** The handlers a link spreads on itself. */
export interface PrefetchIntentHandlers {
  onPointerEnter: (event: { pointerType?: string }) => void;
  onPointerLeave: () => void;
  onFocus: () => void;
  onBlur: () => void;
}

/**
 * Hover / focus intent for one link: `prefetch` runs (bounded, see above) after the pointer or focus
 * has stayed `delayMs` (`PREFETCH_DELAY_MS` unless given). Leaving or blurring before then cancels it.
 * No `prefetch`, no timers.
 */
export function usePrefetchIntent(
  prefetch: PrefetchTask | undefined,
  delayMs: number = PREFETCH_DELAY_MS,
): PrefetchIntentHandlers {
  const timer = useRef<number | null>(null);
  const latest = useRef(prefetch);
  latest.current = prefetch;
  const delay = useRef(delayMs);
  delay.current = delayMs;
  const cancel = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);
  const arm = useCallback(() => {
    if (!latest.current || timer.current !== null || !prefetchAllowed()) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      const task = latest.current;
      if (task) runBoundedPrefetch(task);
    }, delay.current);
  }, []);
  useEffect(() => cancel, [cancel]);
  return {
    onPointerEnter: useCallback(
      (event: { pointerType?: string }) => {
        if (event.pointerType === 'touch') return;
        arm();
      },
      [arm],
    ),
    onPointerLeave: cancel,
    onFocus: arm,
    onBlur: cancel,
  };
}
