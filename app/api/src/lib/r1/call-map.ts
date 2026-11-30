/** S02 historical mode envelope, S06 complete call map. Pure, independent of current rollout
 * flags. Only authenticated, session-bound admin rows may be passed here. The worker serializer
 * is `staged_call_map` (app/voice-livekit/r1_stages.py); both sides are pinned by
 * __tests__/fixtures/r1-staged-call-map.json. A map claims `complete` only when the worker
 * finalized it with every summary section; `complete` never means every objection resolved.
 */
// The CURRENT staged content pair, the one today's worker pins. Keep these two lines exactly in this
// form: the worker contract test (app/voice-livekit/tests/test_r1_staged_contract.py) reads their text.
export const STAGED_CONTENT_SHA256 = '40b5c1fd3273b08b0db89171b7ceeead46769bb058cfbf6861e38447ed033e64';
export const STAGED_CONTENT_VERSION = 'r1-content-v64+40b5c1fd3273';

/** One staged content revision as the worker pins it in `session_facts.pins`. */
export interface R1StagedContentPin {
  readonly content_version: string;
  readonly content_sha256: string;
}
/**
 * APPEND-ONLY. Every staged content pair whose maps this API still parses, reviews and scores, oldest
 * first; the current pair is always listed too. Without it, the next content release would turn every
 * earlier staged attempt into "call map unavailable" on the HR review page (stages, hints and the red
 * flags for HR gone) and its second score into `staged_map_invalid`.
 *
 * Add the new pair here in the same change that moves the two constants above (never edit or remove an
 * entry), with a frozen copy of that revision's fixture, `__tests__/fixtures/r1-staged-call-map.v<N>.json`,
 * which r1-staged-content-history.test.ts parses for ever. A pair is accepted only while its maps keep
 * the same meaning: a change to the map schema, an event's meaning or a score reader bumps `schema` or
 * the reader version instead of being admitted here.
 */
export const R1_STAGED_CONTENT_HISTORY: ReadonlyArray<R1StagedContentPin> = Object.freeze([
  Object.freeze({ content_version: 'r1-content-v64+40b5c1fd3273',
    content_sha256: '40b5c1fd3273b08b0db89171b7ceeead46769bb058cfbf6861e38447ed033e64' }),
]);
/**
 * Superseded pre-live (dark) staged revisions that never ran for a candidate. They are never accepted:
 * a row carrying one only proves the session ran staged, so it fails closed instead of reading as
 * legacy. Kept apart from the accepted history on purpose: these entries are partial (a digest or a
 * revision number only) and must never become acceptable by an edit to the list above.
 */
