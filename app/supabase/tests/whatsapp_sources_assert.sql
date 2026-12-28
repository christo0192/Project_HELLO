-- =====================================================================
-- Sources (M067, slice 1): behaviour on real rows. Each scenario names the ruling it holds
-- (rulings S1 to S28 of M067: 'S17_make_live' is ruling S17).
--
-- Run on a database with every migration applied (the Sources migration twice), after whatsapp_assert.sql and
-- whatsapp_knowledge_assert.sql on the same chain (scripts/test-whatsapp-sources.sh; locally the PGlite
-- harness: TWICE=1 node run.mjs <repo> app/supabase/tests/whatsapp_sources_assert.sql).
-- ONE transaction, rolled back at the end. A failed check raises 'so FAIL <scenario>/<check>'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
--
-- One connection cannot show two people pressing at the same instant: here the second press simply comes
-- after the first, with the screen it had before. The docker harness adds the real two-connection steps.
-- All people, numbers, addresses and ids are invented.
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _so;
create table _so.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _so.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'so FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _so.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 10:05 IST plus m minutes (Monday 2026-11-02 plus d days).
create function _so.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T04:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
-- Day d of the run at h:m IST.
create function _so.ist(p_day integer, p_h integer, p_m integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-01T18:30:00Z'::timestamptz + make_interval(days => p_day, hours => p_h, mins => p_m);
$$;
create function _so.uid(p_a integer, p_b integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-80' || lpad(p_a::text, 2, '0') || '-' || lpad(p_b::text, 12, '0'))::uuid;
$$;
-- Staff: 1 an admin "Asha Verma", 2 an interviewer "Ravi Nair", 3 a second interviewer with no Google name.
create function _so.ta(p_n integer) returns uuid language sql immutable as $$ select _so.uid(91, p_n); $$;
insert into auth.users (id, email) values
  (_so.ta(1), 'asha@example.test'), (_so.ta(2), 'ravi@example.test'), (_so.ta(3), 'third@example.test')
on conflict (id) do nothing;
insert into auth.identities (user_id, provider, provider_id, identity_data, last_sign_in_at) values
  (_so.ta(1), 'google', 'g-so-1', '{"full_name": "Asha Verma"}', '2026-11-01T00:00:00Z'),
  (_so.ta(2), 'google', 'g-so-2', '{"full_name": "Ravi Nair"}', '2026-11-01T00:00:00Z');

-- ── Fixtures ────────────────────────────────────────────────────────────
create table _so.k (k text primary key, id uuid not null);
create function _so.k(p text) returns uuid language sql stable as $$ select id from _so.k where k = p; $$;

with r as (
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active)
  values ('Inside Sales Associate', 'Sell courses over the phone from the office.', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'sq1', 'question', 'Question one?', 'mandatory', true)), true)
  returning id)
insert into _so.k select 'role', r.id from r;
-- Job A (labelled), job B (no label: the role title), job Z (archived).
with m as (
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label)
  values ('so-job-a', _so.k('role'), _so.ta(1), 'so-hc-a', 'so-ta-a', 'enabled', 'manual', '2026-10-01T00:00:00Z',
          'Sales Associate Pune')
  returning id)
insert into _so.k select 'A', m.id from m;
with m as (
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label)
  values ('so-job-b', _so.k('role'), _so.ta(1), 'so-hc-b', 'so-ta-b', 'enabled', 'manual', '2026-10-01T00:00:00Z', null)
  returning id)
insert into _so.k select 'B', m.id from m;
with m as (
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label, archived_at)
  values ('so-job-z', _so.k('role'), _so.ta(1), 'so-hc-z', 'so-ta-z', 'paused', 'manual', '2026-10-01T00:00:00Z',
          'Old job', '2026-10-20T00:00:00Z')
  returning id)
insert into _so.k select 'Z', m.id from m;

-- A candidate and one application for job p_job; returns the link.
create function _so.person(p_n integer, p_job uuid, p_name text default null) returns uuid language plpgsql as $$
declare c uuid; l uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid, owner_id)
  values (_so.k('role'), coalesce(p_name, 'Neha Test' || p_n), 'neha' || p_n || '@example.test',
          '+9197644' || lpad(p_n::text, 5, '0'), true, _so.ta(1))
  returning id into c;
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at)
  values (_so.uid(12, p_n)::text, _so.uid(32, p_n)::text, 'so-job', p_job, repeat('k', 64), c,
          '2026-10-30T00:00:00Z')
  returning id into l;
  return l;
