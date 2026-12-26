-- =====================================================================
-- 0254 independent assertions: a "stop calling me" said on an answered outbound call.
-- Written from the described behaviour alone, without the migration text, its own tests or its commit
-- messages. Function under test: screening_v2.apply_phone_event, event candidate.opt_out.
--
-- Run against the complete migration chain, in ONE transaction that is rolled back. Self-contained:
-- every fixture is made here; every call passes an explicit p_now on a pinned IST day (2032-03-10 = D).
-- Numbers are built from parts ('+91' '63' and eight digits); no real number appears.
--
-- Shape: one `select _oi.crit(<id>, <title>, <do body>)` per point. A body runs in its own
-- subtransaction that is always undone. _oi.ok records every check, passed or failed, so one failed
-- check never hides a later one; any other error in a body is recorded as `error`. The last block
-- prints one notice per point and raises ONCE, naming every check that did not hold. _oi.note records
-- what the function does where the described behaviour leaves the answer open; a note never fails.
--
-- CI / LOCAL ONLY: inside its own rolled-back transaction the file clears the dialler halt.
--
--   F     fixtures: the scenes are what they claim to be; the control engagement can be dialled
--   P1    before consent: applied, listed, booked call cancelled, nobody dialled again
--   P2    after consent: identical to the 0252 body
--   P3    the event cannot be taken: nothing moves, recorded as ignored, the number is listed
--   P4    each refusal to list, one check of its own, before consent and after the close
--   P5    the one later wish that wins (a call the candidate booked after the named call had ended)
--   P6    the same event twice
--   P7    every other event: a table of scenes, events, sources and epochs against the 0252 body
--   P8    never a rejection, never a hang-up in the limits
--   X..   combinations
-- =====================================================================
\set ON_ERROR_STOP on
set client_min_messages = notice;

begin;

create schema _oi;
create table _oi.chk    (ord bigserial, label text not null, ok boolean not null, detail text);
create table _oi.result (ord bigserial, crit text primary key, title text not null, n integer not null default 0,
                         failed integer not null default 0, err text, detail text);
create table _oi.said   (ord bigserial, crit text not null, txt text not null);
create table _oi.cfg    (k text primary key, v text);
create table _oi.seq    (n integer not null);
insert into _oi.seq values (0);
-- One fixture engagement: tag, its candidate, its newest attempt and the instant of its last event.
create table _oi.fx (tag text primary key, eng uuid not null, cand uuid not null, phone text,
                     att uuid, at timestamptz);

create function _oi.ok(p_label text, p_cond boolean, p_detail text default '')
returns void language sql as $$
  insert into _oi.chk (label, ok, detail) values (p_label, coalesce(p_cond, false), p_detail);
$$;
create function _oi.note(p_txt text) returns void language sql as $$
  insert into _oi.said (crit, txt) values ('', p_txt);
$$;

-- Runs p_body (a plpgsql block) and ALWAYS undoes what it wrote; its checks and notes survive in the
-- message of the undoing exception.
create function _oi.crit(p_crit text, p_title text, p_body text)
returns void language plpgsql as $$
declare
  v_j     jsonb;
  v_state text;
  v_msg   text;
begin
  begin
    delete from _oi.chk;
    delete from _oi.said where crit = '';
    execute 'do ' || quote_literal(p_body);
    raise exception using errcode = 'OI0OK', message = jsonb_build_object(
      'n',    (select count(*) from _oi.chk),
      'dup',  (select count(*) - count(distinct label) from _oi.chk),
      'bad',  (select coalesce(jsonb_agg(label || coalesce(' (' || nullif(detail, '') || ')', '') order by ord), '[]')
                 from _oi.chk where not ok),
      'said', (select coalesce(jsonb_agg(txt order by ord), '[]') from _oi.said where crit = ''))::text;
  exception
    when sqlstate 'OI0OK' then
      v_j := sqlerrm::jsonb;
      insert into _oi.result (crit, title, n, failed, detail)
      values (p_crit, p_title, (v_j->>'n')::integer, jsonb_array_length(v_j->'bad'),
              (select string_agg('FAILED ' || p_crit || ' ' || x, E'\n') from jsonb_array_elements_text(v_j->'bad') x));
      insert into _oi.said (crit, txt) select p_crit, x from jsonb_array_elements_text(v_j->'said') x;
      if (v_j->>'n')::integer = 0 or (v_j->>'dup')::integer > 0 then
        update _oi.result set err = 'no check ran, or a label is used twice' where crit = p_crit;
      end if;
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
      insert into _oi.result (crit, title, err) values (p_crit, p_title, v_state || ': ' || v_msg);
  end;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- The 0252 body of apply_phone_event, copied byte for byte; only the name changes (P2, P3, P7).
-- ═════════════════════════════════════════════════════════════════════
create function _oi.apply_0252(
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
  -- ▼ 0252 rejections
  v_reject                 text;
  v_reject_limit           integer;
  v_rejections             integer;
  -- ▲ 0252 rejections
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
  -- ▼ 0252 rejections
  v_reject_limit := screening_v2.phone_max_rejections_per_cycle();
  if v_reject_limit > 0
     and v_att.id is not null
     and v_att.requested_by is null
     and v_att.kind in ('initial', 'no_answer_retry')
     and v_att.dial_started_at is not null then
    if v_outcome = 'busy'
       and p_now >= v_att.dial_started_at
       and p_now - v_att.dial_started_at
           <= make_interval(secs => screening_v2.phone_reject_ring_seconds()) then
      v_reject := 'declined';
    elsif v_outcome = 'abandoned_pre_disclosure'
          and p_event_type = 'sip.participant_left'
          and v_att.state in ('answered_unclassified', 'human')
          and v_att.answered_at is not null
          and p_now >= v_att.answered_at
          and p_now - v_att.answered_at
              <= make_interval(secs => screening_v2.phone_reject_talk_seconds()) then
      v_reject := 'early_hangup';
    end if;
    if v_reject is not null and v_new_state in ('awaiting_retry', 'eligible') then
      select count(*)::integer into v_rejections
        from screening_v2.phone_call_attempts a
       where a.engagement_id = v_eng.id
         and a.id <> v_att.id
         and a.rejection is not null;
      if v_rejections + 1 >= v_reject_limit then
        v_new_state := 'abandoned_no_answer';
        v_reason    := 'rejected_twice';
        v_defer_at  := null;
      elsif v_new_state = 'awaiting_retry' then
        v_defer_at  := screening_v2.phone_next_window_open(
                         (screening_v2.phone_ist_date(p_now) + 1)::timestamp
                           at time zone 'Asia/Kolkata');
      end if;
    end if;
  end if;
  -- ▲ 0252 rejections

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
  -- ▼ 0252 rejections
  if v_reject is not null then
    update screening_v2.phone_call_attempts set rejection = v_reject where id = v_att.id;
  end if;
  -- ▲ 0252 rejections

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

-- ═════════════════════════════════════════════════════════════════════
-- Fixtures.
-- ═════════════════════════════════════════════════════════════════════
-- D + p_day at hh:mi:ss IST.
create function _oi.ist(p_day integer, p_hh integer, p_mi integer, p_ss double precision default 0)
returns timestamptz language sql stable as $$
  select ((date '2032-03-10' + p_day) + make_time(p_hh, p_mi, p_ss)) at time zone 'Asia/Kolkata';
$$;

create function _oi.num(p_n integer) returns text language sql immutable as $$
  select '+91' || '63' || lpad((40000000 + p_n)::text, 8, '0');
$$;

-- One prepared engagement. p_bot: cold, warm, reactivation or null. p_phone: a shared number, 'none' for a
-- candidate without one. p_cand_of: another tag whose candidate applies here too.
create function _oi.mk(p_tag text, p_state text default 'eligible', p_bot text default null,
                       p_phone text default null, p_cand_of text default null)
returns uuid language plpgsql as $$
declare
  v_role  uuid := md5('oi:role:' || coalesce(p_bot, 'none'))::uuid;
  v_n     integer;
  v_cand  uuid := md5('oi:cand:' || p_tag)::uuid;
  v_phone text;
  v_map   uuid := md5('oi:map:' || p_tag)::uuid;
  v_link  uuid := md5('oi:link:' || p_tag)::uuid;
  v_eng   uuid := md5('oi:eng:' || p_tag)::uuid;
  s       text;
begin
  update _oi.seq set n = n + 1 returning n into v_n;
  if p_cand_of is null then
    v_phone := case when p_phone = 'none' then null else coalesce(p_phone, _oi.num(v_n)) end;
    insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
    values (v_cand, v_role, 'oi ' || p_tag, 'oi-' || p_tag || '@example.test', v_phone, v_phone is not null);
    insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
    values (v_cand, 'granted', (select v::screening_v2.consent_type[] from _oi.cfg where k = 'required'),
            '2031-01-01.1', _oi.ist(-90, 9, 0));
  else
    select cand, phone into v_cand, v_phone from _oi.fx where tag = p_cand_of;
  end if;
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
  values (v_map, 'oi-' || p_tag || '-job', v_role, '00000000-0000-4000-8000-0000000000ad',
          'oi-' || p_tag || '-ai', 'oi-' || p_tag || '-ta', 'enabled', 'manual');
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle, candidate_id)
  values (v_link, 'oi-' || p_tag || '-app', 'oi-' || p_tag || '-job', v_map, repeat('h', 64), v_cand);
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v_link, s, null, null, null, null);
  end loop;
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, updated_at)
  values (v_eng, v_link, v_cand, v_role, p_state, _oi.ist(-20, 9, 0) + v_n * interval '1 minute');
  insert into _oi.fx (tag, eng, cand, phone, at) values (p_tag, v_eng, v_cand, v_phone, _oi.ist(0, 11, 0));
  return v_eng;
end;
$$;

-- (Readers are VOLATILE on purpose: a stable read would miss a write made earlier in the same statement.)
create function _oi.f(p_tag text) returns _oi.fx language sql volatile as $$
  select * from _oi.fx where tag = p_tag;
$$;
create function _oi.e(p_tag text) returns screening_v2.phone_engagements language sql volatile as $$
  select e.* from screening_v2.phone_engagements e join _oi.fx f on f.eng = e.id where f.tag = p_tag;
$$;
create function _oi.a(p_att uuid) returns screening_v2.phone_call_attempts language sql volatile as $$
  select a.* from screening_v2.phone_call_attempts a where a.id = p_att;
$$;

-- A real dial: production admission at p_at (lease 900 s), stamp one second later.
create function _oi.dial(p_tag text, p_at timestamptz) returns uuid language plpgsql as $$
declare e screening_v2.phone_engagements := _oi.e(p_tag); r jsonb; v uuid; s text;
begin
  r := screening_v2.admit_phone_attempt(e.id,
         case e.state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled'
              else case when e.no_answer_attempts > 0 then 'no_answer_retry' else 'initial' end end,
         'oi', 900, p_at);
  if r->>'status' is distinct from 'ok' then
    raise exception 'fixture %: admission at % refused: %', p_tag, p_at, r;
  end if;
  v := (r->>'attempt_id')::uuid;
  s := screening_v2.stamp_phone_attempt_dial(v, (_oi.a(v)).lease_token, null, p_at + interval '1 second');
  if s is distinct from 'stamped' then raise exception 'fixture %: stamp answered %', p_tag, s; end if;
  update _oi.fx set att = v, at = p_at + interval '1 second' where tag = p_tag;
  return v;
end;
$$;

-- One event through p_fn. A source that needs a provider id gets one made of (attempt, type, epoch, instant).
create function _oi.via(p_fn text, p_att uuid, p_type text, p_at timestamptz, p_src text default 'internal',
                        p_eng uuid default null, p_epoch integer default null, p_id text default null)
