/**
 * M045 S10 parity: the server-side Candidates list means exactly what the page computes today.
 *
 * The chain, every link pinned:
 *   1. The legacy list's answer for the made-up 27-candidate fixture, per role, is pinned byte for
 *      byte (candidates-list-legacy-snapshot.test.ts, fixtures/candidates-list-legacy/*.json).
 *   2. The WEB computes, with the page's own functions, what the page shows for every case (every
 *      filter value, searches, sorts, page sizes, pages, roles): the page's rows and total, every
 *      count, and the "Next not reviewed" walk. It writes fixtures/candidate-list-server/cases.json and
 *      fails if that file differs (web/src/lib/candidate-list-server-oracle.test.ts).
 *   3. HERE: the API reads every case's address exactly as the page reads it (`parsed`), and builds
 *      the query object each SQL read takes. Then it renders app/supabase/tests/
 *      candidate_list_reads_assert.sql: the fixture seeded into candidates and candidate_list_facts
 *      (the facts computed by the read model's own refresher code from the same fixture), every case
 *      with its query object and the web's answers, and the assertions. The committed file must equal
 *      the rendering (UPDATE_CANDIDATE_LIST_SQL=1 rewrites it).
 *   4. CI's SQL harness (scripts/test-candidate-list-reads.sh; locally the PGlite harness) runs that
 *      file against the complete migration chain: the 0187 functions must answer every case exactly.
 *
 * So no copy of the page's logic is trusted: the expected answers come from the web's functions, and
 * the SQL answers are compared with them in Postgres.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { scaleDb as engine, type Row } from './support/scale-db.js';
import {
  FIXTURE_OTHER_OWNER, FIXTURE_OWNER, FIXTURE_REVIEWER, FIXTURE_ROLE, MAP_ARCHIVED, MAP_DRIFT, MAP_ENABLED, MAP_PAUSED,
  fcid, seedCandidateListFixture,
} from './support/candidate-list-fixture.js';
import { computeCandidateFacts } from '../lib/candidate-facts/compute.js';
import { factsVersion } from '../lib/candidate-facts/config.js';
import type { CandidateFactsRow } from '../lib/candidate-facts/facts.js';
import {
  buildCandidateListQuery,
  candidateListQuerySchema,
  parseCandidateListQuery,
  unsupportedListKeys,
  type CandidateListPrincipal,
} from '../lib/candidate-list-query.js';

vi.mock('../lib/supabase.js', async () => {
  const { scaleDb } = await import('./support/scale-db.js');
  return { supabase: scaleDb.client, RESUME_BUCKET: 'resumes_v2' };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_FILE = resolve(HERE, 'fixtures', 'candidate-list-server', 'cases.json');
const LEGACY_DIR = resolve(HERE, 'fixtures', 'candidates-list-legacy');
const SQL_FILE = resolve(HERE, '..', '..', '..', 'supabase', 'tests', 'candidate_list_reads_assert.sql');

type Role = 'admin' | 'viewer' | 'interviewer';
const PRINCIPALS: Record<Role, CandidateListPrincipal> = {
  admin: { id: '0a000000-0000-4000-8000-0000000000aa', appRole: 'admin' },
  viewer: { id: '0a000000-0000-4000-8000-0000000000bb', appRole: 'viewer' },
  interviewer: { id: FIXTURE_OWNER, appRole: 'interviewer' },
};
/**
 * The query object each role's SQL cases run with. The cases named `interviewer` are the ones the web computed for
 * a caller limited to their own candidates, with no phone number. Since M056 no staff role is limited, so the route
 * builds an interviewer the admin's query ('the principal, never the request' below); the SQL reads still take the
 * limit as arguments, and these cases keep proving them.
 */
function sqlQuery(role: Role, ...view: [Parameters<typeof buildCandidateListQuery>[1], Parameters<typeof buildCandidateListQuery>[2]]) {
  if (role !== 'interviewer') return buildCandidateListQuery(PRINCIPALS[role], ...view);
  return { ...buildCandidateListQuery({ id: FIXTURE_OWNER, appRole: 'viewer' }, ...view), owner_id: FIXTURE_OWNER, staff: true };
}
const NOT_A_CANDIDATE = '0d000000-0000-4000-8000-000000000999';

interface OracleCase {
  name: string;
  role: Role;
  group: 'base' | 'extra' | 'rubric';
  search: string;
  parsed: { filters: Record<string, unknown>; view: { page: number; size: number; sort: string | null; dir: string } };
  page: { ids: string[]; total: number };
  facets: Record<string, unknown>;
  review_next: Array<{ current: string; next_id: string | null; others_not_reviewed: number }>;
}

interface ExtraCandidate { id: string; from: number; name: string; email: string; created_at: string }
/** A copy for the rubric cases: also put on a job and given ratings (web RUBRIC_CANDIDATES). */
interface RubricCandidate extends ExtraCandidate { job: string; job_status: string; rubric: unknown }
/** The scorecard versions of the rubric cases (web RUBRIC_SETUP). */
interface RubricSetup {
  agent_role: string;
  other_role: string;
  job_roles: Record<string, string>;
  versions: Array<{
    id: string; version: number; active: boolean;
    metrics: Array<{ id: string; key: string; name: string; bps: number; ord: number; def: string; instruction: string; rubric: Record<string, string> }>;
  }>;
}

interface DashboardCase { role: Role; today: string; added_per_day: Array<{ day: string; count: number }>; phone_progress_unknown: boolean }

interface OracleFile {
  cases: OracleCase[];
  extra_candidates: ExtraCandidate[];
  rubric_setup: RubricSetup;
  rubric_candidates: RubricCandidate[];
  dashboards: DashboardCase[];
}

function oracleFile(): OracleFile {
  return JSON.parse(readFileSync(CASES_FILE, 'utf8')) as OracleFile;
}

function oracleCases(): OracleCase[] {
  return oracleFile().cases;
}

/**
 * Where the server's search matches MORE than the page, accepted by the review (M045 S10 item 8):
 * Postgres's unaccent folds letters that have no Unicode decomposition (ł, ø, æ, ß), which the page's
 * NFD fold keeps. For these cases the SQL must answer these rows (the page's answer is in cases.json).
 * Each entry names the case and the server's rows; every other case must equal the page exactly.
 */
const SERVER_MATCHES_MORE: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  (['admin', 'viewer', 'interviewer'] as const).flatMap((role) => [
    // 'Łukasz Nowak': unaccent folds ł to l; NFD leaves ł.
    [`extra ${role} ?q=lukasz`, [xid(3)]],
    // 'Søren Ærø': ø to o, and Æ to AE.
    [`extra ${role} ?q=soren`, [xid(4)]],
    [`extra ${role} ?q=aero`, [xid(4)]],
    // 'Anna Strauß': ß to ss.
    [`extra ${role} ?q=strauss`, [xid(5)]],
  ]),
);
function xid(i: number): string {
  return `0d000000-0000-4000-8000-${String(100 + i).padStart(12, '0')}`;
}

function legacyRows(role: Role): Row[] {
  return JSON.parse(readFileSync(resolve(LEGACY_DIR, `${role}.json`), 'utf8')) as Row[];
}

/** The page's address as Express hands it to the route: one string per key. */
function rawQuery(search: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(search));
}

function readCase(c: OracleCase) {
  const raw = candidateListQuerySchema.parse(rawQuery(c.search));
  const parsed = parseCandidateListQuery(raw);
  if (!parsed.ok) throw new Error(`refused ${c.name}`);
  return parsed;
}

// ── SQL rendering ─────────────────────────────────────────────────────────────

const lit = (v: unknown): string => {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  return `'${String(v).replace(/'/g, "''")}'`;
};
const jsonLit = (v: unknown): string => `${lit(JSON.stringify(v))}::jsonb`;

/** The fixture's statuses the candidates CHECK refuses (0004) are stored as rejected; the row shows the facts' status. */
const STORABLE_STATUS = new Set(['new', 'queued', 'screening', 'screened', 'advanced', 'rejected']);

function seedSql(candidates: Row[], facts: CandidateFactsRow[]): string {
  const users = [FIXTURE_OWNER, FIXTURE_OTHER_OWNER, FIXTURE_REVIEWER]
    .map((id, i) => `(${lit(id)}, ${lit(`made-up-${i}@example.test`)})`).join(',\n  ');
  const cand = candidates.map((c) => `(${[
    lit(c.id), lit(c.name), lit(c.email), lit(c.phone_e164), lit(c.phone_valid), jsonLit(c.skills), lit(c.experience_years),
    lit(STORABLE_STATUS.has(String(c.status)) ? c.status : 'rejected'), lit(c.role_id), lit(c.owner_id), lit(c.created_at),
    lit(c.decision_use_blocked_at),
  ].join(', ')})`).join(',\n  ');
  const version = factsVersion(true, true);
  const fact = facts.map((f) => `(${[
    lit(f.candidate_id), lit(f.role_id), lit(f.owner_id), lit(f.created_at), lit(f.status), lit(f.status_key),
    lit(f.status_key_viewer), lit(f.decision_blocked), lit(f.latest_session_id), lit(f.latest_recommendation),
    lit(f.latest_score), lit(f.resume_review), lit(f.intake_type), lit(f.ashby_job_mapping_id), lit(f.dial_count),
    lit(f.phone_state), lit(f.phone_state_reason), lit(f.last_dialed_at), lit(f.review_state), lit(f.reviewed_at),
    lit(f.reviewed_by), lit(f.in_flight_shell), lit(f.waiting_since), f.rubric === null ? 'null' : jsonLit(f.rubric),
    lit(f.ta_decision), lit(f.candidate_group), lit(f.candidate_group_viewer), lit(f.group_sub), lit(f.group_sub_viewer),
    lit(f.scorecard_at), String(version), `md5(${lit(f.candidate_id)})`, 'now()',
  ].join(', ')})`).join(',\n  ');
  return `insert into auth.users (id, email) values
  ${users};
${rubricSetupSql(oracleFile().rubric_setup)}
-- The fixture's job mappings: Live, Paused, Out of sync, and an archived one (stored paused: an archived
-- mapping may not be enabled). The fixture's mapping with an unknown status cannot exist in the table
-- (its CHECK); a candidate whose facts name it reads as no job, which is what the list shows for it.
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
values
  (${lit(MAP_ENABLED)}, 'clr-job-live', ${lit(FIXTURE_ROLE)}, ${lit(FIXTURE_OWNER)}, 'clr-stage-ai', 'clr-stage-ta', 'enabled', 'manual', 'phone_primary', null),
  (${lit(MAP_PAUSED)}, 'clr-job-paused', ${lit(FIXTURE_ROLE)}, ${lit(FIXTURE_OWNER)}, 'clr-stage-ai', 'clr-stage-ta', 'paused', 'manual', 'phone_primary', null),
  (${lit(MAP_DRIFT)}, 'clr-job-drift', ${lit(oracleFile().rubric_setup.job_roles[MAP_DRIFT])}, ${lit(FIXTURE_OWNER)}, 'clr-stage-ai', 'clr-stage-ta', 'drift', 'manual', 'phone_primary', null),
  (${lit(MAP_ARCHIVED)}, 'clr-job-archived', ${lit(FIXTURE_ROLE)}, ${lit(FIXTURE_OWNER)}, 'clr-stage-ai', 'clr-stage-ta', 'paused', 'manual', 'phone_primary', '2026-11-20T00:05:00Z');
insert into screening_v2.candidates
  (id, name, email, phone_e164, phone_valid, skills, experience_years, status, role_id, owner_id, created_at, decision_use_blocked_at)
values
  ${cand};
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, latest_session_id,
   latest_recommendation, latest_score, resume_review, intake_type, ashby_job_mapping_id, dial_count, phone_state,
   phone_state_reason, last_dialed_at, review_state, reviewed_at, reviewed_by, in_flight_shell, waiting_since,
   rubric, ta_decision, candidate_group, candidate_group_viewer, group_sub, group_sub_viewer, scorecard_at,
   facts_version, source_stamp, source_claimed_at)
values
  ${fact};
-- The inserts above marked every candidate dirty (0188's trigger); the facts are current, so none is.
delete from screening_v2.candidate_list_dirty;`;
}

