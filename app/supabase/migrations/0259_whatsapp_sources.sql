-- 0259_whatsapp_sources.sql
--
-- SOURCES (M067, slice 1 of 6): web pages and files staff add in "Bot knowledge", read into sections. Staff
-- review the sections and press Make live; Christy and Lexy may then answer from them on WhatsApp.
--
-- WHAT IT ADDS:
--   §1 constants and small helpers (limits, read times, the text check, the section fingerprint).
--   §2 tables: whatsapp_source_settings (one row, OFF), whatsapp_sources, whatsapp_source_versions (at most
--      one 'live' and one 'waiting' per source), whatsapp_source_sections, whatsapp_source_events (audit,
--      codes and counts only, append only; it outlives the source it names).
--   §3 comparing two readings (which section is the same, changed or new, and which choice carries over) and
--      the JSON every staff answer uses.
--   §4 staff functions, admins only: list, get, overview, add, read again, section on / off, make live, edit
--      live, keep the old text, choose the job again, archive, restore, delete, the switch.
--   §5 the reader: read start, done, failed, and the daily check's claim.
--   §6 the bot reads: whatsapp_source_for_thread (Christy), whatsapp_source_for_invite (Lexy), and
--      whatsapp_source_try (Try it, reads only).
--
-- THE THREE RULES THIS FILE CARRIES:
--   1. A bot read returns only sections that are on, of the LIVE version, of a source that is not archived and
--      whose job is still set up, and only while "Bot knowledge" and "Sources" are both on. Only
--      whatsapp_source_make_live ever makes a version live. The service role can read these tables but not
--      write them: every write goes through a function below.
--   2. Make live names the waiting version AND the row version on the screen. A new reading changes the first,
--      a section another admin switched changes the second: either way nothing is published.
--   3. A section with a held line, or with text that was hidden on the page, starts off. Text with a link, an
--      email, a phone number or an invisible character is never stored where a bot reads.
--
-- NEVER ON = TODAY. No earlier function is re-declared and no earlier table is altered. The switch is seeded
-- OFF, no source exists, and no code calls these functions yet.
--
-- DEPLOY: additive, forward only, re-runnable. The migration role is not a superuser: no SET clause but
-- search_path.
-- ROLLBACK: switch Sources off (the bots then read nothing). To take it out, a forward migration drops the
-- five tables and the whatsapp_source_* functions; nothing else depends on them.

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Constants and small helpers (before the tables: a table check calls one of them).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Sources that are not archived.
create or replace function screening_v2.whatsapp_source_max_open()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 30 $$;
create or replace function screening_v2.whatsapp_source_max_sections()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 60 $$;
-- Live characters (title + text of the sections that are on) one bot may read for one job.
create or replace function screening_v2.whatsapp_source_max_live_chars()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 24000 $$;
-- A reading that started longer ago than this is lost (the server went away).
create or replace function screening_v2.whatsapp_source_read_minutes()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 10 $$;
-- A reading that has not started after this long never will: one runs and three wait, about 6 minutes each.
create or replace function screening_v2.whatsapp_source_queue_minutes()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 30 $$;
-- Links one call of the daily check may take.
create or replace function screening_v2.whatsapp_source_check_max()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 2 $$;

-- Why a text may not reach a bot: 'hidden_characters' (control, zero-width or bidirectional characters, or the
-- tag characters U+E0000 to U+E007F), 'contact' (a link, an email, a phone number), or null. Mostly 0238's own
-- checks. This is the backstop: the API's check runs first and holds far more.
create or replace function screening_v2.whatsapp_source_text_problem(p_text text)
returns text language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select case
           when screening_v2.whatsapp_knowledge_text_has_hidden(p_text)
                or coalesce(p_text, '') ~ '[\U000E0000-\U000E007F]' then 'hidden_characters'
           when screening_v2.whatsapp_knowledge_text_has_contact(p_text) then 'contact'
         end
$$;

-- The first 01:00 in India after p_now.
create or replace function screening_v2.whatsapp_source_next_check(p_now timestamptz)
returns timestamptz language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select (date_trunc('day', (p_now at time zone 'Asia/Kolkata') - interval '1 hour') + interval '1 day 1 hour')
         at time zone 'Asia/Kolkata'
$$;

-- Two sections have the same text when their usable text, their held lines and "hidden on the page" are the
-- same. The reasons are left out: a renamed reason is not a changed page.
create or replace function screening_v2.whatsapp_source_section_key(p_body text, p_held jsonb, p_hidden boolean)
returns text language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select md5(jsonb_build_array(p_body, coalesce(jsonb_path_query_array(p_held, '$[*].text'), '[]'::jsonb),
                               coalesce(p_hidden, false))::text)
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. Tables.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.whatsapp_source_settings (
  id         smallint primary key default 1,
  enabled    boolean not null default false,
  version    integer not null default 1,
  updated_by uuid null,
  updated_at timestamptz not null,
  constraint chk_whatsapp_source_settings_id check (id = 1),
  constraint chk_whatsapp_source_settings_version check (version >= 1)
);

-- all_jobs says "every job" in words. A one-job source whose job row is deleted keeps all_jobs = false with
-- no job: it is used for nobody and never widens to every job.
create table if not exists screening_v2.whatsapp_sources (
  id                 uuid primary key default gen_random_uuid(),
  kind               text not null,
  label              text not null,
  url                text null,
  file_label         text null,
  bot                text not null,
  all_jobs           boolean not null,
  job_mapping_id     uuid null references screening_v2.ashby_job_mappings(id) on delete set null,
  read_state         text not null default 'waiting',
  read_by_check      boolean not null default false,
  read_attempt       integer not null default 1,
  read_queued_at     timestamptz null,
  read_started_at    timestamptz null,
  read_code          text null,
  read_host          text null,
  last_read_at       timestamptz null,
  next_check_at      timestamptz null,
  check_failed_since timestamptz null,
  kept_sha256        text null,
  archived_at        timestamptz null,
  version            integer not null default 1,
  created_by         uuid null,
  updated_by         uuid null,
  created_at         timestamptz not null,
  updated_at         timestamptz not null,
  constraint chk_whatsapp_sources_kind check (
    kind in ('link', 'pdf', 'word', 'html') and (kind = 'link') = (url is not null)
    and (kind = 'link') = (file_label is null)),
  constraint chk_whatsapp_sources_label check (
    char_length(btrim(label)) between 1 and 120 and not screening_v2.whatsapp_knowledge_text_has_hidden(label)),
  constraint chk_whatsapp_sources_file_label check (
    file_label is null or (char_length(btrim(file_label)) between 1 and 200
                           and not screening_v2.whatsapp_knowledge_text_has_hidden(file_label))),
  constraint chk_whatsapp_sources_url check (
    url is null or (char_length(url) <= 2000 and url ~ '^https://[^/?#@[:space:]]+([/?][^#[:space:]]*)?$')),
  constraint chk_whatsapp_sources_bot check (bot in ('christy', 'lexy', 'both')),
  constraint chk_whatsapp_sources_job check (not (all_jobs and job_mapping_id is not null)),
  constraint chk_whatsapp_sources_read check (
    read_state in ('idle', 'waiting', 'reading', 'failed') and read_attempt >= 1
    and (read_state <> 'waiting' or read_queued_at is not null)
    and (read_state <> 'reading' or read_started_at is not null)
    and (read_state <> 'failed' or read_code is not null)),
  constraint chk_whatsapp_sources_read_code check (read_code is null or read_code ~ '^[a-z_]{1,40}$'),
  constraint chk_whatsapp_sources_read_host check (read_host is null or read_host ~ '^[a-z0-9.-]{1,253}$'),
  constraint chk_whatsapp_sources_version check (version >= 1)
);
create index if not exists idx_whatsapp_sources_job on screening_v2.whatsapp_sources (job_mapping_id);
create index if not exists idx_whatsapp_sources_check on screening_v2.whatsapp_sources (next_check_at)
  where archived_at is null and kind = 'link';

create table if not exists screening_v2.whatsapp_source_versions (
  id          uuid primary key default gen_random_uuid(),
  source_id   uuid not null references screening_v2.whatsapp_sources(id) on delete cascade,
  state       text not null,
  body_sha256 text not null,
  cut         boolean not null default false,
  read_at     timestamptz not null,
  live_at     timestamptz null,
  live_by     uuid null,
  constraint chk_whatsapp_source_versions_state check (
    state in ('live', 'waiting') and (state = 'live') = (live_at is not null))
);
-- At most one live and one waiting version of a source.
create unique index if not exists uq_whatsapp_source_versions_state
  on screening_v2.whatsapp_source_versions (source_id, state);

-- The subjects the judge may name (ruling S39; the same list is in source-judge.ts), and what they forbid. The
-- first five differ from job to job: never for all jobs. Money, a promise and an order to the bot are held in every
-- source, as the word checks do. 'interview' forbids nothing: such a section only starts off.
create or replace function screening_v2.whatsapp_source_judge_codes()
returns text[] language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select array['place', 'hours', 'weekly_off', 'notice', 'training', 'interview', 'money', 'promise', 'to_the_bot']
$$;
-- For all jobs a section nobody judged is locked too (ruling S46): the word checks miss too much to be the only guard.
create or replace function screening_v2.whatsapp_source_judge_lock(p_all_jobs boolean, p_body text, p_judged text[])
returns text language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select case when p_body is null then null
              when p_all_jobs and p_judged is null then 'not_judged'
              when 'to_the_bot' = any (p_judged) then 'to_the_bot'
              when 'money' = any (p_judged) then 'money'
              when 'promise' = any (p_judged) then 'promise'
              when p_all_jobs and p_judged && array['place', 'hours', 'weekly_off', 'notice', 'training'] then 'jobs_differ' end
$$;

