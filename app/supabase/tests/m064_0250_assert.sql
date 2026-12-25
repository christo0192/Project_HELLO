-- =====================================================================
-- 0250 assertions (M064 stage 1): caller lines, attempt columns, dial-rule knobs, call-back log,
-- the pool read and the dial stamp. Run against the complete migration chain, in ONE transaction
-- that is rolled back. A failed check raises 'm064_0250: <check>: ...'.
--
--   S1  catalog: the three tables, RLS on, no privilege for anon / authenticated on the four tables
--       (phone_call_attempts included), service_role exactly the listed table privileges, no
--       phone-number-shaped column on any phone_* table (the patterns policy_tests.sql's 0042 block
--       forbids), one foreign key per new reference after a second run, every constraint validated,
--       every function security definer with search_path as its only SET clause, service_role only,
--       no function body reads the clock.
--   S2  every CHECK of 0250 rejects one bad row (by its own name) and accepts a good one; the unique
--       number digest; the partial unique index on active trunks (AC-A11, AC-S1).
--   S3  phone_dial_rules: one row with the defaults; reject_limit 1 and 3 fail, 0 and 2 pass; the knob
--       functions return the column values and their defaults when the row is missing.
--   S4  list_phone_caller_lines: active rows only, ordered by id.
--   S5  stamp_phone_attempt_dial (AC-A9): stamped / fenced / invalid; the line only when active; no
--       other column touched.
--   S6  requested_by (AC-A10): callback, wa_tap, the ttl edge, a counted attempt in between, an
--       infra deferral in between, precedence, another cycle's stamp.
-- No phone number appears here: digests are built from fixed words.
-- =====================================================================
\set ON_ERROR_STOP on

begin;

create schema if not exists _m064;

-- Runs p_sql and always undoes it. Answers 'ok' when the statement succeeded, else the name of the
-- constraint that refused it ('not_null:<column>' for a NOT NULL refusal).
create function _m064.probe(p_sql text)
returns text language plpgsql as $$
declare
  v_c   text;
  v_col text;
begin
  begin
    execute p_sql;
    raise exception using errcode = 'P0001', message = 'm064_probe_ok';
  exception
    when not_null_violation then
      get stacked diagnostics v_col = column_name;
      return 'not_null:' || coalesce(v_col, '?');
    when check_violation or unique_violation or foreign_key_violation then
      get stacked diagnostics v_c = constraint_name;
      return coalesce(nullif(v_c, ''), sqlstate);
    when raise_exception then
      if sqlerrm = 'm064_probe_ok' then
        return 'ok';
      end if;
      raise;
  end;
end;
$$;

create function _m064.expect(p_check text, p_sql text, p_want text)
returns void language plpgsql as $$
declare v_got text;
begin
  v_got := _m064.probe(p_sql);
  if v_got is distinct from p_want then
    raise exception 'm064_0250: %: expected %, got %', p_check, p_want, v_got;
  end if;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S1. Catalog.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  v_t   text;
  v_bad text := '';
begin
  foreach v_t in array array['phone_caller_lines', 'phone_dial_rules', 'phone_inbound_calls'] loop
    if to_regclass('screening_v2.' || v_t) is null then
      raise exception 'm064_0250: S1 table %: missing', v_t;
    end if;
    if not (select c.relrowsecurity from pg_class c where c.oid = ('screening_v2.' || v_t)::regclass) then
      raise exception 'm064_0250: S1 table %: RLS is not enabled', v_t;
    end if;
  end loop;

  -- anon and authenticated: no privilege of any kind on the four tables 0250 creates or extends.
  foreach v_t in array array['phone_caller_lines', 'phone_dial_rules', 'phone_inbound_calls', 'phone_call_attempts'] loop
    if has_table_privilege('anon', 'screening_v2.' || v_t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       or has_table_privilege('authenticated', 'screening_v2.' || v_t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') then
      v_bad := v_bad || v_t || ' ';
    end if;
  end loop;
  if v_bad <> '' then
    raise exception 'm064_0250: S1 grants: anon or authenticated has a privilege on: %', v_bad;
  end if;

  -- service_role: exactly the listed privileges (0001's default ALL revoked).
  if not (has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'SELECT')
          and has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'INSERT')
          and has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'UPDATE'))
     or has_table_privilege('service_role', 'screening_v2.phone_caller_lines', 'DELETE,TRUNCATE,REFERENCES,TRIGGER') then
    raise exception 'm064_0250: S1 grants: service_role on phone_caller_lines is not exactly select, insert, update';
  end if;
  if not (has_table_privilege('service_role', 'screening_v2.phone_dial_rules', 'SELECT')
          and has_table_privilege('service_role', 'screening_v2.phone_dial_rules', 'UPDATE'))
     or has_table_privilege('service_role', 'screening_v2.phone_dial_rules', 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER') then
    raise exception 'm064_0250: S1 grants: service_role on phone_dial_rules is not exactly select, update';
  end if;
  if not (has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'SELECT')
          and has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'INSERT')
          and has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'UPDATE'))
     or has_table_privilege('service_role', 'screening_v2.phone_inbound_calls', 'DELETE,TRUNCATE,REFERENCES,TRIGGER') then
    raise exception 'm064_0250: S1 grants: service_role on phone_inbound_calls is not exactly select, insert, update';
  end if;
end;
$$;

-- The phone model stores no phone number: the same patterns as policy_tests.sql's 0042 block
-- ("no phone_* table carries a raw phone or E.164 column"), over every phone_* table, the three new
-- ones and the four new attempt columns included.
do $$
declare v_cols text;
begin
  select string_agg(c.relname || '.' || a.attname, ', ') into v_cols
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'screening_v2'
     and c.relkind = 'r'
     and c.relname like 'phone\_%'
     and a.attnum > 0
     and not a.attisdropped
     and (a.attname in ('phone_e164','phone_raw','msisdn','e164','number',
                        'phone','phone_number','dial_number','to_number','from_number')
          or a.attname like '%e164%');
  if v_cols is not null then
    raise exception 'm064_0250: S1 no phone column: phone-number-shaped column(s): %', v_cols;
  end if;
  -- caller_valid is in the scanned population and is not caught by those patterns.
  if not exists (select 1 from pg_attribute a
                  where a.attrelid = 'screening_v2.phone_inbound_calls'::regclass
                    and a.attname = 'caller_valid' and a.attnum > 0 and not a.attisdropped
                    and not (a.attname in ('phone_e164','phone_raw','msisdn','e164','number',
                                           'phone','phone_number','dial_number','to_number','from_number')
                             or a.attname like '%e164%')) then
    raise exception 'm064_0250: S1 no phone column: caller_valid missing or caught by the phone-shaped patterns';
  end if;
  -- The same block's RLS and grant checks, over every phone_* table.
  select string_agg(c.relname, ', ') into v_cols
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'screening_v2' and c.relkind = 'r' and c.relname like 'phone\_%'
     and (not c.relrowsecurity
          or has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
          or has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE'));
  if v_cols is not null then
    raise exception 'm064_0250: S1 phone tables: RLS off or anon/authenticated privilege on: %', v_cols;
  end if;
end;
$$;

-- Columns: names, types, nullability.
do $$
declare v_n integer;
begin
  select count(*) into v_n
    from information_schema.columns
   where table_schema = 'screening_v2' and table_name = 'phone_call_attempts' and is_nullable = 'YES'
     and column_default is null
     and ((column_name = 'caller_line_id'  and data_type = 'uuid')
       or (column_name = 'dial_started_at' and data_type = 'timestamp with time zone')
       or (column_name = 'requested_by'    and data_type = 'text')
       or (column_name = 'rejection'       and data_type = 'text'));
  if v_n <> 4 then
    raise exception 'm064_0250: S1 attempt columns: % of 4 present as nullable, no default, right type', v_n;
  end if;
  -- phone_inbound_calls.caller_valid: a boolean flag, not null, default false.
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'screening_v2' and table_name = 'phone_inbound_calls'
                    and column_name = 'caller_valid' and data_type = 'boolean' and is_nullable = 'NO'
                    and column_default = 'false') then
    raise exception 'm064_0250: S1 caller_valid: not present as boolean not null default false';
  end if;
