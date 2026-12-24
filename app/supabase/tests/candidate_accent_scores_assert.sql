-- 0245 (M060): the accent listening result of a TA-pending candidate, proven on real Postgres.
--
-- Executed inside the SQL harness against the complete schema (every migration applied; never stubs).
-- ONE transaction, rolled back; any failed assertion raises and stops.
--
-- What it proves:
--   P1 posture: the table has RLS on and no policy, service_role only; the five functions are executable by
--      service_role only; each sets search_path and nothing else; the gates, the inputs and the read definers, the
--      claim and the store not; no index of the facts names ta_decision (0198's rule); no advisory lock anywhere.
--   P2 the table's checks: a score only with ok, a claim-only row carries nothing, the key shapes, the fixed codes
--      (no `sign_failed`), the claim names its key, pending tries only beside an ok result for other recordings.
--   G  the gates (the helper, run as service_role): TA pending only (accepted left out); blocked, restricted
--      (pending and fulfilled) and deletion-requested candidates left out; an opt-out in any form (an opted_out
--      engagement, an opt_out outcome on any leg, an event on a leg with no session, a candidate_opt_out suppression
--      by candidate id or by the line's digest; a wrong_number suppression does not count) leaves out every recording; every pre-consent outcome (opt_out, declined,
--      consent_failed, abandoned_pre_disclosure, voicemail) leaves out its leg; only consent-bound legs (session
--      bound), ready, within the size cap, not revoked, the session not quarantined and its recording not deleted.
--   I  the inputs: exactly the helper's answers; at most the six newest legs, oldest first; the key is the sha256
--      of the sorted attempt ids; newest candidate first; truncated; recordings keys to skip hold no place; 22023.
--   C  the claim: claimed (naming its key), then held; not due once stored with the same key; due again on a new key;
--      not_due for recordings that are no longer the current ones; a failed result is retried after 30 minutes and
--      at most three times; an expired claim lapses; refused and gone; 22023.
--   S  the store: only while the row holds an unexpired claim on that key (refused otherwise, nothing written); the
--      row, rounded; clears the claim; attempts per key; `changed` when the recordings changed, the candidate opted
--      out or left TA pending (only the claim cleared); a fence that appears during the claim refuses and clears it;
--      a failure on new recordings keeps an ok result and counts pending tries (3, then not due until the recordings
--      change again); a later ok replaces the row; refused, gone; 22023 on every malformed argument.
--   R  the assistant's read: stored results only while the gates still give recordings (an opt-out, a revoked
--      recording or a fence after an ok hides it; claim-only rows never); an ok kept beside newer failing recordings
--      IS returned; another model version none; 22023.
--   E  erasure: deleting the candidate deletes their rows.
--
-- Rows are made up ("Accent candidate N").

begin;

create schema _as;
create table _as.passed (label text primary key);
grant usage on schema _as to service_role;
grant all on all tables in schema _as to service_role;

create function _as.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ACCENT SCORES FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _as.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _as.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _as.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'ACCENT SCORES FAIL: % (accepted)', p_label;
end;
$$;