function casesSql(cases: OracleCase[]): string {
  const values = cases.map((c, i) => {
    const parsed = readCase(c);
    const q = sqlQuery(c.role, parsed.filters, parsed.view);
    const server = SERVER_MATCHES_MORE[c.name];
    const exp = {
      ids: server ? [...server] : c.page.ids,
      total: server ? server.length : c.page.total,
      facets: c.facets,
      review_next: c.review_next,
    };
    return `(${i + 1}, ${lit(c.name)}, ${lit(c.group)}, ${lit(c.role)}, ${jsonLit(q)}, ${parsed.view.size}, ${(parsed.view.page - 1) * parsed.view.size}, ${jsonLit(exp)})`;
  });
  return `create table _clr_tests.cases (n integer primary key, name text not null, grp text not null, role text not null,
  q jsonb not null, lim integer not null, off integer not null, exp jsonb not null);
insert into _clr_tests.cases (n, name, grp, role, q, lim, off, exp) values
${values.join(',\n')};`;
}

/**
 * The scorecard of the rubric cases (web RUBRIC_SETUP): the agent's two versions, the second active, and
 * the other role with none. 0089's default-scorecard trigger is held while the roles are added, so each
 * role has only these versions. Every fingerprint the web computed is checked against 0183's own.
 */
function rubricSetupSql(setup: RubricSetup): string {
  const versions = setup.versions.map((v) => `(${lit(v.id)}, ${lit(setup.agent_role)}, ${v.version}, ${lit(String(v.version).repeat(64))})`).join(',\n  ');
  const metrics = setup.versions.map((v) => `insert into screening_v2.role_scorecard_version_metrics
  (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select x.id::uuid, ${lit(v.id)}::uuid, l.id, l.key, x.name, x.instruction, x.rubric::jsonb, x.bps, x.ord
  from (values
  ${v.metrics.map((m) => `(${lit(m.id)}, ${lit(m.key)}, ${lit(m.name)}, ${lit(m.instruction)}, ${lit(JSON.stringify(m.rubric))}, ${m.bps}, ${m.ord})`).join(',\n  ')}
  ) as x(id, metric, name, instruction, rubric, bps, ord)
  join screening_v2.scorecard_metric_library l on l.key = x.metric;`).join('\n');
  const active = setup.versions.find((v) => v.active)!;
  const checks = setup.versions.flatMap((v) => v.metrics.map((m) => `perform _clr_tests.assert(${lit(`seed fingerprint of ${m.key} in version ${v.version}`)},
    (select screening_v2.rubric_metric_def(m.instruction, m.rubric) from screening_v2.role_scorecard_version_metrics m where m.id = ${lit(m.id)}) = ${lit(m.def)});`)).join('\n  ');
  return `do $d$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$d$;
insert into screening_v2.roles (id, title, owner_id) values
  (${lit(setup.agent_role)}, 'Made-up role', ${lit(FIXTURE_OWNER)}),
  (${lit(setup.other_role)}, 'Made-up other role', ${lit(FIXTURE_OWNER)});
insert into screening_v2.role_scorecard_versions (id, role_id, version, configuration_hash) values
  ${versions};
${metrics}
update screening_v2.roles set active_scorecard_version_id = ${lit(active.id)} where id = ${lit(setup.agent_role)};
do $d$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles enable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$d$;
do $d$
begin
  ${checks}
end;
$d$;`;
}

/** The extra candidates of the EXTRA cases: copies of fixture candidates (row and facts), new id, name, email, time. */
function extrasSql(extras: ExtraCandidate[]): string {
  return copiesSql('extras', extras);
}

/** The rubric candidates of the RUBRIC cases: copies as for the extras, put on a job and given ratings. */
function rubricExtrasSql(copies: RubricCandidate[]): string {
  return copiesSql('rubric_extras', copies);
}

function copiesSql(name: string, extras: Array<ExtraCandidate | RubricCandidate>): string {
  const insertCandidates = extras.map((x) => `insert into screening_v2.candidates
    (id, name, email, phone_e164, phone_valid, skills, experience_years, status, role_id, owner_id, created_at, decision_use_blocked_at)
  select ${lit(x.id)}, ${lit(x.name)}, ${lit(x.email)}, c.phone_e164, c.phone_valid, c.skills, c.experience_years, c.status, c.role_id,
         c.owner_id, ${lit(x.created_at)}, c.decision_use_blocked_at
    from screening_v2.candidates c where c.id = ${lit(fcid(x.from))};
  insert into screening_v2.candidate_list_facts
    (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, latest_session_id,
     latest_recommendation, latest_score, resume_review, intake_type, ashby_job_mapping_id, dial_count, phone_state,
     phone_state_reason, last_dialed_at, review_state, reviewed_at, reviewed_by, in_flight_shell, waiting_since,
     rubric, ta_decision, candidate_group, candidate_group_viewer, group_sub, group_sub_viewer, scorecard_at,
     facts_version, source_stamp, source_claimed_at)
  select ${lit(x.id)},
         f.role_id, f.owner_id, ${lit(x.created_at)}, f.status,
         f.status_key, f.status_key_viewer, f.decision_blocked,
         f.latest_session_id, f.latest_recommendation, f.latest_score, f.resume_review, f.intake_type,
         ${'job' in x ? `${lit(x.job)}::uuid` : 'f.ashby_job_mapping_id'},
         f.dial_count, f.phone_state, f.phone_state_reason, f.last_dialed_at, f.review_state, f.reviewed_at, f.reviewed_by,
         f.in_flight_shell, case when f.waiting_since is null then null else ${lit(x.created_at)}::timestamptz end,
         ${'job' in x ? (x.rubric === null ? 'null' : jsonLit(x.rubric)) : 'f.rubric'},
         f.ta_decision, f.candidate_group, f.candidate_group_viewer, f.group_sub, f.group_sub_viewer, f.scorecard_at,
         f.facts_version, f.source_stamp, f.source_claimed_at
    from screening_v2.candidate_list_facts f where f.candidate_id = ${lit(fcid(x.from))};`).join('\n  ');
  const ids = extras.map((x) => lit(x.id)).join(', ');
  return `create function _clr_tests.add_${name}() returns void language plpgsql as $x$
begin
  ${insertCandidates}
  delete from screening_v2.candidate_list_dirty;
end;
$x$;
create function _clr_tests.drop_${name}() returns void language plpgsql as $x$
begin
  delete from screening_v2.candidates where id in (${ids});
  delete from screening_v2.candidate_list_dirty;
end;
$x$;`;
}

function legacyRowsSql(): string {
  const values = (['admin', 'viewer', 'interviewer'] as const).map((role) => {
    const q = sqlQuery(role, parseOk('').filters, parseOk('').view);
    // owner_id is in the snapshot only because the in-memory double answers every column; the list
    // never selects it (LIST_CANDIDATE_COLUMNS). `rubric` (0194) is compared like every other field.
    const rows = legacyRows(role).map(({ owner_id: _owner, ...rest }) => rest);
    return `(${lit(role)}, ${jsonLit(q)}, ${jsonLit(rows)})`;
  });
  return `create table _clr_tests.legacy (role text primary key, q jsonb not null, exp jsonb not null);
insert into _clr_tests.legacy (role, q, exp) values
${values.join(',\n')};`;
}

function dashboardSql(): string {
  const values = oracleFile().dashboards.map((dc) => {
    const rows = legacyRows(dc.role);
    const scored = rows.filter((r) => typeof r.latest_score === 'number');
    const exp = {
      recent: rows.slice(0, 5).map((r) => r.id),
      assessed_count: scored.length,
      score_sum: scored.reduce((sum, r) => sum + (r.latest_score as number), 0),
      distribution: {
        advance: rows.filter((r) => r.latest_recommendation === 'advance').length,
        hold: rows.filter((r) => r.latest_recommendation === 'hold').length,
        reject: rows.filter((r) => r.latest_recommendation === 'reject').length,
      },
      // From the web: the Dashboard's countPerDay and anyPhoneProgressUnknown over the same rows.
      added_per_day: dc.added_per_day,
      phone_progress_unknown: dc.phone_progress_unknown,
    };
    const q = { ...sqlQuery(dc.role, parseOk('').filters, parseOk('').view), today: dc.today };
    return `(${lit(`${dc.role} ${dc.today}`)}, ${jsonLit(q)}, ${jsonLit(exp)})`;
  });
  return `create table _clr_tests.dashboard (role text primary key, q jsonb not null, exp jsonb not null);
insert into _clr_tests.dashboard (role, q, exp) values
${values.join(',\n')};`;
}

function parseOk(search: string) {
  const parsed = parseCandidateListQuery(candidateListQuerySchema.parse(rawQuery(search)));
  if (!parsed.ok) throw new Error('refused');
  return parsed;
}

function renderSql(candidates: Row[], facts: CandidateFactsRow[], cases: OracleCase[]): string {
  const admin = (extra: Record<string, unknown> = {}) => jsonLit({
    ...buildCandidateListQuery(PRINCIPALS.admin, parseOk('').filters, parseOk('').view), ...extra,
  });
  const viewer = (extra: Record<string, unknown> = {}) => jsonLit({
    ...buildCandidateListQuery(PRINCIPALS.viewer, parseOk('').filters, parseOk('').view), ...extra,
  });
  const interviewer = (extra: Record<string, unknown> = {}) => jsonLit({
    ...sqlQuery('interviewer', parseOk('').filters, parseOk('').view), ...extra,
  });
  return TEMPLATE
    .replace('@@SEED@@', seedSql(candidates, facts))
    .replace('@@CASES@@', casesSql(cases))
    .replace('@@EXTRAS@@', extrasSql(oracleFile().extra_candidates))
    .replace('@@RUBRIC_EXTRAS@@', rubricExtrasSql(oracleFile().rubric_candidates))
    .replace('@@LEGACY@@', legacyRowsSql())
    .replace('@@DASHBOARD@@', dashboardSql())
    .replace(/@@ADMIN_Q@@/g, admin())
    .replace(/@@VIEWER_Q@@/g, viewer())
    .replace(/@@INTERVIEWER_Q@@/g, interviewer())
    .replace(/@@C\((\d+)\)@@/g, (_m, n: string) => lit(fcid(Number(n))))
    .replace(/@@NOT_A_CANDIDATE@@/g, lit(NOT_A_CANDIDATE))
    .replace(/@@OWNER@@/g, lit(FIXTURE_OWNER))
    .replace(/@@OTHER_OWNER@@/g, lit(FIXTURE_OTHER_OWNER))
    .replace(/@@ROLE@@/g, lit(FIXTURE_ROLE))
    .replace(/@@VERSION@@/g, String(factsVersion(true, true)));
}

