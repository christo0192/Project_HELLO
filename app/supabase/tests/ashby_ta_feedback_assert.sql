-- 0205: the TA feedback store, proven on real Postgres.
--
-- Executed by scripts/test-ashby-ta-feedback.sh inside scripts/supabase-test.sh's local Supabase stack,
-- against the complete schema (every migration applied; never stubs). ONE transaction, rolled back; any
-- failed assertion raises and stops psql. The database may hold other suites' rows: this test empties
-- the four 0205 tables inside its own transaction (nothing else writes them) and dates its links in the
-- future, so the claim's newest-first seed and every count see only its own rows.
--
-- What it proves:
--   T1 posture: RLS on the four tables, no table privilege for anon or authenticated, every function
--      executable by service_role only (the purge and the trigger function included).
--   T2 coverage: a succeeded scorecard_write covers a link; a verdict tag alone, a failed scorecard, a
--      restriction request, the erasure list and a public booking import do not.
--   T3 the canary cap is a TOTAL: two claims with cap 2 seed 2 rows in all; raising the cap seeds more.
--   T4 the lease: a wrong or spent token is refused (lease_lost) and writes nothing; an ok record writes
--      cards and notes, releases the lease, resets attempts and copies the seen progress values.
--   T5 a read that was not complete never marks anything gone; a complete one marks the missing rows
--      gone and a re-read brings them back.
--   T6 change detection, and an erroring row waits for its backoff even when its progress row changed.
--   T7 a deferred row gives its claim back.
--   T8 one Ashby person, two HIKU candidates: each keeps its own notes; one's read never moves or marks
--      the other's.
--   T9 private notes: stored with text (D1); the skip switch stores none and clears what is stored.
--   T10 refusals: an invalid card, note, next check or error code writes nothing; the checks refuse an
--      oversized answer list and an oversized note.
--   T11 a link that stops being covered mid-read gets nothing written.
--   T12 erasure: the erasure list's trigger deletes the link's cards and sync row and the candidate's
--      cards and notes; a candidate delete cascades.
--   T13 health counts, the Christy-form guard included.
--   T14 the run row: bad codes dropped, rows older than 30 days pruned.
--   T15 the purge empties the three tables and leaves the run rows.
--
-- Rows are made up ("TA feedback candidate N"); no real name, text or id.

begin;

create schema _tafb;
create table _tafb.passed (label text primary key);
create table _tafb.claims (k text primary key, v jsonb);

create function _tafb.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'TA FEEDBACK FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _tafb.passed (label) values (p_label) on conflict do nothing;
end;
$$;

create function _tafb.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _tafb.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'TA FEEDBACK FAIL: % (accepted)', p_label;
end;
$$;

create function _tafb.id(p_kind integer, n integer) returns uuid language sql immutable as $$
  select ('0f202000-0000-4000-8' || p_kind::text || '00-' || lpad(n::text, 12, '0'))::uuid
$$;
create function _tafb.cid(n integer) returns uuid language sql immutable as $$ select _tafb.id(1, n) $$;
create function _tafb.lid(n integer) returns uuid language sql immutable as $$ select _tafb.id(2, n) $$;
create function _tafb.t(k integer) returns timestamptz language sql immutable as $$
  select timestamptz '2030-01-01 00:00:00+00' + make_interval(mins => k)
$$;

-- Claim, keep the answer under p_key, answer it.
create function _tafb.claim(p_key text, p_limit integer, p_max integer, p_now timestamptz) returns jsonb
language plpgsql as $$
declare
  v jsonb;
begin
  v := screening_v2.claim_ashby_ta_feedback_due(p_limit, 60, p_max, p_now);
  insert into _tafb.claims (k, v) values (p_key, v) on conflict (k) do update set v = excluded.v;
  return v;
end;
$$;

-- The lease token a kept claim gave link n (null when it did not claim it).
create function _tafb.token(p_key text, n integer) returns uuid language sql as $$
  select (x->>'lease_token')::uuid
    from _tafb.claims c, jsonb_array_elements(c.v->'claimed') x
   where c.k = p_key and x->>'link_id' = _tafb.lid(n)::text
$$;

create function _tafb.claimed(p_key text) returns text language sql as $$
  select coalesce(string_agg(right(x->>'link_id', 2), ',' order by x->>'link_id'), '')
    from _tafb.claims c, jsonb_array_elements(c.v->'claimed') x where c.k = p_key
$$;

create function _tafb.rec(n integer, p_token uuid, p_now timestamptz, p_result jsonb) returns jsonb
language sql as $$
  select screening_v2.record_ashby_ta_feedback(_tafb.lid(n), p_token, p_now, p_result)
$$;