returns jsonb language plpgsql as $$
declare r jsonb;
begin
  execute format('select %s(%L, %L, %L::uuid, %L::uuid, %L, %L::integer, null, %L::timestamptz)', p_fn, p_src, p_type,
                 p_att, p_eng,
                 coalesce(p_id, case when p_src in ('livekit_webhook', 'provider_callback')
                   then 'oi.' || coalesce(p_att, p_eng)::text || '.' || p_type || '.' || coalesce(p_epoch, -1)
                        || '.' || extract(epoch from p_at)::bigint end),
                 p_epoch, p_at)
    into r;
  return r;
end;
$$;
-- A fixture step through the live function: it has to apply.
create function _oi.ev(p_tag text, p_type text, p_at timestamptz, p_src text default 'internal')
returns void language plpgsql as $$
declare r jsonb; f _oi.fx := _oi.f(p_tag);
begin
  r := _oi.via('screening_v2.apply_phone_event', f.att, p_type, p_at, p_src);
  if r->>'status' is distinct from 'applied' then raise exception 'fixture %: % answered %', p_tag, p_type, r; end if;
  update _oi.fx set at = p_at where tag = p_tag;
end;
$$;
-- The opt-out on the live function.
create function _oi.oo(p_att uuid, p_at timestamptz, p_src text default 'internal', p_eng uuid default null,
                       p_epoch integer default null, p_id text default null)
returns jsonb language sql as $$
  select _oi.via('screening_v2.apply_phone_event', p_att, 'candidate.opt_out', p_at, p_src, p_eng, p_epoch, p_id);
$$;

-- A booked call, through the production booking function.
create function _oi.book(p_tag text, p_start timestamptz, p_src text, p_now timestamptz, p_version integer default null)
returns uuid language plpgsql as $$
declare r jsonb;
begin
  r := screening_v2.schedule_phone_appointment((_oi.f(p_tag)).eng, p_start, p_start + interval '30 minutes', p_src,
                                               null, p_version, p_now);
  if r->>'status' not in ('ok', 'ok_prereqs_pending') then
    raise exception 'fixture %: booking answered %', p_tag, r;
  end if;
  return (r->>'appointment_id')::uuid;
end;
$$;

-- A session in progress bound to the engagement and its attempt; p_plan: consent was given (the plan exists).
create function _oi.session(p_tag text, p_plan boolean) returns uuid language plpgsql as $$
declare v uuid := md5('oi:sess:' || p_tag)::uuid; f _oi.fx := _oi.f(p_tag);
begin
  insert into screening_v2.call_sessions
    (id, candidate_id, role_id, mode, provider, external_call_id, status, phone_engagement_id)
  select v, e.candidate_id, e.role_id, 'live', 'livekit', 'phone-' || v::text, 'created', e.id
    from screening_v2.phone_engagements e where e.id = f.eng;
  update screening_v2.call_sessions set status = 'waiting' where id = v;
  update screening_v2.call_sessions set status = 'in_progress', started_at = f.at where id = v;
  update screening_v2.phone_engagements set session_id = v where id = f.eng;
  update screening_v2.phone_call_attempts set session_id = v where id = f.att;
  if p_plan then
    insert into screening_v2.phone_session_plans (session_id, engagement_id, role_id, source, questions, question_count)
    select v, f.eng, (_oi.e(p_tag)).role_id, 'default', q, jsonb_array_length(q)
      from (select screening_v2.phone_default_question_plan() as q) s;
  end if;
  return v;
end;
$$;

-- The do-not-call rows of a number, as (reason/source), and the audit rows that say a number was added.
create function _oi.listed(p_phone text) returns text language sql volatile as $$
  select coalesce(string_agg(reason || '/' || source, ',' order by created_at, id), 'none')
    from screening_v2.phone_suppressions where phone_sha256 = screening_v2.sha256_hex(p_phone);
$$;
create function _oi.nlist() returns bigint language sql volatile as $$ select count(*) from screening_v2.phone_suppressions; $$;
create function _oi.audits(p_phone text) returns bigint language sql volatile as $$
  select count(*) from screening_v2.audit_events
   where action = 'phone_suppression_added' and target_id = screening_v2.sha256_hex(p_phone);
$$;
create function _oi.live_booked(p_tag text) returns bigint language sql volatile as $$
  select count(*) from screening_v2.phone_appointments
   where engagement_id = (_oi.f(p_tag)).eng and status in ('scheduled', 'confirmed');
$$;

-- What admission would answer at p_at, undone.
create function _oi.admit(p_tag text, p_at timestamptz) returns text language plpgsql as $$
declare e screening_v2.phone_engagements := _oi.e(p_tag); r jsonb;
begin
  begin
    r := screening_v2.admit_phone_attempt(e.id,
           case e.state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled'
                else case when e.no_answer_attempts > 0 then 'no_answer_retry' else 'initial' end end, 'oi', 900, p_at);
    raise exception using errcode = 'OI002', message = r->>'status';
  exception when sqlstate 'OI002' then return sqlerrm;
  end;
end;
$$;

-- The call state of every fixture: engagements, attempts, booked calls and sessions (p_tag: one of them).
create function _oi.calls(p_tag text default null) returns jsonb language sql volatile as $$
  select jsonb_build_object(
    'eng', (select jsonb_agg(to_jsonb(e) order by e.id) from screening_v2.phone_engagements e
             where e.id in (select eng from _oi.fx where p_tag is null or tag = p_tag)),
    'att', (select jsonb_agg(to_jsonb(a) order by a.id) from screening_v2.phone_call_attempts a
             where a.engagement_id in (select eng from _oi.fx where p_tag is null or tag = p_tag)),
    'apt', (select jsonb_agg(to_jsonb(p) - 'id' order by p.starts_at, p.created_at, p.source) from screening_v2.phone_appointments p
             where p.engagement_id in (select eng from _oi.fx where p_tag is null or tag = p_tag)),
    'ses', (select jsonb_agg(to_jsonb(s) order by s.id) from screening_v2.call_sessions s
             where s.candidate_id in (select cand from _oi.fx where p_tag is null or tag = p_tag)));
$$;
-- The three ledgers: events, list, audit (random ids left out; only what this transaction wrote, as other
-- suites leave rows in the shared database).
create function _oi.ledger() returns jsonb language sql volatile as $$
  select jsonb_build_object(
    'ev',  (select jsonb_agg(to_jsonb(v) - 'id' order by v.source, v.provider_event_id) from screening_v2.phone_call_events v
             where v.engagement_id in (select eng from _oi.fx) or v.engagement_id is null),
    'sup', (select jsonb_agg(to_jsonb(s) - 'id' order by s.phone_sha256) from screening_v2.phone_suppressions s
             where s.created_at >= '2032-01-01'),
    'aud', (select jsonb_agg(x order by x::text)
              from (select to_jsonb(u) - 'id' as x from screening_v2.audit_events u
                     where u.action like 'phone%' and u.created_at >= transaction_timestamp()) q));
$$;

create function _oi.rules(p_limit integer) returns void language sql as $$
  update screening_v2.phone_dial_rules
     set reject_limit = p_limit, reject_ring_seconds = 18, reject_talk_seconds = 13, retry_slot_on = false where id;
$$;

do $$
declare v_req screening_v2.consent_type[]; b text;
begin
  select required_consents into v_req from screening_v2.consent_templates
   where is_active order by updated_at desc, id desc limit 1;
  if v_req is null then raise exception 'phone_optout_indep fixture: no active consent template'; end if;
  insert into _oi.cfg values ('required', v_req::text);
  foreach b in array array['none', 'cold', 'warm', 'reactivation'] loop
    insert into screening_v2.roles (id, title, bot_type)
    values (md5('oi:role:' || b)::uuid, 'oi phone role ' || b, nullif(b, 'none'));
  end loop;
  insert into screening_v2.phone_control (control_key) values ('default') on conflict (control_key) do nothing;
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  update screening_v2.phone_test_gates set consumed_at = now() where consumed_at is null;
  update screening_v2.whatsapp_control
     set warm_on = false, cold_on = false, tests_on = false, tap_on = false, book_on = false where control_key = 'default';
  update screening_v2.phone_routing_control set cold_on = false, warm_on = false where control_key = 'default';
  perform _oi.rules(2);
end;
$$;

-- ── Scenes ─────────────────────────────────────────────────────────────────────────────────
-- Builds one engagement on D from 11:00 IST in the named shape, through the production functions wherever
-- they can make it. _oi.fx.at is the instant of the last step.
create function _oi.scene(p_tag text, p_shape text, p_bot text default null, p_phone text default null)
returns uuid language plpgsql as $$
declare t constant timestamptz := _oi.ist(0, 11, 0); v uuid;
begin
  if p_shape in ('booked_answered', 'booked_in_call', 'pending') then
    perform _oi.mk(p_tag, 'pending_prereqs', p_bot, p_phone);
    if p_shape = 'pending' then return null; end if;
    perform _oi.book(p_tag, _oi.ist(1, 15, 0), 'candidate_voice', t - interval '1 hour');
    if (_oi.via('screening_v2.apply_phone_event', null, 'prereq.satisfied', t - interval '30 minutes', 'internal',
                (_oi.f(p_tag)).eng))->>'status' is distinct from 'applied' then
      raise exception 'fixture %: prereq.satisfied not applied', p_tag;
    end if;
  else
    perform _oi.mk(p_tag, 'eligible', p_bot, p_phone);
    if p_shape = 'waiting' then return null; end if;
  end if;
  v := _oi.dial(p_tag, t);
  if p_shape = 'admitted' then return v; end if;
  if p_shape = 'ringing' then
    update screening_v2.phone_call_attempts set state = 'ringing' where id = v;
    return v;
  end if;
  if p_shape = 'rang_out' then perform _oi.ev(p_tag, 'call.no_answer', t + interval '40 seconds'); return v; end if;
  perform _oi.ev(p_tag, 'call.answered', t + interval '10 seconds');
  if p_shape in ('answered', 'booked_answered') then return v; end if;
  if p_shape = 'machine' then
    update screening_v2.phone_call_attempts set state = 'machine', classified_at = t + interval '12 seconds' where id = v;
    return v;
  end if;
  if p_shape = 'voicemail' then perform _oi.ev(p_tag, 'classify.machine', t + interval '12 seconds'); return v; end if;
  if p_shape = 'hung_up' then perform _oi.ev(p_tag, 'sip.participant_left', t + interval '40 seconds'); return v; end if;
  if p_shape = 'gate_broke' then perform _oi.ev(p_tag, 'consent.failed', t + interval '20 seconds'); return v; end if;
  perform _oi.ev(p_tag, 'classify.human', t + interval '12 seconds');
  if p_shape = 'human' then return v; end if;
  if p_shape = 'human_session' then perform _oi.session(p_tag, false); return v; end if;
  if p_shape = 'refused' then perform _oi.ev(p_tag, 'disclosure.refused', t + interval '20 seconds'); return v; end if;
  if p_shape = 'wrong_number' then perform _oi.ev(p_tag, 'candidate.wrong_number', t + interval '20 seconds'); return v; end if;
  if p_shape = 'cancelled' then perform _oi.ev(p_tag, 'hr.cancelled', t + interval '20 seconds'); return v; end if;
  perform _oi.session(p_tag, true);
  perform _oi.ev(p_tag, 'disclosure.delivered', t + interval '20 seconds');
  if p_shape in ('in_call', 'booked_in_call') then return v; end if;
  if p_shape = 'aborted' then perform _oi.ev(p_tag, 'assessment.aborted', t + interval '60 seconds'); return v; end if;
  if p_shape = 'dropped' then perform _oi.ev(p_tag, 'sip.participant_left', t + interval '60 seconds'); return v; end if;
  if p_shape = 'dropped_late' then perform _oi.ev(p_tag, 'sip.participant_left', _oi.ist(0, 23, 30)); return v; end if;
  perform _oi.ev(p_tag, 'sip.participant_left', t + interval '60 seconds');
  v := _oi.dial(p_tag, t + interval '5 minutes');
  perform _oi.ev(p_tag, 'call.answered', t + interval '5 minutes 10 seconds');
  if p_shape = 'resumed_ringing_on' then return v; end if;
  perform _oi.ev(p_tag, 'consent.resumed', t + interval '5 minutes 12 seconds');
  if p_shape = 'resumed' then return v; end if;
  raise exception 'unknown scene %', p_shape;
