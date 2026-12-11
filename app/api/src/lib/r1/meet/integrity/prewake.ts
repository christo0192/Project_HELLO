/**
 * The integrity watcher's pre-wake (M044 S03; design 1.6 "Wake" and "Never idle while a call is
 * live", MUST 3; contracts 4.2): the `integrity_prewake` job on the `r1-meet` lane.
 *
 * WHEN. bot-flow.ts queues it (trigger `join`) for a bot that streams to the watcher, to run
 * {@link R1_INTEGRITY_PREWAKE_LEAD_MS} before the bot joins (at once when that is past). The
 * `recall_event` handler queues it again (trigger `live`) as the bot starts joining or recording, when
 * no successful wake is recorded for that bot and fewer than {@link R1_INTEGRITY_PREWAKE_MAX_RUNS} runs
 * were made. Both read the integrity switch FIRST and return at once, reading nothing, while the
 * booking's effective mode is off; neither ever throws into the Meet flow that called it (a queue
 * failure is one closed alert `r1_integrity_prewake_enqueue_failed`).
 *
 * WHAT A RUN DOES.
 *   1. The switch (off for the booking: done, `integrity_off`); the booking still holds THIS bot and
 *      is live (`bot_scheduled` to `in_call`); the bot streams to the watcher (0175
 *      `r1_integrity_bots.watch_stream`); no successful wake is recorded yet.
 *   2. The watcher's settings (watch-client.ts `r1WatchConfig`). Missing or malformed: the pre-wake is
 *      recorded `failed` / `not_configured`, with the alert.
 *   3. The first run records `running`. Every run then calls `POST /v1/wake` and `GET /v1/ready` on
 *      each machine of `R1_WATCH_MACHINE_IDS` (`fly-force-instance-id`), or the base URL once without
 *      ids, with the `R1_WATCH_INBOUND_SECRET` bearer, each call bounded by its own timeout. The
 *      machines are asked side by side, and the whole round by
 *      {@link R1_INTEGRITY_PREWAKE_CALLS_DEADLINE_MS} (review 552 S1: well inside the lane's 60 s lease
 *      however many machines there are); a machine that has not answered by then counts as unreachable.
 *   4. Every machine ready: recorded `ok` / `ready` (final: 0175 never overwrites it).
 *      Otherwise, while the budget lasts ({@link R1_INTEGRITY_PREWAKE_BUDGET_MS} from the first run,
 *      measured by the job's own deferral streak), the job is deferred
 *      {@link R1_INTEGRITY_PREWAKE_POLL_SEC} s and asks again (a deferral refunds its attempt, so a
 *      slow watcher never dead-letters the job). Past it: recorded `failed` with `not_ready`,
 *      `partial` (some machines ready) or `unreachable` (none answered), and ONE closed alert
 *      `r1_integrity_watcher_not_ready` (`error_type` = that reason).
 * The staff Integrity tab reads the record as `health.prewake` (ok | failed | none).
 *
 * NEVER IN THE INTERVIEW'S WAY. Nothing here moves, arms or ends a booking, or calls Recall; a run
 * that fails (a database error) is retried within its bounded attempts and then dead-lettered under a
 * closed code, while the interview runs as it would without integrity.
 *
 * LOGS. Closed words only: never an id, a URL, a machine id or the bearer.
 */
import {
  R1MeetJobError,
  canDeferR1MeetJob,
  parseIntegrityPrewakeJob,
  r1MeetDefer,
  r1MeetIgnored,
  r1MeetJobs,
  r1MeetProcessed,
  type R1MeetIntegrityPrewakeJob,
  type R1MeetJobMeta,
  type R1MeetJobResult,
  type R1MeetPrewakeTrigger,
} from '../jobs.js';
import type { R1MeetFlowDeps, R1MeetJobDefinition } from '../recall-actions.js';
import type { R1MeetBooking } from '../runtime-store.js';
import { R1_INTEGRITY_LIVE_STATUSES, type R1IntegrityPrewakeReason } from './store.js';
import { R1_MEET_INTEGRITY_SWITCH_INVALID, r1IntegrityEffectiveMode, r1IntegritySwitch } from './switch.js';
import { R1_WATCH_SECRET_INVALID, createR1WatchClient, r1WatchConfig, r1WatchMachineTargets, type R1WatchClient } from './watch-client.js';

