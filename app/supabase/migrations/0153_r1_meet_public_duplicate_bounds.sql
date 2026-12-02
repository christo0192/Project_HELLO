-- 0153 (M035, duplicate bounds). The owner's rule (2026-12-01): "there will be many candidates
-- with duplicates that doesn't mean the r1 interview should get blocked". 0151 pooled every Ashby
-- record of the typed email, but under small bounds: a person with more than 20 Ashby records on
-- one email got 503 (production 2026-12-02: candidate.search answered moreDataAvailable for limit
-- 20 -> r1_meet_public_match_limit search_limit). The page now reads Ashby's whole search page
-- (100, Ashby's maximum), pools up to 100 records and 200 applications, and the database accepts
-- what the page sends:
--
--   §1 r1_meet_public_local_rows (newest 0144 §6): p_limit 1..101 (was 1..21), default 101 (was
--      21). The page asks for 101 rows (100 + 1, so more than 100 is seen and answered 503).
--   §2 r1_meet_public_import_person_application (newest 0151 §2): p_ashby_candidate_ids 1..200
--      (was 1..10).
--   §3 r1_meet_public_person_check (newest 0151 §3): p_ashby_candidate_ids 1..200 (was 1..10).
--   §90 privileges and comments, restated exactly as 0144 and 0151 grant them.
--
-- Each function is lifted in full from its newest declaration, byte-identical except the lines
-- between the ▼/▲ 0153 M035-BOUND markers. Signatures, volatility, security and search_path are
-- unchanged (a parameter default may change under CREATE OR REPLACE; its type may not). Nothing
-- else changes: r1_meet_public_refusal, the 0144 import and person check, the phone lane, the
-- screening pipeline and the voice apps are untouched. The person probes of §2 and §3 scan the
-- links table as before (no index on external_candidate_id, as 0143 and 0151 note); a pool of 200
-- ids makes each probe compare more ids per row, not read more rows.
--
-- Forward-only and re-runnable: three `create or replace function`, grants and comments; no table,
-- column, constraint, index or row changes. No lock beyond the catalog's.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_meet_public_local_rows: up to 101 rows per side.
-- ---------------------------------------------------------------------------------------------
-- Lifted in full from 0144 (its newest declaration), byte-identical except the two marked lines of
-- 0153 M035-BOUND (the default and the bound of p_limit, the same change).
create or replace function screening_v2.r1_meet_public_local_rows(
  p_email text,
  p_phone text,
  -- ▼ 0153 M035-BOUND the default asks for 101 rows (the page's 100 + 1)
  p_limit integer default 101
  -- ▲ 0153 M035-BOUND the default asks for 101 rows (the page's 100 + 1)
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_rows jsonb;
begin
  -- 1. Validation: a closed answer, no field and no value.
  if (p_email is null and p_phone is null)
  -- ▼ 0153 M035-BOUND p_limit 1..101 (was 1..21)
     or p_limit is null or p_limit not between 1 and 101
  -- ▲ 0153 M035-BOUND p_limit 1..101 (was 1..21)
     or (p_email is not null
         and (p_email <> lower(btrim(p_email))
              or char_length(p_email) not between 3 and 254
              or p_email !~ '^[^@]+@[^@]+$'))
     or (p_phone is not null and p_phone !~ '^\+91[6-9][0-9]{9}$') then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  -- 2. Each side by its index (a null input matches nothing), then the holds and the links.
  with by_email as (
    select c.id
      from screening_v2.candidates c
     where c.email is not null and lower(btrim(c.email)) = p_email
     order by c.id
     limit p_limit
  ),
  by_phone as (
    select c.id
      from screening_v2.candidates c
     where c.phone_e164 = p_phone
     order by c.id
     limit p_limit
  ),
  matched as (
    select coalesce(e.id, ph.id) as candidate_id,
           case when e.id is not null and ph.id is not null then 'both'
                when e.id is not null then 'email'
                else 'phone' end as matched_by
      from by_email e
      full join by_phone ph on ph.id = e.id
  ),
  people as (
    select x.candidate_id, x.matched_by,
           exists (select 1 from screening_v2.data_subject_requests d
                    where d.candidate_id = x.candidate_id
                      and d.request_type in ('correct', 'restrict', 'delete')
                      and d.request_status in ('pending', 'in_progress', 'fulfilled')) as dsar_hold,
           c.decision_use_blocked_at is not null as decision_blocked
      from matched x
      join screening_v2.candidates c on c.id = x.candidate_id
  ),
  picked as (
    select p.candidate_id, p.matched_by,
           l.external_application_id as application_id,
           l.external_candidate_id as ashby_candidate_id,
           (l.id is null or l.terminal_state is not null) as link_terminal,
           coalesce(m.status = 'enabled' and m.archived_at is null, false) as mapping_enabled,
           p.dsar_hold, p.decision_blocked
      from people p
      left join screening_v2.ashby_application_links l
             on l.candidate_id = p.candidate_id and l.provider = 'ashby'
      left join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
     order by p.candidate_id, l.external_application_id collate "C" nulls last
     limit p_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'candidate_id', r.candidate_id::text,
           'matched_by', r.matched_by,
           'application_id', r.application_id,
           'ashby_candidate_id', r.ashby_candidate_id,
           'link_terminal', r.link_terminal,
           'mapping_enabled', r.mapping_enabled,
           'dsar_hold', r.dsar_hold,
           'decision_blocked', r.decision_blocked)
         order by r.candidate_id, r.application_id collate "C" nulls last), '[]'::jsonb)
    into v_rows
    from picked r;

  return jsonb_build_object('status', 'ok', 'rows', v_rows);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §2. r1_meet_public_import_person_application: a pool of up to 200 Ashby records.
-- ---------------------------------------------------------------------------------------------
-- Lifted in full from 0151 (its newest declaration), byte-identical except the marked hunk 0153
-- M035-BOUND (the pool bound). The 0151 M035-DUP-c marker text naming 1..10 is kept byte-for-byte.
create or replace function screening_v2.r1_meet_public_import_person_application(
  p_ashby_application_id text,
  p_ashby_candidate_id text,
  -- ▼ 0151 M035-DUP-c every Ashby record of the person (the pool)
  p_ashby_candidate_ids text[],
  -- ▲ 0151 M035-DUP-c every Ashby record of the person (the pool)
  p_ashby_job_id text,
  p_ashby_stage_id text,
  p_name text,
  p_email text,
  p_phone_e164 text,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_link_id uuid;
  v_link_candidate uuid;
  v_link_terminal text;
  v_mapping_id uuid;
  v_role_id uuid;
  v_owner_id uuid;
  v_candidate_id uuid;
  -- ▼ 0151 M035-DUP-c the person: the pool plus this application's Ashby candidate, lower-cased
  v_people text[];
  -- ▲ 0151 M035-DUP-c the person: the pool plus this application's Ashby candidate, lower-cased
begin
  -- 1. Validation. Nothing is read or written.
  if p_ashby_application_id is null or p_ashby_application_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'application_id');
  end if;
  if p_ashby_candidate_id is null or p_ashby_candidate_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'ashby_candidate_id');
  end if;
  -- ▼ 0151 M035-DUP-c the pool: 1..10 UUID-shaped Ashby candidate ids
  if p_ashby_candidate_ids is null
  -- ▼ 0153 M035-BOUND the pool: 1..200 ids (was 1..10)
     or cardinality(p_ashby_candidate_ids) not between 1 and 200
  -- ▲ 0153 M035-BOUND the pool: 1..200 ids (was 1..10)
     or exists (select 1 from unnest(p_ashby_candidate_ids) x(id) where x.id is null or x.id !~* c_uuid) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'ashby_candidate_ids');
  end if;
  v_people := array(select distinct lower(x.id)
                      from unnest(p_ashby_candidate_ids || p_ashby_candidate_id) x(id));
  -- ▲ 0151 M035-DUP-c the pool: 1..10 UUID-shaped Ashby candidate ids
  if p_ashby_job_id is null or char_length(p_ashby_job_id) not between 1 and 256 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'job_id');
  end if;
  if p_ashby_stage_id is not null and char_length(p_ashby_stage_id) not between 1 and 256 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'stage_id');
  end if;
  if p_name is not null
     and (char_length(p_name) not between 1 and 200 or btrim(p_name) = '' or p_name ~ '[[:cntrl:]]') then
    return jsonb_build_object('status', 'invalid_request', 'field', 'name');
  end if;
  if p_email is not null
     and (char_length(p_email) > 254 or p_email !~ '^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+$') then
    return jsonb_build_object('status', 'invalid_request', 'field', 'email');
  end if;
  if p_phone_e164 is not null and p_phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'phone');
  end if;
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;

  -- 2. The application's lock, before any read: two imports of one application run one by one.
  perform pg_advisory_xact_lock(hashtextextended('r1_meet_public:import:' || lower(p_ashby_application_id), 0));

  -- 3. Holds over the Ashby person, erasure and DSAR first, then the decision block.
  if exists (
    select 1
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby'
       -- ▼ 0151 M035-DUP-c any Ashby record of the person
       and (lower(l.external_candidate_id) = any (v_people)
            or l.external_application_id = p_ashby_application_id)
       -- ▲ 0151 M035-DUP-c any Ashby record of the person
       and (l.terminal_reason = 'subject_erasure'
            or exists (select 1 from screening_v2.ashby_erased_application_links e
                        where e.application_link_id = l.id)
            or exists (select 1 from screening_v2.data_subject_requests d
                        where d.candidate_id = l.candidate_id
                          and d.request_type in ('correct', 'restrict', 'delete')
                          and d.request_status in ('pending', 'in_progress', 'fulfilled')))
  ) then
    return jsonb_build_object('status', 'refused', 'code', 'dsar_hold');
  end if;
  if exists (
    select 1
      from screening_v2.ashby_application_links l
      join screening_v2.candidates c on c.id = l.candidate_id
     where l.provider = 'ashby'
       -- ▼ 0151 M035-DUP-c any Ashby record of the person
       and (lower(l.external_candidate_id) = any (v_people)
            or l.external_application_id = p_ashby_application_id)
       -- ▲ 0151 M035-DUP-c any Ashby record of the person
       and c.decision_use_blocked_at is not null
  ) then
    return jsonb_build_object('status', 'refused', 'code', 'candidate_ineligible');
  end if;

  -- 4. An existing link of this application is adopted unchanged (nothing is written).
  select l.id, l.candidate_id, l.terminal_state
    into v_link_id, v_link_candidate, v_link_terminal
    from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = p_ashby_application_id;
  if found then
    if v_link_terminal is not null then
      return jsonb_build_object('status', 'refused', 'code', 'application_terminal');
    end if;
    if v_link_candidate is null then
      return jsonb_build_object('status', 'refused', 'code', 'link_unbound');
    end if;
    return jsonb_build_object('status', 'exists', 'candidate_id', v_link_candidate::text,
                              'application_link_id', v_link_id::text);
  end if;

  -- 5. One R1 per Ashby person: no new shell for a person who has done R1 under another
  --    application (the links of this application were answered in 4).
  if exists (
    select 1
      from screening_v2.ashby_application_links l
      join screening_v2.interview_rounds r on r.candidate_id = l.candidate_id
     where l.provider = 'ashby'
       -- ▼ 0151 M035-DUP-c any Ashby record of the person
       and lower(l.external_candidate_id) = any (v_people)
       -- ▲ 0151 M035-DUP-c any Ashby record of the person
       and r.kind = 'sales_r1'
       and (r.status = 'completed' or r.attempts_counted > 0)
  ) then
    return jsonb_build_object('status', 'refused', 'code', 'candidate_ineligible');
  end if;

  -- 6. The job's enabled, live mapping gives the role and the owner.
  select m.id, m.role_id, m.owner_id
    into v_mapping_id, v_role_id, v_owner_id
    from screening_v2.ashby_job_mappings m
   where m.provider = 'ashby' and m.external_job_id = p_ashby_job_id
     and m.status = 'enabled' and m.archived_at is null
   for share;
  if not found then
    return jsonb_build_object('status', 'refused', 'code', 'mapping_unavailable');
  end if;

  -- 7. The writes, link first.
  insert into screening_v2.ashby_application_links (
    provider, external_application_id, external_candidate_id, external_job_id, external_stage_id,
    job_mapping_id, candidate_id, lifecycle, intake_type, created_at, updated_at)
  values (
    'ashby', p_ashby_application_id, p_ashby_candidate_id, p_ashby_job_id, p_ashby_stage_id,
    v_mapping_id, null, 'imported', 'r1_public_booking', p_now, p_now)
  on conflict (provider, external_application_id) do nothing
  returning id into v_link_id;
  if v_link_id is null then
    -- Another writer (the Ashby import does not take this lock) made the link first: answer from
    -- the re-read, as in 4. Nothing was written here.
    select l.id, l.candidate_id, l.terminal_state
      into v_link_id, v_link_candidate, v_link_terminal
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby' and l.external_application_id = p_ashby_application_id;
    if v_link_terminal is not null then
      return jsonb_build_object('status', 'refused', 'code', 'application_terminal');
    end if;
    if v_link_candidate is null then
      return jsonb_build_object('status', 'refused', 'code', 'link_unbound');
    end if;
    return jsonb_build_object('status', 'exists', 'candidate_id', v_link_candidate::text,
                              'application_link_id', v_link_id::text);
  end if;

  insert into screening_v2.candidates (
    role_id, owner_id, resume_id, name, email, phone_raw, phone_e164, phone_valid, skills,
    experience_years, parsed, status, ats_source, ashby_phone_applied_at, created_at, updated_at)
  values (
    v_role_id, v_owner_id, null, p_name, p_email, null, p_phone_e164, false, '[]'::jsonb,
    null, null, 'queued', 'ashby', case when p_phone_e164 is not null then p_now end, p_now, p_now)
  returning id into v_candidate_id;

  update screening_v2.ashby_application_links
     set candidate_id = v_candidate_id, updated_at = p_now
   where id = v_link_id;

  return jsonb_build_object('status', 'imported', 'candidate_id', v_candidate_id::text,
                            'application_link_id', v_link_id::text);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §3. r1_meet_public_person_check: a pool of up to 200 Ashby records.
