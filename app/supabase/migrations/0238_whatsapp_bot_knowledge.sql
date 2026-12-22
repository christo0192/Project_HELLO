-- 0238_whatsapp_bot_knowledge.sql
--
-- BOT KNOWLEDGE (M057, release 1): facts and question-and-answer notes staff write in HIKU ("Bot knowledge"
-- page) that Christy and Lexy may use on WhatsApp. An item is written as a draft and reaches the bots only
-- when someone with the right to do so makes it live ("Make live", one item at a time). An edit to a live
-- item changes the working copy only: the bots keep reading the live copy until it is made live again.
--
-- WHAT IT ADDS:
--   §1 constants: the per-turn caps (40 items, 8,000 characters), at most 3 pay items, at most 500 open
--      items, the heading rule ("The phone call" is Christy only, "The interview" is Lexy only), the
--      heading order and the open-question topic to heading map; Teach's 30-day window; the text helpers
--      (fold, the knowledge contact check, the hidden-character check).
--   §2 tables: whatsapp_knowledge_items (working copy plus live copy; never deleted, archived instead),
--      whatsapp_knowledge_revisions (append only: History), whatsapp_knowledge_settings (one row: area
--      on/off, pay allowed, the official website, TA access), whatsapp_knowledge_events (audit, codes only,
--      append only).
--   §3 the item shape every write and the list answer with.
--   §4 staff functions: overview, list, save, make live, archive, restore, history, settings read and
--      write, the open-question groups (Teach) and one question's masked words (audited).
--   §5 bot reads: whatsapp_knowledge_for_thread (Christy), whatsapp_knowledge_for_invite (Lexy) and
--      whatsapp_knowledge_try_items (Try it, reads only).
--
-- NEVER ON = TODAY. No earlier function is re-declared: the chat claims, the settle path, the apply actions
-- and whatsapp_open_question_add are untouched (they are called, never replaced). The bots read items only
-- through the new for_thread / for_invite reads, and while no item is live those answer an empty list, so
-- every bot input stays byte for byte what it is today. The settings row is seeded with the area on
-- (owner, 2026-12-23: ships on), pay NOT allowed, no website and TA access OFF (the page is admin only).
-- Deleting the row reads as all off.
--
-- Who may do what is checked HERE as well as in the API: an interviewer may make live or archive only
-- while ta_access is on, and never an item whose working or live copy is a Pay item or covers all jobs
-- (forbidden_scope); only an admin writes the settings. Restore never touches the settings.
--
-- DEPLOY: additive. Four new tables, new functions only (every name starts with whatsapp_knowledge_), one
-- seeded settings row (on conflict do nothing). No custom SET clause beyond search_path (the migration
-- role is not a superuser). Forward only, re-runnable.
-- ROLLBACK: switch the area off in Settings (or set WHATSAPP_KNOWLEDGE_ENABLED=false on the API): the bots
-- then read nothing. To take it out entirely, a forward migration drops the four tables and the
-- whatsapp_knowledge_* functions; nothing else depends on them.

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. Constants (declared before the tables: the table checks call two of them).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_knowledge_max_items()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 40 $$;
create or replace function screening_v2.whatsapp_knowledge_max_chars()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 8000 $$;
-- Pay items a read returns at most (they never reach the model; code sends the first one word for word).
create or replace function screening_v2.whatsapp_knowledge_max_pay_items()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 3 $$;
-- Non-archived items in the whole table.
create or replace function screening_v2.whatsapp_knowledge_max_open_items()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 500 $$;

-- "The phone call" is Christy's only; "The interview" is Lexy's only.
create or replace function screening_v2.whatsapp_knowledge_heading_ok(p_heading text, p_bot text)
returns boolean language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select p_heading is not null and p_bot is not null
     and (p_heading <> 'the_call' or p_bot = 'christy')
     and (p_heading <> 'the_interview' or p_bot = 'lexy')
$$;

create or replace function screening_v2.whatsapp_knowledge_heading_rank(p_heading text)
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select case p_heading
           when 'pay' then 1 when 'location' then 2 when 'timings' then 3 when 'the_call' then 4
           when 'the_interview' then 5 when 'after' then 6 when 'company' then 7 when 'other' then 8
           else 9 end
$$;

-- The heading an open question's topic suggests (Teach: "Answer this").
create or replace function screening_v2.whatsapp_knowledge_topic_heading(p_topic text)
returns text language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select case p_topic
           when 'salary' then 'pay' when 'location' then 'location' when 'work_hours' then 'timings'
           when 'job_details' then 'other' when 'company' then 'company' when 'interview' then 'the_interview'
           when 'booking' then 'the_interview' when 'process' then 'after' when 'other' then 'other'
           else 'other' end
$$;

-- Teach's window: unresolved questions of the last N days. The overview count and the words read use it;
-- the API's KNOWLEDGE_QUESTIONS_WINDOW_DAYS (the `since` it passes to whatsapp_knowledge_questions) must
-- equal it (pinned by whatsapp-knowledge-migration.test.ts).
create or replace function screening_v2.whatsapp_knowledge_question_window_days()
returns integer language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$ select 30 $$;

-- A text as the checks below read it: compatibility forms folded (NFKC: full-width "ｗｗｗ", "９", "＠" and
-- mathematical digits become ASCII), the digits of the Indian scripts and Arabic as ASCII digits, and the
-- invisible characters (zero-width, joiners, bidirectional marks, soft hyphen) taken out, so "h<ZWSP>ttps"
-- reads "https". Needs a UTF8 database (normalize); Supabase is.
create or replace function screening_v2.whatsapp_knowledge_fold(p_text text)
returns text language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select regexp_replace(
           translate(normalize(coalesce(p_text, ''), nfkc),
                     U&'\0660\0661\0662\0663\0664\0665\0666\0667\0668\0669\06F0\06F1\06F2\06F3\06F4\06F5\06F6\06F7\06F8\06F9\0966\0967\0968\0969\096A\096B\096C\096D\096E\096F\09E6\09E7\09E8\09E9\09EA\09EB\09EC\09ED\09EE\09EF\0A66\0A67\0A68\0A69\0A6A\0A6B\0A6C\0A6D\0A6E\0A6F\0AE6\0AE7\0AE8\0AE9\0AEA\0AEB\0AEC\0AED\0AEE\0AEF\0B66\0B67\0B68\0B69\0B6A\0B6B\0B6C\0B6D\0B6E\0B6F\0BE6\0BE7\0BE8\0BE9\0BEA\0BEB\0BEC\0BED\0BEE\0BEF\0C66\0C67\0C68\0C69\0C6A\0C6B\0C6C\0C6D\0C6E\0C6F\0CE6\0CE7\0CE8\0CE9\0CEA\0CEB\0CEC\0CED\0CEE\0CEF\0D66\0D67\0D68\0D69\0D6A\0D6B\0D6C\0D6D\0D6E\0D6F',
                     '0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789'),
           '[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]', '', 'g')
$$;

-- 0238's own contact backstop for knowledge texts (0222's whatsapp_text_has_contact is NOT re-declared and
-- no longer called here: see the note on chk_whatsapp_knowledge_items_no_contact). On the folded text: a
-- link (scheme, www., a host with a well-known top-level part, a host followed by a path), an email address
-- (also without a top-level part, and spelled "x at y dot com"), a phone number (10 or more digits with at
-- most 2 spaces, dots, dashes, brackets or underscores between two digits: "98765  43210", "98765.43210",
-- "+91 (987) 654-3210") or one read out (7 or more digit words in a row). Honest text passes: a PIN code
-- (6 digits), a year, "IK-2025-114", "2024-2025", "11 AM to 8 PM", "10000 - 20000", "₹15,000-₹25,000".
create or replace function screening_v2.whatsapp_knowledge_text_has_contact(p_text text)
returns boolean language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select f ~* '(https?:/|\mwww\.|[[:alnum:]._%+-]@[[:alnum:]-]{2,})'
      or f ~* '\m[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)*\.(com|in|org|net|co|io|ai|me|info|biz|app|dev|xyz|online|site|tech|store|link|page|live|cloud|ly|careers|jobs)\M'
      or f ~* '\m[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+[[:space:]]?/[[:alnum:]]'
      or f ~* '(\mat\M|\(at\)|\[at\])[[:space:]]*[a-z0-9-]+[[:space:]]*(\mdot\M|\(dot\)|\[dot\])[[:space:]]*[a-z]{2,}'
      or f ~ '[0-9]([[:space:].()_-]{0,2}[0-9]){9,}'
      or f ~* '\m(zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple)\M([^[:alnum:]]+(zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple)\M){6,}'
    from (select screening_v2.whatsapp_knowledge_fold(p_text) as f) x
