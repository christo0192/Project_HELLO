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

/**
 * The vision bundle ("she sees"): `R1_LEXY_VISION`, read per request.
 *   unset, blank, `off`   OFF (the default): the bind sends no `scene` field and every `/scene/*` route
 *                         answers 404 before authentication, having read nothing
 *   `staff`               staff-trial bookings only (a trial value)
 *   `on`                  every bound booking where the camera truth is effective (the owner,
 *                         2026-12-17: "i want it live"; nothing is forced down to staff)
 *   anything else         OFF, fail safe, with one closed alert `r1_lexy_vision_invalid`
 * Trimmed, any case. It adds to `R1_MEET_INTEGRITY` and `R1_LEXY_CAMERA_TRUTH`: a booking without the
 * camera truth (or whose integrity mode is off) never has vision.
 */
export const R1_LEXY_VISION_INVALID = 'r1_lexy_vision_invalid';

export type R1LexyVisionSetting = 'off' | 'staff' | 'on';

const VISION_SETTINGS: ReadonlySet<string> = new Set(['off', 'staff', 'on']);

/** `R1_LEXY_VISION` as read now (see above). Never throws. */
export function r1LexyVisionSwitch(
  source: NodeJS.ProcessEnv = process.env,
): { readonly setting: R1LexyVisionSetting; readonly invalid: boolean } {
  const word = readWord(source, 'R1_LEXY_VISION');
  if (word.invalid) return Object.freeze({ setting: 'off', invalid: true });
  if (word.value === null) return Object.freeze({ setting: 'off', invalid: false });
  if (VISION_SETTINGS.has(word.value)) return Object.freeze({ setting: word.value as R1LexyVisionSetting, invalid: false });
  return Object.freeze({ setting: 'off', invalid: true });
}

/**
 * Whether vision is effective for one booking: `on` for every booking, `staff` for staff trials only,
 * and never without the camera truth (`cameraTruthEffective`, true when not given, so the two-argument
 * form reads like {@link r1LexyCameraTruthEffective}). Pure.
 */
export function r1LexyVisionEffective(setting: R1LexyVisionSetting, staffTrial: boolean, cameraTruthEffective = true): boolean {
  if (cameraTruthEffective !== true) return false;
  if (setting === 'on') return true;
  if (setting === 'staff') return staffTrial === true;
  return false;
}

/**
 * `R1_LEXY_SECOND_PERSON` and `R1_LEXY_COMPLIMENTS` (vision bundle), each read per request and applied
 * only where vision is effective:
 *   unset, blank, `off`   OFF (the default)
 *   `on`                  on
 *   anything else         OFF, fail safe, with one closed alert (`r1_lexy_second_person_invalid`,
 *                         `r1_lexy_compliments_invalid`)
 * Trimmed, any case. Second person: the bind says `scene.second_person: true` and the scene relay keeps
 * a note's `second_person`; off strips it. Compliments: the live kill switch; every scene packet carries
 * `"compliments": true` only while it is on.
 */
export const R1_LEXY_SECOND_PERSON_INVALID = 'r1_lexy_second_person_invalid';
export const R1_LEXY_COMPLIMENTS_INVALID = 'r1_lexy_compliments_invalid';

export type R1LexyOnOffSetting = 'off' | 'on';

function onOff(source: NodeJS.ProcessEnv | undefined, name: string): { readonly setting: R1LexyOnOffSetting; readonly invalid: boolean } {
  const word = readWord(source, name);
  if (word.invalid) return Object.freeze({ setting: 'off', invalid: true });
  if (word.value === null || word.value === 'off') return Object.freeze({ setting: 'off', invalid: false });
  if (word.value === 'on') return Object.freeze({ setting: 'on', invalid: false });
  return Object.freeze({ setting: 'off', invalid: true });
}

/** `R1_LEXY_SECOND_PERSON` as read now (see above). Never throws. */
export function r1LexySecondPersonSwitch(
  source: NodeJS.ProcessEnv = process.env,
): { readonly setting: R1LexyOnOffSetting; readonly invalid: boolean } {
  return onOff(source, 'R1_LEXY_SECOND_PERSON');
}

/** `R1_LEXY_COMPLIMENTS` as read now (see above). Never throws. */
export function r1LexyComplimentsSwitch(
  source: NodeJS.ProcessEnv = process.env,
): { readonly setting: R1LexyOnOffSetting; readonly invalid: boolean } {
  return onOff(source, 'R1_LEXY_COMPLIMENTS');
}

/**
 * Lexy identity speaks (A0): `R1_LEXY_IDENTITY_FACE`, `R1_LEXY_IDENTITY_VOICE` and
 * `R1_LEXY_IDENTITY_LIPS`, each read per request.
 *   unset, blank, `off`   OFF (the default): the bind sends no `identity` block and `/presence` drops
 *                         any `identity` the watcher posts (every answer is byte-identical to before)
 *   `log`                 every booking where the camera truth is effective: `log`
 *   `staff`               staff-trial bookings only (a trial value): `say`; every other booking off
 *   `on`                  every booking where the camera truth is effective: `say`
 *   anything else         OFF, fail safe, with one closed alert per read
 *                         (`r1_lexy_identity_face_invalid`, `..._voice_invalid`, `..._lips_invalid`)
 * Trimmed, any case. Each adds to `R1_MEET_INTEGRITY` (the booking's mode must be `on` or `observe`)
 * and to `R1_LEXY_CAMERA_TRUTH` (it must be effective): otherwise the mode is off.
 */