create function _tafb.card(p_id text, p_kind text default 'ta', p_form text default 'other') returns jsonb
language sql immutable as $$
  select jsonb_build_object('ashby_feedback_id', p_id, 'author_kind', p_kind, 'form_kind', p_form,
    'author_user_id', 'tafb-user-1', 'author_name', 'Made Up Reviewer', 'form_definition_id', 'tafb-form-1',
    'form_title', 'Made up form', 'interview_id', null, 'submitted_at', '2029-12-01T10:00:00Z',
    'overall_value', '2', 'overall_label', 'No', 'truncated', false,
    'answers', jsonb_build_array(jsonb_build_object('title', 'Made up question', 'type', 'RichText', 'text', 'Made up answer')))
$$;

create function _tafb.note(p_id text, p_private boolean default false, p_text text default 'Made up note') returns jsonb
language sql immutable as $$
  select jsonb_build_object('ashby_note_id', p_id, 'author_kind', 'ta', 'author_user_id', 'tafb-user-1',
    'author_name', 'Made Up Reviewer', 'noted_at', '2029-12-02T10:00:00Z', 'is_private', p_private,
    'content_text', p_text, 'truncated', false)
$$;

create function _tafb.ok_result(p_next timestamptz, p_feedback jsonb, p_notes jsonb, p_extra jsonb default '{}'::jsonb)
returns jsonb language sql immutable as $$
  select jsonb_build_object('outcome', 'ok', 'next_check_at', p_next,
    'seen', jsonb_build_object('status', 'Active', 'stage_id', 'tafb-stage-1', 'ashby_updated_at', '2029-11-01T00:00:00Z'),
    'feedback', p_feedback, 'notes', p_notes) || p_extra
$$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end;
$$;

-- Nothing but the worker writes these tables; emptied inside this rolled-back transaction.
delete from screening_v2.ashby_ta_feedback;
delete from screening_v2.ashby_ta_notes;
delete from screening_v2.ashby_ta_feedback_sync;
delete from screening_v2.ashby_ta_feedback_runs;

insert into auth.users (id, email) values ('0f202000-0000-4000-8000-0000000000a1', 'ta-feedback-owner@example.test');
insert into screening_v2.roles (id, title) values ('0f202000-0000-4000-8000-0000000000b1', 'TA feedback role');
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
values ('0f202000-0000-4000-8000-0000000000e1', 'tafb-job-1', '0f202000-0000-4000-8000-0000000000b1',
        '0f202000-0000-4000-8000-0000000000a1', 'tafb-stage-1', 'tafb-stage-1', 'enabled', 'manual', 'phone_primary', null);

insert into screening_v2.candidates (id, name, email, status, role_id, owner_id)
select _tafb.cid(n), 'TA feedback candidate ' || n, 'ta.feedback.' || n || '@example.test', 'screened',
       '0f202000-0000-4000-8000-0000000000b1', '0f202000-0000-4000-8000-0000000000a1'
  from generate_series(1, 10) n;
-- Links dated far in the future: the newest-first seed reaches them before any other suite's.
insert into screening_v2.ashby_application_links
  (id, external_application_id, external_candidate_id, candidate_id, job_mapping_id, external_stage_id, intake_type, created_at, updated_at)
select _tafb.lid(n), 'tafb-app-' || n,
       case when n in (8, 9) then 'tafb-person-shared' else 'tafb-person-' || n end,
       _tafb.cid(n), '0f202000-0000-4000-8000-0000000000e1', 'tafb-stage-1',
       case when n = 7 then 'r1_public_booking' else 'phone_parsing' end,
       timestamptz '2099-01-01' + make_interval(mins => n), timestamptz '2099-01-01' + make_interval(mins => n)
  from generate_series(1, 10) n;
-- Link 4: a verdict tag only. Link 5: a failed scorecard write. Every other: a succeeded scorecard write.
insert into screening_v2.ashby_operations (application_link_id, operation_type, operation_key, state)
select _tafb.lid(n), case when n = 4 then 'recommendation_tag' else 'scorecard_write' end,
       'tafb-op-' || n, case when n = 5 then 'failed' else 'succeeded' end
  from generate_series(1, 10) n;
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values (_tafb.cid(6), 'restrict', 'pending', '0f202000-0000-4000-8000-0000000000a1');

-- ═══ T1 posture ════════════════════════════════════════════════════════════
select _tafb.ok('T1 rls on ' || t, (select c.relrowsecurity from pg_class c where c.oid = ('screening_v2.' || t)::regclass))
  from unnest(array['ashby_ta_feedback_sync', 'ashby_ta_feedback', 'ashby_ta_notes', 'ashby_ta_feedback_runs']) t;
