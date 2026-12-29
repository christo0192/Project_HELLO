-- THROWAWAY DATABASES ONLY. NEVER RUN THIS FILE ON PRODUCTION: it clears the dialler halt, closes calls and invents people.
-- =====================================================================
-- Independent life stories for 0269, "no quick redial after a disconnect". Written from the
-- described behaviour, not from the migration. Every person is synthetic, every number is built from
-- parts, every time is a pinned day in 2033; the clock is never read. One transaction, always rolled back.
--
--   psql -v throwaway=yes -f stories.sql                 the rule on (needs 0269)
--   psql -v throwaway=yes -v mode=null -f stories.sql    the setting null: prints a trace of the
--        same stories. The trace of the chain with 0269 must equal the trace of the chain that stops before it.
--
-- How a story runs: a small world plays the runtime (all sweeps, the scorer, the dial lists, admission) minute by
-- minute after a call and every quarter of an hour otherwise. The person behaves by a list, one entry per call:
--   drop:N  reaches question N, then the line goes      none  does not pick up       pre  hangs up before the consent line
--   finish  answers everything                           crash:N  our worker dies at question N
--   later:N:D:HH:MI  asks for a named time               defer:N  "call me later", no time
--   optout:N, wrong:N, refuse, noint:N                   as they say
--   yes     agrees to the notice, the line goes before an interview is bound to the call
--   late:N:S[:words[:pre|post]]  drops at question N and we hear of it S seconds later. The words (joined by +) are written on
--           WhatsApp 15 seconds after the line went and every 12 seconds then (pre), or 10 seconds after we heard (post)
--   latefin:S[:words[:pre|post]]  the same with everything answered and our worker's own closing word
--   long:N  is at question N and the call goes on (acts talk:M and hangup)
-- Words on WhatsApp (act say:...): btn (the button "Call me now"), now (typed), hello, thanks, ok, yes, no, notint, stop,
--   stopish ("please dont call me again"), tomorrow, btomorrow (the button), at.D.HH.MI (a time by button), time.D.HH.MI (typed).
--   With @2 behind it, it is filed under the second application of the same number.
-- =====================================================================
\set ON_ERROR_STOP on
\pset pager off
\pset tuples_only on
\pset format unaligned
\if :{?throwaway}
\else
  \set throwaway no
\endif
\if :{?mode}
\else
  \set mode rule
\endif
\if :{?only}
\else
  \set only '%'
\endif
set client_min_messages = warning;
select set_config('m9.throwaway', :'throwaway', false) as x \gset m9_
select set_config('m9.mode', :'mode', false) as x \gset m9_
select set_config('m9.only', :'only', false) as x \gset m9_

-- The guard: three independent signs of a throwaway database, all needed.
do $$
declare n bigint; m bigint;
begin
  if current_setting('m9.throwaway') <> 'yes' then
    raise exception 'STOP: these stories run on a throwaway database only. Say so with -v throwaway=yes.';
  end if;
  if inet_server_addr() is not null and not (inet_server_addr() <<= inet '127.0.0.0/8' or inet_server_addr() = inet '::1') then
    raise exception 'STOP: this database is not on this machine (%). Never run these stories against a remote database.', inet_server_addr();
  end if;
  select count(*), count(*) filter (where email is not null and email !~ '@example\.(test|com|org|invalid)$') into n, m from screening_v2.candidates;
  if n > 300 or m > 0 then
    raise exception 'STOP: this database holds % candidates, % of them not synthetic. It is not a throwaway one.', n, m;
  end if;
  if current_setting('m9.mode') not in ('rule', 'null') then raise exception 'mode is rule or null'; end if;
  if current_setting('m9.mode') = 'rule' and not exists (select 1 from information_schema.columns
       where table_schema = 'screening_v2' and table_name = 'phone_dial_rules' and column_name = 'drop_quick_percent') then
    raise exception 'phone_dial_rules.drop_quick_percent does not exist here: migration 0269 is not in this chain. Use -v mode=null.';
  end if;
end;
$$;

begin;
set local timezone = 'UTC';
set local lock_timeout = '20s';
set local jit = off;
create schema _m9;

-- The server hook of the inbound line: "a server is free". These stories are about the person, not the server.
create or replace function screening_v2.phone_inbound_server_take(p_call_uuid text, p_now timestamptz)
  returns boolean language sql security definer set search_path = pg_catalog, screening_v2 as $f$ select true $f$;

create table _m9.cfg (k text primary key, v text);
create table _m9.fx (tag text primary key, eng uuid not null, cand uuid not null, link uuid not null, phone text not null,
                     qn integer not null, rec boolean not null default false);
create table _m9.beh (eng uuid not null, n integer not null, what text not null, used boolean not null default false, primary key (eng, n));
create table _m9.ask (ord bigserial, eng uuid not null, at timestamptz not null, what text not null, done boolean not null default false);
create table _m9.log (ord bigserial, eng uuid, at timestamptz not null, what text not null, detail text, list text, kind text, req text, att uuid);
create table _m9.chk (ord bigserial, label text not null, pass boolean not null, detail text);
create table _m9.result (ord bigserial, crit text primary key, title text not null, status text not null, n integer not null default 0, detail text);
create table _m9.trace (story text not null, ord integer not null, line text not null, primary key (story, ord));

-- One check: recorded, never raised, so one failure does not hide the next. p_label says what a failure means for the person.
create function _m9.ok(p_label text, p_cond boolean, p_detail text default '') returns void language sql as $$
  insert into _m9.chk (label, pass, detail) values (p_label, p_cond is true, coalesce(p_detail, ''));
$$;
create function _m9.eq(p_label text, p_expected text, p_actual text) returns void language sql as $$
  insert into _m9.chk (label, pass, detail) values (p_label, p_expected is not distinct from p_actual,
          format('expected [%s] actual [%s]', coalesce(p_expected, 'null'), coalesce(p_actual, 'null')));
$$;
create function _m9.crit(p_crit text, p_title text, p_body text) returns void language plpgsql as $$
declare v_j jsonb; v_state text; v_msg text; v_ctx text; v_fail text;
begin
  if current_setting('m9.mode') <> 'rule' or not p_crit like any (string_to_array(current_setting('m9.only'), ',')) then return; end if;
  begin
    execute 'do ' || quote_literal(p_body);
    select coalesce(jsonb_agg(jsonb_build_object('l', label, 'p', pass, 'd', detail) order by ord), '[]') into v_j from _m9.chk;
    raise exception using errcode = 'M9OKK', message = v_j::text;
  exception
    when sqlstate 'M9OKK' then
      v_j := sqlerrm::jsonb;
      select string_agg('    ' || (x ->> 'l') || ': ' || (x ->> 'd'), E'\n') into v_fail from jsonb_array_elements(v_j) x where not (x ->> 'p')::boolean;
      insert into _m9.result (crit, title, status, n, detail)
      values (p_crit, p_title, case when jsonb_array_length(v_j) = 0 then 'error' when v_fail is null then 'pass' else 'fail' end,
              jsonb_array_length(v_j), coalesce(v_fail, case when jsonb_array_length(v_j) = 0 then '    no check ran' end));
    when others then
      get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text, v_ctx = pg_exception_context;
      insert into _m9.result (crit, title, status, detail)
      values (p_crit, p_title, 'error', '    ' || v_state || ': ' || v_msg || E'\n' || left(v_ctx, 900));
  end;
end;
$$;
create function _m9.dry(p_sql text) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  begin
    execute p_sql into r;
    raise exception using errcode = 'M9DRY', message = coalesce(r, 'null'::jsonb)::text;
  exception when sqlstate 'M9DRY' then return sqlerrm::jsonb;
  end;
end;
$$;

-- Day 1 is a Tuesday in 2033 that carries nothing else.
create function _m9.d(p_day integer, p_hh integer, p_mi integer, p_ss double precision default 0) returns timestamptz language sql stable as $$
  select ((date '2033-05-09' + p_day) + make_time(p_hh, p_mi, p_ss)) at time zone 'Asia/Kolkata';
$$;
create function _m9.show(t timestamptz) returns text language sql stable as $$
  select ((t at time zone 'Asia/Kolkata')::date - date '2033-05-09')::text || '/' || to_char(t at time zone 'Asia/Kolkata', 'HH24:MI');
$$;
create function _m9.id(p_what text, p_tag text) returns uuid language sql immutable as $$ select md5('m9:' || p_what || ':' || p_tag)::uuid; $$;
create function _m9.line() returns text language sql immutable as $$ select '+91' || '80' || lpad('69', 8, '0'); $$;
create function _m9.dig(p text) returns text language sql stable as $$ select screening_v2.sha256_hex(p); $$;

-- The switch. Works on a chain without the column as long as null is asked for.
create function _m9.set_rule(p_percent integer) returns void language plpgsql as $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'screening_v2' and table_name = 'phone_dial_rules' and column_name = 'drop_quick_percent') then
    execute 'update screening_v2.phone_dial_rules set drop_quick_percent = $1 where id' using p_percent;
  elsif p_percent is not null then raise exception 'm9: no drop_quick_percent on this chain';
  end if;
end;
$$;
create function _m9.mark(p_att uuid) returns text language sql volatile as $$
  select to_jsonb(a) ->> 'drop_rule' from screening_v2.phone_call_attempts a where a.id = p_att;
$$;

-- One prepared person: consent on file, enabled job, résumé ready, an eligible engagement.
create function _m9.mk(p_tag text, p_qn integer default 9, p_rec boolean default false) returns uuid language plpgsql as $$
declare
  v_role uuid := (select v::uuid from _m9.cfg where k = 'role');
  v_cand uuid := _m9.id('cand', p_tag); v_map uuid := _m9.id('map', p_tag); v_link uuid := _m9.id('link', p_tag); v_eng uuid := _m9.id('eng', p_tag);
  v_phone text := '+91' || '63' || lpad((('x' || substr(md5(p_tag), 1, 6))::bit(24)::integer)::text, 8, '0');
  s text;
begin
  insert into screening_v2.candidates (id, role_id, name, email, phone_e164, phone_valid)
  values (v_cand, v_role, 'm9 ' || p_tag, 'm9-' || lower(p_tag) || '@example.test', v_phone, true);
  insert into screening_v2.consent_records (candidate_id, status, consents, version, created_at)
  values (v_cand, 'granted', (select v::screening_v2.consent_type[] from _m9.cfg where k = 'required'), '2031-01-01.1', _m9.d(-90, 9, 0));
  insert into screening_v2.ashby_job_mappings (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode)
  values (v_map, 'm9-' || p_tag || '-job', v_role, '00000000-0000-4000-8000-0000000000ad', 'm9-' || p_tag || '-ai', 'm9-' || p_tag || '-ta', 'enabled', 'manual');
  insert into screening_v2.ashby_application_links (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle,
     candidate_id, intake_type, submitted_at, updated_at)
  values (v_link, 'm9-' || p_tag || '-app', 'm9-' || p_tag || '-job', v_map, repeat('h', 64), v_cand, 'resume_parsing', _m9.d(-20, 9, 0), _m9.d(-20, 9, 0));
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop
    perform screening_v2.advance_ashby_ingestion(v_link, s, null, null, null, null);
  end loop;
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, consent_record_id, state, created_at, updated_at)
  values (v_eng, v_link, v_cand, v_role, (select c.id from screening_v2.consent_records c where c.candidate_id = v_cand limit 1), 'eligible',
          _m9.d(-20, 9, 0), _m9.d(-20, 9, 0));
  insert into _m9.fx values (p_tag, v_eng, v_cand, v_link, v_phone, p_qn, p_rec);
  return v_eng;
end;
$$;
create function _m9.e(p uuid) returns screening_v2.phone_engagements language sql volatile as $$ select e.* from screening_v2.phone_engagements e where e.id = p; $$;
create function _m9.s(p uuid) returns screening_v2.call_sessions language sql volatile as $$
  select s.* from screening_v2.call_sessions s where s.id = coalesce((_m9.e(p)).session_id,
    (select a.session_id from screening_v2.phone_call_attempts a where a.engagement_id = p and a.session_id is not null order by a.admitted_at desc limit 1));
$$;
create function _m9.note(p_eng uuid, p_at timestamptz, p_what text, p_detail text default null, p_list text default null, p_kind text default null,
                         p_req text default null, p_att uuid default null) returns void language sql volatile as $$
  insert into _m9.log (eng, at, what, detail, list, kind, req, att) values (p_eng, p_at, p_what, p_detail, p_list, p_kind, p_req, p_att);
$$;
create function _m9.ev(p_att uuid, p_type text, p_at timestamptz, p_src text default 'internal') returns jsonb language sql volatile as $$
  select screening_v2.apply_phone_event(p_src, p_type, p_att, null,
    case when p_src <> 'internal' then 'm9.' || replace(p_att::text, '-', '') || '.' || p_type || '.' || (extract(epoch from p_at) * 1000)::bigint::text end,
    null, null, p_at);
$$;

-- The interview goes on to question p_to, half a minute each, through the function the worker uses. Answers the time.
create function _m9.advance(p_ses uuid, p_to integer, p_at timestamptz) returns timestamptz language plpgsql as $$
declare i integer; t timestamptz := p_at; r jsonb;
begin
  loop
    select coalesce(current_question_index, 0) into i from screening_v2.call_sessions where id = p_ses;
    exit when i >= p_to;
    t := t + interval '30 seconds';
    r := screening_v2.commit_phone_question_boundary(p_ses, 'k' || (i + 1), i, 'm9.' || replace(p_ses::text, '-', '') || '.' || i,
      jsonb_build_array(jsonb_build_object('speaker', 'bot', 'text', 'Question ' || (i + 1) || '?'),
                        jsonb_build_object('speaker', 'candidate', 'text', 'Synthetic answer ' || (i + 1) || '.')), 'asked_answered', t);
    if r ->> 'status' <> 'applied' then raise exception 'm9: answer % was not saved: %', i + 1, r; end if;
  end loop;
  return t;
end;
$$;
create function _m9.score(p_ses uuid, p_at timestamptz) returns void language plpgsql as $$
declare n integer := (select count(*) from screening_v2.phone_session_progress where session_id = p_ses);
begin
  insert into screening_v2.assessments (session_id, candidate_id, recommendation, overall_score, source, scoring_status,
                                        evidence_grade, evidence_reason, evidence_answered, provenance, created_at)
  select s.id, s.candidate_id, 'advance', 70, 'phone', 'complete', case when n = 0 then 'insufficient' else 'decision' end,
         case when n = 0 then 'no_candidate_speech' else 'complete_call' end, n,
         '{"schema_version":1,"provider":"deepseek","requestedModel":"deepseek-v4-pro","workload":"scoring","prompt_template_version":"m9","timestamp":"2033-01-01T00:00:00Z"}'::jsonb, p_at
    from screening_v2.call_sessions s where s.id = p_ses;
end;
$$;

-- One answered or unanswered call, played to its end. p_att is admitted (ours) or rung through (inbound). Answers the end time.
create function _m9.play(p_eng uuid, p_att uuid, p_at timestamptz, p_beh text) returns timestamptz language plpgsql as $$
declare
  w text := split_part(p_beh, ':', 1); n integer := nullif(split_part(p_beh, ':', 2), '')::integer; q integer := (select qn from _m9.fx where eng = p_eng);
  g screening_v2.phone_engagements%rowtype; s uuid; t timestamptz; r jsonb; rec boolean := (select x.rec from _m9.fx x where x.eng = p_eng); again boolean := false;
