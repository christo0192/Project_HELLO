-- 0163 (R1 public booking: one consent checkbox on /book and /book/manage; owner 2026-12-07:
-- "1. i agree to the sentence above 2. keep them fold it into the single sentence 3. Booking page
-- and manage page only 4. legal has agreed to this.").
--
-- The booking page and the manage page's re-consent view used to ask for five ticks: one per
-- consent item of the notice and "I confirm I am located in India.". They now show the four items
-- as a plain list and ONE checkbox: "I have read and understood the notice above, I agree to each
-- of the points listed, and I confirm I am located in India." (API switch
-- R1_MEET_PUBLIC_SINGLE_CONSENT, on by default; `off` brings the five boxes back).
--
-- What is stored does not change: the same candidate_web row, the four required keys in
-- `consents`, the same template, `india_location_confirmed` true, the same proof fields. When the
-- form was the single checkbox, the proof gains ONE key, written in the same transaction:
--   agreement = {form: 'single_checkbox', version, id, text, items: [{type, label}, ...]}
-- `text` is the exact sentence the person ticked, `items` the exact points listed under the notice,
-- `id` the API's sha256 of both with the notice version (lib/r1/meet/public/agreement.ts), so the
-- row shows on its own what was seen and ticked. A row WITHOUT `agreement` was given on the
-- five-box form (every row before this migration, and any later one from a page that showed the
-- five boxes). No reader of consent looks at this key: admission, the manage page's
-- consent_current, the recording gate, scoring and the erase triggers read only the keys, the
-- template and `decision`, so nothing about validity, interviews or scores changes.
--
-- This file:
--   §1 r1_meet_public_agreement_ok (internal): the closed shape of the agreement.
--   §2 r1_meet_public_agreement_covers (internal): its items are exactly the notice's required keys.
--   §3 r1_meet_create_round_from_public and §4 r1_meet_public_reconsent: `create or replace`, the
--      0143 bodies VERBATIM except the lines marked `-- 0163` and one line split in two (the
--      proof's `'india_location_confirmed', true),` loses its comma so the marked line after it
--      can add the agreement). Pinned by r1-public-single-consent-migration.test.ts.
--      The marked lines: the agreement is read apart from p_consent and removed from it before
--      the unchanged closed-shape check; a malformed agreement is invalid_request consent; an
--      agreement whose items are not exactly the newest notice's required keys is refused
--      consent_incomplete (at each of the three places the form's consent meets the notice);
--      the proof gains `agreement` only when one was sent.
--   §5 grants and comments re-stated, and a comment on interview_round_consents.proof. The two
--      helpers, like 0143's internal helpers, are executable by no API role (service_role
--      included): only the two security definer functions call them.
--
-- No table, column, index, trigger, notice release or template change; no existing row is read
-- for change, updated or deleted. Forward-only and re-runnable (`create or replace`).
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. r1_meet_public_agreement_ok: the closed shape of the single-checkbox agreement.
-- ---------------------------------------------------------------------------------------------
-- An object of exactly form ('single_checkbox'), version (1..64 chars), id (64 lowercase hex),
-- text (1..500 chars) and items (1..8 objects of exactly type (a consent key) and label (1..400
-- chars), each type once). Checked in steps, so no function ever sees a value of the wrong type.
create or replace function screening_v2.r1_meet_public_agreement_ok(p_agreement jsonb)
returns boolean
language plpgsql
immutable
security invoker
set search_path = pg_catalog
as $$
begin
  if p_agreement is null or jsonb_typeof(p_agreement) <> 'object' then
    return false;
  end if;
  if exists (select 1 from jsonb_object_keys(p_agreement) k(key)
              where k.key not in ('form', 'version', 'id', 'text', 'items'))
     or not (p_agreement ? 'form' and p_agreement ? 'version' and p_agreement ? 'id'
             and p_agreement ? 'text' and p_agreement ? 'items') then
    return false;
  end if;
  if jsonb_typeof(p_agreement -> 'form') <> 'string'
     or jsonb_typeof(p_agreement -> 'version') <> 'string'
     or jsonb_typeof(p_agreement -> 'id') <> 'string'
     or jsonb_typeof(p_agreement -> 'text') <> 'string'
     or jsonb_typeof(p_agreement -> 'items') <> 'array' then
    return false;
  end if;
  if p_agreement ->> 'form' <> 'single_checkbox'
     or char_length(p_agreement ->> 'version') not between 1 and 64
     or p_agreement ->> 'id' !~ '^[a-f0-9]{64}$'
     or char_length(p_agreement ->> 'text') not between 1 and 500
     or jsonb_array_length(p_agreement -> 'items') not between 1 and 8 then
    return false;
  end if;
  if exists (select 1 from jsonb_array_elements(p_agreement -> 'items') e(item)
              where jsonb_typeof(e.item) <> 'object') then
    return false;
  end if;
  if exists (select 1 from jsonb_array_elements(p_agreement -> 'items') e(item)
              where exists (select 1 from jsonb_object_keys(e.item) k(key)
                             where k.key not in ('type', 'label'))
                 or coalesce(jsonb_typeof(e.item -> 'type'), 'missing') <> 'string'
                 or coalesce(jsonb_typeof(e.item -> 'label'), 'missing') <> 'string') then
    return false;
  end if;
  return not exists (select 1 from jsonb_array_elements(p_agreement -> 'items') e(item)
                      where e.item ->> 'type' !~ '^[a-z][a-z0-9_]{0,63}$'
                         or char_length(e.item ->> 'label') not between 1 and 400)
    and (select count(distinct e.item ->> 'type')
           from jsonb_array_elements(p_agreement -> 'items') e(item))
        = jsonb_array_length(p_agreement -> 'items');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §2. r1_meet_public_agreement_covers: the points listed are exactly the notice's required keys.