create function _as.id(p_kind text, n integer) returns uuid language sql immutable as $$
  select ('02450000-0000-4000-' || p_kind || '-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _as.cid(n integer) returns uuid language sql immutable as $$ select _as.id('8100', n) $$;
-- Attempt n*10+k is leg k of candidate n; its session has the same number.
create function _as.att(n integer) returns uuid language sql immutable as $$ select _as.id('8300', n) $$;
create function _as.sid(n integer) returns uuid language sql immutable as $$ select _as.id('8200', n) $$;
create function _as.owner() returns uuid language sql immutable as $$ select '02450000-0000-4000-8000-0000000000a1'::uuid $$;
create function _as.role() returns uuid language sql immutable as $$ select '02450000-0000-4000-8000-0000000000b1'::uuid $$;
create function _as.job() returns uuid language sql immutable as $$ select '02450000-0000-4000-8000-0000000000e1'::uuid $$;
-- The key of a set of attempts, written independently of the migration: sorted text ids joined by commas.
create function _as.key(p_atts integer[]) returns text language sql immutable as $$
  select encode(sha256(convert_to(string_agg(_as.att(x)::text, ',' order by _as.att(x)::text), 'UTF8')), 'hex')
    from unnest(p_atts) x
$$;
create function _as.inputs(p_limit integer default 50) returns jsonb language sql volatile as $$
  select screening_v2.candidate_accent_audio_inputs('xlsr16-s2-p5-v1', p_limit)
$$;
-- The last three digits of the candidates in an inputs answer, in order.
create function _as.ids(v jsonb) returns text language sql immutable as $$
  select coalesce(string_agg(right(e.r->>'candidate_id', 3), ',' order by e.o), '')
    from jsonb_array_elements(v->'rows') with ordinality e(r, o)
$$;
create function _as.row_of(v jsonb, n integer) returns jsonb language sql immutable as $$
  select e.r from jsonb_array_elements(v->'rows') e(r) where (e.r->>'candidate_id')::uuid = _as.cid(n)
$$;
create function _as.claim(n integer, p_key text) returns text language sql volatile as $$
  select screening_v2.candidate_accent_claim(_as.cid(n), 'xlsr16-s2-p5-v1', p_key, 600)
$$;
create function _as.store(n integer, p_key text, p_status text, p_score numeric, p_code text) returns text
language sql volatile as $$
  select screening_v2.candidate_accent_store(_as.cid(n), 'xlsr16-s2-p5-v1', p_key, p_status, p_score, 142.54, 2, p_code)
$$;
-- The last three digits of the candidates the assistant's read returns, sorted.
create function _as.read(p_ns integer[], p_model text default 'xlsr16-s2-p5-v1') returns text language sql volatile as $$
  select coalesce(string_agg(right(r.candidate_id::text, 3), ',' order by r.candidate_id), '')
    from screening_v2.candidate_accent_scores_read(array(select _as.cid(x) from unnest(p_ns) x), p_model) r
$$;
create function _as.gates(n integer) returns jsonb language sql volatile as $$
  select screening_v2.candidate_accent_recordings(_as.cid(n))
$$;
-- The last two digits of the attempts the gates give a candidate, oldest first ('' when none).
create function _as.legs_of(n integer) returns text language sql volatile as $$
  select coalesce(string_agg(right(e->>'attempt_id', 2), ',' order by o), '')
    from jsonb_array_elements(coalesce(screening_v2.candidate_accent_recordings(_as.cid(n))->'recordings', '[]'::jsonb))
         with ordinality x(e, o)
$$;
-- A new good leg k of candidate n (bootstrap user only), newer than every seeded leg.
create function _as.add_leg(n integer, k integer) returns void language plpgsql as $$
begin
  alter table screening_v2.call_sessions disable trigger user;
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  values (_as.sid(n * 10 + k), _as.cid(n), _as.role(), 'live', 'livekit', 'as-phone-' || (n * 10 + k), 'completed');
  alter table screening_v2.call_sessions enable trigger user;
  alter table screening_v2.phone_call_attempts disable trigger user;
  insert into screening_v2.phone_call_attempts
    (id, engagement_id, attempt_seq, epoch, kind, state, prior_engagement_state, ist_date, ist_day_seq, room_name, egress_id,
     egress_status, admitted_at, ended_at, outcome_class, session_id, recording_object_key, recording_manifest_key,
     recording_role, recording_sha256, recording_size_bytes, recording_content_type, recording_session_id, recording_ready)
  values (_as.att(n * 10 + k), _as.id('8500', n), k, 1, 'no_answer_retry', 'ended', 'eligible', date '2026-12-20' + k, 1,
          'as-room-' || (n * 10 + k), 'EG_as' || (n * 10 + k), 'complete',
          timestamptz '2026-12-11 10:00+00' + make_interval(hours => k), timestamptz '2026-12-11 10:20+00' + make_interval(hours => k),
          'completed', _as.sid(n * 10 + k), 'phone-' || _as.att(n * 10 + k) || '-egress.ogg',
          'phone-' || _as.att(n * 10 + k) || '-egress.ogg.json', 'supplementary', repeat('b', 64), 2048, 'audio/ogg',
          _as.sid(n * 10 + k), true);
  alter table screening_v2.phone_call_attempts enable trigger user;
end;
$$;
create function _as.score_row(n integer) returns screening_v2.candidate_accent_scores language sql stable as $$
  select * from screening_v2.candidate_accent_scores where candidate_id = _as.cid(n) and model_version = 'xlsr16-s2-p5-v1'
$$;
grant execute on all functions in schema _as to service_role;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

insert into auth.users (id, email, email_confirmed_at) values (_as.owner(), 'as.owner@interviewkickstart.com', now() - interval '1 day');
insert into screening_v2.roles (id, title) values (_as.role(), 'Accent scores agent');
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
values (_as.job(), 'as-job', _as.role(), _as.owner(), 'as-ai', 'as-ta', 'enabled', 'manual');

-- Candidates 1..22 (a leg nk is leg k of candidate n):
--   1 pending, two good legs (11, 12)                                   -> in, both legs
--   2 pending, a voicemail leg (21) and a good leg (22)                 -> in, leg 22 only
--   3 pending, a good leg (31) and an opt-out EVENT on a leg with no
--     session (32)                                                      -> out, every leg
--   4 pending, a leg not ready (41)                                     -> out
--   5 pending, a leg whose session's recording is revoked (51)          -> out
--   6 accepted by TA, a good leg (61)                                   -> out
--   7 pending, decision-blocked, a good leg (71)                        -> out
--   8 pending, a pending restriction request, a good leg (81)           -> out
--   9 pending, seven good legs (91..97)                                 -> in, the six newest (92..97)
--  10 pending, a good leg with no session bound (101)                   -> out
--  11 pending, a leg over the size cap (111)                            -> out
--  12 no facts row, no legs (the erasure case)
--  13 pending, a good leg (131) and legs declined (132), consent_failed
--     (133), abandoned_pre_disclosure (134), voicemail (135)            -> in, leg 131 only
--  14 pending, a good leg (141) and an opt_out OUTCOME leg (142)        -> out, every leg
--  15 pending, a good leg whose session is quarantined (151)            -> out
--  16 pending, a good leg whose session's recording is deleted (161)    -> out
--  17 pending, a pending deletion request, a good leg (171)             -> out
--  18 pending, a FULFILLED restriction request, a good leg (181)        -> out
--  19 pending, a good leg (191)                                         -> in
--  20 pending, a good leg (201), the engagement opted_out               -> out
--  21 pending, a good leg (211), a candidate_opt_out suppression naming
--     the candidate (another line)                                      -> out
--  22 pending, a good leg (221), a candidate_opt_out suppression of the
--     line's digest naming no candidate                                 -> out
--   1 also has a wrong_number suppression of its own line and id        -> still in
alter table screening_v2.candidates disable trigger user;
insert into screening_v2.candidates (id, name, email, phone_e164, phone_valid, role_id, created_at, decision_use_blocked_at)
select _as.cid(n), 'Accent candidate ' || n, 'as.' || n || '@example.test', '+9198' || lpad(n::text, 8, '0'), true,
       _as.role(), timestamptz '2026-12-01 12:00+05:30' + make_interval(days => n), case when n = 7 then now() end
  from generate_series(1, 22) n;
alter table screening_v2.candidates enable trigger user;
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by, fulfilled_at)
values (_as.cid(8), 'restrict', 'pending', _as.owner(), null),
       (_as.cid(17), 'delete', 'pending', _as.owner(), null),
       (_as.cid(18), 'restrict', 'fulfilled', _as.owner(), now() - interval '1 day');

alter table screening_v2.ashby_application_links disable trigger user;
insert into screening_v2.ashby_application_links
  (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle, candidate_id)
select _as.id('8400', n), 'as-app-' || n, 'as-job', _as.job(), repeat('h', 64), _as.cid(n)
  from generate_series(1, 22) n where n <> 12;
alter table screening_v2.ashby_application_links enable trigger user;

alter table screening_v2.phone_engagements disable trigger user;
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, terminal_at)
select _as.id('8500', n), _as.id('8400', n), _as.cid(n), _as.role(), case when n = 20 then 'opted_out' else 'completed' end,
       timestamptz '2026-12-12 10:00+00'
  from generate_series(1, 22) n where n <> 12;
alter table screening_v2.phone_engagements enable trigger user;

