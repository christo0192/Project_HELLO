-- =====================================================================
-- M064 independent SQL assertions (WP-T2). Written from design-v4 + the v5 delta only (§1, §3, §4, §5.3, §8, §9.1
-- T3), without the builders' code, to judge 0250-0253 against what was specified.
--
-- Run against the complete migration chain (0250, 0251, 0252, 0253 applied), in ONE transaction that
-- is rolled back. Every fixture is a plain insert made here (no scripts/phone-canary/fixtures.sql
-- helper). Every function call passes an explicit p_now on a pinned IST day (2032-03-10 = "D"), so
-- nothing depends on the machine clock or the weekday. Numbers are built from parts ('+9162' + digits);
-- no real number appears.
--
-- Shape (design-attack-v3 S10): one `select _mi.crit(<criterion>, <title>, <do body>)` per acceptance
-- criterion. Each body runs in its own subtransaction that is always undone. A failed check raises
-- SQLSTATE MI0F1 with 'm064_indep <id>: <rule> (<criterion>): FAILED (...)' and is recorded as `fail`;
-- any other error (a missing 0251-0253 object, a fixture bug) is recorded as `error` with its sqlstate
-- and message, never hidden. A passing body is recorded as `pass` with its assertion count. Results go
-- to _mi.result; the last statement prints one notice per criterion and raises ONCE, naming every
-- criterion that did not pass. A run with every criterion passing ends with the final rollback.
--
-- CI / LOCAL ONLY. Inside its own rolled-back transaction this file clears the dialler halt, arms
-- and consumes test gates, parks every waiting engagement it did not create and creates a trigger
-- on phone_suppressions. Never run it on production.
--
-- Sections (label prefix = section):
--   F   fixture sanity (pinned day free, the base row dialable)
--   S   schema (AC-S1, AC-A11) and "nothing in the inbound table can hold a number"
--   A   stamp_phone_attempt_dial and requested_by (AC-A9, AC-A10, AC-A15)
--   C1  re-dial slot (AC-C1..C7, C9, C13 SQL part, AC-N1, T3f) + WhatsApp-booked calls
--   C2  rejections (AC-D1..D11, D13, D16, D17, T3e)
--   N   inertness against the 0195 body under a scratch name (AC-N2, AC-N3)
--   B   call-back line (AC-B9..B29 with N7 and S1, B33, B36, B37, B43, B44, B45, T3a-T3c) and the
--       WhatsApp-booking answers of design-v5 (c)
--   P   catalog and policy: signatures, security definer, search_path, grants, no clock text,
--       no `when others`, the list_phone_due hunk-strip (AC-C8)
-- =====================================================================
\set ON_ERROR_STOP on
set client_min_messages = notice;

begin;

create schema _mi;
create table _mi.passed (label text primary key, section text not null, ord bigserial);
create table _mi.fx (tag text primary key, eng uuid not null, cand uuid not null, link uuid not null,
                     map uuid not null, phone text);
create table _mi.cfg (k text primary key, v text);
create table _mi.seq (n integer not null);
insert into _mi.seq values (0);

create table _mi.result (ord bigserial, crit text primary key, title text not null, status text not null,
                         n integer not null default 0, detail text);
create table _mi.label (label text primary key, crit text not null);

-- One assertion. A failure raises SQLSTATE MI0F1, which only _mi.crit catches by name.
create function _mi.ok(p_label text, p_cond boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_cond is not true then
    raise exception using errcode = 'MI0F1',
      message = format('m064_indep %s: FAILED (%s)', p_label, coalesce(p_detail, 'null'));
  end if;
  insert into _mi.passed (label, section) values (p_label, split_part(p_label, '-', 1));
end;
$$;

-- One acceptance criterion (design-attack-v3 S10): runs p_body (a plpgsql block) in its own
-- subtransaction and ALWAYS undoes what it wrote, so criteria are independent and a failure cannot hide
-- a later one. Outcome recorded in _mi.result: 'pass' (with the number of assertions), 'fail' (the first
-- failed assertion of the block, SQLSTATE MI0F1, raised only by _mi.ok), or 'error' (anything else the
-- code under test or a fixture raised: recorded with its SQLSTATE and message, never swallowed: the
-- final statement of the file fails on it). Labels must be unique across the file.
create function _mi.crit(p_crit text, p_title text, p_body text)
returns void language plpgsql as $$
declare
  v_mark   bigint := coalesce((select max(ord) from _mi.passed), 0);
  v_labels text;
  v_state  text;
  v_msg    text;
begin
  begin
    execute 'do ' || quote_literal(p_body);
    select coalesce(string_agg(label, E'\n' order by ord), '') into v_labels from _mi.passed where ord > v_mark;
    raise exception using errcode = 'MI0OK', message = v_labels;
  exception
    when sqlstate 'MI0OK' then
      v_msg := sqlerrm;
      insert into _mi.result (crit, title, status, n)
      values (p_crit, p_title, 'pass', case when v_msg = '' then 0 else cardinality(string_to_array(v_msg, E'\n')) end);
      insert into _mi.label (label, crit) select l, p_crit from unnest(string_to_array(nullif(v_msg, ''), E'\n')) l;
    when sqlstate 'MI0F1' then
      insert into _mi.result (crit, title, status, detail) values (p_crit, p_title, 'fail', sqlerrm);
    when sqlstate 'MI0NP' then
      insert into _mi.result (crit, title, status, detail) values (p_crit, p_title, 'not_provable', sqlerrm);
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
      insert into _mi.result (crit, title, status, detail)
      values (p_crit, p_title, 'error', v_state || ': ' || v_msg);
  end;
end;
$$;

-- (_mi.e, _mi.a, _mi.img are VOLATILE on purpose: a stable read inside the same statement as a write
-- would see the statement's starting snapshot and could pass on stale data.)
-- Runs p_sql and always undoes it: 'ok', the refusing constraint's name, or 'not_null:<col>'.
create function _mi.probe(p_sql text)
returns text language plpgsql as $$
declare v_c text; v_col text;
begin
  begin
    execute p_sql;
    raise exception using errcode = 'MI001', message = 'm064i_probe_ok';
  exception
    when not_null_violation then
      get stacked diagnostics v_col = column_name;
      return 'not_null:' || coalesce(v_col, '?');
    when check_violation or unique_violation or foreign_key_violation then
      get stacked diagnostics v_c = constraint_name;
      return coalesce(nullif(v_c, ''), sqlstate);
    when sqlstate 'MI001' then
      return 'ok';
  end;
end;
$$;

-- Runs p_sql (returning jsonb) and rolls everything it wrote back; answers its result.
create function _mi.dry(p_sql text)
returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    execute p_sql into r;
    raise exception using errcode = 'MI002', message = coalesce(r, 'null'::jsonb)::text;
  exception when sqlstate 'MI002' then
    return sqlerrm::jsonb;
  end;
end;
$$;

-- D + p_day at hh:mi:ss IST.
create function _mi.ist(p_day integer, p_hh integer, p_mi integer, p_ss double precision default 0)
returns timestamptz language sql stable as $$
  select ((date '2032-03-10' + p_day) + make_time(p_hh, p_mi, p_ss)) at time zone 'Asia/Kolkata';
$$;

-- A built number that no fixture uses yet: '+9162' and eight digits.
create function _mi.num(p_n integer)
returns text language sql immutable as $$
  select '+91' || '62' || lpad((30000000 + p_n)::text, 8, '0');
$$;

-- One fully prepared engagement (candidate with granted consent, enabled mapping, link with a ready
-- import, engagement). Ids are md5 of the tag, so a rolled-back twin rebuilds the same ids.
create function _mi.mk(
  p_tag     text,
  p_state   text        default 'eligible',
  p_updated timestamptz default null,
  p_cand    uuid        default null,
  p_phone   text        default null,
  p_intake  text        default 'resume_parsing',
  p_mapping text        default 'enabled',
  p_next    timestamptz default null,
  p_reason  text        default null
) returns uuid language plpgsql as $$
declare
  v_role  uuid := (select v::uuid from _mi.cfg where k = 'role');
  v_req   screening_v2.consent_type[] := (select v::screening_v2.consent_type[] from _mi.cfg where k = 'required');
  v_n     integer;
  v_cand  uuid := p_cand;
  v_phone text;
  v_map   uuid := md5('m064i:map:' || p_tag)::uuid;
  v_link  uuid := md5('m064i:link:' || p_tag)::uuid;
  v_eng   uuid := md5('m064i:eng:' || p_tag)::uuid;
  s       text;
begin
  update _mi.seq set n = n + 1 returning n into v_n;
  if v_cand is null then
    v_cand  := md5('m064i:cand:' || p_tag)::uuid;
    v_phone := coalesce(p_phone, _mi.num(v_n));
    insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
    values (v_cand, v_role, 'm064i ' || p_tag, 'm064i-' || p_tag || '@example.test', v_phone, true);
    insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
    values (v_cand, 'granted', v_req, '2031-01-01.1', _mi.ist(-90, 9, 0));
  else
    select phone_e164 into v_phone from screening_v2.candidates where id = v_cand;
  end if;
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
  values (v_map, 'm064i-' || p_tag || '-job', v_role, '00000000-0000-4000-8000-0000000000ad',
          'm064i-' || p_tag || '-ai', 'm064i-' || p_tag || '-ta', p_mapping, 'manual');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle, candidate_id, intake_type)
  values (v_link, 'm064i-' || p_tag || '-app', 'm064i-' || p_tag || '-job', v_map,
          case when p_intake = 'phone_parsing' then null else repeat('h', 64) end, v_cand, p_intake);
  if p_intake = 'resume_parsing' then
    foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
      perform screening_v2.advance_ashby_ingestion(v_link, s, null, null, null, null);
    end loop;
  end if;
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, state_reason, next_eligible_at, terminal_at, updated_at)
  values (v_eng, v_link, v_cand, v_role, p_state, p_reason, p_next,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then _mi.ist(-1, 12, 0) end,
          coalesce(p_updated, _mi.ist(-20, 9, 0) + v_n * interval '1 minute'));
  insert into _mi.fx values (p_tag, v_eng, v_cand, v_link, v_map, v_phone);
  return v_eng;
end;
$$;

create function _mi.eng(p_tag text) returns uuid language sql stable as $$
  select eng from _mi.fx where tag = p_tag;
$$;
create function _mi.e(p_eng uuid) returns screening_v2.phone_engagements language sql volatile as $$
  select e.* from screening_v2.phone_engagements e where e.id = p_eng;
$$;
create function _mi.a(p_att uuid) returns screening_v2.phone_call_attempts language sql volatile as $$
  select a.* from screening_v2.phone_call_attempts a where a.id = p_att;
$$;
create function _mi.img(p_eng uuid) returns jsonb language sql volatile as $$
  select to_jsonb(e) from screening_v2.phone_engagements e where e.id = p_eng;
$$;

-- One finished (or live) attempt written directly, with its IST day sequence.
create function _mi.att(p_eng uuid, p_at timestamptz, p_state text default 'ended',
                        p_outcome text default 'no_answer', p_kind text default 'initial',
                        p_abandon text default null)
returns uuid language plpgsql as $$
declare v uuid; v_seq integer; v_day integer;
begin
  select coalesce(max(attempt_seq), 0) + 1 into v_seq
    from screening_v2.phone_call_attempts where engagement_id = p_eng;
  select count(*) + 1 into v_day from screening_v2.phone_call_attempts
   where engagement_id = p_eng and ist_date = screening_v2.phone_ist_date(p_at)
     and kind in ('initial','no_answer_retry','scheduled')
     and (state <> 'abandoned' or abandon_reason is distinct from 'infra_deferred');
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, abandon_reason, created_at)
  values (p_eng, v_seq, 0, p_kind, p_state, case when p_state = 'ended' then p_outcome end,
          screening_v2.phone_ist_date(p_at),
          case when p_abandon = 'infra_deferred' then 1 else least(v_day, 2) end,
          'eligible', p_at, case when p_state in ('ended','abandoned') then p_at + interval '1 minute' end,
          p_abandon, p_at)
  returning id into v;
  return v;
end;
$$;

-- The kind the due pass offers (due-loop.ts dueAttemptKind).
create function _mi.kind(p_eng uuid) returns text language sql stable as $$
  select case state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled'
                    else case when no_answer_attempts > 0 then 'no_answer_retry' else 'initial' end end
    from screening_v2.phone_engagements where id = p_eng;
$$;

-- A real dial: admission at p_at (lease 900 s), then the stamp at p_at + 1 s (line null, as a bounce
-- dial or a pool that is off). Answers the attempt id.
create function _mi.dial(p_eng uuid, p_at timestamptz, p_stamp boolean default true)
returns uuid language plpgsql as $$
declare r jsonb; v uuid; s text;
begin
  r := screening_v2.admit_phone_attempt(p_eng, _mi.kind(p_eng), 'm064i', 900, p_at);
  if r ->> 'status' is distinct from 'ok' then
    raise exception 'm064_indep fixture: admission of % at % refused: %', p_eng, p_at, r;
  end if;
  v := (r ->> 'attempt_id')::uuid;
  if p_stamp then
    s := screening_v2.stamp_phone_attempt_dial(v, (r ->> 'lease_token')::uuid, null, p_at + interval '1 second');
    if s is distinct from 'stamped' then
      raise exception 'm064_indep fixture: stamp of % answered %', v, s;
    end if;
  end if;
  return v;
end;
$$;

-- Admission's answer for one engagement, rolled back.
create function _mi.admit(p_eng uuid, p_at timestamptz) returns text language sql as $$
  select _mi.dry(format('select screening_v2.admit_phone_attempt(%L::uuid, %L, %L, 900, %L::timestamptz)',
                        p_eng, _mi.kind(p_eng), 'm064i', p_at)) ->> 'status';
$$;

-- One provider event on an attempt; the provider id is derived from (attempt, type, instant), so the
-- same call twice is a replay.
create function _mi.ev(p_att uuid, p_type text, p_at timestamptz, p_src text default 'livekit_webhook')
returns jsonb language sql as $$
  select screening_v2.apply_phone_event(p_src, p_type, p_att, null,
    'm064i.' || replace(p_att::text, '-', '') || '.' || p_type || '.'
      || (extract(epoch from p_at) * 1000)::bigint::text, null, null, p_at);
$$;
-- An engagement-scoped internal post (day.rolled, retry.same_day_due).
create function _mi.eev(p_eng uuid, p_type text, p_at timestamptz)
returns jsonb language sql as $$
  select screening_v2.apply_phone_event('internal', p_type, null, p_eng, null, null, null, p_at);
$$;

create function _mi.rules(p_limit integer, p_ring integer, p_talk integer, p_slot boolean)
returns void language sql as $$
  update screening_v2.phone_dial_rules
     set reject_limit = p_limit, reject_ring_seconds = p_ring, reject_talk_seconds = p_talk,
         retry_slot_on = p_slot
   where id;
$$;
create function _mi.slot(p_on boolean) returns void language sql as $$
  update screening_v2.phone_dial_rules set retry_slot_on = p_on where id;
$$;

-- The ids list_phone_due returns, in order.
create function _mi.due(p_now timestamptz, p_limit integer default 200, p_only uuid default null,
                        p_exclude boolean default false)
returns uuid[] language sql stable as $$
  select coalesce(array_agg(d.id order by d.ord), '{}')
    from screening_v2.list_phone_due(p_now, p_limit, 120, p_only, p_exclude) with ordinality as d(
           id, state, candidate_id, role_id, session_id, next_eligible_at, no_answer_attempts, updated_at, ord);
$$;
create function _mi.listed(p_eng uuid, p_now timestamptz) returns boolean language sql stable as $$
  select p_eng = any (_mi.due(p_now, 200, p_eng));
$$;

-- Every waiting engagement this file did not make is parked (rolled back with the file), so global
-- reads see only these fixtures.
create function _mi.quiet_others() returns void language sql as $$
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'test', terminal_at = _mi.ist(-30, 9, 0)
   where terminal_at is null
     and state in ('pending_prereqs','eligible','awaiting_retry','reconnecting','scheduled')
     and id not in (select eng from _mi.fx);
$$;