select _tafb.ok('T1 no ' || r || ' privilege on ' || t,
                not has_table_privilege(r, 'screening_v2.' || t, 'select, insert, update, delete'))
  from unnest(array['ashby_ta_feedback_sync', 'ashby_ta_feedback', 'ashby_ta_notes', 'ashby_ta_feedback_runs']) t,
       unnest(array['anon', 'authenticated']) r;
select _tafb.ok('T1 ' || r || ' cannot run ' || f, not has_function_privilege(r, f, 'execute'))
  from unnest(array[
    'screening_v2.ashby_ta_feedback_covered_links()',
    'screening_v2.claim_ashby_ta_feedback_due(integer, integer, integer, timestamptz)',
    'screening_v2.record_ashby_ta_feedback(uuid, uuid, timestamptz, jsonb)',
    'screening_v2.record_ashby_ta_feedback_run(timestamptz, timestamptz, integer, integer, integer, integer, jsonb)',
    'screening_v2.ashby_ta_feedback_health(timestamptz)',
    'screening_v2.ashby_ta_notes_clear_private_text()',
    'screening_v2.ashby_ta_feedback_purge()',
    'screening_v2.ashby_ta_feedback_on_erased_link()']) f,
       unnest(array['anon', 'authenticated']) r;
select _tafb.ok('T1 service_role runs ' || f, has_function_privilege('service_role', f, 'execute'))
  from unnest(array[
    'screening_v2.claim_ashby_ta_feedback_due(integer, integer, integer, timestamptz)',
    'screening_v2.record_ashby_ta_feedback(uuid, uuid, timestamptz, jsonb)',
    'screening_v2.ashby_ta_feedback_health(timestamptz)',
    'screening_v2.ashby_ta_feedback_purge()']) f;

-- ═══ T2 coverage ═══════════════════════════════════════════════════════════
select _tafb.ok('T2 covered = the succeeded scorecard links, minus the fences',
  (select string_agg(right(c.link_id::text, 2), ',' order by c.link_id)
     from screening_v2.ashby_ta_feedback_covered_links() c
    where c.link_id in (select _tafb.lid(n) from generate_series(1, 10) n)) = '01,02,03,08,09,10',
  (select string_agg(right(c.link_id::text, 2), ',' order by c.link_id)
     from screening_v2.ashby_ta_feedback_covered_links() c
    where c.link_id in (select _tafb.lid(n) from generate_series(1, 10) n)));

-- ═══ T3 the canary cap is a total ══════════════════════════════════════════
select _tafb.claim('c1', 50, 2, _tafb.t(1));
select _tafb.ok('T3 first claim seeds 2', ((select v from _tafb.claims where k = 'c1')->>'seeded')::int = 2);
select _tafb.ok('T3 first claim takes the 2 newest', _tafb.claimed('c1') = '09,10', _tafb.claimed('c1'));
select _tafb.claim('c2', 50, 2, _tafb.t(1) + interval '10 seconds');
select _tafb.ok('T3 second claim with the same cap seeds none', ((select v from _tafb.claims where k = 'c2')->>'seeded')::int = 0);
select _tafb.ok('T3 two rows in all', (select count(*) from screening_v2.ashby_ta_feedback_sync) = 2);
select _tafb.ok('T3 leased rows are not claimed again', _tafb.claimed('c2') = '');
select _tafb.claim('c3', 50, 4, _tafb.t(1) + interval '20 seconds');
select _tafb.ok('T3 a raised cap seeds the next 2', ((select v from _tafb.claims where k = 'c3')->>'seeded')::int = 2
  and (select count(*) from screening_v2.ashby_ta_feedback_sync) = 4);
select _tafb.ok('T3 never an uncovered link',
  not exists (select 1 from screening_v2.ashby_ta_feedback_sync where application_link_id in (_tafb.lid(4), _tafb.lid(5), _tafb.lid(6), _tafb.lid(7))));
select _tafb.ok('T3 claimed rows carry their application and candidate',
  exists (select 1 from _tafb.claims c, jsonb_array_elements(c.v->'claimed') x
           where c.k = 'c1' and x->>'application_id' = 'tafb-app-10' and x->>'external_candidate_id' = 'tafb-person-10'
             and x->>'candidate_id' = _tafb.cid(10)::text));

-- Links 3 and 8 (claimed by c3) wait; link 9 (claimed by c1) is read now, so later claims see only
-- what they test (a lease is 60 s, and the claims below are minutes apart).
select _tafb.ok('T3 release 3 and 8',
  _tafb.rec(3, _tafb.token('c3', 3), _tafb.t(3), jsonb_build_object('outcome', 'deferred', 'next_check_at', _tafb.t(5000)))->>'status' = 'ok'
  and _tafb.rec(8, _tafb.token('c3', 8), _tafb.t(3), jsonb_build_object('outcome', 'deferred', 'next_check_at', _tafb.t(5000)))->>'status' = 'ok');