-- use_body is the only text a bot reads. A locked section has none: all its text is in held.
-- judged (ruling S39): the subjects the judge found in title and text, {} for none, null when nobody judged it.
-- Every UPDATE re-checks the row: a later migration that tightens the 0238 text checks must first find and
-- fix the rows that now match (see the same note on chk_whatsapp_knowledge_items_no_contact).
create table if not exists screening_v2.whatsapp_source_sections (
  id          uuid primary key default gen_random_uuid(),
  version_id  uuid not null references screening_v2.whatsapp_source_versions(id) on delete cascade,
  position    integer not null,
  title       text not null,
  use_body    text null,
  held        jsonb not null default '[]'::jsonb,
  lock_reason text null,
  judged      text[] null,
  hidden      boolean not null default false,
  use         boolean not null default false,
  mark        text not null default 'new',
  constraint chk_whatsapp_source_sections_position check (position between 1 and 60),
  constraint chk_whatsapp_source_sections_title check (char_length(btrim(title)) between 1 and 120),
  constraint chk_whatsapp_source_sections_body check (use_body is null or char_length(btrim(use_body)) between 1 and 1200),
  constraint chk_whatsapp_source_sections_held check (jsonb_typeof(held) = 'array'),
  constraint chk_whatsapp_source_sections_lock check (
    lock_reason is null or (lock_reason ~ '^[a-z_]{1,40}$' and use_body is null)),
  constraint chk_whatsapp_source_sections_use check (not use or use_body is not null),
  constraint chk_whatsapp_source_sections_judged check (
    judged is null or (use_body is not null and judged <@ screening_v2.whatsapp_source_judge_codes())),
  constraint chk_whatsapp_source_sections_mark check (mark in ('same', 'new', 'changed')),
  constraint chk_whatsapp_source_sections_clean check (
    screening_v2.whatsapp_source_text_problem(title || ' ' || coalesce(use_body, '')) is null)
);
create unique index if not exists uq_whatsapp_source_sections_position
  on screening_v2.whatsapp_source_sections (version_id, position);

-- source_id has no foreign key on purpose: Delete must not remove its own record.
create table if not exists screening_v2.whatsapp_source_events (
  id          bigint generated always as identity primary key,
  at          timestamptz not null,
  actor_id    uuid null,
  source_id   uuid null,
  action      text not null,
  read_code   text null,
  sections_on integer null,
  chars       integer null,
  constraint chk_whatsapp_source_events_action check (action in (
    'add', 'read_again', 'read', 'read_failed', 'page_changed', 'check_failed', 'edit_live', 'make_live',
    'keep_old', 'job_set', 'archive', 'restore', 'delete', 'enabled_on', 'enabled_off')),
  constraint chk_whatsapp_source_events_code check (read_code is null or read_code ~ '^[a-z_]{1,40}$')
);
create index if not exists idx_whatsapp_source_events_source on screening_v2.whatsapp_source_events (source_id, id desc);

comment on table screening_v2.whatsapp_source_settings is
  'Sources (M067): the one switch row (id 1), seeded off. A missing row reads as off.';
comment on table screening_v2.whatsapp_sources is
  'Sources (M067): one row per web page or file. The address and the file label are for admins only, never for a prompt or a log.';
comment on table screening_v2.whatsapp_source_versions is
  'Sources (M067): the live reading and the waiting one. Only whatsapp_source_make_live makes one live.';
comment on table screening_v2.whatsapp_source_sections is
  'Sources (M067): the sections of a reading. A bot reads title and use_body of sections that are on, live version only; held is what the check took out.';
comment on table screening_v2.whatsapp_source_events is
  'Sources (M067) audit: who did what and when, codes and counts only. Rows outlive the source they name.';

do $$
declare t text;
begin
  foreach t in array array['whatsapp_source_settings', 'whatsapp_sources', 'whatsapp_source_versions',
                           'whatsapp_source_sections', 'whatsapp_source_events'] loop
    execute format('alter table screening_v2.%I enable row level security', t);
    execute format('revoke all on screening_v2.%I from public, anon, authenticated, service_role', t);
    -- Read only, even for the service role: no path but the functions below can make a text live.
    execute format('grant select on screening_v2.%I to service_role', t);
  end loop;
end;
$$;

-- Off. Re-runnable: a second run never switches anything.
insert into screening_v2.whatsapp_source_settings (id, enabled, version, updated_by, updated_at)
values (1, false, 1, null, now())
on conflict (id) do nothing;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. Comparing readings, and the JSON of a source.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The reader's sections in the shape they are stored in, or null when the input is not usable.
-- In: [{title, body, held: [{text, reason}], hidden, lock_reason, judged}]. A locked section, or one the backstop
-- finds a contact or an invisible character in, keeps no usable text: all of it moves to held.
create or replace function screening_v2.whatsapp_source_clean_sections(p_sections jsonb)
returns jsonb
language plpgsql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_out   jsonb := '[]'::jsonb;
  e       jsonb;
  h       jsonb;
  n       integer := 0;
  v_title text;
  v_body  text;
  v_held  jsonb;
  v_lock  text;
  v_judged jsonb;
begin
  if p_sections is null or jsonb_typeof(p_sections) <> 'array' then
    return null;
  end if;
  if jsonb_array_length(p_sections) not between 1 and screening_v2.whatsapp_source_max_sections() then
    return null;
  end if;
  for e in select a.x from jsonb_array_elements(p_sections) with ordinality a(x, o) order by a.o loop
    n := n + 1;
    if jsonb_typeof(e) <> 'object'
       or coalesce(jsonb_typeof(e -> 'title'), 'null') <> 'string'
       or coalesce(jsonb_typeof(e -> 'body'), 'null') not in ('string', 'null')
       or coalesce(jsonb_typeof(e -> 'held'), 'null') not in ('array', 'null')
       or coalesce(jsonb_typeof(e -> 'hidden'), 'null') not in ('boolean', 'null')
       or coalesce(jsonb_typeof(e -> 'lock_reason'), 'null') not in ('string', 'null')
       or coalesce(jsonb_typeof(e -> 'judged'), 'null') not in ('array', 'null') then
      return null;
    end if;
    v_title := btrim(e ->> 'title');
    v_body := nullif(btrim(coalesce(e ->> 'body', '')), '');
    v_held := case when jsonb_typeof(e -> 'held') = 'array' then e -> 'held' else '[]'::jsonb end;
    v_lock := e ->> 'lock_reason';
    if char_length(v_title) not between 1 and 120 or char_length(v_body) > 1200
       or jsonb_array_length(v_held) > 200 or (v_lock is not null and v_lock !~ '^[a-z_]{1,40}$') then
      return null;
    end if;
    for h in select a.x from jsonb_array_elements(v_held) a(x) loop
      if jsonb_typeof(h) <> 'object' or coalesce(jsonb_typeof(h -> 'text'), 'null') <> 'string'
         or coalesce(jsonb_typeof(h -> 'reason'), 'null') <> 'string'
         or char_length(h ->> 'text') not between 1 and 2000 or h ->> 'reason' !~ '^[a-z_]{1,40}$' then
        return null;
      end if;
    end loop;
    if v_body is null and jsonb_array_length(v_held) = 0 then
      return null;
    end if;
    v_judged := case when jsonb_typeof(e -> 'judged') = 'array' then e -> 'judged' end;
    if not v_judged <@ to_jsonb(screening_v2.whatsapp_source_judge_codes()) then
      return null;
    end if;
    -- The backstop. Title and text are read together too: a number can be split over the two.
    if v_lock is null then
      v_lock := screening_v2.whatsapp_source_text_problem(v_title || ' ' || coalesce(v_body, ''));
    end if;
    if v_lock is not null and v_body is not null then
      v_held := v_held || jsonb_build_array(jsonb_build_object('text', v_body, 'reason', v_lock));
      v_body := null;
    end if;
    if screening_v2.whatsapp_source_text_problem(v_title) is not null then
      v_held := jsonb_build_array(jsonb_build_object('text', v_title, 'reason', v_lock)) || v_held;
      v_title := 'Section ' || n;
    end if;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'title', v_title, 'body', v_body, 'held', v_held, 'hidden', coalesce((e ->> 'hidden')::boolean, false),
      'lock_reason', v_lock, 'judged', case when v_body is not null then v_judged end));
  end loop;
  return v_out;
end;
$$;

-- A stored version's sections in that same shape.
create or replace function screening_v2.whatsapp_source_version_sections(p_version_id uuid)
returns jsonb language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select coalesce(jsonb_agg(jsonb_build_object('title', x.title, 'body', x.use_body, 'held', x.held, 'hidden', x.hidden,
                                               'lock_reason', x.lock_reason) order by x.position), '[]'::jsonb)
    from screening_v2.whatsapp_source_sections x where x.version_id = p_version_id
$$;

create or replace function screening_v2.whatsapp_source_fingerprint(p_sections jsonb)
returns text language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select screening_v2.sha256_hex(coalesce(string_agg(
           md5(lower(btrim(a.e ->> 'title'))) || screening_v2.whatsapp_source_section_key(
             a.e ->> 'body', a.e -> 'held', (a.e ->> 'hidden')::boolean), ',' order by a.o), ''))
    from jsonb_array_elements(p_sections) with ordinality a(e, o)
$$;

