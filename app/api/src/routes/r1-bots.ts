/**
 * Structured Lexy bots: the builder API at /api/r1-bots (design v3, sections 1.1, 3.1, 3.2, 6.3, 8.1).
 *
 * SWITCHES (read per request, `lib/r1/config.ts`):
 *   R1_STRUCTURED_BUILDER     off (default): every route here answers 404 `not_enabled`, having read
 *                             nothing (after sign-in, so an anonymous caller still gets the 401).
 *   R1_STRUCTURED_INTERVIEWS  off (default): going live (`structured_off`) and attaching to a job
 *                             (`structured_off`) are refused; everything else works, and rounds
 *                             already tied or pinned to a bot still run on it (section 8.1).
 *
 * WHO (mirrors Christy's agents, `routes/roles.ts`): an admin and an
 * interviewer read and change every bot, whoever owns it, and which jobs it runs on (owner's ruling of
 * 2026-12-23, M056); its owner never changes. A viewer reads every bot and changes nothing. Calibrate
 * and the send suggestion read only candidates the signed-in user may see: for both staff roles, all.
 *
 * WRITES. Drafts and settings through the column-level UPDATE grant, each conditional on the draft
 * revision (409 `revision_conflict`); status, the latest version and archiving only through the
 * database functions (`lib/r1/structured/store.ts`). Model calls (question, levels) go through the
 * R1 authoring runner with its own breaker; a failure answers 502 and never blocks a save.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { supabase } from '../lib/supabase.js';
import { hasFullAccess, ownerFilterOf, requireRole } from '../lib/rbac.js';
import { recordAudit } from '../lib/audit.js';
import { createLogger } from '../lib/logger.js';
import { validateBody, validateParams, validateQuery } from '../lib/validation.js';
import { r1StructuredBuilderEnabled, r1StructuredInterviewsEnabled } from '../lib/r1/config.js';
import { contentSha, scorecardSha } from '../lib/r1/structured/canonical.js';
import { ScorecardV1, syncScorecard } from '../lib/r1/structured/scorecard.js';
import { starterDraft, starterIntroText, validateDraft } from '../lib/r1/structured/script.js';
import {
  DRAFT_SCORECARD_MAX_BYTES, DRAFT_SCRIPT_MAX_BYTES, StructuredStoreError, draftReport, hasNulCharacter, jsonbTextBytes, insertBot, listBots, liveAttachmentCounts, liveNamesLike, markDraftValid,
  presentBot, presentListItem, publishContext, readBot, readVersion, readVersionFacts, readVersionSummaries, retireMaxMinutes, retiredSettings, spokenOf, writeDraft,
  type BotRow, type DraftSettings, type StructuredDb, type VersionFacts, type VersionSummaryRow,
} from '../lib/r1/structured/store.js';
import { estimateMinutes } from '../lib/r1/structured/estimate.js';
import { R1_STRUCTURED_RETIRED_MINUTES } from '../lib/r1/structured/script.js';
import { GenerationError, getAuthoringModel, type AuthoringModel } from '../lib/r1/structured/authoring-runner.js';
import { generateQuestion } from '../lib/r1/structured/generate.js';
import { generateLevels } from '../lib/r1/structured/levels.js';
import {
  attachJob, bookedBeforeAttach, bookedCount, detachJob, jobLabel, longerThanPublicSlot, publicSlotMinutes as readPublicSlotMinutes,
  readBotJobs, readJobOptions,
} from '../lib/r1/structured/jobs.js';
import { readHistoryEvents, readHistoryVersions } from '../lib/r1/structured/history.js';
import { candidateReadAccess, suggestBot } from '../lib/r1/structured/suggest.js';
import { CALIBRATION_DEFAULT_ROWS, previewCalibration, readCalibration } from '../lib/r1/structured/calibration.js';
import {
  attachJobSchema, botIdParamSchema, botJobParamSchema, calibrationPreviewSchema,
  calibrationQuerySchema, createBotSchema, detachQuerySchema, duplicateSchema, emptyBodySchema,
  generateLevelsSchema, generateQuestionSchema, jobParamSchema, listBotsQuerySchema, publishSchema,
  revisionSchema, saveDraftSchema, setStatusSchema, suggestQuerySchema,
} from '../schemas/r1-bots.js';

const logger = createLogger('r1-bots');

/** The built-in role-play bot (1.1 step 1): listed, never a row, never editable. */
export const ROLEPLAY_BOT = Object.freeze({ name: 'Mock call role-play', built_in: true as const });