-- ═════════════════════════════════════════════════════════════════════
-- Scratch copies of the unmodified bodies, for the inertness comparisons (AC-C1/AC-N1: list_phone_due
-- from 0186; AC-D1/AC-N2: apply_phone_event from 0195, its newest definition before 0252). Copied
-- byte for byte; only the name changes. They live in the scratch schema _mi and go with the rollback.
-- ═════════════════════════════════════════════════════════════════════
create function _mi.due_0186(
  p_now                       timestamptz,
  p_limit                     integer,
  p_reconnect_backoff_seconds integer,
  p_only_engagement_id        uuid    default null,
  p_exclude_phone_parsing     boolean default false
)
returns table (
  id                 uuid,
  state              text,
  candidate_id       uuid,
  role_id            uuid,
  session_id         uuid,
  next_eligible_at   timestamptz,
  no_answer_attempts integer,
  updated_at         timestamptz
)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with params as (
    select
      -- The runtime reader's own bound (PHONE_RUNTIME_MAX_ROWS = 200).
      greatest(1, least(coalesce(p_limit, 1), 200))                             as lim,
      -- A reconnect is due backoff seconds after it was written (the reader's SQL ceiling). A
      -- negative or missing backoff never moves the ceiling into the future.
      p_now - make_interval(secs => greatest(0, coalesce(p_reconnect_backoff_seconds, 0))) as reconnect_ceiling
  ),
  -- Today's due read: the reader's filters, copied, on columns only, oldest first. NOT
  -- MATERIALIZED and fenced (offset 0), so each of the two reads below scans it in order and the
  -- per-row functions run only until its limit is filled.
  due as not materialized (
    select e.id, e.state, e.candidate_id, e.role_id, e.session_id, e.next_eligible_at,
           e.no_answer_attempts, e.updated_at, l.intake_type
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      cross join params p
     where e.terminal_at is null
       and e.state in ('eligible', 'reconnecting', 'scheduled')
       and (p_only_engagement_id is null or e.id = p_only_engagement_id)
       and case when e.state = 'reconnecting'
                then e.updated_at <= p.reconnect_ceiling
                else e.next_eligible_at is null or e.next_eligible_at <= p_now end
     order by e.updated_at asc, e.id asc
     offset 0
  ),
  -- The reader's two batches, merged as it merges them. Due reconnects first, at most lim - 1 so
  -- the ordinary lane always keeps a slot (with lim 1 there is no reservation), never held by the
  -- M017 phone_parsing hold: a reconnect has a person on the line. Then the ordinary batch, oldest
  -- first, which DOES carry the hold when asked (as the reader's main read does, reconnects
  -- included), minus the rows already taken.
  reconnects as (
    select d.*
      from due d
     where d.state = 'reconnecting'
       and screening_v2.phone_due_row_dialable(d.id, p_now)
       and not screening_v2.phone_due_sibling_blocked(d.id, p_now, p_reconnect_backoff_seconds,
                                                      p_exclude_phone_parsing)
     limit (select greatest(0, lim - 1) from params)
  ),
  rest as (
    select d.*
      from due d
     where (coalesce(p_exclude_phone_parsing, false) is false
            or d.intake_type <> 'phone_parsing')
       and not exists (select 1 from reconnects r where r.id = d.id)
       and screening_v2.phone_due_row_dialable(d.id, p_now)
       and not screening_v2.phone_due_sibling_blocked(d.id, p_now, p_reconnect_backoff_seconds,
                                                      p_exclude_phone_parsing)
     limit (select lim from params)
  )
  select o.id, o.state, o.candidate_id, o.role_id, o.session_id,
         o.next_eligible_at, o.no_answer_attempts, o.updated_at
    from (select 0 as lane, r.* from reconnects r
          union all
          select 1 as lane, x.* from rest x) o
   order by o.lane, o.updated_at, o.id
   limit (select lim from params);
$$;

create function _mi.apply_0195(
  p_source            text,
  p_event_type        text,
  p_attempt_id        uuid        default null,
  p_engagement_id     uuid        default null,
  p_provider_event_id text        default null,
  p_epoch             integer     default null,
  p_metadata          jsonb       default null,
  p_now               timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_att        screening_v2.phone_call_attempts%rowtype;
  v_eng        screening_v2.phone_engagements%rowtype;
  v_eng_id     uuid;
  v_subject    text;
  v_event_id   text;
  v_ignored    text;
  v_new_state  text;        -- engagement target, null = no engagement change
  v_att_state  text;        -- attempt target, null = no attempt change
  v_outcome    text;
  v_charge     text;        -- 'no_answer' | 'reconnect' | 'provider' | null
  v_reason     text;
  v_bump_epoch boolean := false;
  v_defer      boolean := false;
  v_row_id     uuid;
  v_existing   screening_v2.phone_call_events%rowtype;
  v_slot_start timestamptz;
  v_metadata   jsonb;
  v_phone      text;
  v_digest     text;
  v_suppressed boolean := false;
  v_defer_at   timestamptz;
  -- 0044: set by the one edge whose claim must be backed by a real score.
  v_needs_assessment boolean := false;
  -- 0045: the engagement is non-terminal but its session has already ended.
  v_stranded         boolean := false;
  -- ▼ 0114 C1-a/C2 declare
  -- C1 (R3): the unlocked consented-live continuation read below.
  v_consent_session_status text;
  v_consented_live         boolean := false;
  -- C1: ONLY disclosure.delivered resets reconnects_used now; consent.resumed
  -- bumps the epoch without resetting the reconnect budget.
  v_reset_reconnects       boolean := false;
  -- C2: callback.deferred_in_call detaches the leg's session (E4 precedent).
  v_detach_session         boolean := false;
  -- ▲ 0114 C1-a/C2 declare
  -- ▼ 0195 hangup cap
  v_hangup_limit           integer;
  -- ▲ 0195 hangup cap
begin
  if p_source is null or p_source not in
     ('livekit_webhook','provider_callback','provider_poll','internal','reconciliation') then
    return jsonb_build_object('status', 'invalid_source');
  end if;

  -- Unsanitized metadata is DROPPED, not stored and not fatal. Refusing
  -- the whole call would lose the event, and the ledger exists to record
  -- events; storing it would durably persist a provider envelope on an
  -- append-only table. The replacement marker says plainly that
  -- something was discarded, so this is visible rather than silent.
  v_metadata := case
    when screening_v2.phone_event_metadata_sanitized(p_metadata) then p_metadata
    else jsonb_build_object('metadata_rejected', true)
  end;
  if p_event_type is null or p_event_type !~ '^[a-z][a-z0-9_.]{1,63}$' then
    return jsonb_build_object('status', 'invalid_event_type');
  end if;

  -- ── Resolve the subject, taking locks in the pinned order ──────────
  if p_attempt_id is not null then
    select engagement_id into v_eng_id
      from screening_v2.phone_call_attempts where id = p_attempt_id;
  else
    v_eng_id := p_engagement_id;
  end if;

  if v_eng_id is not null then
    select * into v_eng from screening_v2.phone_engagements
     where id = v_eng_id for update;
    if not found then
      v_eng_id := null;
    end if;
  end if;

  -- ── 0045: IS THIS ENGAGEMENT STRANDED? ─────────────────────────────
  -- A conversation that ended while nobody was holding the engagement in
  -- `in_call`. Before 0045's heartbeat the normal way to get here was a
  -- mid-call lease reclaim: the sweep restored `prior_engagement_state`
  -- (always one of these three) while the agent talked on, and the
  -- agent's eventual `assessment.completed` then hit an `in_call` guard
  -- that no longer held and was ignored as `unexpected_event`. The
  -- screening was conducted, persisted and SCORED, and the engagement
  -- never heard about it.
  --
  -- All three conditions are load-bearing:
  --   * one of the three states the reclaimer can restore — NOT any
  --     non-terminal state, because `dialing` and `pending_prereqs` have
  --     no ended conversation behind them;
  --   * a bound session, since an engagement with no `session_id` has
  --     nothing to be stranded BY;
  --   * that session already TERMINAL. Without this a stray
  --     `assessment.aborted` could terminate an `eligible` engagement
  --     that is merely waiting its turn to be dialled.
  --
  -- The read is UNLOCKED. `call_sessions` is last in the pinned lock
  -- order, so taking no lock here cannot close a cycle, and the value is
  -- only ever used to permit a refusal-free transition that a separate
  -- interlock re-checks.
  -- ── AND ONLY THE SWEEP MAY DRIVE IT ────────────────────────────────
  -- `v_stranded` is a property of the ENGAGEMENT, not of the caller, and a
  -- first draft stopped there. That is not an interlock: ANY caller posting
  -- these two event types drives the same widened edges — including
  -- `POST /api/internal/phone/events`, whose worker allowlist contains
  -- `assessment.aborted`, which carries no assessment interlock of its own.
  -- A delayed or retried `assessment.aborted` landing after the engagement
  -- had moved to `reconnecting` with a bound terminal session was
  -- `unexpected_event` and harmless before 0045; after it, it was terminal
  -- `failed`.
  --
  -- So the branch is additionally gated on the SHAPE ONLY THE SWEEP
  -- PRODUCES: an `internal` post carrying NO attempt id. Every worker post
  -- names its attempt, so no worker can reach these edges however delayed
  -- or replayed it is.
  if v_eng_id is not null
     and p_source = 'internal'
     and p_attempt_id is null
     and v_eng.terminal_at is null
     and v_eng.state in ('eligible','scheduled','reconnecting')
     and v_eng.session_id is not null then
    select exists (
      select 1 from screening_v2.call_sessions s
       where s.id = v_eng.session_id
         and s.status in ('completed','failed','cancelled','expired')
    ) into v_stranded;
  end if;
  if p_attempt_id is not null and v_eng_id is not null then
    select * into v_att from screening_v2.phone_call_attempts
     where id = p_attempt_id for update;
  end if;
  -- ▼ 0114 C1-a consent read
  -- ── IS THIS DIAL A CONTINUATION OF A CONSENTED, LIVE SESSION? (C1) ──
  -- A reconnect leg, or any redial into the engagement's live session,
  -- adopts that session and its room, and the worker's gate finds durable
  -- consent and asks nothing again. `admit_phone_attempt` put the engagement
  -- in `dialing`, and `disclosure.delivered` is never posted for such a leg,
  -- so before 0114 the whole resumed conversation ran in `dialing`: its
  -- completion and abort were `unexpected_event` and its drop was labelled
  -- abandoned_pre_disclosure (83ce56fb, e6bc7f18, fd9b54f0).
  --
  -- A continuation is recognised ONLY when all of these hold: the engagement
  -- is non-terminal `dialing`; the post names an attempt; the engagement is
  -- bound to a session that CLAIMS this engagement (0107
  -- phone_engagement_id); a phone_session_plans row exists for the
  -- engagement (the plan is snapshotted only after consent); and that
  -- session is `in_progress`. A completed, failed, expired or cancelled
  -- session is never continued, and with NO plan PR-A's A2 pin holds (the
  -- 0095 pre-disclosure branch below is unchanged).
  --
  -- UNLOCKED, exactly like the 0045 stranded read above: call_sessions is
  -- LAST in the pinned lock order, and the value only selects between
  -- edges the engagement transition trigger re-checks.
  if v_eng_id is not null
     and v_eng.state = 'dialing'
     and v_eng.terminal_at is null
     and p_attempt_id is not null
     and v_att.id is not null
     and v_eng.session_id is not null then
    select s.status into v_consent_session_status
      from screening_v2.call_sessions s
     where s.id = v_eng.session_id
       and s.phone_engagement_id = v_eng.id
       and exists (select 1 from screening_v2.phone_session_plans p
                    where p.engagement_id = v_eng.id);
    v_consented_live := coalesce(v_consent_session_status = 'in_progress', false);
  end if;
  -- ▲ 0114 C1-a consent read

  -- ── The deterministic synthetic id ─────────────────────────────────
  -- provider_event_id is NOT NULL on the table, because a unique index
  -- over a nullable column does not dedup and the non-provider channels
  -- are exactly the ones that recover a dropped webhook.
  v_subject := coalesce(p_attempt_id::text, v_eng_id::text, 'unbound');
  if p_provider_event_id is not null then
    v_event_id := p_provider_event_id;
  elsif p_source = 'internal' then
    v_event_id := 'internal:' || v_subject || ':' || p_event_type
                  || ':' || coalesce(p_epoch, -1)::text;
  elsif p_source = 'provider_poll' then
    v_event_id := 'poll:' || v_subject || ':' || p_event_type;
  elsif p_source = 'reconciliation' then
    v_event_id := 'recon:' || v_subject || ':' || p_event_type;
  else
    -- A webhook or provider callback with no provider id is not
    -- dedupable and must not be silently invented.
    return jsonb_build_object('status', 'provider_event_id_required');
  end if;
  if v_event_id !~ '^[A-Za-z0-9_.:-]{1,200}$' then
    return jsonb_build_object('status', 'invalid_provider_event_id');
  end if;

  -- ── The verdict, decided BEFORE anything is written ────────────────
  if v_eng_id is null or (p_attempt_id is not null and v_att.id is null) then
    v_ignored := 'unknown_attempt';
  elsif v_eng.terminal_at is not null then
    v_ignored := 'terminal';
  -- Fencing must not be optional. An ingress that omits its epoch is
  -- fenced against the epoch stored ON THE ATTEMPT, which #18 keeps in
  -- step with the engagement's. Without this fallback a callback
  -- belonging to a superseded conversation and carrying no epoch applied
  -- against the NEW one — charging a reconnect on a call still up.
  elsif coalesce(p_epoch, v_att.epoch) is not null
        and coalesce(p_epoch, v_att.epoch) < v_eng.epoch then
    v_ignored := 'stale_epoch';
  else
    case
      -- ── from `dialing` ──────────────────────────────────────────────
      when v_eng.state = 'dialing' and p_event_type = 'sip.participant_joined' then
        -- #14. JOIN IS NOT ANSWER. The SIP leg being up says nothing
        -- about who, or what, is on it. No assessment, no egress, no
        -- agent speech may follow from this state.
        v_att_state := 'answered_unclassified';

      -- ── ANSWER, as a first-class ledger fact (0067) ────────────────
      -- A leg was answered. This is gated on the ATTEMPT being in a live
      -- PRE-CLASSIFICATION state, not on the engagement, because `dialing`
      -- OUTLIVES the answer and a classified attempt has already recorded
      -- its answer. It stamps `answered_at` (through the attempt-update
      -- block, exactly as 0055 does) and moves the engagement NOWHERE — it
      -- is not consent and must not be mistaken for it. From `admitted`/
      -- `ringing` it advances the attempt to `answered_unclassified`; a
      -- second `call.answered` on an already-answered attempt is a harmless
      -- self-update that re-coalesces the already-set `answered_at`, and a
      -- redelivery of the SAME event id is deduped by the ledger and reads
      -- back the original verdict. An engagement-scoped post with no
      -- attempt matches no branch (v_att.state is null) and is recorded as
      -- `unexpected_event`, never as a spurious `attempt_required`.
      when p_event_type = 'call.answered'
           and v_att.state in ('admitted','ringing','answered_unclassified') then
        v_att_state := 'answered_unclassified';

      when v_eng.state = 'dialing' and p_event_type = 'classify.human' then
        v_att_state := 'human';                                        -- #16
      when v_eng.state = 'dialing' and p_event_type = 'classify.machine' then
        -- #15. A voicemail must produce NO scored session: it charges a
        -- no-answer attempt, never a reconnect, and the attempt ends.
        v_att_state := 'ended'; v_outcome := 'voicemail'; v_charge := 'no_answer';
      when v_eng.state = 'dialing' and p_event_type = 'sip.originate_rejected_busy' then
        v_att_state := 'ended'; v_outcome := 'busy'; v_charge := 'no_answer';   -- #11
      when v_eng.state = 'dialing' and p_event_type = 'sip.originate_timeout' then
        v_att_state := 'ended'; v_outcome := 'no_answer'; v_charge := 'no_answer'; -- #12
      when v_eng.state = 'dialing' and p_event_type = 'sip.originate_rejected_transport' then
        v_att_state := 'ended'; v_outcome := 'provider_error'; v_charge := 'provider'; -- #13
      when v_eng.state = 'dialing' and p_event_type = 'disclosure.refused' then
        -- #17. Terminal, and the purge/suppression that must accompany
        -- it is P4's transaction, not this one.
        v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out';
        v_reason := 'disclosure_refused';
      when v_eng.state = 'dialing' and p_event_type = 'disclosure.delivered' then
        -- #18. The ONLY place a conversation begins: bump the fencing
        -- epoch and reset the reconnect budget for the new conversation.
        v_new_state := 'in_call'; v_bump_epoch := true;
        -- ▼ 0114 C1-c
        -- The reset is keyed on THIS flag, not on v_bump_epoch: C1's
        -- consent.resumed also bumps the epoch but continues a conversation.
        v_reset_reconnects := true;
        -- ▲ 0114 C1-c
      when v_eng.state = 'dialing' and p_event_type = 'candidate.wrong_number' then
        v_new_state := 'wrong_number'; v_att_state := 'ended'; v_outcome := 'wrong_number';
        v_reason := 'wrong_number';

      -- ▼ 0114 C1-b
      -- ── from `dialing`, a CONTINUATION of a consented, live session (C1) ──
      -- R1. The resumed leg's worker posts `consent.resumed` (internal only)
      -- once its answer is confirmed. The conversation CONTINUES: the
      -- engagement returns to `in_call` and the fencing epoch is bumped on
      -- the engagement and this attempt, so late posts from the previous leg
      -- are refused as stale exactly as after disclosure.delivered. The
      -- attempt state is NOT changed (no classification is forged) and the
      -- reconnect budget is NOT reset (R3). The attempt is bound to the
      -- continued session below.
      when v_eng.state = 'dialing' and p_event_type = 'consent.resumed'
           and p_source = 'internal'
           and v_att.state in ('answered_unclassified','human')
           and v_consented_live then
        v_new_state := 'in_call'; v_bump_epoch := true;
      -- R0. Already continued (or disclosed) on this live attempt: an
      -- applied no-op, so a worker retry converges instead of being recorded
      -- as unexpected. The same event id is deduped by the ledger anyway.
      when v_eng.state = 'in_call' and p_event_type = 'consent.resumed'
           and p_source = 'internal'
           and v_att.state in ('answered_unclassified','human') then
        null;
      -- The DROP RACE. A continuation leg that drops before R1 lands (about
      -- 1-3 s) is still a consented candidate dropping mid-conversation:
      -- the in_call drop body below, VERBATIM (charge a reconnect, #21
      -- budget exhausted, #20 window-closed deferral). With no plan, or a
      -- session that is not live, the pre-disclosure branch below applies.
      when v_eng.state = 'dialing'
           and p_event_type in ('sip.participant_left','sip.connection_aborted')
           and v_att.state in ('answered_unclassified','human')
           and v_consented_live then
        v_att_state := 'ended'; v_outcome := 'disconnected';
        if v_eng.reconnects_used >= 3 then
          -- #21. Three reconnects have already been GRANTED and used;
          -- this drop earns no fourth. Terminal, and no further charge —
          -- `reconnecting` with an unredeemable budget would be a state
          -- with no outgoing edge and nothing left to drive it.
          v_new_state := 'failed'; v_reason := 'reconnect_budget_exhausted';
        elsif screening_v2.phone_ist_window_open(p_now) then
          -- #19. The charge happens HERE, at the grant, not at the dial:
          -- `reconnects_used` counts drops that have been granted a
          -- reconnect, and the grant that takes it to 3 is precisely the
          -- one being redeemed by the next admission.
          v_new_state := 'reconnecting'; v_charge := 'reconnect';
        else
          -- #20. The boundary is evaluated when the reconnect would be
          -- ACTED ON, not when the disconnect happened. A wait outside
          -- the window charges NOTHING and is deferred to a real slot.
          v_new_state := 'scheduled'; v_defer := true; v_reason := 'window_closed';
        end if;
      -- ▲ 0114 C1-b
      -- ▼ 0114 C1-e
      -- ── a continuation leg whose consent.resumed was NOT recorded (C1) ──
      -- The worker fails OPEN when R1 does not apply (answer unconfirmed, a
      -- timeout, a transport error): the conversation continues while the
      -- engagement stays `dialing`. The candidate's withdrawal or callback
      -- request on that leg must still land, or the session would be
      -- partial-scored on the PREVIOUS leg's attempt (the 4352df89 shape).
      -- Same gate as R1 (internal, answered/human attempt, consented-live
      -- session), and the in_call bodies VERBATIM: #24 opt-out (its suppression
      -- row and the C7-b session cancel follow below) and the C2-a deferral
      -- (uncharged, session detached, 3rd = callback_deferral_limit). The
      -- attempt is bound to the continued session (C1-d).
      when v_eng.state = 'dialing' and p_event_type = 'candidate.opt_out'
           and p_source = 'internal'
           and v_att.state in ('answered_unclassified','human')
           and v_consented_live then
        v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out';  -- #24
        v_reason := 'candidate_opt_out';
      when v_eng.state = 'dialing' and p_event_type = 'callback.deferred_in_call'
           and p_source = 'internal'
           and v_att.state in ('human','answered_unclassified')
           and v_consented_live then
        v_att_state := 'ended'; v_outcome := 'callback_deferred';
        v_detach_session := true;
        if (select count(*) from screening_v2.phone_call_events ev
             where ev.engagement_id = v_eng.id
               and ev.event_type = 'callback.deferred_in_call'
               and ev.applied) >= 2 then
          v_new_state := 'failed'; v_reason := 'callback_deferral_limit';
        else
          v_new_state := 'eligible'; v_reason := 'callback_deferred_in_call';
          v_defer_at  := screening_v2.phone_next_window_open(
                           (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                             at time zone 'Asia/Kolkata');
        end if;
      -- The RECONCILER now reports a vanished participant on an answered
      -- `dialing` leg, so the drop-race branch above has a production producer
      -- (the webhook is not delivered in production). Outside a consented-live
      -- continuation that report is recorded and NOT applied: a pre-consent
      -- answered leg keeps today's path (the worker's own E3 departure post,
      -- else reclaim, charging nobody). The webhook and worker sources still
      -- reach the 0043 pre-disclosure branch below unchanged (PR-A's A2 pin).
      when v_eng.state = 'dialing' and p_source = 'reconciliation'
           and p_event_type in ('sip.participant_left','sip.connection_aborted')
           and v_att.state in ('answered_unclassified','human')
           and not v_consented_live then
        v_ignored := 'unexpected_event';
      -- ▲ 0114 C1-e
      -- ── from `dialing`, ANSWERED but PRE-DISCLOSURE (0043 / P3-1) ───
      -- The gap P3 recorded and could not close: a candidate who PICKS UP
      -- and hangs up before `disclosure.delivered` left the engagement in
      -- `dialing` with the attempt in `answered_unclassified`/`human` and
      -- NO legal edge, so the drop was recorded as `unexpected_event` and
      -- the outcome was unrecorded rather than classified.
      --
      -- Three things make this branch truthful rather than convenient:
      --
      --   * IT IS GATED ON THE ATTEMPT, NOT THE ENGAGEMENT. `dialing`
      --     OUTLIVES THE ANSWER (0042 #14: join is not answer), so the
      --     engagement state alone cannot tell a leg that rang out from a
      --     leg somebody picked up. Only `answered_unclassified` and
      --     `human` reach here; `admitted`/`ringing` fall through to the
      --     §4 default exactly as before. Calling an unanswered drop
      --     "abandoned" would be the mirror of the P3 HIGH that called an
      --     answered call `no_answer`.
      --   * IT CHARGES NOTHING. No no-answer budget, no reconnect budget,
      --     no provider budget. A hangup during our own identity line is
      --     not evidence the line is bad, and a reconnect grant is exactly
      --     what `reconnects_used` records -- an "uncharged reconnect" is
      --     not a thing. The engagement returns to `eligible`, a legal
      --     edge out of `dialing`.
      --   * IT IS BOUNDED BY AN INDEX THAT ALREADY EXISTS, not by a new
      --     counter. The attempt keeps today's `ist_date` and its
      --     `initial`/`no_answer_retry`/`scheduled` kind, so
      --     `uq_phone_attempts_one_per_ist_day` refuses the next admission
      --     with `daily_attempt_exists` until the IST day rolls. A gating
      --     counter with no reset lifecycle is the one-way latch this
      --     project has already paid for twice; the per-day index needs no
      --     lifecycle because the day supplies it.
      --
      -- `next_eligible_at` is moved to the next legal instant on the next
      -- IST day for the same reason the provider path does it: the row
      -- must say out loud when it may next be tried rather than looking
      -- eligible now and being refused by an index.
      --
      -- `candidate.deferred_pre_disclosure` is the THIRD member and the one
      -- that is not a hangup: the candidate answered, said "call me later",
      -- and asked for it BEFORE the disclosure. It shares this branch because
      -- it shares every property that matters -- the attempt ends, nothing is
      -- charged, and the engagement leaves `dialing` for a legal state. It is
      -- a DISTINCT event type rather than a reused `sip.participant_left`
      -- because posting "the participant left" about somebody still holding
      -- the handset would be false, and the ledger is the place an operator
      -- goes to find out what actually happened.
      --
      -- It exists because `schedule_phone_appointment` refuses outright while
      -- the engagement is `dialing` (`attempt_in_flight`) -- a live dial owns
      -- the engagement, and rescheduling under it would put the calendar and
      -- the wire into disagreement. So a pre-disclosure "later" must FIRST
      -- end the attempt truthfully and uncharged, and only then book from a
      -- legal state. The alternative -- relaxing the guard -- would trade a
      -- real invariant for the convenience of one code path.
      --
      -- Idempotency needs no special handling. A redelivery carrying the
      -- same `provider_event_id` hits `uq_phone_call_events_provider` and
      -- is answered with the ORIGINAL verdict; a genuinely distinct second
      -- event finds the engagement in `eligible`, matches no branch and is
      -- recorded as `unexpected_event`. Neither loops.
      when v_eng.state = 'dialing'
           and p_event_type in ('sip.participant_left','sip.connection_aborted',
                                'candidate.deferred_pre_disclosure')
           and v_att.state in ('answered_unclassified','human') then
        v_att_state := 'ended'; v_outcome := 'abandoned_pre_disclosure';
        v_new_state := 'eligible'; v_reason := 'abandoned_pre_disclosure';
        v_defer_at  := screening_v2.phone_next_window_open(
                         (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                           at time zone 'Asia/Kolkata');
        -- ▼ 0195 hangup cap
        -- A HANG-UP (never `candidate.deferred_pre_disclosure`, which keeps
        -- the path above unchanged) that brings this engagement row's run of
        -- pre-consent hang-ups in a row, this one included, to
        -- phone_max_pre_consent_hangups() closes the row as
        -- abandoned_no_answer / pre_consent_hangup_limit instead of returning
        -- it to eligible. Still uncharged, the attempt still ends
        -- abandoned_pre_disclosure, and next_eligible_at keeps its value, as
        -- the no-answer close leaves it. A null or non-positive limit is no
        -- cap. The run is read at event time from this row's earlier attempts
        -- (no counter, no backfill): the hang-ups after the newest attempt
        -- that ENDS the run, ordered by attempt_seq.
        --   skip   never reached a person: no answer, busy, voicemail, a
        --          provider error, and an abandoned, cancelled or
        --          consent-failed attempt with neither answered_at nor
        --          classified_at. The 0055 trigger stamps answered_at on
        --          every answered or classified leg, so a lease-reclaimed
        --          ANSWERED leg (maybe a consented conversation) is not
        --          skipped: it ends the run.
        --   count  abandoned_pre_disclosure whose applied ledger event is a
        --          hang-up, with no applied deferral for the same attempt.
        --   end    everything else, a deferral included, and any shape not
        --          listed here (it can only make the cap fire later).
        v_hangup_limit := screening_v2.phone_max_pre_consent_hangups();
        if p_event_type in ('sip.participant_left','sip.connection_aborted')
           and v_hangup_limit > 0
           and (with prior as (
                  select a.attempt_seq,
                         case
                           when a.state = 'abandoned'
                                and a.answered_at is null and a.classified_at is null
                             then 'skip'
                           when a.state = 'abandoned' then 'end'
                           when a.outcome_class in ('no_answer','busy','voicemail','provider_error')
                             then 'skip'
                           when a.outcome_class in ('cancelled','consent_failed')
                                and a.answered_at is null and a.classified_at is null
                             then 'skip'
                           when a.outcome_class = 'abandoned_pre_disclosure'
                                and exists (
                                  select 1 from screening_v2.phone_call_events ev
                                   where ev.attempt_id = a.id and ev.applied
                                     and ev.event_type in ('sip.participant_left',
                                                           'sip.connection_aborted'))
                                and not exists (
                                  select 1 from screening_v2.phone_call_events ev
                                   where ev.attempt_id = a.id and ev.applied
                                     and ev.event_type = 'candidate.deferred_pre_disclosure')
                             then 'count'
                           else 'end'
                         end as cls
                    from screening_v2.phone_call_attempts a
                   where a.engagement_id = v_eng.id
                     and a.id <> v_att.id)
                select count(*)::integer
                  from prior
                 where cls = 'count'
                   and attempt_seq > coalesce((select max(p.attempt_seq) from prior p
                                                where p.cls = 'end'), 0)) + 1 >= v_hangup_limit then
          v_new_state := 'abandoned_no_answer';
          v_reason    := 'pre_consent_hangup_limit';
          v_defer_at  := null;
        end if;
        -- ▲ 0195 hangup cap

      -- ── from `in_call` ──────────────────────────────────────────────
      when v_eng.state = 'in_call'
           and p_event_type in ('sip.participant_left','sip.connection_aborted') then
        v_att_state := 'ended'; v_outcome := 'disconnected';
        if v_eng.reconnects_used >= 3 then
          -- #21. Three reconnects have already been GRANTED and used;
          -- this drop earns no fourth. Terminal, and no further charge —
          -- `reconnecting` with an unredeemable budget would be a state
          -- with no outgoing edge and nothing left to drive it.
          v_new_state := 'failed'; v_reason := 'reconnect_budget_exhausted';
        elsif screening_v2.phone_ist_window_open(p_now) then
          -- #19. The charge happens HERE, at the grant, not at the dial:
          -- `reconnects_used` counts drops that have been granted a
          -- reconnect, and the grant that takes it to 3 is precisely the
          -- one being redeemed by the next admission.
          v_new_state := 'reconnecting'; v_charge := 'reconnect';
        else
          -- #20. The boundary is evaluated when the reconnect would be
          -- ACTED ON, not when the disconnect happened. A wait outside
          -- the window charges NOTHING and is deferred to a real slot.
          v_new_state := 'scheduled'; v_defer := true; v_reason := 'window_closed';
        end if;
      -- ── THE STRANDED PATH SETS NO ATTEMPT EDGE ─────────────────
      -- `v_att_state := 'ended'` is right for `in_call`: there is a live
      -- attempt and this event ends it. On the STRANDED path there is no
      -- attempt at all — the sweep posts by ENGAGEMENT, because the
      -- attempt that carried the conversation was reclaimed and ended long
      -- ago. Setting an attempt edge anyway made every stranded post fail
      -- the `attempt_required` guard below, so the whole resolution was
      -- dead code that still reported a healthy sweep. A real-Postgres
      -- test is what caught it; nothing in the SQL reads wrong.
      when (v_eng.state = 'in_call' or v_stranded)
           and p_event_type = 'assessment.completed' then
        -- #22, WITH THE 0044 INTERLOCK (enforced below, before the insert).
        --
        -- 0045 widened the guard to the STRANDED states. This cannot
        -- fabricate a completion: the interlock below still refuses unless
        -- a `source='phone'` assessment row actually exists for the bound
        -- session, so the only engagements this can complete are ones that
        -- really were screened and really were scored. That is the whole
        -- point — a scored screening must reach its engagement without
        -- anybody's phone ringing a second time.
        v_new_state := 'completed';
        v_needs_assessment := true;
        if not v_stranded then
          v_att_state := 'ended'; v_outcome := 'completed';
        end if;
      when (v_eng.state = 'in_call' or v_stranded)
           and p_event_type = 'assessment.aborted' then
        -- Every other `ended` path names an outcome; an operator
        -- filtering on outcome_class must not lose these rows.
        v_new_state := 'failed';
        v_reason := 'assessment_aborted';
        if not v_stranded then
          v_att_state := 'ended'; v_outcome := 'disconnected';
        end if;
      when v_eng.state = 'in_call' and p_event_type = 'candidate.wrong_number' then
        v_new_state := 'wrong_number'; v_att_state := 'ended'; v_outcome := 'wrong_number'; -- #23
        v_reason := 'wrong_number';
      when v_eng.state = 'in_call' and p_event_type = 'candidate.opt_out' then
        v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out';  -- #24
        v_reason := 'candidate_opt_out';
      -- ▼ 0168 not interested
      -- The candidate answered the opening interest question with a clear no.
      -- Terminal for THIS engagement only (no line suppression, no consent
      -- drop): cancelled with its own reason, the attempt ends as `declined`
      -- (the candidate refusing), nothing is charged, no assessment.
      when v_eng.state = 'in_call' and p_event_type = 'candidate.not_interested' then
        v_new_state := 'cancelled'; v_att_state := 'ended'; v_outcome := 'declined';
        v_reason := 'candidate_not_interested';
      -- ▲ 0168 not interested
      -- ▼ 0114 C7-a
      -- ── a mid-call withdrawal that LOST THE RACE to the drop (C7) ──────
      -- The worker posts candidate.opt_out after the candidate withdrew, but
      -- the provider's drop usually lands first and moves the engagement out
      -- of `in_call`. Only that exact shape is accepted: an internal post
      -- naming the engagement's LATEST attempt, which the drop ended as
      -- `disconnected`, at the current epoch, while the engagement waits on
      -- that drop's reconnect -- `reconnecting`, or `scheduled/window_closed`
      -- whose live appointments are ALL the drop's own system_deferral slot
      -- (R5: #20 always inserts one; they are cancelled below). Any HR- or
      -- candidate-sourced live appointment means a human booked a call, so
      -- this does not apply. Nothing is charged and the attempt is not
      -- touched; the suppression block below records the line opt-out.
      when p_event_type = 'candidate.opt_out'
           and p_source = 'internal'
           and p_attempt_id is not null
           and v_att.id is not null
           and v_att.engagement_id = v_eng.id
           and v_att.state = 'ended'
           and v_att.outcome_class = 'disconnected'
           and (p_epoch is null or p_epoch = v_eng.epoch)
           and v_att.id = (select a.id from screening_v2.phone_call_attempts a
                            where a.engagement_id = v_eng.id
                            order by a.admitted_at desc, a.attempt_seq desc
                            limit 1)
           and (v_eng.state = 'reconnecting'
                or (v_eng.state = 'scheduled'
                    and v_eng.state_reason = 'window_closed'
                    and not exists (
                      select 1 from screening_v2.phone_appointments ap
                       where ap.engagement_id = v_eng.id
                         and ap.status in ('scheduled','confirmed')
                         and ap.source <> 'system_deferral'))) then
        v_new_state := 'opted_out'; v_reason := 'candidate_opt_out';
      -- ▲ 0114 C7-a
      -- ▼ 0114 C2-a
      -- ── the IN-CALL CALLBACK DEFERRAL (C2-P1) ─────────────────────────
      -- The candidate asked to be called later and no slot could be booked.
      -- That is a deferral, not a screening and not an abort: the attempt
      -- ends `callback_deferred`, NOTHING is charged, and the engagement is
      -- redialled at the next IST-day window (the deferred_pre_disclosure
      -- expression). The leg's session is detached and its 0107 claim
      -- released below, so the next dial mints a fresh session behind a
      -- fresh consent gate (PR-B E4 precedent). Two earlier applied
      -- deferrals make this the third: the engagement fails truthfully
      -- rather than deferring for ever.
      when v_eng.state = 'in_call' and p_event_type = 'callback.deferred_in_call'
           and v_att.state in ('human','answered_unclassified') then
        v_att_state := 'ended'; v_outcome := 'callback_deferred';
        v_detach_session := true;
        if (select count(*) from screening_v2.phone_call_events ev
             where ev.engagement_id = v_eng.id
               and ev.event_type = 'callback.deferred_in_call'
               and ev.applied) >= 2 then
          v_new_state := 'failed'; v_reason := 'callback_deferral_limit';
        else
          v_new_state := 'eligible'; v_reason := 'callback_deferred_in_call';
          v_defer_at  := screening_v2.phone_next_window_open(
                           (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                             at time zone 'Asia/Kolkata');
        end if;
      -- ▲ 0114 C2-a

      -- ── from `awaiting_retry` ───────────────────────────────────────
      -- #28 has no branch here on purpose. The no-answer charge that
      -- lands on 3 goes STRAIGHT to `abandoned_no_answer` (below), so an
      -- `awaiting_retry` engagement always has budget left and a
      -- `budget.exhausted` branch could never fire. An unreachable
      -- branch reads as a safety net and is not one.
      when v_eng.state = 'awaiting_retry' and p_event_type = 'day.rolled'
           and screening_v2.phone_ist_date(p_now)
               > screening_v2.phone_ist_date(coalesce(v_eng.last_attempt_at, p_now)) then
        v_new_state := 'eligible';                                      -- #27

      -- #27b (0095). THE SAME-DAY SECOND CHANCE. Before this edge the ONLY
      -- way out of `awaiting_retry` was the IST day rolling, so a candidate
      -- whose phone was in a pocket at 10am waited until tomorrow. Now an
      -- unanswered dial is retried once more the SAME day, after
      -- `phone_same_day_retry_delay()`.
      --
      -- Deliberately a DIFFERENT event from `day.rolled`, not a widening of
      -- it: `day.rolled` means "a new day began", and a same-day retry must
      -- not be able to masquerade as one. The IST-date equality below is the
      -- mirror of #27's inequality, so exactly one of the two can ever fire.
      -- `admit_phone_attempt` still enforces the two-dial ceiling, so this
      -- edge cannot produce a third dial even if posted repeatedly.
      when v_eng.state = 'awaiting_retry' and p_event_type = 'retry.same_day_due'
           and v_eng.last_attempt_at is not null
           and screening_v2.phone_ist_date(p_now)
               = screening_v2.phone_ist_date(v_eng.last_attempt_at)
           and p_now >= v_eng.last_attempt_at
                        + screening_v2.phone_same_day_retry_delay() then
        v_new_state := 'eligible';
        v_reason    := 'same_day_retry_due';

      -- ── from `pending_prereqs` ──────────────────────────────────────
      when v_eng.state = 'pending_prereqs' and p_event_type = 'prereq.satisfied' then
        -- #2. Advisory only: every prerequisite is RE-CHECKED, under a
        -- lock, inside admit_phone_attempt. This edge cannot authorise a
        -- dial on its own.
        v_new_state := 'eligible';

      -- ── from any non-terminal state ─────────────────────────────────
      -- #30 (0095). OUR FAULT, NOT THEIRS — and never confused with a
      -- refusal. Three exits after `call.answered` used to post NOTHING at
      -- all: `consent_start_failed`, `classify_human_failed` and
      -- `disclosure_not_recorded`. The worker returned, the reaper found the
      -- session, and `finalize_phone_partial_sessions` stamped `completed` /
      -- `conversation_complete` — the same transition the happy path uses.
      -- Issue #286: candidate NEELU S was recorded as SCREENED without ever
      -- being asked a question, and could not be redialled without a human
      -- noticing.
      --
      -- This is NOT `disclosure.refused`. A candidate who declines is
      -- terminal and must never be dialled again; a consent gate that broke
      -- because our RPC returned a malformed body is a fault we own, and the
      -- candidate is owed the call they never got. Conflating the two either
      -- redials someone who said no, or abandons someone we failed.
      --
      -- Lands on `awaiting_retry`, so the ordinary retry machinery carries
      -- it: the same-day edge above if the budget allows, otherwise the day
      -- roll. The engagement is NOT terminal and the cycle is NOT closed.
      -- SCOPED TO `dialing`, exactly like `disclosure.refused` (#17) and every
      -- other gate edge. The whole consent gate runs while the engagement is
      -- `dialing`: `classify.human` (#16) moves no state, and
      -- `disclosure.delivered` (#18) is the ONLY edge to `in_call`. So all
      -- three exits that post this event are in `dialing` by construction.
      --
      -- An earlier draft left this unconditional on state. That handed a
      -- buggy or replayed worker post the power to yank a LIVE screening out
      -- of `in_call` and into `awaiting_retry` mid-conversation. It is
      -- reachable: `run_phone_gate` fails OPEN on a `fetch_durable_consent`
      -- error, so a reconnect into an already-consented call can re-run the
      -- gate. Out of `dialing` this is now `unexpected_event` — logged,
      -- recorded, and unable to touch a call in progress.
      when v_eng.state = 'dialing' and p_event_type = 'consent.failed' then
        v_new_state := 'awaiting_retry';                                -- #30
        v_reason    := 'consent_gate_failed';
        if v_att.id is not null and v_att.state in
           ('admitted','ringing','answered_unclassified','human','machine') then
          v_att_state := 'ended'; v_outcome := 'consent_failed';
        end if;

      when p_event_type in ('hr.cancelled','emergency.stop','ashby.stage_left','prereq.lost') then
        v_new_state := 'cancelled';                                     -- #3 / #29
        v_reason    := replace(p_event_type, '.', '_');
        if v_att.id is not null and v_att.state in
           ('admitted','ringing','answered_unclassified','human','machine') then
          v_att_state := 'ended'; v_outcome := 'cancelled';
        end if;

      -- ── from `dialing`, PRE-ANSWER: the worker's ring verdicts (0113 / E6) ─
      -- Until 0113 nothing could record a truthful ring-out or reject. The
      -- worker took SIP-participant PRESENCE for the answer, and LiveKit adds
      -- that participant when it starts DIALING, so every leg was already
      -- `answered_unclassified` before anybody picked up; the `sip.originate_*`
      -- edges are the provider's and the worker may not post them. The worker
      -- now waits for a REAL answer (`sip.callStatus` 'active' or the agent
      -- track being subscribed) and, when none comes, posts exactly one of
      -- these three.
      --
      -- FENCED HERE, NOT ONLY IN THE WORKER. The attempt must still be
      -- PRE-ANSWER -- `admitted`/`ringing` with `answered_at` null -- so no
      -- answered call can ever be charged as a no-answer or a busy, whatever a
      -- buggy or replayed worker posts. Every other shape (answered, already
      -- ended by the reconciler's `sip.originate_timeout`, engagement moved on)
      -- matches nothing and falls through to `unexpected_event`, charging
      -- nothing. The epoch fence above still refuses a superseded leg.
      --
      -- The charges are the provider edges' (#11-#13) exactly, through the one
      -- budget ladder below: a reject is `busy` and a ring-out `no_answer`,
      -- both on the no-answer budget; `call.failed` (a SIP trunk failure) is
      -- `provider_error` on the IST-day-paced provider budget.
      --
      -- DEPENDENCY: this edge is reachable only while nothing moves a ringing
      -- attempt to `answered_unclassified`. The LiveKit webhook maps
      -- participant_joined to `sip.participant_joined` (#14), and the SIP
      -- participant joins at DIALING; enabling that webhook would disarm this
      -- branch, so it must be re-gated first. It is not delivered today.
      when v_eng.state = 'dialing'
           and p_event_type in ('call.no_answer','call.busy','call.failed')
           and v_att.state in ('admitted','ringing')
           and v_att.answered_at is null then
        v_att_state := 'ended';
        v_outcome   := case p_event_type
                         when 'call.busy'   then 'busy'
                         when 'call.failed' then 'provider_error'
                         else 'no_answer'
                       end;
        v_charge    := case p_event_type
                         when 'call.failed' then 'provider'
                         else 'no_answer'
                       end;

      else
        v_ignored := 'unexpected_event';                                -- the §4 default
    end case;
  end if;

  -- ── An engagement-scoped post cannot drive an attempt-scoped edge ──
  -- Both attempt writes below are guarded by `v_att.id is not null`, and
  -- a guard that SKIPS is not a guard: the engagement half of the
  -- transition would still be applied. `classify.machine` posted with
  -- only an engagement id would charge a no-answer attempt and move to
  -- `awaiting_retry` while leaving the attempt live and holding a fleet
  -- slot; `disclosure.delivered` would bump the engagement's epoch and
  -- not the attempt's, fencing out every later event on that attempt and
  -- leaving a conversation nothing could end.
  --
  -- So the requirement is decided WITH the verdict, before anything is
  -- written, and answered with a stable refusal. Nothing is recorded:
  -- this is a malformed call, not an event that happened.
  if v_ignored is null and v_att.id is null
     and (v_att_state is not null or v_bump_epoch) then
    return jsonb_build_object('status', 'attempt_required',
                              'event_type', p_event_type,
                              'engagement_state', v_eng.state);
  end if;

  -- ── 0044: A COMPLETION CLAIM MUST BE BACKED BY A REAL SCORE ────────
  -- `assessment.completed` takes the engagement to terminal `completed`
  -- with outcome_class = 'completed', which the engagement state, P6's
  -- health backlog and the P7 calendar queue all read as a SCORED
  -- screening. That claim is unrecoverable once committed, so it is
  -- checked here rather than trusted from the worker — the same reason
  -- 0043 put the disclosure gate in attach_phone_attempt_recording
  -- instead of in phone.py: a worker-side ordering rule survives exactly
  -- until someone reorders two awaits.
  --
  -- IT IS A PRE-INSERT REFUSAL, AND THAT IS THE WHOLE POINT. The
  -- `internal` source mints a DETERMINISTIC provider_event_id, so a
  -- recorded refusal would be read back verbatim by every later delivery
  -- of the same claim — and a worker that posted one moment too early
  -- could then never complete the call at all. Recording this would turn
  -- a retryable timing problem into a permanent wedge. So nothing is
  -- written, exactly as for `attempt_required` above, and a re-post once
  -- scoring has landed is a fresh event that applies.
  --
  -- Nothing is charged either: the engagement stays precisely where it
  -- was, with every budget untouched.
  if v_ignored is null and v_needs_assessment
     and (v_eng.session_id is null
          or not exists (
            select 1 from screening_v2.assessments a
             where a.session_id = v_eng.session_id
               and a.source = 'phone')) then
    return jsonb_build_object('status', 'assessment_missing',
                              'event_type', p_event_type,
                              'engagement_state', v_eng.state);
  end if;

  -- ── One INSERT, already carrying the final verdict ─────────────────
  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values
    (p_source, v_event_id,
     case when v_ignored = 'unknown_attempt' then null else v_eng_id end,
     case when v_ignored = 'unknown_attempt' then null else p_attempt_id end,
     p_epoch, p_event_type, p_now, v_ignored is null, v_ignored, v_metadata, p_now)
  on conflict do nothing
  returning id into v_row_id;

  if v_row_id is null then
    -- A duplicate delivery. Read back the ORIGINAL row and hand the
    -- caller exactly the answer the first delivery received, so a
    -- webhook retry storm converges instead of diverging.
    select * into v_existing from screening_v2.phone_call_events
     where source = p_source and provider_event_id = v_event_id;
    return jsonb_build_object(
      'status', case when v_existing.applied then 'applied' else 'ignored' end,
      'applied', v_existing.applied,
      'ignored_reason', v_existing.ignored_reason,
      'event_id', v_existing.id,
      'duplicate', true);
  end if;

  if v_ignored is not null then
    return jsonb_build_object('status', 'ignored', 'applied', false,
                              'ignored_reason', v_ignored,
                              'event_id', v_row_id, 'duplicate', false);
  end if;

  -- ── Apply. Budgets move HERE and nowhere else ──────────────────────
  if v_charge = 'no_answer' then
    if v_eng.no_answer_attempts + 1 >= v_eng.no_answer_limit then
      v_new_state := 'abandoned_no_answer'; v_reason := 'no_answer_budget_exhausted';
    else
      v_new_state := 'awaiting_retry';
    end if;
  elsif v_charge = 'provider' then
    if v_eng.provider_failures + 1 >= 5 then
      v_new_state := 'failed'; v_reason := 'provider_budget_exhausted';
    else
      -- THE PROVIDER BUDGET IS PACED BY THE IST DAY, DELIBERATELY.
      -- The engagement returns to `eligible`, but the failed attempt
      -- keeps kind='initial'/'no_answer_retry' and today's ist_date, so
      -- uq_phone_attempts_one_per_ist_day refuses the next admission
      -- with `daily_attempt_exists` until the IST day rolls. Exhausting
      -- the five-failure budget therefore takes up to five IST days.
      --
      -- That is the choice, not an accident. The alternative — letting a
      -- provider error free the day — would mean an engagement could be
      -- dialled up to six times in one day whenever our transport was
      -- flaky, and the per-day index is an ANTI-HARASSMENT invariant.
      -- We cannot tell from a transport rejection whether the line rang;
      -- fail closed on that uncertainty, at the cost of throughput and
      -- never at the candidate's.
      --
      -- `next_eligible_at` is set to the next legal instant on the next
      -- IST day so the row says out loud when it may next be tried,
      -- rather than looking eligible now and being refused by an index.
      v_new_state := 'eligible';
      v_defer_at  := screening_v2.phone_next_window_open(
                       (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                         at time zone 'Asia/Kolkata');
    end if;
  end if;

  -- #18 bumps the engagement's fencing epoch; the LIVE attempt must
  -- carry the new value, or the fallback above would fence the very
  -- conversation that just started.
  if v_bump_epoch then
    update screening_v2.phone_call_attempts
       set epoch = v_eng.epoch + 1
     where id = v_att.id;
  end if;
  -- ▼ 0114 C1-d
  -- Every continuation edge (R1, the drop race, and C1-e's opt-out and
  -- deferral) binds the continued session to the attempt that carries it, so
  -- partial-finalize, the score suppression and the assessment handler all
  -- read THIS leg (the latest attempt on the session), not the previous one.
  -- v_consented_live holds only for a `dialing` engagement whose bound,
  -- planned session is in_progress, and only these event types reach a
  -- continuation edge from it.
  if v_consented_live
     and v_att.state in ('answered_unclassified','human')
     and v_new_state is not null
     and p_event_type in ('consent.resumed','sip.participant_left',
                          'sip.connection_aborted','candidate.opt_out',
                          'callback.deferred_in_call') then
    update screening_v2.phone_call_attempts
       set session_id = coalesce(session_id, v_eng.session_id)
     where id = v_att.id;
  end if;
  -- ▲ 0114 C1-d

  if v_att_state is not null then
    update screening_v2.phone_call_attempts
       set state         = v_att_state,
           outcome_class = coalesce(v_outcome, outcome_class),
           answered_at   = case when v_att_state = 'answered_unclassified'
                                then coalesce(answered_at, p_now) else answered_at end,
           classified_at = case when v_att_state in ('human','machine')
                                then coalesce(classified_at, p_now) else classified_at end,
           ended_at      = case when v_att_state = 'ended' then p_now else ended_at end,
           -- An ended attempt releases its fleet slot immediately; a
           -- freed slot must not wait for a lease to lapse.
           lease_token   = case when v_att_state = 'ended' then null else lease_token end,
           lease_owner   = case when v_att_state = 'ended' then null else lease_owner end
     where id = v_att.id;
  end if;

  -- #20: a window-closed reconnect is parked on a real, legal slot
  -- rather than on a state that merely claims to be scheduled.
  if v_defer then
    v_slot_start := screening_v2.phone_next_window_open(p_now);
    insert into screening_v2.phone_appointments
      (engagement_id, starts_at, ends_at, ist_date, status, source,
       created_by, created_at, updated_at)
    values
      (v_eng.id, v_slot_start, v_slot_start + interval '30 minutes',
       screening_v2.phone_ist_date(v_slot_start), 'scheduled', 'system_deferral',
       '00000000-0000-0000-0000-000000000000'::uuid, p_now, p_now)
    on conflict do nothing;
  end if;

  if v_new_state is not null then
    update screening_v2.phone_engagements
       set state           = v_new_state,
           state_reason    = coalesce(v_reason, state_reason),
           -- ▼ 0114 C2-a detach
           session_id      = case when v_detach_session then null else session_id end,
           -- ▲ 0114 C2-a detach
           epoch           = case when v_bump_epoch then epoch + 1 else epoch end,
           -- THE reconnect budget. It is reset only when a genuinely NEW
           -- conversation begins — an `initial`, `no_answer_retry` or
           -- `scheduled` dial. Resetting it on a RECONNECT's disclosure
           -- would make "max 3 reconnects" unenforceable: every
           -- reconnect that reached in_call would zero the counter, so
           -- it could never exceed 1, the reconnect-exhaustion refusal
           -- and the #21 `failed` edge would both be dead code, and a
           -- flapping line could be re-dialled without limit. On a
           -- BILLABLE dialer that is the bound that must actually hold.
           reconnects_used = case
                               when v_reset_reconnects
                                    and coalesce(v_att.kind, 'initial') <> 'reconnect'
                                 then 0
                               when v_charge = 'reconnect' then reconnects_used + 1
                               else reconnects_used end,
           no_answer_attempts = case when v_charge = 'no_answer'
                                     then no_answer_attempts + 1 else no_answer_attempts end,
           provider_failures  = case when v_charge = 'provider'
                                     then provider_failures + 1 else provider_failures end,
           terminal_at     = case
                               when v_new_state in ('completed','abandoned_no_answer',
                                                    'opted_out','wrong_number','failed','cancelled')
                               then p_now else null end,
           next_eligible_at = case
                                when v_defer then v_slot_start
                                when v_defer_at is not null then v_defer_at
                                else next_eligible_at end,
           version          = version + 1,
           updated_at       = p_now
     where id = v_eng.id;
  end if;
  -- There is deliberately no "charged but no state change" branch: every
  -- path that sets v_charge also sets v_new_state, so such a branch would
  -- be unreachable code pretending to be a safety net.

  -- ── Audit only the outcomes an operator must be able to find ───────
  if v_att_state in ('human','machine') then
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
       'phone_attempt_classified', 'phone_call_attempt', v_att.id::text, 'success',
       jsonb_build_object('engagement_id', v_eng.id, 'classification', v_att_state,
                          'event_type', p_event_type));
  end if;
  -- ── THE SUPPRESSION IS PART OF THE OPT-OUT, NOT A FOLLOW-UP ────────
  -- An opt-out modelled only on the engagement is enforced PER
  -- APPLICATION: the same person applying to a second role would be
  -- dialled again, because the second engagement has its own terminal
  -- state and knows nothing about the first. The obligation follows the
  -- LINE, so it is recorded against the line's digest, and it is
  -- recorded in THIS transaction — a terminal transition that commits
  -- without its suppression is the split this substrate exists to
  -- prevent, and a deferred obligation is documentation, not a control.
  if v_new_state in ('opted_out','wrong_number') then
    select phone_e164 into v_phone
      from screening_v2.candidates where id = v_eng.candidate_id;

    if v_phone is not null then
      v_digest := screening_v2.sha256_hex(v_phone);
      insert into screening_v2.phone_suppressions
        (candidate_id, phone_sha256, reason, source, created_at)
      values
        (v_eng.candidate_id, v_digest,
         case when v_new_state = 'opted_out' then 'candidate_opt_out' else 'wrong_number' end,
         'candidate', p_now)
      -- The line may already be suppressed from an earlier application.
      -- That is the mechanism working, not a conflict to resolve.
      on conflict (phone_sha256) do nothing;
      v_suppressed := true;

      insert into screening_v2.audit_events
        (actor_id, actor_type, action, target_type, target_id, result, metadata)
      values
        ('00000000-0000-0000-0000-000000000000'::uuid, 'candidate',
         'phone_suppression_added', 'phone_suppression', v_digest, 'success',
         -- The DIGEST is the target id, and there is no number anywhere
         -- in this row. That is the whole point of keying on a digest.
         jsonb_build_object('engagement_id', v_eng.id,
                            'reason', case when v_new_state = 'opted_out'
                                           then 'candidate_opt_out' else 'wrong_number' end,
                            'source', 'candidate'));
    end if;

    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      -- The one place `candidate` is the truthful actor type: the
      -- outcome originated with the person on the line.
      ('00000000-0000-0000-0000-000000000000'::uuid, 'candidate',
       'phone_opt_out_recorded', 'phone_engagement', v_eng.id::text, 'success',
       -- `suppression_written` is read from what actually happened. An
       -- engagement with no number on record CANNOT suppress a line it
       -- does not know, and saying so is better than implying a control
       -- that was not applied. Such an engagement is also undialable
       -- (admission refuses `phone_invalid`), so the two facts are
       -- coherent — but an operator must be able to see the gap.
       jsonb_build_object('outcome', v_new_state, 'reason', v_reason,
                          'event_type', p_event_type,
                          'suppression_written', v_suppressed));
  end if;

  -- ▼ 0114 C7-a/C2-a/C7-b tail
  -- C7 (R5): the withdrawn engagement's own system_deferral slot is
  -- cancelled. Only the C7 branch reaches opted_out from `scheduled`.
  if v_new_state = 'opted_out' and v_eng.state = 'scheduled' then
    update screening_v2.phone_appointments
       set status        = 'cancelled',
           cancel_reason = 'engagement_cancelled',
           version       = version + 1,
           updated_at    = p_now
     where engagement_id = v_eng.id
       and status in ('scheduled','confirmed')
       and source = 'system_deferral';
  end if;

  -- call_sessions is LAST in the pinned lock order (engagement,
  -- appointment, then sessions); both statements below sit there.
  --
  -- C2: release the deferred leg's 0107 engagement claim, guarded on this
  -- engagement's own claim (the 0113 E4 statement's shape). The leg is
  -- still in_progress until partial-finalize, so under 0112's live-only
  -- index the next dial's createSession would otherwise hit 23505.
  if v_detach_session then
    update screening_v2.call_sessions
       set phone_engagement_id = null
     where phone_engagement_id = v_eng.id
       and id in (v_eng.session_id, v_att.session_id);
  end if;

  -- C7: a withdrawn or wrong-number candidate's live session is CANCELLED
  -- with the truthful reason (purge-and-suppress, 0042), never left
  -- in_progress for partial-finalize to complete and score.
  if v_new_state in ('opted_out','wrong_number') and v_eng.session_id is not null then
    update screening_v2.call_sessions
       set status          = 'cancelled',
           terminal_reason = case when v_new_state = 'opted_out'
                                  then 'candidate_opt_out' else 'wrong_number' end,
           ended_at        = coalesce(ended_at, p_now),
           updated_at      = p_now
     where id = v_eng.session_id
       and status = 'in_progress';
  end if;
  -- ▼ 0168 not interested: the live session is cancelled with its own
  -- reason, never left in_progress for partial-finalize to complete and score.
  if v_new_state = 'cancelled' and v_reason = 'candidate_not_interested'
     and v_eng.session_id is not null then
    update screening_v2.call_sessions
       set status          = 'cancelled',
           terminal_reason = 'not_interested',
           ended_at        = coalesce(ended_at, p_now),
           updated_at      = p_now
     where id = v_eng.session_id
       and status = 'in_progress';
  end if;
  -- ▲ 0168 not interested
  -- ▲ 0114 C7-a/C2-a/C7-b tail
  return jsonb_build_object('status', 'applied', 'applied', true,
                            'ignored_reason', null,
                            'event_id', v_row_id, 'duplicate', false,
                            'engagement_state', coalesce(v_new_state, v_eng.state),
                            'attempt_state', coalesce(v_att_state, v_att.state));
end;
$$;

-- Every waiting engagement except p_keep is parked (inside a criterion block, which is always undone).
create function _mi.quiet_except(p_keep uuid[]) returns void language sql as $$
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'test', terminal_at = _mi.ist(-30, 9, 0)
   where terminal_at is null
     and state in ('pending_prereqs','eligible','awaiting_retry','reconnecting','scheduled')
     and id <> all (p_keep);
$$;

-- A live (admitted, leased) attempt written directly on a dialing engagement; answers its id.
create function _mi.live(p_eng uuid, p_at timestamptz, p_kind text default 'initial')
returns uuid language plpgsql as $$
declare v uuid; v_seq integer; v_day integer;
begin
  select coalesce(max(attempt_seq), 0) + 1 into v_seq
    from screening_v2.phone_call_attempts where engagement_id = p_eng;
  select count(*) + 1 into v_day from screening_v2.phone_call_attempts
   where engagement_id = p_eng and ist_date = screening_v2.phone_ist_date(p_at)
     and kind in ('initial','no_answer_retry','scheduled')
     and (state <> 'abandoned' or abandon_reason is distinct from 'infra_deferred');
  update screening_v2.phone_engagements
     set state = 'dialing', last_attempt_at = p_at, version = version + 1, updated_at = p_at
   where id = p_eng and state <> 'dialing';
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq, prior_engagement_state,
     lease_token, lease_owner, lease_expires_at, admitted_at, created_at)
  select p_eng, v_seq, e.epoch, p_kind, 'admitted', screening_v2.phone_ist_date(p_at), least(v_day, 2),
         case when p_kind = 'scheduled' then 'scheduled' when p_kind = 'reconnect' then 'reconnecting' else 'eligible' end,
         md5('m064i:tok:' || p_eng::text || ':' || v_seq)::uuid, 'm064i', p_at + interval '15 minutes', p_at, p_at
    from screening_v2.phone_engagements e where e.id = p_eng
  returning id into v;
  return v;
end;
$$;
create function _mi.tok(p_att uuid) returns uuid language sql stable as $$
  select lease_token from screening_v2.phone_call_attempts where id = p_att;
$$;

-- A press-1 stamp row (the shape 0253 writes) on p_eng at p_at.
create function _mi.cbstamp(p_tag text, p_eng uuid, p_at timestamptz, p_outcome text default 'stamped')
returns void language sql as $$
  insert into screening_v2.phone_inbound_calls
    (plivo_call_uuid, greeting, step, key_pressed, outcome, callback_at, callback_engagement_id, created_at, updated_at)
  values (md5('m064i:call:' || p_tag)::uuid::text, 'open', 'done', '1', p_outcome,
          case when p_outcome = 'stamped' then p_at end, case when p_outcome = 'stamped' then p_eng end,
          p_at - interval '40 seconds', p_at);
$$;
-- A WhatsApp tap stamp on p_eng at p_at.
create function _mi.tapstamp(p_eng uuid, p_at timestamptz) returns void language sql as $$
  insert into screening_v2.whatsapp_threads
    (application_link_id, candidate_id, lane, recipient_sha256, tap_at, tap_engagement_id, tap_outcome,
     tap_outcome_at, last_activity_at, created_at, updated_at)
  select e.application_link_id, e.candidate_id, 'warm', md5('m064i-thread:' || p_eng::text) || md5('m064i-thread'),
         p_at, p_eng, 'stamped', p_at, p_at, p_at, p_at
    from screening_v2.phone_engagements e where e.id = p_eng;
$$;
-- requested_by of a fresh live attempt on p_eng created at p_at and stamped 1 s later.
create function _mi.req(p_eng uuid, p_at timestamptz) returns text language plpgsql as $$
declare v uuid; s text;
begin
  v := _mi.live(p_eng, p_at);
  s := screening_v2.stamp_phone_attempt_dial(v, _mi.tok(v), null, p_at + interval '1 second');
  if s is distinct from 'stamped' then
    raise exception 'm064_indep fixture: stamp of % answered %', v, s;
  end if;
  return coalesce((_mi.a(v)).requested_by, '<null>');
end;
$$;

-- An appointment row (written a day before its start; a finished one last updated at its end).
create function _mi.appt(p_eng uuid, p_start timestamptz, p_status text, p_source text default 'candidate_voice')
returns uuid language sql as $$
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (p_eng, p_start, p_start + interval '15 minutes', screening_v2.phone_ist_date(p_start), p_status, p_source,
          p_start - interval '1 day',
          case when p_status in ('missed', 'cancelled', 'fulfilled') then p_start + interval '15 minutes'
               else p_start - interval '1 day' end)
  returning id;
$$;

-- One of our built call-back line numbers ('+91' '80' and eight digits; never a candidate's).
create function _mi.to_num(p_n integer) returns text language sql immutable as $$
  select '+91' || '80' || lpad(p_n::text, 8, '0');
$$;

-- ═════════════════════════════════════════════════════════════════════
-- Setup (persists for the whole file, undone by the final rollback): our own role; the halt clear and
-- no armed test gate; WhatsApp, booking and routing lanes off; three caller lines; the dial rules at
-- their defaults; every waiting engagement this file did not make parked. A failure here stops the file.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  v_role uuid;
  v_req  screening_v2.consent_type[];
begin
  insert into screening_v2.roles (title) values ('m064i phone screening role') returning id into v_role;
  select required_consents into v_req from screening_v2.consent_templates
   where is_active order by updated_at desc, id desc limit 1;
  if v_req is null or cardinality(v_req) < 1 then
    raise exception 'm064_indep fixture: no active consent template with required consents';
  end if;
  insert into _mi.cfg values ('role', v_role::text), ('required', v_req::text);

  insert into screening_v2.phone_control (control_key) values ('default') on conflict (control_key) do nothing;
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null
   where control_key = 'default';
  update screening_v2.phone_test_gates set consumed_at = now() where consumed_at is null;
  update screening_v2.whatsapp_control
     set warm_on = false, cold_on = false, tests_on = false, tap_on = false, book_on = false
   where control_key = 'default';
  update screening_v2.phone_routing_control set cold_on = false, warm_on = false where control_key = 'default';
  insert into screening_v2.phone_caller_lines (id, label, number_sha256, livekit_trunk_id, state, rented_on, retired_at, released_at)
  values (md5('m064i:line:act')::uuid, '4101', md5('m064i-line-act') || md5('m064i-line-act'), 'ST_m064i_act', 'active',  date '2032-02-25', null, null),
         (md5('m064i:line:ret')::uuid, '4102', md5('m064i-line-ret') || md5('m064i-line-ret'), 'ST_m064i_act', 'retired', date '2032-01-25', '2032-02-25T00:00:00Z', null),
         (md5('m064i:line:rel')::uuid, '4103', md5('m064i-line-rel') || md5('m064i-line-rel'), 'ST_m064i_rel', 'released', date '2031-12-25', '2032-01-25T00:00:00Z', '2032-02-01T00:00:00Z');
  -- The call-back line's own numbers (built; never a real line): 6101 active, 6102 retired, 6103 released.
  insert into screening_v2.phone_caller_lines (id, label, number_sha256, livekit_trunk_id, state, rented_on, retired_at, released_at)
  values (md5('m064i:line:cb1')::uuid, '6101', screening_v2.sha256_hex(_mi.to_num(1)), 'ST_m064i_cb1', 'active',   date '2032-02-25', null, null),
         (md5('m064i:line:cb2')::uuid, '6102', screening_v2.sha256_hex(_mi.to_num(2)), 'ST_m064i_cb2', 'retired',  date '2032-01-25', '2032-02-25T00:00:00Z', null),
         (md5('m064i:line:cb3')::uuid, '6103', screening_v2.sha256_hex(_mi.to_num(3)), 'ST_m064i_cb3', 'released', date '2031-12-25', '2032-01-25T00:00:00Z', '2032-02-01T00:00:00Z');
  perform _mi.rules(0, 18, 13, false);
  perform _mi.quiet_others();
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- F. Fixture sanity (design-attack-v3 S10: the fixtures the later blocks rely on really are dialable).
-- ═════════════════════════════════════════════════════════════════════
select _mi.crit('F', 'fixture sanity', $c$
declare e uuid;
begin
  perform _mi.ok('F-01: the pinned IST days (D-30..D+60) carry no attempt from another suite',
    not exists (select 1 from screening_v2.phone_call_attempts
                 where ist_date between date '2032-03-10' - 30 and date '2032-03-10' + 60));
  perform _mi.ok('F-02: D 11:00 IST is inside the calling window, 08:59 and 21:00 are not',
    screening_v2.phone_ist_window_open(_mi.ist(0, 11, 0))
    and not screening_v2.phone_ist_window_open(_mi.ist(0, 8, 59))
    and not screening_v2.phone_ist_window_open(_mi.ist(0, 21, 0)));
  perform _mi.ok('F-03: tomorrow''s opening is D+1 09:00 IST',
    screening_v2.phone_next_window_open(((date '2032-03-10' + 1)::timestamp) at time zone 'Asia/Kolkata')
      = _mi.ist(1, 9, 0));
  e := _mi.mk('f-base');
  perform _mi.ok('F-04: a base fixture row is dialable, routed ok and passes the WhatsApp gate',
    screening_v2.phone_due_row_dialable(e, _mi.ist(0, 11, 0))
    and screening_v2.phone_route_verdict(e, 'initial', _mi.ist(0, 11, 0)) = 'ok'
    and screening_v2.phone_whatsapp_gate(e, 'initial', _mi.ist(0, 11, 0)) = 'ok');
  perform _mi.ok('F-05: admission admits the base fixture row', _mi.admit(e, _mi.ist(0, 11, 0)) = 'ok',
    _mi.admit(e, _mi.ist(0, 11, 0)));
  perform _mi.ok('F-06: list_phone_due lists the base fixture row at D 11:00', _mi.listed(e, _mi.ist(0, 11, 0)));
  perform _mi.ok('F-07: the halt is clear and no test gate is armed (inside this transaction)',
    not coalesce((screening_v2.phone_due_gate(_mi.ist(0, 11, 0)) -> 'admission' ->> 'halted')::boolean, true));
end
$c$);

select _mi.crit('F-0250', 'the 0250 dial rules start at the defaults', $c$
begin
  perform _mi.ok('F-08: the dial rules start at the defaults (slot off, limit 0, ring 18, talk 13)',
    screening_v2.phone_retry_slot_on() = false and screening_v2.phone_max_rejections_per_cycle() = 0
    and screening_v2.phone_reject_ring_seconds() = 18 and screening_v2.phone_reject_talk_seconds() = 13);
end
$c$);

-- ═════════════════════════════════════════════════════════════════════
-- S. Schema (AC-S1, AC-A11); nothing in the new tables can hold a number.
-- ═════════════════════════════════════════════════════════════════════
select _mi.crit('AC-S1', 'grants, RLS, knob CHECKs, knob functions, caller_valid', $c$
declare
  v_t text;
begin
  foreach v_t in array array['phone_caller_lines','phone_dial_rules','phone_inbound_calls'] loop
    perform _mi.ok('S-01: anon and authenticated hold no privilege on ' || v_t,
      not has_table_privilege('anon', 'screening_v2.' || v_t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      and not has_table_privilege('authenticated', 'screening_v2.' || v_t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'));
    perform _mi.ok('S-02: RLS is enabled on ' || v_t,
      (select relrowsecurity from pg_class where oid = ('screening_v2.' || v_t)::regclass));
  end loop;
  perform _mi.ok('S-03: service_role on phone_caller_lines is exactly SELECT, INSERT, UPDATE',
    has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'SELECT')
    and has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'INSERT')
    and has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'UPDATE')
    and not has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'DELETE')
    and not has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'TRUNCATE'));
  perform _mi.ok('S-04: service_role on phone_inbound_calls is exactly SELECT, INSERT, UPDATE',
    has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'SELECT')
    and has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'INSERT')
    and has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'UPDATE')
    and not has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'DELETE')
    and not has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'TRUNCATE'));
  perform _mi.ok('S-05: service_role on phone_dial_rules is exactly SELECT, UPDATE',
    has_table_privilege('service_role', 'screening_v2.phone_dial_rules', 'SELECT')
    and has_table_privilege('service_role', 'screening_v2.phone_dial_rules', 'UPDATE')
    and not has_table_privilege('service_role', 'screening_v2.phone_dial_rules', 'INSERT')
    and not has_table_privilege('service_role', 'screening_v2.phone_dial_rules', 'DELETE')
    and not has_table_privilege('service_role', 'screening_v2.phone_dial_rules', 'TRUNCATE'));
  perform _mi.ok('S-06: phone_inbound_calls.caller_valid is boolean not null default false',
    exists (select 1 from information_schema.columns
             where table_schema = 'screening_v2' and table_name = 'phone_inbound_calls'
               and column_name = 'caller_valid' and data_type = 'boolean' and is_nullable = 'NO'
               and column_default = 'false'));
  perform _mi.ok('S-07: reject_limit 1 fails',
    _mi.probe('update screening_v2.phone_dial_rules set reject_limit = 1 where id') <> 'ok');
  perform _mi.ok('S-08: reject_limit 3 fails',
    _mi.probe('update screening_v2.phone_dial_rules set reject_limit = 3 where id') <> 'ok');
  perform _mi.ok('S-09: reject_limit 0 and 2 pass',
    _mi.probe('update screening_v2.phone_dial_rules set reject_limit = 0 where id') = 'ok'
    and _mi.probe('update screening_v2.phone_dial_rules set reject_limit = 2 where id') = 'ok');
  perform _mi.ok('S-10: ring 0 and 61 fail, 1 and 60 pass',
    _mi.probe('update screening_v2.phone_dial_rules set reject_ring_seconds = 0 where id') <> 'ok'
    and _mi.probe('update screening_v2.phone_dial_rules set reject_ring_seconds = 61 where id') <> 'ok'
    and _mi.probe('update screening_v2.phone_dial_rules set reject_ring_seconds = 1 where id') = 'ok'
    and _mi.probe('update screening_v2.phone_dial_rules set reject_ring_seconds = 60 where id') = 'ok');
  perform _mi.ok('S-11: talk 0 and 61 fail, 1 and 60 pass',
    _mi.probe('update screening_v2.phone_dial_rules set reject_talk_seconds = 0 where id') <> 'ok'
    and _mi.probe('update screening_v2.phone_dial_rules set reject_talk_seconds = 61 where id') <> 'ok'
    and _mi.probe('update screening_v2.phone_dial_rules set reject_talk_seconds = 1 where id') = 'ok'
    and _mi.probe('update screening_v2.phone_dial_rules set reject_talk_seconds = 60 where id') = 'ok');
  perform _mi.ok('S-12: a second dial rules row is refused',
    _mi.probe('insert into screening_v2.phone_dial_rules (id) values (false)') <> 'ok');
  perform _mi.rules(2, 31, 29, true);
  perform _mi.ok('S-13: the knob functions return the row''s values (true, 2, 31, 29)',
    screening_v2.phone_retry_slot_on() and screening_v2.phone_max_rejections_per_cycle() = 2
    and screening_v2.phone_reject_ring_seconds() = 31 and screening_v2.phone_reject_talk_seconds() = 29);
  perform _mi.ok('S-14: phone_callback_ttl_minutes is 10', screening_v2.phone_callback_ttl_minutes() = 10);
  delete from screening_v2.phone_dial_rules;
  perform _mi.ok('S-15: with the rules row missing the knobs read false, 0, 18, 13',
    screening_v2.phone_retry_slot_on() = false and screening_v2.phone_max_rejections_per_cycle() = 0
    and screening_v2.phone_reject_ring_seconds() = 18 and screening_v2.phone_reject_talk_seconds() = 13);
end
$c$);

select _mi.crit('X-NONUMBER', 'no column of the new tables can hold a number', $c$
declare
  v_cols text[];
  v_num  constant text := _mi.num(99999);
  v_ins  constant text := 'insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, step, key_pressed, outcome, '
        || 'caller_sha256, matched_engagement_id, created_at, updated_at) values (%L, %L, %L, %L, %L, %L, %L::uuid, now(), now())';
begin
  select array_agg(column_name::text order by column_name) into v_cols
    from information_schema.columns where table_schema = 'screening_v2' and table_name = 'phone_inbound_calls';
  perform _mi.ok('S-16: phone_inbound_calls has exactly the designed columns, 18 plus the 8 of 0256 (no place for From or To)',
    v_cols = (select array_agg(x order by x) from unnest(array[
      'id','plivo_call_uuid','caller_line_id','greeting','caller_sha256','caller_valid','matched_candidate_id',
      'matched_engagement_id','step','key_pressed','outcome','callback_at','callback_engagement_id',
      'identifiers_cleared_at','ended_at','bill_seconds','created_at','updated_at',
      -- 0256 (a candidate calls in)
      'route','inbound_attempt_id','inbound_session_id','barrier_started_at','barrier_passed_at','greeted_at',
      'bot_fallback','inbound_agent_snapshot']) x), v_cols::text);
  select array_agg(column_name::text order by column_name) into v_cols
    from information_schema.columns where table_schema = 'screening_v2' and table_name = 'phone_caller_lines';
  perform _mi.ok('S-17: phone_caller_lines has exactly the 11 designed columns (a digest and a 4-digit label)',
    v_cols = (select array_agg(x order by x) from unnest(array[
      'id','label','number_sha256','livekit_trunk_id','state','rented_on','renews_on','retired_at','released_at',
      'created_at','updated_at']) x), v_cols::text);
  perform _mi.ok('S-18: the plain row the S-19..S-24 probes vary is itself accepted (the probes are meaningful)',
    _mi.probe(format(v_ins, md5('s15')::uuid::text, 'open', 'greeted', null, null, null, null)) = 'ok',
    _mi.probe(format(v_ins, md5('s15')::uuid::text, 'open', 'greeted', null, null, null, null)));
  perform _mi.ok('S-19: a number in plivo_call_uuid is refused',
    _mi.probe(format(v_ins, v_num, 'open', 'greeted', null, null, null, null)) <> 'ok');
  perform _mi.ok('S-20: a number in greeting is refused',
    _mi.probe(format(v_ins, md5('s10')::uuid::text, v_num, 'greeted', null, null, null, null)) <> 'ok');
  perform _mi.ok('S-21: a number in step is refused',
    _mi.probe(format(v_ins, md5('s11')::uuid::text, 'open', v_num, null, null, null, null)) <> 'ok');
  perform _mi.ok('S-22: a number in key_pressed is refused',
    _mi.probe(format(v_ins, md5('s12')::uuid::text, 'open', 'done', v_num, 'no_key', null, null)) <> 'ok');
  perform _mi.ok('S-23: a number in outcome is refused',
    _mi.probe(format(v_ins, md5('s13')::uuid::text, 'open', 'done', null, v_num, null, null)) <> 'ok');
  perform _mi.ok('S-24: a number in caller_sha256 is refused',
    _mi.probe(format(v_ins, md5('s14')::uuid::text, 'open', 'greeted', null, null, v_num, null)) <> 'ok');
  perform _mi.ok('S-25: a number as a caller line label is refused',
    _mi.probe(format('insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, rented_on) values (%L, %L, %L, date %L)',
      v_num, md5('s15') || md5('s15'), 'ST_m064i15', '2032-03-01')) <> 'ok');
end
$c$);

select _mi.crit('AC-A11', 'caller line constraints', $c$
begin
  insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, state, rented_on)
  values ('5101', md5('m064i-s-a') || md5('m064i-s-a'), 'ST_m064i_s', 'active', date '2032-03-01');
  perform _mi.ok('S-26: the valid line the S-28..S-31 probes vary is itself accepted',
    _mi.probe($q$insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, rented_on)
                 values ('5103', md5('m064i-s-c') || md5('m064i-s-c'), 'ST_m064i_c', date '2032-03-01')$q$) = 'ok');
  perform _mi.ok('S-27: two ACTIVE lines on one trunk fail (AC-A11)',
    _mi.probe($q$insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, state, rented_on)
                 values ('5102', md5('m064i-s-b') || md5('m064i-s-b'), 'ST_m064i_s', 'active', date '2032-03-01')$q$) <> 'ok');
  perform _mi.ok('S-28: an active and a retired line share a trunk (AC-A11)',
    _mi.probe($q$insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, state, rented_on, retired_at)
                 values ('5102', md5('m064i-s-b') || md5('m064i-s-b'), 'ST_m064i_s', 'retired', date '2032-03-01', now())$q$) = 'ok');
  perform _mi.ok('S-29: label 762 (three digits) fails (AC-A11)',
    _mi.probe($q$insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, rented_on)
                 values ('762', md5('m064i-s-c') || md5('m064i-s-c'), 'ST_m064i_c', date '2032-03-01')$q$) <> 'ok');
  perform _mi.ok('S-30: label 51010 (five digits) fails',
    _mi.probe($q$insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, rented_on)
                 values ('51010', md5('m064i-s-c') || md5('m064i-s-c'), 'ST_m064i_c', date '2032-03-01')$q$) <> 'ok');
  perform _mi.ok('S-31: a non-hex digest fails (AC-A11)',
    _mi.probe($q$insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, rented_on)
                 values ('5103', repeat('q', 64), 'ST_m064i_c', date '2032-03-01')$q$) <> 'ok');
  perform _mi.ok('S-32: retired with a null retired_at fails (AC-A11)',
    _mi.probe($q$insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, state, rented_on)
                 values ('5103', md5('m064i-s-c') || md5('m064i-s-c'), 'ST_m064i_c', 'retired', date '2032-03-01')$q$) <> 'ok');