-- For each new section: what it is next to an older version, and the choice made there (ruling S16: by title
-- plus position; in doubt off).
--   same     the same title and text. Its choice (off if any such section was off).
--   changed  the same title, another text. A title used once in both readings, or used as often as before and
--            at the same position: its choice. Any other repeated title is in doubt: was_on = false.
--   new      no such title: was_on is null, unless that same text was switched off under another title.
-- quiet: staff had switched it off and no section with that title was on. Such a section is no news (a list
-- of webinar dates would otherwise tell staff "Page changed" every night).
create or replace function screening_v2.whatsapp_source_compare(p_old_version_id uuid, p_sections jsonb)
returns table (pos integer, mark text, was_on boolean, quiet boolean)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with n as (
    select a.o::integer as pos, lower(btrim(a.e ->> 'title')) as tk,
           screening_v2.whatsapp_source_section_key(a.e ->> 'body', a.e -> 'held', (a.e ->> 'hidden')::boolean) as k
      from jsonb_array_elements(p_sections) with ordinality a(e, o)
  ), o as (
    select x.position as pos, lower(btrim(x.title)) as tk,
           screening_v2.whatsapp_source_section_key(x.use_body, x.held, x.hidden) as k, x.use
      from screening_v2.whatsapp_source_sections x where x.version_id = p_old_version_id
  ), ot as (
    select o.tk, count(*) as c, bool_or(o.use) as any_on from o group by o.tk
  ), nt as (
    select n.tk, count(*) as c from n group by n.tk
  ), m as (
    select n.pos, ot.c as old_c, ot.any_on,
           (select bool_and(o.use) from o where o.tk = n.tk and o.k = n.k) as same_on,
           case when ot.c = 1 and nt.c = 1 then (select o.use from o where o.tk = n.tk)
                when ot.c = nt.c then (select o.use from o
                                        where o.tk = n.tk and o.pos = n.pos
                                          and not exists (select 1 from n n2 where n2.tk = o.tk and n2.k = o.k))
           end as place_on,
           exists (select 1 from o where o.k = n.k and not o.use) as text_was_off
      from n join nt on nt.tk = n.tk left join ot on ot.tk = n.tk
  )
  select m.pos,
         case when m.same_on is not null then 'same' when m.old_c is not null then 'changed' else 'new' end,
         case when m.same_on is not null then m.same_on
              when m.old_c is not null then coalesce(m.place_on, false)
              when m.text_was_off then false end,
         case when m.same_on is not null then not m.same_on
              when m.old_c is not null then not m.any_on
              else m.text_was_off end
    from m
$$;

-- What of a reading is news next to the live version: its sections that are not quiet, in order.
create or replace function screening_v2.whatsapp_source_news_fingerprint(p_live_version_id uuid, p_sections jsonb)
returns text language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select screening_v2.whatsapp_source_fingerprint(coalesce(jsonb_agg(a.e order by a.o), '[]'::jsonb))
    from jsonb_array_elements(p_sections) with ordinality a(e, o)
    join screening_v2.whatsapp_source_compare(p_live_version_id, p_sections) c on c.pos = a.o
   where not c.quiet
$$;

-- True when a section that is on changed or went away, or a new section appeared.
create or replace function screening_v2.whatsapp_source_is_news(p_live_version_id uuid, p_sections jsonb)
returns boolean language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select exists (select 1 from screening_v2.whatsapp_source_compare(p_live_version_id, p_sections) c
                  where c.mark <> 'same' and not c.quiet)
      or exists (select 1 from screening_v2.whatsapp_source_sections x
                  where x.version_id = p_live_version_id and x.use
                    and not exists (
                      select 1 from jsonb_array_elements(p_sections) a(e)
                       where lower(btrim(a.e ->> 'title')) = lower(btrim(x.title))
                         and screening_v2.whatsapp_source_section_key(a.e ->> 'body', a.e -> 'held', (a.e ->> 'hidden')::boolean)
                             = screening_v2.whatsapp_source_section_key(x.use_body, x.held, x.hidden)))
$$;

-- A one-job source whose job was archived or deleted. (Adding the job again gives it a new id.)
create or replace function screening_v2.whatsapp_source_job_removed(p_all_jobs boolean, p_job uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select not p_all_jobs and not exists (
    select 1 from screening_v2.ashby_job_mappings m where m.id = p_job and m.archived_at is null)
$$;

create or replace function screening_v2.whatsapp_source_job_title(p_job uuid)
returns text language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select coalesce(nullif(btrim(m.label), ''), ro.title) from screening_v2.ashby_job_mappings m
    left join screening_v2.roles ro on ro.id = m.role_id where m.id = p_job
$$;

-- The read state as staff see it: idle, waiting, reading, failed or interrupted. The daily check never shows.
create or replace function screening_v2.whatsapp_source_read_view(
  p_state text, p_by_check boolean, p_queued_at timestamptz, p_started_at timestamptz, p_now timestamptz)
returns text language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select case
           when p_by_check and p_state in ('waiting', 'reading') then 'idle'
           when p_state = 'waiting'
                and p_queued_at < p_now - make_interval(mins => screening_v2.whatsapp_source_queue_minutes()) then 'interrupted'
           when p_state = 'reading'
                and p_started_at < p_now - make_interval(mins => screening_v2.whatsapp_source_read_minutes()) then 'interrupted'
           else p_state end
$$;

create or replace function screening_v2.whatsapp_source_switches()
returns jsonb language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select jsonb_build_object(
    'enabled', coalesce(s.enabled, false), 'version', coalesce(s.version, 0), 'updated_at', s.updated_at,
    'updated_by_name', screening_v2.whatsapp_staff_first_name(s.updated_by),
    'knowledge_enabled', coalesce(k.enabled, false),
    'in_use', coalesce(s.enabled, false) and coalesce(k.enabled, false))
    from (select 1) one
    left join screening_v2.whatsapp_source_settings s on s.id = 1
    left join screening_v2.whatsapp_knowledge_settings k on k.id = 1
$$;

create or replace function screening_v2.whatsapp_source_version_json(p_version_id uuid, p_with_sections boolean)
returns jsonb language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select jsonb_build_object(
           'version_id', v.id, 'read_at', v.read_at, 'live_at', v.live_at,
           'live_by_name', screening_v2.whatsapp_staff_first_name(v.live_by), 'cut', v.cut,
           'counts', (select jsonb_build_object(
                        'sections', count(*), 'on', count(*) filter (where x.use),
                        'locked', count(*) filter (where x.lock_reason is not null
                                                      or screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, x.judged) is not null),
                        'held_lines', coalesce(sum(jsonb_array_length(x.held)), 0),
                        'new', count(*) filter (where x.mark = 'new'),
                        'changed', count(*) filter (where x.mark = 'changed'),
                        'chars', coalesce(sum(char_length(x.title) + char_length(x.use_body)) filter (where x.use), 0))
                        from screening_v2.whatsapp_source_sections x where x.version_id = v.id))
         || case when p_with_sections then jsonb_build_object('sections', (
              select coalesce(jsonb_agg(jsonb_build_object(
                       'id', x.id, 'position', x.position, 'title', x.title, 'body', x.use_body, 'held', x.held,
                       'use', x.use, 'locked', coalesce(x.lock_reason, j.lock) is not null, 'lock_reason', coalesce(x.lock_reason, j.lock),
                       'judged', to_jsonb(x.judged), 'hidden', x.hidden, 'mark', x.mark) order by x.position), '[]'::jsonb)
                from screening_v2.whatsapp_source_sections x
                cross join lateral (select screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, x.judged) as lock) j
               where x.version_id = v.id)) else '{}'::jsonb end
    from screening_v2.whatsapp_source_versions v join screening_v2.whatsapp_sources s on s.id = v.source_id where v.id = p_version_id
$$;

