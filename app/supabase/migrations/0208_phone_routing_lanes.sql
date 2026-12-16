-- 0208_phone_routing_lanes.sql
--
-- COLD / WARM CALL ROUTING (owner, 2026-12-16). New Lead is cold leads, called only by the job's
-- cold agent ("If there is no cold agent bot attached to that specific job role, or the job is not
-- live, or if it is live and the agent that we attached is not cold or no agents are attached, no
-- call should be made"), and only people newly added to New Lead. Hello Christy is called only by
-- the job's warm agent ("only warm calling bot should call that candidate"). An application that
-- moves between the two stages is not called and is shown as such. Three dials in total per cycle
-- (0199) stands. Releasing this with both switches off keeps today's calls running.
--
-- WHAT IT ADDS (nothing here writes a candidate, phone or Ashby row at apply time):
--   §1 ashby_job_mappings.cold_role_id / warm_role_id: an explicit agent per lane (FK, restrict).
--      The EFFECTIVE agent of a lane is the explicit one, else the job's own role_id when that
--      role's bot_type is the lane (so the live job already has its cold bot, and a job created
--      with one warm agent just works). It must exist, be active and carry the lane's bot_type.
--   §2 ashby_application_links.call_lane (null = Hello Christy, every existing row; 'cold' = New
--      Lead), written at insert and immutable; routing_block ('stage_conflict') and
--      routing_blocked_at, set once and never cleared. A trigger enforces both.
--   §3 phone_routing_control: the two switches in one row (both OFF), when each was last turned
--      on and first turned on (set once), the global New Lead stage ids (filled from the stage
--      catalogue by the switch-on and arm RPCs, never emptied) and a version for compare-and-set.
--   §4 phone_routing_events: append-only audit of switch, lane and test changes (ids and codes).
--   §5 phone_routing_test_passes: one Ashby candidate on one job and lane, for at most 12 hours.
--   §6 the routing rule, read by the dial gates:
--        lane of a link: 'cold' for a cold link; for a Hello Christy link 'warm' once Hello
--        Christy is GOVERNED (warm turned on at least once, or a warm test pass was ever armed for
--        this Ashby candidate on this job), else 'legacy' (today's rules, today's agent).
--        stage conflict: go-live = the earlier of the two first-on instants (null = no check at
--        all); the application has been in BOTH New Lead and Hello Christy and the later of its
--        latest entries into the two is at or after go-live. Every link, old ones included.
--        verdict: ok | stage_conflict | lane_off | lane_no_agent | lane_agent_type.
--        hand-over: a governed or cold row whose conversation has not begun is moved to the lane's
--        effective agent (engagement, candidate, its never-started sessions; a question set built
--        for a different template is marked failed so the call runs the new agent's template).
--   §7 the RPCs the API calls (ashby_cold_lanes, phone_route_role_for_link,
--      block_ashby_link_routing, set_phone_routing_switch, set_ashby_mapping_lanes,
--      arm_phone_routing_test, end_phone_routing_test, phone_routing_overview).
--   §8-§10 admit_phone_attempt (0199), ensure_ashby_phone_engagement (0130) and
--      phone_due_row_dialable (0186), each its NEWEST declaration byte for byte plus hunks marked
--      `-- ▼ 0208 <tag>` / `-- ▲ 0208 <tag>`. A line `-- was: <text>` inside a hunk is the one
--      original line that hunk replaces. Stripping every hunk (and restoring its `was:` line)
--      gives the newest body back exactly: phone-routing-migration.test.ts.
--
-- WITH BOTH SWITCHES OFF, NO PASS AND NO LANE AGENT every link is 'legacy', go-live is null, so
-- the verdict is 'ok', nothing is handed over, the ensure role check is the 0130 text, the
-- duplicate hold is the 0114 text, and the due read keeps every row it keeps today. Proven by the
-- strip test and by every existing phone suite on PGlite, plus phone_routing_assert.sql S1.
--
-- DIAL-TIME REFUSALS reuse statuses the due pass already treats as benign row refusals:
-- `mapping_not_enabled` with mapping_status = the verdict, and `engagement_terminal` (cancelled,
-- reason stage_conflict). A lane refusal of a cold dial also moves the row's next_eligible_at to at
-- least 15 minutes on (never earlier than it was), so blocked rows leave the head of the legacy due
-- read; the dialable read drops them by the same verdict. A reconnect is exempt from the switch and
-- agent checks; a conversation that has begun (session bound, reconnecting, or a callback the
-- candidate booked after consent) keeps the agent that started it while that agent is active.
--
-- DEPLOY: merge outside 09:00-21:00 IST. Function re-declarations take short catalog locks; the
-- link and mapping columns are nullable without a default (metadata-only); the checks are added
-- NOT VALID and validated (a scan of a small table). Forward-only, re-runnable.
-- ROLLBACK: before any switch is on, nothing behaves differently. After go-live the switches are
-- the kill: off stops that lane at once. Going back to today's rules after warm was first turned
-- on is a deliberate forward migration clearing warm_first_on_at.

set local lock_timeout = '10s';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §1. The lane agents on the job mapping.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.ashby_job_mappings
  add column if not exists cold_role_id uuid null references screening_v2.roles(id) on delete restrict,
  add column if not exists warm_role_id uuid null references screening_v2.roles(id) on delete restrict;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'chk_ashby_job_mappings_lane_agents_screening'
                    and conrelid = 'screening_v2.ashby_job_mappings'::regclass) then
    alter table screening_v2.ashby_job_mappings
      add constraint chk_ashby_job_mappings_lane_agents_screening
      check (mapping_kind = 'screening' or (cold_role_id is null and warm_role_id is null)) not valid;
  end if;
end;
$$;
alter table screening_v2.ashby_job_mappings
  validate constraint chk_ashby_job_mappings_lane_agents_screening;

comment on column screening_v2.ashby_job_mappings.cold_role_id is
  '0208: the agent that calls this job''s New Lead (cold) applications. Null = the job''s own '
  'role_id when that role is a cold agent, else no cold agent (nobody in New Lead is called).';
comment on column screening_v2.ashby_job_mappings.warm_role_id is
  '0208: the agent that calls this job''s Hello Christy applications once warm calling governs '
  'them. Null = the job''s own role_id when that role is a warm agent, else no warm agent.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §2. The lane and the routing block on the application link.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
alter table screening_v2.ashby_application_links
  add column if not exists call_lane          text null,
  add column if not exists routing_block      text null,
  add column if not exists routing_blocked_at timestamptz null;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'chk_ashby_application_links_call_lane'
                    and conrelid = 'screening_v2.ashby_application_links'::regclass) then
    alter table screening_v2.ashby_application_links
      add constraint chk_ashby_application_links_call_lane
      check (call_lane is null or call_lane = 'cold') not valid;
  end if;
  if not exists (select 1 from pg_constraint
                  where conname = 'chk_ashby_application_links_routing_block'
                    and conrelid = 'screening_v2.ashby_application_links'::regclass) then
    alter table screening_v2.ashby_application_links
      add constraint chk_ashby_application_links_routing_block
      check ((routing_block is null or routing_block = 'stage_conflict')
             and ((routing_block is null) = (routing_blocked_at is null))) not valid;
  end if;
end;
$$;
alter table screening_v2.ashby_application_links validate constraint chk_ashby_application_links_call_lane;
alter table screening_v2.ashby_application_links validate constraint chk_ashby_application_links_routing_block;

comment on column screening_v2.ashby_application_links.call_lane is
  '0208: null = a Hello Christy application (every row before 0208); cold = a New Lead lead, '
  'called only by the job''s cold agent. Written at insert, never changed.';
comment on column screening_v2.ashby_application_links.routing_block is
  '0208: stage_conflict = the application moved between New Lead and Hello Christy after routing '
  'went live; it is never called again. Set once, never cleared.';

create or replace function screening_v2.reject_ashby_link_routing_change()
returns trigger
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
begin
  if new.call_lane is distinct from old.call_lane then
    raise exception 'ashby_application_links.call_lane is fixed at import'
      using errcode = 'P0001';
  end if;
  if old.routing_block is not null
     and (new.routing_block is distinct from old.routing_block
          or new.routing_blocked_at is distinct from old.routing_blocked_at) then
    raise exception 'ashby_application_links.routing_block is never cleared or changed'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function screening_v2.reject_ashby_link_routing_change() from public, anon, authenticated;

create or replace trigger trg_ashby_links_routing_locked
  before update of call_lane, routing_block, routing_blocked_at
  on screening_v2.ashby_application_links
  for each row execute function screening_v2.reject_ashby_link_routing_change();

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §3. The two switches.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.phone_routing_control (
  control_key        text primary key default 'default',
  cold_on            boolean not null default false,
  warm_on            boolean not null default false,
  cold_on_at         timestamptz null,
  warm_on_at         timestamptz null,
  cold_first_on_at   timestamptz null,
  warm_first_on_at   timestamptz null,
  new_lead_ids text[] not null default '{}',
  version            integer not null default 1,
  updated_at         timestamptz not null default now(),
  updated_by         uuid null,
  constraint chk_phone_routing_control_key check (control_key = 'default'),
  constraint chk_phone_routing_control_version check (version >= 1),
  constraint chk_phone_routing_control_cold check (not cold_on or (cold_on_at is not null and cold_first_on_at is not null)),
  constraint chk_phone_routing_control_warm check (not warm_on or (warm_on_at is not null and warm_first_on_at is not null)),
  constraint chk_phone_routing_control_stages check (
    cardinality(new_lead_ids) <= 50
    and array_to_string(new_lead_ids, ',') ~ '^[A-Za-z0-9_.:,-]*$')
);

insert into screening_v2.phone_routing_control (control_key) values ('default')
on conflict (control_key) do nothing;

alter table screening_v2.phone_routing_control enable row level security;
revoke all on screening_v2.phone_routing_control from public, anon, authenticated;
grant select, insert, update on screening_v2.phone_routing_control to service_role;

comment on table screening_v2.phone_routing_control is
  '0208: the cold (New Lead) and warm (Hello Christy) calling switches, one row, both off by '
  'default. *_first_on_at is set once and never cleared: warm_first_on_at ends today''s rules for '
  'Hello Christy; the earlier of the two is routing go-live for the stage-conflict rule. '
  'new_lead_ids: the Ashby stage ids of every stage of type Lead titled New Lead, filled when a '
  'switch is turned on or a test is armed (named without "stage": no phone_ table carries a stage '
  'column, policy I15; it is read only, never used to move a stage). Written only by the 0208 '
  'RPCs. Service-role only.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §4. The audit of routing changes (append-only).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.phone_routing_events (
  id         uuid primary key default gen_random_uuid(),
  at         timestamptz not null default now(),
  actor_id   uuid not null,
  action     text not null,
  lane       text null,
  mapping_id uuid null,
  metadata   jsonb not null default '{}'::jsonb,
  constraint chk_phone_routing_events_action check (
    action in ('switch_on', 'switch_off', 'lanes_set', 'test_armed', 'test_ended')),
  constraint chk_phone_routing_events_lane check (lane is null or lane in ('cold', 'warm')),
  constraint chk_phone_routing_events_metadata check (
    jsonb_typeof(metadata) = 'object' and octet_length(metadata::text) <= 2048)
);

create index if not exists idx_phone_routing_events_at on screening_v2.phone_routing_events (at desc);

alter table screening_v2.phone_routing_events enable row level security;
revoke all on screening_v2.phone_routing_events from public, anon, authenticated;
grant select, insert on screening_v2.phone_routing_events to service_role;

comment on table screening_v2.phone_routing_events is
  '0208: append-only audit of the routing switches, lane agents and test passes. Ids and codes '
  'only, never a name, number or email. Service-role only.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §5. The test pass: one Ashby candidate, one job, one lane, at most 12 hours.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.phone_routing_test_passes (
  id                    uuid primary key default gen_random_uuid(),
  mapping_id            uuid not null references screening_v2.ashby_job_mappings(id) on delete restrict,
  lane                  text not null,
  external_candidate_id text not null,
  armed_by              uuid not null,
  armed_at              timestamptz not null,
  expires_at            timestamptz not null,
  ended_at              timestamptz null,
  ended_by              uuid null,
  constraint chk_phone_routing_test_passes_lane check (lane in ('cold', 'warm')),
  constraint chk_phone_routing_test_passes_candidate check (
    external_candidate_id ~ '^[A-Za-z0-9_.:-]+$' and length(external_candidate_id) <= 256),
  constraint chk_phone_routing_test_passes_expiry check (
    expires_at > armed_at and expires_at <= armed_at + interval '12 hours'),
  constraint chk_phone_routing_test_passes_end check (ended_at is null or ended_at >= armed_at)
);

create unique index if not exists uq_phone_routing_test_passes_one_open
  on screening_v2.phone_routing_test_passes (mapping_id, lane) where ended_at is null;
create index if not exists idx_phone_routing_test_passes_candidate
  on screening_v2.phone_routing_test_passes (mapping_id, lane, external_candidate_id);

alter table screening_v2.phone_routing_test_passes enable row level security;
revoke all on screening_v2.phone_routing_test_passes from public, anon, authenticated;
grant select, insert, update on screening_v2.phone_routing_test_passes to service_role;

comment on table screening_v2.phone_routing_test_passes is
  '0208: a test of one lane on one job for ONE Ashby candidate while the switch is off. Active = '
  'not ended and not expired. A warm pass ever armed for a candidate makes that candidate''s Hello '
  'Christy application governed by warm calling for good (after the test it is not called until '
  'warm calling is on). Every other gate still applies. Service-role only.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §6. The routing rule.
-- ═════════════════════════════════════════════════════════════════════════════════════════════