-- The legs: (candidate, leg number, outcome).
create table _as.legs (n integer, k integer, outcome text default 'completed');
insert into _as.legs (n, k) values (1, 1), (1, 2), (2, 2), (3, 1), (3, 2), (4, 1), (5, 1), (6, 1), (7, 1), (8, 1),
  (9, 1), (9, 2), (9, 3), (9, 4), (9, 5), (9, 6), (9, 7), (10, 1), (11, 1), (13, 1), (14, 1), (15, 1), (16, 1),
  (17, 1), (18, 1), (19, 1), (20, 1), (21, 1), (22, 1);
insert into _as.legs (n, k, outcome) values (2, 1, 'voicemail'), (13, 2, 'declined'), (13, 3, 'consent_failed'),
  (13, 4, 'abandoned_pre_disclosure'), (13, 5, 'voicemail'), (14, 2, 'opt_out');

alter table screening_v2.call_sessions disable trigger user;
insert into screening_v2.call_sessions
  (id, candidate_id, role_id, mode, provider, external_call_id, status, recording_revoked_at, recording_quarantined,
   recording_deleted_at)
select _as.sid(n * 10 + k), _as.cid(n), _as.role(), 'live', 'livekit', 'as-phone-' || (n * 10 + k), 'completed',
       case when n = 5 then now() end, n = 15, case when n = 16 then now() end
  from _as.legs;
alter table screening_v2.call_sessions enable trigger user;

alter table screening_v2.phone_call_attempts disable trigger user;
insert into screening_v2.phone_call_attempts
  (id, engagement_id, attempt_seq, epoch, kind, state, prior_engagement_state, ist_date, ist_day_seq, room_name, egress_id,
   egress_status, admitted_at, answered_at, ended_at, outcome_class, session_id,
   recording_object_key, recording_manifest_key, recording_role, recording_sha256, recording_size_bytes,
   recording_content_type, recording_session_id, recording_ready)
select _as.att(n * 10 + k), _as.id('8500', n), k, 1, case when k = 1 then 'initial' else 'no_answer_retry' end, 'ended', 'eligible',
       date '2026-12-10' + k, 1, 'as-room-' || (n * 10 + k), 'EG_as' || (n * 10 + k), 'complete',
       timestamptz '2026-12-10 10:00+00' + make_interval(hours => k),
       timestamptz '2026-12-10 10:01+00' + make_interval(hours => k),
       timestamptz '2026-12-10 10:20+00' + make_interval(hours => k),
       outcome,
       case when n = 10 or (n = 3 and k = 2) then null else _as.sid(n * 10 + k) end,
       'phone-' || _as.att(n * 10 + k) || '-egress.ogg', 'phone-' || _as.att(n * 10 + k) || '-egress.ogg.json',
       case when k = 1 then 'authoritative' else 'supplementary' end, repeat('a', 64),
       case when n = 11 then 26214401 else 1024 end, 'audio/ogg', _as.sid(n * 10 + k), n <> 4
  from _as.legs;
alter table screening_v2.phone_call_attempts enable trigger user;
insert into screening_v2.phone_call_events (source, provider_event_id, engagement_id, attempt_id, event_type, applied)
values ('internal', 'as-optout-32', _as.id('8500', 3), _as.att(32), 'candidate.opt_out', true);
insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
values (_as.cid(21), repeat('c', 64), 'candidate_opt_out', 'candidate'),
       (null, screening_v2.sha256_hex('+9198' || lpad('22', 8, '0')), 'candidate_opt_out', 'candidate'),
       (_as.cid(1), screening_v2.sha256_hex('+9198' || lpad('1', 8, '0')), 'wrong_number', 'candidate');

-- The read model's rows: all pending but 6 (accepted); 12 has none.
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id,
   candidate_group, candidate_group_viewer, ta_decision, facts_version, source_stamp, source_claimed_at)
select _as.cid(n), c.role_id, null, c.created_at, 'screened', 'screened', 'screened', n = 7, 0,
       50, 'hold', 'not_reviewed', false, c.created_at, _as.job(), 'borderline', 'borderline',
       case when n = 6 then 'accepted' else 'pending' end, 27, md5(n::text), now()
  from generate_series(1, 22) n
  join screening_v2.candidates c on c.id = _as.cid(n)
 where n <> 12;
delete from screening_v2.candidate_list_dirty;

-- ═══ P1 posture ════════════════════════════════════════════════════════════
do $$
declare
  r text;
  f text;
