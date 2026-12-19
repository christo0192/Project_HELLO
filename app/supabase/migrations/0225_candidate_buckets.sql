-- =====================================================================
-- 0225 — Candidate buckets (release 1): the database half.
--
-- WHAT. A person makes their own buckets of candidates, shares one with company colleagues
-- by email, and the colleagues mark Yes / No / Maybe and comment in a chat per candidate.
-- Everything stays inside HIKU: nothing is written to Ashby, the candidate row, scoring or notes.
--
--   candidate_buckets, _members, _shares, _messages, _notifications (service-role only)
--   candidate_bucket_* functions: every one takes the acting login (p_user) and decides access
--   itself, from the login's CONFIRMED email read here (never from a request).
--
-- ACCESS. The owner, or a live share whose email equals the acting login's confirmed, normalised
-- company email. Anybody else gets {ok:false, code:'not_found'}: the same answer as for a bucket
-- that does not exist or is archived. Admins get no override. The API never decides access.
--
-- AUDIT. Each function that changes something writes one audit_events row in the same
-- transaction: ids and counts only, never a name, an email or a comment.
--
-- ADDITIVE and re-runnable. No existing object is changed. Deploy order: this migration first;
-- an API without it fails closed (503). Rollback: deploy the previous API; the tables stay.
-- Functions: security definer, search_path = pg_catalog, screening_v2 and NO other SET clause.
-- =====================================================================
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Tables (RLS on, no policy, no browser grant: service-role only)
-- ═══════════════════════════════════════════════════════════════════════

create table if not exists screening_v2.candidate_buckets (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null,
  owner_name  text not null,
  owner_email text not null,
  name        text not null,
  colour      text not null default 'terracotta',
  kind        text not null default 'picked',
  rule        jsonb null,
  archived_at timestamptz null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint chk_candidate_buckets_name check (char_length(name) between 1 and 60 and name = btrim(name) and name !~ '[[:cntrl:]]'),
  constraint chk_candidate_buckets_colour check (colour in ('terracotta', 'blue', 'green', 'olive', 'violet', 'grey')),
  constraint chk_candidate_buckets_kind check (kind in ('picked', 'auto'))
);
create unique index if not exists uq_candidate_buckets_owner_name
  on screening_v2.candidate_buckets (owner_id, lower(name)) where archived_at is null;
create index if not exists idx_candidate_buckets_owner
  on screening_v2.candidate_buckets (owner_id) where archived_at is null;

create table if not exists screening_v2.candidate_bucket_members (
  bucket_id    uuid not null references screening_v2.candidate_buckets(id) on delete cascade,
  candidate_id uuid not null references screening_v2.candidates(id) on delete cascade,
  added_at     timestamptz not null default now(),
  primary key (bucket_id, candidate_id)
);
create index if not exists idx_candidate_bucket_members_candidate
  on screening_v2.candidate_bucket_members (candidate_id);

create table if not exists screening_v2.candidate_bucket_shares (
  id        uuid primary key default gen_random_uuid(),
  bucket_id uuid not null references screening_v2.candidate_buckets(id) on delete cascade,
  email     text not null,
  shared_at timestamptz not null default now(),
  seen_at   timestamptz null,
  constraint chk_candidate_bucket_shares_email check (email ~ '^[a-z0-9._%+\-]+@(interviewkickstart|dexity)\.com$'),
  constraint uq_candidate_bucket_shares unique (bucket_id, email)
);
create index if not exists idx_candidate_bucket_shares_email
  on screening_v2.candidate_bucket_shares (email);

create table if not exists screening_v2.candidate_bucket_messages (
  id           uuid primary key default gen_random_uuid(),
  bucket_id    uuid not null references screening_v2.candidate_buckets(id) on delete cascade,
  candidate_id uuid not null references screening_v2.candidates(id) on delete cascade,
  author_id    uuid not null,
  author_name  text not null,
  author_email text null,
  mark         text null,
  body         text null,
  -- clock_timestamp: two posts of one transaction (tests) still order by time.
  created_at   timestamptz not null default clock_timestamp(),
  constraint chk_candidate_bucket_messages_mark check (mark in ('yes', 'no', 'maybe')),
  constraint chk_candidate_bucket_messages_body check (char_length(body) between 1 and 2000),
  constraint chk_candidate_bucket_messages_some check (mark is not null or body is not null)
);
create index if not exists idx_candidate_bucket_messages_thread
  on screening_v2.candidate_bucket_messages (bucket_id, candidate_id, created_at, id);
create index if not exists idx_candidate_bucket_messages_candidate
  on screening_v2.candidate_bucket_messages (candidate_id);