const R1_STAGED_CONTENT_SUPERSEDED = Object.freeze({
  content_sha256: Object.freeze([
    '2255c65deed0b9576d53736377b2ea34ff617f862bb3982bbfe9f7b00a06d44b',
    '8c9a1025692c39fe34c6cc03c5fc69304a935b50f4112aea7419dff816cfcc58',
  ]),
  revisions: Object.freeze([56, 57, 58]),
});
/** Which staged pairs a parse accepts. Production uses `R1_STAGED_CONTENT`; tests inject a later current pair. */
export interface R1StagedContentRegistry {
  readonly current: R1StagedContentPin;
  readonly history: ReadonlyArray<R1StagedContentPin>;
}
export const R1_STAGED_CONTENT: R1StagedContentRegistry = Object.freeze({
  current: Object.freeze({ content_version: STAGED_CONTENT_VERSION, content_sha256: STAGED_CONTENT_SHA256 }),
  history: R1_STAGED_CONTENT_HISTORY,
});
const revisionOf = (version: unknown): number | null => {
  const m = typeof version === 'string' ? /^r1-content-v(\d+)\+/.exec(version) : null;
  return m ? Number(m[1]) : null;
};
/** The accepted pair these pins name exactly (current or registered history), else null. */
export function knownStagedPins(pins: unknown, registry: R1StagedContentRegistry = R1_STAGED_CONTENT): R1StagedContentPin | null {
  if (!object(pins)) return null;
  return [registry.current, ...registry.history].find(pair => pins.content_sha256 === pair.content_sha256
    && pins.content_version === pair.content_version) ?? null;
}
/** Pins that identify a staged runtime (accepted or superseded), even when the mode field was lost. */
function stagedPinsMarker(pins: unknown, registry: R1StagedContentRegistry): boolean {
  if (!object(pins)) return false;
  const accepted = [registry.current, ...registry.history];
  return accepted.some(pair => pins.content_sha256 === pair.content_sha256 || pins.content_version === pair.content_version)
    || R1_STAGED_CONTENT_SUPERSEDED.content_sha256.includes(pins.content_sha256 as string)
    || R1_STAGED_CONTENT_SUPERSEDED.revisions.includes(revisionOf(pins.content_version) ?? -1);
}
export type R1RoleplayMode = 'legacy' | 'staged_v1';
export const R1_STAGE_IDS = ['discovery', 'time', 'value', 'pricing', 'decision_close', 'finish'] as const;
export type R1StageId = typeof R1_STAGE_IDS[number];
export const R1_CALL_MAP_EVENT_KINDS = [
  'stage_entered', 'stage_exited', 'fact_probed', 'fact_revealed', 'hint_delivered',
  'objection_surface', 'objection_test', 'answer_classified', 'objection_resolved',
  'pricing_branch_selected', 'price_parked', 'red_flag', 'enrol_asked', 'enrolment_outcome',
] as const;
export type R1CallMapEventKind = typeof R1_CALL_MAP_EVENT_KINDS[number];
export interface R1CallMapEvent {
  readonly seq: number;
  readonly kind: R1CallMapEventKind;
  readonly stage_id: R1StageId;
  readonly r_sec: number;
  readonly s_sec: number;
  readonly turn_index: number | null;
  readonly [key: string]: unknown;
}
export const R1_FACT_IDS = ['time', 'value', 'funding', 'decision'] as const;
export type R1FactId = typeof R1_FACT_IDS[number];
export type R1FamilyId = 'F1' | 'F2' | 'F3' | 'F4';
/** Families in stage order, with the fact and stage each one belongs to. */
export const R1_STAGED_FAMILIES: ReadonlyArray<{ family_id: R1FamilyId; fact_id: R1FactId; stage_id: R1StageId }> = [
  { family_id: 'F2', fact_id: 'time', stage_id: 'time' },
  { family_id: 'F3', fact_id: 'value', stage_id: 'value' },
  { family_id: 'F1', fact_id: 'funding', stage_id: 'pricing' },
  { family_id: 'F4', fact_id: 'decision', stage_id: 'decision_close' },
];
export const R1_STAGED_MOVE_IDS = ['F2-PRIMARY', 'F2-PUSH', 'F3-PRIMARY', 'F3-PUSH',
  'F1-ANCHOR', 'F1-COUNTER', 'F4-PRIMARY', 'F4-PUSH'] as const;
export type R1StagedMoveId = typeof R1_STAGED_MOVE_IDS[number];
export type R1ExitReason = 'evidence' | 'budget' | 'clock' | 'candidate_end' | 'system_end';
export type R1StagedOutcome = 'enrolled' | 'conditional_enrolment' | 'callback_only' | 'not_enrolled' | 'not_reached';
export type R1StagedConditionId = 'offer_confirmation' | 'payment_schedule' | 'study_plan'
  | 'decision_discussion' | 'details_confirmation';
export type R1AnswerFit = 'tailored' | 'generic' | 'not_answered' | 'unknown';
/**
 * APPEND-ONLY. The deterministic worker reader versions the API accepts for `score_evidence`, oldest
 * first. 'm037-s06-r2' tightens the pricing-feasibility and follow-through readers with the same fields
 * and schema. A map scored by an older reader keeps its own evidence; an unknown version is unsupported.
 */
export const R1_SCORE_READER_VERSIONS: ReadonlyArray<string> = Object.freeze(['m037-s06-r1', 'm037-s06-r2']);
export const R1_SCORE_EVIDENCE_KEYS = ['pricing_path', 'pricing_feasibility', 'follow_through', 'decision_constraint'] as const;
export type R1ScoreEvidenceKey = typeof R1_SCORE_EVIDENCE_KEYS[number];