export const R1_INTEGRITY_WATCHER_NOT_READY = 'r1_integrity_watcher_not_ready';
export const R1_INTEGRITY_PREWAKE_ENQUEUE_FAILED = 'r1_integrity_prewake_enqueue_failed';
/** One round of wake + ready on every machine ends by this (review 552 S1; the lane lease is 60 s). */
export const R1_INTEGRITY_PREWAKE_CALLS_DEADLINE_MS = 20_000;
/** The `join` pre-wake runs this long before the bot joins (design 1.6: join_at minus 4 min). */
export const R1_INTEGRITY_PREWAKE_LEAD_MS = 4 * 60_000;
/** How long the watcher has to answer ready, from the first run (design 1.6: up to 120 s). */
export const R1_INTEGRITY_PREWAKE_BUDGET_MS = 120_000;
/** Between two asks while it is not ready. */
export const R1_INTEGRITY_PREWAKE_POLL_SEC = 10;
/** A `running` record older than this is a run that died: the `live` trigger may queue again. */
export const R1_INTEGRITY_PREWAKE_STALE_RUN_MS = 10 * 60_000;
/** The `live` trigger queues no more once this many runs were made for the bot. */
export const R1_INTEGRITY_PREWAKE_MAX_RUNS = 3;

const LIVE: ReadonlySet<string> = new Set(R1_INTEGRITY_LIVE_STATUSES);

/** The effective mode of a booking now, with the switch's alert. */
function modeOf(deps: Pick<R1MeetFlowDeps, 'env' | 'log'>, staffTrial: boolean) {
  const setting = r1IntegritySwitch(deps.env ?? process.env);
  if (setting.invalid) deps.log.error({ error_category: R1_MEET_INTEGRITY_SWITCH_INVALID });
  return { setting: setting.setting, mode: r1IntegrityEffectiveMode(setting.setting, staffTrial) };
}

/**
 * Queue one pre-wake. `join`: {@link R1_INTEGRITY_PREWAKE_LEAD_MS} before `joinAtMs` (now when that is
 * past or unknown); `live`: now. Never throws.
 */
export async function queueR1IntegrityPrewake(
  deps: Pick<R1MeetFlowDeps, 'enqueue' | 'now' | 'log'>,
  target: { readonly bookingId: string; readonly recallBotId: string },
  trigger: R1MeetPrewakeTrigger,
  joinAtMs: number | null,
): Promise<void> {
  const nowMs = deps.now();
  const atMs = trigger === 'join' && joinAtMs !== null && Number.isFinite(joinAtMs)
    ? Math.max(nowMs, joinAtMs - R1_INTEGRITY_PREWAKE_LEAD_MS)
    : nowMs;
  try {
    await deps.enqueue(r1MeetJobs.integrityPrewake(target.bookingId, target.recallBotId, trigger), {
      scheduledAt: new Date(atMs).toISOString(),
    });
  } catch {
    deps.log.error({ error_category: R1_INTEGRITY_PREWAKE_ENQUEUE_FAILED, error_type: trigger });
  }
}

/**
 * The `live` trigger (see the header): called by the `recall_event` handler for the booking's own bot.
 * Reads the switch first and returns at once, reading nothing, while the mode is off. Never throws.
 */
export async function queueR1IntegrityPrewakeIfOwed(
  deps: R1MeetFlowDeps,
  booking: Pick<R1MeetBooking, 'id' | 'recallBotId' | 'staffTrial'>,
): Promise<void> {
  if (modeOf(deps, booking.staffTrial).mode === 'off') return;
  if (booking.recallBotId === null) return;
  try {
    if (deps.integrity === undefined) throw new Error('r1_integrity_unwired');
    const bot = await deps.integrity.store.bot(booking.recallBotId);
    if (bot === null || !bot.watchStream || bot.prewake === 'ok') return;
    // A run in progress is left alone, unless it stopped answering long ago (a job that died).
    if (bot.prewake === 'running' && bot.prewakeAt !== null
        && deps.now() - Date.parse(bot.prewakeAt) < R1_INTEGRITY_PREWAKE_STALE_RUN_MS) return;
    if (bot.prewakeRuns >= R1_INTEGRITY_PREWAKE_MAX_RUNS) return;
    await queueR1IntegrityPrewake(deps, { bookingId: booking.id, recallBotId: booking.recallBotId }, 'live', null);
  } catch {
    deps.log.error({ error_category: R1_INTEGRITY_PREWAKE_ENQUEUE_FAILED, error_type: 'live' });
  }
}

/**
 * Wake then ask each machine, all side by side; the answers as they stand when every machine has
 * answered or {@link R1_INTEGRITY_PREWAKE_CALLS_DEADLINE_MS} passed (a later answer is not counted).
 */
