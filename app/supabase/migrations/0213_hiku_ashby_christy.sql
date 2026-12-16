-- =====================================================================
-- 0213: Ashby partner API: Christy's phone screening as an assessment type.
--
-- WHY. Ashby can list "AI phone screening (Christy)" in a job's interview
-- plan for the HOME company. Christy already calls the candidates Ashby moves
-- into Hello Christy (and New Lead when cold calling is on); that stage move
-- stays the ONLY thing that makes her call. assessment.start here never dials,
-- imports, creates a candidate or changes an engagement, lane, switch, limit,
-- calling window or consent: it only starts reporting what the phone lane
-- does with that application back to Ashby. The one exception is
-- assessment.cancel, which stops Christy for that application (section 6).
--
-- WHAT THIS FILE DOES (partner tables and partner functions only):
--
--   1. partner_assessments: channel 'phone' (product 'phone', home origin
--      only); candidate_id may be empty for a phone row (Ashby's stage
--      automation can start it before our webhook imports the application);
--      application_link_id (a plain uuid: a foreign key would add triggers to
--      ashby_application_links, R4); phone_stop_pending and
--      phone_stop_requested_at (a stop asked for and not done yet, and when
--      it was asked); the phone cancel codes closed (cancelled_in_ashby,
--      phone_expired, phone_unscored); the phone reconcile index (open or
--      stop-pending rows only); the failed-send index now covers both channels.
--      partner_assessment_types.role_id may be empty for a phone type: the
--      agent that calls comes from the job and the stage (0208), never from
--      the type. At most ONE active phone type per connection
--      (uq_partner_assessment_types_active_phone): two phone types would share
--      one engagement, so a cancel of one would stop the other's calls.
--   2. partner_phone_facts(assessment, now): the ONE read of the phone rows
--      for an assessment. Codes, numbers, booleans, opaque ids and instants
--      only. Which cycle: the latest one if it has a result, ended as
--      "not interested", or is a re-screen that was open when the assessment
--      started; else the newest cycle with a result; else the latest.
--      decision_blocked also holds while a data-subject request holds the
--      candidate (the start's dsar_hold predicate), so a hold filed after the
--      start withholds the result.
--   3. partner_start_phone_assessment: assessment.start for phone, under the
--      connection row lock. Home connection only. With the application
--      imported, its job must be a phone-first, enabled, unarchived screening
--      job, or Christy must already have a cycle for it.
--   4. partner_stop_phone: stop Christy for one application, modelled on
--      0208 phone_route_close: waiting cycles are cancelled
--      (cancelled_in_ashby, live appointments cancelled, one ledger row); a
--      call in progress is NEVER cut (the stop stays pending and is done once
--      the cycle is waiting again; it is seen first by a read without phone
--      locks, so a stop never queues behind a live call's locks); a re-screen
--      created after the cancel is never stopped. call_sessions are never
--      touched (a created or waiting session is handled by the existing
--      recovery).
--   5. partner_cancel_phone_assessment: assessment.cancel for phone, ONE
--      transaction: settle the row cancelled_in_ashby and run the stop.
--   6. partner_reconcile_phone_assessments: every 60 s beside the /book
--      reconcile (R4, instead of triggers), over open rows and rows with a
--      pending stop only (a settled row is final): attach the application
--      link, work a pending stop, expire a row nothing happened to in 30 days
--      (phone_expired) or whose call was not scored 7 days after it ended
--      (phone_unscored), and queue ONE update job when an open row's facts
--      changed.
--   7. Re-declared with marked hunks (`-- ▼ 0213 <tag>` ... `-- ▲ 0213
--      <tag>`); stripping them and putting back the lines a replacing hunk
--      stands for gives the newest body byte for byte
--      (ashby-partner-christy-migration.test.ts):
--        partner_start_r1_invitation (0211): R1's daily and live caps count
--          R1 rows only, so phone rows never use up R1's caps;
--        partner_assessment_view (0211): adds 'phone' (the facts) for a
--          phone row;
--        partner_requeue_failed_updates (0210): both channels.
--
-- CONCURRENCY.
--   - The start locks the connection row (every start of one connection is
--     serialised: the replay/409 read and the daily cap cannot be raced).
--   - The stop takes the phone lane's own order (0130 ensure, 0208): the
--     advisory lock 'ashby_phone_engagement' on the link, the link row, then
--     the newest engagement row. The partner row is always locked BEFORE any
--     phone lock, and no phone function ever locks a partner row, so the two
--     lanes cannot wait on each other in a cycle. Before any phone lock the
--     stop reads the newest engagement without locks: a call in progress
--     answers `pending` at once (the answer the locked path would give), so a
--     stop never waits on a live call; every write is made only after the
--     locked re-check.
--   - The reconcile takes its rows FOR UPDATE SKIP LOCKED, so it never waits
--     on a partner row a cancel holds; a cancel locks exactly one partner row
--     and then the phone locks. Reconcile and cancel therefore never deadlock:
--     the only thing either can wait on while holding a partner row is a
--     phone lock, and the holder of that phone lock never waits on a partner
--     row.
--
-- R4: no trigger, and no foreign key onto a phone or Ashby table. R7: no
-- phone or Ashby table, constraint, trigger or function is created, altered
-- or replaced. The only phone rows ever written are those partner_stop_phone
-- writes (engagement, its live appointments, one ledger row).
--
-- POSTURE (0165/0166/0167/0210/0211): SECURITY DEFINER, search_path pinned,
-- executable by service_role only, closed jsonb answers (ids, codes,
-- numbers, booleans and instants only; never a number, name, email or
-- transcript). Forward-only and re-runnable: ADD COLUMN IF NOT EXISTS, DROP
-- CONSTRAINT IF EXISTS before ADD CONSTRAINT, CREATE OR REPLACE; REVOKE and
-- GRANT repeat without error. Production holds no phone partner row.
-- =====================================================================

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Tables: the phone channel
-- ═══════════════════════════════════════════════════════════════════════
-- application_link_id: the Ashby application link this assessment reports on, stored by the start
--   (or by the reconcile once the webhook imported it). A plain uuid on purpose (R4).
-- phone_stop_pending / phone_stop_requested_at: Ashby cancelled the assessment and Christy is not
--   stopped yet (a call was in progress, or the application is not imported yet). The time is the
--   cancel: a re-screen created after it is never stopped, and a stop with nothing to stop is
--   dropped 7 days after it.

alter table screening_v2.partner_assessments
  add column if not exists application_link_id uuid,
  add column if not exists phone_stop_pending boolean not null default false,
  add column if not exists phone_stop_requested_at timestamptz;

comment on column screening_v2.partner_assessments.application_link_id is
  '0213, phone rows: the Ashby application link reported on (a plain uuid on purpose: R4).';
comment on column screening_v2.partner_assessments.phone_stop_pending is
  '0213, phone rows: Ashby cancelled and Christy is not stopped yet; the phone reconcile finishes it.';
comment on column screening_v2.partner_assessments.phone_stop_requested_at is
  '0213, phone rows: when Ashby cancelled. A re-screen created after it is never stopped.';

alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_channel;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_channel check (
  channel in ('browser', 'book', 'phone')) not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_channel;

-- Only a phone row may wait for its candidate (the import can come after the start).
alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_candidate_or_phone;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_candidate_or_phone check (
  candidate_id is not null or product = 'phone') not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_candidate_or_phone;

-- PARTNER-PHONE-NULLS SANCTION (TST-15, scripts/migrate-rollback.test.mjs; 1 of 2): candidate_id stays
-- required on every row that is not a phone row, through the check added and validated just above.
alter table screening_v2.partner_assessments alter column candidate_id drop not null;

-- The phone product is the phone channel and nothing else, and only for the home company.
alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_phone_channel;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_phone_channel check (
  (product = 'phone') = (channel = 'phone') and (channel <> 'phone' or origin = 'home_link')) not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_phone_channel;

-- A pending stop is a phone row's, and always knows when it was asked for.
alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_phone_stop;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_phone_stop check (
  not phone_stop_pending or (channel = 'phone' and phone_stop_requested_at is not null)) not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_phone_stop;

-- The phone cancel codes, closed: Ashby cancelled; nothing happened in 30 days; the call ended and
-- was not scored in 7 days. (0165's check keeps the shape for every channel.)
alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_phone_cancel_code;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_phone_cancel_code check (
  channel <> 'phone' or cancel_code is null
  or cancel_code in ('cancelled_in_ashby', 'phone_expired', 'phone_unscored')) not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_phone_cancel_code;

-- The phone reconcile: open phone rows and rows with a pending stop (the reconcile's own filter, so
-- a settled row leaves the index), least recently reconciled first (round-robin, as 0166's /book
-- index).
create index if not exists idx_partner_assessments_phone_reconcile
  on screening_v2.partner_assessments (reconciled_at asc nulls first, id)
  where channel = 'phone' and (state in ('starting', 'active') or phone_stop_pending);
-- A new start clears an older pending stop of the same application.
create index if not exists idx_partner_assessments_phone_stop
  on screening_v2.partner_assessments (connection_id, external_application_id)
  where phone_stop_pending;

-- The failed-send backstop read, for both channels. A second index under its own name: 0210's
-- book-only one stays (an applied migration's index is never dropped; both are tiny).
create index if not exists idx_partner_assessments_update_failed_any
  on screening_v2.partner_assessments (ashby_failed_at, id)
  where ashby_failed_at is not null and channel in ('book', 'phone');

-- A phone type has no role: the agent comes from the job and the stage (0208).
alter table screening_v2.partner_assessment_types drop constraint if exists chk_partner_assessment_types_role;
alter table screening_v2.partner_assessment_types add constraint chk_partner_assessment_types_role check (
  role_id is not null or product = 'phone') not valid;
alter table screening_v2.partner_assessment_types validate constraint chk_partner_assessment_types_role;
-- PARTNER-PHONE-NULLS SANCTION (2 of 2): role_id stays required on every type that is not a phone type.
alter table screening_v2.partner_assessment_types alter column role_id drop not null;

-- One ACTIVE phone type per connection: every phone type reports on the same application's one
-- engagement, so a cancel of one type's assessment would stop the calls another type reports on.
-- `call_now` keys the index for the follow-up slice ("Call now (Christy)"), which needs a second
-- type: here its check allows only false, so exactly one phone type can be active. That slice
-- replaces the check, never the index. Production holds no phone type.
alter table screening_v2.partner_assessment_types
  add column if not exists call_now boolean not null default false;
comment on column screening_v2.partner_assessment_types.call_now is
  '0213: reserved for the "Call now" phone type. Always false until the slice that adds that type.';
alter table screening_v2.partner_assessment_types drop constraint if exists chk_partner_assessment_types_call_now;
alter table screening_v2.partner_assessment_types add constraint chk_partner_assessment_types_call_now check (
  not call_now) not valid;
alter table screening_v2.partner_assessment_types validate constraint chk_partner_assessment_types_call_now;
create unique index if not exists uq_partner_assessment_types_active_phone
  on screening_v2.partner_assessment_types (connection_id, call_now)
  where product = 'phone' and active;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. partner_phone_facts: the one read of the phone rows
-- ═══════════════════════════════════════════════════════════════════════
-- Null for a missing or non-phone assessment. Otherwise, closed keys only:
--   linked bool, late bool (not linked and started more than 30 minutes ago), candidate_id,
--   block (null | link_closed | stage_conflict | job_paused | no_phone | duplicate | do_not_call |
--          lane_off | lane_no_agent | lane_agent_type), engagement (null | {id, cycle, state,
--   reason}), calls_made, calls_max, call_at, result (null | {assessment_id, recommendation,
--   overall_score, thin}), decision_blocked.
-- The link is the stored one, else the exact (provider, application id) match, as 0211 reads it.
-- Which cycle: the latest if it has a result, ended cancelled / candidate_not_interested (a newer
-- "not interested" wins, as the Ashby tag does), or is a re-screen (cycle > 1) created at or before
-- the assessment and still open when the assessment started (the recruiter who starts during a
-- re-screen wants that re-screen, whatever older results exist); else the newest cycle with a
-- result (a re-screen begun after the start, or ended before it, never hides a result); else the
-- latest. A result is the newest assessment of that
-- cycle's own session (created_at, id), so an R1 session can never appear. `block` is computed only
-- while the chosen cycle is not terminal (with no cycle yet, from the link): the first that holds,
-- in the order above. Lane codes are phone_route_verdict's for the kind the state would dial.
-- decision_blocked: the candidate's decision use is blocked, or a data-subject request holds the
-- candidate (exactly the start's dsar_hold predicate: a hold filed after the start withholds).
-- Nothing here changes merely because time passes, except `late` (and a 0208 test pass expiring).

create or replace function screening_v2.partner_phone_facts(
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_link    screening_v2.ashby_application_links%rowtype;
  v_map     screening_v2.ashby_job_mappings%rowtype;
  v_latest  screening_v2.phone_engagements%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_result  jsonb;
  v_cand    uuid;
  v_block   text;
  v_verdict text;
  v_call_at timestamptz;
begin
  if p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return null;
  end if;
  select * into v_a from screening_v2.partner_assessments where id = p_assessment_id;
  if not found or v_a.product <> 'phone' then
    return null;
  end if;

  if v_a.application_link_id is not null then
    select * into v_link from screening_v2.ashby_application_links where id = v_a.application_link_id;
  end if;
  if v_link.id is null then
    select * into v_link from screening_v2.ashby_application_links l
     where l.provider = 'ashby' and l.external_application_id = v_a.external_application_id;
  end if;
  v_cand := coalesce(v_link.candidate_id, v_a.candidate_id);

  if v_link.id is not null then
    select * into v_latest from screening_v2.phone_engagements e
     where e.application_link_id = v_link.id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_latest.id is not null then
      if (v_latest.state = 'cancelled' and v_latest.state_reason = 'candidate_not_interested')
         or (v_latest.cycle_number > 1 and v_latest.created_at <= v_a.created_at
             and (v_latest.terminal_at is null or v_latest.terminal_at > v_a.created_at))
         or exists (select 1 from screening_v2.assessments s
                     where v_latest.session_id is not null and s.session_id = v_latest.session_id) then
        v_eng := v_latest;
      else
        select e.* into v_eng from screening_v2.phone_engagements e
         where e.application_link_id = v_link.id
           and e.session_id is not null
           and exists (select 1 from screening_v2.assessments s where s.session_id = e.session_id)
         order by e.cycle_number desc, e.created_at desc, e.id desc
         limit 1;
        if v_eng.id is null then
          v_eng := v_latest;
        end if;
      end if;
    end if;
  end if;

  if v_eng.session_id is not null then
    select jsonb_build_object('assessment_id', s.id, 'recommendation', s.recommendation,
                              'overall_score', s.overall_score,
                              'thin', coalesce(s.evidence_grade = 'insufficient', false))
      into v_result
      from screening_v2.assessments s
     where s.session_id = v_eng.session_id
     order by s.created_at desc, s.id desc
     limit 1;
  end if;

  if v_link.id is not null and v_eng.terminal_at is null then
    select * into v_map from screening_v2.ashby_job_mappings where id = v_link.job_mapping_id;
    v_block := case
      when v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then 'link_closed'
      when v_link.routing_block is not null or screening_v2.phone_route_stage_conflict(v_link.id) then 'stage_conflict'
      when v_map.id is null or v_map.archived_at is not null or v_map.status <> 'enabled' then 'job_paused'
      when v_eng.state = 'pending_prereqs' and v_eng.state_reason = 'phone_invalid' then 'no_phone'
      when v_eng.state = 'pending_prereqs' and v_eng.state_reason = 'duplicate_application' then 'duplicate'
      when v_cand is not null and exists (
             select 1 from screening_v2.phone_suppressions ps
              where ps.candidate_id = v_cand
                 or ps.phone_sha256 = (select screening_v2.sha256_hex(c.phone_e164)
                                         from screening_v2.candidates c
                                        where c.id = v_cand and c.phone_e164 is not null)) then 'do_not_call'
    end;
    if v_block is null and v_eng.id is not null then
      v_verdict := screening_v2.phone_route_verdict(
        v_eng.id,
        case v_eng.state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled' else 'initial' end,
        p_now);
      if v_verdict in ('lane_off', 'lane_no_agent', 'lane_agent_type') then
        v_block := v_verdict;
      end if;
    end if;
    if v_eng.id is not null then
      select ap.starts_at into v_call_at from screening_v2.phone_appointments ap
       where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')
       order by ap.starts_at, ap.id
       limit 1;
    end if;
  end if;

  return jsonb_build_object(
    'linked', v_link.id is not null,
    'late', v_link.id is null and v_a.created_at < p_now - interval '30 minutes',
    'candidate_id', v_cand,
    'block', v_block,
    'engagement', case when v_eng.id is null then null else jsonb_build_object(
      'id', v_eng.id, 'cycle', v_eng.cycle_number, 'state', v_eng.state, 'reason', v_eng.state_reason) end,
    'calls_made', case when v_eng.id is null then 0 else screening_v2.phone_engagement_reached_dials(v_eng.id) end,
    'calls_max', screening_v2.phone_max_dials_per_cycle(),
    'call_at', v_call_at,
    'result', v_result,
    'decision_blocked', coalesce((select c.decision_use_blocked_at is not null
                                    from screening_v2.candidates c where c.id = v_cand), false)
                        or (v_cand is not null and exists (
                              select 1 from screening_v2.data_subject_requests d
                               where d.candidate_id = v_cand
                                 and d.request_type in ('correct', 'restrict', 'delete')
                                 and d.request_status in ('pending', 'in_progress', 'fulfilled'))));
end;
$$;

comment on function screening_v2.partner_phone_facts(uuid, timestamptz) is
  'Ashby partner API, phone: what the phone lane is doing for one phone assessment (link, chosen '
  'cycle, block, dials, booked call, result, decision block). Read only. Ids, codes, numbers, '
  'booleans and instants only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 3. partner_start_phone_assessment: assessment.start for phone
-- ═══════════════════════════════════════════════════════════════════════
-- Under the connection row lock, in this order:
--   inputs well formed -> invalid_request; connection sandbox/active -> connection_inactive;
--   home connection, type of this connection, active, product phone, phone on the connection
--     -> else type_unavailable;
--   a live row for (connection, application, type): same request digest within 10 minutes
--     -> replay, else already_assessing;
--   the job: no link yet -> an enabled, unarchived screening phone_primary mapping for the job id;
--     a link -> its mapping is a screening mapping AND (phone_primary, enabled, unarchived, or the
--     link already has a phone cycle, whose result can still be shown); else phone_job_not_set_up;
--   a data-subject request on the link's candidate (0130's predicate) -> dsar_hold;
--   2,000 phone starts per connection per IST day (a safety cap: a start costs nothing) ->
--     daily_cap_reached.
-- Then: the row (state active, link and candidate when known, the first facts digest so the
-- reconcile queues nothing until something changes), every older pending stop of the same
-- application cleared (a new start means "report again", not "stop"), and one update job.
-- {status: ok | replay, assessment_id, attached}. Nothing in the phone lane is read for writing.

create or replace function screening_v2.partner_start_phone_assessment(
  p_connection_id            uuid,
  p_assessment_type_id       uuid,
  p_external_application_id  text,
  p_external_candidate_id    text,
  p_external_job_id          text,
  p_job_name                 text,
  p_request_digest           text,
  p_now                      timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_conn       screening_v2.partner_connections%rowtype;
  v_type       screening_v2.partner_assessment_types%rowtype;
  v_live       screening_v2.partner_assessments%rowtype;
  v_link       screening_v2.ashby_application_links%rowtype;
  v_day_start  timestamptz;
  v_started    integer;
  v_assessment uuid := gen_random_uuid();
begin
  if p_connection_id is null or p_assessment_type_id is null or p_now is null or not isfinite(p_now)
     or p_external_application_id is null or length(p_external_application_id) not between 1 and 256
     or p_external_candidate_id is null or length(p_external_candidate_id) not between 1 and 256
     or p_external_job_id is null or length(p_external_job_id) not between 1 and 256
     or (p_job_name is not null and length(p_job_name) > 200)
     or p_request_digest is null or p_request_digest !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select * into v_conn from screening_v2.partner_connections where id = p_connection_id for update;
  if not found or v_conn.status not in ('sandbox', 'active') then
    return jsonb_build_object('status', 'connection_inactive');
  end if;
  select * into v_type from screening_v2.partner_assessment_types
   where id = p_assessment_type_id and connection_id = p_connection_id;
  if not found or not v_conn.is_home or not v_type.active or v_type.product <> 'phone'
     or not ('phone' = any(v_conn.products)) then
    return jsonb_build_object('status', 'type_unavailable');
  end if;

  select * into v_link from screening_v2.ashby_application_links l
   where l.provider = 'ashby' and l.external_application_id = p_external_application_id;

  select * into v_live from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
     and a.external_application_id = p_external_application_id
     and a.assessment_type_id = p_assessment_type_id
     and a.state in ('starting', 'active');
  if found then
    if v_live.request_digest = p_request_digest and v_live.created_at > p_now - interval '10 minutes' then
      return jsonb_build_object('status', 'replay', 'assessment_id', v_live.id,
                                'attached', v_link.id is not null);
    end if;
    return jsonb_build_object('status', 'already_assessing');
  end if;

  if v_link.id is null then
    if not exists (select 1 from screening_v2.ashby_job_mappings m
                    where m.provider = 'ashby' and m.external_job_id = p_external_job_id
                      and m.mapping_kind = 'screening' and m.screening_mode = 'phone_primary'
                      and m.status = 'enabled' and m.archived_at is null) then
      return jsonb_build_object('status', 'phone_job_not_set_up');
    end if;
  elsif not exists (select 1 from screening_v2.ashby_job_mappings m
                     where m.id = v_link.job_mapping_id and m.mapping_kind = 'screening'
                       and ((m.screening_mode = 'phone_primary' and m.status = 'enabled' and m.archived_at is null)
                            or exists (select 1 from screening_v2.phone_engagements e
                                        where e.application_link_id = v_link.id))) then
    return jsonb_build_object('status', 'phone_job_not_set_up');
  end if;

  if v_link.candidate_id is not null and exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = v_link.candidate_id
       and d.request_type in ('correct', 'restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled')) then
    return jsonb_build_object('status', 'dsar_hold');
  end if;

  v_day_start := date_trunc('day', p_now at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
  select count(*) into v_started from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id and a.created_at >= v_day_start and a.product = 'phone';
  if v_started >= 2000 then
    return jsonb_build_object('status', 'daily_cap_reached');
  end if;

  begin
    insert into screening_v2.partner_assessments (
      id, connection_id, assessment_type_id, product, external_application_id, external_candidate_id,
      external_job_id, job_name, request_digest, candidate_id, application_link_id, state, channel,
      origin, created_at, updated_at)
    values (
      v_assessment, p_connection_id, p_assessment_type_id, 'phone', p_external_application_id,
      p_external_candidate_id, p_external_job_id, p_job_name, p_request_digest, v_link.candidate_id,
      v_link.id, 'active', 'phone', 'home_link', p_now, p_now);
  exception
    when unique_violation then
      -- Defensive: the connection lock and the live read above make this unreachable.
      return jsonb_build_object('status', 'already_assessing');
  end;

  update screening_v2.partner_assessments
     set reconcile_digest = encode(sha256(convert_to(
           screening_v2.partner_phone_facts(v_assessment, p_now)::text, 'UTF8')), 'hex')
   where id = v_assessment;

  update screening_v2.partner_assessments
     set phone_stop_pending = false
   where connection_id = p_connection_id
     and external_application_id = p_external_application_id
     and phone_stop_pending
     and id <> v_assessment;

  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_assessment),
          'ashby-partner:update:' || v_assessment::text, 8)
  on conflict do nothing;

  return jsonb_build_object('status', 'ok', 'assessment_id', v_assessment, 'attached', v_link.id is not null);
end;
$$;

comment on function screening_v2.partner_start_phone_assessment(uuid, uuid, text, text, text, text, text, timestamptz) is
  'Ashby partner API assessment.start for Christy''s phone screening (home connection only): the '
  'guards under the connection row lock, then the assessment row and one update job. Never dials, '
  'imports or changes a phone row. Ids and codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 4. partner_stop_phone: stop Christy for one application
-- ═══════════════════════════════════════════════════════════════════════
-- Works a phone row's pending stop (phone_stop_pending). Locks: the partner row, then the phone
-- lane's order (advisory 'ashby_phone_engagement' on the link, the link, the newest engagement).
-- Before any phone lock, one read of the newest engagement without locks: a cycle in a call
-- answers `pending` at once, the answer the locked path gives it, so a stop never waits behind a
-- live call. Every other case takes the locks and decides again on the locked rows; nothing is
-- written on the unlocked read.
-- Only the link's LATEST cycle, and only if it is cycle 1 or was created at or before the cancel
-- (a re-screen HR asked for after the cancel is theirs: the stop is dropped):
--   waiting (pending_prereqs, eligible, scheduled, awaiting_retry): its live appointments cancelled
--     (cancel_reason cancelled_in_ashby), the engagement cancelled / cancelled_in_ashby with
--     terminal_at, version + 1, one ledger row `partner_stop:<engagement>` /
--     engagement.partner_stopped; the stop cleared                            -> stopped
--   in a call (dialing, in_call, reconnecting): NEVER cut. The stop stays pending and the
--     reconcile does it once the cycle is waiting again                        -> pending
--   terminal, or a re-screen made after the cancel: the stop cleared            -> nothing_to_stop
--   no link or no engagement yet: the import may still come, the stop stays pending; dropped
--     7 days after the cancel                                                  -> pending | nothing_to_stop
-- call_sessions are never touched. {status, engagement_id?}; not_found, invalid_request.

create or replace function screening_v2.partner_stop_phone(
  p_connection_id uuid,
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_link_id uuid;
  v_link    screening_v2.ashby_application_links%rowtype;
  v_eng     screening_v2.phone_engagements%rowtype;
  v_peek    screening_v2.phone_engagements%rowtype;
begin
  if p_connection_id is null or p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id
   for update;
  if not found or v_a.product <> 'phone' then
    return jsonb_build_object('status', 'not_found');
  end if;
  if not v_a.phone_stop_pending then
    return jsonb_build_object('status', 'nothing_to_stop');
  end if;

  -- Unlocked read: the link id only; its row is locked after the advisory lock, in the lane's order.
  v_link_id := v_a.application_link_id;
  if v_link_id is null then
    select l.id into v_link_id from screening_v2.ashby_application_links l
     where l.provider = 'ashby' and l.external_application_id = v_a.external_application_id;
  end if;
  if v_link_id is not null then
    -- Unlocked read: a cycle in a call answers pending without waiting on its locks (the same
    -- answer as the locked path below; the reconcile asks again next pass).
    select e.* into v_peek from screening_v2.phone_engagements e
     where e.application_link_id = v_link_id
     order by e.cycle_number desc, e.created_at desc, e.id desc
     limit 1;
    if v_peek.id is not null and v_peek.terminal_at is null
       and not (v_peek.cycle_number > 1 and v_peek.created_at > v_a.phone_stop_requested_at)
       and v_peek.state not in ('pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry') then
      return jsonb_build_object('status', 'pending', 'engagement_id', v_peek.id);
    end if;
    -- No 'phone_admission' lock here, on purpose. It is safe only because admission locks this same
    -- link row FOR UPDATE before it admits a call, so a stop and an admission cannot interleave. If
    -- admission ever stops locking the link, this function must take the admission lock as well.
    perform pg_advisory_xact_lock(hashtext('ashby_phone_engagement'), hashtext(v_link_id::text));
    select * into v_link from screening_v2.ashby_application_links where id = v_link_id for update;
    if v_link.id is not null then
      select * into v_eng from screening_v2.phone_engagements e
       where e.application_link_id = v_link.id
       order by e.cycle_number desc, e.created_at desc, e.id desc
       limit 1
       for update;
    end if;
  end if;

  if v_eng.id is null then
    if v_a.phone_stop_requested_at <= p_now - interval '7 days' then
      update screening_v2.partner_assessments set phone_stop_pending = false where id = v_a.id;
      return jsonb_build_object('status', 'nothing_to_stop');
    end if;
    return jsonb_build_object('status', 'pending');
  end if;

  if v_eng.terminal_at is not null
     or (v_eng.cycle_number > 1 and v_eng.created_at > v_a.phone_stop_requested_at) then
    update screening_v2.partner_assessments set phone_stop_pending = false where id = v_a.id;
    return jsonb_build_object('status', 'nothing_to_stop', 'engagement_id', v_eng.id);
  end if;

  if v_eng.state not in ('pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry') then
    return jsonb_build_object('status', 'pending', 'engagement_id', v_eng.id);
  end if;

  update screening_v2.phone_appointments
     set status = 'cancelled', cancel_reason = 'cancelled_in_ashby',
         version = version + 1, updated_at = p_now
   where engagement_id = v_eng.id
     and status in ('scheduled', 'confirmed');
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'cancelled_in_ashby', terminal_at = p_now,
         version = version + 1, updated_at = p_now
   where id = v_eng.id;
  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values
    ('internal', 'partner_stop:' || v_eng.id::text, v_eng.id, null, null,
     'engagement.partner_stopped', p_now, true, null,
     jsonb_build_object('prior_state', v_eng.state, 'reason', 'cancelled_in_ashby', 'site', 'partner_stop'),
     p_now)
  on conflict (source, provider_event_id) do nothing;
  update screening_v2.partner_assessments set phone_stop_pending = false where id = v_a.id;
  return jsonb_build_object('status', 'stopped', 'engagement_id', v_eng.id);
end;
$$;

comment on function screening_v2.partner_stop_phone(uuid, uuid, timestamptz) is
  'Ashby partner API, phone: works a pending stop (Ashby cancelled). A waiting cycle is cancelled '
  '(cancelled_in_ashby, live appointments cancelled, one ledger row); a call in progress is never '
  'cut; a re-screen made after the cancel is never stopped. Phone lane lock order. Ids and codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 5. partner_cancel_phone_assessment: assessment.cancel for phone
-- ═══════════════════════════════════════════════════════════════════════
-- Connection-scoped, ONE transaction. Already cancelled -> cancelled; completed or failed ->
-- finished (the answers the R1 cancel gives). A result already in -> finished, nothing touched.
-- Otherwise the row is settled cancelled / cancelled_in_ashby with a pending stop asked for at
-- p_now, and the stop runs at once: {status: cancelled, stop: stopped | pending | nothing_to_stop}.
-- No product or connection-status check: a cancel works whenever the partner API is on.

create or replace function screening_v2.partner_cancel_phone_assessment(
  p_connection_id uuid,
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a    screening_v2.partner_assessments%rowtype;
  v_stop jsonb;
begin
  if p_connection_id is null or p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id
   for update;
  if not found or v_a.product <> 'phone' then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_a.state = 'cancelled' then
    return jsonb_build_object('status', 'cancelled');
  end if;
  if v_a.state in ('completed', 'failed')
     or jsonb_typeof(screening_v2.partner_phone_facts(v_a.id, p_now) -> 'result') = 'object' then
    return jsonb_build_object('status', 'finished');
  end if;

  update screening_v2.partner_assessments
     set state = 'cancelled', cancel_code = 'cancelled_in_ashby',
         phone_stop_pending = true, phone_stop_requested_at = p_now, updated_at = p_now
   where id = v_a.id;
  v_stop := screening_v2.partner_stop_phone(p_connection_id, v_a.id, p_now);
  return jsonb_build_object('status', 'cancelled', 'stop', v_stop ->> 'status');
end;
$$;

comment on function screening_v2.partner_cancel_phone_assessment(uuid, uuid, timestamptz) is
  'Ashby partner API assessment.cancel for phone: settles the assessment cancelled_in_ashby and '
  'stops Christy for the application (partner_stop_phone) in one transaction. Codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 6. partner_reconcile_phone_assessments: every 60 s (R4)
-- ═══════════════════════════════════════════════════════════════════════
-- Phone rows that are open or have a pending stop (a settled row is final: nothing is sent for it
-- again); least recently reconciled first (every scanned row gets reconciled_at = p_now, so a
-- bounded pass is a round-robin); rows another session holds are skipped. For each:
--   1. attach: the link by exact (provider, application id), as 0211 reads it; store its id and
--      its candidate (never overwrite a set candidate with null);
--   2. a pending stop -> partner_stop_phone;
--   3. expiry of an open row:
--      phone_expired: open more than 30 days and nothing happened (no result, no cycle that ended,
--        no call in progress, no booked call);
--      phone_unscored: the chosen cycle is `completed` with no result and its engagement ended
--        (terminal_at, read by the engagement id) more than 7 days ago. A score that lands later is
--        shown only by a new start;
--   4. an open row whose facts digest (sha256 of partner_phone_facts) changed, or that expired just
--      now: store the digest, updated_at = p_now, ONE ashby-partner-update job (dedup
--      'ashby-partner:update:<id>'). Unchanged, or settled before this pass: nothing.
-- Counts only: {status, scanned, linked, queued, stopped, expired} (expired counts both codes).

create or replace function screening_v2.partner_reconcile_phone_assessments(
  p_now   timestamptz default now(),
  p_limit integer default 200
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       record;
  v_link_id uuid;
  v_cand    uuid;
  v_facts   jsonb;
  v_eng     jsonb;
  v_digest  text;
  v_expire  boolean;
  v_code    text;
  v_ended   timestamptz;
  v_rows    integer;
  v_scanned integer := 0;
  v_linked  integer := 0;
  v_queued  integer := 0;
  v_stopped integer := 0;
  v_expired integer := 0;
begin
  if p_now is null or not isfinite(p_now) or p_limit is null or p_limit not between 1 and 1000 then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for v_a in
    select a.id, a.connection_id, a.external_application_id, a.application_link_id, a.candidate_id,
           a.state, a.created_at, a.reconcile_digest, a.phone_stop_pending
      from screening_v2.partner_assessments a
     where a.channel = 'phone'
       and (a.state in ('starting', 'active') or a.phone_stop_pending)
     order by a.reconciled_at asc nulls first, a.id
     limit p_limit
     for update skip locked
  loop
    v_scanned := v_scanned + 1;
    -- Every scanned row, before any early exit: the round-robin's clock (updated_at is untouched).
    update screening_v2.partner_assessments set reconciled_at = p_now where id = v_a.id;

    -- 1. attach
    v_link_id := null;
    v_cand := null;
    if v_a.application_link_id is null then
      select l.id, l.candidate_id into v_link_id, v_cand from screening_v2.ashby_application_links l
       where l.provider = 'ashby' and l.external_application_id = v_a.external_application_id;
      if v_link_id is not null then
        update screening_v2.partner_assessments
           set application_link_id = v_link_id, candidate_id = coalesce(v_cand, candidate_id)
         where id = v_a.id;
        v_linked := v_linked + 1;
      end if;
    else
      select l.candidate_id into v_cand from screening_v2.ashby_application_links l
       where l.id = v_a.application_link_id;
      if v_cand is not null and v_cand is distinct from v_a.candidate_id then
        update screening_v2.partner_assessments set candidate_id = v_cand where id = v_a.id;
      end if;
    end if;

    -- 2. a pending stop
    if v_a.phone_stop_pending then
      if screening_v2.partner_stop_phone(v_a.connection_id, v_a.id, p_now) ->> 'status' = 'stopped' then
        v_stopped := v_stopped + 1;
      end if;
    end if;

    v_facts := screening_v2.partner_phone_facts(v_a.id, p_now);

    -- 3. expiry of an open row: nothing happened in 30 days, or the call was not scored in 7
    v_expire := false;
    v_code := null;
    if v_a.state in ('starting', 'active') and jsonb_typeof(v_facts -> 'result') is distinct from 'object' then
      v_eng := v_facts -> 'engagement';
      if v_a.created_at <= p_now - interval '30 days'
         and jsonb_typeof(v_facts -> 'call_at') is distinct from 'string'
         and (jsonb_typeof(v_eng) is distinct from 'object'
              or v_eng ->> 'state' in ('pending_prereqs', 'eligible', 'awaiting_retry', 'scheduled')) then
        v_code := 'phone_expired';
      elsif jsonb_typeof(v_eng) = 'object' and v_eng ->> 'state' = 'completed' then
        select e.terminal_at into v_ended from screening_v2.phone_engagements e
         where e.id = (v_eng ->> 'id')::uuid and e.state = 'completed';
        if v_ended < p_now - interval '7 days' then
          v_code := 'phone_unscored';
        end if;
      end if;
      if v_code is not null then
        update screening_v2.partner_assessments
           set state = 'cancelled', cancel_code = v_code, updated_at = p_now
         where id = v_a.id;
        v_expire := true;
        v_expired := v_expired + 1;
      end if;
    end if;

    -- 4. an open row's facts changed (or it expired just now): one update job
    v_digest := encode(sha256(convert_to(v_facts::text, 'UTF8')), 'hex');
    if v_expire or (v_a.state in ('starting', 'active') and v_digest is distinct from v_a.reconcile_digest) then
      update screening_v2.partner_assessments
         set reconcile_digest = v_digest, updated_at = p_now
       where id = v_a.id;
      insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
      values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_a.id),
              'ashby-partner:update:' || v_a.id::text, 8)
      on conflict do nothing;
      get diagnostics v_rows = row_count;
      v_queued := v_queued + v_rows;
    end if;
  end loop;
  return jsonb_build_object('status', 'ok', 'scanned', v_scanned, 'linked', v_linked,
                            'queued', v_queued, 'stopped', v_stopped, 'expired', v_expired);
end;
$$;

comment on function screening_v2.partner_reconcile_phone_assessments(timestamptz, integer) is
  'Partner runtime, every 60 s (R4, instead of triggers): attaches each open phone assessment to its '
  'Ashby application, works pending stops, expires rows nothing happened to in 30 days '
  '(phone_expired) or whose call was not scored 7 days after it ended (phone_unscored) and queues '
  'one ashby-partner-update job when an open row''s phone facts changed. Counts only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 7. partner_start_r1_invitation: R1 caps count R1 rows (0211 + marked hunks)
-- ═══════════════════════════════════════════════════════════════════════
-- 0211's body, byte for byte, plus two hunks: the daily cap and the live cap count only R1 rows,
-- so phone assessments never use up R1's starts (and R1 never uses up the phone safety cap).

create or replace function screening_v2.partner_start_r1_invitation(
  p_connection_id            uuid,
  p_assessment_type_id       uuid,
  p_external_application_id  text,
  p_external_candidate_id    text,
  p_external_job_id          text,
  p_job_name                 text,
  p_request_digest           text,
  p_candidate_name           text,
  p_candidate_email          text,
  p_invite_email             text,
  p_suppression_hmacs        text[],
  p_invite_id                uuid,
  p_r1_enabled               boolean,
  p_now                      timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  c_uuid       constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_conn       screening_v2.partner_connections%rowtype;
  v_type       screening_v2.partner_assessment_types%rowtype;
  v_live       screening_v2.partner_assessments%rowtype;
  v_closed     text;
  v_check      jsonb;
  v_origin     text;
  v_day_start  timestamptz;
  v_started    integer;
  v_open       integer;
  v_candidate  uuid;
  v_assessment uuid := gen_random_uuid();
  v_outbox     uuid := gen_random_uuid();
  v_expires    timestamptz;
  -- ▼ 0211 mode declare
  v_mail_by    text;
  -- ▲ 0211 mode declare
begin
  if p_connection_id is null or p_assessment_type_id is null or p_now is null or not isfinite(p_now)
     or p_external_application_id is null or length(p_external_application_id) not between 1 and 256
     or p_external_candidate_id is null or length(p_external_candidate_id) not between 1 and 256
     or p_external_job_id is null or length(p_external_job_id) not between 1 and 256
     or (p_job_name is not null and length(p_job_name) > 200)
     or p_request_digest is null or p_request_digest !~ '^[a-f0-9]{64}$'
     or p_candidate_name is null or length(btrim(p_candidate_name)) not between 1 and 201
     or p_candidate_email is null or length(p_candidate_email) not between 3 and 254
     or position('@' in p_candidate_email) = 0
     or p_invite_email is null or length(p_invite_email) not between 3 and 254
     or position('@' in p_invite_email) <= 1 or p_invite_email <> btrim(p_invite_email)
     or p_invite_email ~ '[A-Z[:space:]]'
     -- ▼ 0211 empty hmacs
     or p_suppression_hmacs is null or cardinality(p_suppression_hmacs) not between 0 and 2
     -- ▲ 0211 empty hmacs
     or exists (select 1 from unnest(p_suppression_hmacs) x(h) where x.h is null or x.h !~ '^[a-f0-9]{64}$')
     or p_r1_enabled is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;

  select * into v_conn from screening_v2.partner_connections where id = p_connection_id for update;
  if not found or v_conn.status not in ('sandbox', 'active') then
    return jsonb_build_object('status', 'connection_inactive');
  end if;
  -- ▼ 0211 mode
  -- Who mails the invitation, read under the connection's row lock: 'ashby' only for the home
  -- connection (the 0211 check says so too). 'hiku' needs the suppression HMACs the API computes
  -- only when our mail can be sent: none given means the API read the other mode, so nothing is
  -- written and no invitation can exist that nobody mails.
  v_mail_by := case when v_conn.invite_mail_by = 'ashby' and v_conn.is_home then 'ashby' else 'hiku' end;
  if v_mail_by = 'hiku' and cardinality(p_suppression_hmacs) = 0 then
    return jsonb_build_object('status', 'mail_unavailable');
  end if;
  -- ▲ 0211 mode

  -- 1
  select * into v_type from screening_v2.partner_assessment_types
   where id = p_assessment_type_id and connection_id = p_connection_id;
  if not found or not v_type.active or v_type.product <> 'r1' or not ('r1' = any(v_conn.products)) then
    return jsonb_build_object('status', 'type_unavailable');
  end if;

  if v_conn.is_home then
    v_origin := 'home_link';
    select l.candidate_id into v_candidate
      from screening_v2.ashby_application_links l
     where l.provider = 'ashby' and l.external_application_id = p_external_application_id
       and l.candidate_id is not null and l.terminal_state is null;
    if v_candidate is null then
      return jsonb_build_object('status', 'home_not_imported');
    end if;
    v_check := screening_v2.r1_meet_public_precheck(v_candidate, p_external_application_id, p_now);
    if v_check ->> 'status' = 'invalid_request' then
      return jsonb_build_object('status', 'application_id_unbookable');
    end if;
    if v_check ->> 'status' = 'refused' and (v_check ->> 'code') is distinct from 'capacity_exhausted' then
      return jsonb_build_object('status', coalesce(v_check ->> 'code', 'candidate_ineligible'));
    end if;
  else
    v_origin := 'partner';
    -- 3
    if exists (select 1 from screening_v2.ashby_application_links l
                where l.provider = 'ashby' and l.external_application_id = p_external_application_id) then
      return jsonb_build_object('status', 'custom_integration_owns');
    end if;
    if p_invite_id is null then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    if p_external_application_id !~* c_uuid then
      return jsonb_build_object('status', 'application_id_unbookable');
    end if;
  end if;

  -- 4
  select * into v_live from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
     and a.external_application_id = p_external_application_id
     and a.assessment_type_id = p_assessment_type_id
     and a.state in ('starting', 'active');
  if found then
    v_closed := screening_v2.partner_assessment_closed_code(v_live.id, p_now);
    if v_closed in ('round_completed', 'round_expired', 'round_cancelled', 'invite_expired') then
      update screening_v2.partner_assessments
         set state = case when v_closed = 'round_completed' then 'completed' else 'cancelled' end,
             cancel_code = case when v_closed = 'round_completed' then null else v_closed end,
             updated_at = p_now
       where id = v_live.id;
    else
      if v_live.request_digest = p_request_digest and v_live.created_at > p_now - interval '10 minutes' then
        -- ▼ 0211 replay mode
        return jsonb_build_object('status', 'replay', 'assessment_id', v_live.id,
                                  'invite_mail_by', v_live.invite_mail_by);
        -- ▲ 0211 replay mode
      end if;
      return jsonb_build_object('status', 'already_assessing');
    end if;
  end if;

  -- 5
  v_day_start := date_trunc('day', p_now at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata';
  select count(*) into v_started from screening_v2.partner_assessments a
  -- ▼ 0213 r1 daily cap
  -- R1's caps count R1 rows only: a phone row (it costs nothing) never uses up an R1 start.
   where a.connection_id = p_connection_id and a.created_at >= v_day_start and a.product = 'r1';
  -- ▲ 0213 r1 daily cap
  if v_started >= v_conn.daily_start_cap then
    return jsonb_build_object('status', 'daily_cap_reached');
  end if;
  select count(*) into v_open from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
  -- ▼ 0213 r1 live cap
     and a.product = 'r1'
  -- ▲ 0213 r1 live cap
     and a.state in ('starting', 'active')
     and screening_v2.partner_assessment_closed_code(a.id, p_now) is null;
  if v_open >= v_conn.max_live_assessments then
    return jsonb_build_object('status', 'live_cap_reached');
  end if;

  -- 6
  if not p_r1_enabled then
    return jsonb_build_object('status', 'r1_unavailable');
  end if;

  -- One R1 per person inside the connection (partner origin; the home precheck covers the home person).
  if v_origin = 'partner' then
    if exists (
      select 1
        from screening_v2.partner_assessments a
       where a.connection_id = p_connection_id
         and lower(a.external_candidate_id) = lower(p_external_candidate_id)
         and (exists (select 1 from screening_v2.r1_meet_bookings b
                       where b.candidate_id = a.candidate_id
                         and b.status in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call'))
              or exists (select 1 from screening_v2.interview_rounds r
                          where r.candidate_id = a.candidate_id and r.kind = 'sales_r1'
                            and (r.status = 'in_progress' or (r.status = 'invited' and r.expires_at > p_now))))
    ) then
      return jsonb_build_object('status', 'already_scheduled');
    end if;
    if exists (
      select 1
        from screening_v2.partner_assessments a
        join screening_v2.interview_rounds r on r.candidate_id = a.candidate_id
       where a.connection_id = p_connection_id
         and lower(a.external_candidate_id) = lower(p_external_candidate_id)
         and r.kind = 'sales_r1'
         and (r.status = 'completed' or r.attempts_counted > 0)
    ) then
      return jsonb_build_object('status', 'r1_completed');
    end if;
  end if;

  -- ▼ 0211 suppression
  if v_mail_by = 'hiku' and exists (select 1 from screening_v2.partner_mail_suppressions s
  -- ▲ 0211 suppression
              where s.email_hmac = any (p_suppression_hmacs)) then
    return jsonb_build_object('status', 'email_suppressed');
  end if;

  -- 7
  v_expires := p_now + make_interval(hours => v_conn.invite_ttl_hours);
  begin
    if v_origin = 'partner' then
      v_candidate := null;
      select a.candidate_id into v_candidate
        from screening_v2.partner_assessments a
        join screening_v2.candidates c on c.id = a.candidate_id
       where a.connection_id = p_connection_id
         and a.external_application_id = p_external_application_id
         and a.origin = 'partner'
         and c.ats_source = 'ashby_partner'
         and c.email is not null
         and lower(btrim(c.email)) = lower(btrim(p_candidate_email))
       order by a.created_at desc, a.id desc
       limit 1;
      if v_candidate is null then
        insert into screening_v2.candidates (
          role_id, owner_id, resume_id, name, email, phone_raw, phone_e164, phone_valid,
          status, consent_source, consent_at, ats_source, ats_external_id, created_at, updated_at)
        values (
          v_type.role_id, null, null, btrim(p_candidate_name), btrim(p_candidate_email), null, null, false,
          'new', null, null, 'ashby_partner', p_external_candidate_id, p_now, p_now)
        returning id into v_candidate;
      end if;
    end if;

    insert into screening_v2.partner_assessments (
      id, connection_id, assessment_type_id, product, external_application_id, external_candidate_id,
      external_job_id, job_name, request_digest, candidate_id, state, channel, origin,
      -- ▼ 0211 store mode
      invite_id, invite_generation, invite_expires_at, invite_email, invite_mail_by, created_at, updated_at)
      -- ▲ 0211 store mode
    values (
      v_assessment, p_connection_id, p_assessment_type_id, 'r1', p_external_application_id,
      p_external_candidate_id, p_external_job_id, p_job_name, p_request_digest, v_candidate, 'active', 'book',
      v_origin, case when v_origin = 'partner' then p_invite_id end, 1, v_expires, p_invite_email,
      -- ▼ 0211 store mode value
      v_mail_by, p_now, p_now);
      -- ▲ 0211 store mode value

    -- ▼ 0211 hiku mail only
    -- 'ashby': the recruiter sends the /book link with Ashby's own email; no outbox row, no mail job.
    if v_mail_by = 'hiku' then
    -- ▲ 0211 hiku mail only
    insert into screening_v2.partner_mail_outbox (id, connection_id, assessment_id, purpose, seq, created_at, updated_at)
    values (v_outbox, p_connection_id, v_assessment, 'invite', 1, p_now, p_now);

    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-mail', jsonb_build_object('kind', 'mail', 'outbox_id', v_outbox),
            'ashby-partner:mail:' || v_outbox::text, 6)
    on conflict do nothing;
    -- ▼ 0211 hiku mail only end
    end if;
    -- ▲ 0211 hiku mail only end
  exception
    when unique_violation then
      -- Defensive: the connection lock and check 4 make this unreachable (or a reused invite id).
      return jsonb_build_object('status', 'already_assessing');
  end;

  return jsonb_build_object(
    'status', 'ok',
    'assessment_id', v_assessment,
    'candidate_id', v_candidate,
    'origin', v_origin,
    -- ▼ 0211 answer mode
    'outbox_id', case when v_mail_by = 'hiku' then v_outbox end,
    'invite_mail_by', v_mail_by,
    -- ▲ 0211 answer mode
    'invite_expires_at', v_expires);
end;
$$;

comment on function screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz) is
  'Ashby partner API assessment.start for R1 on /book (M042 part B; 0211: who mails it; 0213: the caps '
  'count R1 rows only): the guards under the connection row lock, the mode from that row, the home '
  'precheck or the partner guards, one R1 per person, the suppression check (hiku), then the '
  'assessment (adopted, reused or new candidate) and, in hiku mode only, the invitation outbox row and '
  'one ashby-partner-mail job. No round, no capacity hold. Ids and codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 8. partner_assessment_view: the phone facts (0211 + one marked hunk)
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.partner_assessment_view(
  p_connection_id uuid,
  p_assessment_id uuid
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a       screening_v2.partner_assessments%rowtype;
  v_conn    screening_v2.partner_connections%rowtype;
  v_booking screening_v2.r1_meet_bookings%rowtype;
  v_round   screening_v2.interview_rounds%rowtype;
  v_round_id uuid;
  v_mail    jsonb;
  v_verdict jsonb;
  v_blocked timestamptz;
begin
  if p_connection_id is null or p_assessment_id is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into v_conn from screening_v2.partner_connections where id = v_a.connection_id;

  select jsonb_build_object('seq', o.seq, 'purpose', o.purpose, 'status', o.status,
                            'failure_code', o.failure_code, 'delivery_event', o.delivery_event,
                            'sent_at', o.sent_at)
    into v_mail
    from screening_v2.partner_mail_outbox o
   where o.assessment_id = v_a.id
   order by o.seq desc limit 1;

  if v_a.channel = 'book' then
    select b.* into v_booking
      from screening_v2.r1_meet_bookings b
     where b.candidate_id = v_a.candidate_id
       and lower(b.ashby_application_id) = lower(v_a.external_application_id)
       and b.created_at >= v_a.created_at
     order by b.created_at desc, b.id desc
     limit 1;
  end if;
  v_round_id := coalesce(v_booking.round_id, v_a.interview_round_id);
  if v_round_id is not null then
    select r.* into v_round from screening_v2.interview_rounds r where r.id = v_round_id;
  end if;
  if v_round.assessment_id is not null then
    select jsonb_build_object(
             'id', s.id, 'recommendation', s.recommendation, 'overall_score', s.overall_score,
             'r1_outcome', s.raw -> 'r1' ->> 'outcome',
             'r1_scored_recommendation', s.raw -> 'r1' ->> 'scored_recommendation',
             'r1_valid', s.raw -> 'r1' -> 'valid',
             'r1_gate_failures', s.raw -> 'r1' -> 'gate' -> 'failures',
             'r1_runs_agree', s.raw -> 'r1' -> 'agreement' -> 'runs_agree',
             'r1_qualifying_turns', s.raw -> 'r1' -> 'administration_quality' -> 'counts' -> 'qualifyingTurns')
      into v_verdict
      from screening_v2.assessments s where s.id = v_round.assessment_id;
  end if;
  select c.decision_use_blocked_at into v_blocked from screening_v2.candidates c where c.id = v_a.candidate_id;

  return jsonb_build_object(
    'status', 'ok',
    'assessment', jsonb_build_object(
      'id', v_a.id, 'state', v_a.state, 'cancel_code', v_a.cancel_code, 'product', v_a.product,
      'channel', v_a.channel, 'origin', v_a.origin, 'candidate_id', v_a.candidate_id,
      'invite_generation', v_a.invite_generation, 'invite_expires_at', v_a.invite_expires_at,
      'interview_round_id', v_round_id, 'booking_id', v_booking.id,
      'ashby_view_code', v_a.ashby_view_code, 'ashby_view_digest', v_a.ashby_view_digest,
      'ashby_sent_at', v_a.ashby_sent_at, 'ashby_failed_at', v_a.ashby_failed_at,
      -- ▼ 0211 view assessment mode
      'created_at', v_a.created_at, 'updated_at', v_a.updated_at, 'invite_mail_by', v_a.invite_mail_by),
      -- ▲ 0211 view assessment mode
    'connection', jsonb_build_object(
      'id', v_conn.id, 'status', v_conn.status, 'is_home', v_conn.is_home,
      'ashby_key_source', v_conn.ashby_key_source, 'ashby_key_status', v_conn.ashby_key_status,
      -- ▼ 0211 view connection mode
      'updates_paused', v_conn.updates_paused, 'invite_mail_by', v_conn.invite_mail_by),
      -- ▲ 0211 view connection mode
    'mail', v_mail,
    'booking', case when v_booking.id is null then null else jsonb_build_object(
      'id', v_booking.id, 'status', v_booking.status, 'reason', v_booking.reason,
      'start_at', v_booking.start_at, 'end_at', v_booking.end_at) end,
    'round', case when v_round.id is null then null else jsonb_build_object(
      'id', v_round.id, 'status', v_round.status, 'attempts_counted', v_round.attempts_counted,
      'attempts_allowed', v_round.attempts_allowed, 'assessment_id', v_round.assessment_id,
      'expires_at', v_round.expires_at) end,
    'verdict', v_verdict,
    -- ▼ 0213 phone facts
    -- A phone row: what the phone lane is doing for it (partner_phone_facts); else null.
    'decision_use_blocked_at', v_blocked,
    'phone', case when v_a.product = 'phone' then screening_v2.partner_phone_facts(v_a.id, now()) end);
    -- ▲ 0213 phone facts
end;
$$;

comment on function screening_v2.partner_assessment_view(uuid, uuid) is
  'Ashby update sender: one connection-scoped read of an assessment (with the mode it was started in) '
  'and its connection settings (with the current mode), newest mail, booking, round, shown-verdict '
  'columns, decision block and, for a phone assessment, its phone facts (0213). Ids, codes, numbers, '
  'booleans and instants only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 9. partner_requeue_failed_updates: both channels (0210 + one marked hunk)
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.partner_requeue_failed_updates(
  p_now   timestamptz default now(),
  p_limit integer default 100
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_id      uuid;
  v_rows    integer;
  v_scanned integer := 0;
  v_queued  integer := 0;
begin
  if p_now is null or not isfinite(p_now) or p_limit is null or p_limit not between 1 and 1000 then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for v_id in
    select a.id from screening_v2.partner_assessments a
    -- ▼ 0213 both channels
     where a.channel in ('book', 'phone')
    -- ▲ 0213 both channels
       and a.ashby_failed_at is not null
       and a.ashby_failed_at <= p_now - interval '1 hour'
       and (a.state in ('starting', 'active') or a.updated_at >= p_now - interval '48 hours')
     order by a.ashby_failed_at, a.id
     limit p_limit
  loop
    v_scanned := v_scanned + 1;
    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_id),
            'ashby-partner:update:' || v_id::text, 8)
    on conflict do nothing;
    get diagnostics v_rows = row_count;
    v_queued := v_queued + v_rows;
  end loop;
  return jsonb_build_object('status', 'ok', 'scanned', v_scanned, 'queued', v_queued);
end;
$$;

comment on function screening_v2.partner_requeue_failed_updates(timestamptz, integer) is
  'Partner runtime backstop: queues one ashby-partner-update job for each /book or phone assessment '
  'whose last Ashby send failed at least an hour ago (open or changed in 48 h). Counts only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 10. Function privileges: service_role only
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.partner_phone_facts(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_phone_facts(uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_start_phone_assessment(uuid, uuid, text, text, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_start_phone_assessment(uuid, uuid, text, text, text, text, text, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_stop_phone(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_stop_phone(uuid, uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_cancel_phone_assessment(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_cancel_phone_assessment(uuid, uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_reconcile_phone_assessments(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_reconcile_phone_assessments(timestamptz, integer)
  to service_role;
revoke all on function screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_assessment_view(uuid, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_assessment_view(uuid, uuid)
  to service_role;
revoke all on function screening_v2.partner_requeue_failed_updates(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_requeue_failed_updates(timestamptz, integer)
  to service_role;
