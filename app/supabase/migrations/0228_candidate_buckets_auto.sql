-- =====================================================================
-- 0228 - Candidate buckets that fill themselves (release 3): the database half.
--
-- WHAT. A bucket of kind 'auto' holds NO member rows and copies nothing. It keeps the Candidates page's
-- filters (`rule`, cleaned) and its content is the people who match them NOW, worked out when it is read,
-- with the OWNER's current access (owner, 2026-12-19: "no it has to match the filter. that's the whole point").
--
--   candidate_buckets.rule_params      the page address of the cleaned rule, written here from it
--                                      (candidate_bucket_rule_params; never stored as received). A check ties
--                                      kind, rule and rule_params; a trigger keeps all three as they were
--                                      created; another refuses member rows on an automatic bucket; a third
--                                      check keeps a bucket id from being the nil uuid (0227's no-access answer).
--   candidate_bucket_rule_clean        the rule, checked and cleaned (`invalid_rule` otherwise).
--   candidate_bucket_owner_role        the owner's role now, from the email allowlist (0182's predicate minus
--                                      the session part); null = no access (the bucket is `paused`).
--   candidate_bucket_rule_eval /       the list's query object from the rule and the owner's scope, or why it
--   candidate_bucket_rule_query        cannot be built: `paused`, or `stale` ('job' | 'metric' | 'filter').
--   candidate_list_ids                 the ids of a list query in the list's own order, from the SAME where /
--                                      from / order builders as the list (owner only, no API role).
--   candidate_bucket_matches           picked: a member row; auto: matches the rule now.
--
-- DEFAULTS TAKEN (the owner can change them later; DESIGN-3 "Decisions"):
--   1. nobody is removed by hand from an automatic bucket (add / remove / move answer `auto_bucket`);
--   2. a saved filter that no longer works (a closed job, a scorecard question gone, a filter key that no
--      longer exists) lists NOBODY with one reason (`stale`), never fewer filters;
--   3. a colleague sees what the owner's access finds, masked exactly as release 1 masks rows they cannot
--      open (0225 `o.can`);
--   4. only the owner is answered the rule (`rule_params`);
--   5. the chat of someone who no longer matches stays readable (with access), nobody can post to it.
--
-- LIFTED from 0225 (each is 0225's declaration byte for byte apart from the hunks marked `-- ▼ 0228` /
-- `-- ▲ 0228`; a `-- was: <line>` inside a hunk is a line the hunk replaces; candidate-buckets-auto-migration
-- .test.ts strips them and compares): card, list, open, create, edit_members, move, thread, post,
-- for_candidate, unread_count, notifications. `candidate_bucket_create` gains two arguments with defaults
-- (the old five-argument one is dropped in the same transaction, so named five-argument calls still work).
-- candidate_bucket_is_member / candidate_bucket_member_ids are NOT changed and get no overload (0227 calls
-- the one-argument member_ids; an automatic bucket has no member rows, so both answer none for it).
--
-- ADDITIVE and re-runnable: one nullable column, two checks (each added once, in a guard), two triggers, new
-- and replaced functions. Nothing is deleted or rewritten. Functions: search_path only, no other SET clause.
-- DEPLOY ORDER: this migration before the API. An older API never sends a rule; an API on an older database
-- sees no `auto` flag in GET /api/buckets and the web hides the feature.
-- =====================================================================
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- 1. The table: rule_params, the check, kind / rule fixed after creation
-- ═══════════════════════════════════════════════════════════════════════

alter table screening_v2.candidate_buckets add column if not exists rule_params text null;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'screening_v2.candidate_buckets'::regclass and conname = 'chk_candidate_buckets_rule') then
    alter table screening_v2.candidate_buckets add constraint chk_candidate_buckets_rule check (
      (kind = 'picked' and rule is null and rule_params is null)
      or (kind = 'auto' and jsonb_typeof(rule) = 'object' and octet_length(rule::text) <= 4096
          and rule_params is not null and octet_length(rule_params) between 1 and 4096));
  end if;
end $$;

-- A bucket id is never the nil uuid: 0227 answers "no access" with the nil uuid as the bucket to filter by, so a
-- bucket whose id were nil would show its members to every read without access. gen_random_uuid() never makes
-- it; the check says so. The table already holds the add-column lock of this transaction and is small (at most
-- 100 live buckets per owner): added NOT VALID, then validated.
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'screening_v2.candidate_buckets'::regclass and conname = 'chk_candidate_buckets_id_not_nil') then
    alter table screening_v2.candidate_buckets add constraint chk_candidate_buckets_id_not_nil
      check (id <> '00000000-0000-0000-0000-000000000000'::uuid) not valid;
  end if;
end $$;
alter table screening_v2.candidate_buckets validate constraint chk_candidate_buckets_id_not_nil;

-- A bucket never changes kind, and an automatic bucket's rule never changes ("Edit rule" is not offered:
-- delete the bucket and save a new one). A trigger function: invoker (it reads nothing), never callable.
create or replace function screening_v2.enforce_candidate_bucket_kind_fixed()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.kind is distinct from old.kind or new.rule is distinct from old.rule
     or new.rule_params is distinct from old.rule_params then
    raise exception 'candidate_bucket_kind_fixed' using errcode = '22023';
  end if;
  return new;
end;
$$;

create or replace trigger trg_candidate_bucket_kind_guard
  before update on screening_v2.candidate_buckets
  for each row execute function screening_v2.enforce_candidate_bucket_kind_fixed();

