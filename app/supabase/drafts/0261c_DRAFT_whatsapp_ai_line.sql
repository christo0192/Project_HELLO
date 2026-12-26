-- 0261c DRAFT, NOT A MIGRATION. M066 release C (N70): "are you an AI?" is always answered.
--
-- A turn that ends in a fixed text (a question to confirm, a time, the open question again) stores a code, and a code has
-- no room for the approved AI line. Here the line travels with that code: one message, first the line, then the text.
-- It does not hang on a switch. It stays outside the migrations folder; release B's 0261 takes these lines over. It runs
-- after 0260 (and after 0261b), twice without a difference. Until it is applied the API settles such a turn as before.
set local lock_timeout = '10s';

-- ── 1. A fixed text with a line in front of it ───────────────────────────────────────────────────────────────────
alter table screening_v2.whatsapp_messages
  add column if not exists led boolean not null default false;
comment on column screening_v2.whatsapp_messages.led is
  'A fixed reply (its code) with a line in front of it: chat_message_id holds that line, the text itself follows it.';

-- p_fn and p_args as for whatsapp_natural_settle, which decides everything and does everything. The line changes no state:
-- it goes in front of the reply that settle has just queued. When that settle sent nothing (their phone is ringing) the
-- line goes on its own; never after STOP, "not interested" or the STOP question, and never when the turn was not ours.
create or replace function screening_v2.whatsapp_natural_settle_led(
  p_thread_id uuid, p_claimed_at timestamptz, p_fn text, p_args jsonb, p_lead text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr    screening_v2.whatsapp_threads%rowtype;
  v_before uuid[];
  v_reply  uuid;
  v_line   uuid;
  v_res    jsonb;
begin
  if p_lead is null or btrim(p_lead) = '' or char_length(p_lead) > 300
     or p_fn is null or p_fn not in ('chat', 'book', 'again', 'lexy') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  perform 1 from screening_v2.whatsapp_threads where id = p_thread_id for update;
  v_before := array(select m.id from screening_v2.whatsapp_messages m where m.thread_id = p_thread_id and m.status = 'queued');
  v_res := screening_v2.whatsapp_natural_settle(p_thread_id, p_claimed_at, p_fn, p_args, p_now);
  if v_res ->> 'status' is distinct from 'ok' then
    return v_res;
  end if;
  select m.id into v_reply from screening_v2.whatsapp_messages m
   where m.thread_id = p_thread_id and m.status = 'queued' and m.purpose = 'reply' and m.chat_message_id is null
     and m.id <> all (v_before)
   order by m.created_at, m.id limit 1;
  if v_reply is null then
    select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
    if v_res ->> 'sent' is distinct from 'none' or v_thr.opted_out_at is not null or v_thr.pending_confirm = 'stop'
       or v_thr.closed_reason = 'whatsapp_not_interested'
       or exists (select 1 from screening_v2.whatsapp_lexy_invites i
                   where i.thread_id = p_thread_id and i.closed_reason = 'not_interested') then
      return v_res;
    end if;
  end if;
  insert into screening_v2.whatsapp_chat_messages (thread_id, direction, kind, body, created_at)
  values (p_thread_id, 'out', 'text', btrim(p_lead), p_now)
  returning id into v_line;
  if v_reply is null then
    perform screening_v2.whatsapp_queue_reply(p_thread_id, 'chat', p_now, v_line);
    return v_res || jsonb_build_object('sent', 'chat');
  end if;
  update screening_v2.whatsapp_messages set chat_message_id = v_line, led = true where id = v_reply;
  return v_res || jsonb_build_object('led', true);
end;
$$;

-- ── 2. The one-line hunks: the conversation the model reads keeps both parts ─────────────────────────────────────
-- A row with stored words is left out there, because its words stand in the chat rows. A led row is both: the line stands
-- in the chat rows, and the text is still its code. In 0261 each function is written out in full with its line changed.
do $$
declare
  r     record;
  v_def text;
  v_n   integer;
begin
  for r in select * from (values
    ('whatsapp_natural_history(uuid,timestamp with time zone)'),
    ('whatsapp_chat_claim(timestamp with time zone,integer,integer)'),
    ('whatsapp_lexy_chat_claim(timestamp with time zone,integer,integer)')
  ) as h(fn) loop
    v_def := pg_get_functiondef(('screening_v2.' || r.fn)::regprocedure);
    continue when position('(wm.chat_message_id is null or wm.led)' in v_def) > 0;
    v_n := (length(v_def) - length(replace(v_def, 'and wm.chat_message_id is null', ''))) / length('and wm.chat_message_id is null');
    if v_n <> 1 then
      raise exception '% : expected the line once, found it % time(s)', r.fn, v_n;
    end if;
    execute replace(v_def, 'and wm.chat_message_id is null', 'and (wm.chat_message_id is null or wm.led)');
  end loop;
end;
$$;

comment on function screening_v2.whatsapp_natural_settle_led(uuid, timestamptz, text, jsonb, text, timestamptz) is
  '0261 (N70): whatsapp_natural_settle, with the approved AI line in front of the fixed text it sends.';

do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and p.proname in ('whatsapp_natural_settle_led', 'whatsapp_natural_history', 'whatsapp_chat_claim', 'whatsapp_lexy_chat_claim')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