$$;

-- A control character (tab, line feed and carriage return allowed), a bidirectional override or isolate, a
-- direction mark or a zero-width space / word joiner / byte-order mark. The Pay line reaches WhatsApp word
-- for word. ZWNJ and ZWJ (U+200C, U+200D) are allowed: Indian scripts and emoji use them (the contact
-- check reads the text with them taken out).
create or replace function screening_v2.whatsapp_knowledge_text_has_hidden(p_text text)
returns boolean language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select coalesce(p_text, '')
         ~ '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F؜᠎​‎‏‪-‮⁠-⁤⁦-⁩﻿]'
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. Tables.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The job is the ashby_job_mappings row id. One live mapping per Ashby job (uq_ashby_job_mappings_live_job)
-- and cold and warm share it, so no item crosses lanes. But archiving a mapping and adding the job again
-- gives a NEW id: that job's one-job items stay on the old id and silently stop reaching new candidates
-- (fails safe: less knowledge, never a wrong scope), and the overview's job list (non-archived only) hides
-- the old mapping. A later release should show live items on archived mappings with a warning.
create table if not exists screening_v2.whatsapp_knowledge_items (
  id                  uuid primary key default gen_random_uuid(),
  bot                 text not null,
  job_mapping_id      uuid null references screening_v2.ashby_job_mappings(id) on delete cascade,
  heading             text not null,
  question            text null,
  body                text not null,
  status              text not null default 'draft',
  version             integer not null default 1,
  live_bot            text null,
  live_job_mapping_id uuid null references screening_v2.ashby_job_mappings(id) on delete cascade,
  live_heading        text null,
  live_question       text null,
  live_body           text null,
  live_at             timestamptz null,
  live_by             uuid null,
  source_question_id  uuid null,
  created_by          uuid null,
  updated_by          uuid null,
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  constraint chk_whatsapp_knowledge_items_bot check (
    bot in ('christy', 'lexy', 'both') and (live_bot is null or live_bot in ('christy', 'lexy', 'both'))),
  constraint chk_whatsapp_knowledge_items_heading check (
    heading in ('pay', 'location', 'timings', 'the_call', 'the_interview', 'after', 'company', 'other')
    and (live_heading is null
         or live_heading in ('pay', 'location', 'timings', 'the_call', 'the_interview', 'after', 'company', 'other'))),
  constraint chk_whatsapp_knowledge_items_heading_bot check (
    screening_v2.whatsapp_knowledge_heading_ok(heading, bot)
    and (live_heading is null or screening_v2.whatsapp_knowledge_heading_ok(live_heading, live_bot))),
  constraint chk_whatsapp_knowledge_items_question check (
    (question is null or char_length(btrim(question)) between 1 and 300)
    and (live_question is null or char_length(btrim(live_question)) between 1 and 300)),
  constraint chk_whatsapp_knowledge_items_body check (
    char_length(btrim(body)) between 1 and (case when heading = 'pay' then 400 else 1200 end)
    and (live_body is null
         or char_length(btrim(live_body)) between 1 and (case when live_heading = 'pay' then 400 else 1200 end))),
  constraint chk_whatsapp_knowledge_items_status check (status in ('draft', 'live', 'archived')),
  constraint chk_whatsapp_knowledge_items_live check (
    (status = 'live') = (live_body is not null)
    and (live_body is null) = (live_at is null)
    and (live_body is null) = (live_heading is null)
    and (live_body is null) = (live_bot is null)),
  -- Every UPDATE re-checks the whole row. A later migration that TIGHTENS whatsapp_knowledge_text_has_contact
  -- (or _has_hidden) would leave any existing item that now matches unable to be archived, restored or made
  -- live (check_violation: the API answers 503 knowledge_unavailable). Such a migration must first find and
  -- fix (or archive with the old rule) the matching rows, in the same file.
  constraint chk_whatsapp_knowledge_items_no_contact check (
    not screening_v2.whatsapp_knowledge_text_has_contact(body)
    and not screening_v2.whatsapp_knowledge_text_has_contact(question)
    and not screening_v2.whatsapp_knowledge_text_has_contact(live_body)
    and not screening_v2.whatsapp_knowledge_text_has_contact(live_question)),
  constraint chk_whatsapp_knowledge_items_no_hidden check (
    not screening_v2.whatsapp_knowledge_text_has_hidden(body)
    and not screening_v2.whatsapp_knowledge_text_has_hidden(question)
    and not screening_v2.whatsapp_knowledge_text_has_hidden(live_body)
    and not screening_v2.whatsapp_knowledge_text_has_hidden(live_question)),
  constraint chk_whatsapp_knowledge_items_version check (version >= 1)
);
create index if not exists idx_whatsapp_knowledge_items_job
  on screening_v2.whatsapp_knowledge_items (job_mapping_id);
create index if not exists idx_whatsapp_knowledge_items_live_job
  on screening_v2.whatsapp_knowledge_items (live_job_mapping_id);
create index if not exists idx_whatsapp_knowledge_items_status
  on screening_v2.whatsapp_knowledge_items (status, updated_at desc);

create table if not exists screening_v2.whatsapp_knowledge_revisions (
  id             uuid primary key default gen_random_uuid(),
  item_id        uuid not null references screening_v2.whatsapp_knowledge_items(id) on delete cascade,
  item_version   integer not null,
  action         text not null,
  actor_id       uuid null,
  at             timestamptz not null,
  bot            text not null,
  heading        text not null,
  job_mapping_id uuid null,
  question       text null,
  body           text not null,
  status         text not null,
  restored_from  uuid null references screening_v2.whatsapp_knowledge_revisions(id),
  constraint chk_whatsapp_knowledge_revisions_action check (action in ('create', 'edit', 'make_live', 'archive', 'restore')),
  constraint chk_whatsapp_knowledge_revisions_status check (status in ('draft', 'live', 'archived')),
  constraint chk_whatsapp_knowledge_revisions_bot check (bot in ('christy', 'lexy', 'both')),
  constraint chk_whatsapp_knowledge_revisions_heading check (
    heading in ('pay', 'location', 'timings', 'the_call', 'the_interview', 'after', 'company', 'other')),
  constraint chk_whatsapp_knowledge_revisions_question check (
    question is null or char_length(btrim(question)) between 1 and 300),
  constraint chk_whatsapp_knowledge_revisions_body check (
    char_length(btrim(body)) between 1 and (case when heading = 'pay' then 400 else 1200 end)),
  constraint chk_whatsapp_knowledge_revisions_version check (item_version >= 1)
);
create index if not exists idx_whatsapp_knowledge_revisions_item
  on screening_v2.whatsapp_knowledge_revisions (item_id, at desc);
create index if not exists idx_whatsapp_knowledge_revisions_at
  on screening_v2.whatsapp_knowledge_revisions (at desc, id desc);
create index if not exists idx_whatsapp_knowledge_revisions_restored
  on screening_v2.whatsapp_knowledge_revisions (restored_from);

create table if not exists screening_v2.whatsapp_knowledge_settings (
  id          smallint primary key default 1,
  enabled     boolean not null default false,
  pay_allowed boolean not null default false,
  ta_access   boolean not null default false,
  website     text null,
  version     integer not null default 1,
  updated_by  uuid null,
  updated_at  timestamptz not null,
  constraint chk_whatsapp_knowledge_settings_id check (id = 1),
  constraint chk_whatsapp_knowledge_settings_website check (
    website is null
    or (char_length(website) <= 200
        and website ~ '^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(/[A-Za-z0-9._~/-]*)?$'
        and website !~ '^https://([^/]*\.)?xn--'
        and website !~ '^https://[^/]*\.[0-9]+(/|$)'
        and website !~ '^https://.+//')),
  constraint chk_whatsapp_knowledge_settings_version check (version >= 1)
);

