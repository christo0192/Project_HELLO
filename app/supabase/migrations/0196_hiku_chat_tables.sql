-- 0196 (M047 S2, dark): the tables behind the "Ask Hiku" chat. Nothing reads or writes them until the
-- API's Hiku engine ships (S3 onwards) and HIKU_ENABLED is set; with the switch unset no route touches
-- them.
--
-- WHY. Ask Hiku is a chat in which staff set up Christy (TA screening) and Lexy (AI screening) agents,
-- read reports and, after an explicit click, take live actions. Each model step is one stateless call to
-- a separate "brain" app; the API drives the loop. The API needs somewhere to keep the chats, the turns
-- and their request slots, the record of every tool call, the confirmations, the guided test-call
-- windows, uploaded job descriptions, stored reports and the engine's runtime state (halt, Claude
-- sign-in state, the latest allowance reading). Design: M047 design 3.4, as amended by rulings R1, R17,
-- R18, R21 and R24.
--
-- WHAT. Ten new tables, all in screening_v2, all service-role only:
--   * hiku_conversations   one chat, its owner, kind, linked agent / mapping / test candidate (ids only),
--                          digest opt-in (unchecked by default, R2/Q7) and the message sequence counter;
--   * hiku_messages        the chat's messages in a strict per-chat sequence (long-poll reads after seq);
--   * hiku_turns           one engine turn: queue / running / finished, request-slot lease, totals;
--   * hiku_turn_steps      one model step: cost estimate, tokens, safety stops and the allowance reading
--                          (R13, R16, R18, R24), so budgets are summed per user / everyone per IST day;
--   * hiku_tool_calls      the action record: one row per tool call, arguments stored redacted;
--   * hiku_pending_actions a live action waiting for its confirmation click (single use, expiring),
--                          guarded by trg_hiku_pending_actions_guard (see GUARD below);
--   * hiku_test_windows    a guided test call's window on one mapping (R1 baseline);
--   * hiku_attachments     an uploaded job description that scanned clean, with its extracted text;
--   * hiku_reports         a report's stored numbers (cards and exports are built from these only);
--   * hiku_runtime_state   one row: automatic halt, sign-in state, brain health, allowance reading.
--   Functions (SECURITY INVOKER, search_path pinned; all but the trigger function executable by
--   service_role only, the trigger function by nobody directly):
--   * hiku_append_message      appends a message under the chat's row lock: seq order = commit order,
--                              and a repeated client_message_id returns the stored message;
--   * hiku_enqueue_turn        inserts a queued turn within the queue, per-user and per-chat limits;
--   * hiku_claim_turn_slot     the atomic request-slot claim: global, per-user and per-chat limits, FIFO;
--   * hiku_renew_turn_lease    extends a live lease held by the calling machine;
--   * hiku_decide_pending_action  confirm / decline a pending action exactly once, never after expiry;
--   * hiku_budget_usage        today's (IST) steps and estimated USD for one user and for everyone;
--   * hiku_pending_actions_guard  the trigger function of GUARD.
--
-- GUARD. A pending action gates a live action (a mapping switched on, a call placed), so its rules hold
-- in the database, not only inside hiku_decide_pending_action: a BEFORE INSERT OR UPDATE OR DELETE trigger
-- on this new table refuses (0) inserting a row that is not a fresh, undecided card (state pending, no
-- decision, no result, expires_at after created_at), so no action is ever born confirmed; (1) any change
-- of what was shown and confirmed (tool_call_id, conversation_id,
-- user_id, tool, args, args_hash, preview, preview_hash, expires_at, created_at); (2) any state change
-- other than pending -> confirmed | declined | expired and confirmed -> executed | failed | superseded;
-- (3) any change of decided_by / decided_at once the state has left pending; and (4) deleting a
-- confirmed-or-later row before its intended 400-day retention has passed (the future retention step,
-- which deletes through the tool call's cascade, still can). A CHECK keeps a positive decision before
-- expires_at, and the decide function reads clock_timestamp(), not the transaction's start time.
--
-- GRANTS. As the recent service-role-only tables do (0142, 0143, 0164, 0165): revoke everything from
-- public, anon, authenticated AND service_role (0001's default privileges give service_role ALL, which
-- includes TRUNCATE), then grant service_role select, insert, update, delete only.
--
-- KEYS. No key points at an existing table: role_id, mapping_id, candidate_id, owner_id, user_id and the
-- like are plain uuids. So this file takes no lock on any existing table, adds no constraint trigger to
-- one, and nothing here can block or cascade from deleting an agent, a candidate, a mapping or a user.
-- Keys between the new tables only: messages, turns and attachments cascade with their chat, steps with
-- their turn (all kept 180 days); a pending action cascades with its tool call (both kept 400 days); a test
-- window's pending_action_id is set null if that action is ever deleted. The action record
-- (hiku_tool_calls, hiku_pending_actions, hiku_test_windows, hiku_reports) has NO key to a chat or a turn,
-- so deleting a chat after 180 days never deletes the 400-day record.
--
-- NO CANDIDATE DATA. Candidates are referenced by id only. Message text is staff-written chat text.
-- Tool arguments in hiku_tool_calls are stored redacted (redactForAudit); no tool takes a phone number.
-- Attachment text is a job description a staff member uploaded.
--
-- RETENTION (owner question Q4, default as designed). Intended, not yet enforced: no deletion job
-- exists yet. Chats, their messages, turns, steps and attachments are meant to go 180 days after
-- hiku_conversations.last_message_at; tool calls, pending actions, test windows and reports 400 days
-- after their own timestamp. The future retention step deletes by those clocks; the indexes it needs
-- (and the ones the chat-delete cascade uses) are created here.
--
-- LOCKS. Only new objects are created; no existing table, row, trigger, index, policy or grant is touched.
-- Re-runnable: every statement is IF NOT EXISTS, OR REPLACE, ON CONFLICT DO NOTHING or idempotent.
-- Additive and forward-only. See hiku-tables-migration.test.ts and app/supabase/tests/hiku_tables_assert.sql.
set local lock_timeout = '10s';

-- ═══════════════════════════════════════════════════════════════════════
-- §1 Chats and messages (kept 180 days after the last message)
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.hiku_conversations (
  id                   uuid primary key default gen_random_uuid(),
  owner_id             uuid not null,
  title                text not null default 'New chat',
  kind                 text not null default 'other',
  status               text not null default 'active',
  role_id              uuid null,
  mapping_id           uuid null,
  test_candidate_id    uuid null,
  digest_opt_in        boolean not null default false,
  digest_last_posted_on date null,
  last_seq             bigint not null default 0,
  created_at           timestamptz not null default now(),
  last_message_at      timestamptz not null default now(),
  archived_at          timestamptz null,
  constraint chk_hiku_conversations_title check (length(title) between 1 and 120),
  constraint chk_hiku_conversations_kind
    check (kind in ('setup_christy', 'setup_lexy', 'question', 'report', 'other')),
  constraint chk_hiku_conversations_status check (status in ('active', 'archived')),
  constraint chk_hiku_conversations_archived check ((status = 'archived') = (archived_at is not null)),
  constraint chk_hiku_conversations_last_seq check (last_seq >= 0)
);

create index if not exists idx_hiku_conversations_owner_recent
  on screening_v2.hiku_conversations (owner_id, status, last_message_at desc);
create index if not exists idx_hiku_conversations_retention
  on screening_v2.hiku_conversations (last_message_at);

create table if not exists screening_v2.hiku_messages (
  id                uuid primary key default gen_random_uuid(),
  conversation_id   uuid not null references screening_v2.hiku_conversations(id) on delete cascade,
  seq               bigint not null,
  author            text not null,
  kind              text not null,
  body              text null,
  card              jsonb null,
  turn_id           uuid null,
  client_message_id uuid null,
  created_at        timestamptz not null default now(),
  constraint uq_hiku_messages_seq unique (conversation_id, seq),
  constraint chk_hiku_messages_seq check (seq > 0),
  constraint chk_hiku_messages_author check (author in ('user', 'hiku', 'system')),
  constraint chk_hiku_messages_kind check (kind in ('text', 'card', 'notice', 'error')),
  constraint chk_hiku_messages_body check (length(body) <= 20000),
  constraint chk_hiku_messages_body_blank check (body ~ '[^[:space:]]'),
  constraint chk_hiku_messages_card check (
    card is null or (jsonb_typeof(card) = 'object' and octet_length(card::text) <= 65536)
  ),
  constraint chk_hiku_messages_card_kind check (kind <> 'card' or card is not null),
  constraint chk_hiku_messages_content check (body is not null or card is not null),
  constraint chk_hiku_messages_client_id check (client_message_id is null or author = 'user')
);

-- One stored message per client id in a chat (idempotent posts). The (conversation_id, seq) unique
-- constraint above is the index the long-poll reads ("events after seq") use.
create unique index if not exists uq_hiku_messages_client_message
  on screening_v2.hiku_messages (conversation_id, client_message_id)
  where client_message_id is not null;

-- ═══════════════════════════════════════════════════════════════════════
-- §2 Turns, request slots and steps (kept with their chat)
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.hiku_turns (
  id                  uuid primary key default gen_random_uuid(),
  conversation_id     uuid not null references screening_v2.hiku_conversations(id) on delete cascade,
  user_id             uuid not null,
  trigger             text not null,
  state               text not null default 'queued',
  steps               integer not null default 0,
  loopback_requests   integer not null default 0,
  error_code          text null,
  model_requested     text not null,
  model_reported      text null,
  effort_requested    text not null,
  prompt_sha          text not null,
  cost_estimate_usd   numeric(10, 4) not null default 0,
  input_tokens        integer null,
  output_tokens       integer null,
  cache_read_tokens   integer null,
  cache_write_tokens  integer null,
  safety_stops        integer not null default 0,
  machine_id          text not null,
  lease_until         timestamptz not null,
  cancel_requested_at timestamptz null,
  started_at          timestamptz null,
  finished_at         timestamptz null,
  created_at          timestamptz not null default now(),
  constraint chk_hiku_turns_trigger check (trigger in ('message', 'confirmation', 'digest')),
  constraint chk_hiku_turns_state check (
    state in ('queued', 'running', 'awaiting_confirmation', 'done', 'failed', 'interrupted', 'cancelled')
  ),
  constraint chk_hiku_turns_started check (state <> 'running' or started_at is not null),
  constraint chk_hiku_turns_finished check ((state in ('queued', 'running')) = (finished_at is null)),
  constraint chk_hiku_turns_counters check (
    steps >= 0 and loopback_requests >= 0 and safety_stops >= 0 and cost_estimate_usd >= 0
    and coalesce(input_tokens, 0) >= 0 and coalesce(output_tokens, 0) >= 0
    and coalesce(cache_read_tokens, 0) >= 0 and coalesce(cache_write_tokens, 0) >= 0
  ),
  constraint chk_hiku_turns_error_code check (error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  constraint chk_hiku_turns_model check (
    length(model_requested) between 1 and 100 and (model_reported is null or length(model_reported) between 1 and 100)
  ),
  constraint chk_hiku_turns_effort check (effort_requested in ('low', 'medium', 'high', 'xhigh', 'max')),
  constraint chk_hiku_turns_prompt_sha check (prompt_sha ~ '^[0-9a-f]{12,64}$'),
  constraint chk_hiku_turns_machine check (length(machine_id) between 1 and 100)
);

-- One active (queued or running) turn per chat.
create unique index if not exists uq_hiku_turns_one_active_per_conversation
  on screening_v2.hiku_turns (conversation_id)
  where state in ('queued', 'running');
-- The sweeper: active turns whose lease ran out.
create index if not exists idx_hiku_turns_active_lease
  on screening_v2.hiku_turns (state, lease_until)
  where state in ('queued', 'running');
-- The queue, first in first out.
create index if not exists idx_hiku_turns_queue
  on screening_v2.hiku_turns (created_at, id)
  where state = 'queued';
-- A user's active turns (the per-user limits).
create index if not exists idx_hiku_turns_active_user
  on screening_v2.hiku_turns (user_id, state)
  where state in ('queued', 'running');
create index if not exists idx_hiku_turns_user_recent
  on screening_v2.hiku_turns (user_id, created_at desc);
-- A chat's turns, finished ones included (the cascade when a chat is deleted, the chat's history).
create index if not exists idx_hiku_turns_conversation
  on screening_v2.hiku_turns (conversation_id, created_at);

create table if not exists screening_v2.hiku_turn_steps (
  turn_id               uuid not null references screening_v2.hiku_turns(id) on delete cascade,
  step                  integer not null,
  user_id               uuid not null,
  kind                  text not null default 'model',
  is_error              boolean not null,
  error_code            text null,
  model_reported        text null,
  cost_estimate_usd     numeric(10, 4) not null default 0,
  input_tokens          integer null,
  output_tokens         integer null,
  cache_read_tokens     integer null,
  cache_write_tokens    integer null,
  duration_ms           integer null,
  safety_stops          integer not null default 0,
  allowance_utilization numeric(6, 4) null,
  allowance_type        text null,
  allowance_resets_at   timestamptz null,
  using_overage         boolean null,
  overage_status        text null,
  created_at            timestamptz not null default now(),
  constraint pk_hiku_turn_steps primary key (turn_id, step),
  constraint chk_hiku_turn_steps_step check (step between 1 and 50),
  constraint chk_hiku_turn_steps_kind check (kind in ('model', 'repair')),
  constraint chk_hiku_turn_steps_error_code check (error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  constraint chk_hiku_turn_steps_counters check (
    cost_estimate_usd >= 0 and safety_stops >= 0 and coalesce(duration_ms, 0) >= 0
    and coalesce(input_tokens, 0) >= 0 and coalesce(output_tokens, 0) >= 0
    and coalesce(cache_read_tokens, 0) >= 0 and coalesce(cache_write_tokens, 0) >= 0
  ),
  constraint chk_hiku_turn_steps_allowance check (allowance_utilization between 0 and 10),
  constraint chk_hiku_turn_steps_text check (
    (model_reported is null or length(model_reported) between 1 and 100)
    and (allowance_type is null or length(allowance_type) between 1 and 64)
    and (overage_status is null or length(overage_status) between 1 and 64)
  )
);

-- Budgets per IST day (hiku_budget_usage): index-only sums for one user and for everyone.
create index if not exists idx_hiku_turn_steps_user_day
  on screening_v2.hiku_turn_steps (user_id, created_at) include (cost_estimate_usd);
create index if not exists idx_hiku_turn_steps_day
  on screening_v2.hiku_turn_steps (created_at) include (cost_estimate_usd);

-- ═══════════════════════════════════════════════════════════════════════
-- §3 The action record (kept 400 days; no key to a chat or a turn)
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.hiku_tool_calls (
  id              uuid primary key default gen_random_uuid(),
  turn_id         uuid not null,
  conversation_id uuid not null,
  user_id         uuid not null,
  step            integer not null,
  idx             integer not null,
  tool            text not null,
  class           text null,
  args            jsonb not null,
  args_hash       text not null,
  state           text not null,
  refusal_code    text null,
  http_status     integer null,
  result_summary  jsonb null,
  verification    jsonb null,
  label           text null,
  started_at      timestamptz not null default now(),
  finished_at     timestamptz null,
  constraint uq_hiku_tool_calls_position unique (turn_id, step, idx),
  constraint chk_hiku_tool_calls_position check (step between 1 and 50 and idx between 0 and 50),
  constraint chk_hiku_tool_calls_tool check (length(tool) between 1 and 100),
  constraint chk_hiku_tool_calls_class check (class in ('read', 'draft', 'live')),
  constraint chk_hiku_tool_calls_class_known check (class is not null or state = 'refused'),
  constraint chk_hiku_tool_calls_args check (jsonb_typeof(args) = 'object' and octet_length(args::text) <= 262144),
  constraint chk_hiku_tool_calls_args_hash check (args_hash ~ '^[0-9a-f]{64}$'),
  constraint chk_hiku_tool_calls_state check (
    state in ('refused', 'executing', 'ok', 'failed', 'pending_confirmation', 'unknown_outcome')
  ),
  constraint chk_hiku_tool_calls_refusal check (
    (state = 'refused') = (refusal_code is not null)
    and (refusal_code is null or refusal_code ~ '^[a-z][a-z0-9_]{0,63}$')
  ),
  constraint chk_hiku_tool_calls_http_status check (http_status between 100 and 599),
  constraint chk_hiku_tool_calls_result check (
    result_summary is null or (jsonb_typeof(result_summary) = 'object' and octet_length(result_summary::text) <= 65536)
  ),
  constraint chk_hiku_tool_calls_verification check (
    verification is null or (
      jsonb_typeof(verification) = 'object'
      and verification->>'status' in ('verified', 'mismatch', 'check_unavailable', 'pending')
      and octet_length(verification::text) <= 16384
    )
  ),
  constraint chk_hiku_tool_calls_label check (length(label) between 1 and 200)
);

create index if not exists idx_hiku_tool_calls_conversation
  on screening_v2.hiku_tool_calls (conversation_id, started_at);
create index if not exists idx_hiku_tool_calls_user_recent
  on screening_v2.hiku_tool_calls (user_id, started_at desc);
create index if not exists idx_hiku_tool_calls_retention
  on screening_v2.hiku_tool_calls (started_at);

create table if not exists screening_v2.hiku_pending_actions (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null,
  tool_call_id    uuid not null references screening_v2.hiku_tool_calls(id) on delete cascade,
  user_id         uuid not null,
  tool            text not null,
  args            jsonb not null,
  args_hash       text not null,
  preview         jsonb not null,
  preview_hash    text not null,
  state           text not null default 'pending',
  decided_by      text null,
  expires_at      timestamptz not null,
  decided_at      timestamptz null,
  result          jsonb null,
  created_at      timestamptz not null default now(),
  constraint uq_hiku_pending_actions_tool_call unique (tool_call_id),
  constraint chk_hiku_pending_actions_tool check (length(tool) between 1 and 100),
  constraint chk_hiku_pending_actions_args check (
    jsonb_typeof(args) = 'object' and octet_length(args::text) <= 262144
  ),
  constraint chk_hiku_pending_actions_preview check (
    jsonb_typeof(preview) = 'object' and octet_length(preview::text) <= 65536
  ),
  constraint chk_hiku_pending_actions_hashes check (
    args_hash ~ '^[0-9a-f]{64}$' and preview_hash ~ '^[0-9a-f]{64}$'
  ),
  constraint chk_hiku_pending_actions_state check (
    state in ('pending', 'confirmed', 'declined', 'expired', 'executed', 'failed', 'superseded')
  ),
  constraint chk_hiku_pending_actions_decided_by check (decided_by in ('button', 'new_message', 'expiry')),
  constraint chk_hiku_pending_actions_decision check (
    (state = 'pending') = (decided_by is null) and (state = 'pending') = (decided_at is null)
  ),
  constraint chk_hiku_pending_actions_decision_kind check (
    (state = 'expired') = (decided_by = 'expiry')
    and (state not in ('confirmed', 'executed', 'failed', 'superseded') or decided_by = 'button')
  ),
  constraint chk_hiku_pending_actions_decided_in_time check (
    state not in ('confirmed', 'executed', 'failed', 'superseded') or decided_at < expires_at
  ),
  constraint chk_hiku_pending_actions_expiry check (
    expires_at > created_at and expires_at <= created_at + interval '1 day'
  ),
  constraint chk_hiku_pending_actions_result check (result is null or octet_length(result::text) <= 65536)
);

-- One pending confirmation card per chat.
create unique index if not exists uq_hiku_pending_actions_one_per_conversation
  on screening_v2.hiku_pending_actions (conversation_id)
  where state = 'pending';
create index if not exists idx_hiku_pending_actions_user
  on screening_v2.hiku_pending_actions (user_id, state, expires_at);
-- The expiry sweep: pending cards past their deadline.
create index if not exists idx_hiku_pending_actions_expiry
  on screening_v2.hiku_pending_actions (expires_at)
  where state = 'pending';
create index if not exists idx_hiku_pending_actions_retention
  on screening_v2.hiku_pending_actions (created_at);

create table if not exists screening_v2.hiku_test_windows (
  id                uuid primary key default gen_random_uuid(),
  conversation_id   uuid not null,
  pending_action_id uuid null references screening_v2.hiku_pending_actions(id) on delete set null,
  mapping_id        uuid not null,
  candidate_id      uuid not null,
  confirmed_by      uuid not null,
  path              text null,
  own_engagement_id uuid null,
  baseline_others   integer not null default 0,
  others_seen       integer not null default 0,
  opened_at         timestamptz not null default now(),
  deadline          timestamptz not null,
  state             text not null default 'open',
  closed_at         timestamptz null,
  close_error       text null,
  constraint chk_hiku_test_windows_path check (path in ('phone_call', 'test_gate', 'appointment')),
  constraint chk_hiku_test_windows_baseline check (baseline_others = 0),
  constraint chk_hiku_test_windows_others check (others_seen >= 0),
  constraint chk_hiku_test_windows_deadline check (
    deadline > opened_at and deadline <= opened_at + interval '1 hour'
  ),
  constraint chk_hiku_test_windows_state check (
    state in ('open', 'closed_admitted', 'closed_other_seen', 'closed_deadline', 'closed_failed')
  ),
  constraint chk_hiku_test_windows_closed check ((state = 'open') = (closed_at is null)),
  constraint chk_hiku_test_windows_other_seen check (state <> 'closed_other_seen' or others_seen > 0),
  constraint chk_hiku_test_windows_close_error check (close_error ~ '^[a-z][a-z0-9_]{0,63}$')
);

-- One open test window per mapping.
create unique index if not exists uq_hiku_test_windows_one_open_per_mapping
  on screening_v2.hiku_test_windows (mapping_id)
  where state = 'open';
-- The sweeper: open windows past their deadline.
create index if not exists idx_hiku_test_windows_open_deadline
  on screening_v2.hiku_test_windows (deadline)
  where state = 'open';
create index if not exists idx_hiku_test_windows_retention
  on screening_v2.hiku_test_windows (opened_at);
-- The set-null when a pending action is deleted.
create index if not exists idx_hiku_test_windows_pending_action
  on screening_v2.hiku_test_windows (pending_action_id)
  where pending_action_id is not null;

-- ═══════════════════════════════════════════════════════════════════════
-- §4 Attachments (with their chat) and reports (400 days)
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.hiku_attachments (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references screening_v2.hiku_conversations(id) on delete cascade,
  owner_id        uuid not null,
  filename        text not null,
  mime            text not null,
  bytes           integer not null,
  sha256          text not null,
  scan_status     text not null,
  text_chars      integer not null default 0,
  text            text null,
  created_at      timestamptz not null default now(),
  constraint chk_hiku_attachments_filename check (length(filename) between 1 and 200),
  constraint chk_hiku_attachments_mime check (length(mime) between 3 and 100 and mime ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$'),
  constraint chk_hiku_attachments_bytes check (bytes between 1 and 10485760),
  constraint chk_hiku_attachments_sha256 check (sha256 ~ '^[0-9a-f]{64}$'),
  constraint chk_hiku_attachments_scan check (scan_status in ('clean')),
  constraint chk_hiku_attachments_text_chars check (text_chars >= 0),
  constraint chk_hiku_attachments_text check (length(text) <= 100000)
);

create index if not exists idx_hiku_attachments_conversation
  on screening_v2.hiku_attachments (conversation_id, created_at);

create table if not exists screening_v2.hiku_reports (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid null,
  owner_id        uuid not null,
  kind            text not null,
  params          jsonb not null,
  data            jsonb not null,
  sources         jsonb not null,
  generated_at    timestamptz not null default now(),
  constraint chk_hiku_reports_kind
    check (kind in ('job_week', 'agent_performance', 'funnel', 'stakeholder_summary')),
  constraint chk_hiku_reports_shape check (
    jsonb_typeof(params) = 'object' and jsonb_typeof(data) = 'object'
    and jsonb_typeof(sources) in ('object', 'array')
  ),
  constraint chk_hiku_reports_size check (
    octet_length(params::text) <= 16384 and octet_length(data::text) <= 1048576
    and octet_length(sources::text) <= 65536
  )
);

create index if not exists idx_hiku_reports_owner_recent
  on screening_v2.hiku_reports (owner_id, generated_at desc);
-- The grounding check: this chat's reports of the last 7 days.
create index if not exists idx_hiku_reports_conversation
  on screening_v2.hiku_reports (conversation_id, generated_at)
  where conversation_id is not null;
create index if not exists idx_hiku_reports_retention
  on screening_v2.hiku_reports (generated_at);

-- ═══════════════════════════════════════════════════════════════════════
-- §5 Runtime state (one row)
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists screening_v2.hiku_runtime_state (
  singleton                boolean primary key default true,
  halted                   boolean not null default false,
  halted_reason            text null,
  halted_at                timestamptz null,
  halted_by                uuid null,
  login_state              text not null default 'unknown',
  brain_last_ok_at         timestamptz null,
  brain_version            text null,
  token_age_days           integer null,
  credential_expires_at    timestamptz null,
  allowance_utilization    numeric(6, 4) null,
  allowance_type           text null,
  allowance_resets_at      timestamptz null,
  allowance_using_overage  boolean null,
  allowance_overage_status text null,
  allowance_observed_at    timestamptz null,
  updated_at               timestamptz not null default now(),
  constraint chk_hiku_runtime_state_singleton check (singleton),
  constraint chk_hiku_runtime_state_halt check (
    not halted or (halted_at is not null and halted_reason is not null)
  ),
  constraint chk_hiku_runtime_state_halted_reason check (length(halted_reason) between 1 and 500),
  constraint chk_hiku_runtime_state_login check (
    login_state in ('unknown', 'ok', 'expired', 'model_unavailable', 'limited')
  ),
  constraint chk_hiku_runtime_state_token_age check (token_age_days >= 0),
  constraint chk_hiku_runtime_state_allowance check (allowance_utilization between 0 and 10),
  constraint chk_hiku_runtime_state_text check (
    (brain_version is null or length(brain_version) between 1 and 100)
    and (allowance_type is null or length(allowance_type) between 1 and 64)
    and (allowance_overage_status is null or length(allowance_overage_status) between 1 and 64)
  )
);

insert into screening_v2.hiku_runtime_state (singleton) values (true) on conflict (singleton) do nothing;

-- ═══════════════════════════════════════════════════════════════════════
-- §6 Access: row level security on, no policy, service_role select / insert / update / delete only
-- ═══════════════════════════════════════════════════════════════════════
alter table screening_v2.hiku_conversations enable row level security;
revoke all on screening_v2.hiku_conversations from public, anon, authenticated;
revoke all on screening_v2.hiku_conversations from service_role;
grant select, insert, update, delete on screening_v2.hiku_conversations to service_role;

alter table screening_v2.hiku_messages enable row level security;
revoke all on screening_v2.hiku_messages from public, anon, authenticated;
revoke all on screening_v2.hiku_messages from service_role;
grant select, insert, update, delete on screening_v2.hiku_messages to service_role;

alter table screening_v2.hiku_turns enable row level security;
revoke all on screening_v2.hiku_turns from public, anon, authenticated;
revoke all on screening_v2.hiku_turns from service_role;
grant select, insert, update, delete on screening_v2.hiku_turns to service_role;

alter table screening_v2.hiku_turn_steps enable row level security;
revoke all on screening_v2.hiku_turn_steps from public, anon, authenticated;
revoke all on screening_v2.hiku_turn_steps from service_role;
grant select, insert, update, delete on screening_v2.hiku_turn_steps to service_role;

alter table screening_v2.hiku_tool_calls enable row level security;
revoke all on screening_v2.hiku_tool_calls from public, anon, authenticated;
revoke all on screening_v2.hiku_tool_calls from service_role;
grant select, insert, update, delete on screening_v2.hiku_tool_calls to service_role;

alter table screening_v2.hiku_pending_actions enable row level security;
revoke all on screening_v2.hiku_pending_actions from public, anon, authenticated;
revoke all on screening_v2.hiku_pending_actions from service_role;
grant select, insert, update, delete on screening_v2.hiku_pending_actions to service_role;

alter table screening_v2.hiku_test_windows enable row level security;
revoke all on screening_v2.hiku_test_windows from public, anon, authenticated;
revoke all on screening_v2.hiku_test_windows from service_role;
grant select, insert, update, delete on screening_v2.hiku_test_windows to service_role;

alter table screening_v2.hiku_attachments enable row level security;
revoke all on screening_v2.hiku_attachments from public, anon, authenticated;
revoke all on screening_v2.hiku_attachments from service_role;
grant select, insert, update, delete on screening_v2.hiku_attachments to service_role;

alter table screening_v2.hiku_reports enable row level security;
revoke all on screening_v2.hiku_reports from public, anon, authenticated;
revoke all on screening_v2.hiku_reports from service_role;
grant select, insert, update, delete on screening_v2.hiku_reports to service_role;

alter table screening_v2.hiku_runtime_state enable row level security;
revoke all on screening_v2.hiku_runtime_state from public, anon, authenticated;
revoke all on screening_v2.hiku_runtime_state from service_role;
grant select, insert, update, delete on screening_v2.hiku_runtime_state to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- §7 Functions
-- ═══════════════════════════════════════════════════════════════════════

-- Appends one message. The chat row is locked first (FOR NO KEY UPDATE), so seq is allocated in commit
-- order (a long-poll that has read seq N never misses a later-committed N-1), and a repeated
-- client_message_id, checked under that lock, returns the stored message instead of a second one. An
-- archived chat is refused (SQLSTATE 55000, hiku_conversation_archived); an empty or whitespace-only
-- body is refused by chk_hiku_messages_body_blank.
create or replace function screening_v2.hiku_append_message(
  p_conversation_id   uuid,
  p_author            text,
  p_kind              text,
  p_body              text,
  p_card              jsonb,
  p_turn_id           uuid,
  p_client_message_id uuid
)
returns table (message_id uuid, seq bigint, inserted boolean)
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
#variable_conflict use_column
declare
  v_seq    bigint;
  v_id     uuid;
  v_status text;
begin
  -- FOR NO KEY UPDATE: it still conflicts with itself (two appends to one chat queue here until the
  -- first commits, so seq stays in commit order) but not with the FOR KEY SHARE that inserting a turn
  -- or a message takes for its key, so an append never blocks hiku_enqueue_turn.
  select c.status into v_status
    from screening_v2.hiku_conversations c where c.id = p_conversation_id for no key update;
  if not found then
    raise exception 'hiku_conversation_not_found' using errcode = 'P0002';
  end if;
  if v_status <> 'active' then
    raise exception 'hiku_conversation_archived' using errcode = '55000';
  end if;
  if p_client_message_id is not null then
    select m.id, m.seq into v_id, v_seq
      from screening_v2.hiku_messages m
     where m.conversation_id = p_conversation_id and m.client_message_id = p_client_message_id;
    if found then
      return query select v_id, v_seq, false;
      return;
    end if;
  end if;
  update screening_v2.hiku_conversations c
     set last_seq = c.last_seq + 1, last_message_at = now()
   where c.id = p_conversation_id
  returning c.last_seq into v_seq;
  insert into screening_v2.hiku_messages
    (conversation_id, seq, author, kind, body, card, turn_id, client_message_id)
  values (p_conversation_id, v_seq, p_author, p_kind, p_body, p_card, p_turn_id, p_client_message_id)
  returning id into v_id;
  return query select v_id, v_seq, true;
end;
$$;

-- Inserts a queued turn, refusing when the chat already has an active turn, the user already has
-- p_user_queued_max live queued turns, or the queue holds p_queue_max live turns. Serialised with the
-- slot claim by one advisory transaction lock. Answers: queued | exists | busy_conversation | busy_user
-- | queue_full.
create or replace function screening_v2.hiku_enqueue_turn(
  p_turn_id          uuid,
  p_conversation_id  uuid,
  p_user_id          uuid,
  p_trigger          text,
  p_model_requested  text,
  p_effort_requested text,
  p_prompt_sha       text,
  p_machine          text,
  p_lease_seconds    integer,
  p_queue_max        integer,
  p_user_queued_max  integer
)
returns text
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_turn_id is null or p_conversation_id is null or p_user_id is null or p_machine is null
     or p_lease_seconds is null or p_lease_seconds not between 10 and 600
     or p_queue_max is null or p_queue_max not between 1 and 100
     or p_user_queued_max is null or p_user_queued_max not between 1 and 10 then
    raise exception 'hiku_enqueue_turn: invalid argument' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('screening_v2.hiku_turn_slots', 0));

  if exists (select 1 from screening_v2.hiku_turns t where t.id = p_turn_id) then
    return 'exists';
  end if;
  if exists (
    select 1 from screening_v2.hiku_turns t
     where t.conversation_id = p_conversation_id and t.state in ('queued', 'running')
  ) then
    return 'busy_conversation';
  end if;
  if (select count(*) from screening_v2.hiku_turns t
       where t.user_id = p_user_id and t.state = 'queued' and t.lease_until > now()) >= p_user_queued_max then
    return 'busy_user';
  end if;
  if (select count(*) from screening_v2.hiku_turns t
       where t.state = 'queued' and t.lease_until > now()) >= p_queue_max then
    return 'queue_full';
  end if;

  -- created_at is the queue position: read from the clock AFTER the advisory lock was granted, so
  -- first in, first out follows the order in which enqueues took the lock (now() is the transaction's
  -- start, which can be earlier than a competitor that locked first).
  insert into screening_v2.hiku_turns
    (id, conversation_id, user_id, trigger, state, model_requested, effort_requested, prompt_sha,
     machine_id, lease_until, created_at)
  values
    (p_turn_id, p_conversation_id, p_user_id, p_trigger, 'queued', p_model_requested, p_effort_requested,
     p_prompt_sha, p_machine, now() + make_interval(secs => p_lease_seconds), clock_timestamp());
  return 'queued';
end;
$$;

-- The request-slot claim. A queued turn owned by p_machine becomes running only when, counting running
-- turns whose lease is still live: fewer than p_global_max run, fewer than p_user_max run for its user,
-- none runs in its chat, and no older live queued turn that could run (its user under p_user_max) is
-- ahead of it (first in, first out). A released turn (any finished state) or an expired lease frees its
-- slot at once. All claims and enqueues are serialised by one advisory transaction lock, so interleaved
-- callers can never overshoot a limit. Answers: claimed | busy_global | busy_user | busy_conversation |
-- behind_queue | not_found | not_owner | not_queued. Calling it again for a turn this machine already
-- runs with a live lease answers claimed and renews the lease.
create or replace function screening_v2.hiku_claim_turn_slot(
  p_turn_id       uuid,
  p_machine       text,
  p_lease_seconds integer,
  p_global_max    integer,
  p_user_max      integer
)
returns text
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
declare
  v_turn screening_v2.hiku_turns%rowtype;
begin
  if p_turn_id is null or p_machine is null
     or p_lease_seconds is null or p_lease_seconds not between 10 and 600
     or p_global_max is null or p_global_max not between 1 and 50
     or p_user_max is null or p_user_max not between 1 and 10 then
    raise exception 'hiku_claim_turn_slot: invalid argument' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('screening_v2.hiku_turn_slots', 0));

  select * into v_turn from screening_v2.hiku_turns t where t.id = p_turn_id for update;
  if not found then
    return 'not_found';
  end if;
  if v_turn.machine_id <> p_machine then
    return 'not_owner';
  end if;
  if v_turn.state = 'running' and v_turn.lease_until > now() then
    update screening_v2.hiku_turns t
       set lease_until = greatest(t.lease_until, now() + make_interval(secs => p_lease_seconds))
     where t.id = p_turn_id;
    return 'claimed';
  end if;
  if v_turn.state <> 'queued' or v_turn.lease_until <= now() then
    return 'not_queued';
  end if;

  if exists (
    select 1 from screening_v2.hiku_turns t
     where t.conversation_id = v_turn.conversation_id and t.state = 'running' and t.id <> p_turn_id
  ) then
    return 'busy_conversation';
  end if;
  if (select count(*) from screening_v2.hiku_turns t
       where t.state = 'running' and t.lease_until > now()) >= p_global_max then
    return 'busy_global';
  end if;
  if (select count(*) from screening_v2.hiku_turns t
       where t.user_id = v_turn.user_id and t.state = 'running' and t.lease_until > now()) >= p_user_max then
    return 'busy_user';
  end if;
  if exists (
    select 1 from screening_v2.hiku_turns q
     where q.state = 'queued' and q.lease_until > now() and q.id <> p_turn_id
       and (q.created_at, q.id) < (v_turn.created_at, v_turn.id)
       and (select count(*) from screening_v2.hiku_turns r
             where r.user_id = q.user_id and r.state = 'running' and r.lease_until > now()) < p_user_max
  ) then
    return 'behind_queue';
  end if;

  update screening_v2.hiku_turns t
     set state = 'running',
         started_at = coalesce(t.started_at, now()),
         lease_until = now() + make_interval(secs => p_lease_seconds)
   where t.id = p_turn_id;
  return 'claimed';
end;
$$;

-- Extends the lease of an active turn this machine holds, only while the lease is still live (an expired
-- lease may already have given its slot away; the engine then stops the turn). Answers true when renewed.
create or replace function screening_v2.hiku_renew_turn_lease(
  p_turn_id       uuid,
  p_machine       text,
  p_lease_seconds integer
)
returns boolean
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
begin
  if p_lease_seconds is null or p_lease_seconds not between 10 and 600 then
    raise exception 'hiku_renew_turn_lease: invalid argument' using errcode = '22023';
  end if;
  update screening_v2.hiku_turns t
     set lease_until = greatest(t.lease_until, now() + make_interval(secs => p_lease_seconds))
   where t.id = p_turn_id and t.machine_id = p_machine
     and t.state in ('queued', 'running') and t.lease_until > now();
  return found;
end;
$$;

-- Confirms or declines a pending action exactly once (design section 4). The row is locked; another
-- user's action answers not_found (the route's 404). A decided action answers already_decided (409). A
-- confirmation past expires_at marks the action expired and answers expired (410); a confirmation whose
-- preview hash differs from the stored one answers hash_mismatch and changes nothing. Declining needs no
-- hash (a button, or a new message in the chat). Executing, and the executed / failed / superseded states
-- after confirmed, belong to the API.
create or replace function screening_v2.hiku_decide_pending_action(
  p_action_id    uuid,
  p_user_id      uuid,
  p_decision     text,
  p_decided_by   text,
  p_preview_hash text
)
returns text
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
declare
  v_action screening_v2.hiku_pending_actions%rowtype;
  v_now    timestamptz;
