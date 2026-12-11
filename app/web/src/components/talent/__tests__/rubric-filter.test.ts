/**
 * The rubric filter's rules (0183, picture "Variant A, pick a job first"): one pure function decides,
 * and the URL round-trips. A rating is only ever read against the chosen job's agent (role).
 */
import { describe, expect, it } from 'vitest';
import type { Candidate, CandidateRubric, RubricMetric } from '../../../types';
import {
  formatRubricParam,
  formatWeightPct,
  matchesRubricFilter,
  offeredRubricMetrics,
  parseRubricParam,
  pruneRubricSelection,
  removeRubricMetric,
  rowsCarryRubric,
  rubricChipLabel,
  rubricLevelCounts,
  rubricScoredCount,
  toggleRubricLevel,
} from '../rubricFilter';
import {
  EMPTY_CANDIDATE_FILTERS,
  buildCandidateSearch,
  hasActiveFilters,
  matchesCandidateFilters,
  panelFilterCount,
  parseCandidateFilters,
} from '../candidateFilters';

const ROLE_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const ROLE_B = 'bbbbbbbb-0000-4000-8000-00000000000b';

const withRubric = (rubric: CandidateRubric | null | undefined) => ({ rubric });
const a = (scores: CandidateRubric['scores']) => withRubric({ role_id: ROLE_A, scores });
const b = (scores: CandidateRubric['scores']) => withRubric({ role_id: ROLE_B, scores });

describe('matchesRubricFilter', () => {
  it('lets everyone through with nothing ticked, even with no rubric', () => {
    expect(matchesRubricFilter(withRubric(undefined), [], ROLE_A)).toBe(true);
    expect(matchesRubricFilter(withRubric(null), [], null)).toBe(true);
  });

  it('matches when the rating is one of the ticked levels (any of several ticks)', () => {
    const sel = [{ key: 'communication', levels: [3, 4] as const }].map((c) => ({ ...c, levels: [...c.levels] }));
    expect(matchesRubricFilter(a({ communication: 3 }), sel, ROLE_A)).toBe(true);
    expect(matchesRubricFilter(a({ communication: 4 }), sel, ROLE_A)).toBe(true);
    expect(matchesRubricFilter(a({ communication: 2 }), sel, ROLE_A)).toBe(false);
  });

  it('needs every ticked metric to fit', () => {
    const sel = [
      { key: 'communication', levels: [3, 4] as Array<1 | 2 | 3 | 4> },
      { key: 'technical_depth', levels: [4] as Array<1 | 2 | 3 | 4> },
    ];
    expect(matchesRubricFilter(a({ communication: 3, technical_depth: 4 }), sel, ROLE_A)).toBe(true);
    expect(matchesRubricFilter(a({ communication: 3, technical_depth: 3 }), sel, ROLE_A)).toBe(false);
    expect(matchesRubricFilter(a({ communication: 1, technical_depth: 4 }), sel, ROLE_A)).toBe(false);
  });

  it('never matches without a rating: not enough evidence, a missing metric, no rubric', () => {
    const sel = [{ key: 'communication', levels: [1, 2, 3, 4] as Array<1 | 2 | 3 | 4> }];
    expect(matchesRubricFilter(a({ communication: null }), sel, ROLE_A)).toBe(false);
    expect(matchesRubricFilter(a({ stability: 4 }), sel, ROLE_A)).toBe(false);
    // An older five-point or legacy screening, or none yet: the API sends null.
    expect(matchesRubricFilter(withRubric(null), sel, ROLE_A)).toBe(false);
    expect(matchesRubricFilter(withRubric(undefined), sel, ROLE_A)).toBe(false);
  });

  it('never reads a rating against another agent, even with the same metric key', () => {
    const sel = [{ key: 'communication', levels: [4] as Array<1 | 2 | 3 | 4> }];
    // Agent B rated communication 4 on ITS rubric: not a match for agent A's job.
    expect(matchesRubricFilter(b({ communication: 4 }), sel, ROLE_A)).toBe(false);
    expect(matchesRubricFilter(b({ communication: 4 }), sel, ROLE_B)).toBe(true);
    expect(matchesRubricFilter(a({ communication: 4 }), sel, ROLE_B)).toBe(false);
  });

  it('matches nobody when ticks exist but no job (role) is chosen', () => {
    const sel = [{ key: 'communication', levels: [4] as Array<1 | 2 | 3 | 4> }];
    expect(matchesRubricFilter(a({ communication: 4 }), sel, null)).toBe(false);
    expect(matchesRubricFilter(a({ communication: 4 }), sel, undefined)).toBe(false);
  });

  it('ignores a malformed score that slipped through', () => {
    const sel = [{ key: 'communication', levels: [3] as Array<1 | 2 | 3 | 4> }];
    const odd = { rubric: { role_id: ROLE_A, scores: { communication: '3' as unknown as 3 } } };
    expect(matchesRubricFilter(odd, sel, ROLE_A)).toBe(false);
  });

  it('works on retired metrics a candidate still carries', () => {
    const sel = [{ key: 'stability', levels: [2] as Array<1 | 2 | 3 | 4> }];
    expect(matchesRubricFilter(a({ stability: 2 }), sel, ROLE_A)).toBe(true);
  });
});

