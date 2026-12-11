/**
 * lib/scheduler-modes.ts: the M045 S3 switches as this process read them,
 * for one boot line (review item 6).
 *
 * The four switches follow the repo's on/off convention (QUESTION_PARTS_AUTO,
 * PHONE_M036_BUNDLE, ASHBY_RECONCILE_MODE): one exact value turns the feature
 * on (`honor`, or `on`; case and surrounding space ignored), unset or empty is
 * today's behaviour. `true` and `1` are NOT accepted. Any other value is
 * reported by one warn line at boot and means today's behaviour.
 *
 * The line carries modes and numbers only: no secret, no id.
 */

import { schedulerIntervalMode } from './scheduler.js';
import { loopWakeMode, phoneWakeMode } from './wake-bus.js';
import { DRAIN_PASSES_PER_SECOND, queueDrainMinGapMs, queueDrainMode } from './queue/runner.js';
import { loadAshbyDrainConfig } from '../integrations/ashby/config.js';
import type { createLogger } from './logger.js';
// M045 S4: the work-probe switches and knobs (a second boot line; the first stays as S3 pinned it).
import {
  PROBE_RUNTIMES,
  loadWorkProbeConfig,
  probeSwitch,
  unrecognisedProbeSwitches,
} from './work-probe/config.js';

/** Each switch and the values it recognises (besides unset / empty). */
export const SCHEDULER_SWITCHES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  SCHEDULER_INTERVAL_MODE: ['legacy', 'honor'],
  LOOP_WAKE_MODE: ['off', 'on'],
  PHONE_WAKE_MODE: ['off', 'on'],
  QUEUE_DRAIN_MODE: ['off', 'on'],
});

export interface SchedulerModesLine {
  error_category: 'scheduler_modes';
  error_type: string;
  schema: string;
  phase: string;
}

/** The boot line's fields, and the switches set to a value they do not recognise. */
export function describeSchedulerModes(source: NodeJS.ProcessEnv = process.env): {
  line: SchedulerModesLine;
  unrecognised: string[];
} {
  const drain = loadAshbyDrainConfig(source);
  const unrecognised = Object.entries(SCHEDULER_SWITCHES)
    .filter(([name, allowed]) => {
      const raw = (source[name] ?? '').trim().toLowerCase();
      return raw !== '' && !allowed.includes(raw);
    })
    .map(([name]) => name);
  return {
    line: {
      error_category: 'scheduler_modes',
      error_type: [
        `interval_${schedulerIntervalMode(source)}`,
        `wake_${loopWakeMode(source)}`,
        `phone_wake_${phoneWakeMode(source)}`,
        `drain_${queueDrainMode(source)}`,
      ].join('.'),
      // The Ashby runner's drain knobs (they apply only with drain on).
      schema: [
        `total_${drain.totalConcurrency}`,
        `signal_${drain.perQueue.signal}`,
        `import_${drain.perQueue.import}`,
        `ingestion_${drain.perQueue.ingestion}`,
        `profile_${drain.perQueue.profile}`,
      ].join('.'),
      phase: [`rps_${drain.maxRps}`, `gap_${queueDrainMinGapMs(source)}`, `passes_${DRAIN_PASSES_PER_SECOND}`].join('.'),
    },
    unrecognised,
  };
}

/**
 * M045 S4. The work probe's line: each runtime's switch and the two knobs, plus the probe switches
 * set to a value they do not recognise (exactly `on` / `off`; anything else means off).
 */
export function describeWorkProbeModes(source: NodeJS.ProcessEnv = process.env): {
  line: { error_category: 'work_probe_modes'; error_type: string; schema: string };
  unrecognised: string[];
} {
  const config = loadWorkProbeConfig(source);
  return {
    line: {
      error_category: 'work_probe_modes',
      error_type: PROBE_RUNTIMES.map((r) => `${r}_${probeSwitch(r, source)}`).join('.'),
      schema: `probe_ms_${config.probeMs}.safety_net_ms_${config.safetyNetMs}`,
    },
    unrecognised: unrecognisedProbeSwitches(source),
  };
}

/** Log the boot line, and one warn line per unrecognised switch value. Never throws. */
export function logSchedulerModes(
  logger: Pick<ReturnType<typeof createLogger>, 'info' | 'warn'>,
  source: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const { line, unrecognised } = describeSchedulerModes(source);
    logger.info('unknown_event', { ...line });
    for (const name of unrecognised) {
      // The NAME only, never the value (an operator typo can hold anything).
      logger.warn('unknown_event', { error_category: 'scheduler_mode_unrecognised', error_type: name });
    }
  } catch {
    // A boot line must never stop a boot.
  }
  // M045 S4: the work probe's line, in its own try (a failure of one line never hides the other).
  try {
    const probe = describeWorkProbeModes(source);
    logger.info('unknown_event', { ...probe.line });
    for (const name of probe.unrecognised) {
      logger.warn('unknown_event', { error_category: 'scheduler_mode_unrecognised', error_type: name });
    }
  } catch {
    // A boot line must never stop a boot.
  }
}
