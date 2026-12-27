-- =====================================================================
-- 0260 "Natural chat", ruling N20: two connections at the same moment. The cases, both bots.
--
-- scripts/test-whatsapp-natural.sh loads the helper part of whatsapp_natural_assert.sql (its `@helpers` lines),
-- then this file, COMMITTED, and runs for every case and bot:
--   setup; connection 1: begin, race_a, sleep, commit; connection 2, while the first still holds its locks:
--   race_b; then race_check.
-- race_a / race_b / race_check are plain functions, so the same cases also run one after the other on one
-- connection (locally); only two connections prove the locks. All people, numbers and ids are invented.
-- =====================================================================
create table _wn.race (
  k text primary key, bot text not null, eng uuid not null, other uuid null, x timestamptz not null, item jsonb null,
  a jsonb null, b jsonb null, a_end timestamptz null, b_start timestamptz null);

create function _wn.race_cases() returns text[] language sql immutable as $$
  select array['claim_then_message', 'message_then_claim', 'settle_then_message', 'message_then_settle', 'two_claims',
               'two_settles', 'claim_then_stop', 'stop_then_claim', 'settle_then_stop', 'stop_then_settle', 'two_roles',
               'two_alike'];   -- N68: the same words twice at the same moment
$$;
create function _wn.race_claim(p_bot text, p_now timestamptz) returns jsonb language sql as $$
  select case p_bot when 'lexy' then screening_v2.whatsapp_natural_lexy_claim(p_now, 5, 300)
                    else screening_v2.whatsapp_natural_claim(p_now, 5, 300) end;
$$;
create function _wn.race_settle(p_bot text, p_item jsonb, p_text text, p_now timestamptz) returns jsonb language sql as $$
  select _wn.settle(p_item, case p_bot when 'lexy' then 'lexy' else 'chat' end, jsonb_build_object('kind', 'reply', 'text', p_text), p_now);
$$;

-- A thread whose question is due for an answer (and, for the settle cases, already claimed).
create function _wn.race_setup(p_case text, p_bot text) returns void language plpgsql as $$
declare n integer := array_position(_wn.race_cases(), p_case) + case p_bot when 'lexy' then 20 else 0 end;
        e uuid; o uuid; x timestamptz := _wn.at(60 + n, 3); r jsonb; i jsonb; tag text := 'wn-race-' || n;
begin
  if p_bot = 'lexy' then
    perform _wn.quiet();
    e := _wn.lexy(tag, lpad(n::text, 5, '7'), _wn.at(60 + n, 0));
  else
    e := _wn.warm(tag, lpad(n::text, 5, '7'), _wn.at(60 + n, 0));
  end if;
  perform _wn.on(true);
  if p_case = 'two_roles' then
    o := _wn.second(e, tag || 'b', 'Second job', _wn.at(60 + n, 1));
    perform _wn.put(_wn.tid(e), 'chat', _wn.at(60 + n, 2), 'Hello.');
    perform _wn.put(_wn.tid(o), 'chat', _wn.at(60 + n, 2), 'Hello again.');
  elsif p_case <> 'two_alike' then
    r := _wn.say(e, 'first question', x);
    if p_case like '%settle%' then
      i := _wn.race_claim(p_bot, x + interval '5 seconds') -> 'items' -> 0;
    end if;
  end if;
  insert into _wn.race (k, bot, eng, other, x, item) values (p_case || '/' || p_bot, p_bot, e, o, x, i);
end;
$$;
create function _wn.race_quote(p_eng uuid, p_w text, p_at timestamptz) returns jsonb language sql as $$
  select _wn.item(p_eng, _wn.word(p_w) || jsonb_build_object('context_sha',
    (select m.provider_sha256 from screening_v2.whatsapp_messages m where m.thread_id = _wn.tid(p_eng) and m.reply_code = 'chat' limit 1)), p_at);
$$;
create function _wn.race_step(p_k text, p_first boolean) returns jsonb language plpgsql as $$
declare r _wn.race%rowtype; c text; op text; v jsonb;
begin
  select * into r from _wn.race where k = p_k;
  c := split_part(p_k, '/', 1);
  op := case when c in ('two_claims') then 'claim' when c = 'two_settles' then 'settle'
             when c = 'two_roles' then case when p_first then 'role_a' else 'role_b' end
             when c = 'two_alike' then 'alike'
             else split_part(c, '_then_', case when p_first then 1 else 2 end) end;
  v := case op
    when 'claim' then _wn.race_claim(r.bot, r.x + interval '6 seconds')
    when 'settle' then _wn.race_settle(r.bot, r.item, case when p_first then 'Answer one.' else 'Answer two.' end, r.x + interval '7 seconds')
    when 'message' then _wn.say(r.eng, 'second question', r.x + make_interval(secs => case when p_first then 6 else 8 end))
    when 'stop' then _wn.say(r.eng, 'stop', r.x + make_interval(secs => case when p_first then 6 else 8 end))
    when 'alike' then _wn.say(r.eng, 'notint', r.x + make_interval(secs => case when p_first then 6 else 7 end))
    when 'role_a' then _wn.race_quote(r.other, 'where is it', r.x)
    else _wn.race_quote(r.eng, 'stop', r.x) end;
  return v;
