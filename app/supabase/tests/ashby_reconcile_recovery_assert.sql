-- M045 S1: Ashby reconcile recovery (migration *_ashby_reconcile_recovery.sql), against the complete
-- migration chain. Made-up ids only. The whole file runs in one transaction and is rolled back.
--
--   A. ashby_receipt_states agrees with record_ashby_event_receipt's re-drive decision for every
--      receipt status (absent, received, processing, processed, failed, ignored) times every job
--      state (none, pending, active, delayed, completed, failed).
--   B. block_ashby_sync / unblock_ashby_sync: entry, the back-off 2, 4, 8, 16, 32, 60, 60 minutes,
--      no write when not blocked, one write to clear.
--   C. request_ashby_token_resync: one full resync per window, refused (no write) inside it.
--   D. set_ashby_reconcile_stall: writes and audits only on a change.
--   E. Privileges: service_role only.

begin;

-- ── A ──────────────────────────────────────────────────────────────────
do $$
declare
  v_receipt   text;
  v_job       text;
  v_n         integer := 0;
  v_wid       text;
  v_key       text;
  v_states    jsonb;
  v_row       jsonb;
  v_record    jsonb;
  v_handled   boolean;
begin
  foreach v_receipt in array array['absent', 'received', 'processing', 'processed', 'failed', 'ignored'] loop
    foreach v_job in array array['none', 'pending', 'active', 'delayed', 'completed', 'failed'] loop
      v_n := v_n + 1;
      v_wid := 'stage:s1-fixture-app-' || v_n || ':s1-fixture-stage';
      v_key := 'ashby:signal:candidateStageChange:' || v_wid;
      if v_receipt <> 'absent' then
        insert into screening_v2.ashby_event_receipts (provider, webhook_action_id, action, status, metadata)
        values ('ashby', v_wid, 'candidateStageChange', v_receipt, '{"source":"webhook"}'::jsonb);
      end if;
      if v_job <> 'none' then
        insert into screening_v2.job_queue (name, payload, status, dedup_key)
        values ('ashby.signal', '{}'::jsonb, v_job, v_key);
      end if;

      v_states := screening_v2.ashby_receipt_states('candidateStageChange', array[v_wid], array[v_key]);
      if v_states->>'status' <> 'ok' or jsonb_array_length(v_states->'rows') <> 1 then
        raise exception 'A: unexpected states answer for % x %: %', v_receipt, v_job, v_states;
      end if;
      v_row := v_states->'rows'->0;
      if v_row->>'webhook_action_id' <> v_wid then
        raise exception 'A: wrong row for % x %', v_receipt, v_job;
      end if;
      if (v_row->>'status') is distinct from (case when v_receipt = 'absent' then null else v_receipt end) then
        raise exception 'A: status % for % x %', v_row->>'status', v_receipt, v_job;
      end if;
      if (v_row->>'live_job')::boolean <> (v_job in ('pending', 'active', 'delayed')) then
        raise exception 'A: live_job % for % x %', v_row->>'live_job', v_receipt, v_job;
      end if;

      -- The API skips a row only when a receipt exists AND (it is terminal OR a live job exists).
      v_handled := v_row->>'status' is not null
        and (coalesce((v_row->>'status') in ('processed', 'ignored', 'failed'), false) or (v_row->>'live_job')::boolean);

      -- The receipt RPC must agree: a row the API calls handled never enqueues; a row it would
      -- re-drive with no receipt and no live job enqueues exactly one job.
      v_record := screening_v2.record_ashby_event_receipt(
        v_wid, 'candidateStageChange', '{"source":"reconcile"}'::jsonb, true, 'ashby.signal', v_key,
        jsonb_build_object('provider', 'ashby', 'webhookActionId', v_wid), 5);
      if v_handled and (v_record->>'enqueued')::boolean then
        raise exception 'A: % x % is handled but the receipt RPC enqueued', v_receipt, v_job;
      end if;
      -- Work done or queued (by the same two facts) means no enqueue; anything else re-drives.
      if (coalesce((v_row->>'status') in ('processed', 'ignored', 'failed'), false) or (v_row->>'live_job')::boolean)
         = (v_record->>'enqueued')::boolean then
        raise exception 'A: % x %: states % but the receipt RPC enqueued=%', v_receipt, v_job, v_row, v_record->>'enqueued';
      end if;
      if (v_record->>'work_pending')::boolean is not true then
        raise exception 'A: % x % left no durable work', v_receipt, v_job;
      end if;
    end loop;
  end loop;

  -- Bounds: mismatched arrays and more than 100 ids are refused without reading.
  if (screening_v2.ashby_receipt_states('candidateStageChange', array['a', 'b'], array['k']))->>'status' <> 'invalid_input' then
    raise exception 'A: mismatched arrays accepted';
  end if;
  if (screening_v2.ashby_receipt_states('candidateStageChange',
        array(select 'x' || g from generate_series(1, 101) g),
        array(select 'k' || g from generate_series(1, 101) g)))->>'status' <> 'too_many' then
    raise exception 'A: 101 ids accepted';
  end if;
  if (screening_v2.ashby_receipt_states('candidateStageChange', array[]::text[], array[]::text[]))->'rows' <> '[]'::jsonb then
    raise exception 'A: empty input did not answer an empty list';
  end if;
  raise notice 'A: ashby_receipt_states agrees with record_ashby_event_receipt on % cases', v_n;
