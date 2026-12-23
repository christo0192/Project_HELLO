-- M047 S2 / migration 0196: the Ask Hiku tables and functions, on real Postgres.
--
-- One transaction, rolled back: nothing is left behind. Sections:
--   1. posture: RLS on every table with no policy, no privilege for anon / authenticated / PUBLIC,
--      service_role may read and write; functions SECURITY INVOKER with a pinned search_path, executable
--      by service_role only; no key from a Hiku table to any existing table, no trigger on any of them,
--      and no constraint trigger added to an existing table; the runtime singleton row exists;
--   2. every CHECK constraint rejects a bad value (by constraint name);
--   3. every uniqueness invariant holds (by index / constraint name);
--   4. hiku_append_message: seq in order, idempotent by client_message_id;
--   5. hiku_enqueue_turn and hiku_claim_turn_slot: queue, per-user, per-chat and global limits, first in
--      first out, expired and released leases free a slot, ownership, renewal;
--   6. hiku_decide_pending_action: confirmed exactly once, never after expiry (by the wall clock, even
--      inside one long transaction), never by another user, never with a different preview hash;
--      declined by a button or a new message;
--   6b. trg_hiku_pending_actions_guard: no action can be inserted already decided; direct UPDATEs cannot
--      reopen a decision, decide after expiry, rewrite what was shown, take a forbidden transition or
--      change a decision; a confirmed-or-later row cannot be deleted before its retention;
--   (section 2 runs the pending-action CHECKs with the guard switched off inside this transaction, to
--   show each CHECK holds on its own as a second line of defence);
--   7. hiku_budget_usage: per user and global sums for one IST day, midnight IST boundaries;
--   8. deleting a chat removes its messages, turns, steps and attachments and keeps the action record.
--
-- Interleaved callers in one session are covered here; real parallel sessions racing the slot claim and
-- the one-open-window index run in scripts/test-hiku-tables.sh. Runs in CI on the local Supabase stack
-- (inside scripts/supabase-test.sh, after the complete migration chain) and on the local PGlite harness.

begin;

create schema _hks;
create table _hks.exercised (name text);

create function _hks.id(p_kind int, p_n int) returns uuid language sql immutable as $$
  select ('01960000-0000-4000-' || lpad(p_kind::text, 4, '0') || '-' || lpad(p_n::text, 12, '0'))::uuid
$$;

-- Expects p_sql to fail with p_state (a condition name) naming p_constraint.
create function _hks.rejects(p_label text, p_sql text, p_state text, p_constraint text) returns void
language plpgsql as $$
declare
  v_constraint text;
  v_state      text;
  v_want       text := case p_state when 'check_violation' then '23514' when 'unique_violation' then '23505'
                                    when 'invalid_parameter_value' then '22023' else p_state end;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_constraint = constraint_name, v_state = returned_sqlstate;
    if v_state <> v_want then
      raise exception '%: expected %, got % (%)', p_label, p_state, v_state, sqlerrm;
    end if;
    if p_constraint is not null and v_constraint is distinct from p_constraint then
      raise exception '%: expected constraint %, got %', p_label, p_constraint, v_constraint;
    end if;
    if p_constraint is not null then
      insert into _hks.exercised values (p_constraint);
    end if;
    return;
  end;
  raise exception '%: was accepted', p_label;
end $$;

-- Expects p_sql to be refused by trg_hiku_pending_actions_guard with a message starting p_rule.
create function _hks.refused(p_label text, p_sql text, p_rule text) returns void
language plpgsql as $$
declare
  v_state text;
  v_msg   text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
    if v_state <> 'P0001' or position(p_rule in v_msg) <> 1 then
      raise exception '%: expected % (P0001), got % (%)', p_label, p_rule, v_state, v_msg;
    end if;
    insert into _hks.exercised values (p_rule);
    return;
  end;
  raise exception '%: was accepted', p_label;
end $$;

create function _hks.enq(p_turn int, p_conv int, p_user int, p_machine text,
                         p_queue_max int default 10, p_user_queued_max int default 1) returns text
language plpgsql as $$
declare
  v_answer text;
begin
  v_answer := screening_v2.hiku_enqueue_turn(_hks.id(3, p_turn), _hks.id(1, p_conv), _hks.id(9, p_user),
    'message', 'claude-opus-5-5', 'medium', repeat('a', 64), p_machine, 90, p_queue_max, p_user_queued_max);
  return v_answer;
end $$;

create function _hks.claim(p_turn int, p_machine text, p_global int default 2, p_user int default 1) returns text
language sql as $$
  select screening_v2.hiku_claim_turn_slot(_hks.id(3, p_turn), p_machine, 90, p_global, p_user)
$$;

create function _hks.eq(p_label text, p_got text, p_want text) returns void language plpgsql as $$
begin
  if p_got is distinct from p_want then
    raise exception '%: got %, want %', p_label, p_got, p_want;
  end if;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Posture
-- ═══════════════════════════════════════════════════════════════════════
create table _hks.tables (name text primary key);
insert into _hks.tables values
  ('hiku_conversations'), ('hiku_messages'), ('hiku_turns'), ('hiku_turn_steps'), ('hiku_tool_calls'),
  ('hiku_pending_actions'), ('hiku_test_windows'), ('hiku_attachments'), ('hiku_reports'),
  ('hiku_runtime_state');

do $$
declare
  r record;
  v_fn text;
  v_want text;
begin
  for r in select name from _hks.tables loop
    if not exists (
      select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'screening_v2' and c.relname = r.name and c.relkind = 'r' and c.relrowsecurity
    ) then
      raise exception 'posture: % missing or RLS off', r.name;
    end if;
    if exists (select 1 from pg_policies p where p.schemaname = 'screening_v2' and p.tablename = r.name) then
      raise exception 'posture: % has a policy', r.name;
    end if;
    if has_table_privilege('anon', 'screening_v2.' || r.name, 'select, insert, update, delete, truncate, references, trigger')
       or has_table_privilege('authenticated', 'screening_v2.' || r.name, 'select, insert, update, delete, truncate, references, trigger') then
      raise exception 'posture: a browser role has a privilege on %', r.name;
    end if;
    if exists (
      select 1 from information_schema.role_table_grants g
       where g.table_schema = 'screening_v2' and g.table_name = r.name and g.grantee = 'PUBLIC'
    ) then
      raise exception 'posture: PUBLIC has a privilege on %', r.name;
    end if;
    if not has_table_privilege('service_role', 'screening_v2.' || r.name, 'select, insert, update, delete') then
      raise exception 'posture: service_role cannot read and write %', r.name;
    end if;
    if has_table_privilege('service_role', 'screening_v2.' || r.name, 'truncate, references, trigger') then
      raise exception 'posture: service_role has truncate, references or trigger on %', r.name;
    end if;
    -- The one trigger: the guard on hiku_pending_actions, BEFORE INSERT OR UPDATE OR DELETE, FOR EACH ROW
    -- (tgtype 31 = ROW 1 + BEFORE 2 + INSERT 4 + DELETE 8 + UPDATE 16).
    v_want := case r.name when 'hiku_pending_actions' then 'trg_hiku_pending_actions_guard:31:O' else '' end;
    if (select coalesce(string_agg(t.tgname || ':' || t.tgtype::text || ':' || t.tgenabled::text, ','), '')
          from pg_trigger t where t.tgrelid = ('screening_v2.' || r.name)::regclass and not t.tgisinternal)
       <> v_want then
      raise exception 'posture: unexpected trigger set on %', r.name;
    end if;
  end loop;

  -- No key from a Hiku table to anything but another Hiku table.
  if exists (
    select 1 from pg_constraint k
     where k.contype = 'f'
       and k.conrelid in (select ('screening_v2.' || name)::regclass from _hks.tables)
       and k.confrelid not in (select ('screening_v2.' || name)::regclass from _hks.tables)
  ) then
    raise exception 'posture: a Hiku table has a key to an existing table';
  end if;
  -- No constraint trigger on an existing table that points at a Hiku table. 0220's hiku_sessions is
  -- itself a Hiku table (it follows its chat on delete; hiku_sessions_assert.sql checks its posture).
  if exists (
    select 1 from pg_trigger t
     where t.tgconstrrelid in (select ('screening_v2.' || name)::regclass from _hks.tables)
       and t.tgrelid not in (select ('screening_v2.' || name)::regclass from _hks.tables)
       -- Later Hiku tables that follow their chat or message on delete (each has its own migration test):
       -- hiku_sessions (0220), hiku_reply_ratings (0237), hiku_pictures (0241), hiku_documents (0242).
       and t.tgrelid not in (
         select to_regclass(n) from unnest(array['screening_v2.hiku_sessions', 'screening_v2.hiku_reply_ratings',
           'screening_v2.hiku_pictures', 'screening_v2.hiku_documents']) n where to_regclass(n) is not null)
  ) then
    raise exception 'posture: an existing table has a constraint trigger toward a Hiku table';
  end if;
  -- Only the keys the design wants, with the on-delete actions it wants.
  if (select string_agg(x, ',' order by x) from (
        select format('%s->%s:%s', src.relname, dst.relname, k.confdeltype) as x
          from pg_constraint k
          join pg_class src on src.oid = k.conrelid
          join pg_class dst on dst.oid = k.confrelid
         where k.contype = 'f'
           and k.conrelid in (select ('screening_v2.' || name)::regclass from _hks.tables)) keys)
     is distinct from
     'hiku_attachments->hiku_conversations:c,hiku_messages->hiku_conversations:c,'
     'hiku_pending_actions->hiku_tool_calls:c,hiku_test_windows->hiku_pending_actions:n,'
     'hiku_turn_steps->hiku_turns:c,hiku_turns->hiku_conversations:c' then
    raise exception 'posture: unexpected key set';
  end if;

  foreach v_fn in array array[
    'screening_v2.hiku_append_message(uuid, text, text, text, jsonb, uuid, uuid)',
    'screening_v2.hiku_enqueue_turn(uuid, uuid, uuid, text, text, text, text, text, integer, integer, integer)',
    'screening_v2.hiku_claim_turn_slot(uuid, text, integer, integer, integer)',
    'screening_v2.hiku_renew_turn_lease(uuid, text, integer)',
    'screening_v2.hiku_decide_pending_action(uuid, uuid, text, text, text)',
    'screening_v2.hiku_budget_usage(uuid, timestamptz)',
    'screening_v2.hiku_pending_actions_guard()'
  ] loop
    if has_function_privilege('anon', v_fn, 'execute') or has_function_privilege('authenticated', v_fn, 'execute') then
      raise exception 'posture: a browser role may execute %', v_fn;
    end if;
    if v_fn not like '%_guard()' and not has_function_privilege('service_role', v_fn, 'execute') then
      raise exception 'posture: service_role may not execute %', v_fn;
    end if;
    if exists (select 1 from pg_proc p where p.oid = v_fn::regprocedure and (p.prosecdef or p.proacl is null)) then
      raise exception 'posture: % is SECURITY DEFINER or has default (PUBLIC) execute', v_fn;
    end if;
    if not exists (
      select 1 from pg_proc p
       where p.oid = v_fn::regprocedure and 'search_path=pg_catalog, screening_v2' = any (p.proconfig)
    ) then
      raise exception 'posture: % has no pinned search_path', v_fn;
    end if;
  end loop;

  if (select count(*) from screening_v2.hiku_runtime_state) <> 1
     or not exists (select 1 from screening_v2.hiku_runtime_state where singleton and not halted and login_state = 'unknown') then
    raise exception 'posture: the runtime singleton row is missing or not in its default state';
  end if;
  raise notice 'hiku 0196: posture ok (10 tables RLS on, no policy, service_role select/insert/update/delete only; 7 functions; one guard trigger; keys internal only)';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- Fixture: chats, a finished turn, a tool call, a pending action
-- ═══════════════════════════════════════════════════════════════════════
insert into screening_v2.hiku_conversations (id, owner_id, kind)
select _hks.id(1, n), _hks.id(9, 1 + (n % 3)), 'setup_christy' from generate_series(1, 20) n;

insert into screening_v2.hiku_turns
  (id, conversation_id, user_id, trigger, state, model_requested, effort_requested, prompt_sha, machine_id,
   lease_until, started_at, finished_at)
values (_hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), 'message', 'done', 'claude-opus-5-5', 'medium',
        repeat('b', 64), 'm-fixture', now(), now(), now());

insert into screening_v2.hiku_tool_calls
  (id, turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state)