begin
  perform _as.ok('P1 the table has row level security',
    (select relrowsecurity from pg_class where oid = 'screening_v2.candidate_accent_scores'::regclass));
  perform _as.ok('P1 the table has no policy',
    not exists (select 1 from pg_policies where schemaname = 'screening_v2' and tablename = 'candidate_accent_scores'));
  foreach r in array array['anon', 'authenticated'] loop
    foreach f in array array['select', 'insert', 'update', 'delete'] loop
      perform _as.ok('P1 ' || r || ' has no ' || f || ' on the table',
        not has_table_privilege(r, 'screening_v2.candidate_accent_scores', f));
    end loop;
  end loop;
  foreach f in array array['select', 'insert', 'update', 'delete'] loop
    perform _as.ok('P1 service_role has ' || f || ' on the table',
      has_table_privilege('service_role', 'screening_v2.candidate_accent_scores', f));
  end loop;
  perform _as.ok('P1 service_role has no truncate or references on the table',
    not has_table_privilege('service_role', 'screening_v2.candidate_accent_scores', 'truncate')
    and not has_table_privilege('service_role', 'screening_v2.candidate_accent_scores', 'references'));
  foreach f in array array['candidate_accent_recordings(uuid)', 'candidate_accent_audio_inputs(text,integer,text[])',
                           'candidate_accent_claim(uuid,text,text,integer)',
                           'candidate_accent_store(uuid,text,text,text,numeric,numeric,integer,text)',
                           'candidate_accent_scores_read(uuid[],text)'] loop
    perform _as.ok('P1 service_role may execute ' || f, has_function_privilege('service_role', 'screening_v2.' || f, 'execute'));
    foreach r in array array['anon', 'authenticated'] loop
      perform _as.ok('P1 ' || r || ' may not execute ' || f, not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
    perform _as.ok('P1 ' || f || ' sets search_path and nothing else',
      (select proconfig from pg_proc where oid = ('screening_v2.' || f)::regprocedure)
        = array['search_path=pg_catalog, screening_v2']);
    perform _as.ok('P1 ' || f || ' takes no advisory lock',
      (select prosrc from pg_proc where oid = ('screening_v2.' || f)::regprocedure) !~ 'pg_advisory');
  end loop;
  perform _as.ok('P1 the gates, the inputs and the read are definers',
    (select prosecdef from pg_proc where oid = 'screening_v2.candidate_accent_recordings(uuid)'::regprocedure)
    and (select prosecdef from pg_proc where oid = 'screening_v2.candidate_accent_audio_inputs(text,integer,text[])'::regprocedure)
    and (select prosecdef from pg_proc where oid = 'screening_v2.candidate_accent_scores_read(uuid[],text)'::regprocedure));
  perform _as.ok('P1 the inputs have one signature',
    (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and p.proname = 'candidate_accent_audio_inputs') = 1);
  perform _as.ok('P1 the claim and the store are not definers',
    not (select prosecdef from pg_proc where oid = 'screening_v2.candidate_accent_claim(uuid,text,text,integer)'::regprocedure)
    and not (select prosecdef from pg_proc
              where oid = 'screening_v2.candidate_accent_store(uuid,text,text,text,numeric,numeric,integer,text)'::regprocedure));
  perform _as.ok('P1 no index of the facts names ta_decision (0198)',
    not exists (select 1 from pg_indexes where schemaname = 'screening_v2' and tablename = 'candidate_list_facts'
                   and indexdef ilike '%ta_decision%'));
  perform _as.ok('P1 the table has only its primary key index',
    (select count(*) from pg_indexes where schemaname = 'screening_v2' and tablename = 'candidate_accent_scores') = 1);
end;
$$;

-- ═══ P2 the table's checks ═════════════════════════════════════════════════
select _as.raises('P2 ok needs a score',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status, recordings_key, scored_at)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'ok', repeat('a', 64), now())$q$, '23514');
select _as.raises('P2 a score only with ok',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status, score, recordings_key, scored_at)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'too_short', 0.5, repeat('a', 64), now())$q$, '23514');
select _as.raises('P2 a claim-only row carries no result',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, speech_seconds)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 10)$q$, '23514');
select _as.raises('P2 a stored row has its key and time',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'unusable')$q$, '23514');
select _as.raises('P2 the key is 64 hex',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status, recordings_key, scored_at)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'unusable', 'abc', now())$q$, '23514');
select _as.raises('P2 the code is one of the fixed list',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status, recordings_key, scored_at, last_error)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'failed', repeat('a', 64), now(), 'free text')$q$, '23514');
select _as.raises('P2 the agent''s own sign_failed is not a stored code',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status, recordings_key, scored_at, last_error)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'failed', repeat('a', 64), now(), 'sign_failed')$q$, '23514');
select _as.raises('P2 a status outside the four',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status, recordings_key, scored_at)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'great', repeat('a', 64), now())$q$, '23514');
select _as.raises('P2 a claim names its key',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, claimed_until)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', now() + interval '1 minute')$q$, '23514');
select _as.raises('P2 a claim key without an end',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, claim_key)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', repeat('a', 64))$q$, '23514');
select _as.raises('P2 pending tries only beside an ok result',
  $q$insert into screening_v2.candidate_accent_scores
       (candidate_id, model_version, status, recordings_key, scored_at, pending_key, pending_attempts, pending_at)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'failed', repeat('a', 64), now(), repeat('b', 64), 1, now())$q$, '23514');
select _as.raises('P2 pending tries are for other recordings',
  $q$insert into screening_v2.candidate_accent_scores
       (candidate_id, model_version, status, score, recordings_key, scored_at, pending_key, pending_attempts, pending_at)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'ok', 0.5, repeat('a', 64), now(), repeat('a', 64), 1, now())$q$, '23514');
select _as.raises('P2 pending counts need a pending key',
  $q$insert into screening_v2.candidate_accent_scores
       (candidate_id, model_version, status, score, recordings_key, scored_at, pending_attempts)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'ok', 0.5, repeat('a', 64), now(), 2)$q$, '23514');
select _as.raises('P2 a pending code from the fixed list',
  $q$insert into screening_v2.candidate_accent_scores
       (candidate_id, model_version, status, score, recordings_key, scored_at, pending_key, pending_attempts, pending_error, pending_at)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'ok', 0.5, repeat('a', 64), now(), repeat('b', 64), 1, 'sign_failed', now())$q$, '23514');
select _as.raises('P2 the candidate must exist',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version) values (_as.cid(99), 'xlsr16-s2-p5-v1')$q$, '23503');

-- ═══ G the gates ═══════════════════════════════════════════════════════════
set local role service_role;
do $$
begin
  perform _as.ok('G candidate 1: both legs', _as.legs_of(1) = '11,12', _as.legs_of(1));
  perform _as.ok('G a voicemail leg is left out', _as.legs_of(2) = '22', _as.legs_of(2));
  perform _as.ok('G declined, consent_failed, abandoned_pre_disclosure and voicemail legs are left out',
    _as.legs_of(13) = '31', _as.legs_of(13));
  perform _as.ok('G an opt_out outcome on any leg: no recording at all', _as.gates(14) is null);
  perform _as.ok('G an opt-out event on a leg with no session: no recording at all', _as.gates(3) is null);
  perform _as.ok('G a leg not ready', _as.gates(4) is null);
  perform _as.ok('G a session whose recording is revoked', _as.gates(5) is null);
  perform _as.ok('G accepted by TA', _as.gates(6) is null);
  perform _as.ok('G decision-blocked', _as.gates(7) is null);
  perform _as.ok('G a pending restriction request', _as.gates(8) is null);
  perform _as.ok('G a leg with no session bound (consent)', _as.gates(10) is null);
  perform _as.ok('G a leg over the size cap', _as.gates(11) is null);
  perform _as.ok('G no facts row', _as.gates(12) is null);
  perform _as.ok('G a quarantined session', _as.gates(15) is null);
  perform _as.ok('G a session whose recording is deleted', _as.gates(16) is null);
  perform _as.ok('G a pending deletion request', _as.gates(17) is null);
  perform _as.ok('G a fulfilled restriction request', _as.gates(18) is null);
  perform _as.ok('G an unknown candidate', _as.gates(99) is null);
  perform _as.ok('G an opted_out engagement: no recording at all', _as.gates(20) is null);
  perform _as.ok('G a candidate_opt_out suppression naming the candidate', _as.gates(21) is null);
  perform _as.ok('G a candidate_opt_out suppression of the line''s digest', _as.gates(22) is null);
  perform _as.ok('G a wrong_number suppression does not count as an opt-out', _as.legs_of(1) = '11,12');
  perform _as.ok('G at most the six newest legs, oldest first', _as.legs_of(9) = '92,93,94,95,96,97', _as.legs_of(9));
  perform _as.ok('G the key is the sha256 of the sorted attempt ids', _as.gates(1)->>'recordings_key' = _as.key(array[11, 12]));
  perform _as.ok('G the key of the six', _as.gates(9)->>'recordings_key' = _as.key(array[92, 93, 94, 95, 96, 97]));
