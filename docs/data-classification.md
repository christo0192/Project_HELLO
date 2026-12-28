# GOV-01: Column-by-Column Data Classification

**Status:** Local implementation document (GOV-01 enabler)
**Evidence date:** 2026-07-30
**Schema:** `screening_v2` (all columns from migrations 0001–0007)

## Classification levels

| Level | Label | Description |
|-------|-------|-------------|
| 1 | Public | Non-sensitive metadata; safe to log, export, display without restriction |
| 2 | Internal | Operational data; safe within authenticated sessions; no PII |
| 3 | Confidential PII | Personal data that identifies or can identify an individual candidate |
| 4 | Confidential Special | Special category data (health, biometrics, criminal history, etc.) — N/A |
| 5 | Secret | Credentials, tokens, keys, digests that grant access |
| PENDING | Legal review required | Retention/erasure/portability obligations not yet determined |

> **Owner direction (D-009, 2026-07-30):** Retain by default indefinitely; offload to object storage near free cap. NOT Legal-approved. Legal DPDP storage-limitation/lawful-basis document is in preparation and gates go-live. Valid erasure requests MUST still delete via GOV-04/GOV-05. All `PENDING` retention classifications below remain pending until Legal document is completed. See `docs/decisions/fnd-08-owner-approval.md`.

## Column classification

### `screening_v2.roles`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `title` | Internal | Job title; not PII |
| `jd` | Internal | Job description text; may contain org-specific info but no candidate PII |
| `required_skills` | Internal | JSON array of skill names |
| `screening_template` | Internal | JSON array of question/weight/follow_up_hint objects |
| `is_active` | Public | Boolean flag |
| `created_at` | Public | Timestamp |
| `updated_at` | Public | Timestamp |
| `owner_id` | Public | UUID auth.users reference (opaque, no PII) |

### `screening_v2.resumes`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `file_path` | Internal | May reveal local filesystem paths; redact in manifest output |
| `file_name` | Internal | Original filename; may contain candidate name |
| `mime_type` | Public | Content type string |
| `text_extracted` | **Confidential PII** | Full resume text — may contain name, email, phone, education, work history |
| `parsed` | **Confidential PII** | Structured parsed data; may contain PII |
| `created_at` | Public | Timestamp |
| `updated_at` | Public | Timestamp |

**Retention decision:** PENDING — legal review required for GDPR right-to-erasure and data-minimization obligations. Owner direction (D-009): retain indefinitely; NOT Legal-approved.

> **Owner direction (D-009, 2026-07-30):** Retain by default indefinitely; offload to object storage near free cap. NOT Legal-approved. Legal DPDP storage-limitation document gates go-live. Valid erasure requests MUST still delete via GOV-04/GOV-05. See `docs/decisions/fnd-08-owner-approval.md`.

### `screening_v2.candidates`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `role_id` | Public | FK to roles (opaque UUID) |
| `resume_id` | Public | FK to resumes (opaque UUID) |
| `name` | **Confidential PII** | Candidate full name |
| `email` | **Confidential PII** | Email address; direct identifier |
| `phone_raw` | **Confidential PII** | Raw phone number |
| `phone_e164` | **Confidential PII** | Normalized E.164 phone |
| `phone_valid` | Internal | Boolean validation flag |
| `skills` | Internal | JSON array of skill names |
| `experience_years` | Internal | Numeric years |
| `parsed` | **Confidential PII** | Structured parsed data from resume |
| `status` | Internal | Lifecycle status string |
| `consent_source` | Internal | Origin string (e.g. "job_application") |
| `consent_at` | Public | Timestamp of consent |
| `ats_external_id` | Internal | ATS reference ID (deferred Ashby integration) |
| `ats_source` | Internal | ATS source string |
| `created_at` | Public | Timestamp |
| `updated_at` | Public | Timestamp |
| `owner_id` | Public | UUID auth.users reference |

**Retention decision:** PENDING — GDPR right-to-erasure, data portability, and storage limitation obligations not yet legally determined. Current synthetic-only posture means no real candidate data is at risk.

### `screening_v2.call_sessions`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `candidate_id` | Public | FK to candidates (opaque UUID) |
| `role_id` | Public | FK to roles (opaque UUID) |
| `mode` | Public | "browser", "live", or "simulation" |
| `provider` | Public | Provider string |
| `external_call_id` | Internal | External telephony provider call ID |
| `status` | Internal | Lifecycle status |
| `recording_url` | Internal | URL to recording; may contain signed URLs — handle with care |
| `recording_object_key` | Internal | Storage object key |
| `current_question_index` | Public | Zero-based question index |
| `started_at` | Public | Timestamp |
| `ended_at` | Public | Timestamp |
| `duration_sec` | Public | Integer seconds |
| `waiting_at` | Public | Timestamp |
| `terminal_reason` | Internal | Terminal state reason code |
| `owner_id` | Public | UUID auth.users reference |
| `updated_at` | Public | Timestamp |
| `provenance` | Internal | Model provenance JSON (LLM-06) |
| `interview_round_id` | Internal | Opaque R1 interview-round reference; only populated for R1 browser sessions |

### `screening_v2.transcript_turns`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `session_id` | Public | FK to call_sessions |
| `turn_index` | Public | Integer |
| `speaker` | Public | "bot" or "candidate" |
| `text` | **Confidential PII** | Turn text — candidate speech may contain PII |
| `created_at` | Public | Timestamp |
| `phase` | Internal | R1 conversation phase label |
| `interrupted` | Internal | Whether the turn was interrupted |
| `turn_ended_at_ms` | Internal | R1 only (0136). Epoch ms the turn ended: a timing fact, no candidate speech |
| `ai_voice` | Internal | R1 only (0136). `interviewer` or `learner`: which AI voice spoke a bot row |
| `ai_played_ms` | Internal | R1 only (0136). Milliseconds of audio played for a bot row |

### R1 interview-round tables

| Column(s) | Classification | Notes |
|--------|---------------|-------|
| `interview_rounds.id`, `candidate_id`, `role_id`, `kind`, `status`, attempt counters, timestamps, `created_by`, `version` | Internal | R1 lifecycle and opaque references |
| `interview_rounds.link_token_digest` | **Secret** | One-time-link digest; never returned to browser roles or logs |
| `interview_rounds.candidate_status_at_send`, `recommendation`, `overall`, `assessment_id`, status-effect timestamps | Internal | Hiring workflow and scoring metadata |
| `interview_rounds.status_write`, `status_write_assessment_id`, `status_write_audit`, `pending_reject_cancelled_at`, `pending_reject_cancelled_by` | Internal | R1 status-effect outcome, the version/threshold metadata a pending reject was opened with, and the audited HR cancellation of a pending reject (0122) |
| `interview_round_attempts.session_id`, `round_id`, attempt/persona/version/variant, `counted`, `outcome`, timestamps | Internal | R1 attempt administration metadata |
| `interview_round_attempts.content_sha` | Internal | Versioned R1 content-integrity digest |
| `interview_round_attempts.nonce_digest` | **Secret** | Reconnect nonce digest; never browser-readable |
| `interview_round_consent_templates` fields | Internal | Legal consent-copy versioning; immutable R1-only templates |
| `interview_round_consents.round_id`, `template_id`, consent timestamps | Internal | Consent lifecycle metadata |
| `interview_round_consents.consents`, `proof` | **Confidential PII** | Candidate consent declaration and proof may identify the candidate/device |
| `r1_settings` and `r1_budget_month` fields | Internal | R1 operating capacity, scoring thresholds and aggregate cost controls |