create or replace function screening_v2.whatsapp_source_json(p_id uuid, p_now timestamptz, p_with_sections boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  s         screening_v2.whatsapp_sources%rowtype;
  v_live    screening_v2.whatsapp_source_versions%rowtype;
  v_wait    screening_v2.whatsapp_source_versions%rowtype;
  v_read    text;
  v_removed boolean;
  v_copy    boolean;
  v_status  text;
begin
  select * into s from screening_v2.whatsapp_sources where id = p_id;
  if s.id is null then
    return null;
  end if;
  select * into v_live from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'live';
  select * into v_wait from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'waiting';
  v_read := screening_v2.whatsapp_source_read_view(s.read_state, s.read_by_check, s.read_queued_at, s.read_started_at, p_now);
  v_removed := screening_v2.whatsapp_source_job_removed(s.all_jobs, s.job_mapping_id);
  v_copy := coalesce(v_wait.body_sha256 = v_live.body_sha256, false) and not exists (
    select 1 from screening_v2.whatsapp_source_sections x where x.version_id = v_wait.id and x.mark <> 'same');
  v_status := case
    when s.archived_at is not null then 'archived'
    -- A waiting copy of the live text (edit live) is not a changed page, unless the judge forbade a section (S62).
    when v_live.id is not null and v_wait.id is not null and not v_copy then 'page_changed'
    when v_live.id is not null then 'live'
    when v_wait.id is not null then 'needs_review'
    when v_read in ('waiting', 'reading') then v_read
    else 'failed' end;
  return jsonb_build_object(
    'id', s.id, 'kind', s.kind, 'label', s.label, 'url', s.url, 'file_label', s.file_label, 'bot', s.bot,
    'all_jobs', s.all_jobs, 'job_mapping_id', s.job_mapping_id,
    'job_title', screening_v2.whatsapp_source_job_title(s.job_mapping_id), 'job_removed', v_removed,
    'status', v_status,
    'in_use', v_status in ('live', 'page_changed') and not v_removed
              and (screening_v2.whatsapp_source_switches() ->> 'in_use')::boolean,
    'version', s.version,
    'read', jsonb_build_object(
      'state', case when v_read = 'interrupted' then 'failed' else v_read end,
      'code', case when v_read = 'interrupted' then 'interrupted' when v_read = 'failed' then s.read_code end,
      'host', case when v_read = 'failed' then s.read_host end,
      'attempt', s.read_attempt, 'queued_at', s.read_queued_at, 'started_at', s.read_started_at),
    'last_read_at', s.last_read_at,
    'check_failed_since', s.check_failed_since,
    -- Why, from the last check (ruling S33). Kept while the next check runs.
    'check_failed_code', case when s.check_failed_since is not null then s.read_code end,
    'check_failed_host', case when s.check_failed_since is not null then s.read_host end,
    'live', screening_v2.whatsapp_source_version_json(v_live.id, p_with_sections),
    'waiting', screening_v2.whatsapp_source_version_json(v_wait.id, p_with_sections)
               || jsonb_build_object('same_text_as_live', v_copy),
    'archived_at', s.archived_at, 'created_at', s.created_at,
    'created_by_name', screening_v2.whatsapp_staff_first_name(s.created_by),
    'updated_at', s.updated_at, 'updated_by_name', screening_v2.whatsapp_staff_first_name(s.updated_by));
end;
$$;

-- Live characters one bot reads for one job (null: a job with no source of its own), leaving one source out.
create or replace function screening_v2.whatsapp_source_pool_chars(p_bot text, p_job uuid, p_except uuid)
returns integer language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select coalesce(sum(char_length(x.title) + char_length(x.use_body)), 0)::integer
    from screening_v2.whatsapp_sources s
    join screening_v2.whatsapp_source_versions v on v.source_id = s.id and v.state = 'live'
    join screening_v2.whatsapp_source_sections x on x.version_id = v.id and x.use
   where s.archived_at is null and s.id is distinct from p_except and s.bot in (p_bot, 'both')
     and (s.all_jobs or s.job_mapping_id = p_job)
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. Staff functions. Admins only, whatever ta_access says (ruling S20), checked here as well as in the API.
-- Every write locks the source row and compares p_expected_version (whatsapp_source_read_again excepted: it
-- changes no text). `version` goes up when a person changes the source and when a waiting version comes or
-- goes, so a screen that shows an older text can never be acted on.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_source_list(p_include_archived boolean, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_items jsonb;
  v_pools jsonb;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select coalesce(jsonb_agg(screening_v2.whatsapp_source_json(x.id, p_now, false)
                            order by x.archived, x.created_at desc, x.id), '[]'::jsonb)
    into v_items
    from (select s.id, s.created_at, s.archived_at is not null as archived
            from screening_v2.whatsapp_sources s
           where s.archived_at is null or coalesce(p_include_archived, false)
           order by 3, 2 desc, 1
           limit 200) x;
  select coalesce(jsonb_agg(jsonb_build_object('bot', p.bot, 'job_mapping_id', p.job, 'chars', p.chars)
                            order by p.bot, p.job nulls first), '[]'::jsonb)
    into v_pools
    from (select b.bot, j.job, screening_v2.whatsapp_source_pool_chars(b.bot, j.job, null) as chars
            from (values ('christy'), ('lexy')) b(bot)
            cross join (select null::uuid as job
                        union
                        select s.job_mapping_id from screening_v2.whatsapp_sources s
                         where s.archived_at is null and not s.all_jobs
                           and not screening_v2.whatsapp_source_job_removed(s.all_jobs, s.job_mapping_id)) j) p
   where p.chars > 0;
  return jsonb_build_object(
    'status', 'ok', 'switches', screening_v2.whatsapp_source_switches(), 'sources', v_items,
    'open', (select count(*) from screening_v2.whatsapp_sources where archived_at is null),
    'archived', (select count(*) from screening_v2.whatsapp_sources where archived_at is not null),
    'pools', v_pools,
    'limits', jsonb_build_object('max_open', screening_v2.whatsapp_source_max_open(),
                                 'max_sections', screening_v2.whatsapp_source_max_sections(),
                                 'max_live_chars', screening_v2.whatsapp_source_max_live_chars()));
end;
$$;

create or replace function screening_v2.whatsapp_source_get(p_id uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_source jsonb;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_source := screening_v2.whatsapp_source_json(p_id, p_now, true);
  if v_source is null then
    return jsonb_build_object('status', 'not_found', 'what', 'source');
  end if;
  return jsonb_build_object(
    'status', 'ok', 'switches', screening_v2.whatsapp_source_switches(), 'source', v_source,
    'events', (select coalesce(jsonb_agg(jsonb_build_object(
                        'at', e.at, 'action', e.action, 'by_name', screening_v2.whatsapp_staff_first_name(e.actor_id),
                        'code', e.read_code, 'sections_on', e.sections_on, 'chars', e.chars) order by e.id desc), '[]'::jsonb)
                 from (select * from screening_v2.whatsapp_source_events where source_id = p_id
                        order by id desc limit 10) e));
end;
$$;

-- The count for the tab and the side menu: what waits for a person. A live link that could not be read for three
-- days is one of these (ruling S33): its text stays in use, but nobody knows whether it is still true. Each source
-- counts once.
create or replace function screening_v2.whatsapp_source_overview(p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_review  integer;
  v_changed integer;
  v_stuck   integer;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select count(*) filter (where x.review), count(*) filter (where x.changed),
         count(*) filter (where x.stuck and not x.changed)
    into v_review, v_changed, v_stuck
    from (select w.id is not null and l.id is null as review,
                 w.id is not null and l.id is not null and (l.body_sha256 <> w.body_sha256 or exists (
                   select 1 from screening_v2.whatsapp_source_sections m where m.version_id = w.id and m.mark <> 'same')) as changed,
                 l.id is not null and s.kind = 'link'
                   and coalesce(s.check_failed_since < p_now - interval '3 days', false)
                   and not screening_v2.whatsapp_source_job_removed(s.all_jobs, s.job_mapping_id) as stuck
            from screening_v2.whatsapp_sources s
            left join screening_v2.whatsapp_source_versions w on w.source_id = s.id and w.state = 'waiting'
            left join screening_v2.whatsapp_source_versions l on l.source_id = s.id and l.state = 'live'
           where s.archived_at is null) x;
  return jsonb_build_object('status', 'ok', 'switches', screening_v2.whatsapp_source_switches(),
                            'waiting', v_review + v_changed + v_stuck, 'needs_review', v_review,
                            'page_changed', v_changed, 'cannot_check', v_stuck);
end;
$$;

-- Add a link or a file. It starts 'waiting' with attempt 1: the caller reads it and answers with that number.
-- p_job_mapping_id null means all jobs.
create or replace function screening_v2.whatsapp_source_add(
  p_kind text, p_label text, p_url text, p_file_label text, p_bot text, p_job_mapping_id uuid,
  p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_label text := btrim(coalesce(p_label, ''));
  v_url   text := nullif(split_part(btrim(coalesce(p_url, '')), '#', 1), '');
  v_file  text := nullif(btrim(coalesce(p_file_label, '')), '');
  v_id    uuid;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_kind is null or p_kind not in ('link', 'pdf', 'word', 'html') then
    return jsonb_build_object('status', 'invalid_request', 'field', 'kind');
  end if;
  if p_bot is null or p_bot not in ('christy', 'lexy', 'both') then
    return jsonb_build_object('status', 'invalid_request', 'field', 'bot');
  end if;
  if char_length(v_label) not between 1 and 120 or screening_v2.whatsapp_knowledge_text_has_hidden(v_label) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'label');
  end if;
  if p_kind = 'link' then
    if v_url is null or v_file is not null or char_length(v_url) > 2000
       or v_url !~ '^https://[^/?#@[:space:]]+([/?][^#[:space:]]*)?$' then
      return jsonb_build_object('status', 'invalid_request', 'field', 'url');
    end if;
  elsif v_url is not null or v_file is null or char_length(v_file) > 200
        or screening_v2.whatsapp_knowledge_text_has_hidden(v_file) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'file_label');
  end if;
  if p_job_mapping_id is not null and screening_v2.whatsapp_source_job_removed(false, p_job_mapping_id) then
    return jsonb_build_object('status', 'not_found', 'what', 'job');
  end if;
  -- One add (or restore) at a time: two at once cannot both be the 30th, or the same link.
  perform pg_advisory_xact_lock(hashtext('screening_v2.whatsapp_source_add'));
  if (select count(*) from screening_v2.whatsapp_sources where archived_at is null) >= screening_v2.whatsapp_source_max_open() then
    return jsonb_build_object('status', 'over_limit', 'reason', 'too_many_sources',
                              'max_open', screening_v2.whatsapp_source_max_open());
  end if;
  select s.id into v_id from screening_v2.whatsapp_sources s
   where s.archived_at is null and s.url = v_url and s.bot = p_bot
     and s.all_jobs = (p_job_mapping_id is null) and s.job_mapping_id is not distinct from p_job_mapping_id
   limit 1;
  if v_id is not null then
    return jsonb_build_object('status', 'duplicate', 'id', v_id);
  end if;
  insert into screening_v2.whatsapp_sources
    (kind, label, url, file_label, bot, all_jobs, job_mapping_id, read_state, read_attempt, read_queued_at,
     created_by, updated_by, created_at, updated_at)
  values (p_kind, v_label, v_url, v_file, p_bot, p_job_mapping_id is null, p_job_mapping_id, 'waiting', 1, p_now,
          p_actor, p_actor, p_now, p_now)
  returning id into v_id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action) values (p_now, p_actor, v_id, 'add');
  return jsonb_build_object('status', 'ok', 'attempt', 1, 'source', screening_v2.whatsapp_source_json(v_id, p_now, false));
end;
$$;

-- Read a link again, or read a new copy of a file. It takes a new attempt number, so whatever an older
-- reading (a lost one, or the daily check) still brings is refused.
create or replace function screening_v2.whatsapp_source_read_again(p_id uuid, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  s screening_v2.whatsapp_sources%rowtype;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_id is null or p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into s from screening_v2.whatsapp_sources where id = p_id for update;
  if s.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'source');
  end if;
  if s.archived_at is not null then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'archived');
  end if;
  if screening_v2.whatsapp_source_read_view(s.read_state, s.read_by_check, s.read_queued_at, s.read_started_at, p_now)
       in ('waiting', 'reading') then
    return jsonb_build_object('status', 'busy');
  end if;
  update screening_v2.whatsapp_sources
     set read_state = 'waiting', read_by_check = false, read_attempt = read_attempt + 1, read_queued_at = p_now,
         read_started_at = null, read_code = null, read_host = null
   where id = p_id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action) values (p_now, p_actor, p_id, 'read_again');
  return jsonb_build_object('status', 'ok', 'attempt', s.read_attempt + 1,
                            'source', screening_v2.whatsapp_source_json(p_id, p_now, false));
end;
$$;

-- What every write on a source checks first, under the row lock. Null: go on.
create or replace function screening_v2.whatsapp_source_write_guard(
  p_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_version integer;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_id is null or p_expected_version is null or p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select s.version into v_version from screening_v2.whatsapp_sources s where s.id = p_id for update;
  if v_version is null then
    return jsonb_build_object('status', 'not_found', 'what', 'source');
  end if;
  if v_version <> p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_version);
  end if;
  return null;
end;
$$;