select _tafb.ok('T3 link 9 read',
  _tafb.rec(9, _tafb.token('c1', 9), _tafb.t(3), _tafb.ok_result(_tafb.t(5000), '[]', '[]'))->>'status' = 'ok');

-- ═══ T4 the lease ══════════════════════════════════════════════════════════
select _tafb.ok('T4 a wrong token is lease_lost',
  _tafb.rec(10, '0f202000-0000-4000-8000-0000000000ff', _tafb.t(4), _tafb.ok_result(_tafb.t(600), '[]', '[]'))->>'status' = 'lease_lost');
select _tafb.ok('T4 lease_lost wrote nothing', (select last_read_at is null from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(10)));
select _tafb.ok('T4 ok record',
  _tafb.rec(10, _tafb.token('c1', 10), _tafb.t(4), _tafb.ok_result(_tafb.t(600),
    jsonb_build_array(_tafb.card('tafb-fb-a'), _tafb.card('tafb-fb-b', 'bot_christy', 'christy')),
    jsonb_build_array(_tafb.note('tafb-note-1', true, 'Made up private note'), _tafb.note('tafb-note-2'))))
  = '{"status": "ok", "changed": 4}'::jsonb);
select _tafb.ok('T4 cards stored on the link and the candidate',
  (select count(*) from screening_v2.ashby_ta_feedback where application_link_id = _tafb.lid(10) and candidate_id = _tafb.cid(10) and gone_at is null) = 2);
select _tafb.ok('T4 bot card keeps its answers',
  (select jsonb_array_length(answers) from screening_v2.ashby_ta_feedback where ashby_feedback_id = 'tafb-fb-b') = 1);
select _tafb.ok('T4 notes stored, private text kept (D1)',
  (select count(*) from screening_v2.ashby_ta_notes where candidate_id = _tafb.cid(10) and external_candidate_id = 'tafb-person-10') = 2
  and (select content_text from screening_v2.ashby_ta_notes where ashby_note_id = 'tafb-note-1') = 'Made up private note');
select _tafb.ok('T4 the sync row: lease released, read time, attempts reset, seen copied',
  (select lease_token is null and leased_until is null and last_read_at = _tafb.t(4) and attempts = 0
          and next_check_at = _tafb.t(600) and seen_status = 'Active' and seen_stage_id = 'tafb-stage-1'
          and seen_ashby_updated_at = timestamptz '2029-11-01T00:00:00Z' and feedback_complete and notes_complete
          and check_error_code is null
     from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(10)));
select _tafb.ok('T4 a spent token is lease_lost',
  _tafb.rec(10, _tafb.token('c1', 10), _tafb.t(5), _tafb.ok_result(_tafb.t(600), '[]', '[]'))->>'status' = 'lease_lost');

-- ═══ T5 gone only after a complete read ════════════════════════════════════
update screening_v2.ashby_ta_feedback_sync set next_check_at = _tafb.t(9) where application_link_id = _tafb.lid(10);
select _tafb.claim('c5a', 1, 4, _tafb.t(10));
select _tafb.ok('T5 claimed again when due', _tafb.claimed('c5a') = '10', _tafb.claimed('c5a'));
select _tafb.ok('T5 feedback read without b, notes not read',
  _tafb.rec(10, _tafb.token('c5a', 10), _tafb.t(10), _tafb.ok_result(_tafb.t(11), jsonb_build_array(_tafb.card('tafb-fb-a')), null))->>'status' = 'ok');
select _tafb.ok('T5 b is gone, a is not',
  (select gone_at = _tafb.t(10) from screening_v2.ashby_ta_feedback where ashby_feedback_id = 'tafb-fb-b')
  and (select gone_at is null from screening_v2.ashby_ta_feedback where ashby_feedback_id = 'tafb-fb-a'));
select _tafb.ok('T5 notes untouched by a read that did not include them',
  (select count(*) from screening_v2.ashby_ta_notes where candidate_id = _tafb.cid(10) and gone_at is null) = 2
  and (select not notes_complete and feedback_complete from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(10)));
select _tafb.claim('c5b', 1, 4, _tafb.t(12));
select _tafb.ok('T5 feedback not read, notes read without note 2',
  _tafb.rec(10, _tafb.token('c5b', 10), _tafb.t(12), _tafb.ok_result(_tafb.t(13), null, jsonb_build_array(_tafb.note('tafb-note-1', true, 'Made up private note'))))->>'status' = 'ok');
