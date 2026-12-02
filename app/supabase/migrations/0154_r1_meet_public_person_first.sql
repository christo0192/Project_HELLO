-- 0154 (M035, person first). The owner's third production test (2026-12-02 13:50 IST): the page
-- listed his roles, he picked one, and got 404. The person had done R1 (another candidate of the
-- same Ashby person holds a completed sales_r1 round with two counted attempts), and one R1 per
-- person is the agreed rule; the defects were that the page offered roles first and refused only
-- after the pick, and that the import answered that refusal with the code of a decision block.
--
--   §1 r1_meet_public_round_reusable(p_round_id, p_now): internal. The live round the create would
--      RE-LINK instead of refusing (0142 step 10 reuse, as r1_meet_public_refusal reads it).
--   §2 r1_meet_public_done_r1(p_candidate_id): internal. THE one-R1 predicate of the person-wide
--      gate: a sales_r1 round that is completed or holds a counted attempt (as 0143 §12, 0151 §3
--      step 6 and the import's step 5 read it).
--   §3 r1_meet_public_person_state(p_ashby_candidate_ids, p_now): the page's person-wide gate, asked
--      right after the pool is read and BEFORE any role is offered or any application is read. It
--      needs no candidate id and no application id. It answers refused only where every later
--      step would refuse too, whichever of the person's candidates books (see its comment), so
--      it is an earlier gate, never a new rule: the import, the person check, the precheck and
--      the create keep every check they have.
--   §4 r1_meet_public_import_person_application (newest 0153), lifted with ONE marked hunk
--      M035-PERSON-a: its step 5 (one R1 per Ashby person) answers r1_completed, not
--      candidate_ineligible (which stays the code of a decision block, step 3).
--   §90 privileges and comments: the gate is service-role only; the two helpers are internal.
--
-- Forward-only and re-runnable: four `create or replace function`, grants and comments; no table,
-- column, constraint, index or row changes. No lock beyond the catalog's.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_meet_public_round_reusable: the live round the create would re-link.
-- ---------------------------------------------------------------------------------------------
-- The predicate of r1_meet_public_refusal (0151) and r1_meet_create_round_from_public (0143) step
-- 9c, copied: a Meet round that is live and unexpired, with starts and attempts left, no live
-- session and no live booking. A browser round is never taken over. A missing round is false.
create or replace function screening_v2.r1_meet_public_round_reusable(p_round_id uuid, p_now timestamptz)
returns boolean
language sql
stable
security invoker
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select r.channel = 'meet'
       and r.status in ('invited', 'in_progress')
       and r.expires_at > p_now
       and r.starts_used < 3
       and r.attempts_counted < r.attempts_allowed
       and not exists (select 1 from screening_v2.call_sessions s
                        where s.interview_round_id = r.id
                          and s.status in ('created', 'waiting', 'in_progress'))
       and not exists (select 1 from screening_v2.r1_meet_bookings b
                        where b.round_id = r.id
                          and b.status not in ('completed', 'cancelled', 'failed', 'drained'))
      from screening_v2.interview_rounds r
     where r.id = p_round_id), false)
$$;