/** One of the eight scripted objection moves: frozen deadline, audible delivery, response. */
export interface R1CallMapMove {
  readonly move_id: R1StagedMoveId;
  readonly family_id: R1FamilyId;
  /** The frozen latest-delivery R, seconds. Slip is recomputed as max(0, delivered_r - deadline_r). */
  readonly deadline_r: number;
  readonly enabled_r: number | null;
  readonly delivered_r: number | null;
  /** The learner transcript row that delivered it. */
  readonly turn_index: number | null;
  /** The first substantive candidate row after it. */
  readonly response_turn_index: number | null;
  readonly miss_reason: null | 'clock' | 'not_reached' | 'not_delivered';
}
export interface R1CallMapFactSummary {
  readonly fact_id: R1FactId;
  /** Learner row of the first cue (hint, reveal, surface or test). */
  readonly first_cue_turn_index: number | null;
  readonly cue_kind: 'hint' | 'reveal' | 'surface' | 'test' | null;
  /** Candidate row of the first question about this fact. */
  readonly first_probe_turn_index: number | null;
  /** Learner row where the full fact (or the strongest hint) was first spoken. */
  readonly first_reveal_turn_index: number | null;
  readonly max_hint_strength: 0 | 1 | 2 | 3;
  readonly hinted_before_probe: boolean;
  readonly discovery_source: 'unprompted' | 'after_hint' | 'after_reveal' | 'volunteered' | 'not_reached';
}
export interface R1CallMapObjectionSummary {
  readonly family_id: R1FamilyId;
  readonly fact_id: R1FactId;
  readonly stage_id: R1StageId;
  readonly surface_turn_index: number | null;
  readonly test_turn_index: number | null;
  /** Candidate row of the answer that decided `fit` (the repair, when there was one). */
  readonly answer_turn_index: number | null;
  readonly fit: R1AnswerFit;
  readonly source: 'rule' | 'judge' | null;
  readonly opportunities: number;
  readonly resolved: boolean;
  readonly exit_reason: R1ExitReason | null;
}
export interface R1CallMapScoreEvidence {
  readonly status: 'met' | 'absent' | 'unknown';
  /** Candidate rows; at most 8. */
  readonly turn_indices: readonly number[];
  readonly source: 'rule' | 'judge';
  readonly reader_version: string;
}
export interface R1CallMapEnrolment {
  readonly outcome: R1StagedOutcome;
  readonly reason: null | 'barely_engaged' | 'insufficient_opportunity' | 'no_enrol_ask' | 'outcome_cut_off';
  readonly condition_ids: readonly R1StagedConditionId[];
  readonly condition_id: R1StagedConditionId | null;
  /** Candidate row of the genuine enrolment ask. */
  readonly ask_turn_index: number | null;
  /** Learner row of the spoken outcome line. */
  readonly spoken_turn_index: number | null;
}
export interface R1CallMapJudge {
  readonly requested: number;
  readonly applied: number;
  readonly report_only: number;
  readonly unsure: number;
  readonly timed_out: number;
}
export interface R1CallMap {
  readonly schema: 1;
  readonly mode: 'staged_v1';
  readonly content_version: string;
  /** Finalized with every section below; a startup marker is never complete. */
  readonly complete: boolean;
  /** Required evidence could not fit the 160-event / 24 KiB bound: no second score. */
  readonly truncated: boolean;
  readonly events: readonly R1CallMapEvent[];
  // S06 sections: all present when `complete`; absent on the startup marker.
  readonly budget?: { readonly pickup_s: number; readonly usable_r: number };
  readonly unreached_stages?: readonly R1StageId[];
  readonly moves?: readonly R1CallMapMove[];
  readonly fact_summary?: readonly R1CallMapFactSummary[];
  readonly objection_summary?: readonly R1CallMapObjectionSummary[];
  readonly score_evidence?: Readonly<Record<R1ScoreEvidenceKey, R1CallMapScoreEvidence>>;
  readonly enrolment?: R1CallMapEnrolment;
  readonly judge?: R1CallMapJudge;
  /** Documented aggregation of repeated diagnostics (exact counts), not lost evidence. */
  readonly overflow_counts?: Readonly<Record<string, number>>;
}
export interface R1ModeRow {
  readonly session_id: string;
  readonly event_type: string;
  readonly payload: unknown;
}
export interface R1ParsedCallMap {
  readonly mode: R1RoleplayMode;
  /** `complete`: a finalized worker map with every section; `incomplete`: staged, no final map. */
  readonly status: 'legacy' | 'incomplete' | 'complete' | 'invalid';
  readonly map: R1CallMap | null;
}
type ObjectValue = Record<string, unknown>;
const object = (v: unknown): v is ObjectValue => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (v: ObjectValue, k: string): boolean => Object.prototype.hasOwnProperty.call(v, k);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const index = (v: unknown): v is number => finite(v) && Number.isSafeInteger(v);
const nullableIndex = (v: unknown): boolean => v === null || index(v);
const label = (...values: readonly string[]) => (v: unknown): boolean => typeof v === 'string' && values.includes(v);
const stage = label(...R1_STAGE_IDS);
const family = label('F1', 'F2', 'F3', 'F4');
const fact = label('time', 'value', 'funding', 'decision');
const span = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2
  && index(v[0]) && index(v[1]) && v[1] > v[0];
