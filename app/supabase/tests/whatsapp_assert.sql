-- =====================================================================
-- 0216 / 0217 WhatsApp before Christy's calls: behaviour on real rows.
--
-- Run AFTER scripts/phone-canary/fixtures.sql on a database with every migration applied
-- (locally: the PGlite harness,
--   node run.mjs <repo> scripts/phone-canary/fixtures.sql app/supabase/tests/whatsapp_assert.sql).
-- ONE transaction, rolled back at the end. A failed check raises 'wa FAIL <scenario>/<check>'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
--
-- G   posture: tables RLS on and service_role only; every new function security definer, pinned
--     search_path, service_role only; only two helpers carry the gate bypass; no column holds a
--     number, a name, a Meta id or message text except whatsapp_chat_messages.body.
-- P   never on: admission, the dialable read, the sibling block, the due reads, the Call now read
--     and the Ashby facts answer exactly as their hunk-stripped originals (swapped in, each call in
--     a rolled-back subtransaction), with routing lanes, a 0208 cold test pass, siblings, a booked
--     callback and a Call now stamp.
-- C   the cold rule on every path (initial, retry, scheduled, Call now, re-screen, test pass, the
--     dialable read and the legacy read through admission); reconnect exempt.
-- W   the warm rule: never held because a message could not go.
-- S   STOP: never lost, paused or not; the 48-hour confirmation.
-- O   one first message per person per IST day; crash to unknown, never sent again.
-- B   W23 / W25 sibling block; W24 parking.
-- F   0217 Ashby facts; E erasure; R reconcile and retention; X chat limits.
-- =====================================================================

set client_min_messages = notice;
begin;

create schema if not exists _wa;
create table _wa.result (ord bigserial primary key, scenario text not null, check_name text not null);

create function _wa.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'wa FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _wa.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 09:05 IST plus m minutes (a Monday, 2026-11-02, plus d days).
create function _wa.at(p_day integer, p_min integer default 0)
returns timestamptz language sql immutable as $$
  select '2026-11-02T03:35:00Z'::timestamptz + make_interval(days => p_day, mins => p_min);
$$;
create function _wa.actor() returns uuid language sql immutable as $$
  select '00000000-0000-4000-8000-0000000000aa'::uuid;
$$;
create function _wa.uid(p_a integer, p_b integer) returns uuid language sql immutable as $$
  select ('00000000-0000-4000-80' || lpad(p_a::text, 2, '0') || '-' || lpad(p_b::text, 12, '0'))::uuid;
$$;

-- ── Fixtures ────────────────────────────────────────────────────────────
create function _wa.role(p_title text, p_bot text)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active, bot_type)
  values (p_title, 'whatsapp fixture', '[]'::jsonb,
          jsonb_build_array(jsonb_build_object('id', 'wq1', 'question', 'Question one?', 'mandatory', true)),
          true, p_bot)
  returning id into v;
  return v;
end;
$$;

create function _wa.mapping(p_tag text, p_role uuid, p_cold uuid default null)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id,
     status, delivery_mode, cold_role_id, activation_at)
  values (p_tag || '-job', p_role, _wa.actor(), p_tag || '-hc', p_tag || '-ta',
          'enabled', 'manual', p_cold, '2026-10-01T00:00:00Z')
  returning id into v;
  return v;
end;
$$;

create function _wa.candidate(p_tag text, p_digits text, p_role uuid)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (p_role, 'Asha ' || p_tag, p_tag || '@example.test', '+9199992' || p_digits, true)
  returning id into v;
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (v, 'granted',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
          '2026-08-04.1');
  return v;
end;
$$;

create function _wa.link(p_tag text, p_suffix text, p_map uuid, p_cand uuid, p_lane text default null)
returns uuid language plpgsql as $$
declare v uuid; s text;
begin
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at, call_lane)
  values (p_tag || '-app' || p_suffix, 'ext-' || p_tag, p_tag || '-job', p_map,
          repeat('w', 64), p_cand, '2026-10-30T00:00:00Z', p_lane)
  returning id into v;
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v, s, null, null, null, null);
  end loop;
  return v;
end;
$$;

create function _wa.eng(p_link uuid, p_state text default 'eligible', p_cycle integer default 1)
returns uuid language plpgsql as $$
declare v uuid; c uuid; r uuid;
begin
  select l.candidate_id, k.role_id into c, r
    from screening_v2.ashby_application_links l join screening_v2.candidates k on k.id = l.candidate_id
   where l.id = p_link;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number,
                                              terminal_at, updated_at)
  values (p_link, c, r, p_state, p_cycle,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then _wa.at(0) end, _wa.at(-1))
  returning id into v;
  return v;
end;
$$;

-- One job, one candidate, one link, one engagement. A cold one gets the cold agent.
create function _wa.fx(p_tag text, p_digits text, p_lane text default null, p_state text default 'eligible')
returns uuid language plpgsql as $$
declare m uuid; c uuid; l uuid; e uuid; r uuid;
begin
  r := case when p_lane = 'cold' then _wa.r('cold') else _wa.r('legacy') end;
  m := _wa.mapping(p_tag, _wa.r('legacy'), case when p_lane = 'cold' then _wa.r('cold') end);
  c := _wa.candidate(p_tag, p_digits, r);
  l := _wa.link(p_tag, '', m, c, p_lane);
  e := _wa.eng(l, p_state);
  return e;
end;
$$;

create function _wa.link_of(p_eng uuid) returns uuid language sql stable as $$
  select application_link_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wa.cand_of(p_eng uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wa.digest_of(p_eng uuid) returns text language sql stable as $$
  select screening_v2.sha256_hex(k.phone_e164) from screening_v2.phone_engagements e
    join screening_v2.candidates k on k.id = e.candidate_id where e.id = p_eng;
$$;
create function _wa.state(p_eng uuid) returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wa.next_at(p_eng uuid) returns timestamptz language sql stable as $$
  select next_eligible_at from screening_v2.phone_engagements where id = p_eng;
$$;
create function _wa.attempts(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_call_attempts where engagement_id = p_eng;
$$;
create function _wa.admit(p_eng uuid, p_kind text, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.admit_phone_attempt(p_eng, p_kind, 'wa', 5, p_now);
$$;
create function _wa.gate(p_eng uuid, p_now timestamptz, p_kind text default 'initial') returns text language sql stable as $$
  select screening_v2.phone_whatsapp_gate(p_eng, p_kind, p_now);
$$;
create function _wa.dialable(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select screening_v2.phone_due_row_dialable(p_eng, p_now);
$$;
create function _wa.thread(p_eng uuid) returns screening_v2.whatsapp_threads language sql stable as $$
  select t.* from screening_v2.whatsapp_threads t where t.application_link_id = _wa.link_of(p_eng);
$$;
-- A finished dial that reached the phone (outcome disconnected), on day d.
create function _wa.reached(p_eng uuid, p_day integer) returns void language plpgsql as $$
declare v_seq integer;
begin
  select coalesce(max(attempt_seq), 0) + 1 into v_seq from screening_v2.phone_call_attempts where engagement_id = p_eng;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, answered_at, ended_at, created_at)
  values (p_eng, v_seq, 0, 'initial', 'ended', 'disconnected', screening_v2.phone_ist_date(_wa.at(p_day)), 1,
          'eligible', _wa.at(p_day), _wa.at(p_day) + interval '5 seconds', _wa.at(p_day, 3), _wa.at(p_day));
end;
$$;

-- A 0208 test pass for the person behind p_eng on its job.
create function _wa.pass(p_eng uuid, p_lane text, p_from timestamptz, p_to timestamptz) returns void language sql as $$
  insert into screening_v2.phone_routing_test_passes (mapping_id, lane, external_candidate_id, armed_by, armed_at, expires_at)
  select l2.job_mapping_id, p_lane, l2.external_candidate_id, _wa.actor(), p_from, p_to
    from screening_v2.ashby_application_links l2 where l2.id = _wa.link_of(p_eng);
$$;

-- The routing switches (0208), set directly.
create function _wa.route(p_cold boolean, p_warm boolean) returns void language sql as $$
  update screening_v2.phone_routing_control
     set cold_on = p_cold, warm_on = p_warm,
         cold_on_at = case when p_cold then _wa.at(-30) end,
         warm_on_at = case when p_warm then _wa.at(-30) end,
         cold_first_on_at = case when p_cold then _wa.at(-30) end,
         warm_first_on_at = case when p_warm then _wa.at(-30) end,
         new_lead_ids = case when p_cold then '{wa-new-lead}'::text[] else '{}'::text[] end
   where control_key = 'default';
$$;
-- The WhatsApp switches, set directly (set_whatsapp_switch is proven in G).
create function _wa.wa(p_warm boolean, p_cold boolean, p_tests boolean default false, p_paused boolean default false)
returns void language sql as $$
  update screening_v2.whatsapp_control
     set warm_on = p_warm, cold_on = p_cold, tests_on = p_tests,
         warm_first_on_at = case when p_warm then coalesce(warm_first_on_at, _wa.at(-30)) else warm_first_on_at end,
         cold_first_on_at = case when p_cold then coalesce(cold_first_on_at, _wa.at(-30)) else cold_first_on_at end,
         tests_first_on_at = case when p_tests then coalesce(tests_first_on_at, _wa.at(-30)) else tests_first_on_at end,
         ever_on_at = case when p_warm or p_cold or p_tests then coalesce(ever_on_at, _wa.at(-30)) else ever_on_at end,
         paused_at = case when p_paused then _wa.at(-30) end,
         pause_reason = case when p_paused then 'operator' end,
         updated_at = _wa.at(-30)
   where control_key = 'default';
$$;
create function _wa.never_on() returns void language sql as $$
  update screening_v2.whatsapp_control
     set warm_on = false, cold_on = false, tests_on = false, warm_first_on_at = null, cold_first_on_at = null,
         tests_first_on_at = null, ever_on_at = null, paused_at = null, pause_reason = null, sender_ok_at = null, warm_held_at = null
   where control_key = 'default';
$$;
create function _wa.beat(p_now timestamptz) returns void language sql as $$
  select null::void from (select screening_v2.whatsapp_heartbeat(p_now)) x;
$$;

-- Claim everything due and settle it as sent (Meta accepted). Returns the claimed items.
create function _wa.send_all(p_now timestamptz, p_outcome text default 'sent', p_kind text default null)
returns jsonb language plpgsql as $$
declare v jsonb; i jsonb;
begin
  v := screening_v2.whatsapp_claim(p_now, 50) -> 'items';
  for i in select * from jsonb_array_elements(v) loop
    perform screening_v2.whatsapp_settle((i->>'message_id')::uuid, p_outcome,
      case when p_outcome = 'sent' then screening_v2.sha256_hex('wamid.' || (i->>'message_id')) end,
      case when p_outcome = 'failed' then 'test_failure' end, p_kind, p_now);
  end loop;
  return v;
end;
$$;

-- One inbound message from the person behind p_eng, in reply to the newest message we sent them.
create function _wa.inbound(p_eng uuid, p_kind text, p_choice text, p_class text, p_text text, p_at timestamptz,
                            p_now timestamptz default null, p_chat boolean default false)
returns jsonb language plpgsql as $$
declare v_ctx text;
begin
  select m.provider_sha256 into v_ctx from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wa.link_of(p_eng) and m.provider_sha256 is not null
   order by m.created_at desc, m.id desc limit 1;
  return screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', _wa.digest_of(p_eng),
    'context_sha', v_ctx,
    'kind', p_kind, 'choice', p_choice, 'class', p_class, 'text', p_text, 'label', p_choice,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))),
    p_chat, coalesce(p_now, p_at));
end;
$$;

-- A phone assessment for a link, on a home connection (0213), optionally with a Call now stamp.
create function _wa.assessment(p_eng uuid, p_call_now boolean default false, p_at timestamptz default null)
returns uuid language plpgsql as $$
declare v uuid; l screening_v2.ashby_application_links%rowtype;
begin
  select * into l from screening_v2.ashby_application_links where id = _wa.link_of(p_eng);
  insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
      external_candidate_id, external_job_id, request_digest, state, channel, origin, call_now,
      call_now_requested_at, call_now_day, call_now_outcome, application_link_id, candidate_id)
  values (_wa.uid(1, 1), case when p_call_now then _wa.uid(3, 2) else _wa.uid(3, 1) end, 'phone',
          l.external_application_id, l.external_candidate_id, l.external_job_id,
          screening_v2.sha256_hex('req.' || gen_random_uuid()::text), 'active', 'phone', 'home_link', p_call_now,
          case when p_call_now then p_at end,
          case when p_call_now then screening_v2.phone_ist_date(p_at) end,
          case when p_call_now then 'stamped' end, l.id, l.candidate_id)
  returning id into v;
  if p_call_now then
    update screening_v2.phone_engagements set call_now_at = p_at where id = p_eng;
  end if;
  return v;
end;
$$;

-- ── The hunk-stripped originals, swapped in for one call ─────────────────
create function _wa.strip(p_src text, p_tag text) returns text language plpgsql immutable as $$
declare kept text[] := '{}'; ln text; inside boolean := false; m text[];
begin
  foreach ln in array string_to_array(p_src, E'\n') loop
    if ln ~ ('^[ \t]*-- ▼ ' || p_tag || ' ') then inside := true; continue; end if;
    if ln ~ ('^[ \t]*-- ▲ ' || p_tag || ' ') then inside := false; continue; end if;
    if inside then
      m := regexp_match(ln, '^([ \t]*)-- was: (.*)$');
      if m is not null then kept := kept || (m[1] || m[2]); end if;
      continue;
    end if;
    kept := kept || ln;
  end loop;
  return array_to_string(kept, E'\n');
end;
$$;

create function _wa.swap() returns void language plpgsql as $$
declare f regprocedure; d text; s text;
begin
  foreach f in array array[
      'screening_v2.phone_route_admit(uuid,text,timestamptz)'::regprocedure,
      'screening_v2.phone_due_row_dialable(uuid,timestamptz)'::regprocedure,
      'screening_v2.phone_due_sibling_blocked(uuid,timestamptz,integer,boolean)'::regprocedure,
      'screening_v2.partner_phone_facts(uuid,timestamptz)'::regprocedure] loop
    d := pg_get_functiondef(f);
    s := _wa.strip(_wa.strip(d, '0216'), '0217');
    if s = d then
      raise exception 'wa FAIL swap/%: no 0216 / 0217 hunk in the live source', f;
    end if;
    execute s;
  end loop;
