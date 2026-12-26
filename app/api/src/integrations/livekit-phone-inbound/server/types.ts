/**
 * livekit-phone-inbound/server/types.ts: what the rest of the API may ask of the inbound call server.
 *
 * The server is one Fly machine that is asleep until a call comes in. This interface is the only door to
 * it. Nothing outside this folder calls Fly for the inbound app or reads phone_inbound_server.
 *
 * ── HOW THE ANSWER PATH USES IT ───────────────────────────────────────
 *   1. Gate in memory (switches, clock, number shape, in pilot `pilotDigests()`). Any "no": do not call
 *      `take`; nobody unknown can wake the server.
 *   2. In parallel: (a) `take(callUuid, from)`, (b) the phone_inbound_answer call.
 *   3. (b) says route `bot`: call `waitRegistered(callUuid, deadline)` AT ONCE, beside creating the session
 *      and the room. If (a) failed while (b) holds the claim, this call is what sends the Fly start.
 *   4. Dispatch only when the answer is `registered`. Never dispatch earlier: a dispatch does not wait for
 *      a worker that comes later.
 *   5. (b) says anything else, or the deadline passed: `release(callUuid)`, but only after BOTH (a) and (b)
 *      have settled. (`release` itself waits for an own `take` still running; it cannot know about (b).)
 *   6. The hang-up callback of a call that was never bridged calls `release` too, on any API machine. A
 *      call released after `registered` reads `lost` from then on, so check once more before a dispatch:
 *      `waitRegistered(callUuid, Date.now() + 300)`.
 *
 * ── PROMISES ──────────────────────────────────────────────────────────
 * No method ever throws or rejects. None waits for Fly: the start is sent and forgotten, and the row is
 * what tells whether the server came. `take` ends within TAKE_TIMEOUT_MS, `waitRegistered` at its deadline.
 * Without valid settings every method answers "off" and touches neither the database nor Fly.
 */

export type TakeOutcome =
  /** The claim is ours and the Fly start has been sent. */
  | { readonly claimed: true }
  | {
      readonly claimed: false;
      readonly reason:
        /** No inbound server is configured in this API. */
        | 'off'
        /** Another call holds it, or it is loading, falling asleep or stopped. The caller hears the message. */
        | 'busy'
        /** The database says no: bot off, outside calling hours, no candidate has this number, or a call limit. */
        | 'refused'
        /** The question failed or took too long. (b) may still hold the claim: see step 3. */
        | 'error';
    };

export type WaitOutcome =
  /** The worker is connected and the claim is this call's. Dispatch now. */
  | 'registered'
  /** The claim is no longer this call's (hung up, released, or the server had to load again). */
  | 'lost'
  /** The deadline passed. */
  | 'timeout'
  | 'off';

export interface PhoneInboundServer {
  /** False when the settings are missing or bad. */
  readonly configured: boolean;
  /** `callUuid` lower case; `from` as the route's normaliser returns it (`+91` and ten digits) or null. */
  take(callUuid: string, from: string | null): Promise<TakeOutcome>;
  /** `untilMs` is a point in time on `Date.now()`'s scale, not a duration. */
  waitRegistered(callUuid: string, untilMs: number): Promise<WaitOutcome>;
  /** Gives the server back. Safe to call twice, for a call that never had it, and for a live call. */
  release(callUuid: string): Promise<void>;
  /**
   * The callers allowed in the pilot, as `callerDigest` values, from memory. Empty when the list was never
   * read or the last good read is more than 5 minutes old. Never log one.
   */
  pilotDigests(): readonly string[];
}

/** The whole of `take`, from the caller's side. */
export const TAKE_TIMEOUT_MS = 1_200;
