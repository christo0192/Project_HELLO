\set ON_ERROR_STOP on
-- 0109: "Delete" archives a mapping. Every mock-backed API test stubs these
-- functions, so this file is where the archive rules first EXECUTE. Runs in
-- one rollback transaction against the fully migrated local database.
begin;
insert into screening_v2.roles (title) values ('0109 archive role A'), ('0109 archive role B');

do $$
declare
  v_role_a uuid := (select id from screening_v2.roles where title = '0109 archive role A');
  v_role_b uuid := (select id from screening_v2.roles where title = '0109 archive role B');
  v_actor uuid := '00000000-0000-4000-8000-000000000109';
  v_res jsonb; v_id uuid; v_new uuid; v_third uuid; v_row record; v_links integer;
begin
  -- A complete, ENABLED mapping cannot be archived: pause first.
  v_res := screening_v2.upsert_ashby_job_mapping(null, 'sql0109-job', v_role_a, 'sql0109-ai', 'sql0109-ta',
    'sql0109-form', null, null, v_actor, 'manual', 24, 'paused', 'sql0109 label', v_actor);
  if v_res->>'status' <> 'ok' or (v_res->>'created')::boolean is not true then raise exception '0109 setup create failed: %', v_res; end if;
  v_id := (v_res->>'id')::uuid;
  v_res := screening_v2.set_ashby_mapping_status(v_id, 'enabled', null, v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0109 setup enable failed: %', v_res; end if;

  v_res := screening_v2.archive_ashby_job_mapping(v_id, v_actor);
  if v_res->>'status' <> 'mapping_enabled' then raise exception '0109 archived an ENABLED mapping: %', v_res; end if;
  if (select archived_at from screening_v2.ashby_job_mappings where id = v_id) is not null then
    raise exception '0109 refused archive still stamped archived_at';
  end if;

  -- History that must survive: a linked application.
  insert into screening_v2.ashby_application_links (external_application_id, external_job_id, job_mapping_id)
    values ('sql0109-app', 'sql0109-job', v_id);

  -- Paused → archive succeeds, is audited, and is idempotent.
  perform screening_v2.set_ashby_mapping_status(v_id, 'paused', 'sql0109 pause', v_actor);
  v_res := screening_v2.archive_ashby_job_mapping(v_id, v_actor);
  if v_res->>'status' <> 'ok' or (v_res->>'already_archived')::boolean then raise exception '0109 archive failed: %', v_res; end if;
  select archived_at, archived_by into v_row from screening_v2.ashby_job_mappings where id = v_id;
  if v_row.archived_at is null or v_row.archived_by <> v_actor then raise exception '0109 archive did not stamp archived_at/by'; end if;
  if not exists (select 1 from screening_v2.audit_events where target_id = v_id::text and metadata->>'action' = 'archive') then
    raise exception '0109 archive was not audited';
  end if;
  v_res := screening_v2.archive_ashby_job_mapping(v_id, v_actor);
  if v_res->>'status' <> 'ok' or not (v_res->>'already_archived')::boolean then raise exception '0109 second archive not idempotent: %', v_res; end if;

  -- History stays linked (the whole reason this is not a DELETE).
  select count(*) into v_links from screening_v2.ashby_application_links where job_mapping_id = v_id;
  if v_links <> 1 then raise exception '0109 archive unlinked history (% links)', v_links; end if;

  -- An archived mapping is FROZEN: no status change through the function...
  v_res := screening_v2.set_ashby_mapping_status(v_id, 'enabled', null, v_actor);
  if v_res->>'status' <> 'archived' then raise exception '0109 set_status touched an archived mapping: %', v_res; end if;
  -- ...no edit addressed to it by id...
  v_res := screening_v2.upsert_ashby_job_mapping(v_id, 'sql0109-job', v_role_b, 'x', 'y',
    null, null, null, v_actor, 'manual', 24, 'paused', null, v_actor);
  if v_res->>'status' <> 'archived' then raise exception '0109 upsert edited an archived mapping: %', v_res; end if;
  -- ...and no direct writer can enable it (the CHECK).
  begin
    update screening_v2.ashby_job_mappings set status = 'enabled' where id = v_id;
    raise exception '0109 CHECK allowed an archived mapping to be enabled';
  exception when check_violation then null;
  end;

  -- Re-adding the same job under a DIFFERENT role creates a NEW row. The
  -- archived row keeps its role, form and history — nothing is re-pointed.
  v_res := screening_v2.upsert_ashby_job_mapping(null, 'sql0109-job', v_role_b, 'sql0109-ai-2', 'sql0109-ta-2',
    null, null, null, v_actor, 'manual', 24, 'paused', 'sql0109 re-added', v_actor);
  if v_res->>'status' <> 'ok' or not (v_res->>'created')::boolean or (v_res->>'id')::uuid = v_id then
    raise exception '0109 re-add did not create a new row: %', v_res;
  end if;
  v_new := (v_res->>'id')::uuid;
  select role_id, feedback_form_id, archived_at, label into v_row from screening_v2.ashby_job_mappings where id = v_id;
  if v_row.role_id <> v_role_a or v_row.feedback_form_id <> 'sql0109-form' or v_row.archived_at is null or v_row.label <> 'sql0109 label' then
    raise exception '0109 re-add rewrote the archived row: %', row_to_json(v_row);
  end if;
  select count(*) into v_links from screening_v2.ashby_application_links where job_mapping_id = v_id;
  if v_links <> 1 then raise exception '0109 re-add moved history off the archived row'; end if;
  select archived_at, role_id, status into v_row from screening_v2.ashby_job_mappings where id = v_new;
  if v_row.archived_at is not null or v_row.role_id <> v_role_b or v_row.status <> 'paused' then
    raise exception '0109 re-added row is wrong: %', row_to_json(v_row);
  end if;
  -- The new row enables through the normal Resume path.
  v_res := screening_v2.set_ashby_mapping_status(v_new, 'enabled', null, v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0109 re-added mapping could not be enabled: %', v_res; end if;

  -- Exactly one LIVE mapping per job: a second create for it still conflicts.
  begin
    perform screening_v2.upsert_ashby_job_mapping(null, 'sql0109-job', v_role_a, 'x', 'y',
      null, null, null, v_actor, 'manual', 24, 'paused', null, v_actor);
    raise exception '0109 duplicate create of a live mapping did not conflict';
  exception when unique_violation then null;
  end;

  -- A job can be deleted and re-added more than once: archived rows are
  -- exempt from uniqueness, live rows are not.
  perform screening_v2.set_ashby_mapping_status(v_new, 'paused', 'sql0109 pause 2', v_actor);
  v_res := screening_v2.archive_ashby_job_mapping(v_new, v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0109 second-generation archive failed: %', v_res; end if;
  v_res := screening_v2.upsert_ashby_job_mapping(null, 'sql0109-job', v_role_a, 'sql0109-ai-3', 'sql0109-ta-3',
    null, null, null, v_actor, 'manual', 24, 'paused', null, v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0109 third-generation create failed: %', v_res; end if;
  v_third := (v_res->>'id')::uuid;
  if (select count(*) from screening_v2.ashby_job_mappings where external_job_id = 'sql0109-job') <> 3
     or (select count(*) from screening_v2.ashby_job_mappings where external_job_id = 'sql0109-job' and archived_at is null) <> 1 then
    raise exception '0109 generations wrong: expected 3 rows, exactly 1 live';
  end if;
  if v_third in (v_id, v_new) then raise exception '0109 third generation reused an archived id'; end if;

  -- Unknown id and missing actor answer, they do not throw.
  if screening_v2.archive_ashby_job_mapping(gen_random_uuid(), v_actor)->>'status' <> 'not_found' then
    raise exception '0109 unknown id not reported as not_found';
  end if;
  if screening_v2.archive_ashby_job_mapping(v_third, null)->>'status' <> 'actor_required' then
    raise exception '0109 missing actor not refused';
  end if;
end $$;

-- Privilege posture: SECURITY DEFINER with a pinned search_path, executable
-- by service_role and by no browser role — the same posture as 0106.
do $$
declare v_fn text := 'screening_v2.archive_ashby_job_mapping(uuid,uuid)';
begin
  if not (select prosecdef from pg_proc where oid = v_fn::regprocedure) then
    raise exception '0109 archive_ashby_job_mapping is not SECURITY DEFINER';
  end if;
  if not exists (select 1 from pg_proc p, unnest(p.proconfig) c
                  where p.oid = v_fn::regprocedure and c like 'search_path=%') then
    raise exception '0109 archive_ashby_job_mapping does not pin search_path';
  end if;
  if not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception '0109 archive_ashby_job_mapping is not executable by service_role';
  end if;
  if has_function_privilege('anon', v_fn, 'execute')
     or has_function_privilege('authenticated', v_fn, 'execute') then
    raise exception '0109 archive_ashby_job_mapping is executable by a browser role';
  end if;
  -- The old table-wide UNIQUE is gone and the live-only index replaces it.
  if exists (select 1 from pg_constraint where conname = 'uq_ashby_job_mappings_provider_job') then
    raise exception '0109 left the table-wide unique constraint in place';
  end if;
  if not exists (select 1 from pg_indexes where schemaname = 'screening_v2'
                  and indexname = 'uq_ashby_job_mappings_live_job'
                  and indexdef ilike '%unique%' and indexdef ilike '%archived_at is null%') then
    raise exception '0109 live-only unique index missing or not partial';
  end if;
end $$;
-- 0152: AI Interview job mappings (mapping_kind r1_interview). Same rollback transaction as above.
-- An r1_interview row is created ENABLED with no role or stages through its writer; a screening
-- row still needs a role and both stages; the kind never changes; a link of an r1_interview
-- mapping never gets screening work (profile claim, backlog snapshot, write-back, tag, the three
-- insert guards); and the public R1 booking import and refusal accept it.
do $$
declare
  v_role uuid := (select id from screening_v2.roles where title = '0109 archive role A');
  v_actor uuid := '00000000-0000-4000-8000-000000000152';
  v_res jsonb; v_int uuid; v_scr uuid; v_row record; v_cand uuid; v_ctrl uuid; v_link uuid; v_ctrl_link uuid;
  v_claimed uuid[]; v_shell uuid; v_code text;
  k_person constant text := '7f152000-0000-4000-8000-000000000026';
  k_app constant text := '7f152000-0000-4000-8000-000000000022';
begin
  -- The owner is a real auth user (the public import gives the shell candidate the mapping's owner).
  insert into auth.users (id, email) values (v_actor, 'sql0152-owner@example.test') on conflict (id) do nothing;
  -- The writer: enabled at once, no role, no stages, audited.
  v_res := screening_v2.create_ashby_interview_mapping('sql0152-job', 'sql0152 interview', v_actor, v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0152 create_ashby_interview_mapping failed: %', v_res; end if;
  v_int := (v_res->>'id')::uuid;
  select * into v_row from screening_v2.ashby_job_mappings where id = v_int;
  if v_row.mapping_kind <> 'r1_interview' or v_row.status <> 'enabled' or v_row.role_id is not null
     or v_row.ai_screening_stage_id is not null or v_row.ta_screening_stage_id is not null
     or v_row.feedback_form_id is not null or v_row.activation_at is null or v_row.activation_epoch <> 1
     or v_row.screening_mode <> 'browser_primary' or v_row.label <> 'sql0152 interview' then
    raise exception '0152 interview row is wrong: %', row_to_json(v_row);
  end if;
  if not exists (select 1 from screening_v2.audit_events where target_id = v_int::text
                  and metadata->>'mapping_kind' = 'r1_interview') then
    raise exception '0152 interview create was not audited';
  end if;
  -- A second live mapping of the same job, of either kind, is refused.
  v_res := screening_v2.create_ashby_interview_mapping('sql0152-job', null, v_actor, v_actor);
  if v_res->>'status' <> 'already_mapped' then raise exception '0152 duplicate interview job not refused: %', v_res; end if;
  v_res := screening_v2.upsert_ashby_job_mapping(null, 'sql0152-screen', v_role, 'sql0152-ai', 'sql0152-ta',
    null, null, null, v_actor, 'manual', 24, 'paused', null, v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0152 screening setup failed: %', v_res; end if;
  v_scr := (v_res->>'id')::uuid;
  v_res := screening_v2.create_ashby_interview_mapping('sql0152-screen', null, v_actor, v_actor);
  if v_res->>'status' <> 'already_mapped' then raise exception '0152 interview over a live screening job not refused: %', v_res; end if;
  for v_code in select unnest(array['actor', 'owner', 'job', 'label']) loop
    v_res := case v_code
      when 'actor' then screening_v2.create_ashby_interview_mapping('sql0152-x', null, v_actor, null)
      when 'owner' then screening_v2.create_ashby_interview_mapping('sql0152-x', null, null, v_actor)
      when 'job' then screening_v2.create_ashby_interview_mapping('', null, v_actor, v_actor)
      else screening_v2.create_ashby_interview_mapping('sql0152-x', repeat('l', 121), v_actor, v_actor) end;
    if v_res->>'status' not in ('actor_required', 'owner_required', 'invalid_external_job_id', 'invalid_label') then
      raise exception '0152 create_ashby_interview_mapping accepted a bad % : %', v_code, v_res;
    end if;
  end loop;

  -- The screening rules are unchanged: a role is required, both stages to enable.
  v_res := screening_v2.upsert_ashby_job_mapping(null, 'sql0152-norole', null, 'a', 'b',
    null, null, null, v_actor, 'manual', 24, 'paused', null, v_actor);
  if v_res->>'status' <> 'role_required' then raise exception '0152 screening without a role: %', v_res; end if;
  begin
    insert into screening_v2.ashby_job_mappings (external_job_id, role_id, owner_id) values ('sql0152-direct', null, v_actor);
    raise exception '0152 a screening row without a role was inserted';
  exception when check_violation then null;
  end;
  insert into screening_v2.ashby_job_mappings (external_job_id, role_id, owner_id, status)
    values ('sql0152-nostage', v_role, v_actor, 'paused') returning id into v_ctrl;
  v_res := screening_v2.set_ashby_mapping_status(v_ctrl, 'enabled', null, v_actor);
  if v_res->>'status' <> 'incomplete_cannot_enable' then raise exception '0152 screening enabled without stages: %', v_res; end if;
  begin
    update screening_v2.ashby_job_mappings set status = 'enabled' where id = v_ctrl;
    raise exception '0152 CHECK let a stage-less screening row be enabled';
  exception when check_violation then null;
  end;
  -- An r1_interview row never carries a role, a stage or a form.
  begin
    insert into screening_v2.ashby_job_mappings (external_job_id, role_id, owner_id, mapping_kind) values ('sql0152-bad', v_role, v_actor, 'r1_interview');
    raise exception '0152 an r1_interview row with a role was inserted';
  exception when check_violation then null;
  end;
  -- The kind never changes.
  begin
    update screening_v2.ashby_job_mappings set mapping_kind = 'screening' where id = v_int;
    raise exception '0152 the mapping kind changed';
  exception when sqlstate 'P0001' then null;
  end;
  -- The screening writer never edits an interview row.
  v_res := screening_v2.upsert_ashby_job_mapping(v_int, 'sql0152-job', v_role, 'a', 'b',
    null, null, null, v_actor, 'manual', 24, 'paused', null, v_actor);
  if v_res->>'status' <> 'wrong_kind' then raise exception '0152 upsert edited an interview row: %', v_res; end if;
  -- Pause and resume need no stage; archive after pause.
  v_res := screening_v2.set_ashby_mapping_status(v_int, 'paused', 'sql0152', v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0152 pause interview: %', v_res; end if;
  v_res := screening_v2.set_ashby_mapping_status(v_int, 'enabled', null, v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0152 resume interview: %', v_res; end if;

  -- A NON-public link on the interview mapping, and its control twin on an enabled phone_primary
  -- screening mapping, both in the profile claim's no-resume shape (arm B).
  v_res := screening_v2.set_ashby_mapping_status(v_scr, 'enabled', null, v_actor);
  if v_res->>'status' <> 'ok' then raise exception '0152 enable screening control: %', v_res; end if;
  update screening_v2.ashby_job_mappings set screening_mode = 'phone_primary' where id = v_scr;
  insert into screening_v2.candidates (role_id, name, phone_valid) values (null, 'sql0152 interview candidate', false) returning id into v_cand;
  insert into screening_v2.candidates (role_id, name, phone_valid) values (v_role, 'sql0152 control candidate', false) returning id into v_ctrl;
  insert into screening_v2.ashby_application_links (external_application_id, external_job_id, job_mapping_id, candidate_id, created_at, updated_at)
    values ('sql0152-app-int', 'sql0152-job', v_int, v_cand, '2000-01-01', '2000-01-01') returning id into v_link;
  insert into screening_v2.ashby_application_links (external_application_id, external_job_id, job_mapping_id, candidate_id, created_at, updated_at)
    values ('sql0152-app-ctl', 'sql0152-screen', v_scr, v_ctrl, '2000-01-01', '2000-01-01') returning id into v_ctrl_link;
  select array_agg(c.application_link_id) into v_claimed from screening_v2.claim_ashby_profile_due(50, 0, 0, 100, now()) c;
  if not (v_ctrl_link = any(v_claimed)) then raise exception '0152 regression: the screening control link was not claimed'; end if;
  if v_link = any(v_claimed) then raise exception '0152 an interview link was claimed for profiling'; end if;

  -- The three insert guards (they fire before any column constraint).
  begin insert into screening_v2.phone_engagements (application_link_id) values (v_link);
    raise exception '0152 phone engagement inserted for an interview link';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'r1_interview: an AI interview mapping never gets screening work' then raise; end if;
  end;
  begin insert into screening_v2.ashby_resume_ingestions (application_link_id) values (v_link);
    raise exception '0152 resume ingestion inserted for an interview link';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'r1_interview: an AI interview mapping never gets screening work' then raise; end if;
  end;
  begin insert into screening_v2.ashby_operations (application_link_id) values (v_link);
    raise exception '0152 Ashby operation inserted for an interview link';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'r1_interview: an AI interview mapping never gets screening work' then raise; end if;
  end;

  -- Backlog snapshot, recommendation tag: refused for the interview mapping.
  v_res := screening_v2.create_ashby_snapshot_preview(v_int, 'sql0152-job', 'any-stage',
    (select config_version from screening_v2.ashby_job_mappings where id = v_int),
    (select activation_epoch from screening_v2.ashby_job_mappings where id = v_int),
    v_actor, '[]'::jsonb, 0, now() + interval '1 hour');
  if v_res->>'status' <> 'mapping_changed' then raise exception '0152 snapshot preview for an interview mapping: %', v_res; end if;
  if (screening_v2.authorize_ashby_snapshot_application('sql0152-app-int', 'sql0152-job', 'any-stage')->>'authorized')::boolean then
    raise exception '0152 snapshot authorized an interview application';
  end if;
  v_res := screening_v2.enqueue_ashby_recommendation_tag(v_link, gen_random_uuid(), v_actor, now());
  if v_res->>'status' <> 'mapping_inactive' then raise exception '0152 tag for an interview link: %', v_res; end if;

  -- The public R1 booking import accepts the interview mapping (the reason it exists).
  v_res := screening_v2.r1_meet_public_import_person_application(k_app, k_person, array[k_person], 'sql0152-job', null,
    'sql0152 shell', 'sql0152@example.test', null, now());
  if v_res->>'status' <> 'imported' then raise exception '0152 public import onto an interview mapping: %', v_res; end if;
  v_shell := (v_res->>'candidate_id')::uuid;
  if (select job_mapping_id from screening_v2.ashby_application_links where external_application_id = k_app) <> v_int
     or (select role_id from screening_v2.candidates where id = v_shell) is not null then
    raise exception '0152 the import did not bind the interview mapping as expected';
  end if;
  v_code := screening_v2.r1_meet_public_refusal(v_shell, k_app, now());
  if v_code = 'mapping_unavailable' then raise exception '0152 the refusal treats an interview mapping as unmapped'; end if;
  raise notice '0152 PASS: interview mappings created live without a role, screening rules unchanged, no screening work, public import accepted';
end $$;
rollback;