end;
$$;
create function _so.cand(p_link uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.ashby_application_links where id = p_link;
$$;
create function _so.digest(p_link uuid) returns text language sql stable as $$
  select screening_v2.sha256_hex(k.phone_e164) from screening_v2.ashby_application_links l
    join screening_v2.candidates k on k.id = l.candidate_id where l.id = p_link;
$$;
-- A Christy thread (warm) for person n on job p_job.
create function _so.christy(p_n integer, p_job uuid, p_name text default null) returns uuid language plpgsql as $$
declare l uuid := _so.person(p_n, p_job, p_name); t uuid;
begin
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    last_inbound_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (l, _so.cand(l), 'warm', _so.digest(l), _so.at(0, -10), _so.at(0, -60), _so.at(0, -60), _so.at(0, -60),
          _so.at(0, -60))
  returning id into t;
  return t;
end;
$$;
-- A Lexy invite for person n on job p_job, with its thread; returns the INVITE id.
create function _so.lexy(p_n integer, p_job uuid) returns uuid language plpgsql as $$
declare l uuid := _so.person(p_n, p_job); i uuid; t uuid;
begin
  insert into screening_v2.whatsapp_lexy_invites (ashby_application_id, application_link_id, candidate_id, source,
    requested_at, job_title, job_mapping_id, invite_sent_at, created_at, updated_at)
  values (_so.uid(12, p_n)::text, l, _so.cand(l), 'manual', _so.at(0, -90), 'Inside Sales Associate', p_job,
          _so.at(0, -60), _so.at(0, -90), _so.at(0, -90))
  returning id into i;
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    last_inbound_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (i, _so.cand(l), 'lexy', _so.digest(l), _so.at(0, -10), _so.at(0, -60), _so.at(0, -60), _so.at(0, -60),
          _so.at(0, -60))
  returning id into t;
  update screening_v2.whatsapp_lexy_invites set thread_id = t where id = i;
  return i;
end;
$$;

-- Helpers are volatile on purpose: a stable one would not see what the call before it in the same statement wrote. Those that only read
-- carry a SET clause, which keeps Postgres from inlining them (an inlined one is stable again).
create function _so.st(v jsonb) returns text language sql immutable as $$ select v ->> 'status'; $$;
create function _so.src(p_id uuid) returns screening_v2.whatsapp_sources language sql set search_path = pg_catalog as $$
  select * from screening_v2.whatsapp_sources where id = p_id;
$$;
create function _so.ver(p_id uuid) returns integer language sql set search_path = pg_catalog as $$
  select version from screening_v2.whatsapp_sources where id = p_id;
$$;
create function _so.vid(p_id uuid, p_state text) returns uuid language sql set search_path = pg_catalog as $$
  select id from screening_v2.whatsapp_source_versions where source_id = p_id and state = p_state;
$$;
create function _so.show(p_id uuid, p_now timestamptz default _so.at(0)) returns jsonb language sql set search_path = pg_catalog as $$
  select screening_v2.whatsapp_source_get(p_id, 'admin', p_now) -> 'source';
$$;
create function _so.status(p_id uuid, p_now timestamptz default _so.at(0)) returns text language sql set search_path = pg_catalog as $$
  select _so.show(p_id, p_now) ->> 'status';
$$;
-- One section as the reader sends it, judged with the question of today (0264: 'judge_2').
create function _so.sec(p_title text, p_body text, p_held text default null, p_hidden boolean default false,
                        p_lock text default null) returns jsonb language sql immutable as $$
  select jsonb_build_object('title', p_title, 'body', p_body, 'hidden', p_hidden, 'lock_reason', p_lock, 'judged', '["judge_2"]'::jsonb,
           'held', case when p_held is null then '[]'::jsonb
                        else jsonb_build_array(jsonb_build_object('text', p_held, 'reason', 'money')) end);
$$;
create function _so.add(p_label text, p_bot text default 'both', p_job uuid default null, p_now timestamptz default _so.at(0),
                        p_kind text default 'link') returns uuid language plpgsql as $$
declare v jsonb;
begin
  v := screening_v2.whatsapp_source_add(p_kind, p_label,
         case when p_kind = 'link' then 'https://pages.example-hiring.test/' || md5(p_label) end,
         case when p_kind <> 'link' then p_label || '.pdf' end, p_bot, p_job, _so.ta(1), 'admin', p_now);
  if _so.st(v) <> 'ok' then raise exception 'so FAIL fixture/add %: %', p_label, v; end if;
  return (v -> 'source' ->> 'id')::uuid;
end;
$$;
-- The same sections, every judgement in them with the mark of today's question.
create function _so.today(p_sections jsonb) returns jsonb language sql immutable as $$
  select case when jsonb_typeof(p_sections) is distinct from 'array' then p_sections else (
    select coalesce(jsonb_agg(case when jsonb_typeof(e -> 'judged') = 'array' and not e -> 'judged' ? 'judge_2'
                                   then jsonb_set(e, '{judged}', (e -> 'judged') || '["judge_2"]') else e end order by o), '[]'::jsonb)
      from jsonb_array_elements(p_sections) with ordinality a(e, o)) end;
$$;
-- The queue reads the source: started and done with these sections. Asks for a new reading when none is due.
create function _so.read(p_id uuid, p_sections jsonb, p_now timestamptz default _so.at(0), p_cut boolean default false,
                         p_today boolean default true)
returns jsonb language plpgsql as $$
declare s screening_v2.whatsapp_sources; v jsonb;
begin
  s := _so.src(p_id);
  if s.read_state <> 'waiting' then
    v := screening_v2.whatsapp_source_read_again(p_id, _so.ta(1), 'admin', p_now);
    if _so.st(v) <> 'ok' then raise exception 'so FAIL fixture/read_again: %', v; end if;
    s := _so.src(p_id);
  end if;
  v := screening_v2.whatsapp_source_read_start(p_id, s.read_attempt, p_now);
  if _so.st(v) <> 'ok' then raise exception 'so FAIL fixture/read_start: %', v; end if;
  return screening_v2.whatsapp_source_read_done(p_id, s.read_attempt, s.kind, s.file_label,
    case when p_today then _so.today(p_sections) else p_sections end, p_cut, p_now);
end;
$$;
create function _so.live(p_id uuid, p_now timestamptz default _so.at(0), p_who integer default 1) returns jsonb language sql as $$
  select screening_v2.whatsapp_source_make_live(p_id, _so.vid(p_id, 'waiting'), _so.ver(p_id), _so.ta(p_who), 'admin', p_now);
$$;
-- A section of the waiting version, by title (and position when a title is used twice).
create function _so.sid(p_id uuid, p_title text, p_pos integer default null) returns uuid language sql set search_path = pg_catalog as $$
  select id from screening_v2.whatsapp_source_sections
   where version_id = _so.vid(p_id, 'waiting') and title = p_title and (p_pos is null or position = p_pos);
$$;
create function _so.use(p_id uuid, p_title text, p_use boolean, p_pos integer default null) returns jsonb language sql as $$
  select screening_v2.whatsapp_source_section_use(p_id, _so.sid(p_id, p_title, p_pos), p_use, _so.vid(p_id, 'waiting'),
                                                  _so.ver(p_id), _so.ta(1), 'admin', _so.at(0));
$$;
-- The titles that are on in the waiting version, in page order, and every section's mark.
create function _so.on(p_id uuid) returns text language sql set search_path = pg_catalog as $$
  select coalesce(string_agg(title, ',' order by position), '') from screening_v2.whatsapp_source_sections
   where version_id = _so.vid(p_id, 'waiting') and use;
$$;
create function _so.marks(p_id uuid) returns text language sql set search_path = pg_catalog as $$
  select string_agg(mark, ',' order by position) from screening_v2.whatsapp_source_sections
   where version_id = _so.vid(p_id, 'waiting');
$$;
-- What a bot reads, as titles in order.
create function _so.titles(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(e ->> 'title', ',' order by o), '') from jsonb_array_elements(v -> 'pages') with ordinality a(e, o);
$$;
create function _so.christy_reads(p_thread uuid) returns text language sql set search_path = pg_catalog as $$
  select _so.titles(screening_v2.whatsapp_source_for_thread(p_thread));
$$;
create function _so.lexy_reads(p_invite uuid) returns text language sql set search_path = pg_catalog as $$
  select _so.titles(screening_v2.whatsapp_source_for_invite(p_invite));
$$;
create function _so.switches(p_sources boolean, p_knowledge boolean) returns void language sql as $$
  update screening_v2.whatsapp_source_settings set enabled = p_sources;
  update screening_v2.whatsapp_knowledge_settings set enabled = p_knowledge;
$$;
create function _so.wipe() returns void language sql as $$
  delete from screening_v2.whatsapp_sources;
  delete from screening_v2.whatsapp_source_events;
$$;
-- The daily check claims this one link and answers with these sections.
create function _so.check(p_id uuid, p_day integer, p_sections jsonb, p_today boolean default true) returns jsonb language plpgsql as $$
declare v jsonb; i jsonb;
begin
  v := screening_v2.whatsapp_source_check_claim(_so.ist(p_day, 1, 30), 2);
  select e into i from jsonb_array_elements(v -> 'items') e where e ->> 'id' = p_id::text;
  if i is null then raise exception 'so FAIL fixture/check: not claimed on day %: %', p_day, v; end if;
  return screening_v2.whatsapp_source_read_done(p_id, (i ->> 'attempt')::integer, 'link', null,
    case when p_today then _so.today(p_sections) else p_sections end, false,
                                                _so.ist(p_day, 1, 31));
end;
$$;
insert into _so.k select 'T', _so.christy(1, _so.k('A'));
insert into _so.k select 'TB', _so.christy(2, _so.k('B'));
insert into _so.k select 'I', _so.lexy(3, _so.k('A'));
insert into _so.k select 'IT', thread_id from screening_v2.whatsapp_lexy_invites where id = _so.k('I');

-- ═════════════════════════════════════════════════════════════════════
-- posture
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S18_S25_posture'; r record; n integer := 0; v jsonb;
begin
  perform _so.ok(s, 'ships_off', (select count(*) = 1 and bool_and(not enabled and version = 1)
                                    from screening_v2.whatsapp_source_settings));
  perform _so.ok(s, 'ships_empty', (select count(*) from screening_v2.whatsapp_sources) = 0
                 and (select count(*) from screening_v2.whatsapp_source_events) = 0);
  for r in select c.oid, c.relname, c.relrowsecurity from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
            where ns.nspname = 'screening_v2' and c.relkind = 'r' and c.relname ~ '^whatsapp_source(s|_)' loop
    n := n + 1;
    perform _so.ok(s, 'rls', r.relrowsecurity, r.relname);
    perform _so.ok(s, 'no_anon', not has_table_privilege('anon', r.oid, 'select,insert,update,delete')
                   and not has_table_privilege('authenticated', r.oid, 'select,insert,update,delete'), r.relname);
    -- Nobody can make a text live but the functions: the service role cannot write these tables.
    perform _so.ok(s, 'service_reads_only', has_table_privilege('service_role', r.oid, 'select')
                   and not has_table_privilege('service_role', r.oid, 'insert,update,delete,truncate'), r.relname);
  end loop;
  perform _so.ok(s, 'five_tables', n = 5, n::text);
  n := 0;
  for r in select p.oid, p.oid::regprocedure::text as f, p.prosecdef, p.proconfig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'screening_v2' and p.proname like 'whatsapp\_source\_%' loop
    n := n + 1;
    perform _so.ok(s, 'service_only', has_function_privilege('service_role', r.oid, 'execute')
                   and not has_function_privilege('anon', r.oid, 'execute')
                   and not has_function_privilege('authenticated', r.oid, 'execute')
                   and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = r.oid and a.grantee = 0), r.f);
    perform _so.ok(s, 'definer_search_path', r.prosecdef and r.proconfig = array['search_path=pg_catalog, screening_v2'], r.f);
  end loop;
  perform _so.ok(s, 'functions_counted', n = 51, n::text);
  -- The privacy guard of whatsapp_assert.sql, on these tables.
  perform _so.ok(s, 'column_names', not exists (
    select 1 from information_schema.columns where table_schema = 'screening_v2' and table_name ~ '^whatsapp_source(s|_)'
       and (column_name ~ '(phone|e164|name|wa_id|wamid|text|message_body)' or column_name = 'body')));
  -- Every foreign key has an index that starts with its column.
  perform _so.ok(s, 'fk_indexed', not exists (
    select 1 from pg_constraint c where c.contype = 'f' and c.conrelid::regclass::text ~ 'whatsapp_source'
       and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = c.conkey[1])));
  -- S19: the events name a source without a foreign key.
  perform _so.ok('S19', 'events_no_fk', not exists (select 1 from pg_constraint
    where contype = 'f' and conrelid = 'screening_v2.whatsapp_source_events'::regclass));
  v := screening_v2.whatsapp_source_list(false, 'admin', _so.at(0));
  perform _so.ok(s, 'empty_list', _so.st(v) = 'ok' and v -> 'sources' = '[]'::jsonb and v -> 'pools' = '[]'::jsonb
                 and not (v -> 'switches' ->> 'enabled')::boolean
                 and v -> 'limits' = '{"max_open": 30, "max_sections": 60, "max_live_chars": 24000}'::jsonb, v::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S25, S28: nothing reaches a bot while a switch is off, or while nothing is live.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S25_S28_switches'; i uuid; v jsonb; off constant jsonb := '{"status": "ok", "enabled": false, "pages": []}';
begin
  perform _so.ok(s, 'as_shipped', screening_v2.whatsapp_source_for_thread(_so.k('T')) = off
                 and screening_v2.whatsapp_source_for_invite(_so.k('I')) = off);
  i := _so.add('About us');
  perform _so.read(i, jsonb_build_array(_so.sec('Who we are', 'We teach working professionals.')));
  perform _so.ok(s, 'live_while_off', _so.st(_so.live(i)) = 'ok' and _so.status(i) = 'live');
  perform _so.ok('S22', 'not_in_use_while_off', not (_so.show(i) ->> 'in_use')::boolean);
  perform _so.ok(s, 'sources_off', screening_v2.whatsapp_source_for_thread(_so.k('T')) = off
                 and screening_v2.whatsapp_source_for_invite(_so.k('I')) = off);
  perform _so.switches(true, false);
  perform _so.ok(s, 'knowledge_off', screening_v2.whatsapp_source_for_thread(_so.k('T')) = off
                 and screening_v2.whatsapp_source_for_invite(_so.k('I')) = off);
  perform _so.ok('S22', 'not_in_use_knowledge_off', not (_so.show(i) ->> 'in_use')::boolean);
  perform _so.switches(true, true);
  perform _so.ok(s, 'both_on', _so.christy_reads(_so.k('T')) = 'Who we are' and _so.lexy_reads(_so.k('I')) = 'Who we are'
                 and (_so.show(i) ->> 'in_use')::boolean);
  delete from screening_v2.whatsapp_knowledge_settings;
  perform _so.ok(s, 'knowledge_row_missing', screening_v2.whatsapp_source_for_thread(_so.k('T')) = off);
  insert into screening_v2.whatsapp_knowledge_settings (id, enabled, updated_at) values (1, true, _so.at(0));
  delete from screening_v2.whatsapp_source_settings;
  perform _so.ok(s, 'sources_row_missing', screening_v2.whatsapp_source_for_thread(_so.k('T')) = off);
  -- The switch: admin only, compare and set, and it comes back from a missing row.
  v := screening_v2.whatsapp_source_settings_write(true, 0, _so.ta(2), 'interviewer', _so.at(0));
  perform _so.ok('S20', 'switch_admin_only', _so.st(v) = 'forbidden', v::text);
  v := screening_v2.whatsapp_source_settings_write(true, 5, _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'switch_stale', _so.st(v) = 'version_conflict' and (v ->> 'version')::integer = 0, v::text);
  v := screening_v2.whatsapp_source_settings_write(true, 0, _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'switch_on', _so.st(v) = 'ok' and (v -> 'switches' ->> 'enabled')::boolean
                 and (v -> 'switches' ->> 'in_use')::boolean and v -> 'switches' ->> 'updated_by_name' = 'Asha', v::text);
  v := screening_v2.whatsapp_source_settings_write(false, 1, _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'switch_off', _so.st(v) = 'ok' and screening_v2.whatsapp_source_for_thread(_so.k('T')) = off
                 and (select string_agg(action, ',' order by id) from screening_v2.whatsapp_source_events
                       where source_id is null) = 'enabled_on,enabled_off');
  perform _so.switches(true, true);
  -- Unknown people, and a Lexy thread asked for as Christy.
  perform _so.ok(s, 'unknown', _so.st(screening_v2.whatsapp_source_for_thread(gen_random_uuid())) = 'not_found'
                 and _so.st(screening_v2.whatsapp_source_for_invite(gen_random_uuid())) = 'not_found'
                 and _so.st(screening_v2.whatsapp_source_for_thread(_so.k('IT'))) = 'not_found');
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- add
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'add'; v jsonb; x text; i uuid; n integer;
begin
  v := screening_v2.whatsapp_source_add('link', '  About us  ', 'https://www.example-hiring.test/about?x=1#team', null, 'both', null,
                                        _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'link', _so.st(v) = 'ok' and v ->> 'attempt' = '1' and v -> 'source' ->> 'label' = 'About us'
                 and v -> 'source' ->> 'url' = 'https://www.example-hiring.test/about?x=1'
                 and (v -> 'source' ->> 'all_jobs')::boolean and v -> 'source' ->> 'status' = 'waiting'
                 and v -> 'source' -> 'live' = 'null'::jsonb and v -> 'source' -> 'waiting' = 'null'::jsonb
                 and v -> 'source' ->> 'created_by_name' = 'Asha', v::text);
  i := (v -> 'source' ->> 'id')::uuid;
  -- Before any restore of this run, which takes the same lock.
  perform _so.ok(s, 'one_add_at_a_time', exists (select 1 from pg_locks where locktype = 'advisory'
                 and objid::bigint = (hashtext('screening_v2.whatsapp_source_add')::bigint & 4294967295)));
  v := screening_v2.whatsapp_source_add('link', 'Again', 'https://www.example-hiring.test/about?x=1', null, 'both', null,
                                        _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'same_link_twice', _so.st(v) = 'duplicate' and (v ->> 'id')::uuid = i, v::text);
  v := screening_v2.whatsapp_source_add('link', 'For one job', 'https://www.example-hiring.test/about?x=1', null, 'both', _so.k('A'),
                                        _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'same_link_other_job', _so.st(v) = 'ok' and not (v -> 'source' ->> 'all_jobs')::boolean
                 and v -> 'source' ->> 'job_title' = 'Sales Associate Pune', v::text);
  -- S15: a Hindi file name keeps its label.
  v := screening_v2.whatsapp_source_add('pdf', 'Handbook', null, U&'\0928\0940\0924\093F \092A\0941\0938\094D\0924\093F\0915\093E.pdf', 'lexy', _so.k('B'),
                                        _so.ta(1), 'admin', _so.at(0));
  perform _so.ok('S15', 'hindi_file_label', _so.st(v) = 'ok'
                 and v -> 'source' ->> 'file_label' = U&'\0928\0940\0924\093F \092A\0941\0938\094D\0924\093F\0915\093E.pdf', v::text);
  foreach x in array array['http://www.example-hiring.test', 'https://', 'https://user@example-hiring.test/', 'ftp://example-hiring.test',
                           'https://example-hiring.test/a b', 'www.example-hiring.test', '', '#top'] loop
    v := screening_v2.whatsapp_source_add('link', 'Bad', x, null, 'both', null, _so.ta(1), 'admin', _so.at(0));
    perform _so.ok(s, 'bad_url', _so.st(v) = 'invalid_request' and v ->> 'field' = 'url', x || ' ' || v::text);
  end loop;
  v := screening_v2.whatsapp_source_add('pdf', 'No file', null, null, 'both', null, _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'file_needs_label', _so.st(v) = 'invalid_request' and v ->> 'field' = 'file_label', v::text);
  perform _so.ok(s, 'bad_kind', screening_v2.whatsapp_source_add('doc', 'x', null, 'x.doc', 'both', null, _so.ta(1), 'admin', _so.at(0)) ->> 'field' = 'kind');
  perform _so.ok(s, 'bad_bot', screening_v2.whatsapp_source_add('pdf', 'x', null, 'x.pdf', 'dex', null, _so.ta(1), 'admin', _so.at(0)) ->> 'field' = 'bot');
  perform _so.ok(s, 'bad_label', screening_v2.whatsapp_source_add('pdf', '  ', null, 'x.pdf', 'both', null, _so.ta(1), 'admin', _so.at(0)) ->> 'field' = 'label');
  perform _so.ok(s, 'job_archived', _so.st(screening_v2.whatsapp_source_add('pdf', 'x', null, 'x.pdf', 'both', _so.k('Z'), _so.ta(1), 'admin', _so.at(0))) = 'not_found');
  perform _so.ok(s, 'needs_actor', _so.st(screening_v2.whatsapp_source_add('pdf', 'x', null, 'x.pdf', 'both', null, null, 'admin', _so.at(0))) = 'invalid_request');
  -- At most 30 that are not archived.
  select 30 - count(*) into n from screening_v2.whatsapp_sources;
  for k in 1..n loop perform _so.add('Filler ' || k); end loop;
  v := screening_v2.whatsapp_source_add('pdf', 'The 31st', null, 'x.pdf', 'both', null, _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'cap_30', _so.st(v) = 'over_limit' and v ->> 'reason' = 'too_many_sources' and v ->> 'max_open' = '30', v::text);
  perform _so.ok(s, 'archive_frees_one', _so.st(screening_v2.whatsapp_source_archive(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0))) = 'ok'
                 and _so.st(screening_v2.whatsapp_source_add('pdf', 'Now the 30th', null, 'x.pdf', 'both', null, _so.ta(1), 'admin', _so.at(0))) = 'ok');
  v := screening_v2.whatsapp_source_restore(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'restore_over_cap', _so.st(v) = 'over_limit', v::text);
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S20: admins only, for everything, also with TA access on.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S20_admins_only'; i uuid; w uuid; x uuid; v jsonb; role text; before text; q text;
begin
  update screening_v2.whatsapp_knowledge_settings set ta_access = true;
  i := _so.add('About us');
  perform _so.read(i, jsonb_build_array(_so.sec('One', 'First text.'), _so.sec('Two', 'Second text.')));
  w := _so.vid(i, 'waiting'); x := _so.sid(i, 'One');
  before := _so.show(i)::text || (select count(*) from screening_v2.whatsapp_source_events);
  foreach role in array array['interviewer', 'viewer', null] loop
    foreach q in array array[
      'whatsapp_source_list(true, $6, $5)', 'whatsapp_source_get($1, $6, $5)', 'whatsapp_source_overview($6, $5)',
      'whatsapp_source_add(''pdf'', ''x'', null, ''x.pdf'', ''both'', null, $4, $6, $5)',
      'whatsapp_source_read_again($1, $4, $6, $5)', 'whatsapp_source_section_use($1, $3, false, $2, 2, $4, $6, $5)',
      'whatsapp_source_make_live($1, $2, 2, $4, $6, $5)', 'whatsapp_source_edit_live($1, 2, $4, $6, $5)',
      'whatsapp_source_keep_old($1, $2, 2, $4, $6, $5)', 'whatsapp_source_set_job($1, $1, 2, $4, $6, $5)',
      'whatsapp_source_archive($1, 2, $4, $6, $5)', 'whatsapp_source_restore($1, 2, $4, $6, $5)',
      'whatsapp_source_delete($1, 2, $4, $6, $5)', 'whatsapp_source_settings_write(true, 1, $4, $6, $5)',
      'whatsapp_source_try(''christy'', null, true, $6)'] loop
      execute 'select screening_v2.' || q || ' from (select $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::timestamptz, $6::text) z'
        into v using i, w, x, _so.ta(2), _so.at(0), role;
      perform _so.ok(s, 'refused', v = '{"status": "forbidden", "needs": "admin"}'::jsonb, q || ' ' || coalesce(role, 'null') || ' ' || v::text);
    end loop;
  end loop;
  perform _so.ok(s, 'nothing_written', before = _so.show(i)::text || (select count(*) from screening_v2.whatsapp_source_events));
  -- Try it with what is live is what the bot says anyway: allowed, without the staff label.
  perform _so.live(i);
  v := screening_v2.whatsapp_source_try('christy', null, false, 'interviewer');
  perform _so.ok(s, 'try_live_for_ta', _so.titles(v) = 'One,Two' and v #> '{pages,0,source_label}' is null, v::text);
  update screening_v2.whatsapp_knowledge_settings set ta_access = false;
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S13: the states of a reading, the real start, the attempt number.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S13_reading'; i uuid; v jsonb; one constant jsonb := jsonb_build_array(_so.sec('One', 'First text.'));
begin
  i := _so.add('Slow page');
  perform _so.ok(s, 'waiting', _so.status(i, _so.at(0, 29)) = 'waiting');
  -- It waits 25 minutes behind other files, then starts: the 10 minutes count from the start.
  v := screening_v2.whatsapp_source_read_start(i, 1, _so.at(0, 25));
  perform _so.ok(s, 'start', _so.st(v) = 'ok' and v ->> 'kind' = 'link' and v ->> 'url' like 'https://%' and (v ->> 'all_jobs')::boolean, v::text);
  perform _so.ok(s, 'reading', _so.status(i, _so.at(0, 34)) = 'reading');
  perform _so.ok(s, 'start_twice', _so.st(screening_v2.whatsapp_source_read_start(i, 1, _so.at(0, 26))) = 'stale_attempt');
  perform _so.ok(s, 'busy', _so.st(screening_v2.whatsapp_source_read_again(i, _so.ta(1), 'admin', _so.at(0, 34))) = 'busy');
  v := _so.show(i, _so.at(0, 36));
  perform _so.ok(s, 'lost_after_10', v ->> 'status' = 'failed' and v -> 'read' ->> 'state' = 'failed'
                 and v -> 'read' ->> 'code' = 'interrupted', v::text);
  -- Staff try again; the first reading then finishes: refused, nothing written.
  v := screening_v2.whatsapp_source_read_again(i, _so.ta(1), 'admin', _so.at(0, 36));
  perform _so.ok(s, 'try_again', _so.st(v) = 'ok' and v ->> 'attempt' = '2' and v -> 'source' ->> 'status' = 'waiting', v::text);
  v := screening_v2.whatsapp_source_read_done(i, 1, 'link', null, one, false, _so.at(0, 37));
  perform _so.ok(s, 'old_attempt_done', _so.st(v) = 'stale_attempt' and v ->> 'attempt' = '2' and _so.vid(i, 'waiting') is null, v::text);
  v := screening_v2.whatsapp_source_read_failed(i, 1, 'site_error', null, _so.at(0, 37));
  perform _so.ok(s, 'old_attempt_failed', _so.st(v) = 'stale_attempt' and _so.status(i, _so.at(0, 37)) = 'waiting', v::text);
  -- The queue died with the server: after 30 minutes it says so.
  v := _so.show(i, _so.at(0, 67));
  perform _so.ok(s, 'never_started', v ->> 'status' = 'failed' and v -> 'read' ->> 'code' = 'interrupted', v::text);
  -- S15: the reasons, with the other site's host.
  v := screening_v2.whatsapp_source_read_failed(i, 2, 'other_site', 'Elsewhere.Example.test', _so.at(0, 38));
  perform _so.ok('S15', 'other_site', _so.st(v) = 'ok' and _so.show(i) -> 'read' ->> 'code' = 'other_site'
                 and _so.show(i) -> 'read' ->> 'host' = 'elsewhere.example.test' and _so.status(i) = 'failed', _so.show(i)::text);
  perform _so.ok('S15', 'odd_host_dropped', _so.st(screening_v2.whatsapp_source_read_again(i, _so.ta(1), 'admin', _so.at(0, 39))) = 'ok'
                 and _so.st(screening_v2.whatsapp_source_read_failed(i, 3, 'other_site', 'bad host/', _so.at(0, 39))) = 'ok'
                 and _so.show(i) -> 'read' -> 'host' = 'null'::jsonb);
  perform _so.ok(s, 'code_shape', _so.st(screening_v2.whatsapp_source_read_failed(i, 3, 'Not A Code', null, _so.at(0, 39))) = 'invalid_request');
  v := _so.read(i, one, _so.at(0, 40), true);
  perform _so.ok(s, 'needs_review', v ->> 'outcome' = 'new' and _so.status(i) = 'needs_review'
                 and (_so.show(i) -> 'waiting' ->> 'cut')::boolean and _so.show(i) -> 'read' ->> 'state' = 'idle', v::text);
  perform _so.ok(s, 'done_twice', _so.st(screening_v2.whatsapp_source_read_done(i, 4, 'link', null, one, false, _so.at(0, 41))) = 'stale_attempt');
  -- A failed reading of a live source leaves the live text alone.
  perform _so.live(i);
  perform screening_v2.whatsapp_source_read_again(i, _so.ta(1), 'admin', _so.at(0, 50));
  perform screening_v2.whatsapp_source_read_failed(i, 5, 'login_needed', null, _so.at(0, 51));
  v := _so.show(i, _so.at(0, 52));
  perform _so.ok(s, 'live_survives_failure', v ->> 'status' = 'live' and v -> 'read' ->> 'code' = 'login_needed'
                 and _so.christy_reads(_so.k('T')) = 'One', v::text);
  -- Archiving cancels a reading.
  perform screening_v2.whatsapp_source_read_again(i, _so.ta(1), 'admin', _so.at(0, 53));
  perform screening_v2.whatsapp_source_archive(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 54));
  perform _so.ok(s, 'archive_cancels', _so.st(screening_v2.whatsapp_source_read_done(i, 6, 'link', null, one, false, _so.at(0, 55))) = 'stale_attempt'
                 and _so.st(screening_v2.whatsapp_source_read_again(i, _so.ta(1), 'admin', _so.at(0, 55))) = 'invalid_state');
  -- A new copy of a file may be another type; a link never turns into a file.
  i := _so.add('Policy', 'both', null, _so.at(0), 'pdf');
  perform screening_v2.whatsapp_source_read_start(i, 1, _so.at(0));
  perform _so.ok(s, 'file_not_link', _so.st(screening_v2.whatsapp_source_read_done(i, 1, 'link', null, one, false, _so.at(0))) = 'invalid_request');
  v := screening_v2.whatsapp_source_read_done(i, 1, 'word', 'Policy v2.docx', one, false, _so.at(0));
  perform _so.ok(s, 'file_new_type', _so.st(v) = 'ok' and _so.show(i) ->> 'kind' = 'word' and _so.show(i) ->> 'file_label' = 'Policy v2.docx', v::text);
  perform _so.ok(s, 'unknown_source', _so.st(screening_v2.whatsapp_source_read_start(gen_random_uuid(), 1, _so.at(0))) = 'not_found');
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- What the reader may send, and the backstop (rule 3 of the migration header).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S8_S10_sections'; i uuid; v jsonb; x jsonb; r record; bad jsonb;
begin
  i := _so.add('Page');
  perform screening_v2.whatsapp_source_read_start(i, 1, _so.at(0));
  foreach bad in array array['[]'::jsonb, '{}', 'null', '["x"]', '[{"title": "", "body": "x"}]', '[{"body": "x"}]', '[{"title": "T"}]',
      '[{"title": "T", "body": "  ", "held": []}]', '[{"title": "T", "body": 5}]', '[{"title": "T", "body": "x", "held": [{"text": "y"}]}]',
      '[{"title": "T", "body": "x", "held": [{"text": "y", "reason": "Not a code"}]}]', '[{"title": "T", "body": "x", "hidden": "yes"}]',
      jsonb_build_array(_so.sec('T', repeat('a', 1201))), jsonb_build_array(_so.sec(repeat('t', 121), 'x')),
      (select jsonb_agg(_so.sec('T' || g, 'x')) from generate_series(1, 61) g)] loop
    v := screening_v2.whatsapp_source_read_done(i, 1, 'link', null, bad, false, _so.at(0));
    perform _so.ok(s, 'bad_shape', _so.st(v) = 'invalid_request' and v ->> 'field' = 'sections', left(bad::text, 80) || v::text);
  end loop;
  perform _so.ok(s, 'bad_shape_null', _so.st(screening_v2.whatsapp_source_read_done(i, 1, 'link', null, null, false, _so.at(0))) = 'invalid_request'
                 and _so.status(i) = 'reading');
  v := screening_v2.whatsapp_source_read_done(i, 1, 'link', null, jsonb_build_array(
         _so.sec('Clean', ' We teach working professionals. '),
         _so.sec('Relocation', 'Support is given to every new joiner.', 'up to 50,000 rupees, for band 4 and above only'),
         _so.sec('FAQ', 'You will get a laptop.', null, true),
         _so.sec('Only held', null, 'Sum insured 5,00,000'),
         _so.sec('Locked by the reader', 'Some words.', null, false, 'promise'),
         _so.sec('Mail', 'Write to team@example-hiring.test today.'),
         _so.sec('See https://example-hiring.test/x', 'Plain words.'),
         _so.sec('Desk 98765', '43210 is open all day.'),
         _so.sec('Invisible', 'We are' || U&'\200B' || ' open.'),
         _so.sec('Tags', 'We are open' || U&'\+0E0041\+0E0042' || '.')), false, _so.at(0));
  perform _so.ok(s, 'one_bad_line_never_fails_the_page', v ->> 'outcome' = 'new', v::text);
  perform _so.ok('S10', 'starts_on_and_off', _so.on(i) = 'Clean', _so.on(i));
  x := _so.show(i) -> 'waiting' -> 'sections';
  perform _so.ok(s, 'trimmed', x #>> '{0,body}' = 'We teach working professionals.');
  perform _so.ok('S10', 'held_kept_apart', x #>> '{1,held,0,text}' like 'up to 50,000%' and x #>> '{1,held,0,reason}' = 'money'
                 and x #>> '{1,body}' = 'Support is given to every new joiner.' and not (x #>> '{1,locked}')::boolean);
  perform _so.ok('S10', 'hidden_marked', (x #>> '{2,hidden}')::boolean and x #>> '{2,body}' = 'You will get a laptop.');
  perform _so.ok(s, 'locked_by_reader', x #>> '{4,lock_reason}' = 'promise' and x #> '{4,body}' = 'null'::jsonb
                 and x #>> '{4,held,0,text}' = 'Some words.', x -> 4 #>> '{}');
  perform _so.ok(s, 'backstop_mail', x #>> '{5,lock_reason}' = 'contact' and x #> '{5,body}' = 'null'::jsonb);
  perform _so.ok(s, 'backstop_title', x #>> '{6,lock_reason}' = 'contact' and x #>> '{6,title}' = 'Section 7'
                 and x #>> '{6,held,0,text}' like 'See https%', (x -> 6)::text);
  perform _so.ok(s, 'backstop_split_number', x #>> '{7,lock_reason}' = 'contact', (x -> 7)::text);
  perform _so.ok(s, 'backstop_invisible', x #>> '{8,lock_reason}' = 'hidden_characters' and x #>> '{9,lock_reason}' = 'hidden_characters', x::text);
  -- The rest of a section with a held line, and a hidden one, can be switched on by staff. A locked one never.
  perform _so.ok('S10', 'staff_switch_on', _so.st(_so.use(i, 'Relocation', true)) = 'ok' and _so.st(_so.use(i, 'FAQ', true)) = 'ok'
                 and _so.on(i) = 'Clean,Relocation,FAQ');
  foreach v in array array[_so.use(i, 'Only held', true), _so.use(i, 'Locked by the reader', true), _so.use(i, 'Mail', true)] loop
    perform _so.ok('S11', 'no_use_it_anyway', _so.st(v) = 'locked', v::text);
  end loop;
  perform _so.live(i);
  -- S11: no held text, no address and no label reaches a worker.
  v := screening_v2.whatsapp_source_for_thread(_so.k('T'));
  perform _so.ok('S11', 'held_never_read', _so.titles(v) = 'Clean,Relocation,FAQ' and v::text not like '%50,000%'
                 and v::text not like '%example-hiring%' and v::text not like '%source_label%', v::text);
  perform _so.ok(s, 'page_shape', (select array_agg(k order by k) from jsonb_object_keys(v #> '{pages,0}') k)
                 = array['id', 'one_job', 'source_id', 'text', 'title'], v::text);
  -- The tables refuse it too, whoever writes.
  for r in select * from (values
      ('contact', $q$update screening_v2.whatsapp_source_sections set use_body = 'Call 98765 43210 now.' where title = 'Clean'$q$),
      ('locked_on', $q$update screening_v2.whatsapp_source_sections set use = true where title = 'Mail'$q$),
      ('two_live', $q$insert into screening_v2.whatsapp_source_versions (source_id, state, body_sha256, read_at, live_at)
                      select source_id, 'live', 'x', now(), now() from screening_v2.whatsapp_source_versions$q$)) t(c, q) loop
    begin
      execute r.q;
      perform _so.ok(s, 'table_refuses_' || r.c, false, 'passed');
    exception when check_violation or unique_violation then
      perform _so.ok(s, 'table_refuses_' || r.c, true);
    end;
  end loop;
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S17: what is published is what was on the screen.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S17_make_live'; i uuid; w uuid; w2 uuid; ver1 integer; v jsonb; n integer;
begin
  i := _so.add('Benefits');
  perform _so.read(i, jsonb_build_array(_so.sec('Leave', 'Eighteen days a year.'), _so.sec('Insurance', 'Parents are covered.')));
  -- Two admins open the same page. Asha's screen: version ver1, both sections on.
  w := _so.vid(i, 'waiting'); ver1 := _so.ver(i);
  -- The page is read again meanwhile, with another text.
  perform _so.read(i, jsonb_build_array(_so.sec('Leave', 'Twenty days a year.'), _so.sec('Insurance', 'Parents are covered.')), _so.at(0, 1));
  w2 := _so.vid(i, 'waiting');
  v := screening_v2.whatsapp_source_make_live(i, w, ver1, _so.ta(1), 'admin', _so.at(0, 2));
  perform _so.ok(s, 'read_again_meanwhile', _so.st(v) = 'waiting_changed' and (v ->> 'waiting_version_id')::uuid = w2
                 and _so.vid(i, 'live') is null and _so.christy_reads(_so.k('T')) = '', v::text);
  perform _so.ok(s, 'section_read_again', _so.st(screening_v2.whatsapp_source_section_use(i, gen_random_uuid(), true, w, ver1,
                 _so.ta(1), 'admin', _so.at(0, 2))) = 'waiting_changed');
  -- The other admin switches a section: the same waiting version, another row version.
  ver1 := _so.ver(i);
  perform _so.ok(s, 'other_admin_switches', _so.st(screening_v2.whatsapp_source_section_use(i, _so.sid(i, 'Insurance'), false, w2, ver1,
                 _so.ta(3), 'admin', _so.at(0, 3))) = 'ok');
  v := screening_v2.whatsapp_source_make_live(i, w2, ver1, _so.ta(1), 'admin', _so.at(0, 4));
  perform _so.ok(s, 'switched_meanwhile', _so.st(v) = 'version_conflict' and (v ->> 'version')::integer = ver1 + 1
                 and _so.vid(i, 'live') is null, v::text);
  v := screening_v2.whatsapp_source_section_use(i, _so.sid(i, 'Leave'), false, w2, ver1, _so.ta(1), 'admin', _so.at(0, 4));
  perform _so.ok(s, 'switch_on_old_screen', _so.st(v) = 'version_conflict' and _so.on(i) = 'Leave', v::text);
  perform _so.ok(s, 'no_ids_no_version', _so.st(screening_v2.whatsapp_source_make_live(i, null, ver1 + 1, _so.ta(1), 'admin', _so.at(0))) = 'invalid_request'
                 and _so.st(screening_v2.whatsapp_source_make_live(i, w2, null, _so.ta(1), 'admin', _so.at(0))) = 'invalid_request');
  -- With the screen of now: live, exactly that.
  v := screening_v2.whatsapp_source_make_live(i, w2, ver1 + 1, _so.ta(1), 'admin', _so.at(0, 5));
  perform _so.ok(s, 'ok', _so.st(v) = 'ok' and v -> 'source' ->> 'status' = 'live' and _so.vid(i, 'live') = w2
                 and v -> 'source' -> 'live' ->> 'live_by_name' = 'Asha' and v -> 'source' -> 'waiting' = 'null'::jsonb
                 and _so.christy_reads(_so.k('T')) = 'Leave', v::text);
  -- The second admin presses after the first: nothing happens twice.
  n := (select count(*) from screening_v2.whatsapp_source_events where source_id = i and action = 'make_live');
  v := screening_v2.whatsapp_source_make_live(i, w2, ver1 + 1, _so.ta(3), 'admin', _so.at(0, 6));
  perform _so.ok(s, 'pressed_twice', _so.st(v) = 'already_live'
                 and (select count(*) from screening_v2.whatsapp_source_events where source_id = i and action = 'make_live') = n, v::text);
  perform _so.ok(s, 'one_make_live_at_a_time', exists (select 1 from pg_locks where locktype = 'advisory'
                 and objid::bigint = (hashtext('screening_v2.whatsapp_source_make_live')::bigint & 4294967295)));
  -- A new version waits: the bots keep the old text; make live replaces it and the old text is gone.
  perform _so.read(i, jsonb_build_array(_so.sec('Leave', 'Twenty two days a year.'), _so.sec('Insurance', 'Parents are covered.')), _so.at(1));
  v := screening_v2.whatsapp_source_for_thread(_so.k('T'));
  perform _so.ok(s, 'old_text_until_live', _so.status(i) = 'page_changed' and v #>> '{pages,0,text}' = 'Twenty days a year.'
                 and jsonb_array_length(v -> 'pages') = 1, v::text);
  perform _so.live(i, _so.at(1, 1));
  v := screening_v2.whatsapp_source_for_thread(_so.k('T'));
  perform _so.ok(s, 'new_text_after', v #>> '{pages,0,text}' = 'Twenty two days a year.'
                 and (select count(*) from screening_v2.whatsapp_source_versions) = 1, v::text);
  -- Nothing on: nothing to make live.
  perform _so.read(i, jsonb_build_array(_so.sec('Fresh', 'New words.')), _so.at(2));
  perform _so.use(i, 'Fresh', false);
  perform _so.ok(s, 'nothing_on', _so.st(_so.live(i)) = 'nothing_on' and _so.christy_reads(_so.k('T')) = 'Leave');
  -- A section of another source, or of the live version, is not of this page.
  perform _so.ok(s, 'foreign_section', _so.st(screening_v2.whatsapp_source_section_use(i,
                 (select id from screening_v2.whatsapp_source_sections where version_id = _so.vid(i, 'live') limit 1), true,
                 _so.vid(i, 'waiting'), _so.ver(i), _so.ta(1), 'admin', _so.at(2))) = 'not_found');
  perform _so.ok(s, 'unknown_source', _so.st(screening_v2.whatsapp_source_make_live(gen_random_uuid(), w2, 1, _so.ta(1), 'admin', _so.at(0))) = 'not_found');
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S16: choices carry over by title plus position; in doubt off.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S16_carry_over'; i uuid; w uuid; v jsonb;
begin
  i := _so.add('Page');
  perform _so.read(i, jsonb_build_array(_so.sec('A', 'a1'), _so.sec('B', 'b1'), _so.sec('C', 'c1'), _so.sec('D', 'd1', 'held d'),
                                        _so.sec('E', 'e1', 'held e')));
  perform _so.ok(s, 'first_marks', _so.marks(i) = 'new,new,new,new,new' and _so.on(i) = 'A,B,C');
  perform _so.use(i, 'B', false);
  perform _so.use(i, 'D', true);
  -- The very same text again: the same waiting version, the same choices (the review goes on undisturbed).
  w := _so.vid(i, 'waiting');
  v := _so.read(i, jsonb_build_array(_so.sec('A', 'a1'), _so.sec('B', 'b1'), _so.sec('C', 'c1'), _so.sec('D', 'd1', 'held d'),
                                     _so.sec('E', 'e1', 'held e')), _so.at(0, 1));
  perform _so.ok(s, 'same_text_same_version', v ->> 'outcome' = 'same' and _so.vid(i, 'waiting') = w and _so.on(i) = 'A,C,D', v::text);
  -- A new text replaces the waiting one. A section is put in front: titles used once are found wherever they are.
  v := _so.read(i, jsonb_build_array(_so.sec('New', 'n1'), _so.sec('A', 'a2'), _so.sec(' b ', 'b2'), _so.sec('C', 'c2', 'now held'),
                                     _so.sec('D', 'd1', 'held d'), _so.sec('E', 'e2')), _so.at(0, 2));
  --   New on (nothing held), A on (changed, was on), B off (was off), C off (a held line now), D on (same text,
  --   staff had switched it on), E off (was off).
  perform _so.ok(s, 'replaces_waiting', v ->> 'outcome' = 'changed' and _so.on(i) = 'New,A,D' and _so.vid(i, 'waiting') <> w, _so.on(i));
  perform _so.ok(s, 'marks_against_waiting', _so.marks(i) = 'new,changed,changed,changed,same,changed', _so.marks(i));
  perform _so.live(i);
  -- D was on with a held line; its text changes: off until somebody looks.
  perform _so.read(i, jsonb_build_array(_so.sec('New', 'n1'), _so.sec('A', 'a2'), _so.sec('D', 'd2', 'held d')), _so.at(0, 3));
  perform _so.ok(s, 'held_text_changed', _so.on(i) = 'New,A' and _so.marks(i) = 'same,same,changed', _so.on(i) || ' ' || _so.marks(i));
  -- B, off, was not on that page for one reading and comes back: the live version still knows it.
  perform _so.read(i, jsonb_build_array(_so.sec('New', 'n1'), _so.sec('A', 'a2'), _so.sec('B', 'b3')), _so.at(0, 4));
  perform _so.ok(s, 'off_remembered_from_live', _so.on(i) = 'New,A', _so.on(i));
  -- The same words that were switched off, under a new title, stay off.
  perform _so.read(i, jsonb_build_array(_so.sec('A', 'a2'), _so.sec('Another title', 'b2')), _so.at(0, 5));
  perform _so.ok(s, 'renamed_stays_off', _so.on(i) = 'A' and _so.marks(i) = 'same,new', _so.on(i));
  -- Hidden now, seen before: in doubt, off.
  perform _so.read(i, jsonb_build_array(_so.sec('A', 'a2', null, true), _so.sec('Z', 'z')), _so.at(0, 6));
  perform _so.ok(s, 'hidden_now', _so.on(i) = 'Z', _so.on(i));
  perform _so.wipe();

  -- Two sections with one title.
  i := _so.add('Twins');
  perform _so.read(i, jsonb_build_array(_so.sec('Perk', 'x'), _so.sec('Perk', 'y'), _so.sec('End', 'e')));
  perform _so.use(i, 'Perk', false, 1);
  perform _so.live(i);
  --   swapped: each is found by its text.
  perform _so.read(i, jsonb_build_array(_so.sec('Perk', 'y'), _so.sec('Perk', 'x'), _so.sec('End', 'e2')), _so.at(0, 1));
  perform _so.ok(s, 'twins_swapped', (select string_agg(use::text, ',' order by position) from screening_v2.whatsapp_source_sections
                 where version_id = _so.vid(i, 'waiting')) = 'true,false,true');
  --   the same number and place, one text changed: the place decides.
  perform _so.read(i, jsonb_build_array(_so.sec('Perk', 'x'), _so.sec('Perk', 'y2'), _so.sec('End', 'e')), _so.at(0, 2));
  perform _so.ok(s, 'twins_in_place', (select string_agg(use::text, ',' order by position) from screening_v2.whatsapp_source_sections
                 where version_id = _so.vid(i, 'waiting')) in ('false,true,true', 'false,false,true'));
  --   one more of them, with new words: in doubt, off.
  perform _so.read(i, jsonb_build_array(_so.sec('Perk', 'x'), _so.sec('Perk', 'q'), _so.sec('Perk', 'r'), _so.sec('End', 'e')), _so.at(0, 3));
  perform _so.ok(s, 'twins_in_doubt', _so.on(i) = 'End', _so.on(i));
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S1: at most 24,000 live characters for one bot and one job.
-- ═════════════════════════════════════════════════════════════════════
-- A source with n sections of 1,000 characters each (title 4 + text 996).
create function _so.big(p_n integer) returns jsonb language sql immutable as $$
  select jsonb_agg(_so.sec('T' || lpad(g::text, 3, '0'), repeat('a', 996)) order by g) from generate_series(1, p_n) g;
$$;
do $$
declare s constant text := 'S1_live_limit'; a uuid; b uuid; c uuid; d uuid; v jsonb;
begin
  a := _so.add('All 14', 'both');           perform _so.read(a, _so.big(14));
  b := _so.add('Christy A 10', 'christy', _so.k('A')); perform _so.read(b, _so.big(10));
  c := _so.add('Christy A 1', 'christy', _so.k('A'));  perform _so.read(c, _so.big(1));
  d := _so.add('Christy B 10', 'christy', _so.k('B')); perform _so.read(d, _so.big(10));
  perform _so.ok(s, 'exactly_24000', _so.st(_so.live(a)) = 'ok' and _so.st(_so.live(b)) = 'ok');
  v := _so.live(c);
  perform _so.ok(s, 'one_job_over', _so.st(v) = 'over_limit' and v ->> 'reason' = 'live_chars' and v ->> 'bot' = 'christy'
                 and (v ->> 'job_mapping_id')::uuid = _so.k('A') and v ->> 'job_title' = 'Sales Associate Pune'
                 and v ->> 'chars' = '25000' and v ->> 'this_source_chars' = '1000' and v ->> 'max_chars' = '24000'
                 and _so.vid(c, 'live') is null, v::text);
  perform _so.ok(s, 'another_job_is_another_pool', _so.st(_so.live(d)) = 'ok');
  -- Its own old version does not count twice; one section more is one too many for job A although the pool
  -- without a job is far from full.
  perform _so.read(a, jsonb_set(_so.big(14), '{0,body}', to_jsonb(repeat('b', 996))), _so.at(0, 1));
  perform _so.ok(s, 'replacing_counts_once', _so.st(_so.live(a)) = 'ok');
  perform _so.read(a, _so.big(15), _so.at(0, 2));
  v := _so.live(a);
  perform _so.ok(s, 'all_jobs_checks_every_job', _so.st(v) = 'over_limit' and v ->> 'job_mapping_id' is not null
                 and v ->> 'chars' = '25000' and v ->> 'this_source_chars' = '15000', v::text);
  -- Staff switch a section off: it fits.
  perform _so.use(a, 'T015', false);
  perform _so.ok(s, 'switch_one_off', _so.st(_so.live(a)) = 'ok');
  v := screening_v2.whatsapp_source_list(false, 'admin', _so.at(0));
  perform _so.ok(s, 'list_shows_the_pools', v -> 'pools' = jsonb_build_array(
                   jsonb_build_object('bot', 'christy', 'job_mapping_id', null, 'chars', 14000),
                   jsonb_build_object('bot', 'christy', 'job_mapping_id', least(_so.k('A'), _so.k('B')), 'chars', 24000),
                   jsonb_build_object('bot', 'christy', 'job_mapping_id', greatest(_so.k('A'), _so.k('B')), 'chars', 24000),
                   jsonb_build_object('bot', 'lexy', 'job_mapping_id', null, 'chars', 14000),
                   jsonb_build_object('bot', 'lexy', 'job_mapping_id', least(_so.k('A'), _so.k('B')), 'chars', 14000),
                   jsonb_build_object('bot', 'lexy', 'job_mapping_id', greatest(_so.k('A'), _so.k('B')), 'chars', 14000)), (v -> 'pools')::text);
  perform _so.ok(s, 'all_of_it_is_read', jsonb_array_length(screening_v2.whatsapp_source_for_thread(_so.k('T')) -> 'pages') = 24
                 and jsonb_array_length(screening_v2.whatsapp_source_for_thread(_so.k('TB')) -> 'pages') = 24
                 and jsonb_array_length(screening_v2.whatsapp_source_for_invite(_so.k('I')) -> 'pages') = 14);
  -- The read has its own stop (a job that was set up again can bring a pool over the limit).
  update screening_v2.whatsapp_source_sections set use = true where title = 'T015';
  perform _so.ok(s, 'read_backstop', jsonb_array_length(screening_v2.whatsapp_source_for_thread(_so.k('T')) -> 'pages') = 24);
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S4, S6: who reads what, and in which order.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S4_order_and_scope'; v jsonb; r record; i uuid;
begin
  -- Made live in this order; each source has one section with the source's own name.
  for r in select * from (values ('all both old', 'both', null, 1), ('all both new', 'both', null, 2), ('all christy', 'christy', null, 3),
             ('all lexy', 'lexy', null, 4), ('A both', 'both', 'A', 5), ('A christy', 'christy', 'A', 6), ('A lexy', 'lexy', 'A', 7),
             ('B christy', 'christy', 'B', 8)) t(l, b, j, n) loop
    i := _so.add(r.l, r.b, case when r.j is not null then _so.k(r.j) end);
    perform _so.read(i, jsonb_build_array(_so.sec(r.l, 'Text one.'), _so.sec('off', 'Text two.')));
    perform _so.use(i, 'off', false);
    perform _so.live(i, _so.at(0, r.n));
  end loop;
  i := _so.add('waiting only', 'both');
  perform _so.read(i, jsonb_build_array(_so.sec('waiting only', 'Not reviewed.')));
  perform _so.ok(s, 'christy_job_a', _so.christy_reads(_so.k('T')) = 'A christy,A both,all christy,all both new,all both old', _so.christy_reads(_so.k('T')));
  perform _so.ok(s, 'christy_job_b', _so.christy_reads(_so.k('TB')) = 'B christy,all christy,all both new,all both old', _so.christy_reads(_so.k('TB')));
  perform _so.ok(s, 'lexy_job_a', _so.lexy_reads(_so.k('I')) = 'A lexy,A both,all lexy,all both new,all both old', _so.lexy_reads(_so.k('I')));
  v := screening_v2.whatsapp_source_for_thread(_so.k('T')) -> 'pages';
  perform _so.ok('S6', 'one_job_flag', (v #>> '{0,one_job}')::boolean and (v #>> '{1,one_job}')::boolean and not (v #>> '{2,one_job}')::boolean, v::text);
  -- Try it: live, or with drafts the waiting version of each source; the label for "Answer from"; no switch.
  perform _so.switches(false, false);
  v := screening_v2.whatsapp_source_try('christy', _so.k('A'), false, 'admin');
  perform _so.ok('S25', 'try_live', _so.titles(v) = 'A christy,A both,all christy,all both new,all both old'
                 and v #>> '{pages,0,source_label}' = 'A christy' and not (v -> 'switches' ->> 'in_use')::boolean, v::text);
  v := screening_v2.whatsapp_source_try('lexy', null, true, 'admin');
  perform _so.ok('S25', 'try_drafts', _so.titles(v) = 'all lexy,all both new,all both old,waiting only', _so.titles(v));
  perform _so.ok('S25', 'try_bad_bot', _so.st(screening_v2.whatsapp_source_try('dex', null, false, 'admin')) = 'invalid_request');
  perform _so.switches(true, true);
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S14, S22: the daily check.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S14_daily_check'; i uuid; j uuid; k uuid; f uuid; w uuid; v jsonb; n integer;
        p1 constant jsonb := jsonb_build_array(_so.sec('About', 'Since 2014.'), _so.sec('Webinar', '3 November'), _so.sec('Team', 'A small team.'));
begin
  i := _so.add('L1'); j := _so.add('L2'); k := _so.add('L3'); f := _so.add('F1', 'both', null, _so.at(0), 'pdf');
  perform _so.read(i, p1); perform _so.use(i, 'Webinar', false);
  perform _so.read(j, p1); perform _so.read(k, p1); perform _so.read(f, p1);
  perform _so.ok(s, 'only_live_links', screening_v2.whatsapp_source_check_claim(_so.ist(1, 2), 2) -> 'items' = '[]'::jsonb);
  perform _so.live(i); perform _so.live(j); perform _so.live(k); perform _so.live(f);
  perform _so.ok(s, 'next_night', (_so.src(i)).next_check_at = _so.ist(1, 1) and (_so.src(f)).next_check_at is null);
  perform _so.ok(s, 'next_check_edges', screening_v2.whatsapp_source_next_check(_so.ist(3, 0, 59)) = _so.ist(3, 1)
                 and screening_v2.whatsapp_source_next_check(_so.ist(3, 1)) = _so.ist(4, 1)
                 and screening_v2.whatsapp_source_next_check(_so.ist(3, 23, 59)) = _so.ist(4, 1));
  perform _so.ok(s, 'hours', screening_v2.whatsapp_source_check_claim(_so.ist(1, 0, 59), 2) ->> 'reason' = 'outside_hours'
                 and screening_v2.whatsapp_source_check_claim(_so.ist(1, 6), 2) ->> 'reason' = 'outside_hours');
  perform _so.switches(false, true);
  perform _so.ok(s, 'only_while_on', screening_v2.whatsapp_source_check_claim(_so.ist(1, 2), 2) ->> 'reason' = 'switched_off');
  perform _so.switches(true, true);
  -- Two a call, however many are asked for; each once a night; never a file.
  v := screening_v2.whatsapp_source_check_claim(_so.ist(1, 1), 50);
  perform _so.ok(s, 'two_a_call', jsonb_array_length(v -> 'items') = 2 and v #>> '{items,0,kind}' = 'link'
                 and v #>> '{items,0,url}' like 'https://%' and v #>> '{items,0,attempt}' = '2' and (v #>> '{items,0,all_jobs}')::boolean, v::text);
  perform _so.ok(s, 'a_check_is_not_shown', (select bool_and(_so.show((e ->> 'id')::uuid, _so.ist(1, 1, 5)) -> 'read' ->> 'state' = 'idle')
                 from jsonb_array_elements(v -> 'items') e));
  perform _so.ok(s, 'the_third', jsonb_array_length(screening_v2.whatsapp_source_check_claim(_so.ist(1, 1, 10), 2) -> 'items') = 1
                 and jsonb_array_length(screening_v2.whatsapp_source_check_claim(_so.ist(1, 5), 2) -> 'items') = 0);
  update screening_v2.whatsapp_sources set archived_at = _so.at(1) where id in (j, k, f);
  update screening_v2.whatsapp_sources set read_state = 'idle' where id = i;
  delete from screening_v2.whatsapp_source_events;

  -- Unchanged text: nothing, not even an event.
  v := _so.check(i, 2, p1);
  perform _so.ok(s, 'unchanged', v ->> 'outcome' = 'same' and _so.status(i) = 'live' and (_so.src(i)).last_read_at = _so.ist(2, 1, 31)
                 and not exists (select 1 from screening_v2.whatsapp_source_events), v::text);
  -- Only the section staff had switched off changed: no news.
  v := _so.check(i, 3, jsonb_set(p1, '{1,body}', '"10 November"'));
  perform _so.ok(s, 'switched_off_is_no_news', v ->> 'outcome' = 'same' and _so.status(i) = 'live', v::text);
  -- A section that is on changed: staff are told, the bots keep the old text.
  v := _so.check(i, 4, jsonb_set(jsonb_set(p1, '{0,body}', '"Since 2015."'), '{1,body}', '"17 November"'));
  perform _so.ok(s, 'changed', v ->> 'outcome' = 'changed' and _so.status(i) = 'page_changed' and _so.marks(i) = 'changed,changed,same'
                 and _so.on(i) = 'About,Team', v::text || _so.marks(i));
  perform _so.ok('S22', 'bots_keep_old_text', screening_v2.whatsapp_source_for_thread(_so.k('T')) #>> '{pages,0,text}' = 'Since 2014.');
  v := screening_v2.whatsapp_source_overview('admin', _so.ist(4, 10));
  perform _so.ok('S20', 'count', v ->> 'waiting' = '1' and v ->> 'page_changed' = '1' and v ->> 'needs_review' = '0', v::text);
  perform _so.ok('S19', 'change_recorded', (select count(*) from screening_v2.whatsapp_source_events where source_id = i
                 and action = 'page_changed' and actor_id is null and sections_on = 2) = 1);
  -- The next night the same page: the same waiting version, so a review is not disturbed.
  w := _so.vid(i, 'waiting');
  v := _so.check(i, 5, jsonb_set(jsonb_set(p1, '{0,body}', '"Since 2015."'), '{1,body}', '"17 November"'));
  perform _so.ok(s, 'still_waiting', v ->> 'outcome' = 'same' and _so.vid(i, 'waiting') = w, v::text);
  -- "Keep the old text until the next change": quiet about this change, also when the webinar moves on.
  n := _so.ver(i);
  perform _so.ok('S22', 'keep_old_stale', _so.st(screening_v2.whatsapp_source_keep_old(i, w, n - 1, _so.ta(1), 'admin', _so.at(5))) = 'version_conflict'
                 and _so.st(screening_v2.whatsapp_source_keep_old(i, gen_random_uuid(), n, _so.ta(1), 'admin', _so.at(5))) = 'waiting_changed');
  v := screening_v2.whatsapp_source_keep_old(i, w, n, _so.ta(1), 'admin', _so.at(5));
  perform _so.ok('S22', 'keep_old', _so.st(v) = 'ok' and v -> 'source' ->> 'status' = 'live', v::text);
  v := _so.check(i, 6, jsonb_set(jsonb_set(p1, '{0,body}', '"Since 2015."'), '{1,body}', '"24 November"'));
  perform _so.ok('S22', 'kept_stays_quiet', v ->> 'outcome' = 'kept' and _so.status(i) = 'live', v::text);
  v := _so.check(i, 7, jsonb_set(p1, '{0,body}', '"Since 2016."'));
  perform _so.ok('S22', 'next_change_is_told', v ->> 'outcome' = 'changed' and _so.status(i) = 'page_changed', v::text);
  -- The page is back to the live text: the waiting version goes, and make live from the old screen is refused.
  w := _so.vid(i, 'waiting'); n := _so.ver(i);
  v := _so.check(i, 8, p1);
  perform _so.ok(s, 'page_is_back', v ->> 'outcome' = 'same' and _so.status(i) = 'live' and _so.vid(i, 'waiting') is null, v::text);
  v := screening_v2.whatsapp_source_make_live(i, w, n, _so.ta(1), 'admin', _so.at(8));
  perform _so.ok('S17', 'waiting_gone', _so.st(v) = 'waiting_changed' and v -> 'waiting_version_id' = 'null'::jsonb, v::text);
  -- A section went away, a section appeared: both are news.
  v := _so.check(i, 9, p1 - 2);
  perform _so.ok(s, 'section_gone', v ->> 'outcome' = 'changed' and _so.on(i) = 'About', v::text);
  v := _so.check(i, 10, p1 || _so.sec('Awards', 'Best place.'));
  perform _so.ok(s, 'section_new', v ->> 'outcome' = 'changed' and _so.marks(i) = 'same,same,same,new' and _so.on(i) = 'About,Team,Awards', v::text);
  -- A failed check: the live text stays, "since" keeps its first day, one event only.
  delete from screening_v2.whatsapp_source_events;
  for d in 11..12 loop
    v := screening_v2.whatsapp_source_check_claim(_so.ist(d, 1), 2);
    v := screening_v2.whatsapp_source_read_failed(i, (v #>> '{items,0,attempt}')::integer, 'site_error', null, _so.ist(d, 1, 1));
  end loop;
  v := _so.show(i);
  perform _so.ok(s, 'failed_check', (v ->> 'check_failed_since')::timestamptz = _so.ist(11, 1, 1) and v ->> 'status' = 'page_changed'
                 and v -> 'read' ->> 'state' = 'idle' and _so.christy_reads(_so.k('T')) = 'About,Team'
                 and (select count(*) from screening_v2.whatsapp_source_events where action = 'check_failed' and read_code = 'site_error') = 1, v::text);
  -- A lost check is one too, and does not stop the next night's.
  perform _so.check(i, 13, p1);
  perform _so.ok(s, 'good_check_clears', (_so.src(i)).check_failed_since is null);
  perform screening_v2.whatsapp_source_check_claim(_so.ist(14, 1), 2);
  perform _so.ok(s, 'lost_check', jsonb_array_length(screening_v2.whatsapp_source_check_claim(_so.ist(15, 1), 2) -> 'items') = 1
                 and (_so.src(i)).check_failed_since = _so.ist(14, 1));
  -- Staff ask for a reading while the check runs: the check's answer is refused.
  n := (_so.src(i)).read_attempt;
  perform _so.ok(s, 'staff_first', _so.st(screening_v2.whatsapp_source_read_again(i, _so.ta(1), 'admin', _so.ist(15, 1, 1))) = 'ok'
                 and _so.st(screening_v2.whatsapp_source_read_done(i, n, 'link', null, p1, false, _so.ist(15, 1, 2))) = 'stale_attempt'
                 and screening_v2.whatsapp_source_check_claim(_so.ist(16, 1), 0) -> 'items' = '[]'::jsonb);
  -- And while staff's reading waits, no check takes it.
  update screening_v2.whatsapp_sources set next_check_at = _so.ist(15, 1) where id = i;
  perform _so.ok(s, 'not_while_staff_read', screening_v2.whatsapp_source_check_claim(_so.ist(15, 1, 10), 2) -> 'items' = '[]'::jsonb);
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S24: a section of a live source can be switched off (through a waiting copy).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S24_edit_live'; i uuid; v jsonb; w uuid;
        p constant jsonb := jsonb_build_array(_so.sec('Leaders', 'Our chief is Meera Example.'), _so.sec('Work', 'We teach.'));
begin
  i := _so.add('About');
  perform _so.ok(s, 'needs_live', screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0)) ->> 'reason' = 'not_live');
  perform _so.read(i, p); perform _so.live(i);
  perform _so.ok(s, 'unchanged_page_gives_nothing_to_edit', _so.read(i, p, _so.at(0, 1)) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null);
  v := screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 2));
  perform _so.ok(s, 'copy', _so.st(v) = 'ok' and v -> 'source' ->> 'status' = 'live' and (v #>> '{source,waiting,same_text_as_live}')::boolean
                 and _so.on(i) = 'Leaders,Work' and _so.marks(i) = 'same,same', v::text);
  perform _so.ok(s, 'no_page_changed_count', screening_v2.whatsapp_source_overview('admin', _so.at(0, 3)) ->> 'waiting' = '0');
  perform _so.ok(s, 'one_copy', screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 2)) ->> 'reason' = 'waiting');
  perform _so.use(i, 'Leaders', false);
  perform _so.ok(s, 'bots_keep_live', _so.christy_reads(_so.k('T')) = 'Leaders,Work');
  -- The night's check finds the page unchanged, or only a changed quiet section: the copy stays.
  w := _so.vid(i, 'waiting');
  perform _so.check(i, 1, p);
  perform _so.ok(s, 'check_leaves_the_copy', _so.vid(i, 'waiting') = w and _so.on(i) = 'Work');
  perform _so.ok(s, 'live_without_it', _so.st(_so.live(i)) = 'ok' and _so.christy_reads(_so.k('T')) = 'Work');
  -- Throwing the copy away changes nothing.
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(1));
  perform _so.use(i, 'Leaders', true);
  v := screening_v2.whatsapp_source_keep_old(i, _so.vid(i, 'waiting'), _so.ver(i), _so.ta(1), 'admin', _so.at(1));
  perform _so.ok(s, 'copy_dropped', _so.st(v) = 'ok' and _so.christy_reads(_so.k('T')) = 'Work' and (_so.src(i)).kept_sha256 is null, v::text);
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S33: a live link nobody could read for three days counts, and says why.
-- S36: a section switched on in the edit copy counts as on for the night's check.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s text := 'S33_cannot_check'; i uuid; v jsonb; q jsonb; n integer; w uuid;
        p constant jsonb := jsonb_build_array(_so.sec('About', 'Since 2014.'), _so.sec('Team', 'A small team.'));
begin
  i := _so.add('L9'); perform _so.read(i, p); perform _so.live(i);
  v := screening_v2.whatsapp_source_check_claim(_so.ist(1, 1), 2);
  perform screening_v2.whatsapp_source_read_failed(i, (v #>> '{items,0,attempt}')::integer, 'redirect_host', 'www.elsewhere.example', _so.ist(1, 1, 1));
  v := _so.show(i, _so.ist(1, 9));
  perform _so.ok(s, 'says_why', v ->> 'check_failed_code' = 'redirect_host' and v ->> 'check_failed_host' = 'www.elsewhere.example'
                 and v #>> '{read,state}' = 'idle' and v #> '{read,code}' = 'null'::jsonb and v ->> 'status' = 'live', v::text);
  perform _so.ok(s, 'not_yet', screening_v2.whatsapp_source_overview('admin', _so.ist(4, 1, 1)) ->> 'waiting' = '0');
  v := screening_v2.whatsapp_source_overview('admin', _so.ist(4, 1, 2));
  perform _so.ok(s, 'after_three_days', v ->> 'waiting' = '1' and v ->> 'cannot_check' = '1' and v ->> 'page_changed' = '0' and v ->> 'needs_review' = '0', v::text);
  perform _so.ok(s, 'the_bots_keep_it', _so.christy_reads(_so.k('T')) = 'About,Team');
  perform _so.ok(s, 'needs_a_time', _so.st(screening_v2.whatsapp_source_overview('admin', null)) = 'invalid_request'
                 and _so.st(screening_v2.whatsapp_source_overview('interviewer', _so.at(4))) = 'forbidden');
  -- While the next check runs the reason stays; the next answer replaces it.
  v := screening_v2.whatsapp_source_check_claim(_so.ist(2, 1), 2);
  perform _so.ok(s, 'kept_while_checking', _so.show(i, _so.ist(2, 1, 1)) ->> 'check_failed_code' = 'redirect_host');
  perform screening_v2.whatsapp_source_read_failed(i, (v #>> '{items,0,attempt}')::integer, 'site_error', null, _so.ist(2, 1, 1));
  v := _so.show(i, _so.ist(2, 9));
  perform _so.ok(s, 'newest_reason', v ->> 'check_failed_code' = 'site_error' and v -> 'check_failed_host' = 'null'::jsonb
                 and (v ->> 'check_failed_since')::timestamptz = _so.ist(1, 1, 1), v::text);
  -- A check that was lost has a reason of its own.
  perform screening_v2.whatsapp_source_check_claim(_so.ist(3, 1), 2);
  v := screening_v2.whatsapp_source_check_claim(_so.ist(4, 1), 2);
  perform _so.ok(s, 'lost', _so.show(i, _so.ist(4, 1, 1)) ->> 'check_failed_code' = 'interrupted');
  -- The page changed after all that: one source, counted once, and the warning is gone.
  perform screening_v2.whatsapp_source_read_done(i, (v #>> '{items,0,attempt}')::integer, 'link', null,
    jsonb_set(p, '{0,body}', '"Since 2015."'), false, _so.ist(4, 1, 2));
  v := _so.show(i, _so.ist(4, 9));
  perform _so.ok(s, 'read_clears', v -> 'check_failed_since' = 'null'::jsonb and v -> 'check_failed_code' = 'null'::jsonb and v ->> 'status' = 'page_changed', v::text);
  update screening_v2.whatsapp_sources set check_failed_since = _so.ist(5, 1) where id = i;
  v := screening_v2.whatsapp_source_overview('admin', _so.ist(9, 1));
  perform _so.ok(s, 'counted_once', v ->> 'waiting' = '1' and v ->> 'page_changed' = '1' and v ->> 'cannot_check' = '0', v::text);
  -- Archived, or its job gone: nobody can act on it.
  perform screening_v2.whatsapp_source_archive(i, _so.ver(i), _so.ta(1), 'admin', _so.at(9));
  perform _so.ok(s, 'archived_is_out', screening_v2.whatsapp_source_overview('admin', _so.ist(12, 1)) ->> 'waiting' = '0');
  perform _so.wipe();

  s := 'S36_edit_copy';
  i := _so.add('L10'); perform _so.read(i, p); perform _so.use(i, 'Team', false); perform _so.live(i);
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 5));
  perform _so.use(i, 'Team', true);
  w := _so.vid(i, 'waiting'); n := _so.ver(i);
  -- Unchanged page: the copy stays as it is.
  perform _so.ok(s, 'unchanged', _so.check(i, 1, p) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') = w and _so.on(i) = 'About,Team');
  v := _so.check(i, 2, jsonb_set(p, '{1,body}', '"A team of 300."'));
  perform _so.ok(s, 'changed_text_of_a_section_on_in_the_copy', v ->> 'outcome' = 'changed' and _so.vid(i, 'waiting') <> w
                 and _so.on(i) = 'About,Team' and _so.status(i) = 'page_changed', v::text);
  perform _so.ok(s, 'the_old_copy_cannot_go_live', _so.st(screening_v2.whatsapp_source_make_live(i, w, n, _so.ta(1), 'admin', _so.at(2))) = 'waiting_changed');
  v := _so.live(i);
  perform _so.ok(s, 'the_new_text_goes_live', _so.st(v) = 'ok'
                 and exists (select 1 from screening_v2.whatsapp_source_versions o join screening_v2.whatsapp_source_sections x on x.version_id = o.id
                              where o.source_id = i and o.state = 'live' and x.use and x.use_body = 'A team of 300.'));
  -- A section that is off in the copy too stays quiet.
  perform _so.wipe();
  i := _so.add('L11'); perform _so.read(i, p); perform _so.use(i, 'Team', false); perform _so.live(i);
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 5));
  w := _so.vid(i, 'waiting');
  perform _so.ok(s, 'off_in_both_is_quiet', _so.check(i, 1, jsonb_set(p, '{1,body}', '"A team of 300."')) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') = w);
  perform _so.wipe();
  -- S52 (b): "Keep the old text" holds when staff then open "Change sections" and switch something else off.
  s := 'S52_choices';
  i := _so.add('L12'); perform _so.read(i, p); perform _so.live(i);
  q := jsonb_set(p, '{0,body}', '"We teach other things."');
  v := _so.check(i, 1, q);
  perform _so.ok(s, 'the_page_changed', v ->> 'outcome' = 'changed', v::text);
  v := screening_v2.whatsapp_source_keep_old(i, _so.vid(i, 'waiting'), _so.ver(i), _so.ta(1), 'admin', _so.at(1, 5));
  perform _so.ok(s, 'kept', _so.st(v) = 'ok' and _so.check(i, 2, q) ->> 'outcome' = 'kept', v::text);
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(2, 5));
  perform _so.use(i, 'Team', false); w := _so.vid(i, 'waiting');
  v := _so.check(i, 3, q);
  perform _so.ok(s, 'still_kept_beside_an_open_copy', v ->> 'outcome' = 'kept' and _so.vid(i, 'waiting') = w and _so.on(i) = 'About', v::text || _so.on(i));
  -- And a next change of the page is news again.
  v := _so.check(i, 4, jsonb_set(p, '{0,body}', '"We teach a third thing."'));
  perform _so.ok(s, 'the_next_change_counts', v ->> 'outcome' = 'changed', v::text);
  perform _so.wipe();
  -- S52 (a): a section staff switched on is not dropped when the page changes it a second night, or changes another one.
  i := _so.add('L13'); perform _so.read(i, p); perform _so.use(i, 'Team', false); perform _so.live(i);
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 5));
  perform _so.use(i, 'Team', true);
  q := jsonb_set(p, '{1,body}', '"A team of 300."');
  perform _so.ok(s, 'first_night', _so.check(i, 1, q) ->> 'outcome' = 'changed' and _so.on(i) = 'About,Team');
  w := _so.vid(i, 'waiting');
  perform _so.ok(s, 'the_same_page_again_is_quiet', _so.check(i, 2, q) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') = w and _so.on(i) = 'About,Team');
  v := _so.check(i, 3, jsonb_set(p, '{1,body}', '"A team of 400."'));
  perform _so.ok(s, 'second_change', v ->> 'outcome' = 'changed' and _so.on(i) = 'About,Team' and _so.status(i) = 'page_changed', v::text || _so.on(i));
  perform _so.ok(s, 'with_the_newest_text', exists (select 1 from screening_v2.whatsapp_source_sections x where x.version_id = _so.vid(i, 'waiting') and x.use_body = 'A team of 400.'));
  -- The page is back to the live text: nothing waits any more, and the old text stays as it was.
  v := _so.check(i, 4, p);
  perform _so.ok(s, 'back_to_the_live_text', v ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null and _so.christy_reads(_so.k('T')) = 'About', v::text);
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S39: what the judge said of a section.
-- ═════════════════════════════════════════════════════════════════════
-- A section with the judge's codes ('{}' = none, null = not judged).
create function _so.jsec(p_title text, p_judged text[], p_body text default null) returns jsonb language sql immutable as $$
  select _so.sec(p_title, coalesce(p_body, 'About ' || p_title || '.')) || jsonb_build_object('judged', to_jsonb(p_judged));
$$;
-- A section of the waiting version as the screen gets it.
create function _so.part(p_id uuid, p_title text) returns jsonb language sql set search_path = pg_catalog as $$
  select e from jsonb_array_elements(_so.show(p_id) #> '{waiting,sections}') e where e ->> 'title' = p_title;
$$;
do $$
declare s text := 'S39_all_jobs'; i uuid; v jsonb; n integer; t text; q jsonb; p2 jsonb; p3 jsonb; w uuid;
        p constant jsonb := jsonb_build_array(
          _so.jsec('Books', '{}'), _so.jsec('Desk', '{place}'), _so.jsec('Phones', '{hours}'), _so.jsec('Rest', '{weekly_off}'),
          _so.jsec('Exit', '{notice}'), _so.jsec('Academy', '{training}'), _so.jsec('Rounds', '{interview}'), _so.jsec('Unknown', null),
          _so.jsec('Cost', '{money}'), _so.jsec('Sure', '{promise}'), _so.jsec('Say', '{to_the_bot}'));
begin
  i := _so.add('J1'); perform _so.read(i, p);
  perform _so.ok(s, 'only_the_clean_one_starts_on', _so.on(i) = 'Books', _so.on(i));
  foreach t in array array['Desk', 'Phones', 'Rest', 'Exit', 'Academy'] loop
    v := _so.part(i, t);
    perform _so.ok(s, 'never_for_all_jobs', (v ->> 'locked')::boolean and v ->> 'lock_reason' = 'jobs_differ' and v ->> 'body' is not null, v::text);
    v := _so.use(i, t, true);
    perform _so.ok(s, 'refused', v = '{"status": "locked", "lock_reason": "jobs_differ"}'::jsonb, v::text);
  end loop;
  perform _so.ok(s, 'as_the_word_checks', _so.use(i, 'Cost', true) ->> 'lock_reason' = 'money' and _so.use(i, 'Sure', true) ->> 'lock_reason' = 'promise'
                 and _so.use(i, 'Say', true) ->> 'lock_reason' = 'to_the_bot');
  perform _so.ok(s, 'an_interview_may_be_switched_on', _so.st(_so.use(i, 'Rounds', true)) = 'ok' and _so.on(i) = 'Books,Rounds');
  perform _so.ok('S46_all_jobs', 'not_judged_cannot_be_on', _so.use(i, 'Unknown', true) = '{"status": "locked", "lock_reason": "not_judged"}'::jsonb and _so.on(i) = 'Books,Rounds');
  perform _so.ok(s, 'the_state_is_shown', _so.part(i, 'Unknown') -> 'judged' = 'null'::jsonb and _so.part(i, 'Unknown') ->> 'lock_reason' = 'not_judged'
                 and _so.part(i, 'Unknown') ->> 'body' = 'About Unknown.'
                 and _so.part(i, 'Rounds') -> 'judged' = '["interview"]'::jsonb and _so.part(i, 'Books') -> 'judged' = '[]'::jsonb);
  perform _so.ok(s, 'counted', _so.show(i) #>> '{waiting,counts,locked}' = '9' and _so.show(i) #>> '{waiting,counts,on}' = '2');
  -- Even a section that got on by some other way does not go live, and is not read.
  update screening_v2.whatsapp_source_sections set use = true where id = _so.sid(i, 'Unknown');
  v := _so.live(i);
  perform _so.ok('S46_all_jobs', 'the_last_door', v = '{"status": "locked", "lock_reason": "not_judged"}'::jsonb and _so.vid(i, 'live') is null, v::text);
  perform _so.ok('S46_all_jobs', 'try_it_does_not_read_it', _so.titles(screening_v2.whatsapp_source_try('christy', null, true, 'admin')) = 'Books,Rounds');
  update screening_v2.whatsapp_source_sections set use = false where id = _so.sid(i, 'Unknown');
  v := _so.live(i);
  perform _so.ok(s, 'live', _so.st(v) = 'ok' and _so.christy_reads(_so.k('T')) = 'Books,Rounds');
  -- Checked again while it is live: the section gets its answer, and nothing goes on by itself.
  v := _so.read(i, jsonb_set(p, '{7,judged}', '[]'));
  perform _so.ok('S46_all_jobs', 'checked_again', v ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null and _so.christy_reads(_so.k('T')) = 'Books,Rounds', v::text);
  -- A copy for editing keeps the judgements.
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 5));
  perform _so.ok(s, 'the_copy_too', _so.part(i, 'Desk') ->> 'lock_reason' = 'jobs_differ' and _so.on(i) = 'Books,Rounds');
  perform _so.ok('S46_all_jobs', 'free_after_the_check', _so.st(_so.use(i, 'Unknown', true)) = 'ok' and _so.on(i) = 'Books,Rounds,Unknown');
  perform _so.wipe();

  s := 'S39_one_job';
  i := _so.add('J2', 'both', _so.k('A')); perform _so.read(i, p);
  perform _so.ok(s, 'the_five_are_only_marked', _so.on(i) = 'Books,Desk,Phones,Rest,Exit,Academy' and not (_so.part(i, 'Desk') ->> 'locked')::boolean
                 and _so.part(i, 'Desk') -> 'judged' = '["place"]'::jsonb, _so.on(i));
  perform _so.ok(s, 'money_is_held_here_too', _so.use(i, 'Cost', true) ->> 'lock_reason' = 'money');
  perform _so.ok(s, 'not_judged_may_be_switched_on', not (_so.part(i, 'Unknown') ->> 'locked')::boolean and _so.st(_so.use(i, 'Unknown', true)) = 'ok');
  v := _so.live(i);
  perform _so.ok(s, 'and_goes_live', _so.st(v) = 'ok' and _so.christy_reads(_so.k('T')) = 'Books,Desk,Phones,Rest,Exit,Academy,Unknown', v::text);
  perform _so.wipe();
  -- Moved from all jobs to one job: it stays off, and staff may switch it on.
  i := _so.add('J3'); perform _so.read(i, p);
  perform screening_v2.whatsapp_source_set_job(i, _so.k('A'), _so.ver(i), _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'free_after_the_move', _so.on(i) = 'Books' and _so.st(_so.use(i, 'Desk', true)) = 'ok' and _so.on(i) = 'Books,Desk');
  perform _so.wipe();

  s := 'S39_known_text';
  i := _so.add('J4', 'both', _so.k('A')); perform _so.read(i, p);
  v := screening_v2.whatsapp_source_judged(i, jsonb_build_array(_so.sec('Desk', 'About Desk.'), _so.sec('Desk', 'Another text.'),
         _so.sec('Unknown', ' About Unknown. '), _so.sec('Books', 'About Books.'), _so.sec('Nothing', null, 'Pay')));
  perform _so.ok(s, 'by_title_and_text', v = jsonb_build_object('status', 'ok', 'sections', jsonb_build_array(
         '{"known": true, "judged": ["place", "judge_2"]}'::jsonb, '{"known": false, "judged": null}'::jsonb, '{"known": true, "judged": null}'::jsonb,
         '{"known": true, "judged": ["judge_2"]}'::jsonb, '{"known": false, "judged": null}'::jsonb)), v::text);
  perform _so.ok(s, 'of_this_source_only', screening_v2.whatsapp_source_judged(_so.uid(1, 1), jsonb_build_array(_so.sec('Books', 'About Books.')))
                 = '{"status": "ok", "sections": [{"known": false, "judged": null}]}'::jsonb);
  perform _so.ok(s, 'junk', _so.st(screening_v2.whatsapp_source_judged(i, '{}'::jsonb)) = 'invalid_request' and _so.st(screening_v2.whatsapp_source_judged(null, '[]'::jsonb)) = 'invalid_request');
  -- Read again, the same page: a section nobody had judged gets its answer, and what that forbids goes off.
  perform _so.use(i, 'Unknown', true); n := _so.ver(i);
  v := _so.read(i, jsonb_set(p, '{7,judged}', '["money"]'));
  perform _so.ok(s, 'judged_late', v ->> 'outcome' = 'same' and _so.on(i) = 'Books,Desk,Phones,Rest,Exit,Academy' and _so.part(i, 'Unknown') ->> 'lock_reason' = 'money' and _so.ver(i) > n, v::text);
  -- A judgement is never taken back by a reading without one.
  perform _so.read(i, jsonb_set(p, '{1,judged}', 'null'));
  perform _so.ok(s, 'never_freed', _so.part(i, 'Desk') -> 'judged' = '["place"]'::jsonb);
  foreach q in array array['["fine"]'::jsonb, '"place"'::jsonb, '[1]'::jsonb, '{"place": true}'::jsonb] loop
    i := _so.add('J4' || md5(q::text));
    perform _so.ok(s, 'unknown_codes_refused', _so.read(i, jsonb_set(p, '{0,judged}', q)) ->> 'field' = 'sections', q::text);
  end loop;
  -- A judge that answers for a section the word checks held changes nothing.
  perform _so.wipe();
  i := _so.add('J5'); perform _so.read(i, jsonb_build_array(_so.sec('Pay', 'Some text.', null, false, 'money'), _so.sec('Rest', 'Fine text.', 'Pay is 10.'), _so.sec('Books', 'A book club.')));
  perform _so.ok(s, 'held_stays_held', _so.on(i) = 'Books' and _so.part(i, 'Pay') ->> 'lock_reason' = 'money' and _so.part(i, 'Pay') -> 'judged' = 'null'::jsonb
                 and _so.st(_so.use(i, 'Pay', true)) = 'locked');
  perform _so.wipe();

  s := 'S39_at_night';
  i := _so.add('J6'); perform _so.read(i, p); perform _so.use(i, 'Rounds', true); perform _so.live(i);
  v := _so.check(i, 1, jsonb_set(p, '{0}', _so.jsec('Books', null, 'A new text.')));
  perform _so.ok(s, 'new_text_not_judged_is_off', v ->> 'outcome' = 'changed' and _so.on(i) = 'Rounds' and _so.part(i, 'Books') ->> 'lock_reason' = 'not_judged', _so.on(i));
  perform _so.ok(s, 'the_bots_keep_the_old', _so.christy_reads(_so.k('T')) = 'Books,Rounds' and _so.status(i) = 'page_changed');
  v := _so.check(i, 2, jsonb_set(p, '{0}', _so.jsec('Books', '{hours}', 'A newer text.')));
  perform _so.ok(s, 'new_text_that_is_forbidden_is_off', _so.on(i) = 'Rounds' and _so.part(i, 'Books') ->> 'lock_reason' = 'jobs_differ', _so.on(i));
  perform _so.wipe();

  -- S62: "Read again" on unchanged text finds what is forbidden in a live section: a waiting text with it off, the
  -- page counts as changed, the live text stays as it is.
  s := 'S62_live_section_forbidden';
  p2 := jsonb_build_array(_so.jsec('A', null), _so.jsec('B', '{}'), _so.jsec('C', null));
  i := _so.add('J8', 'both', _so.k('A')); perform _so.read(i, p2); perform _so.use(i, 'A', true); perform _so.use(i, 'C', true); perform _so.live(i);
  v := _so.read(i, jsonb_set(jsonb_set(p2, '{0,judged}', '["money"]'), '{2,judged}', '["place"]'));
  perform _so.ok(s, 'a_waiting_text_with_it_off', v ->> 'outcome' = 'changed' and _so.on(i) = 'B,C' and _so.marks(i) = 'changed,same,same'
                 and _so.part(i, 'A') ->> 'lock_reason' = 'money' and _so.part(i, 'C') -> 'judged' = '["place"]'::jsonb, v::text || _so.on(i) || _so.marks(i));
  perform _so.ok(s, 'the_page_counts_as_changed', _so.status(i) = 'page_changed' and _so.show(i) #>> '{waiting,same_text_as_live}' = 'false'
                 and screening_v2.whatsapp_source_overview('admin', _so.at(1)) ->> 'page_changed' = '1');
  perform _so.ok(s, 'the_live_text_stays', _so.christy_reads(_so.k('T')) = 'A,B,C' and _so.show(i) #>> '{live,sections,0,use}' = 'true');
  perform _so.ok(s, 'switching_it_on_is_refused', _so.use(i, 'A', true) ->> 'lock_reason' = 'money');
  w := _so.vid(i, 'waiting');
  perform _so.ok(s, 'the_night_leaves_it', _so.check(i, 1, p2) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') = w and _so.status(i) = 'page_changed');
  v := _so.live(i);
  perform _so.ok(s, 'make_live_takes_it_out', _so.st(v) = 'ok' and _so.christy_reads(_so.k('T')) = 'B,C' and _so.status(i) = 'live', v::text);
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(1, 5));
  perform _so.ok(s, 'a_copy_after_that_is_only_a_copy', _so.status(i) = 'live' and _so.show(i) #>> '{waiting,same_text_as_live}' = 'true');
  perform _so.wipe();
  -- Staff keep the old text: allowed, and the next Read again says it again.
  i := _so.add('J9', 'both', _so.k('A')); perform _so.read(i, p2); perform _so.use(i, 'A', true); perform _so.live(i);
  q := jsonb_set(p2, '{0,judged}', '["promise"]');
  perform _so.read(i, q);
  v := screening_v2.whatsapp_source_keep_old(i, _so.vid(i, 'waiting'), _so.ver(i), _so.ta(1), 'admin', _so.at(0, 5));
  perform _so.ok(s, 'keep_the_old_text', _so.st(v) = 'ok' and _so.status(i) = 'live' and _so.check(i, 1, p2) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null);
  perform _so.ok(s, 'told_again', _so.read(i, q) ->> 'outcome' = 'changed' and _so.status(i) = 'page_changed' and _so.on(i) = 'B');
  perform _so.wipe();
  -- A copy staff have open gets the answer, and counts as a changed page too.
  i := _so.add('J10', 'both', _so.k('A')); perform _so.read(i, p2); perform _so.use(i, 'A', true); perform _so.live(i);
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 5)); w := _so.vid(i, 'waiting');
  v := _so.read(i, q);
  perform _so.ok(s, 'in_an_open_copy', _so.vid(i, 'waiting') = w and _so.on(i) = 'B' and _so.status(i) = 'page_changed' and _so.christy_reads(_so.k('T')) = 'A,B', v::text || _so.on(i));
  perform _so.wipe();
  -- Nothing forbidden: the answer is stored on the live section, nothing else changes.
  i := _so.add('J11', 'both', _so.k('A')); perform _so.read(i, p2); perform _so.use(i, 'A', true); perform _so.live(i);
  v := _so.read(i, jsonb_set(p2, '{0,judged}', '[]'));
  perform _so.ok(s, 'nothing_forbidden', v ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null and _so.status(i) = 'live'
                 and _so.show(i) #> '{live,sections,0,judged}' = '[]'::jsonb and _so.christy_reads(_so.k('T')) = 'A,B', v::text);
  perform _so.wipe();

  -- S63: the page goes back to the live text while the waiting text holds a decision about it.
  s := 'S63_page_is_back';
  p2 := jsonb_build_array(_so.sec('A', 'alpha'), _so.sec('B', 'beta'), _so.sec('C', 'gamma'));
  q := jsonb_set(p2, '{0,body}', '"alpha new"');
  i := _so.add('J12'); perform _so.read(i, p2); perform _so.use(i, 'B', false); perform _so.live(i);
  perform _so.check(i, 1, q); perform _so.use(i, 'C', false); perform _so.use(i, 'B', true);
  v := _so.check(i, 2, p2);
  perform _so.ok(s, 'a_copy_with_the_choices', v ->> 'outcome' = 'same' and _so.on(i) = 'A,B' and _so.marks(i) = 'same,same,same'
                 and _so.part(i, 'A') ->> 'body' = 'alpha' and _so.show(i) #>> '{waiting,same_text_as_live}' = 'true' and _so.status(i) = 'live', v::text || _so.on(i));
  perform _so.ok(s, 'the_bots_keep_the_old', _so.christy_reads(_so.k('T')) = 'A,C');
  w := _so.vid(i, 'waiting');
  perform _so.ok(s, 'and_it_stays', _so.check(i, 3, p2) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') = w and _so.on(i) = 'A,B');
  perform _so.ok(s, 'make_live', _so.st(_so.live(i)) = 'ok' and _so.christy_reads(_so.k('T')) = 'A,B');
  perform _so.wipe();
  -- A choice about the new text only: nothing to keep.
  i := _so.add('J13'); perform _so.read(i, p2); perform _so.live(i); perform _so.check(i, 1, q); perform _so.use(i, 'A', false);
  perform _so.ok(s, 'no_choice_no_copy', _so.check(i, 2, p2) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null and _so.christy_reads(_so.k('T')) = 'A,B,C');
  perform _so.wipe();
  -- The quiet answers of the night do not delete such a choice either: the new text was switched off, and C.
  i := _so.add('J14'); perform _so.read(i, p2); perform _so.use(i, 'B', false); perform _so.live(i);
  perform _so.check(i, 1, q); perform _so.use(i, 'A', false); perform _so.use(i, 'C', false);
  v := _so.check(i, 2, jsonb_set(p2, '{1,body}', '"beta 9"'));
  perform _so.ok(s, 'not_lost_in_a_quiet_night', v ->> 'outcome' = 'same' and _so.on(i) = 'A' and _so.status(i) = 'live'
                 and _so.part(i, 'A') ->> 'body' = 'alpha' and _so.part(i, 'B') ->> 'body' = 'beta', v::text || _so.on(i));
  perform _so.wipe();
  -- S65: B is off in the live text and moves every day: told once, then quiet; the choice about C stays.
  s := 'S65_a_date_that_moves';
  i := _so.add('J16'); perform _so.read(i, p2); perform _so.use(i, 'B', false); perform _so.live(i);
  perform _so.check(i, 1, q); perform _so.use(i, 'C', false);
  v := _so.check(i, 2, jsonb_set(p2, '{1,body}', '"beta day 2"'));
  w := _so.vid(i, 'waiting'); n := (select count(*) from screening_v2.whatsapp_source_events where source_id = i);
  perform _so.ok(s, 'a_copy_of_the_live_text', v ->> 'outcome' = 'same' and _so.on(i) = 'A' and _so.status(i) = 'live'
                 and _so.show(i) #>> '{waiting,same_text_as_live}' = 'true' and _so.part(i, 'B') ->> 'body' = 'beta', v::text || _so.on(i));
  for d in 3..5 loop
    v := _so.check(i, d, jsonb_set(p2, '{1,body}', to_jsonb('beta day ' || d)));
    perform _so.ok(s, 'then_quiet', v ->> 'outcome' = 'same' and _so.vid(i, 'waiting') = w and _so.on(i) = 'A'
                   and (select count(*) from screening_v2.whatsapp_source_events where source_id = i) = n, v::text);
  end loop;
  perform _so.ok(s, 'make_live', _so.st(_so.live(i)) = 'ok' and _so.christy_reads(_so.k('T')) = 'A');
  perform _so.wipe();
  -- Staff had switched the moving section on: its new text is news, and both choices stay.
  i := _so.add('J17'); perform _so.read(i, p2); perform _so.use(i, 'B', false); perform _so.live(i);
  perform _so.check(i, 1, q); perform _so.use(i, 'C', false); perform _so.use(i, 'B', true);
  v := _so.check(i, 2, jsonb_set(p2, '{1,body}', '"beta day 2"'));
  perform _so.ok(s, 'a_section_switched_on_is_news', v ->> 'outcome' = 'changed' and _so.on(i) = 'A,B' and _so.part(i, 'B') ->> 'body' = 'beta day 2', v::text || _so.on(i));
  perform _so.wipe();
  -- What the judge forbade in the waiting text goes along with its answer.
  p3 := jsonb_build_array(_so.jsec('A', null), _so.jsec('B', '{}'), _so.jsec('C', '{}'));
  i := _so.add('J18', 'both', _so.k('A')); perform _so.read(i, p3); perform _so.use(i, 'A', true); perform _so.use(i, 'B', false); perform _so.live(i);
  perform _so.read(i, jsonb_set(jsonb_set(p3, '{0,judged}', '["money"]'), '{2,body}', '"new"'));
  v := _so.check(i, 1, jsonb_set(jsonb_set(p3, '{0,judged}', '["money"]'), '{1,body}', '"day 1"'));
  perform _so.ok(s, 'with_the_judgement', v ->> 'outcome' = 'changed' and _so.on(i) = 'C' and _so.part(i, 'A') ->> 'lock_reason' = 'money'
                 and _so.part(i, 'C') ->> 'body' = 'About C.' and _so.status(i) = 'page_changed', v::text || _so.on(i));
  perform _so.ok(s, 'told_once', _so.check(i, 2, jsonb_set(p3, '{1,body}', '"day 2"')) ->> 'outcome' = 'same' and _so.status(i) = 'page_changed');
  perform _so.wipe();
  -- Forbidden while staff have it off in an open copy: the live text still has it, so the page counts as changed.
  i := _so.add('J19', 'both', _so.k('A')); perform _so.read(i, p3); perform _so.use(i, 'A', true); perform _so.live(i);
  perform screening_v2.whatsapp_source_edit_live(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0, 5)); perform _so.use(i, 'A', false);
  perform _so.read(i, jsonb_set(p3, '{0,judged}', '["money"]'));
  perform _so.ok(s, 'off_in_the_copy_but_live', _so.status(i) = 'page_changed' and _so.marks(i) = 'changed,same,same' and _so.christy_reads(_so.k('T')) = 'A,B,C', _so.marks(i));
  perform _so.wipe();
  -- Two sections with the same title and text, one on and one off: no choice is made up.
  p2 := jsonb_build_array(_so.sec('A', 'alpha'), _so.sec('Twin', 'same'), _so.sec('Twin', 'same'));
  i := _so.add('J15'); perform _so.read(i, p2); perform _so.use(i, 'Twin', false, 3); perform _so.live(i);
  perform _so.check(i, 1, jsonb_set(p2, '{0,body}', '"alpha new"'));
  perform _so.ok(s, 'twins', _so.check(i, 2, p2) ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null and _so.christy_reads(_so.k('T')) = 'A,Twin');
  perform _so.wipe();
  -- The page sentences the word checks do not see (gate.mts of the review): judged or not, off for all jobs.
  s := 'S46_gate';
  for t, q in select g.x, to_jsonb(array[g.c]) from (values
      ('Our people log in from their living rooms, hill stations and even beaches.', 'place'), ('You will never have to commute to work.', 'place'),
      ('Nobody here has a fixed desk.', 'place'), ('Laptop is shipped to your door and you begin.', 'place'),
      ('Hum log poore India mein bikhre hue hain.', 'place'), ('हम किसी एक शहर में नहीं बैठते।', 'place'),
      ('Our teams sit together in one building in Koramangala.', 'place'), ('The sales floor is busy from six in the evening until three in the morning.', 'hours'),
      ('Most teams start late because our customers are in California.', 'hours'), ('Our phones open at 6:30 PM.', 'hours'),
      ('Der raat tak calls chalti hain.', 'hours'), ('You decide when you begin and finish your day.', 'hours'),
      ('Sham ko 6 baje se kaam shuru hota hai.', 'hours'), ('The team rests on alternate Saturdays.', 'weekly_off'),
      ('Exit takes two months.', 'notice'), ('Your first four weeks are spent in the academy.', 'training')) g(x, c) loop
    i := _so.add('J7' || md5(t || q::text));
    perform _so.read(i, jsonb_build_array(_so.sec('Life here', t) || jsonb_build_object('judged', q), _so.sec('Life here two', t) || '{"judged": null}'::jsonb));
    perform _so.ok(s, 'off', _so.on(i) = '' and _so.part(i, 'Life here') ->> 'lock_reason' = 'jobs_differ' and _so.part(i, 'Life here two') ->> 'lock_reason' = 'not_judged'
                   and _so.st(_so.use(i, 'Life here', true)) = 'locked' and _so.st(_so.use(i, 'Life here two', true)) = 'locked' and _so.st(_so.live(i)) = 'nothing_on', t);
    perform _so.wipe();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S66 and S67: the subject 'contact', and a judgement made with the older question (0264).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s text := 'S66_contact'; i uuid; j uuid; v jsonb; r jsonb; n integer; w uuid; k uuid;
        p constant jsonb := jsonb_build_array(_so.jsec('Books', '{}'), _so.jsec('Call us', '{contact}'), _so.jsec('Rounds', '{interview}'));
        old constant jsonb := jsonb_build_array(_so.jsec('Books', '{}'), _so.jsec('Desk', '{hours}'), _so.jsec('Trips', null));
begin
  foreach k in array array[null, _so.k('A')] loop
    i := _so.add('S66' || coalesce(k::text, 'all'), 'both', k); perform _so.read(i, p);
    perform _so.ok(s, 'locked_in_every_source', _so.on(i) = 'Books' and _so.part(i, 'Call us') ->> 'lock_reason' = 'contact'
                   and _so.use(i, 'Call us', true) = '{"status": "locked", "lock_reason": "contact"}'::jsonb, _so.on(i));
    perform _so.ok(s, 'staff_see_the_subject_and_no_mark', _so.part(i, 'Call us') -> 'judged' = '["contact"]'::jsonb and _so.part(i, 'Books') -> 'judged' = '[]'::jsonb
                   and _so.show(i)::text not like '%judge\_2%');
    update screening_v2.whatsapp_source_sections set use = true where version_id = _so.vid(i, 'waiting') and title = 'Call us';
    perform _so.ok(s, 'the_last_door', _so.live(i) = '{"status": "locked", "lock_reason": "contact"}'::jsonb and _so.vid(i, 'live') is null);
    perform _so.wipe();
  end loop;

  s := 'S67_waiting';
  foreach k in array array[null, _so.k('A')] loop
    i := _so.add('S67' || coalesce(k::text, 'all'), 'both', k); perform _so.read(i, old, p_today => false);
    perform _so.ok(s, 'an_old_judgement_is_none', _so.part(i, 'Books') ->> 'lock_reason' = 'not_judged' and _so.part(i, 'Books') -> 'judged' = 'null'::jsonb and _so.on(i) = ''
                   and _so.use(i, 'Books', true) = '{"status": "locked", "lock_reason": "not_judged"}'::jsonb, _so.on(i));
    perform _so.ok(s, 'the_queue_learns_it_is_old', screening_v2.whatsapp_source_judged(i, old) #> '{sections,0}' = '{"known": true, "judged": []}'::jsonb);
    -- The judge could not be reached: the old answer comes back and stays what it is.
    perform _so.read(i, old, p_today => false);
    perform _so.ok(s, 'still_locked', _so.part(i, 'Books') ->> 'lock_reason' = 'not_judged' and _so.on(i) = '');
    n := _so.ver(i);
    v := _so.read(i, jsonb_set(old, '{1,judged}', '["contact"]'));
    perform _so.ok(s, 'judged_again', v ->> 'outcome' = 'same' and not (_so.part(i, 'Books') ->> 'locked')::boolean and _so.part(i, 'Desk') ->> 'lock_reason' = 'contact'
                   and _so.st(_so.use(i, 'Books', true)) = 'ok' and _so.ver(i) > n, v::text);
    -- An API of before writes nothing over it.
    n := _so.ver(i); perform _so.read(i, jsonb_set(old, '{0,judged}', '["money"]'), p_today => false);
    perform _so.ok(s, 'never_back', not (_so.part(i, 'Books') ->> 'locked')::boolean and _so.on(i) like 'Books%' and _so.ver(i) = n, _so.on(i));
    perform _so.wipe();
  end loop;

  -- Live since before 0264: nobody reads it, nothing is made of it, and one good reading brings it back.
  s := 'S67_live';
  foreach k in array array[null, _so.k('A')] loop
    i := _so.add('S67L' || coalesce(k::text, 'all'), 'both', k); perform _so.read(i, p); perform _so.live(i);
    perform _so.ok(s, 'fixture', _so.christy_reads(_so.k('T')) = 'Books' and _so.lexy_reads(_so.k('I')) = 'Books');
    update screening_v2.whatsapp_source_sections set judged = array_remove(judged, 'judge_2') where version_id = _so.vid(i, 'live') and judged is not null;
    perform _so.ok(s, 'no_bot_reads_it', _so.christy_reads(_so.k('T')) = '' and _so.lexy_reads(_so.k('I')) = ''
                   and _so.titles(screening_v2.whatsapp_source_try('christy', k, false, 'admin')) = '');
    w := _so.vid(i, 'live');
    v := _so.check(i, 1, p, p_today => false);
    perform _so.ok(s, 'no_new_answer_decides_nothing', v ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null and _so.vid(i, 'live') = w and _so.christy_reads(_so.k('T')) = '', v::text);
    v := _so.check(i, 2, p);
    perform _so.ok(s, 'the_night_judges_it_again', v ->> 'outcome' = 'same' and _so.vid(i, 'waiting') is null and _so.christy_reads(_so.k('T')) = 'Books' and _so.lexy_reads(_so.k('I')) = 'Books', v::text);
    -- The new question forbids what the old one let pass: S62, the page counts as changed, and still no bot reads it.
    update screening_v2.whatsapp_source_sections set judged = array_remove(judged, 'judge_2') where version_id = _so.vid(i, 'live') and judged is not null;
    v := _so.check(i, 3, jsonb_set(p, '{0,judged}', '["contact"]'));
    perform _so.ok(s, 'forbidden_now', v ->> 'outcome' = 'changed' and _so.on(i) = '' and _so.part(i, 'Books') ->> 'lock_reason' = 'contact'
                   and _so.christy_reads(_so.k('T')) = '' and _so.lexy_reads(_so.k('I')) = '', v::text);
    perform _so.wipe();
  end loop;

  -- Another section of the page changed while the judge was away: the carried choice does not free the old one.
  s := 'S67_carried';
  i := _so.add('S67C', 'both', _so.k('A')); perform _so.read(i, p); perform _so.live(i);
  update screening_v2.whatsapp_source_sections set judged = array_remove(judged, 'judge_2') where version_id = _so.vid(i, 'live') and judged is not null;
  v := _so.read(i, jsonb_set(jsonb_set(p, '{2,body}', '"new words"'), '{2,judged}', '["judge_2"]'), p_today => false);
  perform _so.ok(s, 'still_locked', v ->> 'outcome' = 'changed' and _so.part(i, 'Books') ->> 'lock_reason' = 'not_judged' and _so.on(i) in ('Books', 'Books,Rounds')
                 and not (_so.part(i, 'Rounds') ->> 'locked')::boolean
                 and _so.st(_so.use(i, 'Books', true)) = 'locked', concat_ws(' ', v, _so.on(i), _so.part(i, 'Books'), _so.part(i, 'Rounds')));
  perform _so.wipe();

  -- S74 (C2-1): the page changed in a night without the judge. What staff had on stays their choice, locked: Make live
  -- answers so and no bot reads it. When the judge is back it is on, and nothing is lost without a word.
  s := 'S74_choice_kept';
  foreach k in array array[null, _so.k('A')] loop
    i := _so.add('S74A' || coalesce(k::text, 'all'), 'both', k);
    r := jsonb_build_array(_so.jsec('Books', '{}'), _so.jsec('Leave', '{}'), _so.jsec('Trips', '{}'), _so.jsec('Visits', '{}'));
    perform _so.read(i, r); perform _so.use(i, 'Trips', false); perform _so.live(i);
    update screening_v2.whatsapp_source_sections set judged = array_remove(judged, 'judge_2') where version_id = _so.vid(i, 'live') and judged is not null;
    v := _so.check(i, 1, jsonb_set(jsonb_set(r, '{3,body}', '"Other words."'), '{3,judged}', 'null'), p_today => false);
    perform _so.ok(s, 'on_and_locked', v ->> 'outcome' = 'changed' and _so.on(i) = 'Books,Leave' and _so.part(i, 'Books') ->> 'lock_reason' = 'not_judged'
                   and _so.live(i) = '{"status": "locked", "lock_reason": "not_judged"}'::jsonb
                   and _so.christy_reads(_so.k('T')) = '' and _so.lexy_reads(_so.k('I')) = '', concat_ws(' ', v, _so.on(i), _so.live(i)));
    v := _so.check(i, 2, jsonb_set(r, '{3,body}', '"Other words."'));
    perform _so.ok(s, 'judge_back', _so.on(i) = 'Books,Leave' and not (_so.part(i, 'Books') ->> 'locked')::boolean and _so.st(_so.live(i)) = 'ok'
                   and _so.christy_reads(_so.k('T')) = 'Books,Leave', concat_ws(' ', v, _so.on(i), _so.christy_reads(_so.k('T'))));
    perform _so.wipe();
    -- the new question forbids one of them: that one goes off
    i := _so.add('S74B' || coalesce(k::text, 'all'), 'both', k); perform _so.read(i, r); perform _so.live(i);
    update screening_v2.whatsapp_source_sections set judged = array_remove(judged, 'judge_2') where version_id = _so.vid(i, 'live') and judged is not null;
    perform _so.check(i, 1, jsonb_set(jsonb_set(r, '{3,body}', '"Other words."'), '{3,judged}', 'null'), p_today => false);
    perform _so.check(i, 2, jsonb_set(jsonb_set(r, '{3,body}', '"Other words."'), '{0,judged}', '["contact"]'));
    perform _so.ok(s, 'forbidden_goes_off', _so.on(i) not like '%Books%' and _so.on(i) like 'Leave%' and _so.part(i, 'Books') ->> 'lock_reason' = 'contact', _so.on(i));
    perform _so.wipe();
  end loop;

  -- S74 (C2-2): one section of a live page changed. The other sections of the live text get today's answer in the same
  -- night, so "Keep the old text" does not leave the bots silent. A forbidden one stays as it is: locked.
  s := 'S74_live_judged';
  foreach k in array array[null, _so.k('A')] loop
    i := _so.add('S74C' || coalesce(k::text, 'all'), 'both', k); perform _so.read(i, r); perform _so.live(i); w := _so.vid(i, 'live');
    update screening_v2.whatsapp_source_sections set judged = array_remove(judged, 'judge_2') where version_id = w and judged is not null;
    v := _so.check(i, 1, jsonb_set(jsonb_set(r, '{3,body}', '"Other words."'), '{1,judged}', '["contact"]'));
    perform _so.ok(s, 'only_what_is_the_same_and_allowed', v ->> 'outcome' = 'changed' and _so.vid(i, 'live') = w and _so.christy_reads(_so.k('T')) = 'Books,Trips'
                   and _so.lexy_reads(_so.k('I')) = 'Books,Trips', concat_ws(' ', v, _so.christy_reads(_so.k('T'))));
    perform _so.ok(s, 'the_live_text_is_the_same', (select count(*) = 4 and bool_and(use) from screening_v2.whatsapp_source_sections where version_id = w)
                   and not exists (select 1 from screening_v2.whatsapp_source_sections where version_id = w and title in ('Leave', 'Visits') and 'judge_2' = any (judged)));
    v := screening_v2.whatsapp_source_keep_old(i, _so.vid(i, 'waiting'), _so.ver(i), _so.ta(1), 'admin', _so.at(1));
    perform _so.ok(s, 'keep_the_old_text', _so.st(v) = 'ok' and _so.christy_reads(_so.k('T')) = 'Books,Trips', v::text);
    perform _so.wipe();
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S21: a removed job.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S21_removed_job'; i uuid; d uuid; m uuid; v jsonb;
begin
  i := _so.add('Handbook', 'both', _so.k('A'));
  perform _so.read(i, jsonb_build_array(_so.sec('Shift', 'Ten to seven.')));
  v := screening_v2.whatsapp_source_set_job(i, _so.k('B'), _so.ver(i), _so.ta(1), 'admin', _so.at(0));
  perform _so.ok(s, 'change_before_live', _so.st(v) = 'ok' and (v #>> '{source,job_mapping_id}')::uuid = _so.k('B') and v #>> '{source,status}' = 'needs_review', v::text);
  perform screening_v2.whatsapp_source_set_job(i, _so.k('A'), _so.ver(i), _so.ta(1), 'admin', _so.at(0));
  perform _so.live(i);
  perform _so.ok(s, 'not_while_live', screening_v2.whatsapp_source_set_job(i, _so.k('B'), _so.ver(i), _so.ta(1), 'admin', _so.at(0)) ->> 'reason' = 'live'
                 and _so.christy_reads(_so.k('T')) = 'Shift');
  perform _so.ok('S7', 'never_to_all_jobs', screening_v2.whatsapp_source_set_job(i, null, _so.ver(i), _so.ta(1), 'admin', _so.at(0)) ->> 'field' = 'job_mapping_id');
  -- The job is archived: nobody is answered from it, and staff see why.
  update screening_v2.ashby_job_mappings set status = 'paused', archived_at = _so.at(1) where id = _so.k('A');
  v := _so.show(i);
  perform _so.ok(s, 'shown', (v ->> 'job_removed')::boolean and not (v ->> 'in_use')::boolean and v ->> 'job_title' = 'Sales Associate Pune', v::text);
  perform _so.ok(s, 'not_read', _so.christy_reads(_so.k('T')) = '' and _so.lexy_reads(_so.k('I')) = ''
                 and _so.titles(screening_v2.whatsapp_source_try('christy', _so.k('A'), true, 'admin')) = '');
  perform _so.ok(s, 'archived_job_refused', _so.st(screening_v2.whatsapp_source_set_job(i, _so.k('A'), _so.ver(i), _so.ta(1), 'admin', _so.at(1))) = 'not_found');
  -- Choose the job again: back to review, live only after somebody says so.
  v := screening_v2.whatsapp_source_set_job(i, _so.k('B'), _so.ver(i), _so.ta(1), 'admin', _so.at(1));
  perform _so.ok(s, 'choose_again', _so.st(v) = 'ok' and v #>> '{source,status}' = 'needs_review' and not (v #>> '{source,job_removed}')::boolean
                 and _so.christy_reads(_so.k('TB')) = '', v::text);
  perform _so.ok(s, 'live_for_the_new_job', _so.st(_so.live(i)) = 'ok' and _so.christy_reads(_so.k('TB')) = 'Shift' and _so.christy_reads(_so.k('T')) = '');
  update screening_v2.ashby_job_mappings set status = 'enabled', archived_at = null where id = _so.k('A');
  -- The job row is deleted: the source stays, for nobody. It never becomes a source for all jobs.
  insert into screening_v2.ashby_job_mappings (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id,
    status, delivery_mode, activation_at, label)
  values ('so-job-d', _so.k('role'), _so.ta(1), 'so-hc-d', 'so-ta-d', 'enabled', 'manual', '2026-10-01T00:00:00Z', 'Deleted job') returning id into m;
  d := _so.add('For the deleted job', 'christy', m);
  perform _so.read(d, jsonb_build_array(_so.sec('Deleted', 'Words for one job.')));
  delete from screening_v2.ashby_job_mappings where id = m;
  perform _so.ok(s, 'make_live_refused', _so.st(_so.live(d)) = 'job_removed');
  v := _so.show(d);
  perform _so.ok(s, 'never_widens', not (v ->> 'all_jobs')::boolean and (v ->> 'job_removed')::boolean and v -> 'job_mapping_id' = 'null'::jsonb
                 and _so.christy_reads(_so.k('T')) = '' and _so.christy_reads(_so.k('TB')) = 'Shift'
                 and _so.titles(screening_v2.whatsapp_source_try('christy', null, true, 'admin')) = '', v::text);
  perform _so.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S19: archive, restore, delete, and the record that stays.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S19_archive_delete'; i uuid; j uuid; v jsonb; n integer;
begin
  i := _so.add('Old brochure');
  perform _so.read(i, jsonb_build_array(_so.sec('One', 'First.'), _so.sec('Two', 'Second.')));
  perform _so.use(i, 'Two', false);
  perform _so.live(i);
  perform _so.ok(s, 'delete_needs_archive', screening_v2.whatsapp_source_delete(i, _so.ver(i), _so.ta(1), 'admin', _so.at(0)) ->> 'reason' = 'not_archived');
  perform _so.ok(s, 'archive_stale', _so.st(screening_v2.whatsapp_source_archive(i, 1, _so.ta(1), 'admin', _so.at(0))) = 'version_conflict');
  v := screening_v2.whatsapp_source_archive(i, _so.ver(i), _so.ta(1), 'admin', _so.at(1));
  perform _so.ok(s, 'archive_stops_at_once', _so.st(v) = 'ok' and v #>> '{source,status}' = 'archived' and _so.christy_reads(_so.k('T')) = ''
                 and _so.titles(screening_v2.whatsapp_source_try('christy', null, true, 'admin')) = '', v::text);
  perform _so.ok(s, 'archived_is_read_only', _so.st(_so.live(i)) = 'invalid_state' and _so.st(_so.use(i, 'Two', true)) = 'invalid_state'
                 and _so.st(screening_v2.whatsapp_source_archive(i, _so.ver(i), _so.ta(1), 'admin', _so.at(1))) = 'invalid_state');
  perform _so.ok(s, 'list', jsonb_array_length(screening_v2.whatsapp_source_list(false, 'admin', _so.at(1)) -> 'sources') = 0
                 and jsonb_array_length(screening_v2.whatsapp_source_list(true, 'admin', _so.at(1)) -> 'sources') = 1
                 and screening_v2.whatsapp_source_list(true, 'admin', _so.at(1)) ->> 'archived' = '1');
  -- The same link was added again meanwhile: a restore would make it two.
  j := _so.add('Old brochure');
  perform _so.ok(s, 'restore_duplicate', _so.st(screening_v2.whatsapp_source_restore(i, _so.ver(i), _so.ta(1), 'admin', _so.at(2))) = 'duplicate');
  delete from screening_v2.whatsapp_sources where id = j;
  n := _so.ver(i);
  v := screening_v2.whatsapp_source_restore(i, n, _so.ta(1), 'admin', _so.at(2));
  perform _so.ok(s, 'restore_new_version', _so.ver(i) = n + 1
                 and _so.st(screening_v2.whatsapp_source_archive(i, n, _so.ta(3), 'admin', _so.at(2))) = 'version_conflict');
  perform _so.ok(s, 'restore_needs_review', _so.st(v) = 'ok' and v #>> '{source,status}' = 'needs_review' and _so.on(i) = 'One'
                 and _so.christy_reads(_so.k('T')) = '', v::text);
  -- The last ten events, newest first, with who and when.
  for k in 1..4 loop
    perform screening_v2.whatsapp_source_archive(i, _so.ver(i), _so.ta(1), 'admin', _so.at(3, k));
    perform screening_v2.whatsapp_source_restore(i, _so.ver(i), _so.ta(3), 'admin', _so.at(3, k));
  end loop;
  v := screening_v2.whatsapp_source_get(i, 'admin', _so.at(3)) -> 'events';
  perform _so.ok(s, 'last_ten', jsonb_array_length(v) = 10 and v #>> '{0,action}' = 'restore' and v #> '{0,by_name}' is not null
                 and v #>> '{1,action}' = 'archive' and v #>> '{1,by_name}' = 'Asha', v::text);
  perform screening_v2.whatsapp_source_archive(i, _so.ver(i), _so.ta(1), 'admin', _so.at(4));
  v := screening_v2.whatsapp_source_delete(i, _so.ver(i), _so.ta(1), 'admin', _so.at(4));
  perform _so.ok(s, 'delete', _so.st(v) = 'ok' and _so.st(screening_v2.whatsapp_source_get(i, 'admin', _so.at(4))) = 'not_found'
                 and (select count(*) from screening_v2.whatsapp_source_sections) = 0 and (select count(*) from screening_v2.whatsapp_source_versions) = 0, v::text);
  perform _so.ok(s, 'the_record_stays', (select count(*) from screening_v2.whatsapp_source_events where source_id = i and action = 'delete' and actor_id = _so.ta(1)) = 1
                 and (select count(*) from screening_v2.whatsapp_source_events where source_id = i and action = 'make_live' and sections_on = 1) = 1);
  perform _so.wipe();
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _so.result;
  raise notice 'REPORT >> whatsapp_sources_assert: % checks passed', n;
end;
$$;

rollback;
