-- =====================================================================
-- 0252 assertions (M064 part C2, WP-D): the rejection rule in apply_phone_event.
-- Run against the complete migration chain, in ONE transaction that is rolled back. Self-contained:
-- every fixture is a plain insert here (no scripts/phone-canary helper). Every call carries an
-- explicit p_now; the halt is never touched. A failed check raises 'm064_reject: <check>: <detail>'.
--
-- Calls are driven through the production RPCs (admit_phone_attempt, stamp_phone_attempt_dial,
-- apply_phone_event, sweep_phone_same_day_retry, list_phone_due, phone_due_any,
-- phone_due_row_dialable, work_probe_phone, and 0246's whatsapp_book_check / whatsapp_book_take /
-- schedule_phone_appointment / list_phone_wa_book_due). Day N is 2026-12-07 11:00 IST plus N days.
-- The two thresholds are never written here as numbers of the shipped defaults: every scenario sets
-- phone_dial_rules itself (R = ring seconds, T = talk seconds) and places its events relative to the
-- values it set (R - 1, R, R + 1; T - 1, T, T + 1).
--
--   S0  catalog: header, SET clause and ACL as 0195; three marked hunks; hunk text rules; the sweep
--       and the due read not re-declared (AC-N3).
--   S1  inertness (AC-D1, AC-N2): the 0195 body (the live body with the three hunks cut out) is
--       installed under a scratch name; with reject_limit 0 every listed event returns the same jsonb
--       and leaves the same engagement / attempt / event / appointment / audit images as it. With the
--       limit 2 the non-rejection shapes are equal too, and a rejection differs ONLY by the mark (and,
--       for a first decline, next_eligible_at).
--   D2  first decline: declined, awaiting_retry, next_eligible_at = tomorrow's opening; no read and no
--       admission takes it the same day, before and after the +5 h sweep; the probe agrees; due at
--       tomorrow's opening, not a second earlier.
--   D7  second rejection (decline then early hang-up): abandoned_no_answer / rejected_twice, a real
--       dialing -> abandoned_no_answer transition with the new reason (legal edge, 0042 reason CHECK).
--   D8  a new cycle does not count the old cycle's rejections.
--   D3..D17, D10, D11, D13, KNOB, B1, B2: see each block.
-- No phone number appears here: numbers are built from parts ('+91' || '9' || nine digits).
-- =====================================================================
\set ON_ERROR_STOP on

begin;

create schema if not exists _m064d;

create function _m064d.chk(p_check text, p_ok boolean, p_detail text default null)
returns void language plpgsql as $$
begin
  if p_ok is distinct from true then
    raise exception 'm064_reject: %: %', p_check, coalesce(p_detail, 'condition not true');
  end if;
end;
$$;

-- Day N at 11:00 IST plus p_secs seconds.
create function _m064d.at(p_day integer, p_secs numeric default 0)
returns timestamptz language sql immutable as $$
  select '2026-12-07T05:30:00Z'::timestamptz + make_interval(days => p_day) + make_interval(secs => p_secs::double precision);
$$;

-- The instant the 0195 pre-disclosure branch and the 0252 decline defer to: the next IST day's opening.
create function _m064d.next_open(p_now timestamptz)
returns timestamptz language sql stable as $$
  select screening_v2.phone_next_window_open(
           (screening_v2.phone_ist_date(p_now) + 1)::timestamp at time zone 'Asia/Kolkata');
$$;

create function _m064d.rules(p_limit integer, p_ring integer, p_talk integer)
returns void language sql as $$
  update screening_v2.phone_dial_rules
     set reject_limit = p_limit, reject_ring_seconds = p_ring, reject_talk_seconds = p_talk
   where id;
$$;

-- ── Fixtures ───────────────────────────────────────────────────────────────────────────────
do $$
declare
  v_owner uuid := md5('m064_reject:owner')::uuid;
  v_role  uuid := md5('m064_reject:role')::uuid;
begin
  insert into auth.users (id, email) values (v_owner, 'm064-reject-owner@example.invalid');
  insert into screening_v2.roles (id, title, jd, owner_id) values (v_role, 'M064 reject fixture', 'fixture', v_owner);
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     screening_mode)
  values (md5('m064_reject:map')::uuid, 'm064-reject-job', v_role, v_owner, 'm064-reject-stage-christy',
          'm064-reject-stage-ta', 'enabled', 'manual', 'phone_primary');
end;
$$;

-- The candidate's built number (never a real one): '+91' || '9' || nine digits from n.
create function _m064d.phone(p_n integer)
returns text language sql immutable as $$
  select '+91' || '9' || lpad(p_n::text, 9, '0');
$$;

-- One candidate n (granted consent, valid built number), one resume-backed application link whose
-- ingestion is ready, one engagement in p_state.
create function _m064d.fx(p_n integer, p_state text default 'eligible')
returns uuid language plpgsql as $$
declare
  v_cand uuid := md5('m064_reject:cand:' || p_n)::uuid;
  v_link uuid := md5('m064_reject:link:' || p_n)::uuid;
  v_eng  uuid := md5('m064_reject:eng:' || p_n)::uuid;
  v_s    text;
begin
  insert into screening_v2.candidates (id, role_id, name, email, owner_id, status, phone_e164, phone_valid)
  values (v_cand, md5('m064_reject:role')::uuid, 'M064 reject ' || p_n, 'm064-reject-' || p_n || '@example.invalid',
          md5('m064_reject:owner')::uuid, 'screened', _m064d.phone(p_n), true);
  insert into screening_v2.consent_records (candidate_id, status, consents, version)
  values (v_cand, 'granted',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[],
          '2026-08-04.1');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id,
     external_resume_file_handle)
  values (v_link, 'm064-reject-app-' || p_n, 'm064-reject-job', 'm064-reject-stage-christy',
          md5('m064_reject:map')::uuid, v_cand, repeat('h', 64));
  foreach v_s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v_link, v_s, null, null, null, null);
  end loop;
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state)
  values (v_eng, v_link, v_cand, md5('m064_reject:role')::uuid, p_state);
  return v_eng;
end;
$$;

create function _m064d.admit_raw(p_eng uuid, p_kind text, p_now timestamptz)
returns jsonb language sql as $$
  select screening_v2.admit_phone_attempt(p_eng, p_kind, 'm064-reject', 180, p_now);
$$;

create function _m064d.admit(p_eng uuid, p_kind text, p_now timestamptz)
returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := _m064d.admit_raw(p_eng, p_kind, p_now);
  perform _m064d.chk('admission ' || p_kind, r->>'status' = 'ok', 'refused: ' || r::text);
  return (r->>'attempt_id')::uuid;
end;
$$;

-- The dial stamp (0250) with the attempt's own lease token.
create function _m064d.stamp(p_att uuid, p_now timestamptz)
returns void language plpgsql as $$
declare v text;
begin
  v := screening_v2.stamp_phone_attempt_dial(
         p_att, (select lease_token from screening_v2.phone_call_attempts where id = p_att), null, p_now);
  perform _m064d.chk('stamp', v = 'stamped', 'got ' || coalesce(v, 'null'));
end;
$$;

-- Admission at p_now, then the stamp one second later. The stamp instant is p_now + 1 s.
create function _m064d.dial(p_eng uuid, p_kind text, p_now timestamptz)
returns uuid language plpgsql as $$
declare v uuid;
begin
  v := _m064d.admit(p_eng, p_kind, p_now);
  perform _m064d.stamp(v, p_now + interval '1 second');
  return v;
end;
$$;

-- One event. A webhook / provider callback needs a provider id; the other sources mint their own.
create function _m064d.post(p_att uuid, p_source text, p_event text, p_now timestamptz, p_eng uuid default null)
returns jsonb language sql as $$
  select screening_v2.apply_phone_event(
    p_source, p_event, p_att, case when p_att is null then p_eng end,
    case when p_source in ('livekit_webhook', 'provider_callback')
         then 'm064d-' || replace(coalesce(p_att, p_eng)::text, '-', '') || '-' || replace(p_event, '.', '_')
              || '-' || extract(epoch from p_now)::bigint::text end,
    null, null, p_now);
$$;

create function _m064d.must(p_what text, r jsonb)
returns jsonb language plpgsql as $$
begin
  perform _m064d.chk(p_what, r->>'status' = 'applied', 'not applied: ' || r::text);
  return r;
end;
$$;

create function _m064d.eng(p_eng uuid)
returns screening_v2.phone_engagements language sql stable as $$
  select * from screening_v2.phone_engagements where id = p_eng;
$$;

create function _m064d.att(p_att uuid)
returns screening_v2.phone_call_attempts language sql stable as $$
  select * from screening_v2.phone_call_attempts where id = p_att;
$$;

create function _m064d.st(p_eng uuid)
returns text language sql stable as $$
  select state || '/' || coalesce(state_reason, '-') || ' nea=' || coalesce(next_eligible_at::text, 'null')
         || ' term=' || coalesce(terminal_at::text, 'null')
    from screening_v2.phone_engagements where id = p_eng;