**Retention decision:** PENDING — legal review required. Transcript data may be subject to different retention periods than candidate profile data.

### `screening_v2.assessments`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `session_id` | Public | FK to call_sessions |
| `candidate_id` | Public | FK to candidates |
| `english` | Internal | JSON scorecard — language assessment |
| `tone` | Internal | JSON scorecard — tone assessment |
| `communication` | Internal | JSON scorecard — optional communication dimension |
| `motivation` | Internal | JSON scorecard — optional motivation dimension |
| `role_fit` | Internal | JSON scorecard — role fit assessment |
| `resume_conflicts` | Internal | JSON scorecard — optional resume conflicts |
| `overall_score` | Internal | Numeric 0–100 |
| `recommendation` | Internal | "advance", "hold", or "reject" (shown as Select, Borderline, Reject) |
| `summary` | **Confidential PII** | May contain references to PII or candidate-specific details |
| `raw` | **Confidential PII** | Raw assessment output; may contain transcript excerpts |
| `provenance` | Internal | Model provenance JSON |
| `created_at` | Public | Timestamp |
| `updated_at` | Public | Timestamp |

**Retention decision:** PENDING — assessment data may have separate retention requirements under applicable employment law.

### `screening_v2.consent_records`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `candidate_id` | Public | FK to candidates |
| `source` | Internal | Consent source string |
| `version` | Public | GOV-03: Semver consent template version |
| `consents` | Internal | GOV-03: Array of consent_type enums granted/declined |
| `status` | Internal | GOV-09: granted, declined, or withdrawn |
| `proof` | **Confidential PII** | GOV-03: May contain evidence of consent with PII |
| `expires_at` | Public | GOV-03: Optional consent expiry |
| `classification_level` | Public | GOV-01: Data classification of this record (default 3) |
| `ip_address` | Internal | IP address of consent submission |
| `user_agent` | Internal | User agent of consent submission |
| `created_at` | Public | Timestamp |
| `updated_at` | Public | Timestamp |

### `screening_v2.consent_templates`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `version` | Public | GOV-03: Template version string |
| `locale` | Public | Locale string (e.g. en-IN) |
| `title` | Internal | Privacy notice title |
| `body_md` | Internal | GOV-08: Markdown body — NOT Legal-approved placeholder |
| `required_consents` | Internal | Array of consent types required by this template version |
| `is_active` | Public | Whether this template is currently active |
| `created_at` | Public | Timestamp |
| `updated_at` | Public | Timestamp |

### `screening_v2.call_queue`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `candidate_id` | Public | FK to candidates |
| `role_id` | Public | FK to roles |
| `status` | Internal | Queue status string |
| `attempts` | Public | Integer |
| `next_attempt_at` | Public | Timestamp |
| `created_at` | Public | Timestamp |

### `screening_v2.sms_follow_ups`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `candidate_id` | Public | FK to candidates |
| `template_id` | Internal | Template reference ID |
| `body` | **Confidential PII** | SMS message body; may contain candidate name/details |
| `status` | Internal | Status string |
| `created_at` | Public | Timestamp |

### `screening_v2.ats_sync_log`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `candidate_id` | Public | FK to candidates |
| `provider` | Internal | ATS provider name |
| `payload` | Internal | Sync payload; may contain candidate info |
| `status` | Internal | Status string |
| `created_at` | Public | Timestamp |

### `screening_v2.recruiter_memberships`

| Column | Classification | Notes |
|--------|---------------|-------|
| `user_id` | Public | UUID auth.users reference |
| `role` | Internal | "admin", "interviewer", or "viewer" |
| `active` | Internal | Boolean |
| `created_at` | Public | Timestamp |
| `updated_at` | Public | Timestamp |

### `screening_v2.candidate_invites`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `candidate_id` | Public | FK to candidates |
| `session_id` | Public | FK to call_sessions |
| `token_digest` | **Secret** | SHA-256 hex digest; secret token equivalent |
| `expires_at` | Public | Timestamp |
| `revoked_at` | Public | Nullable timestamp |
| `consumed_at` | Public | Nullable timestamp |
| `created_by` | Public | UUID of creator |
| `created_at` | Public | Timestamp |
| `updated_at` | Public | Timestamp |

### `screening_v2.candidate_access_grants`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `candidate_id` | Public | FK to candidates |
| `session_id` | Public | FK to call_sessions |
| `room_name` | Internal | Room name string |
| `token_digest` | **Secret** | SHA-256 hex digest; secret token equivalent |
| `grant_type` | Internal | "view" or "screening" |
| `expires_at` | Public | Timestamp |
| `revoked_at` | Public | Nullable timestamp |
| `consumed_at` | Public | Nullable timestamp |
| `created_at` | Public | Timestamp |

### `screening_v2.audit_events`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` | Public | UUID primary key |
| `actor_id` | Public | Opaque UUID reference |
| `actor_type` | Internal | "recruiter", "system", "candidate", or "api_key" |
| `action` | Internal | Audit action string |
| `target_type` | Internal | Target entity type |
| `target_id` | Internal | Opaque reference ID |
| `result` | Internal | "success", "failure", or "pending" |
| `correlation_id` | Public | UUID for correlation |
| `metadata` | Internal | Bounded JSONB; by policy contains no PII |
| `created_at` | Public | Timestamp |

## Planned R1 schema classification

The following is the approved R1 design classification, not a claim that these
migrations exist. It is to be implemented by the R1 migration PRs described in
`docs/design/r1/R1-PLAN-final.md` §8.1. The existing summary below continues
to describe implemented schema only.

### `screening_v2.interview_rounds` (planned)

| Column | Classification | Notes |
|--------|---------------|-------|
| `id`, `candidate_id`, `role_id`, `assessment_id`, `created_by` | Public | Opaque UUID identifiers and FK references |
| `kind`, `status`, `attempts_allowed`, `attempts_counted`, `starts_used`, `candidate_status_at_send`, `recommendation`, `overall`, `version` | Internal | R1 lifecycle, scoring, and configuration state |
| `link_token_digest` | **Secret** | One-time link-token digest; never return or log it |
| `expires_at`, `status_written_at`, `pending_reject_until`, `created_at`, `updated_at` | Public | Lifecycle timestamps |

### `screening_v2.interview_round_attempts` (planned)

