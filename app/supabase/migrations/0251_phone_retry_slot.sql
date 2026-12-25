-- =====================================================================
-- 0251 phone retry slot: next-day re-dials spread over 10:00-19:59 IST (M064, WP-C)
--
-- WHY (owner, 2026-12-25: "address ... the 9am burst calling problems"). Almost every next-day
-- re-dial falls due at exactly 09:00 IST, when the calling window opens: yesterday's no-answer rows
-- are all moved back to eligible overnight with no later next_eligible_at, so the due read offers
-- them all at the first pass of the day. 09:00 also carries 31.2% rejections against 6.4% at 10:00.
--
-- WHAT THIS FILE ADDS. A read-time slot, nothing stored:
--   phone_retry_slot_at(engagement, p_now)     one minute in 10:00-19:59 IST of p_now's IST day, from
--                                              a digest of (engagement id, IST date): stable within
--                                              a day, different every day, uniform over 600 minutes.
--   phone_retry_slot_holds(engagement, p_now)  true for an ordinary eligible re-dial (its newest
--                                              counted attempt is on an earlier IST day) before that
--                                              slot, while phone_dial_rules.retry_slot_on is true.
--                                              Never holds a first dial, a same-day second dial, a
--                                              row brought forward today (state_reason call_now
--                                              written today; a NULL reason is not call_now, so a
--                                              NULL-reason re-dial touched today is still held),
--                                              a callback-owed row, a row with a
--                                              live appointment, a scheduled or reconnecting row.
--                                              Declared cost 10 so the planner evaluates it before
--                                              the due read's per-row checks (cost 100): a held row
--                                              never pays them.
--   phone_retry_slot_held_ids(p_now, ids)      {"on": switch, "held": [the ids held now]}, at most 200
--                                              ids: the API's guard for its legacy fallback read,
--                                              which cannot call a function per row.
--   list_phone_due                             re-declared from its newest (and only) definition,
--                                              0186, byte for byte, plus ONE marked hunk: the hold is
--                                              the first qualifier of the ordinary batch (rest). A
--                                              held row is absent from the read (not refused), keeps
--                                              its updated_at and so its place, and comes back at its
--                                              slot. m064-retry-slot-migration.test.ts strips the
--                                              hunk and compares with 0186 byte for byte.
--
-- INERT AS SHIPPED. retry_slot_on ships false (0250): the hold answers false at its first operand,
-- so list_phone_due returns exactly 0186's rows in 0186's order and phone_retry_slot_held_ids answers
-- {"on": false, "held": []}. Nothing here writes a row. The urgent reads (list_phone_call_now_due,
-- list_phone_wa_tap_due) and the admission function do not call the hold.
--
-- CLOCK. p_now is the only clock: no function here reads the machine clock.
--
-- DEPLOY. Functions only (three new, one re-declared with the same signature, grants and comment
-- plus one sentence). Every function sets search_path only (no other SET clause, no owner change):
-- nothing needs more than the migration role, which is not a superuser. Idempotent.
--
-- ROLLBACK. Leave retry_slot_on false (or set it back to false: one update, effective on the next
-- read). A later forward migration may re-declare list_phone_due from 0186.
-- =====================================================================

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. The slot: one minute in 10:00-19:59 IST, keyed on (engagement, IST date).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.phone_retry_slot_at(p_engagement_id uuid, p_now timestamptz)
returns timestamptz language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select ((screening_v2.phone_ist_date(p_now) + time '10:00') at time zone 'Asia/Kolkata')
         + make_interval(mins => (('x' || substr(screening_v2.sha256_hex(
               p_engagement_id::text || ':' || screening_v2.phone_ist_date(p_now)::text), 1, 7))::bit(28)::integer % 600));
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. The hold: an ordinary eligible re-dial before today's slot, while the switch is on.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.phone_retry_slot_holds(p_engagement_id uuid, p_now timestamptz)
returns boolean language sql stable security definer cost 10
set search_path = pg_catalog, screening_v2 as $$
  select screening_v2.phone_retry_slot_on()
     and p_now < screening_v2.phone_retry_slot_at(p_engagement_id, p_now)
     and exists (select 1 from screening_v2.phone_engagements e
                  where e.id = p_engagement_id
                    and e.state = 'eligible'
                    and e.terminal_at is null
                    and not (e.state_reason is not distinct from 'call_now'
                             and screening_v2.phone_ist_date(e.updated_at) = screening_v2.phone_ist_date(p_now)))
     and not screening_v2.phone_engagement_callback_owed(p_engagement_id)
     and not exists (select 1 from screening_v2.phone_appointments ap
                      where ap.engagement_id = p_engagement_id and ap.status in ('scheduled','confirmed'))
     and coalesce((select max(a.ist_date) from screening_v2.phone_call_attempts a
                    where a.engagement_id = p_engagement_id
                      and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')),
                  screening_v2.phone_ist_date(p_now)) < screening_v2.phone_ist_date(p_now);
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. The held ids, for the API's legacy fallback read: {"on": boolean, "held": [uuid, ...]}.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.phone_retry_slot_held_ids(p_now timestamptz, p_ids uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_now is null or not isfinite(p_now) or cardinality(coalesce(p_ids, '{}'::uuid[])) > 200 then
    raise exception using errcode = '22023', message = 'phone_retry_slot_held_ids: bad input';
  end if;
  return jsonb_build_object(
    'on', screening_v2.phone_retry_slot_on(),
    'held', coalesce((select jsonb_agg(x) from unnest(coalesce(p_ids, '{}'::uuid[])) x
                       where screening_v2.phone_retry_slot_holds(x, p_now)), '[]'::jsonb));
end;
$$;

comment on function screening_v2.phone_retry_slot_at(uuid, timestamptz) is
  '0251 (M064): the re-dial slot of one engagement on p_now''s IST day: one minute in 10:00-19:59 IST '
  'from a digest of (engagement id, IST date). Stable within a day, different every day. Read-only.';
comment on function screening_v2.phone_retry_slot_holds(uuid, timestamptz) is
  '0251 (M064): true while phone_dial_rules.retry_slot_on is true for an ordinary eligible re-dial '
  '(newest counted attempt on an earlier IST day) before today''s slot. Never a first dial, a same-day '
  'second dial, a row brought forward today (call_now), a callback-owed row, a live appointment, a '
  'scheduled or reconnecting row. Cost 10: evaluated before the due read''s per-row checks. Read-only.';
comment on function screening_v2.phone_retry_slot_held_ids(timestamptz, uuid[]) is
  '0251 (M064): {"on": the switch, "held": the given ids (at most 200) the slot holds at p_now}; '
  '"held" is [] while the switch is off. Bad input (null or infinite p_now, more than 200 ids) raises '
  'SQLSTATE 22023. The API''s guard for its legacy fallback read. Read-only. Service-role-only.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. list_phone_due: 0186, byte for byte, plus one marked hunk (the hold, first in rest).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.list_phone_due(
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
     where -- ▼ 0251 retry slot
           not screening_v2.phone_retry_slot_holds(d.id, p_now) and
           -- ▲ 0251 retry slot
           (coalesce(p_exclude_phone_parsing, false) is false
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

revoke all on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean)
  from public, anon, authenticated;
grant execute on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean)
  to service_role;

comment on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean) is
  '0186 (M045 S5a): the due phone engagements that can dial now, in the runtime reader''s order '
  'and shape: today''s due read of the rows phone_due_row_dialable passes and the sibling block '
  'does not hold back, evaluated live, so a blocked row leaves the read while blocked and returns '
  'when the cause clears. The per-row checks run only until the limit is filled. Admission still '
  'decides every offered row. Read-only; never returns a number. Service-role-only. 0251 (M064): '
  'an ordinary re-dial the retry slot holds (phone_retry_slot_holds) is left out of the ordinary '
  'batch until its slot, checked first; with retry_slot_on false the read is 0186''s exactly.';

revoke all on function screening_v2.phone_retry_slot_at(uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_retry_slot_holds(uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_retry_slot_held_ids(timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function screening_v2.phone_retry_slot_at(uuid, timestamptz) to service_role;
grant execute on function screening_v2.phone_retry_slot_holds(uuid, timestamptz) to service_role;
grant execute on function screening_v2.phone_retry_slot_held_ids(timestamptz, uuid[]) to service_role;

notify pgrst, 'reload schema';