create table if not exists screening_v2.whatsapp_knowledge_events (
  id          uuid primary key default gen_random_uuid(),
  at          timestamptz not null,
  actor_id    uuid null,
  action      text not null,
  question_id uuid null,
  constraint chk_whatsapp_knowledge_events_action check (action in (
    'enabled_on', 'enabled_off', 'pay_on', 'pay_off', 'website_set', 'website_cleared', 'ta_access_on',
    'ta_access_off', 'question_read'))
);
create index if not exists idx_whatsapp_knowledge_events_at on screening_v2.whatsapp_knowledge_events (at);

comment on table screening_v2.whatsapp_knowledge_items is
  '0238 Bot knowledge: one row per item. The working columns are what staff edit; the live_* columns are '
  'what the bots read, copied only by whatsapp_knowledge_make_live. No URL, email or phone number.';
comment on table screening_v2.whatsapp_knowledge_revisions is
  '0238 Bot knowledge History: append only, one row per create, edit, make live, archive and restore.';
comment on table screening_v2.whatsapp_knowledge_settings is
  '0238 Bot knowledge settings: exactly one row (id 1). A missing row reads as all off.';
comment on table screening_v2.whatsapp_knowledge_events is
  '0238 Bot knowledge audit: settings changes and reads of a candidate''s question words. Codes only.';

do $$
declare t text;
begin
  foreach t in array array['whatsapp_knowledge_items', 'whatsapp_knowledge_revisions', 'whatsapp_knowledge_settings',
                           'whatsapp_knowledge_events'] loop
    execute format('alter table screening_v2.%I enable row level security', t);
    execute format('revoke all on screening_v2.%I from public, anon, authenticated', t);
    -- History and the audit are append only and items are never deleted (archive instead), even for the
    -- service role: no delete means no cascade that would wipe an item's History. No function deletes a
    -- row of these tables; every write goes through a security definer function owned by the migration role.
    execute format('revoke all on screening_v2.%I from service_role', t);
    if t in ('whatsapp_knowledge_revisions', 'whatsapp_knowledge_events') then
      execute format('grant select, insert on screening_v2.%I to service_role', t);
    elsif t = 'whatsapp_knowledge_items' then
      execute format('grant select, insert, update on screening_v2.%I to service_role', t);
    else
      execute format('grant select, insert, update, delete on screening_v2.%I to service_role', t);
    end if;
  end loop;
end;
$$;

-- The one row (owner, 2026-12-23: ships on; pay not allowed, no website, admin only). Re-runnable.
insert into screening_v2.whatsapp_knowledge_settings (id, enabled, pay_allowed, website, ta_access, version, updated_by, updated_at)
values (1, true, false, null, false, 1, null, now())
on conflict (id) do nothing;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. The item shape.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_knowledge_item_json(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
           'id', i.id, 'bot', i.bot, 'job_mapping_id', i.job_mapping_id,
           'job_title', (select coalesce(nullif(btrim(m.label), ''), ro.title) from screening_v2.ashby_job_mappings m
                           left join screening_v2.roles ro on ro.id = m.role_id where m.id = i.job_mapping_id),
           'heading', i.heading, 'kind', case when i.question is null then 'note' else 'qa' end,
           'question', i.question, 'body', i.body, 'status', i.status, 'version', i.version,
           'live', case when i.live_body is null then null else jsonb_build_object(
                     'bot', i.live_bot, 'job_mapping_id', i.live_job_mapping_id, 'heading', i.live_heading,
                     'kind', case when i.live_question is null then 'note' else 'qa' end,
                     'question', i.live_question, 'body', i.live_body, 'at', i.live_at,
                     'by_name', screening_v2.whatsapp_staff_first_name(i.live_by)) end,
           'has_changes', i.status = 'live'
                          and (i.bot is distinct from i.live_bot or i.job_mapping_id is distinct from i.live_job_mapping_id
                               or i.heading is distinct from i.live_heading or i.question is distinct from i.live_question
                               or i.body is distinct from i.live_body),
           'needs_admin', i.heading = 'pay' or i.job_mapping_id is null
                          or (i.status = 'live' and (i.live_heading = 'pay' or i.live_job_mapping_id is null)),
           'source_question_id', i.source_question_id,
           'created_at', i.created_at, 'updated_at', i.updated_at,
           'updated_by_name', screening_v2.whatsapp_staff_first_name(i.updated_by))
    from screening_v2.whatsapp_knowledge_items i
   where i.id = p_id
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. Staff functions.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- The settings as every staff answer shows them; a missing row reads as all off, version 0.
create or replace function screening_v2.whatsapp_knowledge_settings_read()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object('status', 'ok', 'settings', coalesce(
    (select jsonb_build_object('enabled', s.enabled, 'pay_allowed', s.pay_allowed, 'website', s.website,
                               'ta_access', s.ta_access, 'version', s.version, 'updated_at', s.updated_at,
                               'updated_by_name', screening_v2.whatsapp_staff_first_name(s.updated_by))
       from screening_v2.whatsapp_knowledge_settings s where s.id = 1),
    jsonb_build_object('enabled', false, 'pay_allowed', false, 'website', null, 'ta_access', false, 'version', 0,
                       'updated_at', null, 'updated_by_name', null)))
$$;

create or replace function screening_v2.whatsapp_knowledge_overview(p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_jobs   jsonb;
  v_pools  jsonb;
  v_counts jsonb;
begin
  if p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', j.id, 'name', j.name, 'status', j.status) order by j.name, j.id),
                  '[]'::jsonb)
    into v_jobs
    from (select m.id, coalesce(nullif(btrim(m.label), ''), ro.title, 'Untitled job') as name, m.status
            from screening_v2.ashby_job_mappings m
            left join screening_v2.roles ro on ro.id = m.role_id
           where m.archived_at is null) j;
  select jsonb_build_object(
           'draft', count(*) filter (where i.status = 'draft'),
           'live', count(*) filter (where i.status = 'live'),
           'live_with_changes', count(*) filter (
             where i.status = 'live'
               and (i.bot is distinct from i.live_bot or i.job_mapping_id is distinct from i.live_job_mapping_id
                    or i.heading is distinct from i.live_heading or i.question is distinct from i.live_question
                    or i.body is distinct from i.live_body)),
           'archived', count(*) filter (where i.status = 'archived'))
    into v_counts
    from screening_v2.whatsapp_knowledge_items i;
  -- What reaches the model per bot and job (pay items never do).
  select coalesce(jsonb_agg(jsonb_build_object('bot', p.bot, 'job_mapping_id', p.job, 'items', p.items, 'chars', p.chars)
                            order by p.bot, p.job nulls first), '[]'::jsonb)
    into v_pools
    from (select b.bot, jj.job,
                 count(i.id) as items,
                 coalesce(sum(char_length(coalesce(i.live_question, '')) + char_length(i.live_body)), 0) as chars
            from (values ('christy'), ('lexy')) b(bot)
            cross join (select null::uuid as job
                        union all
                        select m.id from screening_v2.ashby_job_mappings m where m.archived_at is null) jj
            join screening_v2.whatsapp_knowledge_items i
              on i.status = 'live' and i.live_heading <> 'pay' and i.live_bot in (b.bot, 'both')
             and (i.live_job_mapping_id is null or i.live_job_mapping_id = jj.job)
           group by b.bot, jj.job) p
   where p.items > 0;
  return jsonb_build_object(
    'status', 'ok',
    'settings', screening_v2.whatsapp_knowledge_settings_read() -> 'settings',
    'counts', v_counts,
    'jobs', v_jobs,
    'pools', v_pools,
    'open_questions', (select count(*) from screening_v2.whatsapp_open_questions q
                        where q.resolved_at is null
                          and q.created_at >= p_now - make_interval(
                                days => screening_v2.whatsapp_knowledge_question_window_days())));
end;
$$;

