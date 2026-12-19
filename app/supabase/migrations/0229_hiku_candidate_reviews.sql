-- 0229 (M047 own verdict, slice S1: storage only): where Ask Hiku keeps its OWN review of a candidate.
-- Design: "Ask Hiku: its own verdict over a filtered list", section A4. Nothing writes these tables yet (the
-- reviewer job is a later slice); this migration only makes the place ready and readable.
--
-- WHAT. Three new tables, one function and two read views.
--   hiku_candidate_reviews   one current row per reviewed candidate (older reviews stay as superseded rows): Hiku's verdict
--                            (select | borderline | reject | cannot_judge) worked out by rule from per-metric
--                            levels, the scorer's recommendation as it was, whether they agree, the confidence and
--                            the inputs it was worked out from, the metrics (JSON, at most 32 KB), a summary,
--                            what the reviewer was given (hashes, model, effort) and who asked (user, chat, run,
--                            cost). Any newer review of the same candidate (new assessment, new reviewer prompt, new packet layout, more
--                            criteria) sets superseded_at on the older one, so a candidate has at most one current row.
--   hiku_review_criteria    the criteria of the request (ready to join, negotiable pay, ...) and how the call
--                            answered each: result, finding, evidence. Deleted with its review.
--   hiku_review_runs        one row per review.start call: who asked, how many candidates, which criteria,
--                            status, cost.
--   hiku_review_store(p_review, p_criteria)   the ONE way a review is written: in one transaction it supersedes
--                            the candidate's current review, inserts the new review and its criteria and returns the new id;
--                            it refuses (and stores nothing) for a candidate that does not exist or has a pending,
--                            in-progress or fulfilled restriction or deletion request, so a review that finishes during an
--                            erasure stores nothing. Plain plpgsql, SECURITY INVOKER, no SET clause, every name qualified;
--                            executable by service_role only.
-- The three tables hold an opinion about a person: service_role only (read, insert, update, delete), RLS on with
-- no policy, never readable by anon or authenticated. They change no scorecard, verdict, status or Ashby field:
-- a test names every source file that may mention them and the function (hiku-review-readers.test.ts).
--
-- KEYS. hiku_candidate_reviews.candidate_id references candidates ON DELETE CASCADE, so a candidate's erasure
-- takes their reviews and, through the review key, their criteria. session_id, assessment_id,
-- scorecard_version_id, role_id and job_mapping_id are plain uuids with NO foreign key: a key would take a lock
-- on call_sessions and assessments, which live calls and the scorer write to (0137 made the same choice for
-- recruiter notes), and a review must never be the reason a session or an assessment cannot be deleted.
-- conversation_id, run_id and requested_by are plain uuids too: a review belongs to the candidate, not to the
-- chat, so deleting a chat keeps it.
--
-- READS. hiku_read.candidate_reviews and hiku_read.candidate_review_criteria (0201's and 0223's patterns:
-- explicit columns, a comment on each, run with their owner's rights, selectable by hiku_reader only).
--   * Only the CURRENT review of a candidate (superseded_at null) is shown. The hashes of the packet and of
--     the reviewer prompt stay in the table (their names look like secrets to the column check); packet_version
--     is shown.
--   * stale (candidate_reviews) is true when the candidate's latest non-R1 assessment (the Candidates list's
--     rule: created_at newest first, then the lowest id, sessions without an interview round) is no longer the
--     one reviewed, or when the review is older than 90 days. Whether the reviewer prompt or the packet layout
--     has moved on is only known to the API, which checks it itself before it reuses a review.
--   * Decision-use block (an open appeal): the row stays with decision_use_blocked true, and the scorer's
--     recommendation, Hiku's verdict, agreement, confidence and its basis, metrics, summary, the count of
--     dropped quotes and the injection flag (a finding about the person, and a hint of the confidence) and, in the
--     criteria view, every result, finding, evidence and confidence read null, as hiku_read.assessments does (0201).
--   * Restriction or erasure request (pending, in progress or fulfilled): the candidate's rows are left out of
--     both views, with 0198's and 0223's fence.
--
-- RETENTION is not in this slice. superseded_at and created_at are indexed (and the runs' created_at) so the
-- sweeper that comes later (superseded rows after 90 days, current rows after 365) reads by index and never scans.
--
-- LOCKS AND ROLE. No existing table's columns or rows are changed, but ONE existing table is touched: creating
-- hiku_candidate_reviews adds the foreign key to candidates, which takes a brief lock on candidates (and puts the
-- key's own triggers on it). The wait for that lock is bounded by the 10 s lock_timeout below; if the migration
-- cannot get it, it fails as a whole (nothing is left half made) and can simply be run again. Every other statement
-- touches only the new objects. Views are created with CREATE OR REPLACE VIEW. The function is plain plpgsql
-- SECURITY INVOKER with no SET clause and every name schema-qualified; there is no ownership change and nothing else
-- that needs more than the migration role (not a superuser). Idempotent: every statement can run twice.
-- ADDITIVE. Rollback: deploy the previous API (it never reads these); the objects can be dropped later.
set local lock_timeout = '10s';

create table if not exists screening_v2.hiku_candidate_reviews (
  id                     uuid primary key default gen_random_uuid(),
  candidate_id           uuid not null references screening_v2.candidates(id) on delete cascade,
  -- Plain uuids, no keys (see KEYS above).
  session_id             uuid not null,
  assessment_id          uuid not null,
  assessment_revision    integer not null,
  scorecard_version_id   uuid null,
  role_id                uuid null,
  job_mapping_id         uuid null,
  -- What the reviewer was given and which model ran.
  packet_sha256          text not null,
  packet_version         integer not null,
  reviewer_prompt_sha256 text not null,
  model                  text not null,
  effort                 text not null,
  -- The result.
  verdict                text not null,
  scorer_recommendation  text null,
  agreement              text not null,
  confidence             text not null,
  confidence_basis       jsonb not null default '{}'::jsonb,
  metrics                jsonb not null default '[]'::jsonb,
  criteria_seen          text[] not null default '{}'::text[],
  summary                text not null default '',
  quotes_dropped         integer not null default 0,
  injection_seen         boolean not null default false,
  blind                  boolean not null default true,
  -- Audit.
  requested_by           uuid null,
  conversation_id        uuid null,
  run_id                 uuid null,
  cost_usd               numeric(12, 6) not null default 0,
  created_at             timestamptz not null default now(),
  superseded_at          timestamptz null,
  constraint chk_hiku_candidate_reviews_revision check (assessment_revision >= 1),
  constraint chk_hiku_candidate_reviews_packet_sha check (packet_sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_hiku_candidate_reviews_prompt_sha check (reviewer_prompt_sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_hiku_candidate_reviews_packet_version check (packet_version >= 1),
  constraint chk_hiku_candidate_reviews_model check (char_length(model) between 1 and 100),
  constraint chk_hiku_candidate_reviews_effort check (char_length(effort) between 1 and 20),
  constraint chk_hiku_candidate_reviews_verdict check (verdict in ('select', 'borderline', 'reject', 'cannot_judge')),
  constraint chk_hiku_candidate_reviews_scorer check (scorer_recommendation is null or scorer_recommendation in ('advance', 'hold', 'reject')),
  constraint chk_hiku_candidate_reviews_agreement check (agreement in ('agrees', 'more_positive', 'more_negative', 'uncertain', 'not_comparable')),
  constraint chk_hiku_candidate_reviews_confidence check (confidence in ('high', 'medium', 'low')),
  constraint chk_hiku_candidate_reviews_basis check (jsonb_typeof(confidence_basis) = 'object' and octet_length(confidence_basis::text) <= 4096),
  constraint chk_hiku_candidate_reviews_metrics check (jsonb_typeof(metrics) = 'array' and octet_length(metrics::text) <= 32768),
  constraint chk_hiku_candidate_reviews_criteria_seen check (cardinality(criteria_seen) <= 16),
  constraint chk_hiku_candidate_reviews_summary check (char_length(summary) <= 600),
  constraint chk_hiku_candidate_reviews_dropped check (quotes_dropped >= 0),
  constraint chk_hiku_candidate_reviews_cost check (cost_usd >= 0),
  constraint chk_hiku_candidate_reviews_superseded check (superseded_at is null or superseded_at >= created_at)
);

-- One current review per candidate: a re-review for any reason supersedes the old row (hiku_review_store), and the
-- history stays in superseded rows.
create unique index if not exists uq_hiku_candidate_reviews_one_current
  on screening_v2.hiku_candidate_reviews (candidate_id)
  where superseded_at is null;
-- A candidate's reviews, newest first (the reads, and the cascade of an erasure: the unique index above is partial).
create index if not exists idx_hiku_candidate_reviews_candidate
  on screening_v2.hiku_candidate_reviews (candidate_id, created_at desc);
-- The later retention sweeper: superseded rows by age, current rows by age.
create index if not exists idx_hiku_candidate_reviews_superseded
  on screening_v2.hiku_candidate_reviews (superseded_at) where superseded_at is not null;
create index if not exists idx_hiku_candidate_reviews_created
  on screening_v2.hiku_candidate_reviews (created_at);
-- The cost and progress of one run.
create index if not exists idx_hiku_candidate_reviews_run
  on screening_v2.hiku_candidate_reviews (run_id) where run_id is not null;

create table if not exists screening_v2.hiku_review_criteria (
  id            uuid primary key default gen_random_uuid(),
  review_id     uuid not null references screening_v2.hiku_candidate_reviews(id) on delete cascade,
  -- A closed list, or custom:<12 hex of the sha256 of the folded label> (the API builds it).
  criterion_key text not null,
  -- The user's words, at most 120 characters; the API checks them before any review.
  label         text not null,
  result        text not null,
  finding       text not null default '',
  evidence      jsonb not null default '[]'::jsonb,
  confidence    text not null,
  constraint chk_hiku_review_criteria_key check (criterion_key ~ '^(notice_ready_to_join|compensation_negotiable|night_shift_ok|domain_relevance|custom:[0-9a-f]{12})$'),
  constraint chk_hiku_review_criteria_label check (char_length(label) between 1 and 120),
  constraint chk_hiku_review_criteria_result check (result in ('meets', 'does_not_meet', 'answered', 'unclear', 'not_asked')),
  constraint chk_hiku_review_criteria_finding check (char_length(finding) <= 300),
  constraint chk_hiku_review_criteria_evidence check (jsonb_typeof(evidence) = 'array' and octet_length(evidence::text) <= 8192),
  constraint chk_hiku_review_criteria_confidence check (confidence in ('high', 'medium', 'low')),
  constraint uq_hiku_review_criteria_key unique (review_id, criterion_key)
);

create table if not exists screening_v2.hiku_review_runs (
  id              uuid primary key default gen_random_uuid(),
  requested_by    uuid not null,
  conversation_id uuid null,
  candidate_count integer not null,
  criteria        jsonb not null default '[]'::jsonb,
  status          text not null default 'queued',
  cost_usd        numeric(12, 6) not null default 0,
  created_at      timestamptz not null default now(),
  constraint chk_hiku_review_runs_count check (candidate_count between 0 and 100),
  constraint chk_hiku_review_runs_criteria check (jsonb_typeof(criteria) = 'array' and octet_length(criteria::text) <= 8192),
  constraint chk_hiku_review_runs_status check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  constraint chk_hiku_review_runs_cost check (cost_usd >= 0)
);
create index if not exists idx_hiku_review_runs_requester
  on screening_v2.hiku_review_runs (requested_by, created_at desc);
create index if not exists idx_hiku_review_runs_created
  on screening_v2.hiku_review_runs (created_at);

alter table screening_v2.hiku_candidate_reviews enable row level security;
alter table screening_v2.hiku_review_criteria enable row level security;
alter table screening_v2.hiku_review_runs enable row level security;
revoke all on screening_v2.hiku_candidate_reviews from public, anon, authenticated, service_role;
revoke all on screening_v2.hiku_review_criteria from public, anon, authenticated, service_role;
revoke all on screening_v2.hiku_review_runs from public, anon, authenticated, service_role;
grant select, insert, update, delete on screening_v2.hiku_candidate_reviews to service_role;
grant select, insert, update, delete on screening_v2.hiku_review_criteria to service_role;
grant select, insert, update, delete on screening_v2.hiku_review_runs to service_role;

comment on table screening_v2.hiku_candidate_reviews is
  '0229: Ask Hiku''s own review of a candidate (verdict by rule from per-metric levels, agreement with the scorer, '
  'confidence and its inputs, metrics, summary). Holds an opinion about a person: service_role only, deleted with '
  'the candidate. Changes no scorecard, verdict, status or Ashby field. Read by Hiku through hiku_read.candidate_reviews.';
comment on table screening_v2.hiku_review_criteria is
  '0229: how one review answered each criterion of the request (result, finding, evidence). Deleted with its review.';
comment on table screening_v2.hiku_review_runs is
  '0229: one row per review.start call (who asked, how many candidates, which criteria, status, cost).';

-- The one write path. p_review: one JSON object with the review's columns (candidate_id, session_id, assessment_id,
-- assessment_revision, packet_sha256, packet_version, reviewer_prompt_sha256, model, effort, verdict, agreement,
-- confidence are required; the others are optional). p_criteria: a JSON array of {criterion_key, label, result,
-- finding, evidence, confidence} (null or empty for none). One call is one transaction: any failure (a CHECK, a
-- refusal) leaves the previous current review exactly as it was.
--   * superseded_at is set from the DATABASE clock, never lower than the old row's created_at, so API clock skew
--     cannot trip the check on superseded_at;
--   * calls for one candidate run one after the other (a transaction advisory lock on the candidate);
--   * refused with 22023 (bad arguments), P0002 (no such candidate) or 55000 (the candidate has a pending,
--     in-progress or fulfilled restriction or deletion request). The candidate row is locked FOR SHARE first, so an
--     erasure that deletes the candidate afterwards waits for this call and then takes the review with it through
--     the key.
create or replace function screening_v2.hiku_review_store(p_review jsonb, p_criteria jsonb)
returns uuid
language plpgsql
as $$
declare
  v_candidate uuid;
  v_id uuid;
  v_criteria jsonb := coalesce(p_criteria, '[]'::jsonb);
begin
  if p_review is null or pg_catalog.jsonb_typeof(p_review) <> 'object' or pg_catalog.jsonb_typeof(v_criteria) <> 'array' then
    raise exception 'hiku_review_store_arguments' using errcode = '22023';
  end if;
  v_candidate := (p_review ->> 'candidate_id')::uuid;
  if v_candidate is null then
    raise exception 'hiku_review_store_arguments' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('hiku_review_store:' || v_candidate::text, 0));
  perform 1 from screening_v2.candidates c where c.id = v_candidate for share;
  if not found then
    raise exception 'hiku_review_store_candidate_missing' using errcode = 'P0002';
  end if;
  if exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = v_candidate
       and d.request_type in ('restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled')
  ) then
    raise exception 'hiku_review_store_erasure_pending' using errcode = '55000';
  end if;

  update screening_v2.hiku_candidate_reviews r
     set superseded_at = greatest(pg_catalog.clock_timestamp(), r.created_at)
   where r.candidate_id = v_candidate and r.superseded_at is null;

  insert into screening_v2.hiku_candidate_reviews
    (candidate_id, session_id, assessment_id, assessment_revision, scorecard_version_id, role_id, job_mapping_id,
     packet_sha256, packet_version, reviewer_prompt_sha256, model, effort, verdict, scorer_recommendation, agreement,
     confidence, confidence_basis, metrics, criteria_seen, summary, quotes_dropped, injection_seen, blind,
     requested_by, conversation_id, run_id, cost_usd)
  values
    (v_candidate, (p_review ->> 'session_id')::uuid, (p_review ->> 'assessment_id')::uuid,
     (p_review ->> 'assessment_revision')::integer, (p_review ->> 'scorecard_version_id')::uuid,
     (p_review ->> 'role_id')::uuid, (p_review ->> 'job_mapping_id')::uuid,
     p_review ->> 'packet_sha256', (p_review ->> 'packet_version')::integer, p_review ->> 'reviewer_prompt_sha256',
     p_review ->> 'model', p_review ->> 'effort', p_review ->> 'verdict', p_review ->> 'scorer_recommendation',
     p_review ->> 'agreement', p_review ->> 'confidence',
     coalesce(p_review -> 'confidence_basis', '{}'::jsonb), coalesce(p_review -> 'metrics', '[]'::jsonb),
     coalesce(array(select pg_catalog.jsonb_array_elements_text(p_review -> 'criteria_seen')), '{}'::text[]),
     coalesce(p_review ->> 'summary', ''), coalesce((p_review ->> 'quotes_dropped')::integer, 0),
     coalesce((p_review ->> 'injection_seen')::boolean, false), coalesce((p_review ->> 'blind')::boolean, true),
     (p_review ->> 'requested_by')::uuid, (p_review ->> 'conversation_id')::uuid, (p_review ->> 'run_id')::uuid,
     coalesce((p_review ->> 'cost_usd')::numeric, 0))
  returning id into v_id;

  insert into screening_v2.hiku_review_criteria (review_id, criterion_key, label, result, finding, evidence, confidence)
  select v_id, k.criterion_key, k.label, k.result, coalesce(k.finding, ''), coalesce(k.evidence, '[]'::jsonb), k.confidence
    from pg_catalog.jsonb_to_recordset(v_criteria)
         as k(criterion_key text, label text, result text, finding text, evidence jsonb, confidence text);

  return v_id;
end;
$$;
revoke all on function screening_v2.hiku_review_store(jsonb, jsonb) from public, anon, authenticated;
grant execute on function screening_v2.hiku_review_store(jsonb, jsonb) to service_role;

comment on function screening_v2.hiku_review_store(jsonb, jsonb) is
  '0229: stores one Ask Hiku review in one transaction: supersedes the candidate''s current review, inserts the new '
  'review and its criteria, returns the new id. Refuses (stores nothing) for a missing candidate or one with a '
  'pending, in-progress or fulfilled restriction or deletion request. service_role only.';

-- Format (tests parse it, as 0201's and 0223's): one select item per line, each ending in `as <column>`; the FROM
-- line follows.

create or replace view hiku_read.candidate_reviews as
select
  r.id as id,
  r.candidate_id as candidate_id,
  r.session_id as session_id,
  r.assessment_id as assessment_id,
  r.assessment_revision as assessment_revision,
  r.scorecard_version_id as scorecard_version_id,
  r.role_id as role_id,
  r.job_mapping_id as job_mapping_id,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  case when c.decision_use_blocked_at is null then r.scorer_recommendation end as scorer_recommendation,
  case when c.decision_use_blocked_at is null then r.verdict end as verdict,
  case when c.decision_use_blocked_at is null then r.agreement end as agreement,
  case when c.decision_use_blocked_at is null then r.confidence end as confidence,
  case when c.decision_use_blocked_at is null then r.confidence_basis end as confidence_basis,
  case when c.decision_use_blocked_at is null then r.metrics end as metrics,
  case when c.decision_use_blocked_at is null then r.summary end as summary,
  case when c.decision_use_blocked_at is null then r.quotes_dropped end as quotes_dropped,
  case when c.decision_use_blocked_at is null then r.injection_seen end as injection_seen,
  r.blind as blind,
  r.packet_version as packet_version,
  r.model as model,
  r.effort as effort,
  r.created_at as created_at,
  (r.created_at at time zone 'Asia/Kolkata')::date as created_on_ist,
  ((select a.id from screening_v2.assessments a left join screening_v2.call_sessions s on s.id = a.session_id where a.candidate_id = r.candidate_id and s.interview_round_id is null order by a.created_at desc, a.id asc limit 1) is distinct from r.assessment_id or r.created_at < now() - interval '90 days') as stale
from screening_v2.hiku_candidate_reviews r
join screening_v2.candidates c on c.id = r.candidate_id
where r.superseded_at is null
  and not exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = r.candidate_id
       and d.request_type in ('restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled'));
