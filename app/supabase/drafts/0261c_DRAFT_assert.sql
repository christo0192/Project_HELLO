-- 0261c DRAFT (N70): the checks for the draft beside this file. It runs inside the transaction of the helpers of
-- app/supabase/tests/whatsapp_natural_assert.sql, after the draft was applied twice. Release B's assert file takes these
-- over together with the draft. All people, numbers and texts are invented.

create function _wn.led(p_item jsonb, p_fn text, p_args jsonb, p_now timestamptz, p_lead text default 'I am the line.') returns jsonb language sql as $$
  select screening_v2.whatsapp_natural_settle_led((p_item ->> 'thread_id')::uuid, (p_item ->> 'claimed_at')::timestamptz, p_fn, p_args, p_lead, p_now);
$$;
-- The replies of a thread since a moment, as code:led:stored words.
create function _wn.sent(p_eng uuid, p_from timestamptz) returns text language sql stable as $$
  select coalesce(string_agg(m.reply_code || ':' || m.led || ':' || coalesce(c.body, '-'), '|' order by m.created_at, m.id), '')
    from screening_v2.whatsapp_messages m left join screening_v2.whatsapp_chat_messages c on c.id = m.chat_message_id
   where m.thread_id = _wn.tid(p_eng) and m.purpose = 'reply' and m.created_at >= p_from;
$$;
create function _wn.ask(p_eng uuid, p_text text, p_at timestamptz) returns void language sql as $$
  select _wn.item(p_eng, jsonb_build_object('text', p_text, 'class', 'other', 'nat', '{"v":1}'::jsonb), p_at);
$$;

do $$
declare
  s text := 'ai_line';
  e uuid;
  j jsonb;
  r jsonb;
  v text;
  n integer;
  v_nat boolean;
  d integer := 3;