select _tafb.ok('T5 note 2 gone, b still gone, a still there',
  (select gone_at is not null from screening_v2.ashby_ta_notes where ashby_note_id = 'tafb-note-2')
  and (select gone_at is not null from screening_v2.ashby_ta_feedback where ashby_feedback_id = 'tafb-fb-b')
  and (select gone_at is null from screening_v2.ashby_ta_feedback where ashby_feedback_id = 'tafb-fb-a'));
select _tafb.claim('c5c', 1, 4, _tafb.t(14));
select _tafb.ok('T5 b comes back',
  (_tafb.rec(10, _tafb.token('c5c', 10), _tafb.t(14), _tafb.ok_result(_tafb.t(600),
     jsonb_build_array(_tafb.card('tafb-fb-a'), _tafb.card('tafb-fb-b', 'bot_christy', 'christy')), null))->>'changed')::int = 1);
select _tafb.ok('T5 b is back, first seen kept',
  (select gone_at is null and last_seen_at = _tafb.t(14) and first_seen_at = _tafb.t(4)
         from screening_v2.ashby_ta_feedback where ashby_feedback_id = 'tafb-fb-b'));

-- ═══ T6 change detection and the erroring row ══════════════════════════════
insert into screening_v2.ashby_application_progress (application_link_id, status, current_stage_id, ashby_updated_at, next_check_at)
values (_tafb.lid(9), 'Active', 'tafb-stage-1', '2029-11-01T00:00:00Z', _tafb.t(100000));
select _tafb.claim('c6a', 50, 4, _tafb.t(21));
select _tafb.ok('T6 nothing changed, nothing due: nothing claimed', _tafb.claimed('c6a') = '', _tafb.claimed('c6a'));
update screening_v2.ashby_application_progress set current_stage_id = 'tafb-stage-2' where application_link_id = _tafb.lid(9);
select _tafb.claim('c6b', 50, 4, _tafb.t(22));
select _tafb.ok('T6 a stage change makes it due before its time', _tafb.claimed('c6b') = '09', _tafb.claimed('c6b'));
select _tafb.ok('T6 claim answers the progress values it saw',
  exists (select 1 from _tafb.claims c, jsonb_array_elements(c.v->'claimed') x
           where c.k = 'c6b' and x->>'stage_id' = 'tafb-stage-2' and x->>'status' = 'Active'));
select _tafb.ok('T6 an error is recorded with the seen values',
  _tafb.rec(9, _tafb.token('c6b', 9), _tafb.t(22), jsonb_build_object('outcome', 'error', 'error_code', 'missing_endpoint_permission',
    'next_check_at', _tafb.t(2000), 'seen', jsonb_build_object('status', 'Active', 'stage_id', 'tafb-stage-2', 'ashby_updated_at', '2029-11-01T00:00:00Z')))->>'status' = 'ok');
select _tafb.ok('T6 the error row',
  (select check_error_code = 'missing_endpoint_permission' and seen_stage_id = 'tafb-stage-2' and next_check_at = _tafb.t(2000)
         from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(9)));
update screening_v2.ashby_application_progress set current_stage_id = 'tafb-stage-3' where application_link_id = _tafb.lid(9);
select _tafb.claim('c6c', 50, 4, _tafb.t(23));
select _tafb.ok('T6 an erroring row with a changed progress row waits for its backoff', _tafb.claimed('c6c') = '', _tafb.claimed('c6c'));
select _tafb.claim('c6d', 50, 4, _tafb.t(2001));
select _tafb.ok('T6 and is claimed once its backoff is over', _tafb.claimed('c6d') = '09,10', _tafb.claimed('c6d'));
select _tafb.ok('T6 attempts count the claims since the last good read',
  (select attempts from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(9)) = 2);

-- ═══ T7 deferred ═══════════════════════════════════════════════════════════
select _tafb.ok('T7 deferred gives the claim back',
  _tafb.rec(9, _tafb.token('c6d', 9), _tafb.t(2001), jsonb_build_object('outcome', 'deferred', 'next_check_at', _tafb.t(2006),
    'seen', jsonb_build_object('status', 'Active', 'stage_id', 'tafb-stage-3')))->>'status' = 'ok');
select _tafb.ok('T7 the deferred row',
  (select attempts = 1 and lease_token is null and next_check_at = _tafb.t(2006) and seen_stage_id = 'tafb-stage-3'
            and check_error_code = 'missing_endpoint_permission'
         from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(9)));
select _tafb.rec(n, _tafb.token('c6d', n), _tafb.t(2001), jsonb_build_object('outcome', 'deferred', 'next_check_at', _tafb.t(5000)))
  from unnest(array[10]) n;