export const R1_LEXY_IDENTITY_FACE_INVALID = 'r1_lexy_identity_face_invalid';
export const R1_LEXY_IDENTITY_VOICE_INVALID = 'r1_lexy_identity_voice_invalid';
export const R1_LEXY_IDENTITY_LIPS_INVALID = 'r1_lexy_identity_lips_invalid';

export type R1LexyIdentitySetting = 'off' | 'log' | 'staff' | 'on';
/** One booking's identity mode for one channel: computed by the API only. */
export type R1LexyIdentityMode = 'off' | 'log' | 'say';

export interface R1LexyIdentityModes {
  readonly face: R1LexyIdentityMode;
  readonly voice: R1LexyIdentityMode;
  readonly lips: R1LexyIdentityMode;
}

const IDENTITY_SETTINGS: ReadonlySet<string> = new Set(['off', 'log', 'staff', 'on']);

function identitySetting(
  source: NodeJS.ProcessEnv | undefined,
  name: string,
): { readonly setting: R1LexyIdentitySetting; readonly invalid: boolean } {
  const word = readWord(source, name);
  if (word.invalid) return Object.freeze({ setting: 'off', invalid: true });
  if (word.value === null) return Object.freeze({ setting: 'off', invalid: false });
  if (IDENTITY_SETTINGS.has(word.value)) return Object.freeze({ setting: word.value as R1LexyIdentitySetting, invalid: false });
  return Object.freeze({ setting: 'off', invalid: true });
}

/** `R1_LEXY_IDENTITY_FACE` as read now (see above). Never throws. */
export function r1LexyIdentityFaceSwitch(
  source: NodeJS.ProcessEnv = process.env,
): { readonly setting: R1LexyIdentitySetting; readonly invalid: boolean } {
  // Named in full so the environment contract check sees the read.
  return identitySetting(source === process.env ? { R1_LEXY_IDENTITY_FACE: process.env.R1_LEXY_IDENTITY_FACE } : source, 'R1_LEXY_IDENTITY_FACE');
}

/** `R1_LEXY_IDENTITY_VOICE` as read now (see above). Never throws. */
export function r1LexyIdentityVoiceSwitch(
  source: NodeJS.ProcessEnv = process.env,
): { readonly setting: R1LexyIdentitySetting; readonly invalid: boolean } {
  return identitySetting(source === process.env ? { R1_LEXY_IDENTITY_VOICE: process.env.R1_LEXY_IDENTITY_VOICE } : source, 'R1_LEXY_IDENTITY_VOICE');
}

/** `R1_LEXY_IDENTITY_LIPS` as read now (see above). Never throws. */
export function r1LexyIdentityLipsSwitch(
  source: NodeJS.ProcessEnv = process.env,
): { readonly setting: R1LexyIdentitySetting; readonly invalid: boolean } {
  return identitySetting(source === process.env ? { R1_LEXY_IDENTITY_LIPS: process.env.R1_LEXY_IDENTITY_LIPS } : source, 'R1_LEXY_IDENTITY_LIPS');
}

/** One channel's mode for one booking (see above). Pure. */
export function r1LexyIdentityMode(
  setting: R1LexyIdentitySetting,
  staffTrial: boolean,
  cameraTruthEffective: boolean,
  integrityMode: R1IntegrityMode = 'on',
): R1LexyIdentityMode {
  if (cameraTruthEffective !== true || (integrityMode !== 'on' && integrityMode !== 'observe')) return 'off';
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

/**
 * The three identity modes of one booking (`{face, voice, lips}`, each `off|log|say`). The three
 * switches are ALWAYS read, so an invalid one raises its alert (`onInvalid`, once per read) even while
 * the camera truth or the integrity mode makes every mode off. `integrityMode` defaults to `on`: the
 * routes that call it have already refused a booking whose integrity mode is off. Never throws.
 */
export function r1LexyIdentityModes(
  staffTrial: boolean,
  cameraTruthEffective: boolean,
  options: {
    readonly source?: NodeJS.ProcessEnv;
    readonly integrityMode?: R1IntegrityMode;
    readonly onInvalid?: (category: string) => void;
  } = {},
): R1LexyIdentityModes {
  const source = options.source ?? process.env;
  const integrityMode = options.integrityMode ?? 'on';
  const read = (
    value: { readonly setting: R1LexyIdentitySetting; readonly invalid: boolean },
    category: string,
  ): R1LexyIdentityMode => {
    if (value.invalid && options.onInvalid !== undefined) {
      try {
        options.onInvalid(category);
      } catch {
        // an alert never breaks a request
      }
    }
    return r1LexyIdentityMode(value.setting, staffTrial, cameraTruthEffective, integrityMode);
  };
  return Object.freeze({
    face: read(r1LexyIdentityFaceSwitch(source), R1_LEXY_IDENTITY_FACE_INVALID),
    voice: read(r1LexyIdentityVoiceSwitch(source), R1_LEXY_IDENTITY_VOICE_INVALID),
    lips: read(r1LexyIdentityLipsSwitch(source), R1_LEXY_IDENTITY_LIPS_INVALID),
  });
}

/** True when any of the three identity modes is not off. Pure. */
export function r1LexyIdentityAnyOn(modes: R1LexyIdentityModes): boolean {
  return modes.face !== 'off' || modes.voice !== 'off' || modes.lips !== 'off';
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
