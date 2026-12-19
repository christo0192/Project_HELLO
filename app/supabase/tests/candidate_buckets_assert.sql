-- 0225 candidate buckets: posture, access (one 404 for everybody without access), sharing by confirmed
-- login email, the chat, notifications, limits, move, scope, audit and erasure. Raises 'bk FAIL ...' on
-- the first broken check. Everything runs in one transaction that is rolled back.
-- Runs on the complete chain (supabase-check) and on the local PGlite harness.

begin;

-- The one auth column the local stand-in lacks (production has it; 0157 reads it too).
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'auth' and table_name = 'users' and column_name = 'is_anonymous') then
    alter table auth.users add column is_anonymous boolean not null default false;
  end if;
end $$;

create schema _bk;

create function _bk.ok(p_cond boolean, p_msg text) returns void language plpgsql as $$
begin
  if p_cond is not true then raise exception 'bk FAIL: %', p_msg; end if;
end $$;

create function _bk.uid(p_n int) returns uuid language sql immutable as $$
  select ('02250000-0000-4000-a000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function _bk.cid(p_n int) returns uuid language sql immutable as $$
  select ('02250000-0000-4000-c000-' || lpad(p_n::text, 12, '0'))::uuid $$;

create function _bk.mkuser(p_n int, p_email text, p_name text, p_confirmed boolean default true) returns void language plpgsql as $$
begin
  insert into auth.users (id, email, email_confirmed_at)
  values (_bk.uid(p_n), p_email, case when p_confirmed then now() - interval '1 day' end);
  insert into auth.identities (user_id, provider, provider_id, identity_data, last_sign_in_at)
  values (_bk.uid(p_n), 'google', 'g' || p_n, jsonb_build_object('full_name', p_name, 'name', p_name, 'email', p_email), now());
end $$;

-- 1 owner, 2 colleague, 3 other admin (no share), 4 unconfirmed login on a shared address, 5 outside domain,
-- 6 second colleague, 7 interviewer.
select _bk.mkuser(1, 'owner.one@interviewkickstart.com', 'Olive Owner');
select _bk.mkuser(2, 'col.two@dexity.com', 'Cole Colleague');
select _bk.mkuser(3, 'admin.three@interviewkickstart.com', 'Ada Admin');
select _bk.mkuser(4, 'unconfirmed.four@dexity.com', 'Uma Unconfirmed', false);
select _bk.mkuser(5, 'outsider.five@example.com', 'Otto Outside');
select _bk.mkuser(6, 'col.six@interviewkickstart.com', 'Sia Second');
select _bk.mkuser(7, 'interviewer.seven@dexity.com', 'Ivy Interviewer');

-- Candidates: 1 plain, 2 and 3 the interviewer's, 4 decision-blocked, 5 to be erased.
insert into screening_v2.candidates (id, name, email, phone_e164, owner_id, experience_years) values
  (_bk.cid(1), 'Zed Candidate', 'cand1@example.test', '+15550000001', null, 3),
  (_bk.cid(2), 'Two Candidate', 'cand2@example.test', '+15550000002', _bk.uid(7), 4),
  (_bk.cid(3), 'Three Candidate', 'cand3@example.test', '+15550000003', _bk.uid(7), 5),
  (_bk.cid(4), 'Four Candidate', 'cand4@example.test', '+15550000004', null, 6),
  (_bk.cid(5), 'Five Candidate', 'cand5@example.test', '+15550000005', null, 7),
  (_bk.cid(6), 'Six Candidate', 'cand6@example.test', '+15550000006', _bk.uid(7), 8);
update screening_v2.candidates set decision_use_blocked_at = now() where id = _bk.cid(4);
insert into screening_v2.candidate_list_facts
  (candidate_id, created_at, status, status_key, status_key_viewer, decision_blocked, latest_recommendation, latest_score,
   in_flight_shell, facts_version, source_stamp, source_claimed_at)
select _bk.cid(n), now(), 'screened', 'staff_key', 'viewer_key', false, 'advance', 80, false, 1, repeat('a', 32), now()
  from generate_series(1, 4) n;

-- ── 1. Posture ─────────────────────────────────────────────────────────
do $$
declare t text; f record;
begin
  foreach t in array array['candidate_buckets', 'candidate_bucket_members', 'candidate_bucket_shares',
                           'candidate_bucket_messages', 'candidate_bucket_notifications'] loop
    perform _bk.ok((select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where n.nspname = 'screening_v2' and c.relname = t), t || ' has RLS');
    perform _bk.ok(not has_table_privilege('anon', 'screening_v2.' || t, 'select')
               and not has_table_privilege('authenticated', 'screening_v2.' || t, 'select')
               and has_table_privilege('service_role', 'screening_v2.' || t, 'select'), t || ' grants');
  end loop;
  for f in select p.oid::regprocedure as sig, p.prosecdef, p.proconfig
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'screening_v2' and p.proname like 'candidate\_bucket\_%' loop
    perform _bk.ok(f.prosecdef, f.sig || ' is security definer');
    perform _bk.ok(f.proconfig = array['search_path=pg_catalog, screening_v2'], f.sig || ' has only the search_path SET clause');
    perform _bk.ok(has_function_privilege('service_role', f.sig, 'execute')
               and not has_function_privilege('anon', f.sig, 'execute')
               and not has_function_privilege('authenticated', f.sig, 'execute'), f.sig || ' execute grants');
  end loop;
  perform _bk.ok((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                   where n.nspname = 'screening_v2' and p.proname like 'candidate\_bucket\_%') >= 20, 'functions exist');
end $$;

-- ── 2. Email and actor ────────────────────────────────────────────────
do $$
begin
  perform _bk.ok(screening_v2.candidate_bucket_norm_email('  Ann.Lee@Dexity.com ') = 'ann.lee@dexity.com', 'norm lower and trim');
  perform _bk.ok(screening_v2.candidate_bucket_norm_email('Ann <ann@interviewkickstart.com>') = 'ann@interviewkickstart.com', 'norm wrapper');
  perform _bk.ok(screening_v2.candidate_bucket_norm_email('ann@example.com') is null, 'norm other domain');
  perform _bk.ok(screening_v2.candidate_bucket_norm_email('ann@sub.dexity.com') is null, 'norm subdomain');
  perform _bk.ok(screening_v2.candidate_bucket_norm_email('ann@dexity.com.evil.io') is null, 'norm suffix');
  perform _bk.ok(screening_v2.candidate_bucket_norm_email('an n@dexity.com') is null, 'norm space');
  perform _bk.ok(screening_v2.candidate_bucket_norm_email(null) is null, 'norm null');
  perform _bk.ok(screening_v2.candidate_bucket_norm_email('ann@dexity.com' || chr(233)) is null, 'norm non-ascii');
  perform _bk.ok((select a.name from screening_v2.candidate_bucket_actor(_bk.uid(1)) a) = 'Olive Owner', 'actor name from the Google identity');
  perform _bk.ok((select a.email from screening_v2.candidate_bucket_actor(_bk.uid(1)) a) = 'owner.one@interviewkickstart.com', 'actor email');
  perform _bk.ok((select a.email from screening_v2.candidate_bucket_actor(_bk.uid(4)) a) is null, 'unconfirmed login has no email');
  perform _bk.ok((select a.email from screening_v2.candidate_bucket_actor(_bk.uid(5)) a) is null, 'outside domain has no email');
  perform _bk.ok((select a.email from screening_v2.candidate_bucket_actor(gen_random_uuid()) a) is null, 'unknown login has no email');
  -- A name with an @ falls back to the part before it; control characters are removed.
  update auth.identities set identity_data = identity_data || jsonb_build_object('full_name', 'a@b', 'name', 'a@b') where user_id = _bk.uid(6);
  perform _bk.ok((select a.name from screening_v2.candidate_bucket_actor(_bk.uid(6)) a) = 'col.six', 'name with @ falls back');
  update auth.identities set identity_data = identity_data || jsonb_build_object('full_name', 'Sia' || chr(7) || '   Second', 'name', 'x') where user_id = _bk.uid(6);
  perform _bk.ok((select a.name from screening_v2.candidate_bucket_actor(_bk.uid(6)) a) = 'Sia Second', 'name cleaned');
  -- The raw_user_meta_data a user can edit is not used.
  update auth.users set raw_user_meta_data = jsonb_build_object('full_name', 'Fake Name') where id = _bk.uid(1);
  perform _bk.ok((select a.name from screening_v2.candidate_bucket_actor(_bk.uid(1)) a) = 'Olive Owner', 'user-editable metadata is ignored');
end $$;

-- ── 3. Create, rename, archive, names, limits ─────────────────────────
create table _bk.ctx (k text primary key, v uuid);

do $$
declare r jsonb; a uuid; b uuid; i int;
begin
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), '   ', null, null, null) = '{"ok":false,"code":"invalid_name"}', 'blank name');
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), repeat('x', 61), null, null, null)->>'code' = 'invalid_name', '61 characters');
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), 'bad' || chr(9) || 'name', null, null, null)->>'code' = 'invalid_name', 'control character');
  -- Names that show nothing, or that flip the text direction, are refused; real Indian-language and emoji names are not.
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), U&'\200B', null, null, null)->>'code' = 'invalid_name', 'zero-width name');
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), U&'\00A0', null, null, null)->>'code' = 'invalid_name', 'nbsp name');
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), U&'\00A0\200B\FEFF\2060 ', null, null, null)->>'code' = 'invalid_name', 'mixed invisible name');
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), U&'ab\202Ecd', null, null, null)->>'code' = 'invalid_name', 'bidi override in a name');
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), U&'ab\2067cd', null, null, null)->>'code' = 'invalid_name', 'bidi isolate in a name');
  perform _bk.ok((screening_v2.candidate_bucket_create(_bk.uid(1), U&'\0939\093F\0902\0926\0940 \091F\0940\092E', null, null, null)->>'ok')::boolean, 'a Hindi name');
  perform _bk.ok((screening_v2.candidate_bucket_create(_bk.uid(1), U&'\+01F468\200D\+01F469\200D\+01F467 family', null, null, null)->>'ok')::boolean, 'a name with a joined emoji');
  delete from screening_v2.candidate_buckets where owner_id = _bk.uid(1) and (name = U&'\0939\093F\0902\0926\0940 \091F\0940\092E' or name = U&'\+01F468\200D\+01F469\200D\+01F467 family');
  r := screening_v2.candidate_bucket_create(_bk.uid(1), '  Strong  ', 'blue', array[_bk.cid(1), _bk.cid(2), _bk.cid(2), gen_random_uuid()], null);
  perform _bk.ok((r->>'ok')::boolean and (r->>'added')::int = 2 and (r->>'skipped')::int = 1, 'create adds known ids, skips unknown: ' || r::text);
  a := (r->'bucket'->>'id')::uuid;
  insert into _bk.ctx values ('A', a);
  perform _bk.ok(r->'bucket'->>'name' = 'Strong' and r->'bucket'->>'colour' = 'blue' and (r->'bucket'->>'mine')::boolean
             and (r->'bucket'->>'size')::int = 2 and r->'bucket'->>'owner_name' = 'Olive Owner'
             and r->'bucket'->>'kind' = 'picked' and (r->'bucket'->>'shared_with')::int = 0, 'bucket card');
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(1), 'STRONG', null, null, null)->>'code' = 'name_taken', 'duplicate name, any case');
  perform _bk.ok((screening_v2.candidate_bucket_create(_bk.uid(3), 'Strong', null, null, null)->>'ok')::boolean, 'same name for another owner');
  -- An interviewer adds only their own candidates.
  r := screening_v2.candidate_bucket_create(_bk.uid(7), 'Mine', null, array[_bk.cid(1), _bk.cid(2), _bk.cid(3)], _bk.uid(7));
  perform _bk.ok((r->>'added')::int = 2 and (r->>'skipped')::int = 1, 'interviewer scope on create: ' || r::text);
  insert into _bk.ctx values ('I', (r->'bucket'->>'id')::uuid);
  -- Rename and recolour; a rename onto a taken name is refused; archive frees the name.
  r := screening_v2.candidate_bucket_create(_bk.uid(1), 'Second', null, null, null);
  b := (r->'bucket'->>'id')::uuid;
  insert into _bk.ctx values ('B', b);
  perform _bk.ok(screening_v2.candidate_bucket_update(_bk.uid(1), b, 'strong', null)->>'code' = 'name_taken', 'rename onto a taken name');
  perform _bk.ok(screening_v2.candidate_bucket_update(_bk.uid(1), b, ' ', null)->>'code' = 'invalid_name', 'rename blank');
  perform _bk.ok(screening_v2.candidate_bucket_update(_bk.uid(1), b, U&'\200B\00A0', null)->>'code' = 'invalid_name', 'rename to invisible');
  perform _bk.ok(screening_v2.candidate_bucket_update(_bk.uid(1), b, U&'x\202Ey', null)->>'code' = 'invalid_name', 'rename with a bidi override');
  r := screening_v2.candidate_bucket_update(_bk.uid(1), b, 'Renamed', 'olive');
  perform _bk.ok(r->'bucket'->>'name' = 'Renamed' and r->'bucket'->>'colour' = 'olive', 'rename and recolour');
  r := screening_v2.candidate_bucket_update(_bk.uid(1), b, null, 'grey');
  perform _bk.ok(r->'bucket'->>'name' = 'Renamed' and r->'bucket'->>'colour' = 'grey', 'recolour only keeps the name');
  perform _bk.ok((screening_v2.candidate_bucket_archive(_bk.uid(1), b)->>'ok')::boolean, 'archive');
  perform _bk.ok(screening_v2.candidate_bucket_archive(_bk.uid(1), b)->>'code' = 'not_found', 'archive twice');
  perform _bk.ok((screening_v2.candidate_bucket_create(_bk.uid(1), 'Renamed', null, null, null)->>'ok')::boolean, 'archived name is free again');
  perform _bk.ok(exists (select 1 from screening_v2.candidate_buckets x where x.id = b and x.archived_at is not null), 'archived row is kept');
  -- 100 live buckets per owner (the owner holds 3 live now: Strong, Second->archived, Renamed).
  for i in 1..97 loop
    insert into screening_v2.candidate_buckets (owner_id, owner_name, owner_email, name) values (_bk.uid(6), 'x', 'x@dexity.com', 'b' || i);
  end loop;
  insert into screening_v2.candidate_buckets (owner_id, owner_name, owner_email, name)
    select _bk.uid(6), 'x', 'x@dexity.com', 'c' || n from generate_series(1, 3) n;
  perform _bk.ok(screening_v2.candidate_bucket_create(_bk.uid(6), 'one too many', null, null, null)->>'code' = 'bucket_limit', 'bucket_limit at 100');
  delete from screening_v2.candidate_buckets where owner_id = _bk.uid(6);
