/**
 * ashby-partner/runtime.ts — the Ashby partner runtime (M042 part B, S2 mail; S6 status back to Ashby).
 *
 * WITH THE SHIPPED DEFAULTS THIS CONSTRUCTS NOTHING. `createAshbyPartnerRuntime` returns null unless
 * `ASHBY_PARTNER_ENABLED` is the literal `true` (ruling R-G, 0213): with that switch alone it is built
 * and runs ONLY the phone reconcile, which works the stops a cancel from Ashby left pending (they must
 * be worked even after the phone product or the updates are switched off). Every other loop and queue
 * below waits for its own switch. With the partner switch off: no runtime, no query. Building it does
 * no I/O: no database call, no provider or Ashby call, no timer until `scheduler.start()`.
 *
 * WHAT IT RUNS.
 *   ashby-partner-queue      ONE queue runner over two queues (ruling R3), each claimed ONLY while
 *                            its own switch is on (read per poll, fail closed):
 *                              `ashby-partner-mail`   partner + mail switch     mail/worker.ts
 *                              `ashby-partner-update` partner + updates switch  update-worker.ts
 *                            Concurrency 2.
 *   ashby-partner-expire     every 5 minutes, while mail or updates are on: `partner_expire_invitations`
 *                            (closes unused invitations past their deadline, queues their update jobs).
 *   ashby-partner-reconcile  every 60 seconds, while updates are on (ruling R4, instead of triggers):
 *                            `partner_reconcile_book_assessments` (links bookings and rounds, queues an
 *                            update job when what it sees changed), then `partner_requeue_failed_updates`
 *                            (an update that failed an hour ago is queued again). Both are SQL: this
 *                            loop queues nothing itself.
 *                            Also, whenever the partner switch is on (even with updates, mail and
 *                            the phone product off), the phone pass
 *                            `partner_reconcile_phone_assessments` (0213): links imported applications,
 *                            works the stops a cancel left pending, closes 30-day-old phone assessments
 *                            and queues their update jobs. It never dials and never sends; with updates
 *                            off, the update queue is still never claimed.
 * Not here (later slices): the delivery-status poll and the request-log pruning.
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
import { r1VerdictAlwaysActsEnabled } from '../../lib/r1/config.js';
import {
  homeAshbyApiKey,
  homeAshbyWritesActive,
  loadAshbyPartnerCallNowEnabled,
  loadAshbyPartnerConfig,
  loadAshbyPartnerUpdatesConfig,
  loadHikuMailConfig,
  type AshbyPartnerUpdatesConfig,
  type HikuMailConfig,
} from './config.js';
import {
  createSupabasePartnerInvitationStore,
  createSupabasePartnerMailStore,
  createSupabasePartnerUpdateStore,
  type PartnerInvitationStore,
  type PartnerMailStore,
  type PartnerUpdateStore,
} from './store.js';
import type { HikuMailPort } from './mail/port.js';
import {
  HIKU_MAIL_QUEUE,
  createHikuMailHandler,
  createHikuMailPort,
  hikuMailLogSink,
  type HikuMailLogLine,
} from './mail/worker.js';
import { createAshbyUpdateClient, type AshbyUpdateClient } from './ashby-update.js';
import {
  HIKU_UPDATE_QUEUE,
  createHikuUpdateHandler,
  hikuUpdateLogSink,
  type HikuUpdateLogLine,
} from './update-worker.js';

export const ASHBY_PARTNER_RUNTIME_BOUNDS = Object.freeze({
  queuePollMs: 15_000,
  expirePollMs: 5 * 60_000,
  expireBatch: 100,
  reconcilePollMs: 60_000,
  reconcileBatch: 200,
  requeueBatch: 100,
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
  updateStore?: PartnerUpdateStore;
  port?: (config: HikuMailConfig) => HikuMailPort | null;
  /** The Ashby client (tests inject one with a test transport). */
  ashbyClient?: AshbyUpdateClient;
  now?: () => Date;
  owner?: string;
  logger?: LoggerDeps;
  mailLog?: (line: HikuMailLogLine) => void;
  updateLog?: (line: HikuUpdateLogLine) => void;
  scheduler?: Pick<LoopSchedulerOptions, 'setTimer' | 'clearTimer' | 'random' | 'now'>;
}

export interface AshbyPartnerRuntimeHandle {
  readonly scheduler: LoopSchedulerHandle;
  readonly runner: QueueRunnerHandle;
  readonly queue: Queue;
  /** The queue names this runtime may claim from (each only while its own switch is on). */
  readonly queues: readonly string[];
  readonly loopIntervalsMs: Readonly<Record<string, number>>;
  /** The claim rule, as the runner asks it per poll (exposed for tests). */
  shouldClaim(queueName: string): boolean;
  /** Drive one pass of every loop (tests; production uses the scheduler). */
  tickAll(): Promise<void>;
  stop(): Promise<void>;
}