-- An automatic bucket holds no member rows, at the table too (every function already refuses; this stops a
-- direct write, which 0227's `bucket=` filter would otherwise list). Invoker: the writers are the bucket
-- functions (definer) and service_role, both of which read candidate_buckets.
create or replace function screening_v2.enforce_candidate_bucket_member_picked()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, screening_v2
as $$
begin
  if exists (select 1 from screening_v2.candidate_buckets b where b.id = new.bucket_id and b.kind = 'auto') then
    raise exception 'auto_bucket' using errcode = '22023';
  end if;
  return new;
end;
$$;

create or replace trigger trg_candidate_bucket_member_picked
  before insert or update of bucket_id on screening_v2.candidate_bucket_members
  for each row execute function screening_v2.enforce_candidate_bucket_member_picked();

revoke all on function screening_v2.enforce_candidate_bucket_kind_fixed() from public, anon, authenticated;
revoke all on function screening_v2.enforce_candidate_bucket_member_picked() from public, anon, authenticated;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. The rule: clean, owner scope, evaluation
-- ═══════════════════════════════════════════════════════════════════════

-- A date filter of a rule: {"preset": "today|yesterday|7d|30d"} or {"from": "YYYY-MM-DD", "to": "YYYY-MM-DD"}
-- (India days, inclusive, from 2000 on, from <= to). lo / hi are the first and last day with `p_today` as
-- today (null p_today: the check only). Null or absent: no filter. Anything else raises 22023.
create or replace function screening_v2.candidate_bucket_rule_days(p_value jsonb, p_today date, out lo date, out hi date)
language plpgsql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_day constant text := '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$';
begin
  lo := null;
  hi := null;
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    return;
  end if;
  if jsonb_typeof(p_value) <> 'object' then
    raise exception 'invalid_rule' using errcode = '22023';
  end if;
  if (select array_agg(k order by k) from jsonb_object_keys(p_value) k) = array['preset'] then
    if jsonb_typeof(p_value->'preset') <> 'string' or (p_value->>'preset') not in ('today', 'yesterday', '7d', '30d') then
      raise exception 'invalid_rule' using errcode = '22023';
    end if;
    if p_today is not null then
      lo := p_today - case p_value->>'preset' when 'yesterday' then 1 when '7d' then 6 when '30d' then 29 else 0 end;
      hi := p_today - case p_value->>'preset' when 'yesterday' then 1 else 0 end;
    end if;
    return;
  end if;
  if (select array_agg(k order by k) from jsonb_object_keys(p_value) k) is distinct from array['from', 'to']
     or jsonb_typeof(p_value->'from') <> 'string' or jsonb_typeof(p_value->'to') <> 'string'
     or (p_value->>'from') !~ v_day or (p_value->>'to') !~ v_day then
    raise exception 'invalid_rule' using errcode = '22023';
  end if;
  begin
    lo := (p_value->>'from')::date;
    hi := (p_value->>'to')::date;
  exception when others then
    raise exception 'invalid_rule' using errcode = '22023';
  end;
  -- A real calendar day only (Postgres would also read '2026-02-30' as an error, and nothing else).
  if to_char(lo, 'YYYY-MM-DD') <> (p_value->>'from') or to_char(hi, 'YYYY-MM-DD') <> (p_value->>'to') or lo > hi then
    raise exception 'invalid_rule' using errcode = '22023';
  end if;
end;
$$;

-- The rule, checked and cleaned. Keys: the list query's filter keys (lib/candidate-list-query.ts
-- CandidateListSqlQuery) minus the scope and search ones (owner_id, staff, with_phone, terms, phone_terms,
-- whole_phone, order), minus `bucket` / `bucket_user` (0227) and the facets-only `rubric_group`, with the four
-- resolved date keys replaced by `added` / `scored` (candidate_bucket_rule_days). Each value goes through
-- the list's own reader. Empty values are dropped; a rule with nothing left, an unknown key, search text, a
-- bucket, or rubric ticks without a job raises `invalid_rule` (22023).
create or replace function screening_v2.candidate_bucket_rule_clean(p_rule jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_keys constant text[] := array['statuses', 'recommendations', 'resume', 'intake', 'arriving', 'assessed', 'role_id',
                                  'job_id', 'job_state', 'review', 'rubric', 'ta', 'groups', 'lead', 'added', 'scored'];
  v jsonb := '{}'::jsonb;
  v_codes text[];
  v_text text;
  d record;
begin
  if p_rule is null or jsonb_typeof(p_rule) <> 'object' or octet_length(p_rule::text) > 4096
     or exists (select 1 from jsonb_object_keys(p_rule) k where k <> all (v_keys)) then
    raise exception 'invalid_rule' using errcode = '22023';
  end if;
  begin
    v_codes := screening_v2.candidate_list_codes(p_rule->'statuses', 32);
    if cardinality(v_codes) > 0 then v := v || jsonb_build_object('statuses', to_jsonb(v_codes)); end if;
    v_codes := screening_v2.candidate_list_codes(p_rule->'recommendations', 8);
    if cardinality(v_codes) > 0 then v := v || jsonb_build_object('recommendations', to_jsonb(v_codes)); end if;
    v_codes := screening_v2.candidate_list_codes(p_rule->'resume', 8);
    if cardinality(v_codes) > 0 then v := v || jsonb_build_object('resume', to_jsonb(v_codes)); end if;
    v_codes := screening_v2.candidate_list_codes(p_rule->'intake', 8);
    if cardinality(v_codes) > 0 then v := v || jsonb_build_object('intake', to_jsonb(v_codes)); end if;
    if screening_v2.candidate_list_flag(p_rule->'arriving') then v := v || '{"arriving": true}'::jsonb; end if;
    if screening_v2.candidate_list_flag(p_rule->'assessed') then v := v || '{"assessed": true}'::jsonb; end if;
    if screening_v2.candidate_list_uuid(p_rule->'role_id') is not null then
      v := v || jsonb_build_object('role_id', screening_v2.candidate_list_uuid(p_rule->'role_id'));
    end if;
    if screening_v2.candidate_list_uuid(p_rule->'job_id') is not null then
      v := v || jsonb_build_object('job_id', screening_v2.candidate_list_uuid(p_rule->'job_id'));
    end if;
    foreach v_text in array array['job_state', 'review'] loop
      if p_rule ? v_text and jsonb_typeof(p_rule->v_text) <> 'null' then
        if jsonb_typeof(p_rule->v_text) <> 'string'
           or (v_text = 'job_state' and (p_rule->>v_text) not in ('enabled', 'paused'))
           or (v_text = 'review' and (p_rule->>v_text) not in ('reviewed', 'not_reviewed')) then
          raise exception 'invalid_rule' using errcode = '22023';
        end if;
        v := v || jsonb_build_object(v_text, p_rule->>v_text);
      end if;
    end loop;
    -- The ticks' shape (the list's reader refuses anything else); which metrics apply is the job's agent's.
    perform screening_v2.candidate_list_rubric_ticks(p_rule->'rubric', '[]'::jsonb);
    if jsonb_typeof(p_rule->'rubric') = 'array' and jsonb_array_length(p_rule->'rubric') > 0 then
      if not (v ? 'job_id') then
        raise exception 'invalid_rule' using errcode = '22023';
      end if;
      v := v || jsonb_build_object('rubric', p_rule->'rubric');
    end if;
    v_codes := screening_v2.candidate_list_ta(jsonb_build_object('ta', p_rule->'ta'));
    if cardinality(v_codes) > 0 then v := v || jsonb_build_object('ta', to_jsonb(v_codes)); end if;
    v_codes := (select g.groups from screening_v2.candidate_list_groups(jsonb_build_object('groups', p_rule->'groups')) g);
    if cardinality(v_codes) > 0 then v := v || jsonb_build_object('groups', to_jsonb(v_codes)); end if;
    v_text := screening_v2.candidate_list_lead(jsonb_build_object('lead', p_rule->'lead'));
    if v_text is not null then v := v || jsonb_build_object('lead', v_text); end if;
    foreach v_text in array array['added', 'scored'] loop
      perform screening_v2.candidate_bucket_rule_days(p_rule->v_text, null);
      if p_rule ? v_text and jsonb_typeof(p_rule->v_text) <> 'null' then
        v := v || jsonb_build_object(v_text, case when p_rule->v_text ? 'preset'
                                                  then jsonb_build_object('preset', p_rule->v_text->>'preset')
                                                  else jsonb_build_object('from', p_rule->v_text->>'from', 'to', p_rule->v_text->>'to') end);
      end if;
    end loop;
  exception when others then
    raise exception 'invalid_rule' using errcode = '22023';
  end;
  if v = '{}'::jsonb then
    raise exception 'invalid_rule' using errcode = '22023';
  end if;
  return v;
end;
$$;

-- One value written as a page address writes it (application/x-www-form-urlencoded, as the browser's
-- URLSearchParams: letters, digits and *-._ kept, a space as +, every other byte as %XX).
create or replace function screening_v2.candidate_bucket_form_encode(p_value text)
returns text
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(string_agg(
           case when t.c ~ '^[A-Za-z0-9*._-]$' then t.c
                when t.c = ' ' then '+'
                else (select string_agg('%' || upper(lpad(to_hex(get_byte(convert_to(t.c, 'UTF8'), i)), 2, '0')), '' order by i)
                        from generate_series(0, octet_length(convert_to(t.c, 'UTF8')) - 1) i) end,
           '' order by t.n), '')
    from regexp_split_to_table(coalesce(p_value, ''), '') with ordinality t(c, n);
$$;