values (_hks.id(4, 1), _hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), 1, 0, 'ashby.pause_mapping', 'live',
        '{"mapping_id":"x"}', repeat('c', 64), 'pending_confirmation');

-- The pending-action CHECKs are shown on their own: the guard (which refuses most of these rows first)
-- is switched off for section 2 only, inside this rolled-back transaction, and switched on again below.
alter table screening_v2.hiku_pending_actions disable trigger trg_hiku_pending_actions_guard;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. Every CHECK rejects a bad value
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  c   text := _hks.id(1, 19)::text;   -- a chat
  t   text := _hks.id(3, 900)::text;  -- a finished turn
  tc  text := _hks.id(4, 1)::text;    -- a tool call
  u   text := _hks.id(9, 1)::text;    -- a user
  h   text := repeat('d', 64);
  ins_conv text := 'insert into screening_v2.hiku_conversations (owner_id, title, kind, status, archived_at, last_seq) values ';
  ins_msg  text := 'insert into screening_v2.hiku_messages (conversation_id, seq, author, kind, body, card, client_message_id) values ';
  ins_turn text := 'insert into screening_v2.hiku_turns (conversation_id, user_id, trigger, state, steps, error_code, model_requested, effort_requested, prompt_sha, machine_id, lease_until, started_at, finished_at) values ';
  ins_step text := 'insert into screening_v2.hiku_turn_steps (turn_id, step, user_id, kind, is_error, error_code, cost_estimate_usd, allowance_utilization) values ';
  ins_tc   text := 'insert into screening_v2.hiku_tool_calls (turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state, refusal_code, http_status, verification, label) values ';
  ins_pa   text := 'insert into screening_v2.hiku_pending_actions (conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, state, decided_by, decided_at, created_at, expires_at) values ';
  ins_tw   text := 'insert into screening_v2.hiku_test_windows (conversation_id, mapping_id, candidate_id, confirmed_by, path, baseline_others, others_seen, opened_at, deadline, state, closed_at, close_error) values ';
  ins_att  text := 'insert into screening_v2.hiku_attachments (conversation_id, owner_id, filename, mime, bytes, sha256, scan_status, text) values ';
  ins_rep  text := 'insert into screening_v2.hiku_reports (owner_id, kind, params, data, sources) values ';
  n int := 0;
  r record;
