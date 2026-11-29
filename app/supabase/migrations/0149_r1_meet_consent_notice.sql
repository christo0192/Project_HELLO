set local lock_timeout = '10s';

-- LEGAL DRAFT, NOT APPROVED. Do not merge or deploy until the owner and Legal approve the exact
-- text of all FOUR bodies below in writing. The PR stays a draft until then (M035 S10, D-M035-8).
--
-- R1 consent notices that describe the Google Meet interview with Lexy (M035 S10), SHIPPED
-- INACTIVE. The notices in force describe only the browser interview ("Your camera video and your
-- voice", "your interview page"). R1 also runs in a Google Meet, booked on our public booking page
-- (M035) or by the hiring team in Ashby (M034). The AI joins it as a GUEST participant named "Lexy"
-- (Meet may show it as not signed in or unverified), only audio is used and recorded (by our
-- service, not by Google), Recall.ai (Tokyo) runs the AI participant and Google (Meet, Calendar)
-- hosts the meeting. Facts that hold for a booking-page booking only are scoped "If you booked on
-- our booking page": Lexy's account organises the Meet (an Ashby Meet is organised by the HR
-- scheduler, D-M034-11), the meeting is OPEN to anyone with the link (an Ashby Meet's access is
-- runbook item B3, a question for Legal), and the manage link in the invitation cancels and
-- withdraws (refused in the last R1_MEET_PUBLIC_MANAGE_CUTOFF_MINUTES = 30 before the start; an
-- Ashby invitation has none). One template set serves EVERY channel (browser, Ashby Meet, public
-- Meet) and both audiences, so every sentence is true for each. Titles and required consents are
-- 0129's; the interviewer is Lexy (D-M035-11), never Dex.
--
-- Meet wording is a second axis next to M037's interview length (0148), so it ships as TWO
-- releases, and the notice in force is always one corner of this square:
--
--                     Meet wording off        Meet wording on
--   legacy (30 min)   2026-10-16.1 (0129)     2026-12-03.1 (this file)
--   staged (35 min)   2026-12-02.1 (0148)     2026-12-03.2 (this file)
--
-- 2026-12-03.1 is 0129's two bodies with the Meet sentences (the text of the M035 S10 draft; in
-- the staff body two Meet lines say "the dry run", as the rest of the staff notice does).
-- 2026-12-03.2 is 0148's two bodies with the SAME Meet sentences: per audience it is 2026-12-03.1
-- with only "for about 30 minutes" changed to "for about 35 minutes", exactly as 0148 is to 0129.
-- The version strings live in ONE place, r1_consent_release_for (§1); bump them there (and in the
-- table above), and in the API and web constants (app/api/src/lib/r1/consent-releases.ts and
-- app/web/src/lib/r1/r1-notice-text.ts), keeping both after 2026-12-02.1.
--
--   §1. r1_consent_release_for(staged, meet): the version of each corner. The one place.
--   §2. The four rows (two releases x en-IN, en-IN-x-staff), is_active = false. Every "newest
--       notice" rule (r1_admit_attempt, the M034 Ashby and M035 public creates, prechecks, manage
--       reads and re-consent, and the API's readRoundConsent) takes max(version) over ACTIVE rows
--       only, so the inactive rows change nothing: on a fresh database 2026-10-16.1 stays in force,
--       in production 2026-12-02.1 does, and the hold is not touched.
--   §3. r1_select_consent_release(expected, target, now), replaced: one step along an EDGE of the
--       square (the length within one Meet wording, or the Meet wording within one length), never a
--       diagonal and never any other release; paused, idempotent, the same guards and statuses as
--       0148. It keeps exactly one release above 2026-10-16.1 active (the legacy rows, like 0123's,
--       are never turned off), so the corner selected is the greatest active version, which is the
--       only property the version ORDER has to give. A state that is not a clean corner (a second
--       release above 2026-10-16.1 active, or one audience without the other) is release_conflict,
--       never ok and never stepped from. It stays the only place is_active may change (0148's
--       trigger, unchanged).
--   §4. r1_set_meet_notice('on' | 'off', now), new: the owner's switch for the Meet wording. It
--       keeps the length in force and moves only the Meet wording, through §3.
--   §5. r1_set_staged_rollout('staged' | 'legacy', now), replaced: 0148's all-or-nothing hold and
--       notice, now moving the length within the Meet wording in force, so neither the activation
--       nor the rollback ever drops the Meet wording or leaves a length sentence the engine does
--       not run.
--   §6. r1_staged_readiness(now), replaced: ready under either staged notice (2026-12-02.1 or
--       2026-12-03.2, the one of the Meet wording in force), and the inventory is against that one.
--
-- What switching the Meet wording means for people already invited (runbook "Consent template
-- releases"): a browser candidate who consented to the notice in force and has not started is asked
-- to consent again (consent_missing -> 409 consent_required; the page shows the new notice). A
-- public booking re-consents on its manage page (r1_meet_public_reconsent, S06's
-- POST /api/r1/book/manage/consent). An HR-attested Ashby (M034) booking is NOT re-attested: HR
-- books it again in Ashby. A person's past consent rows are history: nothing here touches them.
--
-- OPEN QUESTIONS FOR LEGAL. Where a fact is unknown the body carries a line of the exact form
-- "- [Question for Legal: ...]". No legal claim is invented. Before merge every such line is
-- replaced by approved text (or removed) in all four bodies, this LEGAL DRAFT header is removed,
-- the versions are set (§1) and the four digests refreshed (§7 and r1_meet_consent_assert.sql);
-- the API test r1-meet-consent-notice-migration.test.ts then requires that no question is left.
-- Once merged the rows are immutable: any later wording change is a new migration and new versions.
--
-- SIGN-OFF: Legal and the owner sign off the exact four bodies, bound to the md5 digests in the
-- verification block (§7). These are new digests: the 0129 and 0148 sign-offs do not carry over.
-- The per-purpose labels shown at the point of consent are in app/api/src/lib/r1/consent-items.ts
-- (per locale AND per release) with the web fallback in app/web/src/lib/r1/r1-notice-text.ts. Under
-- the two Meet releases only, the recording label reads "my voice, and my camera video on the
-- interview web page": the old "camera video and voice" is false for a Google Meet. Legal signs off
-- those labels with these bodies (pinned by r1-meet-consent-notice-migration.test.ts).
--
-- NUMBER: reserved as 0145, renumbered to 0149 after M037's 0147 and 0148 merged (the release then
-- had to sort after 2026-12-02.1, so it is no longer 2026-12-01.1).
--
-- Data plus five functions; forward-only; re-runnable (ON CONFLICT DO NOTHING, CREATE OR REPLACE).
-- Nothing is activated.

