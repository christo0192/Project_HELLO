-- =====================================================================
-- 0167: Ashby partner API, part B slice S3: the start moves to /book.
--
-- WHAT THIS IS. Slice S3 switches assessment.start from part A's browser
-- start (0165, partner_start_r1_assessment: a round and a 72-hour capacity
-- hold at start) to the /book invitation start of 0166
-- (partner_start_r1_invitation: no round, no hold; the candidate books on
-- /book). The API no longer calls the browser start, so this file:
--
--   1. RETIRES the browser start (ruling R6): service_role loses EXECUTE on
--      partner_start_r1_assessment. Its body stays as forward-only history;
--      nothing but the function owner can call it.
--   2. ADDS partner_mail_release (ruling N1): puts a claimed (`sending`)
--      invitation mail back to `pending` and gives back the attempt the
--      claim counted, never below zero. The mail worker calls it on every
--      deferral that happens after a claim (the daily-cap race, a provider
--      429 with Retry-After), so a wait neither spends one of the row's ten
--      attempts nor ages it into `outcome_unknown` after 20 hours although
--      nothing was sent.
--
-- R7: nothing outside the partner lane is created, altered or replaced. No
-- table, column, trigger or policy changes; no row is written here.
--
-- POSTURE (0165/0166): SECURITY DEFINER, search_path pinned, executable by
-- service_role only, closed jsonb answers (ids, codes and numbers only).
-- Forward-only and re-runnable: CREATE OR REPLACE; REVOKE and GRANT repeat
-- without error.
-- =====================================================================

-- ═══════════════════════════════════════════════════════════════════════
-- 1. The browser start is retired (R6)
-- ═══════════════════════════════════════════════════════════════════════
revoke execute on function screening_v2.partner_start_r1_assessment(uuid, uuid, text, text, text, text, text, text, text, text, timestamptz, boolean, timestamptz)
  from service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. partner_mail_release: a claimed mail goes back to pending (N1)
-- ═══════════════════════════════════════════════════════════════════════
-- sending -> pending, attempts - 1 (never below 0), updated_at = p_now. Any other status answers
-- not_sending with the row's status and changes nothing (a settled row is never reopened). Writes
-- no job: the worker defers its own job, which comes back after the delay.

create or replace function screening_v2.partner_mail_release(
  p_outbox_id uuid,
  p_now       timestamptz default now()
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$
declare
  v_o        screening_v2.partner_mail_outbox%rowtype;
  v_attempts integer;
begin
  if p_outbox_id is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into v_o from screening_v2.partner_mail_outbox where id = p_outbox_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_o.status <> 'sending' then
    return jsonb_build_object('status', 'not_sending', 'outbox_status', v_o.status);
  end if;
  v_attempts := greatest(v_o.attempts - 1, 0);
  update screening_v2.partner_mail_outbox
     set status = 'pending', attempts = v_attempts, updated_at = p_now
   where id = v_o.id;
  return jsonb_build_object('status', 'ok', 'outbox_status', 'pending', 'attempts', v_attempts);
end;
$$;

comment on function screening_v2.partner_mail_release(uuid, timestamptz) is
  'HIKU mail worker: a claimed (sending) invitation mail back to pending, giving back the attempt the '
  'claim counted (never below zero), when the worker defers after a claim. Codes and numbers only.';

revoke all on function screening_v2.partner_mail_release(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.partner_mail_release(uuid, timestamptz)
  to service_role;