end
$c$);

-- ═════════════════════════════════════════════════════════════════════
-- A. stamp_phone_attempt_dial (AC-A9), requested_by (AC-A10), stamped then reclaimed (AC-A15).
-- ═════════════════════════════════════════════════════════════════════
select _mi.crit('AC-A9', 'stamp_phone_attempt_dial', $c$
declare
  t   constant timestamptz := _mi.ist(0, 12, 0);
  att uuid;
  img jsonb;
  s   text;
begin
  att := _mi.live(_mi.mk('a-act'), t);
  img := to_jsonb(_mi.a(att)) - 'dial_started_at' - 'caller_line_id' - 'requested_by';
  s := screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), md5('m064i:line:act')::uuid, t + interval '2 seconds');
  perform _mi.ok('A-01: an active line stamps dial_started_at = p_now and caller_line_id = the line (AC-A9)',
    s = 'stamped' and (_mi.a(att)).dial_started_at = t + interval '2 seconds'
    and (_mi.a(att)).caller_line_id = md5('m064i:line:act')::uuid and (_mi.a(att)).requested_by is null, s);
  perform _mi.ok('A-02: the stamp changes no other attempt column',
    to_jsonb(_mi.a(att)) - 'dial_started_at' - 'caller_line_id' - 'requested_by' = img);
  s := screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), md5('m064i:line:ret')::uuid, t + interval '9 seconds');
  perform _mi.ok('A-03: a second stamp is fenced and changes nothing (AC-A9)',
    s = 'fenced' and (_mi.a(att)).dial_started_at = t + interval '2 seconds'
    and (_mi.a(att)).caller_line_id = md5('m064i:line:act')::uuid, s);

  att := _mi.live(_mi.mk('a-ret'), t);
  s := screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), md5('m064i:line:ret')::uuid, t);
  perform _mi.ok('A-04: a retired line stamps with caller_line_id null (AC-A9)',
    s = 'stamped' and (_mi.a(att)).caller_line_id is null and (_mi.a(att)).dial_started_at = t, s);
  att := _mi.live(_mi.mk('a-rel'), t);
  s := screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), md5('m064i:line:rel')::uuid, t);
  perform _mi.ok('A-05: a released line stamps with caller_line_id null',
    s = 'stamped' and (_mi.a(att)).caller_line_id is null, s);
  att := _mi.live(_mi.mk('a-unk'), t);
  s := screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), md5('m064i:line:nope')::uuid, t);
  perform _mi.ok('A-06: an unknown line stamps with caller_line_id null (AC-A9)',
    s = 'stamped' and (_mi.a(att)).caller_line_id is null, s);

  att := _mi.live(_mi.mk('a-tok'), t);
  perform _mi.ok('A-07: a wrong lease token is fenced and writes nothing (AC-A9)',
    screening_v2.stamp_phone_attempt_dial(att, md5('m064i:wrong-token')::uuid, null, t) = 'fenced'
    and (_mi.a(att)).dial_started_at is null);
  perform _mi.ok('A-08: a lease that expires exactly at p_now is fenced (AC-A9)',
    screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, (_mi.a(att)).lease_expires_at) = 'fenced'
    and (_mi.a(att)).dial_started_at is null);
  perform _mi.ok('A-09: one second before the lease expires it is stamped',
    screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, (_mi.a(att)).lease_expires_at - interval '1 second') = 'stamped');

  att := _mi.live(_mi.mk('a-end'), t);
  update screening_v2.phone_call_attempts
     set state = 'ended', outcome_class = 'no_answer', ended_at = t + interval '30 seconds',
         lease_token = null, lease_owner = null, lease_expires_at = null
   where id = att;
  perform _mi.ok('A-10: an ended attempt is fenced (AC-A9)',
    screening_v2.stamp_phone_attempt_dial(att, md5('m064i:tok:' || _mi.eng('a-end')::text || ':1')::uuid, null,
                                          t + interval '31 seconds') = 'fenced'
    and (_mi.a(att)).dial_started_at is null);
  perform _mi.ok('A-11: an unknown attempt is fenced',
    screening_v2.stamp_phone_attempt_dial(md5('m064i:no-attempt')::uuid, md5('m064i:tok:x')::uuid, null, t) = 'fenced');

  att := _mi.live(_mi.mk('a-inv'), t);
  perform _mi.ok('A-12: null attempt, null token, null / infinite / -infinite now answer invalid and write nothing (AC-A9)',
    screening_v2.stamp_phone_attempt_dial(null, _mi.tok(att), null, t) = 'invalid'
    and screening_v2.stamp_phone_attempt_dial(att, null, null, t) = 'invalid'
    and screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, null) = 'invalid'
    and screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, 'infinity') = 'invalid'
    and screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, '-infinity') = 'invalid'
    and (_mi.a(att)).dial_started_at is null);
end
$c$);

select _mi.crit('AC-A10', 'requested_by', $c$
declare
  t constant timestamptz := _mi.ist(0, 13, 0);
  e uuid;
  v text;
begin
  e := _mi.mk('a-cb959'); perform _mi.cbstamp('a-cb959', e, t - interval '9 minutes 59 seconds');
  v := _mi.req(e, t);
  perform _mi.ok('A-13: a press-1 stamp 9:59 before the attempt gives requested_by callback (AC-A10)', v = 'callback', v);
  e := _mi.mk('a-cb10'); perform _mi.cbstamp('a-cb10', e, t - interval '10 minutes');
  v := _mi.req(e, t);
  perform _mi.ok('A-14: a press-1 stamp exactly 10 minutes before the attempt is outside the window (callback_at > created_at - 10 min, §2) and gives null', v = '<null>', v);
  e := _mi.mk('a-cb1001'); perform _mi.cbstamp('a-cb1001', e, t - interval '10 minutes 1 second');
  v := _mi.req(e, t);
  perform _mi.ok('A-15: a press-1 stamp 10:01 before the attempt gives null', v = '<null>', v);
  e := _mi.mk('a-cb11'); perform _mi.cbstamp('a-cb11', e, t - interval '11 minutes');
  v := _mi.req(e, t);
  perform _mi.ok('A-16: a press-1 stamp 11 minutes before gives null (AC-A10)', v = '<null>', v);
  e := _mi.mk('a-cbsoon'); perform _mi.cbstamp('a-cbsoon', e, t - interval '2 minutes', 'soon');
  v := _mi.req(e, t);
  perform _mi.ok('A-17: a press 1 that was not stamped gives null', v = '<null>', v);
  e := _mi.mk('a-cbbetween'); perform _mi.cbstamp('a-cbbetween', e, t - interval '6 minutes');
  perform _mi.att(e, t - interval '3 minutes', 'ended', 'no_answer');
  v := _mi.req(e, t);
  perform _mi.ok('A-18: a counted attempt between the stamp and the attempt gives null (AC-A10)', v = '<null>', v);
  e := _mi.mk('a-cbinfra'); perform _mi.cbstamp('a-cbinfra', e, t - interval '6 minutes');
  perform _mi.att(e, t - interval '3 minutes', 'abandoned', null, 'initial', 'infra_deferred');
  v := _mi.req(e, t);
  perform _mi.ok('A-19: only an infra_deferred attempt between: still callback (AC-A10)', v = 'callback', v);
  e := _mi.mk('a-cbother'); perform _mi.cbstamp('a-cbother', _mi.mk('a-cbother-2'), t - interval '2 minutes');
  v := _mi.req(e, t);
  perform _mi.ok('A-20: another engagement''s press-1 stamp gives null', v = '<null>', v);
  e := _mi.mk('a-tap'); perform _mi.tapstamp(e, t - interval '3 minutes');
  v := _mi.req(e, t);
  perform _mi.ok('A-21: an honoured WhatsApp tap gives wa_tap, with the tap switch off (AC-A10)', v = 'wa_tap', v);
  e := _mi.mk('a-both'); perform _mi.tapstamp(e, t - interval '1 minute');
  perform _mi.cbstamp('a-both', e, t - interval '4 minutes');
  v := _mi.req(e, t);
  perform _mi.ok('A-22: an honoured press-1 stamp and an honoured tap: callback wins', v = 'callback', v);
end
$c$);

