/** GET and POST consume the identical canonical window, admission snapshot and slot rules. */
import type { R1MeetPublicConfig } from '../config.js';
import { buildR1PublicSlotGrid, r1PublicSlotWindow } from './slots.js';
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

export async function getR1PublicSlots(deps: R1PublicSlotsDeps & {
  readonly active: () => boolean; readonly source?: NodeJS.ProcessEnv;
}): Promise<R1PublicHttpAnswer> {
  if (!deps.active()) return r1PublicError('booking_disabled');
  if (!r1MeetPublicKeysConfigured(deps.source)) return r1PublicError('temporarily_unavailable');
  try {
    const { grid } = await loadR1PublicSlotSnapshot(deps);
    const generatedAt = deps.now();
    const token = mintR1MeetGridToken(generatedAt, deps.source);
    if (token === null) return r1PublicError('temporarily_unavailable');
    return r1PublicSlots(grid, deps.config.slot.slotMinutes, new Date(generatedAt).toISOString(), token);
  } catch { return r1PublicError('temporarily_unavailable'); }
}