-- The page address of a CLEANED rule, keys in the API's fixed order (lib/bucket-rule.ts ruleParamsOf; both are
-- held to the same strings by candidate_buckets_auto_assert.sql and bucket-rule.test.ts). This is what an
-- automatic bucket stores as rule_params: what the caller sent is never stored.
create or replace function screening_v2.candidate_bucket_rule_params(p_rule jsonb)
returns text
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select string_agg(k.key || '=' || screening_v2.candidate_bucket_form_encode(k.val), '&' order by k.ord)
    from (
      select 1 as ord, 'status' as key, (select string_agg(x, ',' order by i) from jsonb_array_elements_text(p_rule->'statuses') with ordinality e(x, i)) as val
      union all select 2, 'recommendation', (select string_agg(x, ',' order by i) from jsonb_array_elements_text(p_rule->'recommendations') with ordinality e(x, i))
      union all select 3, 'resume', (select string_agg(x, ',' order by i) from jsonb_array_elements_text(p_rule->'resume') with ordinality e(x, i))
      union all select 4, 'intake', (select string_agg(x, ',' order by i) from jsonb_array_elements_text(p_rule->'intake') with ordinality e(x, i))
      union all select 5, 'arriving', case when p_rule->'arriving' = 'true'::jsonb then '1' end
      union all select 6, 'assessed', case when p_rule->'assessed' = 'true'::jsonb then '1' end
      union all select 7, 'role', p_rule->>'role_id'
      union all select 8, 'ashby', case p_rule->>'job_state' when 'enabled' then 'active' when 'paused' then 'paused' end
      union all select 9, 'job', p_rule->>'job_id'
      union all select 10, 'review', p_rule->>'review'
      union all select 11, 'rubric', (select string_agg((r.x->>'key') || ':' ||
                                                (select string_agg(((l.y #>> '{}')::numeric)::integer::text, '.' order by l.j)
                                                   from jsonb_array_elements(r.x->'levels') with ordinality l(y, j)), ';' order by r.i)
                                         from jsonb_array_elements(case when jsonb_typeof(p_rule->'rubric') = 'array'
                                                                        then p_rule->'rubric' else '[]'::jsonb end) with ordinality r(x, i))
      union all select 12, 'ta', (select string_agg(x, ',' order by i) from jsonb_array_elements_text(p_rule->'ta') with ordinality e(x, i))
      union all select 13, 'group', (select string_agg(x, ',' order by i) from jsonb_array_elements_text(p_rule->'groups') with ordinality e(x, i))
      union all select 14, 'added', case when p_rule->'added' ? 'preset' then p_rule->'added'->>'preset'
                                         when p_rule->'added' ? 'from' then (p_rule->'added'->>'from') || '..' || (p_rule->'added'->>'to') end
      union all select 15, 'scored', case when p_rule->'scored' ? 'preset' then p_rule->'scored'->>'preset'
                                          when p_rule->'scored' ? 'from' then (p_rule->'scored'->>'from') || '..' || (p_rule->'scored'->>'to') end
      union all select 16, 'lead', p_rule->>'lead'
    ) k
   where k.val is not null and k.val <> '';
$$;

-- The owner's role NOW, or null when they no longer have access: 0182 staff_access_check's predicate minus
-- the session part. The login is confirmed, not banned, deleted or anonymous, app_metadata.active absent,
-- null or true; the allowlist entry of its normalised address is active and linked to this login; the
-- membership holds that entry's role and active flag. A disabled or downgraded owner whose membership row is
-- stale therefore gets null (or the new role), never the old one.
create or replace function screening_v2.candidate_bucket_owner_role(p_owner uuid)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_login text;
  v_meta jsonb;
  v_email text;
  v_entry screening_v2.email_allowlist%rowtype;
  v_role text;
  v_active boolean;
begin
  if p_owner is null then
    return null;
  end if;
  select u.email, u.raw_app_meta_data into v_login, v_meta
    from auth.users u
   where u.id = p_owner
     and u.email_confirmed_at is not null
     and (u.banned_until is null or u.banned_until <= now())
     and u.deleted_at is null
     and coalesce(u.is_anonymous, false) = false;
  if not found or v_login is null then
    return null;
  end if;
  if v_meta is not null and (v_meta->'active') is not null and (v_meta->'active') not in ('null'::jsonb, 'true'::jsonb) then
    return null;
  end if;
  v_email := screening_v2.candidate_bucket_norm_email(v_login);
  if v_email is null then
    return null;
  end if;
  select * into v_entry from screening_v2.email_allowlist a where a.email_normalized = v_email;
  if not found or v_entry.active is distinct from true or v_entry.linked_user_id is distinct from p_owner
     or exists (select 1 from screening_v2.email_allowlist a where a.linked_user_id = p_owner and a.id <> v_entry.id) then
    return null;
  end if;
  select m.role, m.active into v_role, v_active from screening_v2.recruiter_memberships m where m.user_id = p_owner;
  if not found or v_role is distinct from v_entry.role or v_active is distinct from v_entry.active
     or v_role not in ('admin', 'interviewer', 'viewer') then
    return null;
  end if;
  return v_role;
end;
$$;

-- The list's query object for a rule read by its owner now, or why there is none:
--   {"query": {...}}    the object every list read takes (lib/candidate-list-query.ts buildCandidateListQuery):
--                       admin = staff, unscoped; interviewer = staff, their own candidates; viewer = not staff,
--                       unscoped; never the phone (`with_phone` false); no search; the page's order with no sort.
--   {"paused": true}    the owner has no access now (candidate_bucket_owner_role is null);
--   {"stale": "..."}    'filter': a stored key or value the list no longer reads; 'job': the stored job is
--                       closed, archived or not the owner's (the list would drop it and widen); 'metric': a
--                       ticked scorecard question the job's agent no longer offers (the list would drop it).
-- Presets roll with India's day: coalesce(p_today, today in Asia/Kolkata), written here, never a SET clause.
create or replace function screening_v2.candidate_bucket_rule_eval(p_owner uuid, p_rule jsonb, p_today date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_role text;
  v_rule jsonb;
  v_today date := coalesce(p_today, (now() at time zone 'Asia/Kolkata')::date);
  a record;
  s record;
  q jsonb;
  p record;
  r record;
begin
  v_role := screening_v2.candidate_bucket_owner_role(p_owner);
  if v_role is null then
    return jsonb_build_object('paused', true);
  end if;
  begin
    v_rule := screening_v2.candidate_bucket_rule_clean(p_rule);
  exception when others then
    return jsonb_build_object('stale', 'filter');
  end;
  if v_rule is distinct from p_rule then
    return jsonb_build_object('stale', 'filter');
  end if;
  select * into a from screening_v2.candidate_bucket_rule_days(v_rule->'added', v_today);
  select * into s from screening_v2.candidate_bucket_rule_days(v_rule->'scored', v_today);
  q := jsonb_build_object(
    'owner_id', case when v_role = 'interviewer' then p_owner end,
    'staff', v_role in ('admin', 'interviewer'),
    'with_phone', false,
    'statuses', coalesce(v_rule->'statuses', '[]'::jsonb),
    'recommendations', coalesce(v_rule->'recommendations', '[]'::jsonb),
    'resume', coalesce(v_rule->'resume', '[]'::jsonb),
    'intake', coalesce(v_rule->'intake', '[]'::jsonb),
    'arriving', coalesce(v_rule->'arriving', 'false'::jsonb),
    'assessed', coalesce(v_rule->'assessed', 'false'::jsonb),
    'role_id', v_rule->'role_id',
    'job_id', v_rule->'job_id',
    'job_state', v_rule->'job_state',
    'review', v_rule->'review',
    'rubric', coalesce(v_rule->'rubric', '[]'::jsonb),
    'ta', coalesce(v_rule->'ta', '[]'::jsonb),
    'groups', coalesce(v_rule->'groups', '[]'::jsonb),
    'added_from', to_char(a.lo, 'YYYY-MM-DD'),
    'added_to', to_char(a.hi, 'YYYY-MM-DD'),
    'scored_from', to_char(s.lo, 'YYYY-MM-DD'),
    'scored_to', to_char(s.hi, 'YYYY-MM-DD'),
    'lead', v_rule->'lead',
    'terms', '[]'::jsonb,
    'phone_terms', '[]'::jsonb,
    'whole_phone', null,
    -- candidateListOrder with no sort: arrivals keep their place under `arriving` or a resume-review filter.
    'order', case when v_rule ? 'arriving' or v_rule ? 'resume' then 'arrivals_in_place' else 'default' end);
  begin
    select * into p from screening_v2.candidate_list_params(q);
    if v_rule ? 'job_id' and p.job_id is null then
      return jsonb_build_object('stale', 'job');
    end if;
    if v_rule ? 'rubric' then
      select * into r from screening_v2.candidate_list_rubric_resolve(q, p.owner_id, p.role_id, p.job_id, p.job_state);
      if (select coalesce(array_agg(t->>'key' order by t->>'key'), array[]::text[]) from jsonb_array_elements(r.ticks) t)
         is distinct from
         (select coalesce(array_agg(t->>'key' order by t->>'key'), array[]::text[]) from jsonb_array_elements(v_rule->'rubric') t) then
        return jsonb_build_object('stale', 'metric');
      end if;
    end if;
  exception when sqlstate '22023' then
    return jsonb_build_object('stale', 'filter');
  end;
  return jsonb_build_object('query', q);
end;
$$;

-- The evaluation of an automatic bucket's rule (candidate_bucket_rule_eval with its owner); null for a picked,
-- archived or unknown bucket. No access check: callers have done it.
create or replace function screening_v2.candidate_bucket_rule_query(p_bucket uuid, p_today date default null)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select screening_v2.candidate_bucket_rule_eval(b.owner_id, b.rule, p_today)
    from screening_v2.candidate_buckets b
   where b.id = p_bucket and b.kind = 'auto' and b.archived_at is null
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. candidate_list_ids: a list query's ids, in the list's order
-- ═══════════════════════════════════════════════════════════════════════

-- The first p_cap ids of a list query in its own order (p_cap 1..50,000), optionally only among p_only. Built
-- from the list's own builders exactly as candidate_list_rows_sql builds a page's keys: the same FROM
-- (candidate_list_from_sql('facts')), the same filter (candidate_list_where_sql('facts', ...)) with the same
-- binds as candidate_list_page ($1..$35; $17 the cap; $36 null; $37 p_only), the same order
-- (candidate_list_order_sql), then the page's own join: the candidate still exists and is still the scope's
-- (candidate_list_rows_sql). It skips `bucket` (0227's filter,
-- which reads member rows) and REFUSES a query that carries one, so a bucket's rule can never read a bucket.
-- So for one query candidate_list_ids(q, n, null) is candidate_list_page(q, n)'s ids, in order (asserted).
create or replace function screening_v2.candidate_list_ids(p_query jsonb, p_cap integer, p_only uuid[] default null)
returns setof uuid
language plpgsql
stable
set search_path = pg_catalog, screening_v2
as $$
declare
  p record;
  r record;
  g record;
  v_ta text[];
  v_lead text;
  v_terms integer;
begin
  if p_cap is null or p_cap < 1 or p_cap > 50000 then
    raise exception 'candidate_list_limit' using errcode = '22023';
  end if;
  if p_query is not null and jsonb_typeof(p_query) = 'object' and p_query ? 'bucket' and jsonb_typeof(p_query->'bucket') <> 'null' then
    raise exception 'candidate_list_ids_bucket' using errcode = '22023';
  end if;
  select * into p from screening_v2.candidate_list_params(p_query);
  select * into r from screening_v2.candidate_list_rubric_resolve(p_query, p.owner_id, p.role_id, p.job_id, p.job_state);
  v_ta := screening_v2.candidate_list_ta(p_query);
  select * into g from screening_v2.candidate_list_groups(p_query);
  v_lead := screening_v2.candidate_list_lead(p_query);
  v_terms := cardinality(p.patterns);
  return query execute format(
    'select k.candidate_id from (select f.candidate_id, row_number() over (order by %1$s) as ord from %2$s where %3$s%4$s '
    || 'order by %1$s limit $17::integer) k join screening_v2.candidates c on c.id = k.candidate_id '
    || 'where ($1::uuid is null or c.owner_id = $1::uuid) order by k.ord',
    screening_v2.candidate_list_order_sql(p.sort_order, false),
    screening_v2.candidate_list_from_sql('facts', v_terms > 0),
    screening_v2.candidate_list_where_sql('facts', array['bucket'], v_terms, p.with_phone),
    case when p_only is null then '' else ' and f.candidate_id = any ($37::uuid[])' end)
    using p.owner_id, p.staff, p.statuses, p.recommendations, p.resume, p.intake, p.arriving, p.assessed,
          p.role_id, p.job_id, p.job_state, p.review, p.patterns, p.phone_patterns, p.whole_phone,
          p.with_phone, p_cap, 0, null::boolean, null::numeric, null::timestamptz,
          null::timestamptz, null::uuid, null::uuid, p_cap, r.ticks, r.rubric_role::text, null::jsonb, v_ta,
          g.groups, g.added_lo, g.added_hi, g.scored_lo, g.scored_hi, v_lead, null::uuid, p_only;
end;
$$;

-- Picked: a member row. Automatic: the candidate matches the rule now (never when paused or stale).
create or replace function screening_v2.candidate_bucket_matches(p_bucket uuid, p_candidate uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_kind text;
  v_eval jsonb;
begin
  select b.kind into v_kind from screening_v2.candidate_buckets b where b.id = p_bucket;
  if v_kind is distinct from 'auto' then
    return screening_v2.candidate_bucket_is_member(p_bucket, p_candidate);
  end if;
  if p_candidate is null then
    return false;
  end if;
  v_eval := screening_v2.candidate_bucket_rule_query(p_bucket);
  if v_eval is null or not (v_eval ? 'query') then
    return false;
  end if;
  return exists (select 1 from screening_v2.candidate_list_ids(v_eval->'query', 1, array[p_candidate]));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. 0225's functions, lifted with a kind branch
-- ═══════════════════════════════════════════════════════════════════════

-- The Bucket object of the contract. No access check: the caller has done it. p_email = the viewer's email.
create or replace function screening_v2.candidate_bucket_card(p_user uuid, p_bucket uuid, p_email text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'id', b.id, 'name', b.name, 'colour', b.colour, 'kind', b.kind, 'owner_name', b.owner_name,
    'mine', b.owner_id = p_user,
    -- ▼ 0228: an automatic bucket is not counted (that would evaluate its rule on every list of buckets);
    -- its marks and messages are its message rows (it has no member rows).
    -- was:     'size', (select count(*) from screening_v2.candidate_bucket_members m where m.bucket_id = b.id),
    'size', case when b.kind = 'auto' then null
                 else (select count(*) from screening_v2.candidate_bucket_members m where m.bucket_id = b.id) end,
    -- was:     'marked', (select count(distinct g.candidate_id)
    -- was:                  from screening_v2.candidate_bucket_messages g
    -- was:                  join screening_v2.candidate_bucket_members m on m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id
    -- was:                 where g.bucket_id = b.id and g.mark is not null),
    -- was:     'messages', (select count(*)
    -- was:                    from screening_v2.candidate_bucket_messages g
    -- was:                    join screening_v2.candidate_bucket_members m on m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id
    -- was:                   where g.bucket_id = b.id),
    -- was:     'last_message_at', (select max(g.created_at)
    -- was:                           from screening_v2.candidate_bucket_messages g
    -- was:                           join screening_v2.candidate_bucket_members m on m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id
    -- was:                          where g.bucket_id = b.id),
    'marked', (select count(distinct g.candidate_id)
                 from screening_v2.candidate_bucket_messages g
                where g.bucket_id = b.id and g.mark is not null
                  and (b.kind = 'auto' or exists (select 1 from screening_v2.candidate_bucket_members m
                                                   where m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id))),
    'messages', (select count(*)
                   from screening_v2.candidate_bucket_messages g
                  where g.bucket_id = b.id
                    and (b.kind = 'auto' or exists (select 1 from screening_v2.candidate_bucket_members m
                                                     where m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id))),
    'last_message_at', (select max(g.created_at)
                          from screening_v2.candidate_bucket_messages g
                         where g.bucket_id = b.id
                           and (b.kind = 'auto' or exists (select 1 from screening_v2.candidate_bucket_members m
                                                            where m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id))),
    -- ▲ 0228
    'shared_with', case when b.owner_id = p_user
                        then (select count(*) from screening_v2.candidate_bucket_shares s where s.bucket_id = b.id) end,
    'is_new', case when b.owner_id = p_user then false
                   else coalesce((select s.seen_at is null from screening_v2.candidate_bucket_shares s
                                   where s.bucket_id = b.id and s.email = p_email), false) end,
    'shared_at', case when b.owner_id = p_user then null
                      else (select s.shared_at from screening_v2.candidate_bucket_shares s
                             where s.bucket_id = b.id and s.email = p_email) end)
    from screening_v2.candidate_buckets b
   where b.id = p_bucket
$$;

create or replace function screening_v2.candidate_bucket_list(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
  v_list jsonb;
begin
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  select coalesce(jsonb_agg(x.card order by x.ts desc, x.id), '[]'::jsonb) into v_list
    from (
      select b.id,
             coalesce(mine.shared_at, b.created_at) as ts,
             screening_v2.candidate_bucket_card(p_user, b.id, v_email) as card
        from screening_v2.candidate_buckets b
        left join screening_v2.candidate_bucket_shares mine
               on mine.bucket_id = b.id and mine.email = v_email
       where b.archived_at is null
         and (b.owner_id = p_user or mine.id is not null)
       order by coalesce(mine.shared_at, b.created_at) desc, b.id
       limit 200
    ) x;
  -- ▼ 0228: `auto`: this database has automatic buckets (the web shows the feature only then)
  -- was:   return jsonb_build_object('ok', true, 'buckets', v_list);
  return jsonb_build_object('ok', true, 'buckets', v_list, 'auto', true);
  -- ▲ 0228
end;
$$;

create or replace function screening_v2.candidate_bucket_open(
  p_user uuid, p_bucket uuid, p_staff boolean, p_scope_owner uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_access text;
  v_email text;
  v_rows jsonb;
  v_shares jsonb := null;
  -- ▼ 0228: an automatic bucket's evaluation
  v_kind text;
  v_eval jsonb;
  v_ids uuid[] := array[]::uuid[];
  v_total integer := 0;
  v_rule_params text;
  -- ▲ 0228
begin
  v_access := screening_v2.candidate_bucket_access(p_user, p_bucket);
  if v_access is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;

  if v_access = 'shared' then
    update screening_v2.candidate_bucket_shares s set seen_at = now()
     where s.bucket_id = p_bucket and s.email = v_email and s.seen_at is null;
    update screening_v2.candidate_bucket_notifications n set seen_at = now()
     where n.recipient_email = v_email and n.kind = 'shared' and n.bucket_id = p_bucket and n.seen_at is null;
  end if;

  -- ▼ 0228: an automatic bucket's rows are the first 500 people its rule matches now, read with the OWNER's
  -- access (candidate_bucket_rule_query), in the list's order; its total is how many it matches, from the
  -- same one read (at most 50,000, as the list counts; `total_capped` at the cap). Paused or stale: nobody.
  -- The rows are then built and masked exactly as a picked bucket's.
  select b.kind, b.rule_params into v_kind, v_rule_params from screening_v2.candidate_buckets b where b.id = p_bucket;
  if v_kind = 'auto' then
    v_eval := screening_v2.candidate_bucket_rule_query(p_bucket);
    if v_eval ? 'query' then
      -- One read: every match up to the list's own count cap (the window sorts every match anyway, so the cap
      -- costs little more than 500); the total is its length and the rows are its first 500.
      v_ids := array(select screening_v2.candidate_list_ids(v_eval->'query', 50000, null));
      v_total := cardinality(v_ids);
      v_ids := v_ids[1:500];
    end if;
  end if;

  -- ▲ 0228
  -- ▼ 0228: + m.ord (an automatic bucket's rows keep the list's order)
  -- was:   select coalesce(jsonb_agg(r.rj order by r.added_at desc, r.cid), '[]'::jsonb) into v_rows
  select coalesce(jsonb_agg(r.rj order by r.ord, r.added_at desc, r.cid), '[]'::jsonb) into v_rows
  -- ▲ 0228
    from (
      -- ▼ 0228
      -- was:       select m.candidate_id as cid, m.added_at,
      select m.candidate_id as cid, m.added_at, m.ord,
      -- ▲ 0228
             jsonb_build_object(
               'candidate_id', m.candidate_id,
               'name', c.name,
               'role_title', ro.title,
               'experience_years', case when o.can then c.experience_years end,
               'recommendation', case when o.can and not (c.decision_use_blocked_at is not null or coalesce(f.decision_blocked, false))
                                      then f.latest_recommendation end,
               'score', case when o.can and not (c.decision_use_blocked_at is not null or coalesce(f.decision_blocked, false))
                             then f.latest_score end,
               'status', case when not o.can then null when p_staff then f.status_key else f.status_key_viewer end,
               'group', case when not o.can then null when p_staff then f.candidate_group else f.candidate_group_viewer end,
               'group_sub', case when not o.can then null when p_staff then f.group_sub else f.group_sub_viewer end,
               'lead_lane', case when o.can then screening_v2.candidate_lead_lane(c.id) end,
               'added_at', m.added_at,
               'created_at', c.created_at,
               'pending', f.candidate_id is null,
               'can_open', o.can,
               'marks', (select coalesce(jsonb_agg(jsonb_build_object('author_name', k.author_name, 'mark', k.mark, 'at', k.created_at)
                                                  order by k.created_at, k.id), '[]'::jsonb)
                           from (select distinct on (g.author_id) g.id, g.author_name, g.mark, g.created_at
                                   from screening_v2.candidate_bucket_messages g
                                  where g.bucket_id = m.bucket_id and g.candidate_id = m.candidate_id and g.mark is not null
                                  order by g.author_id, g.created_at desc, g.id desc) k),
               'message_count', (select count(*) from screening_v2.candidate_bucket_messages g
                                  where g.bucket_id = m.bucket_id and g.candidate_id = m.candidate_id)
             ) as rj
        -- ▼ 0228: a picked bucket's member rows, or an automatic bucket's ids (no added_at)
        -- was:         from screening_v2.candidate_bucket_members m
        from (select mm.bucket_id, mm.candidate_id, mm.added_at, null::bigint as ord
                from screening_v2.candidate_bucket_members mm
               where v_kind = 'picked' and mm.bucket_id = p_bucket
              union all
              select p_bucket, u.cid, null::timestamptz, u.ord
                from unnest(v_ids) with ordinality u(cid, ord)) m
        -- ▲ 0228
        join screening_v2.candidates c on c.id = m.candidate_id
        left join screening_v2.roles ro on ro.id = c.role_id
        left join screening_v2.candidate_list_facts f on f.candidate_id = c.id
        cross join lateral (select (p_scope_owner is null or coalesce(c.owner_id = p_scope_owner, false)) as can) o
       where m.bucket_id = p_bucket
       -- ▼ 0228
       -- was:        order by m.added_at desc, m.candidate_id
       order by m.ord, m.added_at desc, m.candidate_id
       -- ▲ 0228
       limit 500
    ) r;

  if v_access = 'owner' then
    select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'email', s.email, 'shared_at', s.shared_at,
                                                 'opened', s.seen_at is not null) order by s.shared_at desc, s.id), '[]'::jsonb)
      into v_shares
      from (select * from screening_v2.candidate_bucket_shares sh where sh.bucket_id = p_bucket
             order by sh.shared_at desc, sh.id limit 50) s;
  end if;

  return jsonb_build_object('ok', true,
    'bucket', screening_v2.candidate_bucket_card(p_user, p_bucket, v_email),
    -- ▼ 0228: for an automatic bucket: the total, why nobody is listed, the facts' time; the rule to the owner only
    -- was:     'rows', v_rows, 'shares', v_shares);
    'rows', v_rows, 'shares', v_shares,
    'total', case when v_kind = 'auto' then v_total end,
    'total_capped', case when v_kind = 'auto' then v_total >= 50000 end,
    'paused', coalesce(v_kind = 'auto' and (v_eval->>'paused')::boolean, false),
    'stale', case when v_kind = 'auto' then v_eval->>'stale' end,
    'facts_as_of', case when v_kind = 'auto' and v_eval ? 'query' then to_jsonb(now()) end,
    'rule_params', case when v_kind = 'auto' and v_access = 'owner' then v_rule_params end);
    -- ▲ 0228
end;
$$;

-- ▼ 0228: + the rule (p_rule, cleaned) and its address (p_rule_params) of an automatic bucket. The old
-- five-argument declaration goes in this same transaction (a second declaration would make every call by
-- its five named arguments ambiguous).
drop function if exists screening_v2.candidate_bucket_create(uuid, text, text, uuid[], uuid);
-- ▲ 0228
create or replace function screening_v2.candidate_bucket_create(
  -- ▼ 0228
  -- was:   p_user uuid, p_name text, p_colour text, p_ids uuid[], p_scope_owner uuid)
  p_user uuid, p_name text, p_colour text, p_ids uuid[], p_scope_owner uuid,
  p_rule jsonb default null, p_rule_params text default null)
  -- ▲ 0228
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_name text := btrim(p_name);
  v_colour text := coalesce(p_colour, 'terracotta');
  v_actor record;
  v_ids uuid[];
  v_id uuid;
  v_added integer := 0;
  -- ▼ 0228
  v_rule jsonb;
  v_eval jsonb;
  -- ▲ 0228
begin
  if not screening_v2.candidate_bucket_text_ok(v_name) or char_length(v_name) not between 1 and 60 or v_name ~ '[[:cntrl:]]' then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;
  -- ▼ 0228: an automatic bucket: a rule that cleans, its address, no candidate ids, and a rule that works now
  -- (a rule already stale would list nobody from the start).
  if p_rule is not null or p_rule_params is not null then
    if p_rule is null or p_rule_params is null or octet_length(p_rule_params) not between 1 and 4096
       or cardinality(coalesce(p_ids, '{}'::uuid[])) > 0 then
      return jsonb_build_object('ok', false, 'code', 'invalid_rule');
    end if;
    begin
      v_rule := screening_v2.candidate_bucket_rule_clean(p_rule);
    exception when sqlstate '22023' then
      return jsonb_build_object('ok', false, 'code', 'invalid_rule');
    end;
    -- What is stored is the address rebuilt here from the cleaned rule, never p_rule_params as sent.
    if octet_length(coalesce(screening_v2.candidate_bucket_rule_params(v_rule), '')) not between 1 and 4096 then
      return jsonb_build_object('ok', false, 'code', 'invalid_rule');
    end if;
    v_eval := screening_v2.candidate_bucket_rule_eval(p_user, v_rule);
    if v_eval ? 'stale' then
      return jsonb_build_object('ok', false, 'code', 'invalid_rule');
    end if;
  end if;
  -- ▲ 0228
  select * into v_actor from screening_v2.candidate_bucket_actor(p_user);
  perform pg_advisory_xact_lock(hashtext('bucket:' || p_user::text));
  if (select count(*) from screening_v2.candidate_buckets b where b.owner_id = p_user and b.archived_at is null) >= 100 then
    return jsonb_build_object('ok', false, 'code', 'bucket_limit');
  end if;
  v_ids := array(select distinct x from unnest(coalesce(p_ids, '{}'::uuid[])) x where x is not null);
  if cardinality(v_ids) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  begin
    -- ▼ 0228
    -- was:     insert into screening_v2.candidate_buckets (owner_id, owner_name, owner_email, name, colour)
    -- was:     values (p_user, v_actor.name, coalesce(v_actor.email, ''), v_name, v_colour)
    insert into screening_v2.candidate_buckets (owner_id, owner_name, owner_email, name, colour, kind, rule, rule_params)
    values (p_user, v_actor.name, coalesce(v_actor.email, ''), v_name, v_colour,
            case when v_rule is null then 'picked' else 'auto' end, v_rule,
            case when v_rule is null then null else screening_v2.candidate_bucket_rule_params(v_rule) end)
    -- ▲ 0228
    returning id into v_id;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'name_taken');
  end;
  insert into screening_v2.candidate_bucket_members (bucket_id, candidate_id)
  select v_id, c.id from screening_v2.candidates c
   where c.id = any(v_ids) and (p_scope_owner is null or c.owner_id = p_scope_owner);
  get diagnostics v_added = row_count;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_create', v_id,
    -- ▼ 0228: + the kind
    -- was:     jsonb_build_object('op', 'create', 'added', v_added, 'skipped', cardinality(v_ids) - v_added));
    jsonb_build_object('op', 'create', 'added', v_added, 'skipped', cardinality(v_ids) - v_added,
                       'kind', case when v_rule is null then 'picked' else 'auto' end));
    -- ▲ 0228
  return jsonb_build_object('ok', true, 'bucket', screening_v2.candidate_bucket_card(p_user, v_id, v_actor.email),
                            'added', v_added, 'skipped', cardinality(v_ids) - v_added);
