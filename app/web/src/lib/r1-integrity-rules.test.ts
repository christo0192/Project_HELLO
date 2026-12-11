/**
 * M044: the integrity rule settings (9.4). The reader takes good, partial and hostile answers; the draft
 * shows shares as percentages; the patch carries only the rules that changed, each whole; the bounds and
 * the confirmation rule are pinned.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { R1_INTEGRITY_RULE_IDS } from './r1-integrity';
import type { R1IntegrityRuleId } from './r1-integrity';
import {
  INTEGRITY_MODE_TEXT,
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
  integritySectionShown,
  integritySpeakFields,
  readIntegrityMode,
  readIntegrityRules,
  ruleCanSpeak,
  ruleDraftChanged,
  rulesTurningToSpeak,
  validateRuleDraft,
} from './r1-integrity-rules';
import type { IntegrityDrafts, IntegrityRuleDraft } from './r1-integrity-rules';
import { DEFAULT_RULES } from '../test/integrity-fixtures';
import { API_RULE_BOUNDS, API_RULES_FILE, API_THRESHOLD_BOUNDS } from '../test/integrity-api-bounds';
import type { ApiBound } from '../test/integrity-api-bounds';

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

  it('moves a percentage’s decimal point exactly, both ways', () => {
    const read = ready({ face_absent: { ...DEFAULT_RULES.face_absent, thresholds: { absent_s: 5, min_frame_coverage: 0.1234567, absent_ratio: 0.0007 } } });
    const drafts = draftsFromRead(read) as Record<R1IntegrityRuleId, IntegrityRuleDraft>;
    // Shown exactly as stored, never rounded to two places.
    expect(drafts.face_absent.values['t.min_frame_coverage']).toBe('12.34567');
    expect(drafts.face_absent.values['t.absent_ratio']).toBe('0.07');
    // Typed values are stored with the point moved, not divided: 0.07 / 100 is 0.0007000000000000001.
    const typed = (values: Record<string, string>) =>
      integrityRulesPatch({ ...drafts, face_absent: { ...drafts.face_absent, values: { ...drafts.face_absent.values, ...values } } }, read).face_absent
        ?.thresholds as Record<string, number>;
    expect(typed({ 't.absent_ratio': '0.14' }).absent_ratio).toBe(0.0014);
    expect(typed({ 't.absent_ratio': '8.5', 't.min_frame_coverage': '12.345678' })).toEqual({ absent_s: 5, absent_ratio: 0.085, min_frame_coverage: 0.12345678 });
    expect(typed({ 't.absent_ratio': '100' }).absent_ratio).toBe(1);
    expect(typed({ 't.absent_ratio': '0' }).absent_ratio).toBe(0);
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
    expect(integrityHintText(ratio)).toBe('0% to 100% of the frames. Default 90% of the frames.');
    expect(integrityHintText(INTEGRITY_THRESHOLD_FIELDS.voice_mismatch[0])).toBe('A similarity score from 0 to 1. Default 0.3.');
    expect(integrityBoundsText(INTEGRITY_THRESHOLD_FIELDS.faces_multiple[2])).toBe('0% to 100%');
    expect(integrityHintText(integritySpeakFields('face_absent')[1])).toBe('0 to 10 times per interview. Default 2 times per interview.');
  });

  it('refuses out of range, text and fractions of a count, beside the field', () => {
    const read = ready();
    const base = draftFromRule('faces_multiple', okRule(read, 'faces_multiple').setting);
    const errors = validateRuleDraft('faces_multiple', {
      ...base,
      values: { ...base.values, 't.min_conf': '100.5', 't.hits': '2.5', max_per_interview: '11', cooldown_s: 'soon', speak_after_s: '1.5' },
    });
    expect(errors).toEqual({
      't.min_conf': 'Enter a number from 0% to 100%.',
      't.hits': 'Enter a whole number.',
      max_per_interview: 'Enter a number from 0 to 10 times per interview.',
      cooldown_s: 'Enter a number from 0 to 3600 seconds.',
      speak_after_s: 'Enter a whole number.',
    });
    expect(validateRuleDraft('faces_multiple', base)).toEqual({});
  });

  it('checks only what the admin changed: a stored value never blocks another change (S2)', () => {
    // Values stored before the bounds were what they are now: out of today's bounds, and left alone.
    const read = ready({
      face_absent: { ...DEFAULT_RULES.face_absent, max_per_interview: 12, thresholds: { absent_s: 2.5, min_frame_coverage: 0.7, absent_ratio: 0.9 } },
      faces_multiple: { ...DEFAULT_RULES.faces_multiple, thresholds: { min_conf: 0.6, min_height_ratio: 0.06, hits: 7, window: 6 } },
    });
    const face = okRule(read, 'face_absent').setting;
    const base = draftFromRule('face_absent', face);
    expect(validateRuleDraft('face_absent', { ...base, values: { ...base.values, cooldown_s: '240' } }, face)).toEqual({});
    expect(validateRuleDraft('face_absent', { ...base, enabled: false }, face)).toEqual({});
    // Typed again as it was: still not a change. Changed: checked.
    expect(validateRuleDraft('face_absent', { ...base, values: { ...base.values, 't.absent_s': '2.50' } }, face)).toEqual({});
    expect(validateRuleDraft('face_absent', { ...base, values: { ...base.values, 't.absent_s': '3.5' } }, face)).toEqual({ 't.absent_s': 'Enter a whole number.' });
    expect(validateRuleDraft('face_absent', { ...base, values: { ...base.values, max_per_interview: '11' } }, face)).toEqual({
      max_per_interview: 'Enter a number from 0 to 10 times per interview.',
    });
    // A stored pair out of order is left alone until one of the two is changed.
    const multi = okRule(read, 'faces_multiple').setting;
    const pair = draftFromRule('faces_multiple', multi);
    expect(validateRuleDraft('faces_multiple', { ...pair, values: { ...pair.values, 't.min_conf': '70' } }, multi)).toEqual({});
    expect(validateRuleDraft('faces_multiple', { ...pair, values: { ...pair.values, 't.window': '5' } }, multi)).toEqual({
      't.hits': 'Cannot be more than the number it is out of.',
    });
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

  it('names a rule that speaks after the save and did not before, however it gets there (S3)', () => {
    const read = ready({
      // Set to speak but off, and set to speak with a cap of 0: neither speaks today.
      face_absent: { ...DEFAULT_RULES.face_absent, enabled: false },
      faces_multiple: { ...DEFAULT_RULES.faces_multiple, max_per_interview: 0 },
    });
    const drafts = draftsFromRead(read) as Record<R1IntegrityRuleId, IntegrityRuleDraft>;
    const on = { ...drafts.face_absent, enabled: true };
    const raised = { ...drafts.faces_multiple, values: { ...drafts.faces_multiple.values, max_per_interview: '1' } };
    expect(rulesTurningToSpeak({ ...drafts, face_absent: on }, read)).toEqual(['face_absent']);
    expect(rulesTurningToSpeak({ ...drafts, faces_multiple: raised }, read)).toEqual(['faces_multiple']);
    // A cap that cannot be read counts as speaking: the confirmation is never skipped by a typo.
    expect(rulesTurningToSpeak({ ...drafts, faces_multiple: { ...raised, values: { ...raised.values, max_per_interview: 'x' } } }, read)).toEqual(['faces_multiple']);
    // Switched on to speak with a cap of 0, or set to speak while off: still silent, so no confirmation.
    const silent = {
      ...drafts,
      face_absent: { ...on, values: { ...on.values, max_per_interview: '0' } },
      head_turned_while_speaking: { ...drafts.head_turned_while_speaking, enabled: false, action: 'record_and_speak' as const },
    };
    expect(rulesTurningToSpeak(silent, read)).toEqual([]);
    // Already speaking and turned down: nothing new.
    const speaking = ready();
    const quiet = draftsFromRead(speaking) as Record<R1IntegrityRuleId, IntegrityRuleDraft>;
    expect(rulesTurningToSpeak({ ...quiet, face_absent: { ...quiet.face_absent, values: { ...quiet.face_absent.values, max_per_interview: '1' } } }, speaking)).toEqual([]);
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

/* ── R26: the integrity system switch, as the settings read reports it ─ */