end $$;

-- ── 4. One 404 for everybody without access ───────────────────────────
do $$
declare a uuid := (select v from _bk.ctx where k = 'A'); n constant jsonb := '{"ok":false,"code":"not_found"}';
        ghost uuid := gen_random_uuid(); arch uuid; u int;
begin
  arch := (screening_v2.candidate_bucket_create(_bk.uid(1), 'To archive', null, array[_bk.cid(1)], null)->'bucket'->>'id')::uuid;
  perform screening_v2.candidate_bucket_archive(_bk.uid(1), arch);
  -- Private bucket A: the other admin (3), an unconfirmed login on a would-be shared address (4), an outsider (5),
  -- the interviewer (7) and a login that does not exist all get exactly the answer of a bucket that is not there.
  foreach u in array array[3, 4, 5, 7, 99] loop
    perform _bk.ok(screening_v2.candidate_bucket_open(_bk.uid(u), a, true, null) = n, 'open private ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_open(_bk.uid(u), ghost, true, null) = n, 'open ghost ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_open(_bk.uid(u), arch, true, null) = n, 'open archived ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_thread(_bk.uid(u), a, _bk.cid(1)) = n, 'thread ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(u), a, _bk.cid(1), 'yes', 'hello') = n, 'post ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_update(_bk.uid(u), a, 'zzz', null) = n, 'update ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_archive(_bk.uid(u), a) = n, 'archive ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_edit_members(_bk.uid(u), a, array[_bk.cid(3)], null, null) = n, 'members ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_share(_bk.uid(u), a, 'someone@dexity.com') = n, 'share ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_unshare(_bk.uid(u), a, gen_random_uuid()) = n, 'unshare ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_move(_bk.uid(u), a, ghost, array[_bk.cid(1)], null) = n, 'move ' || u);
    perform _bk.ok(screening_v2.candidate_bucket_access(_bk.uid(u), a) is null, 'access ' || u);
    perform _bk.ok(not exists (select 1 from jsonb_array_elements(screening_v2.candidate_bucket_list(_bk.uid(u))->'buckets') e
                                where e->>'id' = a::text), 'list hides the private bucket ' || u);
  end loop;
  perform _bk.ok(screening_v2.candidate_bucket_open(_bk.uid(1), ghost, true, null) = n, 'owner: ghost');
  perform _bk.ok(screening_v2.candidate_bucket_open(_bk.uid(1), arch, true, null) = n, 'owner: archived');
  perform _bk.ok(screening_v2.candidate_bucket_thread(_bk.uid(1), a, _bk.cid(4)) = n, 'a candidate not in the bucket has no thread');
  perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(1), a, _bk.cid(4), 'yes', null) = n, 'no post on a candidate not in the bucket');