end;
$$;

create or replace function screening_v2.candidate_bucket_edit_members(
  p_user uuid, p_bucket uuid, p_add uuid[], p_remove uuid[], p_scope_owner uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_add uuid[];
  v_rem uuid[];
  v_eligible uuid[];
  v_new uuid[];
  v_removed integer;
  v_size integer;
begin
  if screening_v2.candidate_bucket_access(p_user, p_bucket) is distinct from 'owner' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  perform 1 from screening_v2.candidate_buckets b
   where b.id = p_bucket and b.owner_id = p_user and b.archived_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  -- ▼ 0228: nobody is added to or removed from an automatic bucket by hand (decision 1)
  if exists (select 1 from screening_v2.candidate_buckets b where b.id = p_bucket and b.kind = 'auto') then
    return jsonb_build_object('ok', false, 'code', 'auto_bucket');
  end if;
  -- ▲ 0228
  v_add := array(select distinct x from unnest(coalesce(p_add, '{}'::uuid[])) x where x is not null);
  v_rem := array(select distinct x from unnest(coalesce(p_remove, '{}'::uuid[])) x where x is not null and x <> all(v_add));
  if cardinality(v_add) > 500 or cardinality(v_rem) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  v_eligible := array(select c.id from screening_v2.candidates c
                       where c.id = any(v_add) and (p_scope_owner is null or c.owner_id = p_scope_owner));
  v_new := array(select e from unnest(v_eligible) e
                  where not exists (select 1 from screening_v2.candidate_bucket_members m
                                     where m.bucket_id = p_bucket and m.candidate_id = e));
  select count(*) into v_size from screening_v2.candidate_bucket_members m where m.bucket_id = p_bucket;
  select count(*) into v_removed from screening_v2.candidate_bucket_members m
   where m.bucket_id = p_bucket and m.candidate_id = any(v_rem);
  if v_size - v_removed + cardinality(v_new) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  delete from screening_v2.candidate_bucket_members m where m.bucket_id = p_bucket and m.candidate_id = any(v_rem);
  insert into screening_v2.candidate_bucket_members (bucket_id, candidate_id)
  select p_bucket, e from unnest(v_new) e;
  update screening_v2.candidate_buckets b set updated_at = now() where b.id = p_bucket;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_update', p_bucket,
    jsonb_build_object('op', 'members', 'added', cardinality(v_new), 'removed', v_removed,
                       'skipped', cardinality(v_add) - cardinality(v_eligible)));
  return jsonb_build_object('ok', true, 'added', cardinality(v_new), 'removed', v_removed,
                            'skipped', cardinality(v_add) - cardinality(v_eligible),
                            'size', v_size - v_removed + cardinality(v_new));
