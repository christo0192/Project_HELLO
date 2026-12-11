/**
 * The integrity rule settings (M044), the pure half of the admin section on R1 settings: the strict
 * reader for `integrity_rules` (contracts §7 and §9.4), the form's draft, its bounds, its validation and
 * the partial PUT. No React, no network.
 *
 * Invariants:
 *   - An API without `integrity_rules` reads as `absent` ("not available yet"); one that is not an object
 *     reads as `malformed`. A rule whose setting is not in the contract shape cannot be edited, and a rule
 *     the API does not send is listed as not available, so nothing is ever saved from a guessed base.
 *   - Only changed rules are sent (9.4 partial PUT). A changed rule is sent whole, as the API sent it,
 *     with the edited fields put over it: a field this page does not know (a newer API's) goes back as
 *     it came, never dropped.
 *   - `candidate_unclear` has no line, so it can never be set to let Lexy speak, and has no speaking
 *     limits to edit.
 *   - The bounds are the API's own (`THRESHOLD_BOUNDS` and `R1_INTEGRITY_RULE_BOUNDS` in
 *     app/api/src/lib/r1/meet/integrity/rules.ts), whole numbers where it wants them, so a value this form
 *     accepts the API accepts and the other way round (pinned by a test that walks both tables). The API
 *     decides in the end, and a refusal it names a field for is shown next to that field.
 *   - Only what the admin changed is checked: a stored value the API accepted never blocks a change to
 *     another field or another rule.
 *   - A share is shown and typed as a percentage and stored as a fraction (0.7 is 70%), converted by
 *     moving the decimal point (8.5% is exactly 0.085, never a float division); a similarity score stays
 *     a score from 0 to 1.
 */
import { R1_INTEGRITY_RULE_IDS, isIntegrityRuleId } from './r1-integrity';
import type { R1IntegrityRuleId } from './r1-integrity';

export type IntegrityAction = 'record' | 'record_and_speak';

export interface IntegrityRuleSetting {
  enabled: boolean;
  engine: string;
  action: IntegrityAction;
  speak_after_s: number;
  max_per_interview: number;
  cooldown_s: number;
  visible_to_reviewers: boolean;
  thresholds: Readonly<Record<string, number>>;
  calibrating: boolean;
}

export type IntegrityRuleRead =
  | { state: 'ok'; setting: IntegrityRuleSetting; raw: Readonly<Record<string, unknown>> }
  /** The API sent this rule in a shape this page cannot read: shown, not editable. */
  | { state: 'unreadable' }
  /** The API did not send this rule. */
  | { state: 'missing' };

export type IntegrityRulesRead =
  | { state: 'absent' }
  | { state: 'malformed' }
  | { state: 'ready'; rules: Readonly<Record<R1IntegrityRuleId, IntegrityRuleRead>> };

/* ── Words ────────────────────────────────────────────────────────── */

export const INTEGRITY_RULE_DESCRIPTIONS: Readonly<Record<R1IntegrityRuleId, string>> = {
  face_absent: 'No face on the candidate’s camera while video is arriving.',
  faces_multiple: 'Two or more faces in view of the candidate’s camera.',
  still_face_in_view: 'An extra face that does not move, such as a photo in the background.',
  head_turned_while_speaking: 'The head stays turned away from the camera through much of an answer.',
  eyes_away_while_speaking: 'With the head facing the camera, the eyes stay away from their usual position through much of an answer.',
  speech_without_lip_movement: 'Speech on the candidate’s microphone while the lips on camera barely move.',
  voice_mismatch: 'The voice on the candidate’s microphone measures as different from the start of the call.',
  face_mismatch: 'The face on camera measures as different from the start of the call.',
  identity_after_rejoin: 'After the candidate’s connection leaves and a participant joins again, the face or voice measures as different.',
  candidate_unclear: 'The system cannot tell which participant is the candidate.',
  participant_joined: 'Another person joins the call while the candidate is in it.',
  other_participant_speech: 'Another participant speaks for a while during the call.',
};

const ENGINE_WORDS: Readonly<Record<string, string>> = {
  pb: 'Purpose-built model',
  vlm: 'Vision AI',
  pb_vlm_confirm: 'Purpose-built model, confirmed by vision AI',
  events: 'Call events',
};