end;
$$;

-- 0186's sibling block alone, next to the live (gated) dialable read: what the block would answer
-- without the 0216 sibling hunk.
do $$
declare d text := pg_get_functiondef('screening_v2.phone_due_sibling_blocked(uuid,timestamptz,integer,boolean)'::regprocedure);
begin
  execute replace(_wa.strip(d, '0216'), 'FUNCTION screening_v2.phone_due_sibling_blocked(', 'FUNCTION _wa.sib_orig(');
end;
$$;

-- p_sql returns jsonb. Run live and with the stripped originals swapped in, each rolled back.
create function _wa.run(p_sql text, p_strip boolean) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    if p_strip then perform _wa.swap(); end if;
    execute p_sql into r;
    raise exception using errcode = 'WA001', message = coalesce(r, 'null'::jsonb)::text;
  exception when sqlstate 'WA001' then
    return sqlerrm::jsonb;
  end;
end;
$$;
create function _wa.parity(p_s text, p_case text, p_sql text) returns jsonb language plpgsql as $$
declare a jsonb; b jsonb;
begin
  a := _wa.run(p_sql, false);
  b := _wa.run(p_sql, true);
  perform _wa.ok(p_s, p_case, a = b, format('live %s / original %s', a, b));
  return a;
end;
$$;

-- What one admission did: the answer (minus random ids) and the rows it touched.
create function _wa.admit_sql(p_eng uuid, p_kind text, p_now timestamptz) returns text language sql immutable as $$
  select format($q$select jsonb_build_object(
      'answer', screening_v2.admit_phone_attempt(%1$L, %2$L, 'wa', 5, %3$L) - 'attempt_id' - 'lease_token' - 'engagement_id',
      'eng', (select to_jsonb(e) from screening_v2.phone_engagements e where e.id = %1$L),
      'attempts', (select count(*) from screening_v2.phone_call_attempts where engagement_id = %1$L),
      'jobs', (select count(*) from screening_v2.job_queue where name = 'phone.dial'),
      'events', (select count(*) from screening_v2.phone_call_events))$q$, p_eng, p_kind, p_now);
$$;

create table _wa.r (k text primary key, id uuid not null);
insert into _wa.r values
  ('legacy', _wa.role('wa legacy role', null)),
  ('cold',   _wa.role('wa cold agent', 'cold'));
create function _wa.r(p_k text) returns uuid language sql stable as $$ select id from _wa.r where k = p_k; $$;

insert into screening_v2.ashby_stage_catalog (stage_id, title, stage_type, order_in_plan)
values ('wa-new-lead', 'New Lead', 'Lead', 0)
on conflict (stage_id) do nothing;

update screening_v2.partner_connections set is_home = false where is_home;
insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap,
    max_live_assessments, service_user_id)
values (_wa.uid(1, 1), 'WhatsApp test home', 'active', true, array['r1', 'phone'], 50, 50, _wa.uid(9, 1));
update screening_v2.partner_assessment_types set active = false where product = 'phone' and active;
insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, active, call_now)
values (_wa.uid(3, 1), _wa.uid(1, 1), 'phone', null, 'AI phone screening (Christy)', true, false),
       (_wa.uid(3, 2), _wa.uid(1, 1), 'phone', null, 'Call now (Christy)', true, true);

select _wa.route(false, false);
select _wa.never_on();

