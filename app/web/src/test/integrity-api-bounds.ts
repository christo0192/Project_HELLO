/**
 * The API's own bounds for the integrity rule settings, pinned for the web's parity test.
 *
 * Source: app/api/src/lib/r1/meet/integrity/rules.ts on main at 539f99e0 (#550, migration 0173):
 * `THRESHOLD_BOUNDS` (with its named bounds RATIO, SECONDS, COUNT, DEGREES) and `R1_INTEGRITY_RULE_BOUNDS`,
 * which the API checks with `wholeNumber`. Bounds are inclusive; `int` means a whole number.
 *
 * When that file is in the checkout, r1-integrity-rules.test.ts reads it and checks these values against
 * it, so a change on either side fails a test instead of drifting.
 */
import type { R1IntegrityRuleId } from '../lib/r1-integrity';

export interface ApiBound {
  min: number;
  max: number;
  int: boolean;
}

const RATIO: ApiBound = { min: 0, max: 1, int: false };
const SECONDS: ApiBound = { min: 1, max: 600, int: true };
const COUNT: ApiBound = { min: 1, max: 100, int: true };
const DEGREES: ApiBound = { min: 1, max: 90, int: false };

export const API_THRESHOLD_BOUNDS: Readonly<Record<R1IntegrityRuleId, Readonly<Record<string, ApiBound>>>> = {
  face_absent: { absent_s: SECONDS, min_frame_coverage: RATIO, absent_ratio: RATIO },
  faces_multiple: { min_conf: RATIO, min_height_ratio: RATIO, hits: COUNT, window: COUNT },
  still_face_in_view: { still_s: SECONDS },
  head_turned_while_speaking: { yaw_deg: DEGREES, pitch_deg: DEGREES, min_speech_s: SECONDS, min_turned_s: SECONDS, min_ratio: RATIO },
  eyes_away_while_speaking: {
    h_offset: RATIO, v_offset: RATIO, min_away_s: SECONDS, min_ratio: RATIO, max_head_deg: DEGREES,
    min_eye_px: { min: 1, max: 1000, int: true },
  },
  speech_without_lip_movement: { min_speech_s: SECONDS, max_lip_ratio: RATIO, min_face_px: { min: 1, max: 4000, int: true } },
  voice_mismatch: { sim: RATIO, bad: COUNT, window: COUNT, clear: COUNT },
  face_mismatch: { sim: RATIO, bad: COUNT },
  identity_after_rejoin: { face_wait_s: SECONDS, voice_speech_s: SECONDS },
  candidate_unclear: {},
  participant_joined: {},
  other_participant_speech: { min_speech_s: SECONDS, window_s: SECONDS, quiet_s: SECONDS },
};

/** The speaking limits, all whole numbers (`wholeNumber` in the API). */
export const API_RULE_BOUNDS: Readonly<Record<'speak_after_s' | 'max_per_interview' | 'cooldown_s', ApiBound>> = {
  speak_after_s: { min: 0, max: 600, int: true },
  max_per_interview: { min: 0, max: 10, int: true },
  cooldown_s: { min: 0, max: 3600, int: true },
};

export const API_RULES_FILE = '../api/src/lib/r1/meet/integrity/rules.ts';