end $$;

-- ── 5. Sharing ────────────────────────────────────────────────────────
do $$
declare a uuid := (select v from _bk.ctx where k = 'A'); r jsonb; r2 jsonb; s uuid; i int; n constant jsonb := '{"ok":false,"code":"not_found"}';
begin
  perform _bk.ok(screening_v2.candidate_bucket_share(_bk.uid(1), a, 'x@example.com')->>'code' = 'invalid_email', 'non-company address');
  perform _bk.ok(screening_v2.candidate_bucket_share(_bk.uid(1), a, 'not an email')->>'code' = 'invalid_email', 'not an address');
  perform _bk.ok(screening_v2.candidate_bucket_share(_bk.uid(1), a, 'Owner.One@interviewkickstart.com')->>'code' = 'cannot_share_with_self', 'self');
  r := screening_v2.candidate_bucket_share(_bk.uid(1), a, ' Col.Two@Dexity.com ');
  perform _bk.ok((r->>'ok')::boolean and r->'share'->>'email' = 'col.two@dexity.com' and (r->'share'->>'opened')::boolean = false, 'share: ' || r::text);
  s := (r->'share'->>'id')::uuid;
  insert into _bk.ctx values ('S2', s);
  perform _bk.ok(screening_v2.candidate_bucket_share(_bk.uid(1), a, 'col.two@dexity.com')->>'code' = 'already_shared', 'twice');
  -- An address that has never signed in waits; the owner's answer has the same shape either way.
  r2 := screening_v2.candidate_bucket_share(_bk.uid(1), a, 'not.yet@dexity.com');
  perform _bk.ok((r2->>'ok')::boolean and (select array_agg(k order by k) from jsonb_object_keys(r->'share') k)
                 = (select array_agg(k order by k) from jsonb_object_keys(r2->'share') k)
             and r->'share'->'opened' = r2->'share'->'opened', 'same answer for a known and an unknown address');
  insert into _bk.ctx values ('SNY', (r2->'share'->>'id')::uuid);
  -- The colleague (matched by the confirmed login email) reads, but cannot do the owner's things.
  perform _bk.ok((screening_v2.candidate_bucket_access(_bk.uid(2), a)) = 'shared', 'share holder access');
  r := screening_v2.candidate_bucket_open(_bk.uid(2), a, false, null);
  perform _bk.ok((r->>'ok')::boolean and r->'shares' = 'null'::jsonb and (r->'bucket'->>'mine')::boolean = false
             and r->'bucket'->>'owner_name' = 'Olive Owner' and (r->'bucket'->>'shared_with') is null, 'colleague opens: shares hidden');
  perform _bk.ok(screening_v2.candidate_bucket_update(_bk.uid(2), a, 'x', null) = n, 'colleague cannot rename');
  perform _bk.ok(screening_v2.candidate_bucket_archive(_bk.uid(2), a) = n, 'colleague cannot archive');
  perform _bk.ok(screening_v2.candidate_bucket_edit_members(_bk.uid(2), a, array[_bk.cid(3)], null, null) = n, 'colleague cannot add');
  perform _bk.ok(screening_v2.candidate_bucket_edit_members(_bk.uid(2), a, null, array[_bk.cid(1)], null) = n, 'colleague cannot remove');
  perform _bk.ok(screening_v2.candidate_bucket_share(_bk.uid(2), a, 'col.six@interviewkickstart.com') = n, 'colleague cannot share');
  perform _bk.ok(screening_v2.candidate_bucket_unshare(_bk.uid(2), a, (select v from _bk.ctx where k = 'SNY')) = n, 'colleague cannot unshare');
  perform _bk.ok(screening_v2.candidate_bucket_move(_bk.uid(2), a, (select v from _bk.ctx where k = 'I'), array[_bk.cid(1)], null) = n, 'colleague cannot move');
  perform _bk.ok(not exists (select 1 from screening_v2.candidate_bucket_shares x where x.email = 'col.six@interviewkickstart.com'), 'nothing was shared');
  -- The login that is not confirmed does not match its address; the owner sees "opened" only after a real open.
  perform screening_v2.candidate_bucket_share(_bk.uid(1), a, 'unconfirmed.four@dexity.com');
  perform _bk.ok(screening_v2.candidate_bucket_open(_bk.uid(4), a, false, null) = n, 'unconfirmed login on a share address');
  delete from screening_v2.candidate_bucket_shares where bucket_id = a and email = 'unconfirmed.four@dexity.com';
  -- Opened: the share row shows it for the owner.
  r := screening_v2.candidate_bucket_open(_bk.uid(1), a, true, null);
  perform _bk.ok((select (e->>'opened')::boolean from jsonb_array_elements(r->'shares') e where e->>'email' = 'col.two@dexity.com')
             and not (select (e->>'opened')::boolean from jsonb_array_elements(r->'shares') e where e->>'email' = 'not.yet@dexity.com'), 'opened flags');
  -- First sign-in of the waiting address: a login now appears with that email and sees the bucket.
  perform _bk.mkuser(8, 'Not.Yet@dexity.com', 'Nia Newcomer');
  perform _bk.ok(screening_v2.candidate_bucket_access(_bk.uid(8), a) = 'shared', 'a waiting address works on first sign-in');
  perform _bk.ok(exists (select 1 from jsonb_array_elements(screening_v2.candidate_bucket_list(_bk.uid(8))->'buckets') e
                          where e->>'id' = a::text and (e->>'is_new')::boolean), 'list shows it as new');
  perform screening_v2.candidate_bucket_open(_bk.uid(8), a, false, null);
  perform _bk.ok(exists (select 1 from jsonb_array_elements(screening_v2.candidate_bucket_list(_bk.uid(8))->'buckets') e
                          where e->>'id' = a::text and not (e->>'is_new')::boolean), 'opening clears new');
  -- Removing a person closes it on the next request.
  perform _bk.ok((screening_v2.candidate_bucket_unshare(_bk.uid(1), a, (select v from _bk.ctx where k = 'SNY'))->>'ok')::boolean, 'unshare');
  perform _bk.ok(screening_v2.candidate_bucket_open(_bk.uid(8), a, false, null) = n, 'closed on the next read');
  perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(8), a, _bk.cid(1), 'yes', null) = n, 'closed for posting');
  perform _bk.ok(screening_v2.candidate_bucket_unshare(_bk.uid(1), a, (select v from _bk.ctx where k = 'SNY'))->>'code' = 'not_found', 'unshare twice');
  -- 50 live shares: the 51st is refused.
  insert into screening_v2.candidate_bucket_shares (bucket_id, email)
    select a, 'bulk' || g || '@dexity.com' from generate_series(1, 47) g;   -- plus col.two = 48
  perform _bk.ok((screening_v2.candidate_bucket_share(_bk.uid(1), a, 'fill49@dexity.com')->>'ok')::boolean, '49th');
  perform _bk.ok((screening_v2.candidate_bucket_share(_bk.uid(1), a, 'fill50@dexity.com')->>'ok')::boolean, '50th');
  perform _bk.ok(screening_v2.candidate_bucket_share(_bk.uid(1), a, 'fill51@dexity.com')->>'code' = 'share_limit', '51st refused');
  delete from screening_v2.candidate_bucket_shares where bucket_id = a and (email like 'bulk%@dexity.com' or email like 'fill%@dexity.com');
  perform _bk.ok((select count(*) from screening_v2.candidate_bucket_shares where bucket_id = a) = 1, 'only col.two is left');