-- ═══════════════════════════════════════════════════════════════════════
-- G posture.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'G_posture'; r record; n integer := 0; v jsonb;
begin
  for r in select c.relname, c.relrowsecurity from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
            where ns.nspname = 'screening_v2' and c.relkind = 'r' and c.relname like 'whatsapp\_%' loop
    perform _wa.ok(s, 'rls_' || r.relname, r.relrowsecurity);
    perform _wa.ok(s, 'no_anon_' || r.relname, not has_table_privilege('anon', 'screening_v2.' || r.relname, 'select')
      and not has_table_privilege('authenticated', 'screening_v2.' || r.relname, 'select'));
    n := n + 1;
  end loop;
  -- 0222 (Lexy) adds five more whatsapp_* tables; whatsapp_lexy_assert.sql pins them.
  perform _wa.ok(s, 'seven_tables', n >= 7, n::text);
  n := 0;
  for r in select p.oid::regprocedure as f, p.prosecdef, p.proconfig from pg_proc p
             join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'screening_v2'
              and (p.proname like 'whatsapp\_%' or p.proname in ('phone_whatsapp_gate', 'set_whatsapp_switch')) loop
    perform _wa.ok(s, 'definer ' || r.f, r.prosecdef);
    perform _wa.ok(s, 'search_path ' || r.f, 'search_path=pg_catalog, screening_v2' = any (r.proconfig), r.proconfig::text);
    perform _wa.ok(s, 'service_only ' || r.f,
      has_function_privilege('service_role', r.f, 'execute')
      and not has_function_privilege('anon', r.f, 'execute')
      and not has_function_privilege('authenticated', r.f, 'execute'));
    n := n + 1;
  end loop;
  perform _wa.ok(s, 'functions_counted', n >= 30, n::text);
  -- the gate bypass is set by exactly two helpers, in their own body; no function carries a custom
  -- setting in a SET clause (production's migration role is no superuser and is refused one).
  perform _wa.ok(s, 'bypass_two_helpers', (
    select array_agg(p.proname::text order by p.proname) from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
     where ns.nspname = 'screening_v2' and p.prosrc like '%set_config(''hiku.whatsapp_gate''%')
    = array['whatsapp_dialable_ungated', 'whatsapp_row_ready']);
  perform _wa.ok(s, 'no_custom_set_clause', not exists (
    select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace, unnest(p.proconfig) c
     where ns.nspname = 'screening_v2' and split_part(c, '=', 1) like '%.%'));
  perform _wa.ok(s, 'bypass_not_set_here', coalesce(current_setting('hiku.whatsapp_gate', true), '') = '');
  -- privacy (W14, rule 6): no column for a number, a name, a Meta id or text, but the chat body.
  -- 0238 (Bot knowledge): the staff-written knowledge text (body) of the items and their history; a table
  -- check refuses a link, an email or a phone number in it, and no candidate's words are ever copied in.
  perform _wa.ok(s, 'no_pii_columns', not exists (
    select 1 from information_schema.columns
     where table_schema = 'screening_v2' and table_name like 'whatsapp\_%'
       and (column_name ~ '(phone|e164|name|wa_id|wamid|text|message_body)' or
            (column_name = 'body' and table_name not in ('whatsapp_chat_messages', 'whatsapp_knowledge_items',
                                                         'whatsapp_knowledge_revisions')))
       and column_name not in ('switch_name')),
    (select string_agg(table_name || '.' || column_name, ',') from information_schema.columns
      where table_schema = 'screening_v2' and table_name like 'whatsapp\_%'
        and column_name ~ '(phone|e164|name|wa_id|wamid|text|message_body)'));
  -- the control row ships with every switch off and never on.
  perform _wa.ok(s, 'control_never_on', (select not warm_on and not cold_on and not tests_on and warm_first_on_at is null
    and cold_first_on_at is null and tests_first_on_at is null and paused_at is null from screening_v2.whatsapp_control));
  -- the switch RPC: version compare-and-set; cold and the test mode refused without a running sender.
  v := screening_v2.set_whatsapp_switch('cold', true, 999, _wa.actor(), _wa.at(0));
  perform _wa.ok(s, 'switch_version_conflict', v->>'status' = 'version_conflict', v::text);
  v := screening_v2.set_whatsapp_switch('cold', true, (select version from screening_v2.whatsapp_control), _wa.actor(), _wa.at(0));
  perform _wa.ok(s, 'cold_needs_sender', v->>'status' = 'sender_not_running', v::text);
  v := screening_v2.set_whatsapp_switch('warm', false, (select version from screening_v2.whatsapp_control), _wa.actor(), _wa.at(0));
  perform _wa.ok(s, 'switch_off_ok', v->>'status' = 'ok'
    and (select warm_first_on_at is null from screening_v2.whatsapp_control)
    and exists (select 1 from screening_v2.whatsapp_control_events where switch_name = 'warm' and not turned_on));
  v := screening_v2.set_whatsapp_switch('bogus', true, 1, _wa.actor(), _wa.at(0));
  perform _wa.ok(s, 'switch_invalid', v->>'status' = 'invalid_request');
  -- the constants (W17) live in SQL.
  perform _wa.ok(s, 'constants', screening_v2.whatsapp_wait_minutes() = 10
    and screening_v2.whatsapp_question_hours() = 48 and screening_v2.whatsapp_retention_days() = 90);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- P never on: every phone read and admission is the stripped original's.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 'P_never_on';
  e uuid; l uuid; a uuid; c uuid; m uuid; e2 uuid; t uuid; n integer := 0;
  cases uuid[] := '{}';
  kinds text[] := '{}';
  i integer;
begin
  perform _wa.never_on();
  perform _wa.route(true, false);     -- cold calling on, so cold links are dialable today
  -- warm (Hello Christy) eligible, due
  cases := cases || _wa.fx('wa-p01', '00001'); kinds := kinds || 'initial'::text;
  -- warm, retry kind
  cases := cases || _wa.fx('wa-p02', '00002'); kinds := kinds || 'no_answer_retry'::text;
  -- warm, next try later
  e := _wa.fx('wa-p03', '00003');
  update screening_v2.phone_engagements set next_eligible_at = _wa.at(3) where id = e;
  cases := cases || e; kinds := kinds || 'initial'::text;
  -- reconnecting
  cases := cases || _wa.fx('wa-p04', '00004', null, 'reconnecting'); kinds := kinds || 'reconnect'::text;
  -- scheduled, no slot
  cases := cases || _wa.fx('wa-p05', '00005', null, 'scheduled'); kinds := kinds || 'scheduled'::text;
  -- cold link, cold routing on with the cold agent
  e := _wa.fx('wa-p06', '00006', 'cold');
  cases := cases || e; kinds := kinds || 'initial'::text;
  -- cold link with a 0208 cold test pass armed (the WhatsApp test mode never on)
  e := _wa.fx('wa-p07', '00007', 'cold');
  perform _wa.pass(e, 'cold', _wa.at(1, -5), _wa.at(1, 55));
  cases := cases || e; kinds := kinds || 'initial'::text;
  -- a sibling pair: one person, two applications, both due
  m := _wa.mapping('wa-p08', _wa.r('legacy'));
  c := _wa.candidate('wa-p08', '00008', _wa.r('legacy'));
  e := _wa.eng(_wa.link('wa-p08', '-a', m, c));
  e2 := _wa.eng(_wa.link('wa-p08', '-b', m, c));
  update screening_v2.phone_engagements set updated_at = _wa.at(-2) where id = e;
  cases := cases || e || e2; kinds := kinds || 'initial'::text || 'initial'::text;
  -- a Call now stamp on a warm row
  e := _wa.fx('wa-p09', '00009');
  a := _wa.assessment(e, true, _wa.at(1, -2));
  cases := cases || e; kinds := kinds || 'initial'::text;
  -- an ordinary phone assessment for the facts
  a := _wa.assessment(cases[1]);
  -- a cancelled one
  cases := cases || _wa.fx('wa-p10', '00010', null, 'cancelled'); kinds := kinds || 'initial'::text;

  for i in 1 .. array_length(cases, 1) loop
    perform _wa.ok(s, 'gate_ok_' || i, _wa.gate(cases[i], _wa.at(1)) = 'ok');
    perform _wa.parity(s, 'reads_' || i, format(
      'select jsonb_build_object(''d'', screening_v2.phone_due_row_dialable(%1$L, %2$L), '
      '''s'', screening_v2.phone_due_sibling_blocked(%1$L, %2$L, 30, false), '
      '''s2'', screening_v2.phone_due_sibling_blocked(%1$L, %2$L, 30, true))', cases[i], _wa.at(1)));
    perform _wa.parity(s, 'admit_' || i, _wa.admit_sql(cases[i], kinds[i], _wa.at(1)));
    n := n + 1;
  end loop;
  perform _wa.parity(s, 'list_phone_due', format(
    'select coalesce(jsonb_agg(to_jsonb(d) order by d.id), ''[]'') from screening_v2.list_phone_due(%L, 200, 30, null, false) d',
    _wa.at(1)));
  perform _wa.parity(s, 'list_phone_due_excl', format(
    'select coalesce(jsonb_agg(to_jsonb(d) order by d.id), ''[]'') from screening_v2.list_phone_due(%L, 200, 30, null, true) d',
    _wa.at(1)));
  perform _wa.parity(s, 'due_any', format('select to_jsonb(screening_v2.phone_due_any(%L, 30, false))', _wa.at(1)));
  perform _wa.parity(s, 'call_now_due', format(
    'select coalesce(jsonb_agg(to_jsonb(d) order by d.id), ''[]'') from screening_v2.list_phone_call_now_due(%L, 5, 30, false) d',
    _wa.at(1)));
  perform _wa.ok(s, 'call_now_read_has_row', exists (select 1 from screening_v2.list_phone_call_now_due(_wa.at(1), 5, 30, false) d
                                                     where d.id = cases[10]));
  for a in select id from screening_v2.partner_assessments where product = 'phone' loop
    perform _wa.parity(s, 'facts_' || a, format('select screening_v2.partner_phone_facts(%L, %L)', a, _wa.at(1)));
    perform _wa.ok(s, 'facts_no_key_' || a, not (screening_v2.partner_phone_facts(a, _wa.at(1)) ? 'whatsapp'));
  end loop;
  perform _wa.ok(s, 'cases', n = 11, n::text);
  -- The parity covers refusals, not only ok: the cold test pass row and the later row refuse.
  perform _wa.ok(s, 'covers_refusals', (_wa.run(_wa.admit_sql(cases[3], 'initial', _wa.at(1)), false)->'answer'->>'status') <> 'ok');
  -- Nothing was written to a WhatsApp table by any of it.
  perform _wa.ok(s, 'no_rows', not exists (select 1 from screening_v2.whatsapp_threads)
    and not exists (select 1 from screening_v2.whatsapp_messages));
  -- The plan does nothing while every switch is off.
  perform _wa.ok(s, 'plan_idle', (select (v->>'cold_queued')::int + (v->>'warm_queued')::int + (v->>'warm_skipped')::int = 0
                                    from (select screening_v2.whatsapp_plan(_wa.at(1), 200, 15, 25) v) x));
  -- clean the P rows out of later scenarios' way
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0)
   where application_link_id in (select id from screening_v2.ashby_application_links where external_application_id like 'wa-p%')
     and terminal_at is null;
  perform _wa.route(false, false);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C the cold rule: never called without a Yes, by any path; reconnect exempt.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 'C1_not_asked';
  e uuid; r jsonb; a uuid; before screening_v2.phone_engagements%rowtype; after screening_v2.phone_engagements%rowtype;
begin
  perform _wa.route(true, false);
  perform _wa.wa(false, true);           -- cold WhatsApp on; the sender has never run
  e := _wa.fx('wa-c01', '01001', 'cold');
  perform _wa.ok(s, 'routing_ok', screening_v2.phone_route_verdict(e, 'initial', _wa.at(1)) = 'ok');
  perform _wa.ok(s, 'gate', _wa.gate(e, _wa.at(1)) = 'wa_not_asked', _wa.gate(e, _wa.at(1)));
  perform _wa.ok(s, 'gate_retry', _wa.gate(e, _wa.at(1), 'no_answer_retry') = 'wa_not_asked');
  perform _wa.ok(s, 'gate_scheduled', _wa.gate(e, _wa.at(1), 'scheduled') = 'wa_not_asked');
  perform _wa.ok(s, 'gate_reconnect_exempt', _wa.gate(e, _wa.at(1), 'reconnect') = 'ok');
  perform _wa.ok(s, 'not_dialable', not _wa.dialable(e, _wa.at(1)));
  perform _wa.ok(s, 'not_in_due_read', not exists (select 1 from screening_v2.list_phone_due(_wa.at(1), 200, 30, null, false) d where d.id = e));
  -- initial through admission (the legacy read's path): refused, parked 15 minutes, nothing else.
  select * into before from screening_v2.phone_engagements where id = e;
  r := _wa.admit(e, 'initial', _wa.at(1));
  perform _wa.ok(s, 'admit_refused', r = jsonb_build_object('status', 'mapping_not_enabled', 'mapping_status', 'wa_not_asked'), r::text);
  select * into after from screening_v2.phone_engagements where id = e;
  perform _wa.ok(s, 'parked_15', after.next_eligible_at = _wa.at(1, 15) and after.state = 'eligible');
  perform _wa.ok(s, 'only_parking_written',
    (to_jsonb(after) - array['next_eligible_at','version','updated_at']) = (to_jsonb(before) - array['next_eligible_at','version','updated_at']));
  -- retry kind
  r := _wa.admit(e, 'no_answer_retry', _wa.at(1, 20));
  perform _wa.ok(s, 'retry_refused', r->>'mapping_status' = 'wa_not_asked', r::text);
  -- W24: a later next try is never pulled forward.
  update screening_v2.phone_engagements set next_eligible_at = _wa.at(1, 200) where id = e;
  r := _wa.admit(e, 'initial', _wa.at(1, 40));
  perform _wa.ok(s, 'park_never_earlier', r->>'mapping_status' = 'wa_not_asked' and _wa.next_at(e) = _wa.at(1, 200));
  -- an HR-scheduled dial on a cold lead without a Yes: refused, and the booking never moved.
  declare es uuid; rs jsonb;
  begin
    es := _wa.fx('wa-c01s', '01011', 'cold', 'scheduled');
    insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source,
                                                 created_by, created_at, updated_at)
    values (es, _wa.at(1, 50), _wa.at(1, 65), screening_v2.phone_ist_date(_wa.at(1, 50)), 'confirmed', 'hr_manual',
            _wa.actor(), _wa.at(1), _wa.at(1));
    update screening_v2.phone_engagements set next_eligible_at = _wa.at(1, 50) where id = es;
    perform _wa.ok(s, 'scheduled_gated', _wa.gate(es, _wa.at(1, 50), 'scheduled') = 'wa_not_asked'
      and not _wa.dialable(es, _wa.at(1, 50)));
    rs := _wa.admit(es, 'scheduled', _wa.at(1, 50));
    perform _wa.ok(s, 'scheduled_refused', rs->>'mapping_status' = 'wa_not_asked'
      and _wa.next_at(es) = _wa.at(1, 50) and _wa.attempts(es) = 0, rs::text);
    update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test' where engagement_id = es;
    update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id = es and terminal_at is null;
  end;
  perform _wa.ok(s, 'no_attempt', _wa.attempts(e) = 0);
  -- Call now: a stamped request never opens a cold lead without a Yes.
  update screening_v2.phone_engagements set next_eligible_at = null where id = e;
  a := _wa.assessment(e, true, _wa.at(1, 60));
  perform _wa.ok(s, 'call_now_closed', _wa.gate(e, _wa.at(1, 61)) = 'wa_not_asked'
    and not exists (select 1 from screening_v2.list_phone_call_now_due(_wa.at(1, 61), 5, 30, false) d where d.id = e));
  -- a cycle that already reached the phone is not gated (m12).
  declare e9 uuid;
  begin
    e9 := _wa.fx('wa-c01b', '01002', 'cold');
    perform _wa.reached(e9, 0);
    perform _wa.ok(s, 'reached_dial_exempt', _wa.gate(e9, _wa.at(1)) = 'ok');
    update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _wa.at(0) where id = e9 and terminal_at is null;
  end;
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id = e and terminal_at is null;
  delete from screening_v2.partner_assessments where id = a;
end;
$$;

do $$
declare
  s constant text := 'C2_question_yes';
  e uuid; r jsonb; items jsonb; t screening_v2.whatsapp_threads%rowtype; m screening_v2.whatsapp_messages%rowtype;
begin
  e := _wa.fx('wa-c02', '01003', 'cold');
  perform _wa.beat(_wa.at(1));
  r := screening_v2.whatsapp_plan(_wa.at(1), 200, 15, 25);
  perform _wa.ok(s, 'planned', (r->>'cold_queued')::int >= 1, r::text);
  select m2.* into m from screening_v2.whatsapp_messages m2 join screening_v2.whatsapp_threads t2 on t2.id = m2.thread_id
   where t2.application_link_id = _wa.link_of(e);
  perform _wa.ok(s, 'queued_question', m.purpose = 'cold_question' and m.status = 'queued' and m.engagement_id = e
    and m.recipient_sha256 = _wa.digest_of(e));
  perform _wa.ok(s, 'gate_sending', _wa.gate(e, _wa.at(1, 1)) = 'wa_sending');
  items := _wa.send_all(_wa.at(1, 1));
  perform _wa.ok(s, 'claim_gives_number_name_title', exists (
    select 1 from jsonb_array_elements(items) i where i->>'message_id' = m.id::text
      and i->>'phone_e164' = '+919999201003' and i->>'name' = 'Asha wa-c02' and i->>'job_title' = 'wa legacy role'
      and i->>'lane' = 'cold'), items::text);
  t := _wa.thread(e);
  perform _wa.ok(s, 'asked', t.question_sent_at = _wa.at(1, 1) and t.lane = 'cold' and t.answer is null);
  perform _wa.ok(s, 'gate_awaiting', _wa.gate(e, _wa.at(1, 5)) = 'wa_awaiting_yes');
  perform _wa.ok(s, 'facts_asked', screening_v2.whatsapp_phone_facts(_wa.link_of(e), e)->>'state' = 'asked');
  r := screening_v2.whatsapp_plan(_wa.at(1, 6), 200, 15, 25);
  perform _wa.ok(s, 'never_asked_twice', (select count(*) from screening_v2.whatsapp_messages where engagement_id = e) = 1);
  -- the Yes button
  r := _wa.inbound(e, 'button', 'yes', null, null, _wa.at(1, 10));
  perform _wa.ok(s, 'yes_applied', (r->'actions'->>'yes')::int = 1, r::text);
  t := _wa.thread(e);
  perform _wa.ok(s, 'answer_yes', t.answer = 'yes' and t.answer_source = 'button' and t.answer_at = _wa.at(1, 10));
  perform _wa.ok(s, 'yes_reply_queued', exists (select 1 from screening_v2.whatsapp_messages where thread_id = t.id
    and purpose = 'reply' and reply_code in ('yes_in_hours', 'yes_soon') and status = 'queued'));
  perform _wa.ok(s, 'gate_ok', _wa.gate(e, _wa.at(1, 11)) = 'ok');
  perform _wa.ok(s, 'dialable', _wa.dialable(e, _wa.at(1, 11)));
  r := _wa.admit(e, 'initial', _wa.at(1, 11));
  perform _wa.ok(s, 'admitted', r->>'status' = 'ok', r::text);
  perform _wa.ok(s, 'chat_kept_button_label', exists (select 1 from screening_v2.whatsapp_chat_messages
    where thread_id = t.id and direction = 'in' and kind = 'button'));
end;
$$;

do $$
declare
  s constant text := 'C3_no_rescreen_late_yes';
  e uuid; e2 uuid; e3 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wa.fx('wa-c03', '01004', 'cold');
  perform _wa.beat(_wa.at(1, 20));
  perform screening_v2.whatsapp_plan(_wa.at(1, 20), 200, 15, 25);
  perform _wa.send_all(_wa.at(1, 20));
  r := _wa.inbound(e, 'button', 'no', null, null, _wa.at(1, 30));
  perform _wa.ok(s, 'no_applied', (r->'actions'->>'no')::int = 1, r::text);
  perform _wa.ok(s, 'cycle_closed', _wa.state(e) = 'cancelled/whatsapp_not_interested', _wa.state(e));
  perform _wa.ok(s, 'ledger', exists (select 1 from screening_v2.phone_call_events
    where provider_event_id = 'whatsapp:' || e and event_type = 'engagement.whatsapp_closed' and source = 'internal'
      and metadata->>'reason' = 'whatsapp_not_interested'));
  perform _wa.ok(s, 'gate_declined', _wa.gate(e, _wa.at(1, 31)) = 'wa_declined');
  perform _wa.ok(s, 'facts_no', screening_v2.whatsapp_phone_facts(_wa.link_of(e), e)->>'state' = 'no');
  perform _wa.ok(s, 'no_reply_queued', exists (select 1 from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t2 on t2.id = m.thread_id
    where t2.application_link_id = _wa.link_of(e) and m.reply_code = 'not_interested'));
  perform _wa.ok(s, 'no_do_not_call', not exists (select 1 from screening_v2.phone_suppressions where candidate_id = _wa.cand_of(e)));
  -- an HR re-screen: a new cycle on the same application is still declined, and the reconcile closes it.
  e2 := _wa.eng(_wa.link_of(e), 'eligible', 2);
  perform _wa.ok(s, 'rescreen_declined', _wa.gate(e2, _wa.at(2)) = 'wa_declined' and not _wa.dialable(e2, _wa.at(2)));
  r := _wa.admit(e2, 'initial', _wa.at(2));
  perform _wa.ok(s, 'rescreen_admit_refused', r->>'mapping_status' = 'wa_declined', r::text);
  r := screening_v2.whatsapp_reconcile(_wa.at(2, 1), 200);
  perform _wa.ok(s, 'rescreen_closed', _wa.state(e2) = 'cancelled/whatsapp_not_interested', _wa.state(e2) || r::text);
  -- a late yes: no automatic call; the team sees it; the next HR re-screen calls without asking.
  r := _wa.inbound(e, 'button', 'yes', null, null, _wa.at(2, 5));
  perform _wa.ok(s, 'late_yes', (r->'actions'->>'late_yes')::int = 1, r::text);
  t := _wa.thread(e);
  perform _wa.ok(s, 'late_yes_kept', t.late_yes_at is not null and t.needs_team and t.answer = 'yes'
    and _wa.state(e2) = 'cancelled/whatsapp_not_interested');
  perform _wa.ok(s, 'facts_late_yes', screening_v2.whatsapp_phone_facts(_wa.link_of(e), e2)->>'state' = 'late_yes');
  e3 := _wa.eng(_wa.link_of(e), 'eligible', 3);
  perform _wa.ok(s, 'next_rescreen_ok', _wa.gate(e3, _wa.at(2, 10)) = 'ok');
  update screening_v2.phone_engagements set state = 'cancelled', terminal_at = _wa.at(0) where id = e3 and terminal_at is null;
end;
$$;

do $$
declare
  s constant text := 'C4_no_reply_needs_team_undeliverable';
  e uuid; e2 uuid; e3 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  e := _wa.fx('wa-c04', '01005', 'cold');
  e2 := _wa.fx('wa-c05', '01006', 'cold');
  e3 := _wa.fx('wa-c06', '01007', 'cold');
  perform _wa.beat(_wa.at(1, 40));
  perform screening_v2.whatsapp_plan(_wa.at(1, 40), 200, 15, 25);
  -- e3: Meta refuses the recipient (not on WhatsApp).
  declare it jsonb;
  begin
    for it in select * from jsonb_array_elements(screening_v2.whatsapp_claim(_wa.at(1, 41), 50)->'items') loop
      if (it->>'thread_id')::uuid = (_wa.thread(e3)).id then
        perform screening_v2.whatsapp_settle((it->>'message_id')::uuid, 'failed', null, 'not_on_whatsapp', 'recipient', _wa.at(1, 41));
      else
        perform screening_v2.whatsapp_settle((it->>'message_id')::uuid, 'sent',
          screening_v2.sha256_hex('wamid.' || (it->>'message_id')), null, null, _wa.at(1, 41));
      end if;
    end loop;
  end;
  perform _wa.ok(s, 'undeliverable_closed', _wa.state(e3) = 'cancelled/whatsapp_undeliverable'
    and (_wa.thread(e3)).closed_reason = 'whatsapp_undeliverable' and _wa.gate(e3, _wa.at(1, 42)) = 'wa_undeliverable',
    _wa.state(e3));
  -- e2 types something the code cannot read: kept for the team, the fixed reply with the two buttons.
  r := _wa.inbound(e2, 'text', null, 'other', 'What is the salary for this job?', _wa.at(1, 50));
  t := _wa.thread(e2);
  perform _wa.ok(s, 'typed_needs_team', t.needs_team and t.answer is null, r::text);
  perform _wa.ok(s, 'typed_text_kept', exists (select 1 from screening_v2.whatsapp_chat_messages
    where thread_id = t.id and body = 'What is the salary for this job?'));
  perform _wa.ok(s, 'fallback_buttons', exists (select 1 from screening_v2.whatsapp_messages
    where thread_id = t.id and reply_code = 'fallback_buttons'));
  -- 48 hours later: e (silent) is closed as no reply; e2 (answered in words) never is.
  perform _wa.ok(s, 'gate_no_reply', _wa.gate(e, _wa.at(3, 42)) = 'wa_no_reply');
  perform _wa.ok(s, 'gate_needs_team_waits', _wa.gate(e2, _wa.at(3, 42)) = 'wa_awaiting_yes');
  r := screening_v2.whatsapp_reconcile(_wa.at(3, 42), 200);
  perform _wa.ok(s, 'no_reply_closed', _wa.state(e) = 'cancelled/whatsapp_no_reply'
    and (_wa.thread(e)).closed_reason = 'whatsapp_no_reply', _wa.state(e) || r::text);
  perform _wa.ok(s, 'needs_team_open', _wa.state(e2) = 'eligible/-' and (_wa.thread(e2)).closed_reason is null);
  perform _wa.ok(s, 'facts_no_reply', screening_v2.whatsapp_phone_facts(_wa.link_of(e), e)->>'state' = 'no_reply');
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0)
   where id in (e2) and terminal_at is null;