create or replace function screening_v2.whatsapp_knowledge_list(p_bot text, p_job_mapping_id uuid, p_include_archived boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_items jsonb;
  v_total integer;
begin
  if p_bot is not null and p_bot not in ('christy', 'lexy') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  with m as (
    select i.id, i.heading, i.updated_at
      from screening_v2.whatsapp_knowledge_items i
     where (coalesce(p_include_archived, false) or i.status <> 'archived')
       and (p_bot is null or i.bot in (p_bot, 'both') or i.live_bot in (p_bot, 'both'))
       and (p_job_mapping_id is null
            or i.job_mapping_id is null or i.job_mapping_id = p_job_mapping_id
            or (i.status = 'live' and (i.live_job_mapping_id is null or i.live_job_mapping_id = p_job_mapping_id)))
  )
  select (select count(*) from m),
         coalesce((select jsonb_agg(screening_v2.whatsapp_knowledge_item_json(x.id) order by x.r, x.updated_at desc, x.id)
                     from (select m.id, m.updated_at, screening_v2.whatsapp_knowledge_heading_rank(m.heading) as r
                             from m
                            order by 3, m.updated_at desc, m.id
                            limit screening_v2.whatsapp_knowledge_max_open_items()) x), '[]'::jsonb)
    into v_total, v_items;
  return jsonb_build_object('status', 'ok', 'items', v_items, 'total', v_total);
end;
$$;

-- Create (p_id null) or edit the WORKING copy. Never touches the live copy or the status.
create or replace function screening_v2.whatsapp_knowledge_save(
  p_id uuid, p_bot text, p_job_mapping_id uuid, p_heading text, p_question text, p_body text,
  p_source_question_id uuid, p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_q   text := nullif(btrim(coalesce(p_question, '')), '');
  v_b   text := btrim(coalesce(p_body, ''));
  v_row screening_v2.whatsapp_knowledge_items%rowtype;
  v_id  uuid;
  v_src uuid;
  v_tok text;
begin
  if p_now is null or not isfinite(p_now) or p_actor is null
     or p_bot is null or p_bot not in ('christy', 'lexy', 'both')
     or p_heading is null
     or p_heading not in ('pay', 'location', 'timings', 'the_call', 'the_interview', 'after', 'company', 'other')
     or char_length(v_b) < 1 or char_length(v_b) > (case when p_heading = 'pay' then 400 else 1200 end)
     or (v_q is not null and char_length(v_q) > 300)
     -- Control characters, bidirectional overrides, zero-width characters (the API refuses the C0 ones too).
     or screening_v2.whatsapp_knowledge_text_has_hidden(v_b) or screening_v2.whatsapp_knowledge_text_has_hidden(v_q) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if not screening_v2.whatsapp_knowledge_heading_ok(p_heading, p_bot) then
    return jsonb_build_object('status', 'blocked_text', 'reasons', jsonb_build_array('wrong_heading'));
  end if;
  if screening_v2.whatsapp_knowledge_text_has_contact(v_b) or screening_v2.whatsapp_knowledge_text_has_contact(v_q) then
    return jsonb_build_object('status', 'blocked_text', 'reasons', jsonb_build_array('contact'));
  end if;
  if p_job_mapping_id is not null and not exists (
       select 1 from screening_v2.ashby_job_mappings m where m.id = p_job_mapping_id and m.archived_at is null) then
    return jsonb_build_object('status', 'not_found', 'what', 'job');
  end if;

  if p_id is not null then
    if p_expected_version is null then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    select * into v_row from screening_v2.whatsapp_knowledge_items where id = p_id for update;
    if v_row.id is null then
      return jsonb_build_object('status', 'not_found', 'what', 'item');
    end if;
  end if;
  -- "Answer this": a NEW source question must be one Teach can list (it exists and is unresolved), or
  -- make live would resolve any question by its id. An edit that passes null (the API always does) keeps
  -- the stored one, which may have been resolved since.
  if p_source_question_id is not null and p_source_question_id is distinct from v_row.source_question_id
     and not exists (select 1 from screening_v2.whatsapp_open_questions oq
                      where oq.id = p_source_question_id and oq.resolved_at is null) then
    return jsonb_build_object('status', 'not_found', 'what', 'question');
  end if;
  -- The candidate who asked must never be named in what every candidate will read: refuse any word of 3 or
  -- more letters of their name (whole word, any case) in the question or the text. Reachable while the
  -- question row exists (an erased conversation takes it with it).
  v_src := coalesce(p_source_question_id, v_row.source_question_id);
  if v_src is not null then
    for v_tok in
      select distinct w
        from screening_v2.whatsapp_open_questions oq
        join screening_v2.whatsapp_threads t on t.id = oq.thread_id
        join screening_v2.candidates k on k.id = t.candidate_id
       cross join lateral regexp_split_to_table(screening_v2.whatsapp_knowledge_fold(k.name), '[^[:alpha:]]+') w
       where oq.id = v_src and char_length(w) >= 3
    loop
      -- Letters only (split on everything else): no regex character can reach the pattern.
      if screening_v2.whatsapp_knowledge_fold(v_b || ' ' || coalesce(v_q, ''))
           ~* ('(?<![[:alpha:]])' || v_tok || '(?![[:alpha:]])') then
        return jsonb_build_object('status', 'blocked_text', 'reasons', jsonb_build_array('person_name'));
      end if;
    end loop;
  end if;

  if p_id is null then
    if p_expected_version is not null then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    if (select count(*) from screening_v2.whatsapp_knowledge_items where status <> 'archived')
         >= screening_v2.whatsapp_knowledge_max_open_items() then
      return jsonb_build_object('status', 'over_limit', 'reason', 'too_many_items',
                                'max_items', screening_v2.whatsapp_knowledge_max_open_items());
    end if;
    insert into screening_v2.whatsapp_knowledge_items
      (bot, job_mapping_id, heading, question, body, status, version, source_question_id,
       created_by, updated_by, created_at, updated_at)
    values (p_bot, p_job_mapping_id, p_heading, v_q, v_b, 'draft', 1, p_source_question_id,
            p_actor, p_actor, p_now, p_now)
    returning id into v_id;
    insert into screening_v2.whatsapp_knowledge_revisions
      (item_id, item_version, action, actor_id, at, bot, heading, job_mapping_id, question, body, status)
    values (v_id, 1, 'create', p_actor, p_now, p_bot, p_heading, p_job_mapping_id, v_q, v_b, 'draft');
    return jsonb_build_object('status', 'ok', 'item', screening_v2.whatsapp_knowledge_item_json(v_id));
  end if;

  if v_row.version <> p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_row.version);
  end if;
  if v_row.status = 'archived' then
    return jsonb_build_object('status', 'invalid_state');
  end if;
  update screening_v2.whatsapp_knowledge_items
     set bot = p_bot, job_mapping_id = p_job_mapping_id, heading = p_heading, question = v_q, body = v_b,
         source_question_id = coalesce(p_source_question_id, source_question_id),
         version = version + 1, updated_by = p_actor, updated_at = p_now
   where id = p_id;
  insert into screening_v2.whatsapp_knowledge_revisions
    (item_id, item_version, action, actor_id, at, bot, heading, job_mapping_id, question, body, status)
  values (p_id, v_row.version + 1, 'edit', p_actor, p_now, p_bot, p_heading, p_job_mapping_id, v_q, v_b, v_row.status);
  return jsonb_build_object('status', 'ok', 'item', screening_v2.whatsapp_knowledge_item_json(p_id));
end;
$$;

-- Copy the working copy to the live copy. An interviewer needs ta_access and may never make live (or
-- replace) a Pay item or an all-jobs item: SQL enforces this whatever the API did.
create or replace function screening_v2.whatsapp_knowledge_make_live(
  p_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row   screening_v2.whatsapp_knowledge_items%rowtype;
  v_add   integer;
  v_bot   text;
  v_job   uuid;
  v_n     integer;
  v_c     integer;
  v_jobs  uuid[];
  v_ta    boolean;
begin
  if p_id is null or p_expected_version is null or p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_actor_role is null or p_actor_role not in ('admin', 'interviewer') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  -- Under a share lock: an admin turning ta_access off waits for this write, or this write waits and then
  -- reads it off (no make live / archive commits just after the switch went off).
  if p_actor_role = 'interviewer' then
    select s.ta_access into v_ta from screening_v2.whatsapp_knowledge_settings s where s.id = 1 for share;
    if v_ta is not true then
      return jsonb_build_object('status', 'forbidden');
    end if;
  end if;
  -- One make-live at a time, so two at once cannot both pass the pool cap (each reads the pools, then
  -- writes; without the lock both could count the same 39 and leave 41 live, and the read cap would then
  -- silently drop the newest).
  perform pg_advisory_xact_lock(hashtext('screening_v2.whatsapp_knowledge_make_live'));
  select * into v_row from screening_v2.whatsapp_knowledge_items where id = p_id for update;
  if v_row.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'item');
  end if;
  if v_row.version <> p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_row.version);
  end if;
  if v_row.status = 'archived' then
    return jsonb_build_object('status', 'invalid_state');
  end if;
  if p_actor_role = 'interviewer'
     and (v_row.heading = 'pay' or v_row.job_mapping_id is null
          or (v_row.status = 'live' and (v_row.live_heading = 'pay' or v_row.live_job_mapping_id is null))) then
    return jsonb_build_object('status', 'forbidden_scope', 'needs', 'admin');
  end if;
  if v_row.status = 'live'
     and v_row.bot is not distinct from v_row.live_bot and v_row.job_mapping_id is not distinct from v_row.live_job_mapping_id
     and v_row.heading is not distinct from v_row.live_heading and v_row.question is not distinct from v_row.live_question
     and v_row.body is not distinct from v_row.live_body then
    return jsonb_build_object('status', 'ok', 'item', screening_v2.whatsapp_knowledge_item_json(p_id), 'unchanged', true);
  end if;
  if v_row.job_mapping_id is not null and not exists (
       select 1 from screening_v2.ashby_job_mappings m where m.id = v_row.job_mapping_id and m.archived_at is null) then
    return jsonb_build_object('status', 'not_found', 'what', 'job');
  end if;

  -- The per-turn cap, for every pool this item's working copy joins (pay items never count).
  if v_row.heading <> 'pay' then
    v_add := char_length(coalesce(v_row.question, '')) + char_length(v_row.body);
    foreach v_bot in array (case v_row.bot when 'both' then array['christy', 'lexy'] else array[v_row.bot] end) loop
      if v_row.job_mapping_id is not null then
        v_jobs := array[v_row.job_mapping_id];
      else
        v_jobs := array[null::uuid] || coalesce((
          select array_agg(distinct i.live_job_mapping_id order by i.live_job_mapping_id)
            from screening_v2.whatsapp_knowledge_items i
           where i.status = 'live' and i.id <> p_id and i.live_heading <> 'pay'
             and i.live_bot in (v_bot, 'both') and i.live_job_mapping_id is not null), array[]::uuid[]);
      end if;
      foreach v_job in array v_jobs loop
        select count(*) + 1,
               coalesce(sum(char_length(coalesce(i.live_question, '')) + char_length(i.live_body)), 0) + v_add
          into v_n, v_c
          from screening_v2.whatsapp_knowledge_items i
         where i.status = 'live' and i.id <> p_id and i.live_heading <> 'pay'
           and i.live_bot in (v_bot, 'both')
           and (i.live_job_mapping_id is null or i.live_job_mapping_id = v_job);
        if v_n > screening_v2.whatsapp_knowledge_max_items() or v_c > screening_v2.whatsapp_knowledge_max_chars() then
          return jsonb_build_object('status', 'over_limit', 'reason', 'pool', 'bot', v_bot, 'job_mapping_id', v_job,
                                    'items', v_n, 'chars', v_c,
                                    'max_items', screening_v2.whatsapp_knowledge_max_items(),
                                    'max_chars', screening_v2.whatsapp_knowledge_max_chars());
        end if;
      end loop;
    end loop;
  end if;

  update screening_v2.whatsapp_knowledge_items
     set live_bot = bot, live_job_mapping_id = job_mapping_id, live_heading = heading, live_question = question,
         live_body = body, live_at = p_now, live_by = p_actor, status = 'live', version = version + 1,
         updated_by = p_actor, updated_at = p_now
   where id = p_id;
  insert into screening_v2.whatsapp_knowledge_revisions
    (item_id, item_version, action, actor_id, at, bot, heading, job_mapping_id, question, body, status)
  values (p_id, v_row.version + 1, 'make_live', p_actor, p_now, v_row.bot, v_row.heading, v_row.job_mapping_id,
          v_row.question, v_row.body, 'live');
  -- "Answer this": the question it was written from is answered once the bots know it. 0222 requires an
  -- answer id for 'answered': it gets this knowledge item's id. Neither whatsapp_open_questions.
  -- resolved_answer_id nor whatsapp_staff_events.answer_id has a foreign key, and no reader joins them to
  -- whatsapp_answers (the WhatsApp page lists only unresolved questions). A question resolved since the
  -- save (dismissed, or by another item) is left as it is: the call answers not_found, ignored here.
  if v_row.source_question_id is not null then
    perform screening_v2.whatsapp_open_question_resolve(v_row.source_question_id, 'answered', p_id, p_actor, p_now);
  end if;
  return jsonb_build_object('status', 'ok', 'item', screening_v2.whatsapp_knowledge_item_json(p_id));
