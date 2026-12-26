-- =====================================================================
-- 0253 assertions (M064 WP-B): the call-back line on real rows.
--
-- Run against the complete migration chain, in ONE transaction that is rolled back (safe to run
-- twice). Self-contained: every fixture is a plain insert here; no helper from
-- scripts/phone-canary/fixtures.sql. A failed check raises 'm064_callback FAIL <scenario>/<check>: ...'.
-- On success the last statement raises a NOTICE starting 'REPORT >>' with the count.
-- The dialler halt (phone_control) is set only inside this transaction and restored to the value it
-- had, as whatsapp_tap_assert.sql does; the transaction is rolled back at the end either way.
-- No phone number appears here: every number is built from parts by _m064cb.num / _m064cb.line_no,
-- and the last block proves no inbound row holds one.
--
--   C00  catalog: the eight functions, signatures and answers, definer, search_path the only SET
--        clause, grants (six to service_role, press/retention none), no clock text and no catch-all
--        handler in any body, comments included (AC-B26 text rule)
--   C01  retention: 50 oldest per call, from answer and from hangup, newer rows untouched (AC-B15)
--   C02  answer: invalid input, caller_valid, called line (active / retired / released / unknown),
--        replay (AC-B9, AC-B14, AC-B36)
--   C03  the press-1 match: 7-day window, infra-only, two candidates on one number (AC-B12, AC-B13)
--   C04  greetings: window edges, the 121st call in an hour, the 7th matched call in 24 hours
--        (AC-B8 SQL side, AC-B10, AC-B11)
--   C05  digits: stale cases, unmatched press 1, double press, closed greeting, other keys
--        (AC-B16, AC-B17, AC-B18, AC-B27, AC-B28)
--   C06  press 1 stamped on an eligible due cycle; the urgent read (10 minutes, attempt); again
--        (AC-B19)
--   C07  press 1 on awaiting_retry: one ledger row, eligible/call_now (AC-B20)
--   C08  holds: early hang-up today, first decline, infra backoff, questions grace, callback hold
--        (AC-B21)
--   C09  every other rung writes only the outcome (AC-B22); soon from awaiting_retry leaves the row
--        image and the ledger unchanged (AC-B23)
--   C10  press 9: confirm, 9-9 on two candidates, stranger, cancel, silence, already suppressed, a
--        raising suppression, a non-ok suppression, no valid From (AC-B24, AC-B25, AC-B26, AC-B37)
--   C11  hangup, a missing bill duration stays null (AC-B29 with the N7 addition)
--   C12  report: counts only, every outcome code (AC-B33)
--   C13  no inbound row holds a phone number
--   C14  press 1 with a WhatsApp booking (0246): booked; the "booking ended undialled" wait answers soon;
--        a second engagement built the same way with no appointment is stamped (AC-B44)
--   C15  9 then 9 with a live WhatsApp booking: suppressed, the booking stays scheduled, neither
--        phone_due_row_dialable nor list_phone_wa_book_due offers the row any more (AC-B45)
-- =====================================================================
\set ON_ERROR_STOP on

set client_min_messages = notice;
begin;

create schema if not exists _m064cb;
create table _m064cb.result (ord bigserial primary key, scenario text not null, check_name text not null);
create table _m064cb.nums (n text primary key);
create table _m064cb.halt (halted_at timestamptz, halt_reason text, halt_actor_id uuid);

create function _m064cb.ok(p_s text, p_c text, p_cond boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_cond is distinct from true then
    raise exception 'm064_callback FAIL %/%: %', p_s, p_c, coalesce(p_detail, 'condition not true');
  end if;
  insert into _m064cb.result (scenario, check_name) values (p_s, p_c);
end;
$$;

-- Day d of the run at 09:00 IST plus m minutes (2027-03-01 plus d days).
create function _m064cb.at(p_day integer, p_min numeric default 0)
returns timestamptz language sql immutable as $$
  select '2027-03-01T03:30:00Z'::timestamptz + make_interval(days => p_day) + p_min * interval '1 minute';
$$;
create function _m064cb.actor() returns uuid language sql immutable as $$
  select md5('m064cb:actor')::uuid;
$$;
-- A built candidate number (+91, then 9, then nine digits) and a built line number (+91 80 ...).
create function _m064cb.num(p_n integer) returns text language plpgsql as $$
declare v text := '+' || '91' || '9' || lpad(p_n::text, 9, '0');
begin
  insert into _m064cb.nums values (v) on conflict do nothing;
  return v;
end;
$$;
create function _m064cb.line_no(p_n integer) returns text language plpgsql as $$
declare v text := '+' || '91' || '80' || lpad(p_n::text, 8, '0');
begin
  insert into _m064cb.nums values (v) on conflict do nothing;
  return v;
end;
$$;
create function _m064cb.uuid(p_tag text) returns text language sql immutable as $$
  select md5('m064cb:' || p_tag)::uuid::text;
$$;
create function _m064cb.sha(p text) returns text language sql stable as $$
  select screening_v2.sha256_hex(p);
$$;

-- ── Fixtures ──────────────────────────────────────────────────────────
create table _m064cb.k (k text primary key, id uuid not null);
create function _m064cb.k(p_k text) returns uuid language sql stable as $$ select id from _m064cb.k where k = p_k; $$;

insert into screening_v2.roles (title, jd, required_skills, screening_template, is_active, bot_type)
values ('m064cb role', 'call-back fixture', '[]'::jsonb,
        jsonb_build_array(jsonb_build_object('id', 'cbq1', 'question', 'Question one?', 'mandatory', true)),
        true, null);
insert into _m064cb.k values ('role', (select id from screening_v2.roles where title = 'm064cb role'));

create function _m064cb.mapping(p_tag text) returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.ashby_job_mappings
    (external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id,
     status, delivery_mode, cold_role_id, activation_at)
  values (p_tag || '-job', _m064cb.k('role'), _m064cb.actor(), p_tag || '-hc', p_tag || '-ta',
          'enabled', 'manual', null, '2026-10-01T00:00:00Z')
  returning id into v;
  return v;
end;
$$;

create function _m064cb.candidate(p_tag text, p_phone text) returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.candidates (role_id, name, email, phone_e164, phone_valid)
  values (_m064cb.k('role'), 'Cb ' || p_tag, p_tag || '@example.test', p_phone, true)
  returning id into v;
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (v, 'granted',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
          '2026-08-04.1');
  return v;
end;
$$;

create function _m064cb.link(p_tag text, p_map uuid, p_cand uuid) returns uuid language plpgsql as $$
declare v uuid; s text;
begin
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at, call_lane)
  values (p_tag || '-app', 'ext-' || p_tag, p_tag || '-job', p_map,
          repeat('c', 64), p_cand, '2026-10-30T00:00:00Z', null)
  returning id into v;
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v, s, null, null, null, null);
  end loop;
  return v;
end;
$$;

create function _m064cb.eng(p_link uuid, p_state text default 'eligible', p_cycle integer default 1)
returns uuid language plpgsql as $$
declare v uuid; c uuid;
begin
  select l.candidate_id into c from screening_v2.ashby_application_links l where l.id = p_link;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number,
                                              terminal_at, updated_at)
  values (p_link, c, _m064cb.k('role'), p_state, p_cycle,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then _m064cb.at(-60) end, _m064cb.at(-60))
  returning id into v;
  return v;
end;
$$;

-- One application (mapping, link, engagement) for an existing candidate.
create function _m064cb.app(p_tag text, p_cand uuid, p_state text default 'eligible') returns uuid language plpgsql as $$
begin
  return _m064cb.eng(_m064cb.link(p_tag, _m064cb.mapping(p_tag), p_cand), p_state);
end;
$$;

-- A candidate on a built number with one application.
create function _m064cb.fx(p_tag text, p_n integer, p_state text default 'eligible') returns uuid language plpgsql as $$
begin
  return _m064cb.app(p_tag, _m064cb.candidate(p_tag, _m064cb.num(p_n)), p_state);
end;
$$;

-- One attempt on p_eng created at p_at.
create function _m064cb.att(p_eng uuid, p_at timestamptz, p_state text default 'ended', p_outcome text default 'no_answer',
                            p_answered boolean default false, p_kind text default 'initial',
                            p_abandon text default null, p_lease timestamptz default null,
                            p_rejection text default null)
returns uuid language plpgsql as $$
declare v_seq integer; v_day integer; v uuid; v_counted boolean;
begin
  v_counted := p_kind in ('initial', 'no_answer_retry', 'scheduled')
               and (p_state <> 'abandoned' or p_abandon is distinct from 'infra_deferred');
  select coalesce(max(attempt_seq), 0) + 1 into v_seq from screening_v2.phone_call_attempts where engagement_id = p_eng;
  if v_counted then
    select count(*) + 1 into v_day from screening_v2.phone_call_attempts a
     where a.engagement_id = p_eng and a.ist_date = screening_v2.phone_ist_date(p_at)
       and a.kind in ('initial', 'no_answer_retry', 'scheduled')
       and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
  else
    v_day := 1;
  end if;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, answered_at, ended_at, lease_owner, lease_expires_at,
     abandon_reason, rejection, created_at)
  values (p_eng, v_seq, 0, p_kind, p_state, p_outcome, screening_v2.phone_ist_date(p_at), v_day,
          'eligible', p_at, case when p_answered then p_at + interval '5 seconds' end,
          case when p_state in ('ended', 'abandoned') then p_at + interval '1 minute' end,
          case when p_lease is not null then 'm064cb' end, p_lease, p_abandon, p_rejection, p_at)
  returning id into v;
  return v;
end;
$$;

create function _m064cb.cand_of(p_eng uuid) returns uuid language sql stable as $$
  select candidate_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _m064cb.link_of(p_eng uuid) returns uuid language sql stable as $$
  select application_link_id from screening_v2.phone_engagements where id = p_eng;
$$;
create function _m064cb.img(p_eng uuid) returns jsonb language sql stable as $$
  select to_jsonb(e) from screening_v2.phone_engagements e where e.id = p_eng;
$$;
create function _m064cb.state(p_eng uuid) returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') from screening_v2.phone_engagements where id = p_eng;
$$;
create function _m064cb.next_at(p_eng uuid) returns timestamptz language sql stable as $$
  select next_eligible_at from screening_v2.phone_engagements where id = p_eng;