// ── The tests ─────────────────────────────────────────────────────────────────

let candidates: Row[] = [];
let facts: CandidateFactsRow[] = [];

beforeAll(async () => {
  engine.reset();
  vi.stubEnv('PHONE_SCREENING_ENABLED', 'true');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const ids = seedCandidateListFixture(engine);
  candidates = (engine.tables.candidates ?? []).map((c) => ({ ...c }));
  const result = await computeCandidateFacts(ids);
  if (!result.ok) throw new Error(`compute failed: ${result.reason}`);
  facts = [...result.rows].sort((a, b) => a.candidate_id.localeCompare(b.candidate_id));
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the server reads the list address exactly as the page does', () => {
  it('every case of the web oracle: the same filters and the same view', () => {
    const cases = oracleCases();
    expect(cases.length).toBeGreaterThan(150);
    for (const c of cases) {
      const parsed = readCase(c);
      expect({ filters: parsed.filters, view: parsed.view }, c.name).toEqual(c.parsed);
    }
  });

  it('the principal, never the request, decides the scope and the redactions', () => {
    const parsed = parseOk('q=%2B91%2000000%2000025&role=0B000000-0000-4000-8000-000000000001');
    const admin = buildCandidateListQuery(PRINCIPALS.admin, parsed.filters, parsed.view);
    const viewer = buildCandidateListQuery(PRINCIPALS.viewer, parsed.filters, parsed.view);
    const interviewer = buildCandidateListQuery(PRINCIPALS.interviewer, parsed.filters, parsed.view);
    expect(admin).toMatchObject({ owner_id: null, staff: true, with_phone: true, whole_phone: '910000000025', role_id: FIXTURE_ROLE });
    // '+91' has too few digits to be tried against the phone on its own (PHONE_MIN_DIGITS).
    expect(admin.phone_terms).toEqual([null, '00000', '00025']);
    expect(viewer).toMatchObject({ owner_id: null, staff: false, with_phone: false, whole_phone: null });
    expect(viewer.phone_terms).toEqual([null, null, null]);
    // M056: an interviewer's query is the admin's, number search included.
    expect(interviewer).toEqual(admin);
    // The owner-limited query the SQL cases run with.
    expect(sqlQuery('interviewer', parsed.filters, parsed.view))
      .toMatchObject({ owner_id: FIXTURE_OWNER, staff: true, with_phone: false, whole_phone: null, phone_terms: [null, null, null] });
  });

  it('refuses what the legacy list refuses, and a repeated key', () => {
    expect(candidateListQuerySchema.safeParse({ role: 'not-a-uuid' }).success).toBe(false);
    expect(candidateListQuerySchema.safeParse({ status: ['queued', 'new'] }).success).toBe(false);
    expect(candidateListQuerySchema.safeParse({ q: 'x'.repeat(1001) }).success).toBe(false);
    // A key the server does not understand is never ignored (the route answers 422): it may be a filter.
    expect(unsupportedListKeys({ rubric: 'x:1', status: 'new', zz: '1' })).toEqual(['zz']);
    expect(unsupportedListKeys({ current: 'x', page: '2' }, ['current'])).toEqual([]);
    expect(candidateListQuerySchema.safeParse({ q: 'a\u0000b' }).success).toBe(false);
  });
});

describe('the SQL assertion file is the rendering of the oracle', () => {
  it('candidate_list_reads_assert.sql equals the rendering (UPDATE_CANDIDATE_LIST_SQL=1 rewrites it)', () => {
    const text = renderSql(candidates, facts, oracleCases());
    if (process.env.UPDATE_CANDIDATE_LIST_SQL === '1') writeFileSync(SQL_FILE, text, 'utf8');
    expect(readFileSync(SQL_FILE, 'utf8')).toBe(text);
  });

  it('each accepted difference names a real case, where the server finds MORE than the page, never less', () => {
    const byName = new Map(oracleCases().map((c) => [c.name, c]));
    expect(Object.keys(SERVER_MATCHES_MORE)).toHaveLength(12);
    for (const [name, ids] of Object.entries(SERVER_MATCHES_MORE)) {
      const c = byName.get(name);
      expect(c, name).toBeDefined();
      for (const id of c!.page.ids) expect(ids, name).toContain(id);
      expect(ids.length).toBeGreaterThan(c!.page.ids.length);
    }
  });

  it('the seeded facts are the refresher\'s own, for every fixture candidate', () => {
    expect(facts.length).toBe(27);
    expect(new Set(facts.map((f) => f.candidate_id))).toEqual(new Set(candidates.map((c) => c.id as string)));
  });
});