begin
  if p_decision is null or p_decision not in ('confirm', 'decline')
     or (p_decision = 'confirm' and p_decided_by is distinct from 'button')
     or (p_decision = 'decline' and (p_decided_by is null or p_decided_by not in ('button', 'new_message'))) then
    raise exception 'hiku_decide_pending_action: invalid argument' using errcode = '22023';
  end if;

  select * into v_action from screening_v2.hiku_pending_actions a where a.id = p_action_id for update;
  if not found or v_action.user_id is distinct from p_user_id then
    return 'not_found';
  end if;
  if v_action.state <> 'pending' then
    return 'already_decided';
  end if;
  -- The wall clock at this moment, after the row lock: not now(), which is the transaction's start and
  -- would let a card be confirmed after its expiry inside a long transaction.
  v_now := clock_timestamp();
  if v_action.expires_at <= v_now then
    update screening_v2.hiku_pending_actions a
       set state = 'expired', decided_by = 'expiry', decided_at = v_now
     where a.id = p_action_id;
    return 'expired';
  end if;
  if p_decision = 'confirm' then
    if p_preview_hash is distinct from v_action.preview_hash then
      return 'hash_mismatch';
    end if;
    update screening_v2.hiku_pending_actions a
       set state = 'confirmed', decided_by = 'button', decided_at = v_now
     where a.id = p_action_id;
    return 'confirmed';
  end if;
  update screening_v2.hiku_pending_actions a
     set state = 'declined', decided_by = p_decided_by, decided_at = v_now
   where a.id = p_action_id;
  return 'declined';