$$;
create function _m064cb.ledger(p_eng uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_call_events
   where engagement_id = p_eng and provider_event_id like 'callback:%';
$$;
create function _m064cb.listed(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select exists (select 1 from screening_v2.list_phone_callback_due(p_now, 5, 30, false) d where d.id = p_eng);
$$;
create function _m064cb.ans(p_tag text, p_from text, p_to text, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.phone_callback_answer(_m064cb.uuid(p_tag), p_from, p_to, p_now);
$$;
create function _m064cb.dig(p_tag text, p_digits text, p_from text, p_now timestamptz) returns jsonb language sql as $$
  select screening_v2.phone_callback_digits(_m064cb.uuid(p_tag), p_digits, p_from, p_now);
$$;
create function _m064cb.hang(p_tag text, p_bill integer, p_now timestamptz) returns text language sql as $$
  select screening_v2.phone_callback_hangup(_m064cb.uuid(p_tag), p_bill, p_now);
$$;
create function _m064cb.row(p_tag text) returns screening_v2.phone_inbound_calls language sql stable as $$
  select i.* from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = _m064cb.uuid(p_tag);
$$;
create function _m064cb.rows(p_tag text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = _m064cb.uuid(p_tag);
$$;
-- The halt, set and restored to exactly what it was (inside this transaction only).
create function _m064cb.halt_on(p_at timestamptz) returns void language plpgsql as $$
begin
  delete from _m064cb.halt;
  insert into _m064cb.halt select halted_at, halt_reason, halt_actor_id from screening_v2.phone_control
   where control_key = 'default';
  update screening_v2.phone_control set halted_at = p_at, halt_reason = 'operator_pause', halt_actor_id = _m064cb.actor()
   where control_key = 'default';
end;
$$;
create function _m064cb.halt_restore() returns void language plpgsql as $$
begin
  update screening_v2.phone_control c
     set halted_at = h.halted_at, halt_reason = h.halt_reason, halt_actor_id = h.halt_actor_id
    from _m064cb.halt h
   where c.control_key = 'default';
end;
$$;

-- Press 1 on a matched call and prove the rung wrote only the outcome.
create function _m064cb.rung(p_s text, p_tag text, p_eng uuid, p_from text, p_at timestamptz, p_want text)
returns void language plpgsql as $$
declare v_img jsonb; r jsonb; v_in screening_v2.phone_inbound_calls%rowtype;
begin
  r := _m064cb.ans(p_tag, p_from, null, p_at);
  perform _m064cb.ok(p_s, p_tag || ' matched', (_m064cb.row(p_tag)).matched_engagement_id = p_eng, r::text);
  v_img := _m064cb.img(p_eng);
  r := _m064cb.dig(p_tag, '1', p_from, p_at + interval '20 seconds');
  perform _m064cb.ok(p_s, p_tag || ' ' || p_want, r = jsonb_build_object('status', 'ok', 'say', 'press1', 'outcome', p_want), r::text);
  v_in := _m064cb.row(p_tag);
  perform _m064cb.ok(p_s, p_tag || ' only_outcome', v_in.outcome = p_want and v_in.callback_at is null
    and v_in.callback_engagement_id is null and v_in.step = 'done' and v_in.key_pressed = '1');
  perform _m064cb.ok(p_s, p_tag || ' engagement_untouched', _m064cb.img(p_eng) = v_img);
  perform _m064cb.ok(p_s, p_tag || ' no_ledger', _m064cb.ledger(p_eng) = 0);
  perform _m064cb.ok(p_s, p_tag || ' not_listed', not _m064cb.listed(p_eng, p_at + interval '30 seconds'));
end;
$$;

create function _m064cb.tomorrow_open(p_now timestamptz) returns timestamptz language sql stable as $$
  select screening_v2.phone_next_window_open(
    (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata');
$$;

-- The routing switches off (every legacy row routes ok) and WhatsApp never on (the gate answers ok),
-- inside this transaction.
update screening_v2.phone_routing_control
   set cold_on = false, warm_on = false, cold_on_at = null, warm_on_at = null,
       cold_first_on_at = null, warm_first_on_at = null, new_lead_ids = '{}'::text[]
 where control_key = 'default';
update screening_v2.whatsapp_control
   set warm_on = false, cold_on = false, tests_on = false, ever_on_at = null
 where control_key = 'default';

-- Caller lines: active, retired, released.
insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, state, rented_on, retired_at, released_at)
values ('0001', _m064cb.sha(_m064cb.line_no(1)), 'ST_m064cb1', 'active', date '2027-01-01', null, null),
       ('0002', _m064cb.sha(_m064cb.line_no(2)), 'ST_m064cb1', 'retired', date '2026-12-01', '2027-02-01T00:00:00Z', null),
       ('0003', _m064cb.sha(_m064cb.line_no(3)), 'ST_m064cb3', 'released', date '2026-11-01', '2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z');
insert into _m064cb.k select 'line' || label, id from screening_v2.phone_caller_lines where livekit_trunk_id like 'ST\_m064cb%';

-- ═══════════════════════════════════════════════════════════════════════
-- C00 catalog.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C00_catalog'; r record; n integer := 0;
  v_sig jsonb := jsonb_build_object(
    'phone_inbound_retention', jsonb_build_array('p_now timestamp with time zone', 'void', 'plpgsql', 'v', false),
    'phone_callback_answer', jsonb_build_array('p_call_uuid text, p_from text, p_to text, p_now timestamp with time zone', 'jsonb', 'plpgsql', 'v', true),
    'phone_callback_digits', jsonb_build_array('p_call_uuid text, p_digits text, p_from text, p_now timestamp with time zone', 'jsonb', 'plpgsql', 'v', true),
    'phone_callback_press', jsonb_build_array('p_inbound_id uuid, p_now timestamp with time zone', 'text', 'plpgsql', 'v', false),
    'phone_callback_honoured', jsonb_build_array('p_engagement_id uuid, p_now timestamp with time zone', 'boolean', 'sql', 's', true),
    'list_phone_callback_due', jsonb_build_array('p_now timestamp with time zone, p_limit integer, p_reconnect_backoff_seconds integer, p_exclude_phone_parsing boolean',
      'TABLE(id uuid, state text, candidate_id uuid, role_id uuid, session_id uuid, next_eligible_at timestamp with time zone, no_answer_attempts integer, updated_at timestamp with time zone)', 'sql', 's', true),
    'phone_callback_hangup', jsonb_build_array('p_call_uuid text, p_bill_seconds integer, p_now timestamp with time zone', 'text', 'plpgsql', 'v', true),
    'phone_callback_report', jsonb_build_array('p_from date, p_to date', 'jsonb', 'sql', 's', true));
begin
  for r in select p.oid, p.proname, p.prosecdef, p.proconfig, p.provolatile, p.prosrc, p.proacl, l.lanname,
                  pg_get_function_identity_arguments(p.oid) as args, pg_get_function_result(p.oid) as res
             from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace join pg_language l on l.oid = p.prolang
            where ns.nspname = 'screening_v2' and v_sig ? p.proname loop
    n := n + 1;
    perform _m064cb.ok(s, 'args ' || r.proname, r.args = v_sig -> r.proname ->> 0, r.args);
    perform _m064cb.ok(s, 'result ' || r.proname, r.res = v_sig -> r.proname ->> 1, r.res);
    perform _m064cb.ok(s, 'language ' || r.proname, r.lanname = v_sig -> r.proname ->> 2, r.lanname);
    perform _m064cb.ok(s, 'volatility ' || r.proname, r.provolatile::text = v_sig -> r.proname ->> 3, r.provolatile::text);
    perform _m064cb.ok(s, 'definer ' || r.proname, r.prosecdef);
    perform _m064cb.ok(s, 'only_search_path ' || r.proname,
      r.proconfig = array['search_path=pg_catalog, screening_v2'], coalesce(r.proconfig::text, 'null'));
    perform _m064cb.ok(s, 'no_browser ' || r.proname,
      not has_function_privilege('anon', r.oid, 'EXECUTE') and not has_function_privilege('authenticated', r.oid, 'EXECUTE')
      and not exists (select 1 from aclexplode(coalesce(r.proacl, acldefault('f', 0::oid))) x
                       where x.grantee = 0 and x.privilege_type = 'EXECUTE'));
    perform _m064cb.ok(s, 'service_role ' || r.proname,
      has_function_privilege('service_role', r.oid, 'EXECUTE') = (v_sig -> r.proname ->> 4)::boolean);
    -- The whole body, comments included: no clock text, no catch-all handler (stricter than the policy
    -- suite, which strips comments). p_now is the only clock.
    perform _m064cb.ok(s, 'no_clock ' || r.proname,
      r.prosrc !~* '\mnow\s*\(' and r.prosrc !~* 'current_timestamp' and r.prosrc !~* 'clock_timestamp\s*\('
      and r.prosrc !~* 'statement_timestamp\s*\(' and r.prosrc !~* 'transaction_timestamp' and r.prosrc !~* 'localtimestamp');
    perform _m064cb.ok(s, 'no_when_others ' || r.proname, r.prosrc !~* 'when\s+others');
  end loop;
  perform _m064cb.ok(s, 'eight_functions_one_each', n = 8, n::text);
  -- The ladder's sqlstate; the digits step's suppression call.
  perform _m064cb.ok(s, 'press_pcb01',
    (select prosrc from pg_proc where oid = 'screening_v2.phone_callback_press(uuid,timestamptz)'::regprocedure) ~ 'errcode = ''PCB01'''
    and (select prosrc from pg_proc where oid = 'screening_v2.phone_callback_press(uuid,timestamptz)'::regprocedure) ~ 'when sqlstate ''PCB01''');
  perform _m064cb.ok(s, 'digits_calls_suppress',
    (select prosrc from pg_proc where oid = 'screening_v2.phone_callback_digits(text,text,text,timestamptz)'::regprocedure)
    ~ 'suppress_candidate_phone\(v_cid, ''candidate_opt_out'', ''candidate'', null, p_now\)');
  -- Fixture ground: an active consent template (production's state) and no halt.
  perform _m064cb.ok(s, 'active_consent_template', exists (select 1 from screening_v2.consent_templates where is_active));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C01 retention (runs first: no other inbound row of this file exists yet).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C01_retention'; i integer; n integer; v_cand uuid := md5('m064cb:erased')::uuid; r jsonb;
begin
  -- scripts/supabase-test.sh runs this file on a shared database. An inbound row another suite committed
  -- that still carries an identifier would be cleared by the same two passes and counted below. Mark such
  -- rows cleared first (undone by this file's rollback), so the 50-row limit and the oldest-first order
  -- are measured on this fixture alone. On an empty table this changes nothing.
  update screening_v2.phone_inbound_calls
     set caller_sha256 = null, matched_candidate_id = null, identifiers_cleared_at = created_at
   where caller_sha256 is not null or matched_candidate_id is not null;
  for i in 1..52 loop
    insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_sha256, caller_valid,
      matched_candidate_id, matched_engagement_id, step, outcome, created_at, updated_at)
    values (_m064cb.uuid('ret-old-' || i), 'open', _m064cb.sha('m064cb-ret-' || i), true, v_cand, v_cand,
            'done', 'unmatched', _m064cb.at(-200, i), _m064cb.at(-200, i));
  end loop;
  -- 29 days old at the answer below: untouched
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_sha256, caller_valid,
    matched_candidate_id, matched_engagement_id, step, outcome, created_at, updated_at)
  values (_m064cb.uuid('ret-new'), 'open', _m064cb.sha('m064cb-ret-new'), true, v_cand, v_cand,
          'done', 'unmatched', _m064cb.at(-179), _m064cb.at(-179));
  -- old, but no identifier: untouched
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, matched_engagement_id, step, outcome,
    created_at, updated_at)
  values (_m064cb.uuid('ret-bare'), 'open', v_cand, 'done', 'unmatched', _m064cb.at(-201), _m064cb.at(-201));

  r := _m064cb.ans('ret-trigger-1', null, null, _m064cb.at(-150));
  perform _m064cb.ok(s, 'answer_ok', r ->> 'status' = 'ok', r::text);
  select count(*) into n from screening_v2.phone_inbound_calls
   where identifiers_cleared_at = _m064cb.at(-150) and caller_sha256 is null and matched_candidate_id is null;
  perform _m064cb.ok(s, 'answer_clears_50', n = 50, n::text);
  perform _m064cb.ok(s, 'oldest_first', (_m064cb.row('ret-old-1')).identifiers_cleared_at is not null
    and (_m064cb.row('ret-old-50')).identifiers_cleared_at is not null
    and (_m064cb.row('ret-old-51')).identifiers_cleared_at is null and (_m064cb.row('ret-old-51')).caller_sha256 is not null);
  perform _m064cb.ok(s, 'cleared_row_keeps_rest', (_m064cb.row('ret-old-1')).updated_at = _m064cb.at(-150)
    and (_m064cb.row('ret-old-1')).matched_engagement_id = v_cand and (_m064cb.row('ret-old-1')).outcome = 'unmatched');
  perform _m064cb.ok(s, 'newer_untouched', (_m064cb.row('ret-new')).caller_sha256 is not null
    and (_m064cb.row('ret-new')).identifiers_cleared_at is null);
  perform _m064cb.ok(s, 'bare_untouched', (_m064cb.row('ret-bare')).identifiers_cleared_at is null
    and (_m064cb.row('ret-bare')).updated_at = _m064cb.at(-201));
  -- the hangup step runs it too (an unknown call still runs retention)
  perform _m064cb.ok(s, 'hangup_unknown', _m064cb.hang('ret-nobody', 10, _m064cb.at(-150, 1)) = 'unknown');
  select count(*) into n from screening_v2.phone_inbound_calls where identifiers_cleared_at = _m064cb.at(-150, 1);
  perform _m064cb.ok(s, 'hangup_clears_rest', n = 2 and (_m064cb.row('ret-old-52')).caller_sha256 is null, n::text);
  perform _m064cb.ok(s, 'newer_still_untouched', (_m064cb.row('ret-new')).caller_sha256 is not null);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C02 answer: input, caller_valid, the called line, replay.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C02_answer'; r jsonb; v_in screening_v2.phone_inbound_calls%rowtype; n integer;
  v_open constant jsonb := '{"status":"ok","greeting":"open","replay":false}'::jsonb;
begin
  select count(*) into n from screening_v2.phone_inbound_calls;
  perform _m064cb.ok(s, 'invalid_shape', screening_v2.phone_callback_answer('not-a-uuid', null, null, _m064cb.at(1, 60))
    = '{"status":"invalid"}'::jsonb);
  perform _m064cb.ok(s, 'invalid_upper', screening_v2.phone_callback_answer(upper(_m064cb.uuid('c02-up')), null, null, _m064cb.at(1, 60))
    = '{"status":"invalid"}'::jsonb);
  perform _m064cb.ok(s, 'invalid_null_uuid', screening_v2.phone_callback_answer(null, null, null, _m064cb.at(1, 60))
    = '{"status":"invalid"}'::jsonb);
  perform _m064cb.ok(s, 'invalid_null_now', _m064cb.ans('c02-a', null, null, null) = '{"status":"invalid"}'::jsonb);
  perform _m064cb.ok(s, 'invalid_infinite_now', _m064cb.ans('c02-a', null, null, 'infinity'::timestamptz) = '{"status":"invalid"}'::jsonb);
  perform _m064cb.ok(s, 'invalid_writes_nothing', (select count(*) from screening_v2.phone_inbound_calls) = n);

  -- a valid stranger number on the active line
  r := _m064cb.ans('c02-a', _m064cb.num(101), _m064cb.line_no(1), _m064cb.at(1, 60));
  perform _m064cb.ok(s, 'open_shape', r = v_open, r::text);
  v_in := _m064cb.row('c02-a');
  perform _m064cb.ok(s, 'valid_unmatched', v_in.caller_valid and v_in.caller_sha256 is null
    and v_in.matched_candidate_id is null and v_in.matched_engagement_id is null);
  perform _m064cb.ok(s, 'row_shape', v_in.step = 'greeted' and v_in.key_pressed is null and v_in.outcome is null
    and v_in.greeting = 'open' and v_in.created_at = _m064cb.at(1, 60) and v_in.updated_at = _m064cb.at(1, 60)
    and v_in.callback_at is null and v_in.ended_at is null);
  perform _m064cb.ok(s, 'active_line', v_in.caller_line_id = _m064cb.k('line0001'));
  -- retired line answers call-backs; released and unknown lines do not match; greeting the same
  r := _m064cb.ans('c02-b', null, _m064cb.line_no(2), _m064cb.at(1, 61));
  perform _m064cb.ok(s, 'retired_line', r = v_open and (_m064cb.row('c02-b')).caller_line_id = _m064cb.k('line0002'), r::text);
  perform _m064cb.ok(s, 'null_from_invalid', not (_m064cb.row('c02-b')).caller_valid);
  r := _m064cb.ans('c02-c', '+' || '91' || '5' || '000000101', _m064cb.line_no(3), _m064cb.at(1, 62));
  perform _m064cb.ok(s, 'released_line_null', r = v_open and (_m064cb.row('c02-c')).caller_line_id is null, r::text);
  perform _m064cb.ok(s, 'from_0_5_invalid', not (_m064cb.row('c02-c')).caller_valid);
  r := _m064cb.ans('c02-d', '91' || '9' || '000000101', _m064cb.line_no(9), _m064cb.at(1, 63));
  perform _m064cb.ok(s, 'unknown_line_null', r = v_open and (_m064cb.row('c02-d')).caller_line_id is null, r::text);
  perform _m064cb.ok(s, 'from_no_plus_invalid', not (_m064cb.row('c02-d')).caller_valid);
  r := _m064cb.ans('c02-e', '+' || '1555' || '0000101', '80' || '00000001', _m064cb.at(1, 64));
  perform _m064cb.ok(s, 'malformed_to_null', r = v_open and (_m064cb.row('c02-e')).caller_line_id is null, r::text);
  perform _m064cb.ok(s, 'from_foreign_invalid', not (_m064cb.row('c02-e')).caller_valid);
  r := _m064cb.ans('c02-f', _m064cb.num(101) || '0', null, _m064cb.at(1, 65));
  perform _m064cb.ok(s, 'from_too_long_invalid', r = v_open and not (_m064cb.row('c02-f')).caller_valid);

  -- replay: same greeting, one row, nothing written (another From and To, later)
  r := _m064cb.ans('c02-a', null, _m064cb.line_no(2), _m064cb.at(1, 66));
  perform _m064cb.ok(s, 'replay', r = '{"status":"ok","greeting":"open","replay":true}'::jsonb, r::text);
  v_in := _m064cb.row('c02-a');
  perform _m064cb.ok(s, 'replay_no_write', _m064cb.rows('c02-a') = 1 and v_in.updated_at = _m064cb.at(1, 60)
    and v_in.caller_valid and v_in.caller_line_id = _m064cb.k('line0001'));
  -- a replay of a closed greeting answers closed, even inside calling hours
  r := _m064cb.ans('c02-g', null, null, _m064cb.at(1, 750));
  perform _m064cb.ok(s, 'closed_first', r ->> 'greeting' = 'closed', r::text);
  r := _m064cb.ans('c02-g', null, null, _m064cb.at(2, 60));
  perform _m064cb.ok(s, 'closed_replay', r = '{"status":"ok","greeting":"closed","replay":true}'::jsonb, r::text);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C03 the press-1 match.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C03_match'; e1 uuid; e2 uuid; e3 uuid; ea uuid; eb uuid; ca uuid; cb uuid;
  e7 uuid; e8 uuid; r jsonb; v_in screening_v2.phone_inbound_calls%rowtype; v_p timestamptz := _m064cb.at(3, 60);
begin
  -- dialled 8 days ago only: unmatched
  e1 := _m064cb.fx('c03-old', 301);
  perform _m064cb.att(e1, v_p - interval '8 days');
  r := _m064cb.ans('c03-old', _m064cb.num(301), null, v_p);
  v_in := _m064cb.row('c03-old');
  perform _m064cb.ok(s, 'outside_7_days', r ->> 'greeting' = 'open' and v_in.caller_valid and v_in.caller_sha256 is null
    and v_in.matched_candidate_id is null and v_in.matched_engagement_id is null, r::text);
  -- only an infra_deferred attempt (never went out): unmatched
  e2 := _m064cb.fx('c03-infra', 302);
  perform _m064cb.att(e2, v_p - interval '1 day', 'abandoned', null, false, 'initial', 'infra_deferred');
  r := _m064cb.ans('c03-infra', _m064cb.num(302), null, v_p);
  perform _m064cb.ok(s, 'infra_only', r ->> 'greeting' = 'open' and (_m064cb.row('c03-infra')).matched_engagement_id is null
    and (_m064cb.row('c03-infra')).caller_sha256 is null, r::text);
  -- no candidate at all: unmatched
  r := _m064cb.ans('c03-none', _m064cb.num(399), null, v_p);
  perform _m064cb.ok(s, 'no_candidate', r ->> 'greeting' = 'open' and (_m064cb.row('c03-none')).matched_engagement_id is null);
  -- dialled yesterday: matched, digest kept, the same greeting
  e3 := _m064cb.fx('c03-yes', 303);
  perform _m064cb.att(e3, v_p - interval '1 day');
  r := _m064cb.ans('c03-yes', _m064cb.num(303), null, v_p);
  v_in := _m064cb.row('c03-yes');
  perform _m064cb.ok(s, 'matched', r = '{"status":"ok","greeting":"open","replay":false}'::jsonb
    and v_in.matched_engagement_id = e3 and v_in.matched_candidate_id = _m064cb.cand_of(e3)
    and v_in.caller_sha256 = _m064cb.sha(_m064cb.num(303)) and v_in.caller_valid, r::text);
  -- the 7-day edge: exactly 7 days old is out, one second less is in
  e7 := _m064cb.fx('c03-edge', 307);
  perform _m064cb.att(e7, v_p - interval '7 days');
  r := _m064cb.ans('c03-edge-a', _m064cb.num(307), null, v_p);
  perform _m064cb.ok(s, 'edge_7_days_out', (_m064cb.row('c03-edge-a')).matched_engagement_id is null);
  r := _m064cb.ans('c03-edge-b', _m064cb.num(307), null, v_p - interval '1 second');
  perform _m064cb.ok(s, 'edge_inside_in', (_m064cb.row('c03-edge-b')).matched_engagement_id = e7);
  -- two candidates on one number: the engagement of the newest COUNTED attempt
  ca := _m064cb.candidate('c03-two-a', _m064cb.num(304));
  cb := _m064cb.candidate('c03-two-b', _m064cb.num(304));
  ea := _m064cb.app('c03-two-a', ca);
  eb := _m064cb.app('c03-two-b', cb);
  perform _m064cb.att(ea, v_p - interval '3 days');
  perform _m064cb.att(eb, v_p - interval '1 day');
  perform _m064cb.att(ea, v_p - interval '1 hour', 'abandoned', null, false, 'initial', 'infra_deferred');
  r := _m064cb.ans('c03-two', _m064cb.num(304), null, v_p);
  v_in := _m064cb.row('c03-two');
  perform _m064cb.ok(s, 'two_candidates_newest', v_in.matched_engagement_id = eb and v_in.matched_candidate_id = cb, r::text);
  -- a strictly malformed From never matches, even when a candidate holds that text
  e8 := _m064cb.fx('c03-bad', 308);
  perform _m064cb.att(e8, v_p - interval '1 day');
  r := _m064cb.ans('c03-bad', substr(_m064cb.num(308), 2), null, v_p);
  perform _m064cb.ok(s, 'unparsed_never_matches', (_m064cb.row('c03-bad')).matched_engagement_id is null
    and not (_m064cb.row('c03-bad')).caller_valid);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C04 greetings: window edges, the hourly limit, the per-caller limit.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C04_greetings'; r jsonb; i integer; e uuid; v_in screening_v2.phone_inbound_calls%rowtype;
begin
  perform _m064cb.ok(s, 'open_0900', (_m064cb.ans('c04-w1', null, null, _m064cb.at(4, 0))) ->> 'greeting' = 'open');
  perform _m064cb.ok(s, 'closed_0859', (_m064cb.ans('c04-w2', null, null, _m064cb.at(4, -1.0 / 60))) ->> 'greeting' = 'closed');
  perform _m064cb.ok(s, 'open_2059', (_m064cb.ans('c04-w3', null, null, _m064cb.at(4, 720 - 1.0 / 60))) ->> 'greeting' = 'open');
  perform _m064cb.ok(s, 'closed_2100', (_m064cb.ans('c04-w4', null, null, _m064cb.at(4, 720))) ->> 'greeting' = 'closed');
  perform _m064cb.ok(s, 'closed_night_row', (_m064cb.row('c04-w4')).step = 'greeted' and (_m064cb.row('c04-w4')).outcome is null);

  -- 119 calls in the hour before 13:00 IST (day 5): the 120th is open, the 121st limited
  for i in 1..119 loop
    insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, created_at, updated_at)
    values (_m064cb.uuid('c04-h-' || i), 'open', _m064cb.at(5, 181 + i * 0.4), _m064cb.at(5, 181 + i * 0.4));
  end loop;
  r := _m064cb.ans('c04-120', null, null, _m064cb.at(5, 240));
  perform _m064cb.ok(s, 'call_120_open', r = '{"status":"ok","greeting":"open","replay":false}'::jsonb, r::text);
  r := _m064cb.ans('c04-121', _m064cb.num(401), null, _m064cb.at(5, 240.1));
  perform _m064cb.ok(s, 'call_121_limited', r = '{"status":"ok","greeting":"limited","replay":false}'::jsonb, r::text);
  v_in := _m064cb.row('c04-121');
  perform _m064cb.ok(s, 'limited_row', v_in.outcome = 'rate_limited' and v_in.step = 'done' and v_in.caller_valid);
  perform _m064cb.ok(s, 'limited_digits_stale', _m064cb.dig('c04-121', '1', _m064cb.num(401), _m064cb.at(5, 240.2))
    = '{"status":"stale"}'::jsonb);
  -- once two of them are more than an hour old: 119 in the hour, open again
  r := _m064cb.ans('c04-later', null, null, _m064cb.at(5, 242));
  perform _m064cb.ok(s, 'hour_passed_open', r ->> 'greeting' = 'open', r::text);

  -- a matched caller: 6 calls in 24 hours are open, the 7th limited; the next day open again
  e := _m064cb.fx('c04-m', 402);
  perform _m064cb.att(e, _m064cb.at(5, -1440));
  for i in 1..6 loop
    r := _m064cb.ans('c04-m-' || i, _m064cb.num(402), null, _m064cb.at(6, i * 60));
    perform _m064cb.ok(s, 'matched_call_' || i || '_open', r ->> 'greeting' = 'open'
      and (_m064cb.row('c04-m-' || i)).caller_sha256 is not null, r::text);
  end loop;
  r := _m064cb.ans('c04-m-7', _m064cb.num(402), null, _m064cb.at(6, 420));
  perform _m064cb.ok(s, 'matched_call_7_limited', r ->> 'greeting' = 'limited'
    and (_m064cb.row('c04-m-7')).outcome = 'rate_limited' and (_m064cb.row('c04-m-7')).step = 'done', r::text);
  r := _m064cb.ans('c04-m-8', _m064cb.num(402), null, _m064cb.at(7, 121));
  perform _m064cb.ok(s, 'next_day_open', r ->> 'greeting' = 'open', r::text);
  -- an unmatched caller keeps no digest, so the per-caller limit never applies
  for i in 1..7 loop
    r := _m064cb.ans('c04-u-' || i, _m064cb.num(403), null, _m064cb.at(6, 500 + i));
    perform _m064cb.ok(s, 'unmatched_call_' || i || '_open', r ->> 'greeting' = 'open', r::text);
  end loop;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C05 digits: stale, unmatched, double press, closed greeting, other keys.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C05_digits'; r jsonb; v_in screening_v2.phone_inbound_calls%rowtype; n integer;
begin
  -- no /answer for this CallUUID
  select count(*) into n from screening_v2.phone_inbound_calls;
  perform _m064cb.ok(s, 'never_answered_stale', _m064cb.dig('c05-none', '1', null, _m064cb.at(8, 0)) = '{"status":"stale"}'::jsonb);
  perform _m064cb.ok(s, 'never_answered_no_row', (select count(*) from screening_v2.phone_inbound_calls) = n);
  perform _m064cb.ok(s, 'null_uuid_stale', screening_v2.phone_callback_digits(null, '1', null, _m064cb.at(8, 0)) = '{"status":"stale"}'::jsonb);
  -- 180 seconds after the answer: stale and nothing written; 179 seconds: taken
  perform _m064cb.ans('c05-old', null, null, _m064cb.at(8, 10));
  perform _m064cb.ok(s, 'at_180s_stale', _m064cb.dig('c05-old', '1', null, _m064cb.at(8, 13)) = '{"status":"stale"}'::jsonb);
  v_in := _m064cb.row('c05-old');
  perform _m064cb.ok(s, 'stale_no_write', v_in.step = 'greeted' and v_in.key_pressed is null and v_in.outcome is null
    and v_in.updated_at = _m064cb.at(8, 10));
  perform _m064cb.ok(s, 'null_now_stale', _m064cb.dig('c05-old', '1', null, null) = '{"status":"stale"}'::jsonb);
  perform _m064cb.ans('c05-179', null, null, _m064cb.at(8, 20));
  r := _m064cb.dig('c05-179', '1', null, _m064cb.at(8, 20) + interval '179 seconds');
  perform _m064cb.ok(s, 'at_179s_taken', r = '{"status":"ok","say":"press1","outcome":"unmatched"}'::jsonb, r::text);
  -- press 1 unmatched: press1, unmatched, no engagement write; a second press is stale
  perform _m064cb.ans('c05-u', _m064cb.num(501), null, _m064cb.at(8, 30));
  r := _m064cb.dig('c05-u', '1', _m064cb.num(501), _m064cb.at(8, 30.2));
  perform _m064cb.ok(s, 'unmatched_press1', r = '{"status":"ok","say":"press1","outcome":"unmatched"}'::jsonb, r::text);
  v_in := _m064cb.row('c05-u');
  perform _m064cb.ok(s, 'unmatched_row', v_in.key_pressed = '1' and v_in.step = 'done' and v_in.outcome = 'unmatched'
    and v_in.callback_at is null and v_in.updated_at = _m064cb.at(8, 30.2));
  perform _m064cb.ok(s, 'double_press_stale', _m064cb.dig('c05-u', '1', _m064cb.num(501), _m064cb.at(8, 30.3)) = '{"status":"stale"}'::jsonb);
  perform _m064cb.ok(s, 'done_row_unchanged', (_m064cb.row('c05-u')).updated_at = _m064cb.at(8, 30.2));
  -- closed greeting: 1 posted anyway is "other"
  r := _m064cb.ans('c05-closed', null, null, _m064cb.at(8, 750));
  perform _m064cb.ok(s, 'closed', r ->> 'greeting' = 'closed', r::text);
  r := _m064cb.dig('c05-closed', '1', null, _m064cb.at(8, 750.2));
  perform _m064cb.ok(s, 'closed_1_goodbye', r = '{"status":"ok","say":"goodbye","outcome":"no_key"}'::jsonb, r::text);
  perform _m064cb.ok(s, 'closed_1_other', (_m064cb.row('c05-closed')).key_pressed = 'other' and (_m064cb.row('c05-closed')).step = 'done');
  -- a closed greeting still offers 9
  perform _m064cb.ans('c05-closed9', null, null, _m064cb.at(8, 751));
  perform _m064cb.ok(s, 'closed_9_confirm', _m064cb.dig('c05-closed9', '9', null, _m064cb.at(8, 751.2))
    = '{"status":"ok","say":"confirm9","outcome":null}'::jsonb);
  -- other keys, two keys, no key, star
  perform _m064cb.ans('c05-k5', null, null, _m064cb.at(8, 40));
  perform _m064cb.ok(s, 'key_5', _m064cb.dig('c05-k5', '5', null, _m064cb.at(8, 40.1)) = '{"status":"ok","say":"goodbye","outcome":"no_key"}'::jsonb);
  perform _m064cb.ok(s, 'key_5_row', (_m064cb.row('c05-k5')).key_pressed = 'other' and (_m064cb.row('c05-k5')).outcome = 'no_key');
  perform _m064cb.ans('c05-k12', null, null, _m064cb.at(8, 41));
  perform _m064cb.ok(s, 'key_12', _m064cb.dig('c05-k12', '12', null, _m064cb.at(8, 41.1)) = '{"status":"ok","say":"goodbye","outcome":"no_key"}'::jsonb);
  perform _m064cb.ans('c05-k19', null, null, _m064cb.at(8, 42));
  perform _m064cb.ok(s, 'key_19_not_9', _m064cb.dig('c05-k19', '19', null, _m064cb.at(8, 42.1)) = '{"status":"ok","say":"goodbye","outcome":"no_key"}'::jsonb);
  perform _m064cb.ans('c05-knull', null, null, _m064cb.at(8, 43));
  perform _m064cb.ok(s, 'key_null', _m064cb.dig('c05-knull', null, null, _m064cb.at(8, 43.1)) = '{"status":"ok","say":"goodbye","outcome":"no_key"}'::jsonb);
  perform _m064cb.ans('c05-kstar', null, null, _m064cb.at(8, 44));
  perform _m064cb.ok(s, 'key_star', _m064cb.dig('c05-kstar', '*', null, _m064cb.at(8, 44.1)) = '{"status":"ok","say":"goodbye","outcome":"no_key"}'::jsonb);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C06 press 1 stamped; the urgent read; again.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C06_stamped'; e uuid; r jsonb; v_in screening_v2.phone_inbound_calls%rowtype; v_img jsonb; n integer;
begin
  e := _m064cb.fx('c06', 601);
  perform _m064cb.att(e, _m064cb.at(9, -1440 + 60));
  perform _m064cb.ok(s, 'not_listed_before', not _m064cb.listed(e, _m064cb.at(9, 10)));
  r := _m064cb.ans('c06-a', _m064cb.num(601), _m064cb.line_no(1), _m064cb.at(9, 10));
  v_img := _m064cb.img(e);
  r := _m064cb.dig('c06-a', '1', _m064cb.num(601), _m064cb.at(9, 11));
  perform _m064cb.ok(s, 'stamped', r = '{"status":"ok","say":"press1","outcome":"stamped"}'::jsonb, r::text);
  v_in := _m064cb.row('c06-a');
  perform _m064cb.ok(s, 'stamp_row', v_in.callback_at = _m064cb.at(9, 11) and v_in.callback_engagement_id = e
    and v_in.outcome = 'stamped' and v_in.key_pressed = '1' and v_in.step = 'done' and v_in.updated_at = _m064cb.at(9, 11));
  perform _m064cb.ok(s, 'due_cycle_not_moved', _m064cb.img(e) = v_img and _m064cb.ledger(e) = 0);
  perform _m064cb.ok(s, 'honoured', screening_v2.phone_callback_honoured(e, _m064cb.at(9, 12))
    and not screening_v2.phone_callback_honoured(e, _m064cb.at(9, 10.5)));
  perform _m064cb.ok(s, 'listed_at_once', _m064cb.listed(e, _m064cb.at(9, 11)));
  perform _m064cb.ok(s, 'listed_9m59s', _m064cb.listed(e, _m064cb.at(9, 21) - interval '1 second'));
  perform _m064cb.ok(s, 'not_listed_10m', not _m064cb.listed(e, _m064cb.at(9, 21))
    and not screening_v2.phone_callback_honoured(e, _m064cb.at(9, 21)));
  perform _m064cb.ok(s, 'list_shape', (select count(*) from screening_v2.list_phone_callback_due(_m064cb.at(9, 12), 5, 30, false) d
    where d.id = e and d.state = 'eligible' and d.candidate_id = _m064cb.cand_of(e)) = 1);
  -- a second call within the ttl: again, nothing written but the outcome
  r := _m064cb.ans('c06-b', _m064cb.num(601), null, _m064cb.at(9, 13));
  r := _m064cb.dig('c06-b', '1', _m064cb.num(601), _m064cb.at(9, 13.2));
  perform _m064cb.ok(s, 'again', r = '{"status":"ok","say":"press1","outcome":"again"}'::jsonb, r::text);
  perform _m064cb.ok(s, 'again_no_stamp', (_m064cb.row('c06-b')).callback_at is null and _m064cb.img(e) = v_img);
  select count(*) into n from screening_v2.phone_inbound_calls where callback_engagement_id = e;
  perform _m064cb.ok(s, 'one_stamp', n = 1, n::text);
  perform _m064cb.ok(s, 'listed_once', (select count(*) from screening_v2.list_phone_callback_due(_m064cb.at(9, 14), 5, 30, false) d
    where d.id = e) = 1);
  -- the dial goes out: no longer honoured, no longer listed
  perform _m064cb.att(e, _m064cb.at(9, 15), 'ringing', null, false, 'initial', null, _m064cb.at(9, 16));
  perform _m064cb.ok(s, 'not_listed_after_attempt', not _m064cb.listed(e, _m064cb.at(9, 15.5))
    and not screening_v2.phone_callback_honoured(e, _m064cb.at(9, 15.5)));
  -- an infra_deferred attempt never went out: the stamp stays honoured
  e := _m064cb.fx('c06-infra', 602);
  perform _m064cb.att(e, _m064cb.at(9, -1440 + 60));
  perform _m064cb.ans('c06-c', _m064cb.num(602), null, _m064cb.at(9, 30));
  perform _m064cb.ok(s, 'stamped_2', (_m064cb.dig('c06-c', '1', _m064cb.num(602), _m064cb.at(9, 30.2))) ->> 'outcome' = 'stamped');
  perform _m064cb.att(e, _m064cb.at(9, 31), 'abandoned', null, false, 'initial', 'infra_deferred');
  perform _m064cb.ok(s, 'infra_keeps_honour', screening_v2.phone_callback_honoured(e, _m064cb.at(9, 32)));
  -- the limit: never more than 5, at least 1
  perform _m064cb.ok(s, 'limit_floor', (select count(*) from screening_v2.list_phone_callback_due(_m064cb.at(9, 32), 0, 30, false)) = 1);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C07 press 1 on awaiting_retry.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C07_retry'; e uuid; e2 uuid; a uuid; a2 uuid; r jsonb; n integer; v_img jsonb;
begin
  e := _m064cb.fx('c07', 701, 'awaiting_retry');
  a := _m064cb.att(e, _m064cb.at(10, 0));
  update screening_v2.phone_engagements
     set next_eligible_at = _m064cb.at(10, 300), last_attempt_at = _m064cb.at(10, 0), no_answer_attempts = 1
   where id = e;
  perform _m064cb.ans('c07-a', _m064cb.num(701), null, _m064cb.at(10, 30));
  r := _m064cb.dig('c07-a', '1', _m064cb.num(701), _m064cb.at(10, 31));
  perform _m064cb.ok(s, 'stamped', r = '{"status":"ok","say":"press1","outcome":"stamped"}'::jsonb, r::text);
  perform _m064cb.ok(s, 'moved', _m064cb.state(e) = 'eligible/call_now' and _m064cb.next_at(e) = _m064cb.at(10, 31), _m064cb.state(e));
  select count(*) into n from screening_v2.phone_call_events
   where provider_event_id = 'callback:' || e || ':' || a and event_type = 'engagement.call_now_retry'
     and source = 'internal' and engagement_id = e and attempt_id is null and applied
     and metadata = '{"prior_state":"awaiting_retry","reason":"callback_line","site":"callback_line"}'::jsonb
     and received_at = _m064cb.at(10, 31);
  perform _m064cb.ok(s, 'one_ledger_row', n = 1 and _m064cb.ledger(e) = 1, n::text);
  perform _m064cb.ok(s, 'stamp_row', (_m064cb.row('c07-a')).callback_engagement_id = e);
  perform _m064cb.ok(s, 'listed', _m064cb.listed(e, _m064cb.at(10, 32)));
  -- the same retry already brought forward once (its ledger row exists): soon, all undone
  e2 := _m064cb.fx('c07-b', 702, 'awaiting_retry');
  a2 := _m064cb.att(e2, _m064cb.at(10, 40));
  update screening_v2.phone_engagements
     set next_eligible_at = _m064cb.at(10, 340), last_attempt_at = _m064cb.at(10, 40), no_answer_attempts = 1
   where id = e2;
  insert into screening_v2.phone_call_events (source, provider_event_id, engagement_id, event_type, received_at, applied,
                                              metadata, created_at)
  values ('internal', 'callback:' || e2 || ':' || a2, e2, 'engagement.call_now_retry', _m064cb.at(10, 41), true, '{}'::jsonb,
          _m064cb.at(10, 41));
  v_img := _m064cb.img(e2);
  perform _m064cb.ans('c07-b', _m064cb.num(702), null, _m064cb.at(10, 45));
  r := _m064cb.dig('c07-b', '1', _m064cb.num(702), _m064cb.at(10, 45.2));
  perform _m064cb.ok(s, 'second_soon', r = '{"status":"ok","say":"press1","outcome":"soon"}'::jsonb, r::text);
  perform _m064cb.ok(s, 'undone', _m064cb.img(e2) = v_img and _m064cb.ledger(e2) = 1
    and (_m064cb.row('c07-b')).callback_at is null and not _m064cb.listed(e2, _m064cb.at(10, 46)));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C08 holds (v_shape, infra backoff, questions grace, callback hold).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C08_holds'; e uuid; r jsonb; d integer := 11;
begin
  -- an early hang-up today (0195's hold: eligible, tomorrow's opening): brought to p_now, stamped
  e := _m064cb.fx('c08-hang', 801);
  perform _m064cb.att(e, _m064cb.at(d, 30), 'ended', 'abandoned_pre_disclosure', true);
  update screening_v2.phone_engagements
     set state_reason = 'abandoned_pre_disclosure', next_eligible_at = _m064cb.tomorrow_open(_m064cb.at(d, 30)),
         updated_at = _m064cb.at(d, 31)
   where id = e;
  perform _m064cb.ok(s, 'hang_not_listed', not _m064cb.listed(e, _m064cb.at(d, 40)));
  perform _m064cb.ans('c08-hang', _m064cb.num(801), null, _m064cb.at(d, 40));
  r := _m064cb.dig('c08-hang', '1', _m064cb.num(801), _m064cb.at(d, 41));
  perform _m064cb.ok(s, 'hang_stamped', r ->> 'outcome' = 'stamped', r::text);
  perform _m064cb.ok(s, 'hang_brought_forward', _m064cb.next_at(e) = _m064cb.at(d, 41)
    and _m064cb.state(e) = 'eligible/abandoned_pre_disclosure' and _m064cb.ledger(e) = 0, _m064cb.state(e));
  perform _m064cb.ok(s, 'hang_listed', _m064cb.listed(e, _m064cb.at(d, 42)));

  -- a first decline marked by 0252 whose row the sweep made eligible: brought forward, stamped
  e := _m064cb.fx('c08-decl', 802);
  perform _m064cb.att(e, _m064cb.at(d, 60), 'ended', 'busy', false, 'initial', null, null, 'declined');
  update screening_v2.phone_engagements
     set state_reason = 'same_day_retry_due', next_eligible_at = _m064cb.tomorrow_open(_m064cb.at(d, 60)),
         updated_at = _m064cb.at(d, 200)
   where id = e;
  perform _m064cb.ans('c08-decl', _m064cb.num(802), null, _m064cb.at(d, 420));
  r := _m064cb.dig('c08-decl', '1', _m064cb.num(802), _m064cb.at(d, 421));
  perform _m064cb.ok(s, 'decline_stamped', r ->> 'outcome' = 'stamped' and _m064cb.next_at(e) = _m064cb.at(d, 421), r::text);

  -- the same hold from YESTERDAY's hang-up is not today's shape: soon, nothing moved
  e := _m064cb.fx('c08-yday', 803);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 30), 'ended', 'abandoned_pre_disclosure', true);
  update screening_v2.phone_engagements
     set state_reason = 'abandoned_pre_disclosure', next_eligible_at = _m064cb.tomorrow_open(_m064cb.at(d, 0))
   where id = e;
  perform _m064cb.rung(s, 'c08-yday', e, _m064cb.num(803), _m064cb.at(d, 100), 'soon');

  -- today's hang-up hold, but the newest counted attempt is an ordinary no-answer: soon
  e := _m064cb.fx('c08-other', 804);
  perform _m064cb.att(e, _m064cb.at(d, 20), 'ended', 'no_answer', false);
  update screening_v2.phone_engagements
     set next_eligible_at = _m064cb.tomorrow_open(_m064cb.at(d, 20))
   where id = e;
  perform _m064cb.rung(s, 'c08-other', e, _m064cb.num(804), _m064cb.at(d, 110), 'soon');

  -- today's hang-up shape, but an infra backoff in the last hour: soon
  e := _m064cb.fx('c08-hinfra', 805);
  perform _m064cb.att(e, _m064cb.at(d, 120), 'ended', 'abandoned_pre_disclosure', true);
  perform _m064cb.att(e, _m064cb.at(d, 125), 'abandoned', null, false, 'initial', 'infra_deferred');
  update screening_v2.phone_engagements
     set next_eligible_at = _m064cb.tomorrow_open(_m064cb.at(d, 120))
   where id = e;
  perform _m064cb.rung(s, 'c08-hinfra', e, _m064cb.num(805), _m064cb.at(d, 140), 'soon');

  -- an infra backoff hold (0083: updated_at = now, next = now + backoff): soon, nothing moved
  e := _m064cb.fx('c08-infra', 806);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  perform _m064cb.att(e, _m064cb.at(d, 200), 'abandoned', null, false, 'initial', 'infra_deferred');
  update screening_v2.phone_engagements
     set next_eligible_at = _m064cb.at(d, 216), updated_at = _m064cb.at(d, 201)
   where id = e;
  perform _m064cb.rung(s, 'c08-infra', e, _m064cb.num(806), _m064cb.at(d, 205), 'soon');

  -- a pending question generation (v_grace) behind today's hang-up hold: soon, nothing moved
  e := _m064cb.fx('c08-grace', 807);
  perform _m064cb.att(e, _m064cb.at(d, 230), 'ended', 'abandoned_pre_disclosure', true);
  update screening_v2.phone_engagements
     set next_eligible_at = _m064cb.tomorrow_open(_m064cb.at(d, 230))
   where id = e;
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts, created_at)
  values ('candidate.questions', jsonb_build_object('applicationLinkId', _m064cb.link_of(e)),
          'candidate-questions:' || _m064cb.link_of(e)::text, 3, _m064cb.at(d, 238));
  perform _m064cb.rung(s, 'c08-grace', e, _m064cb.num(807), _m064cb.at(d, 240), 'soon');

  -- a callback_deferred_in_call hold: soon, nothing moved
  e := _m064cb.fx('c08-cbhold', 808);
  perform _m064cb.att(e, _m064cb.at(d, 250), 'ended', 'disconnected', true);
  update screening_v2.phone_engagements
     set state_reason = 'callback_deferred_in_call', next_eligible_at = _m064cb.at(d, 400)
   where id = e;
  perform _m064cb.rung(s, 'c08-cbhold', e, _m064cb.num(808), _m064cb.at(d, 260), 'soon');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C09 every other rung writes only the outcome; soon from awaiting_retry.