begin
  if w = 'none' then
    r := _m9.ev(p_att, 'sip.originate_timeout', p_at + interval '45 seconds');
    return p_at + interval '45 seconds';
  end if;
  perform _m9.ev(p_att, 'call.answered', p_at + interval '8 seconds');
  perform _m9.ev(p_att, 'classify.human', p_at + interval '12 seconds');
  if w = 'pre' then
    r := _m9.ev(p_att, 'sip.participant_left', p_at + interval '20 seconds', 'livekit_webhook');
    return p_at + interval '20 seconds';
  elsif w = 'refuse' then
    r := _m9.ev(p_att, 'disclosure.refused', p_at + interval '25 seconds');
    return p_at + interval '25 seconds';
  end if;
  t := p_at + interval '30 seconds';
  g := _m9.e(p_eng);
  if w = 'yes' then
    -- The dialler prepares a waiting room for every call; it is bound only when the interview starts, and here it never does.
    if not exists (select 1 from screening_v2.call_sessions where candidate_id = g.candidate_id and status in ('created', 'waiting', 'in_progress')) then
      s := _m9.id('ses', p_att::text);
      insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status, started_at, phone_engagement_id)
      values (s, g.candidate_id, g.role_id, 'live', 'livekit', 'phone-' || s::text, 'created', p_at,
              case when not exists (select 1 from screening_v2.call_sessions where phone_engagement_id = p_eng and status in ('created', 'waiting', 'in_progress')) then p_eng end);
      update screening_v2.call_sessions set status = 'waiting', waiting_at = p_at where id = s;
    end if;
    r := _m9.ev(p_att, 'disclosure.delivered', t);
    if (_m9.e(p_eng)).state <> 'in_call' then raise exception 'm9: the person said yes and the call is not in progress: %', r; end if;
    r := _m9.ev(p_att, 'sip.participant_left', t + interval '10 seconds', 'livekit_webhook');
    return t + interval '10 seconds';
  end if;
  if g.session_id is not null and (select status from screening_v2.call_sessions where id = g.session_id) = 'in_progress' then
    s := g.session_id;
    -- What the worker does: it reads whether the notice still covers this call. On a later day it does not (0269), so
    -- the notice is spoken and agreed to again; otherwise the interview simply goes on. Never one after the other.
    if to_regprocedure('screening_v2.phone_session_gate_stale(uuid,timestamptz)') is not null then
      execute 'select screening_v2.phone_session_gate_stale($1, $2)' into again using s, t;
    end if;
    r := _m9.ev(p_att, case when again then 'disclosure.delivered' else 'consent.resumed' end, t);
    perform _m9.note(p_eng, t, 'resumed', 'at question ' || (select coalesce(current_question_index, 0) from screening_v2.call_sessions where id = s) || ' of ' || q, p_att => p_att);
  elsif g.session_id is not null and (select status from screening_v2.call_sessions where id = g.session_id) in ('completed', 'expired', 'failed') then
    -- start_phone_assessment binds no second interview to this person: they hear the closing line and no question.
    r := _m9.ev(p_att, 'disclosure.delivered', t);
    perform _m9.note(p_eng, t, 'nothing to ask', 'the interview is closed: ' || coalesce(r ->> 'ignored_reason', 'in call'), p_att => p_att);
    r := _m9.ev(p_att, 'sip.participant_left', t + interval '10 seconds', 'livekit_webhook');
    return t + interval '10 seconds';
  else
    r := _m9.ev(p_att, 'disclosure.delivered', t);
    -- A waiting room left from an earlier call is used again, as the dialler does.
    select id into s from screening_v2.call_sessions where phone_engagement_id = p_eng and status = 'waiting';
    if s is null then
      s := _m9.id('ses', p_att::text);
      insert into screening_v2.call_sessions (id, candidate_id, role_id, mode, provider, external_call_id, status, started_at, phone_engagement_id)
      values (s, g.candidate_id, g.role_id, 'live', 'livekit', 'phone-' || s::text, 'created', t,
              case when not exists (select 1 from screening_v2.call_sessions where phone_engagement_id = p_eng and status in ('created', 'waiting', 'in_progress')) then p_eng end);
      update screening_v2.call_sessions set status = 'waiting', waiting_at = t where id = s;
    end if;
    update screening_v2.call_sessions set status = 'in_progress' where id = s;
    update screening_v2.phone_engagements set session_id = s where id = p_eng;
    insert into screening_v2.phone_session_plans (session_id, engagement_id, source, question_count, questions)
    select s, p_eng, 'default', q, jsonb_agg(jsonb_build_object('key', 'k' || i, 'text', 'Question ' || i || '?', 'hint', null) order by i) from generate_series(1, q) i;
    perform _m9.note(p_eng, t, 'started', 'a new interview of ' || q, p_att => p_att);
  end if;
  if (_m9.e(p_eng)).state <> 'in_call' then raise exception 'm9: the person said yes and the call is not in progress: %', r; end if;
  update screening_v2.phone_call_attempts set session_id = s where id = p_att and session_id is distinct from s;
  if rec then
    update screening_v2.call_sessions set recording_egress_id = 'EG_worker_' || p_att, recording_egress_status = 'active'
     where id = s and recording_egress_id is null;
  end if;
  t := _m9.advance(s, case when w in ('finish', 'latefin') then q else coalesce(n, 0) end, t);
  t := t + interval '10 seconds';
  case w
    when 'drop' then r := _m9.ev(p_att, 'sip.participant_left', t, 'livekit_webhook');
    when 'optout' then r := _m9.ev(p_att, 'candidate.opt_out', t);
    when 'wrong' then r := _m9.ev(p_att, 'candidate.wrong_number', t);
    when 'noint' then r := _m9.ev(p_att, 'candidate.not_interested', t);
    when 'defer' then r := _m9.ev(p_att, 'callback.deferred_in_call', t);
    when 'later' then
      r := screening_v2.confirm_candidate_voice_callback(p_att, _m9.d(split_part(p_beh, ':', 3)::integer, split_part(p_beh, ':', 4)::integer, split_part(p_beh, ':', 5)::integer), t);
      perform _m9.note(p_eng, t, 'named a time', r ->> 'status', p_att => p_att);
    when 'finish' then
      update screening_v2.call_sessions set status = 'completed', terminal_reason = 'conversation_complete', ended_at = t where id = s;
      perform _m9.score(s, t);
      perform _m9.note(p_eng, t, 'scored', 'complete');
      r := _m9.ev(p_att, 'assessment.completed', t);
    when 'crash', 'long' then r := '{"status":"nobody told us"}';
    when 'late', 'latefin' then
      r := '{"status":"we hear of it later"}';
      declare
        x integer := split_part(p_beh, ':', case w when 'late' then 3 else 2 end)::integer; m text; j integer := 0;
        words text := nullif(split_part(p_beh, ':', case w when 'late' then 4 else 3 end), ''); post boolean := p_beh like '%:post';
      begin
        insert into _m9.ask (eng, at, what) values (p_eng, t + make_interval(secs => x), case w when 'late' then 'hangup' else 'finished' end);
        foreach m in array coalesce(string_to_array(words, '+'), '{}') loop
          insert into _m9.ask (eng, at, what) values (p_eng, t + make_interval(secs => case when post then x + 10 else 15 end + 12 * j), 'say:' || m);
          j := j + 1;
        end loop;
      end;
    else raise exception 'm9: no behaviour %', p_beh;
  end case;
  if w not in ('crash', 'later', 'late', 'latefin', 'long') and (r ->> 'status' is distinct from 'applied' or r ->> 'ignored_reason' is not null) then
    perform _m9.note(p_eng, t, 'event not applied', w || ' ' || coalesce(r ->> 'ignored_reason', r ->> 'status'), p_att => p_att);
  end if;
  return t;
end;
$$;

-- Which of our dial lists offers this person now.
create function _m9.lists(p_eng uuid, t timestamptz) returns text language sql volatile as $$
  select nullif(concat_ws(',',
    case when exists (select 1 from screening_v2.list_phone_wa_tap_due(t, 50, 120, false) d where d.id = p_eng) then 'tap' end,
    case when exists (select 1 from screening_v2.list_phone_callback_due(t, 50, 120, false) d where d.id = p_eng) then 'press' end,
    case when exists (select 1 from screening_v2.list_phone_wa_book_due(t, 50, 120, false) d where d.id = p_eng) then 'booked' end,
    case when exists (select 1 from screening_v2.list_phone_call_now_due(t, 50, 120, false) d where d.id = p_eng) then 'call_now' end,
    case when exists (select 1 from screening_v2.list_phone_due(t, 200, 120, null, false) d where d.id = p_eng) then 'due' end), '');
$$;
create function _m9.kind(p_eng uuid) returns text language sql volatile as $$
  select case state when 'reconnecting' then 'reconnect' when 'scheduled' then 'scheduled'
                    else case when no_answer_attempts > 0 then 'no_answer_retry' else 'initial' end end
    from screening_v2.phone_engagements where id = p_eng;
$$;
create function _m9.would(p_eng uuid, t timestamptz, p_kind text default null) returns text language sql volatile as $$
  select _m9.dry(format('select screening_v2.admit_phone_attempt(%L::uuid, %L, ''m9'', 900, %L::timestamptz)', p_eng, coalesce(p_kind, _m9.kind(p_eng)), t)) ->> 'status';
$$;

-- Everything the runtime does without being asked, at one moment.
create function _m9.sweeps(t timestamptz) returns void language plpgsql as $$
declare r jsonb; x jsonb; pr boolean; q uuid;
begin
  perform screening_v2.reclaim_phone_attempt_leases(50, t);
  perform screening_v2.sweep_phone_day_rolled(50, t);
  perform screening_v2.sweep_phone_same_day_retry(50, t);
  perform screening_v2.expire_phone_appointments(900, 50, t);
  perform screening_v2.sweep_phone_orphan_sessions(50, 14400, t);
  perform screening_v2.sweep_phone_stranded_recordings(50, 7200, t);
  pr := (screening_v2.work_probe_phone(t, '{"full": true}'::jsonb) -> 'sweeps' ->> 'partialfin')::boolean;
  r := screening_v2.finalize_phone_partial_sessions(25, 180, t);
  if pr is distinct from ((r ->> 'examined')::integer > 0) then
    perform _m9.note(null, t, 'probe mismatch', 'probe says ' || coalesce(pr::text, 'null') || ', the closing sweep looked at ' || (r ->> 'examined'));
  end if;
  for x in select * from jsonb_array_elements(r -> 'sessions') loop
    q := (x ->> 'engagement_id')::uuid;
    if (x ->> 'transitioned')::boolean then perform _m9.note(q, t, 'closed', 'after ' || (x ->> 'covered') || ' of ' || (x ->> 'total') || ', ' || (x ->> 'disconnect_reason') || coalesce(', no score: ' || (x ->> 'suppress_reason'), '')); end if;
    if not (x ->> 'callback_booked')::boolean and not (x ->> 'score_suppressed')::boolean
       and coalesce((select v from _m9.cfg where k = 'scorer'), 'on') <> 'on' then
      -- The scoring is waiting, or it has given up: the job row is all there is.
      insert into screening_v2.job_queue (name, payload, status, dedup_key, scheduled_at, created_at)
      select 'phone.assessment', jsonb_build_object('session_id', x ->> 'session_id', 'partial', true), (select v from _m9.cfg where k = 'scorer'),
             'phone.assessment:' || (x ->> 'session_id'), t, t
       where not exists (select 1 from screening_v2.job_queue where name = 'phone.assessment' and dedup_key = 'phone.assessment:' || (x ->> 'session_id'));
    elsif not (x ->> 'callback_booked')::boolean and not (x ->> 'score_suppressed')::boolean then
      if not exists (select 1 from screening_v2.assessments a where a.session_id = (x ->> 'session_id')::uuid) then
        perform _m9.score((x ->> 'session_id')::uuid, t);
      end if;
      perform _m9.note(q, t, 'scored', 'partial ' || (x ->> 'covered'));
    end if;
  end loop;
  perform screening_v2.sweep_phone_stranded_sessions(25, t, 900);
end;
$$;

create function _m9.thread(p_eng uuid, t timestamptz) returns uuid language plpgsql as $$
declare v uuid; f _m9.fx%rowtype;
begin
  select * into f from _m9.fx where eng = p_eng;
  select id into v from screening_v2.whatsapp_threads where application_link_id = f.link;
  if v is null then
    insert into screening_v2.whatsapp_threads (id, application_link_id, candidate_id, lane, recipient_sha256, last_outbound_at, last_activity_at, created_at, updated_at)
    values (_m9.id('thread', f.tag), f.link, f.cand, 'warm', _m9.dig(f.phone), t, t, t, t) returning id into v;
  end if;
  return v;
end;
$$;
-- The newest round of this person's application: a message after their calls are over opens a new one (0268).
create function _m9.cur(p_eng uuid) returns uuid language sql volatile as $$
  select n.id from screening_v2.phone_engagements e join screening_v2.phone_engagements n on n.application_link_id = e.application_link_id
   where e.id = p_eng order by n.cycle_number desc, n.created_at desc, n.id desc limit 1;
$$;
create function _m9.follow(t timestamptz) returns void language plpgsql as $$
declare f record;
begin
  for f in select x.eng as old, _m9.cur(x.eng) as new from _m9.fx x loop
    continue when f.old = f.new;
    update _m9.beh set eng = f.new where eng = f.old; update _m9.ask set eng = f.new where eng = f.old;
    update _m9.log set eng = f.new where eng = f.old; update _m9.fx set eng = f.new where eng = f.old;
    perform _m9.note(f.new, t, 'a new round');
  end loop;
end;
$$;
-- A second application of the same person, on the same number. Its calls are over; its chat is there.
create function _m9.second(p_eng uuid, t timestamptz) returns void language plpgsql as $$
declare f _m9.fx%rowtype; m uuid; l uuid; e uuid; s text;
begin
  select * into f from _m9.fx where eng = p_eng;
  m := _m9.id('map2', f.tag); l := _m9.id('link2', f.tag); e := _m9.id('eng2', f.tag);
  insert into screening_v2.ashby_job_mappings (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode, label)
  select m, 'm9-' || f.tag || '-job2', x.role_id, x.owner_id, 'm9-' || f.tag || '-ai2', 'm9-' || f.tag || '-ta2', 'enabled', 'manual', 'Second synthetic job'
    from screening_v2.ashby_job_mappings x where x.id = _m9.id('map', f.tag);
  insert into screening_v2.ashby_application_links (id, external_application_id, external_job_id, job_mapping_id, external_resume_file_handle, candidate_id, intake_type, submitted_at, updated_at)
  values (l, 'm9-' || f.tag || '-app2', 'm9-' || f.tag || '-job2', m, repeat('k', 64), f.cand, 'resume_parsing', t, t);
  foreach s in array array['queued','fetching','scanning','extracting','structuring','ready'] loop perform screening_v2.advance_ashby_ingestion(l, s, null, null, null, null); end loop;
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, consent_record_id, state, state_reason, terminal_at, created_at, updated_at)
  select e, l, x.candidate_id, x.role_id, x.consent_record_id, 'abandoned_no_answer', 'no_answer', t, t, t from screening_v2.phone_engagements x where x.id = p_eng;
  insert into screening_v2.whatsapp_threads (id, application_link_id, candidate_id, lane, recipient_sha256, last_outbound_at, last_activity_at, created_at, updated_at)
  values (_m9.id('thread2', f.tag), l, f.cand, 'warm', _m9.dig(f.phone), t, t, t, t);
end;
$$;
-- One message of ours, long ago, on every chat of this number: what a reply can be attached to.
create function _m9.first_words(p_eng uuid, t timestamptz) returns void language sql volatile as $$
  insert into screening_v2.whatsapp_messages (thread_id, engagement_id, cycle_number, purpose, status, recipient_sha256, ist_date, attempts, created_at, sent_at, status_at, provider_sha256)
  select w.id, e.id, e.cycle_number, 'warm_notice', 'sent', w.recipient_sha256, screening_v2.phone_ist_date(x.at), 1, x.at, x.at, x.at, _m9.dig('m9.ctx.' || w.application_link_id)
    from screening_v2.whatsapp_threads w join screening_v2.phone_engagements e on e.application_link_id = w.application_link_id
    cross join lateral (select t - case when w.id = _m9.id('thread2', (select tag from _m9.fx where eng = p_eng)) then interval '1 day' else interval '0' end as at) x
   where w.recipient_sha256 = _m9.dig((select phone from _m9.fx where eng = p_eng));
