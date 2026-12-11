-- 0186 (M045 S5a): read-only functions for the phone due pass, and one index. Nothing else.
--
-- WHY. The due pass runs every 7.5 to 15 s around the clock on every API machine. Measured on
-- production (read-only, 2026-12-11):
--   * each pass reads the test gate (phone_test_gates) and then phone_backlog, which counts whole
--     tables (engagements by state, every attempt, every appointment, 24 h of call events) only
--     to learn three facts about ONE row, the phone_control halt switch. phone_backlog has run
--     834,111 times at 4.7 ms; phone_test_gates was read 1.22 million times;
--   * every pass offers, and admission refuses, the same undialable rows again
--     (`admission_refused:suppressed`, `admission_refused:mapping_not_enabled`,
--     `phone_due_skip appointment_not_due`, `phone_due_skip no_session`,
--     `phone_session_unavailable:existing_terminal`), diagnostic `gate.0:ex15:of1:di0`. Each costs
--     a number read, a session lookup or insert and an admission round trip, for ever.
--
-- WHAT. New functions and one index. No table, column, row, trigger or existing function
-- changes, so nothing that runs today behaves differently until the API switches are turned on
-- (PHONE_DUE_GATE_MODE=gate, PHONE_DUE_READ_MODE=dialable; both default to today's reads).
--
--   phone_due_gate(p_now)
--       The halt switch exactly as phone_backlog reports it (control_present, halted,
--       halt_reason; a missing control row reads halted with halt_unreadable), plus the one
--       active test gate exactly as the runtime reader selects it today (unconsumed, expiring
--       after p_now, soonest first). Two single-row reads instead of four table counts and a
--       separate gate read. phone_backlog stays, unchanged, for /api/phone/health and Mission
--       Control.
--
--   phone_due_row_dialable(p_engagement_id, p_now)
--       Whether ONE due engagement can dial now, evaluated live (no marks, no events, so a row
--       is dialable again the moment its cause clears):
--         a. the runtime's own two gates that admission does not hold: a scheduled engagement
--            needs its live appointment (scheduled or confirmed) to have started, and a bound
--            session must still be resumable (live, created/waiting/in_progress), else the
--            session port refuses it (`existing_terminal`) and never mints;
--         b. every refusal the admission function gives FOR THE ROW and that the due pass
--            classifies benign, copied from its newest definition (0130 section 3) in its own
--            order: application terminal or not live, mapping missing or not enabled, consent
--            missing, not granted, expired or short of the active template, an invalid number,
--            suppression of the line or the person, not yet eligible, the no-answer budget
--            spent, two dials of this engagement today, another engagement of this person or
--            line live now, or (for a cold call) this person or line dialled today.
--       NOT a reason to drop, on purpose: refusals the due pass classifies STARVING (ingestion
--       not ready, an inactive consent template) keep the row, so the starvation alarm keeps
--       seeing them, and a row whose FIRST refusal in admission's order is starving is kept even
--       if a later check would also refuse it. Refusals about the LANE (halted, outside the
--       window, the fleet daily cap, the fleet at capacity) are not evaluated here at all: they
--       stay with the pass's existing gates and budget.
--       Every check is one index-driven lookup for this row (the engagement, link, candidate,
--       mapping and session by primary key; the appointment by engagement; the consent by
--       candidate; suppression by digest and by person; attempts by engagement, reached for the
--       person through the engagement's candidate index and for the line through the
--       candidate phone index), evaluated in admission's order and stopping at the first that
--       fails, so its cost does not grow with the backlog or with the day's attempts.
--
--   phone_due_sibling_blocked(p_engagement_id, p_now, p_reconnect_backoff_seconds,
--                             p_exclude_phone_parsing)
--       SIBLING BLOCK, kept to match the legacy pass; removing it is the owner's decision. The
--       legacy pass claims a candidate when it examines one of their engagements, so the same
--       person's later engagement is skipped (`candidate_already_offered`) on every pass while an
--       undialable one sorts ahead of it. True when the same candidate has another due
--       engagement that the legacy pass would examine and claim first (not held, not predicted
--       paused, its appointment started) and that this read drops.
--
--   list_phone_due(p_now, p_limit, p_reconnect_backoff_seconds, p_only_engagement_id,
--                  p_exclude_phone_parsing)
--       The due engagements that can dial now, in the order the runtime reader returns them
--       today (due reconnects first, at most p_limit - 1 of them, then the rest oldest
--       updated_at first), with the same columns: today's due read (states, terminal_at, the
--       clock and reconnect-backoff filters, the phone_parsing hold) of the rows that are
--       dialable now and not sibling-blocked. The due rows are filtered and sorted cheaply
--       (columns only), and the two per-row functions run on them in that order only until the
--       limit is filled: the cost is the due rows' sort plus the per-row checks of the rows
--       returned and of the blocked rows passed over on the way.
--       The admission function is NOT replaced: it still runs for every offered row, under its
--       locks, and has the last word. This read only stops offering rows it would refuse.
--
--   phone_due_any(p_now, p_reconnect_backoff_seconds, p_exclude_phone_parsing)
--       true when list_phone_due would return at least one row: the same predicate, for a
--       later slice's work probe. Nothing calls it yet.
--
--   phone_due_stuck_sessions()
--       How many due engagements are bound to a session that can never resume. The dialable read
--       drops them (the session port would refuse them every pass); this count keeps them visible
--       on /api/phone/health (`stuck_terminal_sessions`) and in a periodic warn line.
--
--   idx_phone_suppressions_candidate on phone_suppressions (candidate_id): the person half of
--   the suppression check, which no index served. The table is small (one row per opt-out) and
--   written rarely; the build holds a SHARE lock on it alone until this migration commits.
--
-- SAFETY. Every function is STABLE, SECURITY DEFINER with a pinned search_path, executable by
-- service_role only, and writes nothing. The candidate number is read only inside SQL (validated
-- and digested for the suppression check exactly as admission does) and never returned. Proven
-- against phone_backlog and against the admission function itself, refusal by refusal, with the
-- plans checked on a few thousand due rows, by app/supabase/tests/m045_phone_due_assert.sql
-- (scripts/test-m045-phone-due.sh).
--
-- WAY BACK. The switches default to today's reads; turning them off returns the API to them at
-- once, and the API falls back to them for a pass on any error from these functions. The
-- functions and the index can stay; dropping them is safe once no API version calls them.

