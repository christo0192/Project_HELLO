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
import { countPerDay } from '../components/charts/dates';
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
/**
 * The jobs the page's job filter offers (GET /api/candidates/ashby-jobs: not archived, a known status;
 * for an interviewer only the mappings they own, which in the fixture are all three). A job the page
 * does not offer (archived, an unknown status) filters nothing: the page drops it from its address.
 */
const OFFERED_JOBS: readonly string[] = [MAP_ENABLED, MAP_PAUSED, '0c000000-0000-4000-8000-000000000003'];

/**
 * EXTRA CANDIDATES, for the search folding and the order's last ties: names in Devanagari, with a
 * combining mark, and with letters that have no decomposition (ł, ø, æ, ß), plus two with equal scores
 * and equal created_at. Each is a copy of a fixture candidate's legacy row with a new id, name, email and
 * created_at, so it carries that candidate's facts; the API seeds the same copies into the SQL test for
 * the EXTRA addresses only.
 */
export const EXTRA_CANDIDATES: ReadonlyArray<{ id: string; from: number; name: string; email: string; created_at: string }> = [
  { id: xid(1), from: 0, name: 'प्रिया शर्मा', email: 'extra.1@example.test', created_at: '2026-11-20T15:01:00.000Z' },
  { id: xid(2), from: 0, name: 'Jose\u0301 Rami\u0301rez', email: 'extra.2@example.test', created_at: '2026-11-20T15:02:00.000Z' },
  { id: xid(3), from: 0, name: 'Łukasz Nowak', email: 'extra.3@example.test', created_at: '2026-11-20T15:03:00.000Z' },
  { id: xid(4), from: 0, name: 'Søren Ærø', email: 'extra.4@example.test', created_at: '2026-11-20T15:04:00.000Z' },
  { id: xid(5), from: 0, name: 'Anna Strauß', email: 'extra.5@example.test', created_at: '2026-11-20T15:05:00.000Z' },
  { id: xid(6), from: 9, name: 'Tie Score One', email: 'tie.x6@example.test', created_at: '2026-11-20T15:06:00.000Z' },
  { id: xid(7), from: 9, name: 'Tie Score Two', email: 'tie.x7@example.test', created_at: '2026-11-20T15:06:00.000Z' },
];
function xid(i: number): string {
  return `0d000000-0000-4000-8000-${String(100 + i).padStart(12, '0')}`;
}

/** The addresses run over the fixture plus EXTRA_CANDIDATES. */
const EXTRA_ADDRESSES: readonly string[] = [
  'q=%E0%A4%AA%E0%A5%8D%E0%A4%B0%E0%A4%BF%E0%A4%AF%E0%A4%BE',
  'q=%E0%A4%AA%E0%A5%8D%E0%A4%B0',
  'q=%E0%A4%B6%E0%A4%B0%E0%A5%8D%E0%A4%AE%E0%A4%BE',
  'q=jose',
  'q=jos%C3%A9',
  'q=ramirez',
  'q=lukasz',
  'q=%C5%82ukasz',
  'q=soren',
  'q=s%C3%B8ren',
  'q=aero',
  'q=strauss',
  'q=strau%C3%9F',
  'sort=score',
  'sort=score&dir=asc',
  'sort=score&size=25&page=2',
];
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
  // Combinations the review asked for.
  'q=made&sort=score&dir=asc',
  'q=up&sort=waiting',
  'q=up&sort=score&size=25',
  'arriving=1&q=up',
  'arriving=1&q=example',
  'status=queued,screened&sort=score',
  'status=new,queued,phone_failed&sort=waiting&dir=asc',
  `role=${ROLE}&job=${MAP_ENABLED}`,
  `role=${ROLE}&job=${MAP_PAUSED}&ashby=paused`,
  'page=9',
  'size=25&page=4',
  'status=rejected&review=not_reviewed',
  'job=0c000000-0000-4000-8000-000000000005',
];

function legacyRows(role: Role, extra = false): Candidate[] {
  const rows = JSON.parse(readFileSync(resolve(API_FIXTURES, 'candidates-list-legacy', `${role}.json`), 'utf8')) as Candidate[];
  if (!extra) return rows;
  const copies = EXTRA_CANDIDATES.map((x) => {
    const base = rows.find((r) => r.id === cid(x.from));
    if (!base) throw new Error(`no fixture candidate ${x.from} for ${role}`);
    return { ...base, id: x.id, name: x.name, email: x.email, created_at: x.created_at };
  });
  // The legacy list's order: created_at DESC, then id ASC.
  return [...rows, ...copies].sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : a.created_at < b.created_at ? 1 : -1));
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
  /** 'base': the fixture; 'extra': the fixture plus EXTRA_CANDIDATES. */
  group: 'base' | 'extra';
  search: string;
  // `rubric` (0183) is left out: the server-side list does not read it (it answers 422 for it), so the
  // oracle's addresses never carry it.
  parsed: { filters: Required<Omit<CandidateFilters, 'rubric'>>; view: ReturnType<typeof parseCandidateListView> };
  page: { ids: string[]; total: number };
  facets: Record<string, unknown>;
  review_next: Array<{ current: string; next_id: string | null; others_not_reviewed: number; current_open: boolean }>;
}

