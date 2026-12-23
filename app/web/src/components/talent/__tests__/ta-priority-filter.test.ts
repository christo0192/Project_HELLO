/**
 * The review priority filter and its words (0244, M058): the `priority` key in the address, the matching rule
 * the server shares (the 0244 truth table), the boxes kept in step with "TA pending", the counts, and the copy
 * a recruiter reads, which never promises accuracy and never names how a candidate sounded.
 */
import { describe, expect, it } from 'vitest';
import type { Candidate, TaDecision, TaPriority } from '../../../types';
import {
  buildCandidateSearch,
  EMPTY_CANDIDATE_FILTERS,
  hasActiveFilters,
  matchesCandidateFilters,
  panelFilterCount,
  parseCandidateFilters,
  removeTaDecisionChoice,
  rowsCarryTaPriority,
  TA_PRIORITY_BUCKET_REASON,
  TA_PRIORITY_FILTER_HINT,
  TA_PRIORITY_HOVER,
  TA_PRIORITY_OPTION_LABEL,
  TA_PRIORITY_UNAVAILABLE_NOTE,
  taPriorityLabel,
  toggleTaDecisionChoice,
  toggleTaPriorityChoice,
  type CandidateFilters,
} from '../candidateFilters';

const row = (ta_decision: TaDecision | null, ta_priority: TaPriority | null = null): Candidate =>
  ({
    id: '0d000000-0000-4000-8000-000000000001',
    name: 'Test Person',
    status: 'screened',
    created_at: '2026-12-01T00:00:00Z',
    latest_recommendation: 'advance',
    latest_score: 3,
    ta_decision,
    ta_priority,
  }) as unknown as Candidate;

const withTa = (taDecisions: TaDecision[], taPriorities: TaPriority[]): CandidateFilters => ({
  ...EMPTY_CANDIDATE_FILTERS,
  ...(taDecisions.length > 0 ? { taDecisions } : {}),
  ...(taPriorities.length > 0 ? { taPriorities } : {}),
});

const ON = { taAvailable: true, priorityAvailable: true };

describe('the priority key in the address', () => {
  it('round-trips in the canonical order, after the bucket and before the search', () => {
    const f = parseCandidateFilters(new URLSearchParams('priority=low,high&ta=pending&q=ann'));
    expect(f.taPriorities).toEqual(['high', 'low']);
    expect(buildCandidateSearch(f).toString()).toBe('ta=pending&priority=high%2Clow&q=ann');
    const bucket = 'b0c4e700-0000-4000-8000-000000000100';
    expect(buildCandidateSearch({ ...f, bucket }).toString()).toBe(`ta=pending&bucket=${bucket}&priority=high%2Clow&q=ann`);
  });
  it('drops unknown values, and leaves the key out when nothing is left, so older addresses are unchanged', () => {
    expect(parseCandidateFilters(new URLSearchParams('priority=urgent,medium, low ,high,high')).taPriorities).toEqual(['high', 'medium', 'low']);
    const none = parseCandidateFilters(new URLSearchParams('priority=urgent&ta=pending'));
    expect(none).not.toHaveProperty('taPriorities');
    expect(buildCandidateSearch(none).toString()).toBe('ta=pending');
    expect(parseCandidateFilters(new URLSearchParams('ta=pending'))).not.toHaveProperty('taPriorities');
    expect(buildCandidateSearch({ ...EMPTY_CANDIDATE_FILTERS, taPriorities: [] }).toString()).toBe('');
  });
});

describe('the matching rule is the 0244 truth table', () => {
  // [T, P, accepted, rejected, pending high, pending low, pending no band, untracked]
  const TABLE: Array<[TaDecision[], TaPriority[], boolean, boolean, boolean, boolean, boolean, boolean]> = [
    [[], [], true, true, true, true, true, true],
    [['pending'], [], false, false, true, true, true, false],
    [[], ['high'], false, false, true, false, false, false],
    [['pending'], ['high'], false, false, true, false, false, false],
    [['accepted'], ['high'], true, false, true, false, false, false],
    [['accepted'], [], true, false, false, false, false, false],
    [['pending'], ['high', 'low'], false, false, true, true, false, false],
  ];
  const ROWS = [row('accepted'), row('rejected'), row('pending', 'high'), row('pending', 'low'), row('pending', null), row(null)];
  it.each(TABLE)('ta=%j priority=%j', (T, P, ...expected) => {
    expect(ROWS.map((c) => matchesCandidateFilters(c, withTa(T, P), ON))).toEqual(expected);
  });
  it('does not throw with no TA key at all (the legacy list)', () => {
    expect(matchesCandidateFilters(row('pending', 'low'), EMPTY_CANDIDATE_FILTERS, ON)).toBe(true);
    expect(matchesCandidateFilters(row('pending', 'low'), EMPTY_CANDIDATE_FILTERS)).toBe(true);
  });
  it('a priority that cannot be applied is not applied: the TA ticks alone decide, as before', () => {
    const off = { taAvailable: true, priorityAvailable: false };
    expect(matchesCandidateFilters(row('pending', null), withTa(['pending'], ['high']), off)).toBe(true);
    expect(matchesCandidateFilters(row('accepted'), withTa([], ['high']), off)).toBe(true);
    expect(matchesCandidateFilters(row('pending'), withTa([], ['high']), {})).toBe(true);
  });
  it('a TA tick that cannot be applied is still not applied (the 0198 safeguard kept)', () => {
    const noTa = { taAvailable: false, priorityAvailable: true };
    expect(matchesCandidateFilters(row('accepted'), withTa(['pending'], []), noTa)).toBe(true);
    // The priority still narrows TA pending to its bands, and implies TA pending.
    expect(matchesCandidateFilters(row('pending', 'high'), withTa(['accepted'], ['high']), noTa)).toBe(true);
    expect(matchesCandidateFilters(row('accepted'), withTa(['accepted'], ['high']), noTa)).toBe(false);
  });
  it('the rows carry the field on every row or on none', () => {
    expect(rowsCarryTaPriority([row('pending', 'high'), row('accepted', null)])).toBe(true);
    const bare = { ...row('pending') } as Record<string, unknown>;
    delete bare.ta_priority;
    expect(rowsCarryTaPriority([row('pending', 'high'), bare as unknown as Candidate])).toBe(false);
    expect(rowsCarryTaPriority([])).toBe(false);
  });
});