$$;
-- They write. What the API makes of the words is in the item (class, tap, nat), as whatsapp_natural_assert.sql has it.
create function _m9.item(p_eng uuid, t timestamptz, p_word text) returns jsonb language plpgsql as $$
declare f _m9.fx%rowtype; w text := split_part(split_part(p_word, '@', 1), '.', 1); two boolean := p_word like '%@2'; l uuid; th uuid; i jsonb; slot text;
begin
  select * into f from _m9.fx where eng = p_eng;
  l := case when two then _m9.id('link2', f.tag) else f.link end;
  select id into strict th from screening_v2.whatsapp_threads where application_link_id = l;
  if w in ('at', 'time') then
    slot := to_char(_m9.d(split_part(p_word, '.', 2)::integer, split_part(p_word, '.', 3)::integer, split_part(split_part(p_word, '@', 1), '.', 4)::integer) at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI');
  end if;
  i := case w
    when 'btn' then '{"kind":"button","choice":"yes","tap":true,"label":"Call me now","nat":{"v":1}}'
    when 'btomorrow' then '{"kind":"button","choice":"tomorrow","label":"Call me tomorrow","nat":{"v":1}}'
    when 'at' then jsonb_build_object('kind', 'button', 'choice', 'at', 'label', 'Yes, call then', 'book_slot', slot, 'nat', '{"v":1}'::jsonb)
    when 'time' then jsonb_build_object('text', 'call me at that time', 'class', 'other', 'nat', '{"v":1}'::jsonb, 'book', jsonb_build_object('kind', 'at', 'slot', slot))
    when 'now' then '{"text":"call me now","class":"yes","call_ask":true,"tap":true,"nat":{"v":1,"ans":"want"}}'
    when 'yes' then '{"text":"yes","class":"yes","nat":{"v":1,"ans":"yes","plain":true}}'
    when 'ok' then '{"text":"ok","class":"yes","nat":{"v":1,"ans":"ok"}}'
    when 'no' then '{"text":"no","class":"no","nat":{"v":1,"ans":"no"}}'
    when 'notint' then '{"text":"not interested","class":"no","nat":{"v":1,"ans":"not_int"}}'
    when 'thumb' then '{"text":"\ud83d\udc4d","class":"other","nat":{"v":1,"ans":"thumb"}}'
    when 'stop' then '{"text":"stop","class":"stop","nat":{"v":1}}'
    when 'stopish' then '{"text":"please dont call me again","class":"stop_maybe","nat":{"v":1}}'
    when 'tomorrow' then '{"text":"tomorrow","class":"tomorrow","nat":{"v":1}}'
    when 'thanks' then '{"text":"thanks","class":"other","nat":{"v":1}}'
    when 'hello' then '{"text":"hello","class":"other","nat":{"v":1}}' end::jsonb;
  if i is null then raise exception 'm9: no word %', p_word; end if;
  i := jsonb_build_object('mid_sha', _m9.dig('m9.in.' || f.tag || t || p_word), 'from_sha', _m9.dig(f.phone), 'kind', 'text',
         'at', to_char(t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) || i;
  if i ->> 'kind' = 'button' then i := i || jsonb_build_object('thread_hint', th);
  elsif exists (select 1 from screening_v2.whatsapp_threads x where x.id = _m9.id('thread2', f.tag)) then i := i || jsonb_build_object('context_sha', _m9.dig('m9.ctx.' || l)); end if;
  return i;
end;
$$;
-- Words joined by & come in one webhook batch, with the same received time.
create function _m9.say(p_eng uuid, t timestamptz, p_words text) returns text language plpgsql as $$
declare r jsonb; a jsonb;
begin
  select jsonb_agg(_m9.item(p_eng, t, w) order by o) into a from unnest(string_to_array(p_words, '&')) with ordinality z(w, o);
  r := screening_v2.whatsapp_record_inbound(a, true, t);
  if (r ->> 'matched')::integer is distinct from jsonb_array_length(a) then raise exception 'm9: "%" reached no chat: %', p_words, r; end if;
  return (select string_agg(k, ',' order by k) from jsonb_object_keys(r -> 'actions') k);
end;
$$;
-- The WhatsApp side of one moment, in the order of the API's own tick. The chat model answers with a line that promises nothing.
create function _m9.wa_tick(t timestamptz) returns void language plpgsql as $$
declare i jsonb; r jsonb; m screening_v2.whatsapp_messages%rowtype; f record; two boolean;
begin
  perform screening_v2.whatsapp_heartbeat(t);
  perform screening_v2.whatsapp_natural_expire(t);
  perform screening_v2.whatsapp_reconcile(t, 200);
  for i in select * from jsonb_array_elements(coalesce(screening_v2.whatsapp_natural_claim(t, 5, 300) -> 'items', '[]'::jsonb)) loop
    r := screening_v2.whatsapp_natural_settle((i ->> 'thread_id')::uuid, (i ->> 'claimed_at')::timestamptz, 'chat', '{"kind":"reply","text":"The office hours are 10 AM to 7 PM."}', t);
    if r ->> 'status' <> 'ok' then perform _m9.note(null, t, 'the chat answer was refused', r ->> 'status'); end if;
  end loop;
  perform screening_v2.whatsapp_tap_followups(t, 20);
  perform _m9.follow(t);
  for f in select x.eng, x.link from _m9.fx x join screening_v2.phone_engagements e on e.id = x.eng where e.terminal_at is null loop
    if exists (select 1 from screening_v2.whatsapp_messages q join screening_v2.whatsapp_threads w on w.id = q.thread_id
                where w.application_link_id = f.link and q.status = 'queued' and screening_v2.whatsapp_reply_tells(q.reply_code)) and _m9.lists(f.eng, t) is not null then
      perform _m9.note(f.eng, t, 'offered before our answer', _m9.lists(f.eng, t));
    end if;
  end loop;
  for i in select * from jsonb_array_elements(coalesce(screening_v2.whatsapp_claim(t, 50) -> 'items', '[]'::jsonb)) loop
    select * into m from screening_v2.whatsapp_messages where id = (i ->> 'message_id')::uuid;
    perform screening_v2.whatsapp_settle(m.id, 'sent', _m9.dig('m9.out.' || m.id), null, null, t);
    select x.eng, w.application_link_id = _m9.id('link2', x.tag) as two into f from screening_v2.whatsapp_threads w, _m9.fx x
     where w.id = m.thread_id and (x.link = w.application_link_id or _m9.id('link2', x.tag) = w.application_link_id);
    continue when not found;
    perform _m9.note(f.eng, t, 'they read', coalesce(m.reply_code, m.purpose) || case when f.two then '@2' else '' end);
    if screening_v2.whatsapp_reply_tells(m.reply_code) and exists (select 1 from screening_v2.whatsapp_threads w where w.recipient_sha256 = m.recipient_sha256 and w.pending_confirm = 'stop') then
      perform _m9.note(f.eng, t, 'a call promised while the stop question is open', m.reply_code);
    end if;
  end loop;
end;
$$;
-- What the person (or the team) does of their own accord.
create function _m9.act(p_eng uuid, t timestamptz, p_what text) returns timestamptz language plpgsql as $$
declare w text := split_part(p_what, ':', 1); a2 text := split_part(p_what, ':', 2); r text; j jsonb; f _m9.fx%rowtype; at_ uuid; b text; en timestamptz := t; st timestamptz;
begin
  if not exists (select 1 from _m9.fx where eng = p_eng) then p_eng := _m9.cur(p_eng); end if;   -- the chat opened a new round meanwhile
  select * into f from _m9.fx where eng = p_eng;
  case w
    when 'say' then r := _m9.say(p_eng, t, a2); perform _m9.follow(t); p_eng := _m9.cur(p_eng);
    when 'hangup' then
      select id into at_ from screening_v2.phone_call_attempts where engagement_id = p_eng order by admitted_at desc limit 1;
      j := _m9.ev(at_, 'sip.participant_left', t, 'livekit_webhook'); r := coalesce(j ->> 'ignored_reason', j ->> 'status');
    when 'finished' then
      select id into at_ from screening_v2.phone_call_attempts where engagement_id = p_eng order by admitted_at desc limit 1;
      update screening_v2.call_sessions set status = 'completed', terminal_reason = 'conversation_complete', ended_at = t where id = (_m9.e(p_eng)).session_id;
      perform _m9.score((_m9.e(p_eng)).session_id, t); perform _m9.note(p_eng, t, 'scored', 'complete');
      j := _m9.ev(at_, 'assessment.completed', t); r := coalesce(j ->> 'ignored_reason', j ->> 'status');
    when 'talk' then en := _m9.advance((_m9.e(p_eng)).session_id, a2::integer, t); r := 'goes on to question ' || a2;
    when 'tap' then r := screening_v2.whatsapp_tap_press(_m9.thread(p_eng, t - interval '1 minute'), t);
    when 'press' then
      perform screening_v2.phone_callback_answer(_m9.id('call', p_eng::text || t::text)::text, f.phone, _m9.line(), t);
      j := screening_v2.phone_callback_digits(_m9.id('call', p_eng::text || t::text)::text, '1', f.phone, t + interval '8 seconds');
      r := coalesce(j ->> 'outcome', j ->> 'say', j::text);
      en := t + interval '10 seconds';   -- the lists are read again after the press, as the dialler does every few seconds
    when 'book' then
      st := _m9.d(split_part(p_what, ':', 3)::integer, split_part(p_what, ':', 4)::integer, split_part(p_what, ':', 5)::integer);
      r := '';
      if a2 = 'candidate_whatsapp' then at_ := _m9.thread(p_eng, t - interval '1 minute'); r := screening_v2.whatsapp_book_check(at_, st, false, t) || ' '; end if;
      j := screening_v2.schedule_phone_appointment(p_eng, st, st + interval '15 minutes', a2,
             case when a2 = 'hr_manual' then '00000000-0000-4000-8000-0000000000ad'::uuid end, null, t);
      r := r || (j ->> 'status');
    when 'ring' then
      j := screening_v2.phone_inbound_answer(_m9.id('call', p_eng::text || t::text)::text, f.phone, _m9.line(), t, 'm9-in', false, 'all', null, false, false);
      r := j ->> 'route';
      if r = 'bot' then
        at_ := (j ->> 'attempt_id')::uuid;
        select what into b from _m9.beh where eng = p_eng and not used order by n limit 1;
        update _m9.beh set used = true where eng = p_eng and n = (select min(n) from _m9.beh where eng = p_eng and not used);
        perform _m9.note(p_eng, t, 'rang us', coalesce(b, 'pre'), 'inbound', 'inbound', null, at_);
        en := _m9.play(p_eng, at_, t, coalesce(b, 'pre'));
      end if;
    when 'rule' then perform _m9.set_rule(nullif(a2, 'null')::integer); r := 'set';
    when 'scorer' then insert into _m9.cfg values ('scorer', a2) on conflict (k) do update set v = excluded.v; r := a2;
    when 'scorenow' then
      r := 'nothing waiting';
      for at_ in select q.id from screening_v2.call_sessions q where q.candidate_id = f.cand
          and exists (select 1 from screening_v2.job_queue b where b.name = 'phone.assessment' and b.dedup_key = 'phone.assessment:' || q.id and b.status = 'pending') loop
        perform _m9.score(at_, t); update screening_v2.job_queue set status = 'completed', completed_at = t where dedup_key = 'phone.assessment:' || at_;
        perform _m9.note(p_eng, t, 'scored', 'late'); r := 'scored now';
      end loop;
    when 'suppress' then j := screening_v2.suppress_candidate_phone(f.cand, 'candidate_opt_out', 'candidate', null, t); r := j ->> 'status';
    when 'lateoptout' then
      select id into at_ from screening_v2.phone_call_attempts where engagement_id = p_eng order by admitted_at desc limit 1;
      j := _m9.ev(at_, 'candidate.opt_out', t); r := coalesce(j ->> 'ignored_reason', j ->> 'status');
    when 'cancel' then j := screening_v2.apply_phone_event('internal', 'hr.cancelled', null, p_eng, 'm9.hr.' || p_eng, null, null, t); r := j ->> 'status';
    when 'over' then
      update screening_v2.call_sessions set status = 'expired', terminal_reason = 'idle_timeout', ended_at = t where id = (_m9.e(p_eng)).session_id and status = 'in_progress';
      r := case when found then 'interview over' else 'was over already' end;
    when 'halt' then update screening_v2.phone_control set halted_at = t, halt_reason = 'operator_pause', halt_actor_id = '00000000-0000-4000-8000-0000000000ad' where control_key = 'default'; r := 'dialler off';
    when 'unhalt' then update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default'; r := 'dialler on';
    else raise exception 'm9: no act %', p_what;
  end case;
  perform _m9.note(p_eng, t, 'asked ' || p_what, r);
  return en;
end;
$$;

-- The world from its clock to p_to.
create function _m9.run(p_to timestamptz) returns void language plpgsql as $$
declare
  t timestamptz := (select v::timestamptz from _m9.cfg where k = 'clock'); nx timestamptz; last_end timestamptz := coalesce((select v::timestamptz from _m9.cfg where k = 'last_end'), t - interval '1 day');
  f record; q record; l text; r jsonb; a uuid; b text; en timestamptz; st text; lt time; c timestamptz; v_kind text;
begin
  while t <= p_to loop
    for q in select * from _m9.ask where not done and at <= t order by at, ord loop
      en := _m9.act(q.eng, t, q.what);
      update _m9.ask set done = true where ord = q.ord;
      if en > t then last_end := en; t := en; end if;
    end loop;
    perform _m9.sweeps(t);
    if exists (select 1 from _m9.cfg where k = 'wa') then perform _m9.wa_tick(t); end if;
    for f in select fx.eng from _m9.fx join screening_v2.phone_engagements e on e.id = fx.eng where e.terminal_at is null order by fx.tag loop
      l := _m9.lists(f.eng, t);
      continue when l is null;
      v_kind := _m9.kind(f.eng);
      r := screening_v2.admit_phone_attempt(f.eng, v_kind, 'm9', 900, t);
      if r ->> 'status' <> 'ok' then
        if not exists (select 1 from _m9.log where eng = f.eng and what = 'offered, refused' and detail = r ->> 'status' and at > t - interval '1 day') then
          perform _m9.note(f.eng, t, 'offered, refused', r ->> 'status', l, v_kind);
        end if;
        continue;
      end if;
      a := (r ->> 'attempt_id')::uuid;
      st := screening_v2.stamp_phone_attempt_dial(a, (r ->> 'lease_token')::uuid, null, t + interval '1 second');
      if st <> 'stamped' then raise exception 'm9: stamp answered %', st; end if;
      select what into b from _m9.beh where eng = f.eng and not used order by n limit 1;
      update _m9.beh set used = true where eng = f.eng and n = (select min(n) from _m9.beh where eng = f.eng and not used);
      perform _m9.note(f.eng, t, 'we called', coalesce(b, 'none'), l, v_kind, (select requested_by from screening_v2.phone_call_attempts where id = a), a);
      en := _m9.play(f.eng, a, t + interval '2 seconds', coalesce(b, 'none'));
      last_end := greatest(last_end, en);
    end loop;
    lt := (t at time zone 'Asia/Kolkata')::time;
    nx := case when t < last_end + interval '20 minutes' then greatest(date_trunc('minute', last_end), date_trunc('minute', t)) + interval '1 minute'
               when lt >= time '08:45' and lt < time '21:15' then date_trunc('hour', t) + (floor(extract(minute from t) / 15) + 1) * interval '15 minutes'
               else date_trunc('hour', t) + interval '1 hour' end;
    select min(z) into c from (
      select ((t at time zone 'Asia/Kolkata')::date + x) at time zone 'Asia/Kolkata' as z from unnest(array[time '08:59', time '09:00', time '20:59', time '21:00']) x
      union all select at from _m9.ask where not done) y where z > t;
    t := least(nx, coalesce(c, nx));
  end loop;
  insert into _m9.cfg values ('clock', t::text), ('last_end', last_end::text) on conflict (k) do update set v = excluded.v;
end;
$$;

-- A story: who, how many questions, when the world starts, how the person behaves, what they do of their own accord.
create table _m9.story (name text primary key, qn integer not null default 9, start text not null default '1:10:00', beh text[] not null,
                        acts text[] not null default '{}', days integer not null default 6, rec boolean not null default false, pct integer default 50,
                        wa boolean not null default false, two boolean not null default false);
insert into _m9.story (name, beh, acts) values
  ('S01', '{drop:2,drop:2,drop:2,drop:2,drop:2}', '{}'),
  ('S02', '{drop:5,drop:7,drop:7,drop:7,drop:7}', '{}'),
  ('S02b', '{drop:5,finish}', '{}'),
  ('S04', '{drop:5,none,drop:6,drop:6}', '{}'),
  ('S05', '{none,none,drop:6,drop:7}', '{}'),
  ('S06', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:11:00 tap"}'),
  ('S06b', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:11:00 press"}'),
  ('S06c', '{drop:2,finish}', '{"1:11:00 tap"}'),
  ('S06d', '{drop:2,drop:6,drop:7,drop:7,drop:7}', '{"1:11:00 tap"}'),
  ('S07', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:12:00 book:hr_manual:1:16:00"}'),
  ('S07b', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:12:00 book:candidate_whatsapp:1:16:00"}'),
  ('S08', '{drop:2,drop:3,drop:3,drop:3,drop:3,drop:3}', '{"1:10:00 book:hr_manual:1:15:00","1:11:00 ring"}'),
  ('S08b', '{drop:5,drop:6,drop:6,drop:6,drop:6,drop:6}', '{"1:10:00 book:hr_manual:1:15:00","1:14:54 ring"}'),
  ('S09', '{drop:2,later:3:3:16:00,drop:3,drop:3,drop:3}', '{}'),
  ('S09b', '{drop:2,defer:3,drop:3,drop:3}', '{}'),
  ('S10', '{drop:2,optout:3,drop:3}', '{}'),
  ('S10b', '{drop:2,drop:3}', '{"1:10:02 lateoptout"}'),
  ('S11', '{drop:2,none,none,none,none}', '{}'),
  ('S11b', '{drop:2,none,none,none,none}', '{"1:11:00 tap"}'),
  ('S12', '{drop:5,crash:6,drop:7,drop:7}', '{}'),
  ('S12b', '{none,drop:5,crash:6,drop:7}', '{}'),
  ('S13', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:10:02 rule:null"}'),
  ('S15', '{drop:2,drop:3,drop:3}', '{"1:12:00 over"}'),
  ('S16', '{drop:2,drop:3}', '{"1:12:00 halt"}'),
  ('S16b', '{drop:2,drop:3,drop:3}', '{"1:12:00 book:hr_manual:8:11:00"}'),
  ('S17', '{drop:2,drop:3}', '{"1:10:30 suppress"}'),
  ('S17b', '{drop:5,drop:6}', '{"1:10:03 suppress"}'),
  ('S20', '{drop:9,drop:9}', '{}'),
  ('S22', '{drop:2,drop:3,drop:3,drop:4,drop:4,drop:4,drop:4}', '{"1:11:00 tap","2:12:00 ring"}'),
  ('S23', '{none,drop:5,drop:8,drop:8}', '{}'),
  ('S24', '{drop:2,refuse,drop:3}', '{}'),
  ('S24b', '{drop:2,wrong:2,drop:3}', '{}'),
  ('S24c', '{drop:2,noint:3,drop:3}', '{}'),
  ('X01', '{drop:2,drop:3,drop:3}', '{}'),
  ('X02', '{drop:5,crash:6,drop:7}', '{}'),
  ('X03', '{drop:2,pre,pre,drop:3}', '{}'),
  ('X04', '{drop:5,pre,drop:6,drop:6}', '{}'),
  ('X05', '{drop:0,drop:0,drop:0,drop:0,drop:0}', '{}'),
  ('X06', '{drop:2,drop:3}', '{"1:12:00 cancel"}'),
  ('X07', '{pre,pre,drop:2,drop:3}', '{}'),
  ('X08', '{drop:2,crash:3,drop:4,drop:4}', '{}'),
  ('X09', '{drop:2,drop:5,drop:6,drop:6}', '{}');
insert into _m9.story (name, beh, acts) values
  ('X11', '{drop:2,drop:3}', '{"1:12:00 halt"}'), ('X11b', '{drop:2,drop:3}', '{"1:12:00 halt"}'),
  ('X12', '{drop:2,crash:3,drop:4,drop:4}', '{}'),
  ('X13', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:15:00 tap"}'), ('X13b', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:15:00 press"}');
update _m9.story set rec = true where name in ('X01', 'X02', 'X11', 'X11b', 'X12', 'X13', 'X13b');
update _m9.story set days = 8 where name in ('X11', 'X11b');
update _m9.story set days = 10 where name = 'S16b';
update _m9.story set days = 8 where name = 'S16';
update _m9.story set days = 7 where name in ('S08', 'S22');
insert into _m9.story (name, start, beh) values ('S25', '1:20:55', '{drop:5,drop:6,drop:6,drop:6}'), ('S25b', '1:20:58', '{drop:6,drop:7,drop:7,drop:7}'), ('S25c', '1:20:59', '{drop:3,drop:3,drop:3,drop:3}');
insert into _m9.story (name, beh, pct) values ('S21', '{drop:8,drop:8,drop:8,drop:8}', 101);
-- An asked call right after the answered quick calls, a tap on day 2 before opening, and a tap for a person who never drops.
insert into _m9.story (name, beh, acts) values ('X10', '{none,drop:4,finish}', '{"2:13:00 tap"}');

-- S27 yes to the notice, no answer. S28 over for us, and the scoring is late (pending) or has given up (failed).
insert into _m9.story (name, beh, acts) values
  ('S27', '{drop:0,drop:0,drop:0,drop:0,drop:0}', '{}'), ('S27b', '{yes,yes,yes,yes,yes}', '{}'), ('S27c', '{yes,drop:0,drop:0,drop:0,drop:0}', '{}'),
  ('S28', '{drop:9,drop:9,drop:9,drop:9,drop:9}', '{"1:10:00 scorer:pending","4:15:00 scorenow"}'),
  ('S28b', '{drop:9,drop:9,drop:9,drop:9,drop:9}', '{"1:10:00 scorer:failed"}'),
  ('S28c', '{drop:2,drop:3,drop:3,drop:3,drop:3,drop:3}', '{"1:10:00 scorer:pending","6:15:00 scorenow"}'),
  ('S28d', '{drop:2,drop:3,drop:3,drop:3,drop:3,drop:3}', '{"1:10:00 scorer:failed"}'),
  ('S28e', '{drop:9,drop:9,drop:9,drop:9}', '{"1:10:00 scorer:pending","1:10:06 tap","2:10:00 tap","4:15:00 scorenow"}'),
  ('S28f', '{drop:9,drop:9,drop:9,drop:9}', '{"1:10:00 scorer:pending","1:10:06 press","2:10:00 press","4:15:00 scorenow"}'),
  ('S28g', '{drop:9,drop:9,drop:9,drop:9}', '{"1:10:00 scorer:pending","1:10:06 ring","2:10:00 ring","4:15:00 scorenow"}'),
  ('S28h', '{drop:2,drop:3,drop:3,drop:4,drop:4}', '{"1:10:00 scorer:pending","3:09:02 tap","4:10:00 tap","6:15:00 scorenow"}'),
  ('S28i', '{drop:9,drop:9,drop:9}', '{"1:10:00 scorer:pending","1:10:06 book:hr_manual:1:16:00","4:15:00 scorenow"}');
update _m9.story set days = 7 where name like 'S28%';
-- Only for the setting null: there the redial comes after two minutes, so whoever asks has to be quicker than that.
insert into _m9.story (name, beh, acts) values
  ('N1', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:10:02 tap"}'), ('N2', '{drop:2,drop:3,drop:3,drop:3}', '{"1:10:02 book:hr_manual:1:16:00"}'),
  ('N2b', '{drop:2,drop:3,drop:3,drop:3}', '{"1:10:02 book:candidate_whatsapp:1:16:00"}'), ('N3', '{drop:2,drop:4,drop:4,drop:4,drop:4}', '{"1:10:02 ring"}'),
  ('N4', '{drop:2,drop:3,drop:3,drop:3,drop:3}', '{"1:10:02 press"}'), ('N5', '{none,drop:3,none}', '{"1:11:00 tap"}'),
  ('N6', '{later:2:2:16:00,drop:4,finish}', '{}'), ('N7', '{defer:2,drop:4,defer:5,drop:5}', '{"2:08:00 tap"}'), ('N8', '{pre,finish}', '{"1:11:00 press"}'),
  ('N9', '{drop:4,none,none}', '{"1:10:02 suppress","1:10:05 tap"}');

-- 29 Dec. A: a round the chat opened (0268). B: "Call me now" written after the line went and before we hear of it. C: both.
-- A: three calls nobody answers end the first round on day 2; on day 3 they write.
insert into _m9.story (name, wa, days, beh, acts) values
  ('A01', true, 8, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:30 say:hello","3:10:32 say:btn"}'),
  ('A01t', true, 8, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:now"}'),
  ('A02', true, 8, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","4:11:00 say:now"}'),
  ('A02b', true, 9, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3,drop:3}', '{"3:10:32 say:btn","4:11:00 say:btn","5:11:00 say:btn"}'),
  ('A03', true, 9, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:tomorrow"}'),
  ('A03b', true, 9, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:btomorrow"}'),
  ('A04', true, 9, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:at.4.16.00"}'),
  ('A04t', true, 9, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:time.4.16.00","3:11:02 say:yes"}'),
  ('A05', true, 8, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:thanks"}'),
  ('A05b', true, 8, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:ok"}'),
  ('A05c', true, 8, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:hello","3:11:10 say:ok"}'),
  ('A05d', true, 8, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:thumb","4:12:00 say:ok","5:12:00 say:thanks"}'),
  ('A06', true, 9, '{none,none,none,drop:2,none,drop:3,drop:3,drop:3}', '{"3:10:32 say:btn","3:11:00 say:tomorrow"}'),
  ('A07', true, 8, '{none,none,none,drop:5,drop:6,drop:6,drop:7,drop:7}', '{"3:10:32 say:btn"}'),
  ('A08', true, 9, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:tomorrow"}'),
  ('A09', true, 9, '{none,none,none,drop:2,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:at.4.16.00"}'),
  ('C01', true, 8, '{none,none,none,late:2:50:btn:pre,drop:2,drop:2,drop:3,drop:3}', '{"3:10:30 say:hello","3:10:32 say:btn"}'),
  ('C01p', true, 8, '{none,none,none,late:2:50:btn:post,drop:2,drop:2,drop:3,drop:3}', '{"3:10:30 say:hello","3:10:32 say:btn"}'),
  ('C02', true, 8, '{none,none,none,late:2:50:now:pre,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:now"}'),
  ('C03', true, 9, '{none,none,none,late:2:50:btn+stopish:pre,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn"}'),
  ('C04', true, 9, '{none,none,none,late:2:50:btn+tomorrow:pre,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn"}'),
  ('C05', true, 9, '{none,none,none,late:2:50:thanks+ok:pre,drop:2,drop:2,drop:3,drop:3}', '{"3:10:32 say:btn"}');
-- B: pre = written in the time we do not know yet, post = the same written right after we heard.
insert into _m9.story (name, wa, beh)
select v.n || w.x, true, array['late:2:50:' || v.words || ':' || w.y, 'drop:3', 'drop:3', 'drop:3', 'drop:3']
  from (values ('B01', 'btn'), ('B02', 'now'), ('B03', 'btn+btn'), ('B03b', 'btn+now'), ('B04', 'btn+thanks'), ('B04b', 'now+ok')) v(n, words), (values ('a', 'pre'), ('z', 'post')) w(x, y);
insert into _m9.story (name, wa, beh) values
  ('B05a', true, '{late:2:60:btn:pre,drop:3,drop:3,drop:3,drop:3}'), ('B06a', true, '{late:5:50:btn:pre,finish}'), ('B06z', true, '{late:5:50:btn:post,finish}'),
  ('B07a', true, '{late:9:50:btn:pre,drop:9,drop:9}'), ('B07b', true, '{latefin:50:btn:pre,drop:9,drop:9}'), ('B07c', true, '{latefin:50:now:pre,drop:9,drop:9}');
insert into _m9.story (name, wa, two, beh)
select 'B1' || v.n || case when b.two then '2' else '' end, true, b.two, array['late:2:50:btn+' || v.n || case when b.two then '@2' else '' end || ':pre', 'drop:3', 'drop:3', 'drop:3', 'drop:3']
  from (values ('no'), ('notint'), ('stop'), ('stopish'), ('tomorrow'), ('btomorrow'), ('at.1.16.00'), ('time.1.16.00')) v(n), (values (false), (true)) b(two);
insert into _m9.story (name, wa, two, beh) values   -- typed press, two applications, and the stop question open before the press
  ('B1xnow', true, false, '{late:2:50:now+stopish:pre,drop:3,drop:3,drop:3}'), ('B1xhello2', true, true, '{late:2:50:btn+hello@2:pre,drop:3,drop:3,drop:3,drop:3}'),
  ('B1xfirst', true, false, '{late:2:50:stopish+btn:pre,drop:3,drop:3,drop:3,drop:3}'), ('B1xfirst2', true, true, '{late:2:50:stopish@2+btn:pre,drop:3,drop:3,drop:3,drop:3}'),
  ('B1xfirst2t', true, true, '{late:2:50:stopish@2+now:pre,drop:3,drop:3,drop:3,drop:3}');
-- The press and "please stop" under the other application in ONE webhook batch, the same received time, both orders.
insert into _m9.story (name, wa, two, beh)
select 'B4' || v.n || w.x, true, true, array['late:2:50:' || v.words || ':' || w.y, 'drop:3', 'drop:3', 'drop:3', 'drop:3']
  from (values ('btn_stop', 'btn&stopish@2'), ('stop_btn', 'stopish@2&btn'), ('now_stop', 'now&stopish@2'), ('stop_now', 'stopish@2&now')) v(n, words), (values ('a', 'pre'), ('z', 'post')) w(x, y);
-- The call goes on for more than two minutes after the press; and a second press after the line went.
insert into _m9.story (name, wa, qn, beh, acts) values
  ('B20', true, 20, '{long:2,drop:7,drop:7,drop:7}', '{"1:10:02:00 say:btn","1:10:02:10 talk:4","1:10:03:20 talk:6","1:10:04:30 hangup"}'),
  ('B20t', true, 20, '{long:2,drop:7,drop:7,drop:7}', '{"1:10:02:00 say:now","1:10:02:10 talk:4","1:10:03:20 talk:6","1:10:04:30 hangup"}'),
  ('B21', true, 20, '{long:2,drop:7,drop:7,drop:7,drop:7}', '{"1:10:02:00 say:btn","1:10:02:10 talk:4","1:10:03:20 talk:6","1:10:04:50 say:btn","1:10:05:10 hangup"}');
-- Night, a halt, two calls already made that day.
insert into _m9.story (name, wa, start, beh, acts) values
  ('B30a', true, '1:20:58:30', '{late:2:45:btn:pre,drop:3,drop:3,drop:3,drop:3}', '{}'), ('B30z', true, '1:20:58:30', '{late:2:45:btn:post,drop:3,drop:3,drop:3,drop:3}', '{}'),
  ('B31a', true, '1:10:00', '{late:2:50:btn:pre,drop:3,drop:3,drop:3,drop:3}', '{"1:10:01:45 halt","1:12:00 unhalt"}'), ('B31z', true, '1:10:00', '{late:2:50:btn:post,drop:3,drop:3,drop:3,drop:3}', '{"1:10:01:45 halt","1:12:00 unhalt"}'),
  ('B32a', true, '1:10:00', '{none,late:2:50:btn:pre,drop:3,drop:3,drop:3,drop:3}', '{}'), ('B32z', true, '1:10:00', '{none,late:2:50:btn:post,drop:3,drop:3,drop:3,drop:3}', '{}');

create function _m9.tm(p text) returns timestamptz language sql stable as $$ select _m9.d(split_part(p, ':', 1)::integer, split_part(p, ':', 2)::integer, split_part(p, ':', 3)::integer, coalesce(nullif(split_part(p, ':', 4), ''), '0')::integer); $$;
create function _m9.begin_story(p_name text, p_rule boolean) returns uuid language plpgsql as $$
declare s _m9.story%rowtype; e uuid; x text;
begin
  select * into strict s from _m9.story where name = p_name;
  perform _m9.set_rule(case when p_rule then s.pct end);
  delete from _m9.cfg where k = 'scorer';
  e := _m9.mk(p_name, s.qn, s.rec);
  insert into _m9.beh select e, i, s.beh[i] from generate_subscripts(s.beh, 1) i;
  foreach x in array s.acts loop insert into _m9.ask (eng, at, what) values (e, _m9.tm(split_part(x, ' ', 1)), split_part(x, ' ', 2)); end loop;
  insert into _m9.cfg values ('clock', _m9.tm(s.start)::text), ('last_end', (_m9.tm(s.start) - interval '1 day')::text) on conflict (k) do update set v = excluded.v;
  delete from _m9.cfg where k = 'wa';
  if coalesce((select natural_on from screening_v2.whatsapp_control where control_key = 'default'), false) is distinct from s.wa then
    update screening_v2.whatsapp_control set natural_on = s.wa, ever_on_at = case when s.wa then _m9.d(-60, 9, 0) end where control_key = 'default';
  end if;
  if s.wa then
    insert into _m9.cfg values ('wa', 'on');
    perform _m9.thread(e, _m9.tm(s.start) - interval '1 day');
    if s.two then perform _m9.second(e, _m9.tm(s.start) - interval '1 day'); end if;
    perform _m9.first_words(e, _m9.tm(s.start) - interval '1 day');
  end if;
  return e;
end;
$$;

-- What the checks read.
create function _m9.calls(p_eng uuid, p_who text default 'all') returns text language sql volatile as $$
  select coalesce(string_agg(_m9.show(at) || case when list = 'inbound' then ' rang us' when req is not null then ' ' || req when kind = 'scheduled' then ' booked' else '' end, ', ' order by ord), 'none')
    from _m9.log where eng = p_eng and what in ('we called', 'rang us')
     and (p_who = 'all' or (p_who = 'ours') = (what = 'we called' and req is null and kind <> 'scheduled'));
$$;
create function _m9.ours(p_eng uuid) returns integer language sql volatile as $$
  select count(*)::integer from screening_v2.phone_call_attempts a where a.engagement_id = p_eng and a.kind in ('initial', 'no_answer_retry', 'reconnect') and a.requested_by is null
     and (a.state <> 'abandoned' or a.abandon_reason is distinct from 'infra_deferred');
$$;
create function _m9.marks(p_eng uuid) returns text language sql volatile as $$
  select string_agg(coalesce(to_jsonb(a) ->> 'drop_rule', '-'), ',' order by a.admitted_at, a.attempt_seq) from screening_v2.phone_call_attempts a where a.engagement_id = p_eng;
$$;
create function _m9.scores(p_eng uuid) returns integer language sql volatile as $$
  select count(*)::integer from screening_v2.assessments a join screening_v2.phone_engagements e on e.candidate_id = a.candidate_id where e.id = p_eng;
$$;
create function _m9.story_log(p_eng uuid) returns text language sql volatile as $$
  select string_agg(_m9.show(at) || ' ' || what || coalesce(' (' || detail || ')', ''), ' | ' order by ord) from _m9.log where eng = p_eng or eng is null;
$$;
-- Still held: the interview is open, unscored, and nothing of ours calls today.
create function _m9.held(p_eng uuid, p_pos integer, p_when text) returns void language plpgsql as $$
begin
  perform _m9.eq(p_when || ': the interview must stay open at its question (else tomorrow starts from the beginning, or never)', 'in_progress at ' || p_pos,
    (_m9.s(p_eng)).status || ' at ' || coalesce((_m9.s(p_eng)).current_question_index, 0));
  perform _m9.eq(p_when || ': the half interview must not be scored while more calls are to come (a verdict on half the answers)', '0', _m9.scores(p_eng)::text);
  perform _m9.ok(p_when || ': the person is still waiting for a call, not finished', (_m9.e(p_eng)).terminal_at is null, (_m9.e(p_eng)).state || ' ' || coalesce((_m9.e(p_eng)).state_reason, '-'));
end;
$$;
-- What must hold in every story with the rule on, whatever happens in it.
create function _m9.always(p_eng uuid) returns void language plpgsql as $$
begin
  perform _m9.ok('never more than three calls of our own', _m9.ours(p_eng) <= 3, _m9.ours(p_eng) || ': ' || _m9.calls(p_eng));
  perform _m9.ok('no call of ours outside 09:00 to 21:00', not exists (select 1 from _m9.log where eng = p_eng and what = 'we called'
     and ((at at time zone 'Asia/Kolkata')::time < time '09:00' or (at at time zone 'Asia/Kolkata')::time >= time '21:00')), _m9.calls(p_eng));
  perform _m9.ok('one verdict at the most', _m9.scores(p_eng) <= 1, _m9.scores(p_eng)::text);
  perform _m9.ok('no call after the verdict (it would ring a person whose interview is judged)', not exists (
     select 1 from _m9.log a join _m9.log b on a.eng = b.eng where a.eng = p_eng and a.what = 'scored' and b.what = 'we called' and b.ord > a.ord), _m9.story_log(p_eng));
  perform _m9.ok('answers given are never filed as "not reached"', not ((_m9.e(p_eng)).state = 'abandoned_no_answer' and coalesce((_m9.s(p_eng)).current_question_index, 0) > 0), (_m9.e(p_eng)).state);
  perform _m9.ok('the sleep probe and the closing sweep agree (else a person is closed late, or a server never sleeps)', not exists (select 1 from _m9.log where what = 'probe mismatch'),
     (select string_agg(_m9.show(at) || ' ' || detail, '; ') from (select * from _m9.log where what = 'probe mismatch' order by ord limit 4) z));
  perform _m9.ok('the interview is one interview: it never starts from the beginning again', (select count(*) from _m9.log where eng = p_eng and what = 'started') <= 1, _m9.story_log(p_eng));
end;
$$;
create function _m9.ended(p_eng uuid, p_pos integer) returns void language plpgsql as $$
begin
  perform _m9.eq('it ends as a partial interview does today: closed, completed', 'completed/completed', (_m9.e(p_eng)).state || '/' || (_m9.s(p_eng)).status);
  perform _m9.eq('the answers given are scored once', '1', _m9.scores(p_eng)::text);
  perform _m9.eq('with every answer of every call in it', p_pos::text, (select count(*)::text from screening_v2.phone_session_progress where session_id = (_m9.s(p_eng)).id));
end;
$$;

-- What they read, the number of calls and who asked for each, by day: two people treated alike have the same line.
create function _m9.reads(p_eng uuid) returns text language sql volatile as $$
  select coalesce(string_agg(detail, ',' order by ord), 'nothing') from _m9.log where eng = p_eng and what = 'they read';
$$;
create function _m9.sig(p_eng uuid) returns text language sql volatile as $$
  select (select string_agg(split_part(_m9.show(at), '/', 1) || ' ' || coalesce(req, case kind when 'scheduled' then 'booked' else 'ours' end), ', ' order by ord) from _m9.log where eng = p_eng and what = 'we called')
    || ' | reads ' || _m9.reads(p_eng) || ' | ' || (_m9.e(p_eng)).state || ' scores ' || _m9.scores(p_eng);
$$;
create function _m9.since(p_eng uuid, p_from timestamptz, p_to timestamptz default 'infinity') returns text language sql volatile as $$
  select coalesce(string_agg(_m9.show(at) || coalesce(' ' || req, case kind when 'scheduled' then ' booked' else '' end), ', ' order by ord), 'none') from _m9.log where eng = p_eng and what = 'we called' and at >= p_from and at < p_to;
$$;
-- Whatever is written on WhatsApp: our word first, then the call; no call is promised that does not come or must not come.
create function _m9.honest(p_eng uuid) returns void language plpgsql as $$
begin
  perform _m9.ok('no call is offered to the dialler before they could read our answer', not exists (select 1 from _m9.log where eng = p_eng and what = 'offered before our answer'), _m9.story_log(p_eng));
  perform _m9.ok('nobody reads "I will call you" while we ask them whether to stop all calls', not exists (select 1 from _m9.log where eng = p_eng and what like 'a call promised%'), _m9.story_log(p_eng));
  perform _m9.ok('"calling you now" is followed by a call within ten minutes', not exists (select 1 from _m9.log r where r.eng = p_eng and r.what = 'they read' and r.detail = 'tap_calling'
     and not exists (select 1 from _m9.log c where c.eng = p_eng and c.what = 'we called' and c.ord > r.ord and c.at <= r.at + interval '10 minutes')), _m9.story_log(p_eng));
  perform _m9.ok('every call they asked for with "Call me now" comes after our answer', not exists (select 1 from _m9.log c where c.eng = p_eng and c.what = 'we called' and c.req = 'wa_tap'
     and not exists (select 1 from _m9.log r where r.eng = p_eng and r.what = 'they read' and r.ord < c.ord and screening_v2.whatsapp_reply_tells(r.detail))), _m9.story_log(p_eng));
end;
$$;
-- Nothing of this person is left open.
create function _m9.nothing_open(p_eng uuid) returns void language plpgsql as $$
begin
  perform _m9.ok('the person is closed, not waiting for ever', (_m9.e(p_eng)).terminal_at is not null, (_m9.e(p_eng)).state || '/' || coalesce((_m9.e(p_eng)).state_reason, '-') || ' after ' || _m9.calls(p_eng));
  perform _m9.eq('no interview of theirs is left open', '0', (select count(*)::text from screening_v2.call_sessions s where s.candidate_id = (_m9.e(p_eng)).candidate_id and s.status in ('created', 'waiting', 'in_progress')));
  perform _m9.eq('no call of theirs is left running', '0', (select count(*)::text from screening_v2.phone_call_attempts a where a.engagement_id = p_eng and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')));
  perform _m9.eq('no booking of theirs is left', '0', (select count(*)::text from screening_v2.phone_appointments p where p.engagement_id = p_eng and p.status in ('scheduled', 'confirmed')));
end;
$$;
-- Nobody is on the line with a bot that has nothing to ask, or that starts from the beginning.
create function _m9.no_empty_call(p_eng uuid) returns void language plpgsql as $$
begin
  perform _m9.ok('no call into an interview without questions (the person hears a bot with nothing to say)', not exists (
    select 1 from _m9.log l join _m9.fx f on f.eng = l.eng where l.eng = p_eng and l.what = 'resumed' and l.detail = 'at question ' || f.qn || ' of ' || f.qn), _m9.story_log(p_eng));
end;
$$;

do $$
declare v_role uuid; v_req screening_v2.consent_type[];
begin
  insert into screening_v2.roles (id, title) values (_m9.id('role', '1'), 'm9 phone screening role') returning id into v_role;
  select required_consents into v_req from screening_v2.consent_templates where is_active order by updated_at desc, id desc limit 1;
  if v_req is null or cardinality(v_req) < 1 then raise exception 'm9 set-up: no active consent template'; end if;
  insert into _m9.cfg values ('role', v_role::text), ('required', v_req::text);
  insert into screening_v2.phone_control (control_key) values ('default') on conflict (control_key) do nothing;
  update screening_v2.phone_control set halted_at = null, halt_reason = null, halt_actor_id = null where control_key = 'default';
  update screening_v2.phone_test_gates set consumed_at = now() where consumed_at is null;
  update screening_v2.whatsapp_control set warm_on = false, cold_on = false, tests_on = false, tap_on = true, book_on = true where control_key = 'default';
  update screening_v2.phone_routing_control set cold_on = false, warm_on = false where control_key = 'default';
  insert into screening_v2.phone_caller_lines (id, label, number_sha256, livekit_trunk_id, state, rented_on)
  values (_m9.id('line', '1'), '0069', _m9.dig(_m9.line()), 'ST_m9_1', 'active', date '2033-03-01');
  update screening_v2.phone_dial_rules set reject_limit = 0, reject_ring_seconds = 18, reject_talk_seconds = 13, retry_slot_on = false, inbound_bot_on = true where id;
  update screening_v2.phone_call_attempts set state = 'abandoned', ended_at = greatest(admitted_at, _m9.d(-30, 9, 0)), lease_token = null, lease_owner = null, lease_expires_at = null
   where state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine');
  update screening_v2.phone_appointments set status = 'cancelled', cancel_reason = 'test', updated_at = _m9.d(-30, 9, 0) where status in ('scheduled', 'confirmed');
  update screening_v2.phone_engagements set state = 'cancelled', state_reason = 'test', terminal_at = _m9.d(-30, 9, 0) where terminal_at is null;
end;
$$;

-- [end of the helpers: races.sh loads this file up to here]

-- ═════════════════════════════════════════════════════════════════════
-- Setting null: every story as a trace of its rows (S14). Random ids become ordinals, real-clock stamps become <clock>,
-- the two new columns are left out, everything else is printed.
-- ═════════════════════════════════════════════════════════════════════
create function _m9.norm(p_lines text) returns text language plpgsql as $$
declare u text; i integer := 0; r text := p_lines;
begin
  r := regexp_replace(r, '20(2|31|32)[0-9]*-[0-9]{2}-[0-9]{2}[T ][0-9:.]+(\+00:00|\+00|Z)?', '<clock>', 'g');
  for u in select x from (select m[1] as x, min(o) as o from regexp_matches(r, '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'g') with ordinality z(m, o) group by 1) y order by o loop
    i := i + 1; r := replace(replace(r, u, '#' || i), replace(u, '-', ''), '#' || i);
  end loop;
  return r;
end;
$$;
create function _m9.rows(p_eng uuid) returns text language sql volatile as $$
  with f as (select * from _m9.fx where eng = p_eng), g as (select id from screening_v2.phone_engagements where application_link_id in (select link from f union all select _m9.id('link2', tag) from f)), x(o, k, l) as (
    select 1, e.application_link_id::text || lpad(e.cycle_number::text, 4, '0'), 'person ' || jsonb_strip_nulls(to_jsonb(e))::text from screening_v2.phone_engagements e where e.id in (select id from g)
    union all select 2, to_char(a.admitted_at at time zone 'UTC', 'YYYYMMDDHH24MISSUS') || lpad(a.attempt_seq::text, 4, '0'), 'call ' || a.attempt_seq || ' ' || jsonb_strip_nulls(to_jsonb(a) - 'drop_rule' - 'lease_token')::text from screening_v2.phone_call_attempts a where a.engagement_id in (select id from g)
    union all select 3, '', 'interview ' || lpad((extract(epoch from s.started_at))::text, 20) || (to_jsonb(s))::text from screening_v2.call_sessions s where s.candidate_id = (select cand from f)
    union all select 4, '', 'booking ' || lpad((extract(epoch from p.created_at))::text, 20) || (to_jsonb(p))::text from screening_v2.phone_appointments p where p.engagement_id in (select id from g)
    union all select 5, '', 'score ' || lpad((extract(epoch from q.created_at))::text, 20) || (to_jsonb(q))::text from screening_v2.assessments q where q.candidate_id = (select cand from f)
    union all select 6, w.application_link_id::text, 'thread ' || jsonb_strip_nulls(to_jsonb(w))::text from screening_v2.whatsapp_threads w where w.application_link_id in (select link from f union all select _m9.id('link2', tag) from f)
    union all select 7, '', 'inbound ' || lpad((extract(epoch from i.created_at))::text, 20) || (to_jsonb(i))::text from screening_v2.phone_inbound_calls i where i.caller_sha256 = _m9.dig((select phone from f))
    union all select 8, '', 'events ' || ev.event_type || ' applied=' || ev.applied || ' ' || coalesce(ev.ignored_reason, '-') || ' x' || count(*) from screening_v2.phone_call_events ev where ev.engagement_id in (select id from g) group by ev.event_type, ev.applied, ev.ignored_reason
    union all select 9, '', 'audit ' || a.action || ' ' || a.result || ' ' || coalesce(a.metadata ->> 'reason', '-') || ' x' || count(*) from screening_v2.audit_events a
      where a.target_id in (select p_eng::text union all select x.id::text from screening_v2.phone_call_attempts x where x.engagement_id = p_eng
        union all select x.id::text from screening_v2.phone_appointments x where x.engagement_id = p_eng union all select x.id::text from screening_v2.call_sessions x where x.candidate_id = (select cand from f)
        union all select (select cand from f)::text) group by a.action, a.result, a.metadata ->> 'reason'
    union all select 10, '', 'job ' || j.name || ' ' || j.status || ' x' || count(*) from screening_v2.job_queue j
      where strpos(j.payload::text, p_eng::text) > 0 or exists (select 1 from screening_v2.phone_call_attempts x where x.engagement_id = p_eng and strpos(coalesce(j.dedup_key, '') || j.payload::text, x.id::text) > 0)
         or exists (select 1 from screening_v2.call_sessions x where x.candidate_id = (select cand from f) and strpos(coalesce(j.dedup_key, ''), x.id::text) > 0) group by j.name, j.status)
  select string_agg(l, E'\n' order by o, k, l) from (select o, k, l from x
    union all select 11, '', 'message ' || lpad((extract(epoch from m.created_at))::text, 20) || ' ' || m.purpose || ' ' || coalesce(m.reply_code, '-') || ' ' || m.status || ' sent ' || coalesce(m.sent_at::text, '-')
      from screening_v2.whatsapp_messages m where m.recipient_sha256 = _m9.dig((select phone from f))
    union all select 12, (select lpad(n.cycle_number::text, 4, '0') from screening_v2.phone_engagements n where n.id = q.new_engagement_id), 'round ' || q.request_id || ' ' || q.source || ' ' || coalesce(q.reason, '-') from screening_v2.phone_rescreen_requests q where q.new_engagement_id in (select id from g)) y;
$$;
create function _m9.trace_story(p_name text) returns void language plpgsql as $$
declare e uuid; v text := ''; m text; c text; dd integer; w text; now_ text; before text;
begin
  begin
    e := _m9.begin_story(p_name, false);
    <<days>>
    for dd in 1..(select days from _m9.story where name = p_name) loop
      foreach w in array array['10:02', '10:30', '12:30', '21:30'] loop
        if _m9.tm(dd || ':' || w) >= (select x.v::timestamptz from _m9.cfg x where x.k = 'clock') then
          perform _m9.run(_m9.tm(dd || ':' || w));
        end if;
        e := _m9.cur(e);
        now_ := _m9.rows(e);
        if now_ is distinct from before then v := v || format(E'== day %s %s\n%s\n', dd, w, now_); before := now_; end if;
        -- Finished people are watched for one more half day.
        exit days when (_m9.e(e)).terminal_at < _m9.tm(dd || ':' || w) - interval '10 hours' and not exists (select 1 from _m9.ask where not done);
      end loop;
    end loop;
    v := replace(_m9.story_log(e), ' | ', E'\n') || E'\n' || v;
    raise exception using errcode = 'M9OKK', message = _m9.norm(v);
  exception
    when sqlstate 'M9OKK' then v := sqlerrm;
    when others then get stacked diagnostics m = message_text, c = pg_exception_context; v := 'ERROR ' || m || E'\n' || left(c, 600);
  end;
  insert into _m9.trace select p_name, row_number() over (order by o), p_name || ' ' || l from unnest(string_to_array(v, E'\n')) with ordinality z(l, o) where l <> '';
end;
$$;
do $$
declare n text;
begin
  if current_setting('m9.mode') = 'null' then
    for n in select name from _m9.story where name like any (string_to_array(current_setting('m9.only'), ',')) order by name loop perform _m9.trace_story(n); end loop;
  end if;
end;
$$;
select line from _m9.trace order by story, ord;

-- ═════════════════════════════════════════════════════════════════════
-- The rule on.
-- ═════════════════════════════════════════════════════════════════════
select _m9.crit('S01', 'line goes at question 2 of 9, three days running: no redial the same day, one call a day, three in all, then scored', $c$
declare e uuid := _m9.begin_story('S01', true); k text; t timestamptz;
begin
  perform _m9.run(_m9.d(1, 10, 3));
  foreach t in array array[_m9.d(1,10,5), _m9.d(1,10,30), _m9.d(1,12,0), _m9.d(1,16,0), _m9.d(1,20,59), _m9.d(2,8,59)] loop
    perform _m9.run(t);
    foreach k in array array['initial', 'no_answer_retry', 'reconnect', 'scheduled'] loop
      perform _m9.ok('the phone company is not asked to ring this person again at ' || _m9.show(t) || ' (they put the phone down)', _m9.would(e, t, k) <> 'ok', k || ' was admitted');
    end loop;
  end loop;
  perform _m9.held(e, 2, 'morning of day 2, before opening');
  perform _m9.eq('marked for the next day', 'next_day', _m9.marks(e));
  perform _m9.eq('the next call time is opening time of the next day', _m9.show(_m9.d(2,9,0)), _m9.show((_m9.e(e)).next_eligible_at));
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.eq('one call a day at opening time, three in all', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
  perform _m9.eq('marks', 'next_day,next_day,done', _m9.marks(e));
  perform _m9.ended(e, 2); perform _m9.always(e);
end $c$);

select _m9.crit('S02', 'line goes at 5 of 9: one quick call minutes later that goes on at question 5; the second drop gets none (S03)', $c$
declare e uuid := _m9.begin_story('S02', true); q timestamptz;
begin
  perform _m9.run(_m9.d(1, 10, 4));
  perform _m9.ok('half way is marked quick', split_part(_m9.marks(e), ',', 1) = 'quick', _m9.marks(e));
  perform _m9.run(_m9.d(1, 21, 30));
  select at into q from _m9.log where eng = e and what = 'we called' order by ord offset 1 limit 1;
  perform _m9.ok('the person half way is called back quickly, within a quarter of an hour', q between _m9.d(1,10,3) and _m9.d(1,10,18), _m9.calls(e));
  perform _m9.ok('and goes on at the open question, not from the start', exists (select 1 from _m9.log where eng = e and what = 'resumed' and detail = 'at question 5 of 9'), _m9.story_log(e));
  perform _m9.eq('after the second drop at 7 of 9 nobody rings again that day: one quick call, not two', '2', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
  perform _m9.held(e, 7, 'evening of day 1');
  perform _m9.eq('marks', 'quick,next_day', _m9.marks(e));
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.ok('the third and last call is at opening time on day 2', _m9.calls(e) like '1/10:00, 1/10:%, 2/09:00' , _m9.calls(e));
  perform _m9.eq('marks at the end', 'quick,next_day,done', _m9.marks(e));
  perform _m9.ended(e, 7); perform _m9.always(e);
end $c$);

select _m9.crit('S02b', 'the quick call is answered and the interview finished: one full score, no more calls', $c$
declare e uuid := _m9.begin_story('S02b', true);
begin
  perform _m9.run(_m9.d(3, 21, 0));
  perform _m9.eq('two calls', '2', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
  perform _m9.ended(e, 9); perform _m9.always(e);
end $c$);

select _m9.crit('S04', 'the quick call is not picked up: next day, not again the same day, the answers stay', $c$
declare e uuid := _m9.begin_story('S04', true);
begin
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.eq('two calls on day 1, no third one', '2', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
  perform _m9.held(e, 5, 'evening of day 1');
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.ok('then opening time on day 2, the third and last', _m9.calls(e) like '1/10:00, 1/10:%, 2/09:00', _m9.calls(e));
  perform _m9.ended(e, 6); perform _m9.always(e);
end $c$);

select _m9.crit('S05', 'the third counted call drops at 6 of 9: no fourth, not even a quick one; scored once', $c$
declare e uuid := _m9.begin_story('S05', true);
begin
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.eq('three calls: day 1, its evening retry, day 2', '3', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
  perform _m9.ok('the last one is marked done', _m9.marks(e) like '%,done', _m9.marks(e));
  perform _m9.ended(e, 6); perform _m9.always(e);
end $c$);

select _m9.crit('S06', 'drop, then the person taps "call me" on WhatsApp: the call comes now, goes on at the open question and costs none of our three', $c$
declare e uuid := _m9.begin_story('S06', true);
begin
  perform _m9.run(_m9.d(1, 11, 15));
  perform _m9.ok('the person who asks is called within minutes', exists (select 1 from _m9.log where eng = e and what = 'we called' and req = 'wa_tap' and at < _m9.d(1,11,10)), _m9.story_log(e));
  perform _m9.ok('in the same interview at the open question', exists (select 1 from _m9.log where eng = e and what = 'resumed' and detail = 'at question 2 of 9'), _m9.story_log(e));
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.held(e, 3, 'evening of day 1');
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.eq('our own calls stay three', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e, 'ours'));
  perform _m9.ended(e, 3); perform _m9.always(e);
end $c$);

select _m9.crit('S06b', 'drop, then the person rings the call-back line and presses 1 (or reaches the bot): they are served now, none of our three used', $c$
declare e uuid := _m9.begin_story('S06b', true);
begin
  perform _m9.run(_m9.d(1, 11, 15));
  perform _m9.ok('the person who presses for a call gets it within minutes', exists (select 1 from _m9.log where eng = e and what = 'we called' and req = 'callback' and at < _m9.d(1,11,10)), _m9.story_log(e));
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.eq('our own calls stay three', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e, 'ours'));
  perform _m9.ended(e, 3); perform _m9.always(e);
end $c$);

select _m9.crit('S06c', 'drop, tap, and the asked call finishes the interview: one full score', $c$
declare e uuid := _m9.begin_story('S06c', true);
begin
  perform _m9.run(_m9.d(3, 21, 0));
  perform _m9.eq('ours once, theirs once', '1/10:00, 1/11:00 wa_tap', _m9.calls(e));
  perform _m9.ended(e, 9); perform _m9.always(e);
end $c$);

select _m9.crit('S06d', 'an asked call that drops half way: at the most one quick call, ours stay three', $c$
declare e uuid := _m9.begin_story('S06d', true);
begin
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.ok('at the most one quick call on day 1', (select count(*) from _m9.log where eng = e and what = 'we called') <= 3, _m9.calls(e));
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.ok('the asked call half way got its one quick call', _m9.calls(e) like '%wa_tap, 1/11:%', _m9.calls(e));
  perform _m9.eq('ours: three', '3', _m9.ours(e)::text);
  perform _m9.ended(e, 7); perform _m9.always(e);
end $c$);

select _m9.crit('S07', 'drop at 10:00, the team books 16:00 the same day: the promised time is kept and costs none of our three', $c$
declare e uuid := _m9.begin_story('S07', true);
begin
  perform _m9.run(_m9.d(1, 12, 1));
  perform _m9.ok('the booking is taken', exists (select 1 from _m9.log where eng = e and what like 'asked book%' and detail like '%ok'), _m9.story_log(e));
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.ok('the call comes at 16:00 as promised, nothing before it', _m9.calls(e) like '1/10:00, 1/16:00 booked,%', _m9.calls(e));
  perform _m9.eq('our own calls stay three', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e, 'ours'));
  perform _m9.ended(e, 3); perform _m9.always(e);
end $c$);

select _m9.crit('S07b', 'the same, booked by the person on WhatsApp', $c$
declare e uuid := _m9.begin_story('S07b', true);
begin
  perform _m9.run(_m9.d(1, 12, 1));
  perform _m9.ok('the bot may offer and take the time (the person is not told "closed" or "tomorrow")', exists (select 1 from _m9.log where eng = e and what like 'asked book%' and detail = 'ok ok'), _m9.story_log(e));
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.ok('the call comes at 16:00 as promised', _m9.calls(e) like '1/10:00, 1/16:00 booked,%', _m9.calls(e));
  perform _m9.eq('our own calls stay three', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e, 'ours'));
  perform _m9.ended(e, 3); perform _m9.always(e);
end $c$);

select _m9.crit('S08', 'booked 15:00, the person rings us at 11:00 and the line goes at 2: 15:00 is kept, nothing in between', $c$
declare e uuid := _m9.begin_story('S08', true);
begin
  perform _m9.run(_m9.d(1, 14, 59));
  perform _m9.eq('between their call and the booked time nobody rings them', '1/11:00 rang us', _m9.calls(e));
  perform _m9.held(e, 2, 'just before the booked time');
  perform _m9.run(_m9.d(7, 21, 0));
  perform _m9.ok('the booked time is kept', _m9.calls(e) like '1/11:00 rang us, 1/15:00 booked,%', _m9.calls(e));
  perform _m9.eq('our own three calls were not touched by either', '2/09:00, 3/09:00, 4/09:00', _m9.calls(e, 'ours'));
  perform _m9.ended(e, 3); perform _m9.always(e);
end $c$);

select _m9.crit('S08b', 'booked 15:00, the person rings at 14:54 and drops half way: 15:00 is kept, not called twice in a few minutes', $c$
declare e uuid := _m9.begin_story('S08b', true);
begin
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.ok('the promised 15:00 call takes place', _m9.calls(e) like '1/14:54 rang us, %15:0% booked%', _m9.calls(e));
  perform _m9.ok('and is the next call they get', _m9.calls(e) not like '1/14:54 rang us, 1/14:%', _m9.calls(e));
  perform _m9.ok('at the most one more call that day', (select count(*) from _m9.log where eng = e and what in ('we called', 'rang us')) <= 3, _m9.calls(e));
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.always(e);
end $c$);

select _m9.crit('S09', 'day 1 drop, on day 2 the person names day 3, 16:00: called then, in the same interview, nothing scored before', $c$
declare e uuid := _m9.begin_story('S09', true);
begin
  perform _m9.run(_m9.d(2, 9, 10));
  perform _m9.ok('the named time is taken', exists (select 1 from _m9.log where eng = e and what = 'named a time' and detail = 'ok'), _m9.story_log(e));
  perform _m9.run(_m9.d(3, 15, 59));
  perform _m9.held(e, 3, 'day 3, before the named time');
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('day 1, day 2, the named time; then the third of ours', '1/10:00, 2/09:00, 3/16:00 booked, 4/09:00', _m9.calls(e));
  perform _m9.ok('the call at the named time goes on at question 3', (select count(*) from _m9.log where eng = e and what = 'resumed' and detail = 'at question 3 of 9') >= 1, _m9.story_log(e));
  perform _m9.ended(e, 3); perform _m9.always(e);
end $c$);

select _m9.crit('S09b', 'day 1 drop, on day 2 "call me later" without a time: next day, same interview, nothing scored before', $c$
declare e uuid := _m9.begin_story('S09b', true);
begin
  perform _m9.run(_m9.d(2, 21, 30));
  perform _m9.eq('not called again on the day they said "later"', '1/10:00, 2/09:00', _m9.calls(e));
  perform _m9.held(e, 3, 'evening of day 2');
  perform _m9.eq('the "later" call is marked for the next day', 'next_day,next_day', _m9.marks(e));
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('the third call on day 3', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
  perform _m9.ended(e, 3); perform _m9.always(e);
end $c$);

select _m9.crit('S10', 'day 2 the person says "do not call me": never called again, not scored', $c$
declare e uuid := _m9.begin_story('S10', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('no call after the request', '1/10:00, 2/09:00', _m9.calls(e));
  perform _m9.eq('filed as opted out', 'opted_out', (_m9.e(e)).state);
  perform _m9.eq('their half interview is not judged', '0', _m9.scores(e)::text);
  perform _m9.ok('and their number is on the do-not-call list', exists (select 1 from screening_v2.phone_suppressions x where x.candidate_id = (_m9.e(e)).candidate_id), '');
  perform _m9.always(e);
end $c$);

select _m9.crit('S10b', '"do not call me" heard only after the line went (the reader is slower than the hang-up): opted out, no call, no score', $c$
declare e uuid := _m9.begin_story('S10b', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('no call after the request', '1/10:00', _m9.calls(e));
  perform _m9.eq('filed as opted out, as today', 'opted_out', (_m9.e(e)).state);
  perform _m9.eq('their half interview is not judged', '0', _m9.scores(e)::text);
  perform _m9.always(e);
end $c$);

select _m9.crit('S11', 'day 1 drop, day 2 not picked up, the ordinary retry not picked up either: scored once, never "not reached"', $c$
declare e uuid := _m9.begin_story('S11', true);
begin
  perform _m9.run(_m9.d(2, 12, 0));
  perform _m9.held(e, 2, 'noon of day 2');
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('three calls of ours', '3', _m9.ours(e)::text);
  perform _m9.ok('day 1, day 2 at opening, then the ordinary retry', _m9.calls(e) like '1/10:00, 2/09:00, %', _m9.calls(e));
  perform _m9.ended(e, 2); perform _m9.always(e);
end $c$);

select _m9.crit('S11b', 'day 1 drop, an asked call not picked up, two of ours not picked up: the answers of day 1 are scored, never "not reached"', $c$
declare e uuid := _m9.begin_story('S11b', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.ok('one call of ours on the day of the drop', _m9.calls(e, 'ours') not like '%1/1_:%1/1_:%', _m9.calls(e, 'ours'));
  perform _m9.ok('the person is not filed as never reached: they answered two questions', (_m9.e(e)).state <> 'abandoned_no_answer', (_m9.e(e)).state || ' after ' || _m9.calls(e));
  perform _m9.ended(e, 2); perform _m9.always(e);
end $c$);

select _m9.crit('S12', 'our worker dies during the quick call: not at once again, next day, and it counts', $c$
declare e uuid := _m9.begin_story('S12', true);
begin
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.eq('no third call on day 1', '2', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
  perform _m9.held(e, 6, 'evening of day 1');
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.ok('next call at opening time on day 2, the third and last', _m9.calls(e) like '1/10:00, 1/10:%, 2/09:00', _m9.calls(e));
  perform _m9.ended(e, 7); perform _m9.always(e);
end $c$);

select _m9.crit('S12b', 'the quick call is the third call and our worker dies: no fourth, scored once', $c$
declare e uuid := _m9.begin_story('S12b', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('three calls', '3', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
  perform _m9.ended(e, 6); perform _m9.always(e);
end $c$);

select _m9.crit('S13', 'the rule is switched off two minutes after a drop: the marked person finishes under the rule, a new one is treated as before', $c$
declare e uuid := _m9.begin_story('S13', true); f uuid; t text;
begin
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.eq('the marked person is not rung back today', '1/10:00', _m9.calls(e));
  perform _m9.held(e, 2, 'evening of day 1');
  perform _m9.run(_m9.d(6, 21, 0));
  -- Accepted 29 Dec: the drop on day 2 happens after the switch-off and is treated as before 0269 (five calls in all).
  perform _m9.ok('the call of day 2 comes, and from then on it is as before the rule: rung back within minutes', _m9.calls(e) like '1/10:00, 2/09:00, 2/09:%', _m9.calls(e));
  perform _m9.eq('scored once', '1', _m9.scores(e)::text);
  -- Somebody new after the switch: as before the change (called back within minutes).
  insert into _m9.story (name, start, beh) values ('S13new', '7:10:00', '{drop:2,finish}');
  f := _m9.begin_story('S13new', false);
  perform _m9.run(_m9.d(7, 12, 0));
  perform _m9.ok('a person who drops after the switch is called back as before', _m9.calls(f) like '7/10:00, 7/10:%', _m9.calls(f));
  perform _m9.eq('and carries no mark', '-,-', _m9.marks(f));
end $c$);

select _m9.crit('S15', 'the interview is over for another reason while the person waits: nobody is held for it or rung into it', $c$
declare e uuid := _m9.begin_story('S15', true);
begin
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.eq('no call into an interview that is over', '1/10:00', _m9.calls(e));
  perform _m9.ok('the person is closed, not waiting for ever', (_m9.e(e)).terminal_at is not null, (_m9.e(e)).state);
  perform _m9.always(e);
end $c$);

select _m9.crit('S16', 'our dialler is off for a week after the drop: held for five days, then closed and scored once', $c$
declare e uuid := _m9.begin_story('S16', true);
begin
  perform _m9.run(_m9.d(6, 9, 45));
  perform _m9.held(e, 2, 'just under five days after the call');
  perform _m9.run(_m9.d(6, 12, 0));
  perform _m9.eq('after five days the interview is closed', 'completed', (_m9.s(e)).status);
  perform _m9.run(_m9.d(7, 12, 0));
  perform _m9.ended(e, 2); perform _m9.always(e);
end $c$);

select _m9.crit('S16b', 'a time a week ahead is booked: the interview is kept for it, beyond five days', $c$
declare e uuid := _m9.begin_story('S16b', true);
begin
  perform _m9.run(_m9.d(1, 12, 1));
  perform _m9.ok('the booking is taken', exists (select 1 from _m9.log where eng = e and what like 'asked book%' and detail = 'ok'), _m9.story_log(e));
  perform _m9.run(_m9.d(8, 10, 59));
  perform _m9.held(e, 2, 'a week later, just before the booked time');
  perform _m9.eq('nobody rang before the booked time', '1/10:00', _m9.calls(e));
  perform _m9.run(_m9.d(8, 12, 0));
  perform _m9.ok('the promised call goes on at the open question', _m9.calls(e) = '1/10:00, 8/11:00 booked' and exists (select 1 from _m9.log where eng = e and what = 'resumed' and detail = 'at question 2 of 9'), _m9.story_log(e));
  perform _m9.always(e);
end $c$);

select _m9.crit('S17', 'the number goes on the do-not-call list after the drop: no call by any path, and the interview is not held open', $c$
declare e uuid; n text;
begin
  foreach n in array array['S17', 'S17b'] loop
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(2, 21, 0));
    perform _m9.eq(n || ': nobody rings a number on the do-not-call list', '1/10:00', _m9.calls(e));
    perform _m9.ok(n || ': the interview is not kept open for a call that must not come', (_m9.s(e)).status <> 'in_progress', (_m9.s(e)).status);
    perform _m9.always(e);
  end loop;
end $c$);

select _m9.crit('S18', 'two people drop within a minute, one at 2 and one at 5: each gets their own treatment', $c$
declare a uuid; b uuid;
begin
  a := _m9.begin_story('S01', true); b := _m9.begin_story('S02', true);
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.eq('the one at 2 is left alone today', '1', (select count(*)::text from _m9.log where eng = a and what = 'we called'));
  perform _m9.eq('the one at 5 gets one quick call', '2', (select count(*)::text from _m9.log where eng = b and what = 'we called'));
  perform _m9.held(a, 2, 'the one at 2'); perform _m9.held(b, 7, 'the one at 5');
  perform _m9.eq('marks of the one at 2', 'next_day', _m9.marks(a)); perform _m9.eq('marks of the one at 5', 'quick,next_day', _m9.marks(b));
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.ended(a, 2); perform _m9.ended(b, 7); perform _m9.always(a); perform _m9.always(b);
  perform _m9.eq('three calls each', '3 3', _m9.ours(a) || ' ' || _m9.ours(b));
end $c$);

select _m9.crit('S19', 'the edge of half way: exactly half counts, one answer less does not', $c$
declare e uuid; x text; n text; v text;
begin
  foreach x in array array['4:9:next_day', '5:9:quick', '6:13:next_day', '7:13:quick', '5:10:quick', '4:10:next_day', '0:9:next_day', '1:2:quick', '0:1:next_day', '8:9:quick'] loop
    n := 'S19_' || replace(x, ':', '_');
    insert into _m9.story (name, qn, beh) values (n, split_part(x, ':', 2)::integer, array['drop:' || split_part(x, ':', 1), 'finish']);
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(1, 11, 0));
    v := split_part(x, ':', 3);
    perform _m9.ok(split_part(x, ':', 1) || ' of ' || split_part(x, ':', 2) || ' answered: ' || case v when 'quick' then 'half way, they are called back quickly' else 'not half way, nobody rings back today' end,
      split_part(_m9.marks(e), ',', 1) = v and (select count(*) from _m9.log where eng = e and what = 'we called') = case v when 'quick' then 2 else 1 end, _m9.marks(e) || ' calls ' || _m9.calls(e));
  end loop;
end $c$);

select _m9.crit('S20', 'the line goes after the last answer: nothing left to ask, no call, scored as completed', $c$
declare e uuid := _m9.begin_story('S20', true);
begin
  perform _m9.run(_m9.d(1, 21, 0));
  perform _m9.eq('nobody rings a person who has answered everything', '1/10:00', _m9.calls(e));
  perform _m9.eq('mark', 'done', _m9.marks(e));
  perform _m9.ended(e, 9); perform _m9.always(e);
end $c$);

select _m9.crit('S21', 'setting 101: nobody gets a quick call, not even at 8 of 9', $c$
declare e uuid := _m9.begin_story('S21', true);
begin
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.eq('one call a day', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
  perform _m9.ended(e, 8); perform _m9.always(e);
end $c$);

select _m9.crit('S22', 'a tap on day 1 and a call of theirs on day 2 between our calls: we still have our three', $c$
declare e uuid := _m9.begin_story('S22', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('ours, the asked one, ours, theirs, ours', '1/10:00, 1/11:00 wa_tap, 2/09:00, 2/12:00 rang us, 3/09:00', _m9.calls(e));
  perform _m9.ended(e, 4); perform _m9.always(e);
end $c$);

select _m9.crit('S23', 'two of ours used, half way on the second: the quick call is the third, and its drop closes', $c$
declare e uuid := _m9.begin_story('S23', true);
begin
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.ok('day 1, its retry five hours later, the quick call right after it, nothing more', _m9.calls(e) ~ '^1/10:00, 1/15:\d\d, 1/15:\d\d$', _m9.calls(e));
  perform _m9.ended(e, 8); perform _m9.always(e);
end $c$);

select _m9.crit('S24', 'day 2: refuses the recording notice, says "wrong person", or says "not interested": as today, not scored, not called again', $c$
declare e uuid; x text;
begin
  foreach x in array array['S24:opted_out', 'S24b:wrong_number', 'S24c:cancelled'] loop
    e := _m9.begin_story(split_part(x, ':', 1), true);
    perform _m9.run(_m9.d(6, 21, 0));
    perform _m9.eq(split_part(x, ':', 2) || ': never called again', '1/10:00, 2/09:00', _m9.calls(e));
    perform _m9.eq(split_part(x, ':', 2) || ': the end is filed as today', split_part(x, ':', 2), (_m9.e(e)).state);
    perform _m9.eq(split_part(x, ':', 2) || ': no verdict on this person', '0', _m9.scores(e)::text);
    perform _m9.always(e);
  end loop;
end $c$);

select _m9.crit('S25', 'the line goes at 20:58 or after 21:00: no call at night, next call at opening time', $c$
declare e uuid; x text;
begin
  foreach x in array array['S25', 'S25b', 'S25c'] loop
    e := _m9.begin_story(x, true);
    perform _m9.run(_m9.d(2, 8, 59));
    perform _m9.eq(x || ': nobody rings in the night', '1', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
    perform _m9.ok(x || ': the interview is still open in the morning', (_m9.s(e)).status = 'in_progress' and _m9.scores(e) = 0, (_m9.s(e)).status);
    perform _m9.run(_m9.d(6, 21, 0));
    perform _m9.ok(x || ': the next call is in the morning of day 2', _m9.calls(e) ~ '^1/20:\d\d, 2/09:\d\d', _m9.calls(e));
    perform _m9.eq(x || ': three calls of ours in all', '3', _m9.ours(e)::text);
    perform _m9.eq(x || ': scored once', '1', _m9.scores(e)::text);
    perform _m9.always(e);
  end loop;
end $c$);

select _m9.crit('S26', 'the next-day call: refused at 08:59, admitted at 09:00', $c$
declare e uuid := _m9.begin_story('S01', true);
begin
  perform _m9.run(_m9.d(2, 8, 58));
  perform _m9.ok('08:59 is too early to ring anybody', _m9.would(e, _m9.d(2, 8, 59)) <> 'ok', '');
  perform _m9.eq('09:00 is not refused (else the person waits a day longer)', 'ok', _m9.would(e, _m9.d(2, 9, 0)));
end $c$);

select _m9.crit('S27', 'agrees to the notice and hangs up before the first answer, three days: three calls by us, closed as a zero-answer screening, nothing left open', $c$
declare e uuid; n text;
begin
  foreach n in array array['S27', 'S27b', 'S27c'] loop
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(1, 21, 30));
    perform _m9.eq(n || ': not rung back the same day', '1/10:00', _m9.calls(e));
    perform _m9.run(_m9.d(6, 21, 0));
    perform _m9.eq(n || case n when 'S27' then ' (interview bound)' when 'S27b' then ' (never bound)' else ' (bound on day 2 only)' end || ': exactly three calls, one a day', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
    -- Known limit, accepted 29 Dec: S27b (never bound to an interview) is filed as "not reached"; only the label.
    perform _m9.eq(n || ': closed as a screening without answers is today', case n when 'S27b' then 'abandoned_no_answer' else 'failed' end, (_m9.e(e)).state);
    perform _m9.ok(n || ': no good verdict on somebody who said nothing', not exists (select 1 from screening_v2.assessments a where a.candidate_id = (_m9.e(e)).candidate_id and a.evidence_grade = 'decision'), '');
    perform _m9.nothing_open(e); perform _m9.always(e);
  end loop;
end $c$);

select _m9.crit('S28', 'everything answered, or the third call dropped, and the scoring is late or has failed when the next day opens: no further call by us, ever', $c$
declare e uuid; x text; n text; c text;
begin
  foreach x in array array['S28|1/10:00', 'S28b|1/10:00', 'S28c|1/10:00, 2/09:00, 3/09:00', 'S28d|1/10:00, 2/09:00, 3/09:00'] loop
    n := split_part(x, '|', 1); c := split_part(x, '|', 2);
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(7, 21, 0));
    perform _m9.eq(n || ': nobody rings a person whose interview is over for us, on no later day', c, _m9.calls(e));
    perform _m9.eq(n || ': the verdict, when the scoring runs at last', case when n in ('S28', 'S28c') then '1' else '0' end, _m9.scores(e)::text);
    if n in ('S28', 'S28c') then perform _m9.eq(n || ': and the person ends as completed', 'completed', (_m9.e(e)).state); end if;
    perform _m9.no_empty_call(e); perform _m9.nothing_open(e); perform _m9.always(e);
  end loop;
end $c$);

select _m9.crit('S28x', 'the same, and even the closing sweep has slept all night: at 09:00 the dialler wakes first and still rings nobody', $c$
declare e uuid; x text; n text; t timestamptz; k text; l text;
begin
  foreach x in array array['S28|1:10:05|2:9:0', 'S28c|3:09:01|4:9:0'] loop
    n := split_part(x, '|', 1);
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.tm(split_part(x, '|', 2)));
    perform _m9.ok(n || ': set-up, the last call has just ended and the interview is not closed yet', (_m9.s(e)).status = 'in_progress' and (_m9.e(e)).state <> 'in_call', (_m9.s(e)).status || ' ' || (_m9.e(e)).state);
    foreach t in array array[_m9.tm(split_part(x, '|', 3)), _m9.tm(split_part(x, '|', 3)) + interval '5 hours', _m9.tm(split_part(x, '|', 3)) + interval '1 day'] loop
      l := _m9.lists(e, t); k := _m9.kind(e);
      perform _m9.ok(n || ': nobody rings at ' || _m9.show(t) || ' a person whose interview is over for us', l is null or _m9.would(e, t, k) <> 'ok', 'offered by ' || coalesce(l, 'none') || ' as ' || k);
    end loop;
  end loop;
end $c$);

select _m9.crit('S28y', 'over for us, and the person asks for a call, minutes after or the next day: never into an interview without questions, never from the beginning', $c$
declare e uuid; n text;
begin
  foreach n in array array['S28e', 'S28f', 'S28g', 'S28h', 'S28i'] loop
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(7, 21, 0));
    perform _m9.eq(n || case n when 'S28e' then ' (tap)' when 'S28f' then ' (call-back press)' when 'S28g' then ' (rings us)' when 'S28h' then ' (tap after the third drop)' else ' (booked)' end
      || ': our own calls stay what they were', case n when 'S28h' then '1/10:00, 2/09:00, 3/09:00' else '1/10:00' end, _m9.calls(e, 'ours'));
    if n <> 'S28g' then perform _m9.no_empty_call(e); end if;   -- known limit, accepted 29 Dec: they ring us after the last answer
    if n <> 'S28h' then perform _m9.ok(n || ': everything is answered, so no call of ours at all', _m9.calls(e) not like '%tap%' and _m9.calls(e) not like '%callback%' and _m9.calls(e) not like '%booked%', _m9.calls(e)); end if;
    perform _m9.eq(n || ': one verdict', '1', _m9.scores(e)::text);
    perform _m9.nothing_open(e); perform _m9.always(e);
  end loop;
end $c$);

-- Traps found by reading the functions around the rule.
select _m9.crit('X01', 'the recording of the dropped call is still marked running: the interview still waits for tomorrow', $c$
declare e uuid := _m9.begin_story('X01', true);
begin
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.held(e, 2, 'evening of day 1, recording never closed');
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.eq('one call a day, three in all', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
  perform _m9.ended(e, 3); perform _m9.always(e);
end $c$);
select _m9.crit('X02', 'our worker dies in the quick call while its recording runs: the answers and tomorrow''s call are not lost', $c$
declare e uuid := _m9.begin_story('X02', true);
begin
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.held(e, 6, 'evening of day 1');
  perform _m9.run(_m9.d(5, 21, 0));
  perform _m9.ok('the call on day 2 takes place', _m9.calls(e) like '1/10:00, 1/10:%, 2/09:00', _m9.calls(e));
  perform _m9.ended(e, 7); perform _m9.always(e);
end $c$);
-- X11: the recording was never reported and nobody could be called for five days. Whichever sweep comes first, the person
-- is judged once on the answers given, and nobody rings. The world's own order is recording sweep first; the other is made here.
create function _m9.sweeps_closing_first(t timestamptz) returns void language plpgsql as $$ begin raise exception 'made below'; end $$;
do $$
declare d text := pg_get_functiondef('_m9.sweeps(timestamptz)'::regprocedure); l text := 'perform screening_v2.sweep_phone_stranded_recordings(50, 7200, t);';
begin
  if strpos(d, l) = 0 then raise exception 'm9: the recording sweep is not in the world'; end if;
  d := replace(replace(d, l, ''), '_m9.sweeps(', '_m9.sweeps_closing_first(');
  -- Last of all: before the end of the function.
  d := regexp_replace(d, 'end;(\s*\$function\$\s*)$', l || ' end;\1');
  if strpos(d, l) = 0 then raise exception 'm9: the other order was not made'; end if;
  execute d;
end $$;
select _m9.crit('X11', 'five days are over and the recording was never reported as stored, both orders of the two sweeps: judged once, nobody rings', $c$
declare e uuid; n text; w text;
begin
  foreach n in array array['X11', 'X11b'] loop
    w := case n when 'X11' then 'recording sweep first' else 'closing sweep first' end;
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(6, 9, 45));
    perform _m9.held(e, 2, w || ', just under five days');
    if n = 'X11' then perform _m9.sweeps(_m9.d(6, 10, 10)); else perform _m9.sweeps_closing_first(_m9.d(6, 10, 10)); end if;
    perform _m9.act(e, _m9.d(6, 10, 11), 'unhalt');
    update _m9.cfg set v = _m9.d(6, 10, 12)::text where k = 'clock';
    perform _m9.run(_m9.d(8, 21, 0));
    perform _m9.eq(w || ': nobody rings any more', '1/10:00', _m9.calls(e));
    perform _m9.eq(w || ': one score', '1', _m9.scores(e)::text);
    perform _m9.eq(w || ': with the answers given', '2', (select count(*)::text from screening_v2.phone_session_progress where session_id = (_m9.s(e)).id));
    perform _m9.nothing_open(e); perform _m9.always(e);
  end loop;
end $c$);
select _m9.crit('X12', 'our worker dies in the call of day 2 and its recording is never reported: the interview is not lost, three in all', $c$
declare e uuid := _m9.begin_story('X12', true);
begin
  perform _m9.run(_m9.d(2, 9, 25));
  perform _m9.held(e, 3, 'after the crash on day 2');
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('three calls of ours', '3', _m9.ours(e)::text);
  perform _m9.ended(e, 4); perform _m9.always(e);
end $c$);
select _m9.crit('X13', 'the recording was never reported, and five hours after the drop the person asks (WhatsApp, or the call-back line): called now, at the open question, none of our three used', $c$
declare e uuid; n text;
begin
  foreach n in array array['X13', 'X13b'] loop
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(1, 21, 30));
    perform _m9.ok(n || ': they are called within minutes of asking', (select count(*) = 1 from _m9.log where eng = e and what = 'we called' and req is not null and at between _m9.d(1, 15, 0) and _m9.d(1, 15, 10)), _m9.calls(e));
    perform _m9.held(e, 3, n || ', evening of day 1');
    perform _m9.run(_m9.d(6, 21, 0));
    perform _m9.eq(n || ': and we still have our three', '3', _m9.ours(e)::text);
    perform _m9.ended(e, 3); perform _m9.always(e);
  end loop;
end $c$);
select _m9.crit('X03', 'day 2 the person hangs up before the interview goes on: no quick call either', $c$
declare e uuid := _m9.begin_story('X03', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('one call a day, three in all', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
  perform _m9.ended(e, 2); perform _m9.always(e);
end $c$);
select _m9.crit('X04', 'half way, the quick call is picked up and put down at once: no second quick call', $c$
declare e uuid := _m9.begin_story('X04', true);
begin
  perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.eq('two calls on day 1', '2', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
  perform _m9.held(e, 5, 'evening of day 1');
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.ended(e, 6); perform _m9.always(e);
end $c$);
select _m9.crit('X05', 'yes to the interview but no answer at all, three times: three calls, then closed as today for somebody without answers', $c$
declare e uuid := _m9.begin_story('X05', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('one call a day, three in all', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
  perform _m9.eq('closed as today without answers (today: failed, whichever reason)', 'failed', (_m9.e(e)).state);
  perform _m9.always(e);
end $c$);
select _m9.crit('X06', 'the team cancels while the person waits: no more calls', $c$
declare e uuid := _m9.begin_story('X06', true);
begin
  perform _m9.run(_m9.d(4, 21, 0));
  perform _m9.eq('nobody rings after a cancel', '1/10:00', _m9.calls(e));
  perform _m9.eq('cancelled', 'cancelled', (_m9.e(e)).state);
  perform _m9.ok('the interview is not held open', (_m9.s(e)).status <> 'in_progress', (_m9.s(e)).status);
  perform _m9.always(e);
end $c$);
select _m9.crit('X07', 'two calls ended before the consent line, the third drops at 2 of 9: three in all, scored once', $c$
declare e uuid := _m9.begin_story('X07', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('three calls', '3', (select count(*)::text from _m9.log where eng = e and what = 'we called'));
  perform _m9.ended(e, 2); perform _m9.always(e);
end $c$);
select _m9.crit('X08', 'our worker dies on day 2 (an ordinary call): the interview is not lost, three in all', $c$
declare e uuid := _m9.begin_story('X08', true);
begin
  perform _m9.run(_m9.d(2, 9, 25));
  perform _m9.held(e, 3, 'after the crash on day 2');
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('three calls of ours', '3', _m9.ours(e)::text);
  perform _m9.ended(e, 4); perform _m9.always(e);
end $c$);
select _m9.crit('X09', 'not half way on day 1, half way on day 2: the one quick call comes on day 2', $c$
declare e uuid := _m9.begin_story('X09', true);
begin
  perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.ok('day 1, day 2, and the quick call on day 2 as the third', _m9.calls(e) ~ '^1/10:00, 2/09:00, 2/09:\d\d$', _m9.calls(e));
  perform _m9.ended(e, 6); perform _m9.always(e);
end $c$);

-- ═════════════════════════════════════════════════════════════════════
-- 29 Dec, written from the rules alone. A: a round the chat opened.
-- ═════════════════════════════════════════════════════════════════════
select _m9.crit('A01', 'the chat opened the round, "Call me now", drop at 2: that call is theirs; then one of ours a day, three in all; "thanks", "ok" and a thumb are no request', $c$
declare e uuid; n text;
begin
  foreach n in array array['A01', 'A01t', 'A05', 'A05b', 'A05c', 'A05d'] loop
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(3, 10, 29)); e := _m9.cur(e);
    perform _m9.ok(n || ': set-up, the first round is over', (_m9.e(e)).terminal_at is not null, _m9.story_log(e));
    perform _m9.run(_m9.d(8, 21, 0)); e := _m9.cur(e);
    perform _m9.eq(n || ': the call they asked for, then three of ours', '3/10:32 wa_tap, 4/09:00, 5/09:00, 6/09:00', _m9.since(e, _m9.d(3, 0, 0)));
    perform _m9.ended(e, 3); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
  end loop;
end $c$);
select _m9.crit('A02', 'the same, and they ask for a call again on a later day: that one is theirs too, ours stay three', $c$
declare e uuid; x text;
begin
  foreach x in array array['A02|3/10:32 wa_tap, 4/09:00, 4/11:00 wa_tap, 5/09:00, 6/09:00', 'A02b|3/10:32 wa_tap, 4/09:00, 4/11:00 wa_tap, 5/09:00, 5/11:00 wa_tap, 6/09:00'] loop
    e := _m9.begin_story(split_part(x, '|', 1), true);
    perform _m9.run(_m9.d(9, 21, 0)); e := _m9.cur(e);
    perform _m9.eq(split_part(x, '|', 1) || ': ours and theirs', split_part(x, '|', 2), _m9.since(e, _m9.d(3, 0, 0)));
    perform _m9.ended(e, 3); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
  end loop;
end $c$);
select _m9.crit('A03', 'after the drop they write "tomorrow" (typed, button): the call of the next day is theirs, one call only, then three of ours', $c$
declare e uuid; n text;
begin
  foreach n in array array['A03', 'A03b'] loop
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(9, 21, 0)); e := _m9.cur(e);
    perform _m9.ok(n || ': theirs on day 3 and on day 4, one call on day 4, and three of ours after it', _m9.since(e, _m9.d(3, 0, 0)) ~ '^3/10:32 wa_tap, 4/\d\d:\d\d wa_tap, 5/\d\d:\d\d, 6/\d\d:\d\d, 7/\d\d:\d\d$', _m9.since(e, _m9.d(3, 0, 0)));
    perform _m9.ended(e, 3); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
  end loop;
end $c$);
select _m9.crit('A04', 'after the drop they pick a time (button; typed and "yes"): called then, not before, not counted; then three of ours', $c$
declare e uuid; n text;
begin
  foreach n in array array['A04', 'A04t'] loop
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(9, 21, 0)); e := _m9.cur(e);
    perform _m9.ok(n || ': their time on day 4 is kept and nothing rings before it', _m9.since(e, _m9.d(3, 0, 0)) ~ '^3/10:32 wa_tap, 4/16:00[a-z_ ]+, 5/09:00, 6/09:00, 7/09:00$', _m9.since(e, _m9.d(3, 0, 0)));
    perform _m9.ended(e, 3); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
  end loop;
end $c$);
select _m9.crit('A06', 'one request covers one call: "tomorrow" is called and not picked up; whatever follows is ours, three at the most', $c$
declare e uuid := _m9.begin_story('A06', true);
begin
  perform _m9.run(_m9.d(9, 21, 0)); e := _m9.cur(e);
  perform _m9.ok('theirs on day 3 and once on day 4, no further call goes on their account', _m9.since(e, _m9.d(3, 0, 0)) ~ '^3/10:32 wa_tap, 4/\d\d:\d\d wa_tap(, \d/\d\d:\d\d)*$', _m9.since(e, _m9.d(3, 0, 0)));
  perform _m9.eq('scored once', '1', _m9.scores(e)::text);
  perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
end $c$);
select _m9.crit('A07', 'half way in the call they asked for: one quick call, which is ours, and two more of ours', $c$
declare e uuid := _m9.begin_story('A07', true);
begin
  perform _m9.run(_m9.d(8, 21, 0)); e := _m9.cur(e);
  perform _m9.ok('theirs, the quick one of ours minutes later, then one a day', _m9.since(e, _m9.d(3, 0, 0)) ~ '^3/10:32 wa_tap, 3/10:[345]\d, 4/09:00, 5/09:00$', _m9.since(e, _m9.d(3, 0, 0)));
  perform _m9.ended(e, 7); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
end $c$);
select _m9.crit('A08', 'the round begins with "tomorrow" or with a time: that call is theirs, then three of ours', $c$
declare e uuid; n text;
begin
  foreach n in array array['A08', 'A09'] loop
    e := _m9.begin_story(n, true);
    perform _m9.run(_m9.d(9, 21, 0)); e := _m9.cur(e);
    perform _m9.ok(n || ': one call on day 4 on their account, then three of ours', _m9.since(e, _m9.d(3, 0, 0)) ~ '^4/\d\d:\d\d [a-z_ ]+, 5/09:00, 6/09:00, 7/09:00$', _m9.since(e, _m9.d(3, 0, 0)));
    perform _m9.ended(e, 3); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
  end loop;
end $c$);
-- ═════════════════════════════════════════════════════════════════════
-- B: we hear of the hang-up up to a minute late, and "Call me now" is written in that time.
-- ═════════════════════════════════════════════════════════════════════
select _m9.crit('B01', 'pressed or typed before we know they hung up: our answer, then one call, theirs; exactly as pressed right after it', $c$
declare a uuid; z uuid; n text; sa text; sz text;
begin
  foreach n in array array['B01', 'B02', 'B03', 'B03b', 'B04b', 'B05'] loop
    a := _m9.begin_story(n || 'a', true);
    perform _m9.run(_m9.d(1, 21, 30));
    perform _m9.ok(n || ': one more call that day, within minutes, on their account', _m9.calls(a) ~ '^1/10:00, 1/10:0\d wa_tap$', _m9.story_log(a));
    perform _m9.held(a, 3, n || ', evening of day 1');
    perform _m9.run(_m9.d(6, 21, 0));
    perform _m9.ok(n || ': then ours, three in all', _m9.calls(a) ~ '^1/10:00, 1/10:0\d wa_tap, 2/09:00, 3/09:00$', _m9.calls(a));
    perform _m9.ended(a, 3); perform _m9.always(a); perform _m9.honest(a); perform _m9.nothing_open(a);
    if n not in ('B03', 'B03b', 'B05') then
      sa := _m9.sig(a); z := _m9.begin_story(n || 'z', true); perform _m9.run(_m9.d(6, 21, 0)); sz := _m9.sig(z);
      perform _m9.eq(n || ': the same words and calls as for a press right after we heard', sz, sa);
    end if;
  end loop;
end $c$);
select _m9.crit('B04', 'KNOWN LIMIT: "call me now", then "thanks", before we know: the later message ends the request, our next call is tomorrow', $c$
declare e uuid := _m9.begin_story('B04a', true);
begin
  perform _m9.run(_m9.d(1, 21, 30)); perform _m9.held(e, 2, 'evening of day 1'); perform _m9.run(_m9.d(6, 21, 0));
  perform _m9.eq('ours only, three in all', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
  perform _m9.ok('the chat answers their message and nobody promises a call now', _m9.reads(e) = 'chat', _m9.reads(e));
  perform _m9.ended(e, 3); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
end $c$);
select _m9.crit('B06', 'KNOWN LIMIT: half way, and pressed before we know: one call within minutes, ours, no extra answer', $c$
declare a uuid; z uuid; sa text;
begin
  a := _m9.begin_story('B06a', true); perform _m9.run(_m9.d(4, 21, 0)); sa := _m9.sig(a);
  perform _m9.ok('one call within minutes, the interview is finished in it', _m9.calls(a) ~ '^1/10:00, 1/10:0\d$', _m9.story_log(a));
  perform _m9.ended(a, 9); perform _m9.always(a); perform _m9.honest(a); perform _m9.nothing_open(a);
  z := _m9.begin_story('B06z', true); perform _m9.run(_m9.d(4, 21, 0));
  perform _m9.eq('as for a press right after we heard', _m9.sig(z), sa);
end $c$);
select _m9.crit('B07', 'everything is answered, and they press before we know: no call into an interview without questions, one verdict', $c$
declare e uuid; n text;
begin
  foreach n in array array['B07a', 'B07b', 'B07c'] loop
    e := _m9.begin_story(n, true); perform _m9.run(_m9.d(5, 21, 0));
    perform _m9.eq(n || ': nobody rings', '1/10:00', _m9.calls(e));
    perform _m9.ended(e, 9); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
  end loop;
end $c$);
select _m9.crit('B10', 'after the press they write no, stop, tomorrow or a time, also under another application of the number: the press brings no call and no promise', $c$
declare e uuid; w text; b text; n text;
begin
  foreach w in array array['no', 'notint', 'stop', 'stopish', 'tomorrow', 'btomorrow', 'at.1.16.00', 'time.1.16.00'] loop
    foreach b in array array['', '2'] loop
      n := 'B1' || w || b;
      e := _m9.begin_story(n, true);
      perform _m9.run(_m9.d(1, 15, 59));
      perform _m9.eq(n || ': no call from the press', '1/10:00', _m9.calls(e));
      perform _m9.ok(n || ': and "calling you now" is not what they read', _m9.reads(e) not like '%tap_calling%', _m9.story_log(e));
      perform _m9.run(_m9.d(1, 21, 30));
      if w not like '%16%' then perform _m9.eq(n || ': nor later that day', '1/10:00', _m9.calls(e)); end if;
      perform _m9.run(_m9.d(6, 21, 0));
      perform _m9.ok(n || ': no call ever goes on the account of that press', _m9.calls(e) not like '1/10:00, 1/10%', _m9.calls(e));
      if w = 'stop' then perform _m9.eq(n || ': after "stop" nobody rings on any day', '1/10:00', _m9.calls(e)); end if;
      perform _m9.always(e); perform _m9.honest(e);
    end loop;
  end loop;
end $c$);
select _m9.crit('B11', 'typed press then "please stop"; the stop question open before the press; a hello under the other application', $c$
declare e uuid; n text;
begin
  e := _m9.begin_story('B1xnow', true); perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.eq('typed press, then "please stop": no call', '1/10:00', _m9.calls(e)); perform _m9.honest(e);
  e := _m9.begin_story('B1xhello2', true); perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.ok('"hello" under the other application is no refusal: at the most one call, on their account', _m9.calls(e) ~ '^1/10:00(, 1/10:0\d wa_tap)?$', _m9.story_log(e)); perform _m9.honest(e);
  foreach n in array array['B1xfirst', 'B1xfirst2', 'B1xfirst2t'] loop
    e := _m9.begin_story(n, true); perform _m9.run(_m9.d(1, 21, 30));
    perform _m9.ok(n || ': one call at the most, and only when the stop question is settled by the press', _m9.calls(e) ~ '^1/10:00(, 1/10:0\d wa_tap)?$'
      and (_m9.calls(e) = '1/10:00' or not exists (select 1 from screening_v2.whatsapp_threads w join _m9.fx f on f.eng = e where w.recipient_sha256 = _m9.dig(f.phone) and w.pending_confirm = 'stop')), _m9.story_log(e));
    perform _m9.honest(e); perform _m9.always(e);
  end loop;
end $c$);
select _m9.crit('B40', 'the press and "please stop" under the other application in one webhook batch, the same received time, both orders, before and after we heard: not called while the stop question is open', $c$
declare e uuid; n text; x text; t timestamptz; k text;
begin
  foreach n in array array['btn_stop', 'stop_btn', 'now_stop', 'stop_now'] loop
    foreach x in array array['a', 'z'] loop
      e := _m9.begin_story('B4' || n || x, true); perform _m9.run(_m9.d(1, 10, 6));
      perform _m9.ok('B4' || n || x || ': set-up, the stop question is open on the number', exists (select 1 from screening_v2.whatsapp_threads w join _m9.fx f on f.eng = e where w.recipient_sha256 = _m9.dig(f.phone) and w.pending_confirm = 'stop'), _m9.story_log(e));
      perform _m9.eq('B4' || n || x || ': nobody rings', '1/10:00', _m9.calls(e));
      foreach t in array array[_m9.d(1, 10, 7), _m9.d(1, 10, 12), _m9.d(1, 15, 30), _m9.d(2, 9, 0), _m9.d(2, 14, 0)] loop
        foreach k in array array['initial', 'no_answer_retry', 'reconnect'] loop
          perform _m9.ok('B4' || n || x || ': not admitted at ' || _m9.show(t) || ' with the question open', _m9.would(e, t, k) <> 'ok', k || ' was admitted');
        end loop;
      end loop;
      perform _m9.run(_m9.d(3, 9, 30));
      perform _m9.eq('B4' || n || x || ': still nobody after two days', '1/10:00', _m9.calls(e));
      perform _m9.always(e);
    end loop;
  end loop;
end $c$);
select _m9.crit('B20', 'pressed in the middle of a call that goes on for more than two minutes: forgotten; a second press after the line went counts', $c$
declare e uuid; n text;
begin
  foreach n in array array['B20', 'B20t'] loop
    e := _m9.begin_story(n, true); perform _m9.run(_m9.d(1, 21, 30));
    perform _m9.eq(n || ': they went on talking, so no call that day', '1/10:00', _m9.calls(e));
    perform _m9.ok(n || ': and no word of one', _m9.reads(e) not like '%tap_calling%', _m9.reads(e));
    perform _m9.held(e, 6, n || ', evening'); perform _m9.run(_m9.d(6, 21, 0));
    perform _m9.eq(n || ': three of ours', '1/10:00, 2/09:00, 3/09:00', _m9.calls(e));
    perform _m9.ended(e, 7); perform _m9.always(e); perform _m9.honest(e);
  end loop;
  e := _m9.begin_story('B21', true); perform _m9.run(_m9.d(1, 21, 30));
  perform _m9.ok('B21: the second press, 20 seconds before we heard, brings its call', _m9.calls(e) ~ '^1/10:00, 1/10:0\d wa_tap$', _m9.story_log(e));
  perform _m9.honest(e); perform _m9.always(e);
end $c$);
select _m9.crit('B30', 'at night, under a halt, and with two calls already made that day: the ordinary answer, the same as for a press right after we heard', $c$
declare a uuid; z uuid; x text; n text; sa text; sz text;
begin
  foreach x in array array['B30|tap_out_of_hours', 'B31|tap_soon', 'B32|tap_tomorrow'] loop
    n := split_part(x, '|', 1);
    a := _m9.begin_story(n || 'a', true); perform _m9.run(case n when 'B31' then _m9.d(1, 11, 59) else _m9.d(2, 8, 59) end);
    perform _m9.ok(n || ': they read the ordinary answer, once', _m9.reads(a) ~ ('(^|,)' || split_part(x, '|', 2) || '$') and _m9.reads(a) not like '%tap_calling%', _m9.reads(a));
    perform _m9.eq(n || ': and no call now', case n when 'B32' then '2' else '1' end, (select count(*)::text from _m9.log where eng = a and what = 'we called'));
    perform _m9.run(_m9.d(6, 21, 0)); sa := _m9.sig(a);
    perform _m9.ok(n || ': they are called later', (select count(*) from _m9.log where eng = a and what = 'we called') > case n when 'B32' then 2 else 1 end, _m9.calls(a));
    perform _m9.always(a); perform _m9.honest(a); perform _m9.nothing_open(a);
    z := _m9.begin_story(n || 'z', true); perform _m9.run(_m9.d(6, 21, 0)); sz := _m9.sig(z);
    perform _m9.eq(n || ': the same words and calls as for a press right after we heard', sz, sa);
  end loop;
end $c$);
-- ═════════════════════════════════════════════════════════════════════
-- C: both together. (With the switch off: mode null, the rows of all these stories against main.)
-- ═════════════════════════════════════════════════════════════════════
select _m9.crit('C01', 'the chat opened the round, they drop and press before we know: a second call of theirs that day, then three of ours', $c$
declare a uuid; z uuid; n text; sa text;
begin
  foreach n in array array['C01', 'C02'] loop
    a := _m9.begin_story(n, true); perform _m9.run(_m9.d(8, 21, 0)); a := _m9.cur(a); sa := _m9.sig(a);
    perform _m9.ok(n || ': two of theirs on day 3, one of ours on each of the next three days', _m9.since(a, _m9.d(3, 0, 0)) ~ '^3/10:32 wa_tap, 3/10:3\d wa_tap, 4/09:00, 5/09:00, 6/09:00$', _m9.since(a, _m9.d(3, 0, 0)));
    perform _m9.ended(a, 3); perform _m9.always(a); perform _m9.honest(a); perform _m9.nothing_open(a);
    if n = 'C01' then
      z := _m9.begin_story('C01p', true); perform _m9.run(_m9.d(8, 21, 0)); z := _m9.cur(z);
      perform _m9.eq('C01: as for a press right after we heard', _m9.sig(z), sa);
    end if;
  end loop;
end $c$);
select _m9.crit('C03', 'in such a round: press then "please stop", press then "tomorrow", and no press but "thanks" and "ok", all before we know', $c$
declare e uuid; n text;
begin
  e := _m9.begin_story('C03', true); perform _m9.run(_m9.d(3, 21, 30)); e := _m9.cur(e);
  perform _m9.eq('C03 stop: no second call that day', '3/10:32 wa_tap', _m9.since(e, _m9.d(3, 0, 0))); perform _m9.honest(e);
  e := _m9.begin_story('C04', true); perform _m9.run(_m9.d(3, 21, 30)); e := _m9.cur(e);
  perform _m9.eq('C04 tomorrow: no second call that day', '3/10:32 wa_tap', _m9.since(e, _m9.d(3, 0, 0)));
  perform _m9.run(_m9.d(9, 21, 0));
  perform _m9.ok('C04 tomorrow: called on day 4', _m9.since(e, _m9.d(4, 0, 0)) ~ '^4/', _m9.since(e, _m9.d(3, 0, 0)));
  perform _m9.ended(e, 3); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
  e := _m9.begin_story('C05', true); perform _m9.run(_m9.d(9, 21, 0)); e := _m9.cur(e);
  perform _m9.eq('C05 thanks and ok: no request, so the next three are ours', '3/10:32 wa_tap, 4/09:00, 5/09:00, 6/09:00', _m9.since(e, _m9.d(3, 0, 0)));
  perform _m9.ended(e, 3); perform _m9.always(e); perform _m9.honest(e); perform _m9.nothing_open(e);
end $c$);

select status || ' ' || crit || ' (' || n || ') ' || title || case when detail is not null then E'\n' || detail else '' end from _m9.result order by status, ord;
select 'TOTAL: ' || count(*) filter (where status = 'pass') || ' stories hold, ' || count(*) filter (where status <> 'pass') || ' do not; ' || coalesce(sum(n), 0) || ' checks' from _m9.result having current_setting('m9.mode') = 'rule';
do $$
declare n integer := (select count(*) from _m9.result where status <> 'pass');
begin
  if n > 0 then raise exception 'm069 independent stories: % of % do not hold', n, (select count(*) from _m9.result); end if;
end;
$$;
rollback;