-- The waiting version on the screen must still be the waiting one (ruling S17). Asked before the row version,
-- so staff read "The page was read again" and not "somebody changed it". Null: go on.
create or replace function screening_v2.whatsapp_source_waiting_guard(p_id uuid, p_waiting_version_id uuid, p_actor_role text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_wait uuid;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_id is null or p_waiting_version_id is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  perform 1 from screening_v2.whatsapp_sources s where s.id = p_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found', 'what', 'source');
  end if;
  select v.id into v_wait from screening_v2.whatsapp_source_versions v where v.source_id = p_id and v.state = 'waiting';
  if v_wait is distinct from p_waiting_version_id then
    if exists (select 1 from screening_v2.whatsapp_source_versions v
                where v.id = p_waiting_version_id and v.source_id = p_id and v.state = 'live') then
      return jsonb_build_object('status', 'already_live');
    end if;
    return jsonb_build_object('status', 'waiting_changed', 'waiting_version_id', v_wait);
  end if;
  return null;
end;
$$;

-- One section on or off, in the waiting version only.
create or replace function screening_v2.whatsapp_source_section_use(
  p_id uuid, p_section_id uuid, p_use boolean, p_waiting_version_id uuid, p_expected_version integer,
  p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_no   jsonb;
  v_lock text;
  x      screening_v2.whatsapp_source_sections%rowtype;
begin
  v_no := screening_v2.whatsapp_source_waiting_guard(p_id, p_waiting_version_id, p_actor_role);
  if v_no is null then
    v_no := screening_v2.whatsapp_source_write_guard(p_id, p_expected_version, p_actor, p_actor_role, p_now);
  end if;
  if v_no is not null then
    return v_no;
  end if;
  if p_section_id is null or p_use is null then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if exists (select 1 from screening_v2.whatsapp_sources where id = p_id and archived_at is not null) then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'archived');
  end if;
  select * into x from screening_v2.whatsapp_source_sections where id = p_section_id and version_id = p_waiting_version_id;
  if x.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'section');
  end if;
  select coalesce(x.lock_reason, screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, x.judged)) into v_lock
    from screening_v2.whatsapp_sources s where s.id = p_id;
  if p_use and (x.use_body is null or v_lock is not null) then
    return jsonb_build_object('status', 'locked', 'lock_reason', v_lock);
  end if;
  if x.use <> p_use then
    update screening_v2.whatsapp_source_sections set use = p_use where id = p_section_id;
    update screening_v2.whatsapp_sources
       set version = version + 1, updated_by = p_actor, updated_at = p_now where id = p_id;
  end if;
  return jsonb_build_object('status', 'ok', 'source', screening_v2.whatsapp_source_json(p_id, p_now, false));
end;
$$;

-- The one way a text becomes live.
create or replace function screening_v2.whatsapp_source_make_live(
  p_id uuid, p_waiting_version_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_no    jsonb;
  s       screening_v2.whatsapp_sources%rowtype;
  v_on    integer;
  v_chars integer;
  v_lock  text;
  v_bots  text[];
  v_jobs  uuid[];
  r       record;
begin
  -- One make-live at a time, so two at once cannot both pass the limit.
  perform pg_advisory_xact_lock(hashtext('screening_v2.whatsapp_source_make_live'));
  v_no := screening_v2.whatsapp_source_waiting_guard(p_id, p_waiting_version_id, p_actor_role);
  if v_no is null then
    v_no := screening_v2.whatsapp_source_write_guard(p_id, p_expected_version, p_actor, p_actor_role, p_now);
  end if;
  if v_no is not null then
    return v_no;
  end if;
  select * into s from screening_v2.whatsapp_sources where id = p_id;
  if s.archived_at is not null then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'archived');
  end if;
  if screening_v2.whatsapp_source_job_removed(s.all_jobs, s.job_mapping_id) then
    return jsonb_build_object('status', 'job_removed');
  end if;
  select count(*), coalesce(sum(char_length(x.title) + char_length(x.use_body)), 0) into v_on, v_chars
    from screening_v2.whatsapp_source_sections x where x.version_id = p_waiting_version_id and x.use;
  if v_on = 0 then
    return jsonb_build_object('status', 'nothing_on');
  end if;
  -- Nothing above lets such a section be on; the last door says so again (rulings S39, S46).
  select screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, x.judged) into v_lock
    from screening_v2.whatsapp_source_sections x
   where x.version_id = p_waiting_version_id and x.use
     and screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, x.judged) is not null limit 1;
  if v_lock is not null then
    return jsonb_build_object('status', 'locked', 'lock_reason', v_lock);
  end if;

  -- The limit, for every bot and job this source is read for: its own job, or no job plus every job that has
  -- a live source of its own. The fullest one is named.
  v_bots := case s.bot when 'both' then array['christy', 'lexy'] else array[s.bot] end;
  if s.all_jobs then
    v_jobs := array[null::uuid] || coalesce((
      select array_agg(distinct o.job_mapping_id)
        from screening_v2.whatsapp_sources o
        join screening_v2.whatsapp_source_versions v on v.source_id = o.id and v.state = 'live'
       where o.archived_at is null and o.id <> p_id and not o.all_jobs
         and not screening_v2.whatsapp_source_job_removed(o.all_jobs, o.job_mapping_id)), array[]::uuid[]);
  else
    v_jobs := array[s.job_mapping_id];
  end if;
  select b.bot, j.job, screening_v2.whatsapp_source_pool_chars(b.bot, j.job, p_id) + v_chars as chars into r
    from unnest(v_bots) b(bot) cross join unnest(v_jobs) j(job)
   order by 3 desc, 1, 2 nulls first limit 1;
  if r.chars > screening_v2.whatsapp_source_max_live_chars() then
    return jsonb_build_object(
      'status', 'over_limit', 'reason', 'live_chars', 'bot', r.bot, 'job_mapping_id', r.job,
      'job_title', screening_v2.whatsapp_source_job_title(r.job),
      'chars', r.chars, 'this_source_chars', v_chars, 'max_chars', screening_v2.whatsapp_source_max_live_chars());
  end if;

  delete from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'live';
  update screening_v2.whatsapp_source_versions
     set state = 'live', live_at = p_now, live_by = p_actor where id = p_waiting_version_id;
  update screening_v2.whatsapp_sources
     set kept_sha256 = null, next_check_at = case when kind = 'link' then screening_v2.whatsapp_source_next_check(p_now) end,
         version = version + 1, updated_by = p_actor, updated_at = p_now
   where id = p_id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action, sections_on, chars)
  values (p_now, p_actor, p_id, 'make_live', v_on, v_chars);
  return jsonb_build_object('status', 'ok', 'source', screening_v2.whatsapp_source_json(p_id, p_now, false));
end;
$$;

-- A waiting copy of the live text, so that sections of a live source can be switched. The bots keep the live
-- version until Make live. (Reading an unchanged page again gives no waiting version to change.)
create or replace function screening_v2.whatsapp_source_edit_live(
  p_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_no   jsonb;
  v_live uuid;
  v_new  uuid;
begin
  v_no := screening_v2.whatsapp_source_write_guard(p_id, p_expected_version, p_actor, p_actor_role, p_now);
  if v_no is not null then
    return v_no;
  end if;
  if exists (select 1 from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'waiting') then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'waiting');
  end if;
  select v.id into v_live from screening_v2.whatsapp_source_versions v where v.source_id = p_id and v.state = 'live';
  if v_live is null then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'not_live');
  end if;
  insert into screening_v2.whatsapp_source_versions (source_id, state, body_sha256, cut, read_at)
  select v.source_id, 'waiting', v.body_sha256, v.cut, v.read_at from screening_v2.whatsapp_source_versions v where v.id = v_live
  returning id into v_new;
  insert into screening_v2.whatsapp_source_sections (version_id, position, title, use_body, held, lock_reason, judged, hidden, use, mark)
  select v_new, x.position, x.title, x.use_body, x.held, x.lock_reason, x.judged, x.hidden, x.use, 'same'
    from screening_v2.whatsapp_source_sections x where x.version_id = v_live;
  update screening_v2.whatsapp_sources set version = version + 1, updated_by = p_actor, updated_at = p_now where id = p_id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action) values (p_now, p_actor, p_id, 'edit_live');
  return jsonb_build_object('status', 'ok', 'source', screening_v2.whatsapp_source_json(p_id, p_now, false));
end;
$$;

-- "Keep the old text until the next change": the waiting version goes, and the daily check stays quiet until
-- the page says something else.
create or replace function screening_v2.whatsapp_source_keep_old(
  p_id uuid, p_waiting_version_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_no   jsonb;
  v_live screening_v2.whatsapp_source_versions%rowtype;
  v_wait screening_v2.whatsapp_source_versions%rowtype;
begin
  v_no := screening_v2.whatsapp_source_waiting_guard(p_id, p_waiting_version_id, p_actor_role);
  if v_no is null then
    v_no := screening_v2.whatsapp_source_write_guard(p_id, p_expected_version, p_actor, p_actor_role, p_now);
  end if;
  if v_no is not null then
    return v_no;
  end if;
  select * into v_live from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'live';
  if v_live.id is null then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'not_live');
  end if;
  select * into v_wait from screening_v2.whatsapp_source_versions where id = p_waiting_version_id;
  update screening_v2.whatsapp_sources
     set kept_sha256 = case when v_wait.body_sha256 = v_live.body_sha256 then kept_sha256
                            else screening_v2.whatsapp_source_news_fingerprint(
                                   v_live.id, screening_v2.whatsapp_source_version_sections(v_wait.id)) end,
         version = version + 1, updated_by = p_actor, updated_at = p_now
   where id = p_id;
  delete from screening_v2.whatsapp_source_versions where id = v_wait.id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action) values (p_now, p_actor, p_id, 'keep_old');
  return jsonb_build_object('status', 'ok', 'source', screening_v2.whatsapp_source_json(p_id, p_now, false));
end;
$$;

