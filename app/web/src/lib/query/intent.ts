/**
 * lib/query/intent.ts — the prefetch guard (M045 S14, design 4c). Pure: no API, no network, no cache
 * import, so the sidebar link that uses it stays clear of the data layer (pages/shared-structure.test.ts
 * walks the shared-only page's imports, the sidebar's included).
 *
 * A link "means" to be opened when the pointer rests on it or keyboard focus lands on it for
 * `PREFETCH_DELAY_MS`. Then, and only then, its prefetch runs:
 *   - never on a touch device (no hover: a tap is already the click) and never for a touch pointer;
 *   - never while the browser reports `saveData`;
 *   - at most `PREFETCH_MAX_IN_FLIGHT` at once across the tab; a further intent is dropped, not queued.
 * A prefetch is a normal authenticated read of an unaudited endpoint (route-prefetch.ts says which).
 */
import { useCallback, useEffect, useRef } from 'react';

export const PREFETCH_DELAY_MS = 100;
export const PREFETCH_MAX_IN_FLIGHT = 4;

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

/** Prefetches running now. */
export function prefetchesInFlight(): number {
  return inFlight;
}

/** Tests only. */
export function resetPrefetchGuardForTests(): void {
  inFlight = 0;
}

/**
 * Run one prefetch if the tab is under its bound; false when it was dropped. The task's own failure is
 * swallowed: a prefetch never shows anything, and the page's real read reports its own errors.
 */
export function runBoundedPrefetch(
  task: () => Promise<unknown> | void,
  env: PrefetchEnvironment = browserPrefetchEnvironment(),
): boolean {
  if (!prefetchAllowed(env) || inFlight >= PREFETCH_MAX_IN_FLIGHT) return false;
  inFlight += 1;
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    inFlight -= 1;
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
 * has stayed `PREFETCH_DELAY_MS`. Leaving or blurring before then cancels it. No `prefetch`, no timers.
 */
export function usePrefetchIntent(prefetch: (() => Promise<unknown> | void) | undefined): PrefetchIntentHandlers {
  const timer = useRef<number | null>(null);
  const latest = useRef(prefetch);
  latest.current = prefetch;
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
    }, PREFETCH_DELAY_MS);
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
