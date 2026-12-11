/**
 * M044: the integrity read and its words. The readers take good, partial and hostile answers; every
 * rule has its sentence, and no sentence says more than what was measured.
 */
import { describe, expect, it } from 'vitest';
import {
  INTEGRITY_LINES,
  INTEGRITY_NOT_RUN_TEXT,
  R1_INTEGRITY_RULE_IDS,
  fusedSamePersonNote,
  integrityCardNote,
  integrityChecksDidNotRun,
  integrityClock,
  integrityExclusionText,
  integrityFlagSentence,
  integrityHasContent,
  integrityHealthLines,
  integrityInterventionLines,
  integrityLine,
  integrityMomentSec,
  integrityOriginText,
  integrityPlaySec,
  integrityReadIsAbsent,
  integrityReviewErrorText,
  integrityReviewerText,
  integrityRuleName,
  integrityStillNumbers,
  percentText,
  readFlat,
  readIntegrityFrame,
  readIntegrityReview,
  readIntegrityReviewSaved,
  readR1Integrity,
  spanText,
} from './r1-integrity';
import type { IntegrityFlag, IntegrityHealth, IntegrityIntervention } from './r1-integrity';
import { NEVER_CONNECTED_HEALTH } from '../test/integrity-fixtures';

const SESSION = '11111111-1111-4111-8111-111111111111';
const FLAG = '22222222-2222-4222-8222-222222222222';
const FLAG_2 = '33333333-3333-4333-8333-333333333333';
const START = '2026-12-14T09:42:05.000Z';

const wireFlag = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  flag_id: FLAG,
  rule_id: 'face_absent',
  engine: 'pb',
  origin: 'live',
  post_call_status: 'none',
  participant_role: 'candidate',
  started_at: START,
  ended_at: '2026-12-14T09:42:47.000Z',
  offset_ms: 723_000,
  offset_estimated: false,
  phase: 'icebreaker',
  excluded: false,
  calibrating: true,
  measured: { absent_ratio: 0.96, frame_coverage: 0.9, window_s: 5, duration_s: 42, ended_by: 'face_back' },
  thresholds: { absent_s: 5, min_frame_coverage: 0.7, absent_ratio: 0.9 },
  evidence_frames: 3,
  interventions: [],
  review: null,
  ...over,
});

const wireHealth = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  status: 'ended',
  call_s: 1440,
  live_watched_s: 1380,
  post_call: 'verified',
  post_call_video_s: 1440,
  post_call_audio_s: 1440,
  face_enrol: 'done',
  voice_enrol: 'done',
  cam_src_height_p50: 540,
  share_src_height_p50: 1080,
  stored_height: 720,
  prewake: 'ok',
  ...over,
});

const body = (attempts: unknown[], over: Record<string, unknown> = {}) => ({
  round_id: '44444444-4444-4444-8444-444444444444',
  can_review: true,
  attempts,
  ...over,
});

function flagOf(over: Record<string, unknown> = {}): IntegrityFlag {
  const read = readR1Integrity(body([{ session_id: SESSION, health: null, flags: [wireFlag(over)] }]));
  if (read.state !== 'ready') throw new Error(`not ready: ${read.state}`);
  return read.attempts[0].flags[0];
}

const health = (over: Partial<IntegrityHealth> = {}): IntegrityHealth => ({
  status: 'ended', call_s: 1440, live_watched_s: 1380, post_call: 'verified', post_call_video_s: 1440, post_call_audio_s: 1440,
  face_enrol: 'done', voice_enrol: 'done', cam_src_height_p50: 540, share_src_height_p50: 1080, stored_height: 720, prewake: 'ok', ...over,
});

const intervention = (over: Partial<IntegrityIntervention> = {}): IntegrityIntervention => ({
  outcome: 'spoken', spoken_at: '2026-12-14T09:42:12.000Z', neutral_answer_used: false, after_check: null, liveness_response: null, ...over,
});

/** Words a sentence about a person must never use. */
const ACCUSING = /\b(cheat\w*|suspicio\w*|fraud\w*|impersonat\w*|dishonest\w*|misconduct|lying|lied|guilt\w*|caught|someone else is answering|not the candidate|fake)\b/i;

