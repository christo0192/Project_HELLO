-- M042 part A (0165): COMMITTED fixtures for the daily-cap race in scripts/test-ashby-partner.sh.
--
-- Two starts of one connection with ONE start left race each other from separate sessions; the
-- connection row lock inside the start must let exactly one through. Since part B slice S3 (0167)
-- the race runs the /book start partner_start_r1_invitation (0166), the one the API calls; the
-- partner connection below is not the home one and needs no attestation for it (R5). Parallel
-- sessions cannot see uncommitted fixtures, so this file commits them. It runs after every other
-- R1 suite in scripts/supabase-test.sh, and the TST-15 rehearsal that follows resets the database.
-- Fixture ids: 7f165000-0000-4000-8000-0005xxxxxxxx. No real data.

begin;
update screening_v2.call_sessions set status = 'failed', terminal_reason = 'worker_crash'
 where interview_round_id is not null and status in ('created', 'waiting', 'in_progress');
update screening_v2.r1_settings
   set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 15,
       monthly_cap_minutes = 100000, pause_line_minutes = 100000, dashboard_minutes = 0
 where singleton;
update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
insert into screening_v2.roles (id, title, interview_kind)
values ('7f165000-0000-4000-8000-000500000001', 'Partner race sales role', 'sales_r1');
insert into screening_v2.partner_connections (id, label, status, products, daily_start_cap, india_location_attested,
    india_location_attested_by, india_location_attested_at, service_user_id)
values ('7f165000-0000-4000-8000-000500000002', 'Partner race connection', 'active', array['r1'], 1, true,
        '7f165000-0000-4000-8000-000500000009', now(), '7f165000-0000-4000-8000-000500000009');
insert into screening_v2.partner_assessment_types (id, connection_id, product, role_id, name)
values ('7f165000-0000-4000-8000-000500000003', '7f165000-0000-4000-8000-000500000002', 'r1',
        '7f165000-0000-4000-8000-000500000001', 'AI Sales Mock Call Interview (20 min)');
commit;