end;
$$;

-- A second run adds no second foreign key; every constraint is validated; the indexes exist.
do $$
declare v_n integer;
begin
  select count(*) into v_n from pg_constraint
   where conrelid = 'screening_v2.phone_call_attempts'::regclass and contype = 'f'
     and confrelid = 'screening_v2.phone_caller_lines'::regclass;
  if v_n <> 1 then
    raise exception 'm064_0250: S1 fk: % foreign keys phone_call_attempts -> phone_caller_lines (want 1)', v_n;
  end if;
  select count(*) into v_n from pg_constraint
   where conrelid = 'screening_v2.phone_inbound_calls'::regclass and contype = 'f';
  if v_n <> 1 then
    raise exception 'm064_0250: S1 fk: % foreign keys on phone_inbound_calls (want 1: caller_line_id)', v_n;
  end if;
  select count(*) into v_n from pg_constraint
   where conname in ('chk_phone_attempts_requested_by', 'chk_phone_attempts_rejection')
     and conrelid = 'screening_v2.phone_call_attempts'::regclass and convalidated;
  if v_n <> 2 then
    raise exception 'm064_0250: S1 attempt checks: % of 2 present and validated', v_n;
  end if;
  select count(*) into v_n from pg_constraint c
   where c.conrelid in ('screening_v2.phone_caller_lines'::regclass, 'screening_v2.phone_dial_rules'::regclass,
                        'screening_v2.phone_inbound_calls'::regclass, 'screening_v2.phone_call_attempts'::regclass)
     and not c.convalidated;
  if v_n <> 0 then
    raise exception 'm064_0250: S1 constraints: % not validated', v_n;
  end if;
  select count(*) into v_n from pg_indexes
   where schemaname = 'screening_v2'
     and indexname in ('uq_phone_caller_lines_active_trunk', 'idx_phone_attempts_rejection',
                       'idx_phone_inbound_created', 'idx_phone_inbound_caller', 'idx_phone_inbound_stamp');
  if v_n <> 5 then
    raise exception 'm064_0250: S1 indexes: % of 5 present', v_n;
  end if;
  if not exists (select 1 from pg_indexes where schemaname = 'screening_v2'
                  and indexname = 'uq_phone_caller_lines_active_trunk'
                  and indexdef like 'CREATE UNIQUE INDEX%' and indexdef like '%WHERE (state = ''active''::text)%') then
    raise exception 'm064_0250: S1 indexes: uq_phone_caller_lines_active_trunk is not unique on active rows only';
  end if;
end;
$$;

-- Functions: signatures, security definer, search_path the only SET clause, volatility, service_role
-- only, no clock read.
do $$
declare
  r      record;
  v_seen integer := 0;
begin
  for r in
    select p.oid, p.proname, p.prosecdef, p.proconfig, p.provolatile, p.prosrc,
           pg_get_function_identity_arguments(p.oid) as args, pg_get_function_result(p.oid) as res
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'screening_v2'
       and p.proname in ('phone_retry_slot_on', 'phone_max_rejections_per_cycle', 'phone_reject_ring_seconds',
                         'phone_reject_talk_seconds', 'phone_callback_ttl_minutes', 'list_phone_caller_lines',
                         'stamp_phone_attempt_dial')
  loop
    v_seen := v_seen + 1;
    if not r.prosecdef then
      raise exception 'm064_0250: S1 fn %: not security definer', r.proname;
    end if;
    if r.proconfig is null or array_length(r.proconfig, 1) <> 1
       or r.proconfig[1] <> 'search_path=pg_catalog, screening_v2' then
      raise exception 'm064_0250: S1 fn %: SET clauses %, want only search_path=pg_catalog, screening_v2',
        r.proname, r.proconfig;
    end if;
    if has_function_privilege('anon', r.oid, 'EXECUTE') or has_function_privilege('authenticated', r.oid, 'EXECUTE')
       or not has_function_privilege('service_role', r.oid, 'EXECUTE') then
      raise exception 'm064_0250: S1 fn %: execute is not service_role only', r.proname;
    end if;
    if exists (select 1 from aclexplode(coalesce((select proacl from pg_proc where oid = r.oid), acldefault('f', 0::oid))) x
                where x.grantee = 0 and x.privilege_type = 'EXECUTE') then
      raise exception 'm064_0250: S1 fn %: PUBLIC can execute', r.proname;
    end if;
    if r.prosrc ~* '(now\s*\(|clock_timestamp|current_timestamp|statement_timestamp|transaction_timestamp|localtimestamp|current_date)' then
      raise exception 'm064_0250: S1 fn %: the body reads the clock', r.proname;
    end if;
    -- The policy suite's rule for phone_ functions, in its exact form, over the WHOLE body (comments
    -- included, so stricter than the suite, which strips comments).
    if r.prosrc ~* '\mnow\s*\(' or r.prosrc ~* '\mcurrent_timestamp\M'
       or r.prosrc ~* '\mclock_timestamp\s*\(' or r.prosrc ~* '\mstatement_timestamp\s*\(' then
      raise exception 'm064_0250: S1 fn %: policy rule reads_clock', r.proname;
    end if;
    if r.prosrc ~* 'when\s+others' then
      raise exception 'm064_0250: S1 fn %: policy rule when_others', r.proname;
    end if;
    if r.proname = 'phone_callback_ttl_minutes' and r.provolatile <> 'i' then
      raise exception 'm064_0250: S1 fn phone_callback_ttl_minutes: not immutable';
    end if;
    if r.proname in ('phone_retry_slot_on', 'phone_max_rejections_per_cycle', 'phone_reject_ring_seconds',
                     'phone_reject_talk_seconds', 'list_phone_caller_lines') and r.provolatile <> 's' then
      raise exception 'm064_0250: S1 fn %: not stable', r.proname;
    end if;
    if r.proname = 'list_phone_caller_lines'
       and (r.args <> '' or r.res <> 'TABLE(id uuid, livekit_trunk_id text, number_sha256 text)') then
      raise exception 'm064_0250: S1 fn list_phone_caller_lines: signature (%) -> %', r.args, r.res;
    end if;
    if r.proname = 'stamp_phone_attempt_dial'
       and (r.args <> 'p_attempt_id uuid, p_lease_token uuid, p_line_id uuid, p_now timestamp with time zone'
            or r.res <> 'text') then
      raise exception 'm064_0250: S1 fn stamp_phone_attempt_dial: signature (%) -> %', r.args, r.res;
    end if;
  end loop;
  if v_seen <> 7 then
    raise exception 'm064_0250: S1 fn: % of 7 functions found (one declaration each)', v_seen;
  end if;
  if (select pg_get_function_result(p.oid) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'screening_v2' and p.proname = 'phone_retry_slot_on') <> 'boolean' then
    raise exception 'm064_0250: S1 fn phone_retry_slot_on: does not return boolean';
  end if;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S2. CHECKs, the unique digest and the partial unique index.
