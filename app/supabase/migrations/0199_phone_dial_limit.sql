-- 0199_phone_dial_limit.sql
--
-- THREE DIALS IN TOTAL PER CYCLE (owner decision 2026-12-15: "Close after 3 dials whatever
-- happened: hang-up, no answer, busy or voicemail. ... Nobody is dialled a 4th time unless they
-- booked a callback or the call dropped after they gave consent.").
--
-- WHY. 0195 closes a row only at 3 pre-consent hang-ups IN A ROW. A deferral the bot ends itself,
-- a post-answer lease reclaim or a disconnect resets that run, and no-answer / busy / voicemail
-- are skipped by it, while none of the pre-disclosure outcomes charges the no-answer budget. So
-- waiting candidates reached 7 to 9 dials and were still queued.
--
-- WHAT CHANGES.
--   1. phone_max_dials_per_cycle() = 3, declared like phone_max_pre_consent_hangups() (0195):
--      language sql, immutable, pinned search_path, not SECURITY DEFINER, service_role only. A
--      null or non-positive value switches the limit off, so the off switch is a one-line
--      migration of this function (and its drift line).
--   2. phone_engagement_reached_dials(uuid): the dials of ONE engagement row that reached the
--      phone, counted exactly as the Candidates page counts "dialed N" (isReachedDial in
--      app/api/src/lib/candidate-phone-progress.ts, pinned by a test): every attempt except an
--      infra_deferred abandonment (never placed), a provider_error (refused before ringing) and
--      an unanswered cancelled / window_closed attempt. Reconnect legs and in-flight attempts
--      count. The page sums every cycle and every application link; this counts one row, so a
--      rescreen (a new row) starts at 0.
--   3. phone_engagement_callback_owed(uuid): true while a booked slot (fulfilled or missed) has
--      not yet bought one PLACED dial at or after its start. Covers a booked callback our side
--      failed to ring (a slot missed while halted or at capacity, a scheduled dial the carrier
--      refused, which ends provider_error), so the callback is still honoured once.
--   4. admit_phone_attempt: the 0130 body BYTE FOR BYTE with exactly two hunks marked `0199`
--      (a declare block and the dial-limit block, placed after the halt read and before the
--      window read). Pinned by app/api/src/__tests__/phone-dial-limit-migration.test.ts. A cold
--      dial (initial / no_answer_retry) on an unbound row with no live appointment and no owed
--      callback, whose reached dials are at or above the limit, is not placed: the row is
--      closed as abandoned_no_answer / dial_limit_reached through eligible -> dialing ->
--      abandoned_no_answer (the 0197 path, uncommitted), one ledger row
--      `dialcap:<engagement id>` / engagement.dial_limit_closed is written, and the existing
--      status engagement_terminal is returned. Exempt, exactly as today: kinds scheduled and
--      reconnect, a row bound to a session (consent given), a live appointment, an owed callback.
--
-- WHAT DOES NOT CHANGE. apply_phone_event, the 0195 cap, the no-answer ladder, every other
-- function, table, constraint, index and trigger. No status is added (admission keeps its 29).
-- Nothing is charged, suppressed, written to Ashby or to the worker. A row that reached 3 dials
-- keeps its waiting state until its next offer, which closes it instead of dialling it.
--
-- DEPLOY ORDER. Database first. The API needs no change: engagement_terminal is a known, benign
-- row refusal of the due pass, and the extra `reason` key is ignored. Until a later API change
-- allowlists dial_limit_reached, the list shows such rows as "Abandoned: no answer".
-- Function-only: each CREATE OR REPLACE takes a short catalog lock, bounded by the lock_timeout
-- below. Merge outside the 09:00-21:00 IST calling window.
--
-- ROLLBACK. Off: a migration returning null from phone_max_dials_per_cycle(), with its drift
-- line changed to match. Full revert: re-issue the 0130 admit_phone_attempt body AND remove the
-- 0199 drift lines in the same change. Closed rows are terminal; HR's Rescreen opens a new cycle
-- (refused at cycle 3).

set local lock_timeout = '10s';

create or replace function screening_v2.phone_max_dials_per_cycle()
returns integer
language sql
immutable
set search_path to 'pg_catalog'
as $$ select 3 $$;

comment on function screening_v2.phone_max_dials_per_cycle() is
  'Dials that reached the phone after which a phone engagement row (one cycle) is not dialled '
  'cold again: admit_phone_attempt closes it as abandoned_no_answer / dial_limit_reached (3 since '
  '0199). Null or a non-positive value switches the limit off.';

revoke all on function screening_v2.phone_max_dials_per_cycle()
  from public, anon, authenticated;
grant execute on function screening_v2.phone_max_dials_per_cycle() to service_role;

create or replace function screening_v2.phone_engagement_reached_dials(p_engagement_id uuid)
returns integer
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  select count(*)::integer
    from screening_v2.phone_call_attempts a
   where a.engagement_id = p_engagement_id
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred')
     and a.outcome_class is distinct from 'provider_error'
     and not (coalesce(a.outcome_class in ('cancelled','window_closed'), false)
              and a.answered_at is null)
$$;

comment on function screening_v2.phone_engagement_reached_dials(uuid) is
  'Dials of one phone engagement row that reached the phone, counted as the Candidates page '
  'counts "dialed N" (isReachedDial), restricted to this row. Read by admit_phone_attempt (0199).';

revoke all on function screening_v2.phone_engagement_reached_dials(uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.phone_engagement_reached_dials(uuid) to service_role;

create or replace function screening_v2.phone_engagement_callback_owed(p_engagement_id uuid)
returns boolean
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.phone_appointments ap
     where ap.engagement_id = p_engagement_id
       and ap.status in ('fulfilled','missed')
       and not exists (
         select 1 from screening_v2.phone_call_attempts a
          where a.engagement_id = p_engagement_id
            and a.admitted_at >= ap.starts_at
            and a.kind <> 'reconnect'
            and a.outcome_class is distinct from 'provider_error'
            and not (coalesce(a.outcome_class in ('cancelled','window_closed'), false)
                     and a.answered_at is null)
            and not (a.state = 'abandoned'
                     and a.abandon_reason is not distinct from 'infra_deferred')))
$$;

comment on function screening_v2.phone_engagement_callback_owed(uuid) is
  'True while a booked slot of this phone engagement row (fulfilled or missed) has not yet bought '
  'one placed dial at or after its start: the 0199 dial limit then still honours the callback.';

revoke all on function screening_v2.phone_engagement_callback_owed(uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.phone_engagement_callback_owed(uuid) to service_role;

-- ─────────────────────────────────────────────────────────────────────
-- admit_phone_attempt: 0130 §3, its newest declaration, byte for byte, plus the two hunks
-- marked `0199`; stripping both restores the 0130 body exactly. LOCK 1 is still the first
-- statement, no handler precedes the halt read, and no status is added.
-- ─────────────────────────────────────────────────────────────────────
create or replace function screening_v2.admit_phone_attempt(
  p_engagement_id uuid,
  p_kind          text,
  p_lease_owner   text        default null,
  p_lease_seconds integer     default 60,
  p_now           timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link_id        uuid;
  v_eng            screening_v2.phone_engagements%rowtype;
  v_link           screening_v2.ashby_application_links%rowtype;
  v_map            screening_v2.ashby_job_mappings%rowtype;
  v_ing_state      text;
  v_consent        screening_v2.consent_records%rowtype;
  v_required       screening_v2.consent_type[];
  v_phone          text;
  v_phone_valid    boolean;
  v_digest         text;
  v_ctl_found      boolean;
  v_halted_at      timestamptz;
  v_live           integer;
  v_seq            integer;
  v_attempt_id     uuid;
  v_lease_token    uuid;
  v_lease_expires  timestamptz;
  v_ist_date       date;
  v_job_id         uuid;
  v_dedup_key      text;
  v_constraint     text;
  -- 0095: which dial of the IST day this admission would be (1 or 2).
  v_day_seq        integer;
  v_apt_id         uuid;
  v_max_concurrent constant integer := screening_v2.phone_max_concurrent();
  v_day_dials      integer;
  v_max_daily      constant integer := screening_v2.phone_max_daily_dials();
  v_queue_name     constant text    := 'phone.dial';
  v_job_max_attempts constant integer := 5;
  -- ▼ 0114 C8-a declare
  -- Every candidate row on this admission's LINE (same phone_e164), and
  -- which of them a guard refusal matched. Opaque ids only.
  v_line_candidates uuid[];
  v_hit_candidate   uuid;
  -- ▲ 0114 C8-a declare
  -- ▼ 0199 dial limit declare
  v_dial_limit     integer;
  v_dials          integer;
  v_dial_rows      integer;
  -- ▲ 0199 dial limit declare
begin
  -- ── LOCK 1: the global admission serialiser, FIRST statement ───────
  -- Before any `select ... for update`. The inverse order deadlocks with
  -- two concurrent admissions; see the file header.
  perform pg_advisory_xact_lock(hashtext('phone_admission'));

  -- ── LOCK 1b (0045): the CANDIDATE serialiser ───────────────────────
  -- Taken immediately after the global one and before any row lock, so
  -- the pinned order is preserved and the pair can never deadlock: no two
  -- admissions hold lock 1 at once, so lock 1b is never contended today.
  --
  -- It is taken anyway, and deliberately. The per-candidate guard below
  -- is a read-then-decide, and its atomicity currently rests ENTIRELY on
  -- the global serialiser. Narrowing that serialiser for throughput is an
  -- obvious future optimisation, and if it happens this guard must not
  -- silently lose the atomicity it depends on. One advisory lock is the
  -- cost of making that safe to do later.
  --
  -- Keyed by the CANDIDATE, resolved before the engagement row is read,
  -- because the whole point of the guard is that one person may hold more
  -- than one engagement.
  -- The two-int4 form. `hashtext` returns int4; `hashtextextended` returns
  -- int8 and narrowing it would risk an overflow on a value chosen by no
  -- one. The classifier half is a constant, so this lock can never collide
  -- with `hashtext('phone_admission')` on a different key space.
  --
  -- The candidate id comes from an UNLOCKED read, exactly like the
  -- `application_link_id` read a few lines below: it takes no row lock, so
  -- the pinned order still holds. An engagement that does not exist hashes
  -- the empty string and is refused by `not_found` moments later.
  perform pg_advisory_xact_lock(
    hashtext('phone_candidate'),
    hashtext(coalesce(
      (select candidate_id::text from screening_v2.phone_engagements
        where id = p_engagement_id), ''))
  );

  if p_kind is null or p_kind not in ('initial','no_answer_retry','reconnect','scheduled') then
    return jsonb_build_object('status', 'invalid_kind');
  end if;

  -- Unlocked read: takes NO row lock, so the pinned order still holds.
  -- It exists only because the link id is reachable solely through the
  -- engagement row.
  select application_link_id into v_link_id
    from screening_v2.phone_engagements
   where id = p_engagement_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- ── LOCK 2: the application link ───────────────────────────────────
  select * into v_link
    from screening_v2.ashby_application_links
   where id = v_link_id
   for update;
  if not found then
    return jsonb_build_object('status', 'application_not_found');
  end if;

  -- ── LOCK 3: the engagement ─────────────────────────────────────────
  select * into v_eng
    from screening_v2.phone_engagements
   where id = p_engagement_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- ── The application must still be live and still mapped in ─────────
  if v_link.terminal_state is not null then
    return jsonb_build_object('status', 'application_terminal',
                              'terminal_state', v_link.terminal_state);
  end if;
  if v_link.lifecycle in ('completed','cancelled') then
    return jsonb_build_object('status', 'application_not_live',
                              'lifecycle', v_link.lifecycle);
  end if;

  select * into v_map
    from screening_v2.ashby_job_mappings
   where id = v_link.job_mapping_id;
  if not found or v_map.status <> 'enabled' then
    return jsonb_build_object('status', 'mapping_not_enabled',
                              'mapping_status', coalesce(v_map.status, 'missing'));
  end if;

  -- ▼ 0130 M017-a intake gate open
  if v_link.intake_type is distinct from 'phone_parsing' then
  -- ▲ 0130 M017-a intake gate open
  -- Resume-backed applications only: an application with no resume file
  -- handle has no ingestion to be ready, and is not phone-eligible here.
  if v_link.external_resume_file_handle is null then
    return jsonb_build_object('status', 'ingestion_not_ready', 'ingestion_state', 'absent');
  end if;
  select state into v_ing_state
    from screening_v2.ashby_resume_ingestions
   where application_link_id = v_link_id;
  if v_ing_state is distinct from 'ready' then
    return jsonb_build_object('status', 'ingestion_not_ready',
                              'ingestion_state', coalesce(v_ing_state, 'absent'));
  end if;
  -- ▼ 0130 M017-a intake gate close
  end if;
  -- ▲ 0130 M017-a intake gate close

  -- ── The engagement must be in an admissible state for this kind ────
  if v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  if v_eng.state not in ('eligible','scheduled','reconnecting') then
    return jsonb_build_object('status', 'state_not_admissible', 'state', v_eng.state);
  end if;
  if (v_eng.state = 'reconnecting') <> (p_kind = 'reconnect')
     or (v_eng.state = 'scheduled')  <> (p_kind = 'scheduled') then
    return jsonb_build_object('status', 'kind_not_admissible',
                              'state', v_eng.state, 'kind', p_kind);
  end if;

  -- ── Consent: the LATEST record, fail-closed on every negative ──────
  -- Layer 1 of the two-layer consent model. The in-call spoken
  -- disclosure is notice plus a right of refusal (P4); it is not this.
  select * into v_consent
    from screening_v2.consent_records
   where candidate_id = v_eng.candidate_id
   order by created_at desc, id desc
   limit 1;
  if not found then
    return jsonb_build_object('status', 'consent_missing');
  end if;
  if v_consent.status <> 'granted' then
    return jsonb_build_object('status', 'consent_not_granted',
                              'consent_status', v_consent.status);
  end if;
  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    return jsonb_build_object('status', 'consent_expired');
  end if;
  select required_consents into v_required
    from screening_v2.consent_templates
   where is_active
   order by updated_at desc, id desc
   limit 1;
  if v_required is null then
    return jsonb_build_object('status', 'consent_template_inactive');
  end if;
  if not (v_required <@ v_consent.consents) then
    return jsonb_build_object('status', 'consent_subset_missing');
  end if;

  -- ── A dialable Indian mobile, read from the candidate model only ───
  -- The number is never copied into a phone table, a payload, an audit
  -- row or a log line. It is read here and turned straight into a digest.
  select phone_e164, phone_valid into v_phone, v_phone_valid
    from screening_v2.candidates
   where id = v_eng.candidate_id;
  if not coalesce(v_phone_valid, false) or v_phone is null
     or v_phone !~ '^\+91[6-9][0-9]{9}$' then
    return jsonb_build_object('status', 'phone_invalid');
  end if;

  v_digest := screening_v2.sha256_hex(v_phone);
  -- ── 0094: SUPPRESSION IS CHECKED ON THE LINE **AND** ON THE PERSON ──
  -- The digest half is 0042's and is unchanged: it is what makes a
  -- do-not-call promise survive the person applying to a second role, and
  -- what covers a household or reassigned line.
  --
  -- The `candidate_id` half is new, and it closes a hole that the retiring
  -- allowlist was incidentally covering. `phone_suppressions` keys on the
  -- digest of the number AT THE TIME THE PROMISE WAS MADE, while
  -- `verify_candidate_phone` (0057) rewrites `candidates.phone_e164` for an
  -- arbitrary candidate with no suppression check at all. So: candidate opts
  -- out in-call, HR later corrects a typo in the number, the new digest
  -- matches nothing, and the person who said "never call me" is dialable
  -- again. Under `allowlist` that could not happen automatically, because the
  -- corrected number ALSO had to be hand-pasted into PHONE_DIAL_ALLOWLIST
  -- before anything could dial it, and a human was in that loop.
  -- `PHONE_DIAL_SCOPE=pipeline` removes the human, so the check has to be
  -- here instead.
  --
  -- The two halves are an OR, deliberately: either the line is suppressed or
  -- this person is, and both refuse. A row whose `candidate_id` was NULLed by
  -- the FK's ON DELETE SET NULL still refuses on the digest half.
  if exists (select 1 from screening_v2.phone_suppressions
              where phone_sha256 = v_digest
                 or candidate_id = v_eng.candidate_id) then
    return jsonb_build_object('status', 'suppressed');
  end if;

  -- ── The kill switch. Read OUTSIDE any exception handler ────────────
  -- No `begin ... exception` wraps this read, and none appears anywhere
  -- above it in this body — asserted structurally in policy_tests.sql.
  -- Swallowing the read is exactly how a halt becomes fail-open, and a
  -- fail-open kill switch on a billable dialer is a defect. A MISSING
  -- singleton is a STOP.
  select halted_at into v_halted_at
    from screening_v2.phone_control
   where control_key = 'default'
   for share;
  v_ctl_found := found;
  if not v_ctl_found then
    return jsonb_build_object('status', 'halt_unreadable');
  end if;
  if v_halted_at is not null then
    return jsonb_build_object('status', 'halted');
  end if;
  -- ▼ 0199 dial limit
  -- THREE DIALS IN TOTAL PER CYCLE (owner, 2026-12-15). A cold dial
  -- (initial / no_answer_retry, so the row is `eligible`) on an engagement
  -- row that already has phone_max_dials_per_cycle() dials that reached the
  -- phone is not placed: the row is closed here, in this transaction, as
  -- abandoned_no_answer / dial_limit_reached, and the refusal is the existing
  -- `engagement_terminal`. Placed AFTER the halt read, so a halted dialer (and
  -- the test gate's halted lane) writes nothing, and before the window read.
  -- Exempt, exactly as today: a booked dial (kind scheduled), a reconnect
  -- (kind reconnect), a row bound to a session (consent was given), a row
  -- with a live appointment, and a row whose booked slot has not yet bought
  -- one placed dial (phone_engagement_callback_owed). A null or non-positive
  -- limit is no limit. The close takes the one legal path from `eligible`,
  -- eligible -> dialing -> abandoned_no_answer (0125's transition trigger),
  -- under the engagement lock taken above; the middle state is never
  -- committed. Nothing is charged, nothing is suppressed, no attempt, job,
  -- lease or appointment is written; one ledger row records the close.
  if p_kind in ('initial','no_answer_retry') then
    v_dial_limit := screening_v2.phone_max_dials_per_cycle();
    if v_dial_limit > 0
       and v_eng.session_id is null
       and not exists (
         select 1 from screening_v2.phone_appointments ap
          where ap.engagement_id = v_eng.id
            and ap.status in ('scheduled','confirmed'))
       and not screening_v2.phone_engagement_callback_owed(v_eng.id) then
      v_dials := screening_v2.phone_engagement_reached_dials(v_eng.id);
      if v_dials >= v_dial_limit then
        update screening_v2.phone_engagements
           set state = 'dialing', version = version + 1, updated_at = p_now
         where id = v_eng.id and state = 'eligible';
        get diagnostics v_dial_rows = row_count;
        if v_dial_rows <> 1 then
          raise exception 'dial limit 0199: % moved % rows to dialing', v_eng.id, v_dial_rows;
        end if;
        update screening_v2.phone_engagements
           set state = 'abandoned_no_answer', state_reason = 'dial_limit_reached',
               terminal_at = p_now, updated_at = p_now
         where id = v_eng.id and state = 'dialing';
        get diagnostics v_dial_rows = row_count;
        if v_dial_rows <> 1 then
          raise exception 'dial limit 0199: % closed % rows', v_eng.id, v_dial_rows;
        end if;
        insert into screening_v2.phone_call_events
          (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
           received_at, applied, ignored_reason, metadata, created_at)
        values
          ('internal', 'dialcap:' || v_eng.id::text, v_eng.id, null, null,
           'engagement.dial_limit_closed', p_now, true, null,
           jsonb_build_object('prior_state', v_eng.state, 'dials', v_dials,
                              'limit', v_dial_limit, 'reason', 'dial_limit_reached'),
           p_now);
        return jsonb_build_object('status', 'engagement_terminal',
                                  'state', 'abandoned_no_answer',
                                  'reason', 'dial_limit_reached');
      end if;
    end if;
  end if;
  -- ▲ 0199 dial limit

  -- ── The window, re-evaluated at the moment of dialling ─────────────
  if not screening_v2.phone_ist_window_open(p_now) then
    return jsonb_build_object('status', 'window_closed');
  end if;

  if v_eng.next_eligible_at is not null and v_eng.next_eligible_at > p_now then
    return jsonb_build_object('status', 'not_yet_eligible',
                              'next_eligible_at', v_eng.next_eligible_at);
  end if;

  -- ── Budgets: checked, never charged, here ──────────────────────────
  if p_kind in ('initial','no_answer_retry','scheduled')
     and v_eng.no_answer_attempts >= v_eng.no_answer_limit then
    return jsonb_build_object('status', 'no_answer_budget_exhausted',
                              'no_answer_attempts', v_eng.no_answer_attempts);
  end if;
  -- There is deliberately NO reconnect-budget refusal here. The budget
  -- is spent at the GRANT (apply_phone_event #19), so an engagement
  -- sitting in `reconnecting` is by construction one whose reconnect has
  -- already been charged and is now being redeemed. Refusing it at
  -- admission would strand the engagement in `reconnecting` for ever
  -- with no edge out — the budget would be enforced by wedging the row
  -- rather than by ending it. Exhaustion is terminal, decided at the
  -- fourth drop (#21), and `kind_not_admissible` above already refuses a
  -- reconnect from any other state.

  -- ── 0083 DELTA (engagement-level daily pre-check) ────────────────────
  -- Narrowed to match the 0083 per-IST-day INDEX predicate exactly: an
  -- infra-deferred abandonment (state='abandoned' AND
  -- abandon_reason='infra_deferred') is EXCLUDED here just as it is excluded
  -- from the index, so the SELECT pre-check and the INSERT-conflict path agree.
  -- Without this narrowing the pre-check would still count the infra-deferred
  -- row and fire `daily_attempt_exists`, leaving the engagement wedged until
  -- IST midnight even though the index would now let the insert through — i.e.
  -- the index fix alone would be INERT. A lease-RECLAIMED abandonment
  -- (abandon_reason NULL — the call rang/answered) is NOT excluded and still
  -- charges the day.
  v_ist_date := screening_v2.phone_ist_date(p_now);

  -- ── 0095: WHICH DIAL OF THE IST DAY THIS WOULD BE ──────────────────
  -- This REPLACES 0083's `exists(...)` test in place. It is deliberately not
  -- a second check bolted on somewhere below: 0083's own comment above warns
  -- that a pre-check which disagrees with the index leaves "the index fix
  -- alone INERT", and an `exists` test in front of a 1..2 sequence index is
  -- exactly that disagreement — it refuses the SECOND dial before the
  -- sequence is ever consulted, making the whole same-day retry dead code.
  -- One site now decides both the refusal and the sequence number, so they
  -- cannot drift apart again.
  --
  -- Counted over exactly the rows the unique index covers, under the same
  -- advisory lock that serialises admission, so the count and the index can
  -- never disagree. 0094's `infra_deferred` exemption is honoured here too:
  -- an attempt our own infrastructure deferred never consumed the
  -- candidate's day.
  --
  -- Guarded by `p_kind` exactly as the old check was, so `reconnect` is
  -- NEITHER COUNTED NOR REFUSED. Refusing a reconnect here would strand the
  -- engagement in `reconnecting` for ever with no edge out — the failure this
  -- function warns about twice elsewhere. A reconnect keeps the column's
  -- default of 1 and sits outside the index predicate entirely.
  if p_kind in ('initial','no_answer_retry','scheduled') then
    select coalesce(max(a.ist_day_seq), 0) + 1 into v_day_seq
      from screening_v2.phone_call_attempts a
     where a.engagement_id = p_engagement_id
       and a.ist_date = v_ist_date
       and a.kind = any (array['initial','no_answer_retry','scheduled'])
       -- NULL-SAFE: see the index predicate. Reclaim rows have
       -- abandon_reason NULL; NOT(... AND NULL) is NULL and would
       -- silently uncount them. IS DISTINCT FROM keeps them charged.
       and (a.state <> 'abandoned'
            or a.abandon_reason is distinct from 'infra_deferred');

    if v_day_seq > 2 then
      -- The anti-harassment invariant, refused in the open rather than as an
      -- index violation, so the caller learns WHY. 0043 held this at one dial
      -- per IST day; 0095 moves it to two and not one more.
      return jsonb_build_object('status', 'daily_attempt_exists',
                                'ist_date', v_ist_date,
                                'dials_today', v_day_seq - 1,
                                'max_per_day', 2);
    end if;
  else
    v_day_seq := 1;
  end if;

  -- ── 0045: THE PER-CANDIDATE GUARDS ────────────────────────────────
  -- Every anti-harassment index in 0042 is keyed by ENGAGEMENT, and a
  -- person is not. `uq_phone_engagements_application` keys an engagement
  -- to an application link and `idx_phone_engagements_candidate` is
  -- deliberately not unique, so one person applying to two roles holds two
  -- engagements — two independent budgets, two independent IST-day slots,
  -- and, before this guard, two admissions that both succeeded. The
  -- advisory lock serialised them and refused neither. One phone rang
  -- twice, possibly at once.
  --
  -- This is the guard that makes the cross-replica claim true. The P5
  -- runtime's own `offeredCandidates` set bounds the hazard to one pass in
  -- one process; only a check INSIDE admission, under the lock, bounds it
  -- across passes and across replicas.
  --
  -- ▼ 0114 C8-a line set
  -- 0114 (C8): BOTH per-person guards below key on the LINE, not only on this
  -- candidate row. Ashby import creates one candidate row per application
  -- and never dedups (house rule 0029/0042), so one human can sit on two rows
  -- for one role; keyed by candidate_id, each row passed its own guard and one
  -- phone was dialled twice on one IST day (prod lines ffc393 / 3247c3).
  -- The set is every row whose phone_e164 equals the number validated above,
  -- plus this row itself. The number never leaves v_phone: it is not
  -- returned, logged or audited. ATOMICITY: this read-then-decide spans
  -- sibling rows, which LOCK 1b (keyed by THIS row's candidate id) does not
  -- cover; it rests on LOCK 1, the global phone_admission serialiser, taken
  -- as the first statement. Narrowing LOCK 1 must re-key this guard first.
  -- The scheduled/reconnect exemptions and ist_day_seq are unchanged.
  select array_agg(c.id) into v_line_candidates
    from screening_v2.candidates c
   where c.phone_e164 = v_phone
      or c.id = v_eng.candidate_id;
  -- ▲ 0114 C8-a line set
  -- Guard A — nobody is on the phone with this person right now.
  -- ▼ 0114 C8-a guard A
  select e.candidate_id into v_hit_candidate
    from screening_v2.phone_call_attempts a
    join screening_v2.phone_engagements e on e.id = a.engagement_id
   where e.candidate_id = any (v_line_candidates)
     and a.engagement_id <> p_engagement_id
     and a.state in ('admitted','ringing','answered_unclassified','human','machine')
     and a.lease_expires_at > p_now
   order by (e.candidate_id = v_eng.candidate_id) desc
   limit 1;
  if found then
    -- Status string unchanged; `scope` is an additive detail key: `candidate`
    -- when this row's own person matched (the 0045 meaning), `line` when only
    -- a sibling row on the same number did. The sibling row is never named.
    return jsonb_build_object('status', 'candidate_call_in_flight',
                              'scope', case when v_hit_candidate = v_eng.candidate_id
                                            then 'candidate' else 'line' end);
  end if;
  -- ▲ 0114 C8-a guard A

  -- Guard B — this person has not already been COLD-CALLED today, on any
  -- engagement.
  --
  -- `reconnect` is excluded for the same reason the per-engagement index
  -- excludes it: it redeems a budget already charged at the grant and must
  -- not be refused by a daily counter.
  --
  -- `scheduled` is excluded too, and that exclusion is the whole difference
  -- between an anti-harassment guard and a broken promise. A scheduled dial
  -- is NOT a cold call — it is a slot the candidate or HR booked
  -- (`schedule_phone_appointment` sources `hr_manual` / `candidate_voice`),
  -- and it is booked on an engagement whose owner cannot see the person's
  -- other engagements. Refusing it means the candidate agreed to a time,
  -- nobody rang, the appointment sat `scheduled` until the expiry sweep
  -- dropped it, and the only signal was a counter on a health page. The
  -- person asked to be called; declining to call them is not protecting
  -- them.
  --
  -- What still protects them is Guard A: if the other engagement is on the
  -- phone with them right now, the scheduled dial is refused
  -- `candidate_call_in_flight` — one line, one conversation, always.
  --
  -- ── 0083 DELTA (candidate-level daily pre-check) ─────────────────────
  -- Same narrowing as the engagement-level pre-check and the index: an
  -- infra-deferred abandonment on ANOTHER engagement of this candidate is
  -- EXCLUDED, so a pool hiccup on engagement A does not wedge a same-day cold
  -- call on engagement B. A reclaim-abandoned row (abandon_reason NULL) on
  -- another engagement — a call that reached this person — still charges the
  -- candidate's day, so the anti-harassment guard holds.
  -- ▼ 0114 C8-a guard B
  if p_kind in ('initial','no_answer_retry') then
    select e.candidate_id into v_hit_candidate
      from screening_v2.phone_call_attempts a
      join screening_v2.phone_engagements e on e.id = a.engagement_id
     where e.candidate_id = any (v_line_candidates)
       and a.engagement_id <> p_engagement_id
       and a.ist_date = v_ist_date
       and a.kind in ('initial','no_answer_retry','scheduled')
       -- NULL-SAFE: see the index predicate (reclaim rows carry NULL reason).
       and (a.state <> 'abandoned'
            or a.abandon_reason is distinct from 'infra_deferred')
     order by (e.candidate_id = v_eng.candidate_id) desc
     limit 1;
    if found then
      return jsonb_build_object('status', 'candidate_daily_attempt_exists',
                                'ist_date', v_ist_date,
                                'scope', case when v_hit_candidate = v_eng.candidate_id
                                              then 'candidate' else 'line' end);
    end if;
  end if;
  -- ▲ 0114 C8-a guard B

  -- ── 0094: THE FLEET DAILY CAP ──────────────────────────────────────
  -- The blast-radius control that lets `PHONE_DIAL_SCOPE=pipeline` retire
  -- the per-number allowlist. Until now the only thing bounding how many
  -- DISTINCT people the dialer could ring in a day was that an operator had
  -- to paste each number's digest into `PHONE_DIAL_ALLOWLIST` by hand.
  -- `phone_max_concurrent()` bounds SIMULTANEITY, not VOLUME: ten at a time,
  -- all day, is thousands of calls.
  --
  -- It lives HERE, inside the sole grantor, under the same advisory lock as
  -- every other guard, for the reason `phone-screening/config.ts` states
  -- about knobs generally: a cap enforced in TypeScript is decoration. Any
  -- other caller bypasses it, and two API replicas racing would each read a
  -- count below the cap and both admit. Counted under
  -- `pg_advisory_xact_lock(hashtext('phone_admission'))`, count-then-refuse
  -- is atomic by construction.
  --
  -- COUNTED, NEVER STORED. Derived from `phone_call_attempts` at decision
  -- time, so there is no counter to drift, to reset at IST midnight, or to
  -- leave wrong after a manual row change.
  --
  -- ── WHY THIS SITS BEFORE THE CONCURRENCY CAP ───────────────────────
  -- Both refusals can be true at once, and the caller is told only the first.
  -- `at_capacity` clears BY ITSELF as live calls end; `fleet_daily_cap_reached`
  -- clears at IST midnight and not before. Reporting the self-clearing one
  -- first sends an operator to wait for calls to finish that will not help —
  -- the precise misreport `rpc-contract.ts` promises this status will not
  -- make. The one that clears LAST is the one that must be reported.
  --
  -- ── `reconnect` IS EXCLUDED ────────────────────────────────────────
  -- Load-bearing rather than cosmetic. A reconnect redeems a budget already
  -- charged at the grant (apply_phone_event #19); refusing it would strand
  -- the engagement in `reconnecting` with no edge out — the cap would be
  -- enforced by wedging rows rather than by declining calls. Same reasoning
  -- the no-answer budget above states for itself.
  --
  -- ── `scheduled` IS COUNTED BUT NEVER REFUSED ───────────────────────
  -- This is the distinction Guard B above spends a paragraph on, and an
  -- earlier draft of this block got it wrong in the direction that breaks a
  -- promise. A scheduled dial is NOT a cold call: it is a slot the candidate
  -- or HR booked, and `schedule_phone_appointment` sources it `hr_manual` or
  -- `candidate_voice`. Refusing it means the candidate agreed to a time,
  -- nobody rang, and the appointment sat `scheduled` until the expiry sweep
  -- marked it `missed` — with the only signal a counter on a health page,
  -- which is the exact failure shape this whole migration exists to end.
  --
  -- It is still COUNTED, because it is a real billable call and the ceiling
  -- is about spend and blast radius. So a day full of booked slots can push
  -- the count past the ceiling and stop COLD calls, which is right: the
  -- people who asked to be called still are, and the people who did not are
  -- not rung by a runaway.
  --
  -- The infra-defer narrowing matches the per-engagement and per-candidate
  -- daily pre-checks and the 0083 index predicate exactly: a pool hiccup
  -- that placed no call must not spend the fleet's day. Reclaim rows carry
  -- a NULL `abandon_reason` and IS DISTINCT FROM keeps them counted, because
  -- those calls did reach somebody.
  --
  -- THE DAY KEY IS `p_now`, not the machine clock, exactly like every other
  -- guard in this function. That is a deliberate, structurally-enforced
  -- property (`phone-screening-rpc-contract.test.ts` asserts no RPC body
  -- reads the clock), and it means the ceiling is only as strong as the
  -- caller's clock: a caller supplying a date inside the IST window gets that
  -- date's budget. Production has exactly one caller and it passes the real
  -- instant. Anything that backfills or replays MUST pass the true `p_now`,
  -- or it will both mint a fresh budget and write a wrong `ist_date` into the
  -- per-IST-day uniqueness index.
  if p_kind in ('initial','no_answer_retry') then
    select count(*) into v_day_dials
      from screening_v2.phone_call_attempts
     where ist_date = v_ist_date
       and kind in ('initial','no_answer_retry','scheduled')
       and (state <> 'abandoned'
            or abandon_reason is distinct from 'infra_deferred');
    if v_day_dials >= v_max_daily then
      return jsonb_build_object('status', 'fleet_daily_cap_reached',
                                'ist_date', v_ist_date,
                                'dials_today', v_day_dials,
                                'max_daily', v_max_daily);
    end if;
  end if;

  -- ── The fleet cap: a DB-derived count, never a stored counter ──────
  -- Counted under the advisory lock, over live states holding an
  -- UNEXPIRED lease. A lease that is not actively renewed by P5's
  -- heartbeat expires and frees its slot; that is a stated dependency,
  -- not a hidden one.
  select count(*) into v_live
    from screening_v2.phone_call_attempts
   where state in ('admitted','ringing','answered_unclassified','human','machine')
     and lease_expires_at > p_now;
  if v_live >= v_max_concurrent then
    return jsonb_build_object('status', 'at_capacity', 'live', v_live,
                              'max_concurrent', v_max_concurrent);
  end if;

  -- ── Everything below is one transaction: attempt + lease + job ─────
  select coalesce(max(attempt_seq), 0) + 1 into v_seq
    from screening_v2.phone_call_attempts
   where engagement_id = p_engagement_id;

  -- `v_day_seq` was decided ABOVE, in the same place as the refusal, and is
  -- not recomputed here. An earlier draft had the count in this position,
  -- behind 0083's untouched `exists(...)` pre-check — which meant the second
  -- same-day dial was refused ~180 lines before this line could ever run, and
  -- the entire same-day retry feature was dead code. Deciding the sequence
  -- and the refusal at one site is what stops that recurring.

  v_lease_token   := gen_random_uuid();
  v_lease_expires := p_now + (greatest(5, least(coalesce(p_lease_seconds, 60), 900))
                              * interval '1 second');

  begin
    insert into screening_v2.phone_call_attempts
      (engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq,
       prior_engagement_state, lease_token, lease_owner, lease_expires_at,
       admitted_at, created_at)
    values
      (p_engagement_id, v_seq, v_eng.epoch, p_kind, 'admitted', v_ist_date,
       v_day_seq, v_eng.state, v_lease_token, p_lease_owner, v_lease_expires,
       p_now, p_now)
    returning id into v_attempt_id;
  exception
    -- The ONLY handled condition, and it is handled narrowly. Two
    -- different indexes can raise it and they mean different things, so
    -- the constraint name is read rather than guessed: reporting a
    -- same-day race as an in-flight attempt would send an operator
    -- looking for a call that is not happening.
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      -- BOTH names are matched. 0095 replaces
      -- `uq_phone_attempts_one_per_ist_day` with
      -- `uq_phone_attempts_per_ist_day_seq`, and this handler was written
      -- against the old name. Left unchanged, every race lost on the NEW
      -- index would fall through to `attempt_in_flight` — precisely the
      -- misreport the comment above forbids, and one that sends an operator
      -- looking for a call that is not happening. The old name is kept so
      -- the handler stays correct against a database where 0095 has not yet
      -- been applied.
      if v_constraint in ('uq_phone_attempts_one_per_ist_day',
                          'uq_phone_attempts_per_ist_day_seq') then
        return jsonb_build_object('status', 'daily_attempt_exists',
                                  'ist_date', v_ist_date,
                                  'max_per_day', 2);
      end if;
      return jsonb_build_object('status', 'attempt_in_flight',
                                'constraint', v_constraint);
  end;

  update screening_v2.phone_call_attempts
     set participant_identity = 'phone-' || v_attempt_id::text
   where id = v_attempt_id;

  update screening_v2.phone_engagements
     set state             = 'dialing',
         state_reason      = null,
         last_attempt_at   = p_now,
         -- Pin WHICH consent record authorised this dial, so the
         -- authority for a call is auditable after the fact rather than
         -- re-derived from whatever the latest record happens to be.
         consent_record_id = v_consent.id,
         version           = version + 1,
         updated_at        = p_now
   where id = p_engagement_id;

  -- ── Queue admission, in this SAME transaction ──────────────────────
  -- The 0040 shape verbatim: untargeted `on conflict do nothing` so the
  -- guard covers every unique index, a read-back of a CLAIMABLE job when
  -- the insert is skipped, and a fail-closed raise when neither exists.
  -- Returning `ok` must mean live work exists.
  --
  -- The dedup key is ATTEMPT-scoped, so it is unique by construction and
  -- `uq_job_queue_dedup_active` is only a secondary guard; a stale
  -- engagement-scoped key could otherwise wedge an engagement forever.
  -- The payload is camelCase because that is what the handler will read;
  -- snake_case dead-letters the job as a malformed payload — the
  -- documented 0040 trap. It carries an opaque attempt id and nothing
  -- else: no phone number, no name, no provider field, no token, no URL.
  v_dedup_key := 'phone.dial:' || v_attempt_id::text;

  insert into screening_v2.job_queue
    (name, payload, status, dedup_key,
     attempts, max_attempts, priority, scheduled_at, created_at)
  values
    (v_queue_name,
     jsonb_build_object('provider', 'phone', 'attemptId', v_attempt_id),
     'pending',
     v_dedup_key,
     0, v_job_max_attempts, 0, p_now, p_now)
  on conflict do nothing
  returning id into v_job_id;

  if v_job_id is null then
    select id into v_job_id
      from screening_v2.job_queue
     where name = v_queue_name
       and dedup_key = v_dedup_key
       and status in ('pending', 'delayed')
     limit 1;
    if v_job_id is null then
      -- Fail CLOSED. Aborting rolls back the attempt, the lease, the
      -- engagement transition and the audit row together, so the
      -- engagement rests truthfully in its prior state with every budget
      -- intact and its future eligibility unchanged. An admission that
      -- cannot schedule work must not report that it did.
      raise exception 'phone_dial_enqueue_failed'
        using errcode = 'data_exception',
              detail  = 'no live phone.dial job could be admitted';
    end if;
  end if;

  -- The slot that authorised this dial has been spent. `fulfilled` is
  -- written HERE, at the dial, rather than at the answer: the slot's job
  -- was to authorise a call at a time the candidate agreed to, and that
  -- job is done the moment the call is admitted. What the call then does
  -- is the attempt's business, and the attempt records it. Leaving the
  -- slot live instead would keep a stale entry on HR's calendar and push
  -- every later booking down the supersede path.
  if p_kind = 'scheduled' then
    update screening_v2.phone_appointments
       set status     = 'fulfilled',
           version    = version + 1,
           updated_at = p_now
     where engagement_id = p_engagement_id
       and status in ('scheduled', 'confirmed')
    returning id into v_apt_id;
  end if;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    -- A worker/domain action: the documented all-zero system sentinel
    -- with actor_type 'system' (the 0024 precedent), never a human
    -- identity. OPERATOR actions — the halt RPCs, and a calendar action
    -- with a named actor — use actor_type 'recruiter' with the admin
    -- identity in actor_id, falling back to the house recruiter sentinel
    -- 00000000-0000-4000-8000-000000000001 (the 0035/0040/0041
    -- precedent). Two sentinels because there are two actor types, and
    -- chk_audit_actor_type is what makes the distinction load-bearing.
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
     'phone_attempt_admitted', 'phone_call_attempt', v_attempt_id::text, 'success',
     -- Opaque ids and stable codes only. No number, no digest, no
     -- provider field, no lease token.
     jsonb_build_object('engagement_id', p_engagement_id,
                        'attempt_seq', v_seq,
                        'kind', p_kind,
                        'epoch', v_eng.epoch,
                        'ist_date', v_ist_date,
                        'live_before', v_live,
                        'max_concurrent', v_max_concurrent,
                        'fulfilled_appointment', v_apt_id is not null));

  return jsonb_build_object('status', 'ok',
                            'attempt_id', v_attempt_id,
                            'attempt_seq', v_seq,
                            'kind', p_kind,
                            'epoch', v_eng.epoch,
                            'ist_date', v_ist_date,
                            'lease_token', v_lease_token,
                            'lease_expires_at', v_lease_expires,
                            'live_before', v_live);
end;
$$;

revoke all on function screening_v2.admit_phone_attempt(uuid, text, text, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.admit_phone_attempt(uuid, text, text, integer, timestamptz)
  to service_role;

comment on function screening_v2.admit_phone_attempt is
  'RPC-authoritative admission. Since 0045 it also refuses a dial to a person '
  'who is already on a call through ANOTHER engagement '
  '(candidate_call_in_flight) or who has already been called today through '
  'one (candidate_daily_attempt_exists) — every 0042 index is keyed by '
  'engagement, and a person is not. Since 0114 (C8) both refusals key on the '
  'phone LINE (every candidate row with the same phone_e164), because one '
  'person can sit on several candidate rows; the refusal carries a `scope` '
  'detail (candidate|line) and never names the other row. Both refusals are '
  'free. 0130 (M017, ADR-0018): a phone_parsing application, which has no '
  'resume by definition, skips only the resume/ingestion gate; every other '
  'gate is unchanged. Service-role-only.';
