/** S02 historical mode envelope. Pure, independent of current rollout flags.
 * Only authenticated, session-bound admin rows may be passed here. S06 owns
 * final summaries/administration: this foundation deliberately cannot certify
 * a complete map before those contracts exist.
 */
export const STAGED_CONTENT_SHA256 = '354b84a5450bd4e6cbaf146d7bfc615a334a3221a91df0285ac33d23e8c781af';
export const STAGED_CONTENT_VERSION = 'r1-content-v58+354b84a5450b';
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
export interface R1CallMap {
  readonly schema: 1;
  readonly mode: 'staged_v1';
  readonly content_version: string;
  readonly complete: false;
  readonly truncated: boolean;
  readonly events: readonly R1CallMapEvent[];
}
export interface R1ModeRow {
  readonly session_id: string;
  readonly event_type: string;
  readonly payload: unknown;
}
export interface R1ParsedCallMap {
  readonly mode: R1RoleplayMode;
  readonly status: 'legacy' | 'incomplete' | 'invalid';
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
function parseMap(v: unknown): R1CallMap | null {
  if (!object(v)) return null;
  try { if (Buffer.byteLength(JSON.stringify(v), 'utf8') > 24 * 1024) return null; } catch { return null; }
  if (Object.keys(v).some(k => !['schema', 'mode', 'content_version', 'complete', 'truncated', 'events'].includes(k))
    || v.schema !== 1 || v.mode !== 'staged_v1' || v.content_version !== STAGED_CONTENT_VERSION
    || v.complete !== false || typeof v.truncated !== 'boolean' || !Array.isArray(v.events) || v.events.length > 160) return null;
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
  return v as unknown as R1CallMap;
}

function sameEvent(a: R1CallMapEvent, b: R1CallMapEvent): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => own(b, k) && JSON.stringify(a[k]) === JSON.stringify(b[k]));
}

/** Invalid mode evidence is never silently reinterpreted as a legacy session. */
export function parseR1CallMap(rows: readonly R1ModeRow[], sessionId: string): R1ParsedCallMap {
  // Inspect identity before filtering envelope rows: a lost mode field must not
  // turn a known staged runtime into legacy, nor hide conflicting later pins.
  let marked = rows.some(row => row.event_type === 'session_facts' && object(row.payload)
    && (own(row.payload, 'call_map') || (own(row.payload, 'roleplay_mode') && row.payload.roleplay_mode !== 'legacy')
      || (object(row.payload.pins) && (row.payload.pins.content_sha256 === STAGED_CONTENT_SHA256
        || row.payload.pins.content_sha256 === '2255c65deed0b9576d53736377b2ea34ff617f862bb3982bbfe9f7b00a06d44b'
        || row.payload.pins.content_sha256 === '8c9a1025692c39fe34c6cc03c5fc69304a935b50f4112aea7419dff816cfcc58'
        || (typeof row.payload.pins.content_version === 'string' && /^r1-content-v(?:56|57|58)\+/.test(row.payload.pins.content_version))))));
  let invalid = false;
  let legacy = false;
  let map: R1CallMap | null = null;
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
    if (!object(p.pins) || p.pins.content_sha256 !== STAGED_CONTENT_SHA256
      || p.pins.content_version !== STAGED_CONTENT_VERSION) { invalid = true; continue; }
    const parsed = parseMap(p.call_map);
    if (!parsed) invalid = true;
    else if (!map) map = parsed;
    else {
      // Retries can append an older startup/snapshot after a newer one. Preserve
      // the longest compatible history; different evidence for a seq is invalid.
      const shared = Math.min(map.events.length, parsed.events.length);
      if (!map.events.slice(0, shared).every((event, i) => sameEvent(event, parsed.events[i]))) invalid = true;
      else {
        const selected: R1CallMap = parsed.events.length > map.events.length ? parsed : map;
        map = { ...selected, truncated: map.truncated || parsed.truncated };
      }
    }
  }
  if (invalid || (marked && legacy)) return { mode: 'staged_v1', status: 'invalid', map: null };
  return marked ? { mode: 'staged_v1', status: 'incomplete', map }
    : { mode: 'legacy', status: 'legacy', map: null };
}

/** Startup seam for a future readiness-gated /context route. No production
 * caller until S09. Store reads/writes must be bound to the authenticated session.
 * Identical concurrent markers are harmless; sequential retries do not append.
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