describe('readR1Integrity: the strict reader (9.1)', () => {
  it('reads a whole answer, field by field', () => {
    const read = readR1Integrity(body([{ session_id: SESSION, health: wireHealth(), flags: [wireFlag()] }]));
    expect(read.state).toBe('ready');
    if (read.state !== 'ready') return;
    expect(read.can_review).toBe(true);
    const [attempt] = read.attempts;
    expect(attempt.session_id).toBe(SESSION);
    expect(attempt.health).toMatchObject({ call_s: 1440, live_watched_s: 1380, post_call: 'verified', stored_height: 720 });
    expect(attempt.flags[0]).toMatchObject({
      flag_id: FLAG, rule_id: 'face_absent', origin: 'live', offset_ms: 723_000, offset_estimated: false, calibrating: true, evidence_frames: 3,
    });
    expect(attempt.integrity_turn_indexes).toEqual([]);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an array', []],
    ['a body with no attempts', { round_id: 'x', can_review: true }],
    ['attempts that is not a list', { attempts: {} }],
  ])('reads %s as absent: the tab is not drawn', (_label, value) => {
    expect(readR1Integrity(value)).toEqual({ state: 'absent' });
  });

  it.each([
    ['a flag with no id', { flag_id: undefined }],
    ['a flag id that is not a uuid', { flag_id: 'flag-1' }],
    ['a rule that is not a closed word', { rule_id: 'Face Absent!' }],
    ['a start that is not a zoned instant', { started_at: '2026-12-14 09:42' }],
    ['an end that is not an instant', { ended_at: 'later' }],
    ['a negative position', { offset_ms: -5 }],
    ['a position that is text', { offset_ms: '723000' }],
    ['interventions that is not a list', { interventions: 'spoken' }],
    ['an intervention without an outcome', { interventions: [{ spoken_at: null }] }],
    ['a decision that is not one', { review: { decision: 'guilty', note: '', reviewer_label: 'You', at: START } }],
  ])('refuses %s as malformed, never a shorter list', (_label, over) => {
    expect(readR1Integrity(body([{ session_id: SESSION, health: null, flags: [wireFlag(over)] }]))).toEqual({ state: 'malformed' });
  });

  it('refuses an attempt with no session, or health that is not an object', () => {
    expect(readR1Integrity(body([{ health: null, flags: [] }])).state).toBe('malformed');
    expect(readR1Integrity(body([{ session_id: SESSION, health: 'good', flags: [] }])).state).toBe('malformed');
    expect(readR1Integrity(body(['attempt'])).state).toBe('malformed');
  });

  it('reads a partial answer with the safe defaults', () => {
    const read = readR1Integrity({
      attempts: [{ session_id: SESSION, flags: [{ flag_id: FLAG, rule_id: 'faces_multiple', started_at: START }] }],
    });
    expect(read.state).toBe('ready');
    if (read.state !== 'ready') return;
    // No can_review is no.
    expect(read.can_review).toBe(false);
    expect(read.attempts[0].health).toBeNull();
    expect(read.attempts[0].flags[0]).toMatchObject({
      origin: 'unknown', post_call_status: 'none', ended_at: null, offset_ms: null, offset_estimated: false, phase: null,
      excluded: false, calibrating: true, measured: {}, thresholds: {}, evidence_frames: 0, interventions: [], review: null,
    });
  });

  it('keeps a rule it does not know, and caps the frames at three', () => {
    const flag = flagOf({ rule_id: 'gaze_on_phone', evidence_frames: 9 });
    expect(flag.rule_id).toBe('gaze_on_phone');
    expect(flag.evidence_frames).toBe(3);
    expect(integrityRuleName(flag.rule_id)).toBe('Other observation');
    expect(integrityFlagSentence(flag)).toBe('An observation this page does not have words for yet.');
  });

  describe('which stills exist (R31 `evidence_frame_numbers`)', () => {
    it.each([
      ['one still', 1, [2]],
      ['two stills with a gap', 2, [1, 3]],
      ['all three', 3, [1, 2, 3]],
      ['none', 0, []],
    ])('reads %s, and asks for exactly those', (_label, count, numbers) => {
      const flag = flagOf({ evidence_frames: count, evidence_frame_numbers: numbers });
      expect(flag.evidence_frame_numbers).toEqual(numbers);
      expect(flag.evidence_frames).toBe(count);
      expect(integrityStillNumbers(flag)).toEqual(numbers);
    });

    it('asks for 1 to 3 when an older API does not send the list', () => {
      const flag = flagOf({ evidence_frames: 2 });
      expect(flag.evidence_frame_numbers).toBeNull();
      expect(integrityStillNumbers(flag)).toEqual([1, 2, 3]);
      expect(integrityStillNumbers(flagOf({ evidence_frames: 2, evidence_frame_numbers: null }))).toEqual([1, 2, 3]);
    });

    it.each([
      ['not a list', 2, '1,3'],
      ['an object', 1, { 0: 1 }],
      ['a still below 1', 2, [0, 1]],
      ['a still above 3', 2, [3, 4]],
      ['a fraction', 1, [1.5]],
      ['a number as text', 1, ['2']],
      ['a duplicate', 2, [1, 1]],
      ['out of order', 2, [3, 1]],
      ['a list longer than the count', 1, [1, 2]],
      ['a list shorter than the count', 3, [1, 2]],
      ['a list beside a count that is not one', 'two', [1, 3]],
      ['a list beside a count over three', 9, [1, 2, 3]],
      ['a list too long', 3, [1, 2, 3, 3]],
    ])('falls back to today’s behaviour for %s, and still reads the flag', (_label, count, numbers) => {
      const read = readR1Integrity(body([{ session_id: SESSION, health: null, flags: [wireFlag({ evidence_frames: count, evidence_frame_numbers: numbers })] }]));
      expect(read.state).toBe('ready');
      if (read.state !== 'ready') return;
      const [flag] = read.attempts[0].flags;
      expect(flag.evidence_frame_numbers).toBeNull();
      expect(integrityStillNumbers(flag)).toEqual([1, 2, 3]);
    });
  });

  it('only a plain true lets someone decide', () => {
    for (const value of ['true', 1, null, undefined]) {
      const read = readR1Integrity(body([], { can_review: value }));
      expect(read.state === 'ready' && read.can_review).toBe(false);
    }
  });

  it('orders flags oldest first', () => {
    const read = readR1Integrity(body([
      { session_id: SESSION, health: null, flags: [wireFlag({ flag_id: FLAG_2, started_at: '2026-12-14T09:50:00.000Z' }), wireFlag()] },
    ]));
    expect(read.state === 'ready' && read.attempts[0].flags.map((flag) => flag.flag_id)).toEqual([FLAG, FLAG_2]);
  });

  it('reads the proposed integrity turn indexes when the API sends them, and nothing else', () => {
    const read = readR1Integrity(body([{ session_id: SESSION, health: null, flags: [], integrity_turn_indexes: [42, 41, 42, -1, 'x', 1.5] }]));
    expect(read.state === 'ready' && read.attempts[0].integrity_turn_indexes).toEqual([41, 42]);
  });

  it('drops anything in measured or thresholds that is not a flat number, boolean or closed word', () => {
    expect(
      readFlat({
        duration_s: 42, ok: true, ended_by: 'face_back', url: 'https://x.example/a.jpg', name: 'Ava Example', nested: { a: 1 },
        list: [1], Big: 1, huge: 1e13, nan: Number.NaN,
      }),
    ).toEqual({ duration_s: 42, ok: true, ended_by: 'face_back' });
    expect(readFlat('text')).toEqual({});
  });

  it('says whether a failed read means no data', () => {
    expect(integrityReadIsAbsent({ status: 404 })).toBe(true);
    expect(integrityReadIsAbsent({ status: 403 })).toBe(true);
    expect(integrityReadIsAbsent({ status: 400 })).toBe(true);
    expect(integrityReadIsAbsent({ status: 500 })).toBe(false);
    expect(integrityReadIsAbsent(new TypeError('x'))).toBe(false);
  });

  it('has content only with coverage or a flag: an unreadable answer has none (B1)', () => {
    expect(integrityHasContent({ state: 'absent' })).toBe(false);
    expect(integrityHasContent({ state: 'malformed' })).toBe(false);
    expect(integrityHasContent(readR1Integrity(body([])))).toBe(false);
    expect(integrityHasContent(readR1Integrity(body([{ session_id: SESSION, health: null, flags: [] }])))).toBe(false);
    expect(integrityHasContent(readR1Integrity(body([{ session_id: SESSION, health: wireHealth(), flags: [] }])))).toBe(true);
    expect(integrityHasContent(readR1Integrity(body([{ session_id: SESSION, health: null, flags: [wireFlag()] }])))).toBe(true);
  });
});