end $$;

-- ── 6. Members, move, limits ──────────────────────────────────────────
do $$
declare a uuid := (select v from _bk.ctx where k = 'A'); i_ uuid := (select v from _bk.ctx where k = 'I');
        b uuid; big uuid; r jsonb;
begin
  r := screening_v2.candidate_bucket_edit_members(_bk.uid(1), a, array[_bk.cid(3), _bk.cid(3), _bk.cid(1), gen_random_uuid()], array[_bk.cid(2)], null);
  perform _bk.ok((r->>'added')::int = 1 and (r->>'removed')::int = 1 and (r->>'skipped')::int = 1 and (r->>'size')::int = 2, 'edit members: ' || r::text);
  -- Interviewer scope on add.
  r := screening_v2.candidate_bucket_edit_members(_bk.uid(7), i_, array[_bk.cid(1), _bk.cid(6)], null, _bk.uid(7));
  perform _bk.ok((r->>'added')::int = 1 and (r->>'skipped')::int = 1, 'interviewer scope on add: ' || r::text);
  -- Move: all or nothing.
  b := (screening_v2.candidate_bucket_create(_bk.uid(1), 'Target', null, null, null)->'bucket'->>'id')::uuid;
  perform _bk.ok(screening_v2.candidate_bucket_move(_bk.uid(1), a, a, array[_bk.cid(1)], null)->>'code' = 'same_bucket', 'same bucket');
  r := screening_v2.candidate_bucket_move(_bk.uid(1), a, b, array[_bk.cid(1), _bk.cid(4)], null);
  perform _bk.ok((r->>'moved')::int = 1 and (r->>'skipped')::int = 1 and (r->>'size_from')::int = 1 and (r->>'size_to')::int = 1, 'move: ' || r::text);
  perform _bk.ok(not screening_v2.candidate_bucket_is_member(a, _bk.cid(1)) and screening_v2.candidate_bucket_is_member(b, _bk.cid(1)), 'moved, not copied');
  perform _bk.ok(screening_v2.candidate_bucket_move(_bk.uid(1), a, (select v from _bk.ctx where k = 'I'), array[_bk.cid(3)], null)->>'code' = 'not_found',
                 'move into another owner''s bucket is a 404');
  -- 500 members.
  insert into screening_v2.candidates (id, name) select gen_random_uuid(), 'bulk' from generate_series(1, 500);
  big := (screening_v2.candidate_bucket_create(_bk.uid(1), 'Big', null, null, null)->'bucket'->>'id')::uuid;
  r := screening_v2.candidate_bucket_edit_members(_bk.uid(1), big, array(select c.id from screening_v2.candidates c where c.name = 'bulk'), null, null);
  perform _bk.ok((r->>'size')::int = 500, '500 members: ' || r::text);
  perform _bk.ok(screening_v2.candidate_bucket_edit_members(_bk.uid(1), big, array[_bk.cid(2)], null, null)->>'code' = 'bucket_full', 'the 501st');
  perform _bk.ok((select count(*) from screening_v2.candidate_bucket_members where bucket_id = big) = 500, 'nothing changed');
  perform _bk.ok(screening_v2.candidate_bucket_move(_bk.uid(1), a, big, array[_bk.cid(3)], null)->>'code' = 'bucket_full', 'move into a full bucket');
  perform _bk.ok(screening_v2.candidate_bucket_is_member(a, _bk.cid(3)) and not screening_v2.candidate_bucket_is_member(big, _bk.cid(3)), 'move refused: nothing moved');
  r := screening_v2.candidate_bucket_edit_members(_bk.uid(1), big, array[_bk.cid(2)], (select array_agg(c.id) from (select c.id from screening_v2.candidates c where c.name = 'bulk' limit 1) c), null);
  perform _bk.ok((r->>'size')::int = 500 and (r->>'added')::int = 1 and (r->>'removed')::int = 1, 'add and remove in one step: ' || r::text);
  perform screening_v2.candidate_bucket_archive(_bk.uid(1), big);
  delete from screening_v2.candidates where name = 'bulk';
end $$;