end;
$$;

-- Move is all or nothing, in this one transaction.
create or replace function screening_v2.candidate_bucket_move(
  p_user uuid, p_from uuid, p_to uuid, p_ids uuid[], p_scope_owner uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ids uuid[];
  v_movable uuid[];
  v_new uuid[];
  v_size_from integer;
  v_size_to integer;
begin
  if screening_v2.candidate_bucket_access(p_user, p_from) is distinct from 'owner'
     or screening_v2.candidate_bucket_access(p_user, p_to) is distinct from 'owner' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if p_from = p_to then
    return jsonb_build_object('ok', false, 'code', 'same_bucket');
  end if;
  -- Both rows, always in id order (no deadlock between two moves the other way round).
  perform 1 from screening_v2.candidate_buckets b
   where b.id in (p_from, p_to) and b.owner_id = p_user and b.archived_at is null
   order by b.id for update;
  if (select count(*) from screening_v2.candidate_buckets b
       where b.id in (p_from, p_to) and b.owner_id = p_user and b.archived_at is null) <> 2 then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  -- ▼ 0228: nothing moves into or out of an automatic bucket (decision 1)
  if exists (select 1 from screening_v2.candidate_buckets b where b.id in (p_from, p_to) and b.kind = 'auto') then
    return jsonb_build_object('ok', false, 'code', 'auto_bucket');
  end if;
  -- ▲ 0228
  v_ids := array(select distinct x from unnest(coalesce(p_ids, '{}'::uuid[])) x where x is not null);
  if cardinality(v_ids) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  -- Movable: in the source bucket, and (for an interviewer) the interviewer's own candidate.
  v_movable := array(select m.candidate_id from screening_v2.candidate_bucket_members m
                       join screening_v2.candidates c on c.id = m.candidate_id
                      where m.bucket_id = p_from and m.candidate_id = any(v_ids)
                        and (p_scope_owner is null or c.owner_id = p_scope_owner));
  v_new := array(select e from unnest(v_movable) e
                  where not exists (select 1 from screening_v2.candidate_bucket_members m
                                     where m.bucket_id = p_to and m.candidate_id = e));
  select count(*) into v_size_to from screening_v2.candidate_bucket_members m where m.bucket_id = p_to;
  if v_size_to + cardinality(v_new) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  insert into screening_v2.candidate_bucket_members (bucket_id, candidate_id)
  select p_to, e from unnest(v_new) e;
  delete from screening_v2.candidate_bucket_members m where m.bucket_id = p_from and m.candidate_id = any(v_movable);
  update screening_v2.candidate_buckets b set updated_at = now() where b.id in (p_from, p_to);
  select count(*) into v_size_from from screening_v2.candidate_bucket_members m where m.bucket_id = p_from;
  select count(*) into v_size_to from screening_v2.candidate_bucket_members m where m.bucket_id = p_to;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_update', p_from,
    jsonb_build_object('op', 'move', 'to', p_to, 'moved', cardinality(v_movable),
                       'skipped', cardinality(v_ids) - cardinality(v_movable)));
  return jsonb_build_object('ok', true, 'moved', cardinality(v_movable),
                            'skipped', cardinality(v_ids) - cardinality(v_movable),
                            'size_from', v_size_from, 'size_to', v_size_to);
