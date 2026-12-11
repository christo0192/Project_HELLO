/**
 * The rubric filter's rules (0183, picture "Variant A, pick a job first"): one pure function decides,
 * and the URL round-trips. A rating is only ever read against the chosen job's agent (role), and only
 * when it was scored under the same definition of the metric as the agent's current one.
 */
import { describe, expect, it } from 'vitest';
import type { Candidate, CandidateRubric, RubricMetric } from '../../../types';
import {
  earlierDefinitionCount,
  formatRubricParam,
  formatWeightPct,
  matchesRubricFilter,
  offeredRubricMetrics,
  parseRubricParam,
  pruneRubricSelection,
  ratedUnderEarlierDefinition,
  removeRubricMetric,
  rowsCarryRubric,
  rubricChipLabel,
  rubricLevelCounts,
  rubricRating,
  rubricScopeOf,
  rubricScoredCount,
  toggleRubricLevel,
  type RubricLevel,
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

/** Definition fingerprints, built from numbers. */
const def = (n: number) => n.toString(16).padStart(12, '0');
const COMM_NOW = def(1);
const COMM_BEFORE = def(2);
const DEPTH = def(3);
const STAB = def(4);

/** Agent A's current definitions: Communication (rewritten once), Technical depth, Stability (retired). */
const SCOPE_A = rubricScopeOf(ROLE_A, [
  { key: 'communication', def: COMM_NOW },
  { key: 'technical_depth', def: DEPTH },
  { key: 'stability', def: STAB },
]);
const SCOPE_B = rubricScopeOf(ROLE_B, [{ key: 'communication', def: COMM_NOW }]);

type Entry = [RubricLevel | null, string];
const withRubric = (rubric: CandidateRubric | null | undefined) => ({ rubric });
const a = (ratings: Record<string, Entry>) => withRubric({ role_id: ROLE_A, ratings });
const b = (ratings: Record<string, Entry>) => withRubric({ role_id: ROLE_B, ratings });
const sel = (...choices: Array<[string, RubricLevel[]]>) => choices.map(([key, levels]) => ({ key, levels }));

describe('matchesRubricFilter', () => {
  it('lets everyone through with nothing ticked, even with no rubric', () => {
    expect(matchesRubricFilter(withRubric(undefined), [], SCOPE_A)).toBe(true);
    expect(matchesRubricFilter(withRubric(null), [], null)).toBe(true);
  });

  it('matches when the rating is one of the ticked levels (any of several ticks)', () => {
    const s = sel(['communication', [3, 4]]);
    expect(matchesRubricFilter(a({ communication: [3, COMM_NOW] }), s, SCOPE_A)).toBe(true);
    expect(matchesRubricFilter(a({ communication: [4, COMM_NOW] }), s, SCOPE_A)).toBe(true);
    expect(matchesRubricFilter(a({ communication: [2, COMM_NOW] }), s, SCOPE_A)).toBe(false);
  });

  it('needs every ticked metric to fit', () => {
    const s = sel(['communication', [3, 4]], ['technical_depth', [4]]);
    expect(matchesRubricFilter(a({ communication: [3, COMM_NOW], technical_depth: [4, DEPTH] }), s, SCOPE_A)).toBe(true);
    expect(matchesRubricFilter(a({ communication: [3, COMM_NOW], technical_depth: [3, DEPTH] }), s, SCOPE_A)).toBe(false);
    expect(matchesRubricFilter(a({ communication: [1, COMM_NOW], technical_depth: [4, DEPTH] }), s, SCOPE_A)).toBe(false);
  });

  it('never matches without a rating: not enough evidence, a missing metric, no rubric', () => {
    const s = sel(['communication', [1, 2, 3, 4]]);
    expect(matchesRubricFilter(a({ communication: [null, COMM_NOW] }), s, SCOPE_A)).toBe(false);
    expect(matchesRubricFilter(a({ stability: [4, STAB] }), s, SCOPE_A)).toBe(false);
    // An older five-point or legacy screening, or none yet: the API sends null.
    expect(matchesRubricFilter(withRubric(null), s, SCOPE_A)).toBe(false);
    expect(matchesRubricFilter(withRubric(undefined), s, SCOPE_A)).toBe(false);
  });

  it('never matches a rating scored under an EARLIER definition of the metric', () => {
    const s = sel(['communication', [3, 4]]);
    expect(matchesRubricFilter(a({ communication: [4, COMM_BEFORE] }), s, SCOPE_A)).toBe(false);
    expect(rubricRating(a({ communication: [4, COMM_BEFORE] }), 'communication', SCOPE_A)).toBeNull();
    expect(ratedUnderEarlierDefinition(a({ communication: [4, COMM_BEFORE] }), 'communication', SCOPE_A)).toBe(true);
    // A version that changed only a weight (or another metric) keeps the definition, so it still matches.
    expect(matchesRubricFilter(a({ communication: [4, COMM_NOW] }), s, SCOPE_A)).toBe(true);
    expect(ratedUnderEarlierDefinition(a({ communication: [4, COMM_NOW] }), 'communication', SCOPE_A)).toBe(false);
    // Without a level there is nothing to have been rated earlier.
    expect(ratedUnderEarlierDefinition(a({ communication: [null, COMM_BEFORE] }), 'communication', SCOPE_A)).toBe(false);
  });

  it('never reads a rating against another agent, even with the same metric key and definition', () => {
    const s = sel(['communication', [4]]);
    expect(matchesRubricFilter(b({ communication: [4, COMM_NOW] }), s, SCOPE_A)).toBe(false);
    expect(matchesRubricFilter(b({ communication: [4, COMM_NOW] }), s, SCOPE_B)).toBe(true);
    expect(matchesRubricFilter(a({ communication: [4, COMM_NOW] }), s, SCOPE_B)).toBe(false);
    expect(ratedUnderEarlierDefinition(b({ communication: [4, COMM_BEFORE] }), 'communication', SCOPE_A)).toBe(false);
  });

  it('matches nobody when ticks exist but no job (scope) is chosen', () => {
    const s = sel(['communication', [4]]);
    expect(matchesRubricFilter(a({ communication: [4, COMM_NOW] }), s, null)).toBe(false);
    expect(matchesRubricFilter(a({ communication: [4, COMM_NOW] }), s, undefined)).toBe(false);
  });

  it('ignores a malformed entry that slipped through', () => {
    const s = sel(['communication', [3]]);
    const odd = (entry: unknown) => ({ rubric: { role_id: ROLE_A, ratings: { communication: entry as Entry } } });
    expect(matchesRubricFilter(odd(['3', COMM_NOW]), s, SCOPE_A)).toBe(false);
    expect(matchesRubricFilter(odd(3), s, SCOPE_A)).toBe(false);
    expect(matchesRubricFilter(odd([3]), s, SCOPE_A)).toBe(false);
  });

  it('works on retired metrics a candidate still carries, under their newest definition', () => {
    expect(matchesRubricFilter(a({ stability: [2, STAB] }), sel(['stability', [2]]), SCOPE_A)).toBe(true);
    expect(matchesRubricFilter(a({ stability: [2, def(99)] }), sel(['stability', [2]]), SCOPE_A)).toBe(false);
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
      rubric: sel(['communication', [3, 4]], ['technical_depth', [4]]) };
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
    const s = buildCandidateSearch({ ...EMPTY_CANDIDATE_FILTERS, review: 'reviewed', query: 'x', rubric: sel(['ownership', [2]]) }).toString();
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
    let s = toggleRubricLevel([], 'ownership', 2, order);
    s = toggleRubricLevel(s, 'communication', 4, order);
    s = toggleRubricLevel(s, 'communication', 3, order);
    expect(s).toEqual(sel(['communication', [3, 4]], ['ownership', [2]]));
    s = toggleRubricLevel(s, 'ownership', 2, order);
    expect(s).toEqual(sel(['communication', [3, 4]]));
  });

  it('removes a whole metric (its chip)', () => {
    expect(removeRubricMetric(sel(['a_b', [1]], ['c_d', [2]]), 'a_b')).toEqual(sel(['c_d', [2]]));
  });

  it('drops keys the chosen job does not offer', () => {
    const s = sel(['communication', [3]], ['night_shift_fit', [4]]);
    expect(pruneRubricSelection(s, [{ key: 'communication' }])).toEqual(sel(['communication', [3]]));
    expect(pruneRubricSelection(s, [])).toEqual([]);
  });
});

