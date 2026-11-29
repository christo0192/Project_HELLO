/**
 * M037 S06: the staged administration checks (design section 7, "Administration gate").
 *
 * Called by `evaluateR1Gate` only when the AUTHENTICATED worker rows say the session ran staged
 * (`parseR1CallMap`), never from a browser request, model output or today's rollout flag. A staged
 * marker with a missing or invalid map never falls back to legacy. These checks are about whether
 * the role-play was administered as designed; they never require candidate tailoring or an
 * enrolment, and a failure here is an administration problem (human review), not a candidate
 * failure. The map-only subset is mirrored by `staged_map_failures` (app/voice-livekit/r1_stages.py)
 * and both are pinned by __tests__/fixtures/r1-staged-call-map.json.
 *
 * Pure: no I/O, no clock. Failure codes are stable and in a fixed order.
 */

import {
  R1_STAGED_FAMILIES, type R1CallMap, type R1CallMapEvent, type R1ParsedCallMap, type R1RawEvidenceTurn,
} from './call-map.js';

/** The five stages every participating role-play must reach (finish is the reserve). */
const REQUIRED_STAGES = ['discovery', 'time', 'value', 'pricing', 'decision_close'] as const;
const MAX_SLIP_SECONDS = 60;

/** The authored parking lines (ST-PRICE-PARK, ST-PRICE-PARK-AGAIN): the only learner price talk allowed early. */
export const R1_STAGED_PARKING_LINES: readonly string[] = [
  'Can we come back to cost? I want to see if this fits me first.',
  "I'd like to finish understanding the fit first; we can discuss cost afterwards.",
];

// Mirror of r1_stages.price_talk: course money, with a narrow salary/background exception. The worker
// already applies this same vocabulary to every early-stage learner sentence, so this audit records a
// worker miss of its own rule (a regression, a guard bypass); it is not an independent second reader and
// cannot catch a price wording outside the shared vocabulary. A failure here also withholds the second
// score's total (staged-score.ts, `withStagedAdministration`).
const COURSE_PRICE = String.raw`\b(?:tuition|fees?|costs?|pric(?:e|es|ing)|discount\w*|emi|payments?|pay|paying|paid|`
  + String.raw`afford\w*|budget|instal+ments?|financ(?:e|ing)|refund\w*|expensive|cheap\w*|`
  + String.raw`upfront|scholarship\w*|waiver\w*|loan\w*)\b`
  + String.raw`|\b(?:for free|free (?:online |video |coding )?(?:courses?|lessons?|videos?|tutorials?|trial)|`
  + String.raw`(?:is it|it is|it's|is this|is that) free|free resources?)\b`
  + String.raw`|\bspend(?:ing)?\b.{0,30}\bmoney\b`
  + String.raw`|\bspend(?:ing)?\s+(?:(?:so|that|this|too)\s+)?much\s+on\b`;
const PRICE = new RegExp(COURSE_PRICE + String.raw`|[$£₹€]|\b(?:dollars?|rupees?)\b`
  + String.raw`|\b(?:\d+|hundred|thousand)\b.{0,20}\b(?:a|per|each) month\b`, 'i');
const COURSE_OR_PRICE = new RegExp(COURSE_PRICE + String.raw`|\bcourse\b`, 'i');
const SALARY = /\b(?:salary|earn\w*|income|compensation)\b/i;

export function r1StagedPriceTalk(text: string): boolean {
  if (SALARY.test(text) && !COURSE_OR_PRICE.test(text)) return false;
  return PRICE.test(text);
}