end;
$$;

-- ═══ I the inputs ══════════════════════════════════════════════════════════
do $$
declare
  v jsonb;
begin
  v := _as.inputs();
  perform _as.ok('I exactly the due TA-pending candidates, newest first', _as.ids(v) = '019,013,009,002,001', _as.ids(v));
  perform _as.ok('I not truncated', (v->>'truncated')::boolean is false);
  perform _as.ok('I candidate 1: both legs, oldest first, the object keys read',
    _as.row_of(v, 1)->'recordings' = jsonb_build_array(
      jsonb_build_object('attempt_id', _as.att(11), 'object_key', 'phone-' || _as.att(11) || '-egress.ogg'),
      jsonb_build_object('attempt_id', _as.att(12), 'object_key', 'phone-' || _as.att(12) || '-egress.ogg')),
    (_as.row_of(v, 1)->'recordings')::text);
  perform _as.ok('I each row is the gates'' answer',
    (select bool_and(e.r - 'candidate_id' = screening_v2.candidate_accent_recordings((e.r->>'candidate_id')::uuid))
       from jsonb_array_elements(v->'rows') e(r)));

  v := _as.inputs(2);
  perform _as.ok('I a limit of 2: the two newest, truncated', _as.ids(v) = '019,013' and (v->>'truncated')::boolean, v::text);
  v := _as.inputs(5);
  perform _as.ok('I a limit of exactly the count: not truncated', _as.ids(v) = '019,013,009,002,001' and not (v->>'truncated')::boolean);
  v := screening_v2.candidate_accent_audio_inputs('xlsr16-s2-p5-v1', 2, array[_as.key(array[191]), _as.key(array[131])]);
  perform _as.ok('I skipped keys hold no place in the window', _as.ids(v) = '009,002' and (v->>'truncated')::boolean, v::text);
  v := screening_v2.candidate_accent_audio_inputs('xlsr16-s2-p5-v1', 50, array[repeat('f', 64)]);
  perform _as.ok('I an unknown key to skip changes nothing', _as.ids(v) = '019,013,009,002,001', v::text);
  v := screening_v2.candidate_accent_audio_inputs('xlsr16-s2-p5-v1', 50, array[]::text[]);
  perform _as.ok('I an empty skip list changes nothing', _as.ids(v) = '019,013,009,002,001', v::text);
end;
$$;
select _as.raises('I a limit of 0', $q$select _as.inputs(0)$q$, '22023');
select _as.raises('I a limit of 51', $q$select _as.inputs(51)$q$, '22023');
select _as.raises('I a malformed model version', $q$select screening_v2.candidate_accent_audio_inputs('X Y', 5)$q$, '22023');
select _as.raises('I no model version', $q$select screening_v2.candidate_accent_audio_inputs(null, 5)$q$, '22023');
select _as.raises('I over 1000 keys to skip',
  $q$select screening_v2.candidate_accent_audio_inputs('xlsr16-s2-p5-v1', 5, array(select repeat('f', 64) from generate_series(1, 1001)))$q$,
  '22023');
reset role;

-- ═══ C + S the claim and the store ═════════════════════════════════════════
do $$
declare
  k1 text := _as.key(array[11, 12]);
  k2 text := _as.key(array[11, 12, 13]);
  k3 text := _as.key(array[11, 12, 13, 14]);
  r screening_v2.candidate_accent_scores;
