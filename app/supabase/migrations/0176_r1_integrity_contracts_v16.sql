-- 0176 (M044 A7, R1 Meet integrity watcher, contracts version 1.6; dark): the database half of
-- rulings R27, R28 and R30.
--
-- WHY. Three small contract additions the reviews of PR #547, #549 and #552 asked for:
--   R27  a watcher socket that dies (machine stop, network loss) leaves its open LIVE flags open for
--        ever: its own `/flags/end` carries the old epoch and the fence refuses it (409 stale_epoch),
--        and a dead machine sends nothing. So the bind that raises the epoch ends them itself, in the
--        SAME transaction as the raise: a crash between the two cannot leave them open.
--   R28  the watcher caps each rule at 50 episodes per call, but a new socket started counting at 0;
--        the bind answer now carries how many LIVE flags the booking already has per rule from its
--        earlier epochs (one bounded, indexed aggregate).
--   R30  two optional health counters from the watcher: the worst event-loop lag and the background
--        tasks that died.
--
-- WHAT.
--   §1 r1_integrity_health gains loop_lag_max_ms and task_failures: nullable integers, 0..2e9, like
--      every other counter (null = never sent). The API keeps the row's maximum of loop_lag_max_ms
--      (the watcher sends the worst lag of each 60 s window) and the latest task_failures (the
--      watcher sends its process total); the staff read takes the maximum and the sum across a
--      booking's epoch rows.
--   §2 r1_integrity_bind (0173) is replaced with the same signature, the same answers and the same
--      privileges. One addition on a bind with p_new_socket that raised the epoch: every still-open
--      LIVE flag of that booking written by an OLDER socket epoch is ended, with
--      ended_at = greatest(p_now, started_at) (0173's chk_r1_integrity_flags_order: a watcher clock
--      ahead of ours may have started it after p_now) and measured.ended_by = 'superseded' (the word
--      is the watcher's own, R29). Untouched: post-call flags (origin post_call, epoch null), the
--      API-made participant_joined flags (epoch null: the API ends them from the call's leave events),
--      flags of the new epoch, and flags already ended. The rule, the start, the evidence, Lexy's
--      fields and the thresholds never change; the update stays inside 0173's narrow update rule
--      (measured only together with ended_at going from null to a time). A measured document that
--      would reach 0173's 4 KB bound with the word added is ended without it (the end is what matters;
--      such a document cannot occur from the API, whose wire bound is the same 4 KB with at most 40
--      short keys). Idempotent: a second raise finds nothing open of an older epoch.
--   §3 r1_integrity_rule_counts(booking, epoch): {"<rule_id>": n} of the booking's LIVE flags written
--      by a socket epoch below p_epoch (rules with none omitted; {} when none, and for null input).
--      One aggregate over idx_r1_integrity_flags_booking; at most 12 keys. Read only.
--   §90 privileges: r1_integrity_bind keeps exactly 0173's (re-stated); r1_integrity_rule_counts is
--      service_role only. RLS, table grants and every other function are unchanged.
--
-- ADDITIVE AND RE-RUNNABLE. Two nullable columns (`add column if not exists`: a catalog change, no
-- rewrite, no row written), one function replaced with the same signature (`create or replace`), one
-- new read-only function. No CHECK, trigger, index or grant of a table changes. The API before this
-- file keeps working on it: the bind answer is byte-for-byte the same document {status, epoch}, the
-- new columns are nullable and no old code path writes or requires them. The API after it needs it
-- (it selects the two health columns and calls r1_integrity_rule_counts): apply 0176 before the API.
-- Nothing here reads or writes a status, a score or a verdict.
set local lock_timeout = '10s';

-- ---------------------------------------------------------------------------------------------
-- §1. Health counters (R30)
-- ---------------------------------------------------------------------------------------------
alter table screening_v2.r1_integrity_health
  add column if not exists loop_lag_max_ms integer check (loop_lag_max_ms between 0 and 2000000000),
  add column if not exists task_failures integer check (task_failures between 0 and 2000000000);

comment on column screening_v2.r1_integrity_health.loop_lag_max_ms is
  'M044 contracts 1.6 R30: the worst event-loop wake-up delay the watcher reported for this socket epoch (the maximum the API kept), ms. Null = never sent.';
comment on column screening_v2.r1_integrity_health.task_failures is
  'M044 contracts 1.6 R30: the watcher process''s background tasks that died with an exception (its latest total). Null = never sent.';

-- ---------------------------------------------------------------------------------------------
-- §2. r1_integrity_bind: a raised epoch ends the older sockets' open live flags (R27)
-- ---------------------------------------------------------------------------------------------
-- 0173's function with one addition (marked R27). Answers are unchanged: {status: ok | stale_epoch |
-- invalid_request, epoch}.
create or replace function screening_v2.r1_integrity_bind(
  p_booking_id uuid,
  p_recall_bot_id uuid,
  p_new_socket boolean,
  p_epoch integer,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.r1_integrity_bindings%rowtype;
begin
  if p_booking_id is null or p_recall_bot_id is null or p_now is null
     or (p_new_socket is true) = (p_epoch is not null) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_new_socket then
    insert into screening_v2.r1_integrity_bindings as b (booking_id, recall_bot_id, epoch, bound_at, updated_at)
    values (p_booking_id, p_recall_bot_id, 1, p_now, p_now)
    on conflict (booking_id) do update
      set epoch = b.epoch + 1, recall_bot_id = excluded.recall_bot_id,
          bound_at = excluded.bound_at, updated_at = excluded.updated_at
    returning * into v_row;
    -- R27: the older sockets' open LIVE flags end now, in this transaction (the binding row is
    -- locked by the upsert above, so a write of an older socket is already fenced out).
    update screening_v2.r1_integrity_flags f
       set ended_at = greatest(p_now, f.started_at),
           measured = case
             when octet_length((f.measured || '{"ended_by":"superseded"}'::jsonb)::text) < 4096
               then f.measured || '{"ended_by":"superseded"}'::jsonb
             else f.measured
           end
     where f.booking_id = p_booking_id
       and f.origin = 'live'
       and f.epoch is not null
       and f.epoch < v_row.epoch
       and f.ended_at is null;
    return jsonb_build_object('status', 'ok', 'epoch', v_row.epoch);
  end if;
  select * into v_row from screening_v2.r1_integrity_bindings b where b.booking_id = p_booking_id for share;
  if not found or v_row.epoch <> p_epoch or v_row.recall_bot_id <> p_recall_bot_id then
    return jsonb_build_object('status', 'stale_epoch');
  end if;
  return jsonb_build_object('status', 'ok', 'epoch', v_row.epoch);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- §3. r1_integrity_rule_counts (R28)
