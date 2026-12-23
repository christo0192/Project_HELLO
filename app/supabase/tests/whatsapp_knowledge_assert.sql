-- =====================================================================
-- 0238 Bot knowledge (M057, release 1): behaviour on real rows.
--
-- Run on a database with every migration applied (0238 twice), after the earlier WhatsApp assert files
-- have passed on the same chain (scripts/test-whatsapp-knowledge.sh; locally the PGlite harness:
-- node run.mjs <repo> app/supabase/tests/whatsapp_knowledge_assert.sql).
-- ONE transaction, rolled back at the end. A failed check raises 'wk FAIL <scenario>/<check>'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
--
-- posture: the seeded row, RLS, grants, the untouched open-question recorder. off / on: what the bots
-- read with the row missing, the area off, and the seeded row with nothing live. save, live, archive,
-- restore, settings: every rule of the staff writes. read: the bot reads (scope, order, pay, caps).
-- try: Try it's read, and that no read writes. questions / words: Teach. history: the previous text and
-- the cursor. overview / list: the page reads.
-- All people, numbers and ids are invented.
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _wk;
create table _wk.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _wk.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'wk FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _wk.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 10:05 IST plus m minutes (Monday 2026-11-02 plus d days).
create function _wk.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T04:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
create function _wk.uid(p_a integer, p_b integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-80' || lpad(p_a::text, 2, '0') || '-' || lpad(p_b::text, 12, '0'))::uuid;
$$;
-- Staff: 1 an admin "Asha Verma", 2 an interviewer "Ravi Nair", 3 a second interviewer with no Google name.
create function _wk.ta(p_n integer) returns uuid language sql immutable as $$ select _wk.uid(91, p_n); $$;
insert into auth.users (id, email) values
  (_wk.ta(1), 'asha@example.test'), (_wk.ta(2), 'ravi@example.test'), (_wk.ta(3), 'third@example.test')
on conflict (id) do nothing;
insert into auth.identities (user_id, provider, provider_id, identity_data, last_sign_in_at) values
  (_wk.ta(1), 'google', 'g-wk-1', '{"full_name": "Asha Verma"}', '2026-11-01T00:00:00Z'),
  (_wk.ta(2), 'google', 'g-wk-2', '{"full_name": "Ravi Nair"}', '2026-11-01T00:00:00Z');

-- ── Fixtures ────────────────────────────────────────────────────────────
create table _wk.k (k text primary key, id uuid not null);
create function _wk.k(p text) returns uuid language sql stable as $$ select id from _wk.k where k = p; $$;

with r as (
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active)
  values ('Inside Sales Associate', 'Sell courses over the phone from the office.', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'sq1', 'question', 'Question one?', 'mandatory', true)), true)
  returning id)
insert into _wk.k select 'role', r.id from r;
-- Job A (labelled), job B (no label: the role title), job Z (archived).
with m as (
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label)
  values ('wk-job-a', _wk.k('role'), _wk.ta(1), 'wk-hc-a', 'wk-ta-a', 'enabled', 'manual', '2026-10-01T00:00:00Z',
          'Sales Associate Pune')
  returning id)
insert into _wk.k select 'A', m.id from m;
with m as (
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label)
  values ('wk-job-b', _wk.k('role'), _wk.ta(1), 'wk-hc-b', 'wk-ta-b', 'enabled', 'manual', '2026-10-01T00:00:00Z', null)
  returning id)
insert into _wk.k select 'B', m.id from m;
with m as (
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     activation_at, label, archived_at)
  values ('wk-job-z', _wk.k('role'), _wk.ta(1), 'wk-hc-z', 'wk-ta-z', 'paused', 'manual', '2026-10-01T00:00:00Z',
          'Old job', '2026-10-20T00:00:00Z')
  returning id)
insert into _wk.k select 'Z', m.id from m;

-- A candidate and one application for job p_job; returns the link.
create function _wk.person(p_n integer, p_job uuid, p_name text default null) returns uuid language plpgsql as $$
declare c uuid; l uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid, owner_id)
  values (_wk.k('role'), coalesce(p_name, 'Neha Test' || p_n), 'neha' || p_n || '@example.test',
          '+9197655' || lpad(p_n::text, 5, '0'), true, _wk.ta(1))
  returning id into c;
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at)
  values (_wk.uid(12, p_n)::text, _wk.uid(32, p_n)::text, 'wk-job', p_job, repeat('k', 64), c,
          '2026-10-30T00:00:00Z')
  returning id into l;
  return l;
end;
$$;
create function _wk.cand(p_link uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.ashby_application_links where id = p_link;
$$;
create function _wk.digest(p_link uuid) returns text language sql stable as $$
  select screening_v2.sha256_hex(k.phone_e164) from screening_v2.ashby_application_links l
    join screening_v2.candidates k on k.id = l.candidate_id where l.id = p_link;
$$;
-- A Christy thread (warm) for person n on job p_job.
create function _wk.christy(p_n integer, p_job uuid, p_name text default null) returns uuid language plpgsql as $$
declare l uuid := _wk.person(p_n, p_job, p_name); t uuid;
begin
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    last_inbound_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (l, _wk.cand(l), 'warm', _wk.digest(l), _wk.at(0, -10), _wk.at(0, -60), _wk.at(0, -60), _wk.at(0, -60),
          _wk.at(0, -60))
  returning id into t;
  return t;
end;
$$;
-- A Lexy invite for person n on job p_job, with its thread; returns the INVITE id.
create function _wk.lexy(p_n integer, p_job uuid) returns uuid language plpgsql as $$
declare l uuid := _wk.person(p_n, p_job); i uuid; t uuid;
begin
  insert into screening_v2.whatsapp_lexy_invites (ashby_application_id, application_link_id, candidate_id, source,
    requested_at, job_title, job_mapping_id, invite_sent_at, created_at, updated_at)
  values (_wk.uid(12, p_n)::text, l, _wk.cand(l), 'manual', _wk.at(0, -90), 'Inside Sales Associate', p_job,
          _wk.at(0, -60), _wk.at(0, -90), _wk.at(0, -90))
  returning id into i;
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    last_inbound_at, last_outbound_at, last_activity_at, created_at, updated_at)
  values (i, _wk.cand(l), 'lexy', _wk.digest(l), _wk.at(0, -10), _wk.at(0, -60), _wk.at(0, -60), _wk.at(0, -60),
          _wk.at(0, -60))
  returning id into t;
  update screening_v2.whatsapp_lexy_invites set thread_id = t where id = i;
  return i;
end;
$$;
create function _wk.lexy_thread(p_invite uuid) returns uuid language sql stable as $$
  select thread_id from screening_v2.whatsapp_lexy_invites where id = p_invite;
$$;

-- Knowledge helpers.
create function _wk.save(p_id uuid, p_bot text, p_job uuid, p_heading text, p_q text, p_body text,
                         p_ver integer default null, p_actor uuid default null, p_now timestamptz default null,
                         p_src uuid default null)
returns jsonb language sql as $$
  select screening_v2.whatsapp_knowledge_save(p_id, p_bot, p_job, p_heading, p_q, p_body, p_src, p_ver,
                                              coalesce(p_actor, _wk.ta(1)), coalesce(p_now, _wk.at(0)));
$$;
create function _wk.st(p jsonb) returns text language sql immutable as $$ select p ->> 'status'; $$;
-- Create a draft; fails the run if the save is refused.
create function _wk.new(p_bot text, p_job uuid, p_heading text, p_body text, p_q text default null,
                        p_now timestamptz default null)
returns uuid language plpgsql as $$
declare v jsonb := _wk.save(null, p_bot, p_job, p_heading, p_q, p_body, null, null, p_now);
begin
  if v ->> 'status' <> 'ok' then
    raise exception 'wk FAIL fixture/new: %', v::text;
  end if;
  return (v -> 'item' ->> 'id')::uuid;
end;
$$;
create function _wk.ver(p_id uuid) returns integer language sql stable as $$
  select version from screening_v2.whatsapp_knowledge_items where id = p_id;
$$;
create function _wk.item(p_id uuid) returns screening_v2.whatsapp_knowledge_items language sql stable as $$
  select * from screening_v2.whatsapp_knowledge_items where id = p_id;
$$;
create function _wk.live(p_id uuid, p_role text default 'admin', p_now timestamptz default null,
                         p_actor uuid default null)
returns jsonb language sql as $$
  select screening_v2.whatsapp_knowledge_make_live(p_id, _wk.ver(p_id),
           coalesce(p_actor, case when p_role = 'interviewer' then _wk.ta(2) else _wk.ta(1) end), p_role,
           coalesce(p_now, _wk.at(0, 1)));
$$;
-- A new item made live by an admin; returns its id.
create function _wk.new_live(p_bot text, p_job uuid, p_heading text, p_body text, p_q text default null,
                             p_now timestamptz default null)
returns uuid language plpgsql as $$
declare i uuid := _wk.new(p_bot, p_job, p_heading, p_body, p_q, p_now); v jsonb;
begin
  v := _wk.live(i, 'admin', p_now);
  if v ->> 'status' <> 'ok' then
    raise exception 'wk FAIL fixture/new_live: %', v::text;
  end if;
  return i;
end;
$$;
-- A live item written straight into the table (fixtures for the caps, where make live would refuse).
create function _wk.raw_live(p_bot text, p_job uuid, p_heading text, p_body text, p_at timestamptz default null)
returns uuid language sql as $$
  insert into screening_v2.whatsapp_knowledge_items
    (bot, job_mapping_id, heading, body, status, version, live_bot, live_job_mapping_id, live_heading, live_body,
     live_at, live_by, created_at, updated_at)
  values (p_bot, p_job, p_heading, p_body, 'live', 1, p_bot, p_job, p_heading, p_body,
          coalesce(p_at, _wk.at(0)), _wk.ta(1), _wk.at(0), _wk.at(0))
  returning id;
$$;
create function _wk.ids(p jsonb) returns uuid[] language sql immutable as $$
  select coalesce(array_agg((e ->> 'id')::uuid order by n), array[]::uuid[])
    from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) with ordinality a(e, n);
$$;
create function _wk.sver() returns integer language sql stable as $$
  select coalesce((select version from screening_v2.whatsapp_knowledge_settings where id = 1), 0);
$$;
create function _wk.set(p_enabled boolean, p_pay boolean, p_web text, p_ta boolean, p_role text default 'admin')
returns jsonb language sql as $$
  select screening_v2.whatsapp_knowledge_settings_write(p_enabled, p_pay, p_web, p_ta, _wk.sver(), _wk.ta(1), p_role,
                                                        _wk.at(0, 30));
$$;
-- A clean slate between scenarios (everything is rolled back at the end anyway).
create function _wk.wipe() returns void language plpgsql as $$
begin
  delete from screening_v2.whatsapp_knowledge_items;
  delete from screening_v2.whatsapp_knowledge_events;
  delete from screening_v2.whatsapp_knowledge_settings;
  insert into screening_v2.whatsapp_knowledge_settings (id, enabled, pay_allowed, website, ta_access, version, updated_by, updated_at)
  values (1, true, false, null, false, 1, null, _wk.at(0, -1000));
