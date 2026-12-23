/**
 * Structured Lexy bots: reads and the direct writes of `r1_bots` (design v3, sections 2.2, 2.5, 3.2).
 *
 * WHAT THE API MAY WRITE. `service_role` holds a column-level UPDATE grant on `r1_bots` for exactly
 * the draft and settings columns (`BOT_UPDATABLE_COLUMNS`, migration 0233 §90). Status, the latest
 * version and the archive fields change only inside the database functions (`r1_bot_publish`,
 * `r1_bot_set_status`, `r1_bot_archive`), so nothing here names them in an update. Every draft
 * write is conditional on `draft_revision` (autosave conflict, design 2.5) and moves it by one.
 *
 * Ownership mirrors Christy's agents (`routes/roles.ts`): an interviewer reads and writes only bots
 * whose `owner_id` is theirs; admin and viewer read every bot; only admin and the owner write. The
 * scope is passed in as `ownerId` (null = every bot), never decided here.
 */
import { contentSha, type SpokenSettings } from './canonical.js';
import { estimateMinutes, estimateOverLimit, estimateScript } from './estimate.js';
import type { ScorecardV1Value } from './scorecard.js';
import {
  validateDraft, validateForPublish, type PublishContext, type ScriptIssue, type ScriptV1Value,
} from './script.js';

/** The database client these helpers need (the shared Supabase client satisfies it). */
export interface StructuredDb {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from(table: string): any;
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

/** Thrown for a read the route must answer 503 for: never a guess. */
export class StructuredStoreError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'StructuredStoreError';
  }
}

/** The columns `service_role` may UPDATE on `r1_bots` (0233 §90, the column-level grant). */
export const BOT_UPDATABLE_COLUMNS = [
  'name', 'role_name', 'job_description', 'candidate_facts', 'max_minutes',
  'draft_script', 'draft_scorecard', 'draft_revision', 'draft_valid', 'updated_at', 'updated_by',
] as const;

export const BOT_COLUMNS = [
  'id', 'name', 'bot_type', 'status', 'owner_id', 'max_minutes', 'role_name', 'job_description', 'candidate_facts',
  'draft_script', 'draft_scorecard', 'draft_revision', 'draft_valid', 'latest_version_id',
  'created_by', 'updated_by', 'created_at', 'updated_at', 'archived_at', 'archived_by',
].join(',');

export const VERSION_SUMMARY_COLUMNS = 'id,bot_id,version,content_sha,scorecard_sha,created_by,created_at';
export const VERSION_COLUMNS = `${VERSION_SUMMARY_COLUMNS},schema_version,script,scorecard,spoken`;

export type BotStatus = 'draft' | 'live' | 'archived';

export interface BotRow {
  id: string;
  name: string;
  bot_type: 'structured';
  status: BotStatus;
  owner_id: string;
  max_minutes: number;
  role_name: string;
  job_description: string;
  candidate_facts: string;
  draft_script: unknown;
  draft_scorecard: unknown;
  draft_revision: number;
  draft_valid: boolean;
  latest_version_id: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  archived_by: string | null;
}

export interface VersionSummaryRow {
  id: string;
  bot_id: string;
  version: number;
  content_sha: string;
  scorecard_sha: string;
  created_by: string | null;
  created_at: string;
}

export interface VersionRow extends VersionSummaryRow {
  schema_version: number;
  script: unknown;
  scorecard: unknown;
  spoken: unknown;
}

/** The settings a draft write carries (the Settings tab). */
export interface DraftSettings {
  name: string;
  role_name: string;
  max_minutes: number;
  job_description: string;
  candidate_facts: string;
}

/** What a draft write stores: the next revision of script, scorecard and settings. */
export interface DraftWrite {
  settings: DraftSettings;
  script: unknown;
  scorecard: unknown;
  valid: boolean;
  actor: string;
}

/** `chk_r1_bots_draft_script` / `chk_r1_bots_draft_scorecard` (0233): octets of the stored JSON text. */
export const DRAFT_SCRIPT_MAX_BYTES = 262_144;
export const DRAFT_SCORECARD_MAX_BYTES = 32_768;

/**
 * The UTF-8 length of `value` as Postgres writes jsonb as text (`", "` between items, `": "` after
 * keys), which is what the column CHECKs measure. Strings and numbers as JSON writes them.
 */
export function jsonbTextBytes(value: unknown, depth = 0): number {
  if (depth > 64) return Number.POSITIVE_INFINITY;
  if (value === null || value === undefined) return 4;
  if (typeof value === 'string') return Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).length;
  if (Array.isArray(value)) {
    let total = 2 + Math.max(0, value.length - 1) * 2;
    for (const item of value) total += jsonbTextBytes(item, depth + 1);
    return total;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    let total = 2 + Math.max(0, entries.length - 1) * 2;
    for (const [key, item] of entries) total += Buffer.byteLength(JSON.stringify(key), 'utf8') + 2 + jsonbTextBytes(item, depth + 1);
    return total;
  }
  return 0;
}