-- ═══ T8 one Ashby person, two HIKU candidates ═════════════════════════════
update screening_v2.ashby_ta_feedback_sync set next_check_at = _tafb.t(3000) where application_link_id in (_tafb.lid(8), _tafb.lid(9));
select _tafb.claim('c8', 50, 4, _tafb.t(3001));
select _tafb.ok('T8 both links claimed', _tafb.claimed('c8') = '08,09', _tafb.claimed('c8'));
select _tafb.ok('T8 link 8 stores the person''s notes',
  _tafb.rec(8, _tafb.token('c8', 8), _tafb.t(3001), _tafb.ok_result(_tafb.t(6000), null,
    jsonb_build_array(_tafb.note('tafb-p-1'), _tafb.note('tafb-p-2'))))->>'status' = 'ok');
select _tafb.ok('T8 link 9 stores its own copies',
  _tafb.rec(9, _tafb.token('c8', 9), _tafb.t(3001), _tafb.ok_result(_tafb.t(6000), null,
    jsonb_build_array(_tafb.note('tafb-p-1'), _tafb.note('tafb-p-2'))))->>'status' = 'ok');
select _tafb.ok('T8 four rows, two per candidate',
  (select count(*) from screening_v2.ashby_ta_notes where ashby_note_id like 'tafb-p-%') = 4
  and (select count(*) from screening_v2.ashby_ta_notes where ashby_note_id like 'tafb-p-%' and candidate_id = _tafb.cid(8)) = 2);
update screening_v2.ashby_ta_feedback_sync set next_check_at = _tafb.t(3002) where application_link_id = _tafb.lid(9);
select _tafb.claim('c8b', 50, 4, _tafb.t(3003));
select _tafb.ok('T8 a read of link 9 without p-2',
  _tafb.rec(9, _tafb.token('c8b', 9), _tafb.t(3003), _tafb.ok_result(_tafb.t(6000), null, jsonb_build_array(_tafb.note('tafb-p-1'))))->>'status' = 'ok');
select _tafb.ok('T8 marks only candidate 9''s copy gone',
  (select gone_at is not null from screening_v2.ashby_ta_notes where ashby_note_id = 'tafb-p-2' and candidate_id = _tafb.cid(9))
  and (select gone_at is null from screening_v2.ashby_ta_notes where ashby_note_id = 'tafb-p-2' and candidate_id = _tafb.cid(8)));

-- ═══ T9 private notes ══════════════════════════════════════════════════════
update screening_v2.ashby_ta_feedback_sync set next_check_at = _tafb.t(3004) where application_link_id = _tafb.lid(8);
select _tafb.claim('c9', 50, 4, _tafb.t(3005));
select _tafb.ok('T9 skip stores a private note without text',
  _tafb.rec(8, _tafb.token('c9', 8), _tafb.t(3005), _tafb.ok_result(_tafb.t(6000), null,
    jsonb_build_array(_tafb.note('tafb-p-1'), _tafb.note('tafb-p-2'), _tafb.note('tafb-p-3', true, 'Made up private text')),
    '{"private_notes": "skip"}'::jsonb))->>'status' = 'ok');
select _tafb.ok('T9 the private note has no text, the others keep theirs',
  (select is_private and content_text is null from screening_v2.ashby_ta_notes where ashby_note_id = 'tafb-p-3')
  and (select content_text = 'Made up note' from screening_v2.ashby_ta_notes where ashby_note_id = 'tafb-p-1' and candidate_id = _tafb.cid(8)));
select _tafb.ok('T9 the clear nulls every stored private text',
  screening_v2.ashby_ta_notes_clear_private_text() = 1);
select _tafb.ok('T9 no private text left',
  not exists (select 1 from screening_v2.ashby_ta_notes where is_private and content_text is not null));
select _tafb.ok('T9 a second clear finds none', screening_v2.ashby_ta_notes_clear_private_text() = 0);

-- ═══ T10 refusals ══════════════════════════════════════════════════════════
update screening_v2.ashby_ta_feedback_sync set next_check_at = _tafb.t(3006) where application_link_id = _tafb.lid(8);
select _tafb.claim('c10', 50, 4, _tafb.t(3007));
select _tafb.ok('T10 an unknown author kind refuses the card',
  _tafb.rec(8, _tafb.token('c10', 8), _tafb.t(3007), _tafb.ok_result(_tafb.t(6000),
    jsonb_build_array(_tafb.card('tafb-fb-x', 'boss')), null))->>'status' = 'invalid_feedback');
select _tafb.ok('T10 an id with a space refuses the note',
  _tafb.rec(8, _tafb.token('c10', 8), _tafb.t(3007), _tafb.ok_result(_tafb.t(6000), null,
    jsonb_build_array(_tafb.note('tafb bad'))))->>'status' = 'invalid_notes');