-- ═════════════════════════════════════════════════════════════════════
-- phone_caller_lines
do $$
declare
  v_ins text := 'insert into screening_v2.phone_caller_lines '
             || '(label, number_sha256, livekit_trunk_id, state, rented_on, retired_at, released_at) values ';
begin
  perform _m064.expect('S2 line good active',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'active', date '2026-12-25', null, null)$v$, 'ok');
  perform _m064.expect('S2 line label 3 digits (762)',
    v_ins || $v$('762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'active', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_label');
  perform _m064.expect('S2 line label not digits',
    v_ins || $v$('07a2', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'active', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_label');
  perform _m064.expect('S2 line digest not hex',
    v_ins || $v$('0762', repeat('g', 64), 'ST_m064a', 'active', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_sha');
  perform _m064.expect('S2 line digest upper case',
    v_ins || $v$('0762', upper(md5('m064-line-a') || md5('m064-line-a')), 'ST_m064a', 'active', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_sha');
  perform _m064.expect('S2 line digest 63 chars',
    v_ins || $v$('0762', left(md5('m064-line-a') || md5('m064-line-a'), 63), 'ST_m064a', 'active', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_sha');
  perform _m064.expect('S2 line trunk with a space',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'bad id', 'active', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_trunk');
  perform _m064.expect('S2 line trunk empty',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), '', 'active', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_trunk');
  perform _m064.expect('S2 line trunk 129 chars',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), repeat('T', 129), 'active', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_trunk');
  perform _m064.expect('S2 line trunk 128 chars',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), repeat('T', 128), 'active', date '2026-12-25', null, null)$v$,
    'ok');
  perform _m064.expect('S2 line active with retired_at',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'active', date '2026-12-25', now(), null)$v$,
    'chk_phone_caller_lines_state');
  perform _m064.expect('S2 line active with released_at',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'active', date '2026-12-25', null, now())$v$,
    'chk_phone_caller_lines_state');
  perform _m064.expect('S2 line retired with null retired_at',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'retired', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_state');
  perform _m064.expect('S2 line retired with released_at',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'retired', date '2026-12-25', now(), now())$v$,
    'chk_phone_caller_lines_state');
  perform _m064.expect('S2 line good retired',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'retired', date '2026-12-25', now(), null)$v$,
    'ok');
  perform _m064.expect('S2 line released with null released_at',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'released', date '2026-12-25', now(), null)$v$,
    'chk_phone_caller_lines_state');
  perform _m064.expect('S2 line released with null retired_at',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'released', date '2026-12-25', null, now())$v$,
    'chk_phone_caller_lines_state');
  perform _m064.expect('S2 line good released',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'released', date '2026-12-25', now(), now())$v$,
    'ok');
  perform _m064.expect('S2 line unknown state',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'paused', date '2026-12-25', null, null)$v$,
    'chk_phone_caller_lines_state');
  perform _m064.expect('S2 line rented_on required',
    v_ins || $v$('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', 'active', null, null, null)$v$,
    'not_null:rented_on');
  -- Defaults: state active, created/updated now.
  perform _m064.expect('S2 line default state active',
    $v$insert into screening_v2.phone_caller_lines (label, number_sha256, livekit_trunk_id, rented_on)
       values ('0762', md5('m064-line-a') || md5('m064-line-a'), 'ST_m064a', date '2026-12-25')$v$, 'ok');
end;
$$;

-- Unique digest; the partial unique index on ACTIVE trunks (AC-A11).
do $$
declare
  v_ins text := 'insert into screening_v2.phone_caller_lines '
             || '(label, number_sha256, livekit_trunk_id, state, rented_on, retired_at) values ';
begin
  execute v_ins || $v$('1111', md5('m064-u1') || md5('m064-u1'), 'ST_m064shared', 'active', date '2026-12-25', null)$v$;
  perform _m064.expect('S2 line same digest twice',
    v_ins || $v$('2222', md5('m064-u1') || md5('m064-u1'), 'ST_m064other', 'retired', date '2026-12-25', now())$v$,
    'uq_phone_caller_lines_number');
  perform _m064.expect('S2 two ACTIVE lines on one trunk',
    v_ins || $v$('2222', md5('m064-u2') || md5('m064-u2'), 'ST_m064shared', 'active', date '2026-12-25', null)$v$,
    'uq_phone_caller_lines_active_trunk');
  perform _m064.expect('S2 active + retired share a trunk',
    v_ins || $v$('2222', md5('m064-u2') || md5('m064-u2'), 'ST_m064shared', 'retired', date '2026-12-25', now())$v$,
    'ok');
  -- Two retired rows on the same trunk as the active one.
  execute v_ins || $v$('3333', md5('m064-u3') || md5('m064-u3'), 'ST_m064shared', 'retired', date '2026-11-25', now())$v$;
  perform _m064.expect('S2 a second retired row shares the trunk too',
    v_ins || $v$('4444', md5('m064-u4') || md5('m064-u4'), 'ST_m064shared', 'retired', date '2026-10-25', now())$v$,
    'ok');
  -- The label is not unique.
  perform _m064.expect('S2 label not unique',
    v_ins || $v$('1111', md5('m064-u5') || md5('m064-u5'), 'ST_m064five', 'active', date '2026-12-25', null)$v$,
    'ok');
  -- Re-activating a retired row onto the active trunk fails.
  perform _m064.expect('S2 re-activate a retired row onto the active trunk',
    $v$update screening_v2.phone_caller_lines set state = 'active', retired_at = null
        where number_sha256 = md5('m064-u3') || md5('m064-u3')$v$,
    'uq_phone_caller_lines_active_trunk');
  delete from screening_v2.phone_caller_lines where label in ('1111', '3333');
end;
$$;

-- phone_call_attempts: the two new CHECKs and the foreign key.
do $$
declare
  v_owner uuid := md5('m064_0250:owner')::uuid;
  v_role  uuid := md5('m064_0250:role')::uuid;
  v_cand  uuid := md5('m064_0250:cand')::uuid;
  v_map   uuid := md5('m064_0250:map')::uuid;
begin
  insert into auth.users (id, email) values (v_owner, 'm064-0250-owner@example.invalid');
  insert into screening_v2.roles (id, title, jd, owner_id) values (v_role, 'M064 0250 fixture', 'fixture', v_owner);
  insert into screening_v2.candidates (id, role_id, name, owner_id, status)
  values (v_cand, v_role, 'M064 fixture', v_owner, 'screened');
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, ai_screening_stage_id, ta_screening_stage_id, status, delivery_mode,
     screening_mode)
  values (v_map, 'm064-0250-job', v_role, v_owner, 'm064-0250-stage-christy', 'm064-0250-stage-ta', 'paused', 'manual',
          'phone_primary');
