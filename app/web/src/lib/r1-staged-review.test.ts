/**
 * M037 S07: the staged call map and second score, read defensively. Legacy (no entry) is null so the
 * page renders as today; anything malformed is unavailable or skipped, never a crash or a made-up quote.
 */
import { describe, expect, it } from 'vitest';
import type { PlacedTurn } from './r1-review';
import { isStagedAttempt, stagedCallMapFor, stagedScoreOf, stageSegments } from './r1-staged-review';

const placed = (turnIndex: number, row: number, speaker: 'bot' | 'candidate', startSec: number | null): PlacedTurn => ({
  turn_index: turnIndex, speaker, text: `turn ${turnIndex}`, turn_started_at_ms: startSec === null ? null : 1_000 * startSec,
  is_gate: false, phase: 'roleplay', interrupted: false, row, speakerKind: speaker === 'candidate' ? 'candidate' : 'learner',
  speakerLabel: speaker, startSec, endSec: null, callSec: startSec, citations: [],
});

// Rows 0..9: even turn indexes are the learner (bot), odd ones the candidate.
const TURNS: PlacedTurn[] = Array.from({ length: 10 }, (_, i) => placed(10 + i, i, i % 2 === 0 ? 'bot' : 'candidate', 100 + 30 * i));

let seq = 0;
const ev = (kind: string, stage: string, r: number, turn: number | null, extra: Record<string, unknown> = {}) => {
  seq += 1;
  return { seq, kind, stage_id: stage, r_sec: r, s_sec: r + 300, turn_index: turn, ...extra };
};

function fullMap(over: Record<string, unknown> = {}) {
  seq = 0;
  const events = [
    ev('stage_entered', 'discovery', 0, 10),
    ev('hint_delivered', 'discovery', 40, 10, { fact_id: 'value', strength: 1 }),
    ev('fact_probed', 'discovery', 60, 11, { fact_id: 'time', evidence_span: [0, 5] }),
    ev('hint_delivered', 'discovery', 80, 12, { fact_id: 'value', strength: 2 }),
    ev('fact_probed', 'discovery', 100, 13, { fact_id: 'value', evidence_span: [0, 4] }),
    ev('fact_revealed', 'discovery', 110, 14, { fact_id: 'decision' }),
    ev('stage_exited', 'discovery', 340, 14, { exit_reason: 'evidence' }),
    ev('stage_entered', 'time', 340, 14),
    ev('objection_surface', 'time', 345, 14, { family_id: 'F2', fact_id: 'time' }),
    ev('answer_classified', 'time', 360, 15, { family_id: 'F2', fact_id: 'time', fit: 'generic', source: 'rule', behavior_applied: true }),
    ev('objection_test', 'time', 380, 16, { family_id: 'F2', fact_id: 'time' }),
    ev('answer_classified', 'time', 400, 17, { family_id: 'F2', fact_id: 'time', fit: 'tailored', source: 'judge', behavior_applied: true }),
    ev('objection_resolved', 'time', 410, 18, { family_id: 'F2', fact_id: 'time', answer_turn_index: 17 }),
    ev('price_parked', 'time', 420, 17, { reply_turn_index: 18, parking_spoken: true }),
    ev('stage_exited', 'time', 600, 18, { exit_reason: 'clock' }),
    ev('stage_entered', 'value', 600, 18),
    ev('red_flag', 'value', 640, 19, { code: 'job_guarantee', source: 'rule', evidence_span: [0, 3], certainty: 'deck_conflict' }),
    ev('red_flag', 'value', 650, 13, { code: 'refund_promise', source: 'rule', certainty: 'deck_conflict' }),
  ];
  return {
    schema: 1, mode: 'staged_v1', content_version: 'r1-content-v59+f589e504a536', complete: true, truncated: false,
    budget: { pickup_s: 280, usable_r: 1500 }, events, moves: [], fact_summary: [], objection_summary: [], score_evidence: {},
    enrolment: { outcome: 'conditional_enrolment', condition_ids: ['payment_schedule'], ask_turn_index: 19, spoken_turn_index: null },
    judge: { requested: 0, applied: 0, report_only: 0, unsure: 0, timed_out: 0 }, overflow_counts: {},
    ...over,
  };
}

