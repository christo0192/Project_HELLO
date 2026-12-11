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
const NOT_A_CANDIDATE = '0d000000-0000-4000-8000-000000000999';

interface OracleCase {
  name: string;
  role: Role;
  search: string;
  parsed: { filters: Record<string, unknown>; view: { page: number; size: number; sort: string | null; dir: string } };
  page: { ids: string[]; total: number };
  facets: Record<string, unknown>;
  review_next: Array<{ current: string; next_id: string | null; others_not_reviewed: number }>;
}

function oracleCases(): OracleCase[] {
  return (JSON.parse(readFileSync(CASES_FILE, 'utf8')) as { cases: OracleCase[] }).cases;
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
  const version = factsVersion(true);
  const fact = facts.map((f) => `(${[
    lit(f.candidate_id), lit(f.role_id), lit(f.owner_id), lit(f.created_at), lit(f.status), lit(f.status_key),
    lit(f.status_key_viewer), lit(f.decision_blocked), lit(f.latest_session_id), lit(f.latest_recommendation),
    lit(f.latest_score), lit(f.resume_review), lit(f.intake_type), lit(f.ashby_job_mapping_id), lit(f.dial_count),
    lit(f.phone_state), lit(f.phone_state_reason), lit(f.last_dialed_at), lit(f.review_state), lit(f.reviewed_at),
    lit(f.reviewed_by), lit(f.in_flight_shell), lit(f.waiting_since), String(version), `md5(${lit(f.candidate_id)})`, 'now()',
  ].join(', ')})`).join(',\n  ');
  return `insert into auth.users (id, email) values
  ${users};
insert into screening_v2.roles (id, title, owner_id) values (${lit(FIXTURE_ROLE)}, 'Made-up role', ${lit(FIXTURE_OWNER)});
-- The fixture's job mappings: Live, Paused, Out of sync, and an archived one (stored paused: an archived
-- mapping may not be enabled). The fixture's mapping with an unknown status cannot exist in the table
-- (its CHECK); a candidate whose facts name it reads as no job, which is what the list shows for it.
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
values
  (${lit(MAP_ENABLED)}, 'clr-job-live', ${lit(FIXTURE_ROLE)}, ${lit(FIXTURE_OWNER)}, 'clr-stage-ai', 'clr-stage-ta', 'enabled', 'manual', 'phone_primary', null),
  (${lit(MAP_PAUSED)}, 'clr-job-paused', ${lit(FIXTURE_ROLE)}, ${lit(FIXTURE_OWNER)}, 'clr-stage-ai', 'clr-stage-ta', 'paused', 'manual', 'phone_primary', null),
  (${lit(MAP_DRIFT)}, 'clr-job-drift', ${lit(FIXTURE_ROLE)}, ${lit(FIXTURE_OWNER)}, 'clr-stage-ai', 'clr-stage-ta', 'drift', 'manual', 'phone_primary', null),
  (${lit(MAP_ARCHIVED)}, 'clr-job-archived', ${lit(FIXTURE_ROLE)}, ${lit(FIXTURE_OWNER)}, 'clr-stage-ai', 'clr-stage-ta', 'paused', 'manual', 'phone_primary', '2026-11-20T00:05:00Z');
insert into screening_v2.candidates
  (id, name, email, phone_e164, phone_valid, skills, experience_years, status, role_id, owner_id, created_at, decision_use_blocked_at)
values
  ${cand};
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, latest_session_id,
   latest_recommendation, latest_score, resume_review, intake_type, ashby_job_mapping_id, dial_count, phone_state,
   phone_state_reason, last_dialed_at, review_state, reviewed_at, reviewed_by, in_flight_shell, waiting_since,
   facts_version, source_stamp, source_claimed_at)
values
  ${fact};
-- The inserts above marked every candidate dirty (0188's trigger); the facts are current, so none is.
delete from screening_v2.candidate_list_dirty;`;
}

