/**
 * ashby/request-lane.ts: which lane of the Ashby request limiter a call is in
 * (M045 S3, review item 5).
 *
 * The process-wide limiter (client.ts) also sits in front of request-path calls:
 * the public booking page's Ashby lookup (routes/r1-book.ts, a 5 s send
 * timeout) and Mission Control's reads. Those, webhook signal jobs, the
 * reconcile and the progress worker are INTERACTIVE (the default). The import,
 * ingestion and profile jobs of a bulk import are BULK: the limiter serves
 * interactive waiters first, and a bulk waiter still goes after a bounded
 * number of interactive grants or 2 s of waiting.
 *
 * The lane travels in an AsyncLocalStorage context, so the many client helper
 * methods need no new parameter: the Ashby runner runs the three bulk handlers
 * inside `runInAshbyLane('bulk', ...)`.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export type AshbyRequestLane = 'interactive' | 'bulk';

const laneStorage = new AsyncLocalStorage<AshbyRequestLane>();

/** Run `fn` with every Ashby request it makes (awaited or not) in `lane`. */
export function runInAshbyLane<T>(lane: AshbyRequestLane, fn: () => T): T {
  return laneStorage.run(lane, fn);
}

/** The lane of the current async context; `interactive` outside any. */
export function currentAshbyLane(): AshbyRequestLane {
  return laneStorage.getStore() ?? 'interactive';
}