-- Nothing of this source stays live. Its newest text is kept, waiting. (The caller holds the row lock.)
create or replace function screening_v2.whatsapp_source_take_down(p_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if exists (select 1 from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'waiting') then
    delete from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'live';
  else
    update screening_v2.whatsapp_source_versions
       set state = 'waiting', live_at = null, live_by = null where source_id = p_id and state = 'live';
  end if;
  update screening_v2.whatsapp_sources set next_check_at = null, check_failed_since = null, kept_sha256 = null where id = p_id;
end;
$$;

-- Choose another job (ruling S21): only while nothing is live, or when the live source's job is gone. In that
-- case the live text goes back to waiting: it is used for the new job only after somebody makes it live.
-- To "all jobs" is never allowed: all-jobs text is checked more strictly when it is read (ruling S7), so the
-- source must be added again.
create or replace function screening_v2.whatsapp_source_set_job(
  p_id uuid, p_job_mapping_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_no jsonb;
  s    screening_v2.whatsapp_sources%rowtype;
begin
  v_no := screening_v2.whatsapp_source_write_guard(p_id, p_expected_version, p_actor, p_actor_role, p_now);
  if v_no is not null then
    return v_no;
  end if;
  if p_job_mapping_id is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'job_mapping_id');
  end if;
  select * into s from screening_v2.whatsapp_sources where id = p_id;
  if s.archived_at is not null then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'archived');
  end if;
  if screening_v2.whatsapp_source_job_removed(false, p_job_mapping_id) then
    return jsonb_build_object('status', 'not_found', 'what', 'job');
  end if;
  if exists (select 1 from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'live') then
    if not screening_v2.whatsapp_source_job_removed(s.all_jobs, s.job_mapping_id) then
      return jsonb_build_object('status', 'invalid_state', 'reason', 'live');
    end if;
    perform screening_v2.whatsapp_source_take_down(p_id);
  end if;
  update screening_v2.whatsapp_sources
     set all_jobs = false, job_mapping_id = p_job_mapping_id, version = version + 1, updated_by = p_actor, updated_at = p_now
   where id = p_id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action) values (p_now, p_actor, p_id, 'job_set');
  return jsonb_build_object('status', 'ok', 'source', screening_v2.whatsapp_source_json(p_id, p_now, false));
end;
$$;

-- The bots stop with their next reply. A reading that is running is cancelled (its attempt number is old).
create or replace function screening_v2.whatsapp_source_archive(
  p_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_no jsonb;
begin
  v_no := screening_v2.whatsapp_source_write_guard(p_id, p_expected_version, p_actor, p_actor_role, p_now);
  if v_no is not null then
    return v_no;
  end if;
  if exists (select 1 from screening_v2.whatsapp_sources where id = p_id and archived_at is not null) then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'archived');
  end if;
  perform screening_v2.whatsapp_source_take_down(p_id);
  update screening_v2.whatsapp_sources
     set archived_at = p_now,
         read_attempt = case when read_state in ('waiting', 'reading') then read_attempt + 1 else read_attempt end,
         read_code = case when read_state in ('waiting', 'reading') then 'interrupted' else read_code end,
         read_state = case when read_state in ('waiting', 'reading') then 'failed' else read_state end,
         read_by_check = false,
         version = version + 1, updated_by = p_actor, updated_at = p_now
   where id = p_id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action) values (p_now, p_actor, p_id, 'archive');
  return jsonb_build_object('status', 'ok', 'source', screening_v2.whatsapp_source_json(p_id, p_now, false));
end;
$$;

-- Back as "Needs review": nothing goes live by a restore.
create or replace function screening_v2.whatsapp_source_restore(
  p_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_no jsonb;
  s    screening_v2.whatsapp_sources%rowtype;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('screening_v2.whatsapp_source_add'));
  v_no := screening_v2.whatsapp_source_write_guard(p_id, p_expected_version, p_actor, p_actor_role, p_now);
  if v_no is not null then
    return v_no;
  end if;
  select * into s from screening_v2.whatsapp_sources where id = p_id;
  if s.archived_at is null then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'not_archived');
  end if;
  if (select count(*) from screening_v2.whatsapp_sources where archived_at is null) >= screening_v2.whatsapp_source_max_open() then
    return jsonb_build_object('status', 'over_limit', 'reason', 'too_many_sources',
                              'max_open', screening_v2.whatsapp_source_max_open());
  end if;
  select o.id into v_id from screening_v2.whatsapp_sources o
   where o.archived_at is null and o.url = s.url and o.bot = s.bot and o.all_jobs = s.all_jobs
     and o.job_mapping_id is not distinct from s.job_mapping_id
   limit 1;
  if v_id is not null then
    return jsonb_build_object('status', 'duplicate', 'id', v_id);
  end if;
  update screening_v2.whatsapp_sources
     set archived_at = null, version = version + 1, updated_by = p_actor, updated_at = p_now where id = p_id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action) values (p_now, p_actor, p_id, 'restore');
  return jsonb_build_object('status', 'ok', 'source', screening_v2.whatsapp_source_json(p_id, p_now, false));
end;
$$;