end;
$$;

-- The test mode: tests on (cold never on). Only links with a 0208 cold test pass are asked and
-- held; a cold link without one is not in force and dials as today.
do $$
declare s constant text := 'C5_test_mode'; e uuid; e2 uuid; r jsonb;
begin
  update screening_v2.whatsapp_control set cold_on = false, cold_first_on_at = null where control_key = 'default';
  perform _wa.route(false, false);       -- cold calling off: only test passes route
  perform _wa.wa(false, false, true);
  e := _wa.fx('wa-c07', '01008', 'cold');
  e2 := _wa.fx('wa-c08', '01009', 'cold');
  perform _wa.pass(e, 'cold', _wa.at(1, -10), _wa.at(1, 120));
  perform _wa.ok(s, 'pass_gated', _wa.gate(e, _wa.at(1)) = 'wa_not_asked');
  perform _wa.ok(s, 'pass_not_dialable', not _wa.dialable(e, _wa.at(1)));
  perform _wa.ok(s, 'no_pass_not_in_force', _wa.gate(e2, _wa.at(1)) = 'ok');
  perform _wa.beat(_wa.at(1));
  r := screening_v2.whatsapp_plan(_wa.at(1), 200, 15, 25);
  perform _wa.ok(s, 'only_pass_asked', (_wa.thread(e)).id is not null and (_wa.thread(e2)).id is null, r::text);
  perform _wa.send_all(_wa.at(1, 1));
  r := _wa.inbound(e, 'text', null, 'yes', 'Haan ji', _wa.at(1, 3));
  perform _wa.ok(s, 'typed_yes_whole_message', (_wa.thread(e)).answer = 'yes' and (_wa.thread(e)).answer_source = 'text', r::text);
  perform _wa.ok(s, 'dialable_after_yes', _wa.dialable(e, _wa.at(1, 4)));
  -- after the pass ends the thread keeps its rule (the promise holds).
  update screening_v2.whatsapp_threads set answer = null, answer_at = null, answer_source = null
   where application_link_id = _wa.link_of(e);
  perform _wa.ok(s, 'thread_keeps_rule', _wa.gate(e, _wa.at(1, 200)) = 'wa_awaiting_yes');
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0)
   where id in (e, e2) and terminal_at is null;
end;
$$;

-- Not asked for 24 hours (paused): the facts say so; never called.
do $$
declare s constant text := 'C6_not_asked_24h'; e uuid; r jsonb;
begin
  perform _wa.route(true, false);
  perform _wa.wa(false, true, false, true);     -- cold on, paused
  e := _wa.fx('wa-c09', '01010', 'cold');
  update screening_v2.phone_engagements set created_at = _wa.at(0) where id = e;
  r := screening_v2.whatsapp_plan(_wa.at(1, 30), 200, 15, 25);
  perform _wa.ok(s, 'paused_no_question', r->>'paused' = 'true' and (_wa.thread(e)).id is null, r::text);
  r := screening_v2.whatsapp_reconcile(_wa.at(1, 30), 200);
  perform _wa.ok(s, 'marked', (_wa.thread(e)).not_asked_at = _wa.at(1, 30), r::text);
  perform _wa.ok(s, 'facts_not_asked', screening_v2.whatsapp_phone_facts(_wa.link_of(e), e)->>'state' = 'not_asked');
  perform _wa.ok(s, 'still_not_called', _wa.gate(e, _wa.at(1, 31)) = 'wa_not_asked' and _wa.state(e) = 'eligible/-');
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id = e and terminal_at is null;
  perform _wa.wa(false, true, false, false);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- W the warm rule: a short notice, then the call; never held because a message could not go.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'W1_notice_then_call'; e uuid; r jsonb; m screening_v2.whatsapp_messages%rowtype;
begin
  perform _wa.route(false, false);
  perform _wa.wa(true, false);
  update screening_v2.whatsapp_control set sender_ok_at = null where control_key = 'default';
  e := _wa.fx('wa-w01', '02001');
  perform _wa.ok(s, 'sender_never_ran_ok', _wa.gate(e, _wa.at(1)) = 'ok' and _wa.dialable(e, _wa.at(1)));
  perform _wa.beat(_wa.at(1));
  perform _wa.ok(s, 'unsent_held', _wa.gate(e, _wa.at(1)) = 'wa_unsent' and not _wa.dialable(e, _wa.at(1)));
  r := _wa.admit(e, 'initial', _wa.at(1));
  perform _wa.ok(s, 'admit_parked', r->>'mapping_status' = 'wa_unsent' and _wa.next_at(e) = _wa.at(1, 15), r::text);
  update screening_v2.phone_engagements set next_eligible_at = null where id = e;
  r := screening_v2.whatsapp_plan(_wa.at(1, 1), 200, 15, 25);
  select * into m from screening_v2.whatsapp_messages where engagement_id = e;
  perform _wa.ok(s, 'queued', m.purpose = 'warm_notice' and m.status = 'queued', r::text);
  perform _wa.ok(s, 'sending_held', _wa.gate(e, _wa.at(1, 1)) = 'wa_sending');
  perform _wa.send_all(_wa.at(1, 2));
  perform _wa.ok(s, 'wait', _wa.gate(e, _wa.at(1, 5)) = 'wa_wait' and not _wa.dialable(e, _wa.at(1, 5)));
  r := _wa.admit(e, 'initial', _wa.at(1, 5));
  perform _wa.ok(s, 'wait_parks_until_10', r->>'mapping_status' = 'wa_wait' and _wa.next_at(e) = _wa.at(1, 12), r::text);
  perform _wa.ok(s, 'after_10', _wa.gate(e, _wa.at(1, 12)) = 'ok' and _wa.dialable(e, _wa.at(1, 12)));
  perform _wa.ok(s, 'facts_sent', screening_v2.whatsapp_phone_facts(_wa.link_of(e), e)->>'state' = 'notice_sent');
  r := _wa.admit(e, 'initial', _wa.at(1, 12));
  perform _wa.ok(s, 'called', r->>'status' = 'ok', r::text);
  -- the warm notice carries the name and the job title, and a warm "yes" changes nothing.
  r := _wa.inbound(e, 'text', null, 'yes', 'yes', _wa.at(1, 13));
  perform _wa.ok(s, 'warm_yes_ack', (r->'actions'->>'ack')::int = 1 and (_wa.thread(e)).answer is null, r::text);
end;
$$;

do $$
declare s constant text := 'W2_fail_open'; e1 uuid; e2 uuid; e3 uuid; e4 uuid; it jsonb; r jsonb;
begin
  e1 := _wa.fx('wa-w02', '02002');
  e2 := _wa.fx('wa-w03', '02003');
  e3 := _wa.fx('wa-w04', '02004');
  perform _wa.beat(_wa.at(1, 20));
  perform screening_v2.whatsapp_plan(_wa.at(1, 20), 200, 15, 25);
  for it in select * from jsonb_array_elements(screening_v2.whatsapp_claim(_wa.at(1, 20), 50)->'items') loop
    if (it->>'thread_id')::uuid = (_wa.thread(e1)).id then
      perform screening_v2.whatsapp_settle((it->>'message_id')::uuid, 'failed', null, 'not_on_whatsapp', 'recipient', _wa.at(1, 20));
    elsif (it->>'thread_id')::uuid = (_wa.thread(e2)).id then
      perform screening_v2.whatsapp_settle((it->>'message_id')::uuid, 'failed', null, 'meta_5xx', 'transient', _wa.at(1, 20));
    end if;
  end loop;
  perform _wa.ok(s, 'failed_ok', _wa.gate(e1, _wa.at(1, 20)) = 'ok' and _wa.dialable(e1, _wa.at(1, 20)));
  perform _wa.ok(s, 'transient_requeued', (select status from screening_v2.whatsapp_messages where engagement_id = e2) = 'queued'
    and _wa.gate(e2, _wa.at(1, 20)) = 'wa_sending');
  -- e2 and e3 still queued; the sender stops (no heartbeat): 10 minutes later both are called without.
  perform _wa.ok(s, 'stale_sender_ok', _wa.gate(e2, _wa.at(1, 31)) = 'ok' and _wa.gate(e3, _wa.at(1, 31)) = 'ok'
    and _wa.dialable(e3, _wa.at(1, 31)));
  -- an account failure pauses the sender itself; paused, warm is not held.
  perform _wa.beat(_wa.at(1, 32));
  for it in select * from jsonb_array_elements(screening_v2.whatsapp_claim(_wa.at(1, 32), 50)->'items') loop
    perform screening_v2.whatsapp_settle((it->>'message_id')::uuid, 'failed', null, 'spam_limit', 'account', _wa.at(1, 32));
  end loop;
  perform _wa.ok(s, 'auto_paused', (select paused_at is not null and pause_reason = 'spam_limit' from screening_v2.whatsapp_control));
  e4 := _wa.fx('wa-w05', '02005');
  perform _wa.ok(s, 'paused_ok', _wa.gate(e4, _wa.at(1, 33)) = 'ok' and _wa.dialable(e4, _wa.at(1, 33)));
  perform _wa.wa(true, false);
  -- a queued notice is skipped when the claim finds the sender paused.
  perform _wa.beat(_wa.at(1, 34));
  perform screening_v2.whatsapp_plan(_wa.at(1, 34), 200, 15, 25);
  perform _wa.wa(true, false, false, true);
  perform screening_v2.whatsapp_claim(_wa.at(1, 35), 50);
  perform _wa.ok(s, 'paused_claim_skips', (select status = 'skipped' and failure_code = 'paused'
    from screening_v2.whatsapp_messages where engagement_id = e4));
  perform _wa.ok(s, 'skipped_ok', _wa.gate(e4, _wa.at(1, 35)) = 'ok');
  perform _wa.ok(s, 'facts_skipped', screening_v2.whatsapp_phone_facts(_wa.link_of(e4), e4)->>'state' = 'notice_skipped');
  perform _wa.wa(true, false);
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0)
   where id in (e1, e2, e3, e4) and terminal_at is null;
end;
$$;

do $$
declare s constant text := 'W3_skip_codes'; e uuid; e2 uuid; e3 uuid; c uuid; r jsonb; m uuid;
begin
  perform _wa.beat(_wa.at(1, 40));
  -- the dialler cannot call now (before 09:00): nothing is planned, the pacing clock restarts.
  e := _wa.fx('wa-w06', '02006');
  r := screening_v2.whatsapp_plan(_wa.at(1, -70), 200, 15, 25);
  perform _wa.ok(s, 'held_outside_hours', (r->>'warm_queued')::int = 0 and (r->>'warm_skipped')::int = 0
    and (select warm_held_at = _wa.at(1, -70) from screening_v2.whatsapp_control), r::text);
  -- pacing: nothing goes while the in-flight limit is reached, until 30 minutes after it became ready.
  r := screening_v2.whatsapp_plan(_wa.at(1, 10), 200, 0, 25);
  perform _wa.ok(s, 'pacing_holds', not exists (select 1 from screening_v2.whatsapp_messages where engagement_id = e), r::text);
  perform _wa.ok(s, 'pacing_hold_is_held', _wa.gate(e, _wa.at(1, 10)) = 'wa_unsent');
  r := screening_v2.whatsapp_plan(_wa.at(1, 41), 200, 0, 25);
  perform _wa.ok(s, 'queue_slow', (select status = 'skipped' and failure_code = 'queue_slow'
    from screening_v2.whatsapp_messages where engagement_id = e), r::text);
  perform _wa.ok(s, 'queue_slow_called', _wa.gate(e, _wa.at(1, 41)) = 'ok');
  -- the daily cap
  e2 := _wa.fx('wa-w07', '02007');
  r := screening_v2.whatsapp_plan(_wa.at(1, 42), 0, 15, 25);
  perform _wa.ok(s, 'daily_cap', (select failure_code from screening_v2.whatsapp_messages where engagement_id = e2) = 'daily_cap', r::text);
  -- under 30 minutes of calling hours left: no notice, the call goes.
  e3 := _wa.fx('wa-w08', '02008');
  perform _wa.beat(_wa.at(1, 690));
  r := screening_v2.whatsapp_plan(_wa.at(1, 690), 200, 15, 25);
  perform _wa.ok(s, 'cutoff', (select failure_code from screening_v2.whatsapp_messages where engagement_id = e3) = 'cutoff'
    and _wa.gate(e3, _wa.at(1, 690)) = 'ok', r::text);
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0)
   where id in (e, e2, e3) and terminal_at is null;
