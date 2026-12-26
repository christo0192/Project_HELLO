-- 0261b DRAFT, NOT A MIGRATION. M066 release C: the switch "Hinglish replies" and the language of a chat.
--
-- It stays outside the migrations folder. Release B's 0261 takes these lines over, so there is one 0261. It runs after
-- 0260 (and after B's part), twice without a difference, and changes nothing while natural_hinglish_on is false.
--
-- The language of a chat is not stored: it is read from the candidate's own typed messages when a fixed reply is made,
-- in the trigger that already sets the reply's voice. Everything here is a code or a flag; no text of a candidate is
-- copied or logged.
set local lock_timeout = '10s';

-- ── 1. The switch ────────────────────────────────────────────────────────────────────────────────────────────────
alter table screening_v2.whatsapp_control
  add column if not exists natural_hinglish_on boolean not null default false;
comment on column screening_v2.whatsapp_control.natural_hinglish_on is
  '"Hinglish replies" under Natural chat: counts only while natural_on is on too (N47). Off = English fixed replies.';

-- The names already allowed, plus this one (0261 may have added its own in between).
do $$
declare
  v_def text;
begin
  select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
   where c.conrelid = 'screening_v2.whatsapp_control_events'::regclass and c.conname = 'chk_whatsapp_control_events_switch';
  if v_def is null then
    raise exception 'chk_whatsapp_control_events_switch is missing';
  end if;
  if position('natural_hinglish' in v_def) > 0 then
    return;
  end if;
  if position('''natural''::text' in v_def) = 0 then
    raise exception 'chk_whatsapp_control_events_switch has another form';
  end if;
  v_def := replace(replace(v_def, '''natural''::text', '''natural''::text, ''natural_hinglish''::text'), ' NOT VALID', '');
  alter table screening_v2.whatsapp_control_events drop constraint chk_whatsapp_control_events_switch;
  execute 'alter table screening_v2.whatsapp_control_events add constraint chk_whatsapp_control_events_switch ' || v_def || ' not valid';
  alter table screening_v2.whatsapp_control_events validate constraint chk_whatsapp_control_events_switch;
end;
$$;

create or replace function screening_v2.whatsapp_natural_hinglish_on()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select c.natural_on and c.natural_hinglish_on from screening_v2.whatsapp_control c
                    where c.control_key = 'default'), false);
$$;

-- Compare-and-set on version, one audit row. It sends nothing and starts no call.
create or replace function screening_v2.set_whatsapp_natural_hinglish_switch(
  p_on boolean, p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl screening_v2.whatsapp_control%rowtype;
begin
  if p_on is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_ctl from screening_v2.whatsapp_control where control_key = 'default' for update;
  if not found then
    return jsonb_build_object('status', 'control_missing');
  end if;
  if p_expected_version is distinct from v_ctl.version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_ctl.version);
  end if;
  update screening_v2.whatsapp_control
     set natural_hinglish_on = p_on, version = version + 1, updated_at = p_now, updated_by = p_actor
   where control_key = 'default';
  insert into screening_v2.whatsapp_control_events (at, actor_id, switch_name, turned_on, version)
  values (p_now, p_actor, 'natural_hinglish', p_on, v_ctl.version + 1);
  return jsonb_build_object('status', 'ok', 'version', v_ctl.version + 1);
end;
$$;

-- ── 2. The language of a chat ────────────────────────────────────────────────────────────────────────────────────
-- What one typed message says: hi (Devanagari, or two Hinglish words), en (three words, none of them Hinglish), null
-- (too short to tell, or words we told them to type). The API holds the same list and rule (natural-manners.ts
-- chatVoiceOf); a test compares both.
create or replace function screening_v2.whatsapp_natural_text_voice(p_text text)
returns text
language plpgsql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_words text[];
  v_hi    integer;
  v_weak  integer;
