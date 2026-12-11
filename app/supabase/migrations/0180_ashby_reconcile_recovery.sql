-- M045 S1: Ashby reconcile recovery. The reconcile (the safety net for Ashby webhooks that never
-- arrived) failed on every pass from 2026-12-01: Ashby answered the first `application.list` call
-- with HTTP 200 and `success: false`, the code rethrew, and nothing changed until a human looked.
--
-- WHAT (every statement is additive: new nullable or defaulted columns on one existing one-row-per-
-- stream table, guarded CHECKs, new functions; no existing function, column, index, row or grant is
-- changed or removed):
--   §1 ashby_sync_checkpoints gains the BLOCKED state (`blocked_code`, `blocked_since`,
--      `blocked_attempts`, `next_retry_at`), the token-recovery loop guard (`token_resync_code`,
--      `token_resync_at`) and the STALLED episode (`stalled_since`, `stalled_reason`,
--      `stalled_code`), and the RECOVERY budget (`recovery_started_at`, `recovery_reason`,
--      `recovery_enqueued`). Codes are identifiers (`^[A-Za-z][A-Za-z0-9_]{0,63}$`): sanitized
--      provider error codes or closed words, never a token, a cursor, a message or an id.
--   §2 request_ashby_token_resync: Ashby's documented recovery for `sync_token_expired`,
--      `sync_token_invalid` and `incremental_sync_too_large` (discard the token and the cursor, run
--      a full sync) through the existing mark_ashby_sync_full_resync, at most once per window
--      (default 6 hours); a second request inside the window is refused without a write. It also
--      opens the recovery generation (§6) if none is open.
--   §3 block_ashby_sync / unblock_ashby_sync: any other refusal blocks the stream with a retry
--      back-off of 2, 4, 8, 16, 32, then 60 minutes. Each writes only when the state changes.
--   §4 set_ashby_reconcile_stall: one durable episode per stall (blocked, halted, or not advancing),
--      written on entry, on a change of cause and on exit only, each with one audit row under the
--      existing action `resource_update` (so chk_audit_action is not re-created).
--   §5 ashby_receipt_states: read-only. For up to 100 stage receipts, the receipt status and
--      whether a live signal job exists: the same two facts record_ashby_event_receipt decides
--      re-drive on, so the reconcile can skip work that is already done or already queued.
--   §6 reserve_ashby_recovery_enqueue / end_ashby_recovery: the HARD recovery cap. While a recovery
--      generation is open (opened by a token-code resync or the 14-day token age), every row the
--      reconcile is about to hand to record_ashby_event_receipt first reserves one unit, atomically
--      under the row lock; at the cap the reservation is refused and nothing more is recorded. The
--      count is durable and monotonic: unsaved pages, replays, sweep restarts, other resync reasons,
--      blocks, deploys and other machines cannot reset it. It ends only when a sweep drains
--      (end_ashby_recovery) or an operator forces a resync with the reason `operator_reviewed`.
--
-- Security posture (as 0030 to 0034): the table keeps RLS on and no browser grant; every function
-- is SECURITY DEFINER with a pinned search_path, revoked from public, anon and authenticated, and
-- granted to service_role only.

set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 Columns
-- ═══════════════════════════════════════════════════════════════════════