select _tafb.ok('T10 no next check',
  _tafb.rec(8, _tafb.token('c10', 8), _tafb.t(3007), '{"outcome": "ok"}')->>'status' = 'invalid_next_check');
select _tafb.ok('T10 an error with no code',
  _tafb.rec(8, _tafb.token('c10', 8), _tafb.t(3007), jsonb_build_object('outcome', 'error', 'next_check_at', _tafb.t(5)))->>'status' = 'invalid_error_code');
select _tafb.ok('T10 an unknown outcome',
  _tafb.rec(8, _tafb.token('c10', 8), _tafb.t(3007), jsonb_build_object('outcome', 'gone', 'next_check_at', _tafb.t(5)))->>'status' = 'invalid_outcome');
select _tafb.ok('T10 nothing written by a refusal, the lease still held',
  not exists (select 1 from screening_v2.ashby_ta_feedback where ashby_feedback_id = 'tafb-fb-x')
  and (select lease_token = _tafb.token('c10', 8) from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(8)));
select _tafb.raises('T10 the answers check refuses 201 answers', format(
  'insert into screening_v2.ashby_ta_feedback (ashby_feedback_id, application_link_id, candidate_id, author_kind, form_kind, answers, content_hash) '
  'values (%L, %L, %L, %L, %L, (select jsonb_agg(jsonb_build_object(''title'', ''q'')) from generate_series(1, 201)), md5(''x''))',
  'tafb-fb-big', _tafb.lid(8), _tafb.cid(8), 'ta', 'other'), '23514');
select _tafb.raises('T10 the note check refuses 20,001 characters', format(
  'insert into screening_v2.ashby_ta_notes (ashby_note_id, candidate_id, external_candidate_id, author_kind, content_text, content_hash) '
  'values (%L, %L, %L, %L, repeat(''x'', 20001), md5(''x''))', 'tafb-note-big', _tafb.cid(8), 'tafb-person-shared', 'ta'), '23514');
-- 30 answers of 2,000 Devanagari letters: 180,000 octets, over the 131,072 the CHECK allows (S1).
select _tafb.ok('T10 answers over the octet bound are stored empty and truncated, never refused',
  _tafb.rec(8, _tafb.token('c10', 8), _tafb.t(3007), _tafb.ok_result(_tafb.t(3007),
    jsonb_build_array(_tafb.card('tafb-fb-huge') || jsonb_build_object('answers',
      (select jsonb_agg(jsonb_build_object('title', 'q', 'type', 'LongText', 'text', repeat('क', 2000))) from generate_series(1, 30)))),
    null))->>'status' = 'ok');
select _tafb.ok('T10 the oversized card is kept with no answers, marked truncated',
  (select answers = '[]'::jsonb and truncated from screening_v2.ashby_ta_feedback where ashby_feedback_id = 'tafb-fb-huge'));
select _tafb.claim('c10b', 50, 4, _tafb.t(3007) + interval '30 seconds');
select _tafb.ok('T10 link 8 claimed again', _tafb.claimed('c10b') = '08', _tafb.claimed('c10b'));
select _tafb.ok('T10 an error code record releases the lease',
  _tafb.rec(8, _tafb.token('c10b', 8), _tafb.t(3007) + interval '30 seconds', jsonb_build_object('outcome', 'error', 'error_code', 'record_refused',
    'next_check_at', _tafb.t(6000)))->>'status' = 'ok');

-- ═══ T11 not covered any more ═════════════════════════════════════════════
update screening_v2.ashby_ta_feedback_sync set next_check_at = _tafb.t(3008) where application_link_id = _tafb.lid(3);
select _tafb.claim('c11', 50, 4, _tafb.t(3009));
select _tafb.ok('T11 link 3 claimed', position('03' in _tafb.claimed('c11')) > 0, _tafb.claimed('c11'));
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values (_tafb.cid(3), 'delete', 'pending', '0f202000-0000-4000-8000-0000000000a1');
select _tafb.ok('T11 a read of a link no longer covered writes nothing',
  _tafb.rec(3, _tafb.token('c11', 3), _tafb.t(3009), _tafb.ok_result(_tafb.t(6000), jsonb_build_array(_tafb.card('tafb-fb-3')), '[]'))->>'status' = 'not_covered');
select _tafb.ok('T11 nothing written, the lease released',
  not exists (select 1 from screening_v2.ashby_ta_feedback where application_link_id = _tafb.lid(3))
  and (select lease_token is null and check_error_code = 'not_covered' from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(3)));
update screening_v2.ashby_ta_feedback_sync set next_check_at = _tafb.t(3010) where application_link_id = _tafb.lid(3);
select _tafb.claim('c11b', 50, 4, _tafb.t(3011));
select _tafb.ok('T11 and it is not claimed again', position('03' in _tafb.claimed('c11b')) = 0, _tafb.claimed('c11b'));