end;
$$;

select _oi.crit('F', 'the scenes are what they claim to be', $c$
declare r record; x text;
begin
  for r in select * from (values
      ('pending','pending_prereqs','-','-'), ('waiting','eligible','-','-'),
      ('admitted','dialing','admitted','-'), ('ringing','dialing','ringing','-'),
      ('answered','dialing','answered_unclassified','-'), ('human','dialing','human','-'),
      ('human_session','dialing','human','-'), ('machine','dialing','machine','-'),
      ('rang_out','awaiting_retry','ended','no_answer'), ('voicemail','awaiting_retry','ended','voicemail'),
      ('hung_up','eligible','ended','abandoned_pre_disclosure'), ('gate_broke','awaiting_retry','ended','consent_failed'),
      ('booked_answered','dialing','answered_unclassified','-'), ('booked_in_call','in_call','human','-'),
      ('refused','opted_out','ended','opt_out'), ('wrong_number','wrong_number','ended','wrong_number'),
      ('cancelled','cancelled','ended','cancelled'), ('in_call','in_call','human','-'),
      ('aborted','failed','ended','disconnected'), ('dropped','reconnecting','ended','disconnected'),
      ('dropped_late','scheduled','ended','disconnected'), ('resumed_ringing_on','dialing','answered_unclassified','-'),
      ('resumed','in_call','answered_unclassified','-')) v(shape, est, ast, outc) loop
    perform _oi.scene('f-' || r.shape, r.shape);
    x := (_oi.e('f-' || r.shape)).state || '/' || coalesce((_oi.a((_oi.f('f-' || r.shape)).att)).state, '-') || '/'
         || coalesce((_oi.a((_oi.f('f-' || r.shape)).att)).outcome_class, '-');
    perform _oi.ok('scene ' || r.shape, x = r.est || '/' || r.ast || '/' || r.outc, x);
    -- Give the call slot back: more scenes than the fleet has slots.
    update screening_v2.phone_call_attempts set lease_expires_at = _oi.ist(0, 10, 0) where lease_expires_at is not null
       and engagement_id in (select eng from _oi.fx);
  end loop;
  perform _oi.ok('a late drop waits as window_closed on one system slot',
    (_oi.e('f-dropped_late')).state_reason = 'window_closed' and _oi.live_booked('f-dropped_late') = 1);
  perform _oi.ok('the booked scene is dialled with a live booked call', _oi.live_booked('f-booked_answered') = 1);
  perform _oi.mk('f-free');
  perform _oi.ok('control: a free engagement can be dialled', _oi.admit('f-free', _oi.ist(1, 11, 0)) = 'ok',
                 _oi.admit('f-free', _oi.ist(1, 11, 0)));
end
$c$);

-- ═════════════════════════════════════════════════════════════════════
-- P1. Before consent.
-- ═════════════════════════════════════════════════════════════════════
-- Everything point 1 promises, for the opt-out r on p_tag. p_twin: another candidate with the same number and
-- a free engagement, which could be dialled before.
create function _oi.applied(p_label text, p_tag text, p_att uuid, r jsonb, p_at timestamptz, p_twin text)
returns void language plpgsql as $$
declare e screening_v2.phone_engagements := _oi.e(p_tag); a screening_v2.phone_call_attempts := _oi.a(p_att);
        f _oi.fx := _oi.f(p_tag); x text;
begin
  perform _oi.ok(p_label || ': the event is applied', r->>'status' = 'applied', r::text);
  perform _oi.ok(p_label || ': the engagement ends as opted out', e.state = 'opted_out' and e.terminal_at = p_at,
                 format('%s/%s terminal %s', e.state, e.state_reason, e.terminal_at));
  perform _oi.ok(p_label || ': the attempt ends with outcome opt_out',
                 a.state = 'ended' and a.outcome_class = 'opt_out' and a.ended_at = p_at,
                 format('%s/%s ended %s', a.state, a.outcome_class, a.ended_at));
  perform _oi.ok(p_label || ': the call slot is released', a.lease_token is null);
  perform _oi.ok(p_label || ': the number is listed once as candidate_opt_out/candidate',
                 _oi.listed(f.phone) = 'candidate_opt_out/candidate', _oi.listed(f.phone));
  perform _oi.ok(p_label || ': the list row names the candidate',
                 exists (select 1 from screening_v2.phone_suppressions where candidate_id = f.cand and created_at = p_at));
  perform _oi.ok(p_label || ': one audit row says the number was added', _oi.audits(f.phone) = 1, _oi.audits(f.phone)::text);
  perform _oi.ok(p_label || ': the audit holds no number',
                 not exists (select 1 from screening_v2.audit_events u where to_jsonb(u)::text like '%' || right(f.phone, 10) || '%'));
  perform _oi.ok(p_label || ': no live booked call is left', _oi.live_booked(p_tag) = 0, _oi.live_booked(p_tag)::text);
  perform _oi.ok(p_label || ': the ledger row is applied', exists (
                 select 1 from screening_v2.phone_call_events v where v.attempt_id = p_att and v.event_type = 'candidate.opt_out'
                    and v.applied and v.ignored_reason is null));
  x := _oi.admit(p_tag, _oi.ist(1, 11, 0));
  perform _oi.ok(p_label || ': this engagement cannot be dialled the next day', x in ('engagement_terminal', 'suppressed'), x);
  x := _oi.admit(p_twin, _oi.ist(1, 11, 0));
  perform _oi.ok(p_label || ': another candidate with the number cannot be dialled', x = 'suppressed', x);
  perform _oi.ok(p_label || ': the due read does not offer the number',
                 not exists (select 1 from screening_v2.list_phone_due(_oi.ist(1, 11, 0), 200, 60, (_oi.f(p_twin)).eng, false)));
end;
$$;

-- One scene, one opt-out, all of point 1.
create function _oi.p1(p_label text, p_shape text, p_bot text default null) returns void language plpgsql as $$
declare v uuid; t timestamptz; f _oi.fx; r jsonb;
begin
  v := _oi.scene('a', p_shape, p_bot);
  f := _oi.f('a');
  perform _oi.mk('twin', 'eligible', p_bot, f.phone);
  perform _oi.ok(p_label || ': control, the other candidate could be dialled before',
                 _oi.admit('twin', _oi.ist(1, 11, 0)) = 'ok', _oi.admit('twin', _oi.ist(1, 11, 0)));
  t := f.at + interval '4 seconds';
  r := _oi.oo(v, t);
  perform _oi.applied(p_label, 'a', v, r, t, 'twin');
end;
$$;

select _oi.crit('P1-A', 'answered, not classified', $c$ begin perform _oi.p1('answered', 'answered'); end $c$);
select _oi.crit('P1-B', 'answered by a person', $c$ begin perform _oi.p1('human', 'human'); end $c$);
select _oi.crit('P1-C', 'cold bot', $c$ begin perform _oi.p1('cold', 'human', 'cold'); end $c$);
select _oi.crit('P1-D', 'warm bot', $c$ begin perform _oi.p1('warm', 'human', 'warm'); end $c$);
select _oi.crit('P1-E', 'reactivation bot', $c$ begin perform _oi.p1('reactivation', 'human', 'reactivation'); end $c$);
select _oi.crit('P1-F', 'a session without consent is cancelled, not left running', $c$
begin
  perform _oi.p1('session', 'human_session');
  perform _oi.ok('the session is cancelled as candidate_opt_out', exists (
    select 1 from screening_v2.call_sessions where id = md5('oi:sess:a')::uuid and status = 'cancelled'
       and terminal_reason = 'candidate_opt_out' and ended_at is not null),
    (select status || '/' || coalesce(terminal_reason, '-') from screening_v2.call_sessions where id = md5('oi:sess:a')::uuid));
end $c$);
select _oi.crit('P1-G', 'with a booked call: the person''s own', $c$
begin
  perform _oi.p1('booked', 'booked_answered');
  perform _oi.ok('the booked call is cancelled, not deleted or missed',
    (select string_agg(status, ',') from screening_v2.phone_appointments where engagement_id = (_oi.f('a')).eng) = 'cancelled');
end $c$);

select _oi.crit('P1-H', 'with a booked call of every source and status', $c$
declare s text; st text; v uuid; r jsonb; k text;
begin
  foreach s in array array['hr_manual', 'candidate_whatsapp', 'candidate_voice', 'system_deferral'] loop
    foreach st in array array['scheduled', 'confirmed'] loop
      k := s || '-' || st;
      v := _oi.scene(k, 'booked_answered');
      update screening_v2.phone_appointments set source = s, status = st where engagement_id = (_oi.f(k)).eng;
      r := _oi.oo(v, (_oi.f(k)).at + interval '4 seconds');
      perform _oi.ok(k || ': applied and the booked call cancelled', r->>'status' = 'applied' and _oi.live_booked(k) = 0,
                     r::text || ' live ' || _oi.live_booked(k));
    end loop;
  end loop;
end $c$);

select _oi.crit('P1-I', 'other kinds of dial: re-dial, booked call, reconnect without consent', $c$
declare v uuid; r jsonb; t timestamptz;
begin
  perform _oi.scene('re', 'rang_out');
  perform _oi.via('screening_v2.apply_phone_event', null, 'day.rolled', _oi.ist(1, 9, 30), 'internal', (_oi.f('re')).eng);
  v := _oi.dial('re', _oi.ist(1, 11, 0));
  perform _oi.ok('control: this is a no_answer_retry', (_oi.a(v)).kind = 'no_answer_retry', (_oi.a(v)).kind);
  perform _oi.ev('re', 'call.answered', _oi.ist(1, 11, 0, 10));
  r := _oi.oo(v, _oi.ist(1, 11, 0, 14));
  perform _oi.ok('re-dial: applied and listed', r->>'status' = 'applied' and (_oi.e('re')).state = 'opted_out'
                 and _oi.listed((_oi.f('re')).phone) = 'candidate_opt_out/candidate', r::text);
  perform _oi.mk('sch');
  perform _oi.book('sch', _oi.ist(0, 12, 0), 'candidate_whatsapp', _oi.ist(0, 10, 0));
  v := _oi.dial('sch', _oi.ist(0, 12, 0));
  perform _oi.ok('control: this is a scheduled dial', (_oi.a(v)).kind = 'scheduled', (_oi.a(v)).kind);
  perform _oi.ev('sch', 'call.answered', _oi.ist(0, 12, 0, 10));
  r := _oi.oo(v, _oi.ist(0, 12, 0, 14));
  perform _oi.ok('booked dial: applied and listed', r->>'status' = 'applied' and (_oi.e('sch')).state = 'opted_out'
                 and _oi.listed((_oi.f('sch')).phone) = 'candidate_opt_out/candidate', r::text);
  perform _oi.ok('booked dial: the kept appointment stays fulfilled',
                 (select string_agg(status, ',') from screening_v2.phone_appointments where engagement_id = (_oi.f('sch')).eng) = 'fulfilled');
  -- A reconnect leg whose earlier session has gone: no consented conversation is behind it.
  perform _oi.scene('rc', 'dropped');
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'worker_crash', ended_at = _oi.ist(0, 11, 2) where id = md5('oi:sess:rc')::uuid;
  v := _oi.dial('rc', _oi.ist(0, 11, 5));
  perform _oi.ok('control: this is a reconnect', (_oi.a(v)).kind = 'reconnect', (_oi.a(v)).kind);
  perform _oi.ev('rc', 'call.answered', _oi.ist(0, 11, 5, 10));
  r := _oi.oo(v, _oi.ist(0, 11, 5, 14));
  perform _oi.ok('reconnect: applied and listed', r->>'status' = 'applied' and (_oi.e('rc')).state = 'opted_out'
                 and _oi.listed((_oi.f('rc')).phone) = 'candidate_opt_out/candidate', r::text);
end $c$);

