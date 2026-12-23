/**
 * Structured Lexy bots (slice S4) fixtures: users, ids, a publishable script, seeded worlds and the
 * fake model transport. Pure: imports only the S2 contract modules, never the app or the store, so
 * a test file's supabase mock can load before anything else.
 *
 * Everything here comes from the design (sections 2, 3, 6) or migration 0233. Route paths, methods
 * and request/answer field names that the design does NOT fix live in the helper block at the top
 * of each test file, not here.
 */
import { vi } from 'vitest';
import type { AuthUser } from '../../lib/auth.js';
import { ScriptV1, type ScriptV1Value, type TopicValue } from '../../lib/r1/structured/script.js';
import { defaultScorecard, type ScorecardV1Value } from '../../lib/r1/structured/scorecard.js';
import { contentSha, scorecardSha } from '../../lib/r1/structured/canonical.js';
import type { Row } from './r1-bots-fake-db.js';

// ---------------------------------------------------------------------------------------------
// Users and auth
// ---------------------------------------------------------------------------------------------

export const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAwMSIsImFhbCI6ImFhbDIifQ.signature';
export const AUTH = { Authorization: `Bearer ${JWT}` };

const user = (id: string, email: string, appRole: AuthUser['appRole']): AuthUser => ({
  id, email, aal: 'aal2', active: true, appRole, orgId: 'org-0000-0000-0000-000000000001',
});
export const ADMIN = user('a0000000-0000-4000-8000-000000000001', 'admin@example.com', 'admin');
export const INT1 = user('a0000000-0000-4000-8000-000000000002', 'int.one@example.com', 'interviewer');
export const INT2 = user('a0000000-0000-4000-8000-000000000003', 'int.two@example.com', 'interviewer');
export const VIEWER = user('a0000000-0000-4000-8000-000000000004', 'viewer@example.com', 'viewer');

// ---------------------------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------------------------

export const BOT_A = 'b0000000-0000-4000-8000-00000000000a'; // owned by INT1
export const BOT_B = 'b0000000-0000-4000-8000-00000000000b'; // owned by INT2
export const BOT_C = 'b0000000-0000-4000-8000-00000000000c'; // spare
export const JOB_1 = 'ashby-job-0001';
export const JOB_2 = 'ashby-job-0002';
export const JOB_UNMAPPED = 'ashby-job-9999';
export const FUTURE = '2099-01-01T00:00:00.000Z';
export const PAST = '2020-01-01T00:00:00.000Z';

export const WORKER_SECRET = 'w'.repeat(44);

// ---------------------------------------------------------------------------------------------
// Scripts and scorecards (design 2.3)
// ---------------------------------------------------------------------------------------------

export const TOPIC_CORE_1 = 't_core000001';
export const TOPIC_CORE_2 = 't_core000002';
export const TOPIC_WRAP = 't_wrap000001';
export const SECTION_1 = 's_sect000001';

export function topic(over: Partial<TopicValue> & { id: string }): TopicValue {
  return {
    kind: 'competency', title: 'System design', requirements: 'Designs and ships reliable services at scale.',
    pass_rule: '', question: { mode: 'typed', text: 'Tell me about a system you designed and how you kept it reliable?', from_sha: null },
    personalise: false, depth: 'probing', levels: null, ...over,
  };
}

/** A script that passes every publish rule (checked by each suite's sanity test). */
export function validScript(): ScriptV1Value {
  return ScriptV1.parse({
    schema: 1,
    intro: {
      intro_text: "I'll be talking with you today about the Applied AI Engineer role, and your background.",
      small_talk: true,
      topics: [],
    },
    qualifications: { topics: [] },
    core: {
      sections: [{
        id: SECTION_1, title: 'Experience', goal: 'Learn how the candidate builds production systems.',
        topics: [topic({ id: TOPIC_CORE_1 })],
      }],
    },
    wrapup: {
      topics: [topic({
        id: TOPIC_WRAP, kind: 'open_ended', title: 'Your questions', requirements: '', depth: 'minimal',
        question: { mode: 'typed', text: 'What would you like to ask me about the role or the team?', from_sha: null },
      })],
      answer_candidate_questions: true,
      closing_note: '',
    },
  });
}

