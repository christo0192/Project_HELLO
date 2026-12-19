/**
 * The integrity rule catalogue (M044 S02): rule ids, code defaults (contracts section 7, plus
 * `calibrating: true`), the per-rule schema with per-field bounds, and the fall-back rules of
 * design 6.1 for the stored settings (`r1_settings.integrity_rules`, null = the code defaults):
 *
 *  - the whole document unreadable (not an object, or an unknown rule id in it): every rule uses its
 *    code default, and the caller raises ONE alert `r1_integrity_settings_invalid`;
 *  - one rule unreadable: THAT rule uses its code default (same alert), the others keep theirs;
 *  - never "all off" silently and never "all speak": a fall-back is always a rule's code default.
 *
 * Every rule value has exactly these fields (contracts 9.4): enabled, engine, action,
 * speak_after_s, max_per_interview, cooldown_s, visible_to_reviewers, calibrating, thresholds;
 * `thresholds` has exactly that rule's threshold keys. Unknown fields are refused.
 *
 * Pure: no I/O, no environment.
 */
import { z } from 'zod';

export const R1_INTEGRITY_RULESET_VERSION = 'r1-integrity-v1';
export const R1_INTEGRITY_SETTINGS_INVALID = 'r1_integrity_settings_invalid';

export const R1_INTEGRITY_RULE_IDS = Object.freeze([
  'face_absent',
  'faces_multiple',
  'still_face_in_view',
  'head_turned_while_speaking',
  'eyes_away_while_speaking',
  'speech_without_lip_movement',
  'voice_mismatch',
  'face_mismatch',
  'identity_after_rejoin',
  'candidate_unclear',
  'participant_joined',
  'other_participant_speech',
] as const);
export type R1IntegrityRuleId = (typeof R1_INTEGRITY_RULE_IDS)[number];

export const R1_INTEGRITY_ENGINES = Object.freeze(['pb', 'vlm', 'pb_vlm_confirm', 'events'] as const);
export type R1IntegrityEngine = (typeof R1_INTEGRITY_ENGINES)[number];
export const R1_INTEGRITY_ACTIONS = Object.freeze(['record', 'record_and_speak'] as const);
export type R1IntegrityAction = (typeof R1_INTEGRITY_ACTIONS)[number];

export interface R1IntegrityRule {
  readonly enabled: boolean;
  readonly engine: R1IntegrityEngine;
  readonly action: R1IntegrityAction;
  readonly speak_after_s: number;
  readonly max_per_interview: number;
  readonly cooldown_s: number;
  readonly visible_to_reviewers: boolean;
  readonly calibrating: boolean;
  readonly thresholds: Readonly<Record<string, number>>;
}
export type R1IntegrityRules = Readonly<Record<R1IntegrityRuleId, R1IntegrityRule>>;

/** Rules whose observations come from events (the API's own, or the watcher's participant logic). */
const EVENT_RULES: ReadonlySet<R1IntegrityRuleId> = new Set(['candidate_unclear', 'participant_joined']);
/** The rule that is never asked (contracts 5). */
export const R1_INTEGRITY_NEVER_ASKED: ReadonlySet<R1IntegrityRuleId> = new Set(['candidate_unclear']);

/** A threshold's bounds (inclusive) and whether it must be a whole number. */
interface Bound {
  readonly min: number;
  readonly max: number;
  readonly int?: true;
}
const RATIO: Bound = { min: 0, max: 1 };
const SECONDS: Bound = { min: 1, max: 600, int: true };
const COUNT: Bound = { min: 1, max: 100, int: true };
const DEGREES: Bound = { min: 1, max: 90 };

/** Each rule's threshold keys with their bounds. A rule with none has `{}`. */
const THRESHOLD_BOUNDS: Readonly<Record<R1IntegrityRuleId, Readonly<Record<string, Bound>>>> = Object.freeze({
  face_absent: { absent_s: SECONDS, min_frame_coverage: RATIO, absent_ratio: RATIO },
  faces_multiple: { min_conf: RATIO, min_height_ratio: RATIO, hits: COUNT, window: COUNT },
  still_face_in_view: { still_s: SECONDS },
  head_turned_while_speaking: {
    yaw_deg: DEGREES, pitch_deg: DEGREES, min_speech_s: SECONDS, min_turned_s: SECONDS, min_ratio: RATIO,
  },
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
});

