-- 0186 (M045 S5a): three read-only functions for the phone due pass. Nothing else.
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
-- WHAT. Three new functions. No table, column, index, row, trigger or existing function changes,
-- so nothing that runs today behaves differently until the API switches are turned on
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
--   list_phone_due(p_now, p_limit, p_reconnect_backoff_seconds, p_only_engagement_id,
--                  p_exclude_phone_parsing)
--       The due engagements that can dial now, in the order the runtime reader returns them
--       today (due reconnects first, at most p_limit - 1 of them, then the rest oldest
--       updated_at first), with the same columns. It is today's due read (states, terminal_at,
--       the clock and reconnect-backoff filters, the phone_parsing hold) PLUS, evaluated live on
--       every call (no marks, no events, so a row returns the moment its cause clears):
--         a. the runtime's own two gates that admission does not hold: a scheduled engagement
--            needs its live appointment (scheduled or confirmed) to have started, and a bound
--            session must still be resumable (created, waiting, in_progress), else the session
--            port refuses it (`existing_terminal`) and never mints;
--         b. every refusal the admission function gives FOR THE ROW and that the due pass
--            classifies benign, copied from its newest definition (0130 section 3) in its own
--            order: application terminal or not live, mapping missing or not enabled, consent
--            missing, not granted, expired or short of the active template, an invalid number,
--            suppression of the line or the person, not yet eligible, the no-answer budget
--            spent, two dials of this engagement today, another engagement on the same line
--            live now, or (for a cold call) dialled today.
--       NOT dropped, on purpose: refusals the due pass classifies STARVING (ingestion not ready,
--       an inactive consent template, and the impossible not_found / state / kind ones) stay in
--       the read so the starvation alarm keeps seeing them; and every refusal about the LANE
--       (halted, outside the window, the fleet daily cap, the fleet at capacity) stays with the
--       pass's existing gates and budget. A row that admission's first refusal would be a
--       starving one is not dropped even if a later check would also refuse it (the ingestion
--       gate sits before consent in admission, and so it does here).
--       The admission function is NOT replaced: it still runs for every offered row, under its
--       locks, and has the last word. This read only stops offering rows it would refuse.
--
--   phone_due_any(p_now, p_reconnect_backoff_seconds, p_exclude_phone_parsing)
--       true when list_phone_due would return at least one row: the same predicate, for a
--       later slice's work probe. Nothing calls it yet.
--
-- SAFETY. All three are STABLE, SECURITY DEFINER with a pinned search_path, executable by
-- service_role only, and write nothing. The candidate number is read only inside SQL (validated
-- and digested for the suppression check exactly as admission does) and never returned. Proven
-- against phone_backlog and against the admission function itself, refusal by refusal, by
-- app/supabase/tests/m045_phone_due_assert.sql (scripts/test-m045-phone-due.sh).
--
-- WAY BACK. The switches default to today's reads; turning them off returns the API to them at
-- once. The functions can stay; dropping them is safe once no API version calls them.

