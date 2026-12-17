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

/**
 * Slice 1, "Lexy tells the truth about the camera": `R1_LEXY_CAMERA_TRUTH`, read per request.
 *   unset, blank, `off`   OFF (the default): the bind sends no `presence` field, the watcher publishes
 *                         nothing and `POST /presence` answers 404
 *   `staff`               on for bookings an admin marked as a staff trial only
 *   `on`                  on for every booking the integrity watcher binds
 *   anything else         OFF, fail safe, with one closed alert `r1_lexy_camera_truth_invalid`
 * Trimmed, any case. It adds to the master switch: a booking whose integrity mode is off is never
 * bound, so it never publishes presence either.
 */
export const R1_LEXY_CAMERA_TRUTH_INVALID = 'r1_lexy_camera_truth_invalid';

export type R1LexyCameraTruthSetting = 'off' | 'staff' | 'on';

const CAMERA_TRUTH_SETTINGS: ReadonlySet<string> = new Set(['off', 'staff', 'on']);

/** `R1_LEXY_CAMERA_TRUTH` as read now (see above). Never throws. */
export function r1LexyCameraTruthSwitch(
  source: NodeJS.ProcessEnv = process.env,
): { readonly setting: R1LexyCameraTruthSetting; readonly invalid: boolean } {
  const word = readWord(source, 'R1_LEXY_CAMERA_TRUTH');
  if (word.invalid) return Object.freeze({ setting: 'off', invalid: true });
  if (word.value === null) return Object.freeze({ setting: 'off', invalid: false });
  if (CAMERA_TRUTH_SETTINGS.has(word.value)) return Object.freeze({ setting: word.value as R1LexyCameraTruthSetting, invalid: false });
  return Object.freeze({ setting: 'off', invalid: true });
}

/** Whether `R1_LEXY_CAMERA_TRUTH` is effective for one booking. Pure. */
export function r1LexyCameraTruthEffective(setting: R1LexyCameraTruthSetting, staffTrial: boolean): boolean {
  if (setting === 'on') return true;
  if (setting === 'staff') return staffTrial === true;
  return false;
}

/**
 * Lexy vision PR 3, "face every time": `R1_LEXY_FACE_EVERY_TIME`, read per request.
 *   unset, blank, `off`   OFF (the default): the bind sends no `face_every_time` field, the presence
 *                         packet is exactly slice 1's and the presence still routes answer 404
 *   `log`                 every booking where the camera truth is effective: Lexy only logs what she
 *                         would say about the face (`face_mode: log`)
 *   `staff`               staff-trial bookings only (a trial value): `say`; every other booking off
 *   `on`                  every booking where the camera truth is effective: `say` (the owner,
 *                         2026-12-17: live for every candidate once switched on; nothing is forced
 *                         down to staff)
 *   anything else         OFF, fail safe, with one closed alert `r1_lexy_face_every_time_invalid`
 * Trimmed, any case. It adds to `R1_LEXY_CAMERA_TRUTH`: a booking without the camera truth is off.
 */
export const R1_LEXY_FACE_EVERY_TIME_INVALID = 'r1_lexy_face_every_time_invalid';

export type R1LexyFaceEveryTimeSetting = 'off' | 'log' | 'staff' | 'on';
/** One booking's face mode: computed by the API only. */
export type R1LexyFaceMode = 'off' | 'log' | 'say';

const FACE_EVERY_TIME_SETTINGS: ReadonlySet<string> = new Set(['off', 'log', 'staff', 'on']);

/** `R1_LEXY_FACE_EVERY_TIME` as read now (see above). Never throws. */
export function r1LexyFaceEveryTimeSwitch(
  source: NodeJS.ProcessEnv = process.env,
): { readonly setting: R1LexyFaceEveryTimeSetting; readonly invalid: boolean } {
  const word = readWord(source, 'R1_LEXY_FACE_EVERY_TIME');
  if (word.invalid) return Object.freeze({ setting: 'off', invalid: true });
  if (word.value === null) return Object.freeze({ setting: 'off', invalid: false });
  if (FACE_EVERY_TIME_SETTINGS.has(word.value)) return Object.freeze({ setting: word.value as R1LexyFaceEveryTimeSetting, invalid: false });
  return Object.freeze({ setting: 'off', invalid: true });
}

/** One booking's face mode (see above). Pure. */
export function r1LexyFaceMode(setting: R1LexyFaceEveryTimeSetting, staffTrial: boolean, cameraTruthEffective: boolean): R1LexyFaceMode {
  if (cameraTruthEffective !== true) return 'off';
  switch (setting) {
    case 'log':
      return 'log';
    case 'staff':
      return staffTrial === true ? 'say' : 'off';
    case 'on':
      return 'say';
    default:
      return 'off';
  }
}
