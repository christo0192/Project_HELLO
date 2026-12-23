-- 0245 (M060): the accent listening result of a TA-pending candidate, proven on real Postgres.
--
-- Executed inside the SQL harness against the complete schema (every migration applied; never stubs).
-- ONE transaction, rolled back; any failed assertion raises and stops.
--
-- What it proves:
--   P1 posture: the table has RLS on and no policy, service_role only; the three functions are executable by
--      service_role only; each sets search_path and nothing else; the inputs a definer, the claim and the store not.
--   P2 the table's checks: a score only with ok, a claim-only row carries nothing, the key shape, the fixed codes.
--   I  the inputs (run as service_role): TA pending only (accepted left out), blocked and restricted candidates
--      left out; only consent-bound legs (session bound), ready, not quarantined, not deleted, not revoked, within
--      the size cap, no pre-consent outcome, no opt-out event; at most the six newest legs, oldest first; the key
--      is the sha256 of the sorted attempt ids; newest candidate first; truncated; 22023.
--   C  the claim (run as service_role): claimed, then held; not due once stored with the same key; due again on a
--      new key; a failed result is retried after 30 minutes and at most three times; refused and gone; 22023.
--   S  the store (run as service_role): the row, rounded; clears the claim; attempts per key; refused, gone;
--      the advisory lock is taken; 22023 on every malformed argument.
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
  select screening_v2.candidate_accent_claim(_as.cid(n), 'xlsr16-s2-p5-v1', p_key, 360)
$$;
create function _as.store(n integer, p_key text, p_status text, p_score numeric, p_code text) returns text
language sql volatile as $$
  select screening_v2.candidate_accent_store(_as.cid(n), 'xlsr16-s2-p5-v1', p_key, p_status, p_score, 142.54, 2, p_code)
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

-- Candidates 1..12:
--   1 pending, two good legs (11, 12)                      -> in, both legs
--   2 pending, a voicemail leg (21) and a good leg (22)    -> in, leg 22 only
--   3 pending, a leg with an opt-out event (31)            -> out
--   4 pending, a leg not ready (41)                        -> out
--   5 pending, a leg whose session's recording is revoked  -> out
--   6 accepted by TA, a good leg (61)                      -> out
--   7 pending, decision-blocked, a good leg (71)           -> out
--   8 pending, a restriction request, a good leg (81)      -> out
--   9 pending, seven good legs (91..97)                    -> in, the six newest (92..97)
--  10 pending, a good leg with no session bound (101)      -> out
--  11 pending, a leg over the size cap (111)               -> out
--  12 no facts row, no legs (the erasure case)
alter table screening_v2.candidates disable trigger user;
insert into screening_v2.candidates (id, name, email, phone_e164, phone_valid, role_id, created_at, decision_use_blocked_at)
select _as.cid(n), 'Accent candidate ' || n, 'as.' || n || '@example.test', '+9198' || lpad(n::text, 8, '0'), true,
       _as.role(), timestamptz '2026-12-01 12:00+05:30' + make_interval(days => n), case when n = 7 then now() end
  from generate_series(1, 12) n;
alter table screening_v2.candidates enable trigger user;
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values (_as.cid(8), 'restrict', 'pending', _as.owner());

alter table screening_v2.ashby_application_links disable trigger user;
insert into screening_v2.ashby_application_links
  (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle, candidate_id)
select _as.id('8400', n), 'as-app-' || n, 'as-job', _as.job(), repeat('h', 64), _as.cid(n)
  from generate_series(1, 11) n;
alter table screening_v2.ashby_application_links enable trigger user;

alter table screening_v2.phone_engagements disable trigger user;
insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, terminal_at)
select _as.id('8500', n), _as.id('8400', n), _as.cid(n), _as.role(), 'completed', timestamptz '2026-12-12 10:00+00'
  from generate_series(1, 11) n;
alter table screening_v2.phone_engagements enable trigger user;

