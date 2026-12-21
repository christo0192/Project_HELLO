import { describe, it, expect } from 'vitest';
import type { Candidate } from '../../../types';
import {
  parseCandidateFilters,
  buildCandidateSearch,
  candidatesHref,
  matchesCandidateStatus,
  matchesCandidateFilters,
  hasActiveFilters,
  candidateFunnel,
  candidateNextAction,
  recommendationLabel,
  normalizeStatus,
  normalizeCandidateQuery,
  CANDIDATE_QUERY_MAX,
  EMPTY_CANDIDATE_FILTERS,
  DEFAULT_CANDIDATE_VIEW,
  applyCandidateListView,
  candidateAddedAt,
  FIRST_SORT_DIR,
  formatWaiting,
  isInFlightShell,
  orderCandidates,
  parseCandidateListView,
  CANDIDATE_STATUS_ORDER,
  STATUS_STAGE_GROUPS,
  offeredStatuses,
  panelFilterCount,
  statusStageGroup,
  TA_ORDER,
  rowsCarryTaDecision,
  taDecisionCounts,
  taDecisionLabel,
  taDecisionTotals,
} from '../candidateFilters';

function cand(partial: Partial<Candidate>): Candidate {
  return {
    id: 'c',
    name: 'Test',
    email: null,
    phone_e164: null,
    phone_valid: false,
    skills: [],
    experience_years: null,
    status: 'new',
    role_id: null,
    created_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

const f = (partial: Partial<typeof EMPTY_CANDIDATE_FILTERS>) => ({
  ...EMPTY_CANDIDATE_FILTERS,
  ...partial,
});

describe('parseCandidateFilters', () => {
  it('parses status, recommendation, assessed and role, dropping unknowns', () => {
    const parsed = parseCandidateFilters(
      new URLSearchParams('status=new,screening,bogus&recommendation=advance,zzz&assessed=1&role=r1'),
    );
    expect(parsed).toEqual({
      statuses: ['new', 'screening'],
      recommendations: ['advance'],
      resumeReview: [],
      intakeType: [],
      arriving: false,
      assessed: true,
      roleId: 'r1',
      jobState: null,
      jobId: null,
      query: '',
    });
  });

  it('returns empty filters for an empty query', () => {
    expect(parseCandidateFilters(new URLSearchParams(''))).toEqual(EMPTY_CANDIDATE_FILTERS);
  });

  it('canonicalizes status + recommendation order regardless of URL order', () => {
    const parsed = parseCandidateFilters(
      new URLSearchParams('status=screened,new&recommendation=reject,advance'),
    );
    expect(parsed.statuses).toEqual(['new', 'screened']);
    expect(parsed.recommendations).toEqual(['advance', 'reject']);
  });
});

describe('buildCandidateSearch / candidatesHref', () => {
  it('round-trips through parse in canonical order', () => {
    const href = candidatesHref({
      statuses: ['screening', 'new'],
      recommendations: ['reject', 'advance'],
      assessed: true,
      roleId: 'r9',
      query: '',
    });
    const back = parseCandidateFilters(new URLSearchParams(href.split('?')[1]));
    expect(back).toEqual({
      statuses: ['new', 'screening'],
      recommendations: ['advance', 'reject'],
      resumeReview: [],
      intakeType: [],
      arriving: false,
      assessed: true,
      roleId: 'r9',
      jobState: null,
      jobId: null,
      query: '',
    });
  });

  it('no longer reads the Ashby job state (the Active / Paused box is gone, 2026-12-16)', () => {
    // A caller that still sets it writes it (the API accepts it for old tabs); the page never reads it back.
    const href = candidatesHref({ roleId: 'r1', jobState: 'active', query: 'sam' });
    expect(href).toBe('/candidates?role=r1&ashby=active&q=sam');
    expect(parseCandidateFilters(new URLSearchParams('ashby=paused')).jobState).toBeNull();
    expect(parseCandidateFilters(new URLSearchParams('ashby=drift')).jobState).toBeNull();
    expect(buildCandidateSearch(f({ jobState: null })).has('ashby')).toBe(false);
  });

  it('round-trips the Ashby job (job=<mapping id>) after ashby and before q; only a canonical lower-case uuid', () => {
    const job = 'aaaaaaaa-0000-4000-8000-000000000001';
    const href = candidatesHref({ roleId: 'r1', jobState: 'paused', jobId: job, query: 'sam' });
    expect(href).toBe(`/candidates?role=r1&ashby=paused&job=${job}&q=sam`);
    expect(parseCandidateFilters(new URLSearchParams(href.split('?')[1])).jobId).toBe(job);
    for (const bad of [job.toUpperCase(), `{${job}}`, `${job} `, 'job-1', '', '1']) {
      expect(parseCandidateFilters(new URLSearchParams({ job: bad })).jobId).toBeNull();
    }
    expect(buildCandidateSearch(f({ jobId: null })).has('job')).toBe(false);
    // An href without a job is byte-identical to before the param existed.
    expect(candidatesHref({ roleId: 'r1', jobState: 'active', query: 'sam' })).toBe('/candidates?role=r1&ashby=active&q=sam');
  });

  it('a job alone is an active filter', () => {
    expect(hasActiveFilters(f({ jobId: 'aaaaaaaa-0000-4000-8000-000000000001' }))).toBe(true);
  });

  it('produces a bare path with no filters', () => {
    expect(candidatesHref()).toBe('/candidates');
    expect(buildCandidateSearch(EMPTY_CANDIDATE_FILTERS).toString()).toBe('');
  });

  it('builds a single-recommendation drill-down href', () => {
    expect(candidatesHref({ recommendations: ['advance'] })).toBe(
      '/candidates?recommendation=advance',
    );
    expect(candidatesHref({ assessed: true })).toBe('/candidates?assessed=1');
  });
});

/**
 * The `q` (free-text search) dimension. Normalized on the way in AND on the
 * way out, emitted last so every pre-existing href is byte-identical, and
 * never consulted by `matchesCandidateFilters` (search is its own predicate).
 */
describe('search query dimension (q)', () => {
  it('parses q trimmed with inner whitespace collapsed', () => {
    expect(parseCandidateFilters(new URLSearchParams('q=%20%20jane%20%20%20doe%20')).query).toBe(
      'jane doe',
    );
  });

  it('treats a missing or whitespace-only q as no search', () => {
    expect(parseCandidateFilters(new URLSearchParams('')).query).toBe('');
    expect(parseCandidateFilters(new URLSearchParams('q=%20%20%20')).query).toBe('');
    expect(normalizeCandidateQuery(null)).toBe('');
    expect(normalizeCandidateQuery(undefined)).toBe('');
  });

  it(`caps q at ${CANDIDATE_QUERY_MAX} code points without splitting a surrogate pair`, () => {
    const long = 'a'.repeat(250);
    expect(parseCandidateFilters(new URLSearchParams({ q: long })).query).toHaveLength(
      CANDIDATE_QUERY_MAX,
    );
    // 99 ASCII + an astral emoji (2 UTF-16 units) + more: the emoji is the
    // 100th code point and must survive whole.
    const astral = `${'b'.repeat(99)}😀zzz`;
    const capped = normalizeCandidateQuery(astral);
    expect(Array.from(capped)).toHaveLength(CANDIDATE_QUERY_MAX);
    expect(capped.endsWith('😀')).toBe(true);
  });

  it('emits q only when non-empty, and LAST', () => {
    expect(buildCandidateSearch(f({ query: '' })).has('q')).toBe(false);
    expect(buildCandidateSearch(f({ query: '   ' })).has('q')).toBe(false);
    const params = buildCandidateSearch(
      f({ statuses: ['screened'], roleId: 'r1', assessed: true, query: 'sam' }),
    );
    expect([...params.keys()]).toEqual(['status', 'assessed', 'role', 'q']);
    expect(params.toString()).toBe('status=screened&assessed=1&role=r1&q=sam');
  });

  it('normalizes q on the way OUT as well (no stray whitespace in the URL)', () => {
    expect(candidatesHref({ query: '  jane   doe ' })).toBe('/candidates?q=jane+doe');
  });

  it('round-trips characters that are meaningful in a URL or an address', () => {
    for (const query of ['jane+doe@example.com', 'a&b', '#1 pick', 'José Ñúñez', '100%']) {
      const href = candidatesHref({ statuses: ['new'], query });
      const back = parseCandidateFilters(new URLSearchParams(href.split('?')[1]));
      expect(back.query).toBe(query);
      expect(back.statuses).toEqual(['new']);
    }
  });

  it('leaves every pre-existing href byte-identical when there is no search', () => {
    expect(candidatesHref({ statuses: ['screened'] })).toBe('/candidates?status=screened');
    expect(candidatesHref({ recommendations: ['advance'], roleId: 'r1' })).toBe(
      '/candidates?recommendation=advance&role=r1',
    );
  });

  it('is ignored by matchesCandidateFilters (search is its own predicate)', () => {
    expect(matchesCandidateFilters(cand({ name: 'Jane' }), f({ query: 'nobody' }))).toBe(true);
  });
});

describe('matchesCandidateStatus / matchesCandidateFilters', () => {
  it('matches all when no filters', () => {
    expect(matchesCandidateFilters(cand({ status: 'advanced' }), EMPTY_CANDIDATE_FILTERS)).toBe(true);
    expect(matchesCandidateStatus(cand({ status: 'advanced' }), EMPTY_CANDIDATE_FILTERS)).toBe(true);
  });

  it('filters by status (missing = new)', () => {
    const filters = f({ statuses: ['new'] });
    expect(matchesCandidateFilters(cand({ status: undefined as never }), filters)).toBe(true);
    expect(matchesCandidateFilters(cand({ status: 'screening' }), filters)).toBe(false);
  });

  it('filters by recommendation using latest_recommendation', () => {
    const filters = f({ recommendations: ['advance'] });
    expect(matchesCandidateFilters(cand({ latest_recommendation: 'advance' }), filters)).toBe(true);
    expect(matchesCandidateFilters(cand({ latest_recommendation: 'reject' }), filters)).toBe(false);
    expect(matchesCandidateFilters(cand({ latest_recommendation: null }), filters)).toBe(false);
  });

  it('filters the assessed cohort by latest_score presence', () => {
    const filters = f({ assessed: true });
    expect(matchesCandidateFilters(cand({ latest_score: 72 }), filters)).toBe(true);
    expect(matchesCandidateFilters(cand({ latest_score: null }), filters)).toBe(false);
    expect(matchesCandidateFilters(cand({}), filters)).toBe(false);
  });
});

describe('hasActiveFilters / normalizeStatus / recommendationLabel', () => {
  it('detects active filters across every dimension', () => {
    expect(hasActiveFilters(EMPTY_CANDIDATE_FILTERS)).toBe(false);
    expect(hasActiveFilters(f({ statuses: ['new'] }))).toBe(true);
    expect(hasActiveFilters(f({ recommendations: ['hold'] }))).toBe(true);
    expect(hasActiveFilters(f({ assessed: true }))).toBe(true);
    expect(hasActiveFilters(f({ roleId: 'r' }))).toBe(true);
    expect(hasActiveFilters(f({ jobState: 'paused' }))).toBe(true);
    expect(hasActiveFilters(f({ query: 'x' }))).toBe(true);
  });

  it('normalizes blank status to new and labels recommendations', () => {
    expect(normalizeStatus('   ')).toBe('new');
    expect(recommendationLabel('advance')).toBe('Select');
    expect(recommendationLabel('hold')).toBe('Borderline');
    expect(recommendationLabel('reject')).toBe('Reject');
    expect(recommendationLabel(null)).toBe('Unassessed');
  });
});

describe('candidateFunnel / candidateNextAction', () => {
  it('counts by status in canonical order', () => {
    const funnel = candidateFunnel([
      cand({ status: 'screened' }),
      cand({ status: 'new' }),
      cand({ status: 'new' }),
      cand({ status: 'advanced' }),
    ]);
    expect(funnel).toEqual([
      { status: 'new', label: 'New', value: 2 },
      { status: 'screened', label: 'Screened', value: 1 },
      { status: 'advanced', label: 'Advanced', value: 1 },
    ]);
  });

  it('maps statuses to an actionable next step', () => {
    expect(candidateNextAction('new')).toEqual({ label: 'Start screening', emphasis: true });
    expect(candidateNextAction('screened')).toEqual({ label: 'Review', emphasis: true });
    expect(candidateNextAction('anything-else').label).toBe('Open profile');
  });
});

/**
 * The resume-review facet is ADDITIVE. These tests are the guard on that
 * claim: it round-trips through the URL, narrows the visible rows, combines
 * with every other dimension, and does not touch the status vocabulary, its
 * canonical order or its counts.
 */
describe('resume-review facet', () => {
  it('parses the resume param, dropping unknown and quiet values', () => {
    const parsed = parseCandidateFilters(
      new URLSearchParams('resume=needs_review,ready,bogus,processing'),
    );
    // `ready` is deliberately not a facet — it is the quiet majority.
    expect(parsed.resumeReview).toEqual(['processing', 'needs_review']);
  });

  it('round-trips in canonical order alongside every other dimension', () => {
    const href = candidatesHref({
      statuses: ['queued'],
      recommendations: ['advance'],
      resumeReview: ['cancelled', 'processing'],
      assessed: true,
      roleId: 'r9',
      query: '',
    });
    expect(href).toContain('resume=processing%2Ccancelled');
    const back = parseCandidateFilters(new URLSearchParams(href.split('?')[1]));
    expect(back).toEqual({
      statuses: ['queued'],
      recommendations: ['advance'],
      resumeReview: ['processing', 'cancelled'],
      intakeType: [],
      arriving: false,
      assessed: true,
      roleId: 'r9',
      jobState: null,
      jobId: null,
      query: '',
    });
  });

  it('emits no resume param when unselected', () => {
    expect(buildCandidateSearch(f({ statuses: ['queued'] })).has('resume')).toBe(false);
  });

  it('narrows to the selected states and treats null as excluded', () => {
    const filters = f({ resumeReview: ['needs_review'] });
    expect(matchesCandidateFilters(cand({ resume_review: 'needs_review' }), filters)).toBe(true);
    expect(matchesCandidateFilters(cand({ resume_review: 'processing' }), filters)).toBe(false);
    expect(matchesCandidateFilters(cand({ resume_review: null }), filters)).toBe(false);
    expect(matchesCandidateFilters(cand({}), filters)).toBe(false);
  });

  it('combines with status and recommendation rather than replacing them', () => {
    const filters = f({
      statuses: ['queued'],
      recommendations: ['advance'],
      resumeReview: ['needs_review'],
    });
    const match = cand({
      status: 'queued',
      latest_recommendation: 'advance',
      resume_review: 'needs_review',
    });
    expect(matchesCandidateFilters(match, filters)).toBe(true);
    // Each dimension can independently veto.
    expect(matchesCandidateFilters({ ...match, status: 'new' }, filters)).toBe(false);
    expect(matchesCandidateFilters({ ...match, latest_recommendation: 'hold' }, filters)).toBe(false);
    expect(matchesCandidateFilters({ ...match, resume_review: 'processing' }, filters)).toBe(false);
  });

  /**
   * Type-level contract check: `Candidate` must accept the row the API
   * actually returns for a PII-minimal shell. If `name` were typed
   * non-nullable again, this literal would stop compiling.
   */
  it('accepts a truthfully nullable shell row', () => {
    const shell: Candidate = cand({
      name: null,
      email: null,
      phone_e164: null,
      status: 'queued',
      resume_review: 'needs_review',
    });
    expect(shell.name).toBeNull();
    expect(shell.email).toBeNull();
    expect(matchesCandidateFilters(shell, f({ statuses: ['queued'] }))).toBe(true);
  });

  it('counts as an active filter and clears with the rest', () => {
    expect(hasActiveFilters(f({ resumeReview: ['cancelled'] }))).toBe(true);
    expect(hasActiveFilters(EMPTY_CANDIDATE_FILTERS)).toBe(false);
  });

  it('leaves the status vocabulary, order and counts untouched', () => {
    const rows = [
      cand({ id: 'a', status: 'queued', resume_review: 'needs_review' }),
      cand({ id: 'b', status: 'queued', resume_review: 'ready' }),
      cand({ id: 'c', status: 'new', resume_review: null }),
    ];
    // The status funnel is derived from status alone — resume review is
    // nowhere in its vocabulary or its counts.
    expect(candidateFunnel(rows)).toEqual([
      { status: 'new', label: 'New', value: 1 },
      { status: 'queued', label: 'In process', value: 2 },
    ]);
    // A queued shell stays queued, and its next action is unchanged.
    expect(normalizeStatus(rows[0].status)).toBe('queued');
    expect(candidateNextAction(rows[0].status)).toEqual({
      label: 'In process, waiting for the phone screen',
      emphasis: false,
    });
  });
});

/**
 * M017 (Addendum A): the intake facet mirrors the resume-review one exactly —
 * parse, serialize, predicate, active check — and a row with no intake type
 * (an older API, or a candidate with neither a link nor an upload) never
 * matches an active intake filter.
 */
describe('intake facet', () => {
  it('parses the intake param in canonical order, dropping unknowns', () => {
    const parsed = parseCandidateFilters(
      new URLSearchParams('intake=phone_parsing,bogus,resume_parsing,PHONE_PARSING'),
    );
    expect(parsed.intakeType).toEqual(['resume_parsing', 'phone_parsing']);
    expect(parseCandidateFilters(new URLSearchParams('intake=bogus')).intakeType).toEqual([]);
    expect(parseCandidateFilters(new URLSearchParams('intake=')).intakeType).toEqual([]);
  });

  it('round-trips alongside every other dimension, right after resume and before q', () => {
    const href = candidatesHref({
      statuses: ['queued'],
      resumeReview: ['processing'],
      intakeType: ['phone_parsing', 'resume_parsing'],
      roleId: 'r9',
      query: 'sam',
    });
    expect(href).toBe(
      '/candidates?status=queued&resume=processing&intake=resume_parsing%2Cphone_parsing&role=r9&q=sam',
    );
    const back = parseCandidateFilters(new URLSearchParams(href.split('?')[1]));
    expect(back).toEqual({
      ...EMPTY_CANDIDATE_FILTERS,
      statuses: ['queued'],
      resumeReview: ['processing'],
      intakeType: ['resume_parsing', 'phone_parsing'],
      roleId: 'r9',
      query: 'sam',
    });
  });

  it('emits no intake param when unselected, so every existing href is unchanged', () => {
    expect(buildCandidateSearch(f({ statuses: ['queued'] })).has('intake')).toBe(false);
    expect(candidatesHref({ resumeReview: ['cancelled'] })).toBe('/candidates?resume=cancelled');
    expect(candidatesHref({ intakeType: ['phone_parsing'] })).toBe('/candidates?intake=phone_parsing');
  });

  it('narrows to the selected types and excludes a row with no intake type', () => {
    const filters = f({ intakeType: ['phone_parsing'] });
    expect(matchesCandidateFilters(cand({ intake_type: 'phone_parsing' }), filters)).toBe(true);
    expect(matchesCandidateFilters(cand({ intake_type: 'resume_parsing' }), filters)).toBe(false);
    expect(matchesCandidateFilters(cand({ intake_type: null }), filters)).toBe(false);
    expect(matchesCandidateFilters(cand({}), filters)).toBe(false);
    // Both selected is "has an intake type at all", never "every row".
    const both = f({ intakeType: ['resume_parsing', 'phone_parsing'] });
    expect(matchesCandidateFilters(cand({ intake_type: 'resume_parsing' }), both)).toBe(true);
    expect(matchesCandidateFilters(cand({}), both)).toBe(false);
    // Unselected, the field is ignored entirely.
    expect(matchesCandidateFilters(cand({}), EMPTY_CANDIDATE_FILTERS)).toBe(true);
  });

  it('combines with status and resume review rather than replacing them', () => {
    const filters = f({ statuses: ['queued'], intakeType: ['resume_parsing'], resumeReview: ['processing'] });
    const match = cand({ status: 'queued', intake_type: 'resume_parsing', resume_review: 'processing' });
    expect(matchesCandidateFilters(match, filters)).toBe(true);
    expect(matchesCandidateFilters({ ...match, status: 'new' }, filters)).toBe(false);
    expect(matchesCandidateFilters({ ...match, intake_type: 'phone_parsing' }, filters)).toBe(false);
    expect(matchesCandidateFilters({ ...match, resume_review: 'cancelled' }, filters)).toBe(false);
  });

  it('counts as an active filter and clears with the rest', () => {
    expect(hasActiveFilters(f({ intakeType: ['phone_parsing'] }))).toBe(true);
    expect(EMPTY_CANDIDATE_FILTERS.intakeType).toEqual([]);
    expect(hasActiveFilters(EMPTY_CANDIDATE_FILTERS)).toBe(false);
  });

  it('leaves the status funnel untouched', () => {
    expect(
      candidateFunnel([
        cand({ status: 'queued', intake_type: 'phone_parsing' }),
        cand({ status: 'queued', intake_type: 'resume_parsing' }),
        cand({ status: 'new' }),
      ]),
    ).toEqual([
      { status: 'new', label: 'New', value: 1 },
      { status: 'queued', label: 'In process', value: 2 },
    ]);
  });
});

/**
 * Feature: dial status. The status dimension is keyed by the DISPLAY status
 * (`candidateStatusKey`), so a phone cycle's terminal outcome is its own
 * filterable, countable bucket and stops hiding inside "In process".
 */
describe('phone-outcome display keys', () => {
  it('parses and round-trips the new keys in canonical order', () => {
    const parsed = parseCandidateFilters(
      new URLSearchParams('status=wrong_number,abandoned_no_answer,queued,bogus'),
    );
    expect(parsed.statuses).toEqual(['queued', 'abandoned_no_answer', 'wrong_number']);
    expect(candidatesHref({ statuses: ['abandoned_no_answer'] })).toBe(
      '/candidates?status=abandoned_no_answer',
    );
    const back = parseCandidateFilters(new URLSearchParams('status=abandoned_no_answer'));
    expect(back.statuses).toEqual(['abandoned_no_answer']);
  });

  it('queued excludes an abandoned row and abandoned_no_answer matches it', () => {
    const abandoned = cand({ status: 'queued', dial_count: 5, phone_state: 'abandoned_no_answer' });
    const dialled = cand({ status: 'queued', dial_count: 3, phone_state: 'awaiting_retry' });
    expect(matchesCandidateStatus(abandoned, f({ statuses: ['queued'] }))).toBe(false);
    expect(matchesCandidateStatus(abandoned, f({ statuses: ['abandoned_no_answer'] }))).toBe(true);
    expect(matchesCandidateStatus(dialled, f({ statuses: ['queued'] }))).toBe(true);
    expect(matchesCandidateStatus(dialled, f({ statuses: ['abandoned_no_answer'] }))).toBe(false);
  });

  it('a decided status is never re-bucketed by a later phone cycle', () => {
    const screened = cand({ status: 'screened', phone_state: 'failed', dial_count: 2 });
    expect(matchesCandidateStatus(screened, f({ statuses: ['screened'] }))).toBe(true);
    expect(matchesCandidateStatus(screened, f({ statuses: ['phone_failed'] }))).toBe(false);
  });

  it('the funnel counts by display key, phone outcomes after the stored statuses', () => {
    expect(
      candidateFunnel([
        cand({ status: 'queued', phone_state: 'abandoned_no_answer', dial_count: 5 }),
        cand({ status: 'queued', dial_count: 3 }),
        cand({ status: 'queued', phone_state: 'failed' }),
        cand({ status: 'screened', phone_state: 'failed' }),
      ]),
    ).toEqual([
      { status: 'queued', label: 'In process', value: 1 },
      { status: 'screened', label: 'Screened', value: 1 },
      { status: 'abandoned_no_answer', label: 'No response', value: 1 },
      { status: 'phone_failed', label: 'Phone screen failed', value: 1 },
    ]);
  });

  it('gives each phone outcome a plain, un-emphasised next action', () => {
    expect(candidateNextAction('abandoned_no_answer')).toEqual({
      label: 'No answer after every attempt',
      emphasis: false,
    });
    for (const key of ['phone_failed', 'wrong_number', 'opted_out', 'phone_cancelled']) {
      const next = candidateNextAction(key);
      expect(next.emphasis, key).toBe(false);
      expect(next.label, key).not.toBe('Open profile');
    }
  });
});

describe('screening_abandoned display key (M013 S02, 0125)', () => {
  const abandoned = cand({ status: 'screening', dial_count: 2, phone_state: 'failed', phone_state_reason: 'screening_abandoned' });

  it('is a filter key with its own deep link, and Screening no longer includes it', () => {
    const parsed = parseCandidateFilters(new URLSearchParams('status=screening_abandoned'));
    expect(parsed.statuses).toEqual(['screening_abandoned']);
    expect(candidatesHref({ statuses: ['screening_abandoned'] })).toBe('/candidates?status=screening_abandoned');
    expect(matchesCandidateStatus(abandoned, f({ statuses: ['screening_abandoned'] }))).toBe(true);
    expect(matchesCandidateStatus(abandoned, f({ statuses: ['screening'] }))).toBe(false);
    expect(matchesCandidateStatus(abandoned, f({ statuses: ['phone_failed'] }))).toBe(false);
  });

  it('sits in the funnel after phone_failed, with a plain next action', () => {
    expect(
      candidateFunnel([
        abandoned,
        cand({ status: 'queued', phone_state: 'failed', phone_state_reason: 'assessment_aborted' }),
        cand({ status: 'queued', phone_state: 'wrong_number' }),
      ]),
    ).toEqual([
      { status: 'phone_failed', label: 'Phone screen failed', value: 1 },
      { status: 'screening_abandoned', label: 'Abandoned: dropped before screening', value: 1 },
      { status: 'wrong_number', label: 'Wrong number', value: 1 },
    ]);
    expect(candidateNextAction('screening_abandoned')).toEqual({ label: 'Dropped before screening', emphasis: false });
  });
});

describe('abandoned_hung_up display key (0195)', () => {
  const hungUp = cand({ status: 'queued', dial_count: 3, phone_state: 'abandoned_no_answer', phone_state_reason: 'pre_consent_hangup_limit' });
  const noAnswer = cand({ status: 'queued', dial_count: 3, phone_state: 'abandoned_no_answer', phone_state_reason: 'no_answer_budget_exhausted' });

  it('is a filter key with its own deep link, apart from No response', () => {
    const parsed = parseCandidateFilters(new URLSearchParams('status=abandoned_hung_up'));
    expect(parsed.statuses).toEqual(['abandoned_hung_up']);
    expect(candidatesHref({ statuses: ['abandoned_hung_up'] })).toBe('/candidates?status=abandoned_hung_up');
    expect(matchesCandidateStatus(hungUp, f({ statuses: ['abandoned_hung_up'] }))).toBe(true);
    expect(matchesCandidateStatus(hungUp, f({ statuses: ['abandoned_no_answer'] }))).toBe(false);
    expect(matchesCandidateStatus(noAnswer, f({ statuses: ['abandoned_hung_up'] }))).toBe(false);
  });

  it('sits in the funnel right after abandoned_no_answer, with the agreed next-action words', () => {
    expect(CANDIDATE_STATUS_ORDER.indexOf('abandoned_hung_up')).toBe(CANDIDATE_STATUS_ORDER.indexOf('abandoned_no_answer') + 1);
    expect(candidateFunnel([hungUp, noAnswer])).toEqual([
      { status: 'abandoned_no_answer', label: 'No response', value: 1 },
      { status: 'abandoned_hung_up', label: 'Abandoned: hung up', value: 1 },
    ]);
    expect(candidateNextAction('abandoned_hung_up')).toEqual({ label: 'Hung up before consent, 3 times in a row', emphasis: false });
  });

  it('is offered in the panel only when a candidate has it or a link selected it', () => {
    expect(offeredStatuses(new Map(), [])).not.toContain('abandoned_hung_up');
    expect(offeredStatuses(new Map([['abandoned_hung_up', 1]]), [])).toContain('abandoned_hung_up');
    expect(offeredStatuses(new Map(), ['abandoned_hung_up'])).toContain('abandoned_hung_up');
    expect(statusStageGroup('abandoned_hung_up')).toBe('needs_a_look');
  });
});

describe('the list view in the URL', () => {
  const view = (qs: string) => parseCandidateListView(new URLSearchParams(qs));

  it('prints nothing for the defaults, so an existing href is unchanged', () => {
    const filters = new URLSearchParams('status=screened');
    expect(applyCandidateListView(filters, DEFAULT_CANDIDATE_VIEW).toString()).toBe('status=screened');
  });

  it('reads back what it wrote', () => {
    const written = applyCandidateListView(new URLSearchParams(), { page: 3, size: 25, sort: 'score', dir: 'asc' });
    expect(view(written.toString())).toEqual({ page: 3, size: 25, sort: 'score', dir: 'asc' });
  });

  // `sort=waiting` is the Date column's old name: an old link opens unsorted, like any unknown sort.
  it.each(['page=0', 'page=-1', 'page=1.5', 'page=x', 'size=7', 'sort=name', 'dir=asc', 'sort=waiting', 'sort=waiting&dir=asc'])('drops %s', (qs) => {
    expect(view(qs)).toEqual(DEFAULT_CANDIDATE_VIEW);
  });

  it('reads and writes the Date sort in both directions; no direction is descending', () => {
    expect(view('sort=date')).toEqual({ ...DEFAULT_CANDIDATE_VIEW, sort: 'date', dir: 'desc' });
    expect(view('sort=date&dir=asc')).toEqual({ ...DEFAULT_CANDIDATE_VIEW, sort: 'date', dir: 'asc' });
    const written = applyCandidateListView(new URLSearchParams('status=new'), { ...DEFAULT_CANDIDATE_VIEW, sort: 'date', dir: 'asc' });
    expect(written.toString()).toBe('status=new&sort=date&dir=asc');
  });

  it('starts Recommendation highest first and Date oldest first', () => {
    expect(FIRST_SORT_DIR).toEqual({ score: 'desc', date: 'asc' });
  });
});

describe('orderCandidates', () => {
  const row = (id: string, over: Partial<Candidate> = {}) =>
    ({ id, name: id, status: 'screened', created_at: '2026-10-01T00:00:00.000Z', ...over }) as Candidate;
  const ids = (rows: Candidate[]) => rows.map((r) => r.id);

  it('leaves the API order alone, with shells being read after the named', () => {
    const shell = row('shell', { name: null, resume_review: 'processing' });
    expect(ids(orderCandidates([shell, row('a'), row('b')], DEFAULT_CANDIDATE_VIEW))).toEqual(['a', 'b', 'shell']);
  });

  it('keeps a shell that has stopped being read where the API put it', () => {
    const stuck = row('stuck', { name: null, resume_review: 'needs_review' });
    expect(ids(orderCandidates([stuck, row('a')], DEFAULT_CANDIDATE_VIEW))).toEqual(['stuck', 'a']);
  });

  it('puts a row with nothing to sort by last, in either direction', () => {
    const rows = [row('none'), row('low', { latest_score: 10 }), row('high', { latest_score: 90 })];
    expect(ids(orderCandidates(rows, { sort: 'score', dir: 'desc' }))).toEqual(['high', 'low', 'none']);
    expect(ids(orderCandidates(rows, { sort: 'score', dir: 'asc' }))).toEqual(['low', 'high', 'none']);
  });

  it('sorts every candidate by the date added, settled or not: ascending oldest first, descending newest first', () => {
    const rows = [
      row('mid', { status: 'rejected', created_at: '2026-10-01T12:00:00.000Z' }),
      row('old', { status: 'advanced', created_at: '2026-09-01T12:00:00.000Z' }),
      row('new', { status: 'new', created_at: '2026-11-01T12:00:00.000Z' }),
    ];
    expect(ids(orderCandidates(rows, { sort: 'date', dir: 'asc' }))).toEqual(['old', 'mid', 'new']);
    expect(ids(orderCandidates(rows, { sort: 'date', dir: 'desc' }))).toEqual(['new', 'mid', 'old']);
  });

  it('puts a row whose date cannot be read last, in either direction', () => {
    const rows = [
      row('bad', { created_at: 'not a date' }),
      row('old', { created_at: '2026-09-01T12:00:00.000Z' }),
      row('new', { created_at: '2026-11-01T12:00:00.000Z' }),
    ];
    expect(ids(orderCandidates(rows, { sort: 'date', dir: 'asc' }))).toEqual(['old', 'new', 'bad']);
    expect(ids(orderCandidates(rows, { sort: 'date', dir: 'desc' }))).toEqual(['new', 'old', 'bad']);
  });

  it('keeps the API order (newest first, then id) among rows added at the same instant', () => {
    const at = '2026-10-01T12:00:00.000Z';
    const rows = [row('a', { created_at: at }), row('b', { created_at: at }), row('c', { created_at: '2026-09-01T12:00:00.000Z' })];
    expect(ids(orderCandidates(rows, { sort: 'date', dir: 'asc' }))).toEqual(['c', 'a', 'b']);
    expect(ids(orderCandidates(rows, { sort: 'date', dir: 'desc' }))).toEqual(['a', 'b', 'c']);
  });
});

describe('candidateAddedAt', () => {
  it('is created_at for every status, and null only when it is not a time', () => {
    for (const status of ['new', 'queued', 'screening', 'screened', 'advanced', 'rejected', 'consent_declined']) {
      expect(candidateAddedAt(cand({ status, created_at: '2026-11-20T10:00:00.000Z' }))).toBe('2026-11-20T10:00:00.000Z');
    }
    expect(candidateAddedAt(cand({ created_at: 'not a date' }))).toBeNull();
  });
});

describe('shells still being read', () => {
  const named = cand({ name: 'Asha' });
  const resumeShell = cand({ name: null, resume_review: 'processing' });
  // The API forces a phone intake's resume review to null, so it can never be
  // reached through `resume_review`.
  const phoneShell = cand({ name: null, resume_review: null, intake_type: 'phone_parsing' });

  it('counts a nameless phone intake as well as a resume being read', () => {
    expect(isInFlightShell(resumeShell)).toBe(true);
    expect(isInFlightShell(phoneShell)).toBe(true);
    expect(isInFlightShell({ ...phoneShell, name: '   ' })).toBe(true);
  });

  it('counts nobody with a name, and no quiet nameless row', () => {
    expect(isInFlightShell(named)).toBe(false);
    expect(isInFlightShell({ ...phoneShell, name: 'Asha' })).toBe(false);
    expect(isInFlightShell(cand({ name: null, resume_review: 'ready' }))).toBe(false);
    expect(isInFlightShell(cand({ name: null, resume_review: null, intake_type: 'resume_parsing' }))).toBe(false);
  });

  it('puts both kinds after the named rows', () => {
    const rows = [phoneShell, resumeShell, named];
    expect(orderCandidates(rows, DEFAULT_CANDIDATE_VIEW)).toEqual([named, phoneShell, resumeShell]);
  });

  it('round-trips through the URL, and adds nothing when off', () => {
    expect(parseCandidateFilters(new URLSearchParams('arriving=1')).arriving).toBe(true);
    expect(parseCandidateFilters(new URLSearchParams('arriving=0')).arriving).toBe(false);
    expect(candidatesHref({ arriving: true })).toBe('/candidates?arriving=1');
    expect(candidatesHref()).toBe('/candidates');
    expect(hasActiveFilters(f({ arriving: true }))).toBe(true);
  });

  it('selects both kinds and nobody else', () => {
    const arriving = f({ arriving: true });
    expect(matchesCandidateFilters(resumeShell, arriving)).toBe(true);
    expect(matchesCandidateFilters(phoneShell, arriving)).toBe(true);
    expect(matchesCandidateFilters(named, arriving)).toBe(false);
  });
});

describe('formatWaiting', () => {
  const at = Date.parse('2026-11-05T12:00:00.000Z');
  it.each([
    ['2026-11-05T11:59:40.000Z', 'Just now'],
    ['2026-11-05T11:38:00.000Z', '22 min'],
    ['2026-11-05T07:00:00.000Z', '5 h'],
    ['2026-10-30T12:00:00.000Z', '6 d'],
  ])('reads %s as %s', (since, words) => {
    expect(formatWaiting(since, at)).toBe(words);
  });
});

describe('review facet (0171)', () => {
  it('reads review=not_reviewed and review=reviewed, drops anything else, and round-trips', () => {
    expect(parseCandidateFilters(new URLSearchParams('review=not_reviewed')).review).toBe('not_reviewed');
    expect(parseCandidateFilters(new URLSearchParams('review=reviewed')).review).toBe('reviewed');
    expect(parseCandidateFilters(new URLSearchParams('review=maybe'))).not.toHaveProperty('review');
    const filters = parseCandidateFilters(new URLSearchParams('status=queued&review=reviewed&q=ava'));
    expect(buildCandidateSearch(filters).toString()).toBe('status=queued&review=reviewed&q=ava');
  });

  it('is an active filter, and AND-s with the rest', () => {
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, review: 'reviewed' })).toBe(true);
    const row = cand({ status: 'screened', review_state: 'reviewed' });
    expect(matchesCandidateFilters(row, { ...EMPTY_CANDIDATE_FILTERS, review: 'reviewed' })).toBe(true);
    expect(matchesCandidateFilters(row, { ...EMPTY_CANDIDATE_FILTERS, review: 'not_reviewed' })).toBe(false);
    expect(matchesCandidateFilters({ ...row, review_state: null }, { ...EMPTY_CANDIDATE_FILTERS, review: 'not_reviewed' })).toBe(false);
  });
});

