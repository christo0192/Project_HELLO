-- 0205: what the TA wrote about each candidate our bot scored, kept for calibration.
--
-- WHAT. For every Ashby application where a Christy AI scorecard reached Ashby (a SUCCEEDED
-- scorecard_write), HIKU keeps a copy of:
--   (1) every feedback form submitted on the application (any stage), with its rating and answers;
--   (2) the notes staff wrote on the Ashby candidate (notes are per Ashby candidate, not per application),
--       private ones included (owner D1: full text, staff only);
-- The archive reason, the stage reached and the TA decision are NOT copied again: the M031 progress
-- tables (0138) and 0198's candidate_ta_decisions already hold them; 0206's reads join them.
--
-- TABLES (all service-role only: RLS on, no policy, nothing granted to anon or authenticated):
--   ashby_ta_feedback_sync   one row per covered application link: when the worker reads it next, its
--                            lease, the last read, the last error code, and the progress values seen at
--                            the last read (the change detection of the claim).
--   ashby_ta_feedback        one row per Ashby feedback submission (unique on Ashby's id). Our own bot
--                            cards are kept too, marked author_kind 'bot_christy' / 'bot_r1', and every
--                            read leaves them out by that column (a wrong rule is a filter fix, never
--                            lost data). A submission a complete re-read no longer returns is marked
--                            gone_at, never deleted.
--   ashby_ta_notes           one row per (Ashby note, HIKU candidate): one Ashby person may be two HIKU
--                            candidates, each keeps its own copy, and an erasure of one never moves or
--                            keeps the other's.
--   ashby_ta_feedback_runs   one row per worker pass that did something: counts and codes only.
--
-- COVERAGE (ashby_ta_feedback_covered_links): provider ashby, a candidate, 0198's fences verbatim (not
-- ended by a data-subject erasure, no restriction or erasure request, not on the erasure list, not a
-- public booking import) and a SUCCEEDED scorecard_write on the link (any cycle). A verdict tag alone
-- never covers a link: a tag run with no verdict, or "Christy: Not interested", carries no AI
-- recommendation (owner: "track only candidates who got a scorecard of our bot's ai recommendation").
--
-- THE WORKER (integrations/ashby/ta-feedback-worker.ts, off unless ASHBY_TA_FEEDBACK_ENABLED=true):
--   claim_ashby_ta_feedback_due    seeds sync rows for newly covered links while the sync rows number
--                                  fewer than p_max_links (0 = no cap; the canary is a TOTAL), then
--                                  claims due rows FOR UPDATE OF the sync rows SKIP LOCKED under a lease
--                                  token. Due: next_check_at has passed, or (no error on the row) the
--                                  progress row's status, stage or Ashby updatedAt differ from the copies
--                                  seen at the last read. An erroring row waits for its own backoff.
--   record_ashby_ta_feedback       one transaction per link, only while the lease token holds: copies the
--                                  seen values on EVERY outcome (ok, error, deferred), upserts feedback and
--                                  notes after a complete read and marks the missing ones gone; a read
--                                  that was not complete (null) leaves the stored rows as they are.
--   record_ashby_ta_feedback_run   one counts-only run row; prunes run rows older than 30 days.
--   ashby_ta_feedback_health       counts only, for the admin status route.
--   ashby_ta_notes_clear_private_text   nulls the stored text of private notes (the D1 switch set to skip).
--   ashby_ta_feedback_purge        deletes every stored card, note and sync row (the Legal "way back":
--                                  unset the switch FIRST, then purge, or the next pass refills).
--
-- ERASURE ALWAYS WINS. A candidate delete cascades to both tables. A link put on the erasure list
-- (lib/dsar.ts, before the candidate goes) fires a trigger that deletes the link's cards and sync row
-- and every card and note of the link's candidate. A restriction or erasure request stops the reads
-- (the claim's coverage) and record refuses to write for a link that is no longer covered.
--
-- PRIVACY. Feedback answers and note text are staff-written free text about a candidate: stored as
-- received (bounded and cleaned of control characters by the API), shown only to staff, never logged.
-- Staff identity: an opaque Ashby user id and a display name (owner D2), never an email. No email,
-- phone, file, link, location or compensation value is ever stored (the API keeps answer values only
-- for a closed list of field types).
--
-- LOCKS. FIRST, one subtransaction takes every table lock this migration needs, NOWAIT, all or none,
-- tried 60 times 50 ms apart (about 3 s; 0198's pattern), then the migration fails with
-- ta_feedback_lock_busy: SHARE ROW EXCLUSIVE on candidates and ashby_application_links (the new tables'
-- foreign keys) and on ashby_erased_application_links (its new trigger). Held only while this
-- migration's transaction runs (table and function definitions, no row written).
--
-- ADDITIVE. Four new tables, new functions, one new trigger on the erasure list. Re-runnable. No revert
-- needed: with the switch off nothing writes; the purge empties the tables.
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §0 FIRST: every table lock, all or none, never waiting (see LOCKS)
-- ═══════════════════════════════════════════════════════════════════════
do $lock$
declare
  v_try integer := 0;
begin
  loop
    begin
      lock table screening_v2.candidates in share row exclusive mode nowait;
      lock table screening_v2.ashby_application_links in share row exclusive mode nowait;
      lock table screening_v2.ashby_erased_application_links in share row exclusive mode nowait;
      exit;
    exception when lock_not_available then
      v_try := v_try + 1;
      if v_try >= 60 then
        raise exception 'ta_feedback_lock_busy' using
          hint = 'live work held candidates or an Ashby link table for about 3 s; re-run the migration';
      end if;
      perform pg_sleep(0.05);
    end;
  end loop;
end;
$lock$;

-- ═══════════════════════════════════════════════════════════════════════
-- §1 tables
-- ═══════════════════════════════════════════════════════════════════════

create table if not exists screening_v2.ashby_ta_feedback_sync (
  application_link_id   uuid primary key references screening_v2.ashby_application_links(id) on delete cascade,
  next_check_at         timestamptz not null default now(),
  lease_token           uuid,
  leased_until          timestamptz,
  attempts              integer not null default 0,
  last_read_at          timestamptz,
  check_error_code      text,
  seen_status           text,
  seen_stage_id         text,
  seen_ashby_updated_at timestamptz,
  feedback_complete     boolean not null default false,
  notes_complete        boolean not null default false,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint chk_ashby_ta_feedback_sync_lease check ((lease_token is null) = (leased_until is null)),
  constraint chk_ashby_ta_feedback_sync_attempts check (attempts between 0 and 1000000),
  constraint chk_ashby_ta_feedback_sync_error check (
    check_error_code is null or check_error_code ~ '^[a-z0-9_.:-]{1,64}$'),
  constraint chk_ashby_ta_feedback_sync_seen_status check (
    seen_status is null or seen_status in ('Active', 'Hired', 'Archived', 'Lead')),
  constraint chk_ashby_ta_feedback_sync_seen_stage check (
    seen_stage_id is null or (seen_stage_id ~ '^[A-Za-z0-9_.:-]+$' and length(seen_stage_id) <= 256))
);
comment on table screening_v2.ashby_ta_feedback_sync is
  '0205: one row per Ashby application link the TA feedback worker covers: when it is read next, its '
  'lease, the last read and error code, and the progress values seen at the last read. Codes, ids and '
  'times only. Follows its link on delete. Service-role only.';
create index if not exists idx_ashby_ta_feedback_sync_due
  on screening_v2.ashby_ta_feedback_sync (next_check_at);

create table if not exists screening_v2.ashby_ta_feedback (
  id                  uuid primary key default gen_random_uuid(),
  ashby_feedback_id   text not null,
  application_link_id uuid not null references screening_v2.ashby_application_links(id) on delete cascade,
  candidate_id        uuid not null references screening_v2.candidates(id) on delete cascade,
  author_kind         text not null,
  form_kind           text not null,
  author_user_id      text,
  author_name         text,
  form_definition_id  text,
  form_title          text,
  interview_id        text,
  submitted_at        timestamptz,
  overall_value       text,
  overall_label       text,
  answers             jsonb not null default '[]'::jsonb,
  truncated           boolean not null default false,
  content_hash        text not null,
  first_seen_at       timestamptz not null default now(),
  last_seen_at        timestamptz not null default now(),
  gone_at             timestamptz,
  constraint uq_ashby_ta_feedback_ashby_id unique (ashby_feedback_id),
  constraint chk_ashby_ta_feedback_id check (ashby_feedback_id ~ '^[A-Za-z0-9_.:-]+$' and length(ashby_feedback_id) <= 256),
  constraint chk_ashby_ta_feedback_author_kind check (author_kind in ('ta', 'bot_christy', 'bot_r1')),
  constraint chk_ashby_ta_feedback_form_kind check (form_kind in ('christy', 'r1', 'other')),
  constraint chk_ashby_ta_feedback_author_id check (
    author_user_id is null or (author_user_id ~ '^[A-Za-z0-9_.:-]+$' and length(author_user_id) <= 256)),
  constraint chk_ashby_ta_feedback_author_name check (author_name is null or length(author_name) between 1 and 120),
  constraint chk_ashby_ta_feedback_form check (
    form_definition_id is null or (form_definition_id ~ '^[A-Za-z0-9_.:-]+$' and length(form_definition_id) <= 256)),
  constraint chk_ashby_ta_feedback_form_title check (form_title is null or length(form_title) between 1 and 120),
  constraint chk_ashby_ta_feedback_interview check (
    interview_id is null or (interview_id ~ '^[A-Za-z0-9_.:-]+$' and length(interview_id) <= 256)),
  constraint chk_ashby_ta_feedback_overall_value check (overall_value is null or length(overall_value) between 1 and 64),
  constraint chk_ashby_ta_feedback_overall_label check (overall_label is null or length(overall_label) between 1 and 120),
  constraint chk_ashby_ta_feedback_answers check (
    jsonb_typeof(answers) = 'array' and jsonb_array_length(answers) <= 200 and octet_length(answers::text) <= 131072),
  constraint chk_ashby_ta_feedback_hash check (content_hash ~ '^[0-9a-f]{32}$'),
  constraint chk_ashby_ta_feedback_seen check (last_seen_at >= first_seen_at)
);
comment on table screening_v2.ashby_ta_feedback is
  '0205: one row per Ashby feedback submission on a covered application: author kind (ta | bot_christy | '
  'bot_r1), the form, the Ashby staff id and display name (never an email), when, the overall rating and '
  'the answers of allowlisted field types. Staff-written free text about a candidate: staff only, never '
  'logged. Marked gone_at when Ashby stops returning it. Follows its link and its candidate on delete. '
  'Service-role only.';
comment on column screening_v2.ashby_ta_feedback.answers is
  'Array of {title, type, label?, labels?, score?, text?, bool?, number?, truncated?}: values of Score, '
  'ValueSelect, MultiValueSelect, Boolean, RichText, String, LongText and Number fields only; any other '
  'field type is kept as {title, type} with no value.';
create index if not exists idx_ashby_ta_feedback_link on screening_v2.ashby_ta_feedback (application_link_id);
create index if not exists idx_ashby_ta_feedback_candidate on screening_v2.ashby_ta_feedback (candidate_id);

create table if not exists screening_v2.ashby_ta_notes (
  id                    uuid primary key default gen_random_uuid(),
  ashby_note_id         text not null,
  candidate_id          uuid not null references screening_v2.candidates(id) on delete cascade,
  external_candidate_id text not null,
  author_kind           text not null,
  author_user_id        text,
  author_name           text,
  noted_at              timestamptz,
  is_private            boolean not null default false,
  content_text          text,
  truncated             boolean not null default false,
  content_hash          text not null,
  first_seen_at         timestamptz not null default now(),
  last_seen_at          timestamptz not null default now(),
  gone_at               timestamptz,
  constraint uq_ashby_ta_notes_note_candidate unique (ashby_note_id, candidate_id),
  constraint chk_ashby_ta_notes_id check (ashby_note_id ~ '^[A-Za-z0-9_.:-]+$' and length(ashby_note_id) <= 256),
  constraint chk_ashby_ta_notes_ext_candidate check (
    external_candidate_id ~ '^[A-Za-z0-9_.:-]+$' and length(external_candidate_id) <= 256),
  constraint chk_ashby_ta_notes_author_kind check (author_kind in ('ta', 'system', 'bot')),
  constraint chk_ashby_ta_notes_author_id check (
    author_user_id is null or (author_user_id ~ '^[A-Za-z0-9_.:-]+$' and length(author_user_id) <= 256)),
  constraint chk_ashby_ta_notes_author_name check (author_name is null or length(author_name) between 1 and 120),
  constraint chk_ashby_ta_notes_text check (content_text is null or length(content_text) <= 20000),
  constraint chk_ashby_ta_notes_hash check (content_hash ~ '^[0-9a-f]{32}$'),
  constraint chk_ashby_ta_notes_seen check (last_seen_at >= first_seen_at)
);
comment on table screening_v2.ashby_ta_notes is
  '0205: one row per (Ashby candidate note, HIKU candidate): author kind (ta | system | bot), the Ashby '
  'staff id and display name (never an email), when, whether private in Ashby, and the text as received '
  '(private notes included, owner D1; null when the D1 switch is set to skip). Staff only, never logged. '
  'Marked gone_at when Ashby stops returning it. Follows its candidate on delete. Service-role only.';
create index if not exists idx_ashby_ta_notes_candidate on screening_v2.ashby_ta_notes (candidate_id, external_candidate_id);

create table if not exists screening_v2.ashby_ta_feedback_runs (
  id             bigint generated always as identity primary key,
  started_at     timestamptz not null,
  finished_at    timestamptz not null,
  claimed        integer not null default 0,
  seeded         integer not null default 0,
  checked        integer not null default 0,
  changed        integer not null default 0,
  errors_by_code jsonb not null default '{}'::jsonb,
  constraint chk_ashby_ta_feedback_runs_counts check (claimed >= 0 and seeded >= 0 and checked >= 0 and changed >= 0),
  constraint chk_ashby_ta_feedback_runs_time check (finished_at >= started_at),
  constraint chk_ashby_ta_feedback_runs_errors check (jsonb_typeof(errors_by_code) = 'object')
);
comment on table screening_v2.ashby_ta_feedback_runs is
  '0205: one row per TA feedback worker pass that claimed, seeded or failed something: counts and error '
  'codes only. Pruned after 30 days. Service-role only.';
create index if not exists idx_ashby_ta_feedback_runs_started on screening_v2.ashby_ta_feedback_runs (started_at);

alter table screening_v2.ashby_ta_feedback_sync enable row level security;
alter table screening_v2.ashby_ta_feedback enable row level security;
alter table screening_v2.ashby_ta_notes enable row level security;
alter table screening_v2.ashby_ta_feedback_runs enable row level security;
revoke all on screening_v2.ashby_ta_feedback_sync from public, anon, authenticated;
revoke all on screening_v2.ashby_ta_feedback from public, anon, authenticated;
revoke all on screening_v2.ashby_ta_notes from public, anon, authenticated;
revoke all on screening_v2.ashby_ta_feedback_runs from public, anon, authenticated;
grant all privileges on screening_v2.ashby_ta_feedback_sync to service_role;
grant all privileges on screening_v2.ashby_ta_feedback to service_role;
grant all privileges on screening_v2.ashby_ta_notes to service_role;
grant all privileges on screening_v2.ashby_ta_feedback_runs to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- §2 coverage
-- ═══════════════════════════════════════════════════════════════════════
-- 0198's candidate_ta_decisions fences, verbatim (0198:177-187), plus a candidate and a SUCCEEDED
-- scorecard_write on the link. Must change with 0198's.
create or replace function screening_v2.ashby_ta_feedback_covered_links()
returns table (link_id uuid, candidate_id uuid, created_at timestamptz)
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  select l.id, l.candidate_id, l.created_at
    from screening_v2.ashby_application_links l
   where l.provider = 'ashby'
     and l.candidate_id is not null
     -- ▼ 0198 fences (ashby_progress_covered_links() of 0139, inlined, then the erasure list and the public booking)
     and l.terminal_reason is distinct from 'subject_erasure'
     and (l.terminal_state is null or l.candidate_id is not null)
     and not exists (
       select 1 from screening_v2.data_subject_requests d
        where d.candidate_id = l.candidate_id
          and d.request_type in ('restrict', 'delete')
          and d.request_status in ('pending', 'in_progress', 'fulfilled'))
     and not exists (select 1 from screening_v2.ashby_erased_application_links ea where ea.application_link_id = l.id)
     and l.intake_type is distinct from 'r1_public_booking'
     -- ▲ 0198 fences
     and exists (
       select 1 from screening_v2.ashby_operations o
        where o.application_link_id = l.id
          and o.operation_type = 'scorecard_write'
          and o.state = 'succeeded')
$$;
revoke all on function screening_v2.ashby_ta_feedback_covered_links() from public, anon, authenticated;
grant execute on function screening_v2.ashby_ta_feedback_covered_links() to service_role;
comment on function screening_v2.ashby_ta_feedback_covered_links() is
  '0205: the links the TA feedback worker reads: provider ashby with a candidate, 0198''s fences, and a '
  'succeeded scorecard_write (a Christy AI scorecard reached Ashby). Reads only. Service-role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §3 claim
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.claim_ashby_ta_feedback_due(
  p_limit         integer,
  p_lease_seconds integer,
  p_max_links     integer,
  p_now           timestamptz
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now    timestamptz := coalesce(p_now, now());
  v_limit  integer := least(greatest(coalesce(p_limit, 1), 1), 50);
  v_lease  integer := least(greatest(coalesce(p_lease_seconds, 120), 30), 3600);
  v_max    integer := least(greatest(coalesce(p_max_links, 0), 0), 1000000);
  v_rows   integer;
  v_room   integer;
  v_seeded integer := 0;
  v_out    jsonb;
begin
  -- Two machines seeding at once must not pass the cap together: seeding is serialised.
  perform pg_advisory_xact_lock(hashtext('screening_v2.claim_ashby_ta_feedback_due'));
  select count(*) into v_rows from screening_v2.ashby_ta_feedback_sync;
  v_room := case when v_max = 0 then 500 else least(500, greatest(v_max - v_rows, 0)) end;
  if v_room > 0 then
    -- Newest link first: each seeded row is due a millisecond before the next older one.
    insert into screening_v2.ashby_ta_feedback_sync (application_link_id, next_check_at, created_at, updated_at)
    select s.link_id, v_now - make_interval(secs => (s.total - s.rn) / 1000.0), v_now, v_now
      from (
        select t.link_id,
               row_number() over (order by t.created_at desc, t.link_id) as rn,
               count(*) over () as total
          from (
            select c.link_id, c.created_at
              from screening_v2.ashby_ta_feedback_covered_links() c
             where not exists (select 1 from screening_v2.ashby_ta_feedback_sync x where x.application_link_id = c.link_id)
             order by c.created_at desc, c.link_id
             limit v_room
          ) t
      ) s
    on conflict (application_link_id) do nothing;
    get diagnostics v_seeded = row_count;
  end if;

  with due as (
    select s.application_link_id as link_id, s.next_check_at as due_at
      from screening_v2.ashby_ta_feedback_sync s
      join screening_v2.ashby_ta_feedback_covered_links() c on c.link_id = s.application_link_id
      left join screening_v2.ashby_application_progress p on p.application_link_id = s.application_link_id
     where (s.leased_until is null or s.leased_until <= v_now)
       and (s.next_check_at <= v_now
            -- The change rule, only for a row whose last read succeeded: an erroring row waits for its backoff.
            or (s.check_error_code is null
                and s.last_read_at is not null
                and p.id is not null
                and (p.status is distinct from s.seen_status
                     or p.current_stage_id is distinct from s.seen_stage_id
                     or p.ashby_updated_at is distinct from s.seen_ashby_updated_at)))
     order by s.next_check_at, s.application_link_id
     limit v_limit
       for update of s skip locked
  ), claimed as (
    update screening_v2.ashby_ta_feedback_sync s
       set lease_token  = gen_random_uuid(),
           leased_until = v_now + make_interval(secs => v_lease),
           attempts     = least(s.attempts + 1, 1000000),
           updated_at   = v_now
      from due
     where s.application_link_id = due.link_id
    returning s.application_link_id, s.lease_token, s.attempts, s.last_read_at
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'link_id',               c.application_link_id,
           'lease_token',           c.lease_token,
           'attempts',              c.attempts,
           'last_read_at',          c.last_read_at,
           'application_id',        l.external_application_id,
           'external_candidate_id', l.external_candidate_id,
           'candidate_id',          l.candidate_id,
           'status',                p.status,
           'stage_id',              p.current_stage_id,
           'stage_entered_at',      p.current_stage_entered_at,
           'archived_at',           p.archived_at,
           'ashby_updated_at',      p.ashby_updated_at)
         order by d.due_at, c.application_link_id), '[]'::jsonb)
    into v_out
    from claimed c
    join due d on d.link_id = c.application_link_id
    join screening_v2.ashby_application_links l on l.id = c.application_link_id
    left join screening_v2.ashby_application_progress p on p.application_link_id = c.application_link_id;

  return jsonb_build_object('seeded', v_seeded, 'sync_rows', v_rows + v_seeded, 'claimed', v_out);
end;
$$;
revoke all on function screening_v2.claim_ashby_ta_feedback_due(integer, integer, integer, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.claim_ashby_ta_feedback_due(integer, integer, integer, timestamptz)
  to service_role;
comment on function screening_v2.claim_ashby_ta_feedback_due(integer, integer, integer, timestamptz) is
  '0205: seeds sync rows (due now, newest link first) while fewer than p_max_links exist (0 = no cap), '
  'then claims up to 50 due covered rows FOR UPDATE OF the sync rows SKIP LOCKED under a new lease token. '
  'Due: next_check_at passed, or (last read ok) the progress status, stage or updatedAt differ from the '
  'seen copies. Service-role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §4 record one link
-- ═══════════════════════════════════════════════════════════════════════
-- p_result: { outcome: ok | error | deferred, next_check_at, seen: {status, stage_id, ashby_updated_at},
--             error_code?, feedback?: [..] | null, notes?: [..] | null, private_notes?: store | skip }
-- `feedback` / `notes` null (or absent) = not read completely this time: the stored rows stand.
create or replace function screening_v2.record_ashby_ta_feedback(
  p_link_id     uuid,
  p_lease_token uuid,
  p_now         timestamptz,
  p_result      jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_now      timestamptz := coalesce(p_now, now());
  v_outcome  text := p_result->>'outcome';
  v_seen     jsonb := p_result->'seen';
  v_feedback jsonb := p_result->'feedback';
  v_notes    jsonb := p_result->'notes';
  v_code     text := p_result->>'error_code';
  v_skip     boolean := coalesce(p_result->>'private_notes', 'store') = 'skip';
  v_next     timestamptz;
  v_sync     screening_v2.ashby_ta_feedback_sync%rowtype;
  v_link     screening_v2.ashby_application_links%rowtype;
  v_status   text;
  v_stage    text;
  v_updated  timestamptz;
  v_changed  integer := 0;
  v_ids      text[] := array[]::text[];
  v_n        integer;
  v_hash     text;
  v_text     text;
  v_answers  jsonb;
  v_trunc    boolean;
  e          jsonb;
  r          record;
begin
  if p_link_id is null or p_lease_token is null or p_result is null or jsonb_typeof(p_result) <> 'object' then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if v_outcome is null or v_outcome not in ('ok', 'error', 'deferred') then
    return jsonb_build_object('status', 'invalid_outcome');
  end if;
  begin
    v_next := (p_result->>'next_check_at')::timestamptz;
  exception when others then
    return jsonb_build_object('status', 'invalid_next_check');
  end;
  if v_next is null then
    return jsonb_build_object('status', 'invalid_next_check');
  end if;
  if v_code is not null and v_code !~ '^[a-z0-9_.:-]{1,64}$' then
    return jsonb_build_object('status', 'invalid_error_code');
  end if;
  if v_outcome = 'error' and v_code is null then
    return jsonb_build_object('status', 'invalid_error_code');
  end if;
  if v_feedback is not null and jsonb_typeof(v_feedback) = 'null' then v_feedback := null; end if;
  if v_notes is not null and jsonb_typeof(v_notes) = 'null' then v_notes := null; end if;
  if v_feedback is not null and (jsonb_typeof(v_feedback) <> 'array' or jsonb_array_length(v_feedback) > 1000) then
    return jsonb_build_object('status', 'invalid_feedback');
  end if;
  if v_notes is not null and (jsonb_typeof(v_notes) <> 'array' or jsonb_array_length(v_notes) > 1000) then
    return jsonb_build_object('status', 'invalid_notes');
  end if;

  -- The progress values the claim saw, copied on every outcome (an erroring row never stays "changed").
  if v_seen is not null and jsonb_typeof(v_seen) = 'object' then
    v_status := v_seen->>'status';
    if v_status is not null and v_status not in ('Active', 'Hired', 'Archived', 'Lead') then v_status := null; end if;
    v_stage := v_seen->>'stage_id';
    if v_stage is not null and (v_stage !~ '^[A-Za-z0-9_.:-]+$' or length(v_stage) > 256) then v_stage := null; end if;
    begin
      v_updated := (v_seen->>'ashby_updated_at')::timestamptz;
    exception when others then
      v_updated := null;
    end;
  end if;

  select * into v_sync from screening_v2.ashby_ta_feedback_sync where application_link_id = p_link_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_sync.lease_token is distinct from p_lease_token then
    return jsonb_build_object('status', 'lease_lost');
  end if;

  if v_outcome = 'deferred' then
    update screening_v2.ashby_ta_feedback_sync
       set next_check_at = v_next, lease_token = null, leased_until = null,
           attempts = greatest(attempts - 1, 0),
           seen_status = v_status, seen_stage_id = v_stage, seen_ashby_updated_at = v_updated,
           updated_at = v_now
     where application_link_id = p_link_id;
    return jsonb_build_object('status', 'ok', 'changed', 0);
  end if;

  if v_outcome = 'error' then
    update screening_v2.ashby_ta_feedback_sync
       set next_check_at = v_next, lease_token = null, leased_until = null, check_error_code = v_code,
           seen_status = v_status, seen_stage_id = v_stage, seen_ashby_updated_at = v_updated,
           updated_at = v_now
     where application_link_id = p_link_id;
    return jsonb_build_object('status', 'ok', 'changed', 0);
  end if;

  -- 'ok': nothing is written for a link that is no longer covered (an erasure or restriction came in
  -- while the read ran). Its lease is released; it is not claimed again while it stays uncovered.
  if not exists (select 1 from screening_v2.ashby_ta_feedback_covered_links() c where c.link_id = p_link_id) then
    update screening_v2.ashby_ta_feedback_sync
       set next_check_at = v_now + interval '1 day', lease_token = null, leased_until = null,
           check_error_code = 'not_covered', updated_at = v_now
     where application_link_id = p_link_id;
    return jsonb_build_object('status', 'not_covered');
  end if;
  select * into v_link from screening_v2.ashby_application_links where id = p_link_id;

  -- Feedback, after a complete read only.
  if v_feedback is not null then
    for e in select x from jsonb_array_elements(v_feedback) as t(x) loop
      if jsonb_typeof(e) <> 'object'
         or coalesce(e->>'ashby_feedback_id', '') !~ '^[A-Za-z0-9_.:-]+$' or length(e->>'ashby_feedback_id') > 256
         or coalesce(e->>'author_kind', '') not in ('ta', 'bot_christy', 'bot_r1')
         or coalesce(e->>'form_kind', '') not in ('christy', 'r1', 'other')
         or jsonb_typeof(coalesce(e->'answers', '[]'::jsonb)) <> 'array' then
        return jsonb_build_object('status', 'invalid_feedback');
      end if;
      -- The answers CHECK is a backstop the worker never reaches (it counts UTF-8 bytes); answers over
      -- it are stored empty and truncated, never refused: a refusal would drop the whole link and put
      -- the row, staff free text, into the database log (review S1).
      v_answers := coalesce(e->'answers', '[]'::jsonb);
      v_trunc := coalesce((e->>'truncated')::boolean, false);
      if jsonb_array_length(v_answers) > 200 or octet_length(v_answers::text) > 131072 then
        v_answers := '[]'::jsonb;
        v_trunc := true;
      end if;
      v_hash := md5(jsonb_build_object(
        'a', e->'author_kind', 'f', e->'form_kind', 'u', e->'author_user_id', 'n', e->'author_name',
        'd', e->'form_definition_id', 't', e->'form_title', 'i', e->'interview_id', 's', e->'submitted_at',
        'ov', e->'overall_value', 'ol', e->'overall_label', 'x', v_answers,
        'tr', to_jsonb(v_trunc))::text);
      select f.application_link_id, f.content_hash, f.gone_at into r
        from screening_v2.ashby_ta_feedback f where f.ashby_feedback_id = e->>'ashby_feedback_id';
      if found and r.application_link_id <> p_link_id then
        -- A submission stored under another link is never moved.
        continue;
      end if;
      if not found or r.content_hash <> v_hash or r.gone_at is not null then
        v_changed := v_changed + 1;
      end if;
      insert into screening_v2.ashby_ta_feedback as f (
        ashby_feedback_id, application_link_id, candidate_id, author_kind, form_kind, author_user_id,
        author_name, form_definition_id, form_title, interview_id, submitted_at, overall_value,
        overall_label, answers, truncated, content_hash, first_seen_at, last_seen_at, gone_at)
      values (
        e->>'ashby_feedback_id', p_link_id, v_link.candidate_id, e->>'author_kind', e->>'form_kind',
        e->>'author_user_id', e->>'author_name', e->>'form_definition_id', e->>'form_title',
        e->>'interview_id', (e->>'submitted_at')::timestamptz, e->>'overall_value', e->>'overall_label',
        v_answers, v_trunc, v_hash,
        v_now, v_now, null)
      on conflict (ashby_feedback_id) do update
         set candidate_id = excluded.candidate_id, author_kind = excluded.author_kind,
             form_kind = excluded.form_kind, author_user_id = excluded.author_user_id,
             author_name = excluded.author_name, form_definition_id = excluded.form_definition_id,
             form_title = excluded.form_title, interview_id = excluded.interview_id,
             submitted_at = excluded.submitted_at, overall_value = excluded.overall_value,
             overall_label = excluded.overall_label, answers = excluded.answers,
             truncated = excluded.truncated, content_hash = excluded.content_hash,
             last_seen_at = greatest(f.first_seen_at, v_now), gone_at = null
       where f.application_link_id = excluded.application_link_id;
      v_ids := v_ids || (e->>'ashby_feedback_id');
    end loop;
    update screening_v2.ashby_ta_feedback f
       set gone_at = v_now
     where f.application_link_id = p_link_id and f.gone_at is null
       and not (f.ashby_feedback_id = any (v_ids));
    get diagnostics v_n = row_count;
    v_changed := v_changed + v_n;
  end if;

  -- Notes, after a complete read only; one copy per HIKU candidate (this link's).
  if v_notes is not null and v_link.external_candidate_id is not null then
    v_ids := array[]::text[];
    for e in select x from jsonb_array_elements(v_notes) as t(x) loop
      if jsonb_typeof(e) <> 'object'
         or coalesce(e->>'ashby_note_id', '') !~ '^[A-Za-z0-9_.:-]+$' or length(e->>'ashby_note_id') > 256
         or coalesce(e->>'author_kind', '') not in ('ta', 'system', 'bot') then
        return jsonb_build_object('status', 'invalid_notes');
      end if;
      v_text := e->>'content_text';
      if v_skip and coalesce((e->>'is_private')::boolean, false) then v_text := null; end if;
      v_hash := md5(jsonb_build_object(
        'a', e->'author_kind', 'u', e->'author_user_id', 'n', e->'author_name', 'w', e->'noted_at',
        'p', e->'is_private', 'c', v_text, 'tr', e->'truncated')::text);
      select n.content_hash, n.gone_at into r
        from screening_v2.ashby_ta_notes n
       where n.ashby_note_id = e->>'ashby_note_id' and n.candidate_id = v_link.candidate_id;
      if not found or r.content_hash <> v_hash or r.gone_at is not null then
        v_changed := v_changed + 1;
      end if;
      insert into screening_v2.ashby_ta_notes as n (
        ashby_note_id, candidate_id, external_candidate_id, author_kind, author_user_id, author_name,
        noted_at, is_private, content_text, truncated, content_hash, first_seen_at, last_seen_at, gone_at)
      values (
        e->>'ashby_note_id', v_link.candidate_id, v_link.external_candidate_id, e->>'author_kind',
        e->>'author_user_id', e->>'author_name', (e->>'noted_at')::timestamptz,
        coalesce((e->>'is_private')::boolean, false), v_text, coalesce((e->>'truncated')::boolean, false),
        v_hash, v_now, v_now, null)
      on conflict (ashby_note_id, candidate_id) do update
         set external_candidate_id = excluded.external_candidate_id, author_kind = excluded.author_kind,
             author_user_id = excluded.author_user_id, author_name = excluded.author_name,
             noted_at = excluded.noted_at, is_private = excluded.is_private,
             content_text = excluded.content_text, truncated = excluded.truncated,
             content_hash = excluded.content_hash, last_seen_at = greatest(n.first_seen_at, v_now), gone_at = null;
      v_ids := v_ids || (e->>'ashby_note_id');
    end loop;
    update screening_v2.ashby_ta_notes n
       set gone_at = v_now
     where n.candidate_id = v_link.candidate_id
       and n.external_candidate_id = v_link.external_candidate_id
       and n.gone_at is null
       and not (n.ashby_note_id = any (v_ids));
    get diagnostics v_n = row_count;
    v_changed := v_changed + v_n;
  end if;

  update screening_v2.ashby_ta_feedback_sync
     set next_check_at = v_next, lease_token = null, leased_until = null,
         attempts = case when v_code is null then 0 else attempts end,
         check_error_code = v_code,
         last_read_at = v_now,
         feedback_complete = (v_feedback is not null),
         -- A link with no Ashby person stores no notes: never "read completely" (review NIT).
         notes_complete = (v_notes is not null and v_link.external_candidate_id is not null),
         seen_status = v_status, seen_stage_id = v_stage, seen_ashby_updated_at = v_updated,
         updated_at = v_now
   where application_link_id = p_link_id;
  return jsonb_build_object('status', 'ok', 'changed', v_changed);
end;
$$;
revoke all on function screening_v2.record_ashby_ta_feedback(uuid, uuid, timestamptz, jsonb)
  from public, anon, authenticated;
grant execute on function screening_v2.record_ashby_ta_feedback(uuid, uuid, timestamptz, jsonb) to service_role;
comment on function screening_v2.record_ashby_ta_feedback(uuid, uuid, timestamptz, jsonb) is
  '0205: records one read of a covered link while its lease token holds: the seen progress values on '
  'every outcome; on ok, the feedback and notes of a complete read (upserted, the missing ones marked '
  'gone), nothing for a link no longer covered. Service-role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §5 runs, health, private text, purge
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.record_ashby_ta_feedback_run(
  p_started_at  timestamptz,
  p_finished_at timestamptz,
  p_claimed     integer,
  p_seeded      integer,
  p_checked     integer,
  p_changed     integer,
  p_errors      jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_errors jsonb := '{}'::jsonb;
  k        text;
  v        jsonb;
begin
  if p_started_at is null or p_finished_at is null or p_finished_at < p_started_at then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  if p_errors is not null and jsonb_typeof(p_errors) = 'object' then
    for k, v in select * from jsonb_each(p_errors) loop
      if k ~ '^[a-z0-9_.:-]{1,64}$' and jsonb_typeof(v) = 'number' and (v::text)::numeric between 1 and 1000000 then
        v_errors := v_errors || jsonb_build_object(k, (v::text)::integer);
      end if;
    end loop;
  end if;
  insert into screening_v2.ashby_ta_feedback_runs (started_at, finished_at, claimed, seeded, checked, changed, errors_by_code)
  values (p_started_at, p_finished_at, greatest(coalesce(p_claimed, 0), 0), greatest(coalesce(p_seeded, 0), 0),
          greatest(coalesce(p_checked, 0), 0), greatest(coalesce(p_changed, 0), 0), v_errors);
  delete from screening_v2.ashby_ta_feedback_runs where started_at < p_finished_at - interval '30 days';
  return jsonb_build_object('status', 'ok');
end;
$$;
revoke all on function screening_v2.record_ashby_ta_feedback_run(timestamptz, timestamptz, integer, integer, integer, integer, jsonb)
  from public, anon, authenticated;
grant execute on function screening_v2.record_ashby_ta_feedback_run(timestamptz, timestamptz, integer, integer, integer, integer, jsonb)
  to service_role;

create or replace function screening_v2.ashby_ta_feedback_health(p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  with cov as (select c.link_id from screening_v2.ashby_ta_feedback_covered_links() c),
  s as (select x.* from screening_v2.ashby_ta_feedback_sync x),
  fb as (select f.* from screening_v2.ashby_ta_feedback f),
  nt as (select n.* from screening_v2.ashby_ta_notes n),
  christy_excess as (
    select greatest(count(*) - coalesce(max(w.n), 0), 0) as excess
      from fb
      left join lateral (
        select count(*) as n from screening_v2.ashby_operations o
         where o.application_link_id = fb.application_link_id
           and o.operation_type = 'scorecard_write' and o.state = 'succeeded') w on true
     where fb.form_kind = 'christy' and fb.gone_at is null
     group by fb.application_link_id)
  select jsonb_build_object(
    'covered_links', (select count(*) from cov),
    'sync_rows', (select count(*) from s),
    'not_covered_rows', (select count(*) from s where not exists (select 1 from cov where cov.link_id = s.application_link_id)),
    'read', (select count(*) from s where s.last_read_at is not null),
    'never_read', (select count(*) from s where s.last_read_at is null),
    'due_now', (select count(*) from s where s.next_check_at <= coalesce(p_now, now())
                                        and (s.leased_until is null or s.leased_until <= coalesce(p_now, now()))),
    'leased', (select count(*) from s where s.leased_until > coalesce(p_now, now())),
    'feedback_incomplete', (select count(*) from s where s.last_read_at is not null and not s.feedback_complete),
    'notes_incomplete', (select count(*) from s where s.last_read_at is not null and not s.notes_complete),
    'errors_by_code', coalesce((select jsonb_object_agg(e.code, e.n) from (
        select s.check_error_code as code, count(*) as n from s where s.check_error_code is not null
         group by s.check_error_code) e), '{}'::jsonb),
    'feedback_by_kind', coalesce((select jsonb_agg(jsonb_build_object('author_kind', k.author_kind, 'form_kind', k.form_kind, 'count', k.n)
                                   order by k.author_kind, k.form_kind) from (
        select fb.author_kind, fb.form_kind, count(*) as n from fb where fb.gone_at is null
         group by fb.author_kind, fb.form_kind) k), '[]'::jsonb),
    'feedback_gone', (select count(*) from fb where fb.gone_at is not null),
    'notes_by_kind', coalesce((select jsonb_object_agg(k.author_kind, k.n) from (
        select nt.author_kind, count(*) as n from nt where nt.gone_at is null group by nt.author_kind) k), '{}'::jsonb),
    'notes_private', (select count(*) from nt where nt.gone_at is null and nt.is_private),
    'notes_private_with_text', (select count(*) from nt where nt.gone_at is null and nt.is_private and nt.content_text is not null),
    'notes_gone', (select count(*) from nt where nt.gone_at is not null),
    'christy_form_cards_beyond_bot_writes', (select coalesce(sum(christy_excess.excess), 0) from christy_excess),
    'runs_24h', (select count(*) from screening_v2.ashby_ta_feedback_runs r where r.started_at > coalesce(p_now, now()) - interval '24 hours'),
    'last_run', (select jsonb_build_object('started_at', r.started_at, 'finished_at', r.finished_at, 'claimed', r.claimed,
                                           'seeded', r.seeded, 'checked', r.checked, 'changed', r.changed,
                                           'errors_by_code', r.errors_by_code)
                   from screening_v2.ashby_ta_feedback_runs r order by r.started_at desc, r.id desc limit 1))
$$;
revoke all on function screening_v2.ashby_ta_feedback_health(timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.ashby_ta_feedback_health(timestamptz) to service_role;
comment on function screening_v2.ashby_ta_feedback_health(timestamptz) is
  '0205: counts only, for the admin TA feedback status route: coverage, reads, errors by code, cards by '
  '(author kind, form kind), notes by author kind and private, Christy-form cards beyond the link''s '
  'succeeded scorecard writes (possible human use of the bot form), runs. Service-role only.';

create or replace function screening_v2.ashby_ta_notes_clear_private_text()
returns integer
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_n integer;
begin
  update screening_v2.ashby_ta_notes
     set content_text = null,
         content_hash = md5('private_text_cleared:' || ashby_note_id)
   where is_private and content_text is not null;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke all on function screening_v2.ashby_ta_notes_clear_private_text() from public, anon, authenticated;
grant execute on function screening_v2.ashby_ta_notes_clear_private_text() to service_role;

create or replace function screening_v2.ashby_ta_feedback_purge()
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_f integer;
  v_n integer;
  v_s integer;
begin
  delete from screening_v2.ashby_ta_feedback;
  get diagnostics v_f = row_count;
  delete from screening_v2.ashby_ta_notes;
  get diagnostics v_n = row_count;
  delete from screening_v2.ashby_ta_feedback_sync;
  get diagnostics v_s = row_count;
  return jsonb_build_object('feedback', v_f, 'notes', v_n, 'sync_rows', v_s);
end;
$$;
revoke all on function screening_v2.ashby_ta_feedback_purge() from public, anon, authenticated;
grant execute on function screening_v2.ashby_ta_feedback_purge() to service_role;
comment on function screening_v2.ashby_ta_feedback_purge() is
  '0205: deletes every stored TA card, note and sync row (run rows, counts only, stay). Unset '
  'ASHBY_TA_FEEDBACK_ENABLED first, or the next pass refills. Service-role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §6 erasure: a link on the erasure list loses its copies at once
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.ashby_ta_feedback_on_erased_link()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_candidate uuid;
begin
  select l.candidate_id into v_candidate
    from screening_v2.ashby_application_links l where l.id = new.application_link_id;
  delete from screening_v2.ashby_ta_feedback where application_link_id = new.application_link_id;
  delete from screening_v2.ashby_ta_feedback_sync where application_link_id = new.application_link_id;
  if v_candidate is not null then
    delete from screening_v2.ashby_ta_feedback where candidate_id = v_candidate;
    delete from screening_v2.ashby_ta_notes where candidate_id = v_candidate;
  end if;
  return null;
end;
$$;
revoke all on function screening_v2.ashby_ta_feedback_on_erased_link() from public, anon, authenticated;
grant execute on function screening_v2.ashby_ta_feedback_on_erased_link() to service_role;

create or replace trigger trg_ashby_ta_feedback_erased
  after insert on screening_v2.ashby_erased_application_links
  for each row execute function screening_v2.ashby_ta_feedback_on_erased_link();

notify pgrst, 'reload schema';