const bool = (v: unknown): boolean => typeof v === 'boolean';
const arrayOf = (check: (v: unknown) => boolean) => (v: unknown): boolean => Array.isArray(v) && v.every(check);
const outcome = label('enrolled', 'conditional_enrolment', 'callback_only', 'not_enrolled', 'not_reached');
const condition = label('offer_confirmation', 'payment_schedule', 'study_plan', 'decision_discussion', 'details_confirmation');

// Each event has a closed field set. No candidate/learner text or judge output
// can be smuggled into an otherwise valid map. Later slices extend typed fields.
const fields: Record<R1CallMapEventKind, Record<string, (v: unknown) => boolean>> = {
  stage_entered: {},
  stage_exited: { exit_reason: label('evidence', 'budget', 'clock', 'candidate_end', 'system_end') },
  fact_probed: { fact_id: fact, evidence_span: span },
  fact_revealed: { fact_id: fact },
  hint_delivered: { fact_id: fact, strength: (v) => v === 1 || v === 2 || v === 3 },
  objection_surface: { family_id: family, fact_id: fact },
  objection_test: { family_id: family, fact_id: fact },
  answer_classified: { family_id: family, fact_id: fact, evidence_span: span,
    fit: label('tailored', 'generic', 'not_answered', 'unknown'), source: label('rule', 'judge'),
    behavior_applied: bool, status: label('unsure', 'timeout', 'not_requested', 'stale', 'invalid') },
  objection_resolved: { family_id: family, fact_id: fact, answer_turn_index: index },
  pricing_branch_selected: { branch: label('emi', 'upfront_reassurance', 'clarify'),
    fact_ids: arrayOf(fact), evidence_turn_indices: arrayOf(index) },
  price_parked: { reply_turn_index: nullableIndex, parking_spoken: bool },
  red_flag: { code: label('off_deck_price', 'job_guarantee', 'refund_promise', 'free_perk', 'invented_statistic', 'unsupported_offer'),
    source: label('rule'), evidence_span: span, certainty: label('deck_conflict', 'review_needed') },
  enrol_asked: { evidence_span: span },
  enrolment_outcome: { outcome, condition_ids: arrayOf(condition),
    reason: label('barely_engaged', 'insufficient_opportunity', 'no_enrol_ask', 'outcome_cut_off') },
};
const optional = new Set(['evidence_span', 'status', 'reason']);
const base = ['seq', 'kind', 'stage_id', 'r_sec', 's_sec', 'turn_index'];
function validEvent(v: unknown, previous: number): v is R1CallMapEvent {
  if (!object(v) || !index(v.seq) || v.seq <= previous || !stage(v.stage_id)
    || !finite(v.r_sec) || !finite(v.s_sec) || !nullableIndex(v.turn_index)
    || !label(...R1_CALL_MAP_EVENT_KINDS)(v.kind)) return false;
  const extra = fields[v.kind as R1CallMapEventKind];
  if (Object.keys(v).some(k => !base.includes(k) && !own(extra, k))) return false;
  if (!Object.entries(extra).every(([k, check]) => !own(v, k) ? optional.has(k) : check(v[k]))) return false;
  if (v.kind === 'answer_classified' && (v.fit === 'unknown') !== own(v, 'status')) return false;
  if (v.kind === 'answer_classified' && v.fit === 'unknown' && v.behavior_applied !== false) return false;
  if (v.kind === 'price_parked' && v.parking_spoken === true && v.reply_turn_index === null) return false;
  return true;
}
function atOrAfter(event: R1CallMapEvent, boundary: R1CallMapEvent): boolean {
  return event.r_sec >= boundary.r_sec && event.s_sec >= boundary.s_sec
    && (event.turn_index === null || boundary.turn_index === null || event.turn_index >= boundary.turn_index);
}
const nullable = (check: (v: unknown) => boolean) => (v: unknown): boolean => v === null || check(v);
const count = (v: unknown): boolean => index(v);
/** A closed object: exactly these keys, each passing its check. */
const shape = (checks: Record<string, (v: unknown) => boolean>) => (v: unknown): boolean =>
  object(v) && Object.keys(v).length === Object.keys(checks).length
  && Object.entries(checks).every(([k, check]) => own(v, k) && check(v[k]));
