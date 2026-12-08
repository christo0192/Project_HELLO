-- 0163 (R1 public booking: one consent checkbox, owner 2026-12-07), run for real.
--
-- Executed by scripts/test-r1-meet-public.sh inside scripts/supabase-test.sh's local Supabase
-- stack, right after r1_meet_public_bookings_assert.sql, against the complete schema (every
-- migration applied; never stubs). Everything runs in ONE transaction that is rolled back at the
-- end. Any failed assertion raises and stops psql (ON_ERROR_STOP=1).
--
-- Sections:
--   S0 the two 0163 helpers: invoker, immutable, search_path pg_catalog, boolean, one overload
--      each, executable by no API role (service_role included), as 0143's internal helpers; and
--      the two re-declared functions keep 0143's posture (security definer, volatile, search_path).
--   S1 the five-box form (no agreement) writes exactly the nine proof fields of 0143, on create
--      and on re-consent.
--   S2 the single-checkbox form stores proof.agreement (the exact sentence and points) beside the
--      same nine fields, the same keys, template and method; consent_current and admission accept
--      the row exactly like a five-box row.
--   S3 refusals: a malformed agreement (every shape rule) is invalid_request consent and writes
--      nothing; items that are not exactly the notice's keys are consent_incomplete and write
--      nothing; the same on re-consent.
--   S4 re-consent with the agreement supersedes the live row (keeping its proof) and inserts the
--      new one with the agreement.
--   S5 every consent row that existed before this file, and the five-box rows of S1, are byte for
--      byte unchanged after all of the above.
begin;

create schema _r1_single_consent_tests;
create table _r1_single_consent_tests.passed (label text primary key);

create function _r1_single_consent_tests.assert(p_label text, p_ok boolean, p_detail text default '')
returns void language plpgsql as $$
begin
  -- `is not true`, not `not`: a NULL condition must fail, never pass silently.
  if p_ok is not true then
    raise exception 'R1 SINGLE CONSENT FAIL: % (%)', p_label, p_detail;
  end if;
  insert into _r1_single_consent_tests.passed (label) values (p_label) on conflict do nothing;
  raise notice 'R1 SINGLE CONSENT PASS: %', p_label;
end;
$$;

-- Fixture ids: 7f100000-0000-4000-8000-<kind:4><n:8>.
--   1 auth users, 2 roles, 3 consent templates, 10 candidates, 13 job mappings,
--   22 Ashby applications, 40 public booking ids, 41 public request ids.
create function _r1_single_consent_tests.id(p_kind integer, p_n integer) returns uuid
language sql immutable as $$
  select ('7f100000-0000-4000-8000-' || lpad(p_kind::text, 4, '0') || lpad(p_n::text, 8, '0'))::uuid
$$;

-- A runtime SHA-256 hex digest of a tag (never a literal digest in this file).
create function _r1_single_consent_tests.digest(p_tag text) returns text
language sql immutable as $$
  select encode(sha256(convert_to('r1-single-consent-assert:' || p_tag, 'UTF8')), 'hex')
$$;

-- Every consent row that exists before this file runs, by id, with a digest of the whole row.
create table _r1_single_consent_tests.before_rows as
  select x.id, md5(x::text) as row_md5 from screening_v2.interview_round_consents x;