end;
$$;
-- The answers are written by a later statement: the row lock on _wn.race must not order the two sides.
create function _wn.race_note(p_k text, p_first boolean, p_v jsonb, p_at timestamptz) returns void language sql as $$
  update _wn.race set a = case when p_first then p_v else a end, b = case when p_first then b else p_v end,
                      a_end = case when p_first then p_at else a_end end, b_start = case when p_first then b_start else p_at end
   where k = p_k;
$$;

-- What must be true afterwards, whatever the order was.
create function _wn.race_check(p_k text, p_two boolean) returns text language plpgsql as $$
declare r _wn.race%rowtype; c text; i jsonb; v jsonb; t timestamptz; n integer; seen text := ''; z integer; th screening_v2.whatsapp_threads%rowtype;
        chats integer; s constant text := 'N20';
begin
  select * into r from _wn.race where k = p_k;
  c := split_part(p_k, '/', 1);
  if p_two then
    perform _wn.ok(s, p_k || '/really_at_the_same_time', r.b_start < r.a_end, r.b_start::text || ' ' || r.a_end::text);
  end if;
  if c = 'two_alike' then
    n := _wn.replies(r.eng, case r.bot when 'lexy' then 'lexy_confirm_no' else 'confirm_no' end);
    th := _wn.thread(r.eng);
    perform _wn.ok('N68', p_k || '/one_question', n = 1 and _wn.all_replies(r.eng) = 1 and th.pending_confirm = 'no' and th.closed_reason is null,
                   n::text || r.a::text || r.b::text);
    return 'ok ' || p_k;
  end if;
  if c = 'two_claims' then
    perform _wn.ok(s, p_k || '/one_lease', coalesce(jsonb_array_length(r.a -> 'items'), 0) + coalesce(jsonb_array_length(r.b -> 'items'), 0) = 1,
                   r.a::text || r.b::text);
  end if;
  if c = 'two_settles' then
    perform _wn.ok(s, p_k || '/one_answer', r.a ->> 'status' = 'ok' and r.b ->> 'status' = 'superseded', r.a::text || r.b::text);
  end if;
  if c = 'message_then_settle' then
    perform _wn.ok(s, p_k || '/draft_dropped', r.b ->> 'status' = 'superseded', r.b::text);
  end if;
  -- the worker goes on: whatever was claimed is settled, then every due turn
  i := coalesce(r.a -> 'items' -> 0, r.b -> 'items' -> 0);
  t := r.x + interval '9 seconds';
  if i is not null then
    v := _wn.race_settle(r.bot, i, 'Answer.', t);
    if v ->> 'status' = 'ok' and v ->> 'sent' = 'chat' then seen := seen || _wn.texts(i); end if;
  elsif c like 'settle_then_%' or c = 'two_settles' then
    seen := seen || _wn.texts(r.item);
  end if;
  for n in 1..4 loop
    t := t + interval '15 seconds';
    i := _wn.race_claim(r.bot, t) -> 'items' -> 0;
    exit when i is null;
    v := _wn.race_settle(r.bot, i, 'Answer ' || n || '.', t + interval '1 second');
    if v ->> 'sent' = 'chat' then seen := seen || _wn.texts(i); end if;
  end loop;
  th := _wn.thread(r.eng);
  select count(*) into chats from screening_v2.whatsapp_messages m
   where m.thread_id = th.id and m.reply_code = 'chat' and c <> 'two_roles';
  if c like '%stop%' or c = 'two_roles' then
    perform _wn.ok(s, p_k || '/stopped', th.opted_out_at is not null and _wn.last_reply(r.eng) = 'stop'
      and (r.other is null or (_wn.thread(r.other)).opted_out_at is not null), th::text);
    perform _wn.ok(s, p_k || '/nothing_after_stop', chats <= case when c = 'settle_then_stop' then 1 else 0 end, chats::text);
  else
    perform _wn.ok(s, p_k || '/nothing_lost', seen like '%first question%' and (c not like '%message%' or seen like '%second question%'), seen);
    perform _wn.ok(s, p_k || '/never_two_answers', chats = case when c = 'settle_then_message' then 2 else 1 end, chats::text);
  end if;
  select count(*) into z from screening_v2.whatsapp_chat_messages cm where cm.thread_id = th.id and cm.awaiting;
  -- a STOP leaves its marks (nobody reads them again); no turn is open in any case
  perform _wn.ok(s, p_k || '/nothing_waits', (z = 0 or th.opted_out_at is not null) and th.chat_pending_at is null and (r.bot <> 'lexy' or (_wn.inv(r.eng)).chat_pending_at is null), z::text);
  return 'ok ' || p_k;
end;
$$;