-- ---------------------------------------------------------------------------------------------
-- Called only after §1 accepted the agreement. True when the set of item types equals the set of
-- `p_required` (the newest notice's required_consents), in any order.
create or replace function screening_v2.r1_meet_public_agreement_covers(p_agreement jsonb, p_required jsonb)
returns boolean
language sql
immutable
security invoker
set search_path = pg_catalog
as $$
  select coalesce(
    jsonb_typeof(p_required) = 'array'
    and jsonb_typeof(p_agreement -> 'items') = 'array'
    and (select coalesce(jsonb_agg(e.item -> 'type'), '[]'::jsonb)
           from jsonb_array_elements(p_agreement -> 'items') e(item)) @> p_required
    and p_required @> (select coalesce(jsonb_agg(e.item -> 'type'), '[]'::jsonb)
                         from jsonb_array_elements(p_agreement -> 'items') e(item)),
    false);
$$;

-- ---------------------------------------------------------------------------------------------
-- §3. r1_meet_create_round_from_public (0143 §15), with the agreement.
-- ---------------------------------------------------------------------------------------------
-- 0143's contract is unchanged (read its §15 header), plus: p_consent may carry `agreement` (§1);
-- malformed is invalid_request consent; items not exactly the notice's required keys is refused
-- consent_incomplete; a granted consent's proof carries it.

create or replace function screening_v2.r1_meet_create_round_from_public(
  p_booking_id uuid,
  p_public_request_id uuid,
  p_candidate_id uuid,
  p_ashby_application_id text,
  p_meet_url text,
  p_start_at timestamptz,
  p_end_at timestamptz,
  p_created_by uuid,
  p_consent jsonb,
  p_slot_seats integer,
  p_public_day_limit integer,
  p_bot_day_limit integer,
  p_objective_profile text default 'r1_dex_sales',
  p_expiry_grace_sec integer default 7200,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_candidate_id constant uuid := p_candidate_id;
  v_consent_ok boolean;
  v_agreement jsonb;                                               -- 0163
  v_replay screening_v2.r1_meet_bookings%rowtype;
  v_day date;
  v_counts jsonb;
  v_refusal text;
  v_expires timestamptz;
  v_template screening_v2.interview_round_consent_templates%rowtype;
  v_role_id uuid;
  v_role_count integer;
  v_lapsed_id uuid;
  v_lapsed_version integer;
  v_candidate_status text;
  v_send jsonb;
  v_code text;
  v_live_id uuid;
  v_hold_minutes numeric;
  v_hold_month date;
  v_uncounted boolean;
  v_round screening_v2.interview_rounds%rowtype;
  v_round_id uuid;
  v_result text;
  v_booking screening_v2.r1_meet_bookings%rowtype;
begin
  -- 0163: the single-checkbox agreement, when the form sent one, is read apart and removed -- 0163
  -- from the consent before the closed-shape check below, which stays exactly as it was.   -- 0163
  v_agreement := p_consent -> 'agreement';                                               -- 0163
  if jsonb_typeof(p_consent) = 'object' then p_consent := p_consent - 'agreement'; end if;   -- 0163
  -- 1. Validation. Nothing is read or written.
  if p_booking_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'booking_id');
  end if;
  if p_public_request_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'request_id');
  end if;
  if p_candidate_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'candidate_id');
  end if;
  if p_ashby_application_id is null or p_ashby_application_id !~* c_uuid then
    return jsonb_build_object('status', 'invalid_request', 'field', 'application_id');
  end if;
  if p_meet_url is null or p_meet_url !~ '^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}$' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'meet_url');
  end if;
  if p_start_at is null or p_end_at is null
     or p_end_at - p_start_at not between interval '30 minutes' and interval '60 minutes' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'slot');
  end if;
  if p_created_by is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'created_by');
  end if;
  -- The form's consent, a closed shape: an object of template_version (1..64 chars), consents
  -- (1..8 unique keys), in_india (a JSON boolean) and the optional ip_prefix (1..64 chars) and
  -- user_agent (1..256 chars). Checked in steps, so no function ever sees a value of the wrong type.
  v_consent_ok := p_consent is not null and jsonb_typeof(p_consent) = 'object';
  if v_consent_ok then
    v_consent_ok := not exists (select 1 from jsonb_object_keys(p_consent) k(key)
                                 where k.key not in ('template_version', 'consents', 'in_india',
                                                     'ip_prefix', 'user_agent'))
      and coalesce(jsonb_typeof(p_consent -> 'template_version') = 'string', false)
      and coalesce(jsonb_typeof(p_consent -> 'consents') = 'array', false)
      and coalesce(jsonb_typeof(p_consent -> 'in_india') = 'boolean', false)
      and coalesce(jsonb_typeof(p_consent -> 'ip_prefix'), 'null') in ('null', 'string')
      and coalesce(jsonb_typeof(p_consent -> 'user_agent'), 'null') in ('null', 'string');
  end if;
  if v_consent_ok then
    v_consent_ok := char_length(p_consent ->> 'template_version') between 1 and 64
      and jsonb_array_length(p_consent -> 'consents') between 1 and 8
      and not exists (select 1 from jsonb_array_elements(p_consent -> 'consents') e(item)
                       where jsonb_typeof(e.item) <> 'string')
      and coalesce(char_length(p_consent ->> 'ip_prefix') between 1 and 64, true)
      and coalesce(char_length(p_consent ->> 'user_agent') between 1 and 256, true);
  end if;
  if v_consent_ok then
    v_consent_ok := not exists (select 1 from jsonb_array_elements_text(p_consent -> 'consents') e(item)
                                 where e.item !~ '^[a-z][a-z0-9_]{0,63}$')
      and (select count(distinct e.item) from jsonb_array_elements_text(p_consent -> 'consents') e(item))
          = jsonb_array_length(p_consent -> 'consents');
  end if;
  if v_consent_ok and v_agreement is not null then                                      -- 0163
    v_consent_ok := screening_v2.r1_meet_public_agreement_ok(v_agreement);              -- 0163
  end if;                                                                              -- 0163
  if not v_consent_ok then
    return jsonb_build_object('status', 'invalid_request', 'field', 'consent');
  end if;
  if p_slot_seats is null or p_slot_seats not between 1 and 15 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'seats');
  end if;
  if p_public_day_limit is null or p_public_day_limit not between 1 and 200
     or p_bot_day_limit is null or p_bot_day_limit not between 1 and 200 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'day_limit');
  end if;
  if p_objective_profile is null or p_objective_profile not in ('r1_dex_sales') then
    return jsonb_build_object('status', 'invalid_request', 'field', 'profile');
  end if;
  if p_expiry_grace_sec is null or p_expiry_grace_sec not between 900 and 86400 then
    return jsonb_build_object('status', 'invalid_request', 'field', 'grace');
  end if;
  if p_now is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;

  -- 2. Replay: the request id already made a booking (nothing is written).
  select * into v_replay
    from screening_v2.r1_meet_bookings b
   where b.public_request_id = p_public_request_id;
  if found then
    if v_replay.candidate_id = p_candidate_id
       and v_replay.ashby_application_id = p_ashby_application_id then
      return jsonb_build_object('status', 'replayed', 'booking_id', v_replay.id,
                                'start_at', v_replay.start_at, 'end_at', v_replay.end_at);
    end if;
    return jsonb_build_object('status', 'invalid_request', 'field', 'request_id');
  end if;
  -- 3. The booking id is new.
  if exists (select 1 from screening_v2.r1_meet_bookings b where b.id = p_booking_id) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'booking_id');
  end if;
  -- 4. A slot that has started is never booked.
  if p_start_at <= p_now then
    return jsonb_build_object('status', 'refused', 'code', 'in_past');
  end if;

  -- 5. The candidate lock, the replay again under it, then the IST day lock.
  perform pg_advisory_xact_lock(hashtextextended('r1_meet_public:candidate:' || p_candidate_id::text, 0));
  select * into v_replay
    from screening_v2.r1_meet_bookings b
   where b.public_request_id = p_public_request_id;
  if found then
    if v_replay.candidate_id = p_candidate_id
       and v_replay.ashby_application_id = p_ashby_application_id then
      return jsonb_build_object('status', 'replayed', 'booking_id', v_replay.id,
                                'start_at', v_replay.start_at, 'end_at', v_replay.end_at);
    end if;
    return jsonb_build_object('status', 'invalid_request', 'field', 'request_id');
  end if;
  v_day := (p_start_at at time zone 'Asia/Kolkata')::date;
  perform pg_advisory_xact_lock(hashtextextended('r1_meet_public:day:' || to_char(v_day, 'YYYY-MM-DD'), 0));

  -- 6. Capacity under the day lock.
  if screening_v2.r1_meet_public_slot_count(p_start_at, p_end_at, null) >= p_slot_seats then
    return jsonb_build_object('status', 'refused', 'code', 'slot_full');
  end if;
  v_counts := screening_v2.r1_meet_public_day_count(v_day, null);
  if (v_counts ->> 'public')::integer >= p_public_day_limit
     or (v_counts ->> 'total')::integer >= p_bot_day_limit then
    return jsonb_build_object('status', 'refused', 'code', 'day_full');
  end if;

  -- 7. The refusal predicates the precheck answers (§12).
  v_refusal := screening_v2.r1_meet_public_refusal(p_candidate_id, p_ashby_application_id, p_now);
  if v_refusal is not null then
    return jsonb_build_object('status', 'refused', 'code', v_refusal);
  end if;

  -- 8. The round creator, the bounded expiry, the form's consent and the role.
  if not exists (select 1 from auth.users u where u.id = p_created_by) then
    return jsonb_build_object('status', 'refused', 'code', 'created_by_unknown');
  end if;
  v_expires := p_end_at + make_interval(secs => p_expiry_grace_sec);
  if v_expires > p_now + interval '14 days' then
    return jsonb_build_object('status', 'refused', 'code', 'slot_too_far');
  end if;
  -- newest active notice (0142 step 7)
  select t.* into v_template
    from screening_v2.interview_round_consent_templates t
   where t.is_active
     and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                       where x.is_active)
     and t.locale = 'en-IN';
  if not found or jsonb_array_length(v_template.required_consents) = 0 then
    return jsonb_build_object('status', 'refused', 'code', 'consent_template_unavailable');
  end if;
  if p_consent ->> 'template_version' <> v_template.version then
    return jsonb_build_object('status', 'refused', 'code', 'consent_stale');
  end if;
  if not (v_template.required_consents <@ (p_consent -> 'consents'))
     or p_consent -> 'in_india' is distinct from 'true'::jsonb then
    return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');
  end if;
  if v_agreement is not null   -- 0163
     and not screening_v2.r1_meet_public_agreement_covers(v_agreement, v_template.required_consents) then   -- 0163
    return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');   -- 0163
  end if;   -- 0163
  select count(*), (array_agg(r.id))[1] into v_role_count, v_role_id
    from screening_v2.roles r
   where r.interview_kind = 'sales_r1';
  if v_role_count <> 1 then
    return jsonb_build_object('status', 'refused', 'code', 'role_not_configured');
  end if;

  -- 9a. A lapsed Meet round that nothing can use any more is expired, as the sweep would do. The
  -- booking being created is not one of its live bookings (0142 compares the Ashby event id, a
  -- public booking has none: R01 1.3).
  -- copied from r1_meet_create_round_from_ashby (0142) step 8a, is distinct from
  select r.id, r.version into v_lapsed_id, v_lapsed_version
    from screening_v2.interview_rounds r
   where r.candidate_id = v_candidate_id and r.kind = 'sales_r1' and r.channel = 'meet'
     and r.status = 'invited' and r.starts_used = 0 and r.expires_at <= p_now
     and not exists (select 1 from screening_v2.call_sessions s
                      where s.interview_round_id = r.id
                        and s.status in ('created', 'waiting', 'in_progress'))
     and not exists (select 1 from screening_v2.r1_meet_bookings o
                      where o.round_id = r.id
                        and o.status not in ('completed', 'cancelled', 'failed', 'drained')
                        and o.id is distinct from p_booking_id)
   limit 1;
  if v_lapsed_id is not null then
    perform screening_v2.r1_transition_round(v_lapsed_id, 'expire', v_lapsed_version, null, null, p_now);
  end if;

  -- 9b. The round, through r1_send_round. The digest's preimage is never stored or returned.
  -- One R1 per candidate, read again once r1_send_round has made a NEW round: §12 skips
  -- r1_completed when it finds a round to re-link, and that round can stop being live before
  -- r1_send_round reads the candidate's rounds under the settings lock (HR's cancel, the sweep, a
  -- late counted attempt), so r1_send_round answers ok. The §12 predicate is read as is (the new
  -- round, invited with no counted attempt, matches neither conjunct). A hit raises R1M01, which
  -- only this block raises and catches: its subtransaction undoes the new round, its hold and the
  -- month row, and the create answers refused r1_completed. Any other error is not caught.
  begin
    -- copied from r1_meet_create_round_from_ashby (0142) step 9
    select c.status into v_candidate_status
      from screening_v2.candidates c
     where c.id = v_candidate_id;
    v_send := screening_v2.r1_send_round(
      v_candidate_id, v_role_id, p_created_by,
      encode(sha256(convert_to('r1-meet-unusable:' || gen_random_uuid()::text || ':'
                               || gen_random_uuid()::text, 'UTF8')), 'hex'),
      v_candidate_status, v_expires, p_now);
    v_code := v_send ->> 'status';
    if v_code = 'ok'
       and exists (select 1 from screening_v2.interview_rounds r
                    where r.candidate_id = p_candidate_id and r.kind = 'sales_r1'
                      and (r.status = 'completed' or r.attempts_counted > 0)) then
      raise exception 'r1_meet_create_round_from_public: the candidate already has an R1'
        using errcode = 'R1M01';
    end if;
  exception when sqlstate 'R1M01' then
    return jsonb_build_object('status', 'refused', 'code', 'r1_completed');
  end;
  if v_code in ('disabled', 'paused', 'candidate_ineligible', 'role_not_configured',
                'phone_engagement_active', 'phone_assessment_pending', 'capacity_exhausted') then
    return jsonb_build_object('status', 'refused', 'code', v_code);
  end if;
  if v_code is distinct from 'ok' and v_code is distinct from 'round_active' then
    raise exception 'r1_meet_create_round_from_public: unexpected answer from r1_send_round'
      using errcode = 'P0001';
  end if;
  if v_code = 'ok' then
    v_round_id := (v_send ->> 'id')::uuid;
    -- Allowed by trg_interview_rounds_channel_locked: invited, unstarted, no consent yet.
    update screening_v2.interview_rounds set channel = 'meet' where id = v_round_id;
    v_result := 'created';
  else
    -- 9c. Re-link. r1_send_round already holds the settings row; take the live round's hold
    -- month (exactly as the round transitions do) and then the round.
    -- copied from r1_meet_create_round_from_ashby (0142) step 10
    select r.id, r.held_minutes, r.hold_month, r.charged_attempt_number > r.attempts_counted
      into v_live_id, v_hold_minutes, v_hold_month, v_uncounted
      from screening_v2.interview_rounds r
     where r.candidate_id = v_candidate_id and r.kind = 'sales_r1'
       and r.status in ('invited', 'in_progress');
    if v_live_id is null then
      return jsonb_build_object('status', 'refused', 'code', 'already_booked');
    end if;
    if v_hold_minutes > 0 then
      if v_hold_month is null then
        return jsonb_build_object('status', 'refused', 'code', 'already_booked');
      end if;
      perform 1 from screening_v2.r1_budget_month where month_start = v_hold_month for update;
    elsif v_uncounted and v_hold_month is not null then
      perform 1 from screening_v2.r1_budget_month where month_start = v_hold_month for update;
    end if;
    select * into v_round from screening_v2.interview_rounds where id = v_live_id for update;
    -- Reusable: a Meet round that is still live and unexpired (so its hold still counts and no
    -- capacity re-check is needed), has starts and attempts left, no live session and no live
    -- booking. A browser round is never taken over.
    -- copied from r1_meet_create_round_from_ashby (0142) step 10 reuse
    if v_round.id is null
       or v_round.channel <> 'meet'
       or v_round.status not in ('invited', 'in_progress')
       or v_round.expires_at <= p_now
       or v_round.starts_used >= 3
       or v_round.attempts_counted >= v_round.attempts_allowed
       or exists (select 1 from screening_v2.call_sessions s
                   where s.interview_round_id = v_round.id
                     and s.status in ('created', 'waiting', 'in_progress'))
       or exists (select 1 from screening_v2.r1_meet_bookings b
                   where b.round_id = v_round.id
                     and b.status not in ('completed', 'cancelled', 'failed', 'drained')) then
      return jsonb_build_object('status', 'refused', 'code', 'already_booked');
    end if;
    -- r1_send_round answered round_active before running its two phone checks, so they run here.
    -- copied from r1_send_round (0128)
    if exists (select 1 from screening_v2.phone_engagements e where e.candidate_id=p_candidate_id and e.state in ('pending_prereqs','eligible','scheduled','dialing','in_call','reconnecting','awaiting_retry')) then
      return jsonb_build_object('status', 'refused', 'code', 'phone_engagement_active');
    end if;
    if exists (select 1 from screening_v2.call_sessions s join screening_v2.job_queue j on j.payload->>'session_id'=s.id::text where s.candidate_id=p_candidate_id and s.mode='live' and j.name='phone.assessment' and j.status in ('pending','active','delayed')) then
      return jsonb_build_object('status', 'refused', 'code', 'phone_assessment_pending');
    end if;
    -- The notice for the ROUND's audience, and the form's consent against it.
    -- newest active notice (0142 step 7)
    select t.* into v_template
      from screening_v2.interview_round_consent_templates t
     where t.is_active
       and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                         where x.is_active)
       and t.locale = v_round.consent_locale;
    if not found or jsonb_array_length(v_template.required_consents) = 0 then
      return jsonb_build_object('status', 'refused', 'code', 'consent_template_unavailable');
    end if;
    if p_consent ->> 'template_version' <> v_template.version then
      return jsonb_build_object('status', 'refused', 'code', 'consent_stale');
    end if;
    if not (v_template.required_consents <@ (p_consent -> 'consents'))
       or p_consent -> 'in_india' is distinct from 'true'::jsonb then
      return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');
    end if;
    if v_agreement is not null   -- 0163
       and not screening_v2.r1_meet_public_agreement_covers(v_agreement, v_template.required_consents) then   -- 0163
      return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');   -- 0163
    end if;   -- 0163
    -- The hold stays in its original month (as a reissue does); only the expiry moves.
    update screening_v2.interview_rounds
       set expires_at = v_expires, version = version + 1, updated_at = p_now
     where id = v_round.id;
    -- The live consent is superseded, never edited in place (routes/r1-candidate.ts); the
    -- recording erase trigger (0127) ignores `superseded`.
    update screening_v2.interview_round_consents
       set withdrawn_at = p_now,
           proof = coalesce(proof, '{}'::jsonb)
             || jsonb_build_object('decision', 'superseded', 'superseded_at', p_now)
     where round_id = v_round.id and withdrawn_at is null;
    v_round_id := v_round.id;
    v_result := 'relinked';
  end if;

  -- 10. The candidate's own consent from the form: a normal candidate_web row (method and the
  -- attestation columns keep their defaults: candidate_web, NULL), so admission and the API
  -- consent read accept it unchanged. The stored keys are the notice's required set.
  insert into screening_v2.interview_round_consents
    (round_id, template_id, consents, proof, granted_at)
  values (v_round_id, v_template.id, v_template.required_consents,
          jsonb_build_object(
            'decision', 'granted', 'captured_at', p_now,
            'template_version', v_template.version, 'locale', v_template.locale,
            'ip_prefix', p_consent ->> 'ip_prefix', 'user_agent', p_consent ->> 'user_agent',
            'source', 'r1_public_booking', 'channel', 'meet',
            'india_location_confirmed', true)
            || case when v_agreement is null then '{}'::jsonb else jsonb_build_object('agreement', v_agreement) end,   -- 0163
          p_now);

  -- The booking: public, no Ashby event, schedule or scheduler; the calendar event id is the
  -- booking id without dashes (the event S06 created before this call).
  insert into screening_v2.r1_meet_bookings
    (id, source, ashby_interview_event_id, ashby_schedule_id, ashby_application_id,
     ashby_interview_stage_id, ashby_interview_id, ashby_scheduled_by_user_id, ashby_updated_at,
     candidate_id, round_id, objective_profile, status, reason, meet_url, start_at, end_at,
     google_calendar_event_id, calendar_state, public_request_id, created_at, updated_at)
  values (p_booking_id, 'public_page', null, null, p_ashby_application_id,
          null, null, null, null,
          p_candidate_id, v_round_id, p_objective_profile, 'pending', 'eligible', p_meet_url,
          p_start_at, p_end_at,
          replace(p_booking_id::text, '-', ''), 'created', p_public_request_id, p_now, p_now)
  returning * into v_booking;

  -- The bot, the calendar invite and the Ashby "Booked" tag (contracts section 5).
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('r1-meet', jsonb_build_object('kind', 'ensure_bot', 'booking_id', v_booking.id),
          'r1-meet:ensure-bot:' || v_booking.id::text, 10)
  on conflict do nothing;
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('r1-meet', jsonb_build_object('kind', 'calendar_sync', 'op', 'invite', 'booking_id', v_booking.id),
          'r1-meet:calendar:' || v_booking.id::text || ':invite', 10)
  on conflict do nothing;
  insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
  values ('r1-meet', jsonb_build_object('kind', 'ashby_booked_tag', 'op', 'add', 'booking_id', v_booking.id),
          'r1-meet:ashby-tag:' || v_booking.id::text || ':add', 10)
  on conflict do nothing;

  return jsonb_build_object(
    'status', 'booked', 'result', v_result, 'booking_id', v_booking.id,
    'round_id', v_booking.round_id, 'candidate_id', v_booking.candidate_id,
    'start_at', v_booking.start_at, 'end_at', v_booking.end_at,
    'version', v_booking.version, 'key_attempt', v_booking.key_attempt,
    'round_expires_at', v_expires);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §4. r1_meet_public_reconsent (0143 §20), with the agreement.
