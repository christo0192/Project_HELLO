-- 0151 (M035, duplicates never block an R1 booking). The owner's rule (2026-12-01): "there will be
-- many candidates with duplicates that doesn't mean the r1 interview should get blocked". The public
-- booking page now finds the PERSON by the typed email and pools every Ashby record of that person
-- (lib/r1/meet/public/match-flow.ts). The database half:
--
--   §1 r1_meet_public_refusal (newest 0147, used by the 0143 precheck and create), two marked hunks:
--      M035-DUP-a a link whose own mapping was archived counts as mapped when the SAME job has a
--      live enabled mapping (0109 never re-points a link, so a job deleted and added again in
--      Mission Control would otherwise refuse every application imported before);
--      M035-DUP-b a live booking or live sales_r1 round on ANOTHER local candidate of the same Ashby
--      candidate id answers already_booked (one person, one live R1 booking).
--   §2 r1_meet_public_import_person_application: the 0144 import under a new name with the pool
--      (p_ashby_candidate_ids); holds and one R1 per person read every record of the pool.
--   §3 r1_meet_public_person_check: the book path's person-wide lookup over the pool (DSAR hold or
--      erasure, decision block, a live booking or round elsewhere, a done R1 elsewhere). It replaces
--      0144's r1_meet_public_person_r1_check on the book path; that function is kept unchanged.
--   §90 privileges (service-role only for the two RPCs; the refusal stays internal) and comments.
--
-- Forward-only and re-runnable: three `create or replace function` and grants; no table, column,
-- constraint, index or row changes. The 0144 import and person check keep working for the code
-- that runs before this release. No lock beyond the catalog's.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_meet_public_refusal: the mapping of the job, and one live booking per person.
-- ---------------------------------------------------------------------------------------------
-- Lifted in full from 0147 (its newest declaration), byte-identical except the two marked hunks
-- M035-DUP-a and M035-DUP-b. Signature, volatility, security invoker and search_path unchanged.
create or replace function screening_v2.r1_meet_public_refusal(
  p_candidate_id uuid,
  p_ashby_application_id text,
  p_now timestamptz
)
returns text
language plpgsql
stable
security invoker
set search_path = pg_catalog, screening_v2
as $$
declare
  v_candidate_id constant uuid := p_candidate_id;
  v_link_found boolean;
  v_link_candidate uuid;
  v_link_terminal text;
  v_link_mapping uuid;
  v_link_person text;
  v_round screening_v2.interview_rounds%rowtype;
  v_reusable boolean := true;
  v_lapsed_id uuid;
  v_lapsed_version integer;
  v_locale text := 'en-IN';
  v_role_count integer;
  v_template screening_v2.interview_round_consent_templates%rowtype;
  v_settings screening_v2.r1_settings%rowtype;