function casesSql(cases: OracleCase[]): string {
  const values = cases.map((c, i) => {
    const parsed = readCase(c);
    const q = buildCandidateListQuery(PRINCIPALS[c.role], parsed.filters, parsed.view);
    const exp = { ids: c.page.ids, total: c.page.total, facets: c.facets, review_next: c.review_next };
    return `(${i + 1}, ${lit(c.name)}, ${lit(c.role)}, ${jsonLit(q)}, ${parsed.view.size}, ${(parsed.view.page - 1) * parsed.view.size}, ${jsonLit(exp)})`;
  });
  return `create table _clr_tests.cases (n integer primary key, name text not null, role text not null, q jsonb not null,
  lim integer not null, off integer not null, exp jsonb not null);
insert into _clr_tests.cases (n, name, role, q, lim, off, exp) values
${values.join(',\n')};`;
}

function legacyRowsSql(): string {
  const values = (['admin', 'viewer', 'interviewer'] as const).map((role) => {
    const q = buildCandidateListQuery(PRINCIPALS[role], parseOk('').filters, parseOk('').view);
    // owner_id is in the snapshot only because the in-memory double answers every column; the list
    // never selects it (LIST_CANDIDATE_COLUMNS).
    const rows = legacyRows(role).map(({ owner_id: _owner, ...rest }) => rest);
    return `(${lit(role)}, ${jsonLit(q)}, ${jsonLit(rows)})`;
  });
  return `create table _clr_tests.legacy (role text primary key, q jsonb not null, exp jsonb not null);
insert into _clr_tests.legacy (role, q, exp) values
${values.join(',\n')};`;
}

function dashboardSql(): string {
  const values = (['admin', 'viewer', 'interviewer'] as const).map((role) => {
    const rows = legacyRows(role);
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
    };
    const q = buildCandidateListQuery(PRINCIPALS[role], parseOk('').filters, parseOk('').view);
    return `(${lit(role)}, ${jsonLit(q)}, ${jsonLit(exp)})`;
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
    ...buildCandidateListQuery(PRINCIPALS.interviewer, parseOk('').filters, parseOk('').view), ...extra,
  });
  return TEMPLATE
    .replace('@@SEED@@', seedSql(candidates, facts))
    .replace('@@CASES@@', casesSql(cases))
    .replace('@@LEGACY@@', legacyRowsSql())
    .replace('@@DASHBOARD@@', dashboardSql())
    .replace(/@@ADMIN_Q@@/g, admin())
    .replace(/@@VIEWER_Q@@/g, viewer())
    .replace(/@@INTERVIEWER_Q@@/g, interviewer())
    .replace(/@@C\((\d+)\)@@/g, (_m, n: string) => lit(fcid(Number(n))))
    .replace(/@@NOT_A_CANDIDATE@@/g, lit(NOT_A_CANDIDATE));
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
    expect(interviewer).toMatchObject({ owner_id: FIXTURE_OWNER, staff: true, with_phone: false, whole_phone: null });
  });

  it('refuses what the legacy list refuses, and a repeated key', () => {
    expect(candidateListQuerySchema.safeParse({ role: 'not-a-uuid' }).success).toBe(false);
    expect(candidateListQuerySchema.safeParse({ status: ['queued', 'new'] }).success).toBe(false);
    expect(candidateListQuerySchema.safeParse({ q: 'x'.repeat(1001) }).success).toBe(false);
    // Unknown keys are dropped (a newer web may send one), not refused.
    expect(candidateListQuerySchema.safeParse({ rubric: 'x:1', current: 'y' }).success).toBe(true);
  });
});

describe('the SQL assertion file is the rendering of the oracle', () => {
  it('candidate_list_reads_assert.sql equals the rendering (UPDATE_CANDIDATE_LIST_SQL=1 rewrites it)', () => {
    const text = renderSql(candidates, facts, oracleCases());
    if (process.env.UPDATE_CANDIDATE_LIST_SQL === '1') writeFileSync(SQL_FILE, text, 'utf8');
    expect(readFileSync(SQL_FILE, 'utf8')).toBe(text);
  });

  it('the seeded facts are the refresher\'s own, for every fixture candidate', () => {
    expect(facts.length).toBe(27);
    expect(new Set(facts.map((f) => f.candidate_id))).toEqual(new Set(candidates.map((c) => c.id as string)));
  });
});

