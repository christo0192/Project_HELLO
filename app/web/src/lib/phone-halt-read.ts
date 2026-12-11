/**
 * M045 S1w: the app shell's read of the calling halt switch.
 *
 * `GET /api/phone/halt-state` (M045 S5a) answers the switch alone: no backlog count and no audit row,
 * where `GET /api/phone/health` counts the phone backlog and writes an audit row on every read (one per
 * page change, from the shell). An API without the new route answers 404: the shell then reads
 * `/api/phone/health` as before, and remembers that for the rest of the session (this module's state),
 * so it does not try the missing route again on every navigation. Any other failure is thrown, as
 * before, and says nothing about whether the route exists.
 *
 * The halt-state answer is read as the health route's `enabled` and `admission` blocks. The switch's
 * three fields at the top level (snake_case or camelCase) are read the same way, so the shell does not
 * depend on which of the two shapes the route settles on. Anything else is `unavailable`, as a health
 * answer without `admission` is.
 */
import { api } from '../api';
import { haltViewFrom, type HaltView } from '../components/mission-control/operatorHalt';
import type { PhoneAdmissionState, PhoneHaltStateResponse } from '../types';

/** Set once the API has answered 404 for `/api/phone/halt-state` in this session. */
let haltStateRouteMissing = false;

/** Tests only: forget what this session learnt about the route. */
export function resetPhoneHaltReadForTests(): void {
  haltStateRouteMissing = false;
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

/** The switch as the health route's `admission` block, or null when the answer does not describe it. */
function admissionOf(answer: PhoneHaltStateResponse): PhoneAdmissionState | null {
  if (answer.admission !== undefined) return answer.admission ?? null;
  const controlPresent = answer.control_present ?? answer.controlPresent;
  const reason = answer.halt_reason !== undefined ? answer.halt_reason : answer.haltReason;
  if (typeof controlPresent !== 'boolean' || typeof answer.halted !== 'boolean') return null;
  return { control_present: controlPresent, halted: answer.halted, halt_reason: reason ?? null };
}

export function haltViewFromHaltState(answer: PhoneHaltStateResponse): HaltView {
  return haltViewFrom({
    ok: true,
    enabled: answer.enabled !== false,
    status: 'ok',
    reasons: [],
    admission: admissionOf(answer),
  });
}

/** One read of the switch for the shell: the light route when the API has it, else the health route. */
export async function readPhoneHaltView(): Promise<HaltView> {
  if (!haltStateRouteMissing) {
    try {
      return haltViewFromHaltState(await api.getPhoneHaltState());
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
      haltStateRouteMissing = true;
    }
  }
  return haltViewFrom(await api.getPhoneHealth());
}