-- ── 7. The chat ───────────────────────────────────────────────────────
do $$
declare a uuid := (select v from _bk.ctx where k = 'A'); r jsonb; t jsonb; tb uuid; x text;
begin
  perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(3), null, null)->>'code' = 'empty_message', 'empty');
  perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(3), null, '   ')->>'code' = 'empty_message', 'blank');
  perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(3), 'sure', null)->>'code' = 'empty_message', 'bad mark');
  -- Comments that show nothing, or flip the text direction, are refused (a mark alone is fine); real text is kept.
  tb := (screening_v2.candidate_bucket_create(_bk.uid(1), 'Texts', null, array[_bk.cid(1)], null)->'bucket'->>'id')::uuid;
  foreach x in array array[E'\n\t\n', U&'\00A0', U&'\200B', U&'\200D\200C', U&'\FEFF \2060', U&'\3000', U&'\202Eevil', U&'a\202Ab', U&'hi \2066', U&'x\2069'] loop
    perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(1), tb, _bk.cid(1), null, x)->>'code' = 'empty_message', 'refused comment: ' || encode(convert_to(x, 'UTF8'), 'hex'));
    perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(1), tb, _bk.cid(1), 'yes', x)->>'code' = 'empty_message', 'refused comment with a mark: ' || encode(convert_to(x, 'UTF8'), 'hex'));
  end loop;
  perform _bk.ok((select count(*) from screening_v2.candidate_bucket_messages where bucket_id = tb) = 0, 'nothing was stored');
  perform _bk.ok((screening_v2.candidate_bucket_post(_bk.uid(1), tb, _bk.cid(1), 'yes', ' ')->>'ok')::boolean, 'a mark with a blank body is a mark only');
  r := screening_v2.candidate_bucket_post(_bk.uid(1), tb, _bk.cid(1), null, U&'\0928\092E\0938\094D\0924\0947 \2014 \092F\0939 \0905\091A\094D\091B\093E \0909\092E\094D\092E\0940\0926\0935\093E\0930 \0939\0948');
  perform _bk.ok((r->>'ok')::boolean and r->'message'->>'body' = U&'\0928\092E\0938\094D\0924\0947 \2014 \092F\0939 \0905\091A\094D\091B\093E \0909\092E\094D\092E\0940\0926\0935\093E\0930 \0939\0948', 'a Hindi comment is kept: ' || r::text);
  r := screening_v2.candidate_bucket_post(_bk.uid(1), tb, _bk.cid(1), null, U&'\+01F468\200D\+01F469\200D\+01F467\200D\+01F466');
  perform _bk.ok((r->>'ok')::boolean and r->'message'->>'body' = U&'\+01F468\200D\+01F469\200D\+01F467\200D\+01F466', 'a family emoji (joiners) is kept');
  r := screening_v2.candidate_bucket_post(_bk.uid(1), tb, _bk.cid(1), null, E'line one\nline two\r\n\tline three');
  perform _bk.ok((r->>'ok')::boolean and r->'message'->>'body' = E'line one\nline two\r\n\tline three', 'line breaks in a comment are kept');
  perform screening_v2.candidate_bucket_archive(_bk.uid(1), tb);
  r := screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(3), 'yes', ' secrettext one ');
  perform _bk.ok((r->>'ok')::boolean and r->'message'->>'author_name' = 'Cole Colleague' and r->'message'->>'body' = 'secrettext one'
             and r->'message'->>'mark' = 'yes' and (r->'message'->>'mine')::boolean, 'colleague posts under the Google name: ' || r::text);
  r := screening_v2.candidate_bucket_post(_bk.uid(1), a, _bk.cid(3), null, 'owner reply');
  perform _bk.ok(r->'message'->>'author_name' = 'Olive Owner' and r->'message'->'mark' = 'null'::jsonb, 'owner posts a comment only');
  perform _bk.ok((select count(*) from screening_v2.candidate_bucket_messages where author_name = 'Fake Name') = 0, 'a request cannot set the name');
  perform screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(3), 'no', null);
  t := screening_v2.candidate_bucket_thread(_bk.uid(1), a, _bk.cid(3));
  perform _bk.ok(jsonb_array_length(t->'messages') = 3 and t->'messages'->0->>'body' = 'secrettext one'
             and (t->'messages'->1->>'mine')::boolean and t->'messages'->2->>'mark' = 'no' and (t->>'can_post')::boolean, 'thread, oldest first');
  -- Current mark: the newest message with a mark, one per person.
  r := screening_v2.candidate_bucket_open(_bk.uid(2), a, false, null);
  perform _bk.ok(jsonb_array_length((select e->'marks' from jsonb_array_elements(r->'rows') e where e->>'candidate_id' = _bk.cid(3)::text)) = 1
             and (select e->'marks'->0->>'mark' from jsonb_array_elements(r->'rows') e where e->>'candidate_id' = _bk.cid(3)::text) = 'no'
             and (select (e->>'message_count')::int from jsonb_array_elements(r->'rows') e where e->>'candidate_id' = _bk.cid(3)::text) = 3
             and (r->'bucket'->>'marked')::int = 1 and (r->'bucket'->>'messages')::int = 3, 'current marks and counts');
  -- 300 per thread per bucket: fill the thread to exactly 300, then the next post is refused.
  insert into screening_v2.candidate_bucket_messages (bucket_id, candidate_id, author_id, author_name, mark)
    select a, _bk.cid(3), _bk.uid(6), 'Filler', 'maybe' from generate_series(1, 297);
  perform _bk.ok((select count(*) from screening_v2.candidate_bucket_messages where bucket_id = a and candidate_id = _bk.cid(3)) = 300, 'thread at 300');
  perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(3), 'yes', null)->>'code' = 'thread_full', 'thread_full');
  perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(1), 'yes', null)->>'code' = 'not_found', 'other candidate not in the bucket');
  delete from screening_v2.candidate_bucket_messages where bucket_id = a and author_name = 'Filler';
end $$;

-- ── 8. Losing access keeps the messages and shows them again on a re-share ─
do $$
declare a uuid := (select v from _bk.ctx where k = 'A'); s uuid := (select v from _bk.ctx where k = 'S2'); r jsonb; n constant jsonb := '{"ok":false,"code":"not_found"}'; c int;
begin
  select count(*) into c from screening_v2.candidate_bucket_messages where bucket_id = a;
  perform screening_v2.candidate_bucket_unshare(_bk.uid(1), a, s);
  perform _bk.ok(screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(3), 'yes', 'x') = n, 'no posting after the unshare');
  perform _bk.ok(screening_v2.candidate_bucket_thread(_bk.uid(2), a, _bk.cid(3)) = n, 'no reading after the unshare');
  perform _bk.ok((select count(*) from screening_v2.candidate_bucket_messages where bucket_id = a) = c, 'the messages stay');
  perform _bk.ok(jsonb_array_length(screening_v2.candidate_bucket_thread(_bk.uid(1), a, _bk.cid(3))->'messages') = 3, 'the owner still reads them');
  r := screening_v2.candidate_bucket_share(_bk.uid(1), a, 'col.two@dexity.com');
  insert into _bk.ctx values ('S2b', (r->'share'->>'id')::uuid);
  perform _bk.ok(jsonb_array_length(screening_v2.candidate_bucket_thread(_bk.uid(2), a, _bk.cid(3))->'messages') = 3, 're-shared: the history is back');
end $$;