begin
  -- The Ashby application link, by its verbatim id, bound to THIS candidate, and its Ashby person.
  select l.candidate_id, l.terminal_state, l.job_mapping_id, l.external_candidate_id
    into v_link_candidate, v_link_terminal, v_link_mapping, v_link_person
    from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = p_ashby_application_id;
  v_link_found := found;
  if not v_link_found or v_link_candidate is distinct from p_candidate_id then
    return 'application_unknown';
  end if;
  if v_link_terminal is not null then
    return 'application_terminal';
  end if;
  -- ▼ 0151 M035-DUP-a the link's own mapping, or the live mapping of the same job
  -- A link keeps the mapping it was imported under (0109 never re-points history). When that
  -- mapping was archived and the job was mapped again, the job's ONE live enabled row counts.
  if not exists (select 1 from screening_v2.ashby_job_mappings m
                  where m.id = v_link_mapping and m.status = 'enabled' and m.archived_at is null)
     and not exists (select 1
                       from screening_v2.ashby_job_mappings lm
                       join screening_v2.ashby_job_mappings jm
                         on jm.provider = lm.provider and jm.external_job_id = lm.external_job_id
                      where lm.id = v_link_mapping
                        and jm.status = 'enabled' and jm.archived_at is null) then
    return 'mapping_unavailable';
  end if;
  -- ▲ 0151 M035-DUP-a the link's own mapping, or the live mapping of the same job
  -- copied from 0130 subject_request_hold
  if exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = p_candidate_id
       and d.request_type in ('correct', 'restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled')
  ) then
    return 'dsar_hold';
  end if;
  -- The same Ashby person held under ANOTHER local candidate (contracts 9, S04 F2): one person can
  -- have two candidate rows (two applications imported apart), and a hold on either covers the
  -- person. The 0130 lists, on every local candidate linked to this link's Ashby candidate id.
  -- Both person reads scan the links table (external_candidate_id has no index, as 0134 notes):
  -- fine at today's size; a later migration can add one on lower(external_candidate_id).
  if v_link_person is not null and exists (
    select 1
      from screening_v2.ashby_application_links l2
      join screening_v2.data_subject_requests d on d.candidate_id = l2.candidate_id
     where l2.provider = 'ashby'
       and lower(l2.external_candidate_id) = lower(v_link_person)
       and d.request_type in ('correct', 'restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled')
  ) then
    return 'dsar_hold';
  end if;
  if not exists (select 1 from screening_v2.candidates c
                  where c.id = p_candidate_id and c.decision_use_blocked_at is null) then
    return 'candidate_ineligible';
  end if;
  -- ... and the same person blocked from decisions under another local candidate.
  if v_link_person is not null and exists (
    select 1
      from screening_v2.ashby_application_links l2
      join screening_v2.candidates c on c.id = l2.candidate_id
     where l2.provider = 'ashby'
       and lower(l2.external_candidate_id) = lower(v_link_person)
       and c.decision_use_blocked_at is not null
  ) then
    return 'candidate_ineligible';
  end if;

  -- A live booking of either source.
  if exists (select 1 from screening_v2.r1_meet_bookings b
              where b.candidate_id = p_candidate_id
                and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call')) then
    return 'already_booked';
  end if;
  -- ▼ 0151 M035-DUP-b a live booking or live R1 round of the same Ashby person elsewhere
  -- One person can have several local candidate rows (one per Ashby application). A live booking
  -- or a live sales_r1 round on ANOTHER row of the same Ashby candidate id (case ignored) answers
  -- already_booked, so one person never holds two R1 bookings. A lapsed invited round is not live.
  if v_link_person is not null and exists (
    select 1
      from screening_v2.ashby_application_links l2
     where l2.provider = 'ashby'
       and lower(l2.external_candidate_id) = lower(v_link_person)
       and l2.candidate_id is not null
       and l2.candidate_id <> p_candidate_id
       and (exists (select 1 from screening_v2.r1_meet_bookings b2
                     where b2.candidate_id = l2.candidate_id
                       and b2.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'))
            or exists (select 1 from screening_v2.interview_rounds r2
                        where r2.candidate_id = l2.candidate_id and r2.kind = 'sales_r1'
                          and (r2.status = 'in_progress' or (r2.status = 'invited' and r2.expires_at > p_now))))
  ) then
    return 'already_booked';
  end if;
  -- ▲ 0151 M035-DUP-b a live booking or live R1 round of the same Ashby person elsewhere
  -- The candidate's live round: at most one (uq_interview_rounds_candidate_kind_live, 0115).
  select * into v_round
    from screening_v2.interview_rounds r
   where r.candidate_id = p_candidate_id and r.kind = 'sales_r1'
     and r.status in ('invited', 'in_progress');
  -- Expirable: the lapsed Meet round the create would expire first (0142 step 8a). Without a
  -- booking of the caller yet, no booking is left out.
  -- copied from r1_meet_create_round_from_ashby (0142) step 8a, without the event conjunct
  select r.id, r.version into v_lapsed_id, v_lapsed_version
    from screening_v2.interview_rounds r
   where r.candidate_id = v_candidate_id and r.kind = 'sales_r1' and r.channel = 'meet'
     and r.status = 'invited' and r.starts_used = 0 and r.expires_at <= p_now
     and not exists (select 1 from screening_v2.call_sessions s
                      where s.interview_round_id = r.id
                        and s.status in ('created', 'waiting', 'in_progress'))
     and not exists (select 1 from screening_v2.r1_meet_bookings o
                      where o.round_id = r.id
                        and o.status not in ('completed', 'cancelled', 'failed', 'drained'))
   limit 1;
  -- Reusable: the live round the create would re-link (0142 step 10).
  -- copied from r1_meet_create_round_from_ashby (0142) step 10 reuse
  if v_round.id is null
     or v_round.channel <> 'meet'
     or v_round.status not in ('invited', 'in_progress')
     or v_round.expires_at <= p_now
     or v_round.starts_used >= 3
     or v_round.attempts_counted >= v_round.attempts_allowed
     or exists (select 1 from screening_v2.call_sessions s
                 where s.interview_round_id = v_round.id
                   and s.status in ('created', 'waiting', 'in_progress'))
     or exists (select 1 from screening_v2.r1_meet_bookings b
                 where b.round_id = v_round.id
                   and b.status not in ('completed', 'cancelled', 'failed', 'drained')) then
    v_reusable := false;
  end if;
  if v_round.id is not null and not v_reusable and v_lapsed_id is null then
    return 'already_booked';
  end if;
  -- One R1 per candidate: nothing to re-link (an expirable round is not live), and a round that is
  -- completed or holds a counted attempt (HR's retake round once cancelled or expired keeps its
  -- count). The create re-reads exactly this predicate after r1_send_round makes a new round.
  if not v_reusable
     and exists (select 1 from screening_v2.interview_rounds r
                  where r.candidate_id = p_candidate_id and r.kind = 'sales_r1'
                    and (r.status = 'completed' or r.attempts_counted > 0)) then
    return 'r1_completed';
  end if;

  -- copied from r1_send_round (0128)
  if exists (select 1 from screening_v2.phone_engagements e where e.candidate_id=p_candidate_id and e.state in ('pending_prereqs','eligible','scheduled','dialing','in_call','reconnecting','awaiting_retry')) then
    return 'phone_engagement_active';
  end if;
  if exists (select 1 from screening_v2.call_sessions s join screening_v2.job_queue j on j.payload->>'session_id'=s.id::text where s.candidate_id=p_candidate_id and s.mode='live' and j.name='phone.assessment' and j.status in ('pending','active','delayed')) then
    return 'phone_assessment_pending';
  end if;

  select count(*) into v_role_count
    from screening_v2.roles r
   where r.interview_kind = 'sales_r1';
  if v_role_count <> 1 then
    return 'role_not_configured';
  end if;

  -- The notice: the re-linked round's audience, else the public (en-IN) one.
  if v_reusable then
    v_locale := v_round.consent_locale;
  end if;
  -- newest active notice (0142 step 7)
  select t.* into v_template
    from screening_v2.interview_round_consent_templates t
   where t.is_active
     and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                       where x.is_active)
     and t.locale = v_locale;
  if not found or jsonb_array_length(v_template.required_consents) = 0 then
    return 'consent_template_unavailable';
  end if;

  select * into v_settings from screening_v2.r1_settings where singleton;
  if not found or not v_settings.enabled then
    return 'disabled';
  end if;
  if v_settings.paused then
    return 'paused';
  end if;
  if not v_reusable then
    -- copied from r1_send_round (0128) capacity
    if coalesce((screening_v2.r1_capacity_snapshot(p_now, v_settings.admission_hold_minutes)->>'admits')::boolean, false) is not true then
      return 'capacity_exhausted';
    end if;
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §2. r1_meet_public_import_person_application: the import with the whole person.
-- ---------------------------------------------------------------------------------------------
-- r1_meet_public_import_application (0144 §7) lifted in full under a NEW name, byte-identical except
-- the marked hunks M035-DUP-c: one more argument, p_ashby_candidate_ids (every Ashby record of the
-- person, 1..10 UUID-shaped ids, invalid_request field ashby_candidate_ids), and the holds over
-- the person and the one-R1-per-person rule read EVERY record of the pool, not only the
-- application's. The 0144 function stays as it was (the code before this release calls it).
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
     or cardinality(p_ashby_candidate_ids) not between 1 and 10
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
-- §3. r1_meet_public_person_check: the book path's person-wide lookup over the pool.
-- ---------------------------------------------------------------------------------------------
-- Read-only. The public page calls it right before the 0143 precheck, with the candidate and the
-- application it is about to book and EVERY Ashby record of the person (the pool the page read by
-- the typed email). The person = the pool plus the link's own Ashby candidate id, lower-cased;
-- "the person's rows" = every Ashby link (provider ashby) whose external_candidate_id is one of
-- them (case ignored), plus the candidate itself. First answer wins:
--   1. invalid_request (+field: candidate_id, application_id, ashby_candidate_ids (1..10
--      UUID-shaped ids), now); nothing read;
--   2. application_unknown: no link with this verbatim application id bound to this candidate;
--   3. dsar_hold: a link of the person was erased (terminal_reason subject_erasure, or listed in
--      ashby_erased_application_links) or one of its candidates has the 0130 DSAR hold;
--   4. candidate_ineligible: one of the person's candidates is decision-blocked;
--   5. already_booked: ANOTHER candidate of the person has a live booking (either source) or a live
--      sales_r1 round (in progress, or invited and not yet expired);
--   6. r1_completed: ANOTHER candidate of the person has a sales_r1 round that is completed or
--      holds a counted attempt (0143 §12's predicate);
--   7. eligible.
-- The candidate's OWN rounds and bookings are the 0143 precheck's (which keeps HR's re-linked
-- retake bookable). Answers {status:'eligible'} | {status:'refused', code} |
-- {status:'invalid_request', field}: nothing about the other rows. No write, no lock; time only
-- from p_now. The person probes scan the links table (no index on external_candidate_id, as 0143
-- notes); the pool is at most ten ids.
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
     or cardinality(p_ashby_candidate_ids) not between 1 and 10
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
-- CREATE OR REPLACE keeps an existing ACL; restated so the contract is local. The refusal stays
-- internal (no EXECUTE for any API role, as 0143 and 0147 leave it); the two RPCs are service-role
-- only, as their 0144 neighbours.
revoke all on function screening_v2.r1_meet_public_refusal(uuid, text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz)
  to service_role;
revoke all on function screening_v2.r1_meet_public_person_check(uuid, text, text[], timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_person_check(uuid, text, text[], timestamptz)
  to service_role;

comment on function screening_v2.r1_meet_public_refusal(uuid, text, timestamptz) is
  'M035 internal: NULL (eligible) or the first refusal code of a public R1 booking, shared by '
  'r1_meet_public_precheck and r1_meet_create_round_from_public. Stable, security invoker, no '
  'EXECUTE for any API role. 0151: the mapping test also accepts the live enabled mapping of the '
  'link''s job (a job re-added after its old mapping was archived), and a live booking or live '
  'sales_r1 round on another local candidate of the same Ashby person answers already_booked.';
comment on function screening_v2.r1_meet_public_import_person_application(text, text, text[], text, text, text, text, text, timestamptz) is
  '0151 (M035 duplicates): r1_meet_public_import_application (0144) with the whole person. '
  'p_ashby_candidate_ids carries every Ashby record of the person (1..10 UUID-shaped ids); the '
  'holds over the person (dsar_hold, candidate_ineligible) and one R1 per person read every one '
  'of them. Everything else as 0144: arguments only from Ashby reads, a per-application lock, '
  'adoption of an existing link, the enabled live mapping of the job, link first then the shell. '
  'Answers {status:imported|exists, candidate_id, application_link_id} | {status:refused, code} | '
  '{status:invalid_request, field}: ids only. Service-role only.';
comment on function screening_v2.r1_meet_public_person_check(uuid, text, text[], timestamptz) is
  '0151 (M035 duplicates): the public R1 booking page''s book-path lookup over the whole person '
  '(the pool of Ashby records the page read by the typed email, plus the link''s own Ashby '
  'candidate id). Answers application_unknown, dsar_hold, candidate_ineligible, already_booked '
  '(a live booking or live sales_r1 round on ANOTHER candidate of the person), r1_completed (a '
  'completed or counted sales_r1 round on ANOTHER candidate), or eligible; or invalid_request '
  '(+field). The candidate''s own rounds are the 0143 precheck''s. Writes, locks and stores '
  'nothing. Service-role only.';

notify pgrst, 'reload schema';