end;
$$;

create or replace function screening_v2.whatsapp_knowledge_archive(
  p_id uuid, p_expected_version integer, p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.whatsapp_knowledge_items%rowtype;
  v_ta  boolean;
begin
  if p_id is null or p_expected_version is null or p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_actor_role is null or p_actor_role not in ('admin', 'interviewer') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  -- Under a share lock: an admin turning ta_access off waits for this write, or this write waits and then
  -- reads it off (no make live / archive commits just after the switch went off).
  if p_actor_role = 'interviewer' then
    select s.ta_access into v_ta from screening_v2.whatsapp_knowledge_settings s where s.id = 1 for share;
    if v_ta is not true then
      return jsonb_build_object('status', 'forbidden');
    end if;
  end if;
  select * into v_row from screening_v2.whatsapp_knowledge_items where id = p_id for update;
  if v_row.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'item');
  end if;
  if v_row.version <> p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_row.version);
  end if;
  if v_row.status = 'archived' then
    return jsonb_build_object('status', 'invalid_state');
  end if;
  if p_actor_role = 'interviewer' and v_row.status = 'live'
     and (v_row.live_heading = 'pay' or v_row.live_job_mapping_id is null) then
    return jsonb_build_object('status', 'forbidden_scope', 'needs', 'admin');
  end if;
  update screening_v2.whatsapp_knowledge_items
     set live_bot = null, live_job_mapping_id = null, live_heading = null, live_question = null, live_body = null,
         live_at = null, live_by = null, status = 'archived', version = version + 1,
         updated_by = p_actor, updated_at = p_now
   where id = p_id;
  insert into screening_v2.whatsapp_knowledge_revisions
    (item_id, item_version, action, actor_id, at, bot, heading, job_mapping_id, question, body, status)
  values (p_id, v_row.version + 1, 'archive', p_actor, p_now, v_row.bot, v_row.heading, v_row.job_mapping_id,
          v_row.question, v_row.body, 'archived');
  return jsonb_build_object('status', 'ok', 'item', screening_v2.whatsapp_knowledge_item_json(p_id));
end;
$$;