-- An agent is usable on a lane when it exists, is active (archive = is_active false, 0169) and
-- carries the lane's bot_type. NULL and reactivation types are never usable on a routed lane.
create or replace function screening_v2.phone_routing_agent_ok(p_role_id uuid, p_lane text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((select r.is_active and r.bot_type is not distinct from p_lane
                     from screening_v2.roles r
                    where r.id = p_role_id), false)
     and p_lane in ('cold', 'warm');
$$;

-- The EFFECTIVE agent of a lane on a job, usable or not: the explicit column, else the job's own
-- role when that role's bot_type is the lane. Null = no agent.
create or replace function screening_v2.phone_routing_lane_agent(p_mapping_id uuid, p_lane text)
returns uuid
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case p_lane
           when 'cold' then coalesce(m.cold_role_id,
                                     case when r.bot_type = 'cold' then m.role_id end)
           when 'warm' then coalesce(m.warm_role_id,
                                     case when r.bot_type = 'warm' then m.role_id end)
         end
    from screening_v2.ashby_job_mappings m
    left join screening_v2.roles r on r.id = m.role_id
   where m.id = p_mapping_id
     and m.mapping_kind = 'screening';
$$;

-- Why a lane of a job would call nobody: null (it would call) | job_not_live | no_agent |
-- agent_archived | wrong_type. Live = enabled, not archived, screening, phone_primary.
create or replace function screening_v2.phone_routing_lane_reason(p_mapping_id uuid, p_lane text)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
           when m.id is null
             or m.archived_at is not null or m.status <> 'enabled'
             or m.mapping_kind <> 'screening' or m.screening_mode <> 'phone_primary' then 'job_not_live'
           when a.agent is null then 'no_agent'
           when r.id is null or not r.is_active then 'agent_archived'
           when r.bot_type is distinct from p_lane then 'wrong_type'
         end
    from (select p_mapping_id as id_in) i
    left join screening_v2.ashby_job_mappings m on m.id = i.id_in
    left join lateral (select screening_v2.phone_routing_lane_agent(m.id, p_lane) as agent) a on true
    left join screening_v2.roles r on r.id = a.agent;
$$;

-- Every Ashby stage of type Lead titled New Lead, from the stage catalogue.
create or replace function screening_v2.phone_routing_catalog_new_lead_ids()
returns text[]
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(array_agg(distinct c.stage_id order by c.stage_id), '{}'::text[])
    from screening_v2.ashby_stage_catalog c
   where c.stage_type = 'Lead'
     and lower(btrim(c.title)) = 'new lead';
$$;

-- The New Lead stage ids in force: the stored ones (filled at switch-on / arm, never emptied)
-- united with the CURRENT catalogue's, so a job added later on another interview plan is covered.
create or replace function screening_v2.phone_routing_new_lead_ids()
returns text[]
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce(array_agg(distinct x order by x), '{}'::text[])
    from unnest(coalesce((select c.new_lead_ids from screening_v2.phone_routing_control c
                           where c.control_key = 'default'), '{}'::text[])
                || screening_v2.phone_routing_catalog_new_lead_ids()) x;
$$;

-- Routing go-live: the earlier of the two first-on instants; null = routing never went live.
create or replace function screening_v2.phone_routing_go_live()
returns timestamptz
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select least(c.cold_first_on_at, c.warm_first_on_at)
    from screening_v2.phone_routing_control c
   where c.control_key = 'default';
$$;

-- What the Ashby import's conflict check needs, in one read: {status, new_lead_stage_ids, go_live_at}.
create or replace function screening_v2.phone_routing_state()
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object('status', 'ok',
                            'new_lead_stage_ids', to_jsonb(screening_v2.phone_routing_new_lead_ids()),
                            'go_live_at', screening_v2.phone_routing_go_live());
$$;

-- The lane of an application link: cold | warm | legacy (null when the link does not exist).
-- warm = Hello Christy is governed for it: warm was turned on at least once, or a warm test pass
-- was ever armed (at or before p_now) for this Ashby candidate on this job.
create or replace function screening_v2.phone_route_link_lane(p_link_id uuid, p_now timestamptz)
returns text
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select case
           when l.call_lane = 'cold' then 'cold'
           when exists (select 1 from screening_v2.phone_routing_control c
                         where c.control_key = 'default' and c.warm_first_on_at is not null) then 'warm'
           when l.external_candidate_id is not null and exists (
                  select 1 from screening_v2.phone_routing_test_passes t
                   where t.mapping_id = l.job_mapping_id
                     and t.lane = 'warm'
                     and t.external_candidate_id = l.external_candidate_id
                     and t.armed_at <= p_now) then 'warm'
           else 'legacy'
         end
    from screening_v2.ashby_application_links l
   where l.id = p_link_id;
$$;

-- An active test pass for (job, lane, Ashby candidate) at p_now.
create or replace function screening_v2.phone_route_pass_active(
  p_mapping_id uuid, p_lane text, p_external_candidate_id text, p_now timestamptz)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select p_external_candidate_id is not null and exists (
    select 1 from screening_v2.phone_routing_test_passes t
     where t.mapping_id = p_mapping_id
       and t.lane = p_lane
       and t.external_candidate_id = p_external_candidate_id
       and t.ended_at is null
       and t.armed_at <= p_now
       and t.expires_at > p_now);
$$;

-- The stage-conflict rule for one link, from the local stage history (rows Ashby still returns).
-- False when routing has not gone live (both first-on instants null): no check at all.
create or replace function screening_v2.phone_route_stage_conflict(p_link_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select nl.entered is not null and hc.entered is not null
           and greatest(nl.entered, hc.entered) >= ctl.go_live
      from (select least(c.cold_first_on_at, c.warm_first_on_at) as go_live,
                   screening_v2.phone_routing_new_lead_ids() as new_lead_ids
              from screening_v2.phone_routing_control c
             where c.control_key = 'default') ctl
      join screening_v2.ashby_application_links l on l.id = p_link_id
      join screening_v2.ashby_job_mappings m on m.id = l.job_mapping_id
      cross join lateral (
        select max(i.entered_at) as entered
          from screening_v2.ashby_application_stage_intervals i
         where i.application_link_id = l.id
           and i.gone_at is null
           and i.stage_id = any (ctl.new_lead_ids)) nl
      cross join lateral (
        select max(i.entered_at) as entered
          from screening_v2.ashby_application_stage_intervals i
         where i.application_link_id = l.id
           and i.gone_at is null
           and i.stage_id = m.ai_screening_stage_id) hc
     where ctl.go_live is not null), false);
$$;

-- A conversation has begun on this engagement (it keeps the agent that started it): a session is
-- bound (in call), it is reconnecting (a consented call dropped), or it waits for a callback the
-- CANDIDATE booked in a call after consent. That last shape is what confirm_candidate_voice_callback
-- (0113) leaves: state scheduled, session_id null, a live appointment sourced candidate_voice whose
-- confirmed_from_attempt_id names a leg of this engagement whose session has a phone_session_plans
-- row (start_phone_assessment snapshots the plan only after the disclosure, i.e. consent). An
-- ordinary redial after a dropped or unfinished call (eligible, awaiting_retry) or an HR-booked slot
-- has NOT begun and goes to the lane's agent.
create or replace function screening_v2.phone_route_conversation_begun(p_engagement_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select e.session_id is not null
        or e.state = 'reconnecting'
        or (e.state = 'scheduled' and exists (
              select 1
                from screening_v2.phone_appointments ap
                join screening_v2.phone_call_attempts a on a.id = ap.confirmed_from_attempt_id
                join screening_v2.phone_session_plans sp on sp.session_id = a.session_id
               where ap.engagement_id = e.id
                 and ap.status in ('scheduled', 'confirmed')
                 and ap.source = 'candidate_voice'
                 and a.engagement_id = e.id
                 and sp.engagement_id = e.id))
      from screening_v2.phone_engagements e
     where e.id = p_engagement_id), false);
$$;