const entry = (over: Record<string, unknown> = {}) => ({
  session_id: 's1', mode: 'staged_v1', map: fullMap(),
  quotes: [
    { seq: 3, turn_index: 11, text: 'What does a normal week look like for you?' },
    { seq: 17, turn_index: 19, text: 'You will definitely get a job after this.' },
  ],
  ...over,
});

const view = (callMaps: unknown, withheld = false) => stagedCallMapFor(callMaps, 's1', TURNS, withheld);

describe('stagedCallMapFor', () => {
  it('is null for a legacy attempt and for an older API: the page renders as today', () => {
    expect(view(undefined)).toBeNull();
    expect(view([])).toBeNull();
    expect(view([{ ...entry(), session_id: 'other' }])).toBeNull();
    expect(view('nonsense')).toBeNull();
    expect(view([{ ...entry(), mode: 'staged_v2' }])).toBeNull();
    expect(isStagedAttempt(undefined, 's1')).toBe(false);
    expect(isStagedAttempt([entry()], 's1')).toBe(true);
    expect(isStagedAttempt([entry()], null)).toBe(false);
  });

  it('reads a complete map: stage intervals, facts, objection progression, early price and red flags', () => {
    const map = view([entry()])!;
    expect(map.state).toBe('complete');
    expect(map.stages.map((stage) => [stage.id, stage.reached, stage.fromSec, stage.toSec])).toEqual([
      ['discovery', true, 0, 340],
      ['time', true, 340, 600],
      ['value', true, 600, null],
      ['pricing', false, null, null],
      ['decision_close', false, null, null],
      ['finish', false, null, null],
    ]);
    expect(map.stages[0].exitWords).toBe('Ended on what was said');
    expect(map.stages[1].exitWords).toBe('Cut short by the clock');
    expect(map.stages[0].start).toEqual({ turnIndex: 10, row: 0, startSec: 100, quote: null });

    const facts = Object.fromEntries(map.facts.map((fact) => [fact.id, fact.words]));
    expect(facts).toEqual({
      time: 'Asked before any cue',
      value: 'Hint 2 needed',
      funding: 'Not explored',
      decision: 'Revealed without a question',
    });
    expect(map.facts[0].evidence).toEqual({ turnIndex: 11, row: 1, startSec: 130, quote: 'What does a normal week look like for you?' });

    const time = map.objections.find((objection) => objection.familyId === 'F2')!;
    expect(time.reasonLabel).toBe('Study time');
    expect(time.answers.map((answer) => answer.words)).toEqual(['Generic', 'Tailored']);
    expect(time.resolved).toBe(true);
    expect(map.objections.find((objection) => objection.familyId === 'F3')!.resolved).toBe(false);

    expect(map.earlyPrices).toEqual([{ key: expect.any(String), parkedAloud: true, evidence: expect.objectContaining({ turnIndex: 17, row: 7 }) }]);
    // In call order (turn 13, then turn 19), whatever order they arrived in.
    expect(map.redFlags.map((flag) => [flag.words, flag.certainty, flag.evidence.quote])).toEqual([
      // No quote is no proof: the reviewer is sent to the turn to check it.
      ['A refund promise', 'Review this claim', null],
      ['A job or placement guarantee', 'Conflicts with the deck', 'You will definitely get a job after this.'],
    ]);
    expect(map.enrolment).toMatchObject({ words: 'Enrolment: conditional yes', conditions: ['Confirm the payment schedule'] });
    expect(map.enrolment!.ask).toMatchObject({ turnIndex: 19, row: 9 });
  });

  it('says incomplete and truncated plainly', () => {
    expect(view([entry({ map: fullMap({ complete: false }) })])!.state).toBe('incomplete');
    expect(view([entry({ map: fullMap({ truncated: true }) })])!.state).toBe('truncated');
  });

  it('labels aggregated diagnostics and counts the entries it could not read', () => {
    const map = fullMap({ overflow_counts: { price_parked: 3 } });
    (map.events as unknown[]).push({ seq: 99, kind: 'something_new', stage_id: 'value', r_sec: 700, s_sec: 1000, turn_index: 19 });
    (map.events as unknown[]).push({ seq: 100, kind: 'red_flag', stage_id: 'value', r_sec: -1, s_sec: 1, turn_index: 19 });
    const read = view([entry({ map })])!;
    expect(read.aggregated).toBe(true);
    expect(read.skipped).toBe(2);
    expect(read.redFlags).toHaveLength(2);
  });

  it.each([
    ['a null map', null],
    ['a string', 'map'],
    ['a different schema', { ...fullMap(), schema: 2 }],
    ['a different mode', { ...fullMap(), mode: 'legacy' }],
    ['events that are not a list', { ...fullMap(), events: {} }],
  ])('reads %s as unavailable, never as legacy and never as evidence', (_name, map) => {
    const read = view([entry({ map })])!;
    expect(read.state).toBe('unavailable');
    expect(read.stages).toEqual([]);
    expect(read.redFlags).toEqual([]);
    expect(read.enrolment).toBeNull();
  });

  it('treats two entries for one session as unavailable', () => {
    expect(view([entry(), entry()])!.state).toBe('unavailable');
  });

  it('keeps only stage timings when withheld, by the round or by the entry', () => {
    for (const read of [view([entry()], true)!, view([entry({ withheld: true })])!]) {
      expect(read.state).toBe('withheld');
      expect(read.stages.filter((stage) => stage.reached)).toHaveLength(3);
      expect(read.facts).toEqual([]);
      expect(read.objections).toEqual([]);
      expect(read.redFlags).toEqual([]);
      expect(read.earlyPrices).toEqual([]);
      expect(read.enrolment).toBeNull();
      expect(JSON.stringify(read)).not.toContain('definitely');
    }
  });

  it('never prints a quote from another session, another turn, a learner turn or a turn this attempt does not have', () => {
    const read = view([
      entry({
        quotes: [
          { seq: 3, turn_index: 11, text: 'Other session', session_id: 's2' },
          { seq: 5, turn_index: 99, text: 'Wrong turn' },
          { seq: 17, turn_index: 19, text: 'x'.repeat(301) },
        ],
      }),
    ])!;
    expect(read.facts[0].evidence!.quote).toBeNull();
    expect(read.facts[1].evidence!.quote).toBeNull();
    const job = (map: ReturnType<typeof view>) => map!.redFlags.find((flag) => flag.words === 'A job or placement guarantee')!;
    expect(job(read).evidence.quote).toBeNull();
    expect(JSON.stringify(read)).not.toMatch(/Other session|Wrong turn/);

    // A probe event naming a learner turn: the quote is not shown even when the server sent one.
    const map = fullMap();
    (map.events as Array<Record<string, unknown>>)[2].turn_index = 12;
    const learner = view([entry({ map, quotes: [{ seq: 3, turn_index: 12, text: 'Learner words' }] })])!;
    expect(learner.facts[0].evidence).toMatchObject({ turnIndex: 12, row: 2, quote: null });

    // A turn the attempt does not have: no seek, no quote.
    const elsewhere = stagedCallMapFor([entry()], 's1', TURNS.slice(0, 5), false)!;
    expect(job(elsewhere).evidence).toEqual({ turnIndex: 19, row: null, startSec: null, quote: null });
  });

  it('never prints a quote from a candidate turn outside the role-play', () => {
    const turns = TURNS.map((turn) => (turn.turn_index === 11 ? { ...turn, phase: 'wrapup' as const } : turn));
    const read = stagedCallMapFor([entry()], 's1', turns, false)!;
    expect(read.facts[0].evidence).toMatchObject({ turnIndex: 11, row: 1, quote: null });
    // The same quote on its role-play turn is shown.
    expect(view([entry()])!.facts[0].evidence!.quote).toBe('What does a normal week look like for you?');
  });

  it('shows neither of two quotes sent for one event', () => {
    const read = view([
      entry({
        quotes: [
          { seq: 3, turn_index: 11, text: 'What does a normal week look like for you?' },
          { seq: 3, turn_index: 11, text: 'Something else she never said' },
        ],
      }),
    ])!;
    expect(read.facts[0].evidence!.quote).toBeNull();
    expect(JSON.stringify(read)).not.toContain('never said');
  });

  it('withholds why each stage ended with the result: an appeal leaves the timings only', () => {
    expect(view([entry()])!.stages.map((stage) => stage.exitWords).filter(Boolean)).toEqual([
      'Ended on what was said', 'Cut short by the clock',
    ]);
    for (const read of [view([entry()], true)!, view([entry({ withheld: true })])!]) {
      expect(read.stages.map((stage) => stage.exitWords)).toEqual([null, null, null, null, null, null]);
      expect(read.stages.filter((stage) => stage.toSec !== null).map((stage) => stage.toSec)).toEqual([340, 600]);
    }
  });

  it('reads the summary first when the worker sent one, and the events otherwise', () => {
    const map = fullMap({ fact_summary: [{ fact_id: 'funding', discovery_source: 'after_hint', max_hint_strength: 3, first_probe_turn_index: 15 }] });
    const funding = view([entry({ map })])!.facts.find((fact) => fact.id === 'funding')!;
    expect(funding.words).toBe('Hint 3 needed');
    expect(funding.evidence).toMatchObject({ turnIndex: 15, row: 5 });
  });

  it('orders by source turn, not arrival: a late judge result still precedes a later hint', () => {
    const map = fullMap();
    const events = map.events as Array<Record<string, unknown>>;
    // The probe of value arrives last but names turn 11, before the hint at turn 12.
    const probe = events.splice(4, 1)[0];
    events.push({ ...probe, seq: 200, turn_index: 11 });
    const value = view([entry({ map })])!.facts.find((fact) => fact.id === 'value')!;
    expect(value.words).toBe('Hint 1 needed');
  });
});

