-- M047 R71 / migration 0203: the Ask Hiku change log, on real Postgres.
--
-- One transaction, rolled back. Sections:
--   1. posture: RLS on with no policy; service_role may select, insert and update, never delete; anon,
--      authenticated and PUBLIC nothing; the erase function executable by service_role only; no foreign key;
--   2. every CHECK rejects a bad value (by constraint name), one confirmed card has one row;
--   3. append only: a started row is claimed at most once and completes once (only outcome, code and time
--      change; never the after text), an
--      unclear row settles to done / different / failed only, a completed row never changes, nothing deletes,
--      the account, action and target are frozen;
--   4. erasure: the candidate's rows (by candidate id or Ashby candidate id) lose name and text and keep the
--      rest; other candidates' rows are untouched; an erased row cannot get text back.

begin;

create schema _hcl;
create function _hcl.eq(p_label text, p_got text, p_want text) returns void language plpgsql as $$
begin
  if p_got is distinct from p_want then
    raise exception '%: expected %, got %', p_label, coalesce(p_want, '<null>'), coalesce(p_got, '<null>');
  end if;
end $$;
create function _hcl.fails(p_label text, p_sql text, p_state text, p_constraint text default null) returns void language plpgsql as $$
declare v_state text; v_con text; v_msg text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_con = constraint_name, v_msg = message_text;
    if v_state <> p_state then raise exception '%: expected %, got % (%)', p_label, p_state, v_state, v_msg; end if;
    if p_constraint is not null and v_con is distinct from p_constraint then raise exception '%: expected constraint %, got %', p_label, p_constraint, v_con; end if;
    return;
  end;
  raise exception '%: expected %, it succeeded', p_label, p_state;
end $$;
grant usage on schema _hcl to service_role;
grant execute on all functions in schema _hcl to service_role;

-- ── 1. posture ──
do $$
declare t oid := 'screening_v2.hiku_change_log'::regclass;
begin
  perform _hcl.eq('rls on', (select relrowsecurity::text from pg_class where oid = t), 'true');
  perform _hcl.eq('no policy', (select count(*)::text from pg_policies where schemaname = 'screening_v2' and tablename = 'hiku_change_log'), '0');
  perform _hcl.eq('service_role select', has_table_privilege('service_role', t, 'SELECT')::text, 'true');
  perform _hcl.eq('service_role insert', has_table_privilege('service_role', t, 'INSERT')::text, 'true');
  perform _hcl.eq('service_role update', has_table_privilege('service_role', t, 'UPDATE')::text, 'true');
  perform _hcl.eq('service_role no delete', has_table_privilege('service_role', t, 'DELETE')::text, 'false');
  perform _hcl.eq('service_role no truncate', has_table_privilege('service_role', t, 'TRUNCATE')::text, 'false');
  perform _hcl.eq('anon nothing', (has_table_privilege('anon', t, 'SELECT') or has_table_privilege('anon', t, 'INSERT'))::text, 'false');
  perform _hcl.eq('authenticated nothing', (has_table_privilege('authenticated', t, 'SELECT') or has_table_privilege('authenticated', t, 'INSERT'))::text, 'false');
  perform _hcl.eq('no foreign key', (select count(*)::text from pg_constraint where conrelid = t and contype = 'f'), '0');
  perform _hcl.eq('erase executable by service_role',
    has_function_privilege('service_role', 'screening_v2.hiku_change_log_erase_candidate(uuid, text)', 'EXECUTE')::text, 'true');
  perform _hcl.eq('erase not executable by authenticated',
    has_function_privilege('authenticated', 'screening_v2.hiku_change_log_erase_candidate(uuid, text)', 'EXECUTE')::text, 'false');
  perform _hcl.eq('erase not executable by anon',
    has_function_privilege('anon', 'screening_v2.hiku_change_log_erase_candidate(uuid, text)', 'EXECUTE')::text, 'false');
  raise notice 'hiku 0203: posture holds';
end $$;

set local role service_role;

-- ── 2. checks ──
insert into screening_v2.hiku_change_log (id, source, action, pending_action_id, actor_id, actor_email, actor_role, target_kind, target_id, target_name, candidate_id, ashby_candidate_id, before_text, after_text, detail, outcome, completed_at)
values
  ('02030000-0000-4000-8000-000000000001', 'confirm', 'ashby.add_note', '02030000-0000-4000-8000-0000000000a1', '02030000-0000-4000-8000-0000000000e1', 'dana.admin@example.test', 'admin',
   'candidate', '02030000-0000-4000-8000-0000000000c1', 'Asha Example', '02030000-0000-4000-8000-0000000000c1', '02030000-0000-4000-8000-0000000000f1', null, null, 'Strong on objection handling.', 'started', null),
  ('02030000-0000-4000-8000-000000000002', 'confirm', 'ashby.move_stage', '02030000-0000-4000-8000-0000000000a2', '02030000-0000-4000-8000-0000000000e1', 'dana.admin@example.test', 'admin',
   'application', 'app-2', 'Ben Example', '02030000-0000-4000-8000-0000000000c2', null, 'Phone screen', 'Onsite', null, 'started', null),
  ('02030000-0000-4000-8000-000000000003', 'draft', 'agents.create', null, '02030000-0000-4000-8000-0000000000e1', 'dana.admin@example.test', 'admin',
   'agent', '02030000-0000-4000-8000-0000000000b1', 'Sales Advisor', null, null, null, 'Sales Advisor', null, 'done', now());