| Column | Classification | Notes |
|--------|---------------|-------|
| `session_id`, `round_id`, `attempt_number`, `counted`, `created_at`, `updated_at` | Public | Opaque references, attempt sequence, and timestamps |
| `persona_id`, `persona_version`, `persona_variant`, `content_sha`, `outcome` | Internal | Controlled role-play content and result metadata |
| `nonce_digest` | **Secret** | Rejoin nonce digest; token-equivalent and never returned or logged |

### `screening_v2.interview_round_consent_templates` and `screening_v2.interview_round_consents` (planned)

| Column | Classification | Notes |
|--------|---------------|-------|
| Template identifiers, `version`, `locale`, `created_at`, `updated_at` | Public | Template identity and timestamps |
| Template body, required purposes, consent status, `withdrawn_at` | Internal | Consent policy and lifecycle data |
| Round/candidate/attempt references, consent proof, IP address, user agent | **Confidential PII** | Candidate-linked consent evidence and technical identifiers |

### `screening_v2.r1_settings` and `screening_v2.r1_budget_month` (planned)

| Column | Classification | Notes |
|--------|---------------|-------|
| `id`, `enabled`, `paused`, `auto_status_enabled`, caps, pause line, thresholds, dashboard reading, month, timestamps | Internal | Operational and decision-policy settings; audit all changes |
| Budget holds, reserved/actual minutes, provider and reconciliation measurements | Internal | R1 capacity and cost controls; no credential values |
| `r1_settings.max_concurrent_sessions` (0131) | Internal | Non-PII operating config: the most live R1 interviews admitted at once (integer 1 to 15, default 1), capped by the browser worker pool on the self-hosted target and ignored on Cloud. Admin-only; each change is recorded with its new value in the settings route's audit row (the 0115 trigger does not carry it). The `browser_worker_pool_size` the settings GET returns is a count derived from `voice_worker_leases` at read time, not stored |

### Additions to existing tables (planned)

| Table / columns | Classification | Notes |
|-----------------|---------------|-------|
| `roles.interview_kind` | Internal | Selects an interview type such as `sales_r1` |
| `call_sessions.interview_round_id` | Public | Opaque R1 round FK |
| `transcript_turns.phase`, `transcript_turns.interrupted` | Internal | R1 phase/evidence administration metadata |
| `recruiter_notes.round_id`, `recruiter_notes.session_id` | Public | 0137. Opaque ids: the round and attempt a note is about. No foreign key (see the migration) |
| `recruiter_notes.media_ms` | Internal | 0137. Milliseconds into the attempt's recording: a position, no candidate speech |

### R1 scorer output (0122)

| Data | Classification | Notes |
|------|---------------|-------|
| `assessments` rows for an R1 session (`metric_results`, `raw.r1`, rationale text, evidence quotes) | **Confidential PII** | Candidate speech excerpts and scoring text, like every assessment; retained under the same policy as phone assessments |
| `raw.r1.administration_quality`, `raw.r1.gate`, `raw.r1.agreement`, `raw.r1.versions` | Internal | Counts, stable failure codes and version identifiers only; no candidate text |
| `r1_admin_log.payload` for `session_facts` and the other worker events | Internal | Structured numbers and identifiers produced by the worker; never candidate speech |
| `audit_events.metadata` written by the R1 scorer (versions, thresholds, prior/new status, gate codes) | Internal | Bounded to 2 KB; no transcript, name or score text |
| `r1_settings.override_window_reset_at` | Internal | When auto-status was last switched back on; bounds the override monitor's window (0122) |

### `screening_v2.r1_usage_ledger` and `screening_v2.r1_admin_log` (planned)

| Column group | Classification | Notes |
|--------------|---------------|-------|
| IDs, round/attempt/session references, timestamps, minute and cost measurements | Internal | R1 operational accounting and administration metadata |
| Phase, scheduled move, delivery/slip, reveal and close-control data | Internal | Deterministic role-play audit data; not scoring text |
| Candidate-linked administration evidence or free-text exception detail | **Confidential PII** | Restrict to R1 HR/operations access and minimize content |

### `screening_v2.interview_round_recordings` and `screening_v2.r1_recording_purge` (0127)

Both tables are service-role-only (RLS on, no policies). A row describes one
attempt's recording; the media itself lives in the private Cloudflare R2 bucket
`ik-r1-recordings`.

| Column | Classification | Notes |
|--------|---------------|-------|
| `upload_id` | **Secret** | R2 multipart upload id, a bearer handle for the in-progress upload. Never returned by any route, never logged, never placed in an audit row; nulled when the upload completes or the recording is erased |
| `session_id` (PK), `round_id`, `requested_mode`, `status`, `layout`, `has_video`, `parts_issued`, `urls_issued`, `finalize_attempts`, `created_at`, `updated_at`, `finalize_requested_at`, `finalized_at` | Internal | Attempt identity, lifecycle state machine and upload counters; no access credential is stored |
| `bucket`, `prefix`, `video_key`, `audio_key` | Internal | Opaque object location (`r1/<round_id>/<session_id>/...`, UUIDs only, derived server-side and never from worker input); never returned to a client |
| `video_sha256`, `video_etag`, `video_bytes`, `video_content_type`, `audio_sha256`, `audio_etag`, `audio_bytes` | Internal | Server-computed integrity and media-description metadata |
| `started_at_ms`, `duration_ms`, `width`, `height`, `fps`, `frames_encoded`, `frames_dropped`, `degraded_at_ms`, `reported_stream_bytes`, `reported_parts`, `degraded_reason`, `failure_reason` | Internal | Display-only worker report (an out-of-window value is stored as NULL) and stable failure/degradation codes |
| `camera_off_ms` | Internal | Candidate behavioural metadata (how long the camera was unavailable); staff-only, never exposed outside the staff roles |
| `delete_after`, `delete_requested_at`, `delete_reason`, `deleted_at` | Internal | Retention (fixed per row when the recording is prepared, at most 90 days), erasure request and tombstone metadata |
| `r1_recording_purge` (`bucket`, `prefix`, `upload_id`, `reason`, `attempts`, `last_error_code`, `queued_at`, `done_at`) | Internal (`upload_id` is Secret) | Durable erase outbox filled whenever a recording row is deleted, including by an FK cascade; drained by the `r1.sweep` job |
| `r1_settings.recording_mode` | Internal | `off` / `audio` / `av`: the operational switch for recording (default `off`) |
| Recording object content (candidate camera, audio of both sides, transcript-linked playback) | **Confidential PII** | Staff-viewable R1 A/V (admins and viewers: any candidate; interviewers: their own candidates); 90-day retention, erased on consent withdrawal and on DSAR. The candidate notice and the recording go-live remain subject to the Legal gates recorded in migration 0123 |