-- ── 9. Notifications ─────────────────────────────────────────────────
do $$
declare a uuid := (select v from _bk.ctx where k = 'A'); r jsonb; r2 jsonb; n constant jsonb := '{"ok":false,"code":"not_found"}';
begin
  -- Clean counts: everything from the earlier sections is read.
  perform screening_v2.candidate_bucket_notifications_seen(_bk.uid(u), null, null, true) from generate_series(1, 8) u;
  -- Fresh bucket: owner 1, colleagues 2 and 6.
  a := (screening_v2.candidate_bucket_create(_bk.uid(1), 'Notify', null, array[_bk.cid(1), _bk.cid(2)], null)->'bucket'->>'id')::uuid;
  insert into _bk.ctx values ('N', a);
  perform screening_v2.candidate_bucket_share(_bk.uid(1), a, 'col.two@dexity.com');
  perform screening_v2.candidate_bucket_share(_bk.uid(1), a, 'col.six@interviewkickstart.com');
  r := screening_v2.candidate_bucket_notifications(_bk.uid(2));
  perform _bk.ok((r->>'unread')::int = 1 and r->'items'->0->>'kind' = 'shared' and r->'items'->0->>'bucket_name' = 'Notify'
             and r->'items'->0->>'actor_name' = 'Olive Owner' and (r->'items'->0->>'unread')::boolean, 'a share writes one notification: ' || r::text);
  -- Sharing again (unshare + share) leaves one unseen notification, not two.
  perform screening_v2.candidate_bucket_unshare(_bk.uid(1), a, (select s.id from screening_v2.candidate_bucket_shares s where s.bucket_id = a and s.email = 'col.six@interviewkickstart.com'));
  perform screening_v2.candidate_bucket_share(_bk.uid(1), a, 'col.six@interviewkickstart.com');
  perform _bk.ok((screening_v2.candidate_bucket_notifications(_bk.uid(6))->>'unread')::int = 1, 'one unseen share notification after a re-share');
  -- Opening the bucket sets it seen.
  perform screening_v2.candidate_bucket_open(_bk.uid(2), a, false, null);
  r := screening_v2.candidate_bucket_notifications(_bk.uid(2));
  perform _bk.ok((r->>'unread')::int = 0 and not (r->'items'->0->>'unread')::boolean, 'opening the bucket marks the share notification seen');
  -- Messages: 2 posts twice, 6 once, on candidate 1.
  perform screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(1), 'yes', 'secrettext two');
  perform screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(1), null, 'secrettext three');
  r := screening_v2.candidate_bucket_notifications(_bk.uid(1));
  perform _bk.ok((r->>'unread')::int = 2 and (select count(*) from jsonb_array_elements(r->'items') e where (e->>'unread')::boolean) = 1 and (r->'items'->0->>'count')::int = 2
             and r->'items'->0->>'kind' = 'message' and r->'items'->0->>'candidate_name' = 'Zed Candidate'
             and r->'items'->0->>'actor_name' = 'Cole Colleague', 'the owner gets one item with a count: ' || r::text);
  perform _bk.ok((screening_v2.candidate_bucket_notifications(_bk.uid(2))->>'unread')::int = 0, 'never for the author');
  perform _bk.ok((screening_v2.candidate_bucket_notifications(_bk.uid(6))->>'unread')::int = 1, 'a colleague who never wrote hears only of the share');
  -- 6 writes: the owner and 2 (an earlier participant) hear, 6 does not.
  perform screening_v2.candidate_bucket_post(_bk.uid(6), a, _bk.cid(1), 'maybe', null);
  perform _bk.ok((screening_v2.candidate_bucket_notifications(_bk.uid(2))->>'unread')::int = 1, 'an earlier participant hears');
  perform _bk.ok((screening_v2.candidate_bucket_notifications(_bk.uid(1))->>'unread')::int = 3, 'the owner hears again');
  perform _bk.ok((screening_v2.candidate_bucket_notifications(_bk.uid(6))->>'unread')::int = 1, 'not the author');
  -- The owner replies: both participants hear; the owner does not.
  perform screening_v2.candidate_bucket_post(_bk.uid(1), a, _bk.cid(1), null, 'owner says');
  perform _bk.ok((screening_v2.candidate_bucket_notifications(_bk.uid(2))->>'unread')::int = 2
             and (screening_v2.candidate_bucket_notifications(_bk.uid(6))->>'unread')::int = 2
             and (screening_v2.candidate_bucket_notifications(_bk.uid(1))->>'unread')::int = 3, 'the owner''s reply goes to both, not to the owner');
  -- Another candidate in the same bucket is its own item.
  perform screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(2), 'no', null);
  r := screening_v2.candidate_bucket_notifications(_bk.uid(1));
  perform _bk.ok((select count(*) from jsonb_array_elements(r->'items') e where (e->>'unread')::boolean) = 2 and (r->>'unread')::int = 4, 'one item per candidate: ' || r::text);
  -- Opening the thread sets that thread's notifications seen.
  perform screening_v2.candidate_bucket_thread(_bk.uid(1), a, _bk.cid(1));
  r := screening_v2.candidate_bucket_notifications(_bk.uid(1));
  perform _bk.ok((r->>'unread')::int = 1 and (select count(*) from jsonb_array_elements(r->'items') e where (e->>'unread')::boolean) = 1, 'reading the thread marks it seen');
  -- "Seen" by the endpoint: a bucket, then everything.
  r := screening_v2.candidate_bucket_notifications_seen(_bk.uid(2), a, _bk.cid(1), false);
  perform _bk.ok((r->>'unread')::int = 0 and (r->>'ok')::boolean, 'seen for a thread');
  r := screening_v2.candidate_bucket_notifications_seen(_bk.uid(6), null, null, true);
  perform _bk.ok((r->>'unread')::int = 0, 'seen all');
  -- Losing access hides at once; a candidate leaving the bucket hides its message items.
  perform screening_v2.candidate_bucket_post(_bk.uid(1), a, _bk.cid(1), null, 'again');
  perform _bk.ok((screening_v2.candidate_bucket_notifications(_bk.uid(6))->>'unread')::int = 1, 'unread before the unshare');
  perform screening_v2.candidate_bucket_unshare(_bk.uid(1), a, (select s.id from screening_v2.candidate_bucket_shares s where s.bucket_id = a and s.email = 'col.six@interviewkickstart.com'));
  r := screening_v2.candidate_bucket_notifications(_bk.uid(6));
  perform _bk.ok((r->>'unread')::int = 0 and jsonb_array_length(r->'items') = 0, 'losing access hides every item at once: ' || r::text);
  perform screening_v2.candidate_bucket_edit_members(_bk.uid(1), a, null, array[_bk.cid(1)], null);
  r := screening_v2.candidate_bucket_notifications(_bk.uid(2));
  perform _bk.ok(not exists (select 1 from jsonb_array_elements(r->'items') e where e->>'candidate_id' = _bk.cid(1)::text), 'a removed candidate hides its message items');
  -- An unconfirmed login has no notifications at all.
  perform _bk.ok(screening_v2.candidate_bucket_notifications(_bk.uid(4)) = '{"ok":true,"unread":0,"items":[]}', 'unconfirmed login: nothing');
end $$;