-- Put an earlier text back into the WORKING copy. Archived becomes draft; a live item stays live with its
-- live copy untouched (the restored text reaches the bots only when made live). Never reads or writes the
-- settings.
create or replace function screening_v2.whatsapp_knowledge_restore(
  p_id uuid, p_revision_id uuid, p_expected_version integer, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.whatsapp_knowledge_items%rowtype;
  v_rev screening_v2.whatsapp_knowledge_revisions%rowtype;
  v_st  text;
begin
  if p_id is null or p_revision_id is null or p_expected_version is null or p_actor is null
     or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_row from screening_v2.whatsapp_knowledge_items where id = p_id for update;
  if v_row.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'item');
  end if;
  if v_row.version <> p_expected_version then
    return jsonb_build_object('status', 'version_conflict', 'version', v_row.version);
  end if;
  select * into v_rev from screening_v2.whatsapp_knowledge_revisions where id = p_revision_id and item_id = p_id;
  if v_rev.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'revision');
  end if;
  if v_rev.job_mapping_id is not null and not exists (
       select 1 from screening_v2.ashby_job_mappings m where m.id = v_rev.job_mapping_id and m.archived_at is null) then
    return jsonb_build_object('status', 'not_found', 'what', 'job');
  end if;
  if v_row.status = 'archived'
     and (select count(*) from screening_v2.whatsapp_knowledge_items where status <> 'archived')
         >= screening_v2.whatsapp_knowledge_max_open_items() then
    return jsonb_build_object('status', 'over_limit', 'reason', 'too_many_items',
                              'max_items', screening_v2.whatsapp_knowledge_max_open_items());
  end if;
  v_st := case when v_row.status = 'archived' then 'draft' else v_row.status end;
  update screening_v2.whatsapp_knowledge_items
     set bot = v_rev.bot, job_mapping_id = v_rev.job_mapping_id, heading = v_rev.heading,
         question = v_rev.question, body = v_rev.body, status = v_st, version = version + 1,
         updated_by = p_actor, updated_at = p_now
   where id = p_id;
  insert into screening_v2.whatsapp_knowledge_revisions
    (item_id, item_version, action, actor_id, at, bot, heading, job_mapping_id, question, body, status, restored_from)
  values (p_id, v_row.version + 1, 'restore', p_actor, p_now, v_rev.bot, v_rev.heading, v_rev.job_mapping_id,
          v_rev.question, v_rev.body, v_st, p_revision_id);
  return jsonb_build_object('status', 'ok', 'item', screening_v2.whatsapp_knowledge_item_json(p_id));
end;
$$;

