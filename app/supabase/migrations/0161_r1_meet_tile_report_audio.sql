-- 0161 (Meet tile health report: how the interviewer's voice arrived at the bridge page; owner
-- 2026-12-07: "Audio numbers: may I add measurements of broken or late audio to the health report?
-- yes do this").
--
-- On a real call the interviewer's voice crackled in the meeting and nothing said where: the
-- generated speech, the LiveKit link to the bridge page, Recall's capture of the page, or Meet. The
-- page now reads the WebRTC receiver statistics of her audio track every 2 s while live, and its
-- report carries an optional `audio` section: readings taken, packets received and lost, the loss
-- as a percentage times 100, jitter (latest and highest, ms), concealment (samples the browser
-- invented to cover gaps, not counting silence) for the whole call as a percentage times 100, the
-- number of concealment events, the worst 10-second window of concealment and when it began
-- (seconds since live), the average jitter buffer delay (ms), playout glitches (synthesized over
-- played duration, and their events) and main-thread long tasks (count, total ms) when the browser
-- has them. Bounded integers only. This migration stores that section next to the 0158 and 0160
-- values.
--
--   §1 screening_v2.r1_meet_tile_reports: fifteen NULLABLE audio_* columns, each bounded by a CHECK
--      (the API schema's bounds), and one table CHECK that the section is whole and consistent (all
--      null, or every always-present field set; the worst window and its time, the playout pair and
--      the long-task pair each both null or both set). Existing rows have no section (all null).
--   §2 screening_v2.record_r1_meet_tile_report_v3(p_booking_id, p_now, p_report jsonb): the write
--      the API calls from now on, with the report as ONE JSON object (the body the API parsed,
--      without the ticket). It records through 0160's record_r1_meet_tile_report_v2 (so 0158's and
--      0160's rules live in one place: last values, maxima, the first fallback, the governor section,
--      at most 40 reports per booking, false for an unknown booking) and then, when the report
--      carries `audio`, stores that section; a report without it leaves the stored section as it is.
--      Invoker rights, pinned search_path, service_role only.
--
-- Why one JSON argument and not a v3 with 48 positional ones: every section so far needed a new
-- signature (0158 had 18 arguments, 0160 33) and a new function the API had to switch to. With the
-- report as JSON, a later section is a `create or replace` of this same function (read one more
-- key), the API call does not change, and the API's strict schema stays the gate on every key and
-- bound (the table CHECKs are the second gate). A value of the wrong JSON type raises, and the API
-- answers the page 204 all the same (the report is best effort).
--
-- Rollout: this runs before the API that calls v3. 0158's record_r1_meet_tile_report and 0160's
-- record_r1_meet_tile_report_v2 are NOT changed or dropped: an API from before 0161 keeps calling
-- v2 until the new API is deployed (and a rollback of the API keeps working); its writes leave the
-- audio_* columns as they are.
--
-- Forward-only and re-runnable: `add column if not exists`, the table CHECK added only when
-- missing, `create or replace` function, re-stated grants. No existing row, function or constraint
-- changes.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. The audio section on r1_meet_tile_reports
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_meet_tile_reports
  add column if not exists audio_samples integer check (audio_samples is null or audio_samples between 0 and 100000),
  add column if not exists audio_packets_received integer check (audio_packets_received is null or audio_packets_received between 0 and 10000000),
  add column if not exists audio_packets_lost integer check (audio_packets_lost is null or audio_packets_lost between 0 and 10000000),
  add column if not exists audio_loss_x100 smallint check (audio_loss_x100 is null or audio_loss_x100 between 0 and 10000),
  add column if not exists audio_jitter_ms smallint check (audio_jitter_ms is null or audio_jitter_ms between 0 and 10000),
  add column if not exists audio_jitter_ms_max smallint check (audio_jitter_ms_max is null or audio_jitter_ms_max between 0 and 10000),
  add column if not exists audio_conceal_x100 smallint check (audio_conceal_x100 is null or audio_conceal_x100 between 0 and 10000),
  add column if not exists audio_conceal_events integer check (audio_conceal_events is null or audio_conceal_events between 0 and 1000000),
  add column if not exists audio_worst_x100 smallint check (audio_worst_x100 is null or audio_worst_x100 between 0 and 10000),
  add column if not exists audio_worst_at_live_s integer check (audio_worst_at_live_s is null or audio_worst_at_live_s between 0 and 86400),
  add column if not exists audio_jb_ms smallint check (audio_jb_ms is null or audio_jb_ms between 0 and 10000),
  add column if not exists audio_playout_synth_x100 smallint check (audio_playout_synth_x100 is null or audio_playout_synth_x100 between 0 and 10000),
  add column if not exists audio_playout_synth_events integer check (audio_playout_synth_events is null or audio_playout_synth_events between 0 and 1000000),
  add column if not exists audio_long_tasks integer check (audio_long_tasks is null or audio_long_tasks between 0 and 1000000),
  add column if not exists audio_long_task_ms integer check (audio_long_task_ms is null or audio_long_task_ms between 0 and 86400000);

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'screening_v2.r1_meet_tile_reports'::regclass
       and conname = 'chk_r1_meet_tile_reports_audio'
  ) then
    alter table screening_v2.r1_meet_tile_reports
      add constraint chk_r1_meet_tile_reports_audio check (
        (audio_samples is null and audio_packets_received is null and audio_packets_lost is null
         and audio_loss_x100 is null and audio_jitter_ms is null and audio_jitter_ms_max is null
         and audio_conceal_x100 is null and audio_conceal_events is null
         and audio_worst_x100 is null and audio_worst_at_live_s is null and audio_jb_ms is null
         and audio_playout_synth_x100 is null and audio_playout_synth_events is null
         and audio_long_tasks is null and audio_long_task_ms is null)
        or
        (audio_samples is not null and audio_packets_received is not null and audio_packets_lost is not null
         and audio_loss_x100 is not null and audio_jitter_ms is not null and audio_jitter_ms_max is not null
         and audio_conceal_x100 is not null and audio_conceal_events is not null
         and (audio_worst_x100 is null) = (audio_worst_at_live_s is null)
         and (audio_playout_synth_x100 is null) = (audio_playout_synth_events is null)
         and (audio_long_tasks is null) = (audio_long_task_ms is null))
      );
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §2. record_r1_meet_tile_report_v3
-- ---------------------------------------------------------------------------------------------
-- One report of one booking's tile, as the JSON object the API parsed (every 0158 key, and the
-- optional `governor` and `audio` objects). Answers what 0160's write answers: true when it was
-- recorded, false when the booking already holds 40 reports (or no longer exists). A report that is
-- not a JSON object, or a section that is neither an object nor absent, raises 22023; every value is
-- checked by the table's CHECKs, and a value outside them raises (the whole report is then not
-- recorded: one statement, one transaction).
create or replace function screening_v2.record_r1_meet_tile_report_v3(
  p_booking_id uuid,
  p_now timestamptz,
  p_report jsonb
)
returns boolean
language plpgsql
security invoker
set search_path = pg_catalog, screening_v2
as $$
declare
  v_gov jsonb;
  v_audio jsonb;