select _mi.crit('AC-A15', 'stamped, reclaimed: dial_started_at kept, no rejection', $c$
declare
  t   constant timestamptz := _mi.ist(0, 13, 30);
  e   uuid := _mi.mk('a-reclaim');
  att uuid;
  r   jsonb;
begin
  perform _mi.rules(2, 7, 4, false);
  att := _mi.dial(e, t, true);
  perform screening_v2.reclaim_phone_attempt_leases(200, t + interval '16 minutes');
  perform _mi.ok('A-23: a reclaimed stamped attempt keeps dial_started_at (AC-A15)',
    (_mi.a(att)).state = 'abandoned' and (_mi.a(att)).dial_started_at = t + interval '1 second',
    to_jsonb(_mi.a(att))::text);
  r := _mi.ev(att, 'call.busy', t + interval '16 minutes 1 second');
  perform _mi.ok('A-24: a busy after the reclaim records no rejection (AC-A15)',
    (_mi.a(att)).rejection is null, r::text);
  perform _mi.ok('A-25: a reclaimed attempt leaves the engagement without a rejected_twice close',
    (_mi.e(e)).state_reason is distinct from 'rejected_twice');
end
$c$);

-- ═════════════════════════════════════════════════════════════════════
-- C1. Re-dial slot (0251): AC-C1..C7, C9, C13 (SQL part), AC-N1, T3f, and WhatsApp-booked calls.
-- ═════════════════════════════════════════════════════════════════════
-- The ids the unmodified 0186 body returns, in order.
create function _mi.due0(p_now timestamptz, p_limit integer default 200, p_only uuid default null,
                         p_exclude boolean default false)
returns uuid[] language sql stable as $$
  select coalesce(array_agg(d.id order by d.ord), '{}')
    from _mi.due_0186(p_now, p_limit, 120, p_only, p_exclude) with ordinality as d(
           id, state, candidate_id, role_id, session_id, next_eligible_at, no_answer_attempts, updated_at, ord);
$$;

-- phone_due_any with every other waiting row parked (always undone).
create function _mi.any_alone(p_keep uuid[], p_now timestamptz) returns boolean language plpgsql as $$
declare v boolean;
begin
  begin
    perform _mi.quiet_except(p_keep);
    v := screening_v2.phone_due_any(p_now, 120, false);
    raise exception using errcode = 'MI004', message = coalesce(v::text, 'null');
  exception when sqlstate 'MI004' then
    return case sqlerrm when 'true' then true when 'false' then false end;
  end;
end;
$$;

-- One fixture row of a named shape, as of D (IST). Answers the engagement id.
--   first          eligible, never dialled
--   redial         eligible, one counted attempt on D-1 (no_answer)
--   sameday        eligible/same_day_retry_due, attempts D-1 and D 09:00:30
--   callnow_today  redial with state_reason call_now written D 09:01
--   callnow_old    redial with state_reason call_now written D-1 12:00
--   infra_only     eligible, its only earlier attempt is an infra_deferred abandon on D-1
--   infra_today    redial plus an infra_deferred abandon today
--   owed           redial whose D-1 15:00 appointment was missed (no dial since its start: callback owed)
--   appt_live      redial (eligible) with a scheduled appointment D 15:00
--   scheduled      scheduled, appointment D 09:00 (candidate_voice), attempt D-1
--   wabook         scheduled, appointment D 09:00 (candidate_whatsapp), attempt D-1
--   reconnecting   reconnecting, written D 08:00, attempt D-1
--   future         redial with next_eligible_at D 13:00
--   awaiting       awaiting_retry, attempt D-1
--   terminal       cancelled, attempt D-1
create function _mi.shape(p_tag text, p_shape text) returns uuid language plpgsql as $$
declare e uuid;
begin
  if p_shape in ('scheduled', 'wabook') then
    e := _mi.mk(p_tag, 'scheduled', null, null, null, 'resume_parsing', 'enabled', _mi.ist(0, 9, 0), 'appointment');
    perform _mi.att(e, _mi.ist(-1, 11, 0));
    update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
    perform _mi.appt(e, _mi.ist(0, 9, 0), 'scheduled',
                     case p_shape when 'wabook' then 'candidate_whatsapp' else 'candidate_voice' end);
    return e;
  elsif p_shape = 'reconnecting' then
    e := _mi.mk(p_tag, 'reconnecting', _mi.ist(0, 8, 0));
    perform _mi.att(e, _mi.ist(-1, 11, 0));
    return e;
  elsif p_shape = 'awaiting' then
    e := _mi.mk(p_tag, 'awaiting_retry', null, null, null, 'resume_parsing', 'enabled', null, 'no_answer');
    perform _mi.att(e, _mi.ist(-1, 11, 0));
    update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
    return e;
  elsif p_shape = 'terminal' then
    e := _mi.mk(p_tag, 'cancelled', null, null, null, 'resume_parsing', 'enabled', null, 'test');
    perform _mi.att(e, _mi.ist(-1, 11, 0));
    return e;
  end if;
  e := _mi.mk(p_tag);
  if p_shape = 'first' then
    return e;
  elsif p_shape = 'infra_only' then
    perform _mi.att(e, _mi.ist(-1, 11, 0), 'abandoned', null, 'initial', 'infra_deferred');
    return e;
  end if;
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
  if p_shape = 'redial' then
    null;
  elsif p_shape = 'sameday' then
    perform _mi.att(e, _mi.ist(0, 9, 0, 30), 'ended', 'no_answer', 'no_answer_retry');
    update screening_v2.phone_engagements set no_answer_attempts = 2, state_reason = 'same_day_retry_due' where id = e;
  elsif p_shape = 'callnow_today' then
    update screening_v2.phone_engagements set state_reason = 'call_now', updated_at = _mi.ist(0, 9, 1) where id = e;
  elsif p_shape = 'callnow_old' then
    update screening_v2.phone_engagements set state_reason = 'call_now', updated_at = _mi.ist(-1, 12, 0) where id = e;
  elsif p_shape = 'infra_today' then
    perform _mi.att(e, _mi.ist(0, 9, 0, 20), 'abandoned', null, 'no_answer_retry', 'infra_deferred');
  elsif p_shape = 'owed' then
    perform _mi.appt(e, _mi.ist(-1, 15, 0), 'missed');
  elsif p_shape = 'appt_live' then
    perform _mi.appt(e, _mi.ist(0, 15, 0), 'scheduled');
  elsif p_shape = 'future' then
    update screening_v2.phone_engagements set next_eligible_at = _mi.ist(0, 13, 0) where id = e;
  else
    raise exception 'm064_indep fixture: unknown shape %', p_shape;
  end if;
  return e;
end;
$$;

-- The shapes the AC-C1 fixture mixes (36 rows, three of each of twelve shapes).
create function _mi.mixed36() returns uuid[] language plpgsql as $$
declare v uuid[] := '{}'; s text; i integer;
begin
  for i in 1..3 loop
    foreach s in array array['first','redial','sameday','callnow_today','callnow_old','infra_only','infra_today',
                             'owed','appt_live','scheduled','wabook','reconnecting','future','awaiting'] loop
      v := v || _mi.shape('c1-' || s || '-' || i, s);
    end loop;
  end loop;
  return v;
end;
$$;

select _mi.crit('AC-C1', 'slot off: list_phone_due equals the 0186 body (ids and order), AC-N1', $c$
declare
  v_ids uuid[];
  t     timestamptz;
  l     integer;
  v_x   boolean;
begin
  v_ids := _mi.mixed36();
  perform _mi.ok('C1-01: the AC-C1 fixture has at least 30 rows and the 0186 copy lists at least 20 of them at 11:00',
    cardinality(v_ids) >= 30 and cardinality(_mi.due0(_mi.ist(0, 11, 0))) >= 20,
    cardinality(_mi.due0(_mi.ist(0, 11, 0)))::text);
  foreach t in array array[_mi.ist(0, 9, 5), _mi.ist(0, 9, 59, 59), _mi.ist(0, 12, 0), _mi.ist(0, 14, 0),
                           _mi.ist(0, 19, 59), _mi.ist(0, 20, 59, 59), _mi.ist(1, 9, 0), _mi.ist(-1, 23, 0)] loop
    foreach l in array array[200, 7, 2, 1] loop
      foreach v_x in array array[false, true] loop
        perform _mi.ok(format('C1-02: slot off, %s, limit %s, exclude_phone_parsing %s: same ids, same order (AC-C1)',
                              to_char(t at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI:SS'), l, v_x),
          _mi.due(t, l, null, v_x) = _mi.due0(t, l, null, v_x),
          format('new %s / 0186 %s', _mi.due(t, l, null, v_x), _mi.due0(t, l, null, v_x)));
      end loop;
    end loop;
  end loop;
  perform _mi.ok('C1-03: slot off, the single-engagement read equals the 0186 body for every fixture row',
    not exists (select 1 from unnest(v_ids) e
                 where _mi.due(_mi.ist(0, 9, 5), 200, e) is distinct from _mi.due0(_mi.ist(0, 9, 5), 200, e)));
  perform _mi.ok('C1-04: slot off, phone_due_any equals the 0186 body''s non-emptiness at 09:05',
    screening_v2.phone_due_any(_mi.ist(0, 9, 5), 120, false) = (cardinality(_mi.due0(_mi.ist(0, 9, 5), 2)) > 0));
  -- With the switch on but every row reached after its slot, the result is the 0186 body's again.
  perform _mi.slot(true);
  perform _mi.ok('C1-05: slot on at 20:00 (every slot passed): same ids and order as the 0186 body',
    _mi.due(_mi.ist(0, 20, 0)) = _mi.due0(_mi.ist(0, 20, 0)));
  perform _mi.ok('C1-06: slot on at 09:05: the read is the 0186 body''s rows minus the held ones, order kept',
    _mi.due(_mi.ist(0, 9, 5)) = (select coalesce(array_agg(x order by o), '{}')
                                   from unnest(_mi.due0(_mi.ist(0, 9, 5))) with ordinality u(x, o)
                                  where not screening_v2.phone_retry_slot_holds(x, _mi.ist(0, 9, 5))),
    format('new %s / 0186 %s', _mi.due(_mi.ist(0, 9, 5)), _mi.due0(_mi.ist(0, 9, 5))));
  perform _mi.ok('C1-07: slot on at 09:05 holds exactly the redial and callnow_old and infra_today and future rows that are due',
    (select array_agg(t2.tag order by t2.tag) from _mi.fx t2
      where t2.tag like 'c1-%' and screening_v2.phone_retry_slot_holds(t2.eng, _mi.ist(0, 9, 5)))
    = (select array_agg(t3.tag order by t3.tag) from _mi.fx t3
        where t3.tag ~ '^c1-(redial|callnow_old|infra_today|future)-'),
    (select string_agg(t2.tag, ',' order by t2.tag) from _mi.fx t2
      where t2.tag like 'c1-%' and screening_v2.phone_retry_slot_holds(t2.eng, _mi.ist(0, 9, 5))));
end
$c$);

select _mi.crit('AC-C2', 'the slot is inside 10:00-19:59 IST, stable within a day, differs across days', $c$
declare
  v_out   integer;
  v_frac  integer;
  v_unst  integer;
  v_same  integer;
  v_form  integer;
begin
  create temp table _mi_c2 on commit drop as
    select md5('m064i:c2:' || g)::uuid as id, (g % 400) - 200 as d
      from generate_series(1, 10000) g;
  select count(*) filter (where s < ((date '2032-03-10' + d) + time '10:00') at time zone 'Asia/Kolkata'
                            or s > ((date '2032-03-10' + d) + time '19:59') at time zone 'Asia/Kolkata'),
         count(*) filter (where extract(second from s) <> 0)
    into v_out, v_frac
    from (select d, screening_v2.phone_retry_slot_at(id, _mi.ist(d, 12, 0)) s from _mi_c2) q;
  perform _mi.ok('C2-01: 10,000 built (engagement, IST day) pairs: every slot is within 10:00-19:59 IST of that day (AC-C2)',
    v_out = 0, v_out::text);
  perform _mi.ok('C2-02: every slot falls on a whole minute', v_frac = 0, v_frac::text);
  select count(*) into v_unst from _mi_c2
   where screening_v2.phone_retry_slot_at(id, _mi.ist(d, 0, 0, 0)) <> screening_v2.phone_retry_slot_at(id, _mi.ist(d, 23, 59, 59.999))
      or screening_v2.phone_retry_slot_at(id, _mi.ist(d, 9, 0)) <> screening_v2.phone_retry_slot_at(id, _mi.ist(d, 20, 59));
  perform _mi.ok('C2-03: the slot is the same at 00:00:00, 09:00, 20:59 and 23:59:59.999 IST of one day (AC-C2)',
    v_unst = 0, v_unst::text);
  select count(*) into v_same from _mi_c2
   where screening_v2.phone_retry_slot_at(id, _mi.ist(d + 1, 12, 0)) - interval '1 day'
         = screening_v2.phone_retry_slot_at(id, _mi.ist(d, 12, 0));
  perform _mi.ok('C2-04: the slot differs from the next day''s (time of day) for at least 99% of 10,000 pairs (AC-C2)',
    v_same <= 100, v_same::text);
  select count(*) into v_form from _mi_c2
   where screening_v2.phone_retry_slot_at(id, _mi.ist(d, 15, 0))
         <> ((date '2032-03-10' + d) + time '10:00') at time zone 'Asia/Kolkata'
            + make_interval(mins => (('x' || substr(screening_v2.sha256_hex(id::text || ':' || (date '2032-03-10' + d)::text), 1, 7))::bit(28)::integer % 600));
  perform _mi.ok('C2-05: the slot is exactly the designed digest of (engagement id, IST date) (§3.1)', v_form = 0, v_form::text);
  perform _mi.ok('C2-06: 23:59:59 IST of D-1 and 00:00 IST of D are keyed on different IST dates',
    (select count(*) from _mi_c2
      where screening_v2.phone_retry_slot_at(id, _mi.ist(-1, 23, 59, 59)) + interval '1 day'
            = screening_v2.phone_retry_slot_at(id, _mi.ist(0, 0, 0))) <= 100);
  perform _mi.ok('C2-07: the slot does not depend on the switch',
    (select bool_and(screening_v2.phone_retry_slot_at(id, _mi.ist(0, 12, 0)) is not null) from _mi_c2 where d = 0)
    and screening_v2.phone_retry_slot_on() = false);
end
$c$);

select _mi.crit('AC-C3', 'slot on: a re-dial is held before its slot and listed from it', $c$
declare
  e  uuid := _mi.shape('c3-redial', 'redial');
  s  timestamptz;
begin
  s := screening_v2.phone_retry_slot_at(e, _mi.ist(0, 12, 0));
  perform _mi.ok('C3-01: slot off, the re-dial is listed at 09:05 (the fixture is due and dialable)',
    _mi.listed(e, _mi.ist(0, 9, 5)) and screening_v2.phone_due_row_dialable(e, _mi.ist(0, 9, 5)));
  perform _mi.ok('C3-02: slot off, phone_retry_slot_holds is false', not screening_v2.phone_retry_slot_holds(e, _mi.ist(0, 9, 5)));
  perform _mi.ok('C3-03: slot off, 09:05: phone_due_any is true when it is the only due row (so C3-05 is meaningful)',
    _mi.any_alone(array[e], _mi.ist(0, 9, 5)) = true);
  perform _mi.slot(true);
  perform _mi.ok('C3-04: slot on, 09:05: the re-dial is not listed (AC-C3)', not _mi.listed(e, _mi.ist(0, 9, 5)));
  perform _mi.ok('C3-05: slot on, 09:05: phone_due_any is false when it is the only due row (AC-C3)',
    _mi.any_alone(array[e], _mi.ist(0, 9, 5)) = false);
  perform _mi.ok('C3-06: slot on, one second before the slot: not listed', not _mi.listed(e, s - interval '1 second'));
  perform _mi.ok('C3-07: slot on, exactly at the slot: listed (held only while p_now < slot)', _mi.listed(e, s));
  perform _mi.ok('C3-08: slot on, slot + 1 s: listed (AC-C3)', _mi.listed(e, s + interval '1 second'));
  perform _mi.ok('C3-09: slot on, 20:59:59: listed', _mi.listed(e, _mi.ist(0, 20, 59, 59)));
  perform _mi.ok('C3-10: slot on, the next day before that day''s slot: held again',
    not _mi.listed(e, screening_v2.phone_retry_slot_at(e, _mi.ist(1, 12, 0)) - interval '1 second'));
  perform _mi.ok('C3-11: slot on, 09:30 vs 20:30 (T3f shape): absent at 09:30, present at 20:30',
    not _mi.listed(e, _mi.ist(0, 9, 30)) and _mi.listed(e, _mi.ist(0, 20, 30)));
end
$c$);

select _mi.crit('AC-C4', 'slot on: the exempt rows are listed before 10:00', $c$
declare
  r  record;
  t  constant timestamptz := _mi.ist(0, 9, 5);
  on_l  boolean;
  off_l boolean;
  v_tag text;
begin
  for r in select * from (values ('first'), ('sameday'), ('callnow_today'), ('owed'), ('appt_live'),
                                 ('scheduled'), ('wabook'), ('reconnecting')) v(s) loop
    perform _mi.shape('c4-' || r.s, r.s);
  end loop;
  perform _mi.ok('C4-00: the owed fixture really is callback-owed',
    screening_v2.phone_engagement_callback_owed(_mi.eng('c4-owed')));
  perform _mi.slot(true);
  for r in select tag, eng from _mi.fx where tag like 'c4-%' order by tag loop
    perform _mi.ok('C4-01: slot on, 09:05: phone_retry_slot_holds is false for ' || r.tag || ' (AC-C4)',
      not screening_v2.phone_retry_slot_holds(r.eng, t));
    on_l := _mi.listed(r.eng, t);
    perform _mi.slot(false);
    off_l := _mi.listed(r.eng, t);
    perform _mi.slot(true);
    perform _mi.ok('C4-02: slot on and off list ' || r.tag || ' alike at 09:05 (AC-C4)', on_l = off_l,
      format('on %s off %s', on_l, off_l));
  end loop;
  foreach v_tag in array array['c4-first','c4-sameday','c4-callnow_today','c4-owed','c4-appt_live'] loop
    perform _mi.ok('C4-03: slot on, 09:05: ' || v_tag || ' is listed (AC-C4)', _mi.listed(_mi.eng(v_tag), t));
  end loop;
end
$c$);

select _mi.crit('AC-C4b', 'a call_now reason left from an earlier day is held like any re-dial', $c$
declare e uuid := _mi.shape('c4b', 'callnow_old');
begin
  perform _mi.slot(true);
  perform _mi.ok('C4b-01: call_now written yesterday: held and not listed at 09:05 (AC-C4b)',
    screening_v2.phone_retry_slot_holds(e, _mi.ist(0, 9, 5)) and not _mi.listed(e, _mi.ist(0, 9, 5)));
  update screening_v2.phone_engagements set updated_at = _mi.ist(0, 0, 0) where id = e;
  perform _mi.ok('C4b-02: the same row written at 00:00 IST today is exempt',
    not screening_v2.phone_retry_slot_holds(e, _mi.ist(0, 9, 5)));
  update screening_v2.phone_engagements set updated_at = _mi.ist(-1, 23, 59, 59) where id = e;
  perform _mi.ok('C4b-03: written at 23:59:59 IST yesterday: held',
    screening_v2.phone_retry_slot_holds(e, _mi.ist(0, 9, 5)));
end
$c$);

select _mi.crit('AC-C5', 'infra_deferred attempts do not count as an earlier-day dial', $c$
declare a uuid := _mi.shape('c5-only', 'infra_only'); b uuid := _mi.shape('c5-today', 'infra_today');
        c uuid := _mi.shape('c5-sameday', 'sameday');
begin
  perform _mi.slot(true);
  perform _mi.ok('C5-01: the only earlier-day attempt is infra_deferred: not held (AC-C5)',
    not screening_v2.phone_retry_slot_holds(a, _mi.ist(0, 9, 5)) and _mi.listed(a, _mi.ist(0, 9, 5)));
  perform _mi.ok('C5-02: a counted attempt yesterday plus an infra_deferred one today: held (today''s does not count)',
    screening_v2.phone_retry_slot_holds(b, _mi.ist(0, 9, 5)));
  perform _mi.ok('C5-03: a counted attempt yesterday plus a counted one today: not held (same-day second dial)',
    not screening_v2.phone_retry_slot_holds(c, _mi.ist(0, 9, 5)));
end
$c$);

select _mi.crit('X-C1-STATES', 'the hold applies only to an ordinary eligible re-dial with the switch on', $c$
declare
  r uuid := _mi.shape('xc1-redial', 'redial');
  r2 uuid;
  w uuid := _mi.shape('xc1-await', 'awaiting');
  k uuid := _mi.shape('xc1-term', 'terminal');
  n uuid := _mi.shape('xc1-recon', 'reconnecting');
  s uuid := _mi.shape('xc1-sched', 'scheduled');
  b uuid := _mi.shape('xc1-wabook', 'wabook');
begin
  perform _mi.ok('XC1-01: switch off: a re-dial is never held', not screening_v2.phone_retry_slot_holds(r, _mi.ist(0, 9, 5)));
  perform _mi.slot(true);
  perform _mi.ok('XC1-02: switch on: the same re-dial is held at 09:05', screening_v2.phone_retry_slot_holds(r, _mi.ist(0, 9, 5)));
  perform _mi.ok('XC1-03: awaiting_retry is not held', not screening_v2.phone_retry_slot_holds(w, _mi.ist(0, 9, 5)));
  perform _mi.ok('XC1-04: a terminal row is not held', not screening_v2.phone_retry_slot_holds(k, _mi.ist(0, 9, 5)));
  perform _mi.ok('XC1-05: reconnecting is not held', not screening_v2.phone_retry_slot_holds(n, _mi.ist(0, 9, 5)));
  perform _mi.ok('XC1-06: scheduled (voice booking) is not held', not screening_v2.phone_retry_slot_holds(s, _mi.ist(0, 9, 5)));
  perform _mi.ok('XC1-07: a call booked through WhatsApp is never held (v5 (e))',
    not screening_v2.phone_retry_slot_holds(b, _mi.ist(0, 9, 5)));
  r2 := _mi.shape('xc1-redial2', 'redial');
  perform _mi.ok('XC1-08a: a second eligible re-dial with no appointment is held', screening_v2.phone_retry_slot_holds(r2, _mi.ist(0, 9, 5)));
  perform _mi.appt(r2, _mi.ist(0, 15, 0), 'confirmed');
  perform _mi.ok('XC1-08: the same re-dial with a confirmed (voice) appointment: not held',
    not screening_v2.phone_retry_slot_holds(r2, _mi.ist(0, 9, 5)));
  perform _mi.appt(r, _mi.ist(0, 16, 0), 'confirmed', 'candidate_whatsapp');
  perform _mi.ok('XC1-09: an eligible re-dial with a confirmed WhatsApp booking: not held',
    not screening_v2.phone_retry_slot_holds(r, _mi.ist(0, 9, 5)));
  update screening_v2.phone_appointments set status = 'cancelled' where engagement_id = r;
  perform _mi.ok('XC1-10: once that booking is cancelled the re-dial is held again',
    screening_v2.phone_retry_slot_holds(r, _mi.ist(0, 9, 5)));
  perform _mi.ok('XC1-11: an unknown engagement id is not held',
    not screening_v2.phone_retry_slot_holds(md5('m064i:none')::uuid, _mi.ist(0, 9, 5)));
end
$c$);

select _mi.crit('X-C1-NOHIDE', 'a held row never hides another row from the read', $c$
declare h uuid[] := '{}'; f1 uuid; f2 uuid; i integer;
begin
  for i in 1..3 loop
    h := h || _mi.shape('xh-held-' || i, 'redial');
  end loop;
  f1 := _mi.mk('xh-free-1'); f2 := _mi.mk('xh-free-2');
  update screening_v2.phone_engagements set updated_at = _mi.ist(-25, 9, 0) + (array_position(h, id) * interval '1 second')
   where id = any (h);
  perform _mi.quiet_except(h || f1 || f2);
  perform _mi.ok('XH-01: slot off, limit 1: the oldest (a re-dial) comes first',
    _mi.due(_mi.ist(0, 9, 5), 1) = array[h[1]]);
  perform _mi.slot(true);
  perform _mi.ok('XH-02: slot on, limit 1: the oldest free row comes first, not nothing',
    _mi.due(_mi.ist(0, 9, 5), 1) = array[f1], _mi.due(_mi.ist(0, 9, 5), 1)::text);
  perform _mi.ok('XH-03: slot on, limit 2: both free rows, oldest first',
    _mi.due(_mi.ist(0, 9, 5), 2) = array[f1, f2], _mi.due(_mi.ist(0, 9, 5), 2)::text);
  perform _mi.ok('XH-04: slot on, limit 200: exactly the two free rows', _mi.due(_mi.ist(0, 9, 5)) = array[f1, f2]);
  perform _mi.ok('XH-05: slot on, phone_due_any is true while a free row is due', screening_v2.phone_due_any(_mi.ist(0, 9, 5), 120, false));
end
$c$);

select _mi.crit('AC-C6', 'the urgent reads never consult the slot (tap, WhatsApp booking)', $c$
declare
  tp uuid := _mi.shape('c6-tap', 'redial');
  bk uuid := _mi.shape('c6-book', 'wabook');
  on_t uuid[]; off_t uuid[]; on_b uuid[]; off_b uuid[];
  t constant timestamptz := _mi.ist(0, 9, 5);
begin
  update screening_v2.whatsapp_control set tap_on = true, tap_first_on_at = _mi.ist(-30, 9, 0) where control_key = 'default';
  perform _mi.tapstamp(tp, _mi.ist(0, 9, 4));
  select coalesce(array_agg(id order by id), '{}') into off_t from screening_v2.list_phone_wa_tap_due(t, 5, 120, false);
  select coalesce(array_agg(id order by id), '{}') into off_b from screening_v2.list_phone_wa_book_due(t, 5, 120, false);
  perform _mi.slot(true);
  select coalesce(array_agg(id order by id), '{}') into on_t from screening_v2.list_phone_wa_tap_due(t, 5, 120, false);
  select coalesce(array_agg(id order by id), '{}') into on_b from screening_v2.list_phone_wa_book_due(t, 5, 120, false);
  perform _mi.ok('C6-01: list_phone_wa_tap_due returns the same rows with the slot on and off (AC-C6)', on_t = off_t,
    format('on %s off %s', on_t, off_t));
  perform _mi.ok('C6-02: list_phone_wa_book_due returns the same rows with the slot on and off (AC-C6, v5)', on_b = off_b,
    format('on %s off %s', on_b, off_b));
  perform _mi.ok('C6-03: the booked fixture is in list_phone_wa_book_due at 09:05 with the slot on (C6-02 is meaningful)',
    bk = any (on_b), on_b::text);
  perform _mi.ok('C6-05: the tapped fixture is in list_phone_wa_tap_due at 09:05 (C6-01 is meaningful)',
    tp = any (on_t), on_t::text);
  perform _mi.ok('C6-04: the tapped re-dial is held from list_phone_due at 09:05 (so C6-01 compares a held row)',
    screening_v2.phone_retry_slot_holds(tp, t));
end
$c$);

select _mi.crit('AC-C7', 'a held row keeps next_eligible_at, updated_at and version', $c$
declare e uuid := _mi.shape('c7', 'future'); img jsonb;
begin
  perform _mi.slot(true);
  img := _mi.img(e);
  perform _mi.due(_mi.ist(0, 13, 30));
  perform screening_v2.phone_due_any(_mi.ist(0, 13, 30), 120, false);
  perform screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 13, 30), array[e]);
  perform screening_v2.list_phone_due(_mi.ist(0, 13, 30), 200, 120, e, false);
  perform _mi.ok('C7-01: the row was held at 13:30 (or its slot is earlier: then it is listed)',
    screening_v2.phone_retry_slot_holds(e, _mi.ist(0, 13, 30))
      = (_mi.ist(0, 13, 30) < screening_v2.phone_retry_slot_at(e, _mi.ist(0, 13, 30))));
  perform _mi.ok('C7-02: after the reads the engagement row image is unchanged (AC-C7)', _mi.img(e) = img);
end
$c$);

-- AC-C9: the hold is evaluated before the dialable read, so held rows never pay it. 1,500 re-dials, one
-- person each (no sibling scans), older than everything else, each refused by the dialable read (their
-- job mapping is paused); with the switch off phone_due_row_dialable runs on each of them (the control
-- criterion proves the counter sees that).
create function _mi.c9_held() returns void language plpgsql as $$
declare
  v_role uuid := (select v::uuid from _mi.cfg where k = 'role');
  v_map  uuid := md5('m064i:c9:map')::uuid;
begin
  insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
  select md5('m064i:c9:cand:' || g)::uuid, v_role, 'm064i c9 ' || g, 'm064i-c9-' || g || '@example.test',
         _mi.num(20000 + g), true
    from generate_series(1, 1500) g;
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
  values (v_map, 'm064i-c9-job', v_role, '00000000-0000-4000-8000-0000000000ad', 'm064i-c9-ai', 'm064i-c9-ta', 'paused', 'manual');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle, candidate_id, intake_type)
  select md5('m064i:c9:link:' || g)::uuid, 'm064i-c9-app-' || g, 'm064i-c9-job', v_map, repeat('h', 64),
         md5('m064i:c9:cand:' || g)::uuid, 'resume_parsing'
    from generate_series(1, 1500) g;
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, no_answer_attempts, updated_at)
  select md5('m064i:c9:eng:' || g)::uuid, md5('m064i:c9:link:' || g)::uuid, md5('m064i:c9:cand:' || g)::uuid, v_role,
         'eligible', 1, _mi.ist(-60, 9, 0) + g * interval '1 second'
    from generate_series(1, 1500) g;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  select md5('m064i:c9:eng:' || g)::uuid, 1, 0, 'initial', 'ended', 'no_answer', date '2032-03-09', 1, 'eligible',
         _mi.ist(-1, 11, 0), _mi.ist(-1, 11, 1), _mi.ist(-1, 11, 0)
    from generate_series(1, 1500) g;
end;
$$;
create function _mi.c9_fixture() returns uuid language plpgsql as $$
begin
  perform _mi.c9_held();
  return _mi.mk('c9-free');
end;
$$;
-- Counts calls of phone_due_row_dialable made for the 1,500 held rows: inside the (always undone)
-- criterion block the real function is renamed and a pass-through wrapper of the same signature, cost,
-- volatility and security takes its name, bumping a sequence when its row is one of the held rows. The
-- function-call statistics are not used: on the local harness they returned another function's count.
create function _mi.c9_wrap() returns void language plpgsql as $$
begin
  create sequence _mi.c9_hits;
  create table _mi.c9_ids (id uuid primary key);
  insert into _mi.c9_ids select md5('m064i:c9:eng:' || g)::uuid from generate_series(1, 1500) g;
  alter function screening_v2.phone_due_row_dialable(uuid, timestamptz) rename to phone_due_row_dialable_m064i;
  create function screening_v2.phone_due_row_dialable(p_engagement_id uuid, p_now timestamptz)
  returns boolean language plpgsql stable security definer cost 100
  set search_path = pg_catalog, screening_v2 as $f$
  begin
    if exists (select 1 from _mi.c9_ids where id = p_engagement_id) then
      perform nextval('_mi.c9_hits');
    end if;
    return screening_v2.phone_due_row_dialable_m064i(p_engagement_id, p_now);
  end;
  $f$;
end;
$$;
create function _mi.c9_count() returns bigint language plpgsql volatile as $$
declare v bigint;
begin
  select last_value - case when is_called then 0 else 1 end into v from _mi.c9_hits;
  return v;
end;
$$;

select _mi.crit('AC-C9', 'held rows never reach phone_due_row_dialable', $c$
declare f uuid; v uuid[];
begin
  perform _mi.slot(true);
  f := _mi.c9_fixture();
  perform _mi.c9_wrap();
  perform _mi.ok('C9-00: the 1,500 re-dials are all held at 09:05',
    (select count(*) from _mi.c9_ids i where screening_v2.phone_retry_slot_holds(i.id, _mi.ist(0, 9, 5))) = 1500);
  v := _mi.due(_mi.ist(0, 9, 5), 1);
  perform _mi.ok('C9-01: slot on, 1,500 held re-dials at the head: list_phone_due(limit 1) returns the free first dial (AC-C9)',
    v = array[f], v::text);
  perform _mi.ok('C9-02: phone_due_row_dialable never ran for a held row (AC-C9)', _mi.c9_count() = 0, _mi.c9_count()::text);
end
$c$);

select _mi.crit('AC-C9-control', 'the counter sees the 1,500 rows when they are not held (else AC-C9 proves nothing)', $c$
declare f uuid; v uuid[];
begin
  f := _mi.c9_fixture();
  perform _mi.c9_wrap();
  v := _mi.due(_mi.ist(0, 9, 5), 1);
  perform _mi.ok('C9-03: slot off, the same read calls phone_due_row_dialable for each of the 1,500 rows and returns the free row',
    _mi.c9_count() >= 1500 and v = array[f], format('%s calls, %s', _mi.c9_count(), v));
end
$c$);