do $$
begin
  perform _hcl.fails('a bad source', $q$insert into screening_v2.hiku_change_log (source, action, actor_id, actor_role, outcome, completed_at) values ('model', 'x.y', gen_random_uuid(), 'admin', 'done', now())$q$, '23514', 'chk_hiku_change_log_source');
  perform _hcl.fails('a bad action', $q$insert into screening_v2.hiku_change_log (source, action, actor_id, actor_role, outcome, completed_at) values ('draft', 'DROP TABLE', gen_random_uuid(), 'admin', 'done', now())$q$, '23514', 'chk_hiku_change_log_action');
  perform _hcl.fails('a bad role', $q$insert into screening_v2.hiku_change_log (source, action, actor_id, actor_role, outcome, completed_at) values ('draft', 'agents.create', gen_random_uuid(), 'owner', 'done', now())$q$, '23514', 'chk_hiku_change_log_role');
  perform _hcl.fails('a bad outcome', $q$insert into screening_v2.hiku_change_log (source, action, actor_id, actor_role, outcome, completed_at) values ('draft', 'agents.create', gen_random_uuid(), 'admin', 'maybe', now())$q$, '23514', 'chk_hiku_change_log_outcome');
  perform _hcl.fails('started with a completion time', $q$insert into screening_v2.hiku_change_log (source, action, pending_action_id, actor_id, actor_role, outcome, completed_at) values ('confirm', 'ashby.add_note', gen_random_uuid(), gen_random_uuid(), 'admin', 'started', now())$q$, '23514', 'chk_hiku_change_log_completed');
  perform _hcl.fails('done without a completion time', $q$insert into screening_v2.hiku_change_log (source, action, actor_id, actor_role, outcome) values ('draft', 'agents.create', gen_random_uuid(), 'admin', 'done')$q$, '23514', 'chk_hiku_change_log_completed');
  perform _hcl.fails('a confirmed action without its card', $q$insert into screening_v2.hiku_change_log (source, action, actor_id, actor_role, outcome) values ('confirm', 'ashby.add_note', gen_random_uuid(), 'admin', 'started')$q$, '23514', 'chk_hiku_change_log_confirm_key');
  perform _hcl.fails('a note excerpt over 200 characters', $q$insert into screening_v2.hiku_change_log (source, action, actor_id, actor_role, outcome, completed_at, detail) values ('draft', 'agents.create', gen_random_uuid(), 'admin', 'done', now(), repeat('x', 201))$q$, '23514', 'chk_hiku_change_log_lengths');
  perform _hcl.fails('a bad target kind', $q$insert into screening_v2.hiku_change_log (source, action, actor_id, actor_role, outcome, completed_at, target_kind) values ('draft', 'agents.create', gen_random_uuid(), 'admin', 'done', now(), 'user')$q$, '23514', 'chk_hiku_change_log_target_kind');
  perform _hcl.fails('one card, one row', $q$insert into screening_v2.hiku_change_log (source, action, pending_action_id, actor_id, actor_role, outcome) values ('confirm', 'ashby.add_note', '02030000-0000-4000-8000-0000000000a1', gen_random_uuid(), 'admin', 'started')$q$, '23505');
  raise notice 'hiku 0203: every check holds';
end $$;

