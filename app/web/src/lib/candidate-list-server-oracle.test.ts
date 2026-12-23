import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Candidate, CandidateRubric, RubricMetric } from '../types';
import {
  isInFlightShell,
  matchesCandidateFilters,
  orderCandidates,
  parseCandidateFilters,
  parseCandidateListView,
  taDecisionCounts,
  type CandidateFilters,
} from '../components/talent/candidateFilters';
import { matchesCandidateSearch } from '../components/talent/candidateSearch';
import {
  earlierDefinitionCount,
  offeredRubricMetrics,
  pruneRubricSelection,
  rubricLevelCounts,
  rubricScopeOf,
  rubricScoredCount,
} from '../components/talent/rubricFilter';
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
 * counts over every other filter and the search; arrivals over the visible rows; the Rubric group,
 * rubricGroup: rubricLevelCounts, rubricScoredCount and earlierDefinitionCount over
 * offeredRubricMetrics, and the ticks pruned to the offered metrics; the TA group, taDecisionCounts over
 * the scoped set the recommendation filter keeps), over the legacy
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
const MAP_DRIFT = '0c000000-0000-4000-8000-000000000003';
const MAP_ARCHIVED = '0c000000-0000-4000-8000-000000000004';
const NOT_A_CANDIDATE = '0d000000-0000-4000-8000-000000000999';
/**
 * The jobs the page's job filter offers (GET /api/candidates/ashby-jobs: not archived, a known status;
 * for an interviewer only the mappings they own, which in the fixture are all three). A job the page
 * does not offer (archived, an unknown status) filters nothing: the page drops it from its address.
 */
const OFFERED_JOBS: readonly string[] = [MAP_ENABLED, MAP_PAUSED, MAP_DRIFT];

/**
 * THE RUBRIC (0194). The agent of the Live and Paused jobs (ROLE) has a scorecard in two versions:
 * version 1 rated communication under an EARLIER definition and stability; version 2 (active) rates
 * communication (CURRENT definition) and compensation_fit, so stability is retired. The Out-of-sync
 * job's agent (OTHER_ROLE) has no scorecard. A definition's fingerprint is 0183's rubric_metric_def:
 * md5 of the normalised instruction, a newline and the rubric's jsonb text, first 12 hex digits. The API
 * seeds exactly these versions into the SQL test and checks every fingerprint there.
 */
const LEVELS = (tag: string): Record<string, string> => ({
  '1': `Poor ${tag}.`, '2': `Average ${tag}.`, '3': `Good ${tag}.`, '4': `Excellent ${tag}.`,
});
interface MetricDefinition { instruction: string; rubric: Record<string, string> }
const DEFINITIONS: Record<'communication_earlier' | 'communication' | 'compensation_fit' | 'stability' | 'stability_earlier', MetricDefinition> = {
  communication_earlier: { instruction: 'Rate how clearly the candidate communicates (earlier wording).', rubric: LEVELS('communication, earlier') },
  communication: { instruction: 'Rate how clearly the candidate communicates.', rubric: LEVELS('communication') },
  compensation_fit: { instruction: 'Rate how well the expected pay fits the role.', rubric: LEVELS('compensation fit') },
  stability: { instruction: 'Rate how long the candidate stayed in past roles.', rubric: LEVELS('stability') },
  // A wording of stability no seeded version has: a rating under it is under an EARLIER definition.
  stability_earlier: { instruction: 'Rate how long the candidate stayed in past roles (first wording).', rubric: LEVELS('stability, first') },
};
/** jsonb's text of a flat object of strings: keys by length then bytes, `"k": "v"` joined by `, `. */
function jsonbText(value: Record<string, string>): string {
  const keys = Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}: ${JSON.stringify(value[k])}`).join(', ')}}`;
}
function fingerprint(d: MetricDefinition): string {
  const instruction = d.instruction.replace(/\s+/g, ' ').trim();
  return createHash('md5').update(`${instruction}\n${jsonbText(d.rubric)}`, 'utf8').digest('hex').slice(0, 12);
}
const DEF = Object.fromEntries(Object.entries(DEFINITIONS).map(([k, d]) => [k, fingerprint(d)])) as Record<keyof typeof DEFINITIONS, string>;
const vmid = (i: number) => `0e900000-0000-4000-8000-${String(i).padStart(12, '0')}`;
/** The scorecard versions the API seeds (version-metric ids, keys, names, weights, order, definition). */
export const RUBRIC_SETUP = {
  agent_role: ROLE,
  other_role: OTHER_ROLE,
  job_roles: { [MAP_ENABLED]: ROLE, [MAP_PAUSED]: ROLE, [MAP_DRIFT]: OTHER_ROLE } as Record<string, string>,
  versions: [
    { id: vmid(1), version: 1, active: false, metrics: [
      { id: vmid(11), key: 'communication', name: 'Communication', bps: 5000, ord: 0, def: DEF.communication_earlier, ...DEFINITIONS.communication_earlier },
      { id: vmid(12), key: 'stability', name: 'Stability', bps: 5000, ord: 1, def: DEF.stability, ...DEFINITIONS.stability },
    ] },
    { id: vmid(2), version: 2, active: true, metrics: [
      { id: vmid(21), key: 'communication', name: 'Communication', bps: 6000, ord: 0, def: DEF.communication, ...DEFINITIONS.communication },
      { id: vmid(22), key: 'compensation_fit', name: 'Compensation fit', bps: 4000, ord: 1, def: DEF.compensation_fit, ...DEFINITIONS.compensation_fit },
    ] },
  ],
};
/** What GET /api/candidates/ashby-jobs carries as the agent's `rubric_metrics` (role_rubric_metrics, 0183). */
const AGENT_METRICS: RubricMetric[] = [
  { key: 'communication', name: 'Communication', weight_pct: 60, retired: false, def: DEF.communication },
  { key: 'compensation_fit', name: 'Compensation fit', weight_pct: 40, retired: false, def: DEF.compensation_fit },
  { key: 'stability', name: 'Stability', weight_pct: 50, retired: true, def: DEF.stability },
];
/** The jobs the page offers, with their agent and its metrics (an agent with no scorecard: none). */
const JOB_RUBRIC: Record<string, { roleId: string; metrics: RubricMetric[] }> = {
  [MAP_ENABLED]: { roleId: ROLE, metrics: AGENT_METRICS },
  [MAP_PAUSED]: { roleId: ROLE, metrics: AGENT_METRICS },
  [MAP_DRIFT]: { roleId: OTHER_ROLE, metrics: [] },
};