-- The legs: (candidate, leg number).
create table _as.legs (n integer, k integer);
insert into _as.legs values (1, 1), (1, 2), (2, 1), (2, 2), (3, 1), (4, 1), (5, 1), (6, 1), (7, 1), (8, 1),
  (9, 1), (9, 2), (9, 3), (9, 4), (9, 5), (9, 6), (9, 7), (10, 1), (11, 1);

alter table screening_v2.call_sessions disable trigger user;
insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status, recording_revoked_at)
select _as.sid(n * 10 + k), _as.cid(n), _as.role(), 'live', 'livekit', 'as-phone-' || (n * 10 + k), 'completed',
       case when n = 5 then now() end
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
       case when n = 2 and k = 1 then 'voicemail' else 'completed' end,
       case when n = 10 then null else _as.sid(n * 10 + k) end,
       'phone-' || _as.att(n * 10 + k) || '-egress.ogg', 'phone-' || _as.att(n * 10 + k) || '-egress.ogg.json',
       case when k = 1 then 'authoritative' else 'supplementary' end, repeat('a', 64),
       case when n = 11 then 26214401 else 1024 end, 'audio/ogg', _as.sid(n * 10 + k), n <> 4
  from _as.legs;
alter table screening_v2.phone_call_attempts enable trigger user;
insert into screening_v2.phone_call_events (source, provider_event_id, engagement_id, attempt_id, event_type, applied)
values ('internal', 'as-optout-31', _as.id('8500', 3), _as.att(31), 'candidate.opt_out', true);

-- The read model's rows: all pending but 6 (accepted).
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id,
   candidate_group, candidate_group_viewer, ta_decision, facts_version, source_stamp, source_claimed_at)
select _as.cid(n), c.role_id, null, c.created_at, 'screened', 'screened', 'screened', n = 7, 0,
       50, 'hold', 'not_reviewed', false, c.created_at, _as.job(), 'borderline', 'borderline',
       case when n = 6 then 'accepted' else 'pending' end, 27, md5(n::text), now()
  from generate_series(1, 11) n
  join screening_v2.candidates c on c.id = _as.cid(n);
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
  foreach f in array array['candidate_accent_audio_inputs(text,integer)', 'candidate_accent_claim(uuid,text,text,integer)',
                           'candidate_accent_store(uuid,text,text,text,numeric,numeric,integer,text)'] loop
    perform _as.ok('P1 service_role may execute ' || f, has_function_privilege('service_role', 'screening_v2.' || f, 'execute'));
    foreach r in array array['anon', 'authenticated'] loop
      perform _as.ok('P1 ' || r || ' may not execute ' || f, not has_function_privilege(r, 'screening_v2.' || f, 'execute'));
    end loop;
    perform _as.ok('P1 ' || f || ' sets search_path and nothing else',
      (select proconfig from pg_proc where oid = ('screening_v2.' || f)::regprocedure)
        = array['search_path=pg_catalog, screening_v2']);
  end loop;
  perform _as.ok('P1 the inputs are a definer',
    (select prosecdef from pg_proc where oid = 'screening_v2.candidate_accent_audio_inputs(text,integer)'::regprocedure));
  perform _as.ok('P1 the claim and the store are not definers',
    not (select prosecdef from pg_proc where oid = 'screening_v2.candidate_accent_claim(uuid,text,text,integer)'::regprocedure)
    and not (select prosecdef from pg_proc
              where oid = 'screening_v2.candidate_accent_store(uuid,text,text,text,numeric,numeric,integer,text)'::regprocedure));
  perform _as.ok('P1 the partial index on the facts exists',
    exists (select 1 from pg_indexes where schemaname = 'screening_v2'
             and indexname = 'idx_candidate_list_facts_ta_pending_created'));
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
select _as.raises('P2 a status outside the four',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version, status, recordings_key, scored_at)
     values (_as.cid(12), 'xlsr16-s2-p5-v1', 'great', repeat('a', 64), now())$q$, '23514');
