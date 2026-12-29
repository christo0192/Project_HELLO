-- 0262: the three functions that empty a table, called as the API calls them. Run it as `authenticator`, the
-- login of the API's connections, which loads `safeupdate`. One transaction, rolled back.
begin;

-- The control: this session does refuse a delete without a condition. Without it the rest proves nothing.
create temporary table bounded_deletes_control (a integer) on commit drop;
do $$
begin
  begin
    delete from bounded_deletes_control;
  exception when others then
    if sqlerrm like '%requires a WHERE clause%' then return; end if;
    raise;
  end;
  raise exception 'bounded_deletes FAIL: this session does not refuse a delete without a condition';
end;
$$;

set local role service_role;
do $$
declare
  v_purged jsonb;
  v_off jsonb;
begin
  -- Twice: the second answer is the number of wrong counts the first one left.
  perform screening_v2.candidate_list_cube_rebuild();
  if screening_v2.candidate_list_cube_rebuild() <> 0 then
    raise exception 'bounded_deletes FAIL: the rebuilt counts differ from the facts';
  end if;
  v_purged := screening_v2.ashby_ta_feedback_purge();
  if not v_purged ?& array['feedback', 'notes', 'sync_rows'] then
    raise exception 'bounded_deletes FAIL: the purge answered %', v_purged;
  end if;
  v_off := screening_v2.impact_facts_disarm();
  if v_off ->> 'status' is distinct from 'disarmed' then
    raise exception 'bounded_deletes FAIL: the switch-off answered %', v_off;
  end if;
end;
$$;

rollback;