-- Setup, as r1_meet_public_bookings_assert.sql: the R1 switches open, one auth user as the round
-- creator, EXACTLY one sales_r1 role (ours, inside this transaction only), one ordinary role for
-- the Ashby job mapping, one enabled mapping, and our consent notice as the newest active release
-- ('zzzz-' sorts after every release an earlier suite may leave behind).
do $$
begin
  update screening_v2.r1_settings
     set enabled = true, paused = false, livekit_target = 'r1', max_concurrent_sessions = 1,
         monthly_cap_minutes = 100000, pause_line_minutes = 100000, dashboard_minutes = 0
   where singleton;
  insert into auth.users (id, email)
  values (_r1_single_consent_tests.id(1, 1), 'r1-single-consent-assert-1@example.test')
  on conflict (id) do nothing;
  update screening_v2.roles set interview_kind = null where interview_kind = 'sales_r1';
  insert into screening_v2.roles (id, title, interview_kind)
  values (_r1_single_consent_tests.id(2, 1), 'R1 single consent assertion role', 'sales_r1');
  insert into screening_v2.roles (id, title)
  values (_r1_single_consent_tests.id(2, 2), 'R1 single consent assertion mapping role');
  insert into screening_v2.ashby_job_mappings
    (id, external_job_id, role_id, owner_id, status, ai_screening_stage_id, ta_screening_stage_id)
  values (_r1_single_consent_tests.id(13, 1), 'single-consent-assert-job-1', _r1_single_consent_tests.id(2, 2),
          _r1_single_consent_tests.id(1, 1), 'enabled', 'single-consent-assert-ai', 'single-consent-assert-ta');
  insert into screening_v2.interview_round_consent_templates
    (id, version, locale, title, body_md, required_consents, is_active)
  values (_r1_single_consent_tests.id(3, 1), 'zzzz-single-consent-assert', 'en-IN',
          'R1 single consent assertion notice', 'fixture',
          '["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"]'::jsonb, true);
  perform _r1_single_consent_tests.assert('setup: exactly one sales_r1 role, ours',
    (select count(*) = 1 and bool_and(x.id = _r1_single_consent_tests.id(2, 1))
       from screening_v2.roles x where x.interview_kind = 'sales_r1'));
  perform _r1_single_consent_tests.assert('setup: our en-IN release is the newest active release',
    (select max(x.version) = 'zzzz-single-consent-assert'
       from screening_v2.interview_round_consent_templates x where x.is_active));
end;
$$;

-- A candidate n of the assertion role with its Ashby application link on the enabled mapping.
create function _r1_single_consent_tests.candidate(p_n integer) returns uuid
language plpgsql as $$
begin
  insert into screening_v2.candidates (id, role_id, name)
  values (_r1_single_consent_tests.id(10, p_n), _r1_single_consent_tests.id(2, 1),
          'single consent assert ' || p_n::text);
  insert into screening_v2.ashby_application_links
    (provider, external_application_id, candidate_id, job_mapping_id)
  values ('ashby', _r1_single_consent_tests.id(22, p_n)::text, _r1_single_consent_tests.id(10, p_n),
          _r1_single_consent_tests.id(13, 1));
  return _r1_single_consent_tests.id(10, p_n);
end;
$$;

-- The slot of create(n): one hour apart, twelve per IST day from 2027-01-04 09:00 IST (days no
-- other suite uses).
create function _r1_single_consent_tests.slot_of(p_n integer) returns timestamptz
language sql stable as $$
  select '2027-01-04 03:30:00+00'::timestamptz
         + make_interval(days => (p_n - 700) / 12, hours => (p_n - 700) % 12)
$$;

-- The five-box form's consent, exactly as book.ts sends it without an agreement.
create function _r1_single_consent_tests.form_consent() returns jsonb
language sql immutable as $$
  select '{"template_version": "zzzz-single-consent-assert",
           "consents": ["ai_interview", "video_audio_recording", "ai_evaluation", "data_processing"],
           "in_india": true, "ip_prefix": "203.0.113.0/24", "user_agent": "single consent assert"}'::jsonb
$$;