alter table screening_v2.ashby_sync_checkpoints
  add column if not exists blocked_code       text,
  add column if not exists blocked_since      timestamptz,
  add column if not exists blocked_attempts   integer not null default 0,
  add column if not exists next_retry_at      timestamptz,
  add column if not exists token_resync_code  text,
  add column if not exists token_resync_at    timestamptz,
  add column if not exists stalled_since      timestamptz,
  add column if not exists stalled_reason     text,
  add column if not exists stalled_code       text,
  add column if not exists recovery_started_at timestamptz,
  add column if not exists recovery_reason    text,
  add column if not exists recovery_enqueued  integer not null default 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'chk_ashby_sync_checkpoints_blocked'
       and conrelid = 'screening_v2.ashby_sync_checkpoints'::regclass
  ) then
    alter table screening_v2.ashby_sync_checkpoints
      add constraint chk_ashby_sync_checkpoints_blocked
        check ((blocked_code is null or blocked_code ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$')
               and blocked_attempts >= 0);
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'chk_ashby_sync_checkpoints_token_resync'
       and conrelid = 'screening_v2.ashby_sync_checkpoints'::regclass
  ) then
    alter table screening_v2.ashby_sync_checkpoints
      add constraint chk_ashby_sync_checkpoints_token_resync
        check (token_resync_code is null or length(token_resync_code) between 1 and 64);
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'chk_ashby_sync_checkpoints_stalled'
       and conrelid = 'screening_v2.ashby_sync_checkpoints'::regclass
  ) then
    alter table screening_v2.ashby_sync_checkpoints
      add constraint chk_ashby_sync_checkpoints_stalled
        check ((stalled_reason is null or stalled_reason in ('blocked', 'halted', 'not_advancing'))
               and (stalled_code is null or stalled_code ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'chk_ashby_sync_checkpoints_recovery'
       and conrelid = 'screening_v2.ashby_sync_checkpoints'::regclass
  ) then
    alter table screening_v2.ashby_sync_checkpoints
      add constraint chk_ashby_sync_checkpoints_recovery
        check (recovery_enqueued >= 0
               and (recovery_reason is null or recovery_reason ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'));
  end if;
end;
$$;

comment on column screening_v2.ashby_sync_checkpoints.blocked_code is
  'M045 S1: sanitized provider error code the stream is blocked on, or null. Never a token, cursor, message or id.';
comment on column screening_v2.ashby_sync_checkpoints.next_retry_at is
  'M045 S1: no Ashby call is made on a blocked stream before this time. An operator retries at once by setting it to now().';
comment on column screening_v2.ashby_sync_checkpoints.token_resync_at is
  'M045 S1: when a full resync was last requested for a rejected sync token (loop guard). Survives the resync completing.';
comment on column screening_v2.ashby_sync_checkpoints.stalled_since is
  'M045 S1: start of the current stall episode (blocked, halted, or not advancing), or null.';
comment on column screening_v2.ashby_sync_checkpoints.recovery_enqueued is
  'M045 S1: rows the reconcile handed to the receipt RPC since the recovery generation opened '
  '(reserved before each one, so it can only over-count). Never above the cap.';

-- ═══════════════════════════════════════════════════════════════════════
-- §2 request_ashby_token_resync
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.request_ashby_token_resync(
  p_checkpoint_key text,
  p_code           text,
  p_window_seconds integer default 21600,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row    screening_v2.ashby_sync_checkpoints%rowtype;
  v_window integer := least(greatest(coalesce(p_window_seconds, 21600), 60), 604800);
  v_mark   jsonb;
begin
  if p_checkpoint_key is null or length(p_checkpoint_key) < 1 or length(p_checkpoint_key) > 128 then
    return jsonb_build_object('status', 'invalid_checkpoint_key');
  end if;
  if p_code is null
     or p_code not in ('sync_token_expired', 'sync_token_invalid', 'incremental_sync_too_large') then
    return jsonb_build_object('status', 'invalid_code');
  end if;

  insert into screening_v2.ashby_sync_checkpoints (provider, checkpoint_key, status)
  values ('ashby', p_checkpoint_key, 'idle')
  on conflict (provider, checkpoint_key) do nothing;

  select * into v_row
    from screening_v2.ashby_sync_checkpoints
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key
   for update;

  -- The loop guard: a token resync already requested inside the window means the fresh full
  -- sync's own token was refused too. Asking again would loop; the caller blocks instead.
  if v_row.token_resync_at is not null and v_row.token_resync_at > p_now - make_interval(secs => v_window) then
    return jsonb_build_object('status', 'suppressed', 'token_resync_at', v_row.token_resync_at);
  end if;

  -- Opens the recovery generation (§6) unless one is already open: an open generation keeps its
  -- count, so a second token refusal can never hand out a fresh budget.
  update screening_v2.ashby_sync_checkpoints
     set token_resync_code   = p_code,
         token_resync_at     = p_now,
         recovery_started_at = coalesce(recovery_started_at, p_now),
         recovery_reason     = coalesce(recovery_reason, p_code),
         recovery_enqueued   = case when recovery_started_at is null then 0 else recovery_enqueued end,
         updated_at          = p_now
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key;

  -- Ashby's documented recovery: discard the token and the cursor, run a full sync. The existing
  -- function does exactly that (nulls the token and the anchor, bumps the epoch, flags the
  -- stream), with the code as its sanitized reason.
  v_mark := screening_v2.mark_ashby_sync_full_resync(p_checkpoint_key, p_code, p_now);
  if v_mark->>'status' is distinct from 'ok' then
    raise exception 'ashby_token_resync_mark_failed';
  end if;

  return jsonb_build_object('status', 'requested', 'resync_epoch', v_mark->'resync_epoch');
end;
$$;

revoke all on function screening_v2.request_ashby_token_resync(text, text, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.request_ashby_token_resync(text, text, integer, timestamptz)
  to service_role;

comment on function screening_v2.request_ashby_token_resync is
  'M045 S1: on a rejected sync token, request one full resync (mark_ashby_sync_full_resync with the '
  'code as its reason) unless one was requested for a token code inside the window; then returns '
  'suppressed without a write. Service-role-only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §3 block_ashby_sync / unblock_ashby_sync
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.block_ashby_sync(
  p_checkpoint_key text,
  p_code           text,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row      screening_v2.ashby_sync_checkpoints%rowtype;
  v_entered  boolean;
  v_attempts integer;
  v_minutes  integer;
  v_next     timestamptz;
begin
  if p_checkpoint_key is null or length(p_checkpoint_key) < 1 or length(p_checkpoint_key) > 128 then
    return jsonb_build_object('status', 'invalid_checkpoint_key');
  end if;
  if p_code is null or p_code !~ '^[A-Za-z][A-Za-z0-9_]{0,63}$' then
    return jsonb_build_object('status', 'invalid_code');
  end if;

  insert into screening_v2.ashby_sync_checkpoints (provider, checkpoint_key, status)
  values ('ashby', p_checkpoint_key, 'idle')
  on conflict (provider, checkpoint_key) do nothing;

  select * into v_row
    from screening_v2.ashby_sync_checkpoints
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key
   for update;

  v_entered  := v_row.blocked_code is null;
  v_attempts := case when v_entered then 1 else least(coalesce(v_row.blocked_attempts, 0) + 1, 1000) end;
  -- 2, 4, 8, 16, 32 minutes, then 60 for every later attempt.
  v_minutes  := case when v_attempts >= 6 then 60 else (2 ^ v_attempts)::integer end;
  v_next     := p_now + make_interval(mins => v_minutes);

  update screening_v2.ashby_sync_checkpoints
     set blocked_code     = p_code,
         blocked_since    = case when v_entered then p_now else blocked_since end,
         blocked_attempts = v_attempts,
         next_retry_at    = v_next,
         updated_at       = p_now
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key;

  return jsonb_build_object(
    'status',        case when v_entered then 'entered' else 'retry_scheduled' end,
    'attempts',      v_attempts,
    'next_retry_at', v_next,
    'blocked_since', case when v_entered then p_now else v_row.blocked_since end
  );
end;
$$;

revoke all on function screening_v2.block_ashby_sync(text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.block_ashby_sync(text, text, timestamptz)
  to service_role;

comment on function screening_v2.block_ashby_sync is
  'M045 S1: block reconciliation on a stream after a refusal that is not a token or cursor code. '
  'Entry (entered) and every failed retry (retry_scheduled) set the next retry 2, 4, 8, 16, 32, '
  'then 60 minutes out. Service-role-only.';

create or replace function screening_v2.unblock_ashby_sync(
  p_checkpoint_key text,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_since timestamptz;
begin
  if p_checkpoint_key is null or length(p_checkpoint_key) < 1 or length(p_checkpoint_key) > 128 then
    return jsonb_build_object('status', 'invalid_checkpoint_key');
  end if;

  -- No write at all when the stream is not blocked.
  select blocked_since into v_since
    from screening_v2.ashby_sync_checkpoints
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key
     and blocked_code is not null
   for update;
  if not found then
    return jsonb_build_object('status', 'not_blocked');
  end if;

  update screening_v2.ashby_sync_checkpoints
     set blocked_code     = null,
         blocked_since    = null,
         blocked_attempts = 0,
         next_retry_at    = null,
         updated_at       = p_now
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key;

  return jsonb_build_object(
    'status', 'cleared',
    'blocked_sec', greatest(0, floor(extract(epoch from (p_now - v_since))))::bigint
  );
end;
$$;

revoke all on function screening_v2.unblock_ashby_sync(text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.unblock_ashby_sync(text, timestamptz)
  to service_role;

comment on function screening_v2.unblock_ashby_sync is
  'M045 S1: clear the blocked state after a successful Ashby answer. Writes only when the stream '
  'was blocked (cleared); otherwise not_blocked and no write. Service-role-only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §4 set_ashby_reconcile_stall
-- ═══════════════════════════════════════════════════════════════════════

create or replace function screening_v2.set_ashby_reconcile_stall(
  p_checkpoint_key text,
  p_stalled        boolean,
  p_reason         text default null,
  p_code           text default null,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.ashby_sync_checkpoints%rowtype;
  v_sec bigint;
begin
  if p_checkpoint_key is null or length(p_checkpoint_key) < 1 or length(p_checkpoint_key) > 128 then
    return jsonb_build_object('status', 'invalid_checkpoint_key');
  end if;
  if p_stalled is null then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  if p_stalled and (p_reason is null or p_reason not in ('blocked', 'halted', 'not_advancing')) then
    return jsonb_build_object('status', 'invalid_reason');
  end if;
  if p_code is not null and p_code !~ '^[A-Za-z][A-Za-z0-9_]{0,63}$' then
    return jsonb_build_object('status', 'invalid_code');
  end if;

  select * into v_row
    from screening_v2.ashby_sync_checkpoints
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if p_stalled then
    if v_row.stalled_since is not null and v_row.stalled_reason is not distinct from p_reason then
      return jsonb_build_object('status', 'unchanged');
    end if;
    if v_row.stalled_since is not null then
      -- The cause changed inside one episode (for example not advancing, then halted): keep the
      -- episode's start, record the new cause. One write and one audit row per change, not per pass.
      update screening_v2.ashby_sync_checkpoints
         set stalled_reason = p_reason,
             stalled_code   = p_code,
             updated_at     = p_now
       where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
      insert into screening_v2.audit_events
        (actor_id, actor_type, action, target_type, target_id, result, metadata)
      values
        ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'resource_update',
         'ashby_sync_checkpoint', p_checkpoint_key, 'failure',
         jsonb_build_object('actor', 'system:ashby_reconcile', 'resource', 'ashby_reconcile',
                            'stage', 'stall_changed', 'reason', p_reason, 'code', p_code,
                            'previous_reason', v_row.stalled_reason));
      return jsonb_build_object('status', 'changed');
    end if;
    update screening_v2.ashby_sync_checkpoints
       set stalled_since  = p_now,
           stalled_reason = p_reason,
           stalled_code   = p_code,
           updated_at     = p_now
     where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values
      ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'resource_update',
       'ashby_sync_checkpoint', p_checkpoint_key, 'failure',
       jsonb_build_object('actor', 'system:ashby_reconcile', 'resource', 'ashby_reconcile',
                          'stage', 'stalled', 'reason', p_reason, 'code', p_code,
                          'no_progress_runs', v_row.no_progress_runs));
    return jsonb_build_object('status', 'entered');
  end if;

  if v_row.stalled_since is null then
    return jsonb_build_object('status', 'unchanged');
  end if;
  v_sec := greatest(0, floor(extract(epoch from (p_now - v_row.stalled_since))))::bigint;
  update screening_v2.ashby_sync_checkpoints
     set stalled_since  = null,
         stalled_reason = null,
         stalled_code   = null,
         updated_at     = p_now
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system', 'resource_update',
     'ashby_sync_checkpoint', p_checkpoint_key, 'success',
     jsonb_build_object('actor', 'system:ashby_reconcile', 'resource', 'ashby_reconcile',
                        'stage', 'recovered', 'reason', v_row.stalled_reason,
                        'code', v_row.stalled_code, 'episode_sec', v_sec));
  return jsonb_build_object('status', 'cleared', 'episode_sec', v_sec, 'reason', v_row.stalled_reason);
end;
$$;

revoke all on function screening_v2.set_ashby_reconcile_stall(text, boolean, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.set_ashby_reconcile_stall(text, boolean, text, text, timestamptz)
  to service_role;

comment on function screening_v2.set_ashby_reconcile_stall is
  'M045 S1: open (p_stalled true) or close (false) the reconcile stall episode, or record a new cause '
  'inside it. Writes, and adds one audit row, only on a change (entered, changed or cleared); '
  'otherwise unchanged and no write. '
  'Service-role-only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §5 ashby_receipt_states (read-only)
-- ═══════════════════════════════════════════════════════════════════════
-- Mirrors record_ashby_event_receipt (0030): a receipt in processed, ignored or failed means the
-- work is done; a live (pending, active, delayed) job on the signal's dedup key means it is queued.
-- The caller passes the dedup keys it would enqueue with, so the key format has one owner (the
-- API's buildSignalEnqueueSpec).

create or replace function screening_v2.ashby_receipt_states(
  p_action             text,
  p_webhook_action_ids text[],
  p_dedup_keys         text[]
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_n    integer := coalesce(cardinality(p_webhook_action_ids), 0);
  v_rows jsonb;
begin
  if p_action is null or length(p_action) < 1 or length(p_action) > 128 then
    return jsonb_build_object('status', 'invalid_action');
  end if;
  if p_webhook_action_ids is null or p_dedup_keys is null
     or v_n <> coalesce(cardinality(p_dedup_keys), 0) then
    return jsonb_build_object('status', 'invalid_input');
  end if;
  if v_n > 100 then
    return jsonb_build_object('status', 'too_many');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'webhook_action_id', i.webhook_action_id,
           'status',            r.status,
           'live_job',          exists (
             select 1 from screening_v2.job_queue j
              where j.dedup_key = i.dedup_key
                and j.status in ('pending', 'active', 'delayed'))
         ) order by i.ord), '[]'::jsonb)
    into v_rows
    from unnest(p_webhook_action_ids, p_dedup_keys) with ordinality as i(webhook_action_id, dedup_key, ord)
    left join screening_v2.ashby_event_receipts r
      on r.provider = 'ashby'
     and r.webhook_action_id = i.webhook_action_id
     and r.action = p_action;

  return jsonb_build_object('status', 'ok', 'rows', v_rows);
end;
$$;

revoke all on function screening_v2.ashby_receipt_states(text, text[], text[])
  from public, anon, authenticated;
grant execute on function screening_v2.ashby_receipt_states(text, text[], text[])
  to service_role;

comment on function screening_v2.ashby_receipt_states is
  'M045 S1: read-only. For at most 100 stage receipts: the receipt status (null when absent) and '
  'whether a live signal job holds the dedup key; the two facts record_ashby_event_receipt '
  're-drives on. Service-role-only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §6 reserve_ashby_recovery_enqueue / end_ashby_recovery (the hard recovery cap)
-- ═══════════════════════════════════════════════════════════════════════
-- Called once for EVERY row the reconcile is about to hand to record_ashby_event_receipt (which
-- is unchanged: the reservation is taken before it, in its own statement). Reserving before the
-- enqueue means a crash, a refused fence or a receipt that enqueues nothing can only OVER-count,
-- the safe direction. Under the row lock, so two machines cannot both take the last unit.
--
--   not_in_recovery  no generation is open and p_start_reason is null: no limit, NO write.
--   reserved         one unit taken (the generation is opened first when p_start_reason is given).
--   exhausted        recovery_enqueued has reached p_cap: nothing may be recorded. NO write.
--   operator_cleared the operator forced a resync with the reason `operator_reviewed`: the
--                    generation is closed (one write) and this row is not limited.
--   opened           p_units = 0 with p_start_reason: the generation is opened (one write) and no
--                    unit is taken. The reconcile does this at the START of a sweep forced by the
--                    14-day token age, so the generation exists before any internal resync can
--                    change the sweep's reason.

create or replace function screening_v2.reserve_ashby_recovery_enqueue(
  p_checkpoint_key text,
  p_cap            integer,
  p_start_reason   text default null,
  p_units          integer default 1,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.ashby_sync_checkpoints%rowtype;
  v_cap   integer := greatest(coalesce(p_cap, 0), 0);
  v_units integer := least(greatest(coalesce(p_units, 1), 0), 1);
begin
  if p_checkpoint_key is null or length(p_checkpoint_key) < 1 or length(p_checkpoint_key) > 128 then
    return jsonb_build_object('status', 'invalid_checkpoint_key');
  end if;
  if p_start_reason is not null and p_start_reason !~ '^[A-Za-z][A-Za-z0-9_]{0,63}$' then
    return jsonb_build_object('status', 'invalid_reason');
  end if;

  select * into v_row
    from screening_v2.ashby_sync_checkpoints
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- The operator's reviewed resync ends the generation and lifts the limit for its sweep.
  if v_row.full_resync_reason = 'operator_reviewed' then
    if v_row.recovery_started_at is not null then
      update screening_v2.ashby_sync_checkpoints
         set recovery_started_at = null, recovery_reason = null, recovery_enqueued = 0, updated_at = p_now
       where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
      return jsonb_build_object('status', 'operator_cleared');
    end if;
    return jsonb_build_object('status', 'not_in_recovery');
  end if;

  if v_row.recovery_started_at is null then
    if p_start_reason is null then
      return jsonb_build_object('status', 'not_in_recovery');
    end if;
    if v_units = 0 then
      update screening_v2.ashby_sync_checkpoints
         set recovery_started_at = p_now, recovery_reason = p_start_reason, recovery_enqueued = 0, updated_at = p_now
       where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
      return jsonb_build_object('status', 'opened', 'recovery_enqueued', 0);
    end if;
    if v_cap < 1 then
      update screening_v2.ashby_sync_checkpoints
         set recovery_started_at = p_now, recovery_reason = p_start_reason, recovery_enqueued = 0, updated_at = p_now
       where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
      return jsonb_build_object('status', 'exhausted', 'recovery_enqueued', 0);
    end if;
    update screening_v2.ashby_sync_checkpoints
       set recovery_started_at = p_now, recovery_reason = p_start_reason, recovery_enqueued = 1, updated_at = p_now
     where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
    return jsonb_build_object('status', 'reserved', 'recovery_enqueued', 1);
  end if;

  if v_row.recovery_enqueued >= v_cap then
    return jsonb_build_object('status', 'exhausted', 'recovery_enqueued', v_row.recovery_enqueued);
  end if;
  if v_units = 0 then
    return jsonb_build_object('status', 'open', 'recovery_enqueued', v_row.recovery_enqueued);
  end if;
  update screening_v2.ashby_sync_checkpoints
     set recovery_enqueued = recovery_enqueued + 1, updated_at = p_now
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
  return jsonb_build_object('status', 'reserved', 'recovery_enqueued', v_row.recovery_enqueued + 1);
end;
$$;

revoke all on function screening_v2.reserve_ashby_recovery_enqueue(text, integer, text, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.reserve_ashby_recovery_enqueue(text, integer, text, integer, timestamptz)
  to service_role;

comment on function screening_v2.reserve_ashby_recovery_enqueue is
  'M045 S1: the hard recovery cap. Reserve one unit before the reconcile hands a row to the receipt '
  'RPC while a recovery generation is open; exhausted at p_cap. Writes only when a unit is taken or '
  'a generation opens or closes. Service-role-only.';

create or replace function screening_v2.end_ashby_recovery(
  p_checkpoint_key text,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_count integer;
begin
  if p_checkpoint_key is null or length(p_checkpoint_key) < 1 or length(p_checkpoint_key) > 128 then
    return jsonb_build_object('status', 'invalid_checkpoint_key');
  end if;
  select recovery_enqueued into v_count
    from screening_v2.ashby_sync_checkpoints
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key
     and recovery_started_at is not null
   for update;
  if not found then
    return jsonb_build_object('status', 'not_in_recovery');
  end if;
  update screening_v2.ashby_sync_checkpoints
     set recovery_started_at = null, recovery_reason = null, recovery_enqueued = 0, updated_at = p_now
   where provider = 'ashby' and checkpoint_key = p_checkpoint_key;
  return jsonb_build_object('status', 'cleared', 'recovery_enqueued', v_count);
end;
$$;

revoke all on function screening_v2.end_ashby_recovery(text, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.end_ashby_recovery(text, timestamptz)
  to service_role;

comment on function screening_v2.end_ashby_recovery is
  'M045 S1: close the recovery generation after a sweep DRAINED. No write when none is open. '
  'Service-role-only.';

notify pgrst, 'reload schema';