begin
  perform _wn.quiet();
  foreach v_nat in array array[true, false] loop
    v := case when v_nat then 'on/' else 'off/' end;

    -- Christy: a question to confirm. The state is that of the plain settle, one row, one message for the sender
    d := d + 1;
    e := _wn.warm('wnai' || d, (82000 + d)::text, _wn.at(d));
    perform _wn.on(v_nat);
    perform _wn.ask(e, 'are you a bot? leave me alone', _wn.at(d, 1));
    j := _wn.claim(_wn.at(d, 5)) -> 'items' -> 0;
    perform _wn.ok(s, v || 'claimed', j ->> 'thread_id' = _wn.tid(e)::text, j::text);
    r := _wn.led(j, 'chat', '{"kind":"confirm","action":"stop"}', _wn.at(d, 5));
    perform _wn.ok(s, v || 'confirm', r ->> 'status' = 'ok' and (r ->> 'led')::boolean and _wn.sent(e, _wn.at(d, 5)) = 'confirm_stop:true:I am the line.', r::text || _wn.sent(e, _wn.at(d, 5)));
    -- today's rule for a STOP the model proposes: two buttons and no state
    perform _wn.ok(s, v || 'confirm_state', (_wn.thread(e)).pending_confirm is null and (_wn.thread(e)).opted_out_at is null);
    r := screening_v2.whatsapp_claim(_wn.at(d, 5), 20);
    perform _wn.ok(s, v || 'one_message', (select count(*) = 1 and bool_and(x ->> 'reply_code' = 'confirm_stop' and x ->> 'text' = 'I am the line.')
                                             from jsonb_array_elements(r -> 'items') x where x ->> 'thread_id' = _wn.tid(e)::text), r::text);
    update screening_v2.whatsapp_messages set status = 'sent', sent_at = _wn.at(d, 5) + interval '2 seconds' where thread_id = _wn.tid(e) and status = 'sending';

    -- the next turn reads both parts, in their order; the staff view has one message with the code and the line
    perform _wn.ask(e, 'where is the job?', _wn.at(d, 7));
    j := _wn.claim(_wn.at(d, 11)) -> 'items' -> 0;
    select string_agg(coalesce(h ->> 'code', h ->> 'text'), '|' order by o) into v from jsonb_array_elements(j -> 'chat') with ordinality x(h, o) where h ->> 'from' = 'christy' and h ->> 'kind' <> 'template';
    perform _wn.ok(s, v_nat || '/history', v = 'I am the line.|confirm_stop', j::text);
    v := case when v_nat then 'on/' else 'off/' end;
    r := screening_v2.whatsapp_thread_messages(_wn.tid(e));
    perform _wn.ok(s, v || 'panel', (select count(*) = 1 from jsonb_array_elements(r) x where x ->> 'code' = 'confirm_stop' and x ->> 'text' = 'I am the line.')
      and (select count(*) = 0 from jsonb_array_elements(r) x where x ->> 'code' = 'chat'), r::text);

    -- after STOP nothing goes, the line neither
    update screening_v2.whatsapp_threads set opted_out_at = _wn.at(d, 11) where id = _wn.tid(e);
    r := _wn.led(j, 'chat', '{"kind":"confirm","action":"no"}', _wn.at(d, 12));
    perform _wn.ok(s, v || 'after_stop', _wn.sent(e, _wn.at(d, 12)) = '', r::text || _wn.sent(e, _wn.at(d, 12)));

    -- Lexy
    d := d + 1;
    e := _wn.lexy('wnai' || d, (82000 + d)::text, _wn.at(d));
    perform _wn.ask(e, 'are you a bot? not interested', _wn.at(d, 1));
    j := _wn.lclaim(_wn.at(d, 5)) -> 'items' -> 0;
    r := _wn.led(j, 'lexy', '{"kind":"confirm","action":"no"}', _wn.at(d, 5));
    perform _wn.ok(s, v || 'lexy', r ->> 'status' = 'ok' and _wn.sent(e, _wn.at(d, 5)) = 'lexy_confirm_no:true:I am the line.', r::text || _wn.sent(e, _wn.at(d, 5)));
    perform _wn.send_all(_wn.at(d, 5) + interval '2 seconds');
    perform _wn.ask(e, 'where is the job?', _wn.at(d, 7));
    j := _wn.lclaim(_wn.at(d, 11)) -> 'items' -> 0;
    select string_agg(coalesce(h ->> 'code', h ->> 'text'), '|' order by o) into v from jsonb_array_elements(j -> 'chat') with ordinality x(h, o) where h ->> 'from' = 'lexy' and h ->> 'kind' <> 'template';
    perform _wn.ok(s, v_nat || '/lexy_history', v = 'I am the line.|lexy_confirm_no', j::text);
    v := case when v_nat then 'on/' else 'off/' end;

    -- a turn that is not ours any more, and requests that are no requests
    r := _wn.led(jsonb_build_object('thread_id', _wn.tid(e), 'claimed_at', _wn.at(d, 9)), 'chat', '{"kind":"confirm","action":"no"}', _wn.at(d, 12));
    perform _wn.ok(s, v || 'wrong_bot', r ->> 'status' = 'invalid_request' and _wn.sent(e, _wn.at(d, 12)) = '', r::text);
    select count(*) into n from screening_v2.whatsapp_chat_messages where thread_id = _wn.tid(e);
    foreach r in array array[_wn.led(j, 'lexy', '{"kind":"confirm","action":"no"}', _wn.at(d, 12), ' '), _wn.led(j, 'lexy', '{"kind":"confirm","action":"no"}', _wn.at(d, 12), null),
                             _wn.led(j, 'lexy', '{"kind":"confirm","action":"no"}', _wn.at(d, 12), repeat('x', 301)), _wn.led(j, 'tap', '{}', _wn.at(d, 12)), _wn.led(j, 'finish', '{}', _wn.at(d, 12))] loop
      perform _wn.ok(s, v || 'invalid', r ->> 'status' = 'invalid_request' and n = (select count(*) from screening_v2.whatsapp_chat_messages where thread_id = _wn.tid(e)), r::text);
    end loop;
  end loop;

  -- natural chat: superseded puts nothing in front of anything; asking again; a ringing phone gets the line alone
  perform _wn.on(true);
  d := d + 1;
  e := _wn.warm('wnai' || d, (82000 + d)::text, _wn.at(d));
  perform _wn.ask(e, 'are you a bot? ok call me', _wn.at(d, 1));
  j := _wn.claim(_wn.at(d, 5)) -> 'items' -> 0;
  perform _wn.ask(e, 'hello?', _wn.at(d, 6));
  r := _wn.led(j, 'again', '{"xpp":false}', _wn.at(d, 7));
  perform _wn.ok(s, 'superseded', r ->> 'status' = 'superseded' and _wn.sent(e, _wn.at(d, 7)) = '', r::text);
  j := _wn.claim(_wn.at(d, 12)) -> 'items' -> 0;
  r := _wn.led(j, 'again', '{"xpp":false}', _wn.at(d, 13));
  perform _wn.ok(s, 'again', r ->> 'status' = 'ok' and _wn.sent(e, _wn.at(d, 13)) like 'nat\_%:true:I am the line.', r::text || _wn.sent(e, _wn.at(d, 13)));

  d := d + 1;
  e := _wn.warm('wnai' || d, (82000 + d)::text, _wn.at(d));
  perform _wn.ask(e, 'are you a bot? ok call me', _wn.at(d, 1));
  j := _wn.claim(_wn.at(d, 5)) -> 'items' -> 0;
  perform _wn.attempt(e, _wn.at(d, 5), 'ringing', null, false, _wn.at(d, 10));
  update screening_v2.phone_engagements set state = 'dialing' where id = e;
  r := _wn.led(j, 'again', '{"xpp":false}', _wn.at(d, 6));
  perform _wn.ok(s, 'ringing', r ->> 'status' = 'ok' and _wn.sent(e, _wn.at(d, 6)) = 'chat:false:I am the line.', r::text || _wn.sent(e, _wn.at(d, 6)));

  perform _wn.ok(s, 'grants', not exists (
    select 1 from pg_proc p join pg_namespace x on x.oid = p.pronamespace, unnest(array['anon', 'authenticated']) who
     where x.nspname = 'screening_v2' and p.proname like 'whatsapp\_%' and has_function_privilege(who, p.oid, 'execute')));
end;
$$;

do $$
declare n integer;
begin
  select count(*) into n from _wn.result;
  raise notice 'REPORT >> whatsapp AI line draft: % checks passed', n;
end;
$$;

rollback;