begin
  set local role service_role;
  -- Only while the row holds an unexpired claim on that key may a result be stored.
  perform _as.ok('S refused without a claim', _as.store(1, k1, 'ok', 0.5, null) = 'refused');
  perform _as.ok('S a refusal without a claim writes nothing', _as.score_row(1) is null);

  perform _as.ok('C a due candidate is claimed', _as.claim(1, k1) = 'claimed');
  r := _as.score_row(1);
  perform _as.ok('C the claim is a claim-only row naming its key', r.status is null and r.attempts = 0
    and r.claim_key = k1 and r.claimed_until > now() and r.claimed_until <= now() + interval '600 seconds');
  perform _as.ok('C a claimed candidate is held', _as.claim(1, k1) = 'held');
  perform _as.ok('I a claimed candidate is not an input', _as.ids(_as.inputs()) = '019,013,009,002');
  perform _as.ok('C not_due for recordings that are not the current ones', _as.claim(1, repeat('e', 64)) = 'not_due');
  perform _as.ok('S refused for a key the claim does not name', _as.store(1, repeat('e', 64), 'ok', 0.5, null) = 'refused');

  perform _as.ok('S stored', _as.store(1, k1, 'ok', 0.512345678, null) = 'stored');
  r := _as.score_row(1);
  perform _as.ok('S the row: rounded, the claim cleared, one attempt', r.status = 'ok' and r.score = 0.512346
    and r.speech_seconds = 142.5 and r.calls = 2 and r.recordings_key = k1 and r.attempts = 1 and r.claimed_until is null
    and r.claim_key is null and r.scored_at is not null and r.last_error is null and r.pending_key is null,
    row_to_json(r)::text);
  perform _as.ok('S refused once the claim is used', _as.store(1, k1, 'ok', 0.7, null) = 'refused');
  perform _as.ok('S the used claim changed nothing', (_as.score_row(1)).score = 0.512346);
  perform _as.ok('C stored with the same key: not due', _as.claim(1, k1) = 'not_due');
  perform _as.ok('I stored with the same key: not an input', _as.ids(_as.inputs()) = '019,013,009,002');

  -- A new leg: a new key, due again; the old key is no longer claimable.
  reset role;
  perform _as.add_leg(1, 3);
  set local role service_role;
  perform _as.ok('I a new leg: due again with the new key',
    _as.ids(_as.inputs()) = '019,013,009,002,001' and _as.row_of(_as.inputs(), 1)->>'recordings_key' = k2);
  perform _as.ok('C the old recordings: not_due', _as.claim(1, k1) = 'not_due');
  perform _as.ok('C the new recordings: claimed', _as.claim(1, k2) = 'claimed');

  -- A failure on the new recordings keeps the ok result (failed-after-ok).
  perform _as.ok('S a failed result on the new key', _as.store(1, k2, 'failed', null, 'timeout') = 'stored');
  r := _as.score_row(1);
  perform _as.ok('S failed-after-ok keeps the ok result and counts a pending try', r.status = 'ok' and r.score = 0.512346
    and r.speech_seconds = 142.5 and r.calls = 2 and r.recordings_key = k1 and r.attempts = 1 and r.pending_key = k2
    and r.pending_attempts = 1 and r.pending_error = 'timeout' and r.pending_at is not null and r.claim_key is null
    and r.claimed_until is null, row_to_json(r)::text);
  perform _as.ok('C a pending failure is not due within 30 minutes', _as.claim(1, k2) = 'not_due');
  perform _as.ok('I a pending failure within 30 minutes: not an input', _as.ids(_as.inputs()) = '019,013,009,002');
  reset role;
  update screening_v2.candidate_accent_scores set pending_at = now() - interval '31 minutes' where candidate_id = _as.cid(1);
  set local role service_role;
  perform _as.ok('C a pending failure is due after 30 minutes', _as.claim(1, k2) = 'claimed');
  perform _as.ok('S a second pending failure', _as.store(1, k2, 'failed', null, 'download_failed') = 'stored');
  perform _as.ok('S two pending tries, the ok result still kept',
    (_as.score_row(1)).pending_attempts = 2 and (_as.score_row(1)).status = 'ok' and (_as.score_row(1)).attempts = 1);
  reset role;
  update screening_v2.candidate_accent_scores set pending_at = now() - interval '31 minutes' where candidate_id = _as.cid(1);
  set local role service_role;
  perform _as.ok('C a third pending try', _as.claim(1, k2) = 'claimed');
  perform _as.ok('S a third pending failure', _as.store(1, k2, 'failed', null, 'internal') = 'stored');
  reset role;
  update screening_v2.candidate_accent_scores set pending_at = now() - interval '31 minutes' where candidate_id = _as.cid(1);
  set local role service_role;
  perform _as.ok('C three pending tries, then not due', _as.claim(1, k2) = 'not_due');
  perform _as.ok('I three pending tries: not an input', _as.ids(_as.inputs()) = '019,013,009,002');
  perform _as.ok('S the ok result survived three failures',
    (_as.score_row(1)).status = 'ok' and (_as.score_row(1)).score = 0.512346 and (_as.score_row(1)).pending_attempts = 3);

  -- Newer recordings again: due; an ok on them replaces the row (and may carry a cap code).
  reset role;
  perform _as.add_leg(1, 4);
  set local role service_role;
  perform _as.ok('C newer recordings after three pending failures: claimed', _as.claim(1, k3) = 'claimed');
  perform _as.ok('S an ok on the newer recordings', _as.store(1, k3, 'ok', -0.25, 'too_long') = 'stored');
  r := _as.score_row(1);
  perform _as.ok('S a later ok replaces the row, pending tries cleared', r.status = 'ok' and r.score = -0.25
    and r.last_error = 'too_long' and r.recordings_key = k3 and r.attempts = 1 and r.pending_key is null
    and r.pending_attempts = 0 and r.pending_error is null and r.pending_at is null, row_to_json(r)::text);

  -- A plain failure (no ok before) is retried at most three times per set of recordings.
  perform _as.ok('C claim 9', _as.claim(9, _as.key(array[92, 93, 94, 95, 96, 97])) = 'claimed');
  perform _as.ok('S a failure without an ok', _as.store(9, _as.key(array[92, 93, 94, 95, 96, 97]), 'failed', null, 'timeout') = 'stored');
  perform _as.ok('S the failed row', (_as.score_row(9)).status = 'failed' and (_as.score_row(9)).attempts = 1
    and (_as.score_row(9)).pending_key is null);
  perform _as.ok('C a failed result is not due within 30 minutes', _as.claim(9, _as.key(array[92, 93, 94, 95, 96, 97])) = 'not_due');
  reset role;
  update screening_v2.candidate_accent_scores set scored_at = now() - interval '31 minutes' where candidate_id = _as.cid(9);
  set local role service_role;
  perform _as.ok('C a failed result is due after 30 minutes', _as.claim(9, _as.key(array[92, 93, 94, 95, 96, 97])) = 'claimed');
  perform _as.ok('S a second failure', _as.store(9, _as.key(array[92, 93, 94, 95, 96, 97]), 'failed', null, 'internal') = 'stored');
  reset role;
  update screening_v2.candidate_accent_scores set scored_at = now() - interval '31 minutes' where candidate_id = _as.cid(9);
  set local role service_role;
  perform _as.ok('C a second retry', _as.claim(9, _as.key(array[92, 93, 94, 95, 96, 97])) = 'claimed');
  perform _as.ok('S a third failure', _as.store(9, _as.key(array[92, 93, 94, 95, 96, 97]), 'failed', null, 'internal') = 'stored');
  reset role;
  update screening_v2.candidate_accent_scores set scored_at = now() - interval '31 minutes' where candidate_id = _as.cid(9);
  set local role service_role;
  perform _as.ok('C three tries per set of recordings, then not due', _as.claim(9, _as.key(array[92, 93, 94, 95, 96, 97])) = 'not_due');
  perform _as.ok('S three attempts on the key', (_as.score_row(9)).attempts = 3);

  -- An expired claim lapses: its key may no longer store; the candidate is claimable again.
  perform _as.ok('C claim 2', _as.claim(2, _as.key(array[22])) = 'claimed');
  reset role;
  update screening_v2.candidate_accent_scores set claimed_until = now() - interval '1 second' where candidate_id = _as.cid(2);
  set local role service_role;
  perform _as.ok('S refused on an expired claim', _as.store(2, _as.key(array[22]), 'too_short', null, null) = 'refused');
  perform _as.ok('S an expired claim wrote nothing', (_as.score_row(2)).status is null);
  perform _as.ok('C an expired claim is claimable again', _as.claim(2, _as.key(array[22])) = 'claimed');
  perform _as.ok('S too_short stored', _as.store(2, _as.key(array[22]), 'too_short', null, null) = 'stored');
  perform _as.ok('C too_short is final for its key', _as.claim(2, _as.key(array[22])) = 'not_due');

  -- Recordings that change during the claim: `changed`, only the claim cleared.
  perform _as.ok('C claim 13', _as.claim(13, _as.key(array[131])) = 'claimed');
  reset role;
  perform _as.add_leg(13, 6);
  set local role service_role;
  perform _as.ok('S a new leg during the claim: changed', _as.store(13, _as.key(array[131]), 'ok', 0.5, null) = 'changed');
  r := _as.score_row(13);
  perform _as.ok('S changed writes nothing but clears the claim', r.status is null and r.score is null
    and r.claim_key is null and r.claimed_until is null and r.attempts = 0, row_to_json(r)::text);
  perform _as.ok('C the current recordings: claimed', _as.claim(13, _as.key(array[131, 136])) = 'claimed');
  reset role;
  insert into screening_v2.phone_call_events (source, provider_event_id, engagement_id, attempt_id, event_type, applied)
  values ('internal', 'as-optout-136', _as.id('8500', 13), _as.att(136), 'candidate.opt_out', true);
  set local role service_role;
  perform _as.ok('S an opt-out during the claim: changed', _as.store(13, _as.key(array[131, 136]), 'ok', 0.5, null) = 'changed');
  perform _as.ok('S an opt-out during the claim writes no result', (_as.score_row(13)).status is null
    and (_as.score_row(13)).claim_key is null);
  perform _as.ok('C an opted-out candidate: not_due', _as.claim(13, _as.key(array[131, 136])) = 'not_due');

  -- A fence that appears during the claim: refused, the claim cleared; leaving TA pending: changed.
  perform _as.ok('C claim 19', _as.claim(19, _as.key(array[191])) = 'claimed');
  reset role;
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (_as.cid(19), 'restrict', 'in_progress', _as.owner());
  set local role service_role;
  perform _as.ok('S a restriction during the claim: refused', _as.store(19, _as.key(array[191]), 'ok', 0.5, null) = 'refused');
  perform _as.ok('S the refusal clears the claim and writes no result', (_as.score_row(19)).status is null
    and (_as.score_row(19)).claim_key is null and (_as.score_row(19)).claimed_until is null);
  reset role;
  update screening_v2.data_subject_requests set request_status = 'cancelled' where candidate_id = _as.cid(19);
  set local role service_role;
  perform _as.ok('C claimable once the restriction is cancelled', _as.claim(19, _as.key(array[191])) = 'claimed');
  reset role;
  update screening_v2.candidate_list_facts set ta_decision = 'accepted' where candidate_id = _as.cid(19);
  set local role service_role;
  perform _as.ok('S leaving TA pending during the claim: changed', _as.store(19, _as.key(array[191]), 'ok', 0.5, null) = 'changed');
  perform _as.ok('S leaving TA pending writes no result', (_as.score_row(19)).status is null);
  perform _as.ok('I nothing left', _as.ids(_as.inputs()) = '', _as.ids(_as.inputs()));

  -- Fenced and gone.
  perform _as.ok('C refused for a decision-blocked candidate', _as.claim(7, repeat('a', 64)) = 'refused');
  perform _as.ok('C refused for a pending restriction request', _as.claim(8, repeat('a', 64)) = 'refused');
  perform _as.ok('C refused for a pending deletion request', _as.claim(17, _as.key(array[171])) = 'refused');
  perform _as.ok('C refused for a fulfilled restriction request', _as.claim(18, _as.key(array[181])) = 'refused');
  perform _as.ok('C a quarantined session: not_due', _as.claim(15, _as.key(array[151])) = 'not_due');
  perform _as.ok('C a deleted session recording: not_due', _as.claim(16, _as.key(array[161])) = 'not_due');
  perform _as.ok('C an opt_out outcome on another leg: not_due', _as.claim(14, _as.key(array[141])) = 'not_due');
  perform _as.ok('C an opt-out event on another leg: not_due', _as.claim(3, _as.key(array[31])) = 'not_due');
  perform _as.ok('S refused for a decision-blocked candidate', _as.store(7, repeat('a', 64), 'ok', 0.5, null) = 'refused');
  perform _as.ok('S refused for a pending restriction request', _as.store(8, repeat('a', 64), 'ok', 0.5, null) = 'refused');
  perform _as.ok('S refused for a pending deletion request', _as.store(17, _as.key(array[171]), 'ok', 0.5, null) = 'refused');
  perform _as.ok('S refused for a fulfilled restriction request', _as.store(18, _as.key(array[181]), 'ok', 0.5, null) = 'refused');
  perform _as.ok('C gone for an unknown candidate', _as.claim(99, repeat('a', 64)) = 'gone');
  perform _as.ok('S gone for an unknown candidate', _as.store(99, repeat('a', 64), 'ok', 0.5, null) = 'gone');
  perform _as.ok('S a refusal writes nothing',
    not exists (select 1 from screening_v2.candidate_accent_scores
                 where candidate_id in (_as.cid(3), _as.cid(7), _as.cid(8), _as.cid(14), _as.cid(15), _as.cid(16),
                                        _as.cid(17), _as.cid(18), _as.cid(99))));
  reset role;
