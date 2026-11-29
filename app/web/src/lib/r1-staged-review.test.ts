/**
 * M037 S07: the staged call map and second score, read defensively. Legacy (no entry) is null so the
 * page renders as today; anything malformed is unavailable or skipped, never a crash or a made-up quote.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
  status: 'complete', withheld: false,
  quotes: [
    { seq: 3, turn_index: 11, quote: 'What does a normal week look like for you?', clipped: false, whole_turn: false },
    { seq: 17, turn_index: 19, quote: 'You will definitely get a job after this.', clipped: false, whole_turn: false },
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
    expect(map.stages[0].start).toEqual({ turnIndex: 10, row: 0, startSec: 100, quote: null, wholeTurn: false });

    const facts = Object.fromEntries(map.facts.map((fact) => [fact.id, fact.words]));
    expect(facts).toEqual({
      time: 'Asked before any cue',
      value: 'Hint 2 needed',
      funding: 'Not explored',
      decision: 'Revealed without a question',
    });
    expect(map.facts[0].evidence).toEqual({ turnIndex: 11, row: 1, startSec: 130, quote: 'What does a normal week look like for you?', wholeTurn: false });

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
          { seq: 3, turn_index: 11, quote: 'Other session', session_id: 's2' },
          { seq: 5, turn_index: 99, quote: 'Wrong turn' },
          { seq: 17, turn_index: 19, quote: 'x'.repeat(242) },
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
    const learner = view([entry({ map, quotes: [{ seq: 3, turn_index: 12, quote: 'Learner words' }] })])!;
    expect(learner.facts[0].evidence).toMatchObject({ turnIndex: 12, row: 2, quote: null });

    // A turn the attempt does not have: no seek, no quote.
    const elsewhere = stagedCallMapFor([entry()], 's1', TURNS.slice(0, 5), false)!;
    expect(job(elsewhere).evidence).toEqual({ turnIndex: 19, row: null, startSec: null, quote: null, wholeTurn: false });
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
          { seq: 3, turn_index: 11, quote: 'What does a normal week look like for you?' },
          { seq: 3, turn_index: 11, quote: 'Something else she never said' },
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
      version: 'm037-v1', status: 'complete', overall: 71,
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
      status: 'complete', overall: 71, facts: 3, answers: 4, administrationFailed: false,
      components: [
        { key: 'discovery', label: 'Discovery across the call', earned: 18.75, max: 25, turnIndices: [11, 13], partial: false },
        { key: 'objection_fit', label: 'Objection fit', earned: 25, max: 40, turnIndices: [], partial: false },
        { key: 'pricing_fit', label: 'Pricing fit', earned: 10, max: 20, turnIndices: [], partial: false },
        { key: 'next_step', label: 'Next step', earned: 10, max: 15, turnIndices: [19], partial: false },
      ],
    });
  });

  it('marks a component with only some parts known, so it never reads as a low finished score', () => {
    const read = stagedScoreOf(score({ status: 'insufficient_evidence', overall: null,
      reason_codes: ['answers_incomplete', 'pricing_incomplete'],
      components: { discovery: part(18.75, 25), objection_fit: part(12.5, 40), pricing_fit: part(null, 20), next_step: part(5, 15) } }))!;
    // Objection fit has known parts and an incomplete reason; pricing has none known; the others are whole.
    expect(read.components.map((item) => [item.key, item.partial])).toEqual([
      ['discovery', false], ['objection_fit', true], ['pricing_fit', false], ['next_step', false],
    ]);
    expect(read.administrationFailed).toBe(false);
    // A complete score is never partial, whatever reason codes come with it.
    expect(stagedScoreOf(score({ reason_codes: ['answers_incomplete'] }))!.components.every((item) => !item.partial)).toBe(true);
  });

  it('says when the total was withheld because the role-play did not run as designed', () => {
    const read = stagedScoreOf(score({ status: 'insufficient_evidence', overall: null, reason_codes: ['administration_failed'] }))!;
    expect(read).toMatchObject({ status: 'insufficient_evidence', overall: null, administrationFailed: true });
    expect(read.components.map((item) => item.earned)).toEqual([18.75, 25, 10, 10]);
    expect(stagedScoreOf(score({ reason_codes: 'administration_failed' }))!.administrationFailed).toBe(false);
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
    // The design's own draft name: only the version the API stores (`R1_STAGED_SCORE_VERSION`) is drawn.
    ['a version this build does not know', { version: 'm036-v1' }],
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

/* ── The API's own payload ───────────────────────────────────────── */

