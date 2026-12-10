-- 0169_phone_bot_types.sql
--
-- PHONE BOT TYPES (owner, 2026-12-09): every phone-screening agent gets a bot
-- type chosen first in the agent editor.
--
--   cold          sourced candidates who may not know Interview Kickstart
--                 (the PR #538 opener, unchanged)
--   warm          candidates who applied to Interview Kickstart
--   reactivation  candidates Interview Kickstart was in touch with before,
--                 for a role that has opened up again
--   NULL          not chosen: today's call, byte for byte
--
-- 1. `roles.bot_type` (NULL by default) with two checks: the three values only,
--    and never on an R1 role-play agent (`interview_kind` set).
-- 2. Backfill: an agent with the 0168 opener on (`interest_check = true`) is
--    the cold bot. Every other agent stays NULL (today's call). R1 rows are
--    never touched.
-- 3. `interest_check` becomes a mirror of (bot_type = 'cold'), kept in step by
--    a BEFORE trigger so an older API, worker or browser tab that still reads
--    or writes `interest_check` keeps working in any deploy order. The trigger
--    fires only on insert or on an update that names one of the two columns;
--    a title or question edit never fires it.
--
-- No phone function, Ashby table or candidate data is touched.

alter table screening_v2.roles add column if not exists bot_type text null;

-- NOT VALID then VALIDATE (repo precedent 0115): roles is small.
alter table screening_v2.roles drop constraint if exists chk_roles_bot_type;
alter table screening_v2.roles
  add constraint chk_roles_bot_type
    check (bot_type is null or bot_type in ('cold', 'warm', 'reactivation')) not valid;
alter table screening_v2.roles validate constraint chk_roles_bot_type;

-- R1 role-play agents never carry a phone bot type.
alter table screening_v2.roles drop constraint if exists chk_roles_bot_type_not_r1;
alter table screening_v2.roles
  add constraint chk_roles_bot_type_not_r1
    check (bot_type is null or interview_kind is null) not valid;
alter table screening_v2.roles validate constraint chk_roles_bot_type_not_r1;

comment on column screening_v2.roles.bot_type is
  '0169: the phone opener for this agent: cold | warm | reactivation; NULL = not chosen (today''s call). '
  'interest_check mirrors (bot_type = ''cold'') through trg_roles_bot_type_sync.';

-- Backfill: the 0168 opener is the cold bot.
update screening_v2.roles
   set bot_type = 'cold'
 where interest_check
   and interview_kind is null
   and bot_type is null;

create or replace function screening_v2.roles_bot_type_sync()
returns trigger language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if tg_op = 'INSERT' then
    if new.bot_type is not null then
      new.interest_check := (new.bot_type = 'cold');
    elsif new.interest_check and new.interview_kind is null then
      -- an older client created the agent with the 0168 checkbox ticked
      new.bot_type := 'cold';
    end if;
  elsif new.bot_type is distinct from old.bot_type then
    new.interest_check := coalesce(new.bot_type = 'cold', false);
  elsif new.interest_check is distinct from old.interest_check then
    -- an older client toggled the 0168 checkbox
    new.bot_type := case
      when new.interest_check and new.interview_kind is null then 'cold'
      when old.bot_type = 'cold' then null
      else old.bot_type
    end;
  end if;
  return new;
end;
$$;

revoke all on function screening_v2.roles_bot_type_sync() from public, anon, authenticated;

drop trigger if exists trg_roles_bot_type_sync on screening_v2.roles;
create trigger trg_roles_bot_type_sync
  before insert or update of bot_type, interest_check on screening_v2.roles
  for each row execute function screening_v2.roles_bot_type_sync();