set local lock_timeout = '10s';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 0. The one index (the person half of the suppression check).
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create index if not exists idx_phone_suppressions_candidate
  on screening_v2.phone_suppressions (candidate_id);

comment on index screening_v2.idx_phone_suppressions_candidate is
  '0186 (M045 S5a): serves the person half of the suppression check in phone_due_row_dialable.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 1. phone_due_gate
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create or replace function screening_v2.phone_due_gate(
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_halted_at   timestamptz;
  v_halt_reason text;
  v_ctl_found   boolean;
  v_gate_id     uuid;
  v_gate_cand   uuid;
  v_gate_eng    uuid;
  v_gate_exp    timestamptz;
begin
  -- The halt, read and reported exactly as phone_backlog reports it (0042 section 21).
  select halted_at, halt_reason into v_halted_at, v_halt_reason
    from screening_v2.phone_control where control_key = 'default';
  v_ctl_found := found;

  -- The one active candidate test gate, selected as the runtime reader selects it.
  select g.id, g.candidate_id, g.engagement_id, g.expires_at
    into v_gate_id, v_gate_cand, v_gate_eng, v_gate_exp
    from screening_v2.phone_test_gates g
   where g.consumed_at is null
     and g.expires_at > p_now
   order by g.expires_at asc
   limit 1;

  return jsonb_build_object(
    'status', 'ok',
    'admission', jsonb_build_object(
      -- A missing singleton reports halted TRUE, as phone_backlog does: never "running".
      'control_present', v_ctl_found,
      'halted', (not v_ctl_found) or v_halted_at is not null,
      'halt_reason', case when v_ctl_found then v_halt_reason else 'halt_unreadable' end),
    'test_gate', case when v_gate_id is null then null else jsonb_build_object(
      'id', v_gate_id,
      'candidate_id', v_gate_cand,
      'engagement_id', v_gate_eng,
      'expires_at', v_gate_exp) end);
end;
$$;

revoke all on function screening_v2.phone_due_gate(timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.phone_due_gate(timestamptz) to service_role;

comment on function screening_v2.phone_due_gate(timestamptz) is
  '0186 (M045 S5a): the phone halt switch exactly as phone_backlog reports it (a missing control '
  'row reads halted, halt_unreadable) plus the one active test gate, in one read for the due pass '
  'and the shell halt banner. Read-only; no candidate data beyond the gate''s opaque ids. '
  'Service-role-only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 2. phone_due_row_dialable
-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- One SELECT with no FROM at the top, so every check is a correlated sub-select of THIS row
-- (never turned into a join over a whole table), and the AND chain is evaluated left to right
-- and stops at the first false. NULL (no consent record, no such engagement) reads as false.
create or replace function screening_v2.phone_due_row_dialable(
  p_engagement_id uuid,
  p_now           timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select
      -- a. The runtime's gates that admission does not hold.
      --    A scheduled engagement is due when its live appointment has started.
      (e.state <> 'scheduled' or exists (
         select 1 from screening_v2.phone_appointments a
          where a.engagement_id = e.id
            and a.status in ('scheduled', 'confirmed')
            and a.starts_at <= p_now))
      --    A bound session must still be resumable, or the session port refuses the row.
      and (e.session_id is null or exists (
         select 1 from screening_v2.call_sessions s
          where s.id = e.session_id
            and s.mode = 'live'
            and s.status in ('created', 'waiting', 'in_progress')))
      -- b. Admission's benign row refusals, in admission's order.
      and l.terminal_state is null                                     -- application_terminal
      and l.lifecycle not in ('completed', 'cancelled')                 -- application_not_live
      and exists (select 1 from screening_v2.ashby_job_mappings m       -- mapping_not_enabled
                   where m.id = l.job_mapping_id and m.status = 'enabled')
      and (
        -- ingestion_not_ready is a STARVING refusal: such a row stays in the read, whatever
        -- admission would check after it, so the starvation alarm keeps seeing it. The gate
        -- applies only to a resume-backed application (0130's M017-a intake gate).
        (l.intake_type is distinct from 'phone_parsing'
         and (l.external_resume_file_handle is null
              or (select r.state from screening_v2.ashby_resume_ingestions r
                   where r.application_link_id = l.id) is distinct from 'ready'))
        or (
          -- consent_missing, consent_not_granted, consent_expired: the LATEST record, ordered
          -- as admission orders it.
          coalesce((
            select cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)
              from screening_v2.consent_records cr
             where cr.candidate_id = e.candidate_id
             order by cr.created_at desc, cr.id desc
             limit 1), false)
          and (
            -- consent_template_inactive is a lane refusal (starving): the row stays.
            not exists (select 1 from screening_v2.consent_templates t0 where t0.is_active)
            or (
              coalesce((                                                -- consent_subset_missing
                select (select t.required_consents
                          from screening_v2.consent_templates t
                         where t.is_active
                         order by t.updated_at desc, t.id desc
                         limit 1) <@ cr.consents
                  from screening_v2.consent_records cr
                 where cr.candidate_id = e.candidate_id
                 order by cr.created_at desc, cr.id desc
                 limit 1), false)
              and coalesce(c.phone_valid, false)                        -- phone_invalid
              and c.phone_e164 is not null
              and c.phone_e164 ~ '^\+91[6-9][0-9]{9}$'
              and not exists (select 1 from screening_v2.phone_suppressions s1   -- suppressed (line)
                               where s1.phone_sha256 = screening_v2.sha256_hex(c.phone_e164))
              and not exists (select 1 from screening_v2.phone_suppressions s2   -- suppressed (person)
                               where s2.candidate_id = e.candidate_id)
              and (e.next_eligible_at is null or e.next_eligible_at <= p_now)    -- not_yet_eligible
              -- The budget and the engagement's own day count apply to initial, no_answer_retry
              -- and scheduled; a reconnect redeems a budget charged at the grant.
              and (e.state = 'reconnecting'                             -- no_answer_budget_exhausted
                   or e.no_answer_attempts < e.no_answer_limit)
              and (e.state = 'reconnecting' or (                        -- daily_attempt_exists
                   select count(*) from screening_v2.phone_call_attempts a
                    where a.engagement_id = e.id
                      and a.ist_date = screening_v2.phone_ist_date(p_now)
                      and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
                      and (a.state <> 'abandoned'
                           or a.abandon_reason is distinct from 'infra_deferred')) < 2)
              -- candidate_call_in_flight (Guard A, every kind): another engagement of this person
              -- or of anyone on this line has a live call. Two lookups instead of one OR: the
              -- person through the engagement candidate index, the line through the candidate
              -- phone index; attempts through the engagement index.
              and not exists (
                   select 1
                     from screening_v2.phone_engagements e2
                     join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                    where e2.candidate_id = e.candidate_id
                      and e2.id <> e.id
                      and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                      and a.lease_expires_at > p_now)
              and not exists (
                   select 1
                     from screening_v2.candidates c2
                     join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                     join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                    where c2.phone_e164 = c.phone_e164
                      and e2.id <> e.id
                      and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                      and a.lease_expires_at > p_now)
              -- candidate_daily_attempt_exists (Guard B): only a cold call (initial or
              -- no_answer_retry, i.e. an eligible engagement); scheduled and reconnect are exempt.
              and (e.state <> 'eligible' or (
                   not exists (
                     select 1
                       from screening_v2.phone_engagements e2
                       join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                      where e2.candidate_id = e.candidate_id
                        and e2.id <> e.id
                        and a.ist_date = screening_v2.phone_ist_date(p_now)
                        and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                        and (a.state <> 'abandoned'
                             or a.abandon_reason is distinct from 'infra_deferred'))
                   and not exists (
                     select 1
                       from screening_v2.candidates c2
                       join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                       join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                      where c2.phone_e164 = c.phone_e164
                        and e2.id <> e.id
                        and a.ist_date = screening_v2.phone_ist_date(p_now)
                        and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                        and (a.state <> 'abandoned'
                             or a.abandon_reason is distinct from 'infra_deferred'))))
            )
          )
        )
      )
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      join screening_v2.candidates c on c.id = e.candidate_id
     where e.id = p_engagement_id
  ), false)
$$;

revoke all on function screening_v2.phone_due_row_dialable(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.phone_due_row_dialable(uuid, timestamptz) to service_role;

comment on function screening_v2.phone_due_row_dialable(uuid, timestamptz) is
  '0186 (M045 S5a): whether one due phone engagement can dial now: the runtime''s appointment and '
  'bound-session gates plus every benign row refusal of the admission function (0130), in '
  'admission''s order, each one index lookup for this row. Starving refusals keep the row. '
  'Read-only; never returns a number. Service-role-only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 3. phone_due_sibling_blocked
-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- SIBLING BLOCK, kept to match the legacy pass; removing it is the owner's decision.
create or replace function screening_v2.phone_due_sibling_blocked(
  p_engagement_id             uuid,
  p_now                       timestamptz,
  p_reconnect_backoff_seconds integer,
  p_exclude_phone_parsing     boolean
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1
      from screening_v2.phone_engagements b
      join screening_v2.phone_engagements a                 -- the person's other engagements
        on a.candidate_id = b.candidate_id and a.id <> b.id
      join screening_v2.ashby_application_links la on la.id = a.application_link_id
     where b.id = p_engagement_id
       -- a is due by the read's own filters ...
       and a.terminal_at is null
       and a.state in ('eligible', 'reconnecting', 'scheduled')
       and case when a.state = 'reconnecting'
                then a.updated_at <= p_now - make_interval(secs => greatest(0, coalesce(p_reconnect_backoff_seconds, 0)))
                else a.next_eligible_at is null or a.next_eligible_at <= p_now end
       -- ... sorts before b in the read's order (due reconnects first, then oldest first) ...
       and ((a.state = 'reconnecting') > (b.state = 'reconnecting')
            or ((a.state = 'reconnecting') = (b.state = 'reconnecting')
                and (a.updated_at, a.id) < (b.updated_at, b.id)))
       -- ... is one the legacy pass claims the candidate for: not held by the M017 hold, its
       -- mapping not predicted paused or drift (that row is never claimed), its appointment
       -- started (a slot still ahead is skipped before the claim) ...
       and (coalesce(p_exclude_phone_parsing, false) is false
            or a.state = 'reconnecting'
            or la.intake_type <> 'phone_parsing')
       and not exists (select 1 from screening_v2.ashby_job_mappings m
                        where m.id = la.job_mapping_id and m.status in ('paused', 'drift'))
       and (a.state <> 'scheduled' or exists (
              select 1 from screening_v2.phone_appointments ap
               where ap.engagement_id = a.id
                 and ap.status in ('scheduled', 'confirmed')
                 and ap.starts_at <= p_now))
       -- ... and that this read drops.
       and not screening_v2.phone_due_row_dialable(a.id, p_now))
$$;

revoke all on function screening_v2.phone_due_sibling_blocked(uuid, timestamptz, integer, boolean)
  from public, anon, authenticated;
grant execute on function screening_v2.phone_due_sibling_blocked(uuid, timestamptz, integer, boolean)
  to service_role;

comment on function screening_v2.phone_due_sibling_blocked(uuid, timestamptz, integer, boolean) is
  '0186 (M045 S5a): SIBLING BLOCK, kept to match the legacy pass; removing it is the owner''s '
  'decision. True when the same candidate has another due engagement the legacy pass would claim '
  'first and that list_phone_due drops. Read-only. Service-role-only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 4. list_phone_due
-- ─────────────────────────────────────────────────────────────────────────────────────────────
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

revoke all on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean)
  from public, anon, authenticated;
grant execute on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean)
  to service_role;