const rated = (role: string, ratings: Record<string, [1 | 2 | 3 | 4 | null, string]>): CandidateRubric => ({ role_id: role, ratings });
/**
 * RUBRIC CANDIDATES, for the rubric cases: copies of fixture candidates (their legacy row and facts), with
 * a new id, name, email and time, put on a job and given ratings. The API seeds the same copies.
 *   1, 2, 3, 5: from 17 (screened, not reviewed, on the Live job): current ratings; a null level; an
 *     EARLIER definition; ANOTHER ROLE's rubric. 4: from 22 (another owner), with a retired metric's
 *     rating, so an interviewer's scope has none. 6: from 11 (decision-blocked: no rubric). 7: from 9
 *     (reviewed). 8: from 4, on the Out-of-sync job (an agent with no rubric). 9: from 17 on the Paused job.
 */
export const RUBRIC_CANDIDATES: ReadonlyArray<{
  id: string; from: number; name: string; email: string; created_at: string; job: string; job_status: string; rubric: CandidateRubric | null;
}> = [
  { id: rid(1), from: 17, job: MAP_ENABLED, job_status: 'enabled', rubric: rated(ROLE, { communication: [4, DEF.communication], compensation_fit: [3, DEF.compensation_fit] }) },
  { id: rid(2), from: 17, job: MAP_ENABLED, job_status: 'enabled', rubric: rated(ROLE, { communication: [3, DEF.communication], compensation_fit: [null, DEF.compensation_fit] }) },
  { id: rid(3), from: 17, job: MAP_ENABLED, job_status: 'enabled', rubric: rated(ROLE, { communication: [3, DEF.communication_earlier], compensation_fit: [2, DEF.compensation_fit] }) },
  { id: rid(4), from: 22, job: MAP_ENABLED, job_status: 'enabled', rubric: rated(ROLE, { communication: [2, DEF.communication], stability: [4, DEF.stability] }) },
  { id: rid(5), from: 17, job: MAP_ENABLED, job_status: 'enabled', rubric: rated(OTHER_ROLE, { communication: [4, DEF.communication] }) },
  { id: rid(6), from: 11, job: MAP_ENABLED, job_status: 'enabled', rubric: null },
  { id: rid(7), from: 9, job: MAP_ENABLED, job_status: 'enabled', rubric: rated(ROLE, { communication: [1, DEF.communication], compensation_fit: [4, DEF.compensation_fit] }) },
  { id: rid(8), from: 4, job: MAP_DRIFT, job_status: 'drift', rubric: rated(ROLE, { communication: [3, DEF.communication] }) },
  { id: rid(9), from: 17, job: MAP_PAUSED, job_status: 'paused', rubric: rated(ROLE, { stability: [2, DEF.stability] }) },
  // 10: a rating under an EARLIER definition of the RETIRED metric: counted as earlier only where stability
  // is offered (the admin's scope, by candidate 4's rating), never in the interviewer's, where it is not.
  { id: rid(10), from: 17, job: MAP_ENABLED, job_status: 'enabled', rubric: rated(ROLE, { stability: [3, DEF.stability_earlier] }) },
  // 11: an EARLIER definition with a null level: never counted as earlier.
  { id: rid(11), from: 17, job: MAP_ENABLED, job_status: 'enabled', rubric: rated(ROLE, { communication: [null, DEF.communication_earlier] }) },
].map((x, i) => ({ ...x, name: `Rubric Extra ${i + 1}`, email: `rubric.extra.${i + 1}@example.test`, created_at: `2026-11-20T15:${String(10 + i).padStart(2, '0')}:00.000Z` }));
function rid(i: number): string {
  return `0d000000-0000-4000-8000-${String(200 + i).padStart(12, '0')}`;
}