/** True when any string (or key) in `value` holds U+0000, which jsonb and text columns refuse. */
export function hasNulCharacter(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof value === 'string') return value.includes('\u0000');
  if (Array.isArray(value)) return value.some((item) => hasNulCharacter(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .some(([key, item]) => key.includes('\u0000') || hasNulCharacter(item, depth + 1));
  }
  return false;
}

/** The spoken settings of a bot row, exactly as `r1_bot_publish` builds them from its columns. */
export function spokenOf(row: Pick<BotRow, 'max_minutes' | 'role_name' | 'job_description' | 'candidate_facts'>): SpokenSettings {
  return {
    max_minutes: row.max_minutes,
    role_name: row.role_name,
    job_description: row.job_description,
    candidate_facts: row.candidate_facts,
  };
}

/** The content sha the draft would publish under, or null when the stored draft cannot be hashed. */
export function draftContentSha(row: BotRow): string | null {
  try {
    return contentSha({ script: row.draft_script, scorecard: row.draft_scorecard, spoken: spokenOf(row) });
  } catch {
    return null;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return String((error as { code?: unknown } | null)?.code ?? '') === '23505';
}

/** Every bot in scope, newest change first. Archived bots only when asked. */
export async function listBots(db: StructuredDb, opts: { ownerId: string | null; includeArchived: boolean }): Promise<BotRow[]> {
  let q = db.from('r1_bots').select(BOT_COLUMNS).order('updated_at', { ascending: false }).limit(500);
  if (!opts.includeArchived) q = q.is('archived_at', null);
  if (opts.ownerId !== null) q = q.eq('owner_id', opts.ownerId);
  const { data, error } = await q;
  if (error) throw new StructuredStoreError('bots_read_failed');
  return (Array.isArray(data) ? data : []) as BotRow[];
}

/** One bot in scope, or null (not found, or an interviewer's bot they do not own). */
export async function readBot(db: StructuredDb, botId: string, ownerId: string | null): Promise<BotRow | null> {
  let q = db.from('r1_bots').select(BOT_COLUMNS).eq('id', botId);
  if (ownerId !== null) q = q.eq('owner_id', ownerId);
  const { data, error } = await q.maybeSingle();
  if (error) throw new StructuredStoreError('bot_read_failed');
  return (data ?? null) as BotRow | null;
}

/** Create a bot (draft, revision 1). Answers `name_taken` when a live or draft bot has the name. */
export async function insertBot(
  db: StructuredDb,
  input: { owner: string; settings: DraftSettings; script: ScriptV1Value | unknown; scorecard: ScorecardV1Value | unknown; valid: boolean },
): Promise<{ ok: true; row: BotRow } | { ok: false; code: 'name_taken' }> {
  const { data, error } = await db.from('r1_bots').insert({
    name: input.settings.name,
    bot_type: 'structured',
    owner_id: input.owner,
    max_minutes: input.settings.max_minutes,
    role_name: input.settings.role_name,
    job_description: input.settings.job_description,
    candidate_facts: input.settings.candidate_facts,
    draft_script: input.script,
    draft_scorecard: input.scorecard,
    draft_revision: 1,
    draft_valid: input.valid,
    created_by: input.owner,
    updated_by: input.owner,
  }).select(BOT_COLUMNS).single();
  if (error) {
    if (isUniqueViolation(error)) return { ok: false, code: 'name_taken' };
    throw new StructuredStoreError('bot_insert_failed');
  }
  return { ok: true, row: data as BotRow };
}

/**
 * The conditional draft write (autosave, discard, copy into draft): only when the stored revision is
 * `expectedRevision`, and it moves the revision by one. Touches the granted columns only.
 */
export async function writeDraft(
  db: StructuredDb,
  botId: string,
  expectedRevision: number,
  write: DraftWrite,
): Promise<{ ok: true; row: BotRow } | { ok: false; code: 'revision_conflict' | 'name_taken' }> {
  const patch: Record<(typeof BOT_UPDATABLE_COLUMNS)[number], unknown> = {
    name: write.settings.name,
    role_name: write.settings.role_name,
    job_description: write.settings.job_description,
    candidate_facts: write.settings.candidate_facts,
    max_minutes: write.settings.max_minutes,
    draft_script: write.script,
    draft_scorecard: write.scorecard,
    draft_revision: expectedRevision + 1,
    draft_valid: write.valid,
    updated_at: new Date().toISOString(),
    updated_by: write.actor,
  };
  const { data, error } = await db
    .from('r1_bots')
    .update(patch)
    .eq('id', botId)
    .eq('draft_revision', expectedRevision)
    .is('archived_at', null)
    .select(BOT_COLUMNS);
  if (error) {
    if (isUniqueViolation(error)) return { ok: false, code: 'name_taken' };
    throw new StructuredStoreError('bot_update_failed');
  }
  const rows = (Array.isArray(data) ? data : []) as BotRow[];
  if (rows.length !== 1) return { ok: false, code: 'revision_conflict' };
  return { ok: true, row: rows[0] as BotRow };
}

/**
 * Bring `draft_valid` in step with what the API just checked, WITHOUT moving the revision (the
 * publish that follows names it). Only at `revision`, so a racing save is never overwritten.
 */
export async function markDraftValid(db: StructuredDb, botId: string, revision: number, valid: boolean): Promise<boolean> {
  const { data, error } = await db
    .from('r1_bots')
    .update({ draft_valid: valid })
    .eq('id', botId)
    .eq('draft_revision', revision)
    .select('id');
  if (error) throw new StructuredStoreError('bot_update_failed');
  return Array.isArray(data) && data.length === 1;
}

/** Live (not archived) names that start like `prefix`, for "Copy of X (2)" (m21). */
export async function liveNamesLike(db: StructuredDb, prefix: string): Promise<Set<string>> {
  const pattern = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const { data, error } = await db.from('r1_bots').select('name').is('archived_at', null).ilike('name', pattern).limit(1000);
  if (error) throw new StructuredStoreError('bots_read_failed');
  return new Set(((Array.isArray(data) ? data : []) as Array<{ name?: unknown }>)
    .map((row) => (typeof row.name === 'string' ? row.name.trim().toLowerCase() : ''))
    .filter((name) => name !== ''));
}

/** The summaries of these version ids (the list's latest-version column). */
export async function readVersionSummaries(db: StructuredDb, ids: string[]): Promise<Map<string, VersionSummaryRow>> {
  const out = new Map<string, VersionSummaryRow>();
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += 100) {
    const { data, error } = await db.from('r1_bot_versions').select(VERSION_SUMMARY_COLUMNS).in('id', unique.slice(start, start + 100));
    if (error) throw new StructuredStoreError('versions_read_failed');
    for (const row of (Array.isArray(data) ? data : []) as VersionSummaryRow[]) out.set(row.id, row);
  }
  return out;
}