export function integrityEngineText(engine: string): string {
  return Object.hasOwn(ENGINE_WORDS, engine) ? ENGINE_WORDS[engine] : 'Another method';
}

/** Rules Lexy may speak about: every rule with a line. */
export function ruleCanSpeak(ruleId: R1IntegrityRuleId): boolean {
  return ruleId !== 'candidate_unclear';
}

/* ── Fields and bounds ────────────────────────────────────────────── */

export type IntegrityFieldKind = 'seconds' | 'count' | 'percent' | 'degrees' | 'pixels' | 'score';

export interface IntegrityFieldSpec {
  /** `speak_after_s`, `max_per_interview`, `cooldown_s`, or `t.<threshold>`. */
  key: string;
  label: string;
  /** Printed after the number, and in the hint. */
  unit: string;
  kind: IntegrityFieldKind;
  /** In the unit shown: a percentage field's bounds are percentages. */
  min: number;
  max: number;
  integer: boolean;
  /** The code default (contracts §7), in the unit shown. */
  defaultValue: number;
}

type Bounds = readonly [min: number, max: number, defaultValue: number];

/** Whole seconds, as the API's `SECONDS` (1 to 600, whole). */
const seconds = (key: string, label: string, [min, max, defaultValue]: Bounds, unit = 'seconds'): IntegrityFieldSpec => ({
  key: `t.${key}`, label, unit, kind: 'seconds', min, max, integer: true, defaultValue,
});
/** A share (the API's `RATIO`, 0 to 1), shown as 0% to 100%. */
const percent = (key: string, label: string, defaultValue: number, unit: string): IntegrityFieldSpec => ({
  key: `t.${key}`, label, unit, kind: 'percent', min: 0, max: 100, integer: false, defaultValue,
});
/** A whole count, as the API's `COUNT` (1 to 100, whole). */
const count = (key: string, label: string, defaultValue: number, unit: string): IntegrityFieldSpec => ({
  key: `t.${key}`, label, unit, kind: 'count', min: 1, max: 100, integer: true, defaultValue,
});
/** Degrees, as the API's `DEGREES` (1 to 90, fractions allowed). */
const degrees = (key: string, label: string, defaultValue: number, unit = 'degrees'): IntegrityFieldSpec => ({
  key: `t.${key}`, label, unit, kind: 'degrees', min: 1, max: 90, integer: false, defaultValue,
});
/** Whole pixels, with the API's bounds for that field. */
const pixels = (key: string, label: string, [min, max, defaultValue]: Bounds, unit: string): IntegrityFieldSpec => ({
  key: `t.${key}`, label, unit, kind: 'pixels', min, max, integer: true, defaultValue,
});
/** A similarity score (the API's `RATIO`, 0 to 1). */
const score = (key: string, label: string, defaultValue: number): IntegrityFieldSpec => ({
  key: `t.${key}`, label, unit: 'similarity', kind: 'score', min: 0, max: 1, integer: false, defaultValue,
});

/** The code defaults of the speaking limits per rule (contracts §7): at most, and the gap between. */
const SPEAK_DEFAULTS: Readonly<Record<R1IntegrityRuleId, readonly [max: number, cooldown: number]>> = {
  face_absent: [2, 180],
  faces_multiple: [2, 180],
  still_face_in_view: [1, 600],
  head_turned_while_speaking: [2, 300],
  eyes_away_while_speaking: [2, 300],
  speech_without_lip_movement: [1, 600],
  voice_mismatch: [1, 600],
  face_mismatch: [1, 600],
  identity_after_rejoin: [1, 600],
  candidate_unclear: [0, 0],
  participant_joined: [1, 600],
  other_participant_speech: [1, 600],
};

/**
 * The speaking limits of a rule with a line, with the API's `R1_INTEGRITY_RULE_BOUNDS` (whole numbers).
 * Lexy's own hard cap is 4 lines an interview, whatever these say.
 */
export function integritySpeakFields(ruleId: R1IntegrityRuleId): readonly IntegrityFieldSpec[] {
  const [max, cooldown] = SPEAK_DEFAULTS[ruleId];
  return [
    { key: 'speak_after_s', label: 'Lexy may speak once it has lasted', unit: 'seconds', kind: 'seconds', min: 0, max: 600, integer: true, defaultValue: 0 },
    { key: 'max_per_interview', label: 'Lexy speaks about this at most', unit: 'times per interview', kind: 'count', min: 0, max: 10, integer: true, defaultValue: max },
    { key: 'cooldown_s', label: 'Time between her lines about this, at least', unit: 'seconds', kind: 'seconds', min: 0, max: 3600, integer: true, defaultValue: cooldown },
  ];
}