end;
$$;

-- A fresh application link and engagement (state dialing) per tag.
create function _m064.eng(p_tag text)
returns uuid language plpgsql as $$
declare
  v_link uuid := md5('m064_0250:link:' || p_tag)::uuid;
  v_eng  uuid := md5('m064_0250:eng:' || p_tag)::uuid;
begin
  insert into screening_v2.ashby_application_links
    (id, external_application_id, external_job_id, external_stage_id, job_mapping_id, candidate_id)
  values (v_link, 'm064-0250-app-' || p_tag, 'm064-0250-job', 'm064-0250-stage-christy',
          md5('m064_0250:map')::uuid, md5('m064_0250:cand')::uuid);
  insert into screening_v2.phone_engagements (id, application_link_id, candidate_id, role_id, state)
  values (v_eng, v_link, md5('m064_0250:cand')::uuid, md5('m064_0250:role')::uuid, 'dialing');
  return v_eng;
end;
$$;

-- One attempt. p_token / p_expires give it a lease.
create function _m064.att(p_eng uuid, p_seq integer, p_kind text, p_state text, p_created timestamptz,
                          p_token uuid default null, p_expires timestamptz default null,
                          p_abandon text default null)
returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into screening_v2.phone_call_attempts
    (engagement_id, attempt_seq, epoch, kind, state, ist_date, prior_engagement_state,
     lease_token, lease_owner, lease_expires_at, admitted_at, ended_at, abandon_reason, created_at)
  values (p_eng, p_seq, 0, p_kind, p_state, screening_v2.phone_ist_date(p_created), 'eligible',
          p_token, case when p_token is not null then 'm064-0250' end, p_expires, p_created,
          case when p_state in ('ended', 'abandoned') then p_created + interval '30 seconds' end,
          p_abandon, p_created)
  returning id into v;
  return v;
end;
$$;

do $$
declare
  v_eng uuid := _m064.eng('checks');
  v_att uuid;
  v_upd text;
begin
  v_att := _m064.att(v_eng, 1, 'initial', 'ended', '2026-12-20T05:00:00Z');
  v_upd := format('update screening_v2.phone_call_attempts set %%s where id = %L', v_att);
  perform _m064.expect('S2 attempt requested_by other', format(v_upd, $v$requested_by = 'staff'$v$), 'chk_phone_attempts_requested_by');
  perform _m064.expect('S2 attempt requested_by empty', format(v_upd, $v$requested_by = ''$v$), 'chk_phone_attempts_requested_by');
  perform _m064.expect('S2 attempt requested_by callback', format(v_upd, $v$requested_by = 'callback'$v$), 'ok');
  perform _m064.expect('S2 attempt requested_by wa_tap', format(v_upd, $v$requested_by = 'wa_tap'$v$), 'ok');
  perform _m064.expect('S2 attempt rejection busy', format(v_upd, $v$rejection = 'busy'$v$), 'chk_phone_attempts_rejection');
  perform _m064.expect('S2 attempt rejection declined', format(v_upd, $v$rejection = 'declined'$v$), 'ok');
  perform _m064.expect('S2 attempt rejection early_hangup', format(v_upd, $v$rejection = 'early_hangup'$v$), 'ok');
  perform _m064.expect('S2 attempt caller_line_id unknown line',
    format(v_upd, $v$caller_line_id = md5('m064-no-such-line')::uuid$v$), 'phone_call_attempts_caller_line_id_fkey');
  perform _m064.expect('S2 inbound caller_line_id unknown line',
    $v$insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_line_id, created_at, updated_at)
       values ('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', md5('m064-no-such-line')::uuid, now(), now())$v$,
    'phone_inbound_calls_caller_line_id_fkey');
end;
$$;

-- phone_inbound_calls
do $$
declare
  v_ins text := 'insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, step, key_pressed, '
             || 'outcome, caller_sha256, matched_engagement_id, callback_at, callback_engagement_id, bill_seconds, '
             || 'created_at, updated_at) values ';
  v_o   text;