-- ---------------------------------------------------------------------------------------------
create or replace function screening_v2.r1_integrity_rule_counts(p_booking_id uuid, p_epoch integer)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(jsonb_object_agg(c.rule_id, c.n), '{}'::jsonb)
    from (select f.rule_id, count(*)::integer as n
            from screening_v2.r1_integrity_flags f
           where f.booking_id = p_booking_id
             and f.origin = 'live'
             and f.epoch is not null
             and f.epoch < p_epoch
           group by f.rule_id) c
$$;

-- ---------------------------------------------------------------------------------------------
-- §90. Privileges and comments
-- ---------------------------------------------------------------------------------------------
revoke all on function screening_v2.r1_integrity_bind(uuid, uuid, boolean, integer, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.r1_integrity_bind(uuid, uuid, boolean, integer, timestamptz) to service_role;
revoke all on function screening_v2.r1_integrity_rule_counts(uuid, integer) from public, anon, authenticated;
grant execute on function screening_v2.r1_integrity_rule_counts(uuid, integer) to service_role;

comment on function screening_v2.r1_integrity_bind(uuid, uuid, boolean, integer, timestamptz) is
  'M044 S02 + contracts 1.6 R27: the watcher''s socket lease of one booking; a raised epoch ends the older sockets'' open live flags (ended_by superseded) in the same transaction.';
comment on function screening_v2.r1_integrity_rule_counts(uuid, integer) is
  'M044 contracts 1.6 R28: the booking''s live flags per rule written by socket epochs below p_epoch. Read only.';

notify pgrst, 'reload schema';