/** What the Candidates page shows for this role and address, computed the page's way. */
function oracle(role: Role, search: string, group: 'base' | 'extra' = 'base'): OracleCase {
  const params = new URLSearchParams(search);
  const parsedFilters = parseCandidateFilters(params);
  // The page applies a job only when its job filter offers it (CandidatesPage.tsx `selectedJob`).
  const filters = { ...parsedFilters, jobId: parsedFilters.jobId && OFFERED_JOBS.includes(parsedFilters.jobId) ? parsedFilters.jobId : null };
  const view = parseCandidateListView(params);
  // The legacy list is filtered by role in the API (`role_id`); every other filter in the page.
  const raw = legacyRows(role, group === 'extra').filter((c) => !filters.roleId || c.role_id === filters.roleId);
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
    name: `${group === 'extra' ? 'extra ' : ''}${role} ?${search}`,
    role,
    group,
    search,
    // The address as the page reads it (the job as written); the job the page applies is in the answers.
    parsed: { filters: { ...parsedFilters, review }, view },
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
      // Whether the current one is itself one of the list's not-reviewed rows (the page's words).
      current_open: queue.open.includes(current),
    })),
  };
}

/**
 * The Dashboard's figures the list download fed (DashboardPage.tsx): the candidates added per day
 * (countPerDay over the list, 14 UTC days ending today) and the phone-progress notice, for each role,
 * on a day whose window holds the fixture and on one whose window does not.
 */
const DASHBOARD_TODAYS = ['2026-11-25', '2026-11-20', '2026-12-20'] as const;

function dashboardCases() {
  return ROLES.flatMap((role) => DASHBOARD_TODAYS.map((today) => {
    const rows = legacyRows(role);
    const now = new Date(`${today}T23:59:00.000Z`);
    const values = countPerDay(rows, 14, now).map((d) => d.value);
    const days = values.map((_, i) => {
      const d = new Date(`${today}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() - (values.length - 1 - i));
      return d.toISOString().slice(0, 10);
    });
    return {
      role,
      today,
      added_per_day: days.map((day, i) => ({ day, count: values[i]! })),
      phone_progress_unknown: anyPhoneProgressUnknown(rows),
    };
  }));
}

function allCases(): OracleCase[] {
  return [
    ...ROLES.flatMap((role) => ADDRESSES.map((search) => oracle(role, search))),
    ...ROLES.flatMap((role) => EXTRA_ADDRESSES.map((search) => oracle(role, search, 'extra'))),
  ];
}

describe('the server-side Candidates list oracle (computed by the page\'s own functions)', () => {
  it('reads the legacy answers it is computed from, and the interviewer sees only their own', () => {
    for (const role of ROLES) expect(legacyRows(role).length).toBeGreaterThan(20);
    expect(legacyRows('interviewer').every((c) => (c as Candidate & { owner_id?: string }).owner_id === OWNER)).toBe(true);
    expect(legacyRows('viewer').every((c) => c.phone_e164 === null && c.phone_state_reason === null)).toBe(true);
  });

  it('covers every filter value, a sort in each direction, each page size and the review walk', () => {
    const cases = allCases();
    expect(cases.length).toBe(ROLES.length * (ADDRESSES.length + EXTRA_ADDRESSES.length));
    // Each case is about something: most filters select a non-empty, non-total set for some role.
    const nonTrivial = cases.filter((c) => c.page.total > 0 && c.page.total < (c.facets.total as number));
    expect(nonTrivial.length).toBeGreaterThan(cases.length / 2);
    expect(cases.some((c) => c.review_next.some((r) => r.next_id !== null))).toBe(true);
    expect(cases.some((c) => c.review_next.some((r) => r.next_id === null))).toBe(true);
    expect(cases.some((c) => c.review_next.some((r) => r.current_open))).toBe(true);
    // The added-per-day window: the fixture's day counted on one, nothing on another.
    const dash = dashboardCases();
    expect(dash.some((d) => d.added_per_day.some((x) => x.count > 0))).toBe(true);
    expect(dash.some((d) => d.added_per_day.every((x) => x.count === 0))).toBe(true);
    expect(dash.every((d) => d.added_per_day.length === 14 && d.added_per_day[13]!.day === d.today)).toBe(true);
  });

  it('matches the recorded oracle file (UPDATE_CANDIDATE_LIST_ORACLE=1 rewrites it)', () => {
    // One case per line, so a change reads as the cases it changed.
    const extra = JSON.stringify(EXTRA_CANDIDATES);
    const dashboards = JSON.stringify(dashboardCases());
    const text = `{"version":3,"extra_candidates":${extra},"dashboards":${dashboards},"cases":[\n${allCases().map((c) => JSON.stringify(c)).join(',\n')}\n]}\n`;
    if (process.env.UPDATE_CANDIDATE_LIST_ORACLE === '1') {
      mkdirSync(dirname(CASES_FILE), { recursive: true });
      writeFileSync(CASES_FILE, text, 'utf8');
    }
    expect(readFileSync(CASES_FILE, 'utf8')).toBe(text);
  });
});
