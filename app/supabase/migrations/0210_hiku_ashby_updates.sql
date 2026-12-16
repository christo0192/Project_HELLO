-- =====================================================================
-- 0210: Ashby partner API, part B slice S6: status and results back to Ashby.
--
-- WHAT THIS IS. The update sender (api/src/integrations/ashby-partner/
-- update-worker.ts) tells the customer's Ashby what a HIKU assessment looks
-- like now (assessment.update). It reads the assessment through
-- partner_assessment_view (0166) and needs three small writes, each scoped by
-- the connection id and each one statement under the row lock:
--
--   1. partner_update_record_sent: what Ashby was last told (view code, digest
--      of the body, sent time), the failure mark cleared, and for a result or a
--      "not scored" the assessment completed (frees the live cap). One
--      transaction, so a sent result can never be recorded without its state.
--   2. partner_update_record_failed: the last rejected or key-failed send,
--      answering whether it is the FIRST failure since the last success (the
--      sender alerts once, not on every retry).
--   3. partner_requeue_failed_updates: the backstop (design 5.3 step 2) the
--      0166 reconcile pass does not cover: an assessment whose last send
--      failed at least an hour ago gets one ashby-partner-update job again
--      (dedup 'ashby-partner:update:<id>', the same key every other producer
--      uses). Run by the partner runtime next to the reconcile pass.
--
-- R4: no trigger. R7: nothing outside the partner lane is created, altered or
-- replaced; the only rows written are partner_assessments rows and
-- ashby-partner-update jobs (as 0166 already does).
--
-- POSTURE (0165/0166/0167): SECURITY DEFINER, search_path pinned, executable
-- by service_role only, closed jsonb answers (ids, codes and numbers only).
-- Forward-only and re-runnable: CREATE OR REPLACE, IF NOT EXISTS; REVOKE and
-- GRANT repeat without error.
-- =====================================================================

-- ═══════════════════════════════════════════════════════════════════════
-- 1. The backstop's read: failed sends, oldest first
-- ═══════════════════════════════════════════════════════════════════════
create index if not exists idx_partner_assessments_update_failed
  on screening_v2.partner_assessments (ashby_failed_at, id)
  where ashby_failed_at is not null and channel = 'book';

-- ═══════════════════════════════════════════════════════════════════════
-- 2. partner_update_record_sent
-- ═══════════════════════════════════════════════════════════════════════
-- After Ashby answered success: ashby_view_code, ashby_view_digest, ashby_sent_at = p_now,
-- ashby_failed_at = null. p_complete (a result or "not scored"): a starting/active assessment
-- becomes completed (updated_at = p_now). Any other state is left as it is.

create or replace function screening_v2.partner_update_record_sent(
  p_connection_id uuid,
  p_assessment_id uuid,
  p_view_code     text,
  p_view_digest   text,
  p_complete      boolean,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a     screening_v2.partner_assessments%rowtype;
  v_state text;
begin
  if p_connection_id is null or p_assessment_id is null or p_complete is null
     or p_now is null or not isfinite(p_now)
     or p_view_code is null or p_view_code !~ '^[a-z_]{1,48}$'
     or p_view_digest is null or p_view_digest !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  v_state := case when p_complete and v_a.state in ('starting', 'active') then 'completed' else v_a.state end;
  update screening_v2.partner_assessments
     set ashby_view_code = p_view_code,
         ashby_view_digest = p_view_digest,
         ashby_sent_at = p_now,
         ashby_failed_at = null,
         state = v_state,
         updated_at = case when v_state is distinct from v_a.state then p_now else updated_at end
   where id = v_a.id and connection_id = p_connection_id;
  return jsonb_build_object('status', 'ok', 'state', v_state);
end;
$$;

comment on function screening_v2.partner_update_record_sent(uuid, uuid, text, text, boolean, timestamptz) is
  'HIKU Ashby update sender: records what Ashby was last told (view code, body digest, time), clears '
  'the failure mark and completes the assessment on a result. Scoped by connection; codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 3. partner_update_record_failed
-- ═══════════════════════════════════════════════════════════════════════
-- ashby_failed_at = p_now. `first` is true when the mark was empty before (the first failure since
-- the last success, or ever): the sender raises its alert only then.

create or replace function screening_v2.partner_update_record_failed(
  p_connection_id uuid,
  p_assessment_id uuid,
  p_now           timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_a screening_v2.partner_assessments%rowtype;
begin
  if p_connection_id is null or p_assessment_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_a from screening_v2.partner_assessments
   where id = p_assessment_id and connection_id = p_connection_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  update screening_v2.partner_assessments
     set ashby_failed_at = p_now
   where id = v_a.id and connection_id = p_connection_id;
  return jsonb_build_object('status', 'ok', 'first', v_a.ashby_failed_at is null);
end;
$$;

comment on function screening_v2.partner_update_record_failed(uuid, uuid, timestamptz) is
  'HIKU Ashby update sender: marks the last rejected or key-failed send and answers whether it is the '
  'first since the last success. Scoped by connection; codes only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 4. partner_requeue_failed_updates
-- ═══════════════════════════════════════════════════════════════════════
-- /book assessments whose last send failed at least an hour ago and that are open or changed in the
-- last 48 hours: one ashby-partner-update job each (ON CONFLICT DO NOTHING: a job already waiting
-- for the assessment is left alone). Oldest failure first, bounded by p_limit. Counts only.

create or replace function screening_v2.partner_requeue_failed_updates(
  p_now   timestamptz default now(),
  p_limit integer default 100
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_id      uuid;
  v_rows    integer;
  v_scanned integer := 0;
  v_queued  integer := 0;
begin
  if p_now is null or not isfinite(p_now) or p_limit is null or p_limit not between 1 and 1000 then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  for v_id in
    select a.id from screening_v2.partner_assessments a
     where a.channel = 'book'
       and a.ashby_failed_at is not null
       and a.ashby_failed_at <= p_now - interval '1 hour'
       and (a.state in ('starting', 'active') or a.updated_at >= p_now - interval '48 hours')
     order by a.ashby_failed_at, a.id
     limit p_limit
  loop
    v_scanned := v_scanned + 1;
    insert into screening_v2.job_queue (name, payload, dedup_key, max_attempts)
    values ('ashby-partner-update', jsonb_build_object('kind', 'update', 'assessment_id', v_id),
            'ashby-partner:update:' || v_id::text, 8)
    on conflict do nothing;
    get diagnostics v_rows = row_count;
    v_queued := v_queued + v_rows;
  end loop;
  return jsonb_build_object('status', 'ok', 'scanned', v_scanned, 'queued', v_queued);
end;
$$;

comment on function screening_v2.partner_requeue_failed_updates(timestamptz, integer) is
  'Partner runtime backstop: queues one ashby-partner-update job for each /book assessment whose last '
  'Ashby send failed at least an hour ago (open or changed in 48 h). Counts only.';

-- ═══════════════════════════════════════════════════════════════════════
-- 5. Function privileges: service_role only
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.partner_update_record_sent(uuid, uuid, text, text, boolean, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_update_record_sent(uuid, uuid, text, text, boolean, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_update_record_failed(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_update_record_failed(uuid, uuid, timestamptz)
  to service_role;
revoke all on function screening_v2.partner_requeue_failed_updates(timestamptz, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_requeue_failed_updates(timestamptz, integer)
  to service_role;