const SPEAK_KEYS: ReadonlySet<string> = new Set(['speak_after_s', 'max_per_interview', 'cooldown_s']);

/** Each rule's thresholds, in plain words, with the API's bounds. */
export const INTEGRITY_THRESHOLD_FIELDS: Readonly<Record<R1IntegrityRuleId, readonly IntegrityFieldSpec[]>> = {
  face_absent: [
    seconds('absent_s', 'Face missing for at least', [1, 600, 5]),
    percent('absent_ratio', 'No face in at least', 90, '% of the frames'),
    percent('min_frame_coverage', 'Only while video arrives at least', 70, '% of the time'),
  ],
  faces_multiple: [
    count('hits', 'Two or more faces in at least', 5, 'frames'),
    count('window', 'Out of the last', 6, 'frames'),
    percent('min_conf', 'Face detector confidence at least', 60, '%'),
    percent('min_height_ratio', 'Each face at least', 6, '% of the frame height'),
  ],
  still_face_in_view: [seconds('still_s', 'Extra face unmoving for at least', [1, 600, 60])],
  head_turned_while_speaking: [
    degrees('yaw_deg', 'Turned to the side more than', 30),
    degrees('pitch_deg', 'Tilted up or down more than', 25),
    seconds('min_speech_s', 'Only answers of at least', [1, 600, 10]),
    seconds('min_turned_s', 'Turned for at least', [1, 600, 8]),
    percent('min_ratio', 'Turned for at least', 60, '% of the time the face is in view'),
  ],
  eyes_away_while_speaking: [
    percent('h_offset', 'Eyes off centre to the side by more than', 15, '% of the eye width'),
    percent('v_offset', 'Eyes off centre up or down by more than', 12, '% of the eye width'),
    seconds('min_away_s', 'Away for at least', [1, 600, 8]),
    percent('min_ratio', 'Away for at least', 50, '% of the time the eyes can be measured'),
    degrees('max_head_deg', 'Only while the head is within', 20, 'degrees of its usual position'),
    pixels('min_eye_px', 'Only when each eye is at least', [1, 1000, 20], 'pixels wide'),
  ],
  speech_without_lip_movement: [
    seconds('min_speech_s', 'Only answers of at least', [1, 600, 6]),
    percent('max_lip_ratio', 'Lips moving in less than', 25, '% of the spoken time'),
    pixels('min_face_px', 'Only when the face is at least', [1, 4000, 90], 'pixels tall'),
  ],
  voice_mismatch: [
    score('sim', 'Counts as different below', 0.3),
    count('bad', 'Different in at least', 8, 'three-second stretches'),
    count('window', 'Out of the last', 10, 'three-second stretches'),
    count('clear', 'Ends after', 6, 'matching stretches'),
  ],
  face_mismatch: [score('sim', 'Counts as different below', 0.3), count('bad', 'Different in', 4, 'checks in a row')],
  identity_after_rejoin: [
    seconds('face_wait_s', 'Wait for a clear face for up to', [1, 600, 30]),
    seconds('voice_speech_s', 'Compare the voice over the first', [1, 600, 15], 'seconds of speech'),
  ],
  candidate_unclear: [],
  participant_joined: [],
  other_participant_speech: [
    seconds('min_speech_s', 'Another participant speaks for at least', [1, 600, 5]),
    seconds('window_s', 'Within', [1, 600, 60]),
    seconds('quiet_s', 'Ends after', [1, 600, 30], 'seconds of quiet'),
  ],
};

/** Every number field a rule's form shows, speaking limits first. */
export function integrityFieldsOf(ruleId: R1IntegrityRuleId): readonly IntegrityFieldSpec[] {
  return [...(ruleCanSpeak(ruleId) ? integritySpeakFields(ruleId) : []), ...INTEGRITY_THRESHOLD_FIELDS[ruleId]];
}