-- ---------------------------------------------------------------------------------------------
-- §2. r1_meet_public_done_r1: the one-R1 predicate of the person-wide gate.
-- ---------------------------------------------------------------------------------------------
-- A candidate has done R1 when one of its sales_r1 rounds is completed or holds a counted attempt
-- (HR's retake round, once cancelled or expired, keeps its count). The same predicate as 0143 §12
-- (own candidate), 0151 §3 step 6 (another candidate) and the import's step 5. An owner rule that
-- changes what counts (a tester exemption, or only a Meet R1) changes THIS function for the gate,
-- and those three for the later steps.
create or replace function screening_v2.r1_meet_public_done_r1(p_candidate_id uuid)
returns boolean
language sql
stable
security invoker
set search_path = pg_catalog, screening_v2
as $$
  select exists (select 1 from screening_v2.interview_rounds r
                  where r.candidate_id = p_candidate_id and r.kind = 'sales_r1'
                    and (r.status = 'completed' or r.attempts_counted > 0))
$$;

-- ---------------------------------------------------------------------------------------------
-- §3. r1_meet_public_person_state: the page's person-wide gate.
-- ---------------------------------------------------------------------------------------------
-- The person: every local candidate linked (provider ashby) to one of the pool's Ashby candidate
-- ids, case ignored. Answers, in the order of 0151 §3 steps 3-6:
--   1. invalid_request (+field ashby_candidate_ids | now): 1..200 UUID-shaped ids, a finite now;
--   2. dsar_hold: an erasure or a DSAR hold on any link of the person (0151 §3 step 3, verbatim);
--   3. candidate_ineligible: a decision block on any candidate of the person (step 4, verbatim);
--   4. already_booked: a live booking (either source) on any candidate of the person, or a live
--      sales_r1 round (in progress, or invited and unexpired) on any candidate that the create
--      would NOT re-link (§1). A reusable live Meet round is left to the later steps: booked under
--      its own candidate it is re-linked, booked under another one step 5 refuses it;
--   5. r1_completed: a candidate of the person that has done R1 (§2) and holds no reusable live
--      round (HR's grant-retake round is booked again, never refused here);
--   6. eligible.
-- Why refused here implies refused later, whichever candidate books (or a new import shell):
-- 2 and 3 are refused by the person check for every candidate of the person; a live booking is
-- refused by the person check step 5 under another candidate and by the precheck under its own; a
-- non-reusable live round likewise (the precheck answers already_booked when its own live round is
-- not reusable and no lapsed round exists, and an unexpired live round is never the lapsed one);
-- a done R1 is refused by the import (step 5), by the person check step 6 under another candidate,
-- and by the precheck under its own candidate unless that candidate has a reusable round. Eligible
-- here decides nothing: the later steps still run. No write, no lock; time only from p_now.
create or replace function screening_v2.r1_meet_public_person_state(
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
  v_people text[];
  v_candidates uuid[];
begin
  -- 1. Validation. Nothing is read.
  if p_ashby_candidate_ids is null
     or cardinality(p_ashby_candidate_ids) not between 1 and 200
     or exists (select 1 from unnest(p_ashby_candidate_ids) x(id) where x.id is null or x.id !~* c_uuid) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'ashby_candidate_ids');
  end if;
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;
  v_people := array(select distinct lower(x.id) from unnest(p_ashby_candidate_ids) x(id));
  v_candidates := array(select distinct l.candidate_id
                          from screening_v2.ashby_application_links l
                         where l.provider = 'ashby'
                           and lower(l.external_candidate_id) = any (v_people)
                           and l.candidate_id is not null);

  -- 2. An erasure or a DSAR hold anywhere on the person (0151 §3 step 3).
  if exists (
    select 1
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby'
       and lower(l.external_candidate_id) = any (v_people)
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

  -- 3. A decision block anywhere on the person (0151 §3 step 4).
  if exists (select 1 from screening_v2.candidates c
              where c.id = any (v_candidates) and c.decision_use_blocked_at is not null) then
    return jsonb_build_object('status', 'refused', 'code', 'candidate_ineligible');
  end if;

  -- 4. A live booking, or a live round the create would not re-link, on any candidate.
  if exists (select 1 from screening_v2.r1_meet_bookings b
              where b.candidate_id = any (v_candidates)
                and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'))
     or exists (select 1 from screening_v2.interview_rounds r
                 where r.candidate_id = any (v_candidates) and r.kind = 'sales_r1'
                   and (r.status = 'in_progress' or (r.status = 'invited' and r.expires_at > p_now))
                   and not screening_v2.r1_meet_public_round_reusable(r.id, p_now)) then
    return jsonb_build_object('status', 'refused', 'code', 'already_booked');
  end if;

  -- 5. A done R1 on a candidate with no round the create would re-link.
  if exists (
    select 1
      from unnest(v_candidates) c(id)
     where screening_v2.r1_meet_public_done_r1(c.id)
       and not exists (select 1 from screening_v2.interview_rounds r
                        where r.candidate_id = c.id and r.kind = 'sales_r1'
                          and r.status in ('invited', 'in_progress')
                          and screening_v2.r1_meet_public_round_reusable(r.id, p_now))
  ) then
    return jsonb_build_object('status', 'refused', 'code', 'r1_completed');
  end if;

  return jsonb_build_object('status', 'eligible');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §4. r1_meet_public_import_person_application: a done R1 answers r1_completed.
-- ---------------------------------------------------------------------------------------------
-- Lifted in full from 0153 (its newest declaration), byte-identical except the marked hunk 0154
-- M035-PERSON-a (the code of step 5). Signature, volatility, security and search_path unchanged.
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
    -- ▼ 0154 M035-PERSON-a a done R1 has its own code (was candidate_ineligible, as a decision block)
    return jsonb_build_object('status', 'refused', 'code', 'r1_completed');
    -- ▲ 0154 M035-PERSON-a a done R1 has its own code (was candidate_ineligible, as a decision block)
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
-- §90. Privileges and comments.
-- ---------------------------------------------------------------------------------------------
-- The gate is service-role only, as its 0151 neighbours. The two helpers are internal: no EXECUTE
-- for any API role (the definer functions that call them run as their owner). The import keeps the
-- 0151 grants, restated so the contract is local.
revoke all on function screening_v2.r1_meet_public_round_reusable(uuid, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_meet_public_done_r1(uuid)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_meet_public_person_state(text[], timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_person_state(text[], timestamptz)
  to service_role;
revoke all on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz)
  to service_role;

comment on function screening_v2.r1_meet_public_round_reusable(uuid, timestamptz) is
  '0154 (M035 person first) internal: true when the round is the live Meet round the public create '
  'would re-link (0142 step 10 reuse, as r1_meet_public_refusal reads it). Stable, security '
  'invoker, no EXECUTE for any API role.';
comment on function screening_v2.r1_meet_public_done_r1(uuid) is
  '0154 (M035 person first) internal: the one-R1 predicate of the public page''s person-wide gate '
  '(a sales_r1 round completed or holding a counted attempt). Stable, security invoker, no EXECUTE '
  'for any API role.';
comment on function screening_v2.r1_meet_public_person_state(text[], timestamptz) is
  '0154 (M035 person first): the public R1 booking page''s person-wide gate, asked before any role '
  'is offered. p_ashby_candidate_ids is the pool (1..200 UUID-shaped ids). Answers dsar_hold, '
  'candidate_ineligible, already_booked (a live booking, or a live round the create would not '
  're-link, on any candidate of the person), r1_completed (a done R1 on a candidate with no '
  're-linkable round), or eligible; or invalid_request (+field). Refused only where the later '
  'steps would refuse too. Writes, locks and stores nothing. Service-role only.';
comment on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz) is
  '0151 (M035 duplicates): r1_meet_public_import_application (0144) with the whole person. '
  'p_ashby_candidate_ids carries every Ashby record of the person (1..200 UUID-shaped ids since '
  '0153); the holds over the person (dsar_hold, candidate_ineligible) and one R1 per person '
  '(r1_completed since 0154) read every one of them. Everything else as 0144: arguments only from '
  'Ashby reads, a per-application lock, adoption of an existing link, the enabled live mapping of '
  'the job, link first then the shell. Answers {status:imported|exists, candidate_id, '
  'application_link_id} | {status:refused, code} | {status:invalid_request, field}: ids only. '
  'Service-role only.';

notify pgrst, 'reload schema';