select _mi.crit('AC-C13', 'phone_retry_slot_held_ids', $c$
declare
  h uuid := _mi.shape('c13-held', 'redial');
  f uuid := _mi.shape('c13-first', 'first');
  b uuid := _mi.shape('c13-book', 'wabook');
  r jsonb;
  v_state text;
  ids uuid[];
begin
  r := screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 9, 5), array[h, f, b, md5('m064i:none')::uuid]);
  perform _mi.ok('C13-01: switch off: {"on": false, "held": []} whatever the ids (AC-C13)',
    r = '{"on": false, "held": []}'::jsonb, r::text);
  perform _mi.slot(true);
  r := screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 9, 5), array[h, f, b, md5('m064i:none')::uuid]);
  perform _mi.ok('C13-02: switch on: {"on": true, "held": [the held id only]} (AC-C13)',
    r = jsonb_build_object('on', true, 'held', jsonb_build_array(h)), r::text);
  r := screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 20, 0), array[h]);
  perform _mi.ok('C13-03: switch on, after every slot: held is empty',
    r = '{"on": true, "held": []}'::jsonb, r::text);
  perform _mi.ok('C13-04: empty and null id lists answer an empty held list',
    screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 9, 5), '{}'::uuid[]) = '{"on": true, "held": []}'::jsonb
    and screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 9, 5), null) = '{"on": true, "held": []}'::jsonb);
  select array_agg(md5('m064i:c13:' || g)::uuid) into ids from generate_series(1, 200) g;
  perform _mi.ok('C13-05: exactly 200 ids are accepted',
    (screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 9, 5), ids) ->> 'on')::boolean);
  begin
    perform screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 9, 5), ids || h);
    v_state := 'no error';
  exception when sqlstate '22023' then v_state := '22023';
  end;
  perform _mi.ok('C13-06: 201 ids raise SQLSTATE 22023 (AC-C13)', v_state = '22023', v_state);
  begin
    perform screening_v2.phone_retry_slot_held_ids(null, array[h]);
    v_state := 'no error';
  exception when sqlstate '22023' then v_state := '22023';
  end;
  perform _mi.ok('C13-07: a null p_now raises SQLSTATE 22023 (AC-C13)', v_state = '22023', v_state);
  begin
    perform screening_v2.phone_retry_slot_held_ids('infinity', array[h]);
    v_state := 'no error';
  exception when sqlstate '22023' then v_state := '22023';
  end;
  perform _mi.ok('C13-08: an infinite p_now raises SQLSTATE 22023 (AC-C13)', v_state = '22023', v_state);
  begin
    perform screening_v2.phone_retry_slot_held_ids('-infinity', array[h]);
    v_state := 'no error';
  exception when sqlstate '22023' then v_state := '22023';
  end;
  perform _mi.ok('C13-09: a -infinite p_now raises SQLSTATE 22023', v_state = '22023', v_state);
  perform _mi.slot(false);
  begin
    perform screening_v2.phone_retry_slot_held_ids(_mi.ist(0, 9, 5), ids || h);
    v_state := 'no error';
  exception when sqlstate '22023' then v_state := '22023';
  end;
  perform _mi.ok('C13-10: switch off: still 22023 for 201 ids (the input check is not behind the switch)',
    v_state = '22023', v_state);
end
$c$);

-- ═════════════════════════════════════════════════════════════════════
-- C2. Rejections (0252): AC-D1..D11, D13, D16, D17, AC-N2, AC-N3, T3e. Every block writes its own
-- thresholds (R = 7 s ring, T = 9 s talk unless stated) and places events at R-1, R, R+1 (T-1, T, T+1).
-- ═════════════════════════════════════════════════════════════════════
-- One event through p_fn (the live apply_phone_event, or the 0195 copy). Webhook ids are derived from
-- (attempt, type, instant), so the same call twice is a replay.
create function _mi.evf(p_fn text, p_att uuid, p_eng uuid, p_type text, p_at timestamptz,
                        p_src text default 'livekit_webhook')
returns jsonb language plpgsql as $$
declare r jsonb;
begin
  execute format('select %s(%L, %L, %L::uuid, %L::uuid, %L, null, null, %L::timestamptz)', p_fn, p_src, p_type,
                 p_att, p_eng,
                 case when p_src in ('livekit_webhook', 'provider_callback')
                      then 'm064i.' || replace(coalesce(p_att, p_eng)::text, '-', '') || '.' || p_type || '.'
                           || (extract(epoch from p_at) * 1000)::bigint::text end,
                 p_at)
    into r;
  return r;
end;
$$;

-- The comparable picture of a case: the answer without its random event id, the engagement row, and the
-- attempt row without its random id and (when p_strip) without the four 0250 columns.
create function _mi.pic(p_r jsonb, p_eng uuid, p_att uuid, p_strip boolean default true)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'r', p_r - 'event_id',
    'e', _mi.img(p_eng),
    'a', case when p_strip
              then to_jsonb(_mi.a(p_att)) - 'id' - 'dial_started_at' - 'caller_line_id' - 'requested_by' - 'rejection'
              else to_jsonb(_mi.a(p_att)) - 'id' end);
$$;

-- A dial on D at 11:00 IST (attempt live at T0, stamp at T0 + 1 s when p_stamp), then ONE ring-phase
-- event p_ev at stamp + p_delta (T0 + 1 s + p_delta without a stamp). p_kind: initial (default),
-- scheduled, wabook (scheduled, booked on WhatsApp), reconnect. p_req: null, callback, wa_tap.
-- Answers {pic, rej, state, reason, next, term} as of after the event.
create function _mi.c2_ring(p_tag text, p_fn text, p_limit integer, p_ring integer, p_talk integer,
                            p_ev text, p_delta interval, p_stamp boolean default true,
                            p_kind text default 'initial', p_req text default null)
returns jsonb language plpgsql as $$
declare
  t0  constant timestamptz := _mi.ist(0, 11, 0);
  e   uuid;
  att uuid;
  r   jsonb;
  s   text;
begin
  perform _mi.rules(p_limit, p_ring, p_talk, false);
  if p_kind in ('scheduled', 'wabook') then
    e := _mi.mk(p_tag, 'scheduled', null, null, null, 'resume_parsing', 'enabled', t0, 'appointment');
    perform _mi.appt(e, t0, 'scheduled', case p_kind when 'wabook' then 'candidate_whatsapp' else 'candidate_voice' end);
  elsif p_kind = 'reconnect' then
    e := _mi.mk(p_tag, 'reconnecting', t0 - interval '5 minutes');
  else
    e := _mi.mk(p_tag);
  end if;
  if p_req = 'callback' then
    perform _mi.cbstamp(p_tag, e, t0 - interval '2 minutes');
  elsif p_req = 'wa_tap' then
    perform _mi.tapstamp(e, t0 - interval '2 minutes');
  end if;
  att := _mi.live(e, t0, case p_kind when 'wabook' then 'scheduled' else p_kind end);
  if p_stamp then
    s := screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, t0 + interval '1 second');
    if s is distinct from 'stamped' then
      raise exception 'm064_indep fixture: stamp answered %', s;
    end if;
  end if;
  r := _mi.evf(p_fn, att, null, p_ev, t0 + interval '1 second' + p_delta);
  return jsonb_build_object('pic', _mi.pic(r, e, att), 'full', _mi.pic(r, e, att, false),
    'rej', (_mi.a(att)).rejection, 'req', (_mi.a(att)).requested_by, 'state', (_mi.e(e)).state,
    'reason', (_mi.e(e)).state_reason, 'next', (_mi.e(e)).next_eligible_at, 'term', (_mi.e(e)).terminal_at,
    'at', t0 + interval '1 second' + p_delta, 'status', r ->> 'status');
end;
$$;

-- A dial on D at 11:00 (stamp at +1 s when p_stamp), answered at A = T0 + 5 s (optionally classified
-- human at A + 1 s), then ONE event p_ev at A + p_delta from p_src.
create function _mi.c2_talk(p_tag text, p_fn text, p_limit integer, p_ring integer, p_talk integer,
                            p_ev text, p_delta interval, p_stamp boolean default true,
                            p_src text default 'livekit_webhook', p_human boolean default false)
returns jsonb language plpgsql as $$
declare
  t0  constant timestamptz := _mi.ist(0, 11, 0);
  a   constant timestamptz := _mi.ist(0, 11, 0) + interval '5 seconds';
  e   uuid;
  att uuid;
  r   jsonb;
begin
  perform _mi.rules(p_limit, p_ring, p_talk, false);
  e := _mi.mk(p_tag);
  att := _mi.live(e, t0);
  if p_stamp then
    perform screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, t0 + interval '1 second');
  end if;
  r := _mi.evf(p_fn, att, null, 'call.answered', a);
  if p_human then
    r := _mi.evf(p_fn, att, null, 'classify.human', a + interval '1 second');
  end if;
  r := _mi.evf(p_fn, att, null, p_ev, a + p_delta, p_src);
  return jsonb_build_object('pic', _mi.pic(r, e, att), 'full', _mi.pic(r, e, att, false),
    'rej', (_mi.a(att)).rejection, 'state', (_mi.e(e)).state, 'reason', (_mi.e(e)).state_reason,
    'next', (_mi.e(e)).next_eligible_at, 'term', (_mi.e(e)).terminal_at, 'status', r ->> 'status',
    'ignored', r ->> 'ignored_reason');
end;
$$;

-- Run a case rolled back (so twins with the same tag and ids can be compared).
create function _mi.ring(p_tag text, p_fn text, p_limit integer, p_ring integer, p_talk integer, p_ev text,
                         p_delta interval, p_stamp boolean default true, p_kind text default 'initial',
                         p_req text default null)
returns jsonb language sql as $$
  select _mi.dry(format('select _mi.c2_ring(%L, %L, %s, %s, %s, %L, %L::interval, %L, %L, %L)',
                        p_tag, p_fn, p_limit, p_ring, p_talk, p_ev, p_delta, p_stamp, p_kind, p_req));
$$;
create function _mi.talk(p_tag text, p_fn text, p_limit integer, p_ring integer, p_talk integer, p_ev text,
                         p_delta interval, p_stamp boolean default true, p_src text default 'livekit_webhook',
                         p_human boolean default false)
returns jsonb language sql as $$
  select _mi.dry(format('select _mi.c2_talk(%L, %L, %s, %s, %s, %L, %L::interval, %L, %L, %L)',
                        p_tag, p_fn, p_limit, p_ring, p_talk, p_ev, p_delta, p_stamp, p_src, p_human));
$$;

-- Cuts every hunk (from the start of the line holding p_open to the end of the line holding p_close).
create function _mi.strip_hunks(p_src text, p_open text, p_close text) returns text language plpgsql immutable as $$
declare s text := p_src; i integer; j integer; b integer; k integer;
begin
  loop
    i := strpos(s, p_open);
    exit when i = 0;
    b := i;
    while b > 1 and substr(s, b - 1, 1) <> E'\n' loop b := b - 1; end loop;
    j := strpos(substr(s, i), p_close);
    if j = 0 then return null; end if;
    k := i + j - 1 + length(p_close);
    while k <= length(s) and substr(s, k, 1) <> E'\n' loop k := k + 1; end loop;
    s := substr(s, 1, b - 1) || substr(s, k + 1);
  end loop;
  return s;
end;
$$;

-- The text of every hunk (marker lines included), concatenated.
create function _mi.hunks(p_src text, p_open text, p_close text) returns text language plpgsql immutable as $$
declare s text := p_src; o text := ''; i integer; j integer;
begin
  loop
    i := strpos(s, p_open);
    exit when i = 0;
    j := strpos(substr(s, i), p_close);
    if j = 0 then return o || substr(s, i); end if;
    o := o || substr(s, i, j - 1 + length(p_close)) || E'\n';
    s := substr(s, i + j - 1 + length(p_close));
  end loop;
  return o;
end;
$$;

-- The distinct `'status', '<code>'` literals of a function body.
create function _mi.status_codes(p_src text) returns text[] language sql immutable as $$
  select coalesce(array_agg(distinct m[1] order by m[1]), '{}')
    from regexp_matches(p_src, '''status''\s*,\s*''([a-z_]+)''', 'g') m;
$$;

select _mi.crit('AC-D1', 'limit 0: nothing marked, every column as the 0195 body; hunk-strip; no new status', $c$
declare
  x jsonb; y jsonb;
  -- 0254 re-declares apply_phone_event as the 0252 body plus four blocks marked `0254 opt-out` (the
  -- opt-out before consent, phone_optout_pre_consent_assert.sql); they are cut first, so the 0252
  -- hunk-strip below still compares the 0252 body with 0195.
  -- The blocks 0256 (a candidate calls in) adds, marked `M065 inbound`, are cut before those, and before them the
  -- blocks 0269 (no call straight back after a hang-up) adds, marked `0269 drop rule` (m069_drop_rule_assert.sql).
  v_live text := _mi.strip_hunks(
                   (select regexp_replace(regexp_replace(prosrc, '^[ ]*-- ▼ 0269 drop rule\n(?:(?!▲)[\s\S])*?-- ▲ 0269 drop rule\n', '', 'gn'),
                                          '[ ]*?-- ▼ M065 inbound.*?-- ▲ M065 inbound[^\n]*\n', '', 'g')
                      from pg_proc where oid = 'screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)'::regprocedure),
                   '-- ▼ 0254 opt-out', '-- ▲ 0254 opt-out');
  v_copy text := (select prosrc from pg_proc where oid = '_mi.apply_0195(text,text,uuid,uuid,text,integer,jsonb,timestamptz)'::regprocedure);
begin
  x := _mi.ring('d1-busy', 'screening_v2.apply_phone_event', 0, 7, 9, 'call.busy', interval '6 seconds');
  y := _mi.ring('d1-busy', '_mi.apply_0195', 0, 7, 9, 'call.busy', interval '6 seconds');
  perform _mi.ok('D1-01: limit 0, call.busy at R-1: no rejection (AC-D1)', x ->> 'rej' is null, x::text);
  perform _mi.ok('D1-02: limit 0, call.busy at R-1: answer, engagement and attempt equal the 0195 body''s (AC-D1)',
    x -> 'pic' = y -> 'pic', format('live %s / 0195 %s', x -> 'pic', y -> 'pic'));
  x := _mi.talk('d1-hang', 'screening_v2.apply_phone_event', 0, 7, 9, 'sip.participant_left', interval '8 seconds');
  y := _mi.talk('d1-hang', '_mi.apply_0195', 0, 7, 9, 'sip.participant_left', interval '8 seconds');
  perform _mi.ok('D1-03: limit 0, hang-up at T-1: no rejection, equal to the 0195 body (AC-D1)',
    x ->> 'rej' is null and x -> 'pic' = y -> 'pic', format('live %s / 0195 %s', x, y));
  perform _mi.ok('D1-04: hunk-strip: the live apply_phone_event minus its 0252 hunks equals the 0195 body byte for byte (AC-D1)',
    _mi.strip_hunks(v_live, '-- ▼ 0252 rejections', '-- ▲ 0252 rejections') = v_copy,
    format('live %s chars, stripped %s, 0195 %s', length(v_live),
           length(_mi.strip_hunks(v_live, '-- ▼ 0252 rejections', '-- ▲ 0252 rejections')), length(v_copy)));
  perform _mi.ok('D1-05: exactly three 0252 hunks (H1, H2, H3)',
    (length(v_live) - length(replace(v_live, '-- ▼ 0252 rejections', ''))) / length('-- ▼ 0252 rejections') = 3
    and (length(v_live) - length(replace(v_live, '-- ▲ 0252 rejections', ''))) / length('-- ▲ 0252 rejections') = 3);
  perform _mi.ok('D1-06: the hunks add no ''status'' literal (AC-D1)',
    _mi.status_codes(v_live) = _mi.status_codes(v_copy),
    format('%s vs %s', _mi.status_codes(v_live), _mi.status_codes(v_copy)));
  perform _mi.ok('D1-07: the 0252 hunks contain no "v_outcome :=" and no v_charge (§B b, §4.2 notes)',
    length(_mi.hunks(v_live, '-- ▼ 0252 rejections', '-- ▲ 0252 rejections')) > 0
    and position('v_charge' in _mi.hunks(v_live, '-- ▼ 0252 rejections', '-- ▲ 0252 rejections')) = 0
    and position('v_outcome :=' in _mi.hunks(v_live, '-- ▼ 0252 rejections', '-- ▲ 0252 rejections')) = 0);
end
$c$);

select _mi.crit('AC-D2', 'limit 2, call.busy within R: declined, deferred to tomorrow''s opening', $c$
declare
  t0 constant timestamptz := _mi.ist(0, 11, 0);
  e uuid; att uuid; r jsonb; x jsonb; y jsonb; s timestamptz;
begin
  perform _mi.rules(2, 7, 9, false);
  e := _mi.mk('d2'); att := _mi.live(e, t0);
  perform screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, t0 + interval '1 second');
  r := _mi.ev(att, 'call.busy', t0 + interval '7 seconds');
  perform _mi.ok('D2-01: busy at R-1 (6 s after the stamp): attempt rejection = declined (AC-D2)',
    (_mi.a(att)).rejection = 'declined', r::text);
  perform _mi.ok('D2-02: the engagement is awaiting_retry with next_eligible_at = tomorrow''s opening (AC-D2)',
    (_mi.e(e)).state = 'awaiting_retry' and (_mi.e(e)).next_eligible_at = _mi.ist(1, 9, 0), _mi.img(e)::text);
  perform _mi.ok('D2-03: the decline still charged the no-answer budget (1 used)', (_mi.e(e)).no_answer_attempts = 1);
  perform screening_v2.sweep_phone_same_day_retry(200, t0 + interval '5 hours 1 minute');
  perform _mi.ok('D2-04: the sweep at +5 h moves it to eligible / same_day_retry_due with next_eligible_at unchanged (AC-D2)',
    (_mi.e(e)).state = 'eligible' and (_mi.e(e)).state_reason = 'same_day_retry_due'
    and (_mi.e(e)).next_eligible_at = _mi.ist(1, 9, 0), _mi.img(e)::text);
  perform _mi.ok('D2-05: list_phone_due does not list it today (16:02, 20:59:59) (AC-D2)',
    not _mi.listed(e, t0 + interval '5 hours 2 minutes') and not _mi.listed(e, _mi.ist(0, 20, 59, 59)));
  perform _mi.ok('D2-06: tomorrow 09:00 it is due (slot off) (AC-D2)', _mi.listed(e, _mi.ist(1, 9, 0)));
  perform _mi.ok('D2-07: tomorrow 08:59:59 it is not yet listed', not _mi.listed(e, _mi.ist(1, 8, 59, 59)));
  perform _mi.slot(true);
  s := screening_v2.phone_retry_slot_at(e, _mi.ist(1, 12, 0));
  perform _mi.ok('D2-08: slot on: tomorrow 09:00 it is held, at its slot it is listed (AC-D2)',
    not _mi.listed(e, _mi.ist(1, 9, 0)) and _mi.listed(e, s));
  x := _mi.ring('d2-r', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '7 seconds');
  perform _mi.ok('D2-09: busy exactly at R (7 s): declined (0 <= gap <= R)', x ->> 'rej' = 'declined', x::text);
  x := _mi.ring('d2-0', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '0 seconds');
  perform _mi.ok('D2-10: busy at the stamp instant (gap 0): declined', x ->> 'rej' = 'declined', x::text);
  x := _mi.ring('d2-r999', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '7.999 seconds');
  perform _mi.ok('D2-11: busy at R + 0.999 s: not a rejection (the gap is compared as an interval, not truncated)',
    x ->> 'rej' is null, x::text);
  x := _mi.ring('d2-cmp', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '6 seconds');
  y := _mi.ring('d2-cmp', '_mi.apply_0195', 2, 7, 9, 'call.busy', interval '6 seconds');
  perform _mi.ok('D2-12: the first decline differs from the 0195 body only in next_eligible_at, version-neutral, and the mark',
    (x -> 'pic' -> 'e') - 'next_eligible_at' = (y -> 'pic' -> 'e') - 'next_eligible_at'
    and x -> 'pic' -> 'a' = y -> 'pic' -> 'a' and x -> 'pic' -> 'r' = y -> 'pic' -> 'r',
    format('live %s / 0195 %s', x -> 'pic', y -> 'pic'));
end
$c$);

