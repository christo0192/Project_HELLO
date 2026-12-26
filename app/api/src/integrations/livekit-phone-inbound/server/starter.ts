/**
 * livekit-phone-inbound/server/starter.ts: every Fly start of the inbound machine, and what follows a refusal.
 *
 * Fly can refuse to start a machine that is asleep (measured: HTTP 412 within 20 ms, in the second in which it
 * had fallen asleep). Then:
 *   after 0.5 s        once more, while the caller still waits
 *   after 5 and 20 s   again, for the next caller; the one waiting has had the recorded message by then
 *   after that         the sweep stops the machine and starts it cold (0258 decides and changes the row in one step)
 * Every refusal is written to the row, so the sweep does the last step even when this process is gone.
 * A machine started for nobody finds no claim and goes back to sleep by itself.
 *
 * This process never has two starts of one machine on the way: whoever asks meanwhile gets the same answer.
 * Nothing here rejects.
 */
import { flyErrorCode, flyRefusal, type InboundFly } from './fly.js';
import type { Logger } from './log.js';
import type { InboundServerStore } from './store.js';

export const QUICK_RETRY_MS = 500;
/** A refusal that took longer than this leaves the caller no time for a second try. */
const QUICK_WITHIN_MS = 1_500;
/** Counted from the first try. */
export const HEAL_AT_MS: readonly number[] = [5_000, 20_000];
const DB_TIMEOUT_MS = 1_000;

export interface InboundStarter {
  /** For a caller. Resolves when the machine was started or all tries are used up. Do not wait for it. */
  forCall(machineId: string, callUuid: string): Promise<void>;
  /** For the sweep: one try, and the quick one after a refusal. True when Fly took it. */
  once(machineId: string): Promise<boolean>;
}

type Outcome = 'ok' | 'refused' | 'failed' | 'auth';

export function createInboundStarter(deps: {
  store: InboundServerStore;
  fly: InboundFly;
  log: Logger;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  stopping?: () => boolean;
  /** Asks for a sweep now. */
  sweepNow?: () => void;
}): InboundStarter {
  const { store, fly, log, now, sleep } = deps;
  const stopping = deps.stopping ?? (() => false);
  const onTheWay = new Map<string, Promise<Outcome>>();
  const healing = new Set<string>();
  /** The refusals still being written. The caller's second try does not wait for them; what follows it does. */
  let written: Promise<void> = Promise.resolve();

  async function tryOnce(machineId: string): Promise<Outcome> {
    try {
      await fly.start(machineId);
      return 'ok';
    } catch (err) {
      const refusal = flyRefusal(err);
      const code = flyErrorCode(err);
      if (refusal) log.warn('inbound_start_refused', refusal.detail);
      else log.warn('inbound_start_failed', code);
      if (code === 'auth') return 'auth'; // Our key: no try will help, and it has an alarm of its own.
      const at = now();
      written = written.then(() => store.startRefused(machineId, refusal?.status ?? null, at, DB_TIMEOUT_MS))
        .catch(() => { log.warn('inbound_refusal_not_written'); });
      return refusal ? 'refused' : 'failed';
    }
  }

  function start(machineId: string): Promise<Outcome> {
    const running = onTheWay.get(machineId);
    if (running) return running;
    const mine = tryOnce(machineId).finally(() => { onTheWay.delete(machineId); });
    onTheWay.set(machineId, mine);
    return mine;
  }

  async function quick(machineId: string): Promise<Outcome> {
    const at = now();
    const first = await start(machineId);
    if (first !== 'refused' || now() - at > QUICK_WITHIN_MS) return first;
    await sleep(QUICK_RETRY_MS);
    return start(machineId);
  }

  return {
    once: async (machineId) => await quick(machineId) === 'ok',

    async forCall(machineId, callUuid) {
      const at = now();
      const outcome = await quick(machineId);
      // One series per machine. A second caller's refusals are in the row, and the sweep goes by the row.
      if (outcome === 'ok' || outcome === 'auth' || healing.has(machineId)) return;
      healing.add(machineId);
      try {
        for (const after of HEAL_AT_MS) {
          await sleep(Math.max(0, at + after - now()));
          if (stopping()) return;
          await written;
          let ours = false;
          try { ours = await store.startAgain(machineId, callUuid, now(), DB_TIMEOUT_MS); } catch { /* the sweep has it */ }
          if (ours && await start(machineId) === 'ok') {
            log.info('inbound_start_healed');
            return;
          }
        }
        await written;
        deps.sweepNow?.();
      } finally {
        healing.delete(machineId);
      }
    },
  };
}