-- ── 3. append only ──
do $$
begin
  perform _hcl.fails('no delete', $q$delete from screening_v2.hiku_change_log where id = '02030000-0000-4000-8000-000000000001'$q$, '42501');
  perform _hcl.fails('the account is frozen', $q$update screening_v2.hiku_change_log set actor_email = 'someone.else@example.test' where id = '02030000-0000-4000-8000-000000000001'$q$, '42501');
  perform _hcl.fails('the action is frozen while completing', $q$update screening_v2.hiku_change_log set outcome = 'done', completed_at = now(), action = 'ashby.move_stage' where id = '02030000-0000-4000-8000-000000000001'$q$, '42501');
  perform _hcl.fails('the after text is frozen while completing', $q$update screening_v2.hiku_change_log set outcome = 'done', completed_at = now(), after_text = 'Something else' where id = '02030000-0000-4000-8000-000000000001'$q$, '42501');
  update screening_v2.hiku_change_log set claimed_at = now() where id = '02030000-0000-4000-8000-000000000001';
  perform _hcl.eq('claimed once', (select (claimed_at is not null)::text from screening_v2.hiku_change_log where id = '02030000-0000-4000-8000-000000000001'), 'true');
  perform _hcl.fails('never claimed twice', $q$update screening_v2.hiku_change_log set claimed_at = now() + interval '1 second' where id = '02030000-0000-4000-8000-000000000001'$q$, '42501');
  perform _hcl.fails('a claim changes nothing else', $q$update screening_v2.hiku_change_log set claimed_at = now(), outcome_code = 'x' where id = '02030000-0000-4000-8000-000000000002'$q$, '42501');
  perform _hcl.fails('the target is frozen while completing', $q$update screening_v2.hiku_change_log set outcome = 'done', completed_at = now(), target_name = 'Someone Else' where id = '02030000-0000-4000-8000-000000000001'$q$, '42501');
  update screening_v2.hiku_change_log set outcome = 'done', outcome_code = null, completed_at = now() where id = '02030000-0000-4000-8000-000000000001';
  perform _hcl.eq('completed', (select outcome from screening_v2.hiku_change_log where id = '02030000-0000-4000-8000-000000000001'), 'done');
  perform _hcl.fails('a completed row never changes', $q$update screening_v2.hiku_change_log set outcome = 'failed' where id = '02030000-0000-4000-8000-000000000001'$q$, '42501');
  update screening_v2.hiku_change_log set outcome = 'unclear', outcome_code = 'outcome_unknown', completed_at = now() where id = '02030000-0000-4000-8000-000000000002';
  perform _hcl.fails('unclear never becomes not_run', $q$update screening_v2.hiku_change_log set outcome = 'not_run' where id = '02030000-0000-4000-8000-000000000002'$q$, '42501');
  update screening_v2.hiku_change_log set outcome = 'different', outcome_code = 'read_back_different' where id = '02030000-0000-4000-8000-000000000002';
  perform _hcl.eq('unclear settled', (select outcome || '/' || after_text from screening_v2.hiku_change_log where id = '02030000-0000-4000-8000-000000000002'), 'different/Onsite');
  perform _hcl.fails('a completed row is never claimed', $q$update screening_v2.hiku_change_log set claimed_at = now() where id = '02030000-0000-4000-8000-000000000002'$q$, '42501');
  perform _hcl.fails('a settled row never changes', $q$update screening_v2.hiku_change_log set outcome = 'done' where id = '02030000-0000-4000-8000-000000000002'$q$, '42501');
  perform _hcl.fails('a draft row never changes', $q$update screening_v2.hiku_change_log set outcome = 'different' where id = '02030000-0000-4000-8000-000000000003'$q$, '42501');
  raise notice 'hiku 0203: append only holds';
end $$;

-- ── 4. erasure ──
do $$
declare n integer;
begin
  n := screening_v2.hiku_change_log_erase_candidate('02030000-0000-4000-8000-0000000000c1', null);
  perform _hcl.eq('one row erased by candidate id', n::text, '1');
  perform _hcl.eq('name and text blanked, row kept',
    (select coalesce(target_name, '-') || '|' || coalesce(detail, '-') || '|' || action || '|' || outcome || '|' || (erased_at is not null)::text
       from screening_v2.hiku_change_log where id = '02030000-0000-4000-8000-000000000001'), '-|-|ashby.add_note|done|true');
  perform _hcl.eq('other candidates untouched', (select target_name from screening_v2.hiku_change_log where id = '02030000-0000-4000-8000-000000000002'), 'Ben Example');
  perform _hcl.eq('erasing twice changes nothing', screening_v2.hiku_change_log_erase_candidate('02030000-0000-4000-8000-0000000000c1', '02030000-0000-4000-8000-0000000000f1')::text, '0');
  perform _hcl.fails('an erased row cannot get its text back', $q$update screening_v2.hiku_change_log set target_name = 'Asha Example' where id = '02030000-0000-4000-8000-000000000001'$q$, '42501');
  perform _hcl.fails('erasure may only blank text', $q$update screening_v2.hiku_change_log set target_name = null, detail = null, before_text = null, after_text = null, erased_at = now(), actor_email = null where id = '02030000-0000-4000-8000-000000000002'$q$, '42501');
  raise notice 'hiku 0203: erasure blanks the text and keeps the row';
end $$;
reset role;

do $$ begin raise notice 'hiku 0203: ALL ASSERTIONS PASSED'; end $$;

rollback;