end;
$$;
create function _wk.fingerprint() returns text language sql stable as $$
  select md5(string_agg(x, '|' order by x)) from (
    select 'i' || ctid::text || xmin::text as x from screening_v2.whatsapp_knowledge_items
    union all select 'r' || ctid::text || xmin::text from screening_v2.whatsapp_knowledge_revisions
    union all select 's' || ctid::text || xmin::text from screening_v2.whatsapp_knowledge_settings
    union all select 'e' || ctid::text || xmin::text from screening_v2.whatsapp_knowledge_events
    union all select 'q' || ctid::text || xmin::text from screening_v2.whatsapp_open_questions
    union all select 'w' || ctid::text || xmin::text from screening_v2.whatsapp_staff_events) z;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- posture
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'posture'; r record; t uuid; q uuid; cnt integer; same boolean;
begin
  -- 1. The seeded row (0238 applied twice) and nothing else.
  perform _wk.ok(s, 'seed_row', (select count(*) from screening_v2.whatsapp_knowledge_settings) = 1
                 and exists (select 1 from screening_v2.whatsapp_knowledge_settings
                              where id = 1 and enabled and not pay_allowed and website is null and not ta_access
                                and version = 1 and updated_by is null),
                 (select string_agg(row_to_json(x)::text, ',') from screening_v2.whatsapp_knowledge_settings x));
  perform _wk.ok(s, 'seed_empty', not exists (select 1 from screening_v2.whatsapp_knowledge_items)
                 and not exists (select 1 from screening_v2.whatsapp_knowledge_revisions)
                 and not exists (select 1 from screening_v2.whatsapp_knowledge_events));
  -- 2. RLS on all four tables.
  perform _wk.ok(s, 'rls_on', (select count(*) from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
                                where ns.nspname = 'screening_v2' and c.relrowsecurity
                                  and c.relname in ('whatsapp_knowledge_items', 'whatsapp_knowledge_revisions',
                                                    'whatsapp_knowledge_settings', 'whatsapp_knowledge_events')) = 4);
  -- 3. No table privilege for anon or authenticated.
  for r in select tb.nm, gr.rl from unnest(array['whatsapp_knowledge_items', 'whatsapp_knowledge_revisions',
                                                 'whatsapp_knowledge_settings', 'whatsapp_knowledge_events']) tb(nm)
                                    cross join unnest(array['anon', 'authenticated']) gr(rl) loop
    perform _wk.ok(s, 'no_anon_table', not has_table_privilege(r.rl, 'screening_v2.' || r.nm,
                                         'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'), r.nm || ' ' || r.rl);
  end loop;
  -- 4, 5. Every whatsapp_knowledge_ function: service_role only, security definer, search_path only.
  select count(*) into cnt from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'screening_v2' and p.proname like 'whatsapp\_knowledge\_%';
  perform _wk.ok(s, 'function_count', cnt = 26, cnt::text);
  for r in select p.oid, p.proname, p.prosecdef, p.proconfig from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'screening_v2' and p.proname like 'whatsapp\_knowledge\_%' loop
    perform _wk.ok(s, 'no_anon_exec', not has_function_privilege('anon', r.oid, 'EXECUTE')
                   and not has_function_privilege('authenticated', r.oid, 'EXECUTE')
                   and not has_function_privilege('public', r.oid, 'EXECUTE'), r.proname);
    perform _wk.ok(s, 'service_exec', has_function_privilege('service_role', r.oid, 'EXECUTE'), r.proname);
    perform _wk.ok(s, 'definer_search_path', r.prosecdef
                   and r.proconfig = array['search_path=pg_catalog, screening_v2'],
                   r.proname || ' ' || coalesce(r.proconfig::text, 'null'));
  end loop;
  -- 6. History is append only, even for the service role.
  perform _wk.ok(s, 'revisions_append_only',
                 has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_revisions', 'SELECT')
                 and has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_revisions', 'INSERT')
                 and not has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_revisions', 'UPDATE')
                 and not has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_revisions', 'DELETE')
                 and not has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_revisions', 'TRUNCATE'));
  -- 6b. Items are never deleted (archive instead: a delete would cascade the item's History away) and the
  -- audit is append only, even for the service role. No function deletes from either table.
  perform _wk.ok(s, 'items_never_deleted',
                 has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_items', 'SELECT')
                 and has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_items', 'INSERT')
                 and has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_items', 'UPDATE')
                 and not has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_items', 'DELETE')
                 and not has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_items', 'TRUNCATE'));
  perform _wk.ok(s, 'events_append_only',
                 has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_events', 'SELECT')
                 and has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_events', 'INSERT')
                 and not has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_events', 'UPDATE')
                 and not has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_events', 'DELETE')
                 and not has_table_privilege('service_role', 'screening_v2.whatsapp_knowledge_events', 'TRUNCATE'));
  perform _wk.ok(s, 'no_function_deletes', not exists (
                   select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
                    where ns.nspname = 'screening_v2' and p.proname like 'whatsapp\_knowledge\_%'
                      and p.prosrc ~* 'delete\s+from'));
  -- 7. The open-question recorder is 0222's, untouched: one function of the name, the same body. The docker
  -- harness records its definition before 0238 (public.wk_before_0238); the PGlite harness has no such
  -- table, and the body's md5 is compared with the 0222 text's.
  perform _wk.ok(s, 'old_functions_untouched_one',
                 (select count(*) from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
                   where ns.nspname = 'screening_v2' and p.proname = 'whatsapp_open_question_add') = 1);
  perform _wk.ok(s, 'old_functions_untouched',
                 (select md5(p.prosrc) from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
                   where ns.nspname = 'screening_v2' and p.proname = 'whatsapp_open_question_add')
                 = '51603c9fec7847816d402cbfd2a1a9b0');
  if to_regclass('public.wk_before_0238') is not null then
    execute $q$select (select def_md5 from public.wk_before_0238 where fn = 'whatsapp_open_question_add')
                      = md5(pg_get_functiondef('screening_v2.whatsapp_open_question_add(uuid,text,timestamptz)'::regprocedure))$q$
      into same;
    perform _wk.ok(s, 'old_functions_untouched_def', same);
  end if;
  -- 8. A three-argument call still records the question (bot and job resolved by the function).
  t := _wk.christy(1, _wk.k('A'));
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (t, 'in', 'text', 'What is the salary?', _wk.at(0, -5));
  q := screening_v2.whatsapp_open_question_add(t, 'salary', _wk.at(0, -4));
  perform _wk.ok(s, 'open_question_add_three_args', q is not null and exists (
                   select 1 from screening_v2.whatsapp_open_questions
                    where id = q and bot = 'christy' and job_mapping_id = _wk.k('A') and topic = 'salary'
                      and chat_message_id is not null));
  delete from screening_v2.whatsapp_open_questions where id = q;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- off / on: what the bots read before anything is live, and with the area off.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'off'; t uuid; inv uuid; v jsonb; i uuid;
begin
  t := _wk.christy(2, _wk.k('A'));
  inv := _wk.lexy(3, _wk.k('A'));
  -- 9b. The seeded row, nothing live: enabled, empty, no pay, no website (the API adds nothing: parity).
  v := screening_v2.whatsapp_knowledge_for_thread(t);
  perform _wk.ok('on', 'seeded_no_items_thread', _wk.st(v) = 'ok' and (v ->> 'enabled')::boolean
                 and v -> 'items' = '[]'::jsonb and not (v ->> 'pay_allowed')::boolean
                 and v -> 'website' = 'null'::jsonb and (v ->> 'job_mapping_id')::uuid = _wk.k('A'), v::text);
  v := screening_v2.whatsapp_knowledge_for_invite(inv);
  perform _wk.ok('on', 'seeded_no_items_invite', _wk.st(v) = 'ok' and (v ->> 'enabled')::boolean
                 and v -> 'items' = '[]'::jsonb and not (v ->> 'pay_allowed')::boolean
                 and v -> 'website' = 'null'::jsonb, v::text);
  -- A draft never counts.
  i := _wk.new('both', null, 'location', 'The office is in Baner, Pune.');
  perform _wk.ok('on', 'seeded_draft_not_read',
                 screening_v2.whatsapp_knowledge_for_thread(t) -> 'items' = '[]'::jsonb
                 and screening_v2.whatsapp_knowledge_for_invite(inv) -> 'items' = '[]'::jsonb);
  -- 9. The row deleted by hand: all off, version 0, nothing read.
  perform _wk.ok(s, 'live_fixture', _wk.st(_wk.live(i)) = 'ok');
  delete from screening_v2.whatsapp_knowledge_settings;
  v := screening_v2.whatsapp_knowledge_for_thread(t);
  perform _wk.ok(s, 'for_thread_no_row', _wk.st(v) = 'ok' and not (v ->> 'enabled')::boolean
                 and v -> 'items' = '[]'::jsonb and not (v ->> 'pay_allowed')::boolean
                 and v -> 'website' = 'null'::jsonb, v::text);
  v := screening_v2.whatsapp_knowledge_for_invite(inv);
  perform _wk.ok(s, 'for_invite_no_row', not (v ->> 'enabled')::boolean and v -> 'items' = '[]'::jsonb, v::text);
  v := screening_v2.whatsapp_knowledge_settings_read();
  perform _wk.ok(s, 'settings_read_no_row', _wk.st(v) = 'ok' and v -> 'settings' = jsonb_build_object(
                   'enabled', false, 'pay_allowed', false, 'website', null, 'ta_access', false, 'version', 0,
                   'updated_at', null, 'updated_by_name', null), v::text);
  -- With no row nothing else is read, not even the thread.
  perform _wk.ok(s, 'no_row_reads_nothing_else',
                 _wk.st(screening_v2.whatsapp_knowledge_for_thread(gen_random_uuid())) = 'ok');
  -- 10, 11. Switched off with live items, pay allowed and a website: still nothing.
  insert into screening_v2.whatsapp_knowledge_settings (id, enabled, pay_allowed, website, ta_access, version, updated_at)
  values (1, false, true, 'https://careers.example-hiring.test', false, 3, _wk.at(0));
  perform _wk.new_live('christy', _wk.k('A'), 'pay', 'Fixed pay is shared on the call.');
  v := screening_v2.whatsapp_knowledge_for_thread(t);
  perform _wk.ok(s, 'for_thread_switch_off', not (v ->> 'enabled')::boolean and v -> 'items' = '[]'::jsonb
                 and not (v ->> 'pay_allowed')::boolean and v -> 'website' = 'null'::jsonb, v::text);
  v := screening_v2.whatsapp_knowledge_for_invite(inv);
  perform _wk.ok(s, 'for_invite_switch_off', not (v ->> 'enabled')::boolean and v -> 'items' = '[]'::jsonb
                 and not (v ->> 'pay_allowed')::boolean and v -> 'website' = 'null'::jsonb, v::text);
  -- Switched on again: both items reach Christy (pay allowed), only the location one reaches Lexy.
  update screening_v2.whatsapp_knowledge_settings set enabled = true;
  v := screening_v2.whatsapp_knowledge_for_thread(t);
  perform _wk.ok(s, 'switch_on_reads', jsonb_array_length(v -> 'items') = 2
                 and v ->> 'website' = 'https://careers.example-hiring.test', v::text);
  perform _wk.ok(s, 'switch_on_reads_lexy',
                 _wk.ids(screening_v2.whatsapp_knowledge_for_invite(inv)) = array[i]);
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- save
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'save'; v jsonb; i uuid; j uuid; cnt integer; r screening_v2.whatsapp_knowledge_items;
begin
  -- 12. A create is a draft, version 1, one 'create' revision; question and body trimmed.
  v := _wk.save(null, 'christy', _wk.k('A'), 'timings', '  When is the shift?  ', '  The shift is 10 to 7, Monday to Saturday.  ');
  perform _wk.ok(s, 'create_draft', _wk.st(v) = 'ok' and v -> 'item' ->> 'status' = 'draft'
                 and (v -> 'item' ->> 'version')::integer = 1 and v -> 'item' ->> 'kind' = 'qa'
                 and v -> 'item' ->> 'question' = 'When is the shift?'
                 and v -> 'item' ->> 'body' = 'The shift is 10 to 7, Monday to Saturday.'
                 and v -> 'item' ->> 'job_title' = 'Sales Associate Pune'
                 and v -> 'item' -> 'live' = 'null'::jsonb and not (v -> 'item' ->> 'has_changes')::boolean
                 and not (v -> 'item' ->> 'needs_admin')::boolean
                 and v -> 'item' ->> 'updated_by_name' = 'Asha', v::text);
  i := (v -> 'item' ->> 'id')::uuid;
  perform _wk.ok(s, 'create_revision', (select count(*) from screening_v2.whatsapp_knowledge_revisions
                                         where item_id = i and action = 'create' and item_version = 1
                                           and status = 'draft' and actor_id = _wk.ta(1)) = 1);
  -- An empty question is a note; job B shows the role title; all-jobs items need an admin.
  v := _wk.save(null, 'both', null, 'company', '   ', 'We teach working professionals.');
  perform _wk.ok(s, 'note_kind', v -> 'item' ->> 'kind' = 'note' and v -> 'item' -> 'question' = 'null'::jsonb
                 and (v -> 'item' ->> 'needs_admin')::boolean and v -> 'item' -> 'job_title' = 'null'::jsonb, v::text);
  v := _wk.save(null, 'lexy', _wk.k('B'), 'other', null, 'Bring a laptop with a webcam.');
  perform _wk.ok(s, 'role_title', v -> 'item' ->> 'job_title' = 'Inside Sales Associate', v::text);
  v := _wk.save(null, 'lexy', _wk.k('B'), 'pay', null, 'Pay is shared on the call.');
  perform _wk.ok(s, 'pay_needs_admin', (v -> 'item' ->> 'needs_admin')::boolean, v::text);
  -- 13. Bad codes and sizes.
  perform _wk.ok(s, 'invalid_codes_bot', _wk.st(_wk.save(null, 'dex', null, 'other', null, 'x')) = 'invalid_request');
  perform _wk.ok(s, 'invalid_codes_heading', _wk.st(_wk.save(null, 'christy', null, 'salary', null, 'x')) = 'invalid_request');
  perform _wk.ok(s, 'invalid_codes_empty_body', _wk.st(_wk.save(null, 'christy', null, 'other', null, '   ')) = 'invalid_request');
  perform _wk.ok(s, 'invalid_codes_null_body', _wk.st(_wk.save(null, 'christy', null, 'other', null, null)) = 'invalid_request');
  perform _wk.ok(s, 'body_1200_ok', _wk.st(_wk.save(null, 'christy', null, 'other', null, repeat('a', 1200))) = 'ok');
  perform _wk.ok(s, 'invalid_codes_body_1201', _wk.st(_wk.save(null, 'christy', null, 'other', null, repeat('a', 1201))) = 'invalid_request');
  perform _wk.ok(s, 'pay_400_ok', _wk.st(_wk.save(null, 'christy', null, 'pay', null, repeat('a', 400))) = 'ok');
  perform _wk.ok(s, 'invalid_codes_pay_401', _wk.st(_wk.save(null, 'christy', null, 'pay', null, repeat('a', 401))) = 'invalid_request');
  perform _wk.ok(s, 'question_300_ok', _wk.st(_wk.save(null, 'christy', null, 'other', repeat('q', 300), 'Yes.')) = 'ok');
  perform _wk.ok(s, 'invalid_codes_question_301', _wk.st(_wk.save(null, 'christy', null, 'other', repeat('q', 301), 'Yes.')) = 'invalid_request');
  perform _wk.ok(s, 'invalid_null_actor', _wk.st(screening_v2.whatsapp_knowledge_save(null, 'christy', null, 'other', null, 'x', null, null, null, _wk.at(0))) = 'invalid_request');
  perform _wk.ok(s, 'invalid_null_now', _wk.st(screening_v2.whatsapp_knowledge_save(null, 'christy', null, 'other', null, 'x', null, null, _wk.ta(1), null)) = 'invalid_request');
  perform _wk.ok(s, 'invalid_infinite_now', _wk.st(screening_v2.whatsapp_knowledge_save(null, 'christy', null, 'other', null, 'x', null, null, _wk.ta(1), 'infinity')) = 'invalid_request');
  perform _wk.ok(s, 'invalid_create_with_version', _wk.st(_wk.save(null, 'christy', null, 'other', null, 'x', 1)) = 'invalid_request');
  perform _wk.ok(s, 'invalid_edit_without_version', _wk.st(_wk.save(i, 'christy', null, 'other', null, 'x', null)) = 'invalid_request');
  -- 14, 15. The heading rule.
  for v in select _wk.save(null, b, null, 'the_call', null, 'The call takes ten minutes.') from unnest(array['lexy', 'both']) b loop
    perform _wk.ok(s, 'heading_call_christy_only', _wk.st(v) = 'blocked_text' and v -> 'reasons' = '["wrong_heading"]'::jsonb, v::text);
  end loop;
  perform _wk.ok(s, 'heading_call_christy_ok', _wk.st(_wk.save(null, 'christy', null, 'the_call', null, 'The call takes ten minutes.')) = 'ok');
  for v in select _wk.save(null, b, null, 'the_interview', null, 'The mock call takes twenty minutes.') from unnest(array['christy', 'both']) b loop
    perform _wk.ok(s, 'heading_interview_lexy_only', _wk.st(v) = 'blocked_text' and v -> 'reasons' = '["wrong_heading"]'::jsonb, v::text);
  end loop;
  perform _wk.ok(s, 'heading_interview_lexy_ok', _wk.st(_wk.save(null, 'lexy', null, 'the_interview', null, 'The mock call takes twenty minutes.')) = 'ok');
  -- 16. Contact details and links (body or question).
  for v in select _wk.save(null, 'christy', null, 'other', null, x) from unnest(array[
             'Write to hiring.team@example-hiring.test for help.', 'See https://example-hiring.test/jobs',
             'Visit www.example-hiring.test', 'Call 98765 43210 any time.', 'Call 9876543210.']) x loop
    perform _wk.ok(s, 'contact_blocked', _wk.st(v) = 'blocked_text' and v -> 'reasons' = '["contact"]'::jsonb, v::text);
  end loop;
  v := _wk.save(null, 'christy', null, 'other', 'Is 9876543210 your number?', 'No.');
  perform _wk.ok(s, 'contact_blocked_question', _wk.st(v) = 'blocked_text' and v -> 'reasons' = '["contact"]'::jsonb, v::text);
  perform _wk.ok(s, 'pay_range_not_contact', _wk.st(_wk.save(null, 'christy', null, 'pay', null, 'Pay is 10000 - 20000 a month.')) = 'ok');
  -- The table checks hold even for a direct write.
  begin
    insert into screening_v2.whatsapp_knowledge_items (bot, heading, body, created_at, updated_at)
    values ('christy', 'other', 'Mail me at someone@example.test', _wk.at(0), _wk.at(0));
    perform _wk.ok(s, 'table_check_contact', false, 'insert passed');
  exception when check_violation then
    perform _wk.ok(s, 'table_check_contact', true);
  end;
  begin
    insert into screening_v2.whatsapp_knowledge_items (bot, heading, body, created_at, updated_at)
    values ('lexy', 'the_call', 'The call is short.', _wk.at(0), _wk.at(0));
    perform _wk.ok(s, 'table_check_heading', false, 'insert passed');
  exception when check_violation then
    perform _wk.ok(s, 'table_check_heading', true);
  end;
  begin
    insert into screening_v2.whatsapp_knowledge_items (bot, heading, body, status, created_at, updated_at)
    values ('christy', 'other', 'Live without a live copy.', 'live', _wk.at(0), _wk.at(0));
    perform _wk.ok(s, 'table_check_live', false, 'insert passed');
  exception when check_violation then
    perform _wk.ok(s, 'table_check_live', true);
  end;
  -- 17. The job must exist and not be archived.
  v := _wk.save(null, 'christy', gen_random_uuid(), 'other', null, 'Some fact.');
  perform _wk.ok(s, 'job_must_exist_unknown', _wk.st(v) = 'not_found' and v ->> 'what' = 'job', v::text);
  v := _wk.save(null, 'christy', _wk.k('Z'), 'other', null, 'Some fact.');
  perform _wk.ok(s, 'job_must_exist_archived', _wk.st(v) = 'not_found' and v ->> 'what' = 'job', v::text);
  -- 18. Compare-and-set.
  r := _wk.item(i);
  v := _wk.save(i, 'christy', _wk.k('A'), 'timings', null, 'Changed text.', r.version + 5);
  perform _wk.ok(s, 'cas_conflict', _wk.st(v) = 'version_conflict' and (v ->> 'version')::integer = r.version, v::text);
  perform _wk.ok(s, 'cas_no_change', (_wk.item(i)).body = r.body and (_wk.item(i)).version = r.version
                 and (select count(*) from screening_v2.whatsapp_knowledge_revisions where item_id = i) = 1);
  v := _wk.save(gen_random_uuid(), 'christy', null, 'other', null, 'x', 1);
  perform _wk.ok(s, 'edit_missing', _wk.st(v) = 'not_found' and v ->> 'what' = 'item', v::text);
  -- A draft edit: version 2, an 'edit' revision, still a draft.
  v := _wk.save(i, 'christy', _wk.k('A'), 'timings', 'When is the shift?', 'The shift is 10 to 7.', 1, _wk.ta(2), _wk.at(0, 2));
  perform _wk.ok(s, 'edit_draft', _wk.st(v) = 'ok' and (v -> 'item' ->> 'version')::integer = 2
                 and v -> 'item' ->> 'status' = 'draft' and v -> 'item' ->> 'updated_by_name' = 'Ravi'
                 and exists (select 1 from screening_v2.whatsapp_knowledge_revisions
                              where item_id = i and action = 'edit' and item_version = 2 and status = 'draft'), v::text);
  -- 19. Editing a live item changes the working copy only.
  perform _wk.ok(s, 'make_live_fixture', _wk.st(_wk.live(i)) = 'ok');
  v := _wk.save(i, 'christy', _wk.k('A'), 'timings', 'When is the shift?', 'The shift is 11 to 8.', _wk.ver(i));
  perform _wk.ok(s, 'edit_live_keeps_live', _wk.st(v) = 'ok' and v -> 'item' ->> 'status' = 'live'
                 and v -> 'item' -> 'live' ->> 'body' = 'The shift is 10 to 7.'
                 and v -> 'item' ->> 'body' = 'The shift is 11 to 8.'
                 and (v -> 'item' ->> 'has_changes')::boolean
                 and v -> 'item' -> 'live' ->> 'by_name' = 'Asha'
                 and (_wk.item(i)).live_body = 'The shift is 10 to 7.', v::text);
  perform _wk.ok(s, 'edit_live_revision_status', (select status from screening_v2.whatsapp_knowledge_revisions
                                                   where item_id = i and action = 'edit' order by item_version desc limit 1) = 'live');
  -- 20. An archived item cannot be edited.
  j := _wk.new('christy', null, 'other', 'To be archived.');
  perform _wk.ok(s, 'archive_fixture', _wk.st(screening_v2.whatsapp_knowledge_archive(j, 1, _wk.ta(1), 'admin', _wk.at(0, 3))) = 'ok');
  perform _wk.ok(s, 'edit_archived_refused', _wk.st(_wk.save(j, 'christy', null, 'other', null, 'Edited.', _wk.ver(j))) = 'invalid_state');
  -- 21. At most 500 non-archived items (archived ones do not count).
  perform _wk.wipe();
  insert into screening_v2.whatsapp_knowledge_items (bot, heading, body, created_at, updated_at)
  select 'christy', 'other', 'Fact number ' || g, _wk.at(0), _wk.at(0) from generate_series(1, 499) g;
  insert into screening_v2.whatsapp_knowledge_items (bot, heading, body, status, created_at, updated_at)
  select 'christy', 'other', 'Archived fact ' || g, 'archived', _wk.at(0), _wk.at(0) from generate_series(1, 5) g;
  perform _wk.ok(s, 'table_cap_500th_ok', _wk.st(_wk.save(null, 'christy', null, 'other', null, 'The 500th.')) = 'ok');
  v := _wk.save(null, 'christy', null, 'other', null, 'The 501st.');
  perform _wk.ok(s, 'table_cap', _wk.st(v) = 'over_limit' and v ->> 'reason' = 'too_many_items'
                 and (v ->> 'max_items')::integer = 500, v::text);
  select count(*) into cnt from screening_v2.whatsapp_knowledge_items where status <> 'archived';
  perform _wk.ok(s, 'table_cap_count', cnt = 500, cnt::text);
  -- A restore that would bring an archived item back over the cap is refused too.
  j := (select id from screening_v2.whatsapp_knowledge_items where status = 'archived' limit 1);
  v := screening_v2.whatsapp_knowledge_restore(j, gen_random_uuid(), _wk.ver(j), _wk.ta(1), _wk.at(0));
  perform _wk.ok(s, 'table_cap_restore_needs_revision', _wk.st(v) = 'not_found', v::text);
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- live (make live)
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'live'; v jsonb; i uuid; j uuid; p uuid; q uuid; t uuid; cnt integer; r screening_v2.whatsapp_knowledge_items;
begin
  i := _wk.new('christy', _wk.k('A'), 'location', 'The office is in Baner, Pune.');
  -- 27b. With ta_access off (the seeded row) an interviewer can neither make live nor archive.
  v := _wk.live(i, 'interviewer');
  perform _wk.ok(s, 'interviewer_needs_ta_access', _wk.st(v) = 'forbidden' and (_wk.item(i)).status = 'draft', v::text);
  v := screening_v2.whatsapp_knowledge_archive(i, _wk.ver(i), _wk.ta(2), 'interviewer', _wk.at(0, 1));
  perform _wk.ok(s, 'interviewer_needs_ta_access_archive', _wk.st(v) = 'forbidden' and (_wk.item(i)).status = 'draft', v::text);
  -- 27. Any other role, or none.
  perform _wk.ok(s, 'bad_role_viewer', _wk.st(_wk.live(i, 'viewer')) = 'forbidden');
  perform _wk.ok(s, 'bad_role_null', _wk.st(_wk.live(i, null)) = 'forbidden');
  perform _wk.ok(s, 'bad_role_archive', _wk.st(screening_v2.whatsapp_knowledge_archive(i, _wk.ver(i), _wk.ta(2), 'viewer', _wk.at(0, 1))) = 'forbidden');
  perform _wk.ok(s, 'invalid_null_actor', _wk.st(screening_v2.whatsapp_knowledge_make_live(i, 1, null, 'admin', _wk.at(0))) = 'invalid_request');
  perform _wk.ok(s, 'invalid_null_version', _wk.st(screening_v2.whatsapp_knowledge_make_live(i, null, _wk.ta(1), 'admin', _wk.at(0))) = 'invalid_request');
  -- 22. With ta_access on, an interviewer makes a one-job non-pay item live.
  perform _wk.ok(s, 'ta_access_on', _wk.st(_wk.set(true, false, null, true)) = 'ok');
  v := _wk.live(i, 'interviewer', _wk.at(0, 5));
  perform _wk.ok(s, 'interviewer_one_job', _wk.st(v) = 'ok' and v -> 'item' ->> 'status' = 'live'
                 and (v -> 'item' ->> 'version')::integer = 2 and v -> 'item' -> 'live' ->> 'by_name' = 'Ravi'
                 and v -> 'item' -> 'live' ->> 'body' = 'The office is in Baner, Pune.'
                 and (v -> 'item' -> 'live' ->> 'job_mapping_id')::uuid = _wk.k('A')
                 and not (v -> 'item' ->> 'has_changes')::boolean, v::text);
  r := _wk.item(i);
  perform _wk.ok(s, 'live_columns', r.live_bot = 'christy' and r.live_heading = 'location' and r.live_at = _wk.at(0, 5)
                 and r.live_by = _wk.ta(2) and r.live_question is null);
  perform _wk.ok(s, 'live_revision', exists (select 1 from screening_v2.whatsapp_knowledge_revisions
                                              where item_id = i and action = 'make_live' and item_version = 2
                                                and status = 'live' and actor_id = _wk.ta(2)));
  v := screening_v2.whatsapp_knowledge_make_live(i, 1, _wk.ta(1), 'admin', _wk.at(0));
  perform _wk.ok(s, 'version_conflict', _wk.st(v) = 'version_conflict' and (v ->> 'version')::integer = 2, v::text);
  -- 28. Live with no changes: nothing happens.
  cnt := (select count(*) from screening_v2.whatsapp_knowledge_revisions where item_id = i);
  v := _wk.live(i, 'admin', _wk.at(0, 9));
  perform _wk.ok(s, 'unchanged_noop', _wk.st(v) = 'ok' and (v ->> 'unchanged')::boolean
                 and (_wk.item(i)).version = 2 and (_wk.item(i)).live_at = _wk.at(0, 5)
                 and (select count(*) from screening_v2.whatsapp_knowledge_revisions where item_id = i) = cnt, v::text);
  -- 23. An interviewer cannot make an all-jobs item live.
  j := _wk.new('christy', null, 'company', 'We teach working professionals.');
  v := _wk.live(j, 'interviewer');
  perform _wk.ok(s, 'interviewer_all_jobs_refused', _wk.st(v) = 'forbidden_scope' and v ->> 'needs' = 'admin'
                 and (_wk.item(j)).status = 'draft', v::text);
  -- 24. Nor a Pay item, even for one job.
  p := _wk.new('christy', _wk.k('A'), 'pay', 'The fixed pay is discussed on the call.');
  v := _wk.live(p, 'interviewer');
  perform _wk.ok(s, 'interviewer_pay_refused', _wk.st(v) = 'forbidden_scope' and (_wk.item(p)).status = 'draft', v::text);
  -- 26. An admin may do both.
  -- (a write and a stable read of its row are separate statements: a stable read sees the statement's snapshot)
  perform _wk.ok(s, 'admin_all_jobs_ok', _wk.st(_wk.live(j)) = 'ok');
  perform _wk.ok(s, 'admin_all_jobs_live', (_wk.item(j)).status = 'live');
  perform _wk.ok(s, 'admin_pay_ok', _wk.st(_wk.live(p)) = 'ok');
  perform _wk.ok(s, 'admin_pay_live', (_wk.item(p)).status = 'live');
  -- 25. An interviewer narrowing the admin's live all-jobs item to one job cannot make it live (the edit
  -- itself only changes the working copy: the bots still read the all-jobs copy).
  v := _wk.save(j, 'christy', _wk.k('A'), 'company', null, 'We teach working professionals in Pune.', _wk.ver(j), _wk.ta(2));
  perform _wk.ok(s, 'narrow_edit_saved', _wk.st(v) = 'ok' and (v -> 'item' ->> 'needs_admin')::boolean, v::text);
  v := _wk.live(j, 'interviewer');
  perform _wk.ok(s, 'interviewer_narrowing_admin_item_refused', _wk.st(v) = 'forbidden_scope'
                 and (_wk.item(j)).live_job_mapping_id is null
                 and (_wk.item(j)).live_body = 'We teach working professionals.', v::text);
  -- The same for moving a live Pay item's working copy away from Pay.
  v := _wk.save(p, 'christy', _wk.k('A'), 'other', null, 'Pay is discussed on the call.', _wk.ver(p), _wk.ta(2));
  perform _wk.ok(s, 'interviewer_unpaying_refused', _wk.st(_wk.live(p, 'interviewer')) = 'forbidden_scope');
  perform _wk.ok(s, 'interviewer_unpaying_still_pay', (_wk.item(p)).live_heading = 'pay');
  -- An item whose working job has since been archived cannot be made live.
  q := _wk.new('christy', _wk.k('B'), 'other', 'Job B fact.');
  update screening_v2.ashby_job_mappings set archived_at = _wk.at(0), status = 'paused' where id = _wk.k('B');
  v := _wk.live(q);
  perform _wk.ok(s, 'archived_job_refused', _wk.st(v) = 'not_found' and v ->> 'what' = 'job', v::text);
  update screening_v2.ashby_job_mappings set archived_at = null, status = 'enabled' where id = _wk.k('B');
  perform _wk.ok(s, 'archived_fixture', _wk.st(screening_v2.whatsapp_knowledge_archive(q, _wk.ver(q), _wk.ta(1), 'admin', _wk.at(0))) = 'ok');
  perform _wk.ok(s, 'archived_state', _wk.st(_wk.live(q)) = 'invalid_state');
  perform _wk.ok(s, 'missing_item', _wk.st(screening_v2.whatsapp_knowledge_make_live(gen_random_uuid(), 1, _wk.ta(1), 'admin', _wk.at(0))) = 'not_found');
  -- 33. "Answer this": making live resolves the question it was written from.
  t := _wk.christy(10, _wk.k('A'));
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at)
  values (t, 'christy', _wk.k('A'), 'location', _wk.at(0, -30)) returning id into q;
  v := _wk.save(null, 'christy', _wk.k('A'), 'location', 'Is there parking?', 'Yes, two-wheeler parking.', null, null, null, q);
  i := (v -> 'item' ->> 'id')::uuid;
  perform _wk.ok(s, 'source_kept', (v -> 'item' ->> 'source_question_id')::uuid = q
                 and (select resolved_at from screening_v2.whatsapp_open_questions where id = q) is null, v::text);
  perform _wk.ok(s, 'resolves_live', _wk.st(_wk.live(i, 'interviewer', _wk.at(0, 40))) = 'ok');
  perform _wk.ok(s, 'resolves_source_question', exists (
                   select 1 from screening_v2.whatsapp_open_questions
                    where id = q and resolution = 'answered' and resolved_answer_id = i and resolved_by = _wk.ta(2)
                      and resolved_at = _wk.at(0, 40)));
  -- Made live again after an edit: the (already resolved) question is not an error.
  perform _wk.save(i, 'christy', _wk.k('A'), 'location', 'Is there parking?', 'Yes, two-wheeler parking only.', _wk.ver(i));
  perform _wk.ok(s, 'resolves_again_ignored', _wk.st(_wk.live(i, 'interviewer')) = 'ok');
  perform _wk.wipe();
end;
$$;

-- live: the per-turn cap at make live.
do $$
declare s constant text := 'live'; v jsonb; i uuid;
begin
  -- 29. The 41st item in the (christy, A) pool. 39 one-job and 1 all-jobs live items fill it.
  perform _wk.raw_live('christy', _wk.k('A'), 'other', 'Fact ' || g) from generate_series(1, 39) g;
  perform _wk.raw_live('both', null, 'company', 'An all-jobs fact.');
  i := _wk.new('christy', _wk.k('A'), 'other', 'One too many.');
  v := _wk.live(i);
  perform _wk.ok(s, 'pool_cap_items', _wk.st(v) = 'over_limit' and v ->> 'reason' = 'pool' and v ->> 'bot' = 'christy'
                 and (v ->> 'job_mapping_id')::uuid = _wk.k('A') and (v ->> 'items')::integer = 41
                 and (v ->> 'max_items')::integer = 40 and (v ->> 'max_chars')::integer = 8000
                 and (_wk.item(i)).status = 'draft', v::text);
  -- The same item for job B fits (job B's pool holds only the all-jobs item).
  perform _wk.save(i, 'christy', _wk.k('B'), 'other', null, 'One too many.', _wk.ver(i));
  perform _wk.ok(s, 'pool_other_job_ok', _wk.st(_wk.live(i)) = 'ok');
  -- Lexy's pool for A holds only the all-jobs item.
  i := _wk.new('lexy', _wk.k('A'), 'other', 'A Lexy fact.');
  perform _wk.ok(s, 'pool_lexy_separate', _wk.st(_wk.live(i)) = 'ok');
  -- A both-bots item checks Christy too.
  i := _wk.new('both', _wk.k('A'), 'other', 'A fact for both.');
  v := _wk.live(i);
  perform _wk.ok(s, 'pool_both_checks_christy', _wk.st(v) = 'over_limit' and v ->> 'bot' = 'christy', v::text);
  -- 32. Pay items do not count toward the pool.
  i := _wk.new('christy', _wk.k('A'), 'pay', 'The fixed pay is shared on the call.');
  perform _wk.ok(s, 'pay_not_in_cap', _wk.st(_wk.live(i)) = 'ok');
  -- Replacing a live item's text in a full pool is fine (its own live copy is left out).
  i := (select id from screening_v2.whatsapp_knowledge_items where live_body = 'Fact 1');
  update screening_v2.whatsapp_knowledge_items set body = 'Fact 1, reworded.', version = version + 1 where id = i;
  perform _wk.ok(s, 'pool_replace_own_ok', _wk.st(_wk.live(i)) = 'ok');
  perform _wk.ok(s, 'pool_replace_own_live', (_wk.item(i)).live_body = 'Fact 1, reworded.');
  perform _wk.wipe();
  -- 30. Over 8,000 characters: 6 items of 1,200 (7,200) plus one of 800 fit exactly; one more character does not.
  perform _wk.raw_live('christy', _wk.k('A'), 'other', repeat('c', 1200)) from generate_series(1, 6) g;
  i := _wk.new('christy', _wk.k('A'), 'other', repeat('d', 790), repeat('q', 10));
  perform _wk.ok(s, 'pool_chars_at_cap_ok', _wk.st(_wk.live(i)) = 'ok');
  i := _wk.new('christy', _wk.k('A'), 'other', 'x');
  v := _wk.live(i);
  perform _wk.ok(s, 'pool_cap_chars', _wk.st(v) = 'over_limit' and v ->> 'reason' = 'pool'
                 and (v ->> 'chars')::integer = 8001 and (v ->> 'items')::integer = 8, v::text);
  perform _wk.wipe();
  -- 31. An all-jobs item that would overflow one job's pool is refused with that job's id.
  perform _wk.raw_live('christy', _wk.k('B'), 'other', 'Job B fact ' || g) from generate_series(1, 40) g;
  perform _wk.raw_live('christy', _wk.k('A'), 'other', 'Job A fact ' || g) from generate_series(1, 3) g;
  i := _wk.new('christy', null, 'other', 'An all-jobs fact.');
  v := _wk.live(i);
  perform _wk.ok(s, 'all_jobs_checks_every_job', _wk.st(v) = 'over_limit' and (v ->> 'job_mapping_id')::uuid = _wk.k('B')
                 and (v ->> 'items')::integer = 41, v::text);
  -- For Lexy alone it fits (no Lexy item for job B).
  perform _wk.save(i, 'lexy', null, 'other', null, 'An all-jobs fact.', _wk.ver(i));
  perform _wk.ok(s, 'all_jobs_lexy_ok', _wk.st(_wk.live(i)) = 'ok');
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- archive
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'archive'; v jsonb; i uuid; j uuid; p uuid; d uuid; t uuid; r screening_v2.whatsapp_knowledge_items;
begin
  perform _wk.set(true, true, null, true);
  t := _wk.christy(20, _wk.k('A'));
  i := _wk.new_live('christy', _wk.k('A'), 'location', 'The office is in Baner, Pune.');
  j := _wk.new_live('christy', null, 'company', 'We teach working professionals.');
  p := _wk.new_live('christy', _wk.k('A'), 'pay', 'The fixed pay is shared on the call.');
  perform _wk.ok(s, 'fixture_read', _wk.ids(screening_v2.whatsapp_knowledge_for_thread(t)) @> array[i, j, p]);
  -- 35. An interviewer cannot archive a live Pay or all-jobs item.
  perform _wk.ok(s, 'interviewer_admin_scope_refused_pay',
                 _wk.st(screening_v2.whatsapp_knowledge_archive(p, _wk.ver(p), _wk.ta(2), 'interviewer', _wk.at(0, 9))) = 'forbidden_scope');
  perform _wk.ok(s, 'interviewer_admin_scope_refused_all_jobs',
                 _wk.st(screening_v2.whatsapp_knowledge_archive(j, _wk.ver(j), _wk.ta(2), 'interviewer', _wk.at(0, 9))) = 'forbidden_scope');
  perform _wk.ok(s, 'interviewer_admin_scope_still_live', (_wk.item(p)).status = 'live' and (_wk.item(j)).status = 'live');
  -- ... but may archive a draft (even an all-jobs Pay draft) and a one-job live item.
  d := _wk.new('christy', null, 'pay', 'A pay draft.');
  perform _wk.ok(s, 'interviewer_draft_ok',
                 _wk.st(screening_v2.whatsapp_knowledge_archive(d, _wk.ver(d), _wk.ta(2), 'interviewer', _wk.at(0, 9))) = 'ok');
  -- 34. Archive clears the live copy; the reads stop returning it.
  v := screening_v2.whatsapp_knowledge_archive(i, _wk.ver(i), _wk.ta(2), 'interviewer', _wk.at(0, 10));
  r := _wk.item(i);
  perform _wk.ok(s, 'clears_live', _wk.st(v) = 'ok' and r.status = 'archived' and r.live_bot is null
                 and r.live_job_mapping_id is null and r.live_heading is null and r.live_question is null
                 and r.live_body is null and r.live_at is null and r.live_by is null
                 and r.body = 'The office is in Baner, Pune.' and v -> 'item' -> 'live' = 'null'::jsonb, v::text);
  perform _wk.ok(s, 'clears_live_revision', exists (select 1 from screening_v2.whatsapp_knowledge_revisions
                                                     where item_id = i and action = 'archive' and status = 'archived'));
  perform _wk.ok(s, 'read_stops', not (_wk.ids(screening_v2.whatsapp_knowledge_for_thread(t)) @> array[i])
                 and _wk.ids(screening_v2.whatsapp_knowledge_for_thread(t)) @> array[j, p]);
  perform _wk.ok(s, 'admin_archives_pay', _wk.st(screening_v2.whatsapp_knowledge_archive(p, _wk.ver(p), _wk.ta(1), 'admin', _wk.at(0, 11))) = 'ok');
  perform _wk.ok(s, 'admin_archives_pay_read', not (_wk.ids(screening_v2.whatsapp_knowledge_for_thread(t)) @> array[p]));
  perform _wk.ok(s, 'already_archived', _wk.st(screening_v2.whatsapp_knowledge_archive(p, _wk.ver(p), _wk.ta(1), 'admin', _wk.at(0, 12))) = 'invalid_state');
  perform _wk.ok(s, 'version_conflict', _wk.st(screening_v2.whatsapp_knowledge_archive(j, 99, _wk.ta(1), 'admin', _wk.at(0, 12))) = 'version_conflict');
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- restore
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'restore'; v jsonb; i uuid; j uuid; r1 uuid; r2 uuid; before text; r screening_v2.whatsapp_knowledge_items;
begin
  perform _wk.set(true, true, 'https://careers.example-hiring.test', true);
  before := (select row_to_json(x)::text from screening_v2.whatsapp_knowledge_settings x);
  -- 36. Restore an archived item: the revision's text in the working copy, status draft.
  i := _wk.new('christy', _wk.k('A'), 'timings', 'The shift is 10 to 7.', 'When is the shift?');
  r1 := (select id from screening_v2.whatsapp_knowledge_revisions where item_id = i and action = 'create');
  perform _wk.save(i, 'both', null, 'other', null, 'Something else entirely.', _wk.ver(i));
  perform screening_v2.whatsapp_knowledge_archive(i, _wk.ver(i), _wk.ta(1), 'admin', _wk.at(0, 5));
  v := screening_v2.whatsapp_knowledge_restore(i, r1, _wk.ver(i), _wk.ta(2), _wk.at(0, 6));
  r := _wk.item(i);
  perform _wk.ok(s, 'creates_draft_text', _wk.st(v) = 'ok' and r.status = 'draft' and r.bot = 'christy'
                 and r.job_mapping_id = _wk.k('A') and r.heading = 'timings' and r.question = 'When is the shift?'
                 and r.body = 'The shift is 10 to 7.' and r.live_body is null and r.version = 4, v::text);
  perform _wk.ok(s, 'creates_restore_revision', exists (select 1 from screening_v2.whatsapp_knowledge_revisions
                                                         where item_id = i and action = 'restore' and restored_from = r1
                                                           and item_version = 4 and status = 'draft' and actor_id = _wk.ta(2)));
  -- 37. Restore on a live item keeps it live with the live text untouched.
  j := _wk.new_live('christy', _wk.k('A'), 'location', 'The office is in Baner, Pune.');
  r2 := (select id from screening_v2.whatsapp_knowledge_revisions where item_id = j and action = 'create');
  perform _wk.save(j, 'christy', _wk.k('A'), 'location', null, 'The office is in Kharadi, Pune.', _wk.ver(j));
  perform _wk.live(j, 'admin', _wk.at(0, 7));
  v := screening_v2.whatsapp_knowledge_restore(j, r2, _wk.ver(j), _wk.ta(1), _wk.at(0, 8));
  r := _wk.item(j);
  perform _wk.ok(s, 'live_stays_live', _wk.st(v) = 'ok' and r.status = 'live' and r.body = 'The office is in Baner, Pune.'
                 and r.live_body = 'The office is in Kharadi, Pune.' and (v -> 'item' ->> 'has_changes')::boolean, v::text);
  -- 38. Restore never touches the settings.
  perform _wk.ok(s, 'never_settings', (select row_to_json(x)::text from screening_v2.whatsapp_knowledge_settings x) = before
                 and not exists (select 1 from screening_v2.whatsapp_knowledge_events where at > _wk.at(0, 30)));
  -- 39. A revision of another item.
  v := screening_v2.whatsapp_knowledge_restore(j, r1, _wk.ver(j), _wk.ta(1), _wk.at(0, 9));
  perform _wk.ok(s, 'wrong_item_revision', _wk.st(v) = 'not_found' and v ->> 'what' = 'revision', v::text);
  v := screening_v2.whatsapp_knowledge_restore(j, r2, _wk.ver(j) - 1, _wk.ta(1), _wk.at(0, 9));
  perform _wk.ok(s, 'version_conflict', _wk.st(v) = 'version_conflict' and (v ->> 'version')::integer = _wk.ver(j), v::text);
  v := screening_v2.whatsapp_knowledge_restore(gen_random_uuid(), r2, 1, _wk.ta(1), _wk.at(0, 9));
  perform _wk.ok(s, 'missing_item', _wk.st(v) = 'not_found' and v ->> 'what' = 'item', v::text);
  -- A revision whose job is now archived.
  update screening_v2.ashby_job_mappings set archived_at = _wk.at(0), status = 'paused' where id = _wk.k('A');
  v := screening_v2.whatsapp_knowledge_restore(j, r2, _wk.ver(j), _wk.ta(1), _wk.at(0, 9));
  perform _wk.ok(s, 'archived_job', _wk.st(v) = 'not_found' and v ->> 'what' = 'job', v::text);
  update screening_v2.ashby_job_mappings set archived_at = null, status = 'enabled' where id = _wk.k('A');
  perform _wk.ok(s, 'never_settings_after', (select row_to_json(x)::text from screening_v2.whatsapp_knowledge_settings x) = before);
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- settings
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'settings'; v jsonb;
begin
  -- 40. Admin only, every field (ta_access included).
  for v in select screening_v2.whatsapp_knowledge_settings_write(true, false, null, x, 1, _wk.ta(2), role, _wk.at(0, 1))
             from (values ('interviewer', true), ('interviewer', false), ('viewer', true), (null, true)) a(role, x) loop
    perform _wk.ok(s, 'admin_only', _wk.st(v) = 'forbidden' and v ->> 'needs' = 'admin', v::text);
  end loop;
  perform _wk.ok(s, 'admin_only_unchanged', _wk.sver() = 1 and not exists (select 1 from screening_v2.whatsapp_knowledge_events));
  perform _wk.ok(s, 'invalid_null_boolean', _wk.st(screening_v2.whatsapp_knowledge_settings_write(true, null, null, false, 1, _wk.ta(1), 'admin', _wk.at(0))) = 'invalid_request');
  -- 41. Compare-and-set; a missing row needs expected version 0.
  v := screening_v2.whatsapp_knowledge_settings_write(true, false, null, false, 7, _wk.ta(1), 'admin', _wk.at(0, 1));
  perform _wk.ok(s, 'cas_stale', _wk.st(v) = 'version_conflict' and (v ->> 'version')::integer = 1, v::text);
  delete from screening_v2.whatsapp_knowledge_settings;
  v := screening_v2.whatsapp_knowledge_settings_write(true, false, null, false, 1, _wk.ta(1), 'admin', _wk.at(0, 2));
  perform _wk.ok(s, 'cas_missing_row', _wk.st(v) = 'version_conflict' and (v ->> 'version')::integer = 0, v::text);
  v := screening_v2.whatsapp_knowledge_settings_write(false, false, null, false, 0, _wk.ta(1), 'admin', _wk.at(0, 3));
  perform _wk.ok(s, 'cas_first_write', _wk.st(v) = 'ok' and (v -> 'settings' ->> 'version')::integer = 1
                 and v -> 'settings' ->> 'updated_by_name' = 'Asha', v::text);
  perform _wk.ok(s, 'first_write_no_events', not exists (select 1 from screening_v2.whatsapp_knowledge_events));
  -- 42. The website.
  for v in select screening_v2.whatsapp_knowledge_settings_write(false, false, x, false, 1, _wk.ta(1), 'admin', _wk.at(0, 4))
             from unnest(array['http://careers.example-hiring.test', 'https://careers.example hiring.test',
                               'https://careers.example-hiring.test/' || repeat('a', 170), 'https://localhost/jobs',
                               'careers.example-hiring.test', 'https://careers.example-hiring.test/jobs?x=1',
                               'javascript:alert(1)', 'https://user@careers.example-hiring.test']) x loop
    perform _wk.ok(s, 'website_rules', _wk.st(v) = 'invalid_request' and v ->> 'field' = 'website', v::text);
  end loop;
  perform _wk.ok(s, 'website_201', char_length('https://careers.example-hiring.test/' || repeat('a', 170)) > 200);
  v := screening_v2.whatsapp_knowledge_settings_write(false, false, '  HTTPS://WWW.Example-Hiring.TEST/Jobs  ', false, 1,
                                                       _wk.ta(1), 'admin', _wk.at(0, 5));
  perform _wk.ok(s, 'website_accepted', _wk.st(v) = 'ok'
                 and v -> 'settings' ->> 'website' = 'https://www.example-hiring.test/Jobs'
                 and (select website from screening_v2.whatsapp_knowledge_settings) = 'https://www.example-hiring.test/Jobs', v::text);
  v := screening_v2.whatsapp_knowledge_settings_write(false, false, 'https://www.example-hiring.test/jobs', false, 2,
                                                       _wk.ta(1), 'admin', _wk.at(0, 6));
  perform _wk.ok(s, 'website_lower_case_host', v -> 'settings' ->> 'website' = 'https://www.example-hiring.test/jobs', v::text);
  begin
    update screening_v2.whatsapp_knowledge_settings set website = 'https://Careers.example-hiring.test';
    perform _wk.ok(s, 'website_table_check', false, 'update passed');
  exception when check_violation then
    perform _wk.ok(s, 'website_table_check', true);
  end;
  -- 43. One event per changed field, codes only.
  delete from screening_v2.whatsapp_knowledge_events;
  v := screening_v2.whatsapp_knowledge_settings_write(true, true, null, true, 3, _wk.ta(1), 'admin', _wk.at(0, 7));
  perform _wk.ok(s, 'events', _wk.st(v) = 'ok' and (select array_agg(action order by action) from screening_v2.whatsapp_knowledge_events)
                 = array['enabled_on', 'pay_on', 'ta_access_on', 'website_cleared'], v::text);
  perform _wk.ok(s, 'events_actor', not exists (select 1 from screening_v2.whatsapp_knowledge_events
                                                 where actor_id is distinct from _wk.ta(1) or at <> _wk.at(0, 7)
                                                    or question_id is not null));
  delete from screening_v2.whatsapp_knowledge_events;
  v := screening_v2.whatsapp_knowledge_settings_write(true, true, 'https://careers.example-hiring.test', true, 4, _wk.ta(1), 'admin', _wk.at(0, 8));
  perform _wk.ok(s, 'events_one_field', (select array_agg(action) from screening_v2.whatsapp_knowledge_events) = array['website_set']);
  delete from screening_v2.whatsapp_knowledge_events;
  v := screening_v2.whatsapp_knowledge_settings_write(false, false, 'https://careers.example-hiring.test', false, 5, _wk.ta(1), 'admin', _wk.at(0, 9));
  perform _wk.ok(s, 'events_off', (select array_agg(action order by action) from screening_v2.whatsapp_knowledge_events)
                 = array['enabled_off', 'pay_off', 'ta_access_off']);
  delete from screening_v2.whatsapp_knowledge_events;
  v := screening_v2.whatsapp_knowledge_settings_write(false, false, 'https://careers.example-hiring.test', false, 6, _wk.ta(1), 'admin', _wk.at(0, 9));
  perform _wk.ok(s, 'events_none_unchanged', _wk.st(v) = 'ok' and (v -> 'settings' ->> 'version')::integer = 7
                 and not exists (select 1 from screening_v2.whatsapp_knowledge_events));
  -- Settings writes never touch items.
  perform _wk.ok(s, 'never_items', not exists (select 1 from screening_v2.whatsapp_knowledge_items)
                 and not exists (select 1 from screening_v2.whatsapp_knowledge_revisions));
  v := screening_v2.whatsapp_knowledge_settings_read();
  perform _wk.ok(s, 'read', _wk.st(v) = 'ok' and v -> 'settings' ->> 'website' = 'https://careers.example-hiring.test'
                 and not (v -> 'settings' ->> 'ta_access')::boolean and (v -> 'settings' ->> 'version')::integer = 7, v::text);
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- read: what the bots get.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'read'; v jsonb; t uuid; tn uuid; inv uuid; lt uuid;
  a_loc uuid; all_loc_c uuid; all_loc_b uuid; a_tim uuid; a_com uuid; lex uuid; b_c uuid; pay1 uuid; pay2 uuid;
  pay3 uuid; pay4 uuid; call_c uuid; int_l uuid; d uuid; cnt integer; chars integer;
begin
  t := _wk.christy(30, _wk.k('A'));
  inv := _wk.lexy(31, _wk.k('A'));
  -- 44. Christy on job A: christy and both items, this job and all jobs, in the defined order.
  a_com := _wk.new_live('both', _wk.k('A'), 'company', 'We teach working professionals.', null, _wk.at(0, 1));
  all_loc_b := _wk.new_live('both', null, 'location', 'All offices are near a metro station.', null, _wk.at(0, 2));
  all_loc_c := _wk.new_live('christy', null, 'location', 'The call is from our Pune office.', null, _wk.at(0, 3));
  a_tim := _wk.new_live('christy', _wk.k('A'), 'timings', 'The shift is 10 to 7.', 'When is the shift?', _wk.at(0, 4));
  a_loc := _wk.new_live('christy', _wk.k('A'), 'location', 'The office is in Baner, Pune.', null, _wk.at(0, 5));
  lex := _wk.new_live('lexy', _wk.k('A'), 'other', 'Bring a laptop.', null, _wk.at(0, 6));
  b_c := _wk.new_live('christy', _wk.k('B'), 'other', 'Job B only.', null, _wk.at(0, 7));
  call_c := _wk.new_live('christy', _wk.k('A'), 'the_call', 'The call takes ten minutes.', null, _wk.at(0, 8));
  int_l := _wk.new_live('lexy', null, 'the_interview', 'The mock call takes twenty minutes.', null, _wk.at(0, 9));
  d := _wk.new('christy', _wk.k('A'), 'location', 'A draft never reaches the bot.');
  pay1 := _wk.new_live('christy', _wk.k('A'), 'pay', 'Fixed pay for this job is shared on the call.', null, _wk.at(0, 10));
  v := screening_v2.whatsapp_knowledge_for_thread(t);
  perform _wk.ok(s, 'order_and_scope', _wk.ids(v) = array[a_loc, all_loc_c, all_loc_b, a_tim, call_c, a_com], v::text);
  perform _wk.ok(s, 'item_shape', v -> 'items' -> 3 = jsonb_build_object('id', a_tim, 'heading', 'timings', 'kind', 'qa',
                   'question', 'When is the shift?', 'text', 'The shift is 10 to 7.', 'is_pay', false)
                 and v -> 'items' -> 0 ->> 'kind' = 'note' and v -> 'items' -> 0 -> 'question' = 'null'::jsonb, v::text);
  -- The live copy is read, not the working copy.
  perform _wk.save(a_loc, 'christy', _wk.k('A'), 'location', null, 'An unsaved-to-live change.', _wk.ver(a_loc));
  perform _wk.ok(s, 'reads_live_copy', screening_v2.whatsapp_knowledge_for_thread(t) -> 'items' -> 0 ->> 'text'
                 = 'The office is in Baner, Pune.');
  -- A thread with no job mapping: all-jobs items only.
  tn := _wk.christy(32, null);
  perform _wk.ok(s, 'no_job_all_jobs_only', _wk.ids(screening_v2.whatsapp_knowledge_for_thread(tn)) = array[all_loc_c, all_loc_b]);
  -- 45. Lexy: lexy and both items, never 'The phone call'.
  v := screening_v2.whatsapp_knowledge_for_invite(inv);
  perform _wk.ok(s, 'lexy_scope', _wk.ids(v) = array[all_loc_b, int_l, a_com, lex]
                 and (v ->> 'job_mapping_id')::uuid = _wk.k('A'), v::text);
  perform _wk.ok(s, 'lexy_no_call', not (v::text like '%the_call%'));
  perform _wk.ok(s, 'invite_missing', _wk.st(screening_v2.whatsapp_knowledge_for_invite(gen_random_uuid())) = 'not_found');
  -- 49. A Lexy thread is not Christy's.
  lt := _wk.lexy_thread(inv);
  perform _wk.ok(s, 'lexy_thread_not_christy', _wk.st(screening_v2.whatsapp_knowledge_for_thread(lt)) = 'not_found');
  perform _wk.ok(s, 'thread_missing', _wk.st(screening_v2.whatsapp_knowledge_for_thread(gen_random_uuid())) = 'not_found');
  -- 46. Pay items only while pay is allowed; at most 3, first in order, first in the list.
  perform _wk.ok(s, 'pay_needs_allowed', not (screening_v2.whatsapp_knowledge_for_thread(t) -> 'items' @> '[{"is_pay": true}]'::jsonb));
  perform _wk.set(true, true, 'https://careers.example-hiring.test', false);
  pay2 := _wk.new_live('both', null, 'pay', 'Pay is shared on the call.', null, _wk.at(0, 11));
  pay3 := _wk.new_live('christy', null, 'pay', 'Incentives are explained on the call.', null, _wk.at(0, 12));
  pay4 := _wk.new_live('christy', null, 'pay', 'A fourth pay note.', null, _wk.at(0, 13));
  v := screening_v2.whatsapp_knowledge_for_thread(t);
  perform _wk.ok(s, 'pay_allowed', (v ->> 'pay_allowed')::boolean and v ->> 'website' = 'https://careers.example-hiring.test'
                 and _wk.ids(v) = array[pay1, pay4, pay3, a_loc, all_loc_c, all_loc_b, a_tim, call_c, a_com]
                 and (v -> 'items' -> 0 ->> 'is_pay')::boolean and (v -> 'items' -> 2 ->> 'is_pay')::boolean
                 and not (v -> 'items' -> 3 ->> 'is_pay')::boolean, v::text);
  v := screening_v2.whatsapp_knowledge_for_invite(inv);
  perform _wk.ok(s, 'pay_lexy', _wk.ids(v) = array[pay2, all_loc_b, int_l, a_com, lex], v::text);
  -- 48. A draft is never read.
  perform _wk.ok(s, 'drafts_never_live', not (_wk.ids(screening_v2.whatsapp_knowledge_for_thread(t)) @> array[d])
                 and not (_wk.ids(screening_v2.whatsapp_knowledge_for_invite(inv)) @> array[d]));
  perform _wk.wipe();
  -- 47. With 45 live non-pay items (possible only by direct writes) the read stops at 40, newest first.
  perform _wk.raw_live('christy', _wk.k('A'), 'other', 'Short fact ' || g, _wk.at(0, g)) from generate_series(1, 45) g;
  v := screening_v2.whatsapp_knowledge_for_thread(t);
  select count(*), sum(char_length(e ->> 'text') + char_length(coalesce(e ->> 'question', '')))
    into cnt, chars from jsonb_array_elements(v -> 'items') e;
  perform _wk.ok(s, 'cap_40_8000', cnt = 40 and chars <= 8000 and v -> 'items' -> 0 ->> 'text' = 'Short fact 45', cnt || ' ' || chars);
  -- And by characters: one short item and ten of 1,000 give 8 (the 8th of 1,000 and every later one left out).
  perform _wk.wipe();
  perform _wk.raw_live('christy', _wk.k('A'), 'other', repeat(chr(96 + g), 1000), _wk.at(0, g)) from generate_series(1, 10) g;
  perform _wk.raw_live('christy', _wk.k('A'), 'company', 'Short.', _wk.at(0, 20));
  v := screening_v2.whatsapp_knowledge_for_thread(t);
  select count(*), sum(char_length(e ->> 'text')) into cnt, chars from jsonb_array_elements(v -> 'items') e;
  perform _wk.ok(s, 'cap_chars', cnt = 8 and chars = 7006 and v -> 'items' -> 0 ->> 'text' = 'Short.', cnt || ' ' || chars);
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- try: Try it's read, and no read writes.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'try'; v jsonb; live_i uuid; draft_i uuid; t uuid; inv uuid; before text;
begin
  live_i := _wk.new_live('christy', _wk.k('A'), 'location', 'The office is in Baner, Pune.');
  perform _wk.save(live_i, 'christy', _wk.k('A'), 'location', null, 'The office is in Kharadi, Pune.', _wk.ver(live_i));
  draft_i := _wk.new('both', null, 'company', 'We teach working professionals.');
  perform _wk.set(false, false, null, false);
  -- 50. Drafts: the working copies of draft and live items; live: the live copies only. Both ignore 'enabled'.
  v := screening_v2.whatsapp_knowledge_try_items('christy', _wk.k('A'), true);
  perform _wk.ok(s, 'drafts_and_live', _wk.st(v) = 'ok' and not (v ->> 'enabled')::boolean
                 and _wk.ids(v) = array[live_i, draft_i]
                 and v -> 'items' -> 0 ->> 'text' = 'The office is in Kharadi, Pune.'
                 and v -> 'job' = jsonb_build_object('title', 'Sales Associate Pune',
                                                     'description', 'Sell courses over the phone from the office.'), v::text);
  v := screening_v2.whatsapp_knowledge_try_items('christy', _wk.k('A'), false);
  perform _wk.ok(s, 'live_only', _wk.ids(v) = array[live_i] and v -> 'items' -> 0 ->> 'text' = 'The office is in Baner, Pune.', v::text);
  v := screening_v2.whatsapp_knowledge_try_items('lexy', null, true);
  perform _wk.ok(s, 'lexy_no_job', _wk.ids(v) = array[draft_i] and v -> 'job' = '{"title": null, "description": ""}'::jsonb, v::text);
  perform _wk.ok(s, 'invalid_bot', _wk.st(screening_v2.whatsapp_knowledge_try_items('both', null, true)) = 'invalid_request'
                 and _wk.st(screening_v2.whatsapp_knowledge_try_items(null, null, true)) = 'invalid_request');
  v := screening_v2.whatsapp_knowledge_try_items('christy', gen_random_uuid(), true);
  perform _wk.ok(s, 'job_missing', _wk.st(v) = 'not_found' and v ->> 'what' = 'job', v::text);
  -- An archived job can still be tried (its live items stay live for its threads).
  perform _wk.ok(s, 'archived_job_ok', _wk.st(screening_v2.whatsapp_knowledge_try_items('christy', _wk.k('Z'), true)) = 'ok');
  -- Pay drafts only while pay is allowed.
  perform _wk.new('christy', _wk.k('A'), 'pay', 'A pay draft.');
  perform _wk.ok(s, 'pay_draft_hidden', jsonb_array_length(screening_v2.whatsapp_knowledge_try_items('christy', _wk.k('A'), true) -> 'items') = 2);
  -- 51. No read writes a row (every read below, then the same row versions in every table).
  t := _wk.christy(40, _wk.k('A'));
  inv := _wk.lexy(41, _wk.k('A'));
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at)
  values (t, 'christy', _wk.k('A'), 'salary', _wk.at(0, -5));
  before := _wk.fingerprint();
  perform screening_v2.whatsapp_knowledge_try_items('christy', _wk.k('A'), true);
  perform screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('A'), false);
  perform screening_v2.whatsapp_knowledge_for_thread(t);
  perform screening_v2.whatsapp_knowledge_for_invite(inv);
  perform screening_v2.whatsapp_knowledge_list(null, null, true);
  perform screening_v2.whatsapp_knowledge_history(null, null, 50);
  perform screening_v2.whatsapp_knowledge_overview(_wk.at(0));
  perform screening_v2.whatsapp_knowledge_questions(null, null, _wk.at(-30));
  perform screening_v2.whatsapp_knowledge_settings_read();
  perform _wk.ok(s, 'no_writes', before = _wk.fingerprint());
  perform _wk.ok(s, 'reads_are_stable', not exists (
                   select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
                    where ns.nspname = 'screening_v2'
                      and p.proname in ('whatsapp_knowledge_try_items', 'whatsapp_knowledge_for_thread',
                                        'whatsapp_knowledge_for_invite', 'whatsapp_knowledge_list',
                                        'whatsapp_knowledge_history', 'whatsapp_knowledge_overview',
                                        'whatsapp_knowledge_questions', 'whatsapp_knowledge_settings_read',
                                        'whatsapp_knowledge_item_json')
                      and p.provolatile <> 's'));
  delete from screening_v2.whatsapp_open_questions where thread_id = t;
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- questions (Teach) and words.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'questions'; v jsonb; g jsonb; t1 uuid; t2 uuid; t3 uuid; li uuid; q uuid; m uuid;
begin
  delete from screening_v2.whatsapp_open_questions;
  t1 := _wk.christy(50, _wk.k('A'));
  t2 := _wk.christy(51, _wk.k('B'));
  li := _wk.lexy(52, _wk.k('A'));
  t3 := _wk.lexy_thread(li);
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at) values
    (t1, 'christy', _wk.k('A'), 'salary', _wk.at(0, -50)),
    (t1, 'christy', _wk.k('A'), 'salary', _wk.at(0, -40)),
    (t3, 'lexy', _wk.k('A'), 'salary', _wk.at(0, -30)),
    (t2, 'christy', _wk.k('B'), 'location', _wk.at(0, -20)),
    (t2, 'christy', _wk.k('B'), 'location', _wk.at(0, -19)),
    (t2, 'christy', _wk.k('B'), 'location', _wk.at(0, -18)),
    (t3, 'lexy', _wk.k('A'), 'booking', _wk.at(0, -10)),
    -- resolved, and too old: never listed.
    (t1, 'christy', _wk.k('A'), 'company', _wk.at(0, -5)),
    (t1, 'christy', _wk.k('A'), 'work_hours', _wk.at(-40));
  update screening_v2.whatsapp_open_questions set resolved_at = _wk.at(0), resolution = 'dismissed' where topic = 'company';
  -- 52. Groups: most candidates first, then count, then topic.
  v := screening_v2.whatsapp_knowledge_questions(null, null, _wk.at(-30));
  perform _wk.ok(s, 'groups_counts', _wk.st(v) = 'ok' and (v ->> 'total')::integer = 7
                 and (v ->> 'since')::timestamptz = _wk.at(-30)
                 and (select array_agg(e ->> 'topic' order by n) from jsonb_array_elements(v -> 'groups') with ordinality a(e, n))
                     = array['salary', 'location', 'booking'], v::text);
  g := v -> 'groups' -> 0;
  perform _wk.ok(s, 'group_salary', (g ->> 'count')::integer = 3 and (g ->> 'candidates')::integer = 2
                 and (g ->> 'christy')::integer = 2 and (g ->> 'lexy')::integer = 1 and g ->> 'heading' = 'pay'
                 and (g ->> 'last_at')::timestamptz = _wk.at(0, -30)
                 and jsonb_array_length(g -> 'questions') = 3
                 and g -> 'questions' -> 0 ->> 'bot' = 'lexy'
                 and g -> 'questions' -> 0 ->> 'job_title' = 'Sales Associate Pune', g::text);
  g := v -> 'groups' -> 1;
  perform _wk.ok(s, 'group_location', (g ->> 'count')::integer = 3 and (g ->> 'candidates')::integer = 1
                 and g ->> 'heading' = 'location' and g -> 'questions' -> 0 ->> 'job_title' = 'Inside Sales Associate', g::text);
  perform _wk.ok(s, 'group_booking_heading', v -> 'groups' -> 2 ->> 'heading' = 'the_interview');
  perform _wk.ok(s, 'bot_filter', (screening_v2.whatsapp_knowledge_questions('lexy', null, _wk.at(-30)) ->> 'total')::integer = 2);
  perform _wk.ok(s, 'job_filter', (screening_v2.whatsapp_knowledge_questions(null, _wk.k('B'), _wk.at(-30)) ->> 'total')::integer = 3);
  perform _wk.ok(s, 'since_filter', (screening_v2.whatsapp_knowledge_questions(null, null, _wk.at(-50)) ->> 'total')::integer = 8);
  perform _wk.ok(s, 'empty', screening_v2.whatsapp_knowledge_questions(null, null, _wk.at(5))
                 = jsonb_build_object('status', 'ok', 'since', _wk.at(5), 'total', 0, 'groups', '[]'::jsonb));
  perform _wk.ok(s, 'invalid', _wk.st(screening_v2.whatsapp_knowledge_questions('both', null, _wk.at(-30))) = 'invalid_request'
                 and _wk.st(screening_v2.whatsapp_knowledge_questions(null, null, null)) = 'invalid_request');
  -- At most 20 questions per group, newest first.
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at)
  select t1, 'christy', _wk.k('A'), 'process', _wk.at(0, -100 + x) from generate_series(1, 25) x;
  v := screening_v2.whatsapp_knowledge_questions(null, null, _wk.at(-30));
  g := (select e from jsonb_array_elements(v -> 'groups') e where e ->> 'topic' = 'process');
  perform _wk.ok(s, 'newest_20', (g ->> 'count')::integer = 25 and jsonb_array_length(g -> 'questions') = 20
                 and (g -> 'questions' -> 0 ->> 'created_at')::timestamptz = _wk.at(0, -75)
                 and g ->> 'heading' = 'after', g::text);
  -- 53. No thread id, candidate id or words anywhere in the answer.
  perform _wk.ok(s, 'no_ids_no_words', v::text not like '%"thread_id"%' and v::text not like '%"candidate_id"%'
                 and v::text not like '%"text"%' and v::text not like '%"chat_message_id"%', v::text);

  -- 54. One question's words: the candidate's name, an email, a link and a long number are masked.
  t1 := _wk.christy(55, _wk.k('A'), 'Kavya Rao-Iyer');
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (t1, 'in', 'text', 'Hi, I am kavya RAO. Is the salary fixed? Mail kavya.r@example.test or see '
          || 'https://jobs.example.test/a?b=1 and www.example.test, my number 98765-43210, pin 411045, '
          || 'room 12, Iyer road, Kavyashree', _wk.at(0, -3))
  returning id into m;
  insert into screening_v2.whatsapp_open_questions (thread_id, chat_message_id, bot, job_mapping_id, topic, created_at)
  values (t1, m, 'christy', _wk.k('A'), 'salary', _wk.at(0, -2)) returning id into q;
  delete from screening_v2.whatsapp_knowledge_events;
  v := screening_v2.whatsapp_knowledge_question_words(q, _wk.ta(2), _wk.at(0, 1));
  perform _wk.ok('words', 'masked', _wk.st(v) = 'ok' and v ->> 'text' =
                   'Hi, I am [name] [name]. Is the salary fixed? Mail [email] or see [link] and [link], my number '
                   || '[number], pin [number], room 12, [name] road, [name]shree', v::text);
  perform _wk.ok('words', 'shape', (v ->> 'id')::uuid = q and v ->> 'bot' = 'christy' and v ->> 'topic' = 'salary'
                 and v ->> 'heading' = 'pay' and v ->> 'job_title' = 'Sales Associate Pune'
                 and (v ->> 'created_at')::timestamptz = _wk.at(0, -2)
                 and v::text not like '%thread%' and v::text not like '%candidate%', v::text);
  perform _wk.ok('words', 'audited', (select count(*) from screening_v2.whatsapp_knowledge_events
                                       where action = 'question_read' and question_id = q and actor_id = _wk.ta(2)
                                         and at = _wk.at(0, 1)) = 1
                 and (select count(*) from screening_v2.whatsapp_knowledge_events) = 1);
  -- Cut to 1,000 characters; a question without words answers text null (and is still audited).
  update screening_v2.whatsapp_chat_messages set body = repeat('a ', 900) where id = m;
  perform _wk.ok('words', 'cut_1000', char_length(screening_v2.whatsapp_knowledge_question_words(q, _wk.ta(2), _wk.at(0, 2)) ->> 'text') = 1000);
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at)
  values (t1, 'christy', _wk.k('A'), 'other', _wk.at(0, -2)) returning id into q;
  v := screening_v2.whatsapp_knowledge_question_words(q, _wk.ta(2), _wk.at(0, 3));
  perform _wk.ok('words', 'no_words', _wk.st(v) = 'ok' and v -> 'text' = 'null'::jsonb
                 and (select count(*) from screening_v2.whatsapp_knowledge_events) = 3, v::text);
  v := screening_v2.whatsapp_knowledge_question_words(gen_random_uuid(), _wk.ta(2), _wk.at(0, 3));
  perform _wk.ok('words', 'missing', _wk.st(v) = 'not_found' and (select count(*) from screening_v2.whatsapp_knowledge_events) = 3, v::text);
  perform _wk.ok('words', 'invalid_actor', _wk.st(screening_v2.whatsapp_knowledge_question_words(q, null, _wk.at(0))) = 'invalid_request');
  delete from screening_v2.whatsapp_open_questions;
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- history
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'history'; v jsonb; i uuid; j uuid; r uuid; cur text; seen uuid[] := array[]::uuid[];
  pages integer := 0; row_j jsonb; cnt integer;