begin
  perform _m064.expect('S2 inbound good minimal',
    $v$insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, created_at, updated_at)
       values ('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', now(), now())$v$, 'ok');
  perform _m064.expect('S2 inbound good full',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', '1', 'stamped',
                 md5('m064-caller') || md5('m064-caller'), md5('m064-e')::uuid, now(), md5('m064-e')::uuid, 42,
                 now(), now())$v$, 'ok');
  perform _m064.expect('S2 inbound uuid upper case',
    v_ins || $v$('0A1B2C3D-0000-4000-8000-00000000C0DE', 'open', 'greeted', null, null, null, null, null, null, null, now(), now())$v$,
    'chk_phone_inbound_uuid');
  perform _m064.expect('S2 inbound uuid not a uuid',
    v_ins || $v$('CA-not-a-uuid', 'open', 'greeted', null, null, null, null, null, null, null, now(), now())$v$,
    'chk_phone_inbound_uuid');
  perform _m064.expect('S2 inbound greeting unknown',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'hello', 'greeted', null, null, null, null, null, null, null, now(), now())$v$,
    'chk_phone_inbound_greeting');
  perform _m064.expect('S2 inbound greeting closed',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'closed', 'greeted', null, null, null, null, null, null, null, now(), now())$v$,
    'ok');
  perform _m064.expect('S2 inbound greeting limited',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'limited', 'done', null, 'rate_limited', null, null, null, null, null, now(), now())$v$,
    'ok');
  perform _m064.expect('S2 inbound step unknown',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'confirm_1', null, null, null, null, null, null, null, now(), now())$v$,
    'chk_phone_inbound_step');
  perform _m064.expect('S2 inbound step confirm_9',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'confirm_9', '9', null, null, null, null, null, null, now(), now())$v$,
    'ok');
  perform _m064.expect('S2 inbound key 2',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', '2', null, null, null, null, null, null, now(), now())$v$,
    'chk_phone_inbound_key');
  perform _m064.expect('S2 inbound key other',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', 'other', 'no_key', null, null, null, null, null, now(), now())$v$,
    'ok');
  perform _m064.expect('S2 inbound caller digest not hex',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'greeted', null, null, repeat('z', 64), md5('m064-e')::uuid, null, null, null, now(), now())$v$,
    'chk_phone_inbound_sha');
  perform _m064.expect('S2 inbound caller digest without a match',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'greeted', null, null, md5('m064-caller') || md5('m064-caller'), null, null, null, null, now(), now())$v$,
    'chk_phone_inbound_match');
  perform _m064.expect('S2 inbound match without a caller digest (cleared by retention)',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', null, 'no_key', null, md5('m064-e')::uuid, null, null, null, now(), now())$v$,
    'ok');
  perform _m064.expect('S2 inbound outcome unknown',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', null, 'called_back', null, null, null, null, null, now(), now())$v$,
    'chk_phone_inbound_outcome');
  foreach v_o in array array['stamped','again','in_call','closed','booked','soon','out_of_hours','tomorrow',
                             'unmatched','opted_out','opt_out_no_candidate','opt_out_failed','opt_out_cancelled',
                             'no_key','rate_limited'] loop
    perform _m064.expect('S2 inbound outcome ' || v_o,
      v_ins || format($v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', null, %L, null, null, null, null, null, now(), now())$v$, v_o),
      'ok');
  end loop;
  perform _m064.expect('S2 inbound callback_at without engagement',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', '1', 'stamped', null, null, now(), null, null, now(), now())$v$,
    'chk_phone_inbound_stamp');
  perform _m064.expect('S2 inbound callback engagement without callback_at',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', '1', 'stamped', null, null, null, md5('m064-e')::uuid, null, now(), now())$v$,
    'chk_phone_inbound_stamp');
  perform _m064.expect('S2 inbound bill -1',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', null, null, null, null, null, null, -1, now(), now())$v$,
    'chk_phone_inbound_bill');
  perform _m064.expect('S2 inbound bill 86401',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', null, null, null, null, null, null, 86401, now(), now())$v$,
    'chk_phone_inbound_bill');
  perform _m064.expect('S2 inbound bill 0',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', null, null, null, null, null, null, 0, now(), now())$v$,
    'ok');
  perform _m064.expect('S2 inbound bill 86400',
    v_ins || $v$('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', 'done', null, null, null, null, null, null, 86400, now(), now())$v$,
    'ok');
  perform _m064.expect('S2 inbound created_at required',
    $v$insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, updated_at)
       values ('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', now())$v$, 'not_null:created_at');
  -- The call uuid is unique.
  insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, created_at, updated_at)
  values ('0a1b2c3d-0000-4000-8000-00000000beef', 'open', now(), now());
  perform _m064.expect('S2 inbound same call uuid twice',
    $v$insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, created_at, updated_at)
       values ('0a1b2c3d-0000-4000-8000-00000000beef', 'closed', now(), now())$v$, 'uq_phone_inbound_calls_uuid');
  if (select step from screening_v2.phone_inbound_calls where plivo_call_uuid = '0a1b2c3d-0000-4000-8000-00000000beef')
     is distinct from 'greeted' then
    raise exception 'm064_0250: S2 inbound default step is not greeted';
  end if;
  -- caller_valid: a row inserted without it reads false; null is refused; true is accepted.
  if (select caller_valid from screening_v2.phone_inbound_calls where plivo_call_uuid = '0a1b2c3d-0000-4000-8000-00000000beef')
     is distinct from false then
    raise exception 'm064_0250: S2 inbound caller_valid does not default to false';
  end if;
  perform _m064.expect('S2 inbound caller_valid null',
    $v$insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_valid, created_at, updated_at)
       values ('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', null, now(), now())$v$, 'not_null:caller_valid');
  perform _m064.expect('S2 inbound caller_valid true',
    $v$insert into screening_v2.phone_inbound_calls (plivo_call_uuid, greeting, caller_valid, created_at, updated_at)
       values ('0a1b2c3d-0000-4000-8000-00000000c0de', 'open', true, now(), now())$v$, 'ok');
  delete from screening_v2.phone_inbound_calls where plivo_call_uuid = '0a1b2c3d-0000-4000-8000-00000000beef';
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S3. phone_dial_rules and the knob functions.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  v_upd text := 'update screening_v2.phone_dial_rules set ';
begin
  if (select count(*) from screening_v2.phone_dial_rules) <> 1 then
    raise exception 'm064_0250: S3 rules: % rows, want exactly 1', (select count(*) from screening_v2.phone_dial_rules);
  end if;
  if not exists (select 1 from screening_v2.phone_dial_rules
                  where id and retry_slot_on = false and reject_limit = 0
                    and reject_ring_seconds = 18 and reject_talk_seconds = 13 and updated_at is not null) then
    raise exception 'm064_0250: S3 rules: the row does not hold the defaults (false, 0, 18, 13)';
  end if;
  if screening_v2.phone_retry_slot_on() is distinct from false
     or screening_v2.phone_max_rejections_per_cycle() is distinct from 0
     or screening_v2.phone_reject_ring_seconds() is distinct from 18
     or screening_v2.phone_reject_talk_seconds() is distinct from 13
     or screening_v2.phone_callback_ttl_minutes() is distinct from 10 then
    raise exception 'm064_0250: S3 knobs: defaults read wrong';
  end if;

  perform _m064.expect('S3 a second row (id false)',
    $v$insert into screening_v2.phone_dial_rules (id) values (false)$v$, 'chk_phone_dial_rules_one');
  perform _m064.expect('S3 a second row (id true)',
    $v$insert into screening_v2.phone_dial_rules (id) values (true)$v$, 'phone_dial_rules_pkey');
  perform _m064.expect('S3 reject_limit 1', v_upd || 'reject_limit = 1', 'chk_phone_dial_rules_limit');
  perform _m064.expect('S3 reject_limit 3', v_upd || 'reject_limit = 3', 'chk_phone_dial_rules_limit');
  perform _m064.expect('S3 reject_limit -1', v_upd || 'reject_limit = -1', 'chk_phone_dial_rules_limit');
  perform _m064.expect('S3 reject_limit 0', v_upd || 'reject_limit = 0', 'ok');
  perform _m064.expect('S3 reject_limit 2', v_upd || 'reject_limit = 2', 'ok');
  perform _m064.expect('S3 ring 0', v_upd || 'reject_ring_seconds = 0', 'chk_phone_dial_rules_ring');
  perform _m064.expect('S3 ring 61', v_upd || 'reject_ring_seconds = 61', 'chk_phone_dial_rules_ring');
  perform _m064.expect('S3 ring 1', v_upd || 'reject_ring_seconds = 1', 'ok');
  perform _m064.expect('S3 ring 60', v_upd || 'reject_ring_seconds = 60', 'ok');
  perform _m064.expect('S3 talk 0', v_upd || 'reject_talk_seconds = 0', 'chk_phone_dial_rules_talk');
  perform _m064.expect('S3 talk 61', v_upd || 'reject_talk_seconds = 61', 'chk_phone_dial_rules_talk');
  perform _m064.expect('S3 talk 1', v_upd || 'reject_talk_seconds = 1', 'ok');
  perform _m064.expect('S3 talk 60', v_upd || 'reject_talk_seconds = 60', 'ok');
  perform _m064.expect('S3 slot null', v_upd || 'retry_slot_on = null', 'not_null:retry_slot_on');

  -- The knobs read the row.
  update screening_v2.phone_dial_rules
     set retry_slot_on = true, reject_limit = 2, reject_ring_seconds = 7, reject_talk_seconds = 9
   where id;
  if screening_v2.phone_retry_slot_on() is distinct from true
     or screening_v2.phone_max_rejections_per_cycle() is distinct from 2
     or screening_v2.phone_reject_ring_seconds() is distinct from 7
     or screening_v2.phone_reject_talk_seconds() is distinct from 9 then
    raise exception 'm064_0250: S3 knobs: do not return the column values';
  end if;

  -- The row missing: the defaults.
  delete from screening_v2.phone_dial_rules;
  if screening_v2.phone_retry_slot_on() is distinct from false
     or screening_v2.phone_max_rejections_per_cycle() is distinct from 0
     or screening_v2.phone_reject_ring_seconds() is distinct from 18
     or screening_v2.phone_reject_talk_seconds() is distinct from 13 then
    raise exception 'm064_0250: S3 knobs: defaults wrong when the row is missing';
  end if;
  insert into screening_v2.phone_dial_rules (id) values (true);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S4. list_phone_caller_lines: active rows only, ordered by id.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  v_ids  uuid[];
  v_want uuid[];