Presigned upload and playback URLs are transient, **Secret**-class bearer URLs.
They are generated on demand and are never persisted, logged or placed in an audit
row; playback responses are `Cache-Control: no-store`. The R2 access key id and
secret access key (`R1_RECORDING_S3_*`) are **Secret** credentials held only by
`project-hello-api`: the R1 worker receives presigned URLs and never holds one.

### Ashby phone-parsing intake (0130, ADR-0018)

Columns added by `0130_ashby_phone_parsing_intake.sql`. Every one is an operational code,
counter, timestamp or opaque id: none holds a name, email or number.

| Table / column | Classification | Notes |
|----------------|---------------|-------|
| `ashby_application_links.intake_type` | Internal | `resume_parsing` (default), `phone_parsing`, or `r1_public_booking` (M035: imported on the spot by the public R1 booking page; never resume-ingested, profiled or phone-screened); how the application is screened |
| `ashby_application_links.profile_checked_at` | Public | Timestamp of the last profile-sweep claim or recorded outcome |
| `ashby_application_links.profile_attempts` | Internal | Count of profile-sweep claims (bounded) |
| `ashby_application_links.profile_outcome` | Internal | Last profile-step outcome, from a closed CHECK vocabulary of codes |
| `ashby_application_links.identity_mismatch_attempt_id` | Public | Opaque UUID of the call attempt that recorded the first confirmed identity mismatch on an unverified Ashby number; no foreign key |
| `candidates.ashby_phone_applied_at` | Public | Timestamp marker that an Ashby number was applied; never cleared, and holds no number |

**Contact data from Ashby.** `candidates.name`, `email`, `phone_raw` and `phone_e164` may
now originate from the Ashby candidate record (`candidate.info`) as well as from the parsed
resume or HR verification. They keep the same **Confidential PII** classification and
retention as resume-derived contact data. The profile step only fills a NULL name or email
and applies an Ashby number at most once; it writes no audit row, and no log line, job
payload, error or RPC answer carries the values. A DSAR delete terminates the candidate's
live Ashby links (`terminal_state = 'deleted'`, `terminal_reason = 'subject_erasure'`), so
the data is not re-collected by a later import or sweep, and a pending correction,
restriction or erasure request holds every profile write.

### Ashby pipeline progress (0138, M031)

Five tables added by `0138_ashby_pipeline_progress.sql` for the business-impact page. All
five are service-role only (RLS on, no policy, no browser grant). They hold opaque Ashby
ids, stage titles, Ashby's own archive-reason catalogue, closed codes, booleans, counts and
timestamps. None holds a name, email, phone, resume, offer amount, custom field, hiring-team
member, Ashby staff id (`actorId`) or text typed about a candidate. Progress and intervals
follow their `ashby_application_links` row on delete (`ON DELETE CASCADE`). A DSAR erasure
terminates the link rather than deleting it, and these rows carry nothing personal to erase.
From 0140 the erasure also lists every link of the person in `ashby_erased_application_links`,
and the business-impact read model leaves those applications out.

#### `screening_v2.ashby_stage_catalog`

