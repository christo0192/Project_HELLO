-- 0172 (M044 S01, R1 Meet integrity watcher, slice 1; dark): the staff-trial marker and what a
-- booking's Recall bot records.
--
-- WHY. The owner wants the stored Meet video to show only the candidate (and their screen share),
-- never Lexy's picture (2026-12-10). Recall's `gallery_view_v2` layout is built from the participants'
-- own streams, which never include the bot, so the API can ask for it when it creates the bot
-- (`R1_MEET_VIDEO_SOURCE`, lib/r1/meet/video-config.ts). Before real candidates get it, staff try it
-- on their own bookings: `R1_MEET_VIDEO_SOURCE=staff` changes only the bookings an admin marked here.
--
-- WHAT.
--   §1 r1_meet_bookings.staff_trial boolean not null default false: an admin marks a booking as a
--      staff trial on the Meet bookings page (PUT /api/interview-rounds/meet-bookings/{id}/staff-trial,
--      audited by the API with recordAudit, like 0171's marks). The API allows the change only while
--      the booking has no bot (status pending, unmatched_application, unmapped_scheduler or blocked,
--      and recall_bot_id null), in one conditional UPDATE, because the bot's create body is fixed for
--      good when Recall makes it. Nothing in the database reads it.
--   §2 r1_meet_bookings.video_source text null, 'speaker' or 'candidate'
--      (chk_r1_meet_bookings_video_source): what the bot last attached to the booking was created to
--      record. 'candidate' only when Recall accepted the candidate body; 'speaker' for today's body,
--      including after the API's `-base` fallback, and for a bot created without video. Null = not
--      said: every booking before this file, and any attach by an API older than this file (a rolling
--      deploy). The recording lane does not read it yet (a later slice does).
--   §3 r1_meet_set_bot: 0142's function VERBATIM except the two places marked `-- 0172`: a new last
--      parameter p_video_source (default null) and, in the attach update only, video_source =
--      p_video_source. Adding a parameter changes the signature, so 0142's six-argument function is
--      dropped and this one created in the same transaction; its grants and comment are restated for
--      the new signature. Every existing caller (the API's named arguments without p_video_source,
--      the SQL suites' six positional arguments) still resolves to it through the default. rotate_key,
--      replace and release never read it; a replaced booking keeps the old value until its next bot
--      is attached (readers pair it with recall_bot_id). Pinned by r1-meet-integrity-migration.test.ts.
--
-- ADDITIVE ONLY. Both columns are added with constant defaults (a catalog change, no table rewrite)
-- and no existing row is written or backfilled: every booking reads as not a staff trial, with its
-- video source not said. No trigger, index, policy or grant on the table changes (service_role
-- already has select, insert, update and delete on it, 0142 §90). Forward-only and re-runnable:
-- `add column if not exists`, `drop function if exists` then `create or replace`.
set local lock_timeout = '3s';

-- ---------------------------------------------------------------------------------------------
-- §1 and §2. The two columns.
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_meet_bookings
  add column if not exists staff_trial boolean not null default false;

alter table screening_v2.r1_meet_bookings
  add column if not exists video_source text
    constraint chk_r1_meet_bookings_video_source check (video_source in ('speaker', 'candidate'));

comment on column screening_v2.r1_meet_bookings.staff_trial is
  'M044 S01: an admin marked this booking as a staff trial (Meet bookings page, audited by the API). '
  'Changed only while the booking has no bot. R1_MEET_VIDEO_SOURCE=staff gives the candidate-only '
  'video to these bookings alone. Nothing in the database reads it.';

comment on column screening_v2.r1_meet_bookings.video_source is
  'M044 S01: what the bot last attached was created to record: speaker (today''s speaker_view video, '
  'or no video) or candidate (gallery_view_v2, the candidate only). Written by r1_meet_set_bot attach. '
  'Null = not said (before 0172, or an older API).';

-- ---------------------------------------------------------------------------------------------
-- §3. r1_meet_set_bot: 0142 verbatim, plus p_video_source (the lines marked -- 0172).
-- ---------------------------------------------------------------------------------------------
drop function if exists screening_v2.r1_meet_set_bot(uuid, text, integer, integer, uuid, timestamptz);

create or replace function screening_v2.r1_meet_set_bot(
  p_booking_id uuid,
  p_action text,
  p_expected_version integer,
  p_expected_key_attempt integer,
  p_recall_bot_id uuid default null,
  p_now timestamptz default now(),
  -- 0172: what the attached bot records (read by attach only; null = not said, as before 0172).
  p_video_source text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_booking screening_v2.r1_meet_bookings%rowtype;
  v_round screening_v2.interview_rounds%rowtype;
  v_answer text;
begin
  if p_action is null or p_action not in ('attach', 'rotate_key', 'replace', 'release') then
    return jsonb_build_object('status', 'invalid_action');
  end if;
  if p_now is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;
  if p_action = 'attach' and p_recall_bot_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'recall_bot_id');
  end if;

  select * into v_booking
    from screening_v2.r1_meet_bookings b
   where b.id = p_booking_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_booking.version is distinct from p_expected_version
     or v_booking.key_attempt is distinct from p_expected_key_attempt then
    v_answer := 'version_conflict';
  elsif p_action = 'attach' then
    if v_booking.status = 'bot_scheduled' and v_booking.recall_bot_id = p_recall_bot_id then
      v_answer := 'duplicate';
    elsif v_booking.status = 'bot_scheduled' then
      v_answer := 'bot_conflict';
    elsif v_booking.status <> 'pending' then
      v_answer := 'not_allowed';
    elsif p_now >= v_booking.end_at then
      v_answer := 'in_past';
    else
      select * into v_round
        from screening_v2.interview_rounds r
       where r.id = v_booking.round_id;
      if not found
         or v_round.channel <> 'meet'
         or v_round.status not in ('invited', 'in_progress')
         or v_round.expires_at <= p_now then
        v_answer := 'round_not_live';
      elsif exists (select 1 from screening_v2.r1_meet_bookings o
                     where o.recall_bot_id = p_recall_bot_id and o.id <> v_booking.id) then
        v_answer := 'bot_in_use';
      else
        update screening_v2.r1_meet_bookings
           set recall_bot_id = p_recall_bot_id,
               -- 0172: every attach writes it, so it always describes the bot last attached.
               video_source = p_video_source,
               status = 'bot_scheduled',
               reason = 'eligible',
               updated_at = p_now
         where id = v_booking.id
        returning * into v_booking;
        v_answer := 'ok';
      end if;
    end if;
  elsif p_action = 'rotate_key' then
    if v_booking.status <> 'pending' then
      v_answer := 'not_allowed';
    elsif v_booking.key_attempt >= 20 then
      v_answer := 'key_attempts_exhausted';
    else
      update screening_v2.r1_meet_bookings
         set key_attempt = key_attempt + 1,
             updated_at = p_now
       where id = v_booking.id
      returning * into v_booking;
      v_answer := 'ok';
    end if;
  elsif p_action = 'replace' then
    if v_booking.status <> 'bot_scheduled' then
      v_answer := 'not_allowed';
    elsif v_booking.version >= 50 then
      v_answer := 'version_exhausted';
    else
      update screening_v2.r1_meet_bookings
         set recall_bot_id = null,
             version = version + 1,
             key_attempt = 0,
             ticket_digest = null,
             ticket_not_before = null,
             ticket_expires_at = null,
             ticket_claimed_at = null,
             ticket_arms = 0,
             status = 'pending',
             reason = 'eligible',
             updated_at = p_now
       where id = v_booking.id
      returning * into v_booking;
      v_answer := 'ok';
    end if;
  else
    if v_booking.status not in ('completed', 'cancelled', 'failed', 'drained') then
      v_answer := 'not_allowed';
    elsif v_booking.recall_bot_id is null then
      v_answer := 'duplicate';
    else
      update screening_v2.r1_meet_bookings
         set recall_bot_id = null,
             updated_at = p_now
       where id = v_booking.id
      returning * into v_booking;
      v_answer := 'ok';
    end if;
  end if;

  return jsonb_build_object('status', v_answer, 'booking_id', v_booking.id,
                            'version', v_booking.version, 'key_attempt', v_booking.key_attempt,
                            'booking_status', v_booking.status);
end;
$$;

revoke all on function screening_v2.r1_meet_set_bot(uuid, text, integer, integer, uuid, timestamptz, text)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_set_bot(uuid, text, integer, integer, uuid, timestamptz, text)
  to service_role;
comment on function screening_v2.r1_meet_set_bot(uuid, text, integer, integer, uuid, timestamptz, text) is
  'M034: the Recall bot of a booking, compare-and-set on (version, key_attempt): attach | '
  'rotate_key (at most 20) | replace (a new generation, at most 50) | release (a terminal '
  'booking''s bot confirmed removed). Answers ok | duplicate | bot_conflict | bot_in_use | '
  'not_allowed | in_past | round_not_live | key_attempts_exhausted | version_exhausted | '
  'version_conflict | not_found | invalid_action | invalid_request, with the current version, '
  'key_attempt and status. 0172: attach also stores p_video_source (speaker, candidate or null). '
  'Service-role only.';