-- ═══════════════════════════════════════════════════════════════════════
-- The fleet's daily cap: phone_max_daily_dials() counted dials on day p_day, on terminal fixture rows.
create function _m064cb.fill_fleet(p_day integer) returns integer language plpgsql as $$
declare v_c uuid; v_m uuid; v_n integer; v_links integer;
begin
  v_links := (screening_v2.phone_max_daily_dials() + 5) / 6;
  v_c := _m064cb.candidate('c09-fleet', _m064cb.num(990));
  v_m := _m064cb.mapping('c09-fleet');
  insert into screening_v2.ashby_application_links
    (external_application_id, external_candidate_id, external_job_id, job_mapping_id,
     external_resume_file_handle, candidate_id, submitted_at, call_lane)
  select 'c09-fleet-app-' || g, 'ext-c09-fleet', 'c09-fleet-job', v_m, repeat('c', 64), v_c, '2026-10-30T00:00:00Z', null
    from generate_series(1, v_links) g;
  insert into screening_v2.phone_engagements (application_link_id, candidate_id, role_id, state, cycle_number,
                                              terminal_at, updated_at)
  select l.id, v_c, _m064cb.k('role'), 'cancelled', k, _m064cb.at(p_day, -60), _m064cb.at(p_day, -60)
    from screening_v2.ashby_application_links l cross join generate_series(1, 3) k
   where l.external_application_id like 'c09-fleet-app-%';
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  select e.id, q, 0, 'initial', 'ended', 'no_answer', screening_v2.phone_ist_date(_m064cb.at(p_day, 10)), q,
         'eligible', _m064cb.at(p_day, 10 + q), _m064cb.at(p_day, 11 + q), _m064cb.at(p_day, 10 + q)
    from screening_v2.phone_engagements e cross join generate_series(1, 2) q
   where e.candidate_id = v_c;
  select count(*) into v_n from screening_v2.phone_call_attempts a
   where a.ist_date = screening_v2.phone_ist_date(_m064cb.at(p_day, 10));
  return v_n;