create table if not exists screening_v2.candidate_bucket_notifications (
  id              uuid primary key default gen_random_uuid(),
  recipient_email text not null,
  kind            text not null,
  bucket_id       uuid not null references screening_v2.candidate_buckets(id) on delete cascade,
  candidate_id    uuid null references screening_v2.candidates(id) on delete cascade,
  message_id      uuid null references screening_v2.candidate_bucket_messages(id) on delete cascade,
  actor_id        uuid not null,
  actor_name      text not null,
  created_at      timestamptz not null default clock_timestamp(),
  seen_at         timestamptz null,
  constraint chk_candidate_bucket_notifications_kind check (kind in ('shared', 'message')),
  constraint chk_candidate_bucket_notifications_shape check (
    (kind = 'shared' and candidate_id is null and message_id is null)
    or (kind = 'message' and candidate_id is not null and message_id is not null))
);
-- The two newest-first scans of the bell (unread, read): each reads its newest rows straight off an index.
create index if not exists idx_candidate_bucket_notifications_unread
  on screening_v2.candidate_bucket_notifications (recipient_email, created_at desc, id desc) where seen_at is null;
create index if not exists idx_candidate_bucket_notifications_read
  on screening_v2.candidate_bucket_notifications (recipient_email, created_at desc, id desc) where seen_at is not null;
create index if not exists idx_candidate_bucket_notifications_thread
  on screening_v2.candidate_bucket_notifications (recipient_email, bucket_id, candidate_id);
create index if not exists idx_candidate_bucket_notifications_candidate
  on screening_v2.candidate_bucket_notifications (candidate_id);
create index if not exists idx_candidate_bucket_notifications_message
  on screening_v2.candidate_bucket_notifications (message_id);

do $$
declare t text;
begin
  foreach t in array array['candidate_buckets', 'candidate_bucket_members', 'candidate_bucket_shares',
                           'candidate_bucket_messages', 'candidate_bucket_notifications'] loop
    execute format('alter table screening_v2.%I enable row level security', t);
    execute format('revoke all on screening_v2.%I from public, anon, authenticated', t);
    execute format('grant all privileges on screening_v2.%I to service_role', t);
  end loop;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. Helpers: email, actor, access, membership
-- ═══════════════════════════════════════════════════════════════════════

