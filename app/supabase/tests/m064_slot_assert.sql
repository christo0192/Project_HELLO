-- =====================================================================
-- 0251 assertions (M064, WP-C): the re-dial slot, the hold, the held-ids read and the
-- list_phone_due re-declare. Run against the complete migration chain, in ONE transaction that is
-- rolled back. A failed check raises 'm064_slot: <check>: ...'. Self-contained: every fixture is a
-- plain insert in this file (no helper from scripts/phone-canary/fixtures.sql). Safe to run twice.
--
--   C0  catalog: the three new functions and list_phone_due: signatures, return types, language,
--       volatility, security definer with search_path as the ONLY SET clause, service_role only, the
--       hold declared cost 10 and checking the switch first, no body reads the clock or carries
--       `when others` (comments included); the marked hunk is in list_phone_due, once; nothing but
--       list_phone_due and the held-ids read calls the hold (the urgent reads, the WhatsApp booking
--       read of 0246, admission and the per-row checks do not: AC-C6 structural).
--   C2  phone_retry_slot_at: 10,000 built pairs inside [10:00, 19:59] IST on p_now's IST day, whole
--       minutes; every hour 10..19 used and none outside; stable within a day (00:00, 00:30 and
--       23:59:59 IST); differs across days for >= 99 % (AC-C2).
--   C1  slot OFF: list_phone_due equals the 0186 body (installed below under a scratch name) in rows
--       and order on a 30+ row fixture of first dials, re-dials, same-day retries, a reconnect, a
--       scheduled call, a WhatsApp booking (0246), appointments, a call_now row, callback-owed, infra
--       deferrals, rows not due and closed rows, at six instants, five limits and both hold flags, and
--       row by row (AC-C1, AC-N1).
--   C3  slot ON at 09:05 IST: exactly the held kinds are absent (re-dials, a call_now written
--       yesterday, a re-dial whose only later attempt is infra-deferred); every other row is listed;
--       the read equals the 0186 read minus the held rows, order kept, at limits 200, 3 and 1; a held
--       row is held at slot - 1 s and listed at its slot and at slot + 1 s; phone_due_any is false
--       when a held re-dial is the only due row and true at its slot. First dials, same-day retries,
--       call_now today, callback-owed, live appointments, scheduled (WhatsApp bookings included) and
--       reconnecting rows are never held at any minute of the day (AC-C3, AC-C4, AC-C4b, AC-C5).
--   C7  held rows keep every column (next_eligible_at, updated_at, version included) (AC-C7).
--   C6  slot ON and OFF: list_phone_call_now_due and list_phone_wa_book_due (0246) return the same rows
--       (a Call now re-dial the due read holds is still offered urgently; two WhatsApp bookings, one
--       made through schedule_phone_appointment and one inserted directly, are offered and never held)
--   C4c a scheduled row with no live appointment left is never held (only eligible rows are).
--   C4d a NULL state_reason is not call_now: a NULL-reason re-dial touched today is held until its
--       slot and listed from it; cn_today never held; the answer is never null (amendment O2).
--       (AC-C6; list_phone_wa_tap_due structurally in C0; list_phone_callback_due belongs to 0253).
--   C13 phone_retry_slot_held_ids: {"on": false, "held": []} with the switch off whatever the ids;
--       {"on": true, "held": [held ids only]} with it on; null ids and [] answer held []; 200 ids
--       pass; 201 ids, a null p_now and an infinite p_now raise SQLSTATE 22023 (AC-C13 SQL part).
--   C9  1,500 held re-dials at the head of the queue and one free first dial behind them:
--       list_phone_due(limit 1) returns the free row, and phone_due_row_dialable runs at most once
--       (track_functions; needs a superuser session, as m045_phone_due_assert.sql) while the hold
--       ran for every held row (AC-C9).
-- No phone number appears here: no candidate carries one (the fixture links have no resume file,
-- so phone_due_row_dialable keeps them as starving rows without reading a number).
-- Every call passes an explicit p_now. The pinned IST day 2033-02-16 is used by no other suite.
-- =====================================================================
\set ON_ERROR_STOP on

begin;

create schema if not exists _m064s;