describe('the integrity system switch (R26)', () => {
  it('reads the four words of `runtime.integrity_mode`, and nothing else', () => {
    expect(readIntegrityMode({ enabled: true, status: 'enabled', integrity_mode: 'off' })).toBe('off');
    expect(readIntegrityMode({ integrity_mode: 'staff' })).toBe('staff');
    expect(readIntegrityMode({ integrity_mode: 'observe' })).toBe('observe');
    expect(readIntegrityMode({ integrity_mode: 'on' })).toBe('on');
    // An older API, a null, an unknown word, another type, or no runtime at all: not known (read as off).
    for (const runtime of [
      { enabled: true, status: 'enabled' },
      { integrity_mode: null },
      { integrity_mode: 'maybe' },
      { integrity_mode: 'ON' },
      { integrity_mode: ' on' },
      { integrity_mode: 'toString' },
      { integrity_mode: true },
      { integrity_mode: 1 },
      { integrity_mode: ['on'] },
      { integrity_mode: { mode: 'on' } },
      null,
      undefined,
      'on',
      ['on'],
    ]) {
      expect(readIntegrityMode(runtime)).toBeNull();
    }
  });

  it('draws the section when the switch is not off, or when the address asks for it', () => {
    expect(integritySectionShown('staff', false)).toBe(true);
    expect(integritySectionShown('observe', false)).toBe(true);
    expect(integritySectionShown('on', false)).toBe(true);
    expect(integritySectionShown('off', false)).toBe(false);
    expect(integritySectionShown(null, false)).toBe(false);
    for (const mode of ['off', 'staff', 'observe', 'on', null] as const) expect(integritySectionShown(mode, true)).toBe(true);
  });

  it('says which way the switch is set in one plain sentence, with no code and no word of guilt', () => {
    expect(INTEGRITY_MODE_TEXT).toEqual({
      off: 'The integrity system switch is off: none of these checks run.',
      staff: 'The integrity system switch is set to staff trials only: only Meet bookings marked as a staff trial are checked.',
      observe: 'The integrity system switch is set to observe: every Meet interview is checked, and Lexy says nothing about it.',
      on: 'The integrity system switch is on: every Meet interview is checked, and Lexy may speak where a check allows it.',
    });
    for (const text of Object.values(INTEGRITY_MODE_TEXT)) {
      expect(text).not.toMatch(/R1_MEET_INTEGRITY|integrity_mode|watcher|cheat|suspic|fraud/i);
    }
  });
});