end;
$$;

-- ── B ──────────────────────────────────────────────────────────────────
do $$
declare
  v_key     text := 's1-fixture-stream-b';
  v_now     timestamptz := '2026-12-11T10:00:00Z';
  v_r       jsonb;
  v_minutes integer[] := array[2, 4, 8, 16, 32, 60, 60];
  v_i       integer;
  v_xmin    xid;
  v_row     screening_v2.ashby_sync_checkpoints%rowtype;
begin
  insert into screening_v2.ashby_sync_checkpoints (provider, checkpoint_key, status) values ('ashby', v_key, 'idle');

  -- Not blocked: unblock writes nothing.
  select xmin into v_xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
  v_r := screening_v2.unblock_ashby_sync(v_key, v_now);
  if v_r->>'status' <> 'not_blocked' then raise exception 'B: unblock on a clear stream: %', v_r; end if;
  if (select xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key) <> v_xmin then
    raise exception 'B: unblock wrote to a stream that was not blocked';
  end if;

  for v_i in 1..7 loop
    v_r := screening_v2.block_ashby_sync(v_key, 'missing_endpoint_permission', v_now);
    if v_r->>'status' <> (case when v_i = 1 then 'entered' else 'retry_scheduled' end) then
      raise exception 'B: attempt % status %', v_i, v_r;
    end if;
    select * into v_row from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
    if v_row.next_retry_at <> v_now + make_interval(mins => v_minutes[v_i]) then
      raise exception 'B: attempt % retries at % (expected + % min)', v_i, v_row.next_retry_at, v_minutes[v_i];
    end if;
    if v_row.blocked_since <> '2026-12-11T10:00:00Z'::timestamptz or v_row.blocked_attempts <> v_i
       or v_row.blocked_code <> 'missing_endpoint_permission' then
      raise exception 'B: attempt % row %', v_i, row_to_json(v_row);
    end if;
    v_now := v_row.next_retry_at;
  end loop;

  -- Unsafe codes are refused.
  if (screening_v2.block_ashby_sync(v_key, 'has a space', v_now))->>'status' <> 'invalid_code' then
    raise exception 'B: unsafe code accepted';
  end if;

  v_r := screening_v2.unblock_ashby_sync(v_key, v_now);
  if v_r->>'status' <> 'cleared' then raise exception 'B: unblock %', v_r; end if;
  select * into v_row from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
  if v_row.blocked_code is not null or v_row.blocked_since is not null or v_row.next_retry_at is not null
     or v_row.blocked_attempts <> 0 then
    raise exception 'B: unblock left state behind';
  end if;
  -- A second unblock is a no-op again.
  select xmin into v_xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
  if (screening_v2.unblock_ashby_sync(v_key, v_now))->>'status' <> 'not_blocked'
     or (select xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key) <> v_xmin then
    raise exception 'B: second unblock wrote';
  end if;
  raise notice 'B: block back-off and unblock ok';