describe('the URL value', () => {
  it('parses `key:levels;key:levels`, sorting and de-duplicating levels', () => {
    expect(parseRubricParam('communication:4.3.3;technical_depth:4')).toEqual([
      { key: 'communication', levels: [3, 4] },
      { key: 'technical_depth', levels: [4] },
    ]);
  });

  it('drops malformed entries, never throws', () => {
    for (const raw of ['', ';', 'communication', 'communication:', 'communication:5', 'communication:0', 'communication:3.x',
      'Communication:3', '1bad:3', 'communication:3,4', ':3', 'communication:3:4']) {
      expect(parseRubricParam(raw), raw).toEqual([]);
    }
    expect(parseRubricParam('communication:3;communication:4;ok_key:1;bad key:2')).toEqual([
      { key: 'communication', levels: [3] },
      { key: 'ok_key', levels: [1] },
    ]);
    expect(parseRubricParam(null)).toEqual([]);
  });

  it('round-trips through the filters and survives a reload', () => {
    const filters = { ...EMPTY_CANDIDATE_FILTERS, jobId: 'aaaaaaaa-0000-4000-8000-000000000001', recommendations: ['advance'],
      rubric: [{ key: 'communication', levels: [3, 4] as Array<1 | 2 | 3 | 4> }, { key: 'technical_depth', levels: [4] as Array<1 | 2 | 3 | 4> }] };
    const params = buildCandidateSearch(filters);
    expect(params.get('rubric')).toBe('communication:3.4;technical_depth:4');
    const reread = parseCandidateFilters(new URLSearchParams(params.toString()));
    expect(reread.rubric).toEqual(filters.rubric);
    expect(buildCandidateSearch(reread).toString()).toBe(params.toString());
  });

  it('leaves every href without it byte-identical (no rubric key at all)', () => {
    const params = new URLSearchParams('status=screened&recommendation=advance&job=aaaaaaaa-0000-4000-8000-000000000001&q=ana');
    const parsed = parseCandidateFilters(params);
    expect(parsed).not.toHaveProperty('rubric');
    expect(buildCandidateSearch(parsed).toString()).toBe(params.toString());
  });

  it('puts it after review and before the search', () => {
    const s = buildCandidateSearch({ ...EMPTY_CANDIDATE_FILTERS, review: 'reviewed', query: 'x', rubric: [{ key: 'ownership', levels: [2] }] }).toString();
    expect(s.indexOf('review=')).toBeLessThan(s.indexOf('rubric='));
    expect(s.indexOf('rubric=')).toBeLessThan(s.indexOf('q='));
  });

  it('formats an empty selection as nothing', () => {
    expect(formatRubricParam([])).toBe('');
    expect(buildCandidateSearch({ ...EMPTY_CANDIDATE_FILTERS, rubric: [] }).has('rubric')).toBe(false);
  });
});

describe('editing the selection', () => {
  const order = ['communication', 'technical_depth', 'ownership'];
  it('ticks and unticks one rating, keeping the agent\'s metric order', () => {
    let sel = toggleRubricLevel([], 'ownership', 2, order);
    sel = toggleRubricLevel(sel, 'communication', 4, order);
    sel = toggleRubricLevel(sel, 'communication', 3, order);
    expect(sel).toEqual([
      { key: 'communication', levels: [3, 4] },
      { key: 'ownership', levels: [2] },
    ]);
    sel = toggleRubricLevel(sel, 'ownership', 2, order);
    expect(sel).toEqual([{ key: 'communication', levels: [3, 4] }]);
  });

  it('removes a whole metric (its chip)', () => {
    expect(removeRubricMetric([{ key: 'a_b', levels: [1] }, { key: 'c_d', levels: [2] }], 'a_b')).toEqual([{ key: 'c_d', levels: [2] }]);
  });

  it('drops keys the chosen job\'s agent does not rate', () => {
    const sel = [{ key: 'communication', levels: [3] as Array<1 | 2 | 3 | 4> }, { key: 'night_shift_fit', levels: [4] as Array<1 | 2 | 3 | 4> }];
    expect(pruneRubricSelection(sel, [{ key: 'communication' }])).toEqual([{ key: 'communication', levels: [3] }]);
    expect(pruneRubricSelection(sel, [])).toEqual([]);
  });
});

