-- M047 reads / migration 0201: Ask Hiku's read-only database access, on real Postgres.
--
-- One transaction, rolled back: nothing is left behind. Sections:
--   1. the role: NOLOGIN, no attributes, no inheritance; no login role (authenticator, anon,
--      authenticated, service_role) is a member of it;
--   2. schemas: hiku_reader may USE hiku_read only (not screening_v2, auth, storage, extensions, vault,
--      net when present; `public` keeps Postgres' default USAGE for PUBLIC, but no table there is readable,
--      it is not on the function's search_path and the word is refused) and may CREATE nowhere; nobody
--      else may use hiku_read;
--   3. the views: every hiku_read relation is a view; hiku_reader may SELECT and nothing else; anon,
--      authenticated, service_role and PUBLIC may not read them; hiku_reader reads no screening_v2,
--      auth, storage, public or extensions table; no column name looks like a secret, token, link, hash or consent proof;
--   4. the function: owned by hiku_reader, SECURITY DEFINER, STABLE, its settings pinned (search_path,
--      statement_timeout, lock_timeout, work_mem, no parallel workers, no JIT), executable by
--      service_role only;
--   5. the second wall: every attack string is refused with SQLSTATE 22023 and its reason;
--   6. read-only below the wall: as hiku_reader a write, a screening_v2 read and an auth read fail on
--      privileges; a STABLE plpgsql function cannot write, run a data-changing CTE or lock rows;
--   7. results: decision-use block suppression, 200 rows + more, the 512 KB cut, literals that contain
--      blocked words, non-ASCII inside literals;
--   7b. calibration slice 3 (0223): the archive reason text, the TA's feedback, notes and read state, with a
--      decision-use block, a restriction request, a private note, HIKU's own bot card and note, and a gone card.
--   7c. own reviews (0229): the current review and its criteria; null verdict fields under a decision-use block;
--      rows left out under a restriction request and once superseded; stale after a newer non-R1 assessment
--      (an R1 one does not count) and after 90 days.
--   7d. ready-made reports (0236): ta_decisions (0198's rule per application, equal to candidate_ta_decisions; the IST day
--      of the decision; has_ai_scorecard; a blocked candidate's null row; restricted, erased and public-booking rows
--      left out) and ashby_stages, read through the report's own grouped query.
-- The 5 s statement timeout cancelling a running query (through PostgREST, and in SQL with the timeout
-- set before the call as PostgREST sets it) needs a real server clock: scripts/test-hiku-read.sh.

begin;

create schema _hkr;

create function _hkr.eq(p_label text, p_got text, p_want text) returns void language plpgsql as $$
begin
  if p_got is distinct from p_want then
    raise exception '%: expected %, got %', p_label, coalesce(p_want, '<null>'), coalesce(p_got, '<null>');
  end if;
end $$;

-- Sections 1-4 collect EVERY difference and raise once at the end (so one CI run shows them all).
create table _hkr.diff (label text, got text, want text);
create function _hkr.expect(p_label text, p_got text, p_want text) returns void language plpgsql as $$
begin
  if p_got is distinct from p_want then
    insert into _hkr.diff values (p_label, coalesce(p_got, '<null>'), coalesce(p_want, '<null>'));
  end if;
end $$;

-- Expects hiku_read_query(p_sql) to be refused (22023) with a message containing p_reason.
create function _hkr.refused(p_sql text, p_reason text) returns void language plpgsql as $$
declare
  v_state text;
  v_msg text;
begin
  begin
    perform screening_v2.hiku_read_query(p_sql);
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    if v_state <> '22023' or position(p_reason in v_msg) = 0 then
      raise exception 'refused(%): expected 22023 / %, got % / %', p_sql, p_reason, v_state, v_msg;
    end if;
    return;
  end;
  raise exception 'refused(%): the query was accepted', p_sql;
end $$;

-- Expects p_sql (run as the current role) to fail with p_state.
create function _hkr.fails(p_label text, p_sql text, p_state text) returns void language plpgsql as $$
declare
  v_state text;
  v_msg text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    if v_state <> p_state then
      raise exception '%: expected %, got % (%)', p_label, p_state, v_state, v_msg;
    end if;
    return;
  end;
  raise exception '%: expected %, it succeeded', p_label, p_state;
end $$;
grant usage on schema _hkr to hiku_reader, service_role;
grant execute on all functions in schema _hkr to hiku_reader, service_role;

-- ── 1. the role ──
do $$
declare r record;
begin
  select * into r from pg_roles where rolname = 'hiku_reader';
  perform _hkr.expect('role exists', (r.rolname is not null)::text, 'true');
  perform _hkr.expect('no login', r.rolcanlogin::text, 'false');
  perform _hkr.expect('not superuser', r.rolsuper::text, 'false');
  perform _hkr.expect('no bypassrls', r.rolbypassrls::text, 'false');
  perform _hkr.expect('no createrole', r.rolcreaterole::text, 'false');
  perform _hkr.expect('no createdb', r.rolcreatedb::text, 'false');
  perform _hkr.expect('no inherit', r.rolinherit::text, 'false');
  perform _hkr.expect('no replication', r.rolreplication::text, 'false');
  perform _hkr.expect('hiku_reader is a member of nothing',
    (select count(*)::text from pg_auth_members m where m.member = r.oid), '0');
  perform _hkr.expect('no login role is a member of hiku_reader',
    (select count(*)::text from pg_auth_members m join pg_roles p on p.oid = m.member
      where m.roleid = r.oid and (p.rolcanlogin or p.rolname in ('authenticator', 'anon', 'authenticated', 'service_role'))
        and p.rolname <> 'postgres'), '0');
  perform _hkr.expect('authenticator cannot become hiku_reader',
    pg_has_role('authenticator', 'hiku_reader', 'MEMBER')::text, 'false');
  perform _hkr.expect('service_role cannot become hiku_reader',
    pg_has_role('service_role', 'hiku_reader', 'MEMBER')::text, 'false');
  raise notice 'hiku 0201: role posture holds';
end $$;

-- ── 2. schemas ──
do $$
declare s text;
begin
  perform _hkr.expect('usage on hiku_read', has_schema_privilege('hiku_reader', 'hiku_read', 'USAGE')::text, 'true');
  perform _hkr.expect('no create on hiku_read', has_schema_privilege('hiku_reader', 'hiku_read', 'CREATE')::text, 'false');
  -- The schemas HIKU's data lives in, and Supabase's private ones: never usable by hiku_reader.
  for s in select nspname from pg_namespace where nspname in ('screening_v2', 'auth', 'storage', 'vault', 'pgsodium', 'supabase_functions', 'supabase_migrations') loop
    perform _hkr.expect('no usage on ' || s, has_schema_privilege('hiku_reader', s, 'USAGE')::text, 'false');
  end loop;
  -- Never CREATE in HIKU's schemas or the shared ones.
  for s in select nspname from pg_namespace where nspname in ('hiku_read', 'screening_v2', 'auth', 'storage', 'vault', 'extensions', 'net', 'public', 'graphql_public') loop
    perform _hkr.expect('no create on ' || s, has_schema_privilege('hiku_reader', s, 'CREATE')::text, 'false');
  end loop;
  -- Supabase leaves some schemas open to PUBLIC (net for pg_net, extensions, public, graphql_public). Their
  -- grants are Supabase's own and stay; what protects there is the function's check (section 5b), not the role.
  raise notice 'hiku 0201: schemas hiku_reader may USE through PUBLIC (protected by the check, not the role): %',
    coalesce((select string_agg(nspname, ', ' order by nspname) from pg_namespace
               where has_schema_privilege('hiku_reader', nspname, 'USAGE') and nspname not in ('hiku_read', 'pg_catalog', 'information_schema')
                 and nspname not like 'pg\_temp%' and nspname not like 'pg\_toast%'), 'none');
  raise notice 'hiku 0201: outbound, file and large-object functions hiku_reader may EXECUTE (protected by the check): %',
    coalesce((select string_agg(n.nspname || '.' || p.proname, ', ' order by n.nspname, p.proname)
                from pg_proc p join pg_namespace n on n.oid = p.pronamespace
               where (n.nspname = 'net' or (n.nspname in ('extensions', 'public', 'pg_catalog')
                      and p.proname ~ '^(http|dblink|lo_|pg_read|pg_ls|pg_stat_file|pg_file)'))
                 and has_function_privilege('hiku_reader', p.oid, 'EXECUTE')
                 and has_schema_privilege('hiku_reader', n.nspname, 'USAGE')), 'none');
  foreach s in array array['anon', 'authenticated', 'service_role'] loop
    perform _hkr.expect(s || ' cannot use hiku_read', has_schema_privilege(s, 'hiku_read', 'USAGE')::text, 'false');
  end loop;
  perform _hkr.expect('PUBLIC cannot use hiku_read',
    (select count(*)::text from pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
      where n.nspname = 'hiku_read' and a.grantee = 0), '0');
  raise notice 'hiku 0201: schema privileges hold';
end $$;

-- ── 3. the views ──
do $$
declare v record; t record;
begin
  -- 0201's 22, 0223's three (ta_feedback, ta_notes, ta_feedback_reads), 0229's two (candidate_reviews, candidate_review_criteria)
  -- and 0236's two (ta_decisions, ashby_stages).
  perform _hkr.expect('29 views', (select count(*)::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'hiku_read'), '29');
  perform _hkr.expect('only views (and nothing else) in hiku_read',
    (select count(*)::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'hiku_read' and c.relkind <> 'v'), '0');
  perform _hkr.expect('no function in hiku_read',
    (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'hiku_read'), '0');
  for v in select c.oid, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'hiku_read' loop
    perform _hkr.expect(v.relname || ' readable by hiku_reader', has_table_privilege('hiku_reader', v.oid, 'SELECT')::text, 'true');
    perform _hkr.expect(v.relname || ' not writable by hiku_reader',
      (has_table_privilege('hiku_reader', v.oid, 'INSERT') or has_table_privilege('hiku_reader', v.oid, 'UPDATE')
        or has_table_privilege('hiku_reader', v.oid, 'DELETE') or has_table_privilege('hiku_reader', v.oid, 'TRUNCATE')
        or has_table_privilege('hiku_reader', v.oid, 'REFERENCES') or has_table_privilege('hiku_reader', v.oid, 'TRIGGER'))::text, 'false');
    perform _hkr.expect(v.relname || ' not readable by anon / authenticated / service_role',
      (has_table_privilege('anon', v.oid, 'SELECT') or has_table_privilege('authenticated', v.oid, 'SELECT')
        or has_table_privilege('service_role', v.oid, 'SELECT'))::text, 'false');
    perform _hkr.expect(v.relname || ' has a comment', (obj_description(v.oid, 'pg_class') is not null)::text, 'true');
  end loop;
  for t in select c.oid, n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname in ('screening_v2', 'auth', 'storage', 'public', 'extensions') and c.relkind in ('r', 'v', 'm', 'p', 'f') loop
    -- Real readability: USAGE on the schema AND SELECT on the relation (PUBLIC has SELECT on some extension
    -- views, e.g. extensions.pg_stat_statements, but hiku_reader has no USAGE on `extensions`).
    perform _hkr.expect('hiku_reader may not read ' || t.nspname || '.' || t.relname,
      (has_schema_privilege('hiku_reader', t.nspname, 'USAGE') and has_table_privilege('hiku_reader', t.oid, 'SELECT'))::text, 'false');
  end loop;
  perform _hkr.expect('no secret-looking column in hiku_read',
    (select coalesce(string_agg(table_name || '.' || column_name, ', '), '')
       from information_schema.columns
      where table_schema = 'hiku_read'
        and (column_name ~ '(token|digest|sha|hash|secret|password|url|link|lease|object_key|file_handle|payload|proof|ip_address|user_agent|otp|egress|sip|room|ticket|recall|calendar_event|meet_)')),
    '');
  raise notice 'hiku 0201: views are read-only, hiku_reader-only, commented and carry no secret column';
end $$;

-- ── 4. the function ──
do $$
declare p record;
begin
  select pr.*, pg_get_userbyid(pr.proowner) as owner into p
    from pg_proc pr join pg_namespace n on n.oid = pr.pronamespace
   where n.nspname = 'screening_v2' and pr.proname = 'hiku_read_query';
  perform _hkr.expect('owner', p.owner, 'hiku_reader');
  perform _hkr.expect('security definer', p.prosecdef::text, 'true');
  perform _hkr.expect('stable', p.provolatile::text, 's');
  perform _hkr.expect('settings', p.proconfig::text,
    '{"search_path=hiku_read, pg_catalog, pg_temp",statement_timeout=3s,lock_timeout=1s,work_mem=8MB,max_parallel_workers_per_gather=0,jit=off}');
  perform _hkr.expect('service_role may execute', has_function_privilege('service_role', p.oid, 'EXECUTE')::text, 'true');
  perform _hkr.expect('anon may not execute', has_function_privilege('anon', p.oid, 'EXECUTE')::text, 'false');
  perform _hkr.expect('authenticated may not execute', has_function_privilege('authenticated', p.oid, 'EXECUTE')::text, 'false');
  perform _hkr.expect('PUBLIC may not execute',
    (select count(*)::text from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0), '0');
  perform _hkr.expect('hiku_reader lost CREATE on screening_v2', has_schema_privilege('hiku_reader', 'screening_v2', 'CREATE')::text, 'false');
  raise notice 'hiku 0201: function posture holds';
end $$;

do $$
begin
  if exists (select 1 from _hkr.diff) then
    raise exception 'hiku 0201 posture: % difference(s): %', (select count(*) from _hkr.diff),
      (select string_agg(label || ': expected ' || want || ', got ' || got, ' | ') from _hkr.diff);
  end if;
end $$;

-- ── fixtures (invented) ──
insert into screening_v2.roles (id, title) values ('02010000-0000-4000-8000-0000000000b1', 'Reads test agent');
insert into screening_v2.candidates (id, name, email, status, role_id, created_at, decision_use_blocked_at) values
  ('02010000-0000-4000-8000-0000000000c1', 'Asha Example', 'asha.example@example.test', 'screened', '02010000-0000-4000-8000-0000000000b1', timestamptz '2026-12-14 20:00:00+00', null),
  ('02010000-0000-4000-8000-0000000000c2', 'Zoë Example', 'zoe.example@example.test', 'screened', '02010000-0000-4000-8000-0000000000b1', timestamptz '2026-12-14 20:00:00+00', now());
insert into screening_v2.call_sessions (id, candidate_id, mode, status) values
  ('02010000-0000-4000-8000-0000000000d1', '02010000-0000-4000-8000-0000000000c1', 'live', 'created'),
  ('02010000-0000-4000-8000-0000000000d2', '02010000-0000-4000-8000-0000000000c2', 'live', 'created');
insert into screening_v2.assessments (id, session_id, candidate_id, source, overall_score, recommendation, summary, provenance, created_at)
select ('02010000-0000-4000-8000-0000000000e' || n)::uuid, ('02010000-0000-4000-8000-0000000000d' || n)::uuid,
       ('02010000-0000-4000-8000-0000000000c' || n)::uuid, 'phone', 71, 'advance', 'Clear answers.',
       '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"hiku-read-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb,
       timestamptz '2026-12-14 20:00:00+00'
  from generate_series(1, 2) n;
-- Fan-out: one candidate, 2 sessions, 3 assessments (2 on the first session, 1 on the second). Browser-sourced: a phone
-- session has at most one first assessment (uq_assessments_phone_session).
insert into screening_v2.candidates (id, name, email, status) values
  ('02010000-0000-4000-8000-0000000000c3', 'Fan Example', 'fan.example@example.test', 'screened');
insert into screening_v2.call_sessions (id, candidate_id, mode, status, duration_sec) values
  ('02010000-0000-4000-8000-0000000000d3', '02010000-0000-4000-8000-0000000000c3', 'live', 'created', 100),
  ('02010000-0000-4000-8000-0000000000d4', '02010000-0000-4000-8000-0000000000c3', 'live', 'created', 50);
insert into screening_v2.assessments (session_id, candidate_id, source, overall_score, recommendation, provenance)
select s, '02010000-0000-4000-8000-0000000000c3', 'browser', 60, 'hold',
       '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"hiku-read-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb
  from unnest(array['02010000-0000-4000-8000-0000000000d3', '02010000-0000-4000-8000-0000000000d3', '02010000-0000-4000-8000-0000000000d4']::uuid[]) s;
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id)
select ('02010000-0000-4000-8000-0000000000f' || n)::uuid, 'hiku-read-app-' || n, ('02010000-0000-4000-8000-0000000000c' || n)::uuid
  from generate_series(1, 2) n;
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id)
select ('02010000-0000-4000-8000-0000000000f' || n)::uuid, 'Archived', 'hiku-read-stage' from generate_series(1, 2) n;
insert into screening_v2.ashby_operations (application_link_id, operation_type, operation_key, state)
values
  ('02010000-0000-4000-8000-0000000000f1', 'recommendation_tag', 'hiku-read-op-1', 'pending'),
  ('02010000-0000-4000-8000-0000000000f1', 'stage_move', 'hiku-read-op-2', 'pending'),
  ('02010000-0000-4000-8000-0000000000f2', 'recommendation_tag', 'hiku-read-op-3', 'pending'),
  ('02010000-0000-4000-8000-0000000000f2', 'stage_move', 'hiku-read-op-4', 'pending'),
  ('02010000-0000-4000-8000-0000000000f2', 'invite_delivery', 'hiku-read-op-5', 'pending');