/** "Default 5 seconds.", "Default 90% of the frames." */
export function integrityDefaultText(spec: IntegrityFieldSpec): string {
  if (spec.kind === 'percent') {
    const rest = spec.unit.replace(/^%\s*/, '');
    return `Default ${spec.defaultValue}%${rest ? ` ${rest}` : ''}.`;
  }
  return `Default ${spec.defaultValue}${spec.kind === 'score' ? '' : ` ${spec.unit}`}.`;
}

/** The hint under a field: its bounds and its default. "1 to 600 seconds. Default 5 seconds." */
export function integrityHintText(spec: IntegrityFieldSpec): string {
  const bounds = integrityBoundsText(spec);
  return `${bounds.charAt(0).toUpperCase()}${bounds.slice(1)}. ${integrityDefaultText(spec)}`;
}

/** "1 to 600 seconds", "50% to 100% of the frames". */
export function integrityBoundsText(spec: IntegrityFieldSpec): string {
  if (spec.kind === 'percent') {
    const rest = spec.unit.replace(/^%\s*/, '');
    return `${spec.min}% to ${spec.max}%${rest ? ` ${rest}` : ''}`;
  }
  if (spec.kind === 'score') return `a similarity score from ${spec.min} to ${spec.max}`;
  return `${spec.min} to ${spec.max} ${spec.unit}`;
}

/* ── The reader ───────────────────────────────────────────────────── */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isAmount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function readRule(value: unknown): IntegrityRuleRead {
  if (!isRecord(value)) return { state: 'unreadable' };
  const { enabled, engine, action, speak_after_s, max_per_interview, cooldown_s, visible_to_reviewers, thresholds, calibrating } = value;
  if (typeof enabled !== 'boolean' || typeof visible_to_reviewers !== 'boolean') return { state: 'unreadable' };
  if (typeof engine !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(engine)) return { state: 'unreadable' };
  if (action !== 'record' && action !== 'record_and_speak') return { state: 'unreadable' };
  if (!isAmount(speak_after_s) || !isAmount(max_per_interview) || !isAmount(cooldown_s)) return { state: 'unreadable' };
  if (calibrating !== undefined && typeof calibrating !== 'boolean') return { state: 'unreadable' };
  const limits: Record<string, number> = {};
  if (thresholds !== undefined && thresholds !== null) {
    if (!isRecord(thresholds)) return { state: 'unreadable' };
    for (const [key, item] of Object.entries(thresholds)) {
      if (typeof item !== 'number' || !Number.isFinite(item)) return { state: 'unreadable' };
      limits[key] = item;
    }
  }
  return {
    state: 'ok',
    raw: value,
    setting: {
      enabled,
      engine,
      action,
      speak_after_s,
      max_per_interview,
      cooldown_s,
      visible_to_reviewers,
      thresholds: limits,
      // Every rule calibrates until the owner clears it (9.1).
      calibrating: calibrating !== false,
    },
  };
}

/** `integrity_rules` from `GET` or `PUT /api/admin/r1/settings`, read. Never throws. */
export function readIntegrityRules(value: unknown): IntegrityRulesRead {
  if (value === undefined) return { state: 'absent' };
  if (!isRecord(value)) return { state: 'malformed' };
  const rules = {} as Record<R1IntegrityRuleId, IntegrityRuleRead>;
  for (const id of R1_INTEGRITY_RULE_IDS) {
    rules[id] = Object.hasOwn(value, id) ? readRule(value[id]) : { state: 'missing' };
  }
  return { state: 'ready', rules };
}

/* ── The integrity system switch (R26) ────────────────────────────── */

/** The API's `R1_MEET_INTEGRITY` switch, as `GET /api/admin/r1/settings` reports it (`runtime.integrity_mode`). */
export const INTEGRITY_MODES = ['off', 'staff', 'observe', 'on'] as const;
export type IntegrityMode = (typeof INTEGRITY_MODES)[number];

/**
 * `runtime.integrity_mode` from the settings read (R26), or null when the API does not say it (an older
 * API) or says something that is not one of the four words. Null is read as off. Never throws.
 */
export function readIntegrityMode(runtime: unknown): IntegrityMode | null {
  if (!isRecord(runtime)) return null;
  const mode = runtime.integrity_mode;
  return typeof mode === 'string' && (INTEGRITY_MODES as readonly string[]).includes(mode) ? (mode as IntegrityMode) : null;
}