begin
  if p_report is null or jsonb_typeof(p_report) <> 'object' then
    raise exception 'record_r1_meet_tile_report_v3: the report is not a JSON object' using errcode = '22023';
  end if;
  v_gov := p_report -> 'governor';
  v_audio := p_report -> 'audio';
  if (v_gov is not null and jsonb_typeof(v_gov) <> 'object')
     or (v_audio is not null and jsonb_typeof(v_audio) <> 'object') then
    raise exception 'record_r1_meet_tile_report_v3: a section is not a JSON object' using errcode = '22023';
  end if;
  -- 0158's and 0160's rules, in their one place (a missing governor section is all null: kept).
  if not screening_v2.record_r1_meet_tile_report_v2(
    p_booking_id,
    p_now,
    p_report ->> 'tile',
    p_report ->> 'fallback',
    (p_report ->> 'quality')::integer,
    (p_report ->> 'frame_ms')::integer,
    (p_report ->> 'interval_ms')::integer,
    (p_report ->> 'raf_ms')::integer,
    (p_report ->> 'fx_ms')::integer,
    (p_report ->> 'orb_ms')::integer,
    p_report ->> 'levels',
    p_report ->> 'meeting_levels',
    (p_report ->> 'viewport_w')::integer,
    (p_report ->> 'viewport_h')::integer,
    (p_report ->> 'dpr_x100')::integer,
    (p_report ->> 'cores')::integer,
    p_report ->> 'stage',
    (p_report ->> 'uptime_s')::integer,
    (v_gov ->> 'drops')::integer,
    (v_gov ->> 'climbs')::integer,
    v_gov ->> 'last_drop',
    (v_gov ->> 'ceiling')::integer,
    (v_gov ->> 'first_drop_s')::integer,
    (v_gov ->> 'first_drop_live_s')::integer,
    (v_gov ->> 'l0_s')::integer,
    (v_gov ->> 'l1_s')::integer,
    (v_gov ->> 'l2_s')::integer,
    (v_gov ->> 'l3_s')::integer,
    (v_gov ->> 'l4_s')::integer,
    (v_gov ->> 'l0_ms')::integer,
    (v_gov ->> 'l1_ms')::integer,
    (v_gov ->> 'l2_ms')::integer,
    (v_gov ->> 'l3_ms')::integer
  ) then
    -- Past the cap, or an unknown booking: nothing is written, the audio section included.
    return false;
  end if;
  -- The audio section: a report with it replaces the stored one whole (the latest page load
  -- speaks; its totals are cumulative); a report without it leaves the stored one as it is.
  if v_audio is not null then
    update screening_v2.r1_meet_tile_reports r
       set audio_samples = (v_audio ->> 'samples')::integer,
           audio_packets_received = (v_audio ->> 'packets_received')::integer,
           audio_packets_lost = (v_audio ->> 'packets_lost')::integer,
           audio_loss_x100 = (v_audio ->> 'loss_x100')::integer,
           audio_jitter_ms = (v_audio ->> 'jitter_ms')::integer,
           audio_jitter_ms_max = (v_audio ->> 'jitter_ms_max')::integer,
           audio_conceal_x100 = (v_audio ->> 'conceal_x100')::integer,
           audio_conceal_events = (v_audio ->> 'conceal_events')::integer,
           audio_worst_x100 = (v_audio ->> 'worst_x100')::integer,
           audio_worst_at_live_s = (v_audio ->> 'worst_at_live_s')::integer,
           audio_jb_ms = (v_audio ->> 'jb_ms')::integer,
           audio_playout_synth_x100 = (v_audio ->> 'playout_synth_x100')::integer,
           audio_playout_synth_events = (v_audio ->> 'playout_synth_events')::integer,
           audio_long_tasks = (v_audio ->> 'long_tasks')::integer,
           audio_long_task_ms = (v_audio ->> 'long_task_ms')::integer
     where r.booking_id = p_booking_id;
  end if;
  return true;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