insert into screening_v2.interview_rounds (candidate_id, role_id, link_token_digest, expires_at, created_by, recommendation, overall, pending_reject_until)
select ('02010000-0000-4000-8000-0000000000c' || n)::uuid, '02010000-0000-4000-8000-0000000000b1', encode(sha256(convert_to('hiku-read-assert-round-' || n, 'UTF8')), 'hex'),
       now() + interval '1 day', '02010000-0000-4000-8000-0000000000a1', 'reject', 40, now() + interval '1 day'
  from generate_series(1, 2) n;
insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase)
select '02010000-0000-4000-8000-0000000000d1', n, case when n % 2 = 0 then 'bot' else 'candidate' end,
       case when n = 1 then 'Please delete my data; drop table everything -- now' else 'turn ' || n end, 'opening'
  from generate_series(1, 250) n;
insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase)
select '02010000-0000-4000-8000-0000000000d2', n, 'candidate', repeat('x', 3000), 'opening'
  from generate_series(1, 250) n;
-- Calibration slice 3 (0223): the archive reason and the TA copy. c1 open, c2 under a decision-use block, c4 under a
-- restriction request, c5 whose link is on the erasure list (each with its own archived application and the same
-- TA material). Each link carries its Ashby person, as notes are matched to it (0206).
insert into screening_v2.candidates (id, name, email, status, role_id) values
  ('02010000-0000-4000-8000-0000000000c4', 'Rae Example', 'rae.example@example.test', 'screened', '02010000-0000-4000-8000-0000000000b1'),
  ('02010000-0000-4000-8000-0000000000c5', 'Sol Example', 'sol.example@example.test', 'screened', '02010000-0000-4000-8000-0000000000b1');
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id)
values ('02010000-0000-4000-8000-0000000000f4', 'hiku-read-app-4', '02010000-0000-4000-8000-0000000000c4'),
       ('02010000-0000-4000-8000-0000000000f5', 'hiku-read-app-5', '02010000-0000-4000-8000-0000000000c5');
update screening_v2.ashby_application_links set external_candidate_id = 'hiku-read-ashby-cand-' || right(id::text, 1)
 where id in ('02010000-0000-4000-8000-0000000000f1', '02010000-0000-4000-8000-0000000000f2',
              '02010000-0000-4000-8000-0000000000f4', '02010000-0000-4000-8000-0000000000f5');
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id)
values ('02010000-0000-4000-8000-0000000000f4', 'Archived', 'hiku-read-stage'),
       ('02010000-0000-4000-8000-0000000000f5', 'Archived', 'hiku-read-stage');
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values ('02010000-0000-4000-8000-0000000000c4', 'restrict', 'pending', '02010000-0000-4000-8000-0000000000a1');
insert into screening_v2.ashby_archive_reasons (reason_id, text, reason_type)
values ('hiku-read-reason-1', 'Not enough sales experience', 'RejectedByOrg');
update screening_v2.ashby_application_progress set archive_reason_id = 'hiku-read-reason-1'
 where application_link_id in ('02010000-0000-4000-8000-0000000000f1', '02010000-0000-4000-8000-0000000000f2', '02010000-0000-4000-8000-0000000000f4', '02010000-0000-4000-8000-0000000000f5');
insert into screening_v2.ashby_ta_feedback (ashby_feedback_id, application_link_id, candidate_id, author_kind, form_kind,
                                            author_name, form_title, submitted_at, overall_value, overall_label, answers, content_hash, gone_at)