end;
$$;

do $$
declare s constant text := 'W4_call_now_and_deferral'; e uuid; e2 uuid; a uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  perform _wa.beat(_wa.at(2));
  -- an honoured Call now stamp skips the notice and the wait.
  e := _wa.fx('wa-w09', '02009');
  a := _wa.assessment(e, true, _wa.at(2, -1));
  perform _wa.ok(s, 'call_now_ok', _wa.gate(e, _wa.at(2)) = 'ok' and _wa.dialable(e, _wa.at(2)));
  perform screening_v2.whatsapp_plan(_wa.at(2), 200, 15, 25);
  perform _wa.ok(s, 'call_now_no_notice', not exists (select 1 from screening_v2.whatsapp_messages where engagement_id = e));
  -- a deferral: "Call me tomorrow" wins over everything, Call now included.
  e2 := _wa.fx('wa-w10', '02010');
  perform screening_v2.whatsapp_plan(_wa.at(2, 1), 200, 15, 25);
  perform _wa.send_all(_wa.at(2, 1));
  r := _wa.inbound(e2, 'button', 'tomorrow', null, null, _wa.at(2, 3));
  t := _wa.thread(e2);
  perform _wa.ok(s, 'deferred', t.deferred_until = _wa.at(3, 5) and t.deferrals = 1, r::text || t.deferred_until::text);
  perform _wa.ok(s, 'deferred_held', _wa.gate(e2, _wa.at(2, 30)) = 'wa_deferred' and not _wa.dialable(e2, _wa.at(2, 30)));
  perform _wa.assessment(e2, true, _wa.at(2, 29));
  perform _wa.ok(s, 'deferral_beats_call_now', _wa.gate(e2, _wa.at(2, 30)) = 'wa_deferred'
    and not exists (select 1 from screening_v2.list_phone_call_now_due(_wa.at(2, 30), 5, 30, false) d where d.id = e2));
  perform _wa.ok(s, 'tomorrow_reply', exists (select 1 from screening_v2.whatsapp_messages where thread_id = t.id and reply_code = 'tomorrow'));
  perform _wa.ok(s, 'passed_no_new_notice', _wa.gate(e2, _wa.at(3, 6)) = 'ok' and _wa.dialable(e2, _wa.at(3, 6)));
  perform _wa.beat(_wa.at(3, 6));
  perform screening_v2.whatsapp_plan(_wa.at(3, 6), 200, 15, 25);
  perform _wa.ok(s, 'still_no_second_notice', (select count(*) from screening_v2.whatsapp_messages
    where engagement_id = e2 and purpose = 'warm_notice') = 1);
  r := _wa.inbound(e2, 'button', 'tomorrow', null, null, _wa.at(3, 7));
  perform _wa.ok(s, 'second_deferral', (_wa.thread(e2)).deferrals = 2, r::text);
  r := _wa.inbound(e2, 'button', 'tomorrow', null, null, _wa.at(3, 8));
  perform _wa.ok(s, 'third_refused', (r->'actions'->>'tomorrow_refused')::int = 1 and (_wa.thread(e2)).deferrals = 2
    and exists (select 1 from screening_v2.whatsapp_messages where thread_id = t.id and reply_code = 'no_more_deferrals'), r::text);
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id in (e, e2) and terminal_at is null;
  delete from screening_v2.partner_assessments where application_link_id in (_wa.link_of(e), _wa.link_of(e2));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- S STOP is never lost: paused, sending off, every application on the line.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'S1_stop'; e uuid; e2 uuid; e3 uuid; r jsonb; mid text; items jsonb;
begin
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(4));
  e := _wa.fx('wa-s01', '03001');
  perform screening_v2.whatsapp_plan(_wa.at(4), 200, 15, 25);
  perform _wa.send_all(_wa.at(4));
  perform _wa.wa(false, false, false, true);   -- switched off AND paused
  mid := screening_v2.sha256_hex('in.stop.1');
  items := jsonb_build_array(jsonb_build_object('mid_sha', mid, 'from_sha', _wa.digest_of(e),
    'kind', 'button', 'choice', 'stop', 'label', 'Don''t call me', 'at', '2026-11-06T03:40:00Z'));
  r := screening_v2.whatsapp_record_inbound(items, false, _wa.at(4, 5));
  perform _wa.ok(s, 'stop_applied', (r->'actions'->>'stop')::int = 1, r::text);
  perform _wa.ok(s, 'do_not_call', exists (select 1 from screening_v2.phone_suppressions
    where candidate_id = _wa.cand_of(e) and reason = 'candidate_opt_out' and source = 'candidate'));
  perform _wa.ok(s, 'cycle_closed', _wa.state(e) = 'cancelled/whatsapp_opt_out', _wa.state(e));
  perform _wa.ok(s, 'thread_opted_out', (_wa.thread(e)).opted_out_at = _wa.at(4, 5));
  perform _wa.ok(s, 'facts_opted_out', screening_v2.whatsapp_phone_facts(_wa.link_of(e), e)->>'state' = 'opted_out');
  -- the fixed reply still goes while paused (a reply, not a first message).
  items := screening_v2.whatsapp_claim(_wa.at(4, 6), 50)->'items';
  perform _wa.ok(s, 'stop_reply_sent_paused', exists (select 1 from jsonb_array_elements(items) i
    where i->>'reply_code' = 'stop' and i->>'name' is null), items::text);
  -- Meta retries the webhook: the duplicate is dropped.
  r := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object('mid_sha', mid, 'from_sha', _wa.digest_of(e),
    'kind', 'button', 'choice', 'stop', 'at', '2026-11-06T03:40:00Z')), false, _wa.at(4, 7));
  perform _wa.ok(s, 'duplicate_dropped', (r->>'duplicates')::int = 1 and (r->>'received')::int = 0, r::text);
  perform _wa.ok(s, 'receipt_has_no_text', (select kind = 'button' and class = 'stop' from screening_v2.whatsapp_inbound_receipts
    where provider_sha256 = mid));
  -- a whole-message STOP typed on another application of a person with two open threads and no
  -- quoted message: the whole line stops.
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(5));
  declare c uuid; mm uuid; l2 uuid; l3 uuid;
  begin
    mm := _wa.mapping('wa-s02', _wa.r('legacy'));
    c := _wa.candidate('wa-s02', '03002', _wa.r('legacy'));
    e2 := _wa.eng(_wa.link('wa-s02', '-a', mm, c));
    e3 := _wa.eng(_wa.link('wa-s02', '-b', mm, c));
    perform screening_v2.whatsapp_plan(_wa.at(5), 200, 15, 25);
    perform _wa.send_all(_wa.at(5));
    -- one notice for the person today; say we wrote to the second application on another day, so
    -- the number has two open threads.
    -- one of the two got the notice, the other was skipped: one first message per person per day.
    if (select failure_code from screening_v2.whatsapp_messages where engagement_id = e2) = 'person_day' then
      l2 := e2; e2 := e3; e3 := l2;      -- e2 = the notified one, e3 = the skipped one
    end if;
    perform _wa.ok(s, 'second_skipped_person_day', (select failure_code from screening_v2.whatsapp_messages
      where engagement_id = e3) = 'person_day' and (select status from screening_v2.whatsapp_messages
      where engagement_id = e2) = 'sent');
    -- the skipped sibling waits for the person's one notice of the day like the notified one.
    perform _wa.ok(s, 'person_day_waits', _wa.gate(e3, _wa.at(5, 3)) = 'wa_wait' and _wa.gate(e3, _wa.at(5, 11)) = 'ok',
      _wa.gate(e3, _wa.at(5, 3)));
    update screening_v2.whatsapp_threads set last_outbound_at = _wa.at(4) where application_link_id = _wa.link_of(e3);
    perform _wa.ok(s, 'two_threads', (select count(*) from screening_v2.whatsapp_threads
      where recipient_sha256 = _wa.digest_of(e2) and last_outbound_at is not null) = 2);
    r := screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_build_object(
      'mid_sha', screening_v2.sha256_hex('in.stop.2'), 'from_sha', _wa.digest_of(e2),
      'kind', 'text', 'class', 'stop', 'text', 'STOP', 'at', '2026-11-08T03:40:00Z')), false, _wa.at(6, 5));
    perform _wa.ok(s, 'ambiguous_stop_line', (r->'actions'->>'stop')::int = 1
      and _wa.state(e2) like 'cancelled/whatsapp_opt_out' and _wa.state(e3) like 'cancelled/whatsapp_opt_out'
      and (select bool_and(opted_out_at is not null) from screening_v2.whatsapp_threads where recipient_sha256 = _wa.digest_of(e2)),
      r::text || _wa.state(e2) || _wa.state(e3));
  end;
end;
$$;

do $$
declare s constant text := 'S2_stop_maybe'; e uuid; e2 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(7));
  e := _wa.fx('wa-s03', '03003');
  e2 := _wa.fx('wa-s04', '03004');
  perform screening_v2.whatsapp_plan(_wa.at(7), 200, 15, 25);
  perform _wa.send_all(_wa.at(7));
  -- a STOP phrase inside a longer message: held, asked to confirm, no do-not-call yet.
  r := _wa.inbound(e, 'text', null, 'stop_maybe', 'Please stop calling me in the morning', _wa.at(7, 2));
  t := _wa.thread(e);
  perform _wa.ok(s, 'held', t.pending_confirm = 'stop' and _wa.gate(e, _wa.at(7, 20)) = 'wa_confirm'
    and not _wa.dialable(e, _wa.at(7, 20)), r::text);
  perform _wa.ok(s, 'confirm_sent', exists (select 1 from screening_v2.whatsapp_messages where thread_id = t.id and reply_code = 'confirm_stop'));
  perform _wa.ok(s, 'no_dnc_yet', not exists (select 1 from screening_v2.phone_suppressions where candidate_id = _wa.cand_of(e)));
  -- "Call me later": the application is kept, no do-not-call, the call goes another day.
  r := _wa.inbound(e, 'button', 'later', null, null, _wa.at(7, 3));
  t := _wa.thread(e);
  perform _wa.ok(s, 'later_kept', t.pending_confirm is null and t.deferred_until = _wa.at(8, 5) and _wa.state(e) = 'eligible/-', r::text);
  -- e2 never answers the confirmation: 48 hours later this application is closed, no do-not-call.
  r := _wa.inbound(e2, 'text', null, 'stop_maybe', 'stop it, I will call back', _wa.at(7, 4));
  r := screening_v2.whatsapp_reconcile(_wa.at(9, 5), 200);
  perform _wa.ok(s, 'expired_closed', _wa.state(e2) = 'cancelled/whatsapp_opt_out'
    and not exists (select 1 from screening_v2.phone_suppressions where candidate_id = _wa.cand_of(e2)), _wa.state(e2) || r::text);
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id = e and terminal_at is null;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- O one first message per person per IST day; a crash goes to unknown and is never sent again.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'O_one_per_day'; e uuid; r jsonb; ok boolean; m screening_v2.whatsapp_messages%rowtype;
begin
  perform _wa.beat(_wa.at(10));
  e := _wa.fx('wa-o01', '04001');
  perform screening_v2.whatsapp_plan(_wa.at(10), 200, 15, 25);
  perform screening_v2.whatsapp_claim(_wa.at(10), 50);       -- the API dies before it settles
  select * into m from screening_v2.whatsapp_messages where engagement_id = e;
  perform _wa.ok(s, 'sending', m.status = 'sending');
  perform _wa.ok(s, 'sending_held_while_alive', _wa.gate(e, _wa.at(10, 3)) = 'wa_sending');
  r := screening_v2.whatsapp_reconcile(_wa.at(10, 6), 200);
  perform _wa.ok(s, 'unknown', (select status from screening_v2.whatsapp_messages where id = m.id) = 'unknown', r::text);
  perform _wa.ok(s, 'unknown_ok', _wa.gate(e, _wa.at(10, 6)) = 'ok');
  perform _wa.ok(s, 'never_claimed_again', not exists (select 1 from jsonb_array_elements(
    screening_v2.whatsapp_claim(_wa.at(10, 7), 50)->'items') i where i->>'message_id' = m.id::text));
  -- the database refuses a second first message to the number that day.
  begin
    insert into screening_v2.whatsapp_messages (thread_id, engagement_id, cycle_number, purpose, status, recipient_sha256,
                                                ist_date, created_at, status_at)
    values (m.thread_id, e, 1, 'cold_question', 'queued', m.recipient_sha256, m.ist_date, _wa.at(10, 8), _wa.at(10, 8));
    ok := false;
  exception when unique_violation then ok := true;
  end;
  perform _wa.ok(s, 'unique_person_day', ok);
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id = e and terminal_at is null;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- B W23 / W25 the sibling block, W24 parking.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  s constant text := 'B_siblings';
  mm uuid; c uuid; a uuid; b uuid; r jsonb;