/**
 * Whether the "Integrity checks" section is drawn (R26): when the switch is not off, or when the address
 * asks for it (`?integrity=1`). With the switch off or not known, and no such address, the page is as it
 * was before M044.
 */
export function integritySectionShown(mode: IntegrityMode | null, addressAsks: boolean): boolean {
  return addressAsks || (mode !== null && mode !== 'off');
}

/** The one line the section says about the switch. Nothing is said when the API does not report it. */
export const INTEGRITY_MODE_TEXT: Readonly<Record<IntegrityMode, string>> = {
  off: 'The integrity system switch is off: none of these checks run.',
  staff: 'The integrity system switch is set to staff trials only: only Meet bookings marked as a staff trial are checked.',
  observe: 'The integrity system switch is set to observe: every Meet interview is checked, and Lexy says nothing about it.',
  on: 'The integrity system switch is on: every Meet interview is checked, and Lexy may speak where a check allows it.',
};

/* ── The draft ────────────────────────────────────────────────────── */

export interface IntegrityRuleDraft {
  enabled: boolean;
  action: IntegrityAction;
  visible_to_reviewers: boolean;
  calibrating: boolean;
  /** What is typed, by field key. */
  values: Readonly<Record<string, string>>;
}

export type IntegrityDrafts = Readonly<Partial<Record<R1IntegrityRuleId, IntegrityRuleDraft>>>;

const DECIMAL = /^\d+(\.\d+)?$/;