describe("the Filters panel's Stage groups (owner-approved picture \"Filter A\")", () => {
  it('puts every status the list knows in exactly one group, with the headings the owner saw', () => {
    const listed = STATUS_STAGE_GROUPS.flatMap((group) => group.statuses);
    expect([...listed].sort()).toEqual([...CANDIDATE_STATUS_ORDER].sort());
    expect(new Set(listed).size).toBe(listed.length);
    expect(STATUS_STAGE_GROUPS.map((group) => group.label)).toEqual(['In progress', 'Ready', 'Needs a look', 'Ended']);
  });

  it('places each status as the picture does', () => {
    expect(STATUS_STAGE_GROUPS.map((group) => [group.id, [...group.statuses]])).toEqual([
      ['in_progress', ['new', 'queued', 'screening']],
      ['ready', ['screened', 'advanced']],
      ['needs_a_look', ['abandoned_no_answer', 'abandoned_hung_up', 'phone_failed', 'screening_abandoned', 'wrong_number']],
      ['ended', ['rejected', 'consent_declined', 'opted_out', 'phone_cancelled']],
    ]);
  });

  it('puts a status it does not list in the group of its colour family', () => {
    for (const status of CANDIDATE_STATUS_ORDER) {
      expect(STATUS_STAGE_GROUPS.find((group) => group.id === statusStageGroup(status))!.statuses).toContain(status);
    }
    expect(statusStageGroup('something_new')).toBe('needs_a_look');
  });

  it('offers a phone outcome other than "No response" only when present or selected', () => {
    expect(offeredStatuses(new Map(), [])).toEqual(['new', 'queued', 'screening', 'screened', 'advanced', 'rejected', 'consent_declined', 'abandoned_no_answer']);
    expect(offeredStatuses(new Map([['wrong_number', 1]]), ['opted_out'])).toEqual(expect.arrayContaining(['wrong_number', 'opted_out']));
  });

  it('counts what the panel holds for its bubble, and not the review choice or the search', () => {
    expect(panelFilterCount({ ...EMPTY_CANDIDATE_FILTERS, statuses: ['screened'], recommendations: ['advance'], review: 'not_reviewed', query: 'x' })).toBe(2);
    expect(panelFilterCount({ ...EMPTY_CANDIDATE_FILTERS, intakeType: ['phone_parsing'], resumeReview: ['ready'] })).toBe(2);
  });
});

