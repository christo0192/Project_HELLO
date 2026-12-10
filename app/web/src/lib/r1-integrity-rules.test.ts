/**
 * M044: the integrity rule settings (9.4). The reader takes good, partial and hostile answers; the draft
 * shows shares as percentages; the patch carries only the rules that changed, each whole; the bounds and
 * the confirmation rule are pinned.
 */
import { describe, expect, it } from 'vitest';
import { R1_INTEGRITY_RULE_IDS } from './r1-integrity';
import type { R1IntegrityRuleId } from './r1-integrity';
import {
  INTEGRITY_RULE_DESCRIPTIONS,
  INTEGRITY_THRESHOLD_FIELDS,
  draftFromRule,
  draftsFromRead,
  integrityBoundsText,
  integrityEngineText,
  integrityFieldFromApi,
  integrityFieldsOf,
  integrityHintText,
  integrityRuleSummary,
  integrityRulesPatch,
  readIntegrityRules,
  ruleCanSpeak,
  ruleDraftChanged,
  rulesTurningToSpeak,
  validateRuleDraft,
} from './r1-integrity-rules';
import type { IntegrityDrafts, IntegrityRuleDraft } from './r1-integrity-rules';
import { DEFAULT_RULES } from '../test/integrity-fixtures';

const ready = (over: Record<string, unknown> = {}) => {
  const read = readIntegrityRules({ ...DEFAULT_RULES, ...over });
  if (read.state !== 'ready') throw new Error(read.state);
  return read;
};

function okRule(read: ReturnType<typeof ready>, id: R1IntegrityRuleId) {
  const rule = read.rules[id];
  if (rule.state !== 'ok') throw new Error(rule.state);
  return rule;
}

describe('readIntegrityRules', () => {
  it('reads every rule of the code defaults', () => {
    const read = ready();
    for (const id of R1_INTEGRITY_RULE_IDS) expect(read.rules[id].state, id).toBe('ok');
    expect(okRule(read, 'face_absent').setting).toMatchObject({ action: 'record_and_speak', max_per_interview: 2, thresholds: { absent_s: 5 } });
  });

  it('reads an API without the settings as absent, and a non-object as malformed', () => {
    expect(readIntegrityRules(undefined)).toEqual({ state: 'absent' });
    for (const value of [null, 'x', [], 7]) expect(readIntegrityRules(value)).toEqual({ state: 'malformed' });
  });

  it('lists a rule the API did not send as missing, and ignores one it does not know', () => {
    const { face_mismatch: _dropped, ...rest } = DEFAULT_RULES;
    const read = readIntegrityRules({ ...rest, gaze_on_phone: DEFAULT_RULES.face_absent });
    expect(read.state === 'ready' && read.rules.face_mismatch).toEqual({ state: 'missing' });
    expect(read.state === 'ready' && Object.keys(read.rules)).toHaveLength(12);
  });

  it.each([
    ['enabled as text', { enabled: 'yes' }],
    ['an unknown action', { action: 'shout' }],
    ['an engine that is not a closed word', { engine: 'GPT 9' }],
    ['a negative limit', { cooldown_s: -1 }],
    ['a limit as text', { max_per_interview: '2' }],
    ['thresholds that are not an object', { thresholds: [5] }],
    ['a threshold that is not a number', { thresholds: { absent_s: '5' } }],
    ['calibrating as text', { calibrating: 'no' }],
    ['visible missing', { visible_to_reviewers: undefined }],
  ])('marks a rule with %s as unreadable, not the whole section', (_label, over) => {
    const read = ready({ face_absent: { ...DEFAULT_RULES.face_absent, ...over } });
    expect(read.rules.face_absent).toEqual({ state: 'unreadable' });
    expect(read.rules.faces_multiple.state).toBe('ok');
  });

  it('reads an absent calibrating as true, the default', () => {
    const { calibrating: _c, ...rule } = DEFAULT_RULES.still_face_in_view;
    expect(okRule(ready({ still_face_in_view: rule }), 'still_face_in_view').setting.calibrating).toBe(true);
  });
});