end;
$$;

-- GUARD (see the header): a card is born pending and undecided, what was shown and confirmed is frozen,
-- the state moves forward only along the decision graph, the decision is frozen once made, and a
-- confirmed-or-later row is not deleted before its intended 400-day retention. Raises SQLSTATE P0001
-- with one of the messages hiku_pending_action_insert_not_pending | hiku_pending_action_frozen_column |
-- hiku_pending_action_bad_transition | hiku_pending_action_decision_frozen |
-- hiku_pending_action_delete_refused.
create or replace function screening_v2.hiku_pending_actions_guard()
returns trigger
language plpgsql
set search_path = pg_catalog, screening_v2
as $$
begin
  if tg_op = 'INSERT' then
    if new.state is distinct from 'pending' or new.decided_by is not null or new.decided_at is not null
       or new.result is not null or not (new.expires_at > new.created_at) then
      raise exception 'hiku_pending_action_insert_not_pending: a pending action is inserted pending, undecided, without a result and expiring after it was created'
        using errcode = 'P0001';
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    if old.state in ('confirmed', 'executed', 'failed', 'superseded')
       and old.created_at > now() - interval '400 days' then
      raise exception 'hiku_pending_action_delete_refused: % action % is part of the action record', old.state, old.id
        using errcode = 'P0001';
    end if;
    return old;
  end if;

  if new.tool_call_id is distinct from old.tool_call_id
     or new.conversation_id is distinct from old.conversation_id
     or new.user_id is distinct from old.user_id
     or new.tool is distinct from old.tool
     or new.args is distinct from old.args
     or new.args_hash is distinct from old.args_hash
     or new.preview is distinct from old.preview
     or new.preview_hash is distinct from old.preview_hash
     or new.expires_at is distinct from old.expires_at
     or new.created_at is distinct from old.created_at then
    raise exception 'hiku_pending_action_frozen_column: action %', old.id using errcode = 'P0001';
  end if;
  if new.state is distinct from old.state and not (
       (old.state = 'pending' and new.state in ('confirmed', 'declined', 'expired'))
       or (old.state = 'confirmed' and new.state in ('executed', 'failed', 'superseded'))
     ) then
    raise exception 'hiku_pending_action_bad_transition: % -> % (action %)', old.state, new.state, old.id
      using errcode = 'P0001';
  end if;
  if old.state <> 'pending'
     and (new.decided_by is distinct from old.decided_by or new.decided_at is distinct from old.decided_at) then
    raise exception 'hiku_pending_action_decision_frozen: action %', old.id using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- On the new table only (created above in this file); CREATE OR REPLACE, never drop + create.
