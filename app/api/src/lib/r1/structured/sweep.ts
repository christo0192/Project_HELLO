/**
 * Structured Lexy bots: the tie sweep (design v3, sections 4 and 8.1; m3).
 *
 * Every 2 minutes, ONLY while `R1_STRUCTURED_INTERVIEWS=on` (read at each tick), one pass:
 *
 *   1. `r1_structured_sweep_rounds(200)` (set-based, read only): part `tie`, untied, unpinned,
 *      unstarted, live rounds of the last 14 days whose newest booking's Ashby job has a live bot
 *      attachment; part `prepare`, tied, unpinned, unstarted, live rounds whose bot's latest version
 *      personalises a topic and has no preparation row yet;
 *   2. `r1_structured_tie_rounds(ids of part tie)`: ties the ones still untied, under each job's
 *      advisory lock (source `job`), so a booking made through Ashby or the public page runs on the
 *      job's bot even if the switch is turned off before its start (it is also pinned to that bot at
 *      admission while the switch is on, sweep or not);
 *   3. one `r1.structured.prepare` job per part `prepare` row (deduplicated per round and version).
 *      A round tied in step 2 is picked up by the next pass's part `prepare` when it needs it.
 *
 * Off, the tick returns at once with no read. A failed step is logged (closed words and counts only:
 * never an id) and the next pass retries; nothing here ever throws into the scheduler.
 */
import type { Queue } from '../../queue/index.js';
import { createQueueRunner, type QueueRunnerHandle } from '../../queue/runner.js';
import type { createLogger } from '../../logger.js';
import { r1StructuredInterviewsEnabled } from '../config.js';
import {
  R1_STRUCTURED_PREPARE_QUEUE,
  createStructuredPrepareHandler,
  enqueueStructuredPreparation,
  type PreparePayload,
} from './prepare.js';
import type { StructuredDb } from './store.js';

/** The sweep's cadence: one pass per bucket of this length (the scheduler wakes a loop at least once a minute). */
export const STRUCTURED_SWEEP_BUCKET_MS = 2 * 60_000;
/** Rows per part per pass (`r1_structured_sweep_rounds(p_limit)`). */
export const STRUCTURED_SWEEP_LIMIT = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StructuredSweepDeps {
  db: StructuredDb;
  /** Queue one preparation; resolves false when it could not (never rejects). */
  enqueuePrepare: (payload: PreparePayload) => Promise<boolean>;
  /** `R1_STRUCTURED_INTERVIEWS` (read at each pass). Test seam. */
  interviewsOn?: () => boolean;
  log?: (category: string, type?: string) => void;
}

export interface StructuredSweepReport {
  ran: boolean;
  tied: number;
  queued: number;
  errors: number;
}

interface SweepRow {
  part: 'tie' | 'prepare';
  round_id: string;
  bot_version_id: string | null;
}

function sweepRows(data: unknown): SweepRow[] | null {
  if (!Array.isArray(data)) return null;
  const rows: SweepRow[] = [];
  for (const entry of data) {
    if (entry === null || typeof entry !== 'object') continue;
    const { part, round_id: roundId, bot_version_id: versionId } = entry as Record<string, unknown>;
    if ((part !== 'tie' && part !== 'prepare') || typeof roundId !== 'string' || !UUID.test(roundId)) continue;
    rows.push({ part, round_id: roundId, bot_version_id: typeof versionId === 'string' && UUID.test(versionId) ? versionId : null });
  }
  return rows;
}