interface Switches {
  partner: boolean;
  mail: boolean;
  updates: boolean;
  /** 0214: ASHBY_PARTNER_CALL_NOW_ENABLED (with the partner switch). */
  callNow: boolean;
}

export function createAshbyPartnerRuntime(options: AshbyPartnerRuntimeOptions = {}): AshbyPartnerRuntimeHandle | null {
  const env = options.env ?? ((): NodeJS.ProcessEnv => process.env);
  const mailConfig = (): HikuMailConfig => loadHikuMailConfig(env());
  const updatesConfig = (): AshbyPartnerUpdatesConfig => loadAshbyPartnerUpdatesConfig(env());
  const switches = (): Switches => {
    return {
      partner: loadAshbyPartnerConfig(env()).enabled,
      mail: mailConfig().mailEnabled,
      updates: updatesConfig().updatesEnabled,
      callNow: loadAshbyPartnerCallNowEnabled(env()),
    };
  };
  // THE GATE (R-G). Nothing below runs unless the partner switch is "true". With it alone, a tick runs
  // only the phone reconcile (pending stops); mail, the update queue, the expiry and the /book reconcile
  // each also wait for their own switch, read per tick.
  const initial = switches();
  if (!initial.partner) return null;

  const logger = createLogger('ashby-partner-runtime', options.logger);
  const client = options.client ?? (supabase as unknown as SupabaseClient);
  const queue = options.queue ?? new Queue(new PgAdapter(client), {
    defaultMaxAttempts: 6,
    backoffBaseMs: 60_000,
    backoffMaxMs: ASHBY_PARTNER_RUNTIME_BOUNDS.mailMaxBackoffMs,
  });
  const invitationStore = options.invitationStore ?? createSupabasePartnerInvitationStore(client);
  const mailStore = options.mailStore ?? createSupabasePartnerMailStore(client);
  const updateStore = options.updateStore ?? createSupabasePartnerUpdateStore(client);
  const clock = options.now ?? ((): Date => new Date());
  const owner = options.owner ?? `ashby-partner-${process.pid}-${randomUUID().slice(0, 8)}`;
  const webOrigin = (): string => env().WEB_ORIGIN ?? 'http://localhost:5173';

  const mailHandler = createHikuMailHandler({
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
    partnerEnabled: () => switches().partner,
    port: options.port ?? createHikuMailPort,
    webOrigin,
    now: clock,
    log: options.mailLog ?? hikuMailLogSink(options.logger),
  });

  // Constructed lazily on the first update job: building the runtime touches no Ashby client.
  let ashbyClient: AshbyUpdateClient | null = options.ashbyClient ?? null;
  const updateHandler = createHikuUpdateHandler({
    store: updateStore,
    partnerEnabled: () => switches().partner,
    updatesConfig,
    homeWritesActive: () => homeAshbyWritesActive(env()),
    homeApiKey: () => homeAshbyApiKey(env()),
    alwaysActs: () => r1VerdictAlwaysActsEnabled(env()),
    callNowEnabled: () => switches().callNow,
    webOrigin,
    client: {
      send: (apiKey, body) => {
        ashbyClient ??= createAshbyUpdateClient();
        return ashbyClient.send(apiKey, body);
      },
    },
    now: clock,
    log: options.updateLog ?? hikuUpdateLogSink(options.logger),
  });

  /** Each queue only while its own switch (and the partner switch) is on. A throw is "do not claim". */
  const shouldClaim = (queueName: string): boolean => {
    const s = switches();
    if (!s.partner) return false;
    if (queueName === HIKU_MAIL_QUEUE) return s.mail;
    if (queueName === HIKU_UPDATE_QUEUE) return s.updates;
    return false;
  };

  const runner = createQueueRunner({
    queue,
    handlers: { [HIKU_MAIL_QUEUE]: mailHandler, [HIKU_UPDATE_QUEUE]: updateHandler },
    owner,
    shouldClaim,
    leaseSeconds: ASHBY_PARTNER_RUNTIME_BOUNDS.jobLeaseSeconds,
    concurrency: 2,
    pollMs: ASHBY_PARTNER_RUNTIME_BOUNDS.queuePollMs,
    onEvent: (event) => {
      logger.info('unknown_event', { error_category: `hiku_queue_${event.kind}`, error_type: event.queueName });
    },
  });

  const expireTick = async (): Promise<boolean> => {
    const s = switches();
    if (!s.partner || (!s.mail && !s.updates)) return false;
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

  /**
   * R4: the SQL reconcile passes and the failed-send backstop. Queues nothing itself. The phone pass runs
   * whenever the partner switch is on (pending stops); the book pass and the backstop only with updates.
   */
  const reconcileTick = async (): Promise<boolean> => {
    const s = switches();
    if (!s.partner) return false;
    let worked = false;
    const nowIso = clock().toISOString();
    try {
      const answer = await updateStore.reconcilePhoneAssessments(nowIso, ASHBY_PARTNER_RUNTIME_BOUNDS.reconcileBatch);
      if (answer.status !== 'ok') {
        logger.warn('unknown_event', { error_category: 'hiku_phone_reconcile_error', error_type: answer.status });
      } else if (answer.queued + answer.stopped + answer.expired + answer.linked > 0) {
        logger.info('unknown_event', { error_category: 'hiku_phone_reconcile_worked', status: answer.queued });
        worked = true;
      }
    } catch {
      logger.warn('unknown_event', { error_category: 'hiku_phone_reconcile_throw' });
    }
    // 0214: the Call now requests, pressed again, only while their own switch is on. The reconcile
    // reads the open requests (ids only); each is then pressed in its own transaction, so one failing
    // request never blocks or rolls back the others (N21).
    if (s.callNow && updateStore.reconcileCallNow !== undefined && updateStore.pressCallNow !== undefined) {
      let requests: readonly { connectionId: string; assessmentId: string }[] = [];
      try {
        const answer = await updateStore.reconcileCallNow(nowIso, ASHBY_PARTNER_RUNTIME_BOUNDS.reconcileBatch);
        if (answer.status !== 'ok') {
          logger.warn('unknown_event', { error_category: 'hiku_call_now_reconcile_error', error_type: answer.status });
        } else {
          requests = answer.requests;
        }
      } catch {
        logger.warn('unknown_event', { error_category: 'hiku_call_now_reconcile_throw' });
      }
      let changed = 0;
      let failed = 0;
      for (const r of requests) {
        try {
          const pressed = await updateStore.pressCallNow(r.connectionId, r.assessmentId, clock().toISOString());
          if (pressed.status === 'ok') {
            if (pressed.changed) changed += 1;
          } else if (pressed.status !== 'final') {
            failed += 1;
          }
        } catch {
          failed += 1;
        }
      }
      if (failed > 0) {
        logger.warn('unknown_event', { error_category: 'hiku_call_now_press_error', status: failed });
      }
      if (changed > 0) {
        logger.info('unknown_event', { error_category: 'hiku_call_now_reconcile_worked', status: changed });
        worked = true;
      }
    }
    if (!s.updates) return worked;
    try {
      const answer = await updateStore.reconcileBookAssessments(nowIso, ASHBY_PARTNER_RUNTIME_BOUNDS.reconcileBatch);
      if (answer.status !== 'ok') {
        logger.warn('unknown_event', { error_category: 'hiku_reconcile_error', error_type: answer.status });
      } else if (answer.queued > 0) {
        logger.info('unknown_event', { error_category: 'hiku_reconcile_queued', status: answer.queued });
        worked = true;
      }
    } catch {
      logger.warn('unknown_event', { error_category: 'hiku_reconcile_throw' });
    }
    try {
      const answer = await updateStore.requeueFailedUpdates(nowIso, ASHBY_PARTNER_RUNTIME_BOUNDS.requeueBatch);
      if (answer.status !== 'ok') {
        logger.warn('unknown_event', { error_category: 'hiku_requeue_error', error_type: answer.status });
      } else if (answer.queued > 0) {
        logger.info('unknown_event', { error_category: 'hiku_requeue_queued', status: answer.queued });
        worked = true;
      }
    } catch {
      logger.warn('unknown_event', { error_category: 'hiku_requeue_throw' });
    }
    return worked;
  };

  const loopIntervalsMs = {
    'ashby-partner-queue': ASHBY_PARTNER_RUNTIME_BOUNDS.queuePollMs,
    'ashby-partner-expire': ASHBY_PARTNER_RUNTIME_BOUNDS.expirePollMs,
    'ashby-partner-reconcile': ASHBY_PARTNER_RUNTIME_BOUNDS.reconcilePollMs,
  } as const;
  const scheduler = createLoopScheduler({
    ...(options.scheduler ?? {}),
    metricPrefix: 'ashby_partner',
    loops: [
      { name: 'ashby-partner-queue', intervalMs: loopIntervalsMs['ashby-partner-queue'], tick: queueRunnerTick(runner) },
      { name: 'ashby-partner-expire', intervalMs: loopIntervalsMs['ashby-partner-expire'], tick: expireTick },
      { name: 'ashby-partner-reconcile', intervalMs: loopIntervalsMs['ashby-partner-reconcile'], tick: reconcileTick },
    ],
  });

  return {
    scheduler,
    runner,
    queue,
    queues: Object.freeze([HIKU_MAIL_QUEUE, HIKU_UPDATE_QUEUE]),
    loopIntervalsMs,
    shouldClaim,
    async tickAll(): Promise<void> {
      await runner.tick();
      await expireTick();
      await reconcileTick();
    },
    async stop(): Promise<void> {
      await scheduler.stop();
      await runner.stop();
    },
  };
}