describe('0198 the TA decision filter', () => {
  const rows = [
    cand({ id: 'a', latest_recommendation: 'advance', ta_decision: 'accepted' }),
    cand({ id: 'b', latest_recommendation: 'advance', ta_decision: 'pending' }),
    cand({ id: 'c', latest_recommendation: 'advance', ta_decision: null }),
    cand({ id: 'd', latest_recommendation: 'hold', ta_decision: 'rejected' }),
    cand({ id: 'e', latest_recommendation: null, ta_decision: null }),
  ];

  it('parses `ta` in its order, drops unknown values, and leaves an older address exactly as it was', () => {
    expect(parseCandidateFilters(new URLSearchParams('ta=pending,bogus,accepted')).taDecisions).toEqual(['accepted', 'pending']);
    expect('taDecisions' in parseCandidateFilters(new URLSearchParams('ta=bogus'))).toBe(false);
    expect('taDecisions' in parseCandidateFilters(new URLSearchParams('status=new'))).toBe(false);
    expect(TA_ORDER).toEqual(['accepted', 'rejected', 'pending']);
  });

  it('writes `ta` after the rubric and before the search, and nothing when empty', () => {
    expect(buildCandidateSearch({ ...EMPTY_CANDIDATE_FILTERS, taDecisions: ['pending', 'accepted'], query: 'x' }).toString())
      .toBe('ta=accepted%2Cpending&q=x');
    expect(buildCandidateSearch({ ...EMPTY_CANDIDATE_FILTERS, taDecisions: [] }).toString()).toBe('');
    expect(candidatesHref({ statuses: ['screened'] })).toBe('/candidates?status=screened');
  });

  it('matches only while the rows carry the field; a row with none matches no decision', () => {
    const f = { ...EMPTY_CANDIDATE_FILTERS, taDecisions: ['accepted' as const, 'pending' as const] };
    expect(rows.filter((c) => matchesCandidateFilters(c, f, { taAvailable: true })).map((c) => c.id)).toEqual(['a', 'b']);
    // Not available: kept, not applied (the page says so).
    expect(rows.filter((c) => matchesCandidateFilters(c, f, {})).map((c) => c.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    // AND with the recommendation.
    const withRec = { ...f, recommendations: ['hold'] };
    expect(rows.filter((c) => matchesCandidateFilters(c, withRec, { taAvailable: true }))).toEqual([]);
  });

  it('counts per recommendation over the ticked ones, the four adding up, and sums the ticked', () => {
    const counts = taDecisionCounts(rows, []);
    expect(counts.advance).toEqual({ accepted: 1, rejected: 0, pending: 1, untracked: 1 });
    expect(counts.hold).toEqual({ accepted: 0, rejected: 1, pending: 0, untracked: 0 });
    expect(counts.reject).toEqual({ accepted: 0, rejected: 0, pending: 0, untracked: 0 });
    expect(taDecisionCounts(rows, ['hold']).advance).toEqual({ accepted: 0, rejected: 0, pending: 0, untracked: 0 });
    expect(taDecisionTotals(counts, [])).toEqual({ accepted: 1, rejected: 1, pending: 1, untracked: 1, all: 4 });
    expect(taDecisionTotals(counts, ['advance'])).toEqual({ accepted: 1, rejected: 0, pending: 1, untracked: 1, all: 3 });
  });

  it('labels, the active flags and the bubble', () => {
    expect([taDecisionLabel('accepted'), taDecisionLabel('rejected'), taDecisionLabel('pending')]).toEqual(['TA accepted', 'TA rejected', 'TA pending']);
    expect(taDecisionLabel(null)).toBeNull();
    expect(taDecisionLabel('archived')).toBeNull();
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, taDecisions: ['pending'] })).toBe(true);
    expect(panelFilterCount({ ...EMPTY_CANDIDATE_FILTERS, recommendations: ['advance'], taDecisions: ['pending', 'accepted'] })).toBe(3);
    expect(rowsCarryTaDecision(rows)).toBe(true);
    expect(rowsCarryTaDecision([cand({ id: 'x' })])).toBe(false);
    expect(rowsCarryTaDecision([])).toBe(false);
  });
});

