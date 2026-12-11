import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Candidate } from '../types';
import {
  isInFlightShell,
  matchesCandidateFilters,
  orderCandidates,
  parseCandidateFilters,
  parseCandidateListView,
  type CandidateFilters,
} from '../components/talent/candidateFilters';
import { matchesCandidateSearch } from '../components/talent/candidateSearch';
import { anyPhoneProgressUnknown, candidateStatusKey } from '../components/talent/status';
import { candidateMatchesJobState, type FilterableRole } from './mapped-roles';
import { nextNotReviewed, othersNotReviewed, reviewQueueOf } from './review-queue';

/**
 * M045 S10: the ORACLE of the server-side Candidates list. The server's list, counts and "Next not
 * reviewed" (app/api/src/routes/candidate-list.ts over migration 0187) must mean exactly what the
 * Candidates page computes in the browser today. So the expected answers are computed HERE, by the
 * page's own functions (parseCandidateFilters, parseCandidateListView, matchesCandidateFilters,
 * matchesCandidateSearch, orderCandidates, candidateStatusKey, candidateMatchesJobState,
 * anyPhoneProgressUnknown, reviewQueueOf, nextNotReviewed, othersNotReviewed) and the page's own
 * count rules (CandidatesPage.tsx: statusCounts, recommendationCounts, resumeReviewCounts,
 * intakeTypeCounts, assessedTotal over the scoped set; jobStateCounts over the role and job; review
 * counts over every other filter and the search; arrivals over the visible rows), over the legacy
 * list's own answer for the made-up 27-candidate fixture as each role receives it
 * (app/api/src/__tests__/fixtures/candidates-list-legacy/*.json, pinned byte for byte by the API).
 *
 * The answers are written to app/api/src/__tests__/fixtures/candidate-list-server/cases.json. The
 * API's parity test checks that its own reading of every address equals the page's (`parsed`), and
 * renders the SQL assertion file that runs the 0187 functions over the same fixture and must answer
 * every case exactly. A change to the page's meaning fails this test until the file is regenerated:
 *   UPDATE_CANDIDATE_LIST_ORACLE=1 npx vitest run src/lib/candidate-list-server-oracle.test.ts
 * and then the API's parity test, which regenerates the SQL file the same way.
 */

const API_FIXTURES = resolve(process.cwd(), '..', 'api', 'src', '__tests__', 'fixtures');
const CASES_FILE = resolve(API_FIXTURES, 'candidate-list-server', 'cases.json');