-- ═══ T13 health (before the erasures below remove rows) ════════════════════
-- Link 10 carries two Christy-form cards against one succeeded scorecard write: one beyond.
update screening_v2.ashby_ta_feedback set form_kind = 'christy' where ashby_feedback_id = 'tafb-fb-a';
select _tafb.ok('T13 health counts',
  (select h->>'sync_rows' = '4' and h->>'read' = '3' and h->>'never_read' = '1'
          and h->'errors_by_code' = '{"not_covered": 1, "record_refused": 1}'::jsonb and (h->>'not_covered_rows') = '1'
          and (h->>'christy_form_cards_beyond_bot_writes') = '1'
          and (h->>'notes_private') = '2' and (h->>'notes_private_with_text') = '0'
          and (h->'notes_by_kind'->>'ta') = '5'
          and (h->>'feedback_gone') = '0'
          and h->'feedback_by_kind' @> '[{"author_kind": "bot_christy", "form_kind": "christy", "count": 1}, {"author_kind": "ta", "form_kind": "christy", "count": 1}]'::jsonb
          and (h->>'covered_links')::int >= 5
     from (select screening_v2.ashby_ta_feedback_health(_tafb.t(3012)) as h) x),
  (select screening_v2.ashby_ta_feedback_health(_tafb.t(3012))::text));

-- ═══ T12 erasure ═══════════════════════════════════════════════════════════
insert into screening_v2.ashby_erased_application_links (application_link_id) values (_tafb.lid(10));
select _tafb.ok('T12 the erasure list empties the link and its candidate',
  not exists (select 1 from screening_v2.ashby_ta_feedback where application_link_id = _tafb.lid(10) or candidate_id = _tafb.cid(10))
  and not exists (select 1 from screening_v2.ashby_ta_notes where candidate_id = _tafb.cid(10))
  and not exists (select 1 from screening_v2.ashby_ta_feedback_sync where application_link_id = _tafb.lid(10)));
select _tafb.ok('T12 another candidate''s copies of the same person stay',
  (select count(*) from screening_v2.ashby_ta_notes where candidate_id = _tafb.cid(9)) = 2);
delete from screening_v2.candidates where id = _tafb.cid(8);
select _tafb.ok('T12 a candidate delete cascades to its notes',
  not exists (select 1 from screening_v2.ashby_ta_notes where candidate_id = _tafb.cid(8))
  and (select count(*) from screening_v2.ashby_ta_notes where candidate_id = _tafb.cid(9)) = 2);

-- ═══ T14 runs ══════════════════════════════════════════════════════════════
insert into screening_v2.ashby_ta_feedback_runs (started_at, finished_at) values (_tafb.t(0) - interval '40 days', _tafb.t(0) - interval '40 days');
select _tafb.ok('T14 a run row is recorded',
  screening_v2.record_ashby_ta_feedback_run(_tafb.t(1), _tafb.t(2), 3, 2, 2, 1,
    '{"timeout": 1, "Bad Code": 4, "rate_limited": "x", "deferred": 1}'::jsonb)->>'status' = 'ok');
select _tafb.ok('T14 bad codes dropped',
  (select errors_by_code = '{"timeout": 1, "deferred": 1}'::jsonb and claimed = 3 and seeded = 2 and checked = 2 and changed = 1
     from screening_v2.ashby_ta_feedback_runs where started_at = _tafb.t(1)));
select _tafb.ok('T14 the 40-day-old row is pruned', (select count(*) from screening_v2.ashby_ta_feedback_runs) = 1);
select _tafb.ok('T14 an inverted run is refused',
  screening_v2.record_ashby_ta_feedback_run(_tafb.t(2), _tafb.t(1), 0, 0, 0, 0, '{}')->>'status' = 'invalid_request');

-- ═══ T15 purge ═════════════════════════════════════════════════════════════
select _tafb.ok('T15 the purge empties the three tables',
  (select (p->>'sync_rows')::int = 3 and (p->>'feedback')::int = 0 and (p->>'notes')::int >= 2
     from (select screening_v2.ashby_ta_feedback_purge() as p) x));
select _tafb.ok('T15 nothing left',
  not exists (select 1 from screening_v2.ashby_ta_feedback)
  and not exists (select 1 from screening_v2.ashby_ta_notes)
  and not exists (select 1 from screening_v2.ashby_ta_feedback_sync));
select _tafb.ok('T15 run rows stay', (select count(*) from screening_v2.ashby_ta_feedback_runs) = 1);

do $$
begin
  raise notice 'TA FEEDBACK: % assertions passed', (select count(*) from _tafb.passed);
end;
$$;

rollback;