describe('counts, the earlier-definition line and the offered metrics', () => {
  const rows = [
    a({ communication: [4, COMM_NOW], stability: [2, STAB] }),
    a({ communication: [3, COMM_NOW], stability: [null, STAB] }),
    a({ communication: [null, COMM_NOW] }),
    a({ communication: [4, COMM_BEFORE], technical_depth: [4, DEPTH] }),
    a({ communication: [2, COMM_BEFORE] }),
    b({ communication: [4, COMM_NOW] }),
    withRubric(null),
    withRubric(undefined),
  ];

  it('counts per rating, only on the agent\'s own rubric and the current definition', () => {
    const counts = rubricLevelCounts(rows, ['communication', 'stability', 'technical_depth'], SCOPE_A);
    expect(counts.get('communication')).toEqual([0, 0, 1, 1]);
    expect(counts.get('stability')).toEqual([0, 1, 0, 0]);
    expect(counts.get('technical_depth')).toEqual([0, 0, 0, 1]);
    expect(rubricScoredCount(rows, ROLE_A)).toBe(5);
    expect(rubricScoredCount(rows, ROLE_B)).toBe(1);
  });

  it('counts candidates with at least one rating under an earlier definition, once each', () => {
    expect(earlierDefinitionCount(rows, ['communication', 'stability', 'technical_depth'], SCOPE_A)).toBe(2);
    // Only shown metrics count.
    expect(earlierDefinitionCount(rows, ['stability'], SCOPE_A)).toBe(0);
    // Another agent's candidates never count.
    expect(earlierDefinitionCount(rows, ['communication'], SCOPE_B)).toBe(0);
  });

  const metrics: RubricMetric[] = [
    { key: 'communication', name: 'Communication', weight_pct: 60, retired: false, def: COMM_NOW },
    { key: 'stability', name: 'Stability', weight_pct: 50, retired: true, def: STAB },
    { key: 'night_shift_fit', name: 'Night-shift fit', weight_pct: 20, retired: true, def: def(5) },
  ];

  it('offers active metrics, and a retired one only when a candidate has a COUNTED rating for it', () => {
    expect(offeredRubricMetrics(metrics, rows, ROLE_A).map((m) => m.key)).toEqual(['communication', 'stability']);
    expect(offeredRubricMetrics(metrics, [], ROLE_A).map((m) => m.key)).toEqual(['communication']);
    // A rating under an older stability definition, or with no level, does not bring it back.
    expect(offeredRubricMetrics(metrics, [a({ stability: [3, def(98)] }), a({ stability: [null, STAB] })], ROLE_A).map((m) => m.key))
      .toEqual(['communication']);
    // Agent B's candidates do not make agent A's retired metric appear.
    expect(offeredRubricMetrics(metrics, [b({ stability: [3, STAB] })], ROLE_A).map((m) => m.key)).toEqual(['communication']);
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
  it('knows when the rows carry the field (an empty list has nothing against it)', () => {
    expect(rowsCarryRubric([{ rubric: null }, { rubric: { role_id: ROLE_A, ratings: {} } }])).toBe(true);
    expect(rowsCarryRubric([{ rubric: null }, {}])).toBe(false);
    expect(rowsCarryRubric([])).toBe(true);
  });
});

describe('with the other filters', () => {
  const candidate = (over: Partial<Candidate>): Candidate => ({
    id: 'c', name: 'Fixture Person', email: null, phone_e164: null, phone_valid: false, skills: [], experience_years: null,
    status: 'screened', role_id: ROLE_A, created_at: '2026-12-01T00:00:00Z', latest_recommendation: 'advance', latest_score: 80,
    ...over,
  } as Candidate);
  const filters = { ...EMPTY_CANDIDATE_FILTERS, recommendations: ['advance'], rubric: sel(['communication', [4]]) };
  const rated = (level: RubricLevel, d = COMM_NOW): CandidateRubric => ({ role_id: ROLE_A, ratings: { communication: [level, d] } });

  it('is AND-ed with the recommendation, and reads the scope it is given', () => {
    const ctx = { rubricScope: SCOPE_A };
    expect(matchesCandidateFilters(candidate({ rubric: rated(4) }), filters, ctx)).toBe(true);
    expect(matchesCandidateFilters(candidate({ latest_recommendation: 'hold', rubric: rated(4) }), filters, ctx)).toBe(false);
    expect(matchesCandidateFilters(candidate({ rubric: rated(3) }), filters, ctx)).toBe(false);
    expect(matchesCandidateFilters(candidate({ rubric: rated(4, COMM_BEFORE) }), filters, ctx)).toBe(false);
    // No context (no job): ticks match nobody.
    expect(matchesCandidateFilters(candidate({ rubric: rated(4) }), filters)).toBe(false);
  });

  it('counts each ticked metric once in the bubble and as an active filter', () => {
    expect(panelFilterCount(filters)).toBe(2);
    expect(panelFilterCount({ ...filters, rubric: [...filters.rubric, { key: 'ownership', levels: [1, 2] as RubricLevel[] }] })).toBe(3);
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, rubric: sel(['ownership', [1]]) })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, rubric: [] })).toBe(false);
  });
});