describe('the boxes stay in step with "TA pending"', () => {
  it('ticking a priority ticks TA pending; unticking it leaves TA pending', () => {
    expect(toggleTaPriorityChoice({}, 'low')).toEqual({ taDecisions: ['pending'], taPriorities: ['low'] });
    expect(toggleTaPriorityChoice({ taDecisions: ['accepted'], taPriorities: ['low'] }, 'high'))
      .toEqual({ taDecisions: ['accepted', 'pending'], taPriorities: ['high', 'low'] });
    expect(toggleTaPriorityChoice({ taDecisions: ['pending'], taPriorities: ['high', 'low'] }, 'high'))
      .toEqual({ taDecisions: ['pending'], taPriorities: ['low'] });
  });
  it('unticking or removing TA pending clears the priorities; other TA ticks keep them', () => {
    expect(toggleTaDecisionChoice({ taDecisions: ['pending'], taPriorities: ['high'] }, 'pending')).toEqual({ taDecisions: [], taPriorities: [] });
    expect(toggleTaDecisionChoice({ taDecisions: ['pending'], taPriorities: ['high'] }, 'accepted'))
      .toEqual({ taDecisions: ['accepted', 'pending'], taPriorities: ['high'] });
    expect(toggleTaDecisionChoice({}, 'pending')).toEqual({ taDecisions: ['pending'], taPriorities: [] });
    expect(removeTaDecisionChoice({ taDecisions: ['pending', 'rejected'], taPriorities: ['low'] }, 'pending'))
      .toEqual({ taDecisions: ['rejected'], taPriorities: [] });
    expect(removeTaDecisionChoice({ taDecisions: ['pending', 'rejected'], taPriorities: ['low'] }, 'rejected'))
      .toEqual({ taDecisions: ['pending'], taPriorities: ['low'] });
  });
});

describe('counts', () => {
  it('a ticked priority is an active filter, and the panel counts any ticked as one', () => {
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, taPriorities: ['low'] })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, taPriorities: [] })).toBe(false);
    expect(panelFilterCount({ ...EMPTY_CANDIDATE_FILTERS, taDecisions: ['pending'] })).toBe(1);
    expect(panelFilterCount({ ...EMPTY_CANDIDATE_FILTERS, taDecisions: ['pending'], taPriorities: ['high', 'medium', 'low'] })).toBe(2);
  });
});

describe('the words a recruiter reads', () => {
  const STRINGS = [
    ...Object.values(TA_PRIORITY_HOVER),
    TA_PRIORITY_FILTER_HINT,
    TA_PRIORITY_UNAVAILABLE_NOTE,
    TA_PRIORITY_BUCKET_REASON,
    ...Object.values(TA_PRIORITY_OPTION_LABEL),
    ...(['high', 'medium', 'low'] as const).map((p) => taPriorityLabel(p)!),
  ];
  it('never name how a candidate sounded and never promise accuracy', () => {
    for (const s of STRINGS) expect(s).not.toMatch(/voice|accent|audio|speech|sound|pitch|tone|accura|guarantee|predict|likely|chance|will be/i);
  });
  it('the chip words are never a bare band', () => {
    expect(taPriorityLabel('high')).toBe('High priority');
    expect(taPriorityLabel('medium')).toBe('Medium priority');
    expect(taPriorityLabel('low')).toBe('Low priority');
    expect(taPriorityLabel('urgent')).toBeNull();
    expect(taPriorityLabel(null)).toBeNull();
  });
  it('each hover names its own band, the job, every band\u2019s figure and that it is not a decision', () => {
    expect(TA_PRIORITY_HOVER.high).toMatch(/^High review priority: near the top of this job's scored candidates\. /);
    expect(TA_PRIORITY_HOVER.medium).toMatch(/^Medium review priority: in the middle of this job's scored candidates\. /);
    expect(TA_PRIORITY_HOVER.low).toMatch(/^Low review priority: near the bottom of this job's scored candidates\. /);
    for (const s of Object.values(TA_PRIORITY_HOVER)) {
      expect(s).toContain(
        'Ranked from the scorecard against how TAs decided on past candidates of this job. In a check on 162 of them, TAs moved forward about 9 in 10 of the High group, 8 in 10 of Medium and 4 in 10 of Low; High and Medium were close. A guide to the order of review, not a decision.',
      );
    }
    expect(TA_PRIORITY_FILTER_HINT).toBe('Orders TA-pending candidates for review. Ranked from the scorecard; never a decision.');
  });
});