-- §1. The version of each corner of the square (the rows below and every function name it).
create or replace function screening_v2.r1_consent_release_for(p_staged boolean, p_meet boolean)
returns text
language sql
immutable
security invoker
set search_path = pg_catalog
as $$
  select case
           when p_staged is null or p_meet is null then null
           when not p_staged and not p_meet then '2026-10-16.1'
           when p_staged and not p_meet then '2026-12-02.1'
           when not p_staged and p_meet then '2026-12-03.1'
           else '2026-12-03.2'
         end;
$$;

-- §2. The four rows, inactive.
insert into screening_v2.interview_round_consent_templates
  (version, locale, title, body_md, required_consents, is_active)
values
  (
    screening_v2.r1_consent_release_for(false, true),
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
    false
  ),
  (
    screening_v2.r1_consent_release_for(false, true),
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
- LiveKit: relays the live audio and video of the dry run to and from our interview service.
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
- Booking page invitations: Lexy's calendar event is deleted about 30 days after the dry run.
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
    false
  ),
  (
    screening_v2.r1_consent_release_for(true, true),
    'en-IN',
    'AI interview and role-play: notice and consent',
    replace($notice$# AI interview and role-play: notice and consent

You are invited to an AI interview for the Sales Program Advisor role at Interview Kickstart.

Please read this notice before you decide.

The interview starts only after you agree to every item under What you agree to.

## What the interview is
- An AI interviewer named Lexy, not a person, speaks with you by voice for about 35 minutes.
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
    false
  ),
  (
    screening_v2.r1_consent_release_for(true, true),
    'en-IN-x-staff',
    'AI interview dry run for staff: notice and consent',
    replace($notice$# AI interview dry run for staff: notice and consent

This is an internal dry run of Interview Kickstart's AI interview for Sales Program Advisors.

The project team runs it to test and tune the interview and its scoring.

It is not a real job application, and no hiring decision is made about you from it.

Please read this notice before you decide.

The dry run starts only after you agree to every item under What you agree to.

## What the dry run is
- An AI interviewer named Lexy, not a person, speaks with you by voice for about 35 minutes.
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
- LiveKit: relays the live audio and video of the dry run to and from our interview service.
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
- Booking page invitations: Lexy's calendar event is deleted about 30 days after the dry run.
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
    false
  )
on conflict (version, locale) do nothing;

-- §3. The notice in force: one step along an edge of the square, paused, idempotent.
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
  c_legacy constant text := screening_v2.r1_consent_release_for(false, false);
  c_staged constant text := screening_v2.r1_consent_release_for(true, false);
  c_legacy_meet constant text := screening_v2.r1_consent_release_for(false, true);
  c_staged_meet constant text := screening_v2.r1_consent_release_for(true, true);
  v_settings screening_v2.r1_settings%rowtype;
  v_current text;
  v_live integer;
  v_meet_live integer;
  v_rows integer;
  v_after text;
  v_clean boolean;
begin
  -- The four edges: the length (legacy <-> staged) within one Meet wording, and the Meet wording
  -- (off <-> on) within one length. Never a diagonal (both at once), never any other release.
  if p_expected_version is null or p_target_version is null or p_now is null
     or (p_expected_version, p_target_version) not in (
          (c_legacy, c_staged), (c_staged, c_legacy),
          (c_legacy_meet, c_staged_meet), (c_staged_meet, c_legacy_meet),
          (c_legacy, c_legacy_meet), (c_legacy_meet, c_legacy),
          (c_staged, c_staged_meet), (c_staged_meet, c_staged)) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  -- The first lock of admission and of every capacity writer: none of them reads the notice while
  -- it changes.
  select * into v_settings from screening_v2.r1_settings where singleton for update;
  if not found then
    return jsonb_build_object('status', 'settings_missing');
  end if;
  perform 1 from screening_v2.interview_round_consent_templates
   where version in (c_legacy, c_staged, c_legacy_meet, c_staged_meet)
   order by version, locale
   for update;
  select max(version) into v_current
    from screening_v2.interview_round_consent_templates where is_active;
  if v_current is distinct from p_target_version
     and v_current is distinct from p_expected_version then
    return jsonb_build_object('status', 'release_conflict', 'version', v_current);
  end if;
  -- A clean corner only: the release in force is active for both audiences, the legacy rows are
  -- active, and no other release above them is. A mixed state (only reachable by hand) is never
  -- answered ok, not even as "already there", and never stepped from.
  v_clean := (select count(*) from screening_v2.interview_round_consent_templates
               where version = v_current and is_active and locale in ('en-IN', 'en-IN-x-staff')) = 2
         and (select count(*) from screening_v2.interview_round_consent_templates
               where version = c_legacy and is_active and locale in ('en-IN', 'en-IN-x-staff')) = 2
         and not exists (select 1 from screening_v2.interview_round_consent_templates
                          where is_active and version > c_legacy and version <> v_current);
  if not v_clean then
    return jsonb_build_object('status', 'release_conflict', 'version', v_current, 'clean', false);
  end if;
  if v_current = p_target_version then
    return jsonb_build_object('status', 'ok', 'changed', false, 'version', v_current);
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
  update screening_v2.interview_round_consent_templates
     set is_active = true
   where version = p_target_version and not is_active;
  -- The release it replaces goes off, except 2026-10-16.1: the legacy rows are never turned off
  -- (0148's rollback relies on it), so a step back to them only turns the other release off.
  update screening_v2.interview_round_consent_templates
     set is_active = false
   where version = p_expected_version and version <> c_legacy and is_active;
  perform set_config('screening_v2.r1_consent_release_change', 'off', true);

  select max(version) into v_after
    from screening_v2.interview_round_consent_templates where is_active;
  if v_after is distinct from p_target_version
     or (select count(*) from screening_v2.interview_round_consent_templates
          where version = p_target_version and is_active) <> 2
     or exists (select 1 from screening_v2.interview_round_consent_templates
                 where is_active and version in (c_staged, c_legacy_meet, c_staged_meet)
                   and version <> p_target_version) then
    raise exception 'r1_select_consent_release: % is not the one notice in force (found %)',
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

-- §4. The Meet wording on or off, within the length in force.
create or replace function screening_v2.r1_set_meet_notice(
  p_target_mode text,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_legacy constant text := screening_v2.r1_consent_release_for(false, false);
  c_staged constant text := screening_v2.r1_consent_release_for(true, false);
  c_legacy_meet constant text := screening_v2.r1_consent_release_for(false, true);
  c_staged_meet constant text := screening_v2.r1_consent_release_for(true, true);
  v_on boolean;
  v_staged boolean;
  v_current text;
  v_notice jsonb;
begin
  if p_target_mode is null or p_now is null or p_target_mode not in ('on', 'off') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_on := p_target_mode = 'on';
  -- The settings lock first, as in §3 (which takes it again in this transaction): the notice in
  -- force cannot change between this read and the step.
  perform 1 from screening_v2.r1_settings where singleton for update;
  if not found then
    return jsonb_build_object('status', 'settings_missing');
  end if;
  select max(version) into v_current
    from screening_v2.interview_round_consent_templates where is_active;
  -- The length in force is kept: only the Meet wording moves. Any other release in force is not
  -- one of the four corners and is never replaced from here.
  if v_current in (c_legacy, c_legacy_meet) then
    v_staged := false;
  elsif v_current in (c_staged, c_staged_meet) then
    v_staged := true;
  else
    return jsonb_build_object('status', 'release_conflict', 'version', v_current);
  end if;
  v_notice := screening_v2.r1_select_consent_release(
    screening_v2.r1_consent_release_for(v_staged, not v_on),
    screening_v2.r1_consent_release_for(v_staged, v_on), p_now);
  if v_notice->>'status' is distinct from 'ok' then
    return v_notice;
  end if;
  return v_notice || jsonb_build_object(
    'meet_wording', p_target_mode,
    'length', case when v_staged then 'staged' else 'legacy' end
  );
end;
$$;

-- §5. The staged activation ('staged') and its rollback ('legacy'), keeping the Meet wording.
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
  c_legacy_meet constant text := screening_v2.r1_consent_release_for(false, true);
  c_staged_meet constant text := screening_v2.r1_consent_release_for(true, true);
  v_staged boolean;
  v_meet boolean;
  v_current text;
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
    -- Read under the settings lock the hold step now holds: the Meet wording in force is kept and
    -- only the length moves. A notice that is none of the four corners takes the plain pair, which
    -- the selection refuses (release_conflict), so the hold is undone with it.
    select max(version) into v_current
      from screening_v2.interview_round_consent_templates where is_active;
    v_meet := coalesce(v_current in (c_legacy_meet, c_staged_meet), false);
    v_notice := screening_v2.r1_select_consent_release(
      screening_v2.r1_consent_release_for(not v_staged, v_meet),
      screening_v2.r1_consent_release_for(v_staged, v_meet), p_now);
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
    'meet_wording', case when v_meet then 'on' else 'off' end,
    'changed', coalesce((v_hold->>'changed')::boolean, false)
               or coalesce((v_notice->>'changed')::boolean, false),
    'hold', v_hold,
    'notice', v_notice
  );
end;
$$;

-- §6. Readiness and the cutover inventory, against the staged notice of the Meet wording in force.
-- Read only; counts, never ids.
create or replace function screening_v2.r1_staged_readiness(p_now timestamptz default now())
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  c_legacy_meet constant text := screening_v2.r1_consent_release_for(false, true);
  c_staged_meet constant text := screening_v2.r1_consent_release_for(true, true);
  c_slot interval := interval '45 minutes';
  v_settings screening_v2.r1_settings%rowtype;
  v_current text;
  v_meet boolean;
  v_staged_release text;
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
  v_meet := coalesce(v_current in (c_legacy_meet, c_staged_meet), false);
  v_staged_release := screening_v2.r1_consent_release_for(true, v_meet);
  select count(*) into v_staged_rows
    from screening_v2.interview_round_consent_templates
   where version = v_staged_release and is_active and locale in ('en-IN', 'en-IN-x-staff');
  v_ready := v_hold = 85 and v_bound = 2490 and v_current = v_staged_release
             and v_staged_rows = 2;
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
  -- staged notice of the Meet wording in force, the rollback those ON it (its legacy partner is in
  -- force again; their grant lapses).
  with pending as (
    select t.version = v_staged_release as on_staged, r.channel, m.source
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
    'staged_release', v_staged_release,
    'meet_wording', case when v_meet then 'on' else 'off' end,
    'paused', coalesce(v_settings.paused, false),
    'inventory', v_inventory
  );
end;
$$;

comment on function screening_v2.r1_consent_release_for(boolean, boolean) is
  'M035 S10: the version of each R1 notice corner (length legacy | staged, Meet wording off | on). '
  'Owner only: no EXECUTE for any API role.';
comment on function screening_v2.r1_select_consent_release(text, text, timestamptz) is
  'M037 S09, M035 S10: the paused, idempotent selection of the R1 notice in force, one edge of the '
  'square of r1_consent_release_for at a time (length, or Meet wording). Owner only: no EXECUTE '
  'for any API role.';
comment on function screening_v2.r1_set_meet_notice(text, timestamptz) is
  'M035 S10: the Meet wording of the R1 notice on or off, keeping the length in force. Paused and '
  'idempotent, through r1_select_consent_release. Owner only: no EXECUTE for any API role.';
comment on function screening_v2.r1_set_staged_rollout(text, timestamptz) is
  'M037 S09, M035 S10: the staged activation (hold 65 -> 85, the 35-minute notice) or its '
  'rollback, all or nothing, keeping the Meet wording in force. Owner only: no EXECUTE for any '
  'API role.';
comment on function screening_v2.r1_staged_readiness(timestamptz) is
  'M037 S09, M035 S10: read only, counts only. Whether the staged role-play may start (hold 85, '
  'the staged notice of the Meet wording in force), and the cutover inventory. service_role only.';

revoke all on function screening_v2.r1_consent_release_for(boolean, boolean)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_select_consent_release(text, text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_set_meet_notice(text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_set_staged_rollout(text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function screening_v2.r1_staged_readiness(timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_staged_readiness(timestamptz) to service_role;

-- §7. Verification (read-only): the four shipped rows, each release 0 or 2 active (shipped
-- inactive; a re-run after the owner's switch finds 2), the signed bodies (md5), the titles and
-- keys of the release each is cut from, the one-sentence difference between the two Meet
-- releases, and a notice in force that is one corner of the square. It holds on a fresh database
-- (2026-10-16.1 in force) and in production (2026-12-02.1 in force): this migration selects
-- nothing.
do $verify$
declare
  v_legacy constant text := screening_v2.r1_consent_release_for(false, false);
  v_staged constant text := screening_v2.r1_consent_release_for(true, false);
  v_legacy_meet constant text := screening_v2.r1_consent_release_for(false, true);
  v_staged_meet constant text := screening_v2.r1_consent_release_for(true, true);
  v_legacy_meet_candidate_md5 constant text := '9a82962961515c8497a5e4d71554897a';
  v_legacy_meet_staff_md5 constant text := '87d6931a1376a24f9ccc4a5f28225fbd';
  v_staged_meet_candidate_md5 constant text := '5897201cbd42a64545bb0adc9bbada35';
  v_staged_meet_staff_md5 constant text := '63de97a6c05cd212118ec54989c47baa';
  v_release record;
  v_rows integer;
  v_active integer;
  v_in_force text;
begin
  if not (v_legacy < v_staged and v_staged < v_legacy_meet and v_staged < v_staged_meet) then
    raise exception '0149: both Meet releases must sort after %', v_staged;
  end if;
  for v_release in
    select * from (values
      (v_legacy_meet, v_legacy, v_legacy_meet_candidate_md5, v_legacy_meet_staff_md5),
      (v_staged_meet, v_staged, v_staged_meet_candidate_md5, v_staged_meet_staff_md5)
    ) as x(version, base, candidate_md5, staff_md5)
  loop
    select count(*), count(*) filter (where is_active)
      into v_rows, v_active
      from screening_v2.interview_round_consent_templates
     where version = v_release.version;
    if v_rows <> 2 then
      raise exception '0149: expected exactly 2 rows at version %, found %',
        v_release.version, v_rows;
    end if;
    if v_active not in (0, 2) then
      raise exception '0149: version % is active for % of 2 audiences', v_release.version, v_active;
    end if;
    if not exists (
      select 1
        from screening_v2.interview_round_consent_templates t
        join screening_v2.interview_round_consent_templates b
          on b.version = v_release.base and b.locale = t.locale
       where t.version = v_release.version and t.locale = 'en-IN'
         and t.title = b.title and t.required_consents = b.required_consents
         and md5(t.body_md) = v_release.candidate_md5
    ) then
      raise exception '0149: the en-IN row at version % is not the shipped candidate notice',
        v_release.version;
    end if;
    if not exists (
      select 1
        from screening_v2.interview_round_consent_templates t
        join screening_v2.interview_round_consent_templates b
          on b.version = v_release.base and b.locale = t.locale
       where t.version = v_release.version and t.locale = 'en-IN-x-staff'
         and t.title = b.title and t.required_consents = b.required_consents
         and md5(t.body_md) = v_release.staff_md5
    ) then
      raise exception '0149: the en-IN-x-staff row at version % is not the shipped staff notice',
        v_release.version;
    end if;
  end loop;
  -- Per audience the two Meet bodies differ only in the length, as 0148's are to 0129's.
  if (select count(*)
        from screening_v2.interview_round_consent_templates t
        join screening_v2.interview_round_consent_templates b
          on b.version = v_legacy_meet and b.locale = t.locale
       where t.version = v_staged_meet
         and t.body_md = replace(b.body_md, 'for about 30 minutes.', 'for about 35 minutes.')
         and t.body_md <> b.body_md) <> 2 then
    raise exception '0149: % is not % with only the length changed', v_staged_meet, v_legacy_meet;
  end if;
  -- The notice in force is one corner, for both audiences, the legacy rows are still active, and no
  -- second release above them is.
  select max(version) into v_in_force
    from screening_v2.interview_round_consent_templates where is_active;
  if v_in_force is null
     or v_in_force not in (v_legacy, v_staged, v_legacy_meet, v_staged_meet)
     or (select count(*) from screening_v2.interview_round_consent_templates
          where version = v_in_force and is_active) <> 2 then
    raise exception '0149: the notice in force (%) is not one of the four releases', v_in_force;
  end if;
  if (select count(*) from screening_v2.interview_round_consent_templates
       where version = v_legacy and is_active) <> 2 then
    raise exception '0149: % is not active for both audiences', v_legacy;
  end if;
  if exists (select 1 from screening_v2.interview_round_consent_templates
              where is_active and version in (v_staged, v_legacy_meet, v_staged_meet)
                and version <> v_in_force) then
    raise exception '0149: more than one release above % is active', v_legacy;
  end if;
end;
$verify$;

notify pgrst, 'reload schema';
