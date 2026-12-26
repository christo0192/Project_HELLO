/**
 * livekit-phone-inbound/server/sweep.ts: the 60-second check of the inbound machine.
 *
 * It asks Fly for the machines of the inbound app, hands the list to phone_inbound_server_sweep, and carries
 * out what comes back: start or stop, nothing else. Every rule lives in that function, where the decision and
 * the row change are one step, so a stop is only ever sent for a machine no caller can take any more.
 *
 * It is its own loop, with its own lease and its own Fly client. It shares nothing with the dialler's loops
 * and never throws.
 */
import type { Logger } from './log.js';
import { inboundModeAt, type InboundServerMode } from './config.js';
import { flyErrorCode, type InboundFly } from './fly.js';
import type { InboundStarter } from './starter.js';
import type { InboundServerStore } from './store.js';

/** Longer than one pass can take, so a second API machine does not start one beside it. */
export const SWEEP_LEASE_SEC = 90;
const DB_TIMEOUT_MS = 6_000;
/** A machine that was told to stop is looked at again for this long, so that its start follows at once. */
const STOP_WAIT_MS = 15_000;
const POLL_MS = 1_500;

export interface SweepDeps {
  store: InboundServerStore;
  fly: InboundFly;
  starter: InboundStarter;
  log: Logger;
  mode: InboundServerMode;
  owner: string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** True once the process is shutting down: no waiting then. */
  stopping: () => boolean;
}

export type SweepResult = 'not_mine' | 'failed' | 'quiet' | 'acted';

export async function runInboundSweep(deps: SweepDeps, memory: { authTold: boolean }): Promise<SweepResult> {
  const { store, fly, log, now } = deps;
  let acted = false;
  try {
    if (!await store.sweepLease(deps.owner, SWEEP_LEASE_SEC, now(), DB_TIMEOUT_MS)) return 'not_mine';
    for (let round = 0; round < 2; round += 1) {
      const flyReadAtMs = now();
      let machines;
      try {
        machines = await fly.list();
      } catch (err) {
        log.warn('inbound_sweep_fly_failed', flyErrorCode(err));
        await tellAuth(deps, memory);
        return 'failed';
      }
      await tellAuth(deps, memory);
      const orders = await store.sweep(
        { machines, mode: inboundModeAt(deps.mode, now()), flyReadAtMs, nowMs: now() }, DB_TIMEOUT_MS);
      const stops: string[] = [];
      for (const order of orders) {
        acted = true;
        try {
          if (order.action === 'start') {
            // A failure is told and written down by the starter.
            if (await deps.starter.once(order.machineId)) log.info('inbound_sweep_started');
            continue;
          }
          await fly.stop(order.machineId);
          log.info('inbound_sweep_stopped');
          stops.push(order.machineId);
        } catch (err) {
          log.warn('inbound_sweep_stop_failed', flyErrorCode(err));
        }
      }
      if (stops.length === 0 || !await allDown(stops, deps)) break;
    }
    return acted ? 'acted' : 'quiet';
  } catch {
    log.warn('inbound_sweep_failed');
    return 'failed';
  }
}

async function allDown(ids: readonly string[], deps: SweepDeps): Promise<boolean> {
  const until = deps.now() + STOP_WAIT_MS;
  while (deps.now() < until && !deps.stopping()) {
    await deps.sleep(POLL_MS);
    try {
      const states = await Promise.all(ids.map((id) => deps.fly.state(id)));
      if (states.every((s) => s === 'stopped')) return true;
    } catch { /* asked again; the next pass goes on from the row */ }
  }
  return false;
}

/** Writes the refused key into the rows, once when it starts and once when it ends. */
async function tellAuth(deps: SweepDeps, memory: { authTold: boolean }): Promise<void> {
  const failing = deps.fly.authFailing();
  if (failing === memory.authTold) return;
  try {
    await deps.store.flyAuth(failing, deps.now(), DB_TIMEOUT_MS);
    memory.authTold = failing;
    if (failing) deps.log.warn('phone_inbound_fly_auth');
  } catch {
    deps.log.warn('inbound_sweep_failed');
  }
}