select _as.raises('P2 the candidate must exist',
  $q$insert into screening_v2.candidate_accent_scores (candidate_id, model_version) values (_as.cid(99), 'xlsr16-s2-p5-v1')$q$, '23503');

-- ═══ I the inputs ══════════════════════════════════════════════════════════
set local role service_role;
do $$
declare
  v jsonb;
begin
  v := _as.inputs();
  perform _as.ok('I exactly the due TA-pending candidates, newest first', _as.ids(v) = '009,002,001', _as.ids(v));
  perform _as.ok('I not truncated', (v->>'truncated')::boolean is false);
  perform _as.ok('I candidate 1: both legs, oldest first, the object keys read',
    _as.row_of(v, 1)->'recordings' = jsonb_build_array(
      jsonb_build_object('attempt_id', _as.att(11), 'object_key', 'phone-' || _as.att(11) || '-egress.ogg'),
      jsonb_build_object('attempt_id', _as.att(12), 'object_key', 'phone-' || _as.att(12) || '-egress.ogg')),
    (_as.row_of(v, 1)->'recordings')::text);
  perform _as.ok('I the key is the sha256 of the sorted attempt ids', _as.row_of(v, 1)->>'recordings_key' = _as.key(array[11, 12]));
  perform _as.ok('I a voicemail leg is left out', _as.row_of(v, 2)->'recordings' = jsonb_build_array(
      jsonb_build_object('attempt_id', _as.att(22), 'object_key', 'phone-' || _as.att(22) || '-egress.ogg')));
  perform _as.ok('I at most the six newest legs',
    (select array_agg(right(e->>'attempt_id', 2) order by o) from jsonb_array_elements(_as.row_of(v, 9)->'recordings') with ordinality x(e, o))
      = array['92', '93', '94', '95', '96', '97']);
  perform _as.ok('I the key of the six', _as.row_of(v, 9)->>'recordings_key' = _as.key(array[92, 93, 94, 95, 96, 97]));

  v := _as.inputs(2);
  perform _as.ok('I a limit of 2: the two newest, truncated', _as.ids(v) = '009,002' and (v->>'truncated')::boolean, v::text);
  v := _as.inputs(3);
  perform _as.ok('I a limit of exactly the count: not truncated', _as.ids(v) = '009,002,001' and not (v->>'truncated')::boolean);
end;
$$;
select _as.raises('I a limit of 0', $q$select _as.inputs(0)$q$, '22023');
select _as.raises('I a limit of 51', $q$select _as.inputs(51)$q$, '22023');
select _as.raises('I a malformed model version', $q$select screening_v2.candidate_accent_audio_inputs('X Y', 5)$q$, '22023');
select _as.raises('I no model version', $q$select screening_v2.candidate_accent_audio_inputs(null, 5)$q$, '22023');

-- ═══ C + S the claim and the store ═════════════════════════════════════════
do $$
declare
  k1 text := _as.key(array[11, 12]);
  k2 text;
  r screening_v2.candidate_accent_scores;