end;
$$;

-- ═══ R the assistant's read ════════════════════════════════════════════════
-- State here: 1 ok on its current recordings; 2 too_short; 9 failed; 13 claim-only (opted out); 19 claim-only
-- (left TA pending).
do $$
declare
  k4 text := _as.key(array[11, 12, 13, 14, 15]);
begin
  set local role service_role;
  perform _as.ok('R stored results of gated candidates, claim-only rows never', _as.read(array[1, 2, 9, 13, 19, 20, 99]) = '001,002,009',
    _as.read(array[1, 2, 9, 13, 19, 20, 99]));
  perform _as.ok('R another model version: none', _as.read(array[1, 2, 9], 'xlsr16-s2-p5-v2') = '');
  perform _as.ok('R an empty list: none', _as.read(array[]::integer[]) = '');
  perform _as.ok('R the row', (select r.status = 'ok' and r.score = -0.25 and r.speech_seconds = 142.5
    from screening_v2.candidate_accent_scores_read(array[_as.cid(1)], 'xlsr16-s2-p5-v1') r));
  -- Keep-ok: newer recordings that fail keep the ok result, and the read still returns it.
  reset role;
  perform _as.add_leg(1, 5);
  set local role service_role;
  perform _as.ok('R claim the newer recordings', _as.claim(1, k4) = 'claimed');
  perform _as.ok('R a failure on them', _as.store(1, k4, 'failed', null, 'timeout') = 'stored');
  perform _as.ok('R the ok result kept beside newer failing recordings is returned',
    _as.read(array[1]) = '001' and (_as.score_row(1)).pending_key = k4 and (_as.score_row(1)).recordings_key <> k4);
  -- An opt-out after the ok result hides it.
  reset role;
  alter table screening_v2.phone_engagements disable trigger user;
  update screening_v2.phone_engagements set state = 'opted_out' where id = _as.id('8500', 1);
  alter table screening_v2.phone_engagements enable trigger user;
  set local role service_role;
  perform _as.ok('R an opt-out after an ok: no row', _as.read(array[1]) = '');
  perform _as.ok('R the row itself is kept (the subject''s copy)', (_as.score_row(1)).status = 'ok');
  -- A withdrawn recording after a result hides it.
  reset role;
  update screening_v2.candidate_accent_scores set status = 'ok', score = 0.3, last_error = null where candidate_id = _as.cid(2);
  set local role service_role;
  perform _as.ok('R an ok result of candidate 2', _as.read(array[2]) = '002');
  reset role;
  alter table screening_v2.call_sessions disable trigger user;
  update screening_v2.call_sessions set recording_revoked_at = now() where candidate_id = _as.cid(2);
  alter table screening_v2.call_sessions enable trigger user;
  set local role service_role;
  perform _as.ok('R a revoked recording after an ok: no row', _as.read(array[2]) = '');
  -- A fence after a result hides it.
  reset role;
  update screening_v2.candidate_accent_scores set status = 'ok', score = 0.1, last_error = null where candidate_id = _as.cid(9);
  set local role service_role;
  perform _as.ok('R an ok result of candidate 9', _as.read(array[9]) = '009');
  reset role;
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (_as.cid(9), 'restrict', 'pending', _as.owner());
  set local role service_role;
  perform _as.ok('R a fence after an ok: no row', _as.read(array[9]) = '');
  reset role;