end;
$$;

create or replace function screening_v2.candidate_bucket_thread(p_user uuid, p_bucket uuid, p_candidate uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
  v_list jsonb;
  -- ▼ 0228
  v_matches boolean;
  -- ▲ 0228
begin
  -- ▼ 0228: a thread is open while the candidate is in the bucket (picked: a member row; automatic: matches
  -- the rule now), and, in an automatic bucket, also after they stop matching when it holds messages for them
  -- (read only: `can_post` false; decision 5).
  -- was:   if screening_v2.candidate_bucket_access(p_user, p_bucket) is null
  -- was:      or not screening_v2.candidate_bucket_is_member(p_bucket, p_candidate) then
  if screening_v2.candidate_bucket_access(p_user, p_bucket) is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  v_matches := coalesce(screening_v2.candidate_bucket_matches(p_bucket, p_candidate), false);
  if not v_matches
     and not exists (select 1 from screening_v2.candidate_buckets b
                      where b.id = p_bucket and b.kind = 'auto'
                        and exists (select 1 from screening_v2.candidate_bucket_messages g
                                     where g.bucket_id = b.id and g.candidate_id = p_candidate)) then
  -- ▲ 0228
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  update screening_v2.candidate_bucket_notifications n set seen_at = now()
   where n.recipient_email = v_email and n.kind = 'message' and n.bucket_id = p_bucket
     and n.candidate_id = p_candidate and n.seen_at is null;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', g.id, 'author_name', g.author_name, 'mine', g.author_id = p_user,
           'mark', g.mark, 'body', g.body, 'created_at', g.created_at) order by g.created_at, g.id), '[]'::jsonb)
    into v_list
    from (select * from screening_v2.candidate_bucket_messages m
           where m.bucket_id = p_bucket and m.candidate_id = p_candidate
           order by m.created_at, m.id limit 300) g;
  -- ▼ 0228
  -- was:   return jsonb_build_object('ok', true, 'messages', v_list, 'can_post', true);
  return jsonb_build_object('ok', true, 'messages', v_list, 'can_post', v_matches, 'matches', v_matches);
  -- ▲ 0228