| Column | Classification | Notes |
|--------|---------------|-------|
| `stage_id` (PK), `interview_plan_id`, `stage_group_id` | Internal | Opaque Ashby stage, plan and stage-group ids (tenant configuration) |
| `provider` | Public | Always `ashby` |
| `title` | Internal | The stage's display title in Ashby (e.g. "R1"), sanitized and bounded at 120 characters; tenant configuration, not candidate data |
| `stage_type` | Internal | Ashby's stage type as sent (`Active`, `Offer`, ...); open vocabulary, checked for shape |
| `order_in_plan` | Public | Zero-indexed position in the interview plan |
| `milestone` | Internal | What the impact page counts the stage as: `christy`, `r1`..`r5`, `reference`, `offer`, `hired`, `archived`, `other`, or NULL (not labelled) |
| `milestone_source` | Internal | `admin` or `default`: the kind of setter, never a person. The admin who set a label is recorded in the audit row |
| `milestone_set_at`, `first_seen_at`, `last_seen_at`, `updated_at` | Public | Timestamps |
| `not_in_plan_since` | Public | Timestamp: set when a read of the stage's plan no longer lists it (Ashby removed it), cleared if it comes back; the row and its label are kept for history |
| `source` | Internal | `plan` (read from the job's interview plan) or `history` (known only from a history row) |

#### `screening_v2.ashby_application_progress`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` (PK), `application_link_id` (FK, unique) | Public | Opaque UUIDs; one row per imported application |
| `status` | Internal | Ashby application status: `Active`, `Hired`, `Archived` or `Lead` |
| `current_stage_id`, `current_job_id`, `archive_reason_id` | Internal | Opaque Ashby ids |
| `archive_reason_type` | Internal | Ashby `reasonType` as sent (`RejectedByCandidate`, `RejectedByOrg`, `Other`); an archive may carry none |
| `current_stage_entered_at`, `archived_at`, `ashby_updated_at`, `last_checked_at`, `next_check_at`, `leased_until`, `created_at`, `updated_at` | Public | Timestamps; `next_check_at` is the progress worker's claim order, `leased_until` the end of the lease of the pass that reads the row (0263) |
| `check_error_code` | Internal | Last read failure as a sanitized code (e.g. `missing_endpoint_permission`) |
| `attempts` | Internal | Read attempt counter |

#### `screening_v2.ashby_application_stage_intervals`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` (PK), `application_link_id` (FK) | Public | Opaque UUIDs |
| `history_id` (unique), `stage_id` | Internal | Opaque Ashby history-row and stage ids |
| `stage_title_seen` | Internal | The stage's title as the history row gave it, bounded at 120 characters; tenant configuration |
| `entered_at`, `left_at`, `first_seen_at`, `last_seen_at`, `gone_at` | Public | Timestamps; `gone_at` marks a history row Ashby stopped returning (edited history), never deleted |
| `stage_number` | Public | Ashby's position of the row in the application's history |
| `moved_by_person` | Internal | true, false or NULL (unknown): whether a person made the move. The Ashby actor id is never stored |

#### `screening_v2.ashby_archive_reasons`

| Column | Classification | Notes |
|--------|---------------|-------|
| `reason_id` (PK) | Internal | Opaque Ashby archive-reason id |
| `text` | Internal | The reason's text in Ashby's own catalogue (e.g. "Not a fit"), bounded at 200 characters; organisation-wide configuration, never text typed about one candidate |
| `reason_type` | Internal | Ashby `reasonType` |
| `is_archived` | Public | Whether Ashby has archived the reason itself |
| `first_seen_at`, `last_seen_at` | Public | Timestamps |

#### `screening_v2.ashby_progress_runs`

| Column | Classification | Notes |
|--------|---------------|-------|
| `id` (PK) | Public | Opaque UUID |
| `started_at`, `finished_at` | Public | Timestamps |
| `checked`, `changed` | Public | Counts |
| `errors_by_code` | Internal | Failures counted by sanitized code, bounded at 2 KB; no ids. The worker (0139) also keeps two counts here that are not failures: `deferred` (rows handed back unread) and `scanner_paused` (passes skipped for the resume scanner) |
| `mode` | Internal | `sweep` or `backfill` |

#### Written by the progress worker (0139, M031 S3)

`0139_ashby_progress_worker.sql` adds no table and no column: its six service-role functions fill
the five tables above (`docs/runbooks/ashby-progress-worker.md`). What they store is what the
classification above already covers, copied by name off `application.info` and
`application.listHistory`: a history row's actor is kept only as `moved_by_person`, and an archive
reason only as Ashby's catalogue entry. One rule, `ashby_progress_covered_links()`, decides which
links are read: a link a data-subject erasure ended, a link that was already ended when its
candidate was erased (ended, with no candidate left), and a link whose candidate has a restriction
or erasure request are never read. The one row written elsewhere is the backfill's
`audit_events` row (`resource_update`, target `ashby_progress/backfill`): the admin as actor and
counts only.

### Business impact read model (0140, M031)

`0140_ashby_business_impact.sql` adds two tables, one view and six functions for the
business-impact page (`/impact`, API `GET /api/impact/summary` and `/candidates`). All are
service-role only (RLS on, no policy, no browser grant; the view is `security_invoker`).
Nothing personal is stored.

Erased subjects and candidates with a pending, in-progress or fulfilled restriction or
erasure request are left out of every figure and list. An erased subject's application is
recognised by one of three marks:
- the erasure list (`ashby_erased_application_links`, below). A DSAR delete lists every link
  of the person, live or already terminal, before it deletes the candidate. After the delete
  nothing else marks a link that was already terminal: the request row goes with the
  candidate, `candidate_id` becomes NULL, and the link keeps its own `terminal_reason`;
- a link the erasure terminated (`terminal_reason = 'subject_erasure'`);
- while the candidate row still exists, the request itself.

An erasure fulfilled before 0140, of a link that was already terminal, left none of these
marks and cannot be recognised. The 0139 progress worker does not read the erasure list, but
it never reads such an application from Ashby again: besides the last two marks it skips every
link already ended with no candidate left, which is what an erasure leaves on a link that was
already terminal, before 0140 too.

#### `screening_v2.ashby_impact_exclusions`

| Column | Classification | Notes |
|--------|---------------|-------|
| `job_mapping_id` (PK, FK `ashby_job_mappings` ON DELETE CASCADE) | Public | Opaque UUID of the mapping the switch is for |
| `excluded` | Internal | true = left out of the page (staff or test applications), false = counted even if archived, NULL = the default (archived = left out) |
| `created_at`, `updated_at` | Public | Timestamps. Who set the switch is in its `audit_events` row (`config_changed`), never here |

#### `screening_v2.ashby_erased_application_links`

| Column | Classification | Notes |
|--------|---------------|-------|
| `application_link_id` (PK, FK `ashby_application_links` ON DELETE CASCADE) | Public | Opaque UUID of an Ashby application link of a person a DSAR delete erased. Written only by `mark_ashby_application_links_erased`, which `lib/dsar.ts` calls before it deletes the candidate, and only while that person has a deletion request. No candidate id is kept |
| `created_at` | Public | When the erasure listed the link. Rows are never deleted; one goes only with its link |

#### `screening_v2.v_ashby_application_impact` (view, no storage)

One row per imported Ashby application: opaque link, mapping and candidate ids, the time it
came in and its IST cohort day, Christy's called, answered and connected flags and times on
that application, its own verdict code, provisional flag and score, and, from the 0138
tables, its Ashby status, stage ids and titles, milestones reached with their first times,
and Ashby's own archive-reason catalogue text and type. Internal. It carries no name, email,
phone, resume, offer amount, Ashby actor id or text typed about a candidate.

`impact_summary` answers aggregates only (counts, shares, days, stage titles, job labels).
`impact_candidates` is the one place a candidate's **name** and **role title** leave the
database (Confidential, from the existing candidate record), only for applications the
caller's scope can open (the candidate page's rule: an interviewer their own candidates, a
role that opens every candidate all; D-M031-5). Everything else is counted in `hidden` and
never sent. While an appeal blocks decision use, the candidate's verdict is suppressed everywhere:
no verdict or score on the row, and the application is left out of the verdict table and its
lists (the view reads `decision_use_blocked_at` as a flag, no other candidate column).

### Ashby pipeline progress written by the webhook nudge (0141, M031 S4)

`0141_ashby_progress_nudge.sql` adds no table and no column: one service-role function,
`nudge_ashby_application_progress`, marks an imported application's `ashby_application_progress`
row due now when a stage-change webhook arrives for it (creating the row, due now, if it has none).
It takes an opaque Ashby application id and a time, writes only `next_check_at` and ends the row's lease (and, for a new
row, the same timestamps the worker's claim writes), and answers a status code, never an id. It
uses the same coverage rule, `ashby_progress_covered_links()`, so a link an erasure ended, an ended
link with no candidate left, or a link whose candidate has a restriction or erasure request is
never nudged. No audit row: a webhook is not a person's action, and the nudge decides nothing.

### R1 Meet bookings (0142, M034)

`0142_r1_meet_bookings.sql` adds two tables, one column on `interview_rounds` and four columns on
`interview_round_consents` for R1 over Google Meet: HR schedules the interview in Ashby with Dex
as an interviewer, and Dex joins that Meet (D-M034-11). Both tables are service-role only (RLS
on, no policy, no browser grant, no anon or authenticated EXECUTE on any of the eleven RPCs). The
migration is dark: nothing writes these tables until S03, S05 and S06 ship behind
`R1_MEET_ENABLED` (default off).

What is stored is PII-minimal: opaque Ashby and Recall ids, slot times, the canonical Meet URL,
closed status and reason codes, counters, and the Ashby user id of the HR staff member who
scheduled the interview. Nothing stores a candidate or staff name, an email, a phone number, a
raw webhook body, header or signature, or a raw bridge ticket.

#### `screening_v2.r1_meet_bookings`

One row per Ashby interview event that has Dex as an interviewer.