describe('the other readers (9.2, 9.3)', () => {
  it('reads a frame link: https only, with its life', () => {
    expect(readIntegrityFrame({ url: 'https://storage.example/f/1.jpg?sig=a', expires_in: 300 })).toEqual({
      url: 'https://storage.example/f/1.jpg?sig=a', expiresInSec: 300,
    });
    expect(readIntegrityFrame({ url: 'https://storage.example/f/1.jpg' }).expiresInSec).toBe(300);
    for (const bad of [null, {}, { url: 'http://storage.example/1.jpg' }, { url: 'javascript:alert(1)' }, { url: 'not a url' }, { url: 7 }]) {
      expect(() => readIntegrityFrame(bad)).toThrow('r1_integrity_frame_malformed');
    }
  });

  it('reads a saved decision, and refuses anything else', () => {
    const review = { decision: 'concern', note: 'Looked down at notes.', reviewer_label: 'You', at: START };
    expect(readIntegrityReviewSaved({ review })).toEqual(review);
    expect(() => readIntegrityReviewSaved({ review: { ...review, decision: 'fraud' } })).toThrow('r1_integrity_review_malformed');
    expect(() => readIntegrityReviewSaved({})).toThrow('r1_integrity_review_malformed');
    expect(readIntegrityReview({ ...review, note: 'x'.repeat(1200) })?.note).toHaveLength(1000);
    expect(readIntegrityReview({ ...review, reviewer_label: '' })).toBeNull();
    expect(readIntegrityReview({ ...review, at: 'yesterday' })).toBeNull();
  });
});

/**
 * `measured` exactly as the watcher sends it, per rule: the names are the table "What `measured` carries"
 * in app/r1-watch/README.md (contract ruling R25), and the values are the shapes its rules build
 * (r1_watch/rules.py and continuity.py): a start's figures, merged with an end's where the episode ended.
 * Never the client's own reading of them.
 */
const WATCHER: Readonly<Record<string, Record<string, number | string | boolean>>> = {
  face_absent: { absent_ratio: 0.96, frame_coverage: 0.9, window_s: 5, duration_s: 42, ended_by: 'face_back' },
  faces_multiple: { faces_max: 2, hits: 5, window: 6, duration_s: 14, ended_by: 'single_face' },
  still_face_in_view: { still_s: 75, presence: 0.92, height_ratio: 0.11, duration_s: 80, ended_by: 'face_gone' },
  head_turned_while_speaking: {
    speech_s: 24, visible_s: 22, turned_s: 16, turned_ratio: 0.727, yaw_delta_med_deg: 34.4, pitch_delta_med_deg: 0.4, excluded_s: 0, baseline: 'ready',
  },
  eyes_away_while_speaking: {
    speech_s: 30, measurable_s: 29, away_s: 18, away_ratio: 0.62, small_eye_samples: 4, blink_samples: 2, head_out_samples: 0, eye_px_med: 24, excluded_s: 0,
    baseline: 'ready',
  },
  speech_without_lip_movement: { voiced_s: 12.4, measured_s: 11, lip_moving_ratio: 0.12, excluded_s: 0 },
  voice_mismatch: {
    sim_med: 0.21, sim_min: 0.12, bad_windows: 8, windows: 10, engine: 'ecapa', enrol: 'done', enrol_windows: 22, enrol_sim_med: 0.71,
    enrol_sim_p10: 0.55, echo_ref: 'live', echo_dropped: 0, other_modality: 'differs', other_checks: 3, other_ok_ratio: 0,
  },
  face_mismatch: {
    sim_med: 0.18, sim_min: 0.1, bad_checks: 4, face_px_med: 142, gallery_n: 8, enrol: 'done', other_modality: 'matches', other_checks: 6,
    other_ok_ratio: 0.833,
  },
  identity_after_rejoin: {
    face_result: 'differ', voice_result: 'differ', face_checks: 3, voice_windows: 9, face_sim_max: 0.19, face_px_med: 130, voice_sim_med: 0.22,
    other_modality: 'differs',
  },
  candidate_unclear: { humans: 3, guests: 2, duration_s: 40 },
  // Made by the API from the join rows (lib/r1/meet/integrity/participant.ts), not the watcher.
  participant_joined: { is_host: false },
  other_participant_speech: { voiced_s: 6.2, window_s: 60 },
};

/** Every threshold of the rule at its code default (contracts §7): never a figure in a sentence. */
const THRESHOLDS: Readonly<Record<string, Record<string, number>>> = {
  face_absent: { absent_s: 5, min_frame_coverage: 0.7, absent_ratio: 0.9 },
  faces_multiple: { min_conf: 0.6, min_height_ratio: 0.06, hits: 5, window: 6 },
  still_face_in_view: { still_s: 60 },
  head_turned_while_speaking: { yaw_deg: 30, pitch_deg: 25, min_speech_s: 10, min_turned_s: 8, min_ratio: 0.6 },
  eyes_away_while_speaking: { h_offset: 0.15, v_offset: 0.12, min_away_s: 8, min_ratio: 0.5, max_head_deg: 20, min_eye_px: 20 },
  speech_without_lip_movement: { min_speech_s: 6, max_lip_ratio: 0.25, min_face_px: 90 },
  voice_mismatch: { sim: 0.3, bad: 8, window: 10, clear: 6 },
  face_mismatch: { sim: 0.3, bad: 4 },
  identity_after_rejoin: { face_wait_s: 30, voice_speech_s: 15 },
  candidate_unclear: {},
  participant_joined: {},
  other_participant_speech: { min_speech_s: 5, window_s: 60, quiet_s: 30 },
};