create function _m064s.ok(p_check text, p_cond boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  if p_cond is not true then
    raise exception 'm064_slot: %: %', p_check, p_detail;
  end if;
end;
$$;

-- An IST wall-clock instant on the pinned day (p_day_offset days later).
create function _m064s.at(p_hhmmss text, p_day_offset integer default 0)
returns timestamptz language sql stable as $$
  select ((date '2033-02-16' + p_day_offset)::text || ' ' || p_hhmmss || '+05:30')::timestamptz
$$;

create function _m064s.on_(p_on boolean)
returns void language sql as $$
  update screening_v2.phone_dial_rules set retry_slot_on = p_on where id
$$;

-- ═════════════════════════════════════════════════════════════════════
-- The 0186 body of list_phone_due, byte for byte, under a scratch name (m064-retry-slot-migration
-- .test.ts compares this declaration with 0186's).
-- ═════════════════════════════════════════════════════════════════════
create or replace function _m064s.list_phone_due_0186(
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

-- ═════════════════════════════════════════════════════════════════════
-- C0. Catalog.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  r      record;
  v_seen integer := 0;
  v_def  text;
begin
  for r in
    select p.oid, p.proname, p.prosecdef, p.proconfig, p.provolatile, p.prosrc, p.procost,
           l.lanname, pg_get_function_identity_arguments(p.oid) as args, pg_get_function_result(p.oid) as res
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      join pg_language l on l.oid = p.prolang
     where n.nspname = 'screening_v2'
       and p.proname in ('phone_retry_slot_at', 'phone_retry_slot_holds', 'phone_retry_slot_held_ids', 'list_phone_due')
  loop
    v_seen := v_seen + 1;
    perform _m064s.ok('C0 fn ' || r.proname || ' security definer', r.prosecdef);
    perform _m064s.ok('C0 fn ' || r.proname || ' search_path is the only SET clause',
      r.proconfig is not null and array_length(r.proconfig, 1) = 1
      and r.proconfig[1] = 'search_path=pg_catalog, screening_v2', coalesce(r.proconfig::text, 'none'));
    perform _m064s.ok('C0 fn ' || r.proname || ' execute is service_role only',
      not has_function_privilege('anon', r.oid, 'EXECUTE')
      and not has_function_privilege('authenticated', r.oid, 'EXECUTE')
      and has_function_privilege('service_role', r.oid, 'EXECUTE'));
    perform _m064s.ok('C0 fn ' || r.proname || ' PUBLIC cannot execute',
      not exists (select 1 from aclexplode(coalesce((select proacl from pg_proc where oid = r.oid), acldefault('f', 0::oid))) x
                   where x.grantee = 0 and x.privilege_type = 'EXECUTE'));
    perform _m064s.ok('C0 fn ' || r.proname || ' stable', r.provolatile = 's', r.provolatile::text);
    -- The policy suite's rule for phone_ functions and the orchestrator's stricter one (the WHOLE
    -- body, comments included), applied to list_phone_due too.
    perform _m064s.ok('C0 fn ' || r.proname || ' reads no clock',
      r.prosrc !~* '\mnow\s*\(' and r.prosrc !~* '\mcurrent_timestamp\M' and r.prosrc !~* '\mclock_timestamp\s*\('
      and r.prosrc !~* '\mstatement_timestamp\s*\(' and r.prosrc !~* '\mtransaction_timestamp\s*\('
      and r.prosrc !~* '\mlocaltimestamp\M' and r.prosrc !~* '\mcurrent_date\M' and r.prosrc !~* '\mtimeofday\s*\(');
    perform _m064s.ok('C0 fn ' || r.proname || ' no when others', r.prosrc !~* 'when\s+others');
    if r.proname = 'phone_retry_slot_at' then
      perform _m064s.ok('C0 phone_retry_slot_at signature',
        r.args = 'p_engagement_id uuid, p_now timestamp with time zone' and r.res = 'timestamp with time zone'
        and r.lanname = 'sql', r.args || ' -> ' || r.res);
    elsif r.proname = 'phone_retry_slot_holds' then
      perform _m064s.ok('C0 phone_retry_slot_holds signature',
        r.args = 'p_engagement_id uuid, p_now timestamp with time zone' and r.res = 'boolean'
        and r.lanname = 'sql', r.args || ' -> ' || r.res);
      perform _m064s.ok('C0 phone_retry_slot_holds is declared cost 10 (before the cost-100 per-row checks)',
        r.procost = 10, r.procost::text);
      perform _m064s.ok('C0 phone_retry_slot_holds checks the switch first',
        position('screening_v2.phone_retry_slot_on()' in r.prosrc) > 0
        and position('screening_v2.phone_retry_slot_on()' in r.prosrc) < position('phone_retry_slot_at' in r.prosrc));
    elsif r.proname = 'phone_retry_slot_held_ids' then
      perform _m064s.ok('C0 phone_retry_slot_held_ids signature',
        r.args = 'p_now timestamp with time zone, p_ids uuid[]' and r.res = 'jsonb' and r.lanname = 'plpgsql',
        r.args || ' -> ' || r.res);
    else
      perform _m064s.ok('C0 list_phone_due signature unchanged',
        r.args = 'p_now timestamp with time zone, p_limit integer, p_reconnect_backoff_seconds integer, '
                 || 'p_only_engagement_id uuid, p_exclude_phone_parsing boolean'
        and r.res = 'TABLE(id uuid, state text, candidate_id uuid, role_id uuid, session_id uuid, '
                    || 'next_eligible_at timestamp with time zone, no_answer_attempts integer, updated_at timestamp with time zone)'
        and r.lanname = 'sql', r.args || ' -> ' || r.res);
      perform _m064s.ok('C0 list_phone_due carries the one marked 0251 hunk, first in rest',
        r.prosrc like '%rest as (%where -- ▼ 0251 retry slot%not screening_v2.phone_retry_slot_holds(d.id, p_now) and%-- ▲ 0251 retry slot%(coalesce(p_exclude_phone_parsing, false) is false%'
        and (length(r.prosrc) - length(replace(r.prosrc, 'phone_retry_slot_holds', ''))) / length('phone_retry_slot_holds') = 1);
    end if;
  end loop;
  perform _m064s.ok('C0 fn: one declaration each of the four functions', v_seen = 4, v_seen::text);

  -- The hold reaches only the due read and the held-ids read (the probe reaches it through
  -- phone_due_any -> list_phone_due).
  select string_agg(p.proname, ', ' order by p.proname) into v_def
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'screening_v2' and p.prosrc like '%phone_retry_slot_holds%'
     and p.proname <> 'phone_retry_slot_holds';
  perform _m064s.ok('C0 only list_phone_due and phone_retry_slot_held_ids call the hold',
    v_def = 'list_phone_due, phone_retry_slot_held_ids', coalesce(v_def, 'none'));
  v_seen := 0;
  for r in
    select p.proname, p.prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and p.proname in ('list_phone_call_now_due', 'list_phone_wa_tap_due', 'list_phone_wa_book_due',
                         'admit_phone_attempt', 'phone_due_row_dialable', 'phone_due_sibling_blocked')
  loop
    v_seen := v_seen + 1;
    perform _m064s.ok('C0 ' || r.proname || ' reads neither the slot nor list_phone_due (AC-C6 structural)',
      position('phone_retry_slot' in r.prosrc) = 0 and position('list_phone_due' in r.prosrc) = 0);
  end loop;
  perform _m064s.ok('C0 the six readers above exist', v_seen = 6, v_seen::text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C2. The slot: range, spread, stability (pure; no rows).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  v_lo      timestamptz := _m064s.at('10:00:00');
  v_hi      timestamptz := _m064s.at('19:59:00');
  v_out     integer;
  v_hours   integer;
  v_minh    integer;
  v_maxh    integer;
  v_same    integer;
  v_minutes integer;
  v_hist    text;
begin
  create temporary table _m064s_pairs on commit drop as
    select md5('m064s:slot:' || g)::uuid as e,
           screening_v2.phone_retry_slot_at(md5('m064s:slot:' || g)::uuid, _m064s.at('09:05:00')) as s
      from generate_series(1, 10000) g;

  select count(*) into v_out from _m064s_pairs where s < v_lo or s > v_hi;
  perform _m064s.ok('C2 every slot in [10:00, 19:59] IST of the day', v_out = 0, v_out || ' outside');
  select count(*) into v_out from _m064s_pairs
   where extract(second from (s at time zone 'Asia/Kolkata')) <> 0;
  perform _m064s.ok('C2 every slot is a whole minute', v_out = 0, v_out || ' not whole');
  select count(*) into v_out from _m064s_pairs
   where (s at time zone 'Asia/Kolkata')::date <> date '2033-02-16';
  perform _m064s.ok('C2 every slot on p_now''s IST day', v_out = 0, v_out || ' on another day');

  select count(*), min(c), max(c) into v_hours, v_minh, v_maxh
    from (select extract(hour from (s at time zone 'Asia/Kolkata')) as h, count(*) as c
            from _m064s_pairs group by 1) x;
  perform _m064s.ok('C2 exactly the ten hours 10..19 used',
    v_hours = 10 and not exists (select 1 from _m064s_pairs
                                  where extract(hour from (s at time zone 'Asia/Kolkata')) not between 10 and 19),
    v_hours::text);
  -- Uniform over 600 minutes: about 1,000 an hour; a band of +/- 15 % is far outside chance.
  perform _m064s.ok('C2 every hour holds 850..1150 of 10,000 slots', v_minh >= 850 and v_maxh <= 1150,
    v_minh || '..' || v_maxh);
  select count(distinct s) into v_minutes from _m064s_pairs;
  perform _m064s.ok('C2 the slots use (nearly) every minute of the window', v_minutes >= 590, v_minutes::text);
  select string_agg(h || ':00 ' || c, ', ' order by h) into v_hist
    from (select extract(hour from (s at time zone 'Asia/Kolkata'))::integer as h, count(*) as c
            from _m064s_pairs group by 1) x;
  raise notice 'm064_slot: C2 distribution of 10,000 slots by IST hour: %; % distinct minutes', v_hist, v_minutes;

  -- Stable within the IST day: the same slot at 00:00:00, 00:30 (after IST midnight, before UTC
  -- midnight) and 23:59:59 IST.
  select count(*) into v_out from _m064s_pairs
   where s <> screening_v2.phone_retry_slot_at(e, _m064s.at('00:00:00'))
      or s <> screening_v2.phone_retry_slot_at(e, _m064s.at('00:30:00'))
      or s <> screening_v2.phone_retry_slot_at(e, _m064s.at('23:59:59'));
  perform _m064s.ok('C2 stable within the IST day (00:00, 00:30, 23:59:59 IST)', v_out = 0, v_out || ' moved');
  select count(*) into v_out from _m064s_pairs
   where (screening_v2.phone_retry_slot_at(e, _m064s.at('23:59:59', -1)) at time zone 'Asia/Kolkata')::date
         <> date '2033-02-15';
  perform _m064s.ok('C2 23:59:59 IST of the day before gives a slot on the day before', v_out = 0, v_out::text);

  -- Different every day: the next day's slot differs (minute of day) for >= 99 %.
  select count(*) into v_same from _m064s_pairs
   where screening_v2.phone_retry_slot_at(e, _m064s.at('09:05:00', 1)) - interval '1 day' = s;
  perform _m064s.ok('C2 next day''s slot differs for >= 99 % of the pairs', v_same <= 100, v_same || ' the same');
  drop table _m064s_pairs;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- Fixtures: one owner, one phone-screening role, one enabled mapping, a candidate and a link per
-- engagement (so no sibling block), attempts and appointments by plain inserts.
-- ═════════════════════════════════════════════════════════════════════
do $$
begin
  perform _m064s.ok('setup: the pinned IST days are used by no other suite',
    not exists (select 1 from screening_v2.phone_call_attempts
                 where ist_date between date '2033-02-13' and date '2033-02-17'));
  insert into auth.users (id, email) values (md5('m064s:owner')::uuid, 'm064-slot-owner@example.invalid');
  insert into screening_v2.roles (id, title, jd, owner_id)
  values (md5('m064s:role')::uuid, 'M064 slot fixture', 'fixture', md5('m064s:owner')::uuid);
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     screening_mode)
  values (md5('m064s:map')::uuid, 'm064-slot-job', md5('m064s:role')::uuid, md5('m064s:owner')::uuid,
          'm064-slot-stage-christy', 'm064-slot-stage-ta', 'enabled', 'manual', 'phone_primary');
  -- The switch starts off (0250's default), whatever ran before.
  perform _m064s.on_(false);
end;
$$;

create table _m064s.fx (tag text primary key, id uuid not null, held_0905 boolean not null, kind text not null);

-- One engagement: candidate, link (no resume file: dialable without a number), engagement.
create function _m064s.eng(p_tag text, p_state text, p_updated timestamptz, p_reason text default null,
                           p_nea timestamptz default null, p_held boolean default false, p_kind text default 'other')
returns uuid language plpgsql as $$
declare
  v_cand uuid := md5('m064s:cand:' || p_tag)::uuid;
  v_link uuid := md5('m064s:link:' || p_tag)::uuid;
  v_eng  uuid := md5('m064s:eng:' || p_tag)::uuid;
begin
  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  values (v_cand, md5('m064s:role')::uuid, 'M064 slot ' || p_tag, md5('m064s:owner')::uuid, 'screened');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id)
  values (v_link, 'm064-slot-app-' || p_tag, 'm064-slot-job', 'm064-slot-stage-christy',
          md5('m064s:map')::uuid, v_cand);
  insert into screening_v2.phone_engagements
    (id, application_link_id, candidate_id, role_id, state, state_reason, next_eligible_at, terminal_at,
     created_at, updated_at)
  values (v_eng, v_link, v_cand, md5('m064s:role')::uuid, p_state, p_reason, p_nea,
          case when p_state in ('completed','abandoned_no_answer','opted_out','wrong_number','failed','cancelled')
               then p_updated end,
          p_updated, p_updated);
  insert into _m064s.fx (tag, id, held_0905, kind) values (p_tag, v_eng, p_held, p_kind);
  return v_eng;
end;
$$;

-- One finished attempt (ended, no answer), or an infra-deferred abandonment.
create function _m064s.att(p_eng uuid, p_seq integer, p_at timestamptz, p_kind text default 'initial',
                           p_infra boolean default false, p_day_seq integer default 1)
returns void language sql as $$
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq, prior_engagement_state,
     admitted_at, ended_at, abandon_reason, created_at)
  values (p_eng, p_seq, 0, p_kind, case when p_infra then 'abandoned' else 'ended' end,
          case when p_infra then null else 'no_answer' end,
          screening_v2.phone_ist_date(p_at), p_day_seq, 'eligible', p_at, p_at + interval '1 minute',
          case when p_infra then 'infra_deferred' end, p_at)
$$;

create function _m064s.appt(p_eng uuid, p_starts timestamptz, p_status text, p_source text default 'candidate_voice')
returns void language sql as $$
  insert into screening_v2.phone_appointments (engagement_id, starts_at, ends_at, ist_date, status, source, created_at, updated_at)
  values (p_eng, p_starts, p_starts + interval '30 minutes', screening_v2.phone_ist_date(p_starts), p_status,
          p_source, p_starts - interval '1 day', p_starts - interval '1 day')
$$;

-- The fixture ids of one read, in the read's order.
create function _m064s.ids(p_now timestamptz, p_limit integer default 200)
returns uuid[] language sql stable as $$
  select coalesce(array_agg(d.id order by d.ord), '{}')
    from (select x.id, row_number() over () as ord
            from screening_v2.list_phone_due(p_now, p_limit, 120, null, false) x) d
   where d.id in (select id from _m064s.fx)
$$;

create function _m064s.ids0186(p_now timestamptz, p_limit integer default 200)
returns uuid[] language sql stable as $$
  select coalesce(array_agg(d.id order by d.ord), '{}')
    from (select x.id, row_number() over () as ord
            from _m064s.list_phone_due_0186(p_now, p_limit, 120, null, false) x) d
   where d.id in (select id from _m064s.fx)
$$;

-- Full rows (every column, every due row of the database), for exact equality.
create function _m064s.rows(p_now timestamptz, p_limit integer, p_only uuid, p_exclude boolean)
returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by ord), '[]')
    from (select y.*, row_number() over () as ord
            from screening_v2.list_phone_due(p_now, p_limit, 120, p_only, p_exclude) y) x
