-- M066 release A: the numbers of the natural WhatsApp chat, by hand. READ ONLY; numbers and codes only (no words,
-- no names, no phone numbers). Run it once before the switch goes on and again a week after:
--   supabase db query --linked --file scripts/whatsapp-natural-counts.sql
-- The window is the last 7 days (change `7 days` in the first line of the query). One row per number.
--   answer_seconds_*   from a candidate's last message to the chat answer after it (middle, slowest tenth)
--   chats_*            WhatsApp chats in the window: all, with a booking the candidate made there, and ended (quiet
--                      for 24 hours) right after a message the bot could not answer
--   reply_*            how often each fixed text went out; `*_en` = with the natural words (whatsapp_messages.voice)
--   calls_held_*       questions open now that hold calls: `no_cold` and `no_warm` = "Are you not interested?" on a cold
--                      or a warm application, `stop` = "Do you want us to stop?" (while the switch is on). After 48
--                      hours, or when the switch goes off, a cold `no` is settled; the cold ones that wrote again since
--                      and every warm one are never closed: they stay held, flagged for the team. A warm one stays
--                      held with the switch off too (nobody who typed "no" is called because of it), until they answer
--   waiting_now        messages that wait for an answer now (more than a few means the chat worker is behind)
with w as (select now() - interval '7 days' as since),
msgs as (
  select c.thread_id, c.direction, c.created_at,
         lag(c.direction) over t as before_direction, lag(c.created_at) over t as before_at
    from screening_v2.whatsapp_chat_messages c, w
   where c.created_at >= w.since
  window t as (partition by c.thread_id order by c.created_at, c.id)),
gaps as (
  select extract(epoch from m.created_at - m.before_at) as s from msgs m
   where m.direction = 'out' and m.before_direction = 'in' and m.created_at - m.before_at < interval '10 minutes'),
chats as (
  select t.id, t.application_link_id, max(c.created_at) as last_at
    from screening_v2.whatsapp_chat_messages c join screening_v2.whatsapp_threads t on t.id = c.thread_id, w
   where c.created_at >= w.since and c.direction = 'in' group by 1, 2),
replies as (
  select m.thread_id, m.reply_code, m.voice, m.created_at,
         row_number() over (partition by m.thread_id order by m.created_at desc, m.id desc) as nth
    from screening_v2.whatsapp_messages m, w
   where m.created_at >= w.since and m.purpose = 'reply' and m.status not in ('failed', 'skipped')),
ended as (
  select c.id from chats c join replies r on r.thread_id = c.id and r.nth = 1
   where c.last_at < now() - interval '24 hours'
     and r.reply_code in ('fallback', 'fallback_buttons', 'lexy_fallback', 'nat_fb', 'nat_fb_b')),
booked as (
  select distinct c.id from chats c
    join screening_v2.phone_engagements e on e.application_link_id = c.application_link_id
    join screening_v2.phone_appointments a on a.engagement_id = e.id and a.source = 'candidate_whatsapp', w
   where a.created_at >= w.since)
select 'answer_seconds_middle' as number_of, round(percentile_cont(0.5) within group (order by s))::text as value from gaps
union all select 'answer_seconds_slowest_tenth', round(percentile_cont(0.9) within group (order by s))::text from gaps
union all select 'answers_measured', count(*)::text from gaps
union all select 'chats_all', count(*)::text from chats
union all select 'chats_with_a_booking', count(*)::text from booked
union all select 'chats_ended_after_no_answer', count(*)::text from ended
union all select 'waiting_now', count(*)::text from screening_v2.whatsapp_chat_messages where awaiting and created_at > now() - interval '24 hours'
union all select 'calls_held_no_' || l.lane, count(w.id)::text
  from (values ('cold'), ('warm')) as l(lane) left join screening_v2.whatsapp_threads w on w.lane = l.lane and w.pending_confirm = 'no'
   and exists (select 1 from screening_v2.whatsapp_messages m where m.thread_id = w.id
                and m.reply_code = 'confirm_no' and m.voice is not null and m.created_at >= w.pending_confirm_at)
 group by l.lane
union all select 'calls_held_stop', count(*)::text from screening_v2.whatsapp_threads
 where pending_confirm = 'stop' and pending_confirm_at > now() - interval '48 hours'
union all select 'reply_' || reply_code || coalesce('_' || voice, ''), count(*)::text from replies group by reply_code, voice
order by 1;