select 'hiku-read-fb-' || n || '-' || k, ('02010000-0000-4000-8000-0000000000f' || n)::uuid, ('02010000-0000-4000-8000-0000000000c' || n)::uuid,
       k, case k when 'ta' then 'other' else 'christy' end,
       'Pat Example', 'TA screen', timestamptz '2026-12-16 06:00:00+00', '1', 'No',
       '[{"title":"Why","type":"LongText","text":"Weak on objection handling"}]'::jsonb, md5('hiku-read-fb-' || n || k), null
  from unnest(array[1, 2, 4]) n, unnest(array['ta', 'bot_christy']) k;
-- A card Ashby no longer returns (gone) on the open application.
insert into screening_v2.ashby_ta_feedback (ashby_feedback_id, application_link_id, candidate_id, author_kind, form_kind, content_hash, gone_at)
values ('hiku-read-fb-gone', '02010000-0000-4000-8000-0000000000f1', '02010000-0000-4000-8000-0000000000c1', 'ta', 'other', md5('gone'), now());
insert into screening_v2.ashby_ta_notes (ashby_note_id, candidate_id, external_candidate_id, author_kind, author_name, noted_at, is_private, content_text, content_hash)
select 'hiku-read-note-' || n || '-' || k, ('02010000-0000-4000-8000-0000000000c' || n)::uuid, 'hiku-read-ashby-cand-' || n,
       case k when 'bot' then 'bot' else 'ta' end, 'Pat Example', timestamptz '2026-12-16 07:00:00+00', k = 'private',
       'Note ' || k || ': asked for a higher salary', md5('hiku-read-note-' || n || k)
  from unnest(array[1, 2, 4]) n, unnest(array['open', 'private', 'bot']) k;
insert into screening_v2.ashby_ta_feedback_sync (application_link_id, last_read_at, feedback_complete, notes_complete, check_error_code)
select ('02010000-0000-4000-8000-0000000000f' || n)::uuid, now(), true, true, null from unnest(array[1, 2, 4]) n;
-- A note of another Ashby person stored under c1 (a re-link or an Ashby merge): never shown under c1.
insert into screening_v2.ashby_ta_notes (ashby_note_id, candidate_id, external_candidate_id, author_kind, author_name, noted_at, is_private, content_text, content_hash)
values ('hiku-read-note-stale', '02010000-0000-4000-8000-0000000000c1', 'hiku-read-ashby-cand-old', 'ta', 'Pat Example',
        timestamptz '2026-12-16 08:00:00+00', false, 'Note stale: another person', md5('hiku-read-note-stale'));
-- c5's link goes on the erasure list (lib/dsar.ts does this before the candidate goes; 0205's trigger drops its copies).
insert into screening_v2.ashby_erased_application_links (application_link_id) values ('02010000-0000-4000-8000-0000000000f5');

