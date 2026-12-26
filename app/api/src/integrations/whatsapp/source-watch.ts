/**
 * whatsapp/source-watch.ts: the daily check of "Sources" in Bot knowledge (M067, ruling S14). Once a night each
 * live link is read again. Another text becomes the waiting version and staff see "Page changed"; the bots keep
 * the live text until a person presses Make live. Files are never checked.
 *
 * Which link, whether it is due, whether Sources is on and what counts as "changed" are SQL's
 * (0259 whatsapp_source_check_claim and whatsapp_source_read_done). Here is only the pace: at most two links a
 * tick, claimed one at a time and only while the reading queue is empty, so staff always go first and a link is
 * never held while it waits. Two servers may run this at once: the claim locks the row, and nothing about the
 * night is remembered here.
 *
 * The loop (runtime.ts) is not built while the server switch is off, and outside the hours a tick makes no
 * database call. It wakes no server: it runs on one that is up anyway (fly.toml keeps one).
 */
import type { SourceQueue } from './source-queue.js';
import type { SourceStore } from './source-store.js';

export const SOURCE_CHECKS_PER_TICK = 2;

const HOUR_MS = 3_600_000;
/** India is UTC+5:30 all year. */
const IST_MS = 5.5 * HOUR_MS;

/** 01:00 up to, not including, 06:00 in India: the hours of whatsapp_source_check_claim, which asks again. */
export function inSourceCheckHours(at: Date): boolean {
  const ms = (at.getTime() + IST_MS) % (24 * HOUR_MS);
  return ms >= HOUR_MS && ms < 6 * HOUR_MS;
}

export interface SourceWatchDeps {
  store: Pick<SourceStore, 'checkClaim'>;
  queue: Pick<SourceQueue, 'check'>;
  /** The server switches, read before every claim. */
  armed: () => boolean;
  clock?: () => Date;
  /** Codes only. */
  log?: (code: string) => void;
}

/** One tick. True when a link was checked. */
export function createSourceWatch(deps: SourceWatchDeps): () => Promise<boolean> {
  const clock = deps.clock ?? (() => new Date());
  const claim = async () => {
    const answer = await deps.store.checkClaim(1, clock().toISOString());
    if (answer.ok) return answer.items[0] ?? null;
    if (answer.status !== 'not_deployed') deps.log?.(`check_claim_${answer.status}`);
    return null;
  };
  return async () => {
    let checked = 0;
    while (checked < SOURCE_CHECKS_PER_TICK && deps.armed() && inSourceCheckHours(clock()) && await deps.queue.check(claim)) checked += 1;
    return checked > 0;
  };
}