-- The agreement the API adds for the single checkbox (fixture wording: the points are short test
-- labels, not the live notice's).
create function _r1_single_consent_tests.agreement() returns jsonb
language sql immutable as $$
  select jsonb_build_object(
    'form', 'single_checkbox',
    'version', '2026-12-07.1',
    'id', _r1_single_consent_tests.digest('agreement-id'),
    'text', 'I have read and understood the notice above, I agree to each of the points listed, '
            || 'and I confirm I am located in India.',
    'items', '[{"type": "ai_interview", "label": "Fixture point one."},
               {"type": "video_audio_recording", "label": "Fixture point two."},
               {"type": "ai_evaluation", "label": "Fixture point three."},
               {"type": "data_processing", "label": "Fixture point four."}]'::jsonb)
$$;

-- Calls the create RPC as S06 would for candidate n, with p_consent (a JSON null is SQL NULL).
create function _r1_single_consent_tests.create(p_n integer, p_consent jsonb,
                                                p_now timestamptz default '2027-01-02 04:00:00+00')
returns jsonb language plpgsql as $$
begin
  return screening_v2.r1_meet_create_round_from_public(
    _r1_single_consent_tests.id(40, p_n), _r1_single_consent_tests.id(41, p_n),
    _r1_single_consent_tests.id(10, p_n), _r1_single_consent_tests.id(22, p_n)::text,
    'https://meet.google.com/abc-defg-hij', _r1_single_consent_tests.slot_of(p_n),
    _r1_single_consent_tests.slot_of(p_n) + interval '45 minutes', _r1_single_consent_tests.id(1, 1),
    nullif(p_consent, 'null'::jsonb), 2, 20, 20, 'r1_dex_sales', 7200, p_now);
end;
$$;

-- An answer as one word: '<status>:<result, code or field>'.
create function _r1_single_consent_tests.outcome(p_res jsonb) returns text
language sql immutable as $$
  select coalesce(p_res ->> 'status', 'null') || ':'
         || coalesce(p_res ->> 'result', p_res ->> 'code', p_res ->> 'field', '')
$$;

-- Row counts and digests of everything a refused call must leave alone.
create function _r1_single_consent_tests.counts() returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'bookings', (select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x.id)), '')
                   from screening_v2.r1_meet_bookings x),
    'rounds', (select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x.id)), '')
                 from screening_v2.interview_rounds x),
    'consents', (select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x.id)), '')
                   from screening_v2.interview_round_consents x),
    'jobs', (select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x.id)), '')
               from screening_v2.job_queue x),
    'months', (select count(*) || ':' || coalesce(md5(string_agg(x::text, '|' order by x.month_start)), '')
                 from screening_v2.r1_budget_month x))
$$;

-- The live consent row of a round.
create function _r1_single_consent_tests.live_consent(p_round uuid) returns uuid
language sql stable as $$
  select x.id from screening_v2.interview_round_consents x
   where x.round_id = p_round and x.withdrawn_at is null
$$;

-- The nine proof fields of 0143, exactly, for a row granted at p_now on our notice.
create function _r1_single_consent_tests.nine(p_now timestamptz) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'decision', 'granted', 'captured_at', p_now, 'template_version', 'zzzz-single-consent-assert',
    'locale', 'en-IN', 'ip_prefix', '203.0.113.0/24', 'user_agent', 'single consent assert',
    'source', 'r1_public_booking', 'channel', 'meet', 'india_location_confirmed', true)
$$;

-- Whether consent row p_id is the candidate's own: candidate_web, no attestation, live, on our
-- notice with exactly its four keys, granted at p_now, and a proof of exactly p_proof.
create function _r1_single_consent_tests.row_ok(p_id uuid, p_now timestamptz, p_proof jsonb)
returns boolean language sql stable as $$
  select x.method = 'candidate_web' and x.attested_by_external_id is null and x.attested_at is null
     and x.india_location_attested is null and x.withdrawn_at is null
     and x.template_id = _r1_single_consent_tests.id(3, 1) and x.consents = t.required_consents
     and x.granted_at = p_now and x.proof = p_proof
    from screening_v2.interview_round_consents x
    join screening_v2.interview_round_consent_templates t on t.id = x.template_id
   where x.id = p_id
$$;

-- Books candidate n with p_consent and sets its manage digest; returns the round id.
create function _r1_single_consent_tests.book(p_n integer, p_consent jsonb) returns uuid
language plpgsql as $$
declare
  v_res jsonb;
  v_set jsonb;
