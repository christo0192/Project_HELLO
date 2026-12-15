-- 0203 (M047 R71, dark): the change log of Ask Hiku. Owner, 2026-12-15: "ask it to write to ashby only after
-- you click confirm and make sure to add logs of these important changes came from which account".
--
-- WHAT. One new table, screening_v2.hiku_change_log, and one function. Nothing existing is changed.
--   * hiku_change_log: one row per change made through Hiku: every confirmed live action (Ashby notes and stage
--     moves, putting a job live or pausing it, Lexy on a job, the halt of all calling and its clearing) and every
--     saved draft (agent created / changed / copied, scorecard set, metric created). The account is stored AS IT
--     WAS (id, e-mail, role): no key to auth.users, so the row survives the account being removed.
--     A confirmed action's row is written BEFORE it runs (outcome `started`) and completed after it (done,
--     different, failed, unclear, not_run); an `unclear` row may settle later (done, different, failed). A saved
--     draft's row is written after the save, with the read-back's outcome.
--   * hiku_change_log_erase_candidate(candidate id, Ashby candidate id): a candidate's erasure (lib/dsar.ts)
--     blanks the name, the note excerpt and the before / after text of that candidate's rows and keeps the rows.
--
-- APPEND ONLY. A BEFORE UPDATE OR DELETE trigger refuses every delete and every update except (1) completing a
-- row (started or unclear -> an outcome; only outcome, outcome_code, completed_at and after_text change) and (2)
-- the erasure blanking (erased_at set once; target_name, detail, before_text and after_text become null; nothing
-- else changes). service_role gets select, insert and update (the trigger narrows update), never delete.
--
-- KEYS. None to an existing table (ids are plain values), so no lock on any existing table. RLS on, no policy:
-- only the service role reads it, through the admin-only routes. Idempotent.

create table if not exists screening_v2.hiku_change_log (
  id                    uuid primary key default gen_random_uuid(),
  created_at            timestamptz not null default now(),
  completed_at          timestamptz,
  source                text not null,
  action                text not null,
  pending_action_id     uuid,
  tool_call_id          uuid,
  conversation_id       uuid,
  actor_id              uuid not null,
  actor_email           text,
  actor_role            text not null,
  client_ip             text,
  target_kind           text,
  target_id             text,
  target_name           text,
  candidate_id          uuid,
  ashby_candidate_id    text,
  ashby_application_id  text,
  ashby_job_id          text,
  before_text           text,
  after_text            text,
  detail                text,
  outcome               text not null,
  outcome_code          text,
  erased_at             timestamptz,
  -- A confirmed Ashby write claims its row once, in the database, right before it calls Ashby (one write per row).
  claimed_at            timestamptz,
  constraint chk_hiku_change_log_source check (source in ('confirm', 'draft')),
  constraint chk_hiku_change_log_action check (action ~ '^[a-z][a-z0-9_]{0,40}(\.[a-z][a-z0-9_]{0,40}){0,2}$'),
  constraint chk_hiku_change_log_role check (actor_role in ('admin', 'interviewer', 'viewer')),
  constraint chk_hiku_change_log_email check (actor_email is null or length(actor_email) <= 320),
  constraint chk_hiku_change_log_ip check (client_ip is null or length(client_ip) <= 64),
  constraint chk_hiku_change_log_target_kind check (target_kind is null or target_kind in ('candidate', 'application', 'job', 'mapping', 'agent', 'scorecard', 'metric', 'calling')),
  constraint chk_hiku_change_log_lengths check (
    (target_id is null or length(target_id) <= 256) and (target_name is null or length(target_name) <= 200)
    and (ashby_candidate_id is null or length(ashby_candidate_id) <= 256)
    and (ashby_application_id is null or length(ashby_application_id) <= 256)
    and (ashby_job_id is null or length(ashby_job_id) <= 256)
    and (before_text is null or length(before_text) <= 300) and (after_text is null or length(after_text) <= 300)
    and (detail is null or length(detail) <= 200) and (outcome_code is null or outcome_code ~ '^[a-z][a-z0-9_]{0,63}$')),
  constraint chk_hiku_change_log_outcome check (outcome in ('started', 'done', 'different', 'failed', 'unclear', 'not_run')),
  constraint chk_hiku_change_log_completed check ((outcome = 'started') = (completed_at is null)),
  constraint chk_hiku_change_log_confirm_key check (source <> 'confirm' or pending_action_id is not null)
);

comment on table screening_v2.hiku_change_log is
  'Ask Hiku (0203): every change made through Hiku, by account as it was then. Append only (trigger trg_hiku_change_log_guard).';

alter table screening_v2.hiku_change_log add column if not exists claimed_at timestamptz;

create unique index if not exists uq_hiku_change_log_tool_call on screening_v2.hiku_change_log (tool_call_id) where source = 'confirm' and tool_call_id is not null;
create unique index if not exists uq_hiku_change_log_pending_action on screening_v2.hiku_change_log (pending_action_id) where pending_action_id is not null;
create index if not exists idx_hiku_change_log_created on screening_v2.hiku_change_log (created_at desc);
create index if not exists idx_hiku_change_log_actor on screening_v2.hiku_change_log (actor_id, created_at desc);
create index if not exists idx_hiku_change_log_candidate on screening_v2.hiku_change_log (candidate_id) where candidate_id is not null;
create index if not exists idx_hiku_change_log_ashby_candidate on screening_v2.hiku_change_log (ashby_candidate_id) where ashby_candidate_id is not null;

alter table screening_v2.hiku_change_log enable row level security;