async function askMachines(client: R1WatchClient, targets: readonly (string | null)[]): Promise<{ ready: number; answered: number }> {
  const answers: Array<string | null> = targets.map(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, R1_INTEGRITY_PREWAKE_CALLS_DEADLINE_MS);
    (timer as { unref?: () => void }).unref?.();
  });
  const round = Promise.allSettled(targets.map(async (machine, i) => {
    // Waking is idempotent: a machine that stopped meanwhile is started again.
    await client.wake(machine);
    answers[i] = await client.ready(machine);
  }));
  try {
    await Promise.race([round, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const settled = [...answers];
  return {
    ready: settled.filter((a) => a === 'ready').length,
    answered: settled.filter((a) => a === 'ready' || a === 'not_ready').length,
  };
}

/** Why the machines were not all ready, from what they answered. */
function failureReason(ready: number, answered: number): R1IntegrityPrewakeReason {
  if (ready > 0) return 'partial';
  return answered > 0 ? 'not_ready' : 'unreachable';
}

/** The `integrity_prewake` job (see the header). */
export const r1IntegrityPrewakeDefinition: R1MeetJobDefinition<R1MeetIntegrityPrewakeJob> = Object.freeze({
  kind: 'integrity_prewake',
  parse: parseIntegrityPrewakeJob,
  async run(deps: R1MeetFlowDeps, job: R1MeetIntegrityPrewakeJob, meta: R1MeetJobMeta): Promise<R1MeetJobResult> {
    // The switch first: off for every booking means nothing is read.
    if (r1IntegritySwitch(deps.env ?? process.env).setting === 'off') return r1MeetIgnored('integrity_off');
    const booking = await deps.store.getBooking(job.bookingId);
    if (booking === null) return r1MeetIgnored('booking_gone');
    if (modeOf(deps, booking.staffTrial).mode === 'off') return r1MeetIgnored('integrity_off');
    if (booking.recallBotId !== job.recallBotId) return r1MeetIgnored('prewake_superseded');
    if (!LIVE.has(booking.status)) return r1MeetIgnored('prewake_not_live');
    if (deps.integrity === undefined) throw new R1MeetJobError('r1_integrity_unwired');
    const store = deps.integrity.store;
    const bot = await store.bot(job.recallBotId);
    if (bot === null || !bot.watchStream) return r1MeetIgnored('prewake_no_stream');
    if (bot.prewake === 'ok') return r1MeetIgnored('prewake_done');

    const nowIso = (): string => new Date(deps.now()).toISOString();
    const configured = r1WatchConfig(deps.env ?? process.env);
    if (!configured.ok) {
      await store.markPrewake({
        recallBotId: job.recallBotId, status: 'failed', reason: 'not_configured', machines: null, ready: null, nowIso: nowIso(),
      });
      // One alert: a bearer that is set but unusable says so (review 552 N2); anything else missing is not_configured.
      deps.log.error(configured.reason === 'secret_invalid'
        ? { error_category: R1_WATCH_SECRET_INVALID }
        : { error_category: R1_INTEGRITY_WATCHER_NOT_READY, error_type: 'not_configured' });
      return r1MeetProcessed('prewake_failed');
    }
    const { config } = configured;
    // The first run of this job (not a deferral of it) starts a run.
    if (meta.deferCount === 0) {
      await store.markPrewake({ recallBotId: job.recallBotId, status: 'running', reason: null, machines: null, ready: null, nowIso: nowIso() });
    }

    const client: R1WatchClient = createR1WatchClient(
      config,
      deps.integrity.watchFetch === undefined ? {} : { fetch: deps.integrity.watchFetch },
    );
    const targets = r1WatchMachineTargets(config);
    const { ready, answered } = await askMachines(client, targets);
    const machines = targets.length;
    if (ready === machines) {
      await store.markPrewake({ recallBotId: job.recallBotId, status: 'ok', reason: 'ready', machines, ready, nowIso: nowIso() });
      return r1MeetProcessed('prewake_ok');
    }

    const startedMs = meta.deferredAt === null ? deps.now() : Date.parse(meta.deferredAt);
    const withinBudget = Number.isFinite(startedMs) && deps.now() - startedMs < R1_INTEGRITY_PREWAKE_BUDGET_MS;
    if (withinBudget && canDeferR1MeetJob(meta, deps.now())) {
      return r1MeetDefer('prewake_waiting', R1_INTEGRITY_PREWAKE_POLL_SEC);
    }
    const reason = failureReason(ready, answered);
    await store.markPrewake({ recallBotId: job.recallBotId, status: 'failed', reason, machines, ready, nowIso: nowIso() });
    deps.log.error({ error_category: R1_INTEGRITY_WATCHER_NOT_READY, error_type: reason });
    return r1MeetProcessed('prewake_failed');
  },
});
