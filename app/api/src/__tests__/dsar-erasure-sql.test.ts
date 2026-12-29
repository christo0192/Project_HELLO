/**
 * The candidate deletion and the candidate export (lib/dsar.ts) on real SQL: every migration applied to a real Postgres
 * (PGlite), and the real deleteDSAR and exportDSAR through a small PostgREST-shaped client. The in-memory doubles
 * accept any column name; here a column that does not exist, a foreign key and a trigger answer as in
 * production. No real service and no real person.
 *
 * PGlite is not a dependency of this package, so this runs only when WHATSAPP_E2E_PGLITE names a folder
 * whose node_modules holds @electric-sql/pglite (like the WhatsApp end-to-end suites); otherwise it is
 * skipped. The Supabase CI workflow sets it and fails on a skip.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteDSAR, exportDSAR, UNDELETABLE_TABLES } from '../lib/dsar.js';
import { getActiveLegalHolds, isErasureBlocked, isUnderLegalHold } from '../lib/retention.js';

const PGLITE_DIR = process.env.WHATSAPP_E2E_PGLITE;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

type Row = Record<string, any>;
type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; affectedRows?: number }>; exec: (sql: string) => Promise<unknown>; close: () => Promise<void> };
type Op = 'select' | 'insert' | 'update' | 'delete' | 'rpc';

const BOOTSTRAP = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create role supabase_admin nologin; create role authenticator nologin;
create schema extensions; create extension pgcrypto with schema extensions;
create schema auth; create schema storage;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, phone text,
  raw_app_meta_data jsonb default '{}', raw_user_meta_data jsonb default '{}', is_sso_user boolean default false,
  email_confirmed_at timestamptz, last_sign_in_at timestamptz, banned_until timestamptz, deleted_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now(), aud text, role text);
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id),
  provider text, provider_id text, identity_data jsonb default '{}', email text, last_sign_in_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());
create table auth.sessions (id uuid primary key default gen_random_uuid(), user_id uuid, aal text, not_after timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now());
create table auth.mfa_amr_claims (id uuid primary key default gen_random_uuid(), session_id uuid, authentication_method text,
  created_at timestamptz default now(), updated_at timestamptz default now());
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create table storage.buckets (id text primary key, name text, public boolean default false, owner uuid,
  file_size_limit bigint, allowed_mime_types text[], created_at timestamptz default now(), updated_at timestamptz default now());
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text,
  owner uuid, metadata jsonb, path_tokens text[], created_at timestamptz default now(), updated_at timestamptz default now(), last_accessed_at timestamptz);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
create function storage.filename(name text) returns text language sql immutable as $$ select (string_to_array(name, '/'))[array_length(string_to_array(name, '/'), 1)] $$;
create function storage.extension(name text) returns text language sql immutable as $$ select 'x' $$;
grant usage on schema auth, storage, extensions to anon, authenticated, service_role;
create publication supabase_realtime;
set search_path = "$user", public, extensions;
`;


const stripPsql = (sql: string) => sql.split('\n').filter((l) => !/^\s*\\/.test(l)).join('\n');

/** The next operation on this table (or this function) answers a database error instead of running. */
let failOnce: { target: string; op: Op } | null = null;
const takeFailure = (target: string, op: Op): boolean => {
  if (failOnce?.target !== target || failOnce.op !== op) return false;
  failOnce = null;
  return true;
};