-- ---------------------------------------------------------------------------------------------
-- Lifted in full from 0151 (its newest declaration), byte-identical except the marked hunk 0153
-- M035-BOUND (the pool bound).
create or replace function screening_v2.r1_meet_public_person_check(
  p_candidate_id uuid,
  p_ashby_application_id text,
  p_ashby_candidate_ids text[],
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_found boolean;
  v_link_candidate uuid;
  v_person text;
  v_people text[];
begin
  -- 1. Validation. Nothing is read.
  if p_candidate_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'candidate_id');
  end if;
  if p_ashby_application_id is null or p_ashby_application_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'application_id');
  end if;
  if p_ashby_candidate_ids is null
  -- ▼ 0153 M035-BOUND the pool: 1..200 ids (was 1..10)
     or cardinality(p_ashby_candidate_ids) not between 1 and 200
  -- ▲ 0153 M035-BOUND the pool: 1..200 ids (was 1..10)
     or exists (select 1 from unnest(p_ashby_candidate_ids) x(id) where x.id is null or x.id !~* c_uuid) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'ashby_candidate_ids');
  end if;
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;

  -- 2. The application's link, by its verbatim id, bound to THIS candidate.
  select l.candidate_id, l.external_candidate_id
    into v_link_candidate, v_person
    from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = p_ashby_application_id;
  v_found := found;
  if not v_found or v_link_candidate is distinct from p_candidate_id then
    return jsonb_build_object('status', 'refused', 'code', 'application_unknown');
  end if;
  v_people := array(select distinct lower(x.id)
                      from unnest(p_ashby_candidate_ids || v_person) x(id)
                     where x.id is not null);

  -- 3. An erasure or a DSAR hold anywhere on the person.
  if exists (
    select 1
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby'
       and (lower(l.external_candidate_id) = any (v_people) or l.candidate_id = p_candidate_id)
       and (l.terminal_reason = 'subject_erasure'
            or exists (select 1 from screening_v2.ashby_erased_application_links e
                        where e.application_link_id = l.id)
            or exists (select 1 from screening_v2.data_subject_requests d
                        where d.candidate_id = l.candidate_id
                          and d.request_type in ('correct', 'restrict', 'delete')
                          and d.request_status in ('pending', 'in_progress', 'fulfilled')))
  ) then
    return jsonb_build_object('status', 'refused', 'code', 'dsar_hold');
  end if;

  -- 4. A decision block anywhere on the person.
  if exists (
    select 1
      from screening_v2.ashby_application_links l
      join screening_v2.candidates c on c.id = l.candidate_id
     where l.provider = 'ashby'
       and (lower(l.external_candidate_id) = any (v_people) or l.candidate_id = p_candidate_id)
       and c.decision_use_blocked_at is not null
  ) then
    return jsonb_build_object('status', 'refused', 'code', 'candidate_ineligible');
  end if;

  -- 5. A live booking or a live R1 round on ANOTHER candidate of the person.
  if exists (
    select 1
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby'
       and lower(l.external_candidate_id) = any (v_people)
       and l.candidate_id is not null
       and l.candidate_id <> p_candidate_id
       and (exists (select 1 from screening_v2.r1_meet_bookings b
                     where b.candidate_id = l.candidate_id
                       and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'))
            or exists (select 1 from screening_v2.interview_rounds r
                        where r.candidate_id = l.candidate_id and r.kind = 'sales_r1'
                          and (r.status = 'in_progress' or (r.status = 'invited' and r.expires_at > p_now))))
  ) then
    return jsonb_build_object('status', 'refused', 'code', 'already_booked');
  end if;

  -- 6. A done R1 on ANOTHER candidate of the person.
  if exists (
    select 1
      from screening_v2.ashby_application_links l
      join screening_v2.interview_rounds r on r.candidate_id = l.candidate_id
     where l.provider = 'ashby'
       and lower(l.external_candidate_id) = any (v_people)
       and l.candidate_id <> p_candidate_id
       and r.kind = 'sales_r1'
       and (r.status = 'completed' or r.attempts_counted > 0)
  ) then
    return jsonb_build_object('status', 'refused', 'code', 'r1_completed');
  end if;

  return jsonb_build_object('status', 'eligible');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments.
-- ---------------------------------------------------------------------------------------------
-- CREATE OR REPLACE keeps an existing ACL; restated so the contract is local. All three RPCs are
-- service-role only, as 0144 and 0151 grant them.
revoke all on function screening_v2.r1_meet_public_local_rows(text, text, integer) from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_local_rows(text, text, integer) to service_role;
revoke all on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz)
  to service_role;