-- The dial verdict for one engagement and attempt kind at p_now:
--   ok | stage_conflict | lane_off | lane_no_agent | lane_agent_type.
-- Reads by primary key (engagement, link, control row, mapping, role) plus the link's own
-- stage-history rows once routing is live. Writes nothing.
create or replace function screening_v2.phone_route_verdict(
  p_engagement_id uuid, p_kind text, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng   screening_v2.phone_engagements%rowtype;
  v_link  screening_v2.ashby_application_links%rowtype;
  v_ctl   screening_v2.phone_routing_control%rowtype;
  v_lane  text;
  v_open  boolean;
  v_agent uuid;
begin
  select * into v_eng from screening_v2.phone_engagements where id = p_engagement_id;
  if not found then
    return 'ok';            -- admission's own checks answer for a missing row
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = v_eng.application_link_id;
  if not found then
    return 'ok';
  end if;
  -- Moved between New Lead and Hello Christy: never called, any kind, any lane (M7).
  if v_link.routing_block is not null or screening_v2.phone_route_stage_conflict(v_link.id) then
    return 'stage_conflict';
  end if;
  v_lane := screening_v2.phone_route_link_lane(v_link.id, p_now);
  if v_lane is distinct from 'cold' and v_lane is distinct from 'warm' then
    return 'ok';            -- legacy: today's rules
  end if;
  -- A reconnect has a person who already consented on the line: exempt, as 0199 exempts it.
  if p_kind = 'reconnect' then
    return 'ok';
  end if;
  select * into v_ctl from screening_v2.phone_routing_control where control_key = 'default';
  v_open := (found and ((v_lane = 'cold' and v_ctl.cold_on) or (v_lane = 'warm' and v_ctl.warm_on)))
            or screening_v2.phone_route_pass_active(v_link.job_mapping_id, v_lane,
                                                    v_link.external_candidate_id, p_now);
  if not coalesce(v_open, false) then
    return 'lane_off';
  end if;
  -- A conversation that has begun finishes with the agent that started it (retyped or not), as
  -- long as that agent still exists and is active.
  if screening_v2.phone_route_conversation_begun(v_eng.id) then
    if v_eng.role_id is null or not exists (select 1 from screening_v2.roles r where r.id = v_eng.role_id) then
      return 'lane_no_agent';
    end if;
    if not exists (select 1 from screening_v2.roles r where r.id = v_eng.role_id and r.is_active) then
      return 'lane_agent_type';
    end if;
    return 'ok';
  end if;
  v_agent := screening_v2.phone_routing_lane_agent(v_link.job_mapping_id, v_lane);
  if v_agent is null then
    return 'lane_no_agent';
  end if;
  if not screening_v2.phone_routing_agent_ok(v_agent, v_lane) then
    return 'lane_agent_type';
  end if;
  return 'ok';
end;
$$;

-- Hand-over (M3). When the link's lane is cold or warm, the lane's effective agent is usable,
-- the engagement is not terminal and its conversation has not begun, and the engagement's role is
-- not that agent: the engagement, the candidate (when it carried the same role), and the
-- never-started live phone sessions claimed by this engagement (created / waiting) move to the
-- agent; a ready or pending question set whose role template differs from the agent's is marked
-- failed (`agent_handed_over`, kept, not deleted) so the call runs the agent's own template. One
-- ledger row. Nothing else: finished sessions and assessments keep their own role. Callers hold
-- the link and engagement locks. Returns true when it moved anything.
create or replace function screening_v2.phone_route_sync_agent(
  p_link_id uuid, p_engagement_id uuid, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng   screening_v2.phone_engagements%rowtype;
  v_link  screening_v2.ashby_application_links%rowtype;
  v_lane  text;
  v_agent uuid;
  v_old   uuid;
begin
  select * into v_eng from screening_v2.phone_engagements
   where id = p_engagement_id for update;
  if not found or v_eng.terminal_at is not null or v_eng.application_link_id <> p_link_id then
    return false;
  end if;
  if screening_v2.phone_route_conversation_begun(v_eng.id) then
    return false;           -- the conversation has begun: it keeps its agent
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = p_link_id;
  v_lane := screening_v2.phone_route_link_lane(p_link_id, p_now);
  if v_lane is distinct from 'cold' and v_lane is distinct from 'warm' then
    return false;           -- legacy: today's agent
  end if;
  v_agent := screening_v2.phone_routing_lane_agent(v_link.job_mapping_id, v_lane);
  if v_agent is null or not screening_v2.phone_routing_agent_ok(v_agent, v_lane)
     or v_eng.role_id is not distinct from v_agent then
    return false;
  end if;
  v_old := v_eng.role_id;

  update screening_v2.phone_engagements
     set role_id = v_agent, version = version + 1, updated_at = p_now
   where id = v_eng.id;

  update screening_v2.candidates
     set role_id = v_agent
   where id = v_eng.candidate_id
     and role_id is not distinct from v_old;

  update screening_v2.call_sessions
     set role_id = v_agent
   where candidate_id = v_eng.candidate_id
     and mode = 'live'
     and status in ('created', 'waiting')
     and phone_engagement_id = v_eng.id
     and role_id is distinct from v_agent;

  update screening_v2.candidate_screening_questions q
     set status = 'failed', error_reason = 'agent_handed_over'
   where q.engagement_id = v_eng.id
     and q.status in ('ready', 'pending')
     and (select r.screening_template from screening_v2.roles r where r.id = coalesce(q.role_id, v_old))
         is distinct from
         (select r.screening_template from screening_v2.roles r where r.id = v_agent);

  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values
    ('internal', 'handover:' || v_eng.id::text || ':' || (v_eng.version + 1)::text, v_eng.id,
     null, null, 'engagement.agent_handed_over', p_now, true, null,
     jsonb_build_object('lane', v_lane, 'prior_state', v_eng.state), p_now)
  on conflict (source, provider_event_id) do nothing;
  return true;
end;
$$;

-- Mark a link blocked (stage_conflict), once. True when this call set it.
create or replace function screening_v2.phone_route_block_link(p_link_id uuid, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_rows integer;
begin
  update screening_v2.ashby_application_links
     set routing_block = 'stage_conflict', routing_blocked_at = p_now
   where id = p_link_id and routing_block is null;
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end;
$$;

-- Close one engagement as cancelled / stage_conflict when its state is one of p_allowed: live
-- appointments cancelled (cancel_reason stage_conflict), the engagement cancelled with
-- terminal_at, one ledger row `routing:<engagement>` / engagement.routing_closed. Never cuts a
-- call: callers pass only waiting states. True when it closed the row.
create or replace function screening_v2.phone_route_close(
  p_engagement_id uuid, p_allowed text[], p_site text, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_eng screening_v2.phone_engagements%rowtype;
begin
  select * into v_eng from screening_v2.phone_engagements
   where id = p_engagement_id for update;
  if not found or v_eng.terminal_at is not null or not (v_eng.state = any (p_allowed)) then
    return false;
  end if;
  update screening_v2.phone_appointments
     set status = 'cancelled', cancel_reason = 'stage_conflict',
         version = version + 1, updated_at = p_now
   where engagement_id = v_eng.id
     and status in ('scheduled', 'confirmed');
  update screening_v2.phone_engagements
     set state = 'cancelled', state_reason = 'stage_conflict', terminal_at = p_now,
         version = version + 1, updated_at = p_now
   where id = v_eng.id;
  insert into screening_v2.phone_call_events
    (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
     received_at, applied, ignored_reason, metadata, created_at)
  values
    ('internal', 'routing:' || v_eng.id::text, v_eng.id, null, null,
     'engagement.routing_closed', p_now, true, null,
     jsonb_build_object('prior_state', v_eng.state, 'reason', 'stage_conflict',
                        'site', coalesce(p_site, 'unknown')),
     p_now)
  on conflict (source, provider_event_id) do nothing;
  return true;
end;
$$;

-- The routing gate inside admit_phone_attempt (§8), under admission's locks, after the halt read.
-- Null = go on (verdict ok; the row was handed over first if needed). Otherwise the refusal:
--   stage_conflict  -> link blocked, row closed, {engagement_terminal, cancelled, stage_conflict};
--   any lane verdict -> {mapping_not_enabled, mapping_status: <verdict>}, and a cold dial's row
--                       (eligible) is parked 15 minutes (next_eligible_at) so it leaves the head of
--                       the legacy due read while its lane is blocked.
create or replace function screening_v2.phone_route_admit(
  p_engagement_id uuid, p_kind text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_verdict text;
  v_link_id uuid;
begin
  select application_link_id into v_link_id
    from screening_v2.phone_engagements where id = p_engagement_id;
  v_verdict := screening_v2.phone_route_verdict(p_engagement_id, p_kind, p_now);
  if v_verdict = 'ok' then
    perform screening_v2.phone_route_sync_agent(v_link_id, p_engagement_id, p_now);
    return null;
  end if;
  if v_verdict = 'stage_conflict' then
    perform screening_v2.phone_route_block_link(v_link_id, p_now);
    perform screening_v2.phone_route_close(p_engagement_id,
                                           array['eligible', 'scheduled', 'reconnecting'],
                                           'admission', p_now);
    return jsonb_build_object('status', 'engagement_terminal',
                              'state', 'cancelled',
                              'reason', 'stage_conflict');
  end if;
  if p_kind in ('initial', 'no_answer_retry') then
    update screening_v2.phone_engagements
       set next_eligible_at = greatest(coalesce(next_eligible_at, p_now), p_now + interval '15 minutes'),
           version = version + 1, updated_at = p_now
     where id = p_engagement_id
       and state = 'eligible'
       and terminal_at is null;
  end if;
  return jsonb_build_object('status', 'mapping_not_enabled', 'mapping_status', v_verdict);
end;
$$;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §7. The RPCs the API calls.
-- ═════════════════════════════════════════════════════════════════════════════════════════════

-- The cold lanes the Ashby import adds beside today's Hello Christy path: one row per enabled,
-- unarchived, screening, phone_primary job with a usable effective cold agent and (cold on, or an
-- active cold test pass), and only when the New Lead stage is known. fence_at = the "only newly
-- added" fence (null when only test candidates may enter); conflict_since = routing go-live.
create or replace function screening_v2.ashby_cold_lanes(p_now timestamptz default now())
returns table (
  mapping_id         uuid,
  external_job_id    text,
  stage_ids          text[],
  fence_at           timestamptz,
  open               boolean,
  test_candidate_ids text[],
  config_version     integer,
  activation_epoch   bigint,
  conflict_since     timestamptz
)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select m.id, m.external_job_id, screening_v2.phone_routing_new_lead_ids(),
         case when c.cold_on then greatest(m.activation_at, c.cold_on_at) end,
         c.cold_on,
         coalesce((select array_agg(t.external_candidate_id order by t.external_candidate_id)
                     from screening_v2.phone_routing_test_passes t
                    where t.mapping_id = m.id and t.lane = 'cold' and t.ended_at is null
                      and t.armed_at <= p_now and t.expires_at > p_now), '{}'::text[]),
         m.config_version, m.activation_epoch,
         least(c.cold_first_on_at, c.warm_first_on_at)
    from screening_v2.ashby_job_mappings m
    cross join screening_v2.phone_routing_control c
   where c.control_key = 'default'
     and cardinality(screening_v2.phone_routing_new_lead_ids()) > 0
     and m.provider = 'ashby'
     and m.archived_at is null
     and m.status = 'enabled'
     and m.mapping_kind = 'screening'
     and m.screening_mode = 'phone_primary'
     and screening_v2.phone_routing_agent_ok(screening_v2.phone_routing_lane_agent(m.id, 'cold'), 'cold')
     and (c.cold_on or exists (
            select 1 from screening_v2.phone_routing_test_passes t
             where t.mapping_id = m.id and t.lane = 'cold' and t.ended_at is null
               and t.armed_at <= p_now and t.expires_at > p_now))
   order by m.external_job_id, m.id;
$$;

-- The role a new candidate shell is created with: the cold agent for a cold link; the warm agent
-- for a governed Hello Christy link; else the job's role_id. A lane agent that is missing or not
-- usable falls back to role_id (the dial gate refuses the row until an agent is attached, then
-- hands it over). Null only for an unknown link or a link with no mapping.
create or replace function screening_v2.phone_route_role_for_link(
  p_link_id uuid, p_now timestamptz default now())
returns uuid
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link  screening_v2.ashby_application_links%rowtype;
  v_map   screening_v2.ashby_job_mappings%rowtype;
  v_lane  text;
  v_agent uuid;
begin
  select * into v_link from screening_v2.ashby_application_links where id = p_link_id;
  if not found then
    return null;
  end if;
  select * into v_map from screening_v2.ashby_job_mappings where id = v_link.job_mapping_id;
  if not found then
    return null;
  end if;
  v_lane := screening_v2.phone_route_link_lane(v_link.id, p_now);
  if v_lane in ('cold', 'warm') then
    v_agent := screening_v2.phone_routing_lane_agent(v_map.id, v_lane);
    if v_agent is not null and screening_v2.phone_routing_agent_ok(v_agent, v_lane) then
      return v_agent;
    end if;
  end if;
  return v_map.role_id;
end;
$$;

-- Mark a link moved between New Lead and Hello Christy (a re-import saw the other stage). Every
-- link is accepted. Sets the block once and closes the newest engagement when it is waiting
-- (pending_prereqs, eligible, scheduled, awaiting_retry); a call in progress (dialing, in_call,
-- reconnecting) is left alone and admission closes its next attempt. A completed screening keeps
-- its result. Lock order as admission: the global admission lock, the link, the engagement.
-- {status: ok | already | not_found | invalid, closed: boolean}.
create or replace function screening_v2.block_ashby_link_routing(
  p_link_id uuid, p_reason text, p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link   screening_v2.ashby_application_links%rowtype;
  v_eng_id uuid;
  v_closed boolean := false;
begin
  if p_link_id is null or p_reason is distinct from 'stage_conflict' or p_now is null then
    return jsonb_build_object('status', 'invalid');
  end if;
  perform pg_advisory_xact_lock(hashtext('phone_admission'));
  select * into v_link from screening_v2.ashby_application_links
   where id = p_link_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  perform screening_v2.phone_route_block_link(v_link.id, p_now);
  select id into v_eng_id
    from screening_v2.phone_engagements
   where application_link_id = v_link.id
   order by cycle_number desc, created_at desc, id desc
   limit 1;
  if v_eng_id is not null then
    v_closed := screening_v2.phone_route_close(
      v_eng_id, array['pending_prereqs', 'eligible', 'scheduled', 'awaiting_retry'],
      'block_rpc', p_now);
  end if;
  return jsonb_build_object(
    'status', case when v_link.routing_block is not null then 'already' else 'ok' end,
    'closed', v_closed);
end;
$$;

-- Turn one lane on or off (admin-only at the route). Compare-and-set on version. ON: on, on_at =
-- p_now, first_on_at set once, the New Lead stage ids refreshed from the catalogue (refused
-- `new_lead_stage_unknown` when none is known). OFF: off, times kept. One event row and one
-- audit_events row (config_changed). Never called by a migration.
-- {status: ok | unchanged | version_conflict | invalid | actor_required | new_lead_stage_unknown,
--  version, new_lead_stage_ids, go_live_at, cold:{on,on_at,first_on_at}, warm:{...}}.
create or replace function screening_v2.set_phone_routing_switch(
  p_lane text, p_on boolean, p_expected_version integer, p_actor_id uuid,
  p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl    screening_v2.phone_routing_control%rowtype;
  v_ids    text[];
  v_status text := 'ok';
begin
  if p_actor_id is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  if p_lane is null or p_lane not in ('cold', 'warm') or p_on is null
     or p_expected_version is null or p_now is null then
    return jsonb_build_object('status', 'invalid');
  end if;
  insert into screening_v2.phone_routing_control (control_key) values ('default')
  on conflict (control_key) do nothing;
  select * into v_ctl from screening_v2.phone_routing_control
   where control_key = 'default' for update;
  if v_ctl.version <> p_expected_version then
    v_status := 'version_conflict';
  elsif (p_lane = 'cold' and v_ctl.cold_on = p_on) or (p_lane = 'warm' and v_ctl.warm_on = p_on) then
    v_status := 'unchanged';
  elsif p_on then
    select coalesce(array_agg(distinct x order by x), '{}'::text[]) into v_ids
      from unnest(v_ctl.new_lead_ids || screening_v2.phone_routing_catalog_new_lead_ids()) x;
    if cardinality(v_ids) = 0 then
      v_status := 'new_lead_stage_unknown';
    else
      update screening_v2.phone_routing_control
         set cold_on          = case when p_lane = 'cold' then true else cold_on end,
             cold_on_at       = case when p_lane = 'cold' then p_now else cold_on_at end,
             cold_first_on_at = case when p_lane = 'cold' then coalesce(cold_first_on_at, p_now)
                                     else cold_first_on_at end,
             warm_on          = case when p_lane = 'warm' then true else warm_on end,
             warm_on_at       = case when p_lane = 'warm' then p_now else warm_on_at end,
             warm_first_on_at = case when p_lane = 'warm' then coalesce(warm_first_on_at, p_now)
                                     else warm_first_on_at end,
             new_lead_ids = v_ids,
             version = version + 1, updated_at = p_now, updated_by = p_actor_id
       where control_key = 'default'
      returning * into v_ctl;
    end if;
  else
    update screening_v2.phone_routing_control
       set cold_on = case when p_lane = 'cold' then false else cold_on end,
           warm_on = case when p_lane = 'warm' then false else warm_on end,
           version = version + 1, updated_at = p_now, updated_by = p_actor_id
     where control_key = 'default'
    returning * into v_ctl;
  end if;

  if v_status = 'ok' then
    insert into screening_v2.phone_routing_events (at, actor_id, action, lane, mapping_id, metadata)
    values (p_now, p_actor_id, case when p_on then 'switch_on' else 'switch_off' end, p_lane, null,
            jsonb_build_object('version', v_ctl.version));
    insert into screening_v2.audit_events
      (actor_id, actor_type, action, target_type, target_id, result, metadata)
    values (p_actor_id, 'recruiter', 'config_changed', 'phone_routing_control', 'default', 'success',
            jsonb_build_object('change', case when p_on then 'switch_on' else 'switch_off' end,
                               'lane', p_lane, 'version', v_ctl.version, 'migration', '0208'));
  end if;

  return jsonb_build_object(
    'status', v_status,
    'version', v_ctl.version,
    'new_lead_stage_ids', to_jsonb(v_ctl.new_lead_ids),
    'go_live_at', least(v_ctl.cold_first_on_at, v_ctl.warm_first_on_at),
    'cold', jsonb_build_object('on', v_ctl.cold_on, 'on_at', v_ctl.cold_on_at,
                               'first_on_at', v_ctl.cold_first_on_at),
    'warm', jsonb_build_object('on', v_ctl.warm_on, 'on_at', v_ctl.warm_on_at,
                               'first_on_at', v_ctl.warm_first_on_at));
end;
$$;

-- Attach or detach the lane agents of one job (admin-only at the route). Null detaches. Never
-- touches status, role_id, config_version or activation_epoch, so no resync. Refusals:
-- invalid | actor_required | not_found | archived | not_screening | not_phone_primary |
-- cold_role_not_found | warm_role_not_found | cold_role_not_cold | warm_role_not_warm |
-- cold_role_archived | warm_role_archived. One event row and one audit row.
create or replace function screening_v2.set_ashby_mapping_lanes(
  p_mapping_id uuid, p_cold_role_id uuid, p_warm_role_id uuid, p_actor_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_map  screening_v2.ashby_job_mappings%rowtype;
  v_role screening_v2.roles%rowtype;
begin
  if p_actor_id is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  if p_mapping_id is null then
    return jsonb_build_object('status', 'invalid');
  end if;
  select * into v_map from screening_v2.ashby_job_mappings where id = p_mapping_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_map.archived_at is not null then
    return jsonb_build_object('status', 'archived');
  end if;
  if v_map.mapping_kind <> 'screening' then
    return jsonb_build_object('status', 'not_screening');
  end if;
  if v_map.screening_mode <> 'phone_primary' then
    return jsonb_build_object('status', 'not_phone_primary');
  end if;
  if p_cold_role_id is not null then
    select * into v_role from screening_v2.roles where id = p_cold_role_id;
    if not found then
      return jsonb_build_object('status', 'cold_role_not_found');
    end if;
    if v_role.bot_type is distinct from 'cold' then
      return jsonb_build_object('status', 'cold_role_not_cold');
    end if;
    if not v_role.is_active then
      return jsonb_build_object('status', 'cold_role_archived');
    end if;
  end if;
  if p_warm_role_id is not null then
    select * into v_role from screening_v2.roles where id = p_warm_role_id;
    if not found then
      return jsonb_build_object('status', 'warm_role_not_found');
    end if;
    if v_role.bot_type is distinct from 'warm' then
      return jsonb_build_object('status', 'warm_role_not_warm');
    end if;
    if not v_role.is_active then
      return jsonb_build_object('status', 'warm_role_archived');
    end if;
  end if;

  update screening_v2.ashby_job_mappings
     set cold_role_id = p_cold_role_id, warm_role_id = p_warm_role_id
   where id = v_map.id;

  insert into screening_v2.phone_routing_events (actor_id, action, lane, mapping_id, metadata)
  values (p_actor_id, 'lanes_set', null, v_map.id,
          jsonb_build_object('cold_set', p_cold_role_id is not null,
                             'warm_set', p_warm_role_id is not null));
  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values (p_actor_id, 'recruiter', 'config_changed', 'ashby_job_mapping', v_map.id::text, 'success',
          jsonb_build_object('change', 'lanes_set', 'cold_role_id', p_cold_role_id,
                             'warm_role_id', p_warm_role_id, 'migration', '0208'));

  return jsonb_build_object(
    'status', 'ok', 'mapping_id', v_map.id,
    'cold_role_id', p_cold_role_id, 'warm_role_id', p_warm_role_id,
    'cold', jsonb_build_object('role_id', screening_v2.phone_routing_lane_agent(v_map.id, 'cold'),
                               'reason', screening_v2.phone_routing_lane_reason(v_map.id, 'cold')),
    'warm', jsonb_build_object('role_id', screening_v2.phone_routing_lane_agent(v_map.id, 'warm'),
                               'reason', screening_v2.phone_routing_lane_reason(v_map.id, 'warm')));
end;
$$;

-- Arm a test pass (admin-only at the route; the route has already looked the candidate up in
-- Ashby). Ends this job's expired passes first. Refusals: invalid | actor_required |
-- minutes_out_of_range (10..720; null = 120) | job_not_live | no_agent | agent_archived |
-- wrong_type | lane_on (nothing to test) | test_running | new_lead_stage_unknown.
-- {status: ok, pass_id, expires_at}.
create or replace function screening_v2.arm_phone_routing_test(
  p_mapping_id uuid, p_lane text, p_external_candidate_id text, p_minutes integer,
  p_actor_id uuid, p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ctl     screening_v2.phone_routing_control%rowtype;
  v_reason  text;
  v_minutes integer := coalesce(p_minutes, 120);
  v_ids     text[];
  v_open    uuid;
  v_id      uuid;
  v_expires timestamptz;
begin
  if p_actor_id is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  if p_mapping_id is null or p_lane is null or p_lane not in ('cold', 'warm') or p_now is null
     or p_external_candidate_id is null
     or p_external_candidate_id !~ '^[A-Za-z0-9_.:-]+$' or length(p_external_candidate_id) > 256 then
    return jsonb_build_object('status', 'invalid');
  end if;
  if v_minutes < 10 or v_minutes > 720 then
    return jsonb_build_object('status', 'minutes_out_of_range');
  end if;
  insert into screening_v2.phone_routing_control (control_key) values ('default')
  on conflict (control_key) do nothing;
  select * into v_ctl from screening_v2.phone_routing_control
   where control_key = 'default' for update;
  perform 1 from screening_v2.ashby_job_mappings where id = p_mapping_id for update;

  update screening_v2.phone_routing_test_passes
     set ended_at = greatest(expires_at, armed_at)
   where mapping_id = p_mapping_id and ended_at is null and expires_at <= p_now;

  v_reason := screening_v2.phone_routing_lane_reason(p_mapping_id, p_lane);
  if v_reason is not null then
    return jsonb_build_object('status', v_reason);
  end if;
  if (p_lane = 'cold' and v_ctl.cold_on) or (p_lane = 'warm' and v_ctl.warm_on) then
    return jsonb_build_object('status', 'lane_on');
  end if;
  select id into v_open from screening_v2.phone_routing_test_passes
   where mapping_id = p_mapping_id and lane = p_lane and ended_at is null;
  if v_open is not null then
    return jsonb_build_object('status', 'test_running', 'pass_id', v_open);
  end if;
  select coalesce(array_agg(distinct x order by x), '{}'::text[]) into v_ids
    from unnest(v_ctl.new_lead_ids || screening_v2.phone_routing_catalog_new_lead_ids()) x;
  if cardinality(v_ids) = 0 then
    return jsonb_build_object('status', 'new_lead_stage_unknown');
  end if;
  if v_ids is distinct from v_ctl.new_lead_ids then
    update screening_v2.phone_routing_control
       set new_lead_ids = v_ids, version = version + 1, updated_at = p_now,
           updated_by = p_actor_id
     where control_key = 'default';
  end if;

  v_expires := p_now + make_interval(mins => v_minutes);
  insert into screening_v2.phone_routing_test_passes
    (mapping_id, lane, external_candidate_id, armed_by, armed_at, expires_at)
  values (p_mapping_id, p_lane, p_external_candidate_id, p_actor_id, p_now, v_expires)
  returning id into v_id;

  insert into screening_v2.phone_routing_events (at, actor_id, action, lane, mapping_id, metadata)
  values (p_now, p_actor_id, 'test_armed', p_lane, p_mapping_id,
          jsonb_build_object('pass_id', v_id, 'minutes', v_minutes));
  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values (p_actor_id, 'recruiter', 'config_changed', 'phone_routing_test_pass', v_id::text, 'success',
          jsonb_build_object('change', 'test_armed', 'lane', p_lane, 'mapping_id', p_mapping_id,
                             'minutes', v_minutes, 'migration', '0208'));
  return jsonb_build_object('status', 'ok', 'pass_id', v_id, 'expires_at', v_expires);
end;
$$;

-- End a test pass. {status: ok | already | not_found | invalid | actor_required}.
create or replace function screening_v2.end_phone_routing_test(
  p_pass_id uuid, p_actor_id uuid, p_now timestamptz default now())
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_pass screening_v2.phone_routing_test_passes%rowtype;
begin
  if p_actor_id is null then
    return jsonb_build_object('status', 'actor_required');
  end if;
  if p_pass_id is null or p_now is null then
    return jsonb_build_object('status', 'invalid');
  end if;
  select * into v_pass from screening_v2.phone_routing_test_passes where id = p_pass_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_pass.ended_at is not null or v_pass.expires_at <= p_now then
    if v_pass.ended_at is null then
      update screening_v2.phone_routing_test_passes
         set ended_at = greatest(expires_at, armed_at) where id = v_pass.id;
    end if;
    return jsonb_build_object('status', 'already');
  end if;
  update screening_v2.phone_routing_test_passes
     set ended_at = greatest(p_now, armed_at), ended_by = p_actor_id
   where id = v_pass.id;
  insert into screening_v2.phone_routing_events (at, actor_id, action, lane, mapping_id, metadata)
  values (p_now, p_actor_id, 'test_ended', v_pass.lane, v_pass.mapping_id,
          jsonb_build_object('pass_id', v_pass.id));
  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values (p_actor_id, 'recruiter', 'config_changed', 'phone_routing_test_pass', v_pass.id::text,
          'success', jsonb_build_object('change', 'test_ended', 'lane', v_pass.lane,
                                        'migration', '0208'));
  return jsonb_build_object('status', 'ok');
end;
$$;

-- Everything the Calling rules panel shows, in one read: ids, codes, counts and times only.
create or replace function screening_v2.phone_routing_overview(p_now timestamptz default now())
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select jsonb_build_object(
    'status', 'ok',
    'control', (
      select jsonb_build_object(
               'version', c.version,
               'new_lead_stage_ids', to_jsonb(screening_v2.phone_routing_new_lead_ids()),
               'go_live_at', least(c.cold_first_on_at, c.warm_first_on_at),
               'cold', jsonb_build_object('on', c.cold_on, 'on_at', c.cold_on_at,
                                          'first_on_at', c.cold_first_on_at),
               'warm', jsonb_build_object('on', c.warm_on, 'on_at', c.warm_on_at,
                                          'first_on_at', c.warm_first_on_at))
        from screening_v2.phone_routing_control c
       where c.control_key = 'default'),
    'jobs', coalesce((
      select jsonb_agg(j.doc order by j.external_job_id, j.id)
        from (
          select m.id, m.external_job_id,
                 jsonb_build_object(
                   'mapping_id', m.id,
                   'external_job_id', m.external_job_id,
                   'label', m.label,
                   'status', m.status,
                   'screening_mode', m.screening_mode,
                   'main_role_id', m.role_id,
                   'cold', jsonb_build_object(
                             'role_id', screening_v2.phone_routing_lane_agent(m.id, 'cold'),
                             'own', m.cold_role_id is not null,
                             'ok', screening_v2.phone_routing_lane_reason(m.id, 'cold') is null,
                             'reason', screening_v2.phone_routing_lane_reason(m.id, 'cold')),
                   'warm', jsonb_build_object(
                             'role_id', screening_v2.phone_routing_lane_agent(m.id, 'warm'),
                             'own', m.warm_role_id is not null,
                             'ok', screening_v2.phone_routing_lane_reason(m.id, 'warm') is null,
                             'reason', screening_v2.phone_routing_lane_reason(m.id, 'warm')),
                   'queued_hello_christy', (
                     select count(*) from screening_v2.phone_engagements e
                       join screening_v2.ashby_application_links l on l.id = e.application_link_id
                      where l.job_mapping_id = m.id and e.terminal_at is null
                        and l.call_lane is null and l.routing_block is null),
                   'queued_new_lead', (
                     select count(*) from screening_v2.phone_engagements e
                       join screening_v2.ashby_application_links l on l.id = e.application_link_id
                      where l.job_mapping_id = m.id and e.terminal_at is null
                        and l.call_lane = 'cold' and l.routing_block is null)) as doc
            from screening_v2.ashby_job_mappings m
           where m.provider = 'ashby'
             and m.archived_at is null
             and m.mapping_kind = 'screening') j), '[]'::jsonb),
    'tests', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'mapping_id', t.mapping_id, 'lane', t.lane,
                                          'expires_at', t.expires_at)
                       order by t.expires_at, t.id)
        from screening_v2.phone_routing_test_passes t
       where t.ended_at is null and t.armed_at <= p_now and t.expires_at > p_now), '[]'::jsonb));
$$;

-- Erasure (lib/dsar.ts lists every link of an erased person in ashby_erased_application_links
-- before the candidate goes): that person's test passes are deleted at once, as 0205 does for TA
-- feedback. The audit events keep ids and codes only.
create or replace function screening_v2.phone_routing_on_erased_link()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_ext text;
begin
  select l.external_candidate_id into v_ext
    from screening_v2.ashby_application_links l where l.id = new.application_link_id;
  if v_ext is not null then
    delete from screening_v2.phone_routing_test_passes where external_candidate_id = v_ext;
  end if;
  return null;
end;
$$;

create or replace trigger trg_phone_routing_passes_erased
  after insert on screening_v2.ashby_erased_application_links
  for each row execute function screening_v2.phone_routing_on_erased_link();

-- Privileges: every §2/§6/§7 function is service_role only.
revoke all on function screening_v2.phone_routing_agent_ok(uuid, text) from public, anon, authenticated;
revoke all on function screening_v2.phone_routing_lane_agent(uuid, text) from public, anon, authenticated;
revoke all on function screening_v2.phone_routing_lane_reason(uuid, text) from public, anon, authenticated;
revoke all on function screening_v2.phone_routing_catalog_new_lead_ids() from public, anon, authenticated;
revoke all on function screening_v2.phone_routing_new_lead_ids() from public, anon, authenticated;
revoke all on function screening_v2.phone_routing_go_live() from public, anon, authenticated;
revoke all on function screening_v2.phone_routing_state() from public, anon, authenticated;
revoke all on function screening_v2.phone_route_conversation_begun(uuid) from public, anon, authenticated;
revoke all on function screening_v2.phone_routing_on_erased_link() from public, anon, authenticated;
revoke all on function screening_v2.phone_route_link_lane(uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_route_pass_active(uuid, text, text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_route_stage_conflict(uuid) from public, anon, authenticated;
revoke all on function screening_v2.phone_route_verdict(uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_route_sync_agent(uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_route_block_link(uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_route_close(uuid, text[], text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_route_admit(uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.ashby_cold_lanes(timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_route_role_for_link(uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.block_ashby_link_routing(uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.set_phone_routing_switch(text, boolean, integer, uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.set_ashby_mapping_lanes(uuid, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function screening_v2.arm_phone_routing_test(uuid, text, text, integer, uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.end_phone_routing_test(uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.phone_routing_overview(timestamptz) from public, anon, authenticated;

grant execute on function screening_v2.phone_routing_agent_ok(uuid, text) to service_role;
grant execute on function screening_v2.phone_routing_lane_agent(uuid, text) to service_role;
grant execute on function screening_v2.phone_routing_lane_reason(uuid, text) to service_role;
grant execute on function screening_v2.phone_routing_catalog_new_lead_ids() to service_role;
grant execute on function screening_v2.phone_routing_new_lead_ids() to service_role;
grant execute on function screening_v2.phone_routing_go_live() to service_role;
grant execute on function screening_v2.phone_routing_state() to service_role;
grant execute on function screening_v2.phone_route_conversation_begun(uuid) to service_role;
grant execute on function screening_v2.phone_route_link_lane(uuid, timestamptz) to service_role;
grant execute on function screening_v2.phone_route_pass_active(uuid, text, text, timestamptz) to service_role;
grant execute on function screening_v2.phone_route_stage_conflict(uuid) to service_role;
grant execute on function screening_v2.phone_route_verdict(uuid, text, timestamptz) to service_role;
grant execute on function screening_v2.phone_route_sync_agent(uuid, uuid, timestamptz) to service_role;
grant execute on function screening_v2.phone_route_block_link(uuid, timestamptz) to service_role;
grant execute on function screening_v2.phone_route_close(uuid, text[], text, timestamptz) to service_role;
grant execute on function screening_v2.phone_route_admit(uuid, text, timestamptz) to service_role;
grant execute on function screening_v2.ashby_cold_lanes(timestamptz) to service_role;
grant execute on function screening_v2.phone_route_role_for_link(uuid, timestamptz) to service_role;
grant execute on function screening_v2.block_ashby_link_routing(uuid, text, timestamptz) to service_role;
grant execute on function screening_v2.set_phone_routing_switch(text, boolean, integer, uuid, timestamptz) to service_role;
grant execute on function screening_v2.set_ashby_mapping_lanes(uuid, uuid, uuid, uuid) to service_role;
grant execute on function screening_v2.arm_phone_routing_test(uuid, text, text, integer, uuid, timestamptz) to service_role;
grant execute on function screening_v2.end_phone_routing_test(uuid, uuid, timestamptz) to service_role;
grant execute on function screening_v2.phone_routing_overview(timestamptz) to service_role;

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §8. admit_phone_attempt: 0199, its newest declaration, byte for byte, plus two hunks marked
-- `0208` (a declare line and the routing gate directly after the halt read, before the 0199 dial
-- limit). Stripping both restores the 0199 body exactly. LOCK 1 is still the first statement, no
-- handler precedes the halt read, and no status is added (the gate returns mapping_not_enabled
-- or engagement_terminal, both existing).
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.admit_phone_attempt(
  p_engagement_id uuid,
  p_kind          text,
  p_lease_owner   text        default null,
  p_lease_seconds integer     default 60,
  p_now           timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link_id        uuid;
  v_eng            screening_v2.phone_engagements%rowtype;
  v_link           screening_v2.ashby_application_links%rowtype;
  v_map            screening_v2.ashby_job_mappings%rowtype;
  v_ing_state      text;
  v_consent        screening_v2.consent_records%rowtype;
  v_required       screening_v2.consent_type[];
  v_phone          text;
  v_phone_valid    boolean;
  v_digest         text;
  v_ctl_found      boolean;
  v_halted_at      timestamptz;
  v_live           integer;
  v_seq            integer;
  v_attempt_id     uuid;
  v_lease_token    uuid;
  v_lease_expires  timestamptz;
  v_ist_date       date;
  v_job_id         uuid;
  v_dedup_key      text;
  v_constraint     text;
  -- 0095: which dial of the IST day this admission would be (1 or 2).
  v_day_seq        integer;
  v_apt_id         uuid;
  v_max_concurrent constant integer := screening_v2.phone_max_concurrent();
  v_day_dials      integer;
  v_max_daily      constant integer := screening_v2.phone_max_daily_dials();
  v_queue_name     constant text    := 'phone.dial';
  v_job_max_attempts constant integer := 5;
  -- ▼ 0114 C8-a declare
  -- Every candidate row on this admission's LINE (same phone_e164), and
  -- which of them a guard refusal matched. Opaque ids only.
  v_line_candidates uuid[];
  v_hit_candidate   uuid;
  -- ▲ 0114 C8-a declare
  -- ▼ 0199 dial limit declare
  v_dial_limit     integer;
  v_dials          integer;
  v_dial_rows      integer;
  -- ▲ 0199 dial limit declare
  -- ▼ 0208 routing declare
  v_route          jsonb;
  -- ▲ 0208 routing declare
begin
  -- ── LOCK 1: the global admission serialiser, FIRST statement ───────
  -- Before any `select ... for update`. The inverse order deadlocks with
  -- two concurrent admissions; see the file header.
  perform pg_advisory_xact_lock(hashtext('phone_admission'));

  -- ── LOCK 1b (0045): the CANDIDATE serialiser ───────────────────────
  -- Taken immediately after the global one and before any row lock, so
  -- the pinned order is preserved and the pair can never deadlock: no two
  -- admissions hold lock 1 at once, so lock 1b is never contended today.
  --
  -- It is taken anyway, and deliberately. The per-candidate guard below
  -- is a read-then-decide, and its atomicity currently rests ENTIRELY on
  -- the global serialiser. Narrowing that serialiser for throughput is an
  -- obvious future optimisation, and if it happens this guard must not
  -- silently lose the atomicity it depends on. One advisory lock is the
  -- cost of making that safe to do later.
  --
  -- Keyed by the CANDIDATE, resolved before the engagement row is read,
  -- because the whole point of the guard is that one person may hold more
  -- than one engagement.
  -- The two-int4 form. `hashtext` returns int4; `hashtextextended` returns
  -- int8 and narrowing it would risk an overflow on a value chosen by no
  -- one. The classifier half is a constant, so this lock can never collide
  -- with `hashtext('phone_admission')` on a different key space.
  --
  -- The candidate id comes from an UNLOCKED read, exactly like the
  -- `application_link_id` read a few lines below: it takes no row lock, so
  -- the pinned order still holds. An engagement that does not exist hashes
  -- the empty string and is refused by `not_found` moments later.
  perform pg_advisory_xact_lock(
    hashtext('phone_candidate'),
    hashtext(coalesce(
      (select candidate_id::text from screening_v2.phone_engagements
        where id = p_engagement_id), ''))
  );

  if p_kind is null or p_kind not in ('initial','no_answer_retry','reconnect','scheduled') then
    return jsonb_build_object('status', 'invalid_kind');
  end if;

  -- Unlocked read: takes NO row lock, so the pinned order still holds.
  -- It exists only because the link id is reachable solely through the
  -- engagement row.
  select application_link_id into v_link_id
    from screening_v2.phone_engagements
   where id = p_engagement_id;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- ── LOCK 2: the application link ───────────────────────────────────
  select * into v_link
    from screening_v2.ashby_application_links
   where id = v_link_id
   for update;
  if not found then
    return jsonb_build_object('status', 'application_not_found');
  end if;

  -- ── LOCK 3: the engagement ─────────────────────────────────────────
  select * into v_eng
    from screening_v2.phone_engagements
   where id = p_engagement_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- ── The application must still be live and still mapped in ─────────
  if v_link.terminal_state is not null then
    return jsonb_build_object('status', 'application_terminal',
                              'terminal_state', v_link.terminal_state);
  end if;
  if v_link.lifecycle in ('completed','cancelled') then
    return jsonb_build_object('status', 'application_not_live',
                              'lifecycle', v_link.lifecycle);
  end if;

  select * into v_map
    from screening_v2.ashby_job_mappings
   where id = v_link.job_mapping_id;
  if not found or v_map.status <> 'enabled' then
    return jsonb_build_object('status', 'mapping_not_enabled',
                              'mapping_status', coalesce(v_map.status, 'missing'));
  end if;

  -- ▼ 0130 M017-a intake gate open
  if v_link.intake_type is distinct from 'phone_parsing' then
  -- ▲ 0130 M017-a intake gate open
  -- Resume-backed applications only: an application with no resume file
  -- handle has no ingestion to be ready, and is not phone-eligible here.
  if v_link.external_resume_file_handle is null then
    return jsonb_build_object('status', 'ingestion_not_ready', 'ingestion_state', 'absent');
  end if;
  select state into v_ing_state
    from screening_v2.ashby_resume_ingestions
   where application_link_id = v_link_id;
  if v_ing_state is distinct from 'ready' then
    return jsonb_build_object('status', 'ingestion_not_ready',
                              'ingestion_state', coalesce(v_ing_state, 'absent'));
  end if;
  -- ▼ 0130 M017-a intake gate close
  end if;
  -- ▲ 0130 M017-a intake gate close

  -- ── The engagement must be in an admissible state for this kind ────
  if v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  if v_eng.state not in ('eligible','scheduled','reconnecting') then
    return jsonb_build_object('status', 'state_not_admissible', 'state', v_eng.state);
  end if;
  if (v_eng.state = 'reconnecting') <> (p_kind = 'reconnect')
     or (v_eng.state = 'scheduled')  <> (p_kind = 'scheduled') then
    return jsonb_build_object('status', 'kind_not_admissible',
                              'state', v_eng.state, 'kind', p_kind);
  end if;

  -- ── Consent: the LATEST record, fail-closed on every negative ──────
  -- Layer 1 of the two-layer consent model. The in-call spoken
  -- disclosure is notice plus a right of refusal (P4); it is not this.
  select * into v_consent
    from screening_v2.consent_records
   where candidate_id = v_eng.candidate_id
   order by created_at desc, id desc
   limit 1;
  if not found then
    return jsonb_build_object('status', 'consent_missing');
  end if;
  if v_consent.status <> 'granted' then
    return jsonb_build_object('status', 'consent_not_granted',
                              'consent_status', v_consent.status);
  end if;
  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    return jsonb_build_object('status', 'consent_expired');
  end if;
  select required_consents into v_required
    from screening_v2.consent_templates
   where is_active
   order by updated_at desc, id desc
   limit 1;
  if v_required is null then
    return jsonb_build_object('status', 'consent_template_inactive');
  end if;
  if not (v_required <@ v_consent.consents) then
    return jsonb_build_object('status', 'consent_subset_missing');
  end if;

  -- ── A dialable Indian mobile, read from the candidate model only ───
  -- The number is never copied into a phone table, a payload, an audit
  -- row or a log line. It is read here and turned straight into a digest.
  select phone_e164, phone_valid into v_phone, v_phone_valid
    from screening_v2.candidates
   where id = v_eng.candidate_id;
  if not coalesce(v_phone_valid, false) or v_phone is null
     or v_phone !~ '^\+91[6-9][0-9]{9}$' then
    return jsonb_build_object('status', 'phone_invalid');
  end if;

  v_digest := screening_v2.sha256_hex(v_phone);
  -- ── 0094: SUPPRESSION IS CHECKED ON THE LINE **AND** ON THE PERSON ──
  -- The digest half is 0042's and is unchanged: it is what makes a
  -- do-not-call promise survive the person applying to a second role, and
  -- what covers a household or reassigned line.
  --
  -- The `candidate_id` half is new, and it closes a hole that the retiring
  -- allowlist was incidentally covering. `phone_suppressions` keys on the
  -- digest of the number AT THE TIME THE PROMISE WAS MADE, while
  -- `verify_candidate_phone` (0057) rewrites `candidates.phone_e164` for an
  -- arbitrary candidate with no suppression check at all. So: candidate opts
  -- out in-call, HR later corrects a typo in the number, the new digest
  -- matches nothing, and the person who said "never call me" is dialable
  -- again. Under `allowlist` that could not happen automatically, because the
  -- corrected number ALSO had to be hand-pasted into PHONE_DIAL_ALLOWLIST
  -- before anything could dial it, and a human was in that loop.
  -- `PHONE_DIAL_SCOPE=pipeline` removes the human, so the check has to be
  -- here instead.
  --
  -- The two halves are an OR, deliberately: either the line is suppressed or
  -- this person is, and both refuse. A row whose `candidate_id` was NULLed by
  -- the FK's ON DELETE SET NULL still refuses on the digest half.
  if exists (select 1 from screening_v2.phone_suppressions
              where phone_sha256 = v_digest
                 or candidate_id = v_eng.candidate_id) then
    return jsonb_build_object('status', 'suppressed');
  end if;

  -- ── The kill switch. Read OUTSIDE any exception handler ────────────
  -- No `begin ... exception` wraps this read, and none appears anywhere
  -- above it in this body — asserted structurally in policy_tests.sql.
  -- Swallowing the read is exactly how a halt becomes fail-open, and a
  -- fail-open kill switch on a billable dialer is a defect. A MISSING
  -- singleton is a STOP.
  select halted_at into v_halted_at
    from screening_v2.phone_control
   where control_key = 'default'
   for share;
  v_ctl_found := found;
  if not v_ctl_found then
    return jsonb_build_object('status', 'halt_unreadable');
  end if;
  if v_halted_at is not null then
    return jsonb_build_object('status', 'halted');
  end if;
  -- ▼ 0208 routing
  -- COLD / WARM ROUTING (0208). After the halt read, so a halted dialer (and the test gate's
  -- halted lane) writes nothing, and before the 0199 dial limit. Null = go on: the verdict is
  -- ok and a cold or governed Hello Christy row whose conversation has not begun has been
  -- handed to its lane's agent under the locks taken above. Otherwise the refusal:
  -- engagement_terminal (cancelled / stage_conflict) or mapping_not_enabled with the verdict
  -- as mapping_status (lane_off, lane_no_agent, lane_agent_type). A legacy row is always ok.
  v_route := screening_v2.phone_route_admit(v_eng.id, p_kind, p_now);
  if v_route is not null then
    return v_route;
  end if;
  -- ▲ 0208 routing
  -- ▼ 0199 dial limit
  -- THREE DIALS IN TOTAL PER CYCLE (owner, 2026-12-15). A cold dial
  -- (initial / no_answer_retry, so the row is `eligible`) on an engagement
  -- row that already has phone_max_dials_per_cycle() dials that reached the
  -- phone is not placed: the row is closed here, in this transaction, as
  -- abandoned_no_answer / dial_limit_reached, and the refusal is the existing
  -- `engagement_terminal`. Placed AFTER the halt read, so a halted dialer (and
  -- the test gate's halted lane) writes nothing, and before the window read.
  -- Exempt, exactly as today: a booked dial (kind scheduled), a reconnect
  -- (kind reconnect), a row bound to a session (consent was given), a row
  -- with a live appointment, and a row whose booked slot has not yet bought
  -- one placed dial (phone_engagement_callback_owed). A null or non-positive
  -- limit is no limit. The close takes the one legal path from `eligible`,
  -- eligible -> dialing -> abandoned_no_answer (0125's transition trigger),
  -- under the engagement lock taken above; the middle state is never
  -- committed. Nothing is charged, nothing is suppressed, no attempt, job,
  -- lease or appointment is written; one ledger row records the close.
  if p_kind in ('initial','no_answer_retry') then
    v_dial_limit := screening_v2.phone_max_dials_per_cycle();
    if v_dial_limit > 0
       and v_eng.session_id is null
       and not exists (
         select 1 from screening_v2.phone_appointments ap
          where ap.engagement_id = v_eng.id
            and ap.status in ('scheduled','confirmed'))
       and not screening_v2.phone_engagement_callback_owed(v_eng.id) then
      v_dials := screening_v2.phone_engagement_reached_dials(v_eng.id);
      if v_dials >= v_dial_limit then
        update screening_v2.phone_engagements
           set state = 'dialing', version = version + 1, updated_at = p_now
         where id = v_eng.id and state = 'eligible';
        get diagnostics v_dial_rows = row_count;
        if v_dial_rows <> 1 then
          raise exception 'dial limit 0199: % moved % rows to dialing', v_eng.id, v_dial_rows;
        end if;
        update screening_v2.phone_engagements
           set state = 'abandoned_no_answer', state_reason = 'dial_limit_reached',
               terminal_at = p_now, updated_at = p_now
         where id = v_eng.id and state = 'dialing';
        get diagnostics v_dial_rows = row_count;
        if v_dial_rows <> 1 then
          raise exception 'dial limit 0199: % closed % rows', v_eng.id, v_dial_rows;
        end if;
        insert into screening_v2.phone_call_events
          (source, provider_event_id, engagement_id, attempt_id, epoch, event_type,
           received_at, applied, ignored_reason, metadata, created_at)
        values
          ('internal', 'dialcap:' || v_eng.id::text, v_eng.id, null, null,
           'engagement.dial_limit_closed', p_now, true, null,
           jsonb_build_object('prior_state', v_eng.state, 'dials', v_dials,
                              'limit', v_dial_limit, 'reason', 'dial_limit_reached'),
           p_now);
        return jsonb_build_object('status', 'engagement_terminal',
                                  'state', 'abandoned_no_answer',
                                  'reason', 'dial_limit_reached');
      end if;
    end if;
  end if;
  -- ▲ 0199 dial limit

  -- ── The window, re-evaluated at the moment of dialling ─────────────
  if not screening_v2.phone_ist_window_open(p_now) then
    return jsonb_build_object('status', 'window_closed');
  end if;

  if v_eng.next_eligible_at is not null and v_eng.next_eligible_at > p_now then
    return jsonb_build_object('status', 'not_yet_eligible',
                              'next_eligible_at', v_eng.next_eligible_at);
  end if;

  -- ── Budgets: checked, never charged, here ──────────────────────────
  if p_kind in ('initial','no_answer_retry','scheduled')
     and v_eng.no_answer_attempts >= v_eng.no_answer_limit then
    return jsonb_build_object('status', 'no_answer_budget_exhausted',
                              'no_answer_attempts', v_eng.no_answer_attempts);
  end if;
  -- There is deliberately NO reconnect-budget refusal here. The budget
  -- is spent at the GRANT (apply_phone_event #19), so an engagement
  -- sitting in `reconnecting` is by construction one whose reconnect has
  -- already been charged and is now being redeemed. Refusing it at
  -- admission would strand the engagement in `reconnecting` for ever
  -- with no edge out — the budget would be enforced by wedging the row
  -- rather than by ending it. Exhaustion is terminal, decided at the
  -- fourth drop (#21), and `kind_not_admissible` above already refuses a
  -- reconnect from any other state.

  -- ── 0083 DELTA (engagement-level daily pre-check) ────────────────────
  -- Narrowed to match the 0083 per-IST-day INDEX predicate exactly: an
  -- infra-deferred abandonment (state='abandoned' AND
  -- abandon_reason='infra_deferred') is EXCLUDED here just as it is excluded
  -- from the index, so the SELECT pre-check and the INSERT-conflict path agree.
  -- Without this narrowing the pre-check would still count the infra-deferred
  -- row and fire `daily_attempt_exists`, leaving the engagement wedged until
  -- IST midnight even though the index would now let the insert through — i.e.
  -- the index fix alone would be INERT. A lease-RECLAIMED abandonment
  -- (abandon_reason NULL — the call rang/answered) is NOT excluded and still
  -- charges the day.
  v_ist_date := screening_v2.phone_ist_date(p_now);

  -- ── 0095: WHICH DIAL OF THE IST DAY THIS WOULD BE ──────────────────
  -- This REPLACES 0083's `exists(...)` test in place. It is deliberately not
  -- a second check bolted on somewhere below: 0083's own comment above warns
  -- that a pre-check which disagrees with the index leaves "the index fix
  -- alone INERT", and an `exists` test in front of a 1..2 sequence index is
  -- exactly that disagreement — it refuses the SECOND dial before the
  -- sequence is ever consulted, making the whole same-day retry dead code.
  -- One site now decides both the refusal and the sequence number, so they
  -- cannot drift apart again.
  --
  -- Counted over exactly the rows the unique index covers, under the same
  -- advisory lock that serialises admission, so the count and the index can
  -- never disagree. 0094's `infra_deferred` exemption is honoured here too:
  -- an attempt our own infrastructure deferred never consumed the
  -- candidate's day.
  --
  -- Guarded by `p_kind` exactly as the old check was, so `reconnect` is
  -- NEITHER COUNTED NOR REFUSED. Refusing a reconnect here would strand the
  -- engagement in `reconnecting` for ever with no edge out — the failure this
  -- function warns about twice elsewhere. A reconnect keeps the column's
  -- default of 1 and sits outside the index predicate entirely.
  if p_kind in ('initial','no_answer_retry','scheduled') then
    select coalesce(max(a.ist_day_seq), 0) + 1 into v_day_seq
      from screening_v2.phone_call_attempts a
     where a.engagement_id = p_engagement_id
       and a.ist_date = v_ist_date
       and a.kind = any (array['initial','no_answer_retry','scheduled'])
       -- NULL-SAFE: see the index predicate. Reclaim rows have
       -- abandon_reason NULL; NOT(... AND NULL) is NULL and would
       -- silently uncount them. IS DISTINCT FROM keeps them charged.
       and (a.state <> 'abandoned'
            or a.abandon_reason is distinct from 'infra_deferred');

    if v_day_seq > 2 then
      -- The anti-harassment invariant, refused in the open rather than as an
      -- index violation, so the caller learns WHY. 0043 held this at one dial
      -- per IST day; 0095 moves it to two and not one more.
      return jsonb_build_object('status', 'daily_attempt_exists',
                                'ist_date', v_ist_date,
                                'dials_today', v_day_seq - 1,
                                'max_per_day', 2);
    end if;
  else
    v_day_seq := 1;
  end if;

  -- ── 0045: THE PER-CANDIDATE GUARDS ────────────────────────────────
  -- Every anti-harassment index in 0042 is keyed by ENGAGEMENT, and a
  -- person is not. `uq_phone_engagements_application` keys an engagement
  -- to an application link and `idx_phone_engagements_candidate` is
  -- deliberately not unique, so one person applying to two roles holds two
  -- engagements — two independent budgets, two independent IST-day slots,
  -- and, before this guard, two admissions that both succeeded. The
  -- advisory lock serialised them and refused neither. One phone rang
  -- twice, possibly at once.
  --
  -- This is the guard that makes the cross-replica claim true. The P5
  -- runtime's own `offeredCandidates` set bounds the hazard to one pass in
  -- one process; only a check INSIDE admission, under the lock, bounds it
  -- across passes and across replicas.
  --
  -- ▼ 0114 C8-a line set
  -- 0114 (C8): BOTH per-person guards below key on the LINE, not only on this
  -- candidate row. Ashby import creates one candidate row per application
  -- and never dedups (house rule 0029/0042), so one human can sit on two rows
  -- for one role; keyed by candidate_id, each row passed its own guard and one
  -- phone was dialled twice on one IST day (prod lines ffc393 / 3247c3).
  -- The set is every row whose phone_e164 equals the number validated above,
  -- plus this row itself. The number never leaves v_phone: it is not
  -- returned, logged or audited. ATOMICITY: this read-then-decide spans
  -- sibling rows, which LOCK 1b (keyed by THIS row's candidate id) does not
  -- cover; it rests on LOCK 1, the global phone_admission serialiser, taken
  -- as the first statement. Narrowing LOCK 1 must re-key this guard first.
  -- The scheduled/reconnect exemptions and ist_day_seq are unchanged.
  select array_agg(c.id) into v_line_candidates
    from screening_v2.candidates c
   where c.phone_e164 = v_phone
      or c.id = v_eng.candidate_id;
  -- ▲ 0114 C8-a line set
  -- Guard A — nobody is on the phone with this person right now.
  -- ▼ 0114 C8-a guard A
  select e.candidate_id into v_hit_candidate
    from screening_v2.phone_call_attempts a
    join screening_v2.phone_engagements e on e.id = a.engagement_id
   where e.candidate_id = any (v_line_candidates)
     and a.engagement_id <> p_engagement_id
     and a.state in ('admitted','ringing','answered_unclassified','human','machine')
     and a.lease_expires_at > p_now
   order by (e.candidate_id = v_eng.candidate_id) desc
   limit 1;
  if found then
    -- Status string unchanged; `scope` is an additive detail key: `candidate`
    -- when this row's own person matched (the 0045 meaning), `line` when only
    -- a sibling row on the same number did. The sibling row is never named.
    return jsonb_build_object('status', 'candidate_call_in_flight',
                              'scope', case when v_hit_candidate = v_eng.candidate_id
                                            then 'candidate' else 'line' end);
  end if;
  -- ▲ 0114 C8-a guard A

  -- Guard B — this person has not already been COLD-CALLED today, on any
  -- engagement.
  --
  -- `reconnect` is excluded for the same reason the per-engagement index
  -- excludes it: it redeems a budget already charged at the grant and must
  -- not be refused by a daily counter.
  --
  -- `scheduled` is excluded too, and that exclusion is the whole difference
  -- between an anti-harassment guard and a broken promise. A scheduled dial
  -- is NOT a cold call — it is a slot the candidate or HR booked
  -- (`schedule_phone_appointment` sources `hr_manual` / `candidate_voice`),
  -- and it is booked on an engagement whose owner cannot see the person's
  -- other engagements. Refusing it means the candidate agreed to a time,
  -- nobody rang, the appointment sat `scheduled` until the expiry sweep
  -- dropped it, and the only signal was a counter on a health page. The
  -- person asked to be called; declining to call them is not protecting
  -- them.
  --
  -- What still protects them is Guard A: if the other engagement is on the
  -- phone with them right now, the scheduled dial is refused
  -- `candidate_call_in_flight` — one line, one conversation, always.
  --
  -- ── 0083 DELTA (candidate-level daily pre-check) ─────────────────────
  -- Same narrowing as the engagement-level pre-check and the index: an
  -- infra-deferred abandonment on ANOTHER engagement of this candidate is
  -- EXCLUDED, so a pool hiccup on engagement A does not wedge a same-day cold
  -- call on engagement B. A reclaim-abandoned row (abandon_reason NULL) on
  -- another engagement — a call that reached this person — still charges the
  -- candidate's day, so the anti-harassment guard holds.
  -- ▼ 0114 C8-a guard B
  if p_kind in ('initial','no_answer_retry') then
    select e.candidate_id into v_hit_candidate
      from screening_v2.phone_call_attempts a
      join screening_v2.phone_engagements e on e.id = a.engagement_id
     where e.candidate_id = any (v_line_candidates)
       and a.engagement_id <> p_engagement_id
       and a.ist_date = v_ist_date
       and a.kind in ('initial','no_answer_retry','scheduled')
       -- NULL-SAFE: see the index predicate (reclaim rows carry NULL reason).
       and (a.state <> 'abandoned'
            or a.abandon_reason is distinct from 'infra_deferred')
     order by (e.candidate_id = v_eng.candidate_id) desc
     limit 1;
    if found then
      return jsonb_build_object('status', 'candidate_daily_attempt_exists',
                                'ist_date', v_ist_date,
                                'scope', case when v_hit_candidate = v_eng.candidate_id
                                              then 'candidate' else 'line' end);
    end if;
  end if;
  -- ▲ 0114 C8-a guard B

  -- ── 0094: THE FLEET DAILY CAP ──────────────────────────────────────
  -- The blast-radius control that lets `PHONE_DIAL_SCOPE=pipeline` retire
  -- the per-number allowlist. Until now the only thing bounding how many
  -- DISTINCT people the dialer could ring in a day was that an operator had
  -- to paste each number's digest into `PHONE_DIAL_ALLOWLIST` by hand.
  -- `phone_max_concurrent()` bounds SIMULTANEITY, not VOLUME: ten at a time,
  -- all day, is thousands of calls.
  --
  -- It lives HERE, inside the sole grantor, under the same advisory lock as
  -- every other guard, for the reason `phone-screening/config.ts` states
  -- about knobs generally: a cap enforced in TypeScript is decoration. Any
  -- other caller bypasses it, and two API replicas racing would each read a
  -- count below the cap and both admit. Counted under
  -- `pg_advisory_xact_lock(hashtext('phone_admission'))`, count-then-refuse
  -- is atomic by construction.
  --
  -- COUNTED, NEVER STORED. Derived from `phone_call_attempts` at decision
  -- time, so there is no counter to drift, to reset at IST midnight, or to
  -- leave wrong after a manual row change.
  --
  -- ── WHY THIS SITS BEFORE THE CONCURRENCY CAP ───────────────────────
  -- Both refusals can be true at once, and the caller is told only the first.
  -- `at_capacity` clears BY ITSELF as live calls end; `fleet_daily_cap_reached`
  -- clears at IST midnight and not before. Reporting the self-clearing one
  -- first sends an operator to wait for calls to finish that will not help —
  -- the precise misreport `rpc-contract.ts` promises this status will not
  -- make. The one that clears LAST is the one that must be reported.
  --
  -- ── `reconnect` IS EXCLUDED ────────────────────────────────────────
  -- Load-bearing rather than cosmetic. A reconnect redeems a budget already
  -- charged at the grant (apply_phone_event #19); refusing it would strand
  -- the engagement in `reconnecting` with no edge out — the cap would be
  -- enforced by wedging rows rather than by declining calls. Same reasoning
  -- the no-answer budget above states for itself.
  --
  -- ── `scheduled` IS COUNTED BUT NEVER REFUSED ───────────────────────
  -- This is the distinction Guard B above spends a paragraph on, and an
  -- earlier draft of this block got it wrong in the direction that breaks a
  -- promise. A scheduled dial is NOT a cold call: it is a slot the candidate
  -- or HR booked, and `schedule_phone_appointment` sources it `hr_manual` or
  -- `candidate_voice`. Refusing it means the candidate agreed to a time,
  -- nobody rang, and the appointment sat `scheduled` until the expiry sweep
  -- marked it `missed` — with the only signal a counter on a health page,
  -- which is the exact failure shape this whole migration exists to end.
  --
  -- It is still COUNTED, because it is a real billable call and the ceiling
  -- is about spend and blast radius. So a day full of booked slots can push
  -- the count past the ceiling and stop COLD calls, which is right: the
  -- people who asked to be called still are, and the people who did not are
  -- not rung by a runaway.
  --
  -- The infra-defer narrowing matches the per-engagement and per-candidate
  -- daily pre-checks and the 0083 index predicate exactly: a pool hiccup
  -- that placed no call must not spend the fleet's day. Reclaim rows carry
  -- a NULL `abandon_reason` and IS DISTINCT FROM keeps them counted, because
  -- those calls did reach somebody.
  --
  -- THE DAY KEY IS `p_now`, not the machine clock, exactly like every other
  -- guard in this function. That is a deliberate, structurally-enforced
  -- property (`phone-screening-rpc-contract.test.ts` asserts no RPC body
  -- reads the clock), and it means the ceiling is only as strong as the
  -- caller's clock: a caller supplying a date inside the IST window gets that
  -- date's budget. Production has exactly one caller and it passes the real
  -- instant. Anything that backfills or replays MUST pass the true `p_now`,
  -- or it will both mint a fresh budget and write a wrong `ist_date` into the
  -- per-IST-day uniqueness index.
  if p_kind in ('initial','no_answer_retry') then
    select count(*) into v_day_dials
      from screening_v2.phone_call_attempts
     where ist_date = v_ist_date
       and kind in ('initial','no_answer_retry','scheduled')
       and (state <> 'abandoned'
            or abandon_reason is distinct from 'infra_deferred');
    if v_day_dials >= v_max_daily then
      return jsonb_build_object('status', 'fleet_daily_cap_reached',
                                'ist_date', v_ist_date,
                                'dials_today', v_day_dials,
                                'max_daily', v_max_daily);
    end if;
  end if;

  -- ── The fleet cap: a DB-derived count, never a stored counter ──────
  -- Counted under the advisory lock, over live states holding an
  -- UNEXPIRED lease. A lease that is not actively renewed by P5's
  -- heartbeat expires and frees its slot; that is a stated dependency,
  -- not a hidden one.
  select count(*) into v_live
    from screening_v2.phone_call_attempts
   where state in ('admitted','ringing','answered_unclassified','human','machine')
     and lease_expires_at > p_now;
  if v_live >= v_max_concurrent then
    return jsonb_build_object('status', 'at_capacity', 'live', v_live,
                              'max_concurrent', v_max_concurrent);
  end if;

  -- ── Everything below is one transaction: attempt + lease + job ─────
  select coalesce(max(attempt_seq), 0) + 1 into v_seq
    from screening_v2.phone_call_attempts
   where engagement_id = p_engagement_id;

  -- `v_day_seq` was decided ABOVE, in the same place as the refusal, and is
  -- not recomputed here. An earlier draft had the count in this position,
  -- behind 0083's untouched `exists(...)` pre-check — which meant the second
  -- same-day dial was refused ~180 lines before this line could ever run, and
  -- the entire same-day retry feature was dead code. Deciding the sequence
  -- and the refusal at one site is what stops that recurring.

  v_lease_token   := gen_random_uuid();
  v_lease_expires := p_now + (greatest(5, least(coalesce(p_lease_seconds, 60), 900))
                              * interval '1 second');

  begin
    insert into screening_v2.phone_call_attempts
      (engagement_id, attempt_seq, epoch, kind, state, ist_date, ist_day_seq,
       prior_engagement_state, lease_token, lease_owner, lease_expires_at,
       admitted_at, created_at)
    values
      (p_engagement_id, v_seq, v_eng.epoch, p_kind, 'admitted', v_ist_date,
       v_day_seq, v_eng.state, v_lease_token, p_lease_owner, v_lease_expires,
       p_now, p_now)
    returning id into v_attempt_id;
  exception
    -- The ONLY handled condition, and it is handled narrowly. Two
    -- different indexes can raise it and they mean different things, so
    -- the constraint name is read rather than guessed: reporting a
    -- same-day race as an in-flight attempt would send an operator
    -- looking for a call that is not happening.
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      -- BOTH names are matched. 0095 replaces
      -- `uq_phone_attempts_one_per_ist_day` with
      -- `uq_phone_attempts_per_ist_day_seq`, and this handler was written
      -- against the old name. Left unchanged, every race lost on the NEW
      -- index would fall through to `attempt_in_flight` — precisely the
      -- misreport the comment above forbids, and one that sends an operator
      -- looking for a call that is not happening. The old name is kept so
      -- the handler stays correct against a database where 0095 has not yet
      -- been applied.
      if v_constraint in ('uq_phone_attempts_one_per_ist_day',
                          'uq_phone_attempts_per_ist_day_seq') then
        return jsonb_build_object('status', 'daily_attempt_exists',
                                  'ist_date', v_ist_date,
                                  'max_per_day', 2);
      end if;
      return jsonb_build_object('status', 'attempt_in_flight',
                                'constraint', v_constraint);
  end;

  update screening_v2.phone_call_attempts
     set participant_identity = 'phone-' || v_attempt_id::text
   where id = v_attempt_id;

  update screening_v2.phone_engagements
     set state             = 'dialing',
         state_reason      = null,
         last_attempt_at   = p_now,
         -- Pin WHICH consent record authorised this dial, so the
         -- authority for a call is auditable after the fact rather than
         -- re-derived from whatever the latest record happens to be.
         consent_record_id = v_consent.id,
         version           = version + 1,
         updated_at        = p_now
   where id = p_engagement_id;

  -- ── Queue admission, in this SAME transaction ──────────────────────
  -- The 0040 shape verbatim: untargeted `on conflict do nothing` so the
  -- guard covers every unique index, a read-back of a CLAIMABLE job when
  -- the insert is skipped, and a fail-closed raise when neither exists.
  -- Returning `ok` must mean live work exists.
  --
  -- The dedup key is ATTEMPT-scoped, so it is unique by construction and
  -- `uq_job_queue_dedup_active` is only a secondary guard; a stale
  -- engagement-scoped key could otherwise wedge an engagement forever.
  -- The payload is camelCase because that is what the handler will read;
  -- snake_case dead-letters the job as a malformed payload — the
  -- documented 0040 trap. It carries an opaque attempt id and nothing
  -- else: no phone number, no name, no provider field, no token, no URL.
  v_dedup_key := 'phone.dial:' || v_attempt_id::text;

  insert into screening_v2.job_queue
    (name, payload, status, dedup_key,
     attempts, max_attempts, priority, scheduled_at, created_at)
  values
    (v_queue_name,
     jsonb_build_object('provider', 'phone', 'attemptId', v_attempt_id),
     'pending',
     v_dedup_key,
     0, v_job_max_attempts, 0, p_now, p_now)
  on conflict do nothing
  returning id into v_job_id;

  if v_job_id is null then
    select id into v_job_id
      from screening_v2.job_queue
     where name = v_queue_name
       and dedup_key = v_dedup_key
       and status in ('pending', 'delayed')
     limit 1;
    if v_job_id is null then
      -- Fail CLOSED. Aborting rolls back the attempt, the lease, the
      -- engagement transition and the audit row together, so the
      -- engagement rests truthfully in its prior state with every budget
      -- intact and its future eligibility unchanged. An admission that
      -- cannot schedule work must not report that it did.
      raise exception 'phone_dial_enqueue_failed'
        using errcode = 'data_exception',
              detail  = 'no live phone.dial job could be admitted';
    end if;
  end if;

  -- The slot that authorised this dial has been spent. `fulfilled` is
  -- written HERE, at the dial, rather than at the answer: the slot's job
  -- was to authorise a call at a time the candidate agreed to, and that
  -- job is done the moment the call is admitted. What the call then does
  -- is the attempt's business, and the attempt records it. Leaving the
  -- slot live instead would keep a stale entry on HR's calendar and push
  -- every later booking down the supersede path.
  if p_kind = 'scheduled' then
    update screening_v2.phone_appointments
       set status     = 'fulfilled',
           version    = version + 1,
           updated_at = p_now
     where engagement_id = p_engagement_id
       and status in ('scheduled', 'confirmed')
    returning id into v_apt_id;
  end if;

  insert into screening_v2.audit_events
    (actor_id, actor_type, action, target_type, target_id, result, metadata)
  values
    -- A worker/domain action: the documented all-zero system sentinel
    -- with actor_type 'system' (the 0024 precedent), never a human
    -- identity. OPERATOR actions — the halt RPCs, and a calendar action
    -- with a named actor — use actor_type 'recruiter' with the admin
    -- identity in actor_id, falling back to the house recruiter sentinel
    -- 00000000-0000-4000-8000-000000000001 (the 0035/0040/0041
    -- precedent). Two sentinels because there are two actor types, and
    -- chk_audit_actor_type is what makes the distinction load-bearing.
    ('00000000-0000-0000-0000-000000000000'::uuid, 'system',
     'phone_attempt_admitted', 'phone_call_attempt', v_attempt_id::text, 'success',
     -- Opaque ids and stable codes only. No number, no digest, no
     -- provider field, no lease token.
     jsonb_build_object('engagement_id', p_engagement_id,
                        'attempt_seq', v_seq,
                        'kind', p_kind,
                        'epoch', v_eng.epoch,
                        'ist_date', v_ist_date,
                        'live_before', v_live,
                        'max_concurrent', v_max_concurrent,
                        'fulfilled_appointment', v_apt_id is not null));

  return jsonb_build_object('status', 'ok',
                            'attempt_id', v_attempt_id,
                            'attempt_seq', v_seq,
                            'kind', p_kind,
                            'epoch', v_eng.epoch,
                            'ist_date', v_ist_date,
                            'lease_token', v_lease_token,
                            'lease_expires_at', v_lease_expires,
                            'live_before', v_live);
end;
$$;

revoke all on function screening_v2.admit_phone_attempt(uuid, text, text, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.admit_phone_attempt(uuid, text, text, integer, timestamptz)
  to service_role;

comment on function screening_v2.admit_phone_attempt is
  'RPC-authoritative admission. Since 0045 it also refuses a dial to a person '
  'who is already on a call through ANOTHER engagement '
  '(candidate_call_in_flight) or who has already been called today through '
  'one (candidate_daily_attempt_exists) — every 0042 index is keyed by '
  'engagement, and a person is not. Since 0114 (C8) both refusals key on the '
  'phone LINE (every candidate row with the same phone_e164), because one '
  'person can sit on several candidate rows; the refusal carries a `scope` '
  'detail (candidate|line) and never names the other row. Both refusals are '
  'free. 0130 (M017, ADR-0018): a phone_parsing application, which has no '
  'resume by definition, skips only the resume/ingestion gate; every other '
  'gate is unchanged. Service-role-only. 0208: the cold / warm routing gate '
  'after the halt read (phone_route_admit): mapping_not_enabled with the routing verdict, or '
  'engagement_terminal cancelled / stage_conflict; a legacy row is unchanged.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §9. ensure_ashby_phone_engagement: 0130 §4, its newest declaration, byte for byte, plus hunks
-- marked `0208`: a declare block; the hand-over before the identity check; the routing block before
-- the mapping and role checks (a blocked or conflicting link closes its waiting cycle, no consent
-- minted, on a paused job too); the mapping role check (one `was:` line), which for a cold or
-- governed link accepts any role of the job's family (role_id, cold_role_id, warm_role_id) and is
-- the 0130 text for a legacy link; the duplicate hold keyed by the job's role family once routing
-- is live or for a cold link, when a lane column is set (the 0114 text otherwise); and the cold
-- consent basis (ashby_new_lead). Stripping them restores the 0130 body exactly.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.ensure_ashby_phone_engagement(
  p_application_link_id uuid,
  p_now timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_link screening_v2.ashby_application_links%rowtype;
  v_map screening_v2.ashby_job_mappings%rowtype;
  v_candidate screening_v2.candidates%rowtype;
  v_ing_state text;
  v_eng screening_v2.phone_engagements%rowtype;
  v_template screening_v2.consent_templates%rowtype;
  v_consent screening_v2.consent_records%rowtype;
  v_next timestamptz;
  -- ▼ 0208 routing declare
  v_lane_role uuid;
  -- ▲ 0208 routing declare
begin
  perform pg_advisory_xact_lock(
    hashtext('ashby_phone_engagement'),
    hashtext(coalesce(p_application_link_id::text, ''))
  );

  select * into v_link
    from screening_v2.ashby_application_links
   where id = p_application_link_id and provider = 'ashby'
   for update;
  if not found then
    return jsonb_build_object('status', 'application_not_found');
  end if;

  if v_link.candidate_id is null then
    return jsonb_build_object('status', 'candidate_missing');
  end if;

  select * into v_candidate
    from screening_v2.candidates
   where id = v_link.candidate_id;
  if not found then
    return jsonb_build_object('status', 'candidate_missing');
  end if;

  -- Automatic Ashby materialization is allowed to create only the first
  -- cycle. A terminal cycle is history, not an invitation to create an
  -- implicit re-screen; explicit re-screen intent owns every later cycle.
  if not exists (
    select 1 from screening_v2.phone_engagements
     where application_link_id = v_link.id
  ) then
    insert into screening_v2.phone_engagements (
      application_link_id, candidate_id, role_id, cycle_number,
      state, state_reason
    ) values (
      v_link.id, v_candidate.id, v_candidate.role_id, 1,
      'pending_prereqs', 'evaluating'
    );
  end if;

  select * into v_eng
    from screening_v2.phone_engagements
   where application_link_id = v_link.id
   order by cycle_number desc, created_at desc, id desc
   limit 1
   for update;

  if v_eng.terminal_at is not null then
    return jsonb_build_object('status', 'engagement_terminal', 'state', v_eng.state);
  end if;
  if v_eng.state not in ('pending_prereqs', 'eligible') then
    return jsonb_build_object('status', 'engagement_active', 'state', v_eng.state,
                              'engagement_id', v_eng.id);
  end if;
  -- ▼ 0208 routing hand-over
  -- A cold or governed Hello Christy cycle whose conversation has not begun is handed to its
  -- lane's agent first (engagement, candidate, never-started sessions), so the identity and
  -- role checks below see the agent that will call. A legacy link is never touched.
  if screening_v2.phone_route_sync_agent(v_link.id, v_eng.id, p_now) then
    select * into v_candidate from screening_v2.candidates where id = v_link.candidate_id;
    select * into v_eng from screening_v2.phone_engagements where id = v_eng.id;
  end if;
  -- ▲ 0208 routing hand-over

  if v_eng.candidate_id <> v_candidate.id
     or v_eng.role_id is distinct from v_candidate.role_id then
    update screening_v2.phone_engagements
       set state_reason = 'identity_mismatch', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'identity_mismatch', 'engagement_id', v_eng.id);
  end if;

  if v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled') then
    update screening_v2.phone_engagements
       set state = 'cancelled', state_reason = 'application_terminal',
           terminal_at = p_now, updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'application_terminal', 'engagement_id', v_eng.id);
  end if;
  -- ▼ 0208 routing block
  -- Moved between New Lead and Hello Christy (blocked at import or re-import, or seen in the
  -- stage history after routing went live): this cycle is closed as cancelled / stage_conflict,
  -- no consent is minted, and the person reads "Not called", on a paused job too (checked
  -- before the mapping and role checks). Before go-live a link that is not blocked never enters
  -- here (the history check is off until then).
  if v_link.routing_block is not null
     or screening_v2.phone_route_stage_conflict(v_link.id) then
    perform screening_v2.phone_route_block_link(v_link.id, p_now);
    perform screening_v2.phone_route_close(v_eng.id, array['pending_prereqs', 'eligible'],
                                           'ensure', p_now);
    return jsonb_build_object('status', 'engagement_terminal', 'state', 'cancelled',
                              'reason', 'stage_conflict', 'engagement_id', v_eng.id);
  end if;
  -- ▲ 0208 routing block

  select * into v_map
    from screening_v2.ashby_job_mappings
   where id = v_link.job_mapping_id;
  -- ▼ 0208 role check
  -- was: if not found or v_map.status <> 'enabled' or v_map.role_id is distinct from v_candidate.role_id then
  -- A legacy link: exactly the 0130 test. A cold or governed link: the candidate's role must be
  -- one of the job's agents (role_id, cold_role_id, warm_role_id); which one may dial is decided
  -- at admission (the verdict and the hand-over).
  if not found or v_map.status <> 'enabled'
     or (case when screening_v2.phone_route_link_lane(v_link.id, p_now) = 'legacy'
              then v_map.role_id is distinct from v_candidate.role_id
              else not coalesce(v_candidate.role_id = any (array_remove(
                     array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id], null)), false)
         end) then
  -- ▲ 0208 role check
    update screening_v2.phone_engagements
       set state_reason = 'mapping_not_enabled', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'mapping_not_enabled', 'engagement_id', v_eng.id);
  end if;

  -- ▼ 0130 M017-b intake gate open
  if v_link.intake_type is distinct from 'phone_parsing' then
  -- ▲ 0130 M017-b intake gate open
  select state into v_ing_state
    from screening_v2.ashby_resume_ingestions
   where application_link_id = v_link.id;
  if v_ing_state is distinct from 'ready' then
    update screening_v2.phone_engagements
       set state_reason = 'ingestion_not_ready', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'ingestion_not_ready', 'engagement_id', v_eng.id);
  end if;
  -- ▼ 0130 M017-b intake gate close
  end if;
  -- ▲ 0130 M017-b intake gate close

  if not coalesce(v_candidate.phone_valid, false)
     or v_candidate.phone_e164 is null
     or v_candidate.phone_e164 !~ '^\+91[6-9][0-9]{9}$' then
    update screening_v2.phone_engagements
       set state_reason = 'phone_invalid', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'phone_invalid', 'engagement_id', v_eng.id);
  end if;

  -- ▼ 0114 C8-b duplicate hold
  -- Same-role duplicate application (C8). ONLY a first-cycle engagement still
  -- in `pending_prereqs` that is not an HR rescreen child and was not
  -- released by an operator can be held: 0042 lets pending_prereqs reach
  -- only eligible|cancelled, an eligible row is never relabelled, and an HR
  -- rescreen cycle is never held. Placed after the phone_invalid return and
  -- BEFORE the consent checks, so no consent record is minted for a held row.
  --
  -- Lock order: the link and the engagement (locked above), THEN the
  -- `ashby_person_identity` advisory lock. It is keyed by ROLE: a hold needs
  -- the same role, so every row that could match this one serialises on the
  -- same key, and the second of two racing rows always sees the first one's
  -- committed promotion.
  --
  -- Another row blocks this one only when it is a DIFFERENT candidate row of
  -- the SAME role that matches on the phone line, the normalised email, or
  -- (external_candidate_id, job mapping) AND holds an engagement that is live
  -- past prerequisites (eligible, scheduled, dialing, in_call, reconnecting,
  -- awaiting_retry) or `completed`. A pending_prereqs row (held or not)
  -- promised no call and never blocks, so two stuck rows cannot hold each
  -- other; a withdrawn, failed, unreached or cancelled screen never blocks,
  -- so a re-application after it is screened.
  --
  -- The row stays pending_prereqs with state_reason duplicate_application.
  -- The result names only THIS engagement, never the other row; no number,
  -- email or external id is returned, logged or audited.
  if v_eng.state = 'pending_prereqs'
     and v_eng.cycle_number = 1
     and not exists (select 1 from screening_v2.phone_rescreen_requests r
                      where r.new_engagement_id = v_eng.id)
     and not exists (select 1 from screening_v2.phone_identity_hold_releases h
                      where h.engagement_id = v_eng.id) then
    -- ▼ 0208 role family open
    -- Once routing is live (or for a cold link), one person's cold and warm applications carry
    -- different roles, so the hold compares the job's whole role family (the else branch
    -- below). With no lane column set, or routing never live and a Hello Christy link (both
    -- switches off, agents merely attached), this is the 0114 text, unchanged.
    if (v_map.cold_role_id is null and v_map.warm_role_id is null)
       or (v_link.call_lane is distinct from 'cold' and screening_v2.phone_routing_go_live() is null) then
    -- ▲ 0208 role family open
    perform pg_advisory_xact_lock(
      hashtext('ashby_person_identity'),
      hashtext(coalesce(v_candidate.role_id::text, ''))
    );
    if exists (
      select 1
        from screening_v2.candidates c
        join screening_v2.phone_engagements o on o.candidate_id = c.id
       where c.id <> v_candidate.id
         and c.role_id = v_candidate.role_id
         and ((o.terminal_at is null and o.state <> 'pending_prereqs')
              or o.state = 'completed')
         and (c.phone_e164 = v_candidate.phone_e164
              or (nullif(btrim(v_candidate.email), '') is not null
                  and c.email is not null
                  and lower(btrim(c.email)) = lower(btrim(v_candidate.email)))
              or (v_link.external_candidate_id is not null
                  and exists (
                    select 1 from screening_v2.ashby_application_links l2
                     where l2.candidate_id = c.id
                       and l2.external_candidate_id = v_link.external_candidate_id
                       and l2.job_mapping_id = v_link.job_mapping_id)))
    ) then
      update screening_v2.phone_engagements
         set state_reason = 'duplicate_application', updated_at = p_now, version = version + 1
       where id = v_eng.id;
      return jsonb_build_object('status', 'duplicate_application', 'engagement_id', v_eng.id);
    end if;
    -- ▼ 0208 role family else
    else
      -- Every family role's identity lock, in one order, so two holds never deadlock and every
      -- row that could match this one serialises on a shared key.
      for v_lane_role in
        select distinct x from unnest(array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id, v_candidate.role_id]) x
         where x is not null order by x
      loop
        perform pg_advisory_xact_lock(hashtext('ashby_person_identity'), hashtext(v_lane_role::text));
      end loop;
      if exists (
        select 1
          from screening_v2.candidates c
          join screening_v2.phone_engagements o on o.candidate_id = c.id
         where c.id <> v_candidate.id
           and c.role_id = any (array[v_map.role_id, v_map.cold_role_id, v_map.warm_role_id, v_candidate.role_id])
           and ((o.terminal_at is null and o.state <> 'pending_prereqs')
                or o.state = 'completed')
           and (c.phone_e164 = v_candidate.phone_e164
                or (nullif(btrim(v_candidate.email), '') is not null
                    and c.email is not null
                    and lower(btrim(c.email)) = lower(btrim(v_candidate.email)))
                or (v_link.external_candidate_id is not null
                    and exists (
                      select 1 from screening_v2.ashby_application_links l2
                       where l2.candidate_id = c.id
                         and l2.external_candidate_id = v_link.external_candidate_id
                         and l2.job_mapping_id = v_link.job_mapping_id)))
      ) then
        update screening_v2.phone_engagements
           set state_reason = 'duplicate_application', updated_at = p_now, version = version + 1
         where id = v_eng.id;
        return jsonb_build_object('status', 'duplicate_application', 'engagement_id', v_eng.id);
      end if;
    end if;
    -- ▲ 0208 role family else
  end if;
  -- ▲ 0114 C8-b duplicate hold
  if v_link.submitted_at is null or v_link.submitted_at > p_now + interval '5 minutes' then
    update screening_v2.phone_engagements
       set state_reason = 'consent_evidence_missing', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_evidence_missing', 'engagement_id', v_eng.id);
  end if;

  select * into v_consent
    from screening_v2.consent_records
   where candidate_id = v_candidate.id
   order by created_at desc, id desc
   limit 1;

  if found and v_consent.status <> 'granted' then
    update screening_v2.phone_engagements
       set state_reason = 'consent_not_granted', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_not_granted', 'engagement_id', v_eng.id);
  end if;

  if not found then
    select * into v_template
      from screening_v2.consent_templates
     where is_active
     order by updated_at desc, id desc
     limit 1;
    if not found or v_template.required_consents is null then
      update screening_v2.phone_engagements
         set state_reason = 'consent_template_inactive', updated_at = p_now, version = version + 1
       where id = v_eng.id;
      return jsonb_build_object('status', 'consent_template_inactive', 'engagement_id', v_eng.id);
    end if;

    insert into screening_v2.consent_records (
      candidate_id, source, proof, created_at, updated_at, version, consents,
      status, classification_level
    ) values (
      v_candidate.id,
      'job_application',
      jsonb_build_object('basis', 'ashby_application_submission', 'application_link_id', v_link.id),
      v_link.submitted_at,
      p_now,
      v_template.version,
      v_template.required_consents,
      'granted',
      3
    ) returning * into v_consent;
    -- ▼ 0130 M017-c consent basis
    if v_link.intake_type = 'phone_parsing' then
      update screening_v2.consent_records
         set proof = proof || jsonb_build_object('basis','ashby_ai_stage_application','intake_type','phone_parsing')
       where id = v_consent.id
      returning * into v_consent;
    end if;
    -- ▲ 0130 M017-c consent basis
    -- ▼ 0208 cold consent basis
    -- A New Lead lead did not apply to this screening: its minted record says so (basis
    -- ashby_new_lead, lane cold). Source stays job_application.
    if v_link.call_lane = 'cold' then
      update screening_v2.consent_records
         set proof = proof || jsonb_build_object('basis', 'ashby_new_lead', 'lane', 'cold')
       where id = v_consent.id
      returning * into v_consent;
    end if;
    -- ▲ 0208 cold consent basis

    update screening_v2.candidates
       set consent_source = 'job_application', consent_at = v_link.submitted_at,
           updated_at = p_now
     where id = v_candidate.id;
  end if;

  if v_consent.expires_at is not null and v_consent.expires_at <= p_now then
    update screening_v2.phone_engagements
       set state_reason = 'consent_expired', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_expired', 'engagement_id', v_eng.id);
  end if;

  select * into v_template
    from screening_v2.consent_templates
   where is_active
   order by updated_at desc, id desc
   limit 1;
  if not found or not (v_template.required_consents <@ v_consent.consents) then
    update screening_v2.phone_engagements
       set state_reason = 'consent_subset_missing', updated_at = p_now, version = version + 1
     where id = v_eng.id;
    return jsonb_build_object('status', 'consent_subset_missing', 'engagement_id', v_eng.id);
  end if;

  v_next := case
    when screening_v2.phone_ist_window_open(p_now) then p_now
    else screening_v2.phone_next_window_open(p_now)
  end;

  update screening_v2.phone_engagements
     set state = 'eligible', state_reason = null, consent_record_id = v_consent.id,
         next_eligible_at = v_next, updated_at = p_now, version = version + 1
   where id = v_eng.id;

  return jsonb_build_object(
    'status', case when v_next <= p_now then 'eligible' else 'scheduled_next_window' end,
    'engagement_id', v_eng.id,
    'next_eligible_at', v_next
  );
end;
$$;

revoke all on function screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.ensure_ashby_phone_engagement(uuid, timestamptz)
  to service_role;

comment on function screening_v2.ensure_ashby_phone_engagement is
  'Ashby prerequisite evaluator: materialises cycle 1 and promotes '
  'pending_prereqs -> eligible when every prerequisite holds. POLICY (0114, '
  'C8): a first-cycle pending_prereqs engagement is HELD (state_reason '
  'duplicate_application, status duplicate_application) when a different '
  'candidate row of the SAME role matches it on phone line, normalised email '
  'or (external_candidate_id, job mapping) and holds an engagement past '
  'prerequisites or completed. HR rescreen cycles, eligible rows, other roles '
  'and released engagements are never held; a withdrawn, failed, unreached or '
  'cancelled screen never blocks a re-application. The hold mints no consent, '
  'names only this engagement, and is lifted by release_phone_identity_hold. '
  'Never creates an attempt or a queue job. 0130 (M017, ADR-0018): a '
  'phone_parsing link skips only the ingestion gate, and the consent record '
  'it mints carries the proof basis ashby_ai_stage_application. '
  'Service-role-only. 0208: a cold or governed Hello Christy cycle is handed to its lane''s '
  'agent, accepts any role of the job''s family, is held across that family, and a blocked or '
  'conflicting link closes its waiting cycle as cancelled / stage_conflict; a legacy link is '
  'unchanged.';

-- ═════════════════════════════════════════════════════════════════════════════════════════════
-- §10. phone_due_row_dialable: 0186, its newest declaration, byte for byte, plus one hunk marked
-- `0208` after the mapping check: a row whose routing verdict is a lane refusal (lane_off,
-- lane_no_agent, lane_agent_type) leaves the dialable read while blocked, so it never holds the
-- head of the queue; a stage_conflict row stays so its first offer closes it. Stripping the hunk
-- restores the 0186 body exactly.
-- ═════════════════════════════════════════════════════════════════════════════════════════════
create or replace function screening_v2.phone_due_row_dialable(
  p_engagement_id uuid,
  p_now           timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select coalesce((
    select
      -- a. The runtime's gates that admission does not hold.
      --    A scheduled engagement is due when its live appointment has started.
      (e.state <> 'scheduled' or exists (
         select 1 from screening_v2.phone_appointments a
          where a.engagement_id = e.id
            and a.status in ('scheduled', 'confirmed')
            and a.starts_at <= p_now))
      --    A bound session must still be resumable, or the session port refuses the row.
      and (e.session_id is null or exists (
         select 1 from screening_v2.call_sessions s
          where s.id = e.session_id
            and s.mode = 'live'
            and s.status in ('created', 'waiting', 'in_progress')))
      -- b. Admission's benign row refusals, in admission's order.
      and l.terminal_state is null                                     -- application_terminal
      and l.lifecycle not in ('completed', 'cancelled')                 -- application_not_live
      and exists (select 1 from screening_v2.ashby_job_mappings m       -- mapping_not_enabled
                   where m.id = l.job_mapping_id and m.status = 'enabled')
      -- ▼ 0208 routing
      -- A lane refusal (lane_off, lane_no_agent, lane_agent_type) leaves the read while blocked,
      -- so it never holds the head of the queue; ok and stage_conflict stay (admission closes a
      -- conflict on its first offer). Every legacy row is ok.
      and screening_v2.phone_route_verdict(
            e.id,
            case e.state when 'reconnecting' then 'reconnect'
                         when 'scheduled' then 'scheduled'
                         else 'initial' end,
            p_now) in ('ok', 'stage_conflict')
      -- ▲ 0208 routing
      and (
        -- ingestion_not_ready is a STARVING refusal: such a row stays in the read, whatever
        -- admission would check after it, so the starvation alarm keeps seeing it. The gate
        -- applies only to a resume-backed application (0130's M017-a intake gate).
        (l.intake_type is distinct from 'phone_parsing'
         and (l.external_resume_file_handle is null
              or (select r.state from screening_v2.ashby_resume_ingestions r
                   where r.application_link_id = l.id) is distinct from 'ready'))
        or (
          -- consent_missing, consent_not_granted, consent_expired: the LATEST record, ordered
          -- as admission orders it.
          coalesce((
            select cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)
              from screening_v2.consent_records cr
             where cr.candidate_id = e.candidate_id
             order by cr.created_at desc, cr.id desc
             limit 1), false)
          and (
            -- consent_template_inactive is a lane refusal (starving): the row stays.
            not exists (select 1 from screening_v2.consent_templates t0 where t0.is_active)
            or (
              coalesce((                                                -- consent_subset_missing
                select (select t.required_consents
                          from screening_v2.consent_templates t
                         where t.is_active
                         order by t.updated_at desc, t.id desc
                         limit 1) <@ cr.consents
                  from screening_v2.consent_records cr
                 where cr.candidate_id = e.candidate_id
                 order by cr.created_at desc, cr.id desc
                 limit 1), false)
              and coalesce(c.phone_valid, false)                        -- phone_invalid
              and c.phone_e164 is not null
              and c.phone_e164 ~ '^\+91[6-9][0-9]{9}$'
              and not exists (select 1 from screening_v2.phone_suppressions s1   -- suppressed (line)
                               where s1.phone_sha256 = screening_v2.sha256_hex(c.phone_e164))
              and not exists (select 1 from screening_v2.phone_suppressions s2   -- suppressed (person)
                               where s2.candidate_id = e.candidate_id)
              and (e.next_eligible_at is null or e.next_eligible_at <= p_now)    -- not_yet_eligible
              -- The budget and the engagement's own day count apply to initial, no_answer_retry
              -- and scheduled; a reconnect redeems a budget charged at the grant.
              and (e.state = 'reconnecting'                             -- no_answer_budget_exhausted
                   or e.no_answer_attempts < e.no_answer_limit)
              and (e.state = 'reconnecting' or (                        -- daily_attempt_exists
                   select count(*) from screening_v2.phone_call_attempts a
                    where a.engagement_id = e.id
                      and a.ist_date = screening_v2.phone_ist_date(p_now)
                      and a.kind = any (array['initial', 'no_answer_retry', 'scheduled'])
                      and (a.state <> 'abandoned'
                           or a.abandon_reason is distinct from 'infra_deferred')) < 2)
              -- candidate_call_in_flight (Guard A, every kind): another engagement of this person
              -- or of anyone on this line has a live call. Two lookups instead of one OR: the
              -- person through the engagement candidate index, the line through the candidate
              -- phone index; attempts through the engagement index.
              and not exists (
                   select 1
                     from screening_v2.phone_engagements e2
                     join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                    where e2.candidate_id = e.candidate_id
                      and e2.id <> e.id
                      and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                      and a.lease_expires_at > p_now)
              and not exists (
                   select 1
                     from screening_v2.candidates c2
                     join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                     join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                    where c2.phone_e164 = c.phone_e164
                      and e2.id <> e.id
                      and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                      and a.lease_expires_at > p_now)
              -- candidate_daily_attempt_exists (Guard B): only a cold call (initial or
              -- no_answer_retry, i.e. an eligible engagement); scheduled and reconnect are exempt.
              and (e.state <> 'eligible' or (
                   not exists (
                     select 1
                       from screening_v2.phone_engagements e2
                       join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                      where e2.candidate_id = e.candidate_id
                        and e2.id <> e.id
                        and a.ist_date = screening_v2.phone_ist_date(p_now)
                        and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                        and (a.state <> 'abandoned'
                             or a.abandon_reason is distinct from 'infra_deferred'))
                   and not exists (
                     select 1
                       from screening_v2.candidates c2
                       join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
                       join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
                      where c2.phone_e164 = c.phone_e164
                        and e2.id <> e.id
                        and a.ist_date = screening_v2.phone_ist_date(p_now)
                        and a.kind in ('initial', 'no_answer_retry', 'scheduled')
                        and (a.state <> 'abandoned'
                             or a.abandon_reason is distinct from 'infra_deferred'))))
            )
          )
        )
      )
      from screening_v2.phone_engagements e
      join screening_v2.ashby_application_links l on l.id = e.application_link_id
      join screening_v2.candidates c on c.id = e.candidate_id
     where e.id = p_engagement_id
  ), false)
$$;

revoke all on function screening_v2.phone_due_row_dialable(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.phone_due_row_dialable(uuid, timestamptz) to service_role;

comment on function screening_v2.phone_due_row_dialable(uuid, timestamptz) is
  '0186 (M045 S5a): whether one due phone engagement can dial now: the runtime''s appointment and '
  'bound-session gates plus every benign row refusal of the admission function (0130), in '
  'admission''s order, each one index lookup for this row. Starving refusals keep the row. '
  'Read-only; never returns a number. Service-role-only. 0208: a row whose routing verdict is '
  'a lane refusal (lane_off, lane_no_agent, lane_agent_type) is not dialable now.';


notify pgrst, 'reload schema';