-- ---------------------------------------------------------------------------------------------
-- 0143's contract is unchanged (read its §20 header), plus the same three agreement rules as §3.

create or replace function screening_v2.r1_meet_public_reconsent(
  p_digest text,
  p_consent jsonb,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_consent_ok boolean;
  v_agreement jsonb;                                               -- 0163
  v_booking screening_v2.r1_meet_bookings%rowtype;
  v_round screening_v2.interview_rounds%rowtype;
  v_round_id uuid;
  v_template screening_v2.interview_round_consent_templates%rowtype;
begin
  -- 0163: the single-checkbox agreement, when the form sent one, is read apart and removed -- 0163
  -- from the consent before the closed-shape check below, which stays exactly as it was.   -- 0163
  v_agreement := p_consent -> 'agreement';                                               -- 0163
  if jsonb_typeof(p_consent) = 'object' then p_consent := p_consent - 'agreement'; end if;   -- 0163
  if p_digest is null or p_digest !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('status', 'invalid_request', 'field', 'digest');
  end if;
  -- The form's consent, the create's closed shape, checked in the same steps.
  v_consent_ok := p_consent is not null and jsonb_typeof(p_consent) = 'object';
  if v_consent_ok then
    v_consent_ok := not exists (select 1 from jsonb_object_keys(p_consent) k(key)
                                 where k.key not in ('template_version', 'consents', 'in_india',
                                                     'ip_prefix', 'user_agent'))
      and coalesce(jsonb_typeof(p_consent -> 'template_version') = 'string', false)
      and coalesce(jsonb_typeof(p_consent -> 'consents') = 'array', false)
      and coalesce(jsonb_typeof(p_consent -> 'in_india') = 'boolean', false)
      and coalesce(jsonb_typeof(p_consent -> 'ip_prefix'), 'null') in ('null', 'string')
      and coalesce(jsonb_typeof(p_consent -> 'user_agent'), 'null') in ('null', 'string');
  end if;
  if v_consent_ok then
    v_consent_ok := char_length(p_consent ->> 'template_version') between 1 and 64
      and jsonb_array_length(p_consent -> 'consents') between 1 and 8
      and not exists (select 1 from jsonb_array_elements(p_consent -> 'consents') e(item)
                       where jsonb_typeof(e.item) <> 'string')
      and coalesce(char_length(p_consent ->> 'ip_prefix') between 1 and 64, true)
      and coalesce(char_length(p_consent ->> 'user_agent') between 1 and 256, true);
  end if;
  if v_consent_ok then
    v_consent_ok := not exists (select 1 from jsonb_array_elements_text(p_consent -> 'consents') e(item)
                                 where e.item !~ '^[a-z][a-z0-9_]{0,63}$')
      and (select count(distinct e.item) from jsonb_array_elements_text(p_consent -> 'consents') e(item))
          = jsonb_array_length(p_consent -> 'consents');
  end if;
  if v_consent_ok and v_agreement is not null then                                      -- 0163
    v_consent_ok := screening_v2.r1_meet_public_agreement_ok(v_agreement);              -- 0163
  end if;                                                                              -- 0163
  if not v_consent_ok then
    return jsonb_build_object('status', 'invalid_request', 'field', 'consent');
  end if;
  if p_now is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'now');
  end if;

  select * into v_booking
    from screening_v2.r1_meet_bookings b
   where b.manage_token_digest = p_digest and b.source = 'public_page'
   for update;
  if not found
     or v_booking.status not in ('pending', 'blocked', 'bot_scheduled', 'bot_joining', 'human_present', 'in_call')
     or p_now >= v_booking.end_at then
    return jsonb_build_object('status', 'refused', 'code', 'not_found');
  end if;
  if v_booking.status in ('bot_joining', 'human_present', 'in_call') then
    return jsonb_build_object('status', 'refused', 'code', 'booking_dispatched');
  end if;
  -- Live: the claim RPC's definition (an invited or in-progress Meet round that has not lapsed).
  select * into v_round
    from screening_v2.interview_rounds r
   where r.id = v_booking.round_id
   for update;
  if not found
     or v_round.channel <> 'meet'
     or v_round.status not in ('invited', 'in_progress')
     or v_round.expires_at <= p_now then
    return jsonb_build_object('status', 'refused', 'code', 'not_found');
  end if;

  -- The notice for the ROUND's audience, and the form's consent against it.
  -- newest active notice (0142 step 7)
  select t.* into v_template
    from screening_v2.interview_round_consent_templates t
   where t.is_active
     and t.version = (select max(x.version) from screening_v2.interview_round_consent_templates x
                       where x.is_active)
     and t.locale = v_round.consent_locale;
  if not found or jsonb_array_length(v_template.required_consents) = 0 then
    return jsonb_build_object('status', 'refused', 'code', 'consent_stale');
  end if;
  if p_consent ->> 'template_version' <> v_template.version then
    return jsonb_build_object('status', 'refused', 'code', 'consent_stale');
  end if;
  if not (v_template.required_consents <@ (p_consent -> 'consents'))
     or p_consent -> 'in_india' is distinct from 'true'::jsonb then
    return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');
  end if;
  if v_agreement is not null   -- 0163
     and not screening_v2.r1_meet_public_agreement_covers(v_agreement, v_template.required_consents) then   -- 0163
    return jsonb_build_object('status', 'refused', 'code', 'consent_incomplete');   -- 0163
  end if;   -- 0163

  -- The live consent is superseded, never edited in place (as the create's re-link does); the
  -- recording erase trigger (0127) ignores `superseded`.
  update screening_v2.interview_round_consents
     set withdrawn_at = p_now,
         proof = coalesce(proof, '{}'::jsonb)
           || jsonb_build_object('decision', 'superseded', 'superseded_at', p_now)
   where round_id = v_round.id and withdrawn_at is null;
  v_round_id := v_round.id;

  -- The candidate's own consent from the form, exactly as the create writes it.
  insert into screening_v2.interview_round_consents
    (round_id, template_id, consents, proof, granted_at)
  values (v_round_id, v_template.id, v_template.required_consents,
          jsonb_build_object(
            'decision', 'granted', 'captured_at', p_now,
            'template_version', v_template.version, 'locale', v_template.locale,
            'ip_prefix', p_consent ->> 'ip_prefix', 'user_agent', p_consent ->> 'user_agent',
            'source', 'r1_public_booking', 'channel', 'meet',
            'india_location_confirmed', true)
            || case when v_agreement is null then '{}'::jsonb else jsonb_build_object('agreement', v_agreement) end,   -- 0163
          p_now);
  return jsonb_build_object('status', 'ok');
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §5. Privileges and comments.
-- ---------------------------------------------------------------------------------------------
revoke all on function screening_v2.r1_meet_public_agreement_ok(jsonb)
  from public, anon, authenticated, service_role;
comment on function screening_v2.r1_meet_public_agreement_ok(jsonb) is
  '0163: internal. True when a public booking consent''s single-checkbox agreement has the closed '
  'shape {form single_checkbox, version, id, text, items [{type, label}]}. Called only inside the '
  'two security definer functions; executable by no API role, service_role included.';

revoke all on function screening_v2.r1_meet_public_agreement_covers(jsonb, jsonb)
  from public, anon, authenticated, service_role;
comment on function screening_v2.r1_meet_public_agreement_covers(jsonb, jsonb) is
  '0163: internal. True when the agreement''s item types are exactly the given required consent '
  'keys, in any order. Called only inside the two security definer functions; executable by no API '
  'role, service_role included.';

revoke all on function screening_v2.r1_meet_create_round_from_public(uuid, uuid, uuid, text, text, timestamptz, timestamptz, uuid, jsonb, integer, integer, integer, text, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_create_round_from_public(uuid, uuid, uuid, text, text, timestamptz, timestamptz, uuid, jsonb, integer, integer, integer, text, integer, timestamptz)
  to service_role;
comment on function screening_v2.r1_meet_create_round_from_public(uuid, uuid, uuid, text, text, timestamptz, timestamptz, uuid, jsonb, integer, integer, integer, text, integer, timestamptz) is
  'M035: one transaction for a public booking: the R1 round (created through r1_send_round, or a '
  'reusable Meet round re-linked), the candidate_web consent of the form (India tick in the proof, '
  'no attestation; since 0163 the single-checkbox agreement in proof.agreement when the form sent '
  'one), the public booking and its ensure_bot, calendar invite and Ashby tag jobs, under the '
  'candidate and IST-day advisory locks. Answers booked (+result created or relinked) | replayed | '
  'refused (+code) | invalid_request (+field). Service-role only.';

revoke all on function screening_v2.r1_meet_public_reconsent(text, jsonb, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_reconsent(text, jsonb, timestamptz)
  to service_role;
comment on function screening_v2.r1_meet_public_reconsent(text, jsonb, timestamptz) is
  'M035: a fresh candidate_web consent on the newest notice of the round''s audience for a live '
  'public booking, through its manage digest; the live consent is superseded (since 0163 with the '
  'single-checkbox agreement in proof.agreement when the form sent one). Answers ok | refused '
  '(+code) | invalid_request (+field). Service-role only.';

comment on column screening_v2.interview_round_consents.proof is
  'Evidence of the consent decision (decision, captured_at, and per source the notice version, '
  'locale, minimised IP prefix, user agent, channel). A public booking (source r1_public_booking) '
  'given on the single-checkbox form (0163) also has agreement = {form single_checkbox, version, '
  'id, text: the exact sentence ticked, items: the exact points listed}; a public booking row '
  'without agreement was given on the five-box form (one box per item plus the India box). Never '
  'edited except to supersede or withdraw (decision, superseded_at).';
