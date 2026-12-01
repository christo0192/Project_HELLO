-- 0150 — New communication instruction and 1–4 rubric, for every role (owner
-- decision 2026-12-01, after the phone-scorer audit of 167 scored calls).
--
-- WHY: since 0093 the communication level 2 ("Average") read "Communication is
-- adequately clear and responsive", so clear, competent speakers parked at 2,
-- and with communication at 50–70% of the weight that 2 decided the outcome.
-- Level 1 ("prevents a reliable evaluation") doubled as "no evidence", so calls
-- with no real speech were scored 1–2 instead of insufficient. The new text, in
-- the owner's words: a clear, competent speaker with decent English gets 3 or
-- above; genuinely poor grammar can go to 2 or 1; the amount of speech and
-- speech-to-text noise do not count; communication is scored only when the
-- candidate gave substantive answers to at least three screening questions (a
-- lone sentence, refusal or "not interested" withdrawal is insufficient
-- evidence, owner decision after evaluation round 1). Applies to every role (communication-specific, not
-- role-specific). The level labels (Poor / Average / Good / Excellent) are NOT
-- changed: they live in code (SCORE_LABELS) and are out of scope.
--
-- NEW CALLS ONLY. Exactly like 0093, `role_scorecard_version_metrics` rows are
-- immutable (0088 trigger) and every assessment keeps the snapshot it was scored
-- with. This migration does what a recruiter edit does: for every role whose
-- ACTIVE version contains `communication` with any other instruction or rubric,
-- it INSERTS a new version (version = max+1) that copies every metric unchanged
-- except communication's instruction and rubric, and repoints
-- `roles.active_scorecard_version_id`. Old versions and every existing
-- assessment stay byte-identical; nothing already scored is rescored, so the
-- dashboard does not change for scored calls.
--
-- The mutable metric LIBRARY row is rewritten in place and bumps `version`
-- (0093's convention). New roles (0089 trigger) and recruiter scorecard saves
-- (PUT /roles/:roleId/scorecard copies the library rubric) pick it up.
--
-- ROLLBACK (forward only; applied migrations are immutable): repoint each role
-- to the version that preceded its `|communication-rubric-2026-12-01` version
-- (`update screening_v2.roles set active_scorecard_version_id = <previous id>`;
-- the pointer trigger only checks the version belongs to the role) and restore
-- the library row's text. Assessments scored meanwhile keep their own snapshot.
--
-- Idempotent: the library update only fires while the text differs, each role
-- gets at most one marker version (configuration_hash), metrics are copied only
-- into an empty marker version, and the repoint only fires when needed.

do $$
declare
  v_instruction constant text :=
    'Assess how clearly and professionally the candidate communicates in the recorded conversation: '
    || 'clarity, grammar and fluency, staying on the question, structure, and professional manner. '
    || 'Do not penalise accent. The amount of speech does not count: a short, direct answer to a closed '
    || 'question is a good answer, and length earns nothing. The text is machine speech-to-text: mis-heard '
    || 'or misspelt words, odd fragments, fillers, "hello?" line checks, requests to repeat, and repetition '
    || 'or cut-offs caused by the interviewer or the line are not the candidate''s communication faults. '
    || 'Count poor grammar only as a pattern across several answers, never from one garbled phrase. '
    || 'Score communication only when the candidate gave substantive answers to at least three screening '
    || 'questions; brief answers count. A single sentence, a refusal to take part, a withdrawal such as '
    || '"not interested", a callback request, a dropped line or greetings alone are insufficient evidence, '
    || 'never a score.';
  v_rubric constant jsonb := jsonb_build_object(
    '1', 'Very poor grammar or broken sentences throughout; the candidate is hard to follow.',
    '2', 'Understandable, but with frequent grammar errors, or answers that are often unclear, rambling or off the question.',
    '3', 'Speaks clearly in decent English; answers are on the question and easy to follow. Minor slips are fine.',
    '4', 'Very clear, well organised and articulate throughout; explains with specifics.');
  v_marker constant text := '|communication-rubric-2026-12-01';
begin
  -- ── 1. Metric library (mutable, versioned) ─────────────────────────────────
  update screening_v2.scorecard_metric_library
     set default_instruction = v_instruction,
         rubric = v_rubric,
         version = version + 1,
         updated_at = now()
   where key = 'communication'
     and (default_instruction is distinct from v_instruction or rubric is distinct from v_rubric);

  -- ── 2. One new immutable version per role whose ACTIVE version carries a
  --       different communication text (same shape as 0093) ─────────────────
  insert into screening_v2.role_scorecard_versions(role_id, version, configuration_hash)
  select r.id,
         (select max(v2.version) from screening_v2.role_scorecard_versions v2 where v2.role_id = r.id) + 1,
         encode(extensions.digest(r.id::text || v_marker, 'sha256'), 'hex')
  from screening_v2.roles r
  join screening_v2.role_scorecard_versions v on v.id = r.active_scorecard_version_id
  where exists (
    select 1 from screening_v2.role_scorecard_version_metrics m
    where m.scorecard_version_id = v.id
      and m.metric_key = 'communication'
      and (m.instruction is distinct from v_instruction or m.rubric is distinct from v_rubric)
  )
  and not exists (
    select 1 from screening_v2.role_scorecard_versions nv
    where nv.role_id = r.id
      and nv.configuration_hash = encode(extensions.digest(r.id::text || v_marker, 'sha256'), 'hex')
  );

  -- ── 3. Copy EVERY metric of the still-active version in ONE statement (the
  --       exact-10,000-bps trigger validates the set); only communication's
  --       instruction and rubric change ───────────────────────────────────────
  insert into screening_v2.role_scorecard_version_metrics
    (scorecard_version_id, library_metric_id, metric_key, name, instruction, rubric, weight_bps, display_order)
  select nv.id, m.library_metric_id, m.metric_key, m.name,
         case when m.metric_key = 'communication' then v_instruction else m.instruction end,
         case when m.metric_key = 'communication' then v_rubric else m.rubric end,
         m.weight_bps, m.display_order
  from screening_v2.role_scorecard_versions nv
  join screening_v2.roles r on r.id = nv.role_id
  join screening_v2.role_scorecard_version_metrics m on m.scorecard_version_id = r.active_scorecard_version_id
  where nv.configuration_hash = encode(extensions.digest(r.id::text || v_marker, 'sha256'), 'hex')
    and not exists (
      select 1 from screening_v2.role_scorecard_version_metrics existing
      where existing.scorecard_version_id = nv.id
    );

  -- ── 4. Repoint each role to its new version. Only while that version is the
  --       role's newest: a re-apply never undoes a later recruiter save ──────
  update screening_v2.roles r
     set active_scorecard_version_id = nv.id
    from screening_v2.role_scorecard_versions nv
   where nv.role_id = r.id
     and nv.configuration_hash = encode(extensions.digest(r.id::text || v_marker, 'sha256'), 'hex')
     and nv.version = (select max(v3.version) from screening_v2.role_scorecard_versions v3 where v3.role_id = r.id)
     and r.active_scorecard_version_id is distinct from nv.id;
end $$;
