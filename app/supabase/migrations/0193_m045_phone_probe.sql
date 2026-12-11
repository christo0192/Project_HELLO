-- 0193 (M045 S5b, the phone runtime under the work probe; dark): the phone part of work_probe,
-- release_phone_sweep, and five partial indexes.
--
-- MERGE OUTSIDE THE CALLING WINDOW, 09:00 TO 21:00 IST. deploy-fly.yml applies migrations
-- automatically at merge, so "no call is live" is enforced only by WHEN the pull request is merged:
-- the five index builds take a short SHARE lock on phone tables (phone_engagements, call_sessions)
-- and fail fast under a 2 s lock timeout rather than stalling a live call for longer.
--
-- WHY. With nothing to dial, the phone runtime alone makes about 2,000 database requests an hour:
-- its due pass, lease reclaim, maintenance and seven sweeps each poll every 7.5 to 60 s, and each
-- of the seven sweeps WRITES its lease row (claim_phone_sweep) every 30 to 60 s even when there is
-- nothing to sweep (1.33 million such updates so far). The work probe (0192, S4) asks one read-only
-- question every 10 s; this migration fills its reserved `phone` key, so the phone loops can sleep
-- until there is work and a sweep claims its lease only when its predicate is true. The API
-- switch PHONE_PROBE (off by default) decides whether the phone runtime listens to it; with the
-- switch off nothing calls the new function and nothing in the phone lane changes.
--
-- WHAT.
--   work_probe_phone(p_now, p_params) returns jsonb: read-only, STABLE, service_role only. Each key
--   is a copy of the WHERE of the read, claim or sweep it stands for, evaluated at p_now, so "false"
--   means that read finds nothing and that sweep, run at the same instant, changes nothing:
--
--     control_present, halted,   the halt switch exactly as phone_due_gate (0186) reports it
--     halt_reason
--     test_gate                  an unconsumed test gate expiring after p_now (phone_due_gate)
--     due_exists                 the due pass would find a row it may offer: today's due read (the
--                                reader's filters, lib/phone-runtime/read.ts; under a test gate, its
--                                one engagement) with the pass's own appointment gate; and, when
--                                p_params.phone_due_dialable = 1 (the pass reads list_phone_due) and
--                                no gate is active, phone_due_any (0186) as well. Never narrower
--                                than the read the pass makes
--     expired_attempt_leases     reclaim_phone_attempt_leases (0112), its scan
--     appointments_overdue       expire_phone_appointments (0114), its scan and its wedge release
--   -- the five below only on the once-a-minute `full` probe (p_params.full, as 0192); otherwise
--   -- null: not looked at, which the API reads as neither work nor a "no". Each guards work behind a
--   -- long grace (4 h, 2 h, 15 min, the IST day, the 5 h retry delay), so a check every 10 s buys
--   -- nothing over one a minute, today's own sweep cadence (30 to 60 s):
--     sweeps.dayroll             sweep_phone_day_rolled (0045)
--     sweeps.sameday             sweep_phone_same_day_retry (0095)
--     sweeps.orphansess          sweep_phone_orphan_sessions (0096), the grace the API passes (none:
--                                the function's 14400 s)
--     sweeps.stranded            sweep_phone_stranded_sessions (0125): the stranded scan, the late
--                                completion scan and the zero-answer heal scan (the late_superseded
--                                COUNT is a standing number the sweep never changes: not work)
--     sweeps.recstrand           sweep_phone_stranded_recordings (0071)
--   -- on every probe:
--     sweeps.partialfin          finalize_phone_partial_sessions (0125), with the API's grace
--     live_attempts              the phone-reconcile sweep's attempt read
--                                (integrations/livekit-phone/stores.ts), with its age window
--
--   work_probe(p_now, p_params): 0192's body, word for word, except that the reserved `phone` key now
--   carries work_probe_phone(...) when the `phone` group is asked for (still null otherwise, so a
--   process whose PHONE_PROBE is off asks nothing phone-related). Guarded by
--   app/api/src/__tests__/m045-s5b-phone-probe-sql.test.ts: if 0192 changes, this copy must be
--   re-derived from it.
--
--   work_probe_phone_dialable(...): phone_due_any under the default plan cache mode (see 1b).
--
--   release_phone_sweep(p_sweep, p_owner): deletes the sweep lease row only when p_owner holds it,
--   so a process that stops (a deploy) hands its leases back at once instead of leaving the next
--   process to wait out the 240 s TTL. Never touches another owner's lease. Service role only.
--
-- p_params (numbers only, as the API sends them): phone_due_dialable (0/1), phone_exclude_phone_
-- parsing (0/1, the M017 hold), phone_reconnect_backoff_seconds, phone_partial_finalize_grace_
-- seconds, phone_reconcile_min_age_seconds, phone_reconcile_lookback_seconds. Each is clamped
-- exactly as the function or reader it feeds clamps it; an absent knob takes the API's default.
--
-- HOW IT IS SAFE. work_probe_phone and work_probe are STABLE: Postgres refuses any write and any row
-- lock inside them. They return booleans and the halt reason only: no id, no number, no name.
-- SECURITY DEFINER with a pinned search_path; executable by service_role only.
--
-- INDEXES (partial, small: each holds only rows a sweep is looking for or a short recent window):
--   idx_phone_engagements_session            (session_id) where session_id is not null
--   idx_phone_engagements_bound_due          (updated_at) where terminal_at is null and session_id
--                                             is not null and state in due states
--   idx_phone_engagements_aborted_scored     (updated_at) where state = 'failed' and state_reason =
--                                             'assessment_aborted' and session_id is not null
--   idx_phone_engagements_completed_terminal (terminal_at) where state = 'completed' and session_id
--                                             is not null
--   idx_call_sessions_grace_timeout          (started_at) where status = 'expired' and
--                                             terminal_reason = 'grace_timeout'
--   so no key reads phone_engagements, call_sessions or phone_call_attempts by a sequential scan
--   (the assert file prints the plans and counts the scans on a production-shaped fixture).
--   Plain CREATE INDEX (CONCURRENTLY cannot run inside the migration's transaction): each holds a
--   SHARE lock on its table until the migration commits, so writers wait for the build. With
--   lock_timeout 2 s the migration gives up rather than queue behind a live call's writes (and hold
--   the call's later writes behind it); see MERGE OUTSIDE THE CALLING WINDOW above.
--
-- PROVEN by app/supabase/tests/m045_phone_probe_assert.sql (scripts/test-m045-phone-probe.sh): for
-- every phone key, over fixtures in each relevant state, probe false => the real sweep run at the
-- same instant changes nothing, and true where it acts; the release; the grants; the plans.
--
-- WAY BACK. Additive and idempotent (create or replace, if not exists). Unset PHONE_PROBE (or set it
-- to off) and nothing calls work_probe_phone or release_phone_sweep; work_probe answers the phone
-- key only when asked for it. Dropping the functions or the indexes changes no other function or
-- row.
set local lock_timeout = '10s';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 1. work_probe_phone
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create or replace function screening_v2.work_probe_phone(
  p_now    timestamptz default now(),
  p_params jsonb       default '{}'::jsonb
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
-- As work_probe (0192): every statement planned with this call's values, never a generic plan.
set plan_cache_mode = force_custom_plan
as $$
declare
  v_now        timestamptz := coalesce(p_now, now());
  -- The once-a-minute `full` probe (0192): only it reads the zero-answer heal scan (see below).
  v_full       boolean := coalesce(case when jsonb_typeof(p_params -> 'full') = 'boolean' then (p_params ->> 'full')::boolean end, false);
  v_params     jsonb := case when jsonb_typeof(p_params) = 'object' then p_params else '{}'::jsonb end;
  -- The pass reads list_phone_due (PHONE_DUE_READ_MODE=dialable) when 1, today's due read otherwise.
  v_dialable   boolean := case when jsonb_typeof(v_params -> 'phone_due_dialable') = 'number'
                            then (v_params ->> 'phone_due_dialable')::numeric = 1 else false end;
  -- The M017 hold (ASHBY_PHONE_PARSING_ENABLED off): the due read drops phone_parsing rows.
  v_hold       boolean := case when jsonb_typeof(v_params -> 'phone_exclude_phone_parsing') = 'number'
                            then (v_params ->> 'phone_exclude_phone_parsing')::numeric = 1 else false end;
  -- PHONE_RECONNECT_BACKOFF_SECONDS (default 120); the reader floors it, list_phone_due clamps at 0.
  v_backoff    integer := greatest(0, least(coalesce(case when jsonb_typeof(v_params -> 'phone_reconnect_backoff_seconds') = 'number'
                            then floor((v_params ->> 'phone_reconnect_backoff_seconds')::numeric) end, 120), 86400))::integer;
  -- PHONE_PARTIAL_FINALIZE_GRACE_SEC (default 180), clamped as finalize_phone_partial_sessions clamps it.
  v_pf_grace   integer := greatest(30, least(coalesce(case when jsonb_typeof(v_params -> 'phone_partial_finalize_grace_seconds') = 'number'
                            then (v_params ->> 'phone_partial_finalize_grace_seconds')::numeric end, 180), 7200))::integer;
  -- The reconcile read's window (reconciliation.ts): min age 60..900 (default 2 x the 45 s ring
  -- timeout), lookback 900..86400 (default 21600).
  v_rc_min     integer := greatest(60, least(coalesce(case when jsonb_typeof(v_params -> 'phone_reconcile_min_age_seconds') = 'number'
                            then (v_params ->> 'phone_reconcile_min_age_seconds')::numeric end, 90), 900))::integer;
  v_rc_back    integer := greatest(900, least(coalesce(case when jsonb_typeof(v_params -> 'phone_reconcile_lookback_seconds') = 'number'
                            then (v_params ->> 'phone_reconcile_lookback_seconds')::numeric end, 21600), 86400))::integer;
  -- The graces the API leaves to each function's default (stores.ts passes none, or 900).
  v_orphan_grace  constant integer := 14400;  -- sweep_phone_orphan_sessions: greatest(900, least(coalesce(null, 14400), 345600))
  v_strand_grace  constant integer := 900;    -- sweep_phone_stranded_sessions: greatest(60, least(coalesce(900, 900), 86400))
  v_rec_grace     constant integer := 7200;   -- sweep_phone_stranded_recordings: greatest(3600, least(coalesce(7200, 7200), 86400))
  v_exp_grace     constant integer := 900;    -- expire_phone_appointments: p_grace_seconds 900 (stores.ts)
  v_halted_at    timestamptz;
  v_halt_reason  text;
  v_ctl_updated  timestamptz;
  v_ctl_found    boolean;
  v_halted       boolean;
  v_ctl_at       timestamptz;
  v_gate_eng     uuid;
  v_gate         boolean;
  v_due          boolean;
  v_reclaim      boolean;
  v_expire       boolean;
  v_dayroll      boolean;
  v_sameday      boolean;
  v_orphan       boolean;
  v_stranded     boolean;
  v_heal_since   timestamptz;
  v_recstrand    boolean;
  v_partial      boolean;
  v_live         boolean;
begin
  -- ── The halt switch, read and reported exactly as phone_due_gate (0186) reads it ─────────────
  select halted_at, halt_reason, updated_at into v_halted_at, v_halt_reason, v_ctl_updated
    from screening_v2.phone_control where control_key = 'default';
  v_ctl_found := found;
  -- A missing singleton is halted (halt_unreadable): never "running".
  v_halted := (not v_ctl_found) or v_halted_at is not null;

  -- ── The one active test gate, selected as phone_due_gate (0186) selects it ───────────────────
  select g.engagement_id into v_gate_eng
    from screening_v2.phone_test_gates g
   where g.consumed_at is null
     and g.expires_at > v_now
   order by g.expires_at asc
   limit 1;
  v_gate := found;

  -- ── due_exists ───────────────────────────────────────────────────────────────────────────────
  -- Today's due read (read.ts readDueBatch, both batches; under a gate, its one engagement):
  -- terminal_at null, a due state, the clock filter (a reconnect is due `backoff` after its
  -- updated_at, anything else at next_eligible_at), the M017 hold on the ordinary batch (never on a
  -- reconnect); plus the pass's own appointment gate (due-loop.ts: a scheduled row is offered only
  -- once its live appointment has started), so a booked slot still ahead does not wake it.
  v_due := exists (
    select 1
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
     where e.terminal_at is null
       and e.state in ('eligible', 'reconnecting', 'scheduled')
       and (not v_gate or e.id = v_gate_eng)
       and case when e.state = 'reconnecting'
                then e.updated_at <= v_now - make_interval(secs => v_backoff)
                else e.next_eligible_at is null or e.next_eligible_at <= v_now end
       and (not v_hold or e.state = 'reconnecting' or l.intake_type <> 'phone_parsing')
       and (e.state <> 'scheduled' or exists (
              select 1 from screening_v2.phone_appointments a
               where a.engagement_id = e.id
                 and a.status in ('scheduled', 'confirmed')
                 and a.starts_at <= v_now)));
  -- PHONE_DUE_READ_MODE=dialable (no test gate: under a gate the pass makes today's read): the pass
  -- reads list_phone_due, so the probe asks the same predicate (0186 phone_due_any, list_phone_due
  -- with limit 2) and cannot disagree with it. Asked only when the read above found a row: every row
  -- list_phone_due returns is one of them (its due CTE is the same filters, its hold the same, and
  -- phone_due_row_dialable requires the same started appointment), so "none above" means "none
  -- there" without paying list_phone_due's per-row checks on every probe.
  if v_due and v_dialable and not v_gate then
    v_due := screening_v2.work_probe_phone_dialable(v_now, v_backoff, v_hold);
  end if;

  -- ── expired_attempt_leases: reclaim_phone_attempt_leases (0112), its scan ────────────────────
  -- `lease_expires_at <= v_now` is implied by the grace being >= 0 (both CASE arms are; the grace
  -- function returns 120 s, asserted by the SQL suite); it lets the live-lease index bound the read.
  v_reclaim := exists (
    select 1
      from screening_v2.phone_call_attempts
     where state in ('admitted','ringing','answered_unclassified','human','machine')
       and lease_expires_at is not null
       and lease_expires_at <= v_now
       and lease_expires_at <=
             v_now - case
                       when answered_at is null then interval '0 seconds'
                       when state = 'machine' then interval '0 seconds'
                       else screening_v2.phone_answered_reclaim_grace()
                     end);

  -- ── appointments_overdue: expire_phone_appointments (0114), its scan and its wedge release ───
  -- The control read is the function's own: a missing row is halted; a stamp later than p_now is
  -- ignored (null).
  v_ctl_at := case when v_ctl_updated <= v_now then v_ctl_updated end;
  v_expire := exists (
      select id, engagement_id
        from screening_v2.phone_appointments
       where status in ('scheduled', 'confirmed')
         and ends_at + (v_exp_grace * interval '1 second') <= v_now
         and (exists (select 1 from screening_v2.phone_engagements e
                       where e.id = phone_appointments.engagement_id and e.terminal_at is not null)
              or v_now >= ((screening_v2.phone_ist_date(starts_at)::timestamp
                            + screening_v2.phone_ist_window_close_at())
                           at time zone 'Asia/Kolkata')
              or (not v_halted
                  and greatest(ends_at, v_ctl_at) + (v_exp_grace * interval '1 second') <= v_now)))
    or exists (
      select e.id
        from screening_v2.phone_engagements e
       where e.state = 'scheduled'
         and e.terminal_at is null
         and e.updated_at + (v_exp_grace * interval '1 second') <= v_now
         and coalesce(e.next_eligible_at, '-infinity'::timestamptz) <= v_now
         and not exists (select 1 from screening_v2.phone_appointments ap
                          where ap.engagement_id = e.id
                            and ap.status in ('scheduled', 'confirmed')));

  -- ── The full-probe sweeps (see the header): once a minute, null otherwise ────────────────────
  if v_full then
    -- ── sweeps.dayroll: sweep_phone_day_rolled (0045), its scan ──────────────────────────────────
    v_dayroll := exists (
      select e.id
        from screening_v2.phone_engagements e
       where e.state = 'awaiting_retry'
         and e.terminal_at is null
         and screening_v2.phone_ist_date(v_now)
             > screening_v2.phone_ist_date(coalesce(e.last_attempt_at, v_now)));

    -- ── sweeps.sameday: sweep_phone_same_day_retry (0095), its scan ──────────────────────────────
    v_sameday := exists (
      select e.id
        from screening_v2.phone_engagements e
       where e.state = 'awaiting_retry'
         and e.terminal_at is null
         and e.last_attempt_at is not null
         and screening_v2.phone_ist_date(v_now)
             = screening_v2.phone_ist_date(e.last_attempt_at)
         and v_now >= e.last_attempt_at
                      + screening_v2.phone_same_day_retry_delay()
         and (
           select coalesce(max(a.ist_day_seq), 0)
             from screening_v2.phone_call_attempts a
            where a.engagement_id = e.id
              and a.ist_date = screening_v2.phone_ist_date(v_now)
              and a.kind = any (array['initial','no_answer_retry','scheduled'])
              and (a.state <> 'abandoned'
                   or a.abandon_reason is distinct from 'infra_deferred')
         ) < 2);

    -- ── sweeps.orphansess: sweep_phone_orphan_sessions (0096), its scan (without the row lock) ────
    v_orphan := exists (
      select s.id as session_id
        from screening_v2.call_sessions s
       where s.mode = 'live'
         and s.status = 'waiting'
         and s.started_at is not null
         and s.started_at <= v_now - (v_orphan_grace * interval '1 second')
         and not exists (
           select 1
             from screening_v2.phone_call_attempts a2
             join screening_v2.phone_engagements e2 on e2.id = a2.engagement_id
            where e2.candidate_id = s.candidate_id
              and a2.state in ('admitted','ringing','answered_unclassified','human','machine')
         )
         and not exists (
           select 1 from screening_v2.phone_call_attempts a
            where a.session_id = s.id
         )
         and not exists (
           select 1 from screening_v2.phone_engagements e
            where e.session_id = s.id
              and e.terminal_at is null
         ));

    -- ── sweeps.stranded: sweep_phone_stranded_sessions (0125), its three scans ───────────────────
    -- (a) the stranded scan;
    v_stranded := exists (
        select e.id
          from screening_v2.phone_engagements e
          join screening_v2.call_sessions s on s.id = e.session_id
         where e.terminal_at is null
           and e.state in ('eligible','scheduled','reconnecting')
           and e.session_id is not null
           and s.status in ('completed','failed','cancelled','expired')
           and greatest(coalesce(s.ended_at, s.started_at), e.updated_at)
               <= v_now - (v_strand_grace * interval '1 second')
           and not exists (
             select 1 from screening_v2.phone_appointments ap
              where ap.engagement_id = e.id
                and ap.source = 'candidate_voice'
                and ap.status in ('scheduled','confirmed')
           )
           and not exists (
             select 1 from screening_v2.job_queue q
              where q.name = 'phone.assessment'
                and q.dedup_key = 'phone.assessment:' || e.session_id::text
                and q.status in ('pending','active','delayed')
           ))
      -- (b) the late completion scan (an engagement this sweep aborted whose score landed later);
      or exists (
        select e.id
          from screening_v2.phone_engagements e
         where e.state = 'failed'
           and e.state_reason = 'assessment_aborted'
           and e.session_id is not null
           and exists (
             select 1 from screening_v2.phone_call_events ev
              where ev.source = 'internal'
                and ev.provider_event_id
                    = 'stranded:' || e.session_id::text || ':assessment.aborted'
                and ev.engagement_id = e.id
                and ev.applied)
           and exists (
             select 1 from screening_v2.assessments a
              where a.session_id = e.session_id
                and a.source = 'phone')
           and not exists (
             select 1 from screening_v2.phone_engagements n
              where n.application_link_id = e.application_link_id
                and n.cycle_number > e.cycle_number));
    -- (c) the zero-answer heal scan, under the same system_config gate the sweep reads.
    if not v_stranded then
      begin
        select (c.value ->> 'since')::timestamptz
          into v_heal_since
          from screening_v2.system_config c
         where c.key in ('phone_zero_answer_relabel_heal');
      exception when others then
        v_heal_since := null;
      end;
      if v_heal_since is not null then
        v_stranded := exists (
          select e.id
            from screening_v2.phone_engagements e
           where e.state = 'completed'
             and e.terminal_at is not null
             and e.terminal_at >= greatest(v_heal_since, v_now - interval '7 days')
             and e.session_id is not null
             and exists (
               select 1
                 from (select a.source, a.evidence_grade, a.evidence_answered
                         from screening_v2.assessments a
                        where a.session_id = e.session_id
                        order by a.created_at desc, a.revision desc, a.id desc
                        limit 1) l
                where l.source = 'phone'
                  and l.evidence_grade = 'insufficient'
                  and l.evidence_answered = 0));
      end if;
    end if;

    -- ── sweeps.recstrand: sweep_phone_stranded_recordings (0071), its scan (without the row lock) ─
    v_recstrand := exists (
      select s.id
        from screening_v2.call_sessions s
       where s.status = 'in_progress'
         and s.recording_egress_id is not null
         and s.recording_object_key is null
         and s.recording_egress_status = 'active'
         and s.recording_deleted_at is null
         and s.recording_revoked_at is null
         and coalesce(s.recording_quarantined, false) = false
         and greatest(coalesce(s.updated_at, s.started_at), s.started_at)
             <= v_now - (v_rec_grace * interval '1 second'));
  else
    v_dayroll := null;
    v_sameday := null;
    v_orphan := null;
    v_stranded := null;
    v_recstrand := null;
  end if;

  -- ── sweeps.partialfin: finalize_phone_partial_sessions (0125), its scan (without the row lock) ─
  -- One EXISTS per arm of its status test (in_progress; expired/grace_timeout), each with the whole
  -- of the rest of the WHERE, so each arm reads its own partial index. exists(P and (A or B)) is
  -- exists(P and A) or exists(P and B).
  v_partial := exists (
      select s.id as session_id
        from screening_v2.call_sessions s
        join lateral (
          select att.*
            from screening_v2.phone_call_attempts att
           where att.session_id = s.id
           order by att.admitted_at desc
           limit 1
        ) a on true
       where s.mode = 'live'
         and s.started_at is not null
         and not exists (
           select 1 from screening_v2.assessments a2
            where a2.session_id = s.id and a2.source = 'phone'
         )
         and s.status = 'in_progress'
         and (
           (a.state in ('ended','human','machine')
              and a.ended_at is not null
              and a.ended_at <= v_now - (v_pf_grace * interval '1 second'))
           or
           (a.lease_expires_at is not null
              and a.lease_expires_at <= v_now - (v_pf_grace * interval '1 second')
              and a.state in ('admitted','ringing','answered_unclassified','human','machine'))
           or
           (a.state = 'abandoned'
              and coalesce(a.ended_at, a.lease_expires_at) is not null
              and coalesce(a.ended_at, a.lease_expires_at)
                    <= v_now - (v_pf_grace * interval '1 second'))
         )
         and not (
           coalesce(a.ended_at, a.lease_expires_at) is not null
           and v_now < coalesce(a.ended_at, a.lease_expires_at) + interval '30 minutes'
           and exists (
             select 1 from screening_v2.phone_engagements re
              where re.session_id = s.id
                and (re.state in ('reconnecting','dialing')
                     or exists (
                       select 1 from screening_v2.phone_call_attempts na
                        where na.engagement_id = re.id
                          and na.id <> a.id
                          and na.admitted_at > a.admitted_at
                          and na.ended_at is null
                          and na.state in ('admitted','ringing','answered_unclassified',
                                           'human','machine'))))
         ))
    or exists (
      select s.id as session_id
        from screening_v2.call_sessions s
        join lateral (
          select att.*
            from screening_v2.phone_call_attempts att
           where att.session_id = s.id
           order by att.admitted_at desc
           limit 1
        ) a on true
       where s.mode = 'live'
         and s.started_at is not null
         and not exists (
           select 1 from screening_v2.assessments a2
            where a2.session_id = s.id and a2.source = 'phone'
         )
         and (s.status = 'expired' and s.terminal_reason = 'grace_timeout'
             and screening_v2.phone_attempt_score_suppression(a.id) is null
             and not exists (
               select 1 from screening_v2.phone_engagements we
                where we.id = a.engagement_id
                  and we.state in ('opted_out','wrong_number'))
             and not exists (
               select 1 from screening_v2.phone_call_events ev
                where ev.attempt_id = a.id
                  and ev.event_type = 'candidate.opt_out')
             )
         and (
           (a.state in ('ended','human','machine')
              and a.ended_at is not null
              and a.ended_at <= v_now - (v_pf_grace * interval '1 second'))
           or
           (a.lease_expires_at is not null
              and a.lease_expires_at <= v_now - (v_pf_grace * interval '1 second')
              and a.state in ('admitted','ringing','answered_unclassified','human','machine'))
           or
           (a.state = 'abandoned'
              and coalesce(a.ended_at, a.lease_expires_at) is not null
              and coalesce(a.ended_at, a.lease_expires_at)
                    <= v_now - (v_pf_grace * interval '1 second'))
         )
         and not (
           coalesce(a.ended_at, a.lease_expires_at) is not null
           and v_now < coalesce(a.ended_at, a.lease_expires_at) + interval '30 minutes'
           and exists (
             select 1 from screening_v2.phone_engagements re
              where re.session_id = s.id
                and (re.state in ('reconnecting','dialing')
                     or exists (
                       select 1 from screening_v2.phone_call_attempts na
                        where na.engagement_id = re.id
                          and na.id <> a.id
                          and na.admitted_at > a.admitted_at
                          and na.ended_at is null
                          and na.state in ('admitted','ringing','answered_unclassified',
                                           'human','machine'))))
         ));

  -- ── live_attempts: the phone-reconcile read (livekit-phone/stores.ts listDueAttempts) ────────
  -- Live attempt states (PHONE_LIVE_ATTEMPT_STATES), admitted inside [now - lookback, now - min
  -- age], lease still held, joined to its engagement (the read's !inner embed).
  v_live := exists (
    select 1
      from screening_v2.phone_call_attempts a
      join screening_v2.phone_engagements e on e.id = a.engagement_id
     where a.state in ('admitted','ringing','answered_unclassified','human','machine')
       and a.admitted_at <= v_now - make_interval(secs => v_rc_min)
       and a.admitted_at >= v_now - make_interval(secs => v_rc_back)
       and a.lease_expires_at > v_now);

  return jsonb_build_object(
    'control_present', v_ctl_found,
    'halted', v_halted,
    'halt_reason', case when v_ctl_found then v_halt_reason else 'halt_unreadable' end,
    'test_gate', v_gate,
    'due_exists', v_due,
    'expired_attempt_leases', v_reclaim,
    'appointments_overdue', v_expire,
    'sweeps', jsonb_build_object(
      'dayroll', v_dayroll,
      'sameday', v_sameday,
      'orphansess', v_orphan,
      'stranded', v_stranded,
      'recstrand', v_recstrand,
      'partialfin', v_partial),
    'live_attempts', v_live);
end;
$$;

revoke all on function screening_v2.work_probe_phone(timestamptz, jsonb) from public, anon, authenticated;
grant execute on function screening_v2.work_probe_phone(timestamptz, jsonb) to service_role;

comment on function screening_v2.work_probe_phone(timestamptz, jsonb) is
  '0193 (M045 S5b): the phone part of the work probe: the halt switch, the test gate, and one '
  'boolean per phone loop (due pass, lease reclaim, appointment expiry, the six sweeps, the '
  'reconcile read), each a copy of the WHERE of the read or sweep it stands for, at p_now. STABLE, '
  'writes nothing, takes no row lock, returns no id. Service-role only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 1b. work_probe_phone_dialable: phone_due_any (0186) under the default plan cache mode
-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- work_probe and work_probe_phone plan every statement afresh (plan_cache_mode =
-- force_custom_plan), and a SET clause holds for every function they call. list_phone_due calls
-- its per-row checks once per due row, so under that setting every call would be planned again
-- (measured on the PGlite harness: 2.3 s against 73 ms for 700 due rows). This wrapper puts the
-- default back for that one call; its own statements are lookups by key, which a cached plan
-- serves well.
create or replace function screening_v2.work_probe_phone_dialable(
  p_now                       timestamptz,
  p_reconnect_backoff_seconds integer,
  p_exclude_phone_parsing     boolean
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
set plan_cache_mode = auto
as $$
  select screening_v2.phone_due_any(p_now, p_reconnect_backoff_seconds, p_exclude_phone_parsing);
$$;

revoke all on function screening_v2.work_probe_phone_dialable(timestamptz, integer, boolean) from public, anon, authenticated;
grant execute on function screening_v2.work_probe_phone_dialable(timestamptz, integer, boolean) to service_role;

comment on function screening_v2.work_probe_phone_dialable(timestamptz, integer, boolean) is
  '0193 (M045 S5b): phone_due_any (0186) for work_probe_phone in dialable mode, under the default '
  'plan cache mode (list_phone_due''s per-row checks keep their cached plans). Read-only. '
  'Service-role only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 2. release_phone_sweep
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create or replace function screening_v2.release_phone_sweep(
  p_sweep text,
  p_owner text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_released integer;
begin
  if p_sweep is null or p_owner is null then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  -- Only the caller's own lease: a lease another process holds (or took over after ours expired)
  -- is never touched. The next claim_phone_sweep then inserts a fresh row at once.
  delete from screening_v2.phone_sweep_leases
   where sweep = p_sweep
     and owner = p_owner;
  get diagnostics v_released = row_count;
  return jsonb_build_object('status', 'ok', 'released', v_released > 0);
end;
$$;

revoke all on function screening_v2.release_phone_sweep(text, text) from public, anon, authenticated;
grant execute on function screening_v2.release_phone_sweep(text, text) to service_role;

comment on function screening_v2.release_phone_sweep(text, text) is
  '0193 (M045 S5b): hand back a phone sweep lease held by p_owner (a stopping process), so the next '
  'process need not wait out its TTL. Deletes the lease row only when p_owner holds it; never '
  'touches another owner''s lease. Service-role only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 3. work_probe: 0192's body word for word, with the phone key filled (guarded by
--    m045-s5b-phone-probe-sql.test.ts: when 0192 changes, re-derive this copy from it).
-- ─────────────────────────────────────────────────────────────────────────────────────────────
create or replace function screening_v2.work_probe(
  p_now    timestamptz default now(),
  p_params jsonb       default '{}'::jsonb
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
-- Every statement is planned with this call's values (p_now, the names), never a cached generic plan:
-- a generic plan cannot know a range is narrow and may read a whole index or table (measured).
set plan_cache_mode = force_custom_plan
as $$
declare
  v_now       timestamptz := coalesce(p_now, now());
  v_params    jsonb := case when jsonb_typeof(p_params) = 'object' then p_params else '{}'::jsonb end;
  v_groups    jsonb := v_params -> 'groups';
  v_all       boolean;
  -- Knobs: a number in the object, else the environment default. Clamped to the ranges the API's
  -- env parser allows, and the reap age exactly as reap_completed_jobs (0038) clamps it.
  v_reap_age  integer := least(greatest(coalesce(case when jsonb_typeof(v_params -> 'reap_older_than_seconds') = 'number'
                           then least(greatest((v_params ->> 'reap_older_than_seconds')::numeric, 0), 100000000) end, 604800),
                           3600), 7776000)::integer;
  v_grace     integer := least(greatest(coalesce(case when jsonb_typeof(v_params -> 'recording_grace_seconds') = 'number'
                           then least(greatest((v_params ->> 'recording_grace_seconds')::numeric, 0), 100000000) end, 60),
                           0), 100000000)::integer;
  v_max_age   integer := least(greatest(coalesce(case when jsonb_typeof(v_params -> 'recording_max_age_seconds') = 'number'
                           then least(greatest((v_params ->> 'recording_max_age_seconds')::numeric, 0), 100000000) end, 604800),
                           0), 100000000)::integer;
  -- The queue names to check (strings only, at most 64), the previous answer's instant, the full checks.
  v_names     text[] := array(select x from jsonb_array_elements_text(
                           case when jsonb_typeof(v_params -> 'queues') = 'array' then v_params -> 'queues' else '[]'::jsonb end) x
                         where length(x) between 1 and 200 limit 64);
  v_since     timestamptz := case when jsonb_typeof(v_params -> 'since') = 'string'
                               and (v_params ->> 'since') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9:.]+([+-][0-9:]+|Z)?$'
                             then (v_params ->> 'since')::timestamptz end;
  v_full      boolean := coalesce(case when jsonb_typeof(v_params -> 'full') = 'boolean' then (v_params ->> 'full')::boolean end, false);
  v_queues    jsonb := null;
  v_fresh     jsonb := null;
  v_expired   boolean := null;
  v_ops       jsonb := null;
  v_profile   boolean := null;
  v_progress  boolean := null;
  v_r1        jsonb := null;
  v_rec_sweep boolean := null;
  v_reap      boolean := null;
  v_w_term    jsonb := null;
begin
  v_all := v_groups is null or jsonb_typeof(v_groups) <> 'array';

  -- ── queues: claim_job (0028) ─────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'queues' then
    -- claim_job's WHERE, name by name: name = p_queue_name and status in ('pending', 'delayed') and
    -- scheduled_at <= p_now. queues_fresh: the same rows, scheduled after `since` (a job enqueued, or a
    -- delayed job that came due, since the previous answer).
    select coalesce(jsonb_agg(q.n order by q.n) filter (where q.due), '[]'::jsonb),
           coalesce(jsonb_agg(q.n order by q.n) filter (where q.fresh), '[]'::jsonb)
      into v_queues, v_fresh
      -- Asked as the first and last index entries of the name (min / max), which the planner always
      -- reads from the index whatever the backlog (an EXISTS with a range can be planned as a table
      -- scan that stops at the first match, which reads every row when none matches):
      --   due   <=> the earliest claimable job of the name is scheduled at or before p_now;
      --   fresh <=> the latest job scheduled at or before p_now was scheduled after `since`.
      from (select n.n,
                   coalesce((select min(j.scheduled_at) from screening_v2.job_queue j
                              where j.name = n.n
                                and j.status in ('pending', 'delayed')) <= v_now, false) as due,
                   coalesce((select max(j.scheduled_at) from screening_v2.job_queue j
                              where j.name = n.n
                                and j.status in ('pending', 'delayed')
                                and j.scheduled_at <= v_now) > v_since, false) as fresh
              from (select distinct u as n from unnest(v_names) u) n) q;
    -- reclaim_expired_jobs' WHERE (status = 'active' and lease_expires_at is not null and
    -- lease_expires_at <= p_now), asked as "the earliest lease of an active job is due": the same
    -- answer, read as the first entry of the 0028 partial index (an EXISTS with a range here can be
    -- planned as a table scan that stops at the first match, which reads every row when none does).
    v_expired := coalesce((select min(j.lease_expires_at)
                             from screening_v2.job_queue j
                            where j.status = 'active'
                              and j.lease_expires_at is not null) <= v_now, false);
  end if;

  -- ── ashby ────────────────────────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'ashby' then
    -- claim_ashby_operation (0152), its WHERE with o.operation_type = <the lane's type>; the API
    -- claims one lane per type (invite_delivery, scorecard_write, recommendation_tag).
    select jsonb_object_agg(t.op, exists (
             select 1
               from screening_v2.ashby_operations o
               join screening_v2.ashby_application_links l on l.id = o.application_link_id
              where o.provider = 'ashby'
                and o.state = 'pending'
                and o.scheduled_at <= v_now
                and l.terminal_state is null
                and not exists (select 1 from screening_v2.ashby_job_mappings mk
                                 where mk.id = l.job_mapping_id and mk.mapping_kind <> 'screening')
                and o.operation_type = t.op
                and (o.lease_expires_at is null or o.lease_expires_at <= v_now)
                and (
                  o.depends_on_operation_id is null
                  or exists (
                    select 1 from screening_v2.ashby_operations d
                     where d.id = o.depends_on_operation_id and d.state = 'succeeded'
                  )
                )
                and (
                  o.operation_type <> 'invite_delivery'
                  or (
                    exists (
                      select 1 from screening_v2.ashby_job_mappings m
                       where m.id = l.job_mapping_id and m.status = 'enabled'
                    )
                    and (
                      l.external_resume_file_handle is null
                      or exists (
                        select 1 from screening_v2.ashby_resume_ingestions i
                         where i.application_link_id = l.id and i.state = 'ready'
                      )
                    )
                  )
                )))
      into v_ops
      from (values ('invite_delivery'), ('scorecard_write'), ('recommendation_tag')) as t(op);

    -- claim_ashby_profile_due (0152), its WHERE with the constants the API passes
    -- (workflow-stores.ts): p_min_age_seconds 900, p_retry_seconds 21600, p_max_attempts 4. Only with
    -- `full` (once a minute: the profile sweep's own cadence today, and every arm of it waits at least
    -- 15 minutes anyway): it reads every link of the enabled phone mappings and their candidates.
    -- Without `full` it answers null (not looked at), which the API reads as neither work nor a "no".
    if v_full then
    v_profile := exists (
      select 1
        from screening_v2.ashby_application_links l
        join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
             and m.status = 'enabled' and m.screening_mode = 'phone_primary'
             and m.mapping_kind = 'screening'
        join screening_v2.candidates c on c.id = l.candidate_id
       where l.provider = 'ashby' and l.terminal_state is null
         and l.lifecycle not in ('completed', 'cancelled')
         and l.intake_type <> 'r1_public_booking'
         and not coalesce(c.phone_valid, false) and c.ashby_phone_applied_at is null
         and l.profile_attempts < 4
         and (l.profile_checked_at is null
              or l.profile_checked_at <= v_now - make_interval(
                   secs => 21600 * power(2, greatest(l.profile_attempts - 1, 0))))
         and not exists (select 1 from screening_v2.data_subject_requests d
                          where d.candidate_id = c.id
                            and d.request_type in ('correct', 'restrict', 'delete')
                            and d.request_status in ('pending', 'in_progress', 'fulfilled'))
         and (
           (l.intake_type = 'resume_parsing' and l.external_resume_file_handle is not null
            and exists (select 1 from screening_v2.ashby_resume_ingestions i
                         where i.application_link_id = l.id and i.state = 'ready')
            and exists (select 1 from screening_v2.phone_engagements e
                         where e.application_link_id = l.id
                           and e.terminal_at is null and e.state = 'pending_prereqs'
                           and e.state_reason = 'phone_invalid'
                           and e.updated_at <= v_now - make_interval(secs => 900)))
           or
           (l.external_resume_file_handle is null
            and l.created_at <= v_now - make_interval(secs => 900)
            and not exists (select 1 from screening_v2.phone_engagements e
                             where e.application_link_id = l.id
                               and (e.terminal_at is not null or e.state <> 'pending_prereqs')))
           or
           (l.intake_type in ('resume_parsing', 'phone_parsing')
            and l.external_resume_file_handle is not null
            and exists (select 1 from screening_v2.ashby_resume_ingestions i
                         where i.application_link_id = l.id and i.state = 'failed_review'
                           and (i.failed_reason in ('scan_infected', 'parse_extract_failed',
                                                    'parse_no_output', 'parse_output_exceeded',
                                                    'no_extractable_fields')
                                or left(i.failed_reason, 6) = 'guard_')
                           and i.updated_at <= v_now - make_interval(secs => 900))
            and not exists (select 1 from screening_v2.phone_engagements e
                             where e.application_link_id = l.id
                               and (e.terminal_at is not null or e.state <> 'pending_prereqs')))
         ));
    end if;

    -- claim_ashby_progress_due (0139), with the coverage rule of ashby_progress_covered_links (0139)
    -- inlined (provider ashby; not ended by a data-subject erasure; not ended with no candidate left;
    -- no restriction or erasure request on the candidate):
    --   1. a covered progress row due now (from the next_check_at index, first row);
    --   2. a covered link with no progress row (the seed; the API passes p_seed_limit SEED_PER_PASS =
    --      500 > 0): links of the last hour on every probe (created_at index), every link with `full`;
    --   3. with `full`: record_ashby_progress_run (0139), which the pass calls whenever a backfill is
    --      open, would close the open backfill (every covered row written since it began).
    -- Without `full` and nothing found, the answer is null (not every link was looked at): the API
    -- reads it as neither work nor a "no". Each check is its own statement, so each is planned for
    -- its own index (one statement with `v_full or ...` would be planned for the case that reads all).
    v_progress := exists (
      select 1
        from screening_v2.ashby_application_progress p
        join screening_v2.ashby_application_links l on l.id = p.application_link_id
       where p.next_check_at <= v_now
         and l.provider = 'ashby'
         and l.terminal_reason is distinct from 'subject_erasure'
         and (l.terminal_state is null or l.candidate_id is not null)
         and not exists (
           select 1 from screening_v2.data_subject_requests d
            where d.candidate_id = l.candidate_id
              and d.request_type in ('restrict', 'delete')
              and d.request_status in ('pending', 'in_progress', 'fulfilled')));
    if not v_progress and not v_full then
      v_progress := exists (
        select 1
          from screening_v2.ashby_application_links l
         where l.created_at >= v_now - interval '1 hour'
           and l.provider = 'ashby'
           and l.terminal_reason is distinct from 'subject_erasure'
           and (l.terminal_state is null or l.candidate_id is not null)
           and not exists (
             select 1 from screening_v2.data_subject_requests d
              where d.candidate_id = l.candidate_id
                and d.request_type in ('restrict', 'delete')
                and d.request_status in ('pending', 'in_progress', 'fulfilled'))
           and not exists (select 1 from screening_v2.ashby_application_progress p
                            where p.application_link_id = l.id));
      if not v_progress then
        v_progress := null;
      end if;
    end if;
    if not v_progress and v_full then
      v_progress := exists (
        select 1
          from screening_v2.ashby_application_links l
         where l.provider = 'ashby'
           and l.terminal_reason is distinct from 'subject_erasure'
           and (l.terminal_state is null or l.candidate_id is not null)
           and not exists (
             select 1 from screening_v2.data_subject_requests d
              where d.candidate_id = l.candidate_id
                and d.request_type in ('restrict', 'delete')
                and d.request_status in ('pending', 'in_progress', 'fulfilled'))
           and not exists (select 1 from screening_v2.ashby_application_progress p
                            where p.application_link_id = l.id));
    end if;
    if not v_progress and v_full then
      v_progress := exists (
        select 1
          from (select r.started_at from screening_v2.ashby_progress_runs r
                 where r.mode = 'backfill' and r.finished_at is null
                 order by r.started_at desc
                 limit 1) bf
         where not exists (
           select 1
             from screening_v2.ashby_application_progress p
             join screening_v2.ashby_application_links l on l.id = p.application_link_id
            where p.updated_at <= bf.started_at
              and l.provider = 'ashby'
              and l.terminal_reason is distinct from 'subject_erasure'
              and (l.terminal_state is null or l.candidate_id is not null)
              and not exists (
                select 1 from screening_v2.data_subject_requests d
                 where d.candidate_id = l.candidate_id
                   and d.request_type in ('restrict', 'delete')
                   and d.request_status in ('pending', 'in_progress', 'fulfilled'))));
    end if;
  end if;

  -- ── r1 ───────────────────────────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'r1' then
    v_r1 := jsonb_build_object(
      -- The runtime's own gate (runtime.ts r1Enabled): the singleton row's `enabled`.
      'enabled', coalesce((select s.enabled from screening_v2.r1_settings s where s.singleton limit 1), false),
      -- r1_apply_due_pending_rejects (0156): its selection. A window more than an hour overdue is
      -- dropped by the function (a write), so it is work too and is not filtered out here.
      'pending_rejects_due', exists (
        select 1 from screening_v2.interview_rounds r
         where r.status_write = 'pending_reject'
           and r.status_written_at is null
           and r.pending_reject_until <= v_now),
      -- r1_check_override_rate (0156), called by r1_apply_due_pending_rejects on every run with
      -- its defaults (window 20, threshold 10 %): it would switch auto-status off now.
      'override_check_due', exists (
        select 1 from screening_v2.r1_settings s
         where s.singleton and s.auto_status_enabled
           and (select count(*) > 0
                       and count(*) filter (where w.status_write = 'pending_reject_cancelled') * 100 > 10 * count(*)
                  from (select r.status_write
                          from screening_v2.interview_rounds r
                         where r.status_write in ('rejected', 'pending_reject_cancelled')
                           and coalesce(r.status_written_at, r.pending_reject_cancelled_at)
                                 > coalesce(s.override_window_reset_at, '-infinity'::timestamptz)
                         order by coalesce(r.status_written_at, r.pending_reject_cancelled_at) desc nulls last, r.id
                         limit 20) w)),
      -- The orphan lapse (lib/r1/orphan-lapse.ts): its read (an R1 browser session in a live status)
      -- and its first, cheapest test (last activity of started_at, waiting_at and updated_at older
      -- than the status's bound: created 900 s, waiting 1200 s, in_progress 3000 s; a row without
      -- started_at is never lapsed). A superset of what it lapses: the pass's further reads can
      -- still spare a row (newer turns, a staged session, a live worker job).
      'orphans_due', exists (
        select 1 from screening_v2.call_sessions s
         where s.interview_round_id is not null
           and s.mode = 'browser'
           and s.status in ('created', 'waiting', 'in_progress')
           and s.started_at is not null
           and greatest(s.started_at, s.waiting_at, s.updated_at)
                 < v_now - make_interval(secs => case s.status
                                                   when 'created' then 900
                                                   when 'waiting' then 1200
                                                   else 3000 end)));
  end if;

  -- ── recording ────────────────────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'recording' then
    -- lib/recording/sweeper.ts, first pass: a terminal session whose recording is still being
    -- finalized, ended inside the (now - max age, now - grace) window.
    v_rec_sweep := exists (
        select 1 from screening_v2.call_sessions s
         where s.status in ('completed', 'failed', 'cancelled', 'expired')
           and s.recording_egress_id is not null
           and s.recording_object_key is null
           and s.recording_egress_status = 'active'
           and s.recording_finalize_exhausted_at is null
           and s.recording_deleted_at is null
           and s.recording_revoked_at is null
           and s.recording_quarantined = false
           and s.ended_at > v_now - make_interval(secs => v_max_age)
           and s.ended_at < v_now - make_interval(secs => v_grace))
      -- Its attempt-link pass: a worker-recorded attempt not yet ready whose session is already
      -- linked to that attempt's own egress id.
      or exists (
        select 1
          from screening_v2.phone_call_attempts a
          join screening_v2.call_sessions s on s.id = a.recording_session_id
         where a.recording_ready = false
           and a.recording_quarantined = false
           and a.recording_deleted_at is null
           and a.recording_object_key is not null
           and a.recording_session_id is not null
           and a.egress_id like 'EG_worker_%'
           and (a.egress_status is null or a.egress_status <> 'failed')
           and a.ended_at > v_now - make_interval(secs => v_max_age)
           and a.ended_at < v_now - make_interval(secs => v_grace)
           and a.egress_id = 'EG_worker_' || a.id::text
           and s.recording_object_key is not null
           and s.recording_provenance = 'worker_inband'
           and s.recording_deleted_at is null
           and s.recording_revoked_at is null
           and s.recording_quarantined = false
           and s.recording_egress_id = a.egress_id);
    -- reap_completed_jobs (0038): its victims' WHERE (status = 'completed' and completed_at is not
    -- null and completed_at < p_now - age), asked as "the oldest completed job is past retention":
    -- the same answer, read as the first entry of the 0181 partial index.
    v_reap := coalesce((select min(j.completed_at)
                          from screening_v2.job_queue j
                         where j.status = 'completed'
                           and j.completed_at is not null) < v_now - make_interval(secs => v_reap_age), false);
  end if;

  -- ── worker orchestration ─────────────────────────────────────────────────────────────────
  if v_all or v_groups ? 'worker' then
    -- list_terminal_session_leases (0083), per app.
    select coalesce(jsonb_agg(distinct l.app order by l.app), '[]'::jsonb) into v_w_term
      from screening_v2.voice_worker_leases l
      join screening_v2.call_sessions s on s.id = l.claimed_session_id
     where l.state in ('starting', 'ready', 'busy', 'draining')
       and s.status in ('completed', 'failed', 'cancelled', 'expired');
  end if;

  return jsonb_build_object(
    'v', 1,
    'at', v_now,
    'queues', v_queues,
    'queues_fresh', v_fresh,
    'expired_job_leases', v_expired,
    'ashby_ops_due', v_ops,
    'ashby_profile_due', v_profile,
    'ashby_progress_due', v_progress,
    'r1', v_r1,
    'recording_sweep_due', v_rec_sweep,
    'completed_jobs_to_reap', v_reap,
    'worker_terminal_leases', v_w_term,
    -- RESERVED: the candidate-facts keys (S9).
    -- 0193 (M045 S5b): the phone keys, answered only when the `phone` group is asked for.
    'phone', case when v_all or v_groups ? 'phone' then screening_v2.work_probe_phone(v_now, v_params) end,
    'facts_dirty', null,
    'impact_dirty', null);
end;
$$;

revoke all on function screening_v2.work_probe(timestamptz, jsonb) from public, anon, authenticated;
grant execute on function screening_v2.work_probe(timestamptz, jsonb) to service_role;

comment on function screening_v2.work_probe(timestamptz, jsonb) is
  '0192 (M045 S4), phone key 0193 (M045 S5b): one read-only answer to "is there work, and for '
  'whom?" for the Ashby, R1, recording, worker-orchestration and phone loops: booleans, timestamps, '
  'queue and Fly app names and the phone halt reason, each a copy of the WHERE of the claim or sweep '
  'it stands for, at p_now. STABLE, writes nothing, takes no row lock. facts_dirty and '
  'impact_dirty are reserved (null). Service-role only.';

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 4. Indexes (see INDEXES in the header). Short lock timeout: never queue behind a live call.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
set local lock_timeout = '2s';

-- sweeps.orphansess: "not the engagement's current session" (and the stranded / partial-finalize
-- reads of an engagement by its session) had no index on phone_engagements.session_id.
create index if not exists idx_phone_engagements_session
  on screening_v2.phone_engagements (session_id)
  where session_id is not null;

-- sweeps.stranded (a): due-state engagements still bound to a session (a handful).
create index if not exists idx_phone_engagements_bound_due
  on screening_v2.phone_engagements (updated_at)
  where terminal_at is null and session_id is not null
    and state in ('eligible', 'scheduled', 'reconnecting');

-- sweeps.stranded (b): engagements the stranded sweep aborted (a handful).
create index if not exists idx_phone_engagements_aborted_scored
  on screening_v2.phone_engagements (updated_at)
  where state = 'failed' and state_reason = 'assessment_aborted' and session_id is not null;

-- sweeps.stranded (c): completed engagements by terminal_at (the heal reads the last 7 days).
create index if not exists idx_phone_engagements_completed_terminal
  on screening_v2.phone_engagements (terminal_at)
  where state = 'completed' and session_id is not null;

-- sweeps.partialfin, its expired arm: crash residue sessions (no index served status 'expired').
create index if not exists idx_call_sessions_grace_timeout
  on screening_v2.call_sessions (started_at)
  where status = 'expired' and terminal_reason = 'grace_timeout';

comment on index screening_v2.idx_phone_engagements_session is
  '0193 (M045 S5b): phone_engagements by bound session (orphan-session sweep and work probe).';
comment on index screening_v2.idx_phone_engagements_bound_due is
  '0193 (M045 S5b): due-state engagements bound to a session (stranded sweep and work probe).';
comment on index screening_v2.idx_phone_engagements_aborted_scored is
  '0193 (M045 S5b): engagements failed assessment_aborted with a session (late completion scan).';
comment on index screening_v2.idx_phone_engagements_completed_terminal is
  '0193 (M045 S5b): completed engagements by terminal_at (zero-answer heal scan).';
comment on index screening_v2.idx_call_sessions_grace_timeout is
  '0193 (M045 S5b): expired/grace_timeout sessions (partial-finalize expired arm and work probe).';

notify pgrst, 'reload schema';
