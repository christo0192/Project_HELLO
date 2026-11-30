/**
 * M037 S06: the deterministic, explicitly uncalibrated second score. Owner (AUTHORITATIVE): the new
 * score is shown next to the current one until real advisors calibrate it: "yes"; calibration:
 * "yes but not now. i will use them to test after we get this to production"; "better report also
 * a better conversation i need a balance". Unknown is null, never a zero; the enrolment outcome, a
 * learner yes and red flags earn nothing.
 */
import { describe, expect, it } from 'vitest';
import { parseR1CallMap } from '../lib/r1/call-map.js';
import { computeStagedScore, computeStagedScoreSafely, R1_STAGED_SCORE_VERSION } from '../lib/r1/staged-score.js';
import { rawTurns, scenario, STAGED_SESSION, stagedRows, type StagedScenario } from './support/r1-staged-call-map.js';

const score = (s: StagedScenario, map: unknown = s.map, turns = rawTurns(s)) =>
  computeStagedScore(parseR1CallMap(stagedRows(map), STAGED_SESSION), turns, STAGED_SESSION);

describe('S06 staged score', () => {
  it('scores a complete call from verified evidence only, uncalibrated and out of every decision', () => {
    const result = score(scenario('enrolled'));
    // Discovery: time, value and decision asked before any cue (3 x 6.25); funding only told (0).
    expect(result).toMatchObject({
      version: R1_STAGED_SCORE_VERSION, status: 'complete', overall: 94,
      coverage: { facts: 4, answers: 4 }, calibrated: false, affects_decision: false, reason_codes: [],
    });
    expect(result.components.discovery).toMatchObject({ earned: 18.75, max: 25 });
    expect(result.components.objection_fit).toMatchObject({ earned: 40, max: 40 });
    expect(result.components.pricing_fit).toMatchObject({ earned: 20, max: 20 });
    expect(result.components.next_step).toMatchObject({ earned: 15, max: 15 });
    const candidates = new Set(rawTurns(scenario('enrolled')).filter((t) => t.speaker === 'candidate').map((t) => t.turn_index));
    for (const part of Object.values(result.components)) {
      for (const index of part.evidence_turn_indices) expect(candidates.has(index)).toBe(true);
    }
    // A hint before the question costs credit: time after hint 1 is 0.75, value and decision after
    // hint 2 are 0.5 each (discovery 10.94); the generic value answer earns 0.25 of its 10 (fit 32.5).
    const noisy = score(scenario('noisy'));
    expect(noisy).toMatchObject({ status: 'complete', overall: 78 });
    expect(noisy.components.discovery).toMatchObject({ earned: 10.94, max: 25 });
    expect(noisy.components.objection_fit).toMatchObject({ earned: 32.5, max: 40 });
  });

  it('is unchanged by the enrolment outcome, the learner yes or red flags', () => {
    const s = scenario('noisy');
    const before = score(s);
    const map = structuredClone(s.map);
    Object.assign(map.enrolment as object, { outcome: 'not_enrolled', reason: 'no_enrol_ask', condition_ids: [], condition_id: null });
    map.events = (map.events as Array<Record<string, unknown>>).filter((e) => e.kind !== 'red_flag')
      .map((e) => (e.kind === 'enrolment_outcome' ? { ...e, outcome: 'not_enrolled', condition_ids: [] } : e));
    expect(score(s, map)).toEqual(before);
  });

  it('shows known parts with insufficient evidence for a partial call, never an inflated total', () => {
    const result = score(scenario('early_end'));
    expect(result.status).toBe('insufficient_evidence');
    expect(result.overall).toBeNull();
    expect(result.components.pricing_fit.earned).toBeNull();
    expect(result.components.objection_fit.earned).toBe(12.5); // F2 tailored, F3 generic; F1/F4 unknown
    expect(result.coverage).toEqual({ facts: 3, answers: 2 });
    expect(result.reason_codes).toEqual(expect.arrayContaining(['answers_incomplete', 'discovery_incomplete']));
  });

  it('turns an observed absence after a fair opportunity into zero, and unknown into null', () => {
    const s = scenario('enrolled');
    const map = structuredClone(s.map);
    const evidence = map.score_evidence as Record<string, Record<string, unknown>>;
    evidence.pricing_feasibility = { ...evidence.pricing_feasibility, status: 'absent', turn_indices: [] };
    expect(score(s, map)).toMatchObject({ status: 'complete', overall: 84 });
    evidence.pricing_feasibility = { ...evidence.pricing_feasibility, status: 'unknown' };
    expect(score(s, map)).toMatchObject({ status: 'insufficient_evidence', overall: null });
  });

  it('never trusts a reference it cannot verify against raw candidate rows', () => {
    const s = scenario('enrolled');
    const map = structuredClone(s.map);
    const learnerRow = s.turns.find((t) => t.speaker === 'bot')!.turn_index;
    (map.enrolment as Record<string, unknown>).ask_turn_index = learnerRow;
    const result = score(s, map);
    expect(result.status).toBe('insufficient_evidence');
    expect(result.reason_codes).toContain('reference_invalid');
    const evidence = map.score_evidence as Record<string, Record<string, unknown>>;
    evidence.follow_through = { ...evidence.follow_through, reader_version: 'future-reader' };
    expect(score(s, map).reason_codes).toContain('reader_version_unsupported');
    expect(score(s, s.map, rawTurns(s, 'session-other')).status).toBe('insufficient_evidence');
  });

  it('credits an objection answer only when it follows the audible surface', () => {
    const s = scenario('enrolled');
    const map = structuredClone(s.map);
    const f2 = (map.objection_summary as Array<Record<string, unknown>>).find((o) => o.family_id === 'F2')!;
    // A real candidate row, but one spoken before the learner raised the objection.
    f2.answer_turn_index = s.turns.filter((t) => t.speaker === 'candidate'
      && t.turn_index < (f2.surface_turn_index as number)).at(-1)!.turn_index;
    const result = score(s, map);
    expect(result.status).toBe('insufficient_evidence');
    expect(result.components.objection_fit.earned).toBe(30);
    expect(result.reason_codes).toContain('reference_invalid');
  });

  it('is unavailable without a usable staged map, and never throws', () => {
    const s = scenario('enrolled');
    expect(score(s, { ...s.map, truncated: true })).toMatchObject({ status: 'unavailable', reason_codes: ['staged_map_truncated'] });
    expect(score(s, { ...s.map, schema: 2 })).toMatchObject({ status: 'unavailable', reason_codes: ['staged_map_invalid'] });
    expect(computeStagedScore(parseR1CallMap(stagedRows(s.map).slice(0, 1), STAGED_SESSION), rawTurns(s), STAGED_SESSION))
      .toMatchObject({ status: 'unavailable', reason_codes: ['staged_map_missing'] });
    expect(computeStagedScore({ mode: 'legacy', status: 'legacy', map: null }, [], STAGED_SESSION).status).toBe('unavailable');
    const broken = { mode: 'staged_v1', status: 'complete', map: { fact_summary: [] } } as never;
    expect(computeStagedScoreSafely(broken, rawTurns(s), STAGED_SESSION)).toMatchObject({ status: 'unavailable' });
  });
});