select _oi.crit('P1-J', 'with the current epoch given, and with the engagement named as well', $c$
declare v uuid; r jsonb;
begin
  v := _oi.scene('ep', 'human');
  r := _oi.oo(v, (_oi.f('ep')).at + interval '4 seconds', 'internal', null, 0);
  perform _oi.ok('epoch 0 on an epoch 0 call: applied', r->>'status' = 'applied' and (_oi.e('ep')).state = 'opted_out', r::text);
  v := _oi.scene('en', 'human');
  r := _oi.oo(v, (_oi.f('en')).at + interval '4 seconds', 'internal', (_oi.f('en')).eng, 0, 'worker:opt-out:1');
  perform _oi.ok('own engagement named, own event id: applied', r->>'status' = 'applied' and (_oi.e('en')).state = 'opted_out', r::text);
  perform _oi.ok('own engagement named: listed', _oi.listed((_oi.f('en')).phone) = 'candidate_opt_out/candidate');
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- P2. After consent: the answer and every row are those of the 0252 body.
-- ═════════════════════════════════════════════════════════════════════
-- One event through p_fn, undone: the answer (without its random id), the call state and the ledgers.
create function _oi.trial(p_fn text, p_att uuid, p_type text, p_at timestamptz, p_src text default 'internal',
                          p_eng uuid default null, p_epoch integer default null)
returns jsonb language plpgsql as $$
declare v jsonb; r jsonb;
begin
  begin
    r := _oi.via(p_fn, p_att, p_type, p_at, p_src, p_eng, p_epoch);
    v := jsonb_build_object('ret', r - 'event_id', 'calls', _oi.calls(), 'ledger', _oi.ledger());
    raise exception using errcode = 'OI003', message = 'undo';
  exception
    when sqlstate 'OI003' then null;
    when others then v := jsonb_build_object('raised', sqlstate || ': ' || sqlerrm);
  end;
  return v;
end;
$$;
-- '' when both functions do the same, else where they differ.
create function _oi.diff(p_att uuid, p_type text, p_at timestamptz, p_src text default 'internal',
                         p_eng uuid default null, p_epoch integer default null)
returns text language plpgsql as $$
declare n jsonb; o jsonb;
begin
  n := _oi.trial('screening_v2.apply_phone_event', p_att, p_type, p_at, p_src, p_eng, p_epoch);
  o := _oi.trial('_oi.apply_0252', p_att, p_type, p_at, p_src, p_eng, p_epoch);
  if n = o then return ''; end if;
  return format('now %s | 0252 %s | differs in %s', coalesce(n->'ret', n), coalesce(o->'ret', o),
    (select string_agg(k, ',') from (
       select 'calls.' || k as k from jsonb_object_keys(o->'calls') k where n->'calls'->k is distinct from o->'calls'->k
       union all select 'ledger.' || k from jsonb_object_keys(o->'ledger') k where n->'ledger'->k is distinct from o->'ledger'->k) q));
end;
$$;

select _oi.crit('P2', 'after consent, and on a call that continues one: identical to the 0252 body', $c$
declare s text; src text; ep integer; f _oi.fx; d text; r jsonb; bad text; n integer;
begin
  foreach s in array array['in_call', 'dropped', 'resumed_ringing_on', 'resumed'] loop
    perform _oi.scene(s, s);
    f := _oi.f(s);
    bad := ''; n := 0;
    foreach src in array array['internal', 'livekit_webhook', 'provider_callback', 'provider_poll', 'reconciliation'] loop
      continue when s <> 'in_call' and src <> 'internal';
      foreach ep in array array[null, (_oi.e(s)).epoch] loop
        d := _oi.diff(f.att, 'candidate.opt_out', f.at + interval '20 seconds', src, null, ep);
        n := n + 1;
        if d <> '' then bad := bad || format('[%s epoch %s] %s ', src, ep, d); end if;
      end loop;
    end loop;
    perform _oi.ok(s || ': same as 0252', bad = '' and n >= 2, bad);
    r := _oi.oo(f.att, f.at + interval '20 seconds');
    perform _oi.ok(s || ': the event is applied', r->>'status' = 'applied', r::text);
    perform _oi.ok(s || ': opted out and listed once', (_oi.e(s)).state = 'opted_out'
                   and _oi.listed(f.phone) = 'candidate_opt_out/candidate' and _oi.audits(f.phone) = 1,
                   (_oi.e(s)).state || ' ' || _oi.listed(f.phone));
    perform _oi.ok(s || ': the session is cancelled as candidate_opt_out', exists (
                   select 1 from screening_v2.call_sessions where id = md5('oi:sess:' || s)::uuid
                      and status = 'cancelled' and terminal_reason = 'candidate_opt_out'));
  end loop;
  -- The window-closed drop with only the system's slot: applied since 0114, unchanged.
  perform _oi.scene('late', 'dropped_late');
  f := _oi.f('late');
  d := _oi.diff(f.att, 'candidate.opt_out', f.at + interval '20 seconds');
  perform _oi.ok('late drop on a system slot: same as 0252', d = '', d);
end $c$);

select _oi.crit('P2-B', 'after consent with a live booked call', $c$
declare f _oi.fx; d text;
begin
  perform _oi.scene('a', 'booked_in_call');
  f := _oi.f('a');
  perform _oi.ok('control: one live booked call', _oi.live_booked('a') = 1);
  d := _oi.diff(f.att, 'candidate.opt_out', f.at + interval '20 seconds');
  perform _oi.oo(f.att, f.at + interval '20 seconds');
  perform _oi.ok('opted out and listed', (_oi.e('a')).state = 'opted_out' and _oi.listed(f.phone) = 'candidate_opt_out/candidate');
  perform _oi.ok('nothing is dialled for it', _oi.admit('a', _oi.ist(1, 15, 0)) = 'engagement_terminal', _oi.admit('a', _oi.ist(1, 15, 0)));
  perform _oi.note(format('opt-out after consent with a live booked call: %s live booked call(s) left; against 0252: %s',
                          _oi.live_booked('a'), coalesce(nullif(d, ''), 'identical')));
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- P3. The event cannot be taken: the call state stays, the event is recorded as ignored, the number is listed.
-- ═════════════════════════════════════════════════════════════════════
create function _oi.kept(p_label text, p_tag text, p_att uuid, p_at timestamptz, p_reason text,
                         p_epoch integer default null, p_before text default 'none', p_eng uuid default null)
returns void language plpgsql as $$
declare f _oi.fx := _oi.f(p_tag); c jsonb := _oi.calls(); r jsonb; n bigint := _oi.nlist(); au bigint := _oi.audits(f.phone); o jsonb;
begin
  o := _oi.trial('_oi.apply_0252', p_att, 'candidate.opt_out', p_at, 'internal', p_eng, p_epoch);
  perform _oi.ok(p_label || ': control, 0252 ignored it as ' || p_reason,
                 o->'ret'->>'status' = 'ignored' and o->'ret'->>'ignored_reason' = p_reason, (o->'ret')::text);
  perform _oi.ok(p_label || ': control, the list says ' || p_before, _oi.listed(f.phone) = p_before, _oi.listed(f.phone));
  r := _oi.oo(p_att, p_at, 'internal', p_eng, p_epoch);
  perform _oi.ok(p_label || ': answered as ignored with the reason',
                 r->>'status' = 'ignored' and (r->>'applied')::boolean = false and r->>'ignored_reason' = p_reason, r::text);
  perform _oi.ok(p_label || ': no engagement, attempt, booked call or session moves', _oi.calls() = c,
                 (select string_agg(k, ',') from jsonb_object_keys(c) k where c->k is distinct from _oi.calls()->k));
  perform _oi.ok(p_label || ': the ledger row is not applied and has the reason', exists (
                 select 1 from screening_v2.phone_call_events v where v.id = (r->>'event_id')::uuid
                    and v.event_type = 'candidate.opt_out' and not v.applied and v.ignored_reason = p_reason and v.attempt_id = p_att));
  if p_before = 'none' then
    perform _oi.ok(p_label || ': the number is listed as candidate_opt_out/candidate',
                   _oi.listed(f.phone) = 'candidate_opt_out/candidate' and _oi.nlist() = n + 1, _oi.listed(f.phone));
    perform _oi.ok(p_label || ': one audit row', _oi.audits(f.phone) = au + 1, _oi.audits(f.phone)::text);
  else
    perform _oi.ok(p_label || ': the list keeps its one row', _oi.listed(f.phone) = p_before and _oi.nlist() = n, _oi.listed(f.phone));
  end if;
end;
$$;
create function _oi.p3(p_shape text, p_reason text, p_before text default 'none') returns void language plpgsql as $$
begin
  perform _oi.scene(p_shape, p_shape);
  perform _oi.kept(p_shape, p_shape, (_oi.f(p_shape)).att, (_oi.f(p_shape)).at + interval '4 seconds', p_reason, null, p_before);
end;
$$;

select _oi.crit('P3-A', 'the engagement is already closed', $c$
begin
  perform _oi.p3('cancelled', 'terminal');
  perform _oi.p3('aborted', 'terminal');
  perform _oi.p3('wrong_number', 'terminal', 'wrong_number/candidate');
  perform _oi.p3('refused', 'terminal', 'candidate_opt_out/candidate');
  -- Completed: written directly, as the scorer's path leaves it.
  perform _oi.scene('done', 'in_call');
  update screening_v2.phone_call_attempts set state = 'ended', outcome_class = 'completed', ended_at = _oi.ist(0, 11, 10) where id = (_oi.f('done')).att;
  update screening_v2.phone_engagements set state = 'completed', terminal_at = _oi.ist(0, 11, 10) where id = (_oi.f('done')).eng;
  perform _oi.kept('completed', 'done', (_oi.f('done')).att, _oi.ist(0, 11, 11), 'terminal');
end $c$);

select _oi.crit('P3-B', 'the event fits no state', $c$
begin
  perform _oi.p3('hung_up', 'unexpected_event');
  perform _oi.p3('gate_broke', 'unexpected_event');
end $c$);

select _oi.crit('P3-C', 'the person booked during the call, then said stop: not a window-closed wait', $c$
declare f _oi.fx;
begin
  perform _oi.scene('a', 'in_call');
  perform _oi.book('a', _oi.ist(1, 15, 0), 'candidate_voice', _oi.ist(0, 11, 1));
  f := _oi.f('a');
  perform _oi.ok('control: scheduled, not window_closed', (_oi.e('a')).state = 'scheduled'
                 and (_oi.e('a')).state_reason is distinct from 'window_closed', (_oi.e('a')).state || '/' || coalesce((_oi.e('a')).state_reason, '-'));
  perform _oi.kept('booked in the call', 'a', f.att, _oi.ist(0, 11, 2), 'unexpected_event');
  perform _oi.ok('the booked call is not dialled', _oi.admit('a', _oi.ist(1, 15, 0)) = 'suppressed', _oi.admit('a', _oi.ist(1, 15, 0)));
end $c$);

select _oi.crit('P3-D', 'the call has been replaced by a newer one', $c$
declare a1 uuid; a2 uuid;
begin
  -- Older attempt, same epoch, the newer one waiting for its next try.
  a1 := _oi.scene('old', 'hung_up');
  a2 := _oi.dial('old', _oi.ist(1, 11, 0));
  perform _oi.ev('old', 'call.no_answer', _oi.ist(1, 11, 0, 40));
  perform _oi.kept('older attempt', 'old', a1, _oi.ist(1, 11, 2), 'unexpected_event');
  -- Older attempt with an older epoch: the conversation went on in a newer call.
  a1 := (_oi.scene('ep', 'in_call'));
  perform _oi.ev('ep', 'sip.participant_left', _oi.ist(0, 11, 1));
  a2 := _oi.dial('ep', _oi.ist(0, 11, 5));
  perform _oi.ev('ep', 'call.answered', _oi.ist(0, 11, 5, 10));
  perform _oi.ev('ep', 'consent.resumed', _oi.ist(0, 11, 5, 12));
  perform _oi.kept('older epoch, from the attempt', 'ep', a1, _oi.ist(0, 11, 6), 'stale_epoch');
end $c$);

select _oi.crit('P3-E', 'the worker names the epoch from before consent on the same live call', $c$
begin
  perform _oi.scene('a', 'in_call');
  perform _oi.kept('epoch 0 on an epoch 1 call', 'a', (_oi.f('a')).att, _oi.ist(0, 11, 1), 'stale_epoch', 0);
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- P4. When the number does NOT go on the list. Nothing at all differs from the 0252 body then (P4-D and the
-- first half of P4-E are the two cases where it does go on the list; the reason stands above each).
-- ═════════════════════════════════════════════════════════════════════
create function _oi.no_list(p_label text, p_tag text, p_att uuid, p_at timestamptz, p_src text default 'internal',
                            p_eng uuid default null, p_epoch integer default null)
returns void language plpgsql as $$
declare c jsonb := _oi.calls(); n bigint := _oi.nlist(); au bigint; r jsonb; d text;
begin
  select count(*) into au from screening_v2.audit_events where action like 'phone%';
  d := _oi.diff(p_att, 'candidate.opt_out', p_at, p_src, p_eng, p_epoch);
  perform _oi.ok(p_label || ': same answer and rows as 0252', d = '', d);
  r := _oi.oo(p_att, p_at, p_src, p_eng, p_epoch);
  perform _oi.ok(p_label || ': not listed', _oi.listed((_oi.f(p_tag)).phone) = 'none' and _oi.nlist() = n,
                 _oi.listed((_oi.f(p_tag)).phone) || ' ' || r::text);
  perform _oi.ok(p_label || ': no audit row', (select count(*) from screening_v2.audit_events where action like 'phone%') = au);
  perform _oi.ok(p_label || ': the call state stays', _oi.calls() = c and r->>'status' is distinct from 'applied', r::text);
end;
$$;

select _oi.crit('P4-A', 'nobody answered that attempt', $c$
declare v uuid;
begin
  v := _oi.scene('adm', 'admitted');  perform _oi.no_list('admitted', 'adm', v, _oi.ist(0, 11, 0, 9));
  v := _oi.scene('rin', 'ringing');   perform _oi.no_list('ringing', 'rin', v, _oi.ist(0, 11, 0, 9));
  v := _oi.scene('out', 'rang_out');  perform _oi.no_list('rang out', 'out', v, _oi.ist(0, 11, 1));
  v := _oi.scene('bus', 'admitted');  perform _oi.ev('bus', 'call.busy', _oi.ist(0, 11, 0, 9));
  perform _oi.no_list('busy', 'bus', v, _oi.ist(0, 11, 1));
  v := _oi.scene('can', 'admitted');  perform _oi.ev('can', 'hr.cancelled', _oi.ist(0, 11, 0, 9));
  perform _oi.no_list('closed before the answer', 'can', v, _oi.ist(0, 11, 1));
  -- Answered the first time, not the second: the second attempt is the one that is asked about.
  perform _oi.scene('two', 'hung_up');
  v := _oi.dial('two', _oi.ist(1, 11, 0));
  perform _oi.no_list('answered yesterday, ringing today', 'two', v, _oi.ist(1, 11, 0, 9));
end $c$);

select _oi.crit('P4-B', 'a machine or voicemail answered', $c$
declare v uuid;
begin
  v := _oi.scene('mac', 'machine');    perform _oi.no_list('machine on the line', 'mac', v, _oi.ist(0, 11, 0, 20));
  v := _oi.scene('vm', 'voicemail');   perform _oi.no_list('voicemail, waiting', 'vm', v, _oi.ist(0, 11, 1));
  perform _oi.ok('control: the voicemail leg has an answer time', (_oi.a(v)).answered_at is not null);
  v := _oi.scene('vmc', 'voicemail');  perform _oi.via('screening_v2.apply_phone_event', null, 'hr.cancelled', _oi.ist(0, 11, 1), 'internal', (_oi.f('vmc')).eng);
  perform _oi.ok('control: closed', (_oi.e('vmc')).state = 'cancelled');
  perform _oi.no_list('voicemail, then closed', 'vmc', v, _oi.ist(0, 11, 2));
end $c$);

select _oi.crit('P4-C', 'the event does not come from our own worker', $c$
declare v uuid; s text; sh text; k text;
begin
  foreach s in array array['livekit_webhook', 'provider_callback', 'provider_poll', 'reconciliation'] loop
    foreach sh in array array['answered', 'human', 'cancelled', 'hung_up'] loop
      k := s || '-' || sh;
      v := _oi.scene(k, sh);
      perform _oi.no_list(k, k, v, (_oi.f(k)).at + interval '4 seconds', s);
      update screening_v2.phone_call_attempts set lease_expires_at = _oi.ist(0, 10, 0) where id = v and lease_token is not null;
    end loop;
  end loop;
end $c$);

-- Decided on purpose: the attempt says who was on the line, so its engagement is opted out and an engagement id named with it is ignored, as before 0254.
select _oi.crit('P4-D', 'the attempt decides: another engagement named with it is not touched', $c$
declare v uuid; sh text; r jsonb; t timestamptz; o _oi.fx; c jsonb;
begin
  perform _oi.mk('other');
  o := _oi.f('other'); c := _oi.calls('other');
  v := _oi.scene('hum', 'human');
  perform _oi.mk('tw', 'eligible', null, (_oi.f('hum')).phone);
  t := (_oi.f('hum')).at + interval '4 seconds';
  r := _oi.oo(v, t, 'internal', o.eng);
  perform _oi.applied('human', 'hum', v, r, t, 'tw');
  perform _oi.ok('human: the event is recorded on the attempt''s own engagement',
                 (select engagement_id from screening_v2.phone_call_events where id = (r->>'event_id')::uuid) = (_oi.f('hum')).eng);
  foreach sh in array array['cancelled', 'hung_up'] loop
    v := _oi.scene(sh, sh);
    perform _oi.kept(sh, sh, v, (_oi.f(sh)).at + interval '4 seconds',
                     case sh when 'cancelled' then 'terminal' else 'unexpected_event' end, null, 'none', o.eng);
  end loop;
  perform _oi.ok('the named engagement is as it was, its number not listed, and it can be dialled',
                 _oi.calls('other') = c and _oi.listed(o.phone) = 'none' and _oi.admit('other', _oi.ist(1, 11, 0)) = 'ok',
                 _oi.listed(o.phone) || ' ' || _oi.admit('other', _oi.ist(1, 11, 0)));
end $c$);

-- Decided on purpose: before consent the person was on the line and said stop, so a refusal over the epoch would lose the request; only an ignored event keeps the limit.
select _oi.crit('P4-E', 'an epoch newer than the engagement''s: applied before consent, never listed by an ignored event', $c$
declare v uuid; sh text; r jsonb; t timestamptz; x record;
begin
  -- The person is on the line: the request is taken whatever epoch the worker names.
  for x in select * from (values ('ans', 'answered', 1), ('hum', 'human', 1), ('big', 'human', 99)) q(tag, shape, ep) loop
    v := _oi.scene(x.tag, x.shape);
    perform _oi.mk('tw-' || x.tag, 'eligible', null, (_oi.f(x.tag)).phone);
    t := (_oi.f(x.tag)).at + interval '4 seconds';
    r := _oi.oo(v, t, 'internal', null, x.ep);
    perform _oi.applied(format('%s, epoch %s on 0', x.shape, x.ep), x.tag, v, r, t, 'tw-' || x.tag);
  end loop;
  foreach sh in array array['cancelled', 'hung_up'] loop
    v := _oi.scene(sh, sh);
    perform _oi.no_list(sh || ', epoch 1 on 0', sh, v, (_oi.f(sh)).at + interval '4 seconds', 'internal', null, 1);
  end loop;
end $c$);

select _oi.crit('P4-F', 'no attempt is named, or one that does not exist', $c$
declare sh text;
begin
  foreach sh in array array['human', 'cancelled', 'hung_up'] loop
    perform _oi.scene(sh, sh);
    perform _oi.no_list(sh || ', engagement only', sh, null, (_oi.f(sh)).at + interval '4 seconds', 'internal', (_oi.f(sh)).eng);
    perform _oi.no_list(sh || ', unknown attempt', sh, md5('oi:nowhere:' || sh)::uuid, (_oi.f(sh)).at + interval '5 seconds', 'internal', (_oi.f(sh)).eng);
  end loop;
  perform _oi.no_list('nothing named', 'human', null, _oi.ist(0, 11, 1));
end $c$);

select _oi.crit('P4-G', 'after consent an epoch newer than the engagement''s', $c$
declare v uuid;
begin
  v := _oi.scene('a', 'in_call');
  perform _oi.note(format('opt-out in a consented call with epoch 9 on epoch 1: %s, against 0252: %s',
    (_oi.trial('screening_v2.apply_phone_event', v, 'candidate.opt_out', _oi.ist(0, 11, 1), 'internal', null, 9))->'ret',
    coalesce(nullif(_oi.diff(v, 'candidate.opt_out', _oi.ist(0, 11, 1), 'internal', null, 9), ''), 'identical')));
  perform _oi.ok('same as 0252 (point 2)', _oi.diff(v, 'candidate.opt_out', _oi.ist(0, 11, 1), 'internal', null, 9) = '');
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- P5. The one later wish that wins over an ignored opt-out: a live call of this engagement that the
-- candidate booked (voice or WhatsApp) after the named call had ENDED. The same for every ignored reason.
-- ═════════════════════════════════════════════════════════════════════
-- A drop after the window closed, then a booking that replaces the system's slot (p_src; null: no booking).
create function _oi.late_booked(p_tag text, p_src text) returns uuid language plpgsql as $$
declare v uuid; ver integer;
begin
  v := _oi.scene(p_tag, 'dropped_late');
  if p_src is not null then
    select version into ver from screening_v2.phone_appointments
     where engagement_id = (_oi.f(p_tag)).eng and status in ('scheduled', 'confirmed');
    perform _oi.book(p_tag, _oi.ist(1, 15, 0), p_src, _oi.ist(0, 23, 31), ver);
  end if;
  return v;
end;
$$;

select _oi.crit('P5-A', 'a window-closed wait with a live call the person booked', $c$
declare v uuid; s text;
begin
  foreach s in array array['candidate_voice', 'candidate_whatsapp'] loop
    v := _oi.late_booked(s, s);
    perform _oi.ok(s || ': control, scheduled as window_closed on one live call',
                   (_oi.e(s)).state = 'scheduled' and (_oi.e(s)).state_reason = 'window_closed' and _oi.live_booked(s) = 1);
    perform _oi.no_list(s, s, v, _oi.ist(0, 23, 32));
    perform _oi.ok(s || ': the booked call can still be dialled', _oi.admit(s, _oi.ist(1, 15, 0)) = 'ok', _oi.admit(s, _oi.ist(1, 15, 0)));
  end loop;
end $c$);

select _oi.crit('P5-B', 'a window-closed wait on the system''s slot, or on a call that is not live any more', $c$
declare v uuid; r jsonb;
begin
  v := _oi.late_booked('sys', null);
  r := _oi.oo(v, _oi.ist(0, 23, 32));
  perform _oi.ok('system slot: applied, listed, slot cancelled', r->>'status' = 'applied' and _oi.live_booked('sys') = 0
                 and _oi.listed((_oi.f('sys')).phone) = 'candidate_opt_out/candidate', r::text);
  v := _oi.late_booked('gone', 'candidate_whatsapp');
  update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test' where engagement_id = (_oi.f('gone')).eng
     and status in ('scheduled', 'confirmed');
  r := _oi.oo(v, _oi.ist(0, 23, 32));
  perform _oi.ok('the booked call was cancelled: listed', _oi.listed((_oi.f('gone')).phone) = 'candidate_opt_out/candidate', r::text);
end $c$);

select _oi.crit('P5-C', 'a window-closed wait and a call booked by the recruiter: not the person''s wish', $c$
declare v uuid; r jsonb;
begin
  v := _oi.late_booked('hr', 'hr_manual');
  r := _oi.oo(v, _oi.ist(0, 23, 32));
  perform _oi.ok('it is recorded as ignored', r->>'status' = 'ignored', r::text);
  perform _oi.ok('the number is listed', _oi.listed((_oi.f('hr')).phone) = 'candidate_opt_out/candidate', _oi.listed((_oi.f('hr')).phone));
end $c$);

-- A replaced call: attempt 1 answered on D 11:00 and hung up, attempt 2 rang out on D+1 11:00; then (p_src)
-- a live call. p_when: the instant it was booked.
create function _oi.replaced(p_tag text, p_src text, p_when timestamptz) returns uuid language plpgsql as $$
declare v uuid;
begin
  v := _oi.scene(p_tag, 'hung_up');
  perform _oi.dial(p_tag, _oi.ist(1, 11, 0));
  perform _oi.ev(p_tag, 'call.no_answer', _oi.ist(1, 11, 0, 40));
  if p_src is not null then
    perform _oi.book(p_tag, _oi.ist(1, 18, 0), p_src, _oi.ist(1, 11, 5));
    update screening_v2.phone_appointments set created_at = p_when, updated_at = p_when where engagement_id = (_oi.f(p_tag)).eng;
  end if;
  return v;
end;
$$;

select _oi.crit('P5-D', 'a replaced call, and a live call booked after that call had ended', $c$
declare v uuid; s text;
begin
  foreach s in array array['candidate_voice', 'candidate_whatsapp'] loop
    v := _oi.replaced(s, s, _oi.ist(1, 11, 5));
    perform _oi.no_list(s, s, v, _oi.ist(1, 11, 6));
    perform _oi.ok(s || ': the booked call can still be dialled', _oi.admit(s, _oi.ist(1, 18, 0)) = 'ok', _oi.admit(s, _oi.ist(1, 18, 0)));
  end loop;
  -- The same through an older epoch: the conversation went on in a newer call, which was dropped too.
  v := _oi.scene('ep', 'in_call');
  perform _oi.ev('ep', 'sip.participant_left', _oi.ist(0, 11, 1));
  perform _oi.dial('ep', _oi.ist(0, 11, 5));
  perform _oi.ev('ep', 'call.answered', _oi.ist(0, 11, 5, 10));
  perform _oi.ev('ep', 'consent.resumed', _oi.ist(0, 11, 5, 12));
  perform _oi.ev('ep', 'sip.participant_left', _oi.ist(0, 11, 8));
  perform _oi.book('ep', _oi.ist(1, 18, 0), 'candidate_whatsapp', _oi.ist(0, 11, 9));
  perform _oi.no_list('older epoch', 'ep', v, _oi.ist(0, 11, 10));
end $c$);

select _oi.crit('P5-E', 'a replaced call: what does not count as a later wish', $c$
declare v uuid; r jsonb;
begin
  v := _oi.replaced('sys', 'system_deferral', _oi.ist(1, 11, 5));
  perform _oi.kept('a system slot', 'sys', v, _oi.ist(1, 11, 6), 'unexpected_event');
  v := _oi.replaced('bef', 'candidate_whatsapp', _oi.ist(0, 10, 0));
  perform _oi.kept('booked before the answer', 'bef', v, _oi.ist(1, 11, 6), 'unexpected_event');
  v := _oi.replaced('mid', 'candidate_whatsapp', _oi.ist(0, 11, 0, 5));
  perform _oi.kept('booked while it was ringing', 'mid', v, _oi.ist(1, 11, 6), 'unexpected_event');
  v := _oi.replaced('can', 'candidate_whatsapp', _oi.ist(1, 11, 5));
  update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test' where engagement_id = (_oi.f('can')).eng;
  perform _oi.kept('booked after, not live any more', 'can', v, _oi.ist(1, 11, 6), 'unexpected_event');
  v := _oi.replaced('hr', 'hr_manual', _oi.ist(1, 11, 5));
  perform _oi.kept('booked after by the recruiter', 'hr', v, _oi.ist(1, 11, 6), 'unexpected_event');
  -- Answered 11:00:10, ended 11:00:40.
  v := _oi.replaced('in', 'candidate_whatsapp', _oi.ist(0, 11, 0, 25));
  perform _oi.kept('booked during that call', 'in', v, _oi.ist(1, 11, 6), 'unexpected_event');
  v := _oi.replaced('eq', 'candidate_whatsapp', _oi.ist(0, 11, 0, 40));
  perform _oi.kept('booked at the instant it ended', 'eq', v, _oi.ist(1, 11, 6), 'unexpected_event');
end $c$);

-- Decided on purpose: not listed although no newer call replaced this one, because the candidate booked after it had ended, which is the later wish.
select _oi.crit('P5-F', 'the newest call, hung up before consent, then a call the person booked', $c$
declare v uuid; s text;
begin
  foreach s in array array['candidate_voice', 'candidate_whatsapp'] loop
    v := _oi.scene(s, 'hung_up');
    perform _oi.book(s, _oi.ist(1, 15, 0), s, _oi.ist(0, 11, 3));
    perform _oi.ok(s || ': control, scheduled, not window_closed', (_oi.e(s)).state = 'scheduled'
                   and (_oi.e(s)).state_reason is distinct from 'window_closed', coalesce((_oi.e(s)).state_reason, '-'));
    perform _oi.no_list(s, s, v, _oi.ist(0, 11, 4));
    perform _oi.ok(s || ': the booked call can still be dialled', _oi.admit(s, _oi.ist(1, 15, 0)) = 'ok', _oi.admit(s, _oi.ist(1, 15, 0)));
  end loop;
  v := _oi.scene('hr', 'hung_up');
  perform _oi.book('hr', _oi.ist(1, 15, 0), 'hr_manual', _oi.ist(0, 11, 3));
  perform _oi.kept('booked by the recruiter', 'hr', v, _oi.ist(0, 11, 4), 'unexpected_event');
end $c$);

select _oi.crit('P5-G', 'window-closed wait on a call booked BEFORE the conversation', $c$
declare v uuid; r jsonb;
begin
  v := _oi.scene('a', 'booked_in_call');
  perform _oi.ev('a', 'sip.participant_left', _oi.ist(0, 23, 30));
  perform _oi.ok('control: window_closed on the old booking', (_oi.e('a')).state_reason = 'window_closed' and _oi.live_booked('a') = 1);
  r := _oi.oo(v, _oi.ist(0, 23, 31));
  perform _oi.ok('the booking is older than the wish to stop: the number is listed', _oi.listed((_oi.f('a')).phone) = 'candidate_opt_out/candidate',
                 r::text || ' list ' || _oi.listed((_oi.f('a')).phone));
  perform _oi.ok('and that call is not dialled', _oi.admit('a', _oi.ist(1, 15, 0)) <> 'ok', _oi.admit('a', _oi.ist(1, 15, 0)));
end $c$);

select _oi.crit('P5-H', 'booked in the same call, before the stop; that call has ended since', $c$
declare v uuid;
begin
  -- Booked at 11:01 while talking, the call ended at 11:02, the stop arrives after that.
  v := _oi.scene('a', 'in_call');
  perform _oi.book('a', _oi.ist(1, 15, 0), 'candidate_voice', _oi.ist(0, 11, 1));
  update screening_v2.phone_call_attempts set state = 'ended', outcome_class = 'disconnected', ended_at = _oi.ist(0, 11, 2) where id = v;
  perform _oi.kept('booked in the call', 'a', v, _oi.ist(0, 11, 3), 'unexpected_event');
  perform _oi.ok('and that call is not dialled', _oi.admit('a', _oi.ist(1, 15, 0)) = 'suppressed', _oi.admit('a', _oi.ist(1, 15, 0)));
  -- The same in a window-closed wait: booked at 23:29, dropped at 23:30.
  v := _oi.late_booked('w', 'candidate_voice');
  update screening_v2.phone_appointments set created_at = _oi.ist(0, 23, 29) where engagement_id = (_oi.f('w')).eng and status in ('scheduled', 'confirmed');
  perform _oi.ok('control: window_closed on one live call', (_oi.e('w')).state_reason = 'window_closed' and _oi.live_booked('w') = 1);
  perform _oi.kept('booked in the call, window closed', 'w', v, _oi.ist(0, 23, 32), 'unexpected_event');
end $c$);

select _oi.crit('P5-I', 'booked in a call that has not ended', $c$
declare v uuid; x record;
begin
  for x in select * from (values ('v', 'candidate_voice', null::integer, 'unexpected_event'),
                                 ('w', 'candidate_whatsapp', null, 'unexpected_event'),
                                 ('o', 'candidate_voice', 0, 'stale_epoch')) q(tag, src, ep, reason) loop
    v := _oi.scene(x.tag, 'in_call');
    perform _oi.book(x.tag, _oi.ist(1, 15, 0), x.src, _oi.ist(0, 11, 1));
    perform _oi.ok(x.tag || ': control, answered, not ended, one live booked call', (_oi.a(v)).answered_at is not null
                   and (_oi.a(v)).ended_at is null and _oi.live_booked(x.tag) = 1, to_jsonb(_oi.a(v))->>'state');
    perform _oi.kept(format('%s, %s', x.src, x.reason), x.tag, v, _oi.ist(0, 11, 2), x.reason, x.ep);
    perform _oi.ok(x.tag || ': the booked call is not dialled', _oi.admit(x.tag, _oi.ist(1, 15, 0)) = 'suppressed', _oi.admit(x.tag, _oi.ist(1, 15, 0)));
  end loop;
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- P6. The same event twice.
-- ═════════════════════════════════════════════════════════════════════
create function _oi.twice(p_label text, p_tag text, p_att uuid, p_at timestamptz, p_status text, p_id text default null)
returns void language plpgsql as $$
declare r1 jsonb; r2 jsonb; r3 jsonb; c jsonb; l jsonb; f _oi.fx := _oi.f(p_tag);
begin
  r1 := _oi.oo(p_att, p_at, 'internal', null, null, p_id);
  c := _oi.calls(); l := _oi.ledger();
  r2 := _oi.oo(p_att, p_at, 'internal', null, null, p_id);
  r3 := _oi.oo(p_att, p_at + interval '2 days', 'internal', null, null, p_id);
  perform _oi.ok(p_label || ': the first is ' || p_status, r1->>'status' = p_status and (r1->>'duplicate')::boolean = false, r1::text);
  perform _oi.ok(p_label || ': the same answer again, as a duplicate',
                 r2->>'status' = p_status and (r2->>'duplicate')::boolean and r2->>'event_id' = r1->>'event_id'
                 and r2->>'ignored_reason' is not distinct from r1->>'ignored_reason', r2::text);
  perform _oi.ok(p_label || ': and two days later', r3 = r2, r3::text);
  perform _oi.ok(p_label || ': not one row changed or added', _oi.calls() = c and _oi.ledger() = l);
  perform _oi.ok(p_label || ': one list row, one audit row', _oi.listed(f.phone) = 'candidate_opt_out/candidate' and _oi.audits(f.phone) = 1,
                 _oi.listed(f.phone) || ' ' || _oi.audits(f.phone));
end;
$$;

select _oi.crit('P6', 'the same event twice', $c$
declare v uuid; r jsonb; f _oi.fx;
begin
  v := _oi.scene('hum', 'human');      perform _oi.twice('before consent', 'hum', v, _oi.ist(0, 11, 0, 30), 'applied');
  v := _oi.scene('own', 'human');      perform _oi.twice('before consent, own event id', 'own', v, _oi.ist(0, 11, 0, 30), 'applied', 'worker:opt-out:7');
  v := _oi.scene('can', 'cancelled');  perform _oi.twice('already closed', 'can', v, _oi.ist(0, 11, 0, 30), 'ignored');
  v := _oi.scene('hup', 'hung_up');    perform _oi.twice('fits no state', 'hup', v, _oi.ist(0, 11, 1), 'ignored');
  v := _oi.scene('inc', 'in_call');    perform _oi.twice('after consent', 'inc', v, _oi.ist(0, 11, 1), 'applied');
  -- A re-send with another event id (the epoch is part of the made id): the state has moved, one row stays.
  v := _oi.scene('two', 'human'); f := _oi.f('two');
  perform _oi.oo(v, _oi.ist(0, 11, 0, 30));
  r := _oi.oo(v, _oi.ist(0, 11, 0, 31), 'internal', null, 0);
  perform _oi.ok('another id after the state moved: ignored as terminal, one list row',
                 r->>'ignored_reason' = 'terminal' and _oi.listed(f.phone) = 'candidate_opt_out/candidate', r::text);
  perform _oi.ok('another id after the state moved: the number was added once, so the audit says so once', _oi.audits(f.phone) = 1,
                 _oi.audits(f.phone)::text);
  -- The opt-out that overtakes the answer: refused first (nobody had answered), then sent again.
  v := _oi.scene('fast', 'ringing'); f := _oi.f('fast');
  perform _oi.oo(v, _oi.ist(0, 11, 0, 9));
  perform _oi.ev('fast', 'call.answered', _oi.ist(0, 11, 0, 10));
  r := _oi.oo(v, _oi.ist(0, 11, 0, 11));
  perform _oi.ok('sent before the answer and again after it, same id: a duplicate, still ignored, now listed',
                 r->>'status' = 'ignored' and (r->>'duplicate')::boolean and _oi.listed(f.phone) = 'candidate_opt_out/candidate'
                 and _oi.audits(f.phone) = 1, r::text || ' ' || _oi.listed(f.phone));
  r := _oi.oo(v, _oi.ist(0, 11, 0, 12), 'internal', null, 0);
  perform _oi.ok('and with another id: applied, still one list row', r->>'status' = 'applied'
                 and _oi.listed(f.phone) = 'candidate_opt_out/candidate', r::text);
  -- The same re-send after the call ended and the person booked: the later wish wins here too.
  v := _oi.scene('late', 'ringing'); f := _oi.f('late');
  perform _oi.oo(v, _oi.ist(0, 11, 0, 9));
  perform _oi.ev('late', 'call.answered', _oi.ist(0, 11, 0, 10));
  perform _oi.ev('late', 'sip.participant_left', _oi.ist(0, 11, 0, 40));
  perform _oi.book('late', _oi.ist(1, 15, 0), 'candidate_whatsapp', _oi.ist(0, 11, 3));
  r := _oi.oo(v, _oi.ist(0, 11, 4));
  perform _oi.ok('re-sent after the call ended and a later booking: a duplicate, not listed',
                 (r->>'duplicate')::boolean and _oi.listed(f.phone) = 'none', r::text || ' ' || _oi.listed(f.phone));
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- P7. Every other event, over every scene: the answer and all rows are those of the 0252 body.
-- ═════════════════════════════════════════════════════════════════════
create function _oi.grid(p_shape text, p_limit integer) returns void language plpgsql as $$
declare
  f _oi.fx; ev text; src text; ep integer; d text; bad text := ''; n integer := 0; nbad integer := 0; napp integer := 0; n0 integer := 0;
  evs constant text[] := array[
    'sip.participant_joined','call.answered','classify.human','classify.machine','sip.originate_rejected_busy',
    'sip.originate_timeout','sip.originate_rejected_transport','disclosure.refused','disclosure.delivered',
    'candidate.wrong_number','consent.resumed','sip.participant_left','sip.connection_aborted','callback.deferred_in_call',
    'candidate.deferred_pre_disclosure','assessment.completed','assessment.aborted','candidate.not_interested','day.rolled',
    'retry.same_day_due','prereq.satisfied','consent.failed','hr.cancelled','emergency.stop','ashby.stage_left','prereq.lost',
    'call.no_answer','call.busy','call.failed','candidate.opt_out_maybe','candidate.optout'];
begin
  perform _oi.rules(p_limit);
  perform _oi.scene('g', p_shape);
  f := _oi.f('g');
  foreach ev in array evs loop
    -- From our worker without an epoch, with the current one, an older and a newer one; from the others without.
    foreach ep in array array[null, (_oi.e('g')).epoch, (_oi.e('g')).epoch - 1, (_oi.e('g')).epoch + 5] loop
      continue when f.att is null and ep is not null;
      d := _oi.diff(f.att, ev, f.at + interval '3 seconds', 'internal', f.eng, ep);
      n := n + 1;
      if d <> '' then nbad := nbad + 1; if nbad <= 3 then bad := bad || format('[%s internal epoch %s] %s ', ev, ep, d); end if; end if;
    end loop;
    foreach src in array array['livekit_webhook', 'reconciliation', 'provider_poll'] loop
      d := _oi.diff(f.att, ev, f.at + interval '3 seconds', src, f.eng);
      n := n + 1;
      if d <> '' then nbad := nbad + 1; if nbad <= 3 then bad := bad || format('[%s %s] %s ', ev, src, d); end if; end if;
    end loop;
    -- By engagement alone, as the sweeps post.
    d := _oi.diff(null, ev, f.at + interval '6 hours', 'internal', f.eng);
    n := n + 1;
    if d <> '' then nbad := nbad + 1; if nbad <= 3 then bad := bad || format('[%s by engagement] %s ', ev, d); end if; end if;
    if (_oi.trial('_oi.apply_0252', f.att, ev, f.at + interval '3 seconds', 'internal', f.eng))->'ret'->>'status' = 'applied' then napp := napp + 1; end if;
  end loop;
  perform _oi.ok(p_shape || ': all events as 0252, reject limit ' || p_limit, nbad = 0, nbad || ' of ' || n || ' differ: ' || bad);
  perform _oi.note(format('table %s, reject limit %s: %s cases compared, %s of 31 event types apply here', p_shape, p_limit, n, napp));
end;
$$;

select _oi.crit('P7-' || s, 'table of other events: ' || s, format($c$ begin perform _oi.grid(%L, 2); end $c$, s))
  from unnest(array['pending','waiting','admitted','ringing','answered','human','human_session','machine','rang_out','voicemail',
                    'hung_up','gate_broke','booked_answered','booked_in_call','cancelled','in_call','dropped','dropped_late',
                    'resumed_ringing_on','resumed']) with ordinality x(s, o) order by o;
select _oi.crit('P7-off-' || s, 'the same with the rejection rule off: ' || s, format($c$ begin perform _oi.grid(%L, 0); end $c$, s))
  from unnest(array['admitted','answered','in_call']) with ordinality x(s, o) order by o;

select _oi.crit('P7-args', 'malformed calls answer as before', $c$
declare v uuid; q text; a jsonb; b jsonb; k text;
begin
  v := _oi.scene('a', 'human');
  foreach q in array array[
      format('(null, %L, %L::uuid)', 'candidate.opt_out', v), format('(%L, %L, %L::uuid)', 'worker', 'candidate.opt_out', v),
      format('(%L, null, %L::uuid)', 'internal', v), format('(%L, %L, %L::uuid)', 'internal', 'Candidate.Opt_Out', v),
      format('(%L, %L, %L::uuid)', 'livekit_webhook', 'candidate.opt_out', v),
      format('(%L, %L, %L::uuid, null, %L)', 'internal', 'candidate.opt_out', v, 'bad id !')] loop
    execute 'select screening_v2.apply_phone_event' || q into a;
    execute 'select _oi.apply_0252' || q into b;
    perform _oi.ok('refused as before ' || q, a = b and a->>'status' not in ('applied', 'ignored'), a::text || ' ' || b::text);
  end loop;
  perform _oi.ok('and nothing is listed', _oi.listed((_oi.f('a')).phone) = 'none' and (_oi.e('a')).state = 'dialing');
  -- Unsanitized metadata is dropped, the opt-out is not.
  a := screening_v2.apply_phone_event('internal', 'candidate.opt_out', v, null, null, null, '{"raw": {"number": "x"}}'::jsonb, _oi.ist(0, 11, 1));
  perform _oi.ok('bad metadata does not lose the opt-out', a->>'status' = 'applied'
                 and _oi.listed((_oi.f('a')).phone) = 'candidate_opt_out/candidate', a::text);
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- P8. Never a rejection, never a hang-up in the limits.
-- ═════════════════════════════════════════════════════════════════════
select _oi.crit('P8', 'the limits that close a screening', $c$
declare v uuid; r jsonb; n integer; i integer;
begin
  -- A first rejection, then an opt-out within the talk threshold: it must not be the second one.
  perform _oi.mk('rej');
  v := _oi.dial('rej', _oi.ist(0, 11, 0));
  perform _oi.ev('rej', 'call.answered', _oi.ist(0, 11, 0, 10));
  perform _oi.ev('rej', 'sip.participant_left', _oi.ist(0, 11, 0, 14));
  perform _oi.ok('control: the early hang-up is a rejection', (_oi.a(v)).rejection = 'early_hangup', (_oi.a(v)).rejection);
  v := _oi.dial('rej', _oi.ist(1, 11, 0));
  perform _oi.ev('rej', 'call.answered', _oi.ist(1, 11, 0, 10));
  perform _oi.ok('control: a second early hang-up would close it as rejected_twice',
    (select x->>'state_reason' from jsonb_array_elements(_oi.trial('screening_v2.apply_phone_event', v, 'sip.participant_left',
       _oi.ist(1, 11, 0, 12), 'livekit_webhook')->'calls'->'eng') x where x->>'id' = (_oi.f('rej')).eng::text) = 'rejected_twice');
  r := _oi.oo(v, _oi.ist(1, 11, 0, 12));
  perform _oi.ok('opt-out within the threshold: opted out, not rejected_twice', (_oi.e('rej')).state = 'opted_out'
                 and (_oi.e('rej')).state_reason is distinct from 'rejected_twice', (_oi.e('rej')).state || '/' || (_oi.e('rej')).state_reason);
  perform _oi.ok('opt-out within the threshold: the attempt has no rejection mark', (_oi.a(v)).rejection is null, (_oi.a(v)).rejection);
  -- The person hangs up after saying it.
  r := _oi.via('screening_v2.apply_phone_event', v, 'sip.participant_left', _oi.ist(1, 11, 0, 13), 'livekit_webhook');
  perform _oi.ok('the hang-up after it is ignored and marks nothing', r->>'ignored_reason' = 'terminal'
                 and (_oi.a(v)).rejection is null and (_oi.a(v)).outcome_class = 'opt_out', r::text);
  -- The last hang-up the 0195 limit allows, then an opt-out.
  perform _oi.rules(0);
  n := screening_v2.phone_max_pre_consent_hangups();
  perform _oi.ok('control: the hang-up limit is on', n >= 2, n::text);
  perform _oi.mk('cap');
  for i in 1 .. n loop
    v := _oi.dial('cap', _oi.ist(i, 11, 0));
    perform _oi.ev('cap', 'call.answered', _oi.ist(i, 11, 0, 10));
    exit when i = n;
    perform _oi.ev('cap', 'sip.participant_left', _oi.ist(i, 11, 1));
  end loop;
  r := _oi.oo(v, _oi.ist(n, 11, 0, 12));
  perform _oi.ok('opt-out at the hang-up limit: opted out, not pre_consent_hangup_limit', (_oi.e('cap')).state = 'opted_out'
                 and (_oi.e('cap')).state_reason is distinct from 'pre_consent_hangup_limit', (_oi.e('cap')).state || '/' || (_oi.e('cap')).state_reason);
  perform _oi.ok('no budget is charged', (_oi.e('cap')).no_answer_attempts = 0 and (_oi.e('cap')).provider_failures = 0 and (_oi.e('cap')).reconnects_used = 0);
  -- An opt-out that cannot be applied marks nothing either.
  perform _oi.rules(2);
  v := _oi.scene('late', 'cancelled');
  perform _oi.oo(v, (_oi.f('late')).at + interval '1 second');
  perform _oi.ok('ignored opt-out: no rejection mark', (_oi.a(v)).rejection is null);
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- X. Combinations.
-- ═════════════════════════════════════════════════════════════════════
select _oi.crit('X1', 'two engagements with one number, a call in progress on the other', $c$
declare a uuid; b uuid; c jsonb; r jsonb; n text := _oi.num(900);
begin
  a := _oi.scene('a', 'human', 'cold', n);
  perform _oi.mk('b', 'eligible', 'warm', n);
  update screening_v2.phone_call_attempts set lease_expires_at = _oi.ist(0, 11, 1) where id = a;
  b := _oi.dial('b', _oi.ist(1, 11, 0));
  perform _oi.ev('b', 'call.answered', _oi.ist(1, 11, 0, 10));
  perform _oi.session('b', true);
  perform _oi.ev('b', 'disclosure.delivered', _oi.ist(1, 11, 0, 20));
  c := _oi.calls('b');
  r := _oi.oo(a, _oi.ist(1, 11, 0, 30));
  perform _oi.ok('the first is applied', r->>'status' = 'applied' and (_oi.e('a')).state = 'opted_out', r::text);
  perform _oi.ok('the call in progress on the other engagement is not touched', _oi.calls('b') = c);
  perform _oi.ev('b', 'sip.participant_left', _oi.ist(1, 11, 2));
  perform _oi.ok('once it drops, the number is not dialled again', _oi.admit('b', _oi.ist(1, 11, 5)) = 'suppressed', _oi.admit('b', _oi.ist(1, 11, 5)));
  r := _oi.oo(b, _oi.ist(1, 11, 6));
  perform _oi.ok('the second person says it too: applied, still one list row', r->>'status' = 'applied'
                 and _oi.listed(n) = 'candidate_opt_out/candidate', r::text || ' ' || _oi.listed(n));
end $c$);

select _oi.crit('X2', 'a late opt-out of the first attempt while the second is on the line', $c$
declare a1 uuid; a2 uuid; r jsonb;
begin
  a1 := _oi.scene('a', 'hung_up');
  a2 := _oi.dial('a', _oi.ist(1, 11, 0));
  perform _oi.ev('a', 'call.answered', _oi.ist(1, 11, 0, 10));
  perform _oi.kept('second attempt on the line', 'a', a1, _oi.ist(1, 11, 0, 12), 'unexpected_event');
  perform _oi.ok('the second attempt is still on the line', (_oi.a(a2)).state = 'answered_unclassified' and (_oi.e('a')).state = 'dialing');
  r := _oi.oo(a2, _oi.ist(1, 11, 0, 20));
  perform _oi.ok('said again on the second call: applied, one list row', r->>'status' = 'applied' and (_oi.e('a')).state = 'opted_out'
                 and _oi.listed((_oi.f('a')).phone) = 'candidate_opt_out/candidate', r::text);
  -- The same with a consented first leg and a reconnect that is ringing.
  a1 := _oi.scene('b', 'dropped');
  a2 := _oi.dial('b', _oi.ist(0, 11, 5));
  perform _oi.kept('a reconnect is ringing', 'b', a1, _oi.ist(0, 11, 5, 5), 'unexpected_event');
  perform _oi.ok('the reconnect still rings', (_oi.a(a2)).state = 'admitted' and (_oi.e('b')).state = 'dialing');
end $c$);

select _oi.crit('X3', 'a candidate without a number', $c$
declare v uuid; r jsonb; c jsonb; n bigint;
begin
  v := _oi.scene('a', 'human');
  update screening_v2.candidates set phone_e164 = null, phone_valid = false where id = (_oi.f('a')).cand;
  n := _oi.nlist();
  r := _oi.oo(v, _oi.ist(0, 11, 1));
  perform _oi.ok('before consent: applied, opted out, nothing listed', r->>'status' = 'applied'
                 and (_oi.e('a')).state = 'opted_out' and _oi.nlist() = n, r::text);
  perform _oi.ok('the audit says that no number was added', exists (select 1 from screening_v2.audit_events
     where action = 'phone_opt_out_recorded' and target_id = (_oi.f('a')).eng::text and (metadata->>'suppression_written')::boolean = false));
  v := _oi.scene('b', 'cancelled');
  update screening_v2.candidates set phone_e164 = null, phone_valid = false where id = (_oi.f('b')).cand;
  c := _oi.calls();
  r := _oi.oo(v, _oi.ist(0, 11, 1));
  perform _oi.ok('already closed: ignored as terminal, no error, nothing listed', r->>'ignored_reason' = 'terminal'
                 and _oi.nlist() = n and _oi.calls() = c, r::text);
  perform _oi.ok('already closed: the ledger keeps the event', exists (select 1 from screening_v2.phone_call_events where id = (r->>'event_id')::uuid));
end $c$);

select _oi.crit('X4', 'the number is already on the list for another reason', $c$
declare v uuid; r jsonb; why text; sh text; k text; n bigint;
begin
  foreach why in array array['dnd_registry/registry', 'operator/operator', 'wrong_number/candidate'] loop
    foreach sh in array array['human', 'cancelled'] loop
      k := split_part(why, '/', 1) || '-' || sh;
      v := _oi.scene(k, sh);
      insert into screening_v2.phone_suppressions (candidate_id, phone_sha256, reason, source, created_at)
      values ((_oi.f(k)).cand, screening_v2.sha256_hex((_oi.f(k)).phone), split_part(why, '/', 1), split_part(why, '/', 2), _oi.ist(0, 11, 0, 25));
      n := _oi.nlist();
      r := _oi.oo(v, _oi.ist(0, 11, 1));
      perform _oi.ok(k || ': no error, one row, its first reason kept', r->>'status' = case sh when 'human' then 'applied' else 'ignored' end
                     and _oi.listed((_oi.f(k)).phone) = why and _oi.nlist() = n, r::text || ' ' || _oi.listed((_oi.f(k)).phone));
      perform _oi.note(format('already listed as %s, then an opt-out (%s): "number added" audit rows %s', why, r->>'status', _oi.audits((_oi.f(k)).phone)));
    end loop;
  end loop;
end $c$);

select _oi.crit('X5', 'a booked call on another engagement of the same person', $c$
declare v uuid; r jsonb; c jsonb; t uuid;
begin
  v := _oi.scene('a', 'booked_answered', 'warm');
  perform _oi.mk('b', 'eligible', 'cold', null, 'a');
  perform _oi.book('b', _oi.ist(1, 16, 0), 'candidate_whatsapp', _oi.ist(0, 11, 0, 5));
  c := _oi.calls('b')->'apt';
  r := _oi.oo(v, _oi.ist(0, 11, 0, 20));
  perform _oi.ok('applied, its own booked call cancelled', r->>'status' = 'applied' and _oi.live_booked('a') = 0, r::text);
  perform _oi.ok('the other engagement and its booking are not rewritten', (_oi.e('b')).state = 'scheduled' and _oi.calls('b')->'apt' = c);
  perform _oi.ok('but nobody is dialled for it', _oi.admit('b', _oi.ist(1, 16, 0)) = 'suppressed', _oi.admit('b', _oi.ist(1, 16, 0)));
  -- A replaced call whose person booked on another application afterwards.
  v := _oi.replaced('c', null, null);
  perform _oi.mk('d', 'eligible', null, null, 'c');
  perform _oi.book('d', _oi.ist(2, 16, 0), 'candidate_whatsapp', _oi.ist(1, 11, 5));
  perform _oi.oo(v, _oi.ist(1, 11, 6));
  perform _oi.ok('later booking on another application: it does not hold the row back, and is not dialled',
                 _oi.listed((_oi.f('c')).phone) = 'candidate_opt_out/candidate' and _oi.admit('d', _oi.ist(2, 16, 0)) = 'suppressed',
                 _oi.listed((_oi.f('c')).phone) || ' ' || _oi.admit('d', _oi.ist(2, 16, 0)));
end $c$);

select _oi.crit('X6', 'a new cycle of the same application', $c$
declare v uuid; r jsonb; e2 uuid := md5('oi:eng:cycle2')::uuid;
begin
  v := _oi.scene('a', 'cancelled');
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state, cycle_number, updated_at)
  select e2, application_link_id, candidate_id, role_id, 'eligible', cycle_number + 1, _oi.ist(0, 12, 0) from screening_v2.phone_engagements where id = (_oi.f('a')).eng;
  insert into _oi.fx (tag, eng, cand, phone, at) values ('a2', e2, (_oi.f('a')).cand, (_oi.f('a')).phone, _oi.ist(0, 12, 0));
  perform _oi.ok('control: the new cycle could be dialled', _oi.admit('a2', _oi.ist(1, 11, 0)) = 'ok', _oi.admit('a2', _oi.ist(1, 11, 0)));
  perform _oi.kept('opt-out of the closed cycle', 'a', v, _oi.ist(0, 12, 1), 'terminal');
  perform _oi.ok('the new cycle is not dialled', _oi.admit('a2', _oi.ist(1, 11, 0)) = 'suppressed', _oi.admit('a2', _oi.ist(1, 11, 0)));
end $c$);

select _oi.crit('X7', 'what arrives after an opt-out before consent', $c$
declare v uuid; r jsonb; s text; c jsonb;
begin
  v := _oi.scene('a', 'human');
  perform _oi.oo(v, _oi.ist(0, 11, 0, 20));
  c := _oi.calls();
  foreach s in array array['call.answered','classify.human','classify.machine','disclosure.delivered','disclosure.refused','sip.participant_left',
                           'consent.failed','candidate.wrong_number','call.no_answer','hr.cancelled'] loop
    r := _oi.via('screening_v2.apply_phone_event', v, s, _oi.ist(0, 11, 0, 25), 'internal', null, null, 'after:' || s);
    perform _oi.ok(s || ' after it is ignored as terminal', r->>'ignored_reason' = 'terminal', r::text);
  end loop;
  perform _oi.ok('and changes nothing', _oi.calls() = c and _oi.listed((_oi.f('a')).phone) = 'candidate_opt_out/candidate');
end $c$);

select _oi.crit('X8', 'every bot, already closed', $c$
declare b text; v uuid;
begin
  foreach b in array array['cold', 'warm', 'reactivation'] loop
    v := _oi.scene(b, 'cancelled', b);
    perform _oi.kept(b, b, v, _oi.ist(0, 11, 1), 'terminal');
  end loop;
end $c$);

select _oi.crit('X9', 'staff lift the entry, then the worker sends the old event once more', $c$
declare v uuid; sh text; r jsonb;
begin
  foreach sh in array array['human', 'cancelled'] loop
    v := _oi.scene(sh, sh);
    perform _oi.oo(v, _oi.ist(0, 11, 1));
    delete from screening_v2.phone_suppressions where candidate_id = (_oi.f(sh)).cand;
    r := _oi.oo(v, _oi.ist(0, 11, 1));
    perform _oi.ok(sh || ': the number is listed again', _oi.listed((_oi.f(sh)).phone) = 'candidate_opt_out/candidate', r::text);
    perform _oi.ok(sh || ': the re-sent event is answered as a duplicate', (r->>'duplicate')::boolean, r::text);
  end loop;
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- Result: one line per point, one per note, then ONE raise naming every check that did not hold.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare r record; v_bad text; v_n integer; v_f integer;
begin
  for r in select * from _oi.result order by ord loop
    raise notice 'phone_optout_indep % [%] % (% checks, % failed)%', case when r.err is null and r.failed = 0 then 'pass' else 'FAIL' end,
      r.crit, r.title, r.n, r.failed, coalesce(': ' || r.err, '');
  end loop;
  for r in select * from _oi.said order by ord loop
    raise notice 'phone_optout_indep note [%] %', r.crit, r.txt;
  end loop;
  select string_agg(coalesce(detail, '') || coalesce(E'\nERROR ' || crit || ' ' || err, ''), E'\n' order by ord) into v_bad
    from _oi.result where failed > 0 or err is not null;
  select sum(n), sum(failed) into v_n, v_f from _oi.result;
  if v_bad is not null then
    raise exception 'phone_optout_indep: % of % checks failed%', v_f, v_n, E'\n' || v_bad;
  end if;
  raise notice 'phone_optout_indep: all % checks passed in % points', v_n, (select count(*) from _oi.result);
end;
$$;

rollback;
