-- 0190 (M045 S12): the Business impact read model, run for real.
--
-- Executed by scripts/test-impact-application-facts.sh inside scripts/supabase-test.sh's local
-- Supabase stack, against the complete schema (every migration applied; never stubs). Everything
-- runs in ONE transaction that is rolled back at the end. Any failed assertion raises and stops psql
-- (ON_ERROR_STOP=1).
--
-- Sections:
--   G0 DARK: the migration alone adds no trigger and no index to any of the 16 tables the view reads,
--      and building the whole 22-application fixture (thousands of source writes) writes NOTHING to
--      the mark table; a zero-row UPDATE on phone_call_attempts writes nothing either.
--   G1 catalog posture: RLS on with no policy on both tables; anon / authenticated / PUBLIC have
--      nothing; service_role SELECT only; every function runs as its owner with a pinned
--      search_path; the trigger functions and helpers are executable by nobody, the operator and v2
--      functions by service_role only; the two mark functions run with lock_timeout 100 ms.
--   G2 the facts table has the view's columns: names, order and types.
--   G3 ARM, and trigger coverage from the view's OWN dependencies (pg_depend): every table it reads
--      is in impact_facts_sources() with every column it reads watched; arm creates exactly three
--      triggers per table, per ROW (UPDATE with a WHEN on the watched columns) or per STATEMENT
--      (transition tables) as the list says, and the two indexes; phone_call_attempts carries exactly
--      its unarmed set plus the three (its UPDATE trigger does not watch room_name); a re-arm writes
--      nothing; phone_review_marks carries none (0171).
--   G4 the drain stores exactly the view (compare: nothing missing, extra or different).
--   G5 PARITY: impact_summary_v2 = impact_summary and impact_candidates_v2 = impact_candidates,
--      jsonb-equal, over every window shape the page sends, every job, progress on and off, two
--      clocks, every list selector, every scope and paging.
--   G6 every source table: a change to a column the view reads marks the right key; a change to any
--      other column, a room_name-only and a zero-row update mark nothing; a key that already holds a
--      free mark gets no second one; after the drain the facts equal the view and the parity holds;
--      erased and restricted applicants' rows are gone.
--   G7 a failing mark cannot fail the source write; compare finds the miss by column name,
--      mark_drift marks it, the drain repairs it.
--   G8 claim and apply: single-flight (busy), lease_lost, an expired claim recorded as a failure, a
--      failed mark claimed alone, a poison application isolated, a big mark refreshed in slices
--      across passes (a change during the slices gets its own mark), a burst of 1,000 marks.
--   G9 health, the drift check, disarm (triggers, indexes, facts and marks gone; writes mark nothing
--      again), the 'some' fault repaired by arm, the round trip back to identical facts.
--   G10 behavioural privilege proof, and an ARMED write as service_role succeeds and marks.
-- The two-session properties (a held mark is not claimed before its writer commits; a writer never
-- waits on a claim; a second claim is `busy`; arm refuses while a writer holds a table) are in
-- scripts/test-impact-application-facts.sh.
--
-- Fixture ids are md5 tags; names are "Impact fixture <tag>". No real data.

begin;

create schema _impact_tests;
create table _impact_tests.passed (label text primary key);

create function _impact_tests.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then
    raise exception 'IMPACT FACTS FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _impact_tests.passed (label) values (p_label) on conflict do nothing;
  raise notice 'IMPACT FACTS PASS: %', p_label;
end;
$$;

-- A statement run AS p_role that MUST raise p_sqlstate (the role switch and any write are undone).
create function _impact_tests.raises_as(p_role text, p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute format('set local role %I', p_role);
    execute p_sql;
    execute 'reset role';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    execute 'reset role';
    perform _impact_tests.ok(p_label, v_state = p_sqlstate, 'got ' || coalesce(v_state, 'null'));
    return;
  end;
  raise exception 'IMPACT FACTS FAIL: % (statement was accepted as %)', p_label, p_role;
end;
$$;

-- A statement run AS p_role that MUST succeed (undone with the subtransaction).
create function _impact_tests.works_as(p_role text, p_label text, p_sql text)
returns void language plpgsql as $$
declare
  v_state text;
begin
  begin
    execute format('set local role %I', p_role);
    execute p_sql;
    execute 'reset role';
    raise exception using errcode = 'P0001', message = '_impf_undo';
  exception when others then
    get stacked diagnostics v_state = message_text;
    execute 'reset role';
    perform _impact_tests.ok(p_label, v_state = '_impf_undo', 'got ' || coalesce(v_state, 'null'));
  end;
end;
$$;

-- Marks of one key.
create function _impact_tests.marks(p_kind text, p_id uuid) returns integer language sql as $$
  select count(*)::integer from screening_v2.impact_application_dirty where kind = p_kind and ref_id = p_id
$$;
create function _impact_tests.key_marks(p_kind text, p_key text) returns integer language sql as $$
  select count(*)::integer from screening_v2.impact_application_dirty where kind = p_kind and ref_key = p_key
$$;
create function _impact_tests.all_marks() returns integer language sql as $$
  select count(*)::integer from screening_v2.impact_application_dirty
$$;

-- One claim and its apply; answers the claim (null token: nothing claimable).
create function _impact_tests.pass(p_max_links integer default 200) returns jsonb language plpgsql as $$
declare
  c jsonb := screening_v2.impact_facts_claim(p_max_links, 60, 200);
  a jsonb;
begin
  if (c->>'busy')::boolean then raise exception 'IMPACT FACTS FAIL: busy in a single session: %', c; end if;
  if c->>'token' is not null then
    a := screening_v2.impact_facts_apply((c->>'token')::uuid);
    if a->>'status' <> 'ok' then raise exception 'IMPACT FACTS FAIL: apply %', a; end if;
    return c || jsonb_build_object('written', a->'written', 'removed', a->'removed', 'pending', a->'pending');
  end if;
  return c;
end;
$$;

-- Passes until nothing claimable is left; answers the marks claimed.
create function _impact_tests.drain() returns integer language plpgsql as $$
declare
  r jsonb;
  n integer := 0;
  i integer := 0;
begin
  loop
    i := i + 1;
    if i > 200 then raise exception 'IMPACT FACTS FAIL: drain did not finish in 200 passes'; end if;
    r := _impact_tests.pass();
    exit when r->>'token' is null;
    n := n + (r->>'marks')::integer;
  end loop;
  return n;
end;
$$;

-- Makes every backed-off mark due now (tests only).
create function _impact_tests.due() returns void language sql as $$
  update screening_v2.impact_application_dirty set retry_at = clock_timestamp() - interval '1 second' where retry_at is not null
$$;

-- The facts equal the view: nothing missing, nothing extra, nothing different.
create function _impact_tests.same(p_label text) returns void language plpgsql as $$
declare
  r jsonb;
begin
  -- Asked through EXECUTE, never as a bare expression: this helper runs before and after G9's disarm and
  -- re-arm in ONE transaction. A bare call keeps the SQL-language function's plan for the whole
  -- transaction, and that plan can read through an index the disarm dropped ("could not open relation
  -- with OID ..."). EXECUTE plans the statement, and with it the function's body, on every call.
  -- (Production never does both in one transaction: every API call is its own statement.)
  execute 'select screening_v2.impact_facts_compare()' into r;
  perform _impact_tests.ok(p_label,
    (r->>'missing')::integer = 0 and (r->>'extra')::integer = 0 and (r->>'mismatched_rows')::integer = 0
    and r->'columns' = '{}'::jsonb and (r->>'view_rows')::integer = (r->>'facts_rows')::integer,
    r::text);
end;
$$;

-- impact_summary and impact_summary_v2 answer the same jsonb.
create function _impact_tests.summary_same(
  p_from date, p_to date, p_job uuid, p_enabled boolean, p_now timestamptz
) returns boolean language plpgsql as $$
declare
  a jsonb := screening_v2.impact_summary(p_from, p_to, p_job, p_enabled, p_now);
  b jsonb := screening_v2.impact_summary_v2(p_from, p_to, p_job, p_enabled, p_now);
begin
  if a is distinct from b then
    raise notice 'IMPACT FACTS summary differs: from % to % job % enabled % now %', p_from, p_to, p_job, p_enabled, p_now;
    return false;
  end if;
  return true;
end;
$$;

create function _impact_tests.list_same(
  p_from date, p_to date, p_job uuid, p_step text, p_verdict text, p_outcome text, p_leave text,
  p_dropped boolean, p_scope text, p_owner uuid, p_page integer, p_size integer, p_enabled boolean,
  p_now timestamptz
) returns boolean language plpgsql as $$
declare
  a jsonb := screening_v2.impact_candidates(p_from, p_to, p_job, p_step, p_verdict, p_outcome, p_leave, p_dropped,
                                            p_scope, p_owner, p_page, p_size, p_enabled, p_now);
  b jsonb := screening_v2.impact_candidates_v2(p_from, p_to, p_job, p_step, p_verdict, p_outcome, p_leave, p_dropped,
                                               p_scope, p_owner, p_page, p_size, p_enabled, p_now);
begin
  if a is distinct from b then
    raise notice 'IMPACT FACTS list differs: step % verdict % outcome % leave % dropped % scope % page %/% enabled %',
      p_step, p_verdict, p_outcome, p_leave, p_dropped, p_scope, p_page, p_size, p_enabled;
    return false;
  end if;
  return true;
end;
$$;

-- The whole parity grid (G5). p_full = false runs a smaller grid (after each change in G6).
create function _impact_tests.parity(p_label text, p_full boolean) returns void language plpgsql as $$
declare
  now1 timestamptz := timestamptz '2026-11-10 06:30:00+00';
  now2 timestamptz := timestamptz '2027-01-04 18:29:59+00';
  win record;
  job uuid;
  en boolean;
  nw timestamptz;
  sel record;
  sc record;
  n integer := 0;
  bad integer := 0;
  leaves text[];
begin
  -- Summaries.
  for win in select * from (values
      (null::date, null::date), (date '2026-09-01', date '2026-11-10'), (date '2026-11-02', date '2026-11-08'),
      (date '2026-10-26', date '2026-11-01'), (date '2026-10-05', date '2026-10-05'),
      (date '2025-01-01', date '2025-01-31'), (date '2026-11-10', date '2026-09-01'),
      (date '2010-01-01', date '2026-11-10')) w(f, t)
  loop
    foreach job in array array[null, _impact_tests.id('map:a'), _impact_tests.id('map:b'), _impact_tests.id('map:c'),
                               _impact_tests.id('map:d'), _impact_tests.id('map:e'), _impact_tests.id('map:f'),
                               _impact_tests.id('map:unknown')]::uuid[]
    loop
      continue when not p_full and job is not null and job <> _impact_tests.id('map:a');
      foreach en in array array[true, false] loop
        foreach nw in array array[now1, now2] loop
          continue when not p_full and nw = now2;
          n := n + 1;
          if not _impact_tests.summary_same(win.f, win.t, job, en, nw) then bad := bad + 1; end if;
        end loop;
      end loop;
    end loop;
  end loop;

  -- Lists: every selector the page can send, plus refusals.
  leaves := array(
    select l->>'stageId'
      from jsonb_array_elements(screening_v2.impact_summary(date '2026-09-01', date '2026-11-10', null, true, now1)
                                -> 'summary' -> 'leaves') l)
    || array['imp-stage-unknown', 'bad stage id!'];
  for sel in
    select s.step, null::text as verdict, null::text as outcome, null::text as leave, d.dropped
      from unnest(array['came_in', 'called', 'connected', 'scored', 'decided', 'moved_forward', 'r1', 'r2', 'offer', 'hired', 'nope']) s(step)
      cross join unnest(array[false, true]) d(dropped)
    union all
    select null, v.verdict, o.outcome, null, null
      from unnest(array['select', 'borderline', 'reject', 'held', 'none', 'nope']) v(verdict)
      cross join unnest(array['still_christy', 'archived_christy', 'moved_forward', 'r1', 'r2', 'offer', 'hired', 'active']) o(outcome)
    union all
    select null, null, null, x.leave, null from unnest(leaves) x(leave)
    union all
    select 'called', 'select', 'r1', null, null            -- two selectors: refused
    union all
    select null, 'select', null, null, null                 -- a verdict without an outcome: refused
    union all
    select null, null, null, null, null                     -- no selector: refused
  loop
    for sc in select * from (values ('all', null::uuid), ('owner', _impact_tests.id('user:i1')),
                                    ('owner', _impact_tests.id('user:i2')), ('owner', null::uuid), ('nobody', null::uuid)) v(scope, owner)
    loop
      continue when not p_full and sc.scope <> 'all';
      n := n + 1;
      if not _impact_tests.list_same(null, null, null, sel.step, sel.verdict, sel.outcome, sel.leave, sel.dropped,
                                     sc.scope, sc.owner, 1, 100, true, now1) then bad := bad + 1; end if;
      continue when not p_full;
      n := n + 1;
      if not _impact_tests.list_same(date '2026-09-01', date '2026-11-10', null, sel.step, sel.verdict, sel.outcome,
                                     sel.leave, sel.dropped, sc.scope, sc.owner, 1, 100, true, now1) then bad := bad + 1; end if;
    end loop;
    continue when not p_full;
    -- Progress off, one job, a later page of 3, a page past the end, the default page size.
    n := n + 4;
    if not _impact_tests.list_same(null, null, null, sel.step, sel.verdict, sel.outcome, sel.leave, sel.dropped,
                                   'all', null, 1, 100, false, now1) then bad := bad + 1; end if;
    if not _impact_tests.list_same(date '2026-09-01', date '2026-11-10', _impact_tests.id('map:a'), sel.step, sel.verdict,
                                   sel.outcome, sel.leave, sel.dropped, 'all', null, 2, 3, true, now1) then bad := bad + 1; end if;
    if not _impact_tests.list_same(date '2026-09-01', date '2026-11-10', null, sel.step, sel.verdict, sel.outcome,
                                   sel.leave, sel.dropped, 'owner', _impact_tests.id('user:i1'), 99, 100, true, now2) then bad := bad + 1; end if;
    if not _impact_tests.list_same(date '2026-09-01', date '2026-11-10', _impact_tests.id('map:unknown'), sel.step, sel.verdict,
                                   sel.outcome, sel.leave, sel.dropped, 'all', null, null, null, true, now1) then bad := bad + 1; end if;
  end loop;

  perform _impact_tests.ok(p_label || ' (' || n || ' comparisons)', bad = 0, bad || ' differ');
end;
$$;

-- ── The fixture of ashby_impact_assert.sql (0140), lifted verbatim: its id rule, helpers, isolation and
-- ── 22 counted applications (plus the erased, restricted, excluded and archived ones it keeps out).
create function _impact_tests.id(p_tag text) returns uuid
language sql immutable as $$ select md5('impact:' || p_tag)::uuid $$;

-- ── Fixture helpers ──────────────────────────────────────────────────────

create function _impact_tests.cand(p_tag text, p_role uuid, p_owner uuid) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  values (_impact_tests.id('cand:' || p_tag), p_role, 'Impact fixture ' || p_tag, p_owner, 'screened');
  return _impact_tests.id('cand:' || p_tag);
end;
$$;

create function _impact_tests.link(
  p_tag text, p_map uuid, p_cand uuid, p_imported timestamptz, p_session uuid default null
) returns uuid language plpgsql as $$
begin
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id, session_id, created_at)
  select _impact_tests.id('link:' || p_tag), 'imp-app-' || p_tag, m.external_job_id, 'imp-stage-05-christy',
         m.id, p_cand, p_session, p_imported
    from screening_v2.ashby_job_mappings m where m.id = p_map;
  return _impact_tests.id('link:' || p_tag);
end;
$$;

-- One phone cycle on an application: a session, an engagement, one attempt at
-- p_called (answered or not) and, with consent, the session plan a minute later.
create function _impact_tests.phone(
  p_tag text, p_link uuid, p_cand uuid, p_role uuid, p_called timestamptz,
  p_answered boolean, p_consent boolean, p_cycle integer default 1, p_terminal boolean default false
) returns uuid language plpgsql as $$
declare
  v_sess uuid := _impact_tests.id('sess:' || p_tag);
  v_eng  uuid := _impact_tests.id('eng:' || p_tag);
begin
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  values (v_sess, p_cand, p_role, 'live', 'livekit', 'phone-' || v_sess::text, 'created');
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, session_id, cycle_number, terminal_at)
  values (v_eng, p_link, p_cand, p_role, case when p_terminal then 'completed' else 'in_call' end, v_sess, p_cycle,
          case when p_terminal then p_called + interval '1 hour' end);
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, prior_engagement_state,
     session_id, admitted_at, answered_at, ended_at)
  values (v_eng, 1, 0, 'initial', 'ended', case when p_answered then 'completed' else 'no_answer' end,
          (p_called at time zone 'Asia/Kolkata')::date, 'eligible', v_sess, p_called,
          case when p_answered then p_called + interval '20 seconds' end, p_called + interval '10 minutes');
  if p_consent then
    insert into screening_v2.phone_session_plans (session_id, engagement_id, role_id, source, questions, question_count, created_at)
    select v_sess, v_eng, p_role, 'default', q, jsonb_array_length(q), p_called + interval '1 minute'
      from (select screening_v2.phone_default_question_plan() as q) s;
  end if;
  return v_sess;