comment on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean) is
  '0186 (M045 S5a): the due phone engagements that can dial now, in the runtime reader''s order '
  'and shape: today''s due read of the rows phone_due_row_dialable passes and the sibling block '
  'does not hold back, evaluated live, so a blocked row leaves the read while blocked and returns '
  'when the cause clears. The per-row checks run only until the limit is filled. Admission still '
  'decides every offered row. Read-only; never returns a number. Service-role-only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 5. phone_due_any
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create or replace function screening_v2.phone_due_any(
  p_now                       timestamptz,
  p_reconnect_backoff_seconds integer,
  p_exclude_phone_parsing     boolean default false
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  -- A limit of 2, not 1: with 1 the read reserves no reconnect slot, and under the M017 hold a
  -- held engagement's due reconnect (which the pass does dial, through that slot) would be missed.
  select exists (
    select 1
      from screening_v2.list_phone_due(p_now, 2, p_reconnect_backoff_seconds, null,
                                       p_exclude_phone_parsing));
$$;

revoke all on function screening_v2.phone_due_any(timestamptz, integer, boolean)
  from public, anon, authenticated;
grant execute on function screening_v2.phone_due_any(timestamptz, integer, boolean)
  to service_role;

comment on function screening_v2.phone_due_any(timestamptz, integer, boolean) is
  '0186 (M045 S5a): true when list_phone_due would return a row (one predicate for the due pass '
  'and a later work probe). Read-only. Service-role-only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 6. phone_due_stuck_sessions
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create or replace function screening_v2.phone_due_stuck_sessions()
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  -- Due-state engagements bound to a session the session port will never resume (missing, not a
  -- live phone session, or terminal). A count only: no id leaves this function.
  select count(*)::integer
    from screening_v2.phone_engagements e
   where e.terminal_at is null
     and e.state in ('eligible', 'reconnecting', 'scheduled')
     and e.session_id is not null
     and not exists (
       select 1 from screening_v2.call_sessions s
        where s.id = e.session_id
          and s.mode = 'live'
          and s.status in ('created', 'waiting', 'in_progress'));
$$;

revoke all on function screening_v2.phone_due_stuck_sessions() from public, anon, authenticated;
grant execute on function screening_v2.phone_due_stuck_sessions() to service_role;

comment on function screening_v2.phone_due_stuck_sessions() is
  '0186 (M045 S5a): the number of due phone engagements bound to a session that can never resume, '
  'which the dialable read drops. Shown on /api/phone/health as stuck_terminal_sessions. '
  'Read-only, a count only. Service-role-only.';

notify pgrst, 'reload schema';