const OWNER = '0a000000-0000-4000-8000-000000000001';
const ROLE = '0b000000-0000-4000-8000-000000000001';
const OTHER_ROLE = '0b000000-0000-4000-8000-000000000009';
const MAP_ENABLED = '0c000000-0000-4000-8000-000000000001';
const MAP_PAUSED = '0c000000-0000-4000-8000-000000000002';
const MAP_ARCHIVED = '0c000000-0000-4000-8000-000000000004';
const NOT_A_CANDIDATE = '0d000000-0000-4000-8000-000000000999';
const cid = (i: number) => `0d000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

type Role = 'admin' | 'viewer' | 'interviewer';
const ROLES: readonly Role[] = ['admin', 'viewer', 'interviewer'];

/** Every address the cases cover: each filter value, searches, sorts, page sizes and pages. */
const ADDRESSES: readonly string[] = [
  '',
  'page=2',
  'page=3',
  'size=25',
  'size=25&page=2',
  'size=50',
  'size=7&page=x',
  ...['new', 'queued', 'screening', 'screened', 'advanced', 'rejected', 'consent_declined', 'abandoned_no_answer',
    'phone_failed', 'screening_abandoned', 'wrong_number', 'opted_out', 'phone_cancelled'].map((s) => `status=${s}`),
  'status=queued,screened,bogus',
  'recommendation=advance',
  'recommendation=hold',
  'recommendation=reject',
  'recommendation=advance,hold',
  'resume=processing',
  'resume=needs_review',
  'resume=cancelled',
  'resume=ready',
  'intake=resume_parsing',
  'intake=phone_parsing',
  'arriving=1',
  'assessed=1',
  `role=${ROLE}`,
  `role=${OTHER_ROLE}`,
  'ashby=active',
  'ashby=paused',
  'ashby=bogus',
  `job=${MAP_ENABLED}`,
  `job=${MAP_PAUSED}`,
  `job=${MAP_ARCHIVED}`,
  `job=${MAP_ENABLED}&ashby=paused`,
  'review=reviewed',
  'review=not_reviewed',
  'q=made',
  'q=up%202',
  'q=MADE.UP.1',
  'q=example.test',
  'q=zzz',
  'q=%25',
  'q=_',
  'q=m%C3%A1de%20%20up%2026',
  'q=1%202',
  'q=0000000003',
  'q=%2B91%2000000%2000025',
  'q=up%2025%2026',
  'sort=score',
  'sort=score&dir=asc',
  'sort=waiting',
  'sort=waiting&dir=asc',
  'sort=score&size=25&page=2',
  'sort=waiting&dir=asc&status=queued',
  'status=queued&review=not_reviewed',
  'status=screened&q=made',
  'assessed=1&sort=score&dir=asc',
  'ashby=active&review=not_reviewed&q=up',
  'arriving=1&sort=waiting',
  'resume=processing&intake=resume_parsing',
  'review=not_reviewed&sort=score',
  `job=${MAP_ENABLED}&q=made&review=not_reviewed`,
];

function legacyRows(role: Role): Candidate[] {
  return JSON.parse(readFileSync(resolve(API_FIXTURES, 'candidates-list-legacy', `${role}.json`), 'utf8')) as Candidate[];
}

function countBy(rows: readonly Candidate[], key: (c: Candidate) => string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of rows) {
    const k = key(c);
    if (k) out[k] = (out[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

interface OracleCase {
  name: string;
  role: Role;
  search: string;
  parsed: { filters: Required<CandidateFilters>; view: ReturnType<typeof parseCandidateListView> };
  page: { ids: string[]; total: number };
  facets: Record<string, unknown>;
  review_next: Array<{ current: string; next_id: string | null; others_not_reviewed: number }>;
}

/** What the Candidates page shows for this role and address, computed the page's way. */
function oracle(role: Role, search: string): OracleCase {
  const params = new URLSearchParams(search);
  const filters = parseCandidateFilters(params);
  const view = parseCandidateListView(params);
  // The legacy list is filtered by role in the API (`role_id`); every other filter in the page.
  const raw = legacyRows(role).filter((c) => !filters.roleId || c.role_id === filters.roleId);
  const roleById = new Map<string, FilterableRole>();
  // The rows carry ashby_job_status (the API read the links in full), so the scope is per candidate.
  const jobScoped = filters.jobId ? raw.filter((c) => c.ashby_job_id === filters.jobId) : raw;
  const candidates = filters.jobState
    ? jobScoped.filter((c) => candidateMatchesJobState(c, filters.jobState!, true, roleById))
    : jobScoped;
  const review = filters.review ?? null;
  const visible = candidates.filter((c) => matchesCandidateFilters(c, { ...filters, review }) && matchesCandidateSearch(c, filters.query));
  const ordered = orderCandidates(visible, view, {
    keepArrivals: filters.arriving || filters.resumeReview.length > 0 || filters.query !== '',
  });
  const reviewBase = candidates.filter((c) => matchesCandidateFilters(c, { ...filters, review: null }) && matchesCandidateSearch(c, filters.query));
  const arrivals = visible.filter(isInFlightShell);
  const oldest = arrivals.reduce<string | null>((o, c) => (o === null || c.created_at < o ? c.created_at : o), null);
  const queue = reviewQueueOf(ordered);

  // The candidates the walk can start from: the list's first two and every not-reviewed one (the page
  // a reviewer opens from the list), a candidate this interviewer cannot see, and no candidate at all
  // (both start at the top). A visible candidate the filters leave out is not one: the server reads its
  // place in the order (it may have just been marked), where the handed-over list had it too.
  const currents = [
    ...ordered.slice(0, 2).map((c) => c.id),
    ...queue.open,
    ...(role === 'interviewer' ? [cid(22)] : []),
    NOT_A_CANDIDATE,
  ].filter((id, i, all) => all.indexOf(id) === i);

  return {
    name: `${role} ?${search}`,
    role,
    search,
    parsed: { filters: { ...filters, review }, view },
    page: { ids: ordered.slice((view.page - 1) * view.size, view.page * view.size).map((c) => c.id), total: visible.length },
    facets: {
      total: candidates.length,
      status: countBy(candidates, (c) => candidateStatusKey(c)),
      recommendation: countBy(candidates, (c) => c.latest_recommendation),
      resume_review: countBy(candidates, (c) => c.resume_review),
      intake_type: countBy(candidates, (c) => c.intake_type),
      assessed_total: candidates.filter((c) => Boolean(c.latest_recommendation)).length,
      job_state: {
        all: jobScoped.length,
        active: jobScoped.filter((c) => candidateMatchesJobState(c, 'active', true, roleById)).length,
        paused: jobScoped.filter((c) => candidateMatchesJobState(c, 'paused', true, roleById)).length,
      },
      review: {
        all: reviewBase.length,
        not_reviewed: reviewBase.filter((c) => c.review_state === 'not_reviewed').length,
        reviewed: reviewBase.filter((c) => c.review_state === 'reviewed').length,
      },
      visible: visible.length,
      arriving: { count: arrivals.length, oldest_created_at: oldest },
      phone_progress_unknown: anyPhoneProgressUnknown(candidates),
      phone_searchable: candidates.some((c) => Boolean(c.phone_e164)),
    },
    review_next: currents.map((current) => ({
      current,
      next_id: nextNotReviewed(queue, current),
      others_not_reviewed: othersNotReviewed(queue, current).count,
    })),
  };
}

function allCases(): OracleCase[] {
  return ROLES.flatMap((role) => ADDRESSES.map((search) => oracle(role, search)));
}

describe('the server-side Candidates list oracle (computed by the page\'s own functions)', () => {
  it('reads the legacy answers it is computed from, and the interviewer sees only their own', () => {
    for (const role of ROLES) expect(legacyRows(role).length).toBeGreaterThan(20);
    expect(legacyRows('interviewer').every((c) => (c as Candidate & { owner_id?: string }).owner_id === OWNER)).toBe(true);
    expect(legacyRows('viewer').every((c) => c.phone_e164 === null && c.phone_state_reason === null)).toBe(true);
  });

  it('covers every filter value, a sort in each direction, each page size and the review walk', () => {
    const cases = allCases();
    expect(cases.length).toBe(ROLES.length * ADDRESSES.length);
    // Each case is about something: most filters select a non-empty, non-total set for some role.
    const nonTrivial = cases.filter((c) => c.page.total > 0 && c.page.total < (c.facets.total as number));
    expect(nonTrivial.length).toBeGreaterThan(cases.length / 2);
    expect(cases.some((c) => c.review_next.some((r) => r.next_id !== null))).toBe(true);
    expect(cases.some((c) => c.review_next.some((r) => r.next_id === null))).toBe(true);
  });

  it('matches the recorded oracle file (UPDATE_CANDIDATE_LIST_ORACLE=1 rewrites it)', () => {
    // One case per line, so a change reads as the cases it changed.
    const text = `{"version":1,"cases":[\n${allCases().map((c) => JSON.stringify(c)).join(',\n')}\n]}\n`;
    if (process.env.UPDATE_CANDIDATE_LIST_ORACLE === '1') {
      mkdirSync(dirname(CASES_FILE), { recursive: true });
      writeFileSync(CASES_FILE, text, 'utf8');
    }
    expect(readFileSync(CASES_FILE, 'utf8')).toBe(text);
  });
});
