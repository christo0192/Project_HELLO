/**
 * Ask Hiku: the sweep (design 3.8 crash recovery, rulings R26 and R29). lib/hiku/runtime.ts runs it
 * on every machine with the runtime, at the cadence of HikuSweepCadence below.
 *
 * One pass:
 *   1. every `running` turn whose lease lapsed AND every `queued` turn whose lease lapsed (R26: a
 *      silent queue head would otherwise block its chat and everyone behind it) -> `interrupted`,
 *      error `lease_expired`;
 *   2. tool calls still `executing` in those turns, or started more than `executingGraceMs` ago,
 *      -> `unknown_outcome` (the next turn reads back before saying anything about them);
 *   3. pending actions past `expires_at` -> `expired` (decided_by `expiry`);
 *   4. one notice in each interrupted turn's chat, because the engine that lost the lease may not
 *      write anything more (R29) and a turn never ends without a user-visible message.
 * Idempotent; each step runs even when an earlier one failed (the failures are counted).
 */

import type { HikuEventBus } from './events.js';
import { HIKU_TEXT } from './messages.js';
import type { HikuStore } from './store.js';
import type { HikuChangeLogStore } from './change-log.js';
import { HIKU_SESSION_IDLE_DAYS, type HikuSessionStore } from './session-store.js';

export interface HikuSweepResult {
  turnsInterrupted: number;
  toolCallsUnknown: number;
  pendingExpired: number;
  noticesPosted: number;
  /** Calibration slice 2 (0219): stored CLI sessions idle 30 days, deleted. */
  sessionsDropped: number;
  errors: number;
}

export interface HikuSweepOptions {
  store: HikuStore;
  events?: HikuEventBus;
  clock?: () => number;
  /** A tool call still executing after this long is unknown even if its turn looks alive. */
  executingGraceMs?: number;
  /** R71: change-log rows still `started` after the same grace become `unclear` (every account). */
  changeLog?: Pick<HikuChangeLogStore, 'markStale'>;
  /** Calibration slice 2 (0219): sessions idle HIKU_SESSION_IDLE_DAYS are dropped. */
  sessions?: Pick<HikuSessionStore, 'dropIdle'>;
}

export async function sweepHiku(options: HikuSweepOptions): Promise<HikuSweepResult> {
  const { store, events } = options;
  const clock = options.clock ?? (() => Date.now());
  const grace = options.executingGraceMs ?? 15 * 60 * 1000;
  const result: HikuSweepResult = { turnsInterrupted: 0, toolCallsUnknown: 0, pendingExpired: 0, noticesPosted: 0, sessionsDropped: 0, errors: 0 };

  let swept: Awaited<ReturnType<HikuStore['interruptLapsedTurns']>> = [];
  try {
    swept = await store.interruptLapsedTurns();
    result.turnsInterrupted = swept.length;
  } catch {
    result.errors += 1;
  }

  try {
    result.toolCallsUnknown = await store.markExecutingToolCallsUnknown(
      swept.map((t) => t.turnId),
      new Date(clock() - grace).toISOString(),
    );
  } catch {
    result.errors += 1;
  }

  try {
    result.pendingExpired = await store.expireOverduePendingActions();
  } catch {
    result.errors += 1;
  }

  if (options.changeLog) {
    try {
      // Counted with the tool calls: a stale row is the same event, seen from the change log.
      result.toolCallsUnknown += await options.changeLog.markStale(null, new Date(clock() - grace).toISOString());
    } catch {
      result.errors += 1;
    }
  }

  if (options.sessions) {
    try {
      result.sessionsDropped = await options.sessions.dropIdle(new Date(clock() - HIKU_SESSION_IDLE_DAYS * 86_400_000).toISOString());
    } catch {
      result.errors += 1;
    }
  }

  for (const turn of swept) {
    try {
      const { seq } = await store.appendMessage({
        conversationId: turn.conversationId,
        author: 'hiku',
        kind: 'notice',
        body: HIKU_TEXT.interrupted,
        turnId: turn.turnId,
      });
      result.noticesPosted += 1;
      events?.emit(turn.conversationId, { type: 'message', seq });
      events?.emit(turn.conversationId, { type: 'turn_end', turnId: turn.turnId, state: 'interrupted' });
    } catch {
      // An archived or deleted chat takes no notice; that is fine.
      result.errors += 1;
    }
  }
  return result;
}

/**
 * The sweep's cadence (M047 S3.2 review): Hiku switched on but idle should not cost three database
 * round trips every 30 s on every machine forever. The scheduler ticks every 30 s at most (a tick
 * with nothing due makes no database call); a sweep runs only when it is due.
 *
 *  - After a sweep that found nothing, the gap to the next one grows step by step:
 *    30 s, 60 s, 120 s, 240 s, then 270 s at most.
 *  - Any sweep that changed something resets it to 30 s, and so does activity on THIS process
 *    (a turn queued or a confirmation card inserted here): the next sweep is then due 30 s after the
 *    last one.
 *  - A sweep that failed keeps the current step (a database outage is not retried faster).
 * Worst case for a turn left behind by a dead machine: its lease lapses (90 s), then the next sweep
 * on any live machine with the runtime is at most 270 s plus one tick (at most 30 s) away, so it is
 * swept within 5 minutes of the lapse.
 *
 * The three sweep statements (turns, tool calls, cards) stay three PostgREST round trips: folding
 * them into one would need a new SQL function, and this slice adds no migration.
 */
export const HIKU_SWEEP_STEPS_MS: readonly number[] = Object.freeze([30_000, 60_000, 120_000, 240_000, 270_000]);

export class HikuSweepCadence {
  private level = 0;
  private lastSweepAt = Number.NEGATIVE_INFINITY;
  private nextDueAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly clock: () => number = () => Date.now()) {}

  /** The current gap between sweeps. */
  intervalMs(): number {
    return HIKU_SWEEP_STEPS_MS[this.level];
  }

  /** Whether a sweep is due now. */
  due(): boolean {
    return this.clock() >= this.nextDueAt;
  }

  /** Record a finished sweep and schedule the next one. */
  recordSweep(result: HikuSweepResult): void {
    const changed = result.turnsInterrupted + result.toolCallsUnknown + result.pendingExpired + result.noticesPosted > 0;
    if (changed) this.level = 0;
    else if (result.errors === 0) this.level = Math.min(this.level + 1, HIKU_SWEEP_STEPS_MS.length - 1);
    this.lastSweepAt = this.clock();
    this.nextDueAt = this.lastSweepAt + this.intervalMs();
  }

  /** Something happened on this process that a later sweep may need to close: back to 30 s. */
  activity(): void {
    this.level = 0;
    this.nextDueAt = Math.min(this.nextDueAt, this.lastSweepAt + HIKU_SWEEP_STEPS_MS[0]);
  }
}