/** One version of a bot by id or number, with its content. */
export async function readVersion(
  db: StructuredDb,
  botId: string,
  which: { id: string } | { version: number },
): Promise<VersionRow | null> {
  let q = db.from('r1_bot_versions').select(VERSION_COLUMNS).eq('bot_id', botId);
  q = 'id' in which ? q.eq('id', which.id) : q.eq('version', which.version);
  const { data, error } = await q.maybeSingle();
  if (error) throw new StructuredStoreError('version_read_failed');
  return (data ?? null) as VersionRow | null;
}

/** The newest `limit` versions of a bot with their content, newest first (the Changes tab). */
export async function listVersions(db: StructuredDb, botId: string, limit: number): Promise<VersionRow[]> {
  const { data, error } = await db
    .from('r1_bot_versions')
    .select(VERSION_COLUMNS)
    .eq('bot_id', botId)
    .order('version', { ascending: false })
    .limit(limit);
  if (error) throw new StructuredStoreError('versions_read_failed');
  return (Array.isArray(data) ? data : []) as VersionRow[];
}

/** Live attachments per bot (the "Used on N jobs" column and the publish slot rule). */
export async function liveAttachmentCounts(db: StructuredDb, botIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unique = [...new Set(botIds)];
  for (let start = 0; start < unique.length; start += 100) {
    const { data, error } = await db
      .from('r1_bot_job_attachments')
      .select('bot_id')
      .is('detached_at', null)
      .in('bot_id', unique.slice(start, start + 100));
    if (error) throw new StructuredStoreError('attachments_read_failed');
    for (const row of (Array.isArray(data) ? data : []) as Array<{ bot_id?: unknown }>) {
      if (typeof row.bot_id === 'string') out.set(row.bot_id, (out.get(row.bot_id) ?? 0) + 1);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// What the builder answers about a bot
// ---------------------------------------------------------------------------------------------

/** The estimate the length bar shows (section 2.4), or null when the draft does not parse. */
export interface BotEstimate {
  total_seconds: number;
  minutes: number;
  max_minutes: number;
  over_limit: boolean;
  topics: Array<{ topic_id: string; seconds: number }>;
}

/** The publish rules over the stored draft (2.3.2), and the estimate. */
export interface DraftReport {
  valid: boolean;
  errors: ScriptIssue[];
  warnings: ScriptIssue[];
  estimate: BotEstimate | null;
}

/** The publish context of a bot: attached to a job, and the public slot while public booking is on. */
export function publishContext(attachedJobs: number, publicSlotMinutes: number | null): PublishContext {
  return {
    attached_to_job: attachedJobs > 0,
    public_booking_on: publicSlotMinutes !== null,
    public_slot_minutes: publicSlotMinutes,
  };
}

export function estimateOf(script: unknown, maxMinutes: number): BotEstimate | null {
  const parsed = validateDraft(script);
  if (!parsed.ok) return null;
  const estimate = estimateScript(parsed.script);
  return {
    total_seconds: estimate.total_seconds,
    minutes: estimateMinutes(estimate.total_seconds),
    max_minutes: maxMinutes,
    over_limit: estimateOverLimit(estimate.total_seconds, maxMinutes),
    topics: estimate.topics.map((topic) => ({ topic_id: topic.topic_id, seconds: topic.seconds })),
  };
}

/** The draft's publish errors and warnings and its estimate. Never throws. */
export function draftReport(
  input: { script: unknown; scorecard: unknown; settings: Pick<BotRow, 'max_minutes' | 'role_name' | 'job_description' | 'candidate_facts'> },
  context: PublishContext,
): DraftReport {
  let report: { errors: ScriptIssue[]; warnings: ScriptIssue[] };
  try {
    report = validateForPublish({ script: input.script, scorecard: input.scorecard, spoken: spokenOf(input.settings), context });
  } catch {
    report = { errors: [{ path: 'script', code: 'shape_invalid' }], warnings: [] };
  }
  let estimate: BotEstimate | null = null;
  try {
    estimate = estimateOf(input.script, input.settings.max_minutes);
  } catch {
    estimate = null;
  }
  return { valid: report.errors.length === 0, errors: report.errors, warnings: report.warnings, estimate };
}

/** A version as the builder shows it (number, when, by whom; the shas for review and calibration). */
export interface BotVersionSummary {
  id: string;
  version: number;
  created_at: string;
  created_by: string | null;
  content_sha: string;
  scorecard_sha: string;
}

export function versionSummary(row: VersionSummaryRow | undefined | null): BotVersionSummary | null {
  if (!row) return null;
  return {
    id: row.id,
    version: row.version,
    created_at: row.created_at,
    created_by: row.created_by,
    content_sha: row.content_sha,
    scorecard_sha: row.scorecard_sha,
  };
}

export interface PresentContext {
  /** The caller may change this bot: admin, or the interviewer who owns it. */
  canEdit: boolean;
  latest: VersionSummaryRow | null;
  jobsCount: number;
}

/** "You have changes that candidates do not get yet" (1.1 step 7): the draft differs from the latest version. */
export function hasUnpublishedChanges(row: BotRow, latest: VersionSummaryRow | null): boolean {
  if (!latest) return false;
  const sha = draftContentSha(row);
  return sha === null || sha !== latest.content_sha;
}

/** One row of the bot list. */
export function presentListItem(row: BotRow, ctx: PresentContext) {
  const estimate = estimateOf(row.draft_script, row.max_minutes);
  return {
    id: row.id,
    name: row.name,
    bot_type: 'structured' as const,
    status: row.status,
    owner_id: row.owner_id,
    can_edit: ctx.canEdit,
    role_name: row.role_name,
    max_minutes: row.max_minutes,
    estimate_seconds: estimate?.total_seconds ?? null,
    over_limit: estimate?.over_limit ?? false,
    jobs_count: ctx.jobsCount,
    latest_version: versionSummary(ctx.latest),
    has_unpublished_changes: hasUnpublishedChanges(row, ctx.latest),
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
  };
}

/** The whole bot as the editor reads it: settings, the draft with its issues, the estimate, the latest version. */
export function presentBot(row: BotRow, ctx: PresentContext & { report: DraftReport }) {
  const settings = {
    name: row.name,
    role_name: row.role_name,
    max_minutes: row.max_minutes,
    job_description: row.job_description,
    candidate_facts: row.candidate_facts,
  };
  return {
    ...presentListItem(row, ctx),
    // The editor reads the revision, the validity and the current publish issues at the top level (the
    // web client cannot read the body of a refused publish), and the draft with its settings nested.
    revision: row.draft_revision,
    valid: ctx.report.valid,
    issues: { errors: ctx.report.errors, warnings: ctx.report.warnings },
    small_talk_on: null,
    settings,
    draft: {
      revision: row.draft_revision,
      script: row.draft_script,
      scorecard: row.draft_scorecard,
      settings,
      valid: ctx.report.valid,
      errors: ctx.report.errors,
      warnings: ctx.report.warnings,
    },
    estimate: ctx.report.estimate,
  };
}