select _mi.crit('AC-D3', 'sip.originate_rejected_busy within R: declined', $c$
declare x jsonb;
begin
  x := _mi.ring('d3', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.originate_rejected_busy', interval '6 seconds');
  perform _mi.ok('D3-01: sip.originate_rejected_busy at R-1: declined, awaiting_retry, tomorrow''s opening (AC-D3)',
    x ->> 'rej' = 'declined' and x ->> 'state' = 'awaiting_retry'
    and (x ->> 'next')::timestamptz = _mi.ist(1, 9, 0), x::text);
  x := _mi.ring('d3-late', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.originate_rejected_busy', interval '8 seconds');
  perform _mi.ok('D3-02: sip.originate_rejected_busy at R+1: no mark', x ->> 'rej' is null, x::text);
end
$c$);

select _mi.crit('AC-D4', 'busy outside R, unstamped, or before the stamp: no mark, today''s behaviour', $c$
declare x jsonb; y jsonb;
begin
  x := _mi.ring('d4-late', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '8 seconds');
  y := _mi.ring('d4-late', 'screening_v2.apply_phone_event', 0, 7, 9, 'call.busy', interval '8 seconds');
  perform _mi.ok('D4-01: busy at R+1: no mark and every column as with the rule off (AC-D4)',
    x ->> 'rej' is null and x -> 'full' = y -> 'full', format('%s / %s', x -> 'full', y -> 'full'));
  x := _mi.ring('d4-nostamp', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '1 second', false);
  y := _mi.ring('d4-nostamp', 'screening_v2.apply_phone_event', 0, 7, 9, 'call.busy', interval '1 second', false);
  perform _mi.ok('D4-02: busy with a null stamp: no mark, as with the rule off (AC-D4)',
    x ->> 'rej' is null and x -> 'full' = y -> 'full', format('%s / %s', x -> 'full', y -> 'full'));
  x := _mi.ring('d4-before', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '-1 second');
  y := _mi.ring('d4-before', 'screening_v2.apply_phone_event', 0, 7, 9, 'call.busy', interval '-1 second');
  perform _mi.ok('D4-03: busy 1 s before dial_started_at: no mark, as with the rule off (AC-D4)',
    x ->> 'rej' is null and x -> 'full' = y -> 'full', format('%s / %s', x -> 'full', y -> 'full'));
  x := _mi.ring('d4-noans', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.no_answer', interval '3 seconds');
  perform _mi.ok('D4-04: call.no_answer inside R is never a rejection', x ->> 'rej' is null, x::text);
end
$c$);

select _mi.crit('AC-D5', 'a hang-up within T of the answer: early_hangup', $c$
declare x jsonb; y jsonb;
begin
  x := _mi.talk('d5', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.participant_left', interval '8 seconds');
  y := _mi.talk('d5', 'screening_v2.apply_phone_event', 0, 7, 9, 'sip.participant_left', interval '8 seconds');
  perform _mi.ok('D5-01: sip.participant_left at A+T-1: attempt early_hangup (AC-D5)', x ->> 'rej' = 'early_hangup', x::text);
  perform _mi.ok('D5-02: engagement eligible with next_eligible_at = tomorrow''s opening (AC-D5)',
    x ->> 'state' = 'eligible' and (x ->> 'next')::timestamptz = _mi.ist(1, 9, 0), x::text);
  perform _mi.ok('D5-03: the first early hang-up leaves the engagement exactly as 0195 does (only the mark differs) (AC-D5)',
    x -> 'pic' = y -> 'pic', format('%s / %s', x -> 'pic', y -> 'pic'));
  x := _mi.talk('d5-t', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.participant_left', interval '9 seconds');
  perform _mi.ok('D5-04: exactly at A+T: early_hangup (0 <= gap <= T)', x ->> 'rej' = 'early_hangup', x::text);
  x := _mi.talk('d5-0', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.participant_left', interval '0 seconds');
  perform _mi.ok('D5-05: at the answer instant: early_hangup', x ->> 'rej' = 'early_hangup', x::text);
  x := _mi.talk('d5-h', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.participant_left', interval '3 seconds', true,
                'livekit_webhook', true);
  perform _mi.ok('D5-06: classified human, then participant_left within T: early_hangup', x ->> 'rej' = 'early_hangup', x::text);
end
$c$);

select _mi.crit('AC-D6', 'hang-ups that never count', $c$
declare x jsonb; y jsonb;
begin
  x := _mi.talk('d6-late', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.participant_left', interval '10 seconds');
  y := _mi.talk('d6-late', 'screening_v2.apply_phone_event', 0, 7, 9, 'sip.participant_left', interval '10 seconds');
  perform _mi.ok('D6-01: participant_left at A+T+1: no mark, as with the rule off (AC-D6)',
    x ->> 'rej' is null and x -> 'full' = y -> 'full', format('%s / %s', x -> 'full', y -> 'full'));
  x := _mi.talk('d6-abort', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.connection_aborted', interval '1 second');
  y := _mi.talk('d6-abort', 'screening_v2.apply_phone_event', 0, 7, 9, 'sip.connection_aborted', interval '1 second');
  perform _mi.ok('D6-02: sip.connection_aborted at A+1: no mark, as with the rule off (AC-D6)',
    x ->> 'rej' is null and x -> 'full' = y -> 'full', format('%s / %s', x -> 'full', y -> 'full'));
  x := _mi.talk('d6-defer', 'screening_v2.apply_phone_event', 2, 7, 9, 'candidate.deferred_pre_disclosure', interval '1 second', true, 'internal');
  y := _mi.talk('d6-defer', 'screening_v2.apply_phone_event', 0, 7, 9, 'candidate.deferred_pre_disclosure', interval '1 second', true, 'internal');
  perform _mi.ok('D6-03: candidate.deferred_pre_disclosure at A+1: no mark, as with the rule off (AC-D6)',
    x ->> 'rej' is null and x -> 'full' = y -> 'full', format('%s / %s', x -> 'full', y -> 'full'));
  x := _mi.talk('d6-recon', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.participant_left', interval '1 second', true, 'reconciliation');
  y := _mi.talk('d6-recon', '_mi.apply_0195', 2, 7, 9, 'sip.participant_left', interval '1 second', true, 'reconciliation');
  perform _mi.ok('D6-04: a reconciler participant_left is ignored exactly as the 0195 body ignores it, no mark (AC-D6)',
    x ->> 'rej' is null and x -> 'pic' = y -> 'pic' and x ->> 'status' = y ->> 'status',
    format('%s / %s', x, y));
  x := _mi.talk('d6-neg', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.participant_left', interval '-1 second');
  perform _mi.ok('D6-05: participant_left 1 s before answered_at: no mark', x ->> 'rej' is null, x::text);
end
$c$);

-- Two dials of one engagement on D and D+1 (11:00 each), each ending with the given event at the given
-- gap; the second day starts with day.rolled at 09:00 when the row is awaiting_retry. p_k: 'busy' (gap
-- after the stamp) or 'hang' (gap after the answer at +5 s).
create function _mi.c2_day(p_e uuid, p_day integer, p_k text, p_gap interval, p_stamp boolean default true)
returns uuid language plpgsql as $$
declare t0 timestamptz := _mi.ist(p_day, 11, 0); att uuid;
begin
  if (_mi.e(p_e)).state = 'awaiting_retry' then
    perform _mi.eev(p_e, 'day.rolled', _mi.ist(p_day, 9, 0));
  end if;
  att := _mi.live(p_e, t0, case when (_mi.e(p_e)).no_answer_attempts > 0 then 'no_answer_retry' else 'initial' end);
  if p_stamp then
    perform screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, t0 + interval '1 second');
  end if;
  if p_k = 'busy' then
    perform _mi.ev(att, 'call.busy', t0 + interval '1 second' + p_gap);
  else
    perform _mi.ev(att, 'call.answered', t0 + interval '5 seconds');
    perform _mi.ev(att, 'sip.participant_left', t0 + interval '5 seconds' + p_gap);
  end if;
  return att;
end;
$$;

select _mi.crit('AC-D7', 'the second rejection closes the cycle as rejected_twice', $c$
declare e uuid; a1 uuid; a2 uuid; n timestamptz; r jsonb;
begin
  perform _mi.rules(2, 7, 9, false);
  e := _mi.mk('d7-bb');
  a1 := _mi.c2_day(e, 0, 'busy', interval '6 seconds');
  perform _mi.ok('D7-01: decline on D: first rejection only defers (awaiting_retry, tomorrow''s opening) (AC-D7)',
    (_mi.e(e)).state = 'awaiting_retry' and (_mi.e(e)).next_eligible_at = _mi.ist(1, 9, 0));
  n := (_mi.e(e)).next_eligible_at;
  a2 := _mi.c2_day(e, 1, 'busy', interval '6 seconds');
  perform _mi.ok('D7-02: decline on D+1: abandoned_no_answer / rejected_twice (AC-D7)',
    (_mi.e(e)).state = 'abandoned_no_answer' and (_mi.e(e)).state_reason = 'rejected_twice', _mi.img(e)::text);
  perform _mi.ok('D7-03: terminal_at = the event''s p_now and next_eligible_at unchanged (AC-D7)',
    (_mi.e(e)).terminal_at = _mi.ist(1, 11, 0) + interval '7 seconds'
    and (_mi.e(e)).next_eligible_at is not distinct from n, _mi.img(e)::text);
  perform _mi.ok('D7-04: both attempts carry declined (AC-D7)',
    (_mi.a(a1)).rejection = 'declined' and (_mi.a(a2)).rejection = 'declined');

  e := _mi.mk('d7-hb');
  a1 := _mi.c2_day(e, 0, 'hang', interval '2 seconds');
  a2 := _mi.c2_day(e, 1, 'busy', interval '6 seconds');
  perform _mi.ok('D7-05: early hang-up on D, decline on D+1: rejected_twice, both marked (AC-D7 any mix)',
    (_mi.e(e)).state_reason = 'rejected_twice' and (_mi.a(a1)).rejection = 'early_hangup'
    and (_mi.a(a2)).rejection = 'declined' and (_mi.e(e)).next_eligible_at = _mi.ist(1, 9, 0), _mi.img(e)::text);

  e := _mi.mk('d7-bh');
  a1 := _mi.c2_day(e, 0, 'busy', interval '6 seconds');
  a2 := _mi.c2_day(e, 1, 'hang', interval '2 seconds');
  perform _mi.ok('D7-06: decline on D, early hang-up on D+1: rejected_twice, terminal_at = p_now (AC-D7 any mix)',
    (_mi.e(e)).state_reason = 'rejected_twice' and (_mi.a(a2)).rejection = 'early_hangup'
    and (_mi.e(e)).terminal_at = _mi.ist(1, 11, 0) + interval '7 seconds', _mi.img(e)::text);

  e := _mi.mk('d7-bx');
  a1 := _mi.c2_day(e, 0, 'busy', interval '6 seconds');
  a2 := _mi.c2_day(e, 1, 'busy', interval '8 seconds');
  perform _mi.ok('D7-07: a rejection then a busy at R+1: still open (only a rejection counts)',
    (_mi.e(e)).terminal_at is null and (_mi.a(a2)).rejection is null, _mi.img(e)::text);

  e := _mi.mk('d7-dup');
  a1 := _mi.c2_day(e, 0, 'busy', interval '6 seconds');
  r := _mi.ev(a1, 'call.busy', _mi.ist(0, 11, 0) + interval '7 seconds');
  perform _mi.ok('D7-08: the same decline delivered again is a duplicate and does not close the cycle',
    (r ->> 'duplicate')::boolean is true and (_mi.e(e)).state = 'awaiting_retry', r::text);
end
$c$);

select _mi.crit('AC-D8', 'rejections of an earlier cycle do not count', $c$
declare e1 uuid; e2 uuid; att uuid;
begin
  perform _mi.rules(2, 7, 9, false);
  e1 := _mi.mk('d8-c1', 'cancelled', null, null, null, 'resume_parsing', 'enabled', null, 'test');
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq, prior_engagement_state,
     admitted_at, ended_at, created_at, dial_started_at, rejection)
  values (e1, 1, 0, 'initial', 'ended', 'busy', date '2032-03-05', 1, 'eligible',
          _mi.ist(-5, 11, 0), _mi.ist(-5, 11, 0) + interval '7 seconds', _mi.ist(-5, 11, 0), _mi.ist(-5, 11, 0), 'declined');
  e2 := md5('m064i:eng:d8-c2')::uuid;
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, cycle_number, no_answer_limit, updated_at)
  select e2, application_link_id, candidate_id, role_id, 'eligible', 2, 3, _mi.ist(-1, 9, 0)
    from screening_v2.phone_engagements where id = e1;
  att := _mi.c2_day(e2, 0, 'busy', interval '6 seconds');
  perform _mi.ok('D8-01: a decline in cycle 2 after a decline in cycle 1: first rejection of this cycle (awaiting_retry, not rejected_twice) (AC-D8)',
    (_mi.e(e2)).state = 'awaiting_retry' and (_mi.a(att)).rejection = 'declined', _mi.img(e2)::text);
end
$c$);

select _mi.crit('AC-D9', 'a dial the candidate asked for never counts', $c$
declare x jsonb; y jsonb;
begin
  x := _mi.ring('d9-cb', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '6 seconds', true, 'initial', 'callback');
  y := _mi.ring('d9-cb', 'screening_v2.apply_phone_event', 0, 7, 9, 'call.busy', interval '6 seconds', true, 'initial', 'callback');
  perform _mi.ok('D9-00: the callback fixture attempt has requested_by = callback', x ->> 'req' = 'callback', x::text);
  perform _mi.ok('D9-01: requested_by callback, declined at R-1: no mark, normal awaiting_retry as with the rule off (AC-D9)',
    x ->> 'rej' is null and x ->> 'state' = 'awaiting_retry' and x -> 'full' = y -> 'full', format('%s / %s', x, y));
  x := _mi.ring('d9-tap', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '6 seconds', true, 'initial', 'wa_tap');
  y := _mi.ring('d9-tap', 'screening_v2.apply_phone_event', 0, 7, 9, 'call.busy', interval '6 seconds', true, 'initial', 'wa_tap');
  perform _mi.ok('D9-02: requested_by wa_tap, declined at R-1: no mark, as with the rule off (AC-D9)',
    x ->> 'req' = 'wa_tap' and x ->> 'rej' is null and x -> 'full' = y -> 'full', format('%s / %s', x, y));
end
$c$);

select _mi.crit('AC-D10', 'early hang-ups against the 0195 three-hang-up cap', $c$
declare e uuid; a1 uuid; a2 uuid; a3 uuid;
begin
  perform _mi.rules(2, 7, 9, false);
  e := _mi.mk('d10-a');
  a1 := _mi.c2_day(e, 0, 'hang', interval '2 seconds');
  a2 := _mi.c2_day(e, 1, 'hang', interval '2 seconds');
  perform _mi.ok('D10-01: two early hang-ups within T, cap at 3: rejected_twice on the second (AC-D10)',
    (_mi.e(e)).state_reason = 'rejected_twice' and (_mi.a(a2)).rejection = 'early_hangup', _mi.img(e)::text);
  e := _mi.mk('d10-b');
  a1 := _mi.c2_day(e, 0, 'hang', interval '2 seconds');
  a2 := _mi.c2_day(e, 1, 'hang', interval '11 seconds');
  perform _mi.ok('D10-02: a rejection, then a hang-up at T+2 (no mark): still open', (_mi.e(e)).terminal_at is null
    and (_mi.a(a2)).rejection is null, _mi.img(e)::text);
  a3 := _mi.c2_day(e, 2, 'hang', interval '1 second');
  perform _mi.ok('D10-03: the third hang-up in a row that is also the second rejection: the cap fires first, pre_consent_hangup_limit kept (AC-D10)',
    (_mi.e(e)).state = 'abandoned_no_answer' and (_mi.e(e)).state_reason = 'pre_consent_hangup_limit', _mi.img(e)::text);
  perform _mi.ok('D10-04: that attempt is still marked early_hangup (AC-D10)', (_mi.a(a3)).rejection = 'early_hangup');
  perform _mi.rules(0, 7, 9, false);
  e := _mi.mk('d10-c');
  a1 := _mi.c2_day(e, 0, 'hang', interval '2 seconds');
  a2 := _mi.c2_day(e, 1, 'hang', interval '2 seconds');
  perform _mi.ok('D10-05: limit 0: two quick hang-ups leave the row open (eligible) as before', (_mi.e(e)).terminal_at is null);
  a3 := _mi.c2_day(e, 2, 'hang', interval '2 seconds');
  perform _mi.ok('D10-06: limit 0: the third closes as pre_consent_hangup_limit, nothing marked (AC-D10)',
    (_mi.e(e)).state_reason = 'pre_consent_hangup_limit'
    and (_mi.a(a1)).rejection is null and (_mi.a(a2)).rejection is null and (_mi.a(a3)).rejection is null, _mi.img(e)::text);
end
$c$);

select _mi.crit('AC-D11', 'the no-answer budget''s own close keeps its reason; the attempt is still marked', $c$
declare e uuid; att uuid;
begin
  perform _mi.rules(2, 7, 9, false);
  e := _mi.mk('d11');
  perform _mi.att(e, _mi.ist(-2, 11, 0)); perform _mi.att(e, _mi.ist(-1, 11, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 2 where id = e;
  att := _mi.c2_day(e, 0, 'busy', interval '6 seconds');
  perform _mi.ok('D11-01: third no-answer charge by a decline: no_answer_budget_exhausted, not rejected_twice (AC-D11)',
    (_mi.e(e)).state = 'abandoned_no_answer' and (_mi.e(e)).state_reason = 'no_answer_budget_exhausted', _mi.img(e)::text);
  perform _mi.ok('D11-02: the attempt is still marked declined (AC-D11)', (_mi.a(att)).rejection = 'declined');
end
$c$);

select _mi.crit('AC-D13', 'the 3-dial cap and 2-a-day are unchanged by the rule', $c$
declare e uuid; f uuid; a0 text; a2 text;
begin
  e := _mi.mk('d13-cap');
  perform _mi.att(e, _mi.ist(-3, 11, 0)); perform _mi.att(e, _mi.ist(-2, 11, 0)); perform _mi.att(e, _mi.ist(-1, 11, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 2, no_answer_limit = 3 where id = e;
  perform _mi.rules(0, 7, 9, false); a0 := _mi.admit(e, _mi.ist(0, 11, 0));
  perform _mi.rules(2, 7, 9, false); a2 := _mi.admit(e, _mi.ist(0, 11, 0));
  perform _mi.ok('D13-01: three dials in the cycle: admission answers the same with limit 0 and 2, and refuses (AC-D13)',
    a0 = a2 and a0 <> 'ok', format('%s / %s', a0, a2));
  f := _mi.mk('d13-day');
  perform _mi.att(f, _mi.ist(0, 9, 10)); perform _mi.att(f, _mi.ist(0, 10, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 2, last_attempt_at = _mi.ist(0, 10, 0) where id = f;
  perform _mi.rules(0, 7, 9, false); a0 := _mi.admit(f, _mi.ist(0, 16, 0));
  perform _mi.rules(2, 7, 9, false); a2 := _mi.admit(f, _mi.ist(0, 16, 0));
  perform _mi.ok('D13-02: two dials today: admission answers the same with limit 0 and 2, and refuses (AC-D13)',
    a0 = a2 and a0 <> 'ok', format('%s / %s', a0, a2));
end
$c$);

select _mi.crit('AC-D16', 'an unstamped answered attempt never counts', $c$
declare x jsonb; y jsonb;
begin
  x := _mi.talk('d16', 'screening_v2.apply_phone_event', 2, 7, 9, 'sip.participant_left', interval '1 second', false);
  y := _mi.talk('d16', 'screening_v2.apply_phone_event', 0, 7, 9, 'sip.participant_left', interval '1 second', false);
  perform _mi.ok('D16-01: early hang-up at A+1 with dial_started_at null: no mark, as with the rule off (AC-D16)',
    x ->> 'rej' is null and x -> 'full' = y -> 'full', format('%s / %s', x, y));
end
$c$);

select _mi.crit('AC-D17', 'booked and reconnect dials never count (WhatsApp bookings included)', $c$
declare x jsonb;
begin
  x := _mi.ring('d17-s', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '6 seconds', true, 'scheduled');
  perform _mi.ok('D17-01: kind scheduled declined at R-1: no mark (AC-D17)', x ->> 'rej' is null and x ->> 'status' = 'applied', x::text);
  x := _mi.ring('d17-w', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '6 seconds', true, 'wabook');
  perform _mi.ok('D17-02: a call booked through WhatsApp declined at R-1: no mark (v5 (c))', x ->> 'rej' is null and x ->> 'status' = 'applied', x::text);
  x := _mi.ring('d17-r', 'screening_v2.apply_phone_event', 2, 7, 9, 'call.busy', interval '6 seconds', true, 'reconnect');
  perform _mi.ok('D17-03: kind reconnect declined at R-1: no mark (AC-D17)', x ->> 'rej' is null, x::text);
end
$c$);

select _mi.crit('X-D-KNOBS', 'the thresholds are read from phone_dial_rules', $c$
declare x jsonb;
begin
  x := _mi.ring('xk-31', 'screening_v2.apply_phone_event', 2, 31, 29, 'call.busy', interval '30 seconds');
  perform _mi.ok('XK-01: ring 31: a busy 30 s after the stamp is declined', x ->> 'rej' = 'declined', x::text);
  x := _mi.ring('xk-18', 'screening_v2.apply_phone_event', 2, 18, 13, 'call.busy', interval '30 seconds');
  perform _mi.ok('XK-02: ring 18: the same busy is not a rejection', x ->> 'rej' is null, x::text);
  x := _mi.ring('xk-1', 'screening_v2.apply_phone_event', 2, 1, 1, 'call.busy', interval '1 second');
  perform _mi.ok('XK-03: ring 1: a busy 1 s after the stamp is declined', x ->> 'rej' = 'declined', x::text);
  x := _mi.ring('xk-1b', 'screening_v2.apply_phone_event', 2, 1, 1, 'call.busy', interval '2 seconds');
  perform _mi.ok('XK-04: ring 1: 2 s is not', x ->> 'rej' is null, x::text);
  x := _mi.talk('xk-t29', 'screening_v2.apply_phone_event', 2, 31, 29, 'sip.participant_left', interval '29 seconds');
  perform _mi.ok('XK-05: talk 29: a hang-up 29 s after the answer is early_hangup', x ->> 'rej' = 'early_hangup', x::text);
  x := _mi.talk('xk-t60', 'screening_v2.apply_phone_event', 2, 60, 60, 'sip.participant_left', interval '61 seconds');
  perform _mi.ok('XK-06: talk 60: 61 s is not', x ->> 'rej' is null, x::text);
end
$c$);

-- AC-N2 cases on an awaiting_retry row (retry.same_day_due, day.rolled): a no-answer at D 09:00, then the post.
create function _mi.c2_wait(p_tag text, p_fn text, p_limit integer, p_ev text, p_at timestamptz)
returns jsonb language plpgsql as $$
declare e uuid; att uuid; r jsonb; t0 constant timestamptz := _mi.ist(0, 9, 0);
begin
  perform _mi.rules(p_limit, 7, 9, false);
  e := _mi.mk(p_tag);
  att := _mi.live(e, t0);
  perform screening_v2.stamp_phone_attempt_dial(att, _mi.tok(att), null, t0 + interval '1 second');
  r := _mi.evf(p_fn, att, null, 'call.no_answer', t0 + interval '40 seconds');
  r := _mi.evf(p_fn, null, e, p_ev, p_at, 'internal');
  return jsonb_build_object('pic', _mi.pic(r, e, att), 'state', (_mi.e(e)).state);
end;
$$;

select _mi.crit('AC-N2', 'limit 0: every event equals the 0195 body''s answer and row images', $c$
declare
  r record; x jsonb; y jsonb; l integer;
begin
  foreach l in array array[0, 2] loop
    for r in select * from (values ('call.busy', 'ring', 6), ('sip.originate_rejected_busy', 'ring', 6),
                                   ('call.answered', 'ring', 3), ('call.no_answer', 'ring', 20),
                                   ('sip.participant_left', 'talk', 1), ('sip.connection_aborted', 'talk', 1),
                                   ('candidate.deferred_pre_disclosure', 'talk', 1), ('sip.participant_left', 'talk', 30))
                       v(ev, k, gap) loop
      if r.k = 'ring' then
        x := _mi.ring('n2-' || r.ev || r.gap, 'screening_v2.apply_phone_event', l, 7, 9, r.ev, make_interval(secs => r.gap));
        y := _mi.ring('n2-' || r.ev || r.gap, '_mi.apply_0195', l, 7, 9, r.ev, make_interval(secs => r.gap));
      else
        x := _mi.talk('n2-' || r.ev || r.gap, 'screening_v2.apply_phone_event', l, 7, 9, r.ev, make_interval(secs => r.gap), true,
                      case when r.ev = 'candidate.deferred_pre_disclosure' then 'internal' else 'livekit_webhook' end);
        y := _mi.talk('n2-' || r.ev || r.gap, '_mi.apply_0195', l, 7, 9, r.ev, make_interval(secs => r.gap), true,
                      case when r.ev = 'candidate.deferred_pre_disclosure' then 'internal' else 'livekit_webhook' end);
      end if;
      if l = 0 or x ->> 'rej' is null then
        perform _mi.ok(format('N2-01: limit %s, %s at +%s s: answer, engagement and attempt equal the 0195 body''s (AC-N2)', l, r.ev, r.gap),
          x -> 'pic' = y -> 'pic', format('live %s / 0195 %s', x -> 'pic', y -> 'pic'));
      end if;
    end loop;
    x := _mi.dry(format('select _mi.c2_wait(%L, %L, %s, %L, %L::timestamptz)', 'n2-sd', 'screening_v2.apply_phone_event', l, 'retry.same_day_due', _mi.ist(0, 14, 1)));
    y := _mi.dry(format('select _mi.c2_wait(%L, %L, %s, %L, %L::timestamptz)', 'n2-sd', '_mi.apply_0195', l, 'retry.same_day_due', _mi.ist(0, 14, 1)));
    perform _mi.ok(format('N2-02: limit %s, retry.same_day_due: equal to the 0195 body (AC-N2)', l), x -> 'pic' = y -> 'pic',
      format('live %s / 0195 %s', x, y));
    x := _mi.dry(format('select _mi.c2_wait(%L, %L, %s, %L, %L::timestamptz)', 'n2-dr', 'screening_v2.apply_phone_event', l, 'day.rolled', _mi.ist(1, 9, 0)));
    y := _mi.dry(format('select _mi.c2_wait(%L, %L, %s, %L, %L::timestamptz)', 'n2-dr', '_mi.apply_0195', l, 'day.rolled', _mi.ist(1, 9, 0)));
    perform _mi.ok(format('N2-03: limit %s, day.rolled: equal to the 0195 body (AC-N2)', l), x -> 'pic' = y -> 'pic',
      format('live %s / 0195 %s', x, y));
  end loop;
end
$c$);

select _mi.crit('AC-N3', 'sweep_phone_same_day_retry is not re-declared', $c$
begin
  perform _mi.ok('N3-01: pg_get_functiondef(sweep_phone_same_day_retry) contains no 0252 (AC-N3)',
    position('0252' in pg_get_functiondef('screening_v2.sweep_phone_same_day_retry(integer,timestamptz)'::regprocedure)) = 0);
end
$c$);

-- ═════════════════════════════════════════════════════════════════════
-- B. Call-back line (0253): AC-B9..B29 (+N7), B33, B36, B37, B43, B44, B45, T3a-T3c, S1 (the digits
-- answer carries the row's outcome after the call; JSON null while step = 'confirm_9').
-- ═════════════════════════════════════════════════════════════════════
create function _mi.cu(p_tag text) returns text language sql immutable as $$
  select md5('m064i:cb:' || p_tag)::uuid::text;
$$;
create function _mi.inb(p_tag text) returns screening_v2.phone_inbound_calls language sql volatile as $$
  select i.* from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = _mi.cu(p_tag);
$$;
create function _mi.inbj(p_tag text) returns jsonb language sql volatile as $$
  select to_jsonb(i) from screening_v2.phone_inbound_calls i where i.plivo_call_uuid = _mi.cu(p_tag);
$$;
-- (plpgsql, not sql: a sql body would be resolved at creation and fail the whole file where 0253 is absent)
create function _mi.ans(p_tag text, p_from text, p_at timestamptz, p_to text default _mi.to_num(1))
returns jsonb language plpgsql as $$
begin
  return screening_v2.phone_callback_answer(_mi.cu(p_tag), p_from, p_to, p_at);
end;
$$;
create function _mi.dig(p_tag text, p_d text, p_from text, p_at timestamptz) returns jsonb language plpgsql as $$
begin
  return screening_v2.phone_callback_digits(_mi.cu(p_tag), p_d, p_from, p_at);
end;
$$;
create function _mi.phone(p_eng uuid) returns text language sql volatile as $$
  select c.phone_e164 from screening_v2.phone_engagements e join screening_v2.candidates c on c.id = e.candidate_id
   where e.id = p_eng;
$$;
create function _mi.cbledger(p_eng uuid) returns bigint language sql volatile as $$
  select count(*) from screening_v2.phone_call_events
   where engagement_id = p_eng and provider_event_id like 'callback:%';
$$;
create function _mi.say(p_say text, p_outcome text) returns jsonb language sql immutable as $$
  select jsonb_build_object('status', 'ok', 'say', p_say, 'outcome', p_outcome);
$$;

-- One press-1 call: /answer at p_t - 30 s, /digits '1' at p_t. Answers what the assertions need.
create function _mi.press1(p_tag text, p_eng uuid, p_t timestamptz, p_from text default null)
returns jsonb language plpgsql as $$
declare
  v_from text := coalesce(p_from, _mi.phone(p_eng));
  v_img  jsonb := _mi.img(p_eng);
  v_led  bigint := _mi.cbledger(p_eng);
  v_a    jsonb;
  v_d    jsonb;
begin
  v_a := _mi.ans(p_tag, v_from, p_t - interval '30 seconds');
  v_d := _mi.dig(p_tag, '1', v_from, p_t);
  return jsonb_build_object('ans', v_a, 'dig', v_d, 'same', _mi.img(p_eng) = v_img,
    'led', _mi.cbledger(p_eng) - v_led, 'row', _mi.inbj(p_tag), 'img', _mi.img(p_eng), 'before', v_img);
end;
$$;

-- A non-stamped rung: outcome, press1, only the inbound row's outcome written, engagement untouched,
-- no callback ledger row.
create function _mi.rung_ok(p_r jsonb, p_eng uuid, p_expect text) returns boolean language sql stable as $$
  select p_r -> 'dig' = _mi.say('press1', p_expect)
     and p_r -> 'row' ->> 'outcome' = p_expect
     and p_r -> 'row' ->> 'step' = 'done'
     and p_r -> 'row' ->> 'key_pressed' = '1'
     and (p_r -> 'row' ->> 'matched_engagement_id')::uuid = p_eng
     and p_r -> 'row' ->> 'callback_at' is null
     and (p_r ->> 'same')::boolean
     and (p_r ->> 'led')::bigint = 0;
$$;

-- p_n bare counted attempts on D (fleet-cap fixture), on bare engagements of one bare candidate.
create function _mi.fleet_fill(p_n integer) returns void language plpgsql as $$
declare
  v_role uuid := (select v::uuid from _mi.cfg where k = 'role');
  v_map  uuid := md5('m064i:ff:map')::uuid;
  v_cand uuid := md5('m064i:ff:cand')::uuid;
begin
  insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
  values (v_cand, v_role, 'm064i ff', 'm064i-ff@example.test', _mi.num(9100), true);
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
  values (v_map, 'm064i-ff-job', v_role, '00000000-0000-4000-8000-0000000000ad', 'm064i-ff-ai', 'm064i-ff-ta', 'enabled', 'manual');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle, candidate_id, intake_type)
  select md5('m064i:ff:link:' || g)::uuid, 'm064i-ff-app-' || g, 'm064i-ff-job', v_map, repeat('h', 64), v_cand, 'resume_parsing'
    from generate_series(1, p_n) g;
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, terminal_at, state_reason, updated_at)
  select md5('m064i:ff:eng:' || g)::uuid, md5('m064i:ff:link:' || g)::uuid, v_cand, v_role, 'cancelled',
         _mi.ist(0, 9, 30), 'test', _mi.ist(0, 9, 30)
    from generate_series(1, p_n) g;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq,
     prior_engagement_state, admitted_at, ended_at, created_at)
  select md5('m064i:ff:eng:' || g)::uuid, 1, 0, 'initial', 'ended', 'no_answer', date '2032-03-10', 1, 'eligible',
         _mi.ist(0, 9, 10), _mi.ist(0, 9, 11), _mi.ist(0, 9, 10)
    from generate_series(1, p_n) g;
end;
$$;

-- A WhatsApp thread for the engagement's link with a pending STOP confirmation (the WhatsApp gate's
-- wa_confirm), with WhatsApp marked as having been on.
create function _mi.wa_stop(p_eng uuid, p_at timestamptz) returns void language sql as $$
  update screening_v2.whatsapp_control set ever_on_at = _mi.ist(-30, 9, 0) where control_key = 'default';
  insert into screening_v2.whatsapp_threads
    (application_link_id, candidate_id, lane, recipient_sha256, pending_confirm, pending_confirm_at,
     last_activity_at, created_at, updated_at)
  select e.application_link_id, e.candidate_id, 'warm', screening_v2.sha256_hex(c.phone_e164), 'stop', p_at, p_at, p_at, p_at
    from screening_v2.phone_engagements e join screening_v2.candidates c on c.id = e.candidate_id
   where e.id = p_eng;
$$;

select _mi.crit('AC-B9', '/answer: invalid input, replay', $c$
declare e uuid := _mi.shape('b9', 'redial'); a jsonb; b jsonb; img jsonb; t constant timestamptz := _mi.ist(0, 12, 0);
begin
  a := _mi.ans('b9', _mi.phone(e), t);
  perform _mi.ok('B9-01: first /answer: {"status":"ok","greeting":"open","replay":false}',
    a = '{"status":"ok","greeting":"open","replay":false}'::jsonb, a::text);
  img := _mi.inbj('b9');
  b := _mi.ans('b9', _mi.phone(e), t + interval '5 seconds');
  perform _mi.ok('B9-02: the same CallUUID again: same greeting, replay true (AC-B9)',
    b = '{"status":"ok","greeting":"open","replay":true}'::jsonb, b::text);
  perform _mi.ok('B9-03: one row, unchanged by the replay (AC-B9)',
    (select count(*) from screening_v2.phone_inbound_calls where plivo_call_uuid = _mi.cu('b9')) = 1 and _mi.inbj('b9') = img);
  b := _mi.ans('b9', null, _mi.ist(0, 22, 0));
  perform _mi.ok('B9-04: a replay outside the window still answers the stored open greeting',
    b = '{"status":"ok","greeting":"open","replay":true}'::jsonb, b::text);
  b := screening_v2.phone_callback_answer('not-a-uuid', _mi.phone(e), _mi.to_num(1), t);
  perform _mi.ok('B9-05: a non-uuid CallUUID: {"status":"invalid"}, no row',
    b = '{"status":"invalid"}'::jsonb
    and not exists (select 1 from screening_v2.phone_inbound_calls where plivo_call_uuid = 'not-a-uuid'));
  perform _mi.ok('B9-06: a null CallUUID: invalid',
    screening_v2.phone_callback_answer(null, _mi.phone(e), _mi.to_num(1), t) = '{"status":"invalid"}'::jsonb);
  a := _mi.ans('b9n', _mi.phone(e), null);
  b := _mi.ans('b9n', _mi.phone(e), 'infinity');
  img := _mi.ans('b9n', _mi.phone(e), '-infinity');
  perform _mi.ok('B9-07: a null, infinite or -infinite p_now: invalid and no row',
    a = '{"status":"invalid"}'::jsonb and b = '{"status":"invalid"}'::jsonb and img = '{"status":"invalid"}'::jsonb
    and _mi.inb('b9n') is null);
  perform _mi.ok('B9-08: window shut (21:00): greeting closed', (_mi.ans('b9c', _mi.phone(e), _mi.ist(0, 21, 0)) ->> 'greeting') = 'closed');
  perform _mi.ok('B9-09: 08:59:59: closed; 09:00: open',
    (_mi.ans('b9d', null, _mi.ist(0, 8, 59, 59)) ->> 'greeting') = 'closed'
    and (_mi.ans('b9e', null, _mi.ist(0, 9, 0)) ->> 'greeting') = 'open');
end
$c$);

select _mi.crit('AC-B10', 'the 121st inbound in an hour is limited', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); a jsonb;
begin
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, step, outcome, created_at, updated_at)
  select md5('m064i:b10:' || g)::uuid::text, 'open', 'done', 'no_key', t - make_interval(secs => g * 20), t
    from generate_series(1, 119) g;
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, step, outcome, created_at, updated_at)
  values (md5('m064i:b10:old')::uuid::text, 'open', 'done', 'no_key', t - interval '1 hour', t);
  a := _mi.ans('b10-120', null, t);
  perform _mi.ok('B10-01: 119 in the last hour (one more exactly an hour old): the 120th is open', a ->> 'greeting' = 'open', a::text);
  a := _mi.ans('b10-121', null, t + interval '1 second');
  perform _mi.ok('B10-02: the 121st inbound in an hour: limited (AC-B10)', a ->> 'greeting' = 'limited', a::text);
  perform _mi.ok('B10-03: its row: outcome rate_limited, step done (AC-B10)',
    (_mi.inb('b10-121')).outcome = 'rate_limited' and (_mi.inb('b10-121')).step = 'done');
  perform _mi.ok('B10-04: /digits on a limited row: stale', _mi.dig('b10-121', '1', null, t + interval '5 seconds') = '{"status":"stale"}'::jsonb);
end
$c$);

select _mi.crit('AC-B11', 'the 7th call in 24 h from one matched number is limited', $c$
declare e uuid := _mi.shape('b11', 'redial'); t constant timestamptz := _mi.ist(0, 12, 0); a jsonb; d text;
begin
  d := screening_v2.sha256_hex(_mi.phone(e));
  insert into screening_v2.phone_inbound_calls
    (plivo_call_uuid, greeting, step, outcome, caller_sha256, matched_candidate_id, matched_engagement_id, caller_valid, created_at, updated_at)
  select md5('m064i:b11:' || g)::uuid::text, 'open', 'done', 'no_key', d, (_mi.e(e)).candidate_id, e, true,
         t - make_interval(hours => g * 3), t
    from generate_series(1, 5) g;
  insert into screening_v2.phone_inbound_calls
    (plivo_call_uuid, greeting, step, outcome, caller_sha256, matched_candidate_id, matched_engagement_id, caller_valid, created_at, updated_at)
  values (md5('m064i:b11:old')::uuid::text, 'open', 'done', 'no_key', d, (_mi.e(e)).candidate_id, e, true, t - interval '24 hours', t);
  a := _mi.ans('b11-6', _mi.phone(e), t);
  perform _mi.ok('B11-01: 5 in 24 h (one more exactly 24 h old): the 6th is open', a ->> 'greeting' = 'open', a::text);
  a := _mi.ans('b11-7', _mi.phone(e), t + interval '1 second');
  perform _mi.ok('B11-02: the 7th in 24 h: limited, rate_limited (AC-B11)',
    a ->> 'greeting' = 'limited' and (_mi.inb('b11-7')).outcome = 'rate_limited', a::text);
  a := _mi.ans('b11-u', _mi.num(7777), t + interval '2 seconds');
  perform _mi.ok('B11-03: another (unmatched) caller at the same moment: open', a ->> 'greeting' = 'open', a::text);
end
$c$);

select _mi.crit('AC-B12', 'unmatched callers: no digest, no ids, the same greeting', $c$
declare
  t constant timestamptz := _mi.ist(0, 12, 0);
  m uuid := _mi.shape('b12-m', 'redial');
  o uuid := _mi.mk('b12-old'); f uuid := _mi.shape('b12-infra', 'infra_only');
  b7 uuid := _mi.mk('b12-7d'); b6 uuid := _mi.mk('b12-6d');
  g text; v_g2 text;
begin
  perform _mi.att(o, t - interval '8 days');
  perform _mi.att(b7, t - interval '7 days');
  perform _mi.att(b6, t - interval '7 days' + interval '1 second');
  g := _mi.ans('b12-m', _mi.phone(m), t) ->> 'greeting';
  perform _mi.ok('B12-01: a matched caller gets ids and the digest', (_mi.inb('b12-m')).matched_engagement_id = m
    and (_mi.inb('b12-m')).caller_sha256 = screening_v2.sha256_hex(_mi.phone(m)) and (_mi.inb('b12-m')).matched_candidate_id = (_mi.e(m)).candidate_id);
  v_g2 := _mi.ans('b12-n', _mi.num(8888), t) ->> 'greeting';
  perform _mi.ok('B12-02: no candidate on the number: no digest, no ids, same greeting (AC-B12)',
    v_g2 = g
    and (_mi.inb('b12-n')).caller_sha256 is null and (_mi.inb('b12-n')).matched_engagement_id is null
    and (_mi.inb('b12-n')).matched_candidate_id is null);
  v_g2 := _mi.ans('b12-o', _mi.phone(o), t) ->> 'greeting';
  perform _mi.ok('B12-03: not dialled in 7 days (8 days ago): unmatched, same greeting (AC-B12)',
    v_g2 = g and (_mi.inb('b12-o')).matched_engagement_id is null
    and (_mi.inb('b12-o')).caller_sha256 is null);
  v_g2 := _mi.ans('b12-f', _mi.phone(f), t) ->> 'greeting';
  perform _mi.ok('B12-04: only infra_deferred attempts: unmatched (AC-B12)',
    v_g2 = g and (_mi.inb('b12-f')).matched_engagement_id is null);
  perform _mi.ans('b12-7', _mi.phone(b7), t);
  perform _mi.ans('b12-6', _mi.phone(b6), t);
  perform _mi.ok('B12-05: a dial exactly 7 days ago: unmatched (created_at > p_now - 7 days)',
    (_mi.inb('b12-7')).id is not null and (_mi.inb('b12-7')).matched_engagement_id is null, _mi.inbj('b12-7')::text);
  perform _mi.ok('B12-06: a dial 7 days less 1 s ago: matched',
    (_mi.inb('b12-6')).matched_engagement_id = b6);
end
$c$);

select _mi.crit('AC-B13', 'two candidates on one number: the engagement of the newest counted attempt', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); a uuid; b uuid; c uuid;
begin
  a := _mi.mk('b13-a', 'eligible', null, null, _mi.num(4401));
  b := _mi.mk('b13-b', 'eligible', null, null, _mi.num(4401));
  c := _mi.mk('b13-c', 'eligible', null, null, _mi.num(4401));
  perform _mi.att(a, t - interval '3 days');
  perform _mi.att(b, t - interval '1 day');
  perform _mi.att(c, t - interval '2 hours', 'abandoned', null, 'initial', 'infra_deferred');
  perform _mi.ans('b13', _mi.num(4401), t);
  perform _mi.ok('B13-01: the newest counted attempt''s engagement is matched, an infra_deferred newer one ignored (AC-B13)',
    (_mi.inb('b13')).matched_engagement_id = b and (_mi.inb('b13')).matched_candidate_id = (_mi.e(b)).candidate_id);
end
$c$);

select _mi.crit('AC-B14', 'the line called: active, retired, released, unknown', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0);
begin
  perform _mi.ans('b14-a', null, t, _mi.to_num(1));
  perform _mi.ans('b14-r', null, t, _mi.to_num(2));
  perform _mi.ans('b14-x', null, t, _mi.to_num(3));
  perform _mi.ans('b14-u', null, t, _mi.to_num(4));
  perform _mi.ans('b14-s', null, t, '91' || substr(_mi.to_num(1), 4));
  perform _mi.ans('b14-n', null, t, null);
  perform _mi.ok('B14-01: To = an active line: caller_line_id = that row', (_mi.inb('b14-a')).caller_line_id = md5('m064i:line:cb1')::uuid);
  perform _mi.ok('B14-02: To = a retired line: caller_line_id = that row (AC-B14)', (_mi.inb('b14-r')).caller_line_id = md5('m064i:line:cb2')::uuid);
  perform _mi.ok('B14-03: To = a released line: null', (_mi.inb('b14-x')).caller_line_id is null);
  perform _mi.ok('B14-04: an unknown To: null (AC-B14)', (_mi.inb('b14-u')).caller_line_id is null);
  perform _mi.ok('B14-05: a To without the + (not the stored form): null', (_mi.inb('b14-s')).caller_line_id is null);
  perform _mi.ok('B14-06: a null To: null', (_mi.inb('b14-n')).caller_line_id is null);
  perform _mi.ok('B14-07: the greeting is the same for every To (AC-B14)',
    (select count(distinct greeting) from screening_v2.phone_inbound_calls where plivo_call_uuid in
      (_mi.cu('b14-a'), _mi.cu('b14-r'), _mi.cu('b14-x'), _mi.cu('b14-u'), _mi.cu('b14-s'), _mi.cu('b14-n'))) = 1);
end
$c$);

select _mi.crit('AC-B15', 'retention: older than 30 days, at most 50 a call, from /answer and /hangup', $c$
declare e uuid := _mi.shape('b15', 'redial'); t constant timestamptz := _mi.ist(0, 12, 0); d text;
begin
  d := screening_v2.sha256_hex(_mi.phone(e));
  insert into screening_v2.phone_inbound_calls
    (plivo_call_uuid, greeting, step, outcome, caller_sha256, matched_candidate_id, matched_engagement_id, caller_valid, created_at, updated_at)
  select md5('m064i:b15:' || g)::uuid::text, 'open', 'done', 'no_key', d, (_mi.e(e)).candidate_id, e, true,
         t - interval '31 days' - make_interval(secs => g), t - interval '31 days'
    from generate_series(1, 60) g;
  insert into screening_v2.phone_inbound_calls
    (plivo_call_uuid, greeting, step, outcome, caller_sha256, matched_candidate_id, matched_engagement_id, caller_valid, created_at, updated_at)
  values (md5('m064i:b15:edge')::uuid::text, 'open', 'done', 'no_key', d, (_mi.e(e)).candidate_id, e, true, t - interval '30 days', t - interval '30 days'),
         (md5('m064i:b15:new')::uuid::text, 'open', 'done', 'no_key', d, (_mi.e(e)).candidate_id, e, true, t - interval '29 days', t - interval '29 days');
  -- The shared CI database may hold inbound rows of other suites that are older than 30 days at this
  -- 2032 clock; retention would clear those first. Mark them already cleared (undone with the block) so
  -- the 50-row limit and the oldest-first order are measured on this fixture alone.
  update screening_v2.phone_inbound_calls
     set caller_sha256 = null, matched_candidate_id = null, identifiers_cleared_at = created_at
   where created_at < t - interval '30 days'
     and (caller_sha256 is not null or matched_candidate_id is not null)
     and plivo_call_uuid not in (select md5('m064i:b15:' || g)::uuid::text from generate_series(1, 60) g);
  perform _mi.ans('b15-1', null, t);
  perform _mi.ok('B15-01: one /answer clears exactly 50 old rows, the oldest first (AC-B15)',
    (select count(*) from screening_v2.phone_inbound_calls where plivo_call_uuid like '%' and identifiers_cleared_at = t) = 50
    and (select count(*) from screening_v2.phone_inbound_calls
          where plivo_call_uuid = any (select md5('m064i:b15:' || g)::uuid::text from generate_series(51, 60) g)
            and identifiers_cleared_at = t) = 10);
  perform _mi.ok('B15-02: a cleared row has no digest and no candidate id, keeps its engagement id, updated_at = p_now (AC-B15)',
    not exists (select 1 from screening_v2.phone_inbound_calls where identifiers_cleared_at = t
                  and (caller_sha256 is not null or matched_candidate_id is not null or updated_at <> t)));
  perform _mi.ok('B15-03: a row exactly 30 days old is untouched (AC-B15)',
    (select caller_sha256 from screening_v2.phone_inbound_calls where plivo_call_uuid = md5('m064i:b15:edge')::uuid::text) = d);
  perform screening_v2.phone_callback_hangup(_mi.cu('b15-1'), 3, t + interval '10 seconds');
  perform _mi.ok('B15-04: /hangup clears the remaining 10 (AC-B15)',
    (select count(*) from screening_v2.phone_inbound_calls
      where plivo_call_uuid = any (select md5('m064i:b15:' || g)::uuid::text from generate_series(1, 60) g)
        and identifiers_cleared_at is not null and caller_sha256 is null) = 60);
  perform _mi.ok('B15-05: the row exactly 30 days old at /answer is 30 days + 10 s old at /hangup, so /hangup clears it',
    (select caller_sha256 from screening_v2.phone_inbound_calls where plivo_call_uuid = md5('m064i:b15:edge')::uuid::text) is null);
  perform _mi.ok('B15-06: a row 29 days old keeps its digest',
    (select caller_sha256 from screening_v2.phone_inbound_calls where plivo_call_uuid = md5('m064i:b15:new')::uuid::text) = d);
end
$c$);

select _mi.crit('AC-B16', '/digits: no row, older than 180 s, or done: stale, no write', $c$
declare e uuid := _mi.shape('b16', 'redial'); t constant timestamptz := _mi.ist(0, 12, 0); img jsonb; d jsonb;
begin
  d := _mi.dig('b16-none', '1', _mi.phone(e), t);
  perform _mi.ok('B16-01: no row: stale (AC-B16, AC-B28)', d = '{"status":"stale"}'::jsonb
    and _mi.inb('b16-none') is null);
  perform _mi.ans('b16-180', _mi.phone(e), t); img := _mi.inbj('b16-180');
  d := _mi.dig('b16-180', '1', _mi.phone(e), t + interval '180 seconds');
  perform _mi.ok('B16-02: exactly 180 s after /answer: stale, row unchanged (AC-B16)', d = '{"status":"stale"}'::jsonb and _mi.inbj('b16-180') = img, d::text);
  perform _mi.ans('b16-179', _mi.phone(e), t);
  d := _mi.dig('b16-179', '9', _mi.phone(e), t + interval '179.999 seconds');
  perform _mi.ok('B16-03: 179.999 s after /answer: not stale', d = _mi.say('confirm9', null), d::text);
  perform _mi.ans('b16-done', _mi.phone(e), t);
  perform _mi.dig('b16-done', '5', _mi.phone(e), t + interval '5 seconds');
  img := _mi.inbj('b16-done');
  d := _mi.dig('b16-done', '1', _mi.phone(e), t + interval '6 seconds');
  perform _mi.ok('B16-04: step done: stale, row unchanged (AC-B16)', d = '{"status":"stale"}'::jsonb and _mi.inbj('b16-done') = img, d::text);
  perform _mi.ok('B16-05: a non-uuid CallUUID on /digits: stale, no write',
    screening_v2.phone_callback_digits('nope', '1', null, t) = '{"status":"stale"}'::jsonb);
  perform _mi.ans('b16-early', _mi.phone(e), t);
  d := _mi.dig('b16-early', '9', _mi.phone(e), t - interval '1 second');
  perform _mi.ok('B16-06: digits stamped before the answer instant (clock skew) are not stale', d = _mi.say('confirm9', null), d::text);
end
$c$);

select _mi.crit('AC-B17', 'a double press 1: one stamp', $c$
declare e uuid := _mi.shape('b17', 'redial'); t constant timestamptz := _mi.ist(0, 12, 0); d jsonb;
begin
  perform _mi.ans('b17', _mi.phone(e), t - interval '30 seconds');
  d := _mi.dig('b17', '1', _mi.phone(e), t);
  perform _mi.ok('B17-01: first press 1: press1 stamped', d = _mi.say('press1', 'stamped'), d::text);
  d := _mi.dig('b17', '1', _mi.phone(e), t + interval '1 second');
  perform _mi.ok('B17-02: second press 1 on the same call: stale (AC-B17)', d = '{"status":"stale"}'::jsonb, d::text);
  perform _mi.ok('B17-03: exactly one stamp for the engagement (AC-B17)',
    (select count(*) from screening_v2.phone_inbound_calls where callback_engagement_id = e) = 1);
end
$c$);

select _mi.crit('AC-B18', 'press 1 unmatched', $c$
declare e uuid := _mi.shape('b18', 'redial'); t constant timestamptz := _mi.ist(0, 12, 0); d jsonb; img jsonb := _mi.img(_mi.eng('b18'));
  l0 bigint;
begin
  -- baseline: the shared CI database may already hold call-back ledger rows of other suites
  select count(*) into l0 from screening_v2.phone_call_events where provider_event_id like 'callback:%';
  perform _mi.ans('b18', _mi.num(5151), t - interval '30 seconds');
  d := _mi.dig('b18', '1', _mi.num(5151), t);
  perform _mi.ok('B18-01: press 1 from a number with no candidate: press1, outcome unmatched (AC-B18)',
    d = _mi.say('press1', 'unmatched') and (_mi.inb('b18')).outcome = 'unmatched' and (_mi.inb('b18')).key_pressed = '1', d::text);
  perform _mi.ok('B18-02: no engagement written, no stamp (AC-B18)', _mi.img(e) = img and (_mi.inb('b18')).callback_at is null
    and (select count(*) from screening_v2.phone_call_events where provider_event_id like 'callback:%') = l0);
  perform _mi.ans('b18-b', null, t - interval '30 seconds');
  d := _mi.dig('b18-b', '1', null, t);
  perform _mi.ok('B18-03: press 1 with no From at all: unmatched', d = _mi.say('press1', 'unmatched'), d::text);
end
$c$);

select _mi.crit('AC-B19', 'press 1 on an eligible due cycle: stamped; the call-back lane lists it for 10 minutes', $c$
declare e uuid := _mi.shape('b19', 'redial'); t constant timestamptz := _mi.ist(0, 12, 0); r jsonb; f uuid;
begin
  perform _mi.ok('B19-00: the fixture is dialable before the press', screening_v2.phone_due_row_dialable(e, t));
  r := _mi.press1('b19', e, t);
  perform _mi.ok('B19-01: press1, outcome stamped (AC-B19)', r -> 'dig' = _mi.say('press1', 'stamped'), r::text);
  perform _mi.ok('B19-02: the row carries callback_at = p_now and callback_engagement_id (AC-B19)',
    (_mi.inb('b19')).callback_at = t and (_mi.inb('b19')).callback_engagement_id = e and (_mi.inb('b19')).outcome = 'stamped');
  perform _mi.ok('B19-03: a due eligible row is not rewritten and gets no ledger row', (r ->> 'same')::boolean and (r ->> 'led')::bigint = 0, r::text);
  perform _mi.ok('B19-04: phone_callback_honoured is true at once and 9:59 later, false at 10:00',
    screening_v2.phone_callback_honoured(e, t) and screening_v2.phone_callback_honoured(e, t + interval '9 minutes 59 seconds')
    and not screening_v2.phone_callback_honoured(e, t + interval '10 minutes'));
  perform _mi.ok('B19-05: phone_callback_honoured is false before the stamp', not screening_v2.phone_callback_honoured(e, t - interval '1 second'));
  perform _mi.ok('B19-06: list_phone_callback_due lists it at +1 s and at +9:59 (AC-B19)',
    e in (select id from screening_v2.list_phone_callback_due(t + interval '1 second', 5, 120, false))
    and e in (select id from screening_v2.list_phone_callback_due(t + interval '9 minutes 59 seconds', 5, 120, false)));
  perform _mi.ok('B19-07: not at +10:00 (AC-B19)',
    e not in (select id from screening_v2.list_phone_callback_due(t + interval '10 minutes', 5, 120, false)));
  f := _mi.mk('b19-f2');
  perform _mi.att(e, t + interval '1 minute');
  perform _mi.ok('B19-08: not after an attempt exists (AC-B19)',
    e not in (select id from screening_v2.list_phone_callback_due(t + interval '2 minutes', 5, 120, false))
    and not screening_v2.phone_callback_honoured(e, t + interval '2 minutes'));
end
$c$);

select _mi.crit('X-B-DUE', 'list_phone_callback_due: lane rules', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); e uuid; i integer; ids uuid[];
begin
  for i in 1..7 loop
    e := _mi.shape('xbd-' || i, 'redial');
    perform _mi.cbstamp('xbd-' || i, e, t - make_interval(secs => 70 - i * 10));
  end loop;
  select array_agg(id order by ord) into ids from screening_v2.list_phone_callback_due(t, 99, 120, false) with ordinality d(id, s, c, r, se, n, na, u, ord);
  perform _mi.ok('XBD-01: the limit is clamped to 5 and rows come oldest stamp first',
    ids = array[_mi.eng('xbd-1'), _mi.eng('xbd-2'), _mi.eng('xbd-3'), _mi.eng('xbd-4'), _mi.eng('xbd-5')], ids::text);
  perform _mi.ok('XBD-02: limit 0 or null still answers one row (clamp 1..5)',
    (select count(*) from screening_v2.list_phone_callback_due(t, 0, 120, false)) = 1
    and (select count(*) from screening_v2.list_phone_callback_due(t, null, 120, false)) = 5);
  perform _mi.ok('XBD-03: outside the window: nothing', not exists (select 1 from screening_v2.list_phone_callback_due(_mi.ist(0, 21, 0), 5, 120, false)));
end
$c$);

select _mi.crit('AC-B20', 'press 1 from awaiting_retry: one ledger row, brought forward, stamped', $c$
declare e uuid := _mi.shape('b20', 'awaiting'); t constant timestamptz := _mi.ist(0, 12, 0); r jsonb; v_last uuid; ev record;
begin
  select id into v_last from screening_v2.phone_call_attempts where engagement_id = e order by admitted_at desc, attempt_seq desc limit 1;
  r := _mi.press1('b20', e, t);
  perform _mi.ok('B20-01: press1 stamped (AC-B20)', r -> 'dig' = _mi.say('press1', 'stamped'), r::text);
  perform _mi.ok('B20-02: engagement eligible / call_now, next_eligible_at = p_now, version + 1 (AC-B20)',
    (_mi.e(e)).state = 'eligible' and (_mi.e(e)).state_reason = 'call_now' and (_mi.e(e)).next_eligible_at = t
    and (_mi.e(e)).version = (r -> 'before' ->> 'version')::integer + 1 and (_mi.e(e)).updated_at = t, _mi.img(e)::text);
  select * into ev from screening_v2.phone_call_events where engagement_id = e and provider_event_id like 'callback:%';
  perform _mi.ok('B20-03: exactly one ledger row callback:<eng>:<last attempt>, engagement.call_now_retry, internal, applied (AC-B20)',
    _mi.cbledger(e) = 1 and ev.provider_event_id = 'callback:' || e::text || ':' || v_last::text
    and ev.event_type = 'engagement.call_now_retry' and ev.source = 'internal' and ev.applied and ev.attempt_id is null);
  perform _mi.ok('B20-04: its metadata is exactly prior_state / reason / site = callback_line',
    ev.metadata = '{"prior_state":"awaiting_retry","reason":"callback_line","site":"callback_line"}'::jsonb, ev.metadata::text);
  perform _mi.ok('B20-05: the brought-forward row is listed by list_phone_due and the call-back lane',
    _mi.listed(e, t + interval '1 second') and e in (select id from screening_v2.list_phone_callback_due(t + interval '1 second', 5, 120, false)));
end
$c$);

select _mi.crit('AC-B21', 'press 1 against today''s holds', $c$
declare
  t constant timestamptz := _mi.ist(0, 12, 0);
  e uuid; r jsonb;
begin
  -- early hang-up today: eligible with tomorrow's opening.
  e := _mi.mk('b21-hang', 'eligible', _mi.ist(0, 11, 1), null, null, 'resume_parsing', 'enabled', _mi.ist(1, 9, 0), 'abandoned_pre_disclosure');
  perform _mi.att(e, _mi.ist(0, 11, 0), 'ended', 'abandoned_pre_disclosure');
  update screening_v2.phone_call_attempts set answered_at = _mi.ist(0, 11, 0) + interval '5 seconds' where engagement_id = e;
  r := _mi.press1('b21-hang', e, t);
  perform _mi.ok('B21-01: after an early hang-up today: stamped, next_eligible_at brought to p_now (AC-B21)',
    r -> 'dig' = _mi.say('press1', 'stamped') and (_mi.e(e)).next_eligible_at = t, r::text);
  -- first decline that the sweep made eligible.
  e := _mi.mk('b21-decl', 'eligible', _mi.ist(0, 16, 1), null, null, 'resume_parsing', 'enabled', _mi.ist(1, 9, 0), 'same_day_retry_due');
  perform _mi.att(e, _mi.ist(0, 10, 0), 'ended', 'busy');
  update screening_v2.phone_call_attempts set rejection = 'declined', dial_started_at = _mi.ist(0, 10, 0) where engagement_id = e;
  update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
  r := _mi.press1('b21-decl', e, _mi.ist(0, 16, 30));
  perform _mi.ok('B21-02: after a first decline the sweep made eligible: brought forward, stamped (AC-B21)',
    r -> 'dig' = _mi.say('press1', 'stamped') and (_mi.e(e)).next_eligible_at = _mi.ist(0, 16, 30), r::text);
  -- an infra back-off hold.
  e := _mi.mk('b21-infra', 'eligible', _mi.ist(0, 11, 40), null, null, 'resume_parsing', 'enabled', t + interval '1 hour', null);
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  perform _mi.att(e, _mi.ist(0, 11, 40), 'abandoned', null, 'no_answer_retry', 'infra_deferred');
  r := _mi.press1('b21-infra', e, t);
  perform _mi.ok('B21-03: an infra back-off hold: soon, nothing moved (AC-B21)', _mi.rung_ok(r, e, 'soon'), r::text);
  -- a pending question generation (v_grace) wins even over call_now.
  e := _mi.mk('b21-grace', 'eligible', _mi.ist(0, 11, 55), null, null, 'resume_parsing', 'enabled', t + interval '5 minutes', 'call_now');
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  insert into screening_v2.job_queue (name, payload, status, dedup_key, created_at)
  values ('candidate.questions', '{}'::jsonb, 'pending', 'candidate-questions:' || (select link from _mi.fx where tag = 'b21-grace'), t - interval '60 seconds');
  r := _mi.press1('b21-grace', e, t);
  perform _mi.ok('B21-04: a pending question generation: soon, nothing moved (AC-B21)', _mi.rung_ok(r, e, 'soon'), r::text);
  -- a callback_deferred_in_call hold.
  e := _mi.mk('b21-defer', 'eligible', _mi.ist(0, 11, 50), null, null, 'resume_parsing', 'enabled', t + interval '2 hours', 'callback_deferred_in_call');
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  r := _mi.press1('b21-defer', e, t);
  perform _mi.ok('B21-05: a callback_deferred_in_call hold: soon, nothing moved (AC-B21)', _mi.rung_ok(r, e, 'soon'), r::text);
  -- the shape needs TODAY's attempt: the same hang-up yesterday with tomorrow's opening is a kept hold.
  e := _mi.mk('b21-hang-old', 'eligible', _mi.ist(-1, 11, 1), null, null, 'resume_parsing', 'enabled', _mi.ist(1, 9, 0), 'abandoned_pre_disclosure');
  perform _mi.att(e, _mi.ist(-1, 11, 0), 'ended', 'abandoned_pre_disclosure');
  r := _mi.press1('b21-hang-old', e, t);
  perform _mi.ok('B21-06: a hold whose hang-up was on an earlier day is kept: soon (v_shape needs today''s attempt)',
    _mi.rung_ok(r, e, 'soon'), r::text);
end
$c$);

-- A candidate id that belongs to no caller in these blocks (the owner of a line suppression).
create function _mi.c9_none_cand() returns uuid language plpgsql as $$
declare v uuid := md5('m064i:cand:b22-supl-owner')::uuid;
begin
  if not exists (select 1 from screening_v2.candidates where id = v) then
    perform _mi.mk('b22-supl-owner');
  end if;
  return v;
end;
$$;

select _mi.crit('AC-B22', 'every other rung answers press1 and writes only the outcome', $c$
declare
  t constant timestamptz := _mi.ist(0, 12, 0);
  e uuid; e2 uuid; r jsonb; att uuid;
begin
  -- again
  e := _mi.shape('b22-again', 'redial');
  r := _mi.press1('b22-again-1', e, t);
  r := _mi.press1('b22-again-2', e, t + interval '2 minutes');
  perform _mi.ok('B22-01: a second call within 10 min of a stamp: again, only the outcome written',
    r -> 'dig' = _mi.say('press1', 'again') and (r -> 'row' ->> 'outcome') = 'again' and (r ->> 'same')::boolean
    and r -> 'row' ->> 'callback_at' is null, r::text);
  -- in_call
  e := _mi.shape('b22-incall', 'redial');
  att := _mi.live(e, t - interval '1 minute', 'no_answer_retry');
  r := _mi.press1('b22-incall', e, t);
  perform _mi.ok('B22-02: a live dial: in_call (AC-B22)', _mi.rung_ok(r, e, 'in_call'), r::text);
  -- closed: terminal
  e := _mi.shape('b22-term', 'terminal');
  r := _mi.press1('b22-term', e, t);
  perform _mi.ok('B22-03: cycle terminal: closed (AC-B22, T3a)', _mi.rung_ok(r, e, 'closed'), r::text);
  -- closed: suppressed line
  e := _mi.shape('b22-supl', 'redial');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values (_mi.c9_none_cand(), screening_v2.sha256_hex(_mi.phone(e)), 'operator', 'operator');
  r := _mi.press1('b22-supl', e, t);
  perform _mi.ok('B22-04: a suppressed line: closed (AC-B22, T3a)', _mi.rung_ok(r, e, 'closed'), r::text);
  -- closed: suppressed person
  e := _mi.shape('b22-supp', 'redial');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values ((_mi.e(e)).candidate_id, screening_v2.sha256_hex(_mi.num(6060)), 'operator', 'operator');
  r := _mi.press1('b22-supp', e, t);
  perform _mi.ok('B22-05: a suppressed person: closed (AC-B22)', _mi.rung_ok(r, e, 'closed'), r::text);
  -- closed: 3 dials
  e := _mi.shape('b22-three', 'redial');
  perform _mi.att(e, _mi.ist(-3, 11, 0)); perform _mi.att(e, _mi.ist(-2, 11, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 2 where id = e;
  r := _mi.press1('b22-three', e, t);
  perform _mi.ok('B22-06: three dials in the cycle: closed (AC-B22, T3a)', _mi.rung_ok(r, e, 'closed'), r::text);
  -- closed: no-answer budget used
  e := _mi.shape('b22-budget', 'redial');
  update screening_v2.phone_engagements set no_answer_limit = 1 where id = e;
  r := _mi.press1('b22-budget', e, t);
  perform _mi.ok('B22-07: no-answer budget used: closed (AC-B22)', _mi.rung_ok(r, e, 'closed'), r::text);
  -- closed: number changed since /answer
  e := _mi.shape('b22-numchg', 'redial');
  perform _mi.ans('b22-numchg', _mi.phone(e), t - interval '30 seconds');
  update screening_v2.candidates set phone_e164 = _mi.num(6161) where id = (_mi.e(e)).candidate_id;
  r := jsonb_build_object('dig', _mi.dig('b22-numchg', '1', _mi.num(6161), t));
  perform _mi.ok('B22-08: the number changed between /answer and /digits: closed (AC-B22, T3a)',
    r -> 'dig' = _mi.say('press1', 'closed') and (_mi.inb('b22-numchg')).outcome = 'closed', r::text);
  -- closed: invalid number on file
  e := _mi.shape('b22-inval', 'redial');
  update screening_v2.candidates set phone_valid = false where id = (_mi.e(e)).candidate_id;
  r := _mi.press1('b22-inval', e, t);
  perform _mi.ok('B22-09: the candidate''s number is marked invalid: closed', _mi.rung_ok(r, e, 'closed'), r::text);
  -- booked
  e := _mi.shape('b22-booked', 'scheduled');
  r := _mi.press1('b22-booked', e, t);
  perform _mi.ok('B22-10: a booked call (voice): booked (AC-B22)', _mi.rung_ok(r, e, 'booked'), r::text);
  e := _mi.shape('b22-appt', 'appt_live');
  r := _mi.press1('b22-appt', e, t);
  perform _mi.ok('B22-11: an eligible row with a live appointment: booked', _mi.rung_ok(r, e, 'booked'), r::text);
  -- soon: pending_prereqs
  e := _mi.mk('b22-prereq', 'pending_prereqs');
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  r := _mi.press1('b22-prereq', e, t);
  perform _mi.ok('B22-12: pending_prereqs: soon (AC-B22)', _mi.rung_ok(r, e, 'soon'), r::text);
  -- soon: consent withdrawn
  e := _mi.shape('b22-consent', 'redial');
  insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
  select (_mi.e(e)).candidate_id, 'withdrawn', v::screening_v2.consent_type[], '2031-01-01.1', _mi.ist(-1, 12, 0)
    from _mi.cfg where k = 'required';
  r := _mi.press1('b22-consent', e, t);
  perform _mi.ok('B22-13: consent withdrawn: soon', _mi.rung_ok(r, e, 'soon'), r::text);
  -- out_of_hours: the window closes between /answer (20:59:50) and /digits (21:00:10)
  e := _mi.shape('b22-ooh', 'redial');
  r := _mi.press1('b22-ooh', e, _mi.ist(0, 21, 0, 20));
  perform _mi.ok('B22-14: the window closed between answer and digits: out_of_hours (AC-B22)',
    r -> 'ans' ->> 'greeting' = 'open' and _mi.rung_ok(r, e, 'out_of_hours'), r::text);
  -- tomorrow: 2 dials today
  e := _mi.mk('b22-two', 'eligible');   -- two dials, both today (a third in the cycle would be the 3-dial close)
  perform _mi.att(e, _mi.ist(0, 9, 10)); perform _mi.att(e, _mi.ist(0, 10, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 2, no_answer_limit = 3 where id = e;
  r := _mi.press1('b22-two', e, t);
  perform _mi.ok('B22-15: two dials today: tomorrow (AC-B22)', _mi.rung_ok(r, e, 'tomorrow'), r::text);
  -- tomorrow: Guard B (another engagement of the same person dialled today)
  e := _mi.mk('b22-gb', 'eligible');
  e2 := _mi.mk('b22-gb-2', 'eligible', null, (_mi.e(e)).candidate_id);
  perform _mi.att(e2, _mi.ist(0, 9, 10));
  perform _mi.att(e, _mi.ist(0, 10, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
  r := _mi.press1('b22-gb', e, t);
  perform _mi.ok('B22-16: Guard B: tomorrow (AC-B22)', _mi.rung_ok(r, e, 'tomorrow'), r::text);
end
$c$);


select _mi.crit('AC-B22-holds', 'press 1 under the dialler-wide holds: soon, nothing written (T3b)', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); e uuid; r jsonb;
begin
  -- operator halt, from awaiting_retry (T3b)
  e := _mi.shape('b22h-halt', 'awaiting');
  update screening_v2.phone_control set halted_at = t - interval '1 hour', halt_reason = 'operator_pause',
         halt_actor_id = '00000000-0000-4000-8000-0000000000ad' where control_key = 'default';
  r := _mi.press1('b22h-halt', e, t);
  perform _mi.ok('B22H-01: halted: soon, the engagement row image unchanged, no callback ledger row (AC-B22, AC-B23, T3b)',
    _mi.rung_ok(r, e, 'soon'), r::text);
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  -- armed test gate
  e := _mi.shape('b22h-gate', 'awaiting');
  insert into screening_v2.phone_test_gates (candidate_id, engagement_id, actor_id, request_id, expires_at)
  select cand, eng, '00000000-0000-4000-8000-0000000000ad', 'm064i-b22h-gate', t + interval '1 hour'
    from _mi.fx where tag = 'b22h-gate';
  r := _mi.press1('b22h-gate', e, t);
  perform _mi.ok('B22H-02: an armed test gate: soon, unchanged (AC-B22)', _mi.rung_ok(r, e, 'soon'), r::text);
  update screening_v2.phone_test_gates set consumed_at = now() where request_id = 'm064i-b22h-gate';
  -- fleet cap
  e := _mi.shape('b22h-fleet', 'awaiting');
  perform _mi.fleet_fill(screening_v2.phone_max_daily_dials());
  r := _mi.press1('b22h-fleet', e, t);
  perform _mi.ok('B22H-03: the fleet cap reached: soon, unchanged (AC-B22)', _mi.rung_ok(r, e, 'soon'), r::text);
end
$c$);

select _mi.crit('AC-B23', 'soon from awaiting_retry when the final dialable check fails: everything undone', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); e uuid; r jsonb;
begin
  e := _mi.shape('b23', 'awaiting');
  perform _mi.wa_stop(e, t - interval '1 hour');
  perform _mi.ok('B23-00: the WhatsApp gate does not pass for the fixture', screening_v2.phone_whatsapp_gate(e, 'no_answer_retry', t) <> 'ok');
  r := _mi.press1('b23', e, t);
  perform _mi.ok('B23-01: WhatsApp gate not passed: soon, engagement image unchanged, no ledger row (AC-B22 undone, AC-B23)',
    _mi.rung_ok(r, e, 'soon'), r::text);
end
$c$);

select _mi.crit('AC-B44', 'press 1 with a WhatsApp booking (design-attack-v4 N9 fixture rules)', $c$
declare
  t constant timestamptz := _mi.ist(0, 12, 0);   -- fixture now: inside 11:00-20:00 IST (rule 3)
  v_prev timestamptz := (select ever_on_at from screening_v2.whatsapp_control where control_key = 'default');
  e uuid; r jsonb; ap jsonb; v_ap uuid;
  s2 constant timestamptz := _mi.ist(0, 10, 45);  -- (ii) slot 10:45-11:00, ends_at = now - 1 h, same IST day
begin
  -- rule (1): WhatsApp marked as once on, every switch left off; proven by reading it back.
  update screening_v2.whatsapp_control set ever_on_at = t - interval '1 day' where control_key = 'default';
  perform _mi.ok('B44-00: whatsapp_control.ever_on_at reads back as fixture now - 1 day (rule 1)',
    (select ever_on_at from screening_v2.whatsapp_control where control_key = 'default') = t - interval '1 day');
  -- (i) scheduled, live candidate_whatsapp appointment 15:00-15:15 the same day (rules 2, 3, 5)
  e := _mi.mk('b44-i', 'scheduled', null, null, null, 'resume_parsing', 'enabled', _mi.ist(0, 15, 0), 'appointment');
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (e, _mi.ist(0, 15, 0), _mi.ist(0, 15, 15), date '2032-03-10', 'scheduled', 'candidate_whatsapp',
          _mi.ist(0, 15, 15), _mi.ist(0, 15, 15))
  returning id into v_ap;
  select to_jsonb(a) into ap from screening_v2.phone_appointments a where a.id = v_ap;
  perform _mi.ok('B44-01: (i) the appointment''s created_at and updated_at read back as inserted (no trigger overwrote them)',
    (ap ->> 'updated_at')::timestamptz = _mi.ist(0, 15, 15) and (ap ->> 'created_at')::timestamptz = _mi.ist(0, 15, 15), ap::text);
  perform _mi.ok('B44-02: (i) no whatsapp_threads row for the link (rule 4)',
    not exists (select 1 from screening_v2.whatsapp_threads w where w.application_link_id = (select link from _mi.fx where tag = 'b44-i')));
  r := _mi.press1('b44-i', e, t);
  perform _mi.ok('B44-03: (i) a live WhatsApp booking: booked, engagement unchanged, no ledger row (AC-B44 i)', _mi.rung_ok(r, e, 'booked'), r::text);
  perform _mi.ok('B44-04: (i) the appointment is unchanged (AC-B44 i)',
    (select to_jsonb(a) from screening_v2.phone_appointments a where a.id = v_ap) = ap);
  -- (ii) awaiting_retry, newest appointment candidate_whatsapp, missed, ends_at = now - 1 h
  e := _mi.mk('b44-ii', 'awaiting_retry', null, null, null, 'resume_parsing', 'enabled', null, 'no_answer');
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (e, s2, s2 + interval '15 minutes', date '2032-03-10', 'missed', 'candidate_whatsapp',
          s2 + interval '15 minutes', s2 + interval '15 minutes')
  returning id into v_ap;
  perform _mi.ok('B44-05: (ii) the missed appointment''s updated_at reads back as its ends_at (rule 2)',
    (select updated_at from screening_v2.phone_appointments where id = v_ap) = t - interval '1 hour'
    and (select ends_at from screening_v2.phone_appointments where id = v_ap) = t - interval '1 hour');
  perform _mi.ok('B44-06: (ii) the booking wait holds the row: phone_whatsapp_gate answers wa_deferred',
    screening_v2.phone_whatsapp_gate(e, 'no_answer_retry', t) = 'wa_deferred',
    screening_v2.phone_whatsapp_gate(e, 'no_answer_retry', t));
  r := _mi.press1('b44-ii', e, t);
  perform _mi.ok('B44-07: (ii) inside the booking wait: soon, engagement row image unchanged, no ledger row (AC-B44 ii)',
    _mi.rung_ok(r, e, 'soon'), r::text);
  -- (iii) a SECOND engagement built exactly as (ii), with no appointment row at all
  e := _mi.mk('b44-iii', 'awaiting_retry', null, null, null, 'resume_parsing', 'enabled', null, 'no_answer');
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
  perform _mi.ok('B44-08: (iii) the same shape without the appointment passes the WhatsApp gate',
    screening_v2.phone_whatsapp_gate(e, 'no_answer_retry', t) = 'ok', screening_v2.phone_whatsapp_gate(e, 'no_answer_retry', t));
  r := _mi.press1('b44-iii', e, t);
  perform _mi.ok('B44-09: (iii) the separate engagement without the appointment: stamped (AC-B44 iii)',
    r -> 'dig' = _mi.say('press1', 'stamped'), r::text);
  update screening_v2.whatsapp_control set ever_on_at = v_prev where control_key = 'default';
  perform _mi.ok('B44-10: ever_on_at is put back to its previous value at the end of the block (rule 1)',
    (select ever_on_at from screening_v2.whatsapp_control where control_key = 'default') is not distinct from v_prev);
end
$c$);

select _mi.crit('AC-B24', '9 then 9: suppression for the digest, both candidates'' dials stopped, two audit rows', $c$
declare
  t constant timestamptz := _mi.ist(0, 12, 0);
  a uuid; b uuid; d jsonb; aa uuid; ab uuid; n0 bigint; s0 bigint; o0 bigint;
  v_num text := _mi.num(4242);
begin
  a := _mi.mk('b24-a', 'eligible', null, null, v_num);
  b := _mi.mk('b24-b', 'eligible', null, null, v_num);
  aa := _mi.att(a, t - interval '1 day');
  ab := _mi.att(b, t - interval '20 days');
  insert into screening_v2.job_queue (name, payload, status, dedup_key)
  values ('phone.dial', '{}'::jsonb, 'pending', 'phone.dial:' || aa::text),
         ('phone.dial', '{}'::jsonb, 'delayed', 'phone.dial:' || ab::text);
  select count(*) into n0 from screening_v2.audit_events where action = 'phone_suppression_added';
  -- baseline of every other audit action (the shared CI database already holds rows of other suites)
  select count(*) into o0 from screening_v2.audit_events where action is distinct from 'phone_suppression_added';
  perform _mi.ans('b24', v_num, t - interval '30 seconds');
  d := _mi.dig('b24', '9', v_num, t - interval '20 seconds');
  perform _mi.ok('B24-01: press 9: confirm9, outcome JSON null while confirm_9 (AC-B24, S1)',
    d = _mi.say('confirm9', null) and (_mi.inb('b24')).step = 'confirm_9' and (_mi.inb('b24')).key_pressed = '9', d::text);
  perform _mi.ok('B24-01b: the S1 answer carries the outcome key even when null', d ? 'outcome', d::text);
  d := _mi.dig('b24', '9', v_num, t);
  perform _mi.ok('B24-02: then 9: optout_done, outcome opted_out (AC-B24, T3c)',
    d = _mi.say('optout_done', 'opted_out') and (_mi.inb('b24')).outcome = 'opted_out' and (_mi.inb('b24')).step = 'done', d::text);
  perform _mi.ok('B24-03: exactly one suppression row, for the number''s digest (AC-B24, T3c)',
    (select count(*) from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex(v_num)) = 1);
  perform _mi.ok('B24-04: the pending and delayed phone.dial jobs of both candidates are failed (AC-B24)',
    (select count(*) from screening_v2.job_queue where dedup_key in ('phone.dial:' || aa::text, 'phone.dial:' || ab::text)
        and status = 'failed') = 2);
  perform _mi.ok('B24-05: exactly two phone_suppression_added audit rows, one per candidate (AC-B24)',
    (select count(*) from screening_v2.audit_events where action = 'phone_suppression_added') - n0 = 2
    and exists (select 1 from screening_v2.audit_events where action = 'phone_suppression_added' and target_id = (_mi.e(a)).candidate_id::text)
    and exists (select 1 from screening_v2.audit_events where action = 'phone_suppression_added' and target_id = (_mi.e(b)).candidate_id::text));
  perform _mi.ok('B24-06: the call-back functions wrote no audit row of any action other than phone_suppression_added',
    (select count(*) from screening_v2.audit_events where action is distinct from 'phone_suppression_added') = o0,
    format('%s other audit rows before, %s after', o0,
           (select count(*) from screening_v2.audit_events where action is distinct from 'phone_suppression_added')));
  perform _mi.ok('B24-07: admission then refuses as suppressed (AC-B24)', _mi.admit(a, t + interval '1 minute') = 'suppressed',
    _mi.admit(a, t + interval '1 minute'));
  perform _mi.ok('B24-08: the engagement rows are untouched by the opt-out', (_mi.e(a)).state = 'eligible' and (_mi.e(b)).state = 'eligible');
end
$c$);

select _mi.crit('AC-B24-nocand', '9 then 9 from a number nobody has: no write outside the inbound row', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); d jsonb; s0 bigint; a0 bigint; j0 bigint; e0 bigint; v_num text := _mi.num(4343);
begin
  select count(*) into s0 from screening_v2.phone_suppressions;
  select count(*) into a0 from screening_v2.audit_events;
  select count(*) into j0 from screening_v2.job_queue where status = 'failed';
  select count(*) into e0 from screening_v2.phone_call_events;
  perform _mi.ans('b24n', v_num, t - interval '30 seconds');
  perform _mi.dig('b24n', '9', v_num, t - interval '20 seconds');
  d := _mi.dig('b24n', '9', v_num, t);
  perform _mi.ok('B24N-01: optout_done (the same answer as a matched caller''s), outcome opt_out_no_candidate (AC-B24, T2 shape)',
    d = _mi.say('optout_done', 'opt_out_no_candidate'), d::text);
  perform _mi.ok('B24N-02: no row in any other table (suppressions, audit, jobs, ledger) (AC-B24)',
    (select count(*) from screening_v2.phone_suppressions) = s0 and (select count(*) from screening_v2.audit_events) = a0
    and (select count(*) from screening_v2.job_queue where status = 'failed') = j0
    and (select count(*) from screening_v2.phone_call_events) = e0);
end
$c$);

select _mi.crit('AC-B25', 'press 9 then another key or silence: opt_out_cancelled', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); e uuid; d jsonb; k text; i integer := 0; v_h text;
begin
  -- one engagement per key: a 7th call in 24 h from one matched number would be rate limited (AC-B11)
  foreach k in array array['1', '2', '0', '*', '#', 'x', '', '99'] loop
    i := i + 1;
    e := _mi.shape('b25-k' || i, 'redial');
    perform _mi.ans('b25-' || k, _mi.phone(e), t - interval '30 seconds');
    perform _mi.dig('b25-' || k, '9', _mi.phone(e), t - interval '20 seconds');
    d := _mi.dig('b25-' || k, k, _mi.phone(e), t);
    perform _mi.ok(format('B25-01: 9 then %L: goodbye, opt_out_cancelled, no suppression (AC-B25)', k),
      d = _mi.say('goodbye', 'opt_out_cancelled') and (_mi.inb('b25-' || k)).outcome = 'opt_out_cancelled'
      and not exists (select 1 from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex(_mi.phone(e))), d::text);
  end loop;
  e := _mi.shape('b25-kn', 'redial');
  perform _mi.ans('b25-null', _mi.phone(e), t - interval '30 seconds');
  perform _mi.dig('b25-null', '9', _mi.phone(e), t - interval '20 seconds');
  d := _mi.dig('b25-null', null, _mi.phone(e), t);
  perform _mi.ok('B25-02: 9 then null digits: goodbye, opt_out_cancelled', d = _mi.say('goodbye', 'opt_out_cancelled'), d::text);
  e := _mi.shape('b25-ks', 'redial');
  perform _mi.ans('b25-sil', _mi.phone(e), t - interval '30 seconds');
  perform _mi.dig('b25-sil', '9', _mi.phone(e), t - interval '20 seconds');
  v_h := screening_v2.phone_callback_hangup(_mi.cu('b25-sil'), 30, t + interval '10 seconds');
  perform _mi.ok('B25-03: 9 then silence: /hangup answers ok and sets opt_out_cancelled (AC-B25)',
    v_h = 'ok'
    and (_mi.inb('b25-sil')).outcome = 'opt_out_cancelled' and (_mi.inb('b25-sil')).step = 'done');
end
$c$);

select _mi.crit('AC-B26', '9 then 9: already suppressed, a raising suppression, a lost suppression', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); e uuid; d jsonb; v_num text; v_err text;
begin
  -- already suppressed
  e := _mi.shape('b26-al', 'redial'); v_num := _mi.phone(e);
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values ((_mi.e(e)).candidate_id, screening_v2.sha256_hex(v_num), 'operator', 'operator');
  perform _mi.ans('b26-al', v_num, t - interval '30 seconds');
  perform _mi.dig('b26-al', '9', v_num, t - interval '20 seconds');
  d := _mi.dig('b26-al', '9', v_num, t);
  perform _mi.ok('B26-01: an already suppressed line: optout_done, opted_out (already_suppressed) (AC-B26)',
    d = _mi.say('optout_done', 'opted_out'), d::text);
  -- a suppression that raises
  e := _mi.shape('b26-raise', 'redial'); v_num := _mi.phone(e);
  create function _mi.trg_raise() returns trigger language plpgsql as $f$
  begin raise exception 'm064i forced suppression failure'; end; $f$;
  create trigger m064i_raise before insert on screening_v2.phone_suppressions for each row execute function _mi.trg_raise();
  perform _mi.ans('b26-raise', v_num, t - interval '30 seconds');
  perform _mi.dig('b26-raise', '9', v_num, t - interval '20 seconds');
  begin
    d := _mi.dig('b26-raise', '9', v_num, t - interval '10 seconds');
    v_err := 'no error: ' || d::text;
  exception when raise_exception then
    v_err := 'raised';
  end;
  perform _mi.ok('B26-02: a raising suppression makes the /digits call itself error (AC-B26)', v_err = 'raised', v_err);
  perform _mi.ok('B26-03: afterwards no suppression row, the row still confirm_9 with a null outcome (AC-B26)',
    not exists (select 1 from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex(v_num))
    and (_mi.inb('b26-raise')).step = 'confirm_9' and (_mi.inb('b26-raise')).outcome is null);
  drop trigger m064i_raise on screening_v2.phone_suppressions;
  d := _mi.dig('b26-raise', '9', v_num, t);
  perform _mi.ok('B26-04: after the trigger is dropped a second 9 within 180 s: optout_done, opted_out (AC-B26)',
    d = _mi.say('optout_done', 'opted_out'), d::text);
  -- a lost suppression (insert silently skipped)
  e := _mi.shape('b26-lost', 'redial'); v_num := _mi.phone(e);
  create function _mi.trg_null() returns trigger language plpgsql as $f$ begin return null; end; $f$;
  create trigger m064i_null before insert on screening_v2.phone_suppressions for each row execute function _mi.trg_null();
  perform _mi.ans('b26-lost', v_num, t - interval '30 seconds');
  perform _mi.dig('b26-lost', '9', v_num, t - interval '20 seconds');
  d := _mi.dig('b26-lost', '9', v_num, t);
  perform _mi.ok('B26-05: suppress_candidate_phone answers suppression_lost: goodbye, opt_out_failed, never optout_done (AC-B26)',
    d = _mi.say('goodbye', 'opt_out_failed') and (_mi.inb('b26-lost')).outcome = 'opt_out_failed', d::text);
  drop trigger m064i_null on screening_v2.phone_suppressions;
end
$c$);

select _mi.crit('AC-B27', 'greeting closed: a 1 posted anyway is goodbye; 9 still works', $c$
declare e uuid := _mi.shape('b27', 'redial'); d jsonb; img jsonb := _mi.img(_mi.eng('b27'));
begin
  perform _mi.ans('b27', _mi.phone(e), _mi.ist(0, 21, 30));
  d := _mi.dig('b27', '1', _mi.phone(e), _mi.ist(0, 21, 30, 10));
  perform _mi.ok('B27-01: closed greeting, digit 1: goodbye, no_key, nothing pressed for the engagement (AC-B27)',
    d = _mi.say('goodbye', 'no_key') and (_mi.inb('b27')).key_pressed = 'other' and _mi.img(e) = img
    and (_mi.inb('b27')).callback_at is null, d::text);
  perform _mi.ans('b27-9', _mi.phone(e), _mi.ist(0, 21, 30));
  d := _mi.dig('b27-9', '9', _mi.phone(e), _mi.ist(0, 21, 30, 10));
  perform _mi.ok('B27-02: closed greeting, digit 9: confirm9', d = _mi.say('confirm9', null), d::text);
end
$c$);

select _mi.crit('X-B-DIGITS', 'greeted step: every other key and odd input', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); d jsonb; k text; i integer := 0;
begin
  -- an unmatched built From per key (no digest, so the 6-a-day limit of AC-B11 never applies)
  foreach k in array array['0', '2', '5', '8', '*', '#', 'a', '', '11', '19'] loop
    i := i + 1;
    perform _mi.ans('xbg-' || k, _mi.num(5300 + i), t - interval '30 seconds');
    d := _mi.dig('xbg-' || k, k, _mi.num(5300 + i), t);
    perform _mi.ok(format('XBG-01: greeted, %L: goodbye, no_key, key_pressed other, step done', k),
      d = _mi.say('goodbye', 'no_key') and (_mi.inb('xbg-' || k)).key_pressed = 'other' and (_mi.inb('xbg-' || k)).step = 'done', d::text);
  end loop;
  perform _mi.ans('xbg-null', _mi.num(5399), t - interval '30 seconds');
  d := _mi.dig('xbg-null', null, _mi.num(5399), t);
  perform _mi.ok('XBG-02: greeted, null digits: goodbye, no_key', d = _mi.say('goodbye', 'no_key'), d::text);
  perform _mi.ok('XBG-03: every write set updated_at = p_now', (_mi.inb('xbg-null')).updated_at = t);
end
$c$);

select _mi.crit('AC-B29', '/hangup: ended_at, clamped bill, outcome, unknown call (with N7)', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); v text;
begin
  perform _mi.ans('b29-g', null, t);
  v := screening_v2.phone_callback_hangup(_mi.cu('b29-g'), 42, t + interval '50 seconds');
  perform _mi.ok('B29-01: greeted then hang-up: ok, ended_at, bill 42, no_key, done (AC-B29)',
    v = 'ok' and (_mi.inb('b29-g')).ended_at = t + interval '50 seconds' and (_mi.inb('b29-g')).bill_seconds = 42
    and (_mi.inb('b29-g')).outcome = 'no_key' and (_mi.inb('b29-g')).step = 'done'
    and (_mi.inb('b29-g')).updated_at = t + interval '50 seconds', v);
  v := screening_v2.phone_callback_hangup(_mi.cu('b29-g'), 7, t + interval '90 seconds');
  perform _mi.ok('B29-02: a second hang-up overwrites neither ended_at, bill nor outcome',
    v = 'ok'
    and (_mi.inb('b29-g')).ended_at = t + interval '50 seconds' and (_mi.inb('b29-g')).bill_seconds = 42
    and (_mi.inb('b29-g')).outcome = 'no_key');
  perform _mi.ans('b29-null', null, t);
  v := screening_v2.phone_callback_hangup(_mi.cu('b29-null'), null, t + interval '20 seconds');
  perform _mi.ok('B29-03: a null bill duration leaves bill_seconds null (never 86400) and still sets ended_at, the outcome and step done (N7)',
    v = 'ok'
    and (_mi.inb('b29-null')).bill_seconds is null and (_mi.inb('b29-null')).ended_at = t + interval '20 seconds'
    and (_mi.inb('b29-null')).outcome = 'no_key' and (_mi.inb('b29-null')).step = 'done',
    _mi.inbj('b29-null')::text);
  v := screening_v2.phone_callback_hangup(_mi.cu('b29-null'), 12, t + interval '25 seconds');
  perform _mi.ok('B29-04: after a null bill, a later hang-up with a bill fills it once',
    v = 'ok'
    and (_mi.inb('b29-null')).bill_seconds = 12);
  perform _mi.ans('b29-neg', null, t);
  perform screening_v2.phone_callback_hangup(_mi.cu('b29-neg'), -5, t + interval '20 seconds');
  perform _mi.ok('B29-05: a negative bill becomes 0 (N7 clamp)', (_mi.inb('b29-neg')).bill_seconds = 0);
  perform _mi.ans('b29-big', null, t);
  perform screening_v2.phone_callback_hangup(_mi.cu('b29-big'), 86401, t + interval '20 seconds');
  perform _mi.ok('B29-06: 86401 becomes 86400 (N7 clamp)', (_mi.inb('b29-big')).bill_seconds = 86400);
  perform _mi.ans('b29-edge', null, t);
  perform screening_v2.phone_callback_hangup(_mi.cu('b29-edge'), 86400, t + interval '20 seconds');
  perform _mi.ans('b29-zero', null, t);
  perform screening_v2.phone_callback_hangup(_mi.cu('b29-zero'), 0, t + interval '20 seconds');
  perform _mi.ok('B29-07: 86400 stays 86400, 0 stays 0',
    (_mi.inb('b29-edge')).bill_seconds = 86400 and (_mi.inb('b29-zero')).bill_seconds = 0);
  v := screening_v2.phone_callback_hangup(_mi.cu('b29-none'), 10, t);
  perform _mi.ok('B29-08: an unknown call: unknown, no row (AC-B29)',
    v = 'unknown' and _mi.inb('b29-none') is null);
  perform _mi.ans('b29-done', null, t);
  perform _mi.dig('b29-done', '9', null, t + interval '5 seconds');
  perform _mi.dig('b29-done', '9', null, t + interval '9 seconds');
  perform screening_v2.phone_callback_hangup(_mi.cu('b29-done'), 15, t + interval '20 seconds');
  perform _mi.ok('B29-09: a hang-up after an outcome keeps that outcome (opt_out_failed from a null From)',
    (_mi.inb('b29-done')).outcome = 'opt_out_failed' and (_mi.inb('b29-done')).bill_seconds = 15);
end
$c$);

select _mi.crit('AC-B33', 'phone_callback_report: counts only, every outcome code', $c$
declare r jsonb; t constant timestamptz := _mi.ist(0, 12, 0); o text; txt text;
begin
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, caller_line_id, greeting, step, key_pressed, outcome, bill_seconds, created_at, updated_at)
  select md5('m064i:b33:' || x)::uuid::text, md5('m064i:line:cb1')::uuid, 'open', 'done', '1', x, 10, t, t
    from unnest(array['again','in_call','closed','booked','soon','out_of_hours','tomorrow','unmatched','opted_out',
                      'opt_out_no_candidate','opt_out_failed','opt_out_cancelled','no_key','rate_limited']) x;
  r := screening_v2.phone_callback_report(date '2032-03-10', date '2032-03-10');
  txt := r::text;
  perform _mi.ok('B33-01: the report is a json object or array', jsonb_typeof(r) in ('object', 'array'), txt);
  foreach o in array array['stamped','again','in_call','closed','booked','soon','out_of_hours','tomorrow','unmatched',
                           'opted_out','opt_out_no_candidate','opt_out_failed','opt_out_cancelled','no_key','rate_limited'] loop
    perform _mi.ok('B33-02: the report names outcome code ' || o || ' (AC-B33)', position('"' || o || '"' in txt) > 0, txt);
  end loop;
  perform _mi.ok('B33-03: the report holds no uuid, no digest and no number (AC-B33)',
    txt !~ '[0-9a-f]{8}-[0-9a-f]{4}-' and txt !~ '[0-9a-f]{64}' and txt !~ '\+91' and txt !~ '[0-9]{10}', txt);
  perform _mi.ok('B33-04: the report names the line by its label 6101', position('6101' in txt) > 0, txt);
  perform _mi.ok('B33-05: a day with no calls reports no call',
    position('"opted_out": 1' in screening_v2.phone_callback_report(date '2032-03-11', date '2032-03-11')::text) = 0);
end
$c$);

select _mi.crit('AC-B36', 'caller_valid and the line on /answer', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); e uuid := _mi.shape('b36', 'redial'); g text; f text; i integer := 0;
begin
  g := _mi.ans('b36-m', _mi.phone(e), t) ->> 'greeting';
  perform _mi.ok('B36-01: a matched built +91[6-9] From: caller_valid true (AC-B36)', (_mi.inb('b36-m')).caller_valid);
  perform _mi.ans('b36-u', _mi.num(7001), t);
  perform _mi.ok('B36-02: an unmatched built +916… From: caller_valid true, no match (AC-B36)',
    (_mi.inb('b36-u')).caller_valid and (_mi.inb('b36-u')).matched_engagement_id is null);
  foreach f in array array['+91' || '5' || '000000001', '+91' || '0' || '000000001', '+91' || '62' || '0000001',
                           '+91' || '62' || '000000001', '91' || '62' || '00000001', '+1' || '555' || '0000001', '+91 ' || '62000 ' || '00001', ''] loop
    i := i + 1;
    perform _mi.ans('b36-x' || i, f, t);
    perform _mi.ok(format('B36-03: From %s: caller_valid false, no match, the same greeting (AC-B36)', i),
      not (_mi.inb('b36-x' || i)).caller_valid and (_mi.inb('b36-x' || i)).matched_engagement_id is null
      and (_mi.inb('b36-x' || i)).greeting = g);
  end loop;
  perform _mi.ans('b36-null', null, t);
  perform _mi.ok('B36-04: a null From: caller_valid false (AC-B36)', not (_mi.inb('b36-null')).caller_valid);
  perform _mi.ok('B36-05: caller_line_id = the row whose digest equals To (AC-B36)', (_mi.inb('b36-m')).caller_line_id = md5('m064i:line:cb1')::uuid);
  update screening_v2.candidates set phone_e164 = '+91' || '5' || '000000777' where id = (_mi.e(e)).candidate_id;
  perform _mi.ans('b36-weak', '+91' || '5' || '000000777', t);
  perform _mi.ok('B36-06: a candidate''s number outside the strict pattern is never matched',
    (_mi.inb('b36-weak')).matched_engagement_id is null and (_mi.inb('b36-weak')).caller_sha256 is null);
end
$c$);

select _mi.crit('AC-B37', '9 then 9 with a null or malformed From on a real candidate''s number', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); e uuid := _mi.shape('b37', 'redial'); d jsonb; a0 bigint; f text; i integer := 0;
begin
  select count(*) into a0 from screening_v2.audit_events;
  foreach f in array array[null, '91' || substr(_mi.phone(e), 4), substr(_mi.phone(e), 4), _mi.phone(e) || ' ', ' ' || _mi.phone(e)] loop
    i := i + 1;
    perform _mi.ans('b37-' || i, _mi.phone(e), t - interval '30 seconds');
    perform _mi.dig('b37-' || i, '9', f, t - interval '20 seconds');
    d := _mi.dig('b37-' || i, '9', f, t);
    perform _mi.ok(format('B37-01: From form %s: goodbye, opt_out_failed, never optout_done (AC-B37, T3c)', i),
      d = _mi.say('goodbye', 'opt_out_failed'), d::text);
  end loop;
  perform _mi.ok('B37-02: no suppression row and no audit row (AC-B37)',
    not exists (select 1 from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex(_mi.phone(e)))
    and (select count(*) from screening_v2.audit_events) = a0);
end
$c$);

