-- 0228 buckets that fill themselves, proven on real Postgres. Raises 'ba FAIL ...' on the first broken check.
-- Everything runs in one transaction that is rolled back. Runs on the complete chain (supabase-check) and on the
-- local PGlite harness.
--
-- What it proves (DESIGN-3 "Tests"):
--   A  posture of every new and re-declared function; the checks (rule, id never nil), the kind / rule guard and the
--      member guard (invoker trigger functions); the id reader is no API role's.
--   B  the rule is cleaned; invalid_rule for a bucket, search text, an unknown key, an empty rule, rubric without a
--      job, ids with a rule, a rule already stale; the stored address is written from the cleaned rule (never what
--      was sent; the same strings as the API's ruleParamsOf); the 100 live buckets limit counts both kinds.
--   C  the people are worked out at read time: a matching person is in without any insert; someone who stops
--      matching is gone on the next read while their messages remain, and reappear with them.
--   D  presets move with p_today; picked ranges stay.
--   E  the owner's access now, per role (0240: an interviewer's rule is company-wide, like an admin's); a disabled,
--      unconfirmed, anonymous or wrongly linked owner = paused; the id reader's own owner scope still leaves out a
--      candidate moved to another owner before the facts catch up; a stale job, metric or key = nobody, with the reason.
--   F  hand edits refused (add, remove, move both ways = auto_bucket); a post to someone who does not match refused;
--      the thread of someone who stopped matching stays readable; for-candidate lists it only with a message.
--   G  candidate_list_ids equals the page's ids, in order, for each filter; a bucket in the query is refused.
--   H  masking for a shared interviewer and a shared viewer; rule_params to the owner only.
--   I  notifications and the unread count work without evaluating the rule (a paused owner still counts).
--   J  erasing a candidate removes an automatic bucket's messages and notifications.
--   K  the total and the rows come from one read: 499, 500 and 501 matches.
--   L  no member row on an automatic bucket, even written directly; no bucket id is the nil uuid.

begin;

-- The auth columns the local stand-in may lack (production has them; 0157 / 0182 read them too).
do $$
declare c record;
begin
  for c in select * from (values ('is_anonymous', 'boolean not null default false'), ('banned_until', 'timestamptz'),
                                 ('deleted_at', 'timestamptz'), ('raw_app_meta_data', 'jsonb')) v(col, typ) loop
    if not exists (select 1 from information_schema.columns
                    where table_schema = 'auth' and table_name = 'users' and column_name = c.col) then
      execute format('alter table auth.users add column %I %s', c.col, c.typ);
    end if;
  end loop;
end $$;

create schema _ba;

create function _ba.ok(p_cond boolean, p_msg text) returns void language plpgsql as $$
begin
  if p_cond is not true then raise exception 'ba FAIL: %', p_msg; end if;
end $$;

create function _ba.uid(p_n int) returns uuid language sql immutable as $$
  select ('02280000-0000-4000-a000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function _ba.cid(p_n int) returns uuid language sql immutable as $$
  select ('02280000-0000-4000-c000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function _ba.xid(p_n int) returns uuid language sql immutable as $$
  select ('02280000-0000-4000-b000-' || lpad(p_n::text, 12, '0'))::uuid $$;

create table _ba.ctx (k text primary key, v uuid);
create function _ba.b(p_k text) returns uuid language sql stable as $$ select v from _ba.ctx where k = p_k $$;

-- A login with its Google identity and, for a role, the allowlist entry and membership 0182 checks.
create function _ba.mkuser(p_n int, p_email text, p_name text, p_role text) returns void language plpgsql as $$
begin
  insert into auth.users (id, email, email_confirmed_at) values (_ba.uid(p_n), p_email, now() - interval '1 day');
  insert into auth.identities (user_id, provider, provider_id, identity_data, last_sign_in_at)
  values (_ba.uid(p_n), 'google', 'g228-' || p_n, jsonb_build_object('full_name', p_name, 'name', p_name, 'email', p_email), now());
  if p_role is not null then
    insert into screening_v2.email_allowlist (email, email_normalized, role, active, linked_user_id, linked_at)
    values (p_email, p_email, p_role, true, _ba.uid(p_n), now());
    insert into screening_v2.recruiter_memberships (user_id, role, active) values (_ba.uid(p_n), p_role, true);
  end if;
end $$;

-- Create an automatic bucket (the rule as the API sends it) and remember its id under p_k.
create function _ba.mkauto(p_k text, p_user int, p_name text, p_rule jsonb) returns jsonb language plpgsql as $$
declare v jsonb;
begin
  v := screening_v2.candidate_bucket_create(p_user => _ba.uid(p_user), p_name => p_name, p_colour => null, p_ids => null,
         p_scope_owner => null, p_rule => p_rule, p_rule_params => 'x=1');
  if (v->>'ok')::boolean then
    insert into _ba.ctx values (p_k, (v->'bucket'->>'id')::uuid) on conflict (k) do update set v = excluded.v;
  end if;
  return v;
end $$;

-- The ids of an open answer's rows, in order.
create function _ba.rows(v jsonb) returns uuid[] language sql immutable as $$
  select coalesce(array_agg((e.r->>'candidate_id')::uuid order by e.i), array[]::uuid[])
    from jsonb_array_elements(v->'rows') with ordinality e(r, i) $$;
create function _ba.open(p_user int, p_k text, p_staff boolean default true, p_scope int default null) returns jsonb language sql as $$
  select screening_v2.candidate_bucket_open(_ba.uid(p_user), _ba.b(p_k), p_staff, case when p_scope is null then null else _ba.uid(p_scope) end) $$;
create function _ba.set_of(variadic p int[]) returns uuid[] language sql immutable as $$
  select array_agg(_ba.cid(x) order by x) from unnest(p) x $$;
create function _ba.sorted(p uuid[]) returns uuid[] language sql immutable as $$
  select coalesce(array_agg(x order by x), array[]::uuid[]) from unnest(p) x $$;

-- A query object as the API builds it (lib/candidate-list-query.ts buildCandidateListQuery), for an admin.
create function _ba.q(p_extra jsonb default '{}'::jsonb) returns jsonb language sql immutable as $$
  select jsonb_build_object('owner_id', null, 'staff', true, 'with_phone', false, 'statuses', '[]'::jsonb,
           'recommendations', '[]'::jsonb, 'resume', '[]'::jsonb, 'intake', '[]'::jsonb, 'arriving', false,
           'assessed', false, 'role_id', null, 'job_id', null, 'job_state', null, 'review', null, 'rubric', '[]'::jsonb,
           'ta', '[]'::jsonb, 'groups', '[]'::jsonb, 'added_from', null, 'added_to', null, 'scored_from', null,
           'scored_to', null, 'lead', null, 'terms', '[]'::jsonb, 'phone_terms', '[]'::jsonb, 'whole_phone', null,
           'order', 'default') || p_extra $$;

-- ═══ Seed ═══════════════════════════════════════════════════════════════════
-- 1 admin owner, 2 interviewer owner, 3 viewer owner, 4 colleague interviewer, 5 shared viewer (a company login
-- with no role), 6 the owner who is disabled and downgraded in E.
select _ba.mkuser(1, 'auto.admin@interviewkickstart.com', 'Ada Auto', 'admin');
select _ba.mkuser(2, 'auto.ivy@interviewkickstart.com', 'Ivy Auto', 'interviewer');
select _ba.mkuser(3, 'auto.vic@interviewkickstart.com', 'Vic Auto', 'viewer');
select _ba.mkuser(4, 'auto.col@interviewkickstart.com', 'Col Auto', 'interviewer');
select _ba.mkuser(5, 'auto.shared@dexity.com', 'Sam Shared', null);
select _ba.mkuser(6, 'auto.dee@interviewkickstart.com', 'Dee Auto', 'admin');

do $$
begin
  if exists (select 1 from pg_trigger where tgname = 'trg_attach_default_scorecard_to_new_role') then
    execute 'alter table screening_v2.roles disable trigger trg_attach_default_scorecard_to_new_role';
  end if;
end $$;

-- Role R with scorecard v1 (communication, stability; active) and v2 (communication only; made active in E).
insert into screening_v2.roles (id, title) values (_ba.xid(1), 'Auto bucket role');
insert into screening_v2.role_scorecard_versions (id, role_id, version, configuration_hash) values
  (_ba.xid(11), _ba.xid(1), 1, repeat('d', 64)), (_ba.xid(12), _ba.xid(1), 2, repeat('e', 64));
insert into screening_v2.role_scorecard_version_metrics
  (id, scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
select x.id, x.v, l.id, l.key, l.key, l.default_instruction, l.rubric, x.bps, x.ord
  from (values (_ba.xid(21), _ba.xid(11), 'communication', 5000, 0), (_ba.xid(22), _ba.xid(11), 'stability', 5000, 1),
               (_ba.xid(23), _ba.xid(12), 'communication', 10000, 0)) x(id, v, metric, bps, ord)
  join screening_v2.scorecard_metric_library l on l.key = x.metric;
update screening_v2.roles set active_scorecard_version_id = _ba.xid(11) where id = _ba.xid(1);

-- Job J1 (the interviewer's) and J2 (the admin's; archived in E).
insert into screening_v2.ashby_job_mappings
  (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, screening_mode, archived_at)
values
  (_ba.xid(31), 'auto-job-1', _ba.xid(1), _ba.uid(2), 'auto-stage-ai', 'auto-stage-ta', 'enabled', 'manual', 'phone_primary', null),
  (_ba.xid(32), 'auto-job-2', _ba.xid(1), _ba.uid(1), 'auto-stage-ai', 'auto-stage-ta', 'enabled', 'manual', 'phone_primary', null);

-- Candidates: 1, 2 the interviewer's; 3 the colleague's; 4..6 nobody's. Status keys auto_new / auto_old (2 reads
-- auto_hidden for a viewer). 1 added 2026-12-10, 2 added 2026-12-09 (India), the rest 2026-11-01.
insert into screening_v2.candidates (id, name, email, phone_e164, status, role_id, owner_id, created_at)
select _ba.cid(n), 'Auto Cand ' || n, 'auto.cand' || n || '@example.test', '+1555022800' || n, 'screened', _ba.xid(1),
       case when n in (1, 2) then _ba.uid(2) when n = 3 then _ba.uid(4) end, timestamptz '2026-11-01' + make_interval(mins => n)
  from generate_series(1, 6) n;
insert into screening_v2.candidate_list_facts
  (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
   latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, ashby_job_mapping_id,
   candidate_group, candidate_group_viewer, facts_version, source_stamp, source_claimed_at)
select c.id, c.role_id, c.owner_id, c.created_at, 'screened',
       case when n = 5 then 'auto_old' else 'auto_new' end,
       case when n = 5 then 'auto_old' when n = 2 then 'auto_hidden' else 'auto_new' end,
       false, 1, case when n = 6 then null else 60 + n end,
       case when n = 6 then null when n = 2 then 'hold' else 'advance' end, 'not_reviewed', false,
       case n when 1 then timestamptz '2026-12-10 12:00+05:30' when 2 then timestamptz '2026-12-09 12:00+05:30'
              else timestamptz '2026-11-01 12:00+05:30' end,
       case when n = 4 then _ba.xid(32) when n = 6 then null else _ba.xid(31) end,
       'in_process', 'in_process', 27, md5(c.id::text), now()
  from screening_v2.candidates c join generate_series(1, 6) n on c.id = _ba.cid(n);
delete from screening_v2.candidate_list_dirty;

-- ═══ A. Posture ═════════════════════════════════════════════════════════════
do $$
declare f record; s regprocedure;
begin
  perform _ba.ok(exists (select 1 from information_schema.columns where table_schema = 'screening_v2'
                          and table_name = 'candidate_buckets' and column_name = 'rule_params' and data_type = 'text'), 'rule_params column');
  for f in select p.oid::regprocedure as sig, p.prosecdef, p.proconfig
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'screening_v2' and p.proname like 'candidate\_bucket\_%' loop
    perform _ba.ok(f.prosecdef, f.sig || ' is security definer');
    perform _ba.ok(f.proconfig = array['search_path=pg_catalog, screening_v2'], f.sig || ' has only the search_path SET clause');
    perform _ba.ok(has_function_privilege('service_role', f.sig, 'execute')
               and not has_function_privilege('anon', f.sig, 'execute')
               and not has_function_privilege('authenticated', f.sig, 'execute')
               and not has_function_privilege('public', f.sig, 'execute'), f.sig || ' execute grants');
  end loop;
  foreach s in array array['screening_v2.candidate_bucket_rule_clean(jsonb)', 'screening_v2.candidate_bucket_rule_days(jsonb,date)',
      'screening_v2.candidate_bucket_owner_role(uuid)', 'screening_v2.candidate_bucket_rule_eval(uuid,jsonb,date)',
      'screening_v2.candidate_bucket_rule_query(uuid,date)', 'screening_v2.candidate_bucket_matches(uuid,uuid)',
      'screening_v2.candidate_bucket_form_encode(text)', 'screening_v2.candidate_bucket_rule_params(jsonb)',
      'screening_v2.candidate_bucket_create(uuid,text,text,uuid[],uuid,jsonb,text)']::regprocedure[] loop
    perform _ba.ok(s is not null, 'declared: ' || s::text);
  end loop;
  perform _ba.ok(to_regprocedure('screening_v2.candidate_bucket_create(uuid,text,text,uuid[],uuid)') is null, 'the five-argument create is gone');
  perform _ba.ok((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                   where n.nspname = 'screening_v2' and p.proname in ('candidate_bucket_member_ids', 'candidate_bucket_is_member')) = 2,
                 'no overload of the member readers');
  perform _ba.ok(not (select p.prosecdef from pg_proc p where p.oid = 'screening_v2.candidate_list_ids(jsonb,integer,uuid[])'::regprocedure)
             and (select p.proconfig from pg_proc p where p.oid = 'screening_v2.candidate_list_ids(jsonb,integer,uuid[])'::regprocedure)
                 = array['search_path=pg_catalog, screening_v2'], 'candidate_list_ids: invoker, search_path only');
  perform _ba.ok(not has_function_privilege('service_role', 'screening_v2.candidate_list_ids(jsonb,integer,uuid[])', 'execute')
             and not has_function_privilege('anon', 'screening_v2.candidate_list_ids(jsonb,integer,uuid[])', 'execute')
             and not has_function_privilege('authenticated', 'screening_v2.candidate_list_ids(jsonb,integer,uuid[])', 'execute')
             and not has_function_privilege('public', 'screening_v2.candidate_list_ids(jsonb,integer,uuid[])', 'execute'),
             'candidate_list_ids is no API role''s');
  perform _ba.ok(exists (select 1 from pg_constraint where conrelid = 'screening_v2.candidate_buckets'::regclass
                          and conname = 'chk_candidate_buckets_rule'), 'the rule check exists');
  perform _ba.ok(exists (select 1 from pg_trigger where tgrelid = 'screening_v2.candidate_buckets'::regclass
                          and tgname = 'trg_candidate_bucket_kind_guard' and not tgisinternal), 'the kind guard exists');
  perform _ba.ok(exists (select 1 from pg_trigger where tgrelid = 'screening_v2.candidate_bucket_members'::regclass
                          and tgname = 'trg_candidate_bucket_member_picked' and not tgisinternal), 'the member guard exists');
  perform _ba.ok((select c.convalidated from pg_constraint c where c.conrelid = 'screening_v2.candidate_buckets'::regclass
                   and c.conname = 'chk_candidate_buckets_id_not_nil'), 'the nil-id check exists and is validated');
  perform _ba.ok(to_regprocedure('screening_v2.candidate_bucket_kind_guard()') is null, 'no definer trigger function under the bucket prefix');
  foreach s in array array['screening_v2.enforce_candidate_bucket_kind_fixed()', 'screening_v2.enforce_candidate_bucket_member_picked()']::regprocedure[] loop
    perform _ba.ok(not (select p.prosecdef from pg_proc p where p.oid = s)
               and (select p.proconfig from pg_proc p where p.oid = s) = array['search_path=pg_catalog, screening_v2'],
               s::text || ': invoker, search_path only');
    perform _ba.ok(not has_function_privilege('anon', s, 'execute') and not has_function_privilege('authenticated', s, 'execute')
               and not has_function_privilege('public', s, 'execute'), s::text || ': no API role');
  end loop;
end $$;

-- ═══ B. The rule: cleaned, refused, limited ════════════════════════════════════
do $$
declare
  v jsonb;
  bad jsonb;
begin
  v := screening_v2.candidate_bucket_rule_clean(jsonb_build_object('statuses', jsonb_build_array('auto_new'), 'arriving', false,
         'resume', '[]'::jsonb, 'job_id', _ba.xid(31), 'job_state', null, 'rubric', jsonb_build_array(jsonb_build_object('key', 'stability', 'levels', jsonb_build_array(4))),
         'added', jsonb_build_object('preset', '30d'), 'scored', jsonb_build_object('from', '2026-12-01', 'to', '2026-12-02'), 'lead', 'warm'));
  perform _ba.ok(v = jsonb_build_object('statuses', jsonb_build_array('auto_new'), 'job_id', _ba.xid(31),
                   'rubric', jsonb_build_array(jsonb_build_object('key', 'stability', 'levels', jsonb_build_array(4))),
                   'added', jsonb_build_object('preset', '30d'), 'scored', jsonb_build_object('from', '2026-12-01', 'to', '2026-12-02'),
                   'lead', 'warm'), 'clean drops empty values and keeps the rest: ' || v::text);
  perform _ba.ok(screening_v2.candidate_bucket_rule_clean(v) = v, 'clean is idempotent');
  foreach bad in array array[
      '{"bucket": "02280000-0000-4000-b000-000000000001", "statuses": ["auto_new"]}', '{"terms": ["priya"]}', '{"q": "x"}',
      '{"statuses": ["auto_new"], "nonsense": 1}', '{}', '{"statuses": []}', '{"arriving": false}', '[]', 'null',
      '{"rubric": [{"key": "stability", "levels": [4]}]}', '{"statuses": "auto_new"}', '{"statuses": ["Bad Code"]}',
      '{"job_state": "drift"}', '{"review": "maybe"}', '{"lead": "hot"}', '{"ta": ["maybe"]}', '{"groups": ["nope"]}',
      '{"added": {"preset": "90d"}}', '{"added": {"from": "2026-12-02", "to": "2026-12-01"}}', '{"added": {"from": "2026-02-30", "to": "2026-03-01"}}',
      '{"added": {"from": "1999-01-01", "to": "1999-01-02"}}', '{"added": {"preset": "7d", "from": "2026-12-01"}}', '{"added": "7d"}',
      '{"owner_id": null, "statuses": ["auto_new"]}', '{"order": "default", "statuses": ["auto_new"]}', '{"added_from": "2026-12-01"}'
    ]::jsonb[] loop
    begin
      perform screening_v2.candidate_bucket_rule_clean(bad);
      raise exception 'ba FAIL: clean accepted %', bad;
    exception when sqlstate '22023' then
      perform _ba.ok(sqlerrm = 'invalid_rule', 'clean refuses with invalid_rule: ' || bad::text);
    end;
  end loop;

  -- create: the rule, refusals answered as invalid_rule; a picked bucket made with five named arguments as before.
  v := _ba.mkauto('NEW', 1, 'New this month', '{"statuses": ["auto_new"]}');
  perform _ba.ok((v->>'ok')::boolean and v->'bucket'->>'kind' = 'auto' and v->'bucket'->'size' = 'null'::jsonb
                 and (v->>'added')::int = 0, 'create an automatic bucket: ' || v::text);
  perform _ba.ok((select b.kind = 'auto' and b.rule = '{"statuses": ["auto_new"]}'::jsonb and b.rule_params = 'status=auto_new'
                    from screening_v2.candidate_buckets b where b.id = _ba.b('NEW')), 'stored kind, rule, and the address written from the rule (not ''x=1'')');
  -- What was sent is never stored: search text in p_rule_params and a value the cleaner drops leave no trace.
  v := screening_v2.candidate_bucket_create(p_user => _ba.uid(1), p_name => 'Sent with search', p_colour => null, p_ids => null,
         p_scope_owner => null, p_rule => '{"statuses": ["auto_new"], "arriving": false}', p_rule_params => 'status=auto_new&q=Priya%20Sharma');
  perform _ba.ok((v->>'ok')::boolean and (select b.rule = '{"statuses": ["auto_new"]}'::jsonb and b.rule_params = 'status=auto_new'
                    from screening_v2.candidate_buckets b where b.id = (v->'bucket'->>'id')::uuid), 'stored: the cleaned rule and its own address: ' || v::text);
  delete from screening_v2.candidate_buckets where id = (v->'bucket'->>'id')::uuid;
  -- The address is the API's (lib/bucket-rule.ts ruleParamsOf; the same literals in bucket-rule.test.ts).
  perform _ba.ok(screening_v2.candidate_bucket_rule_params('{"statuses": ["auto_new", "hold"], "lead": "cold"}') = 'status=auto_new%2Chold&lead=cold',
                 'address of a short rule');
  perform _ba.ok(screening_v2.candidate_bucket_rule_params(jsonb_build_object(
      'statuses', jsonb_build_array('new', 'hold'), 'recommendations', jsonb_build_array('select'), 'resume', jsonb_build_array('pending'),
      'intake', jsonb_build_array('ashby'), 'arriving', true, 'assessed', true, 'role_id', '11111111-1111-4111-8111-111111111111',
      'job_id', '22222222-2222-4222-8222-222222222222', 'job_state', 'enabled', 'review', 'not_reviewed',
      'rubric', jsonb_build_array(jsonb_build_object('key', 'communication', 'levels', jsonb_build_array(3, 4)),
                                  jsonb_build_object('key', 'stability', 'levels', jsonb_build_array(1))),
      'ta', jsonb_build_array('accepted'), 'groups', jsonb_build_array('select', 'borderline'), 'lead', 'warm',
      'added', jsonb_build_object('preset', '7d'), 'scored', jsonb_build_object('from', '2026-12-01', 'to', '2026-12-10')))
    = 'status=new%2Chold&recommendation=select&resume=pending&intake=ashby&arriving=1&assessed=1'
      || '&role=11111111-1111-4111-8111-111111111111&ashby=active&job=22222222-2222-4222-8222-222222222222&review=not_reviewed'
      || '&rubric=communication%3A3.4%3Bstability%3A1&ta=accepted&group=select%2Cborderline&added=7d&scored=2026-12-01..2026-12-10&lead=warm',
    'address of a full rule, key for key');
  perform _ba.ok(screening_v2.candidate_bucket_rule_params('{"job_state": "paused", "added": {"from": "2026-12-01", "to": "2026-12-01"}}')
                 = 'ashby=paused&added=2026-12-01..2026-12-01', 'paused job state and a one-day range');
  perform _ba.ok(screening_v2.candidate_bucket_form_encode('a b,c:é*_-.~') = 'a+b%2Cc%3A%C3%A9*_-.%7E', 'form encoding as URLSearchParams');
  perform _ba.ok(not exists (select 1 from screening_v2.candidate_bucket_members where bucket_id = _ba.b('NEW')), 'no member rows');
  v := screening_v2.candidate_bucket_create(p_user => _ba.uid(1), p_name => 'Picked one', p_colour => 'blue',
         p_ids => array[_ba.cid(1)], p_scope_owner => null);
  perform _ba.ok((v->>'ok')::boolean and v->'bucket'->>'kind' = 'picked' and (v->>'added')::int = 1, 'a picked bucket as before');
  insert into _ba.ctx values ('PICK', (v->'bucket'->>'id')::uuid);
  foreach bad in array array['{"bucket": "02280000-0000-4000-b000-000000000001", "statuses": ["auto_new"]}', '{"terms": ["x"]}',
      '{"statuses": ["auto_new"], "nonsense": true}', '{}', '{"rubric": [{"key": "stability", "levels": [4]}]}']::jsonb[] loop
    v := screening_v2.candidate_bucket_create(p_user => _ba.uid(1), p_name => 'Bad rule', p_colour => null, p_ids => null,
           p_scope_owner => null, p_rule => bad, p_rule_params => 'x=1');
    perform _ba.ok(v = '{"ok": false, "code": "invalid_rule"}'::jsonb, 'create refuses ' || bad::text || ': ' || v::text);
  end loop;
  v := screening_v2.candidate_bucket_create(p_user => _ba.uid(1), p_name => 'Both', p_colour => null, p_ids => array[_ba.cid(1)],
         p_scope_owner => null, p_rule => '{"statuses": ["auto_new"]}', p_rule_params => 'x=1');
  perform _ba.ok(v->>'code' = 'invalid_rule', 'ids and a rule together');
  v := screening_v2.candidate_bucket_create(p_user => _ba.uid(1), p_name => 'No params', p_colour => null, p_ids => null,
         p_scope_owner => null, p_rule => '{"statuses": ["auto_new"]}', p_rule_params => null);
  perform _ba.ok(v->>'code' = 'invalid_rule', 'a rule without its address');
  v := screening_v2.candidate_bucket_create(p_user => _ba.uid(1), p_name => 'Params only', p_colour => null, p_ids => null,
         p_scope_owner => null, p_rule => null, p_rule_params => 'x=1');
  perform _ba.ok(v->>'code' = 'invalid_rule', 'an address without a rule');
  v := screening_v2.candidate_bucket_create(p_user => _ba.uid(1), p_name => 'Long params', p_colour => null, p_ids => null,
         p_scope_owner => null, p_rule => '{"statuses": ["auto_new"]}', p_rule_params => repeat('a', 4097));
  perform _ba.ok(v->>'code' = 'invalid_rule', 'an address over 4096 bytes');
  -- A job nobody has is stale at creation (the list would drop it and widen).
  v := _ba.mkauto('X', 2, 'No such job', jsonb_build_object('job_id', _ba.xid(39)));
  perform _ba.ok(v->>'code' = 'invalid_rule', 'a rule already stale is refused: ' || v::text);
  -- 0240: a job somebody else mapped is as good as their own to an interviewer, and lists its people.
  v := _ba.mkauto('IVYJ2', 2, 'Not my job', jsonb_build_object('job_id', _ba.xid(32)));
  perform _ba.ok((v->>'ok')::boolean and _ba.rows(_ba.open(2, 'IVYJ2')) = array[_ba.cid(4)],
                 'an interviewer on somebody else''s job: ' || v::text);
  v := _ba.mkauto('NEW', 1, 'new this MONTH', '{"statuses": ["auto_new"]}');
  perform _ba.ok(v->>'code' = 'name_taken', 'names are unique across both kinds');
end $$;

-- ═══ C. Worked out at read time ════════════════════════════════════════════════
do $$
declare
  v jsonb;
begin
  v := _ba.open(1, 'NEW');
  perform _ba.ok(_ba.sorted(_ba.rows(v)) = _ba.set_of(1, 2, 3, 4, 6), 'the admin owner sees every match: ' || v::text);
  perform _ba.ok((v->>'total')::int = 5 and v->'total_capped' = 'false'::jsonb and v->'paused' = 'false'::jsonb
                 and v->'stale' = 'null'::jsonb and v->>'rule_params' = 'status=auto_new' and jsonb_typeof(v->'facts_as_of') = 'string'
                 and jsonb_typeof(v->'shares') = 'array', 'the auto fields');
  perform _ba.ok(not exists (select 1 from jsonb_array_elements(v->'rows') r where r->'added_at' <> 'null'::jsonb or not (r->>'can_open')::boolean),
                 'rows: added_at null, the owner can open each');
  perform _ba.ok(v->'rows'->0 ? 'marks' and v->'rows'->0 ? 'message_count' and v->'rows'->0 ? 'status' and not (v::text ~* '@example\.test|\+1555'),
                 'the row shape of release 1, no email or phone');
  perform _ba.ok((select (c->>'size') is null and c->>'kind' = 'auto' from jsonb_array_elements(screening_v2.candidate_bucket_list(_ba.uid(1))->'buckets') c
                   where (c->>'id')::uuid = _ba.b('NEW')), 'the list card: size null');
  perform _ba.ok((screening_v2.candidate_bucket_list(_ba.uid(1))->>'auto')::boolean, 'the list says auto');
  v := _ba.open(1, 'PICK');
  perform _ba.ok(v->'total' = 'null'::jsonb and v->'paused' = 'false'::jsonb and v->'rule_params' = 'null'::jsonb
                 and _ba.rows(v) = array[_ba.cid(1)] and v->'rows'->0->'added_at' <> 'null'::jsonb, 'a picked bucket opens as before');

  -- A new matching person is in without any insert into the bucket.
  insert into screening_v2.candidates (id, name, email, status, role_id, created_at)
  values (_ba.cid(7), 'Auto Cand 7', 'auto.cand7@example.test', 'screened', _ba.xid(1), timestamptz '2026-11-01');
  insert into screening_v2.candidate_list_facts
    (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
     latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, candidate_group, candidate_group_viewer,
     facts_version, source_stamp, source_claimed_at)
  values (_ba.cid(7), _ba.xid(1), null, now(), 'screened', 'auto_new', 'auto_new', false, 1, 70, 'advance', 'not_reviewed', false,
          timestamptz '2026-11-01', 'in_process', 'in_process', 27, md5('c7'), now());
  delete from screening_v2.candidate_list_dirty;
  perform _ba.ok(_ba.cid(7) = any(_ba.rows(_ba.open(1, 'NEW'))), 'a new match is in on the next read');
  perform _ba.ok(not exists (select 1 from screening_v2.candidate_bucket_members where bucket_id = _ba.b('NEW')), 'still no member rows');

  -- 7 gets a message, then stops matching: gone from the rows, the thread stays readable and closed; back again.
  v := screening_v2.candidate_bucket_post(_ba.uid(1), _ba.b('NEW'), _ba.cid(7), 'yes', 'strong');
  perform _ba.ok((v->>'ok')::boolean, 'a post to someone who matches: ' || v::text);
  v := screening_v2.candidate_bucket_thread(_ba.uid(1), _ba.b('NEW'), _ba.cid(7));
  perform _ba.ok(v->'can_post' = 'true'::jsonb and v->'matches' = 'true'::jsonb and jsonb_array_length(v->'messages') = 1, 'thread while matching');
  update screening_v2.candidate_list_facts set status_key = 'auto_old', status_key_viewer = 'auto_old' where candidate_id = _ba.cid(7);
  v := _ba.open(1, 'NEW');
  perform _ba.ok(not (_ba.cid(7) = any(_ba.rows(v))) and (v->>'total')::int = 5, 'stopped matching: gone on the next read');
  perform _ba.ok((v->'bucket'->>'messages')::int = 1 and (v->'bucket'->>'marked')::int = 1, 'the card still counts its messages and marks');
  v := screening_v2.candidate_bucket_thread(_ba.uid(1), _ba.b('NEW'), _ba.cid(7));
  perform _ba.ok((v->>'ok')::boolean and v->'can_post' = 'false'::jsonb and v->'matches' = 'false'::jsonb
                 and jsonb_array_length(v->'messages') = 1, 'the thread stays readable, closed: ' || v::text);
  v := screening_v2.candidate_bucket_post(_ba.uid(1), _ba.b('NEW'), _ba.cid(7), null, 'more');
  perform _ba.ok(v = '{"ok": false, "code": "not_matching"}'::jsonb, 'a post to someone who no longer matches');
  perform _ba.ok(screening_v2.candidate_bucket_thread(_ba.uid(1), _ba.b('NEW'), _ba.cid(5)) = '{"ok": false, "code": "not_found"}'::jsonb,
                 'no match and no message: not_found');
  perform _ba.ok(screening_v2.candidate_bucket_post(_ba.uid(1), _ba.b('NEW'), _ba.cid(5), 'yes', null) = '{"ok": false, "code": "not_matching"}'::jsonb,
                 'never matched: not_matching');
  update screening_v2.candidate_list_facts set status_key = 'auto_new', status_key_viewer = 'auto_new' where candidate_id = _ba.cid(7);
  v := _ba.open(1, 'NEW');
  perform _ba.ok(_ba.cid(7) = any(_ba.rows(v)) and (select (r->>'message_count')::int = 1 and jsonb_array_length(r->'marks') = 1
                   from jsonb_array_elements(v->'rows') r where (r->>'candidate_id')::uuid = _ba.cid(7)), 'back again, with its message and mark');
end $$;

-- ═══ D. Presets move with p_today; picked ranges stay ══════════════════════════
do $$
declare
  v jsonb;
  ids uuid[];
begin
  perform _ba.mkauto('TODAY', 1, 'Added today', '{"added": {"preset": "today"}, "statuses": ["auto_new"]}');
  perform _ba.mkauto('WEEK', 1, 'Added this week', '{"added": {"preset": "7d"}, "statuses": ["auto_new"]}');
  perform _ba.mkauto('RANGE', 1, 'Added 9 Dec', '{"added": {"from": "2026-12-09", "to": "2026-12-09"}}');
  v := screening_v2.candidate_bucket_rule_query(_ba.b('TODAY'), date '2026-12-10');
  perform _ba.ok(v->'query'->>'added_from' = '2026-12-10' and v->'query'->>'added_to' = '2026-12-10', 'today on 10 Dec: ' || v::text);
  ids := array(select screening_v2.candidate_list_ids(v->'query', 500, null));
  perform _ba.ok(ids = array[_ba.cid(1)], 'today on 10 Dec is candidate 1');
  ids := array(select screening_v2.candidate_list_ids((screening_v2.candidate_bucket_rule_query(_ba.b('TODAY'), date '2026-12-09'))->'query', 500, null));
  perform _ba.ok(ids = array[_ba.cid(2)], 'today on 9 Dec is candidate 2');
  v := screening_v2.candidate_bucket_rule_query(_ba.b('WEEK'), date '2026-12-15');
  perform _ba.ok(v->'query'->>'added_from' = '2026-12-09' and v->'query'->>'added_to' = '2026-12-15', '7d is the last seven India days');
  perform _ba.ok(_ba.sorted(array(select screening_v2.candidate_list_ids(v->'query', 500, null))) = _ba.set_of(1, 2), '7d on 15 Dec');
  perform _ba.ok(not exists (select screening_v2.candidate_list_ids((screening_v2.candidate_bucket_rule_query(_ba.b('WEEK'), date '2026-12-17'))->'query', 500, null)),
                 '7d on 17 Dec: nobody');
  v := screening_v2.candidate_bucket_rule_query(_ba.b('WEEK'), date '2026-12-10');
  perform _ba.ok(v->'query'->>'added_from' = '2026-12-04', 'the preset moved with p_today');
  v := screening_v2.candidate_bucket_rule_eval(_ba.uid(1), '{"added": {"preset": "yesterday"}}', date '2026-12-10');
  perform _ba.ok(v->'query'->>'added_from' = '2026-12-09' and v->'query'->>'added_to' = '2026-12-09', 'yesterday');
  v := screening_v2.candidate_bucket_rule_eval(_ba.uid(1), '{"scored": {"preset": "30d"}}', date '2026-12-31');
  perform _ba.ok(v->'query'->>'scored_from' = '2026-12-02' and v->'query'->>'scored_to' = '2026-12-31', '30d scored');
  foreach v in array array[screening_v2.candidate_bucket_rule_query(_ba.b('RANGE'), date '2026-12-10'),
                           screening_v2.candidate_bucket_rule_query(_ba.b('RANGE'), date '2027-06-01')] loop
    perform _ba.ok(v->'query'->>'added_from' = '2026-12-09' and v->'query'->>'added_to' = '2026-12-09', 'a picked range stays');
  end loop;
  perform _ba.ok(screening_v2.candidate_bucket_rule_query(_ba.b('PICK')) is null, 'a picked bucket has no rule query');
end $$;

-- ═══ E. The owner's scope now; paused; stale ════════════════════════════════════
do $$
declare
  v jsonb;
  q jsonb;
begin
  -- Interviewer (0240): everybody who matches, whoever owns them (1, 2 theirs; 3 the colleague's; 4, 6, 7 nobody's).
  perform _ba.mkauto('IVY', 2, 'Ivy new', '{"statuses": ["auto_new"]}');
  v := _ba.open(2, 'IVY');
  perform _ba.ok(_ba.sorted(_ba.rows(v)) = _ba.set_of(1, 2, 3, 4, 6, 7) and (v->>'total')::int = 6, 'interviewer scope: ' || v::text);
  perform _ba.ok((select bool_and((r->>'can_open')::boolean) from jsonb_array_elements(v->'rows') r), 'the interviewer can open each');
  -- An API from before M056 still sends the interviewer's own scope: the same people, masked but for their own.
  v := _ba.open(2, 'IVY', true, 2);
  perform _ba.ok(_ba.sorted(_ba.rows(v)) = _ba.set_of(1, 2, 3, 4, 6, 7)
                 and (select bool_and(((r->>'can_open')::boolean) = ((r->>'candidate_id')::uuid in (_ba.cid(1), _ba.cid(2))))
                         and bool_and((r->>'can_open')::boolean or (r->'score' = 'null'::jsonb and r->'status' = 'null'::jsonb
                                                                    and r->'recommendation' = 'null'::jsonb))
                        from jsonb_array_elements(v->'rows') r), 'an older API masks the people who are not theirs: ' || v::text);
  perform _ba.ok(screening_v2.candidate_bucket_rule_query(_ba.b('IVY'))->'query'->'owner_id' = 'null'::jsonb
                 and (screening_v2.candidate_bucket_rule_query(_ba.b('IVY'))->'query'->>'staff')::boolean
                 and not (screening_v2.candidate_bucket_rule_query(_ba.b('IVY'))->'query'->>'with_phone')::boolean, 'interviewer query');
  perform _ba.mkauto('IVYJOB', 2, 'Ivy job one', jsonb_build_object('job_id', _ba.xid(31)));
  perform _ba.ok(_ba.sorted(_ba.rows(_ba.open(2, 'IVYJOB'))) = _ba.set_of(1, 2, 3, 5), 'interviewer on a job: everybody on it');
  -- Viewer: not staff, reads the viewer's status (candidate 2 reads auto_hidden), unscoped.
  perform _ba.mkauto('VIC', 3, 'Vic new', '{"statuses": ["auto_new"]}');
  v := _ba.open(3, 'VIC', false, null);
  perform _ba.ok(_ba.sorted(_ba.rows(v)) = _ba.set_of(1, 3, 4, 6, 7), 'viewer scope: ' || v::text);
  perform _ba.ok(not (screening_v2.candidate_bucket_rule_query(_ba.b('VIC'))->'query'->>'staff')::boolean, 'viewer query not staff');

  -- Dee (admin) disabled, then downgraded.
  perform _ba.mkauto('DEE', 6, 'Dee new', '{"statuses": ["auto_new"]}');
  perform _ba.ok(jsonb_array_length(_ba.open(6, 'DEE')->'rows') = 6, 'Dee as admin sees all six');
  update screening_v2.email_allowlist set active = false where linked_user_id = _ba.uid(6);
  v := _ba.open(6, 'DEE');
  perform _ba.ok(v->'paused' = 'true'::jsonb and jsonb_array_length(v->'rows') = 0 and (v->>'total')::int = 0 and v->'stale' = 'null'::jsonb,
                 'a disabled owner: paused, nobody: ' || v::text);
  update screening_v2.email_allowlist set active = true where linked_user_id = _ba.uid(6);
  update screening_v2.recruiter_memberships set role = 'viewer' where user_id = _ba.uid(6);
  perform _ba.ok(_ba.open(6, 'DEE')->'paused' = 'true'::jsonb, 'membership and allowlist disagree: paused');
  update screening_v2.email_allowlist set role = 'interviewer' where linked_user_id = _ba.uid(6);
  update screening_v2.recruiter_memberships set role = 'interviewer' where user_id = _ba.uid(6);
  v := _ba.open(6, 'DEE');
  perform _ba.ok(v->'paused' = 'false'::jsonb and _ba.sorted(_ba.rows(v)) = _ba.set_of(1, 2, 3, 4, 6, 7),
                 'an interviewer who owns nobody sees what they saw as an admin: ' || v::text);
  update auth.users set banned_until = now() + interval '1 day' where id = _ba.uid(6);
  perform _ba.ok(_ba.open(6, 'DEE')->'paused' = 'true'::jsonb, 'a banned owner: paused');
  update auth.users set banned_until = null, raw_app_meta_data = '{"active": false}' where id = _ba.uid(6);
  perform _ba.ok(_ba.open(6, 'DEE')->'paused' = 'true'::jsonb, 'app_metadata active false: paused');
  update auth.users set raw_app_meta_data = null, deleted_at = now() where id = _ba.uid(6);
  perform _ba.ok(_ba.open(6, 'DEE')->'paused' = 'true'::jsonb, 'a deleted login: paused');
  perform _ba.ok(screening_v2.candidate_bucket_owner_role(gen_random_uuid()) is null and screening_v2.candidate_bucket_owner_role(null) is null
                 and screening_v2.candidate_bucket_owner_role(_ba.uid(5)) is null, 'no role: unknown, null, a login with no entry');
  perform _ba.ok(screening_v2.candidate_bucket_owner_role(_ba.uid(1)) = 'admin', 'admin role');

  -- Eve (admin): each guard of the owner's role on its own. Entry and membership both off (as 0133 leaves them after
  -- the next sign-in, or the admin page turns both off): no role back.
  perform _ba.mkuser(7, 'auto.eve@interviewkickstart.com', 'Eve Auto', 'admin');
  perform _ba.mkauto('EVE', 7, 'Eve new', '{"statuses": ["auto_new"]}');
  perform _ba.ok(_ba.open(7, 'EVE')->'paused' = 'false'::jsonb and jsonb_array_length(_ba.open(7, 'EVE')->'rows') > 0, 'Eve reads as admin');
  update screening_v2.email_allowlist set active = false where linked_user_id = _ba.uid(7);
  update screening_v2.recruiter_memberships set active = false where user_id = _ba.uid(7);
  v := _ba.open(7, 'EVE');
  perform _ba.ok(v->'paused' = 'true'::jsonb and jsonb_array_length(v->'rows') = 0, 'entry and membership both inactive: paused: ' || v::text);
  update screening_v2.email_allowlist set active = true where linked_user_id = _ba.uid(7);
  update screening_v2.recruiter_memberships set active = true where user_id = _ba.uid(7);
  -- Her entry linked to another login (5 has no entry of its own).
  update screening_v2.email_allowlist set linked_user_id = _ba.uid(5) where email_normalized = 'auto.eve@interviewkickstart.com';
  perform _ba.ok(_ba.open(7, 'EVE')->'paused' = 'true'::jsonb and screening_v2.candidate_bucket_owner_role(_ba.uid(7)) is null,
                 'the entry linked to another login: paused');
  update screening_v2.email_allowlist set linked_user_id = _ba.uid(7) where email_normalized = 'auto.eve@interviewkickstart.com';
  -- An unconfirmed login.
  update auth.users set email_confirmed_at = null where id = _ba.uid(7);
  perform _ba.ok(_ba.open(7, 'EVE')->'paused' = 'true'::jsonb, 'an unconfirmed login: paused');
  update auth.users set email_confirmed_at = now() - interval '1 day' where id = _ba.uid(7);
  -- An anonymous login.
  update auth.users set is_anonymous = true where id = _ba.uid(7);
  perform _ba.ok(_ba.open(7, 'EVE')->'paused' = 'true'::jsonb, 'an anonymous login: paused');
  update auth.users set is_anonymous = false where id = _ba.uid(7);
  perform _ba.ok(_ba.open(7, 'EVE')->'paused' = 'false'::jsonb, 'Eve restored');

  -- Candidate 1 moved from the interviewer (2) to the colleague (4) before the facts refresher ran: the facts still
  -- say 2. Scoped to 2 (a query that carries an owner), the page does not list 1, and neither do the ids. The
  -- interviewer's bucket is not scoped (0240), so it keeps 1.
  update screening_v2.candidates set owner_id = _ba.uid(4) where id = _ba.cid(1);
  delete from screening_v2.candidate_list_dirty;
  perform _ba.ok((select f.owner_id from screening_v2.candidate_list_facts f where f.candidate_id = _ba.cid(1)) = _ba.uid(2), 'the facts are stale');
  foreach q in array array[_ba.q(jsonb_build_object('owner_id', _ba.uid(2), 'job_id', _ba.xid(31))),
                           screening_v2.candidate_bucket_rule_query(_ba.b('IVYJOB'))->'query'] loop
    v := screening_v2.candidate_list_page(q, 50);
    perform _ba.ok(array(select screening_v2.candidate_list_ids(q, 50, null))
                   = array(select (r->>'id')::uuid from jsonb_array_elements(v->'rows') with ordinality e(r, i) order by i),
                   'ids = page with a stale facts owner: ' || q::text);
  end loop;
  q := _ba.q(jsonb_build_object('owner_id', _ba.uid(2), 'job_id', _ba.xid(31)));
  perform _ba.ok(array(select screening_v2.candidate_list_ids(q, 50, null)) = array[_ba.cid(2)],
                 'scoped to an owner: a candidate moved away is not the old owner''s');
  perform _ba.ok(not exists (select screening_v2.candidate_list_ids(q, 1, array[_ba.cid(1)])), 'nor does it match for them');
  v := _ba.open(2, 'IVYJOB');
  perform _ba.ok(_ba.sorted(_ba.rows(v)) = _ba.set_of(1, 2, 3, 5) and (v->>'total')::int = 4
                 and screening_v2.candidate_bucket_matches(_ba.b('IVYJOB'), _ba.cid(1)), 'the bucket keeps them: ' || v::text);
  update screening_v2.candidates set owner_id = _ba.uid(2) where id = _ba.cid(1);
  delete from screening_v2.candidate_list_dirty;

  -- Stale: a job archived; a metric the job's agent no longer offers; a filter the list no longer reads.
  perform _ba.mkauto('J2', 1, 'Job two', jsonb_build_object('job_id', _ba.xid(32)));
  perform _ba.ok(_ba.rows(_ba.open(1, 'J2')) = array[_ba.cid(4)], 'job two lists candidate 4');
  update screening_v2.ashby_job_mappings set archived_at = now(), status = 'paused' where id = _ba.xid(32);
  v := _ba.open(1, 'J2');
  perform _ba.ok(v->>'stale' = 'job' and jsonb_array_length(v->'rows') = 0 and (v->>'total')::int = 0 and v->'paused' = 'false'::jsonb,
                 'an archived job: stale job, nobody (never the wider list): ' || v::text);
  update screening_v2.ashby_job_mappings set archived_at = null, status = 'enabled' where id = _ba.xid(32);
  perform _ba.mkauto('RUB', 1, 'Stable ones', jsonb_build_object('job_id', _ba.xid(31),
            'rubric', jsonb_build_array(jsonb_build_object('key', 'stability', 'levels', jsonb_build_array(4)))));
  perform _ba.ok(_ba.open(1, 'RUB')->'stale' = 'null'::jsonb, 'an offered metric is not stale');
  update screening_v2.roles set active_scorecard_version_id = _ba.xid(12) where id = _ba.xid(1);
  v := _ba.open(1, 'RUB');
  perform _ba.ok(v->>'stale' = 'metric' and jsonb_array_length(v->'rows') = 0, 'a retired metric: stale metric: ' || v::text);
  update screening_v2.roles set active_scorecard_version_id = _ba.xid(11) where id = _ba.xid(1);
  perform _ba.ok(screening_v2.candidate_bucket_rule_eval(_ba.uid(1), '{"statuses": ["auto_new"], "zone": "x"}') = '{"stale": "filter"}'::jsonb,
                 'a key the rule no longer takes: stale filter');
  perform _ba.ok(screening_v2.candidate_bucket_rule_eval(_ba.uid(1), '{"statuses": ["auto_new"], "arriving": false}') = '{"stale": "filter"}'::jsonb,
                 'a stored rule that is not in clean form: stale filter');
  perform _ba.ok(screening_v2.candidate_bucket_rule_eval(_ba.uid(1), '{"lead": "hot"}') = '{"stale": "filter"}'::jsonb, 'a value no longer read');
  perform _ba.ok(screening_v2.candidate_bucket_rule_eval(_ba.uid(6), '{"zone": 1}') = '{"paused": true}'::jsonb, 'paused is said before stale');
  -- The same stored rule read through the bucket: forced past the guard as a later migration would leave it.
  alter table screening_v2.candidate_buckets disable trigger trg_candidate_bucket_kind_guard;
  update screening_v2.candidate_buckets set rule = '{"statuses": ["auto_new"], "zone": "x"}' where id = _ba.b('IVY');
  alter table screening_v2.candidate_buckets enable trigger trg_candidate_bucket_kind_guard;
  v := _ba.open(2, 'IVY', true, 2);
  perform _ba.ok(v->>'stale' = 'filter' and jsonb_array_length(v->'rows') = 0, 'stale filter through the bucket');
  perform _ba.ok(not screening_v2.candidate_bucket_matches(_ba.b('IVY'), _ba.cid(1)), 'a stale bucket matches nobody');
end $$;

-- ═══ F. Hand edits refused; for-candidate ═════════════════════════════════════
do $$
declare
  v jsonb;
begin
  perform _ba.ok(screening_v2.candidate_bucket_edit_members(_ba.uid(1), _ba.b('NEW'), array[_ba.cid(5)], null, null)
                 = '{"ok": false, "code": "auto_bucket"}'::jsonb, 'add: auto_bucket');
  perform _ba.ok(screening_v2.candidate_bucket_edit_members(_ba.uid(1), _ba.b('NEW'), null, array[_ba.cid(1)], null)
                 = '{"ok": false, "code": "auto_bucket"}'::jsonb, 'remove: auto_bucket');
  perform _ba.ok(screening_v2.candidate_bucket_move(_ba.uid(1), _ba.b('PICK'), _ba.b('NEW'), array[_ba.cid(1)], null)
                 = '{"ok": false, "code": "auto_bucket"}'::jsonb, 'move into: auto_bucket');
  perform _ba.ok(screening_v2.candidate_bucket_move(_ba.uid(1), _ba.b('NEW'), _ba.b('PICK'), array[_ba.cid(1)], null)
                 = '{"ok": false, "code": "auto_bucket"}'::jsonb, 'move out of: auto_bucket');
  perform _ba.ok(screening_v2.candidate_bucket_edit_members(_ba.uid(2), _ba.b('NEW'), array[_ba.cid(5)], null, null)
                 = '{"ok": false, "code": "not_found"}'::jsonb, 'not the owner: not_found first');
  perform _ba.ok(screening_v2.candidate_bucket_move(_ba.uid(1), _ba.b('NEW'), _ba.b('NEW'), array[_ba.cid(1)], null)
                 = '{"ok": false, "code": "same_bucket"}'::jsonb, 'same_bucket first');
  perform _ba.ok(_ba.rows(_ba.open(1, 'PICK')) = array[_ba.cid(1)], 'the picked side is unchanged');
  -- for-candidate: never the automatic bucket in `mine`; in `visible` only with a message for that candidate.
  v := screening_v2.candidate_bucket_for_candidate(_ba.uid(1), _ba.cid(7), null);
  perform _ba.ok(not exists (select 1 from jsonb_array_elements(v->'mine') m where (m->>'id')::uuid in (select c.v from _ba.ctx c where c.k in ('NEW', 'TODAY', 'WEEK'))),
                 'mine lists picked buckets only');
  perform _ba.ok(exists (select 1 from jsonb_array_elements(v->'visible') m where (m->>'id')::uuid = _ba.b('NEW') and (m->>'messages')::int = 1),
                 'visible: the automatic bucket holding a message for 7');
  v := screening_v2.candidate_bucket_for_candidate(_ba.uid(1), _ba.cid(1), null);
  perform _ba.ok(not exists (select 1 from jsonb_array_elements(v->'visible') m where (m->>'id')::uuid = _ba.b('NEW')),
                 'visible: not an automatic bucket with no message for 1 (no evaluation)');
  perform _ba.ok(exists (select 1 from jsonb_array_elements(v->'visible') m where (m->>'id')::uuid = _ba.b('PICK')), 'visible: the picked bucket');
end $$;

-- ═══ G. candidate_list_ids is the page's ids, in order ═════════════════════════
do $$
declare
  q jsonb;
  page uuid[];
  ids uuid[];
begin
  foreach q in array array[
      _ba.q(), _ba.q('{"statuses": ["auto_new"]}'), _ba.q('{"recommendations": ["advance"]}'),
      _ba.q(jsonb_build_object('job_id', _ba.xid(31))), _ba.q(jsonb_build_object('role_id', _ba.xid(1), 'assessed', true)),
      _ba.q('{"added_from": "2026-12-09", "added_to": "2026-12-10"}'), _ba.q('{"review": "not_reviewed", "order": "arrivals_in_place"}'),
      _ba.q(jsonb_build_object('job_id', _ba.xid(31), 'rubric', jsonb_build_array(jsonb_build_object('key', 'stability', 'levels', jsonb_build_array(4))))),
      _ba.q('{"groups": ["in_process"], "lead": "warm"}'), _ba.q('{"ta": ["pending"]}'), _ba.q('{"order": "score_desc"}'),
      _ba.q(jsonb_build_object('owner_id', _ba.uid(2))), _ba.q('{"staff": false, "statuses": ["auto_new"]}'),
      (screening_v2.candidate_bucket_rule_query(_ba.b('WEEK'), date '2026-12-15'))->'query',
      (screening_v2.candidate_bucket_rule_query(_ba.b('NEW')))->'query'
    ] loop
    select coalesce(array_agg((r->>'id')::uuid order by i), array[]::uuid[]) into page
      from jsonb_array_elements(screening_v2.candidate_list_page(q, 50)->'rows') with ordinality e(r, i);
    ids := array(select screening_v2.candidate_list_ids(q, 50, null));
    perform _ba.ok(ids = page, 'list ids = page ids for ' || q::text || ': ' || ids::text || ' vs ' || page::text);
    -- p_only narrows to the given ids, in the same order; the cap holds.
    perform _ba.ok(array(select screening_v2.candidate_list_ids(q, 50, array[_ba.cid(1), _ba.cid(4), _ba.cid(9)]))
                   = array(select x from unnest(page) x where x in (_ba.cid(1), _ba.cid(4))), 'p_only for ' || q::text);
    perform _ba.ok(cardinality(array(select screening_v2.candidate_list_ids(q, 1, null))) = least(1, cardinality(page)), 'cap 1');
  end loop;
  begin
    perform screening_v2.candidate_list_ids(_ba.q(jsonb_build_object('bucket', _ba.b('PICK'))), 50, null);
    raise exception 'ba FAIL: a bucket in the query was accepted';
  exception when sqlstate '22023' then
    perform _ba.ok(sqlerrm = 'candidate_list_ids_bucket', 'a bucket in the query is refused');
  end;
  perform _ba.ok(cardinality(array(select screening_v2.candidate_list_ids(_ba.q('{"bucket": null}'), 50, null))) > 0, 'a null bucket is no bucket');
  foreach q in array array['0', '50001', null]::jsonb[] loop
    begin
      perform screening_v2.candidate_list_ids(_ba.q(), (q #>> '{}')::int, null);
      raise exception 'ba FAIL: cap % accepted', q;
    exception when sqlstate '22023' then
      perform _ba.ok(sqlerrm = 'candidate_list_limit', 'cap refused: ' || coalesce(q::text, 'null'));
    end;
  end loop;
end $$;

-- ═══ H. Masking for a shared interviewer and a shared viewer ═══════════════════
do $$
declare
  v jsonb;
begin
  perform screening_v2.candidate_bucket_share(_ba.uid(1), _ba.b('NEW'), 'auto.col@interviewkickstart.com');
  perform screening_v2.candidate_bucket_share(_ba.uid(1), _ba.b('NEW'), 'auto.shared@dexity.com');
  -- The colleague interviewer: the owner's rows, masked where the candidate is not theirs (release 1's o.can).
  v := _ba.open(4, 'NEW', true, 4);
  perform _ba.ok(_ba.sorted(_ba.rows(v)) = _ba.set_of(1, 2, 3, 4, 6, 7), 'the colleague reads the owner''s matches: ' || v::text);
  perform _ba.ok((select bool_and(((r->>'can_open')::boolean) = ((r->>'candidate_id')::uuid = _ba.cid(3)))
                    and bool_and((r->>'can_open')::boolean or (r->'score' = 'null'::jsonb and r->'status' = 'null'::jsonb and r->'recommendation' = 'null'::jsonb))
                    from jsonb_array_elements(v->'rows') r), 'masked except the colleague''s own candidate');
  perform _ba.ok(v->'rule_params' = 'null'::jsonb and v->'shares' = 'null'::jsonb and (v->>'total')::int = 6, 'no rule_params or shares for a colleague');
  -- The shared viewer: unmasked (no scope), the viewer's status.
  v := _ba.open(5, 'NEW', false, null);
  perform _ba.ok(_ba.sorted(_ba.rows(v)) = _ba.set_of(1, 2, 3, 4, 6, 7), 'the shared viewer reads the owner''s matches');
  perform _ba.ok((select r->>'status' from jsonb_array_elements(v->'rows') r where (r->>'candidate_id')::uuid = _ba.cid(2)) = 'auto_hidden'
                 and v->'rule_params' = 'null'::jsonb, 'the viewer''s status, no rule_params');
  -- A colleague may post for someone who matches, and is refused for someone who does not.
  perform _ba.ok((screening_v2.candidate_bucket_post(_ba.uid(4), _ba.b('NEW'), _ba.cid(3), 'maybe', null)->>'ok')::boolean, 'colleague posts');
  perform _ba.ok(screening_v2.candidate_bucket_post(_ba.uid(5), _ba.b('NEW'), _ba.cid(5), 'yes', null)->>'code' = 'not_matching', 'colleague refused');
  -- Someone the bucket is not shared with: the one 404.
  perform _ba.ok(_ba.open(2, 'NEW', true, 2) = '{"ok": false, "code": "not_found"}'::jsonb, 'no access: not_found');
  perform _ba.ok(screening_v2.candidate_bucket_thread(_ba.uid(2), _ba.b('NEW'), _ba.cid(1)) = '{"ok": false, "code": "not_found"}'::jsonb, 'no access: thread');
end $$;

-- ═══ I. Notifications and the unread count without evaluation ════════════════════
do $$
declare
  v jsonb;
begin
  -- The colleague's post on 3 notified the owner. Pausing the owner (evaluation would list nobody) changes nothing
  -- in the bell: an automatic bucket's notifications need access only.
  perform _ba.ok(screening_v2.candidate_bucket_unread_count(_ba.uid(1), 'auto.admin@interviewkickstart.com') >= 1, 'the owner has an unread message');
  update screening_v2.email_allowlist set active = false where linked_user_id = _ba.uid(1);
  perform _ba.ok(_ba.open(1, 'NEW')->'paused' = 'true'::jsonb, 'the owner is paused now');
  perform _ba.ok(screening_v2.candidate_bucket_unread_count(_ba.uid(1), 'auto.admin@interviewkickstart.com') >= 1, 'still counted while paused');
  v := screening_v2.candidate_bucket_notifications(_ba.uid(1));
  perform _ba.ok(exists (select 1 from jsonb_array_elements(v->'items') i where (i->>'bucket_id')::uuid = _ba.b('NEW')
                          and (i->>'candidate_id')::uuid = _ba.cid(3) and (i->>'unread')::boolean), 'and listed: ' || v::text);
  -- The colleague still reads the thread of 3 (a message there) though nobody matches while the owner is paused.
  v := screening_v2.candidate_bucket_thread(_ba.uid(4), _ba.b('NEW'), _ba.cid(3));
  perform _ba.ok((v->>'ok')::boolean and v->'can_post' = 'false'::jsonb, 'thread readable while paused, closed');
  update screening_v2.email_allowlist set active = true where linked_user_id = _ba.uid(1);
  -- The owner reading the bell marks nothing; the count is the same after the list was read.
  perform _ba.ok((screening_v2.candidate_bucket_notifications(_ba.uid(1))->>'unread')::int
                 = screening_v2.candidate_bucket_unread_count(_ba.uid(1), 'auto.admin@interviewkickstart.com'), 'the bell''s count is the unread count');
end $$;

-- ═══ K. Total and rows from one read: 499, 500, 501 matches ═══════════════════════
do $$
declare
  v jsonb;
  n int;
begin
  insert into screening_v2.candidates (id, name, email, status, role_id, created_at)
  select ('02280000-0000-4000-d000-' || lpad(g::text, 12, '0'))::uuid, 'Bulk ' || g, 'bulk' || g || '@example.test', 'screened',
         _ba.xid(1), timestamptz '2026-10-01' + make_interval(mins => g)
    from generate_series(1, 501) g;
  insert into screening_v2.candidate_list_facts
    (candidate_id, role_id, owner_id, created_at, status, status_key, status_key_viewer, decision_blocked, dial_count,
     latest_score, latest_recommendation, review_state, in_flight_shell, waiting_since, candidate_group, candidate_group_viewer,
     facts_version, source_stamp, source_claimed_at)
  select c.id, c.role_id, null, c.created_at, 'screened', case when c.name in ('Bulk 500', 'Bulk 501') then 'auto_later' else 'auto_bulk' end,
         'auto_bulk', false, 1, 50, 'advance', 'not_reviewed', false, c.created_at, 'in_process', 'in_process', 27, md5(c.id::text), now()
    from screening_v2.candidates c where c.name like 'Bulk %';
  delete from screening_v2.candidate_list_dirty;
  perform _ba.mkauto('BULK', 1, 'Bulk', '{"statuses": ["auto_bulk"]}');
  foreach n in array array[499, 500, 501] loop
    if n = 500 then
      update screening_v2.candidate_list_facts set status_key = 'auto_bulk' where candidate_id = '02280000-0000-4000-d000-000000000500';
    elsif n = 501 then
      update screening_v2.candidate_list_facts set status_key = 'auto_bulk' where candidate_id = '02280000-0000-4000-d000-000000000501';
    end if;
    delete from screening_v2.candidate_list_dirty;
    v := _ba.open(1, 'BULK');
    perform _ba.ok((v->>'total')::int = n and jsonb_array_length(v->'rows') = least(n, 500) and v->'total_capped' = 'false'::jsonb,
                   n || ' matches: total ' || coalesce(v->>'total', 'null') || ', rows ' || jsonb_array_length(v->'rows'));
    -- The total is the list's own count for the same query.
    perform _ba.ok((screening_v2.candidate_list_page(screening_v2.candidate_bucket_rule_query(_ba.b('BULK'))->'query', 1)->>'total')::int = n,
                   n || ' matches: the list counts the same');
  end loop;
  -- The 500 rows are the first 500 in the list's order.
  perform _ba.ok(_ba.rows(v) = array(select screening_v2.candidate_list_ids(screening_v2.candidate_bucket_rule_query(_ba.b('BULK'))->'query', 500, null)),
                 'the rows are the first 500 in order');
  delete from screening_v2.candidate_list_facts where candidate_id in (select id from screening_v2.candidates where name like 'Bulk %');
  delete from screening_v2.candidates where name like 'Bulk %';
  delete from screening_v2.candidate_list_dirty;
  delete from screening_v2.candidate_buckets where id = _ba.b('BULK');
end $$;

-- ═══ L. No member row on an automatic bucket; no nil bucket id ══════════════════
do $$
begin
  begin
    insert into screening_v2.candidate_bucket_members (bucket_id, candidate_id) values (_ba.b('NEW'), _ba.cid(5));
    raise exception 'ba FAIL: a member row on an automatic bucket was accepted';
  exception when sqlstate '22023' then
    perform _ba.ok(sqlerrm = 'auto_bucket', 'a direct member insert on an automatic bucket: auto_bucket');
  end;
  begin
    update screening_v2.candidate_bucket_members set bucket_id = _ba.b('NEW') where bucket_id = _ba.b('PICK') and candidate_id = _ba.cid(1);
    raise exception 'ba FAIL: a member row moved onto an automatic bucket';
  exception when sqlstate '22023' then
    perform _ba.ok(sqlerrm = 'auto_bucket', 'moving a member row onto an automatic bucket: auto_bucket');
  end;
  perform _ba.ok(not exists (select screening_v2.candidate_bucket_member_ids(_ba.b('NEW'))), '0227''s member reader lists nobody for it');
  insert into screening_v2.candidate_bucket_members (bucket_id, candidate_id) values (_ba.b('PICK'), _ba.cid(5));
  perform _ba.ok(_ba.cid(5) = any(_ba.rows(_ba.open(1, 'PICK'))), 'a picked bucket still takes a direct member row');
  delete from screening_v2.candidate_bucket_members where bucket_id = _ba.b('PICK') and candidate_id = _ba.cid(5);
  begin
    insert into screening_v2.candidate_buckets (id, owner_id, owner_name, owner_email, name)
    values ('00000000-0000-0000-0000-000000000000', _ba.uid(1), 'x', 'x', 'Nil bucket');
    raise exception 'ba FAIL: a nil bucket id was accepted';
  exception when check_violation then
    perform _ba.ok(sqlerrm like '%chk_candidate_buckets_id_not_nil%', 'a nil bucket id is refused: ' || sqlerrm);
  end;
end $$;

-- ═══ B2. Kind, rule and address fixed; the 100 live buckets ════════════════════════
do $$
declare
  v jsonb;
  st text;
begin
  foreach st in array array['update screening_v2.candidate_buckets set kind = ''picked'', rule = null, rule_params = null where id = _ba.b(''NEW'')',
                            'update screening_v2.candidate_buckets set rule = ''{"statuses": ["auto_old"]}'' where id = _ba.b(''NEW'')',
                            'update screening_v2.candidate_buckets set rule_params = ''y=2'' where id = _ba.b(''NEW'')',
                            'update screening_v2.candidate_buckets set kind = ''auto'' where id = _ba.b(''PICK'')'] loop
    begin
      execute st;
      raise exception 'ba FAIL: % was accepted', st;
    exception when sqlstate '22023' then
      perform _ba.ok(sqlerrm = 'candidate_bucket_kind_fixed', 'fixed: ' || st);
    end;
  end loop;
  v := screening_v2.candidate_bucket_update(_ba.uid(1), _ba.b('NEW'), 'Renamed auto', 'green');
  perform _ba.ok((v->>'ok')::boolean and v->'bucket'->>'name' = 'Renamed auto', 'rename and recolour still work: ' || v::text);
  begin
    insert into screening_v2.candidate_buckets (owner_id, owner_name, owner_email, name, kind) values (_ba.uid(1), 'x', 'x', 'Bad auto', 'auto');
    raise exception 'ba FAIL: an automatic bucket without a rule was accepted';
  exception when check_violation then
    perform _ba.ok(true, 'the check refuses an automatic bucket without a rule');
  end;
  begin
    insert into screening_v2.candidate_buckets (owner_id, owner_name, owner_email, name, kind, rule) values (_ba.uid(1), 'x', 'x', 'Bad picked', 'picked', '{}');
    raise exception 'ba FAIL: a picked bucket with a rule was accepted';
  exception when check_violation then
    perform _ba.ok(true, 'the check refuses a picked bucket with a rule');
  end;
  -- The admin owns NEW, PICK, TODAY, WEEK, RANGE, J2, RUB: 7. Fill to 99 picked, then one automatic is the 100th.
  insert into screening_v2.candidate_buckets (owner_id, owner_name, owner_email, name)
  select _ba.uid(1), 'Ada Auto', 'auto.admin@interviewkickstart.com', 'Filler ' || g
    from generate_series(1, 99 - (select count(*) from screening_v2.candidate_buckets where owner_id = _ba.uid(1) and archived_at is null)) g;
  v := _ba.mkauto('HUNDRED', 1, 'The hundredth', '{"statuses": ["auto_new"]}');
  perform _ba.ok((v->>'ok')::boolean, 'the 100th may be automatic');
  perform _ba.ok(_ba.mkauto('X', 1, 'One more auto', '{"statuses": ["auto_new"]}') = '{"ok": false, "code": "bucket_limit"}'::jsonb, 'limit: automatic');
  v := screening_v2.candidate_bucket_create(p_user => _ba.uid(1), p_name => 'One more picked', p_colour => null, p_ids => null, p_scope_owner => null);
  perform _ba.ok(v = '{"ok": false, "code": "bucket_limit"}'::jsonb, 'limit: picked, counting the automatic ones');
end $$;

-- ═══ J. Erasing a candidate ════════════════════════════════════════════════════
do $$
begin
  perform _ba.ok(exists (select 1 from screening_v2.candidate_bucket_messages where candidate_id = _ba.cid(3) and bucket_id = _ba.b('NEW'))
             and exists (select 1 from screening_v2.candidate_bucket_notifications where candidate_id = _ba.cid(3)), 'before: a message and a notification');
  delete from screening_v2.candidates where id = _ba.cid(3);
  perform _ba.ok(not exists (select 1 from screening_v2.candidate_bucket_messages where candidate_id = _ba.cid(3))
             and not exists (select 1 from screening_v2.candidate_bucket_notifications where candidate_id = _ba.cid(3)), 'erasure cascades');
  perform _ba.ok(not (_ba.cid(3) = any(_ba.rows(_ba.open(1, 'NEW')))), 'and the person is gone from the bucket');
  perform _ba.ok((_ba.open(1, 'NEW')->'bucket'->>'marked')::int = 1, 'the card counts what is left');
end $$;

drop schema _ba cascade;
rollback;