comment on view hiku_read.candidate_reviews is 'Ask Hiku''s OWN review of a candidate''s screening call (candidate_id = candidates.id, assessment_id = assessments.id): its verdict (select, borderline, reject or cannot_judge), the scorer''s recommendation it was set against (advance, hold or reject), agreement (agrees, more_positive, more_negative, uncertain or not_comparable; only more_positive and more_negative are an override), confidence (high, medium or low) with the inputs it came from, the metrics with their levels and quoted evidence, and a summary. Only the current review of the candidate (one per candidate; an older one is replaced). It changes no scorecard, verdict, status or Ashby field. stale is true when a newer non-R1 assessment exists or the review is over 90 days old; check with the reviewer before reusing it. summary, metrics and confidence_basis are text from the review, built from the candidate''s own words. Under a decision-use block the verdict, agreement, confidence, metrics, summary, quotes_dropped and injection_seen are null. Left out: a candidate under a restriction or erasure request.';

create or replace view hiku_read.candidate_review_criteria as
select
  k.id as id,
  k.review_id as review_id,
  r.candidate_id as candidate_id,
  (c.decision_use_blocked_at is not null) as decision_use_blocked,
  k.criterion_key as criterion_key,
  k.label as label,
  case when c.decision_use_blocked_at is null then k.result end as result,
  case when c.decision_use_blocked_at is null then k.finding end as finding,
  case when c.decision_use_blocked_at is null then k.evidence end as evidence,
  case when c.decision_use_blocked_at is null then k.confidence end as confidence