/** The code defaults (contracts section 7), `calibrating: true` for every rule. Frozen. */
export const R1_INTEGRITY_DEFAULT_RULES: R1IntegrityRules = deepFreeze({
  face_absent: rule(true, 'pb', 'record_and_speak', 0, 2, 180, true, { absent_s: 5, min_frame_coverage: 0.7, absent_ratio: 0.9 }),
  faces_multiple: rule(true, 'pb', 'record_and_speak', 0, 2, 180, true, { min_conf: 0.6, min_height_ratio: 0.06, hits: 5, window: 6 }),
  still_face_in_view: rule(true, 'pb', 'record', 0, 1, 600, true, { still_s: 60 }),
  head_turned_while_speaking: rule(true, 'pb', 'record', 0, 2, 300, true, {
    yaw_deg: 30, pitch_deg: 25, min_speech_s: 10, min_turned_s: 8, min_ratio: 0.6,
  }),
  eyes_away_while_speaking: rule(true, 'pb', 'record', 0, 2, 300, false, {
    h_offset: 0.15, v_offset: 0.12, min_away_s: 8, min_ratio: 0.5, max_head_deg: 20, min_eye_px: 20,
  }),
  speech_without_lip_movement: rule(true, 'pb', 'record', 0, 1, 600, false, { min_speech_s: 6, max_lip_ratio: 0.25, min_face_px: 90 }),
  voice_mismatch: rule(true, 'pb', 'record', 0, 1, 600, true, { sim: 0.3, bad: 8, window: 10, clear: 6 }),
  face_mismatch: rule(true, 'pb', 'record', 0, 1, 600, true, { sim: 0.3, bad: 4 }),
  identity_after_rejoin: rule(true, 'pb', 'record', 0, 1, 600, true, { face_wait_s: 30, voice_speech_s: 15 }),
  candidate_unclear: rule(true, 'events', 'record', 0, 0, 0, true, {}),
  participant_joined: rule(true, 'events', 'record', 0, 1, 600, true, {}),
  other_participant_speech: rule(true, 'pb', 'record', 0, 1, 600, true, { min_speech_s: 5, window_s: 60, quiet_s: 30 }),
});