type FixtureTurn = { turn_index: number; speaker: string; phase: string };
type FixtureCase = { turns?: FixtureTurn[]; entry: Record<string, unknown>; staged_score?: Record<string, unknown> };
/**
 * Each case is one `call_maps` entry exactly as the review route sends it, produced by the API's own
 * `projectR1CallMap` and `computeStagedScore` from the API's cross-language fixture. The API fixture is
 * read here too (as `lib/__tests__/scorecard-what-if.test.ts` reads its fixture), so the two cannot drift.
 * Regenerate it from the repository root with `node app/web/scripts/r1-staged-review-fixture.ts`.
 */
const PROJECTION = JSON.parse(readFileSync(resolve(process.cwd(), 'src/test/fixtures/r1-staged-review-projection.json'), 'utf8')) as {
  session_id: string;
  cases: Record<'enrolled' | 'early_end' | 'noisy' | 'withheld' | 'marker_only' | 'startup_only' | 'invalid', FixtureCase>;
};
const API_FIXTURE = JSON.parse(readFileSync(resolve(process.cwd(), '../api/src/__tests__/fixtures/r1-staged-call-map.json'), 'utf8')) as {
  scenarios: Record<'enrolled' | 'early_end' | 'noisy', { turns: Array<FixtureTurn & { text: string }>; map: Record<string, unknown> }>;
};
const SID = PROJECTION.session_id;

/** The attempt's turns as the page places them: one row each, ten seconds apart. */
const placedFrom = (turns: readonly FixtureTurn[]): PlacedTurn[] =>
  turns.map((turn, row) => ({
    turn_index: turn.turn_index, speaker: turn.speaker as PlacedTurn['speaker'], text: '', turn_started_at_ms: 10_000 * row, is_gate: false,
    phase: turn.phase as PlacedTurn['phase'], interrupted: false, row, speakerKind: turn.speaker === 'candidate' ? 'candidate' : 'learner',
    speakerLabel: turn.speaker, startSec: 10 * row, endSec: null, callSec: 10 * row, citations: [],
  }));
const projected = (name: keyof typeof PROJECTION.cases) => {
  const item = PROJECTION.cases[name];
  if (name === 'noisy') {
    const api = API_FIXTURE.scenarios.noisy;
    return { entry: { ...item.entry, map: api.map }, turns: placedFrom(api.turns), score: item.staged_score };
  }
  const turns = item.turns ?? PROJECTION.cases.enrolled.turns ?? [];
  return { entry: item.entry, turns: placedFrom(turns), score: item.staged_score };
};
const read = (name: keyof typeof PROJECTION.cases, withheld = false) => {
  const { entry, turns } = projected(name);
  return stagedCallMapFor([entry], SID, turns, withheld);
};
const answersOf = (map: ReturnType<typeof read>, family: string) => map!.objections.find((objection) => objection.familyId === family)!;