describe('the lead type (0218)', () => {
  it('reads warm or cold from the address, drops anything else, and writes it after the dates, before q', async () => {
    const { parseCandidateFilters, buildCandidateSearch, hasActiveFilters, panelFilterCount, EMPTY_CANDIDATE_FILTERS } = await import('../candidateFilters');
    expect(parseCandidateFilters(new URLSearchParams('lead=cold')).lead).toBe('cold');
    expect(parseCandidateFilters(new URLSearchParams('lead=Cold'))).not.toHaveProperty('lead');
    expect(parseCandidateFilters(new URLSearchParams(''))).not.toHaveProperty('lead');
    expect(buildCandidateSearch({ ...EMPTY_CANDIDATE_FILTERS, lead: 'warm', added: { kind: 'preset', preset: '7d' }, query: 'x' }).toString())
      .toBe('added=7d&lead=warm&q=x');
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, lead: 'cold' })).toBe(true);
    expect(panelFilterCount({ ...EMPTY_CANDIDATE_FILTERS, lead: 'cold' })).toBe(1);
  });

  it('counts, the short word, and whether the rows carry the lane', async () => {
    const { leadLaneCounts, leadLaneShort, rowsCarryLeadLane } = await import('../candidateFilters');
    const rows = [{ lead_lane: 'warm' }, { lead_lane: 'cold' }, { lead_lane: null }] as unknown as Candidate[];
    expect(leadLaneCounts(rows)).toEqual({ all: 3, warm: 1, cold: 1 });
    expect([leadLaneShort('warm'), leadLaneShort('cold'), leadLaneShort(null), leadLaneShort('legacy')]).toEqual(['Warm', 'Cold', null, null]);
    expect(rowsCarryLeadLane(rows)).toBe(true);
    expect(rowsCarryLeadLane([{} as Candidate])).toBe(false);
    expect(rowsCarryLeadLane([])).toBe(false);
  });
});