begin
  perform _r1_single_consent_tests.candidate(p_n);
  v_res := _r1_single_consent_tests.create(p_n, p_consent);
  v_set := screening_v2.r1_meet_public_set_manage_digest(_r1_single_consent_tests.id(40, p_n),
             _r1_single_consent_tests.digest('manage-' || p_n::text), '2027-01-02 04:00:00+00');
  perform _r1_single_consent_tests.assert('fixture: candidate ' || p_n || ' booked, with its manage digest',
    _r1_single_consent_tests.outcome(v_res) = 'booked:created' and v_set ->> 'status' = 'ok',
    v_res::text || ' ' || coalesce(v_set::text, 'null'));
  return (v_res ->> 'round_id')::uuid;
end;
$$;

-- =============================================================================================
-- S0. Catalog posture of what 0163 declares.
-- =============================================================================================
do $$
declare
  fn record;
  r record;
begin
  for fn in
    select * from (values
      ('screening_v2.r1_meet_public_agreement_ok(jsonb)'),
      ('screening_v2.r1_meet_public_agreement_covers(jsonb, jsonb)')
    ) v(sig)
  loop
    perform _r1_single_consent_tests.assert('S0 ' || fn.sig || ' is an immutable security invoker helper returning boolean',
      (select not x.prosecdef and x.provolatile = 'i'
              and x.proconfig = array['search_path=pg_catalog']
              and x.prorettype = 'boolean'::regtype
         from pg_proc x where x.oid = fn.sig::regprocedure));
    perform _r1_single_consent_tests.assert('S0 ' || fn.sig || ' is executable by no API role, service_role included',
      not has_function_privilege('service_role', fn.sig, 'execute')
      and not has_function_privilege('anon', fn.sig, 'execute')
      and not has_function_privilege('authenticated', fn.sig, 'execute')
      and not has_function_privilege('public', fn.sig, 'execute'));
  end loop;
  perform _r1_single_consent_tests.assert('S0 the two helpers are declared once each, and nothing else is named r1_meet_public_agreement*',
    (select count(*) = 2 from pg_proc x
      where x.pronamespace = 'screening_v2'::regnamespace and x.proname like 'r1\_meet\_public\_agreement%'));
  for r in
    select * from (values
      ('screening_v2.r1_meet_create_round_from_public(uuid, uuid, uuid, text, text, timestamptz, timestamptz, uuid, jsonb, integer, integer, integer, text, integer, timestamptz)'),
      ('screening_v2.r1_meet_public_reconsent(text, jsonb, timestamptz)')
    ) v(sig)
  loop
    perform _r1_single_consent_tests.assert('S0 ' || split_part(r.sig, '(', 1) || ' keeps its posture: security definer, volatile, search_path, service_role only',
      (select x.prosecdef and x.provolatile = 'v'
              and x.proconfig = array['search_path=pg_catalog, screening_v2']
              and x.prorettype = 'jsonb'::regtype
         from pg_proc x where x.oid = r.sig::regprocedure)
      and has_function_privilege('service_role', r.sig, 'execute')
      and not has_function_privilege('anon', r.sig, 'execute')
      and not has_function_privilege('authenticated', r.sig, 'execute')
      and not has_function_privilege('public', r.sig, 'execute'));
  end loop;
end;
$$;

-- =============================================================================================
-- S1. The five-box form: exactly the nine proof fields of 0143, on create and on re-consent.
-- =============================================================================================
do $$
declare
  t0 constant timestamptz := '2027-01-02 04:00:00+00';
  t1 constant timestamptz := '2027-01-02 05:00:00+00';
  r uuid;
  k uuid;
  k2 uuid;
  res jsonb;
