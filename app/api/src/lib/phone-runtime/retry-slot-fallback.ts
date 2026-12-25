/**
 * lib/phone-runtime/retry-slot-fallback.ts — the re-dial slot (migration
 * 0251, M064) for the legacy due read when it is used as the FALLBACK of a
 * failed dialable read.
 *
 * Under `PHONE_DUE_READ_MODE=dialable` the pass reads `list_phone_due`, which
 * leaves an ordinary next-day re-dial out until its slot in 10:00-19:59 IST
 * (`phone_retry_slot_holds`, while `phone_dial_rules.retry_slot_on` is true).
 * When that read fails for one pass, the pass makes the legacy read instead
 * (`due-loop.ts`), which is two PostgREST table reads and cannot call a SQL
 * function per row. Without a guard that one pass would offer every held
 * re-dial at once: the 09:00 burst again. This wrapper asks the database which
 * of the eligible rows the slot holds (`phone_retry_slot_held_ids`) and drops
 * exactly those.
 *
 * ── THE RULES (design §3.4) ───────────────────────────────────────────
 *   1. The wrapped reader's `listDueEngagements` runs with the input unchanged.
 *   2. A test-gate read (`onlyEngagementId` set) is returned unchanged, and the
 *      held read is not made.
 *   3. Only `eligible` rows are asked about; with none, the rows are returned
 *      unchanged and no held read is made.
 *   4. The held read answers `{ on, held }`; `on` is remembered as `lastOn`
 *      (one per wrapper, process lifetime, `false` before any good read). A
 *      held read that FAILS calls `onFailed`, then: last known on -> fail safe,
 *      every eligible row is dropped this pass (reconnects and scheduled rows
 *      are still offered); last known off or never read -> the rows are
 *      returned unchanged, exactly what the unwrapped reader returned.
 *   5. Rows in the held set are removed; if any were, `onHeld(count)`. When
 *      nothing is removed the reader's own array is returned (same object).
 *   Every other property of the reader passes through, functions bound to it.
 *
 * The wrapper must be built ONCE per runtime (not per pass): `lastOn` has to
 * outlive a pass, or a failed read right after the switch was read on would
 * fail open.
 *
 * No number, no log, no timer, no write: the counts go to the two callbacks,
 * which the runtime turns into its throttled warnings. Errors are bare
 * stable codes.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { PhoneRuntimeReader } from './read.js';

/** The answer of `phone_retry_slot_held_ids`: the switch, and the ids held now. */
export interface RetrySlotHeldAnswer {
  readonly on: boolean;
  readonly held: ReadonlySet<string>;
}

export type RetrySlotHeldRead = (input: { nowIso: string; engagementIds: readonly string[] })
  => Promise<RetrySlotHeldAnswer>;

/**
 * The held read over `phone_retry_slot_held_ids(p_now, p_ids)`. An RPC error,
 * or an answer that is not an object with a boolean `on` and an array of
 * strings `held`, throws `phone_runtime_retry_slot_read_error`.
 */
export function createRetrySlotHeldRead(client: SupabaseClient): RetrySlotHeldRead {
  return async (input) => {
    const { data, error } = await client.rpc('phone_retry_slot_held_ids', {
      p_now: input.nowIso,
      p_ids: [...input.engagementIds],
    });
    if (error) throw new Error('phone_runtime_retry_slot_read_error');
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('phone_runtime_retry_slot_read_error');
    }
    const answer = data as { readonly on?: unknown; readonly held?: unknown };
    if (typeof answer.on !== 'boolean' || !Array.isArray(answer.held)
      || !answer.held.every((id: unknown) => typeof id === 'string')) {
      throw new Error('phone_runtime_retry_slot_read_error');
    }
    return { on: answer.on, held: new Set<string>(answer.held as string[]) };
  };
}

type DueRead = PhoneRuntimeReader['listDueEngagements'];

/**
 * The reader with the slot applied to its due read (rules above). Returns a
 * Proxy of `reader`: only `listDueEngagements` differs.
 */
export function withRetrySlotFallback<R extends Pick<PhoneRuntimeReader, 'listDueEngagements'>>(
  reader: R,
  held: RetrySlotHeldRead,
  report: { onHeld?: (count: number) => void; onFailed?: () => void },
): R {
  // Rule 4: the `on` of the last held read that succeeded; false before any.
  let lastOn = false;

  const listDueEngagements: DueRead = async (input) => {
    // Rule 1.
    const rows = await reader.listDueEngagements(input);
    // Rule 2: a test-gate read is the gate's own business.
    if (input.onlyEngagementId !== undefined) return rows;
    // Rule 3.
    const ids = rows.filter((r) => r.state === 'eligible').map((r) => r.engagementId);
    if (ids.length === 0) return rows;
    let set: ReadonlySet<string>;
    try {
      const answer = await held({ nowIso: input.nowIso, engagementIds: ids });
      lastOn = answer.on;
      set = answer.held;
    } catch {
      report.onFailed?.();
      // Last known off (or never read): exactly the unwrapped rows.
      if (!lastOn) return rows;
      // Last known on: fail safe, no ordinary eligible row this pass.
      set = new Set(ids);
    }
    // Rule 5.
    const out = rows.filter((r) => !set.has(r.engagementId));
    if (out.length === rows.length) return rows;
    report.onHeld?.(rows.length - out.length);
    return out;
  };

  return new Proxy(reader, {
    get(target, prop) {
      if (prop === 'listDueEngagements') return listDueEngagements;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}