begin
  insert into screening_v2.phone_caller_lines (id, label, number_sha256, livekit_trunk_id, state, rented_on, retired_at, released_at)
  values (md5('m064_0250:line:b')::uuid, '0516', md5('m064-pool-b') || md5('m064-pool-b'), 'ST_m064poolb', 'active', date '2026-12-25', null, null),
         (md5('m064_0250:line:a')::uuid, '0762', md5('m064-pool-a') || md5('m064-pool-a'), 'ST_m064poola', 'active', date '2026-12-25', null, null),
         (md5('m064_0250:line:r')::uuid, '9057', md5('m064-pool-r') || md5('m064-pool-r'), 'ST_m064poola', 'retired', date '2026-11-19', now(), null),
         (md5('m064_0250:line:x')::uuid, '1234', md5('m064-pool-x') || md5('m064-pool-x'), 'ST_m064poolx', 'released', date '2026-10-19', now(), now());
  select array_agg(l.id order by ord) into v_ids
    from screening_v2.list_phone_caller_lines() with ordinality as l(id, livekit_trunk_id, number_sha256, ord);
  select array_agg(x order by x) into v_want
    from unnest(array[md5('m064_0250:line:a')::uuid, md5('m064_0250:line:b')::uuid]) x;
  if v_ids is distinct from v_want then
    raise exception 'm064_0250: S4 list: got %, want % (active only, by id)', v_ids, v_want;
  end if;
  if not exists (select 1 from screening_v2.list_phone_caller_lines() l
                  where l.id = md5('m064_0250:line:a')::uuid and l.livekit_trunk_id = 'ST_m064poola'
                    and l.number_sha256 = md5('m064-pool-a') || md5('m064-pool-a')) then
    raise exception 'm064_0250: S4 list: row a does not carry its trunk and digest';
  end if;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S5. stamp_phone_attempt_dial (AC-A9).
-- ═════════════════════════════════════════════════════════════════════
do $$
declare
  t      timestamptz := '2026-12-21T06:00:00Z';           -- 11:30 IST
  k      uuid := md5('m064_0250:token')::uuid;
  k2     uuid := md5('m064_0250:token:other')::uuid;
  la     uuid := md5('m064_0250:line:a')::uuid;           -- active (S4)
  lr     uuid := md5('m064_0250:line:r')::uuid;           -- retired (S4)
  lx     uuid := md5('m064_0250:line:x')::uuid;           -- released (S4)
  v_att  uuid;
  v_got  text;
  v_row  screening_v2.phone_call_attempts%rowtype;
  v_img  jsonb;
