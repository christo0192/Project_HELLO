-- LEGAL DRAFT, NOT APPROVED. Do not merge or deploy until the owner and Legal approve the exact
-- text of BOTH bodies below in writing. The PR stays a draft until then (M035 S10, D-M035-8).
--
-- R1 consent notices, release 2026-12-01.1 (the version is set at merge; it must sort after every
-- shipped release): the notices of release 2026-10-16.1 (0129) describe only the browser interview
-- ("Your camera video and your voice", "your interview page"). R1 now also runs in a Google Meet,
-- booked on our public booking page (M035) or by the hiring team in Ashby (M034). The AI joins it
-- as a GUEST participant named "Lexy" (Meet may show it as not signed in or unverified), only
-- audio is used and recorded (by our service, not by Google), Recall.ai (Tokyo) runs the AI
-- participant and Google (Meet, Calendar) hosts the meeting. Facts that hold for a booking-page
-- booking only are scoped "If you booked on our booking page": Lexy's account organises the Meet
-- (an Ashby Meet is organised by the HR scheduler, D-M034-11), the meeting is OPEN to anyone with
-- the link (an Ashby Meet's access is runbook item B3, a question for Legal), and the manage link
-- in the invitation cancels and withdraws (refused in the last R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES
-- = 30 before the start; an Ashby invitation has none). One template set serves EVERY channel
-- (browser, Ashby Meet, public Meet) and both audiences, so every sentence is true for each.
-- Titles and required consents are 0129's; the interviewer is Lexy (D-M035-11), never Dex.
--
-- OPEN QUESTIONS FOR LEGAL. Where a fact is unknown the body carries a line of the exact form
-- "- [Question for Legal: ...]". No legal claim is invented. Before merge every such line is
-- replaced by approved text (or removed), this LEGAL DRAFT header is removed, and the two md5
-- digests below and in app/supabase/tests/r1_foundation_assert.sql are refreshed; the API test
-- r1-meet-consent-notice-migration.test.ts then requires that no question is left.
--
-- DATA ONLY, like 0123 and 0129: one INSERT of two rows and one read-only verification block.
--
-- Rules carried over from 0123 (read its header):
--   * the rows are immutable (0115's trigger), so a wording change is a NEW release, never an edit;
--   * r1_admit_attempt accepts a consent only to the GREATEST active version, so BOTH audience rows
--     (en-IN, en-IN-x-staff) ship together at the same, greater version. 2026-12-01.1 sorts after
--     2026-10-16.1 as text. The 0129 rows stay (immutable) but stop being authoritative: a person
--     who consented to 2026-10-16.1 and has not started yet is asked to consent again
--     (consent_missing -> 409 consent_required, and the page shows the current notice). An
--     HR-attested Meet booking (M034) is NOT re-attested: HR re-books it in Ashby. A public
--     booking re-consents on its manage page (r1_meet_public_reconsent, through S06's route
--     POST /api/r1/book/manage/consent: merge S06 before this release). See the runbook note
--     "Consent template releases" (docs/runbooks/r1-operations.md) before deploying;
--   * SIGN-OFF: Legal and the owner sign off the exact two bodies, bound to the md5 digests in the
--     verification block below. These are new digests: the 0129 sign-off does not carry over, so
--     this release needs its own sign-off before it is deployed.
--   * NUMBER: 0145 was reserved for this slice. If other migrations merge while this waits, keep
--     the release after every shipped one, renumber to the next free number before merge and
--     record it in the M035 contracts change log (section 9).
-- The per-purpose labels shown at the point of consent are in app/api/src/lib/r1/consent-items.ts
-- (per locale, not per release) with the web fallback in app/web/src/lib/r1/r1-notice-text.ts.
-- This release CHANGES the recording label in both ("my voice, and my camera video on the
-- interview web page"): the old "camera video and voice" is false for a Google Meet. Legal signs
-- off those labels with these two bodies (pinned by r1-meet-consent-notice-migration.test.ts).
set local lock_timeout = '10s';

insert into screening_v2.interview_round_consent_templates
  (version, locale, title, body_md, required_consents, is_active)
values
  (
    '2026-12-01.1',
    'en-IN',
    'AI interview and role-play: notice and consent',
    replace($notice$# AI interview and role-play: notice and consent

You are invited to an AI interview for the Sales Program Advisor role at Interview Kickstart.

Please read this notice before you decide.

The interview starts only after you agree to every item under What you agree to.

## What the interview is
- An AI interviewer named Lexy, not a person, speaks with you by voice for about 30 minutes.
- It starts with a short introduction and then announces a role-play.
- In the role-play the AI plays a prospective learner considering an Interview Kickstart course.
- You respond as a sales advisor would.
- The hiring team can review and change any result the AI produces.

## Where the interview takes place
- The interview takes place either on our interview web page or in a Google Meet.
- Your invitation tells you which one is yours.
- On our interview web page, the page uses your camera and microphone.
- In a Google Meet, only your voice is used. You do not need to turn on your camera.
- If you booked on our booking page, the Google Meet is organised by Lexy's account.
- Lexy's account is in our company Google Workspace.
- If someone else booked the Google Meet for you, it is organised by the person who booked it.
- [Question for Legal: should the notice name the Workspace domain the invitation comes from?]
- The AI joins the Google Meet as a guest participant named "Lexy".
- Google Meet may show Lexy as not signed in or as unverified. That is expected.
- If you booked on our booking page, the meeting is open to anyone who has its link.
- [Question for Legal: what must we say about who can join a Google Meet someone else booked?]
- Do not share the meeting link with anyone.
- [Question for Legal: what must we say about other people who join the open meeting?]
- Our service records the interview, not Google. Google Meet's own recording is not used.

## What we collect
- On our interview web page: your camera video and your voice.
- In a Google Meet: your voice, the names shown in the meeting, and when people join and leave.
- A written transcript of the conversation.
- Scores and notes produced by the AI evaluation.
- Technical details such as your device, browser and IP address.
- For a Google Meet: the email address the hiring team holds for you, to send the invitation.
- On our booking page, what you type is used to find your application.
- We do not store what you type in readable form.
- To protect the page from abuse, we keep coded values of your email, mobile number and IP address.
- We keep those coded values for a short time only.
- [Question for Legal: should the notice say how long the coded values are kept (two days now)?]

## What you agree to
Each item is a separate agreement. Declining any item means the interview cannot go ahead.
- AI interview: you take part in an AI-led interview that includes a sales role-play.
- Video and audio recording: your voice, and your camera video on our web page, may be recorded.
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
- LiveKit: relays the live audio and video of the interview to and from our interview service.
- LiveKit runs on a server we operate at Fly.io (Singapore) or, as a fallback, on LiveKit Cloud.
- Google (Google Meet and Google Calendar): hosts the Google Meet and sends its invitation.
- [Question for Legal: should the notice name where Google processes Meet and Calendar data?]
- Recall.ai (Tokyo, Japan): runs the AI participant in the Google Meet and carries its audio.
- Recall.ai is set to keep no audio, video or transcript of the meeting.
- Recall.ai keeps the names shown in the meeting, and when people join and leave, for one hour.
- [Question for Legal: does the transfer to Recall.ai in Japan need its own statement?]
- Cloudflare R2: stores the video or audio recording, if one is made.
- Fly.io (Singapore): runs the interview service.
- Vercel: hosts the interview web page and passes your requests to our interview service.
- Vercel also hosts the booking page and the page that manages your booking.
- Supabase (Mumbai, India): stores your records.
- The Interview Kickstart hiring team can view your interview, transcript, scores and recording.

## How long we keep it
- Video or audio recording: 90 days, then it is deleted.
- Transcript and scores: kept for as long as recruitment and legal purposes require.
- No fixed automatic deletion date applies to the transcript and scores at present.
- Booking page invitations: Lexy's calendar event is deleted about 30 days after the interview.
- Providers may keep their own copies for a limited time under their own policies.

## Withdraw your consent
- You can withdraw at any time, before or during the interview.
- On our interview web page, use the withdraw option, or contact the hiring team.
- If you booked on our booking page, use the manage link in your invitation to cancel and withdraw.
- The manage link cannot cancel in the last 30 minutes before the start: contact the hiring team.
- [Question for Legal: is contacting the team enough as the way to withdraw in those 30 minutes?]
- If someone else booked your Google Meet, contact the hiring team to withdraw.
- [Question for Legal: how should a candidate withdraw during the Google Meet call itself?]
- If you withdraw during the interview, it stops straight away.
- We then delete any video or audio recording of you.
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
    true
  ),
  (
    '2026-12-01.1',
    'en-IN-x-staff',
    'AI interview dry run for staff: notice and consent',
    replace($notice$# AI interview dry run for staff: notice and consent

This is an internal dry run of Interview Kickstart's AI interview for Sales Program Advisors.

The project team runs it to test and tune the interview and its scoring.

It is not a real job application, and no hiring decision is made about you from it.

Please read this notice before you decide.

The dry run starts only after you agree to every item under What you agree to.

## What the dry run is
- An AI interviewer named Lexy, not a person, speaks with you by voice for about 30 minutes.
- It starts with a short introduction and then announces a role-play.
- In the role-play the AI plays a prospective learner considering an Interview Kickstart course.
- You respond as a sales advisor would.
- Please do not share confidential company information or other people's personal data.

## Where the dry run takes place
- The dry run takes place either on our interview web page or in a Google Meet.
- Your invitation tells you which one is yours.
- On our interview web page, the page uses your camera and microphone.
- In a Google Meet, only your voice is used. You do not need to turn on your camera.
- If you booked on our booking page, the Google Meet is organised by Lexy's account.
- Lexy's account is in our company Google Workspace.
- If someone else booked the Google Meet for you, it is organised by the person who booked it.
- [Question for Legal: should the notice name the Workspace domain the invitation comes from?]
- The AI joins the Google Meet as a guest participant named "Lexy".
- Google Meet may show Lexy as not signed in or as unverified. That is expected.
- If you booked on our booking page, the meeting is open to anyone who has its link.
- [Question for Legal: what must we say about who can join a Google Meet someone else booked?]
- Do not share the meeting link with anyone.
- [Question for Legal: what must we say about other people who join the open meeting?]
- Our service records the dry run, not Google. Google Meet's own recording is not used.

## What we collect
- On our interview web page: your camera video and your voice.
- In a Google Meet: your voice, the names shown in the meeting, and when people join and leave.
- A written transcript of the conversation.
- Scores and notes produced by the AI evaluation.
- Technical details such as your device, browser and IP address.
- For a Google Meet: the email address we hold for you, to send the invitation.
- On our booking page, what you type is used to find your application.
- We do not store what you type in readable form.
- To protect the page from abuse, we keep coded values of your email, mobile number and IP address.
- We keep those coded values for a short time only.
- [Question for Legal: should the notice say how long the coded values are kept (two days now)?]

## What you agree to
Each item is a separate agreement. Declining any item means the dry run cannot go ahead.
- AI interview: you take part in an AI-led interview that includes a sales role-play.
- Video and audio recording: your voice, and your camera video on our web page, may be recorded.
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
- LiveKit: relays the live audio and video of the interview to and from our interview service.
- LiveKit runs on a server we operate at Fly.io (Singapore) or, as a fallback, on LiveKit Cloud.
- Google (Google Meet and Google Calendar): hosts the Google Meet and sends its invitation.
- [Question for Legal: should the notice name where Google processes Meet and Calendar data?]
- Recall.ai (Tokyo, Japan): runs the AI participant in the Google Meet and carries its audio.
- Recall.ai is set to keep no audio, video or transcript of the meeting.
- Recall.ai keeps the names shown in the meeting, and when people join and leave, for one hour.
- [Question for Legal: does the transfer to Recall.ai in Japan need its own statement?]
- Cloudflare R2: stores the video or audio recording, if one is made.
- Fly.io (Singapore): runs the interview service.
- Vercel: hosts the interview web page and passes your requests to our interview service.
- Vercel also hosts the booking page and the page that manages your booking.
- Supabase (Mumbai, India): stores your records.
- The Interview Kickstart project team can view your dry run, transcript, scores and recording.

## How long we keep it
- Video or audio recording: 90 days, then it is deleted.
- Transcript and scores: kept while the project team needs them to test and tune the interview.
- No fixed automatic deletion date applies to the transcript and scores at present.
- Booking page invitations: Lexy's calendar event is deleted about 30 days after the interview.
- Providers may keep their own copies for a limited time under their own policies.

## Withdraw your consent
- You can withdraw at any time, before or during the dry run.
- On our interview web page, use the withdraw option, or contact the project team.
- If you booked on our booking page, use the manage link in your invitation to cancel and withdraw.
- The manage link cannot cancel in the last 30 minutes before the start: contact the project team.
- [Question for Legal: is contacting the team enough as the way to withdraw in those 30 minutes?]
- If someone else booked your Google Meet, contact the project team to withdraw.
- [Question for Legal: how should a participant withdraw during the Google Meet call itself?]
- If you withdraw during the dry run, it stops straight away.
- We then delete any video or audio recording of you.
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
    true
  )
on conflict (version, locale) do nothing;

-- Verification (read-only), as in 0123 and 0129: exactly the two shipped rows at this release, the
-- signed bodies (md5), the four keys, and this release is the greatest active version.
do $verify$
declare
  v_release constant text := '2026-12-01.1';
  v_keys constant jsonb :=
    '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb;
  v_candidate_md5 constant text := '9a82962961515c8497a5e4d71554897a';
  v_staff_md5 constant text := 'e6b23545add4c16a3e9c33326d31f203';
  v_rows integer;
  v_active integer;
  v_newest text;
begin
  select count(*), count(*) filter (where is_active)
    into v_rows, v_active
    from screening_v2.interview_round_consent_templates
   where version = v_release;
  if v_rows <> 2 or v_active <> 2 then
    raise exception '0145: expected exactly 2 active rows at version %, found % rows, % active',
      v_release, v_rows, v_active;
  end if;
  if not exists (
    select 1
      from screening_v2.interview_round_consent_templates
     where version = v_release and locale = 'en-IN' and is_active
       and required_consents = v_keys and md5(body_md) = v_candidate_md5
  ) then
    raise exception '0145: the en-IN row at version % is not the shipped candidate notice',
      v_release;
  end if;
  if not exists (
    select 1
      from screening_v2.interview_round_consent_templates
     where version = v_release and locale = 'en-IN-x-staff' and is_active
       and required_consents = v_keys and md5(body_md) = v_staff_md5
  ) then
    raise exception '0145: the en-IN-x-staff row at version % is not the shipped staff notice',
      v_release;
  end if;
  select max(version) into v_newest
    from screening_v2.interview_round_consent_templates
   where is_active;
  if v_newest is distinct from v_release then
    raise exception '0145: version % is not the greatest active template version (found %)',
      v_release, v_newest;
  end if;
end;
$verify$;