const sentenceOf = (rule: string, measured: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  integrityFlagSentence(flagOf({ rule_id: rule, measured, thresholds: THRESHOLDS[rule], ...over }));

describe('one sentence per rule', () => {
  it('has a name and a sentence for each of the twelve rules, none accusing', () => {
    expect(R1_INTEGRITY_RULE_IDS).toHaveLength(12);
    for (const rule of R1_INTEGRITY_RULE_IDS) {
      expect(integrityRuleName(rule)).not.toBe('Other observation');
      for (const measured of [{}, WATCHER[rule]]) {
        const sentence = sentenceOf(rule, measured);
        expect(sentence, rule).toMatch(/^[A-Z0-9].*\.$/);
        expect(sentence, rule).not.toMatch(ACCUSING);
        expect(sentence, rule).not.toMatch(/undefined|null|NaN/);
      }
    }
  });

  it('never prints a threshold as a measurement: with nothing measured, no rule says a figure of its own', () => {
    for (const rule of R1_INTEGRITY_RULE_IDS) {
      // An open flag with no measured figures, and thresholds made of odd numbers no sentence would round to.
      const odd = Object.fromEntries(Object.keys(THRESHOLDS[rule]).map((key, index) => [key, 0.37 + index * 11.13]));
      const sentence = integrityFlagSentence(flagOf({ rule_id: rule, measured: {}, thresholds: odd, ended_at: null }));
      expect(sentence, rule).not.toMatch(/\d/);
    }
  });

  it('reads every figure under the watcher’s own name, and none under a name it does not send', () => {
    // The names this client used to guess, before the watcher's table (R25): never read.
    const guessed = { bad: 8, window: 10, sim: 0.3 };
    expect(sentenceOf('voice_mismatch', guessed)).toBe('The voice on the candidate’s microphone measured as different from the voice at the start of the call.');
    expect(sentenceOf('face_mismatch', { bad: 4 })).toBe('The face on camera measured as different from the face at the start of the call.');
  });

  it('face_absent: how long, and what started it', () => {
    expect(sentenceOf('face_absent', WATCHER.face_absent)).toBe(
      'No face was seen on the camera for 42 s. When it began, there was no face in 96% of the frames that arrived over 5 s, ' +
        'and 90% of the expected frames arrived. It ended when a face was back in view.',
    );
    expect(sentenceOf('face_absent', { duration_s: 125, ended_by: 'camera_off' })).toBe(
      'No face was seen on the camera for 2 min 5 s. It ended when the camera was turned off.',
    );
    // Still open, nothing measured yet: no "at least" from the threshold.
    expect(sentenceOf('face_absent', {}, { ended_at: null })).toBe('No face was seen on the camera.');
    // No measured duration: its own start and end.
    expect(sentenceOf('face_absent', { ended_by: 'call_end' })).toBe('No face was seen on the camera for 42 s. It lasted until the call ended.');
  });

  it('faces_multiple', () => {
    expect(sentenceOf('faces_multiple', WATCHER.faces_multiple)).toBe(
      '2 faces were in view of the camera for 14 s. When it began, more than one face was seen in 5 of the last 6 frames checked. ' +
        'It ended when one face was in view again.',
    );
    expect(sentenceOf('faces_multiple', { faces_max: 3, duration_s: 9, ended_by: 'call_end' })).toBe(
      'Up to 3 faces were in view of the camera for 9 s. It lasted until the call ended.',
    );
    expect(sentenceOf('faces_multiple', {}, { ended_at: null })).toBe('More than one face was in view of the camera.');
  });

  it('still_face_in_view says it may be a picture', () => {
    expect(sentenceOf('still_face_in_view', WATCHER.still_face_in_view)).toBe(
      'A second face stayed in view without moving for 1 min 15 s (seen in 92% of the frames over that time). ' +
        'It may be a photo or a poster in the background. It ended when that face was no longer seen.',
    );
    expect(sentenceOf('still_face_in_view', {})).toBe('A second face stayed in view without moving. It may be a photo or a poster in the background.');
  });

  it('head_turned_while_speaking, with the typical turn against what it was measured from', () => {
    expect(sentenceOf('head_turned_while_speaking', WATCHER.head_turned_while_speaking)).toBe(
      'During an answer of 24 s, the head was turned away from the camera for 16 s (73% of the time the face was in view). ' +
        'Typical turn: 34° to the side, against the candidate’s own usual position.',
    );
    // Only a settled reference is "their own usual position".
    expect(sentenceOf('head_turned_while_speaking', { ...WATCHER.head_turned_while_speaking, baseline: 'provisional' })).toMatch(
      /Typical turn: 34° to the side, against an early reading of the candidate’s usual position that had not settled yet\.$/,
    );
    expect(sentenceOf('head_turned_while_speaking', { ...WATCHER.head_turned_while_speaking, baseline: 'none' })).toMatch(
      /Typical turn: 34° to the side, against facing the camera straight on, because the candidate’s usual position had not been measured yet\.$/,
    );
    const { baseline: _b, ...noBaseline } = WATCHER.head_turned_while_speaking;
    expect(sentenceOf('head_turned_while_speaking', noBaseline)).toMatch(/Typical turn: 34° to the side\.$/);
    for (const baseline of ['provisional', 'none', undefined]) {
      expect(sentenceOf('head_turned_while_speaking', { ...noBaseline, ...(baseline ? { baseline } : {}) })).not.toContain('own usual position');
    }
    expect(sentenceOf('head_turned_while_speaking', {})).toBe('During an answer, the head was turned away from the camera.');
  });

  it('eyes_away_while_speaking, against what it was measured from', () => {
    expect(sentenceOf('eyes_away_while_speaking', WATCHER.eyes_away_while_speaking)).toBe(
      'During an answer of 30 s, the eyes were away from their usual position for 18 s (62% of the time they could be measured). ' +
        'In some frames the eyes were too small to measure.',
    );
    expect(sentenceOf('eyes_away_while_speaking', { ...WATCHER.eyes_away_while_speaking, baseline: 'none', head_out_samples: 3, small_eye_samples: 0 })).toBe(
      'During an answer of 30 s, the eyes were away from the centre for 18 s (62% of the time they could be measured). ' +
        'Their usual position had not been measured yet. In some frames the head was turned too far to measure the eyes.',
    );
    expect(sentenceOf('eyes_away_while_speaking', { ...WATCHER.eyes_away_while_speaking, baseline: 'provisional' })).toContain(
      'away from an early reading of their usual position for 18 s (62% of the time they could be measured). That reading had not settled yet.',
    );
  });

  it('speech_without_lip_movement', () => {
    expect(sentenceOf('speech_without_lip_movement', WATCHER.speech_without_lip_movement)).toBe(
      'During 12 s of speech on the candidate’s microphone, the lips were seen moving for 12% of the time they could be measured (11 s could be measured).',
    );
  });

  it('voice_mismatch: what was measured, under the watcher’s names, and the limit only as a limit', () => {
    expect(sentenceOf('voice_mismatch', WATCHER.voice_mismatch)).toBe(
      'The voice on the candidate’s microphone measured as different from the voice at the start of the call. ' +
        'It differed in 8 of the last 10 three-second stretches of speech. ' +
        'Similarity to the start of the call: median 0.21, lowest 0.12. It counts as different below 0.3.',
    );
    // Ended when the voice matched again: the end's figures cover the whole episode.
    expect(
      sentenceOf('voice_mismatch', { ...WATCHER.voice_mismatch, duration_s: 50, sim_med: 0.26, sim_min: 0.12, windows: 31, ended_by: 'voice_matches' }),
    ).toBe(
      'The voice on the candidate’s microphone measured as different from the voice at the start of the call. ' +
        'It began when 8 three-second stretches of speech differed. ' +
        'Similarity to the start of the call: median 0.26, lowest 0.12, over 31 stretches. It counts as different below 0.3. ' +
        'It ended when the voice matched the start of the call again.',
    );
    // Closed at the call's end: the start's figures stand.
    expect(sentenceOf('voice_mismatch', { ...WATCHER.voice_mismatch, duration_s: 50, ended_by: 'call_end' })).toContain(
      'It differed in 8 of the last 10 three-second stretches of speech.',
    );
    // Nothing measured: the rule's own words, and no threshold in their place.
    expect(sentenceOf('voice_mismatch', {})).toBe('The voice on the candidate’s microphone measured as different from the voice at the start of the call.');
  });

  it('face_mismatch: the checks, the similarity and the size of the face', () => {
    expect(sentenceOf('face_mismatch', WATCHER.face_mismatch)).toBe(
      'The face on camera measured as different from the face at the start of the call. It began when 4 checks in a row differed. ' +
        'Similarity to the start of the call: median 0.18, lowest 0.1. It counts as different below 0.3. ' +
        'The face was about 142 pixels tall in those checks.',
    );
    expect(
      sentenceOf('face_mismatch', { ...WATCHER.face_mismatch, duration_s: 40, sim_med: 0.2, checks: 7, match_sim: 0.61, face_px_last: 150, ended_by: 'face_matches' }),
    ).toContain('median 0.2, lowest 0.1, over 7 checks. It counts as different below 0.3. The face was about 142 pixels tall in those checks. It ended when the face matched');
    expect(sentenceOf('face_mismatch', {})).toBe('The face on camera measured as different from the face at the start of the call.');
  });

  it('identity_after_rejoin: both results, with their figures', () => {
    expect(sentenceOf('identity_after_rejoin', WATCHER.identity_after_rejoin)).toBe(
      'After the candidate’s connection left the call and a participant joined again, the face measured as different from the start of the call ' +
        '(best similarity 0.19 over 3 checks), and the voice measured as different from the start of the call (median similarity 0.22 over 9 three-second stretches).',
    );
    expect(sentenceOf('identity_after_rejoin', { face_result: 'none', voice_result: 'differ', face_checks: 0, voice_windows: 9, voice_sim_med: 0.22 })).toBe(
      'After the candidate’s connection left the call and a participant joined again, the face could not be compared, and the voice measured as different ' +
        'from the start of the call (median similarity 0.22 over 9 three-second stretches).',
    );
    expect(sentenceOf('identity_after_rejoin', { face_result: 'match', voice_result: 'differ' })).toBe(
      'After the candidate’s connection left the call and a participant joined again, the face matched the start of the call, and the voice measured ' +
        'as different from the start of the call.',
    );
    expect(sentenceOf('identity_after_rejoin', {})).toBe(
      'After the candidate’s connection left the call and a participant joined again, the face or voice measured as different from the start of the call.',
    );
  });

  it('candidate_unclear counts people and guests', () => {
    expect(sentenceOf('candidate_unclear', WATCHER.candidate_unclear, { participant_role: 'provisional' })).toBe(
      'It was not clear which participant was the candidate: 3 people were in the call, 2 of them guests. The checks ran on every guest.',
    );
    expect(sentenceOf('candidate_unclear', {})).toBe('It was not clear which participant was the candidate. The checks ran on every guest.');
  });

  it('participant_joined, and a host is named as one', () => {
    expect(sentenceOf('participant_joined', WATCHER.participant_joined, { participant_role: 'other' })).toBe('Another person joined the call and stayed 42 s.');
    expect(sentenceOf('participant_joined', { is_host: true }, { participant_role: 'host', ended_at: null })).toBe('A meeting host joined the call.');
  });

  it('other_participant_speech: the window that started it, or the whole episode once it went quiet', () => {
    expect(sentenceOf('other_participant_speech', WATCHER.other_participant_speech, { ended_at: null })).toBe('Another participant spoke for 6 s within 1 min.');
    expect(sentenceOf('other_participant_speech', { voiced_s: 14, window_s: 60, duration_s: 95, ended_by: 'quiet' })).toBe(
      'Another participant spoke for 14 s over 1 min 35 s. It ended after a quiet stretch.',
    );
    expect(sentenceOf('other_participant_speech', { voiced_s: 6.2, window_s: 60, duration_s: 300, ended_by: 'call_end' })).toBe(
      'Another participant spoke for 6 s within 1 min. It lasted until the call ended.',
    );
    expect(sentenceOf('other_participant_speech', {}, { ended_at: null })).toBe('Another participant spoke.');
  });

  it('formats spans and shares', () => {
    expect(spanText(0.2)).toBe('under 1 s');
    expect(spanText(59.6)).toBe('1 min');
    expect(spanText(180)).toBe('3 min');
    expect(percentText(1.4)).toBe('100%');
    expect(percentText(-1)).toBe('0%');
  });
});

describe('fused same-person evidence (A7, R12)', () => {
  it('says both differ only when the other measure differed too', () => {
    expect(fusedSamePersonNote(flagOf({ rule_id: 'voice_mismatch', measured: WATCHER.voice_mismatch }))).toEqual({
      short: 'Voice and face both differ',
      sentence: 'The face also measured as different over the same stretch: voice and face both differ.',
    });
    expect(fusedSamePersonNote(flagOf({ rule_id: 'face_mismatch', measured: WATCHER.face_mismatch }))).toEqual({
      short: 'Only the face differs',
      sentence: 'The voice matched over the same stretch (in 83% of 6 checks): only the face differs, which is a weaker result.',
    });
    expect(fusedSamePersonNote(flagOf({ rule_id: 'face_mismatch', measured: { other_modality: 'unavailable', other_checks: 0, other_ok_ratio: 0 } }))?.sentence).toBe(
      'The voice gave no clear result over the same stretch, so only the face result is known.',
    );
  });

  it('fuses identity_after_rejoin from its own two results', () => {
    expect(fusedSamePersonNote(flagOf({ rule_id: 'identity_after_rejoin', measured: WATCHER.identity_after_rejoin }))?.short).toBe('Voice and face both differ');
    expect(
      fusedSamePersonNote(flagOf({ rule_id: 'identity_after_rejoin', measured: { face_result: 'match', voice_result: 'differ', other_modality: 'matches' } })),
    ).toEqual({ short: 'Only the voice differs', sentence: 'The face matched: only the voice differs, which is a weaker result.' });
    expect(
      fusedSamePersonNote(flagOf({ rule_id: 'identity_after_rejoin', measured: { face_result: 'none', voice_result: 'differ', other_modality: 'unavailable' } })),
    ).toEqual({ short: 'Face not compared', sentence: 'The face could not be compared, so only the voice result is known.' });
  });

  it('says nothing when there is nothing to fuse, or a value outside the contract', () => {
    expect(fusedSamePersonNote(flagOf({ rule_id: 'voice_mismatch', measured: {} }))).toBeNull();
    expect(fusedSamePersonNote(flagOf({ measured: { other_modality: 'differs' } }))).toBeNull();
    for (const other_modality of [true, false, 'unknown']) {
      expect(fusedSamePersonNote(flagOf({ rule_id: 'face_mismatch', measured: { other_modality } })), String(other_modality)).toBeNull();
    }
  });
});

describe('where it came from, and when it does not count', () => {
  it.each([
    ['live', 'none', 'Seen live.'],
    ['live', 'not_confirmed', 'Seen live. Not confirmed when checked again after the call.'],
    ['live', 'confirmed', 'Seen live and confirmed when checked again after the call.'],
    ['both', 'confirmed', 'Seen live and confirmed when checked again after the call.'],
    ['post_call', 'none', 'Found when checked again after the call.'],
    ['radio', 'none', 'Where this came from was not recorded.'],
  ])('origin %s / %s', (origin, status, text) => {
    expect(integrityOriginText({ origin, post_call_status: status })).toBe(text);
  });

  it('says why an excluded flag is not counted', () => {
    expect(integrityExclusionText({ excluded: true, phase: 'transition' })).toBe('Not counted: during the briefing.');
    expect(integrityExclusionText({ excluded: true, phase: 'roleplay' })).toBe('Not counted.');
    expect(integrityExclusionText({ excluded: false, phase: 'transition' })).toBeNull();
  });

  it('notes the scenario card beside a head or eye flag in the role-play only', () => {
    expect(integrityCardNote({ rule_id: 'eyes_away_while_speaking', phase: 'roleplay', excluded: false })).toMatch(/scenario card/);
    expect(integrityCardNote({ rule_id: 'face_absent', phase: 'roleplay', excluded: false })).toBeNull();
    expect(integrityCardNote({ rule_id: 'eyes_away_while_speaking', phase: 'icebreaker', excluded: false })).toBeNull();
  });
});

describe('what Lexy did', () => {
  const flag = flagOf();

  it('places her line on the recording', () => {
    expect(integrityMomentSec(flag, '2026-12-14T09:42:12.000Z')).toBe(730);
    expect(integrityMomentSec({ ...flag, offset_ms: null }, '2026-12-14T09:42:12.000Z')).toBeNull();
    expect(integrityInterventionLines(flag, intervention())).toEqual(['Lexy spoke at 12:10.']);
    expect(integrityInterventionLines({ ...flag, offset_ms: null }, intervention())).toEqual(['Lexy spoke.']);
  });

  it('says the neutral answer and what came after', () => {
    expect(integrityInterventionLines(flag, intervention({ neutral_answer_used: true, after_check: 'resolved' }))).toEqual([
      'Lexy spoke at 12:10.',
      'The candidate asked about it, and Lexy gave her routine answer once.',
      'Afterwards, it stopped.',
    ]);
    expect(integrityInterventionLines(flag, intervention({ after_check: 'persisted' }))[1]).toBe('Afterwards, it continued.');
  });

  it('for the routine check: the response, and whether the measures matched again', () => {
    const voice = flagOf({ rule_id: 'voice_mismatch' });
    expect(integrityInterventionLines(voice, intervention({ liveness_response: 'done', after_check: 'resolved' }))).toEqual([
      'Lexy spoke at 12:10.',
      'Routine check: the head turned and came back, and a voice answered, within 15 s.',
      'After the routine check, the measurements matched the start of the call.',
    ]);
    expect(integrityInterventionLines(voice, intervention({ liveness_response: 'not_done', after_check: 'persisted' })).slice(1)).toEqual([
      'Routine check: the head turn and answer were not seen within 15 s.',
      'After the routine check, the measurements still differed from the start of the call.',
    ]);
  });

  it.each([
    ['cleared_first', 'Lexy was about to speak, but it ended first, so she said nothing.'],
    ['no_clean_point', 'Lexy was going to speak, but no pause came in time, so she said nothing.'],
    ['cap', 'Lexy said nothing: she had already spoken as often as allowed in this interview.'],
    ['phase_blocked', 'Lexy said nothing: she does not speak about this at that point in the interview.'],
    ['paused', 'Lexy said nothing: the interview was paused.'],
    ['observe_only', 'Lexy would have spoken here, but the checks were only observing, so she said nothing.'],
    ['teleported', 'What Lexy did here was recorded in a form this page does not know.'],
  ])('outcome %s', (outcome, text) => {
    expect(integrityInterventionLines(flag, intervention({ outcome, spoken_at: null }))).toEqual([text]);
  });

  it('has the frozen lines, one shared by the four same-person rules, none for candidate_unclear', () => {
    expect(integrityLine('candidate_unclear')).toBeNull();
    expect(integrityLine('voice_mismatch')).toBe(integrityLine('speech_without_lip_movement'));
    expect(integrityLine('voice_mismatch')).toMatch(/^Before we go on, a quick routine check\./);
    expect(Object.keys(INTEGRITY_LINES)).toHaveLength(11);
    for (const line of Object.values(INTEGRITY_LINES)) expect(line).not.toMatch(ACCUSING);
  });
});

describe('coverage lines', () => {
  it('says the owner’s example', () => {
    expect(integrityHealthLines(health())).toEqual([
      'Watched live 23 of 24 min.',
      'Checked again after the call: 24 of 24 min.',
      'Stored 720p. Camera source mostly 540p. Screen share source 1080p.',
    ]);
  });

  it('reads correctly with the after-call check off, pending or failed', () => {
    expect(integrityHealthLines(health({ post_call: 'off' }))[1]).toBe(
      'Not checked again after the call: that check is off, so everything here is from the live watch.',
    );
    expect(integrityHealthLines(health({ post_call: 'pending' }))[1]).toBe('The check after the call is still running.');
    expect(integrityHealthLines(health({ post_call: 'failed' }))[1]).toBe('The check after the call could not be completed.');
    expect(integrityHealthLines(health({ post_call_video_s: 0, post_call_audio_s: 1300 }))[1]).toBe('Checked again after the call, audio only: 22 of 24 min.');
  });

  it('never rounds a part up to the whole', () => {
    expect(integrityHealthLines(health({ live_watched_s: 1430, post_call: null }))[0]).toBe('Watched live 23 of 24 min.');
    expect(integrityHealthLines(health({ call_s: 50, live_watched_s: 40, post_call: null }))[0]).toBe('Watched live 40 of 50 s.');
    expect(integrityHealthLines(health({ live_watched_s: 0, post_call: null }))[0]).toBe('Not watched live.');
  });

  it('adds a lost watch and a thin reference, and nothing for what it does not know', () => {
    const lines = integrityHealthLines(health({ status: 'lost', face_enrol: 'insufficient', voice_enrol: 'restarted', stored_height: null, cam_src_height_p50: null, share_src_height_p50: null }));
    expect(lines.slice(2)).toEqual([
      'The live watch lost its connection before the call ended.',
      'Too few clear face frames to compare the face across the call.',
      'The voice reference was taken again after a reconnect.',
    ]);
    expect(integrityHealthLines(health({ call_s: null, live_watched_s: null, post_call: 'odd', stored_height: null, cam_src_height_p50: null, share_src_height_p50: null }))).toEqual([]);
  });

  it('says when no report came', () => {
    expect(integrityHealthLines(null)).toEqual(['No coverage report was received for this attempt.']);
  });

  describe('the API could not wake the checks before the interview (health `prewake`)', () => {
    const NOT_READY = 'The live checks were not confirmed ready before the interview started, so its first part may not have been watched live.';
    /** Through the strict reader, from the API's own shape (`r1IntegrityHealthOf`, staff.ts). */
    const linesOf = (over: Record<string, unknown>) => {
      const read = readR1Integrity(body([{ session_id: SESSION, health: wireHealth(over), flags: [] }]));
      if (read.state !== 'ready') throw new Error(read.state);
      return integrityHealthLines(read.attempts[0].health);
    };

    it('says so once, right after how long the call was watched live', () => {
      expect(linesOf({ prewake: 'failed' })).toEqual([
        'Watched live 23 of 24 min.',
        NOT_READY,
        'Checked again after the call: 24 of 24 min.',
        'Stored 720p. Camera source mostly 540p. Screen share source 1080p.',
      ]);
      // With the after-call check off it still stands, before the line that says the check is off.
      expect(linesOf({ prewake: 'failed', post_call: 'off' }).slice(0, 3)).toEqual([
        'Watched live 23 of 24 min.',
        NOT_READY,
        'Not checked again after the call: that check is off, so everything here is from the live watch.',
      ]);
      // A watch that lost its connection keeps its own line too.
      expect(linesOf({ prewake: 'failed', status: 'lost' })).toEqual(expect.arrayContaining([NOT_READY, 'The live watch lost its connection before the call ended.']));
      expect(linesOf({ prewake: 'failed', live_watched_s: null })[0]).toBe(NOT_READY);
    });

    it.each([['ok'], ['none'], [null], [undefined], ['later'], ['FAILED'], [7], [{}]])('adds nothing for %s, exactly as before', (prewake) => {
      expect(linesOf({ prewake })).toEqual(linesOf({ prewake: 'ok' }));
      expect(linesOf({ prewake })).not.toContain(NOT_READY);
    });

    it('leaves the attempts whose live checks never ran or watched nothing as they were: their line already says more', () => {
      const read = readR1Integrity(body([{ session_id: SESSION, health: { ...NEVER_CONNECTED_HEALTH, prewake: 'failed', call_s: 1440, post_call: 'verified', post_call_video_s: 1440 }, flags: [] }]));
      if (read.state !== 'ready') throw new Error(read.state);
      expect(integrityHealthLines(read.attempts[0].health)).toEqual([
        'Not watched live: the live checks did not run.',
        'Checked again after the call: 24 of 24 min.',
      ]);
      expect(integrityChecksDidNotRun({ health: { ...read.attempts[0].health!, post_call: null }, flags: [] })).toBe(true);
      expect(linesOf({ prewake: 'failed', live_watched_s: 0 })).not.toContain(NOT_READY);
    });

    it('never follows a line that says the whole call was watched live: a failed wake can still be ready in time', () => {
      const whole = linesOf({ prewake: 'failed', call_s: 1440, live_watched_s: 1440 });
      expect(whole[0]).toBe('Watched live 24 of 24 min.');
      expect(whole).not.toContain(NOT_READY);
      expect(linesOf({ prewake: 'failed', call_s: 1440, live_watched_s: 1440 })).toEqual(linesOf({ prewake: 'ok', call_s: 1440, live_watched_s: 1440 }));
      // A count above the call (the API caps it, but never trust that) is a whole watch too.
      expect(linesOf({ prewake: 'failed', call_s: 1440, live_watched_s: 1500 })).not.toContain(NOT_READY);
      expect(linesOf({ prewake: 'failed', call_s: 50, live_watched_s: 50 })).not.toContain(NOT_READY);
    });

    it('still says it when the watch is one second short of the call, or the call length is unknown', () => {
      expect(linesOf({ prewake: 'failed', call_s: 1440, live_watched_s: 1439 }).slice(0, 2)).toEqual(['Watched live 23 of 24 min.', NOT_READY]);
      expect(linesOf({ prewake: 'failed', call_s: 50, live_watched_s: 49 }).slice(0, 2)).toEqual(['Watched live 49 of 50 s.', NOT_READY]);
      expect(linesOf({ prewake: 'failed', call_s: null, live_watched_s: 1440 })).toContain(NOT_READY);
    });

    it('is about the checks, never about the candidate, and has no jargon', () => {
      expect(NOT_READY).not.toMatch(ACCUSING);
      expect(NOT_READY).not.toMatch(/candidate|watcher|wake|socket|connect|machine|error|fail|_/i);
    });
  });
});

describe('checks that never ran (R32 `never_connected`)', () => {
  const attemptOf = (healthOver: Record<string, unknown>, flags: unknown[] = []) => {
    const read = readR1Integrity(body([{ session_id: SESSION, health: { ...NEVER_CONNECTED_HEALTH, ...healthOver }, flags }]));
    if (read.state !== 'ready') throw new Error(read.state);
    return read.attempts[0];
  };

  it('reads the word, and the attempt still has something to show: the tab is drawn for it', () => {
    const attempt = attemptOf({});
    expect(attempt.health?.status).toBe('never_connected');
    expect(integrityHasContent(readR1Integrity(body([{ session_id: SESSION, health: NEVER_CONNECTED_HEALTH, flags: [] }])))).toBe(true);
  });

  it.each([
    ['nothing else reported', {}],
    ['zeros where an API sends them', { call_s: 1440, live_watched_s: 0, post_call_video_s: 0 }],
    ['the check after the call off', { post_call: 'off' }],
    ['an unknown after-call word', { post_call: 'later' }],
  ])('did not run with %s and no flag', (_label, over) => {
    expect(integrityChecksDidNotRun(attemptOf(over))).toBe(true);
  });

  it('is an ordinary attempt when it has a flag, or a check after the call that ran or is running', () => {
    expect(integrityChecksDidNotRun(attemptOf({}, [wireFlag({ origin: 'post_call' })]))).toBe(false);
    expect(integrityChecksDidNotRun(attemptOf({ post_call: 'verified', post_call_video_s: 1440 }))).toBe(false);
    expect(integrityChecksDidNotRun(attemptOf({ post_call: 'pending' }))).toBe(false);
    // A check after the call that ran and failed is not "did not run": the reader is told it could not be completed.
    const failed = attemptOf({ post_call: 'failed' });
    expect(integrityChecksDidNotRun(failed)).toBe(false);
    expect(integrityHealthLines(failed.health)).toContain('The check after the call could not be completed.');
  });

  it('is never said of an attempt with real health, or with none', () => {
    for (const status of ['ended', 'lost', 'live', null]) {
      expect(integrityChecksDidNotRun({ health: health({ status, live_watched_s: 0 }), flags: [] })).toBe(false);
    }
    expect(integrityChecksDidNotRun({ health: null, flags: [] })).toBe(false);
  });

  it('says it once, plainly, about the checks and never about the candidate', () => {
    expect(INTEGRITY_NOT_RUN_TEXT).toBe('The integrity checks did not run for this attempt, so there is nothing to review here.');
    expect(INTEGRITY_NOT_RUN_TEXT).not.toMatch(ACCUSING);
    expect(INTEGRITY_NOT_RUN_TEXT).not.toMatch(/candidate|watcher|socket|connect|never_connected|error|fail/i);
  });

  it('tells a reader of an ordinary attempt that the live checks did not run, before what the after-call check found', () => {
    expect(integrityHealthLines(attemptOf({ call_s: 1440, live_watched_s: 0, post_call: 'verified', post_call_video_s: 1440 }).health)).toEqual([
      'Not watched live: the live checks did not run.',
      'Checked again after the call: 24 of 24 min.',
    ]);
    // Never "watched live" for an attempt whose live checks never connected, whatever count came with it.
    expect(integrityHealthLines(attemptOf({ call_s: 1440, live_watched_s: 1380, post_call: 'verified' }).health)[0]).toBe(
      'Not watched live: the live checks did not run.',
    );
  });
});

describe('the moment, and the decision', () => {
  it('plays from three seconds before, never before the start', () => {
    expect(integrityPlaySec({ offset_ms: 723_000 })).toBe(720);
    expect(integrityPlaySec({ offset_ms: 1_000 })).toBe(0);
    expect(integrityPlaySec({ offset_ms: null })).toBeNull();
    // Past the end of a 1500 s recording: its last seconds, never a seek past the end.
    expect(integrityPlaySec({ offset_ms: 1_600_000 }, 1500)).toBe(1497);
    expect(integrityPlaySec({ offset_ms: 723_000 }, 1500)).toBe(720);
    expect(integrityPlaySec({ offset_ms: 723_000 }, null)).toBe(720);
    expect(integrityClock(720, true)).toBe('≈12:00');
    expect(integrityClock(720, false)).toBe('12:00');
  });

  it('names reviewers as the notes do', () => {
    expect(integrityReviewerText('You')).toBe('you');
    expect(integrityReviewerText('Reviewer 1a2b')).toBe('Reviewer 1a2b');
  });

  it('says why a decision was not saved', () => {
    expect(integrityReviewErrorText({ status: 403 })).toMatch(/role cannot record/);
    expect(integrityReviewErrorText({ status: 404 })).toMatch(/no longer available/);
    expect(integrityReviewErrorText({ status: 400 })).toMatch(/1000 characters/);
    expect(integrityReviewErrorText({ status: 429 })).toBe('The decision could not be saved. Nothing was changed; try again.');
    // A server error or no answer may follow a save that was recorded: never "Nothing was changed".
    for (const failure of [new Error('x'), { status: 500 }, { status: 503 }]) {
      expect(integrityReviewErrorText(failure)).not.toMatch(/Nothing was changed/);
      expect(integrityReviewErrorText(failure)).toMatch(/could not be confirmed/);
    }
  });
});