begin
  -- Active line: stamped; dial_started_at = p_now, caller_line_id = the line, requested_by null.
  v_att := _m064.att(_m064.eng('s5-active'), 1, 'initial', 'admitted', t, k, t + interval '5 minutes');
  v_img := to_jsonb((select a from screening_v2.phone_call_attempts a where a.id = v_att))
           - 'dial_started_at' - 'caller_line_id' - 'requested_by';
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, la, t + interval '2 seconds');
  select * into v_row from screening_v2.phone_call_attempts where id = v_att;
  if v_got <> 'stamped' or v_row.dial_started_at <> t + interval '2 seconds' or v_row.caller_line_id is distinct from la
     or v_row.requested_by is not null then
    raise exception 'm064_0250: S5 active line: got % / % / % / %', v_got, v_row.dial_started_at, v_row.caller_line_id, v_row.requested_by;
  end if;
  if to_jsonb(v_row) - 'dial_started_at' - 'caller_line_id' - 'requested_by' <> v_img then
    raise exception 'm064_0250: S5 active line: a column other than the three stamp columns changed';
  end if;
  -- Second call: fenced, nothing changes (another line, another time).
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, null, t + interval '9 seconds');
  select * into v_row from screening_v2.phone_call_attempts where id = v_att;
  if v_got <> 'fenced' or v_row.dial_started_at <> t + interval '2 seconds' or v_row.caller_line_id is distinct from la then
    raise exception 'm064_0250: S5 second stamp: got % / % / %', v_got, v_row.dial_started_at, v_row.caller_line_id;
  end if;

  -- Retired, released, unknown and null lines: stamped with caller_line_id null.
  v_att := _m064.att(_m064.eng('s5-retired'), 1, 'initial', 'admitted', t, k, t + interval '5 minutes');
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, lr, t);
  select * into v_row from screening_v2.phone_call_attempts where id = v_att;
  if v_got <> 'stamped' or v_row.dial_started_at <> t or v_row.caller_line_id is not null then
    raise exception 'm064_0250: S5 retired line: got % / %', v_got, v_row.caller_line_id;
  end if;
  v_att := _m064.att(_m064.eng('s5-released'), 1, 'initial', 'admitted', t, k, t + interval '5 minutes');
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, lx, t);
  if v_got <> 'stamped' or (select caller_line_id from screening_v2.phone_call_attempts where id = v_att) is not null then
    raise exception 'm064_0250: S5 released line: got %', v_got;
  end if;
  v_att := _m064.att(_m064.eng('s5-unknown'), 1, 'initial', 'admitted', t, k, t + interval '5 minutes');
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, md5('m064-no-such-line')::uuid, t);
  if v_got <> 'stamped' or (select caller_line_id from screening_v2.phone_call_attempts where id = v_att) is not null then
    raise exception 'm064_0250: S5 unknown line: got %', v_got;
  end if;
  v_att := _m064.att(_m064.eng('s5-nullline'), 1, 'initial', 'admitted', t, k, t + interval '5 minutes');
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, null, t);
  select * into v_row from screening_v2.phone_call_attempts where id = v_att;
  if v_got <> 'stamped' or v_row.dial_started_at <> t or v_row.caller_line_id is not null then
    raise exception 'm064_0250: S5 null line (bounce): got % / %', v_got, v_row.caller_line_id;
  end if;

  -- Ringing is stampable.
  v_att := _m064.att(_m064.eng('s5-ringing'), 1, 'initial', 'ringing', t, k, t + interval '5 minutes');
  if screening_v2.stamp_phone_attempt_dial(v_att, k, la, t) <> 'stamped' then
    raise exception 'm064_0250: S5 ringing: not stamped';
  end if;

  -- Fenced: wrong token, expired lease (at and after expiry), no lease, ended, abandoned, answered.
  v_att := _m064.att(_m064.eng('s5-token'), 1, 'initial', 'admitted', t, k, t + interval '5 minutes');
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k2, la, t);
  if v_got <> 'fenced' or (select dial_started_at from screening_v2.phone_call_attempts where id = v_att) is not null then
    raise exception 'm064_0250: S5 wrong token: got %', v_got;
  end if;
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, la, t + interval '5 minutes');
  if v_got <> 'fenced' or (select dial_started_at from screening_v2.phone_call_attempts where id = v_att) is not null then
    raise exception 'm064_0250: S5 lease expiring exactly at p_now: got %', v_got;
  end if;
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, la, t + interval '6 minutes');
  if v_got <> 'fenced' or (select dial_started_at from screening_v2.phone_call_attempts where id = v_att) is not null then
    raise exception 'm064_0250: S5 expired lease: got %', v_got;
  end if;
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, la, t + interval '4 minutes 59 seconds');
  if v_got <> 'stamped' then
    raise exception 'm064_0250: S5 lease one second before expiry: got %', v_got;
  end if;
  v_att := _m064.att(_m064.eng('s5-nolease'), 1, 'initial', 'admitted', t);
  if screening_v2.stamp_phone_attempt_dial(v_att, k, la, t) <> 'fenced' then
    raise exception 'm064_0250: S5 no lease: not fenced';
  end if;
  v_att := _m064.att(_m064.eng('s5-ended'), 1, 'initial', 'ended', t, k, t + interval '5 minutes');
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, k, la, t);
  if v_got <> 'fenced' or (select dial_started_at from screening_v2.phone_call_attempts where id = v_att) is not null then
    raise exception 'm064_0250: S5 ended attempt: got %', v_got;
  end if;
  v_att := _m064.att(_m064.eng('s5-abandoned'), 1, 'initial', 'abandoned', t, k, t + interval '5 minutes');
  if screening_v2.stamp_phone_attempt_dial(v_att, k, la, t) <> 'fenced' then
    raise exception 'm064_0250: S5 abandoned attempt: not fenced';
  end if;
  v_att := _m064.att(_m064.eng('s5-answered'), 1, 'initial', 'answered_unclassified', t, k, t + interval '5 minutes');
  if screening_v2.stamp_phone_attempt_dial(v_att, k, la, t) <> 'fenced' then
    raise exception 'm064_0250: S5 answered attempt: not fenced';
  end if;
  -- Unknown attempt: fenced.
  if screening_v2.stamp_phone_attempt_dial(md5('m064-no-such-attempt')::uuid, k, la, t) <> 'fenced' then
    raise exception 'm064_0250: S5 unknown attempt: not fenced';
  end if;

  -- Invalid: null attempt, null token, null or infinite now. Nothing written.
  v_att := _m064.att(_m064.eng('s5-invalid'), 1, 'initial', 'admitted', t, k, t + interval '5 minutes');
  if screening_v2.stamp_phone_attempt_dial(null, k, la, t) <> 'invalid'
     or screening_v2.stamp_phone_attempt_dial(v_att, null, la, t) <> 'invalid'
     or screening_v2.stamp_phone_attempt_dial(v_att, k, la, null) <> 'invalid'
     or screening_v2.stamp_phone_attempt_dial(v_att, k, la, 'infinity'::timestamptz) <> 'invalid'
     or screening_v2.stamp_phone_attempt_dial(v_att, k, la, '-infinity'::timestamptz) <> 'invalid' then
    raise exception 'm064_0250: S5 invalid inputs: not all answered invalid';
  end if;
  if (select dial_started_at from screening_v2.phone_call_attempts where id = v_att) is not null then
    raise exception 'm064_0250: S5 invalid inputs: the attempt was stamped';
  end if;
end;
$$;

-- ═════════════════════════════════════════════════════════════════════
-- S6. requested_by (AC-A10).
-- ═════════════════════════════════════════════════════════════════════
-- One call-back press-1 stamp on p_eng at p_at (the outcome 'stamped' unless given).
create function _m064.callback(p_tag text, p_eng uuid, p_at timestamptz, p_outcome text default 'stamped')
returns void language sql as $$
  insert into screening_v2.phone_inbound_calls
    (plivo_call_uuid, greeting, step, key_pressed, outcome, callback_at, callback_engagement_id, created_at, updated_at)
  values (md5('m064_0250:call:' || p_tag)::uuid::text, 'open', 'done', '1', p_outcome, p_at, p_eng,
          p_at - interval '30 seconds', p_at);
$$;

-- One WhatsApp tap stamp on p_eng at p_at.
create function _m064.tap(p_eng uuid, p_at timestamptz, p_outcome text default 'stamped')
returns void language sql as $$
  insert into screening_v2.whatsapp_threads
    (application_link_id, candidate_id, lane, recipient_sha256, tap_at, tap_engagement_id, tap_outcome,
     last_activity_at, created_at, updated_at)
  select e.application_link_id, e.candidate_id, 'warm', md5('m064-thread:' || p_eng::text) || md5('m064-thread'),
         p_at, p_eng, p_outcome, p_at, p_at, p_at
    from screening_v2.phone_engagements e where e.id = p_eng;
$$;

-- Stamps the attempt created at p_created on a fresh engagement after p_setup ran, answers requested_by.
create function _m064.req(p_eng uuid, p_seq integer, p_created timestamptz)
returns text language plpgsql as $$
declare
  v_att uuid;
  v_got text;
