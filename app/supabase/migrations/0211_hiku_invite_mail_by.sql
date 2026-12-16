-- =====================================================================
-- 0211: Ashby partner API, part B slice S3b: who sends the invitation mail.
--
-- WHY. Until now assessment.start was refused (`mail_unavailable`) unless
-- HIKU's own mail sender (Resend) was set up. For the home company the
-- recruiters already send the /book link with Ashby's own email template,
-- and /book finds those candidates by their address through Ashby. So the
-- HOME connection may let Ashby send the invitation and HIKU send none.
--
-- WHAT THIS FILE DOES (partner tables and functions only):
--
--   1. partner_connections.invite_mail_by ('hiku' default | 'ashby'), and a
--      check that 'ashby' is allowed only while is_home is true. A candidate
--      of another company needs the personal token link, which only HIKU's
--      own mail can carry: for them 'ashby' would send a link that cannot
--      work. Every existing connection keeps 'hiku'.
--   2. partner_assessments.invite_mail_by ('hiku' default | 'ashby'), filled
--      by the start from the connection's mode at that moment, and a check
--      that 'ashby' rows are home /book rows. Switching the connection later
--      changes nothing for an assessment already started: a 'hiku' one keeps
--      its queued mail and its "Invited" wording, an 'ashby' one never gets a
--      HIKU mail (partner_mail_resend's outbox check refuses its first row).
--   3. partner_start_r1_invitation (newest body 0166) re-declared with marked
--      hunks (`-- ▼ 0211 <tag>` ... `-- ▲ 0211 <tag>`); stripping them and
--      putting back the lines they replace gives 0166's body byte for byte
--      (ashby-partner-s3b-migration.test.ts). The mode is read from the
--      LOCKED connection row. 'ashby': no outbox row, no mail job, no
--      suppression check (that list belongs to our sender), an empty
--      p_suppression_hmacs accepted. 'hiku': exactly as before, except that
--      an empty array answers mail_unavailable and writes nothing, so a mode
--      switched between the API's read and this call can never create an
--      invitation nobody mails. The ok and replay answers carry the mode.
--      Every other guard, the caps, replay, expiry and the home adoption are
--      unchanged.
--   4. partner_assessment_view (newest body 0166): the assessment and the
--      connection objects each gain invite_mail_by (marked hunks, pinned the
--      same way). The update sender words the first status from the
--      ASSESSMENT's value.
--
-- R4: no trigger. R7: nothing outside the partner lane is created, altered
-- or replaced; no row is written here (both new columns are NOT NULL with a
-- default, so every existing row reads 'hiku').
--
-- POSTURE (0165/0166/0167/0210): SECURITY DEFINER, search_path pinned,
-- executable by service_role only, closed jsonb answers (ids, codes,
-- numbers and instants only). Forward-only and re-runnable: ADD COLUMN IF
-- NOT EXISTS, DROP CONSTRAINT IF EXISTS before ADD CONSTRAINT, CREATE OR
-- REPLACE; REVOKE and GRANT repeat without error.
-- =====================================================================

-- ═══════════════════════════════════════════════════════════════════════
-- 1. partner_connections.invite_mail_by
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.partner_connections
  add column if not exists invite_mail_by text not null default 'hiku'
    constraint chk_partner_connections_invite_mail_by check (invite_mail_by in ('hiku', 'ashby'));

alter table screening_v2.partner_connections drop constraint if exists chk_partner_connections_invite_mail_home;
alter table screening_v2.partner_connections add constraint chk_partner_connections_invite_mail_home check (
  invite_mail_by <> 'ashby' or is_home) not valid;
alter table screening_v2.partner_connections validate constraint chk_partner_connections_invite_mail_home;

comment on column screening_v2.partner_connections.invite_mail_by is
  'Who sends the HIKU invitation mail for LATER starts: hiku (our sender, the personal /book link) or '
  'ashby (the recruiter sends the plain /book link with Ashby''s own email; home connection only).';

-- ═══════════════════════════════════════════════════════════════════════
-- 2. partner_assessments.invite_mail_by (the mode at start, never changed)
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.partner_assessments
  add column if not exists invite_mail_by text not null default 'hiku'
    constraint chk_partner_assessments_invite_mail_by check (invite_mail_by in ('hiku', 'ashby'));

alter table screening_v2.partner_assessments drop constraint if exists chk_partner_assessments_invite_mail_home;
alter table screening_v2.partner_assessments add constraint chk_partner_assessments_invite_mail_home check (
  invite_mail_by <> 'ashby' or (origin = 'home_link' and channel = 'book')) not valid;
alter table screening_v2.partner_assessments validate constraint chk_partner_assessments_invite_mail_home;

comment on column screening_v2.partner_assessments.invite_mail_by is
  'Who was to send this invitation, fixed at start from the connection: hiku (an outbox row and a mail '
  'job) or ashby (no HIKU mail; Ashby shows "Waiting for the candidate to book" until something happens).';

-- ═══════════════════════════════════════════════════════════════════════
-- 3. partner_start_r1_invitation: the mode (0166 + marked hunks)
-- ═══════════════════════════════════════════════════════════════════════
-- 0166's order and answers, plus: after the connection lock, the mode; 'hiku' with no HMACs ->
-- mail_unavailable (nothing written); replay answers the stored mode; the suppression check only in
-- 'hiku'; the assessment stores the mode; the outbox row and the mail job only in 'hiku'; ok answers
-- the mode and, in 'ashby', a null outbox id.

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
   where a.connection_id = p_connection_id and a.created_at >= v_day_start;
  if v_started >= v_conn.daily_start_cap then
    return jsonb_build_object('status', 'daily_cap_reached');
  end if;
  select count(*) into v_open from screening_v2.partner_assessments a
   where a.connection_id = p_connection_id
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
  'Ashby partner API assessment.start for R1 on /book (M042 part B; 0211: who mails it): the guards '
  'under the connection row lock, the mode from that row, the home precheck or the partner guards, one '
  'R1 per person, the suppression check (hiku), then the assessment (adopted, reused or new candidate) '
  'and, in hiku mode only, the invitation outbox row and one ashby-partner-mail job. No round, no '
  'capacity hold. Ids and codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 4. partner_assessment_view: the mode of the assessment and of its connection (0166 + marked hunks)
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
    'decision_use_blocked_at', v_blocked);
end;
$$;

comment on function screening_v2.partner_assessment_view(uuid, uuid) is
  'Ashby update sender: one connection-scoped read of an assessment (with the mode it was started in) '
  'and its connection settings (with the current mode), newest mail, booking, round, shown-verdict '
  'columns and decision block. Ids, codes, numbers and instants only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 5. Function privileges: service_role only (unchanged; repeated so the file stands alone)
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_start_r1_invitation(uuid, uuid, text, text, text, text, text, text, text, text, text[], uuid, boolean, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_assessment_view(uuid, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_assessment_view(uuid, uuid)
  to service_role;