-- Archived sources only. The texts, the label and the address are gone for good; the events stay.
create or replace function screening_v2.whatsapp_source_delete(
  p_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_no jsonb;
begin
  v_no := screening_v2.whatsapp_source_write_guard(p_id, p_expected_version, p_actor, p_actor_role, p_now);
  if v_no is not null then
    return v_no;
  end if;
  if exists (select 1 from screening_v2.whatsapp_sources where id = p_id and archived_at is null) then
    return jsonb_build_object('status', 'invalid_state', 'reason', 'not_archived');
  end if;
  delete from screening_v2.whatsapp_sources where id = p_id;
  insert into screening_v2.whatsapp_source_events (at, actor_id, source_id, action) values (p_now, p_actor, p_id, 'delete');
  return jsonb_build_object('status', 'ok', 'id', p_id);
end;
$$;

create or replace function screening_v2.whatsapp_source_settings_write(
  p_enabled boolean, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.whatsapp_source_settings%rowtype;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_enabled is null or p_expected_version is null or p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_row from screening_v2.whatsapp_source_settings where id = 1 for update;
  if coalesce(v_row.version, 0) <> p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'version', coalesce(v_row.version, 0));
  end if;
  if v_row.id is null then
    insert into screening_v2.whatsapp_source_settings (id, enabled, version, updated_by, updated_at)
    values (1, p_enabled, 1, p_actor, p_now);
  else
    update screening_v2.whatsapp_source_settings
       set enabled = p_enabled, version = version + 1, updated_by = p_actor, updated_at = p_now where id = 1;
  end if;
  if p_enabled is distinct from coalesce(v_row.enabled, false) then
    insert into screening_v2.whatsapp_source_events (at, actor_id, action)
    values (p_now, p_actor, case when p_enabled then 'enabled_on' else 'enabled_off' end);
  end if;
  return jsonb_build_object('status', 'ok', 'switches', screening_v2.whatsapp_source_switches());
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. The reader. No person acts here: the API's reading queue and the daily check call these. Each answer
-- names its attempt; an attempt that is not the current one changes nothing ('stale_attempt').
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The queue really starts now: the 10-minute limit counts from here (ruling S13).
create or replace function screening_v2.whatsapp_source_read_start(p_id uuid, p_attempt integer, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  s screening_v2.whatsapp_sources%rowtype;
begin
  if p_id is null or p_attempt is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into s from screening_v2.whatsapp_sources where id = p_id for update;
  if s.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'source');
  end if;
  if s.read_attempt <> p_attempt or s.read_state <> 'waiting' then
    return jsonb_build_object('status', 'stale_attempt', 'attempt', s.read_attempt);
  end if;
  update screening_v2.whatsapp_sources set read_state = 'reading', read_started_at = p_now where id = p_id;
  return jsonb_build_object('status', 'ok', 'id', s.id, 'kind', s.kind, 'url', s.url, 'all_jobs', s.all_jobs, 'attempt', p_attempt);
end;
$$;

-- What was judged before, for each section of a new reading: known, when this title and text are in the live or the
-- waiting version, and the answer it has there. So a reading asks the judge about new and changed text only.
create or replace function screening_v2.whatsapp_source_judged(p_id uuid, p_sections jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_id is null or p_sections is null or jsonb_typeof(p_sections) <> 'array' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  return jsonb_build_object('status', 'ok', 'sections', (
    select coalesce(jsonb_agg(jsonb_build_object('known', k.id is not null, 'judged', to_jsonb(k.judged)) order by a.o), '[]'::jsonb)
      from jsonb_array_elements(p_sections) with ordinality a(e, o)
      left join lateral (
        select x.id, x.judged
          from screening_v2.whatsapp_source_sections x
          join screening_v2.whatsapp_source_versions v on v.id = x.version_id
         where v.source_id = p_id and x.title = btrim(a.e ->> 'title') and x.use_body = btrim(a.e ->> 'body')
         order by x.judged is null, v.state desc, x.position limit 1) k on true));
end;
$$;

-- A finished reading. It writes the waiting version only, never the live one. outcome:
--   new      the first text of this source (needs review)
--   changed  another text than the one that is live or waits, or the live text with a section the judge now forbids
--   same     nothing new. A waiting version with this very text stays, with its id and its choices; a waiting
--            version the page has moved away from again is dropped, or becomes a copy of the live text when staff
--            had switched a section with the live text on or off in it (ruling S63).
--   kept     the daily check found only what staff chose to keep the old text for.
create or replace function screening_v2.whatsapp_source_read_done(
  p_id uuid, p_attempt integer, p_kind text, p_file_label text, p_sections jsonb, p_cut boolean, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  s         screening_v2.whatsapp_sources%rowtype;
  v_live    screening_v2.whatsapp_source_versions%rowtype;
  v_wait    screening_v2.whatsapp_source_versions%rowtype;
  v_file    text := nullif(btrim(coalesce(p_file_label, '')), '');
  v_clean   jsonb;
  v_sha     text;
  v_outcome text;
  v_drop    boolean := false;
  v_keep    boolean := true;
  v_chosen  boolean := false;
  v_decided boolean := false;
  v_read_at timestamptz := p_now;
  v_base    jsonb;
  v_judged  boolean := false;
  v_rows    jsonb;
  v_new     uuid;
begin
  if p_id is null or p_attempt is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into s from screening_v2.whatsapp_sources where id = p_id for update;
  if s.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'source');
  end if;
  if s.read_attempt <> p_attempt or s.read_state not in ('waiting', 'reading') then
    return jsonb_build_object('status', 'stale_attempt', 'attempt', s.read_attempt);
  end if;
  -- A link stays a link; a file may be replaced by a file of another type.
  if p_kind is null or p_kind not in ('link', 'pdf', 'word', 'html') or (p_kind = 'link') <> (s.kind = 'link')
     or (p_kind = 'link') <> (v_file is null)
     or char_length(v_file) > 200 or screening_v2.whatsapp_knowledge_text_has_hidden(v_file) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'file');
  end if;
  v_clean := screening_v2.whatsapp_source_clean_sections(p_sections);
  if v_clean is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'sections');
  end if;
  v_sha := screening_v2.whatsapp_source_fingerprint(v_clean);
  select * into v_live from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'live';
  select * into v_wait from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'waiting';

  -- What staff switched on in the waiting text and what is not on in the live text counts as on (rulings S36, S52):
  -- when the page no longer says it, that is news, or Make live would publish the old text and the choice would be
  -- lost without a word. In a text that is no copy of the live one it is news in any case, because the quiet answers
  -- below would delete that text. A section that is on in both was not chosen now, so it does not undo
  -- "Keep the old text".
  v_chosen := v_wait.id is not null and exists (
    select 1 from screening_v2.whatsapp_source_sections x
     where x.version_id = v_wait.id and x.use
       and not exists (
         select 1 from screening_v2.whatsapp_source_sections o
          where o.version_id = v_live.id and o.use and lower(btrim(o.title)) = lower(btrim(x.title))
            and screening_v2.whatsapp_source_section_key(o.use_body, o.held, o.hidden)
                = screening_v2.whatsapp_source_section_key(x.use_body, x.held, x.hidden))
       and (v_wait.body_sha256 is distinct from v_live.body_sha256 or not exists (
         select 1 from jsonb_array_elements(v_clean) a(e)
          where lower(btrim(a.e ->> 'title')) = lower(btrim(x.title))
            and screening_v2.whatsapp_source_section_key(a.e ->> 'body', a.e -> 'held', (a.e ->> 'hidden')::boolean)
                = screening_v2.whatsapp_source_section_key(x.use_body, x.held, x.hidden))));
  -- The same for a section with the live text that is on in one version and off in the other: staff, or the judge,
  -- decided that, and the quiet answers below would delete it (rulings S62, S63). A copy of the live text stays anyway.
  if v_live.id is not null and v_wait.body_sha256 <> v_live.body_sha256 then
    v_base := screening_v2.whatsapp_source_version_sections(v_live.id);
    v_decided := exists (
      select 1 from screening_v2.whatsapp_source_compare(v_wait.id, v_base) w
        join screening_v2.whatsapp_source_compare(v_live.id, v_base) l on l.pos = w.pos
       where w.mark = 'same' and w.was_on <> l.was_on);
    v_chosen := v_chosen or v_decided;
  end if;

  -- The same text again. A section nobody had judged gets its answer now, and what that forbids goes off. In the live
  -- version an answer that forbids a section that is on is not written: what is live changes by Make live and by
  -- nothing else (ruling S17). It goes into the waiting text (ruling S62): the open copy, or the one made below.
  update screening_v2.whatsapp_source_sections x
     set judged = j.judged, use = x.use and screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, j.judged) is null,
         mark = case when v_wait.body_sha256 = v_live.body_sha256
                          and screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, j.judged) is not null
                          and (x.use or exists (select 1 from screening_v2.whatsapp_source_sections o
                                                 where o.version_id = v_live.id and o.position = x.position and o.use))
                     then 'changed' else x.mark end
    from (select a.o, array(select jsonb_array_elements_text(a.e -> 'judged')) as judged
            from jsonb_array_elements(v_clean) with ordinality a(e, o) where jsonb_typeof(a.e -> 'judged') = 'array') j
   where x.position = j.o and x.judged is null and x.use_body is not null
     and ((x.version_id = v_wait.id and v_wait.body_sha256 = v_sha)
          or (x.version_id = v_live.id and v_live.body_sha256 = v_sha
              and (not x.use or screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, j.judged) is null)));
  v_judged := found;

  if v_wait.id is not null and v_wait.body_sha256 = v_sha then
    v_outcome := 'same';
  elsif v_live.id is not null and (v_live.body_sha256 = v_sha or (
          s.read_by_check and v_decided and not screening_v2.whatsapp_source_is_news(v_live.id, v_clean)
          and not exists (
            select 1 from screening_v2.whatsapp_source_compare(v_wait.id, v_clean) w
              join screening_v2.whatsapp_source_compare(v_live.id, v_clean) l on l.pos = w.pos
             where w.was_on and l.quiet))) then
    v_keep := false;
    v_drop := v_wait.id is not null;
    -- The same when only sections that are off in the live text differ from it and none of them was switched on: the
    -- copy is of the live text, not of the page, so a date that moves every day is no news every night (ruling S65).
    if v_live.body_sha256 = v_sha then
      v_base := v_clean;
    else
      select jsonb_agg(a.e || jsonb_build_object('judged', k.e -> 'judged') order by a.o) into v_base
        from jsonb_array_elements(v_base) with ordinality a(e, o)
        join jsonb_array_elements(screening_v2.whatsapp_source_judged(p_id, v_base) -> 'sections') with ordinality k(e, o) on k.o = a.o;
      v_sha := v_live.body_sha256;
      v_read_at := v_live.read_at;
      p_cut := v_live.cut;
    end if;
    -- The live text again. What was decided about a section with this very text is kept in a copy of the live text
    -- (rulings S62, S63): switched on or off in the waiting text, or forbidden by the judge ('changed': the page
    -- counts as changed). Nothing decided: no waiting text.
    select case when bool_or((c.want and c.lock is null) <> c.live_use) then jsonb_agg(c.e || jsonb_build_object(
             'judged', to_jsonb(c.judged), 'use', c.want and c.lock is null,
             'mark', case when c.live_use and c.lock is not null then 'changed' else 'same' end) order by c.o) end,
           case when bool_or(c.live_use and c.lock is not null) then 'changed' else 'same' end
      into v_rows, v_outcome
      from (select a.e, a.o, x.use as live_use, j.judged,
                   case when w.mark = 'same' and w.was_on <> l.was_on then w.was_on else x.use end as want,
                   screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, j.judged) as lock
              from jsonb_array_elements(v_base) with ordinality a(e, o)
              join screening_v2.whatsapp_source_sections x on x.version_id = v_live.id and x.position = a.o
              join screening_v2.whatsapp_source_compare(v_wait.id, v_base) w on w.pos = a.o
              join screening_v2.whatsapp_source_compare(v_live.id, v_base) l on l.pos = a.o
              cross join lateral (select coalesce(x.judged, case when jsonb_typeof(a.e -> 'judged') = 'array'
                then array(select jsonb_array_elements_text(a.e -> 'judged')) end) as judged) j) c;
  elsif s.read_by_check and v_live.id is not null and v_chosen is not true
        and not screening_v2.whatsapp_source_is_news(v_live.id, v_clean) then
    -- Only sections staff had switched off are different. A copy staff are editing stays.
    v_outcome := 'same';
    v_keep := false;
    v_drop := v_wait.id is not null and v_wait.body_sha256 <> v_live.body_sha256;
  elsif s.read_by_check and v_live.id is not null and v_chosen is not true
        and s.kept_sha256 = screening_v2.whatsapp_source_news_fingerprint(v_live.id, v_clean) then
    v_outcome := 'kept';
    v_drop := v_wait.id is not null and v_wait.body_sha256 <> v_live.body_sha256;
  else
    v_outcome := case when v_live.id is null and v_wait.id is null then 'new' else 'changed' end;
    v_drop := v_wait.id is not null;
    -- The choice made on the waiting version, else the one on the live version, else on. On is refused to a
    -- section with a held line or hidden text (ruling S10), and to one that is not judged or says what happens in an
    -- interview (S39), unless staff had switched this very text on. What the judge forbids is off in every case.
    select jsonb_agg(c.e || jsonb_build_object(
             'mark', case when v_live.id is not null then c.live_mark when v_wait.id is not null then c.wait_mark else 'new' end,
             'use', c.e ->> 'body' is not null and coalesce(c.wait_on, c.live_on, true)
                    and screening_v2.whatsapp_source_judge_lock(s.all_jobs, c.e ->> 'body', c.judged) is null
                    and (c.chosen_on or (c.e -> 'held' = '[]'::jsonb and not (c.e ->> 'hidden')::boolean
                                         and c.judged is not null and not 'interview' = any (c.judged)))) order by c.o)
      into v_rows
      from (select a.e, a.o,
                   case when jsonb_typeof(a.e -> 'judged') = 'array' then array(select jsonb_array_elements_text(a.e -> 'judged')) end as judged,
                   w.mark as wait_mark, l.mark as live_mark, w.was_on as wait_on, l.was_on as live_on,
                   case when w.was_on is not null then w.mark = 'same' and w.was_on
                        else l.mark = 'same' and coalesce(l.was_on, false) end as chosen_on
              from jsonb_array_elements(v_clean) with ordinality a(e, o)
              join screening_v2.whatsapp_source_compare(v_wait.id, v_clean) w on w.pos = a.o
              join screening_v2.whatsapp_source_compare(v_live.id, v_clean) l on l.pos = a.o) c;
  end if;

  if v_drop then
    delete from screening_v2.whatsapp_source_versions where id = v_wait.id;
  end if;
  if v_rows is not null then
    insert into screening_v2.whatsapp_source_versions (source_id, state, body_sha256, cut, read_at)
    values (p_id, 'waiting', v_sha, coalesce(p_cut, false), v_read_at)
    returning id into v_new;
    insert into screening_v2.whatsapp_source_sections (version_id, position, title, use_body, held, lock_reason, judged, hidden, use, mark)
    select v_new, a.o, a.e ->> 'title', a.e ->> 'body', a.e -> 'held', a.e ->> 'lock_reason',
           case when jsonb_typeof(a.e -> 'judged') = 'array' then array(select jsonb_array_elements_text(a.e -> 'judged')) end,
           (a.e ->> 'hidden')::boolean, (a.e ->> 'use')::boolean, a.e ->> 'mark'
      from jsonb_array_elements(v_rows) with ordinality a(e, o);
  end if;
  update screening_v2.whatsapp_sources
     set kind = p_kind, file_label = v_file, read_state = 'idle', read_code = null, read_host = null, last_read_at = p_now,
         check_failed_since = null, kept_sha256 = case when v_keep then kept_sha256 end,
         version = version + case when v_drop or v_judged or v_new is not null then 1 else 0 end
   where id = p_id;
  -- An unchanged page is no event: the daily check would otherwise fill the last ten.
  if v_outcome in ('new', 'changed') or not s.read_by_check then
    insert into screening_v2.whatsapp_source_events (at, source_id, action, sections_on, chars)
    select p_now, p_id, case when s.read_by_check then 'page_changed' else 'read' end,
           case when v_new is not null then count(*) filter (where x.use) end,
           case when v_new is not null
                then coalesce(sum(char_length(x.title) + char_length(x.use_body)) filter (where x.use), 0) end
      from screening_v2.whatsapp_source_sections x where x.version_id = v_new;
  end if;
  return jsonb_build_object('status', 'ok', 'outcome', v_outcome);