end;
$$;

do $$
declare s constant text := 'C09_rungs'; e uuid; e2 uuid; c uuid; o uuid; g uuid; d integer := 12; v_img jsonb; r jsonb;
  n integer;
begin
  -- in_call: the newest cycle is dialling (the unlocked peek)
  e := _m064cb.fx('c09-peek', 901, 'dialing');
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  perform _m064cb.rung(s, 'c09-peek', e, _m064cb.num(901), _m064cb.at(d, 30), 'in_call');
  -- in_call: Guard A, a live call on the person's other application
  c := _m064cb.candidate('c09-ga', _m064cb.num(902));
  e2 := _m064cb.app('c09-ga-x', c);
  e := _m064cb.app('c09-ga-y', c);
  perform _m064cb.att(e2, _m064cb.at(d, 35), 'ringing', null, false, 'initial', null, _m064cb.at(d, 50));
  perform _m064cb.att(e, _m064cb.at(d, 36));
  perform _m064cb.rung(s, 'c09-ga', e, _m064cb.num(902), _m064cb.at(d, 40), 'in_call');
  -- closed: the cycle ended
  e := _m064cb.fx('c09-term', 903, 'cancelled');
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  perform _m064cb.rung(s, 'c09-term', e, _m064cb.num(903), _m064cb.at(d, 50), 'closed');
  -- closed: the line is suppressed (a row on the digest, held by another candidate)
  e := _m064cb.fx('c09-supl', 904);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  o := _m064cb.candidate('c09-supl-other', _m064cb.num(9904));
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at)
  values (o, _m064cb.sha(_m064cb.num(904)), 'operator', 'operator', _m064cb.at(d, 1));
  perform _m064cb.rung(s, 'c09-supl', e, _m064cb.num(904), _m064cb.at(d, 55), 'closed');
  -- closed: the person is suppressed (a row on another digest)
  e := _m064cb.fx('c09-supp', 905);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at)
  values (_m064cb.cand_of(e), _m064cb.sha('m064cb-other-line-905'), 'operator', 'operator', _m064cb.at(d, 1));
  perform _m064cb.rung(s, 'c09-supp', e, _m064cb.num(905), _m064cb.at(d, 60), 'closed');
  -- closed: 3 dials reached
  e := _m064cb.fx('c09-three', 906);
  perform _m064cb.att(e, _m064cb.at(d, -3 * 1440), 'ended', 'disconnected', true);
  perform _m064cb.att(e, _m064cb.at(d, -2 * 1440), 'ended', 'disconnected', true);
  perform _m064cb.att(e, _m064cb.at(d, -1 * 1440), 'ended', 'disconnected', true);
  perform _m064cb.rung(s, 'c09-three', e, _m064cb.num(906), _m064cb.at(d, 65), 'closed');
  -- closed: the no-answer budget used
  e := _m064cb.fx('c09-budget', 907);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  update screening_v2.phone_engagements set no_answer_attempts = no_answer_limit where id = e;
  perform _m064cb.rung(s, 'c09-budget', e, _m064cb.num(907), _m064cb.at(d, 70), 'closed');
  -- closed: the caller's digest is not the candidate's number any more (changed between answer and digits)
  e := _m064cb.fx('c09-moved', 908);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  perform _m064cb.ans('c09-moved', _m064cb.num(908), null, _m064cb.at(d, 75));
  update screening_v2.candidates set phone_e164 = _m064cb.num(9908) where id = _m064cb.cand_of(e);
  v_img := _m064cb.img(e);
  r := _m064cb.dig('c09-moved', '1', _m064cb.num(908), _m064cb.at(d, 75.2));
  perform _m064cb.ok(s, 'moved_closed', r = '{"status":"ok","say":"press1","outcome":"closed"}'::jsonb
    and (_m064cb.row('c09-moved')).callback_at is null and _m064cb.img(e) = v_img, r::text);
  -- booked: a live appointment
  e := _m064cb.fx('c09-booked', 909);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, _m064cb.at(d + 1, 60), _m064cb.at(d + 1, 90), screening_v2.phone_ist_date(_m064cb.at(d + 1, 60)), 'confirmed',
          'hr_manual', _m064cb.actor(), _m064cb.at(d, 1), _m064cb.at(d, 1));
  perform _m064cb.rung(s, 'c09-booked', e, _m064cb.num(909), _m064cb.at(d, 80), 'booked');
  -- soon: pending_prereqs
  e := _m064cb.fx('c09-prereq', 910, 'pending_prereqs');
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  perform _m064cb.rung(s, 'c09-prereq', e, _m064cb.num(910), _m064cb.at(d, 85), 'soon');
  -- soon: the operator halt (no stamp is ever written under a halt)
  e := _m064cb.fx('c09-halt', 911);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  perform _m064cb.halt_on(_m064cb.at(d, 89));
  perform _m064cb.rung(s, 'c09-halt', e, _m064cb.num(911), _m064cb.at(d, 90), 'soon');
  perform _m064cb.halt_restore();
  -- soon: an armed test gate
  e := _m064cb.fx('c09-gate', 912);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, created_at, expires_at)
  values (_m064cb.cand_of(e), e, _m064cb.actor(), 'm064cb-gate', _m064cb.at(d, 94), _m064cb.at(d, 140)) returning id into g;
  perform _m064cb.rung(s, 'c09-gate', e, _m064cb.num(912), _m064cb.at(d, 95), 'soon');
  update screening_v2.phone_test_gates set consumed_at = _m064cb.at(d, 96) where id = g;
  -- soon: the WhatsApp gate does not pass (a STOP confirmation pending): the stamp is undone
  e := _m064cb.fx('c09-wa', 913);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  update screening_v2.whatsapp_control set ever_on_at = _m064cb.at(-30) where control_key = 'default';
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    pending_confirm, pending_confirm_at, last_activity_at, created_at, updated_at)
  values (_m064cb.link_of(e), _m064cb.cand_of(e), 'warm', _m064cb.sha(_m064cb.num(913)), 'stop', _m064cb.at(d, 98),
          _m064cb.at(d, 98), _m064cb.at(d, 98), _m064cb.at(d, 98));
  perform _m064cb.ok(s, 'wa_gate_holds', screening_v2.phone_whatsapp_gate(e, 'initial', _m064cb.at(d, 100)) <> 'ok');
  perform _m064cb.rung(s, 'c09-wa', e, _m064cb.num(913), _m064cb.at(d, 100), 'soon');
  -- AC-B23: awaiting_retry held by the WhatsApp gate: the moved retry and its ledger row are undone too
  e := _m064cb.fx('c09-wa-retry', 914, 'awaiting_retry');
  perform _m064cb.att(e, _m064cb.at(d, 60));
  update screening_v2.phone_engagements
     set next_eligible_at = _m064cb.at(d, 400), last_attempt_at = _m064cb.at(d, 60), no_answer_attempts = 1
   where id = e;
  insert into screening_v2.whatsapp_threads (application_link_id, candidate_id, lane, recipient_sha256,
    pending_confirm, pending_confirm_at, last_activity_at, created_at, updated_at)
  values (_m064cb.link_of(e), _m064cb.cand_of(e), 'warm', _m064cb.sha(_m064cb.num(914)), 'stop', _m064cb.at(d, 98),
          _m064cb.at(d, 98), _m064cb.at(d, 98), _m064cb.at(d, 98));
  perform _m064cb.rung(s, 'c09-wa-retry', e, _m064cb.num(914), _m064cb.at(d, 102), 'soon');
  update screening_v2.whatsapp_control set ever_on_at = null where control_key = 'default';
  -- AC-B23: awaiting_retry under the halt
  e := _m064cb.fx('c09-halt-retry', 915, 'awaiting_retry');
  perform _m064cb.att(e, _m064cb.at(d, 61));
  update screening_v2.phone_engagements
     set next_eligible_at = _m064cb.at(d, 400), last_attempt_at = _m064cb.at(d, 61), no_answer_attempts = 1
   where id = e;
  perform _m064cb.halt_on(_m064cb.at(d, 103));
  perform _m064cb.rung(s, 'c09-halt-retry', e, _m064cb.num(915), _m064cb.at(d, 104), 'soon');
  perform _m064cb.halt_restore();
  -- out_of_hours: answered at 20:58 (open), 1 pressed at 21:00:10
  e := _m064cb.fx('c09-ooh', 916);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  r := _m064cb.ans('c09-ooh', _m064cb.num(916), null, _m064cb.at(d, 718));
  perform _m064cb.ok(s, 'ooh_open', r ->> 'greeting' = 'open', r::text);
  v_img := _m064cb.img(e);
  r := _m064cb.dig('c09-ooh', '1', _m064cb.num(916), _m064cb.at(d, 720) + interval '10 seconds');
  perform _m064cb.ok(s, 'ooh', r = '{"status":"ok","say":"press1","outcome":"out_of_hours"}'::jsonb
    and _m064cb.img(e) = v_img and (_m064cb.row('c09-ooh')).callback_at is null, r::text);
  -- tomorrow: 2 dials today on this cycle
  e := _m064cb.fx('c09-two', 917);
  perform _m064cb.att(e, _m064cb.at(d, 10));
  perform _m064cb.att(e, _m064cb.at(d, 20));
  perform _m064cb.rung(s, 'c09-two', e, _m064cb.num(917), _m064cb.at(d, 120), 'tomorrow');
  -- tomorrow: Guard B, a dial today on the person's other application
  c := _m064cb.candidate('c09-gb', _m064cb.num(918));
  e2 := _m064cb.app('c09-gb-x', c);
  e := _m064cb.app('c09-gb-y', c);
  perform _m064cb.att(e2, _m064cb.at(d, 30));
  perform _m064cb.att(e, _m064cb.at(d, 31));
  perform _m064cb.rung(s, 'c09-gb', e, _m064cb.num(918), _m064cb.at(d, 125), 'tomorrow');
  -- soon: the fleet's daily cap reached (day d+1)
  n := _m064cb.fill_fleet(d + 1);
  perform _m064cb.ok(s, 'fleet_filled', n >= screening_v2.phone_max_daily_dials(), n::text);
  e := _m064cb.fx('c09-fleet-x', 919);
  perform _m064cb.att(e, _m064cb.at(d, 60));
  perform _m064cb.ok(s, 'fleet_full', screening_v2.whatsapp_warm_hold(_m064cb.at(d + 1, 30)));
  perform _m064cb.rung(s, 'c09-fleet', e, _m064cb.num(919), _m064cb.at(d + 1, 30), 'soon');
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C10 press 9.
-- ═══════════════════════════════════════════════════════════════════════
create function _m064cb.boom() returns trigger language plpgsql as $$
begin
  raise exception using errcode = 'CB901', message = 'm064cb: suppression refused';