-- ── 9b. The owner's CURRENT email, the bell's order and its bounds ───────
do $$
declare b uuid; r jsonb; m uuid; i int;
begin
  -- The owner's email changes after the bucket was made: they still hear of a comment, and cannot share to themselves.
  b := (screening_v2.candidate_bucket_create(_bk.uid(1), 'Stale', null, array[_bk.cid(1)], null)->'bucket'->>'id')::uuid;
  perform screening_v2.candidate_bucket_share(_bk.uid(1), b, 'col.two@dexity.com');
  update auth.users set email = 'owner.renamed@interviewkickstart.com' where id = _bk.uid(1);
  perform screening_v2.candidate_bucket_post(_bk.uid(2), b, _bk.cid(1), 'yes', 'stale check');
  r := screening_v2.candidate_bucket_notifications(_bk.uid(1));
  perform _bk.ok((select count(*) from jsonb_array_elements(r->'items') e where e->>'bucket_name' = 'Stale' and (e->>'unread')::boolean) = 1,
                 'the owner hears after changing their email: ' || r::text);
  perform _bk.ok(screening_v2.candidate_bucket_share(_bk.uid(1), b, 'owner.renamed@interviewkickstart.com')->>'code' = 'cannot_share_with_self', 'cannot share to the current own email');
  perform screening_v2.candidate_bucket_post(_bk.uid(1), b, _bk.cid(1), null, 'owner answers');
  perform _bk.ok((select count(*) from screening_v2.candidate_bucket_notifications n where n.recipient_email = 'col.two@dexity.com' and n.bucket_id = b and n.kind = 'message' and n.seen_at is null) = 1,
                 'the colleague hears the owner''s answer');
  update auth.users set email = 'owner.one@interviewkickstart.com' where id = _bk.uid(1);

  -- Order: an older unread item comes before many newer read ones, and the list is cut at 30.
  b := (screening_v2.candidate_bucket_create(_bk.uid(3), 'Order', null, array[_bk.cid(1)], null)->'bucket'->>'id')::uuid;
  perform screening_v2.candidate_bucket_share(_bk.uid(3), b, 'col.two@dexity.com');
  perform screening_v2.candidate_bucket_post(_bk.uid(2), b, _bk.cid(1), 'yes', 'order check');
  m := (select g.id from screening_v2.candidate_bucket_messages g where g.bucket_id = b limit 1);
  insert into screening_v2.candidate_bucket_notifications (recipient_email, kind, bucket_id, candidate_id, message_id, actor_id, actor_name, created_at, seen_at)
    select 'admin.three@interviewkickstart.com', 'message', b, _bk.cid(1), m, _bk.uid(2), 'Cole', clock_timestamp() + (n || ' seconds')::interval, now()
      from generate_series(1, 35) n;
  r := screening_v2.candidate_bucket_notifications(_bk.uid(3));
  perform _bk.ok(jsonb_array_length(r->'items') = 30 and (r->'items'->0->>'unread')::boolean and (r->>'unread')::int = 1
             and (select count(*) from jsonb_array_elements(r->'items') e where (e->>'unread')::boolean) = 1,
                 'unread first, then newest; cut at 30: ' || jsonb_array_length(r->'items') || ' ' || (r->'items'->0)::text);
  -- Bounds: only the newest 60 read rows are considered; rows the person cannot see do not hide the visible ones.
  insert into screening_v2.candidate_bucket_notifications (recipient_email, kind, bucket_id, candidate_id, message_id, actor_id, actor_name, created_at, seen_at)
    select 'admin.three@interviewkickstart.com', 'message', b, _bk.cid(1), m, _bk.uid(2), 'Cole', clock_timestamp() - (n || ' hours')::interval, now()
      from generate_series(1, 100) n;
  insert into screening_v2.candidate_bucket_notifications (recipient_email, kind, bucket_id, candidate_id, message_id, actor_id, actor_name, created_at)
    select 'admin.three@interviewkickstart.com', 'message', (select v from _bk.ctx where k = 'A'), _bk.cid(3),
           (select g.id from screening_v2.candidate_bucket_messages g where g.bucket_id = (select v from _bk.ctx where k = 'A') limit 1),
           _bk.uid(2), 'Cole', clock_timestamp() + interval '1 hour'
      from generate_series(1, 120) n;   -- unread rows on a bucket this login cannot open
  r := screening_v2.candidate_bucket_notifications(_bk.uid(3));
  perform _bk.ok((r->>'unread')::int = 1 and jsonb_array_length(r->'items') = 30 and (r->'items'->0->>'unread')::boolean
             and r->'items'->0->>'bucket_name' = 'Order', 'rows of a bucket without access are never shown or counted: ' || r::text);
  -- The count is capped at 99.
  insert into screening_v2.candidate_bucket_notifications (recipient_email, kind, bucket_id, candidate_id, message_id, actor_id, actor_name, created_at)
    select 'admin.three@interviewkickstart.com', 'message', b, _bk.cid(1), m, _bk.uid(2), 'Cole', clock_timestamp() + (n || ' minutes')::interval
      from generate_series(1, 150) n;
  perform _bk.ok(screening_v2.candidate_bucket_unread_count(_bk.uid(3), 'admin.three@interviewkickstart.com') = 99, 'unread is capped at 99');
  perform screening_v2.candidate_bucket_notifications_seen(_bk.uid(3), null, null, true);
  delete from screening_v2.candidate_bucket_notifications where recipient_email = 'admin.three@interviewkickstart.com';
end $$;