set local lock_timeout = '10s';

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
-- 2. list_phone_due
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
      p_now - make_interval(secs => greatest(0, coalesce(p_reconnect_backoff_seconds, 0))) as reconnect_ceiling,
      screening_v2.phone_ist_date(p_now)                                         as ist_date,
      -- The active consent template's required set, chosen as admission chooses it.
      (select t.required_consents
         from screening_v2.consent_templates t
        where t.is_active
        order by t.updated_at desc, t.id desc
        limit 1)                                                                 as required
  ),
  -- Today's due read: the reader's filters, copied.
  due as (
    select e.*, l.id as link_id, l.terminal_state, l.lifecycle, l.job_mapping_id,
           l.intake_type, l.external_resume_file_handle,
           c.phone_e164, c.phone_valid
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      join screening_v2.candidates c on c.id = e.candidate_id
      cross join params p
     where e.terminal_at is null
       and e.state in ('eligible', 'reconnecting', 'scheduled')
       and (p_only_engagement_id is null or e.id = p_only_engagement_id)
       and case when e.state = 'reconnecting'
                then e.updated_at <= p.reconnect_ceiling
                else e.next_eligible_at is null or e.next_eligible_at <= p_now end
  ),
  dialable as (
    select d.*
      from due d
      cross join params p
      -- The latest consent record of the candidate, ordered as admission orders it.
      left join lateral (
        select cr.status, cr.consents, cr.expires_at
          from screening_v2.consent_records cr
         where cr.candidate_id = d.candidate_id
         order by cr.created_at desc, cr.id desc
         limit 1) k on true
     where
       -- a. The runtime's gates that admission does not hold.
       --    A scheduled engagement is due when its live appointment has started.
       (d.state <> 'scheduled' or exists (
          select 1 from screening_v2.phone_appointments a
           where a.engagement_id = d.id
             and a.status in ('scheduled', 'confirmed')
             and a.starts_at <= p_now))
       --    A bound session must still be resumable, or the session port refuses the row.
       and (d.session_id is null or exists (
          select 1 from screening_v2.call_sessions s
           where s.id = d.session_id
             and s.mode = 'live'
             and s.status in ('created', 'waiting', 'in_progress')))
       -- b. Admission's benign row refusals, in admission's order.
       and d.terminal_state is null                                    -- application_terminal
       and d.lifecycle not in ('completed', 'cancelled')                -- application_not_live
       and exists (select 1 from screening_v2.ashby_job_mappings m      -- mapping_not_enabled
                    where m.id = d.job_mapping_id and m.status = 'enabled')
       and (
         -- ingestion_not_ready is a STARVING refusal: such a row stays in the read, whatever
         -- admission would check after it, so the starvation alarm keeps seeing it. The gate
         -- applies only to a resume-backed application (0130's M017-a intake gate).
         (d.intake_type is distinct from 'phone_parsing'
          and (d.external_resume_file_handle is null
               or (select r.state from screening_v2.ashby_resume_ingestions r
                    where r.application_link_id = d.link_id) is distinct from 'ready'))
         or (
           -- consent_missing, consent_not_granted, consent_expired
           k.status is not null
           and k.status = 'granted'
           and (k.expires_at is null or k.expires_at > p_now)
           and (
             -- consent_template_inactive is a lane refusal (starving): the row stays.
             p.required is null
             or (
               p.required <@ k.consents                                -- consent_subset_missing
               and coalesce(d.phone_valid, false)                       -- phone_invalid
               and d.phone_e164 is not null
               and d.phone_e164 ~ '^\+91[6-9][0-9]{9}$'
               and not exists (select 1 from screening_v2.phone_suppressions s1  -- suppressed (line)
                                where s1.phone_sha256 = screening_v2.sha256_hex(d.phone_e164))
               and not exists (select 1 from screening_v2.phone_suppressions s2  -- suppressed (person)
                                where s2.candidate_id = d.candidate_id)
               and (d.next_eligible_at is null or d.next_eligible_at <= p_now)  -- not_yet_eligible
               and (d.state = 'reconnecting'                           -- no_answer_budget_exhausted
                    or d.no_answer_attempts < d.no_answer_limit)
               and (d.state = 'reconnecting' or (                       -- daily_attempt_exists
                    select count(*) from screening_v2.phone_call_attempts a
                     where a.engagement_id = d.id
                       and a.ist_date = p.ist_date
                       and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
                       and (a.state <> 'abandoned'
                            or a.abandon_reason is distinct from 'infra_deferred')) < 2)
               and not exists (                                         -- candidate_call_in_flight
                    select 1
                      from screening_v2.phone_call_attempts a
                      join screening_v2.phone_engagements e2 on e2.id = a.engagement_id
                      join screening_v2.candidates c2 on c2.id = e2.candidate_id
                     where (e2.candidate_id = d.candidate_id or c2.phone_e164 = d.phone_e164)
                       and a.engagement_id <> d.id
                       and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                       and a.lease_expires_at > p_now)
               and (d.state <> 'eligible' or not exists (               -- candidate_daily_attempt_exists
                    select 1
                      from screening_v2.phone_call_attempts a
                      join screening_v2.phone_engagements e2 on e2.id = a.engagement_id
                      join screening_v2.candidates c2 on c2.id = e2.candidate_id
                     where (e2.candidate_id = d.candidate_id or c2.phone_e164 = d.phone_e164)
                       and a.engagement_id <> d.id
                       and a.ist_date = p.ist_date
                       and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                       and (a.state <> 'abandoned'
                            or a.abandon_reason is distinct from 'infra_deferred')))
             )
           )
         )
       )
  ),
  -- The reader's two batches, merged as it merges them. Due reconnects first, at most lim - 1 so
  -- the ordinary lane always keeps a slot (with lim 1 there is no reservation), never held by the
  -- M017 phone_parsing hold: a reconnect has a person on the line. Then the ordinary batch, oldest
  -- first, which DOES carry the hold when asked (as the reader's main read does, reconnects
  -- included), minus the rows already taken.
  reconnects as (
    select x.*, 0 as lane, row_number() over (order by x.updated_at asc, x.id asc) as rn
      from dialable x
     where x.state = 'reconnecting'
     order by x.updated_at asc, x.id asc
     limit (select greatest(0, lim - 1) from params)
  ),
  rest as (
    select x.*, 1 as lane, row_number() over (order by x.updated_at asc, x.id asc) as rn
      from dialable x
     where not exists (select 1 from reconnects r where r.id = x.id)
       and (coalesce(p_exclude_phone_parsing, false) is false
            or x.intake_type <> 'phone_parsing')
     order by x.updated_at asc, x.id asc
     limit (select lim from params)
  )
  select o.id, o.state, o.candidate_id, o.role_id, o.session_id,
         o.next_eligible_at, o.no_answer_attempts, o.updated_at
    from (select * from reconnects union all select * from rest) o
   order by o.lane, o.rn
   limit (select lim from params);
$$;

revoke all on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean)
  from public, anon, authenticated;
grant execute on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean)
  to service_role;

comment on function screening_v2.list_phone_due(timestamptz, integer, integer, uuid, boolean) is
  '0186 (M045 S5a): the due phone engagements that can dial now, in the runtime reader''s order '
  'and shape: today''s due read plus, evaluated live, the runtime''s appointment and bound-session '
  'gates and every benign row refusal of the admission function (0130), so a blocked row leaves '
  'the read while blocked and returns when the cause clears. Starving and lane-wide refusals are '
  'not filtered. Admission still decides every offered row. Read-only; never returns a number. '
  'Service-role-only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 3. phone_due_any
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

notify pgrst, 'reload schema';