end;
$$;

create or replace function screening_v2.candidate_bucket_post(
  p_user uuid, p_bucket uuid, p_candidate uuid, p_mark text, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_access text;
  v_actor record;
  v_body text := case when screening_v2.candidate_bucket_text_ok(p_body) then btrim(p_body) end;
  v_owner uuid;
  v_owner_email text;
  v_msg screening_v2.candidate_bucket_messages;
  -- ▼ 0228
  v_kind text;
  -- ▲ 0228
begin
  v_access := screening_v2.candidate_bucket_access(p_user, p_bucket);
  if v_access is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  select * into v_actor from screening_v2.candidate_bucket_actor(p_user);

  -- Share locks on what access rests on: an unshare, an archive or a member removal needs the exclusive
  -- lock, so it waits for this post or runs first (and this post then finds nothing: no message lands after it).
  -- ▼ 0228: + the kind
  -- was:   perform 1 from screening_v2.candidate_buckets b where b.id = p_bucket and b.archived_at is null for share;
  select b.kind into v_kind from screening_v2.candidate_buckets b where b.id = p_bucket and b.archived_at is null for share;
  -- ▲ 0228
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if v_access = 'owner' then
    perform 1 from screening_v2.candidate_buckets b where b.id = p_bucket and b.owner_id = p_user and b.archived_at is null for share;
  else
    perform 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = p_bucket and s.email = v_actor.email for share;
  end if;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  -- ▼ 0228: an automatic bucket takes a post only for someone who matches its rule now (decision 5)
  if v_kind = 'auto' then
    if not coalesce(screening_v2.candidate_bucket_matches(p_bucket, p_candidate), false) then
      return jsonb_build_object('ok', false, 'code', 'not_matching');
    end if;
  else
  -- ▲ 0228
  perform 1 from screening_v2.candidate_bucket_members m
   where m.bucket_id = p_bucket and m.candidate_id = p_candidate for share;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  -- ▼ 0228
  end if;
  -- ▲ 0228

  if (p_mark is null and v_body is null)
     or (btrim(p_body) <> '' and v_body is null)
     or (p_mark is not null and p_mark not in ('yes', 'no', 'maybe'))
     or char_length(v_body) > 2000
     or v_body ~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]' then
    return jsonb_build_object('ok', false, 'code', 'empty_message');
  end if;

  -- One post at a time per thread, so the 300 limit holds.
  perform pg_advisory_xact_lock(hashtext('bucket-thread:' || p_bucket::text || ':' || p_candidate::text));
  if (select count(*) from screening_v2.candidate_bucket_messages m
       where m.bucket_id = p_bucket and m.candidate_id = p_candidate) >= 300 then
    return jsonb_build_object('ok', false, 'code', 'thread_full');
  end if;

  insert into screening_v2.candidate_bucket_messages (bucket_id, candidate_id, author_id, author_name, author_email, mark, body)
  values (p_bucket, p_candidate, p_user, v_actor.name, v_actor.email, p_mark, v_body)
  returning * into v_msg;

  -- The owner, plus earlier participants of this thread who still have access; never the author.
  -- Each one's CURRENT confirmed email is read now (the snapshots on the rows can be stale).
  select b.owner_id into v_owner from screening_v2.candidate_buckets b where b.id = p_bucket;
  select a.email into v_owner_email from screening_v2.candidate_bucket_actor(v_owner) a;
  insert into screening_v2.candidate_bucket_notifications
    (recipient_email, kind, bucket_id, candidate_id, message_id, actor_id, actor_name)
  select r.email, 'message', p_bucket, p_candidate, v_msg.id, p_user, v_actor.name
    from (
      select v_owner_email as email where v_owner <> p_user
      union
      select (select a.email from screening_v2.candidate_bucket_actor(d.author_id) a)
        from (select distinct g.author_id from screening_v2.candidate_bucket_messages g
               where g.bucket_id = p_bucket and g.candidate_id = p_candidate and g.id <> v_msg.id
                 and g.author_id <> p_user) d
    ) r
   where r.email is not null and r.email is distinct from v_actor.email
     and (r.email = v_owner_email
          or exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = p_bucket and s.email = r.email));

  perform screening_v2.candidate_bucket_audit(p_user, 'resource_create', p_bucket,
    jsonb_build_object('op', 'message', 'candidate_id', p_candidate, 'message_id', v_msg.id,
                       'has_mark', p_mark is not null, 'has_body', v_body is not null));
  return jsonb_build_object('ok', true, 'message', jsonb_build_object(
    'id', v_msg.id, 'author_name', v_msg.author_name, 'mine', true, 'mark', v_msg.mark,
    'body', v_msg.body, 'created_at', v_msg.created_at));