revoke all on function screening_v2.r1_meet_public_person_check(uuid, text, text[], timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_person_check(uuid, text, text[], timestamptz)
  to service_role;

comment on function screening_v2.r1_meet_public_local_rows(text, text, integer) is
  '0144 (M035 S04 fix round, S12): the public R1 booking page''s read-only local match lookup. '
  'Takes the normalised typed email and phone (the only RPC that does) and matches candidates by '
  'lower(btrim(email)) and by phone_e164, at most p_limit (1..101 since 0153; default 101) per '
  'side, joined to their Ashby links, the links'' mappings, the 0130 DSAR hold and the decision '
  'block. Answers {status:ok, rows} with exactly candidate_id, matched_by, application_id, '
  'ashby_candidate_id, link_terminal, mapping_enabled, dsar_hold, decision_blocked per row (a '
  'candidate with no link is one fail-closed row), ordered by candidate id then application id, '
  'or {status:invalid_request}. Ids and flags only: never an email, a name or a number. Writes, '
  'raises and stores nothing. Service-role only.';
comment on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz) is
  '0151 (M035 duplicates): r1_meet_public_import_application (0144) with the whole person. '
  'p_ashby_candidate_ids carries every Ashby record of the person (1..200 UUID-shaped ids since '
  '0153); the holds over the person (dsar_hold, candidate_ineligible) and one R1 per person read '
  'every one of them. Everything else as 0144: arguments only from Ashby reads, a per-application '
  'lock, adoption of an existing link, the enabled live mapping of the job, link first then the '
  'shell. Answers {status:imported|exists, candidate_id, application_link_id} | {status:refused, '
  'code} | {status:invalid_request, field}: ids only. Service-role only.';
comment on function screening_v2.r1_meet_public_person_check(uuid, text, text[], timestamptz) is
  '0151 (M035 duplicates): the public R1 booking page''s book-path lookup over the whole person '
  '(the pool of Ashby records the page read by the typed email, 1..200 ids since 0153, plus the '
  'link''s own Ashby candidate id). Answers application_unknown, dsar_hold, candidate_ineligible, '
  'already_booked (a live booking or live sales_r1 round on ANOTHER candidate of the person), '
  'r1_completed (a completed or counted sales_r1 round on ANOTHER candidate), or eligible; or '
  'invalid_request (+field). The candidate''s own rounds are the 0143 precheck''s. Writes, locks '
  'and stores nothing. Service-role only.';

notify pgrst, 'reload schema';