end;
$$;
create function _m064cb.skip() returns trigger language plpgsql as $$
begin
  return null;
end;
$$;
create function _m064cb.supp(p_phone text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex(p_phone);
$$;
create function _m064cb.audits() returns integer language sql stable as $$
  select count(*)::integer from screening_v2.audit_events;
$$;

do $$
declare s constant text := 'C10_press9'; d integer := 14; c1 uuid; c2 uuid; e1 uuid; e2 uuid; a1 uuid; a2 uuid;
  n0 integer; r jsonb; r2 jsonb; v_in screening_v2.phone_inbound_calls%rowtype; v_n text := _m064cb.num(1001);
  e uuid; v_raised boolean := false; ec uuid;
begin
  -- two candidates on one number, one dialled yesterday, one 30 days ago; each with a pending dial job
  c1 := _m064cb.candidate('c10-one', v_n);
  c2 := _m064cb.candidate('c10-two', v_n);
  e1 := _m064cb.app('c10-one', c1);
  e2 := _m064cb.app('c10-two', c2);
  a1 := _m064cb.att(e1, _m064cb.at(d, -1440 + 60));
  a2 := _m064cb.att(e2, _m064cb.at(d, -30 * 1440));
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts, status, created_at)
  values ('phone.dial', '{}'::jsonb, 'phone.dial:' || a1, 3, 'pending', _m064cb.at(d, 1)),
         ('phone.dial', '{}'::jsonb, 'phone.dial:' || a2, 3, 'delayed', _m064cb.at(d, 1));
  n0 := _m064cb.audits();
  r := _m064cb.ans('c10-a', v_n, null, _m064cb.at(d, 10));
  r := _m064cb.dig('c10-a', '9', v_n, _m064cb.at(d, 10.2));
  perform _m064cb.ok(s, 'confirm9', r = '{"status":"ok","say":"confirm9","outcome":null}'::jsonb, r::text);
  v_in := _m064cb.row('c10-a');
  perform _m064cb.ok(s, 'confirm_row', v_in.step = 'confirm_9' and v_in.key_pressed = '9' and v_in.outcome is null
    and v_in.updated_at = _m064cb.at(d, 10.2));
  perform _m064cb.ok(s, 'nothing_yet', _m064cb.supp(v_n) = 0 and _m064cb.audits() = n0);
  r := _m064cb.dig('c10-a', '9', v_n, _m064cb.at(d, 10.4));
  perform _m064cb.ok(s, 'opted_out', r = '{"status":"ok","say":"optout_done","outcome":"opted_out"}'::jsonb, r::text);
  perform _m064cb.ok(s, 'opted_out_row', (_m064cb.row('c10-a')).step = 'done' and (_m064cb.row('c10-a')).outcome = 'opted_out');
  perform _m064cb.ok(s, 'one_suppression', _m064cb.supp(v_n) = 1);
  perform _m064cb.ok(s, 'both_jobs_failed', (select count(*) from screening_v2.job_queue
    where dedup_key in ('phone.dial:' || a1, 'phone.dial:' || a2) and status = 'failed' and error_message = 'phone_suppressed') = 2);
  perform _m064cb.ok(s, 'two_audit_rows_only', _m064cb.audits() = n0 + 2
    and (select count(distinct target_id) from screening_v2.audit_events where action = 'phone_suppression_added'
          and target_id in (c1::text, c2::text)) = 2);
  perform _m064cb.ok(s, 'engagements_untouched', _m064cb.state(e1) = 'eligible/-' and _m064cb.state(e2) = 'eligible/-');
  r := screening_v2.admit_phone_attempt(e1, 'initial', 'm064cb', 5, _m064cb.at(d, 20));
  perform _m064cb.ok(s, 'admission_refuses', r ->> 'status' = 'suppressed', r::text);
  perform _m064cb.ok(s, 'third_key_stale', _m064cb.dig('c10-a', '9', v_n, _m064cb.at(d, 10.6)) = '{"status":"stale"}'::jsonb);

  -- a stranger: the same closing line, no write outside the inbound row
  n0 := _m064cb.audits();
  perform _m064cb.ans('c10-s', _m064cb.num(1002), null, _m064cb.at(d, 30));
  perform _m064cb.dig('c10-s', '9', _m064cb.num(1002), _m064cb.at(d, 30.2));
  r2 := _m064cb.dig('c10-s', '9', _m064cb.num(1002), _m064cb.at(d, 30.4));
  perform _m064cb.ok(s, 'stranger', r2 = '{"status":"ok","say":"optout_done","outcome":"opt_out_no_candidate"}'::jsonb, r2::text);
  perform _m064cb.ok(s, 'stranger_same_say', r2 ->> 'say' = r ->> 'say' or r2 ->> 'say' = 'optout_done');
  perform _m064cb.ok(s, 'stranger_no_write', _m064cb.supp(_m064cb.num(1002)) = 0 and _m064cb.audits() = n0);

  -- 9 then another key: cancelled; 9 then silence: the hangup cancels
  e := _m064cb.fx('c10-cancel', 1003);
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  perform _m064cb.ans('c10-c', _m064cb.num(1003), null, _m064cb.at(d, 40));
  perform _m064cb.dig('c10-c', '9', _m064cb.num(1003), _m064cb.at(d, 40.2));
  r := _m064cb.dig('c10-c', '1', _m064cb.num(1003), _m064cb.at(d, 40.4));
  perform _m064cb.ok(s, 'cancelled', r = '{"status":"ok","say":"goodbye","outcome":"opt_out_cancelled"}'::jsonb
    and _m064cb.supp(_m064cb.num(1003)) = 0 and (_m064cb.row('c10-c')).step = 'done', r::text);
  perform _m064cb.ans('c10-c2', _m064cb.num(1003), null, _m064cb.at(d, 41));
  perform _m064cb.dig('c10-c2', '9', _m064cb.num(1003), _m064cb.at(d, 41.2));
  perform _m064cb.ok(s, 'silence_hangup_ok', _m064cb.hang('c10-c2', 9, _m064cb.at(d, 41.4)) = 'ok');
  perform _m064cb.ok(s, 'silence_hangup', (_m064cb.row('c10-c2')).outcome = 'opt_out_cancelled'
    and (_m064cb.row('c10-c2')).step = 'done' and _m064cb.supp(_m064cb.num(1003)) = 0);

  -- 9-9 on an already suppressed line: opted_out (already_suppressed), one audit row per candidate
  n0 := _m064cb.audits();
  perform _m064cb.ans('c10-again', v_n, null, _m064cb.at(d, 50));
  perform _m064cb.dig('c10-again', '9', v_n, _m064cb.at(d, 50.2));
  r := _m064cb.dig('c10-again', '9', v_n, _m064cb.at(d, 50.4));
  perform _m064cb.ok(s, 'already_suppressed', r = '{"status":"ok","say":"optout_done","outcome":"opted_out"}'::jsonb
    and _m064cb.supp(v_n) = 1 and _m064cb.audits() = n0 + 2
    and (select count(*) from screening_v2.audit_events where action = 'phone_suppression_added'
          and metadata ->> 'already_suppressed' = 'true' and target_id in (c1::text, c2::text)) = 3, r::text);

  -- a suppression that raises: the whole call errors and nothing stays; retried after the fault: done
  ec := _m064cb.candidate('c10-boom', _m064cb.num(1004));
  perform _m064cb.ans('c10-b', _m064cb.num(1004), null, _m064cb.at(d, 60));
  perform _m064cb.dig('c10-b', '9', _m064cb.num(1004), _m064cb.at(d, 60.2));
  create trigger m064cb_boom before insert on screening_v2.phone_suppressions
    for each row execute function _m064cb.boom();
  begin
    perform _m064cb.dig('c10-b', '9', _m064cb.num(1004), _m064cb.at(d, 60.4));
  exception when sqlstate 'CB901' then
    v_raised := true;
  end;
  perform _m064cb.ok(s, 'raise_aborts', v_raised);
  v_in := _m064cb.row('c10-b');
  perform _m064cb.ok(s, 'raise_rolled_back', _m064cb.supp(_m064cb.num(1004)) = 0 and v_in.step = 'confirm_9'
    and v_in.outcome is null and v_in.updated_at = _m064cb.at(d, 60.2));
  drop trigger m064cb_boom on screening_v2.phone_suppressions;
  r := _m064cb.dig('c10-b', '9', _m064cb.num(1004), _m064cb.at(d, 61));
  perform _m064cb.ok(s, 'retry_done', r = '{"status":"ok","say":"optout_done","outcome":"opted_out"}'::jsonb
    and _m064cb.supp(_m064cb.num(1004)) = 1, r::text);

  -- a non-ok answer (the insert skipped: suppression_lost): opt_out_failed, goodbye, nothing written
  ec := _m064cb.candidate('c10-lost', _m064cb.num(1005));
  n0 := _m064cb.audits();
  create trigger m064cb_skip before insert on screening_v2.phone_suppressions
    for each row execute function _m064cb.skip();
  perform _m064cb.ans('c10-l', _m064cb.num(1005), null, _m064cb.at(d, 70));
  perform _m064cb.dig('c10-l', '9', _m064cb.num(1005), _m064cb.at(d, 70.2));
  r := _m064cb.dig('c10-l', '9', _m064cb.num(1005), _m064cb.at(d, 70.4));
  drop trigger m064cb_skip on screening_v2.phone_suppressions;
  perform _m064cb.ok(s, 'non_ok_failed', r = '{"status":"ok","say":"goodbye","outcome":"opt_out_failed"}'::jsonb
    and _m064cb.supp(_m064cb.num(1005)) = 0 and _m064cb.audits() = n0, r::text);

  -- no From of the strict form, on a number that belongs to a candidate: opt_out_failed, goodbye
  ec := _m064cb.candidate('c10-nofrom', _m064cb.num(1006));
  n0 := _m064cb.audits();
  perform _m064cb.ans('c10-n1', _m064cb.num(1006), null, _m064cb.at(d, 80));
  perform _m064cb.dig('c10-n1', '9', _m064cb.num(1006), _m064cb.at(d, 80.2));
  r := _m064cb.dig('c10-n1', '9', null, _m064cb.at(d, 80.4));
  perform _m064cb.ok(s, 'null_from_failed', r = '{"status":"ok","say":"goodbye","outcome":"opt_out_failed"}'::jsonb, r::text);
  perform _m064cb.ans('c10-n2', _m064cb.num(1006), null, _m064cb.at(d, 81));
  perform _m064cb.dig('c10-n2', '9', null, _m064cb.at(d, 81.2));
  r := _m064cb.dig('c10-n2', '9', substr(_m064cb.num(1006), 2), _m064cb.at(d, 81.4));
  perform _m064cb.ok(s, 'no_plus_from_failed', r = '{"status":"ok","say":"goodbye","outcome":"opt_out_failed"}'::jsonb, r::text);
  perform _m064cb.ans('c10-n3', null, null, _m064cb.at(d, 82));
  perform _m064cb.dig('c10-n3', '9', null, _m064cb.at(d, 82.2));
  r := _m064cb.dig('c10-n3', '9', '+' || '91' || '5' || substr(_m064cb.num(1006), 5), _m064cb.at(d, 82.4));
  perform _m064cb.ok(s, 'low_digit_from_failed', r = '{"status":"ok","say":"goodbye","outcome":"opt_out_failed"}'::jsonb, r::text);
  perform _m064cb.ok(s, 'failed_writes_nothing', _m064cb.supp(_m064cb.num(1006)) = 0 and _m064cb.audits() = n0);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C11 hangup.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C11_hangup'; d integer := 15; v_in screening_v2.phone_inbound_calls%rowtype; v_cb timestamptz;