-- ── 10. Rows and answers carry no phone or email; blocked decisions are hidden ─
do $$
declare a uuid := (select v from _bk.ctx where k = 'A'); r jsonb; e jsonb; txt text; m jsonb; o jsonb;
begin
  perform screening_v2.candidate_bucket_edit_members(_bk.uid(1), a, array[_bk.cid(1), _bk.cid(4), _bk.cid(5)], null, null);
  r := screening_v2.candidate_bucket_open(_bk.uid(1), a, true, null);
  select x into e from jsonb_array_elements(r->'rows') x where x->>'candidate_id' = _bk.cid(1)::text;
  perform _bk.ok((select array_agg(k order by k) from jsonb_object_keys(e) k) =
                 (select array_agg(k order by k) from unnest(array['added_at', 'can_open', 'candidate_id', 'created_at', 'experience_years', 'group',
                    'group_sub', 'lead_lane', 'marks', 'message_count', 'name', 'pending', 'recommendation', 'role_title', 'score', 'status']) k),
                 'the row has exactly the contract fields: ' || e::text);
  perform _bk.ok(e->>'status' = 'staff_key' and e->>'recommendation' = 'advance' and (e->>'score')::numeric = 80 and (e->>'pending')::boolean = false, 'staff row');
  perform _bk.ok((select x->>'status' from jsonb_array_elements(screening_v2.candidate_bucket_open(_bk.uid(1), a, false, null)->'rows') x
                   where x->>'candidate_id' = _bk.cid(1)::text) = 'viewer_key', 'the viewer variant for a viewer');
  perform _bk.ok((select x->'recommendation' from jsonb_array_elements(r->'rows') x where x->>'candidate_id' = _bk.cid(4)::text) = 'null'::jsonb
             and (select x->'score' from jsonb_array_elements(r->'rows') x where x->>'candidate_id' = _bk.cid(4)::text) = 'null'::jsonb, 'decision-blocked candidate: no verdict');
  perform _bk.ok((select (x->>'pending')::boolean from jsonb_array_elements(r->'rows') x where x->>'candidate_id' = _bk.cid(5)::text), 'no facts row = pending');
  perform _bk.ok((select (x->>'can_open')::boolean from jsonb_array_elements(screening_v2.candidate_bucket_open(_bk.uid(1), a, true, _bk.uid(7))->'rows') x
                   where x->>'candidate_id' = _bk.cid(1)::text) = false, 'an interviewer cannot open a candidate they do not own');
  -- An interviewer's view: a candidate that is not theirs shows only the name and role (plus the bucket's own marks and
  -- count); their own candidate shows everything.
  perform screening_v2.candidate_bucket_edit_members(_bk.uid(1), a, array[_bk.cid(2)], null, null);
  perform screening_v2.candidate_bucket_post(_bk.uid(1), a, _bk.cid(1), 'yes', null);
  r := screening_v2.candidate_bucket_open(_bk.uid(1), a, true, _bk.uid(7));
  select x into m from jsonb_array_elements(r->'rows') x where x->>'candidate_id' = _bk.cid(1)::text;
  select x into o from jsonb_array_elements(r->'rows') x where x->>'candidate_id' = _bk.cid(2)::text;
  perform _bk.ok(m->>'can_open' = 'false' and m->>'name' = 'Zed Candidate'
             and m->'recommendation' = 'null'::jsonb and m->'score' = 'null'::jsonb and m->'status' = 'null'::jsonb
             and m->'group' = 'null'::jsonb and m->'group_sub' = 'null'::jsonb and m->'experience_years' = 'null'::jsonb
             and m->'lead_lane' = 'null'::jsonb, 'a candidate that is not theirs: facts are null: ' || m::text);
  perform _bk.ok(jsonb_array_length(m->'marks') = 1 and (m->>'message_count')::int = 1 and m ? 'role_title' and m ? 'created_at',
                 'the bucket''s own marks and count stay on a masked row: ' || m::text);
  perform _bk.ok(o->>'can_open' = 'true' and o->>'recommendation' = 'advance' and (o->>'score')::numeric = 80
             and o->>'status' = 'staff_key' and (o->>'experience_years')::numeric = 4, 'their own candidate shows everything: ' || o::text);
  perform _bk.ok((select count(*) from jsonb_array_elements(r->'rows') x where x->>'can_open' = 'false' and x->'score' <> 'null'::jsonb) = 0, 'no masked row carries a score');
  txt := r::text || screening_v2.candidate_bucket_list(_bk.uid(1))::text || screening_v2.candidate_bucket_for_candidate(_bk.uid(1), _bk.cid(1), null)::text
      || screening_v2.candidate_bucket_thread(_bk.uid(1), a, _bk.cid(1))::text || screening_v2.candidate_bucket_notifications(_bk.uid(1))::text;
  perform _bk.ok(txt !~ 'cand[0-9]@example' and txt !~ '\+1555000', 'no candidate email or phone in any answer');
end $$;

-- ── 11. The candidate page read ───────────────────────────────────────
do $$
declare r jsonb;
begin
  r := screening_v2.candidate_bucket_for_candidate(_bk.uid(1), _bk.cid(3), null);
  perform _bk.ok((r->>'ok')::boolean and jsonb_array_length(r->'mine') >= 3
             and (select (e->>'in')::boolean from jsonb_array_elements(r->'mine') e where e->>'name' = 'Strong')
             and not exists (select 1 from jsonb_array_elements(r->'mine') e where e->>'name' = 'Notify' and (e->>'in')::boolean), 'for_candidate mine: ' || r::text);
  perform _bk.ok(exists (select 1 from jsonb_array_elements(r->'visible') e where e->>'name' = 'Strong' and (e->>'mine')::boolean and (e->>'messages')::int = 3), 'for_candidate visible');
  r := screening_v2.candidate_bucket_for_candidate(_bk.uid(2), _bk.cid(3), null);
  perform _bk.ok(jsonb_array_length(r->'mine') = 0 and exists (select 1 from jsonb_array_elements(r->'visible') e where e->>'name' = 'Strong' and not (e->>'mine')::boolean),
                 'a colleague sees the shared bucket, owns none: ' || r::text);
  perform _bk.ok(not exists (select 1 from jsonb_array_elements(screening_v2.candidate_bucket_for_candidate(_bk.uid(3), _bk.cid(3), null)->'visible') e where e->>'name' = 'Strong'),
                 'another admin sees no private bucket');
  perform _bk.ok(screening_v2.candidate_bucket_for_candidate(_bk.uid(1), gen_random_uuid(), null)->>'code' = 'not_found', 'no such candidate');
  perform _bk.ok(screening_v2.candidate_bucket_for_candidate(_bk.uid(7), _bk.cid(1), _bk.uid(7))->>'code' = 'not_found', 'an interviewer: not their candidate');
end $$;

-- ── 12. Audit: one row per change, ids and counts only ────────────────
do $$
declare txt text;
begin
  perform _bk.ok((select count(*) from screening_v2.audit_events where target_type = 'candidate_bucket' and action = 'resource_create') >= 8, 'create and post rows');
  perform _bk.ok(exists (select 1 from screening_v2.audit_events where target_type = 'candidate_bucket' and action = 'resource_delete'), 'archive row');
  perform _bk.ok(exists (select 1 from screening_v2.audit_events where target_type = 'candidate_bucket' and action = 'resource_update' and metadata->>'op' = 'share'), 'share row');
  perform _bk.ok(not exists (select 1 from screening_v2.audit_events where target_type = 'candidate_bucket' and action = 'resource_read'), 'a read writes no audit row');
  select string_agg(a::text, ' ') into txt from screening_v2.audit_events a where target_type = 'candidate_bucket';
  perform _bk.ok(txt !~* 'secrettext|owner says|Zed|Two Cand|Three Cand|@dexity|@interviewkickstart|Olive|Cole|Strong|Notify', 'no name, email or comment in any audit row');
  perform _bk.ok(not exists (select 1 from screening_v2.candidate_bucket_notifications n where to_jsonb(n)::text ~* 'secrettext|owner says'), 'no comment text in a notification');
end $$;

-- ── 13. Erasing a candidate removes memberships, messages and notifications ─
do $$
declare a uuid := (select v from _bk.ctx where k = 'N');
begin
  perform screening_v2.candidate_bucket_edit_members(_bk.uid(1), a, array[_bk.cid(5)], null, null);
  perform screening_v2.candidate_bucket_post(_bk.uid(2), a, _bk.cid(5), 'yes', 'gone soon');
  perform screening_v2.candidate_bucket_share(_bk.uid(1), a, 'col.six@interviewkickstart.com');
  perform _bk.ok((select count(*) from screening_v2.candidate_bucket_notifications where candidate_id = _bk.cid(5)) >= 1, 'a notification exists');
  delete from screening_v2.candidates where id = _bk.cid(5);
  perform _bk.ok(not exists (select 1 from screening_v2.candidate_bucket_members where candidate_id = _bk.cid(5))
             and not exists (select 1 from screening_v2.candidate_bucket_messages where candidate_id = _bk.cid(5))
             and not exists (select 1 from screening_v2.candidate_bucket_notifications where candidate_id = _bk.cid(5)), 'erasure cascades');
end $$;

drop schema _bk cascade;
rollback;