describe('the draft', () => {
  it('shows shares as percentages and keeps seconds and scores as they are', () => {
    const read = ready();
    const draft = draftFromRule('face_absent', okRule(read, 'face_absent').setting);
    expect(draft.values).toEqual({ speak_after_s: '0', max_per_interview: '2', cooldown_s: '180', 't.absent_s': '5', 't.absent_ratio': '90', 't.min_frame_coverage': '70' });
    expect(draftFromRule('voice_mismatch', okRule(read, 'voice_mismatch').setting).values['t.sim']).toBe('0.3');
    expect(draftFromRule('faces_multiple', okRule(read, 'faces_multiple').setting).values['t.min_height_ratio']).toBe('6');
  });

  it('has no speaking limits and no thresholds for candidate_unclear, and never lets it speak', () => {
    const read = ready({ candidate_unclear: { ...DEFAULT_RULES.candidate_unclear, action: 'record_and_speak' } });
    const draft = draftFromRule('candidate_unclear', okRule(read, 'candidate_unclear').setting);
    expect(draft.values).toEqual({});
    expect(draft.action).toBe('record');
    expect(ruleCanSpeak('candidate_unclear')).toBe(false);
    expect(R1_INTEGRITY_RULE_IDS.filter(ruleCanSpeak)).toHaveLength(11);
  });

  it('invents no field for a threshold the API did not send', () => {
    const read = ready({ face_absent: { ...DEFAULT_RULES.face_absent, thresholds: { absent_s: 5 } } });
    expect(Object.keys(draftFromRule('face_absent', okRule(read, 'face_absent').setting).values)).not.toContain('t.absent_ratio');
  });

  it('knows when a rule changed, without float noise', () => {
    const read = ready();
    const setting = okRule(read, 'face_absent').setting;
    const draft = draftFromRule('face_absent', setting);
    expect(ruleDraftChanged('face_absent', draft, setting)).toBe(false);
    expect(ruleDraftChanged('face_absent', { ...draft, values: { ...draft.values, 't.absent_ratio': '90.0' } }, setting)).toBe(false);
    expect(ruleDraftChanged('face_absent', { ...draft, values: { ...draft.values, 't.absent_ratio': '91' } }, setting)).toBe(true);
    expect(ruleDraftChanged('face_absent', { ...draft, values: { ...draft.values, 't.absent_s': 'abc' } }, setting)).toBe(true);
    expect(ruleDraftChanged('face_absent', { ...draft, calibrating: false }, setting)).toBe(true);
  });
});

describe('the bounds', () => {
  it('has a plain label, a unit and bounds for every threshold of section 7', () => {
    for (const id of R1_INTEGRITY_RULE_IDS) {
      const keys = INTEGRITY_THRESHOLD_FIELDS[id].map((spec) => spec.key.slice(2)).sort();
      expect(keys, id).toEqual(Object.keys(DEFAULT_RULES[id].thresholds as object).sort());
      for (const spec of integrityFieldsOf(id)) {
        expect(spec.label.length, `${id} ${spec.key}`).toBeGreaterThan(3);
        expect(spec.min, `${id} ${spec.key}`).toBeLessThanOrEqual(spec.defaultValue);
        expect(spec.max, `${id} ${spec.key}`).toBeGreaterThanOrEqual(spec.defaultValue);
      }
    }
  });

  it('writes bounds and defaults in words', () => {
    const [absent, ratio] = INTEGRITY_THRESHOLD_FIELDS.face_absent;
    expect(integrityHintText(absent)).toBe('1 to 600 seconds. Default 5 seconds.');
    expect(integrityHintText(ratio)).toBe('50% to 100% of the frames. Default 90% of the frames.');
    expect(integrityHintText(INTEGRITY_THRESHOLD_FIELDS.voice_mismatch[0])).toBe('A similarity score from 0 to 1. Default 0.3.');
    expect(integrityBoundsText(INTEGRITY_THRESHOLD_FIELDS.faces_multiple[2])).toBe('30% to 99%');
  });

  it('refuses out of range, text and fractions of a count, beside the field', () => {
    const read = ready();
    const base = draftFromRule('faces_multiple', okRule(read, 'faces_multiple').setting);
    const errors = validateRuleDraft('faces_multiple', {
      ...base,
      values: { ...base.values, 't.min_conf': '100', 't.hits': '2.5', max_per_interview: '9', cooldown_s: 'soon' },
    });
    expect(errors).toEqual({
      't.min_conf': 'Enter a number from 30% to 99%.',
      't.hits': 'Enter a whole number.',
      max_per_interview: 'Enter a number from 0 to 4 times per interview.',
      cooldown_s: 'Enter a number from 0 to 3600 seconds.',
    });
    expect(validateRuleDraft('faces_multiple', base)).toEqual({});
  });

  it('never lets a count be more than the window it is out of', () => {
    const read = ready();
    const base = draftFromRule('voice_mismatch', okRule(read, 'voice_mismatch').setting);
    expect(validateRuleDraft('voice_mismatch', { ...base, values: { ...base.values, 't.bad': '12', 't.window': '10' } })).toEqual({
      't.bad': 'Cannot be more than the number it is out of.',
    });
    expect(validateRuleDraft('voice_mismatch', { ...base, values: { ...base.values, 't.sim': '1.5' } })).toEqual({ 't.sim': 'Enter a score from 0 to 1.' });
  });

  it('refuses letting Lexy speak about a check with no line', () => {
    const read = ready();
    const draft: IntegrityRuleDraft = { ...draftFromRule('candidate_unclear', okRule(read, 'candidate_unclear').setting), action: 'record_and_speak' };
    expect(validateRuleDraft('candidate_unclear', draft).action).toMatch(/no line/);
  });
});