| Column | Classification | Notes |
|--------|---------------|-------|
| `id`, `candidate_id`, `round_id`, `session_id` | Internal | Opaque UUIDs. `candidate_id` and `round_id` cascade on delete; `session_id` is set NULL when its call session is deleted |
| `ashby_interview_event_id` (unique), `ashby_schedule_id`, `ashby_application_id`, `ashby_interview_stage_id`, `ashby_interview_id` | Internal | Opaque Ashby ids, kept verbatim (UUID-shaped). They are needed to match the candidate through `ashby_application_links` and, in S09, to post Dex's feedback to Ashby |
| `ashby_scheduled_by_user_id` | **Confidential** | The Ashby user id of the HR staff member who scheduled the interview (`scheduledBy`). It identifies a staff member through Ashby, not the candidate. It is kept as evidence of the HR-attested consent, and is never a service user |
| `objective_profile`, `status`, `reason` | Internal | Closed codes: the profile (`r1_dex_sales`), the booking state (12 values) and why it is in that state (32 values) |
| `version`, `key_attempt`, `ticket_arms` | Internal | Counters: the Recall bot generation and the Idempotency-Key attempt (`r1-meet-<event>-v<version>-k<key_attempt>`), and how many bridge tickets were armed for this bot generation |
| `meet_url` | **Confidential** | The canonical `https://meet.google.com/xxx-xxxx-xxx` of the interview. It is a meeting access link: anyone holding it can ask to join. Never put it in a log line, an audit row or an answer to a browser role |
| `recall_bot_id` | Internal | Opaque Recall bot id. On its own it grants nothing; only the Recall API key (`RECALL_API_KEY`, a **Secret** held by the API) acts on the bot |
| `ticket_digest` | **Secret** | SHA-256 hex of the single-use bridge ticket. The raw ticket is never stored, and no RPC answer returns the digest |
| `start_at`, `end_at`, `ashby_updated_at`, `ticket_not_before`, `ticket_expires_at`, `ticket_claimed_at`, `created_at`, `updated_at` | Internal | Slot, ticket-window and lifecycle timestamps |

#### `screening_v2.r1_meet_receipts`

One row per accepted webhook delivery from Recall (keyed by the Svix `webhook-id`) or from the
Ashby interview-schedule webhook (keyed by the S01 `ashby-schedule:` key).

| Column | Classification | Notes |
|--------|---------------|-------|
| `id`, `booking_id` | Internal | Opaque UUIDs; `booking_id` is set NULL when its booking is deleted |
| `source`, `dedupe_key`, `event_type`, `outcome` | Internal | `recall` or `ashby`, the delivery id used for de-duplication, the webhook's event name and a closed outcome code |
| `received_at`, `processed_at` | Internal | Timestamps |

There is no body column and no metadata column. A receipt says only that a delivery arrived and
what became of it.

Since M034 S09 the table also holds one OUTBOUND outcome per (booking, assessment): whether Dex's
scorecard of that Meet interview was posted to Ashby (see "Ashby feedback (M034 S09)" below). Such
a row has source `ashby`, event type `scorecard_feedback`, `booking_id` set, and the key
`ashby-schedule:feedback:<booking id>:<assessment id>`: two internal UUIDs, no Ashby id. Its
outcome is `processed` (posted), `ignored` (not posted, by a guard) or `failed` (a permanent fault,
re-postable). Like every receipt it holds no body, no form value and no Ashby answer.

#### Columns added to existing tables

| Table / column | Classification | Notes |
|----------------|---------------|-------|
| `interview_rounds.channel` | Internal | `browser` (default, every existing round) or `meet`. It is set to `meet` only by the Meet round RPC, in the transaction that creates the round, and is locked after that |
| `interview_round_consents.method` | Internal | `candidate_web` (default, every existing row and every row the browser consent page writes) or `hr_attested_ashby` |
| `interview_round_consents.attested_by_external_id` | **Confidential** | `hr_attested_ashby` only: the Ashby `scheduledBy` user id of the HR attester. Like `ashby_scheduled_by_user_id`, it identifies a staff member and is kept as consent evidence |
| `interview_round_consents.attested_at` | Internal | `hr_attested_ashby` only: when HR scheduled the interview in Ashby |
| `interview_round_consents.india_location_attested` | Internal | `hr_attested_ashby` only: `true` means the same HR act attested that the candidate is in India. It records no address or location. NULL on `candidate_web` rows |

An HR-attested consent row keeps the existing classification of `consents` and `proof`
(**Confidential PII**). Its `proof` records the attester id, the attestation time, the India
attestation and the Ashby event and schedule ids. It has no IP address and no user agent.

**DSAR.** `r1_meet_bookings.candidate_id` and `round_id` are `ON DELETE CASCADE`. A DSAR delete
of the candidate, which cascades to the candidate's rounds, therefore removes their bookings,
and with them the Meet URL and the attester id. If a deleted booking still held a Recall bot,
the AFTER DELETE trigger `enqueue_r1_meet_bot_release` queues one `r1-meet` job in the same
transaction, so the bot is still released at Recall after an erasure. The job payload is
`{kind: 'bot_release', recall_bot_id, booking_id}`, with dedup key
`r1-meet:bot-release:<bot id>` and 10 attempts. Receipts follow a deleted booking with
`booking_id` set NULL; they carry nothing personal. HR-attested consent rows follow the same
withdrawal and erasure as browser rows: they cascade with the round. A booking that never got a
round (`unmatched_application`, `unmapped_scheduler`, a round-less `blocked`, or a terminal
booking that never had a round) is reached by no round cascade, and an unmatched one has no
candidate id either. It holds only opaque Ashby ids, the slot, the Meet URL and the attester id,
and nothing that names the candidate. `r1_meet_prune_bookings` deletes it 30 days after its slot
(see Retention). When HR cancels a Meet round in the app, the trigger
`enqueue_r1_meet_round_cancelled` queues one `r1-meet` job per live booking on it, payload
`{kind: 'round_cancelled', booking_id, round_id}` (ids only), so the runtime cancels the booking
and removes its bot.

**Retention.** Receipts are kept for 30 days. `r1_meet_prune_receipts(p_older_than, p_limit,
p_now)` deletes them in batches of at most 5000, and S06 calls it from an existing tick with
`p_older_than = now - 30 days`. The function refuses a cutoff that would keep less than 7 days.
It deletes `recorded`, `processed`, `ignored` and `failed` receipts, and an `enqueued` receipt
whose job is no longer live (it dead-lettered, so nothing will ever settle it). An `enqueued`
receipt stays while a live job (pending, active, delayed) may still read it. A booking with a
round lives as long as its round: it cascades with it, and a terminal booking stays as the
round's history. A booking that never got a round is deleted by
`r1_meet_prune_bookings(p_older_than, p_limit, p_now)`, which S06 calls from an existing tick
with `p_older_than = now - 30 days`: it deletes, in batches of at most 5000, the round-less
bookings that hold no Recall bot and whose slot ended before the cutoff, and it refuses a cutoff
that would keep less than 7 days after the slot. Their receipts keep `booking_id` NULL. Consent
rows follow the existing R1 consent retention (PENDING Legal, above).

**Job payloads.** An `r1-meet` job payload (the receipt outbox of `r1_meet_record_receipt`, the
bot-release and round-cancel triggers, and the S03/S06 jobs) carries ids, kinds and times. Only
an Ashby interview-schedule job may also carry the canonical Meet URL, because it runs before any
booking exists. Every other `r1-meet` job (a Recall receipt, a bot release, a round cancel, a
delayed re-run) carries no Meet URL, and its worker reads the URL from the booking. No payload
ever carries the Ashby `scheduledByEmail`, a name, an email, a raw webhook body or a signature.
The receipt RPC caps a payload at 4096 bytes and requires a `kind`. S03 and S06 own the rest of
this rule. A `scorecard_feedback` job (S09) carries `booking_id` and `assessment_id` only (plus
the RPC's `receipt_id` and `source`; an operator's re-post carries neither). Job rows are not reached by the DSAR cascade: a completed job is deleted 7 days after
it completes (`reap_completed_jobs`), and a dead-lettered one stays in `job_dlq` until an operator
deletes it after triage. A DSAR erasure therefore also deletes the candidate's pending and
dead-lettered `r1-meet` rows, found by their booking id or Ashby application id.