/* ── S2: the web's bounds are the API's, field by field ─────────────── */

/** Reads the API's bounds out of its source text: the named bounds, `THRESHOLD_BOUNDS` and the speaking limits. */
function parseApiBounds(text: string) {
  const named = new Map<string, ApiBound>();
  for (const m of text.matchAll(/const (\w+): Bound = \{ min: ([\d.]+), max: ([\d.]+)(, int: true)? \};/g)) {
    named.set(m[1], { min: Number(m[2]), max: Number(m[3]), int: m[4] !== undefined });
  }
  const start = text.indexOf('const THRESHOLD_BOUNDS');
  const block = text.slice(start, text.indexOf('});', start));
  const thresholds: Record<string, Record<string, ApiBound>> = {};
  for (const id of R1_INTEGRITY_RULE_IDS) {
    const open = block.indexOf(`${id}: {`);
    if (open < 0) continue;
    let depth = 0;
    let end = open + id.length + 2;
    for (; end < block.length; end += 1) {
      if (block[end] === '{') depth += 1;
      if (block[end] === '}' && --depth === 0) break;
    }
    const body = block.slice(open + id.length + 3, end);
    thresholds[id] = {};
    for (const m of body.matchAll(/(\w+): (?:\{ min: ([\d.]+), max: ([\d.]+)(, int: true)? \}|([A-Z]+))/g)) {
      thresholds[id][m[1]] = m[5] !== undefined ? named.get(m[5])! : { min: Number(m[2]), max: Number(m[3]), int: m[4] !== undefined };
    }
  }
  const ruleStart = text.indexOf('R1_INTEGRITY_RULE_BOUNDS = Object.freeze({');
  const ruleBlock = text.slice(ruleStart, text.indexOf('});', ruleStart));
  const rules: Record<string, ApiBound> = {};
  for (const m of ruleBlock.matchAll(/(\w+): \{ min: (\d+), max: (\d+) \}/g)) {
    // Each speaking limit is checked with wholeNumber(...).
    const whole = text.includes(`wholeNumber(R1_INTEGRITY_RULE_BOUNDS.${m[1]}.min, R1_INTEGRITY_RULE_BOUNDS.${m[1]}.max)`);
    rules[m[1]] = { min: Number(m[2]), max: Number(m[3]), int: whole };
  }
  return { thresholds, rules };
}