begin
  perform _as.ok('C a due candidate is claimed', _as.claim(1, k1) = 'claimed');
  r := _as.score_row(1);
  perform _as.ok('C the claim is a claim-only row', r.status is null and r.attempts = 0 and r.claimed_until > now()
    and r.claimed_until <= now() + interval '360 seconds');
  perform _as.ok('C a claimed candidate is held', _as.claim(1, k1) = 'held');
  perform _as.ok('I a claimed candidate is not an input', _as.ids(_as.inputs()) = '009,002');

  perform _as.ok('S stored', _as.store(1, k1, 'ok', 0.512345678, null) = 'stored');
  perform _as.ok('S the advisory lock of the store is held',
    exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()));
  r := _as.score_row(1);
  perform _as.ok('S the row: rounded, the claim cleared, one attempt', r.status = 'ok' and r.score = 0.512346
    and r.speech_seconds = 142.5 and r.calls = 2 and r.recordings_key = k1 and r.attempts = 1 and r.claimed_until is null
    and r.scored_at is not null and r.last_error is null, row_to_json(r)::text);
  perform _as.ok('C stored with the same key: not due', _as.claim(1, k1) = 'not_due');
  perform _as.ok('I stored with the same key: not an input', _as.ids(_as.inputs()) = '009,002');

  -- A new leg: a new key, due again.
  reset role;
  alter table screening_v2.call_sessions disable trigger user;
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  values (_as.sid(13), _as.cid(1), _as.role(), 'live', 'livekit', 'as-phone-13', 'completed');
  alter table screening_v2.call_sessions enable trigger user;
  alter table screening_v2.phone_call_attempts disable trigger user;
  insert into screening_v2.phone_call_attempts
    (id, engagement_id, attempt_seq, epoch, kind, state, prior_engagement_state, ist_date, room_name, egress_id, egress_status,
     admitted_at, ended_at, outcome_class, session_id, recording_object_key, recording_manifest_key, recording_role,
     recording_sha256, recording_size_bytes, recording_content_type, recording_session_id, recording_ready)
  values (_as.att(13), _as.id('8500', 1), 3, 1, 'no_answer_retry', 'ended', 'eligible', date '2026-12-20', 'as-room-13', 'EG_as13',
          'complete', timestamptz '2026-12-11 10:00+00', timestamptz '2026-12-11 10:20+00', 'completed', _as.sid(13),
          'phone-' || _as.att(13) || '-egress.ogg', 'phone-' || _as.att(13) || '-egress.ogg.json', 'supplementary',
          repeat('b', 64), 2048, 'audio/ogg', _as.sid(13), true);
  alter table screening_v2.phone_call_attempts enable trigger user;
  set local role service_role;
  k2 := _as.key(array[11, 12, 13]);
  perform _as.ok('I a new leg: due again with the new key',
    _as.ids(_as.inputs()) = '009,002,001' and _as.row_of(_as.inputs(), 1)->>'recordings_key' = k2);
  perform _as.ok('C an old key no longer matches the stored one: claimable', _as.claim(1, k2) = 'claimed');

  perform _as.ok('S a failed result on the new key', _as.store(1, k2, 'failed', null, 'timeout') = 'stored');
  r := _as.score_row(1);
  perform _as.ok('S a new key restarts the attempts, the score goes', r.status = 'failed' and r.score is null
    and r.attempts = 1 and r.last_error = 'timeout' and r.recordings_key = k2, row_to_json(r)::text);
  perform _as.ok('C a failed result is not due within 30 minutes', _as.claim(1, k2) = 'not_due');

  reset role;
  update screening_v2.candidate_accent_scores set scored_at = now() - interval '31 minutes' where candidate_id = _as.cid(1);
  set local role service_role;
  perform _as.ok('C a failed result is due after 30 minutes', _as.claim(1, k2) = 'claimed');
  perform _as.ok('S a second failure on the same key', _as.store(1, k2, 'failed', null, 'download_failed') = 'stored');
  perform _as.ok('S the attempts count per key', (_as.score_row(1)).attempts = 2);
  reset role;
  update screening_v2.candidate_accent_scores set scored_at = now() - interval '31 minutes' where candidate_id = _as.cid(1);
  set local role service_role;
  perform _as.ok('C a second retry', _as.claim(1, k2) = 'claimed');
  perform _as.ok('S a third failure', _as.store(1, k2, 'failed', null, 'internal') = 'stored');
  reset role;
  update screening_v2.candidate_accent_scores set scored_at = now() - interval '31 minutes' where candidate_id = _as.cid(1);
  set local role service_role;
  perform _as.ok('C three tries per set of recordings, then not due', _as.claim(1, k2) = 'not_due');
  perform _as.ok('S three attempts on the key', (_as.score_row(1)).attempts = 3);
  perform _as.ok('I three failed tries: not an input', _as.ids(_as.inputs()) = '009,002');

  -- The final statuses are final for their key.
  perform _as.ok('C claim 2', _as.claim(2, _as.key(array[22])) = 'claimed');
  perform _as.ok('S too_short stored', _as.store(2, _as.key(array[22]), 'too_short', null, null) = 'stored');
  perform _as.ok('C too_short is final for its key', _as.claim(2, _as.key(array[22])) = 'not_due');
  perform _as.ok('S unusable stored with its code (no claim needed)', _as.store(9, _as.key(array[92, 93, 94, 95, 96, 97]), 'unusable', null, 'mono_or_empty') = 'stored');
  perform _as.ok('C unusable is final for its key', _as.claim(9, _as.key(array[92, 93, 94, 95, 96, 97])) = 'not_due');
  perform _as.ok('S ok may carry a cap code', _as.store(11, repeat('c', 64), 'ok', -0.25, 'too_long') = 'stored');
  perform _as.ok('S the capped ok row', (_as.score_row(11)).score = -0.25 and (_as.score_row(11)).last_error = 'too_long',
    row_to_json(_as.score_row(11))::text);
  perform _as.ok('I nothing left', _as.ids(_as.inputs()) = '');

  -- Fenced and gone.
  perform _as.ok('C refused for a decision-blocked candidate', _as.claim(7, repeat('a', 64)) = 'refused');
  perform _as.ok('C refused for a candidate with a restriction request', _as.claim(8, repeat('a', 64)) = 'refused');
  perform _as.ok('S refused for a decision-blocked candidate', _as.store(7, repeat('a', 64), 'ok', 0.5, null) = 'refused');
  perform _as.ok('S refused for a candidate with a restriction request', _as.store(8, repeat('a', 64), 'ok', 0.5, null) = 'refused');
  perform _as.ok('C gone for an unknown candidate', _as.claim(99, repeat('a', 64)) = 'gone');
  perform _as.ok('S gone for an unknown candidate', _as.store(99, repeat('a', 64), 'ok', 0.5, null) = 'gone');
  perform _as.ok('S a refusal writes nothing',
    not exists (select 1 from screening_v2.candidate_accent_scores where candidate_id in (_as.cid(7), _as.cid(8), _as.cid(99))));
