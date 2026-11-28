/**
 * M037 S06: the staged administration gate. It runs only for an authenticated staged session,
 * never lets a missing or invalid map fall back to legacy, recomputes slip from the frozen
 * schedule, and checks every map reference against this attempt's raw rows. It never requires
 * tailoring or an enrolment. Owner (AUTHORITATIVE): the candidate raising price early is parked and
 * noted for HR: "yes"; made-up offers: "enrol with a red flag for hr".
 */
import { describe, expect, it } from 'vitest';
import { parseR1CallMap } from '../lib/r1/call-map.js';
import { evaluateR1Gate, type R1GateInput } from '../lib/r1/gate.js';
import { evaluateStagedAdministration, r1StagedPriceTalk, R1_STAGED_PARKING_LINES } from '../lib/r1/staged-gate.js';
import { parseR1AdministrationLog } from '../lib/r1/admin-log.js';
import { computeTranscriptStats, toR1Turns } from '../lib/r1/transcript.js';
import { cleanLogRows, interviewRows } from './support/r1-scorer.js';
import { rawTurns, scenario, STAGED_FIXTURE, STAGED_SESSION, stagedRows, type StagedScenario } from './support/r1-staged-call-map.js';

const gate = (s: StagedScenario, map: unknown = s.map, turns = rawTurns(s)) =>
  evaluateStagedAdministration({ parsed: parseR1CallMap(stagedRows(map), STAGED_SESSION), turns, sessionId: STAGED_SESSION });