-- History, newest first. p_cursor: '<epoch microseconds>:<uuid>' of the last row of the previous page.
-- `previous` is the text of the same item's revision just before this one (by item version).
create or replace function screening_v2.whatsapp_knowledge_history(p_item_id uuid, p_cursor text, p_limit integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_lim   integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_at    timestamptz;
  v_id    uuid;
  v_items jsonb;
  v_n     integer;
begin
  if p_cursor is not null then
    if p_cursor !~ '^[0-9]{1,20}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('status', 'invalid_request');
    end if;
    v_at := to_timestamp(split_part(p_cursor, ':', 1)::numeric / 1000000);
    v_id := split_part(p_cursor, ':', 2)::uuid;
  end if;
  select coalesce(jsonb_agg(x.item order by x.at desc, x.id desc), '[]'::jsonb), count(*)
    into v_items, v_n
    from (
      select r.id, r.at, jsonb_build_object(
               'id', r.id, 'item_id', r.item_id, 'item_version', r.item_version, 'action', r.action, 'at', r.at,
               'actor_name', screening_v2.whatsapp_staff_first_name(r.actor_id),
               'bot', r.bot, 'job_mapping_id', r.job_mapping_id,
               'job_title', (select coalesce(nullif(btrim(m.label), ''), ro.title) from screening_v2.ashby_job_mappings m
                               left join screening_v2.roles ro on ro.id = m.role_id where m.id = r.job_mapping_id),
               'heading', r.heading, 'question', r.question, 'body', r.body, 'status', r.status,
               'restored_from', r.restored_from,
               'previous', (select jsonb_build_object('question', p.question, 'body', p.body)
                              from screening_v2.whatsapp_knowledge_revisions p
                             where p.item_id = r.item_id and p.item_version < r.item_version
                             order by p.item_version desc, p.at desc, p.id desc
                             limit 1)) as item
        from screening_v2.whatsapp_knowledge_revisions r
       where (p_item_id is null or r.item_id = p_item_id)
         and (v_at is null or (r.at, r.id) < (v_at, v_id))
       order by r.at desc, r.id desc
       limit v_lim) x;
  return jsonb_build_object('status', 'ok', 'items', v_items,
    'next_cursor', case when v_n = v_lim then (
      select floor(extract(epoch from (e ->> 'at')::timestamptz) * 1000000)::bigint::text || ':' || (e ->> 'id')
        from jsonb_array_elements(v_items) with ordinality a(e, n) order by a.n desc limit 1) end);
end;
$$;

-- Admin only. Compare-and-set on the row version; one event per changed field. Never touches items.
create or replace function screening_v2.whatsapp_knowledge_settings_write(
  p_enabled boolean, p_pay_allowed boolean, p_website text, p_ta_access boolean, p_expected_version integer,
  p_actor uuid, p_actor_role text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.whatsapp_knowledge_settings%rowtype;
  v_web text := nullif(btrim(coalesce(p_website, '')), '');
  v_old_enabled boolean := false;
  v_old_pay     boolean := false;
  v_old_web     text := null;
  v_old_ta      boolean := false;
begin
  if p_actor_role is distinct from 'admin' then
    return jsonb_build_object('status', 'forbidden', 'needs', 'admin');
  end if;
  if p_enabled is null or p_pay_allowed is null or p_ta_access is null or p_expected_version is null
     or p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if v_web is not null then
    -- Lower-case the scheme and the host; the path keeps its case.
    if v_web ~ '^[A-Za-z][A-Za-z0-9+.-]*://[^/]*' then
      v_web := lower(substring(v_web from '^[A-Za-z][A-Za-z0-9+.-]*://[^/]*'))
               || substring(v_web from char_length(substring(v_web from '^[A-Za-z][A-Za-z0-9+.-]*://[^/]*')) + 1);
    end if;
    -- Also refused: a punycode label (xn--: a look-alike of a known name), a host whose last part is all
    -- digits (an IP address), and an empty path segment ("https://a.example//b.example").
    if char_length(v_web) > 200
       or v_web !~ '^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(/[A-Za-z0-9._~/-]*)?$'
       or v_web ~ '^https://([^/]*\.)?xn--'
       or v_web ~ '^https://[^/]*\.[0-9]+(/|$)'
       or v_web ~ '^https://.+//' then
      return jsonb_build_object('status', 'invalid_request', 'field', 'website');
    end if;
  end if;

  select * into v_row from screening_v2.whatsapp_knowledge_settings where id = 1 for update;
  if v_row.id is null then
    if p_expected_version <> 0 then
      return jsonb_build_object('status', 'version_conflict', 'version', 0);
    end if;
    insert into screening_v2.whatsapp_knowledge_settings
      (id, enabled, pay_allowed, website, ta_access, version, updated_by, updated_at)
    values (1, p_enabled, p_pay_allowed, v_web, p_ta_access, 1, p_actor, p_now);
  else
    if v_row.version <> p_expected_version then
      return jsonb_build_object('status', 'version_conflict', 'version', v_row.version);
    end if;
    v_old_enabled := v_row.enabled;
    v_old_pay := v_row.pay_allowed;
    v_old_web := v_row.website;
    v_old_ta := v_row.ta_access;
    update screening_v2.whatsapp_knowledge_settings
       set enabled = p_enabled, pay_allowed = p_pay_allowed, website = v_web, ta_access = p_ta_access,
           version = version + 1, updated_by = p_actor, updated_at = p_now
     where id = 1;
  end if;

  if p_enabled is distinct from v_old_enabled then
    insert into screening_v2.whatsapp_knowledge_events (at, actor_id, action)
    values (p_now, p_actor, case when p_enabled then 'enabled_on' else 'enabled_off' end);
  end if;
  if p_pay_allowed is distinct from v_old_pay then
    insert into screening_v2.whatsapp_knowledge_events (at, actor_id, action)
    values (p_now, p_actor, case when p_pay_allowed then 'pay_on' else 'pay_off' end);
  end if;
  if v_web is distinct from v_old_web then
    insert into screening_v2.whatsapp_knowledge_events (at, actor_id, action)
    values (p_now, p_actor, case when v_web is null then 'website_cleared' else 'website_set' end);
  end if;
  if p_ta_access is distinct from v_old_ta then
    insert into screening_v2.whatsapp_knowledge_events (at, actor_id, action)
    values (p_now, p_actor, case when p_ta_access then 'ta_access_on' else 'ta_access_off' end);
  end if;
  return jsonb_build_object('status', 'ok', 'settings', screening_v2.whatsapp_knowledge_settings_read() -> 'settings');
end;
$$;

-- Teach: the open questions grouped by topic. Company-wide; no thread id, candidate id or words.
create or replace function screening_v2.whatsapp_knowledge_questions(p_bot text, p_job_mapping_id uuid, p_since timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_groups jsonb;
  v_total  integer;
begin
  if p_since is null or not isfinite(p_since) or (p_bot is not null and p_bot not in ('christy', 'lexy')) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  with q as (
    select q.id, q.bot, q.topic, q.job_mapping_id, q.created_at, t.candidate_id
      from screening_v2.whatsapp_open_questions q
      join screening_v2.whatsapp_threads t on t.id = q.thread_id
     where q.resolved_at is null and q.created_at >= p_since
       and (p_bot is null or q.bot = p_bot)
       and (p_job_mapping_id is null or q.job_mapping_id = p_job_mapping_id)
  ), g as (
    select q.topic, count(*) as n, count(distinct q.candidate_id) as candidates,
           count(*) filter (where q.bot = 'christy') as christy, count(*) filter (where q.bot = 'lexy') as lexy,
           max(q.created_at) as last_at
      from q group by q.topic
  )
  select (select count(*) from q),
         coalesce(jsonb_agg(jsonb_build_object(
           'topic', g.topic, 'heading', screening_v2.whatsapp_knowledge_topic_heading(g.topic), 'count', g.n,
           'candidates', g.candidates, 'christy', g.christy, 'lexy', g.lexy, 'last_at', g.last_at,
           'questions', (select coalesce(jsonb_agg(jsonb_build_object(
                                  'id', x.id, 'bot', x.bot, 'job_mapping_id', x.job_mapping_id,
                                  'job_title', (select coalesce(nullif(btrim(m.label), ''), ro.title)
                                                  from screening_v2.ashby_job_mappings m
                                                  left join screening_v2.roles ro on ro.id = m.role_id
                                                 where m.id = x.job_mapping_id),
                                  'created_at', x.created_at) order by x.created_at desc, x.id desc), '[]'::jsonb)
                           from (select q2.* from q q2 where q2.topic = g.topic
                                  order by q2.created_at desc, q2.id desc limit 20) x))
           order by g.candidates desc, g.n desc, g.topic), '[]'::jsonb)
    into v_total, v_groups
    from g;
  return jsonb_build_object('status', 'ok', 'since', p_since, 'total', coalesce(v_total, 0), 'groups', v_groups);
end;
$$;

-- One question's words, masked (the candidate's name, emails, links, long numbers), read on demand and
-- audited. Never copied anywhere.
create or replace function screening_v2.whatsapp_knowledge_question_words(p_question_id uuid, p_actor uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_q    screening_v2.whatsapp_open_questions%rowtype;
  v_text text;
  v_name text;
  v_tok  text;
begin
  if p_question_id is null or p_actor is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  -- Only a question Teach lists: unresolved and inside the window (whatsapp_knowledge_question_window_days,
  -- the overview's count and the API's `since` use the same number). An item keeps its source_question_id
  -- for good; that id no longer opens the words once the question is answered, dismissed or old.
  select * into v_q from screening_v2.whatsapp_open_questions
   where id = p_question_id and resolved_at is null
     and created_at >= p_now - make_interval(days => screening_v2.whatsapp_knowledge_question_window_days());
  if v_q.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'question');
  end if;
  select cm.body into v_text from screening_v2.whatsapp_chat_messages cm where cm.id = v_q.chat_message_id;
  if v_text is not null then
    -- Read as the checks read it: full-width forms and other scripts' digits as ASCII, invisible characters
    -- out ("98<ZWSP>765" is a number, "Ra<ZWSP>hul" a name). Over-masking is fine here.
    v_text := screening_v2.whatsapp_knowledge_fold(v_text);
    -- Emails, also without a top-level part and spelled out ("x dot y at gmail dot com").
    v_text := regexp_replace(v_text, '[[:alnum:]._%+-]+@[[:alnum:]-]+(\.[[:alnum:]-]+)*', '[email]', 'g');
    v_text := regexp_replace(v_text,
                '[[:alnum:]._-]+([[:space:]]+(\mdot\M|\(dot\)|\[dot\])[[:space:]]+[[:alnum:]_-]+)*[[:space:]]*(\mat\M|\(at\)|\[at\])[[:space:]]*[[:alnum:]-]+([[:space:]]*(\mdot\M|\(dot\)|\[dot\])[[:space:]]*[[:alpha:]]{2,})+',
                '[email]', 'gi');
    -- Links: a scheme, or any host (a last part of 2 or more characters starting with a letter, so "e.g.",
    -- "7.5" and "No.12" stay), with its path.
    v_text := regexp_replace(v_text, 'https?:/[^[:space:]]*', '[link]', 'gi');
    v_text := regexp_replace(v_text, '\m[[:alnum:]][[:alnum:]-]*(\.[[:alnum:]-]+)*\.[[:alpha:]][[:alnum:]-]+(/[^[:space:]]*)?',
                             '[link]', 'g');
    -- Numbers of 6 or more digits with up to 3 other characters between two digits ("98765  43210",
    -- "98765.43210", "+91 (987) 654-3210", a PIN code), and 6 or more digit words in a row.
    v_text := regexp_replace(v_text, '[0-9]([^[:alnum:]]{0,3}[0-9]){5,}', '[number]', 'g');
    v_text := regexp_replace(v_text,
                '\m(zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple)\M([^[:alnum:]]+(zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple)\M){5,}',
                '[number]', 'gi');
    select k.name into v_name
      from screening_v2.whatsapp_threads t join screening_v2.candidates k on k.id = t.candidate_id
     where t.id = v_q.thread_id;
    -- Each word of the name (letters only, 2 or more), any case, longest first. 4 or more letters: anywhere,
    -- so "RahulVerma", "RAHUL_VERMA" and "Rahulji" are caught; 2 or 3 letters: only where no letter is next
    -- to it ("RAO_IYER" and "rao2" are caught, the "rao" inside a longer word is not).
    -- Letters only: no regex character can reach the pattern.
    for v_tok in
      select w from (select distinct w from regexp_split_to_table(screening_v2.whatsapp_knowledge_fold(v_name),
                                                                  '[^[:alpha:]]+') w) x
       where char_length(w) >= 2
       order by char_length(w) desc, w
    loop
      if char_length(v_tok) >= 4 then
        v_text := regexp_replace(v_text, v_tok, '[name]', 'gi');
      else
        v_text := regexp_replace(v_text, '(?<![[:alpha:]])' || v_tok || '(?![[:alpha:]])', '[name]', 'gi');
      end if;
    end loop;
    v_text := left(v_text, 1000);
  end if;
  insert into screening_v2.whatsapp_knowledge_events (at, actor_id, action, question_id)
  values (p_now, p_actor, 'question_read', v_q.id);
  return jsonb_build_object(
    'status', 'ok', 'id', v_q.id, 'bot', v_q.bot, 'topic', v_q.topic,
    'heading', screening_v2.whatsapp_knowledge_topic_heading(v_q.topic),
    'job_title', (select coalesce(nullif(btrim(m.label), ''), ro.title) from screening_v2.ashby_job_mappings m
                    left join screening_v2.roles ro on ro.id = m.role_id where m.id = v_q.job_mapping_id),
    'created_at', v_q.created_at, 'text', v_text);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. Bot reads. The defined order: heading, then one-job before all-jobs, then one-bot before both,
-- then newest made live first, then id. Pay items (only when pay is allowed, at most 3) come first and do
-- not count toward the cap; the others are taken in order while the running count is at most 40 and the
-- running characters (question + text) at most 8,000: an item that does not fit and every later one are
-- left out.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.whatsapp_knowledge_for_thread(p_thread_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_set   screening_v2.whatsapp_knowledge_settings%rowtype;
  v_lane  text;
  v_link  uuid;
  v_job   uuid;
  v_items jsonb;
begin
  select * into v_set from screening_v2.whatsapp_knowledge_settings where id = 1;
  if v_set.id is null or not v_set.enabled then
    return jsonb_build_object('status', 'ok', 'enabled', false, 'pay_allowed', false, 'website', null,
                              'items', '[]'::jsonb);
  end if;
  select t.lane, t.application_link_id into v_lane, v_link from screening_v2.whatsapp_threads t where t.id = p_thread_id;
  if v_lane is null or v_lane not in ('warm', 'cold') then
    return jsonb_build_object('status', 'not_found');
  end if;
  select l.job_mapping_id into v_job from screening_v2.ashby_application_links l where l.id = v_link;
  with c as (
    select i.id, i.live_heading as heading, i.live_question as question, i.live_body as body,
           i.live_heading = 'pay' as is_pay,
           row_number() over (partition by (i.live_heading = 'pay')
                              order by screening_v2.whatsapp_knowledge_heading_rank(i.live_heading),
                                       (i.live_job_mapping_id is null), (i.live_bot = 'both'), i.live_at desc, i.id) as rn,
           sum(char_length(coalesce(i.live_question, '')) + char_length(i.live_body)) over (
             partition by (i.live_heading = 'pay')
             order by screening_v2.whatsapp_knowledge_heading_rank(i.live_heading),
                      (i.live_job_mapping_id is null), (i.live_bot = 'both'), i.live_at desc, i.id
             rows between unbounded preceding and current row) as run_chars
      from screening_v2.whatsapp_knowledge_items i
     where i.status = 'live' and i.live_bot in ('christy', 'both')
       and (i.live_job_mapping_id is null or i.live_job_mapping_id = v_job)
       and (i.live_heading <> 'pay' or v_set.pay_allowed)
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'heading', c.heading,
                                               'kind', case when c.question is null then 'note' else 'qa' end,
                                               'question', c.question, 'text', c.body, 'is_pay', c.is_pay)
                            order by (not c.is_pay), c.rn), '[]'::jsonb)
    into v_items
    from c
   where (c.is_pay and c.rn <= screening_v2.whatsapp_knowledge_max_pay_items())
      or (not c.is_pay and c.rn <= screening_v2.whatsapp_knowledge_max_items()
          and c.run_chars <= screening_v2.whatsapp_knowledge_max_chars());
  return jsonb_build_object('status', 'ok', 'enabled', true, 'pay_allowed', v_set.pay_allowed, 'website', v_set.website,
                            'job_mapping_id', v_job, 'items', v_items);
end;
$$;

create or replace function screening_v2.whatsapp_knowledge_for_invite(p_invite_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_set   screening_v2.whatsapp_knowledge_settings%rowtype;
  v_inv   uuid;
  v_job   uuid;
  v_items jsonb;
begin
  select * into v_set from screening_v2.whatsapp_knowledge_settings where id = 1;
  if v_set.id is null or not v_set.enabled then
    return jsonb_build_object('status', 'ok', 'enabled', false, 'pay_allowed', false, 'website', null,
                              'items', '[]'::jsonb);
  end if;
  select inv.id, inv.job_mapping_id into v_inv, v_job from screening_v2.whatsapp_lexy_invites inv where inv.id = p_invite_id;
  if v_inv is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  with c as (
    select i.id, i.live_heading as heading, i.live_question as question, i.live_body as body,
           i.live_heading = 'pay' as is_pay,
           row_number() over (partition by (i.live_heading = 'pay')
                              order by screening_v2.whatsapp_knowledge_heading_rank(i.live_heading),
                                       (i.live_job_mapping_id is null), (i.live_bot = 'both'), i.live_at desc, i.id) as rn,
           sum(char_length(coalesce(i.live_question, '')) + char_length(i.live_body)) over (
             partition by (i.live_heading = 'pay')
             order by screening_v2.whatsapp_knowledge_heading_rank(i.live_heading),
                      (i.live_job_mapping_id is null), (i.live_bot = 'both'), i.live_at desc, i.id
             rows between unbounded preceding and current row) as run_chars
      from screening_v2.whatsapp_knowledge_items i
     where i.status = 'live' and i.live_bot in ('lexy', 'both')
       and (i.live_job_mapping_id is null or i.live_job_mapping_id = v_job)
       and (i.live_heading <> 'pay' or v_set.pay_allowed)
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'heading', c.heading,
                                               'kind', case when c.question is null then 'note' else 'qa' end,
                                               'question', c.question, 'text', c.body, 'is_pay', c.is_pay)
                            order by (not c.is_pay), c.rn), '[]'::jsonb)
    into v_items
    from c
   where (c.is_pay and c.rn <= screening_v2.whatsapp_knowledge_max_pay_items())
      or (not c.is_pay and c.rn <= screening_v2.whatsapp_knowledge_max_items()
          and c.run_chars <= screening_v2.whatsapp_knowledge_max_chars());
  return jsonb_build_object('status', 'ok', 'enabled', true, 'pay_allowed', v_set.pay_allowed, 'website', v_set.website,
                            'job_mapping_id', v_job, 'items', v_items);
