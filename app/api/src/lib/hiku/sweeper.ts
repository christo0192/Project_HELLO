/**
 * Ask Hiku: the sweep (design 3.8 crash recovery, rulings R26 and R29). The function only; nothing
 * schedules it in this slice (the routes slice runs it on any machine every 30 s).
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

export interface HikuSweepResult {
  turnsInterrupted: number;
  toolCallsUnknown: number;
  pendingExpired: number;
  noticesPosted: number;
  errors: number;
}

export interface HikuSweepOptions {
  store: HikuStore;
  events?: HikuEventBus;
  clock?: () => number;
  /** A tool call still executing after this long is unknown even if its turn looks alive. */
  executingGraceMs?: number;
}

export async function sweepHiku(options: HikuSweepOptions): Promise<HikuSweepResult> {
  const { store, events } = options;
  const clock = options.clock ?? (() => Date.now());
  const grace = options.executingGraceMs ?? 15 * 60 * 1000;
  const result: HikuSweepResult = { turnsInterrupted: 0, toolCallsUnknown: 0, pendingExpired: 0, noticesPosted: 0, errors: 0 };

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
