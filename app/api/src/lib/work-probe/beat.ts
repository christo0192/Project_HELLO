/**
 * lib/work-probe/beat.ts: the shared beat window (design 1H) as the work probe uses it.
 *
 * Writes that must stay periodic (retention deletes, the R1 status pass's row lock on r1_settings)
 * run only in the 2 minutes after each wall-clock quarter hour, so they share one 2-minute log
 * window instead of each dirtying its own.
 */

import { BEAT_PERIOD_MS, nextBeatDelayMs } from '../scheduler.js';

/** How long after each beat (minutes 0, 15, 30, 45) a beat loop may run: one 2-minute log window. */
export const BEAT_WINDOW_MS = 120_000;

/** True inside the 2 minutes that follow a beat. */
export function inBeatWindow(nowMs: number, windowMs = BEAT_WINDOW_MS): boolean {
  const sinceBeat = (BEAT_PERIOD_MS - nextBeatDelayMs(nowMs, 0)) % BEAT_PERIOD_MS;
  return sinceBeat < windowMs;
}