create or replace trigger trg_hiku_pending_actions_guard
  before insert or update or delete on screening_v2.hiku_pending_actions
  for each row execute function screening_v2.hiku_pending_actions_guard();

-- Today's Hiku usage for the budgets of ruling R17 (per user per IST day 100 steps or 5 estimated USD;
-- for everyone 300 steps or 15 estimated USD): steps and summed per-step cost estimates since midnight
-- IST of p_at, for p_user_id and for everyone. Both sums are index-only range scans.
create or replace function screening_v2.hiku_budget_usage(p_user_id uuid, p_at timestamptz default now())
returns table (
  day_start       timestamptz,
  day_end         timestamptz,
  user_steps      bigint,
  user_cost_usd   numeric,
  global_steps    bigint,
  global_cost_usd numeric
)
language sql
stable
set search_path = pg_catalog, screening_v2
as $$
  with d as (
    select (date_trunc('day', p_at at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') as s
  )
  select d.s,
         d.s + interval '1 day',
         (select count(*) from screening_v2.hiku_turn_steps x
           where x.user_id = p_user_id and x.created_at >= d.s and x.created_at < d.s + interval '1 day'),
         (select coalesce(sum(x.cost_estimate_usd), 0) from screening_v2.hiku_turn_steps x
           where x.user_id = p_user_id and x.created_at >= d.s and x.created_at < d.s + interval '1 day'),
         (select count(*) from screening_v2.hiku_turn_steps x
           where x.created_at >= d.s and x.created_at < d.s + interval '1 day'),
         (select coalesce(sum(x.cost_estimate_usd), 0) from screening_v2.hiku_turn_steps x
           where x.created_at >= d.s and x.created_at < d.s + interval '1 day')
    from d
$$;

revoke all on function screening_v2.hiku_append_message(uuid, text, text, text, jsonb, uuid, uuid)
  from public, anon, authenticated;
grant execute on function screening_v2.hiku_append_message(uuid, text, text, text, jsonb, uuid, uuid)
  to service_role;
revoke all on function screening_v2.hiku_enqueue_turn(uuid, uuid, uuid, text, text, text, text, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.hiku_enqueue_turn(uuid, uuid, uuid, text, text, text, text, text, integer, integer, integer)
  to service_role;
revoke all on function screening_v2.hiku_claim_turn_slot(uuid, text, integer, integer, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.hiku_claim_turn_slot(uuid, text, integer, integer, integer)
  to service_role;
revoke all on function screening_v2.hiku_renew_turn_lease(uuid, text, integer)
  from public, anon, authenticated;
grant execute on function screening_v2.hiku_renew_turn_lease(uuid, text, integer)
  to service_role;
revoke all on function screening_v2.hiku_decide_pending_action(uuid, uuid, text, text, text)
  from public, anon, authenticated;
grant execute on function screening_v2.hiku_decide_pending_action(uuid, uuid, text, text, text)
  to service_role;
revoke all on function screening_v2.hiku_budget_usage(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function screening_v2.hiku_budget_usage(uuid, timestamptz)
  to service_role;
-- Only the trigger calls it.
revoke all on function screening_v2.hiku_pending_actions_guard()
  from public, anon, authenticated;

-- ═══════════════════════════════════════════════════════════════════════
-- §8 Comments
-- ═══════════════════════════════════════════════════════════════════════
comment on table screening_v2.hiku_conversations is
  'Ask Hiku (M047): one chat, owned by one staff member. Intended retention 180 days after '
  'last_message_at (its messages, turns, steps and attachments go with it); no deletion job exists yet. '
  'role_id, mapping_id and test_candidate_id are ids only (no key, see 0196). Service role only.';
comment on column screening_v2.hiku_conversations.last_seq is
  'The last hiku_messages.seq allocated in this chat; advanced only by hiku_append_message under this '
  'row''s lock.';
comment on column screening_v2.hiku_conversations.digest_opt_in is
  'The morning digest checkbox on the go-live card (design section 7); unchecked by default (R2, Q7).';
comment on column screening_v2.hiku_conversations.digest_last_posted_on is
  'IST date of the last digest posted in this chat (at most one per chat per day).';
comment on table screening_v2.hiku_messages is
  'Ask Hiku: the messages of a chat in strict sequence (seq, allocated by hiku_append_message in commit '
  'order; the long-poll reads seq > after). Body is staff-written chat text or Hiku''s reply; cards are '
  'built by the server. client_message_id makes a user''s post idempotent. Goes with its chat.';
comment on table screening_v2.hiku_turns is
  'Ask Hiku: one engine turn. queued -> running (hiku_claim_turn_slot) -> done | failed | interrupted | '
  'cancelled | awaiting_confirmation. machine_id holds the request slot while lease_until is live; an '
  'expired lease frees it. One active turn per chat. Goes with its chat.';
comment on column screening_v2.hiku_turns.effort_requested is
  'The --effort passed to the CLI; no event reports the effort used (R16).';
comment on column screening_v2.hiku_turns.cancel_requested_at is
  'Set by the cancel route on any machine; the machine running the turn checks it between steps.';
comment on table screening_v2.hiku_turn_steps is
  'Ask Hiku: one model step of a turn (R13: is_error from result.is_error), with the CLI''s cost '
  'estimate, tokens, safety stops (R18) and the allowance reading it returned (R18, R24). Budgets per IST '
  'day sum these rows (hiku_budget_usage). Goes with its turn.';
comment on table screening_v2.hiku_tool_calls is
  'Ask Hiku: the action record, one row per tool call. args are stored redacted (redactForAudit); the '
  'wrapped route writes its own audit_events row. class is null only for a refused unknown tool. No key '
  'to a chat or a turn, so it outlives them. Intended retention 400 days after started_at; no deletion '
  'job exists yet.';
comment on table screening_v2.hiku_pending_actions is
  'Ask Hiku: a live action waiting for its confirmation card (design section 4). Single use: '
  'hiku_decide_pending_action moves pending to confirmed or declined once and never after expires_at. '
  'args are the canonical arguments executed on confirm (tool arguments; no candidate personal data). One '
  'pending card per chat. trg_hiku_pending_actions_guard admits only undecided pending inserts, freezes '
  'what was shown, allows only forward decisions and refuses deleting a confirmed-or-later row before its '
  'retention. Intended retention 400 '
  'days after created_at; no deletion job exists yet.';
comment on table screening_v2.hiku_test_windows is
  'Ask Hiku: a guided test call''s window on one mapping (design 2.3). One open window per mapping. R1: '
  'only an engagement on this mapping created after opened_at for an application other than the user''s '
  'closes it as closed_other_seen; a mapping that already has other candidates'' engagements is refused '
  'before a window opens, so baseline_others is always 0. Intended retention 400 days after opened_at; '
  'no deletion job exists yet.';
comment on table screening_v2.hiku_attachments is
  'Ask Hiku: a job description uploaded into a chat that scanned clean (nothing is stored otherwise), '
  'with its extracted text (at most 100,000 characters). Goes with its chat.';
comment on table screening_v2.hiku_reports is
  'Ask Hiku: a report''s numbers as built from the source routes (aggregates only, no candidate list). '
  'Cards and exports are rendered from data, never from model text. Intended retention 400 days after '
  'generated_at; no deletion job exists yet.';
comment on table screening_v2.hiku_runtime_state is
  'Ask Hiku: one row. Automatic halt (cleared only by an admin route), the Claude sign-in state, brain '
  'health, credential expiry (R21) and the latest allowance reading (R18; R24: no new turn while '
  'allowance_using_overage).';
comment on function screening_v2.hiku_append_message(uuid, text, text, text, jsonb, uuid, uuid) is
  'Appends a message to a Hiku chat under the chat''s row lock (seq in commit order); a repeated '
  'client_message_id returns the stored message (inserted false).';
comment on function screening_v2.hiku_enqueue_turn(uuid, uuid, uuid, text, text, text, text, text, integer, integer, integer) is
  'Inserts a queued Hiku turn within the queue, per-user and per-chat limits; serialised with the slot '
  'claim. Answers queued | exists | busy_conversation | busy_user | queue_full.';
comment on function screening_v2.hiku_claim_turn_slot(uuid, text, integer, integer, integer) is
  'Atomic Hiku request-slot claim: global, per-user and per-chat limits over live leases, first in first '
  'out. Answers claimed | busy_global | busy_user | busy_conversation | behind_queue | not_found | '
  'not_owner | not_queued.';
comment on function screening_v2.hiku_renew_turn_lease(uuid, text, integer) is
  'Extends a live lease of an active Hiku turn held by the calling machine; false when it was not live.';
comment on function screening_v2.hiku_decide_pending_action(uuid, uuid, text, text, text) is
  'Confirms or declines a pending Hiku action exactly once. Answers confirmed | declined | not_found | '
  'already_decided | expired | hash_mismatch.';
comment on function screening_v2.hiku_pending_actions_guard() is
  'Trigger function of trg_hiku_pending_actions_guard: undecided pending inserts only, frozen shown columns, '
  'forward-only decisions, frozen decision, no early delete of a confirmed-or-later action.';
comment on column screening_v2.hiku_turn_steps.allowance_utilization is
  'rate_limit_event.utilization as the CLI reported it (normally 0 to 1). Stored as reported up to 10 so a '
  'reading above 1 never stops a step row (and its cost) being recorded; the API clamps it for display.';
comment on column screening_v2.hiku_runtime_state.allowance_utilization is
  'The latest rate_limit_event.utilization as reported (normally 0 to 1, stored up to 10); the API clamps '
  'it for display and refuses new turns at or above HIKU_ALLOWANCE_STOP_AT (R18).';
comment on function screening_v2.hiku_budget_usage(uuid, timestamptz) is
  'Hiku steps and estimated USD since midnight IST, for one user and for everyone (R17 budgets).';

notify pgrst, 'reload schema';