end;
$$;

-- A browser session on an application: created, and started (waiting) at p_joined when given.
create function _impact_tests.browser_session(p_tag text, p_cand uuid, p_role uuid, p_joined timestamptz)
returns uuid language plpgsql as $$
declare v_sess uuid := _impact_tests.id('sess:' || p_tag);
begin
  insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status)
  values (v_sess, p_cand, p_role, 'browser', 'livekit', 'screening-' || v_sess::text, 'created');
  if p_joined is not null then
    update screening_v2.call_sessions set status = 'waiting', waiting_at = p_joined where id = v_sess;
  end if;
  return v_sess;
end;
$$;

create function _impact_tests.consent(p_tag text, p_cand uuid, p_session uuid, p_at timestamptz)
returns void language plpgsql as $$
begin
  insert into screening_v2.consent_records
    (id, candidate_id, source, version, consents, status, proof, classification_level, created_at)
  values (_impact_tests.id('consent:' || p_tag), p_cand, 'candidate_portal', 'impact-test-v1',
          '{ai_interview,recording,purpose,data_processing,retention,rights}'::screening_v2.consent_type[], 'granted',
          jsonb_build_object('invite_id', _impact_tests.id('invite:' || p_tag), 'session_id', p_session,
                             'captured_at', p_at),
          3, p_at);
end;
$$;

-- An assessment on a session. p_grade 'insufficient' is a thin-evidence result.
create function _impact_tests.assess(
  p_tag text, p_session uuid, p_cand uuid, p_rec text, p_at timestamptz,
  p_status text default 'complete', p_grade text default null, p_source text default 'phone', p_score numeric default 70
) returns void language plpgsql as $$
begin
  insert into screening_v2.assessments
    (id, session_id, candidate_id, source, recommendation, scoring_status, evidence_grade, evidence_reason,
     overall_score, provenance, created_at)
  values (_impact_tests.id('asmt:' || p_tag), p_session, p_cand, p_source, p_rec, p_status, p_grade,
          case p_grade when 'insufficient' then 'partial_thin' when 'decision' then 'complete_call' end,
          p_score,
          '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"impact-test","timestamp":"2026-10-01T00:00:00Z"}'::jsonb,
          p_at);
end;
$$;

-- What the progress worker would have recorded. p_checked null = seeded, never read.
create function _impact_tests.progress(
  p_link uuid, p_status text, p_stage text, p_checked timestamptz,
  p_reason text default null, p_reason_type text default null, p_archived timestamptz default null,
  p_job text default null, p_next timestamptz default timestamptz '2026-11-10 12:30:00+00'
) returns void language plpgsql as $$
begin
  insert into screening_v2.ashby_application_progress
    (application_link_id, status, current_stage_id, current_job_id, archive_reason_id, archive_reason_type,
     archived_at, last_checked_at, next_check_at)
  values (p_link, p_status, p_stage, coalesce(p_job, (select external_job_id from screening_v2.ashby_application_links where id = p_link)),
          p_reason, p_reason_type, p_archived, p_checked, p_next);
end;
$$;

create function _impact_tests.hist(p_link uuid, p_n integer, p_stage text, p_title text, p_in timestamptz, p_out timestamptz)
returns void language plpgsql as $$
begin
  insert into screening_v2.ashby_application_stage_intervals
    (application_link_id, history_id, stage_id, stage_title_seen, entered_at, left_at, stage_number)
  values (p_link, 'imp-hist-' || p_link::text || '-' || p_n, p_stage, p_title, p_in, p_out, p_n);
end;
$$;

-- ── Isolation: nothing that was here before counts ───────────────────────
insert into screening_v2.ashby_impact_exclusions (job_mapping_id, excluded)
select m.id, true from screening_v2.ashby_job_mappings m
on conflict (job_mapping_id) do update set excluded = true;
delete from screening_v2.ashby_progress_runs;

-- ── The fixture ──────────────────────────────────────────────────────────
do $$
declare
  admin  uuid := _impact_tests.id('user:admin');
  i1     uuid := _impact_tests.id('user:i1');
  i2     uuid := _impact_tests.id('user:i2');
  role_a uuid := _impact_tests.id('role:a');
  role_b uuid := _impact_tests.id('role:b');
  role_c uuid := _impact_tests.id('role:c');
  role_d uuid := _impact_tests.id('role:d');
  role_e uuid := _impact_tests.id('role:e');
  role_f uuid := _impact_tests.id('role:f');
  map_a  uuid := _impact_tests.id('map:a');
  map_b  uuid := _impact_tests.id('map:b');
  map_c  uuid := _impact_tests.id('map:c');
  map_d  uuid := _impact_tests.id('map:d');
  map_e  uuid := _impact_tests.id('map:e');
  map_f  uuid := _impact_tests.id('map:f');
  c uuid; l uuid; s uuid; s2 uuid; x uuid;
  t timestamptz;
  r jsonb;