select _mi.crit('AC-B43', 'a call-back dial still goes through admission unchanged', $c$
declare t constant timestamptz := _mi.ist(0, 12, 0); e uuid := _mi.shape('b43', 'redial'); r jsonb;
begin
  r := _mi.press1('b43', e, t);
  perform _mi.ok('B43-00: stamped', r -> 'dig' = _mi.say('press1', 'stamped'), r::text);
  perform _mi.ok('B43-01: admission admits it inside the window', _mi.admit(e, t + interval '1 minute') = 'ok');
  insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source)
  values ((_mi.e(e)).candidate_id, screening_v2.sha256_hex(_mi.phone(e)), 'operator', 'operator');
  perform _mi.ok('B43-02: suppressed after the stamp: admission refuses suppressed (AC-B43)',
    _mi.admit(e, t + interval '1 minute') = 'suppressed', _mi.admit(e, t + interval '1 minute'));
  perform _mi.ok('B43-03: and the call-back lane no longer lists it',
    e not in (select id from screening_v2.list_phone_callback_due(t + interval '1 minute', 5, 120, false)));
end
$c$);

select _mi.crit('AC-B45', '9 then 9 with a live WhatsApp booking: no dial afterwards (with design-attack-v4 S1)', $c$
declare
  s constant timestamptz := _mi.ist(0, 13, 0);   -- slot inside 09:00-21:00 IST
  e uuid; d jsonb; v_ap uuid; v_num text;
begin
  -- S1: never write to the halt; if the database reads halted here, the criterion is not provable.
  if exists (select 1 from screening_v2.phone_control where control_key = 'default' and halted_at is not null) then
    raise exception using errcode = 'MI0NP',
      message = 'm064_indep B45-00: the dialler reads halted, so AC-B45 is not provable here (S1: no write to the halt)';
  end if;
  e := _mi.mk('b45', 'scheduled', null, null, null, 'resume_parsing', 'enabled', s, 'appointment');
  perform _mi.att(e, _mi.ist(-1, 11, 0));
  update screening_v2.phone_engagements set no_answer_attempts = 1 where id = e;
  perform _mi.ok('B45-00a: the link is import-ready (a resume handle with a ready ingestion row) (S1)',
    exists (select 1 from screening_v2.ashby_application_links l where l.id = (select link from _mi.fx where tag = 'b45')
              and (l.intake_type = 'phone_parsing'
                   or (l.external_resume_file_handle is not null
                       and exists (select 1 from screening_v2.ashby_resume_ingestions i
                                    where i.application_link_id = l.id and i.state = 'ready')))));
  v_ap := _mi.appt(e, s, 'scheduled', 'candidate_whatsapp');
  v_num := _mi.phone(e);
  perform _mi.ok('B45-01: before: phone_due_row_dialable is true at slot start + 1 min (AC-B45 contrast)',
    screening_v2.phone_due_row_dialable(e, s + interval '1 minute'));
  perform _mi.ok('B45-02: before: list_phone_wa_book_due lists the row (AC-B45 contrast)',
    e in (select id from screening_v2.list_phone_wa_book_due(s + interval '1 minute', 5, 60, false)));
  perform _mi.ans('b45', v_num, _mi.ist(0, 12, 0));
  perform _mi.dig('b45', '9', v_num, _mi.ist(0, 12, 0, 10));
  d := _mi.dig('b45', '9', v_num, _mi.ist(0, 12, 0, 20));
  perform _mi.ok('B45-03: 9 then 9: opted_out (AC-B45)', d = _mi.say('optout_done', 'opted_out'), d::text);
  perform _mi.ok('B45-04: a phone_suppressions row exists for the number (AC-B45)',
    exists (select 1 from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex(v_num)));
  perform _mi.ok('B45-05: the appointment is still scheduled (AC-B45, v5 choice 2)',
    (select status from screening_v2.phone_appointments where id = v_ap) = 'scheduled');
  perform _mi.ok('B45-06: after: phone_due_row_dialable is false at slot start + 1 min (AC-B45)',
    not screening_v2.phone_due_row_dialable(e, s + interval '1 minute'));
  perform _mi.ok('B45-07: after: list_phone_wa_book_due returns no row for it (AC-B45)',
    e not in (select id from screening_v2.list_phone_wa_book_due(s + interval '1 minute', 5, 60, false)));
  perform _mi.ok('B45-08: after: admission refuses the booked dial as suppressed (v5 (d))',
    _mi.admit(e, s + interval '1 minute') = 'suppressed', _mi.admit(e, s + interval '1 minute'));
end
$c$);

