-- =====================================================================
-- 0254_phone_opt_out_before_consent.sql: an opt-out said before consent is applied
--
-- WHY. The phone gate asks the name and the consent questions while the engagement is still `dialing`
-- (it becomes `in_call` only at disclosure.delivered). A person who says "stop calling me" there is
-- told they will not be contacted again and the worker posts candidate.opt_out on the answered
-- attempt, but 0252's apply_phone_event took that event from `dialing` only on a consented-live
-- continuation leg (0114 C1-e). A first-call opt-out matched no branch: the event was stored with
-- applied = false and ignored_reason = 'unexpected_event', no do-not-call row was written, the
-- API answered not-applied, the worker gave up after its re-posts, and the lease reclaim later put
-- the engagement back in its earlier state, so the person could be dialled again. Production held
-- 12 such events on 9 screenings; the only applied event before each on that call was call.answered.
-- The gate's siblings at the same point (disclosure.refused, candidate.deferred_pre_disclosure)
-- were already taken from `dialing`.
--
-- WHAT CHANGES. Re-declares ONE function: apply_phone_event, the 0252 body BYTE FOR BYTE with
-- exactly four blocks marked `0254 opt-out` added (pinned by
-- app/api/src/__tests__/m0254-opt-out-migration.test.ts, which strips the four blocks and compares
-- the rest with 0252):
--   H1  one local in the declare block (v_optout_pre_consent).
--   H2  in the CASE, right after the 0114 C1-e block: an internal candidate.opt_out on an answered
--       attempt (answered_unclassified or human) of a `dialing` engagement is applied whether or
--       not the session is consented-live, with the in-call #24 result: engagement opted_out /
--       candidate_opt_out, attempt ended / opt_out, the existing suppression block's do-not-call
--       row and audit rows. C1-e still takes a consented leg first, unchanged. Nothing is charged;
--       the outcome is opt_out, so the 0195 hang-up run and the 0252 rejection count never read
--       the call as a hang-up or a rejection. No session is bound (C1-d keys on v_consented_live);
--       an in_progress session the engagement is bound to is cancelled as candidate_opt_out by the
--       existing C7 tail, exactly as after disclosure.refused.
--   H3  after the ledger insert, before the duplicate read-back: the SAFETY NET. An internal
--       candidate.opt_out that names an answered attempt of the engagement and that no branch
--       applies (the engagement is terminal, `unexpected_event`, or `stale_epoch`: the epoch moved on
--       while the person on the older leg was speaking) still writes the do-not-call
--       row (reason candidate_opt_out, source candidate, on conflict do nothing) and, when it added
--       the row, one phone_suppression_added audit row. The event row keeps applied = false and
--       its ignored reason; the returned jsonb is unchanged. Not taken: an epoch above
--       the engagement's, unknown_attempt, an engagement-scoped post, an attempt nobody answered or
--       a machine answered, any other source, and the one shape 0114 C7 refuses on purpose (R5): a
--       window-closed drop after which a person booked a call that is still live. For a stale epoch
--       that last test is instead: a live call the candidate booked (candidate_voice or
--       candidate_whatsapp, never HR) after this attempt was answered.
--       It also runs when the CASE would take the event now but its id is already in the ledger: the
--       worker's event id is the same for a re-post, so a first delivery recorded as ignored (it came
--       before call.answered, or before 0254) would swallow the request. A replay of an APPLIED
--       opt-out never gets there: applying it made the engagement terminal, which is immutable, so
--       the replay reads `terminal`. The engagement is not moved: the row stops every dial, and the
--       finalizer already cancels a session whose leg has a recorded opt-out, applied or not.
--   H4  in the tail, after the C7 appointment cancel and before the session statements (the pinned
--       lock order): an H2 opt-out cancels every live appointment of the engagement
--       (engagement_cancelled), whoever booked it. A slot booked while prerequisites were pending
--       stays live through `eligible` and a cold dial, so `dialing` can carry one.
--
-- WHAT DOES NOT CHANGE. No table, column, constraint, index, trigger or row. dialing -> opted_out is
-- already a legal engagement edge (disclosure.refused takes it); answered_unclassified / human ->
-- ended is a legal attempt edge. The consented continuation opt-out (C1-e), the in-call opt-out
-- (#24), the C7 race shape and every other event keep their 0252 behaviour.
--
-- DEPLOY. Function-only: CREATE OR REPLACE takes a short catalog lock, bounded by the lock_timeout
-- below. The header (signature, SECURITY DEFINER, search_path) and the ACL are 0252's exactly; no
-- other SET clause, so the migration role (not a superuser) can apply it.
--
-- ROLLBACK. Re-issue the 0252 body AND remove the apply_phone_event 0254 drift line in the same
-- change (the drift check fails closed). Suppression rows written meanwhile are do-not-call
-- requests people made; they are not removed by a rollback.
-- =====================================================================

set local lock_timeout = '5s';

create or replace function screening_v2.apply_phone_event(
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
  -- ▼ 0254 opt-out
  -- Set by the opt-out-before-consent branch; read by its appointment cancel.
  v_optout_pre_consent     boolean := false;
  -- ▲ 0254 opt-out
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
      -- ▼ 0254 opt-out
      -- ── from `dialing`, an OPT-OUT BEFORE CONSENT (0254) ──────────────
      -- The gate asks the name and the consent questions while the engagement
      -- is still `dialing` (`disclosure.delivered` is the only edge to
      -- `in_call`). A person who says "stop calling me" there is told they will
      -- not be contacted again, and the worker posts candidate.opt_out on the
      -- answered attempt. Before 0254 only the consented-live continuation
      -- (C1-e above) took it from `dialing`, so a first-call opt-out matched no
      -- branch, was recorded as `unexpected_event`, wrote no suppression row,
      -- and the lease reclaim later made the person dialable again. Its
      -- siblings `disclosure.refused` and `candidate.deferred_pre_disclosure`
      -- were already taken from this state.
      --
      -- The C1-e gate without the consented-live condition (C1-e still takes a
      -- consented leg first, so only the rest reaches here) and the in_call #24
      -- body verbatim: the suppression row and the audit rows follow below. No
      -- session is bound to the attempt (C1-d keys on v_consented_live); an
      -- in_progress session the engagement is bound to is cancelled as
      -- candidate_opt_out by the C7 tail, exactly as after disclosure.refused.
      -- Nothing is charged, and the outcome is opt_out, so neither the 0195
      -- hang-up run nor the 0252 rejection count reads this attempt as a
      -- hang-up or a rejection. The flag cancels the live appointment below.
      when v_eng.state = 'dialing' and p_event_type = 'candidate.opt_out'
           and p_source = 'internal'
           and v_att.state in ('answered_unclassified','human') then
        v_new_state := 'opted_out'; v_att_state := 'ended'; v_outcome := 'opt_out';  -- #24
        v_reason := 'candidate_opt_out';
        v_optout_pre_consent := true;
      -- ▲ 0254 opt-out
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
  -- ▼ 0254 opt-out
  -- ── A DO-NOT-CALL REQUEST IS NEVER LOST (0254 safety net) ──────────
  -- An internal candidate.opt_out names an attempt of this engagement that a
  -- person answered, and no branch took it: the engagement is already
  -- terminal, the shape matched nothing (`unexpected_event`), or the epoch
  -- moved on while the person on the older leg was speaking (`stale_epoch`:
  -- the fence protects the call state, this row is about the person). The event
  -- stays recorded as not applied with its reason and the answer is
  -- unchanged, but the person asked not to be called, so the line is
  -- suppressed here with the values the live suppression block writes
  -- (reason candidate_opt_out, source candidate): the C7 way of recording the
  -- line opt-out without touching the attempt, and without moving the
  -- engagement either. Idempotent: an existing row for the line is kept, and
  -- the audit row is written only when this statement added the row.
  -- It also runs when the CASE takes the event now (v_ignored is null) but
  -- the ledger already holds its id (v_row_id is null). A re-post carries the
  -- id of the first delivery, so an opt-out recorded as ignored before
  -- call.answered landed, or by the 0252 body, is only read back below and
  -- never applied: the row is written here instead. An opt-out that WAS
  -- applied left the engagement terminal, so its replay is `terminal`, not
  -- null. Not taken: an epoch above the
  -- engagement's, an engagement-scoped post, an attempt nobody answered or a
  -- machine answered, any other source, and the one shape C7 refuses on
  -- purpose (R5): `scheduled/window_closed` with a live appointment a person
  -- booked after the drop (not system_deferral). A live slot in any other
  -- state does not hold the row back. A stale epoch is held back only by a
  -- live slot the CANDIDATE booked (never HR) after this attempt was
  -- answered: they changed their mind later.
  if (v_ignored in ('unexpected_event','terminal','stale_epoch')
      or (v_ignored is null and v_row_id is null))
     and p_event_type = 'candidate.opt_out'
     and p_source = 'internal'
     and v_att.id is not null
     and v_att.engagement_id = v_eng.id
     and (v_att.answered_at is not null
          or v_att.state in ('answered_unclassified','human'))
     and v_att.state is distinct from 'machine'
     and v_att.outcome_class is distinct from 'voicemail'
     and (p_epoch is null or p_epoch <= v_eng.epoch)
     and not ((coalesce(v_ignored, '') = 'stale_epoch'
               or (v_eng.state = 'scheduled'
                   and v_eng.state_reason is not distinct from 'window_closed'))
              and exists (
                select 1 from screening_v2.phone_appointments ap
                 where ap.engagement_id = v_eng.id
                   and ap.status in ('scheduled','confirmed')
                   and ap.source <> 'system_deferral'
                   and (coalesce(v_ignored, '') <> 'stale_epoch'
                        or (ap.source in ('candidate_voice','candidate_whatsapp')
                            and ap.created_at > v_att.answered_at)))) then
    select phone_e164 into v_phone
      from screening_v2.candidates where id = v_eng.candidate_id;
    if v_phone is not null then
      v_digest := screening_v2.sha256_hex(v_phone);
      insert into screening_v2.phone_suppressions
        (candidate_id, phone_sha256, reason, source, created_at)
      values
        (v_eng.candidate_id, v_digest, 'candidate_opt_out', 'candidate', p_now)
      on conflict (phone_sha256) do nothing;
      if found then
        insert into screening_v2.audit_events
          (actor_id, actor_type, action, target_type, target_id, result, metadata)
        values
          ('00000000-0000-0000-0000-000000000000'::uuid, 'candidate',
           'phone_suppression_added', 'phone_suppression', v_digest, 'success',
           jsonb_build_object('engagement_id', v_eng.id,
                              'reason', 'candidate_opt_out',
                              'source', 'candidate',
                              'event_type', p_event_type,
                              'ignored_reason',
                              coalesce(v_ignored, 'duplicate_not_applied')));
      end if;
    end if;
  end if;
  -- ▲ 0254 opt-out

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
  -- ▼ 0254 opt-out
  -- An opt-out before consent leaves no live appointment on this engagement.
  -- `schedule_phone_appointment` refuses while `dialing` and a booked dial
  -- fulfils its slot at admission, but a slot booked while prerequisites
  -- were pending stays live through `eligible` and a cold dial. Every live
  -- slot of the engagement is cancelled, whoever booked it: the person asked
  -- not to be called. A status-only update (the 0092 window trigger does not
  -- re-check it), taken before call_sessions in the pinned lock order.
  if v_optout_pre_consent then
    update screening_v2.phone_appointments
       set status        = 'cancelled',
           cancel_reason = 'engagement_cancelled',
           version       = version + 1,
           updated_at    = p_now
     where engagement_id = v_eng.id
       and status in ('scheduled','confirmed');
  end if;
  -- ▲ 0254 opt-out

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

revoke all on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.apply_phone_event(text, text, uuid, uuid, text, integer, jsonb, timestamptz)
  to service_role;