const normalize = (text: string) => text.replace(/[’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
const PARKING_SENTENCES = new Set(R1_STAGED_PARKING_LINES.flatMap(line => line.split(/(?<=[.!?])\s+/)).map(normalize));

/**
 * A learner row with course-price talk outside the exact authored parking sentences. A barge-in
 * cuts the row at the words actually played, so the LAST sentence may be a verbatim prefix of a
 * parking sentence ("...; we can discuss cost"): still the authored parking line, never a leak.
 */
function learnerPriceLeak(text: string): boolean {
  const sentences = text.split(/(?<=[.!?])\s+/).filter(sentence => sentence.trim() !== '');
  return sentences.some((sentence, i) => {
    const said = normalize(sentence);
    if (PARKING_SENTENCES.has(said)) return false;
    if (i === sentences.length - 1 && [...PARKING_SENTENCES].some(line => line.startsWith(said))) return false;
    return r1StagedPriceTalk(sentence);
  });
}

type Speaker = 'candidate' | 'bot';

function references(map: R1CallMap): Array<{ index: number; speaker: Speaker }> {
  const refs: Array<{ index: number | null | undefined; speaker: Speaker }> = [];
  const learnerKinds = new Set(['hint_delivered', 'fact_revealed', 'objection_surface', 'objection_test',
    'objection_resolved', 'enrolment_outcome']);
  for (const event of map.events) {
    refs.push({ index: event.turn_index, speaker: learnerKinds.has(event.kind) ? 'bot' : 'candidate' });
    if (event.kind === 'objection_resolved') refs.push({ index: event.answer_turn_index as number, speaker: 'candidate' });
    if (event.kind === 'price_parked') refs.push({ index: event.reply_turn_index as number | null, speaker: 'bot' });
    if (event.kind === 'pricing_branch_selected') {
      for (const index of event.evidence_turn_indices as number[]) refs.push({ index, speaker: 'bot' });
    }
  }
  for (const move of map.moves ?? []) {
    refs.push({ index: move.turn_index, speaker: 'bot' }, { index: move.response_turn_index, speaker: 'candidate' });
  }
  for (const fact of map.fact_summary ?? []) {
    refs.push({ index: fact.first_cue_turn_index, speaker: 'bot' }, { index: fact.first_reveal_turn_index, speaker: 'bot' },
      { index: fact.first_probe_turn_index, speaker: 'candidate' });
  }
  for (const objection of map.objection_summary ?? []) {
    refs.push({ index: objection.surface_turn_index, speaker: 'bot' }, { index: objection.test_turn_index, speaker: 'bot' },
      { index: objection.answer_turn_index, speaker: 'candidate' });
  }
  if (map.enrolment) {
    refs.push({ index: map.enrolment.ask_turn_index, speaker: 'candidate' },
      { index: map.enrolment.spoken_turn_index, speaker: 'bot' });
  }
  for (const item of Object.values(map.score_evidence ?? {})) {
    for (const index of item.turn_indices) refs.push({ index, speaker: 'candidate' });
  }
  return refs.filter((ref): ref is { index: number; speaker: Speaker } => typeof ref.index === 'number');
}

/** The last transcript row that belongs before the pricing stage (null: no bound is known). */
function prePricingBound(events: readonly R1CallMapEvent[]): number | null {
  const entry = events.find(event => event.kind === 'stage_entered' && event.stage_id === 'pricing');
  if (entry && entry.turn_index !== null) return entry.turn_index - 1;
  const before = events.filter(event => ['discovery', 'time', 'value'].includes(event.stage_id) && event.turn_index !== null);
  if (before.length === 0) return null;
  // Pricing entered without an index: the last indexed earlier-stage event bounds it; never entered: none.
  return entry ? Math.max(...before.map(event => event.turn_index as number)) : Number.MAX_SAFE_INTEGER;
}

export interface R1StagedGateInput {
  readonly parsed: R1ParsedCallMap;
  /** This attempt's raw (unmasked) transcript rows. */
  readonly turns: readonly R1RawEvidenceTurn[];
  readonly sessionId: string;
}

export function evaluateStagedAdministration(input: R1StagedGateInput): string[] {
  const { parsed, turns, sessionId } = input;
  if (parsed.status === 'invalid') return ['staged_map_invalid'];
  const map = parsed.map;
  if (!map || !map.complete) return ['staged_map_missing'];
  const failures: string[] = [];
  if (map.truncated) failures.push('staged_map_truncated');
  const entered = new Set(map.events.filter(event => event.kind === 'stage_entered').map(event => event.stage_id));
  for (const stage of REQUIRED_STAGES) if (!entered.has(stage)) failures.push(`stage_missing:${stage}`);
  // Enforced structurally too: the parser rejects any map whose stages are out of order.
  const order = map.events.filter(event => event.kind === 'stage_entered').map(event => event.r_sec);
  if (order.some((r, i) => i > 0 && r < order[i - 1])) failures.push('stage_order');
  const moves = map.moves ?? [];
  for (const { family_id } of R1_STAGED_FAMILIES) {
    if (moves.some(move => move.family_id === family_id && move.delivered_r === null)) {
      failures.push(`stage_delivery_missing:${family_id.toLowerCase()}`);
    }
  }
  // Slip is recomputed against the frozen schedule, never a worker-supplied zero.
  for (const move of moves) {
    if (move.delivered_r === null || move.delivered_r - move.deadline_r <= MAX_SLIP_SECONDS) continue;
    const code = move.move_id === 'F1-COUNTER' ? 'counter_slip' : `family_slip:${move.family_id.toLowerCase()}`;
    if (!failures.includes(code)) failures.push(code);
  }

  const mine = turns.filter(turn => turn.session_id === sessionId);
  const bound = prePricingBound(map.events);
  if (bound !== null && mine.some(turn => turn.speaker === 'bot' && turn.phase === 'roleplay'
    && turn.turn_index <= bound && learnerPriceLeak(turn.text))) {
    failures.push('learner_price_before_pricing');
  }
  for (const fact of map.fact_summary ?? []) {
    if (fact.first_reveal_turn_index === null) continue;
    const proved = map.events.some(event => event.turn_index === fact.first_reveal_turn_index
      && event.fact_id === fact.fact_id
      && (event.kind === 'fact_revealed' || (event.kind === 'hint_delivered' && event.strength === 3)));
    if (!proved) {
      failures.push('unauthorized_fact_reveal');
      break;
    }
  }
  const byIndex = new Map<number, R1RawEvidenceTurn[]>();
  for (const turn of mine) byIndex.set(turn.turn_index, [...(byIndex.get(turn.turn_index) ?? []), turn]);
  const invalidRef = references(map).some(ref => {
    const rows = byIndex.get(ref.index) ?? [];
    return rows.length !== 1 || rows[0].speaker !== ref.speaker || rows[0].phase !== 'roleplay';
  });
  if (invalidRef) failures.push('staged_turn_reference_invalid');
  return failures;
}