**Receiver job payloads (M034 S03).** The S03 webhook receivers write exactly two payload kinds.
The receipt RPC adds `receipt_id` and `source` to each job.

- `recall_event` (source `recall`, one job per accepted Recall delivery). Keys, in order: `kind`,
  `event_type`, `recall_bot_id`, `booking_id`, `occurred_at`, `sub_code`, `participant`.
  `participant` is null for a bot status event. For a participant join or leave it is
  `{ id, is_host, is_bot }`: `id` is Recall's integer participant id for that call, and the two
  flags are booleans or null. All of it is Internal. For a JOIN only (M035 S09), Recall's
  participant name is read once, compared in memory with the bot's own display name
  (`R1_MEET_BOT_NAME`, else the profile's) and dropped: only the boolean `is_bot` is kept (true
  when Recall says the participant is a bot or the names match). When Recall itself says the
  participant is a bot, `id` is null (never counted) and the name is not read. The name is never stored, logged,
  queued, put in an error or returned, and a leave never reads it. Recall's participant email,
  `platform` and `extra_data` are never read, and neither are the bot's recording or endpoint
  artifacts.
- `ashby_schedule` (source `ashby`). There is one job per Dex interview event, or one per
  schedule when no event has Dex or the schedule is cancelled. Keys, in order: `kind`, `scope`,
  `ashby_interview_event_id`, `ashby_schedule_id`, `ashby_application_id`,
  `ashby_interview_stage_id`, `ashby_interview_id`, `ashby_scheduled_by_user_id`,
  `ashby_updated_at`, `decision`, `start_at`, `end_at`, `meet_url`, `received_at`,
  `ashby_schedule_event_ids`, `ashby_dex_event_ids`.
  - `ashby_scheduled_by_user_id` is **Confidential**, as on the booking: it identifies the HR
    staff member who scheduled the interview.
  - A `schedule`-scope job (no event of the schedule has Dex, so it may concern a human-only
    interview) carries no candidate-linked or Confidential id: `ashby_application_id`,
    `ashby_interview_stage_id` and `ashby_scheduled_by_user_id` are null there, and only the
    schedule id, the decision, the instants and the two event-id lists remain. Only `event` jobs,
    which concern a Dex interview, carry the application, stage and scheduler ids.
  - `meet_url` is the canonical Google Meet URL or null, and is **Confidential**, as on the
    booking. A link to any other provider is dropped.
  - The other keys are Internal: opaque ids, closed codes, instants and id lists.
  - The scheduler's email (Ashby `scheduledBy.email`) never leaves the S01 parser. It is not in a
    payload, a receipt or a log line, and neither is any name, the event location or `extraData`.

The receipt rows stay body-free: a receipt holds the source, the dedupe key (the Svix
`webhook-id`, or an `ashby-schedule:` key built from the schedule id, a time stamp and a suffix),
the event name and an outcome. The receivers log closed codes only.

**Ashby feedback (M034 S09).** For a Meet round only, the API posts Dex's R1 scorecard to Ashby as
the feedback of that interview (`applicationFeedback.submit`), so it shows where HR scheduled it.
The recipient is Ashby, the existing ATS processor that already holds the candidate, the
application and the phone-screen card; nothing goes to any other party.
- **What is sent.** The ids Ashby needs to place the card: the application id and interview event
  id (from the booking), the Dex Ashby user id (the interviewer) and the feedback form id. Then the
  form values: the Overall Recommendation 1..4 by verdict (the M029 rule); the Summary (the verdict
  word, the weighted score and coverage, and per metric its name, score and the model's rationale,
  control-stripped, at most 280 characters each and 2000 in all); one Score per metric the form
  has a field for; and the link `<web origin>/interviews/<round id>`, which needs a staff sign-in.
- **What is never sent.** The candidate's name, email or phone, the transcript, evidence quotes or
  references, the raw model output, the Meet URL, the recording, the consent proof, and any other
  internal id (the round id inside the link is the only one).
- **Guards.** Nothing is read or sent unless `R1_MEET_ENABLED`, `R1_MEET_ASHBY_FEEDBACK_FORM_ID`
  and `ASHBY_API_KEY` are all set. A card is also never sent for an open appeal
  (`candidates.decision_use_blocked_at`), a withdrawn or declined consent of the round, a booking
  that did not complete, a placeholder or `human_review` scorecard, or later than 7 days after the
  slot ended.
- **What is kept.** Ashby's answer is discarded: it is not stored and not logged. The outcome is
  the receipt row above. Log lines hold closed codes, counts and an HTTP status only. S09 deletes
  nothing in Ashby: a card already posted is part of the candidate's Ashby record, and a DSAR
  erasure in this system does not remove it there. For a public-page booking (M035 S02, general
  feedback with no interview event id) the duplicate guard reads that application's
  `applicationFeedback.list` into memory only for the one job run, copies two fields of Dex's own
  cards (the form id and the submitted time), never reads or keeps other interviewers' answers,
  names or emails, and stores and logs nothing of the list.

### R1 Meet public bookings (0143, M035)

`0143_r1_meet_public_bookings.sql` lets a candidate who is already in Ashby book R1 over Google
Meet on one public link (D-M035-8). It adds seven columns to `r1_meet_bookings`, one table
(`r1_meet_public_throttle`), two trigger functions, three internal helpers and eleven
service-role RPCs. Everything is service-role only: the throttle table has RLS on with no policy
and no browser grant, anon and authenticated may execute none of the RPCs, and no API role
(service_role included) may execute the helpers. The migration is dark: nothing calls it until
S06 ships behind `R1_MEET_PUBLIC_BOOKING_ENABLED` (default off) on top of `R1_MEET_ENABLED`.

What is stored stays PII-minimal: opaque ids, slot times, closed state words, counters and
digests. A public booking row (`source = 'public_page'`) has no Ashby interview event, schedule or
scheduler id: those three columns are NULL on it, and `ashby_application_id` stays set on every
row ("only people already in Ashby can take it"). The booking `reason` list grows from 32 to 34
closed codes (`candidate_cancelled`, `invite_undeliverable`). No name, email or phone is stored
by 0143 or passed to any 0143 RPC: the API matches the form to the candidate in memory and
passes only the candidate id and the Ashby application id.

#### `screening_v2.r1_meet_bookings` (0143 columns)