const moveId = label(...R1_STAGED_MOVE_IDS);
const exitReason = label('evidence', 'budget', 'clock', 'candidate_end', 'system_end');
const outcomeReason = label('barely_engaged', 'insufficient_opportunity', 'no_enrol_ask', 'outcome_cut_off');
const SECTION_CHECKS: Record<string, (v: unknown) => boolean> = {
  budget: shape({ pickup_s: finite, usable_r: finite }),
  unreached_stages: (v) => arrayOf(stage)(v) && new Set(v as string[]).size === (v as string[]).length,
  moves: arrayOf(shape({
    move_id: moveId, family_id: family, deadline_r: finite, enabled_r: nullable(finite),
    delivered_r: nullable(finite), turn_index: nullableIndex, response_turn_index: nullableIndex,
    miss_reason: nullable(label('clock', 'not_reached', 'not_delivered')),
  })),
  fact_summary: arrayOf(shape({
    fact_id: fact, first_cue_turn_index: nullableIndex, cue_kind: nullable(label('hint', 'reveal', 'surface', 'test')),
    first_probe_turn_index: nullableIndex, first_reveal_turn_index: nullableIndex,
    max_hint_strength: (v) => v === 0 || v === 1 || v === 2 || v === 3, hinted_before_probe: bool,
    discovery_source: label('unprompted', 'after_hint', 'after_reveal', 'volunteered', 'not_reached'),
  })),
  objection_summary: arrayOf(shape({
    family_id: family, fact_id: fact, stage_id: stage, surface_turn_index: nullableIndex,
    test_turn_index: nullableIndex, answer_turn_index: nullableIndex,
    fit: label('tailored', 'generic', 'not_answered', 'unknown'), source: nullable(label('rule', 'judge')),
    opportunities: count, resolved: bool, exit_reason: nullable(exitReason),
  })),
  score_evidence: shape(Object.fromEntries(R1_SCORE_EVIDENCE_KEYS.map(key => [key, shape({
    status: label('met', 'absent', 'unknown'),
    turn_indices: (v) => arrayOf(index)(v) && (v as unknown[]).length <= 8,
    source: label('rule', 'judge'), reader_version: (v) => typeof v === 'string' && v.length <= 32,
  })]))),
  enrolment: shape({
    outcome, reason: nullable(outcomeReason), condition_ids: arrayOf(condition),
    condition_id: nullable(condition), ask_turn_index: nullableIndex, spoken_turn_index: nullableIndex,
  }),
  judge: shape({ requested: count, applied: count, report_only: count, unsure: count, timed_out: count }),
  overflow_counts: (v) => object(v) && Object.keys(v).length <= 32
    && Object.entries(v).every(([k, n]) => /^[a-z_]{1,40}$/.test(k) && count(n)),
};
const BASE_KEYS = ['schema', 'mode', 'content_version', 'complete', 'truncated', 'events'];

/** A finalized map must account for every stage, fact, family and move exactly once. */
function completeSections(v: ObjectValue, entered: ReadonlySet<R1StageId>, open: R1StageId | null): boolean {
  if (!Object.keys(SECTION_CHECKS).every(k => own(v, k)) || open !== null) return false;
  const unreached = v.unreached_stages as R1StageId[];
  if (R1_STAGE_IDS.some(s => entered.has(s) === unreached.includes(s))) return false;
  const ids = (rows: unknown, key: string) => (rows as ObjectValue[]).map(row => row[key]);
  return JSON.stringify(ids(v.fact_summary, 'fact_id')) === JSON.stringify(R1_FACT_IDS)
    && JSON.stringify(ids(v.objection_summary, 'family_id')) === JSON.stringify(R1_STAGED_FAMILIES.map(f => f.family_id))
    && (v.objection_summary as ObjectValue[]).every((row, i) => row.fact_id === R1_STAGED_FAMILIES[i].fact_id
      && row.stage_id === R1_STAGED_FAMILIES[i].stage_id)
    && JSON.stringify(ids(v.moves, 'move_id')) === JSON.stringify(R1_STAGED_MOVE_IDS)
    && (v.moves as ObjectValue[]).every(move => move.family_id === String(move.move_id).slice(0, 2));
}