-- Null unless a valid company address (0157's predicate: lower, wrapper stripped, ASCII, shape, domain).
create or replace function screening_v2.candidate_bucket_norm_email(p_email text)
returns text
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
           when s.v ~ '^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$'
            and s.v !~ E'[^\\x20-\\x7E]'
            and screening_v2.is_access_email_domain(split_part(s.v, '@', 2))
           then s.v
         end
    from (select lower(regexp_replace(btrim(p_email), '^.*<([^<>]+)>$', '\1')) as v) s
$$;

-- The acting login's display name (Google identity) and confirmed, normalised company email. Taken here, never from a request.
create or replace function screening_v2.candidate_bucket_actor(p_user uuid)
returns table (name text, email text)
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_login text;
  v_email text;
  v_name text;
begin
  select u.email into v_login
    from auth.users u
   where u.id = p_user
     and u.email_confirmed_at is not null
     and (u.banned_until is null or u.banned_until <= now())
     and u.deleted_at is null
     and coalesce(u.is_anonymous, false) = false;
  v_email := screening_v2.candidate_bucket_norm_email(v_login);

  select left(btrim(regexp_replace(regexp_replace(x.n, '[[:cntrl:]]', '', 'g'), '\s+', ' ', 'g')), 80)
    into v_name
    from (
      select coalesce(nullif(btrim(i.identity_data->>'full_name'), ''), nullif(btrim(i.identity_data->>'name'), '')) as n
        from auth.identities i
       where i.user_id = p_user and i.provider = 'google'
       order by i.last_sign_in_at desc nulls last
       limit 1
    ) x;
  if v_name is null or v_name = '' or position('@' in v_name) > 0 then
    v_name := nullif(btrim(split_part(coalesce(v_email, lower(btrim(v_login)), ''), '@', 1)), '');
  end if;
  return query select coalesce(v_name, 'Someone'), v_email;
end;
$$;

-- True when a name or comment shows something: not only whitespace, NBSP, zero-width or invisible marks,
-- and no bidi override or isolate (U+202A-202E, U+2066-2069). A joiner (U+200D) inside real text is fine.
create or replace function screening_v2.candidate_bucket_text_ok(p_text text)
returns boolean
language sql
immutable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select p_text is not null
     and regexp_replace(p_text, '[\s\u00a0\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0]', '', 'g') <> ''
     and p_text !~ '[\u202a-\u202e\u2066-\u2069]'
$$;

-- 'owner' | 'shared' | null. Every function calls this first.
create or replace function screening_v2.candidate_bucket_access(p_user uuid, p_bucket uuid)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_owner uuid;
  v_email text;
begin
  if p_user is null or p_bucket is null then
    return null;
  end if;
  select b.owner_id into v_owner
    from screening_v2.candidate_buckets b
   where b.id = p_bucket and b.archived_at is null;
  if not found then
    return null;
  end if;
  if v_owner = p_user then
    return 'owner';
  end if;
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  if v_email is not null and exists (
    select 1 from screening_v2.candidate_bucket_shares s
     where s.bucket_id = p_bucket and s.email = v_email
  ) then
    return 'shared';
  end if;
  return null;
end;
$$;

-- Release 3 replaces these two (an automatic bucket computes its members).
create or replace function screening_v2.candidate_bucket_is_member(p_bucket uuid, p_candidate uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select exists (select 1 from screening_v2.candidate_bucket_members m
                  where m.bucket_id = p_bucket and m.candidate_id = p_candidate)
$$;

create or replace function screening_v2.candidate_bucket_member_ids(p_bucket uuid)
returns setof uuid
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select m.candidate_id from screening_v2.candidate_bucket_members m where m.bucket_id = p_bucket
$$;

-- One audit row, in the caller's transaction. Ids and counts only.
create or replace function screening_v2.candidate_bucket_audit(p_actor uuid, p_action text, p_bucket uuid, p_meta jsonb)
returns void
language sql
security definer
set search_path = pg_catalog, screening_v2
as $$
  insert into screening_v2.audit_events (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values (p_actor, 'recruiter', p_action, 'candidate_bucket', p_bucket::text, 'success', p_meta)
$$;

-- The Bucket object of the contract. No access check: the caller has done it. p_email = the viewer's email.
create or replace function screening_v2.candidate_bucket_card(p_user uuid, p_bucket uuid, p_email text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'id', b.id, 'name', b.name, 'colour', b.colour, 'kind', b.kind, 'owner_name', b.owner_name,
    'mine', b.owner_id = p_user,
    'size', (select count(*) from screening_v2.candidate_bucket_members m where m.bucket_id = b.id),
    'marked', (select count(distinct g.candidate_id)
                 from screening_v2.candidate_bucket_messages g
                 join screening_v2.candidate_bucket_members m on m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id
                where g.bucket_id = b.id and g.mark is not null),
    'messages', (select count(*)
                   from screening_v2.candidate_bucket_messages g
                   join screening_v2.candidate_bucket_members m on m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id
                  where g.bucket_id = b.id),
    'last_message_at', (select max(g.created_at)
                          from screening_v2.candidate_bucket_messages g
                          join screening_v2.candidate_bucket_members m on m.bucket_id = g.bucket_id and m.candidate_id = g.candidate_id
                         where g.bucket_id = b.id),
    'shared_with', case when b.owner_id = p_user
                        then (select count(*) from screening_v2.candidate_bucket_shares s where s.bucket_id = b.id) end,
    'is_new', case when b.owner_id = p_user then false
                   else coalesce((select s.seen_at is null from screening_v2.candidate_bucket_shares s
                                   where s.bucket_id = b.id and s.email = p_email), false) end,
    'shared_at', case when b.owner_id = p_user then null
                      else (select s.shared_at from screening_v2.candidate_bucket_shares s
                             where s.bucket_id = b.id and s.email = p_email) end)
    from screening_v2.candidate_buckets b
   where b.id = p_bucket
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. Buckets: list, open, create, update, archive
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.candidate_bucket_list(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
  v_list jsonb;
begin
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  select coalesce(jsonb_agg(x.card order by x.ts desc, x.id), '[]'::jsonb) into v_list
    from (
      select b.id,
             coalesce(mine.shared_at, b.created_at) as ts,
             screening_v2.candidate_bucket_card(p_user, b.id, v_email) as card
        from screening_v2.candidate_buckets b
        left join screening_v2.candidate_bucket_shares mine
               on mine.bucket_id = b.id and mine.email = v_email
       where b.archived_at is null
         and (b.owner_id = p_user or mine.id is not null)
       order by coalesce(mine.shared_at, b.created_at) desc, b.id
       limit 200
    ) x;
  return jsonb_build_object('ok', true, 'buckets', v_list);
end;
$$;

create or replace function screening_v2.candidate_bucket_open(
  p_user uuid, p_bucket uuid, p_staff boolean, p_scope_owner uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_access text;
  v_email text;
  v_rows jsonb;
  v_shares jsonb := null;
begin
  v_access := screening_v2.candidate_bucket_access(p_user, p_bucket);
  if v_access is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;

  if v_access = 'shared' then
    update screening_v2.candidate_bucket_shares s set seen_at = now()
     where s.bucket_id = p_bucket and s.email = v_email and s.seen_at is null;
    update screening_v2.candidate_bucket_notifications n set seen_at = now()
     where n.recipient_email = v_email and n.kind = 'shared' and n.bucket_id = p_bucket and n.seen_at is null;
  end if;

  select coalesce(jsonb_agg(r.rj order by r.added_at desc, r.cid), '[]'::jsonb) into v_rows
    from (
      select m.candidate_id as cid, m.added_at,
             jsonb_build_object(
               'candidate_id', m.candidate_id,
               'name', c.name,
               'role_title', ro.title,
               'experience_years', case when o.can then c.experience_years end,
               'recommendation', case when o.can and not (c.decision_use_blocked_at is not null or coalesce(f.decision_blocked, false))
                                      then f.latest_recommendation end,
               'score', case when o.can and not (c.decision_use_blocked_at is not null or coalesce(f.decision_blocked, false))
                             then f.latest_score end,
               'status', case when not o.can then null when p_staff then f.status_key else f.status_key_viewer end,
               'group', case when not o.can then null when p_staff then f.candidate_group else f.candidate_group_viewer end,
               'group_sub', case when not o.can then null when p_staff then f.group_sub else f.group_sub_viewer end,
               'lead_lane', case when o.can then screening_v2.candidate_lead_lane(c.id) end,
               'added_at', m.added_at,
               'created_at', c.created_at,
               'pending', f.candidate_id is null,
               'can_open', o.can,
               'marks', (select coalesce(jsonb_agg(jsonb_build_object('author_name', k.author_name, 'mark', k.mark, 'at', k.created_at)
                                                  order by k.created_at, k.id), '[]'::jsonb)
                           from (select distinct on (g.author_id) g.id, g.author_name, g.mark, g.created_at
                                   from screening_v2.candidate_bucket_messages g
                                  where g.bucket_id = m.bucket_id and g.candidate_id = m.candidate_id and g.mark is not null
                                  order by g.author_id, g.created_at desc, g.id desc) k),
               'message_count', (select count(*) from screening_v2.candidate_bucket_messages g
                                  where g.bucket_id = m.bucket_id and g.candidate_id = m.candidate_id)
             ) as rj
        from screening_v2.candidate_bucket_members m
        join screening_v2.candidates c on c.id = m.candidate_id
        left join screening_v2.roles ro on ro.id = c.role_id
        left join screening_v2.candidate_list_facts f on f.candidate_id = c.id
        cross join lateral (select (p_scope_owner is null or coalesce(c.owner_id = p_scope_owner, false)) as can) o
       where m.bucket_id = p_bucket
       order by m.added_at desc, m.candidate_id
       limit 500
    ) r;

  if v_access = 'owner' then
    select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'email', s.email, 'shared_at', s.shared_at,
                                                 'opened', s.seen_at is not null) order by s.shared_at desc, s.id), '[]'::jsonb)
      into v_shares
      from (select * from screening_v2.candidate_bucket_shares sh where sh.bucket_id = p_bucket
             order by sh.shared_at desc, sh.id limit 50) s;
  end if;

  return jsonb_build_object('ok', true,
    'bucket', screening_v2.candidate_bucket_card(p_user, p_bucket, v_email),
    'rows', v_rows, 'shares', v_shares);
end;
$$;

create or replace function screening_v2.candidate_bucket_create(
  p_user uuid, p_name text, p_colour text, p_ids uuid[], p_scope_owner uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_name text := btrim(p_name);
  v_colour text := coalesce(p_colour, 'terracotta');
  v_actor record;
  v_ids uuid[];
  v_id uuid;
  v_added integer := 0;
begin
  if not screening_v2.candidate_bucket_text_ok(v_name) or char_length(v_name) not between 1 and 60 or v_name ~ '[[:cntrl:]]' then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;
  select * into v_actor from screening_v2.candidate_bucket_actor(p_user);
  perform pg_advisory_xact_lock(hashtext('bucket:' || p_user::text));
  if (select count(*) from screening_v2.candidate_buckets b where b.owner_id = p_user and b.archived_at is null) >= 100 then
    return jsonb_build_object('ok', false, 'code', 'bucket_limit');
  end if;
  v_ids := array(select distinct x from unnest(coalesce(p_ids, '{}'::uuid[])) x where x is not null);
  if cardinality(v_ids) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  begin
    insert into screening_v2.candidate_buckets (owner_id, owner_name, owner_email, name, colour)
    values (p_user, v_actor.name, coalesce(v_actor.email, ''), v_name, v_colour)
    returning id into v_id;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'name_taken');
  end;
  insert into screening_v2.candidate_bucket_members (bucket_id, candidate_id)
  select v_id, c.id from screening_v2.candidates c
   where c.id = any(v_ids) and (p_scope_owner is null or c.owner_id = p_scope_owner);
  get diagnostics v_added = row_count;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_create', v_id,
    jsonb_build_object('op', 'create', 'added', v_added, 'skipped', cardinality(v_ids) - v_added));
  return jsonb_build_object('ok', true, 'bucket', screening_v2.candidate_bucket_card(p_user, v_id, v_actor.email),
                            'added', v_added, 'skipped', cardinality(v_ids) - v_added);
end;
$$;

create or replace function screening_v2.candidate_bucket_update(p_user uuid, p_bucket uuid, p_name text, p_colour text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_name text := btrim(p_name);
  v_email text;
begin
  if screening_v2.candidate_bucket_access(p_user, p_bucket) is distinct from 'owner' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if p_name is not null and (not screening_v2.candidate_bucket_text_ok(v_name) or char_length(v_name) > 60 or v_name ~ '[[:cntrl:]]') then
    return jsonb_build_object('ok', false, 'code', 'invalid_name');
  end if;
  perform 1 from screening_v2.candidate_buckets b
   where b.id = p_bucket and b.owner_id = p_user and b.archived_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  begin
    update screening_v2.candidate_buckets b
       set name = coalesce(v_name, b.name), colour = coalesce(p_colour, b.colour), updated_at = now()
     where b.id = p_bucket;
  exception when unique_violation then
    return jsonb_build_object('ok', false, 'code', 'name_taken');
  end;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_update', p_bucket,
    jsonb_build_object('op', 'update', 'renamed', p_name is not null, 'recoloured', p_colour is not null));
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  return jsonb_build_object('ok', true, 'bucket', screening_v2.candidate_bucket_card(p_user, p_bucket, v_email));
end;
$$;

-- "Delete bucket" archives it; nothing is erased.
create or replace function screening_v2.candidate_bucket_archive(p_user uuid, p_bucket uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if screening_v2.candidate_bucket_access(p_user, p_bucket) is distinct from 'owner' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  update screening_v2.candidate_buckets b set archived_at = now(), updated_at = now()
   where b.id = p_bucket and b.owner_id = p_user and b.archived_at is null;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_delete', p_bucket, jsonb_build_object('op', 'archive'));
  return jsonb_build_object('ok', true);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. Members: edit, move
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.candidate_bucket_edit_members(
  p_user uuid, p_bucket uuid, p_add uuid[], p_remove uuid[], p_scope_owner uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_add uuid[];
  v_rem uuid[];
  v_eligible uuid[];
  v_new uuid[];
  v_removed integer;
  v_size integer;
begin
  if screening_v2.candidate_bucket_access(p_user, p_bucket) is distinct from 'owner' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  perform 1 from screening_v2.candidate_buckets b
   where b.id = p_bucket and b.owner_id = p_user and b.archived_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  v_add := array(select distinct x from unnest(coalesce(p_add, '{}'::uuid[])) x where x is not null);
  v_rem := array(select distinct x from unnest(coalesce(p_remove, '{}'::uuid[])) x where x is not null and x <> all(v_add));
  if cardinality(v_add) > 500 or cardinality(v_rem) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  v_eligible := array(select c.id from screening_v2.candidates c
                       where c.id = any(v_add) and (p_scope_owner is null or c.owner_id = p_scope_owner));
  v_new := array(select e from unnest(v_eligible) e
                  where not exists (select 1 from screening_v2.candidate_bucket_members m
                                     where m.bucket_id = p_bucket and m.candidate_id = e));
  select count(*) into v_size from screening_v2.candidate_bucket_members m where m.bucket_id = p_bucket;
  select count(*) into v_removed from screening_v2.candidate_bucket_members m
   where m.bucket_id = p_bucket and m.candidate_id = any(v_rem);
  if v_size - v_removed + cardinality(v_new) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  delete from screening_v2.candidate_bucket_members m where m.bucket_id = p_bucket and m.candidate_id = any(v_rem);
  insert into screening_v2.candidate_bucket_members (bucket_id, candidate_id)
  select p_bucket, e from unnest(v_new) e;
  update screening_v2.candidate_buckets b set updated_at = now() where b.id = p_bucket;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_update', p_bucket,
    jsonb_build_object('op', 'members', 'added', cardinality(v_new), 'removed', v_removed,
                       'skipped', cardinality(v_add) - cardinality(v_eligible)));
  return jsonb_build_object('ok', true, 'added', cardinality(v_new), 'removed', v_removed,
                            'skipped', cardinality(v_add) - cardinality(v_eligible),
                            'size', v_size - v_removed + cardinality(v_new));
end;
$$;

-- Move is all or nothing, in this one transaction.
create or replace function screening_v2.candidate_bucket_move(
  p_user uuid, p_from uuid, p_to uuid, p_ids uuid[], p_scope_owner uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ids uuid[];
  v_movable uuid[];
  v_new uuid[];
  v_size_from integer;
  v_size_to integer;
begin
  if screening_v2.candidate_bucket_access(p_user, p_from) is distinct from 'owner'
     or screening_v2.candidate_bucket_access(p_user, p_to) is distinct from 'owner' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if p_from = p_to then
    return jsonb_build_object('ok', false, 'code', 'same_bucket');
  end if;
  -- Both rows, always in id order (no deadlock between two moves the other way round).
  perform 1 from screening_v2.candidate_buckets b
   where b.id in (p_from, p_to) and b.owner_id = p_user and b.archived_at is null
   order by b.id for update;
  if (select count(*) from screening_v2.candidate_buckets b
       where b.id in (p_from, p_to) and b.owner_id = p_user and b.archived_at is null) <> 2 then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  v_ids := array(select distinct x from unnest(coalesce(p_ids, '{}'::uuid[])) x where x is not null);
  if cardinality(v_ids) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  -- Movable: in the source bucket, and (for an interviewer) the interviewer's own candidate.
  v_movable := array(select m.candidate_id from screening_v2.candidate_bucket_members m
                       join screening_v2.candidates c on c.id = m.candidate_id
                      where m.bucket_id = p_from and m.candidate_id = any(v_ids)
                        and (p_scope_owner is null or c.owner_id = p_scope_owner));
  v_new := array(select e from unnest(v_movable) e
                  where not exists (select 1 from screening_v2.candidate_bucket_members m
                                     where m.bucket_id = p_to and m.candidate_id = e));
  select count(*) into v_size_to from screening_v2.candidate_bucket_members m where m.bucket_id = p_to;
  if v_size_to + cardinality(v_new) > 500 then
    return jsonb_build_object('ok', false, 'code', 'bucket_full');
  end if;
  insert into screening_v2.candidate_bucket_members (bucket_id, candidate_id)
  select p_to, e from unnest(v_new) e;
  delete from screening_v2.candidate_bucket_members m where m.bucket_id = p_from and m.candidate_id = any(v_movable);
  update screening_v2.candidate_buckets b set updated_at = now() where b.id in (p_from, p_to);
  select count(*) into v_size_from from screening_v2.candidate_bucket_members m where m.bucket_id = p_from;
  select count(*) into v_size_to from screening_v2.candidate_bucket_members m where m.bucket_id = p_to;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_update', p_from,
    jsonb_build_object('op', 'move', 'to', p_to, 'moved', cardinality(v_movable),
                       'skipped', cardinality(v_ids) - cardinality(v_movable)));
  return jsonb_build_object('ok', true, 'moved', cardinality(v_movable),
                            'skipped', cardinality(v_ids) - cardinality(v_movable),
                            'size_from', v_size_from, 'size_to', v_size_to);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 5. Sharing: share, unshare
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.candidate_bucket_share(p_user uuid, p_bucket uuid, p_email text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text := screening_v2.candidate_bucket_norm_email(p_email);
  v_actor record;
  v_share screening_v2.candidate_bucket_shares;
begin
  if screening_v2.candidate_bucket_access(p_user, p_bucket) is distinct from 'owner' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  perform 1 from screening_v2.candidate_buckets b
   where b.id = p_bucket and b.owner_id = p_user and b.archived_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if v_email is null then
    return jsonb_build_object('ok', false, 'code', 'invalid_email');
  end if;
  select * into v_actor from screening_v2.candidate_bucket_actor(p_user);
  if v_email = v_actor.email then
    return jsonb_build_object('ok', false, 'code', 'cannot_share_with_self');
  end if;
  if exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = p_bucket and s.email = v_email) then
    return jsonb_build_object('ok', false, 'code', 'already_shared');
  end if;
  if (select count(*) from screening_v2.candidate_bucket_shares s where s.bucket_id = p_bucket) >= 50 then
    return jsonb_build_object('ok', false, 'code', 'share_limit');
  end if;
  insert into screening_v2.candidate_bucket_shares (bucket_id, email)
  values (p_bucket, v_email) returning * into v_share;
  delete from screening_v2.candidate_bucket_notifications n
   where n.recipient_email = v_email and n.bucket_id = p_bucket and n.kind = 'shared' and n.seen_at is null;
  insert into screening_v2.candidate_bucket_notifications (recipient_email, kind, bucket_id, actor_id, actor_name)
  values (v_email, 'shared', p_bucket, p_user, v_actor.name);
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_update', p_bucket,
    jsonb_build_object('op', 'share', 'share_id', v_share.id));
  return jsonb_build_object('ok', true, 'share', jsonb_build_object(
    'id', v_share.id, 'email', v_share.email, 'shared_at', v_share.shared_at, 'opened', false));
end;
$$;

create or replace function screening_v2.candidate_bucket_unshare(p_user uuid, p_bucket uuid, p_share uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if screening_v2.candidate_bucket_access(p_user, p_bucket) is distinct from 'owner' then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  delete from screening_v2.candidate_bucket_shares s where s.id = p_share and s.bucket_id = p_bucket;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  perform screening_v2.candidate_bucket_audit(p_user, 'resource_update', p_bucket,
    jsonb_build_object('op', 'unshare', 'share_id', p_share));
  return jsonb_build_object('ok', true);
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 6. The chat: thread, post
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.candidate_bucket_thread(p_user uuid, p_bucket uuid, p_candidate uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
  v_list jsonb;
begin
  if screening_v2.candidate_bucket_access(p_user, p_bucket) is null
     or not screening_v2.candidate_bucket_is_member(p_bucket, p_candidate) then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  update screening_v2.candidate_bucket_notifications n set seen_at = now()
   where n.recipient_email = v_email and n.kind = 'message' and n.bucket_id = p_bucket
     and n.candidate_id = p_candidate and n.seen_at is null;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', g.id, 'author_name', g.author_name, 'mine', g.author_id = p_user,
           'mark', g.mark, 'body', g.body, 'created_at', g.created_at) order by g.created_at, g.id), '[]'::jsonb)
    into v_list
    from (select * from screening_v2.candidate_bucket_messages m
           where m.bucket_id = p_bucket and m.candidate_id = p_candidate
           order by m.created_at, m.id limit 300) g;
  return jsonb_build_object('ok', true, 'messages', v_list, 'can_post', true);
