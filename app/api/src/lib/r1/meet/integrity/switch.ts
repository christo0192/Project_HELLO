/**
 * The integrity watcher's switches on the API (M044 S02, contracts section 2). Pure: read from the
 * environment given (production: `process.env`), never throwing, no I/O.
 *
 * `R1_MEET_INTEGRITY` (the master switch):
 *   unset, blank, `off`   OFF: every booking is off; every integrity route answers 404 and the API
 *                         reads and writes nothing for integrity (the kill switch)
 *   `staff`               bookings an admin marked as a staff trial (`staff_trial`, 0172) are `on`;
 *                         every other booking is off
 *   `observe`             every booking is `observe`: flags are stored, Lexy only logs what she
 *                         would have said (`log`), she never speaks
 *   `on`                  every booking is `on`
 *   anything else         OFF, fail safe, with one closed alert `r1_meet_integrity_switch_invalid` per
 *                         read by a caller that logs (the value itself is never logged)
 *
 * `R1_MEET_INTEGRITY_POSTCALL` (the temporary after-call pass, design ADDENDUM A2):
 *   unset, blank, `on`    on (the default while testing)
 *   `off`                 off
 *   anything else         off, with one closed alert `r1_meet_integrity_postcall_invalid`. Nothing
 *                         else depends on the pass, so off is the safe reading.
 *
 * Trimmed, any case.
 */

export const R1_MEET_INTEGRITY_SWITCH_INVALID = 'r1_meet_integrity_switch_invalid';
export const R1_MEET_INTEGRITY_POSTCALL_INVALID = 'r1_meet_integrity_postcall_invalid';

export type R1IntegritySetting = 'off' | 'staff' | 'observe' | 'on';
/** A booking's effective mode (contracts 2): computed by the API only. */
export type R1IntegrityMode = 'off' | 'observe' | 'on';

export interface R1IntegritySwitch {
  readonly setting: R1IntegritySetting;
  readonly invalid: boolean;
}

const SETTINGS: ReadonlySet<string> = new Set(['off', 'staff', 'observe', 'on']);

function readWord(source: NodeJS.ProcessEnv | undefined, name: string): { value: string | null; invalid: boolean } {
  try {
    const raw: unknown = source?.[name];
    if (raw === undefined || raw === null) return { value: null, invalid: false };
    if (typeof raw !== 'string') return { value: null, invalid: true };
    const value = raw.trim().toLowerCase();
    return { value: value === '' ? null : value, invalid: false };
  } catch {
    return { value: null, invalid: true };
  }
}

/** `R1_MEET_INTEGRITY` as read now (see the header). Never throws. */
export function r1IntegritySwitch(source: NodeJS.ProcessEnv = process.env): R1IntegritySwitch {
  const word = readWord(source, 'R1_MEET_INTEGRITY');
  if (word.invalid) return Object.freeze({ setting: 'off', invalid: true });
  if (word.value === null) return Object.freeze({ setting: 'off', invalid: false });
  if (SETTINGS.has(word.value)) return Object.freeze({ setting: word.value as R1IntegritySetting, invalid: false });
  return Object.freeze({ setting: 'off', invalid: true });
}

/** `R1_MEET_INTEGRITY_POSTCALL` as read now (see the header). Never throws. */
export function r1IntegrityPostcallSwitch(source: NodeJS.ProcessEnv = process.env): { readonly on: boolean; readonly invalid: boolean } {
  const word = readWord(source, 'R1_MEET_INTEGRITY_POSTCALL');
  if (word.invalid) return Object.freeze({ on: false, invalid: true });
  if (word.value === null || word.value === 'on') return Object.freeze({ on: true, invalid: false });
  if (word.value === 'off') return Object.freeze({ on: false, invalid: false });
  return Object.freeze({ on: false, invalid: true });
}

/**
 * One booking's effective mode (contracts 2): `staff` makes a staff-trial booking `on` and every
 * other booking `off`; the other settings apply to every booking. Pure.
 */
export function r1IntegrityEffectiveMode(setting: R1IntegritySetting, staffTrial: boolean): R1IntegrityMode {
  switch (setting) {
    case 'on':
      return 'on';
    case 'observe':
      return 'observe';
    case 'staff':
      return staffTrial === true ? 'on' : 'off';
    default:
      return 'off';
  }
}

/** Whether evaluation capture is allowed for a booking (contracts 3.1 `capture`): staff trials only. */
export function r1IntegrityCaptureAllowed(mode: R1IntegrityMode, staffTrial: boolean): boolean {
  return mode !== 'off' && staffTrial === true;
}