$$;
create function _m064s.rows0186(p_now timestamptz, p_limit integer, p_only uuid, p_exclude boolean)
returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by ord), '[]')
    from (select y.*, row_number() over () as ord
            from _m064s.list_phone_due_0186(p_now, p_limit, 120, p_only, p_exclude) y) x
$$;

create function _m064s.id(p_tag text) returns uuid language sql stable as $$
  select id from _m064s.fx where tag = p_tag
$$;

create function _m064s.listed(p_tag text, p_now timestamptz) returns boolean language sql stable as $$
  select exists (select 1 from screening_v2.list_phone_due(p_now, 200, 120, _m064s.id(p_tag), false))
$$;

do $$
declare
  y   timestamptz := _m064s.at('10:00:00', -1);   -- yesterday 10:00 IST
  b   timestamptz := '2000-01-01T00:00:00Z';      -- queue positions: older = earlier
  e   uuid;
  i   integer;
  v_r jsonb;
begin
  -- Re-dials: newest counted attempt yesterday. Held at 09:05 (every slot is 10:00 or later).
  for i in 1..12 loop
    e := _m064s.eng('r' || lpad(i::text, 2, '0'), 'eligible', b + ((i * 7) % 40) * interval '1 minute',
                    p_held => true, p_kind => 'redial');
    perform _m064s.att(e, 1, y + i * interval '1 minute');
  end loop;
  -- First dials: no attempt.
  for i in 1..6 loop
    perform _m064s.eng('f' || lpad(i::text, 2, '0'), 'eligible', b + (i * 6 + 1) * interval '1 minute',
                       p_kind => 'first');
  end loop;
  -- Same-day retries: a dial today (after yesterday's, and alone).
  e := _m064s.eng('s01', 'eligible', b + 3 * interval '1 minute', p_kind => 'sameday');
  perform _m064s.att(e, 1, y);
  perform _m064s.att(e, 2, _m064s.at('09:01:00'), 'no_answer_retry');
  e := _m064s.eng('s02', 'eligible', b + 44 * interval '1 minute', p_kind => 'sameday');
  perform _m064s.att(e, 1, _m064s.at('09:00:30'));
  -- Brought forward today by Call now / a tap / a call-back (state_reason call_now written today).
  e := _m064s.eng('cn_today', 'eligible', _m064s.at('09:00:00'), 'call_now', p_kind => 'call_now_today');
  perform _m064s.att(e, 1, y);
  -- A call_now reason left from yesterday: held like any re-dial (AC-C4b).
  e := _m064s.eng('cn_old', 'eligible', _m064s.at('18:00:00', -1), 'call_now', p_held => true, p_kind => 'call_now_old');
  perform _m064s.att(e, 1, y);
  -- Callback owed: a missed booking yesterday 15:00 with no dial since.
  e := _m064s.eng('owed', 'eligible', b + 5 * interval '1 minute', p_kind => 'callback_owed');
  perform _m064s.att(e, 1, y);
  perform _m064s.appt(e, _m064s.at('15:00:00', -1), 'missed');
  -- A live appointment on an eligible row.
  e := _m064s.eng('appt', 'eligible', b + 9 * interval '1 minute', p_kind => 'live_appointment');
  perform _m064s.att(e, 1, y);
  perform _m064s.appt(e, _m064s.at('15:00:00'), 'scheduled');
  -- A scheduled call whose appointment has started.
  e := _m064s.eng('sched', 'scheduled', b + 11 * interval '1 minute', p_kind => 'scheduled');
  perform _m064s.att(e, 1, y);
  perform _m064s.appt(e, _m064s.at('09:00:00'), 'confirmed');
  -- A call booked on WhatsApp (0246), made exactly as whatsapp_book_take makes it: an eligible re-dial
  -- booked through schedule_phone_appointment with source candidate_whatsapp, which turns the row
  -- 'scheduled'. One booked for 09:00 (due at 09:05), one for 15:00 (due from 15:00).
  e := _m064s.eng('wa_book', 'eligible', b + 27 * interval '1 minute', p_kind => 'wa_booked');
  perform _m064s.att(e, 1, y);
  v_r := screening_v2.schedule_phone_appointment(e, _m064s.at('09:00:00'), _m064s.at('09:30:00'),
                                                 'candidate_whatsapp', null, null, _m064s.at('08:00:00'));
  perform _m064s.ok('setup: the 09:00 WhatsApp booking is made and the row is scheduled',
    v_r ->> 'status' = 'ok' and (select state from screening_v2.phone_engagements where id = e) = 'scheduled', v_r::text);
  e := _m064s.eng('wa_book_late', 'eligible', b + 29 * interval '1 minute', p_kind => 'wa_booked_later');
  perform _m064s.att(e, 1, y);
  v_r := screening_v2.schedule_phone_appointment(e, _m064s.at('15:00:00'), _m064s.at('15:30:00'),
                                                 'candidate_whatsapp', null, null, _m064s.at('08:00:00'));
  perform _m064s.ok('setup: the 15:00 WhatsApp booking is made and the row is scheduled',
    v_r ->> 'status' = 'ok' and (select state from screening_v2.phone_engagements where id = e) = 'scheduled', v_r::text);
  -- A WhatsApp booking inserted directly (0246's CHECK allows the source): scheduled, live appointment
  -- 09:00-09:30 of source candidate_whatsapp, after a dial yesterday.
  e := _m064s.eng('wa_direct', 'scheduled', b + 31 * interval '1 minute', p_kind => 'wa_booked');
  perform _m064s.att(e, 1, y);
  perform _m064s.appt(e, _m064s.at('09:00:00'), 'scheduled', 'candidate_whatsapp');
  -- A reconnect.
  e := _m064s.eng('recon', 'reconnecting', b + 13 * interval '1 minute', p_kind => 'reconnecting');
  perform _m064s.att(e, 1, y);
  -- The only earlier-day attempt was infra-deferred: not a re-dial (AC-C5).
  e := _m064s.eng('infra', 'eligible', b + 15 * interval '1 minute', p_kind => 'infra_only');
  perform _m064s.att(e, 1, y, p_infra => true);
  -- A real dial two days ago and an infra deferral yesterday: still a re-dial.
  e := _m064s.eng('infra2', 'eligible', b + 17 * interval '1 minute', p_held => true, p_kind => 'redial');
  perform _m064s.att(e, 1, _m064s.at('11:00:00', -2));
  perform _m064s.att(e, 2, y, p_infra => true);
  -- Due since 09:00 by next_eligible_at: a re-dial, held.
  e := _m064s.eng('nea_past', 'eligible', b + 19 * interval '1 minute', null, _m064s.at('09:00:00'),
                  p_held => true, p_kind => 'redial');
  perform _m064s.att(e, 1, y);
  -- Not due before 12:00 (the hold itself does not look at next_eligible_at: it answers true for this
  -- re-dial, and the read's due filter keeps it out until 12:00 anyway).
  e := _m064s.eng('nea_noon', 'eligible', b + 21 * interval '1 minute', null, _m064s.at('12:00:00'),
                  p_held => true, p_kind => 'not_due');
  perform _m064s.att(e, 1, y);
  -- Never due: awaiting a retry, and closed.
  e := _m064s.eng('awaiting', 'awaiting_retry', b + 23 * interval '1 minute', p_kind => 'not_due');
  perform _m064s.att(e, 1, y);
  e := _m064s.eng('closed', 'abandoned_no_answer', b + 25 * interval '1 minute', p_kind => 'not_due');
  perform _m064s.att(e, 1, y);

  perform _m064s.ok('setup: at least 30 fixture rows', (select count(*) from _m064s.fx) >= 30,
    (select count(*) from _m064s.fx)::text);
  perform _m064s.ok('setup: every fixture slot is 10:00 or later (so "held at 09:05" is exact)',
    not exists (select 1 from _m064s.fx where screening_v2.phone_retry_slot_at(id, _m064s.at('09:05:00')) < _m064s.at('10:00:00')));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C1. Slot OFF: the 0186 read, exactly (AC-C1, AC-N1).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  v_t   timestamptz;
  v_lim integer;
  v_ex  boolean;
  v_n   integer := 0;
begin
  perform _m064s.on_(false);
  perform _m064s.ok('C1 the switch is off', screening_v2.phone_retry_slot_on() is false);
  -- Control: the fixture really feeds the read (31 due rows at 09:05; nea_noon, awaiting, closed and
  -- the 15:00 booking are not due).
  perform _m064s.ok('C1 control: the 0186 read lists the 31 due fixture rows at 09:05',
    cardinality(_m064s.ids0186(_m064s.at('09:05:00'))) = 31, cardinality(_m064s.ids0186(_m064s.at('09:05:00')))::text);
  foreach v_t in array array[_m064s.at('00:10:00'), _m064s.at('09:05:00'), _m064s.at('12:30:00'),
                             _m064s.at('15:10:00'), _m064s.at('19:59:30'), _m064s.at('09:05:00', 1)] loop
    foreach v_lim in array array[1, 2, 3, 7, 200] loop
      foreach v_ex in array array[false, true] loop
        perform _m064s.ok(format('C1 slot off: list_phone_due = 0186 (rows, order) at %s limit %s exclude %s', v_t, v_lim, v_ex),
          _m064s.rows(v_t, v_lim, null, v_ex) = _m064s.rows0186(v_t, v_lim, null, v_ex));
        v_n := v_n + 1;
      end loop;
    end loop;
  end loop;
  -- One engagement at a time (the test-gate read), every fixture row, two instants.
  perform _m064s.ok('C1 slot off: list_phone_due = 0186 for each fixture row alone',
    not exists (select 1 from _m064s.fx f, unnest(array[_m064s.at('09:05:00'), _m064s.at('15:10:00')]) t
                 where _m064s.rows(t, 200, f.id, false) <> _m064s.rows0186(t, 200, f.id, false)));
  perform _m064s.ok('C1 slot off: phone_due_any at 09:05 is true', screening_v2.phone_due_any(_m064s.at('09:05:00'), 120, false));
  raise notice 'm064_slot: C1 % whole-read comparisons with the switch off, all equal to 0186', v_n;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C3 / C4 / C4b / C5 / C7. Slot ON.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  t      timestamptz := _m064s.at('09:05:00');
  f      record;
  v_got  uuid[];
  v_want uuid[];
  v_img  jsonb;
  v_slot timestamptz;
  v_n    integer;
  v_all  integer;
  v_cap  integer;
begin
  select jsonb_object_agg(e.id::text, to_jsonb(e)) into v_img
    from screening_v2.phone_engagements e where e.id in (select id from _m064s.fx);
  perform _m064s.on_(true);
  perform _m064s.ok('C3 the switch is on', screening_v2.phone_retry_slot_on());

  -- Held exactly where the fixture says, by the hold and by the read.
  for f in select * from _m064s.fx order by tag loop
    perform _m064s.ok(format('C3 hold at 09:05: %s (%s) held = %s', f.tag, f.kind, f.held_0905),
      screening_v2.phone_retry_slot_holds(f.id, t) = f.held_0905);
    if f.kind in ('not_due', 'wa_booked_later') then
      perform _m064s.ok(format('C3 read at 09:05: %s (not due) not listed', f.tag), not _m064s.listed(f.tag, t));
    else
      perform _m064s.ok(format('C3 read at 09:05: %s (%s) listed = %s', f.tag, f.kind, not f.held_0905),
        _m064s.listed(f.tag, t) = not f.held_0905);
    end if;
  end loop;

  -- The whole read: what 0186 reads when the held rows are absent, in the same order, at every
  -- limit (with limit 1 there is no reconnect reservation, so the order is not the limit-200 order
  -- cut short). The "absent" world is made inside a subtransaction that is undone.
  foreach v_n in array array[200, 3, 2, 1] loop
    v_got := _m064s.ids(t, v_n);
    begin
      update screening_v2.phone_engagements set next_eligible_at = _m064s.at('00:00:00', 30)
       where id in (select id from _m064s.fx where held_0905);
      v_want := _m064s.ids0186(t, v_n);
      raise exception using errcode = 'MS001', message = 'm064s_rollback';
    exception when sqlstate 'MS001' then null;
    end;
    -- The read is full at this limit (it returns p_limit rows when that many can dial). Counted over
    -- every row of the read, not over the fixture alone: scripts/supabase-test.sh runs this file on a
    -- shared database, and a row another suite committed (a due reconnect takes a place before every
    -- ordinary row) can sit in a short read. On an empty database this is the fixture count.
    v_all := (select count(*) from screening_v2.list_phone_due(t, v_n, 120, null, false));
    v_cap := (select count(*) from screening_v2.list_phone_due(t, 200, 120, null, false));
    perform _m064s.ok(format('C3 slot on, limit %s: the 0186 read without the held rows, order kept', v_n),
      v_got = v_want and v_all = least(v_n, v_cap) and cardinality(v_got) <= least(v_n, 16)
        and cardinality(v_got) >= least(v_n, 16) - (v_cap - 16),
      format('got %s want %s (rows in the read %s, rows at limit 200 %s)', v_got, v_want, v_all, v_cap));
  end loop;
  perform _m064s.ok('C3 slot on: 15 of the 31 due fixture rows held, 16 listed (16 held counting the not-due nea_noon)',
    cardinality(_m064s.ids(t)) = 16 and (select count(*) from _m064s.fx where held_0905) = 16,
    cardinality(_m064s.ids(t))::text);

  -- A held row comes back at its slot, not a second earlier.
  v_slot := screening_v2.phone_retry_slot_at(_m064s.id('r01'), t);
  perform _m064s.ok('C3 r01 held at slot - 1 s', screening_v2.phone_retry_slot_holds(_m064s.id('r01'), v_slot - interval '1 second')
    and not _m064s.listed('r01', v_slot - interval '1 second'));
  perform _m064s.ok('C3 r01 listed at its slot', not screening_v2.phone_retry_slot_holds(_m064s.id('r01'), v_slot)
    and _m064s.listed('r01', v_slot));
  perform _m064s.ok('C3 r01 listed at slot + 1 s', _m064s.listed('r01', v_slot + interval '1 second'));
  perform _m064s.ok('C3 r01 listed at 20:00 (after every slot)', _m064s.listed('r01', _m064s.at('20:00:00')));
  perform _m064s.ok('C3 r01 held again at 09:05 the next day',
    screening_v2.phone_retry_slot_holds(_m064s.id('r01'), _m064s.at('09:05:00', 1)));
  perform _m064s.ok('C3 nea_noon at 12:00: listed exactly when its slot has passed',
    _m064s.listed('nea_noon', _m064s.at('12:00:00'))
      = (screening_v2.phone_retry_slot_at(_m064s.id('nea_noon'), t) <= _m064s.at('12:00:00')));
  perform _m064s.ok('C4 the 15:00 WhatsApp booking is listed at 15:10 (a scheduled row, never held)',
    _m064s.listed('wa_book_late', _m064s.at('15:10:00')));
  -- Never held at any minute of the day (every 7 minutes from 00:00 to 23:59).
  perform _m064s.ok('C4 first dials, same-day retries, call_now today, callback-owed, live appointments, scheduled, '
                    || 'WhatsApp bookings, reconnects and infra-only rows are never held',
    not exists (select 1 from _m064s.fx x, generate_series(0, 23 * 60 + 59, 7) m
                 where x.kind in ('first', 'sameday', 'call_now_today', 'callback_owed', 'live_appointment',
                                  'scheduled', 'wa_booked', 'wa_booked_later', 'reconnecting', 'infra_only')
                   and screening_v2.phone_retry_slot_holds(x.id, _m064s.at('00:00:00') + m * interval '1 minute')));

  -- phone_due_any: false when a held re-dial is the only due row, true at its slot (AC-C3). Every
  -- other due row of the database is made not due inside a subtransaction that is undone.
  begin
    update screening_v2.phone_engagements
       set next_eligible_at = _m064s.at('00:00:00', 30)
     where state in ('eligible', 'scheduled') and terminal_at is null and id <> _m064s.id('r01');
    update screening_v2.phone_engagements
       set updated_at = _m064s.at('00:00:00', 30)
     where state = 'reconnecting' and terminal_at is null;
    perform _m064s.ok('C3 precondition: r01 is the only due row',
      (select count(*) from screening_v2.list_phone_due(v_slot, 200, 120, null, false)) = 1);
    perform _m064s.ok('C3 phone_due_any is false at 09:05 (only a held re-dial is due)',
      screening_v2.phone_due_any(t, 120, false) is false);
    perform _m064s.ok('C3 phone_due_any is false at slot - 1 s', screening_v2.phone_due_any(v_slot - interval '1 second', 120, false) is false);
    perform _m064s.ok('C3 phone_due_any is true at the slot', screening_v2.phone_due_any(v_slot, 120, false));
    perform _m064s.ok('C3 phone_due_any is true at slot + 1 s', screening_v2.phone_due_any(v_slot + interval '1 second', 120, false));
    perform _m064s.on_(false);
    perform _m064s.ok('C3 phone_due_any is true at 09:05 with the switch off', screening_v2.phone_due_any(t, 120, false));
    raise exception using errcode = 'MS001', message = 'm064s_rollback';
  exception when sqlstate 'MS001' then null;
  end;
  perform _m064s.ok('C3 the subtransaction was undone (switch on again)', screening_v2.phone_retry_slot_on());

  -- C7: no read above wrote any fixture row.
  perform _m064s.ok('C7 held rows keep every column (next_eligible_at, updated_at, version, ...)',
    (select jsonb_object_agg(e.id::text, to_jsonb(e)) from screening_v2.phone_engagements e
      where e.id in (select id from _m064s.fx)) = v_img);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C4d. Beside C4b: a NULL state_reason is not 'call_now' (orchestrator amendment O2). A re-dial
-- (newest counted attempt yesterday, eligible, no appointment, no callback owed) with a NULL reason
-- touched today is held before its slot and listed from it; the same shape with reason call_now
-- written today (C3's cn_today) is never held; a NULL-reason row touched long ago (C3's r01..r12)
-- is held. The answer is never null. Kept out of _m064s.fx so the counts above are untouched.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e      uuid;
  t      timestamptz := _m064s.at('09:05:00');
  v_slot timestamptz;
  v_h    boolean;
begin
  e := _m064s.eng('nul_today', 'eligible', _m064s.at('00:00:00'), null, p_kind => 'redial_null_today');
  delete from _m064s.fx where tag = 'nul_today';
  perform _m064s.att(e, 1, _m064s.at('10:00:00', -1));
  perform _m064s.on_(true);
  v_slot := screening_v2.phone_retry_slot_at(e, t);
  perform _m064s.ok('C4d control: NULL reason, touched today, newest counted attempt yesterday, no appointment, no callback owed',
    (select state_reason is null and state = 'eligible'
            and screening_v2.phone_ist_date(updated_at) = screening_v2.phone_ist_date(t)
       from screening_v2.phone_engagements where id = e)
    and not screening_v2.phone_engagement_callback_owed(e)
    and not exists (select 1 from screening_v2.phone_appointments ap where ap.engagement_id = e)
    and (select max(ist_date) from screening_v2.phone_call_attempts where engagement_id = e)
        < screening_v2.phone_ist_date(t));

  -- (i) the NULL-reason row touched today.
  v_h := screening_v2.phone_retry_slot_holds(e, t);
  perform _m064s.ok('C4d(i) NULL reason touched today: the answer is not null at 09:05', v_h is not null);
  perform _m064s.ok('C4d(i) NULL reason touched today: held at 09:05', v_h is true, coalesce(v_h::text, 'null'));
  v_h := screening_v2.phone_retry_slot_holds(e, v_slot - interval '1 second');
  perform _m064s.ok('C4d(i) NULL reason touched today: held at slot - 1 s', v_h is true, coalesce(v_h::text, 'null'));
  v_h := screening_v2.phone_retry_slot_holds(e, v_slot);
  perform _m064s.ok('C4d(i) NULL reason touched today: free at the slot (not null)', v_h is false, coalesce(v_h::text, 'null'));
  perform _m064s.ok('C4d(i) not listed at 09:05',
    not exists (select 1 from screening_v2.list_phone_due(t, 200, 120, e, false)));
  perform _m064s.ok('C4d(i) listed at the slot',
    exists (select 1 from screening_v2.list_phone_due(v_slot, 200, 120, e, false)));
  perform _m064s.ok('C4d(i) held_ids names it at 09:05',
    screening_v2.phone_retry_slot_held_ids(t, array[e]) = jsonb_build_object('on', true, 'held', jsonb_build_array(e)));

  -- (ii) the same shape with reason call_now written today: never held, never null.
  perform _m064s.ok('C4d(ii) call_now written today (cn_today): not held and not null at any minute of the day',
    not exists (select 1 from generate_series(0, 23 * 60 + 59, 7) m
                 where screening_v2.phone_retry_slot_holds(_m064s.id('cn_today'),
                         _m064s.at('00:00:00') + m * interval '1 minute') is distinct from false));
  perform _m064s.ok('C4d(ii) cn_today listed at 09:05',
    exists (select 1 from screening_v2.list_phone_due(t, 200, 120, _m064s.id('cn_today'), false)));

  -- (iii) a NULL-reason re-dial touched long ago (C3's r01; every r01..r12 is checked in C3).
  v_h := screening_v2.phone_retry_slot_holds(_m064s.id('r01'), t);
  perform _m064s.ok('C4d(iii) NULL reason touched long ago (r01): held at 09:05 and not null', v_h is true,
    coalesce(v_h::text, 'null'));
  perform _m064s.ok('C4d(iii) r01 has a NULL reason',
    (select state_reason is null from screening_v2.phone_engagements where id = _m064s.id('r01')));

  perform _m064s.on_(false);
  v_h := screening_v2.phone_retry_slot_holds(e, t);
  perform _m064s.ok('C4d switch off: false, not null', v_h is false, coalesce(v_h::text, 'null'));
  update screening_v2.phone_engagements set next_eligible_at = _m064s.at('00:00:00', 30) where id = e;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C6. The Call now urgent read: the same rows with the slot on and off. The fixture is a re-dial
-- with a fresh Call now stamp but no call_now reason (an already-due row the press only stamps):
-- list_phone_due holds it until its slot, the urgent read offers it at once either way.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  t     timestamptz := _m064s.at('09:05:00');
  e     uuid;
  v_on  uuid[];
  v_off uuid[];
begin
  perform _m064s.ok('C6 09:05 IST is inside calling hours', screening_v2.phone_ist_window_open(t));
  insert into screening_v2.partner_connections (id, label, status, is_home, products, daily_start_cap,
      max_live_assessments, service_user_id)
  values (md5('m064s:conn')::uuid, 'M064 slot partner', 'active', false, array['phone'], 50, 50, md5('m064s:owner')::uuid);
  insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name, active, call_now)
  values (md5('m064s:type')::uuid, md5('m064s:conn')::uuid, 'phone', null, 'M064 slot Call now', true, true);
  e := _m064s.eng('urgent', 'eligible', '2000-01-01T00:30:00Z', p_held => true, p_kind => 'redial');
  perform _m064s.att(e, 1, _m064s.at('10:00:00', -1));
  update screening_v2.phone_engagements set call_now_at = _m064s.at('09:00:00') where id = e;
  insert into screening_v2.partner_assessments (connection_id, assessment_type_id, product, external_application_id,
      external_candidate_id, external_job_id, request_digest, state, channel, origin, call_now,
      call_now_requested_at, call_now_day, call_now_outcome)
  values (md5('m064s:conn')::uuid, md5('m064s:type')::uuid, 'phone', 'm064-slot-app-urgent', 'm064-slot-cand-urgent',
          'm064-slot-job', md5('m064s:digest') || md5('m064s:digest2'), 'active', 'phone', 'home_link', true,
          _m064s.at('09:00:00'), date '2033-02-16', 'stamped');

  perform _m064s.on_(false);
  select coalesce(array_agg(d.id), '{}') into v_off from screening_v2.list_phone_call_now_due(t, 5, 120, false) d;
  perform _m064s.on_(true);
  select coalesce(array_agg(d.id), '{}') into v_on from screening_v2.list_phone_call_now_due(t, 5, 120, false) d;
  perform _m064s.ok('C6 control: the Call now read offers the stamped re-dial', e = any (v_off), v_off::text);
  perform _m064s.ok('C6 list_phone_call_now_due: the same rows with the slot on and off', v_on = v_off,
    format('on %s off %s', v_on, v_off));
  perform _m064s.ok('C6 the due read holds that re-dial until its slot', screening_v2.phone_retry_slot_holds(e, t)
    and not _m064s.listed('urgent', t));

  -- The WhatsApp booking read (0246): the same rows on and off, the two 09:00 bookings among them,
  -- neither ever held. The dialler's switch is made clear for this read (undone with the rest).
  insert into screening_v2.phone_control (control_key) values ('default') on conflict (control_key) do nothing;
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null
   where control_key = 'default';
  perform _m064s.on_(false);
  select coalesce(array_agg(d.id order by d.id), '{}') into v_off from screening_v2.list_phone_wa_book_due(t, 5, 120, false) d;
  perform _m064s.on_(true);
  select coalesce(array_agg(d.id order by d.id), '{}') into v_on from screening_v2.list_phone_wa_book_due(t, 5, 120, false) d;
  perform _m064s.ok('C6 control: the booking read offers both 09:00 WhatsApp bookings',
    _m064s.id('wa_book') = any (v_off) and _m064s.id('wa_direct') = any (v_off), v_off::text);
  perform _m064s.ok('C6 list_phone_wa_book_due: the same rows with the slot on and off', v_on = v_off,
    format('on %s off %s', v_on, v_off));
  perform _m064s.ok('C6 neither WhatsApp booking is held, and both are in the due read too',
    not screening_v2.phone_retry_slot_holds(_m064s.id('wa_book'), t)
    and not screening_v2.phone_retry_slot_holds(_m064s.id('wa_direct'), t)
    and _m064s.listed('wa_book', t) and _m064s.listed('wa_direct', t));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C13. phone_retry_slot_held_ids.
-- ═════════════════════════════════════════════════════════════════════
create function _m064s.raises_22023(p_now timestamptz, p_ids uuid[]) returns boolean language plpgsql as $$
begin
  perform screening_v2.phone_retry_slot_held_ids(p_now, p_ids);
  return false;
exception when sqlstate '22023' then
  return true;
end;
$$;

do $$
declare
  t      timestamptz := _m064s.at('09:05:00');
  v_all  uuid[] := (select array_agg(id order by tag) from _m064s.fx);
  v_held uuid[] := (select array_agg(id order by tag) from _m064s.fx where held_0905);
  v      jsonb;
  v_200  uuid[] := (select array_agg(md5('m064s:ids:' || g)::uuid) from generate_series(1, 200) g);
begin
  perform _m064s.on_(false);
  v := screening_v2.phone_retry_slot_held_ids(t, v_all);
  perform _m064s.ok('C13 switch off: {"on": false, "held": []} for ids with held kinds among them',
    v = '{"on": false, "held": []}'::jsonb, v::text);
  v := screening_v2.phone_retry_slot_held_ids(t, v_held);
  perform _m064s.ok('C13 switch off: {"on": false, "held": []} for held kinds only', v = '{"on": false, "held": []}'::jsonb, v::text);
  v := screening_v2.phone_retry_slot_held_ids(t, null);
  perform _m064s.ok('C13 switch off: null ids', v = '{"on": false, "held": []}'::jsonb, v::text);

  perform _m064s.on_(true);
  v := screening_v2.phone_retry_slot_held_ids(t, v_all);
  perform _m064s.ok('C13 switch on: "on" true and "held" exactly the held ids',
    jsonb_typeof(v -> 'on') = 'boolean' and (v ->> 'on')::boolean
    and jsonb_typeof(v -> 'held') = 'array'
    and (select array_agg(x::uuid order by x::uuid) from jsonb_array_elements_text(v -> 'held') x)
        = (select array_agg(x order by x) from unnest(v_held) x)
    and (select count(*) from jsonb_object_keys(v)) = 2, v::text);
  v := screening_v2.phone_retry_slot_held_ids(t, array[_m064s.id('f01'), _m064s.id('sched'), _m064s.id('recon'),
                                                         _m064s.id('wa_book')]);
  perform _m064s.ok('C13 switch on: no held id among them -> held []', v = '{"on": true, "held": []}'::jsonb, v::text);
  v := screening_v2.phone_retry_slot_held_ids(t, '{}'::uuid[]);
  perform _m064s.ok('C13 switch on: [] ids', v = '{"on": true, "held": []}'::jsonb, v::text);
  v := screening_v2.phone_retry_slot_held_ids(t, null);
  perform _m064s.ok('C13 switch on: null ids', v = '{"on": true, "held": []}'::jsonb, v::text);
  v := screening_v2.phone_retry_slot_held_ids(t, v_200);
  perform _m064s.ok('C13 200 ids (none known) pass', v = '{"on": true, "held": []}'::jsonb, v::text);
  v := screening_v2.phone_retry_slot_held_ids(_m064s.at('20:00:00'), v_all);
  perform _m064s.ok('C13 at 20:00 nothing is held', v = '{"on": true, "held": []}'::jsonb, v::text);

  perform _m064s.ok('C13 201 ids raise 22023', _m064s.raises_22023(t, v_200 || md5('m064s:ids:201')::uuid));
  perform _m064s.ok('C13 null p_now raises 22023', _m064s.raises_22023(null, v_all));
  perform _m064s.ok('C13 infinite p_now raises 22023', _m064s.raises_22023('infinity'::timestamptz, v_all));
  perform _m064s.ok('C13 -infinite p_now raises 22023', _m064s.raises_22023('-infinity'::timestamptz, v_all));
  perform _m064s.on_(false);
  perform _m064s.ok('C13 201 ids raise 22023 with the switch off too', _m064s.raises_22023(t, v_200 || md5('m064s:ids:201')::uuid));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C4c. A scheduled row is never held, even when no live appointment is left and no callback is owed
-- (its booking was cancelled yesterday and the row has not moved on yet): the hold reads
-- e.state = 'eligible', not only the appointment (AC-C4). Kept out of _m064s.fx so the counts above
-- are untouched.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  e uuid;
  t timestamptz := _m064s.at('09:05:00');
begin
  e := _m064s.eng('sched_stale', 'scheduled', _m064s.at('10:00:00', -1), p_kind => 'scheduled_stale');
  delete from _m064s.fx where tag = 'sched_stale';
  perform _m064s.att(e, 1, _m064s.at('09:00:00', -1));
  perform _m064s.appt(e, _m064s.at('09:30:00', -1), 'cancelled');
  perform _m064s.on_(true);
  perform _m064s.ok('C4c control: the stale scheduled row has no live appointment, owes no callback and has an earlier-day attempt',
    not screening_v2.phone_engagement_callback_owed(e) and not exists (select 1 from screening_v2.phone_appointments ap
                 where ap.engagement_id = e and ap.status in ('scheduled', 'confirmed'))
    and exists (select 1 from screening_v2.phone_call_attempts a where a.engagement_id = e));
  perform _m064s.ok('C4c a scheduled row without a live appointment is never held (any minute of the day)',
    not exists (select 1 from generate_series(0, 23 * 60 + 59, 7) m
                 where screening_v2.phone_retry_slot_holds(e, _m064s.at('00:00:00') + m * interval '1 minute')));
  perform _m064s.ok('C4c and held_ids never names it',
    screening_v2.phone_retry_slot_held_ids(t, array[e]) = '{"on": true, "held": []}'::jsonb);
  perform _m064s.on_(false);
  delete from screening_v2.phone_appointments where engagement_id = e;
  update screening_v2.phone_engagements set next_eligible_at = _m064s.at('00:00:00', 30) where id = e;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- C9. 1,500 held re-dials at the head, one free first dial behind them.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  t        timestamptz := _m064s.at('09:05:00');
  v_rows   uuid[];
  v_free   uuid := md5('m064s:bulk:eng:1501')::uuid;
  v_d0     bigint;
  v_d1     bigint;
  v_h0     bigint;
  v_h1     bigint;
begin
  -- Every other due row of the database leaves the read (not due for 30 days): only the bulk rows
  -- are due.
  update screening_v2.phone_engagements set next_eligible_at = _m064s.at('00:00:00', 30)
   where state in ('eligible', 'scheduled') and terminal_at is null;
  update screening_v2.phone_engagements set updated_at = _m064s.at('00:00:00', 30)
   where state = 'reconnecting' and terminal_at is null;

  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  select md5('m064s:bulk:cand:' || g)::uuid, md5('m064s:role')::uuid, 'M064 slot bulk ' || g, md5('m064s:owner')::uuid, 'screened'
    from generate_series(1, 1501) g;
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id)
  select md5('m064s:bulk:link:' || g)::uuid, 'm064-slot-bulk-' || g, 'm064-slot-job', 'm064-slot-stage-christy',
         md5('m064s:map')::uuid, md5('m064s:bulk:cand:' || g)::uuid
    from generate_series(1, 1501) g;
  -- 1,500 re-dials, oldest first (1900-01-01 + g s, older than any real row); the free first dial
  -- (g = 1501) after them all.
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, created_at, updated_at)
  select md5('m064s:bulk:eng:' || g)::uuid, md5('m064s:bulk:link:' || g)::uuid, md5('m064s:bulk:cand:' || g)::uuid,
         md5('m064s:role')::uuid, 'eligible', '1900-01-01T00:00:00Z'::timestamptz + g * interval '1 second',
         '1900-01-01T00:00:00Z'::timestamptz + g * interval '1 second'
    from generate_series(1, 1501) g;
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, outcome_class, ist_date, ist_day_seq, prior_engagement_state,
     admitted_at, ended_at, created_at)
  select md5('m064s:bulk:eng:' || g)::uuid, 1, 0, 'initial', 'ended', 'no_answer', date '2033-02-15', 1, 'eligible',
         _m064s.at('10:00:00', -1), _m064s.at('10:01:00', -1), _m064s.at('10:00:00', -1)
    from generate_series(1, 1500) g;
  -- Fresh statistics, as production has: with the statistics of the near-empty tables the planner
  -- may scan every due engagement for the SIBLING block of the one free row (0216's
  -- phone_due_sibling_blocked, which 0251 does not touch) and run phone_due_row_dialable on each of
  -- them inside it, which would hide what this check measures.
  analyze screening_v2.phone_engagements;
  analyze screening_v2.candidates;
  analyze screening_v2.ashby_application_links;
  analyze screening_v2.phone_call_attempts;

  perform _m064s.on_(true);
  perform _m064s.ok('C9 precondition: all 1,500 bulk re-dials are held at 09:05',
    (select count(*) from generate_series(1, 1500) g
      where screening_v2.phone_retry_slot_holds(md5('m064s:bulk:eng:' || g)::uuid, t)) = 1500);

  set local track_functions = 'all';
  select coalesce(sum(calls), 0) into v_d0 from pg_stat_xact_user_functions
   where schemaname = 'screening_v2' and funcname = 'phone_due_row_dialable';
  select coalesce(sum(calls), 0) into v_h0 from pg_stat_xact_user_functions
   where schemaname = 'screening_v2' and funcname = 'phone_retry_slot_holds';
  select array_agg(id) into v_rows from screening_v2.list_phone_due(t, 1, 120, null, false);
  select coalesce(sum(calls), 0) into v_d1 from pg_stat_xact_user_functions
   where schemaname = 'screening_v2' and funcname = 'phone_due_row_dialable';
  select coalesce(sum(calls), 0) into v_h1 from pg_stat_xact_user_functions
   where schemaname = 'screening_v2' and funcname = 'phone_retry_slot_holds';
  raise notice 'm064_slot: C9 list_phone_due(limit 1) behind 1,500 held rows: phone_due_row_dialable % call(s), phone_retry_slot_holds % call(s)',
    v_d1 - v_d0, v_h1 - v_h0;
  perform _m064s.ok('C9 limit 1 returns the free first dial behind 1,500 held re-dials', v_rows = array[v_free],
    coalesce(v_rows::text, 'none'));
  perform _m064s.ok('C9 the per-row dialable check ran at most once', v_d1 - v_d0 <= 1, (v_d1 - v_d0)::text);
  perform _m064s.ok('C9 control: the counters count (the hold ran for every held row)', v_h1 - v_h0 >= 1500,
    (v_h1 - v_h0)::text);
  -- With the switch off the same read returns the oldest re-dial (0186's answer).
  perform _m064s.on_(false);
  select array_agg(id) into v_rows from screening_v2.list_phone_due(t, 1, 120, null, false);
  perform _m064s.ok('C9 switch off: limit 1 returns the oldest re-dial again',
    v_rows = array[md5('m064s:bulk:eng:1')::uuid], coalesce(v_rows::text, 'none'));
end;
$$;

do $$ begin raise notice 'm064_slot: all assertions passed'; end $$;

rollback;