describe('the partial PUT', () => {
  it('sends nothing when nothing changed', () => {
    const read = ready();
    expect(integrityRulesPatch(draftsFromRead(read), read)).toEqual({});
  });

  it('sends only the changed rule, whole, with the edits over it and a share back as a fraction', () => {
    const read = ready({ face_absent: { ...DEFAULT_RULES.face_absent, future_knob: 'kept' } });
    const drafts = draftsFromRead(read) as Record<R1IntegrityRuleId, IntegrityRuleDraft>;
    const edited: IntegrityDrafts = {
      ...drafts,
      face_absent: { ...drafts.face_absent, calibrating: false, values: { ...drafts.face_absent.values, 't.absent_ratio': '85', 't.absent_s': '7' } },
    };
    expect(integrityRulesPatch(edited, read)).toEqual({
      face_absent: {
        enabled: true, engine: 'pb', action: 'record_and_speak', speak_after_s: 0, max_per_interview: 2, cooldown_s: 180,
        visible_to_reviewers: true, calibrating: false, future_knob: 'kept',
        thresholds: { absent_s: 7, min_frame_coverage: 0.7, absent_ratio: 0.85 },
      },
    });
  });

  it('sends an untouched value back exactly as it came', () => {
    const read = ready({ face_absent: { ...DEFAULT_RULES.face_absent, thresholds: { absent_s: 5, min_frame_coverage: 0.70004, absent_ratio: 0.9 } } });
    const drafts = draftsFromRead(read) as Record<R1IntegrityRuleId, IntegrityRuleDraft>;
    const patch = integrityRulesPatch({ ...drafts, face_absent: { ...drafts.face_absent, enabled: false } }, read);
    expect((patch.face_absent.thresholds as Record<string, number>).min_frame_coverage).toBe(0.70004);
    // And an untouched rule with such a value is not a change at all.
    expect(integrityRulesPatch(drafts, read)).toEqual({});
  });

  it('never sends an unreadable or missing rule', () => {
    const read = ready({ face_absent: 'broken' });
    expect(Object.keys(draftsFromRead(read))).not.toContain('face_absent');
    expect(integrityRulesPatch({ face_absent: { enabled: false, action: 'record', visible_to_reviewers: true, calibrating: true, values: {} } }, read)).toEqual({});
  });

  it('names the rules that would newly let Lexy speak, and only those', () => {
    const read = ready();
    const drafts = draftsFromRead(read) as Record<R1IntegrityRuleId, IntegrityRuleDraft>;
    const edited = {
      ...drafts,
      head_turned_while_speaking: { ...drafts.head_turned_while_speaking, action: 'record_and_speak' as const },
      // Already speaking: no confirmation needed.
      face_absent: { ...drafts.face_absent, values: { ...drafts.face_absent.values, cooldown_s: '240' } },
    };
    expect(rulesTurningToSpeak(edited, read)).toEqual(['head_turned_while_speaking']);
    expect(rulesTurningToSpeak(drafts, read)).toEqual([]);
  });
});

describe('words', () => {
  it('maps an API refusal to its field', () => {
    expect(integrityFieldFromApi('integrity_rules.face_absent.thresholds.absent_s')).toEqual({ ruleId: 'face_absent', key: 't.absent_s' });
    expect(integrityFieldFromApi('integrity_rules.faces_multiple.cooldown_s')).toEqual({ ruleId: 'faces_multiple', key: 'cooldown_s' });
    expect(integrityFieldFromApi('integrity_rules.faces_multiple.engine')).toEqual({ ruleId: 'faces_multiple', key: null });
    expect(integrityFieldFromApi('integrity_rules.voice_mismatch')).toEqual({ ruleId: 'voice_mismatch', key: null });
    expect(integrityFieldFromApi('integrity_rules.gaze.cooldown_s')).toBeNull();
    expect(integrityFieldFromApi('monthly_cap_minutes')).toBeNull();
    expect(integrityFieldFromApi(null)).toBeNull();
  });

  it('describes every rule, and every engine without its code', () => {
    for (const id of R1_INTEGRITY_RULE_IDS) expect(INTEGRITY_RULE_DESCRIPTIONS[id]).toMatch(/^[A-Z].*\.$/);
    expect(integrityEngineText('pb')).toBe('Purpose-built model');
    expect(integrityEngineText('vlm')).toBe('Vision AI');
    expect(integrityEngineText('quantum')).toBe('Another method');
  });

  it('summarises a rule for its row', () => {
    const read = ready();
    const drafts = draftsFromRead(read) as Record<R1IntegrityRuleId, IntegrityRuleDraft>;
    expect(integrityRuleSummary('face_absent', drafts.face_absent)).toBe('Record and let Lexy speak · Shown to reviewers · Calibrating');
    expect(integrityRuleSummary('eyes_away_while_speaking', drafts.eyes_away_while_speaking)).toBe('Record only · Hidden from reviewers · Calibrating');
    expect(integrityRuleSummary('face_absent', { ...drafts.face_absent, enabled: false })).toBe('Off');
  });
});