describe('the API review projection, as sent', () => {
  it('carries the API fixture maps unchanged, and quotes that are verbatim spans of the candidate turns', () => {
    for (const name of ['enrolled', 'early_end'] as const) {
      expect(PROJECTION.cases[name].entry.map).toEqual(API_FIXTURE.scenarios[name].map);
    }
    for (const name of ['enrolled', 'early_end', 'noisy'] as const) {
      const { map, turns } = API_FIXTURE.scenarios[name];
      const events = map.events as Array<Record<string, unknown>>;
      for (const quote of PROJECTION.cases[name].entry.quotes as Array<Record<string, unknown>>) {
        const event = events.find((item) => item.seq === quote.seq)!;
        const text = turns.find((turn) => turn.turn_index === quote.turn_index)!.text;
        const span = event.evidence_span as [number, number] | undefined;
        expect(quote.turn_index).toBe(event.turn_index);
        expect(quote.quote).toBe(span ? Array.from(text).slice(span[0], span[1]).join('') : text);
        expect(quote.whole_turn).toBe(span === undefined);
      }
    }
  });

  it('reads a complete map: every section the API sends, quotes and all', () => {
    const map = read('enrolled')!;
    expect(map.state).toBe('complete');
    expect(map.skipped).toBe(0);
    // S12b: she tells the time and value facts she was asked for inside discovery, so its exit
    // waits for the next candidate turn (turn 51, role-play second 160) instead of cutting her off.
    expect(map.stages.map((stage) => [stage.id, stage.reached, stage.fromSec, stage.toSec, stage.exitWords])).toEqual([
      ['discovery', true, 0, 160, 'Ended on what was said'],
      ['time', true, 160, 280, 'Ended on what was said'],
      ['value', true, 280, 370, 'Ended on what was said'],
      ['pricing', true, 370, 610, 'Ended on what was said'],
      ['decision_close', true, 610, 730, 'Ended on what was said'],
      ['finish', true, 730, 760, 'Ended on what was said'],
    ]);
    expect(map.facts.map((fact) => [fact.id, fact.words, fact.evidence?.turnIndex ?? null, fact.evidence?.quote ?? null])).toEqual([
      ['time', 'Asked before any cue', 45, 'How much time could you study each week around your work and family?'],
      ['value', 'Asked before any cue', 47, 'What have you tried before when learning?'],
      // Revealed without a question: the place she said it, a learner turn, so no candidate quote.
      ['funding', 'Revealed without a question', 76, null],
      ['decision', 'Asked before any cue', 43, 'Why are you looking at data science now?'],
    ]);
    // Classifications before her worry was raised are not answers to it (S06: only answers after the surface).
    expect(answersOf(map, 'F2').answers.map((answer) => [answer.evidence.turnIndex, answer.words])).toEqual([[55, 'Tailored'], [57, 'Tailored']]);
    expect(answersOf(map, 'F3').answers.map((answer) => answer.evidence.turnIndex)).toEqual([61, 63]);
    expect(answersOf(map, 'F4').answers.map((answer) => answer.words)).toEqual(['Tailored', 'Tailored', 'Generic', 'Generic']);
    expect(answersOf(map, 'F4').counted).toEqual({ words: 'Tailored', evidence: expect.objectContaining({ turnIndex: 83, row: expect.any(Number) }) });
    expect(map.objections.map((objection) => [objection.familyId, objection.resolved, objection.surface?.turnIndex, objection.test?.turnIndex])).toEqual([
      ['F2', true, 54, 56], ['F3', true, 60, 62], ['F1', true, 70, 78], ['F4', false, 82, 84],
    ]);
    // The path she ended on, with the provisional one before it: never the first one alone.
    expect(map.pricingBranch).toEqual({ words: 'Clarify the funding first, then Monthly payments (EMI)', evidence: [expect.objectContaining({ turnIndex: 76 })] });
    expect(map.enrolment).toMatchObject({ outcome: 'enrolled', words: 'Enrolment: yes', conditions: [], reason: null, ask: { turnIndex: 87 } });
    expect(map.redFlags).toEqual([]);
    expect(map.aggregated).toBe(true);
    expect(map.redFlagsNotListed).toBe(0);
  });

  it('reads the score the API stored for the same call', () => {
    expect(stagedScoreOf({ staged_score: projected('enrolled').score })).toMatchObject({
      status: 'complete', overall: 94, facts: 4, answers: 4,
      components: [
        { key: 'discovery', earned: 18.75, max: 25, turnIndices: [43, 45, 47] },
        { key: 'objection_fit', earned: 40, max: 40, turnIndices: [57, 63, 79, 83] },
        { key: 'pricing_fit', earned: 20, max: 20 },
        { key: 'next_step', earned: 15, max: 15, turnIndices: [83, 85, 87] },
      ],
    });
    expect(stagedScoreOf({ staged_score: projected('noisy').score })).toMatchObject({ status: 'complete', overall: 78 });
    const early = stagedScoreOf({ staged_score: projected('early_end').score })!;
    expect(early.status).toBe('insufficient_evidence');
    expect(early.overall).toBeNull();
    // F2 tailored and F3 generic are known, F1 and F4 never reached: points known, the rest unavailable.
    expect(early.components.find((item) => item.key === 'objection_fit')).toMatchObject({ earned: 12.5, partial: true });
  });

  it('reads an early-ended map: the stages it never reached, the system end and why there was no decision', () => {
    const map = read('early_end')!;
    expect(map.state).toBe('complete');
    expect(map.stages.filter((stage) => !stage.reached).map((stage) => stage.id)).toEqual(['pricing', 'decision_close', 'finish']);
    expect(map.stages[2]).toMatchObject({ id: 'value', toSec: 340, exitWords: 'Ended by the system', end: { turnIndex: null } });
    expect(map.facts.find((fact) => fact.id === 'funding')).toMatchObject({ words: 'Not explored', evidence: null });
    expect(answersOf(map, 'F3').answers.map((answer) => [answer.evidence.turnIndex, answer.words])).toEqual([[61, 'Generic']]);
    expect(answersOf(map, 'F3').counted).toMatchObject({ words: 'Generic', evidence: { turnIndex: 61 } });
    expect(answersOf(map, 'F1')).toMatchObject({ surface: null, answers: [], counted: null, resolved: false });
    expect(map.pricingBranch).toBeNull();
    expect(map.enrolment).toEqual({
      outcome: 'not_reached', words: 'Enrolment: not reached', conditions: [], reason: 'There was not enough time to reach a decision.', ask: null,
    });
  });

  it('reads a noisy call: whole-turn red flags for HR to check, and the counts it was sent instead of a list', () => {
    const map = read('noisy')!;
    expect(map.state).toBe('complete');
    expect(map.redFlags).toHaveLength(10);
    expect(map.redFlagsNotListed).toBe(0);
    // No span was recorded, so the server sent the whole turn: shown as that, and never as proof of the claim.
    const first = map.redFlags[0];
    expect(first).toMatchObject({ words: 'A price that is not on the deck', certainty: 'Review this claim' });
    expect(first.evidence).toMatchObject({ turnIndex: 47, wholeTurn: true, quote: expect.stringContaining('$7,000') });
    expect(map.redFlags.every((flag) => flag.certainty === 'Review this claim')).toBe(true);
    expect(map.earlyPrices).toHaveLength(16);
    // S12: a repeat of the parking line is not spoken again while it is still fresh; the price turn is still logged.
    expect(map.earlyPrices.filter((price) => !price.parkedAloud)).toHaveLength(11);
    expect(map.earlyPricesNotListed).toBe(2);
    expect(map.facts.find((fact) => fact.id === 'time')).toMatchObject({ words: 'Hint 1 needed', evidence: { turnIndex: 45 } });
    expect(map.enrolment).toMatchObject({
      words: 'Enrolment: conditional yes', conditions: ['Confirm the offer in writing', 'Confirm the details'], ask: { turnIndex: 113 },
    });
  });

  it('keeps the stage timings only when the API withholds the entry, and the round alone does the same', () => {
    const { entry } = projected('withheld');
    expect(entry.withheld).toBe(true);
    expect(entry.quotes).toEqual([]);
    for (const map of [read('withheld')!, read('enrolled', true)!]) {
      expect(map.state).toBe('withheld');
      expect(map.stages.filter((stage) => stage.reached)).toHaveLength(6);
      expect(map.stages.every((stage) => stage.exitWords === null)).toBe(true);
      expect(map).toMatchObject({ facts: [], objections: [], redFlags: [], earlyPrices: [], enrolment: null, pricingBranch: null });
    }
  });

  it('says a staged attempt with no final map is incomplete, and an invalid one unavailable', () => {
    const marker = read('marker_only')!;
    expect(marker.state).toBe('incomplete');
    expect(marker.stages).toEqual([]);
    const startup = read('startup_only')!;
    expect(startup.state).toBe('incomplete');
    expect(startup.stages.some((stage) => stage.reached)).toBe(false);
    expect(read('invalid')!.state).toBe('unavailable');
    expect(read('marker_only', true)!.state).toBe('withheld');
    // A map that came with an invalid status is still not shown.
    const { entry, turns } = projected('enrolled');
    expect(stagedCallMapFor([{ ...entry, status: 'invalid' }], SID, turns, false)!).toMatchObject({ state: 'unavailable', stages: [], redFlags: [] });
  });

  it('leaves a legacy attempt to today\'s rendering: the API sends no entry for it', () => {
    const { entry, turns } = projected('enrolled');
    expect(stagedCallMapFor(undefined, SID, turns, false)).toBeNull();
    expect(stagedCallMapFor([{ ...entry, session_id: 'a-legacy-session' }], SID, turns, false)).toBeNull();
    expect(isStagedAttempt([entry], 'a-legacy-session')).toBe(false);
    expect(stagedScoreOf({})).toBeNull();
  });
});