/** The addresses run over the fixture plus RUBRIC_CANDIDATES. */
const RUBRIC_ADDRESSES: readonly string[] = [
  `job=${MAP_ENABLED}`,
  `job=${MAP_ENABLED}&rubric=communication:3.4`,
  `job=${MAP_ENABLED}&rubric=communication:3.4;compensation_fit:3.4`,
  `job=${MAP_ENABLED}&rubric=compensation_fit:1.2.3.4`,
  `job=${MAP_ENABLED}&rubric=stability:4`,
  `job=${MAP_ENABLED}&rubric=objection_handling:1`,
  `job=${MAP_ENABLED}&rubric=communication:9;bad;compensation_fit:4`,
  'rubric=communication:3',
  `job=${MAP_DRIFT}&rubric=communication:3`,
  `job=${MAP_PAUSED}`,
  `job=${MAP_PAUSED}&rubric=stability:2`,
  `job=${MAP_ENABLED}&rubric=communication:3.4&status=screened`,
  `job=${MAP_ENABLED}&rubric=communication:1.2.3.4&review=not_reviewed`,
  `job=${MAP_ENABLED}&rubric=communication:4&review=reviewed`,
  `job=${MAP_ENABLED}&rubric=communication:2.3.4&sort=score&dir=asc`,
  `job=${MAP_ENABLED}&rubric=communication:1.2.3.4&sort=date`,
  `job=${MAP_ENABLED}&rubric=communication:3.4&q=extra`,
  `job=${MAP_ENABLED}&rubric=compensation_fit:3.4&ashby=active`,
  `job=${MAP_ENABLED}&rubric=compensation_fit:4&size=25&page=2`,
];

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
  // The Date sort over two candidates added at the same instant: the order's last tie, both ways.
  'sort=date',
  'sort=date&dir=asc',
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
  'sort=date',
  'sort=date&dir=asc',
  // The Date column's old sort name: read as no sort, as any unknown value.
  'sort=waiting',
  'sort=score&size=25&page=2',
  'sort=date&dir=asc&status=queued',
  'status=queued&review=not_reviewed',
  'status=screened&q=made',
  'assessed=1&sort=score&dir=asc',
  'ashby=active&review=not_reviewed&q=up',
  'arriving=1&sort=date',
  'resume=processing&intake=resume_parsing',
  'review=not_reviewed&sort=score',
  `job=${MAP_ENABLED}&q=made&review=not_reviewed`,
  // Combinations the review asked for.
  'q=made&sort=score&dir=asc',
  'q=up&sort=date',
  'q=up&sort=score&size=25',
  'arriving=1&q=up',
  'arriving=1&q=example',
  'status=queued,screened&sort=score',
  'status=new,queued,phone_failed&sort=date&dir=asc',
  `role=${ROLE}&job=${MAP_ENABLED}`,
  `role=${ROLE}&job=${MAP_PAUSED}&ashby=paused`,
  'page=9',
  'size=25&page=4',
  'status=rejected&review=not_reviewed',
  'job=0c000000-0000-4000-8000-000000000005',
  // 0198 the TA decision: each value, two at once, an unknown value, with the recommendation filter (the
  // TA group then counts only the ticked one), with status, a job, a search, a sort and the review filter.
  'ta=accepted',
  'ta=rejected',
  'ta=pending',
  'ta=accepted,pending',
  'ta=bogus',
  'ta=pending,bogus',
  'ta=pending&recommendation=advance',
  'ta=pending&recommendation=hold',
  'ta=rejected&recommendation=advance',
  'recommendation=hold&ta=accepted,rejected,pending',
  'ta=rejected&status=screening',
  `ta=accepted&job=${MAP_PAUSED}`,
  `ta=pending&job=${MAP_ENABLED}`,
  'ta=pending&q=made',
  'ta=accepted,pending&sort=score&dir=asc',
  'ta=accepted,pending,rejected&review=not_reviewed',
];