describe('counts and the offered metrics', () => {
  const rows = [
    a({ communication: 4, stability: 2 }),
    a({ communication: 3, stability: null }),
    a({ communication: null }),
    b({ communication: 4 }),
    withRubric(null),
    withRubric(undefined),
  ];

  it('counts per rating, only on the agent\'s own rubric', () => {
    const counts = rubricLevelCounts(rows, ['communication', 'stability'], ROLE_A);
    expect(counts.get('communication')).toEqual([0, 0, 1, 1]);
    expect(counts.get('stability')).toEqual([0, 1, 0, 0]);
    expect(rubricScoredCount(rows, ROLE_A)).toBe(3);
    expect(rubricScoredCount(rows, ROLE_B)).toBe(1);
  });

  const metrics: RubricMetric[] = [
    { key: 'communication', name: 'Communication', weight_pct: 60, retired: false },
    { key: 'stability', name: 'Stability', weight_pct: 50, retired: true },
    { key: 'night_shift_fit', name: 'Night-shift fit', weight_pct: 20, retired: true },
  ];

  it('offers active metrics, and a retired one only when a candidate carries it or a link ticked it', () => {
    expect(offeredRubricMetrics(metrics, rows, ROLE_A).map((m) => m.key)).toEqual(['communication', 'stability']);
    expect(offeredRubricMetrics(metrics, [], ROLE_A).map((m) => m.key)).toEqual(['communication']);
    expect(offeredRubricMetrics(metrics, [], ROLE_A, [{ key: 'night_shift_fit', levels: [1] }]).map((m) => m.key))
      .toEqual(['communication', 'night_shift_fit']);
    // Agent B's candidates do not make agent A's retired metric appear.
    expect(offeredRubricMetrics(metrics, [b({ stability: 3 })], ROLE_A).map((m) => m.key)).toEqual(['communication']);
  });
});

describe('words', () => {
  it('names a chip "Metric: Level, Level", in order', () => {
    expect(rubricChipLabel('Communication', [4, 3])).toBe('Communication: Good, Excellent');
    expect(rubricChipLabel('Technical depth', [1])).toBe('Technical depth: Poor');
  });
  it('writes weights as the panel shows them', () => {
    expect(formatWeightPct(25)).toBe('25%');
    expect(formatWeightPct(33.33)).toBe('33.3%');
  });
  it('knows when the rows carry the field', () => {
    expect(rowsCarryRubric([{ rubric: null }, { rubric: { role_id: ROLE_A, scores: {} } }])).toBe(true);
    expect(rowsCarryRubric([{ rubric: null }, {}])).toBe(false);
    expect(rowsCarryRubric([])).toBe(false);
  });
});

describe('with the other filters', () => {
  const candidate = (over: Partial<Candidate>): Candidate => ({
    id: 'c', name: 'Fixture Person', email: null, phone_e164: null, phone_valid: false, skills: [], experience_years: null,
    status: 'screened', role_id: ROLE_A, created_at: '2026-12-01T00:00:00Z', latest_recommendation: 'advance', latest_score: 80,
    ...over,
  } as Candidate);
  const filters = { ...EMPTY_CANDIDATE_FILTERS, recommendations: ['advance'], rubric: [{ key: 'communication', levels: [4] as Array<1 | 2 | 3 | 4> }] };

  it('is AND-ed with the recommendation', () => {
    const ctx = { jobRoleId: ROLE_A };
    expect(matchesCandidateFilters(candidate({ rubric: { role_id: ROLE_A, scores: { communication: 4 } } }), filters, ctx)).toBe(true);
    expect(matchesCandidateFilters(candidate({ latest_recommendation: 'hold', rubric: { role_id: ROLE_A, scores: { communication: 4 } } }), filters, ctx)).toBe(false);
    expect(matchesCandidateFilters(candidate({ rubric: { role_id: ROLE_A, scores: { communication: 3 } } }), filters, ctx)).toBe(false);
    // No context (no job): ticks match nobody.
    expect(matchesCandidateFilters(candidate({ rubric: { role_id: ROLE_A, scores: { communication: 4 } } }), filters)).toBe(false);
  });

  it('counts each ticked metric once in the bubble and as an active filter', () => {
    expect(panelFilterCount(filters)).toBe(2);
    expect(panelFilterCount({ ...filters, rubric: [...filters.rubric, { key: 'ownership', levels: [1, 2] }] })).toBe(3);
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, rubric: [{ key: 'ownership', levels: [1] }] })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, rubric: [] })).toBe(false);
  });
});
