/**
 * The names and keys of the Ashby ingestion and profile queues, and the one enqueue a route needs.
 * A LEAF module: it imports nothing from the workers, so runtime-workers.ts, runtime-health.ts and
 * the routes can all read it whichever loads first (the 2026-12-17 startup crash).
 */
import { wake } from '../../lib/wake-bus.js';

/** Queue name for the ephemeral resume ingestion of one application link. */
export const ASHBY_INGESTION_QUEUE = 'ashby.ingestion';

/**
 * Queue name for the Ashby profile job of one application link (M017,
 * ADR-0018): classify an application that arrived with no resume, or whose
 * resume could not be read (B3), as phone parsing, or fetch the Ashby number
 * for a resume whose own number was undialable (D3). Runs on the main Ashby
 * runner; the scanner gate there only ever holds `ashby.ingestion`.
 */
export const ASHBY_PROFILE_QUEUE = 'ashby.profile';

/** Bounded retry for one profile job. The sweep is the backstop, not this. */
export const PROFILE_MAX_JOB_ATTEMPTS = 3;

/**
 * Deterministic dedup key for one link's profile job. Shared by the import,
 * the D3 and `failed_review` (B3) triggers and the sweep, so all of them
 * collapse onto one live job.
 */
export function profileDedupKey(applicationLinkId: string): string {
  return `ashby-profile:${applicationLinkId}`;
}

/**
 * An administrator saved a number for a first call still waiting on its checks. Its own key: a
 * delayed classification job of the same link must not swallow it.
 */
export async function enqueueNumberSavedCheck(
  queue: { enqueue(name: string, payload: unknown, options: { dedupKey: string; maxAttempts: number }): Promise<unknown> },
  applicationLinkId: string,
): Promise<void> {
  await queue.enqueue(ASHBY_PROFILE_QUEUE, { applicationLinkId, numberSaved: true }, {
    dedupKey: `${profileDedupKey(applicationLinkId)}:number:${Date.now()}`,
    maxAttempts: PROFILE_MAX_JOB_ATTEMPTS,
  });
  wake('queue:ashby.profile');
}
