/**
 * lib/phone-runtime/dial-pace.ts — the minimum gap between ordinary dials
 * (`PHONE_DIAL_MIN_GAP_SEC`, 0 = off, 2026-12-26).
 *
 * WHY. The calling rate used to be set by how slowly a call server starts: one
 * dial at a time behind a cold start. So anything that made servers start
 * faster would have made the lane call people faster, which nobody chose. The
 * gap makes the rate a setting.
 *
 * THE RULE. A first call or a re-dial starts only when at least the gap has
 * passed since the START of the last real dial. Call-backs, reconnects and
 * every urgent dial (a person asked for those) never wait, but they do restart
 * the clock.
 *
 * THE CLOCK. `phone_call_attempts.admitted_at` of the newest attempt that
 * carries a `dial_started_at`, read on every pass, so a restart or a deploy
 * keeps it. `admitted_at` is the instant the pass hands to the dial, and the
 * stamp is written just before the call goes out, so an attempt that was put
 * back for want of a server never counts. The process also remembers its own
 * last dial, because a dial made in this pass must close the gap at once.
 *
 * WHEN THE READ FAILS. The process's own memory answers. With no dial in
 * memory (just restarted), ordinary dials are held for one gap counted from the
 * FIRST failure, then go on: a broken read slows the lane once, it never stops it.
 *
 * Built once per process, never per pass. No number, no id, no logger, no timer.
 */

/** The attempt kinds the gap holds. */
export const PHONE_PACED_KINDS = ['initial', 'no_answer_retry'] as const;

/**
 * The attempt kinds that start the clock: every OUTBOUND dial. A positive list
 * on purpose, and not `PHONE_ATTEMPT_KINDS`: a kind added later (an answered
 * inbound call, for example) must not hold our dialling unless it is added here.
 */
export const PHONE_DIAL_CLOCK_KINDS = [
  'initial', 'no_answer_retry', 'scheduled', 'reconnect',
] as const;

export function isPacedKind(kind: string): boolean {
  return (PHONE_PACED_KINDS as readonly string[]).includes(kind);
}

export interface PhoneDialPace {
  readonly gapSec: number;
  /** Read the last real dial. Once per pass. Never throws. */
  refresh(nowMs: number): Promise<void>;
  /** True while an ordinary dial must wait. */
  closed(nowMs: number): boolean;
  /** This process started a real dial at this instant (the one handed to the dial). */
  noteDial(startMs: number): void;
}

export function createPhoneDialPace(input: {
  readonly gapSec: number;
  /** The start of the newest real dial, or null when there is none. */
  readonly readLastDialStart: () => Promise<string | null>;
  /** Told on every failed read. Diagnostics only. */
  readonly onReadFailed?: () => void;
}): PhoneDialPace {
  const gapMs = input.gapSec * 1_000;
  let ownMs: number | null = null;
  let readMs: number | null = null;
  // The first failure of the current run of failed reads; null while reads work.
  let failedSinceMs: number | null = null;

  // Symmetric, so clocks that disagree by a second or two still hold, while an
  // instant far in the future (a wrong clock) cannot hold the lane for ever.
  const within = (sinceMs: number | null, nowMs: number): boolean =>
    sinceMs !== null && Math.abs(nowMs - sinceMs) < gapMs;

  return {
    gapSec: input.gapSec,
    async refresh(nowMs) {
      try {
        const at = await input.readLastDialStart();
        const ms = at === null ? null : Date.parse(at);
        if (ms !== null && !Number.isFinite(ms)) throw new Error('phone_runtime_last_dial_read_error');
        readMs = ms;
        failedSinceMs = null;
      } catch {
        failedSinceMs ??= nowMs;
        try {
          input.onReadFailed?.();
        } catch {
          // Diagnostics must never affect the pass.
        }
      }
    },
    closed(nowMs) {
      if (within(ownMs, nowMs) || within(readMs, nowMs)) return true;
      return ownMs === null && within(failedSinceMs, nowMs);
    },
    noteDial(startMs) {
      ownMs = ownMs === null ? startMs : Math.max(ownMs, startMs);
    },
  };
}