begin
  r := _r1_single_consent_tests.book(700, _r1_single_consent_tests.form_consent());
  k := _r1_single_consent_tests.live_consent(r);
  perform _r1_single_consent_tests.assert('S1 a five-box create writes exactly the nine proof fields, no agreement',
    _r1_single_consent_tests.row_ok(k, t0, _r1_single_consent_tests.nine(t0)),
    (select to_jsonb(x)::text from screening_v2.interview_round_consents x where x.id = k));
  res := screening_v2.r1_meet_public_reconsent(_r1_single_consent_tests.digest('manage-700'),
           _r1_single_consent_tests.form_consent(), t1);
  k2 := _r1_single_consent_tests.live_consent(r);
  perform _r1_single_consent_tests.assert('S1 a five-box re-consent answers ok and writes exactly the nine proof fields',
    res = '{"status": "ok"}'::jsonb and k2 is distinct from k
    and _r1_single_consent_tests.row_ok(k2, t1, _r1_single_consent_tests.nine(t1)), res::text);
  perform _r1_single_consent_tests.assert('S1 ... the five-box row it replaced is superseded with its proof kept',
    (select x.withdrawn_at = t1
            and x.proof = _r1_single_consent_tests.nine(t0)
                          || jsonb_build_object('decision', 'superseded', 'superseded_at', t1)
       from screening_v2.interview_round_consents x where x.id = k));
  create table _r1_single_consent_tests.five_box_rows as
    select x.id, md5(x::text) as row_md5 from screening_v2.interview_round_consents x where x.round_id = r;
end;
$$;

-- =============================================================================================
-- S2. The single checkbox: proof.agreement beside the nine fields; every check accepts the row.
-- =============================================================================================
do $$
declare
  t0 constant timestamptz := '2027-01-02 04:00:00+00';
  r uuid;
  k uuid;
  adm jsonb;
begin
  r := _r1_single_consent_tests.book(701, _r1_single_consent_tests.form_consent()
         || jsonb_build_object('agreement', _r1_single_consent_tests.agreement()));
  k := _r1_single_consent_tests.live_consent(r);
  perform _r1_single_consent_tests.assert(
    'S2 a single-checkbox create stores the same row plus proof.agreement, exactly as sent',
    _r1_single_consent_tests.row_ok(k, t0, _r1_single_consent_tests.nine(t0)
      || jsonb_build_object('agreement', _r1_single_consent_tests.agreement())),
    (select to_jsonb(x)::text from screening_v2.interview_round_consents x where x.id = k));
  perform _r1_single_consent_tests.assert('S2 ... the stored sentence and points read back word for word',
    (select x.proof -> 'agreement' ->> 'text' = 'I have read and understood the notice above, I agree to each of '
                                               || 'the points listed, and I confirm I am located in India.'
            and jsonb_array_length(x.proof -> 'agreement' -> 'items') = 4
            and x.proof -> 'agreement' -> 'items' -> 0 ->> 'label' = 'Fixture point one.'
       from screening_v2.interview_round_consents x where x.id = k));
  perform _r1_single_consent_tests.assert('S2 the manage page reads consent_current true for the single-checkbox row',
    (screening_v2.r1_meet_public_manage_read(_r1_single_consent_tests.digest('manage-701'), 3600, 3, t0)
      -> 'consent_current') = 'true'::jsonb);
  -- Admission: the answer must come from a check AFTER the consent gate (earlier suites may leave
  -- live R1 sessions, so `ok` alone would be flaky).
  adm := screening_v2.r1_admit_attempt(r, _r1_single_consent_tests.digest('nonce-701'),
                                       _r1_single_consent_tests.slot_of(701) + interval '1 minute');
  perform _r1_single_consent_tests.assert('S2 admission passes the consent gate of a single-checkbox row',
    adm ->> 'status' in ('ok', 'r1_in_flight', 'round_live', 'cloud_capacity_exhausted', 'capacity_exhausted'),
    adm::text);
end;
$$;

-- =============================================================================================
-- S3. Refusals write nothing: a malformed agreement, and points that are not the notice's keys.
-- =============================================================================================
do $$
declare
  good constant jsonb := _r1_single_consent_tests.agreement();
  bad jsonb;
  res jsonb;
  before jsonb;
  i integer := 0;
  wrong jsonb;
