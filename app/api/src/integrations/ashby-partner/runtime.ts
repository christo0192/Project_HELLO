/**
 * ashby-partner/runtime.ts — the Ashby partner runtime (M042 part B, S2).
 *
 * WITH THE SHIPPED DEFAULTS THIS CONSTRUCTS NOTHING. `createAshbyPartnerRuntime` returns null unless
 * `ASHBY_PARTNER_ENABLED` and `ASHBY_PARTNER_MAIL_ENABLED` are both the literal `true`. Building it does
 * no I/O: no database call, no provider call, no timer until `scheduler.start()`.
 *
 * WHAT IT RUNS (this slice).
 *   ashby-partner-mail    ONE queue runner, claiming ONLY the queue `ashby-partner-mail` (ruling R3),
 *                         and only while both switches are on (read per poll, fail closed). Handler:
 *                         mail/worker.ts. Concurrency 1. The `ashby-partner-update` queue is NOT
 *                         claimed here (slice S6 adds its own runner behind its own switch).
 *   ashby-partner-expire  every 5 minutes: `partner_expire_invitations` (closes unused invitations past
 *                         their deadline and queues their update jobs), while the partner switch is on.
 * Not here (later slices): the update sender, the reconcile loop, the delivery-status poll and the
 * request-log pruning.
 *
 * Pattern of `lib/r1/runtime.ts`: its own Queue on the Postgres adapter, its own runner and scheduler,
 * queue events logged as a queue name and a kind only (never a payload or an id).
 */

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Queue } from '../../lib/queue/index.js';
import { PgAdapter } from '../../lib/queue/pg-adapter.js';
import { createQueueRunner, type QueueRunnerHandle } from '../../lib/queue/runner.js';
import {
  createLoopScheduler,
  queueRunnerTick,
  type LoopSchedulerHandle,
  type LoopSchedulerOptions,
} from '../../lib/scheduler.js';
import { createLogger, type LoggerDeps } from '../../lib/logger.js';
import { supabase } from '../../lib/supabase.js';
import { loadAshbyPartnerConfig, loadHikuMailConfig, type AshbyPartnerConfig, type HikuMailConfig } from './config.js';
import {
  createSupabasePartnerInvitationStore,
  createSupabasePartnerMailStore,
  type PartnerInvitationStore,
  type PartnerMailStore,
} from './store.js';
import type { HikuMailPort } from './mail/port.js';
import {
  HIKU_MAIL_QUEUE,
  createHikuMailHandler,
  createHikuMailPort,
  hikuMailLogSink,
  type HikuMailLogLine,
} from './mail/worker.js';

export const ASHBY_PARTNER_RUNTIME_BOUNDS = Object.freeze({
  mailPollMs: 15_000,
  expirePollMs: 5 * 60_000,
  expireBatch: 100,
  jobLeaseSeconds: 120,
  mailMaxBackoffMs: 3 * 3600_000,
});

export interface AshbyPartnerRuntimeOptions {
  /** Env map the switches are read from, per call (default process.env). */
  env?: () => NodeJS.ProcessEnv;
  client?: SupabaseClient;
  queue?: Queue;
  invitationStore?: Pick<PartnerInvitationStore, 'claimMail' | 'settleMail' | 'releaseMail' | 'expireInvitations'>;
  mailStore?: PartnerMailStore;
  port?: (config: HikuMailConfig) => HikuMailPort | null;
  now?: () => Date;
  owner?: string;
  logger?: LoggerDeps;
  mailLog?: (line: HikuMailLogLine) => void;
  scheduler?: Pick<LoopSchedulerOptions, 'setTimer' | 'clearTimer' | 'random' | 'now'>;
}

export interface AshbyPartnerRuntimeHandle {
  readonly scheduler: LoopSchedulerHandle;
  readonly runner: QueueRunnerHandle;
  readonly queue: Queue;
  /** The queue names this runtime claims from. */
  readonly queues: readonly string[];
  readonly loopIntervalsMs: Readonly<Record<string, number>>;
  /** Drive one pass of every loop (tests; production uses the scheduler). */
  tickAll(): Promise<void>;
  stop(): Promise<void>;
}

function switchesOn(partner: AshbyPartnerConfig, mail: HikuMailConfig): boolean {
  return partner.enabled && mail.mailEnabled;
}