begin
  v_att := _m064.att(p_eng, p_seq, 'initial', 'admitted', p_created, md5('m064_0250:token')::uuid,
                     p_created + interval '5 minutes');
  v_got := screening_v2.stamp_phone_attempt_dial(v_att, md5('m064_0250:token')::uuid, null, p_created + interval '1 second');
  if v_got <> 'stamped' then
    raise exception 'm064_0250: S6 fixture attempt not stamped: %', v_got;
  end if;
  return coalesce((select requested_by from screening_v2.phone_call_attempts where id = v_att), '<null>');
end;
$$;

do $$
declare
  t   timestamptz := '2026-12-22T06:00:00Z';   -- the attempt's created_at (11:30 IST)
  e   uuid;
  v   text;
begin
  -- Call-back stamped 5 minutes before the attempt: callback.
  e := _m064.eng('s6-cb5');
  perform _m064.callback('s6-cb5', e, t - interval '5 minutes');
  v := _m064.req(e, 1, t);
  if v <> 'callback' then raise exception 'm064_0250: S6 callback 5 min: got %', v; end if;

  -- 9 min 59 s: callback. Exactly the ttl (10 min): null. 11 min: null.
  e := _m064.eng('s6-cb959');
  perform _m064.callback('s6-cb959', e, t - interval '9 minutes 59 seconds');
  v := _m064.req(e, 1, t);
  if v <> 'callback' then raise exception 'm064_0250: S6 callback 9:59: got %', v; end if;
  e := _m064.eng('s6-cb10');
  perform _m064.callback('s6-cb10', e, t - interval '10 minutes');
  v := _m064.req(e, 1, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 callback exactly 10 min: got %', v; end if;
  e := _m064.eng('s6-cb11');
  perform _m064.callback('s6-cb11', e, t - interval '11 minutes');
  v := _m064.req(e, 1, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 callback 11 min: got %', v; end if;

  -- Stamped at the very moment the attempt was created: callback (callback_at <= created_at).
  e := _m064.eng('s6-cb0');
  perform _m064.callback('s6-cb0', e, t);
  v := _m064.req(e, 1, t);
  if v <> 'callback' then raise exception 'm064_0250: S6 callback at created_at: got %', v; end if;

  -- Stamped after the attempt was created: null.
  e := _m064.eng('s6-cbafter');
  perform _m064.callback('s6-cbafter', e, t + interval '1 second');
  v := _m064.req(e, 1, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 callback after the attempt: got %', v; end if;

  -- A counted attempt between the stamp and this attempt: null.
  e := _m064.eng('s6-between');
  perform _m064.callback('s6-between', e, t - interval '5 minutes');
  perform _m064.att(e, 1, 'reconnect', 'ended', t - interval '3 minutes');
  v := _m064.req(e, 2, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 counted attempt between: got %', v; end if;

  -- A lease-reclaimed abandonment (abandon_reason null) between: it counts, null.
  e := _m064.eng('s6-reclaimed');
  perform _m064.callback('s6-reclaimed', e, t - interval '5 minutes');
  perform _m064.att(e, 1, 'reconnect', 'abandoned', t - interval '3 minutes');
  v := _m064.req(e, 2, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 reclaimed attempt between: got %', v; end if;

  -- Only an infra_deferred attempt between: still callback.
  e := _m064.eng('s6-infra');
  perform _m064.callback('s6-infra', e, t - interval '5 minutes');
  perform _m064.att(e, 1, 'initial', 'abandoned', t - interval '3 minutes', null, null, 'infra_deferred');
  v := _m064.req(e, 2, t);
  if v <> 'callback' then raise exception 'm064_0250: S6 only infra_deferred between: got %', v; end if;

  -- An attempt BEFORE the stamp does not count against it: callback.
  e := _m064.eng('s6-before');
  perform _m064.att(e, 1, 'reconnect', 'ended', t - interval '8 minutes');
  perform _m064.callback('s6-before', e, t - interval '5 minutes');
  v := _m064.req(e, 2, t);
  if v <> 'callback' then raise exception 'm064_0250: S6 attempt before the stamp: got %', v; end if;

  -- A press-1 that was not stamped (outcome soon, fields set by hand): null.
  e := _m064.eng('s6-notstamped');
  perform _m064.callback('s6-notstamped', e, t - interval '5 minutes', 'soon');
  v := _m064.req(e, 1, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 press-1 not stamped: got %', v; end if;

  -- Another cycle's stamp: null.
  e := _m064.eng('s6-other');
  perform _m064.callback('s6-other', _m064.eng('s6-other-cycle'), t - interval '5 minutes');
  v := _m064.req(e, 1, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 another cycle''s stamp: got %', v; end if;

  -- WhatsApp tap 3 minutes before: wa_tap. 11 minutes: null. Not stamped: null.
  e := _m064.eng('s6-tap3');
  perform _m064.tap(e, t - interval '3 minutes');
  v := _m064.req(e, 1, t);
  if v <> 'wa_tap' then raise exception 'm064_0250: S6 tap 3 min: got %', v; end if;
  e := _m064.eng('s6-tap11');
  perform _m064.tap(e, t - interval '11 minutes');
  v := _m064.req(e, 1, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 tap 11 min: got %', v; end if;
  e := _m064.eng('s6-tapsoon');
  perform _m064.tap(e, t - interval '3 minutes', 'soon');
  v := _m064.req(e, 1, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 tap not stamped: got %', v; end if;

  -- Tap with a counted attempt between: null; with only an infra deferral between: wa_tap.
  e := _m064.eng('s6-tapbetween');
  perform _m064.tap(e, t - interval '5 minutes');
  perform _m064.att(e, 1, 'reconnect', 'ended', t - interval '3 minutes');
  v := _m064.req(e, 2, t);
  if v <> '<null>' then raise exception 'm064_0250: S6 tap, counted attempt between: got %', v; end if;
  e := _m064.eng('s6-tapinfra');
  perform _m064.tap(e, t - interval '5 minutes');
  perform _m064.att(e, 1, 'initial', 'abandoned', t - interval '3 minutes', null, null, 'infra_deferred');
  v := _m064.req(e, 2, t);
  if v <> 'wa_tap' then raise exception 'm064_0250: S6 tap, only infra_deferred between: got %', v; end if;

  -- Both a call-back and a tap: callback wins.
  e := _m064.eng('s6-both');
  perform _m064.tap(e, t - interval '2 minutes');
  perform _m064.callback('s6-both', e, t - interval '4 minutes');
  v := _m064.req(e, 1, t);
  if v <> 'callback' then raise exception 'm064_0250: S6 call-back and tap: got %', v; end if;

  -- A lapsed call-back (11 min) and a fresh tap: wa_tap.
  e := _m064.eng('s6-lapsedcb');
  perform _m064.callback('s6-lapsedcb', e, t - interval '11 minutes');
  perform _m064.tap(e, t - interval '2 minutes');
  v := _m064.req(e, 1, t);
  if v <> 'wa_tap' then raise exception 'm064_0250: S6 lapsed call-back, fresh tap: got %', v; end if;
end;
$$;

do $$ begin raise notice 'm064_0250: all assertions passed'; end $$;

rollback;