/** `contentVersion`: the accepted pair of the row that carried this map; a map must name its own row's pair. */
function parseMap(v: unknown, contentVersion: string): R1CallMap | null {
  if (!object(v)) return null;
  try { if (Buffer.byteLength(JSON.stringify(v), 'utf8') > 24 * 1024) return null; } catch { return null; }
  if (Object.keys(v).some(k => !BASE_KEYS.includes(k) && !own(SECTION_CHECKS, k))
    || v.schema !== 1 || v.mode !== 'staged_v1' || v.content_version !== contentVersion
    || typeof v.complete !== 'boolean' || typeof v.truncated !== 'boolean' || !Array.isArray(v.events) || v.events.length > 160) return null;
  if (!Object.entries(SECTION_CHECKS).every(([k, check]) => !own(v, k) || check(v[k]))) return null;
  let previous = 0;
  let lastStage = -1;
  let openStage: R1StageId | null = null;
  let lastExit: R1CallMapEvent | null = null;
  const intervals = new Map<R1StageId, { entered: R1CallMapEvent; exited?: R1CallMapEvent }>();
  for (const event of v.events) {
    if (!validEvent(event, previous)) return null;
    if (event.kind === 'stage_entered') {
      const position = R1_STAGE_IDS.indexOf(event.stage_id);
      if (openStage !== null || position !== lastStage + 1 || (lastExit && !atOrAfter(event, lastExit))) return null;
      lastStage = position;
      openStage = event.stage_id;
      intervals.set(event.stage_id, { entered: event });
    } else if (event.kind === 'stage_exited') {
      if (openStage !== event.stage_id) return null;
      intervals.get(event.stage_id)!.exited = event;
      lastExit = event;
      openStage = null;
    }
    if (!intervals.has(event.stage_id)) return null;
    previous = event.seq;
  }
  // Async judge observations may arrive after their stage exits. Validate their
  // source clocks/index against that interval, rather than the current stage.
  for (const event of v.events as R1CallMapEvent[]) {
    const interval = intervals.get(event.stage_id)!;
    if (!atOrAfter(event, interval.entered) || (interval.exited && !atOrAfter(interval.exited, event))) return null;
  }
  if (v.complete === true && !completeSections(v, new Set(intervals.keys()), openStage)) return null;
  return v as unknown as R1CallMap;
}

function sameEvent(a: R1CallMapEvent, b: R1CallMapEvent): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => own(b, k) && JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

/**
 * Invalid mode evidence is never silently reinterpreted as a legacy session. A staged row is accepted
 * only under a registered content pair (`R1_STAGED_CONTENT_HISTORY`), every staged row of one attempt
 * carries the same pair, and its map names that pair. `content` is a test seam; production passes none.
 */
export function parseR1CallMap(rows: readonly R1ModeRow[], sessionId: string,
  content: R1StagedContentRegistry = R1_STAGED_CONTENT): R1ParsedCallMap {
  // Inspect identity before filtering envelope rows: a lost mode field must not
  // turn a known staged runtime into legacy, nor hide conflicting later pins.
  let marked = rows.some(row => row.event_type === 'session_facts' && object(row.payload)
    && (own(row.payload, 'call_map') || (own(row.payload, 'roleplay_mode') && row.payload.roleplay_mode !== 'legacy')
      || stagedPinsMarker(row.payload.pins, content)));
  let invalid = false;
  let legacy = false;
  let map: R1CallMap | null = null;
  let pair: R1StagedContentPin | null = null;
  for (const row of rows) {
    if (row.event_type !== 'session_facts' || !object(row.payload)) continue;
    const p = row.payload;
    if (!own(p, 'roleplay_mode') && !own(p, 'call_map')) {
      if (marked && own(p, 'pins')) invalid = true;
      continue;
    }
    if (p.roleplay_mode === 'legacy' && !own(p, 'call_map')) {
      legacy = true;
      if (row.session_id !== sessionId) invalid = true;
      continue;
    }
    marked = true;
    if (row.session_id !== sessionId || p.roleplay_mode !== 'staged_v1') { invalid = true; continue; }
    if (p.origin === 'api_context' && !own(p, 'pins') && !own(p, 'call_map')) continue;
    const known = knownStagedPins(p.pins, content);
    // One attempt, one content pair: a later row on another (even registered) pair is invalid.
    if (!known || (pair && (pair.content_version !== known.content_version
      || pair.content_sha256 !== known.content_sha256))) { invalid = true; continue; }
    pair = known;
    const parsed = parseMap(p.call_map, known.content_version);
    if (!parsed) invalid = true;
    else if (!map) map = parsed;
    else {
      // Retries can append an older startup/snapshot after a newer one. Preserve
      // the longest compatible history; different evidence for a seq is invalid.
      const shared = Math.min(map.events.length, parsed.events.length);
      if (!map.events.slice(0, shared).every((event, i) => sameEvent(event, parsed.events[i]))) invalid = true;
      else if (map.complete && parsed.complete) {
        // A retried final post repeats the same map; two different final maps are invalid.
        if (JSON.stringify(map) !== JSON.stringify(parsed)) invalid = true;
      } else {
        // A finalized map wins over any startup/progress snapshot of the same history.
        const selected: R1CallMap = parsed.complete ? parsed : map.complete ? map
          : parsed.events.length > map.events.length ? parsed : map;
        map = selected.complete ? selected : { ...selected, truncated: map.truncated || parsed.truncated };
      }
    }
  }
  if (invalid || (marked && legacy)) return { mode: 'staged_v1', status: 'invalid', map: null };
  return marked ? { mode: 'staged_v1', status: map?.complete ? 'complete' : 'incomplete', map }
    : { mode: 'legacy', status: 'legacy', map: null };
}