end;
$$;

create or replace function screening_v2.candidate_bucket_post(
  p_user uuid, p_bucket uuid, p_candidate uuid, p_mark text, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_access text;
  v_actor record;
  v_body text := case when screening_v2.candidate_bucket_text_ok(p_body) then btrim(p_body) end;
  v_owner uuid;
  v_owner_email text;
  v_msg screening_v2.candidate_bucket_messages;
begin
  v_access := screening_v2.candidate_bucket_access(p_user, p_bucket);
  if v_access is null then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  select * into v_actor from screening_v2.candidate_bucket_actor(p_user);

  -- Share locks on what access rests on: an unshare, an archive or a member removal needs the exclusive
  -- lock, so it waits for this post or runs first (and this post then finds nothing: no message lands after it).
  perform 1 from screening_v2.candidate_buckets b where b.id = p_bucket and b.archived_at is null for share;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  if v_access = 'owner' then
    perform 1 from screening_v2.candidate_buckets b where b.id = p_bucket and b.owner_id = p_user and b.archived_at is null for share;
  else
    perform 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = p_bucket and s.email = v_actor.email for share;
  end if;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  perform 1 from screening_v2.candidate_bucket_members m
   where m.bucket_id = p_bucket and m.candidate_id = p_candidate for share;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;

  if (p_mark is null and v_body is null)
     or (btrim(p_body) <> '' and v_body is null)
     or (p_mark is not null and p_mark not in ('yes', 'no', 'maybe'))
     or char_length(v_body) > 2000
     or v_body ~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]' then
    return jsonb_build_object('ok', false, 'code', 'empty_message');
  end if;

  -- One post at a time per thread, so the 300 limit holds.
  perform pg_advisory_xact_lock(hashtext('bucket-thread:' || p_bucket::text || ':' || p_candidate::text));
  if (select count(*) from screening_v2.candidate_bucket_messages m
       where m.bucket_id = p_bucket and m.candidate_id = p_candidate) >= 300 then
    return jsonb_build_object('ok', false, 'code', 'thread_full');
  end if;

  insert into screening_v2.candidate_bucket_messages (bucket_id, candidate_id, author_id, author_name, author_email, mark, body)
  values (p_bucket, p_candidate, p_user, v_actor.name, v_actor.email, p_mark, v_body)
  returning * into v_msg;

  -- The owner, plus earlier participants of this thread who still have access; never the author.
  -- Each one's CURRENT confirmed email is read now (the snapshots on the rows can be stale).
  select b.owner_id into v_owner from screening_v2.candidate_buckets b where b.id = p_bucket;
  select a.email into v_owner_email from screening_v2.candidate_bucket_actor(v_owner) a;
  insert into screening_v2.candidate_bucket_notifications
    (recipient_email, kind, bucket_id, candidate_id, message_id, actor_id, actor_name)
  select r.email, 'message', p_bucket, p_candidate, v_msg.id, p_user, v_actor.name
    from (
      select v_owner_email as email where v_owner <> p_user
      union
      select (select a.email from screening_v2.candidate_bucket_actor(d.author_id) a)
        from (select distinct g.author_id from screening_v2.candidate_bucket_messages g
               where g.bucket_id = p_bucket and g.candidate_id = p_candidate and g.id <> v_msg.id
                 and g.author_id <> p_user) d
    ) r
   where r.email is not null and r.email is distinct from v_actor.email
     and (r.email = v_owner_email
          or exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = p_bucket and s.email = r.email));

  perform screening_v2.candidate_bucket_audit(p_user, 'resource_create', p_bucket,
    jsonb_build_object('op', 'message', 'candidate_id', p_candidate, 'message_id', v_msg.id,
                       'has_mark', p_mark is not null, 'has_body', v_body is not null));
  return jsonb_build_object('ok', true, 'message', jsonb_build_object(
    'id', v_msg.id, 'author_name', v_msg.author_name, 'mine', true, 'mark', v_msg.mark,
    'body', v_msg.body, 'created_at', v_msg.created_at));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 7. The candidate page and the notifications
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.candidate_bucket_for_candidate(p_user uuid, p_candidate uuid, p_scope_owner uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
  v_mine jsonb;
  v_visible jsonb;
begin
  if not exists (select 1 from screening_v2.candidates c
                  where c.id = p_candidate and (p_scope_owner is null or c.owner_id = p_scope_owner)) then
    return jsonb_build_object('ok', false, 'code', 'not_found');
  end if;
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'colour', x.colour, 'in', x.is_in)
                            order by x.created_at desc, x.id), '[]'::jsonb) into v_mine
    from (select b.id, b.name, b.colour, b.created_at,
                 screening_v2.candidate_bucket_is_member(b.id, p_candidate) as is_in
            from screening_v2.candidate_buckets b
           where b.owner_id = p_user and b.archived_at is null and b.kind = 'picked'
           order by b.created_at desc, b.id limit 100) x;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'colour', x.colour, 'owner_name', x.owner_name,
                                               'mine', x.owner_id = p_user, 'messages', x.messages)
                            order by x.created_at desc, x.id), '[]'::jsonb) into v_visible
    from (select b.id, b.name, b.colour, b.owner_name, b.owner_id, b.created_at,
                 (select count(*) from screening_v2.candidate_bucket_messages g
                   where g.bucket_id = b.id and g.candidate_id = p_candidate) as messages
            from screening_v2.candidate_buckets b
           where b.archived_at is null
             and screening_v2.candidate_bucket_is_member(b.id, p_candidate)
             and (b.owner_id = p_user
                  or exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = b.id and s.email = v_email))
           order by b.created_at desc, b.id limit 100) x;
  return jsonb_build_object('ok', true, 'mine', v_mine, 'visible', v_visible);