begin
  i := _wk.new('christy', _wk.k('A'), 'location', 'Text one.', null, _wk.at(1, 1));
  perform _wk.save(i, 'christy', _wk.k('A'), 'location', 'Where?', 'Text two.', 1, _wk.ta(2), _wk.at(1, 2));
  perform _wk.live(i, 'admin', _wk.at(1, 3));
  perform _wk.save(i, 'christy', _wk.k('A'), 'location', 'Where?', 'Text three.', _wk.ver(i), _wk.ta(1), _wk.at(1, 4));
  perform screening_v2.whatsapp_knowledge_archive(i, _wk.ver(i), _wk.ta(1), 'admin', _wk.at(1, 5));
  r := (select id from screening_v2.whatsapp_knowledge_revisions where item_id = i and action = 'create');
  perform screening_v2.whatsapp_knowledge_restore(i, r, _wk.ver(i), _wk.ta(2), _wk.at(1, 6));
  j := _wk.new('lexy', null, 'other', 'Another item.', null, _wk.at(1, 7));
  -- 55. Each revision carries the previous text of the same item.
  v := screening_v2.whatsapp_knowledge_history(i, null, 50);
  perform _wk.ok(s, 'item_rows', _wk.st(v) = 'ok' and jsonb_array_length(v -> 'items') = 6
                 and v -> 'next_cursor' = 'null'::jsonb
                 and (select array_agg(e ->> 'action' order by n) from jsonb_array_elements(v -> 'items') with ordinality a(e, n))
                     = array['restore', 'archive', 'edit', 'make_live', 'edit', 'create'], v::text);
  perform _wk.ok(s, 'previous_text',
                 (select array_agg(coalesce(e -> 'previous' ->> 'body', '-') order by n)
                    from jsonb_array_elements(v -> 'items') with ordinality a(e, n))
                 = array['Text three.', 'Text three.', 'Text two.', 'Text two.', 'Text one.', '-'], v::text);
  perform _wk.ok(s, 'previous_question', v -> 'items' -> 4 -> 'previous' = '{"question": null, "body": "Text one."}'::jsonb
                 and v -> 'items' -> 3 -> 'previous' = '{"question": "Where?", "body": "Text two."}'::jsonb
                 and v -> 'items' -> 5 -> 'previous' = 'null'::jsonb, v::text);
  row_j := v -> 'items' -> 0;
  perform _wk.ok(s, 'row_shape', (row_j ->> 'restored_from')::uuid = r and row_j ->> 'actor_name' = 'Ravi'
                 and row_j ->> 'status' = 'draft' and row_j ->> 'body' = 'Text one.' and (row_j ->> 'item_version')::integer = 6
                 and row_j ->> 'job_title' = 'Sales Associate Pune' and (row_j ->> 'at')::timestamptz = _wk.at(1, 6)
                 and row_j ->> 'bot' = 'christy' and row_j ->> 'heading' = 'location'
                 and (row_j ->> 'item_id')::uuid = i, row_j::text);
  -- Every item, newest first; cursor paging with 2 a page returns every row once.
  v := screening_v2.whatsapp_knowledge_history(null, null, 50);
  perform _wk.ok(s, 'all_items', jsonb_array_length(v -> 'items') = 7 and (v -> 'items' -> 0 ->> 'item_id')::uuid = j, v::text);
  cur := null;
  loop
    v := screening_v2.whatsapp_knowledge_history(null, cur, 2);
    pages := pages + 1;
    for row_j in select x from jsonb_array_elements(v -> 'items') x loop
      perform _wk.ok(s, 'cursor_once', not ((row_j ->> 'id')::uuid = any (seen)), row_j::text);
      seen := seen || (row_j ->> 'id')::uuid;
    end loop;
    cur := v ->> 'next_cursor';
    exit when cur is null or pages > 10;
  end loop;
  perform _wk.ok(s, 'cursor_paging', cardinality(seen) = 7 and pages = 4, cardinality(seen) || ' rows, ' || pages || ' pages');
  perform _wk.ok(s, 'bad_cursor', _wk.st(screening_v2.whatsapp_knowledge_history(null, 'nope', 2)) = 'invalid_request');
  select jsonb_array_length(screening_v2.whatsapp_knowledge_history(null, null, 500) -> 'items') into cnt;
  perform _wk.ok(s, 'limit_clamped', cnt = 7);
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- overview and list (the page reads).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'overview'; v jsonb; a uuid; b uuid; al uuid; ar uuid; dr uuid; t uuid; ids uuid[];
begin
  a := _wk.new_live('christy', _wk.k('A'), 'location', 'The office is in Baner.');      -- 23 characters
  al := _wk.new_live('both', null, 'company', 'We teach.', 'Who are you?');               -- 9 + 12
  b := _wk.new_live('lexy', _wk.k('B'), 'other', 'Bring a laptop.');                     -- 15
  perform _wk.new_live('christy', _wk.k('A'), 'pay', 'Pay is shared on the call.');
  perform _wk.save(a, 'christy', _wk.k('A'), 'location', null, 'The office is in Kharadi.', _wk.ver(a));
  dr := _wk.new('christy', null, 'other', 'A draft.');
  ar := _wk.new('christy', null, 'other', 'Archived.');
  perform screening_v2.whatsapp_knowledge_archive(ar, _wk.ver(ar), _wk.ta(1), 'admin', _wk.at(0, 1));
  t := _wk.christy(60, _wk.k('A'));
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at) values
    (t, 'christy', _wk.k('A'), 'salary', _wk.at(0, -60)), (t, 'christy', _wk.k('A'), 'salary', _wk.at(-31));
  v := screening_v2.whatsapp_knowledge_overview(_wk.at(0));
  perform _wk.ok(s, 'status_settings', _wk.st(v) = 'ok' and (v -> 'settings' ->> 'enabled')::boolean
                 and (v -> 'settings' ->> 'version')::integer = 1 and not (v -> 'settings' ->> 'ta_access')::boolean, v::text);
  perform _wk.ok(s, 'counts', v -> 'counts' = '{"draft": 1, "live": 4, "live_with_changes": 1, "archived": 1}'::jsonb, v::text);
  perform _wk.ok(s, 'jobs', v -> 'jobs' @> jsonb_build_array(jsonb_build_object('id', _wk.k('A'), 'name', 'Sales Associate Pune', 'status', 'enabled'))
                 and v -> 'jobs' @> jsonb_build_array(jsonb_build_object('id', _wk.k('B'), 'name', 'Inside Sales Associate', 'status', 'enabled'))
                 and not ((v -> 'jobs')::text like '%' || _wk.k('Z')::text || '%'), v::text);
  perform _wk.ok(s, 'pools', v -> 'pools' @> jsonb_build_array(
                   jsonb_build_object('bot', 'christy', 'job_mapping_id', null, 'items', 1, 'chars', 21),
                   jsonb_build_object('bot', 'christy', 'job_mapping_id', _wk.k('A'), 'items', 2, 'chars', 44),
                   jsonb_build_object('bot', 'lexy', 'job_mapping_id', _wk.k('B'), 'items', 2, 'chars', 36))
                 and not ((v -> 'pools')::text like '%' || _wk.k('Z')::text || '%'), v::text);
  perform _wk.ok(s, 'open_questions_30_days', (v ->> 'open_questions')::integer >= 1
                 and (v ->> 'open_questions')::integer = (select count(*) from screening_v2.whatsapp_open_questions
                                                           where resolved_at is null and created_at >= _wk.at(-30)), v::text);
  perform _wk.ok(s, 'invalid', _wk.st(screening_v2.whatsapp_knowledge_overview(null)) = 'invalid_request');
  -- list: heading order, archived only when asked, bot and job filters (working or live copy).
  v := screening_v2.whatsapp_knowledge_list(null, null, false);
  perform _wk.ok('list', 'default', _wk.st(v) = 'ok' and (v ->> 'total')::integer = 5
                 and (v -> 'items' -> 0 ->> 'heading') = 'pay' and not (_wk.ids(v) @> array[ar]), v::text);
  perform _wk.ok('list', 'archived', (screening_v2.whatsapp_knowledge_list(null, null, true) ->> 'total')::integer = 6);
  ids := _wk.ids(screening_v2.whatsapp_knowledge_list('lexy', null, false));
  perform _wk.ok('list', 'bot_filter', ids @> array[al, b] and not (ids @> array[a]) and cardinality(ids) = 2, ids::text);
  ids := _wk.ids(screening_v2.whatsapp_knowledge_list(null, _wk.k('B'), false));
  perform _wk.ok('list', 'job_filter', ids @> array[al, b, dr] and not (ids @> array[a]) and cardinality(ids) = 3, ids::text);
  -- An item moved from all jobs to job A in its working copy still lists for job B (its live copy is all jobs).
  perform _wk.save(al, 'both', _wk.k('A'), 'company', 'Who are you?', 'We teach.', _wk.ver(al));
  ids := _wk.ids(screening_v2.whatsapp_knowledge_list(null, _wk.k('B'), false));
  perform _wk.ok('list', 'job_filter_live_copy', ids @> array[al], ids::text);
  v := screening_v2.whatsapp_knowledge_list(null, null, false);
  perform _wk.ok('list', 'item_json', (select e from jsonb_array_elements(v -> 'items') e where (e ->> 'id')::uuid = a)
                 = screening_v2.whatsapp_knowledge_item_json(a), v::text);
  perform _wk.ok('list', 'invalid', _wk.st(screening_v2.whatsapp_knowledge_list('both', null, false)) = 'invalid_request');
  delete from screening_v2.whatsapp_open_questions where thread_id = t;
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- scope: an edit to the WORKING copy never moves what the bots read. The bots and Try it (live) follow the
-- live job, the live bot and the live heading until the item is made live again.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'scope'; ta uuid; tb uuid; ia uuid; ib uuid; x uuid; v jsonb; e record; n integer := 0;
begin
  -- Pay allowed: a working copy moved to Pay would show up as a pay item if a read used it.
  perform _wk.set(true, true, 'https://careers.example-hiring.test', false);
  ta := _wk.christy(70, _wk.k('A'));
  tb := _wk.christy(71, _wk.k('B'));
  ia := _wk.lexy(72, _wk.k('A'));
  ib := _wk.lexy(73, _wk.k('B'));
  x := _wk.new_live('christy', _wk.k('A'), 'location', 'The office is in Baner, Pune.');
  for e in select * from (values
             ('to_other_job', 'christy', _wk.k('B'), 'location'),
             ('to_all_jobs', 'christy', null::uuid, 'location'),
             ('to_other_bot', 'lexy', _wk.k('A'), 'location'),
             ('to_both_bots_all_jobs', 'both', null::uuid, 'location'),
             ('to_pay', 'christy', _wk.k('A'), 'pay'),
             ('to_other_bot_job_pay', 'lexy', _wk.k('B'), 'pay'),
             ('to_everything', 'both', null::uuid, 'pay')) a(nm, bot, job, heading) loop
    n := n + 1;
    v := _wk.save(x, e.bot, e.job, e.heading, null, 'Working copy ' || n || ', never made live.', _wk.ver(x));
    perform _wk.ok(s, e.nm || '_saved', _wk.st(v) = 'ok' and (v -> 'item' ->> 'has_changes')::boolean, v::text);
    -- Christy on the live job still reads the LIVE copy: same text, same heading, not pay.
    v := screening_v2.whatsapp_knowledge_for_thread(ta);
    perform _wk.ok(s, e.nm || '_thread_live_job', _wk.ids(v) = array[x]
                   and v -> 'items' -> 0 ->> 'text' = 'The office is in Baner, Pune.'
                   and v -> 'items' -> 0 ->> 'heading' = 'location'
                   and not (v -> 'items' -> 0 ->> 'is_pay')::boolean
                   and not (v -> 'items' @> '[{"is_pay": true}]'::jsonb), v::text);
    -- Nobody else gets it: Christy on another job, Lexy on either job.
    v := screening_v2.whatsapp_knowledge_for_thread(tb);
    perform _wk.ok(s, e.nm || '_thread_other_job', v -> 'items' = '[]'::jsonb, v::text);
    v := screening_v2.whatsapp_knowledge_for_invite(ia);
    perform _wk.ok(s, e.nm || '_invite_live_job', v -> 'items' = '[]'::jsonb, v::text);
    v := screening_v2.whatsapp_knowledge_for_invite(ib);
    perform _wk.ok(s, e.nm || '_invite_other_job', v -> 'items' = '[]'::jsonb, v::text);
    -- Try it on the live copies agrees with the bots.
    v := screening_v2.whatsapp_knowledge_try_items('christy', _wk.k('A'), false);
    perform _wk.ok(s, e.nm || '_try_live_job', _wk.ids(v) = array[x]
                   and v -> 'items' -> 0 ->> 'text' = 'The office is in Baner, Pune.'
                   and not (v -> 'items' -> 0 ->> 'is_pay')::boolean, v::text);
    perform _wk.ok(s, e.nm || '_try_elsewhere',
                   screening_v2.whatsapp_knowledge_try_items('christy', _wk.k('B'), false) -> 'items' = '[]'::jsonb
                   and screening_v2.whatsapp_knowledge_try_items('christy', null, false) -> 'items' = '[]'::jsonb
                   and screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('A'), false) -> 'items' = '[]'::jsonb
                   and screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('B'), false) -> 'items' = '[]'::jsonb);
  end loop;
  -- Made live again (by an admin), the reads follow the new live copy: both bots, all jobs, Pay.
  perform _wk.ok(s, 'made_live_moves', _wk.st(_wk.live(x)) = 'ok');
  perform _wk.ok(s, 'made_live_moves_reads',
                 _wk.ids(screening_v2.whatsapp_knowledge_for_thread(tb)) = array[x]
                 and _wk.ids(screening_v2.whatsapp_knowledge_for_invite(ib)) = array[x]
                 and (screening_v2.whatsapp_knowledge_for_invite(ib) -> 'items' -> 0 ->> 'is_pay')::boolean);
  perform _wk.wipe();
  perform _wk.set(true, true, 'https://careers.example-hiring.test', false);
  -- The same for Lexy: a live Lexy item on job A.
  x := _wk.new_live('lexy', _wk.k('A'), 'location', 'The office is in Baner, Pune.');
  n := 0;
  for e in select * from (values
             ('lexy_to_other_job', 'lexy', _wk.k('B'), 'location'),
             ('lexy_to_all_jobs', 'lexy', null::uuid, 'location'),
             ('lexy_to_other_bot', 'christy', _wk.k('A'), 'location'),
             ('lexy_to_pay', 'lexy', _wk.k('A'), 'pay'),
             ('lexy_to_everything', 'both', null::uuid, 'pay')) a(nm, bot, job, heading) loop
    n := n + 1;
    v := _wk.save(x, e.bot, e.job, e.heading, null, 'Lexy working copy ' || n || ', never made live.', _wk.ver(x));
    perform _wk.ok(s, e.nm || '_saved', _wk.st(v) = 'ok', v::text);
    v := screening_v2.whatsapp_knowledge_for_invite(ia);
    perform _wk.ok(s, e.nm || '_invite_live_job', _wk.ids(v) = array[x]
                   and v -> 'items' -> 0 ->> 'text' = 'The office is in Baner, Pune.'
                   and not (v -> 'items' @> '[{"is_pay": true}]'::jsonb), v::text);
    perform _wk.ok(s, e.nm || '_elsewhere',
                   screening_v2.whatsapp_knowledge_for_invite(ib) -> 'items' = '[]'::jsonb
                   and screening_v2.whatsapp_knowledge_for_thread(ta) -> 'items' = '[]'::jsonb
                   and screening_v2.whatsapp_knowledge_for_thread(tb) -> 'items' = '[]'::jsonb
                   and _wk.ids(screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('A'), false)) = array[x]
                   and screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('B'), false) -> 'items' = '[]'::jsonb
                   and screening_v2.whatsapp_knowledge_try_items('christy', _wk.k('A'), false) -> 'items' = '[]'::jsonb);
  end loop;
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- filters: the Pay filter in for_invite, the job filter in try_items.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'filters'; ia uuid; lp uuid; bp uuid; loc uuid; bl uuid; bd uuid; v jsonb;
begin
  ia := _wk.lexy(80, _wk.k('A'));
  -- Pay not allowed (the seeded row): a live Lexy Pay item and a live both-bots Pay item are never read.
  loc := _wk.new_live('lexy', _wk.k('A'), 'location', 'The office is in Baner, Pune.');
  lp := _wk.new_live('lexy', _wk.k('A'), 'pay', 'Fixed pay for this job is shared on the call.');
  bp := _wk.new_live('both', null, 'pay', 'Pay is shared on the call.');
  v := screening_v2.whatsapp_knowledge_for_invite(ia);
  perform _wk.ok(s, 'invite_pay_off', _wk.ids(v) = array[loc] and not (v ->> 'pay_allowed')::boolean
                 and not (v -> 'items' @> '[{"is_pay": true}]'::jsonb), v::text);
  perform _wk.ok(s, 'try_pay_off', _wk.ids(screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('A'), false)) = array[loc]);
  perform _wk.set(true, true, null, false);
  v := screening_v2.whatsapp_knowledge_for_invite(ia);
  perform _wk.ok(s, 'invite_pay_on', _wk.ids(v) = array[lp, bp, loc] and (v -> 'items' -> 0 ->> 'is_pay')::boolean
                 and (v -> 'items' -> 1 ->> 'is_pay')::boolean and not (v -> 'items' -> 2 ->> 'is_pay')::boolean, v::text);
  -- try_items: an item of another job is never in the block, live or draft.
  bl := _wk.new_live('lexy', _wk.k('B'), 'other', 'Job B only, live.');
  bd := _wk.new('lexy', _wk.k('B'), 'other', 'Job B only, draft.');
  perform _wk.ok(s, 'try_other_job_live', not (_wk.ids(screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('A'), false)) && array[bl, bd]));
  perform _wk.ok(s, 'try_other_job_draft', not (_wk.ids(screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('A'), true)) && array[bl, bd]));
  perform _wk.ok(s, 'try_no_job_all_jobs_only', _wk.ids(screening_v2.whatsapp_knowledge_try_items('lexy', null, true)) = array[bp]);
  perform _wk.ok(s, 'try_own_job', _wk.ids(screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('B'), false)) @> array[bl]
                 and _wk.ids(screening_v2.whatsapp_knowledge_try_items('lexy', _wk.k('B'), true)) @> array[bl, bd]);
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- roles: the role is an exact, case-sensitive code. Every other spelling answers forbidden.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'roles'; i uuid; j uuid; r text; v jsonb; sv integer;
begin
  perform _wk.set(true, true, null, true);
  sv := _wk.sver();
  i := _wk.new('christy', _wk.k('A'), 'location', 'The office is in Baner, Pune.');
  j := _wk.new_live('christy', _wk.k('A'), 'timings', 'The shift is 10 to 7.');
  foreach r in array array['ADMIN', ' admin', 'admin ', E'admin\n', E'\tadmin', 'Admin', 'Interviewer', 'interviewer ',
                           'owner', 'service_role', 'authenticated', ''] loop
    v := _wk.live(i, r);
    perform _wk.ok(s, 'make_live_forbidden', _wk.st(v) = 'forbidden', quote_literal(r) || ' ' || v::text);
    v := screening_v2.whatsapp_knowledge_archive(j, _wk.ver(j), _wk.ta(1), r, _wk.at(0, 2));
    perform _wk.ok(s, 'archive_forbidden', _wk.st(v) = 'forbidden', quote_literal(r) || ' ' || v::text);
    v := screening_v2.whatsapp_knowledge_settings_write(false, false, null, false, sv, _wk.ta(1), r, _wk.at(0, 2));
    perform _wk.ok(s, 'settings_write_forbidden', _wk.st(v) = 'forbidden' and v ->> 'needs' = 'admin',
                   quote_literal(r) || ' ' || v::text);
  end loop;
  perform _wk.ok(s, 'nothing_changed', (_wk.item(i)).status = 'draft' and (_wk.item(j)).status = 'live'
                 and _wk.sver() = sv and (select enabled and ta_access from screening_v2.whatsapp_knowledge_settings));
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- same_instant: History pairs revisions by item version, even when several share one timestamp.
--
-- Concurrency (not testable here): make live takes a transaction advisory lock before it reads the pools,
-- so two make-lives at once run one after the other and the second counts the first's item; without it both
-- could pass the 40 / 8,000 cap and the read cap would silently drop the newest item. Make live and archive
-- read ta_access under a share lock, so an admin switching TA access off waits for (or is waited on by) an
-- interviewer's write. Neither can be exercised in this file: it runs in ONE transaction on one session (and
-- the local harness, PGlite, is single-connection), so a second, concurrent transaction is not possible.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'same_instant'; i uuid; v jsonb; e jsonb; t timestamptz := _wk.at(2, 0);
begin
  i := _wk.new('christy', _wk.k('A'), 'location', 'Text v1.', null, t);
  perform _wk.save(i, 'christy', _wk.k('A'), 'location', null, 'Text v2.', 1, _wk.ta(1), t);
  perform _wk.save(i, 'christy', _wk.k('A'), 'location', 'Where?', 'Text v3.', 2, _wk.ta(1), t);
  perform _wk.ok(s, 'make_live', _wk.st(_wk.live(i, 'admin', t)) = 'ok');
  perform _wk.ok(s, 'all_same_at', (select count(distinct at) from screening_v2.whatsapp_knowledge_revisions where item_id = i) = 1
                 and (select count(*) from screening_v2.whatsapp_knowledge_revisions where item_id = i) = 4);
  v := screening_v2.whatsapp_knowledge_history(i, null, 50);
  perform _wk.ok(s, 'four_rows', jsonb_array_length(v -> 'items') = 4, v::text);
  for e in select x from jsonb_array_elements(v -> 'items') x loop
    perform _wk.ok(s, 'previous_by_version',
                   case (e ->> 'item_version')::integer
                     when 1 then e -> 'previous' = 'null'::jsonb
                     when 2 then e -> 'previous' = '{"question": null, "body": "Text v1."}'::jsonb
                     when 3 then e -> 'previous' = '{"question": null, "body": "Text v2."}'::jsonb
                     when 4 then e -> 'previous' = '{"question": "Where?", "body": "Text v3."}'::jsonb
                   end, e::text);
  end loop;
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- contact: 0238's own contact backstop and the hidden-character rule (save and the table checks).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'contact'; x text; v jsonb; n integer := 0;
begin
  -- Refused: the 13 forms 0222's check let through, then a joiner inside the scheme and a few more.
  foreach x in array array[
      'Call 90000.12345 for help.',
      'Call 90000  12345 for help.',
      'Call +91 (900) 001-2345 for help.',
      U&'Call \096F\0966\0966\0966\0966\0967\0968\0969\096A\096B for help.',
      U&'Call \FF19\FF10\FF10\FF10\FF10\FF11\FF12\FF13\FF14\FF15 for help.',
      U&'See \FF57\FF57\FF57.example-hiring.test for more.',
      U&'See w\200Bww.example-hiring.test for more.',
      U&'See h\200Bttps://example-hiring.test for more.',
      'See example.com/jobs for more.',
      'Mail tarun at gmail dot com for help.',
      'Mail tarun@gmail for help.',
      U&'Mail tarun\FF20gmail.com for help.',
      'Call nine zero zero zero zero one two three four five.',
      U&'See h\200Dttps://example-hiring.test for more.',
      'See careers.example-hiring.test/jobs for more.',
      'See bit.ly/abc for more.',
      'Call +91-90000-12345.',
      U&'Call \09EF\09E6\09E6\09E6\09E6\09E7\09E8\09E9\09EA\09EB for help.'] loop
    n := n + 1;
    perform _wk.ok(s, 'has_contact', screening_v2.whatsapp_knowledge_text_has_contact(x), n || ' ' || x);
    v := _wk.save(null, 'christy', null, 'other', null, x);
    perform _wk.ok(s, 'save_refused', (_wk.st(v) = 'blocked_text' and v -> 'reasons' = '["contact"]'::jsonb)
                   -- a zero-width space is refused first, as a hidden character
                   or (_wk.st(v) = 'invalid_request' and x ~ '​'), n || ' ' || v::text);
    v := _wk.save(null, 'christy', null, 'other', x, 'Yes.');
    perform _wk.ok(s, 'save_refused_question', _wk.st(v) in ('blocked_text', 'invalid_request'), n || ' ' || v::text);
    begin
      insert into screening_v2.whatsapp_knowledge_items (bot, heading, body, created_at, updated_at)
      values ('christy', 'other', x, _wk.at(0), _wk.at(0));
      perform _wk.ok(s, 'table_check', false, n || ' insert passed');
    exception when check_violation then
      perform _wk.ok(s, 'table_check', true);
    end;
  end loop;
  perform _wk.ok(s, 'none_stored', not exists (select 1 from screening_v2.whatsapp_knowledge_items));
  -- Accepted: honest text with numbers. A phone number is refused, not every run of digits.
  n := 0;
  foreach x in array array[
      'The office is at Office 402, Building 7, Baner Road, Pune 411045.',
      'The office is at Plot 12, Sector 5, Hinjewadi Phase 1, Pune - 411057, near the metro.',
      'Survey No. 12/3, Kharadi, Pune 411014.',
      'The shift is 11 AM to 8 PM.',
      'The shift is Monday to Saturday, 10:00 to 19:00.',
      'We work 6 days a week.',
      'There are 3 rounds.',
      'We hire people with 2 to 5 years of experience.',
      'The call takes 20 minutes.',
      'The job code is IK-2025-114.',
      'The batch runs 2024-2025 and 2025-2026.',
      'Joining on 05.01.2027 at 10 AM.',
      'Training is 1.5 months, e.g. product and sales.',
      'We are in Pune. The team is friendly.',
      'Interviews are at 9.30/10.30 AM.',
      U&'The interview can be in Hindi (\0939\093F\0902\0926\0940) or English.',
      U&'\0915\094D\200D\0937 is fine.'] loop
    n := n + 1;
    perform _wk.ok(s, 'honest_not_contact', not screening_v2.whatsapp_knowledge_text_has_contact(x)
                   and not screening_v2.whatsapp_knowledge_text_has_hidden(x), n || ' ' || x);
    v := _wk.save(null, 'christy', null, 'other', null, x);
    perform _wk.ok(s, 'honest_saved', _wk.st(v) = 'ok', n || ' ' || v::text);
  end loop;
  foreach x in array array['Pay is 10000 - 20000 a month.', U&'Pay is \20B915,000-\20B925,000 a month.',
                           'Pay is 15,000 to 25,000 a month.'] loop
    v := _wk.save(null, 'christy', null, 'pay', null, x);
    perform _wk.ok(s, 'honest_pay_saved', _wk.st(v) = 'ok', x || ' ' || v::text);
  end loop;
  -- Hidden characters: refused in the body and the question by save, and by the table checks.
  n := 0;
  foreach x in array array[U&'The office \202Eis in Pune.', U&'The office is\200E in Pune.', U&'The office\2066 is in Pune.',
                           U&'The office is in\FEFF Pune.', U&'The office is in\2060 Pune.', E'The office is in\x07 Pune.',
                           E'The office\x1b is in Pune.', U&'The office is\0085 in Pune.'] loop
    n := n + 1;
    perform _wk.ok(s, 'hidden_detected', screening_v2.whatsapp_knowledge_text_has_hidden(x), n::text);
    perform _wk.ok(s, 'hidden_save_body', _wk.st(_wk.save(null, 'christy', null, 'other', null, x)) = 'invalid_request', n::text);
    perform _wk.ok(s, 'hidden_save_question', _wk.st(_wk.save(null, 'christy', null, 'other', x, 'Yes.')) = 'invalid_request', n::text);
    begin
      insert into screening_v2.whatsapp_knowledge_items (bot, heading, question, body, created_at, updated_at)
      values ('christy', 'other', x, 'Yes.', _wk.at(0), _wk.at(0));
      perform _wk.ok(s, 'hidden_table_check', false, n || ' insert passed');
    exception when check_violation then
      perform _wk.ok(s, 'hidden_table_check', true);
    end;
  end loop;
  -- The live copy is checked too.
  begin
    insert into screening_v2.whatsapp_knowledge_items
      (bot, heading, body, status, live_bot, live_heading, live_body, live_at, created_at, updated_at)
    values ('christy', 'pay', 'Pay is shared on the call.', 'live', 'christy', 'pay', U&'Pay is shared \202Eon the call.',
            _wk.at(0), _wk.at(0), _wk.at(0));
    perform _wk.ok(s, 'hidden_table_check_live', false, 'insert passed');
  exception when check_violation then
    perform _wk.ok(s, 'hidden_table_check_live', true);
  end;
  -- Line breaks and tabs are text.
  perform _wk.ok(s, 'newline_ok', _wk.st(_wk.save(null, 'christy', null, 'other', null, E'Line one.\nLine two.\r\n\tLine three.')) = 'ok');
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- source: "Answer this". The source question must exist and be unresolved; the asking candidate's name
-- never goes into the text.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'source'; t uuid; q1 uuid; q2 uuid; i uuid; v jsonb; cnt integer;
begin
  t := _wk.christy(90, _wk.k('A'), 'Tarun Mehra');
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at)
  values (t, 'christy', _wk.k('A'), 'location', _wk.at(0, -30)) returning id into q1;
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at, resolved_at, resolution)
  values (t, 'christy', _wk.k('A'), 'company', _wk.at(0, -30), _wk.at(0, -20), 'dismissed') returning id into q2;
  cnt := (select count(*) from screening_v2.whatsapp_knowledge_items);
  -- An unknown or resolved question is refused; nothing is written.
  v := _wk.save(null, 'christy', _wk.k('A'), 'location', null, 'There is two-wheeler parking.', null, null, null, gen_random_uuid());
  perform _wk.ok(s, 'unknown_question', _wk.st(v) = 'not_found' and v ->> 'what' = 'question', v::text);
  v := _wk.save(null, 'christy', _wk.k('A'), 'company', null, 'We teach working professionals.', null, null, null, q2);
  perform _wk.ok(s, 'resolved_question', _wk.st(v) = 'not_found' and v ->> 'what' = 'question', v::text);
  perform _wk.ok(s, 'refused_writes_nothing', (select count(*) from screening_v2.whatsapp_knowledge_items) = cnt
                 and (select resolved_at from screening_v2.whatsapp_open_questions where id = q2) = _wk.at(0, -20));
  -- Any word of 3 or more letters of the asking candidate's name, any case, body or question.
  v := _wk.save(null, 'christy', _wk.k('A'), 'location', null, 'Tarun asked: there is two-wheeler parking.', null, null, null, q1);
  perform _wk.ok(s, 'name_in_body', _wk.st(v) = 'blocked_text' and v -> 'reasons' = '["person_name"]'::jsonb, v::text);
  v := _wk.save(null, 'christy', _wk.k('A'), 'location', 'Can MEHRA park?', 'There is two-wheeler parking.', null, null, null, q1);
  perform _wk.ok(s, 'name_in_question', _wk.st(v) = 'blocked_text' and v -> 'reasons' = '["person_name"]'::jsonb, v::text);
  -- An unresolved question: saved, then made live, which resolves it.
  v := _wk.save(null, 'christy', _wk.k('A'), 'location', 'Is there parking?', 'There is two-wheeler parking.', null, null, null, q1);
  perform _wk.ok(s, 'open_question_ok', _wk.st(v) = 'ok' and (v -> 'item' ->> 'source_question_id')::uuid = q1, v::text);
  i := (v -> 'item' ->> 'id')::uuid;
  perform _wk.ok(s, 'made_live', _wk.st(_wk.live(i)) = 'ok');
  -- The question's answer id and the staff event hold the KNOWLEDGE ITEM's id (no foreign key, no reader
  -- joins either to whatsapp_answers).
  perform _wk.ok(s, 'resolved_by_item', exists (select 1 from screening_v2.whatsapp_open_questions
                                                 where id = q1 and resolution = 'answered' and resolved_answer_id = i));
  perform _wk.ok(s, 'staff_event_item_id', exists (select 1 from screening_v2.whatsapp_staff_events
                                                    where action = 'question_answered' and question_id = q1 and answer_id = i));
  -- An edit (the API passes no source) keeps the resolved source, and its name rule still holds.
  v := _wk.save(i, 'christy', _wk.k('A'), 'location', 'Is there parking?', 'There is two-wheeler and car parking.', _wk.ver(i));
  perform _wk.ok(s, 'edit_keeps_resolved_source', _wk.st(v) = 'ok' and (v -> 'item' ->> 'source_question_id')::uuid = q1, v::text);
  v := _wk.save(i, 'christy', _wk.k('A'), 'location', 'Is there parking?', 'Yes tarun, there is parking.', _wk.ver(i));
  perform _wk.ok(s, 'edit_name_refused', _wk.st(v) = 'blocked_text' and v -> 'reasons' = '["person_name"]'::jsonb, v::text);
  -- An edit that passes a NEW, resolved source is refused.
  v := _wk.save(i, 'christy', _wk.k('A'), 'location', 'Is there parking?', 'There is parking.', _wk.ver(i), null, null, q2);
  perform _wk.ok(s, 'edit_new_resolved_source', _wk.st(v) = 'not_found' and v ->> 'what' = 'question', v::text);
  -- An item with no source has no name rule; a name inside a longer word ("Mehrauli") is not the name.
  v := _wk.save(null, 'christy', _wk.k('A'), 'location', null, 'The office is near Mehrauli Road.');
  perform _wk.ok(s, 'no_source_no_rule', _wk.st(v) = 'ok', v::text);
  t := _wk.christy(91, _wk.k('A'), 'Tarun Mehra');
  insert into screening_v2.whatsapp_open_questions (thread_id, bot, job_mapping_id, topic, created_at)
  values (t, 'christy', _wk.k('A'), 'location', _wk.at(0, -30)) returning id into q1;
  v := _wk.save(null, 'christy', _wk.k('A'), 'location', null, 'The office is near Mehrauli Road.', null, null, null, q1);
  perform _wk.ok(s, 'whole_word_only', _wk.st(v) = 'ok', v::text);
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- words_masking: what a TA reads of a candidate's question (masked), and which questions open at all.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'words_masking'; t uuid; m uuid; q uuid; v jsonb; e record; n integer := 0; ev integer;
begin
  t := _wk.christy(95, _wk.k('A'), 'Tarun Mehra');
  for e in select * from (values
      ('I am tarun. call 90000  12345 or 90000.12345 or +91 (900) 001-2345',
       'I am [name]. call [number] or [number] or +[number]'),
      (U&'call \096F\0966\0966\0966\0966 \0967\0968\0969\096A\096B now', 'call [number] now'),
      (U&'call \FF19\FF10\FF10\FF10\FF10\FF11\FF12\FF13\FF14\FF15 now', 'call [number] now'),
      (U&'call \09EF\09E6\09E6\09E6\09E6\09E7\09E8\09E9\09EA\09EB now', 'call [number] now'),
      ('call nine zero zero zero zero one two three four five', 'call [number]'),
      ('see linkedin.com/in/tarunmehra and TarunMehra and TARUN_MEHRA', 'see [link] and [name][name] and [name]_[name]'),
      (U&'I am Ta\200Brun Meh\2060ra', 'I am [name] [name]'),
      ('mail tarun dot mehra at gmail dot com', 'mail [email]'),
      ('my site is example.com and mail tarun@gmail', 'my site is [link] and mail [email]'),
      (U&'mail tarun\FF20example.test or \FF57\FF57\FF57.example.test', 'mail [email] or [link]'),
      ('Is the office near the metro? I can join in 2 weeks, e.g. on 7.5 or so.',
       'Is the office near the metro? I can join in 2 weeks, e.g. on 7.5 or so.')) a(msg, want) loop
    n := n + 1;
    insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
    values (t, 'in', 'text', e.msg, _wk.at(0, -3)) returning id into m;
    insert into screening_v2.whatsapp_open_questions (thread_id, chat_message_id, bot, job_mapping_id, topic, created_at)
    values (t, m, 'christy', _wk.k('A'), 'other', _wk.at(0, -2)) returning id into q;
    v := screening_v2.whatsapp_knowledge_question_words(q, _wk.ta(2), _wk.at(0, 1));
    perform _wk.ok(s, 'masked', _wk.st(v) = 'ok' and v ->> 'text' = e.want, n || ' ' || coalesce(v ->> 'text', v::text));
  end loop;
  -- Only a question Teach lists opens: unresolved, inside the 30-day window. A refused read writes nothing.
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (t, 'in', 'text', 'Is there parking?', _wk.at(-40)) returning id into m;
  insert into screening_v2.whatsapp_open_questions (thread_id, chat_message_id, bot, job_mapping_id, topic, created_at)
  values (t, m, 'christy', _wk.k('A'), 'location', _wk.at(0) - interval '31 days') returning id into q;
  ev := (select count(*) from screening_v2.whatsapp_knowledge_events);
  v := screening_v2.whatsapp_knowledge_question_words(q, _wk.ta(2), _wk.at(0));
  perform _wk.ok(s, 'too_old', _wk.st(v) = 'not_found' and v ->> 'what' = 'question' and v -> 'text' is null, v::text);
  update screening_v2.whatsapp_open_questions set created_at = _wk.at(0) - interval '29 days' where id = q;
  v := screening_v2.whatsapp_knowledge_question_words(q, _wk.ta(2), _wk.at(0));
  perform _wk.ok(s, 'inside_window', _wk.st(v) = 'ok' and v ->> 'text' = 'Is there parking?', v::text);
  update screening_v2.whatsapp_open_questions set resolved_at = _wk.at(0), resolution = 'dismissed' where id = q;
  v := screening_v2.whatsapp_knowledge_question_words(q, _wk.ta(2), _wk.at(0, 1));
  perform _wk.ok(s, 'resolved', _wk.st(v) = 'not_found' and v ->> 'what' = 'question', v::text);
  perform _wk.ok(s, 'refused_not_audited', (select count(*) from screening_v2.whatsapp_knowledge_events) = ev + 1);
  perform _wk.ok(s, 'window_constant', screening_v2.whatsapp_knowledge_question_window_days() = 30);
  delete from screening_v2.whatsapp_open_questions where thread_id = t;
  perform _wk.wipe();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- website: look-alike and address hosts are refused (save and the table check).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'website'; x text; v jsonb;