create or replace function screening_v2.hiku_change_log_guard()
returns trigger
language plpgsql
set search_path = screening_v2, pg_temp
as $fn$
declare
  v_free_complete constant text[] := array['outcome', 'outcome_code', 'completed_at'];
  v_free_erase constant text[] := array['target_name', 'detail', 'before_text', 'after_text', 'erased_at'];
begin
  if tg_op = 'DELETE' then
    raise exception 'hiku_change_log is append only' using errcode = '42501';
  end if;
  -- (2) the erasure blanking, once
  if old.erased_at is null and new.erased_at is not null then
    if new.target_name is not null or new.detail is not null or new.before_text is not null or new.after_text is not null
       or (to_jsonb(new) - v_free_erase) is distinct from (to_jsonb(old) - v_free_erase) then
      raise exception 'hiku_change_log erasure may only blank the text' using errcode = '42501';
    end if;
    return new;
  end if;
  -- (3) the one claim of a started row (an Ashby write, right before it is sent): claimed_at null -> a time
  if old.outcome = 'started' and old.claimed_at is null and new.claimed_at is not null
     and (to_jsonb(new) - 'claimed_at') is not distinct from (to_jsonb(old) - 'claimed_at') then
    return new;
  end if;
  -- (1) completing a started or unclear row (outcome, code and time only)
  if old.outcome in ('started', 'unclear') and new.outcome in ('done', 'different', 'failed', 'unclear', 'not_run')
     and not (old.outcome = 'unclear' and new.outcome in ('unclear', 'not_run'))
     and (to_jsonb(new) - v_free_complete) is not distinct from (to_jsonb(old) - v_free_complete) then
    return new;
  end if;
  raise exception 'hiku_change_log is append only' using errcode = '42501';
end
$fn$;

drop trigger if exists trg_hiku_change_log_guard on screening_v2.hiku_change_log;
create trigger trg_hiku_change_log_guard
  before update or delete on screening_v2.hiku_change_log
  for each row execute function screening_v2.hiku_change_log_guard();

create or replace function screening_v2.hiku_change_log_erase_candidate(p_candidate_id uuid, p_ashby_candidate_id text default null)
returns integer
language sql
security invoker
set search_path = screening_v2, pg_temp
as $fn$
  with erased as (
    update screening_v2.hiku_change_log
       set target_name = null, detail = null, before_text = null, after_text = null, erased_at = now()
     where erased_at is null
       and ((p_candidate_id is not null and candidate_id = p_candidate_id)
         or (p_ashby_candidate_id is not null and ashby_candidate_id = p_ashby_candidate_id))
    returning 1
  )
  select count(*)::integer from erased
$fn$;

comment on function screening_v2.hiku_change_log_erase_candidate(uuid, text) is
  'Candidate erasure (lib/dsar.ts, before the candidate delete): blanks the name and text of that candidate''s change-log rows, keeps the rows.';

revoke all on table screening_v2.hiku_change_log from public, anon, authenticated, service_role;
grant select, insert, update on table screening_v2.hiku_change_log to service_role;
revoke all on function screening_v2.hiku_change_log_guard() from public, anon, authenticated, service_role;
revoke all on function screening_v2.hiku_change_log_erase_candidate(uuid, text) from public, anon, authenticated;
grant execute on function screening_v2.hiku_change_log_erase_candidate(uuid, text) to service_role;

-- The migration fails unless the grants above took effect: the table is service_role's only (select, insert,
-- update; never delete or truncate), the trigger function is nobody's to call, the erase function is
-- service_role's only; PUBLIC holds no ACL entry on any of them (a NULL ACL means PUBLIC's defaults).
do $$
declare
  v_tab regclass := 'screening_v2.hiku_change_log'::regclass;
  v_guard regprocedure := 'screening_v2.hiku_change_log_guard()'::regprocedure;
  v_erase regprocedure := 'screening_v2.hiku_change_log_erase_candidate(uuid, text)'::regprocedure;
  v_role text;
begin
  if exists (select 1 from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a where c.oid = v_tab and a.grantee = 0) then
    raise exception 'hiku_change_log: PUBLIC holds a privilege on the table';
  end if;
  if exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where p.oid in (v_guard, v_erase) and a.grantee = 0) then
    raise exception 'hiku_change_log: PUBLIC may execute one of its functions';
  end if;
  foreach v_role in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = v_role) and (
         has_table_privilege(v_role, v_tab, 'SELECT') or has_table_privilege(v_role, v_tab, 'INSERT')
      or has_table_privilege(v_role, v_tab, 'UPDATE') or has_table_privilege(v_role, v_tab, 'DELETE')
      or has_function_privilege(v_role, v_guard, 'EXECUTE') or has_function_privilege(v_role, v_erase, 'EXECUTE')) then
      raise exception 'hiku_change_log: % holds a privilege it must not', v_role;
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') and (
       not has_table_privilege('service_role', v_tab, 'SELECT') or not has_table_privilege('service_role', v_tab, 'INSERT')
    or not has_table_privilege('service_role', v_tab, 'UPDATE') or has_table_privilege('service_role', v_tab, 'DELETE')
    or has_table_privilege('service_role', v_tab, 'TRUNCATE')
    or has_function_privilege('service_role', v_guard, 'EXECUTE') or not has_function_privilege('service_role', v_erase, 'EXECUTE')) then
    raise exception 'hiku_change_log: service_role privileges are not exactly select, insert, update and the erase function';
  end if;
end
$$;

notify pgrst, 'reload schema';