export interface R1BotsRouterDeps {
  db?: StructuredDb;
  authoring?: () => AuthoringModel;
  builderEnabled?: () => boolean;
  interviewsEnabled?: () => boolean;
  /** The public booking slot in minutes while public booking is on, else null (5.9 row 8). */
  publicSlotMinutes?: () => number | null;
  /** Epoch ms (test seam for the attach answer's booking count); production passes nothing. */
  now?: () => number;
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

/** Any store failure is a 503, never a guess; anything else goes to the error handler. */
function handle(fn: Handler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch((error: unknown) => {
      if (error instanceof StructuredStoreError) {
        logger.error('db_error', { error_category: 'r1_bots', error_type: error.code });
        if (!res.headersSent) res.status(503).json({ error: 'service_unavailable' });
        return;
      }
      next(error);
    });
  };
}

/** Whose bots (and whose candidates in Calibrate) the caller reaches: null, every one, for each staff role and a viewer. */
function ownerScope(req: Request): string | null {
  return ownerFilterOf(req.authUser);
}

/** An admin and an interviewer change any bot; a viewer changes none. */
function canEdit(req: Request): boolean {
  return hasFullAccess(req.authUser?.appRole);
}

/**
 * The lower bound of a bot's audit read: its creation time, less 10 minutes, because the API stamps
 * its own audit rows with its clock and the database stamps the bot with its own.
 */
function historySince(createdAt: string): string {
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? new Date(ms - 10 * 60_000).toISOString() : '1970-01-01T00:00:00.000Z';
}

function settingsOf(row: BotRow): DraftSettings {
  return {
    name: row.name,
    role_name: row.role_name,
    max_minutes: row.max_minutes,
    job_description: row.job_description,
    candidate_facts: row.candidate_facts,
  };
}

/** The settings as stored: `max_minutes` is retired and always 30, whatever was sent (rulings R2.1). */
function storedSettings(settings: DraftSettings): DraftSettings & { max_minutes: number } {
  return retiredSettings(settings);
}

/** The warning of an attach whose published estimate is longer than the public slot (rulings R2.3). */
interface AttachSlotWarning {
  path: 'script';
  code: 'public_slot_too_short';
  estimate_minutes: number;
  slot_minutes: number;
}

