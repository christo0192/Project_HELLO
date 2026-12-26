/**
 * livekit-phone-inbound/server/sleep.ts: what happens after the worker was allowed to sleep.
 *
 * The database has put the row to `suspending`, so no caller can take the machine for the next 30 seconds.
 * The suspend must therefore be sent at once or not at all: a suspend that goes out late could hit a machine
 * a caller has taken since. When it does not come off, the worker is still awake and asks again.
 */
import type { Logger } from './log.js';
import { flyErrorCode, type InboundFly } from './fly.js';
import type { InboundServerStore } from './store.js';

/** Later than this after the permission, the suspend is not sent. */
export const SUSPEND_SEND_WITHIN_MS = 5_000;
/** How long Fly is asked whether the machine is asleep. */
export const SUSPEND_CONFIRM_MS = 20_000;
const POLL_MS = 1_000;

/** Never rejects. True when Fly confirmed the sleep and the row says so. */
export async function putToSleep(
  machineId: string,
  grantedAtMs: number,
  deps: { store: InboundServerStore; fly: InboundFly; log: Logger; now: () => number; sleep: (ms: number) => Promise<void> },
): Promise<boolean> {
  const { store, fly, log, now, sleep } = deps;
  try {
    if (now() - grantedAtMs > SUSPEND_SEND_WITHIN_MS) {
      log.warn('inbound_suspend_too_late');
      return false;
    }
    await fly.suspend(machineId);
    const until = now() + SUSPEND_CONFIRM_MS;
    while (now() < until) {
      let state = '';
      try { state = await fly.state(machineId); } catch { /* asked again */ }
      if (state === 'suspended') {
        return await store.suspended(machineId, now(), 2_000);
      }
      await sleep(POLL_MS);
    }
    log.warn('inbound_suspend_unconfirmed');
  } catch (err) {
    log.warn('inbound_suspend_failed', flyErrorCode(err));
  }
  return false;
}