begin
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(11));
  mm := _wa.mapping('wa-b01', _wa.r('legacy'));
  c := _wa.candidate('wa-b01', '05001', _wa.r('legacy'));
  a := _wa.eng(_wa.link('wa-b01', '-a', mm, c));
  b := _wa.eng(_wa.link('wa-b01', '-b', mm, c));
  update screening_v2.phone_engagements set updated_at = _wa.at(-3) where id = a;   -- a sorts first
  -- a is held only by the WhatsApp gate; b has had its message fail, so b may be called.
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
  values (_wa.link_of(b), c, 'warm', _wa.digest_of(b), _wa.at(11), _wa.at(11), _wa.at(11));
  insert into screening_v2.whatsapp_messages (thread_id, engagement_id, cycle_number, purpose, status, failure_code,
                                              recipient_sha256, ist_date, created_at, status_at)
  select t.id, b, 1, 'warm_notice', 'failed', 'test', t.recipient_sha256, screening_v2.phone_ist_date(_wa.at(11)), _wa.at(11), _wa.at(11)
    from screening_v2.whatsapp_threads t where t.application_link_id = _wa.link_of(b);
  perform _wa.ok(s, 'a_gate_only', _wa.gate(a, _wa.at(11)) = 'wa_unsent' and screening_v2.whatsapp_dialable_ungated(a, _wa.at(11)));
  -- the bypass ends with the call: the next gate read holds again, and a nested call keeps the outer value.
  perform _wa.ok(s, 'bypass_ends', coalesce(current_setting('hiku.whatsapp_gate', true), '') = ''
    and _wa.gate(a, _wa.at(11)) = 'wa_unsent');
  perform screening_v2.whatsapp_row_ready(a, _wa.at(11), false);
  perform _wa.ok(s, 'bypass_ends_nested', coalesce(current_setting('hiku.whatsapp_gate', true), '') = ''
    and _wa.gate(a, _wa.at(11)) = 'wa_unsent');
  perform set_config('hiku.whatsapp_gate', 'bypass', true);
  perform screening_v2.whatsapp_dialable_ungated(a, _wa.at(11));
  perform _wa.ok(s, 'bypass_outer_kept', current_setting('hiku.whatsapp_gate', true) = 'bypass');
  perform set_config('hiku.whatsapp_gate', '', true);
  perform _wa.ok(s, 'b_dialable', _wa.dialable(b, _wa.at(11)));
  perform _wa.ok(s, 'b_not_blocked', not screening_v2.phone_due_sibling_blocked(b, _wa.at(11), 30, false));
  perform _wa.ok(s, 'without_hunk_would_block', _wa.sib_orig(b, _wa.at(11), 30, false));
  perform _wa.ok(s, 'b_in_due_read', exists (select 1 from screening_v2.list_phone_due(_wa.at(11), 200, 30, null, false) d where d.id = b));
  r := _wa.admit(b, 'initial', _wa.at(11));
  perform _wa.ok(s, 'b_called', r->>'status' = 'ok', r::text);
  -- Guard A: a is refused while b's call is live, even with its own gate passed.
  insert into screening_v2.whatsapp_messages (thread_id, engagement_id, cycle_number, purpose, status, failure_code,
                                              recipient_sha256, ist_date, created_at, status_at)
  select t.id, a, 1, 'warm_notice', 'skipped', 'person_day', t.recipient_sha256, screening_v2.phone_ist_date(_wa.at(11)), _wa.at(11), _wa.at(11)
    from screening_v2.whatsapp_threads t where t.application_link_id = _wa.link_of(b);
  update screening_v2.phone_call_attempts set state = 'ringing', lease_owner = 'wa', lease_expires_at = _wa.at(11, 10)
   where engagement_id = b;     -- b's call is ringing now
  perform _wa.ok(s, 'a_gate_passed', _wa.gate(a, _wa.at(11, 1)) = 'ok');
  r := _wa.admit(a, 'initial', _wa.at(11, 1));
  perform _wa.ok(s, 'guard_a', r->>'status' = 'candidate_call_in_flight' and _wa.attempts(a) = 0, r::text);
  -- Guard B: once b's call ended, a is still refused today (called today on another application).
  update screening_v2.phone_call_attempts set state = 'ended', outcome_class = 'no_answer', ended_at = _wa.at(11, 2)
   where engagement_id = b;
  update screening_v2.phone_engagements set state = 'awaiting_retry', next_eligible_at = _wa.at(12) where id = b;
  r := _wa.admit(a, 'initial', _wa.at(11, 5));
  perform _wa.ok(s, 'guard_b', r->>'status' = 'candidate_daily_attempt_exists' and _wa.attempts(a) = 0, r::text);
end;
$$;

do $$
declare s constant text := 'B_siblings_still_block'; mm uuid; c uuid; a uuid; b uuid; r jsonb;
begin
  perform _wa.beat(_wa.at(13));
  -- W23: a sibling dialled today (no answer) and held by the gate (it asked to be called
  -- tomorrow) still blocks.
  mm := _wa.mapping('wa-b02', _wa.r('legacy'));
  c := _wa.candidate('wa-b02', '05002', _wa.r('legacy'));
  a := _wa.eng(_wa.link('wa-b02', '-a', mm, c));
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256, deferred_until,
                                             deferral_cycle, deferrals, last_activity_at, created_at, updated_at)
  values (_wa.link_of(a), c, 'warm', _wa.digest_of(a), _wa.at(14, 5), 1, 1, _wa.at(13), _wa.at(13), _wa.at(13));
  b := _wa.eng(_wa.link('wa-b02', '-b', mm, c));
  update screening_v2.phone_engagements set updated_at = _wa.at(-3) where id = a;
  insert into screening_v2.phone_call_attempts (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  values (a, 1, 0, 'initial', 'ended', 'no_answer', screening_v2.phone_ist_date(_wa.at(13)), 1, 'eligible', _wa.at(13, -60),
          _wa.at(13, -59), _wa.at(13, -60));
  perform _wa.ok(s, 'a_gate_held', _wa.gate(a, _wa.at(13)) = 'wa_deferred', _wa.gate(a, _wa.at(13)));
  perform _wa.ok(s, 'dialled_today_blocks', screening_v2.phone_due_sibling_blocked(b, _wa.at(13), 30, false)
    and _wa.sib_orig(b, _wa.at(13), 30, false));
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id in (a, b) and terminal_at is null;
  -- W25: a sibling refused by its lane (a cold lead with cold calling off) blocks exactly as before.
  perform _wa.route(false, false);
  perform _wa.wa(true, true);
  mm := _wa.mapping('wa-b03', _wa.r('legacy'), _wa.r('cold'));
  c := _wa.candidate('wa-b03', '05003', _wa.r('legacy'));
  a := _wa.eng(_wa.link('wa-b03', '-a', mm, c, 'cold'));
  b := _wa.eng(_wa.link('wa-b03', '-b', mm, c));
  update screening_v2.phone_engagements set updated_at = _wa.at(-3) where id = a;
  perform _wa.ok(s, 'lane_refused', screening_v2.phone_route_verdict(a, 'initial', _wa.at(13)) = 'lane_off'
    and _wa.gate(a, _wa.at(13)) = 'wa_not_asked');
  perform _wa.ok(s, 'lane_sibling_blocks', screening_v2.phone_due_sibling_blocked(b, _wa.at(13), 30, false)
    and _wa.sib_orig(b, _wa.at(13), 30, false));
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id in (a, b) and terminal_at is null;
  -- W24: a warm row with a booked callback is never parked.
  a := _wa.fx('wa-b04', '05004');
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (a, _wa.at(13, 120), _wa.at(13, 135), screening_v2.phone_ist_date(_wa.at(13, 120)), 'confirmed', 'hr_manual',
          _wa.actor(), _wa.at(13), _wa.at(13));
  r := _wa.admit(a, 'initial', _wa.at(13));
  perform _wa.ok(s, 'booked_not_parked', _wa.next_at(a) is null and _wa.attempts(a) = 0, r::text);
  update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test' where engagement_id = a;
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id = a and terminal_at is null;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- F 0217 the Ashby facts; E erasure; R retention.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'F_E_R'; e uuid; a uuid; f jsonb; l uuid;
begin
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(14));
  e := _wa.fx('wa-f01', '06001');
  a := _wa.assessment(e);
  f := screening_v2.partner_phone_facts(a, _wa.at(14));
  perform _wa.ok(s, 'no_key_without_thread', not (f ? 'whatsapp'), f::text);
  perform screening_v2.whatsapp_plan(_wa.at(14), 200, 15, 25);
  perform _wa.send_all(_wa.at(14));
  f := screening_v2.partner_phone_facts(a, _wa.at(14, 1));
  perform _wa.ok(s, 'key_with_thread', f->'whatsapp'->>'lane' = 'warm' and f->'whatsapp'->>'state' = 'notice_sent'
    and (f->'whatsapp') ?& array['lane', 'state', 'at', 'until', 'needs_team']
    and (select count(*) from jsonb_object_keys(f->'whatsapp')) = 5, f::text);
  perform _wa.ok(s, 'other_keys_unchanged', (f - 'whatsapp') = (_wa.run(format(
    'select screening_v2.partner_phone_facts(%L, %L)', a, _wa.at(14, 1)), true)), f::text);
  -- the HIKU panel read
  f := screening_v2.whatsapp_candidate_view(_wa.cand_of(e));
  perform _wa.ok(s, 'panel', jsonb_array_length(f->'threads') = 1 and f->'threads'->0->>'lane' = 'warm'
    and f->'threads'->0->'messages'->0->>'kind' = 'template', f::text);
  perform _wa.ok(s, 'panel_empty', jsonb_array_length(screening_v2.whatsapp_candidate_view(gen_random_uuid())->'threads') = 0);
  -- erasure
  l := _wa.link_of(e);
  insert into screening_v2.ashby_erased_application_links (application_link_id) values (l);
  perform _wa.ok(s, 'erased', not exists (select 1 from screening_v2.whatsapp_threads where application_link_id = l)
    and not exists (select 1 from screening_v2.whatsapp_messages where engagement_id = e));
  -- retention: 90 days after the last activity, when no cycle of the link is open.
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0)
   where application_link_id in (select application_link_id from screening_v2.whatsapp_threads) and terminal_at is null;
  perform screening_v2.whatsapp_reconcile(_wa.at(14) + interval '91 days', 1000);
  perform _wa.ok(s, 'retention', not exists (select 1 from screening_v2.whatsapp_threads
    where last_activity_at < _wa.at(14) + interval '1 day'));
  perform _wa.ok(s, 'no_orphans', not exists (select 1 from screening_v2.whatsapp_chat_messages cm
    where not exists (select 1 from screening_v2.whatsapp_threads t where t.id = cm.thread_id)));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- X the chat (behind WHATSAPP_CHAT_ENABLED): words only; code decides; limits.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'X_chat'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype; it jsonb;
begin
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(15));
  e := _wa.fx('wa-x01', '07001', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(15), 200, 15, 25);
  perform _wa.send_all(_wa.at(15));
  r := _wa.inbound(e, 'text', null, 'other', 'Is this job remote?', _wa.at(15, 2), null, true);
  t := _wa.thread(e);
  perform _wa.ok(s, 'pending', t.chat_pending_at is not null and t.needs_team and t.answer is null, r::text);
  r := screening_v2.whatsapp_chat_claim(_wa.at(15, 3), 5, 300);
  it := r->'items'->0;
  perform _wa.ok(s, 'claimed', it->>'thread_id' = t.id::text and it->>'state' = 'asked'
    and it->'chat'->-1->>'text' = 'Is this job remote?' and it->>'job_title' = 'wa legacy role'
    and not (r::text like '%Asha%'), r::text);
  -- the model proposes a Yes: only buttons are sent; nothing changes until the tap.
  r := screening_v2.whatsapp_chat_settle(t.id, _wa.at(15, 3), 'confirm', null, 'yes', _wa.at(15, 4));
  t := _wa.thread(e);
  perform _wa.ok(s, 'confirm_only', t.pending_confirm = 'yes' and t.answer is null and _wa.gate(e, _wa.at(15, 4)) <> 'ok', r::text);
  r := _wa.inbound(e, 'button', 'keep', null, null, _wa.at(15, 5));
  perform _wa.ok(s, 'tap_is_yes', (_wa.thread(e)).answer = 'yes' and _wa.gate(e, _wa.at(15, 6)) = 'ok', r::text);
  -- a model reply is kept and sent as text
  r := _wa.inbound(e, 'text', null, 'other', 'What time will you call?', _wa.at(15, 7), null, true);
  r := screening_v2.whatsapp_chat_claim(_wa.at(15, 8), 5, 300);
  r := screening_v2.whatsapp_chat_settle(t.id, _wa.at(15, 8), 'reply', 'Christy will call you shortly.', null, _wa.at(15, 9));
  perform _wa.ok(s, 'reply_claimed_with_text', exists (select 1 from jsonb_array_elements(
    screening_v2.whatsapp_claim(_wa.at(15, 10), 50)->'items') i where i->>'reply_code' = 'chat'
      and i->>'text' = 'Christy will call you shortly.'));
  -- limits: 20 a day per thread (0235; was 6); then ONE limit item (the API sends one line) and silence.
  update screening_v2.whatsapp_threads set chat_turns_day = 6, chat_day = screening_v2.phone_ist_date(_wa.at(15)) where id = t.id;
  r := _wa.inbound(e, 'text', null, 'other', 'One more thing', _wa.at(15, 11), null, true);
  r := screening_v2.whatsapp_chat_claim(_wa.at(15, 12), 5, 300);
  perform _wa.ok(s, 'six_is_not_the_limit', (r->>'limited')::int = 0 and jsonb_array_length(r->'items') = 1
    and (r->'items'->0->>'limit')::boolean = false and (_wa.thread(e)).chat_limited_day is null, r::text);
  r := screening_v2.whatsapp_chat_settle(t.id, _wa.at(15, 12), 'reply', 'Answered.', null, _wa.at(15, 12));
  update screening_v2.whatsapp_threads set chat_turns_day = 20, chat_day = screening_v2.phone_ist_date(_wa.at(15)) where id = t.id;
  r := _wa.inbound(e, 'text', null, 'other', 'One more thing', _wa.at(15, 13), null, true);
  r := screening_v2.whatsapp_chat_claim(_wa.at(15, 14), 5, 300);
  perform _wa.ok(s, 'limited', (r->>'limited')::int = 1 and jsonb_array_length(r->'items') = 1
    and (r->'items'->0->>'limit')::boolean
    and (_wa.thread(e)).chat_limited_day = screening_v2.phone_ist_date(_wa.at(15))
    and (_wa.thread(e)).chat_turns_day = 20
    and not exists (select 1 from screening_v2.whatsapp_messages m where m.thread_id = t.id and m.reply_code like 'fallback%'), r::text);
  r := _wa.inbound(e, 'text', null, 'other', 'Hello?', _wa.at(15, 15), null, true);
  perform _wa.ok(s, 'silent_after_limit', (r->'actions'->>'quiet')::int = 1 and (r->'actions'->>'fallback') is null
    and not exists (select 1 from screening_v2.whatsapp_messages m where m.thread_id = t.id and m.reply_code like 'fallback%'), r::text);
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0) where id = e and terminal_at is null;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- V  the review fixes (F1 to F15, 2026-12-17). Each scenario starts from a quiet floor: every
--    waiting cycle of the earlier scenarios is closed, so the planner sees only its own rows.
-- ═══════════════════════════════════════════════════════════════════════
create function _wa.quiet() returns void language sql as $$
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'test', terminal_at = _wa.at(0)
   where terminal_at is null and state in ('pending_prereqs', 'eligible', 'awaiting_retry');