describe('a bucket as a filter (0227)', () => {
  const ID = 'b0c4e700-0000-4000-8000-000000000100';
  it('reads one canonical uuid (any case, lower-cased); anything else is not a filter', () => {
    expect(parseCandidateFilters(new URLSearchParams(`bucket=${ID}`)).bucket).toBe(ID);
    expect(parseCandidateFilters(new URLSearchParams(`bucket=${ID.toUpperCase()}`)).bucket).toBe(ID);
    expect(parseCandidateFilters(new URLSearchParams('bucket=abc'))).not.toHaveProperty('bucket');
    expect(parseCandidateFilters(new URLSearchParams('bucket='))).not.toHaveProperty('bucket');
    expect(parseCandidateFilters(new URLSearchParams(''))).not.toHaveProperty('bucket');
  });
  it('is written after the older keys and before the search, counts as a filter, and is not one of the Filters panel', () => {
    expect(buildCandidateSearch({ ...EMPTY_CANDIDATE_FILTERS, bucket: ID, lead: 'warm', statuses: ['new'], query: 'x' }).toString())
      .toBe(`status=new&lead=warm&bucket=${ID}&q=x`);
    expect(candidatesHref({ bucket: ID })).toBe(`/candidates?bucket=${ID}`);
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, bucket: ID })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY_CANDIDATE_FILTERS, bucket: null })).toBe(false);
    expect(panelFilterCount({ ...EMPTY_CANDIDATE_FILTERS, bucket: ID })).toBe(0);
  });
  it('round-trips through the address', () => {
    const search = `group=select&bucket=${ID}`;
    expect(buildCandidateSearch(parseCandidateFilters(new URLSearchParams(search))).toString()).toBe(search);
  });
});