/** The part of the service-role client these two use, over PGlite: one statement per call, as PostgREST does. */
function sqlClient(db: Db): SupabaseClient {
  const answer = (error: unknown) => ({ data: null, error: { code: (error as { code?: string }).code, message: (error as Error).message } });
  const from = (table: string) => {
    let op: Op = 'select';
    let payload: Row = {};
    let columns = '*';
    let one: 'single' | 'maybeSingle' | null = null;
    let tail = '';
    let order = '';
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => `$${params.push(v)}`;
    const run = async () => {
      if (takeFailure(table, op)) return { data: null, error: { code: 'XX000', message: 'injected' } };
      const target = `screening_v2.${table}`;
      const cond = () => (where.length > 0 ? ` where ${where.join(' and ')}` : '');
      let sql = `select ${columns} from ${target}${cond()}${order}${tail}`;
      if (op === 'delete') sql = `delete from ${target}${cond()} returning *`;
      if (op === 'update') sql = `update ${target} set ${Object.entries(payload).map(([k, v]) => `${k} = ${bind(v)}`).join(', ')}${cond()} returning *`;
      if (op === 'insert') sql = `insert into ${target} (${Object.keys(payload).join(', ')}) values (${Object.values(payload).map(bind).join(', ')}) returning *`;
      try {
        const { rows } = await db.query(sql, params);
        if (one === null) return { data: rows, error: null };
        if (rows.length > 1 || (one === 'single' && rows.length === 0)) return { data: null, error: { code: 'PGRST116', message: 'not one row' } };
        return { data: rows[0] ?? null, error: null };
      } catch (error) {
        return answer(error);
      }
    };
    const q: Record<string, any> = {
      select: (cols = '*') => { if (op === 'select') columns = cols; return q; },
      insert: (p: Row) => { op = 'insert'; payload = p; return q; },
      update: (p: Row) => { op = 'update'; payload = p; return q; },
      delete: () => { op = 'delete'; return q; },
      eq: (c: string, v: unknown) => { where.push(`${c} = ${bind(v)}`); return q; },
      is: (c: string, v: null) => { where.push(`${c} is ${String(v)}`); return q; },
      in: (c: string, vs: unknown[]) => { where.push(vs.length > 0 ? `${c} in (${vs.map(bind).join(', ')})` : 'false'); return q; },
      order: (c: string, o?: { ascending?: boolean }) => { order = `${order ? `${order},` : ' order by'} ${c}${o?.ascending === false ? ' desc' : ''}`; return q; },
      not: (c: string, _is: string, v: null) => { where.push(`${c} is not ${String(v)}`); return q; },
      range: (from: number, to: number) => { tail = ` limit ${to - from + 1} offset ${from}`; return q; },
      limit: (n: number) => { tail = ` limit ${n}`; return q; },
      single: () => { one = 'single'; return q; },
      maybeSingle: () => { one = 'maybeSingle'; return q; },
      then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => run().then(ok, bad),
    };
    return q;
  };
  const rpc = async (fn: string, args: Row = {}) => {
    if (takeFailure(fn, 'rpc')) return { data: null, error: { code: 'XX000', message: 'injected' } };
    try {
      const { rows } = await db.query(`select screening_v2.${fn}(${Object.keys(args).map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, Object.values(args));
      return { data: rows[0]?.r ?? null, error: null };
    } catch (error) {
      return answer(error);
    }
  };
  return { from, rpc } as unknown as SupabaseClient;
}

/** The provenance sentinel of a row from before provenance existed (0005): the CHECK needs a valid one. */
const PROVENANCE = '{"schema_version":0,"provider":"legacy","requestedModel":"unknown","workload":"unknown","prompt_template_version":"legacy","timestamp":"1970-01-01T00:00:00Z"}';
const STAFF = '00000000-0000-4000-8000-0000000000aa';

describe.skipIf(!PGLITE_DIR)('candidate deletion on real SQL (PGlite, every migration)', () => {
  let db: Db;
  let client: SupabaseClient;
  const rows = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
  const id = async (sql: string, params: unknown[] = []) => String((await rows(sql, params))[0]!.id);

  /** One invented person with every kind of row an interview leaves, and an open deletion request. */
  async function person() {
    const resume = await id(`insert into screening_v2.resumes (file_name, text_extracted) values ('cv.pdf', 'invented') returning id`);
    const candidate = await id(`insert into screening_v2.candidates (name, resume_id) values ('Test Person', $1) returning id`, [resume]);
    const sessions: string[] = [];
    for (let n = 0; n < 2; n += 1) {
      const session = await id(`insert into screening_v2.call_sessions (candidate_id, status) values ($1, 'created') returning id`, [candidate]);
      sessions.push(session);
      await db.query(`insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text) values ($1, 0, 'bot', 'q'), ($1, 1, 'candidate', 'a')`, [session]);
    }
    // A rescore: the second assessment points at the first (ON DELETE RESTRICT).
    const first = await id(`insert into screening_v2.assessments (session_id, candidate_id, provenance) values ($1, $2, $3) returning id`, [sessions[0], candidate, PROVENANCE]);
    await db.query(`insert into screening_v2.assessments (session_id, candidate_id, provenance, revision, supersedes_assessment_id) values ($1, $2, $4, 2, $3)`, [sessions[0], candidate, first, PROVENANCE]);
    await db.query(`insert into screening_v2.candidate_invites (candidate_id, session_id, token_digest, expires_at, created_by) values ($1, $2, encode(extensions.gen_random_bytes(32), 'hex'), now() + interval '1 day', $3)`, [candidate, sessions[1], STAFF]);
    await db.query(`insert into screening_v2.consent_records (candidate_id) values ($1)`, [candidate]);
    // Append-only tables whose triggers allow a cascade from the parent row only.
    await db.query(`insert into screening_v2.recruiter_notes (candidate_id, author_id, note) values ($1, $2, 'note')`, [candidate, STAFF]);
    await db.query(`insert into screening_v2.recording_integrity_events (session_id, event_type) values ($1, 'deleted')`, [sessions[0]]);
    const dsar = await id(`insert into screening_v2.data_subject_requests (candidate_id, request_type, requested_by) values ($1, 'delete', $2) returning id`, [candidate, STAFF]);
    return { candidate, resume, sessions, first, dsar };
  }
  type Person = Awaited<ReturnType<typeof person>>;

  /** How many rows of each kind the person still has. */
  const left = async (p: Person) => (await rows(
    `select (select count(*)::int from screening_v2.candidates where id = $1) as candidate,
            (select count(*)::int from screening_v2.resumes where id = $2) as resume,
            (select count(*)::int from screening_v2.call_sessions where candidate_id = $1) as sessions,
            (select count(*)::int from screening_v2.transcript_turns where session_id = any($3::uuid[])) as turns,
            (select count(*)::int from screening_v2.assessments where candidate_id = $1) as assessments,
            (select count(*)::int from screening_v2.candidate_invites where candidate_id = $1) as invites,
            (select count(*)::int from screening_v2.recruiter_notes where candidate_id = $1) as notes`,
    [p.candidate, p.resume, `{${p.sessions.join(',')}}`],
  ))[0];
  const ALL = { candidate: 1, resume: 1, sessions: 2, turns: 4, assessments: 2, invites: 1, notes: 1 };
  const NONE = { candidate: 0, resume: 0, sessions: 0, turns: 0, assessments: 0, invites: 0, notes: 0 };
  const request = async (p: Person) => (await rows(`select request_status, legal_hold_blocked, notes from screening_v2.data_subject_requests where id = $1`, [p.dsar]))[0];
  const audits = async (p: Person) => rows(`select action, outcome, details from screening_v2.governance_audit where entity_id = $1 order by created_at`, [p.candidate]);
  const hold = (type: string, entity: string) => db.query(
    `insert into screening_v2.legal_holds (entity_type, entity_id, hold_reason, hold_source, placed_by) values ($1, $2, 'case', 'litigation_hold', $3)`, [type, entity, STAFF]);
  const run = (p: Person) => deleteDSAR(p.dsar, STAFF, client);
  const ashbyLink = (p: Person) => id(
    `insert into screening_v2.ashby_application_links (external_application_id, external_candidate_id, external_job_id, candidate_id) values ($1, $2, 'job', $3) returning id`,
    [`app-${p.candidate}`, `cand-${p.candidate}`, p.candidate]);
  const linkState = async (link: string) => (await rows(`select terminal_state, terminal_reason from screening_v2.ashby_application_links where id = $1`, [link]))[0];
  /** A phone engagement with its Ashby link: the rows nearly every imported person has. */
  const phoneEngagement = async (p: Person) => {
    const role = await id(`insert into screening_v2.roles (title) values ('Role') returning id`);
    const link = await ashbyLink(p);
    await db.query(`insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id) values ($1, $2, $3)`, [link, p.candidate, role]);
    return link;
  };

  beforeAll(async () => {
    const base = path.join(PGLITE_DIR!, 'node_modules', '@electric-sql', 'pglite', 'dist');
    const load = async (file: string) => import(pathToFileURL(path.join(base, file)).href);
    const { PGlite } = await load('index.js');
    const { pgcrypto } = await load('contrib/pgcrypto.js');
    const { pg_trgm } = await load('contrib/pg_trgm.js');
    const { unaccent } = await load('contrib/unaccent.js');
    db = new PGlite({ extensions: { pgcrypto, pg_trgm, unaccent } }) as Db;
    await db.exec(BOOTSTRAP);
    const dir = path.join(REPO, 'app/supabase/migrations');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) await db.exec(stripPsql(readFileSync(path.join(dir, f), 'utf8')));
    client = sqlClient(db);
  }, 120_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(() => {
    failOnce = null;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('deletes a person without phone records completely, leaves everybody else, and writes a success audit', async () => {
    const p = await person();
    const other = await person();
    const result = await run(p);
    expect(result).toMatchObject({ success: true, blockedByLegalHolds: [] });
    expect(await left(p)).toEqual(NONE);
    expect(await left(other)).toEqual(ALL);
    expect(await audits(p)).toEqual([expect.objectContaining({ action: 'data_deleted', outcome: 'success' })]);
    // Nothing in the schema still carries the person's id, a session id or the resume id in a uuid column. The
    // candidate list's work queue holds the bare id until its worker finds the person gone and removes the mark.
    const columns = await rows(
      `select c.relname as t, a.attname as c from pg_attribute a join pg_class c on c.oid = a.attrelid
        where c.relnamespace = 'screening_v2'::regnamespace and c.relkind = 'r' and a.atttypid = 'uuid'::regtype and a.attnum > 0 and not a.attisdropped`);
    const found: string[] = [];
    for (const { t, c } of columns) {
      const [{ n }] = await rows(`select count(*)::int as n from screening_v2.${t} where ${c} = any($1::uuid[])`, [`{${[p.candidate, p.resume, ...p.sessions].join(',')}}`]) as [Row];
      if (n > 0 && t !== 'candidate_list_dirty') found.push(`${t}.${c}`);
    }
    expect(found).toEqual([]);
  });

  it.each([
    ['one hold on the candidate', async (p: Person) => { await hold('candidate', p.candidate); }, 1],
    ['two holds on the candidate', async (p: Person) => { await hold('candidate', p.candidate); await hold('candidate', p.candidate); }, 2],
    ['two holds on one session', async (p: Person) => { await hold('session', p.sessions[1]!); await hold('session', p.sessions[1]!); }, 2],
    ['a hold on a transcript', async (p: Person) => { await hold('transcript', p.sessions[0]!); }, 1],
    ['a hold on a recording whose session has no file stored', async (p: Person) => { await hold('recording', p.sessions[0]!); }, 1],
    ['a hold on an assessment', async (p: Person) => { await hold('assessment', p.first); }, 1],
    ['a hold on the resume', async (p: Person) => { await hold('resume', p.resume); }, 1],
  ])('%s: nothing is deleted and the request says it is blocked', async (_name, place, count) => {
    const p = await person();
    await place(p);
    const result = await run(p);
    expect(result.success).toBe(false);
    expect(result.blockedByLegalHolds).toHaveLength(count);
    expect(await left(p)).toEqual(ALL);
    expect(await request(p)).toMatchObject({ request_status: 'pending', legal_hold_blocked: true });
    expect(await audits(p)).toEqual([expect.objectContaining({ action: 'erasure_blocked_legal_hold', outcome: 'blocked' })]);
  });

  it('two holds, or two erasure exceptions, on one entity count as a hold for every check', async () => {
    const p = await person();
    expect(await isUnderLegalHold('candidate', p.candidate, undefined, client)).toBe(false);
    expect(await isErasureBlocked('candidate', p.candidate, client)).toBe(false);
    await hold('candidate', p.candidate);
    await hold('candidate', p.candidate);
    expect(await isUnderLegalHold('candidate', p.candidate, undefined, client)).toBe(true);
    expect(await isErasureBlocked('candidate', p.candidate, client)).toBe(true);
    expect(await getActiveLegalHolds('candidate', p.candidate, client)).toHaveLength(2);
    for (let n = 0; n < 2; n += 1) {
      await db.query(`insert into screening_v2.erasure_exceptions (entity_type, entity_id, exception_type, reason, granted_by) values ('recording', $1, 'regulatory', 'r', $2)`, [p.sessions[0], STAFF]);
    }
    expect(await isErasureBlocked('recording', p.sessions[0]!, client)).toBe(true);
  });

  it('a person with phone records: nothing is deleted or changed, the request stays in progress, the audit says why', async () => {
    const p = await person();
    const link = await phoneEngagement(p);
    const result = await run(p);
    expect(result).toMatchObject({ success: false, deletedEntities: [], failure: { stage: 'undeletable_records', code: 'undeletable_records_present' } });
    expect(await left(p)).toEqual(ALL);
    expect((await rows(`select terminal_state from screening_v2.ashby_application_links where id = $1`, [link]))[0]).toEqual({ terminal_state: null });
    expect(await request(p)).toMatchObject({ request_status: 'in_progress', notes: expect.stringContaining('undeletable_records_present') });
    expect(await audits(p)).toEqual([expect.objectContaining({
      action: 'data_deleted', outcome: 'failure', details: { dsar_id: p.dsar, stage: 'undeletable_records', code: 'undeletable_records_present', tables: ['phone_engagements'], do_not_call: 'no_number' },
    })]);
  });

  it.each<[string, (p: Person) => Promise<unknown>, Row]>([
    ['an uploaded resume', (p) => db.query(`update screening_v2.resumes set file_path = 'u/cv.pdf' where id = $1`, [p.resume]), { resume_file: true, recordings: 0 }],
    ['a call recording', (p) => db.query(`update screening_v2.call_sessions set recording_object_key = 'r/a.mp3' where id = $1`, [p.sessions[1]]), { resume_file: false, recordings: 1 }],
  ])('%s that is still in storage stops the deletion, so its only pointer is kept', async (_name, store, details) => {
    const p = await person();
    const link = await ashbyLink(p);
    await store(p);
    expect(await run(p)).toMatchObject({ success: false, deletedEntities: [], failure: { stage: 'stored_files', code: 'stored_files_present' } });
    expect(await left(p)).toEqual(ALL);
    expect(await linkState(link)).toEqual({ terminal_state: null, terminal_reason: null });
    expect(await audits(p)).toEqual([expect.objectContaining({ outcome: 'failure', details: expect.objectContaining(details) })]);
  });

  it('an active erasure exception stops the deletion; a withdrawn one does not', async () => {
    const p = await person();
    await db.query(`insert into screening_v2.erasure_exceptions (entity_type, entity_id, exception_type, reason, granted_by) values ('session', $1, 'regulatory', 'r', $2)`, [p.sessions[0], STAFF]);
    expect(await run(p)).toMatchObject({ success: false, failure: { code: 'erasure_exception_active' } });
    expect(await left(p)).toEqual(ALL);
    await db.query(`update screening_v2.erasure_exceptions set revoked_at = now(), revoked_by = $2 where entity_id = $1`, [p.sessions[0], STAFF]);
    expect(await run(p)).toMatchObject({ success: true });
  });

  it.each(['rejected', 'cancelled'])('a %s request deletes nothing and keeps its status', async (status) => {
    const p = await person();
    await db.query(`update screening_v2.data_subject_requests set request_status = $2, rejection_reason = $3 where id = $1`, [p.dsar, status, status === 'rejected' ? 'r' : null]);
    expect(await run(p)).toMatchObject({ success: false, failure: { code: 'request_closed' } });
    expect(await left(p)).toEqual(ALL);
    expect(await request(p)).toMatchObject({ request_status: status });
  });

  describe('the do-not-call list', () => {
    const NUMBER = '+919000000001';
    const withNumber = async (number = NUMBER) => {
      const p = await person();
      await db.query(`update screening_v2.candidates set phone_e164 = $2, phone_valid = true where id = $1`, [p.candidate, number]);
      return p;
    };
    const listed = (number = NUMBER) => rows(
      `select candidate_id, reason, source, created_by from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex($1)`, [number]);
    const said = async (p: Person) => ((await audits(p)).at(-1)!.details as Row).do_not_call;
    beforeEach(async () => { await db.query(`delete from screening_v2.phone_suppressions`); });

    it('a deleted person is on it, by the hash of the number alone, and also when somebody applies with that number again', async () => {
      const p = await withNumber();
      expect(await run(p)).toMatchObject({ success: true });
      expect(await left(p)).toEqual(NONE);
      expect(await said(p)).toBe('added');
      expect(await listed()).toEqual([{ candidate_id: null, reason: 'operator', source: 'operator', created_by: STAFF }]);
      const again = await withNumber();
      // The question every dial asks (0208), and the way an admin lifts it for the new application (0094).
      const blocked = async () => (await rows(
        `select exists (select 1 from screening_v2.phone_suppressions s, screening_v2.candidates c where c.id = $1
           and (s.phone_sha256 = screening_v2.sha256_hex(c.phone_e164) or s.candidate_id = c.id)) as b`, [again.candidate]))[0]!.b;
      expect(await blocked()).toBe(true);
      expect((await client.rpc('release_candidate_phone_suppression', { p_candidate_id: again.candidate, p_actor_id: STAFF })).data).toMatchObject({ status: 'ok', released: 1 });
      expect(await blocked()).toBe(false);
    });

    it.each<[string, (p: Person) => Promise<unknown>]>([
      ['phone records', (p) => phoneEngagement(p)],
      ['a legal hold', (p) => hold('candidate', p.candidate)],
      ['an uploaded resume', (p) => db.query(`update screening_v2.resumes set file_path = 'u/cv.pdf' where id = $1`, [p.resume])],
    ])('%s: the deletion cannot go on, but the calls stop all the same', async (_name, place) => {
      const p = await withNumber();
      await place(p);
      expect(await run(p)).toMatchObject({ success: false });
      expect(await left(p)).toEqual(ALL);
      expect(await listed()).toEqual([{ candidate_id: p.candidate, reason: 'operator', source: 'operator', created_by: STAFF }]);
      expect(await said(p)).toBe('added');
      // What the route's refusal text is made from.
      expect(await run(p)).toMatchObject({ success: false, doNotCall: 'already_listed' });
    });

    it('an open phone interview with a dial in the queue: the queued job is closed, the interview stays whole', async () => {
      const p = await withNumber();
      await phoneEngagement(p);
      const attempt = await id(
        `insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, kind, ist_date, prior_engagement_state, session_id)
         select id, 1, 1, 'reconnect', current_date, 'reconnecting', $2 from screening_v2.phone_engagements where candidate_id = $1 returning id`, [p.candidate, p.sessions[0]]);
      await db.query(`update screening_v2.call_sessions set status = 'in_progress' where id = $1`, [p.sessions[0]]);
      const dial = await id(`insert into screening_v2.job_queue (name, dedup_key) values ('phone.dial', 'phone.dial:' || $1) returning id`, [attempt]);
      const other = await id(`insert into screening_v2.job_queue (name, dedup_key) values ('phone.dial', 'phone.dial:' || gen_random_uuid()) returning id`);
      const interview = async () => rows(
        `select s.status, a.state, e.state as engagement from screening_v2.phone_call_attempts a join screening_v2.call_sessions s on s.id = a.session_id
           join screening_v2.phone_engagements e on e.id = a.engagement_id where a.id = $1`, [attempt]);
      const before = await interview();
      expect(await run(p)).toMatchObject({ success: false, failure: { code: 'undeletable_records_present' } });
      expect(await rows(`select id, status, error_message from screening_v2.job_queue where id = any($1::uuid[]) order by status`, [`{${dial},${other}}`]))
        .toEqual([{ id: dial, status: 'failed', error_message: 'phone_suppressed' }, { id: other, status: 'pending', error_message: null }]);
      expect(await interview()).toEqual(before);
      expect(await left(p)).toEqual(ALL);
      expect(await listed()).toHaveLength(1);
    });

    it('an open interview without phone records is deleted like a finished one', async () => {
      const p = await withNumber();
      await db.query(`update screening_v2.call_sessions set status = 'in_progress' where id = $1`, [p.sessions[1]]);
      expect(await run(p)).toMatchObject({ success: true });
      expect(await left(p)).toEqual(NONE);
      expect(await listed()).toHaveLength(1);
    });

    it('an entry the person made stays as it is, and a second run changes nothing', async () => {
      const p = await withNumber();
      await db.query(`insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source) values ($1, screening_v2.sha256_hex($2), 'candidate_opt_out', 'candidate')`, [p.candidate, NUMBER]);
      failOnce = { target: 'transcript_turns', op: 'delete' };
      expect(await run(p)).toMatchObject({ success: false });
      expect(await run(p)).toMatchObject({ success: true });
      expect(await said(p)).toBe('already_listed');
      expect(await listed()).toEqual([{ candidate_id: null, reason: 'candidate_opt_out', source: 'candidate', created_by: null }]);
    });

    it('the list cannot be written: nothing is deleted, and the request can be run again', async () => {
      const p = await withNumber();
      failOnce = { target: 'suppress_candidate_phone', op: 'rpc' };
      expect(await run(p)).toMatchObject({ success: false, deletedEntities: [], failure: { stage: 'do_not_call', code: 'do_not_call_write_error' } });
      expect(await left(p)).toEqual(ALL);
      expect(await request(p)).toMatchObject({ request_status: 'in_progress' });
      expect(await run(p)).toMatchObject({ success: true });
      expect(await listed()).toHaveLength(1);
    });

    it.each([
      ['a rejected request', `request_status = 'rejected', rejection_reason = 'r'`],
      ['a cancelled request', `request_status = 'cancelled'`],
      ['a request for a copy of the data', `request_type = 'export'`],
      ['a request for a correction', `request_type = 'correct'`],
    ])('%s puts nobody on it', async (_name, change) => {
      const p = await withNumber();
      await db.query(`update screening_v2.data_subject_requests set ${change} where id = $1`, [p.dsar]);
      expect(await run(p)).toMatchObject({ success: false });
      expect(await listed()).toEqual([]);
    });

    it('a person without a number is not on it, and the answer says so; the API may call the function', async () => {
      const p = await person();
      expect(await run(p)).toMatchObject({ success: true });
      expect(await said(p)).toBe('no_number');
      expect(await rows(`select count(*)::int as n from screening_v2.phone_suppressions`)).toEqual([{ n: 0 }]);
      expect(await rows(`select has_function_privilege('service_role', 'screening_v2.suppress_candidate_phone(uuid, text, text, uuid, timestamptz)', 'execute') as ok`)).toEqual([{ ok: true }]);
    });
  });

  it('a run that stops halfway has already closed the Ashby link, so nothing new can start for the person', async () => {
    const p = await person();
    const link = await ashbyLink(p);
    failOnce = { target: 'transcript_turns', op: 'delete' };
    expect(await run(p)).toMatchObject({ success: false, failure: { stage: 'transcripts' } });
    expect(await linkState(link)).toEqual({ terminal_state: 'deleted', terminal_reason: 'subject_erasure' });
    expect(await run(p)).toMatchObject({ success: true });
    expect(await left(p)).toEqual(NONE);
  });

  it('a run that stops after the hold is gone no longer says it is blocked by a hold', async () => {
    const p = await person();
    await hold('candidate', p.candidate);
    await run(p);
    await db.query(`update screening_v2.legal_holds set released_at = now(), released_by = $2 where entity_id = $1`, [p.candidate, STAFF]);
    failOnce = { target: 'transcript_turns', op: 'delete' };
    await run(p);
    expect(await request(p)).toMatchObject({ request_status: 'in_progress', legal_hold_blocked: false });
  });

  // A new table that points at a person's rows without a cascade would stop the deletion halfway. It must be
  // added to UNDELETABLE_TABLES, or deleted by the routine, before this test passes again.
  it('knows every table whose foreign key can refuse the deletion', async () => {
    const blocking = await rows(
      `with recursive gone(t) as (
         select ('screening_v2.' || x)::regclass::oid from unnest(array['candidates', 'call_sessions', 'assessments', 'resumes', 'transcript_turns', 'candidate_invites']) x
         union
         select c.conrelid from pg_constraint c join gone g on c.confrelid = g.t where c.contype = 'f' and c.confdeltype = 'c')
       select distinct k.relname as t from pg_constraint c join gone g on c.confrelid = g.t join pg_class k on k.oid = c.conrelid
        where c.contype = 'f' and c.confdeltype in ('a', 'r') and c.conrelid <> c.confrelid order by 1`);
    // (A rescore points at the assessment before it in the same table; one statement deletes both.) The
    // reconciliation log refuses by its append-only trigger, not by a foreign key.
    expect(blocking.map((b) => b.t)).toEqual(UNDELETABLE_TABLES.filter((x) => x !== 'reconciliation_log'));
  });

  it('a reconciliation log row about the person (append-only) stops the deletion before anything is deleted', async () => {
    const p = await person();
    await db.query(
      `insert into screening_v2.reconciliation_log (run_id, issue_signature, issue_category, session_id) values (gen_random_uuid(), $1, 'stuck_session', $2)`,
      [`sig-${p.dsar}`, p.sessions[0]]);
    const result = await run(p);
    expect(result).toMatchObject({ success: false, failure: { code: 'undeletable_records_present' } });
    expect(await left(p)).toEqual(ALL);
  });

  it.each<[string, Op]>([
    ['transcript_turns', 'delete'], ['assessments', 'delete'], ['candidate_invites', 'delete'],
    ['call_sessions', 'delete'], ['resumes', 'delete'], ['candidates', 'delete'],
  ])('a failed %s step stops, is audited, and a second run finishes the deletion', async (target, op) => {
    const p = await person();
    failOnce = { target, op };
    const failed = await run(p);
    expect(failed.success).toBe(false);
    expect((await left(p))!.candidate).toBe(1);
    expect(await request(p)).toMatchObject({ request_status: 'in_progress' });
    expect(await audits(p)).toEqual([expect.objectContaining({ action: 'data_deleted', outcome: 'failure' })]);
    expect(await run(p)).toMatchObject({ success: true });
    expect(await left(p)).toEqual(NONE);
  });

  describe('the export', () => {
    async function exportable() {
      const p = await person();
      const file = await id(`insert into screening_v2.data_subject_requests (candidate_id, request_type, requested_by) values ($1, 'export', $2) returning id`, [p.candidate, STAFF]);
      await db.query(`update screening_v2.candidates set consent_source = 'recording_consent' where id = $1`, [p.candidate]);
      return { ...p, file };
    }
    const state = async (dsar: string) => (await rows(`select request_status, reviewed_by, fulfilled_at from screening_v2.data_subject_requests where id = $1`, [dsar]))[0]!;

    it('holds every part of the person, the words of every call and the resume included, and is then fulfilled', async () => {
      const p = await exportable();
      await person();
      const result = await exportDSAR(p.file, client);
      expect(result!.sessions).toHaveLength(2);
      expect(result!.assessments).toHaveLength(2);
      expect(result!.transcripts.map((t: Row) => t.text).sort()).toEqual(['a', 'a', 'q', 'q']);
      expect(new Set(result!.transcripts.map((t: Row) => t.session_id))).toEqual(new Set(result!.sessions.map((s: Row) => s.id)));
      expect(result!.resumes).toEqual([expect.objectContaining({ id: p.resume, file_name: 'cv.pdf', text_extracted: 'invented' })]);
      expect(await state(p.file)).toMatchObject({ request_status: 'fulfilled', reviewed_by: STAFF });
    });

    it('holds the words of every call of a person with more calls than one read asks for', async () => {
      const p = await exportable();
      await db.query(`with more as (insert into screening_v2.call_sessions (candidate_id, status) select $1, 'created' from generate_series(1, 101) returning id)
        insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text) select id, 0, 'candidate', 'more' from more`, [p.candidate]);
      const result = await exportDSAR(p.file, client);
      expect(result!.sessions).toHaveLength(103);
      expect(result!.transcripts.filter((t: Row) => t.text === 'more')).toHaveLength(101);
      expect(result!.transcripts).toHaveLength(105);
    });

    it('opened again, it stays fulfilled with its first date', async () => {
      const p = await exportable();
      await exportDSAR(p.file, client);
      const first = await state(p.file);
      expect((await exportDSAR(p.file, client))!.transcripts).toHaveLength(4);
      expect(await state(p.file)).toEqual(first);
    });

    it.each(['candidates', 'call_sessions', 'assessments', 'transcript_turns', 'resumes'])('%s cannot be read: no file, and the request stays in progress', async (table) => {
      const p = await exportable();
      failOnce = { target: table, op: 'select' };
      await expect(exportDSAR(p.file, client)).rejects.toThrow(/^dsar_\w+_read_failed$/);
      expect(await state(p.file)).toMatchObject({ request_status: 'in_progress', fulfilled_at: null });
    });
  });
});