begin
  insert into auth.users (id, email) values
    (admin, 'impact-admin@example.test'), (i1, 'impact-i1@example.test'), (i2, 'impact-i2@example.test')
  on conflict (id) do nothing;
  insert into screening_v2.roles (id, title, owner_id) values
    (role_a, 'Sales Program Advisor', admin), (role_b, 'Data Analyst', admin), (role_c, 'Browser Screen Role', admin),
    (role_d, 'Archived Old Role', admin), (role_e, 'Staff Test Role', admin), (role_f, 'Archived Kept Role', admin);
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     screening_mode, archived_at)
  values
    (map_a, 'imp-job-a', role_a, admin, 'imp-stage-05-christy', 'imp-stage-06-ta', 'paused', 'manual', 'phone_primary', null),
    (map_b, 'imp-job-b', role_b, admin, 'imp-stage-05-christy', 'imp-stage-06-ta', 'paused', 'manual', 'phone_primary', null),
    (map_c, 'imp-job-c', role_c, admin, 'imp-stage-05-christy', 'imp-stage-06-ta', 'paused', 'manual', 'browser_primary', null),
    (map_d, 'imp-job-d', role_d, admin, 'imp-stage-05-christy', 'imp-stage-06-ta', 'paused', 'manual', 'phone_primary', timestamptz '2026-10-20 00:00:00+00'),
    (map_e, 'imp-job-e', role_e, admin, 'imp-stage-05-christy', 'imp-stage-06-ta', 'paused', 'manual', 'phone_primary', null),
    (map_f, 'imp-job-f', role_f, admin, 'imp-stage-05-christy', 'imp-stage-06-ta', 'paused', 'manual', 'phone_primary', timestamptz '2026-10-20 00:00:00+00');
  insert into screening_v2.ashby_impact_exclusions (job_mapping_id, excluded) values (map_e, true), (map_f, false);

  -- The catalogue, through S2's own refresh, labelled as stage-catalog.ts defaults them.
  r := screening_v2.refresh_ashby_stage_catalog(jsonb_build_array(
    jsonb_build_object('stage_id','imp-stage-01-lead','interview_plan_id','imp-plan-1','title','New Lead','stage_type','Lead','order_in_plan',0),
    jsonb_build_object('stage_id','imp-stage-02-reached','interview_plan_id','imp-plan-1','title','Reached Out','stage_type','Lead','order_in_plan',1),
    jsonb_build_object('stage_id','imp-stage-03-replied','interview_plan_id','imp-plan-1','title','Replied','stage_type','Lead','order_in_plan',2),
    jsonb_build_object('stage_id','imp-stage-04-review','interview_plan_id','imp-plan-1','title','Application Review','stage_type','PreInterviewScreen','order_in_plan',3),
    jsonb_build_object('stage_id','imp-stage-05-christy','interview_plan_id','imp-plan-1','title','Hello Christy','stage_type','PreInterviewScreen','order_in_plan',4,'default_milestone','christy'),
    jsonb_build_object('stage_id','imp-stage-06-ta','interview_plan_id','imp-plan-1','title','TA Screen','stage_type','PreInterviewScreen','order_in_plan',5),
    jsonb_build_object('stage_id','imp-stage-07-hm','interview_plan_id','imp-plan-1','title','HM Review','stage_type','Active','order_in_plan',6),
    jsonb_build_object('stage_id','imp-stage-08-r0','interview_plan_id','imp-plan-1','title','R0 - Online Assessment','stage_type','Active','order_in_plan',7),
    jsonb_build_object('stage_id','imp-stage-09-r1','interview_plan_id','imp-plan-1','title','R1','stage_type','Active','order_in_plan',8,'default_milestone','r1'),
    jsonb_build_object('stage_id','imp-stage-10-r2','interview_plan_id','imp-plan-1','title','R2','stage_type','Active','order_in_plan',9,'default_milestone','r2'),
    jsonb_build_object('stage_id','imp-stage-11-r3','interview_plan_id','imp-plan-1','title','R3','stage_type','Active','order_in_plan',10,'default_milestone','r3'),
    jsonb_build_object('stage_id','imp-stage-12-r4','interview_plan_id','imp-plan-1','title','R4','stage_type','Active','order_in_plan',11,'default_milestone','r4'),
    jsonb_build_object('stage_id','imp-stage-13-r5','interview_plan_id','imp-plan-1','title','R5','stage_type','Active','order_in_plan',12,'default_milestone','r5'),
    jsonb_build_object('stage_id','imp-stage-14-ref','interview_plan_id','imp-plan-1','title','Reference Check','stage_type','Active','order_in_plan',13,'default_milestone','reference'),
    jsonb_build_object('stage_id','imp-stage-15-docs','interview_plan_id','imp-plan-1','title','Document Submission','stage_type','Active','order_in_plan',14),
    jsonb_build_object('stage_id','imp-stage-16-offer','interview_plan_id','imp-plan-1','title','Offer','stage_type','Offer','order_in_plan',15,'default_milestone','offer'),
    jsonb_build_object('stage_id','imp-stage-17-archived','interview_plan_id','imp-plan-1','title','Archived','stage_type','Archived','order_in_plan',16,'default_milestone','archived'),
    jsonb_build_object('stage_id','imp-stage-18-hired','interview_plan_id','imp-plan-1','title','Hired','stage_type','Hired','order_in_plan',17,'default_milestone','hired')
  ), admin);
  if r ->> 'status' <> 'ok' then raise exception 'catalogue refresh refused: %', r; end if;

  insert into screening_v2.ashby_archive_reasons (reason_id, text, reason_type) values
    ('imp-reason-fit', 'Not a fit', 'RejectedByOrg'),
    ('imp-reason-withdrew', 'Withdrew', 'RejectedByCandidate'),
    ('imp-reason-filled', 'Position filled', 'Other');
  insert into screening_v2.ashby_progress_runs (started_at, finished_at, checked, changed, mode)
  values (timestamptz '2026-11-10 04:55:00+00', timestamptz '2026-11-10 05:00:00+00', 15, 3, 'sweep');

  -- A1: the whole way to Hired. Application Review came BEFORE Christy and counts for nothing.
  t := timestamptz '2026-10-05 04:00:00+00';
  c := _impact_tests.cand('a1', role_a, i1);
  l := _impact_tests.link('a1', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a1', l, c, role_a, t + interval '1 hour', true, true);
  perform _impact_tests.assess('a1', s, c, 'advance', t + interval '2 hours');
  perform _impact_tests.progress(l, 'Hired', 'imp-stage-18-hired', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 0, 'imp-stage-04-review', 'Application Review', t - interval '4 days', t);
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '2 days');
  perform _impact_tests.hist(l, 2, 'imp-stage-06-ta', 'TA Screen', t + interval '2 days', t + interval '4 days');
  perform _impact_tests.hist(l, 3, 'imp-stage-09-r1', 'R1', t + interval '4 days', t + interval '7 days');
  perform _impact_tests.hist(l, 4, 'imp-stage-10-r2', 'R2', t + interval '7 days', t + interval '10 days');
  perform _impact_tests.hist(l, 5, 'imp-stage-16-offer', 'Offer', t + interval '10 days', t + interval '15 days');
  perform _impact_tests.hist(l, 6, 'imp-stage-18-hired', 'Hired', t + interval '15 days', null);

  -- A2: Reject, archived from the Christy stage (RejectedByOrg, "Not a fit").
  t := timestamptz '2026-10-06 04:00:00+00';
  c := _impact_tests.cand('a2', role_a, i1);
  l := _impact_tests.link('a2', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a2', l, c, role_a, t + interval '2 hours', true, true);
  perform _impact_tests.assess('a2', s, c, 'reject', t + interval '3 hours');
  perform _impact_tests.progress(l, 'Archived', 'imp-stage-17-archived', timestamptz '2026-11-10 05:00:00+00',
                                 'imp-reason-fit', 'RejectedByOrg', t + interval '2 days');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '2 days');
  perform _impact_tests.hist(l, 2, 'imp-stage-17-archived', 'Archived', t + interval '2 days', null);

  -- A3: a provisional Select, still in the Christy stage.
  t := timestamptz '2026-10-20 04:00:00+00';
  c := _impact_tests.cand('a3', role_a, i2);
  l := _impact_tests.link('a3', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a3', l, c, role_a, t + interval '3 hours', true, true);
  perform _impact_tests.assess('a3', s, c, 'advance', t + interval '4 hours', 'incomplete_evidence');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-05-christy', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, null);

  -- A4: Held (thin evidence): connected, never scored.
  t := timestamptz '2026-10-21 04:00:00+00';
  c := _impact_tests.cand('a4', role_a, i1);
  l := _impact_tests.link('a4', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a4', l, c, role_a, t + interval '4 hours', true, true);
  perform _impact_tests.assess('a4', s, c, 'hold', t + interval '5 hours', 'complete', 'insufficient');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-05-christy', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, null);

  -- A5: called, never answered, then withdrew (archived from the Christy stage).
  t := timestamptz '2026-10-22 04:00:00+00';
  c := _impact_tests.cand('a5', role_a, i2);
  l := _impact_tests.link('a5', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a5', l, c, role_a, t + interval '5 hours', false, false);
  perform _impact_tests.progress(l, 'Archived', 'imp-stage-17-archived', timestamptz '2026-11-10 05:00:00+00',
                                 'imp-reason-withdrew', 'RejectedByCandidate', t + interval '1 day');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '1 day');
  perform _impact_tests.hist(l, 2, 'imp-stage-17-archived', 'Archived', t + interval '1 day', null);

  -- A6: answered (voicemail), no consent: answered but not connected.
  t := timestamptz '2026-10-22 05:00:00+00';
  c := _impact_tests.cand('a6', role_a, i1);
  l := _impact_tests.link('a6', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a6', l, c, role_a, t + interval '6 hours', true, false);
  perform _impact_tests.progress(l, 'Active', 'imp-stage-05-christy', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, null);

  -- A7: a stuck import with no candidate record; its progress row was seeded and never read (stale).
  t := timestamptz '2026-10-23 04:00:00+00';
  l := _impact_tests.link('a7', map_a, null, t);
  perform _impact_tests.progress(l, null, null, null, p_next => t);

  -- A8: Select, then straight from Christy to R2 (skipped TA, HM, R0 and R1).
  t := timestamptz '2026-10-12 04:00:00+00';
  c := _impact_tests.cand('a8', role_a, i1);
  l := _impact_tests.link('a8', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a8', l, c, role_a, t + interval '7 hours', true, true);
  perform _impact_tests.assess('a8', s, c, 'advance', t + interval '8 hours');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-10-r2', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '2 days');
  perform _impact_tests.hist(l, 2, 'imp-stage-10-r2', 'R2', t + interval '2 days', null);

  -- A9: re-screened (cycle 1 Reject, cycle 2 Select: the newest wins), moved to
  -- TA Screen and back to the Christy stage (a backward move).
  t := timestamptz '2026-10-13 04:00:00+00';
  c := _impact_tests.cand('a9', role_a, i2);
  l := _impact_tests.link('a9', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a9-1', l, c, role_a, t + interval '8 hours', true, true, 1, true);
  perform _impact_tests.assess('a9-1', s, c, 'reject', t + interval '9 hours');
  s2 := _impact_tests.phone('a9-2', l, c, role_a, t + interval '3 days 1 hour', true, true, 2, false);
  perform _impact_tests.assess('a9-2', s2, c, 'advance', t + interval '3 days 2 hours');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-05-christy', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '2 days');
  perform _impact_tests.hist(l, 2, 'imp-stage-06-ta', 'TA Screen', t + interval '2 days', t + interval '3 days');
  perform _impact_tests.hist(l, 3, 'imp-stage-05-christy', 'Hello Christy', t + interval '3 days', null);

  -- A10: Borderline, R1, then archived (the Archived stage sits after Offer and must not count).
  t := timestamptz '2026-10-01 04:00:00+00';
  c := _impact_tests.cand('a10', role_a, i1);
  l := _impact_tests.link('a10', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a10', l, c, role_a, t + interval '9 hours', true, true);
  perform _impact_tests.assess('a10', s, c, 'hold', t + interval '10 hours');
  perform _impact_tests.progress(l, 'Archived', 'imp-stage-17-archived', timestamptz '2026-11-10 05:00:00+00',
                                 'imp-reason-filled', 'Other', t + interval '5 days');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '2 days');
  perform _impact_tests.hist(l, 2, 'imp-stage-09-r1', 'R1', t + interval '2 days', t + interval '5 days');
  perform _impact_tests.hist(l, 3, 'imp-stage-17-archived', 'Archived', t + interval '5 days', null);

  -- A11: Select, transferred to another job, into a stage HELLO's catalogue does not know.
  t := timestamptz '2026-10-02 04:00:00+00';
  c := _impact_tests.cand('a11', role_a, i2);
  l := _impact_tests.link('a11', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a11', l, c, role_a, t + interval '10 hours', true, true);
  perform _impact_tests.assess('a11', s, c, 'advance', t + interval '11 hours');
  perform _impact_tests.progress(l, 'Active', 'imp-other-stage', timestamptz '2026-11-10 05:00:00+00', p_job => 'imp-job-other');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '2 days');
  perform _impact_tests.hist(l, 2, 'imp-other-stage', 'Other team screen', t + interval '2 days', null);

  -- A12 and B1: ONE person on two jobs. A12 is a Reject; B1 (newer) a Select.
  x := _impact_tests.cand('ax', role_a, i1);
  t := timestamptz '2026-10-07 04:00:00+00';
  l := _impact_tests.link('a12', map_a, x, t + interval '5 minutes');
  s := _impact_tests.phone('a12', l, x, role_a, t + interval '11 hours', true, true);
  perform _impact_tests.assess('a12', s, x, 'reject', t + interval '12 hours');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-05-christy', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, null);
  t := timestamptz '2026-10-08 04:00:00+00';
  l := _impact_tests.link('b1', map_b, x, t + interval '5 minutes');
  s := _impact_tests.phone('b1', l, x, role_b, t + interval '13 hours', true, true);
  perform _impact_tests.assess('b1', s, x, 'advance', t + interval '14 hours');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-09-r1', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '1 day');
  perform _impact_tests.hist(l, 2, 'imp-stage-09-r1', 'R1', t + interval '1 day', null);

  -- A13 / A14: the IST week edge, from the import time (no history read).
  -- 2026-11-01 18:29 UTC = Sunday 23:59 IST (week of 26 Oct);
  -- 2026-11-01 18:31 UTC = Monday 00:01 IST (week of 2 Nov).
  c := _impact_tests.cand('a13', role_a, i1);
  perform _impact_tests.link('a13', map_a, c, timestamptz '2026-11-01 18:29:00+00');
  c := _impact_tests.cand('a14', role_a, i1);
  perform _impact_tests.link('a14', map_a, c, timestamptz '2026-11-01 18:31:00+00');

  -- A15: a restriction request is pending: never counted. A16: erased: never counted.
  c := _impact_tests.cand('a15', role_a, i1);
  l := _impact_tests.link('a15', map_a, c, timestamptz '2026-10-15 04:00:00+00');
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (c, 'restrict', 'pending', admin);
  l := _impact_tests.link('a16', map_a, null, timestamptz '2026-10-15 05:00:00+00');
  update screening_v2.ashby_application_links set terminal_state = 'deleted', terminal_reason = 'subject_erasure' where id = l;

  -- Z1 and Z1B: one person, erased. Z1 was ALREADY terminal (withdrawn in Ashby
  -- before Christy called) and Ashby has been read for it; Z1B is the same
  -- person's live application on job B. lib/dsar.ts terminates only the live
  -- link, lists EVERY link of the person, then deletes the candidate: the
  -- request row goes with the candidate (ON DELETE CASCADE) and both links lose
  -- their candidate_id, so nothing but the list says Z1 is an erased subject's.
  t := timestamptz '2026-10-16 04:00:00+00';
  c := _impact_tests.cand('z1', role_a, i1);
  l := _impact_tests.link('z1', map_a, c, t + interval '5 minutes');
  update screening_v2.ashby_application_links
     set terminal_state = 'withdrawn', terminal_reason = 'ashby_application_archived' where id = l;
  perform _impact_tests.progress(l, 'Archived', 'imp-stage-17-archived', timestamptz '2026-11-10 05:00:00+00',
                                 'imp-reason-withdrew', 'RejectedByCandidate', t + interval '1 day');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '1 day');
  perform _impact_tests.hist(l, 2, 'imp-stage-17-archived', 'Archived', t + interval '1 day', null);
  l := _impact_tests.link('z1b', map_b, c, t + interval '1 hour');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-05-christy', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t + interval '1 hour', null);
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (c, 'delete', 'pending', admin);
  -- lib/dsar.ts's order: terminate the live links, list every link, delete the candidate.
  update screening_v2.ashby_application_links set terminal_state = 'deleted', terminal_reason = 'subject_erasure'
   where candidate_id = c and terminal_state is null;
  r := screening_v2.mark_ashby_application_links_erased(c);
  if r is distinct from '{"status": "ok", "listed": 2, "added": 2}'::jsonb then
    raise exception 'erasure list refused: %', r;
  end if;
  delete from screening_v2.candidates where id = c;

  -- A17: an appeal-blocked Select, still in the Christy stage.
  t := timestamptz '2026-10-09 04:00:00+00';
  c := _impact_tests.cand('a17', role_a, i1);
  update screening_v2.candidates set decision_use_blocked_at = timestamptz '2026-10-20 00:00:00+00' where id = c;
  l := _impact_tests.link('a17', map_a, c, t + interval '5 minutes');
  s := _impact_tests.phone('a17', l, c, role_a, t + interval '12 hours', true, true);
  perform _impact_tests.assess('a17', s, c, 'advance', t + interval '13 hours');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-05-christy', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, null);

  -- A18: archived from the Christy stage with no reason, never called.
  t := timestamptz '2026-10-03 04:00:00+00';
  c := _impact_tests.cand('a18', role_a, i2);
  l := _impact_tests.link('a18', map_a, c, t + interval '5 minutes');
  perform _impact_tests.progress(l, 'Archived', 'imp-stage-17-archived', timestamptz '2026-11-10 05:00:00+00',
                                 null, null, t + interval '1 day');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, t + interval '1 day');
  perform _impact_tests.hist(l, 2, 'imp-stage-17-archived', 'Archived', t + interval '1 day', null);

  -- browser_primary (mapping C): C1 started and consented on its own session; C2 started,
  -- no consent; C3 consented, never started; C4 started, consent bound to another session.
  t := timestamptz '2026-10-10 04:00:00+00';
  c := _impact_tests.cand('c1', role_c, i2);
  s := _impact_tests.browser_session('c1', c, role_c, t + interval '14 hours');
  l := _impact_tests.link('c1', map_c, c, t + interval '5 minutes', s);
  perform _impact_tests.consent('c1', c, s, t + interval '13 hours 59 minutes');
  perform _impact_tests.assess('c1', s, c, 'advance', t + interval '15 hours', p_source => 'browser');
  perform _impact_tests.progress(l, 'Active', 'imp-stage-05-christy', timestamptz '2026-11-10 05:00:00+00');
  perform _impact_tests.hist(l, 1, 'imp-stage-05-christy', 'Hello Christy', t, null);
  t := timestamptz '2026-10-11 04:00:00+00';
  c := _impact_tests.cand('c2', role_c, i2);
  s := _impact_tests.browser_session('c2', c, role_c, t + interval '15 hours');
  perform _impact_tests.link('c2', map_c, c, t, s);
  c := _impact_tests.cand('c3', role_c, i2);
  s := _impact_tests.browser_session('c3', c, role_c, null);
  perform _impact_tests.link('c3', map_c, c, t + interval '3 hours', s);
  perform _impact_tests.consent('c3', c, s, t + interval '4 hours');
  t := timestamptz '2026-10-11 05:00:00+00';
  c := _impact_tests.cand('c4', role_c, i2);
  s := _impact_tests.browser_session('c4', c, role_c, t + interval '16 hours');
  perform _impact_tests.link('c4', map_c, c, t, s);
  perform _impact_tests.consent('c4', c, _impact_tests.id('sess:some-other-session'), t + interval '15 hours');

  -- D1: archived mapping, the default: never counted. E1: excluded: never counted.
  c := _impact_tests.cand('d1', role_d, i1);
  perform _impact_tests.link('d1', map_d, c, timestamptz '2026-10-05 04:00:00+00');
  c := _impact_tests.cand('e1', role_e, i1);
  perform _impact_tests.link('e1', map_e, c, timestamptz '2026-10-05 04:00:00+00');
  -- F1: an archived mapping an admin chose to keep: counted.
  c := _impact_tests.cand('f1', role_f, i1);
  perform _impact_tests.link('f1', map_f, c, timestamptz '2026-10-15 04:00:00+00');
end $$;

-- ═══ G0 the migration alone is dark ════════════════════════════════════
do $$
declare
  v text;
begin
  perform _impact_tests.ok('G0 armed() is none after the migration', screening_v2.impact_facts_armed() = 'none');
  select string_agg(c.relname || '.' || t.tgname, ', ') into v
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'screening_v2'
    join pg_proc p on p.oid = t.tgfoid
   where p.proname like 'impact\_facts\_%' or t.tgname like 'trg\_impact\_%';
  perform _impact_tests.ok('G0 no trigger anywhere calls an impact function, none carries its name', v is null, coalesce(v, ''));
  perform _impact_tests.ok('G0 the refresh indexes do not exist yet',
    to_regclass('screening_v2.idx_phone_engagements_session_id') is null
    and to_regclass('screening_v2.idx_assessments_session_id') is null);
  select string_agg(i.indexrelid::regclass::text, ', ') into v
    from pg_index i
   where i.indrelid in (select ('screening_v2.' || table_name)::regclass from screening_v2.impact_facts_sources())
     and (i.indexrelid::regclass::text like '%impact\_facts%'
          or i.indexrelid::regclass::text in ('screening_v2.idx_phone_engagements_session_id', 'screening_v2.idx_assessments_session_id'));
  perform _impact_tests.ok('G0 no impact index on any watched table', v is null, coalesce(v, ''));
  perform _impact_tests.ok('G0 the two tables start empty', _impact_tests.all_marks() = 0
    and not exists (select 1 from screening_v2.impact_application_facts));
  update screening_v2.phone_call_attempts set lease_expires_at = now() where false;
  perform _impact_tests.ok('G0 a zero-row update writes nothing', _impact_tests.all_marks() = 0);
end;
$$;

-- ═══ G1 catalog posture ════════════════════════════════════════════════
do $$
declare
  t text;
  r text;
  f record;
  granted text[] := array['impact_facts_armed', 'impact_facts_arm', 'impact_facts_disarm', 'impact_facts_claim',
                          'impact_facts_apply', 'impact_facts_health', 'impact_facts_compare', 'impact_facts_mark_drift',
                          'impact_facts_mark_all', 'impact_application_rows_v2', 'impact_summary_v2', 'impact_candidates_v2'];
begin
  foreach t in array array['impact_application_facts', 'impact_application_dirty'] loop
    perform _impact_tests.ok('G1 ' || t || ' has row level security',
      (select relrowsecurity from pg_class where oid = ('screening_v2.' || t)::regclass));
    perform _impact_tests.ok('G1 ' || t || ' has no policy',
      not exists (select 1 from pg_policies where schemaname = 'screening_v2' and tablename = t));
    foreach r in array array['anon', 'authenticated'] loop
      perform _impact_tests.ok('G1 ' || r || ' has no privilege on ' || t,
        not has_table_privilege(r, 'screening_v2.' || t, 'select, insert, update, delete, truncate, references, trigger'));
    end loop;
    perform _impact_tests.ok('G1 service_role may select ' || t,
      has_table_privilege('service_role', 'screening_v2.' || t, 'select'));
    perform _impact_tests.ok('G1 service_role cannot write ' || t,
      not has_table_privilege('service_role', 'screening_v2.' || t, 'insert, update, delete, truncate'));
  end loop;

  for f in
    select p.oid, p.proname, p.prosecdef, p.proconfig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and (p.proname like 'impact\_facts\_%' or p.proname = 'impact_application_compute'
            or p.proname in ('impact_application_rows_v2', 'impact_summary_v2', 'impact_candidates_v2'))
  loop
    perform _impact_tests.ok('G1 ' || f.proname || ' runs as its owner', f.prosecdef);
    perform _impact_tests.ok('G1 ' || f.proname || ' pins its search_path',
      exists (select 1 from unnest(f.proconfig) c where c like 'search_path=%'));
    foreach r in array array['anon', 'authenticated'] loop
      perform _impact_tests.ok('G1 ' || r || ' cannot execute ' || f.proname,
        not has_function_privilege(r, f.oid, 'execute'));
    end loop;
    -- A NULL acl is the default, which grants PUBLIC: it must have been revoked.
    perform _impact_tests.ok('G1 PUBLIC cannot execute ' || f.proname,
      (select proacl from pg_proc where oid = f.oid) is not null
      and not exists (select 1 from aclexplode((select proacl from pg_proc where oid = f.oid)) a where a.grantee = 0));
    perform _impact_tests.ok('G1 service_role ' || case when f.proname = any(granted) then 'may' else 'may not' end
        || ' execute ' || f.proname,
      has_function_privilege('service_role', f.oid, 'execute') = (f.proname = any(granted)));
  end loop;
  perform _impact_tests.ok('G1 one trigger function per watched table',
    (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and p.proname like 'impact\_facts\_dirty\_%')
    = (select count(*) from screening_v2.impact_facts_sources()));
  perform _impact_tests.ok('G1 the v2 summary and list are STABLE, read-only',
    (select bool_and(provolatile = 's') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and p.proname in ('impact_application_rows_v2', 'impact_summary_v2', 'impact_candidates_v2')));
  perform _impact_tests.ok('G1 the mark functions give up a lock after 100 ms (a caught warning, never a waiting writer)',
    (select bool_and('lock_timeout=100ms' = any(proconfig)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and p.proname in ('impact_facts_mark_ids', 'impact_facts_mark_keys')));
end;
$$;

-- ═══ G2 the facts table has the view's columns ═════════════════════════
do $$
declare
  v_view text;
  v_facts text;
begin
  select string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' order by a.attnum) into v_view
    from pg_attribute a where a.attrelid = 'screening_v2.v_ashby_application_impact'::regclass and a.attnum > 0 and not a.attisdropped;
  select string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' order by a.attnum) into v_facts
    from pg_attribute a where a.attrelid = 'screening_v2.impact_application_facts'::regclass and a.attnum > 0 and not a.attisdropped;
  perform _impact_tests.ok('G2 the facts columns are the view''s: names, order and types', v_view = v_facts,
    'view: ' || v_view || ' / facts: ' || v_facts);
  perform _impact_tests.ok('G2 53 columns', (select count(*) from pg_attribute a
    where a.attrelid = 'screening_v2.impact_application_facts'::regclass and a.attnum > 0 and not a.attisdropped) = 53);
  perform _impact_tests.ok('G2 the key is application_link_id',
    (select pg_get_constraintdef(c.oid) from pg_constraint c
      where c.conrelid = 'screening_v2.impact_application_facts'::regclass and c.contype = 'p') = 'PRIMARY KEY (application_link_id)');
end;
$$;

-- ═══ G3 arm, and trigger coverage from the view's own dependencies ═════
do $$
declare
  v_missing text;
  v_unwatched text;
  v_stale text;
  v_badtrg text;
  v_views text;
  v_pca text[];
  r jsonb;
begin
  perform _impact_tests.ok('G3 building the fixture unarmed wrote no mark', _impact_tests.all_marks() = 0);

  create temporary table _impf_deps on commit drop as
  select distinct c.relname::text as table_name, c.relkind, a.attname::text as column_name
    from pg_rewrite rw
    join pg_depend d on d.classid = 'pg_rewrite'::regclass and d.objid = rw.oid and d.refclassid = 'pg_class'::regclass
    join pg_class c on c.oid = d.refobjid
    left join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid and d.refobjsubid > 0
   where rw.ev_class = 'screening_v2.v_ashby_application_impact'::regclass
     and d.refobjid <> 'screening_v2.v_ashby_application_impact'::regclass;

  select string_agg(distinct table_name, ', ') into v_views from _impf_deps where relkind <> 'r';
  perform _impact_tests.ok('G3 the view reads tables only (a nested view or function needs this test extended)',
    v_views is null, coalesce(v_views, ''));
  select string_agg(distinct d.table_name, ', ') into v_missing
    from _impf_deps d where not exists (select 1 from screening_v2.impact_facts_sources() s where s.table_name = d.table_name);
  perform _impact_tests.ok('G3 every table the view reads is watched', v_missing is null, coalesce(v_missing, ''));
  select string_agg(d.table_name || '.' || d.column_name, ', ') into v_unwatched
    from _impf_deps d join screening_v2.impact_facts_sources() s on s.table_name = d.table_name
   where d.column_name is not null and not (d.column_name = any(s.watched)) and d.column_name <> s.key_column;
  perform _impact_tests.ok('G3 every column the view reads is watched', v_unwatched is null, coalesce(v_unwatched, ''));
  select string_agg(s.table_name, ', ') into v_stale
    from screening_v2.impact_facts_sources() s where not exists (select 1 from _impf_deps d where d.table_name = s.table_name);
  perform _impact_tests.ok('G3 every watched table is read by the view', v_stale is null, coalesce(v_stale, ''));
  perform _impact_tests.ok('G3 sixteen tables', (select count(*) from screening_v2.impact_facts_sources()) = 16
    and (select count(distinct table_name) from _impf_deps) = 16);

  select array_agg(t.tgname::text order by t.tgname) into v_pca
    from pg_trigger t where t.tgrelid = 'screening_v2.phone_call_attempts'::regclass and not t.tgisinternal;

  -- ARM.
  r := screening_v2.impact_facts_arm();
  perform _impact_tests.ok('G3 arm creates 48 triggers and marks every application',
    r->>'status' = 'armed' and (r->>'triggers_created')::integer = 48
    and (r->>'marked')::integer = (select count(*) from screening_v2.ashby_application_links)
    and _impact_tests.all_marks() = (select count(*) from screening_v2.ashby_application_links), r::text);
  perform _impact_tests.ok('G3 armed() is all', screening_v2.impact_facts_armed() = 'all');
  perform _impact_tests.ok('G3 arm created the two refresh indexes',
    to_regclass('screening_v2.idx_phone_engagements_session_id') is not null
    and to_regclass('screening_v2.idx_assessments_session_id') is not null);

  -- Exactly three triggers per table, at the level the list says, calling the table's own function.
  select string_agg(s.table_name, ', ') into v_badtrg
    from screening_v2.impact_facts_sources() s
   where (select array_agg(t.tgname::text || ':' || (t.tgtype & 1)::text || ':' || coalesce(t.tgoldtable::text, '-')
                           || ':' || coalesce(t.tgnewtable::text, '-') || ':' || (t.tgqual is not null)::text
                           || ':' || t.tgfoid::regproc::text order by t.tgname)
            from pg_trigger t
           where t.tgrelid = ('screening_v2.' || s.table_name)::regclass and t.tgname like 'trg\_impact\_facts\_%')
         is distinct from (case when s.row_level then array[
           'trg_impact_facts_dirty_del:1:-:-:false:screening_v2.impact_facts_dirty_' || s.table_name,
           'trg_impact_facts_dirty_ins:1:-:-:false:screening_v2.impact_facts_dirty_' || s.table_name,
           'trg_impact_facts_dirty_upd:1:-:-:true:screening_v2.impact_facts_dirty_' || s.table_name]
         else array[
           'trg_impact_facts_dirty_del:0:impact_old:-:false:screening_v2.impact_facts_dirty_' || s.table_name,
           'trg_impact_facts_dirty_ins:0:-:impact_new:false:screening_v2.impact_facts_dirty_' || s.table_name,
           'trg_impact_facts_dirty_upd:0:impact_old:impact_new:false:screening_v2.impact_facts_dirty_' || s.table_name] end);
  perform _impact_tests.ok('G3 each watched table carries exactly its three triggers, row or statement as listed',
    v_badtrg is null, coalesce(v_badtrg, ''));
  perform _impact_tests.ok('G3 the six hot tables (and the other live per-application tables) are per ROW',
    (select bool_and(row_level) from screening_v2.impact_facts_sources()
      where table_name in ('phone_call_attempts', 'phone_engagements', 'call_sessions', 'candidates', 'assessments',
                           'ashby_application_progress')));
  -- The phone_call_attempts pin (phone_0125_assert.sql pins the UNARMED set): armed, it is exactly that
  -- set plus the three marks, and the UPDATE mark does not watch room_name (the 0125 backfill premise).
  perform _impact_tests.ok('G3 armed phone_call_attempts: its unarmed triggers plus exactly the three marks',
    (select array_agg(t.tgname::text order by t.tgname) from pg_trigger t
      where t.tgrelid = 'screening_v2.phone_call_attempts'::regclass and not t.tgisinternal)
    = (select array_agg(x order by x) from unnest(v_pca || array['trg_impact_facts_dirty_del', 'trg_impact_facts_dirty_ins',
                                                                  'trg_impact_facts_dirty_upd']) x));
  perform _impact_tests.ok('G3 the attempts UPDATE mark does not watch room_name',
    position('room_name' in (select pg_get_triggerdef(t.oid) from pg_trigger t
                               where t.tgrelid = 'screening_v2.phone_call_attempts'::regclass
                                 and t.tgname = 'trg_impact_facts_dirty_upd')) = 0);
  perform _impact_tests.ok('G3 phone_review_marks carries no impact trigger (0171: no trigger guards a mark)',
    not exists (select 1 from pg_trigger t where t.tgrelid = 'screening_v2.phone_review_marks'::regclass
                  and t.tgname like 'trg\_impact\_%'));
  perform _impact_tests.ok('G3 the view does not read the review marks',
    not exists (select 1 from _impf_deps where table_name = 'phone_review_marks'));

  r := screening_v2.impact_facts_arm();
  perform _impact_tests.ok('G3 arming again writes nothing',
    r = '{"status": "already_armed", "triggers_created": 0, "marked": 0}'::jsonb, r::text);
end;
$$;

-- ═══ G4 the fixture, stored ════════════════════════════════════════════
do $$
declare
  n integer;
  r jsonb;
begin
  n := _impact_tests.drain();
  perform _impact_tests.ok('G4 the drain claimed every mark', n > 0 and _impact_tests.all_marks() = 0, n::text);
  perform _impact_tests.same('G4 after the drain the facts are the view');
  perform _impact_tests.ok('G4 every fixture application is stored',
    (select count(*) from screening_v2.impact_application_facts f
      where f.application_link_id in (select l.id from screening_v2.ashby_application_links l
                                       where l.external_application_id like 'imp-app-%'))
    = (select count(*) from screening_v2.v_ashby_application_impact v
        join screening_v2.ashby_application_links l on l.id = v.application_link_id
       where l.external_application_id like 'imp-app-%'));
  perform _impact_tests.ok('G4 erased and restricted applications are not stored',
    not exists (select 1 from screening_v2.impact_application_facts
                 where application_link_id in (_impact_tests.id('link:a15'), _impact_tests.id('link:a16'),
                                               _impact_tests.id('link:z1'), _impact_tests.id('link:z1b'))));
  -- An idle claim: nothing claimed, nothing written.
  r := screening_v2.impact_facts_claim(200, 60, 200);
  perform _impact_tests.ok('G4 an idle claim claims and writes nothing',
    r->>'token' is null and (r->>'marks')::integer = 0 and (r->>'expired')::integer = 0
    and not (r->>'busy')::boolean, r::text);
  -- Recomputing everything changes nothing: no row is rewritten.
  r := screening_v2.impact_facts_mark_all();
  n := 0;
  loop
    r := _impact_tests.pass();
    exit when r->>'token' is null;
    n := n + (r->>'written')::integer + (r->>'removed')::integer;
  end loop;
  perform _impact_tests.ok('G4 recomputing unchanged applications writes no row', n = 0, n::text);
end;
$$;

-- ═══ G5 parity over every range and parameter the page offers ══════════
select _impact_tests.parity('G5 v2 = v1 on the fixture', true);

-- ═══ G6 every source table ═════════════════════════════════════════════
do $$
declare
  l_a1 uuid := _impact_tests.id('link:a1');
  l_a3 uuid := _impact_tests.id('link:a3');
  l_a6 uuid := _impact_tests.id('link:a6');
  l_a8 uuid := _impact_tests.id('link:a8');
  l_a9 uuid := _impact_tests.id('link:a9');
  l_a10 uuid := _impact_tests.id('link:a10');
  l_a12 uuid := _impact_tests.id('link:a12');
  l_c3 uuid := _impact_tests.id('link:c3');
  c_a4 uuid := _impact_tests.id('cand:a4');
  c_a8 uuid := _impact_tests.id('cand:a8');
  c_a10 uuid := _impact_tests.id('cand:a10');
  c_c2 uuid := _impact_tests.id('cand:c2');
  map_b uuid := _impact_tests.id('map:b');
  map_c uuid := _impact_tests.id('map:c');
  s uuid;
begin
  perform _impact_tests.ok('G6 start clean', _impact_tests.all_marks() = 0);

  -- ashby_application_progress (per row)
  update screening_v2.ashby_application_progress set attempts = attempts + 1 where application_link_id = l_a3;
  update screening_v2.ashby_application_progress set attempts = attempts + 1 where false;
  perform _impact_tests.ok('G6 progress: an unread column or no row marks nothing', _impact_tests.all_marks() = 0);
  update screening_v2.ashby_application_progress
     set status = 'Archived', archived_at = timestamptz '2026-11-05 00:00:00+00',
         archive_reason_id = 'imp-reason-fit', archive_reason_type = 'RejectedByOrg', current_stage_id = 'imp-stage-17-archived'
   where application_link_id = l_a3;
  perform _impact_tests.ok('G6 progress: an archive marks its link once', _impact_tests.marks('link', l_a3) = 1
    and _impact_tests.all_marks() = 1);
  update screening_v2.ashby_application_progress set next_check_at = next_check_at + interval '1 hour'
   where application_link_id = l_a3;
  perform _impact_tests.ok('G6 a key that holds a free mark gets no second one (next_check_at is watched)',
    _impact_tests.marks('link', l_a3) = 1 and _impact_tests.all_marks() = 1);
  perform _impact_tests.drain();

  -- ashby_application_stage_intervals (per row)
  update screening_v2.ashby_application_stage_intervals set last_seen_at = now() where application_link_id = l_a12;
  perform _impact_tests.ok('G6 intervals: last_seen_at marks nothing', _impact_tests.all_marks() = 0);
  update screening_v2.ashby_application_stage_intervals set gone_at = now() where application_link_id = l_a12;
  perform _impact_tests.ok('G6 intervals: gone_at marks the link', _impact_tests.marks('link', l_a12) = 1
    and _impact_tests.all_marks() = 1);
  delete from screening_v2.ashby_application_stage_intervals where application_link_id = l_a8 and stage_id = 'imp-stage-10-r2';
  perform _impact_tests.ok('G6 intervals: a delete marks the link', _impact_tests.marks('link', l_a8) = 1);
  perform _impact_tests.drain();

  -- ashby_application_links (per row)
  update screening_v2.ashby_application_links set profile_checked_at = now() where id = l_a6;
  perform _impact_tests.ok('G6 links: an unread column marks nothing', _impact_tests.all_marks() = 0);
  update screening_v2.ashby_application_links set terminal_state = 'deleted', terminal_reason = 'subject_erasure' where id = l_a6;
  perform _impact_tests.ok('G6 links: an erasure termination marks the link', _impact_tests.marks('link', l_a6) = 1);
  perform _impact_tests.drain();
  perform _impact_tests.ok('G6 links: an erased application''s facts row is gone after the refresh',
    not exists (select 1 from screening_v2.impact_application_facts where application_link_id = l_a6));

  -- ashby_job_mappings and ashby_impact_exclusions (per statement)
  update screening_v2.ashby_job_mappings set label = 'Relabelled' where id = map_b;
  perform _impact_tests.ok('G6 mappings: a label marks nothing (read live by the summary)', _impact_tests.all_marks() = 0);
  update screening_v2.ashby_job_mappings set archived_at = timestamptz '2026-11-01 00:00:00+00' where id = map_b;
  perform _impact_tests.ok('G6 mappings: an archive marks the mapping', _impact_tests.marks('mapping', map_b) = 1);
  insert into screening_v2.ashby_impact_exclusions (job_mapping_id, excluded) values (map_c, true);
  perform _impact_tests.ok('G6 exclusions: a new exclusion marks the mapping', _impact_tests.marks('mapping', map_c) = 1);
  perform _impact_tests.drain();
  perform _impact_tests.ok('G6 mappings: every link of the mapping was recomputed',
    not exists (select 1 from screening_v2.impact_application_facts where job_mapping_id in (map_b, map_c) and in_impact));

  -- ashby_erased_application_links (per statement)
  insert into screening_v2.ashby_erased_application_links (application_link_id) values (l_a9);
  perform _impact_tests.ok('G6 erased: listing a link marks it', _impact_tests.marks('link', l_a9) = 1);

  -- data_subject_requests (per statement)
  insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
  values (c_a10, 'restrict', 'pending', _impact_tests.id('user:admin'));
  perform _impact_tests.ok('G6 requests: a restriction marks the candidate', _impact_tests.marks('candidate', c_a10) = 1);

  -- ashby_stage_catalog and ashby_archive_reasons (per statement)
  update screening_v2.ashby_stage_catalog set last_seen_at = now() where stage_id = 'imp-stage-09-r1';
  update screening_v2.ashby_archive_reasons set last_seen_at = now() where reason_id = 'imp-reason-filled';
  perform _impact_tests.ok('G6 catalogue and reasons: a re-seen row marks nothing',
    _impact_tests.key_marks('stage', 'imp-stage-09-r1') = 0 and _impact_tests.key_marks('reason', 'imp-reason-filled') = 0);
  update screening_v2.ashby_stage_catalog set title = 'R1 Interview' where stage_id = 'imp-stage-09-r1';
  update screening_v2.ashby_archive_reasons set text = 'Role filled' where reason_id = 'imp-reason-filled';
  perform _impact_tests.ok('G6 catalogue and reasons: a new title or text marks the key',
    _impact_tests.key_marks('stage', 'imp-stage-09-r1') = 1 and _impact_tests.key_marks('reason', 'imp-reason-filled') = 1);

  -- candidates (per row)
  update screening_v2.candidates set name = name || ' renamed' where id = c_a8;
  perform _impact_tests.ok('G6 candidates: a name marks nothing', _impact_tests.marks('candidate', c_a8) = 0);
  update screening_v2.candidates set decision_use_blocked_at = timestamptz '2026-11-05 00:00:00+00' where id = c_a8;
  perform _impact_tests.ok('G6 candidates: an appeal block marks the candidate', _impact_tests.marks('candidate', c_a8) = 1);
  perform _impact_tests.drain();
  perform _impact_tests.same('G6 configuration, erasure, restriction, catalogue, reasons and blocks: stored = view');
  perform _impact_tests.ok('G6 erased and restricted applicants: their facts rows are gone after the refresh',
    not exists (select 1 from screening_v2.impact_application_facts where application_link_id in (l_a9, l_a10)));

  -- phone: a second, finished cycle on A4 (call_sessions, phone_engagements, phone_call_attempts,
  -- phone_session_plans), then its assessment.
  s := _impact_tests.phone('a4-2', _impact_tests.id('link:a4'), c_a4, _impact_tests.id('role:a'),
                           timestamptz '2026-10-25 04:00:00+00', true, true, 2, true);
  perform _impact_tests.ok('G6 phone cycle: the session, the link and the engagement are marked',
    _impact_tests.marks('session', s) = 1 and _impact_tests.marks('link', _impact_tests.id('link:a4')) = 1
    and _impact_tests.marks('engagement', _impact_tests.id('eng:a4-2')) = 1);
  perform _impact_tests.assess('a4-2', s, c_a4, 'advance', timestamptz '2026-10-25 06:00:00+00');
  perform _impact_tests.drain();
  update screening_v2.assessments set summary = 'edited' where id = _impact_tests.id('asmt:a4-2');
  update screening_v2.phone_call_attempts set lease_expires_at = now() where engagement_id = _impact_tests.id('eng:a5');
  update screening_v2.phone_call_attempts set room_name = 'impf-room' where engagement_id = _impact_tests.id('eng:a5');
  update screening_v2.phone_call_attempts set lease_expires_at = now() where false;
  update screening_v2.call_sessions set updated_at = now() where id = _impact_tests.id('sess:a5');
  update screening_v2.phone_engagements set updated_at = now() where id = _impact_tests.id('eng:a5');
  perform _impact_tests.ok('G6 assessments, attempts (lease, room_name, no row), sessions, engagements: unread columns mark nothing',
    _impact_tests.all_marks() = 0);
  update screening_v2.phone_call_attempts set admitted_at = admitted_at - interval '1 minute'
   where engagement_id = _impact_tests.id('eng:a5');
  perform _impact_tests.ok('G6 attempts: an admission time marks the engagement',
    _impact_tests.marks('engagement', _impact_tests.id('eng:a5')) = 1);
  delete from screening_v2.assessments where id = _impact_tests.id('asmt:a3');
  perform _impact_tests.ok('G6 assessments: a delete marks the session', _impact_tests.marks('session', _impact_tests.id('sess:a3')) = 1);

  -- browser: C3 joins its session; C2 consents on its own.
  update screening_v2.call_sessions set status = 'waiting', waiting_at = timestamptz '2026-10-11 09:00:00+00'
   where id = _impact_tests.id('sess:c3');
  perform _impact_tests.ok('G6 sessions: joining marks the session', _impact_tests.marks('session', _impact_tests.id('sess:c3')) = 1);
  perform _impact_tests.consent('c2', c_c2, _impact_tests.id('sess:c2'), timestamptz '2026-10-11 18:00:00+00');
  perform _impact_tests.ok('G6 consent: a consent marks the candidate', _impact_tests.marks('candidate', c_c2) = 1);
  perform _impact_tests.drain();
  perform _impact_tests.same('G6 phone, browser, consent and assessment changes: stored = view');
  perform _impact_tests.ok('G6 the joined browser session is now connected in the facts',
    (select connected from screening_v2.impact_application_facts where application_link_id = l_c3));
  perform _impact_tests.ok('G6 the re-screen verdict is the newest one',
    (select verdict from screening_v2.impact_application_facts where application_link_id = _impact_tests.id('link:a4')) = 'select');
  perform _impact_tests.ok('G6 the unchanged A1 kept its stored row',
    exists (select 1 from screening_v2.impact_application_facts where application_link_id = l_a1));
end;
$$;

select _impact_tests.parity('G6 v2 = v1 after every change', false);

-- ═══ G7 a failing mark never fails the source write ════════════════════
alter table screening_v2.impact_application_dirty rename to impact_application_dirty_away;
do $$
begin
  update screening_v2.ashby_application_progress set check_error_code = 'g7_probe'
   where application_link_id = _impact_tests.id('link:a2');
  update screening_v2.ashby_job_mappings set screening_mode = screening_mode where id = _impact_tests.id('map:a');
  perform _impact_tests.ok('G7 the source writes went through while the mark failed (row and statement triggers)',
    (select check_error_code from screening_v2.ashby_application_progress
      where application_link_id = _impact_tests.id('link:a2')) = 'g7_probe');
end;
$$;
alter table screening_v2.impact_application_dirty_away rename to impact_application_dirty;
do $$
declare
  r jsonb;
begin
  perform _impact_tests.ok('G7 the failed mark left nothing behind', _impact_tests.all_marks() = 0);
  r := screening_v2.impact_facts_compare();
  perform _impact_tests.ok('G7 compare finds the miss, by column name only',
    (r->>'mismatched_rows')::integer = 1 and r->'columns' = '{"check_error_code": 1}'::jsonb
    and (r->>'missing')::integer = 0 and (r->>'extra')::integer = 0, r::text);
  perform _impact_tests.ok('G7 compare carries no id and no value',
    position(_impact_tests.id('link:a2')::text in r::text) = 0 and position('g7_probe' in r::text) = 0);
  r := screening_v2.impact_facts_mark_drift(10000);
  perform _impact_tests.ok('G7 mark_drift marks exactly the drifted link',
    r = '{"status": "ok", "drifted": 1, "marked": 1}'::jsonb and _impact_tests.marks('link', _impact_tests.id('link:a2')) = 1, r::text);
  perform _impact_tests.drain();
  perform _impact_tests.same('G7 the drain repaired it');
  r := screening_v2.impact_facts_mark_drift(10000);
  perform _impact_tests.ok('G7 mark_drift on a consistent store writes nothing',
    (r->>'drifted')::integer = 0 and _impact_tests.all_marks() = 0, r::text);
  update screening_v2.impact_application_facts set score = 1 where application_link_id = _impact_tests.id('link:a1');
  insert into screening_v2.impact_application_facts (application_link_id) values (_impact_tests.id('link:ghost'));
  r := screening_v2.impact_facts_compare();
  perform _impact_tests.ok('G7 compare counts a changed and an extra row',
    (r->>'mismatched_rows')::integer = 1 and (r->>'extra')::integer = 1 and r->'columns' = '{"score": 1}'::jsonb, r::text);
  r := screening_v2.impact_facts_mark_drift(1);
  perform _impact_tests.ok('G7 mark_drift is bounded: 2 drifted, 1 marked', r = '{"status": "ok", "drifted": 2, "marked": 1}'::jsonb, r::text);
  perform _impact_tests.ok('G7 then the rest', (screening_v2.impact_facts_mark_drift(10000)->>'marked')::integer = 1);
  perform _impact_tests.drain();
  perform _impact_tests.same('G7 the drain repaired both (the extra row is gone)');
end;
$$;

-- ═══ G8 claim and apply ════════════════════════════════════════════════
do $$
declare
  c jsonb;
  c2 jsonb;
  a jsonb;
  poison uuid := _impact_tests.id('link:a1');
  other uuid := _impact_tests.id('link:a11');
  n integer;
  passes integer := 0;
  v_links integer;
begin
  foreach n in array array[0, 5001] loop
    begin
      perform screening_v2.impact_facts_claim(n, 60, 200);
      raise exception 'IMPACT FACTS FAIL: max_links % accepted', n;
    exception when sqlstate '22023' then
      perform _impact_tests.ok('G8 max_links ' || n || ' is refused', true);
    end;
  end loop;

  -- Single-flight: while a claim is live, another claim is busy and does nothing.
  update screening_v2.ashby_application_progress set next_check_at = next_check_at + interval '2 hours'
   where application_link_id = other;
  c := screening_v2.impact_facts_claim(200, 60, 200);
  c2 := screening_v2.impact_facts_claim(200, 60, 200);
  perform _impact_tests.ok('G8 a second claim while one is live is busy, and nothing else', c2 = '{"busy": true}'::jsonb, c2::text);
  a := screening_v2.impact_facts_apply(gen_random_uuid());
  perform _impact_tests.ok('G8 apply with a token that holds no live claim writes nothing (lease_lost)',
    a->>'status' = 'lease_lost' and (a->>'written')::integer = 0, a::text);
  a := screening_v2.impact_facts_apply((c->>'token')::uuid);
  perform _impact_tests.ok('G8 the live claim applies', a->>'status' = 'ok' and (a->>'written')::integer = 1
    and not (a->>'pending')::boolean, a::text);
  a := screening_v2.impact_facts_apply((c->>'token')::uuid);
  perform _impact_tests.ok('G8 the same token cannot apply twice', a->>'status' = 'lease_lost', a::text);

  -- A claim whose lease ran out (a cancelled or timed-out apply leaves exactly this) is recorded as a
  -- failure by the next claim: backed off, not re-claimed at once, then claimed alone once due.
  update screening_v2.ashby_application_progress set next_check_at = next_check_at + interval '2 hours'
   where application_link_id = other;
  c := screening_v2.impact_facts_claim(200, 60, 200);
  update screening_v2.impact_application_dirty set claimed_until = clock_timestamp() - interval '1 second'
   where claim_token = (c->>'token')::uuid;
  c := screening_v2.impact_facts_claim(200, 60, 200);
  perform _impact_tests.ok('G8 an expired claim is recorded as a failure and not re-claimed at once',
    (c->>'expired')::integer = 1 and c->>'token' is null and (c->>'failed_before')::integer = 1
    and (select failures = 1 and retry_at > clock_timestamp() and claim_token is null
           from screening_v2.impact_application_dirty where ref_id = other), c::text);
  update screening_v2.ashby_application_progress set next_check_at = next_check_at + interval '1 hour'
   where application_link_id = _impact_tests.id('link:a12');
  perform _impact_tests.due();
  c := screening_v2.impact_facts_claim(200, 60, 200);
  perform _impact_tests.ok('G8 a mark that failed before is claimed ALONE, never with healthy ones',
    (c->>'retry')::boolean and (c->>'marks')::integer = 1
    and (select claim_token from screening_v2.impact_application_dirty where ref_id = other) = (c->>'token')::uuid, c::text);
  a := screening_v2.impact_facts_apply((c->>'token')::uuid);
  perform _impact_tests.ok('G8 and applied on its own', a->>'status' = 'ok', a::text);
  perform _impact_tests.drain();

  -- A poison application: its facts row cannot be rewritten (a constraint only this test adds).
  execute format('alter table screening_v2.impact_application_facts add constraint _impf_poison check (application_link_id <> %L) not valid', poison);
  update screening_v2.ashby_application_progress set next_check_at = next_check_at + interval '2 hours'
   where application_link_id in (poison, other);
  c := screening_v2.impact_facts_claim(200, 60, 200);
  a := screening_v2.impact_facts_apply((c->>'token')::uuid);
  perform _impact_tests.ok('G8 a failing batch backs its marks off (no single retries in the same transaction)',
    (c->>'marks')::integer = 2 and a->>'status' = 'failed' and (a->>'failed')::integer = 2 and (a->>'written')::integer = 0
    and (select count(*) from screening_v2.impact_application_dirty where failures = 1 and retry_at > clock_timestamp()) = 2, a::text);
  perform _impact_tests.due();
  n := 0;
  loop
    c := screening_v2.impact_facts_claim(200, 60, 200);
    exit when c->>'token' is null;
    n := n + 1;
    perform _impact_tests.ok('G8 each failed mark is retried alone', (c->>'retry')::boolean and (c->>'marks')::integer = 1, c::text);
    a := screening_v2.impact_facts_apply((c->>'token')::uuid);
  end loop;
  perform _impact_tests.ok('G8 two retries, one each', n = 2, n::text);
  perform _impact_tests.ok('G8 the healthy application was refreshed, the poison one is backed off again',
    (select count(*) from screening_v2.impact_application_dirty) = 1
    and (select failures from screening_v2.impact_application_dirty where ref_id = poison) = 2);
  alter table screening_v2.impact_application_facts drop constraint _impf_poison;
  perform _impact_tests.due();
  perform _impact_tests.drain();
  perform _impact_tests.same('G8 after the poison: stored = view');

  -- A mark that resolves to more applications than one pass takes: slices of 5, in link order.
  update screening_v2.ashby_job_mappings set ai_screening_stage_id = 'imp-stage-05-christy-x' where id = _impact_tests.id('map:a');
  select count(*)::integer into v_links from screening_v2.ashby_application_links where job_mapping_id = _impact_tests.id('map:a');
  perform _impact_tests.ok('G8 slices: one mapping mark', _impact_tests.marks('mapping', _impact_tests.id('map:a')) = 1
    and _impact_tests.all_marks() = 1 and v_links > 10, v_links::text);
  c := screening_v2.impact_facts_claim(5, 60, 200);
  perform _impact_tests.ok('G8 slices: the first pass claims 5 applications of it',
    (c->>'links')::integer = 5 and (c->>'marks')::integer = 1
    and (select slice_upto is not null from screening_v2.impact_application_dirty where kind = 'mapping'), c::text);
  a := screening_v2.impact_facts_apply((c->>'token')::uuid);
  perform _impact_tests.ok('G8 slices: the mark stays, advanced, unclaimed',
    (select slice_after is not null and slice_upto is null and claim_token is null
       from screening_v2.impact_application_dirty where kind = 'mapping') and (a->>'pending')::boolean, a::text);
  -- A change to that mapping now gets its own mark (the sliced one has passed some links already).
  update screening_v2.ashby_job_mappings set ai_screening_stage_id = 'imp-stage-05-christy' where id = _impact_tests.id('map:a');
  perform _impact_tests.ok('G8 slices: a change during the slices writes a fresh mark',
    _impact_tests.marks('mapping', _impact_tests.id('map:a')) = 2);
  passes := 1;
  loop
    c := screening_v2.impact_facts_claim(5, 60, 200);
    exit when c->>'token' is null;
    perform _impact_tests.ok('G8 slices: no pass exceeds 5 applications', (c->>'links')::integer <= 5);
    a := screening_v2.impact_facts_apply((c->>'token')::uuid);
    passes := passes + 1;
  end loop;
  perform _impact_tests.ok('G8 slices: both marks done in bounded passes',
    passes >= 2 * ceil(v_links / 5.0)::integer - 1 and _impact_tests.all_marks() = 0, passes::text);
  perform _impact_tests.same('G8 after the slices: stored = view');

  -- A burst of 1,000 marks (links that do not exist resolve to nothing) drains in passes of 200.
  perform screening_v2.impact_facts_mark_ids('link',
    array(select md5('impf-burst:' || g)::uuid from generate_series(1, 1000) g));
  perform _impact_tests.ok('G8 burst: 1,000 marks', _impact_tests.all_marks() = 1000);
  passes := 0;
  loop
    c := _impact_tests.pass();
    exit when c->>'token' is null;
    passes := passes + 1;
    perform _impact_tests.ok('G8 burst: a pass claims at most its 200 marks', (c->>'marks')::integer <= 200);
  end loop;
  perform _impact_tests.ok('G8 burst: drained in 5 passes, nothing written', passes = 5 and _impact_tests.all_marks() = 0);
  perform _impact_tests.same('G8 after the burst: stored = view');
end;
$$;

-- ═══ G9 health, disarm, the 'some' fault, the round trip ═══════════════
do $$
declare
  h jsonb;
  r jsonb;
  n integer;
begin
  h := screening_v2.impact_facts_health();
  perform _impact_tests.ok('G9 health: armed, counts only, nothing pending',
    h->>'armed' = 'all' and (h->>'facts_rows')::integer > 0 and (h->>'marks')::integer = 0
    and (h->>'marks_failed_before')::integer = 0 and h ? 'oldest_mark_age_seconds' and h->'marks_by_kind' = '{}'::jsonb, h::text);
  r := screening_v2.impact_facts_mark_all();
  perform _impact_tests.ok('G9 mark_all marks every link once',
    (r->>'marked')::integer = (select count(*) from screening_v2.ashby_application_links), r::text);
  perform _impact_tests.ok('G9 mark_all again writes nothing (free marks are not duplicated)',
    (screening_v2.impact_facts_mark_all()->>'marked')::integer = 0);

  -- DISARM: triggers, indexes, facts and marks gone; writes mark nothing again.
  n := (select count(*) from screening_v2.impact_application_facts);
  r := screening_v2.impact_facts_disarm();
  perform _impact_tests.ok('G9 disarm drops 48 triggers and deletes every fact and mark',
    r->>'status' = 'disarmed' and (r->>'triggers_dropped')::integer = 48 and (r->>'facts_deleted')::integer = n
    and (r->>'marks_deleted')::integer > 0, r::text);
  perform _impact_tests.ok('G9 disarmed: none armed, no trigger, no index, nothing stored',
    screening_v2.impact_facts_armed() = 'none'
    and not exists (select 1 from pg_trigger where tgname like 'trg\_impact\_%')
    and to_regclass('screening_v2.idx_phone_engagements_session_id') is null
    and to_regclass('screening_v2.idx_assessments_session_id') is null
    and not exists (select 1 from screening_v2.impact_application_facts) and _impact_tests.all_marks() = 0);
  update screening_v2.candidates set decision_use_blocked_at = null where id = _impact_tests.id('cand:a8');
  update screening_v2.ashby_application_progress set status = 'Active' where application_link_id = _impact_tests.id('link:a3');
  perform _impact_tests.ok('G9 disarmed: source writes mark nothing', _impact_tests.all_marks() = 0);
  perform _impact_tests.ok('G9 disarmed: mark_all and mark_drift refuse',
    screening_v2.impact_facts_mark_all()->>'status' = 'not_armed'
    and screening_v2.impact_facts_mark_drift(10)->>'status' = 'not_armed' and _impact_tests.all_marks() = 0);
  r := screening_v2.impact_facts_disarm();
  perform _impact_tests.ok('G9 disarming again drops nothing', (r->>'triggers_dropped')::integer = 0, r::text);

  -- The round trip: arm again, drain, identical to the view (the changes made while disarmed included).
  r := screening_v2.impact_facts_arm();
  perform _impact_tests.ok('G9 re-arm: 48 triggers, every application marked',
    (r->>'triggers_created')::integer = 48 and (r->>'marked')::integer = (select count(*) from screening_v2.ashby_application_links), r::text);
  perform _impact_tests.drain();
  perform _impact_tests.same('G9 after the round trip: stored = view');

  -- The 'some' fault (one trigger missing): armed() says so, the API reads the view, arm repairs it.
  drop trigger trg_impact_facts_dirty_upd on screening_v2.candidates;
  perform _impact_tests.ok('G9 one trigger missing is the fault some', screening_v2.impact_facts_armed() = 'some');
  r := screening_v2.impact_facts_arm();
  perform _impact_tests.ok('G9 arm repairs it: the missing trigger, and every application marked again',
    r->>'status' = 'armed' and (r->>'triggers_created')::integer = 1
    and (r->>'marked')::integer = (select count(*) from screening_v2.ashby_application_links)
    and screening_v2.impact_facts_armed() = 'all', r::text);
  perform _impact_tests.drain();
  perform _impact_tests.same('G9 after the repair: stored = view');
  perform _impact_tests.parity('G9 v2 = v1 after the round trip', false);
end;
$$;

-- ═══ G10 behavioural privilege proof ═══════════════════════════════════
do $$
begin
  perform _impact_tests.raises_as('anon', 'G10 anon cannot read the facts', 'select 1 from screening_v2.impact_application_facts', '42501');
  perform _impact_tests.raises_as('authenticated', 'G10 authenticated cannot read the marks',
    'select 1 from screening_v2.impact_application_dirty', '42501');
  perform _impact_tests.raises_as('authenticated', 'G10 authenticated cannot claim',
    'select screening_v2.impact_facts_claim(1, 60, 1)', '42501');
  perform _impact_tests.raises_as('authenticated', 'G10 authenticated cannot arm', 'select screening_v2.impact_facts_arm()', '42501');
  perform _impact_tests.raises_as('anon', 'G10 anon cannot disarm', 'select screening_v2.impact_facts_disarm()', '42501');
  perform _impact_tests.raises_as('anon', 'G10 anon cannot read the v2 summary',
    'select screening_v2.impact_summary_v2(null, null, null, false, now())', '42501');
  perform _impact_tests.raises_as('service_role', 'G10 service_role cannot write the facts directly',
    format('update screening_v2.impact_application_facts set score = 9 where application_link_id = %L', _impact_tests.id('link:a1')), '42501');
  perform _impact_tests.raises_as('service_role', 'G10 service_role cannot add marks directly',
    format('insert into screening_v2.impact_application_dirty (kind, ref_id) values (''link'', %L)', _impact_tests.id('link:a1')), '42501');
  perform _impact_tests.raises_as('service_role', 'G10 service_role cannot call the mark helper',
    format('select screening_v2.impact_facts_mark_ids(''link'', array[%L]::uuid[])', _impact_tests.id('link:a1')), '42501');
  perform _impact_tests.raises_as('service_role', 'G10 service_role cannot run the computation directly',
    'select * from screening_v2.impact_application_compute(''{}''::uuid[])', '42501');
  perform _impact_tests.ok('G10 service_role cannot execute any trigger function',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'screening_v2' and p.proname like 'impact\_facts\_dirty\_%'
                   and has_function_privilege('service_role', p.oid, 'execute')));
  perform _impact_tests.works_as('service_role', 'G10 service_role claims, reads health and the v2 functions',
    'select screening_v2.impact_facts_claim(10, 60, 10), screening_v2.impact_facts_health(), screening_v2.impact_facts_armed(),
            screening_v2.impact_summary_v2(null, null, null, true, now()),
            screening_v2.impact_candidates_v2(null, null, null, ''called'', null, null, null, false, ''all'', null, 1, 10, true, now())');
end;
$$;

-- ARMED: a write to a source table AS service_role (no EXECUTE on any trigger function) succeeds and
-- writes its mark: the trigger functions run as their owner.
set local role service_role;
update screening_v2.candidates set decision_use_blocked_at = timestamptz '2026-11-06 00:00:00+00'
 where id = md5('impact:cand:a8')::uuid;
update screening_v2.phone_call_attempts set admitted_at = admitted_at + interval '1 second'
 where engagement_id = md5('impact:eng:a2')::uuid;
reset role;
do $$
begin
  perform _impact_tests.ok('G10 an armed write as service_role succeeded and marked (row triggers, two tables)',
    _impact_tests.marks('candidate', _impact_tests.id('cand:a8')) = 1
    and _impact_tests.marks('engagement', _impact_tests.id('eng:a2')) = 1
    and (select decision_use_blocked_at from screening_v2.candidates where id = _impact_tests.id('cand:a8'))
        = timestamptz '2026-11-06 00:00:00+00');
end;
$$;

do $$
declare
  n integer;
begin
  select count(*) into n from _impact_tests.passed;
  raise notice 'IMPACT FACTS: % assertions passed', n;
end;
$$;

rollback;