from screening_v2.hiku_review_criteria k
join screening_v2.hiku_candidate_reviews r on r.id = k.review_id
join screening_v2.candidates c on c.id = r.candidate_id
where r.superseded_at is null
  and not exists (
    select 1 from screening_v2.data_subject_requests d
     where d.candidate_id = r.candidate_id
       and d.request_type in ('restrict', 'delete')
       and d.request_status in ('pending', 'in_progress', 'fulfilled'));
comment on view hiku_read.candidate_review_criteria is 'How Ask Hiku''s review answered each criterion of the request (review_id = candidate_reviews.id): criterion_key (notice_ready_to_join, compensation_negotiable, night_shift_ok, domain_relevance or custom:<hex>), the user''s own label, the result (meets, does_not_meet, answered, unclear or not_asked; answered is a question whose answer is in finding; not_asked is never a no), the finding and the quoted evidence, and the confidence. label, finding and evidence are text built from the user''s words and the candidate''s own words. Only criteria of a current review. Under a decision-use block the result, finding, evidence and confidence are null. Left out: a candidate under a restriction or erasure request.';

-- Only hiku_reader reads the views (0201's statements, re-run for the new views).
revoke all on all tables in schema hiku_read from public, anon, authenticated, service_role;
grant select on all tables in schema hiku_read to hiku_reader;

notify pgrst, 'reload schema';