export function createR1BotsRouter(deps: R1BotsRouterDeps = {}): Router {
  const db: StructuredDb = deps.db ?? (supabase as unknown as StructuredDb);
  const builderEnabled = deps.builderEnabled ?? (() => r1StructuredBuilderEnabled());
  const interviewsEnabled = deps.interviewsEnabled ?? (() => r1StructuredInterviewsEnabled());
  const slotMinutes = deps.publicSlotMinutes ?? readPublicSlotMinutes;
  const authoring = deps.authoring ?? getAuthoringModel;
  const now = deps.now ?? (() => Date.now());

  const router = Router();

  // The builder switch first: off, nothing is read and every route is 404.
  router.use((_req, res, next) => {
    if (!builderEnabled()) {
      res.status(404).json({ error: 'not_enabled' });
      return;
    }
    next();
  });

  /** Live attachments of one bot (0 or more) and the publish context they give. */
  async function contextFor(botId: string) {
    const jobs = (await liveAttachmentCounts(db, [botId])).get(botId) ?? 0;
    return { jobs, context: publishContext(jobs, slotMinutes()) };
  }

  async function latestOf(row: BotRow): Promise<VersionSummaryRow | null> {
    if (!row.latest_version_id) return null;
    return (await readVersionSummaries(db, [row.latest_version_id])).get(row.latest_version_id) ?? null;
  }

  /**
   * The latest version's facts of the live bots among `rows` (what candidates get, rulings R2.8). Never
   * fails the answer: a failed read gives no facts, and a version whose script does not parse gives no
   * estimate; those rows show the draft's estimate (`candidateEstimateSeconds`), as before versions were
   * read. Either case is logged once per call, closed words only.
   */
  async function liveFacts(rows: readonly BotRow[]): Promise<Map<string, VersionFacts>> {
    const ids = rows
      .filter((row) => row.status === 'live' && typeof row.latest_version_id === 'string')
      .map((row) => row.latest_version_id as string);
    if (ids.length === 0) return new Map();
    let facts: Map<string, VersionFacts>;
    try {
      facts = await readVersionFacts(db, ids);
    } catch {
      logger.warn('unknown_event', { error_category: 'r1_bots_live_estimate_unreadable', error_type: 'read_failed' });
      return new Map();
    }
    if (ids.some((id) => facts.get(id)?.total_seconds === null)) {
      logger.warn('unknown_event', { error_category: 'r1_bots_live_estimate_unreadable', error_type: 'script_unparsable' });
    }
    return facts;
  }

  async function answerBot(req: Request, res: Response, row: BotRow, status = 200): Promise<void> {
    const [{ jobs, context }, latest, facts] = await Promise.all([contextFor(row.id), latestOf(row), liveFacts([row])]);
    const report = draftReport({ script: row.draft_script, scorecard: row.draft_scorecard, settings: row }, context);
    const latestFacts = row.latest_version_id ? facts.get(row.latest_version_id) ?? null : null;
    res.status(status).json(presentBot(row, { canEdit: canEdit(req), latest, jobsCount: jobs, report, latestFacts }));
  }

  /** The bot the caller may change (an admin or an interviewer, any bot), or a 404 / 409 sent. */
  async function editableBot(req: Request, res: Response, opts: { allowArchived?: boolean } = {}): Promise<BotRow | null> {
    const row = await readBot(db, req.params.id as string, ownerScope(req));
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return null;
    }
    if (!opts.allowArchived && row.status === 'archived') {
      res.status(409).json({ error: 'archived' });
      return null;
    }
    return row;
  }

  // ── The list ─────────────────────────────────────────────────────────────────────────────────
  router.get('/', requireRole('viewer'), validateQuery(listBotsQuerySchema), handle(async (req, res) => {
    const query = req.query as { archived?: '0' | '1' };
    const rows = await listBots(db, { ownerId: ownerScope(req), includeArchived: query.archived === '1' });
    const latestIds = rows.map((row) => row.latest_version_id).filter((id): id is string => typeof id === 'string');
    const [latest, jobs, facts] = await Promise.all([
      readVersionSummaries(db, latestIds),
      liveAttachmentCounts(db, rows.map((row) => row.id)),
      liveFacts(rows),
    ]);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      bots: rows.map((row) => presentListItem(row, {
        canEdit: canEdit(req),
        latest: row.latest_version_id ? latest.get(row.latest_version_id) ?? null : null,
        jobsCount: jobs.get(row.id) ?? 0,
        latestFacts: row.latest_version_id ? facts.get(row.latest_version_id) ?? null : null,
      })),
      roleplay: ROLEPLAY_BOT,
      // Small talk is switched by the voice app's own setting (R1_LEXY_SMALL_TALK), which the API
      // does not read: null means "not known here", and the editor shows no note.
      small_talk_on: null,
    });
  }));

  // ── Create (1.1 step 2): the starter script and the default scorecard ────────────────────────
  router.post('/', requireRole('interviewer'), validateBody(createBotSchema), handle(async (req, res) => {
    const actor = req.authUser!.id;
    const { script, scorecard } = starterDraft();
    // The starter introduction promises nothing about the closing (its candidate questions can be
    // switched off): a neutral sentence the TA edits.
    script.intro.intro_text = starterIntroText('', { questionsAtEnd: false });
    const settings: DraftSettings = {
      name: req.body.name, role_name: '', max_minutes: R1_STRUCTURED_RETIRED_MINUTES, job_description: '', candidate_facts: '',
    };
    const report = draftReport({ script, scorecard, settings }, publishContext(0, slotMinutes()));
    const created = await insertBot(db, { owner: actor, settings, script, scorecard, valid: report.valid });
    if (!created.ok) return res.status(409).json({ error: created.code });
    await recordAudit(req, 'resource.create', 201, { metadata: { bot_id: created.row.id, resource: 'r1_bot', event: 'create' } });
    return answerBot(req, res, created.row, 201);
  }));

  // ── The send dialog's default (m10): literal paths before `/:id` ────────────────────────────
  router.get('/suggest', requireRole('interviewer'), validateQuery(suggestQuerySchema), handle(async (req, res) => {
    const candidateId = (req.query as { candidate_id: string }).candidate_id.toLowerCase();
    const actor = req.authUser!;
    const access = await candidateReadAccess(db, { id: actor.id, appRole: actor.appRole }, candidateId);
    if (access === 'not_found') return res.status(404).json({ error: 'not_found' });
    if (access === 'denied') return res.status(403).json({ error: 'access_denied' });
    res.setHeader('Cache-Control', 'no-store');
    if (!interviewsEnabled()) return res.json({ bot: null, reason: 'structured_off' });
    return res.json(await suggestBot(db, candidateId));
  }));

  // ── Jobs: the Attach dialog's choices and the Remove dialog's count ──────────────────────────
  router.get('/job-options', requireRole('interviewer'), handle(async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ jobs: await readJobOptions(db) });
  }));

  router.get('/jobs/:externalJobId/booked', requireRole('interviewer'), validateParams(jobParamSchema), handle(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await bookedCount(db, req.params.externalJobId as string));
  }));

  // ── One bot ──────────────────────────────────────────────────────────────────────────────────
  router.get('/:id', requireRole('viewer'), validateParams(botIdParamSchema), handle(async (req, res) => {
    const row = await readBot(db, req.params.id as string, ownerScope(req));
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Cache-Control', 'no-store');
    return answerBot(req, res, row);
  }));

  // ── Autosave (7.4): conditional on the revision; the scorecard kept in step with the script ──
  router.put('/:id/draft', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(saveDraftSchema), handle(async (req, res) => {
    const row = await editableBot(req, res);
    if (!row) return;
    const sent = req.body as { revision: number; script: unknown; scorecard: unknown; settings: DraftSettings };
    // `max_minutes` is retired: whatever was sent (or nothing) is stored as 30 (rulings R2.1).
    const body = { ...sent, settings: storedSettings(sent.settings) };
    // m1: the database refuses U+0000 in text and caps each draft column's stored JSON text; both are
    // answered here as a plain 400, never as a failed write.
    if ([body.script, body.scorecard, body.settings].some(hasNulCharacter)) return res.status(400).json({ error: 'text_ill_formed' });
    if (jsonbTextBytes(body.script) > DRAFT_SCRIPT_MAX_BYTES || jsonbTextBytes(body.scorecard) > DRAFT_SCORECARD_MAX_BYTES) {
      return res.status(400).json({ error: 'draft_too_large' });
    }
    if (body.revision !== row.draft_revision) return res.status(409).json({ error: 'revision_conflict', revision: row.draft_revision });
    // Design 2.3.1: the script must pass the draft rules; the scorecard must parse, and is then kept in
    // step with the script (a deleted topic dropped, a new rateable one added) BEFORE the rule that every
    // scorecard topic exists, so deleting a topic is never refused.
    const scriptOnly = validateDraft(body.script);
    const parsedScorecard = ScorecardV1.safeParse(body.scorecard);
    if (!scriptOnly.ok || !parsedScorecard.success) {
      const shape = validateDraft(body.script, body.scorecard);
      return res.status(400).json({ error: 'draft_invalid_shape', errors: shape.ok ? [] : shape.errors });
    }
    const synced = syncScorecard(scriptOnly.script, parsedScorecard.data);
    const draft = validateDraft(scriptOnly.script, synced);
    if (!draft.ok) return res.status(400).json({ error: 'draft_invalid_shape', errors: draft.errors });
    const scorecard = draft.scorecard ?? synced;
    const { context } = await contextFor(row.id);
    const report = draftReport({ script: draft.script, scorecard, settings: body.settings }, context);
    const written = await writeDraft(db, row.id, body.revision, {
      settings: body.settings, script: draft.script, scorecard, valid: report.valid, actor: req.authUser!.id,
    });
    if (!written.ok) {
      if (written.code === 'name_taken') return res.status(409).json({ error: 'name_taken' });
      // A save that raced an archive is refused as archived, not as another person's edit (m2).
      const current = await readBot(db, row.id, null);
      if (current?.status === 'archived') return res.status(409).json({ error: 'archived' });
      return res.status(409).json({ error: 'revision_conflict', revision: current?.draft_revision ?? null });
    }
    return res.json({
      revision: written.row.draft_revision,
      valid: report.valid,
      errors: report.errors,
      warnings: report.warnings,
      estimate_seconds: report.estimate?.total_seconds ?? null,
      scorecard,
    });
  }));

  // ── Publish / go live (2.5, 2.3.2) ───────────────────────────────────────────────────────────
  router.post('/:id/publish', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(publishSchema), handle(async (req, res) => {
    const found = await editableBot(req, res);
    if (!found) return;
    let row = found;
    const body = req.body as { revision: number; go_live: boolean };
    // Going live is new structured work: refused while the interviews switch is off (8.1). A bot
    // that is already live only publishes its changes.
    if (body.go_live && row.status !== 'live' && !interviewsEnabled()) return res.status(409).json({ error: 'structured_off' });
    if (body.revision !== row.draft_revision) return res.status(409).json({ error: 'revision_conflict', revision: row.draft_revision });
    const { context } = await contextFor(row.id);
    const report = draftReport({ script: row.draft_script, scorecard: row.draft_scorecard, settings: row }, context);
    if (!report.valid) return res.status(409).json({ error: 'draft_invalid', errors: report.errors, warnings: report.warnings });
    // Rulings R2.1: a version is always published with the retired 30. A row saved before the length
    // was retired is brought to 30 at this revision first (the database builds `spoken` from the column).
    if (row.max_minutes !== R1_STRUCTURED_RETIRED_MINUTES) {
      if (!(await retireMaxMinutes(db, row.id, row.draft_revision))) return res.status(409).json({ error: 'revision_conflict', revision: null });
      row = { ...row, max_minutes: R1_STRUCTURED_RETIRED_MINUTES };
    }
    let shas: { content: string; scorecard: string };
    try {
      shas = {
        content: contentSha({ script: row.draft_script, scorecard: row.draft_scorecard, spoken: spokenOf(row) }),
        scorecard: scorecardSha(row.draft_scorecard),
      };
    } catch {
      return res.status(409).json({ error: 'draft_invalid', errors: [{ path: 'script', code: 'shape_invalid' }], warnings: [] });
    }
    // The stored flag follows what was just checked (the context can change after a save), at this
    // revision only, so the publish below sees it.
    if (!row.draft_valid && !(await markDraftValid(db, row.id, row.draft_revision, true))) {
      return res.status(409).json({ error: 'revision_conflict', revision: null });
    }
    const { data, error } = await db.rpc('r1_bot_publish', {
      p_bot_id: row.id,
      p_expected_revision: row.draft_revision,
      p_content_sha: shas.content,
      p_scorecard_sha: shas.scorecard,
      p_spoken: spokenOf(row),
      p_go_live: body.go_live,
      p_actor: req.authUser!.id,
    });
    if (error || !data || typeof data !== 'object') throw new StructuredStoreError('publish_failed');
    const answer = data as Record<string, unknown>;
    switch (answer.status) {
      case 'ok':
        return res.json({
          version: answer.version,
          version_id: answer.version_id,
          created: answer.created === true,
          status: answer.bot_status,
          warnings: report.warnings,
        });
      case 'revision_conflict':
      case 'spoken_mismatch':
        return res.status(409).json({ error: 'revision_conflict', revision: typeof answer.revision === 'number' ? answer.revision : null });
      case 'draft_invalid':
        return res.status(409).json({ error: 'draft_invalid', errors: report.errors, warnings: report.warnings });
      case 'archived':
        return res.status(409).json({ error: 'archived' });
      // The database's `max_minutes_over_limit` cannot happen any more (the column is 30, set above): it
      // falls to the default, a 503, like any answer this code does not expect.
      case 'bot_not_found':
        return res.status(404).json({ error: 'not_found' });
      default:
        throw new StructuredStoreError('publish_failed');
    }
  }));

  /**
   * Replace the draft with a version's content (Discard changes); revision checked. "Copy into draft"
   * of an older version is done by the editor from the history's version content and an autosave.
   */
  async function draftFromVersion(req: Request, res: Response, row: BotRow, versionId: string | null, version: number | null, event: 'discard' | 'copy_version') {
    const revision = (req.body as { revision: number }).revision;
    if (revision !== row.draft_revision) return res.status(409).json({ error: 'revision_conflict', revision: row.draft_revision });
    const source = versionId !== null
      ? await readVersion(db, row.id, { id: versionId })
      : version !== null ? await readVersion(db, row.id, { version }) : null;
    if (!source) return res.status(versionId !== null ? 409 : 404).json({ error: versionId !== null ? 'no_version' : 'not_found' });
    const spoken = (source.spoken ?? {}) as Partial<DraftSettings>;
    const settings = storedSettings({
      name: row.name,
      role_name: typeof spoken.role_name === 'string' ? spoken.role_name : row.role_name,
      job_description: typeof spoken.job_description === 'string' ? spoken.job_description : row.job_description,
      candidate_facts: typeof spoken.candidate_facts === 'string' ? spoken.candidate_facts : row.candidate_facts,
    });
    const { context } = await contextFor(row.id);
    const report = draftReport({ script: source.script, scorecard: source.scorecard, settings }, context);
    const written = await writeDraft(db, row.id, revision, {
      settings, script: source.script, scorecard: source.scorecard, valid: report.valid, actor: req.authUser!.id,
    });
    if (!written.ok) {
      const current = await readBot(db, row.id, null);
      if (current?.status === 'archived') return res.status(409).json({ error: 'archived' });
      return res.status(409).json({ error: written.code, revision: current?.draft_revision ?? null });
    }
    await recordAudit(req, 'resource.update', 200, {
      metadata: { bot_id: row.id, resource: 'r1_bot', event, version: source.version },
    });
    return answerBot(req, res, written.row);
  }

  // ── Discard changes: the draft back to the latest version ────────────────────────────────────
  router.post('/:id/discard', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(revisionSchema), handle(async (req, res) => {
    const row = await editableBot(req, res);
    if (!row) return;
    if (!row.latest_version_id) return res.status(409).json({ error: 'no_version' });
    return draftFromVersion(req, res, row, row.latest_version_id, null, 'discard');
  }));

  // ── Take offline (back to draft) and archive: only through the database functions ────────────
  router.post('/:id/status', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(setStatusSchema), handle(async (req, res) => {
    const row = await editableBot(req, res, { allowArchived: true });
    if (!row) return;
    const { data, error } = await db.rpc('r1_bot_set_status', { p_bot_id: row.id, p_status: 'draft', p_actor: req.authUser!.id });
    if (error || !data || typeof data !== 'object') throw new StructuredStoreError('status_failed');
    const answer = data as Record<string, unknown>;
    switch (answer.status) {
      case 'ok': return res.json({ status: 'draft', changed: answer.changed === true });
      case 'attached_to_jobs': return res.status(409).json({ error: 'attached_to_jobs' });
      case 'bot_archived': return res.status(409).json({ error: 'archived' });
      case 'bot_not_found': return res.status(404).json({ error: 'not_found' });
      default: throw new StructuredStoreError('status_failed');
    }
  }));

  router.post('/:id/archive', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(emptyBodySchema), handle(async (req, res) => {
    const row = await editableBot(req, res, { allowArchived: true });
    if (!row) return;
    const { data, error } = await db.rpc('r1_bot_archive', { p_bot_id: row.id, p_actor: req.authUser!.id });
    if (error || !data || typeof data !== 'object') throw new StructuredStoreError('archive_failed');
    const answer = data as Record<string, unknown>;
    switch (answer.status) {
      case 'ok': return res.json({ status: 'archived', already_archived: answer.already_archived === true });
      case 'attached_to_jobs': return res.status(409).json({ error: 'attached_to_jobs' });
      case 'bot_not_found': return res.status(404).json({ error: 'not_found' });
      default: throw new StructuredStoreError('archive_failed');
    }
  }));

  // ── Duplicate (m21): "Copy of X", then "Copy of X (2)" ... ───────────────────────────────────
  router.post('/:id/duplicate', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(duplicateSchema), handle(async (req, res) => {
    const source = await readBot(db, req.params.id as string, ownerScope(req));
    if (!source) return res.status(404).json({ error: 'not_found' });
    const asked = (req.body as { name?: string }).name;
    const base = asked ?? `Copy of ${source.name}`.slice(0, 80).trim();
    const taken = asked ? new Set<string>() : await liveNamesLike(db, base);
    const names: string[] = [];
    if (!taken.has(base.toLowerCase())) names.push(base);
    for (let n = 2; names.length < 3 && n < 1000; n += 1) {
      const suffix = ` (${n})`;
      const name = `${base.slice(0, 80 - suffix.length).trim()}${suffix}`;
      if (!taken.has(name.toLowerCase())) names.push(name);
    }
    const settings = storedSettings({ ...settingsOf(source), name: base });
    const report = draftReport({ script: source.draft_script, scorecard: source.draft_scorecard, settings }, publishContext(0, slotMinutes()));
    // A name taken between the read and the insert moves on to the next free one.
    for (const name of asked ? [asked] : names) {
      const created = await insertBot(db, {
        owner: req.authUser!.id,
        settings: { ...settings, name },
        script: source.draft_script,
        scorecard: source.draft_scorecard,
        valid: report.valid,
      });
      if (created.ok) {
        await recordAudit(req, 'resource.create', 201, {
          metadata: { bot_id: created.row.id, resource: 'r1_bot', event: 'duplicate', duplicated_from: source.id },
        });
        return answerBot(req, res, created.row, 201);
      }
    }
    return res.status(409).json({ error: 'name_taken' });
  }));

  // ── Writing with the model (section 4): the text itself in the body (m5); 502 on failure ─────
  router.post('/:id/generate/question', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(generateQuestionSchema), handle(async (req, res) => {
    const row = await editableBot(req, res);
    if (!row) return;
    const body = req.body as { topic: { title: string; kind: 'competency' | 'criteria' | 'open_ended'; requirements: string }; section_goal: string; role_name: string; job_description: string };
    if (body.topic.title.trim() === '' && body.topic.requirements.trim() === '') {
      return res.status(400).json({ error: 'nothing_to_write_from' });
    }
    try {
      return res.json(await generateQuestion(body, authoring()));
    } catch (error) {
      if (!(error instanceof GenerationError)) throw error;
      logger.error('error_unhandled', { error_category: 'r1_bots_generate', error_type: error.code });
      return res.status(502).json({ error: 'generation_failed' });
    }
  }));

  router.post('/:id/generate/levels', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(generateLevelsSchema), handle(async (req, res) => {
    const row = await editableBot(req, res);
    if (!row) return;
    const body = req.body as { topic: { title: string; kind: 'competency' | 'criteria' | 'open_ended'; requirements: string }; section_goal: string };
    if (body.topic.requirements.trim().length < 10) return res.status(400).json({ error: 'requirements_required' });
    try {
      return res.json({ levels: await generateLevels(body, authoring()) });
    } catch (error) {
      if (!(error instanceof GenerationError)) throw error;
      logger.error('error_unhandled', { error_category: 'r1_bots_generate', error_type: error.code });
      return res.status(502).json({ error: 'generation_failed' });
    }
  }));

  // ── The Jobs tab (1.1 step 8) ────────────────────────────────────────────────────────────────
  router.get('/:id/jobs', requireRole('interviewer'), validateParams(botIdParamSchema), handle(async (req, res) => {
    const row = await readBot(db, req.params.id as string, ownerScope(req));
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ jobs: await readBotJobs(db, row.id) });
  }));

  router.post('/:id/jobs', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(attachJobSchema), handle(async (req, res) => {
    if (!interviewsEnabled()) return res.status(409).json({ error: 'structured_off' });
    const row = await readBot(db, req.params.id as string, null);
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.status === 'archived') return res.status(409).json({ error: 'bot_archived' });
    if (row.status !== 'live') return res.status(409).json({ error: 'bot_not_live' });
    const body = req.body as { external_job_id: string; replace?: boolean };
    // Rulings R2.3: the published estimate (what candidates get) against the public slot is a WARNING,
    // never a refusal. A version whose script cannot be read gives no estimate and no warning.
    const slot = slotMinutes();
    const warnings: AttachSlotWarning[] = [];
    if (slot !== null && row.latest_version_id) {
      const seconds = (await readVersionFacts(db, [row.latest_version_id])).get(row.latest_version_id)?.total_seconds ?? null;
      if (seconds !== null && longerThanPublicSlot(estimateMinutes(seconds), slot)) {
        warnings.push({ path: 'script', code: 'public_slot_too_short', estimate_minutes: estimateMinutes(seconds), slot_minutes: slot });
      }
    }
    const label = await jobLabel(db, body.external_job_id);
    const answer = await attachJob(db, {
      botId: row.id, externalJobId: body.external_job_id, label, replace: body.replace === true, actor: req.authUser!.id,
    });
    if (answer.kind === 'refused') return res.status(answer.status).json({ error: answer.code, ...(answer.extra ?? {}) });
    // `warnings` and `booked_before_attach` are additions: a dashboard that reads only `tied` and
    // `unchanged` is unaffected. Nothing changed on `unchanged`, so no booking is counted.
    if (answer.kind === 'unchanged') {
      return res.status(200).json({ tied: 0, unchanged: true, replaced_bot_id: null, warnings, booked_before_attach: 0 });
    }
    // Rulings R2.5: booked Meet interviews of the job whose Recall bot already exists keep its 45-minute
    // timer; their count (null when it could not be read) lets the dashboard say so.
    const bookedBefore = await bookedBeforeAttach(db, { botId: row.id, externalJobId: body.external_job_id, nowIso: new Date(now()).toISOString() });
    if (bookedBefore === null) logger.warn('unknown_event', { error_category: 'r1_bots_booked_before_attach_unreadable' });
    return res.status(201).json({
      tied: answer.tied, unchanged: false, replaced_bot_id: answer.replaced_bot_id, warnings, booked_before_attach: bookedBefore,
    });
  }));

  router.delete('/:id/jobs/:externalJobId', requireRole('interviewer'), validateParams(botJobParamSchema), validateQuery(detachQuerySchema), handle(async (req, res) => {
    const keep = (req.query as { keep_booked?: '0' | '1' }).keep_booked !== '0';
    const answer = await detachJob(db, {
      botId: req.params.id as string, externalJobId: req.params.externalJobId as string, keepBooked: keep, actor: req.authUser!.id,
    });
    if (answer.kind === 'refused') return res.status(answer.status).json({ error: answer.code });
    return res.json({ kept: answer.kept, untied: answer.untied });
  }));

  // ── The Changes tab (1.1 step 9) ─────────────────────────────────────────────────────────────
  router.get('/:id/history', requireRole('viewer'), validateParams(botIdParamSchema), handle(async (req, res) => {
    const row = await readBot(db, req.params.id as string, ownerScope(req));
    if (!row) return res.status(404).json({ error: 'not_found' });
    const [versions, events] = await Promise.all([readHistoryVersions(db, row.id), readHistoryEvents(db, row.id, historySince(row.created_at))]);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ versions, events });
  }));

  // ── Calibrate (6.3): only candidates the user may see; the preview calls no model ────────────
  router.get('/:id/calibration', requireRole('interviewer'), validateParams(botIdParamSchema), validateQuery(calibrationQuerySchema), handle(async (req, res) => {
    const row = await readBot(db, req.params.id as string, ownerScope(req));
    if (!row) return res.status(404).json({ error: 'not_found' });
    const raw = (req.query as { limit?: string }).limit;
    const limit = raw === undefined ? CALIBRATION_DEFAULT_ROWS : Number(raw);
    if (!(limit >= 1 && limit <= 200)) return res.status(400).json({ error: 'invalid_query' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(await readCalibration(db, { botId: row.id, ownerId: ownerScope(req), limit }));
  }));

  router.post('/:id/calibration/preview', requireRole('interviewer'), validateParams(botIdParamSchema), validateBody(calibrationPreviewSchema), handle(async (req, res) => {
    const row = await readBot(db, req.params.id as string, ownerScope(req));
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(await previewCalibration(db, {
      botId: row.id, ownerId: ownerScope(req), limit: CALIBRATION_DEFAULT_ROWS, scorecard: req.body.scorecard,
    }));
  }));

  return router;
}

export const r1BotsRouter = createR1BotsRouter();
