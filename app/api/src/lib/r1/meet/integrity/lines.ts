/**
 * Lexy's integrity lines (contracts section 5; design 6.4 as amended by ADDENDUM A6), word for word
 * as the voice worker says them. FROZEN: they change only by a PR that changes both sides; the
 * parity test (r1-integrity-settings.test.ts) reads the worker's fixture
 * `app/voice-livekit/tests/fixtures/r1_meet_integrity_lines.json` and the contract text.
 *
 * The API never speaks them. It uses them for one thing: the scoring exclusion's exact-text backstop
 * (scoring-exclusion.ts), which leaves out a bot turn whose text is exactly one of these lines when
 * the worker's intervention report (with its turn index) never arrived.
 *
 * `candidate_unclear` has no line and is never asked.
 */

/** The four same-person rules share one line, at most once per interview. */
const ROUTINE_CHECK =
  'Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.';

/** The lines by key (a rule id, or `neutral_answer` / `thanks`). Frozen. */
export const R1_INTEGRITY_LINES: Readonly<Record<string, string>> = Object.freeze({
  face_absent: 'I notice I can no longer see you on camera. Please make sure your face is in view, and let us carry on.',
  faces_multiple:
    'I notice there is someone else in view of your camera. Please make sure you take this interview on your own, and let us carry on.',
  still_face_in_view:
    'I can see a face in the background of your camera. If someone is there with you, please make sure you take this interview on your own, and let us carry on.',
  head_turned_while_speaking:
    'Just a small request: please try to face your camera while you answer, so I can follow you clearly. Let us carry on.',
  eyes_away_while_speaking:
    'Just a small request: please keep your attention on this call while you answer, so I can follow you clearly. Let us carry on.',
  participant_joined:
    'I notice someone else has joined this call. Please make sure you take this interview on your own, and let us carry on.',
  other_participant_speech:
    'I can hear another voice on the call. Please make sure you take this interview on your own, and let us carry on.',
  voice_mismatch: ROUTINE_CHECK,
  face_mismatch: ROUTINE_CHECK,
  identity_after_rejoin: ROUTINE_CHECK,
  speech_without_lip_movement: ROUTINE_CHECK,
  neutral_answer: 'It is just a routine part of the interview, nothing to worry about. Let us carry on.',
  thanks: 'Thank you.',
});

/**
 * The lines the exact-text backstop leaves out of the scorer input: every rule line and the neutral
 * answer, which Lexy says only as an integrity check. NOT "Thank you.": she says it in an ordinary
 * interview too, and a backstop that removed it would change the scorer input of sessions that never
 * had an integrity check (the "all switches off is unchanged" guarantee). Frozen.
 */
export const R1_INTEGRITY_BACKSTOP_TEXTS: readonly string[] = Object.freeze([
  ...new Set(Object.entries(R1_INTEGRITY_LINES).filter(([key]) => key !== 'thanks').map(([, line]) => line)),
]);