$$;
-- One inbound message with no quoted message (typed in the chat), optionally with a button's thread.
create function _wa.raw_in(p_digest text, p_kind text, p_choice text, p_class text, p_text text,
                           p_at timestamptz, p_now timestamptz, p_hint uuid default null)
returns jsonb language sql as $$
  select screening_v2.whatsapp_record_inbound(jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
    'mid_sha', screening_v2.sha256_hex('in.' || gen_random_uuid()::text),
    'from_sha', p_digest, 'thread_hint', p_hint::text,
    'kind', p_kind, 'choice', p_choice, 'class', p_class, 'text', p_text, 'label', p_choice,
    'at', to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))), false, p_now);
$$;
create function _wa.cold_questions(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.whatsapp_messages m
    join screening_v2.whatsapp_threads t on t.id = m.thread_id
   where t.application_link_id = _wa.link_of(p_eng) and m.purpose = 'cold_question';
$$;

-- F1: the candidate's own deferral wins on both lanes, every kind but reconnect.
do $$
declare s constant text := 'V1_deferral_both_lanes'; e uuid; r jsonb;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(20));
  e := _wa.fx('wa-v01', '08001', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(20), 200, 1000, 200);
  perform _wa.send_all(_wa.at(20));
  r := _wa.inbound(e, 'button', 'yes', null, null, _wa.at(20, 1));
  perform _wa.ok(s, 'yes_ok', _wa.gate(e, _wa.at(20, 2)) = 'ok', r::text);
  r := _wa.inbound(e, 'button', 'tomorrow', null, null, _wa.at(20, 3));
  perform _wa.ok(s, 'cold_deferred', (r->'actions'->>'tomorrow')::int = 1
    and _wa.gate(e, _wa.at(20, 4)) = 'wa_deferred' and not _wa.dialable(e, _wa.at(20, 4)),
    r::text || ' ' || _wa.gate(e, _wa.at(20, 4)));
  perform _wa.ok(s, 'every_kind_but_reconnect', _wa.gate(e, _wa.at(20, 4), 'scheduled') = 'wa_deferred'
    and _wa.gate(e, _wa.at(20, 4), 'no_answer_retry') = 'wa_deferred'
    and _wa.gate(e, _wa.at(20, 4), 'reconnect') = 'ok');
  perform _wa.ok(s, 'after_deferral_yes_holds', _wa.gate(e, _wa.at(21, 6)) = 'ok', _wa.gate(e, _wa.at(21, 6)));
end;
$$;

-- F2: a model-proposed STOP sends the two buttons and nothing else; the taps still act.
do $$
declare s constant text := 'V2_model_stop_no_hold'; e uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  perform _wa.quiet();
  perform _wa.route(false, false);
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(22));
  e := _wa.fx('wa-v02', '08002');
  perform screening_v2.whatsapp_plan(_wa.at(22), 200, 1000, 200);
  perform _wa.send_all(_wa.at(22));
  r := _wa.inbound(e, 'text', null, 'other', 'is the call going to be long?', _wa.at(22, 1), null, true);
  t := _wa.thread(e);
  r := screening_v2.whatsapp_chat_settle(t.id, _wa.at(22, 2), 'confirm', null, 'stop', _wa.at(22, 2));
  t := _wa.thread(e);
  perform _wa.ok(s, 'buttons_sent', r->>'sent' = 'confirm_stop' and exists (select 1 from screening_v2.whatsapp_messages
    where thread_id = t.id and reply_code = 'confirm_stop'), r::text);
  perform _wa.ok(s, 'no_state', t.pending_confirm is null and t.pending_confirm_at is null, coalesce(t.pending_confirm, '-'));
  perform _wa.ok(s, 'no_hold', _wa.gate(e, _wa.at(22, 12)) = 'ok', _wa.gate(e, _wa.at(22, 12)));
  perform screening_v2.whatsapp_reconcile(_wa.at(24, 30), 1000);
  perform _wa.ok(s, 'no_auto_close', _wa.state(e) = 'eligible/-', _wa.state(e));
  r := _wa.inbound(e, 'button', 'stop', null, null, _wa.at(24, 31));
  perform _wa.ok(s, 'tap_still_stops', (r->'actions'->>'stop')::int = 1 and _wa.state(e) = 'cancelled/whatsapp_opt_out',
    r::text || ' ' || _wa.state(e));
end;
$$;

-- F3: cold switched off keeps the rule for links with a thread; the audited reset ends it for the rest.
do $$
declare s constant text := 'V3_cold_rule_reset'; e1 uuid; e2 uuid; r jsonb; v integer;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(23));
  e1 := _wa.fx('wa-v03', '08003', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(23), 200, 1000, 200);
  perform _wa.send_all(_wa.at(23));
  perform _wa.wa(false, false);
  e2 := _wa.fx('wa-v03b', '08004', 'cold');
  perform _wa.ok(s, 'rule_kept_after_off', _wa.gate(e2, _wa.at(23, 5)) = 'wa_not_asked'
    and _wa.gate(e1, _wa.at(23, 5)) = 'wa_awaiting_yes', _wa.gate(e2, _wa.at(23, 5)));
  select version into v from screening_v2.whatsapp_control where control_key = 'default';
  r := screening_v2.set_whatsapp_switch('cold_rule', true, v, _wa.actor(), _wa.at(23, 6));
  perform _wa.ok(s, 'on_refused', r->>'status' = 'invalid_request', r::text);
  update screening_v2.whatsapp_control set cold_on = true where control_key = 'default';
  r := screening_v2.set_whatsapp_switch('cold_rule', false, v, _wa.actor(), _wa.at(23, 6));
  perform _wa.ok(s, 'refused_while_cold_on', r->>'status' = 'switch_still_on', r::text);
  update screening_v2.whatsapp_control set cold_on = false where control_key = 'default';
  perform _wa.ok(s, 'status_in_force', (screening_v2.whatsapp_overview(_wa.at(23, 6))->>'cold_rule_in_force')::boolean);
  r := screening_v2.set_whatsapp_switch('cold_rule', false, v, _wa.actor(), _wa.at(23, 7));
  perform _wa.ok(s, 'reset', r->>'status' = 'ok'
    and (select cold_first_on_at is null and tests_first_on_at is null and ever_on_at is not null
           from screening_v2.whatsapp_control where control_key = 'default')
    and exists (select 1 from screening_v2.whatsapp_control_events
                 where switch_name = 'cold_rule' and not turned_on and actor_id = _wa.actor()), r::text);
  perform _wa.ok(s, 'new_lead_as_today', _wa.gate(e2, _wa.at(23, 8)) = 'ok', _wa.gate(e2, _wa.at(23, 8)));
  perform _wa.ok(s, 'thread_keeps_promise', _wa.gate(e1, _wa.at(23, 8)) = 'wa_awaiting_yes', _wa.gate(e1, _wa.at(23, 8)));
  perform _wa.ok(s, 'status_ended', not (screening_v2.whatsapp_overview(_wa.at(23, 8))->>'cold_rule_in_force')::boolean);
end;
$$;

-- F4: a typed STOP acts whatever the age of our last message; with no thread left it still
-- suppresses the person with that number. Other text keeps the 7-day limit.
do $$
declare s constant text := 'V4_stop_any_age'; e uuid; e2 uuid; r jsonb; d text;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(25));
  e := _wa.fx('wa-v04', '08005', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(25), 200, 1000, 200);
  perform _wa.send_all(_wa.at(25));
  r := _wa.raw_in(_wa.digest_of(e), 'text', null, 'other', 'hello', _wa.at(34), _wa.at(34));
  perform _wa.ok(s, 'old_text_receipt_only', (r->>'matched')::int = 0, r::text);
  r := _wa.raw_in(_wa.digest_of(e), 'text', null, 'stop', 'STOP', _wa.at(34, 1), _wa.at(34, 1));
  perform _wa.ok(s, 'stop_after_9_days', (r->'actions'->>'stop')::int = 1 and (_wa.thread(e)).opted_out_at is not null
    and exists (select 1 from screening_v2.phone_suppressions where candidate_id = _wa.cand_of(e)
                 and reason = 'candidate_opt_out'), r::text);
  e2 := _wa.fx('wa-v04b', '08006', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(25, 1), 200, 1000, 200);
  perform _wa.send_all(_wa.at(25, 1));
  d := _wa.digest_of(e2);
  delete from screening_v2.whatsapp_threads where application_link_id = _wa.link_of(e2);   -- the 90-day clean-up
  r := _wa.raw_in(d, 'text', null, 'stop', 'STOP', _wa.at(34, 2), _wa.at(34, 2));
  perform _wa.ok(s, 'stop_without_thread', exists (select 1 from screening_v2.phone_suppressions
    where candidate_id = _wa.cand_of(e2) and reason = 'candidate_opt_out'), r::text);
end;
$$;

-- F5: wa_unsent only when the planner could plan the row now (not with a test gate armed or halted).
do $$
declare s constant text := 'V5_unsent_only_when_plannable'; e uuid; g uuid;
begin
  perform _wa.quiet();
  perform _wa.route(false, false);
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(26));
  e := _wa.fx('wa-v05', '08007');
  perform _wa.ok(s, 'unsent_before', _wa.gate(e, _wa.at(26, 1)) = 'wa_unsent', _wa.gate(e, _wa.at(26, 1)));
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, created_at, expires_at)
  values (_wa.cand_of(e), e, _wa.actor(), 'wa-v05-gate', _wa.at(26), _wa.at(26, 60)) returning id into g;
  perform _wa.ok(s, 'test_gate_ok', _wa.gate(e, _wa.at(26, 1)) = 'ok', _wa.gate(e, _wa.at(26, 1)));
  update screening_v2.phone_test_gates set consumed_at = _wa.at(26, 2) where id = g;
  update screening_v2.phone_control set halted_at = _wa.at(26, 2), halt_reason = 'operator_pause', halt_actor_id = _wa.actor()
   where control_key = 'default';
  perform _wa.ok(s, 'halted_ok', _wa.gate(e, _wa.at(26, 3)) = 'ok', _wa.gate(e, _wa.at(26, 3)));
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  perform _wa.ok(s, 'unsent_after', _wa.gate(e, _wa.at(26, 4)) = 'wa_unsent', _wa.gate(e, _wa.at(26, 4)));
end;
$$;

-- F6: a typed "no" on a warm thread asks first; the tap acts at once.
do $$
declare s constant text := 'V6_warm_typed_no_asks'; e uuid; r jsonb;
begin
  perform _wa.quiet();
  perform _wa.route(false, false);
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(27));
  e := _wa.fx('wa-v06', '08008');
  perform screening_v2.whatsapp_plan(_wa.at(27), 200, 1000, 200);
  perform _wa.send_all(_wa.at(27));
  r := _wa.inbound(e, 'text', null, 'no', 'No', _wa.at(27, 1));
  perform _wa.ok(s, 'confirm_first', (r->'actions'->>'confirm_no')::int = 1 and _wa.state(e) = 'eligible/-'
    and (_wa.thread(e)).answer is null and exists (select 1 from screening_v2.whatsapp_messages m
      where m.thread_id = (_wa.thread(e)).id and m.reply_code = 'confirm_no'), r::text || ' ' || _wa.state(e));
  r := _wa.inbound(e, 'button', 'no', null, null, _wa.at(27, 2));
  perform _wa.ok(s, 'tap_acts', _wa.state(e) = 'cancelled/whatsapp_not_interested', r::text || ' ' || _wa.state(e));
end;
$$;

-- F7: a "try later" failure (131049, 130472) asks again the next IST day, three tries in all.
do $$
declare s constant text := 'V7_try_later'; e uuid;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(28));
  e := _wa.fx('wa-v07', '08009', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(28), 200, 1000, 200);
  perform _wa.send_all(_wa.at(28), 'failed', 'later');
  perform _wa.ok(s, 'left_open', (_wa.thread(e)).closed_reason is null and _wa.state(e) = 'eligible/-'
    and _wa.gate(e, _wa.at(28, 1)) = 'wa_not_asked', _wa.state(e));
  perform screening_v2.whatsapp_plan(_wa.at(28, 1), 200, 1000, 200);
  perform _wa.ok(s, 'not_same_day', _wa.cold_questions(e) = 1, _wa.cold_questions(e)::text);
  perform _wa.beat(_wa.at(29));
  perform screening_v2.whatsapp_plan(_wa.at(29), 200, 1000, 200);
  perform _wa.ok(s, 'next_day', _wa.cold_questions(e) = 2, _wa.cold_questions(e)::text);
  perform _wa.send_all(_wa.at(29), 'failed', 'later');
  perform _wa.beat(_wa.at(30));
  perform screening_v2.whatsapp_plan(_wa.at(30), 200, 1000, 200);
  perform _wa.send_all(_wa.at(30), 'failed', 'later');
  perform _wa.ok(s, 'third_closes', _wa.cold_questions(e) = 3 and (_wa.thread(e)).closed_reason = 'whatsapp_undeliverable'
    and _wa.state(e) = 'cancelled/whatsapp_undeliverable', _wa.state(e));
end;
$$;

-- F10: an older Yes never overrides a newer No.
do $$
declare s constant text := 'V10_older_yes'; e uuid; r jsonb;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(31));
  e := _wa.fx('wa-v10', '08010', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(31), 200, 1000, 200);
  perform _wa.send_all(_wa.at(31));
  r := _wa.inbound(e, 'button', 'no', null, null, _wa.at(31, 10));
  r := _wa.inbound(e, 'button', 'yes', null, null, _wa.at(31, 9), _wa.at(31, 11));
  perform _wa.ok(s, 'stale', (r->'actions'->>'stale')::int = 1 and (_wa.thread(e)).answer = 'no'
    and (_wa.thread(e)).late_yes_at is null, r::text);