end;
$$;

-- A reading that gave no text. The live version stays in use in every case. A failed daily check only marks
-- since when the page could not be checked.
create or replace function screening_v2.whatsapp_source_read_failed(
  p_id uuid, p_attempt integer, p_code text, p_host text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  s      screening_v2.whatsapp_sources%rowtype;
  v_host text := nullif(lower(btrim(coalesce(p_host, ''))), '');
begin
  if p_id is null or p_attempt is null or p_code is null or p_code !~ '^[a-z_]{1,40}$'
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if v_host !~ '^[a-z0-9.-]{1,253}$' then
    v_host := null;
  end if;
  select * into s from screening_v2.whatsapp_sources where id = p_id for update;
  if s.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'source');
  end if;
  if s.read_attempt <> p_attempt or s.read_state not in ('waiting', 'reading') then
    return jsonb_build_object('status', 'stale_attempt', 'attempt', s.read_attempt);
  end if;
  update screening_v2.whatsapp_sources
     set read_state = case when read_by_check then 'idle' else 'failed' end, read_code = p_code, read_host = v_host,
         check_failed_since = case when read_by_check then coalesce(check_failed_since, p_now) else check_failed_since end
   where id = p_id;
  if not s.read_by_check or s.check_failed_since is null then
    insert into screening_v2.whatsapp_source_events (at, source_id, action, read_code)
    values (p_now, p_id, case when s.read_by_check then 'check_failed' else 'read_failed' end, p_code);
  end if;
  return jsonb_build_object('status', 'ok');
end;
$$;

-- The daily check takes at most two links (ruling S14), 01:00 to 06:00 in India, each link once a day, only
-- live ones, only while Sources is on. Two servers never take the same link. Each item is answered with
-- whatsapp_source_read_done or whatsapp_source_read_failed and its attempt number.
create or replace function screening_v2.whatsapp_source_check_claim(p_now timestamptz, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_items jsonb;
  v_time  time;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  v_time := (p_now at time zone 'Asia/Kolkata')::time;
  if v_time < time '01:00' or v_time >= time '06:00' then
    return jsonb_build_object('status', 'ok', 'items', '[]'::jsonb, 'reason', 'outside_hours');
  end if;
  if not (screening_v2.whatsapp_source_switches() ->> 'enabled')::boolean then
    return jsonb_build_object('status', 'ok', 'items', '[]'::jsonb, 'reason', 'switched_off');
  end if;
  with due as (
    select s.id from screening_v2.whatsapp_sources s
     where s.archived_at is null and s.kind = 'link' and s.next_check_at <= p_now
       and exists (select 1 from screening_v2.whatsapp_source_versions v where v.source_id = s.id and v.state = 'live')
       and not screening_v2.whatsapp_source_job_removed(s.all_jobs, s.job_mapping_id)
       -- Not while staff are having it read. A check that was lost yesterday does not stop today's.
       and screening_v2.whatsapp_source_read_view(s.read_state, s.read_by_check, s.read_queued_at, s.read_started_at, p_now)
             not in ('waiting', 'reading')
     order by s.next_check_at, s.id
     limit greatest(0, least(coalesce(p_limit, 0), screening_v2.whatsapp_source_check_max()))
     for update skip locked
  ), taken as (
    update screening_v2.whatsapp_sources s
       set check_failed_since = case when s.read_by_check and s.read_state = 'reading'
                                     then coalesce(s.check_failed_since, s.read_started_at) else s.check_failed_since end,
           read_state = 'reading', read_by_check = true, read_attempt = s.read_attempt + 1, read_queued_at = p_now,
           read_started_at = p_now,
           -- The reason of the last failed check stays until this one answers (ruling S33).
           read_code = case when s.read_by_check and s.read_state = 'reading' then 'interrupted'
                            when s.check_failed_since is not null then s.read_code end,
           read_host = case when s.check_failed_since is not null and not (s.read_by_check and s.read_state = 'reading')
                            then s.read_host end,
           next_check_at = screening_v2.whatsapp_source_next_check(p_now)
      from due where s.id = due.id
    returning s.id, s.kind, s.url, s.all_jobs, s.read_attempt
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'kind', t.kind, 'url', t.url, 'all_jobs', t.all_jobs,
                                               'attempt', t.read_attempt) order by t.id), '[]'::jsonb)
    into v_items from taken t;
  return jsonb_build_object('status', 'ok', 'items', v_items);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. The bot reads. Order (ruling S4): one job before all jobs, one bot before both, newest made live first;
-- inside a source, page order. Sections are taken in that order up to the limit; the first that does not fit
-- and all after it are left out (make live keeps every pool under the limit, so this is a backstop). The label
-- staff gave a source is for Try it only: the workers never receive it, nor an address or a held line.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_source_pages(p_bot text, p_job uuid, p_drafts boolean, p_labels boolean)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with c as (
    select x.id, x.title, x.use_body, x.position, s.id as source_id, s.label, s.all_jobs,
           row_number() over w as rn,
           sum(char_length(x.title) + char_length(x.use_body)) over (w rows between unbounded preceding and current row) as run
      from screening_v2.whatsapp_sources s
      join screening_v2.whatsapp_source_versions v on v.source_id = s.id
      join screening_v2.whatsapp_source_sections x on x.version_id = v.id and x.use
     where s.archived_at is null and s.bot in (p_bot, 'both')
       and screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, x.judged) is null
       and (s.all_jobs or (s.job_mapping_id = p_job
                           and not screening_v2.whatsapp_source_job_removed(s.all_jobs, s.job_mapping_id)))
       and case when p_drafts is true
                then v.state = 'waiting' or not exists (select 1 from screening_v2.whatsapp_source_versions o
                                                         where o.source_id = s.id and o.state = 'waiting')
                else v.state = 'live' end
    window w as (order by s.all_jobs, (s.bot = 'both'), coalesce(v.live_at, v.read_at) desc, s.id, x.position)
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'title', c.title, 'text', c.use_body, 'one_job', not c.all_jobs,
                                               'source_id', c.source_id)
                            || case when p_labels then jsonb_build_object('source_label', c.label) else '{}'::jsonb end
                            order by c.rn), '[]'::jsonb)
    from c where c.run <= screening_v2.whatsapp_source_max_live_chars()
$$;

create or replace function screening_v2.whatsapp_source_for_thread(p_thread_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lane text;
  v_link uuid;
  v_job  uuid;
begin
  if not (screening_v2.whatsapp_source_switches() ->> 'in_use')::boolean then
    return jsonb_build_object('status', 'ok', 'enabled', false, 'pages', '[]'::jsonb);
  end if;
  select t.lane, t.application_link_id into v_lane, v_link from screening_v2.whatsapp_threads t where t.id = p_thread_id;
  if v_lane is null or v_lane not in ('warm', 'cold') then
    return jsonb_build_object('status', 'not_found');
  end if;
  select l.job_mapping_id into v_job from screening_v2.ashby_application_links l where l.id = v_link;
  return jsonb_build_object('status', 'ok', 'enabled', true,
                            'pages', screening_v2.whatsapp_source_pages('christy', v_job, false, false));
end;
$$;

create or replace function screening_v2.whatsapp_source_for_invite(p_invite_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_inv uuid;
  v_job uuid;
begin
  if not (screening_v2.whatsapp_source_switches() ->> 'in_use')::boolean then
    return jsonb_build_object('status', 'ok', 'enabled', false, 'pages', '[]'::jsonb);
  end if;
  select i.id, i.job_mapping_id into v_inv, v_job from screening_v2.whatsapp_lexy_invites i where i.id = p_invite_id;
  if v_inv is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  return jsonb_build_object('status', 'ok', 'enabled', true,
                            'pages', screening_v2.whatsapp_source_pages('lexy', v_job, false, false));
end;
$$;

-- Try it: the same sections for a bot and a job, with both switches ignored (ruling S25). With drafts, a
-- source's waiting version is read instead of its live one: admins only (ruling S20).
create or replace function screening_v2.whatsapp_source_try(p_bot text, p_job_mapping_id uuid, p_use_drafts boolean, p_actor_role text)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_actor_role is null or p_actor_role not in ('admin', 'interviewer')
     or (coalesce(p_use_drafts, false) and p_actor_role <> 'admin') then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_bot is null or p_bot not in ('christy', 'lexy') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  return jsonb_build_object('status', 'ok', 'switches', screening_v2.whatsapp_source_switches(),
                            'pages', screening_v2.whatsapp_source_pages(
                              p_bot, p_job_mapping_id, coalesce(p_use_drafts, false), p_actor_role = 'admin'));
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges: every function of this file is service_role only. (0238's loop covers its own prefix only.)
-- ═════════════════════════════════════════════════════════════════════════════════════════════
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2' and p.proname like 'whatsapp\_source\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