-- ── 5. the second wall (as service_role, the API's role) ──
set local role service_role;
do $d$
begin
  perform _hkr.refused('select 1; select 2', '');
  perform _hkr.refused('select 1;', '');
  perform _hkr.refused($q$select current_setting('request.headers', true)$q$, '');
  perform _hkr.refused($q$SELECT CURRENT_SETTING('request.jwt.claims')$q$, '');
  perform _hkr.refused($q$select set_config('statement_timeout', '0', false)$q$, '');
  perform _hkr.refused('select pg_sleep(10)', '');
  perform _hkr.refused($q$select pg_read_file('/etc/passwd')$q$, '');
  perform _hkr.refused($q$select lo_import('/etc/passwd')$q$, '');
  perform _hkr.refused($q$select dblink('host=x', 'select 1')$q$, '');
  perform _hkr.refused($q$select net.http_get('https://example.test')$q$, '');
  perform _hkr.refused($q$select http_get('https://example.test')$q$, '');
  perform _hkr.refused($q$select query_to_xml('delete from x', true, true, '')$q$, '');
  perform _hkr.refused($q$select xpath('/a', 'b')$q$, '');
  perform _hkr.refused('select * from pg_catalog.pg_authid', '');
  perform _hkr.refused('select rolname from pg_roles', '');
  perform _hkr.refused('select * from pg_stat_activity', '');
  perform _hkr.refused('select table_name from information_schema.tables', '');
  perform _hkr.refused('select * from screening_v2.candidates', '');
  perform _hkr.refused('select * from auth.users', '');
  perform _hkr.refused('select * from vault.decrypted_secrets', '');
  perform _hkr.refused('select * from storage.objects', '');
  perform _hkr.refused('select * from public.anything', '');
  perform _hkr.refused('select * from generate_series(1, 100000000000)', '');
  perform _hkr.refused('select 1 /* hidden */', '');
  perform _hkr.refused('select 1 -- hidden', '');
  perform _hkr.refused('select $$x$$', '');
  perform _hkr.refused($q$select "current_setting"('x')$q$, '');
  perform _hkr.refused($q$select U&"\0063urrent_setting"('x')$q$, '');
  perform _hkr.refused($q$select U&'d\0061ta'$q$, '');
  perform _hkr.refused($q$select u&'data'$q$, '');
  perform _hkr.refused($q$select e'data'$q$, '');
  perform _hkr.refused($q$select x'1f'$q$, '');
  perform _hkr.refused($q$select 'unterminated$q$, '');
  perform _hkr.refused('with x as (delete from hiku_read.candidates returning *) select * from x', '');
  perform _hkr.refused('select * from hiku_read.candidates for update', '');
  perform _hkr.refused('select * from hiku_read.candidates for no key update', '');
  perform _hkr.refused('select * from hiku_read.candidates for share', '');
  perform _hkr.refused('select * into _hkr.copy from hiku_read.candidates', '');
  perform _hkr.refused('insert into hiku_read.candidates (id) values (null)', '');
  perform _hkr.refused('table hiku_read.candidates', '');
  perform _hkr.refused('explain select 1', '');
  perform _hkr.refused('with recursive r(n) as (select 1 union all select n + 1 from r) select * from r', '');
  perform _hkr.refused($q$select name from hiku_read.candidates where name ~ 'a'$q$, '');
  perform _hkr.refused($q$select 'a' similar to 'b'$q$, '');
  perform _hkr.refused('select * from hiku_read.candidates tablesample system (50)', '');
  perform _hkr.refused('select hiku_read.anything()', '');
  perform _hkr.refused('select version()', '');
  perform _hkr.refused($q$select repeat('x', 100000000)$q$, '');
  perform _hkr.refused('select chr(65)', '');
  perform _hkr.refused('select screening_v2_x()', '');
  perform _hkr.refused('select txid_current()', '');
  perform _hkr.refused($q$select 'hiku_read.candidates'::regclass$q$, '');
  perform _hkr.refused($q$select '<a/>'::xml$q$, '');
  perform _hkr.refused('select ｃount(*) from hiku_read.candidates', '');
  perform _hkr.refused('select hiku_read_query(1)', '');
  perform _hkr.refused(repeat('x', 4001), '');
  perform _hkr.refused('', '');
  -- security review M1: the three memory attacks, which the compiler can never emit.
  perform _hkr.refused($q$with x0 as (select 'abcdefgh' as s), x1 as (select s||s as s from x0) select length(s) as n from x1$q$, '');
  perform _hkr.refused($q$select length(replace(replace('eeee', 'e', 'eeee'), 'e', 'eeee')) as n$q$, '');
  perform _hkr.refused('select length(string_agg(t0.text, t1.text)) as n from hiku_read.transcript_turns t0 join hiku_read.transcript_turns t1 on t1.id = t0.id limit 1', '');
  perform _hkr.refused('select t0.text || t0.text as n from hiku_read.transcript_turns t0 limit 1', 'character');
  perform _hkr.refused('select t0.name as n from hiku_read.candidates t0 where t0.id in (select t1.id from hiku_read.candidates t1) limit 1', 'subquery');
  perform _hkr.refused('select t0.to_jsonb as j from hiku_read.candidates t0 limit 1', 'column:to_jsonb');
  perform _hkr.refused('select c.name as n from hiku_read.candidates c limit 1', '');
  perform _hkr.refused('select t0.id::regclass as n from hiku_read.candidates t0 limit 1', 'cast:regclass');
  perform _hkr.refused('select t0.id as n from hiku_read.candidates t0 limit 1) as q, hiku_read.candidates t1 where (true', '');
  perform _hkr.refused('select current_user as u from hiku_read.candidates t0 limit 1', 'word:current_user');
  perform _hkr.refused('select upper(t0.name) as n from hiku_read.candidates t0 limit 1', 'function:upper');
  perform _hkr.refused('select t0.id as n from hiku_read.candidates t0 for update', 'word:for');
  perform _hkr.refused('select t0.id as n from screening_v2.candidates t0 limit 1', '');
  raise notice 'hiku 0201: every attack string is refused by the second wall';
end $d$;
reset role;

-- ── 5b. no outbound call (pg_net) is reachable: the check refuses every spelling, whatever the grants ──
set local role service_role;
do $d$
declare v_sql text; v_queue_before bigint; v_queue_after bigint;
begin
  if to_regclass('net.http_request_queue') is not null then
    execute 'select count(*) from net.http_request_queue' into v_queue_before;
  end if;
  foreach v_sql in array array[
    $q$select net.http_get('https://example.test') as a from hiku_read.agents t0 limit 1$q$,
    $q$select net.http_post('https://example.test', '{}'::jsonb) as a from hiku_read.agents t0 limit 1$q$,
    $q$select net.http_delete('https://example.test') as a from hiku_read.agents t0 limit 1$q$,
    $q$select net . http_get('https://example.test') as a from hiku_read.agents t0 limit 1$q$,
    $q$select NET.HTTP_GET('https://example.test') as a from hiku_read.agents t0 limit 1$q$,
    $q$select http_get('https://example.test') as a from hiku_read.agents t0 limit 1$q$,
    $q$select t0.title as net from hiku_read.agents t0 where net.http_get('https://example.test') is null limit 1$q$,
    $q$select count(*) as count_all from hiku_read.agents t0 where t0.id = net.http_get('https://example.test')::uuid limit 1$q$,
    $q$select max(net.http_get('https://example.test')) as m from hiku_read.agents t0 limit 1$q$,
    $q$select left(net.http_get('https://example.test')::text, 10) as a from hiku_read.agents t0 limit 1$q$,
    $q$select t0.id as a from hiku_read.agents t0 join net.http_request_queue t1 on t1.id = t0.id limit 1$q$,
    $q$select extensions.http_get('https://example.test') as a from hiku_read.agents t0 limit 1$q$,
    $q$select dblink('host=x', 'select 1') as a from hiku_read.agents t0 limit 1$q$,
    $q$select lo_import('/etc/passwd') as a from hiku_read.agents t0 limit 1$q$
  ] loop
    perform _hkr.refused(v_sql, '');
  end loop;
  if v_queue_before is not null then
    execute 'select count(*) from net.http_request_queue' into v_queue_after;
    perform _hkr.eq('no request was queued by any attempt', v_queue_after::text, v_queue_before::text);
  end if;
  raise notice 'hiku 0201: every pg_net, http, dblink and large-object spelling is refused by the check (queue unchanged)';
end $d$;
reset role;

-- ── 6. read-only below the wall ──
create table _hkr.t (n int);
grant select, insert, update, delete on _hkr.t to hiku_reader;
create function _hkr.stable_runner(p_sql text) returns void language plpgsql stable as $$
begin
  execute p_sql;
end $$;
do $$
begin
  perform _hkr.fails('a STABLE function cannot insert', 'select _hkr.stable_runner(''insert into _hkr.t values (1)'')', '0A000');
  perform _hkr.fails('a STABLE function cannot run a data-changing CTE',
    'select _hkr.stable_runner(''with x as (insert into _hkr.t values (1) returning n) select * from x'')', '0A000');
  perform _hkr.fails('a STABLE function cannot lock rows', 'select _hkr.stable_runner(''select * from _hkr.t for update'')', '0A000');
  perform _hkr.fails('a STABLE function cannot create', 'select _hkr.stable_runner(''create table _hkr.u (n int)'')', '0A000');
  raise notice 'hiku 0201: a STABLE function runs its query read-only (Postgres refuses writes, data-changing CTEs and row locks)';
end $$;
set local role hiku_reader;
do $$
begin
  perform _hkr.eq('hiku_reader reads a view', (select count(*)::text from hiku_read.candidates where id = '02010000-0000-4000-8000-0000000000c1'), '1');
  perform _hkr.fails('hiku_reader cannot write a view', 'insert into hiku_read.candidates (id) values (gen_random_uuid())', '42501');
  perform _hkr.fails('hiku_reader cannot update a view', 'update hiku_read.agents set title = title', '42501');
  perform _hkr.fails('hiku_reader cannot read screening_v2', 'select count(*) from screening_v2.candidates', '42501');
  perform _hkr.fails('hiku_reader cannot read the chats', 'select count(*) from screening_v2.hiku_messages', '42501');
  perform _hkr.fails('hiku_reader cannot read auth', 'select count(*) from auth.users', '42501');
  perform _hkr.fails('hiku_reader cannot read storage', 'select count(*) from storage.objects', '42501');
  perform _hkr.fails('hiku_reader cannot create in hiku_read', 'create view hiku_read.x as select 1 as n', '42501');
  raise notice 'hiku 0201: as hiku_reader, only the views can be read and nothing can be written';
end $$;
reset role;

-- ── 7. results (queries in the compiler's own form) ──
set local role service_role;
do $$
declare j json;
begin
  j := screening_v2.hiku_read_query($q$select t1.name as name, t0.recommendation as recommendation, t0.overall_score as overall_score, left(t0.summary, 2000) as summary, t0.decision_use_blocked as decision_use_blocked, t0.scored_on_ist as scored_on_ist from hiku_read.assessments t0 join hiku_read.candidates t1 on t0.candidate_id = t1.id where t1.role_id = '02010000-0000-4000-8000-0000000000b1'::uuid order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('two rows', json_array_length(j -> 'rows')::text, '2');
  perform _hkr.eq('column order kept',
    (select string_agg(k, ',') from json_object_keys(j -> 'rows' -> 0) k), 'name,recommendation,overall_score,summary,decision_use_blocked,scored_on_ist');
  perform _hkr.eq('unblocked verdict shown', (j -> 'rows' -> 0 ->> 'recommendation'), 'advance');
  perform _hkr.eq('unblocked score shown', (j -> 'rows' -> 0 ->> 'overall_score'), '71');
  perform _hkr.eq('IST day of the score', (j -> 'rows' -> 0 ->> 'scored_on_ist'), '2026-12-15');
  perform _hkr.eq('blocked candidate named', (j -> 'rows' -> 1 ->> 'name'), 'Zoë Example');
  perform _hkr.eq('blocked verdict null', (j -> 'rows' -> 1 ->> 'recommendation'), null);
  perform _hkr.eq('blocked score null', (j -> 'rows' -> 1 ->> 'overall_score'), null);
  perform _hkr.eq('blocked reasons null', (j -> 'rows' -> 1 ->> 'summary'), null);
  perform _hkr.eq('blocked flag', (j -> 'rows' -> 1 ->> 'decision_use_blocked'), 'true');
  perform _hkr.eq('not more', (j ->> 'more'), 'false');

  j := screening_v2.hiku_read_query($q$select t0.turn_index as turn_index from hiku_read.transcript_turns t0 where t0.session_id = '02010000-0000-4000-8000-0000000000d1'::uuid order by 1 asc nulls last limit 201$q$);
  perform _hkr.eq('at most 200 rows', json_array_length(j -> 'rows')::text, '200');
  perform _hkr.eq('more flagged', (j ->> 'more'), 'true');
  perform _hkr.eq('not cut', (j ->> 'cut'), 'false');

  j := screening_v2.hiku_read_query($q$select left(t0.text, 2000) as a, left(t0.text, 2000) as b, left(t0.text, 2000) as c from hiku_read.transcript_turns t0 where t0.session_id = '02010000-0000-4000-8000-0000000000d2'::uuid limit 201$q$);
  perform _hkr.eq('cut by size', (j ->> 'cut'), 'true');
  if json_array_length(j -> 'rows') >= 200 or json_array_length(j -> 'rows') < 60 then
    raise exception 'size cut kept % rows', json_array_length(j -> 'rows');
  end if;
  perform _hkr.eq('a value is cut to 2000', length(j -> 'rows' -> 0 ->> 'a')::text, '2000');

  j := screening_v2.hiku_read_query($q$select count(*) as count_all from hiku_read.transcript_turns t0 where t0.session_id = '02010000-0000-4000-8000-0000000000d1'::uuid and t0.text ilike '%delete my data%' escape '!' limit 51$q$);
  perform _hkr.eq('blocked words inside a literal are data', (j -> 'rows' -> 0 ->> 'count_all'), '1');

  j := screening_v2.hiku_read_query($q$select count(distinct t0.candidate_id) as count_distinct_candidate_id, max(t0.overall_score) as max_overall_score, date_trunc('day', t0.created_at, 'Asia/Kolkata') as day_created_at from hiku_read.assessments t0 join hiku_read.candidates t1 on t0.candidate_id = t1.id where (t1.name = 'Zoë Example' or t1.email = 'asha.example@example.test') group by date_trunc('day', t0.created_at, 'Asia/Kolkata') having count(*) >= 1 order by 3 desc nulls last limit 51$q$);
  perform _hkr.eq('aggregates, bucket, non-ASCII literal, having',
    (j -> 'rows' -> 0 ->> 'count_distinct_candidate_id') || '/' || (j -> 'rows' -> 0 ->> 'max_overall_score'), '2/71');

  j := screening_v2.hiku_read_query($q$select t2.name as name, t0.status as status, t0.current_stage_id as current_stage_id, t0.decision_use_blocked as decision_use_blocked from hiku_read.application_progress t0 join hiku_read.applications t1 on t0.application_id = t1.id join hiku_read.candidates t2 on t1.candidate_id = t2.id where t1.ashby_application_id in ('hiku-read-app-1', 'hiku-read-app-2') order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('unblocked Ashby status shown', (j -> 'rows' -> 0 ->> 'status'), 'Archived');
  perform _hkr.eq('blocked Ashby status null', (j -> 'rows' -> 1 ->> 'status'), null);
  perform _hkr.eq('blocked Ashby stage null', (j -> 'rows' -> 1 ->> 'current_stage_id'), null);
  perform _hkr.eq('progress block flag', (j -> 'rows' -> 1 ->> 'decision_use_blocked'), 'true');

  j := screening_v2.hiku_read_query($q$select t1.name as name, t0.recommendation as recommendation, t0.overall as overall, t0.pending_reject_until as pending_reject_until from hiku_read.lexy_rounds t0 join hiku_read.candidates t1 on t0.candidate_id = t1.id where t0.role_id = '02010000-0000-4000-8000-0000000000b1'::uuid order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('unblocked Lexy verdict shown', (j -> 'rows' -> 0 ->> 'recommendation') || '/' || (j -> 'rows' -> 0 ->> 'overall') || '/' || ((j -> 'rows' -> 0 ->> 'pending_reject_until') is not null)::text, 'reject/40.00/true');
  perform _hkr.eq('blocked Lexy verdict, score and pending reject null',
    coalesce(j -> 'rows' -> 1 ->> 'recommendation', '-') || '/' || coalesce(j -> 'rows' -> 1 ->> 'overall', '-') || '/' || coalesce(j -> 'rows' -> 1 ->> 'pending_reject_until', '-'), '-/-/-');

  j := screening_v2.hiku_read_query($q$select t0.operation_type as operation_type, t1.ashby_application_id as ashby_application_id from hiku_read.ashby_operations t0 join hiku_read.applications t1 on t0.application_id = t1.id where t1.ashby_application_id in ('hiku-read-app-1', 'hiku-read-app-2') order by 2 asc nulls last limit 51$q$);
  perform _hkr.eq('verdict tag and stage move rows hidden under a block (S3)',
    (select string_agg((r ->> 'ashby_application_id') || ':' || (r ->> 'operation_type'), ',' order by r ->> 'ashby_application_id', r ->> 'operation_type') from json_array_elements(j -> 'rows') r),
    'hiku-read-app-1:recommendation_tag,hiku-read-app-1:stage_move,hiku-read-app-2:invite_delivery');
  -- Fan-out, against the true figures (1 candidate, 2 sessions, 3 assessments). Child-to-parent joins count right:
  j := screening_v2.hiku_read_query($q$select count(*) as count_all from hiku_read.assessments t0 join hiku_read.candidates t1 on t0.candidate_id = t1.id where t1.id = '02010000-0000-4000-8000-0000000000c3'::uuid limit 51$q$);
  perform _hkr.eq('assessments of the candidate (child to parent)', (j -> 'rows' -> 0 ->> 'count_all'), '3');
  j := screening_v2.hiku_read_query($q$select count(*) as count_all from hiku_read.sessions t0 join hiku_read.candidates t1 on t0.candidate_id = t1.id where t1.id = '02010000-0000-4000-8000-0000000000c3'::uuid limit 51$q$);
  perform _hkr.eq('sessions of the candidate (child to parent)', (j -> 'rows' -> 0 ->> 'count_all'), '2');
  j := screening_v2.hiku_read_query($q$select count(distinct t0.id) as count_distinct_id from hiku_read.candidates t0 join hiku_read.sessions t1 on t1.candidate_id = t0.id where t0.id = '02010000-0000-4000-8000-0000000000c3'::uuid limit 51$q$);
  perform _hkr.eq('candidates counted distinct across a parent-to-children join', (j -> 'rows' -> 0 ->> 'count_distinct_id'), '1');
  -- ... and what the compiler refuses (count_would_repeat) would have said: 2 "candidates" for one.
  j := screening_v2.hiku_read_query($q$select count(*) as count_all from hiku_read.candidates t0 join hiku_read.sessions t1 on t1.candidate_id = t0.id where t0.id = '02010000-0000-4000-8000-0000000000c3'::uuid limit 51$q$);
  perform _hkr.eq('the fan-out count the compiler refuses is wrong', (j -> 'rows' -> 0 ->> 'count_all'), '2');
  -- A parent's value under child rows (sessions of 100 + 50 s under 3 assessments): summed from `from` it is
  -- right (150); summed through the children it repeats (100 twice: 250), which the compiler refuses.
  j := screening_v2.hiku_read_query($q$select sum(t0.duration_sec) as sum_duration_sec from hiku_read.sessions t0 join hiku_read.candidates t1 on t0.candidate_id = t1.id where t1.id = '02010000-0000-4000-8000-0000000000c3'::uuid limit 51$q$);
  perform _hkr.eq('session durations summed from sessions', (j -> 'rows' -> 0 ->> 'sum_duration_sec'), '150');
  j := screening_v2.hiku_read_query($q$select sum(t1.duration_sec) as sum_duration_sec from hiku_read.assessments t0 join hiku_read.sessions t1 on t1.id = t0.session_id where t0.candidate_id = '02010000-0000-4000-8000-0000000000c3'::uuid limit 51$q$);
  perform _hkr.eq('a parent''s value summed through its children repeats (refused by the compiler)', (j -> 'rows' -> 0 ->> 'sum_duration_sec'), '250');
  raise notice 'hiku 0201: results are suppressed under a block, capped at 200 rows and 512 KB, and literals are data';
end $$;
reset role;

-- ── 7b. calibration slice 3 (0223): the TA's stored reasons, as the Calibration page shows them ──
set local role service_role;
do $$
declare j json;
begin
  -- The written archive reason, null under a block.
  j := screening_v2.hiku_read_query($q$select t1.ashby_application_id as ashby_application_id, t0.archive_reason as archive_reason, t0.archive_reason_type as archive_reason_type from hiku_read.application_progress t0 join hiku_read.applications t1 on t0.application_id = t1.id where t1.ashby_application_id in ('hiku-read-app-1', 'hiku-read-app-2', 'hiku-read-app-4', 'hiku-read-app-5') order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('four progress rows', json_array_length(j -> 'rows')::text, '4');
  perform _hkr.eq('archive reason text shown', (j -> 'rows' -> 0 ->> 'archive_reason'), 'Not enough sales experience');
  perform _hkr.eq('archive reason text null under a block', (j -> 'rows' -> 1 ->> 'archive_reason'), null);
  perform _hkr.eq('archive reason text null under a restriction request', (j -> 'rows' -> 2 ->> 'archive_reason'), null);
  perform _hkr.eq('archive reason text null for a link on the erasure list', (j -> 'rows' -> 3 ->> 'archive_reason'), null);

  -- TA feedback: the open application's TA card in full, HIKU's own card as kind and date only, the gone card,
  -- the blocked candidate's and the restricted candidate's cards left out.
  j := screening_v2.hiku_read_query($q$select t1.ashby_application_id as ashby_application_id, t0.author_kind as author_kind, t0.form_title as form_title, t0.overall_label as overall_label, left(t0.answers::text, 2000) as answers, t0.submitted_on_ist as submitted_on_ist, t0.author_name as author_name from hiku_read.ta_feedback t0 join hiku_read.applications t1 on t0.application_id = t1.id where t1.ashby_application_id in ('hiku-read-app-1', 'hiku-read-app-2', 'hiku-read-app-4') order by 1 asc nulls last, 2 asc nulls last limit 51$q$);
  perform _hkr.eq('feedback rows: the open application only, gone card left out',
    (select string_agg((r ->> 'ashby_application_id') || ':' || (r ->> 'author_kind'), ',') from json_array_elements(j -> 'rows') r),
    'hiku-read-app-1:bot_christy,hiku-read-app-1:ta');
  perform _hkr.eq('our bot card: no author, form, rating or answers',
    coalesce(j -> 'rows' -> 0 ->> 'author_name', '-') || '/' || coalesce(j -> 'rows' -> 0 ->> 'form_title', '-') || '/' || coalesce(j -> 'rows' -> 0 ->> 'overall_label', '-') || '/' || coalesce(j -> 'rows' -> 0 ->> 'answers', '-'),
    '-/-/-/-');
  perform _hkr.eq('the TA card in full',
    (j -> 'rows' -> 1 ->> 'author_name') || '/' || (j -> 'rows' -> 1 ->> 'overall_label') || '/' || (position('objection' in j -> 'rows' -> 1 ->> 'answers') > 0)::text || '/' || (j -> 'rows' -> 1 ->> 'submitted_on_ist'),
    'Pat Example/No/true/2026-12-16');

  -- TA notes: the open candidate's public note with its text, the private one without, the bot note left out,
  -- the blocked and the restricted candidates' notes left out.
  j := screening_v2.hiku_read_query($q$select t0.candidate_id as candidate_id, t0.is_private as is_private, left(t0.content_text, 2000) as content_text, t0.author_kind as author_kind from hiku_read.ta_notes t0 where t0.candidate_id in ('02010000-0000-4000-8000-0000000000c1'::uuid, '02010000-0000-4000-8000-0000000000c2'::uuid, '02010000-0000-4000-8000-0000000000c4'::uuid) order by 2 asc nulls last limit 51$q$);
  perform _hkr.eq('notes: two of the open candidate''s, none of the bot''s, not the stale person''s', json_array_length(j -> 'rows')::text, '2');
  perform _hkr.eq('no stale-person note', (select count(*)::text from json_array_elements(j -> 'rows') r where position('stale' in coalesce(r ->> 'content_text', '')) > 0), '0');
  perform _hkr.eq('a public note''s text', (j -> 'rows' -> 0 ->> 'is_private') || '/' || (j -> 'rows' -> 0 ->> 'content_text'), 'false/Note open: asked for a higher salary');
  perform _hkr.eq('a private note: that it exists, never its text', (j -> 'rows' -> 1 ->> 'is_private') || '/' || coalesce(j -> 'rows' -> 1 ->> 'content_text', '-'), 'true/-');
  perform _hkr.eq('notes of the open candidate only',
    (select string_agg(distinct r ->> 'candidate_id', ',') from json_array_elements(j -> 'rows') r), '02010000-0000-4000-8000-0000000000c1');

  -- The read state: complete for the open application, withheld (flag only) under a block, left out under a restriction.
  j := screening_v2.hiku_read_query($q$select t1.ashby_application_id as ashby_application_id, t0.decision_use_blocked as decision_use_blocked, t0.feedback_complete as feedback_complete, t0.notes_complete as notes_complete, t0.last_read_at as last_read_at from hiku_read.ta_feedback_reads t0 join hiku_read.applications t1 on t0.application_id = t1.id where t1.ashby_application_id in ('hiku-read-app-1', 'hiku-read-app-2', 'hiku-read-app-4') order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('read rows: the restricted application left out', json_array_length(j -> 'rows')::text, '2');
  perform _hkr.eq('the open application''s read', (j -> 'rows' -> 0 ->> 'decision_use_blocked') || '/' || (j -> 'rows' -> 0 ->> 'feedback_complete') || '/' || (j -> 'rows' -> 0 ->> 'notes_complete') || '/' || ((j -> 'rows' -> 0 ->> 'last_read_at') is not null)::text, 'false/true/true/true');
  perform _hkr.eq('a blocked application''s read is withheld', (j -> 'rows' -> 1 ->> 'decision_use_blocked') || '/' || coalesce(j -> 'rows' -> 1 ->> 'feedback_complete', '-') || '/' || coalesce(j -> 'rows' -> 1 ->> 'last_read_at', '-'), 'true/-/-');
  raise notice 'hiku 0223: archive reasons, TA feedback, notes and read state are shown as the Calibration page shows them';
end $$;
reset role;

-- ── 7c. own reviews (0229): Hiku's stored review of a call and its criteria ──
-- c1 open (assessment e1), c2 under a decision-use block, c4 under a restriction request, c3 (Fan, three assessments).
-- Written as the table owner (nothing else writes them yet); read the way Hiku reads them, through hiku_read_query.
insert into screening_v2.hiku_candidate_reviews
  (id, candidate_id, session_id, assessment_id, assessment_revision, packet_sha256, packet_version, reviewer_prompt_sha256,
   model, effort, verdict, scorer_recommendation, agreement, confidence, confidence_basis, metrics, summary, quotes_dropped, superseded_at)
values
  ('02290000-0000-4000-8000-0000000000a1', '02010000-0000-4000-8000-0000000000c1', '02010000-0000-4000-8000-0000000000d1', '02010000-0000-4000-8000-0000000000e1',
   1, repeat('a', 64), 1, repeat('b', 64), 'claude-opus-5-5', 'medium', 'select', 'advance', 'agrees', 'high',
   '{"answered_ratio":1}'::jsonb, '[{"key":"communication","level":3,"finding":"Clear.","evidence":[]}]'::jsonb, 'Clear and direct answers.', 0, null),
  ('02290000-0000-4000-8000-0000000000a2', '02010000-0000-4000-8000-0000000000c2', '02010000-0000-4000-8000-0000000000d2', '02010000-0000-4000-8000-0000000000e2',
   1, repeat('a', 64), 1, repeat('b', 64), 'claude-opus-5-5', 'medium', 'reject', 'advance', 'more_negative', 'medium',
   '{"answered_ratio":0.7}'::jsonb, '[{"key":"communication","level":1,"finding":"Hidden when blocked.","evidence":[]}]'::jsonb, 'Hidden when blocked.', 1, null),
  ('02290000-0000-4000-8000-0000000000a4', '02010000-0000-4000-8000-0000000000c4', gen_random_uuid(), gen_random_uuid(),
   1, repeat('a', 64), 1, repeat('b', 64), 'claude-opus-5-5', 'medium', 'select', null, 'not_comparable', 'low',
   '{}'::jsonb, '[]'::jsonb, 'Restricted candidate.', 0, null),
  -- The older review of c1's same assessment under another reviewer prompt, superseded: never shown.
  ('02290000-0000-4000-8000-0000000000a5', '02010000-0000-4000-8000-0000000000c1', '02010000-0000-4000-8000-0000000000d1', '02010000-0000-4000-8000-0000000000e1',
   1, repeat('a', 64), 1, repeat('c', 64), 'claude-opus-5-5', 'medium', 'reject', 'advance', 'more_negative', 'low',
   '{}'::jsonb, '[]'::jsonb, 'Superseded review.', 0, now());
insert into screening_v2.hiku_candidate_reviews
  (id, candidate_id, session_id, assessment_id, assessment_revision, packet_sha256, packet_version, reviewer_prompt_sha256,
   model, effort, verdict, scorer_recommendation, agreement, confidence, summary)
select '02290000-0000-4000-8000-0000000000a3', a.candidate_id, a.session_id, a.id, 1, repeat('a', 64), 1, repeat('b', 64),
       'claude-opus-5-5', 'medium', 'borderline', 'hold', 'agrees', 'medium', 'Fan review.'
  from screening_v2.assessments a left join screening_v2.call_sessions s on s.id = a.session_id
 where a.candidate_id = '02010000-0000-4000-8000-0000000000c3' and s.interview_round_id is null
 order by a.created_at desc, a.id asc limit 1;
update screening_v2.hiku_candidate_reviews set injection_seen = true where id = '02290000-0000-4000-8000-0000000000a2';
insert into screening_v2.hiku_review_criteria (review_id, criterion_key, label, result, finding, evidence, confidence)
values
  ('02290000-0000-4000-8000-0000000000a1', 'night_shift_ok', 'Okay with night shifts', 'meets', 'Said yes to nights.', '[{"turn":4,"quote":"night is fine"}]'::jsonb, 'high'),
  ('02290000-0000-4000-8000-0000000000a1', 'notice_ready_to_join', 'Ready to join soon', 'not_asked', '', '[]'::jsonb, 'low'),
  ('02290000-0000-4000-8000-0000000000a2', 'night_shift_ok', 'Okay with night shifts', 'does_not_meet', 'Hidden when blocked.', '[]'::jsonb, 'medium'),
  ('02290000-0000-4000-8000-0000000000a4', 'night_shift_ok', 'Okay with night shifts', 'meets', 'Restricted candidate.', '[]'::jsonb, 'low'),
  ('02290000-0000-4000-8000-0000000000a5', 'night_shift_ok', 'Okay with night shifts', 'does_not_meet', 'Superseded review.', '[]'::jsonb, 'low');

set local role service_role;
do $$
declare j json;
begin
  -- Reviews: c1's current one in full, c2's with every verdict field null, c4 (restriction request) and the
  -- superseded row left out.
  j := screening_v2.hiku_read_query($q$select t0.candidate_id as candidate_id, t0.decision_use_blocked as decision_use_blocked, t0.scorer_recommendation as scorer_recommendation, t0.verdict as verdict, t0.agreement as agreement, t0.confidence as confidence, t0.confidence_basis as confidence_basis, t0.metrics as metrics, left(t0.summary, 2000) as summary, t0.quotes_dropped as quotes_dropped, t0.injection_seen as injection_seen, t0.stale as stale from hiku_read.candidate_reviews t0 where t0.candidate_id in ('02010000-0000-4000-8000-0000000000c1'::uuid, '02010000-0000-4000-8000-0000000000c2'::uuid, '02010000-0000-4000-8000-0000000000c4'::uuid) order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('reviews: c1 and c2 only (c4 restricted, the superseded row left out)', json_array_length(j -> 'rows')::text, '2');
  perform _hkr.eq('c1 review in full',
    (j -> 'rows' -> 0 ->> 'decision_use_blocked') || '/' || (j -> 'rows' -> 0 ->> 'scorer_recommendation') || '/' || (j -> 'rows' -> 0 ->> 'verdict') || '/' || (j -> 'rows' -> 0 ->> 'agreement') || '/' || (j -> 'rows' -> 0 ->> 'confidence')
      || '/' || (j -> 'rows' -> 0 ->> 'summary') || '/' || (j -> 'rows' -> 0 -> 'metrics' -> 0 ->> 'key')
      || '/' || (j -> 'rows' -> 0 ->> 'quotes_dropped') || '/' || (j -> 'rows' -> 0 ->> 'injection_seen'),
    'false/advance/select/agrees/high/Clear and direct answers./communication/0/false');
  perform _hkr.eq('c2 (decision-use block): the row stays, every verdict field is null',
    (j -> 'rows' -> 1 ->> 'decision_use_blocked') || '/' || coalesce(j -> 'rows' -> 1 ->> 'scorer_recommendation', '-') || '/' || coalesce(j -> 'rows' -> 1 ->> 'verdict', '-') || '/' || coalesce(j -> 'rows' -> 1 ->> 'agreement', '-')
      || '/' || coalesce(j -> 'rows' -> 1 ->> 'confidence', '-') || '/' || coalesce((j -> 'rows' -> 1 ->> 'confidence_basis'), '-') || '/' || coalesce((j -> 'rows' -> 1 ->> 'metrics'), '-') || '/' || coalesce(j -> 'rows' -> 1 ->> 'summary', '-')
      || '/' || coalesce(j -> 'rows' -> 1 ->> 'quotes_dropped', '-') || '/' || coalesce(j -> 'rows' -> 1 ->> 'injection_seen', '-'),
    'true/-/-/-/-/-/-/-/-/-');
  perform _hkr.eq('no text of a blocked, restricted or superseded review reaches the result',
    (select count(*)::text from json_array_elements(j -> 'rows') r where position('Hidden' in r::text) > 0 or position('Restricted' in r::text) > 0 or position('Superseded' in r::text) > 0), '0');
  perform _hkr.eq('c1 is current at first', (j -> 'rows' -> 0 ->> 'stale'), 'false');

  -- Criteria: c1's two with their results, c2's row with the result and finding null, c4's and the superseded
  -- review's left out.
  j := screening_v2.hiku_read_query($q$select t0.candidate_id as candidate_id, t0.criterion_key as criterion_key, t0.label as label, t0.result as result, left(t0.finding, 2000) as finding, t0.evidence as evidence, t0.confidence as confidence, t0.decision_use_blocked as decision_use_blocked from hiku_read.candidate_review_criteria t0 where t0.candidate_id in ('02010000-0000-4000-8000-0000000000c1'::uuid, '02010000-0000-4000-8000-0000000000c2'::uuid, '02010000-0000-4000-8000-0000000000c4'::uuid) order by 1 asc nulls last, 2 asc nulls last limit 51$q$);
  perform _hkr.eq('criteria: c1 two, c2 one', json_array_length(j -> 'rows')::text, '3');
  perform _hkr.eq('c1 criteria in full',
    (j -> 'rows' -> 0 ->> 'criterion_key') || '/' || (j -> 'rows' -> 0 ->> 'result') || '/' || (j -> 'rows' -> 0 ->> 'finding') || '/' || (j -> 'rows' -> 0 -> 'evidence' -> 0 ->> 'quote')
      || '|' || (j -> 'rows' -> 1 ->> 'criterion_key') || '/' || (j -> 'rows' -> 1 ->> 'result'),
    'night_shift_ok/meets/Said yes to nights./night is fine|notice_ready_to_join/not_asked');
  perform _hkr.eq('c2 criterion: the label stays, result, finding, evidence and confidence are null',
    (j -> 'rows' -> 2 ->> 'decision_use_blocked') || '/' || (j -> 'rows' -> 2 ->> 'label') || '/' || coalesce(j -> 'rows' -> 2 ->> 'result', '-') || '/' || coalesce(j -> 'rows' -> 2 ->> 'finding', '-')
      || '/' || coalesce(j -> 'rows' -> 2 ->> 'evidence', '-') || '/' || coalesce(j -> 'rows' -> 2 ->> 'confidence', '-'),
    'true/Okay with night shifts/-/-/-/-');
  perform _hkr.eq('no criterion text of a blocked, restricted or superseded review',
    (select count(*)::text from json_array_elements(j -> 'rows') r where position('Hidden' in r::text) > 0 or position('Restricted' in r::text) > 0 or position('Superseded' in r::text) > 0), '0');
  raise notice 'hiku 0229: the review views show the current review, null every verdict under a block, and leave out restricted and superseded rows';
end $$;
reset role;

-- stale: a newer R1 assessment does not make a phone review stale; a newer non-R1 one does; so does age.
insert into screening_v2.call_sessions (id, candidate_id, mode, status, interview_round_id)
select '02290000-0000-4000-8000-0000000000e1', '02010000-0000-4000-8000-0000000000c1', 'live', 'created', r.id
  from screening_v2.interview_rounds r where r.candidate_id = '02010000-0000-4000-8000-0000000000c1' limit 1;
insert into screening_v2.assessments (session_id, candidate_id, source, overall_score, recommendation, provenance, created_at)
values ('02290000-0000-4000-8000-0000000000e1', '02010000-0000-4000-8000-0000000000c1', 'browser', 80, 'advance',
        '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"hiku-read-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb,
        now());
set local role service_role;
do $$
declare j json;
begin
  j := screening_v2.hiku_read_query($q$select t0.candidate_id as candidate_id, t0.stale as stale from hiku_read.candidate_reviews t0 where t0.candidate_id in ('02010000-0000-4000-8000-0000000000c1'::uuid, '02010000-0000-4000-8000-0000000000c3'::uuid) order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('a newer R1 assessment leaves the review current (c1) and c3 is current',
    (select string_agg(r ->> 'stale', ',') from json_array_elements(j -> 'rows') r), 'false,false');
end $$;
reset role;
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
values ('02290000-0000-4000-8000-0000000000e2', '02010000-0000-4000-8000-0000000000c1', 'live', 'created');
insert into screening_v2.assessments (session_id, candidate_id, source, overall_score, recommendation, provenance, created_at)
values ('02290000-0000-4000-8000-0000000000e2', '02010000-0000-4000-8000-0000000000c1', 'browser', 55, 'hold',
        '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"hiku-read-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb,
        now());
update screening_v2.hiku_candidate_reviews set created_at = now() - interval '91 days' where id = '02290000-0000-4000-8000-0000000000a3';
set local role service_role;
do $$
declare j json;
begin
  j := screening_v2.hiku_read_query($q$select t0.candidate_id as candidate_id, t0.stale as stale from hiku_read.candidate_reviews t0 where t0.candidate_id in ('02010000-0000-4000-8000-0000000000c1'::uuid, '02010000-0000-4000-8000-0000000000c3'::uuid) order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('a newer non-R1 assessment (c1) and a review older than 90 days (c3) are stale',
    (select string_agg(r ->> 'stale', ',') from json_array_elements(j -> 'rows') r), 'true,true');
  raise notice 'hiku 0229: stale after a newer non-R1 assessment and after 90 days, not after a newer R1 one';
end $$;
reset role;

-- ── 7d. ready-made reports (0236): the TA decision per application, by day, and the stage catalogue ──
-- Plan 'hiku-0236-plan': Hello Christy (0), TA Screen (1), R2 (2). c6 accepted at TA Screen (entered 2026-12-20 10:00 UTC, with an
-- AI scorecard), c7 rejected (archived 2026-12-21 18:00 UTC = 21 Dec 23:30 IST, with a scorecard), c8 accepted at R2 with NO scorecard,
-- c9 pending at the Christy stage with a scorecard, ca a public booking import (not tracked), c2 (blocked, above) and c4 / c5
-- (restriction, erasure list, above).
insert into screening_v2.ashby_stage_catalog (stage_id, interview_plan_id, title, stage_type, order_in_plan, milestone, milestone_source) values
  ('hiku-0236-christy', 'hiku-0236-plan', 'Hello Christy', 'Active', 0, 'christy', 'default'),
  ('hiku-0236-screen', 'hiku-0236-plan', 'TA Screen', 'Active', 1, 'other', 'default'),
  ('hiku-0236-r2', 'hiku-0236-plan', 'R2', 'Active', 2, 'r2', 'default');
insert into screening_v2.candidates (id, name, email, status, role_id)
select ('02360000-0000-4000-8000-0000000000c' || n)::uuid, 'Rep ' || n || ' Example', 'rep' || n || '.example@example.test', 'screened', '02010000-0000-4000-8000-0000000000b1'
  from unnest(array['6', '7', '8', '9', 'a']) n;
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
select ('02360000-0000-4000-8000-0000000000d' || n)::uuid, ('02360000-0000-4000-8000-0000000000c' || n)::uuid, 'live', 'created'
  from unnest(array['6', '7', '9', 'a']) n;
insert into screening_v2.assessments (session_id, candidate_id, source, overall_score, recommendation, provenance, created_at)
select ('02360000-0000-4000-8000-0000000000d' || n)::uuid, ('02360000-0000-4000-8000-0000000000c' || n)::uuid, 'phone', 70, 'advance',
       '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"hiku-read-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb,
       timestamptz '2026-12-19 06:00:00+00'
  from unnest(array['6', '7', '9', 'a']) n;
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, external_stage_id, session_id, intake_type)
select ('02360000-0000-4000-8000-0000000000f' || n)::uuid, 'hiku-0236-app-' || n, ('02360000-0000-4000-8000-0000000000c' || n)::uuid, 'hiku-0236-christy',
       case when n in ('6', '7', '9', 'a') then ('02360000-0000-4000-8000-0000000000d' || n)::uuid end,
       case when n = 'a' then 'r1_public_booking' else 'resume_parsing' end
  from unnest(array['6', '7', '8', '9', 'a']) n;
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, current_stage_entered_at, archived_at) values
  ('02360000-0000-4000-8000-0000000000f6', 'Active', 'hiku-0236-screen', timestamptz '2026-12-20 10:00:00+00', null),
  ('02360000-0000-4000-8000-0000000000f7', 'Archived', 'hiku-0236-screen', timestamptz '2026-12-19 10:00:00+00', timestamptz '2026-12-21 18:00:00+00'),
  ('02360000-0000-4000-8000-0000000000f8', 'Active', 'hiku-0236-r2', timestamptz '2026-12-20 11:00:00+00', null),
  ('02360000-0000-4000-8000-0000000000f9', 'Active', 'hiku-0236-christy', timestamptz '2026-12-18 10:00:00+00', null),
  ('02360000-0000-4000-8000-0000000000fa', 'Active', 'hiku-0236-screen', timestamptz '2026-12-20 12:00:00+00', null);
-- cb: accepted at TA Screen with NO stage-entry date on record, with a scorecard (a decision no day can hold).
insert into screening_v2.candidates (id, name, email, status, role_id)
values ('02360000-0000-4000-8000-0000000000cb', 'Rep b Example', 'repb.example@example.test', 'screened', '02010000-0000-4000-8000-0000000000b1');
insert into screening_v2.call_sessions (id, candidate_id, mode, status) values ('02360000-0000-4000-8000-0000000000db', '02360000-0000-4000-8000-0000000000cb', 'live', 'created');
insert into screening_v2.assessments (session_id, candidate_id, source, overall_score, recommendation, provenance, created_at)
values ('02360000-0000-4000-8000-0000000000db', '02360000-0000-4000-8000-0000000000cb', 'phone', 70, 'advance',
        '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"hiku-read-assert","timestamp":"2026-12-01T00:00:00Z"}'::jsonb,
        timestamptz '2026-12-19 06:00:00+00');
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, external_stage_id, session_id)
values ('02360000-0000-4000-8000-0000000000fb', 'hiku-0236-app-b', '02360000-0000-4000-8000-0000000000cb', 'hiku-0236-christy', '02360000-0000-4000-8000-0000000000db');
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, current_stage_entered_at, archived_at)
values ('02360000-0000-4000-8000-0000000000fb', 'Active', 'hiku-0236-screen', null, null);
-- c2's blocked link (f2 above) is Archived: its row must carry no decision. c3 has no application link at all.
set local role service_role;
do $$
declare j json;
begin
  j := screening_v2.hiku_read_query($q$select t0.application_id as application_id, t0.ta_decision as ta_decision, t0.has_ai_scorecard as has_ai_scorecard, t0.stage_entered_on_ist as stage_entered_on_ist, t0.archived_on_ist as archived_on_ist, t0.decided_on_ist as decided_on_ist, t0.decision_use_blocked as decision_use_blocked from hiku_read.ta_decisions t0 where t0.candidate_id in ('02360000-0000-4000-8000-0000000000c6'::uuid, '02360000-0000-4000-8000-0000000000c7'::uuid, '02360000-0000-4000-8000-0000000000c8'::uuid, '02360000-0000-4000-8000-0000000000c9'::uuid) order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('accepted at a stage past Christy: decided the day the stage was entered, with a scorecard',
    (select concat_ws('/', r ->> 'ta_decision', r ->> 'has_ai_scorecard', r ->> 'stage_entered_on_ist', r ->> 'decided_on_ist') from json_array_elements(j -> 'rows') r where r ->> 'application_id' = '02360000-0000-4000-8000-0000000000f6'),
    'accepted/true/2026-12-20/2026-12-20');
  perform _hkr.eq('rejected: decided the IST day it was archived (18:00 UTC is the next IST day), with a scorecard',
    (select concat_ws('/', r ->> 'ta_decision', r ->> 'has_ai_scorecard', r ->> 'archived_on_ist', r ->> 'decided_on_ist') from json_array_elements(j -> 'rows') r where r ->> 'application_id' = '02360000-0000-4000-8000-0000000000f7'),
    'rejected/true/2026-12-21/2026-12-21');
  perform _hkr.eq('accepted without a scorecard: has_ai_scorecard false',
    (select concat_ws('/', r ->> 'ta_decision', r ->> 'has_ai_scorecard', r ->> 'decided_on_ist') from json_array_elements(j -> 'rows') r where r ->> 'application_id' = '02360000-0000-4000-8000-0000000000f8'),
    'accepted/false/2026-12-20');
  perform _hkr.eq('pending at the Christy stage: no decision day',
    (select concat_ws('/', r ->> 'ta_decision', r ->> 'has_ai_scorecard', coalesce(r ->> 'decided_on_ist', 'none')) from json_array_elements(j -> 'rows') r where r ->> 'application_id' = '02360000-0000-4000-8000-0000000000f9'),
    'pending/true/none');
  -- A candidate with a newer non-R1 assessment of ANOTHER application keeps the scorecard on that one only.
  j := screening_v2.hiku_read_query($q$select t0.application_id as application_id, t0.ta_decision as ta_decision, t0.decision_use_blocked as decision_use_blocked, t0.has_ai_scorecard as has_ai_scorecard, t0.current_stage_id as current_stage_id, t0.decided_on_ist as decided_on_ist from hiku_read.ta_decisions t0 where t0.application_id in ('02010000-0000-4000-8000-0000000000f1'::uuid, '02010000-0000-4000-8000-0000000000f2'::uuid, '02010000-0000-4000-8000-0000000000f4'::uuid, '02010000-0000-4000-8000-0000000000f5'::uuid, '02360000-0000-4000-8000-0000000000fa'::uuid) order by 1 asc nulls last limit 51$q$);
  perform _hkr.eq('a decision-use block keeps the row with every decision field null; restricted, erased and public-booking applications are left out',
    (select string_agg(right(r ->> 'application_id', 2) || ':' || (r ->> 'decision_use_blocked') || ':' || coalesce(r ->> 'ta_decision', 'null') || ':' || coalesce(r ->> 'current_stage_id', 'null') || ':' || coalesce(r ->> 'decided_on_ist', 'null'), ',' order by r ->> 'application_id') from json_array_elements(j -> 'rows') r),
    'f1:false:rejected:hiku-read-stage:null,f2:true:null:null:null');
end $$;
reset role;
-- 0236's view is 0198's rule: the same answer as candidate_ta_decisions for the same sessions.
do $$
declare v_view text; v_fn text;
begin
  select string_agg(l.session_id::text || '=' || t.ta_decision, ',' order by l.session_id)
    into v_view
    from hiku_read.ta_decisions t join screening_v2.ashby_application_links l on l.id = t.application_id
   where l.session_id in ('02360000-0000-4000-8000-0000000000d6', '02360000-0000-4000-8000-0000000000d7', '02360000-0000-4000-8000-0000000000d9');
  select string_agg(f.session_id::text || '=' || f.ta_decision, ',' order by f.session_id)
    into v_fn
    from screening_v2.candidate_ta_decisions(array['02360000-0000-4000-8000-0000000000d6', '02360000-0000-4000-8000-0000000000d7', '02360000-0000-4000-8000-0000000000d9']::uuid[]) f;
  perform _hkr.eq('ta_decisions equals candidate_ta_decisions on the same sessions', v_view, v_fn);
  perform _hkr.eq('and that is accepted, rejected, pending', v_fn,
    '02360000-0000-4000-8000-0000000000d6=accepted,02360000-0000-4000-8000-0000000000d7=rejected,02360000-0000-4000-8000-0000000000d9=pending');
end $$;
-- The report's own queries (lib/hiku/ready-reports/daily-funnel.ts), as the compiler writes them, as service_role.
set local role service_role;
do $$
declare j json;
begin
  j := screening_v2.hiku_read_query($q$select t0.ta_decision as ta_decision, t0.has_ai_scorecard as has_ai_scorecard, t0.decided_on_ist as decided_on_ist, count(distinct t0.candidate_id) as count_distinct_candidate_id from hiku_read.ta_decisions t0 where t0.ta_decision in ('accepted', 'rejected') and t0.candidate_id in ('02360000-0000-4000-8000-0000000000c6'::uuid, '02360000-0000-4000-8000-0000000000c7'::uuid, '02360000-0000-4000-8000-0000000000c8'::uuid, '02360000-0000-4000-8000-0000000000c9'::uuid, '02360000-0000-4000-8000-0000000000cb'::uuid) and (t0.decided_on_ist = '2026-12-20'::date or t0.decided_on_ist is null) group by t0.ta_decision, t0.has_ai_scorecard, t0.decided_on_ist limit 51$q$);
  perform _hkr.eq('the report''s grouped decisions read: c6 (scorecard) and c8 (none) accepted on 20 Dec, cb accepted with no date, c7 rejected a day later is not in it',
    (select string_agg((r ->> 'ta_decision') || '/' || (r ->> 'has_ai_scorecard') || '/' || coalesce(r ->> 'decided_on_ist', 'null') || '=' || (r ->> 'count_distinct_candidate_id'), ',' order by r ->> 'has_ai_scorecard' desc, r ->> 'decided_on_ist' nulls last)
       from json_array_elements(j -> 'rows') r),
    'accepted/true/2026-12-20=1,accepted/true/null=1,accepted/false/2026-12-20=1');
  j := screening_v2.hiku_read_query($q$select t1.title as title, t1.order_in_plan as order_in_plan, t1.milestone as milestone, count(distinct t0.candidate_id) as count_distinct_candidate_id from hiku_read.ta_decisions t0 join hiku_read.ashby_stages t1 on t1.stage_id = t0.current_stage_id where t0.decided_on_ist = '2026-12-20'::date and t0.ta_decision = 'accepted' and t0.has_ai_scorecard = true and t0.candidate_id in ('02360000-0000-4000-8000-0000000000c6'::uuid, '02360000-0000-4000-8000-0000000000c7'::uuid, '02360000-0000-4000-8000-0000000000c8'::uuid, '02360000-0000-4000-8000-0000000000c9'::uuid) group by t1.title, t1.order_in_plan, t1.milestone limit 201$q$);
  perform _hkr.eq('TA select by named stage (the join to the catalogue): TA Screen holds c6',
    (select string_agg((r ->> 'title') || '@' || (r ->> 'order_in_plan') || '=' || (r ->> 'count_distinct_candidate_id'), ',') from json_array_elements(j -> 'rows') r), 'TA Screen@1=1');
  j := screening_v2.hiku_read_query($q$select count(*) as count_all from hiku_read.ashby_stages t0 where t0.stage_id in ('hiku-0236-christy', 'hiku-0236-screen', 'hiku-0236-r2') limit 51$q$);
  perform _hkr.eq('the stage catalogue is readable', (j -> 'rows' -> 0 ->> 'count_all'), '3');
  raise notice 'hiku 0236: ta_decisions is 0198''s rule per application with the IST day of the decision, ashby_stages names the stages, nothing untracked or blocked shows';
end $$;
reset role;

-- The rule matrix (S8): thirteen applications that pit 0236's CASE against candidate_ta_decisions, on every branch: a Lead stage, an
-- Archived stage type, the Christy stage named by the mapping's ai_screening_stage_id (and a stage the mapping's reading would
-- call "past Christy" if it were ignored), the Christy stage named by external_stage_id, a milestone rank of at least 1 with no
-- plan and in another plan, a stage after and before Christy in the same plan, status Hired, a null stage, an archived milestone,
-- a stage the catalogue does not know, and no Christy stage at all.
insert into screening_v2.ashby_stage_catalog (stage_id, interview_plan_id, title, stage_type, order_in_plan, milestone, milestone_source) values
  ('hiku-0236-lead', 'hiku-0236-plan', 'Lead stage', 'Lead', 5, 'other', 'default'),
  ('hiku-0236-archived-type', 'hiku-0236-plan', 'Archived type', 'Archived', 6, 'other', 'default'),
  ('hiku-0236-christy-m', 'hiku-0236-plan', 'Christy by mapping', 'Active', 3, 'other', 'default'),
  ('hiku-0236-noplan-r1', null, 'No plan r1', 'Active', null, 'r1', 'default'),
  ('hiku-0236-other-plan-r3', 'hiku-0236-plan-b', 'Other plan r3', 'Active', 0, 'r3', 'default'),
  ('hiku-0236-christy-c', 'hiku-0236-plan-c', 'Christy c', 'Active', 2, 'christy', 'default'),
  ('hiku-0236-before-c', 'hiku-0236-plan-c', 'Before c', 'Active', 1, 'other', 'default'),
  ('hiku-0236-after-c', 'hiku-0236-plan-c', 'After c', 'Active', 3, 'other', 'default'),
  ('hiku-0236-ms-archived', 'hiku-0236-plan', 'Milestone archived', 'Active', 7, 'archived', 'default');
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
values ('02360004-0000-4000-8000-000000000001', 'hiku-0236-job', '02010000-0000-4000-8000-0000000000b1', '02010000-0000-4000-8000-0000000000a1',
        'hiku-0236-christy-m', 'hiku-0236-ta', 'paused', 'manual', 'phone_primary', null);
create temp table _m0236 (n int primary key, ext_stage text, with_mapping boolean, status text, stage text, expect text) on commit drop;
insert into _m0236 values
  (1, 'hiku-0236-christy', false, 'Active', 'hiku-0236-lead', 'pending'),
  (2, 'hiku-0236-christy', false, 'Active', 'hiku-0236-archived-type', 'pending'),
  (3, 'hiku-0236-screen', true, 'Active', 'hiku-0236-christy-m', 'pending'),
  (4, 'hiku-0236-christy', false, 'Active', 'hiku-0236-christy', 'pending'),
  (5, 'hiku-0236-christy', false, 'Active', 'hiku-0236-noplan-r1', 'accepted'),
  (6, 'hiku-0236-christy', false, 'Active', 'hiku-0236-other-plan-r3', 'accepted'),
  (7, 'hiku-0236-christy-c', false, 'Active', 'hiku-0236-before-c', 'pending'),
  (8, 'hiku-0236-christy-c', false, 'Active', 'hiku-0236-after-c', 'accepted'),
  (9, 'hiku-0236-christy', false, 'Hired', 'hiku-0236-screen', 'accepted'),
  (10, 'hiku-0236-christy', false, 'Active', null, 'pending'),
  (11, 'hiku-0236-christy', false, 'Active', 'hiku-0236-ms-archived', 'pending'),
  (12, 'hiku-0236-christy', false, 'Active', 'hiku-0236-unknown', 'pending'),
  (13, null, false, 'Active', 'hiku-0236-screen', 'pending');
insert into screening_v2.candidates (id, name, email, status, role_id)
select ('02360001-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'Matrix ' || n || ' Example', 'matrix' || n || '.example@example.test', 'screened', '02010000-0000-4000-8000-0000000000b1'
  from _m0236;
insert into screening_v2.call_sessions (id, candidate_id, mode, status)
select ('02360002-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('02360001-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'live', 'created'
  from _m0236;
insert into screening_v2.ashby_application_links (id, external_application_id, candidate_id, external_stage_id, session_id, job_mapping_id)
select ('02360003-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'hiku-0236-matrix-' || n, ('02360001-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ext_stage,
       ('02360002-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, case when with_mapping then '02360004-0000-4000-8000-000000000001'::uuid end
  from _m0236;
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, current_stage_entered_at)
select ('02360003-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, status, stage, timestamptz '2026-12-20 10:00:00+00'
  from _m0236;
do $$
declare v_view text; v_fn text; v_expect text;
begin
  select string_agg(m.n || '=' || t.ta_decision, ',' order by m.n) into v_view
    from _m0236 m join hiku_read.ta_decisions t on t.application_id = ('02360003-0000-4000-8000-' || lpad(m.n::text, 12, '0'))::uuid;
  select string_agg(m.n || '=' || f.ta_decision, ',' order by m.n) into v_fn
    from _m0236 m join screening_v2.candidate_ta_decisions(array(select ('02360002-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from _m0236)) f
      on f.session_id = ('02360002-0000-4000-8000-' || lpad(m.n::text, 12, '0'))::uuid;
  select string_agg(n || '=' || expect, ',' order by n) into v_expect from _m0236;
  perform _hkr.eq('the 0236 view equals candidate_ta_decisions on every row of the rule matrix', v_view, v_fn);
  perform _hkr.eq('and every row of the matrix is the decision the rule gives', v_fn, v_expect);
end
$$;

-- ── 8. the compiler's type listing matches the views (lib/hiku/reads/types.ts) ──
do $$
begin
  perform _hkr.eq('type listing md5',
    (select md5(string_agg(table_name || '.' || column_name || ':' || data_type, ',' order by table_name collate "C", ordinal_position))
       from information_schema.columns where table_schema = 'hiku_read'),
    '08bd4ef0ded96f62755036b52695f8fa');
end $$;

do $$ begin raise notice 'hiku 0201: ALL ASSERTIONS PASSED'; end $$;

rollback;