| Column | Classification | Notes |
|--------|---------------|-------|
| `source` | Internal | `ashby` (default, every existing row and every row the Ashby path writes) or `public_page`. `chk_r1_meet_bookings_source_ids` ties the three Ashby ids to it, both ways |
| `google_calendar_event_id` | Internal | `public_page` only. The id of the event on Dex's Google calendar, always the booking UUID without dashes (pinned by `chk_r1_meet_bookings_calendar_event_id`), so it reveals nothing the booking id does not |
| `calendar_state` | Internal | `public_page` only: `created`, `invited`, `cancelled` or `purged`, written by S05 through `r1_meet_public_set_calendar_state` |
| `invite_sent_at` | Internal | `public_page` only: the first time the calendar invite went to the candidate's on-file email. The email itself is not stored here |
| `public_request_id` | Internal | `public_page` only: the submit's request id (unique), so a resubmit of the same form answers the booking it already made |
| `move_count` | Internal | How many times the candidate moved the slot through the manage link (0..10). Always 0 on an Ashby row |
| `manage_token_digest` | **Secret** | `public_page` only: HMAC-SHA256 hex of the candidate's manage token (move, cancel, re-consent). The raw token is never stored, no RPC answer returns the digest, and the token is dead at slot end or once the booking is terminal |

#### `screening_v2.r1_meet_public_throttle`

Hit counters of the public routes, one row per key and window bucket. Written only by
`r1_meet_public_throttle_hit`.

| Column | Classification | Notes |
|--------|---------------|-------|
| `key_digest` | **Confidential** | Keyed HMAC-SHA256 hex of the throttled subject: an IP address, a normalised email, a phone number or a global key. Never the plaintext. The key is held by the API, so a digest cannot be reversed by hashing guesses, but within its window it is a stable pseudonym of a person's identifier |
| `bucket_start` | Internal | The start of the window bucket (`p_now` floored to the window) |
| `hits` | Internal | Hits of this key in this bucket, capped at 1000000000 |

**Consent.** The public form writes the candidate's own consent as a `candidate_web` row of
`interview_round_consents`, exactly like the browser consent page: the HR-attestation columns
(`attested_by_external_id`, `attested_at`, `india_location_attested`) stay NULL, and `consents`
is the template's required set. Its `proof` (**Confidential PII**, as for every consent row)
holds the decision, the capture time, the template version and locale, the minimised IP prefix
(`ip_prefix`, never the full address), the user agent (`user_agent`, at most 256 characters),
`source: 'r1_public_booking'`, `channel: 'meet'` and `india_location_confirmed: true` (the
candidate ticked "I am in India"; no address or location is recorded). A re-consent through the
manage link supersedes the live row and writes a new one; a withdrawal on cancel queues the
existing `r1.recording.erase` job.

**DSAR.** Public bookings cascade with the candidate and with the round
(`ON DELETE CASCADE`, as in 0142), and their consent rows cascade with the round. A deleted
public booking whose calendar event still exists (`calendar_state` `created` or `invited`)
queues one `r1-meet` job in the same transaction through the AFTER DELETE trigger
`enqueue_r1_meet_calendar_purge`: payload `{kind: 'calendar_sync', op: 'purge', booking_id}`,
dedup key `r1-meet:calendar:<booking id>:purge`, 10 attempts. The payload holds ids only, and
the event id is derived from the booking id, so nothing personal outlives the row to make the
purge possible. It runs beside 0142's `enqueue_r1_meet_bot_release`, so a deleted booking that
still holds a bot also has its bot released. Throttle rows hold no candidate id and are not
reached by the cascade; they age out (Retention).

**Retention.** Throttle buckets are deleted by `r1_meet_public_throttle_prune(p_older_than_sec,
p_limit, p_now)`, oldest first, in batches of at most 5000. It refuses an age under 1 hour or
over 365 days; S05/S06 maintenance calls it and picks the age. A public booking lives as long
as its round (it cascades with it), like an Ashby booking with a round.

**Job payloads.** Every job 0143 writes is an `r1-meet` job whose payload holds ids, ops and
closed words only: `ensure_bot`, `calendar_sync` (`invite`, `move`, `cancel`, `purge`),
`ashby_booked_tag` (`add`, `remove`) and `bot_release`. No payload carries the Meet URL, a
digest, a request id, an IP prefix, a user agent, a name, an email or a phone number.

**Calendar delivery (M035 S05).** Lexy's event receives the on-file email as its only attendee
(fresh Ashby primary email, otherwise the local candidate email), never a typed form value. Its
description contains joining instructions, the AI and recording disclosure, and a personal manage
link. The raw manage token is Secret: it exists transiently in memory and is sent only to Google
as processor and to the candidate's mailbox in the invite; our database stores only its HMAC
digest, never the raw token. A changed invite rotates that digest before sending. The event is
purged after the configured calendar retention period (30 days by default); deletion after a
subject-erasure cascade uses the booking-derived event id and no candidate data. Purging the
Google event does not erase copies already delivered to a mailbox.

Migration 0146 adds Internal `calendar_sync_owner` (random UUID) and `calendar_sync_until`
(lease expiry) to serialize calendar work. Neither holds candidate data or a credential. The
calendar handler reads the Secret manage digest by booking id and the token from Google's event
description only to verify delivery; both stay in memory and never enter logs, URLs, queue payloads
or public responses. Google's opaque event version is Internal and travels only in `If-Match`.

## Classification summary

| Level | Count | Examples |
|-------|-------|----------|
| Public | 61 | UUIDs, timestamps, booleans, integers, FK references |
| Internal | 46 | Status strings, JSON scorecards, job descriptions, provider names, consent arrays |
| Confidential PII | 8 | `name`, `email`, `phone_raw`, `phone_e164`, `text_extracted`, `text`, `body`, `summary`, `proof`, `parsed`, `raw` |
| Secret | 2 | `token_digest` (candidate_invites and candidate_access_grants) |
| PENDING legal | 5 | Resume content, transcript text, assessment summary, consent proof, SMS body |

## Machine verification

All columns in `screening_v2` tables (migrations 0001–0013) are classified above. The export tool (`scripts/migrate-export.mjs`) redacts all Confidential PII and Secret columns in its manifest output. The classification matrix can be automatically verified by scanning canonical column lists defined in `scripts/check-synthetic-seed.mjs` and `scripts/migrate-export.mjs`.

## Gaps and exceptions

1. **No legal determination** has been made regarding retention periods, right-to-erasure workflows, data portability, or cross-border transfer safeguards. All such columns are marked PENDING.
2. **Storage objects** (resumes_v2, recordings_v2) are not classified column-by-column here; their content types are constrained by `scripts/storage-manifest.mjs` allowlists, and the files themselves may contain PII. The manifest tool redacts content but does not classify individual storage objects.
3. **Audit metadata** is classified Internal because the system enforces a data-minimization policy; but if that policy is violated in a future change, metadata could become PII. The classification depends on the enforcement remaining in place.