$$;

-- An engagement-scoped internal post (what the sweeps post).
create function _m064d.roll(p_eng uuid, p_now timestamptz)
returns void language plpgsql as $$
begin
  -- The sweep's own id shape (one per engagement and IST day), so a later day's roll is not a duplicate.
  perform _m064d.must('day.rolled', screening_v2.apply_phone_event(
    'internal', 'day.rolled', null, p_eng,
    'dayroll:' || p_eng::text || ':' || screening_v2.phone_ist_date(p_now)::text, null, null, p_now));
end;
$$;

-- The candidate picks up at p_now (call.answered from the worker).
create function _m064d.answer(p_att uuid, p_now timestamptz)
returns void language plpgsql as $$
begin
  perform _m064d.must('call.answered', _m064d.post(p_att, 'internal', 'call.answered', p_now));
end;
$$;

create function _m064d.due_ids(p_now timestamptz, p_eng uuid)
returns integer language sql stable as $$
  select count(*)::integer from screening_v2.list_phone_due(p_now, 200, 60, p_eng, false);
$$;

-- Images of everything apply_phone_event can write for one engagement.
create function _m064d.img(p_eng uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'eng', (select to_jsonb(e) from screening_v2.phone_engagements e where e.id = p_eng),
    'att', (select jsonb_agg(to_jsonb(a) order by a.attempt_seq, a.id)
              from screening_v2.phone_call_attempts a where a.engagement_id = p_eng),
    'ev',  (select jsonb_agg(to_jsonb(v) - 'id' order by v.received_at, v.provider_event_id)
              from screening_v2.phone_call_events v where v.engagement_id = p_eng),
    'ap',  (select jsonb_agg(to_jsonb(ap) - 'id' order by ap.starts_at)
              from screening_v2.phone_appointments ap where ap.engagement_id = p_eng),
    'au',  (select count(*) from screening_v2.audit_events),
    'sup', (select count(*) from screening_v2.phone_suppressions));
$$;

-- The whole-database reads (phone_due_any, work_probe_phone) answer for every phone row, and
-- scripts/supabase-test.sh runs this file on a shared database that holds rows other suites
-- committed. So a "this row adds no due work" check compares the read with the database's own answer
-- WITHOUT this file's cycle, never with a constant: the cycle is closed inside a subtransaction, the
-- same reads are taken (after the same sweep when p_sweep), and everything is undone. On an empty
-- database every base answer is false and the check is the constant it was.
create function _m064d.base(p_eng uuid, p_now timestamptz, p_sweep boolean)
returns jsonb language plpgsql as $$
declare
  v_out jsonb;
begin
  begin
    update screening_v2.phone_engagements
       set state = 'cancelled', state_reason = 'm064_base', terminal_at = p_now
     where id = p_eng;
    if p_sweep then
      perform screening_v2.sweep_phone_same_day_retry(200, p_now);
    end if;
    v_out := jsonb_build_object(
      'any',      screening_v2.phone_due_any(p_now, 60, false),
      'full',     screening_v2.work_probe_phone(p_now, '{"full": true}'::jsonb) ->> 'due_exists',
      'plain',    screening_v2.work_probe_phone(p_now, '{}'::jsonb) ->> 'due_exists',
      'dialable', screening_v2.work_probe_phone(p_now, '{"phone_due_dialable": 1}'::jsonb) ->> 'due_exists');
    raise exception using errcode = 'MD002', message = 'm064d_base_undo';
  exception when sqlstate 'MD002' then null;
  end;
  return v_out;
end;
$$;

-- Runs one event through p_fn inside a subtransaction, captures the answer and the images, and undoes
-- everything. Variables survive the undo; the database does not change.
create function _m064d.trial(p_fn text, p_att uuid, p_eng uuid, p_source text, p_event text, p_now timestamptz)
returns jsonb language plpgsql as $$
declare
  v_r   jsonb;
  v_out jsonb;
begin
  begin
    execute format('select %s(%L, %L, %L::uuid, %L::uuid, %L, null, null, %L::timestamptz)',
                   p_fn, p_source, p_event, p_att, case when p_att is null then p_eng end,
                   case when p_source in ('livekit_webhook', 'provider_callback')
                        then 'm064d-trial-' || replace(coalesce(p_att, p_eng)::text, '-', '') || '-'
                             || replace(p_event, '.', '_') end,
                   p_now)
      into v_r;
    v_out := jsonb_build_object('ret', v_r - 'event_id', 'img', _m064d.img(p_eng));
    raise exception using errcode = 'P0001', message = 'm064d_undo';
  exception when raise_exception then
    if sqlerrm <> 'm064d_undo' then
      raise;
    end if;
  end;
  return v_out;
end;
$$;

-- The live function and the 0195 reference on the same fixture, both undone.
create function _m064d.both(p_att uuid, p_eng uuid, p_source text, p_event text, p_now timestamptz)
returns jsonb language sql as $$
  select jsonb_build_object(
    'real', _m064d.trial('screening_v2.apply_phone_event', p_att, p_eng, p_source, p_event, p_now),
    'ref',  _m064d.trial('_m064d.ref_apply_phone_event',   p_att, p_eng, p_source, p_event, p_now));
$$;

create function _m064d.same(p_check text, p_both jsonb)
returns void language plpgsql as $$
begin
  perform _m064d.chk(p_check || ' (applied)', (p_both->'real'->'ret'->>'status') is not null, p_both::text);
  perform _m064d.chk(p_check, p_both->'real' = p_both->'ref',
                     'live: ' || (p_both->'real')::text || ' | 0195: ' || (p_both->'ref')::text);
end;
$$;