begin
  perform _r1_single_consent_tests.candidate(702);
  foreach bad in array array[
    'null'::jsonb, '"single_checkbox"'::jsonb, '[]'::jsonb, '{}'::jsonb,
    good - 'form', good - 'version', good - 'id', good - 'text', good - 'items',
    good || '{"extra": 1}'::jsonb,
    good || '{"form": "five_boxes"}'::jsonb, good || '{"form": 1}'::jsonb,
    good || '{"version": ""}'::jsonb, good || jsonb_build_object('version', repeat('v', 65)),
    good || '{"id": "ABC"}'::jsonb, good || jsonb_build_object('id', upper(good ->> 'id')),
    good || '{"text": ""}'::jsonb, good || jsonb_build_object('text', repeat('t', 501)),
    good || '{"items": []}'::jsonb, good || '{"items": {}}'::jsonb,
    good || '{"items": ["ai_interview"]}'::jsonb,
    good || '{"items": [{"type": "ai_interview"}]}'::jsonb,
    good || '{"items": [{"label": "x"}]}'::jsonb,
    good || '{"items": [{"type": "ai_interview", "label": "x", "more": 1}]}'::jsonb,
    good || '{"items": [{"type": "Bad Type", "label": "x"}]}'::jsonb,
    good || '{"items": [{"type": "ai_interview", "label": ""}]}'::jsonb,
    good || jsonb_build_object('items', jsonb_build_array(jsonb_build_object('type', 'ai_interview', 'label', repeat('l', 401)))),
    good || '{"items": [{"type": "ai_interview", "label": "a"}, {"type": "ai_interview", "label": "b"}]}'::jsonb,
    good || '{"items": [{"type": 1, "label": "x"}]}'::jsonb]
  loop
    i := i + 1;
    before := _r1_single_consent_tests.counts();
    res := _r1_single_consent_tests.create(702, _r1_single_consent_tests.form_consent()
             || jsonb_build_object('agreement', bad));
    perform _r1_single_consent_tests.assert('S3 malformed agreement ' || i || ' is invalid_request consent and writes nothing',
      _r1_single_consent_tests.outcome(res) = 'invalid_request:consent'
      and _r1_single_consent_tests.counts() = before, res::text || ' for ' || bad::text);
  end loop;

  -- Points that are well formed but not exactly the notice's required keys.
  foreach wrong in array array[
    '[{"type": "ai_interview", "label": "a"}, {"type": "video_audio_recording", "label": "b"},
      {"type": "ai_evaluation", "label": "c"}]'::jsonb,
    '[{"type": "ai_interview", "label": "a"}, {"type": "video_audio_recording", "label": "b"},
      {"type": "ai_evaluation", "label": "c"}, {"type": "data_processing", "label": "d"},
      {"type": "something_else", "label": "e"}]'::jsonb,
    '[{"type": "ai_interview", "label": "a"}, {"type": "video_audio_recording", "label": "b"},
      {"type": "ai_evaluation", "label": "c"}, {"type": "something_else", "label": "d"}]'::jsonb]
  loop
    i := i + 1;
    before := _r1_single_consent_tests.counts();
    res := _r1_single_consent_tests.create(702, _r1_single_consent_tests.form_consent()
             || jsonb_build_object('agreement', good || jsonb_build_object('items', wrong)));
    perform _r1_single_consent_tests.assert('S3 points not the notice''s keys (' || i || ') are consent_incomplete and write nothing',
      _r1_single_consent_tests.outcome(res) = 'refused:consent_incomplete'
      and _r1_single_consent_tests.counts() = before, res::text);
  end loop;

  -- The points in another order are the same set: accepted.
  res := _r1_single_consent_tests.create(702, _r1_single_consent_tests.form_consent()
           || jsonb_build_object('agreement', good || jsonb_build_object('items', (
                select jsonb_agg(e.item order by e.ord desc)
                  from jsonb_array_elements(good -> 'items') with ordinality e(item, ord)))));
  perform _r1_single_consent_tests.assert('S3 the same points in another order are accepted',
    _r1_single_consent_tests.outcome(res) = 'booked:created', res::text);
end;
$$;