type Group = 'base' | 'extra' | 'rubric';

function legacyRows(role: Role, group: Group | boolean = 'base'): Candidate[] {
  const rows = JSON.parse(readFileSync(resolve(API_FIXTURES, 'candidates-list-legacy', `${role}.json`), 'utf8')) as Candidate[];
  const g: Group = group === true ? 'extra' : group === false ? 'base' : group;
  if (g === 'base') return rows;
  const owners = new Map((JSON.parse(readFileSync(resolve(API_FIXTURES, 'candidates-list-legacy', 'admin.json'), 'utf8')) as Array<Candidate & { owner_id?: string }>)
    .map((r) => [r.id, r.owner_id]));
  type Copy = (typeof EXTRA_CANDIDATES)[number] & Partial<Pick<(typeof RUBRIC_CANDIDATES)[number], 'job' | 'job_status' | 'rubric'>>;
  const sources: readonly Copy[] = g === 'extra' ? EXTRA_CANDIDATES : RUBRIC_CANDIDATES;
  const copies = sources.flatMap((x) => {
    const base = rows.find((r) => r.id === cid(x.from));
    // A copy of a candidate this role cannot see (another owner's, for an interviewer) is not seen either.
    if (!base) {
      if (role === 'interviewer' && owners.get(cid(x.from)) !== OWNER) return [];
      throw new Error(`no fixture candidate ${x.from} for ${role}`);
    }
    const copy = { ...base, id: x.id, name: x.name, email: x.email, created_at: x.created_at };
    if (x.job !== undefined) Object.assign(copy, { ashby_job_id: x.job, ashby_job_status: x.job_status, rubric: x.rubric });
    return [copy];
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
  /** 'base': the fixture; 'extra': plus EXTRA_CANDIDATES; 'rubric': plus RUBRIC_CANDIDATES. */
  group: Group;
  search: string;
  // `rubric` and `taDecisions` are always present (empty when nothing is ticked): the server reads them
  // (0194, 0198).
  parsed: { filters: Required<Omit<CandidateFilters, OutOfOracle>>; view: ReturnType<typeof parseCandidateListView> };
  page: { ids: string[]; total: number };
  facets: Record<string, unknown>;
  review_next: Array<{ current: string; next_id: string | null; others_not_reviewed: number; current_open: boolean }>;
}

/**
 * The candidate groups and the two date filters (2026-12-16), the lead type (0218), the bucket (0227,
 * it needs bucket membership) and the review priority (0244, it needs the priority table) are not in this
 * oracle yet: its addresses carry none of them, and the cases file keeps its shape. `ashby=` is no longer read by the page (the
 * Active / Paused box is gone), but the API still applies it for older tabs, so the oracle reads it here
 * as the API does.
 */
type OutOfOracle = 'groups' | 'added' | 'scored' | 'lead' | 'bucket' | 'taPriorities';
function parseOracleFilters(params: URLSearchParams): Omit<CandidateFilters, OutOfOracle> {
  const { groups: _g, added: _a, scored: _s, lead: _l, bucket: _b, taPriorities: _p, ...rest } = parseCandidateFilters(params);
  const ashby = params.get('ashby');
  return { ...rest, jobState: ashby === 'active' || ashby === 'paused' ? ashby : null };
}

/** What the Candidates page shows for this role and address, computed the page's way. */
/** CandidatesPage.tsx rubricGroup: the group over the scoped set, or null (no job, or no rubric). */
function rubricGroupOf(jobId: string | null, candidates: readonly Candidate[]) {
  const job = jobId ? JOB_RUBRIC[jobId] : undefined;
  if (!job || job.metrics.length === 0) return null;
  const scope = rubricScopeOf(job.roleId, job.metrics);
  const keys = job.metrics.map((m) => m.key);
  const counts = rubricLevelCounts(candidates, keys, scope);
  const offered = offeredRubricMetrics(job.metrics, candidates, job.roleId);
  return {
    role_id: job.roleId,
    rated_total: rubricScoredCount(candidates, job.roleId),
    earlier_version: earlierDefinitionCount(candidates, offered.map((m) => m.key), scope),
    metrics: keys.map((key) => ({ key, counts: counts.get(key) ?? [0, 0, 0, 0] })),
  };
}

function oracle(role: Role, search: string, group: Group = 'base'): OracleCase {
  const params = new URLSearchParams(search);
  const parsedFilters = parseOracleFilters(params);
  // The page applies a job only when its job filter offers it (CandidatesPage.tsx `selectedJob`).
  const filters = { ...parsedFilters, jobId: parsedFilters.jobId && OFFERED_JOBS.includes(parsedFilters.jobId) ? parsedFilters.jobId : null };
  const view = parseCandidateListView(params);
  // The legacy list is filtered by role in the API (`role_id`); every other filter in the page.
  const raw = legacyRows(role, group).filter((c) => !filters.roleId || c.role_id === filters.roleId);
  const roleById = new Map<string, FilterableRole>();
  // The rows carry ashby_job_status (the API read the links in full), so the scope is per candidate.
  const jobScoped = filters.jobId ? raw.filter((c) => c.ashby_job_id === filters.jobId) : raw;
  const candidates = filters.jobState
    ? jobScoped.filter((c) => candidateMatchesJobState(c, filters.jobState!, true, roleById))
    : jobScoped;
  const review = filters.review ?? null;
  // The rubric (CandidatesPage.tsx): the job's agent and its metrics; the ticks pruned to the metrics the
  // group offers over this scope; no job, or an agent with no rubric, no ticks at all.
  const job = filters.jobId ? JOB_RUBRIC[filters.jobId] : undefined;
  const rubricScope = job && job.metrics.length > 0 ? rubricScopeOf(job.roleId, job.metrics) : null;
  const offered = rubricScope && job ? offeredRubricMetrics(job.metrics, candidates, job.roleId) : [];
  const rubric = rubricScope ? pruneRubricSelection(filters.rubric ?? [], offered) : [];
  const applied = { ...filters, rubric };
  // The rows carry `ta_decision` (the legacy answers are recorded with the switch on), so a TA tick applies.
  const context = { rubricScope, taAvailable: true };
  const visible = candidates.filter((c) => matchesCandidateFilters(c, { ...applied, review }, context) && matchesCandidateSearch(c, filters.query));
  const ordered = orderCandidates(visible, view, {
    keepArrivals: filters.arriving || filters.resumeReview.length > 0 || filters.query !== '',
  });
  const reviewBase = candidates.filter((c) => matchesCandidateFilters(c, { ...applied, review: null }, context) && matchesCandidateSearch(c, filters.query));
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
    name: `${group === 'base' ? '' : `${group} `}${role} ?${search}`,
    role,
    group,
    search,
    // The address as the page reads it (the job as written; the rubric ticks as written); what the page
    // applies is in the answers.
    parsed: { filters: { ...parsedFilters, review, rubric: parsedFilters.rubric ?? [], taDecisions: parsedFilters.taDecisions ?? [] }, view },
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
      rubric: rubricGroupOf(filters.jobId, candidates),
      ta_decision: taDecisionCounts(candidates, filters.recommendations),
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
    ...ROLES.flatMap((role) => RUBRIC_ADDRESSES.map((search) => oracle(role, search, 'rubric'))),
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
    expect(cases.length).toBe(ROLES.length * (ADDRESSES.length + EXTRA_ADDRESSES.length + RUBRIC_ADDRESSES.length));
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

  it('the rubric cases are about something: ticks that narrow, earlier definitions, a dropped retired tick', () => {
    const rubric = allCases().filter((c) => c.group === 'rubric');
    const byName = new Map(rubric.map((c) => [c.name, c]));
    const all = byName.get(`rubric admin ?job=${MAP_ENABLED}`)!;
    const ticked = byName.get(`rubric admin ?job=${MAP_ENABLED}&rubric=communication:3.4`)!;
    expect(ticked.page.total).toBeGreaterThan(0);
    expect(ticked.page.total).toBeLessThan(all.page.total);
    expect((all.facets.rubric as { earlier_version: number }).earlier_version).toBeGreaterThan(0);
    // Stability (retired) is offered to the admin (candidate 4's rating) but not to the interviewer, whose
    // scope does not hold candidate 4: the tick narrows one list and is dropped from the other.
    const adminStab = byName.get(`rubric admin ?job=${MAP_ENABLED}&rubric=stability:4`)!;
    const intStab = byName.get(`rubric interviewer ?job=${MAP_ENABLED}&rubric=stability:4`)!;
    expect(adminStab.page.total).toBe(1);
    expect(intStab.page.total).toBe(byName.get(`rubric interviewer ?job=${MAP_ENABLED}`)!.page.total);
    expect(byName.get(`rubric admin ?job=${MAP_DRIFT}&rubric=communication:3`)!.facets.rubric).toBeNull();
    expect(rubric.some((c) => c.review_next.some((r) => r.next_id !== null))).toBe(true);
    // Every definition differs from the others.
    expect(new Set(Object.values(DEF)).size).toBe(5);
    // The two gaps: candidate 10's earlier stability rating counts for the admin (stability offered there)
    // and not for the interviewer (not offered); candidate 11's null-level earlier rating never counts.
    const earlier = (c: OracleCase) => (c.facets.rubric as { earlier_version: number }).earlier_version;
    expect(earlier(all)).toBe(2); // 3 (communication, earlier) and 10 (stability, earlier)
    expect(earlier(byName.get(`rubric interviewer ?job=${MAP_ENABLED}`)!)).toBe(1); // 3 only
  });

  it('the TA cases are about something: each value narrows, the filter ANDs with the recommendation, the four add up', () => {
    const base = allCases().filter((c) => c.group === 'base');
    const byName = new Map(base.map((c) => [c.name, c]));
    type Ta = Record<'advance' | 'hold' | 'reject', Record<'accepted' | 'rejected' | 'pending' | 'untracked', number>>;
    for (const role of ROLES) {
      const all = byName.get(`${role} ?`)!;
      for (const value of ['accepted', 'rejected', 'pending']) {
        const one = byName.get(`${role} ?ta=${value}`)!;
        expect(one.page.total, `${role} ${value}`).toBeGreaterThan(0);
        expect(one.page.total, `${role} ${value}`).toBeLessThan(all.page.total);
      }
      // An unknown value is dropped, as the page drops it: the list is the whole list.
      expect(byName.get(`${role} ?ta=bogus`)!.page.total).toBe(all.page.total);
      // The sum property: per recommendation the three decisions and the untracked add up to its count.
      const ta = all.facets.ta_decision as Ta;
      const rec = all.facets.recommendation as Record<string, number>;
      for (const r of ['advance', 'hold', 'reject'] as const) {
        const g = ta[r];
        expect(g.accepted + g.rejected + g.pending + g.untracked, `${role} ${r}`).toBe(rec[r] ?? 0);
      }
      expect(Object.values(ta).some((g) => g.untracked > 0), role).toBe(true);
      // AND with the recommendation: TA pending under Select is fewer than TA pending under all.
      const pendingAdvance = byName.get(`${role} ?ta=pending&recommendation=advance`)!;
      expect(pendingAdvance.page.total).toBeGreaterThan(0);
      expect(pendingAdvance.page.total).toBeLessThan(byName.get(`${role} ?ta=pending`)!.page.total);
      // The group counts only the ticked recommendation.
      const g = pendingAdvance.facets.ta_decision as Ta;
      expect(g.hold).toEqual({ accepted: 0, rejected: 0, pending: 0, untracked: 0 });
      expect(g.advance).toEqual(ta.advance);
    }
  });

  it('matches the recorded oracle file (UPDATE_CANDIDATE_LIST_ORACLE=1 rewrites it)', () => {
    // One case per line, so a change reads as the cases it changed.
    const extra = JSON.stringify(EXTRA_CANDIDATES);
    const dashboards = JSON.stringify(dashboardCases());
    const rubricSetup = JSON.stringify(RUBRIC_SETUP);
    const rubricCandidates = JSON.stringify(RUBRIC_CANDIDATES);
    const text = `{"version":4,"extra_candidates":${extra},"rubric_setup":${rubricSetup},"rubric_candidates":${rubricCandidates},"dashboards":${dashboards},"cases":[\n${allCases().map((c) => JSON.stringify(c)).join(',\n')}\n]}\n`;
    if (process.env.UPDATE_CANDIDATE_LIST_ORACLE === '1') {
      mkdirSync(dirname(CASES_FILE), { recursive: true });
      writeFileSync(CASES_FILE, text, 'utf8');
    }
    expect(readFileSync(CASES_FILE, 'utf8')).toBe(text);
  });
});
