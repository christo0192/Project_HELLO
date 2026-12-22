-- Structured Lexy bots, slice S1 (migration NNNN_r1_structured_bots.sql, 0233 at the time of
-- writing): the tables, the new interview_rounds / interview_round_attempts columns, the pin
-- trigger, the version immutability trigger and the functions of design v3 section 2.6, run for
-- real against the complete 0001..latest schema (never stubs).
--
-- ONE transaction, rolled back at the end, so the script can run any number of times (the
-- re-runnability check runs it twice) and nothing it writes (immutable version rows included)
-- outlives the run. Any failed assertion raises and stops psql (ON_ERROR_STOP=1).
--
-- Sections:
--   S0  negative control: every table, column and function the migration must add is present;
--       on a database without the migration this fails at once with the list of what is missing.
--   S1  catalog: column types and nullability, defaults, foreign keys, RLS on with no policy,
--       closed to anon / authenticated / PUBLIC (catalog and behaviour), function hygiene
--       (security definer, search_path pinned, no other SET, service_role only), parameter names.
--   S2  table CHECKs and unique keys, one by one.
--   S3  version rows cannot be changed or deleted.
--   S4  r1_bot_publish: refusals, v1, identical publish makes no version, changed makes v2,
--       copy v1 then publish makes v3 with v1's sha (M7), the 10..30 minute rule of release 1,
--       archived refused, audit row.
--   S5  r1_bot_attach_job: refusals, ties (job), not other jobs, not started rounds, newest
--       booking decides, send ties untouched, unchanged, job_has_bot, replace re-ties, advisory
--       lock (checked statically in r1-structured-migrations.test.ts, ruling R5.7); r1_bot_booked_count;
--       set_status / archive refused while attached.
--   S6  r1_bot_detach_job: keep (default and explicit) leaves ties; without keep unties job ties
--       only, never send ties or pins; p_expected_bot_id refuses another bot (bot_mismatch, R6);
--       attach with replace leaves a round kept on its bot by an earlier detach (R6).
--   S7  r1_send_round_with_bot: refuses draft, archived and unknown bots; ties with `send`;
--       a refused r1_send_round writes no tie.
--   S8  r1_structured_bot_for_round: stable, no lock taken, archived mapping found through the
--       link's own external_job_id, newest booking, tie first, null cases.
--   S9  r1_structured_pin_round and trg_interview_rounds_bot_pin_locked; an untied round pins only to
--       the bot of its job's live attachment (bot_mismatch otherwise, R3).
--   S10 r1_structured_return_start.
--   S11 r1_structured_sweep_rounds and r1_structured_tie_rounds.
--   S12 r1_structured_record_run: accepted on the version id alone, any or no sha (R4); final sticky.
--   S13 phone rows unchanged by everything above; no trigger on call_sessions.
--
-- Fixture ids: 5e1c0000-0000-4000-8000-<kind:4><n:8> (unused elsewhere). Kinds: 1 auth user,
-- 2 role, 10 candidates, 11 rounds, 12 sessions, 20 Ashby events, 21 schedules, 22 applications,
-- 25 Ashby scheduler, 30 bots, 40 bookings, 50 direct version rows. Jobs are 'r1s1-job-<n>'.
-- Function answers are read through _r1s1.code(), which takes `status`, then `code`, then `error`:
-- the design names the codes but not the key.
begin;

create schema _r1s1;
create table _r1s1.ids (label text primary key, id uuid not null);
create table _r1s1.snap (label text primary key, v text);