const TEMPLATE = `-- 0191 (M045 S10): the server-side Candidates list reads, run for real against the meaning of the page.
--
-- GENERATED by app/api/src/__tests__/candidate-list-server-parity.test.ts from
-- fixtures/candidate-list-server/cases.json (written by the WEB, with the Candidates page's own
-- functions: web/src/lib/candidate-list-server-oracle.test.ts). Do not edit by hand: change the
-- template in that test and run it with UPDATE_CANDIDATE_LIST_SQL=1.
--
-- Executed by scripts/test-candidate-list-reads.sh inside scripts/supabase-test.sh's local Supabase
-- stack, against the complete schema. ONE transaction, rolled back at the end; any failed assertion
-- raises and stops psql (ON_ERROR_STOP=1).
--
-- Sections:
--   R1 catalog posture: the six reads are executable by service_role only; the helpers by nobody but
--      their owner; every function is SECURITY DEFINER with a pinned search_path, the reads STABLE; the
--      search table has RLS on and no grant.
--   R2 every case of the oracle (each role, filter value, search, sort, page size, page): the page's
--      rows in order and its total, every count, and the "Next not reviewed" walk from each start. Then
--      the EXTRA cases (names in Devanagari, with a combining mark, with ł, ø, æ, ß; equal scores with
--      equal times) over the fixture plus copies: rows and total, the page's or, where the server is
--      accepted to match more, the server's.
--   R3 every field of every row equals the legacy list's row for that role (the phone number to admins
--      only, the phone reason to staff only).
--   R4 keyset: \`after\` and \`before\` reproduce the numbered pages, in every order.
--   R5 bounds: the offset cap, the limits, a missing anchor, a malformed query object.
--   R6 privacy: phone search only with with_phone; an interviewer cannot anchor on, walk to or count
--      another owner's candidate; "next" after a candidate the filters no longer hold (just marked).
--   R7 pending_refresh counts the marks in the caller's scope; repair_claimable only for claimable ones.
--   R8 the pick.
--   R9 the Dashboard summary (with the added-per-day window and the phone-progress notice, from the web).
--   R10 scale, on 50,000 generated candidates: every order x direction, page 1 and page 200, for staff
--       and for an interviewer, EXPLAIN ANALYZE reads no candidates sequentially, sorts no more than the
--       bounded rows (2,011) and reads at most that many facts keys; a search uses the stored text's
--       trigram index; timings (NOTICE) of short, common and rare terms, stored text against 0189's
--       expression, and of the facets with a search (one pass).
--   R11 a review mark newer than the facts: the walk never targets that candidate and does not count it.
--   R12 an ownership change before the facts refresh: an interviewer's counts agree with their rows.
--   R13 readiness.
--   R14 an interviewer's notifications read their candidates' intents by index.
--   R2r (0194) the RUBRIC cases over the fixture plus rubric copies (ratings under the current definition,
--       an earlier one, another role's rubric, a retired metric, a null level, a decision block, a job
--       whose agent has no rubric; ticks alone and with status, search, review, sort and pages): rows,
--       total, every count with the Rubric group, and the walk, as the page computes them.
--   R15 (0194) the rubric at scale: one job of 5,000 and one of 20,000 candidates among 50,000, the Rubric
--       group's pass and a ticked page read through the job's index, no sequential read of candidates;
--       timings.
--   (0207) the candidate groups: every row carries the facts' \`group\`, \`group_sub\` and \`scorecard_at\` (R3, the
--       legacy list's for that role); the filters and counts themselves: candidate_list_groups_assert.sql.
--   (0218) the lead type: every row carries \`lead_lane\`, which the legacy fixture leaves off (its lanes read is
--       not stubbed: a database before 0218), so R3 compares the other fields; the rest: candidate_lead_lane_assert.sql.
--   (0244) the review priority: every row carries \`ta_priority\` (null here: the fixture stores no priority row), which
--       the legacy fixture leaves off, so R3 compares the other fields; the rest: candidate_ta_priority_assert.sql.
--   (0198) the TA decision: every row carries the facts' \`ta_decision\` (R3); the base cases include the TA
--       filter alone, with the recommendation filter and with others, and every case's facets carry the TA
--       group (per recommendation: accepted, rejected, pending, untracked), as the page computes them (R2).
--
-- Fixture: made-up names, emails and numbers in an invalid range; ids in 0d000000-... and 0c000000-...

begin;

create schema _clr_tests;
create table _clr_tests.passed (label text primary key);

create function _clr_tests.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'CANDIDATE LIST READS FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _clr_tests.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _clr_tests.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _clr_tests.assert(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'CANDIDATE LIST READS FAIL: % (accepted)', p_label;
end;
$$;

-- The ids of a page answer, in order.
create function _clr_tests.ids(v jsonb) returns text[] language sql immutable as $$
  select coalesce(array_agg(e.r->>'id' order by e.i), array[]::text[]) from jsonb_array_elements(v->'rows') with ordinality e(r, i)
$$;

create function _clr_tests.texts(v jsonb) returns text[] language sql immutable as $$
  select coalesce(array_agg(e.x order by e.i), array[]::text[]) from jsonb_array_elements_text(v) with ordinality e(x, i)
$$;

create function _clr_tests.same_instant(a jsonb, b jsonb) returns boolean language sql immutable as $$
  select (coalesce(jsonb_typeof(a), 'null') = 'null' and coalesce(jsonb_typeof(b), 'null') = 'null')
      or ((a #>> '{}')::timestamptz = (b #>> '{}')::timestamptz)
$$;

-- The first field in which a row differs from the expected one, or null.
create function _clr_tests.row_diff(got jsonb, exp jsonb) returns text language plpgsql immutable as $$
declare
  k text;
begin
  for k in select jsonb_object_keys(exp) loop
    if k in ('created_at', 'last_dialed_at', 'reviewed_at', 'scorecard_at') then
      if not _clr_tests.same_instant(got->k, exp->k) then return k; end if;
    elsif (got->k) is distinct from (exp->k) then
      return k;
    end if;
  end loop;
  if not (got ? 'lead_lane') then
    return 'lead_lane';
  end if;
  if not (got ? 'ta_priority') then
    return 'ta_priority';
  end if;
  if (select count(*) from jsonb_object_keys(got - 'lead_lane' - 'ta_priority')) <> (select count(*) from jsonb_object_keys(exp)) then
    return 'the set of fields';
  end if;
  return null;
end;
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
@@SEED@@

@@CASES@@

@@LEGACY@@

@@DASHBOARD@@

@@EXTRAS@@

@@RUBRIC_EXTRAS@@

-- ═══ R1 catalog posture ══════════════════════════════════════════════════════
do $$
declare
  f text;
  r text;
begin
  foreach f in array array[
    'candidate_list_page(jsonb,integer,integer,uuid,uuid)', 'candidate_list_facets(jsonb)',
    'candidate_list_review_next(jsonb,uuid)', 'candidate_list_pick(jsonb,integer)', 'candidate_dashboard_summary(jsonb)',
    'candidate_list_readiness(smallint)'] loop
    perform _clr_tests.assert('R1 service_role may execute ' || f, has_function_privilege('service_role', 'screening_v2.' || f, 'execute'));
    foreach r in array array['anon', 'authenticated'] loop
      perform _clr_tests.assert('R1 ' || r || ' may not execute ' || f, not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
    perform _clr_tests.assert('R1 ' || f || ' is STABLE and SECURITY DEFINER with a pinned search_path',
      exists (select 1 from pg_proc p where p.oid = ('screening_v2.' || f)::regprocedure
                 and p.provolatile = 's' and p.prosecdef
                 and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')));
  end loop;
  foreach f in array array[
    'candidate_list_codes(jsonb,integer)', 'candidate_list_flag(jsonb)', 'candidate_list_uuid(jsonb)',
    'candidate_list_like_escape(text)', 'candidate_list_params(jsonb)', 'candidate_list_search_sql(integer,boolean)',
    'candidate_list_where_sql(text,text[],integer,boolean)', 'candidate_list_order_sql(text,boolean)',
    'candidate_list_after_sql(text)', 'candidate_list_from_sql(text,boolean)', 'candidate_list_row_sql()',
    'candidate_list_rows_sql(text,integer,boolean,text)', 'candidate_list_total_sql(integer,boolean,boolean)',
    'candidate_list_pending_sql()', 'candidate_list_search_sync()', 'candidate_list_moved_sql()',
    'candidate_list_rubric_scope(uuid)', 'candidate_list_rubric_ticks(jsonb,jsonb)',
    'candidate_list_rubric_resolve(jsonb,uuid,uuid,uuid,text)', 'candidate_list_rubric_group_sql()',
    'candidate_list_ta(jsonb)', 'candidate_list_groups(jsonb)', 'candidate_ta_priority_band(uuid)'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      perform _clr_tests.assert('R1 ' || r || ' may not execute the helper ' || f,
        not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    perform _clr_tests.assert('R1 ' || r || ' may not read the search table',
      not has_table_privilege(r, 'screening_v2.candidate_list_search', 'select'));
  end loop;
  perform _clr_tests.assert('R1 the search table has row level security',
    (select relrowsecurity from pg_class where oid = 'screening_v2.candidate_list_search'::regclass));
  perform _clr_tests.assert('R1 the search table holds every candidate, folded as 0189 indexes it',
    not exists (select 1 from screening_v2.candidates c
                 left join screening_v2.candidate_list_search s on s.candidate_id = c.id
                 where s.search_text is distinct from screening_v2.fold_search_text(coalesce(c.name, '') || E'\\n' || coalesce(c.email, ''))
                    or s.phone_digits is distinct from regexp_replace(coalesce(c.phone_e164, ''), '\\D', '', 'g')));
end;
$$;

-- ═══ R2 every case of the oracle ═════════════════════════════════════════════
do $$
declare
  c record;
  v jsonb;
  f jsonb;
  e jsonb;
  rn jsonb;
  got jsonb;
  k text;
begin
  for c in select * from _clr_tests.cases where grp = 'base' order by n loop
    e := c.exp;
    v := screening_v2.candidate_list_page(c.q, c.lim, c.off);
    perform _clr_tests.assert('R2 rows ' || c.name, _clr_tests.ids(v) = _clr_tests.texts(e->'ids'),
      array_to_string(_clr_tests.ids(v), ' ') || ' expected ' || array_to_string(_clr_tests.texts(e->'ids'), ' '));
    perform _clr_tests.assert('R2 total ' || c.name, (v->>'total')::bigint = (e->>'total')::bigint, v->>'total');
    perform _clr_tests.assert('R2 pending ' || c.name, (v->>'pending_refresh')::integer = 0);

    f := screening_v2.candidate_list_facets(c.q);
    foreach k in array array['total', 'status', 'recommendation', 'resume_review', 'intake_type', 'assessed_total',
                             'job_state', 'review', 'visible', 'phone_progress_unknown', 'phone_searchable', 'rubric',
                             'ta_decision'] loop
      perform _clr_tests.assert('R2 facets ' || k || ' ' || c.name, (f->k) = (e->'facets'->k),
        coalesce((f->k)::text, 'null') || ' expected ' || coalesce((e->'facets'->k)::text, 'null'));
    end loop;
    perform _clr_tests.assert('R2 facets arriving ' || c.name,
      (f->'arriving'->'count') = (e->'facets'->'arriving'->'count')
      and _clr_tests.same_instant(f->'arriving'->'oldest_created_at', e->'facets'->'arriving'->'oldest_created_at'),
      (f->'arriving')::text || ' expected ' || (e->'facets'->'arriving')::text);

    for rn in select t.x from jsonb_array_elements(e->'review_next') t(x) loop
      got := screening_v2.candidate_list_review_next(c.q, (rn->>'current')::uuid);
      perform _clr_tests.assert('R2 next from ' || (rn->>'current') || ' ' || c.name,
        (got->>'next_id') is not distinct from (rn->>'next_id')
        and (got->>'others_not_reviewed')::bigint = (rn->>'others_not_reviewed')::bigint
        and (got->'current_open') = (rn->'current_open'),
        got::text || ' expected ' || rn::text);
    end loop;
  end loop;
end;
$$;

-- ═══ R2 (extra) search folding and the last ties, over the fixture plus copies ═══════════
do $$
declare
  c record;
  v jsonb;
begin
  perform _clr_tests.add_extras();
  for c in select * from _clr_tests.cases where grp = 'extra' order by n loop
    v := screening_v2.candidate_list_page(c.q, c.lim, c.off);
    perform _clr_tests.assert('R2x rows ' || c.name, _clr_tests.ids(v) = _clr_tests.texts(c.exp->'ids'),
      array_to_string(_clr_tests.ids(v), ' ') || ' expected ' || array_to_string(_clr_tests.texts(c.exp->'ids'), ' '));
    perform _clr_tests.assert('R2x total ' || c.name, (v->>'total')::bigint = (c.exp->>'total')::bigint, v->>'total');
  end loop;
  -- A renamed candidate is found by its new name at once (the search table follows the row).
  update screening_v2.candidates set name = 'Renamed Person' where id = @@C(1)@@;
  v := screening_v2.candidate_list_page(@@ADMIN_Q@@ || '{"terms": ["renamed"], "phone_terms": [null]}', 10, 0);
  perform _clr_tests.assert('R2x a rename is searchable at once', _clr_tests.ids(v) = array[@@C(1)@@]::text[], v::text);
  update screening_v2.candidates set name = 'Made Up 1' where id = @@C(1)@@;
  perform _clr_tests.drop_extras();
end;
$$;

-- ═══ R2r the rubric cases, over the fixture plus the rubric copies ═══════════════════════
do $$
declare
  c record;
  v jsonb;
  f jsonb;
  e jsonb;
  rn jsonb;
  got jsonb;
  k text;
begin
  perform _clr_tests.add_rubric_extras();
  for c in select * from _clr_tests.cases where grp = 'rubric' order by n loop
    e := c.exp;
    v := screening_v2.candidate_list_page(c.q, c.lim, c.off);
    perform _clr_tests.assert('R2r rows ' || c.name, _clr_tests.ids(v) = _clr_tests.texts(e->'ids'),
      array_to_string(_clr_tests.ids(v), ' ') || ' expected ' || array_to_string(_clr_tests.texts(e->'ids'), ' '));
    perform _clr_tests.assert('R2r total ' || c.name, (v->>'total')::bigint = (e->>'total')::bigint, v->>'total');
    perform _clr_tests.assert('R2r every row carries its rubric ' || c.name,
      not exists (select 1 from jsonb_array_elements(v->'rows') t(r) where not (t.r ? 'rubric')));
    f := screening_v2.candidate_list_facets(c.q);
    foreach k in array array['total', 'status', 'recommendation', 'resume_review', 'intake_type', 'assessed_total',
                             'job_state', 'review', 'visible', 'phone_progress_unknown', 'phone_searchable', 'rubric',
                             'ta_decision'] loop
      perform _clr_tests.assert('R2r facets ' || k || ' ' || c.name, (f->k) = (e->'facets'->k),
        coalesce((f->k)::text, 'null') || ' expected ' || coalesce((e->'facets'->k)::text, 'null'));
    end loop;
    perform _clr_tests.assert('R2r facets arriving ' || c.name,
      (f->'arriving'->'count') = (e->'facets'->'arriving'->'count')
      and _clr_tests.same_instant(f->'arriving'->'oldest_created_at', e->'facets'->'arriving'->'oldest_created_at'),
      (f->'arriving')::text || ' expected ' || (e->'facets'->'arriving')::text);
    for rn in select t.x from jsonb_array_elements(e->'review_next') t(x) loop
      got := screening_v2.candidate_list_review_next(c.q, (rn->>'current')::uuid);
      perform _clr_tests.assert('R2r next from ' || (rn->>'current') || ' ' || c.name,
        (got->>'next_id') is not distinct from (rn->>'next_id')
        and (got->>'others_not_reviewed')::bigint = (rn->>'others_not_reviewed')::bigint
        and (got->'current_open') = (rn->'current_open'),
        got::text || ' expected ' || rn::text);
    end loop;
  end loop;
  perform _clr_tests.drop_rubric_extras();
end;
$$;

-- ═══ R3 every field of every row ═════════════════════════════════════════════
do $$
declare
  l record;
  v jsonb;
  exp jsonb;
  got jsonb;
  d text;
begin
  for l in select * from _clr_tests.legacy loop
    v := screening_v2.candidate_list_page(l.q, 50, 0);
    perform _clr_tests.assert('R3 every row of ' || l.role, jsonb_array_length(v->'rows') = jsonb_array_length(l.exp));
    for exp in select t.x from jsonb_array_elements(l.exp) t(x) loop
      select t.r into got from jsonb_array_elements(v->'rows') t(r) where t.r->>'id' = exp->>'id';
      d := _clr_tests.row_diff(got, exp);
      perform _clr_tests.assert('R3 row ' || (exp->>'id') || ' as ' || l.role, d is null, coalesce(d, '') || ': ' || coalesce(got::text, 'missing'));
      perform _clr_tests.assert('R3 the rubric on row ' || (exp->>'id') || ' as ' || l.role, coalesce(got ? 'rubric', false));
    end loop;
  end loop;
end;
$$;

-- ═══ R4 keyset continuation reproduces the numbered pages ═══════════════════
do $$
declare
  o text;
  q jsonb;
  full_ids text[];
  n integer;
  k integer;
  v jsonb;
begin
  foreach o in array array['default', 'arrivals_in_place', 'score_desc', 'score_asc', 'waiting_desc', 'waiting_asc'] loop
    q := @@ADMIN_Q@@ || jsonb_build_object('order', o);
    full_ids := _clr_tests.ids(screening_v2.candidate_list_page(q, 50, 0));
    n := cardinality(full_ids);
    perform _clr_tests.assert('R4 every candidate in ' || o, n = 27);
    for k in 1..n loop
      v := screening_v2.candidate_list_page(q, 5, 0, full_ids[k]::uuid, null);
      perform _clr_tests.assert(format('R4 %s after #%s', o, k), _clr_tests.ids(v) = coalesce(full_ids[k + 1 : least(k + 5, n)], array[]::text[]),
        array_to_string(_clr_tests.ids(v), ' '));
      perform _clr_tests.assert(format('R4 %s after #%s has_more', o, k), (v->>'has_more')::boolean = (k + 5 < n));
      v := screening_v2.candidate_list_page(q, 5, 0, null, full_ids[k]::uuid);
      perform _clr_tests.assert(format('R4 %s before #%s', o, k), _clr_tests.ids(v) = coalesce(full_ids[greatest(1, k - 5) : k - 1], array[]::text[]),
        array_to_string(_clr_tests.ids(v), ' '));
      perform _clr_tests.assert(format('R4 %s before #%s has_more', o, k), (v->>'has_more')::boolean = (k - 1 > 5));
      v := screening_v2.candidate_list_page(q, 5, ((k - 1) / 5) * 5);
      perform _clr_tests.assert(format('R4 %s offset page of #%s', o, k), full_ids[k] = any(_clr_tests.ids(v)));
    end loop;
  end loop;
end;
$$;

-- ═══ R5 bounds ═══════════════════════════════════════════════════════════════
do $$
declare
  v jsonb;
begin
  v := screening_v2.candidate_list_page(@@ADMIN_Q@@, 10, 2000);
  perform _clr_tests.assert('R5 an offset at row 2,000 answers no rows, capped, with the total',
    (v->>'capped')::boolean and jsonb_array_length(v->'rows') = 0 and (v->>'total')::integer = 27);
  v := screening_v2.candidate_list_page(@@ADMIN_Q@@, 10, 1990);
  perform _clr_tests.assert('R5 the last page a number reaches is not capped', not (v->>'capped')::boolean);
  v := screening_v2.candidate_list_page(@@ADMIN_Q@@, 10, 0, @@NOT_A_CANDIDATE@@::uuid);
  perform _clr_tests.assert('R5 an unknown anchor answers anchor_missing and no rows',
    (v->>'anchor_missing')::boolean and jsonb_array_length(v->'rows') = 0);
  perform _clr_tests.raises('R5 limit 0', format('select screening_v2.candidate_list_page(%L::jsonb, 0, 0)', @@ADMIN_Q@@), '22023');
  perform _clr_tests.raises('R5 limit 51', format('select screening_v2.candidate_list_page(%L::jsonb, 51, 0)', @@ADMIN_Q@@), '22023');
  perform _clr_tests.raises('R5 after and before', format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0, %L::uuid, %L::uuid)',
    @@ADMIN_Q@@, @@C(1)@@, @@C(2)@@), '22023');
  perform _clr_tests.raises('R5 an anchor with an offset', format('select screening_v2.candidate_list_page(%L::jsonb, 5, 10, %L::uuid)',
    @@ADMIN_Q@@, @@C(1)@@), '22023');
  perform _clr_tests.raises('R5 a status outside the vocabulary shape',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', @@ADMIN_Q@@ || '{"statuses": ["Queued; drop"]}'), '22023');
  perform _clr_tests.raises('R5 a phone pattern that is not digits',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', @@ADMIN_Q@@ || '{"terms": ["ab"], "phone_terms": ["12%3"]}'), '22023');
  perform _clr_tests.raises('R5 an unknown order',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', @@ADMIN_Q@@ || '{"order": "name"}'), '22023');
  perform _clr_tests.raises('R5 a phone number for someone who is not staff',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', @@VIEWER_Q@@ || '{"with_phone": true}'), '22023');
  perform _clr_tests.raises('R5 a pick without a search',
    format('select screening_v2.candidate_list_pick(%L::jsonb, 5)', @@ADMIN_Q@@), '22023');
  perform _clr_tests.raises('R5 a term longer than 200 characters once folded',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', @@ADMIN_Q@@ || jsonb_build_object('terms', jsonb_build_array(repeat(chr(188), 200)), 'phone_terms', jsonb_build_array(null))), '22023');
  perform _clr_tests.raises('R5 a phone pattern of more than 64 digits',
    format('select screening_v2.candidate_list_page(%L::jsonb, 5, 0)', @@ADMIN_Q@@ || jsonb_build_object('terms', jsonb_build_array(repeat('1', 65)), 'phone_terms', jsonb_build_array(repeat('1', 65)))), '22023');
  perform _clr_tests.raises('R5 a pick whose longest term is under 3',
    format('select screening_v2.candidate_list_pick(%L::jsonb, 5)', @@ADMIN_Q@@ || '{"terms": ["a", "b"], "phone_terms": [null, null]}'), '22023');
  perform _clr_tests.raises('R5 review-next without a current one',
    format('select screening_v2.candidate_list_review_next(%L::jsonb, null)', @@ADMIN_Q@@), '22023');
end;
$$;

-- ═══ R6 privacy, and the walk from a candidate the filters no longer hold ═══
do $$
declare
  v jsonb;
begin
  -- A number is searched only with with_phone (admins): the same digits find nothing for a viewer.
  v := screening_v2.candidate_list_page(@@ADMIN_Q@@ || '{"terms": ["0000000003"], "phone_terms": ["0000000003"], "whole_phone": "0000000003"}', 10, 0);
  perform _clr_tests.assert('R6 an admin finds a candidate by phone digits', _clr_tests.ids(v) = array[@@C(3)@@]::text[]);
  v := screening_v2.candidate_list_page(@@VIEWER_Q@@ || '{"terms": ["0000000003"], "phone_terms": ["0000000003"], "whole_phone": "0000000003"}', 10, 0);
  perform _clr_tests.assert('R6 a viewer cannot find a candidate by phone digits, even with digits sent', (v->>'total')::integer = 0);
  v := screening_v2.candidate_list_page(@@VIEWER_Q@@, 50, 0);
  perform _clr_tests.assert('R6 a viewer gets no number and no phone reason',
    not exists (select 1 from jsonb_array_elements(v->'rows') t(r) where t.r->>'phone_e164' is not null or t.r->>'phone_state_reason' is not null));
  v := screening_v2.candidate_list_page(@@INTERVIEWER_Q@@, 50, 0);
  perform _clr_tests.assert('R6 an interviewer gets no number', not exists (select 1 from jsonb_array_elements(v->'rows') t(r) where t.r->>'phone_e164' is not null));
  perform _clr_tests.assert('R6 an interviewer sees only their own',
    not (@@C(22)@@ = any(_clr_tests.ids(v))) and jsonb_array_length(v->'rows') = 26);
  v := screening_v2.candidate_list_page(@@INTERVIEWER_Q@@, 5, 0, @@C(22)@@::uuid);
  perform _clr_tests.assert('R6 an interviewer cannot anchor on another owner''s candidate', (v->>'anchor_missing')::boolean);
  v := screening_v2.candidate_list_facets(@@INTERVIEWER_Q@@);
  perform _clr_tests.assert('R6 an interviewer''s counts leave out another owner''s candidate', (v->>'total')::integer = 26);
  -- Just marked: the list filtered to Not reviewed no longer holds candidate 9 (reviewed); the walk
  -- goes on from its place in the order, as the handed-over list did, not from the top.
  v := screening_v2.candidate_list_review_next(@@ADMIN_Q@@ || '{"review": "not_reviewed"}', @@C(9)@@::uuid);
  perform _clr_tests.assert('R6 next after a candidate the filters no longer hold continues from its place',
    v->>'next_id' = @@C(4)@@ and (v->>'others_not_reviewed')::integer = 3, v::text);
  v := screening_v2.candidate_list_review_next(@@ADMIN_Q@@ || '{"review": "reviewed"}', @@C(9)@@::uuid);
  perform _clr_tests.assert('R6 a list of reviewed candidates has nobody to walk to',
    v->>'next_id' is null and (v->>'others_not_reviewed')::integer = 0);
end;
$$;

-- ═══ R7 pending_refresh ══════════════════════════════════════════════════════
do $$
begin
  perform screening_v2.candidate_list_mark_dirty(array[@@C(3)@@::uuid]);
  perform _clr_tests.assert('R7 a mark in scope is pending for an admin',
    (screening_v2.candidate_list_page(@@ADMIN_Q@@, 10, 0)->>'pending_refresh')::integer = 1);
  perform _clr_tests.assert('R7 and for its owner',
    (screening_v2.candidate_list_facets(@@INTERVIEWER_Q@@)->>'pending_refresh')::integer = 1);
  perform screening_v2.candidate_list_mark_dirty(array[@@C(22)@@::uuid]);
  perform _clr_tests.assert('R7 another owner''s mark is not this interviewer''s',
    (screening_v2.candidate_list_review_next(@@INTERVIEWER_Q@@, @@C(3)@@::uuid)->>'pending_refresh')::integer = 1);
  perform _clr_tests.assert('R7 every mark counts for an admin',
    (screening_v2.candidate_dashboard_summary(@@ADMIN_Q@@)->>'pending_refresh')::integer = 2);
  perform _clr_tests.assert('R7 unclaimed marks are claimable',
    (screening_v2.candidate_list_page(@@ADMIN_Q@@, 10, 0)->>'repair_claimable')::boolean);
  -- The background refresher holds them: still pending, no longer for a read to repair.
  perform screening_v2.candidate_list_claim_dirty(10, 60, null);
  perform _clr_tests.assert('R7 marks under a live claim are pending but not claimable',
    (screening_v2.candidate_list_page(@@ADMIN_Q@@, 10, 0)->>'pending_refresh')::integer = 2
    and not (screening_v2.candidate_list_page(@@ADMIN_Q@@, 10, 0)->>'repair_claimable')::boolean);
  delete from screening_v2.candidate_list_dirty;
end;
$$;

-- ═══ R8 the pick ═════════════════════════════════════════════════════════════
do $$
declare
  v jsonb;
begin
  v := screening_v2.candidate_list_pick(@@ADMIN_Q@@ || '{"terms": ["made", "12"], "phone_terms": [null, null]}', 20);
  perform _clr_tests.assert('R8 every token must match the name or email',
    (select array_agg(t.x->>'id') from jsonb_array_elements(v->'candidates') t(x)) = array[@@C(12)@@]::text[], v::text);
  perform _clr_tests.assert('R8 a pick answers id, name, role, status key and what the booking line reads',
    (select array_agg(k order by k) from jsonb_object_keys(v->'candidates'->0) k)
      = array['dial_count', 'id', 'name', 'phone_state', 'phone_state_reason', 'role_id', 'status', 'status_key']);
  v := screening_v2.candidate_list_pick(@@ADMIN_Q@@ || '{"terms": ["made.up.3@"], "phone_terms": [null]}', 20);
  perform _clr_tests.assert('R8 the booking line''s facts are the candidate''s (dialed 3, the phone state and reason)',
    (select v->'candidates'->0 @> jsonb_build_object('status', f.status, 'phone_state', f.phone_state,
       'phone_state_reason', f.phone_state_reason, 'dial_count', f.dial_count)
       from screening_v2.candidate_list_facts f where f.candidate_id = @@C(3)@@)
    and (v->'candidates'->0->>'dial_count')::integer = 3, v::text);
  v := screening_v2.candidate_list_pick(@@ADMIN_Q@@ || '{"terms": ["made"], "phone_terms": [null]}', 3);
  perform _clr_tests.assert('R8 newest first, at most the limit',
    (select array_agg(x->>'id' order by i) from jsonb_array_elements(v->'candidates') with ordinality t(x, i))
      = array[@@C(26)@@, @@C(25)@@, @@C(24)@@]::text[], v::text);
  v := screening_v2.candidate_list_pick(@@INTERVIEWER_Q@@ || '{"terms": ["made.up.22"], "phone_terms": [null]}', 20);
  perform _clr_tests.assert('R8 an interviewer cannot pick another owner''s candidate', jsonb_array_length(v->'candidates') = 0);
  v := screening_v2.candidate_list_pick(@@ADMIN_Q@@ || '{"terms": ["0000000003"], "phone_terms": ["0000000003"], "whole_phone": "0000000003"}', 20);
  perform _clr_tests.assert('R8 the pick never searches phone numbers', jsonb_array_length(v->'candidates') = 0);
  v := screening_v2.candidate_list_pick(@@VIEWER_Q@@ || '{"terms": ["made.up.4@"], "phone_terms": [null]}', 20);
  perform _clr_tests.assert('R8 the viewer key for a dropped-before-screening cycle',
    v->'candidates'->0->>'status_key' = 'phone_failed', v::text);
end;
$$;

-- ═══ R9 the Dashboard summary ════════════════════════════════════════════════
do $$
declare
  d record;
  v jsonb;
  facets jsonb;
begin
  for d in select * from _clr_tests.dashboard loop
    v := screening_v2.candidate_dashboard_summary(d.q);
    facets := screening_v2.candidate_list_facets(d.q);
    perform _clr_tests.assert('R9 total ' || d.role, (v->'total') = (facets->'total'));
    perform _clr_tests.assert('R9 status counts ' || d.role, (v->'status') = (facets->'status'));
    perform _clr_tests.assert('R9 arriving ' || d.role, (v->'arriving') = (facets->'arriving'->'count'));
    perform _clr_tests.assert('R9 recent rows ' || d.role,
      (select array_agg(x->>'id' order by i) from jsonb_array_elements(v->'recent') with ordinality t(x, i)) = _clr_tests.texts(d.exp->'recent'), (v->'recent')::text);
    perform _clr_tests.assert('R9 every recent row carries its rubric ' || d.role,
      not exists (select 1 from jsonb_array_elements(v->'recent') t(x) where not (x ? 'rubric')));
    perform _clr_tests.assert('R9 recommendation distribution ' || d.role, (v->'recommendation_distribution') = (d.exp->'distribution'), v::text);
    perform _clr_tests.assert('R9 added per day ' || d.role, (v->'added_per_day') = (d.exp->'added_per_day'),
      (v->'added_per_day')::text || ' expected ' || (d.exp->'added_per_day')::text);
    perform _clr_tests.assert('R9 phone progress unknown ' || d.role, (v->'phone_progress_unknown') = (d.exp->'phone_progress_unknown'), v::text);
    perform _clr_tests.assert('R9 assessed count and score sum ' || d.role,
      (v->>'assessed_count')::integer = (d.exp->>'assessed_count')::integer
      and (v->>'score_sum')::numeric = (d.exp->>'score_sum')::numeric, v::text);
  end loop;
end;
$$;

-- ═══ R11 a review mark newer than the facts ═════════════════════════════════════
do $$
declare
  v jsonb;
  sid uuid;
begin
  -- Not reviewed, in the default order: 17, then 10, then 4. Candidate 10 is marked now; its facts
  -- still say not_reviewed (the refresher has not run), and it holds a dirty mark, as the mark's
  -- writer leaves it.
  select latest_session_id into sid from screening_v2.candidate_list_facts where candidate_id = @@C(10)@@;
  insert into screening_v2.phone_review_marks (session_id, candidate_id, reviewed_by) values (sid, @@C(10)@@, @@OWNER@@);
  perform screening_v2.candidate_list_mark_dirty(array[@@C(10)@@::uuid]);
  v := screening_v2.candidate_list_review_next(@@ADMIN_Q@@ || '{"review": "not_reviewed"}', @@C(17)@@::uuid);
  perform _clr_tests.assert('R11 a candidate marked a moment ago is never the target', v->>'next_id' = @@C(4)@@, v::text);
  perform _clr_tests.assert('R11 nor counted', (v->>'others_not_reviewed')::integer = 1, v::text);
  v := screening_v2.candidate_list_review_next(@@ADMIN_Q@@ || '{"terms": ["made"], "phone_terms": [null]}', @@C(17)@@::uuid);
  perform _clr_tests.assert('R11 with a search too', v->>'next_id' = @@C(4)@@ and (v->>'others_not_reviewed')::integer = 1, v::text);
  v := screening_v2.candidate_list_review_next(@@ADMIN_Q@@, @@C(10)@@::uuid);
  perform _clr_tests.assert('R11 from the marked one itself, the walk goes on and counts the others, and it is not open',
    v->>'next_id' = @@C(4)@@ and (v->>'others_not_reviewed')::integer = 2 and v->>'current_open' = 'false', v::text);
  v := screening_v2.candidate_list_review_next(@@ADMIN_Q@@, @@C(17)@@::uuid);
  perform _clr_tests.assert('R11 an unmarked not-reviewed current one is open', v->>'current_open' = 'true', v::text);
  v := screening_v2.candidate_list_review_next(@@INTERVIEWER_Q@@, @@C(22)@@::uuid);
  perform _clr_tests.assert('R11 another owner''s candidate is never open (as an id that does not exist)',
    v->>'current_open' = 'false', v::text);
  delete from screening_v2.phone_review_marks where session_id = sid;
  delete from screening_v2.candidate_list_dirty;
end;
$$;

-- ═══ R12 an ownership change before the facts refresh ═══════════════════════════
do $$
declare
  v jsonb;
  f jsonb;
  d jsonb;
begin
  update screening_v2.candidates set owner_id = @@OTHER_OWNER@@ where id = @@C(3)@@;
  v := screening_v2.candidate_list_page(@@INTERVIEWER_Q@@, 50, 0);
  f := screening_v2.candidate_list_facets(@@INTERVIEWER_Q@@);
  d := screening_v2.candidate_dashboard_summary(@@INTERVIEWER_Q@@);
  perform _clr_tests.assert('R12 the old owner no longer sees the row', not (@@C(3)@@ = any(_clr_tests.ids(v))), v::text);
  perform _clr_tests.assert('R12 and the counts agree with the rows',
    jsonb_array_length(v->'rows') = 25 and (v->>'total')::integer = 25 and (f->>'total')::integer = 25
    and (d->>'total')::integer = 25
    and (select sum(x.value::integer) from jsonb_each_text(f->'status') x) = 25, f::text);
  update screening_v2.candidates set owner_id = @@OWNER@@ where id = @@C(3)@@;
  delete from screening_v2.candidate_list_dirty;
end;
$$;

-- ═══ R13 readiness ═══════════════════════════════════════════════════════════════
-- The database is not only this fixture: the seed and suites run before this one leave candidates of
-- their own, with no facts row (and could leave facts rows of another version). The production rule
-- (every candidate has a current facts row) rightly calls that "not ready". So readiness is asserted on
-- a state this test controls: inside this rolled-back transaction every such candidate gets a facts row
-- of the current version, and every other facts row the current version; R13 then shows that one
-- foreign candidate without a facts row makes it not ready again; and their own state is put back.
do $$
declare
  v jsonb;
begin
  create table _clr_tests.r13_added as
    select c.id from screening_v2.candidates c
     where not exists (select 1 from screening_v2.candidate_list_facts f where f.candidate_id = c.id);
  create table _clr_tests.r13_versions as
    select f.candidate_id, f.facts_version from screening_v2.candidate_list_facts f where f.facts_version <> @@VERSION@@;
  insert into screening_v2.candidate_list_facts
    (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, in_flight_shell,
     facts_version, source_stamp, source_claimed_at)
  select c.id, c.role_id, c.owner_id, c.created_at, 'new', 'new', 'new', false, false, @@VERSION@@, md5(c.id::text), now()
    from screening_v2.candidates c join _clr_tests.r13_added a on a.id = c.id;
  update screening_v2.candidate_list_facts f set facts_version = @@VERSION@@
    from _clr_tests.r13_versions o where f.candidate_id = o.candidate_id;
  delete from screening_v2.candidate_list_dirty;
  raise notice 'CANDIDATE LIST R13 foreign candidates given a facts row: %, facts rows given the current version: %',
    (select count(*) from _clr_tests.r13_added), (select count(*) from _clr_tests.r13_versions);

  v := screening_v2.candidate_list_readiness(@@VERSION@@::smallint);
  perform _clr_tests.assert('R13 ready on the consistent fixture',
    v->>'other_version' = 'false' and v->>'missing' = 'false', v::text);
  v := screening_v2.candidate_list_readiness((@@VERSION@@ + 2)::smallint);
  perform _clr_tests.assert('R13 not ready when the facts are of another version', v->>'other_version' = 'true', v::text);
  insert into screening_v2.candidates (id, name, status, created_at)
    values ('0d000000-0000-4000-8000-000000000901', 'Arriving now', 'new', now());
  v := screening_v2.candidate_list_readiness(@@VERSION@@::smallint);
  perform _clr_tests.assert('R13 a fresh arrival with its mark does not stop readiness', v->>'missing' = 'false', v::text);
  delete from screening_v2.candidate_list_dirty;
  v := screening_v2.candidate_list_readiness(@@VERSION@@::smallint);
  perform _clr_tests.assert('R13 a candidate with no facts row and no mark does', v->>'missing' = 'true', v::text);
  delete from screening_v2.candidates where id = '0d000000-0000-4000-8000-000000000901';
  insert into screening_v2.candidates (id, name, status, created_at)
    values ('0d000000-0000-4000-8000-000000000902', 'Arrived long ago', 'new', now() - interval '1 hour');
  v := screening_v2.candidate_list_readiness(@@VERSION@@::smallint);
  perform _clr_tests.assert('R13 an old arrival with no facts row does, even with its mark', v->>'missing' = 'true', v::text);
  delete from screening_v2.candidates where id = '0d000000-0000-4000-8000-000000000902';
  delete from screening_v2.candidate_list_dirty;
  -- One candidate of another suite, without its facts row again: not ready (missing).
  if exists (select 1 from _clr_tests.r13_added) then
    delete from screening_v2.candidate_list_facts where candidate_id = (select min(id::text)::uuid from _clr_tests.r13_added);
    v := screening_v2.candidate_list_readiness(@@VERSION@@::smallint);
    perform _clr_tests.assert('R13 a candidate of another suite with no facts row stops readiness', v->>'missing' = 'true', v::text);
  end if;
  -- Their own state back.
  delete from screening_v2.candidate_list_facts f using _clr_tests.r13_added a where f.candidate_id = a.id;
  update screening_v2.candidate_list_facts f set facts_version = o.facts_version
    from _clr_tests.r13_versions o where f.candidate_id = o.candidate_id;
  delete from screening_v2.candidate_list_dirty;
end;
$$;

-- ═══ R10 scale: plans and timings at 50,000 candidates ═══════════════════════════
create function _clr_tests.timed(p_label text, p_sql text) returns numeric language plpgsql as $t$
declare
  t0 timestamptz := clock_timestamp();
  ms numeric;
begin
  execute p_sql;
  ms := round(extract(epoch from clock_timestamp() - t0) * 1000, 1);
  raise notice 'CANDIDATE LIST TIMING %: % ms', p_label, ms;
  return ms;
end;
$t$;

do $$
declare
  v_plan jsonb;
  v_types constant text := '(uuid, boolean, text[], text[], text[], text[], boolean, boolean, uuid, uuid, text, text, '
    || 'text[], text[], text, boolean, integer, integer, boolean, numeric, timestamptz, timestamptz, uuid, uuid, integer, jsonb, text, '
    || 'jsonb, text[], text[], timestamptz, timestamptz, timestamptz, timestamptz, text, uuid)'; -- 0207: $30..$34; 0218: $35; 0227: $36
  v_seq constant jsonpath := '$.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "candidates")';
  v_big_sort constant jsonpath := '$.** ? ((@."Node Type" == "Sort" || @."Node Type" == "Incremental Sort") && @."Actual Rows" > 2011)';
  v_topn constant jsonpath := '$.** ? (@."Sort Method" == "top-N heapsort")';
  v_facts_wide constant jsonpath := '$.** ? (@."Relation Name" == "candidate_list_facts" && @."Actual Rows" > 2011)';
  v_cand_wide constant jsonpath := '$.** ? (@."Relation Name" == "candidates" && (@."Actual Rows" > 2011 || @."Node Type" == "Bitmap Heap Scan"))';
  v_fold_per_row constant jsonpath := '$.** ? (@."Filter" like_regex "fold_search_text")';
  o text;
  w text;
  v_off integer;
  v_args text;
  v_label text;
  v_q jsonb;
  v_term text;
begin
  insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
  select ('0f100000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'scale cand-' || lpad(n::text, 5, '0'),
         'scale.' || n || '@gmail.example', 'queued', @@ROLE@@::uuid,
         case n % 3 when 0 then @@OWNER@@::uuid when 1 then @@OTHER_OWNER@@::uuid end,
         timestamptz '2026-01-01' + make_interval(secs => n * 37)
    from generate_series(1, 50000) n;
  insert into screening_v2.candidate_list_facts
    (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
     latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, facts_version, source_stamp, source_claimed_at)
  select c.id, c.role_id, c.owner_id, c.created_at, 'queued', 'queued', 'queued', false,
         case when random() < 0.005 then null else 1 end,
         case when random() < 0.3 then round((random() * 100)::numeric, 1) end, null,
         case when random() < 0.5 then 'not_reviewed' end, random() < 0.01,
         case when random() < 0.6 then c.created_at end, @@VERSION@@, md5(c.id::text), now()
    from screening_v2.candidates c where c.id::text like '0f100000-%';
  delete from screening_v2.candidate_list_dirty;
  -- The hourly compaction of the cube's deltas (0188), as in the steady state.
  perform screening_v2.candidate_list_cube_rebuild();
  analyze screening_v2.candidates;
  analyze screening_v2.candidate_list_facts;
  analyze screening_v2.candidate_list_search;
  analyze screening_v2.candidate_list_cube;

  -- Every order x direction, page 1 and page 200, staff and an interviewer.
  foreach o in array array['default', 'arrivals_in_place', 'score_desc', 'score_asc', 'waiting_desc', 'waiting_asc'] loop
    foreach w in array array['staff', 'interviewer'] loop
      execute 'prepare clr_page ' || v_types || ' as '
        || screening_v2.candidate_list_rows_sql(o, 0, w = 'staff', 'offset');
      foreach v_off in array array[0, 1990] loop
        v_args := case w when 'staff' then 'null, true' else quote_literal(@@OWNER@@) || ', true' end
          || ', ''{}'', ''{}'', ''{}'', ''{}'', false, false, null, null, null, null, ''{}'', ''{}'', null, '
          || case w when 'staff' then 'true' else 'false' end || ', 11, ' || v_off || ', null, null, null, null, null, null, 10, ''[]'', null, null, ''{}'', ''{}'', null, null, null, null, null, null';
        execute 'explain (analyze, format json) execute clr_page(' || v_args || ')' into v_plan;
        v_label := format('R10 %s, %s, offset %s', o, w, v_off);
        perform _clr_tests.assert(v_label || ': no sequential read of candidates', not jsonb_path_exists(v_plan, v_seq), v_plan::text);
        perform _clr_tests.assert(v_label || ': no sort of more than the bounded rows',
          not jsonb_path_exists(v_plan, v_big_sort) and not jsonb_path_exists(v_plan, v_topn), v_plan::text);
        perform _clr_tests.assert(v_label || ': at most the bounded facts keys read', not jsonb_path_exists(v_plan, v_facts_wide), v_plan::text);
        perform _clr_tests.assert(v_label || ': at most the bounded candidates read', not jsonb_path_exists(v_plan, v_cand_wide), v_plan::text);
        raise notice 'CANDIDATE LIST PLAN %: % ms', v_label, v_plan->0->'Execution Time';
        if o = 'default' and w = 'interviewer' and v_off = 0 then
          raise notice 'CANDIDATE LIST PLAN SHAPE %: %', v_label, v_plan::text;
        end if;
      end loop;
      deallocate clr_page;
    end loop;
  end loop;

  -- A search of one term of 3 or more characters reads the stored text's trigram index.
  execute 'prepare clr_search ' || v_types || ' as '
    || screening_v2.candidate_list_rows_sql('arrivals_in_place', 1, true, 'offset');
  execute 'explain (analyze, format json) execute clr_search(null, true, ''{}'', ''{}'', ''{}'', ''{}'', false, false, null, null, null, null, '
    || '''{%cand-01999%}'', ''{NULL}'', null, true, 11, 0, null, null, null, null, null, null, 10, ''[]'', null, null, ''{}'', ''{}'', null, null, null, null, null, null)'
    into v_plan;
  perform _clr_tests.assert('R10 a rare search reads no candidates sequentially', not jsonb_path_exists(v_plan, v_seq), v_plan::text);
  -- The planner picks the stored text's trigram index or a read of that narrow table by cost; either
  -- way no row calls the fold (0189's expression did, once per candidate).
  perform _clr_tests.assert('R10 a rare search folds no row', not jsonb_path_exists(v_plan, v_fold_per_row), v_plan::text);
  raise notice 'CANDIDATE LIST PLAN rare search uses the trigram index: %',
    jsonb_path_exists(v_plan, '$.** ? (@."Index Name" == "idx_candidate_list_search_text_trgm")');
  raise notice 'CANDIDATE LIST PLAN rare search page: % ms', v_plan->0->'Execution Time';
  foreach v_term in array array['e', 'ga', 'gmail', 'cand-01999'] loop
    execute 'explain (analyze, format json) execute clr_search(null, true, ''{}'', ''{}'', ''{}'', ''{}'', false, false, null, null, null, null, '
      || quote_literal('{%' || v_term || '%}') || ', ''{NULL}'', null, true, 11, 0, null, null, null, null, null, null, 10, ''[]'', null, null, ''{}'', ''{}'', null, null, null, null, null, null)'
      into v_plan;
    perform _clr_tests.assert('R10 search ' || v_term || ' reads no candidates sequentially', not jsonb_path_exists(v_plan, v_seq), v_plan::text);
    perform _clr_tests.assert('R10 search ' || v_term || ' folds no row', not jsonb_path_exists(v_plan, v_fold_per_row), v_plan::text);
    perform _clr_tests.assert('R10 search ' || v_term || ' reads at most the bounded candidates', not jsonb_path_exists(v_plan, v_cand_wide), v_plan::text);
    raise notice 'CANDIDATE LIST PLAN search page "%": % ms', v_term, v_plan->0->'Execution Time';
  end loop;
  deallocate clr_search;

  -- Timings: the stored text against 0189's expression, and whole reads with a search.
  foreach v_term in array array['e', 'ga', 'gmail', 'cand-01999'] loop
    perform _clr_tests.timed('match count "' || v_term || '", 0189 expression on candidates',
      format('select count(*) from screening_v2.candidates c where screening_v2.fold_search_text(coalesce(c.name, %L) || E%L || coalesce(c.email, %L)) like %L',
             '', '\n', '', '%' || v_term || '%'));
    perform _clr_tests.timed('match count "' || v_term || '", stored text',
      format('select count(*) from screening_v2.candidate_list_search s where s.search_text like %L', '%' || v_term || '%'));
    v_q := @@ADMIN_Q@@ || jsonb_build_object('terms', jsonb_build_array(v_term), 'phone_terms', jsonb_build_array(null));
    perform _clr_tests.timed('candidate_list_page "' || v_term || '"', format('select screening_v2.candidate_list_page(%L::jsonb, 10, 0)', v_q));
    perform _clr_tests.timed('candidate_list_facets "' || v_term || '"', format('select screening_v2.candidate_list_facets(%L::jsonb)', v_q));
    perform _clr_tests.timed('candidate_list_review_next "' || v_term || '"',
      format('select screening_v2.candidate_list_review_next(%L::jsonb, %L::uuid)', v_q, '0f100000-0000-4000-8000-000000000007'));
  end loop;
  perform _clr_tests.timed('candidate_list_page no search', format('select screening_v2.candidate_list_page(%L::jsonb, 10, 0)', @@ADMIN_Q@@));
  perform _clr_tests.timed('candidate_list_facets no search', format('select screening_v2.candidate_list_facets(%L::jsonb)', @@ADMIN_Q@@));
  perform _clr_tests.timed('candidate_list_page interviewer score asc page 200',
    format('select screening_v2.candidate_list_page(%L::jsonb, 10, 1990)', @@INTERVIEWER_Q@@ || '{"order": "score_asc"}'));
  perform _clr_tests.timed('candidate_list_review_next interviewer',
    format('select screening_v2.candidate_list_review_next(%L::jsonb, %L::uuid)', @@INTERVIEWER_Q@@, '0f100000-0000-4000-8000-000000000003'));
  perform _clr_tests.timed('candidate_dashboard_summary', format('select screening_v2.candidate_dashboard_summary(%L::jsonb)', @@ADMIN_Q@@));
  perform _clr_tests.timed('candidate_list_readiness', format('select screening_v2.candidate_list_readiness(%s::smallint)', @@VERSION@@));
end;
$$;

-- ═══ R15 the rubric at scale: jobs of 5,000 and 20,000 among the 50,000 ═══════════════
do $$
declare
  v_plan jsonb;
  v_types constant text := '(uuid, boolean, text[], text[], text[], text[], boolean, boolean, uuid, uuid, text, text, '
    || 'text[], text[], text, boolean, integer, integer, boolean, numeric, timestamptz, timestamptz, uuid, uuid, integer, jsonb, text, jsonb, '
    || 'text[], text[], timestamptz, timestamptz, timestamptz, timestamptz, text, uuid)'; -- 0207: $30..$34; 0218: $35; 0227: $36
  v_seq_cand constant jsonpath := '$.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "candidates")';
  v_seq_facts constant jsonpath := '$.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "candidate_list_facts")';
  v_job_index constant jsonpath := '$.** ? (@."Index Name" == "idx_candidate_list_facts_job_mapping")';
  v_scope record;
  v_earlier text;
  v_ticks jsonb;
  v_job uuid;
  v_size integer;
  v_q jsonb;
  v_args text;
  v_work_mem constant text := current_setting('work_mem');
begin
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
  values
    ('0c100000-0000-4000-8000-000000000001', 'clr-scale-job-small', @@ROLE@@, @@OWNER@@, 'clr-stage-ai', 'clr-stage-ta', 'enabled', 'manual', 'phone_primary', null),
    ('0c100000-0000-4000-8000-000000000002', 'clr-scale-job-large', @@ROLE@@, @@OWNER@@, 'clr-stage-ai', 'clr-stage-ta', 'enabled', 'manual', 'phone_primary', null);
  select * into v_scope from screening_v2.candidate_list_rubric_scope('0c100000-0000-4000-8000-000000000001');
  select screening_v2.rubric_metric_def(m.instruction, m.rubric) into v_earlier
    from screening_v2.role_scorecard_version_metrics m
    join screening_v2.role_scorecard_versions v on v.id = m.scorecard_version_id
   where v.role_id = @@ROLE@@::uuid and v.version = 1 and m.metric_key = 'communication';
  -- 5,000 candidates on the small job (n % 10 = 0), 20,000 on the large one (n % 10 in 1..4), each rated:
  -- communication 1..4 (one in seven under the EARLIER definition), compensation_fit 1..3 or null.
  update screening_v2.candidate_list_facts f
     set ashby_job_mapping_id = case when x.n % 10 = 0 then '0c100000-0000-4000-8000-000000000001'::uuid
                                     else '0c100000-0000-4000-8000-000000000002'::uuid end,
         rubric = jsonb_build_object('role_id', @@ROLE@@, 'ratings', jsonb_build_object(
           'communication', jsonb_build_array(1 + x.n % 4,
             case when x.n % 7 = 0 then v_earlier else (select m->>'def' from jsonb_array_elements(v_scope.metrics) m where m->>'key' = 'communication') end),
           'compensation_fit', jsonb_build_array(case when x.n % 5 = 0 then null else 1 + x.n % 3 end,
             (select m->>'def' from jsonb_array_elements(v_scope.metrics) m where m->>'key' = 'compensation_fit'))))
    from (select f2.candidate_id, right(f2.candidate_id::text, 12)::integer as n
            from screening_v2.candidate_list_facts f2 where f2.candidate_id::text like '0f100000-%') x
   where f.candidate_id = x.candidate_id and x.n % 10 between 0 and 4;
  delete from screening_v2.candidate_list_dirty;
  perform screening_v2.candidate_list_cube_rebuild();
  analyze screening_v2.candidate_list_facts;
  analyze screening_v2.ashby_job_mappings;
  analyze screening_v2.candidate_list_cube;
  v_ticks := jsonb_build_array(jsonb_build_object('key', 'communication', 'levels', jsonb_build_array(3, 4),
    'def', (select m->>'def' from jsonb_array_elements(v_scope.metrics) m where m->>'key' = 'communication'), 'retired', false));

  execute 'prepare clr_group ' || v_types || ' as ' || screening_v2.candidate_list_rubric_group_sql();
  execute 'prepare clr_rpage ' || v_types || ' as ' || screening_v2.candidate_list_rows_sql('default', 0, true, 'offset');
  foreach v_size in array array[5000, 20000] loop
    v_job := case v_size when 5000 then '0c100000-0000-4000-8000-000000000001'::uuid else '0c100000-0000-4000-8000-000000000002'::uuid end;
    v_args := 'null, true, ''{}'', ''{}'', ''{}'', ''{}'', false, false, null, ' || quote_literal(v_job) || ', null, null, ''{}'', ''{}'', null, true, ';
    -- Bounded memory: under a work_mem of 2 MB the pass writes no temporary file.
    perform set_config('work_mem', '2MB', true);
    execute 'explain (analyze, buffers, format json) execute clr_group(' || v_args || 'null, null, null, null, null, null, null, null, null, '
      || quote_literal('[]') || ', ' || quote_literal(@@ROLE@@) || ', ' || quote_literal(v_scope.metrics::text) || ', ''{}'', ''{}'', null, null, null, null, null, null)' into v_plan;
    perform set_config('work_mem', v_work_mem, true);
    perform _clr_tests.assert(format('R15 the Rubric group of a job of %s reads no candidates', v_size), not jsonb_path_exists(v_plan, v_seq_cand), v_plan::text);
    perform _clr_tests.assert(format('R15 the Rubric group of a job of %s writes no temporary file under 2 MB of work_mem', v_size),
      not jsonb_path_exists(v_plan, '$.** ? (@."Temp Written Blocks" > 0)'), v_plan::text);
    raise notice 'CANDIDATE LIST PLAN Rubric group, job of %: % ms; job index: %; sequential facts read: %; temp blocks written: %', v_size,
      v_plan->0->'Execution Time', jsonb_path_exists(v_plan, v_job_index), jsonb_path_exists(v_plan, v_seq_facts),
      coalesce((select sum((x #>> '{}')::bigint) from jsonb_path_query(v_plan, '$.**."Temp Written Blocks"') x), 0);
    execute 'explain (analyze, format json) execute clr_rpage(' || v_args || '11, 0, null, null, null, null, null, null, 10, '
      || quote_literal(v_ticks::text) || ', ' || quote_literal(@@ROLE@@) || ', null, ''{}'', ''{}'', null, null, null, null, null, null)' into v_plan;
    perform _clr_tests.assert(format('R15 a ticked page of a job of %s reads no candidates sequentially', v_size), not jsonb_path_exists(v_plan, v_seq_cand), v_plan::text);
    perform _clr_tests.assert(format('R15 a ticked page of a job of %s reads at most the page''s candidates', v_size),
      not jsonb_path_exists(v_plan, '$.** ? (@."Relation Name" == "candidates" && @."Actual Rows" > 11)'), v_plan::text);
    raise notice 'CANDIDATE LIST PLAN ticked page, job of %: % ms; job index: %; sequential facts read: %', v_size,
      v_plan->0->'Execution Time', jsonb_path_exists(v_plan, v_job_index), jsonb_path_exists(v_plan, v_seq_facts);
    if v_size = 20000 then
      raise notice 'CANDIDATE LIST PLAN SHAPE ticked page, job of 20000: %', v_plan::text;
    end if;
    v_q := @@ADMIN_Q@@ || jsonb_build_object('job_id', v_job);
    perform _clr_tests.timed(format('candidate_list_facets job of %s, no ticks (the Rubric group)', v_size),
      format('select screening_v2.candidate_list_facets(%L::jsonb)', v_q));
    v_q := v_q || jsonb_build_object('rubric', '[{"key": "communication", "levels": [3, 4]}]'::jsonb);
    perform _clr_tests.timed(format('candidate_list_facets job of %s, ticked', v_size), format('select screening_v2.candidate_list_facets(%L::jsonb)', v_q));
    perform _clr_tests.timed(format('candidate_list_facets job of %s, ticked, rubric_group false', v_size),
      format('select screening_v2.candidate_list_facets(%L::jsonb)', v_q || '{"rubric_group": false}'));
    perform _clr_tests.timed(format('candidate_list_page job of %s, ticked', v_size), format('select screening_v2.candidate_list_page(%L::jsonb, 10, 0)', v_q));
    perform _clr_tests.timed(format('candidate_list_page job of %s, ticked, page 100', v_size), format('select screening_v2.candidate_list_page(%L::jsonb, 10, 990)', v_q));
    perform _clr_tests.timed(format('candidate_list_review_next job of %s, ticked', v_size),
      format('select screening_v2.candidate_list_review_next(%L::jsonb, %L::uuid)', v_q, '0f100000-0000-4000-8000-000000000010'));
  end loop;
  deallocate clr_group;
  deallocate clr_rpage;
  -- The group counts what the page would count (a spot check at scale against a direct count).
  v_q := screening_v2.candidate_list_facets(@@ADMIN_Q@@ || '{"job_id": "0c100000-0000-4000-8000-000000000001"}')->'rubric';
  perform _clr_tests.assert('R15 the group of the small job counts its 5,000',
    (v_q->>'rated_total')::integer = 5000
    and (select sum(x::integer) from jsonb_array_elements_text(v_q->'metrics'->0->'counts') x)
        = (select count(*) from screening_v2.candidate_list_facts f
            where f.ashby_job_mapping_id = '0c100000-0000-4000-8000-000000000001' and right(f.candidate_id::text, 12)::integer % 7 <> 0)
    and (v_q->>'earlier_version')::integer
        = (select count(*) from screening_v2.candidate_list_facts f
            where f.ashby_job_mapping_id = '0c100000-0000-4000-8000-000000000001' and right(f.candidate_id::text, 12)::integer % 7 = 0), v_q::text);
end;
$$;

-- ═══ R14 an interviewer's notifications by index ══════════════════════════════════
do $$
declare
  v_plan jsonb;
begin
  insert into screening_v2.notification_intents (kind, candidate_id, idempotency_key, created_at)
  select 'assessment_ready', ('0f100000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'clr-intent-' || n,
         timestamptz '2026-02-01' + make_interval(mins => n)
    from generate_series(1, 50000, 2) n;
  analyze screening_v2.notification_intents;
  execute format('explain (analyze, format json) select ni.id from screening_v2.notification_intents ni '
    || 'join screening_v2.candidates c on c.id = ni.candidate_id where c.owner_id = %L '
    || 'order by ni.created_at desc, ni.id limit 100', @@OWNER@@) into v_plan;
  raise notice 'CANDIDATE LIST PLAN notifications join: % ms', v_plan->0->'Execution Time';
  perform _clr_tests.assert('R14 the intents are not read sequentially',
    not jsonb_path_exists(v_plan, '$.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "notification_intents")'), v_plan::text);
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _clr_tests.passed;
  raise notice 'CANDIDATE LIST READS: % assertions passed', n;
end;
$$;

rollback;
`;