describe('details the API projection decides', () => {
  it('says a question asked after her worry or test named the fact, with no hint, as that', () => {
    const summary = (cue: string) => fullMap({ fact_summary: [{ fact_id: 'time', discovery_source: 'after_hint', max_hint_strength: 0, cue_kind: cue, first_probe_turn_index: 11 }] });
    expect(view([entry({ map: summary('surface') })])!.facts[0].words).toBe('Asked after her worry was raised');
    expect(view([entry({ map: summary('test') })])!.facts[0].words).toBe('Asked after her test question');
    // The quote on the probe at the summary's turn is still shown.
    expect(view([entry({ map: summary('surface') })])!.facts[0].evidence!.quote).toBe('What does a normal week look like for you?');
  });

  it('measures a quote in code points, as the server cuts it', () => {
    const emoji = '\u{1F600}'.repeat(241);
    expect(view([entry({ quotes: [{ seq: 3, turn_index: 11, quote: emoji, clipped: true, whole_turn: false }] })])!.facts[0].evidence!.quote).toBe(emoji);
    expect(view([entry({ quotes: [{ seq: 3, turn_index: 11, quote: `${emoji}x`, clipped: true, whole_turn: false }] })])!.facts[0].evidence!.quote).toBeNull();
  });

  it('never reads a quote under the name the web first assumed', () => {
    expect(view([entry({ quotes: [{ seq: 3, turn_index: 11, text: 'What does a normal week look like for you?' }] })])!.facts[0].evidence!.quote).toBeNull();
  });
});
