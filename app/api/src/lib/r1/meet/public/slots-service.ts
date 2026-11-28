/** GET and POST consume the identical canonical window, admission snapshot and slot rules. */
import type { R1MeetPublicConfig } from '../config.js';
import { createR1PublicReadCache, readR1PublicCached, type R1PublicReadCache, type R1PublicReadMiss } from './read-cache.js';
import { buildR1PublicSlotGrid, r1PublicSlotWindow, type R1PublicSlotGrid } from './slots.js';
import { r1PublicCapacityGridInput, type R1MeetPublicStore } from './store.js';
import { r1PublicError, r1PublicSlots, type R1PublicHttpAnswer } from './http.js';
import { mintR1MeetGridToken, r1MeetPublicKeysConfigured } from './tokens.js';

export interface R1PublicSlotsDeps {
  readonly store: Pick<R1MeetPublicStore, 'capacity'>;
  readonly config: Extract<R1MeetPublicConfig, { status: 'on' }>;
  readonly now: () => number; readonly check: () => void;
}
export async function loadR1PublicSlotSnapshot(deps: R1PublicSlotsDeps) {
  deps.check();
  const nowMs = deps.now();
  const window = r1PublicSlotWindow(nowMs, deps.config.slot);
  const answer = await deps.store.capacity({ from: window.fromIso, to: window.toIso, nowIso: new Date(nowMs).toISOString() });
  deps.check();
  if (answer.status !== 'ok' || !answer.enabled || answer.paused) throw new Error('r1_public_capacity_unavailable');
  const input = r1PublicCapacityGridInput(answer, { nowMs, rules: deps.config.slot, dailyBotCap: deps.config.dailyBotCap });
  return Object.freeze({ grid: buildR1PublicSlotGrid(input), input });
}

/**
 * How long one grid serves every GET (S06 fix round, S06-DRK-2). The booking and move commands never
 * read it: they build their own grid from a fresh capacity snapshot, so a cached grid can only show a
 * slot as free a few seconds longer (the POST then answers 409 slot_unavailable).
 */
export const R1_PUBLIC_SLOTS_CACHE_MS = 5000;
export interface R1PublicCachedGrid { readonly grid: R1PublicSlotGrid; readonly generatedAtMs: number }
export function createR1PublicSlotsCache(): R1PublicReadCache<R1PublicCachedGrid> {
  return createR1PublicReadCache<R1PublicCachedGrid>(R1_PUBLIC_SLOTS_CACHE_MS);
}

/**
 * The GET answer. With `reads` (the router), the grid comes from the in-process cache, and only a
 * miss spends the caller's read_ip bucket and reads the capacity snapshot; the grid token is minted
 * fresh for every answer either way (it holds only its issue time).
 */
export async function getR1PublicSlots(deps: R1PublicSlotsDeps & {
  readonly active: () => boolean; readonly source?: NodeJS.ProcessEnv;
  readonly reads?: R1PublicReadMiss<R1PublicCachedGrid>;
}): Promise<R1PublicHttpAnswer> {
  if (!deps.active()) return r1PublicError('booking_disabled');
  if (!r1MeetPublicKeysConfigured(deps.source)) return r1PublicError('temporarily_unavailable');
  try {
    const build = async (): Promise<R1PublicCachedGrid> => {
      const { grid } = await loadR1PublicSlotSnapshot(deps);
      return Object.freeze({ grid, generatedAtMs: deps.now() });
    };
    const key = JSON.stringify([deps.config.slot, deps.config.dailyBotCap]);
    const cached = deps.reads ? await readR1PublicCached(deps.reads, key, deps, build) : await build();
    if (cached === null) return r1PublicError('temporarily_unavailable');
    const token = mintR1MeetGridToken(deps.now(), deps.source);
    if (token === null) return r1PublicError('temporarily_unavailable');
    return r1PublicSlots(cached.grid, deps.config.slot.slotMinutes, new Date(cached.generatedAtMs).toISOString(), token);
  } catch { return r1PublicError('temporarily_unavailable'); }
}