export function validScorecard(script: ScriptV1Value = validScript()): ScorecardV1Value {
  return defaultScorecard(script);
}

/** The settings tab (design 1.1 step 6); `name` is the internal bot name. */
export interface BotSettings { name: string; role_name: string; max_minutes: number; job_description: string; candidate_facts: string }
export function validSettings(over: Partial<BotSettings> = {}): BotSettings {
  return { name: 'Applied AI screen', role_name: 'Applied AI Engineer', max_minutes: 30, job_description: '', candidate_facts: '', ...over };
}

export function spokenOf(bot: Row): { max_minutes: number; role_name: string; job_description: string; candidate_facts: string } {
  return { max_minutes: bot.max_minutes, role_name: bot.role_name, job_description: bot.job_description, candidate_facts: bot.candidate_facts };
}

// ---------------------------------------------------------------------------------------------
// Seeded rows
// ---------------------------------------------------------------------------------------------

export interface SeedBot {
  id: string;
  owner: string;
  name: string;
  status?: 'draft' | 'live' | 'archived';
  script?: ScriptV1Value;
  scorecard?: ScorecardV1Value;
  settings?: Partial<BotSettings>;
  revision?: number;
  valid?: boolean;
}

/** A bot row (and, for a live or archived bot, its version 1) exactly as 0233 stores them. */
export function seedBot(tables: Record<string, Row[]>, seed: SeedBot): Row {
  const script = seed.script ?? validScript();
  const scorecard = seed.scorecard ?? validScorecard(script);
  const settings = validSettings({ name: seed.name, ...seed.settings });
  const status = seed.status ?? 'draft';
  const bot: Row = {
    id: seed.id, name: settings.name, bot_type: 'structured', status, owner_id: seed.owner, max_minutes: settings.max_minutes,
    role_name: settings.role_name, job_description: settings.job_description, candidate_facts: settings.candidate_facts,
    draft_script: script, draft_scorecard: scorecard, draft_revision: seed.revision ?? 3, draft_valid: seed.valid ?? true,
    latest_version_id: null, created_by: seed.owner, updated_by: seed.owner, created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z', archived_at: status === 'archived' ? '2026-12-02T10:00:00.000Z' : null,
    archived_by: status === 'archived' ? seed.owner : null,
  };
  (tables.r1_bots ??= []).push(bot);
  if (status !== 'draft') {
    const versionId = seed.id.replace(/^b/, 'c');
    const spoken = spokenOf(bot);
    (tables.r1_bot_versions ??= []).push({
      id: versionId, bot_id: seed.id, version: 1, schema_version: 1, script, scorecard, spoken,
      content_sha: contentSha({ script, scorecard, spoken }), scorecard_sha: scorecardSha(scorecard),
      created_by: seed.owner, created_at: '2026-12-01T11:00:00.000Z',
    });
    bot.latest_version_id = versionId;
  }
  return bot;
}

export function versionIdOf(botId: string): string { return botId.replace(/^b/, 'c'); }

/** A live (non-archived) Ashby mapping of the job, of either kind (0109, 0152). */
export function seedMapping(tables: Record<string, Row[]>, job: string, over: Row = {}): void {
  // The real column is `mapping_kind` (migration 0152); `kind` is kept as the short name callers pass.
  const row: Row = {
    id: `m-${job}`, provider: 'ashby', external_job_id: job, kind: 'r1_interview', status: 'enabled', label: `Job ${job}`,
    role_id: null, archived_at: null, created_at: '2026-11-01T00:00:00.000Z', ...over,
  };
  row.mapping_kind = row.mapping_kind ?? row.kind;
  (tables.ashby_job_mappings ??= []).push(row);
}