begin
  perform _m064cb.ans('c11-a', null, null, _m064cb.at(d, 10));
  perform _m064cb.ok(s, 'ok', _m064cb.hang('c11-a', 100000, _m064cb.at(d, 11)) = 'ok');
  v_in := _m064cb.row('c11-a');
  perform _m064cb.ok(s, 'closed_greeted', v_in.ended_at = _m064cb.at(d, 11) and v_in.bill_seconds = 86400
    and v_in.outcome = 'no_key' and v_in.step = 'done' and v_in.updated_at = _m064cb.at(d, 11));
  perform _m064cb.ok(s, 'second_ok', _m064cb.hang('c11-a', 5, _m064cb.at(d, 12)) = 'ok');
  perform _m064cb.ok(s, 'second_keeps_first', (_m064cb.row('c11-a')).ended_at = _m064cb.at(d, 11) and (_m064cb.row('c11-a')).bill_seconds = 86400);
  perform _m064cb.ok(s, 'digits_after_stale', _m064cb.dig('c11-a', '1', null, _m064cb.at(d, 12.5)) = '{"status":"stale"}'::jsonb);
  perform _m064cb.ans('c11-b', null, null, _m064cb.at(d, 20));
  perform _m064cb.hang('c11-b', -5, _m064cb.at(d, 21));
  perform _m064cb.ok(s, 'negative_clamped', (_m064cb.row('c11-b')).bill_seconds = 0);
  perform _m064cb.ans('c11-c', null, null, _m064cb.at(d, 30));
  perform _m064cb.hang('c11-c', 42, _m064cb.at(d, 31));
  perform _m064cb.ok(s, 'plain_seconds', (_m064cb.row('c11-c')).bill_seconds = 42);
  -- N7: a missing bill duration stays null (never 86400); the rest of the close still happens
  perform _m064cb.ans('c11-d', null, null, _m064cb.at(d, 40));
  perform _m064cb.ok(s, 'null_seconds_ok', _m064cb.hang('c11-d', null, _m064cb.at(d, 41)) = 'ok');
  v_in := _m064cb.row('c11-d');
  perform _m064cb.ok(s, 'null_seconds_stay_null', v_in.bill_seconds is null and v_in.ended_at = _m064cb.at(d, 41)
    and v_in.outcome = 'no_key' and v_in.step = 'done' and v_in.updated_at = _m064cb.at(d, 41),
    coalesce(v_in.bill_seconds::text, 'null'));
  -- and a later hang-up with a duration fills it in (first non-null wins)
  perform _m064cb.hang('c11-d', 33, _m064cb.at(d, 42));
  perform _m064cb.ok(s, 'later_seconds_fill', (_m064cb.row('c11-d')).bill_seconds = 33
    and (_m064cb.row('c11-d')).ended_at = _m064cb.at(d, 41));
  perform _m064cb.ok(s, 'unknown', _m064cb.hang('c11-nobody', 3, _m064cb.at(d, 50)) = 'unknown');
  perform _m064cb.ok(s, 'invalid_now_unknown', _m064cb.hang('c11-c', 3, null) = 'unknown');
  -- an outcome already written is kept (the stamped call of C06)
  v_cb := (_m064cb.row('c06-a')).callback_at;
  perform _m064cb.ok(s, 'stamped_hangup_ok', _m064cb.hang('c06-a', 60, _m064cb.at(d, 60)) = 'ok');
  perform _m064cb.ok(s, 'stamped_kept', (_m064cb.row('c06-a')).outcome = 'stamped' and (_m064cb.row('c06-a')).callback_at = v_cb
    and (_m064cb.row('c06-a')).bill_seconds = 60);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C12 report.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C12_report'; d integer := 16; r jsonb; v_day jsonb; v_null jsonb; v_code text; v_date date;