end;
$$;

create or replace function screening_v2.candidate_bucket_for_candidate(p_user uuid, p_candidate uuid, p_scope_owner uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
  v_mine jsonb;
  v_visible jsonb;
begin
  if not exists (select 1 from screening_v2.candidates c
                  where c.id = p_candidate and (p_scope_owner is null or c.owner_id = p_scope_owner)) then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'colour', x.colour, 'in', x.is_in)
                            order by x.created_at desc, x.id), '[]'::jsonb) into v_mine
    from (select b.id, b.name, b.colour, b.created_at,
                 screening_v2.candidate_bucket_is_member(b.id, p_candidate) as is_in
            from screening_v2.candidate_buckets b
           where b.owner_id = p_user and b.archived_at is null and b.kind = 'picked'
           order by b.created_at desc, b.id limit 100) x;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'colour', x.colour, 'owner_name', x.owner_name,
                                               'mine', x.owner_id = p_user, 'messages', x.messages)
                            order by x.created_at desc, x.id), '[]'::jsonb) into v_visible
    from (select b.id, b.name, b.colour, b.owner_name, b.owner_id, b.created_at,
                 (select count(*) from screening_v2.candidate_bucket_messages g
                   where g.bucket_id = b.id and g.candidate_id = p_candidate) as messages
            from screening_v2.candidate_buckets b
           where b.archived_at is null
             -- ▼ 0228: an automatic bucket is listed here only when it holds messages for the candidate (its
             -- rule is not evaluated on the candidate page)
             -- was:              and screening_v2.candidate_bucket_is_member(b.id, p_candidate)
             and (screening_v2.candidate_bucket_is_member(b.id, p_candidate)
                  or (b.kind = 'auto' and exists (select 1 from screening_v2.candidate_bucket_messages g
                                                   where g.bucket_id = b.id and g.candidate_id = p_candidate)))
             -- ▲ 0228
             and (b.owner_id = p_user
                  or exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = b.id and s.email = v_email))
           order by b.created_at desc, b.id limit 100) x;
  return jsonb_build_object('ok', true, 'mine', v_mine, 'visible', v_visible);
end;
$$;

-- The unread rows this login may still see (access kept, candidate still in the bucket), capped at 99.
-- Only the newest 300 unread rows are looked at (index scan), then the visibility checks run on those.
create or replace function screening_v2.candidate_bucket_unread_count(p_user uuid, p_email text)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select least(99, count(*))::integer
    from (select n.id, n.kind, n.bucket_id, n.candidate_id
            from screening_v2.candidate_bucket_notifications n
           where p_email is not null and n.recipient_email = p_email and n.seen_at is null
           order by n.created_at desc, n.id desc
           limit 300) n
    join screening_v2.candidate_buckets b on b.id = n.bucket_id and b.archived_at is null
   where (b.owner_id = p_user
          or exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = b.id and s.email = p_email))
     and (n.kind = 'shared'
          -- ▼ 0228: an automatic bucket: access only, its rule is not evaluated for the bell
          or b.kind = 'auto'
          -- ▲ 0228
          or exists (select 1 from screening_v2.candidate_bucket_members m
                      where m.bucket_id = n.bucket_id and m.candidate_id = n.candidate_id))
$$;

-- The bell: unread first, then newest. Rows are picked first through the indexes (newest 300 unread, newest 60
-- read of this recipient), then checked for access; the work never grows with the rows a person ever got.
create or replace function screening_v2.candidate_bucket_notifications(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
  v_items jsonb;
begin
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  if v_email is null then
    return jsonb_build_object('ok', true, 'unread', 0, 'items', '[]'::jsonb);
  end if;
  with pick as (
    (select n.id, n.kind, n.bucket_id, n.candidate_id, n.actor_name, n.created_at, n.seen_at
       from screening_v2.candidate_bucket_notifications n
      where n.recipient_email = v_email and n.seen_at is null
      order by n.created_at desc, n.id desc limit 300)
    union all
    (select n.id, n.kind, n.bucket_id, n.candidate_id, n.actor_name, n.created_at, n.seen_at
       from screening_v2.candidate_bucket_notifications n
      where n.recipient_email = v_email and n.seen_at is not null
      order by n.created_at desc, n.id desc limit 60)
  ), vis as (
    select n.id, n.kind, n.bucket_id, n.candidate_id, n.actor_name, n.created_at, n.seen_at, b.name as bucket_name, c.name as candidate_name
      from pick n
      join screening_v2.candidate_buckets b on b.id = n.bucket_id and b.archived_at is null
      left join screening_v2.candidates c on c.id = n.candidate_id
     where (b.owner_id = p_user
            or exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = b.id and s.email = v_email))
       and (n.kind = 'shared'
            -- ▼ 0228: an automatic bucket: access only, its rule is not evaluated for the bell
            or b.kind = 'auto'
            -- ▲ 0228
            or exists (select 1 from screening_v2.candidate_bucket_members m
                        where m.bucket_id = n.bucket_id and m.candidate_id = n.candidate_id))
  ), items as (
    select 'u:' || v.bucket_id::text || ':' || v.candidate_id::text as key, 'message'::text as kind, v.bucket_id,
           v.candidate_id, max(v.bucket_name) as bucket_name, max(v.candidate_name) as candidate_name,
           (array_agg(v.actor_name order by v.created_at desc, v.id))[1] as actor_name,
           count(*)::integer as cnt, true as unread, max(v.created_at) as created_at
      from vis v where v.kind = 'message' and v.seen_at is null
     group by v.bucket_id, v.candidate_id
    union all
    select v.id::text, v.kind, v.bucket_id, v.candidate_id, v.bucket_name, v.candidate_name, v.actor_name, 1,
           v.seen_at is null, v.created_at
      from vis v where v.kind = 'shared' or v.seen_at is not null
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'key', i.key, 'kind', i.kind, 'bucket_id', i.bucket_id, 'bucket_name', i.bucket_name,
           'candidate_id', i.candidate_id, 'candidate_name', i.candidate_name, 'actor_name', i.actor_name,
           'count', i.cnt, 'unread', i.unread, 'created_at', i.created_at)
           order by i.unread desc, i.created_at desc, i.key), '[]'::jsonb)
    into v_items
    from (select * from items order by unread desc, created_at desc, key limit 30) i;
  return jsonb_build_object('ok', true, 'unread', screening_v2.candidate_bucket_unread_count(p_user, v_email), 'items', v_items);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 5. Posture: service-role only on every candidate_bucket_* function (0225's loop, re-run so the new and
-- re-declared ones are covered); the list's id reader is the owner's only, as 0191's builders.
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'screening_v2' and p.proname like 'candidate\_bucket\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;
revoke all on function screening_v2.candidate_list_ids(jsonb, integer, uuid[]) from public, anon, authenticated, service_role;

comment on function screening_v2.candidate_list_ids(jsonb, integer, uuid[]) is
  '0228: the first p_cap ids of a list query in the list''s order (the list''s own builders), optionally only among p_only. Refuses a query with a bucket. Owner only.';
comment on function screening_v2.candidate_bucket_rule_query(uuid, date) is
  '0228: an automatic bucket''s rule as the list''s query object under its owner''s access now, or {paused} / {stale}. Service-role only.';