/** Transcript rows the worker's spoken staged outcome lines were written to (scorer masks). */
export function r1SpokenOutcomeTurns(map: R1CallMap | null): number[] {
  if (!map) return [];
  const turns = new Set<number>();
  if (map.enrolment?.spoken_turn_index != null) turns.add(map.enrolment.spoken_turn_index);
  for (const event of map.events) {
    if (event.kind === 'enrolment_outcome' && event.turn_index !== null) turns.add(event.turn_index);
  }
  return [...turns].sort((a, b) => a - b);
}

/** Startup seam for a readiness-gated /context route. It has NO production caller: S09 shipped the
 * worker's acknowledged startup marker instead (written before anything is spoken), which already
 * keeps a staged session from reading as legacy. Kept, tested, for a later /context wiring. Store
 * reads/writes must be bound to the authenticated session. Identical concurrent markers are
 * harmless; sequential retries do not append.
 */
export interface R1ModeStore {
  read(): Promise<readonly R1ModeRow[]>;
  append(payload: Record<string, unknown>): Promise<void>;
}
export async function persistR1ExpectedMode(store: R1ModeStore, sessionId: string): Promise<{ roleplay_mode: 'staged_v1' }> {
  const rows = await store.read();
  const parsed = parseR1CallMap(rows, sessionId);
  const legacyRuntime = rows.some(r => r.event_type === 'session_facts' && object(r.payload)
    && (r.payload.roleplay_mode === 'legacy'
      || (!own(r.payload, 'roleplay_mode') && !own(r.payload, 'call_map') && own(r.payload, 'pins'))));
  if (parsed.status === 'invalid' || legacyRuntime) throw new Error('r1_mode_conflict');
  if (!rows.some(r => r.session_id === sessionId && r.event_type === 'session_facts'
    && object(r.payload) && r.payload.roleplay_mode === 'staged_v1' && r.payload.origin === 'api_context')) {
    await store.append({ roleplay_mode: 'staged_v1', origin: 'api_context' });
  }
  return { roleplay_mode: 'staged_v1' };
}

export interface R1RawEvidenceTurn {
  readonly session_id: string;
  readonly turn_index: number;
  readonly speaker: string;
  readonly phase: string | null;
  readonly text: string;
}
/** Code-point, end-exclusive offsets into the original unmasked transcript.
 * Ambiguous duplicate indexes, wrong speakers/phases and malformed spans fail closed.
 */
export function resolveR1EvidenceSpan(ref: { turn_index: number; evidence_span: readonly number[] },
  turns: readonly R1RawEvidenceTurn[], sessionId: string): string | null {
  if (!index(ref.turn_index) || !span(ref.evidence_span)) return null;
  const matches = turns.filter(t => t.session_id === sessionId && t.turn_index === ref.turn_index);
  if (matches.length !== 1 || matches[0].speaker !== 'candidate' || matches[0].phase !== 'roleplay') return null;
  const points = Array.from(matches[0].text);
  const [start, end] = ref.evidence_span;
  if (end > points.length) return null;
  return points.slice(start, end).join('');
}

// ------------------------------------------------------------------------- S06 review projection
export const R1_CALL_MAP_QUOTE_MAX_CHARS = 240;
const QUOTE_LIMIT = 40;