begin
  perform _m064cb.ans('c12-a', _m064cb.num(1201), _m064cb.line_no(1), _m064cb.at(d, 10));
  perform _m064cb.dig('c12-a', '1', _m064cb.num(1201), _m064cb.at(d, 10.2));
  perform _m064cb.ans('c12-b', _m064cb.num(1202), _m064cb.line_no(1), _m064cb.at(d, 20));
  perform _m064cb.dig('c12-b', '9', _m064cb.num(1202), _m064cb.at(d, 20.2));
  perform _m064cb.dig('c12-b', '9', _m064cb.num(1202), _m064cb.at(d, 20.4));
  perform _m064cb.ans('c12-c', null, _m064cb.line_no(9), _m064cb.at(d, 750));
  perform _m064cb.hang('c12-c', 30, _m064cb.at(d, 751));
  v_date := screening_v2.phone_ist_date(_m064cb.at(d, 10));
  r := screening_v2.phone_callback_report(v_date, v_date);
  select x into v_day from jsonb_array_elements(r -> 'days') x where x ->> 'line' = '0001';
  select x into v_null from jsonb_array_elements(r -> 'days') x where x -> 'line' = 'null'::jsonb;
  perform _m064cb.ok(s, 'two_entries', jsonb_array_length(r -> 'days') = 2, r::text);
  perform _m064cb.ok(s, 'range_echo', r ->> 'from' = v_date::text and r ->> 'to' = v_date::text, r::text);
  perform _m064cb.ok(s, 'line_counts', (v_day ->> 'calls')::int = 2 and (v_day -> 'greeting' ->> 'open')::int = 2
    and (v_day ->> 'key_1')::int = 1 and (v_day ->> 'key_9_confirmed')::int = 1
    and (v_day -> 'outcomes' ->> 'unmatched')::int = 1 and (v_day -> 'outcomes' ->> 'opt_out_no_candidate')::int = 1
    and (v_day ->> 'matched')::int = 0 and (v_day ->> 'unmatched')::int = 2 and v_day ->> 'ist_date' = v_date::text, v_day::text);
  perform _m064cb.ok(s, 'unknown_line', (v_null ->> 'calls')::int = 1 and (v_null -> 'greeting' ->> 'closed')::int = 1
    and (v_null -> 'outcomes' ->> 'no_key')::int = 1 and (v_null ->> 'bill_seconds')::int = 30, v_null::text);
  foreach v_code in array array['stamped','again','in_call','closed','booked','soon','out_of_hours','tomorrow',
    'unmatched','opted_out','opt_out_no_candidate','opt_out_failed','opt_out_cancelled','no_key','rate_limited'] loop
    perform _m064cb.ok(s, 'outcome_key_' || v_code, v_day -> 'outcomes' ? v_code and v_null -> 'outcomes' ? v_code);
  end loop;
  perform _m064cb.ok(s, 'every_key_counted', (select count(*) from jsonb_object_keys(v_day -> 'outcomes')) = 15);
  -- counts only: no digest, no id, no number
  perform _m064cb.ok(s, 'no_identifier', r::text !~ '[0-9a-f]{64}'
    and r::text !~ '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' and position('+' in r::text) = 0, r::text);
  -- a wider range counts every earlier call too; an empty range is an empty list
  r := screening_v2.phone_callback_report(date '2027-03-01', date '2027-03-31');
  perform _m064cb.ok(s, 'month_counts', (select sum((x ->> 'calls')::int) from jsonb_array_elements(r -> 'days') x)
    = (select count(*) from screening_v2.phone_inbound_calls
        where screening_v2.phone_ist_date(created_at) between date '2027-03-01' and date '2027-03-31'));
  perform _m064cb.ok(s, 'empty_range', screening_v2.phone_callback_report(date '2030-01-01', date '2030-01-02') -> 'days' = '[]'::jsonb);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C14 press 1 with a WhatsApp booking (0246's re-declared gate), AC-B44.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C14_wa_booking_press1'; d integer := 17; v_now timestamptz := _m064cb.at(17, 300);
  v_prev timestamptz; e uuid; e3 uuid; ap uuid; v_ap jsonb; r jsonb;
begin
  -- N9 fixture rules: WhatsApp "ever on" (every switch left off) so the gate reaches 0246's booking rule;
  -- the previous value is put back at the end of this block. Fixture now 14:00 IST; every slot on that
  -- IST day; appointment created_at = updated_at = ends_at; no cold lead, no whatsapp_threads row; each
  -- engagement has a counted attempt in the last 7 days.
  select ever_on_at into v_prev from screening_v2.whatsapp_control where control_key = 'default';
  update screening_v2.whatsapp_control set ever_on_at = v_now - interval '1 day' where control_key = 'default';
  perform _m064cb.ok(s, 'switches_off', (select not warm_on and not cold_on and not tests_on
                                           from screening_v2.whatsapp_control where control_key = 'default'));

  -- (i) scheduled with a live candidate_whatsapp booking (16:00-16:30 today): booked, the appointment
  -- unchanged, no ledger row
  e := _m064cb.fx('c14-live', 1401, 'scheduled');
  perform _m064cb.att(e, _m064cb.at(d, -1440 + 60));
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, _m064cb.at(d, 420), _m064cb.at(d, 450), screening_v2.phone_ist_date(_m064cb.at(d, 420)), 'scheduled',
          'candidate_whatsapp', null, _m064cb.at(d, 450), _m064cb.at(d, 450))
  returning id into ap;
  v_ap := (select to_jsonb(a) from screening_v2.phone_appointments a where a.id = ap);
  perform _m064cb.rung(s, 'c14-live', e, _m064cb.num(1401), v_now, 'booked');
  perform _m064cb.ok(s, 'live_appointment_unchanged', (select to_jsonb(a) from screening_v2.phone_appointments a where a.id = ap) = v_ap);
  perform _m064cb.ok(s, 'no_thread_not_cold', not exists (select 1 from screening_v2.whatsapp_threads t
      where t.application_link_id = _m064cb.link_of(e))
    and (select l.call_lane from screening_v2.ashby_application_links l where l.id = _m064cb.link_of(e)) is null);

  -- (ii) awaiting_retry; the newest non-superseded appointment is a candidate_whatsapp one that ended
  -- missed an hour ago (12:30-13:00): the "booking ended undialled" wait holds the dial, so press 1
  -- answers soon and the moved retry, its ledger row and the stamp are all undone
  e := _m064cb.fx('c14-wait', 1402, 'awaiting_retry');
  perform _m064cb.att(e, _m064cb.at(d, 0));
  update screening_v2.phone_engagements
     set next_eligible_at = v_now, last_attempt_at = _m064cb.at(d, 0), no_answer_attempts = 1
   where id = e;
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, v_now - interval '90 minutes', v_now - interval '1 hour', screening_v2.phone_ist_date(v_now), 'missed',
          'candidate_whatsapp', null, v_now - interval '1 hour', v_now - interval '1 hour');
  perform _m064cb.ok(s, 'wait_in_force', screening_v2.phone_whatsapp_gate(e, 'initial', v_now) = 'wa_deferred',
    screening_v2.phone_whatsapp_gate(e, 'initial', v_now));
  perform _m064cb.rung(s, 'c14-wait', e, _m064cb.num(1402), v_now, 'soon');
  perform _m064cb.ok(s, 'wait_state_kept', _m064cb.state(e) = 'awaiting_retry/-' and _m064cb.next_at(e) = v_now);

  -- (iii) a SECOND engagement built exactly as (ii), with no appointment row at all: stamped (so (ii)'s
  -- soon is the booking wait)
  e3 := _m064cb.fx('c14-nowait', 1403, 'awaiting_retry');
  perform _m064cb.att(e3, _m064cb.at(d, 0));
  update screening_v2.phone_engagements
     set next_eligible_at = v_now, last_attempt_at = _m064cb.at(d, 0), no_answer_attempts = 1
   where id = e3;
  perform _m064cb.ok(s, 'no_wait_gate_ok', screening_v2.phone_whatsapp_gate(e3, 'initial', v_now) = 'ok');
  perform _m064cb.ans('c14-nowait', _m064cb.num(1403), null, v_now);
  r := _m064cb.dig('c14-nowait', '1', _m064cb.num(1403), v_now + interval '20 seconds');
  perform _m064cb.ok(s, 'no_wait_stamped', r = '{"status":"ok","say":"press1","outcome":"stamped"}'::jsonb, r::text);
  perform _m064cb.ok(s, 'no_wait_moved', _m064cb.state(e3) = 'eligible/call_now' and _m064cb.ledger(e3) = 1
    and (_m064cb.row('c14-nowait')).callback_engagement_id = e3, _m064cb.state(e3));

  update screening_v2.whatsapp_control set ever_on_at = v_prev where control_key = 'default';
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C15 9 then 9 with a live WhatsApp booking, AC-B45.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C15_wa_booking_optout'; d integer := 18; e uuid; ap uuid; r jsonb; v_slot timestamptz;
  v_prev timestamptz;