end;
$$;

-- F11: a first message we cannot know went out is `unknown`, never sent again by itself; a cold one
-- with no status and no answer for 24 hours is asked once more the next IST day; a tap counts as sent.
do $$
declare s constant text := 'V11_unknown'; e uuid; e2 uuid; e3 uuid; r jsonb; t screening_v2.whatsapp_threads%rowtype;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(32));
  e := _wa.fx('wa-v11', '08011', 'cold');
  e2 := _wa.fx('wa-v11b', '08012', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(32), 200, 1000, 200);
  r := _wa.send_all(_wa.at(32), 'unknown');
  t := _wa.thread(e2);
  perform _wa.ok(s, 'unknown', (select bool_and(m.status = 'unknown') from screening_v2.whatsapp_messages m
      where m.thread_id in ((_wa.thread(e)).id, t.id))
    and t.last_outbound_at is not null and t.question_sent_at is not null, r::text);
  r := _wa.raw_in(_wa.digest_of(e), 'button', 'yes', null, null, _wa.at(32, 5), _wa.at(32, 5), (_wa.thread(e)).id);
  perform _wa.ok(s, 'tap_counts_as_sent', (_wa.thread(e)).answer = 'yes' and _wa.gate(e, _wa.at(32, 6)) = 'ok', r::text);
  perform screening_v2.whatsapp_plan(_wa.at(32, 30), 200, 1000, 200);
  perform _wa.beat(_wa.at(33, -2));
  perform screening_v2.whatsapp_plan(_wa.at(33, -2), 200, 1000, 200);
  perform _wa.ok(s, 'not_within_24h', _wa.cold_questions(e2) = 1, _wa.cold_questions(e2)::text);
  perform _wa.beat(_wa.at(33, 1));
  perform screening_v2.whatsapp_plan(_wa.at(33, 1), 200, 1000, 200);
  perform _wa.ok(s, 'asked_again', _wa.cold_questions(e2) = 2 and _wa.cold_questions(e) = 1,
    _wa.cold_questions(e2)::text || ' ' || _wa.cold_questions(e)::text);
  -- the reconcile's stuck send: unknown, and the number is ours to match a reply to.
  e3 := _wa.fx('wa-v11c', '08014', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(33, 2), 200, 1000, 200);
  perform screening_v2.whatsapp_claim(_wa.at(33, 3), 50);
  perform screening_v2.whatsapp_reconcile(_wa.at(33, 10), 1000);
  perform _wa.ok(s, 'stuck_unknown_has_outbound', (_wa.thread(e3)).last_outbound_at is not null
    and exists (select 1 from screening_v2.whatsapp_messages m where m.thread_id = (_wa.thread(e3)).id and m.status = 'unknown'));
end;
$$;

-- F12: only rows the API would dial: the allowlist of digests is passed per tick.
do $$
declare s constant text := 'V12_dial_allowlist'; e uuid; c uuid; p uuid;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(true, true);
  perform _wa.beat(_wa.at(35));
  e := _wa.fx('wa-v12', '08015');
  c := _wa.fx('wa-v12b', '08016', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(35), 200, 1000, 200, false, array[repeat('0', 64)]);
  perform _wa.ok(s, 'not_on_list', not exists (select 1 from screening_v2.whatsapp_messages where engagement_id in (e, c)));
  perform screening_v2.whatsapp_plan(_wa.at(35, 1), 200, 1000, 200, false, array[_wa.digest_of(e), _wa.digest_of(c)]);
  perform _wa.ok(s, 'on_list', (select count(*) from screening_v2.whatsapp_messages where engagement_id in (e, c)
    and status = 'queued') = 2);
  -- F8: a phone-parsing row held by the due read gets no first message on either lane.
  p := _wa.fx('wa-v12p', '08021', 'cold');
  update screening_v2.ashby_application_links set intake_type = 'phone_parsing' where id = _wa.link_of(p);
  perform screening_v2.whatsapp_plan(_wa.at(35, 2), 200, 1000, 200, true, null);
  perform _wa.ok(s, 'phone_parsing_held', not exists (select 1 from screening_v2.whatsapp_messages where engagement_id = p));
  perform screening_v2.whatsapp_plan(_wa.at(35, 3), 200, 1000, 200, false, null);
  perform _wa.ok(s, 'phone_parsing_released', exists (select 1 from screening_v2.whatsapp_messages where engagement_id = p));
end;
$$;

-- F13: a first message queued while paused does not hold another application's warm call.
do $$
declare s constant text := 'V13_paused_queue'; ec uuid; ew uuid;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(true, true);
  perform _wa.beat(_wa.at(36));
  ec := _wa.fx('wa-v13c', '08017', 'cold');     -- one person (one number), two applications
  ew := _wa.fx('wa-v13w', '08017');
  perform screening_v2.whatsapp_plan(_wa.at(36), 200, 1000, 200);
  perform _wa.ok(s, 'cold_queued_warm_skipped', (select status from screening_v2.whatsapp_messages where engagement_id = ec) = 'queued'
    and (select failure_code from screening_v2.whatsapp_messages where engagement_id = ew) = 'person_day');
  perform _wa.wa(true, true, false, true);
  perform screening_v2.whatsapp_claim(_wa.at(36, 1), 50);
  perform _wa.beat(_wa.at(36, 2));
  perform _wa.ok(s, 'warm_not_held', _wa.gate(ew, _wa.at(36, 3)) = 'ok', _wa.gate(ew, _wa.at(36, 3)));
end;
$$;

-- F15: a notice whose row can no longer be dialled today does not count for pacing.
do $$
declare s constant text := 'V15_pacing'; a uuid; b uuid; d uuid; v jsonb;
begin
  perform _wa.quiet();
  perform _wa.route(false, false);
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(37));
  a := _wa.fx('wa-v15', '08018');
  perform screening_v2.whatsapp_plan(_wa.at(37), 200, 15, 200);
  perform _wa.send_all(_wa.at(37));
  update screening_v2.phone_engagements set next_eligible_at = _wa.at(38) where id = a;
  b := _wa.fx('wa-v15b', '08019');
  perform _wa.beat(_wa.at(37, 40));
  perform screening_v2.whatsapp_plan(_wa.at(37, 40), 200, 15, 200);
  perform _wa.ok(s, 'other_not_blocked', (select status from screening_v2.whatsapp_messages where engagement_id = b) = 'queued',
    (select status || '/' || coalesce(failure_code, '-') from screening_v2.whatsapp_messages where engagement_id = b));
  -- a notice whose row became undialable for another reason (its job paused) does not count either
  perform _wa.send_all(_wa.at(37, 40));
  update screening_v2.ashby_job_mappings set status = 'paused'
   where id = (select job_mapping_id from screening_v2.ashby_application_links where id = _wa.link_of(b));
  d := _wa.fx('wa-v15d', '08020');
  perform _wa.beat(_wa.at(37, 75));
  perform screening_v2.whatsapp_plan(_wa.at(37, 75), 200, 15, 200);
  perform _wa.ok(s, 'undialable_not_counted', (select status from screening_v2.whatsapp_messages where engagement_id = d) = 'queued',
    (select status || '/' || coalesce(failure_code, '-') from screening_v2.whatsapp_messages where engagement_id = d));
  v := screening_v2.whatsapp_overview(_wa.at(37, 76));
  perform _wa.ok(s, 'status_skipped_by_code', jsonb_typeof(v->'skipped_today') = 'object', v::text);
end;
$$;

-- Recheck N1: a lead whose question never reached them is not stranded when cold goes off and the
-- rule is ended; one that was really asked keeps its promise.
do $$
declare s constant text := 'V16_never_asked_not_stranded'; e uuid; x uuid; k uuid; r jsonb; v integer;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(40));
  e := _wa.fx('wa-v16', '08031', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(40), 200, 1000, 200);
  perform _wa.send_all(_wa.at(40), 'failed', 'later');
  k := _wa.fx('wa-v16k', '08032', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(40, 1), 200, 1000, 200);
  perform _wa.send_all(_wa.at(40, 1));
  x := _wa.fx('wa-v16x', '08033', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(40, 2), 200, 1000, 200);       -- queued, never claimed
  perform _wa.ok(s, 'held_while_in_force', _wa.gate(e, _wa.at(40, 3)) = 'wa_not_asked'
    and _wa.gate(x, _wa.at(40, 3)) = 'wa_sending' and _wa.gate(k, _wa.at(40, 3)) = 'wa_awaiting_yes', _wa.gate(e, _wa.at(40, 3)));
  perform _wa.wa(false, false);
  perform _wa.ok(s, 'still_held_until_ended', _wa.gate(e, _wa.at(40, 4)) = 'wa_not_asked', _wa.gate(e, _wa.at(40, 4)));
  select version into v from screening_v2.whatsapp_control where control_key = 'default';
  r := screening_v2.set_whatsapp_switch('cold_rule', false, v, _wa.actor(), _wa.at(40, 5));
  perform _wa.ok(s, 'failed_try_as_today', r->>'status' = 'ok' and _wa.gate(e, _wa.at(40, 6)) = 'ok'
    and _wa.dialable(e, _wa.at(40, 6)), r::text || ' ' || _wa.gate(e, _wa.at(40, 6)));
  perform _wa.ok(s, 'asked_keeps_promise', _wa.gate(k, _wa.at(40, 6)) = 'wa_awaiting_yes', _wa.gate(k, _wa.at(40, 6)));
  perform screening_v2.whatsapp_reconcile(_wa.at(41), 1000);
  perform _wa.ok(s, 'expired_queue_as_today', _wa.gate(x, _wa.at(41, 1)) = 'ok', _wa.gate(x, _wa.at(41, 1)));
end;
$$;

-- Recheck N9: a question Meta accepted and then failed was never delivered: it goes back to "not
-- asked", is asked again, and is never closed as "no reply" on the failed question's clock.
do $$
declare s constant text := 'V17_failed_after_accept'; e uuid; t screening_v2.whatsapp_threads%rowtype; h text;
begin
  perform _wa.quiet();
  perform _wa.route(true, false);
  perform _wa.wa(false, true);
  perform _wa.beat(_wa.at(43));
  e := _wa.fx('wa-v17', '08034', 'cold');
  perform screening_v2.whatsapp_plan(_wa.at(43), 200, 1000, 200);
  perform _wa.send_all(_wa.at(43));
  perform _wa.ok(s, 'asked', (_wa.thread(e)).question_sent_at is not null);
  select m.provider_sha256 into h from screening_v2.whatsapp_messages m where m.thread_id = (_wa.thread(e)).id;
  perform screening_v2.whatsapp_apply_statuses(jsonb_build_array(jsonb_build_object(
    'id_sha', h, 'status', 'failed', 'code', 'meta_131049', 'kind', 'later')), _wa.at(43, 5));
  t := _wa.thread(e);
  perform _wa.ok(s, 'clock_cleared', t.question_sent_at is null and t.closed_reason is null
    and _wa.gate(e, _wa.at(43, 6)) = 'wa_not_asked', _wa.gate(e, _wa.at(43, 6)));
  perform screening_v2.whatsapp_reconcile(_wa.at(45, 30), 1000);
  perform _wa.ok(s, 'not_no_reply', (_wa.thread(e)).closed_reason is null and _wa.state(e) = 'eligible/-', _wa.state(e));
  perform _wa.beat(_wa.at(45, 31));
  perform screening_v2.whatsapp_plan(_wa.at(45, 31), 200, 1000, 200);
  perform _wa.send_all(_wa.at(45, 31));
  perform _wa.ok(s, 'asked_again', _wa.cold_questions(e) = 2 and (_wa.thread(e)).question_sent_at = _wa.at(45, 31));
  perform screening_v2.whatsapp_reconcile(_wa.at(47, 32), 1000);
  perform _wa.ok(s, 'no_reply_after_48h', _wa.state(e) = 'cancelled/whatsapp_no_reply', _wa.state(e));
end;
$$;

-- Recheck N5: a slot the candidate booked on a call is their later word and is called at its time; a
-- slot booked by staff waits for the candidate's own "tomorrow", like Call now (F1).
do $$
declare s constant text := 'V18_booked_after_deferral'; e uuid; a uuid; r jsonb;
begin
  perform _wa.quiet();
  perform _wa.route(false, false);
  perform _wa.wa(true, false);
  perform _wa.beat(_wa.at(49));
  e := _wa.fx('wa-v18', '08035');
  perform screening_v2.whatsapp_plan(_wa.at(49), 200, 1000, 200);
  perform _wa.send_all(_wa.at(49));
  r := _wa.inbound(e, 'button', 'tomorrow', null, null, _wa.at(49, 1));
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, source)
  values (e, _wa.at(49, 120), _wa.at(49, 150), screening_v2.phone_ist_date(_wa.at(49, 120)), 'hr_manual') returning id into a;
  perform _wa.ok(s, 'staff_slot_waits', _wa.gate(e, _wa.at(49, 120), 'scheduled') = 'wa_deferred', _wa.gate(e, _wa.at(49, 120), 'scheduled'));
  update screening_v2.phone_appointments set source = 'candidate_voice' where id = a;
  perform _wa.ok(s, 'own_slot_kept', _wa.gate(e, _wa.at(49, 120), 'scheduled') = 'ok', _wa.gate(e, _wa.at(49, 120), 'scheduled'));
  perform _wa.ok(s, 'other_kinds_still_wait', _wa.gate(e, _wa.at(49, 120)) = 'wa_deferred', _wa.gate(e, _wa.at(49, 120)));
  update screening_v2.phone_appointments set status = 'cancelled' where id = a;
  perform _wa.ok(s, 'cancelled_slot_waits', _wa.gate(e, _wa.at(49, 120), 'scheduled') = 'wa_deferred');
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _wa.result;
  raise notice 'REPORT >> whatsapp: % checks passed', n;
end;
$$;

rollback;
