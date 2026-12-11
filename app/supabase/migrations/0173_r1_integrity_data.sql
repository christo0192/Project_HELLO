-- 0173 (M044 S02, R1 Meet integrity watcher, slice 2; dark): the integrity data model.
--
-- WHY. The integrity watcher (a separate Fly app) watches the candidate's own Meet streams and
-- reports observations ("flags") to the API; the voice worker reports what Lexy did about them
-- ("interventions"); staff later record a decision per flag ("reviews"). Only the API writes these
-- rows (design section 7, contracts version 1.1). Nothing here, and nothing the API does with it,
-- may change a status, a score or a verdict: no function of the scoring or status lanes reads these
-- tables (one pure helper of the assessment reads the intervention turn indexes to LEAVE those turns
-- out of the scorer input, design 6.3).
--
-- WHAT.
--   §1 r1_integrity_bindings: one row per Meet booking, the watcher's socket epoch (the lease). The
--      epoch rises by one on every bind of a new socket (r1_integrity_bind, §8); every write of a
--      live socket names its epoch and an old epoch is refused (`r1_integrity_stale_epoch`). It lives
--      in its own table, not on r1_meet_bookings, so a dark feature never writes, locks or widens the
--      booking row the call's own state machine compares and sets (and so the booking's audit,
--      triggers and CAS stay exactly as they are). Cascades with the booking.
--   §2 r1_integrity_flags: one observation (an episode) of one attempt, keyed by the watcher's
--      `detection_id` (unique: the idempotency key). Append-only with a NARROW update rule (§7): only
--      the end (ended_at and the final measured, once), the evidence stills (bits only gained), the
--      post-call link (once) and status (forward), Lexy's decision (once), her clear (once), and the
--      booking link going to null (the booking's own retention) may change.
--   §3 r1_integrity_interventions: what the voice worker did about one asked flag, unique on
--      (session, flag8). The worker's fields are set once; the watcher's after-check and liveness
--      response are set once; either side may arrive first.
--   §4 r1_integrity_reviews: staff decisions per flag, append-only (no update; DELETE revoked, only
--      the cascades and the erase remove rows); the latest row wins.
--   §5 r1_integrity_health: the watcher's counters, one row per (booking, epoch) (ruling R3).
--   §6 r1_integrity_candidate_map: who the candidate is, append-only; the latest row per participant
--      of the booking's current bot wins.
--   §7 the guards: one BEFORE INSERT trigger on every session-scoped table that (a) refuses a write
--      for an attempt whose recording is erased or asked to be (`r1_integrity_erased`) under a FOR
--      SHARE lock on the recording row, so an erase and a write are serialised (whichever commits
--      first, the erase always wins: see §9), and (b) fences live writes on the epoch under a FOR SHARE
--      lock on the binding; the narrow update rules; the append-only rules.
--   §8 functions: r1_integrity_bind (the epoch), r1_integrity_claim_ask (one ask per rule cap and
--      cooldown, serialised per attempt), r1_integrity_set_rules (the admin's partial rule update,
--      merged atomically).
--   §9 erase_r1_integrity_rows: when the attempt's recording becomes the `deleted` tombstone, every
--      integrity row of that session is deleted. It copies 0155's erase_r1_meet_video_row and is
--      deliberately NOT wrapped: a failure fails the tombstone write, so the erase is retried. Stills
--      live under the attempt's recording prefix (`r1/<round>/<session>/integrity/`), which the
--      prefix purge already removes.
--   §10 r1_settings.integrity_rules jsonb (null = the code defaults; the API validates every rule
--      and falls back per rule, design 6.1).
--   §90 RLS on with no policy; anon, authenticated and PUBLIC closed; service_role gets exactly what
--      the API needs (0001 grants ALL on new tables to service_role by default, so everything is
--      revoked first): SELECT everywhere, INSERT where the API inserts, UPDATE only where a narrow
--      rule allows it, never DELETE, never TRUNCATE.
--
-- ADDITIVE ONLY. New tables, functions and triggers, one nullable column on r1_settings (a catalog
-- change, no rewrite) and one AFTER UPDATE trigger on interview_round_recordings that only acts on
-- the move to `deleted`. No existing row, function or constraint changes. Forward-only and
-- re-runnable: `if not exists`, `create or replace`, drop-if-exists then create for triggers.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_integrity_bindings
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_bindings (
  booking_id uuid primary key references screening_v2.r1_meet_bookings (id) on delete cascade,
  -- The Recall bot the epoch was issued for: a replaced bot starts a new lease.
  recall_bot_id uuid not null,
  epoch integer not null check (epoch between 1 and 1000000),
  bound_at timestamptz not null,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------
-- §2. r1_integrity_flags
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_flags (
  id uuid primary key default gen_random_uuid(),
  -- The first 8 hex of the id: the short reference Lexy's ask carries (contracts 5).
  flag8 text generated always as (substr(id::text, 1, 8)) stored,
  session_id uuid not null,
  round_id uuid not null,
  -- The booking it was observed in; null once the booking itself is removed (its own retention).
  booking_id uuid references screening_v2.r1_meet_bookings (id) on delete set null,
  origin text not null check (origin in ('live', 'post_call')),
  -- Made by the watcher (or by the API for participant_joined): the idempotency key.
  detection_id uuid not null,
  -- The live socket's epoch that wrote it; null for API-made and post-call flags.
  epoch integer check (epoch is null or epoch between 1 and 1000000),
  rule_id text not null check (rule_id in (
    'face_absent', 'faces_multiple', 'still_face_in_view', 'head_turned_while_speaking',
    'eyes_away_while_speaking', 'speech_without_lip_movement', 'voice_mismatch', 'face_mismatch',
    'identity_after_rejoin', 'candidate_unclear', 'participant_joined', 'other_participant_speech')),
  rule_version text not null check (rule_version ~ '^[a-z0-9][a-z0-9.-]{0,31}$'),
  engine text not null check (engine in ('pb', 'vlm', 'pb_vlm_confirm', 'events')),
  participant_role text not null check (participant_role in ('candidate', 'other', 'host', 'provisional')),
  participant_id integer check (participant_id is null or participant_id between 0 and 2147483647),
  -- The booking's effective mode when it was stored (never off: an off booking stores nothing).
  mode text not null check (mode in ('observe', 'on')),
  started_at timestamptz not null,
  ended_at timestamptz,
  measured jsonb not null default '{}'::jsonb,
  thresholds jsonb not null default '{}'::jsonb,
  vlm_verdict jsonb,
  post_call_detection_id uuid,
  post_call_status text not null default 'none'
    check (post_call_status in ('none', 'pending', 'confirmed', 'not_confirmed', 'not_covered')),
  -- Evidence stills 1..3 done, one bit each (bit 0 = still 1); evidence_frames is their count.
  evidence_mask smallint not null default 0 check (evidence_mask between 0 and 7),
  evidence_frames smallint generated always as
    (((evidence_mask & 1) + ((evidence_mask >> 1) & 1) + ((evidence_mask >> 2) & 1))::smallint) stored,
  -- Lexy: the cap claim (r1_integrity_claim_ask), the decision word and the clear, each set once.
  ask_claimed_at timestamptz,
  lexy text check (lexy is null or lexy in ('none', 'asked', 'log_only', 'push_failed', 'stale', 'capped', 'phase_blocked')),
  lexy_at timestamptz,
  lexy_cleared_at timestamptz,
  created_at timestamptz not null default now(),
  constraint fk_r1_integrity_flags_attempt foreign key (session_id, round_id)
    references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade,
  constraint uq_r1_integrity_flags_detection unique (detection_id),
  constraint uq_r1_integrity_flags_post_call_detection unique (post_call_detection_id),
  constraint uq_r1_integrity_flags_flag8 unique (session_id, flag8),
  constraint chk_r1_integrity_flags_order check (ended_at is null or ended_at >= started_at),
  -- Ruling R2: only candidate_unclear has no participant, and it is always provisional.
  constraint chk_r1_integrity_flags_participant check (
    (rule_id = 'candidate_unclear' and participant_id is null and participant_role = 'provisional')
    or (rule_id <> 'candidate_unclear' and participant_id is not null)),
  constraint chk_r1_integrity_flags_origin_epoch check (origin = 'live' or epoch is null),
  constraint chk_r1_integrity_flags_measured check (
    jsonb_typeof(measured) = 'object' and octet_length(measured::text) < 4096),
  constraint chk_r1_integrity_flags_thresholds check (
    jsonb_typeof(thresholds) = 'object' and octet_length(thresholds::text) < 4096),
  constraint chk_r1_integrity_flags_vlm check (
    vlm_verdict is null or (jsonb_typeof(vlm_verdict) = 'object' and octet_length(vlm_verdict::text) < 4096)),
  constraint chk_r1_integrity_flags_lexy_pair check ((lexy is null) = (lexy_at is null))
);

create index if not exists idx_r1_integrity_flags_round on screening_v2.r1_integrity_flags (round_id, started_at);
create index if not exists idx_r1_integrity_flags_session_rule on screening_v2.r1_integrity_flags (session_id, rule_id);
create index if not exists idx_r1_integrity_flags_booking on screening_v2.r1_integrity_flags (booking_id)
  where booking_id is not null;

-- ---------------------------------------------------------------------------------------------
-- §3. r1_integrity_interventions
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_interventions (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null,
  round_id uuid not null,
  flag_id uuid not null references screening_v2.r1_integrity_flags (id) on delete cascade,
  flag8 text not null check (flag8 ~ '^[0-9a-f]{8}$'),
  rule_id text not null check (rule_id ~ '^[a-z][a-z_]{2,39}$'),
  -- The voice worker's report (contracts 6), set once.
  outcome text check (outcome is null or outcome in (
    'spoken', 'cleared_first', 'no_clean_point', 'cap', 'phase_blocked', 'paused', 'observe_only')),
  line_turn_index integer check (line_turn_index is null or line_turn_index between 0 and 100000),
  reply_turn_indexes integer[] check (
    reply_turn_indexes is null
    or (cardinality(reply_turn_indexes) <= 3 and array_position(reply_turn_indexes, null) is null
        and 0 <= all (reply_turn_indexes) and 100000 >= all (reply_turn_indexes))),
  asked_at timestamptz,
  spoken_at timestamptz,
  neutral_answer_used boolean,
  reported_at timestamptz,
  -- The watcher's after-check (contracts 3.5), set once.
  after_check text check (after_check is null or after_check in ('resolved', 'persisted', 'unknown')),
  liveness_response text check (liveness_response is null or liveness_response in ('done', 'not_done', 'unknown')),
  after_check_at timestamptz,
  created_at timestamptz not null default now(),
  constraint fk_r1_integrity_interventions_attempt foreign key (session_id, round_id)
    references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade,
  constraint uq_r1_integrity_interventions_flag unique (session_id, flag8),
  -- The worker's fields arrive together: all or none.
  constraint chk_r1_integrity_interventions_report check (
    (outcome is null and line_turn_index is null and reply_turn_indexes is null and asked_at is null
       and spoken_at is null and neutral_answer_used is null and reported_at is null)
    or (outcome is not null and reply_turn_indexes is not null and asked_at is not null
       and neutral_answer_used is not null and reported_at is not null)),
  -- Ruling R4: a line index only with `spoken` (it may still be null then).
  constraint chk_r1_integrity_interventions_line check (outcome = 'spoken' or line_turn_index is null),
  constraint chk_r1_integrity_interventions_after check ((after_check is null) = (after_check_at is null)),
  constraint chk_r1_integrity_interventions_liveness check (liveness_response is null or after_check is not null)
);

create index if not exists idx_r1_integrity_interventions_flag on screening_v2.r1_integrity_interventions (flag_id);

-- ---------------------------------------------------------------------------------------------
-- §4. r1_integrity_reviews
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_reviews (
  id uuid primary key default gen_random_uuid(),
  flag_id uuid not null references screening_v2.r1_integrity_flags (id) on delete cascade,
  session_id uuid not null,
  round_id uuid not null,
  decision text not null check (decision in ('no_concern', 'concern', 'unclear')),
  note text not null default '' check (char_length(note) <= 1000),
  reviewed_by uuid not null,
  created_at timestamptz not null default now(),
  constraint fk_r1_integrity_reviews_attempt foreign key (session_id, round_id)
    references screening_v2.interview_round_attempts (session_id, round_id) on delete cascade
);

create index if not exists idx_r1_integrity_reviews_flag on screening_v2.r1_integrity_reviews (flag_id, created_at desc);
create index if not exists idx_r1_integrity_reviews_attempt on screening_v2.r1_integrity_reviews (session_id, round_id);

-- ---------------------------------------------------------------------------------------------
-- §5. r1_integrity_health
-- ---------------------------------------------------------------------------------------------
-- Counters only: closed words and bounded non-negative integers, no free text, no ids from the
-- watcher beyond the booking and session it was bound to.
create table if not exists screening_v2.r1_integrity_health (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid references screening_v2.r1_meet_bookings (id) on delete set null,
  epoch integer not null check (epoch between 1 and 1000000),
  session_id uuid,
  status text not null check (status in ('bound', 'lost', 'ended')),
  reports integer not null default 1 check (reports between 1 and 100000),
  connects integer check (connects between 0 and 2000000000),
  frames_decoded integer check (frames_decoded between 0 and 2000000000),
  frames_analysed integer check (frames_analysed between 0 and 2000000000),
  frames_skipped integer check (frames_skipped between 0 and 2000000000),
  decode_errors integer check (decode_errors between 0 and 2000000000),
  max_gap_s integer check (max_gap_s between 0 and 2000000000),
  lag_p95_ms integer check (lag_p95_ms between 0 and 2000000000),
  speech_s integer check (speech_s between 0 and 2000000000),
  candidate_ambiguous_s integer check (candidate_ambiguous_s between 0 and 2000000000),
  face_enrol text check (face_enrol in ('done', 'insufficient', 'restarted', 'off')),
  voice_enrol text check (voice_enrol in ('done', 'insufficient', 'restarted', 'off')),
  cam_src_height_p10 integer check (cam_src_height_p10 between 0 and 2000000000),
  cam_src_height_p50 integer check (cam_src_height_p50 between 0 and 2000000000),
  cam_src_height_max integer check (cam_src_height_max between 0 and 2000000000),
  share_src_height_p50 integer check (share_src_height_p50 between 0 and 2000000000),
  share_src_height_max integer check (share_src_height_max between 0 and 2000000000),
  cam_share_ge_720_pct integer check (cam_share_ge_720_pct between 0 and 100),
  pool_busy_pct_max integer check (pool_busy_pct_max between 0 and 100),
  prewake text check (prewake in ('ok', 'failed', 'none')),
  first_live_frame_abs_ms bigint check (first_live_frame_abs_ms between 0 and 4102444800000),
  busy_ms bigint check (busy_ms between 0 and 4102444800000),
  first_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_r1_integrity_health_booking_epoch unique (booking_id, epoch)
);

create index if not exists idx_r1_integrity_health_session on screening_v2.r1_integrity_health (session_id)
  where session_id is not null;

-- ---------------------------------------------------------------------------------------------
-- §6. r1_integrity_candidate_map
-- ---------------------------------------------------------------------------------------------
create table if not exists screening_v2.r1_integrity_candidate_map (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references screening_v2.r1_meet_bookings (id) on delete cascade,
  -- The bot whose call the participant ids belong to (a replaced bot is a new call).
  recall_bot_id uuid not null,
  -- The attempt bound to the booking when the row was written; null before the session binds.
  session_id uuid,
  epoch integer check (epoch is null or epoch between 1 and 1000000),
  participant_id integer not null check (participant_id between 0 and 2147483647),
  role text not null check (role in ('candidate', 'other', 'host', 'provisional')),
  decided_by text not null check (decided_by in ('rule', 'face', 'voice', 'post_call')),
  at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_r1_integrity_candidate_map_booking
  on screening_v2.r1_integrity_candidate_map (booking_id, recall_bot_id, participant_id, at desc);
create index if not exists idx_r1_integrity_candidate_map_session
  on screening_v2.r1_integrity_candidate_map (session_id) where session_id is not null;

-- ---------------------------------------------------------------------------------------------
-- §7. Guards
-- ---------------------------------------------------------------------------------------------
-- BEFORE INSERT on every integrity table that carries a session or an epoch. TG_ARGV[0] says how
-- the epoch is fenced: 'exact' (a live flag, a candidate-map row: the epoch must be the current
-- one), 'upto' (health: an older socket's final counters are kept, a future epoch is refused) or
-- 'none'. Errors are closed words (SQLSTATE P0001, message `r1_integrity_erased` or
-- `r1_integrity_stale_epoch`); the API maps them to 409.
create or replace function screening_v2.r1_integrity_guard_insert()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_session uuid;
  v_booking uuid;
  v_epoch integer;
  v_current integer;
  v_status text;
  v_requested timestamptz;
begin
  v_session := case when TG_TABLE_NAME in ('r1_integrity_flags', 'r1_integrity_interventions',
                                            'r1_integrity_reviews', 'r1_integrity_health',
                                            'r1_integrity_candidate_map')
                    then (to_jsonb(new) ->> 'session_id')::uuid end;
  if v_session is not null then
    -- FOR SHARE: an erase (the tombstone UPDATE) waits for this write, or this write waits for the
    -- erase and then sees the tombstone. Either way no row of an erased attempt survives.
    select r.status, r.delete_requested_at into v_status, v_requested
      from screening_v2.interview_round_recordings r
     where r.session_id = v_session
       for share;
    if found and (v_status = 'deleted' or v_requested is not null) then
      raise exception 'r1_integrity_erased' using errcode = 'P0001';
    end if;
  end if;

  if TG_ARGV[0] in ('exact', 'upto') then
    v_booking := (to_jsonb(new) ->> 'booking_id')::uuid;
    v_epoch := (to_jsonb(new) ->> 'epoch')::integer;
    if v_epoch is not null then
      select b.epoch into v_current
        from screening_v2.r1_integrity_bindings b
       where b.booking_id = v_booking
         for share;
      if v_current is null
         or (TG_ARGV[0] = 'exact' and v_epoch <> v_current)
         or (TG_ARGV[0] = 'upto' and v_epoch > v_current) then
        raise exception 'r1_integrity_stale_epoch' using errcode = 'P0001';
      end if;
    elsif TG_ARGV[0] = 'upto' or TG_TABLE_NAME = 'r1_integrity_candidate_map' then
      -- Health and candidate-map rows always come from a bound socket.
      raise exception 'r1_integrity_stale_epoch' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_r1_integrity_flags_guard on screening_v2.r1_integrity_flags;
create trigger trg_r1_integrity_flags_guard
  before insert on screening_v2.r1_integrity_flags
  for each row execute function screening_v2.r1_integrity_guard_insert('exact');
drop trigger if exists trg_r1_integrity_interventions_guard on screening_v2.r1_integrity_interventions;
create trigger trg_r1_integrity_interventions_guard
  before insert on screening_v2.r1_integrity_interventions
  for each row execute function screening_v2.r1_integrity_guard_insert('none');
drop trigger if exists trg_r1_integrity_reviews_guard on screening_v2.r1_integrity_reviews;
create trigger trg_r1_integrity_reviews_guard
  before insert on screening_v2.r1_integrity_reviews
  for each row execute function screening_v2.r1_integrity_guard_insert('none');
drop trigger if exists trg_r1_integrity_health_guard on screening_v2.r1_integrity_health;
create trigger trg_r1_integrity_health_guard
  before insert on screening_v2.r1_integrity_health
  for each row execute function screening_v2.r1_integrity_guard_insert('upto');
drop trigger if exists trg_r1_integrity_candidate_map_guard on screening_v2.r1_integrity_candidate_map;
create trigger trg_r1_integrity_candidate_map_guard
  before insert on screening_v2.r1_integrity_candidate_map
  for each row execute function screening_v2.r1_integrity_guard_insert('exact');

-- The narrow update rule of a flag (§2). Anything else raises `r1_integrity_flag_immutable` (P0001).
create or replace function screening_v2.r1_integrity_flag_update_rule()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.id is distinct from old.id
     or new.session_id is distinct from old.session_id
     or new.round_id is distinct from old.round_id
     or (new.booking_id is distinct from old.booking_id and new.booking_id is not null)
     or new.origin is distinct from old.origin
     or new.detection_id is distinct from old.detection_id
     or new.epoch is distinct from old.epoch
     or new.rule_id is distinct from old.rule_id
     or new.rule_version is distinct from old.rule_version
     or new.engine is distinct from old.engine
     or new.participant_role is distinct from old.participant_role
     or new.participant_id is distinct from old.participant_id
     or new.mode is distinct from old.mode
     or new.started_at is distinct from old.started_at
     or new.thresholds is distinct from old.thresholds
     or new.vlm_verdict is distinct from old.vlm_verdict
     or new.created_at is distinct from old.created_at
     -- The end: once, and the final measured only together with it.
     or (old.ended_at is not null and new.ended_at is distinct from old.ended_at)
     or (new.measured is distinct from old.measured and not (old.ended_at is null and new.ended_at is not null))
     -- Evidence stills: bits are only gained.
     or (new.evidence_mask & old.evidence_mask) <> old.evidence_mask
     -- The post-call link: once; its status only moves forward.
     or (old.post_call_detection_id is not null and new.post_call_detection_id is distinct from old.post_call_detection_id)
     or (new.post_call_status is distinct from old.post_call_status and not (
           (old.post_call_status = 'none' and new.post_call_status in ('pending', 'confirmed', 'not_confirmed', 'not_covered'))
           or (old.post_call_status = 'pending' and new.post_call_status in ('confirmed', 'not_confirmed', 'not_covered'))))
     -- Lexy: each set once.
     or (old.ask_claimed_at is not null and new.ask_claimed_at is distinct from old.ask_claimed_at)
     or (old.lexy is not null and (new.lexy is distinct from old.lexy or new.lexy_at is distinct from old.lexy_at))
     or (old.lexy_cleared_at is not null and new.lexy_cleared_at is distinct from old.lexy_cleared_at) then
    raise exception 'r1_integrity_flag_immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_r1_integrity_flags_update_rule on screening_v2.r1_integrity_flags;
create trigger trg_r1_integrity_flags_update_rule
  before update on screening_v2.r1_integrity_flags
  for each row execute function screening_v2.r1_integrity_flag_update_rule();

-- The worker's report and the watcher's after-check: each set once, nothing else changes.
create or replace function screening_v2.r1_integrity_intervention_update_rule()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.id is distinct from old.id
     or new.session_id is distinct from old.session_id
     or new.round_id is distinct from old.round_id
     or new.flag_id is distinct from old.flag_id
     or new.flag8 is distinct from old.flag8
     or new.rule_id is distinct from old.rule_id
     or new.created_at is distinct from old.created_at
     or (old.outcome is not null and (
           new.outcome is distinct from old.outcome
           or new.line_turn_index is distinct from old.line_turn_index
           or new.reply_turn_indexes is distinct from old.reply_turn_indexes
           or new.asked_at is distinct from old.asked_at
           or new.spoken_at is distinct from old.spoken_at
           or new.neutral_answer_used is distinct from old.neutral_answer_used
           or new.reported_at is distinct from old.reported_at))
     or (old.after_check is not null and (
           new.after_check is distinct from old.after_check
           or new.liveness_response is distinct from old.liveness_response
           or new.after_check_at is distinct from old.after_check_at)) then
    raise exception 'r1_integrity_intervention_immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_r1_integrity_interventions_update_rule on screening_v2.r1_integrity_interventions;
create trigger trg_r1_integrity_interventions_update_rule
  before update on screening_v2.r1_integrity_interventions
  for each row execute function screening_v2.r1_integrity_intervention_update_rule();

-- Append-only rows: no update at all, except the booking link of a candidate-map row going away
-- with its booking (which is a cascade delete here, so in practice never).
create or replace function screening_v2.r1_integrity_append_only()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  raise exception 'r1_integrity_append_only' using errcode = 'P0001';
end;
$$;

drop trigger if exists trg_r1_integrity_reviews_append_only on screening_v2.r1_integrity_reviews;
create trigger trg_r1_integrity_reviews_append_only
  before update on screening_v2.r1_integrity_reviews
  for each row execute function screening_v2.r1_integrity_append_only();
drop trigger if exists trg_r1_integrity_candidate_map_append_only on screening_v2.r1_integrity_candidate_map;
create trigger trg_r1_integrity_candidate_map_append_only
  before update on screening_v2.r1_integrity_candidate_map
  for each row execute function screening_v2.r1_integrity_append_only();

-- ---------------------------------------------------------------------------------------------
-- §8. Functions
-- ---------------------------------------------------------------------------------------------
-- The watcher's lease of one booking (contracts 3.1, ruling R1). p_new_socket: a new socket, the
-- epoch rises by one (the first bind is 1; a bind for another bot than the stored one also rises).
-- Else p_epoch must be the current epoch of this bot. Answers {status: ok | stale_epoch |
-- invalid_request, epoch}. The API checks the booking itself (its bot, its call, its mode) first.
create or replace function screening_v2.r1_integrity_bind(
  p_booking_id uuid,
  p_recall_bot_id uuid,
  p_new_socket boolean,
  p_epoch integer,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.r1_integrity_bindings%rowtype;
begin
  if p_booking_id is null or p_recall_bot_id is null or p_now is null
     or (p_new_socket is true) = (p_epoch is not null) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_new_socket then
    insert into screening_v2.r1_integrity_bindings as b (booking_id, recall_bot_id, epoch, bound_at, updated_at)
    values (p_booking_id, p_recall_bot_id, 1, p_now, p_now)
    on conflict (booking_id) do update
      set epoch = b.epoch + 1, recall_bot_id = excluded.recall_bot_id,
          bound_at = excluded.bound_at, updated_at = excluded.updated_at
    returning * into v_row;
    return jsonb_build_object('status', 'ok', 'epoch', v_row.epoch);
  end if;
  select * into v_row from screening_v2.r1_integrity_bindings b where b.booking_id = p_booking_id for share;
  if not found or v_row.epoch <> p_epoch or v_row.recall_bot_id <> p_recall_bot_id then
    return jsonb_build_object('status', 'stale_epoch');
  end if;
  return jsonb_build_object('status', 'ok', 'epoch', v_row.epoch);
end;
$$;

-- Claim Lexy's ask for one live flag under the rule's cap (contracts 5, design 6.2 step 1),
-- serialised per attempt and rule group by a transaction advisory lock, so two flags of one rule
-- arriving together can never both pass the cap. The four same-person rules share one group (one
-- line, at most once per interview). Counted: every flag of the group already claimed, and every
-- flag of the group the worker reported on. Answers claimed | capped | cooldown | duplicate |
-- not_found. A claim is set once and is never undone (a failed push still used the claim: fewer
-- asks, never more).
create or replace function screening_v2.r1_integrity_claim_ask(
  p_flag_id uuid,
  p_max_per_interview integer,
  p_cooldown_s integer,
  p_now timestamptz
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_flag screening_v2.r1_integrity_flags%rowtype;
  v_group text[];
  v_used integer;
  v_cap integer;
  v_last timestamptz;
begin
  if p_flag_id is null or p_now is null or p_max_per_interview is null or p_cooldown_s is null
     or p_max_per_interview < 0 or p_cooldown_s < 0 then
    return 'not_found';
  end if;
  select * into v_flag from screening_v2.r1_integrity_flags f where f.id = p_flag_id;
  if not found then
    return 'not_found';
  end if;
  v_group := case when v_flag.rule_id in ('voice_mismatch', 'face_mismatch', 'identity_after_rejoin',
                                          'speech_without_lip_movement')
                  then array['voice_mismatch', 'face_mismatch', 'identity_after_rejoin', 'speech_without_lip_movement']
                  else array[v_flag.rule_id] end;
  perform pg_advisory_xact_lock(hashtext('r1_integrity_ask:' || v_flag.session_id::text || ':' || v_group[1]));
  -- Re-read under the lock.
  select * into v_flag from screening_v2.r1_integrity_flags f where f.id = p_flag_id;
  if v_flag.ask_claimed_at is not null then
    return 'duplicate';
  end if;
  select count(*)::integer, max(f.ask_claimed_at) into v_used, v_last
    from screening_v2.r1_integrity_flags f
   where f.session_id = v_flag.session_id and f.rule_id = any (v_group)
     and (f.ask_claimed_at is not null
          or exists (select 1 from screening_v2.r1_integrity_interventions i
                      where i.flag_id = f.id and i.outcome is not null));
  v_cap := p_max_per_interview;
  if array_length(v_group, 1) > 1 then
    v_cap := least(v_cap, 1);
  end if;
  if v_used >= v_cap then
    return 'capped';
  end if;
  if v_last is not null and p_now < v_last + make_interval(secs => p_cooldown_s) then
    return 'cooldown';
  end if;
  update screening_v2.r1_integrity_flags set ask_claimed_at = p_now where id = p_flag_id;
  return 'claimed';
end;
$$;

-- The admin's partial update of the rule settings (contracts 9.4), merged in ONE statement: the
-- rules sent replace the stored ones of the same id; every other stored rule is kept. The API has
-- validated every rule sent (and refuses unknown ids); a stored value that is not an object is
-- replaced by the rules sent. Answers the stored document. The 0115 audit trigger fires as on every
-- settings write; the route audits the rule ids it changed.
create or replace function screening_v2.r1_integrity_set_rules(p_rules jsonb, p_updated_by uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_rules jsonb;
begin
  if p_rules is null or jsonb_typeof(p_rules) <> 'object' or p_updated_by is null then
    raise exception 'r1_integrity_rules_invalid' using errcode = 'P0001';
  end if;
  update screening_v2.r1_settings s
     set integrity_rules = (case when jsonb_typeof(s.integrity_rules) = 'object' then s.integrity_rules
                                 else '{}'::jsonb end) || p_rules,
         updated_by = p_updated_by,
         updated_at = now()
   where s.singleton
  returning s.integrity_rules into v_rules;
  if not found then
    raise exception 'r1_integrity_rules_invalid' using errcode = 'P0001';
  end if;
  return v_rules;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §9. The erase
-- ---------------------------------------------------------------------------------------------
-- The attempt's recording became the `deleted` tombstone (its prefix, stills included, was purged):
-- every integrity row of that session goes too. Deliberately NOT wrapped (0155's
-- erase_r1_meet_video_row): a failure fails the tombstone write, so the erase is retried.
create or replace function screening_v2.erase_r1_integrity_rows()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.status = 'deleted' and old.status is distinct from 'deleted' then
    delete from screening_v2.r1_integrity_reviews where session_id = new.session_id;
    delete from screening_v2.r1_integrity_interventions where session_id = new.session_id;
    delete from screening_v2.r1_integrity_flags where session_id = new.session_id;
    delete from screening_v2.r1_integrity_candidate_map where session_id = new.session_id;
    delete from screening_v2.r1_integrity_health where session_id = new.session_id;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_erase_r1_integrity_rows on screening_v2.interview_round_recordings;
create trigger trg_erase_r1_integrity_rows
  after update of status on screening_v2.interview_round_recordings
  for each row execute function screening_v2.erase_r1_integrity_rows();

-- ---------------------------------------------------------------------------------------------
-- §10. r1_settings.integrity_rules
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_settings
  add column if not exists integrity_rules jsonb
    constraint chk_r1_settings_integrity_rules check (
      integrity_rules is null
      or (jsonb_typeof(integrity_rules) = 'object' and octet_length(integrity_rules::text) < 65536));

comment on column screening_v2.r1_settings.integrity_rules is
  'M044 S02: the integrity rule settings by rule id (enabled, engine, action, speak_after_s, '
  'max_per_interview, cooldown_s, visible_to_reviewers, calibrating, thresholds). Null = the code '
  'defaults. The API validates each rule and falls back to that rule''s code default when invalid.';

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_integrity_bindings enable row level security;
alter table screening_v2.r1_integrity_flags enable row level security;
alter table screening_v2.r1_integrity_interventions enable row level security;
alter table screening_v2.r1_integrity_reviews enable row level security;
alter table screening_v2.r1_integrity_health enable row level security;
alter table screening_v2.r1_integrity_candidate_map enable row level security;

revoke all on screening_v2.r1_integrity_bindings from public, anon, authenticated, service_role;
revoke all on screening_v2.r1_integrity_flags from public, anon, authenticated, service_role;
revoke all on screening_v2.r1_integrity_interventions from public, anon, authenticated, service_role;
revoke all on screening_v2.r1_integrity_reviews from public, anon, authenticated, service_role;
revoke all on screening_v2.r1_integrity_health from public, anon, authenticated, service_role;
revoke all on screening_v2.r1_integrity_candidate_map from public, anon, authenticated, service_role;

-- Bindings change only through r1_integrity_bind.
grant select on screening_v2.r1_integrity_bindings to service_role;
-- Flags: inserted by the API; updated only within the narrow rule (§7).
grant select, insert, update on screening_v2.r1_integrity_flags to service_role;
-- Interventions: inserted by either side first; the other side's fields set once (§7).
grant select, insert, update on screening_v2.r1_integrity_interventions to service_role;
-- Reviews and the candidate map: append-only.
grant select, insert on screening_v2.r1_integrity_reviews to service_role;
grant select, insert on screening_v2.r1_integrity_candidate_map to service_role;
-- Health: an upsert of counters by (booking, epoch).
grant select, insert, update on screening_v2.r1_integrity_health to service_role;

revoke all on function screening_v2.r1_integrity_guard_insert() from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_integrity_flag_update_rule() from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_integrity_intervention_update_rule() from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_integrity_append_only() from public, anon, authenticated, service_role;
revoke all on function screening_v2.erase_r1_integrity_rows() from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_integrity_bind(uuid, uuid, boolean, integer, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.r1_integrity_claim_ask(uuid, integer, integer, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.r1_integrity_set_rules(jsonb, uuid) from public, anon, authenticated;
grant execute on function screening_v2.r1_integrity_bind(uuid, uuid, boolean, integer, timestamptz) to service_role;
grant execute on function screening_v2.r1_integrity_claim_ask(uuid, integer, integer, timestamptz) to service_role;
grant execute on function screening_v2.r1_integrity_set_rules(jsonb, uuid) to service_role;

comment on table screening_v2.r1_integrity_bindings is
  'M044 S02: the integrity watcher''s socket epoch (lease) per Meet booking; changed only by r1_integrity_bind.';
comment on table screening_v2.r1_integrity_flags is
  'M044 S02: integrity observations of one Meet R1 attempt (watcher or API made), keyed by detection_id. '
  'Never read by scoring or status. Erased with the attempt''s recording.';
comment on table screening_v2.r1_integrity_interventions is
  'M044 S02: what the voice worker did about one asked flag, and the watcher''s after-check. Set once each.';
comment on table screening_v2.r1_integrity_reviews is
  'M044 S02: staff decisions per integrity flag. Append-only; the latest row wins.';
comment on table screening_v2.r1_integrity_health is
  'M044 S02: the integrity watcher''s counters per (booking, epoch). Closed words and integers only.';
comment on table screening_v2.r1_integrity_candidate_map is
  'M044 S02: who the candidate is among the call''s participant ids. Append-only; the latest row per participant wins.';

notify pgrst, 'reload schema';