/** One pass. Never throws. */
export async function runStructuredSweep(deps: StructuredSweepDeps): Promise<StructuredSweepReport> {
  const on = (deps.interviewsOn ?? (() => r1StructuredInterviewsEnabled()))();
  const report: StructuredSweepReport = { ran: false, tied: 0, queued: 0, errors: 0 };
  if (!on) return report;
  report.ran = true;
  const log = deps.log ?? (() => undefined);

  let rows: SweepRow[] | null = null;
  try {
    const { data, error } = await deps.db.rpc('r1_structured_sweep_rounds', { p_limit: STRUCTURED_SWEEP_LIMIT });
    rows = error ? null : sweepRows(data);
  } catch {
    rows = null;
  }
  if (rows === null) {
    report.errors += 1;
    log('r1_structured_sweep_read_failed');
    return report;
  }

  const tieIds = [...new Set(rows.filter((row) => row.part === 'tie').map((row) => row.round_id))];
  if (tieIds.length > 0) {
    try {
      const { data, error } = await deps.db.rpc('r1_structured_tie_rounds', { p_round_ids: tieIds });
      const tied = (data as { status?: unknown; tied?: unknown } | null);
      if (error || tied?.status !== 'ok') {
        report.errors += 1;
        log('r1_structured_sweep_tie_failed');
      } else {
        report.tied = typeof tied.tied === 'number' ? tied.tied : 0;
      }
    } catch {
      report.errors += 1;
      log('r1_structured_sweep_tie_failed');
    }
  }

  for (const row of rows) {
    if (row.part !== 'prepare') continue;
    const queued = await deps.enqueuePrepare(row.bot_version_id === null
      ? { round_id: row.round_id }
      : { round_id: row.round_id, bot_version_id: row.bot_version_id });
    if (queued) report.queued += 1;
    else report.errors += 1;
  }
  if (report.tied > 0 || report.queued > 0 || report.errors > 0) {
    log('r1_structured_sweep_done', `tied_${report.tied}_queued_${report.queued}_errors_${report.errors}`);
  }
  return report;
}

// ---------------------------------------------------------------------------------------------
// The lane the R1 runtime hosts (lib/r1/runtime.ts builds it only while the switch is on at start-up)
// ---------------------------------------------------------------------------------------------

export interface R1StructuredLane {
  /** The preparation runner (`r1.structured.prepare`, concurrency 1). */
  readonly runner: QueueRunnerHandle;
  /** One tie-sweep pass per 2-minute bucket while the switch is on; resolves true when it did work. */
  readonly sweepTick: () => Promise<boolean>;
  readonly events: () => Readonly<Record<string, number>>;
}

export interface R1StructuredLaneDeps {
  readonly db: StructuredDb;
  readonly queue: Queue;
  /** The runtime's owner id; the lane's runner claims as `<owner>-structured`. */
  readonly owner: string;
  readonly now: () => number;
  readonly logger: ReturnType<typeof createLogger>;
  readonly structuredOn: () => boolean;
  readonly leaseSeconds: number;
  readonly pollMs: number;
}

/**
 * Question preparation and the tie sweep (design v3 section 4). The runner claims only while the
 * switch is on; the sweep reads nothing while it is off. Logs carry closed words and counts only.
 */
export function createStructuredLane(deps: R1StructuredLaneDeps): R1StructuredLane {
  const { db, queue, owner, now, logger, structuredOn } = deps;
  const events: Record<string, number> = {};
  const runner = createQueueRunner({
    queue,
    handlers: { [R1_STRUCTURED_PREPARE_QUEUE]: createStructuredPrepareHandler({ db, now }) },
    owner: `${owner}-structured`,
    shouldClaim: async (queueName: string): Promise<boolean> => queueName === R1_STRUCTURED_PREPARE_QUEUE && structuredOn(),
    leaseSeconds: deps.leaseSeconds,
    concurrency: 1,
    pollMs: deps.pollMs,
    onEvent: (event) => {
      events[event.kind] = (events[event.kind] ?? 0) + 1;
      if (event.kind === 'not_admitted') return;
      // Metadata only: a queue name and a sanitized kind. Never a payload or an id.
      logger.info('unknown_event', { error_category: `r1_structured_queue_${event.kind}`, error_type: event.queueName });
    },
  });
  let lastBucket = -1;
  const sweepTick = async (): Promise<boolean> => {
    if (!structuredOn()) return false;
    const bucket = Math.floor(now() / STRUCTURED_SWEEP_BUCKET_MS);
    if (bucket === lastBucket) return false;
    lastBucket = bucket;
    try {
      const report = await runStructuredSweep({
        db,
        enqueuePrepare: (payload) => enqueueStructuredPreparation(payload, { queue }),
        interviewsOn: structuredOn,
        log: (category, type) => logger.info('unknown_event', type === undefined ? { error_category: category } : { error_category: category, error_type: type }),
      });
      return report.tied > 0 || report.queued > 0;
    } catch {
      logger.warn('unknown_event', { error_category: 'r1_structured_sweep_throw' });
      return false;
    }
  };
  return { runner, sweepTick, events: () => ({ ...events }) };
}
