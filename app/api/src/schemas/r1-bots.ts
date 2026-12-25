/**
 * Structured Lexy bots: the request schemas of the builder API and the worker's ledger
 * (design v3, sections 3.2 and 3.3).
 *
 * The script and scorecard contracts live in `lib/r1/structured/script.ts` and `scorecard.ts`
 * (slice S2); this module only imports them. `LedgerV1` is the worker's per-session record
 * (`r1_structured_runs.ledger`); the scoring slice (S7) reads it from here.
 */
import { z } from 'zod';
import { Depth, R1_STRUCTURED_SAFETY_STOP_MINUTES, TOPIC_ID, TopicKind } from '../lib/r1/structured/script.js';
import { ScorecardV1 } from '../lib/r1/structured/scorecard.js';

export { ScriptV1 } from '../lib/r1/structured/script.js';
export { ScorecardV1 } from '../lib/r1/structured/scorecard.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Sha = z.string().regex(/^[a-f0-9]{64}$/);

// ---------------------------------------------------------------------------------------------
// Path and query parameters
// ---------------------------------------------------------------------------------------------

export const botIdParamSchema = z.object({ id: z.string().regex(UUID_RE) });

/** An Ashby job id as `r1_bot_job_attachments.external_job_id` allows it (1..256). */
export const ExternalJobId = z.string().min(1).max(256).regex(/^[^\s/?#]+$/);

export const botJobParamSchema = z.object({ id: z.string().regex(UUID_RE), externalJobId: ExternalJobId });
export const jobParamSchema = z.object({ externalJobId: ExternalJobId });

export const listBotsQuerySchema = z.object({ archived: z.enum(['0', '1']).optional() }).strict();
export const detachQuerySchema = z.object({ keep_booked: z.enum(['0', '1']).optional() }).strict();
export const calibrationQuerySchema = z.object({ limit: z.string().regex(/^[1-9][0-9]{0,2}$/).optional() }).strict();
export const suggestQuerySchema = z.object({ candidate_id: z.string().regex(UUID_RE) }).strict();

// ---------------------------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------------------------

/** A bot's name: 1..80 characters after trimming (`chk_r1_bots_name`). */
export const BotName = z.string().trim().min(1).max(80);

export const createBotSchema = z.object({
  name: BotName,
  bot_type: z.literal('structured'),
}).strict();

/**
 * The Settings tab (1.1 step 6). `max_minutes` is retired (no time pressure, 2026-12-25): optional, an
 * integer 1..60 when present (so the dashboard live today, which sends 10..30, keeps saving), and
 * IGNORED: the API always stores 30.
 */
export const BotSettings = z.object({
  name: BotName,
  role_name: z.string().max(120),
  max_minutes: z.number().int().min(1).max(R1_STRUCTURED_SAFETY_STOP_MINUTES).optional(),
  job_description: z.string().max(6000),
  candidate_facts: z.string().max(2000),
}).strict();
export type BotSettingsValue = z.infer<typeof BotSettings>;

/**
 * Autosave. `script` and `scorecard` are checked by the S2 draft rules (`validateDraft`) in the
 * route, which reports paths and codes the editor understands; here they only have to be objects.
 */
export const saveDraftSchema = z.object({
  revision: z.number().int().min(1),
  script: z.record(z.string(), z.unknown()),
  scorecard: z.record(z.string(), z.unknown()),
  settings: BotSettings,
}).strict();

export const publishSchema = z.object({
  revision: z.number().int().min(1),
  go_live: z.boolean(),
}).strict();

export const revisionSchema = z.object({ revision: z.number().int().min(1) }).strict();

export const setStatusSchema = z.object({ status: z.literal('draft') }).strict();

export const emptyBodySchema = z.object({}).strict();

export const duplicateSchema = z.object({ name: BotName.optional() }).strict();

/** What a generation reads of a topic: the text itself, never a revision (m5). Other keys are dropped. */
export const GenerateTopic = z.object({
  title: z.string().max(80),
  kind: TopicKind,
  requirements: z.string().max(1500),
});

export const generateQuestionSchema = z.object({
  topic: GenerateTopic,
  section_goal: z.string().max(600).default(''),
  role_name: z.string().max(120).default(''),
  job_description: z.string().max(6000).default(''),
}).strict();

export const generateLevelsSchema = z.object({
  topic: GenerateTopic,
  section_goal: z.string().max(600).default(''),
}).strict();

export const attachJobSchema = z.object({
  external_job_id: ExternalJobId,
  replace: z.boolean().optional(),
}).strict();

export const calibrationPreviewSchema = z.object({ scorecard: ScorecardV1 }).strict();

// ---------------------------------------------------------------------------------------------
// The worker's ledger (3.3)
// ---------------------------------------------------------------------------------------------

export const TopicStatus = z.enum([
  'covered', 'partial', 'declined', 'unanswered', 'skipped_time', 'skipped_gate', 'not_reached', 'ended_early',
]);

export const LedgerTopicFlag = z.enum([
  'judge_fallback', 'not_understood', 'injection_attempt', 'time_cut', 'candidate_question', 'held_turns', 'reply_lost',
]);

/**
 * The longest `interview_seconds` and topic `seconds` a ledger may carry (no time pressure): above the
 * structured worker's residency (4680 s), so a 60-minute interview with holds and the closing fits.
 * Was 2200 / 1800 while bots had a 30-minute maximum.
 */
export const LEDGER_SECONDS_MAX = 4800;

export const LedgerV1 = z.object({
  schema: z.literal(1),
  bot_version_id: z.string().uuid(),
  content_sha: Sha,
  interview_seconds: z.number().min(0).max(LEDGER_SECONDS_MAX),
  end_reason: z.enum(['completed', 'time', 'gate_failed', 'candidate_end', 'candidate_left', 'silence', 'system']).nullable(),
  rated_part_reached: z.boolean(),
  gate: z.object({
    status: z.enum(['not_run', 'passed', 'failed']),
    failed_topic_id: z.string().regex(TOPIC_ID).nullable(),
    confirmed: z.boolean(),
    heard: z.string().max(120).nullable(),
  }).strict(),
  topics: z.array(z.object({
    topic_id: z.string().regex(TOPIC_ID),
    block: z.enum(['intro', 'qualify', 'core', 'wrapup']),
    status: TopicStatus,
    question_source: z.enum(['typed', 'generated', 'personalised']),
    depth_planned: Depth,
    depth_used: Depth,
    follow_ups: z.number().int().min(0).max(8),
    rewordings: z.number().int().min(0).max(4),
    holds: z.number().int().min(0).max(6),
    first_turn: z.number().int().min(0).nullable(),
    last_turn: z.number().int().min(0).nullable(),
    seconds: z.number().min(0).max(LEDGER_SECONDS_MAX),
    live_gate: z.enum(['pass', 'fail', 'unclear']).nullable(),
    flags: z.array(LedgerTopicFlag).max(7),
  }).strict()).max(30),
  // `effective_minutes` retired in place: the new worker still sends 30 (so an older API accepts its
  // short interviews' ledgers), an older worker sends 10..30; optional, so a later worker may drop it.
  pacing: z.object({
    downgrades: z.number().int().min(0).max(30),
    skipped_for_time: z.number().int().min(0).max(30),
    effective_minutes: z.number().int().min(10).max(R1_STRUCTURED_SAFETY_STOP_MINUTES).optional(),
  }).strict(),
  /**
   * Optional: the transcript turn indexes of Lexy lines whose words came from the model (the scoring
   * slice audits only those turns). Older workers do not send it; stored exactly as sent.
   */
  lexy_model_turns: z.array(z.number().int().min(0)).max(400).optional(),
}).strict();
export type LedgerV1Value = z.infer<typeof LedgerV1>;

/** The ledger's stored size bound (`chk_r1_structured_runs_ledger`, design m22). */
export const LEDGER_MAX_BYTES = 49_152;

/** The worker's ledger post. `ledger` is parsed with `LedgerV1` in the route (400 with its own code). */
export const ledgerPostSchema = z.object({
  room: z.string().regex(/^screening-[0-9a-f-]{36}$/i),
  seq: z.number().int().min(1).max(2_147_483_647),
  final: z.boolean(),
  ledger: z.unknown(),
}).strict();