/** The count-out-of-a-window pairs, each probed with the other end set wide. */
const PAIRS: Partial<Record<R1IntegrityRuleId, Record<string, Record<string, string>>>> = {
  faces_multiple: { 't.hits': { 't.window': '100' }, 't.window': { 't.hits': '1' } },
  voice_mismatch: { 't.bad': { 't.window': '100' }, 't.window': { 't.bad': '1' } },
};

/** Whether the API accepts a value for a field with this bound. */
const apiAccepts = (bound: ApiBound, value: number) => Number.isFinite(value) && value >= bound.min && value <= bound.max && (!bound.int || Number.isInteger(value));

describe('the bounds are the API’s (S2)', () => {
  const apiFile = resolve(process.cwd(), API_RULES_FILE);

  it.skipIf(!existsSync(apiFile))('pins the API file’s values exactly', () => {
    const parsed = parseApiBounds(readFileSync(apiFile, 'utf8'));
    expect(parsed.thresholds).toEqual(API_THRESHOLD_BOUNDS);
    expect(parsed.rules).toEqual(API_RULE_BOUNDS);
  });

  it('has a field for every threshold key the API knows, and none it does not', () => {
    for (const id of R1_INTEGRITY_RULE_IDS) {
      expect(INTEGRITY_THRESHOLD_FIELDS[id].map((spec) => spec.key.slice(2)).sort(), id).toEqual(Object.keys(API_THRESHOLD_BOUNDS[id]).sort());
    }
  });

  it('accepts exactly what the API accepts, for every field of every rule', () => {
    for (const id of R1_INTEGRITY_RULE_IDS) {
      const setting = okRule(ready(), id).setting;
      const base = draftFromRule(id, setting);
      for (const spec of integrityFieldsOf(id)) {
        const bound = spec.key.startsWith('t.') ? API_THRESHOLD_BOUNDS[id][spec.key.slice(2)] : API_RULE_BOUNDS[spec.key as keyof typeof API_RULE_BOUNDS];
        expect(bound, `${id} ${spec.key}`).toBeDefined();
        const scale = spec.kind === 'percent' ? 100 : 1;
        // The shown bounds are the API's, scaled for a percentage; whole where the API wants whole.
        expect([spec.min, spec.max, spec.integer], `${id} ${spec.key}`).toEqual([bound.min * scale, bound.max * scale, bound.int]);
        // And at and around each edge, the form and the API agree on every value.
        const probes = [bound.min, bound.max, bound.min + 0.5, bound.max - 0.5, bound.max + 1, bound.max + 0.5, (bound.min + bound.max) / 2 + 0.25];
        if (bound.min > 0) probes.push(bound.min - 0.5, bound.min - 1);
        for (const value of probes) {
          // Typed as the form shows it; a stored fraction shown as a percentage.
          const typed = String(Number((value * scale).toFixed(6)));
          // A count out of a window is probed with its partner out of the way (the pair is its own check).
          const partner = PAIRS[id]?.[spec.key];
          const errors = validateRuleDraft(id, { ...base, values: { ...base.values, ...partner, [spec.key]: typed } }, setting);
          expect(errors[spec.key] === undefined, `${id} ${spec.key} = ${typed}`).toBe(apiAccepts(bound, value));
        }
      }
    }
  });
});
