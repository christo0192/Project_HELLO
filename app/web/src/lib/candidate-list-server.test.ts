/**
 * M045 S11: the web's one door to the server-side Candidates list. The query mapping for every URL
 * key, GET without a search and POST with one, the switch back on a 404 (and on an older API's path
 * refusal), the per-query legacy answer on a 422, cancellation, and the answers' checks.
 *
 * Every id and name here is made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-client';
import { act, renderHook } from '@testing-library/react';

const request = vi.fn();
const auth = vi.hoisted(() => ({ me: null as { userId: string; serverCandidateList: true } | null }));
vi.mock('./auth', async () => {
  const actual = await vi.importActual<typeof import('./auth')>('./auth');
  return { ...actual, useAuthMe: () => auth.me };
});
vi.mock('./api-client', async () => {
  const actual = await vi.importActual<typeof import('./api-client')>('./api-client');
  return { ...actual, apiClient: { ...actual.apiClient, request: (...args: unknown[]) => request(...args) } };
});

import {
  fetchCandidateFacets,
  fetchCandidatePage,
  fetchCandidatePick,
  fetchCandidateReviewNext,
  fetchDashboardSummary,
  fetchR1ReviewNext,
  isUnsupportedListQuery,
  listQueryFrom,
  markUnsupportedListQuery,
  pickable,
  readFacetsAnswer,
  readPageAnswer,
  resetServerListForTests,
  sanitizeListQuery,
  serverListFellBack,
  serverListOn,
  serverListParams,
  useServerCandidateListMode,
  ServerListAborted,
  ServerListOff,
  ServerListUnsupported,
  LIST_QUERY_MAX,
  LIST_FILTER_KEYS,
  markBucketFilterRefused,
  useBucketFilterRefused,
} from './candidate-list-server';
import { EMPTY_CANDIDATE_FILTERS, DEFAULT_CANDIDATE_VIEW } from '../components/talent/candidateFilters';
import { serverRubricCapability, serverRubricFits, isFullRubricGroup } from './candidate-list-server';

const ROLE = '0b000000-0000-4000-8000-000000000001';
const JOB = '0c000000-0000-4000-8000-000000000001';
const C1 = '0d000000-0000-4000-8000-000000000001';
const C2 = '0d000000-0000-4000-8000-000000000002';

const PAGE = { rows: [], page: 1, size: 10, total: 0, total_capped: false, has_more: false, capped: false, page_limit: 200, anchor_missing: false, facts_as_of: null, pending_refresh: 0 };

beforeEach(() => {
  request.mockReset();
  resetServerListForTests();
});
afterEach(() => resetServerListForTests());

describe('the page URL, as the server takes it', () => {
  it('maps every list key, in the page\'s canonical order, and the view last', () => {
    const params = serverListParams(
      {
        statuses: ['screened', 'queued'],
        recommendations: ['hold', 'advance'],
        resumeReview: ['needs_review'],
        intakeType: ['phone_parsing'],
        arriving: true,
        assessed: true,
        roleId: ROLE,
        jobState: 'paused',
        jobId: JOB,
        review: 'not_reviewed',
        groups: ['hired', 'select'],
        added: { kind: 'range', from: '2026-12-01', to: '2026-12-05' },
        query: '  made   up ',
      },
      { page: 3, size: 25, sort: 'score', dir: 'asc' },
    );
    // `ashby` is never sent (the box is gone, 2026-12-16); the groups and the date bounds come before `q`.
    expect([...params.keys()]).toEqual([
      'status', 'recommendation', 'resume', 'intake', 'arriving', 'assessed', 'role', 'job', 'review',
      'group', 'added_from', 'added_to', 'q', 'sort', 'dir', 'size', 'page',
    ]);
    expect(params.get('group')).toBe('select,hired');
    expect(params.get('added_from')).toBe('2026-12-01');
    expect(params.get('added_to')).toBe('2026-12-05');
    expect(params.get('status')).toBe('queued,screened');
    expect(params.get('recommendation')).toBe('advance,hold');
    expect(params.get('q')).toBe('made up');
    expect(params.get('page')).toBe('3');
  });

  it('writes nothing for the defaults', () => {
    expect(serverListParams(EMPTY_CANDIDATE_FILTERS, DEFAULT_CANDIDATE_VIEW).toString()).toBe('');
  });

  it('sanitizes a handed-over list query: list keys only, each once, a UUID role, at most 2 KB', () => {
    expect(sanitizeListQuery('?status=screened&x=1&status=new&page=2')).toBe('status=screened&page=2');
    expect(sanitizeListQuery(`?role=not-a-uuid&review=not_reviewed`)).toBe('review=not_reviewed');
    expect(sanitizeListQuery(`?role=${ROLE}`)).toBe(`role=${ROLE}`);
    expect(sanitizeListQuery('')).toBe('');
    expect(sanitizeListQuery('status=new')).toBeNull();
    // The rubric key travels on: the server answers 422 for it, and that list is the legacy list's.
    expect(sanitizeListQuery('?rubric=m1:3&status=new')).toBe('rubric=m1%3A3&status=new');
    // 0198: so does the TA key (M8): "Next not reviewed" and "back to list" keep a TA filter.
    expect(sanitizeListQuery('?recommendation=advance&ta=pending&page=2')).toBe('recommendation=advance&ta=pending&page=2');
    expect(sanitizeListQuery('?ta=pending&ta=accepted')).toBe('ta=pending');
    expect(sanitizeListQuery(`?q=${'a'.repeat(LIST_QUERY_MAX)}`)).toBeNull();
    expect(sanitizeListQuery(42)).toBeNull();
    expect(listQueryFrom({ listSearch: '?a=1' })).toBeNull();
    expect(listQueryFrom({ listQuery: '?review=not_reviewed' })).toBe('review=not_reviewed');
  });
});

describe('the reads', () => {
  it('GETs a read without search text, with its keys in the address', async () => {
    request.mockResolvedValue(PAGE);
    await fetchCandidatePage(new URLSearchParams('status=new&page=2'));
    const [path, init] = request.mock.calls[0]!;
    expect(path).toBe('/api/candidates/page?status=new&page=2');
    expect((init as RequestInit).method).toBeUndefined();
  });

  it('POSTs a read with search text, the keys in a JSON body and none in the address', async () => {
    request.mockResolvedValue(PAGE);
    await fetchCandidatePage(new URLSearchParams('q=made up&status=new'));
    const [path, init] = request.mock.calls[0]!;
    expect(path).toBe('/api/candidates/page');
    expect((init as RequestInit).method).toBe('POST');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ q: 'made up', status: 'new' });
  });

  it('reads a keyset page after a candidate, without its page number', async () => {
    request.mockResolvedValue({ ...PAGE, page: null });
    await fetchCandidatePage(new URLSearchParams('page=201&size=10'), { after: C1 });
    expect(request.mock.calls[0]![0]).toBe(`/api/candidates/page?size=10&after=${C1}`);
  });

  it('asks for counts without the view', async () => {
    request.mockResolvedValue({});
    await fetchCandidateFacets(new URLSearchParams('status=new&page=3&size=25&sort=score&dir=asc'));
    expect(request.mock.calls[0]![0]).toBe('/api/candidates/facets?status=new');
  });

  it('asks review-next with the sanitized list query and the current id', async () => {
    request.mockResolvedValue({ next_id: C2, others_not_reviewed: 3, current_open: true });
    const answer = await fetchCandidateReviewNext('review=not_reviewed&bogus=1', C1);
    expect(request.mock.calls[0]![0]).toBe(`/api/candidates/review-next?review=not_reviewed&current=${C1}`);
    expect(answer).toMatchObject({ next_id: C2, others_not_reviewed: 3, current_open: true });
    request.mockResolvedValue({ next_id: null, others_not_reviewed: 0 });
    expect((await fetchCandidateReviewNext('', C1)).current_open).toBe(false);
  });

  it('asks the R1 review-next with the R1 list keys only', async () => {
    request.mockResolvedValue({ available: true, next_id: C2, others_not_reviewed: 1, at_least: false, beyond: false, current_open: true });
    const answer = await fetchR1ReviewNext('?view=to-review&sort=newest&page=2&q=x', C1);
    expect(answer.current_open).toBe(true);
    expect(request.mock.calls[0]![0]).toBe(`/api/interview-rounds/review-next?view=to-review&sort=newest&page=2&current=${C1}`);
  });

  it('always POSTs the pick, and only a word of 3 characters is worth sending', async () => {
    request.mockResolvedValue({ candidates: [{ id: C1, name: 'Made Up', role_id: null, status_key: 'new' }] });
    const rows = await fetchCandidatePick('mad');
    const [path, init] = request.mock.calls[0]!;
    expect(path).toBe('/api/candidates/pick');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ q: 'mad', limit: '20' });
    expect(rows).toEqual([{ id: C1, name: 'Made Up', role_id: null, status_key: 'new' }]);
    expect(pickable('ab cd')).toBe(false);
    expect(pickable('ab cde')).toBe(true);
    expect(pickable('  ')).toBe(false);
  });

  it('reads the Dashboard summary', async () => {
    request.mockResolvedValue({
      total: 4, arriving: 1, status: { new: 3, screened: 1, zero: 0 }, recommendation_distribution: { advance: 1 }, assessed_count: 1,
      average_score: 71.5, recent: [{ id: C1, status: 'new', skills: null }], phone_progress_unknown: true,
      added_per_day: [{ day: '2026-12-11', count: 2 }, { day: 7 }, { day: '2026-12-12', count: 'x' }],
    });
    const answer = await fetchDashboardSummary();
    expect(answer.added_per_day).toEqual([{ day: '2026-12-11', count: 2 }, { day: '2026-12-12', count: 0 }]);
    expect(answer.phone_progress_unknown).toBe(true);
    expect(request.mock.calls[0]![0]).toBe('/api/dashboard/summary');
    expect(answer.status).toEqual({ new: 3, screened: 1 });
    expect(answer.recommendation_distribution).toEqual({ advance: 1, hold: 0, reject: 0 });
    expect(answer.recent[0]!.skills).toEqual([]);
  });
});

describe('a different signed-in user starts from nothing', () => {
  it('lets go of the fallback flag and the refused queries (which hold search text) on a change of user', async () => {
    const { renderHook } = await import('@testing-library/react');
    auth.me = { userId: 'user-a', serverCandidateList: true };
    const { result, rerender } = renderHook(() => useServerCandidateListMode());
    expect(result.current).toBe(true);
    request.mockRejectedValue(new ApiError('not_found', 404, 'not_found'));
    await expect(fetchCandidateFacets(new URLSearchParams())).rejects.toBeInstanceOf(ServerListOff);
    markUnsupportedListQuery('q=made up&rubric=x');
    rerender();
    expect(result.current).toBe(false);
    auth.me = { userId: 'user-b', serverCandidateList: true };
    rerender();
    expect(result.current).toBe(true);
    expect(serverListFellBack()).toBe(false);
    expect(isUnsupportedListQuery('q=made up&rubric=x')).toBe(false);
    auth.me = null;
  });
});

describe('the switch back, and the queries the server cannot filter', () => {
  it('a 404 switches the tab to the legacy list', async () => {
    request.mockRejectedValue(new ApiError('not_found', 404, 'not_found'));
    expect(serverListOn({ serverCandidateList: true })).toBe(true);
    await expect(fetchCandidateFacets(new URLSearchParams())).rejects.toBeInstanceOf(ServerListOff);
    expect(serverListFellBack()).toBe(true);
    expect(serverListOn({ serverCandidateList: true })).toBe(false);
  });

  it('an older API reading `page` as a candidate id switches back too', async () => {
    request.mockRejectedValue(new ApiError('Path parameter validation failed', 400, 'validation_error'));
    await expect(fetchCandidatePage(new URLSearchParams())).rejects.toBeInstanceOf(ServerListOff);
    expect(serverListFellBack()).toBe(true);
  });

  it('a 422 unsupported_filter is that query only, never the session', async () => {
    request.mockRejectedValue(new ApiError('unsupported_filter', 422, 'unsupported_filter'));
    await expect(fetchCandidatePage(new URLSearchParams('rubric=x'))).rejects.toBeInstanceOf(ServerListUnsupported);
    expect(serverListFellBack()).toBe(false);
    markUnsupportedListQuery('rubric=x');
    expect(isUnsupportedListQuery('rubric=x')).toBe(true);
    expect(isUnsupportedListQuery('status=new')).toBe(false);
  });

  it('any other failure is the caller\'s to show (a query refusal and an outage alike)', async () => {
    request.mockRejectedValue(new ApiError('service_unavailable', 503, 'service_unavailable'));
    await expect(fetchCandidatePage(new URLSearchParams())).rejects.toBeInstanceOf(ApiError);
    request.mockRejectedValue(new ApiError('Query parameter validation failed', 400, 'validation_error'));
    await expect(fetchCandidatePage(new URLSearchParams())).rejects.toBeInstanceOf(ApiError);
    expect(serverListFellBack()).toBe(false);
  });

  it('a cancelled read is never an error to show', async () => {
    const controller = new AbortController();
    request.mockImplementation(() => {
      controller.abort();
      return Promise.reject(new ApiError('Could not reach the server.', 0));
    });
    await expect(fetchCandidatePage(new URLSearchParams(), {}, controller.signal)).rejects.toBeInstanceOf(ServerListAborted);
    await expect(fetchCandidatePage(new URLSearchParams(), {}, controller.signal)).rejects.toBeInstanceOf(ServerListAborted);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('the answers', () => {
  it('checks every field the table prints as text: another type is null, never a crash', () => {
    const [row] = readPageAnswer({ ...PAGE, rows: [{ id: C1, status: 'new', name: 7, email: { x: 1 }, phone_e164: [], created_at: 3, skills: ['a', 2, null] }] }).rows;
    expect(row).toMatchObject({ id: C1, status: 'new', name: null, email: null, phone_e164: null, created_at: '', skills: ['a'] });
  });

  it('keeps a capped search total as a bound and only rows with an id', () => {
    const answer = readPageAnswer({ ...PAGE, rows: [{ id: C1, status: 'new', skills: ['x'] }, { name: 'no id', status: 'new' }, { id: C2 }, 3], total: 50000, total_capped: true });
    expect(answer.rows.map((r) => r.id)).toEqual([C1]);
    expect(answer).toMatchObject({ total: 50000, total_capped: true });
    // Past row 2,000 the server answers without counting.
    expect(readPageAnswer({ ...PAGE, capped: true, total: null }).total).toBeNull();
    expect(() => readPageAnswer({ rows: 'x' })).toThrow();
  });

  it('reads counts with only non-zero keys and every block present', () => {
    const answer = readFacetsAnswer({ total: 2, status: { new: 2, gone: 0 }, search_capped: true });
    expect(answer.status).toEqual({ new: 2 });
    expect(answer.review).toEqual({ all: 0, not_reviewed: 0, reviewed: 0 });
    expect(answer.arriving).toEqual({ count: 0, oldest_created_at: null });
    expect(answer.search_capped).toBe(true);
  });

  it('reads the TA group (0198) when present, and leaves it absent otherwise', () => {
    const g = { advance: { accepted: 2, rejected: 1, pending: 3, untracked: 1 }, hold: { accepted: 0, rejected: 'x', pending: 1 } };
    expect(readFacetsAnswer({ ta_decision: g }).ta_decision).toEqual({
      advance: { accepted: 2, rejected: 1, pending: 3, untracked: 1 },
      hold: { accepted: 0, rejected: 0, pending: 1, untracked: 0 },
      reject: { accepted: 0, rejected: 0, pending: 0, untracked: 0 },
    });
    expect('ta_decision' in readFacetsAnswer({ total: 1 })).toBe(false);
    expect('ta_decision' in readFacetsAnswer({ ta_decision: null })).toBe(false);
  });

  it('sends the TA key to the server, after the rubric and before the search', () => {
    const filters = { ...EMPTY_CANDIDATE_FILTERS, recommendations: ['advance'], taDecisions: ['pending' as const, 'accepted' as const], query: 'made' };
    expect(serverListParams(filters, DEFAULT_CANDIDATE_VIEW).toString()).toBe('recommendation=advance&ta=accepted%2Cpending&q=made');
  });
});

describe('S11b: the Rubric group, the capability and the pick fields', () => {
  const group = { role_id: 'r1', rated_total: 4, earlier_version: 1, metrics: [{ key: 'communication', counts: [0, 0, 1, 2] }] };

  it('the first counts answer decides whether the server counts ratings', async () => {
    expect(serverRubricCapability()).toBe('unknown');
    request.mockResolvedValueOnce({ total: 1, rubric: null });
    await fetchCandidateFacets(new URLSearchParams());
    expect(serverRubricCapability()).toBe('yes');
    resetServerListForTests();
    request.mockResolvedValueOnce({ total: 1 });
    expect((await fetchCandidateFacets(new URLSearchParams())).rubric).toBeUndefined();
    expect(serverRubricCapability()).toBe('no');
  });

  it('reads a full group, a skipped one and none', () => {
    expect(readFacetsAnswer({ rubric: group }).rubric).toEqual(group);
    expect(isFullRubricGroup(readFacetsAnswer({ rubric: group }).rubric)).toBe(true);
    expect(readFacetsAnswer({ rubric: { role_id: 'r1', skipped: true } }).rubric).toEqual({ role_id: 'r1', skipped: true });
    expect(isFullRubricGroup(readFacetsAnswer({ rubric: { role_id: 'r1', skipped: true } }).rubric)).toBe(false);
    expect(readFacetsAnswer({ rubric: null }).rubric).toBeNull();
    expect('rubric' in readFacetsAnswer({})).toBe(false);
  });

  it('sends rubric_group=0 when asked to skip, and asks again without it once an API refuses it', async () => {
    request.mockResolvedValueOnce({ rubric: { role_id: 'r1', skipped: true } });
    await fetchCandidateFacets(new URLSearchParams('job=j'), undefined, { skipGroup: true });
    expect(request.mock.calls[0]![0]).toBe('/api/candidates/facets?job=j&rubric_group=0');
    request.mockRejectedValueOnce(new ApiError('unsupported_filter', 422, 'unsupported_filter', null, ['rubric_group'])).mockResolvedValueOnce({ rubric: group });
    const answer = await fetchCandidateFacets(new URLSearchParams('job=j'), undefined, { skipGroup: true });
    expect(request.mock.calls[2]![0]).toBe('/api/candidates/facets?job=j');
    expect(answer.rubric).toEqual(group);
    request.mockResolvedValueOnce({ rubric: group });
    await fetchCandidateFacets(new URLSearchParams('job=j'), undefined, { skipGroup: true });
    expect(request.mock.calls[3]![0]).toBe('/api/candidates/facets?job=j');
    expect(serverListFellBack()).toBe(false);
  });

  it('knows the server\'s rubric bounds: 50 choices and 2,048 characters', () => {
    const choice = (i: number, levels: Array<1 | 2 | 3 | 4> = [4]) => ({ key: `metric_${String(i).padStart(3, '0')}`, levels });
    expect(serverRubricFits(Array.from({ length: 50 }, (_, i) => choice(i)))).toBe(true);
    expect(serverRubricFits(Array.from({ length: 51 }, (_, i) => choice(i)))).toBe(false);
    // 40 choices of 'metric_NNN:1.2.3.4' (18 characters) and 39 separators: 759, fits; long keys do not.
    expect(serverRubricFits(Array.from({ length: 40 }, (_, i) => choice(i, [1, 2, 3, 4])))).toBe(true);
    const long = (i: number) => ({ key: `m${String(i).padStart(2, '0')}_${'x'.repeat(58)}`, levels: [1, 2, 3, 4] as Array<1 | 2 | 3 | 4> });
    expect(serverRubricFits(Array.from({ length: 30 }, (_, i) => long(i)))).toBe(false);
  });

  it('keeps rubric in a handed list address', () => {
    expect(sanitizeListQuery('?job=x&rubric=communication:3.4;compensation_fit:2')).toBe('job=x&rubric=communication%3A3.4%3Bcompensation_fit%3A2');
  });

  it('reads the pick fields the legacy status line needs, and none from an older API', async () => {
    request.mockResolvedValueOnce({ candidates: [
      { id: C1, name: 'Made Up', role_id: null, status_key: 'queued', status: 'queued', phone_state: 'awaiting_retry', phone_state_reason: null, dial_count: 2 },
      { id: C2, name: 'Older', role_id: null, status_key: 'new' },
    ] });
    const [withFields, older] = await fetchCandidatePick('made');
    expect(withFields).toMatchObject({ status: 'queued', phone_state: 'awaiting_retry', phone_state_reason: null, dial_count: 2 });
    expect('status' in older!).toBe(false);
  });

  it('another 422 with the flag on is the caller\'s, and the flag stays on', async () => {
    request.mockRejectedValueOnce(new ApiError('unsupported_filter', 422, 'unsupported_filter', null, ['ashby']));
    await expect(fetchCandidateFacets(new URLSearchParams('job=j&ashby=x'), undefined, { skipGroup: true })).rejects.toBeInstanceOf(ServerListUnsupported);
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce({ rubric: { role_id: 'r1', skipped: true } });
    await fetchCandidateFacets(new URLSearchParams('job=j'), undefined, { skipGroup: true });
    expect(request.mock.calls[1]![0]).toBe('/api/candidates/facets?job=j&rubric_group=0');
    // A refusal that names no keys is not the flag's either.
    request.mockRejectedValueOnce(new ApiError('unsupported_filter', 422, 'unsupported_filter'));
    await expect(fetchCandidateFacets(new URLSearchParams('job=j'), undefined, { skipGroup: true })).rejects.toBeInstanceOf(ServerListUnsupported);
    request.mockResolvedValueOnce({ rubric: { role_id: 'r1', skipped: true } });
    await fetchCandidateFacets(new URLSearchParams('job=j'), undefined, { skipGroup: true });
    expect(request.mock.calls[3]![0]).toBe('/api/candidates/facets?job=j&rubric_group=0');
  });

  it('the capability recovers: a later answer with the field upgrades, two without it downgrade', async () => {
    const { renderHook } = await import('@testing-library/react');
    // The provider keeps the SAME object while /api/me's content is the same (sameMe), so nothing
    // resets on a re-check: the answers themselves move the capability.
    const me = { userId: 'user-a', serverCandidateList: true as const };
    auth.me = me;
    const { rerender } = renderHook(() => useServerCandidateListMode());
    request.mockResolvedValueOnce({ total: 1 });
    await fetchCandidateFacets(new URLSearchParams());
    expect(serverRubricCapability()).toBe('no');
    rerender();
    expect(serverRubricCapability()).toBe('no');
    request.mockResolvedValueOnce({ total: 1, rubric: null });
    await fetchCandidateFacets(new URLSearchParams());
    expect(serverRubricCapability()).toBe('yes');
    request.mockResolvedValueOnce({ total: 1 });
    await fetchCandidateFacets(new URLSearchParams());
    expect(serverRubricCapability()).toBe('yes');
    request.mockResolvedValueOnce({ total: 1, rubric: null });
    await fetchCandidateFacets(new URLSearchParams());
    request.mockResolvedValueOnce({ total: 1 });
    await fetchCandidateFacets(new URLSearchParams());
    expect(serverRubricCapability()).toBe('yes');
    request.mockResolvedValueOnce({ total: 1 });
    await fetchCandidateFacets(new URLSearchParams());
    expect(serverRubricCapability()).toBe('no');
    auth.me = null;
  });

});

describe('the lead type (0218)', () => {
  it('facets carry the lane counts only when the server sends them; lead is a key the server is sent', () => {
    expect(readFacetsAnswer({ lead: { all: 9, warm: 5, cold: 3 } }).lead).toEqual({ all: 9, warm: 5, cold: 3 });
    expect(readFacetsAnswer({ total: 1 })).not.toHaveProperty('lead');
    expect(LIST_FILTER_KEYS).toContain('lead');
  });
});

describe('a bucket as a filter (0227)', () => {
  const ID = 'b0c4e700-0000-4000-8000-000000000100';
  it('is a key the server is sent, with the other filters, and the walk keeps it', () => {
    expect(LIST_FILTER_KEYS).toContain('bucket');
    expect(serverListParams({ ...EMPTY_CANDIDATE_FILTERS, bucket: ID, statuses: ['new'] }, DEFAULT_CANDIDATE_VIEW).toString())
      .toBe(`status=new&bucket=${ID}`);
    expect(sanitizeListQuery(`?status=new&bucket=${ID}&page=2`)).toBe(`status=new&bucket=${ID}&page=2`);
    expect(listQueryFrom({ listQuery: `?bucket=${ID}&lead=warm` })).toBe(`bucket=${ID}&lead=warm`);
  });
  it('a bucket that is not a uuid is never handed on (the server answers it 400); bucket_user is never sent', () => {
    expect(sanitizeListQuery('?bucket=abc&status=new')).toBe('status=new');
    expect(sanitizeListQuery(`?bucket_user=${ID}&bucket=${ID}`)).toBe(`bucket=${ID}`);
  });
  it('a refusal naming bucket is remembered for the tab, and a reset lets it go', () => {
    const { result } = renderHook(() => useBucketFilterRefused());
    expect(result.current).toBe(false);
    act(() => markBucketFilterRefused());
    expect(result.current).toBe(true);
    resetServerListForTests();
    expect(renderHook(() => useBucketFilterRefused()).result.current).toBe(false);
  });

  it('the refusal does not outlive an API upgrade: a new /api/me answer asks again (the same answer does not)', () => {
    auth.me = { userId: 'user-a', serverCandidateList: true };
    const mode = renderHook(() => useServerCandidateListMode());
    act(() => markBucketFilterRefused());
    mode.rerender();
    expect(renderHook(() => useBucketFilterRefused()).result.current).toBe(true);
    // A deploy finished: /api/me answers again with new content (the provider hands over a new object).
    auth.me = { userId: 'user-a', serverCandidateList: true };
    mode.rerender();
    expect(renderHook(() => useBucketFilterRefused()).result.current).toBe(false);
  });

  it('a full page load starts with the bucket filter allowed (the refusal is this page’s memory only)', async () => {
    act(() => markBucketFilterRefused());
    vi.resetModules();
    const fresh = await import('./candidate-list-server');
    expect(renderHook(() => fresh.useBucketFilterRefused()).result.current).toBe(false);
  });
});

describe('the review priority (0244)', () => {
  const ID = 'b0c4e700-0000-4000-8000-000000000100';
  it('is a key the server is sent, right after the bucket, and the walk keeps it', () => {
    const at = LIST_FILTER_KEYS.indexOf('priority');
    expect(at).toBe(LIST_FILTER_KEYS.indexOf('bucket') + 1);
    expect(
      serverListParams({ ...EMPTY_CANDIDATE_FILTERS, taDecisions: ['pending'], taPriorities: ['low', 'high'], bucket: ID }, DEFAULT_CANDIDATE_VIEW).toString(),
    ).toBe(`ta=pending&bucket=${ID}&priority=high%2Clow`);
    expect(sanitizeListQuery('?ta=pending&priority=high&page=2')).toBe('ta=pending&priority=high&page=2');
  });
  it('is not sent when nothing is ticked, so every existing query is unchanged', () => {
    expect(serverListParams({ ...EMPTY_CANDIDATE_FILTERS, taDecisions: ['pending'], taPriorities: [] }, DEFAULT_CANDIDATE_VIEW).toString())
      .toBe('ta=pending');
  });
  it('rows keep a band, turn any other value into null, and stay without the field when the server sends none', () => {
    const row = { id: C1, status: 'screened', created_at: '2026-12-01T00:00:00Z' };
    const answer = readPageAnswer({
      ...PAGE,
      rows: [{ ...row, ta_priority: 'high' }, { ...row, id: C2, ta_priority: 'urgent' }, { ...row, ta_priority: null }],
    });
    expect(answer.rows.map((r) => r.ta_priority)).toEqual(['high', null, null]);
    expect(readPageAnswer({ ...PAGE, rows: [row] }).rows[0]).not.toHaveProperty('ta_priority');
  });
});
