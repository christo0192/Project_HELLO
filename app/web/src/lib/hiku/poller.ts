/**
 * Ask Hiku (M047): the long-poll loop for ONE conversation, following design 3.8 exactly.
 *
 *   - It polls only while the conversation's cached turn is `queued` or `running` (`isActive`).
 *   - It stops on `turn_end`, on a pending confirmation card (both reported by `apply`), on
 *     `idle: true`, and on an error that is not worth retrying.
 *   - At least 2 s between the START of one poll and the start of the next; `retry_after_ms` (the API's
 *     held-poll cap) waits at least that long.
 *   - Never more than one poll in flight: the loop is sequential and `start()` while it runs does nothing.
 *   - `dispose()` aborts the poll in flight (unmount, or the page moved to another conversation).
 *   - A 429 (the server's held-poll cap) waits as `retry_after_ms` does: its `Retry-After`, else 5 s; it is
 *     not a failure.
 *   - A transient failure (network, 5xx) is retried with backoff (2 s, 4 s, 8 s); the third failure in a
 *     row, or any other 4xx, ends the loop and reports it (`onError(…, true)`).
 *   - Hidden for more than 60 s: the loop stops before its next poll; `onVisible()` makes one catch-up
 *     poll (design 8.5).
 *
 * No React here: the hook (useHikuEvents) wires it to the query cache, and tests drive it with fake timers.
 */
import { ApiError } from '../api-client';
import type { HikuEventsResponse } from './types';

export const POLL_MIN_GAP_MS = 2_000;
export const HIDDEN_STOP_MS = 60_000;
export const ERROR_BACKOFF_MS = [2_000, 4_000, 8_000] as const;
export const RATE_LIMIT_WAIT_MS = 5_000;

export type ApplyOutcome = 'continue' | 'stop';

export interface PollerDeps {
  /** One long-poll request. */
  fetchEvents: (after: number, signal: AbortSignal) => Promise<HikuEventsResponse>;
  /** The cursor: the highest stored seq. */
  afterSeq: () => number;
  /** Whether the conversation's turn is queued or running. */
  isActive: () => boolean;
  /** Write the batch into the cache; 'stop' on turn_end or a pending card. */
  apply: (response: HikuEventsResponse) => ApplyOutcome;
  /** The server says no turn is active. */
  onIdle?: () => void;
  /** A failed poll; `final` when the loop gave up. */
  onError?: (error: unknown, final: boolean) => void;
  /** A poll succeeded after an error had been reported. */
  onRecovered?: () => void;
  /** Whether the tab is hidden, and since when (ms on `now`'s clock). */
  hiddenSince?: () => number | null;
  now?: () => number;
}

function retryable(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === 0 || error.status >= 500;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export class HikuPoller {
  private readonly deps: PollerDeps;
  private readonly now: () => number;
  private controller: AbortController | null = null;
  private lastStart = Number.NEGATIVE_INFINITY;
  private pausedForHidden = false;
  private disposed = false;
  /** Number of polls started (for tests and diagnostics). */
  polls = 0;

  constructor(deps: PollerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  /** True while the loop runs (a poll in flight or waiting for its gap). */
  get running(): boolean {
    return this.controller !== null;
  }

  /** Start the loop if the turn is active and no loop runs. */
  start(): void {
    if (this.disposed || this.controller || !this.deps.isActive()) return;
    const controller = new AbortController();
    this.controller = controller;
    void this.loop(controller).finally(() => {
      if (this.controller === controller) this.controller = null;
    });
  }

  /** The tab came back: one catch-up poll if the loop had stopped for being hidden. */
  onVisible(): void {
    if (!this.pausedForHidden) return;
    this.pausedForHidden = false;
    this.start();
  }

  /** Abort the poll in flight and never poll again. */
  dispose(): void {
    this.disposed = true;
    this.controller?.abort();
    this.controller = null;
  }

  private hiddenTooLong(): boolean {
    const since = this.deps.hiddenSince?.() ?? null;
    return since !== null && this.now() - since > HIDDEN_STOP_MS;
  }

  private async loop(controller: AbortController): Promise<void> {
    const { signal } = controller;
    let errors = 0;
    let delay = 0;
    while (!signal.aborted) {
      if (!this.deps.isActive()) return;
      if (this.hiddenTooLong()) {
        this.pausedForHidden = true;
        return;
      }
      const wait = Math.max(this.lastStart + POLL_MIN_GAP_MS - this.now(), delay, 0);
      if (wait > 0) await sleep(wait, signal);
      if (signal.aborted || !this.deps.isActive()) return;
      delay = 0;
      this.lastStart = this.now();
      this.polls += 1;
      let response: HikuEventsResponse;
      try {
        response = await this.deps.fetchEvents(this.deps.afterSeq(), signal);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && error.status === 429) {
          delay = Math.max(error.retryAfterMs ?? RATE_LIMIT_WAIT_MS, POLL_MIN_GAP_MS);
          continue;
        }
        errors += 1;
        const final = !retryable(error) || errors >= ERROR_BACKOFF_MS.length;
        this.deps.onError?.(error, final);
        if (final) return;
        delay = ERROR_BACKOFF_MS[errors - 1];
        continue;
      }
      if (signal.aborted) return;
      if (errors > 0) this.deps.onRecovered?.();
      errors = 0;
      if (this.deps.apply(response) === 'stop') return;
      if (response.idle) {
        this.deps.onIdle?.();
        return;
      }
      if (typeof response.retry_after_ms === 'number' && response.retry_after_ms > 0) {
        delay = Math.max(response.retry_after_ms, POLL_MIN_GAP_MS);
      }
    }
  }
}