begin
  select ever_on_at into v_prev from screening_v2.whatsapp_control where control_key = 'default';
  update screening_v2.whatsapp_control set ever_on_at = _m064cb.at(d - 1, 120) where control_key = 'default';
  e := _m064cb.fx('c15', 1501, 'scheduled');
  perform _m064cb.att(e, _m064cb.at(d, -2 * 1440 + 60));
  v_slot := _m064cb.at(d, 120);
  insert into screening_v2.phone_appointments
    (engagement_id, starts_at, ends_at, ist_date, status, source, created_by, created_at, updated_at)
  values (e, v_slot, v_slot + interval '30 minutes', screening_v2.phone_ist_date(v_slot), 'scheduled',
          'candidate_whatsapp', null, v_slot + interval '30 minutes', v_slot + interval '30 minutes')
  returning id into ap;
  -- S1 ground: import-ready (resume handle, ingestion ready), the dialler not halted (read only), the
  -- slot inside 09:00-21:00 IST, an active consent template
  perform _m064cb.ok(s, 'import_ready', (select r0.state from screening_v2.ashby_resume_ingestions r0
    where r0.application_link_id = _m064cb.link_of(e)) = 'ready');
  perform _m064cb.ok(s, 'not_halted', (select halted_at is null from screening_v2.phone_control where control_key = 'default'));
  perform _m064cb.ok(s, 'slot_in_window', screening_v2.phone_ist_window_open(v_slot)
    and screening_v2.phone_ist_window_open(v_slot + interval '29 minutes'));
  perform _m064cb.ok(s, 'active_template', exists (select 1 from screening_v2.consent_templates where is_active));
  -- before the 9-9: the booked dial is offered
  perform _m064cb.ok(s, 'before_dialable', screening_v2.phone_due_row_dialable(e, v_slot + interval '1 minute'));
  perform _m064cb.ok(s, 'before_book_listed', exists (
    select 1 from screening_v2.list_phone_wa_book_due(v_slot + interval '1 minute', 5, 60, false) x where x.id = e));
  -- 9 then 9
  perform _m064cb.ans('c15', _m064cb.num(1501), null, _m064cb.at(d, 100));
  perform _m064cb.dig('c15', '9', _m064cb.num(1501), _m064cb.at(d, 100.2));
  r := _m064cb.dig('c15', '9', _m064cb.num(1501), _m064cb.at(d, 100.4));
  perform _m064cb.ok(s, 'opted_out', r = '{"status":"ok","say":"optout_done","outcome":"opted_out"}'::jsonb, r::text);
  perform _m064cb.ok(s, 'suppressed', _m064cb.supp(_m064cb.num(1501)) = 1);
  perform _m064cb.ok(s, 'booking_kept', (select status from screening_v2.phone_appointments where id = ap) = 'scheduled'
    and _m064cb.state(e) = 'scheduled/-');
  -- after: neither read offers it
  perform _m064cb.ok(s, 'after_not_dialable', not screening_v2.phone_due_row_dialable(e, v_slot + interval '1 minute'));
  perform _m064cb.ok(s, 'after_book_not_listed', not exists (
    select 1 from screening_v2.list_phone_wa_book_due(v_slot + interval '1 minute', 5, 60, false) x where x.id = e));
  r := screening_v2.admit_phone_attempt(e, 'scheduled', 'm064cb', 5, v_slot + interval '1 minute');
  perform _m064cb.ok(s, 'admission_refuses', r ->> 'status' = 'suppressed', r::text);
  update screening_v2.whatsapp_control set ever_on_at = v_prev where control_key = 'default';
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- C13 no inbound row holds a phone number (last: every scenario's rows exist).
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare s constant text := 'C13_no_number'; n integer;
begin
  select count(*) into n
    from screening_v2.phone_inbound_calls i, _m064cb.nums k
   where position(substr(k.n, 2) in concat_ws('|', i.plivo_call_uuid, i.greeting, i.caller_sha256, i.step,
                                                  i.key_pressed, i.outcome, i.route, i.bot_fallback)) > 0;
  perform _m064cb.ok(s, 'no_built_number_stored', n = 0, n::text);
  select count(*) into n from screening_v2.phone_inbound_calls i
   where position('+' in concat_ws('|', i.plivo_call_uuid, i.greeting, i.caller_sha256, i.step, i.key_pressed, i.outcome, i.route, i.bot_fallback)) > 0;
  perform _m064cb.ok(s, 'no_plus_anywhere', n = 0, n::text);
  -- every text column of the table is one of those eight (0256 added route and bot_fallback; a new column would need a look here)
  select count(*) into n from information_schema.columns
   where table_schema = 'screening_v2' and table_name = 'phone_inbound_calls' and data_type = 'text';
  perform _m064cb.ok(s, 'eight_text_columns', n = 8, n::text);
  perform _m064cb.ok(s, 'rows_written', (select count(*) from screening_v2.phone_inbound_calls) > 150);
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _m064cb.result;
  raise notice 'REPORT >> m064 call-back line: % checks passed', n;
end;
$$;

rollback;
