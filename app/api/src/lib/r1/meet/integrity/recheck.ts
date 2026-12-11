/**
 * The delayed ask re-check (M044 S03, ruling R17): a live flag that is still OPEN when its rule's
 * `speak_after_s` elapses must be asked then. Lexy's gate (ask.ts) leaves such a flag undecided when
 * it arrives too early and plans this `integrity_recheck` job on the `r1-meet` lane for the moment
 * the time is up (every default is 0, so this only matters once an admin raises the value).
 *
 * A RUN. The switch first (off for every booking: nothing is read). Then a no-op, done with a closed
 * code, when the flag is gone (erased), has ENDED (the episode did not last; its end never asks), was
 * already decided or claimed, is not live, or its booking is gone or off. Otherwise the gate runs again
 * as for a new flag with the rules of now (ask.ts `askR1Integrity`): asked, logged, capped, stale or
 * pushed-failed exactly as there. When the time is still not up (an admin raised `speak_after_s`
 * meanwhile), one more re-check is planned, at most {@link R1_MEET_RECHECK_MAX_N} per flag.
 *
 * Nothing here changes a status, a score or a verdict, and nothing reads the transcript. LOGS: closed
 * words only.
 */
import type { Queue } from '../../../queue/index.js';
import {
  R1MeetJobError,
  R1_MEET_QUEUE,
  R1_MEET_RECHECK_MAX_N,
  parseIntegrityRecheckJob,
  r1MeetIgnored,
  r1MeetJobs,
  r1MeetProcessed,
  type R1MeetIntegrityRecheckJob,
  type R1MeetJobMeta,
  type R1MeetJobResult,
} from '../jobs.js';
import type { R1MeetEnqueue, R1MeetFlowDeps, R1MeetJobDefinition } from '../recall-actions.js';
import { askR1Integrity, type R1IntegrityRecheck } from './ask.js';
import { R1_INTEGRITY_SETTINGS_INVALID, resolveR1IntegrityRules } from './rules.js';
import { R1_MEET_INTEGRITY_SWITCH_INVALID, r1IntegrityEffectiveMode, r1IntegritySwitch } from './switch.js';

/** The re-check planner of count `n` through the lane's enqueue (null past the bound). */
export function r1IntegrityRecheckVia(enqueue: R1MeetEnqueue, n = 0): R1IntegrityRecheck | undefined {
  if (n > R1_MEET_RECHECK_MAX_N) return undefined;
  return async (flagId: string, atMs: number): Promise<void> => {
    await enqueue(r1MeetJobs.integrityRecheck(flagId, n), { scheduledAt: new Date(atMs).toISOString() });
  };
}

/**
 * The same planner from outside the lane (the watcher's internal routes): straight onto the `r1-meet`
 * queue, with the spec's dedup key and attempts.
 */
export function r1IntegrityRecheckViaQueue(queue: () => Pick<Queue, 'enqueue'>): R1IntegrityRecheck {
  return async (flagId: string, atMs: number): Promise<void> => {
    const spec = r1MeetJobs.integrityRecheck(flagId, 0);
    await queue().enqueue(R1_MEET_QUEUE, spec.payload, {
      dedupKey: spec.dedupKey,
      maxAttempts: spec.maxAttempts,
      scheduledAt: new Date(atMs).toISOString(),
    });
  };
}

/** The `integrity_recheck` job (see the header). */
export const r1IntegrityRecheckDefinition: R1MeetJobDefinition<R1MeetIntegrityRecheckJob> = Object.freeze({
  kind: 'integrity_recheck',
  parse: parseIntegrityRecheckJob,
  async run(deps: R1MeetFlowDeps, job: R1MeetIntegrityRecheckJob, _meta: R1MeetJobMeta): Promise<R1MeetJobResult> {
    const setting = r1IntegritySwitch(deps.env ?? process.env);
    if (setting.invalid) deps.log.error({ error_category: R1_MEET_INTEGRITY_SWITCH_INVALID });
    if (setting.setting === 'off') return r1MeetIgnored('integrity_off');
    if (deps.integrity === undefined) throw new R1MeetJobError('r1_integrity_unwired');
    const { store, push } = deps.integrity;

    const flag = await store.flagById(job.flagId);
    if (flag === null) return r1MeetIgnored('recheck_flag_gone');
    if (flag.origin !== 'live') return r1MeetIgnored('recheck_not_live');
    if (flag.endedAt !== null) return r1MeetIgnored('recheck_flag_ended');
    if (flag.lexy !== null || flag.askClaimedAt !== null) return r1MeetIgnored('recheck_decided');
    if (flag.bookingId === null) return r1MeetIgnored('booking_gone');
    const booking = await store.booking(flag.bookingId);
    if (booking === null) return r1MeetIgnored('booking_gone');
    if (r1IntegrityEffectiveMode(setting.setting, booking.staffTrial) === 'off') return r1MeetIgnored('integrity_off');

    const resolved = resolveR1IntegrityRules(await store.storedRules());
    if (resolved.invalid !== 'none') deps.log.error({ error_category: R1_INTEGRITY_SETTINGS_INVALID, error_type: resolved.invalid });
    const recheck = r1IntegrityRecheckVia(deps.enqueue, job.n + 1);
    const lexy = await askR1Integrity(
      { store, push, now: deps.now, log: deps.log, ...(recheck === undefined ? {} : { recheck }) },
      { flag, created: true, booking, rule: resolved.rules[flag.ruleId] },
    );
    return r1MeetProcessed(`recheck_${lexy}`);
  },
});
