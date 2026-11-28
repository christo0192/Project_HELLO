-- M035 S05 fix: serialize calendar operations across machines. 0145 is reserved for S10.
set local lock_timeout = '10s';
-- No change to updated_at: it dates status changes, not calendar bookkeeping.
alter table screening_v2.r1_meet_bookings
  add column calendar_sync_owner uuid,
  add column calendar_sync_until timestamptz;

-- The lease bounds database mutations. Google If-Match fences a sender that outlives its lease.
-- The expected slot/state also guards a move or delivery between a maintenance read and failure.
create or replace function screening_v2.r1_meet_public_calendar_fence(
  p_booking_id uuid, p_owner uuid, p_action text, p_now timestamptz,
  p_start_at timestamptz default null, p_move_count integer default null,
  p_status text default null, p_calendar_state text default null, p_digest text default null
)
returns jsonb language plpgsql security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  b screening_v2.r1_meet_bookings%rowtype;
begin
  if p_booking_id is null or p_owner is null or p_now is null
     or p_action is null or p_action not in ('claim', 'release', 'check', 'digest', 'fail') then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into b from screening_v2.r1_meet_bookings where id = p_booking_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if b.source <> 'public_page' then return jsonb_build_object('status', 'not_public'); end if;
  if p_action = 'claim' then
    if b.calendar_sync_owner is not null and b.calendar_sync_until > p_now then
      return jsonb_build_object('status', 'busy');
    end if;
    update screening_v2.r1_meet_bookings
      set calendar_sync_owner = p_owner, calendar_sync_until = p_now + interval '120 seconds'
      where id = b.id;
    return jsonb_build_object('status', 'ok');
  end if;
  if b.calendar_sync_owner is distinct from p_owner then return jsonb_build_object('status', 'stale'); end if;
  if p_action = 'release' then
    update screening_v2.r1_meet_bookings set calendar_sync_owner = null, calendar_sync_until = null where id = b.id;
    return jsonb_build_object('status', 'ok');
  end if;
  if b.calendar_sync_until <= p_now or b.calendar_sync_until is null
     or b.start_at is distinct from p_start_at or b.move_count is distinct from p_move_count
     or b.status is distinct from p_status or b.calendar_state is distinct from p_calendar_state then
    return jsonb_build_object('status', 'stale');
  end if;
  if p_action = 'digest' then
    if p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then return jsonb_build_object('status', 'invalid_request'); end if;
    if b.status in ('completed', 'cancelled', 'failed', 'drained') then return jsonb_build_object('status', 'stale'); end if;
    update screening_v2.r1_meet_bookings set manage_token_digest = p_digest where id = b.id;
  elsif p_action = 'fail' then
    if b.status not in ('pending', 'blocked', 'bot_scheduled') then return jsonb_build_object('status', 'stale'); end if;
    -- The original transition clears unused tickets, returns the held bot, and fires terminal triggers.
    return screening_v2.r1_meet_transition_booking(b.id, b.status, 'failed', 'invite_undeliverable', p_now);
  end if;
  return jsonb_build_object('status', 'ok');
end;
$$;
revoke all on function screening_v2.r1_meet_public_calendar_fence(uuid, uuid, text, timestamptz, timestamptz, integer, text, text, text)
  from public, anon, authenticated;
grant execute on function screening_v2.r1_meet_public_calendar_fence(uuid, uuid, text, timestamptz, timestamptz, integer, text, text, text)
  to service_role;
comment on function screening_v2.r1_meet_public_calendar_fence(uuid, uuid, text, timestamptz, timestamptz, integer, text, text, text) is
  'Internal public calendar lease and generation fence. ok | busy | stale | not_found | not_public | invalid_request. fail returns the guarded booking transition answer. No PII or raw token.';

notify pgrst, 'reload schema';