begin
  for r in select * from (values
    -- conversations
    ('conv title empty',      ins_conv || format('(%L, '''', ''other'', ''active'', null, 0)', u), 'chk_hiku_conversations_title'),
    ('conv title long',       ins_conv || format('(%L, repeat(''x'', 121), ''other'', ''active'', null, 0)', u), 'chk_hiku_conversations_title'),
    ('conv kind',             ins_conv || format('(%L, ''t'', ''chit_chat'', ''active'', null, 0)', u), 'chk_hiku_conversations_kind'),
    ('conv status',           ins_conv || format('(%L, ''t'', ''other'', ''deleted'', null, 0)', u), 'chk_hiku_conversations_status'),
    ('conv archived no time', ins_conv || format('(%L, ''t'', ''other'', ''archived'', null, 0)', u), 'chk_hiku_conversations_archived'),
    ('conv active with time', ins_conv || format('(%L, ''t'', ''other'', ''active'', now(), 0)', u), 'chk_hiku_conversations_archived'),
    ('conv last_seq',         ins_conv || format('(%L, ''t'', ''other'', ''active'', null, -1)', u), 'chk_hiku_conversations_last_seq'),
    -- messages
    ('msg seq 0',             ins_msg || format('(%L, 0, ''user'', ''text'', ''hi'', null, null)', c), 'chk_hiku_messages_seq'),
    ('msg author',            ins_msg || format('(%L, 1, ''bot'', ''text'', ''hi'', null, null)', c), 'chk_hiku_messages_author'),
    ('msg kind',              ins_msg || format('(%L, 1, ''hiku'', ''streaming'', ''hi'', null, null)', c), 'chk_hiku_messages_kind'),
    ('msg body long',         ins_msg || format('(%L, 1, ''hiku'', ''text'', repeat(''x'', 20001), null, null)', c), 'chk_hiku_messages_body'),
    ('msg card array',        ins_msg || format('(%L, 1, ''hiku'', ''card'', null, ''[]''::jsonb, null)', c), 'chk_hiku_messages_card'),
    ('msg card size',         ins_msg || format('(%L, 1, ''hiku'', ''card'', null, jsonb_build_object(''x'', repeat(''y'', 65536)), null)', c), 'chk_hiku_messages_card'),
    ('msg body blank',        ins_msg || format('(%L, 1, ''hiku'', ''text'', E'' \t\n '', null, null)', c), 'chk_hiku_messages_body_blank'),
    ('msg card kind no card', ins_msg || format('(%L, 1, ''hiku'', ''card'', ''hi'', null, null)', c), 'chk_hiku_messages_card_kind'),
    ('msg empty',             ins_msg || format('(%L, 1, ''hiku'', ''text'', null, null, null)', c), 'chk_hiku_messages_content'),
    ('msg client id not user', ins_msg || format('(%L, 1, ''hiku'', ''text'', ''hi'', null, %L)', c, u), 'chk_hiku_messages_client_id'),
    -- turns
    ('turn trigger',          ins_turn || format('(%L, %L, ''cron'', ''queued'', 0, null, ''m'', ''medium'', %L, ''m1'', now(), null, null)', c, u, h), 'chk_hiku_turns_trigger'),
    ('turn state',            ins_turn || format('(%L, %L, ''message'', ''paused'', 0, null, ''m'', ''medium'', %L, ''m1'', now(), now(), now())', c, u, h), 'chk_hiku_turns_state'),
    ('turn running unstarted', ins_turn || format('(%L, %L, ''message'', ''running'', 0, null, ''m'', ''medium'', %L, ''m1'', now(), null, null)', c, u, h), 'chk_hiku_turns_started'),
    ('turn done unfinished',  ins_turn || format('(%L, %L, ''message'', ''done'', 0, null, ''m'', ''medium'', %L, ''m1'', now(), now(), null)', c, u, h), 'chk_hiku_turns_finished'),
    ('turn queued finished',  ins_turn || format('(%L, %L, ''message'', ''queued'', 0, null, ''m'', ''medium'', %L, ''m1'', now(), null, now())', c, u, h), 'chk_hiku_turns_finished'),
    ('turn steps negative',   ins_turn || format('(%L, %L, ''message'', ''queued'', -1, null, ''m'', ''medium'', %L, ''m1'', now(), null, null)', c, u, h), 'chk_hiku_turns_counters'),
    ('turn error code',       ins_turn || format('(%L, %L, ''message'', ''queued'', 0, ''Bad Code'', ''m'', ''medium'', %L, ''m1'', now(), null, null)', c, u, h), 'chk_hiku_turns_error_code'),
    ('turn model empty',      ins_turn || format('(%L, %L, ''message'', ''queued'', 0, null, '''', ''medium'', %L, ''m1'', now(), null, null)', c, u, h), 'chk_hiku_turns_model'),
    ('turn effort',           ins_turn || format('(%L, %L, ''message'', ''queued'', 0, null, ''m'', ''turbo'', %L, ''m1'', now(), null, null)', c, u, h), 'chk_hiku_turns_effort'),
    ('turn prompt sha',       ins_turn || format('(%L, %L, ''message'', ''queued'', 0, null, ''m'', ''medium'', ''not-a-sha'', ''m1'', now(), null, null)', c, u), 'chk_hiku_turns_prompt_sha'),
    ('turn machine empty',    ins_turn || format('(%L, %L, ''message'', ''queued'', 0, null, ''m'', ''medium'', %L, '''', now(), null, null)', c, u, h), 'chk_hiku_turns_machine'),
    -- steps
    ('step 0',                ins_step || format('(%L, 0, %L, ''model'', false, null, 0, null)', t, u), 'chk_hiku_turn_steps_step'),
    ('step kind',             ins_step || format('(%L, 1, %L, ''retry'', false, null, 0, null)', t, u), 'chk_hiku_turn_steps_kind'),
    ('step error code',       ins_step || format('(%L, 1, %L, ''model'', true, ''X'', 0, null)', t, u), 'chk_hiku_turn_steps_error_code'),
    ('step cost negative',    ins_step || format('(%L, 1, %L, ''model'', false, null, -0.01, null)', t, u), 'chk_hiku_turn_steps_counters'),
    ('step allowance',        ins_step || format('(%L, 1, %L, ''model'', false, null, 0, 10.5)', t, u), 'chk_hiku_turn_steps_allowance'),
    -- tool calls
    ('tool position',         ins_tc || format('(%L, %L, %L, 0, 0, ''agents.get'', ''read'', ''{}'', %L, ''ok'', null, null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_position'),
    ('tool name empty',       ins_tc || format('(%L, %L, %L, 1, 1, '''', ''read'', ''{}'', %L, ''ok'', null, null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_tool'),
    ('tool class',            ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''admin'', ''{}'', %L, ''ok'', null, null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_class'),
    ('tool class missing',    ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', null, ''{}'', %L, ''ok'', null, null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_class_known'),
    ('tool args size',        ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', jsonb_build_object(''x'', repeat(''y'', 262144)), %L, ''ok'', null, null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_args'),
    ('tool args array',       ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''[]'', %L, ''ok'', null, null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_args'),
    ('tool args hash',        ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''{}'', ''abc'', ''ok'', null, null, null, null)', t, c, u), 'chk_hiku_tool_calls_args_hash'),
    ('tool state',            ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''{}'', %L, ''done'', null, null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_state'),
    ('tool refused no code',  ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''{}'', %L, ''refused'', null, null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_refusal'),
    ('tool code not refused', ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''{}'', %L, ''ok'', ''nope'', null, null, null)', t, c, u, h), 'chk_hiku_tool_calls_refusal'),
    ('tool http status',      ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''{}'', %L, ''ok'', null, 99, null, null)', t, c, u, h), 'chk_hiku_tool_calls_http_status'),
    ('tool verification',     ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''{}'', %L, ''ok'', null, null, ''{"status":"great"}'', null)', t, c, u, h), 'chk_hiku_tool_calls_verification'),
    ('tool verification size', ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''{}'', %L, ''ok'', null, null, jsonb_build_object(''status'', ''verified'', ''x'', repeat(''y'', 16384)), null)', t, c, u, h), 'chk_hiku_tool_calls_verification'),
    ('tool label empty',      ins_tc || format('(%L, %L, %L, 1, 1, ''agents.get'', ''read'', ''{}'', %L, ''ok'', null, null, null, '''')', t, c, u, h), 'chk_hiku_tool_calls_label'),
    -- pending actions (the fixture tool call is free: nothing pending on it yet)
    ('pa state',              ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''approved'', ''button'', now(), now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_state'),
    ('pa decided_by',         ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''declined'', ''model'', now(), now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_decided_by'),
    ('pa decided no who',     ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''declined'', null, now(), now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_decision'),
    ('pa pending with time',  ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''pending'', null, now(), now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_decision'),
    ('pa confirmed by msg',   ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''confirmed'', ''new_message'', now(), now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_decision_kind'),
    ('pa expired by button',  ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''expired'', ''button'', now(), now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_decision_kind'),
    ('pa confirmed after expiry', ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''confirmed'', ''button'', now() + interval ''11 minutes'', now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_decided_in_time'),
    ('pa expiry not after',   ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''pending'', null, null, now(), now())', c, tc, u, h, h), 'chk_hiku_pending_actions_expiry'),
    ('pa expiry too far',     ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, ''pending'', null, null, now(), now() + interval ''2 days'')', c, tc, u, h, h), 'chk_hiku_pending_actions_expiry'),
    ('pa preview hash',       ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', ''short'', ''pending'', null, null, now(), now() + interval ''10 minutes'')', c, tc, u, h), 'chk_hiku_pending_actions_hashes'),
    ('pa args array',         ins_pa || format('(%L, %L, %L, ''x.y'', ''[]'', %L, ''{}'', %L, ''pending'', null, null, now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_args'),
    ('pa args size',          ins_pa || format('(%L, %L, %L, ''x.y'', jsonb_build_object(''x'', repeat(''y'', 262144)), %L, ''{}'', %L, ''pending'', null, null, now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_args'),
    ('pa preview size',       ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, jsonb_build_object(''x'', repeat(''y'', 65536)), %L, ''pending'', null, null, now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_preview'),
    ('pa preview array',      ins_pa || format('(%L, %L, %L, ''x.y'', ''{}'', %L, ''[]'', %L, ''pending'', null, null, now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_preview'),
    ('pa tool empty',         ins_pa || format('(%L, %L, %L, '''', ''{}'', %L, ''{}'', %L, ''pending'', null, null, now(), now() + interval ''10 minutes'')', c, tc, u, h, h), 'chk_hiku_pending_actions_tool'),
    -- test windows
    ('tw path',               ins_tw || format('(%L, %L, %L, %L, ''ring'', 0, 0, now(), now() + interval ''10 minutes'', ''open'', null, null)', c, u, u, u), 'chk_hiku_test_windows_path'),
    ('tw baseline (R1)',      ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 1, 0, now(), now() + interval ''10 minutes'', ''open'', null, null)', c, u, u, u), 'chk_hiku_test_windows_baseline'),
    ('tw others negative',    ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 0, -1, now(), now() + interval ''10 minutes'', ''open'', null, null)', c, u, u, u), 'chk_hiku_test_windows_others'),
    ('tw deadline before',    ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 0, 0, now(), now() - interval ''1 minute'', ''open'', null, null)', c, u, u, u), 'chk_hiku_test_windows_deadline'),
    ('tw deadline too far',   ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 0, 0, now(), now() + interval ''2 hours'', ''open'', null, null)', c, u, u, u), 'chk_hiku_test_windows_deadline'),
    ('tw state',              ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 0, 0, now(), now() + interval ''10 minutes'', ''closed'', now(), null)', c, u, u, u), 'chk_hiku_test_windows_state'),
    ('tw open with close',    ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 0, 0, now(), now() + interval ''10 minutes'', ''open'', now(), null)', c, u, u, u), 'chk_hiku_test_windows_closed'),
    ('tw closed no time',     ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 0, 0, now(), now() + interval ''10 minutes'', ''closed_deadline'', null, null)', c, u, u, u), 'chk_hiku_test_windows_closed'),
    ('tw other seen zero',    ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 0, 0, now(), now() + interval ''10 minutes'', ''closed_other_seen'', now(), null)', c, u, u, u), 'chk_hiku_test_windows_other_seen'),
    ('tw close error',        ins_tw || format('(%L, %L, %L, %L, ''phone_call'', 0, 0, now(), now() + interval ''10 minutes'', ''closed_failed'', now(), ''Pause Failed'')', c, u, u, u), 'chk_hiku_test_windows_close_error'),
    -- attachments
    ('att filename',          ins_att || format('(%L, %L, '''', ''application/pdf'', 10, %L, ''clean'', null)', c, u, h), 'chk_hiku_attachments_filename'),
    ('att mime',              ins_att || format('(%L, %L, ''jd.pdf'', ''pdf'', 10, %L, ''clean'', null)', c, u, h), 'chk_hiku_attachments_mime'),
    ('att bytes 0',           ins_att || format('(%L, %L, ''jd.pdf'', ''application/pdf'', 0, %L, ''clean'', null)', c, u, h), 'chk_hiku_attachments_bytes'),
    ('att bytes big',         ins_att || format('(%L, %L, ''jd.pdf'', ''application/pdf'', 10485761, %L, ''clean'', null)', c, u, h), 'chk_hiku_attachments_bytes'),
    ('att sha256',            ins_att || format('(%L, %L, ''jd.pdf'', ''application/pdf'', 10, ''abc'', ''clean'', null)', c, u), 'chk_hiku_attachments_sha256'),
    ('att not clean',         ins_att || format('(%L, %L, ''jd.pdf'', ''application/pdf'', 10, %L, ''infected'', null)', c, u, h), 'chk_hiku_attachments_scan'),
    ('att scan pending',      ins_att || format('(%L, %L, ''jd.pdf'', ''application/pdf'', 10, %L, ''pending'', null)', c, u, h), 'chk_hiku_attachments_scan'),
    ('att text long',         ins_att || format('(%L, %L, ''jd.pdf'', ''application/pdf'', 10, %L, ''clean'', repeat(''x'', 100001))', c, u, h), 'chk_hiku_attachments_text'),
    -- reports
    ('report kind',           ins_rep || format('(%L, ''pie'', ''{}'', ''{}'', ''[]'')', u), 'chk_hiku_reports_kind'),
    ('report data array',     ins_rep || format('(%L, ''funnel'', ''{}'', ''[]'', ''[]'')', u), 'chk_hiku_reports_shape'),
    ('report data size',      ins_rep || format('(%L, ''funnel'', ''{}'', jsonb_build_object(''x'', repeat(''y'', 1048576)), ''[]'')', u), 'chk_hiku_reports_size'),
    ('report params size',    ins_rep || format('(%L, ''funnel'', jsonb_build_object(''x'', repeat(''y'', 16384)), ''{}'', ''[]'')', u), 'chk_hiku_reports_size'),
    ('report sources scalar', ins_rep || format('(%L, ''funnel'', ''{}'', ''{}'', ''"x"'')', u), 'chk_hiku_reports_shape'),
    -- runtime state
    ('runtime singleton',     'insert into screening_v2.hiku_runtime_state (singleton) values (false)', 'chk_hiku_runtime_state_singleton'),
    ('runtime halt no reason', 'update screening_v2.hiku_runtime_state set halted = true, halted_at = now()', 'chk_hiku_runtime_state_halt'),
    ('runtime reason long',   'update screening_v2.hiku_runtime_state set halted_reason = repeat(''x'', 501)', 'chk_hiku_runtime_state_halted_reason'),
    ('runtime login',         'update screening_v2.hiku_runtime_state set login_state = ''gone''', 'chk_hiku_runtime_state_login'),
    ('runtime token age',     'update screening_v2.hiku_runtime_state set token_age_days = -1', 'chk_hiku_runtime_state_token_age'),
    ('runtime allowance',     'update screening_v2.hiku_runtime_state set allowance_utilization = 10.5', 'chk_hiku_runtime_state_allowance'),
    ('runtime text',          'update screening_v2.hiku_runtime_state set brain_version = ''''', 'chk_hiku_runtime_state_text')
  ) v(label, sql, con) loop
    perform _hks.rejects(r.label, r.sql, 'check_violation', r.con);
    n := n + 1;
  end loop;

  raise notice 'hiku 0196: % CHECK rejections ok', n;
end $$;

-- The three size-only checks not in the loop above, and text_chars.
select _hks.rejects('tool result array',
  format('insert into screening_v2.hiku_tool_calls (turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state, result_summary) values (%L, %L, %L, 1, 9, ''agents.get'', ''read'', ''{}'', %L, ''ok'', ''[]'')',
         _hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), repeat('e', 64)),
  'check_violation', 'chk_hiku_tool_calls_result');
select _hks.rejects('tool result size',
  format('insert into screening_v2.hiku_tool_calls (turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state, result_summary) values (%L, %L, %L, 1, 9, ''agents.get'', ''read'', ''{}'', %L, ''ok'', jsonb_build_object(''x'', repeat(''y'', 65536)))',
         _hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), repeat('e', 64)),
  'check_violation', 'chk_hiku_tool_calls_result');
select _hks.rejects('pa result size',
  format('insert into screening_v2.hiku_pending_actions (conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, expires_at, result) values (%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, now() + interval ''10 minutes'', jsonb_build_object(''x'', repeat(''y'', 65536)))',
         _hks.id(1, 20), _hks.id(4, 1), _hks.id(9, 3), repeat('e', 64), repeat('e', 64)),
  'check_violation', 'chk_hiku_pending_actions_result');
select _hks.rejects('step model text',
  format('insert into screening_v2.hiku_turn_steps (turn_id, step, user_id, is_error, model_reported) values (%L, 1, %L, false, '''')',
         _hks.id(3, 900), _hks.id(9, 3)),
  'check_violation', 'chk_hiku_turn_steps_text');
select _hks.rejects('att text_chars',
  format('insert into screening_v2.hiku_attachments (conversation_id, owner_id, filename, mime, bytes, sha256, scan_status, text_chars) values (%L, %L, ''jd.pdf'', ''application/pdf'', 10, %L, ''clean'', -1)',
         _hks.id(1, 20), _hks.id(9, 3), repeat('e', 64)),
  'check_violation', 'chk_hiku_attachments_text_chars');

-- Every CHECK constraint of every Hiku table was shown to reject a bad value.
do $$
declare
  v_missing text;
begin
  select string_agg(k.conname, ', ' order by k.conname) into v_missing
    from pg_constraint k
   where k.contype = 'c'
     and k.conrelid in (select ('screening_v2.' || name)::regclass from _hks.tables)
     and k.conname not in (select name from _hks.exercised);
  if v_missing is not null then
    raise exception 'checks: never shown to reject a bad value: %', v_missing;
  end if;
  raise notice 'hiku 0196: all % CHECK constraints rejected a bad value',
    (select count(distinct name) from _hks.exercised where name like 'chk_%');
end $$;

alter table screening_v2.hiku_pending_actions enable trigger trg_hiku_pending_actions_guard;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. Uniqueness invariants
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  h text := repeat('f', 64);
begin
  -- One active turn per chat (a queued one blocks a second queued or running one; a finished one does not).
  insert into screening_v2.hiku_turns (id, conversation_id, user_id, trigger, model_requested, effort_requested, prompt_sha, machine_id, lease_until)
  values (_hks.id(3, 800), _hks.id(1, 18), _hks.id(9, 1), 'message', 'm', 'medium', h, 'm1', now() + interval '90 seconds');
  perform _hks.rejects('second active turn in a chat',
    format('insert into screening_v2.hiku_turns (conversation_id, user_id, trigger, state, model_requested, effort_requested, prompt_sha, machine_id, lease_until, started_at) values (%L, %L, ''message'', ''running'', ''m'', ''medium'', %L, ''m1'', now(), now())',
           _hks.id(1, 18), _hks.id(9, 1), h),
    'unique_violation', 'uq_hiku_turns_one_active_per_conversation');
  insert into screening_v2.hiku_turns (conversation_id, user_id, trigger, state, model_requested, effort_requested, prompt_sha, machine_id, lease_until, started_at, finished_at)
  values (_hks.id(1, 18), _hks.id(9, 1), 'message', 'done', 'm', 'medium', h, 'm1', now(), now(), now());
  -- Cancelled, it frees the chat (and leaves the queue to section 5).
  update screening_v2.hiku_turns set state = 'cancelled', finished_at = now() where id = _hks.id(3, 800);
  insert into screening_v2.hiku_turns (conversation_id, user_id, trigger, model_requested, effort_requested, prompt_sha, machine_id, lease_until)
  values (_hks.id(1, 18), _hks.id(9, 1), 'message', 'm', 'medium', h, 'm1', now() + interval '90 seconds');
  delete from screening_v2.hiku_turns where conversation_id = _hks.id(1, 18) and state = 'queued';

  -- Tool call position per turn.
  perform _hks.rejects('tool call position twice',
    format('insert into screening_v2.hiku_tool_calls (turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state) values (%L, %L, %L, 1, 0, ''agents.get'', ''read'', ''{}'', %L, ''ok'')',
           _hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), h),
    'unique_violation', 'uq_hiku_tool_calls_position');

  -- One pending card per chat; one pending action per tool call.
  insert into screening_v2.hiku_tool_calls (id, turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state)
  values (_hks.id(4, 2), _hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), 1, 1, 'ashby.enable_mapping', 'live', '{}', h, 'pending_confirmation'),
         (_hks.id(4, 3), _hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), 2, 0, 'ashby.enable_mapping', 'live', '{}', h, 'pending_confirmation');
  insert into screening_v2.hiku_pending_actions (id, conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, expires_at)
  values (_hks.id(5, 1), _hks.id(1, 20), _hks.id(4, 1), _hks.id(9, 3), 'ashby.pause_mapping', '{"mapping_id":"x"}', h, '{"would_admit":0}', h, now() + interval '10 minutes');
  perform _hks.rejects('second pending card in a chat',
    format('insert into screening_v2.hiku_pending_actions (conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, expires_at) values (%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, now() + interval ''10 minutes'')',
           _hks.id(1, 20), _hks.id(4, 2), _hks.id(9, 3), h, h),
    'unique_violation', 'uq_hiku_pending_actions_one_per_conversation');
  perform _hks.rejects('second action for one tool call',
    format('insert into screening_v2.hiku_pending_actions (conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, expires_at) values (%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, now() + interval ''10 minutes'')',
           _hks.id(1, 19), _hks.id(4, 1), _hks.id(9, 3), h, h),
    'unique_violation', 'uq_hiku_pending_actions_tool_call');

  -- Idempotent user message: a second row with the same client id is refused.
  insert into screening_v2.hiku_messages (conversation_id, seq, author, kind, body, client_message_id)
  values (_hks.id(1, 17), 1, 'user', 'text', 'hello', _hks.id(6, 1));
  perform _hks.rejects('same client message twice',
    format('insert into screening_v2.hiku_messages (conversation_id, seq, author, kind, body, client_message_id) values (%L, 2, ''user'', ''text'', ''hello'', %L)',
           _hks.id(1, 17), _hks.id(6, 1)),
    'unique_violation', 'uq_hiku_messages_client_message');
  perform _hks.rejects('same seq twice',
    format('insert into screening_v2.hiku_messages (conversation_id, seq, author, kind, body) values (%L, 1, ''hiku'', ''text'', ''hi'')', _hks.id(1, 17)),
    'unique_violation', 'uq_hiku_messages_seq');

  -- One open test window per mapping; a closed one does not block the next.
  insert into screening_v2.hiku_test_windows (conversation_id, mapping_id, candidate_id, confirmed_by, opened_at, deadline)
  values (_hks.id(1, 16), _hks.id(7, 1), _hks.id(8, 1), _hks.id(9, 1), now(), now() + interval '10 minutes');
  perform _hks.rejects('second open window on a mapping',
    format('insert into screening_v2.hiku_test_windows (conversation_id, mapping_id, candidate_id, confirmed_by, deadline) values (%L, %L, %L, %L, now() + interval ''10 minutes'')',
           _hks.id(1, 15), _hks.id(7, 1), _hks.id(8, 2), _hks.id(9, 2)),
    'unique_violation', 'uq_hiku_test_windows_one_open_per_mapping');
  update screening_v2.hiku_test_windows set state = 'closed_admitted', closed_at = now() where mapping_id = _hks.id(7, 1);
  insert into screening_v2.hiku_test_windows (conversation_id, mapping_id, candidate_id, confirmed_by, deadline)
  values (_hks.id(1, 15), _hks.id(7, 1), _hks.id(8, 2), _hks.id(9, 2), now() + interval '10 minutes');

  perform _hks.rejects('second runtime row', 'insert into screening_v2.hiku_runtime_state (singleton) values (true)',
    'unique_violation', 'hiku_runtime_state_pkey');
  raise notice 'hiku 0196: uniqueness invariants ok (active turn, tool call position, pending card, client message, seq, open window, singleton)';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. hiku_append_message
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  r1 record; r2 record; r3 record; r4 record;
  v_before timestamptz;
begin
  update screening_v2.hiku_conversations set last_message_at = now() - interval '1 day' where id = _hks.id(1, 14);
  select * into r1 from screening_v2.hiku_append_message(_hks.id(1, 14), 'user', 'text', 'Set up Christy', null, null, _hks.id(6, 10));
  select * into r2 from screening_v2.hiku_append_message(_hks.id(1, 14), 'hiku', 'text', 'Sure.', null, _hks.id(3, 900), null);
  select * into r3 from screening_v2.hiku_append_message(_hks.id(1, 14), 'user', 'text', 'Set up Christy', null, null, _hks.id(6, 10));
  select * into r4 from screening_v2.hiku_append_message(_hks.id(1, 14), 'hiku', 'card', null, '{"type":"agent_draft"}', null, null);
  perform _hks.eq('append seq 1', r1.seq::text || r1.inserted::text, '1true');
  perform _hks.eq('append seq 2', r2.seq::text || r2.inserted::text, '2true');
  perform _hks.eq('append replay', r3.seq::text || r3.inserted::text || (r3.message_id = r1.message_id)::text, '1falsetrue');
  perform _hks.eq('append seq 3', r4.seq::text, '3');
  perform _hks.eq('append rows', (select count(*) from screening_v2.hiku_messages where conversation_id = _hks.id(1, 14))::text, '3');
  perform _hks.eq('append counter', (select last_seq from screening_v2.hiku_conversations where id = _hks.id(1, 14))::text, '3');
  perform _hks.eq('append bumps last_message_at',
    (select last_message_at = now() from screening_v2.hiku_conversations where id = _hks.id(1, 14))::text, 'true');
  perform _hks.rejects('append to a missing chat',
    format('select screening_v2.hiku_append_message(%L, ''user'', ''text'', ''x'', null, null, null)', _hks.id(1, 999)),
    'P0002', null);
  -- A bad message is refused by the table's own CHECKs, and burns no seq (the whole call rolls back).
  perform _hks.rejects('append a bad author',
    format('select screening_v2.hiku_append_message(%L, ''bot'', ''text'', ''x'', null, null, null)', _hks.id(1, 14)),
    'check_violation', 'chk_hiku_messages_author');
  perform _hks.eq('append counter after a refusal', (select last_seq from screening_v2.hiku_conversations where id = _hks.id(1, 14))::text, '3');
  perform _hks.rejects('append a whitespace-only body',
    format('select screening_v2.hiku_append_message(%L, ''user'', ''text'', ''   '', null, null, %L)', _hks.id(1, 14), _hks.id(6, 11)),
    'check_violation', 'chk_hiku_messages_body_blank');
  update screening_v2.hiku_conversations set status = 'archived', archived_at = now() where id = _hks.id(1, 13);
  perform _hks.rejects('append to an archived chat',
    format('select screening_v2.hiku_append_message(%L, ''user'', ''text'', ''hello'', null, null, null)', _hks.id(1, 13)),
    '55000', null);
  perform _hks.eq('archived chat untouched',
    (select last_seq::text from screening_v2.hiku_conversations where id = _hks.id(1, 13)), '0');
  raise notice 'hiku 0196: hiku_append_message ok (seq 1..3, replay returns the stored message, refusals burn no seq, blank body and archived chat refused)';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 5. Queue and request slots (interleaved callers in one session)
-- ═══════════════════════════════════════════════════════════════════════
do $$
begin
  -- Users: 1, 2, 3. Chats 1..13 are free. Machines mA, mB.
  perform _hks.eq('enqueue T1',              _hks.enq(1, 1, 1, 'mA'), 'queued');
  perform _hks.eq('enqueue T1 again',        _hks.enq(1, 1, 1, 'mA'), 'exists');
  perform _hks.eq('enqueue same chat',       _hks.enq(2, 1, 2, 'mB'), 'busy_conversation');
  perform _hks.eq('enqueue user 1 again',    _hks.enq(2, 2, 1, 'mA'), 'busy_user');
  perform _hks.eq('enqueue T3',              _hks.enq(3, 3, 2, 'mB'), 'queued');
  perform _hks.eq('enqueue T4',              _hks.enq(4, 4, 3, 'mA'), 'queued');
  perform _hks.eq('enqueue queue full',      _hks.enq(5, 5, 4, 'mA', 3), 'queue_full');

  perform _hks.eq('claim by another machine', _hks.claim(3, 'mA'), 'not_owner');
  perform _hks.eq('claim T3 behind T1',      _hks.claim(3, 'mB'), 'behind_queue');
  perform _hks.eq('claim T1',                _hks.claim(1, 'mA'), 'claimed');
  perform _hks.eq('claim T1 again renews',   _hks.claim(1, 'mA'), 'claimed');
  perform _hks.eq('claim T3',                _hks.claim(3, 'mB'), 'claimed');
  perform _hks.eq('claim T4 global full',    _hks.claim(4, 'mA'), 'busy_global');

  -- User 1 queues a second chat while T1 runs: the per-user running limit holds it.
  perform _hks.eq('enqueue T2 (user 1)',     _hks.enq(2, 2, 1, 'mA'), 'queued');
  perform _hks.eq('claim T2 user busy',      _hks.claim(2, 'mA', 5, 1), 'busy_user');
  -- With room for two per user T2 would still wait behind the older T4 (FIFO).
  perform _hks.eq('claim T2 behind T4',      _hks.claim(2, 'mA', 5, 2), 'behind_queue');

  -- Releasing T1 frees a global slot: T4 (first in line) gets it.
  update screening_v2.hiku_turns set state = 'done', finished_at = now() where id = _hks.id(3, 1);
  perform _hks.eq('claim T4 after release',  _hks.claim(4, 'mA'), 'claimed');
  perform _hks.eq('claim T2 global full',    _hks.claim(2, 'mA'), 'busy_global');

  -- T3's lease runs out: its slot is free at once, before any sweep.
  update screening_v2.hiku_turns set lease_until = now() - interval '1 second' where id = _hks.id(3, 3);
  perform _hks.eq('renew an expired lease',  screening_v2.hiku_renew_turn_lease(_hks.id(3, 3), 'mB', 90)::text, 'false');
  perform _hks.eq('renew a live lease',      screening_v2.hiku_renew_turn_lease(_hks.id(3, 4), 'mA', 90)::text, 'true');
  perform _hks.eq('renew by another machine', screening_v2.hiku_renew_turn_lease(_hks.id(3, 4), 'mB', 90)::text, 'false');
  perform _hks.eq('claim T2 after expiry',   _hks.claim(2, 'mA'), 'claimed');
  perform _hks.eq('claim an expired running turn', _hks.claim(3, 'mB'), 'not_queued');
  perform _hks.eq('claim a finished turn',   _hks.claim(1, 'mA'), 'not_queued');
  perform _hks.eq('claim a missing turn',    _hks.claim(999, 'mA'), 'not_found');

  -- A queued turn whose lease expired never blocks the line and cannot be claimed.
  perform _hks.eq('enqueue T6',              _hks.enq(6, 6, 2, 'mB'), 'queued');
  perform _hks.eq('enqueue T7',              _hks.enq(7, 7, 4, 'mA'), 'queued');
  update screening_v2.hiku_turns set lease_until = now() - interval '1 second' where id = _hks.id(3, 6);
  perform _hks.eq('claim T6 expired queued', _hks.claim(6, 'mB', 5), 'not_queued');
  perform _hks.eq('claim T7 past dead T6',   _hks.claim(7, 'mA', 5), 'claimed');
  -- An expired queued turn does not count toward the user's queued limit either.
  perform _hks.eq('enqueue T8 (user 2)',     _hks.enq(8, 8, 2, 'mB'), 'queued');

  -- Invariants at the end of the interleaving.
  perform _hks.eq('live running', (select count(*) from screening_v2.hiku_turns
                                    where state = 'running' and lease_until > now())::text, '3');
  perform _hks.rejects('claim with a bad lease', format('select screening_v2.hiku_claim_turn_slot(%L, ''mA'', 5, 2, 1)', _hks.id(3, 8)),
    'invalid_parameter_value', null);
  perform _hks.rejects('enqueue with a bad queue', format('select screening_v2.hiku_enqueue_turn(%L, %L, %L, ''message'', ''m'', ''medium'', %L, ''mA'', 90, 0, 1)',
    _hks.id(3, 50), _hks.id(1, 9), _hks.id(9, 1), repeat('a', 64)), 'invalid_parameter_value', null);
  raise notice 'hiku 0196: queue and slot claim ok (per-chat, per-user, global, FIFO, release, expiry, ownership, renewal)';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 6. Pending actions: confirmed exactly once, never after expiry
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  h  text := repeat('f', 64);
  pa uuid := _hks.id(5, 1);          -- pending on chat 20, user 3, preview_hash h (section 3)
begin
  perform _hks.eq('confirm by another user', screening_v2.hiku_decide_pending_action(pa, _hks.id(9, 1), 'confirm', 'button', h), 'not_found');
  perform _hks.eq('confirm a missing action', screening_v2.hiku_decide_pending_action(_hks.id(5, 99), _hks.id(9, 3), 'confirm', 'button', h), 'not_found');
  perform _hks.eq('confirm another preview', screening_v2.hiku_decide_pending_action(pa, _hks.id(9, 3), 'confirm', 'button', repeat('0', 64)), 'hash_mismatch');
  perform _hks.eq('still pending', (select state from screening_v2.hiku_pending_actions where id = pa), 'pending');
  perform _hks.eq('confirm', screening_v2.hiku_decide_pending_action(pa, _hks.id(9, 3), 'confirm', 'button', h), 'confirmed');
  perform _hks.eq('confirm replay', screening_v2.hiku_decide_pending_action(pa, _hks.id(9, 3), 'confirm', 'button', h), 'already_decided');
  perform _hks.eq('decline after confirm', screening_v2.hiku_decide_pending_action(pa, _hks.id(9, 3), 'decline', 'button', null), 'already_decided');
  perform _hks.eq('confirmed row', (select state || ':' || decided_by from screening_v2.hiku_pending_actions where id = pa), 'confirmed:button');
  perform _hks.eq('decided by the wall clock, before expiry',
    (select (decided_at < expires_at)::text from screening_v2.hiku_pending_actions where id = pa), 'true');
  -- The API then records the outcome; the row can never go back to pending.
  update screening_v2.hiku_pending_actions set state = 'executed', result = '{"status":"paused"}' where id = pa and state = 'confirmed';
  perform _hks.refused('back to pending', format('update screening_v2.hiku_pending_actions set state = ''pending'', decided_by = null, decided_at = null where id = %L', pa),
    'hiku_pending_action_bad_transition');

  -- The chat is free for a new card now; an expired one cannot be confirmed and is marked expired.
  insert into screening_v2.hiku_pending_actions (id, conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, created_at, expires_at)
  values (_hks.id(5, 2), _hks.id(1, 20), _hks.id(4, 2), _hks.id(9, 3), 'ashby.enable_mapping', '{}', h, '{}', h,
          now() - interval '20 minutes', now() - interval '10 minutes');
  perform _hks.eq('confirm after expiry', screening_v2.hiku_decide_pending_action(_hks.id(5, 2), _hks.id(9, 3), 'confirm', 'button', h), 'expired');
  perform _hks.eq('expired row', (select state || ':' || decided_by from screening_v2.hiku_pending_actions where id = _hks.id(5, 2)), 'expired:expiry');
  perform _hks.eq('confirm expired replay', screening_v2.hiku_decide_pending_action(_hks.id(5, 2), _hks.id(9, 3), 'confirm', 'button', h), 'already_decided');

  -- A new message in the chat declines the pending card (no hash needed).
  insert into screening_v2.hiku_pending_actions (id, conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, expires_at)
  values (_hks.id(5, 3), _hks.id(1, 20), _hks.id(4, 3), _hks.id(9, 3), 'ashby.enable_mapping', '{}', h, '{}', h, now() + interval '10 minutes');
  perform _hks.eq('decline by new message', screening_v2.hiku_decide_pending_action(_hks.id(5, 3), _hks.id(9, 3), 'decline', 'new_message', null), 'declined');
  perform _hks.eq('declined row', (select state || ':' || decided_by from screening_v2.hiku_pending_actions where id = _hks.id(5, 3)), 'declined:new_message');

  -- Expiry is read from the wall clock: a card that expires during this (long) transaction cannot be
  -- confirmed after its expiry even though now() is still the transaction's start.
  insert into screening_v2.hiku_tool_calls (id, turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state)
  values (_hks.id(4, 4), _hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), 2, 1, 'ashby.enable_mapping', 'live', '{}', h, 'pending_confirmation');
  insert into screening_v2.hiku_pending_actions (id, conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, expires_at)
  values (_hks.id(5, 4), _hks.id(1, 20), _hks.id(4, 4), _hks.id(9, 3), 'ashby.enable_mapping', '{}', h, '{}', h, clock_timestamp() + interval '300 milliseconds');
  perform pg_sleep(0.5);
  perform _hks.eq('confirm 0.2 s after expiry, same transaction', screening_v2.hiku_decide_pending_action(_hks.id(5, 4), _hks.id(9, 3), 'confirm', 'button', h), 'expired');

  perform _hks.rejects('confirm by a new message', format('select screening_v2.hiku_decide_pending_action(%L, %L, ''confirm'', ''new_message'', %L)', _hks.id(5, 3), _hks.id(9, 3), h),
    'invalid_parameter_value', null);
  perform _hks.rejects('unknown decision', format('select screening_v2.hiku_decide_pending_action(%L, %L, ''approve'', ''button'', %L)', _hks.id(5, 3), _hks.id(9, 3), h),
    'invalid_parameter_value', null);

  -- The expiry sweep the API runs finds pending cards past their deadline through the partial index.
  perform _hks.eq('nothing pending', (select count(*) from screening_v2.hiku_pending_actions where state = 'pending')::text, '0');
  raise notice 'hiku 0196: pending actions ok (once, replay 409, expiry 410 by the wall clock, other user 404, hash mismatch, decline by message)';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 6b. The guard: direct UPDATEs and DELETEs cannot get round the decision rules
-- ═══════════════════════════════════════════════════════════════════════
-- A pending action numbered p_n (its own chat and tool call), brought to p_state along the allowed graph.
create function _hks.pa(p_n int, p_state text) returns uuid language plpgsql as $$
declare
  v_id uuid := _hks.id(5, 100 + p_n);
  h    text := repeat('f', 64);
begin
  insert into screening_v2.hiku_tool_calls (id, turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state)
  values (_hks.id(4, 100 + p_n), _hks.id(3, 950), _hks.id(1, 100 + p_n), _hks.id(9, 3), 1, p_n, 'ashby.enable_mapping', 'live',
          '{"mapping_id":"m"}', h, 'pending_confirmation');
  insert into screening_v2.hiku_pending_actions (id, conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, expires_at)
  values (v_id, _hks.id(1, 100 + p_n), _hks.id(4, 100 + p_n), _hks.id(9, 3), 'ashby.enable_mapping', '{"mapping_id":"m"}', h,
          '{"would_admit":0}', h, now() + interval '10 minutes');
  if p_state in ('confirmed', 'executed', 'failed', 'superseded') then
    update screening_v2.hiku_pending_actions set state = 'confirmed', decided_by = 'button', decided_at = now() where id = v_id;
    if p_state <> 'confirmed' then
      update screening_v2.hiku_pending_actions set state = p_state, result = '{"status":"x"}' where id = v_id;
    end if;
  elsif p_state = 'declined' then
    update screening_v2.hiku_pending_actions set state = 'declined', decided_by = 'button', decided_at = now() where id = v_id;
  elsif p_state = 'expired' then
    update screening_v2.hiku_pending_actions set state = 'expired', decided_by = 'expiry', decided_at = now() where id = v_id;
  end if;
  if (select state from screening_v2.hiku_pending_actions where id = v_id) <> p_state then
    raise exception 'guard fixture: % not reached', p_state;
  end if;
  return v_id;
end $$;

do $$
declare
  h       text := repeat('f', 64);
  u3      uuid := _hks.id(9, 3);
  v       uuid;
  c       text;
  f       text;
  t       text;
  n_frozen int := 0;
  n_trans  int := 0;
  n_insert int := 0;
  states  text[] := array['pending', 'confirmed', 'declined', 'expired', 'executed', 'failed', 'superseded'];
  k       int := 10;
begin
  -- No action is born decided: every non-pending state, and a pending row carrying a decision, a result
  -- or an expiry not after its creation, is refused on INSERT.
  -- (Against a real tool call, so that with the rule removed these inserts would be accepted.)
  insert into screening_v2.hiku_tool_calls (id, turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state)
  values (_hks.id(4, 99), _hks.id(3, 950), _hks.id(1, 99), u3, 1, 49, 'ashby.enable_mapping', 'live', '{}', h, 'pending_confirmation');
  foreach t in array array['confirmed', 'declined', 'expired', 'executed', 'failed', 'superseded'] loop
    perform _hks.refused(format('insert a %s action', t),
      format('insert into screening_v2.hiku_pending_actions (conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, state, decided_by, decided_at, expires_at) values (%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, %L, %L, now(), now() + interval ''10 minutes'')',
             _hks.id(1, 99), _hks.id(4, 99), u3, h, h, t, case t when 'expired' then 'expiry' else 'button' end),
      'hiku_pending_action_insert_not_pending');
    n_insert := n_insert + 1;
  end loop;
  foreach c in array array[
    'decided_by, ''button''',
    'decided_at, now()',
    'result, ''{"status":"paused"}''::jsonb',
    'expires_at, now()'
  ] loop
    perform _hks.refused(format('insert a pending action with %s set', split_part(c, ',', 1)),
      format('insert into screening_v2.hiku_pending_actions (conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash, %s%s) values (%L, %L, %L, ''x.y'', ''{}'', %L, ''{}'', %L, %s%s)',
             split_part(c, ',', 1), case when c like 'expires_at%' then '' else ', expires_at' end,
             _hks.id(1, 99), _hks.id(4, 99), u3, h, h, trim(substr(c, position(',' in c) + 1)),
             case when c like 'expires_at%' then '' else ', now() + interval ''10 minutes''' end),
      'hiku_pending_action_insert_not_pending');
    n_insert := n_insert + 1;
  end loop;

  -- Attack (i): reopen a confirmed action by a direct UPDATE, then confirm it a second time.
  v := _hks.pa(1, 'pending');
  perform _hks.eq('attack i: confirm', screening_v2.hiku_decide_pending_action(v, u3, 'confirm', 'button', h), 'confirmed');
  perform _hks.refused('attack i: reopen',
    format('update screening_v2.hiku_pending_actions set state = ''pending'', decided_by = null, decided_at = null where id = %L', v),
    'hiku_pending_action_bad_transition');
  perform _hks.eq('attack i: second confirm', screening_v2.hiku_decide_pending_action(v, u3, 'confirm', 'button', h), 'already_decided');

  -- Attack (ii): mark an action confirmed after its expiry by a direct UPDATE.
  v := _hks.pa(2, 'pending');
  perform _hks.rejects('attack ii: confirmed after expiry',
    format('update screening_v2.hiku_pending_actions set state = ''confirmed'', decided_by = ''button'', decided_at = expires_at + interval ''1 hour'' where id = %L', v),
    'check_violation', 'chk_hiku_pending_actions_decided_in_time');
  perform _hks.rejects('attack ii: decided exactly at expiry',
    format('update screening_v2.hiku_pending_actions set state = ''confirmed'', decided_by = ''button'', decided_at = expires_at where id = %L', v),
    'check_violation', 'chk_hiku_pending_actions_decided_in_time');

  -- Attack (iii): rewrite what was shown, while pending and after the confirmation.
  v := _hks.pa(3, 'pending');
  perform _hks.refused('attack iii: args while pending',
    format('update screening_v2.hiku_pending_actions set args = ''{"mapping_id":"other"}'' where id = %L', v), 'hiku_pending_action_frozen_column');
  perform _hks.refused('attack iii: preview while pending',
    format('update screening_v2.hiku_pending_actions set preview = ''{"would_admit":5}'' where id = %L', v), 'hiku_pending_action_frozen_column');
  perform _hks.eq('attack iii: confirm with the shown hash', screening_v2.hiku_decide_pending_action(v, u3, 'confirm', 'button', h), 'confirmed');
  perform _hks.eq('attack iii: confirmed what was shown',
    (select args->>'mapping_id' || ':' || (preview->>'would_admit') from screening_v2.hiku_pending_actions where id = v), 'm:0');
  perform _hks.refused('attack iii: args after confirm',
    format('update screening_v2.hiku_pending_actions set args = ''{"mapping_id":"other"}'' where id = %L', v), 'hiku_pending_action_frozen_column');
  perform _hks.refused('attack iii: preview after confirm',
    format('update screening_v2.hiku_pending_actions set preview = ''{"would_admit":5}'', preview_hash = repeat(''1'', 64) where id = %L', v), 'hiku_pending_action_frozen_column');

  -- Every frozen column, on a pending row and on a confirmed row.
  foreach t in array array['pending', 'confirmed'] loop
    k := k + 1;
    v := _hks.pa(k, t);
    foreach c in array array[
      'tool_call_id = ' || quote_literal(_hks.id(4, 1)),
      'conversation_id = ' || quote_literal(_hks.id(1, 1)),
      'user_id = ' || quote_literal(_hks.id(9, 1)),
      'tool = ''x.y''',
      'args = ''{"mapping_id":"other"}''',
      'args_hash = repeat(''0'', 64)',
      'preview = ''{"would_admit":9}''',
      'preview_hash = repeat(''0'', 64)',
      'expires_at = expires_at + interval ''1 minute''',
      'created_at = created_at - interval ''1 minute'''
    ] loop
      perform _hks.refused(format('frozen %s on a %s row', split_part(c, ' ', 1), t),
        format('update screening_v2.hiku_pending_actions set %s where id = %L', c, v), 'hiku_pending_action_frozen_column');
      n_frozen := n_frozen + 1;
    end loop;
  end loop;

  -- Every transition off the graph (pending -> confirmed | declined | expired, confirmed -> executed |
  -- failed | superseded are the only ones; the fixture took each of those).
  foreach f in array states loop
    k := k + 1;
    v := _hks.pa(k, f);
    foreach t in array states loop
      continue when t = f
        or (f = 'pending' and t in ('confirmed', 'declined', 'expired'))
        or (f = 'confirmed' and t in ('executed', 'failed', 'superseded'));
      perform _hks.refused(format('transition %s -> %s', f, t),
        format('update screening_v2.hiku_pending_actions set state = %L where id = %L', t, v), 'hiku_pending_action_bad_transition');
      n_trans := n_trans + 1;
    end loop;
  end loop;

  -- The decision is frozen once made; the result stays writable in the same state.
  v := _hks.pa(40, 'confirmed');
  perform _hks.refused('decided_at moved on a confirmed row',
    format('update screening_v2.hiku_pending_actions set decided_at = decided_at - interval ''1 second'' where id = %L', v), 'hiku_pending_action_decision_frozen');
  perform _hks.refused('decided_by changed on a confirmed row',
    format('update screening_v2.hiku_pending_actions set decided_by = ''new_message'' where id = %L', v), 'hiku_pending_action_decision_frozen');
  update screening_v2.hiku_pending_actions set result = '{"note":"executing"}' where id = v;
  v := _hks.pa(41, 'declined');
  perform _hks.refused('decided_by changed on a declined row',
    format('update screening_v2.hiku_pending_actions set decided_by = ''new_message'' where id = %L', v), 'hiku_pending_action_decision_frozen');
  v := _hks.pa(42, 'executed');
  perform _hks.refused('decided_at cleared on an executed row',
    format('update screening_v2.hiku_pending_actions set decided_at = null where id = %L', v), 'hiku_pending_action_decision_frozen');
  update screening_v2.hiku_pending_actions set result = '{"status":"paused","verified":true}' where id = v;
  perform _hks.eq('result written in the same state',
    (select state || ':' || (result->>'verified') from screening_v2.hiku_pending_actions where id = v), 'executed:true');

  -- Deletes: an undecided, declined or expired action may go; a confirmed-or-later one may not (directly
  -- or through its tool call's cascade) until its intended 400-day retention has passed.
  foreach t in array array['pending', 'declined', 'expired'] loop
    k := k + 1;
    v := _hks.pa(k, t);
    delete from screening_v2.hiku_pending_actions where id = v;
    perform _hks.eq(format('a %s action may be deleted', t),
      (select count(*)::text from screening_v2.hiku_pending_actions where id = v), '0');
  end loop;
  foreach t in array array['confirmed', 'executed', 'failed', 'superseded'] loop
    k := k + 1;
    v := _hks.pa(k, t);
    perform _hks.refused(format('delete a %s action', t),
      format('delete from screening_v2.hiku_pending_actions where id = %L', v), 'hiku_pending_action_delete_refused');
    perform _hks.refused(format('delete a %s action through its tool call', t),
      format('delete from screening_v2.hiku_tool_calls where id = (select tool_call_id from screening_v2.hiku_pending_actions where id = %L)', v),
      'hiku_pending_action_delete_refused');
  end loop;
  raise notice 'hiku 0196: guard ok (% decided inserts refused, 3 attacks refused, % frozen-column updates, % off-graph transitions, decision frozen, early deletes refused)', n_insert, n_frozen, n_trans;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 7. Budgets per IST day
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  b record;
begin
  insert into screening_v2.hiku_turn_steps (turn_id, step, user_id, is_error, cost_estimate_usd, created_at) values
    (_hks.id(3, 900), 1, _hks.id(9, 3), false, 0.0100, timestamptz '2026-12-13 23:59:59+05:30'),  -- yesterday IST
    (_hks.id(3, 900), 2, _hks.id(9, 3), false, 0.0200, timestamptz '2026-12-14 00:00:00+05:30'),  -- today, first instant
    (_hks.id(3, 900), 3, _hks.id(9, 3), false, 0.0300, timestamptz '2026-12-14 18:29:00+00:00'),  -- today (23:59 IST)
    (_hks.id(3, 900), 4, _hks.id(9, 1), false, 0.0400, timestamptz '2026-12-14 12:00:00+05:30'),  -- today, other user
    (_hks.id(3, 900), 5, _hks.id(9, 3), true,  0.0000, timestamptz '2026-12-15 00:00:00+05:30');  -- tomorrow IST
  -- A provider reading above 1 is still recorded (the API clamps it for display).
  insert into screening_v2.hiku_turn_steps (turn_id, step, user_id, is_error, cost_estimate_usd, allowance_utilization, created_at)
  values (_hks.id(3, 900), 6, _hks.id(9, 3), false, 0.0100, 1.5, timestamptz '2026-12-12 12:00:00+05:30');
  update screening_v2.hiku_runtime_state set allowance_utilization = 1.25;
  select * into b from screening_v2.hiku_budget_usage(_hks.id(9, 3), timestamptz '2026-12-14 09:00:00+05:30');
  perform _hks.eq('budget day start', b.day_start::text, (timestamptz '2026-12-14 00:00:00+05:30')::text);
  perform _hks.eq('budget day end', b.day_end::text, (timestamptz '2026-12-15 00:00:00+05:30')::text);
  perform _hks.eq('budget user', b.user_steps || '/' || b.user_cost_usd, '2/0.0500');
  perform _hks.eq('budget global', b.global_steps || '/' || b.global_cost_usd, '3/0.0900');
  -- At 00:30 IST on the 14th the IST day is still the 14th (UTC is still the 13th).
  select * into b from screening_v2.hiku_budget_usage(_hks.id(9, 3), timestamptz '2026-12-13 19:00:00+00:00');
  perform _hks.eq('budget at 00:30 IST', b.user_steps || '/' || b.user_cost_usd, '2/0.0500');
  select * into b from screening_v2.hiku_budget_usage(_hks.id(9, 2), timestamptz '2026-12-14 09:00:00+05:30');
  perform _hks.eq('budget idle user', b.user_steps || '/' || b.user_cost_usd || '/' || b.global_steps, '0/0/3');
  raise notice 'hiku 0196: budgets per IST day ok';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 8. Deleting a chat keeps the action record
-- ═══════════════════════════════════════════════════════════════════════
do $$
begin
  insert into screening_v2.hiku_attachments (conversation_id, owner_id, filename, mime, bytes, sha256, scan_status, text_chars, text)
  values (_hks.id(1, 20), _hks.id(9, 3), 'jd.pdf', 'application/pdf', 1000, repeat('a', 64), 'clean', 3, 'JD.');
  insert into screening_v2.hiku_reports (conversation_id, owner_id, kind, params, data, sources)
  values (_hks.id(1, 20), _hks.id(9, 3), 'funnel', '{}', '{"dials":{"n":1}}', '[]');
  insert into screening_v2.hiku_test_windows (conversation_id, pending_action_id, mapping_id, candidate_id, confirmed_by, deadline)
  values (_hks.id(1, 20), _hks.id(5, 1), _hks.id(7, 2), _hks.id(8, 3), _hks.id(9, 3), now() + interval '10 minutes');
  perform screening_v2.hiku_append_message(_hks.id(1, 20), 'user', 'text', 'pause it', null, null, null);

  delete from screening_v2.hiku_conversations where id = _hks.id(1, 20);

  perform _hks.eq('chat children gone',
    ((select count(*) from screening_v2.hiku_messages where conversation_id = _hks.id(1, 20))
     + (select count(*) from screening_v2.hiku_turns where conversation_id = _hks.id(1, 20))
     + (select count(*) from screening_v2.hiku_turn_steps where turn_id = _hks.id(3, 900))
     + (select count(*) from screening_v2.hiku_attachments where conversation_id = _hks.id(1, 20)))::text, '0');
  perform _hks.eq('action record kept',
    (select count(*) from screening_v2.hiku_tool_calls where conversation_id = _hks.id(1, 20))::text || '/'
    || (select count(*) from screening_v2.hiku_pending_actions where conversation_id = _hks.id(1, 20))::text || '/'
    || (select count(*) from screening_v2.hiku_test_windows where conversation_id = _hks.id(1, 20))::text || '/'
    || (select count(*) from screening_v2.hiku_reports where conversation_id = _hks.id(1, 20))::text, '4/4/1/1');

  -- The executed action survives the chat, and an early delete of its tool call is refused.
  perform _hks.refused('early delete of an executed action''s tool call',
    format('delete from screening_v2.hiku_tool_calls where id = %L', _hks.id(4, 1)), 'hiku_pending_action_delete_refused');
  -- Past its intended retention (the future 400-day step) the tool call's delete takes its pending action
  -- with it and unlinks the test window, which is kept.
  insert into screening_v2.hiku_tool_calls (id, turn_id, conversation_id, user_id, step, idx, tool, class, args, args_hash, state, started_at)
  values (_hks.id(4, 9), _hks.id(3, 900), _hks.id(1, 20), _hks.id(9, 3), 3, 0, 'testcall.start', 'live', '{}', repeat('f', 64), 'ok',
          now() - interval '401 days');
  -- Built the only way the guard allows: born pending, then walked forward along the decision graph.
  insert into screening_v2.hiku_pending_actions (id, conversation_id, tool_call_id, user_id, tool, args, args_hash, preview, preview_hash,
    created_at, expires_at)
  values (_hks.id(5, 9), _hks.id(1, 20), _hks.id(4, 9), _hks.id(9, 3), 'testcall.start', '{}', repeat('f', 64), '{}', repeat('f', 64),
          now() - interval '401 days', now() - interval '401 days' + interval '10 minutes');
  update screening_v2.hiku_pending_actions
     set state = 'confirmed', decided_by = 'button', decided_at = created_at + interval '1 minute'
   where id = _hks.id(5, 9);
  update screening_v2.hiku_pending_actions set state = 'executed', result = '{"status":"called"}' where id = _hks.id(5, 9);
  update screening_v2.hiku_test_windows set pending_action_id = _hks.id(5, 9) where mapping_id = _hks.id(7, 2);
  delete from screening_v2.hiku_tool_calls where id = _hks.id(4, 9);
  perform _hks.eq('old pending action cascades with its tool call',
    (select count(*) from screening_v2.hiku_pending_actions where id = _hks.id(5, 9))::text, '0');
  perform _hks.eq('window unlinked, kept',
    (select count(*)::text || ':' || bool_and(pending_action_id is null)::text from screening_v2.hiku_test_windows where mapping_id = _hks.id(7, 2)), '1:true');
  raise notice 'hiku 0196: deleting a chat removes messages, turns, steps and attachments and keeps the action record';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 9. 0229: Ask Hiku's own reviews (three tables, storage only)
--    posture; every CHECK by constraint name; the partial unique index and the criteria key; the cascade of a
--    candidate's erasure (reviews and criteria go, the run row stays); no key to sessions or assessments.
--    The views over them are asserted in hiku_read_assert.sql.
-- ═══════════════════════════════════════════════════════════════════════
create table _hks.review_tables (name text primary key);
insert into _hks.review_tables values ('hiku_candidate_reviews'), ('hiku_review_criteria'), ('hiku_review_runs');

do $$
declare r record;
begin
  for r in select name from _hks.review_tables loop
    if not exists (
      select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'screening_v2' and c.relname = r.name and c.relkind = 'r' and c.relrowsecurity
    ) then
      raise exception '0229 posture: % missing or RLS off', r.name;
    end if;
    if exists (select 1 from pg_policies p where p.schemaname = 'screening_v2' and p.tablename = r.name) then
      raise exception '0229 posture: % has a policy', r.name;
    end if;
    if has_table_privilege('anon', 'screening_v2.' || r.name, 'select, insert, update, delete, truncate, references, trigger')
       or has_table_privilege('authenticated', 'screening_v2.' || r.name, 'select, insert, update, delete, truncate, references, trigger') then
      raise exception '0229 posture: a browser role has a privilege on %', r.name;
    end if;
    if exists (
      select 1 from information_schema.role_table_grants g
       where g.table_schema = 'screening_v2' and g.table_name = r.name and g.grantee = 'PUBLIC'
    ) then
      raise exception '0229 posture: PUBLIC has a privilege on %', r.name;
    end if;
    if not has_table_privilege('service_role', 'screening_v2.' || r.name, 'select, insert, update, delete') then
      raise exception '0229 posture: service_role cannot read and write %', r.name;
    end if;
    if has_table_privilege('service_role', 'screening_v2.' || r.name, 'truncate, references, trigger') then
      raise exception '0229 posture: service_role has truncate, references or trigger on %', r.name;
    end if;
    if exists (select 1 from pg_trigger t where t.tgrelid = ('screening_v2.' || r.name)::regclass and not t.tgisinternal) then
      raise exception '0229 posture: % has a trigger', r.name;
    end if;
  end loop;
  -- Only these keys: the candidate (cascade) and the review (cascade). None to call_sessions, assessments or a chat.
  if (select string_agg(x, ',' order by x) from (
        select format('%s->%s:%s', src.relname, dst.relname, k.confdeltype) as x
          from pg_constraint k
          join pg_class src on src.oid = k.conrelid
          join pg_class dst on dst.oid = k.confrelid
         where k.contype = 'f'
           and k.conrelid in (select ('screening_v2.' || name)::regclass from _hks.review_tables)) keys)
     is distinct from 'hiku_candidate_reviews->candidates:c,hiku_review_criteria->hiku_candidate_reviews:c' then
    raise exception '0229 posture: unexpected key set';
  end if;
  -- Nothing existing points at these tables.
  if exists (
    select 1 from pg_constraint k
     where k.contype = 'f' and k.confrelid in (select ('screening_v2.' || name)::regclass from _hks.review_tables)
       and k.conrelid not in (select ('screening_v2.' || name)::regclass from _hks.review_tables)
  ) then
    raise exception '0229 posture: an existing table has a key to a review table';
  end if;
  -- The indexes the later sweeper and the reads rely on.
  if (select count(*) from pg_indexes where schemaname = 'screening_v2' and indexname in (
        'uq_hiku_candidate_reviews_one_current', 'idx_hiku_candidate_reviews_candidate', 'idx_hiku_candidate_reviews_superseded',
        'idx_hiku_candidate_reviews_created', 'idx_hiku_candidate_reviews_run', 'idx_hiku_review_runs_requester',
        'idx_hiku_review_runs_created')) <> 7 then
    raise exception '0229 posture: an index is missing';
  end if;
  if not exists (select 1 from pg_indexes where schemaname = 'screening_v2' and indexname = 'uq_hiku_candidate_reviews_one_current'
                  and indexdef like 'CREATE UNIQUE INDEX%' and indexdef like '%(candidate_id)%'
                  and indexdef like '%WHERE (superseded_at IS NULL)%') then
    raise exception '0229 posture: the unique index is not one current review per candidate (unique on candidate_id where superseded_at is null)';
  end if;
  -- The two partial indexes have the shape the sweeper and the run progress read through.
  if not exists (select 1 from pg_indexes where schemaname = 'screening_v2' and indexname = 'idx_hiku_candidate_reviews_run'
                  and indexdef like '%(run_id)%' and indexdef like '%WHERE (run_id IS NOT NULL)%')
     or not exists (select 1 from pg_indexes where schemaname = 'screening_v2' and indexname = 'idx_hiku_review_runs_requester'
                  and indexdef like '%(requested_by, created_at DESC)%') then
    raise exception '0229 posture: a run or requester index has the wrong shape';
  end if;
  -- The one write path: plain plpgsql, SECURITY INVOKER, no SET clause (the migration role is not a superuser),
  -- executable by service_role only.
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2' and p.proname = 'hiku_review_store'
       and p.prolang = (select oid from pg_language where lanname = 'plpgsql')
       and not p.prosecdef and p.proconfig is null
       and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute')
       and has_function_privilege('service_role', p.oid, 'execute')
       and not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0)
  ) then
    raise exception '0229 posture: hiku_review_store is not a plain invoker function executable by service_role only';
  end if;
  raise notice 'hiku 0229: posture ok (3 tables RLS on, no policy, service_role select/insert/update/delete only; keys: candidate and review only; indexes)';
end $$;

-- The browser roles cannot read the tables (a mutation check: this fails if a grant to them appears).
grant usage on schema _hks to anon, authenticated;
grant execute on all functions in schema _hks to anon, authenticated;
set local role anon;
select _hks.rejects('anon reads reviews', 'select count(*) from screening_v2.hiku_candidate_reviews', '42501', null);
select _hks.rejects('anon reads criteria', 'select count(*) from screening_v2.hiku_review_criteria', '42501', null);
select _hks.rejects('anon reads runs', 'select count(*) from screening_v2.hiku_review_runs', '42501', null);
select _hks.rejects('anon stores a review', $q$select screening_v2.hiku_review_store('{}'::jsonb, '[]'::jsonb)$q$, '42501', null);
reset role;
set local role authenticated;
select _hks.rejects('authenticated reads reviews', 'select count(*) from screening_v2.hiku_candidate_reviews', '42501', null);
select _hks.rejects('authenticated stores a review', $q$select screening_v2.hiku_review_store('{}'::jsonb, '[]'::jsonb)$q$, '42501', null);
select _hks.rejects('authenticated writes runs', 'insert into screening_v2.hiku_review_runs (requested_by, candidate_count) values (gen_random_uuid(), 1)', '42501', null);
reset role;

-- Fixture: two candidates (invented), one review with two criteria, one run. session_id and assessment_id are
-- uuids that exist nowhere: no key holds them.
insert into screening_v2.candidates (id, name, email, status) values
  ('02290000-0000-4000-8000-0000000000c1', 'Review Example', 'review.example@example.test', 'screened'),
  ('02290000-0000-4000-8000-0000000000c2', 'Other Example', 'other.example@example.test', 'screened');
insert into screening_v2.hiku_candidate_reviews
  (id, candidate_id, session_id, assessment_id, assessment_revision, packet_sha256, packet_version, reviewer_prompt_sha256,
   model, effort, verdict, scorer_recommendation, agreement, confidence, metrics, summary)
values ('02290000-0000-4000-8000-0000000000a1', '02290000-0000-4000-8000-0000000000c1', gen_random_uuid(),
        '02290000-0000-4000-8000-0000000000b1', 1, repeat('a', 64), 1, repeat('b', 64),
        'claude-opus-5-5', 'medium', 'select', 'advance', 'agrees', 'high',
        '[{"key":"communication","level":3,"finding":"Clear.","evidence":[]}]'::jsonb, 'Answered every question clearly.'),
       ('02290000-0000-4000-8000-0000000000a2', '02290000-0000-4000-8000-0000000000c2', gen_random_uuid(),
        '02290000-0000-4000-8000-0000000000b2', 1, repeat('a', 64), 1, repeat('b', 64),
        'claude-opus-5-5', 'medium', 'cannot_judge', null, 'not_comparable', 'low', '[]'::jsonb, '');
insert into screening_v2.hiku_review_criteria (review_id, criterion_key, label, result, finding, confidence)
values ('02290000-0000-4000-8000-0000000000a1', 'night_shift_ok', 'Okay with night shifts', 'meets', 'Said yes.', 'high'),
       ('02290000-0000-4000-8000-0000000000a1', 'custom:0123456789ab', 'Has edtech sales experience', 'unclear', '', 'low');
insert into screening_v2.hiku_review_runs (id, requested_by, candidate_count, criteria)
values ('02290000-0000-4000-8000-0000000000d1', gen_random_uuid(), 2, '["night_shift_ok"]'::jsonb);

-- Every CHECK rejects a bad value, by name (an UPDATE runs the same checks as an INSERT).
do $$
declare
  v_rev text := '02290000-0000-4000-8000-0000000000a1';
  v_crit text := '02290000-0000-4000-8000-0000000000a1';
  v_run text := '02290000-0000-4000-8000-0000000000d1';
begin
  perform _hks.rejects('revision', format('update screening_v2.hiku_candidate_reviews set assessment_revision = 0 where id = %L', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_revision');
  perform _hks.rejects('packet sha', format('update screening_v2.hiku_candidate_reviews set packet_sha256 = %L where id = %L', 'XYZ', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_packet_sha');
  perform _hks.rejects('prompt sha', format('update screening_v2.hiku_candidate_reviews set reviewer_prompt_sha256 = %L where id = %L', repeat('A', 64), v_rev), 'check_violation', 'chk_hiku_candidate_reviews_prompt_sha');
  perform _hks.rejects('packet version', format('update screening_v2.hiku_candidate_reviews set packet_version = 0 where id = %L', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_packet_version');
  perform _hks.rejects('model', format('update screening_v2.hiku_candidate_reviews set model = %L where id = %L', '', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_model');
  perform _hks.rejects('effort', format('update screening_v2.hiku_candidate_reviews set effort = %L where id = %L', repeat('x', 21), v_rev), 'check_violation', 'chk_hiku_candidate_reviews_effort');
  perform _hks.rejects('verdict', format('update screening_v2.hiku_candidate_reviews set verdict = %L where id = %L', 'maybe', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_verdict');
  perform _hks.rejects('scorer', format('update screening_v2.hiku_candidate_reviews set scorer_recommendation = %L where id = %L', 'human_review', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_scorer');
  perform _hks.rejects('agreement', format('update screening_v2.hiku_candidate_reviews set agreement = %L where id = %L', 'override', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_agreement');
  perform _hks.rejects('confidence', format('update screening_v2.hiku_candidate_reviews set confidence = %L where id = %L', 'certain', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_confidence');
  perform _hks.rejects('basis not an object', format('update screening_v2.hiku_candidate_reviews set confidence_basis = %L::jsonb where id = %L', '[]', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_basis');
  perform _hks.rejects('basis over 4 KB', format('update screening_v2.hiku_candidate_reviews set confidence_basis = jsonb_build_object(%L, repeat(%L, 4100)) where id = %L', 'k', 'x', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_basis');
  perform _hks.rejects('metrics not an array', format('update screening_v2.hiku_candidate_reviews set metrics = %L::jsonb where id = %L', '{}', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_metrics');
  perform _hks.rejects('metrics over 32 KB', format('update screening_v2.hiku_candidate_reviews set metrics = (select jsonb_agg(repeat(%L, 100)) from generate_series(1, 400)) where id = %L', 'x', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_metrics');
  perform _hks.rejects('criteria seen', format('update screening_v2.hiku_candidate_reviews set criteria_seen = array_fill(%L::text, array[17]) where id = %L', 'night_shift_ok', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_criteria_seen');
  perform _hks.rejects('summary over 600', format('update screening_v2.hiku_candidate_reviews set summary = repeat(%L, 601) where id = %L', 'x', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_summary');
  perform _hks.rejects('quotes dropped', format('update screening_v2.hiku_candidate_reviews set quotes_dropped = -1 where id = %L', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_dropped');
  perform _hks.rejects('cost', format('update screening_v2.hiku_candidate_reviews set cost_usd = -0.01 where id = %L', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_cost');
  perform _hks.rejects('superseded before created', format('update screening_v2.hiku_candidate_reviews set superseded_at = created_at - interval %L where id = %L', '1 second', v_rev), 'check_violation', 'chk_hiku_candidate_reviews_superseded');
  -- The limits themselves are allowed.
  update screening_v2.hiku_candidate_reviews set summary = repeat('x', 600), metrics = (select jsonb_agg(repeat('x', 100)) from generate_series(1, 300)),
         confidence_basis = jsonb_build_object('k', repeat('x', 4000)) where id = v_rev::uuid;
  update screening_v2.hiku_candidate_reviews set summary = 'Answered every question clearly.', metrics = '[{"key":"communication","level":3,"finding":"Clear.","evidence":[]}]'::jsonb,
         confidence_basis = '{}'::jsonb where id = v_rev::uuid;

  perform _hks.rejects('criterion key outside the list', format('update screening_v2.hiku_review_criteria set criterion_key = %L where review_id = %L and criterion_key = %L', 'age_under_30', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_key');
  perform _hks.rejects('custom key must be 12 hex', format('update screening_v2.hiku_review_criteria set criterion_key = %L where review_id = %L and criterion_key = %L', 'custom:xyz', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_key');
  perform _hks.rejects('label empty', format('update screening_v2.hiku_review_criteria set label = %L where review_id = %L and criterion_key = %L', '', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_label');
  perform _hks.rejects('label over 120', format('update screening_v2.hiku_review_criteria set label = repeat(%L, 121) where review_id = %L and criterion_key = %L', 'x', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_label');
  perform _hks.rejects('result', format('update screening_v2.hiku_review_criteria set result = %L where review_id = %L and criterion_key = %L', 'no', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_result');
  perform _hks.rejects('finding over 300', format('update screening_v2.hiku_review_criteria set finding = repeat(%L, 301) where review_id = %L and criterion_key = %L', 'x', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_finding');
  perform _hks.rejects('evidence not an array', format('update screening_v2.hiku_review_criteria set evidence = %L::jsonb where review_id = %L and criterion_key = %L', '{}', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_evidence');
  perform _hks.rejects('evidence over 8 KB', format('update screening_v2.hiku_review_criteria set evidence = (select jsonb_agg(repeat(%L, 100)) from generate_series(1, 90)) where review_id = %L and criterion_key = %L', 'x', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_evidence');
  perform _hks.rejects('criteria confidence', format('update screening_v2.hiku_review_criteria set confidence = %L where review_id = %L and criterion_key = %L', 'sure', v_crit, 'night_shift_ok'), 'check_violation', 'chk_hiku_review_criteria_confidence');

  perform _hks.rejects('run count over 100', format('update screening_v2.hiku_review_runs set candidate_count = 101 where id = %L', v_run), 'check_violation', 'chk_hiku_review_runs_count');
  perform _hks.rejects('run criteria not an array', format('update screening_v2.hiku_review_runs set criteria = %L::jsonb where id = %L', '{}', v_run), 'check_violation', 'chk_hiku_review_runs_criteria');
  perform _hks.rejects('run criteria over 8 KB', format('update screening_v2.hiku_review_runs set criteria = (select jsonb_agg(repeat(%L, 100)) from generate_series(1, 90)) where id = %L', 'x', v_run), 'check_violation', 'chk_hiku_review_runs_criteria');
  perform _hks.rejects('run status', format('update screening_v2.hiku_review_runs set status = %L where id = %L', 'paused', v_run), 'check_violation', 'chk_hiku_review_runs_status');
  perform _hks.rejects('run cost', format('update screening_v2.hiku_review_runs set cost_usd = -1 where id = %L', v_run), 'check_violation', 'chk_hiku_review_runs_cost');
  raise notice 'hiku 0229: every CHECK rejects a bad value, and the limits themselves are allowed';
end $$;

-- Uniqueness: ONE current review per candidate, whatever else differs (assessment, reviewer prompt, packet layout);
-- a superseded row frees the place; one row per criterion of a review.
do $$
declare v_dup text := $q$
  insert into screening_v2.hiku_candidate_reviews
    (candidate_id, session_id, assessment_id, assessment_revision, packet_sha256, packet_version, reviewer_prompt_sha256, model, effort, verdict, agreement, confidence)
  values ('02290000-0000-4000-8000-0000000000c1', gen_random_uuid(), gen_random_uuid(), 3, repeat('c', 64), 2, repeat('d', 64),
          'claude-opus-5-5', 'medium', 'reject', 'agrees', 'medium') $q$;
begin
  perform _hks.rejects('a second current review of the same candidate (new assessment, prompt and packet version too)', v_dup, 'unique_violation', 'uq_hiku_candidate_reviews_one_current');
  -- Superseding the first frees the place.
  update screening_v2.hiku_candidate_reviews set superseded_at = now() where id = '02290000-0000-4000-8000-0000000000a1';
  execute v_dup;
  -- ... and the new row is now the one current review: a third is refused again.
  perform _hks.rejects('a third current review while the second stands', v_dup, 'unique_violation', 'uq_hiku_candidate_reviews_one_current');
  perform _hks.rejects('a criterion twice in one review',
    $q$insert into screening_v2.hiku_review_criteria (review_id, criterion_key, label, result, confidence)
       values ('02290000-0000-4000-8000-0000000000a1', 'night_shift_ok', 'Night shifts', 'meets', 'high')$q$,
    'unique_violation', 'uq_hiku_review_criteria_key');
  -- Put the fixture back as it was.
  delete from screening_v2.hiku_candidate_reviews
   where candidate_id = '02290000-0000-4000-8000-0000000000c1' and id <> '02290000-0000-4000-8000-0000000000a1';
  update screening_v2.hiku_candidate_reviews set superseded_at = null where id = '02290000-0000-4000-8000-0000000000a1';
  raise notice 'hiku 0229: one current review per candidate, a superseded row frees the place, one row per criterion';
end $$;

-- A candidate's erasure: their reviews and, through the review key, their criteria go; another candidate's stay;
-- the run row (no key to a candidate) stays; the same holds when a review is deleted on its own.
do $$
begin
  perform _hks.eq('before: 2 reviews, 2 criteria, 1 run',
    (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id::text like '02290000-%')::text || '/'
    || (select count(*) from screening_v2.hiku_review_criteria)::text || '/'
    || (select count(*) from screening_v2.hiku_review_runs where id = '02290000-0000-4000-8000-0000000000d1')::text, '2/2/1');
  delete from screening_v2.candidates where id = '02290000-0000-4000-8000-0000000000c1';
  perform _hks.eq('after the erasure of candidate 1: its review and criteria are gone, the other review and the run stay',
    (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id::text like '02290000-%')::text || '/'
    || (select count(*) from screening_v2.hiku_review_criteria)::text || '/'
    || (select count(*) from screening_v2.hiku_review_runs where id = '02290000-0000-4000-8000-0000000000d1')::text, '1/0/1');
  raise notice 'hiku 0229: a candidate''s erasure cascades to their reviews and criteria and leaves the run row';
end $$;

-- hiku_review_store: the one write path (as the API's role, service_role).
create function _hks.rv(p_candidate uuid, p_n int) returns jsonb language sql as $$
  select jsonb_build_object(
    'candidate_id', p_candidate, 'session_id', gen_random_uuid(), 'assessment_id', gen_random_uuid(), 'assessment_revision', 1,
    'packet_sha256', repeat('a', 64), 'packet_version', p_n, 'reviewer_prompt_sha256', repeat('b', 64),
    'model', 'claude-opus-5-5', 'effort', 'medium', 'verdict', 'select', 'scorer_recommendation', 'advance',
    'agreement', 'agrees', 'confidence', 'high', 'confidence_basis', jsonb_build_object('answered_ratio', 1),
    'metrics', '[{"key":"communication","level":3,"finding":"Clear.","evidence":[]}]'::jsonb,
    'criteria_seen', jsonb_build_array('night_shift_ok'), 'summary', 'Review ' || p_n, 'quotes_dropped', 0,
    'injection_seen', false, 'run_id', gen_random_uuid(), 'cost_usd', 0.12)
$$;
create function _hks.crit(p_key text) returns jsonb language sql as $$
  select jsonb_build_array(
    jsonb_build_object('criterion_key', 'night_shift_ok', 'label', 'Okay with night shifts', 'result', 'meets', 'finding', 'Said yes.', 'evidence', '[{"turn":4,"quote":"night is fine"}]'::jsonb, 'confidence', 'high'),
    jsonb_build_object('criterion_key', p_key, 'label', 'Ready to join soon', 'result', 'not_asked', 'confidence', 'low'))
$$;
grant usage on schema _hks to service_role;
grant execute on all functions in schema _hks to service_role;
grant insert on _hks.exercised to service_role;

insert into screening_v2.candidates (id, name, email, status) values
  ('02290000-0000-4000-8000-0000000000c3', 'Store Example', 'store.example@example.test', 'screened'),
  ('02290000-0000-4000-8000-0000000000c4', 'Erasure Example', 'erasure.example@example.test', 'screened'),
  ('02290000-0000-4000-8000-0000000000c5', 'Restricted Example', 'restricted.example@example.test', 'screened');
insert into screening_v2.data_subject_requests (candidate_id, request_type, request_status, requested_by)
values ('02290000-0000-4000-8000-0000000000c4', 'delete', 'pending', '02290000-0000-4000-8000-0000000000a1'),
       ('02290000-0000-4000-8000-0000000000c5', 'restrict', 'in_progress', '02290000-0000-4000-8000-0000000000a1');

set local role service_role;
do $$
declare
  v_first uuid;
  v_second uuid;
  v_c3 text := '02290000-0000-4000-8000-0000000000c3';
begin
  -- Happy path: one current review with its two criteria, created and (not yet) superseded by the database clock.
  v_first := screening_v2.hiku_review_store(_hks.rv(v_c3::uuid, 1), _hks.crit('notice_ready_to_join'));
  perform _hks.eq('store: one current review and two criteria',
    (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id = v_c3::uuid and superseded_at is null and id = v_first)::text || '/'
    || (select count(*) from screening_v2.hiku_review_criteria where review_id = v_first)::text, '1/2');
  perform _hks.eq('store: columns as sent (defaults for the rest)',
    (select r.verdict || '/' || r.packet_version || '/' || r.summary || '/' || r.blind::text || '/' || r.injection_seen::text || '/' || array_to_string(r.criteria_seen, ',') from screening_v2.hiku_candidate_reviews r where r.id = v_first),
    'select/1/Review 1/true/false/night_shift_ok');

  -- A second store supersedes the first and keeps its criteria as history; exactly one row stays current.
  v_second := screening_v2.hiku_review_store(_hks.rv(v_c3::uuid, 2), '[]'::jsonb);
  perform _hks.eq('store: the second supersedes the first', (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id = v_c3::uuid and superseded_at is null)::text || '/'
    || (select (superseded_at is not null and superseded_at >= created_at)::text from screening_v2.hiku_candidate_reviews where id = v_first) || '/'
    || (select (superseded_at is null)::text from screening_v2.hiku_candidate_reviews where id = v_second) || '/'
    || (select count(*) from screening_v2.hiku_review_criteria where review_id = v_first)::text || '/'
    || (v_first <> v_second)::text, '1/true/true/2/true');
  -- Null criteria are none.
  perform screening_v2.hiku_review_store(_hks.rv(v_c3::uuid, 3), null);
  perform _hks.eq('store: still one current review after a third', (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id = v_c3::uuid and superseded_at is null)::text || '/'
    || (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id = v_c3::uuid)::text, '1/3');

  -- Refusals store nothing: a pending deletion request, a fulfilled restriction, a candidate that does not exist, bad arguments.
  perform _hks.rejects('store for a candidate with a pending deletion request', format('select screening_v2.hiku_review_store(%L::jsonb, %L::jsonb)', _hks.rv('02290000-0000-4000-8000-0000000000c4', 1), '[]'), '55000', null);
  perform _hks.rejects('store for a candidate with an in-progress restriction', format('select screening_v2.hiku_review_store(%L::jsonb, %L::jsonb)', _hks.rv('02290000-0000-4000-8000-0000000000c5', 1), '[]'), '55000', null);
  perform _hks.rejects('store for a candidate that does not exist', format('select screening_v2.hiku_review_store(%L::jsonb, %L::jsonb)', _hks.rv(gen_random_uuid(), 1), '[]'), 'P0002', null);
  perform _hks.rejects('store without a candidate', $q$select screening_v2.hiku_review_store('{"verdict":"select"}'::jsonb, '[]'::jsonb)$q$, '22023', null);
  perform _hks.rejects('store with criteria that are not an array', format('select screening_v2.hiku_review_store(%L::jsonb, %L::jsonb)', _hks.rv(v_c3::uuid, 4), '{}'), '22023', null);
  perform _hks.eq('the refusals stored nothing, and the erased candidates have no review',
    (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id in ('02290000-0000-4000-8000-0000000000c4', '02290000-0000-4000-8000-0000000000c5'))::text || '/'
    || (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id = v_c3::uuid and superseded_at is null)::text, '0/1');
end $$;

-- A bad criteria row rolls the whole store back: the current review stays current and no new row exists.
do $$
declare
  v_c3 uuid := '02290000-0000-4000-8000-0000000000c3';
  v_before uuid := (select id from screening_v2.hiku_candidate_reviews where candidate_id = '02290000-0000-4000-8000-0000000000c3' and superseded_at is null);
  v_rows int := (select count(*) from screening_v2.hiku_candidate_reviews where candidate_id = '02290000-0000-4000-8000-0000000000c3');
  v_crit int := (select count(*) from screening_v2.hiku_review_criteria);
begin
  perform _hks.rejects('a criteria row outside the closed list', format('select screening_v2.hiku_review_store(%L::jsonb, %L::jsonb)', _hks.rv(v_c3, 5), _hks.crit('age_under_30')), 'check_violation', 'chk_hiku_review_criteria_key');
  perform _hks.rejects('a review row that breaks a CHECK', format('select screening_v2.hiku_review_store(%L::jsonb, %L::jsonb)', (_hks.rv(v_c3, 5) || '{"verdict":"maybe"}'::jsonb), '[]'), 'check_violation', 'chk_hiku_candidate_reviews_verdict');
  perform _hks.eq('nothing changed: same current review, same number of rows and criteria',
    ((select id from screening_v2.hiku_candidate_reviews where candidate_id = v_c3 and superseded_at is null) = v_before)::text || '/'
    || ((select count(*) from screening_v2.hiku_candidate_reviews where candidate_id = v_c3) = v_rows)::text || '/'
    || ((select count(*) from screening_v2.hiku_review_criteria) = v_crit)::text, 'true/true/true');
  raise notice 'hiku 0229: hiku_review_store stores, supersedes, refuses during an erasure and rolls back as a whole';
end $$;
reset role;

do $$ begin raise notice 'hiku 0196: ALL ASSERTIONS PASSED'; end $$;

rollback;