begin
  foreach x in array array['https://xn--80ak6aa92e.com', 'https://careers.xn--p1ai', 'https://xn--e1afmkfd.example-hiring.test/jobs',
                           'https://1.2.3.4', 'https://10.0.0.1/jobs', 'https://careers.example-hiring.123',
                           'https://careers.example-hiring.test//evil.example.test'] loop
    v := screening_v2.whatsapp_knowledge_settings_write(true, false, x, false, _wk.sver(), _wk.ta(1), 'admin', _wk.at(0, 1));
    perform _wk.ok(s, 'refused', _wk.st(v) = 'invalid_request' and v ->> 'field' = 'website', x || ' ' || v::text);
    begin
      update screening_v2.whatsapp_knowledge_settings set website = x;
      perform _wk.ok(s, 'table_check', false, x || ' update passed');
    exception when check_violation then
      perform _wk.ok(s, 'table_check', true);
    end;
  end loop;
  -- Still accepted: digits and "xn" inside a name, a path with single slashes.
  foreach x in array array['https://careers2.example-hiring.test/jobs/sales-2027', 'https://xnet.example-hiring.test',
                           'https://www.example-hiring.test/a/b'] loop
    v := screening_v2.whatsapp_knowledge_settings_write(true, false, x, false, _wk.sver(), _wk.ta(1), 'admin', _wk.at(0, 1));
    perform _wk.ok(s, 'accepted', _wk.st(v) = 'ok' and v -> 'settings' ->> 'website' = x, x || ' ' || v::text);
  end loop;
  perform _wk.wipe();
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _wk.result;
  raise notice 'REPORT >> whatsapp_knowledge_assert: % checks passed', n;
end;
$$;

rollback;
