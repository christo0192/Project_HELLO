-- 0245 (M060): the accent listening result of a TA-pending candidate (model `xlsr16-s2-p5-v1`).
-- Owner order 2026-12-23: when a staff user asks the Priority assistant about MTI or accent, the assistant sorts on
-- what a frozen voice model heard in the candidate's own recorded phone calls. A background job (the API's
-- "accent listening agent", lib/accent-audio/runtime.ts) sends the signed links of those recordings to a private
-- scorer service and stores ONE result per candidate and model version here. The result NEVER changes a status,
-- verdict, stage, scorecard or Ashby record; only the assistant reads it, as a first sort. No pitch value is stored.
--
-- WHAT. One new table and five new functions (no index: see COST OF THE INPUTS).
--   candidate_accent_scores   one row per (candidate, model version). `status` ok | too_short | unusable | failed,
--                             or NULL for a row the job has CLAIMED but never stored a result on (see THE CLAIM).
--                             `score` (the raw model output) only with ok; `speech_seconds` and `calls` as the scorer
--                             reported them; `recordings_key` the sha256 (hex) of the sorted attempt ids the result
--                             rests on (a newer recording changes it and makes the row due again); `attempts` the
--                             results stored for that key in a row; `last_error` a short code from a fixed list
--                             (never free text); `claim_key` / `claimed_until` the claim (which recordings, until
--                             when); `pending_*` failed tries on NEWER recordings of a candidate whose `ok` result is
--                             kept (see THE STORE); `scored_at` when the result was stored.
--   candidate_accent_recordings(candidate)   THE one place the gates live: the candidate's qualifying recordings
--                             (at most six, oldest first) and their key, or NULL when the candidate is not TA pending,
--                             is fenced, has opted out, or has no qualifying recording. Security definer.
--   candidate_accent_audio_inputs(model version, limit, keys to skip)   what the job reads: the DUE TA-pending
--                             candidates of ALL jobs, newest first, each with the helper's recordings and key, except
--                             the recordings keys the job asks to skip (at most 1000: keys that failed in that process
--                             with nothing stored, so they do not hold places in the window). LIMIT in SQL (at most
--                             50); `truncated` says more were due. Security definer.
--   candidate_accent_claim(candidate, model version, recordings key, ttl seconds)   compare-and-set on the claim
--                             before a candidate is sent to the scorer; it re-reads the helper (`not_due` when the key
--                             is no longer the current one).
--   candidate_accent_store(candidate, model version, recordings key, status, score, speech s, calls, code)   the
--                             ONE way a result is written: only while the row holds an unexpired claim on that key, and
--                             only while the helper still gives that key (`changed` otherwise).
--   candidate_accent_scores_read(candidate ids, model version)   what the assistant reads: the stored results of
--                             these candidates (at most 500 ids a call), ONLY for candidates the helper still gives
--                             recordings for (TA pending, not fenced, not opted out, a qualifying recording). A result
--                             that rests on older recordings than the current ones IS returned (an ok result kept
--                             while newer recordings fail, see THE STORE). Security definer.
--   All five: service_role only.
--
-- WHICH CANDIDATES. TA decision pending as the Candidates page reads it (`candidate_list_facts.ta_decision =
-- 'pending'`, 0198), of every job. Left out (0244's fence): a decision-use block, or a restriction or deletion request
-- that is pending, in progress or fulfilled. A candidate with no qualifying recording is not returned and gets no row
-- (there are no `no_recording` rows); a recording that appears later makes them due.
--
-- WHICH RECORDINGS (the gates of the attempt download route, routes/recordings.ts, plus consent). Nothing at all for a
-- candidate who has opted out, earlier or later, in any of these ways: an engagement in state `opted_out`; a leg with
-- outcome `opt_out`; a `candidate.opt_out` event naming any leg; a `candidate_opt_out` row of phone_suppressions for
-- the candidate (by candidate id, idx_phone_suppressions_candidate) or for their line (by the sha256 of their number,
-- the unique key uq_phone_suppressions_phone; the dialler matches suppressions the same two ways, 0186). An APPLIED
-- `candidate.opt_out` event that names only the engagement (no leg) always moves the engagement to `opted_out` and
-- writes the line's suppression in the same transaction (apply_phone_event, 0114/0195), so the checks above cover it;
-- an engagement-only event that was NOT applied is not read (there is no index on phone_call_events.engagement_id).
-- None of such a candidate's recordings is ever sent. Otherwise a phone leg (`phone_call_attempts`) of one of the
-- candidate's sessions, used only when ALL hold:
--   consent-bound: `session_id` is set (0107 binds it at the recording consent step) and the outcome is not one of
--     PRE_CONSENT_ATTEMPT_OUTCOMES (lib/attempt-consent-stage.ts: abandoned_pre_disclosure, consent_failed, declined,
--     voicemail, opt_out);
--   the recording is ready, has an object key (read from `recording_object_key`, never derived), is not
--     quarantined, not deleted, and at most 26214400 bytes (RECORDING_MAX_BYTES's default; the scorer refuses more);
--   the session is not quarantined, its recording not revoked and not deleted.
-- Voicemail, declined and opt-out legs are therefore never scored. Lexy / Meet sessions have no phone legs.
--
-- DUE (one rule, written twice: in the inputs and in the claim; K = the helper's key now). A candidate is due for a
-- model version when there is no row; or the row is not claimed now (claimed_until null or past) AND one of:
--   it was never stored (status null);
--   its recordings_key is not K, unless K has already failed 3 times as pending tries, or failed less than 30
--     minutes ago (pending_key = K);
--   it is `failed` for K with attempts < 3 and its last result is over 30 minutes old.
-- `too_short`, `unusable` and `ok` are FINAL for their key (never retried): a failure is tried at most 3 times per
-- set of recordings, then waits for the recordings to change.
--
-- THE CLAIM (why a nullable status). Before a candidate is sent to the scorer the job claims the row: an insert of a
-- row with status NULL, attempts 0, claim_key = K and claimed_until = now() + ttl when there is none, or a
-- compare-and-set of the claim on an existing row that is still due and not claimed. A claimed-but-never-stored row
-- carries NO status, score or key: the assistant's reader (lib/accent-audio/reader.ts) keeps only rows whose status is
-- one of the four, so a claim can never make an unscored candidate look scored. A claim is never released by hand: it
-- ends with the store (which clears it) or lapses after its ttl (the job uses 10 minutes: signing at most 30 s, one
-- scorer request at most 270 s and the store at most 20 s leave 280 s of margin), so a busy scorer, a crash or a stop
-- just lets it lapse.
--
-- THE STORE. Refused (`refused`) for a fenced candidate, or when the row holds no unexpired claim on this key (the
-- claim is owned by key: whoever calls with the key of the live claim stores); `gone` when the candidate no longer exists; `changed` when the helper no longer gives that key (a new or
-- withdrawn recording, the candidate left TA pending or opted out): it then only clears the claim. The row is locked
-- (select for update) for the store, so two stores of one candidate run one after the other. Otherwise:
--   a `failed` result on new recordings of a candidate whose stored result is `ok` keeps the ok result (status, score,
--     speech, calls, key) and records the failure in pending_key / pending_attempts / pending_error / pending_at;
--   any other result replaces the row: attempts +1 when the key is the stored one, else 1; pending_* cleared.
-- It sets scored_at and clears the claim. Arguments are checked against fixed lists (22023): status, code, score a
-- finite number only with ok (|score| < 1000), speech seconds 0..100000, calls 0..6.
--
-- KEYS. candidate_id references candidates ON DELETE CASCADE: an erasure takes the rows. Scores are KEPT when the
-- candidate leaves TA pending (orchestrator decision 2): they go with the candidate. The table holds an opinion about
-- a person: service_role only (select, insert, update, delete), RLS on with no policy, never readable by anon or
-- authenticated; the data-subject export lists it (lib/dsar.ts).
--
-- COST OF THE INPUTS (the production database is small and has had slow-query incidents). No index is added:
-- 0198's rule keeps ta_decision in no index (candidate_ta_decision_assert.sql, T1). Measured read-only in production
-- on 2026-12-23: candidate_list_facts has 2,570 rows in 1.1 MB, 135 of them TA-pending. The inputs read is a filtered
-- scan of that 1 MB table, and the helper runs for EVERY TA-pending candidate (135 that day) before the due rule, the
-- sort and the LIMIT apply, each run a handful of index probes: primary keys of candidates and the facts, the
-- restriction anti-join, the opt-out anti-joins over the candidate's engagements (index on candidate_id), their legs
-- (uq_phone_call_attempts_seq) and events (idx_phone_call_events_attempt), and the suppressions
-- (idx_phone_suppressions_candidate, uq_phone_suppressions_phone), then the sessions (idx_v2_sessions_candidate) and
-- their legs (idx_phone_call_attempts_session); then a primary-key probe of candidate_accent_scores. Milliseconds for
-- 135; the cost grows with the TA-pending count, not with the size of the phone tables. An index on the facts should be
-- reconsidered (with a change to the 0198 rule) only if the table grows past roughly 100,000 rows. The keys to skip
-- are compared in memory (at most 1000). The assistant's read runs the helper once per returned row (at most 500).
--
-- LOCKS AND ROLE. No existing table's columns or rows are changed. Creating the table adds the foreign key to
-- candidates (a brief lock), bounded by the 10 s lock_timeout below; on a timeout the migration fails as a whole and can simply be run again. Every function sets
-- search_path only (no other SET clause, no owner change, no extension): nothing needs more than the migration role,
-- which is not a superuser. Idempotent: every statement can run twice.
-- ADDITIVE. DEPLOY ORDER: migrations before the API; an older API never calls these functions. Rollback: deploy the
-- previous API or set ACCENT_AUDIO_ENABLED=off (the table and functions stay, read by nothing); a later migration may
-- drop them.
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 the table
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.candidate_accent_scores (
  candidate_id     uuid not null references screening_v2.candidates(id) on delete cascade,
  model_version    text not null,
  -- Null exactly while the row is a claim that never got a result (see THE CLAIM).
  status           text null,
  score            numeric null,
  speech_seconds   numeric null,
  calls            integer null,
  recordings_key   text null,
  attempts         integer not null default 0,
  last_error       text null,
  claim_key        text null,
  claimed_until    timestamptz null,
  pending_key      text null,
  pending_attempts integer not null default 0,
  pending_error    text null,
  pending_at       timestamptz null,
  scored_at        timestamptz null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint pk_candidate_accent_scores primary key (candidate_id, model_version),
  constraint chk_cas_model_version check (model_version ~ '^[a-z0-9][a-z0-9.-]{2,63}$'),
  constraint chk_cas_status        check (status is null or status in ('ok', 'too_short', 'unusable', 'failed')),
  constraint chk_cas_score         check ((status = 'ok') = (score is not null) and (score is null or abs(score) < 1000)),
  constraint chk_cas_speech        check (speech_seconds is null or (speech_seconds >= 0 and speech_seconds <= 100000)),
  constraint chk_cas_calls         check (calls is null or calls between 0 and 6),
  constraint chk_cas_key           check (recordings_key is null or recordings_key ~ '^[0-9a-f]{64}$'),
  constraint chk_cas_attempts      check (attempts between 0 and 100000),
  constraint chk_cas_error         check (last_error is null or last_error in (
                                     'download_failed', 'not_allowed_url', 'too_large', 'too_long', 'decode_failed',
                                     'mono_or_empty', 'timeout', 'internal')),
  -- A claim names its recordings and its end, or nothing.
  constraint chk_cas_claim         check ((claim_key is null) = (claimed_until is null)
                                          and (claim_key is null or claim_key ~ '^[0-9a-f]{64}$')),
  -- Pending tries exist only beside a kept ok result, for other recordings.
  constraint chk_cas_pending       check ((pending_key is null) = (pending_at is null)
                                          and (pending_key is null or (status = 'ok' and pending_key ~ '^[0-9a-f]{64}$'
                                                                       and pending_key <> recordings_key))
                                          and (pending_key is not null or (pending_attempts = 0 and pending_error is null))
                                          and pending_attempts between 0 and 100000),
  constraint chk_cas_pending_error check (pending_error is null or pending_error in (
                                     'download_failed', 'not_allowed_url', 'too_large', 'too_long', 'decode_failed',
                                     'mono_or_empty', 'timeout', 'internal')),
  -- A stored result has its key and its time; a claim-only row has nothing but the claim.
  constraint chk_cas_stored        check ((status is null) = (scored_at is null)
                                          and (status is null) = (recordings_key is null)),
  constraint chk_cas_claim_only    check (status is not null
                                          or (score is null and speech_seconds is null and calls is null
                                              and last_error is null and attempts = 0 and pending_key is null))
);
alter table screening_v2.candidate_accent_scores enable row level security;
revoke all on table screening_v2.candidate_accent_scores from public, anon, authenticated, service_role;
grant select, insert, update, delete on table screening_v2.candidate_accent_scores to service_role;
comment on table screening_v2.candidate_accent_scores is
  '0245 (M060): the accent listening result of a TA-pending candidate, one row per (candidate, model version); '
  'written only by candidate_accent_claim and candidate_accent_store, read only by the Priority assistant as a first '
  'sort, never a decision. status null = a claim with no result yet. No pitch is stored. service_role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §2 the gates, the read, the claim and the store
-- ═══════════════════════════════════════════════════════════════════════
create or replace function screening_v2.candidate_accent_recordings(p_candidate_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
  -- WHICH CANDIDATES and WHICH RECORDINGS (see the header): {recordings_key, recordings}, or null.
  select case when count(*) = 0 then null else jsonb_build_object(
           'recordings_key', encode(sha256(convert_to(string_agg(x.id::text, ',' order by x.id), 'UTF8')), 'hex'),
           'recordings', jsonb_agg(jsonb_build_object('attempt_id', x.id, 'object_key', x.object_key) order by x.at, x.id))
         end
    from (
      select a.id, a.recording_object_key as object_key, coalesce(a.ended_at, a.answered_at, a.admitted_at) as at
        from screening_v2.candidates c
        join screening_v2.call_sessions s on s.candidate_id = c.id
        join screening_v2.phone_call_attempts a on a.session_id = s.id
       where c.id = p_candidate_id
         -- TA pending, not fenced.
         and exists (select 1 from screening_v2.candidate_list_facts f
                      where f.candidate_id = c.id and f.ta_decision = 'pending')
         and c.decision_use_blocked_at is null
         and not exists (
           select 1 from screening_v2.data_subject_requests d
            where d.candidate_id = c.id
              and d.request_type in ('restrict', 'delete')
              and d.request_status in ('pending', 'in_progress', 'fulfilled'))
         -- Opted out in any way, on any engagement or leg: nothing is sent.
         and not exists (
           select 1 from screening_v2.phone_engagements g
            where g.candidate_id = c.id
              and (g.state = 'opted_out'
                   or exists (
                     select 1 from screening_v2.phone_call_attempts o
                      where o.engagement_id = g.id
                        and (o.outcome_class = 'opt_out'
                             or exists (select 1 from screening_v2.phone_call_events e
                                         where e.attempt_id = o.id and e.event_type = 'candidate.opt_out')))))
         and not exists (select 1 from screening_v2.phone_suppressions p
                          where p.candidate_id = c.id and p.reason = 'candidate_opt_out')
         and (c.phone_e164 is null or not exists (
               select 1 from screening_v2.phone_suppressions p
                where p.phone_sha256 = screening_v2.sha256_hex(c.phone_e164) and p.reason = 'candidate_opt_out'))
         -- The session's recording.
         and s.recording_quarantined is not true
         and s.recording_revoked_at is null
         and s.recording_deleted_at is null
         -- The leg: consent-bound and ready.
         and a.recording_ready
         and a.recording_object_key is not null
         and a.recording_quarantined = false
         and a.recording_deleted_at is null
         and a.recording_size_bytes between 1 and 26214400
         and (a.outcome_class is null or a.outcome_class not in
                ('abandoned_pre_disclosure', 'consent_failed', 'declined', 'voicemail', 'opt_out'))
       order by coalesce(a.ended_at, a.answered_at, a.admitted_at) desc, a.id desc
       limit 6) x
$$;
comment on function screening_v2.candidate_accent_recordings(uuid) is
  '0245: the one place the accent listening gates live: the candidate''s qualifying phone recordings (at most six, '
  'attempt id and object key, oldest first) and their key, or null (not TA pending, fenced, opted out in any way, '
  'or nothing consented, ready and unrevoked). service_role only.';

create or replace function screening_v2.candidate_accent_audio_inputs(
  p_model_version text, p_limit integer, p_skip_keys text[] default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_count integer;
  v_rows jsonb;
begin
  if p_model_version is null or p_model_version !~ '^[a-z0-9][a-z0-9.-]{2,63}$'
     or p_limit is null or p_limit < 1 or p_limit > 50
     or coalesce(cardinality(p_skip_keys), 0) > 1000 then
    raise exception 'candidate_accent_audio_inputs_arguments' using errcode = '22023';
  end if;

  with due as (
    select f.candidate_id, f.created_at, l.j->'recordings' as recordings, l.j->>'recordings_key' as recordings_key
      from screening_v2.candidate_list_facts f
     cross join lateral (select screening_v2.candidate_accent_recordings(f.candidate_id) as j) l
      left join screening_v2.candidate_accent_scores r
        on r.candidate_id = f.candidate_id and r.model_version = p_model_version
     where f.ta_decision = 'pending'
       and l.j is not null
       -- Keys the job asked to skip (failed in its process with nothing stored) hold no place in the window.
       and (p_skip_keys is null or not ((l.j->>'recordings_key') = any (p_skip_keys)))
       -- DUE (see the header).
       and (r.candidate_id is null
            or ((r.claimed_until is null or r.claimed_until <= now())
                and (r.status is null
                     or (r.recordings_key is distinct from l.j->>'recordings_key'
                         and (r.pending_key is distinct from l.j->>'recordings_key'
                              or (r.pending_attempts < 3 and r.pending_at <= now() - interval '30 minutes')))
                     or (r.recordings_key = l.j->>'recordings_key' and r.status = 'failed' and r.attempts < 3
                         and r.scored_at <= now() - interval '30 minutes'))))
     order by f.created_at desc, f.candidate_id
     limit p_limit + 1
  )
  select count(*)::integer,
         coalesce(jsonb_agg(jsonb_build_object(
           'candidate_id', q.candidate_id,
           'recordings_key', q.recordings_key,
           'recordings', q.recordings) order by q.created_at desc, q.candidate_id)
           filter (where q.rn <= p_limit), '[]'::jsonb)
    into v_count, v_rows
    from (select due.*, row_number() over (order by due.created_at desc, due.candidate_id) as rn from due) q;

  return jsonb_build_object('truncated', v_count > p_limit, 'rows', v_rows);
end;
$$;
comment on function screening_v2.candidate_accent_audio_inputs(text, integer, text[]) is
  '0245: what the accent listening job reads: the due TA-pending candidates of all jobs, newest first, each with at '
  'most six consented, ready, unrevoked phone recordings (attempt id and object key, oldest first) and their key; '
  'at most p_limit (50) rows and a truncated flag; recordings keys in p_skip_keys (at most 1000) are left out. '
  'service_role only.';

create or replace function screening_v2.candidate_accent_claim(
  p_candidate_id uuid, p_model_version text, p_recordings_key text, p_ttl_seconds integer)
returns text
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
declare
  v_n integer;
begin
  if p_candidate_id is null
     or p_model_version is null or p_model_version !~ '^[a-z0-9][a-z0-9.-]{2,63}$'
     or p_recordings_key is null or p_recordings_key !~ '^[0-9a-f]{64}$'
     or p_ttl_seconds is null or p_ttl_seconds < 60 or p_ttl_seconds > 900 then
    raise exception 'candidate_accent_claim_arguments' using errcode = '22023';
  end if;
  if not exists (select 1 from screening_v2.candidates c where c.id = p_candidate_id) then
    return 'gone';
  end if;
  if exists (
       select 1 from screening_v2.candidates c
        where c.id = p_candidate_id
          and (c.decision_use_blocked_at is not null or exists (
                select 1 from screening_v2.data_subject_requests d
                 where d.candidate_id = c.id
                   and d.request_type in ('restrict', 'delete')
                   and d.request_status in ('pending', 'in_progress', 'fulfilled')))) then
    return 'refused';
  end if;
  -- The gates again, now: only the current recordings may be claimed.
  if (screening_v2.candidate_accent_recordings(p_candidate_id)->>'recordings_key') is distinct from p_recordings_key then
    return 'not_due';
  end if;

  -- Compare-and-set: a new claim-only row, or the claim of an existing row that is not claimed and still DUE for
  -- this key (the rule of the inputs, see the header).
  begin
    insert into screening_v2.candidate_accent_scores as t
      (candidate_id, model_version, attempts, claim_key, claimed_until)
    values (p_candidate_id, p_model_version, 0, p_recordings_key, now() + make_interval(secs => p_ttl_seconds))
    on conflict (candidate_id, model_version) do update
       set claim_key = excluded.claim_key,
           claimed_until = excluded.claimed_until,
           updated_at = now()
     where (t.claimed_until is null or t.claimed_until <= now())
       and (t.status is null
            or (t.recordings_key is distinct from p_recordings_key
                and (t.pending_key is distinct from p_recordings_key
                     or (t.pending_attempts < 3 and t.pending_at <= now() - interval '30 minutes')))
            or (t.recordings_key = p_recordings_key and t.status = 'failed' and t.attempts < 3
                and t.scored_at <= now() - interval '30 minutes'));
    get diagnostics v_n = row_count;
  exception when foreign_key_violation then
    -- The candidate was erased between the check and the write.
    return 'gone';
  end;
  if v_n = 1 then
    return 'claimed';
  end if;
  if exists (select 1 from screening_v2.candidate_accent_scores t
              where t.candidate_id = p_candidate_id and t.model_version = p_model_version
                and t.claimed_until > now()) then
    return 'held';
  end if;
  return 'not_due';
end;
$$;
comment on function screening_v2.candidate_accent_claim(uuid, text, text, integer) is
  '0245: claimed | held | not_due | refused | gone: the compare-and-set claim of a due candidate''s CURRENT recordings '
  'before they are sent to the scorer (a claim-only row has status null). service_role only.';

create or replace function screening_v2.candidate_accent_store(
  p_candidate_id uuid, p_model_version text, p_recordings_key text, p_status text,
  p_score numeric, p_speech_seconds numeric, p_calls integer, p_code text)
returns text
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
declare
  v_row screening_v2.candidate_accent_scores;
begin
  if p_candidate_id is null
     or p_model_version is null or p_model_version !~ '^[a-z0-9][a-z0-9.-]{2,63}$'
     or p_recordings_key is null or p_recordings_key !~ '^[0-9a-f]{64}$'
     or p_status is null or p_status not in ('ok', 'too_short', 'unusable', 'failed')
     or (p_status = 'ok') <> (p_score is not null)
     or (p_score is not null and not (abs(p_score) < 1000))
     or (p_speech_seconds is not null and not (p_speech_seconds >= 0 and p_speech_seconds <= 100000))
     or (p_calls is not null and (p_calls < 0 or p_calls > 6))
     or (p_code is not null and p_code not in (
           'download_failed', 'not_allowed_url', 'too_large', 'too_long', 'decode_failed',
           'mono_or_empty', 'timeout', 'internal')) then
    raise exception 'candidate_accent_store_arguments' using errcode = '22023';
  end if;
  if not exists (select 1 from screening_v2.candidates c where c.id = p_candidate_id) then
    return 'gone';
  end if;

  -- The row, locked: two stores of one candidate run one after the other.
  select * into v_row from screening_v2.candidate_accent_scores t
   where t.candidate_id = p_candidate_id and t.model_version = p_model_version
   for update;
  -- Only while the row holds an unexpired claim on this key (the claim is owned by key).
  if v_row.candidate_id is null or v_row.claim_key is distinct from p_recordings_key or v_row.claimed_until <= now() then
    return 'refused';
  end if;
  if exists (
       select 1 from screening_v2.candidates c
        where c.id = p_candidate_id
          and (c.decision_use_blocked_at is not null or exists (
                select 1 from screening_v2.data_subject_requests d
                 where d.candidate_id = c.id
                   and d.request_type in ('restrict', 'delete')
                   and d.request_status in ('pending', 'in_progress', 'fulfilled')))) then
    update screening_v2.candidate_accent_scores t
       set claim_key = null, claimed_until = null, updated_at = now()
     where t.candidate_id = p_candidate_id and t.model_version = p_model_version;
    return 'refused';
  end if;
  -- The gates again, now: a result for recordings that are no longer the current ones is not written.
  if (screening_v2.candidate_accent_recordings(p_candidate_id)->>'recordings_key') is distinct from p_recordings_key then
    update screening_v2.candidate_accent_scores t
       set claim_key = null, claimed_until = null, updated_at = now()
     where t.candidate_id = p_candidate_id and t.model_version = p_model_version;
    return 'changed';
  end if;

  if v_row.status = 'ok' and p_status = 'failed' and v_row.recordings_key is distinct from p_recordings_key then
    -- A failure on newer recordings keeps the good result: only the pending tries move.
    update screening_v2.candidate_accent_scores t
       set pending_attempts = case when t.pending_key is not distinct from p_recordings_key
                                   then least(t.pending_attempts + 1, 100000) else 1 end,
           pending_key = p_recordings_key,
           pending_error = p_code,
           pending_at = now(),
           claim_key = null,
           claimed_until = null,
           updated_at = now()
     where t.candidate_id = p_candidate_id and t.model_version = p_model_version;
    return 'stored';
  end if;

  update screening_v2.candidate_accent_scores t
     set status = p_status,
         score = round(p_score, 6),
         speech_seconds = round(p_speech_seconds, 1),
         calls = p_calls,
         -- Results in a row for the same recordings: +1; a new key starts again at 1.
         attempts = case when t.recordings_key is not distinct from p_recordings_key
                         then least(t.attempts + 1, 100000) else 1 end,
         recordings_key = p_recordings_key,
         last_error = p_code,
         pending_key = null,
         pending_attempts = 0,
         pending_error = null,
         pending_at = null,
         claim_key = null,
         claimed_until = null,
         scored_at = now(),
         updated_at = now()
   where t.candidate_id = p_candidate_id and t.model_version = p_model_version;
  return 'stored';
end;
$$;
comment on function screening_v2.candidate_accent_store(uuid, text, text, text, numeric, numeric, integer, text) is
  '0245: stored | refused | changed | gone: the one way a listening result is written (only while the row holds an '
  'unexpired claim on that key, only while the gates still give that key; a fenced candidate is refused; fixed status '
  'and code lists; score only with ok; a failure on newer recordings keeps an ok result; clears the claim). '
  'service_role only.';

create or replace function screening_v2.candidate_accent_scores_read(p_candidate_ids uuid[], p_model_version text)
returns table (candidate_id uuid, status text, score numeric, speech_seconds numeric)
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_candidate_ids is null or cardinality(p_candidate_ids) > 500
     or p_model_version is null or p_model_version !~ '^[a-z0-9][a-z0-9.-]{2,63}$' then
    raise exception 'candidate_accent_scores_read_arguments' using errcode = '22023';
  end if;
  -- A stored result only while the gates still give the candidate recordings: an opt-out, a withdrawn or deleted
  -- recording, a fence or leaving TA pending hides it at once (nothing would otherwise clear it, since such a
  -- candidate is never claimed again). A result on older recordings than the current ones IS returned: the ok result
  -- kept while newer recordings fail (THE STORE). Claim-only rows (status null) are never returned.
  return query
    select r.candidate_id, r.status, r.score, r.speech_seconds
      from screening_v2.candidate_accent_scores r
     where r.model_version = p_model_version
       and r.candidate_id = any (p_candidate_ids)
       and r.status is not null
       and screening_v2.candidate_accent_recordings(r.candidate_id) is not null;
end;
$$;
comment on function screening_v2.candidate_accent_scores_read(uuid[], text) is
  '0245: the Priority assistant''s read of stored accent listening results (at most 500 ids): a row only while '
  'candidate_accent_recordings gives the candidate recordings (TA pending, not fenced, not opted out, a qualifying '
  'recording); a result on older recordings than the current ones is returned. service_role only.';

-- ═══════════════════════════════════════════════════════════════════════
-- §3 grants
-- ═══════════════════════════════════════════════════════════════════════
revoke all on function screening_v2.candidate_accent_recordings(uuid) from public, anon, authenticated;
revoke all on function screening_v2.candidate_accent_audio_inputs(text, integer, text[]) from public, anon, authenticated;
revoke all on function screening_v2.candidate_accent_claim(uuid, text, text, integer) from public, anon, authenticated;
revoke all on function screening_v2.candidate_accent_store(uuid, text, text, text, numeric, numeric, integer, text) from public, anon, authenticated;
revoke all on function screening_v2.candidate_accent_scores_read(uuid[], text) from public, anon, authenticated;
grant execute on function screening_v2.candidate_accent_recordings(uuid) to service_role;
grant execute on function screening_v2.candidate_accent_audio_inputs(text, integer, text[]) to service_role;
grant execute on function screening_v2.candidate_accent_claim(uuid, text, text, integer) to service_role;
grant execute on function screening_v2.candidate_accent_store(uuid, text, text, text, numeric, numeric, integer, text) to service_role;
grant execute on function screening_v2.candidate_accent_scores_read(uuid[], text) to service_role;

notify pgrst, 'reload schema';