const TEMPLATE = `-- 0187 (M045 S10): the server-side Candidates list reads, run for real against the meaning of the page.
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
--   R1 catalog posture: the five reads are executable by service_role only; the helpers by nobody but
--      their owner; every function is SECURITY DEFINER with a pinned search_path, the reads STABLE.
--   R2 every case of the oracle (each role, filter value, search, sort, page size, page): the page's
--      rows in order and its total, every count, and the "Next not reviewed" walk from each start.
--   R3 every field of every row equals the legacy list's row for that role (the phone number to admins
--      only, the phone reason to staff only).
--   R4 keyset: \`after\` and \`before\` reproduce the numbered pages, in every order.
--   R5 bounds: the offset cap, the limits, a missing anchor, a malformed query object.
--   R6 privacy: phone search only with with_phone; an interviewer cannot anchor on, walk to or count
--      another owner's candidate; "next" after a candidate the filters no longer hold (just marked).
--   R7 pending_refresh counts the marks in the caller's scope.
--   R8 the pick.
--   R9 the Dashboard summary.
--   R10 scale: on 30,000 generated rows, EXPLAIN of page 1 (and page 200, and a search) reads no table
--       of candidates sequentially, and the search uses 0189's trigram index.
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
    if k in ('created_at', 'last_dialed_at', 'reviewed_at') then
      if not _clr_tests.same_instant(got->k, exp->k) then return k; end if;
    elsif (got->k) is distinct from (exp->k) then
      return k;
    end if;
  end loop;
  if (select count(*) from jsonb_object_keys(got)) <> (select count(*) from jsonb_object_keys(exp)) then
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

-- ═══ R1 catalog posture ══════════════════════════════════════════════════════
do $$
declare
  f text;
  r text;
begin
  foreach f in array array[
    'candidate_list_page(jsonb,integer,integer,uuid,uuid)', 'candidate_list_facets(jsonb)',
    'candidate_list_review_next(jsonb,uuid)', 'candidate_list_pick(jsonb,integer)', 'candidate_dashboard_summary(jsonb)'] loop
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
    'candidate_list_after_sql(text)', 'candidate_list_from_sql(text)', 'candidate_list_row_sql()',
    'candidate_list_rows_sql(text,integer,boolean,text)', 'candidate_list_total_sql(integer,boolean)'] loop
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      perform _clr_tests.assert('R1 ' || r || ' may not execute the helper ' || f,
        not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
  end loop;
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
  for c in select * from _clr_tests.cases order by n loop
    e := c.exp;
    v := screening_v2.candidate_list_page(c.q, c.lim, c.off);
    perform _clr_tests.assert('R2 rows ' || c.name, _clr_tests.ids(v) = _clr_tests.texts(e->'ids'),
      array_to_string(_clr_tests.ids(v), ' ') || ' expected ' || array_to_string(_clr_tests.texts(e->'ids'), ' '));
    perform _clr_tests.assert('R2 total ' || c.name, (v->>'total')::bigint = (e->>'total')::bigint, v->>'total');
    perform _clr_tests.assert('R2 pending ' || c.name, (v->>'pending_refresh')::integer = 0);

    f := screening_v2.candidate_list_facets(c.q);
    foreach k in array array['total', 'status', 'recommendation', 'resume_review', 'intake_type', 'assessed_total',
                             'job_state', 'review', 'visible', 'phone_progress_unknown', 'phone_searchable'] loop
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
        and (got->>'others_not_reviewed')::bigint = (rn->>'others_not_reviewed')::bigint,
        got::text || ' expected ' || rn::text);
    end loop;
  end loop;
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
  perform _clr_tests.assert('R8 a pick answers id, name, role and status key only',
    (select array_agg(k order by k) from jsonb_object_keys(v->'candidates'->0) k) = array['id', 'name', 'role_id', 'status_key']);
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
    perform _clr_tests.assert('R9 recommendation distribution ' || d.role, (v->'recommendation_distribution') = (d.exp->'distribution'), v::text);
    perform _clr_tests.assert('R9 assessed count and score sum ' || d.role,
      (v->>'assessed_count')::integer = (d.exp->>'assessed_count')::integer
      and (v->>'score_sum')::numeric = (d.exp->>'score_sum')::numeric, v::text);
  end loop;
end;
$$;

-- ═══ R10 scale: the plans at 30,000 rows ═════════════════════════════════════
do $$
declare
  v_plan jsonb;
  v_types constant text := '(uuid, boolean, text[], text[], text[], text[], boolean, boolean, uuid, uuid, text, text, '
    || 'text[], text[], text, boolean, integer, integer, boolean, numeric, timestamptz, timestamptz, uuid, uuid, integer)';
  v_args text;
  v_seq constant jsonpath := '$.** ? (@."Node Type" == "Seq Scan" && @."Relation Name" == "candidates")';
begin
  insert into screening_v2.candidates (id, name, email, status, role_id, owner_id, created_at)
  select ('0f100000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'scale cand-' || lpad(n::text, 5, '0'),
         'scale.' || n || '@example.test', 'queued', ${lit(FIXTURE_ROLE)}::uuid, ${lit(FIXTURE_OWNER)}::uuid,
         timestamptz '2026-01-01' + make_interval(mins => n)
    from generate_series(1, 30000) n;
  insert into screening_v2.candidate_list_facts
    (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked,
     latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, facts_version, source_stamp, source_claimed_at)
  select c.id, c.role_id, c.owner_id, c.created_at, 'queued', 'queued', 'queued', false,
         case when random() < 0.3 then round((random() * 100)::numeric, 1) end, null,
         case when random() < 0.5 then 'not_reviewed' end, random() < 0.01, c.created_at, 2, md5(c.id::text), now()
    from screening_v2.candidates c where c.id::text like '0f100000-%';
  delete from screening_v2.candidate_list_dirty;
  analyze screening_v2.candidates;
  analyze screening_v2.candidate_list_facts;

  -- Page 1 of the default order, as an admin, no filter.
  execute 'prepare clr_page_default ' || v_types || ' as '
    || screening_v2.candidate_list_rows_sql('default', 0, true, 'offset');
  v_args := 'null, true, ''{}'', ''{}'', ''{}'', ''{}'', false, false, null, null, null, null, ''{}'', ''{}'', null, true, ';
  execute 'explain (format json) execute clr_page_default(' || v_args || '11, 0, null, null, null, null, null, null, 10)' into v_plan;
  perform _clr_tests.assert('R10 page 1 reads no candidates sequentially', not jsonb_path_exists(v_plan, v_seq), v_plan::text);
  perform _clr_tests.assert('R10 page 1 reads the facts by an index',
    jsonb_path_exists(v_plan, '$.** ? (@."Relation Name" == "candidate_list_facts" && @."Node Type" like_regex "Index")'), v_plan::text);
  execute 'explain (format json) execute clr_page_default(' || v_args || '11, 1990, null, null, null, null, null, null, 10)' into v_plan;
  perform _clr_tests.assert('R10 page 200 reads no candidates sequentially', not jsonb_path_exists(v_plan, v_seq), v_plan::text);
  deallocate clr_page_default;

  -- An interviewer's page 1.
  execute 'prepare clr_page_owner ' || v_types || ' as '
    || screening_v2.candidate_list_rows_sql('default', 0, false, 'offset');
  execute 'explain (format json) execute clr_page_owner(' || ${lit(`'${FIXTURE_OWNER}'`)}
    || ', true, ''{}'', ''{}'', ''{}'', ''{}'', false, false, null, null, null, null, ''{}'', ''{}'', null, false, 11, 0, null, null, null, null, null, null, 10)'
    into v_plan;
  perform _clr_tests.assert('R10 an interviewer''s page 1 reads no candidates sequentially', not jsonb_path_exists(v_plan, v_seq), v_plan::text);
  deallocate clr_page_owner;

  -- A search of one token of 3 or more characters: 0189's trigram index.
  execute 'prepare clr_page_search ' || v_types || ' as '
    || screening_v2.candidate_list_rows_sql('arrivals_in_place', 1, true, 'offset');
  execute 'explain (format json) execute clr_page_search(null, true, ''{}'', ''{}'', ''{}'', ''{}'', false, false, null, null, null, null, '
    || '''{%cand-01999%}'', ''{NULL}'', null, true, 11, 0, null, null, null, null, null, null, 10)'
    into v_plan;
  perform _clr_tests.assert('R10 a search reads no candidates sequentially', not jsonb_path_exists(v_plan, v_seq), v_plan::text);
  perform _clr_tests.assert('R10 a search uses the trigram index',
    jsonb_path_exists(v_plan, '$.** ? (@."Index Name" == "idx_candidates_search_text_trgm")'), v_plan::text);
  deallocate clr_page_search;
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
