/**
 * livekit-phone-inbound/server/runtime.ts: the process's one inbound server, its two loops and its health.
 *
 *   phone-inbound-server  every 60 s: the sweep (sweep.ts), also the 08:45 IST check
 *   phone-inbound-pilot   every 30 s: the pilot list (pilot.ts), on every API machine, no lease
 *
 * Both run whenever the app name is set and good, whatever the dialler, the reconcile sweep or any inbound
 * switch says, and never under the work probe: an awake machine must be seen when nothing else is going on.
 * They have a scheduler of their own, so nothing here sits in front of the dialler.
 */
import { randomUUID } from 'node:crypto';
import { createLoopScheduler, type LoopSchedulerHandle, type LoopSchedulerOptions } from '../../../lib/scheduler.js';
import { supabase } from '../../../lib/supabase.js';
import { inboundModeAt, loadInboundServerConfig, type InboundServerConfig, type InboundServerMode } from './config.js';
import { createInboundFly, type InboundFly } from './fly.js';
import { inboundServerLogger, type Logger } from './log.js';
import { createPilotList, type PilotList } from './pilot.js';
import { createInboundServer, SERVER_OFF } from './server.js';
import { putToSleep } from './sleep.js';
import { createInboundStarter } from './starter.js';
import { createInboundServerStore, type InboundServerStore, type WorkerPost, type WorkerPostAnswer } from './store.js';
import { runInboundSweep, type SweepResult } from './sweep.js';
import type { PhoneInboundServer } from './types.js';

export const SERVER_LOOP = 'phone-inbound-server';
export const PILOT_LOOP = 'phone-inbound-pilot';
export const SWEEP_INTERVAL_MS = 60_000;
export const PILOT_INTERVAL_MS = 30_000;
const POST_TIMEOUT_MS = 1_000;
const HEALTH_TIMEOUT_MS = 1_500;

export interface InboundServerRuntime {
  readonly config: InboundServerConfig;
  readonly server: PhoneInboundServer;
  /** One message of the worker. Rejects when the database did not answer. */
  workerPost(post: Omit<WorkerPost, 'nowMs'>): Promise<{ answer: WorkerPostAnswer; mode: InboundServerMode }>;
  health(): Promise<Record<string, unknown>>;
  sweepOnce(): Promise<SweepResult>;
  start(): void;
  stop(): Promise<void>;
  loops(): ReturnType<LoopSchedulerHandle['health']>;
}

export interface InboundServerRuntimeDeps {
  config?: InboundServerConfig;
  store?: InboundServerStore;
  fly?: InboundFly;
  pilot?: PilotList;
  log?: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  scheduler?: Partial<Pick<LoopSchedulerOptions, 'setTimer' | 'clearTimer' | 'random' | 'now'>>;
}

function defaultStore(): InboundServerStore {
  return createInboundServerStore(async (fn, args, signal) =>
    await supabase.rpc(fn, args).abortSignal(signal) as { data: unknown; error: unknown });
}

export function createInboundServerRuntime(deps: InboundServerRuntimeDeps = {}): InboundServerRuntime {
  const config = deps.config ?? loadInboundServerConfig();
  const log = deps.log ?? inboundServerLogger();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep
    ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); }));
  const store = deps.store ?? defaultStore();
  const fly = deps.fly ?? createInboundFly({ app: config.app ?? 'none', token: config.token });
  const pilot = deps.pilot ?? createPilotList(() => store.pilotDigests(now(), 5_000), now);
  let stopping = false;
  let sweepNow = (): void => {};
  const starter = createInboundStarter({ store, fly, log, now, sleep, stopping: () => stopping, sweepNow: () => { sweepNow(); } });
  const server = config.state === 'ok'
    ? createInboundServer({ store, starter, digests: () => pilot.digests(), log, now, sleep }) : SERVER_OFF;
  // The lease check allows letters, digits, dot, colon, dash.
  const owner = `inbound-${process.pid}-${randomUUID()}`;
  const memory = { authTold: false };

  const sweepOnce = (): Promise<SweepResult> => runInboundSweep(
    { store, fly, starter, log, mode: config.mode, owner, now, sleep, stopping: () => stopping }, memory);

  const scheduler = config.app === null ? null : createLoopScheduler({
    ...deps.scheduler,
    metricPrefix: 'phone_inbound_server',
    loops: [
      { name: SERVER_LOOP, intervalMs: SWEEP_INTERVAL_MS, idleCeilingMs: SWEEP_INTERVAL_MS, tick: async () => await sweepOnce() === 'acted' },
      // Always "did work", so that the pause never grows past its 30 seconds.
      { name: PILOT_LOOP, intervalMs: PILOT_INTERVAL_MS, idleCeilingMs: SWEEP_INTERVAL_MS, tick: async () => { await pilot.refresh(); return true; } },
    ],
  });

  sweepNow = () => { scheduler?.wake(SERVER_LOOP); };

  return {
    config,
    server,

    async workerPost(post) {
      const mode = inboundModeAt(config.mode, now());
      // A server that is to stay awake is never allowed to sleep; the question counts as a sign of life.
      const event = post.event === 'ask_sleep' && mode === 'running' ? 'poll' : post.event;
      const nowMs = now();
      const answer = await store.post({ ...post, event, nowMs }, POST_TIMEOUT_MS);
      if (answer.status === 'unknown') scheduler?.wake(SERVER_LOOP); // Fly's list decides whether it is ours.
      if (answer.status === 'ok' && answer.sleep) {
        // After the answer has gone out: the machine must have read it before it falls asleep.
        setTimeout(() => { void putToSleep(post.machineId, nowMs, { store, fly, log, now, sleep }); }, 50).unref?.();
      }
      return { answer, mode };
    },

    async health() {
      const own = {
        settings: config.state,
        mode: config.mode,
        fly_auth_failing: fly.authFailing(),
        pilot_list_age_seconds: pilot.ageMs() === null ? null : Math.round((pilot.ageMs() as number) / 1000),
        loop_running: scheduler?.running() ?? false,
      };
      if (config.app === null) return own;
      try {
        return { ...own, ...await store.health(now(), HEALTH_TIMEOUT_MS), readable: true };
      } catch {
        return { ...own, readable: false };
      }
    },

    sweepOnce,
    start() {
      if (config.state !== 'ok' && config.state !== 'off') log.warn('inbound_server_settings', config.state);
      if (scheduler === null) return;
      void pilot.refresh();
      scheduler.start();
    },
    async stop() {
      stopping = true;
      await scheduler?.stop();
    },
    loops: () => scheduler?.health() ?? { running: false, loops: [] },
  };
}

let current: InboundServerRuntime | null = null;

/** The process's one runtime, built on first use. Never throws: a failure to build it counts as "off". */
export function inboundServerRuntime(): InboundServerRuntime {
  if (current === null) {
    try {
      current = createInboundServerRuntime();
    } catch {
      current = createInboundServerRuntime({
        config: { state: 'off', app: null, token: '', mode: 'suspend' },
        store: createInboundServerStore(async () => ({ data: null, error: true })),
      });
    }
  }
  return current;
}

/** Tests only. */
export function setInboundServerRuntimeForTest(runtime: InboundServerRuntime | null): void {
  current = runtime;
}