end;
$$;

-- ── C ──────────────────────────────────────────────────────────────────
do $$
declare
  v_key   text := 's1-fixture-stream-c';
  v_now   timestamptz := '2026-12-11T10:00:00Z';
  v_r     jsonb;
  v_row   screening_v2.ashby_sync_checkpoints%rowtype;
  v_epoch bigint;
  v_xmin  xid;
begin
  insert into screening_v2.ashby_sync_checkpoints
    (provider, checkpoint_key, status, sync_token, token_issued_at, resync_cursor, resync_cursor_epoch, resync_epoch)
  values ('ashby', v_key, 'idle', 'fixture-token', v_now - interval '10 days', 'fixture-cursor', 3, 3);

  if (screening_v2.request_ashby_token_resync(v_key, 'something_else', 21600, v_now))->>'status' <> 'invalid_code' then
    raise exception 'C: a non-token code was accepted';
  end if;

  v_r := screening_v2.request_ashby_token_resync(v_key, 'incremental_sync_too_large', 21600, v_now);
  if v_r->>'status' <> 'requested' then raise exception 'C: first request %', v_r; end if;
  select * into v_row from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
  if v_row.sync_token is not null or v_row.status <> 'full_resync_required' or v_row.resync_cursor is not null
     or v_row.full_resync_reason <> 'incremental_sync_too_large' or v_row.resync_epoch <> 4
     or v_row.token_resync_code <> 'incremental_sync_too_large' or v_row.token_resync_at <> v_now then
    raise exception 'C: after the request %', row_to_json(v_row);
  end if;

  -- Inside the window: refused, nothing written.
  select xmin, resync_epoch into v_xmin, v_epoch from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
  v_r := screening_v2.request_ashby_token_resync(v_key, 'sync_token_invalid', 21600, v_now + interval '5 hours');
  if v_r->>'status' <> 'suppressed' then raise exception 'C: second request inside the window %', v_r; end if;
  if (select xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key) <> v_xmin then
    raise exception 'C: a suppressed request wrote';
  end if;

  -- The guard survives the full sync completing (advance clears full_resync_reason, not token_resync_at).
  update screening_v2.ashby_sync_checkpoints
     set status = 'idle', full_resync_reason = null, sync_token = 'fixture-token-2', token_issued_at = v_now
   where checkpoint_key = v_key;
  if (screening_v2.request_ashby_token_resync(v_key, 'sync_token_invalid', 21600, v_now + interval '5 hours'))->>'status' <> 'suppressed' then
    raise exception 'C: the guard did not survive a completed sync';
  end if;

  -- After the window: allowed again.
  v_r := screening_v2.request_ashby_token_resync(v_key, 'sync_token_expired', 21600, v_now + interval '7 hours');
  if v_r->>'status' <> 'requested' then raise exception 'C: request after the window %', v_r; end if;
  select * into v_row from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
  if v_row.resync_epoch <> v_epoch + 1 or v_row.full_resync_reason <> 'sync_token_expired' then
    raise exception 'C: after the window %', row_to_json(v_row);
  end if;
  raise notice 'C: token resync loop guard ok';
end;
$$;

-- ── D ──────────────────────────────────────────────────────────────────
do $$
declare
  v_key    text := 's1-fixture-stream-d';
  v_now    timestamptz := '2026-12-11T10:00:00Z';
  v_r      jsonb;
  v_audits integer;
  v_xmin   xid;
  v_meta   jsonb;