/** A plain decimal with its point moved `places` to the left ("8.5", 2 -> "0.085"), as text. */
function shiftLeft(text: string, places: number): string {
  const [whole, fraction = ''] = text.split('.');
  const digits = `${whole}${fraction}`;
  const point = whole.length - places;
  return point <= 0 ? `0.${'0'.repeat(-point)}${digits}` : `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** A stored number as the field shows it: a fraction as its percentage, its decimal point moved exactly. */
function shownValue(spec: IntegrityFieldSpec, stored: number): string {
  if (spec.kind !== 'percent') return String(stored);
  const text = String(stored);
  // An exponent ("1e-7") is not a plain decimal: rounded instead, far below what anyone types.
  if (!DECIMAL.test(text)) return String(Number((stored * 100).toFixed(6)));
  const [whole, fraction = ''] = text.split('.');
  const padded = fraction.padEnd(2, '0');
  return String(Number(`${whole}${padded.slice(0, 2)}.${padded.slice(2) || '0'}`));
}

/** A typed value as it is stored, or null when it is not a plain number. A percentage moves exactly. */
function storedValue(spec: IntegrityFieldSpec, typed: string): number | null {
  const text = typed.trim();
  if (!DECIMAL.test(text)) return null;
  const value = Number(spec.kind === 'percent' ? shiftLeft(text, 2) : text);
  return Number.isFinite(value) ? value : null;
}

function storedOf(setting: IntegrityRuleSetting, key: string): number | undefined {
  if (key.startsWith('t.')) return setting.thresholds[key.slice(2)];
  if (key === 'speak_after_s' || key === 'max_per_interview' || key === 'cooldown_s') return setting[key];
  return undefined;
}

export function draftFromRule(ruleId: R1IntegrityRuleId, setting: IntegrityRuleSetting): IntegrityRuleDraft {
  const values: Record<string, string> = {};
  for (const spec of integrityFieldsOf(ruleId)) {
    const stored = storedOf(setting, spec.key);
    // A threshold the API did not send has no field: nothing is invented for it.
    if (stored !== undefined) values[spec.key] = shownValue(spec, stored);
  }
  return {
    enabled: setting.enabled,
    // A rule with no line is only ever recorded, whatever was stored.
    action: ruleCanSpeak(ruleId) ? setting.action : 'record',
    visible_to_reviewers: setting.visible_to_reviewers,
    calibrating: setting.calibrating,
    values,
  };
}

export function draftsFromRead(read: IntegrityRulesRead): IntegrityDrafts {
  if (read.state !== 'ready') return {};
  const drafts: Partial<Record<R1IntegrityRuleId, IntegrityRuleDraft>> = {};
  for (const id of R1_INTEGRITY_RULE_IDS) {
    const rule = read.rules[id];
    if (rule.state === 'ok') drafts[id] = draftFromRule(id, rule.setting);
  }
  return drafts;
}

const sameNumber = (a: number | undefined, b: number | null): boolean => a !== undefined && b !== null && Math.abs(a - b) < 1e-9;

/**
 * Whether a typed value still says what is stored: the very text the field opened with (a stored 0.70004
 * opens as "70"), or the same number written another way ("90.0").
 */
function sameAsStored(spec: IntegrityFieldSpec, stored: number | undefined, typed: string): boolean {
  if (stored === undefined) return false;
  return typed.trim() === shownValue(spec, stored) || sameNumber(stored, storedValue(spec, typed));
}

/** Whether the draft says anything other than what is saved. A field that does not parse is a change. */
export function ruleDraftChanged(ruleId: R1IntegrityRuleId, draft: IntegrityRuleDraft, setting: IntegrityRuleSetting): boolean {
  const base = draftFromRule(ruleId, setting);
  if (
    draft.enabled !== base.enabled ||
    draft.action !== base.action ||
    draft.visible_to_reviewers !== base.visible_to_reviewers ||
    draft.calibrating !== base.calibrating
  ) {
    return true;
  }
  return integrityFieldsOf(ruleId).some((spec) => {
    const typed = draft.values[spec.key];
    if (typed === undefined) return false;
    return !sameAsStored(spec, storedOf(setting, spec.key), typed);
  });
}

export type IntegrityFieldErrors = Readonly<Record<string, string>>;

/** A count "out of the last" window: the count can never be more than the window. */
const PART_OF_WINDOW: Readonly<Partial<Record<R1IntegrityRuleId, readonly [string, string]>>> = {
  faces_multiple: ['t.hits', 't.window'],
  voice_mismatch: ['t.bad', 't.window'],
};

/**
 * Why each field cannot be saved, by field key; empty when the rule can be. Given the stored setting, only
 * fields the admin changed are checked: a stored value never blocks a change to something else (S2).
 */
export function validateRuleDraft(ruleId: R1IntegrityRuleId, draft: IntegrityRuleDraft, setting?: IntegrityRuleSetting): IntegrityFieldErrors {
  const errors: Record<string, string> = {};
  const specs = integrityFieldsOf(ruleId);
  const changed = (spec: IntegrityFieldSpec | undefined): boolean => {
    const typed = spec === undefined ? undefined : draft.values[spec.key];
    if (spec === undefined || typed === undefined) return false;
    return setting === undefined || !sameAsStored(spec, storedOf(setting, spec.key), typed);
  };
  for (const spec of specs) {
    if (!changed(spec)) continue;
    const text = (draft.values[spec.key] ?? '').trim();
    const shown = DECIMAL.test(text) ? Number(text) : Number.NaN;
    if (!Number.isFinite(shown) || shown < spec.min || shown > spec.max) {
      errors[spec.key] = spec.kind === 'score' ? `Enter a score from ${spec.min} to ${spec.max}.` : `Enter a number from ${integrityBoundsText(spec)}.`;
    } else if (spec.integer && !Number.isInteger(shown)) {
      errors[spec.key] = 'Enter a whole number.';
    }
  }
  // A count out of a window cannot be more than the window: checked when either of the two was changed.
  const pair = PART_OF_WINDOW[ruleId];
  if (pair) {
    const [part, whole] = pair;
    const touched = changed(specs.find((spec) => spec.key === part)) || changed(specs.find((spec) => spec.key === whole));
    const a = Number(draft.values[part]);
    const b = Number(draft.values[whole]);
    if (touched && !errors[part] && !errors[whole] && Number.isFinite(a) && Number.isFinite(b) && a > b) {
      errors[part] = 'Cannot be more than the number it is out of.';
    }
  }
  if (draft.action === 'record_and_speak' && !ruleCanSpeak(ruleId)) errors.action = 'This check has no line for Lexy, so it is only recorded.';
  return errors;
}

/** The rule as the PUT sends it: the stored rule, whole, with the edits put over it. */
export function ruleFromDraft(
  ruleId: R1IntegrityRuleId,
  draft: IntegrityRuleDraft,
  read: Extract<IntegrityRuleRead, { state: 'ok' }>,
): Record<string, unknown> {
  const thresholds: Record<string, unknown> = isRecord(read.raw.thresholds) ? { ...read.raw.thresholds } : {};
  const out: Record<string, unknown> = {
    ...read.raw,
    enabled: draft.enabled,
    action: ruleCanSpeak(ruleId) ? draft.action : 'record',
    visible_to_reviewers: draft.visible_to_reviewers,
    calibrating: draft.calibrating,
  };
  for (const spec of integrityFieldsOf(ruleId)) {
    const typed = draft.values[spec.key];
    if (typed === undefined) continue;
    const value = storedValue(spec, typed);
    if (value === null) continue;
    // An untouched value goes back exactly as it came, not as its rounded percentage.
    const stored = storedOf(read.setting, spec.key);
    const kept = stored !== undefined && sameAsStored(spec, stored, typed) ? stored : value;
    if (spec.key.startsWith('t.')) thresholds[spec.key.slice(2)] = kept;
    else out[spec.key] = kept;
  }
  out.thresholds = thresholds;
  return out;
}

/** The changed rules only (9.4 partial PUT), or an empty object when nothing changed. */
export function integrityRulesPatch(drafts: IntegrityDrafts, read: IntegrityRulesRead): Record<string, Record<string, unknown>> {
  const patch: Record<string, Record<string, unknown>> = {};
  if (read.state !== 'ready') return patch;
  for (const id of R1_INTEGRITY_RULE_IDS) {
    const rule = read.rules[id];
    const draft = drafts[id];
    if (rule.state !== 'ok' || !draft) continue;
    if (ruleDraftChanged(id, draft, rule.setting)) patch[id] = ruleFromDraft(id, draft, rule);
  }
  return patch;
}

/**
 * Whether a rule lets Lexy speak: on, set to speak, and allowed at least one line an interview. A cap that
 * cannot be read counts as speaking, so a confirmation is never skipped by a typo.
 */
function speaks(enabled: boolean, action: IntegrityAction, maxPerInterview: number | null): boolean {
  return enabled && action === 'record_and_speak' && (maxPerInterview === null || maxPerInterview > 0);
}

/**
 * The rules that will speak after this save and did not before (S3): set to speak, switched back on while
 * set to speak, or a cap raised from 0. Each needs a confirmation first.
 */
export function rulesTurningToSpeak(drafts: IntegrityDrafts, read: IntegrityRulesRead): R1IntegrityRuleId[] {
  if (read.state !== 'ready') return [];
  return R1_INTEGRITY_RULE_IDS.filter((id) => {
    const rule = read.rules[id];
    const draft = drafts[id];
    if (rule.state !== 'ok' || draft === undefined || !ruleCanSpeak(id)) return false;
    const { setting } = rule;
    const typed = draft.values.max_per_interview;
    const maxSpec = integritySpeakFields(id).find((spec) => spec.key === 'max_per_interview');
    const after = typed === undefined || maxSpec === undefined ? setting.max_per_interview : storedValue(maxSpec, typed);
    return speaks(draft.enabled, draft.action, after) && !speaks(setting.enabled, setting.action, setting.max_per_interview);
  });
}

/**
 * Where an API refusal points, from its `field` (proposed: `integrity_rules.<rule>.<field>` or
 * `integrity_rules.<rule>.thresholds.<key>`): the rule and the form's field key. Null when it names
 * nothing this form shows.
 */
export function integrityFieldFromApi(field: string | null | undefined): { ruleId: R1IntegrityRuleId; key: string | null } | null {
  if (typeof field !== 'string') return null;
  const match = /^integrity_rules\.([a-z_]+)(?:\.thresholds\.([a-z_][a-z0-9_]*)|\.([a-z_][a-z0-9_]*))?$/.exec(field);
  if (!match || !isIntegrityRuleId(match[1])) return null;
  const ruleId = match[1];
  if (match[2]) return { ruleId, key: `t.${match[2]}` };
  if (match[3]) {
    const key = match[3];
    return { ruleId, key: SPEAK_KEYS.has(key) || key === 'action' ? key : null };
  }
  return { ruleId, key: null };
}

/** A short summary of a saved rule for its collapsed row. */
export function integrityRuleSummary(ruleId: R1IntegrityRuleId, draft: IntegrityRuleDraft): string {
  if (!draft.enabled) return 'Off';
  return [
    draft.action === 'record_and_speak' && ruleCanSpeak(ruleId) ? 'Record and let Lexy speak' : 'Record only',
    draft.visible_to_reviewers ? 'Shown to reviewers' : 'Hidden from reviewers',
    draft.calibrating ? 'Calibrating' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}