create function _r1s1.ok(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then raise exception 'R1 S1 FAIL: % (%)', p_label, p_detail; end if;
  raise notice 'R1 S1 PASS: %', p_label;
end;
$$;

-- Runs a statement that MUST raise the given SQLSTATE; any other outcome fails.
create function _r1s1.raises(p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _r1s1.ok(p_label || ' (refused with ' || p_sqlstate || ')', v_state = p_sqlstate, 'got ' || v_state);
    return;
  end;
  raise exception 'R1 S1 FAIL: % (statement was accepted)', p_label;
end;
$$;

-- Runs a statement that MUST raise one of the given SQLSTATEs.
create function _r1s1.raises_any(p_label text, p_sql text, p_sqlstates text[])
returns void language plpgsql as $$
declare v_state text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
    perform _r1s1.ok(p_label || ' (refused with one of ' || array_to_string(p_sqlstates, '/') || ')', v_state = any(p_sqlstates), 'got ' || v_state);
    return;
  end;
  raise exception 'R1 S1 FAIL: % (statement was accepted)', p_label;
end;
$$;

-- Runs a statement AS p_role that must succeed; the inner block is always rolled back.
create function _r1s1.accepts_as(p_role text, p_label text, p_sql text)
returns void language plpgsql as $$
declare v_state text; v_msg text; v_ok boolean := false;
begin
  begin
    perform set_config('role', p_role, true);
    execute p_sql;
    v_ok := true;
    raise exception 'r1 s1 accepts_as sentinel' using errcode = 'P0001';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
  end;
  perform _r1s1.ok(p_label || ' as ' || p_role, v_ok, coalesce(v_state || ': ' || v_msg, ''));
end;
$$;

-- Runs a statement that must succeed.
create function _r1s1.accepts(p_label text, p_sql text)
returns void language plpgsql as $$
declare v_state text; v_msg text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    raise exception 'R1 S1 FAIL: % (refused with %: %)', p_label, v_state, v_msg;
  end;
  raise notice 'R1 S1 PASS: %', p_label;
end;
$$;

-- Runs a statement AS p_role that MUST raise p_sqlstate. The inner block is always rolled back
-- (an accepted statement raises a sentinel), which restores the role and undoes any write.
create function _r1s1.raises_as(p_role text, p_label text, p_sql text, p_sqlstate text)
returns void language plpgsql as $$
declare v_state text; v_before text := current_user; v_switched boolean := false; v_accepted boolean := false;
begin
  begin
    perform set_config('role', p_role, true);
    v_switched := current_user = p_role;
    execute p_sql;
    v_accepted := true;
    raise exception 'r1 s1 raises_as sentinel' using errcode = 'P0001';
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate;
  end;
  if not v_switched then raise exception 'R1 S1 FAIL: % (could not switch to role %: %)', p_label, p_role, v_state; end if;
  if v_accepted then raise exception 'R1 S1 FAIL: % as % (statement was accepted)', p_label, p_role; end if;
  perform _r1s1.ok(p_label || ' as ' || p_role || ' (refused with ' || p_sqlstate || ')',
    v_state = p_sqlstate and current_user = v_before, 'got ' || coalesce(v_state, 'null') || ' as ' || current_user);
end;
$$;

create function _r1s1.id(p_kind integer, p_n integer) returns uuid language sql immutable as $$
  select ('5e1c0000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;
create function _r1s1.sha(p_tag text) returns text language sql immutable as $$
  select encode(sha256(convert_to('r1-s1-assert:' || p_tag, 'UTF8')), 'hex')
$$;
create function _r1s1.usr() returns uuid language sql immutable as $$ select _r1s1.id(1, 1) $$;
create function _r1s1.put(p_label text, p_id uuid) returns uuid language sql as $$
  insert into _r1s1.ids values (p_label, p_id) on conflict (label) do update set id = excluded.id returning id
$$;
create function _r1s1.get(p_label text) returns uuid language plpgsql stable as $$
declare v uuid;
begin
  select id into v from _r1s1.ids where label = p_label;
  if v is null then raise exception 'R1 S1 setup: no fixture id %', p_label; end if;
  return v;
end;
$$;
-- The answer's code, whatever key the function uses for it.
create function _r1s1.code(p jsonb) returns text language sql immutable as $$
  select case when p is null then null when jsonb_typeof(p) = 'object'
              then coalesce(p->>'status', p->>'code', p->>'error') end
$$;
-- A number from an answer that is either a bare number or an object holding p_key.
create function _r1s1.num(p jsonb, p_key text) returns numeric language sql immutable as $$
  select case jsonb_typeof(p) when 'number' then (p #>> '{}')::numeric
                              when 'object' then (p->>p_key)::numeric end
$$;
-- The one screening_v2 function of that name (fails on none or several overloads).
create function _r1s1.fn(p_name text) returns regprocedure language plpgsql stable as $$
declare v oid; n integer;
begin
  select count(*), min(p.oid) into n, v from pg_proc p join pg_namespace s on s.oid = p.pronamespace
   where s.nspname = 'screening_v2' and p.proname = p_name;
  if n <> 1 then raise exception 'R1 S1 FAIL: screening_v2.% has % overloads, expected 1', p_name, n; end if;
  return v::regprocedure;
end;
$$;
-- Input parameter names in order (OUT / TABLE columns left out).
create function _r1s1.in_args(p_fn regprocedure) returns text[] language sql stable as $$
  select coalesce(array_agg(a.name order by a.ord), '{}')
    from pg_proc p,
         unnest(p.proargnames, coalesce(p.proargmodes, array_fill('i'::"char", array[cardinality(p.proargnames)])))
           with ordinality as a(name, mode, ord)
   where p.oid = p_fn and a.mode in ('i', 'b', 'v')
$$;
create function _r1s1.advisory() returns integer language sql volatile as $$
  select count(*)::integer from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()
$$;
-- Relation-level locks this backend holds on one table, as a sorted mode list.
create function _r1s1.rel_locks(p_table text) returns text language sql volatile as $$
  select coalesce(string_agg(l.mode, ',' order by l.mode), '')
    from pg_locks l where l.pid = pg_backend_pid() and l.locktype = 'relation'
     and l.relation = ('screening_v2.' || p_table)::regclass
$$;

-- ── Script, scorecard and bot builders (ScriptV1 / ScorecardV1 of design 2.3) ─────────────────
create function _r1s1.topic(p_id text, p_kind text, p_title text, p_personalise boolean default false,
                            p_depth text default 'probing') returns jsonb language sql immutable as $$
  select jsonb_build_object('id', p_id, 'kind', p_kind, 'title', p_title,
    'requirements', case when p_kind = 'open_ended' then '' else 'Explains real work with concrete examples and trade-offs.' end,
    'pass_rule', '',
    'question', jsonb_build_object('mode', 'typed', 'text', 'Tell me about ' || p_title || '?', 'from_sha', null),
    'personalise', p_personalise, 'depth', p_depth, 'levels', null)
$$;
create function _r1s1.script(p_tag text, p_personalise boolean default false) returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'schema', 1,
    'intro', jsonb_build_object('intro_text', 'I will be talking with you today about the role. ' || p_tag,
                                'small_talk', true, 'topics', '[]'::jsonb),
    'qualifications', jsonb_build_object('topics', '[]'::jsonb),
    'core', jsonb_build_object('sections', jsonb_build_array(jsonb_build_object(
      'id', 's_aaaaaaaaa1', 'title', 'Section 1', 'goal', '',
      'topics', jsonb_build_array(_r1s1.topic('t_aaaaaaaaa1', 'competency', 'Python', p_personalise))))),
    'wrapup', jsonb_build_object('topics', jsonb_build_array(_r1s1.topic('t_aaaaaaaaa2', 'open_ended', 'Your questions', false, 'minimal')),
                                 'answer_candidate_questions', true, 'closing_note', ''))
$$;
create function _r1s1.scorecard() returns jsonb language sql immutable as $$
  select jsonb_build_object('schema', 1, 'weights_mode', 'equal',
    'items', jsonb_build_array(jsonb_build_object('topic_id', 't_aaaaaaaaa1', 'rated', true, 'weight_bps', 10000)),
    'criteria', '[]'::jsonb, 'select_min', 70, 'borderline_min', 50, 'select_needs_coverage_pct', 60,
    'strong_no_caps_at_borderline', true)
$$;
create function _r1s1.spoken(p_bot uuid) returns jsonb language sql stable as $$
  select jsonb_build_object('max_minutes', b.max_minutes, 'role_name', b.role_name,
                            'job_description', b.job_description, 'candidate_facts', b.candidate_facts)
    from screening_v2.r1_bots b where b.id = p_bot
$$;
-- A draft bot with a valid draft (draft_valid true), owned by the fixture user.
create function _r1s1.bot(p_n integer, p_name text, p_minutes integer default 30, p_personalise boolean default false)
returns uuid language plpgsql as $$
begin
  insert into screening_v2.r1_bots (id, name, owner_id, max_minutes, role_name, draft_script, draft_scorecard,
                                    draft_valid, created_by, updated_by, created_at, updated_at)
  values (_r1s1.id(30, p_n), p_name, _r1s1.usr(), p_minutes, 'Applied AI Engineer',
          _r1s1.script('v1', p_personalise), _r1s1.scorecard(), true, _r1s1.usr(), _r1s1.usr(), now(), now());
  return _r1s1.id(30, p_n);
end;
$$;
-- Publish the current draft at its current revision with content sha `content:<tag>`.
create function _r1s1.publish(p_bot uuid, p_go_live boolean, p_tag text, p_spoken jsonb default null)
returns jsonb language plpgsql as $$
declare v_rev integer; res jsonb;
begin
  select draft_revision into v_rev from screening_v2.r1_bots where id = p_bot;
  res := screening_v2.r1_bot_publish(
    p_bot_id => p_bot, p_expected_revision => v_rev,
    p_content_sha => _r1s1.sha('content:' || p_tag), p_scorecard_sha => _r1s1.sha('scorecard:' || p_tag),
    p_spoken => coalesce(p_spoken, _r1s1.spoken(p_bot)), p_go_live => p_go_live, p_actor => _r1s1.usr());
  return res;
end;
$$;
create function _r1s1.versions(p_bot uuid) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.r1_bot_versions where bot_id = p_bot
$$;
create function _r1s1.latest(p_bot uuid) returns uuid language sql stable as $$
  select latest_version_id from screening_v2.r1_bots where id = p_bot
$$;
create function _r1s1.status(p_bot uuid) returns text language sql stable as $$
  select status from screening_v2.r1_bots where id = p_bot
$$;
-- An autosave: a changed draft at the next revision.
create function _r1s1.edit(p_bot uuid, p_tag text) returns void language sql as $$
  update screening_v2.r1_bots set draft_script = _r1s1.script(p_tag), draft_revision = draft_revision + 1,
         updated_at = now() where id = p_bot
$$;
-- A live bot with one published version.
create function _r1s1.live_bot(p_n integer, p_name text, p_personalise boolean default false)
returns uuid language plpgsql as $$
declare v uuid; res jsonb;
begin
  v := _r1s1.bot(p_n, p_name, 30, p_personalise);
  res := _r1s1.publish(v, true, 'live-' || p_n);
  perform _r1s1.ok('setup: ' || p_name || ' is live with one version',
    _r1s1.status(v) = 'live' and _r1s1.latest(v) is not null and _r1s1.versions(v) = 1, coalesce(res::text, 'null'));
  return v;
end;
$$;

-- ── Candidates, rounds, mappings, bookings, sessions ───────────────────────────────────────────
create function _r1s1.role() returns uuid language sql stable as $$
  select r.id from screening_v2.roles r where r.interview_kind = 'sales_r1' order by r.id limit 1
$$;
create function _r1s1.candidate(p_n integer) returns uuid language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name) values (_r1s1.id(10, p_n), _r1s1.role(), 'r1 s1 ' || p_n);
  return _r1s1.id(10, p_n);
end;
$$;
-- A round inserted directly: untied, unresolved.
create function _r1s1.round(p_n integer, p_starts integer default 0, p_status text default null,
                            p_expires timestamptz default '2099-01-01 00:00:00+00', p_created timestamptz default now())
returns uuid language plpgsql as $$
begin
  perform _r1s1.candidate(p_n);
  insert into screening_v2.interview_rounds
    (id, candidate_id, role_id, link_token_digest, expires_at, created_by, status, starts_used, created_at, updated_at)
  values (_r1s1.id(11, p_n), _r1s1.id(10, p_n), _r1s1.role(), _r1s1.sha('link-' || p_n), p_expires, _r1s1.usr(),
          coalesce(p_status, case when p_starts > 0 then 'in_progress' else 'invited' end), p_starts, p_created, p_created);
  return _r1s1.id(11, p_n);
end;
$$;
-- A dashboard send with a bot for a fresh candidate n (answers the function's jsonb).
create function _r1s1.send(p_n integer, p_bot uuid) returns jsonb language plpgsql as $$
begin
  if not exists (select 1 from screening_v2.candidates where id = _r1s1.id(10, p_n)) then perform _r1s1.candidate(p_n); end if;
  return screening_v2.r1_send_round_with_bot(
    p_candidate_id => _r1s1.id(10, p_n), p_role_id => _r1s1.role(), p_created_by => _r1s1.usr(),
    p_link_token_digest => _r1s1.sha('send-' || p_n), p_candidate_status_at_send => null,
    p_expires_at => now() + interval '40 days', p_bot_id => p_bot, p_now => now());
end;
$$;
-- The live R1 round of candidate n (the send's round).
create function _r1s1.round_of(p_n integer) returns uuid language sql stable as $$
  select r.id from screening_v2.interview_rounds r
   where r.candidate_id = _r1s1.id(10, p_n) and r.status in ('invited', 'in_progress')
$$;
create function _r1s1.rounds_of(p_n integer) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.interview_rounds r where r.candidate_id = _r1s1.id(10, p_n)
$$;
-- bot/source/version-set/resolved-set of a round, for compact comparisons.
create function _r1s1.tie(p_round uuid) returns text language sql stable as $$
  select coalesce(r.r1_bot_id::text, '-') || '/' || coalesce(r.r1_bot_tie_source, '-') || '/'
         || case when r.r1_bot_version_id is null then 'unpinned' else r.r1_bot_version_id::text end
    from screening_v2.interview_rounds r where r.id = p_round
$$;
create function _r1s1.tied(p_bot uuid, p_source text) returns text language sql immutable as $$
  select p_bot::text || '/' || p_source || '/unpinned'
$$;
create function _r1s1.job(p_n integer) returns text language sql immutable as $$ select 'r1s1-job-' || p_n $$;
-- A live AI-interview mapping of the job (0152's writer).
create function _r1s1.mapping_live(p_job text) returns uuid language plpgsql as $$
declare res jsonb;
begin
  res := screening_v2.create_ashby_interview_mapping(p_job, 'S1 ' || p_job, _r1s1.usr(), _r1s1.usr());
  if res->>'status' <> 'ok' then raise exception 'R1 S1 setup: mapping % refused: %', p_job, res; end if;
  return (res->>'id')::uuid;
end;
$$;
-- An archived mapping of the job (created live, then paused and archived as 0109 does).
create function _r1s1.mapping_archived(p_job text) returns uuid language plpgsql as $$
declare v uuid;
begin
  v := _r1s1.mapping_live(p_job);
  update screening_v2.ashby_job_mappings set status = 'paused', archived_at = now(), archived_by = _r1s1.usr()
   where id = v;
  return v;
end;
$$;
-- Application k of the round's candidate on job p_job (link on mapping p_mapping), and its Meet
-- booking created at p_at: live (pending/eligible) or ended (cancelled/cancelled).
create function _r1s1.book(p_k integer, p_round uuid, p_job text, p_mapping uuid,
                           p_at timestamptz default now(), p_live boolean default true)
returns uuid language plpgsql as $$
declare v_app text := _r1s1.id(22, p_k)::text;
begin
  insert into screening_v2.ashby_application_links (provider, external_application_id, external_job_id, job_mapping_id, candidate_id)
  select 'ashby', v_app, p_job, p_mapping, r.candidate_id from screening_v2.interview_rounds r where r.id = p_round;
  insert into screening_v2.r1_meet_bookings
    (id, ashby_interview_event_id, ashby_schedule_id, ashby_application_id, ashby_scheduled_by_user_id,
     candidate_id, round_id, status, reason, meet_url, start_at, end_at, created_at, updated_at)
  select _r1s1.id(40, p_k), _r1s1.id(20, p_k), _r1s1.id(21, p_k)::text, v_app, _r1s1.id(25, 1)::text,
         r.candidate_id, r.id,
         case when p_live then 'pending' else 'cancelled' end, case when p_live then 'eligible' else 'cancelled' end,
         'https://meet.google.com/abc-defg-hij', p_at + interval '1 day', p_at + interval '1 day 45 minutes', p_at, p_at
    from screening_v2.interview_rounds r where r.id = p_round;
  return _r1s1.id(40, p_k);
end;
$$;
create function _r1s1.attach(p_bot uuid, p_job text, p_replace boolean default false) returns jsonb language sql as $$
  select screening_v2.r1_bot_attach_job(p_bot_id => p_bot, p_external_job_id => p_job, p_job_label => 'S1 ' || p_job,
                                        p_replace => p_replace, p_actor => _r1s1.usr())
$$;
create function _r1s1.live_attachments(p_job text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.r1_bot_job_attachments a
   where a.provider = 'ashby' and a.external_job_id = p_job and a.detached_at is null
$$;
create function _r1s1.attached_bot(p_job text) returns uuid language sql stable as $$
  select a.bot_id from screening_v2.r1_bot_job_attachments a
   where a.provider = 'ashby' and a.external_job_id = p_job and a.detached_at is null
$$;
create function _r1s1.booked(p_job text) returns numeric language sql as $$
  select _r1s1.num(to_jsonb(screening_v2.r1_bot_booked_count(p_job)), 'booked')
$$;
create function _r1s1.pin(p_round uuid, p_bot uuid, p_now timestamptz default now()) returns jsonb language sql as $$
  select screening_v2.r1_structured_pin_round(p_round_id => p_round, p_bot_id => p_bot, p_now => p_now)
$$;
create function _r1s1.audits(p_resource text) returns integer language sql stable as $$
  select count(*)::integer from screening_v2.audit_events
   where action = 'resource_update' and metadata->>'resource' = p_resource
$$;
-- A browser session of the round; created, then moved to p_status (ended_at stamped when ended).
create function _r1s1.session(p_n integer, p_round uuid, p_status text default 'created',
                              p_ended timestamptz default null) returns uuid language plpgsql as $$
begin
  insert into screening_v2.call_sessions
    (id, candidate_id, role_id, mode, provider, external_call_id, status, interview_round_id, owner_id)
  select _r1s1.id(12, p_n), r.candidate_id, r.role_id, 'browser', 'livekit', 'screening-' || _r1s1.id(12, p_n)::text,
         'created', r.id, _r1s1.usr()
    from screening_v2.interview_rounds r where r.id = p_round;
  if p_status <> 'created' then
    update screening_v2.call_sessions set status = 'in_progress' where id = _r1s1.id(12, p_n);
  end if;
  if p_status not in ('created', 'in_progress') then
    update screening_v2.call_sessions set status = p_status,
           terminal_reason = case when p_status = 'completed' then 'conversation_complete' else 'worker_crash' end
     where id = _r1s1.id(12, p_n);
  end if;
  if p_ended is not null then
    update screening_v2.call_sessions set ended_at = p_ended where id = _r1s1.id(12, p_n);
  end if;
  return _r1s1.id(12, p_n);
end;
$$;
create function _r1s1.attempt(p_session uuid, p_round uuid, p_counted boolean) returns void language sql as $$
  insert into screening_v2.interview_round_attempts (session_id, round_id, attempt_number, persona_id, nonce_digest, counted)
  values (p_session, p_round, 1, 'p1_career_switcher', _r1s1.sha('nonce-' || p_session::text), p_counted)
$$;
create function _r1s1.turn(p_session uuid, p_index integer, p_speaker text, p_phase text) returns void language sql as $$
  insert into screening_v2.transcript_turns (session_id, turn_index, speaker, text, phase)
  values (p_session, p_index, p_speaker, 'r1 s1 fixture turn', p_phase)
$$;
-- Admission's own round write (0147: starts_used + 1, in_progress, version + 1), done directly.
create function _r1s1.started(p_round uuid) returns void language sql as $$
  update screening_v2.interview_rounds set starts_used = starts_used + 1, status = 'in_progress',
         version = version + 1, updated_at = now() where id = p_round
$$;
create function _r1s1.ledger(p_version uuid, p_seconds integer) returns jsonb language sql immutable as $$
  select jsonb_build_object('schema', 1, 'bot_version_id', p_version, 'content_sha', repeat('a', 64),
    'interview_seconds', p_seconds, 'end_reason', null, 'rated_part_reached', false,
    'gate', jsonb_build_object('status', 'not_run', 'failed_topic_id', null, 'confirmed', false, 'heard', null),
    'topics', '[]'::jsonb,
    'pacing', jsonb_build_object('downgrades', 0, 'skipped_for_time', 0, 'effective_minutes', 30))
$$;
-- A digest of every phone table and of every non-browser call session.
create function _r1s1.phone_digest() returns text language plpgsql as $$
declare t text; h text; acc text := '';
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'screening_v2' and c.relkind in ('r', 'p') and c.relname like 'phone\_%' order by 1 loop
    execute format('select coalesce(md5(string_agg(x::text, %L order by x::text)), %L) from screening_v2.%I x', '|', '-', t) into h;
    acc := acc || t || ':' || h || ';';
  end loop;
  select acc || 'call_sessions:' || coalesce(md5(string_agg(s::text, '|' order by s.id)), '-') into acc
    from screening_v2.call_sessions s where s.mode is distinct from 'browser';
  return md5(acc);
end;
$$;

-- =============================================================================================
-- S0. Negative control: the migration's objects exist. Without the migration this is the first
-- and only failure, and it names everything that is missing.
-- =============================================================================================
do $$
declare
  missing text[] := '{}';
  t text; c text; f text;
begin
  foreach t in array array['r1_bots', 'r1_bot_versions', 'r1_bot_job_attachments', 'r1_round_preparations', 'r1_structured_runs'] loop
    if to_regclass('screening_v2.' || t) is null then missing := missing || ('table ' || t); end if;
  end loop;
  foreach c in array array['r1_bot_id', 'r1_bot_version_id', 'r1_bot_resolved_at', 'r1_bot_tie_source'] loop
    if not exists (select 1 from information_schema.columns where table_schema = 'screening_v2'
                    and table_name = 'interview_rounds' and column_name = c) then
      missing := missing || ('column interview_rounds.' || c);
    end if;
  end loop;
  if not exists (select 1 from information_schema.columns where table_schema = 'screening_v2'
                  and table_name = 'interview_round_attempts' and column_name = 'r1_start_returned_at') then
    missing := missing || 'column interview_round_attempts.r1_start_returned_at'::text;
  end if;
  foreach f in array array['r1_bot_publish', 'r1_bot_set_status', 'r1_bot_archive', 'r1_bot_attach_job',
    'r1_bot_detach_job', 'r1_bot_booked_count', 'r1_send_round_with_bot', 'r1_structured_bot_for_round',
    'r1_structured_pin_round', 'r1_structured_return_start', 'r1_structured_sweep_rounds',
    'r1_structured_tie_rounds', 'r1_structured_record_run'] loop
    if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                    where n.nspname = 'screening_v2' and p.proname = f) then
      missing := missing || ('function ' || f);
    end if;
  end loop;
  foreach t in array array['trg_r1_bot_versions_immutable', 'trg_interview_rounds_bot_pin_locked'] loop
    if not exists (select 1 from pg_trigger where tgname = t and not tgisinternal) then missing := missing || ('trigger ' || t); end if;
  end loop;
  perform _r1s1.ok('S0 every object of the structured bots migration exists', cardinality(missing) = 0,
    'missing: ' || array_to_string(missing, ', '));
end;
$$;

-- Base state: R1 on and unpaused with room to send, nothing live, one fixture user, a sales_r1
-- role (ours only if none exists), and the phone digest before anything runs.
do $$
begin
  insert into auth.users (id, email) values (_r1s1.usr(), 'r1-s1-assert@example.test') on conflict (id) do nothing;
  if not exists (select 1 from screening_v2.roles where interview_kind = 'sales_r1') then
    insert into screening_v2.roles (id, title, interview_kind) values (_r1s1.id(2, 1), 'R1 S1 role', 'sales_r1');
  end if;
  update screening_v2.call_sessions set status = 'failed', terminal_reason = 'provider_error'
   where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 15,
         monthly_cap_minutes = 1000000, pause_line_minutes = 1000000, dashboard_minutes = 0
   where singleton;
  insert into _r1s1.snap values ('phone', _r1s1.phone_digest());
end;
$$;

-- =============================================================================================
-- S1. Catalog.
-- =============================================================================================
do $$
declare
  spec text[][] := array[
    -- table, column, data_type ('' = any), nullable ('YES' / 'NO' / '' = any)
    ['r1_bots', 'id', 'uuid', 'NO'], ['r1_bots', 'name', 'text', 'NO'], ['r1_bots', 'bot_type', 'text', 'NO'],
    ['r1_bots', 'status', 'text', 'NO'], ['r1_bots', 'owner_id', 'uuid', 'NO'], ['r1_bots', 'max_minutes', 'integer', 'NO'],
    ['r1_bots', 'role_name', 'text', 'NO'], ['r1_bots', 'job_description', 'text', 'NO'],
    ['r1_bots', 'candidate_facts', 'text', 'NO'], ['r1_bots', 'draft_script', 'jsonb', 'NO'],
    ['r1_bots', 'draft_scorecard', 'jsonb', 'NO'], ['r1_bots', 'draft_revision', 'integer', 'NO'],
    ['r1_bots', 'draft_valid', 'boolean', 'NO'], ['r1_bots', 'latest_version_id', 'uuid', 'YES'],
    ['r1_bots', 'created_by', 'uuid', ''], ['r1_bots', 'updated_by', 'uuid', ''],
    ['r1_bots', 'created_at', 'timestamp with time zone', ''], ['r1_bots', 'updated_at', 'timestamp with time zone', ''],
    ['r1_bots', 'archived_at', 'timestamp with time zone', 'YES'], ['r1_bots', 'archived_by', 'uuid', 'YES'],
    ['r1_bot_versions', 'id', 'uuid', 'NO'], ['r1_bot_versions', 'bot_id', 'uuid', 'NO'],
    ['r1_bot_versions', 'version', 'integer', 'NO'], ['r1_bot_versions', 'schema_version', 'integer', 'NO'],
    ['r1_bot_versions', 'script', 'jsonb', 'NO'], ['r1_bot_versions', 'scorecard', 'jsonb', 'NO'],
    ['r1_bot_versions', 'spoken', 'jsonb', 'NO'], ['r1_bot_versions', 'content_sha', 'text', 'NO'],
    ['r1_bot_versions', 'scorecard_sha', 'text', 'NO'], ['r1_bot_versions', 'created_by', 'uuid', ''],
    ['r1_bot_versions', 'created_at', 'timestamp with time zone', ''],
    ['r1_bot_job_attachments', 'id', 'uuid', 'NO'], ['r1_bot_job_attachments', 'bot_id', 'uuid', 'NO'],
    ['r1_bot_job_attachments', 'provider', 'text', 'NO'], ['r1_bot_job_attachments', 'external_job_id', 'text', 'NO'],
    ['r1_bot_job_attachments', 'job_label', 'text', ''], ['r1_bot_job_attachments', 'attached_by', 'uuid', ''],
    ['r1_bot_job_attachments', 'attached_at', 'timestamp with time zone', ''],
    ['r1_bot_job_attachments', 'detached_at', 'timestamp with time zone', 'YES'],
    ['r1_bot_job_attachments', 'detached_by', 'uuid', 'YES'],
    ['r1_round_preparations', 'id', 'uuid', 'NO'], ['r1_round_preparations', 'round_id', 'uuid', 'NO'],
    ['r1_round_preparations', 'bot_version_id', 'uuid', 'NO'], ['r1_round_preparations', 'status', 'text', 'NO'],
    ['r1_round_preparations', 'questions', 'jsonb', ''], ['r1_round_preparations', 'topic_failures', 'jsonb', ''],
    ['r1_round_preparations', 'reason', 'text', ''], ['r1_round_preparations', 'model', 'text', ''],
    ['r1_structured_runs', 'session_id', 'uuid', 'NO'], ['r1_structured_runs', 'round_id', 'uuid', 'NO'],
    ['r1_structured_runs', 'bot_version_id', 'uuid', 'NO'], ['r1_structured_runs', 'seq', '', 'NO'],
    ['r1_structured_runs', 'final', 'boolean', 'NO'], ['r1_structured_runs', 'ledger', 'jsonb', 'NO'],
    ['interview_rounds', 'r1_bot_id', 'uuid', 'YES'], ['interview_rounds', 'r1_bot_version_id', 'uuid', 'YES'],
    ['interview_rounds', 'r1_bot_resolved_at', 'timestamp with time zone', 'YES'],
    ['interview_rounds', 'r1_bot_tie_source', 'text', 'YES'],
    ['interview_round_attempts', 'r1_start_returned_at', 'timestamp with time zone', 'YES']];
  i integer; v_type text; v_null text;
begin
  for i in 1 .. array_length(spec, 1) loop
    select c.data_type, c.is_nullable into v_type, v_null from information_schema.columns c
     where c.table_schema = 'screening_v2' and c.table_name = spec[i][1] and c.column_name = spec[i][2];
    perform _r1s1.ok('S1 column ' || spec[i][1] || '.' || spec[i][2] || ' ' || coalesce(nullif(spec[i][3], ''), '(any type)')
                     || coalesce(' nullable=' || nullif(spec[i][4], ''), ''),
      v_type is not null and (spec[i][3] = '' or v_type = spec[i][3]) and (spec[i][4] = '' or v_null = spec[i][4]),
      coalesce(v_type, 'missing') || ' nullable=' || coalesce(v_null, '?'));
  end loop;
  perform _r1s1.ok('S1 r1_structured_runs.session_id is its primary key',
    exists (select 1 from pg_constraint k where k.conrelid = 'screening_v2.r1_structured_runs'::regclass and k.contype = 'p'
             and k.conkey = array[(select attnum from pg_attribute where attrelid = 'screening_v2.r1_structured_runs'::regclass and attname = 'session_id')]));
end;
$$;

-- Foreign keys: target table and delete rule ('restrict' accepts RESTRICT or NO ACTION).
do $$
declare
  fk text[][] := array[
    ['r1_bot_versions', 'bot_id', 'r1_bots', 'restrict'],
    ['r1_bots', 'latest_version_id', 'r1_bot_versions', 'restrict'],
    ['r1_bot_job_attachments', 'bot_id', 'r1_bots', 'restrict'],
    ['r1_round_preparations', 'round_id', 'interview_rounds', 'cascade'],
    ['r1_round_preparations', 'bot_version_id', 'r1_bot_versions', 'restrict'],
    ['r1_structured_runs', 'session_id', 'call_sessions', 'cascade'],
    ['r1_structured_runs', 'round_id', 'interview_rounds', 'cascade'],
    ['r1_structured_runs', 'bot_version_id', 'r1_bot_versions', 'restrict'],
    ['interview_rounds', 'r1_bot_id', 'r1_bots', 'restrict'],
    ['interview_rounds', 'r1_bot_version_id', 'r1_bot_versions', 'restrict']];
  i integer; v_del "char";
begin
  for i in 1 .. array_length(fk, 1) loop
    select k.confdeltype into v_del from pg_constraint k
     where k.contype = 'f' and k.conrelid = ('screening_v2.' || fk[i][1])::regclass
       and k.confrelid = ('screening_v2.' || fk[i][3])::regclass
       and k.conkey = array[(select a.attnum from pg_attribute a where a.attrelid = ('screening_v2.' || fk[i][1])::regclass and a.attname = fk[i][2])];
    perform _r1s1.ok('S1 FK ' || fk[i][1] || '.' || fk[i][2] || ' -> ' || fk[i][3] || ' on delete ' || fk[i][4],
      v_del is not null and case fk[i][4] when 'cascade' then v_del = 'c' else v_del in ('r', 'a') end,
      coalesce(v_del::text, 'no such foreign key'));
  end loop;
end;
$$;

-- RLS on, no policy, closed to the browser roles (catalog and behaviour), readable by service_role.
do $$
declare tbl text; who text;
begin
  foreach tbl in array array['r1_bots', 'r1_bot_versions', 'r1_bot_job_attachments', 'r1_round_preparations', 'r1_structured_runs'] loop
    perform _r1s1.ok('S1 ' || tbl || ' has RLS enabled and no policy',
      (select c.relrowsecurity from pg_class c where c.oid = ('screening_v2.' || tbl)::regclass)
      and not exists (select 1 from pg_policies p where p.schemaname = 'screening_v2' and p.tablename = tbl));
    perform _r1s1.ok('S1 ' || tbl || ' is closed to anon, authenticated and PUBLIC',
      not has_table_privilege('anon', 'screening_v2.' || tbl, 'select,insert,update,delete,truncate,references,trigger')
      and not has_table_privilege('authenticated', 'screening_v2.' || tbl, 'select,insert,update,delete,truncate,references,trigger')
      and not exists (select 1 from information_schema.role_table_grants g
                       where g.table_schema = 'screening_v2' and g.table_name = tbl and g.grantee in ('PUBLIC', 'anon', 'authenticated')));
    perform _r1s1.ok('S1 service_role can read ' || tbl, has_table_privilege('service_role', 'screening_v2.' || tbl, 'select'));
    foreach who in array array['anon', 'authenticated'] loop
      perform _r1s1.raises_as(who, 'S1 select from ' || tbl, format('select count(*) from screening_v2.%I', tbl), '42501');
      perform _r1s1.raises_as(who, 'S1 delete from ' || tbl, format('delete from screening_v2.%I', tbl), '42501');
    end loop;
  end loop;
  -- R6: column-level UPDATE for the fields the builder API saves; status, the latest version and
  -- the archived fields change only inside the functions.
  perform _r1s1.ok('S1 service_role has no table-wide UPDATE on r1_bots',
    not has_table_privilege('service_role', 'screening_v2.r1_bots', 'update'));
  perform _r1s1.ok('S1 service_role may UPDATE exactly the draft fields of r1_bots',
    (select bool_and(has_column_privilege('service_role', 'screening_v2.r1_bots', c, 'update'))
       from unnest(array['name', 'role_name', 'job_description', 'candidate_facts', 'max_minutes', 'draft_script',
                         'draft_scorecard', 'draft_revision', 'draft_valid', 'updated_at', 'updated_by']) c)
    and not (select bool_or(has_column_privilege('service_role', 'screening_v2.r1_bots', c, 'update'))
               from unnest(array['status', 'latest_version_id', 'archived_at', 'archived_by', 'owner_id', 'bot_type', 'id']) c));
  perform _r1s1.accepts_as('service_role', 'S1 the API can autosave a draft (update draft_script, draft_revision, updated_at)',
    format('update screening_v2.r1_bots set draft_script = %L::jsonb, draft_revision = draft_revision + 1, updated_at = now() where id = %L',
           '{}', _r1s1.id(30, 0)));
  perform _r1s1.raises_as('service_role', 'S1 the API cannot set a bot live directly (status)',
    format('update screening_v2.r1_bots set status = %L where id = %L', 'live', _r1s1.id(30, 0)), '42501');
  perform _r1s1.raises_as('service_role', 'S1 the API cannot point a bot at a version directly (latest_version_id)',
    format('update screening_v2.r1_bots set latest_version_id = null where id = %L', _r1s1.id(30, 0)), '42501');
  perform _r1s1.raises_as('service_role', 'S1 the API cannot archive a bot directly (archived_at)',
    format('update screening_v2.r1_bots set archived_at = now() where id = %L', _r1s1.id(30, 0)), '42501');
end;
$$;

-- Functions: definer, search_path pinned, no other SET, service_role only, parameter names.
do $$
declare
  f text; v regprocedure;
  args jsonb := jsonb_build_object(
    'r1_bot_publish', '["p_bot_id","p_expected_revision","p_content_sha","p_scorecard_sha","p_spoken","p_go_live","p_actor"]'::jsonb,
    'r1_bot_attach_job', '["p_bot_id","p_external_job_id","p_job_label","p_replace","p_actor"]'::jsonb,
    'r1_bot_detach_job', '["p_external_job_id","p_keep_booked","p_actor","p_expected_bot_id"]'::jsonb,
    'r1_bot_booked_count', '["p_external_job_id"]'::jsonb,
    'r1_send_round_with_bot', '["p_candidate_id","p_role_id","p_created_by","p_link_token_digest","p_candidate_status_at_send","p_expires_at","p_bot_id","p_now"]'::jsonb,
    'r1_structured_bot_for_round', '["p_round_id"]'::jsonb,
    'r1_structured_pin_round', '["p_round_id","p_bot_id","p_now"]'::jsonb,
    'r1_structured_return_start', '["p_session_id"]'::jsonb,
    'r1_structured_sweep_rounds', '["p_limit"]'::jsonb,
    'r1_structured_tie_rounds', '["p_round_ids"]'::jsonb,
    'r1_structured_record_run', '["p_session_id","p_seq","p_final","p_ledger"]'::jsonb);
begin
  foreach f in array array['r1_bot_publish', 'r1_bot_set_status', 'r1_bot_archive', 'r1_bot_attach_job',
    'r1_bot_detach_job', 'r1_bot_booked_count', 'r1_send_round_with_bot', 'r1_structured_bot_for_round',
    'r1_structured_pin_round', 'r1_structured_return_start', 'r1_structured_sweep_rounds',
    'r1_structured_tie_rounds', 'r1_structured_record_run'] loop
    v := _r1s1.fn(f);
    perform _r1s1.ok('S1 ' || f || ' is security definer with search_path pg_catalog, screening_v2 and no other SET',
      (select p.prosecdef and p.proconfig = array['search_path=pg_catalog, screening_v2'] from pg_proc p where p.oid = v),
      (select coalesce(p.proconfig::text, 'no SET') from pg_proc p where p.oid = v));
    perform _r1s1.ok('S1 ' || f || ' is executable by service_role only',
      has_function_privilege('service_role', v, 'execute')
      and not has_function_privilege('anon', v, 'execute')
      and not has_function_privilege('authenticated', v, 'execute')
      and not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = v and a.grantee = 0 and a.privilege_type = 'EXECUTE'));
    if args ? f then
      perform _r1s1.ok('S1 ' || f || ' takes the parameters of design 2.6, in order',
        _r1s1.in_args(v) = array(select jsonb_array_elements_text(args->f)), _r1s1.in_args(v)::text);
    end if;
  end loop;
  perform _r1s1.ok('S1 r1_bot_set_status and r1_bot_archive take p_bot_id first and p_actor last',
    (_r1s1.in_args(_r1s1.fn('r1_bot_set_status')))[1] = 'p_bot_id'
    and (_r1s1.in_args(_r1s1.fn('r1_bot_set_status')))[cardinality(_r1s1.in_args(_r1s1.fn('r1_bot_set_status')))] = 'p_actor'
    and cardinality(_r1s1.in_args(_r1s1.fn('r1_bot_set_status'))) = 3
    and _r1s1.in_args(_r1s1.fn('r1_bot_archive')) = array['p_bot_id', 'p_actor'],
    _r1s1.in_args(_r1s1.fn('r1_bot_set_status'))::text || ' / ' || _r1s1.in_args(_r1s1.fn('r1_bot_archive'))::text);
  -- R5.3: internal helpers (no API role calls them) need no service_role grant, but are closed.
  perform _r1s1.ok('S1 no r1_bot_* / r1_structured_* function is executable by anon, authenticated or PUBLIC',
    not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                 where n.nspname = 'screening_v2' and (p.proname like 'r1\_bot\_%' or p.proname like 'r1\_structured\_%')
                   and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
                        or exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                    where a.grantee = 0 and a.privilege_type = 'EXECUTE'))),
    (select string_agg(p.proname, ', ') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'screening_v2' and (p.proname like 'r1\_bot\_%' or p.proname like 'r1\_structured\_%')
        and has_function_privilege('authenticated', p.oid, 'execute')));
  perform _r1s1.ok('S1 r1_structured_bot_for_round is stable (read only: no row lock, no write possible)',
    (select p.provolatile = 's' from pg_proc p where p.oid = _r1s1.fn('r1_structured_bot_for_round')));
  perform _r1s1.ok('S1 r1_send_round keeps its 0147 grants (not re-declared for anyone else)',
    has_function_privilege('service_role', 'screening_v2.r1_send_round(uuid,uuid,uuid,text,text,timestamptz,timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'screening_v2.r1_send_round(uuid,uuid,uuid,text,text,timestamptz,timestamptz)', 'execute'));
end;
$$;

-- Triggers, CHECK names, indexes.
do $$
begin
  perform _r1s1.ok('S1 trg_r1_bot_versions_immutable is enabled on r1_bot_versions, before update and delete',
    exists (select 1 from pg_trigger t where t.tgname = 'trg_r1_bot_versions_immutable'
             and t.tgrelid = 'screening_v2.r1_bot_versions'::regclass and t.tgenabled = 'O'
             and (t.tgtype & 2) = 2 and (t.tgtype & 16) = 16 and (t.tgtype & 8) = 8));
  perform _r1s1.ok('S1 trg_interview_rounds_bot_pin_locked is enabled on interview_rounds, before update',
    exists (select 1 from pg_trigger t where t.tgname = 'trg_interview_rounds_bot_pin_locked'
             and t.tgrelid = 'screening_v2.interview_rounds'::regclass and t.tgenabled = 'O'
             and (t.tgtype & 2) = 2 and (t.tgtype & 16) = 16));
  perform _r1s1.ok('S1 chk_interview_rounds_bot_pin exists and is validated',
    exists (select 1 from pg_constraint k where k.conrelid = 'screening_v2.interview_rounds'::regclass
             and k.conname = 'chk_interview_rounds_bot_pin' and k.contype = 'c' and k.convalidated));
  perform _r1s1.ok('S1 every CHECK added to interview_rounds and interview_round_attempts is validated',
    not exists (select 1 from pg_constraint k where k.conrelid in ('screening_v2.interview_rounds'::regclass,
                  'screening_v2.interview_round_attempts'::regclass) and k.contype = 'c' and not k.convalidated));
  perform _r1s1.ok('S1 r1_bot_versions has a plain, NOT unique, index on (bot_id, content_sha)',
    exists (select 1 from pg_index i where i.indrelid = 'screening_v2.r1_bot_versions'::regclass and not i.indisunique
             and pg_get_indexdef(i.indexrelid) ~ '\(bot_id, content_sha\)')
    and not exists (select 1 from pg_index i where i.indrelid = 'screening_v2.r1_bot_versions'::regclass and i.indisunique
             and pg_get_indexdef(i.indexrelid) ~ 'content_sha'));
  perform _r1s1.ok('S1 one live attachment per job: a unique partial index on (provider, external_job_id) where detached_at is null',
    exists (select 1 from pg_index i where i.indrelid = 'screening_v2.r1_bot_job_attachments'::regclass and i.indisunique
             and pg_get_indexdef(i.indexrelid) ~ '\(provider, external_job_id\)'
             and pg_get_indexdef(i.indexrelid) ~* 'where \(?detached_at is null'));
end;
$$;

-- Defaults of design 2.2.
do $$
declare b screening_v2.r1_bots%rowtype;
begin
  insert into screening_v2.r1_bots (id, name, owner_id, draft_script, draft_scorecard, created_at, updated_at)
  values (_r1s1.id(30, 900), 'S1 defaults bot', _r1s1.usr(), _r1s1.script('d'), _r1s1.scorecard(), now(), now());
  select * into b from screening_v2.r1_bots where id = _r1s1.id(30, 900);
  perform _r1s1.ok('S1 r1_bots defaults: structured, draft, 30 minutes, empty texts, revision 1, draft not valid, no version',
    b.bot_type = 'structured' and b.status = 'draft' and b.max_minutes = 30 and b.role_name = ''
    and b.job_description = '' and b.candidate_facts = '' and b.draft_revision = 1 and b.draft_valid = false
    and b.latest_version_id is null and b.archived_at is null, row_to_json(b)::text);
end;
$$;

-- =============================================================================================
-- S2. Table CHECKs and unique keys.
-- =============================================================================================
create function _r1s1.bot_sql(p_n integer, p_cols text, p_vals text) returns text language sql immutable as $$
  select format('insert into screening_v2.r1_bots (id, owner_id, draft_script, draft_scorecard, created_at, updated_at%s) '
                'values (%L, %L, _r1s1.script(''c''), _r1s1.scorecard(), now(), now()%s)',
                case when p_cols = '' then '' else ', ' || p_cols end, _r1s1.id(30, p_n), _r1s1.usr(),
                case when p_vals = '' then '' else ', ' || p_vals end)
$$;
do $$
begin
  perform _r1s1.raises('S2 r1_bots.name of only spaces', _r1s1.bot_sql(901, 'name', $q$'   '$q$), '23514');
  perform _r1s1.raises('S2 r1_bots.name of 81 characters', _r1s1.bot_sql(902, 'name', $q$repeat('a', 81)$q$), '23514');
  perform _r1s1.accepts('S2 r1_bots.name of 80 characters with spaces around', _r1s1.bot_sql(903, 'name', $q$'  ' || repeat('b', 80) || '  '$q$));
  perform _r1s1.accepts('S2 r1_bots "Sales Bot"', _r1s1.bot_sql(904, 'name', $q$'Sales Bot'$q$));
  perform _r1s1.raises('S2 r1_bots name unique by lower(btrim()) among non-archived bots',
    _r1s1.bot_sql(905, 'name', $q$'  sales bot '$q$), '23505');
  perform _r1s1.accepts('S2 an archived bot frees its name', _r1s1.bot_sql(906, 'name, status, archived_at, archived_by',
    format($q$'sales bot', 'archived', now(), %L$q$, _r1s1.usr())));
  perform _r1s1.raises('S2 r1_bots.bot_type outside (structured)', _r1s1.bot_sql(907, 'name, bot_type', $q$'S2 b907', 'roleplay'$q$), '23514');
  perform _r1s1.raises('S2 r1_bots.status outside (draft, live, archived)', _r1s1.bot_sql(908, 'name, status', $q$'S2 b908', 'paused'$q$), '23514');
  perform _r1s1.raises('S2 r1_bots.max_minutes 9', _r1s1.bot_sql(909, 'name, max_minutes', $q$'S2 b909', 9$q$), '23514');
  perform _r1s1.raises('S2 r1_bots.max_minutes 61', _r1s1.bot_sql(910, 'name, max_minutes', $q$'S2 b910', 61$q$), '23514');
  perform _r1s1.accepts('S2 r1_bots.max_minutes 10 (lower edge)', _r1s1.bot_sql(911, 'name, max_minutes', $q$'S2 b911', 10$q$));
  perform _r1s1.accepts('S2 r1_bots.max_minutes 60 (room for release 2 in the table; publish keeps 30)',
    _r1s1.bot_sql(912, 'name, max_minutes', $q$'S2 b912', 60$q$));
  perform _r1s1.raises('S2 r1_bots.role_name of 121 characters', _r1s1.bot_sql(913, 'name, role_name', $q$'S2 b913', repeat('r', 121)$q$), '23514');
  perform _r1s1.raises('S2 r1_bots.job_description of 6001 characters', _r1s1.bot_sql(914, 'name, job_description', $q$'S2 b914', repeat('j', 6001)$q$), '23514');
  perform _r1s1.raises('S2 r1_bots.candidate_facts of 2001 characters', _r1s1.bot_sql(915, 'name, candidate_facts', $q$'S2 b915', repeat('f', 2001)$q$), '23514');
  perform _r1s1.raises('S2 r1_bots.draft_revision 0', _r1s1.bot_sql(916, 'name, draft_revision', $q$'S2 b916', 0$q$), '23514');
  perform _r1s1.raises('S2 r1_bots archived without archived_at',
    _r1s1.bot_sql(917, 'name, status', $q$'S2 b917', 'archived'$q$), '23514');
  perform _r1s1.raises('S2 r1_bots archived_at on a draft bot',
    _r1s1.bot_sql(918, 'name, status, archived_at', $q$'S2 b918', 'draft', now()$q$), '23514');
  perform _r1s1.raises('S2 r1_bots live without a latest version',
    _r1s1.bot_sql(919, 'name, status', $q$'S2 b919', 'live'$q$), '23514');
  perform _r1s1.raises('S2 r1_bots.draft_script must be an object',
    format('insert into screening_v2.r1_bots (id, name, owner_id, draft_script, draft_scorecard, created_at, updated_at) values (%L, %L, %L, %L::jsonb, _r1s1.scorecard(), now(), now())',
           _r1s1.id(30, 920), 'S2 b920', _r1s1.usr(), '[]'), '23514');
  perform _r1s1.raises('S2 r1_bots.draft_script over 262144 bytes',
    format($q$insert into screening_v2.r1_bots (id, name, owner_id, draft_script, draft_scorecard, created_at, updated_at) values (%L, %L, %L, jsonb_build_object('pad', repeat('x', 300000)), _r1s1.scorecard(), now(), now())$q$,
           _r1s1.id(30, 921), 'S2 b921', _r1s1.usr()), '23514');
  perform _r1s1.raises('S2 r1_bots.draft_scorecard must be an object',
    format('insert into screening_v2.r1_bots (id, name, owner_id, draft_script, draft_scorecard, created_at, updated_at) values (%L, %L, %L, _r1s1.script(''c''), %L::jsonb, now(), now())',
           _r1s1.id(30, 922), 'S2 b922', _r1s1.usr(), '"x"'), '23514');
  perform _r1s1.raises('S2 r1_bots.draft_scorecard over 32768 bytes',
    format($q$insert into screening_v2.r1_bots (id, name, owner_id, draft_script, draft_scorecard, created_at, updated_at) values (%L, %L, %L, _r1s1.script('c'), jsonb_build_object('pad', repeat('x', 40000)), now(), now())$q$,
           _r1s1.id(30, 923), 'S2 b923', _r1s1.usr()), '23514');
end;
$$;

-- Version rows written directly (the API's sha format, unique version per bot, sizes).
create function _r1s1.version_sql(p_n integer, p_bot uuid, p_version integer, p_overrides jsonb default '{}')
returns text language sql immutable as $$
  select format('insert into screening_v2.r1_bot_versions (id, bot_id, version, schema_version, script, scorecard, spoken, content_sha, scorecard_sha) '
                'values (%L, %L, %s, %s, %s, %s, %s, %L, %L)',
                _r1s1.id(50, p_n), p_bot, p_version,
                coalesce(p_overrides->>'schema_version', '1'),
                coalesce(p_overrides->>'script', '_r1s1.script(''direct'')'),
                coalesce(p_overrides->>'scorecard', '_r1s1.scorecard()'),
                '''{"max_minutes": 30, "role_name": "Applied AI Engineer", "job_description": "", "candidate_facts": ""}''::jsonb',
                coalesce(p_overrides->>'content_sha', _r1s1.sha('direct-content')),
                coalesce(p_overrides->>'scorecard_sha', _r1s1.sha('direct-scorecard')))
$$;
do $$
declare v_bot uuid := _r1s1.bot(930, 'S2 version bot');
begin
  perform _r1s1.put('s2_bot', v_bot);
  perform _r1s1.accepts('S2 a version row with valid fields', _r1s1.version_sql(1, v_bot, 1));
  perform _r1s1.accepts('S2 a second version with the SAME content_sha (not unique, M7)', _r1s1.version_sql(2, v_bot, 2));
  perform _r1s1.raises('S2 (bot_id, version) is unique', _r1s1.version_sql(3, v_bot, 2), '23505');
  perform _r1s1.raises('S2 version 0', _r1s1.version_sql(4, v_bot, 0), '23514');
  perform _r1s1.raises('S2 schema_version 2', _r1s1.version_sql(5, v_bot, 5, '{"schema_version": "2"}'), '23514');
  perform _r1s1.raises('S2 content_sha upper case', _r1s1.version_sql(6, v_bot, 6, jsonb_build_object('content_sha', upper(_r1s1.sha('u')))), '23514');
  perform _r1s1.raises('S2 content_sha of 63 characters', _r1s1.version_sql(7, v_bot, 7, jsonb_build_object('content_sha', left(_r1s1.sha('s'), 63))), '23514');
  perform _r1s1.raises('S2 scorecard_sha not hex', _r1s1.version_sql(8, v_bot, 8, jsonb_build_object('scorecard_sha', repeat('g', 64))), '23514');
  perform _r1s1.raises('S2 version script must be an object', _r1s1.version_sql(9, v_bot, 9, '{"script": "''[]''::jsonb"}'), '23514');
  perform _r1s1.raises('S2 version script over 262144 bytes',
    _r1s1.version_sql(10, v_bot, 10, jsonb_build_object('script', 'jsonb_build_object(''pad'', repeat(''x'', 300000))')), '23514');
  perform _r1s1.raises('S2 version scorecard over 32768 bytes',
    _r1s1.version_sql(11, v_bot, 11, jsonb_build_object('scorecard', 'jsonb_build_object(''pad'', repeat(''x'', 40000))')), '23514');
  perform _r1s1.raises_any('S2 a bot with versions cannot be deleted (FK restrict)',
    format('delete from screening_v2.r1_bots where id = %L', v_bot), array['23001', '23503']);
end;
$$;

-- Attachments, preparations, runs, the round columns.
do $$
declare v_bot uuid := _r1s1.get('s2_bot'); v_round uuid; v_ver uuid := _r1s1.id(50, 1); v_sess uuid;
  att text := 'insert into screening_v2.r1_bot_job_attachments (bot_id, provider, external_job_id, job_label, attached_by, attached_at, detached_at, detached_by) values (%L, %L, %L, %L, %L, now(), %s, %s)';
begin
  perform _r1s1.raises('S2 attachment provider other than ashby',
    format(att, v_bot, 'greenhouse', 'r1s1-s2-a', 'x', _r1s1.usr(), 'null', 'null'), '23514');
  perform _r1s1.raises('S2 attachment external_job_id empty', format(att, v_bot, 'ashby', '', 'x', _r1s1.usr(), 'null', 'null'), '23514');
  perform _r1s1.raises('S2 attachment external_job_id of 257 characters',
    format(att, v_bot, 'ashby', repeat('j', 257), 'x', _r1s1.usr(), 'null', 'null'), '23514');
  perform _r1s1.raises('S2 attachment job_label of 121 characters',
    format(att, v_bot, 'ashby', 'r1s1-s2-b', repeat('l', 121), _r1s1.usr(), 'null', 'null'), '23514');
  perform _r1s1.raises('S2 attachment detached_at without detached_by',
    format(att, v_bot, 'ashby', 'r1s1-s2-c', 'x', _r1s1.usr(), 'now()', 'null'), '23514');
  perform _r1s1.raises('S2 attachment detached_by without detached_at',
    format(att, v_bot, 'ashby', 'r1s1-s2-c', 'x', _r1s1.usr(), 'null', quote_literal(_r1s1.usr())), '23514');
  perform _r1s1.accepts('S2 a detached attachment of a job', format(att, v_bot, 'ashby', 'r1s1-s2-d', 'x', _r1s1.usr(), 'now()', quote_literal(_r1s1.usr())));
  perform _r1s1.accepts('S2 a live attachment of the same job', format(att, v_bot, 'ashby', 'r1s1-s2-d', 'x', _r1s1.usr(), 'null', 'null'));
  perform _r1s1.raises('S2 a second live attachment of one job', format(att, v_bot, 'ashby', 'r1s1-s2-d', 'x', _r1s1.usr(), 'null', 'null'), '23505');

  v_round := _r1s1.round(950);
  perform _r1s1.raises('S2 preparation status outside the closed list',
    format($q$insert into screening_v2.r1_round_preparations (round_id, bot_version_id, status, questions, topic_failures) values (%L, %L, 'bogus', '[]', '[]')$q$, v_round, v_ver), '23514');
  perform _r1s1.accepts('S2 a ready preparation',
    format($q$insert into screening_v2.r1_round_preparations (round_id, bot_version_id, status, questions, topic_failures) values (%L, %L, 'ready', '[]', '[]')$q$, v_round, v_ver));
  perform _r1s1.raises('S2 one preparation per (round, version)',
    format($q$insert into screening_v2.r1_round_preparations (round_id, bot_version_id, status, questions, topic_failures) values (%L, %L, 'partial', '[]', '[]')$q$, v_round, v_ver), '23505');
  perform _r1s1.raises('S2 preparation questions over 32768 bytes',
    format($q$insert into screening_v2.r1_round_preparations (round_id, bot_version_id, status, questions, topic_failures) values (%L, %L, 'ready', jsonb_build_array(jsonb_build_object('topic_id', 't_aaaaaaaaa1', 'text', repeat('q', 40000))), '[]')$q$, v_round, _r1s1.id(50, 2)), '23514');

  v_sess := _r1s1.session(950, v_round, 'in_progress');
  perform _r1s1.raises('S2 run seq 0',
    format($q$insert into screening_v2.r1_structured_runs (session_id, round_id, bot_version_id, seq, final, ledger) values (%L, %L, %L, 0, false, '{}')$q$, v_sess, v_round, v_ver), '23514');
  perform _r1s1.raises('S2 run ledger must be an object',
    format($q$insert into screening_v2.r1_structured_runs (session_id, round_id, bot_version_id, seq, final, ledger) values (%L, %L, %L, 1, false, '[]')$q$, v_sess, v_round, v_ver), '23514');
  perform _r1s1.raises('S2 run ledger over 49152 bytes',
    format($q$insert into screening_v2.r1_structured_runs (session_id, round_id, bot_version_id, seq, final, ledger) values (%L, %L, %L, 1, false, jsonb_build_object('pad', repeat('x', 60000)))$q$, v_sess, v_round, v_ver), '23514');

  perform _r1s1.raises('S2 interview_rounds.r1_bot_tie_source outside (send, job)',
    format($q$insert into screening_v2.candidates (id, role_id, name) values (%L, %L, 'r1 s1 951');
              insert into screening_v2.interview_rounds (id, candidate_id, role_id, link_token_digest, expires_at, created_by, r1_bot_id, r1_bot_tie_source)
              values (%L, %L, %L, %L, '2099-01-01', %L, %L, 'dashboard')$q$,
           _r1s1.id(10, 951), _r1s1.role(), _r1s1.id(11, 951), _r1s1.id(10, 951), _r1s1.role(), _r1s1.sha('link-951'), _r1s1.usr(), v_bot), '23514');
  perform _r1s1.raises('S2 chk_interview_rounds_bot_pin: a version without resolved_at',
    format($q$insert into screening_v2.candidates (id, role_id, name) values (%L, %L, 'r1 s1 952');
              insert into screening_v2.interview_rounds (id, candidate_id, role_id, link_token_digest, expires_at, created_by, r1_bot_id, r1_bot_version_id)
              values (%L, %L, %L, %L, '2099-01-01', %L, %L, %L)$q$,
           _r1s1.id(10, 952), _r1s1.role(), _r1s1.id(11, 952), _r1s1.id(10, 952), _r1s1.role(), _r1s1.sha('link-952'), _r1s1.usr(), v_bot, v_ver), '23514');
  perform _r1s1.raises('S2 chk_interview_rounds_bot_pin: resolved_at without a version',
    format($q$insert into screening_v2.candidates (id, role_id, name) values (%L, %L, 'r1 s1 953');
              insert into screening_v2.interview_rounds (id, candidate_id, role_id, link_token_digest, expires_at, created_by, r1_bot_id, r1_bot_resolved_at)
              values (%L, %L, %L, %L, '2099-01-01', %L, %L, now())$q$,
           _r1s1.id(10, 953), _r1s1.role(), _r1s1.id(11, 953), _r1s1.id(10, 953), _r1s1.role(), _r1s1.sha('link-953'), _r1s1.usr(), v_bot), '23514');
  perform _r1s1.raises('S2 chk_interview_rounds_bot_pin: a pinned version without a bot',
    format($q$insert into screening_v2.candidates (id, role_id, name) values (%L, %L, 'r1 s1 954');
              insert into screening_v2.interview_rounds (id, candidate_id, role_id, link_token_digest, expires_at, created_by, r1_bot_version_id, r1_bot_resolved_at)
              values (%L, %L, %L, %L, '2099-01-01', %L, %L, now())$q$,
           _r1s1.id(10, 954), _r1s1.role(), _r1s1.id(11, 954), _r1s1.id(10, 954), _r1s1.role(), _r1s1.sha('link-954'), _r1s1.usr(), v_ver), '23514');
end;
$$;

-- =============================================================================================
-- S3. Version rows cannot be changed or deleted (even by the owner of the database).
-- =============================================================================================
do $$
declare v uuid := _r1s1.id(50, 1);
begin
  perform _r1s1.raises('S3 update of a version row', format('update screening_v2.r1_bot_versions set content_sha = %L where id = %L', _r1s1.sha('other'), v), 'P0001');
  perform _r1s1.raises('S3 update of a version''s script', format($q$update screening_v2.r1_bot_versions set script = '{}' where id = %L$q$, v), 'P0001');
  perform _r1s1.raises('S3 delete of a version row', format('delete from screening_v2.r1_bot_versions where id = %L', v), 'P0001');
  perform _r1s1.ok('S3 the version row is unchanged',
    (select content_sha = _r1s1.sha('direct-content') and script = _r1s1.script('direct') from screening_v2.r1_bot_versions where id = v));
end;
$$;

-- =============================================================================================
-- S4. r1_bot_publish.
-- =============================================================================================
do $$
declare
  p uuid := _r1s1.bot(1, 'S4 publish bot');
  res jsonb; v1 uuid; v2 uuid; v3 uuid; a0 integer; rev integer;
begin
  perform _r1s1.put('s4_p', p);
  select draft_revision into rev from screening_v2.r1_bots where id = p;
  res := screening_v2.r1_bot_publish(p_bot_id => p, p_expected_revision => rev + 1, p_content_sha => _r1s1.sha('content:A'),
    p_scorecard_sha => _r1s1.sha('scorecard:A'), p_spoken => _r1s1.spoken(p), p_go_live => true, p_actor => _r1s1.usr());
  perform _r1s1.ok('S4 a stale revision is refused with revision_conflict and writes nothing',
    _r1s1.code(res) = 'revision_conflict' and _r1s1.versions(p) = 0 and _r1s1.latest(p) is null and _r1s1.status(p) = 'draft', coalesce(res::text, 'null'));

  update screening_v2.r1_bots set draft_valid = false where id = p;
  res := _r1s1.publish(p, true, 'A');
  perform _r1s1.ok('S4 an invalid draft is refused with draft_invalid and writes nothing',
    _r1s1.code(res) = 'draft_invalid' and _r1s1.versions(p) = 0 and _r1s1.status(p) = 'draft', coalesce(res::text, 'null'));
  update screening_v2.r1_bots set draft_valid = true where id = p;

  begin
    res := screening_v2.r1_bot_publish(p_bot_id => p, p_expected_revision => rev, p_content_sha => 'ABC',
      p_scorecard_sha => _r1s1.sha('scorecard:A'), p_spoken => _r1s1.spoken(p), p_go_live => true, p_actor => _r1s1.usr());
  exception when others then res := jsonb_build_object('status', 'raised ' || sqlstate);
  end;
  perform _r1s1.ok('S4 a malformed content sha publishes nothing', _r1s1.versions(p) = 0 and _r1s1.status(p) = 'draft', coalesce(res::text, 'null'));

  a0 := _r1s1.audits('r1_bot');
  res := _r1s1.publish(p, false, 'A');
  select id into v1 from screening_v2.r1_bot_versions where bot_id = p and version = 1;
  perform _r1s1.ok('S4 first publish makes version 1 with the draft, the shas and the spoken settings, and points latest at it',
    _r1s1.versions(p) = 1 and v1 is not null and _r1s1.latest(p) = v1
    and (select content_sha = _r1s1.sha('content:A') and scorecard_sha = _r1s1.sha('scorecard:A')
                and script = (select draft_script from screening_v2.r1_bots where id = p)
                and scorecard = (select draft_scorecard from screening_v2.r1_bots where id = p)
                and spoken = _r1s1.spoken(p) and schema_version = 1
           from screening_v2.r1_bot_versions where id = v1), coalesce(res::text, 'null'));
  perform _r1s1.ok('S4 publishing without go-live leaves a draft bot a draft', _r1s1.status(p) = 'draft');
  perform _r1s1.ok('S4 publish writes an audit row (resource_update, resource r1_bot)', _r1s1.audits('r1_bot') > a0);

  res := _r1s1.publish(p, true, 'A');
  perform _r1s1.ok('S4 an identical publish makes no version; go-live still makes the bot live',
    _r1s1.versions(p) = 1 and _r1s1.latest(p) = v1 and _r1s1.status(p) = 'live', coalesce(res::text, 'null'));

  perform _r1s1.edit(p, 'B');
  res := _r1s1.publish(p, false, 'B');
  select id into v2 from screening_v2.r1_bot_versions where bot_id = p and version = 2;
  perform _r1s1.ok('S4 a changed publish makes version 2 and points latest at it',
    _r1s1.versions(p) = 2 and v2 is not null and _r1s1.latest(p) = v2
    and (select content_sha = _r1s1.sha('content:B') and script = _r1s1.script('B') from screening_v2.r1_bot_versions where id = v2),
    coalesce(res::text, 'null'));
  perform _r1s1.ok('S4 publishing changes of a live bot keeps it live', _r1s1.status(p) = 'live');

  -- "Copy into draft" of version 1, then publish: v3 with v1's sha (M7), not "no version".
  update screening_v2.r1_bots b set draft_script = v.script, draft_scorecard = v.scorecard, draft_revision = b.draft_revision + 1
    from screening_v2.r1_bot_versions v where v.id = v1 and b.id = p;
  res := _r1s1.publish(p, false, 'A');
  select id into v3 from screening_v2.r1_bot_versions where bot_id = p and version = 3;
  perform _r1s1.ok('S4 copy v1 into the draft and publish: version 3 with v1''s sha, latest is v3 (M7)',
    _r1s1.versions(p) = 3 and v3 is not null and _r1s1.latest(p) = v3
    and (select content_sha = _r1s1.sha('content:A') from screening_v2.r1_bot_versions where id = v3), coalesce(res::text, 'null'));
  res := _r1s1.publish(p, false, 'A');
  perform _r1s1.ok('S4 publishing v3''s content again makes no version', _r1s1.versions(p) = 3 and _r1s1.latest(p) = v3, coalesce(res::text, 'null'));
  perform _r1s1.ok('S4 version numbers are 1, 2, 3 and v1, v2 are untouched',
    (select array_agg(version order by version) from screening_v2.r1_bot_versions where bot_id = p) = array[1, 2, 3]
    and (select content_sha = _r1s1.sha('content:B') from screening_v2.r1_bot_versions where id = v2));
end;
$$;

-- The 10..30 minute rule of release 1, and archived bots.
do $$
declare b31 uuid; bspk uuid; b10 uuid; p uuid := _r1s1.get('s4_p'); res jsonb;
begin
  b31 := _r1s1.bot(2, 'S4 thirty-one minutes', 31);
  begin res := _r1s1.publish(b31, true, 'm31');
  exception when others then res := jsonb_build_object('status', 'raised ' || sqlstate); end;
  perform _r1s1.ok('S4 r1_bot_publish refuses a 31-minute bot (release 1 is 10..30) and writes nothing',
    _r1s1.versions(b31) = 0 and _r1s1.latest(b31) is null and _r1s1.status(b31) = 'draft', coalesce(res::text, 'null'));

  bspk := _r1s1.bot(3, 'S4 spoken thirty-one');
  begin res := _r1s1.publish(bspk, true, 'spk31', _r1s1.spoken(bspk) || '{"max_minutes": 31}');
  exception when others then res := jsonb_build_object('status', 'raised ' || sqlstate); end;
  -- R6: the stored spoken is the bot's own columns, or a differing p_spoken is refused.
  perform _r1s1.ok('S4 a p_spoken of 31 minutes never reaches a version: refused, or stored from the bot''s own 30',
    (_r1s1.versions(bspk) = 0 and _r1s1.status(bspk) = 'draft')
    or (_r1s1.versions(bspk) = 1 and (select spoken = _r1s1.spoken(bspk) and spoken->>'max_minutes' = '30'
                                        from screening_v2.r1_bot_versions where bot_id = bspk)), coalesce(res::text, 'null'));

  bspk := _r1s1.bot(6, 'S4 spoken role name differs');
  begin res := _r1s1.publish(bspk, true, 'spkrole', _r1s1.spoken(bspk) || '{"role_name": "Another role"}');
  exception when others then res := jsonb_build_object('status', 'raised ' || sqlstate); end;
  perform _r1s1.ok('S4 a p_spoken that differs from the bot''s columns: refused, or the bot''s own columns are stored (R6)',
    (_r1s1.versions(bspk) = 0)
    or (_r1s1.versions(bspk) = 1 and (select spoken = _r1s1.spoken(bspk) from screening_v2.r1_bot_versions where bot_id = bspk)),
    coalesce(res::text, 'null'));

  bspk := _r1s1.bot(7, 'S4 spoken fractional minutes');
  begin res := _r1s1.publish(bspk, true, 'spkfrac', _r1s1.spoken(bspk) || '{"max_minutes": 29.5}');
  exception when others then res := jsonb_build_object('status', 'raised ' || sqlstate); end;
  perform _r1s1.ok('S4 a non-integer max_minutes never reaches a version (R6)',
    not exists (select 1 from screening_v2.r1_bot_versions where bot_id = bspk
                 and not (jsonb_typeof(spoken->'max_minutes') = 'number' and spoken->>'max_minutes' ~ '^[0-9]+$'
                          and (spoken->>'max_minutes')::int between 10 and 30)), coalesce(res::text, 'null'));

  b10 := _r1s1.bot(4, 'S4 ten minutes', 10);
  res := _r1s1.publish(b10, true, 'm10');
  perform _r1s1.ok('S4 a 10-minute bot publishes and goes live',
    _r1s1.versions(b10) = 1 and _r1s1.status(b10) = 'live'
    and (select (spoken->>'max_minutes')::int = 10 from screening_v2.r1_bot_versions where bot_id = b10), coalesce(res::text, 'null'));

  res := screening_v2.r1_bot_set_status(b10, 'draft', _r1s1.usr());
  perform _r1s1.ok('S4 an unattached live bot can be taken offline; its version stays',
    _r1s1.status(b10) = 'draft' and _r1s1.latest(b10) is not null, coalesce(res::text, 'null'));

  res := screening_v2.r1_bot_archive(p, _r1s1.usr());
  perform _r1s1.ok('S4 an unattached bot can be archived (archived_at and archived_by stamped)',
    (select status = 'archived' and archived_at is not null and archived_by = _r1s1.usr() from screening_v2.r1_bots where id = p),
    coalesce(res::text, 'null'));
  perform _r1s1.edit(p, 'C');
  res := _r1s1.publish(p, true, 'C');
  perform _r1s1.ok('S4 publishing an archived bot is refused with archived and writes nothing',
    _r1s1.code(res) = 'archived' and _r1s1.versions(p) = 3 and _r1s1.status(p) = 'archived', coalesce(res::text, 'null'));
  perform _r1s1.accepts('S4 an archived bot''s name is free again', _r1s1.bot_sql(5, 'name', $q$'S4 PUBLISH BOT'$q$));
end;
$$;

-- =============================================================================================
-- S5. r1_bot_attach_job, ties, r1_bot_booked_count, status and archive refused while attached.
-- =============================================================================================
do $$
declare
  a uuid; b uuid; e uuid; c uuid; d uuid;
  ma1 uuid; mj2 uuid;
  r1 uuid; r2 uuid; r3 uuid; r4 uuid; r5 uuid; r6 uuid; r7 uuid; r8 uuid;
  res jsonb; n0 integer;
begin
  a := _r1s1.put('a', _r1s1.live_bot(10, 'S5 bot A'));
  b := _r1s1.put('b', _r1s1.live_bot(11, 'S5 bot B'));
  e := _r1s1.put('e', _r1s1.live_bot(12, 'S5 bot E'));
  c := _r1s1.put('c', _r1s1.bot(13, 'S5 draft bot C'));
  d := _r1s1.live_bot(14, 'S5 bot D');
  perform screening_v2.r1_bot_archive(d, _r1s1.usr());
  perform _r1s1.put('d', d);
  perform _r1s1.ok('setup: D is archived', _r1s1.status(d) = 'archived');

  ma1 := _r1s1.put('ma1', _r1s1.mapping_archived(_r1s1.job(1)));   -- the links' own (archived) mapping
  perform _r1s1.mapping_live(_r1s1.job(1));                           -- the job's live mapping, re-added
  mj2 := _r1s1.put('mj2', _r1s1.mapping_live(_r1s1.job(2)));
  perform _r1s1.mapping_archived(_r1s1.job(3));                       -- archived only
  perform _r1s1.mapping_live(_r1s1.job(11));
  update screening_v2.ashby_job_mappings set status = 'paused' where external_job_id = _r1s1.job(11) and archived_at is null;

  r1 := _r1s1.put('r1', _r1s1.round(101)); perform _r1s1.book(1101, r1, _r1s1.job(1), ma1);
  r2 := _r1s1.put('r2', _r1s1.round(102)); perform _r1s1.book(1102, r2, _r1s1.job(1), ma1);
  r3 := _r1s1.put('r3', _r1s1.round(103, 1)); perform _r1s1.book(1103, r3, _r1s1.job(1), ma1);
  r4 := _r1s1.put('r4', _r1s1.round(104)); perform _r1s1.book(1104, r4, _r1s1.job(2), mj2);
  r6 := _r1s1.put('r6', _r1s1.round(106));
  r7 := _r1s1.put('r7', _r1s1.round(107));
  perform _r1s1.book(1107, r7, _r1s1.job(1), ma1, now() - interval '2 hours', false);
  perform _r1s1.book(1117, r7, _r1s1.job(2), mj2, now() - interval '1 hour');
  r8 := _r1s1.put('r8', _r1s1.round(108));
  perform _r1s1.book(1108, r8, _r1s1.job(2), mj2, now() - interval '2 hours', false);
  perform _r1s1.book(1118, r8, _r1s1.job(1), ma1, now() - interval '1 hour');
  res := _r1s1.send(105, e);
  r5 := _r1s1.put('r5', _r1s1.round_of(105));
  perform _r1s1.ok('setup: R5 is send-tied to E', _r1s1.tie(r5) = _r1s1.tied(e, 'send'), coalesce(res::text, 'null'));

  -- Refusals: nothing attached, nothing tied.
  res := _r1s1.attach(_r1s1.id(30, 999), _r1s1.job(1));
  perform _r1s1.ok('S5 attach of an unknown bot: bot_not_found', _r1s1.code(res) = 'bot_not_found', coalesce(res::text, 'null'));
  res := _r1s1.attach(c, _r1s1.job(1));
  perform _r1s1.ok('S5 attach of a draft bot: bot_not_live', _r1s1.code(res) = 'bot_not_live', coalesce(res::text, 'null'));
  res := _r1s1.attach(d, _r1s1.job(1));
  perform _r1s1.ok('S5 attach of an archived bot: bot_archived', _r1s1.code(res) = 'bot_archived', coalesce(res::text, 'null'));
  res := _r1s1.attach(a, _r1s1.job(3));
  perform _r1s1.ok('S5 attach to a job with only an archived mapping: no_live_mapping', _r1s1.code(res) = 'no_live_mapping', coalesce(res::text, 'null'));
  res := _r1s1.attach(a, 'r1s1-job-unmapped');
  perform _r1s1.ok('S5 attach to a job with no mapping at all: no_live_mapping', _r1s1.code(res) = 'no_live_mapping', coalesce(res::text, 'null'));
  perform _r1s1.ok('S5 the refusals attached nothing and tied nothing',
    _r1s1.live_attachments(_r1s1.job(1)) = 0 and _r1s1.live_attachments(_r1s1.job(3)) = 0
    and _r1s1.tie(r1) = '-/-/unpinned' and _r1s1.tie(r8) = '-/-/unpinned');

  n0 := _r1s1.audits('r1_bot_job');
  res := _r1s1.attach(a, _r1s1.job(1));
  perform _r1s1.ok('S5 attach A to job 1 is accepted and makes one live attachment',
    _r1s1.live_attachments(_r1s1.job(1)) = 1 and _r1s1.attached_bot(_r1s1.job(1)) = a
    and (select attached_by = _r1s1.usr() and attached_at is not null from screening_v2.r1_bot_job_attachments
          where external_job_id = _r1s1.job(1) and detached_at is null), coalesce(res::text, 'null'));
  perform _r1s1.ok('S5 attach writes an audit row (resource r1_bot_job)', _r1s1.audits('r1_bot_job') > n0);
  perform _r1s1.ok('S5 attach ties the unstarted rounds whose newest booking is on the job, with source job (found through the archived mapping)',
    _r1s1.tie(r1) = _r1s1.tied(a, 'job') and _r1s1.tie(r2) = _r1s1.tied(a, 'job') and _r1s1.tie(r8) = _r1s1.tied(a, 'job'),
    _r1s1.tie(r1) || ' ' || _r1s1.tie(r2) || ' ' || _r1s1.tie(r8));
  perform _r1s1.ok('S5 attach ties no started round, no round of another job, no round without a booking, none whose newest booking is elsewhere',
    _r1s1.tie(r3) = '-/-/unpinned' and _r1s1.tie(r4) = '-/-/unpinned' and _r1s1.tie(r6) = '-/-/unpinned' and _r1s1.tie(r7) = '-/-/unpinned',
    _r1s1.tie(r3) || ' ' || _r1s1.tie(r4) || ' ' || _r1s1.tie(r6) || ' ' || _r1s1.tie(r7));
  perform _r1s1.ok('S5 attach leaves a send tie alone', _r1s1.tie(r5) = _r1s1.tied(e, 'send'), _r1s1.tie(r5));
  perform _r1s1.ok('S5 the tied count, when answered, is 3', not (res ? 'tied') or (res->>'tied')::int = 3, coalesce(res::text, 'null'));
  perform _r1s1.ok('S5 r1_bot_booked_count: 3 tied, unpinned, live rounds of job 1', _r1s1.booked(_r1s1.job(1)) = 3,
    coalesce(_r1s1.booked(_r1s1.job(1))::text, 'null'));

  res := _r1s1.pin(r8, a);
  perform _r1s1.ok('S5 R8 pins to A', _r1s1.tie(r8) = a::text || '/job/' || _r1s1.latest(a)::text, coalesce(res::text, 'null'));
  perform _r1s1.ok('S5 r1_bot_booked_count leaves the pinned round out: 2', _r1s1.booked(_r1s1.job(1)) = 2,
    coalesce(_r1s1.booked(_r1s1.job(1))::text, 'null'));
  -- R5 (send-tied to E) gets a booking on job 1 only now, after the counts.
  perform _r1s1.book(1105, r5, _r1s1.job(1), ma1);

  res := _r1s1.attach(a, _r1s1.job(1));
  perform _r1s1.ok('S5 attaching the same bot again: unchanged, still one live attachment',
    _r1s1.code(res) = 'unchanged' and _r1s1.live_attachments(_r1s1.job(1)) = 1
    and (select count(*) from screening_v2.r1_bot_job_attachments where external_job_id = _r1s1.job(1)) = 1, coalesce(res::text, 'null'));
  res := _r1s1.attach(b, _r1s1.job(1));
  perform _r1s1.ok('S5 another bot without replace: job_has_bot, nothing changes',
    _r1s1.code(res) = 'job_has_bot' and _r1s1.attached_bot(_r1s1.job(1)) = a and _r1s1.tie(r1) = _r1s1.tied(a, 'job'), coalesce(res::text, 'null'));

  res := _r1s1.attach(b, _r1s1.job(1), true);
  perform _r1s1.ok('S5 replace: B is the one live attachment and A''s is detached (stamped)',
    _r1s1.live_attachments(_r1s1.job(1)) = 1 and _r1s1.attached_bot(_r1s1.job(1)) = b
    and exists (select 1 from screening_v2.r1_bot_job_attachments where external_job_id = _r1s1.job(1) and bot_id = a
                 and detached_at is not null and detached_by = _r1s1.usr()), coalesce(res::text, 'null'));
  perform _r1s1.ok('S5 replace re-ties the job-tied unpinned rounds to B',
    _r1s1.tie(r1) = _r1s1.tied(b, 'job') and _r1s1.tie(r2) = _r1s1.tied(b, 'job'), _r1s1.tie(r1) || ' ' || _r1s1.tie(r2));
  perform _r1s1.ok('S5 replace never moves a pin or a send tie, and still ties no started round',
    _r1s1.tie(r8) = a::text || '/job/' || _r1s1.latest(a)::text and _r1s1.tie(r5) = _r1s1.tied(e, 'send') and _r1s1.tie(r3) = '-/-/unpinned',
    _r1s1.tie(r8) || ' ' || _r1s1.tie(r5) || ' ' || _r1s1.tie(r3));

  res := _r1s1.attach(b, _r1s1.job(11));
  perform _r1s1.ok('S5 a job whose non-archived mapping is paused can be attached', _r1s1.attached_bot(_r1s1.job(11)) = b, coalesce(res::text, 'null'));

  res := screening_v2.r1_bot_set_status(b, 'draft', _r1s1.usr());
  perform _r1s1.ok('S5 taking an attached bot offline: attached_to_jobs, still live',
    _r1s1.code(res) = 'attached_to_jobs' and _r1s1.status(b) = 'live', coalesce(res::text, 'null'));
  res := screening_v2.r1_bot_archive(b, _r1s1.usr());
  perform _r1s1.ok('S5 archiving an attached bot: attached_to_jobs, still live',
    _r1s1.code(res) = 'attached_to_jobs' and _r1s1.status(b) = 'live', coalesce(res::text, 'null'));
  res := screening_v2.r1_bot_set_status(a, 'draft', _r1s1.usr());
  perform _r1s1.ok('S5 A, no longer attached, can be taken offline, and its pinned round keeps its pin (m13)',
    _r1s1.status(a) = 'draft' and _r1s1.tie(r8) = a::text || '/job/' || _r1s1.latest(a)::text, coalesce(res::text, 'null'));
end;
$$;

-- =============================================================================================
-- S6. r1_bot_detach_job.
-- =============================================================================================
do $$
declare
  k uuid; l uuid; b uuid := _r1s1.get('b'); a uuid := _r1s1.get('a'); e uuid := _r1s1.get('e');
  mj5 uuid; mj12 uuid; k1 uuid; k2 uuid; l1 uuid; res jsonb; n0 integer;
  x uuid; y uuid; z uuid; mj17 uuid; mj18 uuid; q1 uuid; q2 uuid; q3 uuid; y1 uuid;
begin
  k := _r1s1.live_bot(20, 'S6 bot K');
  mj5 := _r1s1.mapping_live(_r1s1.job(5));
  k1 := _r1s1.round(201); perform _r1s1.book(1201, k1, _r1s1.job(5), mj5);
  k2 := _r1s1.round(202); perform _r1s1.book(1202, k2, _r1s1.job(5), mj5);
  perform _r1s1.attach(k, _r1s1.job(5));
  perform _r1s1.ok('setup: K1 and K2 are job-tied to K', _r1s1.tie(k1) = _r1s1.tied(k, 'job') and _r1s1.tie(k2) = _r1s1.tied(k, 'job'));
  n0 := _r1s1.audits('r1_bot_job');
  res := screening_v2.r1_bot_detach_job(p_external_job_id => _r1s1.job(5), p_keep_booked => true, p_actor => _r1s1.usr());
  perform _r1s1.ok('S6 detach keeping booked rounds: {detached:true, kept:2, untied:0}',
    (res->>'detached')::boolean and (res->>'kept')::int = 2 and (res->>'untied')::int = 0, coalesce(res::text, 'null'));
  perform _r1s1.ok('S6 ...the attachment is detached (stamped) and the rounds keep their tie',
    _r1s1.live_attachments(_r1s1.job(5)) = 0
    and exists (select 1 from screening_v2.r1_bot_job_attachments where external_job_id = _r1s1.job(5) and detached_at is not null and detached_by = _r1s1.usr())
    and _r1s1.tie(k1) = _r1s1.tied(k, 'job') and _r1s1.tie(k2) = _r1s1.tied(k, 'job'));
  perform _r1s1.ok('S6 detach writes an audit row (resource r1_bot_job)', _r1s1.audits('r1_bot_job') > n0);

  l := _r1s1.live_bot(21, 'S6 bot L');
  mj12 := _r1s1.mapping_live(_r1s1.job(12));
  l1 := _r1s1.round(211); perform _r1s1.book(1211, l1, _r1s1.job(12), mj12);
  perform _r1s1.attach(l, _r1s1.job(12));
  res := screening_v2.r1_bot_detach_job(p_external_job_id => _r1s1.job(12), p_actor => _r1s1.usr());
  perform _r1s1.ok('S6 detach keeps booked rounds by default (p_keep_booked omitted)',
    _r1s1.live_attachments(_r1s1.job(12)) = 0 and _r1s1.tie(l1) = _r1s1.tied(l, 'job'), coalesce(res::text, 'null'));

  -- Job 1 (S5): R1, R2 job-tied to B; R8 pinned to A; R5 send-tied to E with a booking on job 1.
  res := screening_v2.r1_bot_detach_job(p_external_job_id => _r1s1.job(1), p_keep_booked => false, p_actor => _r1s1.usr());
  perform _r1s1.ok('S6 detach giving booked rounds the mock call: detached, 2 untied',
    (res->>'detached')::boolean and (res->>'untied')::int = 2 and _r1s1.live_attachments(_r1s1.job(1)) = 0, coalesce(res::text, 'null'));
  perform _r1s1.ok('S6 ...the job ties are cleared (bot and source)',
    _r1s1.tie(_r1s1.get('r1')) = '-/-/unpinned' and _r1s1.tie(_r1s1.get('r2')) = '-/-/unpinned',
    _r1s1.tie(_r1s1.get('r1')) || ' ' || _r1s1.tie(_r1s1.get('r2')));
  perform _r1s1.ok('S6 ...never a send tie, never a pin',
    _r1s1.tie(_r1s1.get('r5')) = _r1s1.tied(e, 'send') and _r1s1.tie(_r1s1.get('r8')) = a::text || '/job/' || _r1s1.latest(a)::text,
    _r1s1.tie(_r1s1.get('r5')) || ' ' || _r1s1.tie(_r1s1.get('r8')));
  perform _r1s1.ok('S6 B is still attached to job 11 (detach is per job)', _r1s1.attached_bot(_r1s1.job(11)) = b);

  -- R6: attach with replace re-ties only rounds that are untied or tied to the replaced bot; a
  -- round an earlier detach-with-keep left on its bot stays there.
  x := _r1s1.live_bot(22, 'S6 bot X'); y := _r1s1.live_bot(23, 'S6 bot Y'); z := _r1s1.live_bot(24, 'S6 bot Z');
  mj17 := _r1s1.mapping_live(_r1s1.job(17));
  q1 := _r1s1.round(221); perform _r1s1.book(1221, q1, _r1s1.job(17), mj17);
  perform _r1s1.attach(x, _r1s1.job(17));
  perform screening_v2.r1_bot_detach_job(p_external_job_id => _r1s1.job(17), p_keep_booked => true, p_actor => _r1s1.usr());
  perform _r1s1.ok('setup: Q1 is kept on X after the detach', _r1s1.tie(q1) = _r1s1.tied(x, 'job'), _r1s1.tie(q1));
  q3 := _r1s1.round(223); perform _r1s1.book(1223, q3, _r1s1.job(17), mj17);
  perform _r1s1.attach(y, _r1s1.job(17));
  perform _r1s1.ok('S6 a plain attach ties the untied round and leaves the round kept on X alone',
    _r1s1.tie(q3) = _r1s1.tied(y, 'job') and _r1s1.tie(q1) = _r1s1.tied(x, 'job'), _r1s1.tie(q3) || ' ' || _r1s1.tie(q1));
  q2 := _r1s1.round(222); perform _r1s1.book(1222, q2, _r1s1.job(17), mj17);
  res := _r1s1.attach(z, _r1s1.job(17), true);
  perform _r1s1.ok('S6 replace re-ties the untied round and the replaced bot''s round to Z',
    _r1s1.attached_bot(_r1s1.job(17)) = z and _r1s1.tie(q2) = _r1s1.tied(z, 'job') and _r1s1.tie(q3) = _r1s1.tied(z, 'job'),
    coalesce(res::text, 'null') || ' ' || _r1s1.tie(q2) || ' ' || _r1s1.tie(q3));
  perform _r1s1.ok('S6 replace leaves a round kept on its bot by an earlier detach (R6)', _r1s1.tie(q1) = _r1s1.tied(x, 'job'), _r1s1.tie(q1));

  -- R6: p_expected_bot_id.
  mj18 := _r1s1.mapping_live(_r1s1.job(18));
  y1 := _r1s1.round(231); perform _r1s1.book(1231, y1, _r1s1.job(18), mj18);
  perform _r1s1.attach(x, _r1s1.job(18));
  res := screening_v2.r1_bot_detach_job(p_external_job_id => _r1s1.job(18), p_keep_booked => false, p_actor => _r1s1.usr(), p_expected_bot_id => y);
  perform _r1s1.ok('S6 detach naming another bot than the attached one: bot_mismatch, nothing changes',
    _r1s1.code(res) = 'bot_mismatch' and _r1s1.attached_bot(_r1s1.job(18)) = x and _r1s1.tie(y1) = _r1s1.tied(x, 'job'),
    coalesce(res::text, 'null'));
  res := screening_v2.r1_bot_detach_job(p_external_job_id => _r1s1.job(18), p_keep_booked => false, p_actor => _r1s1.usr(), p_expected_bot_id => x);
  perform _r1s1.ok('S6 detach naming the attached bot detaches as usual',
    (res->>'detached')::boolean and _r1s1.live_attachments(_r1s1.job(18)) = 0 and _r1s1.tie(y1) = '-/-/unpinned', coalesce(res::text, 'null'));
end;
$$;

-- =============================================================================================
-- S7. r1_send_round_with_bot.
-- =============================================================================================
do $$
declare sb uuid; res jsonb; r uuid; existing uuid;
begin
  sb := _r1s1.live_bot(30, 'S7 send bot');
  res := _r1s1.send(301, _r1s1.get('c'));
  perform _r1s1.ok('S7 a send with a draft bot is refused and creates no round',
    coalesce(_r1s1.code(res), '') <> 'ok' and _r1s1.rounds_of(301) = 0, coalesce(res::text, 'null'));
  res := _r1s1.send(302, _r1s1.get('d'));
  perform _r1s1.ok('S7 a send with an archived bot is refused and creates no round',
    coalesce(_r1s1.code(res), '') <> 'ok' and _r1s1.rounds_of(302) = 0, coalesce(res::text, 'null'));
  res := _r1s1.send(303, _r1s1.id(30, 998));
  perform _r1s1.ok('S7 a send with an unknown bot is refused and creates no round',
    coalesce(_r1s1.code(res), '') <> 'ok' and _r1s1.rounds_of(303) = 0, coalesce(res::text, 'null'));

  res := _r1s1.send(304, sb);
  r := _r1s1.round_of(304);
  perform _r1s1.ok('S7 a send with a live bot makes the round and ties it with source send, unpinned',
    _r1s1.code(res) = 'ok' and r is not null and _r1s1.tie(r) = _r1s1.tied(sb, 'send')
    and (select r1_bot_resolved_at is null from screening_v2.interview_rounds where id = r), coalesce(res::text, 'null'));
  perform _r1s1.ok('S7 the answer names the new round when it carries an id', not (res ? 'id') or (res->>'id')::uuid = r, coalesce(res::text, 'null'));

  existing := _r1s1.round(305);
  res := _r1s1.send(305, sb);
  perform _r1s1.ok('S7 r1_send_round''s own refusal (round_active) is passed on and ties no round',
    _r1s1.code(res) = 'round_active' and _r1s1.rounds_of(305) = 1 and _r1s1.tie(existing) = '-/-/unpinned', coalesce(res::text, 'null'));

  update screening_v2.r1_settings set paused = true where singleton;
  res := _r1s1.send(306, sb);
  perform _r1s1.ok('S7 while R1 is paused the send is refused (paused) and nothing is written',
    _r1s1.code(res) = 'paused' and _r1s1.rounds_of(306) = 0, coalesce(res::text, 'null'));
  update screening_v2.r1_settings set paused = false where singleton;
end;
$$;

-- =============================================================================================
-- S8. r1_structured_bot_for_round.
-- =============================================================================================
do $$
declare
  f uuid; g uuid; m8a uuid; m9 uuid; m10 uuid;
  v1 uuid; v2 uuid; v3 uuid; v4 uuid; v5 uuid; v6 uuid; adv integer; res jsonb;
begin
  f := _r1s1.live_bot(40, 'S8 bot F');
  g := _r1s1.live_bot(41, 'S8 bot G');
  m8a := _r1s1.mapping_archived(_r1s1.job(8));
  perform _r1s1.mapping_live(_r1s1.job(8));
  m9 := _r1s1.mapping_live(_r1s1.job(9));
  m10 := _r1s1.mapping_live(_r1s1.job(10));
  -- Attachments written directly, so no attach advisory lock is held for these jobs and the
  -- lock check below can see any lock the read takes.
  insert into screening_v2.r1_bot_job_attachments (bot_id, provider, external_job_id, job_label, attached_by, attached_at)
  values (f, 'ashby', _r1s1.job(8), 'S8 job 8', _r1s1.usr(), now()), (g, 'ashby', _r1s1.job(9), 'S8 job 9', _r1s1.usr(), now());

  v1 := _r1s1.round(401); perform _r1s1.book(1401, v1, _r1s1.job(8), m8a);
  v2 := _r1s1.round(402);
  perform _r1s1.book(1402, v2, _r1s1.job(9), m9, now() - interval '2 hours', false);
  perform _r1s1.book(1412, v2, _r1s1.job(8), m8a, now() - interval '1 hour');
  v3 := _r1s1.round(403);
  perform _r1s1.book(1403, v3, _r1s1.job(8), m8a, now() - interval '2 hours', false);
  perform _r1s1.book(1413, v3, _r1s1.job(9), m9, now() - interval '1 hour');
  v4 := _r1s1.round(404);
  perform _r1s1.send(405, g); v5 := _r1s1.round_of(405); perform _r1s1.book(1405, v5, _r1s1.job(8), m8a);
  v6 := _r1s1.round(406); perform _r1s1.book(1406, v6, _r1s1.job(10), m10);

  adv := _r1s1.advisory();
  res := screening_v2.r1_structured_bot_for_round(v1);
  perform _r1s1.ok('S8 an untied round finds the attached bot through the link''s own external_job_id (archived mapping)',
    (res->>'bot_id')::uuid = f and (res->>'version_id')::uuid = _r1s1.latest(f), coalesce(res::text, 'null'));
  res := screening_v2.r1_structured_bot_for_round(v2);
  perform _r1s1.ok('S8 the newest booking decides (older job 9, newer job 8 -> F)', (res->>'bot_id')::uuid = f, coalesce(res::text, 'null'));
  res := screening_v2.r1_structured_bot_for_round(v3);
  perform _r1s1.ok('S8 the newest booking decides (older job 8, newer job 9 -> G)', (res->>'bot_id')::uuid = g, coalesce(res::text, 'null'));
  res := screening_v2.r1_structured_bot_for_round(v4);
  perform _r1s1.ok('S8 a round with no booking and no tie answers null', res is null or res = 'null'::jsonb, coalesce(res::text, 'null'));
  res := screening_v2.r1_structured_bot_for_round(v5);
  perform _r1s1.ok('S8 a tie wins over the booking''s job (send-tied to G, booked on F''s job)',
    (res->>'bot_id')::uuid = g and (res->>'version_id')::uuid = _r1s1.latest(g), coalesce(res::text, 'null'));
  res := screening_v2.r1_structured_bot_for_round(v6);
  perform _r1s1.ok('S8 a round booked on a job without a live attachment answers null', res is null or res = 'null'::jsonb, coalesce(res::text, 'null'));
  perform _r1s1.ok('S8 the reads took no advisory lock', _r1s1.advisory() = adv, adv::text || ' -> ' || _r1s1.advisory());
  perform _r1s1.ok('S8 the reads wrote nothing (rounds still untied)',
    _r1s1.tie(v1) = '-/-/unpinned' and _r1s1.tie(v2) = '-/-/unpinned' and _r1s1.tie(v6) = '-/-/unpinned');
end;
$$;

-- =============================================================================================
-- S9. r1_structured_pin_round and the pin lock.
-- =============================================================================================
do $$
declare
  q uuid; q2 uuid; g uuid := (select id from screening_v2.r1_bots where name = 'S8 bot G');
  p1 uuid; p2 uuid; p3 uuid; p4 uuid; p5 uuid; p6 uuid; p7 uuid; p8 uuid;
  p9 uuid; p11 uuid; p12 uuid; p13 uuid; m19 uuid; m20 uuid; m21 uuid; vb uuid;
  res jsonb; adv integer; v_at timestamptz; v1 uuid; settings_locks text; budget_locks text;
begin
  q := _r1s1.live_bot(50, 'S9 bot Q');
  v1 := _r1s1.latest(q);
  perform _r1s1.send(501, q); p1 := _r1s1.round_of(501);
  adv := _r1s1.advisory();
  settings_locks := _r1s1.rel_locks('r1_settings');
  budget_locks := _r1s1.rel_locks('r1_budget_month');
  res := _r1s1.pin(p1, q);
  perform _r1s1.ok('S9 a tied unstarted round pins to the bot''s latest version (bot, version, resolved_at), source kept',
    (select r1_bot_id = q and r1_bot_version_id = v1 and r1_bot_resolved_at is not null and r1_bot_tie_source = 'send'
       from screening_v2.interview_rounds where id = p1), coalesce(res::text, 'null'));
  perform _r1s1.ok('S9 the pin takes no advisory lock and no new lock on r1_settings or r1_budget_month (it locks only the round)',
    _r1s1.advisory() = adv and _r1s1.rel_locks('r1_settings') = settings_locks and _r1s1.rel_locks('r1_budget_month') = budget_locks,
    adv || ' -> ' || _r1s1.advisory() || '; ' || settings_locks || ' -> ' || _r1s1.rel_locks('r1_settings'));
  select r1_bot_resolved_at into v_at from screening_v2.interview_rounds where id = p1;
  res := _r1s1.pin(p1, q, now() + interval '1 minute');
  perform _r1s1.ok('S9 pinning again with the same bot is idempotent (the existing pin, unchanged)',
    (select r1_bot_version_id = v1 and r1_bot_resolved_at = v_at from screening_v2.interview_rounds where id = p1)
    and (res->>'version_id' is null or (res->>'version_id')::uuid = v1), coalesce(res::text, 'null'));
  res := _r1s1.pin(p1, g);
  perform _r1s1.ok('S9 pinning a pinned round to another bot is refused and changes nothing',
    (select r1_bot_id = q and r1_bot_version_id = v1 and r1_bot_resolved_at = v_at from screening_v2.interview_rounds where id = p1),
    coalesce(res::text, 'null'));
  perform _r1s1.edit(q, 'Q2');
  perform _r1s1.publish(q, false, 'Q2');
  perform _r1s1.ok('S9 a later publish never moves a pin (ruling Q6)',
    _r1s1.latest(q) <> v1 and (select r1_bot_version_id = v1 from screening_v2.interview_rounds where id = p1));

  p2 := _r1s1.round(502, 1); res := _r1s1.pin(p2, q);
  perform _r1s1.ok('S9 a round with starts_used > 0 is not pinned', _r1s1.tie(p2) = '-/-/unpinned', coalesce(res::text, 'null'));
  p3 := _r1s1.round(503, 0, 'invited', now() - interval '1 day'); res := _r1s1.pin(p3, q);
  perform _r1s1.ok('S9 an expired round is not pinned', _r1s1.tie(p3) = '-/-/unpinned', coalesce(res::text, 'null'));
  p4 := _r1s1.round(504, 0, 'cancelled'); res := _r1s1.pin(p4, q);
  perform _r1s1.ok('S9 a cancelled round is not pinned', _r1s1.tie(p4) = '-/-/unpinned', coalesce(res::text, 'null'));
  p5 := _r1s1.round(505); res := _r1s1.pin(p5, _r1s1.get('c'));
  perform _r1s1.ok('S9 a bot with no version is not pinned', _r1s1.tie(p5) = '-/-/unpinned', coalesce(res::text, 'null'));
  -- R3: an untied round pins only to the bot of its job's live attachment.
  p6 := _r1s1.round(506); res := _r1s1.pin(p6, q);
  perform _r1s1.ok('S9 an untied round with no booked job is not pinned (bot_mismatch)',
    _r1s1.tie(p6) = '-/-/unpinned' and _r1s1.code(res) = 'bot_mismatch', coalesce(res::text, 'null'));
  m19 := _r1s1.mapping_live(_r1s1.job(19));
  perform _r1s1.attach(q, _r1s1.job(19));
  p9 := _r1s1.round(509); perform _r1s1.book(1509, p9, _r1s1.job(19), m19);
  perform _r1s1.ok('setup: P9 is untied (booked after the attach)', _r1s1.tie(p9) = '-/-/unpinned');
  res := _r1s1.pin(p9, g);
  perform _r1s1.ok('S9 untied round, job attached to Q, pin with another bot: bot_mismatch, nothing written',
    _r1s1.code(res) = 'bot_mismatch' and _r1s1.tie(p9) = '-/-/unpinned', coalesce(res::text, 'null'));
  res := _r1s1.pin(p9, q);
  perform _r1s1.ok('S9 untied round, job attached to Q, pin with Q pins to Q''s latest version',
    (select r1_bot_id = q and r1_bot_version_id = _r1s1.latest(q) and r1_bot_resolved_at is not null
       from screening_v2.interview_rounds where id = p9), coalesce(res::text, 'null'));
  m20 := _r1s1.mapping_live(_r1s1.job(20));
  p11 := _r1s1.round(511); perform _r1s1.book(1511, p11, _r1s1.job(20), m20);
  perform _r1s1.attach(q, _r1s1.job(20));
  perform screening_v2.r1_bot_detach_job(p_external_job_id => _r1s1.job(20), p_keep_booked => false, p_actor => _r1s1.usr());
  res := _r1s1.pin(p11, q);
  perform _r1s1.ok('S9 after a detach without keep, pinning the untied round to the old bot is refused',
    _r1s1.tie(p11) = '-/-/unpinned', coalesce(res::text, 'null'));
  m21 := _r1s1.mapping_live(_r1s1.job(21));
  p12 := _r1s1.round(512); perform _r1s1.book(1512, p12, _r1s1.job(21), m21);
  perform _r1s1.attach(q, _r1s1.job(21));
  perform screening_v2.r1_bot_detach_job(p_external_job_id => _r1s1.job(21), p_keep_booked => true, p_actor => _r1s1.usr());
  res := _r1s1.pin(p12, q);
  perform _r1s1.ok('S9 after a detach WITH keep the round is still tied to the bot and pins to it',
    (select r1_bot_id = q and r1_bot_version_id = _r1s1.latest(q) from screening_v2.interview_rounds where id = p12),
    coalesce(res::text, 'null'));
  -- R3: the version pinned must belong to p_bot_id.
  vb := _r1s1.live_bot(52, 'S9 bot V');
  perform _r1s1.send(513, vb); p13 := _r1s1.round_of(513);
  update screening_v2.r1_bots set latest_version_id = _r1s1.latest(q) where id = vb;
  res := _r1s1.pin(p13, vb);
  perform _r1s1.ok('S9 a version that belongs to another bot is never pinned',
    (select r1_bot_version_id is null from screening_v2.interview_rounds where id = p13), coalesce(res::text, 'null'));

  -- The pin lock: none of the four columns changes once pinned; other columns still do.
  perform _r1s1.raises('S9 lock: r1_bot_id of a pinned round', format('update screening_v2.interview_rounds set r1_bot_id = %L where id = %L', g, p1), 'P0001');
  perform _r1s1.raises('S9 lock: r1_bot_version_id of a pinned round', format('update screening_v2.interview_rounds set r1_bot_version_id = %L where id = %L', _r1s1.latest(q), p1), 'P0001');
  perform _r1s1.raises('S9 lock: r1_bot_resolved_at of a pinned round', format('update screening_v2.interview_rounds set r1_bot_resolved_at = now() + interval ''1 day'' where id = %L', p1), 'P0001');
  perform _r1s1.raises('S9 lock: r1_bot_tie_source of a pinned round', format('update screening_v2.interview_rounds set r1_bot_tie_source = ''job'' where id = %L', p1), 'P0001');
  perform _r1s1.raises('S9 lock: clearing the pin', format('update screening_v2.interview_rounds set r1_bot_id = null, r1_bot_version_id = null, r1_bot_resolved_at = null, r1_bot_tie_source = null where id = %L', p1), 'P0001');
  perform _r1s1.accepts('S9 admission''s own write (starts_used, status, version) on a pinned round is allowed',
    format('update screening_v2.interview_rounds set starts_used = starts_used + 1, status = ''in_progress'', version = version + 1, updated_at = now() where id = %L', p1));
  perform _r1s1.ok('S9 ...and the pin is intact', (select r1_bot_id = q and r1_bot_version_id = v1 and r1_bot_resolved_at = v_at
    from screening_v2.interview_rounds where id = p1));

  -- m13: offline or archived never stops a round sent with the bot.
  q2 := _r1s1.live_bot(51, 'S9 bot Q2');
  perform _r1s1.send(507, q2); p7 := _r1s1.round_of(507);
  perform _r1s1.send(508, q2); p8 := _r1s1.round_of(508);
  perform screening_v2.r1_bot_set_status(q2, 'draft', _r1s1.usr());
  res := _r1s1.pin(p7, q2);
  perform _r1s1.ok('S9 a round sent with a bot later taken offline still pins to it (m13)',
    (select r1_bot_version_id = _r1s1.latest(q2) from screening_v2.interview_rounds where id = p7), coalesce(res::text, 'null'));
  perform screening_v2.r1_bot_archive(q2, _r1s1.usr());
  res := _r1s1.pin(p8, q2);
  perform _r1s1.ok('S9 a round sent with a bot later archived still pins to it (m13)',
    _r1s1.status(q2) = 'archived' and (select r1_bot_version_id = _r1s1.latest(q2) from screening_v2.interview_rounds where id = p8),
    coalesce(res::text, 'null'));
end;
$$;

-- =============================================================================================
-- S10. r1_structured_return_start.
-- =============================================================================================
do $$
declare rs uuid; t1 uuid; t2 uuid; t3 uuid; t4 uuid; t5 uuid; s uuid; res jsonb;
begin
  rs := _r1s1.live_bot(60, 'S10 bot RS');
  -- T1: pinned, admitted, uncounted, only Lexy spoke.
  perform _r1s1.send(601, rs); t1 := _r1s1.round_of(601);
  perform _r1s1.pin(t1, rs); perform _r1s1.started(t1);
  s := _r1s1.session(601, t1); perform _r1s1.attempt(s, t1, false); perform _r1s1.turn(s, 1, 'bot', 'opening');
  res := screening_v2.r1_structured_return_start(s);
  perform _r1s1.ok('S10 an uncounted structured attempt with no candidate turn gives its start back',
    (res->>'returned')::boolean and (select starts_used = 0 from screening_v2.interview_rounds where id = t1)
    and (select r1_start_returned_at is not null from screening_v2.interview_round_attempts where session_id = s), coalesce(res::text, 'null'));
  res := screening_v2.r1_structured_return_start(s);
  perform _r1s1.ok('S10 never twice', (res->>'returned')::boolean is false
    and (select starts_used = 0 from screening_v2.interview_rounds where id = t1), coalesce(res::text, 'null'));

  perform _r1s1.send(602, rs); t2 := _r1s1.round_of(602);
  perform _r1s1.pin(t2, rs); perform _r1s1.started(t2);
  s := _r1s1.session(602, t2); perform _r1s1.attempt(s, t2, true);
  res := screening_v2.r1_structured_return_start(s);
  perform _r1s1.ok('S10 a counted attempt keeps its start',
    (res->>'returned')::boolean is false and (select starts_used = 1 from screening_v2.interview_rounds where id = t2)
    and (select r1_start_returned_at is null from screening_v2.interview_round_attempts where session_id = s), coalesce(res::text, 'null'));

  perform _r1s1.send(603, rs); t3 := _r1s1.round_of(603);
  perform _r1s1.pin(t3, rs); perform _r1s1.started(t3);
  s := _r1s1.session(603, t3); perform _r1s1.attempt(s, t3, false);
  perform _r1s1.turn(s, 1, 'bot', 'opening'); perform _r1s1.turn(s, 2, 'candidate', 'opening');
  res := screening_v2.r1_structured_return_start(s);
  perform _r1s1.ok('S10 an attempt where the candidate spoke keeps its start',
    (res->>'returned')::boolean is false and (select starts_used = 1 from screening_v2.interview_rounds where id = t3), coalesce(res::text, 'null'));

  t4 := _r1s1.round(604, 1);
  s := _r1s1.session(604, t4); perform _r1s1.attempt(s, t4, false);
  res := screening_v2.r1_structured_return_start(s);
  perform _r1s1.ok('S10 a role-play round never gets a start back',
    (res->>'returned')::boolean is false and (select starts_used = 1 from screening_v2.interview_rounds where id = t4), coalesce(res::text, 'null'));

  perform _r1s1.send(605, rs); t5 := _r1s1.round_of(605); perform _r1s1.started(t5);
  s := _r1s1.session(605, t5); perform _r1s1.attempt(s, t5, false);
  res := screening_v2.r1_structured_return_start(s);
  perform _r1s1.ok('S10 a tied but unpinned round never gets a start back',
    (res->>'returned')::boolean is false and (select starts_used = 1 from screening_v2.interview_rounds where id = t5), coalesce(res::text, 'null'));

  res := screening_v2.r1_structured_return_start(_r1s1.id(12, 699));
  perform _r1s1.ok('S10 an unknown session gives nothing back', coalesce((res->>'returned')::boolean, false) is false, coalesce(res::text, 'null'));
end;
$$;

-- =============================================================================================
-- S11. r1_structured_sweep_rounds and r1_structured_tie_rounds.
-- =============================================================================================
create function _r1s1.sweep_text() returns text language sql as $$
  select coalesce(string_agg(x::text, ' '), '') from screening_v2.r1_structured_sweep_rounds(200) as x
$$;
do $$
declare
  sw uuid; sp uuid; mj6 uuid; mj7 uuid;
  w1 uuid; w2 uuid; w3 uuid; w4 uuid; w5 uuid; w6 uuid; w7 uuid; w8 uuid; w9 uuid; w10 uuid;
  txt text; res text;
begin
  sw := _r1s1.live_bot(70, 'S11 bot SW');
  sp := _r1s1.live_bot(71, 'S11 bot SP personalised', true);
  mj6 := _r1s1.mapping_live(_r1s1.job(6));
  mj7 := _r1s1.mapping_live(_r1s1.job(7));
  perform _r1s1.attach(sw, _r1s1.job(6));
  -- Rounds booked after the attach, so the attach did not tie them.
  w1 := _r1s1.round(701); perform _r1s1.book(1701, w1, _r1s1.job(6), mj6);
  w2 := _r1s1.round(702, 0, 'invited', '2099-01-01', now() - interval '20 days'); perform _r1s1.book(1702, w2, _r1s1.job(6), mj6);
  w3 := _r1s1.round(703, 1); perform _r1s1.book(1703, w3, _r1s1.job(6), mj6);
  w4 := _r1s1.round(704); perform _r1s1.book(1704, w4, _r1s1.job(7), mj7);
  w5 := _r1s1.round(705);
  w6 := _r1s1.round(706, 0, 'invited', now() - interval '1 day'); perform _r1s1.book(1706, w6, _r1s1.job(6), mj6);
  w10 := _r1s1.round(710, 0, 'cancelled'); perform _r1s1.book(1710, w10, _r1s1.job(6), mj6, now(), false);
  perform _r1s1.send(707, sp); w7 := _r1s1.round_of(707);
  perform _r1s1.send(708, sp); w8 := _r1s1.round_of(708);
  insert into screening_v2.r1_round_preparations (round_id, bot_version_id, status, questions, topic_failures)
  values (w8, _r1s1.latest(sp), 'ready', '[]', '[]');
  perform _r1s1.send(709, sw); w9 := _r1s1.round_of(709);
  perform _r1s1.ok('setup: W1 is untied after the attach', _r1s1.tie(w1) = '-/-/unpinned');

  txt := _r1s1.sweep_text();
  perform _r1s1.ok('S11 sweep (a): an untied, unstarted, live round of the last 14 days on an attached job',
    position(w1::text in txt) > 0, left(txt, 400));
  perform _r1s1.ok('S11 sweep (b): a round tied to a bot whose latest version has a personalised topic and no preparation',
    position(w7::text in txt) > 0, left(txt, 400));
  perform _r1s1.ok('S11 sweep leaves out: older than 14 days, started, unattached job (role-play), no booking, expired, cancelled',
    position(w2::text in txt) = 0 and position(w3::text in txt) = 0 and position(w4::text in txt) = 0
    and position(w5::text in txt) = 0 and position(w6::text in txt) = 0 and position(w10::text in txt) = 0);
  perform _r1s1.ok('S11 sweep leaves out a prepared round and a round tied to a bot with nothing personalised',
    position(w8::text in txt) = 0 and position(w9::text in txt) = 0);
  perform _r1s1.ok('S11 the sweep itself wrote nothing', _r1s1.tie(w1) = '-/-/unpinned');

  perform screening_v2.r1_structured_tie_rounds(array[w1, w3, w4, w7]::uuid[]);
  perform _r1s1.ok('S11 tie_rounds ties a still untied, unstarted round of an attached job with source job',
    _r1s1.tie(w1) = _r1s1.tied(sw, 'job'), _r1s1.tie(w1));
  perform _r1s1.ok('S11 tie_rounds leaves a started round, a round of an unattached job and a send tie alone',
    _r1s1.tie(w3) = '-/-/unpinned' and _r1s1.tie(w4) = '-/-/unpinned' and _r1s1.tie(w7) = _r1s1.tied(sp, 'send'),
    _r1s1.tie(w3) || ' ' || _r1s1.tie(w4) || ' ' || _r1s1.tie(w7));
  txt := _r1s1.sweep_text();
  perform _r1s1.ok('S11 once tied (bot with nothing personalised) the round leaves the sweep', position(w1::text in txt) = 0);
end;
$$;

-- =============================================================================================
-- S12. r1_structured_record_run.
-- =============================================================================================
create function _r1s1.run(p_session uuid) returns text language sql stable as $$
  select seq || '/' || final || '/' || (ledger->>'interview_seconds') from screening_v2.r1_structured_runs where session_id = p_session
$$;
do $$
declare rr uuid; v uuid; u1 uuid; u2 uuid; u3 uuid; u4 uuid; u5 uuid; s1 uuid; s2 uuid; s3 uuid; s4 uuid; s5 uuid;
begin
  rr := _r1s1.live_bot(80, 'S12 bot RR'); v := _r1s1.latest(rr);
  perform _r1s1.send(801, rr); u1 := _r1s1.round_of(801); perform _r1s1.pin(u1, rr); perform _r1s1.started(u1);
  s1 := _r1s1.session(801, u1, 'in_progress');
  perform screening_v2.r1_structured_record_run(s1, 1, false, _r1s1.ledger(v, 10));
  perform _r1s1.ok('S12 the first checkpoint of a live session of a pinned round is stored with its round and version (made-up sha accepted, R4)',
    _r1s1.run(s1) = '1/false/10'
    and (select round_id = u1 and bot_version_id = v from screening_v2.r1_structured_runs where session_id = s1), coalesce(_r1s1.run(s1), 'no row'));
  perform screening_v2.r1_structured_record_run(s1, 1, false, _r1s1.ledger(v, 11));
  perform _r1s1.ok('S12 the same seq again is ignored', _r1s1.run(s1) = '1/false/10', coalesce(_r1s1.run(s1), 'no row'));
  perform screening_v2.r1_structured_record_run(s1, 3, false, _r1s1.ledger(v, 30));
  perform _r1s1.ok('S12 a newer seq replaces the row', _r1s1.run(s1) = '3/false/30', coalesce(_r1s1.run(s1), 'no row'));
  perform screening_v2.r1_structured_record_run(s1, 2, true, _r1s1.ledger(v, 20));
  perform _r1s1.ok('S12 a stale seq is ignored (even a final one)', _r1s1.run(s1) = '3/false/30', coalesce(_r1s1.run(s1), 'no row'));
  perform screening_v2.r1_structured_record_run(s1, 4, true, _r1s1.ledger(v, 40));
  perform _r1s1.ok('S12 the final ledger is stored', _r1s1.run(s1) = '4/true/40', coalesce(_r1s1.run(s1), 'no row'));
  perform screening_v2.r1_structured_record_run(s1, 5, false, _r1s1.ledger(v, 50));
  perform _r1s1.ok('S12 final is sticky: a later non-final checkpoint keeps final true (R4)',
    _r1s1.run(s1) is not null and split_part(_r1s1.run(s1), '/', 2) = 'true', coalesce(_r1s1.run(s1), 'no row'));

  perform _r1s1.send(802, rr); u2 := _r1s1.round_of(802); perform _r1s1.pin(u2, rr); perform _r1s1.started(u2);
  s2 := _r1s1.session(802, u2, 'in_progress');
  perform screening_v2.r1_structured_record_run(s2, 1, false, _r1s1.ledger(_r1s1.id(50, 777), 10));
  perform _r1s1.ok('S12 a ledger naming another version is not stored', _r1s1.run(s2) is null);

  u3 := _r1s1.round(803, 1); s3 := _r1s1.session(803, u3, 'in_progress');
  perform screening_v2.r1_structured_record_run(s3, 1, false, _r1s1.ledger(v, 10));
  perform _r1s1.ok('S12 a role-play session is not stored', _r1s1.run(s3) is null);

  perform _r1s1.send(804, rr); u4 := _r1s1.round_of(804); perform _r1s1.pin(u4, rr); perform _r1s1.started(u4);
  s4 := _r1s1.session(804, u4, 'completed', now() - interval '5 minutes');
  perform screening_v2.r1_structured_record_run(s4, 1, true, _r1s1.ledger(v, 10) - 'content_sha');
  perform _r1s1.ok('S12 a session completed 5 minutes ago is still accepted, with a ledger carrying no sha at all (R4)', _r1s1.run(s4) = '1/true/10', coalesce(_r1s1.run(s4), 'no row'));

  perform _r1s1.send(805, rr); u5 := _r1s1.round_of(805); perform _r1s1.pin(u5, rr); perform _r1s1.started(u5);
  s5 := _r1s1.session(805, u5, 'failed', now() - interval '15 minutes');
  perform screening_v2.r1_structured_record_run(s5, 1, true, _r1s1.ledger(v, 10));
  perform _r1s1.ok('S12 a session that ended 15 minutes ago is refused (10-minute grace)', _r1s1.run(s5) is null);
end;
$$;

-- =============================================================================================
-- S13. Phone rows unchanged; call_sessions gained no trigger.
-- =============================================================================================
do $$
begin
  perform _r1s1.ok('S13 every phone table and every non-browser call session is byte-for-byte unchanged',
    _r1s1.phone_digest() = (select v from _r1s1.snap where label = 'phone'));
  perform _r1s1.ok('S13 no structured-bot trigger on call_sessions or on any phone table',
    not exists (select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
                 join pg_proc p on p.oid = t.tgfoid
                 where n.nspname = 'screening_v2' and not t.tgisinternal
                   and (c.relname = 'call_sessions' or c.relname like 'phone\_%')
                   and (t.tgname ~ '(r1_bot|structured)' or p.proname ~ '(r1_bot|structured)')));
end;
$$;

rollback;
