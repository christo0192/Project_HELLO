/**
 * livekit-phone-inbound/server/server.ts: claim, wake and sleep. The interface is described in types.ts.
 *
 * WHY A START IS ALWAYS SENT. The row says who holds the machine, never whether it is awake: this process
 * may have died between a claim and its start, or a person may have stopped the machine. A start of an
 * awake machine does nothing.
 *
 * WHY NOTHING HERE WAITS FOR FLY. The caller waits on one thing, the row reading `registered`. The start is
 * sent; when Fly refuses it, starter.ts goes on in the background and the deadline gives the caller the
 * recorded message.
 *
 * This process also runs the outbound dialler, so every method ends by its own deadline and none throws.
 */
import type { Logger } from './log.js';
import type { InboundStarter } from './starter.js';
import type { InboundServerStore } from './store.js';
import { TAKE_TIMEOUT_MS, type PhoneInboundServer, type TakeOutcome, type WaitOutcome } from './types.js';

export const REGISTERED_POLL_MS = 100;
const CLAIM_READ_TIMEOUT_MS = 1_000;
const RELEASE_TIMEOUT_MS = 1_000;
const RELEASE_TRIES = 3;
/** A `take` that failed here may still have been committed. The claim is given back again after this. */
export const LATE_RELEASE_MS = 2_500;
const STARTED_KEPT_MS = 5 * 60_000;
const CALL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NUMBER_RE = /^\+91[6-9][0-9]{9}$/;

export interface InboundServerDeps {
  readonly store: InboundServerStore;
  readonly starter: InboundStarter;
  readonly digests: () => readonly string[];
  readonly log: Logger;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

export function createInboundServer(deps: InboundServerDeps): PhoneInboundServer {
  const { store, starter, log } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  /** Takes still running, so that a release waits for its own. */
  const taking = new Map<string, Promise<TakeOutcome>>();
  /** Calls whose take ended in an error: the claim may exist without us knowing. */
  const unsure = new Set<string>();
  /** Calls a start was sent for, with the time. */
  const started = new Map<string, number>();

  function sendStart(callUuid: string, machineId: string): void {
    const at = now();
    for (const [key, sentAt] of started) if (at - sentAt > STARTED_KEPT_MS) started.delete(key);
    started.set(callUuid, at);
    void Promise.resolve().then(() => starter.forCall(machineId, callUuid)).catch(() => {
      log.warn('inbound_start_failed', 'unknown');
    });
  }

  async function takeOnce(callUuid: string, from: string): Promise<TakeOutcome> {
    try {
      const answer = await store.wake({ callUuid, from, nowMs: now() }, TAKE_TIMEOUT_MS);
      if (answer.status !== 'claimed') return { claimed: false, reason: answer.status };
      sendStart(callUuid, answer.machineId);
      return { claimed: true };
    } catch {
      unsure.add(callUuid);
      log.warn('inbound_take_failed');
      return { claimed: false, reason: 'error' };
    }
  }

  async function giveBack(callUuid: string): Promise<void> {
    for (let attempt = 1; attempt <= RELEASE_TRIES; attempt += 1) {
      try {
        await store.release(callUuid, RELEASE_TIMEOUT_MS);
        return;
      } catch {
        if (attempt < RELEASE_TRIES) await sleep(200);
      }
    }
    // Not an emergency: the claim is void 20 seconds after it was taken.
    log.warn('inbound_release_failed');
  }

  return {
    configured: true,

    async take(callUuid, from) {
      if (!CALL_UUID_RE.test(callUuid) || from === null || !NUMBER_RE.test(from)) return { claimed: false, reason: 'refused' };
      const running = taking.get(callUuid);
      if (running) return running;
      const mine = takeOnce(callUuid, from);
      taking.set(callUuid, mine);
      try {
        return await mine;
      } finally {
        taking.delete(callUuid);
      }
    },

    async waitRegistered(callUuid, untilMs): Promise<WaitOutcome> {
      if (!CALL_UUID_RE.test(callUuid)) return 'lost';
      for (;;) {
        const left = untilMs - now();
        if (!(left > 0)) return 'timeout';
        let row: Awaited<ReturnType<InboundServerStore['claim']>> | undefined;
        try {
          row = await store.claim(callUuid, Math.min(left, CLAIM_READ_TIMEOUT_MS));
        } catch {
          row = undefined; // Unknown is not lost: ask again until the deadline.
        }
        if (row === null) return 'lost';
        if (row?.phase === 'registered') return 'registered';
        // `take` failed but phone_inbound_answer holds the claim: the start has not gone out yet.
        if (row && !started.has(callUuid)) sendStart(callUuid, row.machineId);
        await sleep(Math.max(1, Math.min(REGISTERED_POLL_MS, untilMs - now())));
      }
    },

    async release(callUuid) {
      if (!CALL_UUID_RE.test(callUuid)) return;
      await taking.get(callUuid);
      started.delete(callUuid);
      await giveBack(callUuid);
      if (unsure.delete(callUuid)) {
        void sleep(LATE_RELEASE_MS).then(() => giveBack(callUuid)).catch(() => {});
      }
    },

    pilotDigests: () => deps.digests(),
  };
}

export const SERVER_OFF: PhoneInboundServer = Object.freeze({
  configured: false,
  take: async () => ({ claimed: false as const, reason: 'off' as const }),
  waitRegistered: async () => 'off' as const,
  release: async () => {},
  pilotDigests: () => [],
});