begin
  insert into screening_v2.ashby_sync_checkpoints (provider, checkpoint_key, status, no_progress_runs)
  values ('ashby', v_key, 'idle', 3);

  select count(*) into v_audits from screening_v2.audit_events where target_id = v_key;
  if v_audits <> 0 then raise exception 'D: fixture not clean'; end if;

  -- Nothing to clear: no write, no audit.
  select xmin into v_xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
  if (screening_v2.set_ashby_reconcile_stall(v_key, false, null, null, v_now))->>'status' <> 'unchanged'
     or (select xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key) <> v_xmin then
    raise exception 'D: clearing a clear stream wrote';
  end if;

  if (screening_v2.set_ashby_reconcile_stall(v_key, true, 'whatever', null, v_now))->>'status' <> 'invalid_reason' then
    raise exception 'D: an unknown reason was accepted';
  end if;

  v_r := screening_v2.set_ashby_reconcile_stall(v_key, true, 'not_advancing', 'history_unavailable', v_now);
  if v_r->>'status' <> 'entered' then raise exception 'D: entry %', v_r; end if;
  -- Second entry while stalled: no write, no second audit.
  select xmin into v_xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key;
  v_r := screening_v2.set_ashby_reconcile_stall(v_key, true, 'blocked', 'x', v_now + interval '1 minute');
  if v_r->>'status' <> 'unchanged'
     or (select xmin from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key) <> v_xmin then
    raise exception 'D: a second entry wrote';
  end if;
  select count(*) into v_audits from screening_v2.audit_events where target_id = v_key;
  if v_audits <> 1 then raise exception 'D: % audit rows after entry', v_audits; end if;
  select metadata into v_meta from screening_v2.audit_events where target_id = v_key;
  if v_meta->>'stage' <> 'stalled' or v_meta->>'reason' <> 'not_advancing' or v_meta->>'code' <> 'history_unavailable' then
    raise exception 'D: entry audit %', v_meta;
  end if;

  v_r := screening_v2.set_ashby_reconcile_stall(v_key, false, null, null, v_now + interval '20 minutes');
  if v_r->>'status' <> 'cleared' or (v_r->>'episode_sec')::integer <> 1200 then
    raise exception 'D: clear %', v_r;
  end if;
  select count(*) into v_audits from screening_v2.audit_events where target_id = v_key;
  if v_audits <> 2 then raise exception 'D: % audit rows after recovery', v_audits; end if;
  if exists (select 1 from screening_v2.ashby_sync_checkpoints where checkpoint_key = v_key and stalled_since is not null) then
    raise exception 'D: the episode did not close';
  end if;
  if exists (select 1 from screening_v2.audit_events where target_id = v_key
              and (action <> 'resource_update' or actor_type <> 'system' or target_type <> 'ashby_sync_checkpoint')) then
    raise exception 'D: audit row shape';
  end if;
  raise notice 'D: stall episode writes and audits on change only';
end;
$$;

-- ── E ──────────────────────────────────────────────────────────────────
do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'screening_v2.ashby_receipt_states(text, text[], text[])',
    'screening_v2.block_ashby_sync(text, text, timestamptz)',
    'screening_v2.unblock_ashby_sync(text, timestamptz)',
    'screening_v2.request_ashby_token_resync(text, text, integer, timestamptz)',
    'screening_v2.set_ashby_reconcile_stall(text, boolean, text, text, timestamptz)'
  ] loop
    if has_function_privilege('anon', v_fn, 'execute') or has_function_privilege('authenticated', v_fn, 'execute') then
      raise exception 'E: % is executable by a browser role', v_fn;
    end if;
    if not has_function_privilege('service_role', v_fn, 'execute') then
      raise exception 'E: % is not executable by service_role', v_fn;
    end if;
  end loop;
  raise notice 'E: privileges ok';
end;
$$;

rollback;