end;
$$;

-- Try it: the same selection for a bot and a job, from the live copies or from the working copies of every
-- non-archived item. Ignores the area switch (Try it works with it off); reads only.
create or replace function screening_v2.whatsapp_knowledge_try_items(p_bot text, p_job_mapping_id uuid, p_use_drafts boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_set   screening_v2.whatsapp_knowledge_settings%rowtype;
  v_pay   boolean;
  v_title text;
  v_jd    text;
  v_items jsonb;
begin
  if p_bot is null or p_bot not in ('christy', 'lexy') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_job_mapping_id is not null then
    select coalesce(nullif(btrim(m.label), ''), ro.title), coalesce(ro.jd, '')
      into v_title, v_jd
      from screening_v2.ashby_job_mappings m left join screening_v2.roles ro on ro.id = m.role_id
     where m.id = p_job_mapping_id;
    if not found then
      return jsonb_build_object('status', 'not_found', 'what', 'job');
    end if;
  end if;
  select * into v_set from screening_v2.whatsapp_knowledge_settings where id = 1;
  v_pay := coalesce(v_set.pay_allowed, false);
  with s as (
    -- One shape for both sources: the live copy, or the working copy of every non-archived item.
    select i.id,
           case when coalesce(p_use_drafts, false) then i.bot else i.live_bot end as bot,
           case when coalesce(p_use_drafts, false) then i.job_mapping_id else i.live_job_mapping_id end as job,
           case when coalesce(p_use_drafts, false) then i.heading else i.live_heading end as heading,
           case when coalesce(p_use_drafts, false) then i.question else i.live_question end as question,
           case when coalesce(p_use_drafts, false) then i.body else i.live_body end as body,
           case when coalesce(p_use_drafts, false) then i.updated_at else i.live_at end as at
      from screening_v2.whatsapp_knowledge_items i
     where (coalesce(p_use_drafts, false) and i.status <> 'archived')
        or (not coalesce(p_use_drafts, false) and i.status = 'live')
  ), c as (
    select s.id, s.heading, s.question, s.body, s.heading = 'pay' as is_pay,
           row_number() over (partition by (s.heading = 'pay')
                              order by screening_v2.whatsapp_knowledge_heading_rank(s.heading),
                                       (s.job is null), (s.bot = 'both'), s.at desc, s.id) as rn,
           sum(char_length(coalesce(s.question, '')) + char_length(s.body)) over (
             partition by (s.heading = 'pay')
             order by screening_v2.whatsapp_knowledge_heading_rank(s.heading),
                      (s.job is null), (s.bot = 'both'), s.at desc, s.id
             rows between unbounded preceding and current row) as run_chars
      from s
     where s.bot in (p_bot, 'both')
       and (s.job is null or s.job = p_job_mapping_id)
       and (s.heading <> 'pay' or v_pay)
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'heading', c.heading,
                                               'kind', case when c.question is null then 'note' else 'qa' end,
                                               'question', c.question, 'text', c.body, 'is_pay', c.is_pay)
                            order by (not c.is_pay), c.rn), '[]'::jsonb)
    into v_items
    from c
   where (c.is_pay and c.rn <= screening_v2.whatsapp_knowledge_max_pay_items())
      or (not c.is_pay and c.rn <= screening_v2.whatsapp_knowledge_max_items()
          and c.run_chars <= screening_v2.whatsapp_knowledge_max_chars());
  return jsonb_build_object('status', 'ok', 'enabled', coalesce(v_set.enabled, false), 'pay_allowed', v_pay,
                            'website', v_set.website, 'job_mapping_id', p_job_mapping_id,
                            'job', jsonb_build_object('title', v_title, 'description', coalesce(v_jd, '')),
                            'items', v_items);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- Privileges: every whatsapp_knowledge_ function is service_role only.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2' and p.proname like 'whatsapp\_knowledge\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

notify pgrst, 'reload schema';
