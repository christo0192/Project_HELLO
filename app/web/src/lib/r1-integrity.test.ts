/**
 * M044: the integrity read and its words. The readers take good, partial and hostile answers; every
 * rule has its sentence, and no sentence says more than what was measured.
 */
import { describe, expect, it } from 'vitest';
import {
  INTEGRITY_LINES,
  R1_INTEGRITY_RULE_IDS,
  fusedSamePersonNote,
  integrityCardNote,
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
  percentText,
  readFlat,
  readIntegrityFrame,
  readIntegrityReview,
  readIntegrityReviewSaved,
  readR1Integrity,
  spanText,
} from './r1-integrity';
import type { IntegrityFlag, IntegrityHealth, IntegrityIntervention } from './r1-integrity';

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
  measured: { duration_s: 42, absent_ratio: 0.96, frame_coverage: 0.9, ended_by: 'face_back' },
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

  it('has content only with coverage or a flag (or an unreadable answer to say so)', () => {
    expect(integrityHasContent({ state: 'absent' })).toBe(false);
    expect(integrityHasContent({ state: 'malformed' })).toBe(true);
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

describe('one sentence per rule', () => {
  it('has a name and a sentence for each of the twelve rules, none accusing', () => {
    expect(R1_INTEGRITY_RULE_IDS).toHaveLength(12);
    for (const rule of R1_INTEGRITY_RULE_IDS) {
      expect(integrityRuleName(rule)).not.toBe('Other observation');
      for (const measured of [{}, { duration_s: 30, voiced_s: 12, speech_s: 20, turned_s: 12, away_s: 9, lip_moving_ratio: 0.1, humans: 3, guests: 2 }]) {
        const sentence = integrityFlagSentence(flagOf({ rule_id: rule, measured, thresholds: {} }));
        expect(sentence, rule).toMatch(/^[A-Z0-9].*\.$/);
        expect(sentence, rule).not.toMatch(ACCUSING);
        expect(sentence, rule).not.toMatch(/undefined|null|NaN/);
      }
    }
  });

  it('face_absent: how long, and how much', () => {
    expect(integrityFlagSentence(flagOf())).toBe('No face was seen on the camera for 42 s, with no face in 96% of the frames that arrived.');
    expect(integrityFlagSentence(flagOf({ measured: { duration_s: 125, ended_by: 'camera_off' } }))).toBe(
      'No face was seen on the camera for 2 min 5 s. It ended when the camera was turned off.',
    );
    expect(integrityFlagSentence(flagOf({ measured: {}, ended_at: null }))).toBe('No face was seen on the camera for at least 5 s.');
    // No measured duration: its start and end.
    expect(integrityFlagSentence(flagOf({ measured: { ended_by: 'call_end' } }))).toBe(
      'No face was seen on the camera for 42 s. It lasted until the call ended.',
    );
  });

  it('faces_multiple', () => {
    expect(integrityFlagSentence(flagOf({ rule_id: 'faces_multiple', measured: { faces_max: 2, duration_s: 14 } }))).toBe('2 faces were in view of the camera for 14 s.');
    expect(integrityFlagSentence(flagOf({ rule_id: 'faces_multiple', measured: {}, ended_at: null }))).toBe('More than one face was in view of the camera.');
  });

  it('still_face_in_view says it may be a picture', () => {
    expect(integrityFlagSentence(flagOf({ rule_id: 'still_face_in_view', measured: { still_s: 75 } }))).toBe(
      'A second face stayed in view without moving for 1 min 15 s. It may be a photo or a poster in the background.',
    );
  });

  it('head_turned_while_speaking, with the typical turn against their own usual position', () => {
    const flag = flagOf({
      rule_id: 'head_turned_while_speaking',
      measured: { speech_s: 24, visible_s: 22, turned_s: 16, turned_ratio: 0.73, yaw_delta_med_deg: -34.4, pitch_delta_med_deg: 0.4 },
    });
    expect(integrityFlagSentence(flag)).toBe(
      'During an answer of 24 s, the head was turned away from the camera for 16 s (73% of the time the face was in view). ' +
        'Typical turn: 34° to the side, against the candidate\'s own usual position.',
    );
    expect(integrityFlagSentence(flagOf({ rule_id: 'head_turned_while_speaking', measured: {}, thresholds: { min_turned_s: 8 } }))).toBe(
      'The head was turned away from the camera for much of an answer (at least 8 s).',
    );
  });

  it('eyes_away_while_speaking', () => {
    expect(
      integrityFlagSentence(flagOf({ rule_id: 'eyes_away_while_speaking', measured: { speech_s: 30, away_s: 18, away_ratio: 0.62, small_eye_samples: 4 } })),
    ).toBe(
      'During an answer of 30 s, with the head facing the camera, the eyes were away from their usual position for 18 s ' +
        '(62% of the time they could be measured). In some frames the eyes were too small to measure.',
    );
  });

  it('speech_without_lip_movement', () => {
    expect(integrityFlagSentence(flagOf({ rule_id: 'speech_without_lip_movement', measured: { voiced_s: 12.4, lip_moving_ratio: 0.12 } }))).toBe(
      'During 12 s of speech on the candidate’s microphone, the lips were seen moving for 12% of the time they could be measured.',
    );
  });

  it('the same-person rules say what measured as different, never who someone is', () => {
    expect(integrityFlagSentence(flagOf({ rule_id: 'voice_mismatch', measured: {}, thresholds: { sim: 0.3, bad: 8, window: 10, clear: 6 } }))).toBe(
      'The voice on the candidate’s microphone measured as different from the voice at the start of the call in 8 of 10 three-second stretches (similarity below 0.3).',
    );
    expect(integrityFlagSentence(flagOf({ rule_id: 'face_mismatch', measured: {}, thresholds: { sim: 0.3, bad: 4 } }))).toBe(
      'The face on camera measured as different from the face at the start of the call in 4 checks in a row (similarity below 0.3).',
    );
    expect(integrityFlagSentence(flagOf({ rule_id: 'identity_after_rejoin' }))).toBe(
      'After the candidate’s connection left the call and a participant joined again, the face or voice measured as different from the start of the call.',
    );
  });

  it('candidate_unclear counts people and guests', () => {
    expect(integrityFlagSentence(flagOf({ rule_id: 'candidate_unclear', participant_role: 'provisional', measured: { humans: 3, guests: 2 } }))).toBe(
      'It was not clear which participant was the candidate: 3 people were in the call, 2 of them guests. The checks ran on every guest.',
    );
    expect(integrityFlagSentence(flagOf({ rule_id: 'candidate_unclear', measured: {} }))).toBe(
      'It was not clear which participant was the candidate. The checks ran on every guest.',
    );
  });

  it('participant_joined, and a host is named as one', () => {
    expect(integrityFlagSentence(flagOf({ rule_id: 'participant_joined', participant_role: 'other', measured: {} }))).toBe('Another person joined the call and stayed 42 s.');
    expect(integrityFlagSentence(flagOf({ rule_id: 'participant_joined', participant_role: 'host', measured: {}, ended_at: null }))).toBe('A meeting host joined the call.');
  });

  it('other_participant_speech', () => {
    expect(integrityFlagSentence(flagOf({ rule_id: 'other_participant_speech', measured: { voiced_s: 12, window_s: 60 } }))).toBe(
      'Another participant spoke for 12 s within 1 min.',
    );
    expect(integrityFlagSentence(flagOf({ rule_id: 'other_participant_speech', measured: {}, thresholds: { min_speech_s: 5, window_s: 60 } }))).toBe(
      'Another participant spoke for at least 5 s within 1 min.',
    );
  });

  it('formats spans and shares', () => {
    expect(spanText(0.2)).toBe('under 1 s');
    expect(spanText(59.6)).toBe('1 min');
    expect(spanText(180)).toBe('3 min');
    expect(percentText(1.4)).toBe('100%');
    expect(percentText(-1)).toBe('0%');
  });
});

describe('fused same-person evidence (A7)', () => {
  it('says both differ only when the other measure differed too', () => {
    expect(fusedSamePersonNote(flagOf({ rule_id: 'voice_mismatch', measured: { other_modality: 'differs' } }))).toEqual({
      short: 'Voice and face both differ',
      sentence: 'The face also measured as different over the same stretch: voice and face both differ.',
    });
    expect(fusedSamePersonNote(flagOf({ rule_id: 'voice_mismatch', measured: { other_modality: 'matches' } }))?.short).toBe('Only the voice differs');
    expect(fusedSamePersonNote(flagOf({ rule_id: 'face_mismatch', measured: { other_modality: false } }))?.short).toBe('Only the face differs');
    expect(fusedSamePersonNote(flagOf({ rule_id: 'face_mismatch', measured: { other_modality: 'unknown' } }))?.sentence).toBe(
      'The voice could not be compared over the same stretch, so only the face result is known.',
    );
  });

  it('says nothing when there is nothing to fuse', () => {
    expect(fusedSamePersonNote(flagOf({ rule_id: 'voice_mismatch', measured: {} }))).toBeNull();
    expect(fusedSamePersonNote(flagOf({ measured: { other_modality: 'differs' } }))).toBeNull();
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
});

describe('the moment, and the decision', () => {
  it('plays from three seconds before, never before the start', () => {
    expect(integrityPlaySec({ offset_ms: 723_000 })).toBe(720);
    expect(integrityPlaySec({ offset_ms: 1_000 })).toBe(0);
    expect(integrityPlaySec({ offset_ms: null })).toBeNull();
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
    expect(integrityReviewErrorText(new Error('x'))).toBe('The decision could not be saved. Nothing was changed; try again.');
  });
});