describe('S06 staged administration gate', () => {
  it('agrees with the worker map-only checks on every fixture, adding no transcript failure', () => {
    for (const name of ['enrolled', 'early_end', 'noisy'] as const) {
      const s = scenario(name);
      expect(gate(s)).toEqual(s.map_failures);
    }
    expect(scenario('early_end').map_failures).toEqual(expect.arrayContaining([
      'stage_missing:pricing', 'stage_missing:decision_close', 'stage_delivery_missing:f1', 'stage_delivery_missing:f4']));
  });

  it('fails closed on a missing, invalid or truncated map and never reads it as legacy', () => {
    const s = scenario('enrolled');
    const startupOnly = parseR1CallMap(stagedRows(s.map).slice(0, 1), STAGED_SESSION);
    expect(startupOnly.mode).toBe('staged_v1');
    expect(evaluateStagedAdministration({ parsed: startupOnly, turns: rawTurns(s), sessionId: STAGED_SESSION }))
      .toEqual(['staged_map_missing']);
    expect(gate(s, { ...s.map, schema: 2 })).toEqual(['staged_map_invalid']);
    expect(gate(s, { ...s.map, truncated: true })).toContain('staged_map_truncated');
  });

  it('recomputes slip from the frozen deadline, not a worker-supplied zero', () => {
    const s = scenario('enrolled');
    const moves = s.map.moves as Array<Record<string, number | string | null>>;
    moves[0].delivered_r = (moves[0].deadline_r as number) + 61;
    moves[5].delivered_r = (moves[5].deadline_r as number) + 90;
    expect(gate(s)).toEqual(['family_slip:f2', 'counter_slip']);
  });

  it('catches audible learner price talk before pricing, allowing only the exact parking lines', () => {
    const s = scenario('enrolled');
    const pricing = (s.map.events as Array<Record<string, unknown>>)
      .find((e) => e.kind === 'stage_entered' && e.stage_id === 'pricing')!;
    const early = s.turns.find((t) => t.speaker === 'bot' && t.turn_index < (pricing.turn_index as number))!;
    const leak = structuredClone(s);
    leak.turns = s.turns.map((t) => (t === early ? { ...t, text: 'It costs nine thousand dollars, you know.' } : t));
    expect(gate(leak)).toEqual(['learner_price_before_pricing']);
    const parked = structuredClone(s);
    parked.turns = s.turns.map((t) => (t === early ? { ...t, text: `${R1_STAGED_PARKING_LINES[0]} Tell me more.` } : t));
    expect(gate(parked)).toEqual([]);
    // S06 review: a barge-in cuts the parking line where it was heard; the cut line is still parking.
    for (const cut of ["I'd like to finish understanding the fit first; we can discuss cost",
      'Okay. Can we come back to cost? I want to see if this']) {
      const heard = structuredClone(s);
      heard.turns = s.turns.map((t) => (t === early ? { ...t, text: cut } : t));
      expect(gate(heard)).toEqual([]);
    }
    // Only the last (cut) sentence may be a prefix; a full sentence about cost before it is a leak.
    const notCut = structuredClone(s);
    notCut.turns = s.turns.map((t) => (t === early ? { ...t, text: 'It costs a lot. Can we come back to' } : t));
    expect(gate(notCut)).toEqual(['learner_price_before_pricing']);
    const after = s.turns.find((t) => t.speaker === 'bot' && t.turn_index > (pricing.turn_index as number))!;
    const priced = structuredClone(s);
    priced.turns = s.turns.map((t) => (t === after ? { ...t, text: 'What would the monthly payments be?' } : t));
    expect(gate(priced)).toEqual([]);
  });

  it('rejects references to missing rows, the wrong speaker or another attempt', () => {
    const s = scenario('enrolled');
    const missing = structuredClone(s.map);
    (missing.enrolment as Record<string, unknown>).ask_turn_index = 9999;
    expect(gate(s, missing)).toEqual(['staged_turn_reference_invalid']);
    const wrongSpeaker = structuredClone(s.map);
    const moves = wrongSpeaker.moves as Array<Record<string, unknown>>;
    moves[0].turn_index = moves[0].response_turn_index;
    expect(gate(s, wrongSpeaker)).toEqual(['staged_turn_reference_invalid']);
    expect(gate(s, s.map, rawTurns(s, 'session-other'))).toEqual(['staged_turn_reference_invalid']);
  });

  it('flags a summary reveal that no audible reveal event supports', () => {
    const s = scenario('enrolled');
    const map = structuredClone(s.map);
    const facts = map.fact_summary as Array<Record<string, unknown>>;
    const told = facts.find((f) => f.first_reveal_turn_index !== null)!;
    const other = s.turns.find((t) => t.speaker === 'bot' && t.turn_index !== told.first_reveal_turn_index
      && !(map.events as Array<Record<string, unknown>>).some((e) => e.turn_index === t.turn_index))!;
    told.first_reveal_turn_index = other.turn_index;
    expect(gate(s, map)).toEqual(['unauthorized_fact_reveal']);
  });

  it('mirrors the worker price fence and pins the authored parking lines', () => {
    expect(R1_STAGED_PARKING_LINES).toEqual(STAGED_FIXTURE.parking_lines);
    expect(r1StagedPriceTalk('What salary do you earn now?')).toBe(false);
    expect(r1StagedPriceTalk('What salary would the course help with, and what is the fee?')).toBe(true);
    expect(r1StagedPriceTalk('Is it free?')).toBe(true);
    expect(r1StagedPriceTalk('About 500 a month')).toBe(true);
    expect(r1StagedPriceTalk('Tell me about your evenings.')).toBe(false);
  });

  it('adds staged codes to the existing gate only when the session is staged', () => {
    const rows = interviewRows();
    const base: R1GateInput = {
      transcript: computeTranscriptStats(toR1Turns(rows)),
      log: parseR1AdministrationLog(cleanLogRows()),
      sessionStatus: 'completed', terminalReason: 'conversation_complete', attemptOutcome: 'completed',
      scoring: { complete: true, runsAgree: true, evidenceValid: true },
    };
    const legacy = evaluateR1Gate(base);
    expect(legacy).toEqual({ passed: true, failures: [] });
    const s = scenario('early_end');
    const staged = evaluateR1Gate({ ...base, staged: {
      parsed: parseR1CallMap(stagedRows(s.map), STAGED_SESSION), turns: rawTurns(s), sessionId: STAGED_SESSION } });
    expect(staged.passed).toBe(false);
    expect(staged.failures).toEqual(s.map_failures);
    const clean = scenario('enrolled');
    expect(evaluateR1Gate({ ...base, staged: {
      parsed: parseR1CallMap(stagedRows(clean.map), STAGED_SESSION), turns: rawTurns(clean), sessionId: STAGED_SESSION } }))
      .toEqual({ passed: true, failures: [] });
  });
});