export function createAshbyPartnerRuntime(options: AshbyPartnerRuntimeOptions = {}): AshbyPartnerRuntimeHandle | null {
  const env = options.env ?? ((): NodeJS.ProcessEnv => process.env);
  const partnerConfig = (): AshbyPartnerConfig => loadAshbyPartnerConfig(env());
  const mailConfig = (): HikuMailConfig => loadHikuMailConfig(env());
  // THE GATE. Nothing below runs unless both switches are exactly "true".
  if (!switchesOn(partnerConfig(), mailConfig())) return null;

  const logger = createLogger('ashby-partner-runtime', options.logger);
  const client = options.client ?? (supabase as unknown as SupabaseClient);
  const queue = options.queue ?? new Queue(new PgAdapter(client), {
    defaultMaxAttempts: 6,
    backoffBaseMs: 60_000,
    backoffMaxMs: ASHBY_PARTNER_RUNTIME_BOUNDS.mailMaxBackoffMs,
  });
  const invitationStore = options.invitationStore ?? createSupabasePartnerInvitationStore(client);
  const mailStore = options.mailStore ?? createSupabasePartnerMailStore(client);
  const clock = options.now ?? ((): Date => new Date());
  const owner = options.owner ?? `ashby-partner-${process.pid}-${randomUUID().slice(0, 8)}`;

  const handler = createHikuMailHandler({
    store: {
      claimMail: (id, now) => invitationStore.claimMail(id, now),
      settleMail: (args) => invitationStore.settleMail(args),
      releaseMail: (id, now) => invitationStore.releaseMail(id, now),
      readOutbox: (id) => mailStore.readOutbox(id),
      readRenderFacts: (c, a) => mailStore.readRenderFacts(c, a),
      countSentSince: (since) => mailStore.countSentSince(since),
      isSuppressed: (h) => mailStore.isSuppressed(h),
    },
    config: mailConfig,
    partnerEnabled: () => partnerConfig().enabled,
    port: options.port ?? createHikuMailPort,
    webOrigin: () => env().WEB_ORIGIN ?? 'http://localhost:5173',
    now: clock,
    log: options.mailLog ?? hikuMailLogSink(options.logger),
  });

  const runner = createQueueRunner({
    queue,
    handlers: { [HIKU_MAIL_QUEUE]: handler },
    owner,
    // Claimed only while BOTH switches are on, read per poll; a throw is "do not claim".
    shouldClaim: (queueName: string): boolean =>
      queueName === HIKU_MAIL_QUEUE && switchesOn(partnerConfig(), mailConfig()),
    leaseSeconds: ASHBY_PARTNER_RUNTIME_BOUNDS.jobLeaseSeconds,
    concurrency: 1,
    pollMs: ASHBY_PARTNER_RUNTIME_BOUNDS.mailPollMs,
    onEvent: (event) => {
      logger.info('unknown_event', { error_category: `hiku_queue_${event.kind}`, error_type: event.queueName });
    },
  });

  const expireTick = async (): Promise<boolean> => {
    if (!partnerConfig().enabled) return false;
    try {
      const answer = await invitationStore.expireInvitations(clock().toISOString(), ASHBY_PARTNER_RUNTIME_BOUNDS.expireBatch);
      if (answer.status !== 'ok') {
        logger.warn('unknown_event', { error_category: 'hiku_expire_error', error_type: answer.status });
        return false;
      }
      if (answer.closed > 0) logger.info('unknown_event', { error_category: 'hiku_expire_closed', status: answer.closed });
      return answer.closed > 0;
    } catch {
      logger.warn('unknown_event', { error_category: 'hiku_expire_throw' });
      return false;
    }
  };

  const loopIntervalsMs = {
    'ashby-partner-mail': ASHBY_PARTNER_RUNTIME_BOUNDS.mailPollMs,
    'ashby-partner-expire': ASHBY_PARTNER_RUNTIME_BOUNDS.expirePollMs,
  } as const;
  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'ashby_partner',
    loops: [
      { name: 'ashby-partner-mail', intervalMs: loopIntervalsMs['ashby-partner-mail'], tick: queueRunnerTick(runner) },
      { name: 'ashby-partner-expire', intervalMs: loopIntervalsMs['ashby-partner-expire'], tick: expireTick },
    ],
  });

  return {
    scheduler,
    runner,
    queue,
    queues: Object.freeze([HIKU_MAIL_QUEUE]),
    loopIntervalsMs,
    async tickAll(): Promise<void> {
      await runner.tick();
      await expireTick();
    },
    async stop(): Promise<void> {
      await scheduler.stop();
      await runner.stop();
    },
  };
}