-- =============================================================================================
-- S4. Re-consent with the agreement; and its refusals.
-- =============================================================================================
do $$
declare
  t0 constant timestamptz := '2027-01-02 04:00:00+00';
  t1 constant timestamptz := '2027-01-02 05:00:00+00';
  r uuid;
  k uuid;
  k2 uuid;
  res jsonb;
  before jsonb;
  dg constant text := _r1_single_consent_tests.digest('manage-703');
begin
  r := _r1_single_consent_tests.book(703, _r1_single_consent_tests.form_consent());
  k := _r1_single_consent_tests.live_consent(r);
  before := _r1_single_consent_tests.counts();
  res := screening_v2.r1_meet_public_reconsent(dg, _r1_single_consent_tests.form_consent()
           || jsonb_build_object('agreement', _r1_single_consent_tests.agreement() || '{"form": "x"}'::jsonb), t1);
  perform _r1_single_consent_tests.assert('S4 a malformed agreement on re-consent is invalid_request consent, nothing written',
    _r1_single_consent_tests.outcome(res) = 'invalid_request:consent'
    and _r1_single_consent_tests.counts() = before, res::text);
  res := screening_v2.r1_meet_public_reconsent(dg, _r1_single_consent_tests.form_consent()
           || jsonb_build_object('agreement', _r1_single_consent_tests.agreement()
                || '{"items": [{"type": "ai_interview", "label": "a"}]}'::jsonb), t1);
  perform _r1_single_consent_tests.assert('S4 points not the notice''s keys on re-consent are consent_incomplete, nothing written',
    _r1_single_consent_tests.outcome(res) = 'refused:consent_incomplete'
    and _r1_single_consent_tests.counts() = before, res::text);
  res := screening_v2.r1_meet_public_reconsent(dg, _r1_single_consent_tests.form_consent()
           || jsonb_build_object('agreement', _r1_single_consent_tests.agreement()), t1);
  k2 := _r1_single_consent_tests.live_consent(r);
  perform _r1_single_consent_tests.assert('S4 a single-checkbox re-consent answers ok and stores proof.agreement',
    res = '{"status": "ok"}'::jsonb and k2 is distinct from k
    and _r1_single_consent_tests.row_ok(k2, t1, _r1_single_consent_tests.nine(t1)
          || jsonb_build_object('agreement', _r1_single_consent_tests.agreement())), res::text);
  perform _r1_single_consent_tests.assert('S4 ... the five-box row it replaced is superseded, its proof kept, no agreement added',
    (select x.withdrawn_at = t1 and not (x.proof ? 'agreement')
            and x.proof = _r1_single_consent_tests.nine(t0)
                          || jsonb_build_object('decision', 'superseded', 'superseded_at', t1)
       from screening_v2.interview_round_consents x where x.id = k));
  perform _r1_single_consent_tests.assert('S4 the manage page reads consent_current true after it',
    (screening_v2.r1_meet_public_manage_read(dg, 3600, 3, t1) -> 'consent_current') = 'true'::jsonb);
end;
$$;

-- =============================================================================================
-- S5. Nothing that existed is changed.
-- =============================================================================================
do $$
declare
  n integer;
begin
  perform _r1_single_consent_tests.assert('S5 every consent row that existed before this file is byte for byte unchanged',
    not exists (select 1 from _r1_single_consent_tests.before_rows b
                 left join screening_v2.interview_round_consents x on x.id = b.id
                 where x.id is null or md5(x::text) <> b.row_md5));
  perform _r1_single_consent_tests.assert('S5 the five-box rows of S1 are byte for byte unchanged',
    (select count(*) = 2 from _r1_single_consent_tests.five_box_rows)
    and not exists (select 1 from _r1_single_consent_tests.five_box_rows b
                     left join screening_v2.interview_round_consents x on x.id = b.id
                     where x.id is null or md5(x::text) <> b.row_md5));
  select count(*) into n from _r1_single_consent_tests.passed;
  raise notice 'R1 SINGLE CONSENT: % assertions passed', n;
end;
$$;

rollback;