function rule(
  enabled: boolean,
  engine: R1IntegrityEngine,
  action: R1IntegrityAction,
  speakAfterS: number,
  maxPerInterview: number,
  cooldownS: number,
  visibleToReviewers: boolean,
  thresholds: Record<string, number>,
): R1IntegrityRule {
  return {
    enabled,
    engine,
    action,
    speak_after_s: speakAfterS,
    max_per_interview: maxPerInterview,
    cooldown_s: cooldownS,
    visible_to_reviewers: visibleToReviewers,
    calibrating: true,
    thresholds,
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

export function isR1IntegrityRuleId(value: unknown): value is R1IntegrityRuleId {
  return typeof value === 'string' && (R1_INTEGRITY_RULE_IDS as readonly string[]).includes(value);
}

/** Bounds of the common fields. */
export const R1_INTEGRITY_RULE_BOUNDS = Object.freeze({
  speak_after_s: { min: 0, max: 600 },
  max_per_interview: { min: 0, max: 10 },
  cooldown_s: { min: 0, max: 3600 },
});

const wholeNumber = (min: number, max: number) =>
  z.number().refine((value) => Number.isSafeInteger(value) && value >= min && value <= max, { message: 'out_of_range' });

function thresholdSchema(id: R1IntegrityRuleId) {
  const shape: Record<string, z.ZodType<number>> = {};
  for (const [key, bound] of Object.entries(THRESHOLD_BOUNDS[id])) {
    shape[key] = z.number().refine(
      (value) => Number.isFinite(value) && value >= bound.min && value <= bound.max && (bound.int !== true || Number.isInteger(value)),
      { message: 'out_of_range' },
    );
  }
  return z.object(shape).strict();
}

/** The strict schema of ONE rule's value (contracts 9.4 plus the per-rule constraints below). */
function ruleSchema(id: R1IntegrityRuleId) {
  const events = EVENT_RULES.has(id);
  return z
    .object({
      enabled: z.boolean(),
      engine: z.enum(R1_INTEGRITY_ENGINES),
      action: z.enum(R1_INTEGRITY_ACTIONS),
      speak_after_s: wholeNumber(R1_INTEGRITY_RULE_BOUNDS.speak_after_s.min, R1_INTEGRITY_RULE_BOUNDS.speak_after_s.max),
      max_per_interview: wholeNumber(R1_INTEGRITY_RULE_BOUNDS.max_per_interview.min, R1_INTEGRITY_RULE_BOUNDS.max_per_interview.max),
      cooldown_s: wholeNumber(R1_INTEGRITY_RULE_BOUNDS.cooldown_s.min, R1_INTEGRITY_RULE_BOUNDS.cooldown_s.max),
      visible_to_reviewers: z.boolean(),
      calibrating: z.boolean(),
      thresholds: thresholdSchema(id),
    })
    .strict()
    // Event rules run on events only; the camera and audio rules never on `events`.
    .refine((value) => (events ? value.engine === 'events' : value.engine !== 'events'), { message: 'engine', path: ['engine'] })
    // candidate_unclear is never asked (contracts 5).
    .refine((value) => !R1_INTEGRITY_NEVER_ASKED.has(id) || value.action === 'record', { message: 'action', path: ['action'] })
    // Faces in view of two people at once (contracts 7: hits within the window).
    .refine((value) => id !== 'faces_multiple' || (value.thresholds.hits ?? 0) <= (value.thresholds.window ?? 0), {
      message: 'thresholds', path: ['thresholds', 'hits'],
    });
}

const RULE_SCHEMAS: Readonly<Record<R1IntegrityRuleId, ReturnType<typeof ruleSchema>>> = Object.freeze(
  Object.fromEntries(R1_INTEGRITY_RULE_IDS.map((id) => [id, ruleSchema(id)])) as Record<R1IntegrityRuleId, ReturnType<typeof ruleSchema>>,
);

/** One rule value, validated, or null. */
export function parseR1IntegrityRule(id: R1IntegrityRuleId, value: unknown): R1IntegrityRule | null {
  const parsed = RULE_SCHEMAS[id].safeParse(value);
  return parsed.success ? deepFreeze(parsed.data as R1IntegrityRule) : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export interface R1IntegrityResolvedRules {
  readonly rules: R1IntegrityRules;
  /** `none`: as stored (or null = defaults); `document`: unreadable, all defaults; `rules`: some rules fell back. */
  readonly invalid: 'none' | 'document' | 'rules';
}

/** The effective rules of a stored document (see the header). Never throws. */
export function resolveR1IntegrityRules(stored: unknown): R1IntegrityResolvedRules {
  if (stored === null || stored === undefined) return Object.freeze({ rules: R1_INTEGRITY_DEFAULT_RULES, invalid: 'none' });
  if (!isPlainObject(stored) || Object.keys(stored).some((key) => !isR1IntegrityRuleId(key))) {
    return Object.freeze({ rules: R1_INTEGRITY_DEFAULT_RULES, invalid: 'document' });
  }
  let invalid = false;
  const rules = {} as Record<R1IntegrityRuleId, R1IntegrityRule>;
  for (const id of R1_INTEGRITY_RULE_IDS) {
    if (!Object.prototype.hasOwnProperty.call(stored, id)) {
      rules[id] = R1_INTEGRITY_DEFAULT_RULES[id];
      continue;
    }
    const parsed = parseR1IntegrityRule(id, stored[id]);
    if (parsed === null) invalid = true;
    rules[id] = parsed ?? R1_INTEGRITY_DEFAULT_RULES[id];
  }
  return Object.freeze({ rules: Object.freeze(rules), invalid: invalid ? 'rules' : 'none' });
}

export type R1IntegrityRulesPatchResult =
  | { readonly ok: true; readonly patch: Readonly<Partial<Record<R1IntegrityRuleId, R1IntegrityRule>>> }
  | { readonly ok: false; readonly field: string };

/** A key that may be echoed in a field path: a short lower snake case word (never free text). */
const ECHOABLE_KEY = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * The path of the first fault in one rule's value (ruling R11):
 * `integrity_rules.<rule_id>.<field>` or `integrity_rules.<rule_id>.thresholds.<name>`, the rule
 * alone when the value is not an object (or the fault has no echoable name).
 */
function rulePath(id: R1IntegrityRuleId, value: unknown): string {
  const base = `integrity_rules.${id}`;
  const parsed = RULE_SCHEMAS[id].safeParse(value);
  if (parsed.success) return base;
  const issue = parsed.error.issues[0];
  if (issue === undefined) return base;
  const segments = issue.path.map(String);
  // An unknown field: zod reports it on its parent with the names it did not recognise.
  if (issue.code === 'unrecognized_keys') {
    const key = (issue as { keys?: unknown }).keys;
    const first = Array.isArray(key) && typeof key[0] === 'string' ? key[0] : null;
    // Echoed only when it is a short snake case word; otherwise the path stops at its parent.
    if (first !== null && ECHOABLE_KEY.test(first)) segments.push(first);
  }
  if (segments.length === 0 || !segments.every((segment) => ECHOABLE_KEY.test(segment))) return base;
  return `${base}.${segments.join('.')}`;
}

/**
 * The admin's partial update (contracts 9.4): an object keyed by rule id, each value a COMPLETE rule.
 * Refused (with the path of the first fault, ruling R11) for anything else: not an object or empty
 * (`integrity_rules`), an unknown rule id (`integrity_rules.<id>` when the id is a short snake case
 * word, else `integrity_rules`), a missing or unknown field or a value out of range
 * (`integrity_rules.<rule_id>.<field>`, `integrity_rules.<rule_id>.thresholds.<name>`).
 */
export function parseR1IntegrityRulesPatch(value: unknown): R1IntegrityRulesPatchResult {
  if (!isPlainObject(value)) return { ok: false, field: 'integrity_rules' };
  const keys = Object.keys(value);
  if (keys.length === 0) return { ok: false, field: 'integrity_rules' };
  const patch: Partial<Record<R1IntegrityRuleId, R1IntegrityRule>> = {};
  for (const key of keys) {
    if (!isR1IntegrityRuleId(key)) {
      return { ok: false, field: ECHOABLE_KEY.test(key) ? `integrity_rules.${key}` : 'integrity_rules' };
    }
    const parsed = parseR1IntegrityRule(key, value[key]);
    if (parsed === null) return { ok: false, field: rulePath(key, value[key]) };
    patch[key] = parsed;
  }
  return { ok: true, patch: Object.freeze(patch) };
}

/**
 * What the watcher receives in bind (contracts 3.1 `rules`): every rule, without the review-only
 * fields the watcher has no use for (`visible_to_reviewers` and `calibrating` stay on the API). The
 * contract's example lists `visible_to_reviewers`, so it is kept; `calibrating` is the API's only.
 */
export function r1IntegrityRulesForWatcher(rules: R1IntegrityRules): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const id of R1_INTEGRITY_RULE_IDS) {
    const { calibrating: _calibrating, ...rest } = rules[id];
    out[id] = { ...rest, thresholds: { ...rest.thresholds } };
  }
  return out;
}

/**
 * Lexy vision PR 3: the PRESENCE rule (face every time), a block of its own. Code-only: never stored
 * in the admin settings, never part of `face_absent` (whose whole-second 5 s, cap and stills stay as
 * they are) and outside `R1_INTEGRITY_RULESET_VERSION`. The watcher runs it on its presence samples
 * (every `interval_ms`) to tell Lexy, about 2 s after the face leaves, that it is gone.
 *   interval_ms          200    100-500, a whole number (the presence sample interval)
 *   absent_s             1.4    1.0-10.0, in steps of 0.1
 *   absent_ratio         1.0    0.5-1.0
 *   min_frame_coverage   0.75   0.1-1.0
 *   end_hits             5      1-20, a whole number, at most end_window
 *   end_window           6      1-20, a whole number
 */
export interface R1LexyPresenceRule {
  readonly interval_ms: number;
  readonly absent_s: number;
  readonly absent_ratio: number;
  readonly min_frame_coverage: number;
  readonly end_hits: number;
  readonly end_window: number;
}

/** The presence rule's bounds (inclusive); `step`: a multiple of it (to a tolerance of 1e-9). */
export const R1_LEXY_PRESENCE_RULE_BOUNDS = deepFreeze({
  interval_ms: { min: 100, max: 500, int: true },
  absent_s: { min: 1, max: 10, step: 0.1 },
  absent_ratio: { min: 0.5, max: 1 },
  min_frame_coverage: { min: 0.1, max: 1 },
  end_hits: { min: 1, max: 20, int: true },
  end_window: { min: 1, max: 20, int: true },
} as const);

const presenceField = (bound: { readonly min: number; readonly max: number; readonly int?: boolean; readonly step?: number }) =>
  z.number().refine((value) => Number.isFinite(value) && value >= bound.min && value <= bound.max
    && (bound.int !== true || Number.isInteger(value))
    && (bound.step === undefined || Math.abs(value / bound.step - Math.round(value / bound.step)) < 1e-9), { message: 'out_of_range' });

const presenceRuleSchema = z
  .object({
    interval_ms: presenceField(R1_LEXY_PRESENCE_RULE_BOUNDS.interval_ms),
    absent_s: presenceField(R1_LEXY_PRESENCE_RULE_BOUNDS.absent_s),
    absent_ratio: presenceField(R1_LEXY_PRESENCE_RULE_BOUNDS.absent_ratio),
    min_frame_coverage: presenceField(R1_LEXY_PRESENCE_RULE_BOUNDS.min_frame_coverage),
    end_hits: presenceField(R1_LEXY_PRESENCE_RULE_BOUNDS.end_hits),
    end_window: presenceField(R1_LEXY_PRESENCE_RULE_BOUNDS.end_window),
  })
  .strict()
  .refine((value) => value.end_hits <= value.end_window, { path: ['end_hits'] });

/** A presence rule within its bounds, or null. Pure. */
export function parseR1LexyPresenceRule(value: unknown): R1LexyPresenceRule | null {
  const parsed = presenceRuleSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const R1_LEXY_PRESENCE_RULE: R1LexyPresenceRule = deepFreeze({
  interval_ms: 200,
  absent_s: 1.4,
  absent_ratio: 1.0,
  min_frame_coverage: 0.75,
  end_hits: 5,
  end_window: 6,
});

/**
 * Lexy identity speaks (A0): the IDENTITY rule, the numbers of the watcher's live identity checks
 * (face, voice, lips) and of its guarded voice enrolment, sent in the bind's `identity.rule` while any
 * identity mode is not off. Code-only, like the presence rule: never stored in the admin settings,
 * never part of a rule's thresholds, outside `R1_INTEGRITY_RULESET_VERSION` (which stays
 * `r1-integrity-v1`) and outside the stored `integrity_rules` schema. The watcher ignores a key it does
 * not know and takes its own copy of the same default for one that is missing. Numbers only.
 *   lip_window_s / lip_min_voiced_s          10 / 6     the live lip rule's window and voiced floor
 *   lip_max_ratio / lip_min_coverage         0.10 / 0.5 opens at or below this moving ratio
 *   lip_min_face_px                          120        a measured face at least this tall
 *   lip_clear_voiced_s / lip_clear_ratio     4 / 0.35   closes after this much moving speech
 *   face_slot_ms / face_enrol_slot_ms        3000 / 5000 face check slots (after / during enrolment)
 *   face_sim / face_bad / face_clear         0.30 / 3 / 2
 *   voice_sim / voice_min_net_s / voice_bad_share / voice_min_checks   0.30 / 9 / 0.6 / 4
 *   voice_corr_checks / voice_corr_bad       3 / 2      the corroborated fast path
 *   voice_clear_net_s / voice_clear_share    6 / 0.8
 *   enrol_lock_s / enrol_min_s / enrol_min_windows   20 / 12 / 8
 *   enrol_trim / enrol_lip_ratio / enrol_lip_coverage   0.15 / 0.40 / 0.6
 *   enrol_late_s                             240
 *   adapt_net_s / adapt_max                  9 / 2
 *   settle_cap_ms / max_window_span_ms       3000 / 4500
 */
export interface R1LexyIdentityRule {
  readonly lip_window_s: number;
  readonly lip_min_voiced_s: number;
  readonly lip_max_ratio: number;
  readonly lip_min_coverage: number;
  readonly lip_min_face_px: number;
  readonly lip_clear_voiced_s: number;
  readonly lip_clear_ratio: number;
  readonly face_slot_ms: number;
  readonly face_enrol_slot_ms: number;
  readonly face_sim: number;
  readonly face_bad: number;
  readonly face_clear: number;
  readonly voice_sim: number;
  readonly voice_min_net_s: number;
  readonly voice_bad_share: number;
  readonly voice_min_checks: number;
  readonly voice_corr_checks: number;
  readonly voice_corr_bad: number;
  readonly voice_clear_net_s: number;
  readonly voice_clear_share: number;
  readonly enrol_lock_s: number;
  readonly enrol_min_s: number;
  readonly enrol_min_windows: number;
  readonly enrol_trim: number;
  readonly enrol_lip_ratio: number;
  readonly enrol_lip_coverage: number;
  readonly enrol_late_s: number;
  readonly adapt_net_s: number;
  readonly adapt_max: number;
  readonly settle_cap_ms: number;
  readonly max_window_span_ms: number;
}

/** The identity rule's bounds (inclusive); `int`: a whole number. */
export const R1_LEXY_IDENTITY_RULE_BOUNDS = deepFreeze({
  lip_window_s: { min: 4, max: 30 },
  lip_min_voiced_s: { min: 2, max: 30 },
  lip_max_ratio: { min: 0, max: 0.5 },
  lip_min_coverage: { min: 0.1, max: 1 },
  lip_min_face_px: { min: 40, max: 480, int: true },
  lip_clear_voiced_s: { min: 1, max: 30 },
  lip_clear_ratio: { min: 0.05, max: 1 },
  face_slot_ms: { min: 1000, max: 30000, int: true },
  face_enrol_slot_ms: { min: 1000, max: 30000, int: true },
  face_sim: { min: 0, max: 1 },
  face_bad: { min: 1, max: 20, int: true },
  face_clear: { min: 1, max: 20, int: true },
  voice_sim: { min: 0, max: 1 },
  voice_min_net_s: { min: 3, max: 60 },
  voice_bad_share: { min: 0.1, max: 1 },
  voice_min_checks: { min: 1, max: 50, int: true },
  voice_corr_checks: { min: 1, max: 20, int: true },
  voice_corr_bad: { min: 1, max: 20, int: true },
  voice_clear_net_s: { min: 1, max: 60 },
  voice_clear_share: { min: 0.1, max: 1 },
  enrol_lock_s: { min: 5, max: 120 },
  enrol_min_s: { min: 3, max: 120 },
  enrol_min_windows: { min: 1, max: 100, int: true },
  enrol_trim: { min: 0, max: 1 },
  enrol_lip_ratio: { min: 0, max: 1 },
  enrol_lip_coverage: { min: 0, max: 1 },
  enrol_late_s: { min: 30, max: 900, int: true },
  adapt_net_s: { min: 3, max: 60 },
  adapt_max: { min: 0, max: 5, int: true },
  settle_cap_ms: { min: 500, max: 10000, int: true },
  max_window_span_ms: { min: 1000, max: 30000, int: true },
} as const);

export const R1_LEXY_IDENTITY_RULE_KEYS = Object.freeze(Object.keys(R1_LEXY_IDENTITY_RULE_BOUNDS) as (keyof R1LexyIdentityRule)[]);

const identityRuleSchema = z
  .object(Object.fromEntries(R1_LEXY_IDENTITY_RULE_KEYS.map((key) => [key, presenceField(R1_LEXY_IDENTITY_RULE_BOUNDS[key])])) as
    Record<keyof R1LexyIdentityRule, ReturnType<typeof presenceField>>)
  .strict()
  .refine((value) => value.lip_min_voiced_s <= value.lip_window_s, { path: ['lip_min_voiced_s'] })
  .refine((value) => value.voice_corr_bad <= value.voice_corr_checks, { path: ['voice_corr_bad'] })
  .refine((value) => value.enrol_min_s <= value.enrol_lock_s, { path: ['enrol_min_s'] });

/** An identity rule within its bounds, or null. Pure. */
export function parseR1LexyIdentityRule(value: unknown): R1LexyIdentityRule | null {
  const parsed = identityRuleSchema.safeParse(value);
  return parsed.success ? (parsed.data as R1LexyIdentityRule) : null;
}

export const R1_LEXY_IDENTITY_RULE: R1LexyIdentityRule = deepFreeze({
  lip_window_s: 10,
  lip_min_voiced_s: 6,
  lip_max_ratio: 0.1,
  lip_min_coverage: 0.5,
  lip_min_face_px: 120,
  lip_clear_voiced_s: 4,
  lip_clear_ratio: 0.35,
  face_slot_ms: 3000,
  face_enrol_slot_ms: 5000,
  face_sim: 0.3,
  face_bad: 3,
  face_clear: 2,
  voice_sim: 0.3,
  voice_min_net_s: 9,
  voice_bad_share: 0.6,
  voice_min_checks: 4,
  voice_corr_checks: 3,
  voice_corr_bad: 2,
  voice_clear_net_s: 6,
  voice_clear_share: 0.8,
  enrol_lock_s: 20,
  enrol_min_s: 12,
  enrol_min_windows: 8,
  enrol_trim: 0.15,
  enrol_lip_ratio: 0.4,
  enrol_lip_coverage: 0.6,
  enrol_late_s: 240,
  adapt_net_s: 9,
  adapt_max: 2,
  settle_cap_ms: 3000,
  max_window_span_ms: 4500,
});