/**
 * A booked, unstarted round whose newest Meet booking's application belongs to `job` (the
 * `r1_structured_round_job` path: booking -> ashby_application_links.external_job_id).
 */
export function seedRound(tables: Record<string, Row[]>, id: string, job: string | null, over: Row = {}): Row {
  const round: Row = {
    id, candidate_id: over.candidate_id ?? 'cand-0000-0000-0000-000000000001', status: 'invited', kind: 'sales_r1',
    expires_at: FUTURE, starts_used: 0, attempts_allowed: 2, attempts_counted: 0, created_by: ADMIN.id,
    created_at: '2026-12-10T10:00:00.000Z', r1_bot_id: null, r1_bot_version_id: null, r1_bot_resolved_at: null,
    r1_bot_tie_source: null, ...over,
  };
  (tables.interview_rounds ??= []).push(round);
  if (job !== null) {
    const app = `app-${id}`;
    (tables.r1_meet_bookings ??= []).push({ id: `booking-${id}`, round_id: id, ashby_application_id: app, created_at: '2026-12-10T10:00:00.000Z' });
    (tables.ashby_application_links ??= []).push({ id: `link-${id}`, provider: 'ashby', external_application_id: app, external_job_id: job, candidate_id: round.candidate_id });
  }
  return round;
}

export function seedAttachment(tables: Record<string, Row[]>, botId: string, job: string): Row {
  const row = {
    id: `att-${botId}-${job}`, bot_id: botId, provider: 'ashby', external_job_id: job, job_label: `Job ${job}`,
    attached_by: ADMIN.id, attached_at: '2026-12-05T10:00:00.000Z', detached_at: null, detached_by: null,
  };
  (tables.r1_bot_job_attachments ??= []).push(row);
  return row;
}

// ---------------------------------------------------------------------------------------------
// The worker ledger (design 3.3 LedgerV1)
// ---------------------------------------------------------------------------------------------

export function validLedger(versionId: string, over: Row = {}): Row {
  return {
    schema: 1, bot_version_id: versionId, content_sha: 'a'.repeat(64), interview_seconds: 600, end_reason: null,
    rated_part_reached: true,
    gate: { status: 'not_run', failed_topic_id: null, confirmed: false, heard: null },
    topics: [{
      topic_id: TOPIC_CORE_1, block: 'core', status: 'covered', question_source: 'typed', depth_planned: 'probing',
      depth_used: 'probing', follow_ups: 1, rewordings: 0, holds: 0, first_turn: 4, last_turn: 9, seconds: 210,
      live_gate: null, flags: [],
    }],
    pacing: { downgrades: 0, skipped_for_time: 0, effective_minutes: 30 },
    ...over,
  };
}

// ---------------------------------------------------------------------------------------------
// The model (DeepSeek through global fetch, as r1-scorer-isolation.test.ts drives it)
// ---------------------------------------------------------------------------------------------

export interface ModelCall { body: string; prompt: string }

/** A DeepSeek chat-completions answer carrying `content`. */
export function modelAnswer(content: string, status = 200): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * Replace global fetch with a scripted model. `answers` is consumed in order; the last one repeats.
 * Every call's raw request body and the concatenated message text are recorded.
 */
export function stubModel(answers: Array<() => Response>): { calls: ModelCall[]; spy: { mockRestore(): void } } {
  const calls: ModelCall[] = [];
  let index = 0;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url: unknown, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    let prompt = body;
    try {
      const parsed = JSON.parse(body) as { messages?: Array<{ content?: unknown }> };
      prompt = (parsed.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
    } catch { /* keep the raw body */ }
    calls.push({ body, prompt });
    const answer = answers[Math.min(index, answers.length - 1)] as () => Response;
    index += 1;
    return answer();
  });
  return { calls, spy };
}
