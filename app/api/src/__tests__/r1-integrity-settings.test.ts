/**
 * M044 S02: the integrity switches (integrity/switch.ts), the rule catalogue and its fall-backs
 * (integrity/rules.ts, design 6.1, contracts 7 and 9.4), and Lexy's frozen lines with their parity
 * against the voice worker's fixture app/voice-livekit/tests/fixtures/r1_meet_integrity_lines.json and
 * the contract text (integrity/lines.ts, contracts 5).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  r1IntegrityCaptureAllowed,
  r1IntegrityEffectiveMode,
  r1IntegrityPostcallSwitch,
  r1IntegritySwitch,
} from '../lib/r1/meet/integrity/switch.js';
import {
  R1_INTEGRITY_DEFAULT_RULES,
  R1_INTEGRITY_RULE_IDS,
  parseR1IntegrityRule,
  parseR1IntegrityRulesPatch,
  r1IntegrityRulesForWatcher,
  resolveR1IntegrityRules,
} from '../lib/r1/meet/integrity/rules.js';
import { R1_INTEGRITY_BACKSTOP_TEXTS, R1_INTEGRITY_LINES } from '../lib/r1/meet/integrity/lines.js';

describe('R1_MEET_INTEGRITY', () => {
  it('off unless set; staff / observe / on; anything else is off and invalid', () => {
    expect(r1IntegritySwitch({})).toEqual({ setting: 'off', invalid: false });
    expect(r1IntegritySwitch({ R1_MEET_INTEGRITY: '  ' })).toEqual({ setting: 'off', invalid: false });
    expect(r1IntegritySwitch({ R1_MEET_INTEGRITY: 'off' })).toEqual({ setting: 'off', invalid: false });
    expect(r1IntegritySwitch({ R1_MEET_INTEGRITY: ' Staff ' })).toEqual({ setting: 'staff', invalid: false });
    expect(r1IntegritySwitch({ R1_MEET_INTEGRITY: 'OBSERVE' })).toEqual({ setting: 'observe', invalid: false });
    expect(r1IntegritySwitch({ R1_MEET_INTEGRITY: 'on' })).toEqual({ setting: 'on', invalid: false });
    for (const bad of ['1', 'true', 'yes', 'speak', 'on,staff']) {
      expect(r1IntegritySwitch({ R1_MEET_INTEGRITY: bad })).toEqual({ setting: 'off', invalid: true });
    }
  });

  it('the effective mode of a booking (contracts 2)', () => {
    expect(r1IntegrityEffectiveMode('off', true)).toBe('off');
    expect(r1IntegrityEffectiveMode('staff', true)).toBe('on');
    expect(r1IntegrityEffectiveMode('staff', false)).toBe('off');
    expect(r1IntegrityEffectiveMode('observe', false)).toBe('observe');
    expect(r1IntegrityEffectiveMode('on', false)).toBe('on');
    expect(r1IntegrityCaptureAllowed('on', true)).toBe(true);
    expect(r1IntegrityCaptureAllowed('on', false)).toBe(false);
    expect(r1IntegrityCaptureAllowed('off', true)).toBe(false);
  });

  it('R1_MEET_INTEGRITY_POSTCALL: on by default, off, anything else off and invalid', () => {
    expect(r1IntegrityPostcallSwitch({})).toEqual({ on: true, invalid: false });
    expect(r1IntegrityPostcallSwitch({ R1_MEET_INTEGRITY_POSTCALL: 'ON' })).toEqual({ on: true, invalid: false });
    expect(r1IntegrityPostcallSwitch({ R1_MEET_INTEGRITY_POSTCALL: 'off' })).toEqual({ on: false, invalid: false });
    expect(r1IntegrityPostcallSwitch({ R1_MEET_INTEGRITY_POSTCALL: 'later' })).toEqual({ on: false, invalid: true });
  });
});

describe('the rule catalogue (contracts 7)', () => {
  it('has the closed list of twelve rules, every default valid and calibrating', () => {
    expect(Object.keys(R1_INTEGRITY_DEFAULT_RULES)).toEqual([...R1_INTEGRITY_RULE_IDS]);
    for (const id of R1_INTEGRITY_RULE_IDS) {
      expect(parseR1IntegrityRule(id, R1_INTEGRITY_DEFAULT_RULES[id]), id).toEqual(R1_INTEGRITY_DEFAULT_RULES[id]);
      expect(R1_INTEGRITY_DEFAULT_RULES[id].calibrating).toBe(true);
    }
    expect(Object.isFrozen(R1_INTEGRITY_DEFAULT_RULES.face_absent.thresholds)).toBe(true);
  });

  it('matches the contract table row by row', () => {
    const row = (id: keyof typeof R1_INTEGRITY_DEFAULT_RULES) => {
      const r = R1_INTEGRITY_DEFAULT_RULES[id];
      return [r.enabled, r.engine, r.action, r.speak_after_s, r.max_per_interview, r.cooldown_s, r.visible_to_reviewers, r.thresholds];
    };
    expect(row('face_absent')).toEqual([true, 'pb', 'record_and_speak', 0, 2, 180, true, { absent_s: 5, min_frame_coverage: 0.7, absent_ratio: 0.9 }]);
    expect(row('faces_multiple')).toEqual([true, 'pb', 'record_and_speak', 0, 2, 180, true, { min_conf: 0.6, min_height_ratio: 0.06, hits: 5, window: 6 }]);
    expect(row('still_face_in_view')).toEqual([true, 'pb', 'record', 0, 1, 600, true, { still_s: 60 }]);
    expect(row('head_turned_while_speaking')).toEqual([true, 'pb', 'record', 0, 2, 300, true, { yaw_deg: 30, pitch_deg: 25, min_speech_s: 10, min_turned_s: 8, min_ratio: 0.6 }]);
    expect(row('eyes_away_while_speaking')).toEqual([true, 'pb', 'record', 0, 2, 300, false, { h_offset: 0.15, v_offset: 0.12, min_away_s: 8, min_ratio: 0.5, max_head_deg: 20, min_eye_px: 20 }]);
    expect(row('speech_without_lip_movement')).toEqual([true, 'pb', 'record', 0, 1, 600, false, { min_speech_s: 6, max_lip_ratio: 0.25, min_face_px: 90 }]);
    expect(row('voice_mismatch')).toEqual([true, 'pb', 'record', 0, 1, 600, true, { sim: 0.3, bad: 8, window: 10, clear: 6 }]);
    expect(row('face_mismatch')).toEqual([true, 'pb', 'record', 0, 1, 600, true, { sim: 0.3, bad: 4 }]);
    expect(row('identity_after_rejoin')).toEqual([true, 'pb', 'record', 0, 1, 600, true, { face_wait_s: 30, voice_speech_s: 15 }]);
    expect(row('candidate_unclear')).toEqual([true, 'events', 'record', 0, 0, 0, true, {}]);
    expect(row('participant_joined')).toEqual([true, 'events', 'record', 0, 1, 600, true, {}]);
    expect(row('other_participant_speech')).toEqual([true, 'pb', 'record', 0, 1, 600, true, { min_speech_s: 5, window_s: 60, quiet_s: 30 }]);
  });

  it('the watcher gets every rule without the review-only calibrating flag', () => {
    const forWatcher = r1IntegrityRulesForWatcher(R1_INTEGRITY_DEFAULT_RULES);
    expect(Object.keys(forWatcher)).toEqual([...R1_INTEGRITY_RULE_IDS]);
    expect(forWatcher.face_absent).not.toHaveProperty('calibrating');
    expect(forWatcher.face_absent).toHaveProperty('visible_to_reviewers', true);
  });
});

describe('stored settings fall back per design 6.1', () => {
  const valid = { ...R1_INTEGRITY_DEFAULT_RULES.face_absent, enabled: false, thresholds: { absent_s: 8, min_frame_coverage: 0.8, absent_ratio: 0.9 } };

  it('null is the code defaults, not invalid', () => {
    expect(resolveR1IntegrityRules(null)).toEqual({ rules: R1_INTEGRITY_DEFAULT_RULES, invalid: 'none' });
  });

  it('a stored rule replaces its default; the others keep theirs', () => {
    const resolved = resolveR1IntegrityRules({ face_absent: valid });
    expect(resolved.invalid).toBe('none');
    expect(resolved.rules.face_absent).toEqual(valid);
    expect(resolved.rules.faces_multiple).toEqual(R1_INTEGRITY_DEFAULT_RULES.faces_multiple);
  });

  it('one rule unreadable: that rule only uses its default (never all off, never all speak)', () => {
    const resolved = resolveR1IntegrityRules({ face_absent: valid, faces_multiple: { enabled: 'yes' } });
    expect(resolved.invalid).toBe('rules');
    expect(resolved.rules.face_absent).toEqual(valid);
    expect(resolved.rules.faces_multiple).toEqual(R1_INTEGRITY_DEFAULT_RULES.faces_multiple);
  });

  it('the whole document unreadable (not an object, an unknown rule id): every rule its default', () => {
    for (const bad of [[], 'x', 1, { face_absent: valid, made_up_rule: valid }]) {
      expect(resolveR1IntegrityRules(bad)).toEqual({ rules: R1_INTEGRITY_DEFAULT_RULES, invalid: 'document' });
    }
  });
});

describe('the admin patch (contracts 9.4)', () => {
  const rule = R1_INTEGRITY_DEFAULT_RULES.faces_multiple;

  it('accepts a partial object of complete rules', () => {
    const parsed = parseR1IntegrityRulesPatch({ faces_multiple: { ...rule, calibrating: false } });
    expect(parsed).toEqual({ ok: true, patch: { faces_multiple: { ...rule, calibrating: false } } });
  });

  it('refuses an unknown rule id, a missing or unknown field, and values out of range, naming the path (ruling R11)', () => {
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [{}, 'integrity_rules'],
      [[], 'integrity_rules'],
      [null, 'integrity_rules'],
      [{ made_up: rule }, 'integrity_rules.made_up'],
      // An id that is not a short snake case word is never echoed.
      [{ 'Made Up!': rule }, 'integrity_rules'],
      [{ ['x'.repeat(60)]: rule }, 'integrity_rules'],
      [{ faces_multiple: 'on' }, 'integrity_rules.faces_multiple'],
      [{ faces_multiple: { ...rule, extra: 1 } }, 'integrity_rules.faces_multiple.extra'],
      [{ faces_multiple: { ...rule, calibrating: undefined } }, 'integrity_rules.faces_multiple.calibrating'],
      [{ faces_multiple: { ...rule, max_per_interview: 11 } }, 'integrity_rules.faces_multiple.max_per_interview'],
      [{ faces_multiple: { ...rule, cooldown_s: -1 } }, 'integrity_rules.faces_multiple.cooldown_s'],
      [{ faces_multiple: { ...rule, speak_after_s: 1.5 } }, 'integrity_rules.faces_multiple.speak_after_s'],
      [{ faces_multiple: { ...rule, enabled: 'yes' } }, 'integrity_rules.faces_multiple.enabled'],
      [{ faces_multiple: { ...rule, thresholds: { ...rule.thresholds, min_conf: 1.2 } } }, 'integrity_rules.faces_multiple.thresholds.min_conf'],
      [{ faces_multiple: { ...rule, thresholds: { ...rule.thresholds, hits: 7, window: 6 } } }, 'integrity_rules.faces_multiple.thresholds.hits'],
      [{ faces_multiple: { ...rule, thresholds: { min_conf: 0.6 } } }, 'integrity_rules.faces_multiple.thresholds.min_height_ratio'],
      [{ faces_multiple: { ...rule, thresholds: { ...rule.thresholds, bogus: 1 } } }, 'integrity_rules.faces_multiple.thresholds.bogus'],
      [{ faces_multiple: { ...rule, thresholds: { ...rule.thresholds, 'Bad Key': 1 } } }, 'integrity_rules.faces_multiple.thresholds'],
      [{ faces_multiple: { ...rule, engine: 'events' } }, 'integrity_rules.faces_multiple.engine'],
      [{ candidate_unclear: { ...R1_INTEGRITY_DEFAULT_RULES.candidate_unclear, action: 'record_and_speak' } }, 'integrity_rules.candidate_unclear.action'],
      [{ participant_joined: { ...R1_INTEGRITY_DEFAULT_RULES.participant_joined, engine: 'pb' } }, 'integrity_rules.participant_joined.engine'],
      // The first rule at fault decides, in the order sent.
      [{ face_absent: R1_INTEGRITY_DEFAULT_RULES.face_absent, faces_multiple: { ...rule, cooldown_s: 4000 } }, 'integrity_rules.faces_multiple.cooldown_s'],
    ];
    for (const [value, field] of cases) expect(parseR1IntegrityRulesPatch(value), JSON.stringify(value)).toEqual({ ok: false, field });
  });
});

describe("Lexy's lines (contracts 5)", () => {
  /** The contract text, verbatim (contracts.md section 5). */
  const CONTRACT: Record<string, string> = {
    face_absent: 'I notice I can no longer see you on camera. Please make sure your face is in view, and let us carry on.',
    faces_multiple: 'I notice there is someone else in view of your camera. Please make sure you take this interview on your own, and let us carry on.',
    still_face_in_view: 'I can see a face in the background of your camera. If someone is there with you, please make sure you take this interview on your own, and let us carry on.',
    head_turned_while_speaking: 'Just a small request: please try to face your camera while you answer, so I can follow you clearly. Let us carry on.',
    eyes_away_while_speaking: 'Just a small request: please keep your attention on this call while you answer, so I can follow you clearly. Let us carry on.',
    participant_joined: 'I notice someone else has joined this call. Please make sure you take this interview on your own, and let us carry on.',
    other_participant_speech: 'I can hear another voice on the call. Please make sure you take this interview on your own, and let us carry on.',
    voice_mismatch: 'Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.',
    face_mismatch: 'Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.',
    identity_after_rejoin: 'Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.',
    speech_without_lip_movement: 'Before we go on, a quick routine check. Please look at your camera, turn your head slowly to one side and back, and tell me your full name.',
    neutral_answer: 'It is just a routine part of the interview, nothing to worry about. Let us carry on.',
    thanks: 'Thank you.',
  };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fixture = path.resolve(here, '../../../voice-livekit/tests/fixtures/r1_meet_integrity_lines.json');

  it('equal the contract text, key for key; candidate_unclear has none', () => {
    expect(R1_INTEGRITY_LINES).toEqual(CONTRACT);
    expect(R1_INTEGRITY_LINES).not.toHaveProperty('candidate_unclear');
    expect(Object.isFrozen(R1_INTEGRITY_LINES)).toBe(true);
  });

  it("equal the voice worker's parity fixture, key for key (binds the two sides)", () => {
    expect(existsSync(fixture), 'app/voice-livekit/tests/fixtures/r1_meet_integrity_lines.json').toBe(true);
    const raw = JSON.parse(readFileSync(fixture, 'utf8')) as { lines?: unknown };
    expect(raw.lines).toEqual(R1_INTEGRITY_LINES);
    expect(raw.lines).toEqual(CONTRACT);
  });

  it('the scoring backstop covers every rule line and the neutral answer, never "Thank you."', () => {
    expect(R1_INTEGRITY_BACKSTOP_TEXTS).not.toContain('Thank you.');
    expect(new Set(R1_INTEGRITY_BACKSTOP_TEXTS)).toEqual(new Set(Object.entries(CONTRACT).filter(([k]) => k !== 'thanks').map(([, v]) => v)));
  });
});