-- An image without the attempt marks (and, when asked, without the engagement's next_eligible_at).
create function _m064d.norm(p_img jsonb, p_drop_nea boolean)
returns jsonb language sql immutable as $$
  select jsonb_set(
           jsonb_set(p_img, '{img,att}',
                     coalesce((select jsonb_agg(x - 'rejection') from jsonb_array_elements(p_img->'img'->'att') x),
                              'null'::jsonb)),
           '{img,eng}',
           case when p_drop_nea then (p_img->'img'->'eng') - 'next_eligible_at' else p_img->'img'->'eng' end);
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S0. Catalog.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  v_oid   oid := 'screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)'::regprocedure;
  v_p     record;
  v_src   text;
  v_hunks text := '';
  v_i     integer;
  v_j     integer;
  v_rest  text;
begin
  select * into v_p from pg_proc where oid = v_oid;
  perform _m064d.chk('S0 security definer', v_p.prosecdef);
  perform _m064d.chk('S0 SET clauses', v_p.proconfig = array['search_path=pg_catalog, screening_v2'],
                     coalesce(v_p.proconfig::text, 'null'));
  perform _m064d.chk('S0 plpgsql volatile', v_p.provolatile = 'v'
                     and (select lanname from pg_language where oid = v_p.prolang) = 'plpgsql');
  perform _m064d.chk('S0 returns jsonb', pg_get_function_result(v_oid) = 'jsonb');
  perform _m064d.chk('S0 one declaration',
    (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and p.proname = 'apply_phone_event') = 1);
  perform _m064d.chk('S0 acl: anon/authenticated cannot execute',
    not has_function_privilege('anon', v_oid, 'EXECUTE') and not has_function_privilege('authenticated', v_oid, 'EXECUTE'));
  perform _m064d.chk('S0 acl: service_role executes', has_function_privilege('service_role', v_oid, 'EXECUTE'));
  perform _m064d.chk('S0 acl: no PUBLIC execute',
    not exists (select 1 from aclexplode(coalesce(v_p.proacl, acldefault('f', v_p.proowner))) x
                 where x.grantee = 0 and x.privilege_type = 'EXECUTE'));

  v_src := v_p.prosrc;
  perform _m064d.chk('S0 three open markers',
    (length(v_src) - length(replace(v_src, '-- ▼ 0252 rejections', ''))) / length('-- ▼ 0252 rejections') = 3);
  perform _m064d.chk('S0 three close markers',
    (length(v_src) - length(replace(v_src, '-- ▲ 0252 rejections', ''))) / length('-- ▲ 0252 rejections') = 3);
  -- The hunk text: no clock, no swallowed error, no new status literal, no outcome writer, no charge.
  v_rest := v_src;
  loop
    v_i := strpos(v_rest, '-- ▼ 0252 rejections');
    exit when v_i = 0;
    v_j := strpos(substr(v_rest, v_i), '-- ▲ 0252 rejections');
    v_hunks := v_hunks || substr(v_rest, v_i, v_j + length('-- ▲ 0252 rejections') - 1) || E'\n';
    v_rest := substr(v_rest, v_i + v_j);
  end loop;
  perform _m064d.chk('S0 hunks read no clock',
    v_hunks !~* '(now\s*\(|current_timestamp|clock_timestamp|statement_timestamp|transaction_timestamp|localtimestamp|current_date)');
  perform _m064d.chk('S0 hunks swallow no error', v_hunks !~* 'when\s+others' and v_hunks !~* '\mexception\M');
  perform _m064d.chk('S0 hunks add no status literal', v_hunks !~* '''status''');
  perform _m064d.chk('S0 hunks write no outcome and no charge',
    strpos(v_hunks, 'v_outcome := ''') = 0 and strpos(v_hunks, 'v_charge') = 0);
  perform _m064d.chk('S0 hunks read the four knobs only through the functions',
    strpos(v_hunks, 'screening_v2.phone_max_rejections_per_cycle()') > 0
    and strpos(v_hunks, 'screening_v2.phone_reject_ring_seconds()') > 0
    and strpos(v_hunks, 'screening_v2.phone_reject_talk_seconds()') > 0
    and strpos(v_hunks, 'phone_dial_rules') = 0);
  -- AC-N3: the sweep and the due read are not re-declared by 0252.
  perform _m064d.chk('S0 sweep not re-declared',
    strpos(pg_get_functiondef('screening_v2.sweep_phone_same_day_retry(integer,timestamptz)'::regprocedure), '0252') = 0);
  perform _m064d.chk('S0 sweep_day_rolled not re-declared',
    strpos(pg_get_functiondef('screening_v2.sweep_phone_day_rolled(integer,timestamptz)'::regprocedure), '0252') = 0);
  perform _m064d.chk('S0 admission not re-declared',
    strpos(pg_get_functiondef('screening_v2.admit_phone_attempt(uuid,text,text,integer,timestamptz)'::regprocedure), '0252') = 0);
  -- The rejected_twice reason fits the 0042 reason CHECK as it stands (proved again by D7's real write).
  perform _m064d.chk('S0 reason check is the 0042 regex',
    (select pg_get_constraintdef(c.oid) from pg_constraint c
      where c.conname = 'chk_phone_engagements_reason'
        and c.conrelid = 'screening_v2.phone_engagements'::regclass) like '%^[a-z0-9_.:-]{1,64}$%');
end;
$$;

-- The 0195 reference: the live definition with the three marked hunks cut out, as whole lines,
-- installed under a scratch name in this rolled-back transaction.
do $$
declare
  v_def   text := pg_get_functiondef(
                    'screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)'::regprocedure);
  v_open  text := E'\n  -- ▼ 0252 rejections\n';
  v_close text := E'  -- ▲ 0252 rejections\n';
  v_i     integer;
  v_j     integer;
  v_n     integer := 0;
  v_b     integer;
  v_k     integer;
begin
  -- 0256 (a candidate calls in) re-declares it once more, plus blocks marked `M065 inbound`: cut first.
  v_def := regexp_replace(v_def, '[ ]*?-- ▼ M065 inbound.*?-- ▲ M065 inbound[^\n]*\n', '', 'g');
  -- 0254 re-declares apply_phone_event as this body plus four blocks marked `0254 opt-out` (the
  -- opt-out before consent, phone_optout_pre_consent_assert.sql). They are cut first, whole lines
  -- at any indent, so what remains is the 0252 body and the cut below gives 0195 as before.
  loop
    v_i := strpos(v_def, '-- ▼ 0254 opt-out');
    exit when v_i = 0;
    v_b := v_i;
    while v_b > 1 and substr(v_def, v_b - 1, 1) <> E'\n' loop v_b := v_b - 1; end loop;
    v_j := strpos(substr(v_def, v_i), '-- ▲ 0254 opt-out');
    perform _m064d.chk('S1 reference: 0254 close marker', v_j > 0);
    v_k := v_i + v_j - 1 + length('-- ▲ 0254 opt-out');
    while v_k <= length(v_def) and substr(v_def, v_k, 1) <> E'\n' loop v_k := v_k + 1; end loop;
    v_def := substr(v_def, 1, v_b - 1) || substr(v_def, v_k + 1);
  end loop;
  loop
    v_i := strpos(v_def, v_open);
    exit when v_i = 0;
    v_j := strpos(substr(v_def, v_i + 1), v_close);
    perform _m064d.chk('S1 reference: close marker', v_j > 0);
    v_def := substr(v_def, 1, v_i) || substr(v_def, v_i + v_j + length(v_close));
    v_n := v_n + 1;
  end loop;
  perform _m064d.chk('S1 reference: three hunks cut', v_n = 3, v_n::text);
  perform _m064d.chk('S1 reference: nothing of 0252 left',
    strpos(v_def, '0252') = 0 and strpos(v_def, 'v_reject') = 0 and strpos(v_def, 'rejection =') = 0
    and strpos(v_def, 'phone_max_rejections_per_cycle') = 0);
  perform _m064d.chk('S1 reference: the 0195 cap is still there', strpos(v_def, 'pre_consent_hangup_limit') > 0);
  v_def := replace(v_def, 'FUNCTION screening_v2.apply_phone_event(', 'FUNCTION _m064d.ref_apply_phone_event(');
  perform _m064d.chk('S1 reference: renamed', strpos(v_def, 'FUNCTION _m064d.ref_apply_phone_event(') > 0);
  execute v_def;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- D2. First decline (AC-D2): declined, awaiting_retry, tomorrow's opening; nothing takes it today.
--     Runs first so the global reads (phone_due_any, work_probe_phone) see only this row.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  rr     integer := 7;
  tt     integer := 9;
  e     uuid := _m064d.fx(1);
  a     uuid;
  t0    timestamptz := _m064d.at(0);
  tb    timestamptz;
  t16   timestamptz := _m064d.at(0, 5 * 3600 + 5 * 60);     -- 16:05 IST, +5 h 05 min
  tn    timestamptz;
  v     screening_v2.phone_engagements%rowtype;
  w     screening_v2.phone_call_attempts%rowtype;
  r     jsonb;
  b     jsonb;
begin
  perform _m064d.rules(2, rr, tt);
  a  := _m064d.dial(e, 'initial', t0);                       -- stamp at t0 + 1 s
  tb := t0 + make_interval(secs => 1 + rr - 1);                -- rr - 1 after the stamp
  perform _m064d.must('D2 call.busy', _m064d.post(a, 'internal', 'call.busy', tb));
  w := _m064d.att(a);
  v := _m064d.eng(e);
  tn := _m064d.next_open(tb);
  perform _m064d.chk('D2 tomorrow opening is on the next IST day',
    screening_v2.phone_ist_date(tn) = screening_v2.phone_ist_date(tb) + 1 and tn > tb, tn::text);
  perform _m064d.chk('D2 attempt marked declined', w.rejection = 'declined', coalesce(w.rejection, 'null'));
  perform _m064d.chk('D2 attempt busy / ended', w.outcome_class = 'busy' and w.state = 'ended');
  perform _m064d.chk('D2 awaiting_retry, open, next day opening',
    v.state = 'awaiting_retry' and v.terminal_at is null and v.next_eligible_at = tn, _m064d.st(e));
  perform _m064d.chk('D2 the no-answer charge is kept', v.no_answer_attempts = 1, v.no_answer_attempts::text);

  -- Same day, five minutes later: no read, no admission.
  perform _m064d.chk('D2 +5 min list_phone_due', _m064d.due_ids(tb + interval '5 minutes', e) = 0);
  perform _m064d.chk('D2 +5 min row not dialable', not screening_v2.phone_due_row_dialable(e, tb + interval '5 minutes'));
  r := _m064d.admit_raw(e, 'no_answer_retry', tb + interval '5 minutes');
  perform _m064d.chk('D2 +5 min admission refused', r->>'status' = 'state_not_admissible', r::text);

  -- 16:05: the probe sees the sweep work and no due row (AC-D14 preview of P2).
  b := _m064d.base(e, t16, false);
  r := screening_v2.work_probe_phone(t16, '{"full": true}'::jsonb);
  perform _m064d.chk('D2 probe before sweep: due_exists as without this row (false on an empty database)',
    r->>'due_exists' = b->>'full', format('probe %s base %s', r, b));
  perform _m064d.chk('D2 probe before sweep: sameday true', r->'sweeps'->>'sameday' = 'true', r::text);
  b := _m064d.base(e, t16, true);
  perform screening_v2.sweep_phone_same_day_retry(200, t16);
  v := _m064d.eng(e);
  perform _m064d.chk('D2 sweep: eligible / same_day_retry_due, next_eligible_at kept',
    v.state = 'eligible' and v.state_reason = 'same_day_retry_due' and v.next_eligible_at = tn, _m064d.st(e));
  perform _m064d.chk('D2 after sweep: list_phone_due', _m064d.due_ids(t16, e) = 0);
  perform _m064d.chk('D2 after sweep: phone_due_any as without this row (false on an empty database)',
    screening_v2.phone_due_any(t16, 60, false) = (b->>'any')::boolean, b::text);
  perform _m064d.chk('D2 after sweep: row not dialable (urgent reads gate)', not screening_v2.phone_due_row_dialable(e, t16));
  r := _m064d.admit_raw(e, 'no_answer_retry', t16);
  perform _m064d.chk('D2 after sweep: admission refused not_yet_eligible', r->>'status' = 'not_yet_eligible', r::text);
  r := screening_v2.work_probe_phone(t16, '{}'::jsonb);
  perform _m064d.chk('D2 after sweep: probe due_exists as without this row (false on an empty database)',
    r->>'due_exists' = b->>'plain', format('probe %s base %s', r, b));
  r := screening_v2.work_probe_phone(t16, '{"phone_due_dialable": 1}'::jsonb);
  perform _m064d.chk('D2 after sweep: dialable probe due_exists as without this row (false on an empty database)',
    r->>'due_exists' = b->>'dialable', format('probe %s base %s', r, b));
  r := _m064d.admit_raw(e, 'no_answer_retry', _m064d.at(0, 9 * 3600 + 59 * 60));   -- 20:59 IST
  perform _m064d.chk('D2 20:59: admission refused not_yet_eligible', r->>'status' = 'not_yet_eligible', r::text);
  perform _m064d.chk('D2 20:59: list_phone_due', _m064d.due_ids(_m064d.at(0, 9 * 3600 + 59 * 60), e) = 0);
  -- The urgent reads require state eligible AND next_eligible_at <= p_now AND phone_due_row_dialable.
  perform _m064d.chk('D2 urgent reads honour next_eligible_at',
    strpos(pg_get_functiondef('screening_v2.list_phone_call_now_due(timestamptz,integer,integer,boolean)'::regprocedure),
           '(e.next_eligible_at is null or e.next_eligible_at <= p_now)') > 0
    and strpos(pg_get_functiondef('screening_v2.list_phone_wa_tap_due(timestamptz,integer,integer,boolean)'::regprocedure),
           '(e.next_eligible_at is null or e.next_eligible_at <= p_now)') > 0);

  -- Tomorrow: not one second before the opening, due at it.
  perform _m064d.chk('D2 opening - 1 s: list_phone_due', _m064d.due_ids(tn - interval '1 second', e) = 0);
  perform _m064d.chk('D2 opening: list_phone_due lists it', _m064d.due_ids(tn, e) = 1);
  perform _m064d.chk('D2 opening: row dialable', screening_v2.phone_due_row_dialable(e, tn));
  r := screening_v2.work_probe_phone(tn, '{}'::jsonb);
  perform _m064d.chk('D2 opening: probe due_exists true', r->>'due_exists' = 'true', r::text);

  -- ── D7. The second rejection, any mix (decline, then an early hang-up) ──
  a := _m064d.dial(e, 'no_answer_retry', tn);
  perform _m064d.answer(a, tn + interval '5 seconds');
  perform _m064d.must('D7 participant_left',
    _m064d.post(a, 'internal', 'sip.participant_left', tn + make_interval(secs => 5 + tt - 1)));
  v := _m064d.eng(e);
  w := _m064d.att(a);
  perform _m064d.chk('D7 abandoned_no_answer / rejected_twice',
    v.state = 'abandoned_no_answer' and v.state_reason = 'rejected_twice', _m064d.st(e));
  perform _m064d.chk('D7 terminal_at = p_now', v.terminal_at = tn + make_interval(secs => 5 + tt - 1), _m064d.st(e));
  perform _m064d.chk('D7 next_eligible_at unchanged', v.next_eligible_at = tn, _m064d.st(e));
  perform _m064d.chk('D7 attempt marked early_hangup',
    w.rejection = 'early_hangup' and w.outcome_class = 'abandoned_pre_disclosure', coalesce(w.rejection, 'null'));
  perform _m064d.chk('D7 two marks in the row',
    (select count(*) from screening_v2.phone_call_attempts where engagement_id = e and rejection is not null) = 2);
  -- The ledger recorded the closing transition as applied.
  perform _m064d.chk('D7 ledger applied',
    exists (select 1 from screening_v2.phone_call_events where attempt_id = a and event_type = 'sip.participant_left' and applied));

  -- ── D8. A new cycle starts clean: the old cycle's two marks do not count ──
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, cycle_number)
  values (md5('m064_reject:eng:1:c2')::uuid, md5('m064_reject:link:1')::uuid, md5('m064_reject:cand:1')::uuid,
          md5('m064_reject:role')::uuid, 'eligible', 2);
  a := _m064d.dial(md5('m064_reject:eng:1:c2')::uuid, 'initial', _m064d.at(3));
  perform _m064d.must('D8 call.busy', _m064d.post(a, 'internal', 'call.busy', _m064d.at(3, 1 + rr - 1)));
  v := _m064d.eng(md5('m064_reject:eng:1:c2')::uuid);
  perform _m064d.chk('D8 cycle 2: marked, not closed',
    (_m064d.att(a)).rejection = 'declined' and v.state = 'awaiting_retry' and v.terminal_at is null,
    _m064d.st(md5('m064_reject:eng:1:c2')::uuid));
  perform _m064d.chk('D8 the candidate has three marks over two cycles',
    (select count(*) from screening_v2.phone_call_attempts a2
       join screening_v2.phone_engagements e2 on e2.id = a2.engagement_id
      where e2.candidate_id = md5('m064_reject:cand:1')::uuid and a2.rejection is not null) = 3);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S1. Inertness (AC-D1, AC-N2) against the 0195 reference on identical fixtures.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  rr  integer := 7;
  tt  integer := 9;
  t  timestamptz := _m064d.at(10);
  s  timestamptz := _m064d.at(10, 1);                  -- the stamp instant of a dial at t
  e  uuid;
  a  uuid;
  b  jsonb;
  lim integer;
begin
  foreach lim in array array[0] loop
    perform _m064d.rules(lim, rr, tt);
    -- call.busy at R - 1 after the stamp (a rejection were the rule on).
    e := _m064d.fx(101); a := _m064d.dial(e, 'initial', t);
    perform _m064d.same('S1 limit 0 call.busy R-1', _m064d.both(a, e, 'internal', 'call.busy', s + make_interval(secs => rr - 1)));
    -- sip.originate_rejected_busy at R - 1.
    e := _m064d.fx(102); a := _m064d.dial(e, 'initial', t);
    perform _m064d.same('S1 limit 0 originate_rejected_busy R-1',
      _m064d.both(a, e, 'provider_callback', 'sip.originate_rejected_busy', s + make_interval(secs => rr - 1)));
    -- call.answered.
    e := _m064d.fx(103); a := _m064d.dial(e, 'initial', t);
    perform _m064d.same('S1 limit 0 call.answered', _m064d.both(a, e, 'internal', 'call.answered', s + interval '3 seconds'));
    -- sip.participant_left pre-consent at T - 1 after the answer.
    e := _m064d.fx(104); a := _m064d.dial(e, 'initial', t);
    perform _m064d.answer(a, s + interval '3 seconds');
    perform _m064d.same('S1 limit 0 participant_left T-1',
      _m064d.both(a, e, 'internal', 'sip.participant_left', s + make_interval(secs => 3 + tt - 1)));
    -- sip.connection_aborted at +1.
    perform _m064d.same('S1 limit 0 connection_aborted',
      _m064d.both(a, e, 'internal', 'sip.connection_aborted', s + interval '4 seconds'));
    -- candidate.deferred_pre_disclosure at +1.
    perform _m064d.same('S1 limit 0 deferred_pre_disclosure',
      _m064d.both(a, e, 'internal', 'candidate.deferred_pre_disclosure', s + interval '4 seconds'));
    -- retry.same_day_due and day.rolled on an awaiting_retry row (a busy within R put it there).
    e := _m064d.fx(105); a := _m064d.dial(e, 'initial', t);
    perform _m064d.must('S1 busy for awaiting_retry', _m064d.post(a, 'internal', 'call.busy', s + make_interval(secs => rr - 1)));
    perform _m064d.same('S1 limit 0 retry.same_day_due',
      _m064d.both(null, e, 'internal', 'retry.same_day_due', t + interval '5 hours 5 minutes'));
    perform _m064d.same('S1 limit 0 day.rolled',
      _m064d.both(null, e, 'internal', 'day.rolled', _m064d.at(11)));
    perform _m064d.chk('S1 limit 0: no mark anywhere',
      not exists (select 1 from screening_v2.phone_call_attempts where rejection is not null
                    and engagement_id in (select id from screening_v2.phone_engagements
                                           where candidate_id in (select id from screening_v2.candidates
                                                                   where email like 'm064-reject-10_@example.invalid'))));
    perform _m064d.chk('S1 limit 0: no-deferral row kept null next_eligible_at',
      (_m064d.eng(e)).next_eligible_at is null, _m064d.st(e));
  end loop;

  -- Limit 2: the shapes that are NOT rejections equal 0195 exactly.
  perform _m064d.rules(2, rr, tt);
  t := _m064d.at(20); s := _m064d.at(20, 1);
  e := _m064d.fx(111); a := _m064d.dial(e, 'initial', t);
  perform _m064d.same('S1 limit 2 call.busy R+1', _m064d.both(a, e, 'internal', 'call.busy', s + make_interval(secs => rr + 1)));
  perform _m064d.same('S1 limit 2 call.no_answer R-1', _m064d.both(a, e, 'internal', 'call.no_answer', s + make_interval(secs => rr - 1)));
  perform _m064d.same('S1 limit 2 call.failed R-1', _m064d.both(a, e, 'internal', 'call.failed', s + make_interval(secs => rr - 1)));
  perform _m064d.same('S1 limit 2 call.answered', _m064d.both(a, e, 'internal', 'call.answered', s + interval '2 seconds'));
  perform _m064d.answer(a, s + interval '2 seconds');
  perform _m064d.same('S1 limit 2 participant_left T+1',
    _m064d.both(a, e, 'internal', 'sip.participant_left', s + make_interval(secs => 2 + tt + 1)));
  perform _m064d.same('S1 limit 2 connection_aborted +1',
    _m064d.both(a, e, 'internal', 'sip.connection_aborted', s + interval '3 seconds'));
  perform _m064d.same('S1 limit 2 deferred_pre_disclosure +1',
    _m064d.both(a, e, 'internal', 'candidate.deferred_pre_disclosure', s + interval '3 seconds'));
  perform _m064d.same('S1 limit 2 reconciliation participant_left',
    _m064d.both(a, e, 'reconciliation', 'sip.participant_left', s + interval '3 seconds'));
  -- No stamp: the same busy at R - 1 of an unstamped dial.
  e := _m064d.fx(112); a := _m064d.admit(e, 'initial', t);
  perform _m064d.same('S1 limit 2 unstamped busy', _m064d.both(a, e, 'internal', 'call.busy', t + make_interval(secs => rr - 1)));

  -- Limit 2, a rejection: the ONLY differences are the mark (and a first decline's next_eligible_at).
  e := _m064d.fx(113); a := _m064d.dial(e, 'initial', t);
  b := _m064d.both(a, e, 'internal', 'call.busy', s + make_interval(secs => rr - 1));
  perform _m064d.chk('S1 decline: equal but for the mark and next_eligible_at',
    _m064d.norm(b->'real', true) = _m064d.norm(b->'ref', true), b::text);
  perform _m064d.chk('S1 decline: live marks, 0195 does not',
    (b->'real'->'img'->'att'->0->>'rejection') = 'declined' and (b->'ref'->'img'->'att'->0->>'rejection') is null, b::text);
  perform _m064d.chk('S1 decline: live defers to tomorrow, 0195 keeps null',
    (b->'real'->'img'->'eng'->>'next_eligible_at')::timestamptz = _m064d.next_open(s + make_interval(secs => rr - 1))
    and (b->'ref'->'img'->'eng'->>'next_eligible_at') is null, b::text);
  perform _m064d.answer(a, s + interval '2 seconds');
  b := _m064d.both(a, e, 'internal', 'sip.participant_left', s + make_interval(secs => 2 + tt - 1));
  perform _m064d.chk('S1 early hang-up: equal but for the mark',
    _m064d.norm(b->'real', false) = _m064d.norm(b->'ref', false), b::text);
  perform _m064d.chk('S1 early hang-up: live marks, 0195 does not',
    (b->'real'->'img'->'att'->0->>'rejection') = 'early_hangup' and (b->'ref'->'img'->'att'->0->>'rejection') is null, b::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- D3. sip.originate_rejected_busy exactly at R after the stamp -> declined (the bound is inclusive).
-- D4. busy at R + 1 -> no mark (today's behaviour, and the 2-a-day still works: AC-D13);
--     unstamped busy -> none; busy before the stamp -> none.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  rr   integer := 7;
  tt   integer := 9;
  e   uuid;
  a   uuid;
  r   jsonb;
  v   screening_v2.phone_engagements%rowtype;
begin
  perform _m064d.rules(2, rr, tt);
  -- D3
  e := _m064d.fx(201); a := _m064d.dial(e, 'initial', _m064d.at(22));
  perform _m064d.must('D3 originate_rejected_busy',
    _m064d.post(a, 'provider_callback', 'sip.originate_rejected_busy', _m064d.at(22, 1 + rr)));
  v := _m064d.eng(e);
  perform _m064d.chk('D3 declined at exactly R', (_m064d.att(a)).rejection = 'declined', coalesce((_m064d.att(a)).rejection, 'null'));
  perform _m064d.chk('D3 awaiting_retry, tomorrow opening',
    v.state = 'awaiting_retry' and v.next_eligible_at = _m064d.next_open(_m064d.at(22, 1 + rr)), _m064d.st(e));

  -- D4a: busy at R + 1.
  e := _m064d.fx(202); a := _m064d.dial(e, 'initial', _m064d.at(24));
  perform _m064d.must('D4a call.busy R+1', _m064d.post(a, 'internal', 'call.busy', _m064d.at(24, 1 + rr + 1)));
  v := _m064d.eng(e);
  perform _m064d.chk('D4a no mark', (_m064d.att(a)).rejection is null);
  perform _m064d.chk('D4a awaiting_retry, next_eligible_at untouched',
    v.state = 'awaiting_retry' and v.next_eligible_at is null, _m064d.st(e));
  -- the same-day second dial still happens (2-a-day unchanged) ...
  perform screening_v2.sweep_phone_same_day_retry(200, _m064d.at(24, 5 * 3600 + 5 * 60));
  perform _m064d.chk('D4a sweep released it', (_m064d.eng(e)).state = 'eligible', _m064d.st(e));
  perform _m064d.chk('D4a due the same day', _m064d.due_ids(_m064d.at(24, 5 * 3600 + 6 * 60), e) = 1);
  a := _m064d.dial(e, 'no_answer_retry', _m064d.at(24, 5 * 3600 + 6 * 60));
  perform _m064d.must('D4a second dial rings out',
    _m064d.post(a, 'livekit_webhook', 'sip.originate_timeout', _m064d.at(24, 5 * 3600 + 7 * 60)));
  -- ... and no third: the sweep 5 h later the same day leaves it waiting.
  perform screening_v2.sweep_phone_same_day_retry(200, _m064d.at(24, 9 * 3600 + 55 * 60));
  perform _m064d.chk('D4a no third dial the same day', (_m064d.eng(e)).state = 'awaiting_retry', _m064d.st(e));
  perform _m064d.chk('D4a still no mark',
    not exists (select 1 from screening_v2.phone_call_attempts where engagement_id = e and rejection is not null));

  -- D4b: unstamped busy at R - 1 of the admission.
  e := _m064d.fx(203); a := _m064d.admit(e, 'initial', _m064d.at(26));
  perform _m064d.must('D4b unstamped busy', _m064d.post(a, 'internal', 'call.busy', _m064d.at(26, rr - 1)));
  perform _m064d.chk('D4b no mark without the stamp', (_m064d.att(a)).rejection is null);
  perform _m064d.chk('D4b next_eligible_at untouched', (_m064d.eng(e)).next_eligible_at is null, _m064d.st(e));

  -- D4c: the busy arrives before the stamp (p_now < dial_started_at).
  e := _m064d.fx(204); a := _m064d.admit(e, 'initial', _m064d.at(26));
  perform _m064d.stamp(a, _m064d.at(26, 5));
  perform _m064d.must('D4c busy before the stamp', _m064d.post(a, 'internal', 'call.busy', _m064d.at(26, 4)));
  perform _m064d.chk('D4c no mark before the stamp', (_m064d.att(a)).rejection is null);
  perform _m064d.chk('D4c next_eligible_at untouched', (_m064d.eng(e)).next_eligible_at is null, _m064d.st(e));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- D5. Early hang-up at T - 1 and at exactly T -> early_hangup, eligible, tomorrow's opening.
-- D6. T + 1, sip.connection_aborted, candidate.deferred_pre_disclosure -> none; reconciliation -> ignored.
-- D16. Unstamped early hang-up -> none.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  rr   integer := 7;
  tt   integer := 9;
  e   uuid;
  a   uuid;
  r   jsonb;
  ta   timestamptz;
  v   screening_v2.phone_engagements%rowtype;
begin
  perform _m064d.rules(2, rr, tt);
  -- D5 at T - 1.
  e := _m064d.fx(301); a := _m064d.dial(e, 'initial', _m064d.at(28));
  ta := _m064d.at(28, 4); perform _m064d.answer(a, ta);
  perform _m064d.must('D5 left T-1', _m064d.post(a, 'internal', 'sip.participant_left', ta + make_interval(secs => tt - 1)));
  v := _m064d.eng(e);
  perform _m064d.chk('D5 early_hangup', (_m064d.att(a)).rejection = 'early_hangup', coalesce((_m064d.att(a)).rejection, 'null'));
  perform _m064d.chk('D5 eligible / abandoned_pre_disclosure, tomorrow opening',
    v.state = 'eligible' and v.state_reason = 'abandoned_pre_disclosure' and v.terminal_at is null
    and v.next_eligible_at = _m064d.next_open(ta + make_interval(secs => tt - 1)), _m064d.st(e));
  perform _m064d.chk('D5 uncharged', v.no_answer_attempts = 0);
  -- D5b exactly at T, after classify.human (state human).
  e := _m064d.fx(302); a := _m064d.dial(e, 'initial', _m064d.at(28));
  ta := _m064d.at(28, 4); perform _m064d.answer(a, ta);
  perform _m064d.must('D5b classify.human', _m064d.post(a, 'internal', 'classify.human', ta + interval '1 second'));
  perform _m064d.must('D5b left at T', _m064d.post(a, 'internal', 'sip.participant_left', ta + make_interval(secs => tt)));
  perform _m064d.chk('D5b early_hangup at exactly T (human)', (_m064d.att(a)).rejection = 'early_hangup',
                     coalesce((_m064d.att(a)).rejection, 'null'));

  -- D6 at T + 1.
  e := _m064d.fx(303); a := _m064d.dial(e, 'initial', _m064d.at(30));
  ta := _m064d.at(30, 4); perform _m064d.answer(a, ta);
  perform _m064d.must('D6 left T+1', _m064d.post(a, 'internal', 'sip.participant_left', ta + make_interval(secs => tt + 1)));
  perform _m064d.chk('D6 no mark at T + 1', (_m064d.att(a)).rejection is null);
  perform _m064d.chk('D6 T+1 still today''s pre-disclosure path', (_m064d.eng(e)).state = 'eligible', _m064d.st(e));
  -- D6 connection_aborted at +1.
  e := _m064d.fx(304); a := _m064d.dial(e, 'initial', _m064d.at(30));
  ta := _m064d.at(30, 4); perform _m064d.answer(a, ta);
  perform _m064d.must('D6 connection_aborted', _m064d.post(a, 'internal', 'sip.connection_aborted', ta + interval '1 second'));
  perform _m064d.chk('D6 connection_aborted never counts', (_m064d.att(a)).rejection is null);
  -- D6 deferred_pre_disclosure at +1.
  e := _m064d.fx(305); a := _m064d.dial(e, 'initial', _m064d.at(30));
  ta := _m064d.at(30, 4); perform _m064d.answer(a, ta);
  perform _m064d.must('D6 deferred', _m064d.post(a, 'internal', 'candidate.deferred_pre_disclosure', ta + interval '1 second'));
  perform _m064d.chk('D6 deferred_pre_disclosure never counts', (_m064d.att(a)).rejection is null);
  -- D6 reconciliation participant_left: ignored as before, nothing marked.
  e := _m064d.fx(306); a := _m064d.dial(e, 'initial', _m064d.at(30));
  ta := _m064d.at(30, 4); perform _m064d.answer(a, ta);
  r := _m064d.post(a, 'reconciliation', 'sip.participant_left', ta + interval '1 second');
  perform _m064d.chk('D6 reconciliation ignored',
    r->>'status' = 'ignored' and r->>'ignored_reason' = 'unexpected_event', r::text);
  perform _m064d.chk('D6 reconciliation no mark, still dialing',
    (_m064d.att(a)).rejection is null and (_m064d.eng(e)).state = 'dialing', _m064d.st(e));
  -- D16 unstamped early hang-up at +1.
  e := _m064d.fx(307); a := _m064d.admit(e, 'initial', _m064d.at(30));
  ta := _m064d.at(30, 4); perform _m064d.answer(a, ta);
  perform _m064d.must('D16 left +1', _m064d.post(a, 'internal', 'sip.participant_left', ta + interval '1 second'));
  perform _m064d.chk('D16 no mark without the stamp', (_m064d.att(a)).rejection is null);
  -- D16b a hang-up whose receipt is earlier than the answer's (p_now < answered_at): none.
  e := _m064d.fx(308); a := _m064d.dial(e, 'initial', _m064d.at(30));
  ta := _m064d.at(30, 6); perform _m064d.answer(a, ta);
  perform _m064d.must('D16b left before answered_at', _m064d.post(a, 'internal', 'sip.participant_left', ta - interval '1 second'));
  perform _m064d.chk('D16b no mark before the answer', (_m064d.att(a)).rejection is null);
  perform _m064d.chk('D16b still today''s pre-disclosure path', (_m064d.eng(e)).state = 'eligible', _m064d.st(e));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- D9. A dial the candidate asked for (requested_by callback / wa_tap) never counts.
-- D17. kind scheduled / reconnect never counts (with an initial control on the same shape).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  rr    integer := 7;
  tt    integer := 9;
  e    uuid;
  a    uuid;
  v_k  text;
  i    integer := 0;
  t    timestamptz := _m064d.at(34);
  v    screening_v2.phone_engagements%rowtype;
begin
  perform _m064d.rules(2, rr, tt);
  foreach v_k in array array['callback', 'wa_tap'] loop
    i := i + 1;
    e := _m064d.fx(400 + i); a := _m064d.dial(e, 'initial', _m064d.at(32));
    update screening_v2.phone_call_attempts set requested_by = v_k where id = a;
    perform _m064d.must('D9 busy ' || v_k, _m064d.post(a, 'internal', 'call.busy', _m064d.at(32, 1 + rr - 1)));
    v := _m064d.eng(e);
    perform _m064d.chk('D9 ' || v_k || ' no mark', (_m064d.att(a)).rejection is null);
    perform _m064d.chk('D9 ' || v_k || ' normal awaiting_retry', v.state = 'awaiting_retry' and v.next_eligible_at is null,
                       _m064d.st(e));
  end loop;

  -- Direct attempts on a dialing engagement (the shape apply_phone_event reads), stamped like a dial.
  foreach v_k in array array['initial', 'scheduled', 'reconnect'] loop
    i := i + 1;
    e := _m064d.fx(400 + i, 'dialing');
    insert into screening_v2.phone_call_attempts
      (engagement_id, attempt_seq, epoch, kind, state, ist_date, prior_engagement_state,
       lease_token, lease_owner, lease_expires_at, admitted_at, created_at)
    values (e, 1, 0, v_k, 'admitted', screening_v2.phone_ist_date(t),
            case v_k when 'scheduled' then 'scheduled' when 'reconnect' then 'reconnecting' else 'eligible' end,
            md5('m064_reject:lease:' || i)::uuid, 'm064-reject', t + interval '5 minutes', t, t)
    returning id into a;
    perform _m064d.stamp(a, t + interval '1 second');
    perform _m064d.must('D17 busy ' || v_k, _m064d.post(a, 'internal', 'call.busy', t + make_interval(secs => 1 + rr - 1)));
    if v_k = 'initial' then
      perform _m064d.chk('D17 control: initial on this shape is declined', (_m064d.att(a)).rejection = 'declined');
    else
      perform _m064d.chk('D17 ' || v_k || ' busy no mark', (_m064d.att(a)).rejection is null);
    end if;
    -- The same kind answered and dropped inside T.
    i := i + 1;
    e := _m064d.fx(400 + i, 'dialing');
    insert into screening_v2.phone_call_attempts
      (engagement_id, attempt_seq, epoch, kind, state, ist_date, prior_engagement_state,
       lease_token, lease_owner, lease_expires_at, admitted_at, created_at)
    values (e, 1, 0, v_k, 'admitted', screening_v2.phone_ist_date(t),
            case v_k when 'scheduled' then 'scheduled' when 'reconnect' then 'reconnecting' else 'eligible' end,
            md5('m064_reject:lease:' || i)::uuid, 'm064-reject', t + interval '5 minutes', t, t)
    returning id into a;
    perform _m064d.stamp(a, t + interval '1 second');
    perform _m064d.answer(a, t + interval '3 seconds');
    perform _m064d.must('D17 left ' || v_k, _m064d.post(a, 'internal', 'sip.participant_left', t + make_interval(secs => 3 + tt - 1)));
    if v_k = 'initial' then
      perform _m064d.chk('D17 control: initial on this shape is an early hang-up', (_m064d.att(a)).rejection = 'early_hangup');
    else
      perform _m064d.chk('D17 ' || v_k || ' early hang-up no mark', (_m064d.att(a)).rejection is null);
    end if;
  end loop;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- D10. Two early hang-ups -> rejected_twice before the 0195 cap; a third hang-up that is also the
--      second rejection -> the 0195 cap fires first and keeps its reason, the attempt still marked;
--      limit 0 -> the cap exactly as before, nothing marked.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  rr   integer := 7;
  tt   integer := 9;
  e   uuid;
  a   uuid;
  d   integer;
  b   jsonb;
  v   screening_v2.phone_engagements%rowtype;
begin
  perform _m064d.rules(2, rr, tt);
  -- D10a: two quick hang-ups.
  e := _m064d.fx(501);
  for d in 36 .. 37 loop
    a := _m064d.dial(e, case when d = 36 then 'initial' else 'no_answer_retry' end, _m064d.at(d));
    perform _m064d.answer(a, _m064d.at(d, 4));
    perform _m064d.must('D10a left', _m064d.post(a, 'internal', 'sip.participant_left', _m064d.at(d, 4 + tt - 1)));
  end loop;
  v := _m064d.eng(e);
  perform _m064d.chk('D10a rejected_twice on the 2nd hang-up (cap is 3)',
    v.state = 'abandoned_no_answer' and v.state_reason = 'rejected_twice', _m064d.st(e));
  perform _m064d.chk('D10a 0195 cap still 3', screening_v2.phone_max_pre_consent_hangups() = 3);

  -- D10b: T + 2 (not a rejection, but a hang-up in the run), then two within T.
  e := _m064d.fx(502);
  for d in 40 .. 42 loop
    a := _m064d.dial(e, case when d = 40 then 'initial' else 'no_answer_retry' end, _m064d.at(d));
    perform _m064d.answer(a, _m064d.at(d, 4));
    if d = 42 then
      -- The third hang-up: compare with 0195 (only the mark differs), then apply it.
      b := _m064d.both(a, e, 'internal', 'sip.participant_left', _m064d.at(d, 4 + tt - 1));
      perform _m064d.chk('D10b third: equal to 0195 but for the mark',
        _m064d.norm(b->'real', false) = _m064d.norm(b->'ref', false), b::text);
    end if;
    perform _m064d.must('D10b left',
      _m064d.post(a, 'internal', 'sip.participant_left', _m064d.at(d, 4 + case when d = 40 then tt + 2 else tt - 1 end)));
    if d = 41 then
      perform _m064d.chk('D10b first rejection leaves it eligible', (_m064d.eng(e)).state = 'eligible', _m064d.st(e));
    end if;
  end loop;
  v := _m064d.eng(e);
  perform _m064d.chk('D10b the 0195 cap fires first and keeps its reason',
    v.state = 'abandoned_no_answer' and v.state_reason = 'pre_consent_hangup_limit', _m064d.st(e));
  perform _m064d.chk('D10b the third attempt is still marked', (_m064d.att(a)).rejection = 'early_hangup');
  perform _m064d.chk('D10b the first (T + 2) is not marked',
    (select rejection from screening_v2.phone_call_attempts where engagement_id = e and attempt_seq = 1) is null);

  -- D10c: limit 0, three hang-ups within T: the cap exactly as before, nothing marked.
  perform _m064d.rules(0, rr, tt);
  e := _m064d.fx(503);
  for d in 44 .. 46 loop
    a := _m064d.dial(e, case when d = 44 then 'initial' else 'no_answer_retry' end, _m064d.at(d));
    perform _m064d.answer(a, _m064d.at(d, 4));
    b := _m064d.both(a, e, 'internal', 'sip.participant_left', _m064d.at(d, 4 + tt - 1));
    perform _m064d.same('D10c limit 0 hang-up day ' || d, b);
    perform _m064d.must('D10c left', _m064d.post(a, 'internal', 'sip.participant_left', _m064d.at(d, 4 + tt - 1)));
  end loop;
  v := _m064d.eng(e);
  perform _m064d.chk('D10c limit 0: the cap closes the third',
    v.state = 'abandoned_no_answer' and v.state_reason = 'pre_consent_hangup_limit', _m064d.st(e));
  perform _m064d.chk('D10c limit 0: nothing marked',
    not exists (select 1 from screening_v2.phone_call_attempts where engagement_id = e and rejection is not null));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- D11. The no-answer budget's own close keeps no_answer_budget_exhausted; the attempt is marked.
-- D13. The 3-dial cap (0199) still closes the row at its next cold admission.
-- KNOB. The thresholds are read from phone_dial_rules, not written into the function.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  rr   integer := 7;
  tt   integer := 9;
  e   uuid;
  a   uuid;
  r   jsonb;
  v   screening_v2.phone_engagements%rowtype;
begin
  perform _m064d.rules(2, rr, tt);
  -- D11: decline (rejection 1, charge 1), ring-out (charge 2), decline (charge 3 and rejection 2).
  e := _m064d.fx(601);
  a := _m064d.dial(e, 'initial', _m064d.at(48));
  perform _m064d.must('D11 busy 1', _m064d.post(a, 'internal', 'call.busy', _m064d.at(48, 1 + rr - 1)));
  perform _m064d.roll(e, _m064d.at(49));
  a := _m064d.dial(e, 'no_answer_retry', _m064d.at(49, 60));
  perform _m064d.must('D11 ring-out', _m064d.post(a, 'livekit_webhook', 'sip.originate_timeout', _m064d.at(49, 110)));
  perform _m064d.roll(e, _m064d.at(50));
  a := _m064d.dial(e, 'no_answer_retry', _m064d.at(50, 60));
  perform _m064d.must('D11 busy 3', _m064d.post(a, 'internal', 'call.busy', _m064d.at(50, 61 + rr - 1)));
  v := _m064d.eng(e);
  perform _m064d.chk('D11 budget close keeps its reason',
    v.state = 'abandoned_no_answer' and v.state_reason = 'no_answer_budget_exhausted' and v.no_answer_attempts = 3,
    _m064d.st(e));
  perform _m064d.chk('D11 the third attempt is still marked', (_m064d.att(a)).rejection = 'declined');

  -- D13: ring-out, busy at R + 1, early hang-up (rejection 1) -> eligible; the 4th cold admission closes.
  e := _m064d.fx(602);
  a := _m064d.dial(e, 'initial', _m064d.at(52));
  perform _m064d.must('D13 ring-out', _m064d.post(a, 'livekit_webhook', 'sip.originate_timeout', _m064d.at(52, 50)));
  perform _m064d.roll(e, _m064d.at(53));
  a := _m064d.dial(e, 'no_answer_retry', _m064d.at(53, 60));
  perform _m064d.must('D13 busy R+1', _m064d.post(a, 'internal', 'call.busy', _m064d.at(53, 61 + rr + 1)));
  perform _m064d.roll(e, _m064d.at(54));
  a := _m064d.dial(e, 'no_answer_retry', _m064d.at(54, 60));
  perform _m064d.answer(a, _m064d.at(54, 64));
  perform _m064d.must('D13 left T-1', _m064d.post(a, 'internal', 'sip.participant_left', _m064d.at(54, 64 + tt - 1)));
  perform _m064d.chk('D13 one rejection: still open', (_m064d.eng(e)).state = 'eligible' and (_m064d.att(a)).rejection = 'early_hangup',
                     _m064d.st(e));
  r := _m064d.admit_raw(e, 'no_answer_retry', _m064d.at(55));
  v := _m064d.eng(e);
  perform _m064d.chk('D13 the 0199 limit closes at the 4th cold admission',
    r->>'status' = 'engagement_terminal' and v.state = 'abandoned_no_answer' and v.state_reason = 'dial_limit_reached',
    r::text || ' ' || _m064d.st(e));

  -- KNOB: with R = 25 a busy 20 s after the stamp is a decline; with R = 7 it is not (D4a's shape).
  perform _m064d.rules(2, 25, 30);
  e := _m064d.fx(603); a := _m064d.dial(e, 'initial', _m064d.at(58));
  perform _m064d.must('KNOB busy +20', _m064d.post(a, 'internal', 'call.busy', _m064d.at(58, 1 + 20)));
  perform _m064d.chk('KNOB ring 25: busy at +20 is declined', (_m064d.att(a)).rejection = 'declined');
  e := _m064d.fx(604); a := _m064d.dial(e, 'initial', _m064d.at(58));
  perform _m064d.answer(a, _m064d.at(58, 4));
  perform _m064d.must('KNOB left +20', _m064d.post(a, 'internal', 'sip.participant_left', _m064d.at(58, 4 + 20)));
  perform _m064d.chk('KNOB talk 30: hang-up at +20 is an early hang-up', (_m064d.att(a)).rejection = 'early_hangup');
  perform _m064d.rules(2, rr, tt);
  e := _m064d.fx(605); a := _m064d.dial(e, 'initial', _m064d.at(58));
  perform _m064d.must('KNOB busy +20 at R 7', _m064d.post(a, 'internal', 'call.busy', _m064d.at(58, 1 + 20)));
  perform _m064d.chk('KNOB ring 7: busy at +20 is not declined', (_m064d.att(a)).rejection is null);
  e := _m064d.fx(606); a := _m064d.dial(e, 'initial', _m064d.at(58));
  perform _m064d.answer(a, _m064d.at(58, 4));
  perform _m064d.must('KNOB left +20 at T 9', _m064d.post(a, 'internal', 'sip.participant_left', _m064d.at(58, 4 + 20)));
  perform _m064d.chk('KNOB talk 9: hang-up at +20 is not an early hang-up', (_m064d.att(a)).rejection is null);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- B1 (0246 on main). After a first decline (deferred to tomorrow's opening) the person books a call
--     time on WhatsApp: today is refused as not_yet, tomorrow 10:00 is booked; it is dialled at its
--     booked time, and being a scheduled dial a quick decline is never marked (the row would
--     otherwise close as rejected_twice).
-- B2 (0246 on main). A row closed as rejected_twice: what booking a time answers today (pinned).
-- ═════════════════════════════════════════════════════════════════════
create function _m064d.thread(p_n integer, p_now timestamptz)
returns uuid language plpgsql as $$
declare v uuid := md5('m064_reject:thread:' || p_n)::uuid;
begin
  insert into screening_v2.whatsapp_threads
    (id, application_link_id, candidate_id, lane, recipient_sha256, last_activity_at, created_at, updated_at)
  values (v, md5('m064_reject:link:' || p_n)::uuid, md5('m064_reject:cand:' || p_n)::uuid, 'warm',
          screening_v2.sha256_hex(_m064d.phone(p_n)), p_now, p_now, p_now);
  return v;
end;
$$;

do $$
declare
  rr     integer := 7;
  tt     integer := 9;
  e     uuid;
  a     uuid;
  th    uuid;
  t0    timestamptz := _m064d.at(60);
  tc    timestamptz := _m064d.at(60, 300);                  -- 11:05 IST, the candidate writes
  slot  timestamptz;
  r     jsonb;
  c     text;
  v     screening_v2.phone_engagements%rowtype;
  n_ap  integer;
begin
  perform _m064d.rules(2, rr, tt);
  -- B1
  e := _m064d.fx(701);
  a := _m064d.dial(e, 'initial', t0);
  perform _m064d.must('B1 call.busy', _m064d.post(a, 'internal', 'call.busy', t0 + make_interval(secs => 1 + rr - 1)));
  perform _m064d.chk('B1 first decline deferred', (_m064d.att(a)).rejection = 'declined'
    and (_m064d.eng(e)).next_eligible_at = _m064d.next_open(t0), _m064d.st(e));
  th := _m064d.thread(701, tc);
  c := screening_v2.whatsapp_book_check(th, _m064d.at(60, 4 * 3600), false, tc);          -- today 15:00 IST
  perform _m064d.chk('B1 a time today is refused not_yet (pinned)', c = 'not_yet', c);
  slot := _m064d.at(61, -3600);                                                             -- tomorrow 10:00 IST
  c := screening_v2.whatsapp_book_check(th, slot, false, tc);
  perform _m064d.chk('B1 tomorrow 10:00 is bookable', c = 'ok', c);
  r := screening_v2.schedule_phone_appointment(e, _m064d.at(60, 4 * 3600), _m064d.at(60, 4 * 3600 + 1800),
                                               'candidate_whatsapp', null, null, tc);
  perform _m064d.chk('B1 schedule_phone_appointment refuses today: slot_not_yet_eligible (pinned)',
    r->>'status' = 'slot_not_yet_eligible'
    and not exists (select 1 from screening_v2.phone_appointments where engagement_id = e), r::text);
  c := screening_v2.whatsapp_book_take(th, slot, tc, false, tc);
  perform _m064d.chk('B1 booked', c = 'book_take_ok', c);
  v := _m064d.eng(e);
  perform _m064d.chk('B1 scheduled with a candidate_whatsapp slot',
    v.state = 'scheduled' and exists (select 1 from screening_v2.phone_appointments
                                       where engagement_id = e and source = 'candidate_whatsapp'
                                         and status = 'scheduled' and starts_at = slot), _m064d.st(e));
  perform _m064d.chk('B1 not dialled before its time',
    not exists (select 1 from screening_v2.list_phone_wa_book_due(slot - interval '1 minute', 5, 60, false) x where x.id = e));
  perform _m064d.chk('B1 dialled at its booked time',
    exists (select 1 from screening_v2.list_phone_wa_book_due(slot, 5, 60, false) x where x.id = e));
  a := _m064d.dial(e, 'scheduled', slot);
  perform _m064d.chk('B1 the booked dial is kind scheduled', (_m064d.att(a)).kind = 'scheduled');
  perform _m064d.must('B1 booked call declined at R - 1', _m064d.post(a, 'internal', 'call.busy', slot + make_interval(secs => 1 + rr - 1)));
  v := _m064d.eng(e);
  perform _m064d.chk('B1 the scheduled dial is never marked', (_m064d.att(a)).rejection is null);
  perform _m064d.chk('B1 still open (one rejection, not closed as rejected_twice)',
    v.terminal_at is null and v.state_reason is distinct from 'rejected_twice', _m064d.st(e));

  -- B1b: the same after the +5 h sweep made the deferred row eligible (next_eligible_at kept).
  e := _m064d.fx(703);
  a := _m064d.dial(e, 'initial', _m064d.at(62));
  perform _m064d.must('B1b call.busy', _m064d.post(a, 'internal', 'call.busy', _m064d.at(62, 1 + rr - 1)));
  perform screening_v2.sweep_phone_same_day_retry(200, _m064d.at(62, 5 * 3600 + 5 * 60));
  v := _m064d.eng(e);
  perform _m064d.chk('B1b eligible with tomorrow''s opening',
    v.state = 'eligible' and v.next_eligible_at = _m064d.next_open(_m064d.at(62)), _m064d.st(e));
  tc := _m064d.at(62, 5 * 3600 + 10 * 60);                                                  -- 16:10 IST
  th := _m064d.thread(703, tc);
  c := screening_v2.whatsapp_book_check(th, _m064d.at(62, 7 * 3600), false, tc);            -- today 18:00 IST
  perform _m064d.chk('B1b a time today is refused not_yet (pinned)', c = 'not_yet', c);
  r := screening_v2.schedule_phone_appointment(e, _m064d.at(62, 7 * 3600), _m064d.at(62, 7 * 3600 + 1800),
                                               'candidate_whatsapp', null, null, tc);
  perform _m064d.chk('B1b schedule_phone_appointment refuses today: slot_not_yet_eligible (pinned)',
    r->>'status' = 'slot_not_yet_eligible', r::text);
  slot := _m064d.next_open(_m064d.at(62));                                                  -- tomorrow 09:00 IST, the opening itself
  c := screening_v2.whatsapp_book_take(th, slot, tc, false, tc);
  perform _m064d.chk('B1b the opening itself books normally', c = 'book_take_ok', c);
  perform _m064d.chk('B1b scheduled', (_m064d.eng(e)).state = 'scheduled', _m064d.st(e));
  perform _m064d.chk('B1b dialled at its booked time',
    exists (select 1 from screening_v2.list_phone_wa_book_due(slot, 5, 60, false) x where x.id = e));
  a := _m064d.dial(e, 'scheduled', slot);
  perform _m064d.answer(a, slot + interval '4 seconds');
  perform _m064d.must('B1b booked call hung up within T',
    _m064d.post(a, 'internal', 'sip.participant_left', slot + make_interval(secs => 4 + tt - 1)));
  perform _m064d.chk('B1b the scheduled dial is never marked; the row stays open',
    (_m064d.att(a)).rejection is null and (_m064d.eng(e)).terminal_at is null, _m064d.st(e));

  -- B2: two quick hang-ups close the row as rejected_twice, then the person tries to book.
  e := _m064d.fx(702);
  a := _m064d.dial(e, 'initial', _m064d.at(64));
  perform _m064d.answer(a, _m064d.at(64, 4));
  perform _m064d.must('B2 left 1', _m064d.post(a, 'internal', 'sip.participant_left', _m064d.at(64, 4 + tt - 1)));
  a := _m064d.dial(e, 'no_answer_retry', _m064d.at(65));
  perform _m064d.answer(a, _m064d.at(65, 4));
  perform _m064d.must('B2 left 2', _m064d.post(a, 'internal', 'sip.participant_left', _m064d.at(65, 4 + tt - 1)));
  perform _m064d.chk('B2 closed rejected_twice', (_m064d.eng(e)).state_reason = 'rejected_twice'
                     and (_m064d.eng(e)).terminal_at is not null, _m064d.st(e));
  tc := _m064d.at(65, 600);
  slot := _m064d.at(66, -3600);                                                             -- the next day 10:00 IST
  th := _m064d.thread(702, tc);
  n_ap := (select count(*) from screening_v2.phone_appointments where engagement_id = e);
  c := screening_v2.whatsapp_book_check(th, slot, false, tc);
  perform _m064d.chk('B2 book_check on a rejected_twice row answers closed (pinned)', c = 'closed', c);
  c := screening_v2.whatsapp_book_take(th, slot, tc, false, tc);
  perform _m064d.chk('B2 book_take on a rejected_twice row answers book_take_closed (pinned)', c = 'book_take_closed', c);
  r := screening_v2.schedule_phone_appointment(e, slot, slot + interval '30 minutes', 'candidate_whatsapp', null, null, tc);
  perform _m064d.chk('B2 schedule_phone_appointment refuses engagement_terminal (pinned)',
    r->>'status' = 'engagement_terminal', r::text);
  perform _m064d.chk('B2 no slot written, row still closed, never listed',
    (select count(*) from screening_v2.phone_appointments where engagement_id = e) = n_ap
    and (_m064d.eng(e)).state = 'abandoned_no_answer'
    and not exists (select 1 from screening_v2.list_phone_wa_book_due(slot, 5, 60, false) x where x.id = e),
    _m064d.st(e));
  r := _m064d.admit_raw(e, 'scheduled', slot);
  perform _m064d.chk('B2 admission refuses the closed row', r->>'status' = 'engagement_terminal', r::text);
end;
$$;

do $$ begin raise notice 'REPORT >> m064_reject_assert: all checks passed'; end $$;

rollback;