/** One candidate quote the review page may show, resolved server-side from the raw transcript. */
export interface R1CallMapQuote {
  /** The `seq` of the map event this quote evidences. */
  readonly seq: number;
  readonly turn_index: number;
  /** Verbatim, at most 240 code points cut on a word boundary; `clipped` adds a trailing ellipsis. */
  readonly quote: string;
  readonly clipped: boolean;
  /** No span was recorded: the bounded whole candidate turn ("review this claim"), never a fabricated excerpt. */
  readonly whole_turn: boolean;
}

/** One staged attempt in the review body. Legacy attempts never get an entry (absence means legacy). */
export interface R1ReviewCallMap {
  readonly session_id: string;
  readonly mode: 'staged_v1';
  readonly status: 'complete' | 'incomplete' | 'invalid';
  /** An appeal blocks decision use: only structural stage timings and move deliveries remain. */
  readonly withheld: boolean;
  /** Null when the authenticated rows were invalid or no map was posted. */
  readonly map: R1CallMap | null;
  readonly quotes: readonly R1CallMapQuote[];
}

export interface R1CallMapVisibility {
  /** Consent withdrawn (or transcript otherwise hidden): no quote leaves. */
  readonly hideWords: boolean;
  /** An appeal blocks decision use: evaluative labels and quotes are withheld. */
  readonly withheld: boolean;
}

/** Code points, cut back to the last word boundary when longer than the bound. */
export function clipR1Quote(text: string, max = R1_CALL_MAP_QUOTE_MAX_CHARS): { quote: string; clipped: boolean } {
  const points = Array.from(text.trim());
  if (points.length <= max) return { quote: points.join(''), clipped: false };
  const head = points.slice(0, max).join('');
  const boundary = head.search(/\s\S*$/u);
  const cut = (boundary > 0 ? head.slice(0, boundary) : head).trimEnd();
  return { quote: `${cut}…`, clipped: true };
}

const STRUCTURAL_KINDS: ReadonlySet<string> = new Set(['stage_entered', 'stage_exited']);
const QUOTED_KINDS: ReadonlySet<string> = new Set(['fact_probed', 'answer_classified', 'red_flag', 'enrol_asked']);

/** The review projection: no raw passthrough, quotes verbatim from this attempt's candidate rows. */
export function projectR1CallMap(parsed: R1ParsedCallMap, turns: readonly R1RawEvidenceTurn[],
  sessionId: string, visibility: R1CallMapVisibility): R1ReviewCallMap | null {
  if (parsed.mode !== 'staged_v1') return null;
  const status = parsed.status === 'complete' ? 'complete' : parsed.status === 'invalid' ? 'invalid' : 'incomplete';
  const map = parsed.map;
  if (!map) return { session_id: sessionId, mode: 'staged_v1', status, withheld: visibility.withheld, map: null, quotes: [] };
  if (visibility.withheld) {
    const structural: R1CallMap = {
      schema: map.schema, mode: map.mode, content_version: map.content_version,
      complete: map.complete, truncated: map.truncated,
      events: map.events.filter(event => STRUCTURAL_KINDS.has(event.kind)),
      ...(map.budget ? { budget: map.budget } : {}),
      ...(map.unreached_stages ? { unreached_stages: map.unreached_stages } : {}),
      ...(map.moves ? { moves: map.moves } : {}),
    };
    return { session_id: sessionId, mode: 'staged_v1', status, withheld: true, map: structural, quotes: [] };
  }
  const quotes: R1CallMapQuote[] = [];
  if (!visibility.hideWords) {
    for (const event of map.events) {
      if (quotes.length >= QUOTE_LIMIT) break;
      if (!QUOTED_KINDS.has(event.kind) || event.turn_index === null) continue;
      const span = event.evidence_span as readonly number[] | undefined;
      let text: string | null = null;
      let whole = false;
      if (span) {
        text = resolveR1EvidenceSpan({ turn_index: event.turn_index, evidence_span: span }, turns, sessionId);
      } else if (event.kind === 'red_flag') {
        const matches = turns.filter(t => t.session_id === sessionId && t.turn_index === event.turn_index);
        if (matches.length === 1 && matches[0].speaker === 'candidate' && matches[0].phase === 'roleplay') {
          text = matches[0].text;
          whole = true;
        }
      }
      // Invalid offsets show no excerpt; the event still links to its turn.
      if (text === null || text.trim() === '') continue;
      const clipped = clipR1Quote(text);
      quotes.push({ seq: event.seq, turn_index: event.turn_index, quote: clipped.quote, clipped: clipped.clipped, whole_turn: whole });
    }
  }
  return { session_id: sessionId, mode: 'staged_v1', status, withheld: false, map, quotes };
}