describe('stageSegments', () => {
  it('draws each reached stage from its own turns, and nothing for legacy', () => {
    expect(stageSegments(null, 600)).toEqual([]);
    expect(stageSegments(view([entry()]), 600)).toEqual([
      { id: 'discovery', label: 'Discovery', short: 'Discovery', startSec: 100, endSec: 220 },
      { id: 'time', label: 'Time worry', short: 'Time', startSec: 220, endSec: 340 },
      { id: 'value', label: 'Value worry', short: 'Value', startSec: 340, endSec: 600 },
    ]);
  });

  it('ends a last stage with no exit where the role-play ends, not over the interview after it', () => {
    const segments = stageSegments(view([entry()]), 600, 500);
    expect(segments.at(-1)).toEqual({ id: 'value', label: 'Value worry', short: 'Value', startSec: 340, endSec: 500 });
    // An exit or the next stage still decides first, and a role-play end before the stage is not used.
    expect(segments.slice(0, 2).map((segment) => segment.endSec)).toEqual([220, 340]);
    expect(stageSegments(view([entry()]), 600, 300).at(-1)!.endSec).toBe(600);
  });

  it('prints a short word on the strip for a narrow span, the full name as its tooltip', () => {
    const map = fullMap();
    (map.events as Array<Record<string, unknown>>).push(
      { seq: 300, kind: 'stage_exited', stage_id: 'value', r_sec: 840, s_sec: 1140, turn_index: 19, exit_reason: 'clock' },
      { seq: 301, kind: 'stage_entered', stage_id: 'pricing', r_sec: 840, s_sec: 1140, turn_index: 19 },
    );
    const segments = stageSegments(view([entry({ map })]), 600);
    expect(segments.map((segment) => [segment.label, segment.short])).toEqual([
      ['Discovery', 'Discovery'], ['Time worry', 'Time'], ['Value worry', 'Value'], ['Pricing', 'Pricing'],
    ]);
  });

  it('never guesses a stage it cannot place', () => {
    const unplaced = TURNS.map((turn) => (turn.turn_index === 14 ? { ...turn, startSec: null } : turn));
    const read = stagedCallMapFor([entry()], 's1', unplaced, false);
    expect(stageSegments(read, 600).map((segment) => segment.id)).toEqual(['discovery', 'value']);
  });
});

