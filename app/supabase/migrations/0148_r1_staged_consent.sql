set local lock_timeout = '10s';

-- R1 consent notices for the staged role-play (M037 S09), release 2026-12-02.1, SHIPPED INACTIVE.
-- The staged role-play runs 25 minutes and the interview about 35 (owner 2026-11-28: "25 min role
-- play or more is fine."), so the notices of release 2026-10-16.1 (0129), "speaks with you by voice
-- for about 30 minutes", would be wrong once it is on. This release is those two bodies VERBATIM
-- except that one sentence, which reads "for about 35 minutes". Titles and required consents are
-- 0129's. The owner recorded Legal's approval of the change on 2026-11-28 ("i spoke to the legal
-- team and they approved on the consent  settings so please procide"); the sign-off is bound to the
-- two md5 digests in the verification block (§5), as 0129's was.
--
--   §1. The two rows (en-IN, en-IN-x-staff), is_active = false. Every "newest notice" rule
--       (r1_admit_attempt, the M034 Ashby and M035 public creates, prechecks, manage reads and
--       re-consent, and the API's readRoundConsent) takes max(version) over ACTIVE rows only, so an
--       inactive newer release changes nothing: 2026-10-16.1 stays the notice in force, and every
--       consent already given to it stays valid (pinned by r1_staged_consent_assert.sql and
--       r1-migration-0148.test.ts).
--   §2. The rows stay immutable (0115) except for one thing: is_active may change, and only inside
--       r1_select_consent_release (a transaction-local marker, cleared at once). Every other UPDATE
--       and every DELETE is refused exactly as before, with the same message.
--   §3. r1_select_consent_release(expected, target, now): the paused, idempotent selection of the
--       notice in force, 2026-10-16.1 -> 2026-12-02.1 (activation) or back (rollback), and nothing
--       else. It refuses while admission is open, while an R1 session is live, or while a Meet bot
--       is joining or in a call; and it refuses (release_conflict) when the notice in force is not
--       the one named as expected. So if another release (M035's Meet notice, reserved 0145) is in
--       force by then, this release, cut from 0129's text, can never hide it: a combined release is
--       needed.
--   §4. r1_set_staged_rollout(target_mode, now): the one transaction of the final activation
--       ('staged': hold 65 -> 85 through 0147's r1_set_admission_hold, then this notice) and of the
--       rollback ('legacy': both back). Either step refusing undoes the other: all or nothing.
--   §5. r1_staged_readiness(now): read only, counts only (no ids). Whether the staged role-play may
--       start (hold 85, ledger bound 2490 s, this notice in force), and the inventory the paused
--       cutover must reconcile first: live sessions and Meet calls, armed Meet bots without a
--       session, bookings shorter than the staged 45-minute slot that can still run (by source),
--       and pending rounds whose consent is not to this notice (browser, HR-attested Ashby Meet,
--       public Meet) or, for the rollback, is to it.
--
-- What activation means for people already invited (runbook "Staged role-play: consent and
-- bookings"): a browser candidate who consented to 2026-10-16.1 and has not started is asked to
-- consent again (consent_missing -> 409 consent_required; the page shows the new notice). A public
-- booking re-consents on its manage page. An HR-attested Ashby (M034) booking is NOT re-attested by
-- copying the old attestation: complete it under the legacy notice before activation, or HR books
-- it again in Ashby after. Nothing here cancels a booking or touches a consent row.
--
-- Data plus four functions; forward-only; re-runnable (ON CONFLICT DO NOTHING, CREATE OR REPLACE).
-- Nothing is activated: the hold stays 65 and 2026-10-16.1 stays in force.

-- §1. The two rows, inactive.
insert into screening_v2.interview_round_consent_templates
  (version, locale, title, body_md, required_consents, is_active)
values
  (
    '2026-12-02.1',
    'en-IN',
    'AI interview and role-play: notice and consent',
    replace($notice$# AI interview and role-play: notice and consent

You are invited to an AI interview for the Sales Program Advisor role at Interview Kickstart.

Please read this notice before you decide.

The interview starts only after you agree to every item under What you agree to.

## What the interview is
- An AI interviewer, not a person, speaks with you by voice for about 35 minutes.
- It starts with a short introduction and then announces a role-play.
- In the role-play the AI plays a prospective learner considering an Interview Kickstart course.
- You respond as a sales advisor would.
- The hiring team can review and change any result the AI produces.

## What we collect
- Your camera video and your voice.
- A written transcript of the conversation.
- Scores and notes produced by the AI evaluation.
- Technical details such as your device, browser and IP address.

## What you agree to
Each item is a separate agreement. Declining any item means the interview cannot go ahead.
- AI interview: you take part in an AI-led interview that includes a sales role-play.
- Video and audio recording: your camera video and voice may be recorded for the hiring team.
- AI evaluation: an AI system evaluates your interview and may update your application status.
- Data processing: the providers listed below process your data, including outside India.

## About the AI evaluation
- An AI system scores your interview and drafts a recommendation for the hiring team.
- It may automatically update your application status.
- The hiring team can review and change that status.
- You can contest it by contacting the hiring team.

## Who processes your data, and where
- Sarvam AI: converts speech to text and text to speech.
- DeepSeek: the language model behind the AI interviewer and the evaluation.
- DeepSeek processes and stores data in the People's Republic of China, where Chinese law applies.
- DeepSeek receives the text of your conversation. It does not receive your video or voice audio.
- LiveKit: relays live audio and video between your browser and our interview service.
- LiveKit runs on a server we operate at Fly.io (Singapore) or, as a fallback, on LiveKit Cloud.
- Cloudflare R2: stores the video recording, if one is made.
- Fly.io (Singapore): runs the interview service.
- Vercel: hosts the interview web page and passes your requests to our interview service.
- Supabase (Mumbai, India): stores your records.
- The Interview Kickstart hiring team can view your interview, transcript, scores and recording.

## How long we keep it
- Video recording: 90 days, then it is deleted.
- Transcript and scores: kept for as long as recruitment and legal purposes require.
- No fixed automatic deletion date applies to the transcript and scores at present.
- Providers may keep their own copies for a limited time under their own policies.

## Withdraw your consent
- You can withdraw at any time, before or during the interview.
- Use the withdraw option on your interview page, or contact the hiring team.
- If you withdraw during the interview, it stops straight away.
- We then delete any video recording of you.
- After you withdraw, we will not score the interview or change your application status from it.
- Withdrawing will not count against you.
- Withdrawal does not undo processing that already took place.

## If you prefer not to take part
- Taking part is your choice, and you can decline.
- If you decline, the hiring team will arrange a human interview with you instead.
- This also applies if you prefer not to use your camera or not to be evaluated by AI.

## Contact and your rights
- You can ask to access, correct or delete your data, and to contest an AI evaluation.
- Contact the Interview Kickstart hiring team that sent you this link.
- Reply to the message that contained the link.
- Send questions and complaints about your data to the same contact first.
- If you are not satisfied, you can complain to the Data Protection Board of India.

## Your agreement
By agreeing to an item you confirm that you have read this notice.$notice$, chr(13), ''),
    '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb,
    false
  ),
  (
    '2026-12-02.1',
    'en-IN-x-staff',
    'AI interview dry run for staff: notice and consent',
    replace($notice$# AI interview dry run for staff: notice and consent

This is an internal dry run of Interview Kickstart's AI interview for Sales Program Advisors.

The project team runs it to test and tune the interview and its scoring.

It is not a real job application, and no hiring decision is made about you from it.

Please read this notice before you decide.

The dry run starts only after you agree to every item under What you agree to.

## What the dry run is
- An AI interviewer, not a person, speaks with you by voice for about 35 minutes.
- It starts with a short introduction and then announces a role-play.
- In the role-play the AI plays a prospective learner considering an Interview Kickstart course.
- You respond as a sales advisor would.
- Please do not share confidential company information or other people's personal data.

## What we collect
- Your camera video and your voice.
- A written transcript of the conversation.
- Scores and notes produced by the AI evaluation.
- Technical details such as your device, browser and IP address.

## What you agree to
Each item is a separate agreement. Declining any item means the dry run cannot go ahead.
- AI interview: you take part in an AI-led interview that includes a sales role-play.
- Video and audio recording: your camera video and voice may be recorded for the project team.
- AI evaluation: an AI system evaluates your dry run for the project team to review.
- Data processing: the providers listed below process your data, including outside India.

## About the AI evaluation
- An AI system scores your dry run and drafts a recommendation.
- The project team uses it to check and tune the scoring.
- It is not used to make any decision about you.

## Who processes your data, and where
- Sarvam AI: converts speech to text and text to speech.
- DeepSeek: the language model behind the AI interviewer and the evaluation.
- DeepSeek processes and stores data in the People's Republic of China, where Chinese law applies.
- DeepSeek receives the text of your conversation. It does not receive your video or voice audio.
- LiveKit: relays live audio and video between your browser and our interview service.
- LiveKit runs on a server we operate at Fly.io (Singapore) or, as a fallback, on LiveKit Cloud.
- Cloudflare R2: stores the video recording, if one is made.
- Fly.io (Singapore): runs the interview service.
- Vercel: hosts the interview web page and passes your requests to our interview service.
- Supabase (Mumbai, India): stores your records.
- The Interview Kickstart project team can view your dry run, transcript, scores and recording.

## How long we keep it
- Video recording: 90 days, then it is deleted.
- Transcript and scores: kept while the project team needs them to test and tune the interview.
- No fixed automatic deletion date applies to the transcript and scores at present.
- Providers may keep their own copies for a limited time under their own policies.

## Withdraw your consent
- You can withdraw at any time, before or during the dry run.
- Use the withdraw option on your interview page, or contact the project team.
- If you withdraw during the dry run, it stops straight away.
- We then delete any video recording of you.
- After you withdraw, we will not score the dry run or use it to test or tune the interview.
- Withdrawing will not count against you.
- Withdrawal does not undo processing that already took place.

## If you prefer not to take part
- Taking part is voluntary, and you can decline.
- If you decline, tell the project team and you will not be asked to take part.

## Contact and your rights
- You can ask to access, correct or delete your data.
- Contact the Interview Kickstart project team member who sent you this link.
- Reply to the message that contained the link.
- Send questions and complaints about your data to the same contact first.
- If you are not satisfied, you can complain to the Data Protection Board of India.

## Your agreement
By agreeing to an item you confirm that you have read this notice.$notice$, chr(13), ''),
    '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb,
    false
  )
on conflict (version, locale) do nothing;

-- §2. Immutable, except is_active inside r1_select_consent_release. 0115's message is kept.
create or replace function screening_v2.prevent_interview_round_consent_template_mutation()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  if tg_op = 'UPDATE'
     and coalesce(current_setting('screening_v2.r1_consent_release_change', true), '') = 'on'
     and (to_jsonb(new) - 'is_active') = (to_jsonb(old) - 'is_active') then
    return new;
  end if;
  raise exception 'interview_round_consent_templates are immutable: % is not permitted', tg_op
    using errcode = 'P0001';
end;
$$;

-- §3. The notice in force: 2026-10-16.1 <-> 2026-12-02.1, paused, idempotent.
create or replace function screening_v2.r1_select_consent_release(
  p_expected_version text,
  p_target_version text,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_legacy constant text := '2026-10-16.1';
  c_staged constant text := '2026-12-02.1';
  v_settings screening_v2.r1_settings%rowtype;
  v_current text;
  v_live integer;
  v_meet_live integer;
  v_rows integer;
  v_after text;
begin
  if p_expected_version is null or p_target_version is null or p_now is null
     or not ((p_expected_version = c_legacy and p_target_version = c_staged)
          or (p_expected_version = c_staged and p_target_version = c_legacy)) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  -- The first lock of admission and of every capacity writer: none of them reads the notice while
  -- it changes.
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found then
    return jsonb_build_object('status', 'settings_missing');
  end if;
  perform 1 from screening_v2.interview_round_consent_templates
   where version in (c_legacy, c_staged)
   order by version, locale
   for update;
  select max(version) into v_current
    from screening_v2.interview_round_consent_templates where is_active;
  if v_current = p_target_version then
    return jsonb_build_object('status', 'ok', 'changed', false, 'version', v_current);
  end if;
  if v_current is distinct from p_expected_version then
    return jsonb_build_object('status', 'release_conflict', 'version', v_current);
  end if;
  if not v_settings.paused then
    return jsonb_build_object('status', 'not_paused', 'version', v_current);
  end if;
  select count(*) into v_live
    from screening_v2.call_sessions s
   where s.interview_round_id is not null and s.status in ('created', 'waiting', 'in_progress');
  if v_live > 0 then
    return jsonb_build_object('status', 'sessions_live', 'live_sessions', v_live);
  end if;
  select count(*) into v_meet_live
    from screening_v2.r1_meet_bookings b
   where b.status in ('bot_joining', 'human_present', 'in_call');
  if v_meet_live > 0 then
    return jsonb_build_object('status', 'meet_live', 'live_bookings', v_meet_live);
  end if;
  -- Both audiences of the target ship together, with the keys of the release they replace.
  select count(*) into v_rows
    from screening_v2.interview_round_consent_templates t
    join screening_v2.interview_round_consent_templates b
      on b.locale = t.locale and b.version = p_expected_version
   where t.version = p_target_version
     and t.locale in ('en-IN', 'en-IN-x-staff')
     and t.required_consents = b.required_consents
     and jsonb_array_length(t.required_consents) > 0;
  if v_rows <> 2 then
    return jsonb_build_object('status', 'release_unavailable', 'version', v_current);
  end if;

  perform set_config('screening_v2.r1_consent_release_change', 'on', true);
  if p_target_version = c_staged then
    update screening_v2.interview_round_consent_templates
       set is_active = true
     where version = c_staged and not is_active;
  else
    -- Rollback: the legacy rows were never deactivated, so turning the staged rows off is enough.
    update screening_v2.interview_round_consent_templates
       set is_active = false
     where version = c_staged and is_active;
  end if;
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);

  select max(version) into v_after
    from screening_v2.interview_round_consent_templates where is_active;
  if v_after is distinct from p_target_version
     or (select count(*) from screening_v2.interview_round_consent_templates
          where version = p_target_version and is_active) <> 2 then
    raise exception 'r1_select_consent_release: % is not in force for both audiences (found %)',
      p_target_version, v_after;
  end if;
  return jsonb_build_object(
    'status', 'ok',
    'changed', true,
    'previous_version', p_expected_version,
    'version', p_target_version
  );
end;
$$;

-- §4. The final activation ('staged') and its rollback ('legacy') as one transaction.
create or replace function screening_v2.r1_set_staged_rollout(
  p_target_mode text,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_legacy constant text := '2026-10-16.1';
  c_staged constant text := '2026-12-02.1';
  v_staged boolean;
  v_hold jsonb;
  v_notice jsonb;
  v_refusal jsonb;
begin
  if p_target_mode is null or p_now is null or p_target_mode not in ('staged', 'legacy') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_staged := p_target_mode = 'staged';
  begin
    v_hold := screening_v2.r1_set_admission_hold(
      case when v_staged then 65 else 85 end, case when v_staged then 85 else 65 end, p_now);
    if v_hold->>'status' is distinct from 'ok' then
      v_refusal := jsonb_build_object('status', 'hold_refused', 'hold', v_hold);
      raise exception 'r1_set_staged_rollout refused';
    end if;
    v_notice := screening_v2.r1_select_consent_release(
      case when v_staged then c_legacy else c_staged end,
      case when v_staged then c_staged else c_legacy end, p_now);
    if v_notice->>'status' is distinct from 'ok' then
      v_refusal := jsonb_build_object('status', 'notice_refused', 'notice', v_notice);
      raise exception 'r1_set_staged_rollout refused';
    end if;
  exception when raise_exception then
    -- The block's savepoint is rolled back: a re-priced hold never outlives a refused notice.
    if v_refusal is null then
      raise;
    end if;
    return v_refusal;
  end;
  return jsonb_build_object(
    'status', 'ok',
    'mode', p_target_mode,
    'changed', coalesce((v_hold->>'changed')::boolean, false)
               or coalesce((v_notice->>'changed')::boolean, false),
    'hold', v_hold,
    'notice', v_notice
  );
end;
$$;

-- §5. Readiness and the cutover inventory. Read only; counts, never ids.
create or replace function screening_v2.r1_staged_readiness(p_now timestamptz default now())
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_staged constant text := '2026-12-02.1';
  c_slot interval := interval '45 minutes';
  v_settings screening_v2.r1_settings%rowtype;
  v_current text;
  v_staged_rows integer;
  v_bound numeric;
  v_hold integer;
  v_ready boolean;
  v_inventory jsonb;
begin
  if p_now is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_settings from screening_v2.r1_settings where singleton;
  v_hold := screening_v2.r1_current_hold_minutes();
  v_bound := screening_v2.r1_usage_max_seconds();
  select max(version) into v_current
    from screening_v2.interview_round_consent_templates where is_active;
  select count(*) into v_staged_rows
    from screening_v2.interview_round_consent_templates
   where version = c_staged and is_active and locale in ('en-IN', 'en-IN-x-staff');
  v_ready := v_hold = 85 and v_bound = 2490 and v_current = c_staged and v_staged_rows = 2;
  select jsonb_build_object(
    'live_sessions', (select count(*) from screening_v2.call_sessions s
                       where s.interview_round_id is not null
                         and s.status in ('created', 'waiting', 'in_progress')),
    'meet_live', (select count(*) from screening_v2.r1_meet_bookings b
                   where b.status in ('bot_joining', 'human_present', 'in_call')),
    'meet_armed_without_session', (select count(*) from screening_v2.r1_meet_bookings b
                                    where b.status = 'bot_scheduled' and b.session_id is null
                                      and (b.recall_bot_id is not null
                                           or b.ticket_digest is not null)
                                      and b.end_at > p_now),
    -- Every booking that can still run, not just the armed ones: a booking blocked during the
    -- paused cutover (paused, capacity_exhausted, bot_cap_reached, slot_too_far) or still
    -- unmatched is re-driven later. Only the four terminal statuses are left out.
    'short_slots', (select jsonb_build_object(
                      'ashby', count(*) filter (where b.source = 'ashby'),
                      'public_page', count(*) filter (where b.source = 'public_page'))
                      from screening_v2.r1_meet_bookings b
                     where b.status not in ('completed', 'cancelled', 'failed', 'drained')
                       and b.end_at > p_now and b.end_at - b.start_at < c_slot)
  ) into v_inventory;
  -- Pending rounds by the release their live consent is to: activation re-asks those NOT on the
  -- staged notice, the rollback those ON it (2026-10-16.1 is in force again; their grant lapses).
  with pending as (
    select t.version = c_staged as on_staged, r.channel, m.source
      from screening_v2.interview_rounds r
      join screening_v2.interview_round_consents c on c.round_id = r.id and c.withdrawn_at is null
      join screening_v2.interview_round_consent_templates t on t.id = c.template_id
      left join lateral (
        select b.source from screening_v2.r1_meet_bookings b
         where b.round_id = r.id
           and b.status not in ('completed', 'cancelled', 'failed', 'drained')
         order by b.start_at desc
         limit 1) m on true
     where r.status in ('invited', 'in_progress')
  )
  select v_inventory || jsonb_build_object(
    'consent_not_on_staged_release', jsonb_build_object(
      'browser', count(*) filter (where not on_staged and channel = 'browser'),
      'meet_ashby', count(*) filter (where not on_staged and channel = 'meet' and source = 'ashby'),
      'meet_public', count(*) filter (where not on_staged and channel = 'meet'
                                        and source = 'public_page'),
      'meet_unbooked', count(*) filter (where not on_staged and channel = 'meet'
                                          and source is null)),
    'consent_on_staged_release', jsonb_build_object(
      'browser', count(*) filter (where on_staged and channel = 'browser'),
      'meet_ashby', count(*) filter (where on_staged and channel = 'meet' and source = 'ashby'),
      'meet_public', count(*) filter (where on_staged and channel = 'meet'
                                        and source = 'public_page'),
      'meet_unbooked', count(*) filter (where on_staged and channel = 'meet'
                                          and source is null)))
    into v_inventory
    from pending;
  return jsonb_build_object(
    'status', 'ok',
    'ready', coalesce(v_ready, false),
    'hold_minutes', v_hold,
    'usage_max_seconds', v_bound,
    'notice_in_force', v_current,
    'staged_release', c_staged,
    'paused', coalesce(v_settings.paused, false),
    'inventory', v_inventory
  );
end;
$$;

comment on function screening_v2.r1_select_consent_release(text, text, timestamptz) is
  'M037 S09: the paused, idempotent selection of the R1 notice in force, 2026-10-16.1 -> '
  '2026-12-02.1 (staged) or back. Owner only: no EXECUTE for any API role.';
comment on function screening_v2.r1_set_staged_rollout(text, timestamptz) is
  'M037 S09: the staged activation (hold 65 -> 85, notice 2026-12-02.1) or its rollback, all or '
  'nothing. Owner only: no EXECUTE for any API role.';
comment on function screening_v2.r1_staged_readiness(timestamptz) is
  'M037 S09: read only, counts only. Whether the staged role-play may start, and the cutover '
  'inventory (live calls, armed bots, short slots, consents not on the staged notice). '
  'service_role only.';

revoke all on function screening_v2.r1_select_consent_release(text, text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_set_staged_rollout(text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_staged_readiness(timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_staged_readiness(timestamptz) to service_role;

-- Verification (read-only): exactly the two shipped rows at this release, both INACTIVE, the signed
-- bodies (md5), 0129's titles and keys, and 2026-10-16.1 still active for both audiences.
do $verify$
declare
  v_release constant text := '2026-12-02.1';
  v_in_force constant text := '2026-10-16.1';
  v_candidate_md5 constant text := 'e8f74c283fd65622f5ab75a78294f8cf';
  v_staff_md5 constant text := '45a13ddf60e50ee654467370cd66ac65';
  v_rows integer;
  v_active integer;
  v_in_force_rows integer;
begin
  select count(*), count(*) filter (where is_active)
    into v_rows, v_active
    from screening_v2.interview_round_consent_templates
   where version = v_release;
  if v_rows <> 2 then
    raise exception '0148: expected exactly 2 rows at version %, found %', v_release, v_rows;
  end if;
  if not exists (
    select 1
      from screening_v2.interview_round_consent_templates t
      join screening_v2.interview_round_consent_templates b
        on b.version = v_in_force and b.locale = t.locale
     where t.version = v_release and t.locale = 'en-IN'
       and t.title = b.title and t.required_consents = b.required_consents
       and md5(t.body_md) = v_candidate_md5
  ) then
    raise exception '0148: the en-IN row at version % is not the shipped candidate notice',
      v_release;
  end if;
  if not exists (
    select 1
      from screening_v2.interview_round_consent_templates t
      join screening_v2.interview_round_consent_templates b
        on b.version = v_in_force and b.locale = t.locale
     where t.version = v_release and t.locale = 'en-IN-x-staff'
       and t.title = b.title and t.required_consents = b.required_consents
       and md5(t.body_md) = v_staff_md5
  ) then
    raise exception '0148: the en-IN-x-staff row at version % is not the shipped staff notice',
      v_release;
  end if;
  -- Shipped inactive. A re-run after the paused activation finds both rows active: that is the
  -- selection, not a second release, so the check accepts 0 or 2 (never 1).
  if v_active not in (0, 2) then
    raise exception '0148: version % is active for % of 2 audiences', v_release, v_active;
  end if;
  -- The release it was cut from is still there for both audiences, active (0129, immutable). If a
  -- later release (M035's 0145) is in force instead, this migration still applies, but
  -- r1_select_consent_release refuses to activate it (release_conflict): see §3.
  select count(*) into v_in_force_rows
    from screening_v2.interview_round_consent_templates
   where version = v_in_force and is_active;
  if v_in_force_rows <> 2 then
    raise exception '0148: % is not active for both audiences (found %)',
      v_in_force, v_in_force_rows;
  end if;
end;
$verify$;

notify pgrst, 'reload schema';