end;
$$;

select _as.raises('C a ttl under 60 s', $q$select screening_v2.candidate_accent_claim(_as.cid(1), 'xlsr16-s2-p5-v1', repeat('a', 64), 59)$q$, '22023');
select _as.raises('C a ttl over 900 s', $q$select screening_v2.candidate_accent_claim(_as.cid(1), 'xlsr16-s2-p5-v1', repeat('a', 64), 901)$q$, '22023');
select _as.raises('C a malformed key', $q$select screening_v2.candidate_accent_claim(_as.cid(1), 'xlsr16-s2-p5-v1', 'abc', 360)$q$, '22023');
select _as.raises('C no candidate', $q$select screening_v2.candidate_accent_claim(null, 'xlsr16-s2-p5-v1', repeat('a', 64), 360)$q$, '22023');
select _as.raises('S a status outside the four', $q$select _as.store(1, repeat('a', 64), 'great', null, null)$q$, '22023');
select _as.raises('S ok without a score', $q$select _as.store(1, repeat('a', 64), 'ok', null, null)$q$, '22023');
select _as.raises('S a score without ok', $q$select _as.store(1, repeat('a', 64), 'too_short', 0.5, null)$q$, '22023');
select _as.raises('S a code outside the list', $q$select _as.store(1, repeat('a', 64), 'failed', null, 'free text')$q$, '22023');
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
  set local role service_role;
  perform _as.ok('E a stored row for the erasure case', _as.store(12, repeat('d', 64), 'too_short', null, null) = 'stored');
  reset role;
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