end;
$$;

set local role service_role;
select _as.raises('R over 500 ids',
  $q$select * from screening_v2.candidate_accent_scores_read(array(select _as.cid(x) from generate_series(1, 501) x), 'xlsr16-s2-p5-v1')$q$,
  '22023');
select _as.raises('R no ids', $q$select * from screening_v2.candidate_accent_scores_read(null, 'xlsr16-s2-p5-v1')$q$, '22023');
select _as.raises('R a malformed model version',
  $q$select * from screening_v2.candidate_accent_scores_read(array[_as.cid(1)], 'X Y')$q$, '22023');
select _as.raises('C a ttl under 60 s', $q$select screening_v2.candidate_accent_claim(_as.cid(1), 'xlsr16-s2-p5-v1', repeat('a', 64), 59)$q$, '22023');
select _as.raises('C a ttl over 900 s', $q$select screening_v2.candidate_accent_claim(_as.cid(1), 'xlsr16-s2-p5-v1', repeat('a', 64), 901)$q$, '22023');
select _as.raises('C a malformed key', $q$select screening_v2.candidate_accent_claim(_as.cid(1), 'xlsr16-s2-p5-v1', 'abc', 360)$q$, '22023');
select _as.raises('C no candidate', $q$select screening_v2.candidate_accent_claim(null, 'xlsr16-s2-p5-v1', repeat('a', 64), 360)$q$, '22023');
select _as.raises('S a status outside the four', $q$select _as.store(1, repeat('a', 64), 'great', null, null)$q$, '22023');
select _as.raises('S ok without a score', $q$select _as.store(1, repeat('a', 64), 'ok', null, null)$q$, '22023');
select _as.raises('S a score without ok', $q$select _as.store(1, repeat('a', 64), 'too_short', 0.5, null)$q$, '22023');
select _as.raises('S a code outside the list', $q$select _as.store(1, repeat('a', 64), 'failed', null, 'free text')$q$, '22023');
select _as.raises('S the agent''s own sign_failed', $q$select _as.store(1, repeat('a', 64), 'failed', null, 'sign_failed')$q$, '22023');
select _as.raises('S a malformed key', $q$select _as.store(1, 'abc', 'unusable', null, null)$q$, '22023');
select _as.raises('S seven calls',
  $q$select screening_v2.candidate_accent_store(_as.cid(1), 'xlsr16-s2-p5-v1', repeat('a', 64), 'unusable', null, 10, 7, null)$q$, '22023');
select _as.raises('S negative speech',
  $q$select screening_v2.candidate_accent_store(_as.cid(1), 'xlsr16-s2-p5-v1', repeat('a', 64), 'unusable', null, -1, 1, null)$q$, '22023');
select _as.raises('S a huge score',
  $q$select screening_v2.candidate_accent_store(_as.cid(1), 'xlsr16-s2-p5-v1', repeat('a', 64), 'ok', 1000, 10, 1, null)$q$, '22023');
reset role;

-- ═══ E erasure ═════════════════════════════════════════════════════════════
do $$
begin
  insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status, recordings_key, attempts, scored_at)
  values (_as.cid(12), 'xlsr16-s2-p5-v1', 'too_short', repeat('d', 64), 1, now());
  perform _as.ok('E a stored row for the erasure case', (_as.score_row(12)).status = 'too_short');
  delete from screening_v2.candidates where id = _as.cid(12);
  perform _as.ok('E deleting the candidate deletes their rows',
    not exists (select 1 from screening_v2.candidate_accent_scores where candidate_id = _as.cid(12)));
end;
$$;

do $$
begin
  raise notice 'candidate_accent_scores assertions passed: %', (select count(*) from _as.passed);
end;
$$;

rollback;