select _mi.crit('X-B-REJ-BOOK', 'WhatsApp booking against rejection outcomes (v5 (c))', $c$
declare e uuid; f uuid; r jsonb;
begin
  perform _mi.rules(2, 7, 9, false);
  e := _mi.mk('xrb-def');
  perform _mi.c2_day(e, 0, 'busy', interval '6 seconds');
  perform _mi.ok('XRB-01: a first decline leaves the row deferred to tomorrow''s opening', (_mi.e(e)).next_eligible_at = _mi.ist(1, 9, 0));
  perform screening_v2.sweep_phone_same_day_retry(200, _mi.ist(0, 16, 2));
  perform _mi.ok('XRB-02: after the sweep the row is eligible with tomorrow''s opening (v5 (c))',
    (_mi.e(e)).state = 'eligible' and (_mi.e(e)).next_eligible_at = _mi.ist(1, 9, 0), _mi.img(e)::text);
  r := screening_v2.schedule_phone_appointment(e, _mi.ist(0, 17, 0), _mi.ist(0, 17, 15), 'candidate_whatsapp', null, null, _mi.ist(0, 16, 5));
  perform _mi.ok('XRB-03: a WhatsApp booking for a slot before next_eligible_at is refused slot_not_yet_eligible (v5 (c))',
    r ->> 'status' = 'slot_not_yet_eligible', r::text);
  r := screening_v2.schedule_phone_appointment(e, _mi.ist(1, 15, 0), _mi.ist(1, 15, 15), 'candidate_whatsapp', null, null, _mi.ist(0, 16, 5));
  perform _mi.ok('XRB-04: a slot tomorrow books and the row becomes scheduled (v5 (c))',
    r ->> 'status' = 'ok' and (_mi.e(e)).state = 'scheduled', r::text);
  perform _mi.slot(true);
  perform _mi.ok('XRB-05: the booked row is never held by the slot (v5 (e))', not screening_v2.phone_retry_slot_holds(e, _mi.ist(1, 9, 30)));
  f := _mi.mk('xrb-closed');
  perform _mi.c2_day(f, 0, 'busy', interval '6 seconds');
  perform _mi.c2_day(f, 1, 'busy', interval '6 seconds');
  perform _mi.ok('XRB-06: the row is closed as rejected_twice', (_mi.e(f)).state_reason = 'rejected_twice');
  r := screening_v2.schedule_phone_appointment(f, _mi.ist(2, 15, 0), _mi.ist(2, 15, 15), 'candidate_whatsapp', null, null, _mi.ist(1, 12, 0));
  perform _mi.ok('XRB-07: a booking on a rejected_twice row is refused engagement_terminal (v5 (c))',
    r ->> 'status' = 'engagement_terminal', r::text);
end
$c$);

-- ═════════════════════════════════════════════════════════════════════
-- P. Catalog and policy: signatures, security definer, search_path, grants, hunk-strip of
-- list_phone_due (AC-C8), no clock text, no `when others`.
-- ═════════════════════════════════════════════════════════════════════
create table _mi.fn (sig text primary key, ret text not null, lang text not null, vol text not null,
                     granted boolean not null, src text not null);
insert into _mi.fn values
  ('screening_v2.phone_retry_slot_at(uuid,timestamptz)',            'timestamp with time zone', 'sql',     's', true,  '0251'),
  ('screening_v2.phone_retry_slot_holds(uuid,timestamptz)',         'boolean',                  'sql',     's', true,  '0251'),
  ('screening_v2.phone_retry_slot_held_ids(timestamptz,uuid[])',    'jsonb',                    'plpgsql', 's', true,  '0251'),
  ('screening_v2.list_phone_due(timestamptz,integer,integer,uuid,boolean)', '', 'sql', 's', true, '0251'),
  ('screening_v2.apply_phone_event(text,text,uuid,uuid,text,integer,jsonb,timestamptz)', 'jsonb', 'plpgsql', 'v', true, '0252'),
  ('screening_v2.phone_inbound_retention(timestamptz)',             'void',                     'plpgsql', 'v', false, '0253'),
  ('screening_v2.phone_callback_answer(text,text,text,timestamptz)', 'jsonb',                   'plpgsql', 'v', true,  '0253'),
  ('screening_v2.phone_callback_digits(text,text,text,timestamptz)', 'jsonb',                   'plpgsql', 'v', true,  '0253'),
  ('screening_v2.phone_callback_press(uuid,timestamptz)',           'text',                     'plpgsql', 'v', false, '0253'),
  ('screening_v2.phone_callback_honoured(uuid,timestamptz)',        'boolean',                  'sql',     's', true,  '0253'),
  ('screening_v2.list_phone_callback_due(timestamptz,integer,integer,boolean)', '', 'any',    'any', true,  '0253'),
  ('screening_v2.phone_callback_hangup(text,integer,timestamptz)',  'text',                     'plpgsql', 'v', true,  '0253'),
  ('screening_v2.phone_callback_report(date,date)',                 'jsonb',                    'sql',     's', true,  '0253');

-- A body with its comments removed (line comments only; the bodies use no block comments).
create function _mi.code(p_src text) returns text language sql immutable as $$
  select regexp_replace(p_src, '--[^\n]*', '', 'g');
$$;
-- The clock or blanket-handler text a body must not contain.
create function _mi.bad_text(p_src text) returns text language sql immutable as $$
  select concat_ws(',',
    case when _mi.code(p_src) ~* 'when\s+others' then 'when others' end,
    case when _mi.code(p_src) ~* '\mnow\s*\(' then 'now()' end,
    case when _mi.code(p_src) ~* '\mcurrent_timestamp\M' then 'current_timestamp' end,
    case when _mi.code(p_src) ~* '\mclock_timestamp\s*\(' then 'clock_timestamp()' end,
    case when _mi.code(p_src) ~* '\mstatement_timestamp\s*\(' then 'statement_timestamp()' end,
    case when _mi.code(p_src) ~* '\mtransaction_timestamp\s*\(' then 'transaction_timestamp()' end,
    case when _mi.code(p_src) ~* '\mlocaltimestamp\M' then 'localtimestamp' end,
    case when _mi.code(p_src) ~* '\mcurrent_date\M' then 'current_date' end,
    case when _mi.code(p_src) ~* '''now''' then '''now''' end);
$$;

select _mi.crit('P-SIG', 'every M064 function exists with the designed signature, return, language and volatility', $c$
declare r record; p pg_proc;
begin
  for r in select * from _mi.fn order by src, sig loop
    perform _mi.ok('P-01: exists: ' || r.sig, to_regprocedure(r.sig) is not null);
    select * into p from pg_proc where oid = to_regprocedure(r.sig);
    if r.ret <> '' then
      perform _mi.ok('P-02: returns ' || r.ret || ': ' || r.sig, pg_get_function_result(p.oid) = r.ret, pg_get_function_result(p.oid));
    end if;
    if r.lang <> 'any' then
      perform _mi.ok('P-03: language ' || r.lang || ': ' || r.sig,
        (select lanname from pg_language where oid = p.prolang) = r.lang, (select lanname from pg_language where oid = p.prolang));
    end if;
    if r.vol <> 'any' then
      perform _mi.ok('P-04: volatility ' || r.vol || ': ' || r.sig, p.provolatile = r.vol, p.provolatile::text);
    end if;
  end loop;
  perform _mi.ok('P-05: list_phone_callback_due returns the table of list_phone_wa_tap_due',
    pg_get_function_result('screening_v2.list_phone_callback_due(timestamptz,integer,integer,boolean)'::regprocedure)
    = pg_get_function_result('screening_v2.list_phone_wa_tap_due(timestamptz,integer,integer,boolean)'::regprocedure));
  perform _mi.ok('P-06: list_phone_due keeps the 0186 result table',
    pg_get_function_result('screening_v2.list_phone_due(timestamptz,integer,integer,uuid,boolean)'::regprocedure)
    = pg_get_function_result('_mi.due_0186(timestamptz,integer,integer,uuid,boolean)'::regprocedure));
  perform _mi.ok('P-07: phone_retry_slot_holds has cost 10 (below the dialable read''s default 100) (§3.2)',
    (select procost from pg_proc where oid = 'screening_v2.phone_retry_slot_holds(uuid,timestamptz)'::regprocedure) = 10);
  perform _mi.ok('P-08: list_phone_callback_due''s last argument defaults (p_exclude_phone_parsing default false)',
    (select pronargdefaults from pg_proc where oid = 'screening_v2.list_phone_callback_due(timestamptz,integer,integer,boolean)'::regprocedure) = 1);
  perform _mi.ok('P-09: there is exactly one phone_callback_answer, one phone_callback_digits, one list_phone_due (no overload)',
    (select count(*) from pg_proc where pronamespace = 'screening_v2'::regnamespace and proname = 'phone_callback_answer') = 1
    and (select count(*) from pg_proc where pronamespace = 'screening_v2'::regnamespace and proname = 'phone_callback_digits') = 1
    and (select count(*) from pg_proc where pronamespace = 'screening_v2'::regnamespace and proname = 'list_phone_due') = 1
    and (select count(*) from pg_proc where pronamespace = 'screening_v2'::regnamespace and proname = 'apply_phone_event') = 1);
end
$c$);

select _mi.crit('P-SEC', 'security definer, search_path the only SET, grants', $c$
declare r record; p pg_proc;
begin
  for r in select * from _mi.fn order by src, sig loop
    select * into p from pg_proc where oid = to_regprocedure(r.sig);
    perform _mi.ok('P-10: security definer: ' || r.sig, p.prosecdef);
    perform _mi.ok('P-11: the only SET clause is search_path = pg_catalog, screening_v2: ' || r.sig,
      p.proconfig = array['search_path=pg_catalog, screening_v2'], coalesce(p.proconfig::text, 'null'));
    perform _mi.ok('P-12: anon has no EXECUTE: ' || r.sig, not has_function_privilege('anon', p.oid, 'EXECUTE'));
    perform _mi.ok('P-13: authenticated has no EXECUTE: ' || r.sig, not has_function_privilege('authenticated', p.oid, 'EXECUTE'));
    perform _mi.ok('P-14: PUBLIC has no EXECUTE: ' || r.sig,
      not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                   where x.grantee = 0 and x.privilege_type = 'EXECUTE'));
    if r.granted then
      perform _mi.ok('P-15: service_role has EXECUTE: ' || r.sig, has_function_privilege('service_role', p.oid, 'EXECUTE'));
    end if;
  end loop;
end
$c$);

select _mi.crit('P-POLICY', 'no M064 body reads the clock or swallows every error', $c$
declare r record; v text;
begin
  for r in select * from _mi.fn order by src, sig loop
    v := coalesce(_mi.bad_text((select prosrc from pg_proc where oid = to_regprocedure(r.sig))), 'missing');
    if to_regprocedure(r.sig) is null then v := 'missing'; end if;
    perform _mi.ok('P-20: no clock text and no when others in the body: ' || r.sig, v = '', v);
  end loop;
  for r in select p.oid::regprocedure::text as sig, p.prosrc from pg_proc p
            where p.pronamespace = 'screening_v2'::regnamespace and p.proname like 'phone\_%' order by 1 loop
    perform _mi.ok('P-21: no when others in the body of ' || r.sig, _mi.code(r.prosrc) !~* 'when\s+others');
  end loop;
  perform _mi.ok('P-22: the 0253 functions write no audit row of their own (no audit_events text)',
    not exists (select 1 from _mi.fn f where f.src = '0253'
                  and position('audit_events' in (select prosrc from pg_proc where oid = to_regprocedure(f.sig))) > 0));
end
$c$);

select _mi.crit('X-P-CLOCK-ALL', 'no phone_% body reads the clock (brief policy rule, whole schema)', $c$
declare r record; v text;
begin
  for r in select p.oid::regprocedure::text as sig, p.prosrc from pg_proc p
            where p.pronamespace = 'screening_v2'::regnamespace and p.proname like 'phone\_%' order by 1 loop
    v := _mi.bad_text(r.prosrc);
    perform _mi.ok('P-23: no clock text in the body of ' || r.sig, v = '', v);
  end loop;
end
$c$);

select _mi.crit('AC-C8', 'hunk-strip: 0251''s list_phone_due minus the hunk equals 0186''s body byte for byte', $c$
declare
  v_live text := (select prosrc from pg_proc where oid = 'screening_v2.list_phone_due(timestamptz,integer,integer,uuid,boolean)'::regprocedure);
  v_copy text := (select prosrc from pg_proc where oid = '_mi.due_0186(timestamptz,integer,integer,uuid,boolean)'::regprocedure);
  v_hunk constant text := E'-- \u25bc 0251 retry slot\n           not screening_v2.phone_retry_slot_holds(d.id, p_now) and\n           -- \u25b2 0251 retry slot\n           ';
begin
  perform _mi.ok('C8-01: the exact §3.2 hunk occurs once in list_phone_due',
    (length(v_live) - length(replace(v_live, v_hunk, ''))) = length(v_hunk));
  perform _mi.ok('C8-02: removing it gives the 0186 body byte for byte (AC-C8)', replace(v_live, v_hunk, '') = v_copy,
    format('%s vs %s chars', length(replace(v_live, v_hunk, '')), length(v_copy)));
  perform _mi.ok('C8-03: the hunk is the first qualifier of the rest CTE',
    position(E'rest as (\n    select d.*\n      from due d\n     where ' || v_hunk in v_live) > 0);
  perform _mi.ok('C8-04: the function comment names 0251 (§3.2)',
    position('0251' in coalesce(obj_description('screening_v2.list_phone_due(timestamptz,integer,integer,uuid,boolean)'::regprocedure, 'pg_proc'), '')) > 0);
end
$c$);

-- ═════════════════════════════════════════════════════════════════════
-- Result: one line per criterion as a notice, then ONE raise listing every failed criterion.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  r      record;
  v_bad  text;
  v_pass integer;
  v_n    integer;
  v_all  integer;
begin
  for r in select * from _mi.result order by ord loop
    raise notice 'm064_indep % [%] % (% assertions)%', r.status, r.crit, r.title, r.n,
      case when r.detail is null then '' else ': ' || r.detail end;
  end loop;
  select count(*) filter (where status = 'pass'), coalesce(sum(n), 0), count(*)
    into v_pass, v_n, v_all from _mi.result;
  select string_agg(format('[%s] %s: %s', crit, status, detail), E'\n' order by ord) into v_bad
    from _mi.result where status <> 'pass';
  if v_bad is not null then
    raise exception 'm064_indep: % of % criteria did not pass (% assertions passed in the rest):%',
      v_all - v_pass, v_all, v_n, E'\n' || v_bad;
  end if;
  raise notice 'm064_indep: all % criteria passed, % assertions', v_all, v_n;
end;
$$;

rollback;