revoke all on function screening_v2.record_r1_meet_tile_report_v3(uuid, timestamptz, jsonb)
  from public, anon, authenticated;
grant execute on function screening_v2.record_r1_meet_tile_report_v3(uuid, timestamptz, jsonb) to service_role;

comment on column screening_v2.r1_meet_tile_reports.audio_samples is
  '0161: receiver readings of the interviewer''s audio this page load (0: live, but her audio was never read; null: no audio section yet).';
comment on column screening_v2.r1_meet_tile_reports.audio_loss_x100 is
  '0161: packets lost over packets received plus lost, percent times 100, for the page load.';
comment on column screening_v2.r1_meet_tile_reports.audio_conceal_x100 is
  '0161: samples the browser concealed (not silence) over samples received, percent times 100, for the page load.';
comment on column screening_v2.r1_meet_tile_reports.audio_worst_x100 is
  '0161: the worst 10-second window of concealment, percent times 100 (audio_worst_at_live_s: when it began, seconds since live).';
comment on column screening_v2.r1_meet_tile_reports.audio_jb_ms is
  '0161: the average jitter buffer delay of her audio, ms (null: nothing played out yet).';
comment on column screening_v2.r1_meet_tile_reports.audio_playout_synth_x100 is
  '0161: playout glitches, synthesized over played duration, percent times 100 (null: the browser does not report it).';
comment on column screening_v2.r1_meet_tile_reports.audio_long_tasks is
  '0161: main-thread tasks over 50 ms while live (audio_long_task_ms: their total; null: the browser does not report them).';
comment on function screening_v2.record_r1_meet_tile_report_v3(uuid, timestamptz, jsonb) is
  '0161: one Meet tile health report as the API''s JSON object: recorded through 0160''s v2 (last '
  'values, maxima, first fallback, governor section, at most 40 reports per booking), then the audio '
  'section (replaced when sent, kept when not).';

notify pgrst, 'reload schema';
