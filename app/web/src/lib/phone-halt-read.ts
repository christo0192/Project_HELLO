/**
 * M045 S1w: the app shell's read of the calling halt switch.
 *
 * `GET /api/phone/halt-state` (M045 S5a) answers the switch alone: no backlog count and no audit row,
 * where `GET /api/phone/health` counts the phone backlog and writes an audit row on every read (one per
 * page change, from the shell). The shell reads the light route, and falls back to `/api/phone/health`,
 * remembering that for the rest of the session (this module's state) so it does not try again on every
 * navigation, when:
 *   - the API answers 404 (an API without the route), or
 *   - the API answers 200 in a shape this file does not recognise. Trusting it would turn a halt into
 *     "unavailable", and the shell's halt line would silently never show.
 * Any other failure is thrown, as before, and says nothing about whether the route exists.
 *
 * THE SHAPES ACCEPTED (a 200 in any other shape is "not recognised"):
 *   1. `{ enabled: false, ... }`: phone screening is off. The view is the health route's for that
 *      case ("turned off": no halt line), whatever else the answer says, `halted: true` included.
 *   2. `{ enabled?: true, admission: { control_present: boolean, halted: boolean, halt_reason:
 *      string | null } }`: the health route's own blocks.
 *   3. `{ enabled?: true, control_present | controlPresent: boolean, halted: boolean,
 *      halt_reason | haltReason: string | null }`: the switch's three fields at the top level.
 * `enabled` absent means on, as in the health route's answer for a running lane.
 */
import { api } from '../api';
import { haltViewFrom, type HaltView } from '../components/mission-control/operatorHalt';
import type { PhoneAdmissionState } from '../types';

/** Set once the route answered 404, or 200 in a shape not recognised, in this session. */
let haltStateRouteUnusable = false;

/** Tests only: forget what this session learnt about the route. */
export function resetPhoneHaltReadForTests(): void {
  haltStateRouteUnusable = false;
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isReason = (value: unknown): value is string | null => value === null || typeof value === 'string';

/** The three known fields, strictly typed, or null. */
function switchOf(control: unknown, halted: unknown, reason: unknown): PhoneAdmissionState | null {
  if (typeof control !== 'boolean' || typeof halted !== 'boolean' || !isReason(reason)) return null;
  return { control_present: control, halted, halt_reason: reason };
}

/**
 * The halt view a halt-state answer describes, or null when its shape is not one of the three above.
 * Pure, for the tests.
 */
export function haltViewFromHaltState(answer: unknown): HaltView | null {
  if (!isRecord(answer)) return null;
  if (answer.enabled === false) {
    // Exactly the health route's answer when the lane is off: no admission block, so no halt line.
    return haltViewFrom({ ok: true, enabled: false, status: 'disabled', reasons: [], admission: null });
  }
  if (answer.enabled !== undefined && answer.enabled !== true) return null;
  const nested = answer.admission;
  const admission = isRecord(nested)
    ? switchOf(nested.control_present, nested.halted, nested.halt_reason)
    : nested === undefined
      ? switchOf(
          answer.control_present ?? answer.controlPresent,
          answer.halted,
          'halt_reason' in answer ? answer.halt_reason : answer.haltReason,
        )
      : null;
  if (!admission) return null;
  return haltViewFrom({ ok: true, enabled: true, status: 'ok', reasons: [], admission });
}

/** One read of the switch for the shell: the light route when the API has a usable one, else health. */
export async function readPhoneHaltView(): Promise<HaltView> {
  if (!haltStateRouteUnusable) {
    let answer: unknown;
    let missing = false;
    try {
      answer = await api.getPhoneHaltState();
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
      missing = true;
    }
    const view = missing ? null : haltViewFromHaltState(answer);
    if (view) return view;
    haltStateRouteUnusable = true;
  }
  return haltViewFrom(await api.getPhoneHealth());
}