end;
$$;

-- The unread rows this login may still see (access kept, candidate still in the bucket), capped at 99.
-- Only the newest 300 unread rows are looked at (index scan), then the visibility checks run on those.
create or replace function screening_v2.candidate_bucket_unread_count(p_user uuid, p_email text)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select least(99, count(*))::integer
    from (select n.id, n.kind, n.bucket_id, n.candidate_id
            from screening_v2.candidate_bucket_notifications n
           where p_email is not null and n.recipient_email = p_email and n.seen_at is null
           order by n.created_at desc, n.id desc
           limit 300) n
    join screening_v2.candidate_buckets b on b.id = n.bucket_id and b.archived_at is null
   where (b.owner_id = p_user
          or exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = b.id and s.email = p_email))
     and (n.kind = 'shared'
          or exists (select 1 from screening_v2.candidate_bucket_members m
                      where m.bucket_id = n.bucket_id and m.candidate_id = n.candidate_id))
$$;

-- The bell: unread first, then newest. Rows are picked first through the indexes (newest 300 unread, newest 60
-- read of this recipient), then checked for access; the work never grows with the rows a person ever got.
create or replace function screening_v2.candidate_bucket_notifications(p_user uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
  v_items jsonb;
begin
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  if v_email is null then
    return jsonb_build_object('ok', true, 'unread', 0, 'items', '[]'::jsonb);
  end if;
  with pick as (
    (select n.id, n.kind, n.bucket_id, n.candidate_id, n.actor_name, n.created_at, n.seen_at
       from screening_v2.candidate_bucket_notifications n
      where n.recipient_email = v_email and n.seen_at is null
      order by n.created_at desc, n.id desc limit 300)
    union all
    (select n.id, n.kind, n.bucket_id, n.candidate_id, n.actor_name, n.created_at, n.seen_at
       from screening_v2.candidate_bucket_notifications n
      where n.recipient_email = v_email and n.seen_at is not null
      order by n.created_at desc, n.id desc limit 60)
  ), vis as (
    select n.id, n.kind, n.bucket_id, n.candidate_id, n.actor_name, n.created_at, n.seen_at, b.name as bucket_name, c.name as candidate_name
      from pick n
      join screening_v2.candidate_buckets b on b.id = n.bucket_id and b.archived_at is null
      left join screening_v2.candidates c on c.id = n.candidate_id
     where (b.owner_id = p_user
            or exists (select 1 from screening_v2.candidate_bucket_shares s where s.bucket_id = b.id and s.email = v_email))
       and (n.kind = 'shared'
            or exists (select 1 from screening_v2.candidate_bucket_members m
                        where m.bucket_id = n.bucket_id and m.candidate_id = n.candidate_id))
  ), items as (
    select 'u:' || v.bucket_id::text || ':' || v.candidate_id::text as key, 'message'::text as kind, v.bucket_id,
           v.candidate_id, max(v.bucket_name) as bucket_name, max(v.candidate_name) as candidate_name,
           (array_agg(v.actor_name order by v.created_at desc, v.id))[1] as actor_name,
           count(*)::integer as cnt, true as unread, max(v.created_at) as created_at
      from vis v where v.kind = 'message' and v.seen_at is null
     group by v.bucket_id, v.candidate_id
    union all
    select v.id::text, v.kind, v.bucket_id, v.candidate_id, v.bucket_name, v.candidate_name, v.actor_name, 1,
           v.seen_at is null, v.created_at
      from vis v where v.kind = 'shared' or v.seen_at is not null
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'key', i.key, 'kind', i.kind, 'bucket_id', i.bucket_id, 'bucket_name', i.bucket_name,
           'candidate_id', i.candidate_id, 'candidate_name', i.candidate_name, 'actor_name', i.actor_name,
           'count', i.cnt, 'unread', i.unread, 'created_at', i.created_at)
           order by i.unread desc, i.created_at desc, i.key), '[]'::jsonb)
    into v_items
    from (select * from items order by unread desc, created_at desc, key limit 30) i;
  return jsonb_build_object('ok', true, 'unread', screening_v2.candidate_bucket_unread_count(p_user, v_email), 'items', v_items);
end;
$$;

create or replace function screening_v2.candidate_bucket_notifications_seen(
  p_user uuid, p_bucket uuid, p_candidate uuid, p_all boolean)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_email text;
begin
  select a.email into v_email from screening_v2.candidate_bucket_actor(p_user) a;
  if v_email is not null then
    update screening_v2.candidate_bucket_notifications n set seen_at = now()
     where n.recipient_email = v_email and n.seen_at is null
       and (coalesce(p_all, false)
            or (n.bucket_id = p_bucket and (p_candidate is null or n.candidate_id = p_candidate)));
  end if;
  return jsonb_build_object('ok', true, 'unread', screening_v2.candidate_bucket_unread_count(p_user, v_email));
end;
$$;

-- ═══════════════════════════════════════════════════════════════════════
-- 8. Posture: service-role only, on every candidate_bucket_* function
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'screening_v2' and p.proname like 'candidate\_bucket\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;