describe('stagedScoreOf', () => {
  const part = (earned: number | null, max: number, turns: number[] = []) => ({ earned, max, evidence_turn_indices: turns });
  const score = (over: Record<string, unknown> = {}) => ({
    staged_score: {
      version: 'm036-v1', status: 'complete', overall: 71,
      components: { discovery: part(18.75, 25, [11, 13]), objection_fit: part(25, 40), pricing_fit: part(10, 20), next_step: part(10, 15, [19]) },
      coverage: { facts: 3, answers: 4 }, calibrated: false, affects_decision: false, reason_codes: [],
      ...over,
    },
  });

  it('is null for legacy and an older API', () => {
    expect(stagedScoreOf(null)).toBeNull();
    expect(stagedScoreOf({})).toBeNull();
    expect(stagedScoreOf({ staged_score: null })).toBeNull();
  });

  it('reads a complete score with its components and coverage', () => {
    expect(stagedScoreOf(score())).toEqual({
      status: 'complete', overall: 71, facts: 3, answers: 4,
      components: [
        { key: 'discovery', label: 'Discovery across the call', earned: 18.75, max: 25, turnIndices: [11, 13] },
        { key: 'objection_fit', label: 'Objection fit', earned: 25, max: 40, turnIndices: [] },
        { key: 'pricing_fit', label: 'Pricing fit', earned: 10, max: 20, turnIndices: [] },
        { key: 'next_step', label: 'Next step', earned: 10, max: 15, turnIndices: [19] },
      ],
    });
  });

  it('never shows a total for an incomplete score, and keeps unknown components null', () => {
    const insufficient = stagedScoreOf(score({ status: 'insufficient_evidence', overall: null, components: {
      discovery: part(18.75, 25), objection_fit: part(null, 40), pricing_fit: part(null, 20), next_step: part(5, 15),
    } }))!;
    expect(insufficient.overall).toBeNull();
    expect(insufficient.components.map((item) => item.earned)).toEqual([18.75, null, null, 5]);
    // A total sent beside an unavailable status is not shown either.
    expect(stagedScoreOf(score({ status: 'unavailable', overall: 40 }))!.overall).toBeNull();
  });

  it.each([
    ['calibrated', { calibrated: true }],
    ['affecting the decision', { affects_decision: true }],
    ['an unknown status', { status: 'great' }],
    ['no version', { version: '' }],
    ['an overall above 100', { overall: 101 }],
    ['a complete score with no total', { overall: null }],
    ['a missing component', { components: { discovery: part(1, 25) } }],
    ['a component on another scale', { components: { discovery: part(1, 30), objection_fit: part(1, 40), pricing_fit: part(1, 20), next_step: part(1, 15) } }],
    ['earned above max', { components: { discovery: part(26, 25), objection_fit: part(1, 40), pricing_fit: part(1, 20), next_step: part(1, 15) } }],
    ['bad turn indexes', { components: { discovery: part(1, 25, [-1]), objection_fit: part(1, 40), pricing_fit: part(1, 20), next_step: part(1, 15) } }],
  ])('reads a score %s as absent', (_name, over) => {
    expect(stagedScoreOf(score(over))).toBeNull();
  });
});