begin
  if p_text ~ '[ऀ-ॿ]' then
    return 'hi';
  end if;
  v_words := array(select m[1] from regexp_matches(lower(translate(coalesce(p_text, ''), '''’', '')), '([a-z]+)', 'g') m);
  select count(*) into v_hi from unnest(v_words) w where w = any (string_to_array(
    'hai|hain|kya|nahi|nhi|kitna|kitni|kaise|kab|kahan|mujhe|aap|aapka|batao|bataiye|hoga|hogi|karna|karu|yaar|bhai|chahiye|milega|milegi|kuch|mein|toh|bhi|abhi|kaam|theek|acha|accha|ji|haan|na|ka|ki|ke|se|ko|par|ho|gaya|gayi|gaye|hoon|hu|raha|rahi|rahe|aayega|aayegi|hone|hona|samjhu|samjha|karo|kar|lo|diya|dijiye|kijiye|sakte|sakti|wala|wali|haath|mera|meri|mere|tum|aapko|kal|aaj|pehle|baad', '|'));
  -- names, English words and small words: in a message of four words or more they do not say Hinglish on their own (N80)
  select count(*) into v_weak from unnest(v_words) w where w in ('diya', 'kar', 'lo', 'ho', 'par', 'se', 'na');
  if v_hi >= 2 and not (cardinality(v_words) >= 4 and v_weak = v_hi) then
    return 'hi';
  end if;
  if v_hi = 0 and cardinality(v_words) >= 3 and array_to_string(v_words, ' ') not in (
    'call me now', 'yes call me', 'yes call then', 'not interested', 'other times', 'change time', 'cancel this time',
    'see times', 'call me tomorrow', 'call me today', 'call me later', 'call me', 'stop all calls', 'stop all messages',
    'dont call me', 'pick a time', 'keep the invite') then
    return 'en';
  end if;
  return null;
end;
$$;

-- The newest of their last 10 typed messages on this thread that says something. Taps never count. Nothing: English.
create or replace function screening_v2.whatsapp_natural_voice_for(p_thread_id uuid)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select x.v from (
      select screening_v2.whatsapp_natural_text_voice(cm.body) as v, cm.created_at, cm.seq
        from screening_v2.whatsapp_chat_messages cm
       where cm.thread_id = p_thread_id and cm.direction = 'in' and cm.kind = 'text' and cm.body is not null
       order by cm.created_at desc, cm.seq desc nulls last
       limit 10) x
     where x.v is not null
     order by x.created_at desc, x.seq desc nulls last
     limit 1), 'en');
$$;

-- N80: the newest cycle of this application has a live appointment that the candidate did not book on WhatsApp.
create or replace function screening_v2.whatsapp_natural_team_call(p_thread_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (
    select 1 from screening_v2.phone_appointments ap
     where ap.status in ('scheduled', 'confirmed') and ap.source is distinct from 'candidate_whatsapp'
       and ap.engagement_id = (select e.id from screening_v2.phone_engagements e
                                 join screening_v2.whatsapp_threads t on t.application_link_id = e.application_link_id
                                where t.id = p_thread_id
                                order by e.cycle_number desc, e.created_at desc, e.id desc limit 1));
$$;

-- ── 3. The one-line hunks in 0260's functions ────────────────────────────────────────────────────────────────────
-- In 0261 each function is written out in full with its line changed. Here each line is replaced where it stands, and
-- the file stops when it does not stand there exactly as often as expected.
do $$
declare
  r     record;
  v_def text;
  v_n   integer;
begin
  for r in select * from (values
    -- the voice of a reply: Hinglish only with both switches on
    ('whatsapp_natural_voice_set()', 1,
     'new.voice := ''en'';',
     'new.voice := case when screening_v2.whatsapp_natural_hinglish_on() then screening_v2.whatsapp_natural_voice_for(new.thread_id) else ''en'' end;'),
    -- the switch state for the panel
    ('whatsapp_natural_switch_state()', 1,
     '''natural_on'', coalesce(v_ctl.natural_on, false),',
     '''natural_on'', coalesce(v_ctl.natural_on, false), ''natural_hinglish_on'', coalesce(v_ctl.natural_hinglish_on, false),'),
    -- the open question tells which words it was asked in
    ('whatsapp_natural_open_ask(uuid,timestamp with time zone,text,timestamp with time zone)', 1,
     '''kind'', v_k, ''code'', r.reply_code,',
     '''kind'', v_k, ''voice'', r.voice, ''code'', r.reply_code,'),
    -- N50: "Kya main is role ki application close kar dun?" is a positive question: any yes to it closes. The English
    -- one ("Are you not interested?") still needs the plain words, and Lexy's question stays English.
    ('whatsapp_natural_route(uuid,jsonb,text,text,text,timestamp with time zone,boolean,boolean,timestamp with time zone)', 1,
     '(v_ans = ''yes'' and v_plain)) then',
     '(v_ans = ''yes'' and (v_plain or (not v_lexy and v_q ->> ''voice'' = ''hi'')))) then'),
    -- the claims tell the worker (its own no-detail lines)
    ('whatsapp_natural_claim(timestamp with time zone,integer,integer)', 1,
     '''natural'', true,',
     '''natural'', true, ''hinglish'', screening_v2.whatsapp_natural_hinglish_on(),'),
    -- N80: our team set the time of the live call: the chat cannot change it, so she does not offer to
    ('whatsapp_natural_claim(timestamp with time zone,integer,integer)', 1,
     '''time_open'', v_call = ''live'' and',
     '''team_call'', screening_v2.whatsapp_natural_team_call(v_id), ''time_open'', v_call = ''live'' and'),
    ('whatsapp_natural_lexy_claim(timestamp with time zone,integer,integer)', 1,
     '''natural'', true,',
     '''natural'', true, ''hinglish'', screening_v2.whatsapp_natural_hinglish_on(),')
  ) as h(fn, times, old_line, new_line) loop
    v_def := pg_get_functiondef(('screening_v2.' || r.fn)::regprocedure);
    continue when position(r.new_line in v_def) > 0;
    v_n := (length(v_def) - length(replace(v_def, r.old_line, ''))) / length(r.old_line);
    if v_n <> r.times then
      raise exception '% : expected % time(s), found %: %', r.fn, r.times, v_n, r.old_line;
    end if;
    execute replace(v_def, r.old_line, r.new_line);
  end loop;
end;
$$;

comment on function screening_v2.whatsapp_natural_hinglish_on() is '0261 "Hinglish replies": both switches are on.';
comment on function screening_v2.set_whatsapp_natural_hinglish_switch(boolean, integer, uuid, timestamptz) is
  '0261 "Hinglish replies": the owner''s switch, compare-and-set on version, one audit row.';
comment on function screening_v2.whatsapp_natural_text_voice(text) is
  '0261 "Hinglish replies": what language one typed message is in: hi, en, or null when it does not say.';
comment on function screening_v2.whatsapp_natural_team_call(uuid) is
  '0261 (N80): the live call of this application has a time that the candidate did not book on WhatsApp.';
comment on function screening_v2.whatsapp_natural_voice_for(uuid) is
  '0261 "Hinglish replies": the language of a chat, from the candidate''s newest typed message that says one.';

do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and p.proname in ('whatsapp_natural_hinglish_on', 'set_whatsapp_natural_hinglish_switch',
                         'whatsapp_natural_text_voice', 'whatsapp_natural_voice_for', 'whatsapp_natural_voice_set', 'whatsapp_natural_team_call',
                         'whatsapp_natural_switch_state', 'whatsapp_natural_open_ask', 'whatsapp_natural_route',
                         'whatsapp_natural_claim', 'whatsapp_natural_lexy_claim')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
